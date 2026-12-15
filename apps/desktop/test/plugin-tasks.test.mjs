import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../electron/main/runtime/plugin-tasks.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const require = createRequire(import.meta.url);
const owner = { sessionId: "s", turnId: "t", project: "/project", permission: "ask", userAt: 1000 };
const session = { id: "s", mode: "agent", projectPath: owner.project, lastUserMessageAt: new Date(owner.userAt).toISOString() };
const report = { text: "已完成", images: [{ mimeType: "image/png", data: "image" }], audio: { mimeType: "audio/wav", data: "audio" } };

function fixture() {
  // 用内存文件模拟重启，轮询由测试显式推进，不留下定时器。
  const files = new Map();
  const fs = {
    mkdirSync() {},
    readFileSync(path) {
      if (!files.has(path)) throw Object.assign(new Error(), { code: "ENOENT" });
      return files.get(path);
    },
    writeFileSync(path, data) { files.set(path, data); },
    renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
  };
  const api = {}, timers = [];
  new Function("exports", "require", "setTimeout", outputText)(api,
    id => id === "node:fs" ? fs : require(id), (run, ms) => {
      timers.push({ run, ms });
      return { unref() {} };
    });
  const checks = [], deliveries = [], warnings = [];
  const deps = {
    dataDir: "memory",
    enabled: (plugin, project) => plugin !== "off" && project === owner.project,
    busy: () => false,
    session: async id => ({ ...session, id }),
    check: async (...args) => { checks.push(args); return { completed: args[2], report }; },
    deliver: async delivery => { deliveries.push(delivery); },
    warn: message => warnings.push(message),
  };
  const restart = () => new api.PluginTasks(deps);
  const tasks = restart();
  tasks.begin(owner);
  const track = (key = "a", plugin = "p", id = "s") => tasks.track(plugin, id, "t", key);
  const saved = () => JSON.parse(fs.readFileSync(join("memory", "plugin-tasks-v1.json")));
  return { api, tasks, deps, fs, track, restart, saved, checks, deliveries, warnings, timers };
}

test("仅当前会话的有效轮次能登记；正常结束保留任务，中止撤回", async () => {
  const { tasks, track, checks } = fixture();
  assert.equal(tasks.eligible("s", "t"), true);
  assert.equal(tasks.eligible("s"), false);
  assert.equal(tasks.track("p", "s", "old", "a"), false);
  assert.equal(track("a", "p", "other"), false);
  assert.equal(track("a", "off"), false);
  assert.equal(track(""), false);
  assert.equal(track(), true);
  tasks.end("s", "t", false);
  assert.equal(track("late"), false);
  tasks.begin({ ...owner, sessionId: "other" });
  assert.equal(track("a", "p", "other"), true);
  tasks.end("other", "t", true);
  await tasks.poll();
  assert.deepEqual(checks, [["p", "s", ["a"], true]]);
});

test("按会话和插件分组，同键去重，多键合并，一次领取仅消费已完成项", async () => {
  const { tasks, deps, track, checks, deliveries, saved } = fixture();
  track(); track(); track("b"); track("c"); track("a", "q");
  tasks.begin({ ...owner, sessionId: "other" });
  track("a", "p", "other");
  deps.check = async (...args) => { checks.push(args); return { completed: ["a", "b", "unknown"], report }; };
  await tasks.poll();
  assert.deepEqual(checks, [["p", "s", ["a", "b", "c"], true], ["q", "s", ["a"], true], ["p", "other", ["a"], true]]);
  assert.equal(deliveries.length, 3);
  const delivery = deliveries.find(d => d.pluginId === "p" && d.sessionId === "s");
  assert.deepEqual(delivery.report, report);
  assert.equal(delivery.claim(session, owner.permission), true);
  assert.equal(delivery.claim(session, owner.permission), false);
  assert.deepEqual(saved().map(t => [t.pluginId, t.sessionId, t.key]), [["p", "s", "c"], ["q", "s", "a"], ["p", "other", "a"]]);
});

test("重启只恢复归属和工作键，重新查询回报，不恢复轮次登记资格", async () => {
  const { tasks, track, restart, saved, checks, deliveries } = fixture();
  track();
  await tasks.poll();
  assert.equal(deliveries.length, 1);
  assert.deepEqual(saved(), [{ ...owner, pluginId: "p", key: "a" }]);
  const restored = restart();
  assert.equal(restored.eligible("s", "t"), false);
  await restored.poll();
  assert.deepEqual(checks[1], ["p", "s", ["a"], true]);
  assert.equal(deliveries[1].claim(session, owner.permission), true);
  assert.deepEqual(saved(), []);
});

test("忙碌时允许查询但不回报；检查中转忙也推迟回报", async () => {
  const { tasks, track, deps, checks, deliveries } = fixture();
  track();
  deps.busy = () => true;
  await tasks.poll();
  let busy = false;
  deps.busy = () => busy;
  const check = deps.check;
  deps.check = async (...args) => { busy = true; return check(...args); };
  await tasks.poll();
  assert.deepEqual(checks.map(c => c[3]), [false, true]);
  assert.equal(deliveries.length, 0);
  deps.busy = () => false;
  await tasks.poll();
  assert.equal(deliveries.length, 1);
});

