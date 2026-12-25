import assert from "node:assert/strict";
import { mkdtemp, readFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { register, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-desktop/shared");
const { createMcpControlController, mcpControlRendererEvent } = await import("../electron/main/mcp-control.ts");
const { createMacConnectorCredentials, createRemoteMcpControl, REMOTE_CONNECTOR_PLUGIN_ID } = await import("../electron/main/remote-mcp-control.ts");
const { connectorQueueKey } = await import("../electron/main/runtime/user-message-provenance.ts");
const pluginContext = { pluginId: "local.lan-remote-control" };
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value, "utf8").reverse(),
  decryptString: (value) => Buffer.from(value).reverse().toString("utf8"),
};

async function fixture(t, options = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), "pi-connector-test-"));
  if (!options.dataDir) t.after(() => rm(dataDir, { recursive: true, force: true }));
  const invoke = options.invoke ?? (() => { throw new Error("unexpected IPC"); });
  const events = [];
  const controller = createMcpControlController({
    channels: IPC.invoke,
    invoke,
    invokeRemoteConnector: createRemoteMcpControl({ dataDir, safeStorage: storage, getHost: () => null, getBridge: () => null, ...options, invokeIpc: invoke }),
    onOperationComplete: (...args) => events.push(mcpControlRendererEvent(...args)),
  });
  const send = (operation, args) => controller.invoke({ operation, args, source: "plugin", pluginContext });
  const call = (name, input, actorId = "account-a") => send("connector/call", [name, input, actorId]);
  return { controller, dataDir, events, call, send };
}

test("项目任务不以当前会话或调用方路径替代未登记的项目", async t => {
  const { call } = await fixture(t, { invoke: async channel => {
    assert.equal(channel, IPC.invoke.projectList); return { projects: [] };
  } });
  for (const name of ["run_project_task", "read_project_task_output", "stop_project_task"]) {
    await assert.rejects(call(name, { projectId: "/tmp", taskId: "none", taskType: "git_status" }), { code: "NOT_FOUND" });
  }
});

test("项目批读有界并行、保序，单项错误不泄漏本机路径", async (t) => {
  let active = 0, peak = 0;
  const { call } = await fixture(t, { getHost: () => ({ async call(method, { action, projectId, path }) {
    assert.equal(method, "connector.projectFile"); assert.equal(projectId, "42"); assert.equal(action, "snapshot");
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (path === "missing") throw Object.assign(new Error("/private/data/missing"), { errorCode: "NOT_FOUND" });
    return { identity: path, path, text: "first\r\n" + "x".repeat(9000) + "\nlast", version: "a".repeat(64) };
  } }) });
  const paths = ["a", "missing", "b", "c", "d", "e"];
  const { results } = await call("read_project_files", { projectId: "42", entries: paths.map(path => ({ path, startLine: 2 })) });
  assert.equal(peak, 4);
  assert.deepEqual(results.map(r => r.path), paths);
  assert.equal(results[1].code, "NOT_FOUND"); assert.doesNotMatch(JSON.stringify(results), /private\/data/);
  assert.match(results[0].content, /^2: x/); assert.ok(results[0].content.length < 8192);
  assert.equal(results[0].totalLines, 3); assert.equal(results[0].partialLine, true);
  assert.equal(results[0].truncated, true); assert.equal(results[0].nextStartLine, 3);
});

test("同文件别名只提交一次；不同文件并行，冲突不重试", async (t) => {
  let active = 0, peak = 0;
  const requests = [];
  const { call } = await fixture(t, { getHost: () => ({ async call(method, req) {
    assert.equal(method, "connector.projectFile");
    if (req.identityOnly) return { identity: req.path === "alias" ? "a" : req.path, path: req.path };
    requests.push(req); peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    if (req.path === "b") throw Object.assign(new Error(), { errorCode: "CONFLICT" });
    return { version: "b".repeat(64), numbers: [2, 3] };
  } }) });
  const entries = ["a", "b", "alias"].map((path, i) => ({ path, expectedVersion: "a".repeat(64), oldText: String(i), newText: "x".repeat(8000) }));
  const { results } = await call("edit_project_files", { projectId: "42", entries });
  assert.equal(peak, 2); assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].replacements.map(r => r.oldText), ["0", "2"]);
  assert.deepEqual(results.map(r => r.entryIndexes), [[0, 2], [1]]);
  assert.equal(results[1].code, "CONFLICT"); assert.ok(results[0].diff.length < 512);
  assert.match(results[0].diff, /@@ 2 @@/);
});

