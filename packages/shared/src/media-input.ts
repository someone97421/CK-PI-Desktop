export type VideoTransport = "base64" | "url" | "provider-file";
export type LitterboxExpiration = "1h" | "12h" | "24h" | "72h";
export type FileHostingHostId = "tflink" | "litterbox" | "uguu" | "storageto" | "tmpfiles" | "imgbed";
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
export const MOONSHOT_MAX_FILE_BYTES = 100 * 1024 * 1024;

export type MediaInputCapabilities = {
  supportsAudio?: boolean;
  supportsVideo?: boolean;
  videoTransport?: VideoTransport;
  maxVideoBytes?: number;
  maxExternalMediaBytes?: number;
};

export function videoUploadByteLimit(mime: string | undefined, capabilities: MediaInputCapabilities): number | undefined {
  const normalized = mediaMimeType(mime) ?? mime?.split(";", 1)[0]?.trim().toLowerCase();
  if (!normalized?.startsWith("video/") || !capabilities.supportsVideo ||
      !capabilities.videoTransport || capabilities.videoTransport === "base64") return undefined;
  return capabilities.maxVideoBytes ?? (capabilities.videoTransport === "provider-file"
    ? MOONSHOT_MAX_FILE_BYTES : LITTERBOX_MAX_FILE_BYTES);
}

export function mediaUploadOptions(
  mime: string | undefined,
  capabilities: MediaInputCapabilities,
): { transport: Exclude<VideoTransport, "base64">; maxBytes: number; inlineFallback?: true } | undefined {
  const transport = capabilities.videoTransport;
  if (transport === undefined || transport === "base64") return undefined;
  const normalized = mediaMimeType(mime) ?? mime?.split(";", 1)[0]?.trim().toLowerCase();
  if (normalized?.startsWith("audio/")) {
    // Provider capabilities enable audio only for Gemini.
    if (capabilities.supportsAudio === true && transport === "url") {
      return { transport, maxBytes: capabilities.maxExternalMediaBytes ?? GEMINI_EXTERNAL_FILE_BYTES, inlineFallback: true };
    }
    return undefined;
  }
  const maxBytes = videoUploadByteLimit(normalized, capabilities);
  if (maxBytes !== undefined && transport === "url" && capabilities.maxExternalMediaBytes !== undefined) {
    return { transport, maxBytes: capabilities.maxExternalMediaBytes, inlineFallback: true };
  }
  return maxBytes === undefined ? undefined : { transport, maxBytes };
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
  return (mime?.startsWith("audio/") === true && capabilities.supportsAudio === true) ||
    (mime?.startsWith("video/") === true && capabilities.supportsVideo === true);
}

export function base64ByteLength(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4;
}
