import type { AgentEventEnvelope } from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import type { RequestWait } from "../../../shared/request-wait";

export type BackgroundProbe = (sessionId: string, sources?: Set<string>, detail?: RequestWait) => Promise<boolean>;

type Wait = {
  turnId: string;
  active: string[];
  probe: BackgroundProbe;
  detail: RequestWait;
  stopped?: "turn" | "all";
  timer?: ReturnType<typeof setTimeout>;
  retry?: () => Promise<unknown>;
  settling?: Promise<unknown>;
};

function continuationSource(origin?: TrustedBackgroundContinuation) {
  if (origin?.kind !== "subagent") return origin?.sourceTurnId;
  const source = origin.deliveries[0]?.originTurnId;
  return origin.deliveries.every(item => item.originTurnId === source) ? source : undefined;
}

export function createRequestLifecycle(deps: {
  busy: (sessionId: string) => boolean;
  released: (sessionId: string, turnId: string, keepDelegates?: boolean) => void;
  log: (error: unknown) => void;
}) {
  const waiting = new Map<string, Wait>();
  const terminals = new Map<string, Map<string, AgentEventEnvelope>>();
  const latestTurn = new Map<string, string>();
  const roots = new Map<string, Map<string, string>>();
  const late = new Map<string, Set<string>>();
  const cancelled = new Map<string, Set<string>>();

  function continuationRoot(sessionId: string, origin?: TrustedBackgroundContinuation) {
    const source = continuationSource(origin);
    if (!source) return undefined;
    const retained = origin?.kind === "subagent" ? undefined : origin?.requestId;
    return roots.get(sessionId)?.get(source) ?? retained ?? source;
  }

  function forget(sessionId: string) {
    clearTimeout(waiting.get(sessionId)?.timer);
    waiting.delete(sessionId);
    latestTurn.delete(sessionId);
    roots.delete(sessionId);
    late.delete(sessionId);
  }

  function schedule(sessionId: string, wait: Wait) {
    clearTimeout(wait.timer);
    wait.timer = setTimeout(() => void reconcile(sessionId), 2000);
    wait.timer.unref();
  }

  function release(sessionId: string, wait: Wait) {
    forget(sessionId);
    deps.released(sessionId, wait.turnId, wait.stopped === "turn");
  }

  async function reconcile(sessionId: string) {
    const wait = waiting.get(sessionId);
    if (!wait) return;
    if (wait.retry && !deps.busy(sessionId)) {
      try {
        await (wait.settling ??= wait.retry());
        wait.retry = undefined;
      } catch (error) {
        deps.log(error);
        if (waiting.get(sessionId) === wait) schedule(sessionId, wait);
        return;
      } finally {
        wait.settling = undefined;
      }
      if (waiting.get(sessionId) !== wait) return;
    }
    if (deps.busy(sessionId)) return schedule(sessionId, wait);
    if (wait.stopped) return release(sessionId, wait);
    const detail: RequestWait = { reason: "checking", since: wait.detail.since };
    const pending = await wait.probe(sessionId, undefined, detail).catch(error => {
      detail.reason = "checkFailed";
      deps.log(error);
      return true;
    });
    if (waiting.get(sessionId) !== wait) return;
    if (pending) wait.detail = detail;
    if (pending || deps.busy(sessionId)) return schedule(sessionId, wait);
    release(sessionId, wait);
  }

  return {
    continuationRoot,
    retrySettlement(sessionId: string, turnId: string, retry: () => Promise<unknown>) {
      const wait = waiting.get(sessionId);
      if (wait?.turnId === turnId) wait.retry = retry;
    },
    settling: (sessionId: string) => !!waiting.get(sessionId)?.retry,
    cancel(sessionId: string) {
      const suppressed = cancelled.get(sessionId) ?? new Set<string>();
      for (const id of roots.get(sessionId)?.keys() ?? []) suppressed.add(id);
      cancelled.set(sessionId, suppressed);
    },
    assertAdmission(sessionId: string, origin?: TrustedBackgroundContinuation) {
      const suppressed = cancelled.get(sessionId);
      const blocked = origin?.kind === "subagent"
        ? origin.deliveries.some(item => item.originTurnId && suppressed?.has(item.originTurnId))
        : origin?.sourceTurnId && suppressed?.has(origin.sourceTurnId);
      if (blocked) {
        throw Object.assign(new Error("Background delivery cancelled"), { errorCode: "PERMISSION_DENIED" });
      }
      if (waiting.get(sessionId)?.retry) {
        throw Object.assign(new Error("Source settlement pending"), { errorCode: "AGENT_BUSY" });
      }
    },
    bind(sessionId: string, turnId: string, origin?: TrustedBackgroundContinuation, requestId = continuationRoot(sessionId, origin)) {
      const previous = waiting.get(sessionId);
      latestTurn.set(sessionId, turnId);
      const owners = roots.get(sessionId) ?? new Map<string, string>();
      const source = continuationSource(origin);
      const root = requestId ?? turnId;
      if (origin && (!source || !owners.has(source))) {
        const suppressed = late.get(sessionId) ?? new Set<string>();
        suppressed.add(root);
        late.set(sessionId, suppressed);
      }
      owners.set(turnId, root);
      roots.set(sessionId, owners);
      if (previous) {
        clearTimeout(previous.timer);
        waiting.set(sessionId, { turnId, probe: previous.probe, detail: previous.detail, active: [...new Set([...previous.active, root, turnId])] });
      }
      return root;
    },
    canAnnounce(sessionId: string, turnId: string) {
      const root = roots.get(sessionId)?.get(turnId) ?? turnId;
      return !late.get(sessionId)?.has(root) && !cancelled.get(sessionId)?.has(root);
    },
    waiting: (sessionId: string) => !!waiting.get(sessionId)?.active.length,
    activity: () => Object.fromEntries([...waiting].filter(([, wait]) => !wait.stopped).map(([id, wait]) => [id, wait.active])),
    active: (sessionId: string) => waiting.get(sessionId)?.active,
    detail(sessionId: string): RequestWait | undefined {
      const wait = waiting.get(sessionId);
      if (!wait || wait.stopped) return undefined;
      return wait.retry ? { ...wait.detail, reason: "settlementFailed" } : wait.detail;
    },
    stopWaiting(sessionId: string, scope: "turn" | "all" = "turn") {
      const wait = waiting.get(sessionId);
      if (!wait || wait.stopped) return false;
      // 停止等待不丢弃尚未落盘的终态，也不杀掉独立后台命令。
      wait.stopped = scope;
      if (wait.retry) wait.active = [];
      else release(sessionId, wait);
      return true;
    },
    project(envelope: AgentEventEnvelope) {
      const starts = envelope.event.type === "agent_start" || envelope.event.type === "turn_start";
      const active = starts && waiting.get(envelope.sessionId)?.active;
      return active ? { ...envelope, requestTurnIds: active } : envelope;
    },
    defer(envelope: AgentEventEnvelope) {
      if (!envelope.turnId || envelope.parentToolCallId ||
          (envelope.event.type !== "agent_end" && envelope.event.type !== "error")) return false;
      const turns = terminals.get(envelope.sessionId) ?? new Map<string, AgentEventEnvelope>();
      if (!turns.has(envelope.turnId)) turns.set(envelope.turnId, envelope);
      terminals.set(envelope.sessionId, turns);
      return true;
    },
    settle(sessionId: string, turnId: string, pending: boolean, probe?: BackgroundProbe, sources?: Set<string>, detail: RequestWait = { reason: "checking", since: Date.now() }) {
      const turns = terminals.get(sessionId);
      const terminal = turns?.get(turnId);
      turns?.delete(turnId);
      if (!turns?.size) terminals.delete(sessionId);
      // An older finalizer may consume its event, never a newer turn's wait.
      const owner = latestTurn.get(sessionId);
      if (owner && owner !== turnId) {
        return terminal ? { ...terminal, requestPending: pending } : undefined;
      }
      clearTimeout(waiting.get(sessionId)?.timer);
      waiting.delete(sessionId);
      if (!pending) forget(sessionId);
      if (pending && probe) {
        const ids = sources?.size ? [...sources] : [turnId];
        const active = [...new Set(ids.flatMap(id => [roots.get(sessionId)?.get(id) ?? id, id]))];
        const wait = { turnId, probe, active, detail };
        waiting.set(sessionId, wait);
        schedule(sessionId, wait);
      }
      return terminal ? { ...terminal, requestPending: pending, requestTurnIds: waiting.get(sessionId)?.active } : undefined;
    },
    reconcile,
    forget(sessionId: string) {
      forget(sessionId);
      terminals.delete(sessionId);
      cancelled.delete(sessionId);
    },
    dispose() {
      for (const sessionId of waiting.keys()) forget(sessionId);
      terminals.clear();
      latestTurn.clear();
      roots.clear();
      late.clear();
      cancelled.clear();
    },
  };
}
