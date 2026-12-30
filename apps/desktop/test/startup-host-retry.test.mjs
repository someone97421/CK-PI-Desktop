import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { DatabaseStartupError } from "../electron/main/host-boot-diagnostics.ts";

const source = await readFile(new URL("../electron/main/runtime/lifecycle.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("lifecycle.ts", source, ts.ScriptTarget.Latest, true);
const lifecycle = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "createRuntimeLifecycle",
);
const boot = lifecycle.body.statements
  .filter(ts.isVariableStatement)
  .flatMap((node) => [...node.declarationList.declarations])
  .find((node) => node.name.getText(ast) === "bootBackends");
const compiled = ts.transpileModule(`const ${boot.getText(ast)};\nreturn bootBackends;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const timeout = new Error("host RPC timeout: app.handshake");
const sidecarBoundary = new Error("fixture ends after the startup boundary");

function startupFixture(startFailure, isQuitting = () => false) {
  const events = [];
  let attempts = 0;
  const deps = {
    mkdirSync() {},
    join() {},
    dataDir: "/fixture",
    logger: { app() {} },
    APP_NAME: "PI-Desktop",
    APP_VERSION: "fixture",
    PROTOCOL_VERSION: 11,
    runtimeState: { host: { async call() { return {}; } } },
    async startHost() {
      events.push("host");
      const error = startFailure(++attempts);
      if (error) throw error;
    },
    isQuitting,
    async syncPluginDisplayLocale() {},
    getDisplayLocale: () => "en",
    async applyNetworkProxyFromAppSettings() {},
    async startSidecar() {
      events.push("sidecar");
      throw sidecarBoundary;
    },
  };
  return { events, run: new Function(...Object.keys(deps), compiled)(...Object.values(deps)) };
}

test("cold desktop boot retries the Host once before starting the sidecar", async () => {
  const fixture = startupFixture((attempt) => attempt === 1 ? timeout : undefined);
  await assert.rejects(fixture.run(), sidecarBoundary);
  assert.deepEqual(fixture.events, ["host", "host", "sidecar"]);
});

test("cold desktop boot stops after a second timeout, during quit or on other startup errors", async () => {
  const schemaError = new Error("database schema is newer than this build");
  for (const [error, quitting, attempts] of [[timeout, false, 2], [timeout, true, 1], [schemaError, false, 1]]) {
    const fixture = startupFixture(() => error, () => quitting);
    await assert.rejects(fixture.run(), error);
    assert.deepEqual(fixture.events, Array(attempts).fill("host"));
  }
});

const supervisorSource = await readFile(new URL("../../../packages/host-runtime/src/runtime-supervisor.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(supervisorSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const { RuntimeSupervisor } = new Function("exports", outputText + "\nreturn exports;")({});

// 保留真实监督器的退避预算与并发合并，只替换时间和进程边界。
function recoveryFixture() {
  const power = new EventEmitter();
  const calls = [];
  const events = [];
  const state = { host: null, sidecar: null };
  const controls = { now: 200_000, quitting: false, fail: false, drain: async () => {} };
  const globals = {
    RuntimeSupervisor: class extends RuntimeSupervisor {
      constructor(options) {
        super({ ...options, now: () => controls.now, sleep: async () => {} });
      }
    },
    mkdirSync() {}, join() {}, APP_NAME: "fixture", APP_VERSION: "0", PROTOCOL_VERSION: 11,
    ErrorCodes: { HOST_UNAVAILABLE: "HOST_UNAVAILABLE", AGENT_UNAVAILABLE: "AGENT_UNAVAILABLE" },
    IPC: { event: { hostStatus: "status", pluginChanged: "plugin" } },
    DatabaseStartupError, detectRuntimeArch: () => ({ mismatch: false }),
    syncPluginDisplayLocale: async () => {}, schemaTooNewOf: () => null, isGlibcUnsupportedError: () => false,
  };
  const body = ts.transpileModule(lifecycle.getText(ast).replace(/^export /, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const create = new Function(...Object.keys(globals), body + "\nreturn createRuntimeLifecycle;")(...Object.values(globals));
  const runtime = create({
    runtimeState: state, logger: { app() {} }, dataDir: "fixture", getDisplayLocale: () => "en",
    isQuitting: () => controls.quitting,
    sendToRenderer: (channel, value) => { if (channel === "status") events.push(value); },
    startHost: async () => {
      calls.push("start-host");
      if (controls.databaseFailure) throw controls.databaseFailure;
      state.host = { isAvailable: () => true, call: async (method) => { calls.push(method); return {}; } };
    },
    startSidecar: async () => {
      calls.push("start-sidecar");
      if (controls.fail) throw new Error("fixture startup failure");
      state.sidecar = { isClosed: () => false, setHost() {}, call: async (method) => { calls.push(method); return { ok: true }; } };
    },
    plugins: { setServices() {} }, applyNetworkProxyFromAppSettings: async () => {},
    setCurrentWorkspacePath() {}, rememberPluginScopes() {}, refreshUserMcp: async () => {},
    drainApprovedPlanExecutions: () => controls.drain(),
  });
  runtime.observePower(power);
  return { runtime, power, state, calls, events, controls };
}

test("数据库损坏与存储不可用均停止重启，冷启动和运行中给出一致的提示", async () => {
  assert.equal(DatabaseStartupError.fromExit(1), undefined);
  assert.equal(DatabaseStartupError.fromExit(null), undefined);
  for (const [code, message] of [[81, "DB_CORRUPT"], [82, "DB_UNAVAILABLE"]]) {
    const { runtime, state, calls, events, controls } = recoveryFixture();
    const failure = DatabaseStartupError.fromExit(code);
    const status = { ok: false, component: "host", fatal: true, message };
    assert.deepEqual(runtime.bootHostStatus(failure), status);
    await runtime.bootBackends();
    calls.length = 0;
    state.host = null;
    controls.databaseFailure = failure;
    await runtime.superviseRestart("host");
    controls.now += 120_001;
    await assert.rejects(runtime.ensurePromptRuntime(), { errorCode: "HOST_UNAVAILABLE" });
    assert.deepEqual(calls, ["start-host"]);
    assert.deepEqual(events, [status]);
  }
});

test("锁屏不干扰进程，唤醒与发送共享一次恢复，不重放任务", async () => {
  const { runtime, power, state, calls, events } = recoveryFixture();
  power.emit("resume");
  assert.deepEqual(calls, []);
  await runtime.bootBackends();
  calls.length = 0;
  power.emit("lock-screen");
  power.emit("suspend");
  assert.deepEqual(calls, []);
  state.sidecar = null;
  power.emit("resume");
  power.emit("unlock-screen");
  await Promise.all([runtime.ensurePromptRuntime(), runtime.ensurePromptRuntime()]);
  await new Promise(setImmediate);
  assert.deepEqual(calls, ["start-sidecar", "app.health", "sidecar.health"]);
  assert.equal(events.filter((event) => event.restarted).length, 1);
  calls.length = 0;
  const live = state.sidecar;
  live.call = async () => { throw new Error("health timeout"); };
  power.emit("unlock-screen");
  await new Promise(setImmediate);
  assert.equal(state.sidecar, live);
  assert.deepEqual(calls, ["app.health"]);
});

test("重启收尾期间再退出必须重试，计划查询失败不能替换健康进程", async () => {
  const { runtime, state, calls, events, controls } = recoveryFixture();
  await runtime.bootBackends();
  calls.length = 0;
  state.sidecar = null;
  let drains = 0;
  controls.drain = async () => {
    if (++drains === 1) {
      state.sidecar = null;
      void runtime.superviseRestart("sidecar");
    } else throw new Error("plan read failed");
  };
  await runtime.ensurePromptRuntime();
  assert.ok(state.sidecar);
  assert.deepEqual(calls, ["start-sidecar", "start-sidecar"]);
  assert.equal(events.filter((event) => event.restarted).length, 1);
});

test("重启预算耗尽后不空转，冷却后可再次发送，退出时不启动进程", async () => {
  const { runtime, state, calls, controls } = recoveryFixture();
  await runtime.bootBackends();
  calls.length = 0;
  state.sidecar = null;
  controls.fail = true;
  await assert.rejects(runtime.ensurePromptRuntime(), { errorCode: "AGENT_UNAVAILABLE" });
  await assert.rejects(runtime.ensurePromptRuntime(), { errorCode: "AGENT_UNAVAILABLE" });
  assert.equal(calls.length, 3);
  controls.now += 120_001;
  controls.fail = false;
  state.host = null;
  await runtime.ensurePromptRuntime();
  assert.deepEqual(calls.slice(3), ["start-host", "start-sidecar"]);
  controls.quitting = true;
  state.sidecar = null;
  await assert.rejects(runtime.ensurePromptRuntime());
  assert.equal(calls.length, 5);
});

test("原生 Pi 的纯文本发送只依赖 Sidecar，不等待 Host", async () => {
  const { runtime, state, calls } = recoveryFixture();
  await runtime.bootBackends();
  calls.length = 0;
  state.host = null;
  await runtime.ensurePromptRuntime("native-pi:one");
  assert.deepEqual(calls, []);
  state.sidecar = null;
  await runtime.ensurePromptRuntime("native-pi:one");
  assert.deepEqual(calls, ["start-sidecar"]);
});
