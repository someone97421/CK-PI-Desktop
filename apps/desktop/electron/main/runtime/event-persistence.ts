import { createHash } from "node:crypto";
import { usageForEvent, ownsUsageTurn, applyMessageUpdate, tagMessageToolLineage, toolCallLineage, toolResultText, type AgentEventEnvelope, type UiMessage } from "@pi-desktop/shared";
import type { FinishTurn } from "./plans";
import type { RuntimeState } from "./context";
import type { InflightCheckpointer } from "@pi-desktop/host-runtime";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { SessionCoordination } from "./session-coordination";

export type EventPersistenceDependencies = {
  runtimeState: RuntimeState;
  steeringReplies: Set<string>;
  /** Host-verified completion notice turns awaiting their first settled reply. */
  completionNoticeTurns: Set<string>;
  activeTurns: Map<string, string>;
  activeToolCalls: Map<string, any>;
  activeToolCallKey: (sessionId: string, toolCallId: string) => string;
  approvedExecutionIdsBySession: Map<string, string>;
  approvedExecutionTurns: Map<string, any>;
  pendingExecutionFinishes: Map<string, any>;
  planSubmissionTurnIds: Set<string>;
  planSubmissionTurnKey: (sessionId: string, turnId: string) => string;
  inflightCheckpointer: InflightCheckpointer;
  persistenceOutbox: PersistenceOutbox;
  addActiveTurnUsage: (sessionId: string, usage: any) => void;
  logger: Logger;
  finishTurn: FinishTurn;
  /**
   * Terminal identity, shared with the event fan-out. Persistence is a separate
   * call, so a stale terminal event must be blocked here as well: the caller
   * returning early does not stop this function from running.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  /** Per-session turn history and rewrite fence shared with transcript IPC. */
  transcriptRewrite: Pick<
    SessionCoordination,
    "beginTranscriptRewrite" | "deferTranscriptEvent" | "isStaleTranscriptEvent"
  >;
  finishApprovedExecution: (...args: any[]) => Promise<void>;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
};