test("only the connector plugin reaches encrypted storage", async (t) => {
  const { controller, dataDir, send } = await fixture(t);
  const operation = "connector/credentials/read";
  await assert.rejects(controller.invoke({ operation, source: "mcp", pluginContext }), { code: "PERMISSION_DENIED" });
  await assert.rejects(controller.invoke({ operation, source: "plugin", pluginContext: { pluginId: "other" } }), { code: "PERMISSION_DENIED" });
  assert.equal(await send(operation, []), null);
  const json = '{"refreshToken":"sensitive-test-value"}';
  assert.deepEqual(await send("connector/credentials/write", [json]), { ok: true });
  assert.equal(await send(operation, []), json);
  assert.ok(!(await readFile(join(dataDir, "remote-connector-credentials.enc"), "utf8")).includes("sensitive-test-value"));
  const unavailable = await fixture(t, { safeStorage: { ...storage, isEncryptionAvailable: () => false } });
  await assert.rejects(unavailable.send(operation, []), { code: "SECURE_STORAGE_UNAVAILABLE" });
});

test("macOS 只在升级时读取一次旧凭据，后续启动、请求和写入不触发交互授权", async t => {
  const { dataDir } = await fixture(t);
  const file = join(dataDir, "remote-connector-credentials.enc");
  const json = JSON.stringify({ version: 2, keys: [{ name: "原设备" }], grants: [], tokens: [], clients: [] });
  const calls = [];
  let decrypted = 0;
  const legacy = { ...storage, decryptString() { decrypted++; return json; } };
  const helper = async (action, input) => { calls.push(action); return Buffer.from(input).reverse(); };
  const first = createMacConnectorCredentials(dataDir, legacy, helper);
  await first.prepare();
  assert.equal(await first.read(), null);
  assert.deepEqual(calls, []);
  await writeFile(file, "v10旧密文");
  await first.prepare();
  assert.equal((await readFile(file)).includes("原设备"), false);
  const next = createMacConnectorCredentials(dataDir, legacy, helper);
  await next.prepare();
  const { send } = await fixture(t, { dataDir, macCredentials: next, safeStorage: { isEncryptionAvailable: () => assert.fail() } });
  assert.equal(await send("connector/credentials/read", []), json);
  await send("connector/credentials/write", [json]);
  assert.equal(decrypted, 1);
  assert.deepEqual(calls, ["create", "open", "open", "seal"]);
  await next.prepare(true);
  assert.deepEqual(calls.slice(-2), ["authorize", "open"]);
});

test("macOS 迁移失败保留旧文件，插件读写不重试授权，只有本机修复允许交互", async t => {
  const { dataDir } = await fixture(t);
  const file = join(dataDir, "remote-connector-credentials.enc");
  await writeFile(file, "v10旧密文");
  const calls = [];
  let decrypted = 0;
  const legacy = { ...storage, decryptString() { decrypted++; return '{"version":2}'; } };
  const mac = createMacConnectorCredentials(dataDir, legacy, async (action, input) => {
    calls.push(action);
    if (action === "create") return Buffer.from("读回不匹配");
    return Buffer.from(input).reverse();
  });
  await assert.rejects(mac.prepare());
  await assert.rejects(mac.read(), { code: "SECURE_STORAGE_UNAVAILABLE" });
  await assert.rejects(mac.write("{}"), { code: "SECURE_STORAGE_UNAVAILABLE" });
  assert.equal(await readFile(file, "utf8"), "v10旧密文");
  assert.equal(decrypted, 1);
  assert.deepEqual(calls, ["create", "open"]);
  await mac.prepare(true);
  assert.deepEqual(calls.slice(-2), ["authorize-create", "open"]);
  const saved = await readFile(file);
  const locked = createMacConnectorCredentials(dataDir, legacy, async action => { calls.push(action); throw new Error("locked"); });
  await locked.prepare();
  await assert.rejects(locked.read());
  await assert.rejects(locked.write("{}"));
  assert.deepEqual(calls.slice(-2), ["open", "seal"]);
  assert.equal(decrypted, 2);
  assert.deepEqual(await readFile(file), saved);
});

