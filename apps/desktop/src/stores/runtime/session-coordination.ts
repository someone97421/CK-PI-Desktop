import type {
  ContextCompactionRecord,
  SessionDetail,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import {
  contextCompactionMark,
  appDefaultThinkingLevel,
  initialThinkingLevelForBinding,
  initialThinkingLevelForUnmatchedModel,
  normalizeBaseMode,
} from "@pi-desktop/shared";
import { useExpertsStore } from "../../features/experts/experts-store";
import { api } from "../../lib/api";
import { sameComposerModelId } from "../../lib/composer-models";
import { scheduleHomeDraftAdopt } from "../../lib/composer-draft-cache";
import { activeComposerDraftKey } from "../../lib/temporary-drafts";
import {
  commitForkedSessionState,
  forkedSessionMessages,
  FORKED_SESSION_WINDOW,
} from "../../lib/session-fork";
import { EMPTY_SESSION_WINDOW } from "../../lib/session-create";
import { inheritedSessionModelBinding } from "../../lib/session-model";
import {
  clearSessionPanes,
  retainSessionPane,
} from "../../lib/session-panes";
import {
  sessionIsArchived,
  sessionIsPinned,
} from "../../lib/sidebar-preferences";
import type { AppState, DraftSessionConfiguration } from "../app-state";
import type { SessionRuntime } from "./session-runtime";
import type { StoreAccess } from "../slices/types";
import { switchWorkPanelSession } from "../slices/work-panel-slice";
import { decorateSessions } from "../helpers/store-helpers";

export function isPlanConfigurationBlockedError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && error.includes("PLAN_CONFIGURATION_BLOCKED");
  }
  const candidate = error as {
    code?: unknown;
    errorCode?: unknown;
    data?: { errorCode?: unknown };
    message?: unknown;
  };
  return (
    candidate.errorCode === "PLAN_CONFIGURATION_BLOCKED" ||
    candidate.code === "PLAN_CONFIGURATION_BLOCKED" ||
    candidate.data?.errorCode === "PLAN_CONFIGURATION_BLOCKED" ||
    (typeof candidate.message === "string" &&
      candidate.message.includes("PLAN_CONFIGURATION_BLOCKED"))
  );
}

export type PersistSessionOptions = {
  intent?: number;
  projectPath?: string | null;
  draftConfiguration?: DraftSessionConfiguration | null;
  temporaryWorkspacePath?: string | null;
  /** 显式选择后，在独立 git worktree 中创建会话。 */
  isolated?: boolean;
};

export type SessionCoordination = {
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  rememberSessionCompactions: (
    sessionId: string,
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
        }
      | null
      | undefined,
  ) => void;
  commitForkedSession: (
    session: SessionDetail,
    options: { activate: boolean; clearError?: boolean },
  ) => void;
  persistSessionAndSelect: (
    options?: PersistSessionOptions,
  ) => Promise<string | null>;
  materializeDraftSession: (intent?: number) => Promise<string | null>;
};

export type SessionCoordinationDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  untitledTaskTitle: () => string;
};

