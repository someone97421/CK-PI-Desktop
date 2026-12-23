import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeContext, type Message, type ProviderStreams } from "@earendil-works/pi-ai";
import { buildProviderModel } from "./provider-binding.js";
import { withMediaInput } from "./media-provider.js";
import * as google from "@earendil-works/pi-ai/api/google-generative-ai";
import * as responses from "@earendil-works/pi-ai/api/openai-responses";
import { externalMediaBlock, GEMINI_EXTERNAL_FILE_BYTES, mediaReferenceBlock } from "@pi-desktop/shared";
import { applyGoogleMediaUrls } from "./google-media-url.js";
import { encodeAgentMessages, decodeAgentMessages } from "./subagent-checkpoint.js";
import { MediaStore } from "./media-store.js";
import { uploadMedia } from "./video-upload.js";

vi.mock("./video-upload.js", () => ({ uploadMedia: vi.fn() }));

const geminiAudioUrl = { supportsAudio: true, videoTransport: "url", maxExternalMediaBytes: GEMINI_EXTERNAL_FILE_BYTES } as const;

afterEach(() => {
  vi.mocked(uploadMedia).mockReset();
  vi.unstubAllGlobals();
});

const model = buildProviderModel({
  id: "test", name: "Test", apiStyle: "google_generative_ai",
  modelId: "gemini-test", apiKey: "test", supportsReasoning: false, supportedThinkingLevels: [],
});

describe("Gemini 外链媒体", () => {
  const media = { url: "https://litter.catbox.moe/test.mp4", mimeType: "video/mp4", size: 1234 };
  it("真实 SDK 请求构造将标记转换为 fileData，不发送 base64", async () => {
    let payload: unknown;
    const controller = new AbortController();
    const result = withMediaInput(google, { supportsVideo: true }).streamSimple(model,
      normalizeContext({ messages: [{ role: "user", content: [externalMediaBlock(media)], timestamp: 0 }] }), {
        apiKey: "test-not-a-real-key",
        signal: controller.signal,
        onPayload(value) { payload = value; throw new Error("测试在网络请求之前停止"); },
      });
    await result.result();
    expect(payload).toMatchObject({ contents: [{ parts: [{ fileData: { fileUri: media.url, mimeType: media.mimeType } }] }] });
    expect(JSON.stringify(payload)).not.toContain("inlineData");
    expect(JSON.stringify(payload)).not.toContain("pi-external-media");
    expect((payload as { config: { abortSignal: AbortSignal } }).config.abortSignal).toBe(controller.signal);
  });
  it("旧链接到期后保留提示，新上传可以继续", () => {
    const message: Message = { role: "user", content: [externalMediaBlock({ ...media, expiresAt: 1 }), externalMediaBlock(media)], timestamp: 0 };
    const { sent } = capture([message], 10000);
    expect(JSON.stringify(sent)).toContain("已过期");
    expect(sent.messages.reduce((count, m) => count + (Array.isArray(m.content) ? m.content.filter(p => p.type === "image").length : 0), 0)).toBe(1);
  });
  it("不支持 URL 的 Gemini 2.0 在请求前明确失败", async () => {
    const adapter = { stream: vi.fn(), streamSimple: vi.fn() };
    const result = withMediaInput(adapter, { supportsVideo: true }).streamSimple({ ...model, id: "gemini-2.0-flash" },
      normalizeContext({ messages: [{ role: "user", content: [externalMediaBlock(media)], timestamp: 0 }] }));
    expect((await result.result()).errorMessage).toContain("不支持");
    expect(adapter.streamSimple).not.toHaveBeenCalled();
  });
  it("标记丢失时失败，普通内联数据保持原样", () => {
    const refs = new Map([["marker", media]]);
    expect(() => applyGoogleMediaUrls({}, refs)).toThrow("未包含全部");
    const result = applyGoogleMediaUrls({ contents: [{ parts: [{ inlineData: { data: "marker" } }, { inlineData: { data: "AAAA", mimeType: "image/png" } }] }] }, refs);
    expect(result).toMatchObject({ contents: [{ parts: [{ fileData: { fileUri: media.url } }, { inlineData: { data: "AAAA" } }] }] });
  });
  it("外链快照恢复保留结构化信息，获取预算优先保留最新素材", () => {
    const messages = decodeAgentMessages(encodeAgentMessages(Array.from({ length: 7 }, (_, index) => ({
      role: "user" as const,
      timestamp: index,
      content: [externalMediaBlock({
        ...media,
        url: `https://litter.catbox.moe/clip-${index}.mp4`,
        size: GEMINI_EXTERNAL_FILE_BYTES,
      })],
    })))) as Message[];
    expect(JSON.stringify(messages)).toContain('"mediaUrl"');
    const { sent } = capture(messages, 10000);
    expect(JSON.stringify(sent)).toContain("本次未附带较早");
    expect(sent.messages[0].content).toMatchObject([{ type: "text" }]);
    expect(sent.messages.at(-1)?.content).toMatchObject([{ type: "image" }]);
    expect(sent.messages.reduce((count, m) => count + (Array.isArray(m.content) ? m.content.filter(p => p.type === "image").length : 0), 0)).toBe(6);
  });
});

