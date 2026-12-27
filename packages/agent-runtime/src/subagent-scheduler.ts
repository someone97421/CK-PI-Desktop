/**
 * Process-level Subagent Scheduler owned by the agent sidecar.
 *
 * Decouples subagent execution lifetime from any individual main-agent turn
 * or `DesktopAgentRuntime` instance:
 * - Running subagents survive main turn completion, main turn abort (`scope: "turn"`),
 *   and `DesktopAgentRuntime` rebuilds (e.g. model / thinking / mode changes).
 * - 运行期间新结算的报告由当前主回合优先接收；未消费的报告在回合结束后唤醒桌面续轮。
 * - Explicit `Stop All` (`suppressDelivery: true`) or `disposeSession` aborts
 *   running subagents and suppresses any pending automatic delivery.
 */
import { delegationReport, safeDelegationFailure } from "./delegation-report.js";
import type { SubagentDeliveryItem, SubagentLiveSummary } from "@pi-desktop/shared";

const SUBAGENT_STOP_SETTLE_MS = 2_000;
const SUBAGENT_DELIVERY_LEASE_MS = 30_000;
const SUBAGENT_DISPOSE_RETRY_LIMIT = 5;

export interface ScheduledDelegationResult {
  status: "completed" | "failed" | "aborted" | "timed_out";
  report: string;
  reportKind?: SubagentDeliveryItem["reportKind"];
  error?: { code?: string; message: string; resumeId?: string };
}

/** Minimal structural shape shared with `runtime.ts`'s `DelegationRecord`. */
export interface ScheduledDelegation {
  delegationId: string;
  execution?: number;
  parentToolCallId?: string;
  taskTurnId?: string;
  agentName: string;
  modelId: string;
  thinkingLevel: string;
  status: "running" | "completed" | "failed" | "stopped" | "aborted" | "timed_out";
  startedAt: number;
  completedAt?: number;
  result?: ScheduledDelegationResult;
  completion: Promise<void>;
  abort: () => void;
  stopRequested: boolean;
  /** Set by `Stop All` / `disposeSession` / transcript truncate to silence auto-delivery. */
  suppressDelivery?: boolean;
  turns: number;
  toolCalls: number;
  lastToolName?: string;
  lastPhase?: string;
  reportDelivered: boolean;
}

export type SubagentSchedulerHooks = {
  onLifecycle?: (event: { sessionId: string; phase: "started" | "settled"; summary: SubagentLiveSummary; delivery?: SubagentDeliveryItem }
    | { sessionId: string; phase: "inspected"; ids: string[] }) => void;
  /** 桌面运行时负责停止执行器、撤销持久化召回；调度器统一等待收尾。 */
  requestStop?: (sessionId: string, ids: string[]) => Promise<unknown> | undefined;
  onStatusChanged?: (sessionId: string, subagents: SubagentLiveSummary[]) => void;
  onDeliveriesReady?: (sessionId: string) => void;
};

type InFlightDelivery = {
  item: SubagentDeliveryItem;
  claimedAt: number;
};

type SessionBucket<T extends ScheduledDelegation> = {
  delegations: Map<string, T>;
  pendingDeliveries: Map<string, SubagentDeliveryItem>;
  inFlight: Map<string, InFlightDelivery>;
  inline?: { turnId: string; ids: Set<string> };
  disposing?: boolean;
  disposeAttempts?: number;
  disposeTimer?: ReturnType<typeof setTimeout>;
  leaseTimer?: ReturnType<typeof setTimeout>;
};

// 与 delegationExecutionId 同格式。TaskResume 会原地更新记录，回执只能修改对应执行。
function deliveryIdFor({ delegationId, execution = 1 }: ScheduledDelegation): string {
  return execution === 1 ? delegationId : `${delegationId}:${execution}`;
}

function deliveryRecord<T extends ScheduledDelegation>(entry: SessionBucket<T>, item: SubagentDeliveryItem): T | undefined {
  const record = entry.delegations.get(item.delegationId);
  return record && deliveryIdFor(record) === (item.deliveryId ?? item.delegationId) ? record : undefined;
}

