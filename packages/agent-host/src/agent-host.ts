import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentPromptAttachment,
  AgentStatus,
  AskToolRequest,
  PlanningStateEvent,
  RacpApprovalRequest,
  RacpApprovalResponse,
  RacpApprovalResult,
  RacpCursor,
  RacpInputRequest,
  RacpInputResponse,
  RacpItemSummary,
  RacpItemType,
  RacpLimits,
  RacpOperation,
  RacpPermissionMode,
  RacpPlanningState,
  RacpPolicy,
  RacpRequestContext,
  RacpRole,
  RacpSession,
  RacpSessionSnapshot,
  RacpSessionStatus,
  RacpTurn,
  RacpTurnAdmission,
  UiMessage,
  VoiceOrigin,
} from "@pi-desktop/shared";
import {
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  applyMessageUpdate,
  askToolOptionLabel,
  deltaStreamPayloadFits,
  racpKindForAgentEvent,
  rolesAllowOperation,
} from "@pi-desktop/shared";

import { ApprovalBroker, type ApprovalPort, type HostPendingToolApproval } from "./approvals.js";
import { racpError } from "./errors.js";
import { EventHub, type SubscribeParams, type SubscribeResult, type SubscriptionSink } from "./event-log.js";
import {
  TRUSTED_MODE_ORIGIN,
  type TrustedModeOrigin,
  MemoryQueueStore,
  RandomIds,
  SystemClock,
  type Clock,
  type IdSource,
  type Principal,
  type QueueReorderDirection,
  type QueueStore,
  type QueuedTurnRecord,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type SteeringReceiptView,
} from "./ports.js";
import { TRUSTED_LAN_WEBUI_TURN, turnPermissionPolicy } from "./turn-permissions.js";
import { hashInput, TurnQueue } from "./turn-queue.js";
export { hashInput } from "./turn-queue.js";
import { findActiveTurn, isActive, isTerminal, type TurnRecord } from "./turn-state.js";

export type AgentHostOptions = {
  runtime: RuntimePort;
  sessions: SessionPort;
  approvals: ApprovalPort;
  queueStore?: QueueStore;
  clock?: Clock;
  ids?: IdSource;
  limits?: Partial<RacpLimits>;
  policy?: Partial<RacpPolicy>;
  /** Lifetime for approvals raised while no remote subscriber is attached. */
  localApprovalLifetimeMs?: number;
  /** Whether Host policy lets remote approvers grant `allow-session`. */
  allowRemoteSessionGrants?: boolean;
  /** Bound on the transcript page in a snapshot. */
  snapshotItems?: number;
  /** Called after any change to a session's queue, with the new entries. */
  onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  onInputResolved?: (event: { sessionId: string; inputId: string }) => void;
};

/** A queued turn together with the prompt it will send. */
export type QueueEntryView = {
  turn: RacpTurn;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  /** Set only for promoted entries; entries are already in delivery order. */
  priority?: number;
};

export type StartTurnParams = {
  /** In-process only; a Host-started mode run continuation never queues. */
  [TRUSTED_MODE_ORIGIN]?: TrustedModeOrigin;
  [TRUSTED_LAN_WEBUI_TURN]?: true;
  sessionId: string;
  idempotencyKey?: string;
  admission?: RacpTurnAdmission;
  input: {
    text: string;
    startGoal?: boolean;
    attachments?: AgentPromptAttachment[];
    sessionMessageId?: string;
    /** Client-chosen id for the durable user row (D288). */
    userMessageId?: string;
    voiceOrigin?: VoiceOrigin;
  };
  context: RacpRequestContext;
};

export type StartTurnResult = { accepted: true; turn: RacpTurn; cursor: RacpCursor };

export type AgentWorkSnapshot = {
  sessionId: string;
  mode: "agent" | "plan" | "goal";
  state: "idle" | "running" | "waiting-permission" | "waiting-input" | "finalizing";
  activeTurnId?: string;
  activeTurnStatus?: RacpTurn["status"];
  queue: Array<{ queueEntryId: string; position: number }>;
  revision: number;
};

export type AttachParams = {
  sessionId: string;
  role?: RacpRole;
  after?: RacpCursor;
  includeSnapshot?: boolean;
};

export type AttachResult = {
  session: RacpSession;
  role: RacpRole;
  replayComplete: boolean;
  resyncReason?: "epoch" | "evicted" | "ahead";
  snapshot?: RacpSessionSnapshot;
};

type SessionState = {
  id: string;
  revision: number;
  status: RacpSessionStatus;
  planningState: RacpPlanningState;
  permissionMode: RacpPermissionMode;
  activeTurnId?: string;
  compacting?: boolean;
  turns: Map<string, TurnRecord>;
  activeItems: Map<string, RacpItemSummary>;
  pendingInputs: Map<string, { request: RacpInputRequest; original: AskToolRequest }>;
  /** True while at least one remote subscriber is attached. */
  remoteSubscribers: number;
};

type IdempotencyEntry = { turnId: string; inputHash: string; sessionId: string; userMessageId?: string; voiceOrigin?: VoiceOrigin };

/** One queue entry whose steering outcome is still being proven. */
type SteeringTransfer = {
  sessionId: string;
  expectedTurnId: string;
  messageId: string;
  accepted?: { accepted: boolean; turnId: string };
};

const MAX_IDEMPOTENCY_ENTRIES = 2000;
const MAX_TURNS_PER_SESSION = 200;

/**
 * The headless Agent Host module (rollout R1, D374/D375). It owns session
 * and turn admission, the per-session turn queue, the approval broker, the
 * in-memory event log with epochs, and the snapshot builder, and it has no
 * Electron dependency. Desktop IPC, the local MCP control plane, RACP, and
 * the messaging integration are callers of this one object.
 */
export class AgentHost {
  // Process-local quarantine: neither the drain nor a repeated request may
  // replay an input whose runtime acknowledgement or durable deletion is
  // uncertain. A session with an entry here is paused for queue mutations.
  private readonly steeringTransfers = new Map<string, SteeringTransfer>();
  /** Durable transfer journal mirrored from the runtime (see `ports.ts`). */
  private readonly steeringReceipts = new Map<string, SteeringReceiptView>();
  readonly hub: EventHub;
  readonly queue: TurnQueue;
  readonly approvals: ApprovalBroker;
  readonly limits: RacpLimits;
  readonly policy: RacpPolicy;

  private readonly runtime: RuntimePort;
  private readonly sessions: SessionPort;
  private readonly clock: Clock;
  private readonly ids: IdSource;
  private readonly localApprovalLifetimeMs: number;
  private readonly allowRemoteSessionGrants: boolean;
  private readonly snapshotItems: number;
  private readonly onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  private readonly onInputResolved?: AgentHostOptions["onInputResolved"];
  private readonly states = new Map<string, SessionState>();
  private readonly turnIndex = new Map<string, string>();
  private readonly runtimeAliases = new Map<string, string>();
  /** The dequeued turn whose runtime prompt acknowledgement is still pending. */
  private readonly startingQueuedTurns = new Map<string, TurnRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private readonly draining = new Set<string>();
  /** A pass that arrived while one was running: the queue must be looked at again. */
  private readonly drainPending = new Set<string>();
  private readonly admissions = new Map<string, Promise<void>>();

