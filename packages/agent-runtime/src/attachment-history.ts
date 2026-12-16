/** Session-root-confined attachment hydration for restored user messages. */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { MediaStore } from "./media-store.js";
import {
  formatFileInsert,
  imageExceedsInlineDimensions,
  isSvgAttachment,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINED_IMAGE_HISTORY_BYTES,
  probeImageDimensions,
  SVG_MIME_TYPE,
  voiceDurationMs,
  mediaMimeType,
  supportsMediaMime,
  mediaInlineBytes,
  mediaUploadOptions,
  inlineMediaLimitBytes,
  type MediaInputCapabilities,
  type MessageAttachment,
  type UiMessage,
} from "@pi-desktop/shared";

type ResolvedAttachment = {
  attachment: MessageAttachment;
  inline?: { path: string; size: number; requestBytes: number; historyBytes: number };
  fallbackPath?: string;
};

export type AttachmentHistoryContext = MediaInputCapabilities & {
  scratchDir?: string;
  projectPath?: string;
  attachmentsDir?: string;
  supportsVision: boolean;
  /** 图片与用户录音共享的历史原始字节预算，默认及上限均为 30 MB。 */
  maxInlinedImageBytes?: number;
};

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function replayedAttachmentPath(
  params: AttachmentHistoryContext,
  attachment: NonNullable<UiMessage["attachments"]>[number],
  source: string,
): Promise<string> {
  if (!params.scratchDir || !attachment.ref.startsWith("attachments/")) {
    return source;
  }
  const root = resolve(params.scratchDir, "replayed");
  await mkdir(root, { recursive: true });
  const safeName =
    attachment.name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const suffix = createHash("sha256")
    .update(attachment.ref)
    .digest("hex")
    .slice(0, 12);
  const target = resolve(root, `${safeName}-${suffix}`);
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  return target;
}

