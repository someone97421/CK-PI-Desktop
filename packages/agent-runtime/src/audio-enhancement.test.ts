import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaReferenceBlock, type UiMessage } from "@pi-desktop/shared";
import { mediaHistory, mediaIdFor, prepareMedia, SessionMedia } from "./audio-enhancement.js";
import { inferMedia, MediaSizeError } from "./audio-inference.js";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import { MediaStore, mediaStore } from "./media-store.js";
import { genericModelConfig } from "./model-capabilities.js";
import { readMediaToolResult } from "./read-media.js";
import { toolMediaBlock } from "./tool-audio.js";
import { readContextMessages } from "./session-history-restore.js";

vi.mock("./audio-inference.js", () => ({ inferMedia: vi.fn(), MediaSizeError: class extends Error {} }));
const provider = { id: "vendor", name: "vendor", modelId: "audio", apiKey: "", baseUrl: "", supportsReasoning: false, supportedThinkingLevels: [] };
const config = { provider, thinkingLevel: "omit" as const, prompt: "原文和听觉细节", contextTurns: 2 };
const clip = { name: "music.wav", mediaRef: { ref: `attachments/${"a".repeat(64)}`, size: 3, mimeType: "audio/wav" } };
const video = { name: "clip.mp4", mediaRef: { ...clip.mediaRef, mimeType: "video/mp4" } };
const videoConfig = { ...config, provider: { ...provider, modelId: "video" }, prompt: "描述画面", contextTurns: 1 };
const enhancements = { audioEnhancement: config, videoEnhancement: videoConfig };
const audioId = mediaIdFor(clip.mediaRef);
const videoId = mediaIdFor(video.mediaRef);
const summary = { audioId, text: "钢琴独奏", providerId: "vendor", modelId: "audio", createdAt: "now", promptHash: "hash" };
const row = (role: UiMessage["role"], content: string): UiMessage => ({ role, content, id: content, createdAt: "now" });
let dir: string;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("只携带最近两轮的人机正文及已有音视频理解，不发系统、思考、过程和工具内容", () => {
  const messages = [row("user", "最早"), row("assistant", "最早答复"),
    { ...row("user", "展开的指令"), command: "问一" }, row("assistant", "过程"),
    { ...row("assistant", "答一"), thinking: "推理" }, row("system", "系统"),
    { ...row("user", "听 @音乐"), attachments: [
      { kind: "file" as const, name: clip.name, ...clip.mediaRef, inlinePath: "@音乐", audioUnderstanding: summary },
      { kind: "file" as const, name: video.name, ...video.mediaRef, videoUnderstanding: {
        videoId, text: "舞台", providerId: "vendor", modelId: "video", createdAt: "now", promptHash: "hash",
      } },
    ] },
    { ...row("assistant", "子任务"), parentToolCallId: "task" }, row("assistant", "答二")];
  expect(mediaHistory(messages, 2).map(m => m.text)).toEqual(["问一", "答一", "听 钢琴独奏\n舞台", "答二"]);
  expect(mediaHistory(messages, 0)).toEqual([]);
});

it("同一音频只理解一次，只有录音获得独立的讲话原文", async () => {
  dir = await mkdtemp(join(tmpdir(), "voice-test-"));
  const recording = { ...clip, name: "pi-voice-1400.wav" };
  vi.mocked(inferMedia).mockResolvedValue('<voice_transcript id="1">先别改。</voice_transcript>\n有停顿。');
  const run = () => prepareMedia(enhancements, [clip, recording], "", [], dir, new AbortController().signal);
  const [file, voice] = await run();
  expect(file).not.toHaveProperty("transcript");
  expect(voice).toMatchObject({ transcript: "先别改。", text: "先别改。\n有停顿。" });
  expect(await run()).toEqual([file, voice]);
  expect(inferMedia).toHaveBeenCalledTimes(1);
  expect(vi.mocked(inferMedia).mock.calls[0]![0].systemPrompt).toContain(config.prompt);
});

