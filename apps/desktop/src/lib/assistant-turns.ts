import { sameScriptCalls, scriptActivity } from "./script-activity";
import type {
  HostedSearchRound,
  MessageUsage,
  UiMessage,
} from "@pi-desktop/shared";
import {
  summarizeMessageUsage,
  hostedSearchRounds,
  runElapsedMs,
  withoutReasoningReplayPlaceholder,
} from "@pi-desktop/shared";
import { delegationExecutionKey, getToolAction, isTaskMessage } from "./tool-display";
import { toolResultPayload } from "./tool-presentation";
import { getAssistantTurnSummary, getRequestSummary, messageContentFacts } from "./transcript-summary";
import { turnUsageBreakdown } from "./context-usage";
import { continuationSource } from "./continuation-source";
import { attachRequestResults } from "./request-results";
import { compactionMarksEqual, type TranscriptCompactionMark } from "./transcript-compaction";

export function isCompletedSubagentReceipt(message: UiMessage): boolean {
  return message.role === "tool" && message.status === "complete" &&
    (message.toolName === "TaskReport" || message.toolName === "TaskExecution");
}

export type AssistantActivityItem =
  | { kind: "thinking"; message: UiMessage }
  | {
      kind: "tool";
      message: UiMessage;
      /** Present on a `Task` call: what the delegate it spawned did. */
      delegate?: SubagentRun;
      nested?: UiMessage[];
    }
  | {
      kind: "hostedSearch";
      message: UiMessage;
      /** One provider search round of the message; each round is a row. */
      round: HostedSearchRound;
    };

/** One row a delegate produced, in the order the delegate produced it. */
export type SubagentRunItem =
  | { kind: "thinking"; message: UiMessage }
  | { kind: "tool"; message: UiMessage }
  | { kind: "answer"; message: UiMessage };

/**
 * Everything one delegate did inside a single `Task` call (ADR 0062).
 *
 * Delegate rows arrive on the session stream interleaved with the parent's —
 * parallel delegates guarantee it — so they are collected by the `Task` call
 * that spawned them and rendered under it. That mirrors the model's view: the
 * parent only ever sees the report, never these rows.
 */
export type SubagentRun = {
  /** Definition name, when the runtime attributed the rows to one. */
  agentName?: string;
  items: SubagentRunItem[];
};

export type AssistantTurnPart =
  | { kind: "message"; message: UiMessage; sourceMessageId?: string }
  | { kind: "compaction"; mark: TranscriptCompactionMark }
  | {
      kind: "activity";
      items: AssistantActivityItem[];
      endedAt?: string;
    };

export type AssistantTurnEntry = {
  kind: "assistant-turn";
  id: string;
  anchorId?: string;
  parts: AssistantTurnPart[];
  task?: UiMessage["task"];
  sourceMessages?: UiMessage[];
  continues?: true;
  requestTotalTokens?: number;
  earlierSegments?: readonly AssistantTurnEntry[];
  reports?: UiMessage[];
  finalMessageId?: string;
  /**
   * Top-level assistant replies of this turn in stream order, present only
   * when the turn includes at least one filtered-out assistant reply carrying
   * usage or timing (#2999). Kept out of `parts` so nothing renders for hidden
   * rows, while preserving exact call order for turn totals and latest meta.
   */
  modelMessages?: UiMessage[];
};

export type TranscriptEntry =
  | { kind: "message"; message: UiMessage }
  | { kind: "compaction"; mark: TranscriptCompactionMark }
  | AssistantTurnEntry;

export function messageThinking(message: UiMessage): string {
  if (typeof message.thinking !== "string") return "";
  // An echoed replay placeholder is not the model's reasoning (#1945).
  const thinking = withoutReasoningReplayPlaceholder(message.thinking);
  return thinking.trim() ? thinking : "";
}

