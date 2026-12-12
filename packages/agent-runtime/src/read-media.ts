import { stat } from "node:fs/promises";
import { extname } from "node:path";
import {
  base64ByteLength,
  GEMINI_INLINE_REQUEST_BYTES,
  inlineMediaLimitBytes,
  inlineMediaSizeError,
  mediaMimeType,
  supportsMediaMime,
  mediaReferenceBlock,
  mediaUploadOptions,
  type MediaInputCapabilities,
} from "@pi-desktop/shared";
import { mediaStore } from "./media-store.js";

export type ToolInputCapabilities = MediaInputCapabilities & { supportsVision: boolean };

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif",
};

/** 仅消费宿主 Read 已授权并解析的文件引用，不接受模型直接提供的绝对路径。 */
export async function readMediaToolResult(
  path: string,
  capabilities: ToolInputCapabilities,
  signal?: AbortSignal,
) {
  const mimeType = mediaMimeType(undefined, path) ?? IMAGE_MIME[extname(path).toLowerCase()];
  const details = { path, mimeType };
  const textResult = (text: string, isError = false) => ({
    content: [{ type: "text" as const, text }], details, isError,
  });
  if (!mimeType) return textResult(`无法识别媒体格式：${path}`, true);
  const supported = mimeType.startsWith("image/")
    ? capabilities.supportsVision
    : supportsMediaMime(mimeType, capabilities);
  if (!supported) {
    return textResult(`未载入媒体 ${path}（${mimeType}）：当前模型未启用对应理解能力。图片理解=${capabilities.supportsVision}，音频理解=${capabilities.supportsAudio === true}，视频理解=${capabilities.supportsVideo === true}。可改用支持的素材形式或将能力缺口返回主代理。`);
  }
  const meta = await stat(path);
  if (!meta.isFile()) return textResult(`Read 需要普通文件：${path}`, true);
  const upload = mediaUploadOptions(mimeType, capabilities);
  if (upload && (!upload.inlineFallback || meta.size <= upload.maxBytes)) {
    if (meta.size > upload.maxBytes) return textResult(`媒体 ${path} 超过当前传输方式的 ${(upload.maxBytes / 1_000_000).toFixed(0)}MB 文件上限。`, true);
    const ref = await mediaStore.putFile(path, mimeType, upload.maxBytes, signal);
    signal?.throwIfAborted();
    return {
      content: [{ type: "text" as const, text: `已读取媒体 ${path}（${mimeType}），文件 ${ref.size} 字节，将按当前模型的媒体传输方式发送。` }, mediaReferenceBlock(ref)],
      details: { ...details, fileBytes: ref.size },
      isError: false,
    };
  }
  const error = inlineMediaSizeError(meta.size, mimeType, capabilities);
  if (error) return textResult(`${path}：${error}`, true);
  const budget = mimeType.startsWith("image/") ? GEMINI_INLINE_REQUEST_BYTES : capabilities.maxInlineRequestBytes ?? Infinity;
  if (base64ByteLength(meta.size) >= budget) {
    return textResult(`媒体 ${path} 编码后达到 ${budget / 1_000_000} MB 请求上限，请缩小素材或分段读取。`, true);
  }
  const maxBytes = Math.min(inlineMediaLimitBytes(mimeType, capabilities), Math.floor((budget - 1) / 4) * 3);
  const ref = await mediaStore.putFile(path, mimeType, maxBytes, signal);
  signal?.throwIfAborted();
  const actualEncodedBytes = base64ByteLength(ref.size);
  return {
    content: [
      { type: "text" as const, text: `已读取媒体 ${path}（${mimeType}），文件 ${ref.size} 字节，Base64 ${actualEncodedBytes} 字节。` },
      mediaReferenceBlock(ref),
    ],
    details: { ...details, fileBytes: ref.size, encodedBytes: actualEncodedBytes },
    isError: false,
  };
}