function requestWithLocalAudio(status: 401 | 403 | 429 | 503) {
  const data = "AQID";
  const ref = { ref: `attachments/${"a".repeat(64)}`, mimeType: "audio/mpeg", size: 3 };
  const url = "https://litter.catbox.moe/local.mp3";
  const store = new MediaStore();
  const read = vi.spyOn(store, "read").mockResolvedValue(data);
  const upload = vi.mocked(uploadMedia).mockResolvedValue({ url, mimeType: ref.mimeType, size: ref.size });
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const reason = { 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 429: "RESOURCE_EXHAUSTED", 503: "UNAVAILABLE" }[status];
    return Response.json({ error: { code: status, message: "Unable to fetch the URL specified by fileUri.", status: reason } }, { status });
  });
  const context = normalizeContext({ messages: [{ role: "user", content: [mediaReferenceBlock(ref)], timestamp: 0 }] });
  const stream = withMediaInput(google, geminiAudioUrl, undefined, store)
    .streamSimple({ ...model, baseUrl: "https://gemini.test/v1beta" }, context, { apiKey: "fixture-key" });
  return { stream, requests, ref, url, data, read, upload };
}

describe("Gemini 本地音视频 URL 回退", () => {
  it("请求被拒绝后以本地 Base64 重试一次，且后续轮次直接走 Base64 不重复吃 400", async () => {
    const data = "AQID";
    const ref = { ref: `attachments/${"a".repeat(64)}`, mimeType: "audio/mpeg", size: 3 };
    const url = "https://litter.catbox.moe/local.mp3";
    const store = new MediaStore();
    const read = vi.spyOn(store, "read").mockResolvedValue(data);
    const upload = vi.mocked(uploadMedia).mockResolvedValue({ url, mimeType: ref.mimeType, size: ref.size });
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) {
        return Response.json({ error: {
          code: 400,
          message: "Unable to fetch the URL specified by fileUri (HTTP 403 from origin).",
          status: "INVALID_ARGUMENT",
        } }, { status: 400 });
      }
      const reply = { candidates: [{ content: { role: "model", parts: [{ text: "Recovered" }] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const context = normalizeContext({ messages: [{ role: "user", content: [mediaReferenceBlock(ref)], timestamp: 0 }] });
    const streams = withMediaInput(google, geminiAudioUrl, undefined, store);
    const target = { ...model, baseUrl: "https://gemini.test/v1beta" };
    const stream = streams.streamSimple(target, context, { apiKey: "fixture-key" });
    const events = [];
    for await (const event of stream) events.push(event.type);

    expect(await stream.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Recovered" }] });
    expect(events).not.toContain("error");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ contents: [{ parts: [{ fileData: { fileUri: url, mimeType: ref.mimeType } }] }] });
    expect(requests[1]).toMatchObject({ contents: [{ parts: [{ inlineData: { data, mimeType: ref.mimeType } }] }] });
    expect(JSON.stringify(requests[1])).not.toContain(url);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledExactlyOnceWith(ref, undefined);

    const second = await streams.streamSimple(target, context, { apiKey: "fixture-key" }).result();
    expect(second).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Recovered" }] });
    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({ contents: [{ parts: [{ inlineData: { data, mimeType: ref.mimeType } }] }] });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("上传失败（如未开启文件托管）时自动回退本地 Base64", async () => {
    const data = "AQID";
    const ref = { ref: `attachments/${"b".repeat(64)}`, mimeType: "video/mp4", size: 3 };
    const store = new MediaStore();
    vi.spyOn(store, "read").mockResolvedValue(data);
    vi.mocked(uploadMedia).mockRejectedValueOnce(new Error("视频使用 URL 传输，但文件托管尚未开启。"));
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      const reply = { candidates: [{ content: { role: "model", parts: [{ text: "InlineOK" }] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const context = normalizeContext({ messages: [{ role: "user", content: [mediaReferenceBlock(ref)], timestamp: 0 }] });
    const result = await withMediaInput(google, {
      supportsVideo: true, videoTransport: "url", maxExternalMediaBytes: GEMINI_EXTERNAL_FILE_BYTES,
    }, undefined, store).streamSimple({ ...model, baseUrl: "https://gemini.test/v1beta" }, context, { apiKey: "fixture-key" }).result();
    expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "InlineOK" }] });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ contents: [{ parts: [{ inlineData: { data, mimeType: ref.mimeType } }] }] });
  });

  it("中文网关拒收外链时自动回退本地 Base64，超过 15MB 直接走 Base64 不上传", async () => {
    const data = "AQID";
    const smallRef = { ref: `attachments/${"c".repeat(64)}`, mimeType: "audio/mpeg", size: 3 };
    const largeRef = { ref: `attachments/${"d".repeat(64)}`, mimeType: "audio/mpeg", size: GEMINI_EXTERNAL_FILE_BYTES + 1 };
    const store = new MediaStore();
    vi.spyOn(store, "read").mockResolvedValue(data);
    const upload = vi.mocked(uploadMedia).mockResolvedValue({
      url: "https://litter.catbox.moe/zh.mp3", mimeType: smallRef.mimeType, size: smallRef.size,
    });
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) {
        return Response.json({ error: { code: 400, message: "当前渠道不支持外部文件链接" } }, { status: 400 });
      }
      const reply = { candidates: [{ content: { role: "model", parts: [{ text: "ZhOK" }] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const target = { ...model, baseUrl: "https://gemini.test/v1beta" };
    const zhRes = await withMediaInput(google, geminiAudioUrl, undefined, store)
      .streamSimple(target, normalizeContext({ messages: [{ role: "user", content: [mediaReferenceBlock(smallRef)], timestamp: 0 }] }), { apiKey: "fixture-key" }).result();
    expect(zhRes).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ZhOK" }] });
    expect(upload).toHaveBeenCalledTimes(1);

    upload.mockClear();
    const largeRes = await withMediaInput(google, { ...geminiAudioUrl, maxInlineAudioMB: 20 }, undefined, store)
      .streamSimple(target, normalizeContext({ messages: [{ role: "user", content: [mediaReferenceBlock(largeRef)], timestamp: 0 }] }), { apiKey: "fixture-key" }).result();
    expect(largeRes).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ZhOK" }] });
    expect(upload).not.toHaveBeenCalled();
  });

  it("URL 回退 Base64 后超预算时重跑 Read 裁剪", async () => {
    const store = new MediaStore();
    const oldData = "A".repeat(1600);
    const newData = "B".repeat(1600);
    vi.spyOn(store, "read").mockImplementation(async (ref) => ref.ref.endsWith("1") ? oldData : newData);
    vi.mocked(uploadMedia).mockRejectedValue(new Error("文件托管不可用"));
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      const reply = { candidates: [{ content: { role: "model", parts: [{ text: "TrimmedOK" }] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const oldRef = { ref: `attachments/${"1".repeat(64)}`, mimeType: "audio/mpeg", size: 1200 };
    const newRef = { ref: `attachments/${"2".repeat(64)}`, mimeType: "audio/mpeg", size: 1200 };
    const messages: Message[] = [
      { role: "toolResult", toolCallId: "old", toolName: "Read", isError: false, timestamp: 0,
        content: [{ type: "text", text: "old.mp3" }, mediaReferenceBlock(oldRef)] },
      { role: "toolResult", toolCallId: "new", toolName: "Read", isError: false, timestamp: 1,
        content: [{ type: "text", text: "new.mp3" }, mediaReferenceBlock(newRef)] },
    ];
    const result = await withMediaInput(google, geminiAudioUrl, 2600, store)
      .streamSimple({ ...model, baseUrl: "https://gemini.test/v1beta" }, normalizeContext({ messages }), { apiKey: "fixture-key" }).result();
    expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "TrimmedOK" }] });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0])).not.toContain(oldData);
    expect(JSON.stringify(requests[0])).toContain(newData);
  });

  it.each([401, 403, 429, 503] as const)("HTTP %i 即使提及 fileUri 也保留原错", async status => {
    const { stream, requests, ref, url, read, upload } = requestWithLocalAudio(status);

    expect(await stream.result()).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(String(status)) });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ contents: [{ parts: [{ fileData: { fileUri: url, mimeType: ref.mimeType } }] }] });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });
});

