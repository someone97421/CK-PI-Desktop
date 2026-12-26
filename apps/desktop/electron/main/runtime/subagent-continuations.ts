import type { AgentEventEnvelope, SubagentDeliveryItem, SubagentLiveSummary } from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import type { RequestWait } from "../../../shared/request-wait";
import { createBackgroundContinuationCoordinator, createContinuationCircuitBreaker } from "./background-continuations";
import { bindReportBatch, newBatch, observePromptReceipt, type DeliveryClient, type ReportBatch } from "./subagent-handoff";
import { createSubagentRecovery } from "./subagent-recovery";

type DeliveryIds = { sessionId: string; ids: string[] };
type CoordinatorDeps = {
  getSidecar: () => DeliveryClient | null;
  getHost: () => DeliveryClient | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  onChanged?: (sessionId: string, rows: SubagentLiveSummary[]) => void;
  acquireSessionOperation?: (sessionId: string) => Promise<() => void>;
  onRecoveredTask?: (sessionId: string, message: import("@pi-desktop/shared").UiMessage) => void;
};
const permanent = new Set(["NOT_FOUND", "SESSION_NOT_FOUND", "PERMISSION_DENIED", "FORBIDDEN", "INVALID_ARGUMENT", "INVALID_PARAMS",
  "MODE_CONTINUATION_SKIPPED", "MODEL_NOT_CONFIGURED", "PROVIDER_NOT_CONFIGURED", "MODEL_NOT_FOUND", "PROVIDER_NOT_FOUND"]);
function errorCode(error: unknown) {
  const value = error as { errorCode?: string; code?: string | number; data?: { errorCode?: string } } | null;
  return value?.errorCode ?? value?.data?.errorCode ?? value?.code;
}
const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));

/** The scheduler owns the queue and leases. Main owns attempted membership and
 * turn receipts. A lease expiring must never turn an ACK retry into a prompt. */
