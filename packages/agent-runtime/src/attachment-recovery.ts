import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { Writable } from "node:stream";
import { join } from "node:path";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { MEDIA_MIME_BY_EXTENSION, mediaReferenceOf, type MediaReference } from "@pi-desktop/shared";
import type { ClassifiedAgentError } from "./agent-errors.js";
import { mediaStore, type MediaStore } from "./media-store.js";

// 只保留失败请求实际载入的引用，不把附件或路径序列化到错误日志。
const rejectedMedia = new WeakMap<AssistantMessage, ReadonlySet<MediaReference>>();
export function recordRejectedMedia(error: AssistantMessage, sent: ReadonlySet<MediaReference>) {
  rejectedMedia.set(error, sent);
}

function rejection(error: ClassifiedAgentError, httpStatus?: number) {
  const status = httpStatus && httpStatus >= 400 ? httpStatus : error.details?.providerStatus;
  if (error.details?.origin || (status !== 400 && status !== 413 && status !== 422)) return;
  if (error.code !== "PROVIDER_ERROR" && error.code !== "CONTEXT_TOO_LARGE") return;
  const message = error.message.toLowerCase();
  if (/context[_ ](?:length|window)|max_(?:completion_|output_)?tokens|too many tokens|tool_choice|invalid_function_parameters/.test(message)) return;
  const size = status === 413 || /(?:request|payload|entity|body)[ _-](?:too[ _-]large|size limit)|audio_too_large/.test(message);
  const kind = message.match(/(?:invalid|unsupported|decode|corrupt|process|load)[ _-]+(?:input[ _-])?(audio|video|image)/)?.[1]
    ?? message.match(/(audio|video|image)(?:[ _-](?:file|format|input))?(?: is)?[ _-](?:invalid|unsupported|not supported|too[ _-]large|exceed|decod|corrupt)/)?.[1];
  if (size || kind || /\(no body\)|\bupstream request failed\b/.test(message)) return { status, kind, size };
}

function key(ref: MediaReference) {
  return `${ref.ref}:${ref.mimeType}`;
}

function candidates(messages: Message[], sent: ReadonlySet<MediaReference>, kind: string | undefined, size: boolean) {
  const history: MediaReference[] = [], recent: MediaReference[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
      history.push(...recent);
      recent.length = 0;
    }
    if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") continue;
    for (const part of message.content) {
      const ref = mediaReferenceOf(part);
      if (ref && sent.has(ref) && (!kind || ref.mimeType.startsWith(`${kind}/`))) recent.push(ref);
    }
  }
  if (size) return history.length ? history : recent;
  const refs = recent.length ? recent : history;
  // 无具体原因的中转错误优先保留图片，避免较新的截图掩盖前面失败的音视频。
  const av = refs.filter(ref => !ref.mimeType.startsWith("image/"));
  return av.length ? av : refs;
}

function replace(messages: Message[], notices: Map<string, string>): Message[] {
  if (!notices.size) return messages;
  let changed = false;
  const next = messages.map(message => {
    if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") return message;
    const content = message.content.map(part => {
      const ref = mediaReferenceOf(part);
      const text = ref && notices.get(key(ref));
      if (!text) return part;
      changed = true;
      return { type: "text" as const, text };
    });
    return { ...message, content };
  });
  return changed ? next : messages;
}

/** 仅替换请求副本；原始消息、附件和回放不变。每个会话运行时独立持有。 */
export class AttachmentRecovery {
  private readonly notices = new Map<string, string>();

  constructor(private readonly scratchDir: string, private readonly store: MediaStore = mediaStore) {}

  apply(messages: Message[]) {
    return replace(messages, this.notices);
  }

  async prepare(messages: Message[], failure: AssistantMessage, error: ClassifiedAgentError, status?: number, signal?: AbortSignal) {
    const sent = rejectedMedia.get(failure);
    rejectedMedia.delete(failure);
    if (!sent?.size) return;
    const reason = rejection(error, status);
    if (!reason) return;
    const refs = candidates(messages, sent, reason.kind, reason.size);
    if (!refs.length) return;
    const pending = new Map<string, string>();
    let dir: string | undefined;
    const discard = async () => {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    };
    try {
      signal?.throwIfAborted();
      await mkdir(this.scratchDir, { recursive: true });
      dir = await mkdtemp(join(this.scratchDir, "media-recovery-"));
      for (const ref of refs) {
        if (pending.has(key(ref))) continue;
        const extension = Object.keys(MEDIA_MIME_BY_EXTENSION).find(ext => MEDIA_MIME_BY_EXTENSION[ext] === ref.mimeType)
          ?? (ref.mimeType.startsWith("image/") ? ref.mimeType.slice(6) : "bin");
        const path = join(dir, `${pending.size + 1}.${extension}`);
        const blob = await this.store.blob(ref, signal);
        await blob.stream().pipeTo(Writable.toWeb(createWriteStream(path, { flags: "wx" })), { signal });
        pending.set(key(ref), `[媒体请求被拒（HTTP ${reason.status}），未传入原始内容；${ref.mimeType}，${ref.size} 字节，本地副本：${path}]`);
      }
    } catch {
      await discard();
      signal?.throwIfAborted();
      // 无法提供可用文件时保留原始接口错误，不发送空附件占位。
      return;
    }
    return {
      messages: replace(messages, pending), discard,
      commit: () => { for (const [id, text] of pending) this.notices.set(id, text); },
    };
  }
}