export function isVisibleMessage(message: UiMessage): boolean {
  if (message.role === "system" && message.modelSystem) return false;
  return !(
    message.role === "assistant" &&
    !messageContentFacts(message).hasContent &&
    !messageThinking(message) &&
    !message.hostedSearch &&
    !message.error
  );
}

function hasAssistantTurnMetrics(message: UiMessage): boolean {
  return Boolean(
    message.usage ||
      (typeof message.responseDurationMs === "number" &&
        Number.isFinite(message.responseDurationMs) &&
        message.responseDurationMs > 0) ||
      (typeof message.responseOutputTokens === "number" &&
        Number.isFinite(message.responseOutputTokens) &&
        message.responseOutputTokens > 0),
  );
}

/**
 * Top-level assistant rows filtered out of rendering (for example, a replay
 * placeholder `[reasoning not retained for this turn]` with empty text) that
 * still recorded provider usage or timing for their turn (#2999).
 */
export function isHiddenMetricsAssistantMessage(message: UiMessage): boolean {
  return (
    message.role === "assistant" &&
    !message.parentToolCallId &&
    !message.nestedParentToolCallId &&
    !isVisibleMessage(message) &&
    hasAssistantTurnMetrics(message)
  );
}

/** A `Task` start call belongs on the delegation card; parent thinking, workspace
 * tools, and lifecycle rows (TaskWait/TaskList/TaskStop) do not (D319). */
function isDelegationStartActivity(item: AssistantActivityItem): boolean {
  return item.kind === "tool" && isTaskMessage(item.message);
}

/**
 * 命令的展示分段由渲染时的显示模式决定，保留任务投影原有活动组。
 */
export function isStandaloneRunActivity(
  item: AssistantActivityItem,
): item is Extract<AssistantActivityItem, { kind: "tool" }> {
  return item.kind === "tool" && getToolAction(item.message.toolName) === "run";
}

/** Delegate rows grouped by the call that produced them. */
function collectSubagentRuns(
  messages: readonly UiMessage[],
): Map<string, SubagentRun> {
  const runs = new Map<string, SubagentRun>();
  for (const message of messages) {
    const parent = message.parentToolCallId;
    // 压缩回执只展示在子代理自己的时间线，不当作主任务下的工具操作。
    if (!parent || message.toolName === "TaskCompaction") continue;
    let run = runs.get(parent);
    if (!run) {
      run = { items: [] };
      runs.set(parent, run);
    }
    if (message.agentName && !run.agentName) run.agentName = message.agentName;
    if (message.role === "tool") {
      run.items.push({ kind: "tool", message });
      continue;
    }
    // A delegate turn can carry reasoning and text at once, and both are worth
    // showing: the text is the only place its narration and report exist.
    const thinking = messageThinking(message);
    if (thinking) run.items.push({ kind: "thinking", message });
    if (messageContentFacts(message).hasContent || message.error) {
      run.items.push({ kind: "answer", message });
    }
  }
  return runs;
}

/**
 * The delegation-chain structure of one transcript (ADR 0279).
 *
 * `callByDelegationId` maps each Task result's `delegationId` to the call that
 * returned it; `childOf` links a resumed call to the call it resumed. Shared
 * by the delegation card grouping and the subagent transcript tab so both read
 * the same chain semantics from one place.
 */
export function delegationChainMaps(messages: readonly UiMessage[]): {
  callByDelegationId: Map<string, string>;
  childOf: Map<string, string>;
} {
  const callByDelegationId = new Map<string, string>();
  const childOf = new Map<string, string>();
  for (const message of messages) {
    if (!isTaskMessage(message)) {
      continue;
    }
    const toolCallId = message.toolCallId;
    if (!toolCallId) continue;
    const args = message.toolArgs;
    const input = args && typeof args === "object" && !Array.isArray(args)
      ? args as { resume?: unknown; delegationId?: unknown }
      : null;
    const resume = input?.resume ?? (message.toolName?.split(".").at(-1) === "TaskResume" ? input?.delegationId : undefined);
    const prior = typeof resume === "string" && resume.trim()
      ? callByDelegationId.get(resume.trim())
      : undefined;
    if (prior) childOf.set(prior, toolCallId);
    const payload = toolResultPayload(message);
    const executionId = delegationExecutionKey(payload);
    if (executionId) callByDelegationId.set(executionId, toolCallId);
    if (payload && typeof payload === "object" && "delegationId" in payload && typeof payload.delegationId === "string") {
      callByDelegationId.set(payload.delegationId, toolCallId);
    }
  }
  return { callByDelegationId, childOf };
}

