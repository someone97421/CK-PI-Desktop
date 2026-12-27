import type {
  AgentEventEnvelope,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import { toolResultText } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { createNavigationIntentController } from "../../lib/navigation-intent";
import { trackAskSnapshot } from "../../lib/pending-asks";
import {
  dedupeSessionMessages,
  durableCoversLiveSessionMessages,
  isTaskMessage,
  mergeLiveSessionMessages,
  mergePendingSessionMessages,
  projectMessageEnd,
  projectMessageUpdate,
  projectVoiceTranscript,
  removeLiveSessionMessage,
  settleTranscriptAfterError,
  upsertLiveSessionMessage,
} from "../../lib/session-transcript";
import { getSessionToolMessagePositions } from "../../lib/session-transcript-updates";
import { sessionReadLooksEmpty } from "../../lib/session-transcript-read";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { isAutomationSession } from "../../lib/session-origin";
import { sessionIsArchived, type SessionMeta } from "../../lib/sidebar-preferences";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import { formatToolValue } from "../../lib/tool-display";
import { recordPaneTranscript } from "../../lib/session-panes";
import { clearTranscriptReadingPosition } from "../../lib/transcript-reading-position";
import { createSessionPreviews } from "./session-previews";
import { withTranscriptTurnId } from "../../lib/transcript-turn-id";
import type { AppState, SessionHistoryWindow } from "../app-state";
import type { StoreAccess } from "../slices/types";
import { estimateTranscriptBytes } from "./transcript-size";

export const SESSION_TRANSCRIPT_CACHE_LIMIT = 20;
const IDLE_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_RETRY_MS = 30_000;
const TASK_PROOF_MAX_PER_ROW = 8 * 1024;
const TASK_PROOF_PAGE_CHAR_BUDGET = 1024 * 1024;
export const SESSION_TRANSCRIPT_PAGE_SIZE = 100;
export const SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;

function localHistory(session: SessionSummary) {
  return session.createdAt && !session.remoteWorkspace && !isRemoteSession(session) &&
    session.source !== "pi-native" && !session.id.startsWith("native-pi:");
}

function unsettled(row: UiMessage) {
  return row.status === "streaming" || row.toolStatus === "running";
}

export type SubmittedComposerDraft = {
  messageCountBeforeSend: number;
  draft: ComposerDraftSnapshot;
  abortResolution?: Promise<boolean>;
  resolveAbort?: (restored: boolean) => void;
};

export type SessionConfiguration = Pick<
  SessionSummary,
  "mode"
> &
  Partial<Pick<SessionSummary, "providerId" | "modelId" | "thinkingLevel" | "permissionMode" | "fastMode">>;

export type SessionSelection = { id: string; intent: number };

export type SessionRuntime = {
  readonly pendingNewSessionRequests: Map<string, Promise<string | null>>;
  readonly sessionTranscriptCache: Map<string, UiMessage[]>;
  readonly liveSessionTranscripts: Set<string>;
  readonly sessionHistoryCache: Map<string, SessionHistoryWindow>;
  readonly submittedComposerDrafts: Map<string, SubmittedComposerDraft>;
  readonly pendingSessionConfigurations: Map<string, SessionConfiguration>;
  readonly sessionConfigurationFlushes: Map<string, Promise<void>>;
  readonly sessionPreviews: ReturnType<typeof createSessionPreviews>;
  beginNavigationIntent: () => number;
  navigationIntentIsCurrent: (intent: number) => boolean;
  newSessionScopeKey: (projectPath?: string | null) => string;
  latestSessionInScope: (
    sessions: SessionSummary[],
    projectPath: string | null,
    sessionMeta: Record<string, SessionMeta>,
  ) => SessionSummary | undefined;
  liveMessageCountForSession: (
    id: string,
    state: Pick<AppState, "activeSessionId" | "messages" | "retainedTranscripts">,
  ) => number;
  cacheSessionTranscript: (
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ) => void;
  syncTranscriptProjection: (state: AppState, previous: AppState) => void;
  loadSessionDetail: (
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
    },
  ) => ReturnType<typeof api.getSession>;
  loadFullSessionMessages: (id: string, cache?: boolean) => Promise<UiMessage[] | null>;
  recordUserActivity: (sessionId: string, createdAt?: string) => void;
  insertOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  retractOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  cacheBackgroundTranscriptEvent: (envelope: AgentEventEnvelope) => void;
  projectSideChatEvent: (envelope: AgentEventEnvelope) => void;
  mergeSessionConfiguration: (
    current: SessionConfiguration | undefined,
    next: SessionConfiguration,
  ) => SessionConfiguration;
  queueWorkspaceAlignment: <T>(task: () => Promise<T>) => Promise<T>;
  beginSessionSelection: (id: string, intent: number) => SessionSelection;
  isCurrentSessionSelection: (selection: SessionSelection) => boolean;
  isSessionSelectionPending: (sessionId: string) => boolean;
  clearSessionSelection: (selection: SessionSelection) => void;
  isSessionSelectionForIntent: (intent: number) => boolean;
  recordToolStart: (
    toolCallId: string,
    value: {
      toolName: string;
      args: unknown;
      createdAt: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
    },
  ) => void;
  getToolStart: (toolCallId: string) => {
    toolName: string;
    args: unknown;
    createdAt: string;
    parentToolCallId?: string;
    nestedParentToolCallId?: string;
    agentName?: string;
  } | undefined;
  removeToolStart: (toolCallId: string) => void;
  nextPlanSyncGeneration: (sessionId: string) => number;
  planSyncGeneration: (sessionId: string) => number;
};