test("idempotency shares concurrent results, rejects changed arguments, and remains actor scoped", async (t) => {
  let prompts = 0;
  const { call, events } = await fixture(t, { invoke: async (channel) => {
    assert.equal(channel, IPC.invoke.agentPrompt);
    return { accepted: true, turnId: `run-${++prompts}` };
  } });
  const input = { sessionId: "s1", prompt: "run", idempotencyKey: "key" };
  const [first, retry] = await Promise.all([call("send_prompt", input), call("send_prompt", { idempotencyKey: "key", prompt: "run", sessionId: "s1" })]);
  assert.deepEqual(first, { status: "accepted", sessionId: "s1", runId: "run-1" });
  assert.deepEqual(retry, first);
  await assert.rejects(call("send_prompt", { ...input, prompt: "different" }), { code: "CONFLICT" });
  assert.equal((await call("send_prompt", input, "other-actor")).runId, "run-2");
  assert.deepEqual(events, [{ reason: "plugin.prompt" }, { reason: "plugin.prompt" }]);
});

test("creation and direct-send receipts survive a controller restart", async (t) => {
  const prompt = "prompt text must not be stored";
  const idempotencyKey = "raw-connector-number";
  const actor = "raw-connector-actor";
  let mutations = 0;
  const { dataDir, call } = await fixture(t, { invoke: async (channel, [request]) => {
    const id = `s-${++mutations}`;
    if (channel === IPC.invoke.sessionCreate) return { session: { id, title: request.title, apiKey: "private-test-key" } };
    assert.equal(channel, IPC.invoke.agentPrompt);
    return { accepted: true, turnId: "durable-run" };
  } });
  const createArgs = { title: "session title", idempotencyKey };
  const regular = await call("create_session", createArgs, actor);
  const temporary = await call("create_temporary_session", createArgs, actor);
  const sendArgs = { sessionId: regular.sessionId, prompt, idempotencyKey };
  const sent = await call("send_prompt", sendArgs, actor);
  const restarted = await fixture(t, { dataDir });
  assert.deepEqual(await restarted.call("create_session", createArgs, actor), regular);
  assert.deepEqual(await restarted.call("create_temporary_session", createArgs, actor), temporary);
  assert.deepEqual(await restarted.call("send_prompt", sendArgs, actor), sent);
  await assert.rejects(restarted.call("send_prompt", { ...sendArgs, prompt: "changed" }, actor), { code: "CONFLICT" });
  assert.equal(mutations, 3);
  const raw = await readFile(join(dataDir, "remote-connector-receipts.json"), "utf8");
  for (const secret of [prompt, idempotencyKey, actor, "private-test-key"]) assert.equal(raw.includes(secret), false);
  assert.equal(Object.values(JSON.parse(raw)).every(({ status }) => status === "result"), true);
});

test("pending receipts survive interruption and block replay and changed arguments", async (t) => {
  const input = { sessionId: "s1", prompt: "run once", idempotencyKey: "pending-key" };
  const { dataDir, call } = await fixture(t, { invoke: async () => { throw new Error("transport interrupted"); } });
  await assert.rejects(call("send_prompt", input), /transport interrupted/);
  const raw = await readFile(join(dataDir, "remote-connector-receipts.json"), "utf8");
  const [entry] = Object.values(JSON.parse(raw));
  assert.equal(entry.status, "pending");
  assert.equal(Object.hasOwn(entry, "result"), false);
  const restarted = await fixture(t, { dataDir });
  await assert.rejects(restarted.call("send_prompt", input), { code: "IDEMPOTENCY_RESULT_UNKNOWN", message: /结果待确认/ });
  await assert.rejects(restarted.call("send_prompt", { ...input, prompt: "changed" }), { code: "CONFLICT" });
});

test("unavailable receipt storage blocks the requested mutation", async (t) => {
  const root = await fixture(t);
  const dataDir = join(root.dataDir, "not-a-directory");
  await writeFile(dataDir, "blocked");
  let invoked = false;
  const { call } = await fixture(t, { dataDir, invoke: async () => { invoked = true; } });
  await assert.rejects(call("create_session", { idempotencyKey: "k" }), { code: "IDEMPOTENCY_STORAGE_UNAVAILABLE" });
  assert.equal(invoked, false);
});