function appendAssistantTurnMessage(current: AssistantTurnEntry, message: UiMessage, delegate?: SubagentRun, nested?: UiMessage[]) {
  const pushActivity = (item: AssistantActivityItem) => {
    const last = current.parts.at(-1);
    if (last?.kind === "activity" && last.items.length > 0 &&
        isDelegationStartActivity(last.items[0]) === isDelegationStartActivity(item)) {
      last.items.push(item);
    } else {
      current.parts.push({ kind: "activity", items: [item] });
    }
  };
  if (message.role === "tool") {
    pushActivity({
      kind: "tool",
      message,
      ...(delegate ? { delegate } : {}),
      ...(nested ? { nested } : {}),
    });
    return;
  }
  const thinking = messageThinking(message);
  if (thinking) pushActivity({ kind: "thinking", message });
  for (const round of hostedSearchRounds(message.hostedSearch)) {
    pushActivity({ kind: "hostedSearch", message, round });
  }
  const hasContent = messageContentFacts(message).hasContent;
  if (hasContent || !thinking || message.error) {
    current.parts.push({ kind: "message", message });
    if (!current.anchorId && hasContent) current.anchorId = message.id;
  }
}

function finishAssistantTurn(entry: AssistantTurnEntry) {
  for (let index = 0; index < entry.parts.length; index += 1) {
    const part = entry.parts[index];
    const next = entry.parts[index + 1];
    if (part.kind === "activity" && next?.kind === "message" &&
        !part.items.some((item) => item.message.id === next.message.id)) {
      part.endedAt = next.message.createdAt;
    }
  }
}

/** Group only the scoped child messages of a single execution. */
export function buildDelegationReply(callId: string, messages: readonly UiMessage[]): AssistantTurnEntry {
  const entry: AssistantTurnEntry = { kind: "assistant-turn", id: callId, parts: [] };
  for (const message of messages) {
    if ((message.role === "assistant" || message.role === "tool") && isVisibleMessage(message)) {
      appendAssistantTurnMessage(entry, message);
    }
  }
  finishAssistantTurn(entry);
  return entry;
}

/**
 * Group provider-level assistant fragments and tool rows into user-level turns.
 * Providers end an assistant message before each tool call, but that transport
 * boundary is not a separate conversational response.
 *
 * `compactions` (oldest first) each produce a divider row right after the
 * message they cover, mirroring how the runtime splices its checkpoint entry
 * after the same anchor. A mark whose anchor is no longer in the transcript —
 * rewritten, forked away — has nowhere to sit and is dropped.
 */
