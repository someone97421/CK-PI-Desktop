import { describe, expect, it } from "vitest";
import {
  base64ByteLength,
  GEMINI_EXTERNAL_FILE_BYTES,
  LITTERBOX_MAX_FILE_BYTES,
  mediaInlineBytes,
  mediaMimeType,
  mediaUploadOptions,
  MOONSHOT_MAX_FILE_BYTES,
  videoUploadByteLimit,
} from "./media-input.js";

const audio = "audio/mpeg";
const video = "video/mp4";

describe("mediaUploadOptions", () => {
  it("sends permitted audio by URL and excludes it from the inline budget", () => {
    const capabilities = { supportsAudio: true, supportsVideo: false, videoTransport: "url" } as const;
    expect(mediaUploadOptions(audio, capabilities)).toEqual({
      transport: "url", maxBytes: GEMINI_EXTERNAL_FILE_BYTES, inlineFallback: true,
    });
    expect(mediaInlineBytes(3, audio, capabilities)).toBe(0);
    expect(mediaUploadOptions(video, capabilities)).toBeUndefined();
    expect(videoUploadByteLimit(audio, capabilities)).toBeUndefined();
  });

  it("counts Gemini files above the external-file limit toward the inline budget", () => {
    const capabilities = {
      supportsAudio: true,
      supportsVideo: true,
      videoTransport: "url",
      maxExternalMediaBytes: GEMINI_EXTERNAL_FILE_BYTES,
    } as const;
    const oversize = GEMINI_EXTERNAL_FILE_BYTES + 1;
    for (const mime of [audio, video]) {
      expect(mediaInlineBytes(GEMINI_EXTERNAL_FILE_BYTES, mime, capabilities)).toBe(0);
      expect(mediaInlineBytes(oversize, mime, capabilities)).toBe(base64ByteLength(oversize));
    }
  });

  it("leaves audio inline in Base64 and provider-file modes", () => {
    for (const videoTransport of [undefined, "base64", "provider-file"] as const) {
      const capabilities = { supportsAudio: true, videoTransport };
      expect(mediaUploadOptions(audio, capabilities)).toBeUndefined();
      expect(mediaInlineBytes(3, audio, capabilities)).toBe(base64ByteLength(3));
    }
  });

  it("preserves the video-only URL and provider-file limits", () => {
    const url = { supportsAudio: false, supportsVideo: true, videoTransport: "url" } as const;
    const providerFile = { ...url, videoTransport: "provider-file" } as const;
    expect(mediaUploadOptions(audio, url)).toBeUndefined();
    expect(mediaUploadOptions(video, url)).toEqual({ transport: "url", maxBytes: LITTERBOX_MAX_FILE_BYTES });
    expect(mediaUploadOptions(video, providerFile)).toEqual({ transport: "provider-file", maxBytes: MOONSHOT_MAX_FILE_BYTES });
    expect(videoUploadByteLimit(video, providerFile)).toBe(MOONSHOT_MAX_FILE_BYTES);
    expect(mediaUploadOptions(video, { ...url, maxVideoBytes: 42 })?.maxBytes).toBe(42);
    expect(mediaUploadOptions("audio/x-wav; charset=binary", {
      supportsAudio: true, videoTransport: "url", maxExternalMediaBytes: 1024,
    })).toEqual({ transport: "url", maxBytes: 1024, inlineFallback: true });
    expect(mediaMimeType("audio/x-wav; charset=binary")).toBe("audio/wav");
    expect(mediaMimeType("video/webm;codecs=vp9")).toBe("video/webm");
  });
});
