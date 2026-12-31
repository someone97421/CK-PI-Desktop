import { chatErrorModel } from "../../lib/chat-error-model";
import { mergeModelSwitchStatus } from "../../lib/model-switch-status";
import { projectPlanHistory } from "../../lib/plan-history";
import i18n from "i18next";
import {
  dedupeSessionMessages,
  projectMessageEnd,
  projectMessageUpdate,
  projectVoiceTranscript,
  reconcilePersistedUserMessage,
  settleTranscriptAfterError,
  upsertLiveSessionMessage,
} from "../../lib/session-transcript";
import {
  getSessionMessageSnapshot,
  getSessionToolMessagePositions,
  registerSessionMessageReplacements,
} from "../../lib/session-transcript-updates";
import type {
  AgentEventEnvelope,
  PlanningStateEvent,
  PlanProposal,
  SessionTodoSnapshot,
  UiMessage,
} from "@pi-desktop/shared";
import {
  toolResultText,
  mergeAgentEventEnvelopes,
} from "@pi-desktop/shared";
import { createFrameBatcher } from "../../lib/frame-batcher";
import {
  clearSessionAsks,
  dropSessionAskDrafts,
  dropToolCallAskDrafts,
  enqueueAsk,
  removeAskForToolCall,
} from "../../lib/pending-asks";
import {
  clearSessionPermissions,
  enqueuePermission,
  removePermissionForToolCall,
} from "../../lib/pending-permissions";
import {
  isActivePlanExecution,
  isPendingPlan,
  mergePlanCheckpoint,
} from "../../lib/plan-mode-state";
import { formatToolValue } from "../../lib/tool-display";
import { withTranscriptTurnId } from "../../lib/transcript-turn-id";
import type { AppState } from "../app-state";
import { modeAfterPlanningUpdate, visiblePlanningState } from "../helpers/planning-projection";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";
import { useExpertsStore } from "../../features/experts/experts-store";

export type EventsSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  sessionModeForPlanningState: (
    state: AppState["planningStates"][string],
    kind: PlanningStateEvent["kind"],
  ) => AppState["sessions"][number]["mode"];
  openPlanArtifact: (
    proposal: NonNullable<AppState["pendingPlans"][string]>,
    openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
    pluginViews: AppState["pluginViews"],
  ) => void;
  notifyInteractivePrompt: (
    sessionId: string,
    kind: "ask" | "permission" | "plan",
    payload?: { question?: string; toolName?: string },
  ) => void;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  assistantErrorMessage: (error: {
    code: string;
    message: string;
    retriable?: boolean;
  }) => UiMessage;
  withCompactionMark: (
    marks: AppState["sessionCompactions"][string] | undefined,
    mark: NonNullable<AppState["sessionCompactions"][string]>[number],
  ) => NonNullable<AppState["sessionCompactions"][string]>;
};
function isSessionTodoSnapshot(value: unknown): value is SessionTodoSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as SessionTodoSnapshot;
  if (
    typeof snapshot.sessionId !== "string" ||
    !Number.isInteger(snapshot.revision) ||
    snapshot.revision < 0 ||
    typeof snapshot.updatedAt !== "number" ||
    !Number.isFinite(snapshot.updatedAt) ||
    !Array.isArray(snapshot.todos)
  ) {
    return false;
  }
  return snapshot.todos.every((todo) => {
    if (!todo || typeof todo !== "object") return false;
    const item = todo as SessionTodoSnapshot["todos"][number];
    return (
      typeof item.content === "string" &&
      ["pending", "in_progress", "completed", "cancelled"].includes(item.status) &&
      ["high", "medium", "low"].includes(item.priority)
    );
  });
}

export function createEventsSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  sessionModeForPlanningState,
  openPlanArtifact,
  notifyInteractivePrompt,
  flushPendingSessionConfiguration,
  assistantErrorMessage,
  withCompactionMark,
}: EventsSliceDependencies): Pick<
  AppState,
  "handlePlansChanged" | "handleAgentEvent" | "applyTodosChanged"
