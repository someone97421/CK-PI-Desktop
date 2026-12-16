import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { isMediaReference, type AudioUnderstanding, type MediaReference, type SessionThinkingLevel, type UiMessage } from "@pi-desktop/shared";
import { inferAudio } from "./audio-inference.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

export type AudioEnhancement = {
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  prompt: string;
  contextTurns: number;
};
type Clip = { mediaRef: MediaReference; name: string };
type TextMessage = { role: "user" | "assistant"; text: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const audioIdFor = (ref: string) => `audio_${ref.slice("attachments/".length, "attachments/".length + 24)}`;

export function audioHistory(messages: UiMessage[], turns: number): TextMessage[] {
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
        const summary = file.audioUnderstanding?.text ?? "";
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

/** 正式结果随用户附件持久化；发送失败时按相同请求复用已完成的各段。 */
export async function prepareAudio(config: AudioEnhancement, clips: Clip[], text: string, messages: UiMessage[],
  scratchDir: string, signal: AbortSignal): Promise<AudioUnderstanding[]> {
  const { provider, thinkingLevel, prompt, contextTurns } = config;
  const history = audioHistory(messages, contextTurns);
  const promptHash = digest(prompt);
  const dir = join(scratchDir, "audio-understanding");
  await mkdir(dir, { recursive: true });
  const request = digest(JSON.stringify([provider.id, provider.modelId, thinkingLevel, promptHash, text, history]));
  const pending = new Map<string, Promise<AudioUnderstanding>>();
  async function understand(clip: Clip) {
    signal.throwIfAborted();
    const audioId = audioIdFor(clip.mediaRef.ref);
    const file = join(dir, `${request}-${audioId}.json`);
    try {
      const saved = JSON.parse(await readFile(file, "utf8")) as AudioUnderstanding;
      if (saved.audioId === audioId && saved.providerId === provider.id && saved.modelId === provider.modelId &&
          saved.promptHash === promptHash && saved.text?.trim()) return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    const answer = await inferAudio({ provider, thinkingLevel, ...clip, systemPrompt: prompt, history, text, signal });
    const result = { audioId, text: answer, providerId: provider.id, modelId: provider.modelId, createdAt: new Date().toISOString(), promptHash };
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(result));
    await rename(tmp, file);
    return result;
  }
  const results = await Promise.allSettled(clips.map(clip => {
    const key = clip.mediaRef.ref;
    if (!pending.has(key)) pending.set(key, understand(clip));
    return pending.get(key)!;
  }));
  signal.throwIfAborted();
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** 只索引当前会话已收到的内容寻址附件。模型传入的 ID 从不作为文件路径。 */
export class SessionAudio {
  private clips = new Map<string, Clip>();

  register(file: { path: string; name: string; mimeType?: string; size?: number }): string | undefined {
    const mediaRef = { ref: file.path, mimeType: file.mimeType, size: file.size };
    if (!isMediaReference(mediaRef) || !mediaRef.mimeType.startsWith("audio/")) return;
    const id = audioIdFor(mediaRef.ref);
    this.clips.set(id, { mediaRef, name: file.name });
    return id;
  }

  private static readonly parameters = Type.Object({
    audioId: Type.String({ description: "当前会话中音频标记的 ID。" }),
    prompt: Type.String({ description: "本次独立使用的系统提示词，不自动附带对话历史。" }),
  });

  tool({ provider, thinkingLevel }: AudioEnhancement): AgentTool<typeof SessionAudio.parameters> {
    return {
      name: "UnderstandAudio", label: "UnderstandAudio",
      description: "仅当已有音频描述不足以完成任务时，按 audioId 重新聆听当前会话的原始音频。用 prompt 明确本次需要核实或深入分析的问题和输出要求。已有信息足够时直接使用，不重复回听。",
      parameters: SessionAudio.parameters,
      execute: async (_callId, { audioId, prompt }, signal) => {
        const clip = this.clips.get(audioId);
        if (!clip) throw new Error("当前会话中找不到该音频");
        if (!prompt.trim()) throw new Error("请提供本次音频理解任务");
        const text = await inferAudio({ ...clip, provider, thinkingLevel, systemPrompt: prompt, text: "", history: [], signal });
        return { content: [{ type: "text", text }], details: { audioId } };
      },
    };
  }
}
