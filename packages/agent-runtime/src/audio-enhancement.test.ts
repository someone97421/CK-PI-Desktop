import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiMessage } from "@pi-desktop/shared";
import { audioHistory, audioIdFor, prepareAudio, SessionAudio } from "./audio-enhancement.js";
import { inferAudio } from "./audio-inference.js";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import { MediaStore } from "./media-store.js";
import { readContextMessages } from "./session-history-restore.js";

vi.mock("./audio-inference.js", () => ({ inferAudio: vi.fn() }));
const provider = { id: "vendor", name: "vendor", modelId: "audio", apiKey: "", baseUrl: "", supportsReasoning: false, supportedThinkingLevels: [] };
const config = { provider, thinkingLevel: "omit" as const, prompt: "原文和听觉细节", contextTurns: 2 };
const clip = { name: "music.wav", mediaRef: { ref: `attachments/${"a".repeat(64)}`, size: 3, mimeType: "audio/wav" } };
const audioId = audioIdFor(clip.mediaRef.ref);
const summary = { audioId, text: "钢琴独奏", providerId: "vendor", modelId: "audio", createdAt: "now", promptHash: "hash" };
const row = (role: UiMessage["role"], content: string): UiMessage => ({ role, content, id: content, createdAt: "now" });
let dir: string;
afterEach(async () => {
  vi.resetAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("只携带最近两轮的人机正文及已有音频理解，不发系统、思考、过程和工具内容", () => {
  const messages = [row("user", "最早"), row("assistant", "最早答复"),
    { ...row("user", "展开的指令"), command: "问一" }, row("assistant", "过程"),
    { ...row("assistant", "答一"), thinking: "推理" }, row("system", "系统"),
    { ...row("user", "听 @音乐"), attachments: [{ kind: "file" as const, name: clip.name, ...clip.mediaRef, inlinePath: "@音乐", audioUnderstanding: summary }] },
    { ...row("assistant", "子任务"), parentToolCallId: "task" }, row("assistant", "答二")];
  expect(audioHistory(messages, 2).map(m => m.text)).toEqual(["问一", "答一", "听 钢琴独奏", "答二"]);
  expect(audioHistory(messages, 0)).toEqual([]);
});

it("多段按原顺序返回，部分失败重试复用成功结果，改变语境重新理解", async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-test-"));
  const other = { name: "b.wav", mediaRef: { ...clip.mediaRef, ref: `attachments/${"b".repeat(64)}` } };
  const run = (text: string) => prepareAudio(config, [clip, other, clip], text, [], dir, new AbortController().signal);
  vi.mocked(inferAudio).mockImplementation(async input => {
    if (input.name === other.name) throw new Error("不可用");
    return "音乐";
  });
  await expect(run("听听")).rejects.toThrow("不可用");
  vi.mocked(inferAudio).mockResolvedValue("人声");
  expect((await run("听听")).map(x => x.text)).toEqual(["音乐", "人声", "音乐"]);
  expect(inferAudio).toHaveBeenCalledTimes(3);
  await run("分析乐器");
  expect(inferAudio).toHaveBeenCalledTimes(5);
  await prepareAudio({ ...config, thinkingLevel: "high" }, [clip], "分析乐器", [], dir, new AbortController().signal);
  expect(inferAudio).toHaveBeenCalledTimes(6);
  expect(inferAudio).toHaveBeenLastCalledWith(expect.objectContaining({ thinkingLevel: "high" }));
});

it("取消后不调用模型", async () => {
  dir = await mkdtemp(join(tmpdir(), "audio-test-"));
  await expect(prepareAudio(config, [clip], "", [], dir, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(inferAudio).not.toHaveBeenCalled();
});

it("回听只用本次指令及本会话原音频，不附带历史或默认提示词", async () => {
  const audio = new SessionAudio();
  expect(audio.register({ ...clip.mediaRef, name: clip.name, path: clip.mediaRef.ref })).toBe(audioId);
  const params = { audioId, prompt: "分析节奏" };
  await expect(new SessionAudio().tool(config).execute("other", params)).rejects.toThrow("找不到");
  vi.mocked(inferAudio).mockResolvedValue("四拍");
  const result = await audio.tool({ ...config, thinkingLevel: "medium" }).execute("listen", params);
  expect(result.content).toEqual([{ type: "text", text: "四拍" }]);
  expect(inferAudio).toHaveBeenCalledWith(expect.objectContaining({
    thinkingLevel: "medium", systemPrompt: params.prompt, history: [], text: "", mediaRef: clip.mediaRef,
  }));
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
