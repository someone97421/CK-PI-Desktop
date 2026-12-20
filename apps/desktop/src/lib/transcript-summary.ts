import {
  summarizeMessageUsage, summarizeUsageByModel, summarizeUsageRows, withUsageIdentity,
  type MessageUsage, type TaskModelUsage, type UiMessage,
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
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  hasError: boolean;
  streaming: boolean;
  hasContent: boolean;
  process: AssistantTurnPart[];
  responses: Extract<AssistantTurnPart, { kind: "message" }>[];
  lastActivityPart?: AssistantTurnPart;
};

const summaries = new WeakMap<AssistantTurnEntry, AssistantTurnSummary>();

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
    responseOutputEstimated: false, hasError: false, streaming: false,
    hasContent: false, process: [], responses: [],
  };
  const finalTaskParts = entry.task ? taskResponseParts(entry) : undefined;
  // Usage and timing belong to every non-nested assistant reply the turn
  // issued, not only the ones that render a message part: a provider ends the
  // reply before each tool call, so the reasoning-only steps live in activity
  // items. `assistantTurnModelMessages` is the single rule for that set;
  // reading only `result.messages` dropped their model calls from the totals.
  const noteAssistantMetrics = (message: UiMessage) => {
    // Activity items carry the same per-message state as message parts: a
    // reasoning-only reply can be streaming or errored on its own.
    result.hasError ||= Boolean(message.error);
    result.streaming ||= message.status === "streaming";
    if (message.modelId || message.usage || message.responseDurationMs || message.responseOutputTokens) {
      result.metaMessage = message;
    }
    // Settled replies only, like the usage aggregate: a streaming row's
    // partial timing or output must not open a second accounting basis.
    if (message.status !== "streaming") {
      const duration = message.responseDurationMs;
      if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
        result.responseDurationMs = (result.responseDurationMs ?? 0) + duration;
      }
      const output = message.usage?.outputTokens ?? message.responseOutputTokens;
      if (typeof output === "number" && Number.isFinite(output) && output > 0) {
        result.responseOutputTokens = (result.responseOutputTokens ?? 0) + output;
      }
      result.responseOutputEstimated ||= (!message.usage || message.usage.outputTokens <= 0) &&
        typeof message.responseOutputTokens === "number" && message.responseOutputTokens > 0;
    }
    if (message.usage) result.latestUsageMessage = message;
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
  result.usage = entry.task ? entry.task.usage : summarizeMessageUsage(modelMessages);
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