it("多段按原顺序返回，部分失败重试复用成功结果，改变语境重新理解", async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-test-"));
  const run = (text: string) => prepareMedia(enhancements, [clip, video, clip], text, [], dir, new AbortController().signal);
  vi.mocked(inferMedia).mockImplementation(async input => {
    if (input.name === video.name) throw new Error("不可用");
    return "音乐";
  });
  await expect(run("听听")).rejects.toThrow("不可用");
  vi.mocked(inferMedia).mockResolvedValue("舞台");
  expect(await run("听听")).toMatchObject([{ audioId, text: "音乐" }, { videoId, text: "舞台" }, { audioId, text: "音乐" }]);
  expect(inferMedia).toHaveBeenCalledTimes(3);
  await run("分析乐器");
  expect(inferMedia).toHaveBeenCalledTimes(5);
  await prepareMedia({ ...enhancements, audioEnhancement: { ...config, thinkingLevel: "high" } }, [clip, video], "分析乐器", [], dir, new AbortController().signal);
  expect(inferMedia).toHaveBeenCalledTimes(6);
  expect(inferMedia).toHaveBeenLastCalledWith(expect.objectContaining({ thinkingLevel: "high", mediaRef: clip.mediaRef }));
});

it("同音频不同指引页分别缓存和回听，关闭图片能力后不传图也不复用图文摘要", async () => {
  dir = await mkdtemp(join(tmpdir(), "pointing-test-"));
  const modelConfig = genericModelConfig(provider.modelId);
  modelConfig.input = ["text", "image"];
  const helper = { ...config, provider: { ...provider, modelConfig } };
  const pair = (key: string) => ({ ...clip, pointingImages: [
    { ref: `attachments/${key.repeat(64)}`, size: 10, mimeType: "image/webp" },
  ] });
  const first = pair("b"), second = pair("c");
  const run = (audioEnhancement: typeof config) => prepareMedia({ audioEnhancement }, [first, second, first], "", [], dir, new AbortController().signal);
  vi.mocked(inferMedia).mockImplementation(async input => input.pointingImages?.[0].ref ?? "只听音频");
  const session = new SessionMedia({ audioEnhancement: helper });
  const register = (item: typeof first) => session.register({ ...item, ...item.mediaRef, path: item.mediaRef.ref })!;
  const id1 = register(first), id2 = register(second);
  expect(id1).not.toEqual(id2);
  const result = await run(helper);
  expect(result).toMatchObject([{ audioId: id1, text: first.pointingImages[0].ref },
    { audioId: id2, text: second.pointingImages[0].ref }, { audioId: id1 }]);
  expect(await run(helper)).toEqual(result);
  expect(inferMedia).toHaveBeenCalledTimes(2);
  expect(await run(config)).toMatchObject([{ text: "只听音频" }, { text: "只听音频" }, { text: "只听音频" }]);
  const params = { audioId: id1, prompt: "确认指向" };
  await session.audioTool(helper).execute("listen", params);
  expect(inferMedia).toHaveBeenLastCalledWith(expect.objectContaining({ ...first, history: [], systemPrompt: params.prompt }));
  await session.audioTool(config).execute("listen", params);
  expect(vi.mocked(inferMedia).mock.calls.at(-1)?.[0].pointingImages).toBeUndefined();
});

it("辅助理解单项超限不丢失其他摘要，未理解的原件不缓存虚假结果", async () => {
  dir = await mkdtemp(join(tmpdir(), "media-test-"));
  const run = () => prepareMedia(enhancements, [clip, video, clip], "分析", [], dir, new AbortController().signal);
  vi.mocked(inferMedia).mockImplementation(async input => {
    if (input.name === video.name) throw new MediaSizeError("视频超限");
    return "音乐";
  });
  expect(await run()).toMatchObject([{ audioId }, { sizeError: "视频超限" }, { audioId }]);
  vi.mocked(inferMedia).mockResolvedValue("舞台");
  expect(await run()).toMatchObject([{ audioId }, { videoId, text: "舞台" }, { audioId }]);
  expect(inferMedia).toHaveBeenCalledTimes(3);
});

