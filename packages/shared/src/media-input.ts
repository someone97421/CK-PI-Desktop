import { isMediaReference, type MediaReference } from "./media-reference.js";
import type { MessageAttachment } from "./types/messages.js";

export type VideoTransport = "base64" | "url";
export type AudioTransport = VideoTransport | "data-format";
export type LitterboxExpiration = "1h" | "12h" | "24h" | "72h";
export type FileHostingHostId = "tflink" | "litterbox" | "uguu" | "tmpfiles" | "imgbed" | "uguume" | "qurl";
export type FileHostingHost = { id: FileHostingHostId; enabled: boolean };
export type FileHostingSettings = {
  enabled?: boolean;
  hosts?: FileHostingHost[];
  cacheHours?: number;
  tflink?: { userId: string };
  imgbed?: { dir: string; randomPath: boolean };
  litterbox?: { enabled: boolean; expiration: LitterboxExpiration };
};
export type NormalizedFileHostingSettings = Required<FileHostingSettings>;
export type FileHostingTestInput = { hostId: FileHostingHostId; settings: FileHostingSettings };
export type FileHostingTestResult = {
  ok: boolean;
  elapsedMs: number;
  error?: string;
  cleanup?: "deleted" | "expires" | "failed";
  cleanupError?: string;
};

export const GEMINI_INLINE_REQUEST_BYTES = 100_000_000;
export const GEMINI_EXTERNAL_FILE_BYTES = 15_000_000;
export const LITTERBOX_MAX_FILE_BYTES = 1_000_000_000;
export const DEFAULT_INLINE_AUDIO_MB = 10;
export const DEFAULT_INLINE_VIDEO_MB = 20;

const recordingName = /^pi-voice-([1-9]\d*)(?:-([a-f0-9]{32}))?\.wav$/;

/** 录音沿用 WAV 附件，文件名中的时长供两端离线展示。 */
export function voiceDurationMs(name?: string, mimeType?: string): number | undefined {
  const match = mimeType === "audio/wav" && name?.match(recordingName);
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : undefined;
}

/** 配对标记随附件名穿过草稿和历史。只取同一次录音的指引页，不按相邻位置猜测。 */
export function voicePointingImages(voice: MessageAttachment, attachments: readonly MessageAttachment[]): MediaReference[] | undefined {
  const group = voice.mimeType === "audio/wav" && voice.name.match(recordingName)?.[2];
  if (!group) return;
  const pages = new Map<number, MediaReference>();
  for (const { kind, name, ref, mimeType, size } of attachments) {
    if (kind !== "image" || mimeType !== "image/webp") continue;
    const match = name.match(/^pi-point-(\d+)-\d+ms-([a-f0-9]{32})\.webp$/);
    if (match?.[2] !== group) continue;
    const image = { ref, mimeType, size };
    if (isMediaReference(image)) pages.set(Number(match[1]), image);
  }
  if (pages.size) return [...pages].sort(([a], [b]) => a - b).map(([, image]) => image);
}

export type MediaInputCapabilities = {
  supportsVision?: boolean;
  supportsAudio?: boolean;
  supportsVideo?: boolean;
  imageTransport?: VideoTransport;
  audioTransport?: AudioTransport;
  videoTransport?: VideoTransport;
  maxInlineAudioMB?: number;
  maxInlineVideoMB?: number;
  maxInlineRequestBytes?: number;
  maxExternalMediaBytes?: number;
};

export function mediaUploadOptions(mime: string | undefined, capabilities: MediaInputCapabilities) {
  const normalized = mediaMimeType(mime) ?? mime;
  if (!supportsMediaMime(normalized, capabilities)) return undefined;
  // Gemini 的旧配置共用音视频开关；其他线路不得从视频设置推断图片或音频外发意图。
  const transport = normalized?.startsWith("image/") ? capabilities.imageTransport
    : normalized?.startsWith("audio/") && capabilities.maxExternalMediaBytes === undefined
      ? capabilities.audioTransport : capabilities.videoTransport;
  if (transport !== "url") return undefined;
  return capabilities.maxExternalMediaBytes !== undefined
    ? { maxBytes: capabilities.maxExternalMediaBytes, inlineFallback: true }
    : { maxBytes: LITTERBOX_MAX_FILE_BYTES, inlineFallback: false };
}

export function inlineMediaLimitBytes(mime: string, capabilities: MediaInputCapabilities): number {
  if (mime.startsWith("audio/")) return (capabilities.maxInlineAudioMB ?? DEFAULT_INLINE_AUDIO_MB) * 1_000_000;
  if (mime.startsWith("video/")) return (capabilities.maxInlineVideoMB ?? DEFAULT_INLINE_VIDEO_MB) * 1_000_000;
  return Infinity;
}

export function inlineMediaSizeError(size: number, mime: string, capabilities: MediaInputCapabilities): string | undefined {
  const limit = inlineMediaLimitBytes(mime, capabilities);
  if (size <= limit) return undefined;
  const kind = mime.startsWith("audio/") ? "音频" : "视频";
  return `${kind}文件 ${size / 1_000_000} MB 超过当前模型的 Base64 单文件上限 ${limit / 1_000_000} MB，可在模型高级设置中调整。`;
}

export function mediaInlineBytes(size: number, mime: string | undefined, capabilities: MediaInputCapabilities): number {
  const upload = mediaUploadOptions(mime, capabilities);
  return upload && (!upload.inlineFallback || size <= upload.maxBytes) ? 0 : base64ByteLength(size);
}

export const MEDIA_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  wav: "audio/wav", mp3: "audio/mpeg", aiff: "audio/aiff", aif: "audio/aiff",
  aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg", flac: "audio/flac",
  m4a: "audio/m4a", opus: "audio/opus", mp4: "video/mp4", m4v: "video/mp4",
  mpeg: "video/mpeg", mpg: "video/mpeg", mov: "video/mov", avi: "video/avi",
  flv: "video/x-flv", webm: "video/webm", wmv: "video/wmv", "3gp": "video/3gpp",
};

export function mediaMimeType(supplied?: string, ...names: Array<string | undefined>): string | undefined {
  const mime = supplied?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime?.startsWith("audio/") || mime?.startsWith("video/")) {
    return ({ "audio/x-wav": "audio/wav", "audio/x-m4a": "audio/m4a",
      "video/quicktime": "video/mov", "video/x-msvideo": "video/avi",
      "video/x-ms-wmv": "video/wmv" } as Record<string, string>)[mime] ?? mime;
  }
  if (mime && mime !== "application/octet-stream") return undefined;
  for (const name of names) {
    const found = MEDIA_MIME_BY_EXTENSION[name?.split(".").at(-1)?.toLowerCase() ?? ""];
    if (found) return found;
  }
  return undefined;
}

export function supportsMediaMime(mime: string | undefined, capabilities: MediaInputCapabilities): boolean {
  return (mime?.startsWith("image/") === true && capabilities.supportsVision === true) ||
    (mime?.startsWith("audio/") === true && capabilities.supportsAudio === true) ||
    (mime?.startsWith("video/") === true && capabilities.supportsVideo === true);
}

export function base64ByteLength(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4;
}
