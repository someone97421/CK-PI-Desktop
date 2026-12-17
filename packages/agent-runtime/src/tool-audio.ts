import {
  inlineMediaSizeError, mediaInlineBytes, mediaReferenceBlock, supportsMediaMime,
  type MediaInputCapabilities, type MediaReferenceBlock,
} from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { mediaStore } from "./media-store.js";
import { enhancementFor, summarizeToolMedia, type SessionMedia } from "./audio-enhancement.js";
import { mediaCapabilitiesForProvider } from "./provider-binding.js";

/** 标准媒体块保留顺序；插件的独立音轨字段仍与正文分开。 */
export function splitToolMedia(raw: unknown) {
  const tracks: unknown[] = [];
  const media: Record<string, unknown>[] = [];
  function clean(value: unknown, collect: boolean): unknown {
    if (Array.isArray(value)) {
      return value.filter(item => {
        if (!isRecord(item) || (item.type !== "image" && item.type !== "audio" && item.type !== "video")) return true;
        if (collect) media.push(item);
        return item.type === "image";
      });
    }
    if (!isRecord(value)) return value;
    const result = { ...value };
    if ((isRecord(value.audio) && ("data" in value.audio || "mimeType" in value.audio)) ||
        (Array.isArray(value.audio) && value.audio.some(item => isRecord(item) && "data" in item))) {
      if (collect) tracks.push(value.audio);
      delete result.audio;
    }
    if (Array.isArray(value.content)) result.content = clean(value.content, collect);
    for (const key of ["structuredContent", "details", "blocks"]) {
      if (value[key] && typeof value[key] === "object") result[key] = clean(value[key], false);
    }
    return result;
  }
  return { content: clean(raw, true), tracks, media };
}

export async function toolMediaBlock(
  track: unknown, inputs: MediaInputCapabilities, signal?: AbortSignal, transient = false, session?: SessionMedia,
): Promise<MediaReferenceBlock | { type: "text"; text: string }> {
  const video = isRecord(track) && track.type === "video";
  const kind = video ? "视频" : "音频";
  const skip = (reason: string) => ({ type: "text" as const, text: `[工具${kind}未附带：${reason}]` });
  if (!isRecord(track) || typeof track.mimeType !== "string" || !track.mimeType.startsWith(video ? "video/" : "audio/")) return skip("媒体格式无效");
  const helper = session && !supportsMediaMime(track.mimeType, inputs) ? enhancementFor(session.enhancements, track.mimeType) : undefined;
  const capabilities = helper ? mediaCapabilitiesForProvider(helper.provider) : inputs;
  if (!supportsMediaMime(track.mimeType, capabilities)) return skip(`当前模型未启用${kind}理解能力`);
  const data = typeof track.data === "string" ? track.data.replace(/\s/g, "") : "";
  const size = Buffer.byteLength(data, "base64");
  if (!size || (data.endsWith("=") && data.length % 4 !== 0)) return skip("无效的 Base64 数据");
  const encoded = mediaInlineBytes(size, track.mimeType, capabilities);
  if (encoded) {
    const error = inlineMediaSizeError(size, track.mimeType, capabilities);
    if (error) return skip(error);
    if (encoded >= (capabilities.maxInlineRequestBytes ?? Infinity)) return skip("编码后达到请求体积上限");
  }
  signal?.throwIfAborted();
  let ref;
  try {
    ref = transient ? mediaStore.transientBase64(data, track.mimeType) : await mediaStore.putBase64(data, track.mimeType);
    signal?.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    return skip("Base64 无效或无法保存本地媒体");
  }
  if (!helper) return mediaReferenceBlock(ref);
  try {
    const text = await summarizeToolMedia(helper, ref, kind, signal, transient);
    if (transient) return { type: "text", text };
    session?.register({ ...ref, path: ref.ref, name: kind });
    return { type: "text", text, mediaRef: ref };
  } catch (error) {
    signal?.throwIfAborted();
    return skip(error instanceof Error ? error.message : "辅助模型调用失败");
  }
}