export type SubagentSchedulerOptions = {
  /** How long a claimed delivery may stay unacknowledged before it is requeued. */
  deliveryLeaseMs?: number;
  now?: () => number;
};

export class SubagentScheduler<T extends ScheduledDelegation = ScheduledDelegation> {
  private readonly sessions = new Map<string, SessionBucket<T>>();
  private readonly tombstones = new Map<string, Set<SessionBucket<T>>>();
  private readonly disposedSessions = new Set<string>();
  private readonly hooks: SubagentSchedulerHooks;
  private readonly deliveryLeaseMs: number;
  private readonly now: () => number;

  constructor(hooks: SubagentSchedulerHooks = {}, options: SubagentSchedulerOptions = {}) {
    this.hooks = hooks;
    this.deliveryLeaseMs = options.deliveryLeaseMs ?? SUBAGENT_DELIVERY_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  private bucket(sessionId: string): SessionBucket<T> {
    this.detachDisposingBucket(sessionId);
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      this.disposedSessions.delete(sessionId);
      entry = {
        delegations: new Map<string, T>(),
        pendingDeliveries: new Map<string, SubagentDeliveryItem>(),
        inFlight: new Map<string, InFlightDelivery>(),
      };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  private detachDisposingBucket(sessionId: string): void {
    const existing = this.sessions.get(sessionId);
    if (!existing?.disposing) return;
    const tombstones = this.tombstones.get(sessionId) ?? new Set<SessionBucket<T>>();
    tombstones.add(existing);
    this.tombstones.set(sessionId, tombstones);
    this.sessions.delete(sessionId);
  }

  private sessionBuckets(sessionId: string): SessionBucket<T>[] {
    const buckets: SessionBucket<T>[] = [];
    const current = this.sessions.get(sessionId);
    if (current) buckets.push(current);
    for (const tombstone of this.tombstones.get(sessionId) ?? []) buckets.push(tombstone);
    return buckets;
  }

  private findTombstone(sessionId: string, record: T): SessionBucket<T> | undefined {
    for (const entry of this.tombstones.get(sessionId) ?? []) {
      if (entry.delegations.get(record.delegationId) === record) return entry;
    }
    return undefined;
  }

  /** Shared per-session delegation map preserved across `DesktopAgentRuntime` rebuilds. */
  sessionDelegations(sessionId: string): Map<string, T> {
    return this.bucket(sessionId).delegations;
  }

  activeCount(sessionId: string): number {
    let count = 0;
    for (const entry of this.sessionBuckets(sessionId)) {
      for (const record of entry.delegations.values()) {
        if (record.status === "running") count += 1;
      }
    }
    return count;
  }

  activeSessionIds(): string[] {
    return [...this.sessions.keys()].filter((id) => this.activeCount(id) > 0);
  }

  hasActiveOrPending(sessionId: string, received?: ReadonlySet<string>, sources?: Set<string>): boolean {
    let pending = false;
    const include = (turnId?: string) => {
      pending = true;
      if (turnId) sources?.add(turnId);
    };
    for (const entry of this.sessionBuckets(sessionId)) {
      this.sweepExpiredLeases(sessionId, entry);
      for (const [id, item] of entry.pendingDeliveries) if (!received?.has(id)) include(item.originTurnId);
      for (const [id, lease] of entry.inFlight) if (!received?.has(id)) include(lease.item.originTurnId);
      for (const record of entry.delegations.values()) {
        if (record.status === "running") include(record.taskTurnId);
      }
    }
    return pending;
  }

  hasAnyActiveOrPending(): boolean {
    for (const id of new Set([...this.sessions.keys(), ...this.tombstones.keys()])) {
      for (const bucket of this.sessionBuckets(id)) {
        if (bucket.pendingDeliveries.size || bucket.inFlight.size) return true;
        for (const record of bucket.delegations.values()) if (record.status === "running") return true;
      }
    }
    return false;
  }

  listSummaries(sessionId: string): SubagentLiveSummary[] {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.disposing) return [];
    return [...entry.delegations.values()].map(record => this.summary(sessionId, record)).sort((a, b) => b.startedAt - a.startedAt);
  }

  private summary(sessionId: string, record: T): SubagentLiveSummary {
    const failure = record.result?.error && safeDelegationFailure(record.result.error);
    return {
        delegationId: record.delegationId,
        ...(record.execution && record.execution > 1
          ? { execution: record.execution, executionId: deliveryIdFor(record) } : {}),
        sessionId,
        agentName: record.agentName,
        status: record.status,
        modelId: record.modelId,
        thinkingLevel: record.thinkingLevel,
        turns: record.turns,
        toolCalls: record.toolCalls,
        ...(record.lastPhase ? { phase: record.lastPhase } : {}),
        ...(record.lastToolName ? { activeTool: record.lastToolName } : {}),
        startedAt: record.startedAt,
        ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
        ...(record.parentToolCallId ? { parentToolCallId: record.parentToolCallId } : {}),
        ...(record.taskTurnId ? { taskTurnId: record.taskTurnId } : {}),
        ...(record.stopRequested ? { stopRequested: true } : {}),
        ...(failure ? { error: failure.message, errorCode: failure.code } : {}),
    };
  }

  private readonly started = new WeakMap<T, string>();
  private readonly settled = new WeakMap<T, string>();

  recordStarted(sessionId: string, record: T): void {
    const id = deliveryIdFor(record);
    if (record.status !== "running" || this.started.get(record) === id || this.settled.get(record) === id ||
        this.sessions.get(sessionId)?.delegations.get(record.delegationId) !== record) return;
    this.started.set(record, id);
    this.hooks.onLifecycle?.({ sessionId, phase: "started", summary: this.summary(sessionId, record) });
    this.notifyStatusChanged(sessionId);
  }

  notifyStatusChanged(sessionId: string): void {
    this.hooks.onStatusChanged?.(sessionId, this.listSummaries(sessionId));
  }

  /** 只保留主回合运行期间新结算的报告，不抢占已经发起的桌面续轮。 */
  beginParentTurn(sessionId: string, turnId: string): () => void {
    const entry = this.bucket(sessionId);
    const owner = { turnId, ids: new Set<string>() };
    entry.inline = owner;
    return () => {
      if (entry.inline !== owner) return;
      entry.inline = undefined;
      if (!entry.disposing && [...owner.ids].some(id => entry.pendingDeliveries.has(id))) {
        this.hooks.onDeliveriesReady?.(sessionId);
      }
    };
  }

  parentDeliveries(sessionId: string, turnId: string | undefined): SubagentDeliveryItem[] {
    const entry = this.sessions.get(sessionId);
    if (!entry?.inline || entry.inline.turnId !== turnId || entry.disposing) return [];
    const { ids } = entry.inline;
    return [...entry.pendingDeliveries].filter(([id]) => ids.has(id)).map(([, item]) => item);
  }

  /**
   * Record that a subagent reached its terminal state. Unless delivery was
   * explicitly suppressed (e.g. `Stop All`, session deletion, or transcript
   * truncation), queues a delivery payload and wakes the continuation coordinator.
   */
  recordSettled(sessionId: string, record: T): void {
    const deliveryId = deliveryIdFor(record);
    if (record.status === "running" || this.settled.get(record) === deliveryId) return;
    this.settled.set(record, deliveryId);
    const notifySettlement = (delivery?: SubagentDeliveryItem) => {
      if (this.started.get(record) === deliveryId) {
        this.hooks.onLifecycle?.({ sessionId, phase: "settled", summary: this.summary(sessionId, record), ...(delivery ? { delivery } : {}) });
      }
    };
    const tombstone = this.findTombstone(sessionId, record);
    if (tombstone) {
      notifySettlement();
      tombstone.delegations.delete(record.delegationId);
      this.finalizeTombstone(sessionId, tombstone);
      return;
    }
    const existing = this.sessions.get(sessionId);
    if (!existing && this.disposedSessions.has(sessionId)) return;
    const entry = existing ?? this.bucket(sessionId);
    if (entry.disposing) {
      notifySettlement();
      entry.delegations.delete(record.delegationId);
      this.finalizeDisposedSession(sessionId, entry);
      return;
    }
    if (!record.suppressDelivery && !record.reportDelivered) {
      const completedAt = record.completedAt ?? Date.now();
      const result = record.result;
      const payload = delegationReport(record.status === "stopped" ? "aborted" : record.status,
        result?.reportKind === "diagnostic" ? "" : result?.report ?? "", result?.error);
      if (result?.reportKind === "diagnostic" && result.report) payload.report = result.report;
      if (record.status === "stopped" && !result?.report) payload.report = "The subagent was stopped by the user before completion.";
      entry.pendingDeliveries.set(deliveryId, {
        ...(deliveryId !== record.delegationId ? { deliveryId } : {}),
        delegationId: record.delegationId,
        agentName: record.agentName,
        status: record.status,
        ...payload,
        turns: record.turns,
        toolCalls: record.toolCalls,
        durationMs: Math.max(0, completedAt - record.startedAt),
        modelId: record.modelId,
        ...(record.parentToolCallId ? { parentToolCallId: record.parentToolCallId } : {}),
        ...(record.taskTurnId ? { originTurnId: record.taskTurnId } : {}),
      });
    }
    const delivery = entry.pendingDeliveries.get(deliveryId);
    if (delivery) entry.inline?.ids.add(deliveryId);
    notifySettlement(delivery);
    if (delivery && !entry.inline) this.hooks.onDeliveriesReady?.(sessionId);
    this.notifyStatusChanged(sessionId);
  }

  /** 领取不代表已送达；只查询该记录当前执行的回报。 */
  outstandingDelivery(sessionId: string, record: T): SubagentDeliveryItem | undefined {
    const entry = this.sessions.get(sessionId);
    const id = deliveryIdFor(record);
    return entry?.pendingDeliveries.get(id) ?? entry?.inFlight.get(id)?.item;
  }

  /** Counts pending deliveries and claimed-but-unacknowledged deliveries. */
  outstandingDeliveryCount(sessionId: string): number {
    const entry = this.sessions.get(sessionId);
    if (!entry) return 0;
    this.sweepExpiredLeases(sessionId, entry);
    return entry.pendingDeliveries.size + entry.inFlight.size;
  }

  listPendingDeliveries(sessionId?: string, inFlight?: { sessionId: string; ids: string[] }[]): Array<{ sessionId: string; ids: string[] }> {
    const out: Array<{ sessionId: string; ids: string[] }> = [];
    for (const [sid, entry] of [...this.sessions]) {
      if (sessionId && sid !== sessionId) continue;
      this.sweepExpiredLeases(sid, entry);
      // 同一份快照中区分待领取和已领取，缺少其中任一项都不能推断已送达。
      const reserved = [...entry.inFlight.keys()];
      const pending: string[] = [];
      for (const id of entry.pendingDeliveries.keys()) {
        (entry.inline?.ids.has(id) ? reserved : pending).push(id);
      }
      if (reserved.length) inFlight?.push({ sessionId: sid, ids: reserved });
      if (pending.length) out.push({ sessionId: sid, ids: pending });
    }
    return out;
  }

  /** Atomically claim pending deliveries for `sessionId` (one-shot until acknowledged). */
  claimDeliveries(sessionId: string, ids?: readonly string[]): SubagentDeliveryItem[] {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.disposing) return [];
    this.sweepExpiredLeases(sessionId, entry);
    if (entry.pendingDeliveries.size === 0) return [];
    const targetIds = ids && ids.length > 0 ? ids : [...entry.pendingDeliveries.keys()];
    const claimed: SubagentDeliveryItem[] = [];
    const claimedAt = this.now();
    for (const id of targetIds) {
      const item = entry.pendingDeliveries.get(id);
      if (!item || entry.inline?.ids.has(id)) continue;
      entry.pendingDeliveries.delete(id);
      entry.inFlight.set(id, { item, claimedAt });
      const record = deliveryRecord(entry, item);
      if (record) record.reportDelivered = true;
      claimed.push(item);
    }
    this.scheduleLeaseTimer(sessionId, entry);
    return claimed;
  }

