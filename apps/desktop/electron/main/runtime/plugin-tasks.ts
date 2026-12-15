import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionSummary } from "@pi-desktop/shared";

import type { PluginTaskCheckReason, PluginTaskReport } from "@pi-desktop/plugin-sdk";
export type { PluginTaskReport };
export type PluginTaskCheck = { completed: string[]; report?: PluginTaskReport };
type Owner = { sessionId: string; turnId: string; userAt: number; project: string; permission: string };
type Task = Owner & { pluginId: string; key: string; mode?: "event" };
type Receipt = { pluginId: string; sessionId: string; keys: string[] };
export type PluginTaskDelivery = {
  pluginId: string;
  sessionId: string;
  report: PluginTaskReport;
  receipt?: Receipt;
  claim: (session: SessionSummary, permission: string) => boolean;
};

// 只有主进程拥有的对象身份可以携带回报。来自 Renderer 的同名字段不参与判断。
const deliveries = new WeakMap<object, PluginTaskDelivery>();
export function withPluginDelivery<T extends object>(target: T, delivery: PluginTaskDelivery): T {
  deliveries.set(target, delivery);
  return target;
}
export function pluginDelivery(target: object) { return deliveries.get(target); }

type Dependencies = {
  dataDir: string;
  enabled: (pluginId: string, project: string) => boolean;
  busy: (sessionId: string) => boolean;
  session: (sessionId: string) => Promise<SessionSummary | undefined>;
  check: (pluginId: string, sessionId: string, keys: string[], canReport: boolean, reason?: PluginTaskCheckReason) => Promise<PluginTaskCheck>;
  reported: (pluginId: string, sessionId: string, keys: string[]) => Promise<void>;
  deliver: (delivery: PluginTaskDelivery) => Promise<unknown>;
  warn: (message: string) => void;
};

function matches(owner: Owner, session: SessionSummary | undefined) {
  return session?.id === owner.sessionId && session.mode === "agent" && !session.remoteWorkspace && !session.scheduledRun &&
    (session.projectPath ?? session.temporaryWorkspacePath ?? "") === owner.project &&
    Date.parse(session.lastUserMessageAt ?? "") === owner.userAt;
}

