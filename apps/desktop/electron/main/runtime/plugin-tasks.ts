import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionSummary } from "@pi-desktop/shared";

export type PluginTaskReport = {
  text: string;
  images?: { mimeType: string; data: string }[];
  audio?: { mimeType: string; data: string };
};
export type PluginTaskCheck = { completed: string[]; report?: PluginTaskReport };
type Owner = { sessionId: string; turnId: string; userAt: number; project: string; permission: string };
type Task = Owner & { pluginId: string; key: string };
export type PluginTaskDelivery = {
  pluginId: string;
  sessionId: string;
  report: PluginTaskReport;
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
  check: (pluginId: string, sessionId: string, keys: string[], canReport: boolean) => Promise<PluginTaskCheck>;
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
  private readonly checking = new Set<string>();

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

  private save(next: Task[]) {
    mkdirSync(this.deps.dataDir, { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.tasks = next;
    this.schedule();
  }

  private schedule() {
    if (this.disabled || !this.tasks.length || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
      this.schedule();
    }, 5000);
    this.timer.unref();
  }

  begin(owner: Owner) {
    this.stop(owner.sessionId);
    if (!this.disabled && Number.isFinite(owner.userAt)) this.turns.set(owner.sessionId, owner);
  }

  end(sessionId: string, turnId: string, aborted: boolean) {
    if (this.turns.get(sessionId)?.turnId === turnId) this.turns.delete(sessionId);
    if (aborted) this.remove(t => t.sessionId === sessionId && t.turnId === turnId);
  }

  eligible(sessionId: string, turnId?: string) {
    return !this.disabled && !!turnId && this.turns.get(sessionId)?.turnId === turnId;
  }

  track(pluginId: string, sessionId: string, turnId: string, key: string) {
    const owner = this.turns.get(sessionId);
    if (this.disabled || !owner || owner.turnId !== turnId || !key || typeof key !== "string" || !this.deps.enabled(pluginId, owner.project)) return false;
    if (this.tasks.some(t => t.sessionId === sessionId && t.pluginId === pluginId && t.key === key)) return true;
    this.save([...this.tasks, { ...owner, pluginId, key }]);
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
    if (count) {
      try { this.save(next); }
      catch {
        this.tasks = next;
        this.disabled = true;
        this.deps.warn("后台任务状态写入失败，已暂停续行");
        return 0;
      }
    }
    return count;
  }

  async poll() {
    if (this.disabled) return;
    const groups = new Map<string, Task[]>();
    for (const task of this.tasks) {
      const id = JSON.stringify([task.sessionId, task.pluginId]);
      const group = groups.get(id) ?? [];
      group.push(task);
      groups.set(id, group);
    }
    await Promise.all([...groups].map(async ([id, group]) => {
      const owner = group[0]!;
      const { sessionId, pluginId } = owner;
      const enabled = () => !this.disabled && this.deps.enabled(pluginId, owner.project);
      if (this.checking.has(id) || !enabled()) return;
      this.checking.add(id);
      try {
        const canReport = !this.deps.busy(sessionId);
        if (!matches(owner, await this.deps.session(sessionId))) {
          this.remove(t => group.includes(t));
          return;
        }
        if (!enabled() || !group.every(t => this.tasks.includes(t))) return;
        const { completed, report } = await this.deps.check(pluginId, sessionId, group.map(t => t.key), canReport);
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
        if (!canReport || this.deps.busy(sessionId)) return;
        await this.deps.deliver({ pluginId, sessionId, report, claim: (session, permission) => {
          if (!enabled() || !done.every(t => this.tasks.includes(t))) return false;
          // 在会话锁内、真正启动前消费一次；传输结果不明时不重放模型调用。
          const valid = matches(owner, session) && permission === owner.permission;
          return this.remove(t => done.includes(t)) === done.length && valid;
        } });
      } catch (error) {
        const code = (error as { code?: string; errorCode?: string })?.errorCode ?? (error as { code?: string })?.code;
        if (code === "NOT_FOUND" || code === "SESSION_NOT_FOUND") this.remove(t => group.includes(t));
        else if (code !== "AGENT_BUSY") this.deps.warn(`插件后台任务检查未完成：${pluginId}`);
      } finally {
        this.checking.delete(id);
      }
    }));
  }
}