export function createSubagentContinuationCoordinator(deps: CoordinatorDeps & {
  circuitBreaker?: ReturnType<typeof createContinuationCircuitBreaker>;
  onCircuitBreakerTripped?: (sessionId: string, ids: string[]) => void;
  onSettledNotify?: (sessionId: string, deliveries: readonly SubagentDeliveryItem[]) => void;
  onSessionSettledWithoutStart?: (sessionId: string) => void;
  onAcknowledged?: (sessionId: string) => void;
  debounceMs?: number;
}) {
  const recovery = createSubagentRecovery(deps);
  const batches = new Map<string, ReportBatch>();
  const pendingAcks = new Map<ReportBatch, Set<string>>();
  const debounceMs = deps.debounceMs ?? 350;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity, next = Infinity, readFailures = 0;
  let running = false, disposed = false;
  // Invalidates a pending list/claim even when the session had no batch yet.
  const fences = new Map<string, number>();
  const inspectedDuringDrain = new Set<string>();
  let revision = 0;
  function schedule(delay: number) {
    if (disposed || deps.isQuitting()) return;
    const at = Date.now() + Math.max(0, delay);
    if (running) { next = Math.min(next, at); return; }
    if (scheduledAt <= at) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(() => { scheduledAt = Infinity; void drain(); }, Math.max(0, delay));
  }
  const wake = () => schedule(debounceMs);
  function current(batch: ReportBatch) {
    return !disposed && !deps.isQuitting() && !batch.cancelled && batches.get(batch.key) === batch;
  }
  function cancel(sessionId: string, ids?: string[]) {
    fences.set(sessionId, ++revision);
    for (const batch of batches.values()) {
      if (batch.sessionId !== sessionId || (ids && !batch.deliveries.some(d => ids.includes(d.delegationId)))) continue;
      batch.cancelled = true;
      pendingAcks.delete(batch);
      batches.delete(batch.key);
    }
    recovery.cancel(sessionId, ids);
  }
  // 只撤销尚未发给模型的重试。已发出的请求仍由原回执决定结果，不能重发。
  function retire(batch: ReportBatch, ids: ReadonlySet<string>) {
    if (batch.recovered || batch.dispatch || batch.acceptedTurnId || batch.rejected || pendingAcks.has(batch)) return false;
    const remaining = batch.deliveries.filter(item => !ids.has(item.deliveryId ?? item.delegationId));
    if (remaining.length === batch.ids.length) return false;
    batches.delete(batch.key);
    if (remaining.length) {
      // 已尝试落盘时沿用原消息与重绑凭据，只对剩余执行重新领取和确认。
      const nextBatch = newBatch(batch.sessionId, batch.source, remaining);
      // 写入回执还在路上时，重试必须同时携带本次和上次可能绑定的回合。
      const written = batch.written?.turnId === batch.attempted?.turnId ? batch.written : undefined;
      batches.set(nextBatch.key, { ...batch, key: nextBatch.key, ids: nextBatch.ids, deliveries: remaining, written });
    }
    batch.cancelled = true;
    return true;
  }
  function lifecycle(owner: DeliveryClient, payload: unknown) {
    const event = payload as { phase?: string; sessionId?: string; ids?: string[] };
    if (event?.phase !== "inspected") return recovery.lifecycle(owner, payload);
    if (disposed || owner !== deps.getSidecar() || !event.sessionId || !Array.isArray(event.ids) || !event.ids.length) return;
    const ids = new Set(event.ids);
    for (const batch of batches.values()) {
      if (batch.source !== owner || batch.sessionId !== event.sessionId || retire(batch, ids)) continue;
      // 已发出但接收尚不明确的批次，保留原回执与恢复提示。
      for (const id of batch.ids) ids.delete(id);
    }
    if (!ids.size) return;
    if (running) for (const id of ids) inspectedDuringDrain.add(recovery.key(event.sessionId, id));
    recovery.forgetDeliveries(owner, event.sessionId, ids);
    deps.onAcknowledged?.(event.sessionId);
    wake();
  }
  async function acknowledge(batch: ReportBatch) {
    const remaining = pendingAcks.get(batch) ?? new Set(batch.ids);
    pendingAcks.set(batch, remaining);
    while (current(batch) && batch.source === deps.getSidecar() && remaining.size) {
      const chunk = [...remaining].slice(0, 100);
      for (let n = 0; n < 4 && current(batch) && batch.source === deps.getSidecar(); n++) {
        try {
          const result = await batch.source.call<{ ok?: boolean; acknowledged?: unknown }>(
            "agent.ackSubagentDeliveries", { sessionId: batch.sessionId, ids: chunk.filter(id => remaining.has(id)) },
          );
          if (result?.ok !== false && Array.isArray(result?.acknowledged)) {
            for (const id of result.acknowledged) if (chunk.includes(id)) remaining.delete(id);
          }
        } catch (error) { deps.log("Subagent acknowledgement failed", error); }
        if (chunk.every(id => !remaining.has(id))) break;
        if (n < 3) await new Promise(resolve => setTimeout(resolve, 50 * 2 ** n));
      }
      if (chunk.some(id => remaining.has(id))) {
        schedule(backoff(batch.receiptRetries++));
        return;
      }
    }
    if (!current(batch)) return;
    pendingAcks.delete(batch);
    batches.delete(batch.key);
    if (batch.rejected) deps.onSessionSettledWithoutStart?.(batch.sessionId);
    else if (batch.acceptedTurnId) deps.onAcknowledged?.(batch.sessionId);
  }
  async function finish(batch: ReportBatch) {
    if (!current(batch)) return;
    recovery.show(batch, batch.rejected ? "delivery_rejected" : undefined);
    await acknowledge(batch);
  }
  function unreadItems(sessionId: string, items: SubagentDeliveryItem[]) {
    return items.filter(item => !inspectedDuringDrain.has(recovery.key(sessionId, item.deliveryId ?? item.delegationId)));
  }
  async function dispatch(batch: ReportBatch, host: DeliveryClient, sidecar: DeliveryClient) {
    if (!current(batch) || host !== deps.getHost() || sidecar !== deps.getSidecar()) return;
    const { sessionId, deliveries } = batch;
    const checks = deliveries.map(d => deps.circuitBreaker?.inspect(sessionId, "subagent",
      d.status === "failed" || d.status === "timed_out" ? d.error?.code : undefined, d.delegationId));
    if (checks.every(check => check?.blocked)) {
      deps.onCircuitBreakerTripped?.(sessionId, batch.ids);
      batch.rejected = "REPEATED_FAILURE";
      recovery.show(batch);
      return acknowledge(batch);
    }
    try {
      const origin = bindReportBatch(batch, host, sidecar);
      if (checks.length === 1 && checks[0]?.repeated) Object.assign(origin, checks[0].repeated);
      await deps.start(sessionId, origin);
      for (const check of checks) check?.record();
    } catch (error) {
      if (!current(batch)) {
        // 准入期间部分报告已读，旧请求被撤销。立即归还其余租约，不必等到过期。
        const unread = unreadItems(sessionId, deliveries);
        if (unread.length && unread.length < deliveries.length && !disposed && sidecar === deps.getSidecar()) {
          await sidecar.call("agent.requeueSubagentDeliveries", { sessionId, deliveries: unread });
        }
        return;
      }
      if (batch.acceptedTurnId) return finish(batch);
      const code = errorCode(error);
      if (typeof code === "string" && permanent.has(code)) {
        deps.log("Subagent continuation was permanently rejected", code);
        batch.rejected = code;
        return finish(batch);
      }
      const rpc = error as { code?: unknown; data?: { promptAccepted?: unknown } } | null;
      const notStarted = typeof rpc?.code === "number" && rpc.data?.promptAccepted === false;
      if (batch.dispatch && !notStarted && code !== "AGENT_BUSY") {
        // Await a matching native event; a missing RPC response proves neither
        // success nor rejection. Ignore future lease replays of these IDs.
        recovery.show(batch, "delivery_unconfirmed");
        deps.log("Subagent continuation acceptance unconfirmed", code);
        schedule(backoff(batch.receiptRetries++));
        return;
      }
      batch.dispatch = undefined;
      const busy = code === "AGENT_BUSY";
      if (!busy && batch.deliveryRetries >= 5) {
        batch.rejected = typeof code === "string" ? code : "DELIVERY_RETRY_EXHAUSTED";
        deps.log("Subagent continuation retries exhausted", batch.rejected);
        return finish(batch);
      }
      if (!busy) {
        deps.log("Subagent continuation could not start; requeueing", code);
        recovery.show(batch, "delivery_unconfirmed");
      }
      const delay = busy ? 1000 : backoff(batch.deliveryRetries++);
      batch.retryAt = Date.now() + delay;
      if (batch.source === deps.getSidecar()) {
        try {
          const result = await batch.source.call<{ ok?: boolean }>("agent.requeueSubagentDeliveries", { sessionId, deliveries });
          if (result?.ok === false) deps.log("Subagent requeue rejected; awaiting lease", code);
        } catch (cause) { deps.log("Subagent requeue failed; awaiting lease", cause); }
      }
      schedule(delay);
      return;
    }
    await finish(batch);
  }
  async function checkDispatch(batch: ReportBatch, sidecar: DeliveryClient) {
    const dispatch = batch.dispatch;
    if (!dispatch || dispatch.sidecar !== sidecar) return;
    const result = await sidecar.call<{ status?: { isRunning?: boolean } }>("agent.getStatus", { sessionId: batch.sessionId });
    if (!current(batch) || dispatch !== batch.dispatch || sidecar !== deps.getSidecar()) return;
    if (batch.acceptedTurnId) return finish(batch);
    if (result.status?.isRunning !== false) return schedule(backoff(batch.receiptRetries++));
    batch.rejected = "DELIVERY_UNCONFIRMED";
    batch.dispatch = undefined;
    recovery.show(batch, "delivery_unconfirmed");
    await acknowledge(batch);
  }
  async function drain() {
    if (disposed || deps.isQuitting() || running) return;
    running = true;
    const sidecar = deps.getSidecar(), host = deps.getHost(), readRevision = revision;
    const valid = (sid: string) => !disposed && !deps.isQuitting() && deps.getSidecar() === sidecar &&
      deps.getHost() === host && (fences.get(sid) ?? 0) <= readRevision;
    try {
      if (!sidecar || !host) return;
      for (const batch of [...batches.values()]) {
        if (pendingAcks.has(batch)) await acknowledge(batch);
        else if (batch.acceptedTurnId) await finish(batch);
        else if (batch.dispatch) await checkDispatch(batch, sidecar).catch(error => {
          deps.log("Subagent receipt status unavailable", error);
          schedule(backoff(batch.receiptRetries++));
        });
      }
      const { sessions, inFlight } = await sidecar.call<{ sessions: DeliveryIds[]; inFlight?: DeliveryIds[] }>("agent.listPendingSubagentDeliveries", {});
      readFailures = 0;
      const pending = new Map(sessions.map(s => [s.sessionId, new Set(s.ids)]));
      // 只有同一调度器的完整快照能证明报告已经离队；仅凭待领取列表不能排除租约。
      if (inFlight) {
        const leased = new Map(inFlight.map(s => [s.sessionId, new Set(s.ids)]));
        const drained = new Set<string>();
        for (const batch of batches.values()) {
          const { sessionId } = batch;
          if (!valid(sessionId) || batch.source !== sidecar) continue;
          const gone = new Set(batch.ids.filter(id => !pending.get(sessionId)?.has(id) && !leased.get(sessionId)?.has(id)));
          if (!gone.size || !retire(batch, gone)) continue;
          recovery.forgetDeliveries(sidecar, sessionId, gone);
          drained.add(sessionId);
        }
        for (const sessionId of drained) deps.onAcknowledged?.(sessionId);
      }
      const existing = [...batches.values()];
      const reserved = new Set(existing.flatMap(b => b.ids.map(id => recovery.key(b.sessionId, id))));
      // New work is independent of retry backoff, including in the same session.
      for (const { sessionId, ids } of sessions) {
        if (!valid(sessionId)) continue;
        const fresh = ids.filter(id => !reserved.has(recovery.key(sessionId, id)));
        if (!fresh.length) continue;
        const { deliveries } = await sidecar.call<{ deliveries: SubagentDeliveryItem[] }>("agent.claimSubagentDeliveries", { sessionId, ids: fresh });
        if (!valid(sessionId) || !deliveries.length) continue;
        const groups = new Map<string | undefined, SubagentDeliveryItem[]>();
        for (const item of deliveries) {
          const group = groups.get(item.originTurnId) ?? [];
          group.push(item);
          groups.set(item.originTurnId, group);
        }
        for (const group of groups.values()) {
          if (!valid(sessionId)) break;
          const unread = unreadItems(sessionId, group);
          if (!unread.length) continue;
          const batch = newBatch(sessionId, sidecar, unread);
          batches.set(batch.key, batch);
          deps.onSettledNotify?.(sessionId, unread);
          await dispatch(batch, host, sidecar);
        }
      }
      for (const batch of existing) {
        const { sessionId, ids } = batch;
        if (!valid(sessionId) || !current(batch) || batch.dispatch || pendingAcks.has(batch)) continue;
        const delay = batch.retryAt - Date.now();
        if (delay > 0) { schedule(delay); continue; }
        if (!batch.recovered) {
          if (batch.source !== sidecar || !ids.every(id => pending.get(sessionId)?.has(id))) continue;
          const { deliveries } = await sidecar.call<{ deliveries: SubagentDeliveryItem[] }>("agent.claimSubagentDeliveries", { sessionId, ids });
          if (!valid(sessionId)) continue;
          // 快照与领取之间也可能发生确认，立即归还领到的剩余项，避免卡到租约过期。
          const claimed = new Set(deliveries.map(item => item.deliveryId ?? item.delegationId));
          if (!current(batch) || !ids.every(id => claimed.has(id))) {
            const unread = unreadItems(sessionId, deliveries);
            if (unread.length) await sidecar.call("agent.requeueSubagentDeliveries", { sessionId, deliveries: unread });
            wake();
            continue;
          }
        }
        await dispatch(batch, host, sidecar);
      }
    } catch (error) {
      const code = errorCode(error);
      if (code !== "METHOD_NOT_FOUND" && code !== -32601) {
        deps.log("Subagent continuation check failed", error);
        schedule(backoff(readFailures++));
      }
    } finally {
      running = false;
      fences.clear();
      inspectedDuringDrain.clear();
      const at = next;
      next = Infinity;
      if (Number.isFinite(at)) schedule(at - Date.now());
    }
  }
  async function exited(source: DeliveryClient, confirmed: boolean) {
    if (disposed || deps.isQuitting()) return;
    const claimed = new Set<string>();
    for (const batch of batches.values()) {
      const lostDispatch = confirmed && batch.dispatch?.sidecar === source;
      if (batch.source !== source && !lostDispatch) continue;
      for (const id of batch.ids) claimed.add(recovery.key(batch.sessionId, id));
      if (batch.acceptedTurnId || pendingAcks.has(batch)) continue;
      if (lostDispatch) {
        // No further receipt can arrive. Retain the result, not the dead
        // dispatch or permission to replay a possibly accepted prompt.
        batch.cancelled = true;
        batch.dispatch = undefined;
        batches.delete(batch.key);
        recovery.show(batch, "delivery_unconfirmed");
        continue;
      }
      batch.recovered = true;
      recovery.show(batch, "delivery_unconfirmed");
    }
    await recovery.exited(source, confirmed, claimed, (sessionId, delivery) => {
      const batch = newBatch(sessionId, source, [delivery]);
      batch.recovered = true;
      batches.set(batch.key, batch);
      recovery.show(batch, "delivery_unconfirmed");
    });
    wake();
  }
  return {
    wake, cancel, exited, lifecycle, status: recovery.status, list: recovery.list,
    observe(sidecar: DeliveryClient, event: AgentEventEnvelope) {
      for (const batch of batches.values()) if (observePromptReceipt(batch, sidecar, event)) wake();
    },
    hasOutstandingWork: () => batches.size > 0 || recovery.hasOutstandingWork(),
    pending(sessionId: string, sources?: Set<string>) {
      let pending = recovery.recovering(sessionId);
      for (const batch of batches.values()) {
        if (batch.sessionId !== sessionId || batch.acceptedTurnId || batch.rejected) continue;
        pending = true;
        for (const item of batch.deliveries) if (item.originTurnId) sources?.add(item.originTurnId);
      }
      return pending;
    },
    received: (sessionId: string) => [...batches.values()].flatMap(batch =>
      batch.sessionId === sessionId && (batch.acceptedTurnId || batch.rejected) ? batch.ids : []),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      for (const batch of batches.values()) batch.cancelled = true;
      batches.clear(); pendingAcks.clear(); fences.clear(); recovery.dispose();
    },
  };
}