test("message pagination binds the cursor to the session and keeps reasoning and credentials out", async (t) => {
  const { call } = await fixture(t, { invoke: async (channel, [input]) => {
    assert.equal(channel, IPC.invoke.sessionGet);
    return { session: { id: "s1", messageStart: 5, hasMoreBefore: !input.messageBefore, messages: [
      { id: "a", role: "assistant", content: "hello <thinking>hidden</thinking> password=hush", thinking: "hidden" },
      { id: "system", role: "user", content: "private", modelSystem: {} },
    ] } };
  } });
  const page = await call("list_messages", { sessionId: "s1" });
  assert.equal(page.hasMore, true);
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].content, "hello  password=[已隐藏]");
  assert.equal((await call("list_messages", { sessionId: "s1", cursor: page.nextCursor })).nextCursor, null);
  await assert.rejects(call("list_messages", { sessionId: "s2", cursor: page.nextCursor }), { code: "INVALID_PARAMS" });
});

test("artifact IDs cannot read an arbitrary path or a link outside scratch", async (t) => {
  let scratch;
  const { call, dataDir } = await fixture(t, {
    invoke: async () => ({ session: { id: "s1" } }),
    getHost: () => ({ call: async (method) => method === "artifacts.list" ? { artifacts: [] } : { path: scratch } }),
  });
  scratch = join(dataDir, "scratch", "s1");
  await mkdir(scratch, { recursive: true });
  const privateFile = join(dataDir, "private.txt");
  await writeFile(privateFile, "private");
  await writeFile(join(scratch, "document.txt"), "visible");
  if (process.platform !== "win32") await symlink(privateFile, join(scratch, "outside.txt"));
  const { artifacts } = await call("list_artifacts", { sessionId: "s1" });
  assert.deepEqual(artifacts.map(({ name }) => name), ["document.txt"]);
  assert.equal((await call("read_artifact", { sessionId: "s1", artifactId: artifacts[0].artifactId })).content, "dmlzaWJsZQ==");
  await assert.rejects(call("read_artifact", { sessionId: "s1", artifactId: privateFile }), { code: "NOT_FOUND" });
});

test("a queue receipt follows its durable run and live waiting states", async (t) => {
  let persisted = null;
  let pendingInputs = [];
  let pendingApprovals = [];
  const { call } = await fixture(t, {
    invoke: async () => ({ id: "queued-id" }),
    getHost: () => ({ call: async () => persisted }),
    getBridge: () => ({
      queue: { list: () => [{ id: "queued-id", sessionId: "s1", content: "work", position: 1 }] },
      agentHost: {
        getTurn: () => ({ sessionId: "s1", status: "queued", queuePosition: 1 }),
        runtimeTurnId: () => persisted?.runId ?? "queued-id",
        snapshotForDesktop: async () => ({ activeTurn: { id: "queued-id", status: "running" }, pendingInputs, pendingApprovals }),
      },
    }),
  });
  const receipt = await call("enqueue_prompt", { sessionId: "s1", prompt: "work", idempotencyKey: "q" });
  const { queueItemId } = receipt;
  assert.equal(receipt.runId, null);
  assert.equal((await call("list_queue", { sessionId: "s1" })).entries[0].queueItemId, queueItemId);
  const lookup = () => call("get_run_status", { sessionId: "s1", queueItemId });
  assert.equal((await lookup()).status, "queued");
  persisted = { sessionId: "s1", runId: "durable-run", queueItemId, status: "running" };
  pendingInputs = [{ turnId: "queued-id" }];
  assert.equal((await lookup()).status, "waiting_input");
  pendingApprovals = [{ turnId: "durable-run" }];
  assert.equal((await lookup()).status, "waiting_approval");
  persisted.status = "completed";
  assert.deepEqual(await lookup(), persisted);
  await assert.rejects(call("get_run_status", { sessionId: "s1", runId: "durable-run", queueItemId }), { code: "INVALID_PARAMS" });
});

