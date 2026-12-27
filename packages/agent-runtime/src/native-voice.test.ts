import { expect, it, vi } from "vitest";
import { NativeVoice } from "./native-voice.js";
import { captureAssistantProviderReplay, restoreAssistantProviderReplay } from "./assistant-provider-replay.js";
import type { RuntimePromptAttachment } from "./runtime.js";

const clip = (path: string): RuntimePromptAttachment => ({
  name: "pi-voice-1200.wav", path, mimeType: "audio/wav", kind: "file", data: "YQ==",
});
const block = (text: string) => ({ type: "text" as const, text });

it("只给本次可发送且尚未转写的录音编号，按消息内 ref 去重", () => {
  const voice = new NativeVoice();
  voice.collect("m", [
    { ...clip("a"), name: "music.wav" }, { ...clip("b"), data: undefined },
    { ...clip("c"), voiceTranscript: { source: "enhancement", text: "已有" } },
  ]);
  expect(voice.instruction()).toBeUndefined();
  voice.collect("m", [clip("a"), clip("a")]);
  voice.collect("n", [clip("a")]);
  expect(voice.instruction()).toContain("2: pi-voice-1200.wav");
  expect(voice.instruction()).not.toContain("3:");
});

it("跨块隐藏标签，跳过无人声编号，闭合后只发一次完整事件并保留签名", () => {
  const voice = new NativeVoice();
  const second = clip("b");
  voice.collect("m", [clip("a"), second]);
  const emit = vi.fn();
  const prefix = '<voice_transcript id="2';
  expect(voice.project([block(prefix)], false, emit)).toEqual([block("")]);
  const body = `${prefix}">明天，不，今天。</voice_`;
  expect(voice.project([block(body)], false, emit)).toEqual([block("")]);
  expect(emit).toHaveBeenCalledWith({ type: "voice_transcript", messageId: "m", ref: "b", text: "明天，不，今天。", complete: false });
  const raw = [block(body), { ...block("transcript>\n好。"), textSignature: "sig" }];
  voice.project(raw, false, emit);
  const visible = voice.project(raw, true, emit);
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ complete: true, ref: "b" }));
  expect(second.voiceTranscript).toEqual({ source: "native", text: "明天，不，今天。" });
  expect(raw[0]).toEqual(block(body));
  expect(restoreAssistantProviderReplay(captureAssistantProviderReplay(visible), "", "好。")).toEqual([
    { ...block("好。"), textSignature: "sig" },
  ]);
});

it.each(['```xml\n<voice_transcript id="1">示例</voice_transcript>\n```', '<voice_transcript id="9">示例</voice_transcript>', '<video>'])
  ("保留非协议正文 %s", text => {
    const voice = new NativeVoice();
    voice.collect("m", [clip("a")]);
    const emit = vi.fn();
    expect(voice.project([block(text)], true, emit)).toEqual([block(text)]);
    expect(emit).not.toHaveBeenCalled();
  });

it("中断时清空临时转写，不泄露被截断的闭合标签", () => {
  const voice = new NativeVoice();
  const file = clip("a");
  voice.collect("m", [file]);
  const emit = vi.fn();
  const raw = [block('<voice_transcript id="1">尚未完成</voice')];
  expect(voice.project(raw, false, emit)).toEqual([block("")]);
  expect(voice.project(raw, true, emit)).toEqual([block("")]);
  voice.discardPartial(emit);
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ complete: false, text: "" }));
  expect(file.voiceTranscript).toBeUndefined();
});