function capture(messages: Message[], limit: number) {
  const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
  const adapter = { stream: vi.fn<ProviderStreams["stream"]>(), streamSimple };
  const context = { ...normalizeContext({ messages: [] }), messages };
  withMediaInput(adapter, { supportsVideo: true }, limit).streamSimple(model, context);
  return { original: context, sent: streamSimple.mock.calls[0][1], options: streamSimple.mock.calls[0][2] };
}

function clip(id: string, data: string): Message {
  return { role: "toolResult", toolCallId: id, toolName: "Read", isError: false, timestamp: 0,
    content: [{ type: "text", text: `${id}.mp4` }, { type: "image", mimeType: "video/mp4", data }] };
}

describe("媒体请求预算", () => {
  it("超预算时移除较早 Read 的二进制，保留最新片段及原始转录", () => {
    const { sent, original } = capture([clip("old", "A".repeat(1600)), clip("new", "B".repeat(1600))], 2600);
    const wire = JSON.stringify(sent.messages);
    expect(wire).not.toContain("A".repeat(1600));
    expect(wire).toContain("B".repeat(1600));
    expect(wire).toContain("old.mp4");
    expect(wire).toContain("本次未附带");
    expect(JSON.stringify(original.messages)).toContain("A".repeat(1600));
  });

  it("最终完整请求按 UTF-8 字节封顶，并计入上游 payload 替换", async () => {
    const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
    const adapter = { stream: vi.fn<ProviderStreams["stream"]>(), streamSimple };
    withMediaInput(adapter, {}, 100).streamSimple(model, normalizeContext({ messages: [] }), {
      onPayload: () => ({ text: "中".repeat(40) }),
    });
    const onPayload = streamSimple.mock.calls[0][2]?.onPayload;
    expect(onPayload).toBeDefined();
    await expect(onPayload!({}, model)).rejects.toThrow("超过");
  });

  it("允许完整请求恰好达到上限", async () => {
    const { options } = capture([], 100);
    // JSON.stringify({text: ...}) 的固定部分为 11 个字节。
    const payload = { text: "x".repeat(89) };
    await expect(options!.onPayload!(payload, model)).resolves.toEqual(payload);
    await expect(options!.onPayload!({ text: "x".repeat(90) }, model)).rejects.toThrow("超过");
  });
});

