import { voiceDurationMs } from "@pi-desktop/shared";
import { api } from "../../lib/api";

export function voiceDuration(name: string, mimeType?: string) {
  const ms = voiceDurationMs(name, mimeType);
  if (ms === undefined) return null;
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export async function readVoiceBlob(path: string, sessionId?: string, mimeType = "audio/wav"): Promise<Blob> {
  const type = mimeType === "audio/m4a" ? "audio/mp4" : mimeType;
  if (window.__piDesktopReadRemoteFile) {
    const { blob } = await window.__piDesktopReadRemoteFile({ path, sessionId });
    return blob.type === type ? blob : blob.slice(0, blob.size, type);
  }
  return new Blob([await api.fsReadVoice(path)], { type });
}