  /** Re-enqueue unclaimed items when Main could not dispatch (e.g. `AGENT_BUSY`). */
  requeueDeliveries(sessionId: string, items: readonly SubagentDeliveryItem[]): void {
    if (items.length === 0) return;
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const existing = [...entry.pendingDeliveries.entries()];
    const merged = new Map<string, SubagentDeliveryItem>();
    for (const item of items) {
      const id = item.deliveryId ?? item.delegationId;
      const lease = entry.inFlight.get(id);
      // 被确认、抑制或已过期的租约不能由迟到的重试重新创建。
      if (!lease || lease.item.delegationId !== item.delegationId) continue;
      entry.inFlight.delete(id);
      const record = deliveryRecord(entry, lease.item);
      if (record?.suppressDelivery || entry.disposing) continue;
      merged.set(id, lease.item);
      if (record) record.reportDelivered = false;
    }
    for (const [id, item] of existing) {
      if (!merged.has(id)) merged.set(id, item);
    }
    entry.pendingDeliveries = merged;
    this.scheduleLeaseTimer(sessionId, entry);
    if (entry.pendingDeliveries.size > 0 && !entry.disposing) {
      this.hooks.onDeliveriesReady?.(sessionId);
    }
  }

  /** 模型已从回合内插投或 TaskInspect 收到完整报告，主进程同步撤销对应的自动投递。 */
  ackInspectedDeliveries(sessionId: string, ids: readonly string[]): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const consumed = [...new Set(ids)].filter(id => entry.pendingDeliveries.has(id) || entry.inFlight.has(id));
    if (!consumed.length) return;
    this.ackDeliveries(sessionId, consumed);
    this.hooks.onLifecycle?.({ sessionId, phase: "inspected", ids: consumed });
  }

  /**
   * Confirm that claimed deliveries were handed off to a continuation turn or
   * permanently discarded. Unacknowledged claims are requeued after the lease.
   */
  ackDeliveries(sessionId: string, ids?: readonly string[]): string[] {
    const entry = this.sessions.get(sessionId);
    const requested = ids && ids.length > 0 ? [...ids] : undefined;
    if (!entry) return requested ?? [];
    const targets = requested ?? [...entry.inFlight.keys()];
    const acknowledged: string[] = [];
    for (const id of targets) {
      const item = entry.inFlight.get(id)?.item ?? entry.pendingDeliveries.get(id);
      if (item) {
        entry.inFlight.delete(id);
        entry.pendingDeliveries.delete(id);
        const record = deliveryRecord(entry, item);
        if (record) record.reportDelivered = true;
      }
      // Idempotent: already acknowledged or lease-requeued IDs are consumed too.
      acknowledged.push(id);
    }
    this.scheduleLeaseTimer(sessionId, entry);
    if (entry.disposing) this.finalizeDisposedSession(sessionId, entry);
    return acknowledged;
  }

  suppressPendingDeliveries(sessionId: string, ids?: readonly string[]): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    if (ids) {
      for (const id of ids) {
        entry.inFlight.delete(id);
        entry.pendingDeliveries.delete(id);
      }
    } else {
      this.suppressBucketDeliveries(entry);
    }
    this.scheduleLeaseTimer(sessionId, entry);
  }

  private suppressBucketDeliveries(entry: SessionBucket<T>): void {
    entry.inFlight.clear();
    entry.pendingDeliveries.clear();
  }

  private scheduleLeaseTimer(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.leaseTimer) {
      clearTimeout(entry.leaseTimer);
      entry.leaseTimer = undefined;
    }
    if (entry.inFlight.size === 0 || entry.disposing) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const lease of entry.inFlight.values()) {
      nextExpiry = Math.min(nextExpiry, lease.claimedAt + this.deliveryLeaseMs);
    }
    const delay = Math.max(0, nextExpiry - this.now());
    entry.leaseTimer = setTimeout(() => {
      entry.leaseTimer = undefined;
      this.sweepExpiredLeases(sessionId, entry);
    }, delay);
    entry.leaseTimer.unref?.();
  }

  private sweepExpiredLeases(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.inFlight.size === 0) return;
    const now = this.now();
    let requeued = false;
    for (const [id, lease] of [...entry.inFlight]) {
      if (now - lease.claimedAt < this.deliveryLeaseMs) continue;
      entry.inFlight.delete(id);
      const record = deliveryRecord(entry, lease.item);
      if (record?.suppressDelivery) continue;
      if (!entry.pendingDeliveries.has(id)) {
        entry.pendingDeliveries.set(id, lease.item);
        if (record) record.reportDelivered = false;
        requeued = true;
      }
    }
    this.scheduleLeaseTimer(sessionId, entry);
    if (requeued && !entry.disposing) this.hooks.onDeliveriesReady?.(sessionId);
  }

  private settledBucket(entry: SessionBucket<T>): boolean {
    if (entry.pendingDeliveries.size > 0 || entry.inFlight.size > 0) return false;
    return ![...entry.delegations.values()].some((record) => record.status === "running");
  }

  private clearBucket(entry: SessionBucket<T>): void {
    if (entry.leaseTimer) clearTimeout(entry.leaseTimer);
    if (entry.disposeTimer) clearTimeout(entry.disposeTimer);
    entry.leaseTimer = undefined;
    entry.disposeTimer = undefined;
    entry.delegations.clear();
    entry.pendingDeliveries.clear();
    entry.inFlight.clear();
  }

  private finalizeDisposedSession(sessionId: string, entry: SessionBucket<T>): boolean {
    if (!entry.disposing || !this.settledBucket(entry)) return false;
    this.clearBucket(entry);
    if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
    this.disposedSessions.add(sessionId);
    return true;
  }

  private finalizeTombstone(sessionId: string, entry: SessionBucket<T>): boolean {
    if (!entry.disposing || !this.settledBucket(entry)) return false;
    this.clearBucket(entry);
    const tombstones = this.tombstones.get(sessionId);
    tombstones?.delete(entry);
    if (tombstones && tombstones.size === 0) this.tombstones.delete(sessionId);
    if (!this.sessions.has(sessionId)) this.disposedSessions.add(sessionId);
    return true;
  }

  private scheduleDisposeRetry(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.disposeTimer || (entry.disposeAttempts ?? 0) >= SUBAGENT_DISPOSE_RETRY_LIMIT) return;
    entry.disposeTimer = setTimeout(() => {
      entry.disposeTimer = undefined;
      if (!entry.disposing) return;
      const isCurrent = this.sessions.get(sessionId) === entry;
      const isTombstone = this.tombstones.get(sessionId)?.has(entry) ?? false;
      if (!isCurrent && !isTombstone) return;
      entry.disposeAttempts = (entry.disposeAttempts ?? 0) + 1;
      void this.stopEntry(sessionId, entry, undefined, true)
        .then(() => {
          if (!entry.disposing) return;
          const finalized = this.sessions.get(sessionId) === entry
            ? this.finalizeDisposedSession(sessionId, entry)
            : this.finalizeTombstone(sessionId, entry);
          if (!finalized) this.scheduleDisposeRetry(sessionId, entry);
        })
        .catch(() => this.scheduleDisposeRetry(sessionId, entry));
    }, SUBAGENT_STOP_SETTLE_MS);
    entry.disposeTimer.unref?.();
  }

  /**
   * Stop running subagents for `sessionId`.
   * - Single-item stop (`suppressDelivery: false`, default): stops target(s) and
   *   allows automatic `"stopped"` delivery back to the main AI.
   * - Stop All (`suppressDelivery: true`): stops target(s), suppresses their
   *   automatic delivery, and clears any already-pending deliveries for the session.
   */
  async stop(
    sessionId: string,
    delegationIds?: readonly string[],
    options: { suppressDelivery?: boolean; expectedExecutions?: Record<string, number> } = {},
  ): Promise<{
    stopped: string[];
    stopPending: Array<{ delegationId: string; status: string }>;
    notFound: string[];
  }> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return { stopped: [], stopPending: [], notFound: delegationIds ? [...delegationIds] : [] };
    }
    // 先核对整批执行版本，过期的停止请求也不得清除新执行的待发回报。
    for (const id of delegationIds ?? []) {
      const expected = options.expectedExecutions?.[id];
      const record = entry.delegations.get(id);
      if (record && expected !== undefined && expected !== (record.execution ?? 1)) {
        throw new Error("Subagent execution changed; refresh before stopping.");
      }
    }
    return this.stopEntry(sessionId, entry, delegationIds, options.suppressDelivery === true);
  }

  private async stopEntry(
    sessionId: string,
    entry: SessionBucket<T>,
    delegationIds: readonly string[] | undefined,
    suppress: boolean,
  ): Promise<{
    stopped: string[];
    stopPending: Array<{ delegationId: string; status: string }>;
    notFound: string[];
  }> {
    if (suppress && (!delegationIds || delegationIds.length === 0)) {
      this.suppressBucketDeliveries(entry);
    }

    const targets: T[] = [];
    const notFound: string[] = [];
    if (delegationIds && delegationIds.length > 0) {
      for (const id of new Set(delegationIds)) {
        const record = entry.delegations.get(id);
        if (!record) {
          notFound.push(id);
        } else {
          targets.push(record);
        }
      }
    } else {
      for (const record of entry.delegations.values()) {
        if (record.status === "running") targets.push(record);
      }
    }

    const active: T[] = [];
    for (const record of targets) {
      if (suppress) {
        record.suppressDelivery = true;
        const id = deliveryIdFor(record);
        entry.pendingDeliveries.delete(id);
        entry.inFlight.delete(id);
      }
      if (record.status === "running") active.push(record);
    }
    this.scheduleLeaseTimer(sessionId, entry);

    if (active.length > 0) {
      const request = !entry.disposing && this.hooks.requestStop?.(sessionId, active.map(record => record.delegationId));
      if (request) {
        await request;
      } else {
        for (const record of active) {
          record.stopRequested = true;
          record.abort();
        }
        if (!entry.disposing && this.sessions.get(sessionId) === entry) this.notifyStatusChanged(sessionId);
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(active.map(record => record.completion)),
          new Promise<void>(resolve => { timeout = setTimeout(resolve, SUBAGENT_STOP_SETTLE_MS); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }

    const stopped: string[] = [];
    const stopPending: Array<{ delegationId: string; status: string }> = [];
    for (const record of active) {
      if (record.status === "running") {
        stopPending.push({ delegationId: record.delegationId, status: record.status });
      } else {
        stopped.push(record.delegationId);
      }
    }

    if (!entry.disposing && this.sessions.get(sessionId) === entry) {
      this.notifyStatusChanged(sessionId);
    }
    return { stopped, stopPending, notFound };
  }

  /** Permanently tear down all subagents for a deleted or closed session. */
  async disposeSession(sessionId: string): Promise<void> {
    const current = this.sessions.get(sessionId);
    if (current) {
      current.disposing = true;
      // Hide the closing session immediately; late settlements never re-emit it.
      this.notifyStatusChanged(sessionId);
      await this.stopEntry(sessionId, current, undefined, true);
      // Cooperative abort did not settle every delegate yet. Keep a disposing
      // tombstone that still tracks and retries the stop, and finalizes when the
      // last running record settles; late settlements must not resurrect a bucket.
      if (!this.finalizeDisposedSession(sessionId, current)) {
        this.scheduleDisposeRetry(sessionId, current);
      }
    }
    for (const tombstone of [...(this.tombstones.get(sessionId) ?? [])]) {
      tombstone.disposing = true;
      this.scheduleDisposeRetry(sessionId, tombstone);
    }
  }
}
