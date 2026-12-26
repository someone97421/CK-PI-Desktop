import { afterEach, expect, it, vi } from "vitest";
import { inferMedia } from "./audio-inference.js";
import { mediaStore } from "./media-store.js";
import { genericModelConfig } from "./model-capabilities.js";

function fixture(text = " 结果 ", finishReason = "STOP") {
  const modelId = "gemini-2.5-flash";
  const resolveAuth = vi.fn(async () => ({ apiKey: "fixture-key" }));
  const provider = {
    id: "fixture", name: "Fixture", vendorKey: "custom", apiStyle: "google_generative_ai",
    modelId, apiKey: "", resolveAuth, baseUrl: "https://provider.invalid/v1beta",
    supportsReasoning: false, supportedThinkingLevels: [],
    modelConfig: { ...genericModelConfig(modelId), supportsAudio: true, supportsVideo: true, webSearch: true, maxInlineAudioMB: 1 },
  };
  const input = {
    provider, thinkingLevel: "omit" as const, systemPrompt: "系统", text: "", history: [], name: "录音.wav",
    mediaRef: mediaStore.transientBase64("AQID", "audio/wav"),
  };
  const request = vi.fn(async (_url: unknown, _init?: RequestInit) => {
    const candidates = [{ content: { role: "model", parts: [{ text }] }, finishReason }];
    return new Response(`data: ${JSON.stringify({ candidates })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", request);
  return { input, request };
}
afterEach(() => vi.unstubAllGlobals());

it.each([["audio/wav", ""], ["audio/wav", "当前正文"], ["video/mp4", "描述画面"]])("经真实适配器内联 %s 且不追加指令或工具：%s", async (mimeType, text) => {
  const { input, request } = fixture();
  const history = [{ role: "user" as const, text: "问" }, { role: "assistant" as const, text: "答" }];
  const mediaRef = mediaStore.transientBase64("AQID", mimeType);
  await expect(inferMedia({ ...input, name: mimeType === "video/mp4" ? "片段.mp4" : input.name, mediaRef, history, text })).resolves.toBe("结果");
  expect(input.provider.resolveAuth).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(request.mock.calls[0][1]?.body));
  expect(body.systemInstruction.parts).toEqual([{ text: "系统" }]);
  expect(body.tools).toBeUndefined();
  expect(body.contents).toEqual([
    { role: "user", parts: [{ text: "问" }] },
    { role: "model", parts: [{ text: "答" }] },
    { role: "user", parts: [...(text ? [{ text }] : []), { inlineData: { mimeType, data: "AQID" } }] },
  ]);
});

it("一次增强请求按顺序带上录音和带时间戳的指引页，不改写提示词", async () => {
  const { input, request } = fixture();
  input.provider.modelConfig.input = ["text", "image"];
  const pointingImages = ["BAUG", "BwgJ"].map(data => mediaStore.transientBase64(data, "image/webp"));
  await inferMedia({ ...input, pointingImages });
  expect(request).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(request.mock.calls[0][1]?.body));
  expect(body.systemInstruction.parts).toEqual([{ text: "系统" }]);
  expect(body.contents).toEqual([{ role: "user", parts: [
    { inlineData: { mimeType: "audio/wav", data: "AQID" } },
    { inlineData: { mimeType: "image/webp", data: "BAUG" } },
    { inlineData: { mimeType: "image/webp", data: "BwgJ" } },
  ] }]);
});

it.each(["omit", "low", "high"] as const)("Responses 音频请求使用所选推理档位 %s，并脱敏参数错误", async thinkingLevel => {
  const { input, request } = fixture();
  const modelId = "audio-model";
  const provider = {
    ...input.provider, apiStyle: "responses", modelId, apiKey: "fixture-key", supportsReasoning: true,
    modelConfig: { ...genericModelConfig(modelId), supportsAudio: true, reasoning: true },
  };
  request.mockResolvedValue(new Response(JSON.stringify({ error: {
    message: "unsupported reasoning effort: fixture-key data:audio/wav;base64,AQID", type: "invalid_request_error",
  } }), { status: 400, headers: { "content-type": "application/json" } }));
  const result = inferMedia({ ...input, provider, thinkingLevel });
  await expect(result).rejects.toThrow(/HTTP 400.*unsupported reasoning effort/);
  await expect(result).rejects.not.toThrow(/fixture-key|AQID/);
  const body = JSON.parse(String(request.mock.calls[0][1]?.body));
  if (thinkingLevel === "omit") expect(body).not.toHaveProperty("reasoning");
  else expect(body.reasoning.effort).toBe(thinkingLevel);
  expect(body.input.at(-1).content).toEqual([{ type: "input_audio", audio_url: "data:audio/wav;base64,AQID" }]);
});

it("取消、体积超限和模型不支持时不请求认证", async () => {
  const { input, request } = fixture();
  await expect(inferMedia({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  await expect(inferMedia({ ...input, mediaRef: { ...input.mediaRef, size: 1000001 } })).rejects.toThrow("上限");
  input.provider.modelConfig.supportsVideo = false;
  await expect(inferMedia({ ...input, mediaRef: mediaStore.transientBase64("AQID", "video/mp4") })).rejects.toThrow("不支持原生视频");
  input.provider.modelConfig.supportsAudio = false;
  await expect(inferMedia(input)).rejects.toThrow("不支持原生音频");
  expect(input.provider.resolveAuth).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("不回显认证异常中的密钥", async () => {
  const { input, request } = fixture();
  input.provider.resolveAuth.mockRejectedValue(new Error("fixture-key"));
  await expect(inferMedia(input)).rejects.toThrow(/^音频模型调用失败$/);
  expect(request).not.toHaveBeenCalled();
});

it.each([[" ", "STOP", "未返回文本"], ["部分", "MAX_TOKENS", "长度限制"]])("拒绝不完整结果：%s", async (text, reason, error) => {
  const { input } = fixture(text, reason);
  await expect(inferMedia(input)).rejects.toThrow(error);
});
