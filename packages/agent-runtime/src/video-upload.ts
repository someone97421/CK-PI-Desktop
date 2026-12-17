import { uploadToPublicFileHosting } from "./public-file-hosting.js";
import { mediaMimeType, type FileHostingSettings, type MediaReference } from "@pi-desktop/shared";
import type { MediaStore } from "./media-store.js";

function fileName(ref: MediaReference): string {
  if (ref.mimeType.startsWith("image/")) {
    const subtype = ref.mimeType.slice("image/".length);
    return `image.${subtype === "jpeg" ? "jpg" : subtype}`;
  }
  const mime = mediaMimeType(ref.mimeType);
  if (mime?.startsWith("audio/")) {
    const extension: Readonly<Record<string, string>> = {
      "audio/wav": "wav", "audio/wave": "wav", "audio/vnd.wave": "wav",
      "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/aiff": "aiff", "audio/x-aiff": "aiff",
      "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac", "audio/x-flac": "flac",
      "audio/m4a": "m4a", "audio/mp4": "m4a", "audio/opus": "opus", "audio/webm": "webm",
    };
    return `audio.${extension[mime] ?? "bin"}`;
  }
  const extension: Readonly<Record<string, string>> = {
    "video/mp4": "mp4", "video/mov": "mov", "video/quicktime": "mov",
    "video/mpeg": "mpeg", "video/avi": "avi", "video/x-flv": "flv",
    "video/webm": "webm", "video/wmv": "wmv", "video/3gpp": "3gp",
  };
  return `video.${(mime && extension[mime]) || "mp4"}`;
}

export function uploadMedia(ref: MediaReference, store: MediaStore, fileHosting?: FileHostingSettings, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return uploadToPublicFileHosting(
    ref.ref, () => store.blob(ref, signal), fileName(ref), ref.mimeType, ref.size, fileHosting, signal,
  );
}
