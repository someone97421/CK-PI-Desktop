import {
  summarizeMessageUsage, summarizeStreamRate, summarizeUsageByModel, summarizeUsageRows, withUsageIdentity,
  type MessageUsage, type StreamRate, type TaskModelUsage, type UiMessage,
} from "@pi-desktop/shared";
import {
  assistantTurnModelMessages,
  assistantTurnResponseDuration,
  type AssistantActivityItem,
  type AssistantTurnEntry,
  type AssistantTurnPart,
} from "./assistant-turns";
import { projectAssistantCommentary } from "./assistant-commentary";

const contentFacts = new WeakMap<UiMessage, { trimmedContent: string; hasContent: boolean }>();

/** Renderer snapshots are immutable; a same-id replacement is a new cache key. */
export function messageContentFacts(message: UiMessage) {
  let facts = contentFacts.get(message);
  if (!facts) {
    const trimmedContent = (message.content || "").trim();
    facts = { trimmedContent, hasContent: Boolean(trimmedContent) };
    contentFacts.set(message, facts);
  }
  return facts;
}

export type AssistantTurnSummary = {
  messages: UiMessage[];
  tools: UiMessage[];
  changeTools: UiMessage[];
  activityItems: AssistantActivityItem[];
  toolItems: Extract<AssistantActivityItem, { kind: "tool" }>[];
  generatedImages: UiMessage[];
  actionMessage?: UiMessage;
  metaMessage?: UiMessage;
  latestUsageMessage?: UiMessage;
  usage?: MessageUsage;
  usageByModel?: TaskModelUsage[];
  legacyUsage?: MessageUsage[];
  responseDurationMs?: number;
  streamRate?: StreamRate;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  hasError: boolean;
  stopped: boolean;
  streaming: boolean;
  hasContent: boolean;
  process: AssistantTurnPart[];
  responses: Extract<AssistantTurnPart, { kind: "message" }>[];
  lastActivityPart?: AssistantTurnPart;
};

const summaries = new WeakMap<AssistantTurnEntry, AssistantTurnSummary>();
const requestSummaries = new WeakMap<AssistantTurnEntry, AssistantTurnSummary>();

export function getRequestSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  if (!entry.earlierSegments?.length || entry.task) return getAssistantTurnSummary(entry);
  const cached = requestSummaries.get(entry);
  if (cached) return cached;
  const segments = [...entry.earlierSegments, entry];
  const summary = getAssistantTurnSummary({
    kind: "assistant-turn", id: entry.id,
    parts: segments.flatMap(segment => segment.parts),
    modelMessages: segments.flatMap(assistantTurnModelMessages),
  });
  requestSummaries.set(entry, summary);
  return summary;
}

/** 旧转录缺少模型账本时，只还原当前轮次已加载的请求；任务来源也包含子代理。 */
function legacyTurnUsage(messages: readonly UiMessage[]) {
  const rows: MessageUsage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || message.status === "streaming" || !message.usage) continue;
    const { usage } = message;
    if (usage.operations?.length || (usage.operationId && usage.modelId)) {
      rows.push(usage);
      continue;
    }
    const modelId = usage.modelId ?? message.responseModelId ?? message.modelId;
    const providerId = usage.providerId ?? message.providerId;
    const attributed = usage.operationId ? { ...usage, modelId, providerId } : withUsageIdentity(usage, {
      operationId: `message:${message.id}`, usageOrigin: "legacy", providerId, modelId,
    });
    if (attributed) rows.push(attributed);
  }
  return summarizeUsageRows(rows);
}

function taskResponseParts(entry: AssistantTurnEntry): Set<AssistantTurnPart> {
  const responses = new Set<AssistantTurnPart>();
  if (entry.task?.status !== "completed" || !entry.finalMessageId) return responses;
  const finalIndex = entry.parts.findIndex((part) => part.kind === "message" && part.message.id === entry.finalMessageId);
  for (let index = finalIndex; index >= 0; index -= 1) {
    const part = entry.parts[index];
    if (part.kind === "activity" && part.items.some((item) => item.kind === "tool")) break;
    if (part.kind !== "message") continue;
    const { role, status, error } = part.message;
    if (role !== "assistant" || status !== "complete" || error) break;
    if (messageContentFacts(part.message).hasContent) responses.add(part);
  }
  return responses;
}