describe("原生媒体输入", () => {
  it.each(["正常", "超限", "历史", "内部提醒", "后台回报", "随轮回报"])("工具音频%s：保留图片，无托管授权不上传", async mode => {
    const store = new MediaStore();
    const read = vi.spyOn(store, "read").mockResolvedValue("YWJjZGVm");
    const ref = { ref: `attachments/${"1".repeat(64)}`, mimeType: "audio/mpeg", size: 3000 };
    const messages: Message[] = [{ role: "toolResult", toolCallId: "clip", toolName: "clip", timestamp: 0, isError: false,
      content: [{ type: "text", text: "片段" }, { type: "image", mimeType: "image/png", data: "AQID" }, mediaReferenceBlock(ref)] }];
    if (mode === "后台回报") messages[0] = { role: "user", timestamp: 0, ...{ pluginTaskReport: true },
      content: [{ type: "image", mimeType: "image/png", data: "AQID" }, mediaReferenceBlock(ref)] };
    if (mode === "随轮回报") {
      messages[0] = { role: "user", timestamp: 0, ...{ pluginTaskReport: true, pluginTurnReport: true },
        content: [{ type: "image", mimeType: "image/png", data: "AQID" }, mediaReferenceBlock(ref)] };
      messages.push({ role: "user", content: "继续", timestamp: 1 });
    }
    if (mode === "历史") messages.push({ role: "user", content: "继续", timestamp: 1 });
    if (mode === "内部提醒") messages.push({ role: "user", content: "提醒", timestamp: 1, ...{ runtimeReminder: true } });
    const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
    withMediaInput({ stream: vi.fn(), streamSimple }, geminiAudioUrl, mode === "超限" ? 2000 : undefined, store)
      .streamSimple({ ...model, input: ["text", "image"] }, normalizeContext({ messages }));
    await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    const wire = JSON.stringify(streamSimple.mock.calls[0][1].messages);
    expect(wire).toContain("AQID");
    const sent = mode !== "超限" && mode !== "历史";
    expect(wire).toContain(sent ? "YWJjZGVm" : "未附带");
    expect(read).toHaveBeenCalledTimes(sent ? 1 : 0);
    expect(uploadMedia).not.toHaveBeenCalled();
  });

  it("后台回报图片超出请求预算时保留正文", async () => {
    const store = new MediaStore();
    const read = vi.spyOn(store, "read").mockResolvedValue("AQID");
    const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
    const messages: Message[] = [{ role: "user", timestamp: 0, ...{ pluginTaskReport: true }, content: [
      { type: "text", text: "验收材料" },
      mediaReferenceBlock({ ref: `attachments/${"2".repeat(64)}`, mimeType: "image/png", size: 4000 }),
    ] }];
    withMediaInput({ stream: vi.fn(), streamSimple }, geminiAudioUrl, 2000, store)
      .streamSimple({ ...model, input: ["text", "image"] }, normalizeContext({ messages }));
    await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    const wire = JSON.stringify(streamSimple.mock.calls[0][1].messages);
    expect(wire).toContain("验收材料");
    expect(wire).toContain("工具图片未附带");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([false, true])("工具返回、内部回报和后续追问均保留用户多段原声（已换轮：%s）", async nextTurn => {
    const store = new MediaStore();
    const read = vi.spyOn(store, "read").mockResolvedValue("AQID");
    const clips = ["a", "b"].map(id => mediaReferenceBlock({
      ref: `attachments/${id.repeat(64)}`, mimeType: "audio/wav", size: 3,
    }));
    const messages: Message[] = [
      { role: "user", content: clips, timestamp: 0 },
      { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: 1,
        content: [{ type: "toolCall", id: "call", name: "inspect", arguments: {} }], stopReason: "toolUse",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      { role: "toolResult", toolName: "inspect", toolCallId: "call", isError: false, timestamp: 2,
        content: [{ type: "text", text: "完成" }] },
      { role: "user", content: "插件回报", timestamp: 3, ...{ pluginTaskReport: true } },
      { role: "user", content: "提醒", timestamp: 4, ...{ runtimeReminder: true } },
    ];
    if (nextTurn) messages.push({ role: "user", content: "下一个问题", timestamp: 5 });
    const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
    withMediaInput({ stream: vi.fn(), streamSimple }, { supportsAudio: true }, undefined, store)
      .streamSimple(model, normalizeContext({ messages }));
    await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
    expect(read).toHaveBeenCalledTimes(2);
    expect(streamSimple.mock.calls[0][1].messages[0].content).toEqual([
      { type: "image", mimeType: "audio/wav", data: "AQID" },
      { type: "image", mimeType: "audio/wav", data: "AQID" },
    ]);
    expect(uploadMedia).not.toHaveBeenCalled();
  });

  it.each(["openai-responses", "google-generative-ai"] as const)("%s 按原顺序内联历史和当前录音", async api => {
    const store = new MediaStore();
    const read = vi.spyOn(store, "read").mockResolvedValueOnce("BAUG").mockResolvedValueOnce("AQID");
    const wav = (id: string) => mediaReferenceBlock({
      ref: `attachments/${id.repeat(64)}`, mimeType: "audio/wav", size: 3,
    });
    const current = wav("b");
    const context = normalizeContext({ messages: [
      { role: "user", content: [wav("a")], timestamp: 0 },
      { role: "user", content: [current], timestamp: 1 },
    ] });
    let payload: unknown;
    const sdk = api === "openai-responses" ? responses : google;
    await withMediaInput(sdk, { supportsAudio: true }, undefined, store)
      .streamSimple({ ...model, api, input: ["text"] }, context, {
        apiKey: "fixture-key",
        onPayload(value) { payload = value; throw new Error("在网络请求前停止"); },
      }).result();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][0]).toEqual(current.mediaRef);
    expect(JSON.stringify(payload)).toMatch(/BAUG.*AQID/);
    expect(uploadMedia).not.toHaveBeenCalled();
    expect(JSON.stringify(payload)).not.toContain("attachments/");
    expect(payload).toMatchObject(api === "openai-responses"
      ? { input: expect.arrayContaining([{ role: "user", content: [{ type: "input_audio", audio_url: "data:audio/wav;base64,AQID" }] }]) }
      : { contents: expect.arrayContaining([expect.objectContaining({ parts: [{ inlineData: { mimeType: "audio/wav", data: "AQID" } }] })]) });
  });

  it.each(["openai-responses", "openai-completions"] as const)("%s 将 Read 音频放进用户消息，不要求开启视觉", async api => {
    const target = { ...model, api, input: ["text" as const] };
    const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
    const adapter = { stream: vi.fn<ProviderStreams["stream"]>(), streamSimple };
    const audio = { type: "image" as const, mimeType: "audio/mpeg", data: "AQID" };
    const context = normalizeContext({ messages: [{
      role: "toolResult", toolCallId: "read", toolName: "Read", isError: false, timestamp: 0,
      content: [{ type: "text", text: "clip.mp3" }, audio],
    }] });
    withMediaInput(adapter, { supportsAudio: true, videoTransport: "url" }).streamSimple(target, context);
    const [wireModel, sent, options] = streamSimple.mock.calls[0];
    expect(wireModel.input).toContain("image");
    expect(sent.messages).toMatchObject([
      { role: "toolResult", content: [{ type: "text", text: "clip.mp3" }] },
      { role: "user", content: [{ type: "text" }, audio] },
    ]);
    const url = "data:audio/mpeg;base64,AQID";
    const payload = api === "openai-responses"
      ? { input: [{ role: "user", content: [{ type: "input_image", image_url: url }] }] }
      : { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] };
    expect(await options?.onPayload?.(payload, wireModel)).toEqual(api === "openai-responses"
      ? { input: [{ role: "user", content: [{ type: "input_audio", audio_url: url }] }] }
      : { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AQID", format: "mp3" } }] }] });
    expect(uploadMedia).not.toHaveBeenCalled();
  });

  it("Responses 仅启用视频时，中断轮次的超限 Read 不阻塞新一轮", async () => {
    const streamSimple = vi.fn<ProviderStreams["streamSimple"]>();
    const old = mediaReferenceBlock({ ref: `attachments/${"a".repeat(64)}`, mimeType: "video/mp4", size: 21_000_000 });
    const context = normalizeContext({ messages: [
      { role: "toolResult", toolCallId: "read", toolName: "Read", isError: false, timestamp: 0, content: [old] },
      { role: "user", timestamp: 1, content: [{ type: "image", mimeType: "video/mp4", data: "AQID" }] },
    ] });
    withMediaInput({ stream: vi.fn(), streamSimple }, { supportsVideo: true }).streamSimple(
      { ...model, api: "openai-responses", input: ["text"] }, context);
    const [wireModel, sent, options] = streamSimple.mock.calls[0];
    expect(JSON.stringify(sent.messages)).toContain("历史媒体未附带");
    expect(wireModel.input).toContain("image");
    const url = "data:video/mp4;base64,AQID";
    const payload = { input: [{ role: "user", content: [{ type: "input_image", image_url: url }] }] };
    expect(await options?.onPayload?.(payload, wireModel)).toEqual({
      input: [{ role: "user", content: [{ type: "input_video", video_url: url }] }],
    });
  });

  it.each(["base64", "data-format"] as const)("Responses 混排图片、%s 音频和视频，Read 召回遵循相同规则", async audioTransport => {
    const store = new MediaStore();
    const media = ["image/png", "audio/mpeg", "video/mp4"].map(mime => mediaReferenceBlock(store.transientBase64("AQID", mime)));
    const context = normalizeContext({ messages: [
      { role: "user", content: media, timestamp: 0 },
      { role: "toolResult", toolCallId: "read", toolName: "Read", isError: false, timestamp: 1,
        content: [{ type: "text", text: "读取素材" }, ...media] },
    ] });
    let payload: unknown;
    await withMediaInput(responses, { supportsAudio: true, supportsVideo: true, audioTransport }, undefined, store)
      .streamSimple({ ...model, api: "openai-responses", input: ["text", "image"] }, context, {
        apiKey: "fixture-key", onPayload(value) { payload = value; throw new Error("在网络请求前停止"); },
      }).result();
    const parts = [
      expect.objectContaining({ type: "input_image", image_url: "data:image/png;base64,AQID" }),
      audioTransport === "base64" ? { type: "input_audio", audio_url: "data:audio/mpeg;base64,AQID" }
        : { type: "input_audio", input_audio: { data: "AQID", format: "mp3" } },
      { type: "input_video", video_url: "data:video/mp4;base64,AQID" },
    ];
    expect(payload).toMatchObject({ input: expect.arrayContaining([
      expect.objectContaining({ role: "user", content: parts }),
      expect.objectContaining({ role: "user", content: [expect.objectContaining({ type: "input_text" }), ...parts] }),
    ]) });
    expect(uploadMedia).not.toHaveBeenCalled();
  });

  it("Responses 独立上传图片、音频与视频，WAV 同样上传，复用已托管链接", async () => {
    const store = new MediaStore();
    const media = ["image/png", "audio/mpeg", "video/mp4"].map(mime => mediaReferenceBlock(store.transientBase64("AQID", mime)));
    const wav = mediaReferenceBlock(store.transientBase64("BAUG", "audio/wav"));
    const hosted = externalMediaBlock({ mimeType: "video/mp4", url: "https://example.com/hosted.mp4" });
    vi.mocked(uploadMedia).mockImplementation(async ref => ({ mimeType: ref.mimeType, url: `https://example.com/${ref.mimeType}` }));
    const context = normalizeContext({ messages: [{ role: "user", content: [...media, wav, hosted], timestamp: 0 }] });
    let payload: unknown;
    await withMediaInput(responses, { supportsAudio: true, supportsVideo: true,
      imageTransport: "url", audioTransport: "url", videoTransport: "url" }, undefined, store)
      .streamSimple({ ...model, api: "openai-responses", input: ["text", "image"] }, context, {
        apiKey: "fixture-key", onPayload(value) { payload = value; throw new Error("在网络请求前停止"); },
      }).result();
    expect(uploadMedia).toHaveBeenCalledTimes(4);
    expect(payload).toMatchObject({ input: expect.arrayContaining([expect.objectContaining({ role: "user", content: [
      expect.objectContaining({ type: "input_image", image_url: "https://example.com/image/png" }),
      { type: "input_audio", audio_url: "https://example.com/audio/mpeg" },
      { type: "input_video", video_url: "https://example.com/video/mp4" },
      { type: "input_audio", audio_url: "https://example.com/audio/wav" },
      { type: "input_video", video_url: "https://example.com/hosted.mp4" },
    ] })]) });
    expect(JSON.stringify(payload)).not.toMatch(/pi-external-media:|attachments\//);
  });

  it("Gemini URL 上传失败回落 Base64 单文件超限时省略该音视频，不读取也不阻断整轮", async () => {
    const store = new MediaStore();
    const read = vi.spyOn(store, "read");
    vi.mocked(uploadMedia).mockRejectedValueOnce(new Error("文件托管不可用"));
    let payload: unknown;
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      payload = body;
      const reply = { candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const ref = { ref: `attachments/${"e".repeat(64)}`, mimeType: "audio/wav", size: 10_000_001 };
    const context = normalizeContext({ messages: [{ role: "user", content: [
      { type: "text", text: "来源：/tmp/big.wav" }, mediaReferenceBlock(ref),
    ], timestamp: 0 }] });
    const result = await withMediaInput(google, geminiAudioUrl, undefined, store).streamSimple(
      { ...model, baseUrl: "https://gemini.test/v1beta" }, context, { apiKey: "fixture-key" }).result();
    expect(result).toMatchObject({ stopReason: "stop" });
    expect(uploadMedia).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(payload)).toContain("10 MB");
    expect(JSON.stringify(payload)).toContain("/tmp/big.wav");
    expect(JSON.stringify(payload)).toContain("未载入");
    expect(JSON.stringify(payload)).not.toContain("attachments/");
    expect(JSON.stringify(payload)).not.toContain("inlineData");
  });
});

describe("音视频超限降级", () => {
  it("当前轮单文件 Base64 超限省略超限项，保留正常音频、图片与来源路径且不暴露存储引用", async () => {
    const bigRef = { ref: `attachments/${"7".repeat(64)}`, mimeType: "audio/mpeg", size: 11_000_000 };
    const smallRef = { ref: `attachments/${"8".repeat(64)}`, mimeType: "audio/wav", size: 3 };
    const store = new MediaStore();
    const read = vi.spyOn(store, "read").mockResolvedValue("AQID");
    let payload: unknown;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      const reply = { candidates: [{ content: { role: "model", parts: [{ text: "PartialOK" }] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const context = normalizeContext({ messages: [{ role: "user", timestamp: 0, content: [
      { type: "text", text: "来源：/tmp/big.mp3 和 /tmp/ok.wav" },
      mediaReferenceBlock(bigRef), mediaReferenceBlock(smallRef),
      { type: "image", mimeType: "image/png", data: "BAUG" },
    ] }] });
    const result = await withMediaInput(google, { supportsAudio: true }, undefined, store)
      .streamSimple({ ...model, input: ["text", "image"], baseUrl: "https://gemini.test/v1beta" }, context, { apiKey: "fixture-key" }).result();
    expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "PartialOK" }] });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0]).toEqual(smallRef);
    const wire = JSON.stringify(payload);
    expect(wire).toContain("/tmp/big.mp3");
    expect(wire).toContain("未载入");
    expect(wire).toContain("10 MB");
    expect(wire).toContain("AQID");
    expect(wire).toContain("BAUG");
    expect(wire).not.toContain("attachments/");
  });

  it("带自定义摘要的媒体块超限时保留摘要与可访问路径", () => {
    const ref = { ref: `attachments/${"9".repeat(64)}`, mimeType: "video/mp4", size: 21_000_000 };
    const message: Message = { role: "user", timestamp: 0, content: [
      { type: "text", text: "已读取 /tmp/movie.mp4\n内容摘要保留", mediaRef: ref }, mediaReferenceBlock(ref),
    ] };
    const { sent } = capture([message], 50_000_000);
    const wire = JSON.stringify(sent.messages);
    expect(wire).toContain("已读取 /tmp/movie.mp4");
    expect(wire).toContain("内容摘要保留");
    expect(wire).toContain("未载入");
    expect(wire).not.toContain("attachments/");
    expect(wire).not.toContain("9".repeat(64));
  });

  it("最近的 Read 自身超过合计预算时也省略二进制而不阻断", () => {
    const message = clip("recent", "C".repeat(16_000));
    const { sent } = capture([message], 4000);
    const wire = JSON.stringify(sent.messages);
    expect(wire).not.toContain("C".repeat(16_000));
    expect(wire).toContain("recent.mp4");
    expect(wire).toContain("本次未附带");
    expect(sent.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === "image"))).toBe(false);
  });

  it("非 inlineFallback 的上传失败仍保留原错误，不静默降级或重试", async () => {
    const store = new MediaStore();
    vi.mocked(uploadMedia).mockRejectedValueOnce(new Error("远端存储权限不足"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ref = { ref: `attachments/${"f".repeat(64)}`, mimeType: "video/mp4", size: 100 };
    const context = normalizeContext({ messages: [{ role: "user", content: [mediaReferenceBlock(ref)], timestamp: 0 }] });
    const result = await withMediaInput(google, { supportsVideo: true, videoTransport: "url" }, undefined, store)
      .streamSimple(model, context).result();
    expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("远端存储权限不足") });
    expect(uploadMedia).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("实际 Gemini payload 超预算时仅替换 Base64 音视频为文本，保留外链与图片且不改原对象", async () => {
    const { options } = capture([], 1000);
    const payload = { contents: [{ parts: [
      { inlineData: { mimeType: "audio/wav", data: "A".repeat(2000) } },
      { fileData: { fileUri: "https://example.com/remote.mp4", mimeType: "video/mp4" } },
      { inlineData: { mimeType: "image/png", data: "B".repeat(100) } },
    ] }] };
    const result = await options!.onPayload!(payload, model) as typeof payload;
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1000);
    expect(result.contents[0].parts[0]).toMatchObject({ text: expect.stringContaining("未载入") });
    expect(result.contents[0].parts[1]).toEqual({ fileData: { fileUri: "https://example.com/remote.mp4", mimeType: "video/mp4" } });
    expect(result.contents[0].parts[2]).toEqual({ inlineData: { mimeType: "image/png", data: "B".repeat(100) } });
    expect(payload.contents[0].parts[0]).toHaveProperty("inlineData");
  });

  it("实际 Responses payload 超预算时从较早内联音视频开始省略并保留 URL 音频", async () => {
    const { options } = capture([], 2600);
    const target = { ...model, api: "openai-responses" as const };
    const payload = { input: [{ role: "user", content: [
      { type: "input_audio", input_audio: { data: "C".repeat(3000), format: "wav" } },
      { type: "input_audio", audio_url: "https://example.com/ok.mp3" },
      { type: "input_video", video_url: "https://example.com/ok.mp4" },
    ] }] };
    const result = await options!.onPayload!(payload, target) as typeof payload;
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(2600);
    expect(result.input[0].content).toHaveLength(3);
    expect(result.input[0].content[0]).toMatchObject({ type: "input_text", text: expect.stringContaining("未载入") });
    expect(result.input[0].content[1]).toEqual({ type: "input_audio", audio_url: "https://example.com/ok.mp3" });
    expect(result.input[0].content[2]).toEqual({ type: "input_video", video_url: "https://example.com/ok.mp4" });
  });
});

describe("辅助媒体严格模式 requireMedia", () => {
  it("单文件回落超限或预算超限时直接报错，不发送缺失提示给模型", async () => {
    const ref = { ref: `attachments/${"a".repeat(64)}`, mimeType: "audio/mpeg", size: 11_000_000 };
    const store = new MediaStore();
    vi.mocked(uploadMedia).mockRejectedValueOnce(new Error("文件托管不可用"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const context = normalizeContext({ messages: [{ role: "user", content: [
      { type: "text", text: "请转写这段音频" }, mediaReferenceBlock(ref),
    ], timestamp: 0 }] });
    const result = await withMediaInput(google, geminiAudioUrl, undefined, store).streamSimple(
      { ...model, baseUrl: "https://gemini.test/v1beta" }, context,
      { apiKey: "fixture-key", ...{ requireMedia: true } }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/超过.*上限/);
    expect(uploadMedia).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
