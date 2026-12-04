import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { signalDetachedGroup } from "./git-clone";
import { prepareProjectGit } from "./remote-project-git";

type Kind = Parameters<typeof prepareProjectGit>[2];
type Project = { id: number; path: string };
type Status = "queued" | "running" | "stopping" | "stopped" | "exited" | "failed";
type Row = { cursor: number; stream: "stdout" | "stderr"; text: string };
const launch = (spec: Awaited<ReturnType<typeof prepareProjectGit>>) => spawn(spec.program, spec.args, {
  cwd: spec.cwd, env: spec.env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"],
});
type Task = { project: Project; taskId: string; taskType: Kind; status: Status; exitCode: number | null;
  errorCode?: string; doneAt?: number; child?: ReturnType<typeof launch>; next: number; rows: Row[];
  deadline?: NodeJS.Timeout; grace?: NodeJS.Timeout };
const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
const receipt = (t: Task) => ({ projectId: String(t.project.id), taskId: t.taskId, taskType: t.taskType,
  status: t.status, exitCode: t.exitCode, ...(t.errorCode && { errorCode: t.errorCode }) });
const emit = (t: Task, stream: Row["stream"], text: string) => {
  t.rows.push({ cursor: t.next++, stream, text });
  if (t.rows.length > 32) t.rows.shift();
};

export class ProjectTasks {
  private readonly tasks = new Map<string, Task>();
  private readonly slots = new Set<Task>();
  private closed = false;
  private readonly dataDir: string;
  private readonly prepare: typeof prepareProjectGit;
  private readonly start: typeof launch;
  private readonly signal: typeof signalDetachedGroup;
  constructor(dataDir: string, prepare = prepareProjectGit, start = launch, signal = signalDetachedGroup) {
    this.dataDir = dataDir; this.prepare = prepare; this.start = start; this.signal = signal;
  }

  run(project: Project, taskType: unknown) {
    if (taskType !== "git_status" && taskType !== "git_diff" && taskType !== "git_log") return fail("UNSUPPORTED", "未开放该项目任务类型");
    if (this.closed) return fail("UNAVAILABLE", "桌面正在退出");
    this.expire();
    const active = [...this.slots];
    if (active.length >= 4 || active.filter(t => t.project.id === project.id).length >= 2) {
      return fail("BUSY", "当前执行位已满（单项目 2 个，桌面共 4 个）；请求未排队");
    }
    if (this.tasks.size >= 64) {
      const oldest = [...this.tasks.values()].filter(t => t.doneAt !== undefined).sort((a, b) => a.doneAt! - b.doneAt!)[0];
      this.tasks.delete(oldest.taskId);
    }
    const t: Task = { project: { id: project.id, path: project.path }, taskType, taskId: randomUUID(), status: "queued", exitCode: null, next: 0, rows: [] };
    this.tasks.set(t.taskId, t);
    this.slots.add(t);
    t.deadline = setTimeout(() => this.interrupt(t, "TIMEOUT"), 60_000);
    t.deadline.unref();
    void this.execute(t);
    return receipt(t);
  }