it("相同内容的音视频按类型独立选择模型、提示词和上下文轮数", async () => {
  dir = await mkdtemp(join(tmpdir(), "media-test-"));
  const messages = [row("user", "一"), row("assistant", "答一"), row("user", "二")];
  vi.mocked(inferMedia).mockResolvedValue("理解");
  await prepareMedia(enhancements, [clip, video], "分析", messages, dir, new AbortController().signal);
  expect(inferMedia).toHaveBeenCalledWith(expect.objectContaining({ ...clip, provider, systemPrompt: config.prompt,
    history: [{ role: "user", text: "一" }, { role: "assistant", text: "答一" }, { role: "user", text: "二" }] }));
  expect(inferMedia).toHaveBeenCalledWith(expect.objectContaining({ ...video, provider: videoConfig.provider,
    systemPrompt: videoConfig.prompt, history: [{ role: "user", text: "二" }] }));
});

it("取消后不调用模型", async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-test-"));
  await expect(prepareMedia(enhancements, [clip], "", [], dir, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(inferMedia).not.toHaveBeenCalled();
});

it("回听只用本次指令及本会话原音频，不附带历史或默认提示词", async () => {
  const session = new SessionMedia({ audioEnhancement: config });
  expect(session.register({ ...video.mediaRef, name: video.name, path: video.mediaRef.ref })).toBeUndefined();
  expect(session.register({ ...clip.mediaRef, name: clip.name, path: clip.mediaRef.ref })).toBe(audioId);
  const params = { audioId, prompt: "分析节奏" };
  await expect(new SessionMedia({ audioEnhancement: config }).audioTool(config).execute("other", params)).rejects.toThrow("找不到");
  vi.mocked(inferMedia).mockResolvedValue("四拍");
  const result = await session.audioTool({ ...config, thinkingLevel: "medium" }).execute("listen", params);
  expect(result.content).toEqual([{ type: "text", text: "四拍" }]);
  expect(inferMedia).toHaveBeenCalledWith(expect.objectContaining({
    thinkingLevel: "medium", systemPrompt: params.prompt, history: [], text: "", mediaRef: clip.mediaRef,
  }));
});

it("回看拒绝跨会话和跨类型引用，只按本次指令查看视频", async () => {
  const session = new SessionMedia({ videoEnhancement: videoConfig });
  expect(session.register({ ...video.mediaRef, name: video.name, path: video.mediaRef.ref })).toBe(videoId);
  const params = { videoId, prompt: "确认字幕" };
  await expect(new SessionMedia({ videoEnhancement: videoConfig }).videoTool(videoConfig).execute("other", params)).rejects.toThrow("找不到");
  await expect(session.audioTool(config).execute("listen", { audioId: videoId, prompt: "分析" })).rejects.toThrow("找不到");
  expect(inferMedia).not.toHaveBeenCalled();
  vi.mocked(inferMedia).mockResolvedValue("开场");
  const result = await session.videoTool(videoConfig).execute("watch", params);
  expect(result).toEqual({ content: [{ type: "text", text: "开场" }], details: { videoId } });
  expect(inferMedia).toHaveBeenCalledWith(expect.objectContaining({ ...video, systemPrompt: params.prompt, history: [], text: "" }));
});

it.each([clip, video])("Read 无原生能力时使用对应辅助模型，切回原生后只返回媒体引用：$name", async ({ name, mediaRef }) => {
  dir = await mkdtemp(join(tmpdir(), "read-test-"));
  const path = join(dir, name);
  await writeFile(path, "abc");
  vi.spyOn(mediaStore, "putFile").mockResolvedValue(mediaRef);
  vi.mocked(inferMedia).mockResolvedValue("片段描述");
  const audioEnhancement = { ...config, provider: { ...provider, apiStyle: "responses",
    modelConfig: { ...genericModelConfig("audio"), supportsAudio: true } } };
  const videoEnhancement = { ...videoConfig, provider: { ...videoConfig.provider, apiStyle: "responses",
    modelConfig: { ...genericModelConfig("video"), supportsVideo: true } } };
  const helpers = { audioEnhancement, videoEnhancement };
  const isVideo = mediaRef.mimeType === "video/mp4";
  const selected = isVideo ? videoEnhancement : audioEnhancement;
  const label = isVideo ? `视频 videoId=${videoId}` : `音频 audioId=${audioId}`;
  const result = await readMediaToolResult(path, { supportsVision: false }, undefined, helpers);
  expect(result.content).toEqual([{ type: "text", text: `已读取 ${path}\n[${label} · 增强模型理解] 片段描述` }]);
  expect(result.details).toMatchObject({ mediaRef });
  expect(inferMedia).toHaveBeenCalledWith(expect.objectContaining({ provider: selected.provider, systemPrompt: selected.prompt,
    mediaRef, name, history: [], text: "" }));
  const native = await readMediaToolResult(path, { supportsVision: false, supportsAudio: true, supportsVideo: true }, undefined, helpers);
  expect(native.content[1]).toEqual(mediaReferenceBlock(mediaRef));
  expect(inferMedia).toHaveBeenCalledTimes(1);
});

it("冷恢复纯音频时不追加文件路径，切回原生优先恢复原音频", async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-test-"));
  const attachmentsDir = join(dir, "attachments");
  const media = await new MediaStore(attachmentsDir).putBase64("AQID", "audio/wav");
  const history: UiMessage[] = [{ ...row("user", ""), attachments: [{ ...media, kind: "file", name: clip.name, audioUnderstanding: summary }] }];
  const opts = { attachmentsDir, scratchDir: dir, supportsVision: false };
  const [plain] = await hydrateAttachmentHistory(history, opts);
  expect(plain.content).toBe("");
  expect(plain.attachments?.[0].audioUnderstanding).toEqual(summary);
  expect(plain.attachments?.[0].mediaRef).toBeUndefined();
  const [native] = await hydrateAttachmentHistory(history, { ...opts, supportsAudio: true });
  expect(native.attachments?.[0].mediaRef).toEqual(media);
});

