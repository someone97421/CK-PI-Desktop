import { sessionProjectKey } from "../../lib/project-identity";
import { configureSessionModel } from "../runtime/session-model-selection";
import { normalizeBaseMode } from "@pi-desktop/shared";
import { useExpertsStore } from "../../features/experts/experts-store";
import i18n from "i18next";
import type {
  Mode,
  PlanProposal,
  ProposalKind,
  SessionDetail,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import {
  isActivePlanExecution,
  isPendingPlan,
  latestPlanProposal,
  terminalizeMissingPlan,
} from "../../lib/plan-mode-state";
import {
  EMPTY_SESSION_WINDOW,
  sessionIsReusableEmpty,
} from "../../lib/session-create";
import {
  pinnedSessionModelBinding,
  sessionNeedsModelPin,
} from "../../lib/session-model";
import {
  clearSessionPanes,
  retainSessionPane,
} from "../../lib/session-panes";
import {
  projectPathsForNewSessions,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import {
  sessionIsArchived,
  sessionIsPinned,
} from "../../lib/sidebar-preferences";
import { retainedTemporaryDrafts } from "../../lib/temporary-drafts";
import { api } from "../../lib/api";
import { dropAskDraft } from "../../lib/pending-asks";
import { isRemoteSession, safeSessionSummary, sessionAllows } from "../../lib/remote-session-safety";
import { createRefreshCoordinator } from "../../lib/refresh-coordinator";
import { openRemoteProjectSession, remoteProjectForSession } from "../../lib/remote-project-session";
import {
  applyOptimisticSessionConfiguration,
} from "../../lib/session-thinking";
import {
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
} from "../../lib/session-transcript";
import { sessionReadLooksEmpty } from "../../lib/session-transcript-read";
import { transcriptViewMessages } from "../../lib/transcript-reading";
import { isPlanConfigurationBlockedError } from "../runtime/session-coordination";
import type {
  AppState,
  DraftSessionConfiguration,
  SessionHistoryWindow,
} from "../app-state";
import {
  type SessionRuntime,
} from "../runtime/session-runtime";
import { modeAfterPlanningUpdate, visiblePlanningState } from "../helpers/planning-projection";
import { decorateSessions, reconcileSessionList } from "../helpers/store-helpers";
import type { StoreAccess } from "./types";
import { switchWorkPanelSession } from "./work-panel-slice";

export type SessionSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  sessionModeForPlanningState: (
    state: AppState["planningStates"][string],
    kind: ProposalKind | undefined,
  ) => Mode;
  openPlanArtifact: (
    proposal: PlanProposal,
    openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
    pluginViews: AppState["pluginViews"],
  ) => void;
  rememberSessionCompactions: (
    sessionId: string,
    session:
      | {
          compaction?: import("@pi-desktop/shared").ContextCompactionRecord;
          compactions?: import("@pi-desktop/shared").ContextCompactionRecord[];
        }
      | null
      | undefined,
  ) => void;
  commitForkedSession: (
    session: SessionDetail,
    options: { activate: boolean; clearError?: boolean },
  ) => void;
  persistSessionAndSelect: (options: {
    intent: number;
    projectPath?: string | null;
    draftConfiguration?: DraftSessionConfiguration | null;
    temporaryWorkspacePath?: string | null;
  }) => Promise<string | null>;
};

/** Resolve a visible reply fork anchor without hydrating the live source transcript. */
function findVisibleAssistantForkAnchor(
  state: Pick<AppState, "messages" | "transcriptViews">,
  sessionId: string,
  messageId: string,
): UiMessage | undefined {
  const fromLive = state.messages.find((candidate) => candidate.id === messageId);
  if (fromLive) return fromLive;
  // Historical pages are already on screen via transcriptViews. Do not copy
  // them onto state.messages: that would overwrite a concurrently streaming tail.
  return transcriptViewMessages(state.messages, state.transcriptViews[sessionId]).find(
    (candidate) => candidate.id === messageId,
  );
}

export function createSessionSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  sessionModeForPlanningState,
  openPlanArtifact,
  rememberSessionCompactions,
  commitForkedSession,
  persistSessionAndSelect,
  flushPendingSessionConfiguration,
}: SessionSliceDependencies): Pick<
  AppState,
  | "refreshSessions"
  | "restorePendingPlan"
  | "refreshPlanCheckpoints"
  | "prefetchSession"
  | "selectSession"
  | "newSession"
  | "forkSession"
  | "forkAssistantMessage"
  | "configureActiveSession"
  | "setDraftTemporaryWorkspacePath"