  private async execute(t: Task) {
    try {
      const spec = await this.prepare(t.project.path, this.dataDir, t.taskType);
      if (t.doneAt !== undefined) return;
      const child = this.start(spec);
      t.child = child;
      t.status = "running";
      let pending = "", rawBytes = 0, warned = false;
      const counts = new Map<string, number>();
      // Never forward an arbitrary filename, commit message, repository-configured
      // diagnostic or raw stderr. Only these fixed Git output grammars reach MCP.
      const line = (s: string) => {
        if (t.taskType === "git_status") {
          const xy = /^([ MADRCUT?!]{2}) /.exec(s)?.[1];
          if (xy) counts.set(xy, (counts.get(xy) ?? 0) + 1);
        } else if (t.taskType === "git_log") {
          if (/^[0-9a-f]{4,64} \d{4}-\d{2}-\d{2}$/.test(s)) emit(t, "stdout", s);
        } else if (/^ ?\d{1,10} files? changed(?:, \d{1,12} insertions?\(\+\))?(?:, \d{1,12} deletions?\(-\))?$/.test(s)) {
          emit(t, "stdout", s.trim());
        }
      };
      const accept = (n: number) => {
        if (t.status !== "running") return false;
        rawBytes += n;
        if (rawBytes <= 4 * 1024 * 1024) return true;
        this.interrupt(t, "OUTPUT_LIMIT"); return false;
      };
      child.stdout.on("data", (chunk: Buffer) => {
        if (!accept(chunk.length)) return;
        const lines = (pending + chunk.toString("latin1")).split("\n");
        pending = lines.pop()!;
        if (pending.length > 16384) { this.interrupt(t, "OUTPUT_LIMIT"); return; }
        for (const s of lines) line(s);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (accept(chunk.length) && !warned) { warned = true; emit(t, "stderr", "Git 有诊断输出；原文不对外返回。"); }
      });
      child.once("error", () => {
        if (!child.pid) this.finish(t, null, "SPAWN_FAILED");
      });
      child.once("close", code => {
        if (t.status === "running") {
          if (pending) line(pending);
          if (t.taskType === "git_status" && code === 0) {
            if (!counts.size) emit(t, "stdout", "Git 未报告状态条目");
            for (const [xy, count] of counts) emit(t, "stdout", `${xy}: ${count}`);
          }
          if (t.taskType === "git_diff" && code === 0 && !t.rows.some(r => r.stream === "stdout")) emit(t, "stdout", "无差异统计");
        }
        this.finish(t, code);
      });
    } catch (err) {
      const cause = err as { code?: string; errorCode?: string };
      const code = cause?.code ?? cause?.errorCode;
      this.finish(t, null, code && ["UNSUPPORTED", "FORBIDDEN", "NOT_FOUND"].includes(code) ? code : "PREPARE_FAILED");
    } finally {
      // Cancelled filesystem preparation keeps its slot until its I/O actually settles.
      if (!t.child) this.slots.delete(t);
    }
  }

  private finish(t: Task, code: number | null, error?: string) {
    if (t.doneAt !== undefined) return;
    clearTimeout(t.deadline); clearTimeout(t.grace);
    t.exitCode = code;
    t.errorCode ??= error;
    t.status = t.errorCode ? "failed" : t.status === "stopping" ? "stopped" : code === 0 ? "exited" : "failed";
    if (t.status === "failed" && !t.errorCode) t.errorCode = "PROCESS_FAILED";
    if (t.child) this.slots.delete(t);
    t.doneAt = Date.now(); delete t.child;
  }
  private interrupt(t: Task, error?: string) {
    if (t.doneAt !== undefined || t.status === "stopping") return;
    const child = t.child;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      if (error) t.errorCode = error;
      return;
    }
    t.status = "stopping"; t.errorCode = error;
    clearTimeout(t.deadline);
    if (!child) { this.finish(t, null); return; }
    this.signal(child, "SIGTERM");
    t.grace = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) this.signal(child, "SIGKILL");
    }, 2_000);
    t.grace.unref();
  }
  private expire() {
    const cutoff = Date.now() - 10 * 60_000;
    for (const t of this.tasks.values()) if (t.doneAt !== undefined && t.doneAt <= cutoff) this.tasks.delete(t.taskId);
  }
  private get(project: Project, taskId: string) {
    this.expire();
    const t = this.tasks.get(taskId);
    if (!t || t.project.id !== project.id || t.project.path !== project.path) return fail("NOT_FOUND", "该项目没有此任务或记录已过期");
    return t;
  }
  read(project: Project, taskId: string, cursor: number) {
    const t = this.get(project, taskId);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > t.next) return fail("INVALID_PARAMS", "输出游标无效");
    const earliestCursor = t.next - t.rows.length, start = Math.max(cursor, earliestCursor);
    const output = t.rows.slice(start - earliestCursor, start - earliestCursor + 8);
    const nextCursor = start + output.length;
    return { ...receipt(t), earliestCursor, output, nextCursor, hasMore: nextCursor < t.next, truncated: cursor < earliestCursor || t.errorCode === "OUTPUT_LIMIT" };
  }
  stop(project: Project, taskId: string) {
    const t = this.get(project, taskId); this.interrupt(t); return receipt(t);
  }
  shutdown() {
    this.closed = true;
    for (const t of this.tasks.values()) {
      const child = t.child;
      if (child && child.exitCode === null && child.signalCode === null) this.signal(child, "SIGKILL");
      if (t.doneAt === undefined) { t.status = "stopping"; this.finish(t, null); }
    }
  }
}
