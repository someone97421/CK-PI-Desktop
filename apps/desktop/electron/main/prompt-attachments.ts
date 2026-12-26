/**
 * Prompt attachment preparation for the main process.
 *
 * Resolves renderer-supplied attachment paths against the session roots
 * (project, session scratch, content-addressed attachments), stores image
 * bytes as content-addressed blobs, and decides whether an image is inlined
 * for a vision-capable model or handed to the agent as a file reference.
 */
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  createReadStream,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { MediaStore, readImageHeader } from "@pi-desktop/agent-runtime/media-store";
import { resolveComposerFileReference } from "./composer-file-references.ts";
import { MAX_FILE_BYTES } from "../shared/composer-file-transfer.ts";
import {
  ErrorCodes,
  appendLocalFileReferenceContext,
  fileLineLabel,
  MAX_FILE_LINE_REFERENCES,
  parseFileLineRange,
  formatFileInsert,
  formatPromptPathText,
  imageExceedsInlineDimensions,
  isSvgAttachment,
  locateInlinePromptPaths,
  probeImageDimensions,
  SVG_MIME_TYPE,
  MAX_INLINE_IMAGE_BYTES,
  mediaMimeType,
  supportsMediaMime,
  mediaInlineBytes,
  mediaUploadOptions,
  inlineMediaSizeError,
  voicePointingImages,
  type MediaInputCapabilities,
  type AgentPromptAttachment,
  type MessageAttachment,
  type MediaReference,
} from "@pi-desktop/shared";
import { fileLinePathInProject } from "./file-line-reference.ts";
import { projectFolderPaths } from "./workspace-roots.ts";

export { MAX_INLINE_IMAGE_BYTES } from "@pi-desktop/shared";

const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "jpeg",
  "jpg",
  "png",
  "tif",
  "tiff",
  "webp",
]);
const IMAGE_MIME_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/webp",
]);
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
};
type PromptPath = {
  absolute: string;
  size: number;
  root: "project" | "scratch" | "attachment" | "localMedia";
};

export type PreparedPromptAttachment = {
  message: MessageAttachment;
  fallbackPath: string;
  inlineData?: string;
  mediaRef?: MediaReference;
  enhancementRef?: MediaReference;
  pointingImages?: MediaReference[];
};

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function throwAttachmentAccessError(cause: NodeJS.ErrnoException): never {
  const code = cause.code;
  throw Object.assign(new Error(`无法访问附件：${cause.message}`, { cause }), {
    errorCode: code === "ENOENT" || code === "ENOTDIR" ? ErrorCodes.FILE_NOT_FOUND : code ?? ErrorCodes.INTERNAL,
  });
}