test("立即发送复用队列 IPC，把对外队列 ID 还原并定向宿主运行 ID", async (t) => {
  const requests = [];
  const queued = { id: "logical-queued", sessionId: "s1", content: "已有消息", position: 1 };
  const { call } = await fixture(t, {
    getBridge: () => ({
      queue: { list: (sessionId) => { assert.equal(sessionId, "s1"); return [queued]; } },
    }),
    invoke: async (channel, args) => {
      requests.push({ channel, args });
      assert.equal(channel, IPC.invoke.agentQueueSteer);
      return { accepted: true, turnId: "runtime-current" };
    },
  });
  const input = { sessionId: "s1", queueItemId: connectorQueueKey(queued.id), runId: "runtime-current" };
  assert.deepEqual(await call("send_queue_item_now", input), { status: "accepted", ...input });
  assert.deepEqual(requests, [{ channel: IPC.invoke.agentQueueSteer, args: [{
    sessionId: "s1", queuedTurnId: "logical-queued", expectedTurnId: "runtime-current",
  }] }]);
});

test("立即发送校验参数与队列归属，并交原链路校验目标轮次", async (t) => {
  let activeRunId = "runtime-current";
  const requests = [];
  const { call } = await fixture(t, {
    getBridge: () => ({
      queue: { list: (sessionId) => sessionId === "s1" ? [{ id: "logical-queued", sessionId }] : [] },
    }),
    invoke: async (channel, [request]) => {
      assert.equal(channel, IPC.invoke.agentQueueSteer);
      requests.push(request);
      if (request.expectedTurnId !== activeRunId) throw Object.assign(new Error("the active turn changed"), { code: "CONFLICT" });
      assert.fail("unexpected target turn");
    },
  });
  const input = { sessionId: "s1", queueItemId: "queue:logical-queued", runId: "runtime-current" };
  for (const key of Object.keys(input)) {
    const missing = { ...input };
    delete missing[key];
    await assert.rejects(call("send_queue_item_now", missing), { code: "INVALID_PARAMS" });
    await assert.rejects(call("send_queue_item_now", { ...input, [key]: " " }), { code: "INVALID_PARAMS" });
  }
  for (const patch of [
    { sessionId: "other" }, { queueItemId: "queue:missing" }, { queueItemId: "logical-queued" },
  ]) await assert.rejects(call("send_queue_item_now", { ...input, ...patch }), { code: "NOT_FOUND" });
  assert.deepEqual(requests, []);
  for (const runId of ["runtime-old", "runtime-other-session", "logical-current"]) {
    await assert.rejects(call("send_queue_item_now", { ...input, runId }), { code: "CONFLICT" });
  }
  activeRunId = undefined;
  await assert.rejects(call("send_queue_item_now", input), { code: "CONFLICT" });
  await assert.rejects(call("send_queue_item_now", { ...input, sessionId: "native-pi:s1" }), { code: "UNSUPPORTED" });
  assert.deepEqual(requests.map(({ expectedTurnId }) => expectedTurnId), ["runtime-old", "runtime-other-session", "logical-current", "runtime-current"]);
});

test("立即发送透传原链路的换轮拒绝，不另发提示或误报接收成功", async (t) => {
  let attempts = 0;
  let receipt;
  const { call } = await fixture(t, {
    getBridge: () => ({
      queue: { list: () => [{ id: "q1", sessionId: "s1" }] },
    }),
    invoke: async (channel, [request]) => {
      assert.equal(channel, IPC.invoke.agentQueueSteer);
      assert.deepEqual(request, { sessionId: "s1", queuedTurnId: "q1", expectedTurnId: "runtime-current" });
      attempts++;
      if (!receipt) throw Object.assign(new Error("The target turn has ended"), { errorCode: "TURN_NOT_FOUND" });
      return receipt;
    },
  });
  const input = { sessionId: "s1", queueItemId: "queue:q1", runId: "runtime-current" };
  await assert.rejects(call("send_queue_item_now", input), { code: "TURN_NOT_FOUND" });
  for (receipt of [
    { accepted: false, turnId: "runtime-current" }, { accepted: true, turnId: "runtime-next" },
  ]) await assert.rejects(call("send_queue_item_now", input), { code: "CONFLICT" });
  assert.equal(attempts, 3);
});

test("立即发送允许原链路在目标结束后结清已接收回执", async (t) => {
  let attempts = 0;
  const { call } = await fixture(t, {
    getBridge: () => ({ queue: { list: () => [{ id: "q1", sessionId: "s1" }] } }),
    invoke: async (channel, [request]) => {
      assert.equal(channel, IPC.invoke.agentQueueSteer);
      assert.deepEqual(request, { sessionId: "s1", queuedTurnId: "q1", expectedTurnId: "runtime-ended" });
      if (++attempts === 1) throw Object.assign(new Error("Steering was accepted but removing the queued entry failed; retry or delete it."), { code: "CONFLICT" });
      return { accepted: true, turnId: "runtime-ended" };
    },
  });
  const input = { sessionId: "s1", queueItemId: "queue:q1", runId: "runtime-ended" };
  await assert.rejects(call("send_queue_item_now", input), { code: "CONFLICT" });
  assert.deepEqual(await call("send_queue_item_now", input), { status: "accepted", ...input });
  assert.equal(attempts, 2);
});

