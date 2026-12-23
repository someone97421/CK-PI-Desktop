import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
  imageExceedsInlineDimensions,
  omittedImageNotice,
  probeImageDimensions,
  type MediaReference,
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
import { mediaStore, readImageHeader } from "./media-store.js";
import { enhancementFor, summarizeToolMedia, type Enhancements } from "./audio-enhancement.js";
import { mediaCapabilitiesForProvider } from "./provider-binding.js";

export type ToolInputCapabilities = MediaInputCapabilities & { supportsVision: boolean };

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif",
};

/** 仅消费宿主 Read 已授权并解析的文件引用，不接受模型直接提供的绝对路径。 */
export async function readMediaToolResult(
  path: string,
  inputs: ToolInputCapabilities,
  signal?: AbortSignal,
  enhancements: Enhancements = {},
) {
  const mimeType = mediaMimeType(undefined, path) ?? IMAGE_MIME[extname(path).toLowerCase()];
  const details = { path, mimeType };
  const textResult = (text: string, isError = false) => ({
    content: [{ type: "text" as const, text }], details, isError,
  });
  if (!mimeType) return textResult(`无法识别媒体格式：${path}`, true);
  const helper = supportsMediaMime(mimeType, inputs) ? undefined : enhancementFor(enhancements, mimeType);
  const capabilities = helper ? mediaCapabilitiesForProvider(helper.provider) : inputs;
  if (!supportsMediaMime(mimeType, capabilities)) {
    return textResult(`未载入媒体 ${path}（${mimeType}）：当前模型未启用对应理解能力。图片理解=${inputs.supportsVision}，音频理解=${inputs.supportsAudio === true}，视频理解=${inputs.supportsVideo === true}。可改用支持的素材形式或将能力缺口返回主代理。`);
  }
  const meta = await stat(path);
  if (!meta.isFile()) return textResult(`Read 需要普通文件：${path}`, true);
  if (mimeType.startsWith("image/")) {
    const dimensions = probeImageDimensions(await readImageHeader(path));
    if (imageExceedsInlineDimensions(dimensions)) return textResult(omittedImageNotice(dimensions));
  }
  async function result(ref: MediaReference, encodedBytes?: number) {
    signal?.throwIfAborted();
    const info = { ...details, fileBytes: ref.size };
    if (helper) {
      const text = await summarizeToolMedia(helper, ref, basename(path), signal);
      return { content: [{ type: "text" as const, text: `已读取 ${path}\n${text}` }],
        details: { ...info, mediaRef: ref }, isError: false };
    }
    const transport = encodedBytes === undefined ? "将按当前模型的媒体传输方式发送" : `Base64 ${encodedBytes} 字节`;
    return {
      content: [{ type: "text" as const, text: `已读取媒体 ${path}（${ref.mimeType}），文件 ${ref.size} 字节，${transport}。` }, mediaReferenceBlock(ref)],
      details: { ...info, ...(encodedBytes === undefined ? {} : { encodedBytes }) }, isError: false,
    };
  }
  const upload = mediaUploadOptions(mimeType, capabilities);
  if (upload && (!upload.inlineFallback || meta.size <= upload.maxBytes)) {
    if (meta.size > upload.maxBytes) return textResult(`媒体 ${path} 超过当前传输方式的 ${(upload.maxBytes / 1_000_000).toFixed(0)}MB 文件上限。`, true);
    return result(await mediaStore.putFile(path, mimeType, upload.maxBytes, signal));
  }
  const error = inlineMediaSizeError(meta.size, mimeType, capabilities);
  if (error) return textResult(`未载入原件 ${path}（${mimeType}，${meta.size} 字节）：${error} 单段上限 ${inlineMediaLimitBytes(mimeType, capabilities)} 字节。`, true);
  const budget = mimeType.startsWith("image/") ? GEMINI_INLINE_REQUEST_BYTES : capabilities.maxInlineRequestBytes ?? Infinity;
  if (base64ByteLength(meta.size) >= budget) {
    return textResult(`媒体 ${path} 编码后达到 ${budget / 1_000_000} MB 请求上限，请缩小素材或分段读取。`, true);
  }
  const maxBytes = Math.min(inlineMediaLimitBytes(mimeType, capabilities), Math.floor((budget - 1) / 4) * 3);
  const ref = await mediaStore.putFile(path, mimeType, maxBytes, signal);
  return result(ref, base64ByteLength(ref.size));
}
