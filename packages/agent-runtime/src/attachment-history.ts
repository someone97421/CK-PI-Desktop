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
  canonicalPath?: string;
  size?: number;
  fallbackPath?: string;
  inlined?: boolean;
};

export type AttachmentHistoryContext = MediaInputCapabilities & {
  scratchDir?: string;
  projectPath?: string;
  attachmentsDir?: string;
  supportsVision: boolean;
  /**
   * Maximum aggregate raw image bytes inlined during history restoration
   * (default: 30 MB, hard-capped by MAX_INLINED_IMAGE_HISTORY_BYTES).
   * The newest attachments are considered first; older ones use the safe path fallback.
   */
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
    // 回放由聊天界面按需读取，不在恢复上下文时重新发送历史录音。
    if (voiceDurationMs(attachment.name, attachment.mimeType)) return { attachment };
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
      const media = supportsMediaMime(attachment.mimeType, params);
      const upload = mediaUploadOptions(attachment.mimeType, params);
      const dimensions = supportsVision && attachment.kind === "image" && size <= MAX_INLINE_IMAGE_BYTES
        ? probeImageDimensions(await readImageHeader(canonical))
        : undefined;
      const canInline = media
        ? upload && (!upload.inlineFallback || size <= upload.maxBytes)
          ? size <= upload.maxBytes
          : attachment.mimeType !== undefined && size <= inlineMediaLimitBytes(attachment.mimeType, params)
        : supportsVision && attachment.kind === "image" && size <= MAX_INLINE_IMAGE_BYTES
          && !imageExceedsInlineDimensions(dimensions);
      if (canInline) return { attachment, canonicalPath: canonical, size };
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

  // Newest transcript first, then newest attachment within a message. Charge
  // the byte budget only after the pixel probe accepts the file. A tall
  // screenshot keeps the path fallback (#1913) and must not starve an older
  // image that still fits. Images past the remaining budget are not read.
  let remainingBytes = maxInlinedImageBytes;
  let remainingMediaBytes = params.maxInlineRequestBytes ?? Infinity;
  const inlineCandidates: ResolvedAttachment[] = [];
  for (let messageIndex = resolvedHistory.length - 1; messageIndex >= 0; messageIndex--) {
    const resolved = resolvedHistory[messageIndex];
    if (!resolved) continue;
    for (let attachmentIndex = resolved.length - 1; attachmentIndex >= 0; attachmentIndex--) {
      const item = resolved[attachmentIndex];
      if (!item?.canonicalPath || item.size === undefined) continue;
      inlineCandidates.push(item);
    }
  }

  const store = new MediaStore(params.attachmentsDir);
  for (const item of inlineCandidates) {
    if (item.size === undefined) continue;
    const media = supportsMediaMime(item.attachment.mimeType, params);
    const inlineBytes = mediaInlineBytes(item.size, item.attachment.mimeType, params);
    if (inlineBytes >= remainingMediaBytes || (!media && item.size > remainingBytes)) continue;
    try {
      if ((await stat(item.canonicalPath!)).size !== item.size) continue;
      const mediaRef = await store.putFile(
        item.canonicalPath!,
        item.attachment.mimeType ?? "image/png",
        item.size,
      );
      if (!media) remainingBytes -= item.size;
      remainingMediaBytes -= inlineBytes;
      item.attachment = { ...item.attachment, mediaRef };
      item.inlined = true;
    } catch {
      // A failed transient read should not prevent the remaining history restoring.
    }
  }

  const fallbackTasks: Promise<void>[] = [];
  for (const resolved of resolvedHistory) {
    if (!resolved) continue;
    for (const item of resolved) {
      if (!item.canonicalPath || item.inlined) continue;
      fallbackTasks.push(
        (async () => {
          try {
            item.fallbackPath = await replayedAttachmentPath(
              params,
              item.attachment,
              item.canonicalPath!,
            );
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
    let text = message.content;
    for (const { attachment } of resolved) {
      if (attachment.inlinePath && voiceDurationMs(attachment.name, attachment.mimeType)) {
        text = text.replace(attachment.inlinePath, "[历史语音未附带]");
      }
    }
    const content = text.trim()
      ? fallbackPaths ? `${text}\n${fallbackPaths}` : text
      : fallbackPaths || (resolved.some(item => voiceDurationMs(item.attachment.name, item.attachment.mimeType))
        ? "[历史语音未附带]" : "");
    return {
      ...message,
      content,
      attachments: resolved.map((item) => item.attachment),
    };
  });
}
