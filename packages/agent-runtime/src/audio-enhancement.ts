import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { isMediaReference, voiceDurationMs, type AudioUnderstanding, type VideoUnderstanding, type MediaReference, type SessionThinkingLevel, type UiMessage } from "@pi-desktop/shared";
import { inferMedia, MediaSizeError } from "./audio-inference.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

export type MediaEnhancement = {
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  prompt: string;
  contextTurns: number;
};
export type Enhancements = { audioEnhancement?: MediaEnhancement; videoEnhancement?: MediaEnhancement };
type Understanding = (AudioUnderstanding & { transcript?: string }) | VideoUnderstanding;
type Clip = { mediaRef: MediaReference; name: string; pointingImages?: MediaReference[] };
type TextMessage = { role: "user" | "assistant"; text: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const mediaIdFor = (ref: MediaReference) => `${ref.mimeType.startsWith("video/") ? "video" : "audio"}_${ref.ref.slice("attachments/".length, "attachments/".length + 24)}`;

// 同一段声音搭配不同指引页时，摘要缓存、并发去重和回听都必须独立。
function clipId({ mediaRef, pointingImages }: Clip) {
  if (!pointingImages?.length) return mediaIdFor(mediaRef);
  return `audio_${digest(JSON.stringify([mediaRef.ref, ...pointingImages.map(image => image.ref)])).slice(0, 24)}`;
}

function inferenceClip(clip: Clip, provider: RuntimeProviderConfig): Clip {
  if (!clip.pointingImages || visionFromModelConfig(provider.modelConfig)) return clip;
  return { mediaRef: clip.mediaRef, name: clip.name };
}

export function enhancementFor(config: Enhancements, mime: string) {
  return mime.startsWith("video/") ? config.videoEnhancement : mime.startsWith("audio/") ? config.audioEnhancement : undefined;
}

export function summaryText(summary: { audioId: string; text: string } | { videoId: string; text: string }) {
  const label = "videoId" in summary ? `视频 videoId=${summary.videoId}` : `音频 audioId=${summary.audioId}`;
  return `[${label} · 增强模型理解] ${summary.text}`;
}

/** 工具读取不转发会话历史，使用所选辅助模型的摘要提示。 */
export async function summarizeToolMedia(helper: MediaEnhancement, ref: MediaReference, name: string, signal?: AbortSignal, transient = false) {
  const text = await inferMedia({ provider: helper.provider, thinkingLevel: helper.thinkingLevel, systemPrompt: helper.prompt,
    mediaRef: ref, name, history: [], text: "", signal });
  if (transient) return text;
  const id = mediaIdFor(ref);
  return summaryText(ref.mimeType.startsWith("video/") ? { videoId: id, text } : { audioId: id, text });
}

export function mediaHistory(messages: UiMessage[], turns: number): TextMessage[] {
  const history: TextMessage[] = [];
  let reply: string | undefined;
  for (let i = messages.length - 1; i >= 0 && turns > 0; i--) {
    const m = messages[i]!;
    if (m.parentToolCallId || m.nestedParentToolCallId || m.modelSystem) continue;
    if (m.role === "assistant" && !m.error && !m.isError && (!m.status || m.status === "complete") &&
        !m.providerReplay?.toolCalls?.length && (!m.task?.finalMessageId || m.task.finalMessageId === m.id)) {
      reply ??= m.content.trim() || undefined;
    }
    if (m.role !== "user") continue;
    if (!m.sessionMessage) {
      let text = m.command ?? m.content;
      for (const file of m.attachments ?? []) {
        const summary = file.audioUnderstanding?.text ?? file.videoUnderstanding?.text ?? "";
        if (file.inlinePath && text.includes(file.inlinePath)) text = text.replace(file.inlinePath, () => summary);
        else if (summary) text += `\n${summary}`;
      }
      if (text.trim()) {
        if (reply) history.push({ role: "assistant", text: reply });
        history.push({ role: "user", text: text.trim() });
      }
      turns--;
    }
    reply = undefined;
  }
  return history.reverse();
}

const recordingPrompt = `本次录音的讲话原文放在 <voice_transcript id="1">原文</voice_transcript> 中。忠实保留措辞和自我纠正，适当整理标点，听不清处标记为 [听不清]，无人声时省略该片段。其他听觉信息在标签外补充，不重复转写原文。`;

/** 正式结果随用户附件持久化；发送失败时按相同请求复用已完成的各段。 */
export async function prepareMedia(config: Enhancements, clips: Clip[], text: string, messages: UiMessage[],
  scratchDir: string, signal: AbortSignal): Promise<Array<Understanding | { sizeError: string }>> {
  const pending = new Map<string, Promise<Understanding>>();
  async function understand(clip: Clip, id: string) {
    signal.throwIfAborted();
    const selected = enhancementFor(config, clip.mediaRef.mimeType);
    if (!selected) throw new Error("辅助模型不可用，请检查多模态设置");
    const { provider, thinkingLevel, contextTurns } = selected;
    const recording = voiceDurationMs(clip.name, clip.mediaRef.mimeType);
    const prompt = recording ? `${selected.prompt}\n${recordingPrompt}` : selected.prompt;
    const history = mediaHistory(messages, contextTurns);
    const promptHash = digest(prompt);
    const video = clip.mediaRef.mimeType.startsWith("video/");
    const dir = join(scratchDir, video ? "video-understanding" : "audio-understanding");
    await mkdir(dir, { recursive: true });
    const input = inferenceClip(clip, provider);
    const request = digest(JSON.stringify([provider.id, provider.modelId, thinkingLevel, promptHash, text, history]));
    const file = join(dir, `${request}-${id}${input.pointingImages ? "-vision" : ""}.json`);
    try {
      const saved = JSON.parse(await readFile(file, "utf8")) as Understanding;
      if (("videoId" in saved ? saved.videoId : saved.audioId) === id && saved.providerId === provider.id && saved.modelId === provider.modelId &&
          saved.promptHash === promptHash && saved.text?.trim()) return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    const answer = await inferMedia({ provider, thinkingLevel, ...input, systemPrompt: prompt, history, text, signal });
    const transcript = recording ? /<voice_transcript\s+id=["']1["']\s*>([\s\S]*?)<\/voice_transcript>/.exec(answer)?.[1]?.trim() : undefined;
    // 讲话原文仍是主模型理解内容的一部分，只去除展示协议。
    const understanding = recording ? answer.replace(/<\/?voice_transcript\b[^>]*>/g, "").trim() : answer;
    const result = { ...(video ? { videoId: id } : { audioId: id }), text: understanding,
      ...(transcript ? { transcript } : {}), providerId: provider.id, modelId: provider.modelId, createdAt: new Date().toISOString(), promptHash };
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(result));
    await rename(tmp, file);
    return result;
  }
  const recordings = new Map<string, Clip>();
  for (const clip of clips) {
    if (!isMediaReference(clip.mediaRef)) throw new Error("无效的媒体附件引用");
    if (voiceDurationMs(clip.name, clip.mediaRef.mimeType)) recordings.set(clipId(clip), clip);
  }
  const results = await Promise.allSettled(clips.map(clip => {
    const key = clipId(clip);
    if (!pending.has(key)) pending.set(key, understand(recordings.get(key) ?? clip, key));
    return pending.get(key)!;
  }));
  signal.throwIfAborted();
  return results.map((result, index) => {
    if (result.status === "rejected") {
      if (result.reason instanceof MediaSizeError) return { sizeError: result.reason.message };
      throw result.reason;
    }
    const clip = clips[index]!;
    if ("transcript" in result.value && !voiceDurationMs(clip.name, clip.mediaRef.mimeType)) {
      const { transcript: _, ...understanding } = result.value;
      return understanding;
    }
    return result.value;
  });
}

/** 只索引当前会话已收到的内容寻址附件。模型传入的 ID 从不作为文件路径。 */
export class SessionMedia {
  private clips = new Map<string, Clip>();

  constructor(public enhancements: Enhancements) {}

  register(file: { path: string; name: string; mimeType?: string; size?: number; pointingImages?: MediaReference[] }): string | undefined {
    const mediaRef = { ref: file.path, mimeType: file.mimeType, size: file.size };
    if (!isMediaReference(mediaRef) || !enhancementFor(this.enhancements, mediaRef.mimeType)) return;
    const clip = { mediaRef, name: file.name, pointingImages: file.pointingImages };
    const id = clipId(clip);
    this.clips.set(id, clip);
    return id;
  }

  private static readonly prompt = Type.String({ description: "本次独立使用的系统提示词，不自动附带对话历史。" });
  private static readonly audioParams = Type.Object({
    audioId: Type.String({ description: "当前会话中音频标记的 ID。" }), prompt: SessionMedia.prompt,
  });
  private static readonly videoParams = Type.Object({
    videoId: Type.String({ description: "当前会话中视频标记的 ID。" }), prompt: SessionMedia.prompt,
  });

  private async recall(config: MediaEnhancement, kind: "audio" | "video", id: string, prompt: string, signal?: AbortSignal) {
    const clip = this.clips.get(id);
    const label = kind === "audio" ? "音频" : "视频";
    if (!clip?.mediaRef.mimeType.startsWith(`${kind}/`)) throw new Error(`当前会话中找不到该${label}`);
    if (!prompt.trim()) throw new Error(`请提供本次${label}理解任务`);
    const text = await inferMedia({ ...inferenceClip(clip, config.provider), provider: config.provider, thinkingLevel: config.thinkingLevel,
      systemPrompt: prompt, text: "", history: [], signal });
    return { content: [{ type: "text" as const, text }], details: { [`${kind}Id`]: id } };
  }

  audioTool(config: MediaEnhancement): AgentTool<typeof SessionMedia.audioParams> {
    return {
      name: "UnderstandAudio", label: "UnderstandAudio",
      description: "仅当已有音频描述不足以完成任务时，按 audioId 重新聆听当前会话的原始音频。用 prompt 明确本次需要核实或深入分析的问题和输出要求。已有信息足够时直接使用，不重复回听。",
      parameters: SessionMedia.audioParams,
      execute: (_callId, { audioId, prompt }, signal) => this.recall(config, "audio", audioId, prompt, signal),
    };
  }

  videoTool(config: MediaEnhancement): AgentTool<typeof SessionMedia.videoParams> {
    return {
      name: "UnderstandVideo", label: "UnderstandVideo",
      description: "仅当已有视频描述不足以完成任务时，按 videoId 重新查看当前会话的原始视频。用 prompt 明确本次需要核实或深入分析的问题和输出要求。已有信息足够时直接使用，不重复观看。",
      parameters: SessionMedia.videoParams,
      execute: (_callId, { videoId, prompt }, signal) => this.recall(config, "video", videoId, prompt, signal),
    };
  }
}
