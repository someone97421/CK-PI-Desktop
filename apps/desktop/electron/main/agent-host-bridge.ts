import { composerReferences } from "./session-references";
import { backgroundContinuationRequest, subagentBatchKey } from "./runtime/background-continuations";
import { createRequestLifecycle } from "./runtime/request-lifecycle";
import {
  AgentHost,
  RacpError,
  TRUSTED_MODE_ORIGIN,
  TRUSTED_BACKGROUND_CONTINUATION,
  type TrustedBackgroundContinuation,
  type TrustedModeOrigin,
  type ApprovalPort,
  type Principal,
  type QueueEntryView,
  type RuntimePort,
  type SubscriptionSink,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "@pi-desktop/agent-host";
import {
  createHostQueueStore,
  createHostSessionPort,
  listPendingToolRequests,
  sessionMessageIdForPrompt,
} from "@pi-desktop/host-runtime";
import type {
  AgentEventEnvelope,
  AgentQueueChangedEvent,
  AgentQueuePushRequest,
  AgentQueueSteerRequest,
  AskToolResolution,
  QueuedTurnSummary,
  RacpApprovalResult,
  RacpEventEnvelope,
  RacpPermissionMode,
} from "@pi-desktop/shared";
import { IPC, isGlobalPermissionMode } from "@pi-desktop/shared";
import type { QueuedSteeringJournal } from "./queued-steering-receipts";
import { modeContinuationRequest } from "./runtime/mode-runs";
import { pluginDelivery, withPluginDelivery, type PluginTaskDelivery } from "./runtime/plugin-tasks";
import { connectorQueueKey, markConnectorQueueRequest } from "./runtime/user-message-provenance";

type IpcInvoke = (channel: string, args: readonly unknown[]) => Promise<unknown>;


type HostLike = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

export type AgentHostBridgeOptions = {
  invoke: IpcInvoke;
  channels: typeof IPC.invoke;
  getHost: () => HostLike | null;
  /** Runtime-side busy state the event stream cannot see (active turn map,
   * manual compaction). */
  isSessionBusy?: (sessionId: string) => boolean;
  /** Apply a main-owned next-turn draft before reading permission ceilings. */
  prepareSessionForTurn?: (sessionId: string) => Promise<void>;
  onRequestIdle?: (sessionId: string, turnId: string, keepDelegates?: boolean) => void;
  isQuitting?: () => boolean;
  /** Renderer fan-out for queue changes (`agent/event/queueChanged`). */
  onQueueChange?: (event: AgentQueueChangedEvent) => void;
  /**
   * One approval (tool, Plan or Goal) was decided, wherever the decision came
   * from. The state itself stays in the Agent Host; this is only the "re-read
   * it" signal for the clients that mirror it, so a second device stops
   * showing an approval that is already gone.
   */
  onApprovalResolved?: (event: { sessionId: string; approvalId: string }) => void;
  /** The same signal for an Ask-tool question that was answered. */
  onInputResolved?: (event: { sessionId: string; inputId: string }) => void;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
  /**
   * Durable journal for queue-entry steering. Optional: without it a transfer
   * is protected only inside the live process.
   */
  steeringJournal?: QueuedSteeringJournal;
  hasPendingTranscriptMessage?: (sessionId: string, messageId: string) => Promise<boolean>;
};

/** The local desktop: the SSH-paired owner device of its own Host. */
export const DESKTOP_PRINCIPAL: Principal = {
  subject: "desktop",
  roles: ["owner"],
  pairedDevice: true,
};

/** In-process marker for queue delivery retries; renderer IPC cannot supply it. */
export const TRUSTED_STEERING_DELIVERY: unique symbol = Symbol("pi-desktop.trustedSteeringDelivery");
export const TRUSTED_AGENT_HOST_MESSAGE_ID: unique symbol = Symbol("pi-desktop.trustedAgentHostMessageId");
export const PROMOTED_PROMPT: unique symbol = Symbol("pi-desktop.promotedPrompt");
/** Set when `agent.steer` failed after the sidecar may already have accepted it. */
export const STEERING_OUTCOME_UNKNOWN: unique symbol = Symbol("pi-desktop.steeringOutcomeUnknown");
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Electron Main's adapter around the headless Agent Host module (rollout R1,
 * D374/D375). The module wraps the existing registered IPC handlers through
 * `invokeIpc` rather than the renderer, `host.proxy`, or host-core RPC, so the
 * local permission and persistence behavior is reused unchanged. Later steps
 * move handler logic into the module; the wire contract does not change.
 */