async function readImageHeader(path: string): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function hydrateAttachmentHistory(
  history: UiMessage[],
  params: AttachmentHistoryContext,
): Promise<UiMessage[]> {
  const supportsVision = params.supportsVision;
  const requestedBudget = params.maxInlinedImageBytes;
  const maxInlinedImageBytes =
    requestedBudget === undefined || !Number.isFinite(requestedBudget)
      ? MAX_INLINED_IMAGE_HISTORY_BYTES
      : Math.min(
          MAX_INLINED_IMAGE_HISTORY_BYTES,
          Math.max(0, Math.floor(requestedBudget)),
        );
  const roots = [
    params.scratchDir,
    params.projectPath,
    params.attachmentsDir,
  ].filter((value): value is string => Boolean(value));
  const canonicalRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return undefined;
      }
    }),
  );

  const resolveAttachment = async (
    sourceAttachment: NonNullable<UiMessage["attachments"]>[number],
  ): Promise<ResolvedAttachment> => {
    if (sourceAttachment.kind === "session") {
      return { attachment: { ...sourceAttachment, data: undefined, mediaRef: undefined } };
    }
    // History from the host never contains transient data. Strip stale in-memory
    // payloads as well so a caller cannot bypass the aggregate hydration budget.
    const cleanAttachment: MessageAttachment = {
      ...sourceAttachment,
      data: undefined,
      mediaRef: undefined,
      mimeType: mediaMimeType(sourceAttachment.mimeType, sourceAttachment.name, sourceAttachment.ref) ?? sourceAttachment.mimeType,
    };
    const attachment: MessageAttachment = isSvgAttachment(
      sourceAttachment.mimeType,
      sourceAttachment.name,
      sourceAttachment.ref,
    )
      ? { ...cleanAttachment, kind: "file", mimeType: SVG_MIME_TYPE }
      : cleanAttachment;
    const ref = attachment.ref.trim();
    if (!ref) return { attachment };
    const candidate =
      ref.startsWith("attachments/") && params.attachmentsDir
        ? resolve(params.attachmentsDir, ref.slice("attachments/".length))
        : isAbsolute(ref)
          ? resolve(ref)
          : params.projectPath
            ? resolve(params.projectPath, ref)
            : undefined;
    if (!candidate) return { attachment };
    try {
      const canonical = await realpath(candidate);
      if (!canonicalRoots.some((root) => root && pathInside(root, canonical))) {
        return { attachment };
      }
      const size = (await stat(canonical)).size;
      const recording = voiceDurationMs(attachment.name, attachment.mimeType);
      const media = supportsMediaMime(attachment.mimeType, params) && (!recording || params.supportsVoiceInput);
      if (!media && attachment.audioUnderstanding) return { attachment };
      // 用户录音只内联，即使线路允许将普通音视频转成外链。
      const transport = recording ? { ...params, videoTransport: "base64" as const } : params;
      const upload = mediaUploadOptions(attachment.mimeType, transport);
      const dimensions = supportsVision && attachment.kind === "image" && size <= MAX_INLINE_IMAGE_BYTES
        ? probeImageDimensions(await readImageHeader(canonical))
        : undefined;
      const canInline = media
        ? upload && (!upload.inlineFallback || size <= upload.maxBytes)
          ? size <= upload.maxBytes
          : attachment.mimeType !== undefined && size <= inlineMediaLimitBytes(attachment.mimeType, params)
        : supportsVision && attachment.kind === "image" && size <= MAX_INLINE_IMAGE_BYTES
          && !imageExceedsInlineDimensions(dimensions);
      if (canInline) return {
        attachment,
        inline: {
          path: canonical, size,
          requestBytes: mediaInlineBytes(size, attachment.mimeType, transport),
          historyBytes: !media || recording ? size : 0,
        },
      };
      return {
        attachment,
        fallbackPath: await replayedAttachmentPath(
          params,
          attachment,
          canonical,
        ),
      };
    } catch {
      return { attachment };
    }
  };

  const resolvedHistory = await Promise.all(
    history.map(async (message) => {
      if (message.role !== "user" || !message.attachments?.length) return undefined;
      return Promise.all(message.attachments.map(resolveAttachment));
    }),
  );

  // 从新到旧选取，只有成功恢复的附件才消耗预算。
  let remainingBytes = maxInlinedImageBytes;
  let remainingMediaBytes = params.maxInlineRequestBytes ?? Infinity;
  const store = new MediaStore(params.attachmentsDir);
  for (let messageIndex = resolvedHistory.length - 1; messageIndex >= 0; messageIndex--) {
    const resolved = resolvedHistory[messageIndex];
    if (!resolved) continue;
    for (let attachmentIndex = resolved.length - 1; attachmentIndex >= 0; attachmentIndex--) {
      const item = resolved[attachmentIndex];
      if (!item?.inline) continue;
      const { path, size, requestBytes, historyBytes } = item.inline;
      if (requestBytes >= remainingMediaBytes || historyBytes > remainingBytes) continue;
      try {
        if ((await stat(path)).size !== size) continue;
        const mediaRef = await store.putFile(path, item.attachment.mimeType ?? "image/png", size);
        remainingBytes -= historyBytes;
        remainingMediaBytes -= requestBytes;
        item.attachment = { ...item.attachment, mediaRef };
      } catch {
        // 单个附件读取失败时继续恢复其他历史，并在下方保留文件引用。
      }
    }
  }

  const fallbackTasks: Promise<void>[] = [];
  for (const resolved of resolvedHistory) {
    if (!resolved) continue;
    for (const item of resolved) {
      if (!item.inline || item.attachment.mediaRef) continue;
      const { path } = item.inline;
      fallbackTasks.push(
        (async () => {
          try {
            item.fallbackPath = await replayedAttachmentPath(params, item.attachment, path);
          } catch {
            // Path fallback is best-effort, matching the existing restore contract.
          }
        })(),
      );
    }
  }
  await Promise.all(fallbackTasks);

  return history.map((message, index) => {
    const resolved = resolvedHistory[index];
    if (!resolved) return message;
    const fallbackPaths = resolved
      .filter(
        (item) =>
          Boolean(item.fallbackPath) &&
          // A path the message already names at the user's own position needs no
          // second copy at the end; a rewritten replay copy still travels.
          formatFileInsert(item.fallbackPath!, "file").trim() !== item.attachment.inlinePath,
      )
      .map((item) => formatFileInsert(item.fallbackPath!, "file"))
      .join("")
      .trim();
    const content = message.content.trim()
      ? fallbackPaths ? `${message.content}\n${fallbackPaths}` : message.content
      : fallbackPaths;
    return {
      ...message,
      content,
      attachments: resolved.map((item) => item.attachment),
    };
  });
}