> {
  let flushingStreamUpdates = false;
  const streamUpdates = createFrameBatcher<AgentEventEnvelope>((envelopes) => {
    flushingStreamUpdates = true;
    try {
      for (const envelope of envelopes) {
        get().handleAgentEvent(envelope);
      }
    } finally {
      flushingStreamUpdates = false;
    }
  });

  // Only full host proposals certify approval. The live approval bar's
  // legacy state-only fallbacks must not become authoritative history.
  const historyCheckpoints = new Map<string, PlanProposal>();
  const projectCheckpointHistory = (sessionId: string, proposal?: PlanProposal) => {
    if (!proposal || proposal.sessionId !== sessionId) return;
    const previous = historyCheckpoints.get(sessionId);
    if (previous && (previous.id === proposal.id
      ? previous.version > proposal.version ||
        (previous.version === proposal.version && previous.updatedAt > proposal.updatedAt)
      : previous.createdAt > proposal.createdAt)) return;
    historyCheckpoints.set(sessionId, proposal);
    runtime.liveSessionTranscripts.add(sessionId);
    const project = (messages: UiMessage[]) => projectPlanHistory(
      messages, [{ proposal, superseded: false }], sessionId,
    );
    const cached = runtime.sessionTranscriptCache.get(sessionId);
    if (cached) runtime.cacheSessionTranscript(sessionId, project(cached));
    set(state => ({
      ...(state.activeSessionId === sessionId ? { messages: project(state.messages) } : {}),
      ...(state.retainedTranscripts[sessionId] ? { retainedTranscripts: {
        ...state.retainedTranscripts, [sessionId]: project(state.retainedTranscripts[sessionId]),
      } } : {}),
    }));
  };

  const applySessionExpertOrTaskEvent = (envelope: AgentEventEnvelope): boolean => {
    const { event } = envelope;
    if (event.type === "expert_confirmation_request") {
      useExpertsStore.getState().upsertConfirmation(event.request);
      notifyInteractivePrompt(envelope.sessionId, "ask", {
        question: event.request.title,
      });
      return true;
    }
    if (event.type === "expert_confirmation_resolved") {
      if (event.status !== "pending") {
        useExpertsStore
          .getState()
          .markConfirmationResolved(
            envelope.sessionId,
            event.confirmationId,
            event.status,
            event.actionId,
            event.note,
          );
      }
      return true;
    }
    if (event.type === "session_task_changed") {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === envelope.sessionId
            ? { ...session, task: event.task }
            : session,
        ),
      }));
      return true;
    }
    return false;
  };

  return {
    applyTodosChanged: (snapshot: SessionTodoSnapshot) => {
      if (!isSessionTodoSnapshot(snapshot)) return;
      set((state) => {
        const current = state.sessionTodos[snapshot.sessionId];
        if (current && current.revision >= snapshot.revision) return state;
        return { sessionTodos: { ...state.sessionTodos, [snapshot.sessionId]: snapshot } };
      });
    },
    handlePlansChanged: (event) => {
      if (!event?.sessionId) return;
      runtime.nextPlanSyncGeneration(event.sessionId);
      set((state) => {
        const previousCheckpoint = state.planCheckpoints[event.sessionId];
        const checkpoint = mergePlanCheckpoint(previousCheckpoint, event);
        const activeProposal =
          event.state === "awaiting_approval" && isPendingPlan(checkpoint)
            ? checkpoint
            : undefined;
        const pendingPlans = activeProposal
          ? { ...state.pendingPlans, [event.sessionId]: activeProposal }
          : withoutRecordKey(state.pendingPlans, event.sessionId);
        const current = state.sessions.find(session => session.id === event.sessionId);
        const currentMode = current?.mode;
        const nextMode = current?.baseMode ?? modeAfterPlanningUpdate(currentMode, event.state, () =>
          sessionModeForPlanningState(event.state, event.kind ?? checkpoint?.kind),
          event.proposal ?? (previousCheckpoint?.status === "pending" ? checkpoint : undefined),
        );
        const executionActive = isActivePlanExecution(checkpoint);
        const planExecutionWasActive = isActivePlanExecution(previousCheckpoint);
        const planExecutionRunChanged = executionActive || planExecutionWasActive;
        return {
          planningStates: {
            ...state.planningStates,
            [event.sessionId]: visiblePlanningState(
              currentMode,
              event.state,
              Boolean(activeProposal),
            ),
          },
          planCheckpoints: checkpoint
            ? { ...state.planCheckpoints, [event.sessionId]: checkpoint }
            : state.planCheckpoints,
          pendingPlans,
          runningSessions: planExecutionRunChanged
            ? { ...state.runningSessions, [event.sessionId]: executionActive }
            : state.runningSessions,
          isRunning:
            state.activeSessionId === event.sessionId && planExecutionRunChanged
              ? executionActive
              : state.isRunning,
          sessions: state.sessions.map((session) =>
            session.id === event.sessionId
              ? { ...session, mode: nextMode }
              : session,
          ),
        };
      });
      projectCheckpointHistory(event.sessionId, event.proposal);
      const checkpoint = get().planCheckpoints[event.sessionId];
      if (event.state === "awaiting_approval" && isPendingPlan(checkpoint)) {
        openPlanArtifact(
          checkpoint,
          get().openWorkPanelTabForSession,
          get().pluginViews,
        );
      }
      if (event.state === "awaiting_approval" && !event.proposal) {
        void get().restorePendingPlan(event.sessionId);
      }
      if (event.state === "inactive" || event.state === "planning") {
        void get().refreshSessions();
      }
      if (event.state !== "awaiting_approval") {
        void get().refreshQueuedPrompts(event.sessionId);
      }
    },

    handleAgentEvent: (envelope) => {
      envelope = withTranscriptTurnId(envelope);
      if (envelope.event.type === "message_end") {
        const checkpoint = historyCheckpoints.get(envelope.sessionId);
        if (checkpoint) {
          const [message] = projectPlanHistory(
            [envelope.event.message],
            [{ proposal: checkpoint, superseded: false }],
            envelope.sessionId,
          );
          envelope = { ...envelope, event: { ...envelope.event, message } };
        }
      }
      const event = envelope.event;
      const currentTurnId = get().agentStatuses[envelope.sessionId]?.currentTurnId;
      if (event.type === "request_idle") {
        if (currentTurnId && currentTurnId !== envelope.turnId) return;
        if (!currentTurnId && runtime.submittedComposerDrafts.has(envelope.sessionId) && !get().requestTurnIds[envelope.sessionId]?.length) return;
        runtime.submittedComposerDrafts.delete(envelope.sessionId);
        set(state => ({
          runningSessions: { ...state.runningSessions, [envelope.sessionId]: false },
          requestTurnIds: withoutRecordKey(state.requestTurnIds, envelope.sessionId),
          agentStatuses: withoutRecordKey(state.agentStatuses, envelope.sessionId),
          // 普通停止仅退出前台等待，子代理仍可能需要用户答复。
          pendingPermissions: clearSessionPermissions(state.pendingPermissions, envelope.sessionId, envelope.requestPending),
          ...(!envelope.requestPending && {
            pendingAsks: clearSessionAsks(state.pendingAsks, envelope.sessionId),
            askDrafts: dropSessionAskDrafts(state.askDrafts, state.pendingAsks, envelope.sessionId),
          }),
          ...(state.activeSessionId === envelope.sessionId ? { isRunning: false } : {}),
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
        void get().refreshQueuedPrompts(envelope.sessionId);
        return;
      }
      if ((event.type === "agent_end" || event.type === "error") &&
          currentTurnId && envelope.turnId && envelope.turnId !== currentTurnId) return;
      if (event.type === "agent_end" || event.type === "error") {
        runtime.submittedComposerDrafts.delete(envelope.sessionId);
      }
      if (!flushingStreamUpdates) {
        if (event.type === "message_update") {
          streamUpdates.enqueue(
            `message:${envelope.sessionId}:${event.message.id}`,
            envelope,
            mergeAgentEventEnvelopes,
          );
          return;
        }
        if (event.type === "tool_update") {
          streamUpdates.enqueue(
            `tool:${envelope.sessionId}:${event.toolCallId}`,
            envelope,
          );
          return;
        }
        streamUpdates.flushNow();
      }
      if (event.type === "user_message_persisted") {
        const sessionId = envelope.sessionId;
        runtime.recordUserActivity(sessionId, event.message.createdAt);
        const reconcile = (messages: UiMessage[]) => {
          // 只有发送窗口有乐观行；其余窗口按正式 ID 补入，重放时保留已有行。
          const positions = getSessionMessageSnapshot(messages).positions;
          if (positions.has(event.optimisticMessageId)) {
            return reconcilePersistedUserMessage(messages, event.optimisticMessageId, event.message);
          }
          return positions.has(event.message.id) ? messages : upsertLiveSessionMessage(messages, event.message);
        };
        const state = get();
        const current = runtime.sessionTranscriptCache.get(sessionId) ??
          state.retainedTranscripts[sessionId] ??
          (state.activeSessionId === sessionId ? state.messages : state.sideChatTranscripts?.[sessionId]);
        if (!current) return;
        runtime.liveSessionTranscripts.add(sessionId);
        runtime.cacheSessionTranscript(sessionId, reconcile(current));
        set((state) => ({
          ...(state.activeSessionId === sessionId ? { messages: reconcile(state.messages) } : {}),
          // Native side-chat children reconcile their optimistic row in the
          // panel projection too; the durable entry is the only canonical row.
          ...(state.sideChatTranscripts?.[sessionId]
            ? {
                sideChatTranscripts: {
                  ...state.sideChatTranscripts,
                  [sessionId]: reconcile(state.sideChatTranscripts[sessionId]),
                },
              }
            : {}),
          retainedTranscripts: state.retainedTranscripts[sessionId]
            ? { ...state.retainedTranscripts, [sessionId]: reconcile(state.retainedTranscripts[sessionId]) }
            : state.retainedTranscripts,
        }));
        return;
      }
      runtime.projectSideChatEvent(envelope);
      if ((event.type === "message_start" || event.type === "message_end") &&
          event.message.role === "user" && !envelope.parentToolCallId && !event.message.sessionMessage) {
        runtime.recordUserActivity(envelope.sessionId, event.message.createdAt);
      }
      if (event.type === "message_end" && event.replacesMessageId) {
        // Exact native stream re-key: the durable SDK entry replaces its own
        // provisional row in the caches a reselect can paint from, while a
        // generic Desktop completion never touches unrelated rows.
        if (get().activeSessionId === envelope.sessionId) {
          const cached = runtime.sessionTranscriptCache.get(envelope.sessionId);
          if (cached) {
            runtime.cacheSessionTranscript(
              envelope.sessionId,
              projectMessageEnd(cached, event),
            );
          }
        }
        if (get().retainedTranscripts[envelope.sessionId]) {
          set((state) => ({
            retainedTranscripts: {
              ...state.retainedTranscripts,
              [envelope.sessionId]: projectMessageEnd(
                state.retainedTranscripts[envelope.sessionId],
                event,
              ),
            },
          }));
        }
      }
      if (
        event.type === "voice_transcript" ||
        event.type === "message_start" ||
        event.type === "message_update" ||
        event.type === "message_end" ||
        event.type === "tool_start" ||
        event.type === "tool_update" ||
        event.type === "tool_end"
      ) {
        runtime.liveSessionTranscripts.add(envelope.sessionId);
      }
      if (event.type === "status") {
        const { modelSwitch: incoming, ...status } = event.status;
        const turnId = status.currentTurnId ?? envelope.turnId;
        if (currentTurnId && turnId && turnId !== currentTurnId && status.activity?.phase !== "starting") return;
        set((state) => {
          const prior = state.agentStatuses[envelope.sessionId]?.modelSwitch;
          const current = prior?.turnId === turnId ? prior : undefined;
          const settled = !!turnId && state.latestTurnResults[envelope.sessionId]?.turnId === turnId;
          const modelSwitch = settled ? undefined : incoming && incoming.turnId === turnId && status.isRunning
            ? mergeModelSwitchStatus(current, incoming) : current;
          return { agentStatuses: { ...state.agentStatuses,
            [envelope.sessionId]: { ...status, ...(turnId ? { currentTurnId: turnId } : {}),
              ...(modelSwitch ? { modelSwitch } : {}) },
          } };
        });
      }
      if (
        event.type === "agent_start" ||
        event.type === "turn_start" ||
        event.type === "compaction_start"
      ) {
        set((state) => ({
          ...(event.type === "agent_start" && envelope.turnId && currentTurnId && envelope.turnId !== currentTurnId
            ? { agentStatuses: withoutRecordKey(state.agentStatuses, envelope.sessionId) } : {}),
          runningSessions: { ...state.runningSessions, [envelope.sessionId]: true },
          requestTurnIds: event.type === "compaction_start" ? state.requestTurnIds : { ...state.requestTurnIds, [envelope.sessionId]: envelope.requestTurnIds },
          sessionOutcomes: withoutRecordKey(
            state.sessionOutcomes,
            envelope.sessionId,
          ),
          latestTurnResults: withoutRecordKey(
            state.latestTurnResults,
            envelope.sessionId,
          ),
        }));
      } else if (event.type === "compaction_end" && event.reason === "manual") {
        // 续发可能已提交，迟到的压缩事件不能把新回合改为空闲。
        if (!get().requestTurnIds[envelope.sessionId]?.length && !runtime.submittedComposerDrafts.has(envelope.sessionId)) {
          set((state) => ({
            runningSessions: { ...state.runningSessions, [envelope.sessionId]: false },
            isRunning: state.activeSessionId === envelope.sessionId ? false : state.isRunning,
          }));
          void flushPendingSessionConfiguration(envelope.sessionId);
        }
        void get().refreshQueuedPrompts(envelope.sessionId);
      } else if (event.type === "agent_end" || event.type === "error") {
        set((state) => ({
          runningSessions: { ...state.runningSessions, [envelope.sessionId]: !!envelope.requestPending },
          requestTurnIds: { ...state.requestTurnIds, [envelope.sessionId]: envelope.requestTurnIds },
          agentStatuses: withoutRecordKey(
            state.agentStatuses,
            envelope.sessionId,
          ),
          pendingPermissions: clearSessionPermissions(
            state.pendingPermissions,
            envelope.sessionId,
            envelope.requestPending,
          ),
          pendingAsks: clearSessionAsks(
            state.pendingAsks,
            envelope.sessionId,
          ),
          askDrafts: dropSessionAskDrafts(
            state.askDrafts,
            state.pendingAsks,
            envelope.sessionId,
          ),
          latestTurnResults:
            envelope.requestPending || (event.type === "error" && event.error.code === "TURN_ABORTED")
              ? withoutRecordKey(state.latestTurnResults, envelope.sessionId)
              : event.type === "agent_end" &&
                  state.latestTurnResults[envelope.sessionId]?.status === "failed"
                ? state.latestTurnResults
                : {
                    ...state.latestTurnResults,
                    [envelope.sessionId]: {
                      status: event.type === "error" ? "failed" : "completed",
                      turnId:
                        envelope.turnId ?? `${envelope.sessionId}:${envelope.ts}`,
                      finishedAt: envelope.ts,
                      ...(event.type === "error"
                        ? { errorCode: event.error.code }
                        : {}),
                    },
                  },
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
        if (event.type === "agent_end") {
          void get().refreshQueuedPrompts(envelope.sessionId);
        }
      }
      if (event.type === "planning_state") {
        runtime.nextPlanSyncGeneration(envelope.sessionId);
        set((state) => {
          const checkpoint = mergePlanCheckpoint(
            state.planCheckpoints[envelope.sessionId],
            { ...event, sessionId: envelope.sessionId },
          );
          const activeProposal =
            event.state === "awaiting_approval" && isPendingPlan(checkpoint)
              ? checkpoint
              : undefined;
          return {
            planningStates: {
              ...state.planningStates,
              [envelope.sessionId]: event.state,
            },
            planCheckpoints: checkpoint
              ? { ...state.planCheckpoints, [envelope.sessionId]: checkpoint }
              : state.planCheckpoints,
            pendingPlans: activeProposal
              ? { ...state.pendingPlans, [envelope.sessionId]: activeProposal }
              : withoutRecordKey(state.pendingPlans, envelope.sessionId),
          };
        });
        projectCheckpointHistory(envelope.sessionId, event.proposal);
        if (event.state === "awaiting_approval") {
          const checkpoint = get().planCheckpoints[envelope.sessionId];
          if (isPendingPlan(checkpoint)) {
            openPlanArtifact(
              checkpoint,
              get().openWorkPanelTabForSession,
              get().pluginViews,
            );
          }
          void get().restorePendingPlan(envelope.sessionId);
          notifyInteractivePrompt(envelope.sessionId, "plan");
        }
        if (event.state !== "awaiting_approval") {
          void get().refreshQueuedPrompts(envelope.sessionId);
        }
      }

      if (event.type === "tool_start") {
        runtime.recordToolStart(event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
          createdAt: new Date(envelope.ts).toISOString(),
          ...(envelope.parentToolCallId
            ? { parentToolCallId: envelope.parentToolCallId }
            : {}),
          ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
          ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        });
      } else if (event.type === "tool_end") {
        // A tool result never opens or activates a work-panel tab: Review is a
        // user-opened surface (panel toggle or New launcher), so an agent edit
        // cannot reveal the panel even in its own session.
        set((state) => {
          const pendingPermissions = removePermissionForToolCall(
            state.pendingPermissions,
            envelope.sessionId,
            event.toolCallId,
          );
          const pendingAsks = removeAskForToolCall(
            state.pendingAsks,
            envelope.sessionId,
            event.toolCallId,
          );
          const askDrafts = dropToolCallAskDrafts(
            state.askDrafts,
            state.pendingAsks,
            envelope.sessionId,
            event.toolCallId,
          );
          return pendingPermissions === state.pendingPermissions &&
            pendingAsks === state.pendingAsks &&
            askDrafts === state.askDrafts
            ? {}
            : { pendingPermissions, pendingAsks, askDrafts };
        });
      }

      if (event.type === "compaction_end" && event.ok && event.mark) {
        const mark = event.mark;
        set((state) => ({
          sessionCompactions: {
            ...state.sessionCompactions,
            [envelope.sessionId]: withCompactionMark(
              state.sessionCompactions[envelope.sessionId],
              {
                ...mark,
                // Usage belongs to the last request; the checkpoint boundary
                // can precede an aborted response or use an internal tool id.
                contextUsageMessageId: [...(state.activeSessionId === envelope.sessionId
                  ? state.messages
                  : runtime.sessionTranscriptCache.get(envelope.sessionId) ?? [])]
                  .reverse().find((message) => !message.parentToolCallId && message.usage)?.id,
              },
            ),
          },
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
      }

      if (event.type === "agent_start" || event.type === "turn_start") {
        useExpertsStore.getState().clearInterruptedForSession(envelope.sessionId);
      }

      if (applySessionExpertOrTaskEvent(envelope)) return;

      if (envelope.sessionId !== get().activeSessionId) {
        runtime.cacheBackgroundTranscriptEvent(envelope);
        if (event.type === "tool_end") {
          runtime.removeToolStart(event.toolCallId);
        }
        if (event.type === "tool_permission_request") {
          set((state) => ({
            pendingPermissions: enqueuePermission(state.pendingPermissions, {
              ...event.request,
            }),
          }));
          notifyInteractivePrompt(envelope.sessionId, "permission", {
            toolName: event.request.toolName,
          });
        } else if (event.type === "asktool_request") {
          set((state) => ({
            pendingAsks: enqueueAsk(state.pendingAsks, event.request),
          }));
          notifyInteractivePrompt(envelope.sessionId, "ask", {
            question: event.request.questions?.[0]?.question,
          });
        } else if (event.type === "agent_end") {
          void get().refreshSessions();
        } else if (event.type === "error") {
          // A running child turn can fail before its first assistant row. The
          // panel is not the visible conversation, so surface it in the child
          // projection and as a toast instead of a silent draft restore.
          const childRows = get().sideChatTranscripts[envelope.sessionId];
          if (get().sideChats[envelope.sessionId] && childRows) {
            const errorRow = assistantErrorMessage(event.error);
            set((state) => ({
              sideChatTranscripts: {
                ...state.sideChatTranscripts,
                [envelope.sessionId]: [
                  ...state.sideChatTranscripts[envelope.sessionId],
                  errorRow,
                ],
              },
            }));
            const cached = runtime.sessionTranscriptCache.get(envelope.sessionId);
            if (cached) {
              runtime.cacheSessionTranscript(envelope.sessionId, [...cached, errorRow]);
            }
            get().showToast(event.error.message, { variant: "error" });
          }
        } else if (event.type === "planning_state") {
          void get().refreshSessions();
        }
        return;
      }

      switch (event.type) {
        case "agent_start":
        case "turn_start":
        case "compaction_start":
          set({ isRunning: true });
          break;
        case "compaction_end":
          if (event.ok) {
            get().showToast(i18n.t("contextCompaction.longThreadWarning"), {
              variant: "warning",
            });
            if (event.fallback) {
              get().showToast(i18n.t("contextCompaction.recovered"), {
                variant: "warning",
              });
            } else if (event.reason === "overflow") {
              get().showToast(i18n.t("contextCompaction.retrying"), {
                variant: "warning",
              });
            } else if (event.reason === "manual") {
              get().showToast(i18n.t("contextCompaction.completed"), {
                variant: "info",
              });
            }
          } else if (event.reason === "manual") {
            const { providerId, modelId } = chatErrorModel(event.error);
            const message = event.error?.message || i18n.t("contextCompaction.failed");
            get().showToast(providerId && modelId ? `${providerId} / ${modelId}: ${message}` : message, {
              variant: "error",
            });
          }
          break;
        case "agent_end": {
          set({ isRunning: !!envelope.requestPending });
          void get().refreshSessions();
          break;
        }
        case "turn_end":
          break;
        case "message_start":
          if (envelope.turnId && !event.message.taskId) {
            event.message.taskId = envelope.turnId;
          }
          set((state) =>
            getSessionMessageSnapshot(state.messages).positions.has(event.message.id)
              ? state
              : { messages: upsertLiveSessionMessage(state.messages, event.message) },
          );
          break;
        case "voice_transcript":
          set((state) => {
            const messages = projectVoiceTranscript(state.messages, event);
            return messages === state.messages ? state : { messages };
          });
          break;
        case "message_update":
          set((state) => {
            const messages = projectMessageUpdate(state.messages, event);
            return messages === state.messages ? state : { messages };
          });
          break;
        case "message_end":
          if (envelope.turnId && !event.message.taskId) {
            event.message.taskId = envelope.turnId;
          }
          set((state) => ({ messages: projectMessageEnd(state.messages, event) }));
          break;
        case "tool_start":
          set((state) => ({
            messages: [
              ...state.messages,
              {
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
              },
            ],
          }));
          break;
        case "tool_update":
          if (event.partialResult === undefined) break;
          set((state) => {
            const indices = getSessionToolMessagePositions(state.messages, event.toolCallId)
              .filter((index) => state.messages[index].toolStatus === "running");
            if (indices.length === 0) return state;
            const content = typeof event.partialResult === "string"
              ? event.partialResult
              : formatToolValue(event.partialResult);
            const messages = state.messages.slice();
            for (const index of indices) {
              messages[index] = { ...messages[index], content, toolResult: event.partialResult };
            }
            return { messages: registerSessionMessageReplacements(state.messages, messages, indices) };
          });
          break;
        case "tool_end":
          set((state) => {
            const toolStart = runtime.getToolStart(event.toolCallId);
            runtime.removeToolStart(event.toolCallId);
            const completedAt = new Date(envelope.ts).toISOString();
            const existing = state.messages.some(
              (message) => message.toolCallId === event.toolCallId,
            );
            const completed = {
              id: event.toolCallId,
              ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
              role: "tool" as const,
              ...(envelope.turnId ? { taskId: envelope.turnId } : {}),
              content: toolResultText(event.result, 2),
              createdAt: toolStart?.createdAt ?? completedAt,
              toolCallId: event.toolCallId,
              ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
              ...(toolStart ? { toolArgs: toolStart.args } : {}),
              ...(toolStart?.parentToolCallId
                ? { parentToolCallId: toolStart.parentToolCallId }
                : {}),
              ...(toolStart?.nestedParentToolCallId ? { nestedParentToolCallId: toolStart.nestedParentToolCallId } : {}),
              ...(toolStart?.agentName ? { agentName: toolStart.agentName } : {}),
              toolCompletedAt: completedAt,
              toolDurationMs: toolStart
                ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
                : 0,
              toolStatus: event.isError ? ("error" as const) : ("success" as const),
              toolResult: event.result,
              ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
              status: "complete" as const,
              isError: event.isError,
            } satisfies UiMessage;
            return {
              messages: existing
                ? state.messages.map((message) =>
                    message.toolCallId === event.toolCallId
                      ? {
                          ...message,
                          ...completed,
                          toolName: message.toolName ?? completed.toolName,
                          ...(completed.taskId || message.taskId ? { taskId: completed.taskId ?? message.taskId } : {}),
                          toolArgs: message.toolArgs ?? completed.toolArgs,
                          createdAt: message.createdAt || completed.createdAt,
                        }
                      : message,
                  )
                : [...state.messages, completed],
            };
          });
          break;
        case "tool_permission_request":
          set((state) => ({
            pendingPermissions: enqueuePermission(state.pendingPermissions, {
              ...event.request,
            }),
          }));
          notifyInteractivePrompt(envelope.sessionId, "permission", {
            toolName: event.request.toolName,
          });
          break;
        case "asktool_request":
          set((state) => ({
            pendingAsks: enqueueAsk(state.pendingAsks, event.request),
          }));
          notifyInteractivePrompt(envelope.sessionId, "ask", {
            question: event.request.questions?.[0]?.question,
          });
          break;
        case "error": {
          const aborted = event.error.code === "TURN_ABORTED";
          set((state) => {
            const last = state.messages[state.messages.length - 1];
            const hasErrorMessage =
              last?.role === "assistant" &&
              (last.status === "error" || last.isError === true);
            const messages = settleTranscriptAfterError(state.messages, aborted);
            return {
              isRunning: !!envelope.requestPending,
              error: null,
              errorCode: null,
              errorRetriable: null,
              messages:
                aborted || hasErrorMessage
                  ? messages
                  : [...messages, assistantErrorMessage(event.error)],
            };
          });
          break;
        }
        default:
          break;
      }
    },
  };
}
