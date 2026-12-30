import { app, type DownloadItem } from "electron";
import type { MainProcessState } from "./bootstrap/main-state";
import type { PluginRuntime } from "./plugin-runtime";

// 返回任务原定到期时间，冷启动提前量由管理中心统一扣除。
type Activity = { busy: boolean; nextWakeAt: number | null };
type Background = { tasks: { state: string; continuation?: string }[] };
type Terminal = { ok: boolean; sessions: { status: string; hostKeyPending?: unknown }[] };
const occupied: Activity = { busy: true, nextWakeAt: null };
const downloads = new Set<DownloadItem>();
const terminal = "cc.fee.pi-terminal";
let probe: () => Promise<Activity>;

app.on("session-created", current => {
  current.on("will-download", (_event, item) => {
    downloads.add(item);
    item.once("done", () => downloads.delete(item));
  });
});

export function bindCloudActivity(state: MainProcessState, plugins: PluginRuntime, busy: () => boolean) {
  probe = async () => {
    const { host, sidecar, agentHostBridge: bridge } = state;
    if (!host || !sidecar || !bridge) return occupied;
    const localWork = () => !state.applicationBooted || state.quitting || busy() || downloads.size > 0 ||
      Object.keys(bridge.requests.activity()).length > 0 || bridge.agentHost.queue.hasQueuedTurns();
    if (localWork()) return occupied;
    const loaded = plugins.getLoaded(terminal);
    const [schedule, background, continuations, plans, health, subagents, sessions] = await Promise.all([
      host.call<Activity>("goals.cloudActivity", {}, 5000),
      host.call<Background>("backgroundTasks.list", {}, 5000),
      host.call<{ tasks: unknown[]; pending: unknown[] }>("backgroundContinuations.list", {}, 5000),
      host.call<{ executions: unknown[] }>("plans.queuedExecutions", {}, 5000),
      sidecar.call<{ busy: boolean }>("sidecar.health", {}, 5000),
      sidecar.call<{ sessionIds: string[] }>("agent.listSubagents", { activeSessionIdsOnly: true }, 5000),
      loaded ? plugins.invokePanelBridge(terminal, "term.sessions.list", {}) as Promise<Terminal> : null,
      bridge.agentHost.start(),
    ]);
    if (state.host !== host || state.sidecar !== sidecar || state.agentHostBridge !== bridge ||
        plugins.getLoaded(terminal) !== loaded || localWork()) return occupied;
    // 终端没有前台作业标记，保留存活的 shell 和 SSH 连接。
    if (loaded && (!sessions?.ok || sessions.sessions.some(s => s.hostKeyPending != null ||
        !["closed", "failed"].includes(s.status)))) return occupied;
    if (health.busy !== false || subagents.sessionIds.length || plans.executions.length ||
        continuations.tasks.length || continuations.pending.length || background.tasks.some(task =>
          !["exited", "failed", "stopped"].includes(task.state) || (task.continuation !== undefined &&
          !["started", "consumed", "cancelled", "failed"].includes(task.continuation)))) return occupied;
    return schedule;
  };
}

export async function cloudActivity(): Promise<Activity> {
  if (!probe) return occupied;
  return probe();
}
