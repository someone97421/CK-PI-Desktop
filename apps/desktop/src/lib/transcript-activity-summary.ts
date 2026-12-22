import type { UiMessage } from "@pi-desktop/shared";
import type { AssistantActivityItem, AssistantTurnPart } from "./assistant-turns";
import {
  ACTIVITY_BUCKET_ORDER,
  type ActivityBucket,
  type ActivityBucketId,
  type ActivityReports,
} from "./activity-group-label";
import { backgroundJobRowOf } from "./subagent-topology";
import { getToolAction, isSkippedTool } from "./tool-display";
import { automaticToolReport } from "./tool-presentation";
import { messageContentFacts } from "./transcript-summary";

const actionCache = new WeakMap<UiMessage, ActivityBucketId>();

/** Which label bucket a tool row belongs to, cached per message. */
function cachedAction(message: UiMessage): ActivityBucketId {
  const cached = actionCache.get(message);
  if (cached) return cached;
  const bucket = isSkippedTool(message) ? "skipped"
    : backgroundJobRowOf(message)?.kind === "wait" ? "waitCommand" : getToolAction(message.toolName);
  actionCache.set(message, bucket);
  return bucket;
}

function countCalls(counts: Map<ActivityBucketId, number>, calls: readonly UiMessage[]) {
  for (const call of calls) {
    const id = cachedAction(call);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
}

function actionBuckets(counts: Map<ActivityBucketId, number>) {
  return ACTIVITY_BUCKET_ORDER.map(id => ({ id, count: counts.get(id) ?? 0 }));
}

export function scriptActionBuckets(calls: readonly UiMessage[]) {
  const counts = new Map<ActivityBucketId, number>();
  countCalls(counts, calls);
  return actionBuckets(counts);
}

/**
 * What a group or a whole turn did, in one scan.
 *
 * The counts behind the group header: rows per action (reasoning counted apart,
 * because it is not an operation), the operation total, and the reasoning total.
 * Payload reads are cached per message so a streaming tail only costs the row
 * that changed.
 */
export function cachedActivitySummary(items: readonly AssistantActivityItem[]): {
  /** Every action, in label reading order, zero counts included. */
  buckets: ActivityBucket[];
  tools: number;
  thinking: number;
  reports: ActivityReports;
} {
  const counts = new Map<ActivityBucketId, number>();
  const reports = { subagent: 0, command: 0 };
  let tools = 0;
  let thinking = 0;
  for (const item of items) {
    if (item.kind === "thinking") {
      thinking += 1;
      continue;
    }
    if (item.kind === "tool" && item.nested?.length) {
      tools += item.nested.length;
      countCalls(counts, item.nested);
      continue;
    }
    const report = item.kind === "tool" && automaticToolReport(item.message);
    if (report) {
      reports[report.kind] += report.count;
      continue;
    }
    tools += 1;
    // A hosted search is a search even though it carries no tool name.
    const id = item.kind === "hostedSearch" ? "search" : cachedAction(item.message);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return {
    buckets: actionBuckets(counts),
    tools,
    thinking,
    reports,
  };
}

/** Precompute the legacy group's fallback formula without a per-second scan. */
export function activityTimingInputs(items: readonly AssistantActivityItem[]) {
  const startedAt = Date.parse(items[0]?.message.createdAt || "");
  let recordedEnd = -Infinity;
  let missingStartDuration = -Infinity;
  for (const { message } of items) {
    const completed = Date.parse(message.toolCompletedAt || "");
    const created = Date.parse(message.createdAt);
    const duration = message.toolDurationMs || 0;
    if (completed) recordedEnd = Math.max(recordedEnd, completed);
    else if (created) recordedEnd = Math.max(recordedEnd, created + duration);
    else missingStartDuration = Math.max(missingStartDuration, duration);
  }
  return { startedAt, recordedEnd, missingStartDuration };
}
export function countProcessSteps(parts: readonly AssistantTurnPart[]) {
  let count = 0;
  for (const part of parts) {
    if (part.kind === "compaction") continue;
    if (part.kind === "message") {
      if (messageContentFacts(part.message).hasContent) count += 1;
    } else {
      count += part.items.length;
    }
  }
  return count;
}
