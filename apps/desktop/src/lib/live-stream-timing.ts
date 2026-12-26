import type { UiMessage } from "@pi-desktop/shared";

// 流开始事件可能只有空帧。首段思考或正文到达后才开始估速，不改写消息时间和历史记录。
const firstOutput = new WeakMap<UiMessage, number>();

export function trackLiveOutput(previous: UiMessage, next: UiMessage, now = Date.now()) {
  if (next.role !== "assistant" || next.status !== "streaming" || !(next.thinking || next.content)) return;
  const start = firstOutput.get(previous) ?? (previous.thinking || previous.content ? undefined : now);
  if (start !== undefined) firstOutput.set(next, start);
}

export function liveStreamMs(message: UiMessage, now: number): number | undefined {
  if (message.status !== "streaming") return undefined;
  const start = firstOutput.get(message);
  const ms = start !== undefined ? now - start : message.modelStreamDurationMs ?? (now - Date.parse(message.createdAt));
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

// 创建时间从流开始算，包含空帧；这里只补原始等待，不重复加上首段输出延迟。
export function liveRequestMs(message: UiMessage, now: number): number | undefined {
  const elapsed = firstOutput.has(message) ? now - Date.parse(message.createdAt) : liveStreamMs(message, now);
  if (elapsed === undefined || elapsed <= 0) return undefined;
  return elapsed + (message.providerWaitMs ?? 0);
}

export function liveWaitMs(message: UiMessage): number | undefined {
  const start = firstOutput.get(message);
  if (start === undefined || message.providerWaitMs === undefined) return message.providerWaitMs;
  return message.providerWaitMs + Math.max(0, start - Date.parse(message.createdAt));
}