export function buildTranscriptEntries(
  messages: UiMessage[],
  compactions: readonly TranscriptCompactionMark[] = [],
): {
  entries: TranscriptEntry[];
  visible: UiMessage[];
} {
  const runs = collectSubagentRuns(messages);
  const scripts = scriptActivity(messages);
  const anchored = new Map<string, TranscriptCompactionMark[]>();
  for (const mark of compactions) {
    const marks = anchored.get(mark.throughMessageId);
    if (marks) marks.push(mark);
    else anchored.set(mark.throughMessageId, [mark]);
  }
  // Delegate rows are not transcript rows of their own: they hang off their
  // `Task` call, so they stay out of the turn stream and the minimap.
  const visible: UiMessage[] = [];
  const entries: TranscriptEntry[] = [];
  const taskRoots = new Map<string, UiMessage>();
  for (const message of messages) {
    if (!message.task) continue;
    const previous = taskRoots.get(message.task.id)?.task;
    if (!previous || (previous.status === "running" && message.task.status !== "running")
      || (previous.status === message.task.status && (message.task.revision ?? 0) >= (previous.revision ?? 0))) {
      taskRoots.set(message.task.id, message);
    }
  }
  const taskTurns = new Map<string, AssistantTurnEntry>();
  const taskSources = new Map<string, UiMessage[]>();
  for (const message of messages) {
    const taskId = message.taskId ?? message.task?.id;
    if (!taskId) continue;
    const source = taskSources.get(taskId) ?? [];
    source.push(message);
    taskSources.set(taskId, source);
  }
  let turn: AssistantTurnEntry | undefined;
  let turnModelMessages: UiMessage[] = [];
  let turnHasHiddenModelMessage = false;

  const closeTurn = () => {
    if (turn && turnHasHiddenModelMessage) {
      turn.modelMessages = turn.task ? turn.sourceMessages?.filter(message =>
        message.role === "assistant" && !message.parentToolCallId && !message.nestedParentToolCallId) : turnModelMessages;
    }
    turn = undefined;
    turnModelMessages = [];
    turnHasHiddenModelMessage = false;
  };

  const ensureTurn = (message: UiMessage) => {
    const taskId = message.taskId ?? message.task?.id;
    const root = taskId ? taskRoots.get(taskId) : undefined;
    if (root?.task) {
      const existing = taskTurns.get(root.task.id);
      if (existing) return (turn = existing);
      turn = {
        kind: "assistant-turn",
        id: `task:${root.task.id}`,
        task: root.task,
        sourceMessages: taskSources.get(root.task.id) ?? [],
        parts: [],
      };
      taskTurns.set(root.task.id, turn);
      entries.push(turn);
      return turn;
    }
    if (turn?.task) turn = undefined;
    if (turn) return turn;
    turn = {
      kind: "assistant-turn",
      id: message.id,
      parts: [],
    };
    entries.push(turn);
    return turn;
  };

  const appendMessage = (message: UiMessage) => {
    if (message.role === "user" && message.steering && message.taskId && taskRoots.has(message.taskId)) {
      ensureTurn(message).parts.push({ kind: "message", message });
      return;
    }
    if (message.role === "user" || message.role === "system") {
      closeTurn();
      entries.push({ kind: "message", message });
      if (message.role === "user" && message.task) ensureTurn(message);
      return;
    }

    const current = ensureTurn(message);
    if (message.role === "assistant" && !message.nestedParentToolCallId) {
      turnModelMessages.push(message);
    }
    const delegate = message.role === "tool" && message.toolCallId
      ? runs.get(message.toolCallId) : undefined;
    appendAssistantTurnMessage(current, message, delegate, scripts.children.get(message));
  };

  const appendCompactions = (message: UiMessage) => {
    const marks = anchored.get(message.id);
    if (!marks) return;
    const currentTask = taskTurns.get(message.taskId ?? message.task?.id ?? "");
    if (!currentTask) closeTurn();
    for (const mark of marks) {
      (currentTask?.parts ?? entries).push({ kind: "compaction", mark });
    }
  };

  let previousRootTurnId: string | undefined;
  const requests = new Map<string, AssistantTurnEntry[]>();
  const delivered = new Set<string>();
  for (const message of messages) {
    if (message.parentToolCallId) continue;
    const isVisible = isVisibleMessage(message);
    const isHiddenMetrics = !isVisible && isHiddenMetricsAssistantMessage(message);
    // 隐藏的是消息本身，不是已写入的压缩记录。
    if (scripts.attached.has(message) || (!isVisible && !isHiddenMetrics)) {
      appendCompactions(message);
      continue;
    }

    const rootTurnId = typeof message.turnId === "string" ? message.turnId.trim() : undefined;
    const source = continuationSource(message);
    if (source && delivered.has(message.id)) continue;
    if (source) delivered.add(message.id);
    if (isVisible) visible.push(message);
    let segments = rootTurnId ? requests.get(rootTurnId) : undefined;
    if (rootTurnId) {
      if (source && !segments) {
        const direct = requests.get(source.sourceTurnId);
        const root = requests.get(source.requestId);
        if (!direct || !root || direct === root) {
          segments = direct ?? root ?? [];
          requests.set(source.requestId, segments);
          requests.set(source.sourceTurnId, segments);
        }
      }
      if (previousRootTurnId && rootTurnId !== previousRootTurnId &&
          (!source || !turn || segments?.at(-1) !== turn)) closeTurn();
      segments ??= [];
      requests.set(rootTurnId, segments);
      previousRootTurnId = rootTurnId;
    }
    if (isHiddenMetrics) {
      ensureTurn(message);
      turnModelMessages.push(message);
      turnHasHiddenModelMessage = true;
    } else {
      appendMessage(message);
    }
    if (turn && segments && segments.at(-1) !== turn) segments.push(turn);
    appendCompactions(message);
  }
  closeTurn();

  for (const segments of new Set(requests.values())) {
    attachRequestResults(segments);
    if (segments.length < 2) continue;
    const last = segments.at(-1)!;
    last.earlierSegments = segments.slice(0, -1);
    for (const segment of last.earlierSegments) segment.continues = true;
  }

  for (const entry of entries) {
    if (entry.kind !== "assistant-turn") continue;
    if (entry.task?.status === "completed") {
      // A terminal status alone does not turn narration preceding a tool into
      // a final delivery. Only the last main-agent output can be that answer.
      const last = entry.task.finalMessageId
        ? entry.sourceMessages?.find((message) => message.id === entry.task?.finalMessageId)
        : entry.sourceMessages?.filter((message) =>
          !message.parentToolCallId && (message.role === "assistant" || message.role === "tool"),
        ).at(-1);
      if (last?.role === "assistant" && last.status === "complete" && !last.error && last.content?.trim()) {
        entry.finalMessageId = last.id;
        entry.anchorId = last.id;
      }
    }
    finishAssistantTurn(entry);
    // 首段折叠标题与最终回答使用同一份合计，不改变各段自己的账本。
    if (entry.task && entry.task.status !== "running" && entry.earlierSegments) {
      const first = entry.earlierSegments.find(part => part.task);
      if (first?.sourceMessages?.some(row => row.role === "user" && !row.steering)) {
        first.requestTotalTokens = turnUsageBreakdown(getRequestSummary(entry).usage).totalTokens;
      }
    }
  }

  return { entries, visible };
}