test("领取前忙碌或传输异常可重试，领取后异常不重放", async () => {
  const { tasks, track, deps, saved, checks, warnings } = fixture();
  track();
  deps.deliver = async () => { throw Object.assign(new Error(), { errorCode: "AGENT_BUSY" }); };
  await tasks.poll();
  assert.deepEqual(warnings, []);
  assert.equal(saved().length, 1);
  deps.deliver = async () => { throw new Error("送达前失败"); };
  await tasks.poll();
  assert.equal(warnings.length, 1);
  assert.equal(saved().length, 1);
  // poll 会捕获回调异常，断言放到回调外。
  let claimed;
  deps.deliver = async d => { claimed = d.claim(session, owner.permission); throw new Error("送达后断线"); };
  await tasks.poll();
  await tasks.poll();
  assert.equal(claimed, true);
  assert.deepEqual(saved(), []);
  assert.equal(checks.length, 3);
});

test("停止单插件不影响其他插件，停止整个会话撤销轮次和在途领取", async () => {
  const { tasks, track, deliveries, saved } = fixture();
  track(); track("b", "q");
  assert.equal(tasks.stop("s", "p"), 1);
  assert.equal(tasks.eligible("s", "t"), true);
  await tasks.poll();
  assert.deepEqual(deliveries.map(d => d.pluginId), ["q"]);
  assert.equal(tasks.stop("s"), 1);
  assert.equal(track(), false);
  assert.equal(deliveries[0].claim(session, owner.permission), false);
  assert.deepEqual(saved(), []);
});

test("停用插件跨会话清理任务并阻止在途回报，不影响其他插件", async () => {
  const { tasks, track, deps, saved, deliveries } = fixture();
  track(); track("b", "q");
  tasks.begin({ ...owner, sessionId: "other" });
  track("c", "p", "other");
  const check = deps.check;
  let stopped = false;
  deps.check = async (...args) => {
    const result = await check(...args);
    if (!stopped) { stopped = true; tasks.stopPlugin("p"); }
    return result;
  };
  await tasks.poll();
  assert.deepEqual(saved(), [{ ...owner, pluginId: "q", key: "b" }]);
  assert.deepEqual(deliveries.map(d => d.pluginId), ["q"]);
});

test("并发轮询不重复检查，用户接管后同键新任务不被旧结果消费", async () => {
  const { tasks, track, deps, saved, deliveries, checks } = fixture();
  track();
  const check = deps.check;
  deps.check = async (...args) => {
    const result = await check(...args);
    deps.check = check;
    await tasks.poll();
    tasks.begin({ ...owner, turnId: "new" });
    tasks.track("p", "s", "new", "a");
    return result;
  };
  await tasks.poll();
  assert.equal(checks.length, 1);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(saved().map(t => t.turnId), ["new"]);
});

for (const [reason, change, permission] of [
  ["用户发了新消息", { lastUserMessageAt: new Date(2000).toISOString() }, owner.permission],
  ["切换项目", { projectPath: "/other" }, owner.permission],
  ["权限变化", {}, "full"],
]) {
  test(`领取前${reason}，拒绝续行并清理旧任务`, async () => {
    const { tasks, track, deliveries, saved } = fixture();
    track();
    await tasks.poll();
    assert.equal(deliveries[0].claim({ ...session, ...change }, permission), false);
    assert.deepEqual(saved(), []);
  });
}

test("用户已接管时不再向插件查询", async () => {
  const { tasks, track, deps, checks, saved } = fixture();
  track();
  deps.session = async () => ({ ...session, lastUserMessageAt: new Date(2000).toISOString() });
  await tasks.poll();
  assert.deepEqual(checks, []);
  assert.deepEqual(saved(), []);
});

test("仅原始可信对象携带回报，同名字段、克隆和原型继承不能伪造", () => {
  const { api } = fixture();
  const target = { pluginDelivery: { pluginId: "fake" } };
  assert.equal(api.pluginDelivery(target), undefined);
  const delivery = { pluginId: "p", sessionId: "s", report, claim: () => true };
  assert.equal(api.withPluginDelivery(target, delivery), target);
  assert.equal(api.pluginDelivery(target), delivery);
  assert.equal(api.pluginDelivery(structuredClone(target)), undefined);
  assert.equal(api.pluginDelivery(Object.create(target)), undefined);
});

test("缺少正文的完成回报只警告一次，不再轮询", async () => {
  const { tasks, track, deps, deliveries, warnings, saved } = fixture();
  track();
  deps.check = async () => ({ completed: ["a"], report: {} });
  await tasks.poll();
  await tasks.poll();
  assert.equal(warnings.length, 1);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(saved(), []);
});