function promptMimeType(path: string, supplied?: string, name?: string): string {
  if (isSvgAttachment(supplied, path, name)) return SVG_MIME_TYPE;
  const media = mediaMimeType(supplied, name, path);
  if (media) return media;
  const value = supplied?.trim().toLowerCase();
  if (value) return value;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return IMAGE_MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

function isImagePromptAttachment(
  attachment: AgentPromptAttachment,
  path: string,
): boolean {
  const mimeType = promptMimeType(path, attachment.mimeType, attachment.name);
  if (mimeType === SVG_MIME_TYPE) return false;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return (
    attachment.kind === "image" ||
    mimeType.startsWith("image/") ||
    IMAGE_MIME_TYPES.has(mimeType) ||
    IMAGE_EXTENSIONS.has(extension)
  );
}

async function resolvePromptPath(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  rawPath: string,
  projectKey?: string,
): Promise<PromptPath | undefined> {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  const scratchRoot = join(dataRoot, "scratch", sessionId);
  const attachmentRoot = join(dataRoot, "attachments");
  const roots: Array<{ path: string; root: PromptPath["root"] }> = [
    { path: scratchRoot, root: "scratch" },
    { path: attachmentRoot, root: "attachment" },
    ...projectFolderPaths(projectPath ?? null, projectKey).map(path => ({ path, root: "project" as const })),
  ];
  const candidate = isAbsolute(trimmed)
    ? resolve(trimmed)
    : trimmed.startsWith("attachments/")
      ? resolve(dataRoot, trimmed)
      : projectPath
        ? resolve(projectPath, trimmed)
        : undefined;
  if (!candidate) return undefined;
  // 和工作区文件读取一样，两端先统一分隔符，再由系统解析映射盘、UNC 和目录链接。
  const realCandidate = await fs.realpath(candidate).catch(throwAttachmentAccessError);
  let rootError: NodeJS.ErrnoException | undefined;
  for (const entry of roots) {
    const root = resolve(entry.path);
    let realRoot: string;
    try {
      realRoot = await fs.realpath(root);
    } catch (cause) {
      // 缓存目录可能尚未创建，其他项目根也可能离线；不能盖过真正匹配的根。
      if (pathInside(root, candidate)) rootError ??= cause as NodeJS.ErrnoException;
      continue;
    }
    if (!pathInside(realRoot, realCandidate)) continue;
    const info = await fs.stat(realCandidate).catch(throwAttachmentAccessError);
    if (!info.isFile()) {
      throw Object.assign(new Error(`附件不是普通文件：${rawPath}`), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    return { absolute: realCandidate, root: entry.root, size: info.size };
  }
  if (rootError) throwAttachmentAccessError(rootError);
  return undefined;
}

function displayPromptPath(
  promptPath: PromptPath,
  projectPath: string | undefined,
): string {
  if (promptPath.root !== "project" || !projectPath) return promptPath.absolute;
  const relativePath = relative(projectPath, promptPath.absolute);
  return relativePath && !relativePath.startsWith("..")
    ? relativePath
    : promptPath.absolute;
}

function ensureAttachmentBlob(dataRoot: string, bytes: Buffer): string {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const root = join(dataRoot, "attachments");
  mkdirSync(root, { recursive: true });
  const target = join(root, hash);
  if (!existsSync(target)) {
    try {
      writeFileSync(target, bytes, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  return `attachments/${hash}`;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function ensureAttachmentBlobFromFile(
  dataRoot: string,
  source: string,
): Promise<string> {
  const hash = await hashFile(source);
  const root = join(dataRoot, "attachments");
  mkdirSync(root, { recursive: true });
  const target = join(root, hash);
  if (!existsSync(target)) {
    try {
      await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  return `attachments/${hash}`;
}

async function fallbackPathForStoredAttachment(
  dataRoot: string,
  sessionId: string,
  source: PromptPath,
  name: string,
): Promise<string> {
  if (source.root !== "attachment") return source.absolute;
  const root = join(dataRoot, "scratch", sessionId, "replayed");
  mkdirSync(root, { recursive: true });
  const safeName = name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const target = join(root, `${createHash("sha256").update(source.absolute).digest("hex").slice(0, 12)}-${safeName}`);
  if (!existsSync(target)) {
    try {
      await fs.copyFile(source.absolute, target, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  return target;
}

export async function preparePromptAttachments(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  attachments: readonly AgentPromptAttachment[],
  supportsVision: boolean,
  mediaCapabilities: MediaInputCapabilities = {},
  promptContent = "",
  enhanceAudio = false,
  enhanceVideo = false,
  projectKey?: string,
): Promise<PreparedPromptAttachment[]> {
  const prepared: PreparedPromptAttachment[] = [];
  const inputs = { ...mediaCapabilities, supportsVision };
  const enhancements = { supportsAudio: enhanceAudio, supportsVideo: enhanceVideo };
  let inlineBytes = 0;
  const budget = mediaCapabilities.maxInlineRequestBytes;
  const inlineMedia: Array<{ item: PreparedPromptAttachment; bytes: number }> = [];
  if (attachments.filter(attachment => attachment.lineRange !== undefined).length > MAX_FILE_LINE_REFERENCES) {
    throw Object.assign(new Error("Too many file line references"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  const inlineSpans = locateInlinePromptPaths(
    promptContent,
    attachments.map((attachment) => attachment.path),
  );
  for (const [index, attachment] of attachments.entries()) {
    if (attachment.lineRange !== undefined) {
      if (attachment.localReference !== undefined) {
        throw Object.assign(new Error("File references cannot combine a line range and local reference"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const lineRange = parseFileLineRange(attachment.lineRange);
      if (!lineRange || attachment.kind !== "file" || !fileLinePathInProject(attachment.path, projectPath ?? null, undefined, projectKey)) {
        throw Object.assign(new Error("Invalid file line reference for the session project"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const name = attachment.name || attachment.path.split(/[\\/]/).at(-1) || "file";
      const inlinePath = fileLineLabel(attachment.path, lineRange);
      prepared.push({
        message: { kind: "file", name, ref: attachment.path, lineRange, inlinePath },
        fallbackPath: attachment.path,
      });
      continue;
    }
    const file = attachment.localReference === undefined ? undefined
      : await resolveComposerFileReference(dataRoot, projectPath, attachment.path, attachment.localReference, sessionId);
    const localMedia = file && mediaMimeType(file.mimeType, file.name);
    if (file && !supportsMediaMime(localMedia, inputs) && !supportsMediaMime(localMedia, enhancements)) {
      prepared.push({
        message: {
          kind: "file", name: file.name, ref: file.path, mimeType: file.mimeType,
          size: file.size, localReference: file.localReference,
          ...(inlineSpans[index] ? { inlinePath: formatPromptPathText(file.path) } : {}),
        },
        fallbackPath: file.path,
      });
      continue;
    }
    const source: PromptPath | undefined = file ? { absolute: file.path, root: "localMedia", size: file.size }
      : await resolvePromptPath(dataRoot, sessionId, projectPath, attachment.path, projectKey);
    if (!source) {
      throw Object.assign(new Error(`Attachment path is outside the session roots: ${attachment.path}`), {
        errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE,
      });
    }
    const name = file?.name || attachment.name.trim() || source.absolute.split(/[\\/]/).at(-1) || "attachment";
    const mimeType = promptMimeType(source.absolute, file ? file.mimeType : attachment.mimeType, name);
    const isImage = !file && isImagePromptAttachment(attachment, source.absolute);
    const isMedia = Boolean(mediaMimeType(mimeType, name));
    // 大文件已通过本地引用或分块暂存进入会话，不再为直传或持久化复制整份原件。
    if (source.size > MAX_FILE_BYTES && (file || source.root === "scratch")) {
      const reason = isMedia && mediaInlineBytes(source.size, mimeType, inputs) > 0
        ? inlineMediaSizeError(source.size, mimeType, inputs) : undefined;
      prepared.push({
        message: {
          kind: "file", name, ref: source.absolute, mimeType, size: source.size,
          ...(file ? { localReference: file.localReference } : {}),
          ...(isMedia ? { text: reason ?? `超过 ${MAX_FILE_BYTES / 1_000_000} MB 导入上限。` } : {}),
          ...(inlineSpans[index] ? { inlinePath: formatPromptPathText(attachment.path) } : {}),
        },
        fallbackPath: source.absolute,
      });
      continue;
    }
    if (!isImage && !isMedia) {
      prepared.push({
        message: {
          kind: "file",
          name,
          ref: attachment.path,
          ...(mimeType !== "application/octet-stream" ? { mimeType } : {}),
          ...(Number.isFinite(attachment.size) ? { size: attachment.size } : {}),
        },
        fallbackPath: mimeType === SVG_MIME_TYPE && source.root === "attachment"
          ? await fallbackPathForStoredAttachment(dataRoot, sessionId, source, name)
          : displayPromptPath(source, projectPath),
      });
      continue;
    }

    let size = source.size;
    const mediaEnabled = supportsMediaMime(mimeType, inputs);
    const audio = mimeType.startsWith("audio/");
    if (!mediaEnabled && supportsMediaMime(mimeType, enhancements)) {
      const stored = await new MediaStore(join(dataRoot, "attachments")).putFile(source.absolute, mimeType, size);
      prepared.push({
        message: { kind: "file", name, ...stored,
          ...(inlineSpans[index] ? { inlinePath: formatPromptPathText(attachment.path) } : {}) },
        enhancementRef: stored,
        fallbackPath: await fallbackPathForStoredAttachment(dataRoot, sessionId, source, name),
      });
      continue;
    }
    const upload = mediaUploadOptions(mimeType, inputs);
    const read = isImage && supportsVision && (upload || size <= MAX_INLINE_IMAGE_BYTES)
      ? await readImageHeader(source.absolute)
      : undefined;
    // A provider rejects an image past the pixel limit even when the bytes are
    // small; it takes the `@path` fallback instead of poisoning history (#1913).
    const pixelAllowed = !imageExceedsInlineDimensions(probeImageDimensions(read ?? Buffer.alloc(0)));
    let inline = isImage ? supportsVision && (Boolean(upload) || size <= MAX_INLINE_IMAGE_BYTES) && pixelAllowed : mediaEnabled;
    const encodedSize = inline ? mediaInlineBytes(size, mimeType, inputs) : 0;
    let reason: string | undefined;
    if (upload && !upload.inlineFallback && size > upload.maxBytes) {
      if (isImage) throw new Error(`图片超过当前传输方式的 ${(upload.maxBytes / 1_000_000).toFixed(0)}MB 文件上限。`);
      reason = `${audio ? "音频" : "视频"} ${size / 1_000_000} MB 超过当前传输方式的 ${upload.maxBytes / 1_000_000} MB 文件上限。`;
    } else if (isMedia && encodedSize > 0) {
      reason = inlineMediaSizeError(size, mimeType, inputs);
    }
    if (reason) inline = false;
    if (inline) inlineBytes += encodedSize;
    const stored = inline
      ? await new MediaStore(join(dataRoot, "attachments")).putFile(source.absolute, mimeType, size)
      : undefined;
    if (stored) size = stored.size;
    const ref = stored?.ref ?? file?.path ?? (
      source.root === "attachment" && attachment.path.trim().startsWith("attachments/")
        ? attachment.path.trim()
        : await ensureAttachmentBlobFromFile(dataRoot, source.absolute));
    const inlinePath = inlineSpans[index]
      ? formatPromptPathText(attachment.path)
      : undefined;
    const fallbackPath = inline && !isMedia
      ? displayPromptPath(source, projectPath)
      : await fallbackPathForStoredAttachment(
          dataRoot,
          sessionId,
          source,
          name,
        );
    const item: PreparedPromptAttachment = {
      message: {
        kind: isImage ? "image" : "file",
        name,
        ref,
        mimeType,
        size,
        ...(inlinePath ? { inlinePath } : {}),
        ...(reason ? { text: reason } : {}),
        ...(file && !stored ? { localReference: file.localReference } : {}),
      },
      fallbackPath,
      ...(stored ? { mediaRef: stored } : {}),
    };
    prepared.push(item);
    if (inline && isMedia && encodedSize > 0) inlineMedia.push({ item, bytes: encodedSize });
  }
  if (budget !== undefined && inlineBytes >= budget) {
    // 优先移出大文件，保留尽量多的附件和正文顺序；纯图片沿用原限制。
    for (const { item, bytes } of inlineMedia.sort((a, b) => b.bytes - a.bytes)) {
      delete item.mediaRef;
      item.message.text = `附件 Base64 合计达到 ${budget / 1_000_000} MB 请求上限。`;
      inlineBytes -= bytes;
      if (inlineBytes < budget) break;
    }
    if (inlineBytes >= budget) throw new Error(`附件的 Base64 合计已达到 ${budget / 1_000_000} MB 请求上限，请减少附件、缩小文件或分段发送。`);
  }
  // 主模型不能看图时也保留指引页的存储引用，交由音频模型按自身能力选择。
  if (enhanceAudio) {
    const messages = prepared.map(item => item.message);
    for (const item of prepared) {
      if (item.enhancementRef?.mimeType.startsWith("audio/")) {
        item.pointingImages = voicePointingImages(item.message, messages);
      }
    }
  }
  return prepared;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Use the renderer's id for the new user row when it is a UUID the session
 * does not already hold (D288); otherwise mint one. The renderer inserted its
 * optimistic row under that id, so the durable echo lands on the same row.
 */
export function durableUserMessageId(
  requested: unknown,
  existing: ReadonlyArray<{ id?: unknown }>,
): string {
  if (
    typeof requested === "string" &&
    UUID_PATTERN.test(requested) &&
    !existing.some((message) => message?.id === requested)
  ) {
    return requested;
  }
  return crypto.randomUUID();
}

export function appendPromptFallbackPaths(
  content: string,
  attachments: readonly PreparedPromptAttachment[],
): string {
  const paths = attachments
    .filter(attachment => !attachment.message.text)
    .filter((attachment) => !attachment.inlineData && !attachment.mediaRef && !attachment.enhancementRef && !attachment.message.localReference && !attachment.message.lineRange)
    // 已在正文中的原路径无需追加；历史副本的新路径仍需保留。
    .filter(
      (attachment) =>
        attachment.message.inlinePath !== formatPromptPathText(attachment.fallbackPath),
    )
    .map((attachment) => formatFileInsert(attachment.fallbackPath, "file"))
    .join("")
    .trim();
  const text = content.trim();
  const notices = attachments.flatMap(({ message, fallbackPath }) => message.kind === "file" && message.text
    ? [`[媒体未载入，仅提供本地文件引用：${formatPromptPathText(fallbackPath)}；${message.size} 字节。${message.text}]`] : []);
  return appendLocalFileReferenceContext([text, paths, ...notices].filter(Boolean).join("\n"),
    attachments.map(attachment => ({ ...attachment.message, path: attachment.fallbackPath })));
}