/** A failed query is not proof that background work has drained. */
export async function sessionHasPendingBackgroundWork(sessionId: string, getSidecar: CoordinatorDeps["getSidecar"], getHost: CoordinatorDeps["getHost"], acceptedDeliveryIds: string[] = [], sources?: Set<string>, detail?: RequestWait) {
  const sidecar = getSidecar(), host = getHost();
  let pending = false;
  if (sidecar) {
    const info = await sidecar.call<{ subagents?: { status?: string }[]; pendingDeliveryCount?: number; pendingTurnIds?: string[]; hasActiveOrPending?: boolean }>(
      "agent.listSubagents", { sessionId, ...(acceptedDeliveryIds.length ? { acceptedDeliveryIds } : {}) },
    ).catch(() => {
      pending = true;
      if (detail) detail.reason = "subagentCheckFailed";
      return null;
    });
    for (const turnId of info?.pendingTurnIds ?? []) sources?.add(turnId);
    const running = info?.subagents?.some(item => item.status === "running");
    if (running || info?.hasActiveOrPending || (!acceptedDeliveryIds.length && (info?.pendingDeliveryCount ?? 0) > 0)) {
      pending = true;
      if (detail) detail.reason = running ? "subagents" : "reports";
    }
  }
  if (host) {
    try {
      const intents = await host.call<{ tasks?: { sessionId?: string }[]; pending?: { sessionId: string; sourceTurnId?: string }[] }>("backgroundContinuations.list", {});
      const commands = intents.pending?.filter(task => task.sessionId === sessionId);
      for (const task of commands ?? []) if (task.sourceTurnId) sources?.add(task.sourceTurnId);
      // pending 已包含运行中和待投递的有限命令，不再让无关的全量任务查询阻塞收尾。
      const hasCommands = commands ? commands.length > 0 :
        (await host.call<{ tasks?: { sessionId?: string; state?: string; kind?: string }[] }>("backgroundTasks.list")).tasks?.some(
          task => task.sessionId === sessionId && task.state === "running" && task.kind === "yielded");
      if (hasCommands || intents.tasks?.some(task => task.sessionId === sessionId)) {
        if (detail && detail.reason !== "subagentCheckFailed") detail.reason = pending ? "both" : "commands";
        return true;
      }
    } catch {
      if (detail) detail.reason = detail.reason === "subagentCheckFailed" ? "checkFailed" : "commandCheckFailed";
      return true;
    }
  }
  return pending;
}