test("connector snapshots use runtime turn IDs while queued turns keep their queue IDs", async () => {
  const startup = await readFile(new URL("../electron/main/bootstrap/startup.ts", import.meta.url), "utf8");
  const runtime = await readFile(new URL("../electron/main/plugin-runtime.ts", import.meta.url), "utf8");
  assert.equal([...runtime.matchAll(/await capture\(sessionId, pluginId\)/g)].length, 3);

  // Run the startup callback without importing Electron or starting a window.
  const callback = startup.match(/desktopSessionSnapshot: (async \(sessionId, pluginId\) => \{[\s\S]*?\n      \}),/)?.[1];
  assert.ok(callback);
  const raw = {
    activeTurn: { id: "logical-active" },
    queuedTurns: [{ id: "still-queued" }],
    items: [{ turnId: "logical-active" }, { turnId: "already-durable" }],
    activeItems: [{ turnId: "logical-active" }],
    pendingInputs: [{ turnId: "logical-active" }],
    pendingApprovals: [{ turnId: "logical-active" }],
  };
  const state = { agentHostBridge: { agentHost: {
    snapshotForDesktop: async () => raw,
    runtimeTurnId(sessionId, id) {
      assert.equal(sessionId, "s1");
      if (id === "logical-active") return "durable-active";
      if (id === "already-durable") throw Object.assign(new Error("history"), { code: "NOT_FOUND" });
      assert.fail(`unexpected lookup of ${id}`);
    },
  } } };
  const capture = new Function("state", "REMOTE_CONNECTOR_PLUGIN_ID", "connectorQueueKey", `return ${stripTypeScriptTypes(callback)}`)(state, REMOTE_CONNECTOR_PLUGIN_ID, connectorQueueKey);
  assert.deepEqual(await capture("s1", REMOTE_CONNECTOR_PLUGIN_ID), {
    activeTurn: { id: "durable-active", queueItemId: "queue:logical-active" },
    queuedTurns: [{ id: "still-queued", queueItemId: "queue:still-queued" }],
    items: [{ turnId: "durable-active" }, { turnId: "already-durable" }],
    activeItems: [{ turnId: "durable-active" }],
    pendingInputs: [{ turnId: "durable-active" }],
    pendingApprovals: [{ turnId: "durable-active" }],
  });
  assert.equal(await capture("s1", "another-plugin"), raw);
  assert.equal(raw.activeTurn.id, "logical-active");
});

async function workspaceFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-connector-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const workspace = join(root, "project");
  const isolated = join(root, "isolated");
  const scratch = join(dataDir, "scratch", "s1");
  await Promise.all([workspace, isolated, scratch].map((path) => mkdir(path, { recursive: true })));
  const summary = { id: "s1", projectPath: workspace };
  const result = await fixture(t, {
    dataDir,
    invoke: async (channel) => { assert.equal(channel, IPC.invoke.sessionGet); return { session: summary }; },
    getHost: () => ({ call: async (method) => {
      if (method === "worktree.location") return { path: isolated };
      assert.equal(method, "session.getScratchPath");
      return { path: scratch };
    } }),
  });
  return { ...result, root, workspace, isolated, scratch, summary };
}