/**
 * Whether two delegate runs render the same rows.
 *
 * `buildTranscriptEntries` rebuilds run objects on every message change, so
 * memoized activity groups cannot compare them by identity; without this a
 * delegate's rows would either never update or re-render on every tick.
 */
export function subagentRunsEqual(
  previous: SubagentRun | undefined,
  next: SubagentRun | undefined,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  if (
    previous.agentName !== next.agentName ||
    previous.items.length !== next.items.length
  ) {
    return false;
  }
  return previous.items.every(
    (item, index) =>
      item.kind === next.items[index].kind &&
      item.message === next.items[index].message,
  );
}

export function reuseReadonlyMap<K, V>(
  previous: ReadonlyMap<K, V> | undefined,
  next: ReadonlyMap<K, V>,
  valuesEqual: (left: V, right: V) => boolean = Object.is,
): ReadonlyMap<K, V> {
  if (!previous || previous.size !== next.size) return next;
  for (const [key, value] of next) {
    if (!previous.has(key) || !valuesEqual(previous.get(key) as V, value)) {
      return next;
    }
  }
  return previous;
}

function reuseActivityItem(
  previous: AssistantActivityItem | undefined,
  next: AssistantActivityItem,
): AssistantActivityItem {
  if (!previous || previous.kind !== next.kind || previous.message !== next.message) {
    return next;
  }
  if (previous.kind === "tool" && next.kind === "tool") {
    if (!sameScriptCalls(previous.nested, next.nested)) return next;
    if (subagentRunsEqual(previous.delegate, next.delegate)) return previous;
    if (!next.delegate || !previous.delegate) return next;
    const items = next.delegate.items.map((item, index) => {
      const prior = previous.delegate?.items[index];
      return prior && prior.kind === item.kind && prior.message === item.message
        ? prior
        : item;
    });
    const delegate =
      previous.delegate.agentName === next.delegate.agentName &&
      previous.delegate.items.length === items.length &&
      items.every((item, index) => item === previous.delegate!.items[index])
        ? previous.delegate
        : { ...next.delegate, items };
    return delegate === previous.delegate ? previous : { ...next, delegate };
  }
  return previous;
}