type ToolStart = NonNullable<ReturnType<SessionRuntime["getToolStart"]>>;

export function createSessionRuntime({ get, set }: StoreAccess): SessionRuntime {
  const navigationIntents = createNavigationIntentController();
  let pendingSessionSelection: SessionSelection | null = null;
  let sessionWorkspaceQueue: Promise<unknown> = Promise.resolve();

  const pendingNewSessionRequests = new Map<string, Promise<string | null>>();
  const sessionTranscriptCache = new Map<string, UiMessage[]>();
  const liveSessionTranscripts = new Set<string>();
  const sessionHistoryCache = new Map<string, SessionHistoryWindow>();
  const submittedComposerDrafts = new Map<string, SubmittedComposerDraft>();
  const pendingSessionConfigurations = new Map<string, SessionConfiguration>();
  const sessionConfigurationFlushes = new Map<string, Promise<void>>();
  const sessionDetailLoads = new Map<string, ReturnType<typeof api.getSession>>();
  const toolStartsByCallId = new Map<string, ToolStart>();
  const planSyncGenerations = new Map<string, number>();
  function forgetBackgroundReading(sessionId: string): void {
    clearTranscriptReadingPosition(sessionId);
    if (!get().transcriptViews?.[sessionId]) return;
    set((state) => {
      const { [sessionId]: _released, ...transcriptViews } = state.transcriptViews ?? {};
      return {
        transcriptViews,
        ...(state.subagentPanel?.sessionId === sessionId && state.subagentPanel.searchRequestId
          ? { subagentPanel: null }
          : {}),
      };
    });
  }
  const sessionPreviews = createSessionPreviews((id) => {
    const state = get();
    return state.activeSessionId !== id && pendingSessionSelection?.id !== id &&
      !state.retainedTranscripts[id] && !state.runningSessions[id] &&
      !liveSessionTranscripts.has(id) && !sessionTranscriptCache.has(id) &&
      !sessionDetailLoads.has(id) && !submittedComposerDrafts.has(id);
  }, SESSION_TRANSCRIPT_CONTENT_LIMIT);

  const fullReads = new Map<string, number>();
  const retryAfter = new WeakMap<UiMessage[], number>();
  let verifying = false;

  function owned(id: string, state: AppState) {
    return id === state.activeSessionId || id === state.selectingSessionId ||
      id === pendingSessionSelection?.id || !!state.retainedTranscripts?.[id] ||
      !!state.runningSessions?.[id] || submittedComposerDrafts.has(id) ||
      !!state.pendingAsks?.[id]?.length || !!state.pendingPermissions?.[id]?.length ||
      sessionDetailLoads.has(id) || fullReads.has(id);
  }

  function evict(id: string) {
    sessionTranscriptCache.delete(id);
    sessionHistoryCache.delete(id);
    liveSessionTranscripts.delete(id);
  }

  // Live snapshots also consume the budget, but may be the only copy while
  // a completed turn waits for its outbox. Reclaim reloadable history first.
  function trimReloadable() {
    const state = get();
    const disposable: string[] = [];
    let bytes = 0;
    for (const [id, rows] of sessionTranscriptCache) {
      if (owned(id, state)) continue;
      const size = estimateTranscriptBytes(rows);
      if (!liveSessionTranscripts.has(id)) {
        if (size > IDLE_TRANSCRIPT_BYTES) {
          evict(id);
          continue;
        }
        disposable.push(id);
      }
      bytes += size;
    }
    const overBudget = () =>
      sessionTranscriptCache.size > SESSION_TRANSCRIPT_CACHE_LIMIT || bytes > IDLE_TRANSCRIPT_BYTES;
    for (const id of disposable) {
      if (!overBudget()) break;
      bytes -= estimateTranscriptBytes(sessionTranscriptCache.get(id)!);
      evict(id);
    }
    return overBudget();
  }

  function idleLocalSession(id: string) {
    const state = get();
    if (!liveSessionTranscripts.has(id) || owned(id, state)) return;
    const session = state.sessions?.find(row => row.id === id);
    return session && localHistory(session) ? session : undefined;
  }

  // The Host caps a single page at 1,000 rows. Never infer durability from
  // just the tail, or combine pages from potentially different revisions.
  async function verifyLiveSnapshots() {
    verifying = true;
    try {
      for (const [id, rows] of sessionTranscriptCache) {
        const owner = idleLocalSession(id);
        if (!owner || rows.length > 1_000 || (retryAfter.get(rows) ?? 0) > Date.now() ||
            rows.some(unsettled)) continue;
        const messageLimit = Math.max(rows.length, SESSION_TRANSCRIPT_PAGE_SIZE);
        // Keep ID-only checks cheap. For Task, give the bounded same-page read
        // room for a final payload, but retain it if that payload is clipped.
        const contentLimit = rows.some(isTaskMessage)
          ? Math.min(TASK_PROOF_MAX_PER_ROW, Math.floor(TASK_PROOF_PAGE_CHAR_BUDGET / messageLimit))
          : 1;
        const detail = await api.getSession(id, { messageLimit, contentLimit }).catch(() => null);
        if (!trimReloadable()) return;
        if (sessionTranscriptCache.get(id) !== rows || idleLocalSession(id)?.createdAt !== owner.createdAt) continue;
        const durable = detail?.session;
        if (durable?.id !== id || !localHistory(durable) || durable.createdAt !== owner.createdAt ||
            !Array.isArray(durable.messages) || durable.messages.some(unsettled) ||
            !durableCoversLiveSessionMessages(durable.messages, rows)) {
          retryAfter.set(rows, Date.now() + SNAPSHOT_RETRY_MS);
          continue;
        }
        evict(id);
        if (!trimReloadable()) return;
      }
    } finally {
      verifying = false;
    }
  }

  function trimIdleTranscripts() {
    if (trimReloadable() && !verifying) void verifyLiveSnapshots();
  }

  function cacheSessionTranscript(
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ): void {
    sessionPreviews.forget(id);
    const normalized = dedupeSessionMessages(messages);
    const replacing = sessionTranscriptCache.delete(id);
    sessionTranscriptCache.set(id, normalized);
    if (window) sessionHistoryCache.set(id, window);
    // A streamed replacement of an owned snapshot adds no idle cache pressure.
    if (!replacing || !owned(id, get())) trimIdleTranscripts();
  }

  function loadSessionDetail(
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
    },
  ) {
    const active = sessionDetailLoads.get(id);
    if (active && options?.messageBefore === undefined) return active;
    const previous = sessionTranscriptCache.get(id);
    const askSnapshot = options?.messageBefore === undefined && globalThis.document?.documentElement.dataset.webRemote === "true"
      ? trackAskSnapshot(id) : undefined;
    const stopTrackingAsks = askSnapshot && api.onAgentEvent(askSnapshot.observe);
    const request = api.getSession(id, { ...options, includePending: options?.messageBefore === undefined }).then((detail) => {
      if (detail.session && options?.messageBefore === undefined) {
        if (detail.pendingMessages?.length && !sessionReadLooksEmpty(detail.session)) {
          detail.session.messages = mergePendingSessionMessages(
            detail.session.messages ?? [], detail.pendingMessages, detail.session.hasMoreBefore === true,
          );
        }
        if (askSnapshot && detail.pendingAsks) {
          const asks = detail.pendingAsks;
          set((state) => askSnapshot.reconcile(asks, state.pendingAsks, state.askDrafts));
        }
        const state = get();
        const liveMessages =
          sessionTranscriptCache.get(id) ?? state.retainedTranscripts[id];
        const messages =
          (liveSessionTranscripts.has(id) || state.runningSessions[id]) &&
          liveMessages
            ? mergeLiveSessionMessages(detail.session.messages ?? [], liveMessages)
            : detail.session.messages ?? [];
        // Never replace useful history with a suspiciously empty page (#795).
        if (messages.length > 0 || !sessionReadLooksEmpty(detail.session)) {
          if (sessionTranscriptCache.get(id) !== previous &&
            !liveSessionTranscripts.has(id) && !state.runningSessions[id]) return detail;
          cacheSessionTranscript(id, messages, {
            messageStart: detail.session.messageStart ?? 0,
            hasMoreBefore: detail.session.hasMoreBefore === true,
            contentLimited: options?.contentLimit !== undefined,
          });
        }
      }
      return detail;
    });
    if (options?.messageBefore === undefined) sessionDetailLoads.set(id, request);
    const clear = () => {
      stopTrackingAsks?.();
      if (
        options?.messageBefore === undefined &&
        sessionDetailLoads.get(id) === request
      ) {
        sessionDetailLoads.delete(id);
        trimIdleTranscripts();
      }
    };
    void request.then(clear, clear);
    return request;
  }

  /** Every canonical writer (streaming, edits, retries) shares this cache boundary. */
  function syncTranscriptProjection(state: AppState, previous: AppState) {
    if (state.activeSessionId !== previous.activeSessionId ||
        state.retainedSessionIds !== previous.retainedSessionIds ||
        state.selectingSessionId !== previous.selectingSessionId ||
        state.pendingAsks !== previous.pendingAsks ||
        state.pendingPermissions !== previous.pendingPermissions ||
        state.runningSessions !== previous.runningSessions) {
      trimIdleTranscripts();
    }
    if (state.messages === previous.messages && state.activeSessionId === previous.activeSessionId) return;
    const id = state.activeSessionId;
    if (!id) return;
    if (state.runningSessions[id] || previous.runningSessions[id]) liveSessionTranscripts.add(id);
    cacheSessionTranscript(id, state.messages, state.sessionHistory[id]);
    if (state.retainedTranscripts[id] === state.messages) return;
    set((current) => current.activeSessionId === id
      ? recordPaneTranscript(current, id, current.messages) : {});
  }

  async function loadFullSessionMessages(id: string, cache = true): Promise<UiMessage[] | null> {
    // Pin the stale-read guard's cache identity across overlapping reads.
    const previous = sessionTranscriptCache.get(id);
    fullReads.set(id, (fullReads.get(id) ?? 0) + 1);
    try {
      const detail = await api.getSession(id);
      if (!detail.session) return null;
      const messages = detail.session.messages ?? [];
      if (cache && sessionTranscriptCache.get(id) === previous) cacheSessionTranscript(id, messages, {
        messageStart: 0,
        hasMoreBefore: false,
      });
      return messages;
    } finally {
      const count = fullReads.get(id)! - 1;
      if (count) fullReads.set(id, count);
      else {
        fullReads.delete(id);
        trimIdleTranscripts();
      }
    }
  }

  function recordUserActivity(sessionId: string, createdAt = new Date().toISOString()): void {
    const sentAt = Date.parse(createdAt);
    if (!Number.isFinite(sentAt)) return;
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === sessionId && sentAt > (Date.parse(session.lastUserMessageAt ?? "") || 0)
          ? { ...session, lastUserMessageAt: createdAt }
          : session,
      ),
    }));
  }

  function insertOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    recordUserActivity(sessionId, message.createdAt);
    const state = get();
    if (state.sideChatTranscripts[sessionId]) {
      set((current) => ({
        sideChatTranscripts: {
          ...current.sideChatTranscripts,
          [sessionId]: upsertLiveSessionMessage(current.sideChatTranscripts[sessionId] ?? [], message),
        },
      }));
    }
    if (state.activeSessionId === sessionId) {
      set((current) => ({
        messages: upsertLiveSessionMessage(current.messages, message),
      }));
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached) {
      sessionTranscriptCache.set(
        sessionId,
        upsertLiveSessionMessage(cached, message),
      );
    }
  }

  function retractOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    const state = get();
    if (state.sideChatTranscripts[sessionId]?.includes(message)) {
      set((current) => ({
        sideChatTranscripts: {
          ...current.sideChatTranscripts,
          [sessionId]: removeLiveSessionMessage(current.sideChatTranscripts[sessionId] ?? [], message.id),
        },
      }));
    }
    if (state.activeSessionId === sessionId) {
      set((current) =>
        current.messages.includes(message)
          ? { messages: removeLiveSessionMessage(current.messages, message.id) }
          : current,
      );
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached?.includes(message)) {
      sessionTranscriptCache.set(
        sessionId,
        removeLiveSessionMessage(cached, message.id),
      );
    }
  }

  function projectTranscriptEvent(current: UiMessage[], envelope: AgentEventEnvelope): UiMessage[] {
    const { event } = withTranscriptTurnId(envelope);
    let next = current;
    switch (event.type) {
      case "voice_transcript":
        next = projectVoiceTranscript(current, event);
        break;
      case "message_start":
        next = upsertLiveSessionMessage(current, event.message);
        break;
      case "message_update": {
        next = projectMessageUpdate(current, event);
        break;
      }
      case "message_end": {
        next = projectMessageEnd(current, event);
        break;
      }
      case "tool_start":
        next = upsertLiveSessionMessage(current, {
          id: event.toolCallId,
          ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
          role: "tool",
          ...(envelope.turnId ? { taskId: envelope.turnId } : {}),
          content: "",
          createdAt: new Date(envelope.ts).toISOString(),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolArgs: event.args,
          toolStatus: "running",
          status: "streaming",
          ...(envelope.parentToolCallId
            ? { parentToolCallId: envelope.parentToolCallId }
            : {}),
          ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
          ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        });
        break;
      case "tool_update": {
        if (event.partialResult === undefined) return current;
        const index = getSessionToolMessagePositions(current, event.toolCallId)
          .find((position) => current[position].toolStatus === "running");
        if (index === undefined) return current;
        const existing = current[index];
        next = upsertLiveSessionMessage(current, {
          ...existing,
          content:
            typeof event.partialResult === "string"
              ? event.partialResult
              : formatToolValue(event.partialResult),
          toolResult: event.partialResult,
        });
        break;
      }
      case "tool_end": {
        const toolStart = toolStartsByCallId.get(event.toolCallId);
        const completedAt = new Date(envelope.ts).toISOString();
        const completed: UiMessage = {
          id: event.toolCallId,
          ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
          role: "tool",
          ...(envelope.turnId ? { taskId: envelope.turnId } : {}),
          content: toolResultText(event.result, 2),
          createdAt: toolStart?.createdAt ?? completedAt,
          toolCallId: event.toolCallId,
          ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
          ...(toolStart ? { toolArgs: toolStart.args } : {}),
          toolCompletedAt: completedAt,
          toolDurationMs: toolStart
            ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
            : 0,
          toolStatus: event.isError ? "error" : "success",
          toolResult: event.result,
          ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
          status: "complete",
          isError: event.isError,
        };
        const existing = current.find(
          (message) => message.toolCallId === event.toolCallId,
        );
        next = existing
          ? upsertLiveSessionMessage(current, {
              ...existing,
              ...completed,
              id: existing.id,
              toolName: existing.toolName ?? completed.toolName,
              toolArgs: existing.toolArgs ?? completed.toolArgs,
              createdAt: existing.createdAt || completed.createdAt,
            })
          : upsertLiveSessionMessage(current, completed);
        break;
      }
      case "error":
        return settleTranscriptAfterError(current, event.error.code === "TURN_ABORTED");
      default:
        return current;
    }

    return next;
  }

  function projectSideChatEvent(envelope: AgentEventEnvelope): void {
    const state = get();
    if (!state.sideChats[envelope.sessionId]) return;
    const current = state.sideChatTranscripts[envelope.sessionId] ?? [];
    const next = projectTranscriptEvent(current, envelope);
    if (next === current) return;
    set((state) => ({
      sideChatTranscripts: { ...state.sideChatTranscripts, [envelope.sessionId]: next },
    }));
  }

  function cacheBackgroundTranscriptEvent(envelope: AgentEventEnvelope): void {
    const { sessionId } = envelope;
    sessionPreviews.forget(sessionId);
    const state = get();
    const current =
      sessionTranscriptCache.get(sessionId) ?? state.retainedTranscripts[sessionId];
    const transcriptEvent = [
      "message_start",
      "message_update",
      "message_end",
      "tool_start",
      "tool_update",
      "tool_end",
    ].includes(envelope.event.type);
    if (!current) {
      if (transcriptEvent) forgetBackgroundReading(sessionId);
      return;
    }

    const next = projectTranscriptEvent(current, envelope);
    if (next === current) return;
    forgetBackgroundReading(sessionId);
    liveSessionTranscripts.add(sessionId);
    cacheSessionTranscript(
      sessionId,
      next,
      sessionHistoryCache.get(sessionId) ?? state.sessionHistory[sessionId],
    );
    const notice = envelope.event.type === "message_end" && envelope.event.message.role === "system" && !envelope.event.message.modelSystem;
    if ((notice || envelope.event.type === "error") && state.retainedTranscripts[sessionId]) {
      set((current) => recordPaneTranscript(current, sessionId, next));
    }
  }

  function queueWorkspaceAlignment<T>(task: () => Promise<T>): Promise<T> {
    const next = sessionWorkspaceQueue.then(task, task);
    sessionWorkspaceQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function recordToolStart(toolCallId: string, value: ToolStart): void {
    if (toolStartsByCallId.size >= 512) {
      const oldest = toolStartsByCallId.keys().next().value;
      if (oldest !== undefined) toolStartsByCallId.delete(oldest);
    }
    toolStartsByCallId.set(toolCallId, value);
  }

  return {
    pendingNewSessionRequests,
    sessionTranscriptCache,
    liveSessionTranscripts,
    sessionHistoryCache,
    syncTranscriptProjection,
    submittedComposerDrafts,
    pendingSessionConfigurations,
    sessionConfigurationFlushes,
    sessionPreviews,
    beginNavigationIntent: () => navigationIntents.begin(),
    navigationIntentIsCurrent: (intent) => navigationIntents.isCurrent(intent),
    newSessionScopeKey: (projectPath) =>
      normalizeProjectPath(projectPath) ?? "<temporary>",
    latestSessionInScope: (sessions, projectPath, sessionMeta) =>
      sessions
        .filter(
          (session) =>
            !isAutomationSession(session) &&
            sessionMatchesProject(session, projectPath),
        )
        .sort((a, b) => {
          const aUpdated = Date.parse(a.updatedAt);
          const bUpdated = Date.parse(b.updatedAt);
          const aTime = Number.isFinite(aUpdated) ? aUpdated : 0;
          const bTime = Number.isFinite(bUpdated) ? bUpdated : 0;
          return bTime - aTime || b.id.localeCompare(a.id);
        })
        .find((session) => !sessionIsArchived(session.id, sessionMeta)),
    liveMessageCountForSession: (id, state) =>
      state.activeSessionId === id
        ? state.messages.length
        : sessionTranscriptCache.get(id)?.length ??
          state.retainedTranscripts[id]?.length ??
          0,
    cacheSessionTranscript,
    loadSessionDetail,
    loadFullSessionMessages,
    recordUserActivity,
    insertOptimisticUserMessage,
    retractOptimisticUserMessage,
    cacheBackgroundTranscriptEvent,
    projectSideChatEvent,
    mergeSessionConfiguration: (current, next) => {
      if (!current) return next;
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(next)) {
        if (value !== undefined) merged[key] = value;
      }
      return merged as SessionConfiguration;
    },
    queueWorkspaceAlignment,
    beginSessionSelection: (id, intent) => {
      // Promote just before selection so the first paint has the preview's
      // own offsets. The normal 100-row read still revalidates this snapshot.
      const preview = sessionPreviews.take(id);
      if (preview && navigationIntents.isCurrent(intent)) {
        cacheSessionTranscript(id, preview.messages, preview.window);
      }
      const selection = { id, intent };
      pendingSessionSelection = selection;
      return selection;
    },
    isCurrentSessionSelection: (selection) =>
      pendingSessionSelection === selection,
    isSessionSelectionPending: (sessionId) =>
      pendingSessionSelection?.id === sessionId,
    clearSessionSelection: (selection) => {
      if (pendingSessionSelection === selection) {
        pendingSessionSelection = null;
        trimIdleTranscripts();
      }
    },
    isSessionSelectionForIntent: (intent) =>
      pendingSessionSelection?.intent === intent,
    recordToolStart,
    getToolStart: (toolCallId) => toolStartsByCallId.get(toolCallId),
    removeToolStart: (toolCallId) => toolStartsByCallId.delete(toolCallId),
    nextPlanSyncGeneration: (sessionId) => {
      const next = (planSyncGenerations.get(sessionId) ?? 0) + 1;
      planSyncGenerations.set(sessionId, next);
      return next;
    },
    planSyncGeneration: (sessionId) => planSyncGenerations.get(sessionId) ?? 0,
  };
}