/**
 * Share content facts between the transcript and composer without joining the
 * reply on a stream tick. A changed turn still scans references/metadata, not
 * old text. Key by the immutable entry so task metadata and compaction parts
 * remain consistent in deferred and retained panes.
 */
export function getAssistantTurnSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  const cached = summaries.get(entry);
  if (cached) return cached;
  const result: AssistantTurnSummary = {
    messages: [], tools: [], changeTools: [], activityItems: [], toolItems: [], generatedImages: [],
    responseOutputEstimated: false, hasError: false, stopped: false, streaming: false,
    hasContent: false, process: [], responses: [],
  };
  const finalTaskParts = entry.task ? taskResponseParts(entry) : undefined;
  // Usage and timing belong to every non-nested assistant reply the turn
  // issued, not only the ones that render a message part: a provider ends the
  // reply before each tool call, so the reasoning-only steps live in activity
  // items. `assistantTurnModelMessages` is the single rule for that set;
  // reading only `result.messages` dropped their model calls from the totals.
  const durations = new Map<string, number>();
  const rollups: { keys: string[]; duration: number }[] = [];
  const timedOutput = new Set<string>();
  const estimates = new Map<string, number>();
  const noteDuration = (key: string, duration?: number) => {
    if (duration && Number.isFinite(duration) && duration > 0) durations.set(key, Math.max(durations.get(key) ?? 0, duration));
  };
  let finalTurnId: string | undefined;
  const noteAssistantMetrics = (message: UiMessage) => {
    // Activity items carry the same per-message state as message parts: a
    // reasoning-only reply can be streaming or errored on its own.
    if (message.turnId !== finalTurnId) {
      result.hasError = false;
      result.stopped = false;
      finalTurnId = message.turnId;
    }
    result.hasError ||= Boolean(message.error) && message.status !== "aborted";
    result.stopped ||= message.status === "aborted";
    result.streaming ||= message.status === "streaming";
    if (message.usage) result.latestUsageMessage = message;
    if (message.modelId || message.usage || message.responseDurationMs || message.responseOutputTokens) {
      result.metaMessage = message;
    }
    // Settled replies only, like the usage aggregate: a streaming row's
    // partial timing or output must not open a second accounting basis.
    if (message.status !== "streaming") {
      const usage = message.usage;
      const records = usage?.operations;
      if (records?.length) {
        if (records.length > 1 && message.responseDurationMs && message.responseDurationMs > 0 && Number.isFinite(message.responseDurationMs)) {
          const keys = records.map(record => `operation:${record.operationId}`);
          if (new Set(keys).size === keys.length) rollups.push({ keys, duration: message.responseDurationMs });
        }
        for (const record of records) {
          if (record.outputTokens > 0) timedOutput.add(`operation:${record.operationId}`);
          noteDuration(`operation:${record.operationId}`, record.modelCall?.durationMs ?? (records.length === 1 ? message.responseDurationMs : undefined));
          if (record.outputTokens > 0) estimates.delete(`operation:${record.operationId}`);
        }
        return;
      }
      if (usage && !usage.operationId) (result.legacyUsage ??= []).push(usage);
      const key = usage?.operationId ? `operation:${usage.operationId}` : `row:${message.id}`;
      if (usage?.outputTokens || message.responseOutputTokens) timedOutput.add(key);
      noteDuration(key, usage?.modelCall?.durationMs ?? message.responseDurationMs);
      const estimate = message.responseOutputTokens;
      if (usage?.outputTokens) estimates.delete(key);
      else if (estimate && Number.isFinite(estimate) && estimate > 0) {
        estimates.set(key, estimate);
      }
    }
  };
  const last = entry.parts.at(-1);
  const answer = last?.kind === "message" && last.message.role === "assistant" && messageContentFacts(last.message).hasContent
    ? last : undefined;
  for (const part of entry.parts) {
    if (part.kind === "compaction") {
      result.process.push(part);
      continue;
    }
    if (part.kind === "activity") {
      result.process.push(part);
      result.lastActivityPart = part;
      for (const item of part.items) {
        result.activityItems.push(item);
        if (item.kind !== "tool") continue;
        for (const nested of item.nested ?? []) {
          result.tools.push(nested);
          result.changeTools.push(nested);
          if (nested.toolName === "GenerateImages") result.generatedImages.push(nested);
        }
        result.toolItems.push(item);
        result.tools.push(item.message);
        result.changeTools.push(item.message);
        if (item.delegate) {
          for (const child of item.delegate.items) {
            if (child.kind === "tool") result.changeTools.push(child.message);
          }
        }
        if (item.message.toolName === "GenerateImages") result.generatedImages.push(item.message);
      }
      continue;
    }
    const message = part.message;
    result.messages.push(message);
    const projection = projectAssistantCommentary(message);
    if (projection) result.process.push(...projection.progress);
    const reply = projection?.reply ?? part;
    const hasReply = messageContentFacts(reply.message).hasContent;
    const isResponse = finalTaskParts ? finalTaskParts.has(part) && hasReply : part === answer || message.error;
    if (!projection || hasReply || message.error || message.outputTruncated) {
      if (isResponse) result.responses.push(reply);
      else result.process.push(reply);
    }
    if (message.role === "assistant" && hasReply && (!finalTaskParts || isResponse)) {
      result.actionMessage = reply.message;
      result.hasContent = true;
    }
  }
  const modelMessages = assistantTurnModelMessages(entry);
  for (const message of modelMessages) noteAssistantMetrics(message);
  result.streamRate = summarizeStreamRate(modelMessages);
  result.usage = entry.task ? entry.task.usage : summarizeMessageUsage(modelMessages);
  let output = (entry.task ? summarizeMessageUsage(modelMessages) : result.usage)?.outputTokens ?? 0;
  for (const record of result.usage?.operations ?? []) if (record.outputTokens > 0) estimates.delete(`operation:${record.operationId}`);
  const covered = new Set<string>();
  let totalMs = 0;
  const candidates = rollups.map(({ keys, duration }) => ({
    keys, duration, missing: keys.filter(key => !durations.has(key)).length, id: JSON.stringify(keys.slice().sort()),
  })).sort((left, right) => right.missing - left.missing || left.keys.length - right.keys.length ||
    left.id.localeCompare(right.id) || right.duration - left.duration);
  for (const { keys, duration, missing } of candidates) {
    if (!missing || keys.some(key => covered.has(key))) continue;
    if (keys.reduce((sum, key) => sum + (durations.get(key) ?? 0), 0) > duration) continue;
    for (const key of keys) covered.add(key);
    totalMs += duration;
  }
  for (const [key, duration] of durations) if (!covered.has(key)) totalMs += duration;
  if (totalMs > 0 && [...timedOutput].every(key => durations.has(key) || covered.has(key))) result.responseDurationMs = totalMs;
  for (const estimate of estimates.values()) output += estimate;
  result.responseOutputEstimated = estimates.size > 0;
  if (Number.isFinite(output) && output > 0) result.responseOutputTokens = output;
  if (entry.task) result.responseDurationMs = assistantTurnResponseDuration(entry);
  if (entry.task ? entry.task.status !== "running" : !result.streaming) {
    const saved = entry.task?.usageByModel;
    if (saved?.length) {
      result.usageByModel = saved;
      result.usage ??= summarizeUsageRows(saved);
    } else {
      // 混合新旧消息时，直接汇总后的 operations 不含缺少请求 ID 的旧行。
      const mixed = !entry.task && modelMessages.length > 1 && modelMessages.some(({ usage }) =>
        usage && !usage.operations?.length && (!usage.operationId || !usage.modelId));
      const ledger = mixed ? legacyTurnUsage(modelMessages) : result.usage;
      result.usageByModel = summarizeUsageByModel(ledger);
      if (entry.task && !result.usageByModel) {
        const legacy = legacyTurnUsage(entry.sourceMessages ?? modelMessages);
        result.usageByModel = summarizeUsageByModel(legacy);
        result.usage ??= legacy;
      }
    }
  }
  summaries.set(entry, result);
  return result;
}

/** Do not retain duplicated reply text in the session-wide projection cache. */
export function getAssistantTurnContent(entry: AssistantTurnEntry): string {
  const summary = getAssistantTurnSummary(entry);
  if (entry.task) return summary.responses.map((part) => part.message.content).join("\n\n");
  return summary.messages
    .map((message) => messageContentFacts(projectAssistantCommentary(message)?.reply.message ?? message).trimmedContent)
    .filter(Boolean)
    .join("\n\n");
}

/** Preserve a derived input when only unrelated text/thinking items changed. */
export function reuseReferences<T>(previous: readonly T[] | undefined, next: T[]): T[] {
  if (previous === next) return next;
  return previous && previous.length === next.length && previous.every((item, index) => item === next[index])
    ? previous as T[] : next;
}