function reuseTurnPart(
  previous: AssistantTurnPart | undefined,
  next: AssistantTurnPart,
): AssistantTurnPart {
  if (!previous || previous.kind !== next.kind) return next;
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return compactionMarksEqual(previous.mark, next.mark) ? previous : next;
  }
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "activity" && next.kind === "activity") {
    if (previous.endedAt !== next.endedAt) {
      const items = next.items.map((item, index) =>
        reuseActivityItem(previous.items[index], item),
      );
      return { ...next, items };
    }
    const items = next.items.map((item, index) =>
      reuseActivityItem(previous.items[index], item),
    );
    if (
      items.length === previous.items.length &&
      items.every((item, index) => item === previous.items[index])
    ) {
      return previous;
    }
    return { ...next, items };
  }
  return next;
}

function reuseModelMessages(
  previous: readonly UiMessage[] | undefined,
  next: UiMessage[] | undefined,
): UiMessage[] | undefined {
  if (!next) return undefined;
  if (
    previous &&
    previous.length === next.length &&
    previous.every((message, index) => message === next[index])
  ) {
    return previous as UiMessage[];
  }
  return next;
}

function reuseTranscriptEntry(
  previous: TranscriptEntry | undefined,
  next: TranscriptEntry,
): TranscriptEntry {
  if (!previous || previous.kind !== next.kind) return next;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return compactionMarksEqual(previous.mark, next.mark) ? previous : next;
  }
  if (previous.kind === "assistant-turn" && next.kind === "assistant-turn") {
    if (previous.id !== next.id) return next;
    const parts = next.parts.map((part, index) =>
      reuseTurnPart(previous.parts[index], part),
    );
    const modelMessages = reuseModelMessages(
      previous.modelMessages,
      next.modelMessages,
    );
    if (
      previous.anchorId === next.anchorId &&
      previous.task === next.task &&
      previous.continues === next.continues &&
      previous.requestTotalTokens === next.requestTotalTokens &&
      previous.earlierSegments === next.earlierSegments &&
      previous.reports === next.reports &&
      previous.finalMessageId === next.finalMessageId &&
      previous.sourceMessages?.length === next.sourceMessages?.length &&
      (next.sourceMessages ?? []).every((message, index) => message === previous.sourceMessages?.[index]) &&
      previous.modelMessages === modelMessages &&
      parts.length === previous.parts.length &&
      parts.every((part, index) => part === previous.parts[index])
    ) {
      return previous;
    }
    return {
      ...next,
      parts,
      ...(modelMessages ? { modelMessages } : {}),
    };
  }
  return next;
}

/**
 * Keep object identity for unchanged transcript rows so memoized activity
 * groups can bail out when only the live tail token changed.
 */
export function reuseTranscriptEntries(
  previous: readonly TranscriptEntry[] | undefined,
  next: TranscriptEntry[],
): TranscriptEntry[] {
  if (!previous || previous.length === 0) return next;
  const shared = next.map((entry, index) =>
    reuseTranscriptEntry(previous[index], entry),
  );
  if (
    shared.length === previous.length &&
    shared.every((entry, index) => entry === previous[index])
  ) {
    return previous as TranscriptEntry[];
  }
  return shared;
}

