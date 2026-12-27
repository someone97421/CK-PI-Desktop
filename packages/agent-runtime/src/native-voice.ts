import type { AssistantMessage } from "@earendil-works/pi-ai";
import { voiceDurationMs, type AgentEventEnvelope } from "@pi-desktop/shared";
import type { RuntimePromptAttachment } from "./runtime.js";

type VoiceEvent = Extract<AgentEventEnvelope["event"], { type: "voice_transcript" }>;
type Recording = { messageId: string; attachment: RuntimePromptAttachment };
const close = "</voice_transcript>";
const open = (id: number) => `<voice_transcript id="${id}">`;

/** 只消费当前请求开头的转写区。供应商原始块留在 Agent，展示副本按删减后的长度记录签名边界。 */
export class NativeVoice {
  private recordings: Recording[] = [];
  private sent = new Map<number, VoiceEvent>();

  collect(messageId: string, attachments: RuntimePromptAttachment[]) {
    for (const attachment of attachments) {
      if (attachment.kind !== "file" || !voiceDurationMs(attachment.name, attachment.mimeType) ||
          !(attachment.mediaRef || attachment.data) || attachment.audioUnderstanding || attachment.voiceTranscript) continue;
      if (!this.recordings.some(item => item.messageId === messageId && item.attachment.path === attachment.path)) {
        this.recordings.push({ messageId, attachment });
      }
    }
  }

  instruction(): string | undefined {
    if (!this.recordings.length) return;
    const names = this.recordings.map(({ attachment }, i) => `${i + 1}: ${attachment.name}`).join("、");
    return `仅本次首次响应，在正文或工具调用前按录音顺序（${names}）逐条输出 ${open(1)}讲话原文${close}，id 从 1 起。忠实保留措辞和口头纠正，适当加标点，听不清标[听不清]，无人声则略过该编号。随后正常处理请求，不重复转写。`;
  }

  discardPartial(emit: (event: VoiceEvent) => void) {
    for (const event of this.sent.values()) {
      if (!event.complete) emit({ ...event, text: "" });
    }
  }

  project(content: AssistantMessage["content"], final: boolean, emit: (event: VoiceEvent) => void): AssistantMessage["content"] {
    if (!this.recordings.length || !Array.isArray(content)) return content;
    const raw = content.map(block => block.type === "text" ? block.text : "").join("");
    let rest = raw.trimStart();
    let next = 1;
    while (next <= this.recordings.length) {
      const match = /^<voice_transcript id="([1-9]\d*)">/.exec(rest);
      if (!match) {
        if ((!final || rest.startsWith("<voice_")) && this.recordings.some((_, i) => i + 1 >= next && open(i + 1).startsWith(rest))) rest = "";
        break;
      }
      const id = Number(match[1]);
      if (id < next || id > this.recordings.length) break;
      const { messageId, attachment } = this.recordings[id - 1]!;
      const body = rest.slice(match[0].length);
      const end = body.indexOf(close);
      const complete = end >= 0;
      const last = body.lastIndexOf("<");
      const partialClose = last >= 0 && close.startsWith(body.slice(last));
      if (final && !complete) {
        // 闭合标签被截断时丢弃残片；完全缺失时保留可能的正常回复。
        rest = partialClose ? "" : body;
        next = id + 1;
        break;
      }
      const text = body.slice(0, complete ? end : partialClose ? last : body.length).trim();
      const previous = this.sent.get(id);
      if (text && !previous?.complete && (complete || previous?.text !== text)) {
        const event: VoiceEvent = { type: "voice_transcript", messageId, ref: attachment.path, text, complete };
        this.sent.set(id, event);
        if (complete) attachment.voiceTranscript = { text, source: "native" };
        emit(event);
      }
      rest = complete ? body.slice(end + close.length).trimStart() : "";
      next = id + 1;
    }
    if (next === 1 && (rest || !raw.trim())) return content;
    let skip = raw.length - rest.length;
    return content.map(block => {
      if (!skip || block.type !== "text") return block;
      const text = block.text.slice(skip);
      skip -= block.text.length - text.length;
      return { ...block, text };
    });
  }
}