/** 仅保存调用归属和插件工作键。媒体、回报正文和登录信息不进队列。 */
export class PluginTasks {
  private readonly file: string;
  private readonly deps: Dependencies;
  private readonly turns = new Map<string, Owner>();
  private tasks: Task[] = [];
  private timer?: NodeJS.Timeout;
  private recoveryTimer?: NodeJS.Timeout;
  private readonly checking = new Set<string>();
  private readonly notifications = new Map<string, "event" | "restore">();
  private readonly receipts = new Map<string, Receipt[]>();
  readonly compactingSessions = new Set<string>();

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.file = join(deps.dataDir, "plugin-tasks-v1.json");
    try {
      const saved: Task[] = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(saved) || saved.some(t => !t || typeof t.userAt !== "number" ||
          ![t.sessionId, t.turnId, t.pluginId, t.project, t.permission, t.key].every(v => typeof v === "string"))) {
        throw new Error("invalid task record");
      }
      this.tasks = saved;
      this.schedule();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        deps.warn("后台任务记录无法读取，已暂停自动跟进");
        this.disabled = true;
      }
    }
  }
  private disabled = false;

  private save(next: Task[]): boolean {
    try {
      mkdirSync(this.deps.dataDir, { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      this.disabled = true;
      this.deps.warn("后台任务状态写入失败，已暂停续行");
      return false;
    }
    this.tasks = next;
    this.schedule();
    return true;
  }

  private busy(sessionId: string) {
    return this.compactingSessions.has(sessionId) || this.deps.busy(sessionId);
  }

  private schedule() {
    if (this.disabled) return;
    // 终态推送可能漏送，检查或领取前也可能断线。只补查仍在队列里的键，不重放已领取的回合。
    if (!this.recoveryTimer && this.tasks.some(t => t.mode === "event")) {
      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = undefined;
        this.notifyGroups("event");
        this.schedule();
      }, 60_000);
      this.recoveryTimer.unref();
    }
    if (this.timer || !this.tasks.some(t => !t.mode)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
      this.schedule();
    }, 5000);
    this.timer.unref();
  }

  /** 只在接受真实用户消息后交接。更换记录对象，避免上轮迟到的回调重复领取。 */
  async begin(owner: Owner): Promise<PluginTaskReport[]> {
    if (this.disabled || !Number.isFinite(owner.userAt)) { this.stop(owner.sessionId); return []; }
    this.turns.set(owner.sessionId, owner);
    const previous = this.tasks.filter(t => t.sessionId === owner.sessionId);
    if (!previous.length) return [];
    const carried = previous.filter(t => t.mode === "event" && t.project === owner.project && t.permission === owner.permission)
      .map(task => ({ ...task, userAt: owner.userAt }));
    if (!this.save([...this.tasks.filter(t => t.sessionId !== owner.sessionId), ...carried])) return [];
    const reports: PluginTaskReport[] = [];
    for (const pluginId of new Set(carried.map(t => t.pluginId))) {
      const group = carried.filter(t => t.pluginId === pluginId);
      const valid = () => this.turns.get(owner.sessionId) === owner && this.deps.enabled(pluginId, owner.project) && group.every(t => this.tasks.includes(t));
      if (!valid()) continue;
      try {
        const { completed, report } = await this.deps.check(pluginId, owner.sessionId, group.map(t => t.key), true, "user-turn");
        if (!valid()) continue;
        const done = group.filter(t => completed.includes(t.key));
        if (!done.length || this.remove(t => done.includes(t)) !== done.length) continue;
        if (report?.text?.trim()) {
          reports.push(report);
          this.accept(owner.turnId, { pluginId, sessionId: owner.sessionId, keys: done.map(t => t.key) });
        }
      } catch { this.deps.warn(`插件回合交接未完成：${pluginId}`); }
    }
    return reports;
  }

  steer(sessionId: string, turnId: string, userAt: number) {
    const owner = this.turns.get(sessionId);
    // 只接受已落盘的插话。自动点评没有工具登记资格，落盘也可能晚于轮次结束。
    if (this.disabled || !Number.isFinite(userAt) || (owner && owner.turnId !== turnId)) return;
    if (owner && userAt > owner.userAt) this.turns.set(sessionId, { ...owner, userAt });
    if (!this.tasks.some(t => t.sessionId === sessionId && t.userAt < userAt)) return;
    if (!this.save(this.tasks.flatMap(t => t.sessionId !== sessionId || t.userAt >= userAt ? [t]
      : t.mode === "event" ? [{ ...t, userAt }] : []))) return;
    // 落盘与检查交错时，旧记录已失效，沿用原通知重新检查一次。
    for (const id of this.checking) {
      const [session, pluginId, mode] = JSON.parse(id);
      if (session === sessionId && !mode) this.notify(pluginId, sessionId);
    }
  }

  accept(turnId: string, receipt?: Receipt) {
    if (receipt) this.receipts.set(turnId, [...(this.receipts.get(turnId) ?? []), receipt]);
  }

  end(sessionId: string, turnId: string, aborted: boolean, succeeded = !aborted) {
    if (this.turns.get(sessionId)?.turnId === turnId) this.turns.delete(sessionId);
    if (aborted) this.remove(t => t.sessionId === sessionId && t.turnId === turnId);
    const receipts = this.receipts.get(turnId) ?? [];
    this.receipts.delete(turnId);
    if (succeeded) for (const receipt of receipts) {
      void this.deps.reported(receipt.pluginId, sessionId, receipt.keys)
        .catch(() => this.deps.warn(`插件回报确认未完成：${receipt.pluginId}`));
    }
    this.drainSession(sessionId);
  }

  drainSession(sessionId: string) {
    for (const id of this.notifications.keys()) {
      if (JSON.parse(id)[0] === sessionId) void this.drain(id);
    }
  }

  restore(pluginId?: string) {
    this.notifyGroups("restore", pluginId);
  }

  private notifyGroups(reason: "event" | "restore", pluginId?: string) {
    for (const task of this.tasks) if (task.mode === "event" && (!pluginId || task.pluginId === pluginId)) {
      const id = JSON.stringify([task.sessionId, task.pluginId]);
      if (reason === "restore" || !this.notifications.has(id)) this.notifications.set(id, reason);
    }
    for (const id of this.notifications.keys()) if (!pluginId || JSON.parse(id)[1] === pluginId) void this.drain(id);
  }

  notify(pluginId: string, sessionId: string) {
    if (!this.tasks.some(t => t.pluginId === pluginId && t.sessionId === sessionId && t.mode === "event")) return;
    const id = JSON.stringify([sessionId, pluginId]);
    if (!this.notifications.has(id)) this.notifications.set(id, "event");
    void this.drain(id);
  }

  private async drain(id: string) {
    const [sessionId, pluginId] = JSON.parse(id) as [string, string];
    if (this.checking.has(id)) return;
    while (this.notifications.has(id) && !this.disabled && !this.busy(sessionId)) {
      const reason = this.notifications.get(id)!;
      this.notifications.delete(id);
      const group = this.tasks.filter(t => t.sessionId === sessionId && t.pluginId === pluginId && t.mode === "event");
      if (!group.length) return;
      await this.checkGroup(id, group, reason);
    }
  }

  eligible(sessionId: string, turnId?: string) {
    return !this.disabled && !!turnId && this.turns.get(sessionId)?.turnId === turnId;
  }

  track(pluginId: string, sessionId: string, turnId: string, key: string, mode?: "event") {
    const owner = this.turns.get(sessionId);
    if (this.disabled || !owner || owner.turnId !== turnId || !key || typeof key !== "string" || !this.deps.enabled(pluginId, owner.project)) return false;
    if (this.tasks.some(t => t.sessionId === sessionId && t.pluginId === pluginId && t.key === key)) return true;
    if (!this.save([...this.tasks, { ...owner, pluginId, key, ...(mode ? { mode } : {}) }])) return false;
    if (mode) this.notify(pluginId, sessionId);
    return true;
  }

  stop(sessionId: string, pluginId?: string) {
    if (!pluginId) this.turns.delete(sessionId);
    return this.remove(t => t.sessionId === sessionId && (!pluginId || t.pluginId === pluginId));
  }

  stopPlugin(pluginId: string) {
    return this.remove(t => t.pluginId === pluginId);
  }

  private remove(match: (task: Task) => boolean) {
    const next = this.tasks.filter(t => !match(t));
    const count = this.tasks.length - next.length;
    if (count && (this.disabled || !this.save(next))) return 0;
    return count;
  }

  async poll() {
    if (this.disabled) return;
    const groups = new Map<string, Task[]>();
    for (const task of this.tasks) {
      if (task.mode === "event") continue;
      const id = JSON.stringify([task.sessionId, task.pluginId, "poll"]);
      const group = groups.get(id) ?? [];
      group.push(task);
      groups.set(id, group);
    }
    await Promise.all([...groups].map(([id, group]) => this.checkGroup(id, group)));
  }

  private async checkGroup(id: string, group: Task[], reason?: "event" | "restore") {
      const owner = group[0]!;
      const { sessionId, pluginId } = owner;
      const enabled = () => !this.disabled && this.deps.enabled(pluginId, owner.project);
      if (this.checking.has(id) || !enabled()) return;
      this.checking.add(id);
      try {
        const canReport = !this.busy(sessionId);
        if (!matches(owner, await this.deps.session(sessionId))) {
          this.remove(t => group.includes(t));
          return;
        }
        if (!enabled() || !group.every(t => this.tasks.includes(t))) return;
        const keys = group.map(t => t.key);
        const { completed, report } = reason
          ? await this.deps.check(pluginId, sessionId, keys, canReport, reason)
          : await this.deps.check(pluginId, sessionId, keys, canReport);
        const done = group.filter(t => completed.includes(t.key));
        if (!done.length || !enabled() || !done.every(t => this.tasks.includes(t))) return;
        if (!report) {
          this.remove(t => done.includes(t));
          return;
        }
        if (typeof report.text !== "string" || !report.text.trim()) {
          this.deps.warn(`插件后台回报缺少正文，已移除对应任务：${pluginId}`);
          this.remove(t => done.includes(t));
          return;
        }
        if (!canReport || this.busy(sessionId)) {
          if (reason) this.notifications.set(id, "event");
          return;
        }
        await this.deps.deliver({ pluginId, sessionId, report,
          ...(reason ? { receipt: { pluginId, sessionId, keys: done.map(t => t.key) } } : {}),
          claim: (session, permission) => {
          if (!enabled() || !done.every(t => this.tasks.includes(t))) return false;
          // 在会话锁内、真正启动前消费一次；传输结果不明时不重放模型调用。
          const valid = matches(owner, session) && permission === owner.permission;
          return this.remove(t => done.includes(t)) === done.length && valid;
        } });
      } catch (error) {
        const code = (error as { code?: string; errorCode?: string })?.errorCode ?? (error as { code?: string })?.code;
        if (code === "NOT_FOUND" || code === "SESSION_NOT_FOUND") this.remove(t => group.includes(t));
        else if (code === "AGENT_BUSY" && reason && this.busy(sessionId)) this.notifications.set(id, "event");
        else if (code !== "AGENT_BUSY") this.deps.warn(`插件后台任务检查未完成：${pluginId}`);
      } finally {
        this.checking.delete(id);
      }
  }
}