test("工作区目录包含隐藏文件并分页，UTF-8 续读保留原文和完整字符", async (t) => {
  const { call, workspace } = await workspaceFixture(t);
  const text = '\ufeffA中🦖文\n<thinking>源码标签</thinking> password="example"';
  await Promise.all([
    writeFile(join(workspace, "README.md"), text),
    writeFile(join(workspace, ".hidden"), "hidden"),
    mkdir(join(workspace, "src")),
  ]);
  const page = await call("list_workspace_files", { sessionId: "s1", limit: 2 });
  assert.deepEqual(page.entries.map(({ name }) => name), [".hidden", "README.md"]);
  assert.equal(page.nextOffset, 2);
  const next = await call("list_workspace_files", { sessionId: "s1", offset: page.nextOffset });
  assert.deepEqual(next.entries, [{ name: "src", path: "src", type: "directory" }]);
  assert.equal(next.nextOffset, null);
  let offset = 0;
  let joined = "";
  do {
    const part = await call("read_workspace_file", { sessionId: "s1", path: "README.md", offset, maxBytes: 4 });
    joined += part.content;
    assert.equal(part.bytesRead, Buffer.byteLength(part.content));
    if (part.nextOffset !== null) assert.ok(part.nextOffset > offset);
    offset = part.nextOffset;
  } while (offset !== null);
  assert.equal(joined, text);
  await writeFile(join(workspace, "empty"), "");
  assert.equal((await call("read_workspace_file", { sessionId: "s1", path: "empty" })).nextOffset, null);
});

test("二进制和超过 1 MiB 的工作区文件可按字节续读", async (t) => {
  const { call, workspace } = await workspaceFixture(t);
  const content = Buffer.alloc(1024 * 1024 + 5, 255);
  await writeFile(join(workspace, "data.bin"), content);
  const input = { sessionId: "s1", path: "data.bin" };
  await assert.rejects(call("read_workspace_file", input), { code: "INVALID_ENCODING" });
  const first = await call("read_workspace_file", { ...input, encoding: "base64", maxBytes: 1024 * 1024 });
  const last = await call("read_workspace_file", { ...input, encoding: "base64", offset: first.nextOffset });
  assert.equal(first.nextOffset, 1024 * 1024);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(Buffer.concat([Buffer.from(first.content, "base64"), Buffer.from(last.content, "base64")]), content);
  await assert.rejects(call("read_workspace_file", { ...input, offset: content.length + 1 }), { code: "INVALID_PARAMS" });
  await assert.rejects(call("read_workspace_file", { ...input, maxBytes: 1024 * 1024 + 1 }), { code: "INVALID_PARAMS" });
  await assert.rejects(call("read_workspace_file", { sessionId: "s1", path: "." }), { code: "UNSUPPORTED" });
});

test("工作区读取不越过根目录、链接和应用内部数据边界", async (t) => {
  const { call, root, workspace, dataDir, summary } = await workspaceFixture(t);
  await writeFile(join(root, "outside.txt"), "outside");
  await writeFile(join(workspace, "inside.txt"), "inside");
  await writeFile(join(dataDir, "remote-connector-credentials.enc"), "private");
  await assert.rejects(call("read_workspace_file", { sessionId: "s1", path: "../outside.txt" }), { code: "FORBIDDEN" });
  if (process.platform !== "win32") {
    await symlink(join(root, "outside.txt"), join(workspace, "outside-link"));
    await symlink(join(workspace, "inside.txt"), join(workspace, "inside-link"));
    await assert.rejects(call("read_workspace_file", { sessionId: "s1", path: "outside-link" }), { code: "FORBIDDEN" });
    assert.equal((await call("read_workspace_file", { sessionId: "s1", path: "inside-link" })).content, "inside");
  }
  summary.projectPath = root;
  await assert.rejects(call("list_workspace_files", { sessionId: "s1", path: "data" }), { code: "FORBIDDEN" });
  await assert.rejects(call("read_workspace_file", { sessionId: "s1", path: "data/remote-connector-credentials.enc" }), { code: "FORBIDDEN" });
  summary.remoteWorkspace = { path: workspace };
  await assert.rejects(call("list_workspace_files", { sessionId: "s1" }), { code: "UNSUPPORTED" });
});

test("工作区文件跟随独立工作副本、临时工作区及无项目会话", async (t) => {
  const { call, workspace, isolated, scratch, summary } = await workspaceFixture(t);
  await Promise.all([[workspace, "project"], [isolated, "isolated"], [scratch, "scratch"]].map(([path, content]) => writeFile(join(path, "file.txt"), content)));
  const read = () => call("read_workspace_file", { sessionId: "s1", path: "file.txt" });
  assert.equal((await read()).content, "project");
  summary.worktree = {};
  assert.equal((await read()).content, "isolated");
  delete summary.worktree;
  delete summary.projectPath;
  summary.temporaryWorkspacePath = scratch;
  assert.equal((await read()).content, "scratch");
  delete summary.temporaryWorkspacePath;
  assert.equal((await read()).content, "scratch");
});