export function assistantTurnMessages(
  entry: AssistantTurnEntry,
): UiMessage[] {
  return entry.parts.flatMap((part) =>
    part.kind === "message" ? [part.message] : [],
  );
}

/**
 * Assistant replies the turn issued, reasoning-only steps included.
 *
 * A provider ends a reply before each tool call, so most of a long turn's model
 * calls render as thinking activity items instead of message parts. Usage and
 * timing must count both, and one message that spans reasoning and prose only
 * once.
 */
export function assistantTurnModelMessages(entry: AssistantTurnEntry): UiMessage[] {
  const messages: UiMessage[] = [];
  const seen = new Set<string>();
  const add = (message: UiMessage) => {
    if (message.role !== "assistant" || message.parentToolCallId || message.nestedParentToolCallId) return;
    if (seen.has(message.id)) return;
    seen.add(message.id);
    messages.push(message);
  };
  if (entry.modelMessages) {
    for (const message of entry.modelMessages) add(message);
    return messages;
  }
  for (const part of entry.parts) {
    if (part.kind === "message") {
      add(part.message);
      continue;
    }
    if (part.kind === "compaction") continue;
    for (const item of part.items) {
      if (item.kind !== "tool") add(item.message);
    }
  }
  return messages;
}

/**
 * The rows these entries actually render, in transcript order.
 *
 * The minimap resolves a click by finding the marker's `data-minimap-id` node in
 * the scroller, so it must be built from the mounted entries rather than from
 * every loaded message (D261). Fed the full set while the transcript window
 * withholds older rows, it would draw dashes whose click target does not exist
 * and jump nowhere.
 */
export function transcriptEntryMessages(
  entries: readonly TranscriptEntry[],
): UiMessage[] {
  return entries.flatMap((entry) => {
    if (entry.kind === "message") return [entry.message];
    if (entry.kind === "assistant-turn") return assistantTurnMessages(entry);
    return [];
  });
}

/** 条目最外层行的阅读锚点；过程抽屉折叠时这一行也始终挂载。 */
export function transcriptEntryReadingId(entry: TranscriptEntry): string | undefined {
  if (entry.kind === "compaction") return undefined;
  if (entry.kind === "message") return entry.message.id;
  if (entry.anchorId) return entry.anchorId;
  for (const part of entry.parts) {
    if (part.kind === "message") return part.message.id;
    if (part.kind === "activity" && part.items[0]) return part.items[0].message.id;
  }
  return undefined;
}

export function assistantTurnTools(entry: AssistantTurnEntry): UiMessage[] {
  return entry.parts.flatMap((part) =>
    part.kind === "activity"
      ? part.items.flatMap((item) =>
          item.kind === "tool" ? [item.message, ...(item.nested ?? [])] : [],
        )
      : [],
  );
}

export function assistantTurnResponseDuration(
  entry: AssistantTurnEntry,
): number | undefined {
  if (entry.task) {
    if (entry.task.runTiming) return runElapsedMs(entry.task.runTiming);
    const start = Date.parse(entry.task.startedAt ?? "");
    const end = Date.parse(entry.task.endedAt ?? "");
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
  }
  return getAssistantTurnSummary(entry).responseDurationMs;
}

export function assistantTurnResponseOutputTokens(
  entry: AssistantTurnEntry,
): number | undefined {
  return getAssistantTurnSummary(entry).responseOutputTokens;
}

export function assistantTurnResponseOutputIsEstimated(
  entry: AssistantTurnEntry,
): boolean {
  return getAssistantTurnSummary(entry).responseOutputEstimated;
}

export { getAssistantTurnContent as assistantTurnContent } from "./transcript-summary";

export function assistantTurnUsage(
  entry: AssistantTurnEntry,
): MessageUsage | undefined {
  if (entry.task) return entry.task.usage;
  return summarizeMessageUsage(assistantTurnModelMessages(entry));
}
