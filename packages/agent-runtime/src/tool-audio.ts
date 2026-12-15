import {
  inlineMediaSizeError, mediaInlineBytes, mediaReferenceBlock, supportsMediaMime,
  type MediaInputCapabilities, type MediaReferenceBlock,
} from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { mediaStore } from "./media-store.js";

/** 在文本、详情和回放分流之前摘出音轨；结构化副本也不能带回原始字节。 */
export function splitToolAudio(raw: unknown) {
  const tracks: unknown[] = [];
  function clean(value: unknown, collect: boolean): unknown {
    if (Array.isArray(value)) {
      return value.filter(item => {
        if (!isRecord(item) || item.type !== "audio") return true;
        if (collect) tracks.push(item);
        return false;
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
  return { content: clean(raw, true), tracks };
}

export async function toolAudioBlock(
  tracks: unknown[], capabilities: MediaInputCapabilities, signal?: AbortSignal,
  transient = false,
): Promise<MediaReferenceBlock | { type: "text"; text: string } | undefined> {
  if (!tracks.length) return undefined;
  const skip = (reason: string) => ({ type: "text" as const, text: `[工具音频未附带：${reason}]` });
  if (tracks.length !== 1) return skip("仅支持单条音轨");
  const track = tracks[0];
  if (!isRecord(track) || track.mimeType !== "audio/mpeg") return skip("仅支持 audio/mpeg");
  if (!supportsMediaMime(track.mimeType, capabilities)) return skip("当前模型未启用音频理解能力");
  const data = typeof track.data === "string" ? track.data.replace(/\s/g, "") : "";
  const size = Buffer.byteLength(data, "base64");
  if (!size || (data.endsWith("=") && data.length % 4 !== 0)) return skip("无效的 Base64 音轨");
  const encoded = mediaInlineBytes(size, track.mimeType, capabilities);
  if (encoded) {
    const error = inlineMediaSizeError(size, track.mimeType, capabilities);
    if (error) return skip(error);
    if (encoded >= (capabilities.maxInlineRequestBytes ?? Infinity)) return skip("编码后达到请求体积上限");
  }
  signal?.throwIfAborted();
  try {
    const ref = transient ? mediaStore.transientBase64(data, track.mimeType) : await mediaStore.putBase64(data, track.mimeType);
    signal?.throwIfAborted();
    return mediaReferenceBlock(ref);
  } catch {
    signal?.throwIfAborted();
    return skip("Base64 无效或无法保存本地音轨");
  }
}