export function createEventPersistence({
  runtimeState,
  steeringReplies,
  completionNoticeTurns,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  approvedExecutionIdsBySession,
  approvedExecutionTurns,
  pendingExecutionFinishes,
  planSubmissionTurnIds,
  planSubmissionTurnKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage,
  logger,
  finishTurn,
  isStaleTerminalEvent,
  transcriptRewrite,
  finishApprovedExecution,
  emitAgentEvent,
}: EventPersistenceDependencies): {
  subagentTagged: (message: UiMessage, envelope: AgentEventEnvelope) => UiMessage;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  persistInterruptionMessage: (sessionId: string, turnId: string, message: UiMessage) => Promise<void>;
  beginTranscriptRewrite: (sessionId: string) => {
    commit: () => void;
    rollback: () => void;
  };
  flush: () => Promise<void>;
} {
  const inflightSnapshots = new Map<string, UiMessage>();
  const pendingWrites = new Set<Promise<void>>();
  function trackWrite(write: Promise<void>): void {
    pendingWrites.add(write);
    void write.then(
      () => pendingWrites.delete(write),
      () => pendingWrites.delete(write),
    );
  }
  async function flush(): Promise<void> {
    while (pendingWrites.size > 0) {
      await Promise.allSettled([...pendingWrites]);
    }
  }

  async function persistInterruptionMessage(sessionId: string, turnId: string, message: UiMessage): Promise<void> {
    inflightSnapshots.delete(sessionId);
    completionNoticeTurns.delete(turnId);
    const host = runtimeState.host;
    if (host?.isAvailable()) {
      try {
        // A queued prompt appends directly to the Host, so the crash card
        // needs its own acknowledgement before turn finalization releases it.
        await host.call("session.appendMessage", { sessionId, turnId, message });
        return;
      } catch (error) {
        logger.app("persistence", "warn", "interruption message append failed", {
          sessionId, data: String(error),
        });
      }
    }
    await persistenceOutbox.enqueue({
      key: `message:${sessionId}:${message.id}`,
      sessionId, turnId, message,
    }, () => runtimeState.host);
  }

  function beginTranscriptRewrite(sessionId: string) {
    const lease = transcriptRewrite.beginTranscriptRewrite(sessionId);
    let settled = false;
    return {
      commit(): void {
        if (settled) return;
        settled = true;
        lease.commit();
      },
      rollback(): void {
        if (settled) return;
        settled = true;
        for (const envelope of lease.rollback()) {
          try {
            persistAgentEvent(envelope);
          } catch (error) {
            logger.app("persistence", "warn", "transcript rewrite event replay failed", {
              sessionId,
              data: String(error),
            });
          }
        }
      },
    };
  }
function subagentTagged(message: UiMessage, envelope: AgentEventEnvelope): UiMessage {
  return tagMessageToolLineage(message, envelope);
}


function persistAgentEvent(envelope: AgentEventEnvelope): UiMessage | undefined {
  const event = envelope.event;
  if (transcriptRewrite.deferTranscriptEvent(envelope)) return;
  const activeTurnId = activeTurns.get(envelope.sessionId);
  if (transcriptRewrite.isStaleTranscriptEvent(envelope, activeTurnId)) {
    if (envelope.turnId) completionNoticeTurns.delete(envelope.turnId);
    return;
  }
  const turnId = envelope.turnId ?? activeTurnId;
  if (event.type === "voice_transcript") {
    if (!event.complete || !event.text) return;
    const { messageId, ref, text } = event;
    void persistenceOutbox.enqueue({
      key: `voice:${envelope.sessionId}:${messageId}:${ref}`,
      sessionId: envelope.sessionId, turnId,
      voice: { messageId, ref, voiceTranscript: { text, source: "native" } },
    }, () => runtimeState.host).catch((error: unknown) => {
      logger.app("persistence", "warn", "录音转写保存失败", { sessionId: envelope.sessionId, data: String(error) });
    });
    return;
  }
  const taskId = envelope.turnId ?? ("message" in event ? event.message.taskId : undefined);
  const usage = usageForEvent(envelope);
  if (usage) {
    const activeTurnId = activeTurns.get(envelope.sessionId);
    if (ownsUsageTurn(envelope, activeTurnId)) addActiveTurnUsage(envelope.sessionId, usage);
    const usageTurnId = envelope.turnId ?? activeTurnId;
    if (usageTurnId && (usage.operationId || usage.operations?.length)) {
      void persistenceOutbox.enqueue({
        key: `usage:${envelope.sessionId}:${usageTurnId}:${createHash("sha256").update(JSON.stringify(usage)).digest("hex")}`,
        sessionId: envelope.sessionId, turnId: usageTurnId, usage,
      }, () => runtimeState.host).catch((error: unknown) => {
        logger.app("persistence", "warn", "usage enqueue failed", { sessionId: envelope.sessionId, data: String(error) });
      });
    }
  }
  const executionId = (() => {
    const candidate = approvedExecutionIdsBySession.get(envelope.sessionId);
    if (!candidate) return undefined;
    if (pendingExecutionFinishes.get(candidate)?.status === "interrupted") {
      return undefined;
    }
    const executionTurn = approvedExecutionTurns.get(candidate);
    return executionTurn?.turnId === (envelope.turnId || turnId)
      ? candidate
      : undefined;
  })();
  if (
    event.type === "planning_state" &&
    event.state === "awaiting_approval" &&
    (envelope.turnId || turnId)
  ) {
    planSubmissionTurnIds.add(
      planSubmissionTurnKey(envelope.sessionId, envelope.turnId || turnId!),
    );
  }
  if (
    event.type === "message_start" &&
    event.message.role === "assistant" &&
    !envelope.parentToolCallId
  ) {
    inflightSnapshots.set(envelope.sessionId, event.message);
  }
  if (event.type === "message_update" && event.message.role === "assistant") {
    // Checkpoint only the session's own reply (D299). Delegate rows stream in
    // parallel with the parent's and would thrash a per-session checkpoint;
    // their loss on a crash is bounded to the Task call's activity.
    if (!envelope.parentToolCallId) {
      const message = applyMessageUpdate(
        inflightSnapshots.get(envelope.sessionId),
        event,
      );
      inflightSnapshots.set(envelope.sessionId, message);
      inflightCheckpointer.observe({
        sessionId: envelope.sessionId,
        turnId: envelope.turnId ?? turnId,
        message,
      });
    }
    return;
  }
  if (event.type === "tool_start") {
    activeToolCalls.set(activeToolCallKey(envelope.sessionId, event.toolCallId), {
      toolName: event.toolName,
      args: event.args,
      createdAt: new Date(envelope.ts).toISOString(),
      turnId: envelope.turnId ?? turnId,
      ...toolCallLineage(envelope),
    });
    if (
      (event.toolName === "SubmitPlan" || event.toolName === "SubmitGoal") &&
      (envelope.turnId || turnId)
    ) {
      planSubmissionTurnIds.add(
        planSubmissionTurnKey(envelope.sessionId, envelope.turnId || turnId!),
      );
    }
  }
  if (event.type === "error") {
    // Async provider failures must close the durable turn / scheduled run the
    // same way agent_end does; otherwise they stay 'running' in the DB.
    logger.app("session", "error", "agent turn failed", {
      sessionId: envelope.sessionId,
      code: event.error.code,
      data: {
        message: event.error.message,
        retriable: event.error.retriable,
        details: event.error.details,
      },
    });
    // The event fan-out blocks a stale terminal event from Agent Host and the
    // renderer, but persistence is a separate call: without this check the
    // finalizer below would still settle a turn this event does not own.
    if (isStaleTerminalEvent(envelope)) return;
    completionNoticeTurns.delete(envelope.turnId ?? turnId ?? "");
    const turnFinalization = finishTurn(
      envelope.sessionId,
      event.error.code === "TURN_ABORTED" ? "aborted" : "error",
      event.error.code,
      { turnId: envelope.turnId ?? "" },
    );
    trackWrite(turnFinalization
      .then(() =>
        executionId
          ? finishApprovedExecution(executionId, "interrupted", event.error.code)
          : undefined,
      )
      .catch((error: unknown) => {
        logger.app("persistence", "warn", "turn finalization failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        });
      }));
    return;
  }
  if (event.type === "agent_end") {
    // A late terminal event must not close a newer turn.
    if (isStaleTerminalEvent(envelope)) return;
    completionNoticeTurns.delete(envelope.turnId ?? turnId ?? "");
    const turnFinalization = finishTurn(envelope.sessionId, "completed", undefined, {
      turnId: envelope.turnId ?? "",
    });
    // The finalizer's promise can reject — its body attempts the durable end and
    // its release handler no longer swallows a throwing body — so the chain is
    // observed even when no approved execution follows this turn.
    trackWrite(turnFinalization
      .then(() =>
        executionId ? finishApprovedExecution(executionId, "completed") : undefined,
      )
      .catch((error: unknown) => {
        logger.app("persistence", "warn", "turn finalization failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        });
      }));
    // 更新当前分叉的归档引用；分叉起点可能早于本轮提问。
    trackWrite((async () => {
      try {
        if (!runtimeState.host) return;
        // The turn's final assistant message may still be in the outbox. Archive
        // a branch that is missing it and the answer is missing from the restored
        // branch forever, so drain first and skip the archive if the host cannot
        // take the writes right now. The yield lets a message_end enqueued in
        // this same event-loop turn reach the queue before it is measured.
        await new Promise<void>((resolve) => setImmediate(resolve));
        for (let attempt = 0; attempt < 3 && persistenceOutbox.size(envelope.sessionId) > 0; attempt += 1) {
          await persistenceOutbox.flushSession(envelope.sessionId, () => runtimeState.host);
        }
        if (persistenceOutbox.size(envelope.sessionId) > 0) {
          logger.app("persistence", "warn", "skipped regenerate branch archive", {
            sessionId: envelope.sessionId,
            data: { pending: persistenceOutbox.size(envelope.sessionId) },
          });
          return;
        }
        // One host call does the read, the archive and the pager stamp under the
        // RPC lock. The read-modify-write this replaced raced the append above
        // and wrote a stale transcript back over the final message.
        const saved = await runtimeState.host.call<{
          saved?: { root?: UiMessage } | null
        }>("session.saveActiveRevision", { sessionId: envelope.sessionId });
        const root = saved.saved?.root;
        if (!root) return;
        // This acknowledges a pager stamp on an existing user row. A terminal
        // message event would append an older root outside the loaded window.
        emitAgentEvent({
          sessionId: envelope.sessionId,
          ts: Date.now(),
          event: { type: "user_message_persisted", optimisticMessageId: root.id, message: root },
        } satisfies AgentEventEnvelope);
      } catch (error) {
        logger.app("persistence", "warn", "save active regenerate branch failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        });
      }
    })());
    return;
  }
  if (event.type === "message_end" && event.message.role === "user" && !envelope.parentToolCallId) {
    // Accepted user steering revokes the silent completion-notice exception.
    const messageTurnId = envelope.turnId ?? turnId;
    if (event.message.steering && messageTurnId) completionNoticeTurns.delete(messageTurnId);
    // Reserve the current reply before persisting input accepted during its stream.
    const preceding = event.precedingAssistant?.role === "assistant"
      ? event.precedingAssistant : undefined;
    if (preceding) steeringReplies.add(preceding.id);
    for (const message of [preceding, event.message]) {
      if (!message) continue;
      const append = {
        key: `message:${envelope.sessionId}:${message.id}`,
        sessionId: envelope.sessionId,
        // 将事件的任务归属一并落盘，重载后仍按当前轮引导分组。
        message: { ...message, ...(taskId ? { taskId } : {}) },
        turnId: envelope.turnId ?? turnId,
      };
      const steering = message === event.message && event.message.steering;
      const write = steering
        ? persistenceOutbox.enqueueAndConfirm(append, () => runtimeState.host)
        : persistenceOutbox.enqueue(append, () => runtimeState.host);
      if (steering) {
        trackWrite(write.then(() => emitAgentEvent({
          ...envelope,
          event: { type: "user_message_persisted", optimisticMessageId: message.id, message: append.message },
        })));
      }
      void write.catch((error) => {
        const bridge = runtimeState.agentHostBridge;
        if (steering && bridge) {
          // 退避补写可能在失败处理取得会话锁前就已完成；登记后再对账一次，避免错过唤醒。
          void bridge.failPromotedDeliveryPersistence(envelope.sessionId, message.id)
            .then(() => bridge.agentHost.retryPendingQueueAttachment(envelope.sessionId))
            .catch((cause) => {
              logger.app("persistence", "warn", "steering reconciliation failed", {
                sessionId: envelope.sessionId, data: String(cause),
              });
            });
        }
        logger.app("persistence", "warn", "steering transcript enqueue failed", {
          sessionId: envelope.sessionId, data: String(error),
        });
      });
    }
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    // Checkpoint the finished snapshot before the outbox append (D327).
    // Settling first dropped the last interval of text, and endTurn used to
    // delete the host file while the final row was still queued.
    if (!envelope.parentToolCallId) {
      const sessionId = envelope.sessionId;
      inflightSnapshots.delete(sessionId);
      const finalId = event.message.id;
      inflightCheckpointer.observe({
        sessionId,
        turnId: envelope.turnId ?? turnId,
        message: event.message,
      });
      void inflightCheckpointer.flush(sessionId).finally(() => {
        inflightCheckpointer.settleIf(sessionId, finalId);
      });
    }
    // Empty assistant bubbles are dropped by default so provider retries do
    // not grow the transcript. Keep structured failures and tool-call rows
    // durable, plus rows reserved by accepted steering, the first completed
    // reply to a Host-verified completion notice (D446), tracked by turn ID,
    // and call-only replies whose function calls carry provider signatures
    // that a rebuilt runtime must replay (#1972).
    const empty =
      !(event.message.content || "").trim() &&
      !(event.message.thinking || "").trim();
    const carriesTool =
      Boolean(event.message.toolName) || Boolean(event.message.toolCallId);
    const reservedForSteering = steeringReplies.delete(event.message.id);
    const messageTurnId = envelope.turnId ?? turnId;
    const isCompletionNoticeReply =
      !envelope.parentToolCallId &&
      event.message.status === "complete" &&
      messageTurnId !== undefined &&
      completionNoticeTurns.delete(messageTurnId);
    if (
      empty && !carriesTool && !event.message.error && !reservedForSteering &&
      !isCompletionNoticeReply && !event.message.providerReplay && !event.message.usage &&
      !event.message.responseDurationMs && !event.message.responseOutputTokens
    ) {
      return;
    }
    void persistenceOutbox
      .enqueue(
        {
          key: `message:${envelope.sessionId}:${event.message.id}`,
          sessionId: envelope.sessionId,
          message: {
            ...subagentTagged(event.message, envelope),
            ...(taskId ? { taskId } : {}),
          },
          turnId: envelope.turnId ?? turnId,
        },
        () => runtimeState.host,
      )
      .catch((e) =>
        logger.app("persistence", "warn", "assistant message persistence enqueue failed", {
          sessionId: envelope.sessionId,
          data: String(e),
        }),
      );
  }
  // Runtime settlement refreshes the original Task row through the existing
  // full-message event; persist it as well as updating the live renderer.
  if (event.type === "message_end" && event.message.role === "tool") {
    void persistenceOutbox
      .enqueue(
        {
          key: `message:${envelope.sessionId}:${event.message.id}`,
          sessionId: envelope.sessionId,
          message: {
            ...subagentTagged(event.message, envelope),
            ...(taskId ? { taskId } : {}),
          },
          turnId: envelope.turnId ?? turnId,
        },
        () => runtimeState.host,
      )
      .catch((error) =>
        logger.app("persistence", "warn", "tool snapshot persistence enqueue failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        }),
      );
  }
  if (event.type === "tool_end") {
    const key = activeToolCallKey(envelope.sessionId, event.toolCallId);
    const started = activeToolCalls.get(key);
    activeToolCalls.delete(key);
    const message: UiMessage = {
      id: event.toolCallId,
      role: "tool",
      ...(taskId || started?.turnId ? { taskId: taskId ?? started.turnId } : {}),
      content: toolResultText(event.result),
      createdAt: started?.createdAt ?? new Date(envelope.ts).toISOString(),
      toolCallId: event.toolCallId,
      toolName: started?.toolName,
      toolArgs: started?.args,
      toolStatus: event.isError ? "error" : "success",
      toolResult: event.result,
      ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
      toolCompletedAt: new Date(envelope.ts).toISOString(),
      toolDurationMs: started
        ? Math.max(0, envelope.ts - Date.parse(started.createdAt))
        : undefined,
      isError: event.isError,
      status: "complete",
      ...toolCallLineage(started ?? {}, envelope),
    };
    void persistenceOutbox
      .enqueue(
        {
          key: `message:${envelope.sessionId}:${event.toolCallId}`,
          sessionId: envelope.sessionId,
          message,
          // A late tool_end belongs to the turn that started the tool, even if
          // another prompt has already opened a newer turn for this session.
          turnId: started?.turnId ?? envelope.turnId ?? turnId,
        },
        () => runtimeState.host,
      )
      .catch((e) =>
        logger.app("persistence", "warn", "tool message persistence enqueue failed", {
          sessionId: envelope.sessionId,
          toolCallId: (event as any).toolCallId,
          data: String(e),
        }),
      );
    return message;
  }
}
  return { subagentTagged, persistAgentEvent, persistInterruptionMessage, beginTranscriptRewrite, flush };
}