it("按页保留最近两轮，取消后不再翻页", async () => {
  const pages = [
    [row("user", "旧"), row("assistant", "旧答"), row("user", "一")],
    [row("tool", "不传"), { ...row("assistant", "答一"), thinking: "不传" }, row("user", "二")],
    [row("assistant", "答二")],
  ];
  const controller = new AbortController();
  const read = (cancel: boolean) => {
    let index = 0;
    const call = vi.fn().mockImplementation(async () => {
      const messages = pages[index++];
      if (cancel) controller.abort();
      return { session: { messages, readBytes: 1, nextCursor: index < pages.length ? { position: index, generation: "a" } : null } };
    });
    const result = readContextMessages({ call }, "chat", undefined, { turns: 2, signal: controller.signal });
    return { call, result };
  };
  const { messages } = await read(false).result;
  expect(messages.map(m => m.content)).toEqual(["一", "答一", "二", "答二"]);
  expect(JSON.stringify(messages)).not.toContain("不传");
  const stopped = read(true);
  await expect(stopped.result).rejects.toMatchObject({ name: "AbortError" });
  expect(stopped.call).toHaveBeenCalledTimes(1);
});

it("插件视频仅在缺少原生能力时生成摘要，保存后可追问原片", async () => {
  const videoEnhancement = { ...videoConfig, provider: { ...videoConfig.provider, apiStyle: "responses",
    modelConfig: { ...genericModelConfig("video"), supportsVideo: true } } };
  const session = new SessionMedia({ videoEnhancement });
  vi.spyOn(mediaStore, "putBase64").mockResolvedValue(video.mediaRef);
  vi.mocked(inferMedia).mockResolvedValueOnce("镜头切换").mockResolvedValueOnce("开场");
  const part = { type: "video", mimeType: "video/mp4", data: "AQID" };
  expect(await toolMediaBlock(part, { supportsVideo: true }, undefined, false, session)).toEqual(mediaReferenceBlock(video.mediaRef));
  expect(inferMedia).not.toHaveBeenCalled();
  const result = await toolMediaBlock(part, {}, undefined, false, session);
  expect(result).toMatchObject({ mediaRef: video.mediaRef, text: `[视频 videoId=${videoId} · 增强模型理解] 镜头切换` });
  const answer = await session.videoTool(videoEnhancement).execute("watch", { videoId, prompt: "确认字幕" });
  expect(answer.content).toEqual([{ type: "text", text: "开场" }]);
});