export function createAsyncContinuationServices(deps: CoordinatorDeps & {
  sendToast: (message: string) => void;
  shouldNotifySession: (sessionId: string) => boolean;
  notifyPaused: (sessionId: string, message: string) => void;
  getLocale: () => string;
  onSessionDrained: (sessionId: string) => void;
}) {
  const circuitBreaker = createContinuationCircuitBreaker();
  const catalog = () => catalogs[resolveLocale(deps.getLocale())].taskDock;
  function notifyPaused(sessionId: string, source: string, count: number) {
    const message = catalog().toastCircuitBreakerTripped;
    deps.notifyPaused(sessionId, `${source} × ${count} · ${message}`);
    if (deps.shouldNotifySession(sessionId)) deps.sendToast(message);
  }
  const backgroundContinuations = createBackgroundContinuationCoordinator({
    ...deps, circuitBreaker,
    onCircuitBreakerTripped: (id, ids) => notifyPaused(id, "Bash", ids.length),
    onSettledNotify(id, count) {
      if (!deps.shouldNotifySession(id)) return;
      const t = catalog();
      deps.sendToast(count === 1 ? t.toastBashFinishedOne : t.toastBashFinishedMany.replace("{{count}}", String(count)));
    },
    onSessionSettledWithoutStart: deps.onSessionDrained,
  });
  const subagentContinuations = createSubagentContinuationCoordinator({
    ...deps, circuitBreaker,
    onCircuitBreakerTripped: (id, ids) => notifyPaused(id, "Task", ids.length),
    onSettledNotify(id, deliveries) {
      if (!deps.shouldNotifySession(id)) return;
      const t = catalog();
      deps.sendToast(deliveries.length === 1
        ? t.toastSubagentFinishedOne.replace("{{name}}", () => deliveries[0].agentName)
        : t.toastSubagentFinishedMany.replace("{{count}}", String(deliveries.length)));
    },
    onSessionSettledWithoutStart: deps.onSessionDrained,
    onAcknowledged: deps.onSessionDrained,
  });
  return {
    circuitBreaker, backgroundContinuations, subagentContinuations,
    async hasPendingBackgroundWork(sessionId: string, sources?: Set<string>, detail?: RequestWait) {
      const sidecar = deps.getSidecar(), host = deps.getHost();
      const pending = await sessionHasPendingBackgroundWork(sessionId, deps.getSidecar, deps.getHost, subagentContinuations.received(sessionId), sources, detail);
      const reports = subagentContinuations.pending(sessionId, sources);
      if (sidecar !== deps.getSidecar() || host !== deps.getHost()) {
        if (detail) detail.reason = "checkFailed";
        return true;
      }
      if (reports && detail && (!pending || detail.reason === "commands")) detail.reason = pending ? "both" : "reports";
      return reports || pending;
    },
    dispose() { backgroundContinuations.dispose(); subagentContinuations.dispose(); },
  };
}