> {
  const refreshSessionList = createRefreshCoordinator(async () => {
    const result = await api.listSessions();
    set((state) => {
      const sessions = reconcileSessionList(result.sessions, state, runtime);
      return sessions === state.sessions ? state : { sessions };
    });
    if (get().settings?.sessionAutoArchiveDays) get().scanSessionAutoArchive({ runningSessionIds: result.runningSessionIds });
    return result;
  });

  return {
    setDraftTemporaryWorkspacePath: (path) => {
      const state = get();
      if (state.activeSessionId) return;
      const normalized = path?.trim() || null;
      const draftId = state.draftSessionId ?? crypto.randomUUID();
      set({
        draftTemporaryWorkspacePath: normalized,
        draftSessionKind: "temporary",
        draftSessionId: draftId,
        lastTemporaryDraftId: draftId,
        temporaryDrafts: {
          ...state.temporaryDrafts,
          [draftId]: { workspacePath: normalized, configuration: state.draftConfiguration },
        },
        navStack: state.navStack.map((entry, index) =>
          index === state.navIndex && entry.page === "chat" && !entry.sessionId
            ? { ...entry, draftId }
            : entry),
      });
    },
    refreshSessions: async (options) => {
      const previousSessions = get().sessions;
      const sessions = await refreshSessionList();
      if (options?.revealImportedProjects) {
        get().restoreProjects(
          projectPathsForNewSessions(previousSessions, sessions.sessions),
        );
      }
    },

    restorePendingPlan: async (sessionId) => {
      if (!sessionId) return "unavailable";
      const generation = runtime.nextPlanSyncGeneration(sessionId);
      try {
        const result = await api.pendingPlans(sessionId);
        if (generation !== runtime.planSyncGeneration(sessionId)) return "unavailable";
        const existingCheckpoint = get().planCheckpoints[sessionId];
        const wasPending = existingCheckpoint?.status === "pending";
        const proposal = latestPlanProposal(result.plans, sessionId);
        const durableMode = get().sessions.find(
          (session) => session.id === sessionId,
        )?.mode;
        const hostState =
          result.state ??
          (proposal?.status === "pending"
            ? "awaiting_approval"
            : durableMode === "plan" || durableMode === "goal"
              ? "planning"
              : "inactive");
        // Goal and user modes are not Plan negotiations (ADR mode-definitions).
        const nextState = visiblePlanningState(
          durableMode,
          hostState,
          proposal?.status === "pending" || wasPending,
        );
        const nextKind: ProposalKind | undefined =
          result.kind ??
          proposal?.kind ??
          (durableMode === "plan" ? "plan" : durableMode === "goal" ? "goal" : undefined);
        const checkpoint =
          proposal ??
          (existingCheckpoint?.status === "pending" &&
          nextState === "awaiting_approval"
            ? existingCheckpoint
            : terminalizeMissingPlan(existingCheckpoint, hostState));
        const activeProposal =
          nextState === "awaiting_approval" && isPendingPlan(checkpoint)
            ? checkpoint
            : undefined;
        const executionActive = isActivePlanExecution(checkpoint);
        const planRunSettled = Boolean(activeProposal || executionActive || wasPending);
        set((state) => ({
          planningStates: {
            ...state.planningStates,
            [sessionId]: nextState,
          },
          planCheckpoints: checkpoint
            ? { ...state.planCheckpoints, [sessionId]: checkpoint }
            : state.planCheckpoints,
          pendingPlans: activeProposal
            ? { ...state.pendingPlans, [sessionId]: activeProposal }
            : withoutRecordKey(state.pendingPlans, sessionId),
          runningSessions: planRunSettled
            ? { ...state.runningSessions, [sessionId]: executionActive }
            : state.runningSessions,
          isRunning:
            state.activeSessionId === sessionId && planRunSettled
              ? executionActive
              : state.isRunning,
          sessions: state.sessions.map((session) =>
            session.id === sessionId
              ? {
                  ...session,
                  mode: session.baseMode ?? modeAfterPlanningUpdate(durableMode, hostState, () =>
                    sessionModeForPlanningState(hostState, nextKind),
                    wasPending ? checkpoint : undefined,
                  ),
                }
              : session,
          ),
        }));
        if (checkpoint && activeProposal) {
          openPlanArtifact(
            checkpoint,
            get().openWorkPanelTabForSession,
            get().pluginViews,
          );
        }
        return activeProposal ? "pending" : "terminal";
      } catch {
        return "unavailable";
      }
    },

    refreshPlanCheckpoints: async () => {
      const sessionIds = get().sessions.map((session) => session.id);
      await Promise.allSettled(
        sessionIds.map((sessionId) => get().restorePendingPlan(sessionId)),
      );
    },

    prefetchSession: (id) => runtime.sessionPreviews.prefetch(id),

    selectSession: async (id, opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const selection = runtime.beginSessionSelection(id, intent);
      const stateAtStart = get();
      const runningAtSelection = stateAtStart.runningSessions[id] === true;
      if (runningAtSelection) runtime.liveSessionTranscripts.add(id);
      if (stateAtStart.activeSessionId) {
        runtime.cacheSessionTranscript(
          stateAtStart.activeSessionId,
          stateAtStart.messages,
          stateAtStart.sessionHistory[stateAtStart.activeSessionId],
        );
      }
      set({ selectingSessionId: id, page: "chat", temporaryDrafts: retainedTemporaryDrafts(stateAtStart) });
      useExpertsStore.getState().leaveDraft();
      const outcomeAcknowledgement = get().acknowledgeSessionOutcome(id);

      const commitSelection = (
        messages: UiMessage[],
        revalidating: boolean,
        historyWindow: SessionHistoryWindow =
          runtime.sessionHistoryCache.get(id) ?? {
            messageStart: 0,
            hasMoreBefore: false,
          },
      ) => {
        const record = opts?.record !== false;
        const commit = (state: AppState) => ({
          ...(state.activeSessionId === id ? {} : switchWorkPanelSession(state, id)),
          temporaryDrafts: retainedTemporaryDrafts(state),
          draftConfiguration: null,
          draftTemporaryWorkspacePath: null,
          draftSessionKind: null,
          draftSessionId: null,
          ...retainSessionPane(state, id, messages),
          activeSessionId: id,
          selectingSessionId: revalidating ? id : undefined,
          messages,
          sessionHistory: { ...state.sessionHistory, [id]: historyWindow },
          page: "chat" as const,
          isRunning: state.runningSessions[id] ?? false,
        });
        if (!record) {
          set(commit);
          return;
        }
        set((state) => {
          const stack = state.navStack.slice(0, state.navIndex + 1);
          const last = stack[stack.length - 1];
          const same = last?.page === "chat" && last?.sessionId === id;
          const nextStack = same ? stack : [...stack, { page: "chat" as const, sessionId: id }].slice(-50);
          return {
            ...commit(state),
            navStack: nextStack,
            navIndex: nextStack.length - 1,
          };
        });
      };

      const alignWorkspace = async (session?: SessionSummary | null) => {
        if (isRemoteSession(session)) return runtime.navigationIntentIsCurrent(intent);
        const projectPath = session && sessionProjectKey(session);
        if (projectPath) {
          if (
            !sessionMatchesProject(
              { projectPath: get().activeProjectPath },
              projectPath,
            )
          ) {
            const workspace = await get().activateProject(projectPath, {
              navigationIntent: intent,
            });
            if (!runtime.navigationIntentIsCurrent(intent)) return false;
            if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
          }
        } else if (get().workspace) {
          await get().clearProject({ navigationIntent: intent });
          if (!runtime.navigationIntentIsCurrent(intent)) return false;
        }
        return runtime.navigationIntentIsCurrent(intent);
      };

      try {
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        const summary = get().sessions.find((session) => session.id === id);
        const detailPromise = runtime.loadSessionDetail(id, {
          messageLimit: 100,
          contentLimit: 64 * 1024,
        });
        let detail: Awaited<typeof detailPromise> | undefined;
        const retainedMessages =
          runtime.sessionTranscriptCache.get(id) ?? get().retainedTranscripts[id];
        if (retainedMessages && get().activeSessionId !== id && summary) {
          commitSelection(retainedMessages, true);
        } else if (
          summary &&
          get().activeSessionId !== id &&
          sessionIsReusableEmpty(summary, {
            running: runningAtSelection,
            liveMessageCount: retainedMessages?.length ?? 0,
            submitted: runtime.submittedComposerDrafts.has(id),
          })
        ) {
          runtime.cacheSessionTranscript(id, [], EMPTY_SESSION_WINDOW);
          commitSelection([], true, EMPTY_SESSION_WINDOW);
        }
        // Baseline for the stale-read guard below. It is taken after this
        // selection's own provisional commits (which can move the cache entry
        // themselves) but before workspace alignment, so an idle edit landing
        // during alignment or the read is still detected.
        const transcriptBeforeAlignment = runtime.sessionTranscriptCache.get(id);
        if (summary) {
          if (
            !(await runtime.queueWorkspaceAlignment(() =>
              alignWorkspace(summary),
            ))
          ) {
            return;
          }
        } else {
          detail = await detailPromise;
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (
            !(await runtime.queueWorkspaceAlignment(() =>
              alignWorkspace(detail?.session),
            ))
          ) {
            return;
          }
        }

        const cachedMessages = runtime.sessionTranscriptCache.get(id);
        if (cachedMessages && runtime.navigationIntentIsCurrent(intent)) {
          runtime.cacheSessionTranscript(
            id,
            cachedMessages,
            runtime.sessionHistoryCache.get(id),
          );
          commitSelection(
            cachedMessages,
            true,
            runtime.sessionHistoryCache.get(id),
          );
        }

        detail ??= await detailPromise;
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        if (detail.session && sessionReadLooksEmpty(detail.session)) {
          // A window read that comes back empty for a session the sidebar
          // counts as having history is not an empty conversation (#795). Ask
          // once more, and if the transcript still reads empty keep whatever
          // the user already has and say so, instead of committing nothing and
          // leaving a blank pane behind.
          const reread = await runtime.loadSessionDetail(id, {
            messageLimit: 100,
            contentLimit: 64 * 1024,
          });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (reread.session && sessionReadLooksEmpty(reread.session)) {
            const retained =
              runtime.sessionTranscriptCache.get(id) ??
              get().retainedTranscripts[id];
            if (retained && retained.length > 0) {
              commitSelection(retained, true);
            } else {
              get().showToast(i18n.t("chat.sessionTranscriptEmpty"), {
                variant: "error",
              });
            }
            return;
          }
          detail = reread;
        }
        const historyWindow = detail.session
          ? {
              messageStart: detail.session.messageStart ?? 0,
              hasMoreBefore: detail.session.hasMoreBefore === true,
              contentLimited: true,
            }
          : { messageStart: 0, hasMoreBefore: false };
        const currentState = get();
        // An idle-session edit (message delete, revision switch) that landed
        // while this selection aligned the workspace or awaited the bounded
        // read replaces the transcript cache entry; committing the stale
        // window now would revert that edit on screen. loadSessionDetail
        // already refuses to cache such a read, but its baseline predates this
        // selection's own provisional commits, so the caller keeps its own.
        // An entry that vanished (cache eviction) is not an edit.
        const transcriptNow = runtime.sessionTranscriptCache.get(id);
        const supersedingTranscript =
          transcriptNow !== undefined &&
          transcriptNow !== transcriptBeforeAlignment &&
          !runtime.liveSessionTranscripts.has(id) &&
          currentState.runningSessions[id] !== true
            ? transcriptNow
            : undefined;
        const transcriptMovedWhileReading = supersedingTranscript !== undefined;
        const liveMessages =
          (runningAtSelection ||
            currentState.runningSessions[id] === true ||
            runtime.liveSessionTranscripts.has(id))
            ? currentState.activeSessionId === id
              ? currentState.messages
              : runtime.sessionTranscriptCache.get(id) ??
                currentState.retainedTranscripts[id]
            : undefined;
        const selectedMessages = detail.session
          ? liveMessages
            ? mergeLiveSessionMessages(detail.session.messages ?? [], liveMessages)
            : detail.session.messages ?? []
          : liveMessages ?? [];
        const committedMessages = supersedingTranscript ?? selectedMessages;
        if (detail.session) {
          if (isRemoteSession(detail.session)) {
          const { messages: _messages, ...summary } = detail.session;
          set((state) => ({ sessions: decorateSessions([
            safeSessionSummary(summary), ...state.sessions.filter((session) => session.id !== id),
          ], state.sessionMeta, state.sessions) }));
          }
          if (!transcriptMovedWhileReading) {
            runtime.cacheSessionTranscript(id, selectedMessages, historyWindow);
          }
        }
        commitSelection(
          committedMessages,
          false,
          transcriptMovedWhileReading ? undefined : historyWindow,
        );
        if (
          currentState.runningSessions[id] !== true &&
          !detail.pendingMessages?.length &&
          durableCoversLiveSessionMessages(detail.session?.messages ?? [], liveMessages)
        ) {
          runtime.liveSessionTranscripts.delete(id);
        }
        rememberSessionCompactions(id, detail.session);
        void get().restorePendingPlan(id);
        const selected = get().sessions.find((session) => session.id === id);
        const boundExpert = selected?.expert ?? detail.session?.expert;
        void useExpertsStore.getState().refreshSessionExpert(id, boundExpert);
        if (boundExpert) void useExpertsStore.getState().refreshConfirmations(id);
        if (
          selected &&
          sessionAllows(selected, "canConfigureModel") &&
          sessionNeedsModelPin(selected) &&
          get().pendingPlans[id]?.status !== "pending"
        ) {
          const pin = pinnedSessionModelBinding({
            session: selected,
            messages: committedMessages,
            settings: get().settings,
            providers: get().providers,
            recentModels: get().recentModels,
          });
          if (pin.providerId && pin.modelId) {
            set((state) => ({
              sessions: state.sessions.map((session) =>
                session.id === id
                  ? applyOptimisticSessionConfiguration(session, pin)
                  : session,
              ),
            }));
            if (get().activeSessionId === id) {
              void get().configureActiveSession({
                mode: selected.mode,
                providerId: pin.providerId,
                modelId: pin.modelId,
                thinkingLevel: selected.thinkingLevel,
              });
            } else {
              // The active-session branch reports a refused write through its
              // flush; a background session must not drop the pin silently,
              // because the row keeps the optimistic value while the host
              // reverts to the previous model on the next launch.
              const pinWrite = api.configureSession(id, {
                mode: selected.mode,
                providerId: pin.providerId,
                modelId: pin.modelId,
                thinkingLevel: selected.thinkingLevel,
              });
              void pinWrite.catch((error) => {
                get().showToast(
                  error instanceof Error ? error.message : String(error),
                  { variant: "error" },
                );
              });
            }
          }
        }
      } finally {
        await outcomeAcknowledgement;
        if (runtime.isCurrentSessionSelection(selection)) {
          runtime.clearSessionSelection(selection);
          set((state) =>
            state.selectingSessionId === id
              ? { selectingSessionId: undefined }
              : {},
          );
        }
      }
    },

    newSession: async (options) => {
      const activeSession = get().sessions.find((session) => session.id === get().activeSessionId);
      const explicitLocal = Boolean(options && (
        "projectPath" in options || "temporaryWorkspacePath" in options || "draftId" in options
      ));
      const remoteProject = options?.remoteProject ?? (
        explicitLocal ? undefined : remoteProjectForSession(activeSession)
      );
      if (remoteProject) return openRemoteProjectSession({ get, set, runtime }, remoteProject);
      if (!explicitLocal && isRemoteSession(activeSession ?? (
        get().activeSessionId?.startsWith("remote:") ? { id: get().activeSessionId! } : undefined
      ))) throw new Error(i18n.t("remote:REMOTE_PROJECT_REQUIRED"));
      const requestedProjectPath = explicitLocal ? options?.projectPath ?? null : get().activeProjectPath ?? null;
      const stateAtStart = get();
      const explicitWorkspace = requestedProjectPath === null && !!options && "temporaryWorkspacePath" in options;
      const requestedDraftId = options?.draftId ?? (explicitWorkspace
        ? crypto.randomUUID()
        : stateAtStart.lastTemporaryDraftId ?? crypto.randomUUID());
      const isolated = options?.isolated === true;
      const scopeKey = `${runtime.newSessionScopeKey(
        requestedProjectPath === null ? `draft:${requestedDraftId}` : requestedProjectPath,
      )}${isolated ? "\u0000isolated" : ""}`;
      const pending = runtime.pendingNewSessionRequests.get(scopeKey);
      if (pending) {
        await pending;
        return;
      }

      const intent = runtime.beginNavigationIntent();
      const request = (async () => {
        const state = get();
        const reusable = (session: SessionSummary, snapshot = get()) => sessionIsReusableEmpty(session, {
          isolated,
          running: snapshot.runningSessions[session.id] === true,
          liveMessageCount: runtime.liveMessageCountForSession(session.id, snapshot),
          submitted: runtime.submittedComposerDrafts.has(session.id),
        });
        // A background append must not displace the selected composing slot (#2405).
        // An explicit temporary draft (including a selected folder) keeps its identity.
        if (requestedProjectPath === null && activeSession && !explicitWorkspace && !options?.draftId &&
          sessionMatchesProject(activeSession, requestedProjectPath) &&
          !sessionIsArchived(activeSession.id, state.sessionMeta) && reusable(activeSession, state)) {
          if (state.page === "chat") return activeSession.id;
          await state.selectSession(activeSession.id, { navigationIntent: intent, record: options?.record });
          return runtime.navigationIntentIsCurrent(intent) ? activeSession.id : null;
        }
        if (requestedProjectPath === null) {
          if (get().workspace) {
            await get().clearProject({ navigationIntent: intent, carryUnsentDraft: !explicitWorkspace && !options?.draftId });
            if (!runtime.navigationIntentIsCurrent(intent)) return null;
            const carried = get().sessions.find((session) => session.id === get().activeSessionId);
            if (carried && !carried.projectPath && reusable(carried)) return carried.id;
          }
          set((state) => {
            const retainedDrafts = retainedTemporaryDrafts(state);
            const draftId = state.draftSessionId && state.draftSessionId !== stateAtStart.draftSessionId
              ? state.draftSessionId : requestedDraftId;
            const savedDraft = retainedDrafts[draftId];
            const requestedTemporaryWorkspacePath = explicitWorkspace
              ? options?.temporaryWorkspacePath?.trim() || null
              : savedDraft?.workspacePath ?? null;
            const stack = state.navStack.slice(0, state.navIndex + 1);
            const last = stack[stack.length - 1];
            const same = last?.page === "chat" && last.draftId === draftId;
            const nextStack = options?.record === false
              ? state.navStack
              : same ? stack : [...stack, { page: "chat" as const, draftId }].slice(-50);
            return {
              ...switchWorkPanelSession(state, undefined),
              ...clearSessionPanes(),
              activeSessionId: undefined,
              selectingSessionId: undefined,
              messages: [],
              page: "chat" as const,
              isRunning: false,
              draftTemporaryWorkspacePath: requestedTemporaryWorkspacePath,
              draftSessionKind: "temporary" as const,
              draftSessionId: draftId,
              draftConfiguration: savedDraft?.configuration ?? null,
              lastTemporaryDraftId: draftId,
              temporaryDrafts: {
                ...retainedDrafts,
                [draftId]: {
                  workspacePath: requestedTemporaryWorkspacePath,
                  configuration: savedDraft?.configuration ?? null,
                },
              },
              navStack: nextStack,
              navIndex: options?.record === false ? state.navIndex : nextStack.length - 1,
            };
          });
          if (stateAtStart.draftSessionId !== get().draftSessionId) {
            useExpertsStore.getState().setDraftExpert(null);
          }
          useExpertsStore.getState().openDraft({ kind: "temporary" }, {
            defaultBaseMode: normalizeBaseMode(get().draftConfiguration?.mode ?? get().settings?.defaultMode),
          });
          return null;
        }

        if (
          requestedProjectPath &&
          !sessionMatchesProject(
            { projectPath: get().activeProjectPath },
            requestedProjectPath,
          )
        ) {
          const workspace = await get().activateProject(requestedProjectPath, {
            navigationIntent: intent,
            carryUnsentDraft: !isolated,
          });
          if (!runtime.navigationIntentIsCurrent(intent)) return null;
          if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
        }
        if (!get().workspace?.remote) {
          const current = get();
          const carried = current.sessions.find((row) => row.id === current.activeSessionId);
          if (carried && stateAtStart.activeProjectPath !== requestedProjectPath &&
              sessionMatchesProject(carried, requestedProjectPath) && reusable(carried, current)) return carried.id;
          if (current.activeSessionId) {
            runtime.cacheSessionTranscript(current.activeSessionId, current.messages, current.sessionHistory[current.activeSessionId]);
          }
          useExpertsStore.getState().openDraft({ kind: "project", projectPath: requestedProjectPath }, {
            isolated, defaultBaseMode: normalizeBaseMode(current.settings?.defaultMode),
          });
          set({
            ...switchWorkPanelSession(current, undefined),
            ...clearSessionPanes(),
            activeSessionId: undefined, selectingSessionId: undefined, messages: [], page: "chat", isRunning: false,
            temporaryDrafts: retainedTemporaryDrafts(stateAtStart),
            draftSessionId: null, draftSessionKind: null, draftTemporaryWorkspacePath: null,
            draftConfiguration: current.activeSessionId || stateAtStart.activeProjectPath !== requestedProjectPath
              ? null : current.draftConfiguration,
          });
          return null;
        }
        return await persistSessionAndSelect({
          intent,
          projectPath: requestedProjectPath,
          draftConfiguration: null,
          ...(isolated ? { isolated: true } : {}),
        });
      })();
      runtime.pendingNewSessionRequests.set(scopeKey, request);
      try {
        await request;
      } finally {
        if (runtime.pendingNewSessionRequests.get(scopeKey) === request) {
          runtime.pendingNewSessionRequests.delete(scopeKey);
        }
      }
    },

    forkSession: async (id) => {
      const intent = runtime.beginNavigationIntent();
      const state = get();
      if (!id || state.runningSessions[id]) return;
      const source = state.sessions.find((session) => session.id === id);
      if (!source) throw new Error(i18n.t("errors.sessionNotFound"));
      if (!sessionAllows(source, "canEditMessages")) return;

      const projectPath = sessionProjectKey(source);
      if (projectPath) {
        if (
          !sessionMatchesProject(
            { projectPath: state.activeProjectPath },
            projectPath,
          )
        ) {
          const workspace = await get().activateProject(projectPath, {
            navigationIntent: intent,
            carryUnsentDraft: false,
          });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
        }
      } else if (state.workspace) {
        await get().clearProject({ navigationIntent: intent, carryUnsentDraft: false });
        if (!runtime.navigationIntentIsCurrent(intent)) return;
      }

      const sourceTitle = source.title.trim() || i18n.t("chat.untitledTask");
      const result = await api.forkSession(
        id,
        i18n.t("nav.branchTitle", { title: sourceTitle }),
      );
      commitForkedSession(result.session, {
        activate: runtime.navigationIntentIsCurrent(intent),
      });
    },

    forkAssistantMessage: async (messageId) => {
      const intent = runtime.beginNavigationIntent();
      // Fork needs only the anchor id: the host reads the canonical prefix.
      // Hydrating the source here would overwrite its concurrently streaming tail.
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || state.selectingSessionId) return;
      const message = findVisibleAssistantForkAnchor(state, sessionId, messageId);
      const source = state.sessions.find((session) => session.id === sessionId);
      if (!message || message.role !== "assistant" || !source) return;
      if (!sessionAllows(source, "canEditMessages")) return;

      try {
        const sourceTitle = source.title.trim() || i18n.t("chat.untitledTask");
        const result = await api.forkSession(
          sessionId,
          i18n.t("nav.branchTitle", { title: sourceTitle }),
          messageId,
        );
        commitForkedSession(result.session, {
          activate: runtime.navigationIntentIsCurrent(intent),
          clearError: true,
        });
      } catch (error) {
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
      }
    },

    configureActiveSession: async (config, targetSessionId) => {
      const sessionId = targetSessionId === undefined ? get().activeSessionId : targetSessionId;
      if (!sessionId) {
        useExpertsStore.getState().setDraftBaseMode(normalizeBaseMode(config.mode));
        set((state) => ({
          draftConfiguration: {
            mode: normalizeBaseMode(config.mode),
            thinkingLevel: config.thinkingLevel,
            providerId: config.providerId ?? state.draftConfiguration?.providerId,
            modelId: config.modelId ?? state.draftConfiguration?.modelId,
            permissionMode: config.permissionMode ?? state.draftConfiguration?.permissionMode,
            fastMode: config.fastMode ?? state.draftConfiguration?.fastMode,
          },
        }));
        return;
      }
      const session = get().sessions.find((candidate) => candidate.id === sessionId);
      if (!sessionAllows(session, "canConfigureModel")) return;
      const changingMode = config.mode !== session?.mode;
      if (changingMode && get().runningSessions[sessionId] && (session?.mode === "ptc" || config.mode === "ptc")) {
        throw new Error(i18n.t("chat.ptcModeBusy"));
      }
      if (get().pendingPlans[sessionId]?.status === "pending") return;
      // Only a running turn (or a save still settling) needs live delivery.
      // An idle pin keeps the generic route that never resolves credentials.
      if (
        (get().runningSessions[sessionId] || runtime.sessionConfigurationFlushes.has(sessionId)) &&
        !changingMode && !isRemoteSession(session) &&
        session.source !== "pi-native" && !sessionId.startsWith("native-pi:") &&
        config.permissionMode === undefined && config.fastMode === undefined &&
        config.providerId && config.modelId
      ) {
        await configureSessionModel({ get, set, runtime, flushPendingSessionConfiguration }, sessionId, {
          providerId: config.providerId, modelId: config.modelId, thinkingLevel: config.thinkingLevel,
        });
        return;
      }
      if (get().runningSessions[sessionId] || runtime.sessionConfigurationFlushes.has(sessionId)) {
        runtime.pendingSessionConfigurations.set(
          sessionId,
          runtime.mergeSessionConfiguration(
            runtime.pendingSessionConfigurations.get(sessionId),
            config,
          ),
        );
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === sessionId
              ? applyOptimisticSessionConfiguration(session, config)
              : session,
          ),
        }));
        return;
      }
      const payload = runtime.mergeSessionConfiguration(
        runtime.pendingSessionConfigurations.get(sessionId),
        config,
      );
      runtime.pendingSessionConfigurations.delete(sessionId);
      const write = api.configureSession(sessionId, payload).then((result) => set((state) => ({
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
          [sessionId]: result.session.mode === "plan" ? "planning" : "inactive",
        },
      })));
      runtime.sessionConfigurationFlushes.set(sessionId, write);
      let deferred = false;
      try {
        await write;
      } catch (error) {
        if (isPlanConfigurationBlockedError(error)) {
          deferred = true;
          const newer = runtime.pendingSessionConfigurations.get(sessionId);
          const merged = newer
            ? runtime.mergeSessionConfiguration(payload, newer)
            : payload;
          runtime.pendingSessionConfigurations.set(sessionId, merged);
          set((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === sessionId
                ? applyOptimisticSessionConfiguration(session, merged)
                : session,
            ),
          }));
          return;
        }
        throw error;
      } finally {
        if (runtime.sessionConfigurationFlushes.get(sessionId) === write) {
          runtime.sessionConfigurationFlushes.delete(sessionId);
        }
        if (!deferred) {
          await flushPendingSessionConfiguration(sessionId);
        }
      }
    },
  };
}