  constructor(options: AgentHostOptions) {
    this.runtime = options.runtime;
    this.sessions = options.sessions;
    this.clock = options.clock ?? new SystemClock();
    this.ids = options.ids ?? new RandomIds();
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    this.policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
    this.localApprovalLifetimeMs = options.localApprovalLifetimeMs ?? 120_000;
    this.allowRemoteSessionGrants = options.allowRemoteSessionGrants ?? false;
    this.snapshotItems = options.snapshotItems ?? 50;
    this.onQueueChange = options.onQueueChange;
    this.onInputResolved = options.onInputResolved;
    this.hub = new EventHub({ clock: this.clock, ids: this.ids, limits: this.limits });
    this.queue = new TurnQueue(options.queueStore ?? new MemoryQueueStore(), this.limits.maxQueuedTurnsPerSession);
    this.approvals = new ApprovalBroker(options.approvals, this.clock);
  }

  /** Restore persisted queue records; every restored session starts held. */
  async start(): Promise<void> {
    await this.queue.restore();
  }

  // -------------------------------------------------------------------------
  // Ingest from the runtime / Electron Main
  // -------------------------------------------------------------------------

  /**
   * Feed one normalized runtime event. `interrupted` says the Host recorded
   * the turn as aborted or stopped, so `agent_end` becomes `turn.interrupted`.
   */
  ingest(envelope: AgentEventEnvelope, meta: { interrupted?: boolean } = {}): void {
    const state = this.state(envelope.sessionId);
    const event = envelope.event;
    const turnId = envelope.turnId ? this.resolveTurnId(state, envelope.turnId) : state.activeTurnId;
    const mapping = racpKindForAgentEvent(event.type, { interrupted: meta.interrupted });
    const meta2 = {
      turnId,
      parentToolCallId: envelope.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId,
      agentName: envelope.agentName,
    };

    switch (event.type) {
      case "agent_start": {
        const turn = this.ensureTurn(state, turnId ?? envelope.turnId ?? this.ids.next("turn"));
        turn.status = "running";
        turn.startedAt = turn.startedAt ?? new Date(envelope.ts).toISOString();
        state.activeTurnId = turn.id;
        state.status = "running";
        this.emit(state, mapping.kind, { event }, { ...meta2, turnId: turn.id });
        return;
      }
      case "agent_end":
      case "error": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (event.type === "error" && (!turn || !isActive(turn.status))) {
          // A non-terminal provider error is diagnostic only.
          this.emit(state, "turn.activity", { event }, meta2);
          return;
        }
        this.closeTurn(state, turn, {
          status: event.type === "error" ? "failed" : meta.interrupted ? "interrupted" : "completed",
          endedAt: new Date(envelope.ts).toISOString(),
          ...(event.type === "error"
            ? {
                error: {
                  code: event.error.code,
                  message: event.error.message,
                  retriable: event.error.retriable ?? false,
                  traceId: event.error.traceId ?? "",
                },
              }
            : {}),
          kind: mapping.kind,
          payload: { event },
          meta: meta2,
        });
        return;
      }
      case "message_start":
      case "tool_start":
      case "compaction_start": {
        const item = this.itemFromEvent(event, envelope, turnId, "streaming", mapping.itemType!);
        state.activeItems.set(item.id, item);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        return;
      }
      case "message_update":
      case "tool_update": {
        const itemId = event.type === "message_update" ? event.message.id : event.toolCallId;
        const item = state.activeItems.get(itemId);
        if (item) {
          item.content =
            event.type === "message_update"
              ? applyMessageUpdate(item.content as UiMessage | undefined, event)
              : { ...(item.content as object), partialResult: event.partialResult };
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId, event }, meta2);
        return;
      }
      case "user_message_persisted": {
        const optimistic = state.activeItems.get(event.optimisticMessageId);
        if (!optimistic || optimistic.turnId !== turnId ||
            (optimistic.content as UiMessage)?.role !== "user" || event.message.role !== "user") return;
        state.activeItems.delete(event.optimisticMessageId);
        this.emit(state, mapping.kind, { itemType: "message", itemId: event.message.id, event }, meta2);
        return;
      }
      case "message_end":
      case "tool_end":
      case "compaction_end": {
        const item = this.itemFromEvent(event, envelope, turnId, "completed", mapping.itemType!);
        state.activeItems.delete(item.id);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        if (event.type === "tool_end") {
          for (const [inputId, entry] of state.pendingInputs) {
            if (entry.original.toolCallId !== event.toolCallId) continue;
            this.settleInputExternally(state.id, inputId, "runtime");
            try {
              this.onInputResolved?.({ sessionId: state.id, inputId });
            } catch { /* Subscribers cannot hold a completed tool open. */ }
          }
        }
        // A manual compaction occupies the runtime without a turn; let the
        // queue run once it ends.
        if (event.type === "compaction_end") void this.drain(state.id);
        return;
      }
      case "tool_permission_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_approval";
        state.status = "waiting_permission";
        const approval = this.approvals.fromToolPermission(event.request, {
          turnId: turn?.id ?? turnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
          allowSession: this.allowRemoteSessionGrants,
        });
        this.emit(state, "approval.requested", approval, meta2);
        return;
      }
      case "asktool_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_input";
        const request = this.inputFromAsktool(event.request, state, turn?.id ?? turnId ?? "", envelope);
        state.pendingInputs.set(request.id, { request, original: event.request });
        this.emit(state, "input.requested", request, meta2);
        return;
      }
      case "planning_state": {
        const planning: PlanningStateEvent = { ...event, sessionId: state.id };
        state.planningState = planning.state;
        const approval = this.approvals.fromPlanningState(planning, {
          turnId: turnId ?? state.activeTurnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
        });
        this.emit(state, "session.changed", { event: planning }, meta2);
        if (approval) this.emit(state, "approval.requested", approval, meta2);
        this.emitHostSessionChanged(state);
        if (planning.state !== "awaiting_approval") void this.drain(state.id);
        return;
      }
      case "status": {
        const wasCompacting = state.compacting;
        if (!envelope.parentToolCallId) {
          state.compacting = event.status.activity?.phase === "compacting";
        }
        this.applyStatus(state, event.status);
        this.emit(state, "turn.activity", { event }, meta2);
        // compaction_end precedes runtime cleanup; resume only after its status leaves compaction.
        if (wasCompacting && !state.compacting) void this.drain(state.id);
        return;
      }
      case "usage":
      case "turn_start":
      case "turn_end":
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`unhandled agent event ${String((exhaustive as { type?: string }).type)}`);
      }
    }
  }

  /** The local desktop settled an approval through its own card. */
  settleApprovalExternally(
    approvalId: string,
    outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: RacpPermissionMode; status?: RacpApprovalResult["status"] },
  ): RacpApprovalResult | null {
    const request = this.approvals.getForDesktop(approvalId);
    if (!request) return null;
    const state = this.state(request.sessionId);
    const result = this.approvals.settle(approvalId, {
      status: outcome.status ?? "resolved",
      decision: outcome.decision,
      permissionMode: outcome.permissionMode,
      revision: state.revision + 1,
    });
    this.afterApproval(state, request.turnId);
    this.emit(state, "approval.resolved", result, { turnId: request.turnId });
    return result;
  }

  /** Announce a session the local user created, renamed, or archived. */
  publishSessionChange(kind: "session.created" | "session.changed" | "session.archived", summary: SessionSummary): void {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    if (summary.planningState) state.planningState = summary.planningState;
    if (kind !== "session.created") this.emit(state, "session.changed", { session: summary }, {});
    this.hub.publish({ scope: "host", sessionId: summary.id, revision: state.revision, kind, payload: { session: summary } });
  }

  // -------------------------------------------------------------------------
  // RACP operations
  // -------------------------------------------------------------------------

  async attach(principal: Principal, params: AttachParams): Promise<AttachResult> {
    this.requireRole(principal, "session/attach");
    const summary = await this.requireSession(params.sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    await this.syncPendingApprovals(state);
    const role = params.role ?? highestRole(principal.roles);
    if (!principal.roles.includes(role) && !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", `principal does not hold the ${role} role`);
    }
    if (role === "controller" || role === "owner") {
      this.queue.resume(state.id);
      void this.drain(state.id);
    }
    const decision = this.hub.stream(state.id).replay(params.after);
    const replayComplete = decision.status !== "resync";
    const result: AttachResult = {
      session: this.toRacpSession(summary, state),
      role,
      replayComplete,
      ...(decision.status === "resync" ? { resyncReason: decision.reason } : {}),
    };
    if (params.includeSnapshot !== false) result.snapshot = await this.snapshot(state.id, summary);
    return result;
  }

  subscribe(principal: Principal, params: SubscribeParams, sink: SubscriptionSink): SubscribeResult {
    this.requireRole(principal, "events/subscribe");
    if (params.scope === "session") {
      const state = this.state(requireSessionId(params.sessionId));
      state.remoteSubscribers += 1;
      const wrapped: SubscriptionSink = {
        deliver: (envelope) => sink.deliver(envelope),
        close: (error, cursor) => {
          state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
          sink.close(error, cursor);
        },
      };
      return this.hub.subscribe(params, wrapped);
    }
    return this.hub.subscribe(params, sink);
  }

  unsubscribe(subscriptionId: string, sessionId?: string): boolean {
    const removed = this.hub.unsubscribe(subscriptionId);
    if (removed && sessionId) {
      const state = this.state(sessionId);
      state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
    }
    return removed;
  }

  ack(subscriptionId: string, sequence: number): void {
    this.hub.ack(subscriptionId, sequence);
  }

  async startTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    return this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params));
  }

  /** Append to the shared Host queue even when no turn is currently running. */
  async enqueueTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    return this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params, true));
  }

  private async startTurnAdmitted(
    principal: Principal,
    params: StartTurnParams,
    forceQueue = false,
  ): Promise<StartTurnResult> {
    let summary = await this.requireSession(params.sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const inputHash = hashInput(params.input);
    const idempotencyKey = params.idempotencyKey ?? params.context.idempotencyKey;
    if (idempotencyKey) {
      const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
      if (remembered) {
        if (remembered.inputHash !== inputHash) {
          throw racpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input");
        }
        const turn = state.turns.get(remembered.turnId);
        if (turn) return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
      }
    }
    const expected = params.context.expectedRevision;
    if (typeof expected === "number" && expected !== state.revision) {
      throw racpError("CONFLICT", "expected session revision is stale", {
        details: { expectedRevision: expected, revision: state.revision },
      });
    }
    if (this.runtime.prepareTurn) {
      await this.runtime.prepareTurn(params.sessionId);
      summary = await this.requireSession(params.sessionId);
      state.permissionMode = summary.permissionMode;
    }
    const { effectivePermissionMode, permissionCeiling } = turnPermissionPolicy(
      summary.permissionMode, this.policy, principal,
      summary.mode === "agent" && params[TRUSTED_LAN_WEBUI_TURN] === true,
    );
    const admission: RacpTurnAdmission = forceQueue ? "queue" : params.admission ?? "reject_if_busy";
    const busy = this.isBusy(state);
    const modeOrigin = params[TRUSTED_MODE_ORIGIN];
    if (modeOrigin && (busy || forceQueue)) {
      // Queued user input goes first; its turn continues the run when it ends.
      throw racpError("AGENT_BUSY", "the session already has an active or queued turn");
    }
    let turn: TurnRecord;
    if (busy || forceQueue) {
      if (admission === "reject_if_busy") {
        throw racpError("AGENT_BUSY", "the session already has an active turn");
      }
      const record: QueuedTurnRecord = {
        id: this.ids.next("turn"),
        sessionId: state.id,
        principalSubject: principal.subject,
        content: params.input.text,
        ...(params.input.startGoal ? { startGoal: true } : {}),
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(permissionCeiling ? { permissionCeiling } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        inputHash,
        createdAt: this.clock.now(),
      };
      const position = await this.queue.push(record);
      turn = this.ensureTurn(state, record.id);
      turn.status = "queued";
      turn.admission = "queue";
      turn.queuePosition = position;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.permissionCeiling = permissionCeiling;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.notifyQueue(state.id);
    } else {
      const started = await this.runtime.prompt({
        ...(modeOrigin ? { [TRUSTED_MODE_ORIGIN]: modeOrigin } : {}),
        sessionId: state.id,
        content: params.input.text,
        ...(params.input.startGoal === undefined ? {} : { startGoal: params.input.startGoal }),
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(permissionCeiling ? { permissionCeiling } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        principal,
      });
      turn = this.ensureTurn(state, started.turnId);
      if (!isActive(turn.status)) turn.status = "running";
      turn.admission = admission;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.permissionCeiling = permissionCeiling;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      state.activeTurnId = turn.id;
      state.status = "running";
    }
    if (idempotencyKey) this.rememberIdempotency(`${principal.subject}|${idempotencyKey}`, {
      turnId: turn.id, inputHash, sessionId: state.id,
      ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
      ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
    });
    return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
  }

  getTurn(turnId: string): RacpTurn {
    const state = this.stateForTurn(turnId);
    return this.toRacpTurn(state, state.turns.get(turnId)!);
  }

  /** Resolve a logical work turn for runtime IPC and persisted transcript lookup. */
  runtimeTurnId(sessionId: string, turnId: string): string {
    const state = this.stateForTurn(turnId);
    if (state.id !== sessionId) throw racpError("NOT_FOUND", `turn ${turnId} is unknown in session ${sessionId}`);
    return state.turns.get(turnId)!.runtimeTurnId ?? turnId;
  }

  /** Read-only, session-scoped reconciliation for an already issued request key. */
  lookupTurnByIdempotency(
    principal: Principal,
    request: {
      sessionId: string;
      idempotencyKey: string;
      userMessageId: string;
      voiceOrigin: { callId: string; operationId: string };
    },
  ): RacpTurn | undefined {
    this.requireRole(principal, "turn/get");
    const { sessionId, idempotencyKey, userMessageId, voiceOrigin } = request;
    if (!sessionId.trim() || !idempotencyKey.trim() || !userMessageId.trim()) return undefined;
    const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
    const rememberedMatches = remembered?.sessionId === sessionId &&
      remembered.userMessageId === userMessageId &&
      remembered.voiceOrigin?.callId === voiceOrigin.callId &&
      remembered.voiceOrigin.operationId === voiceOrigin.operationId;
    const queued = this.queue.list(sessionId).find((record) =>
      record.principalSubject === principal.subject &&
      record.idempotencyKey === idempotencyKey &&
      record.userMessageId === userMessageId &&
      record.voiceOrigin?.callId === voiceOrigin.callId &&
      record.voiceOrigin.operationId === voiceOrigin.operationId,
    );
    const turnId = rememberedMatches ? remembered.turnId : queued?.id;
    if (!turnId) return undefined;
    const state = this.states.get(sessionId);
    const turn = state?.turns.get(turnId);
    if (state && turn?.sessionId === sessionId) return this.toRacpTurn(state, turn);
    if (queued?.id === turnId) {
      return {
        id: queued.id,
        sessionId: queued.sessionId,
        status: "queued",
        admission: "queue",
        effectivePermissionMode: queued.effectivePermissionMode,
        ...(queued.idempotencyKey ? { idempotencyKey: queued.idempotencyKey } : {}),
      };
    }
    return undefined;
  }

  /** Capture the current Host-owned turn identity synchronously at ingress. */
  observeWorkTarget(sessionId: string): { activeTurnId: string | null } {
    return { activeTurnId: findActiveTurn(this.states.get(sessionId))?.id ?? null };
  }

  /** Read live work state without loading transcript history or message text. */
  async workSnapshot(sessionId: string): Promise<AgentWorkSnapshot> {
    const summary = await this.requireSession(sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const active = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    const queue = this.queue.list(state.id).map((record, index) => ({ queueEntryId: record.id, position: index + 1 }));
    const pendingApprovals = this.approvals.list(sessionId).length > 0;
    const pendingInputs = state.pendingInputs.size > 0;
    const activeStatus = active?.status;
    const workState: AgentWorkSnapshot["state"] = pendingApprovals || activeStatus === "waiting_approval"
      ? "waiting-permission"
      : pendingInputs || activeStatus === "waiting_input"
        ? "waiting-input"
        : activeStatus !== undefined && isActive(activeStatus)
          ? "running"
          : "idle";
    return {
      sessionId: state.id,
      mode: summary.mode,
      state: workState,
      ...(active ? { activeTurnId: active.id, activeTurnStatus: active.status } : {}),
      queue,
      revision: state.revision,
    };
  }

  async stopTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/stop");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.withAdmission(state.id, () => this.cancelQueued(state, turn));
    if (isActive(turn.status)) await this.runtime.stop(state.id);
    return this.toRacpTurn(state, turn);
  }

  async interruptTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/interrupt");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.withAdmission(state.id, () => this.cancelQueued(state, turn));
    if (isActive(turn.status)) await this.runtime.abort(state.id, turn.runtimeTurnId ?? turn.id);
    return this.toRacpTurn(state, turn);
  }

  async cancelTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/cancel");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status !== "queued") {
      if (turn.status === "canceled") return this.toRacpTurn(state, turn);
      throw racpError("CONFLICT", "only a queued turn can be canceled");
    }
    return this.withAdmission(state.id, () => this.cancelQueued(state, turn));
  }

  /** Remove a collaboration delivery from both the live and durable queue. */
  async cancelSessionMessage(principal: Principal, sessionId: string, messageId: string): Promise<boolean> {
    this.requireRole(principal, "turn/cancel");
    return this.withAdmission(sessionId, async () => {
      const record = this.queue.list(sessionId).find((entry) => entry.sessionMessageId === messageId);
      if (!record) return false;
      const state = this.state(sessionId);
      await this.cancelQueued(state, this.ensureTurn(state, record.id));
      return true;
    });
  }

  /** Reconcile Host-updated receipt previews without releasing a restored queue. */
  async refreshDeliveries(sessionId: string): Promise<void> {
    await this.withAdmission(sessionId, async () => {
      const { changed, removed } = await this.queue.refreshDeliveries(sessionId);
      const state = this.state(sessionId);
      for (const entry of removed) {
        // Host already removed this ledger entry. Its cancellation is independent
        // of a separate queued input whose steering receipt is unresolved.
        const turn = this.ensureTurn(state, entry.id);
        if (turn.status !== "queued") continue;
        turn.status = "canceled";
        turn.queuePosition = undefined;
        turn.endedAt = new Date(this.clock.now()).toISOString();
        this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      }
      if (removed.length) this.renumberQueue(state);
      if (changed) this.notifyQueue(sessionId);
    });
  }

  /** Promote a queued turn to the end of its session's priority block ("send now"). */
  async prioritizeTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    return this.withAdmission(state.id, async () => {
      await this.refreshSteeringReceipts();
      await this.recoverAcceptedTransfers(state.id);
      this.assertQueueNotTransferring(state.id);
      const turn = state.turns.get(turnId)!;
      if (turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be prioritized");
      }
      if (!(await this.queue.promote(state.id, turn.id))) {
        throw racpError("CONFLICT", "the turn is already prioritized");
      }
      this.afterQueueMove(state, turn.id);
      return this.toRacpTurn(state, turn);
    });
  }

  /**
   * "Send now" on one durable queue entry while its session is running:
   * deliver the entry into the turn that is already live instead of stopping
   * it and waiting for the boundary (fork restore of 6820b56).
   *
   * The transfer is quarantined while its outcome is unknown. Neither the
   * queue drain nor a second request may consume or replay that input, and the
   * entry is only removed after the runtime acknowledged it, so a failed
   * delivery keeps the message exactly where it was.
   */
  async steerQueuedTurn(
    principal: Principal,
    request: { sessionId: string; queuedTurnId: string; expectedTurnId: string },
  ): Promise<{ accepted: boolean; turnId: string }> {
    this.requireRole(principal, "turn/prioritize");
    return this.withAdmission(request.sessionId, async () => {
      const { sessionId, queuedTurnId, expectedTurnId } = request;
      const state = this.stateForTurn(queuedTurnId);
      if (state.id !== sessionId || !expectedTurnId) {
        throw racpError("INVALID_ARGUMENT", "queue session or target turn mismatch");
      }
      // The durable journal is the authority across restarts: a pending
      // receipt is an unknown outcome, so its input is never re-dispatched.
      await this.refreshSteeringReceipts();
      const receipt = this.steeringReceipts.get(queuedTurnId);
      if (receipt?.state === "pending") {
        throw racpError("CONFLICT", "Steering outcome is unknown; queue is paused. Do not resend this input.");
      }
      if (receipt?.state === "accepted") {
        // Nothing is steered again: only the durable steps are retried.
        await this.settleReceipt(receipt);
        this.completeTransferredTurn(state, queuedTurnId, receipt.turnId ?? expectedTurnId);
        void this.drain(sessionId);
        return { accepted: true, turnId: receipt.turnId ?? expectedTurnId };
      }
      await this.recoverAcceptedTransfers(sessionId);
      const previous = this.steeringTransfers.get(queuedTurnId);
      if (previous && previous.expectedTurnId !== expectedTurnId) {
        throw racpError("CONFLICT", "queued input already belongs to another turn");
      }
      // A previous attempt whose outcome is unknown must not be replayed: the
      // input may already be inside the turn.
      if (previous && !previous.accepted) {
        throw racpError("CONFLICT", "Steering outcome is unknown; queue is paused. Do not resend this input.");
      }
      if (!previous) this.assertQueueNotTransferring(sessionId);
      const record = this.queue.find(queuedTurnId);
      if (!record || state.turns.get(queuedTurnId)?.status !== "queued") {
        throw racpError("CONFLICT", "input is no longer queued");
      }
      if (record.sessionMessageId) {
        throw racpError("CONFLICT", "Collaboration deliveries cannot be steered; leave this entry queued.");
      }
      if (!this.runtime.steer) {
        throw racpError("AGENT_UNAVAILABLE", "runtime does not support steering");
      }
      const session = await this.requireSession(sessionId);
      const active = findActiveTurn(state);
      if (!active || (active.runtimeTurnId ?? active.id) !== expectedTurnId) {
        throw racpError("CONFLICT", "the active turn changed");
      }
      const caller = turnPermissionPolicy(session.permissionMode, this.policy, principal, false);
      // Runtime-observed Desktop turns use the live session mode without a ceiling.
      const activeMode = active.principalSubject === undefined ? session.permissionMode : active.effectivePermissionMode;
      if (record.effectivePermissionMode !== activeMode || caller.effectivePermissionMode !== activeMode ||
          record.permissionCeiling !== active.permissionCeiling || caller.permissionCeiling !== active.permissionCeiling) {
        throw racpError("FORBIDDEN", "queued permission mode differs from the active turn or caller ceiling");
      }
      if (record.startGoal) throw racpError("CONFLICT", "Goal input needs its own turn");
      const transfer: SteeringTransfer =
        previous ?? { sessionId, expectedTurnId, messageId: record.userMessageId ?? globalThis.crypto.randomUUID() };
      this.steeringTransfers.set(queuedTurnId, transfer);
      try {
        if (!transfer.accepted) {
          const result = await this.runtime.steer({
            sessionId,
            turnId: expectedTurnId,
            content: record.content,
            // The identity is created once and reused by every retry: Main
            // journals it, the runtime deduplicates it, and the transcript echo
            // keeps the same outbox key.
            sessionMessageId: transfer.messageId,
            ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            queuedTurnId,
            principal: { subject: record.principalSubject, roles: ["controller"] },
          });
          if (!result.accepted || (result.turnId !== undefined && result.turnId !== expectedTurnId)) {
            throw new Error("Unexpected steering acknowledgement");
          }
          transfer.accepted = { accepted: true, turnId: result.turnId ?? expectedTurnId };
          // Main journaled this as accepted before it answered, so the durable
          // echo and the queue deletion may be retried on their own.
          this.steeringReceipts.set(queuedTurnId, {
            queuedTurnId,
            sessionId,
            state: "accepted",
            turnId: transfer.accepted.turnId,
          });
        }
        await this.settleReceipt({
          queuedTurnId,
          sessionId,
          state: "accepted",
          turnId: transfer.accepted.turnId,
        });
      } catch (error) {
        if (!transfer.accepted && (error as { steeringRejected?: boolean }).steeringRejected) {
          // The runtime proved the input never landed: release the entry
          // instead of pausing the queue behind it.
          this.steeringTransfers.delete(queuedTurnId);
          this.steeringReceipts.delete(queuedTurnId);
        } else {
          throw racpError(
            "CONFLICT",
            "Steering transfer is unresolved; the queue is paused and the input is retained. Do not resend it.",
          );
        }
        throw error;
      }
      this.steeringTransfers.delete(queuedTurnId);
      await this.completeReceipt(queuedTurnId);
      this.steeringReceipts.delete(queuedTurnId);
      this.completeTransferredTurn(state, queuedTurnId, transfer.accepted?.turnId ?? expectedTurnId);
      // queued drain still goes through admission after this transfer finishes.

      void this.drain(sessionId);
      return transfer.accepted;
    });
  }

  /** The runtime id of a live turn, optionally limited to its admitting principal. */
  activeRuntimeTurnId(sessionId: string, subject?: string): string | undefined {
    const turn = findActiveTurn(this.states.get(sessionId));
    return turn && (subject === undefined || turn.principalSubject === subject) ? turn.runtimeTurnId ?? turn.id : undefined;
  }

  /**
   * Mark one fulfilled queue admission: its input was delivered into the turn
   * that was already running, so it is `completed`, never a runtime alias.
   */
  private completeTransferredTurn(state: SessionState, turnId: string, deliveredIntoTurnId?: string): void {
    const turn = state.turns.get(turnId);
    if (!turn || isTerminal(turn.status)) return;
    turn.status = "completed";
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    this.emit(state, "turn.completed", {
      turn: this.toRacpTurn(state, turn),
      ...(deliveredIntoTurnId ? { deliveredIntoTurnId: this.resolveTurnId(state, deliveredIntoTurnId) } : {}),
    }, { turnId });
    this.renumberQueue(state);
    this.notifyQueue(state.id);
  }

  /**
   * Read the durable transfer journal when the runtime keeps one. A read
   * failure keeps the previous view: dropping it could release a pending input.
   */
  private async refreshSteeringReceipts(): Promise<void> {
    const read = this.runtime.steeringReceipts;
    if (!read) return;
    const receipts = await read();
    this.steeringReceipts.clear();
    for (const entry of receipts) this.steeringReceipts.set(entry.queuedTurnId, entry);
  }

  /**
   * Finish the durable side of one accepted transfer: the echo must be
   * recoverable before the queue entry disappears. A retry over an entry that
   * is already gone only retires the receipt.
   */
  private async settleReceipt(receipt: SteeringReceiptView): Promise<void> {
    await this.runtime.settleSteeringReceipt?.(receipt.queuedTurnId);
    if (this.queue.find(receipt.queuedTurnId)) {
      await this.queue.remove(receipt.sessionId, receipt.queuedTurnId);
      this.completeTransferredTurn(this.state(receipt.sessionId), receipt.queuedTurnId, receipt.turnId);
    }
    await this.completeReceipt(receipt.queuedTurnId);
    this.steeringReceipts.delete(receipt.queuedTurnId);
    this.steeringTransfers.delete(receipt.queuedTurnId);
  }

  private async completeReceipt(queuedTurnId: string): Promise<void> {
    await this.runtime.completeSteeringReceipt?.(queuedTurnId);
  }

  /**
   * Retry the durable steps of every accepted transfer of this session, without
   * steering anything again. A failure keeps the receipt for the next pass.
   */
  private async recoverAcceptedTransfers(sessionId: string): Promise<void> {
    if (!this.runtime.settleSteeringReceipt) return;
    for (const receipt of [...this.steeringReceipts.values()]) {
      if (receipt.sessionId !== sessionId || receipt.state !== "accepted") continue;
      try {
        await this.settleReceipt(receipt);
      } catch {
        // Keep the receipt: only the outbox write or the queue deletion failed.
      }
    }
  }

  /**
   * True while one queue entry of this session awaits its steering outcome.
   * A pending receipt counts even after a restart; an accepted one does not,
   * because its durable steps are retried instead of blocking the queue.
   */
  private hasSteeringTransfer(sessionId: string): boolean {
    if ([...this.steeringTransfers.values()].some((entry) => entry.sessionId === sessionId)) return true;
    return [...this.steeringReceipts.values()].some(
      (entry) => entry.sessionId === sessionId,
    );
  }

  private assertQueueNotTransferring(sessionId: string): void {
    if (this.hasSteeringTransfer(sessionId)) {
      throw racpError("CONFLICT", "Queue is paused for an unresolved steering transfer");
    }
  }


  /**
   * Swap a queued turn with its adjacent plain-queue neighbour. A promoted
   * entry, an entry already at that edge, or a missing entry is a no-op
   * (`moved: false`). Reordering uses the same controller permission as
   * prioritizing: RACP has no separate reorder operation.
   */
  async reorderTurn(
    principal: Principal,
    turnId: string,
    direction: QueueReorderDirection,
  ): Promise<{ moved: boolean }> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      await this.refreshSteeringReceipts();
      await this.recoverAcceptedTransfers(state.id);
      this.assertQueueNotTransferring(state.id);
      if (turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be reordered");
      }
      if (!(await this.queue.reorder(state.id, turn.id, direction))) return { moved: false };
      this.afterQueueMove(state, turn.id);
      return { moved: true };
    });
  }

  /** Publish one queue move and let an idle session drain the new head. */
  private afterQueueMove(state: SessionState, turnId: string): void {
    this.renumberQueue(state);
    const turn = state.turns.get(turnId);
    if (turn) this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId });
    this.notifyQueue(state.id);
    this.queue.resume(state.id);
    void this.drain(state.id);
  }

  async respondApproval(principal: Principal, response: RacpApprovalResponse): Promise<RacpApprovalResult> {
    this.requireRole(principal, "approval/respond");
    const request = this.approvals.get(response.approvalId);
    const remembered = this.approvals.result(response.approvalId);
    if (!request && !remembered) throw racpError("NOT_FOUND", `approval ${response.approvalId} is not open`);
    const state = this.state((request ?? { sessionId: this.sessionOfResult(response.approvalId) }).sessionId);
    if (response.decision === "allow-session" && !this.allowRemoteSessionGrants && !principal.pairedDevice) {
      throw racpError("FORBIDDEN", "remote session grants are not allowed by Host policy");
    }
    const result = await this.approvals.resolve(response, principal, state.revision + 1);
    if (!result.alreadyResolved) {
      this.afterApproval(state, request?.turnId);
      this.emit(state, "approval.resolved", result, { turnId: request?.turnId });
    }
    return result;
  }

  async respondInput(principal: Principal, response: RacpInputResponse): Promise<{ inputId: string; status: "resolved" }> {
    this.requireRole(principal, "input/respond");
    let found: { state: SessionState; entry: { request: RacpInputRequest; original: AskToolRequest } } | undefined;
    for (const state of this.states.values()) {
      const entry = state.pendingInputs.get(response.inputId);
      if (entry) found = { state, entry };
    }
    if (!found) throw racpError("NOT_FOUND", `input request ${response.inputId} is not open`);
    const { state, entry } = found;
    if (response.answers.length !== entry.request.questions.length) {
      throw racpError("INVALID_ARGUMENT", "answers must match the number of questions");
    }
    await this.runtime.respondInput({
      requestId: entry.original.requestId,
      sessionId: entry.original.sessionId,
      answers: response.answers,
    });
    const stillPending = state.pendingInputs.delete(response.inputId);
    const turn = state.turns.get(entry.request.turnId);
    if (turn && turn.status === "waiting_input") turn.status = "running";
    if (stillPending) this.emit(state, "input.resolved", { inputId: response.inputId, status: "resolved", by: principal.subject }, { turnId: entry.request.turnId });
    return { inputId: response.inputId, status: "resolved" };
  }

  settleInputExternally(sessionId: string, inputId: string, by = "desktop"): void {
    const state = this.states.get(sessionId);
    const entry = state?.pendingInputs.get(inputId);
    if (!state || !entry) return;
    state.pendingInputs.delete(inputId);
    const turn = state.turns.get(entry.request.turnId);
    if (turn?.status === "waiting_input") turn.status = "running";
    this.emit(state, "input.resolved", { inputId, status: "resolved", by }, { turnId: entry.request.turnId });
  }

  getPendingAsks(sessionId: string): AskToolRequest[] {
    const state = this.states.get(sessionId);
    if (!state) return [];
    return [...state.pendingInputs.values()]
      .map(({ original }) => original)
      .filter((request) => request.sessionId === sessionId);
  }

  async history(
    principal: Principal,
    params: { sessionId: string; beforeItemId?: string; limit?: number },
  ): Promise<{ items: RacpItemSummary[]; hasMore: boolean; revision: number }> {
    this.requireRole(principal, "session/history");
    const state = this.state(params.sessionId);
    const limit = Math.max(1, Math.min(params.limit ?? 100, 200));
    const page = await this.sessions.history(params.sessionId, {
      limit,
      ...(params.beforeItemId ? { beforeItemId: params.beforeItemId } : {}),
    });
    return { ...page, revision: state.revision };
  }

  sessionRevision(sessionId: string): number {
    return this.states.get(sessionId)?.revision ?? 0;
  }

  async snapshot(sessionId: string, summary?: SessionSummary): Promise<RacpSessionSnapshot> {
    const resolved = summary ?? (await this.requireSession(sessionId));
    const state = this.state(sessionId);
    const page = await this.sessions.history(sessionId, { limit: this.snapshotItems });
    const activeTurn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return {
      session: this.toRacpSession(resolved, state),
      ...(activeTurn ? { activeTurn: this.toRacpTurn(state, activeTurn) } : {}),
      queuedTurns: this.queue.list(sessionId).map((record) => this.toRacpTurn(state, this.ensureTurn(state, record.id))),
      items: page.items,
      activeItems: [...state.activeItems.values()],
      pendingApprovals: this.approvals.list(sessionId),
      pendingInputs: [...state.pendingInputs.values()].map((entry) => entry.request),
      hasMoreHistory: page.hasMore,
      cursor: this.hub.stream(sessionId).cursor(),
      revision: state.revision,
      generatedAt: new Date(this.clock.now()).toISOString(),
    };
  }

  /** Local plugin controls use Host-pending tool requests, not RACP leases. */
  async snapshotForDesktop(sessionId: string): Promise<Omit<RacpSessionSnapshot, "pendingApprovals"> & {
    pendingApprovals: HostPendingToolApproval[];
  }> {
    const snapshot = await this.snapshot(sessionId);
    const state = this.state(sessionId);
    const tools = await this.approvals.listHostPendingTools(sessionId, {
      turnId: state.activeTurnId ?? "",
      revision: state.revision,
      allowSession: this.allowRemoteSessionGrants,
    });
    return {
      ...snapshot,
      pendingApprovals: [
        ...this.approvals.list(sessionId).filter((request) => request.kind !== "tool"),
        ...tools,
      ],
    };
  }

  pendingApprovals(sessionId?: string): RacpApprovalRequest[] {
    return this.approvals.list(sessionId);
  }

  /** The RACP view of a session the caller already fetched: its durable summary plus live state. */
  describeSession(summary: SessionSummary): RacpSession {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    return this.toRacpSession(summary, state);
  }

  queuedTurns(sessionId: string): RacpTurn[] {
    return this.queueEntries(sessionId).map((entry) => entry.turn);
  }

  /** Queued turns with their prompts, in delivery order. */
  queueEntries(sessionId: string): QueueEntryView[] {
    const state = this.state(sessionId);
    return this.queue.list(sessionId).map((record) => ({
      turn: this.toRacpTurn(state, this.ensureTurn(state, record.id)),
      content: record.content,
      ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
      ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
      ...(record.attachments ? { attachments: record.attachments } : {}),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
    }));
  }

  /**
   * Close one turn because its owner (Electron Main / the runtime) settled it.
   *
   * `ingest` only sees terminal *events*, and a real abort does not always
   * produce one that is allowed to land: Main drops a terminal event for a turn
   * it no longer owns (`isStaleTerminalEvent`), and the runtime need not emit one
   * at all. The Host would then keep the turn active and never release the queue
   * it holds, so the settlement itself closes the turn here. Idempotent: a turn
   * that is already terminal only retries the drain.
   */
  endTurn(
    sessionId: string,
    turnId: string,
    status: TurnRecord["status"],
    options: { error?: NonNullable<TurnRecord["error"]> } = {},
  ): void {
    const state = this.state(sessionId);
    const turn = state.turns.get(this.resolveTurnId(state, turnId));
    if (turn && isActive(turn.status)) {
      this.closeTurn(state, turn, {
        status,
        endedAt: new Date(this.clock.now()).toISOString(),
        ...(options.error ? { error: options.error } : {}),
        kind: turnEventKindForStatus(status),
        payload: {},
        meta: { turnId: turn.id },
      });
      return;
    }
    void this.drain(state.id);
  }

  /** Let the queue of an idle session run, e.g. after the runtime became free. */
  kick(sessionId: string): void {
    void this.drain(sessionId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Apply one terminal turn state, release everything that turn held, publish
   * it, and let the queue run. Both entry points — a terminal runtime event and
   * a settlement reported by the turn's owner — funnel through here.
   */
  private closeTurn(
    state: SessionState,
    turn: TurnRecord | undefined,
    outcome: {
      status: TurnRecord["status"];
      endedAt: string;
      error?: NonNullable<TurnRecord["error"]>;
      kind: Parameters<EventHub["publish"]>[0]["kind"];
      payload: Record<string, unknown>;
      meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string };
    },
  ): void {
    if (turn) {
      turn.status = outcome.status;
      turn.endedAt = outcome.endedAt;
      if (outcome.error) turn.error = outcome.error;
    }
    if (turn === undefined || state.activeTurnId === turn.id) {
      state.activeTurnId = undefined;
    }
    state.activeItems.clear();
    state.status = "idle";
    for (const closed of this.approvals.cancelForSession(state.id, state.revision + 1)) {
      this.emit(state, "approval.resolved", closed, outcome.meta);
    }
    for (const [inputId] of state.pendingInputs) {
      state.pendingInputs.delete(inputId);
      this.emit(state, "input.resolved", { inputId, status: "canceled" }, outcome.meta);
    }
    this.emit(state, outcome.kind, outcome.payload, outcome.meta);
    this.emitSessionChanged(state);
    void this.drain(state.id);
  }

  private notifyQueue(sessionId: string): void {
    if (!this.onQueueChange) return;
    try {
      this.onQueueChange(sessionId, this.queueEntries(sessionId));
    } catch {
      // A listener failure must not affect the queue.
    }
  }

  private async drainAdmitted(sessionId: string): Promise<void> {
      // Accepted transfers are finished before anything is shifted; a pending
      // one keeps its entry exactly where it is.
      await this.refreshSteeringReceipts();
      await this.recoverAcceptedTransfers(sessionId);
      while (true) {
        // An unresolved steering transfer owns its entry: it must not be
        // shifted and executed as its own turn before the acknowledgement.
        if (this.hasSteeringTransfer(sessionId)) return;
        const state = this.state(sessionId);
        if (this.queue.isHeld(sessionId) || this.isOccupied(state)) return;
        const record = await this.queue.shift(sessionId);
        if (!record) return;
        const turn = this.ensureTurn(state, record.id);
        turn.principalSubject = record.principalSubject;
        this.startingQueuedTurns.set(sessionId, turn);
        try {
          const started = await this.runtime.prompt({
            sessionId,
            content: record.content,
            submittedAt: record.createdAt,
            ...(record.startGoal ? { startGoal: true } : {}),
            ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
            ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
            ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            effectivePermissionMode: record.effectivePermissionMode,
            ...(record.permissionCeiling ? { permissionCeiling: record.permissionCeiling } : {}),
            ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
            principal: { subject: record.principalSubject, roles: ["controller"] },
          });
          turn.runtimeTurnId = started.turnId;
          this.runtimeAliases.set(started.turnId, turn.id);
          turn.permissionCeiling = record.permissionCeiling;
          if (!isActive(turn.status)) turn.status = "running";
          turn.queuePosition = undefined;
          turn.startedAt = turn.startedAt ?? new Date(this.clock.now()).toISOString();
          state.activeTurnId = turn.id;
          state.status = "running";
          this.renumberQueue(state);
          // The rest of the priority block is not folded into this turn: it
          // stays queued and leaves at the next boundary, in click order, as
          // its own turn. "Send now" on a queued row uses the transfer path.
          this.notifyQueue(sessionId);
          return;
        } catch (error) {
          turn.status = "failed";
          turn.endedAt = new Date(this.clock.now()).toISOString();
          turn.error = {
            code: (error as { code?: string }).code ?? "INTERNAL",
            message: error instanceof Error ? error.message : String(error),
            retriable: false,
            traceId: "",
          };
          this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
        } finally {
          this.startingQueuedTurns.delete(sessionId);
        }
      }
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) {
      // The pass already running may have decided to stop before this request
      // arrived — the session was still busy, or the queue had not been written
      // yet. Dropping the request here is what strands a queue, so remember it
      // and let the running pass take another look before it finishes.
      this.drainPending.add(sessionId);
      return;
    }
    this.draining.add(sessionId);
    try {
      do {
        this.drainPending.delete(sessionId);
        await this.withAdmission(sessionId, () => this.drainAdmitted(sessionId));
      } while (this.drainPending.has(sessionId));
    } finally {
      this.draining.delete(sessionId);
    }
  }


  /** Keep busy checks and queue writes atomic across concurrent senders. */
  private async withAdmission<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissions.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.admissions.set(sessionId, settled);
    try {
      return await result;
    } finally {
      if (this.admissions.get(sessionId) === settled) this.admissions.delete(sessionId);
    }
  }

  private async cancelQueued(state: SessionState, turn: TurnRecord): Promise<RacpTurn> {
    await this.refreshSteeringReceipts();
    await this.recoverAcceptedTransfers(state.id);
    this.assertQueueNotTransferring(state.id);
    if (turn.status !== "queued") {
      if (turn.status === "canceled") return this.toRacpTurn(state, turn);
      throw racpError("CONFLICT", "only a queued turn can be canceled");
    }
    const removed = await this.queue.remove(state.id, turn.id);
    if (removed || turn.status === "queued") {
      turn.status = "canceled";
      turn.queuePosition = undefined;
      turn.endedAt = new Date(this.clock.now()).toISOString();
      this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.renumberQueue(state);
      this.notifyQueue(state.id);
    }
    return this.toRacpTurn(state, turn);
  }

  private renumberQueue(state: SessionState): void {
    this.queue.list(state.id).forEach((record, index) => {
      const turn = state.turns.get(record.id);
      if (turn) turn.queuePosition = index + 1;
    });
  }

  private afterApproval(state: SessionState, turnId: string | undefined): void {
    const turn = turnId ? state.turns.get(turnId) : undefined;
    const hasPending = this.approvals.list(state.id).length > 0 || this.approvals.hasHostPendingTools(state.id);
    if (turn && turn.status === "waiting_approval" && !hasPending) {
      turn.status = "running";
    }
    if (state.status === "waiting_permission" && !hasPending) {
      state.status = state.activeTurnId ? "running" : "idle";
    }
  }

  private async syncPendingApprovals(state: SessionState): Promise<void> {
    await this.approvals.syncPendingTools(state.id, {
      turnId: state.activeTurnId ?? "",
      revision: state.revision,
      lifetimeMs: this.approvalLifetime(state),
      allowSession: this.allowRemoteSessionGrants,
    });
  }

  private approvalLifetime(state: SessionState): number {
    return state.remoteSubscribers > 0 ? this.policy.approvalLifetimeMs : this.localApprovalLifetimeMs;
  }

  private applyStatus(state: SessionState, status: AgentStatus): void {
    if (status.isRunning) {
      state.status = status.pendingToolConfirmations > 0 ? "waiting_permission" : "running";
    } else if (state.status === "running" || state.status === "waiting_permission") {
      state.status = "idle";
    }
    if (status.planningState) state.planningState = status.planningState;
  }

  private emit(
    state: SessionState,
    kind: Parameters<EventHub["publish"]>[0]["kind"],
    payload: unknown,
    meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string },
  ): void {
    const durable = racpDurable(kind);
    if (durable) state.revision += 1;
    this.hub.publish({
      scope: "session",
      sessionId: state.id,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      revision: state.revision,
      kind,
      ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
      ...(meta.nestedParentToolCallId ? { nestedParentToolCallId: meta.nestedParentToolCallId } : {}),
      ...(meta.agentName ? { agentName: meta.agentName } : {}),
      payload: this.boundPayload(payload),
    });
  }

  private emitSessionChanged(state: SessionState): void {
    this.emit(state, "session.changed", { sessionId: state.id, status: state.status, planningState: state.planningState }, {});
    this.emitHostSessionChanged(state);
  }

  private emitHostSessionChanged(state: SessionState): void {
    this.hub.publish({
      scope: "host",
      sessionId: state.id,
      revision: state.revision,
      kind: "session.changed",
      payload: { sessionId: state.id, status: state.status, planningState: state.planningState },
    });
  }

  private boundPayload(payload: unknown): unknown {
    if (deltaStreamPayloadFits(payload, this.limits.maxFrameBytes)) return payload;
    const encoded = JSON.stringify(payload);
    if (encoded === undefined || encoded.length <= this.limits.maxFrameBytes) return payload;
    const record = (payload ?? {}) as { event?: { type?: string }; itemId?: string; itemType?: string };
    return {
      truncated: true,
      ...(record.itemType ? { itemType: record.itemType } : {}),
      ...(record.itemId ? { itemId: record.itemId } : {}),
      event: record.event ? { type: record.event.type } : undefined,
      preview: encoded.slice(0, 2_000),
    };
  }

  private itemFromEvent(
    event: AgentEvent,
    envelope: AgentEventEnvelope,
    turnId: string | undefined,
    status: "streaming" | "completed",
    itemType: RacpItemType,
  ): RacpItemSummary {
    let id: string;
    let content: unknown;
    switch (event.type) {
      case "message_start":
      case "message_end":
        id = event.message.id;
        content = event.message;
        break;
      case "tool_start":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
        break;
      case "tool_end":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, result: event.result, isError: event.isError ?? false };
        break;
      case "compaction_start":
        id = `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason };
        break;
      case "compaction_end":
        id = event.mark?.id ?? `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason, ok: event.ok, mark: event.mark };
        break;
      default:
        id = this.ids.next("item");
        content = event;
    }
    return {
      id,
      turnId: turnId ?? "",
      itemType,
      status,
      createdAt: new Date(envelope.ts).toISOString(),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      content,
    };
  }

  private inputFromAsktool(
    request: AskToolRequest,
    state: SessionState,
    turnId: string,
    envelope: AgentEventEnvelope,
  ): RacpInputRequest {
    return {
      id: request.requestId,
      sessionId: state.id,
      turnId,
      expiresAt: new Date(this.clock.now() + this.approvalLifetime(state)).toISOString(),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      questions: request.questions.map((question, index) => ({
        id: `${request.requestId}:${index}`,
        question: question.question,
        // RACP v1 keeps answer choices as labels; the desktop-only description
        // remains local to the inline asktool card.
        options: question.options.map(askToolOptionLabel),
        multiSelect: question.multiSelect ?? false,
      })),
    };
  }

  private toRacpSession(summary: SessionSummary, state: SessionState): RacpSession {
    return {
      id: summary.id,
      title: summary.title,
      ...(summary.projectId ? { projectId: summary.projectId } : {}),
      ...(summary.workspaceLabel ? { workspaceLabel: summary.workspaceLabel } : {}),
      mode: summary.mode,
      status: state.status,
      planningState: state.planningState,
      permissionMode: summary.permissionMode,
      ...(state.activeTurnId ? { activeTurnId: state.activeTurnId } : {}),
      queuedTurnIds: this.queue.list(summary.id).map((record) => record.id),
      revision: state.revision,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    };
  }

  private toRacpTurn(state: SessionState, turn: TurnRecord): RacpTurn {
    const position = turn.status === "queued" ? this.queue.position(state.id, turn.id) : undefined;
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      admission: turn.admission,
      ...(position ? { queuePosition: position } : {}),
      effectivePermissionMode: turn.effectivePermissionMode,
      ...(turn.idempotencyKey ? { idempotencyKey: turn.idempotencyKey } : {}),
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  private ensureTurn(state: SessionState, turnId: string): TurnRecord {
    let turn = state.turns.get(turnId);
    if (!turn) {
      turn = {
        id: turnId,
        sessionId: state.id,
        status: "queued",
        admission: "reject_if_busy",
        effectivePermissionMode: state.permissionMode,
      };
      state.turns.set(turnId, turn);
      this.turnIndex.set(turnId, state.id);
      while (state.turns.size > MAX_TURNS_PER_SESSION) {
        const oldest = state.turns.keys().next().value;
        if (oldest === undefined || oldest === state.activeTurnId) break;
        state.turns.delete(oldest);
        this.turnIndex.delete(oldest);
      }
    }
    return turn;
  }

  private resolveTurnId(state: SessionState, runtimeTurnId: string): string {
    const alias = this.runtimeAliases.get(runtimeTurnId);
    if (alias) return alias;
    // prompt() can emit events before returning its runtime id. The starting
    // record has already left the queue; the new head belongs to another turn.
    const starting = this.startingQueuedTurns.get(state.id);
    if (starting && !starting.runtimeTurnId && !state.turns.has(runtimeTurnId)) {
      starting.runtimeTurnId = runtimeTurnId;
      this.runtimeAliases.set(runtimeTurnId, starting.id);
      return starting.id;
    }
    return runtimeTurnId;
  }

  private stateForTurn(turnId: string): SessionState {
    const sessionId = this.turnIndex.get(turnId);
    if (!sessionId) throw racpError("NOT_FOUND", `turn ${turnId} is unknown`);
    return this.state(sessionId);
  }

  private sessionOfResult(approvalId: string): string {
    for (const state of this.states.values()) {
      if (this.approvals.result(approvalId) && state.turns.size >= 0) return state.id;
    }
    throw racpError("NOT_FOUND", `approval ${approvalId} is unknown`);
  }

  private isBusy(state: SessionState): boolean {
    return this.isOccupied(state) || this.queue.size(state.id) > 0;
  }

  /** The session cannot start a turn right now, queue aside. */
  private isOccupied(state: SessionState): boolean {
    return (
      this.hasActiveTurn(state) ||
      state.compacting ||
      state.planningState === "awaiting_approval" ||
      (this.runtime.isBusy?.(state.id) ?? false)
    );
  }

  private hasActiveTurn(state: SessionState): boolean {
    return findActiveTurn(state) !== undefined;
  }

  private rememberIdempotency(key: string, entry: IdempotencyEntry): void {
    this.idempotency.set(key, entry);
    while (this.idempotency.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest === undefined) break;
      this.idempotency.delete(oldest);
    }
  }

  private requireRole(principal: Principal, operation: RacpOperation): void {
    if (!rolesAllowOperation(principal.roles, operation)) {
      throw racpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
  }

  private async requireSession(sessionId: string): Promise<SessionSummary> {
    const summary = await this.sessions.get(sessionId);
    if (!summary) throw racpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return summary;
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        id: sessionId,
        revision: 0,
        status: "idle",
        planningState: "inactive",
        permissionMode: "ask",
        turns: new Map(),
        activeItems: new Map(),
        pendingInputs: new Map(),
        remoteSubscribers: 0,
      };
      this.states.set(sessionId, state);
    }
    return state;
  }
}

/** The RACP event kind that publishes one terminal turn state. */
function turnEventKindForStatus(
  status: RacpTurn["status"],
): Parameters<EventHub["publish"]>[0]["kind"] {
  switch (status) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return "turn.interrupted";
    case "canceled":
      return "turn.canceled";
    default:
      throw new Error(`turn status ${status} is not terminal`);
  }
}

function racpDurable(kind: Parameters<EventHub["publish"]>[0]["kind"]): boolean {
  return kind !== "turn.activity" && kind !== "item.delta" && kind !== "tool.progress" && kind !== "terminal.output";
}

function highestRole(roles: RacpRole[]): RacpRole {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("controller")) return "controller";
  if (roles.includes("approver")) return "approver";
  return "viewer";
}

function requireSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw racpError("INVALID_ARGUMENT", "sessionId is required");
  return sessionId;
}


export type { UiMessage };