export function createSessionCoordination({
  get,
  set,
  runtime,
  withoutRecordKey,
  untitledTaskTitle,
}: SessionCoordinationDependencies): SessionCoordination {
  function flushPendingSessionConfiguration(sessionId: string): Promise<void> {
    const active = runtime.sessionConfigurationFlushes.get(sessionId);
    if (active) return active;
    if (get().runningSessions[sessionId]) return Promise.resolve();

    const flush = (async () => {
      let failed = false;
      while (!get().runningSessions[sessionId]) {
        const config = runtime.pendingSessionConfigurations.get(sessionId);
        if (!config) break;
        try {
          const result = await api.configureSession(sessionId, config);
          if (runtime.pendingSessionConfigurations.get(sessionId) === config) {
            runtime.pendingSessionConfigurations.delete(sessionId);
          }
          set((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === sessionId
                ? {
                    ...result.session,
                    pinned: sessionIsPinned(sessionId, state.sessionMeta),
                    archived: sessionIsArchived(sessionId, state.sessionMeta),
                  }
                : session,
            ),
            planningStates: {
              ...state.planningStates,
              [sessionId]:
                result.session.mode === "plan" ? "planning" : "inactive",
            },
          }));
        } catch (error) {
          if (isPlanConfigurationBlockedError(error)) {
            failed = true;
            break;
          }
          get().showToast(
            error instanceof Error ? error.message : String(error),
            { variant: "error" },
          );
          void get().refreshSessions();
          if (runtime.pendingSessionConfigurations.get(sessionId) !== config) {
            continue;
          }
          failed = true;
          break;
        }
      }
      return failed;
    })();
    const settled = flush.then(() => undefined);
    runtime.sessionConfigurationFlushes.set(sessionId, settled);
    void flush.then((failed) => {
      if (runtime.sessionConfigurationFlushes.get(sessionId) === settled) {
        runtime.sessionConfigurationFlushes.delete(sessionId);
      }
      if (
        !failed &&
        runtime.pendingSessionConfigurations.has(sessionId) &&
        !get().runningSessions[sessionId]
      ) {
        void flushPendingSessionConfiguration(sessionId);
      }
    });
    return settled;
  }

  function rememberSessionCompactions(
    sessionId: string,
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
        }
      | null
      | undefined,
  ): void {
    const records =
      session?.compactions ??
      (session?.compaction ? [session.compaction] : []);
    const marks = records.map((record) => ({ ...contextCompactionMark(record), summary: record.summary }));
    set((state) => ({
      sessionCompactions:
        marks.length > 0
          ? {
              ...state.sessionCompactions,
              [sessionId]: marks.map((mark) => {
                const existing = state.sessionCompactions[sessionId]
                  ?.find((candidate) => candidate.id === mark.id);
                // Durable records omit the live post-compaction estimate.
                return {
                  ...mark,
                  contextTokens: existing?.contextTokens,
                  contextUsageMessageId: existing?.contextUsageMessageId,
                };
              }),
            }
          : withoutRecordKey(state.sessionCompactions, sessionId),
    }));
  }

  function commitForkedSession(
    session: SessionDetail,
    options: { activate: boolean; clearError?: boolean },
  ): void {
    const { messages: _forkedMessages, ...summary } = session;
    const messages = forkedSessionMessages(session);
    const historyWindow = Number.isSafeInteger(session.messageStart)
      ? {
          messageStart: session.messageStart!,
          hasMoreBefore: session.hasMoreBefore === true,
          contentLimited: true,
        }
      : { ...FORKED_SESSION_WINDOW };
    runtime.cacheSessionTranscript(summary.id, messages, historyWindow);
    set((current) => {
      const commit = commitForkedSessionState(current, summary, {
        activate: options.activate,
      });
      const shared: Partial<AppState> = {
        sessions: decorateSessions(commit.sessions, current.sessionMeta, current.sessions),
        sessionHistory: {
          ...current.sessionHistory,
          [summary.id]: historyWindow,
        },
        planningStates: {
          ...current.planningStates,
          [summary.id]: summary.mode === "plan" ? "planning" : "inactive",
        },
        ...(options.clearError ? { error: null, errorCode: null } : {}),
      };
      if (!commit.activated) return shared;
      return {
        ...switchWorkPanelSession(current, summary.id, summary),
        ...shared,
        ...retainSessionPane(current, summary.id, messages),
        activeSessionId: summary.id,
        selectingSessionId: undefined,
        messages,
        page: "chat" as const,
        isRunning: false,
        navStack: commit.navStack as AppState["navStack"],
        navIndex: commit.navIndex,
      };
    });
    rememberSessionCompactions(summary.id, session);
    if (options.activate) {
      useExpertsStore.getState().leaveDraft();
      void useExpertsStore.getState().refreshSessionExpert(summary.id, summary.expert);
    }
    void get().restorePendingPlan(summary.id);
  }

  function revealEmptyCreatingSession(intent: number): void {
    if (!runtime.navigationIntentIsCurrent(intent)) return;
    set((state) => {
      if (
        !state.activeSessionId &&
        state.page === "chat" &&
        state.messages.length === 0 &&
        state.retainedSessionIds.length === 0
      ) {
        return {};
      }
      return {
        ...switchWorkPanelSession(state, undefined),
        ...clearSessionPanes(),
        activeSessionId: undefined,
        selectingSessionId: undefined,
        messages: [],
        page: "chat" as const,
        isRunning: false,
      };
    });
  }

  function commitCreatedEmptySession(
    summary: SessionSummary,
    options: { activate: boolean },
  ): void {
    const messages: UiMessage[] = [];
    runtime.cacheSessionTranscript(summary.id, messages, EMPTY_SESSION_WINDOW);
    if (options.activate) {
      const current = get();
      scheduleHomeDraftAdopt(summary.id, activeComposerDraftKey(current));
    }
    set((current) => {
      const commit = commitForkedSessionState(current, summary, {
        activate: options.activate,
      });
      const shared: Partial<AppState> = {
        temporaryDrafts: Object.fromEntries(Object.entries(current.temporaryDrafts)
          .filter(([id]) => id !== summary.id)),
        lastTemporaryDraftId: current.lastTemporaryDraftId === summary.id
          ? null : current.lastTemporaryDraftId,
        sessions: decorateSessions(commit.sessions, current.sessionMeta),
        sessionHistory: {
          ...current.sessionHistory,
          [summary.id]: EMPTY_SESSION_WINDOW,
        },
        planningStates: {
          ...current.planningStates,
          [summary.id]: summary.mode === "plan" ? "planning" : "inactive",
        },
      };
      if (!commit.activated) return shared;
      return {
        ...switchWorkPanelSession(current, summary.id, summary),
        ...shared,
        ...retainSessionPane(current, summary.id, messages),
        activeSessionId: summary.id,
        selectingSessionId: undefined,
        draftConfiguration: null,
        draftTemporaryWorkspacePath: null,
        draftSessionKind: null,
        draftSessionId: null,
        messages,
        page: "chat" as const,
        isRunning: current.runningSessions[summary.id] ?? false,
        navStack: (commit.navStack as AppState["navStack"]).map((entry) =>
          entry.draftId === summary.id ? { page: "chat" as const, sessionId: summary.id } : entry),
        navIndex: commit.navIndex,
      };
    });
  }

  async function persistSessionAndSelect(
    options: PersistSessionOptions = {},
  ): Promise<string | null> {
    const active = options.intent ?? runtime.beginNavigationIntent();
    const state = get();
    const settings = state.settings;
    const expertDraft = useExpertsStore.getState().draft;
    const projectPath =
      options && "projectPath" in options
        ? options.projectPath
        : state.activeProjectPath ?? null;
    const effectiveIsolated = options.isolated ?? (expertDraft.active ? expertDraft.isolated : false);
    const selectedExpert = expertDraft.selectedExpert;
    const draftConfig =
      options && "draftConfiguration" in options
        ? options.draftConfiguration
        : state.draftConfiguration;
    const temporaryWorkspacePath =
      options && "temporaryWorkspacePath" in options
        ? options.temporaryWorkspacePath
        : state.draftTemporaryWorkspacePath;
    const draftSessionId =
      !projectPath && state.draftSessionKind === "temporary"
        ? state.draftSessionId
        : null;
    const inherited = inheritedSessionModelBinding({
      draft: draftConfig,
      settings,
      providers: state.providers,
      recentModels: state.recentModels,
    });
    const defaultProvider = state.providers.find(
      (provider) => provider.id === inherited.providerId,
    );
    const inheritedBinding = defaultProvider?.models.find((candidate) =>
      sameComposerModelId(candidate.id, inherited.modelId ?? ""),
    );
    const catalogModel = inherited.providerId && inherited.modelId
      ? state.providerModels[inherited.providerId]?.find((candidate) =>
          sameComposerModelId(candidate.modelId, inherited.modelId ?? ""),
        )
      : undefined;
    const defaultThinkingLevel = catalogModel?.catalogSource === "models.dev"
      ? initialThinkingLevelForBinding(
          inheritedBinding,
          defaultProvider?.supportedThinkingLevels,
        )
      : initialThinkingLevelForUnmatchedModel(
          inheritedBinding,
          defaultProvider?.supportedThinkingLevels,
        );
    const previousSessionId = state.activeSessionId;
    revealEmptyCreatingSession(active);
    let created: Awaited<ReturnType<typeof api.createSession>>;
    try {
      created = await api.createSession({
        title: untitledTaskTitle(),
        mode: selectedExpert ? expertDraft.baseMode : normalizeBaseMode(draftConfig?.mode ?? settings?.defaultMode),
        thinkingLevel: draftConfig?.thinkingLevel ??
          appDefaultThinkingLevel(settings, inherited.providerId, inherited.modelId) ?? defaultThinkingLevel,
        ...(!projectPath && draftSessionId ? { draftId: draftSessionId } : {}),
        ...(projectPath ? {} : temporaryWorkspacePath ? { temporaryWorkspacePath } : {}),
        permissionMode: draftConfig?.permissionMode,
        ...(draftConfig?.fastMode ? { fastMode: true } : {}),
        providerId: inherited.providerId,
        modelId: inherited.modelId,
        projectPath: projectPath ?? undefined,
        ...(effectiveIsolated ? { isolated: true } : {}),
        ...(selectedExpert ? { expert: selectedExpert } : {}),
      });
    } catch (error) {
      if (previousSessionId && runtime.navigationIntentIsCurrent(active)) {
        void get().selectSession(previousSessionId, {
          navigationIntent: active,
        });
      }
      throw error;
    }
    const sessionId = created.session.id;
    if (!runtime.navigationIntentIsCurrent(active)) {
      commitCreatedEmptySession(created.session, { activate: false });
      return null;
    }
    commitCreatedEmptySession(created.session, { activate: true });
    useExpertsStore.getState().clearDraftAfterSend(normalizeBaseMode(settings?.defaultMode));
    void useExpertsStore.getState().refreshSessionExpert(sessionId, created.session.expert);
    return sessionId;
  }

  async function materializeDraftSession(
    intent?: number,
  ): Promise<string | null> {
    let state = get();
    if (
      !state.activeSessionId &&
      state.draftSessionKind === "temporary" &&
      !state.draftSessionId
    ) {
      set({ draftSessionId: crypto.randomUUID() });
      state = get();
    }
    const draftScoped = !state.workspace?.path && !!state.draftSessionId;
    const scopeKey = runtime.newSessionScopeKey(draftScoped
      ? `draft:${state.draftSessionId}` : state.activeProjectPath ?? null);
    const pending = runtime.pendingNewSessionRequests.get(scopeKey);
    if (pending) {
      const pendingId = await pending;
      // Opening a temporary draft shares this scope but never creates a row;
      // the first input still owns the draft's materialization.
      if (pendingId || !draftScoped) return pendingId;
      const shared = runtime.pendingNewSessionRequests.get(scopeKey);
      if (shared && shared !== pending) return await shared;
      if (get().activeSessionId) return get().activeSessionId ?? null;
    }
    const request = persistSessionAndSelect({ intent });
    runtime.pendingNewSessionRequests.set(scopeKey, request);
    try {
      return await request;
    } finally {
      if (runtime.pendingNewSessionRequests.get(scopeKey) === request) {
        runtime.pendingNewSessionRequests.delete(scopeKey);
      }
    }
  }

  return {
    flushPendingSessionConfiguration,
    rememberSessionCompactions,
    commitForkedSession,
    persistSessionAndSelect,
    materializeDraftSession,
  };
}