test("事件任务忙时合并、不进轮询；新指令接收已完成回报并保留在途键", async () => {
  const { tasks, deps, checks, deliveries, saved } = fixture();
  const receipts = [];
  deps.busy = () => true;
  deps.reported = async (...args) => receipts.push(args);
  deps.check = async (...args) => { checks.push(args); return { completed: ["a"], report }; };
  tasks.track("p", "s", "t", "a", "event");
  tasks.steer("s", "t", 1500);
  tasks.track("p", "s", "t", "b", "event");
  tasks.notify("p", "s"); tasks.notify("p", "s");
  await tasks.poll();
  assert.deepEqual(checks, []);
  assert.deepEqual(saved().map(t => t.userAt), [1500, 1500]);
  tasks.end("s", "t", false);
  const reports = await tasks.begin({ ...owner, turnId: "next", userAt: 2000 });
  assert.deepEqual(reports, [report]);
  assert.deepEqual(checks, [["p", "s", ["a", "b"], true, "user-turn"]]);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(saved().map(t => [t.key, t.mode, t.userAt]), [["b", "event", 2000]]);
  assert.deepEqual(receipts, []);
  tasks.end("s", "next", false);
  assert.deepEqual(receipts, [["p", "s", ["a"]]]);
});

test("结算事件漏送、检查异常后按低频恢复，领取后不再投递", async () => {
  const { tasks, deps, deliveries, timers, saved, warnings } = fixture();
  const tick = async () => {
    const timer = timers.shift();
    assert.equal(timer.ms, 60_000);
    timer.run();
    await new Promise(setImmediate);
  };
  const check = deps.check;
  deps.check = async () => ({ completed: [] });
  tasks.track("p", "s", "t", "a", "event");
  await new Promise(setImmediate);
  deps.check = async () => { throw new Error("连接中断"); };
  await tick();
  assert.equal(warnings.length, 1);
  assert.equal(saved().length, 1);
  deps.check = check;
  await tick();
  assert.equal(deliveries[0].claim(session, owner.permission), true);
  await tick();
  assert.equal(timers.length, 0);
  assert.equal(deliveries.length, 1);
});

test("重启恢复事件订阅，空闲时一次领取；失败轮次不回执", async () => {
  const { tasks, deps, restart, checks, deliveries, saved } = fixture();
  deps.busy = () => true;
  tasks.track("p", "s", "t", "a", "event");
  const restored = restart();
  deps.busy = () => false;
  deps.check = async (...args) => { checks.push(args); return { completed: [] }; };
  restored.restore("p");
  await new Promise(setImmediate);
  assert.deepEqual(checks, [["p", "s", ["a"], true, "restore"]]);
  deps.busy = () => true;
  deps.check = async (...args) => { checks.push(args); return { completed: ["a"], report }; };
  restored.notify("p", "s"); restored.notify("p", "s");
  deps.busy = () => false;
  restored.end("s", "other", false);
  await new Promise(setImmediate);
  assert.equal(deliveries.length, 1);
  assert.equal(checks[1][4], "event");
  assert.equal(deliveries[0].claim(session, owner.permission), true);
  restored.accept("review", deliveries[0].receipt);
  deps.reported = () => assert.fail("失败时不确认");
  restored.end("s", "review", false, false);
  assert.deepEqual(saved(), []);
});

test("自动点评期间插话保留其他事件键，不触发交接或开放本轮登记", async () => {
  const { tasks, deps, checks, saved, deliveries } = fixture();
  deps.busy = () => true;
  tasks.track("p", "s", "t", "still-running", "event");
  tasks.end("s", "t", false);
  tasks.accept("review", { pluginId: "p", sessionId: "s", keys: ["done"] });
  tasks.steer("s", "stale", 900);
  assert.equal(saved()[0].userAt, owner.userAt);
  tasks.steer("s", "review", 1500);
  assert.equal(saved()[0].userAt, 1500);
  assert.equal(tasks.eligible("s", "review"), false);
  assert.deepEqual(checks, []);
  deps.session = async () => ({ ...session, lastUserMessageAt: new Date(1500).toISOString() });
  deps.reported = async () => {};
  deps.busy = () => false;
  tasks.end("s", "review", false);
  await new Promise(setImmediate);
  assert.deepEqual(checks, [["p", "s", ["still-running"], true, "event"]]);
  assert.equal(deliveries.length, 1);
});

test("压缩期间的结算通知只在释放后检查一次", async () => {
  const { tasks, checks, deliveries } = fixture();
  tasks.compactingSessions.add("s");
  tasks.track("p", "s", "t", "a", "event");
  tasks.notify("p", "s");
  await new Promise(setImmediate);
  assert.deepEqual(checks, []);
  tasks.compactingSessions.delete("s");
  tasks.drainSession("s");
  await new Promise(setImmediate);
  assert.equal(checks.length, 1);
  assert.equal(deliveries.length, 1);
});

test("回合交接写入失败只暂停跟进，不阻断新命令", async () => {
  const { tasks, deps, fs, warnings, checks } = fixture();
  deps.busy = () => true;
  tasks.track("p", "s", "t", "a", "event");
  fs.renameSync = () => { throw new Error("写入失败"); };
  assert.deepEqual(await tasks.begin({ ...owner, turnId: "next", userAt: 2000 }), []);
  assert.equal(tasks.eligible("s", "next"), false);
  assert.equal(warnings.length, 1);
  assert.deepEqual(checks, []);
});
