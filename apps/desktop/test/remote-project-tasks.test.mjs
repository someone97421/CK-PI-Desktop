import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ProjectTasks } = await import("../electron/main/remote-project-tasks.ts");
const a = { id: 1, path: "/one" }, b = { id: 2, path: "/two" };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, prepare = async () => ({})) {
  const children = [], signals = [];
  const registry = new ProjectTasks("/app", prepare, () => {
    const child = Object.assign(new EventEmitter(), { pid: children.length + 1, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
    children.push(child); return child;
  }, (child, signal) => signals.push([child.pid, signal]));
  t.after(() => registry.shutdown());
  return { registry, children, signals };
}

test("并行准入、项目归属、任务类型及幂等停止", async t => {
  const { registry, children, signals } = fixture(t);
  assert.throws(() => registry.run(a, "build"), { code: "UNSUPPORTED" });
  const first = registry.run(a, "git_status"), second = registry.run(a, "git_log");
  assert.equal(first.status, "queued");
  assert.throws(() => registry.run(a, "git_diff"), { code: "BUSY" });
  registry.run(b, "git_log"); registry.run(b, "git_diff");
  assert.throws(() => registry.run({ id: 3, path: "/three" }, "git_status"), { code: "BUSY" });
  await tick(); assert.equal(children.length, 4);
  assert.throws(() => registry.stop(b, first.taskId), { code: "NOT_FOUND" });
  assert.throws(() => registry.read({ ...a, path: "/moved" }, first.taskId, 0), { code: "NOT_FOUND" });
  assert.throws(() => registry.read(a, "unknown", 0), { code: "NOT_FOUND" });
  for (let i = 0; i < 2; i++) assert.equal(registry.stop(a, first.taskId).status, "stopping");
  assert.deepEqual(signals, [[1, "SIGTERM"]]);
  children[0].emit("close", null);
  assert.equal(registry.stop(a, first.taskId).status, "stopped");
  assert.equal(registry.read(a, second.taskId, 0).status, "running");
});

test("保留区滚动后游标不重编号，分页区分两个流和终态", async t => {
  const { registry, children } = fixture(t);
  const { taskId } = registry.run(a, "git_log"); await tick();
  const child = children[0], lines = Array.from({length: 40}, (_, i) => `${i.toString(16).padStart(8,"0")} 2026-11-01\n`).join("");
  child.stdout.write(lines.slice(0, 5)); child.stdout.write(lines.slice(5));
  child.stderr.write("private path and secret"); child.emit("close", 0);
  const first = registry.read(a, taskId, 0);
  assert.equal(first.earliestCursor, 9); assert.equal(first.nextCursor, 17); assert.equal(first.output.length, 8);
  assert.equal(first.truncated, true); assert.equal(first.hasMore, true); assert.equal(first.status, "exited");
  assert.deepEqual(registry.read(a, taskId, 0), first);
  const retained = []; let page = first;
  for (;;) { retained.push(...page.output); if (!page.hasMore) break; page = registry.read(a, taskId, page.nextCursor); }
  assert.deepEqual(retained.map(x => x.cursor), Array.from({length:32}, (_, i) => 9+i));
  assert.equal(retained.at(-1).stream, "stderr"); assert.doesNotMatch(JSON.stringify(retained), /private path|secret/);
  assert.equal(page.exitCode, 0); assert.deepEqual(registry.read(a, taskId, page.nextCursor).output, []);
  assert.throws(() => registry.read(a, taskId, 42), { code: "INVALID_PARAMS" });
});

test("准备阶段停止不启动进程；失败及超限与主动停止可区分", async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const pending = fixture(t, () => gate);
  const id = pending.registry.run(a, "git_diff").taskId; pending.registry.stop(a, id); release({}); await tick();
  assert.equal(pending.children.length, 0); assert.equal(pending.registry.read(a, id, 0).status, "stopped");
  const {registry, children} = fixture(t);
  const first = registry.run(a, "git_status").taskId, second = registry.run(b, "git_log").taskId; await tick();
  children[0].emit("close", 128); children[1].stdout.write("x".repeat(17_000)); children[1].emit("close", null);
  assert.equal(registry.read(a, first, 0).exitCode, 128); assert.equal(registry.read(a, first, 0).status, "failed");
  const limited = registry.read(b, second, 0); assert.equal(limited.errorCode, "OUTPUT_LIMIT"); assert.equal(limited.truncated, true);
});
