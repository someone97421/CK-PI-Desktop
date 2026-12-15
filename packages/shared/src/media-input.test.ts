import { describe, expect, it } from "vitest";
import {
  base64ByteLength, GEMINI_EXTERNAL_FILE_BYTES, inlineMediaSizeError, LITTERBOX_MAX_FILE_BYTES,
  mediaInlineBytes, mediaMimeType, mediaUploadOptions,
  supportsVoiceInput, voiceDurationMs,
} from "./media-input.js";

const audio = "audio/mpeg";
const video = "video/mp4";
const chat = { supportsAudio: true, supportsVideo: true, videoTransport: "url" } as const;
const gemini = { ...chat, maxExternalMediaBytes: GEMINI_EXTERNAL_FILE_BYTES };

it("录音只接受已开启原声音频的 Responses 和原生 Gemini 线路", () => {
  for (const api of ["openai-responses", "google-generative-ai"]) {
    expect(supportsVoiceInput(api, true)).toBe(true);
    expect(supportsVoiceInput(api, false)).toBe(false);
  }
  expect(supportsVoiceInput("openai-completions", true)).toBe(false);
  expect(voiceDurationMs("pi-voice-1234.wav", "audio/wav")).toBe(1234);
  expect(voiceDurationMs("demo-voice-1234.wav", "audio/wav")).toBeUndefined();
});

describe("Base64 单文件上限", () => {
  it.each([[audio, 10], [video, 20]] as const)("%s 按原文件大小计算，允许恰好达到默认值", (mime, mb) => {
    expect(inlineMediaSizeError(mb * 1_000_000, mime, {})).toBeUndefined();
    expect(inlineMediaSizeError(mb * 1_000_000 + 1, mime, {})).toContain(`${mb} MB`);
  });

  it("两个上限独立，允许小数和大于 100 MB 的自定义值，不影响图片", () => {
    const limits = { maxInlineAudioMB: 0.5, maxInlineVideoMB: 125 };
    expect(inlineMediaSizeError(500_001, audio, limits)).toContain("0.5 MB");
    expect(inlineMediaSizeError(125_000_000, video, limits)).toBeUndefined();
    expect(inlineMediaSizeError(125_000_001, video, limits)).toContain("125 MB");
    expect(inlineMediaSizeError(125_000_001, "image/png", limits)).toBeUndefined();
  });
});

describe("媒体 URL 传输", () => {
  it("Chat 只上传视频，音频始终计入内联体积", () => {
    expect(mediaUploadOptions(audio, chat)).toBeUndefined();
    expect(mediaInlineBytes(3, audio, chat)).toBe(4);
    expect(mediaUploadOptions(video, chat)).toEqual({ maxBytes: LITTERBOX_MAX_FILE_BYTES, inlineFallback: false });
    expect(mediaInlineBytes(3, video, chat)).toBe(0);
    expect(mediaUploadOptions(video, { ...chat, supportsVideo: false })).toBeUndefined();
  });

  it("Gemini 音视频超过外链限制后按 Base64 计算", () => {
    const oversize = GEMINI_EXTERNAL_FILE_BYTES + 1;
    for (const mime of [audio, video]) {
      expect(mediaInlineBytes(GEMINI_EXTERNAL_FILE_BYTES, mime, gemini)).toBe(0);
      expect(mediaInlineBytes(oversize, mime, gemini)).toBe(base64ByteLength(oversize));
      expect(mediaUploadOptions(mime, { ...gemini, videoTransport: "base64" })).toBeUndefined();
    }
    expect(mediaUploadOptions("audio/x-wav; charset=binary", gemini)).toEqual({
      maxBytes: GEMINI_EXTERNAL_FILE_BYTES, inlineFallback: true,
    });
    expect(mediaMimeType("audio/x-wav; charset=binary")).toBe("audio/wav");
    expect(mediaMimeType("video/webm;codecs=vp9")).toBe("video/webm");
  });
});