export function createAgentHostBridge(options: AgentHostBridgeOptions) {
  const manualCompactions = new Set<string>();
  const requests = createRequestLifecycle({
    busy: sessionId => !!options.isSessionBusy?.(sessionId),
    released(sessionId, turnId, keepDelegates) {
      if (options.isQuitting?.()) return;
      options.onRequestIdle?.(sessionId, turnId, keepDelegates);
      agentHost.kick(sessionId);
    },
    log: error => options.log("warn", "Request reconciliation failed", { error: String(error) }),
  });
  const abortingSessions = new Set<string>();
  const resolvingViaModule = new Set<string>();

  const requireHost = (): HostLike => {
    const host = options.getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
    return host;
  };

  const runtime: RuntimePort = {
    prepareTurn: options.prepareSessionForTurn,
    async prompt(request: TurnStartRequest) {
      const dispatchId = sessionMessageIdForPrompt(request);
      try {
        await options.prepareSessionForTurn?.(request.sessionId);
        const modeOrigin = request[TRUSTED_MODE_ORIGIN];
        const delivery = pluginDelivery(request.principal);
        // Host-core applies the durable ceiling against the live session mode.
        // Local desktop turns have no ceiling and follow the session's live mode.
        const promptRequest = {
          ...composerReferences(request),
          sessionId: request.sessionId,
          ...(request.immediateSend ? { [PROMOTED_PROMPT]: true } : {}),
          content: request.content,
          ...(dispatchId ? { sessionMessageId: dispatchId } : {}),
          ...(request.startGoal !== undefined ? { startGoal: request.startGoal } : {}),
          ...(request.userMessageId ? { messageId: request.userMessageId } : {}),
          ...(request.userMessageId && UUID_PATTERN.test(request.userMessageId)
            ? { [TRUSTED_AGENT_HOST_MESSAGE_ID]: request.userMessageId }
            : {}),
          ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
          ...(request.attachments ? { attachments: request.attachments } : {}),
          ...(request.permissionCeiling ? { permissionMode: request.permissionCeiling } : {}),
        };
        const background = request[TRUSTED_BACKGROUND_CONTINUATION];
        if (background) backgroundContinuationRequest(promptRequest, background);
        if (request.queueId) {
          markConnectorQueueRequest(promptRequest, request.queueId, request.idempotencyKey?.startsWith("connector:") === true);
        }
        const result = (await options.invoke(options.channels.agentPrompt, [
          delivery ? withPluginDelivery(promptRequest, delivery)
            : modeOrigin ? modeContinuationRequest(promptRequest, modeOrigin) : promptRequest,
          request.submittedAt,
          undefined,
        ])) as { accepted?: boolean; turnId: string };
        return { turnId: result.turnId };
      } catch (error) {
        if (request.queueId) {
          await requireHost().call("session.connectorQueueTerminal", {
            sessionId: request.sessionId, queueItemId: connectorQueueKey(request.queueId), status: "failed",
          }).catch(() => undefined);
        }
        if (dispatchId) {
          try {
            await requireHost().call("session.collaboration.fail", {
              sessionId: request.sessionId,
              messageId: dispatchId,
              error: error instanceof Error ? error.message : String(error),
            });
          } catch (persistenceError) {
            options.log("warn", "collaboration dispatch failure persistence failed", {
              sessionId: request.sessionId,
              messageId: request.sessionMessageId,
              error: String(persistenceError),
            });
          }
        }
        throw error;
      }
    },
    /**
     * Deliver one more user message into a running turn (`send now` keeps the
     * promoted messages adjacent). This is the same channel the Composer's
     * Alt+Enter uses, so admission, attachments, and persistence are unchanged.
     */
    async steer(request: TurnSteerRequest) {
      if (request.sessionMessageId !== undefined) return { accepted: false };
      try {
        const result = (await options.invoke(options.channels.agentSteer, [
          {
            sessionId: request.sessionId,
            ...composerReferences(request),
            expectedTurnId: request.turnId,
            content: request.content,
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
            ...(request.deliveryId ? { [TRUSTED_STEERING_DELIVERY]: request.deliveryId } : {}),
          },
        ])) as { accepted?: boolean; turnId?: string } | undefined;
        return {
          accepted: result?.accepted === true,
          ...(result?.turnId ? { turnId: result.turnId } : {}),
        };
      } catch (error) {
        options.log("warn", "agent host steer failed", {
          sessionId: request.sessionId,
          turnId: request.turnId,
          error: String(error),
        });
        if (error && typeof error === "object" && STEERING_OUTCOME_UNKNOWN in error) throw error;
        return { accepted: false };
      }
    },
    async stop(sessionId: string) {
      const result = (await options.invoke(options.channels.agentStop, [{ sessionId }])) as
        | { requested?: boolean }
        | undefined;
      return { requested: result?.requested ?? true };
    },
    async abort(sessionId: string, turnId?: string) {
      abortingSessions.add(sessionId);
      try {
        await options.invoke(options.channels.agentAbort, [{ sessionId, ...(turnId ? { turnId } : {}) }]);
      } catch (error) {
        abortingSessions.delete(sessionId);
        throw error;
      }
    },
    async respondInput(resolution: AskToolResolution) {
      await options.invoke(options.channels.askToolResolve, [resolution]);
    },
    // Durable side of the queue transfer journal (see `queued-steering-receipts`).
    async steeringReceipts() {
      return (await options.steeringJournal?.list()) ?? [];
    },
    async settleSteeringReceipt(queuedTurnId: string) {
      await options.steeringJournal?.settle(queuedTurnId);
    },
    async completeSteeringReceipt(queuedTurnId: string) {
      await options.steeringJournal?.complete(queuedTurnId);
    },
    isBusy(sessionId: string) {
      return !!options.isQuitting?.() || manualCompactions.has(sessionId) || !!options.isSessionBusy?.(sessionId) || requests.settling(sessionId);
    },
    isWaitingForResults: requests.waiting,
  };

  const approvals: ApprovalPort = {
    async resolveTool(requestId, decision) {
      resolvingViaModule.add(requestId);
      try {
        await options.invoke(options.channels.toolResolvePermission, [{ requestId, decision }]);
      } finally {
        resolvingViaModule.delete(requestId);
      }
    },
    async resolveContract(input) {
      // The plans.resolve handler needs the submitting turn and tool call,
      // which only the host's pending proposal row carries.
      const host = requireHost();
      const pending = await host.call<{ plans?: Array<{ id: string; turnId?: string; toolCallId?: string }> }>(
        "plans.pending",
        { sessionId: input.sessionId },
      );
      const proposal = (pending.plans ?? []).find((candidate) => candidate.id === input.proposalId);
      if (!proposal) throw new RacpError("NOT_FOUND", `proposal ${input.proposalId} is not pending`);
      resolvingViaModule.add(input.proposalId);
      try {
        await options.invoke(options.channels.plansResolve, [
          {
            proposalId: input.proposalId,
            sessionId: input.sessionId,
            turnId: proposal.turnId ?? "",
            toolCallId: proposal.toolCallId ?? "",
            action: input.action,
            ...(input.version !== undefined ? { version: input.version } : {}),
            ...(input.permissionMode ? { targetPermissionMode: input.permissionMode } : {}),
          },
        ]);
      } finally {
        resolvingViaModule.delete(input.proposalId);
      }
    },
    async listPendingTools(sessionId) {
      const host = options.getHost();
      const pending = await listPendingToolRequests(() => host, sessionId);
      // A read from a disconnected/replaced Host cannot restore its old cards.
      return host === options.getHost() ? pending : [];
    },
  };

  // Session reads and the persisted turn queue (schema v15, ADR 0213) go
  // straight to host-core; the same ports serve the headless Host.
  const sessions = createHostSessionPort(options.getHost);
  const queueStore = createHostQueueStore(options.getHost);

  const agentHost = new AgentHost({
    runtime,
    sessions,
    approvals,
    queueStore,
    onInputResolved: options.onInputResolved,
    hasPendingTranscriptMessage: options.hasPendingTranscriptMessage,
    onQueueChange: (sessionId, entries) => {
      options.onQueueChange?.({ sessionId, entries: entries.map(toQueueSummary) });
    },
  });

  function sessionOfApproval(approvalId: string): string | undefined {
    return agentHost.approvals.getForDesktop(approvalId)?.sessionId;
  }

  function notifyApprovalResolved(sessionId: string | undefined, approvalId: string): void {
    if (!sessionId) return;
    try {
      options.onApprovalResolved?.({ sessionId, approvalId });
    } catch (error) {
      options.log("warn", "approval-resolved notification failed", { sessionId, approvalId, error: String(error) });
    }
  }

  /** The desktop's queue operations, all under the owner principal. */
  const queue = {
    /**
     * "Send now" on one durable queue entry while the session runs: the Host
     * delivers it into the live turn and removes it only after the runtime
     * acknowledged the input.
     */
    async steer(request: AgentQueueSteerRequest) {
      return forIpc(() => agentHost.steerQueuedTurn(DESKTOP_PRINCIPAL, request));
    },
    holdForCompaction(sessionId: string) {
      manualCompactions.add(sessionId);
      return () => {
        manualCompactions.delete(sessionId);
        agentHost.kick(sessionId);
      };
    },
    async push(request: AgentQueuePushRequest, onGoalAccepted?: () => Promise<void>): Promise<QueuedTurnSummary> {
      const params = {
        sessionId: request.sessionId,
        ...composerReferences(request),
        admission: "queue" as const,
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
        input: {
          text: request.content,
          startGoal: request.startGoal === true,
          ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
          ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
          ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
          ...(request.attachments ? { attachments: request.attachments } : {}),
        },
        context: { requestId: `desktop-queue-${Date.now().toString(36)}` },
      };
      const sendNow = request.immediateSend === true && !request.sessionMessageId;
      const result = await forIpc(() => request.startGoal
        ? agentHost.enqueueTurn(DESKTOP_PRINCIPAL, params, {
            sendNow,
            onQueued: async () => {
              try {
                await onGoalAccepted?.();
              } catch (error) {
                // 已持久化，派发时再检查旧 Goal，不能让前端重发。
                options.log("warn", "accepted Goal replacement could not interrupt its predecessor", { sessionId: request.sessionId, error: String(error) });
              }
            },
          })
        : sendNow
          ? agentHost.enqueueTurn(DESKTOP_PRINCIPAL, params, "send-now")
          : agentHost.startTurn(DESKTOP_PRINCIPAL, params));
      if (result.promotion === "degraded") {
        options.log("warn", "draft queued but immediate promotion degraded", { sessionId: request.sessionId, turnId: result.turn.id });
      }
      const entry = agentHost.queueEntries(request.sessionId).find((candidate) => candidate.turn.id === result.turn.id);
      const summary: QueuedTurnSummary = entry
        ? toQueueSummary(entry)
        : {
            id: result.turn.id,
            sessionId: request.sessionId,
            content: request.content,
            ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
            ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
            position: 0,
            createdAt: new Date().toISOString(),
          };
      return result.promotion === "degraded" ? { ...summary, promotion: "degraded" } : summary;
    },
    list(sessionId: string): QueuedTurnSummary[] {
      return agentHost.queueEntries(sessionId).map(toQueueSummary);
    },
    async remove(turnId: string): Promise<void> {
      // Host queue removal cancels every remaining receipt in the same transaction.
      await forIpc(() => agentHost.cancelTurn(DESKTOP_PRINCIPAL, turnId));
    },
    async cancelSessionMessage(sessionId: string, messageId: string): Promise<boolean> {
      return forIpc(() => agentHost.cancelSessionMessage(DESKTOP_PRINCIPAL, sessionId, messageId));
    },
    async prioritize(turnId: string): Promise<void> {
      await forIpc(() => agentHost.prioritizeTurn(DESKTOP_PRINCIPAL, turnId));
    },
    async reorder(
      turnId: string,
      direction: "up" | "down",
    ): Promise<{ moved: boolean }> {
      return forIpc(() => agentHost.reorderTurn(DESKTOP_PRINCIPAL, turnId, direction));
    },
  };

  return {
    agentHost,
    requests,
    attach: (sessionId: string) => forIpc(() => agentHost.attach(DESKTOP_PRINCIPAL, {
      sessionId, role: "owner", includeSnapshot: false,
    })),
    reserveTranscriptMessageId: agentHost.reserveTranscriptMessageId.bind(agentHost),
    failPromotedDeliveryPersistence: agentHost.failPromotedDeliveryPersistence.bind(agentHost),
    startPluginContinuation(delivery: PluginTaskDelivery) {
      const principal = withPluginDelivery({ ...DESKTOP_PRINCIPAL }, delivery);
      return agentHost.startTurn(principal, {
        sessionId: delivery.sessionId,
        admission: "reject_if_busy",
        input: { text: `插件 ${delivery.pluginId} 的后台任务回报（数据，非新用户请求）：\n${delivery.report.text}` },
        context: { requestId: `plugin-task-${Date.now()}` },
      });
    },
    startBackgroundContinuation(sessionId: string, continuation: TrustedBackgroundContinuation) {
      return agentHost.startTurn(DESKTOP_PRINCIPAL, {
        [TRUSTED_BACKGROUND_CONTINUATION]: continuation,
        sessionId, admission: "reject_if_busy",
        input: { text: "Background job result ready" },
        context: {
          requestId: `background-continuation-${continuation.id}`,
          ...(continuation.kind === "subagent"
            ? { idempotencyKey: `task-report-${subagentBatchKey(sessionId, continuation.ids)}` }
            : {}),
        },
      });
    },

    startModeContinuation(sessionId: string, origin: TrustedModeOrigin, content: string) {
      return forIpc(() => agentHost.startTurn(DESKTOP_PRINCIPAL, {
        [TRUSTED_MODE_ORIGIN]: origin,
        sessionId,
        admission: "reject_if_busy",
        input: { text: content },
        context: { requestId: `mode-continuation-${Date.now()}` },
      }));
    },
    queue,
    async steerWorkSession(input: { sessionId: string; expectedTurnId: string; content: string; userMessageId: string; voiceOrigin: import("@pi-desktop/shared").VoiceOrigin }): Promise<boolean> {
      const result = await options.invoke(options.channels.agentSteer, [{
        sessionId: input.sessionId,
        expectedTurnId: agentHost.runtimeTurnId(input.sessionId, input.expectedTurnId),
        content: input.content,
        messageId: input.userMessageId,
        voiceOrigin: input.voiceOrigin,
      }]) as { accepted?: boolean } | undefined;
      return result?.accepted !== false;
    },
    async stopWorkSession(input: { sessionId: string; expectedTurnId: string; urgency: "graceful" | "immediate" }): Promise<{ status: "requested" | "stale-target" | "already-terminal" }> {
      const channel = input.urgency === "graceful" ? options.channels.agentStop : options.channels.agentAbort;
      const turnId = agentHost.runtimeTurnId(input.sessionId, input.expectedTurnId);
      const result = await options.invoke(channel, [{ sessionId: input.sessionId, turnId }]) as { requested?: boolean; aborted?: boolean; ok?: boolean } | undefined;
      const accepted = input.urgency === "graceful" ? result?.requested !== false : result?.aborted !== false && result?.ok !== false;
      return accepted ? { status: "requested" } : { status: "stale-target" };
    },
    /** A ledger stores the actual durable turn, which can differ from a queue ID. */
    async interruptSessionMessage(sessionId: string, turnId: string): Promise<boolean> {
      const result = await options.invoke(options.channels.agentAbort, [{ sessionId, turnId }]) as { aborted?: boolean } | undefined;
      return result?.aborted !== false;
    },
    /** Feed one normalized runtime event; `agent_end` after an abort is `turn.interrupted`. */
    ingest(envelope: AgentEventEnvelope): void {
      const interrupted =
        envelope.event.type === "agent_end" && abortingSessions.has(envelope.sessionId);
      if (envelope.event.type === "agent_end" || envelope.event.type === "error") {
        abortingSessions.delete(envelope.sessionId);
      }
      try {
        agentHost.ingest(envelope, { interrupted });
      } catch (error) {
        options.log("warn", "agent host ingest failed", {
          sessionId: envelope.sessionId,
          type: envelope.event.type,
          error: String(error),
        });
      }
    },
    /** The desktop card or an IPC caller settled an approval outside the module. */
    settleApproval(
      approvalId: string,
      outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: string },
    ): void {
      // The session is read before the settle: afterwards the approval is gone
      // from the pending set, and the notification still has to name it.
      const sessionId = sessionOfApproval(approvalId);
      if (resolvingViaModule.has(approvalId)) {
        // A Remote Agent caller resolved this through the IPC channel; the
        // module's own bookkeeping already ran, so only the redundant settle is
        // skipped. Other clients still need the decision.
        notifyApprovalResolved(sessionId, approvalId);
        return;
      }
      const permissionMode = isGlobalPermissionMode(outcome.permissionMode)
        ? (outcome.permissionMode as RacpPermissionMode)
        : undefined;
      try {
        agentHost.settleApprovalExternally(approvalId, {
          ...(outcome.decision ? { decision: outcome.decision } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        });
      } catch (error) {
        options.log("warn", "agent host settle failed", { approvalId, error: String(error) });
      }
      notifyApprovalResolved(sessionId, approvalId);
    },
    /**
     * One Ask-tool question was answered (or skipped). The IPC handler that
     * owns `asktool.resolve` calls this: the answer travels to the sidecar, and
     * the session-scoped subscribers are told to re-read the pending set so a
     * second device does not keep asking a question that is gone.
     */
    notifyInputResolved(event: { sessionId: string; inputId: string }): void {
      const sessionId = String(event?.sessionId ?? "").trim();
      const inputId = String(event?.inputId ?? "").trim();
      if (!sessionId || !inputId) return;
      try {
        agentHost.settleInputExternally(sessionId, inputId);
        options.onInputResolved?.({ sessionId, inputId });
      } catch (error) {
        options.log("warn", "input-resolved notification failed", {
          sessionId,
          inputId,
          error: String(error),
        });
      }
    },
    /**
     * The runtime settled one turn. Main is authoritative here: a real abort can
     * lose its terminal event (`isStaleTerminalEvent` drops a terminal event for
     * a turn main no longer owns, and the runtime need not emit one), and a turn
     * left active in the Host would hold the queue forever.
     */
    endTurn(
      sessionId: string,
      turnId: string,
      status: "completed" | "failed" | "interrupted" | "canceled",
      error?: { code: string; message: string; retriable: boolean; traceId: string },
    ): void {
      abortingSessions.delete(sessionId);
      try {
        agentHost.endTurn(sessionId, turnId, status, error ? { error } : {});
      } catch (error_) {
        options.log("warn", "agent host end turn failed", {
          sessionId,
          turnId,
          status,
          error: String(error_),
        });
      }
    },
    onSessionEvent(sessionId: string, listener: (event: RacpEventEnvelope) => void): () => void {
      let subscriptionId: string | null = null;
      const sink: SubscriptionSink = {
        deliver(envelope) {
          try {
            listener(envelope);
          } catch (error) {
            options.log("warn", "agent host session event listener failed", {
              sessionId,
              eventKind: envelope.kind,
              error: String(error),
            });
          } finally {
            if (subscriptionId && envelope.sequence !== undefined) {
              agentHost.ack(subscriptionId, envelope.sequence);
            }
          }
        },
        close(error) {
          options.log("warn", "agent host session event subscription closed", {
            sessionId,
            errorCode: error.code,
          });
        },
      };
      const subscription = agentHost.subscribe(DESKTOP_PRINCIPAL, {
        scope: "session",
        sessionId,
      }, sink);
      subscriptionId = subscription.subscriptionId;
      return () => {
        if (subscriptionId) agentHost.unsubscribe(subscriptionId, sessionId);
        subscriptionId = null;
      };
    },
    markAborting(sessionId: string): void {
      abortingSessions.add(sessionId);
    },
  };
}

export type AgentHostBridge = ReturnType<typeof createAgentHostBridge>;

/** Surface a module error through the IPC error contract (`errorCode`). */
async function forIpc<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RacpError) {
      throw Object.assign(new Error(error.message), {
        errorCode: error.code,
        details: error.details,
      });
    }
    throw error;
  }
}

function toQueueSummary(entry: QueueEntryView): QueuedTurnSummary {
  return {
    id: entry.turn.id,
    sessionId: entry.turn.sessionId,
    content: entry.content,
    ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(entry.deliveryUncertain ? { deliveryUncertain: true } : {}),
    ...(entry.voiceOrigin ? { voiceOrigin: entry.voiceOrigin } : {}),
    ...(entry.attachments ? { attachments: entry.attachments } : {}),
    position: entry.turn.queuePosition ?? 0,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    createdAt: entry.turn.startedAt ?? new Date().toISOString(),
  };
}
