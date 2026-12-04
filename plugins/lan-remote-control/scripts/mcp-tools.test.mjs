import assert from "node:assert/strict";
import { test } from "node:test";
import { createTools } from "../mcp/tools.cjs";

const read = { actorId: "actor-reader", permissions: { read: true } };
const write = { actorId: "actor-writer", permissions: { read: true, messages: true, edit: true, terminal: true } };
const terminal = { actorId: "actor-terminal", permissions: { terminal: true } };
const scope = { sessionId: "s1", runId: "r1" };

function fixture(results = {}) {
  const calls = [];
  const events = {
    get: (args) => { calls.push(["get", args]); return { events: [] }; },
    ensure: async (sessionId) => { calls.push(["ensure", sessionId]); },
    snapshot: (args) => { calls.push(["snapshot", args]); return { ...args, cursor: { epoch: "e", afterSeq: 0 }, snapshot: null }; },
  };
  const desktop = {
    invoke: async (request) => {
      calls.push(request);
      return results[request.args[0]] ?? { ok: true };
    },
  };
  return { tools: createTools({ desktop, events }), calls };
}

test("只读目录不公开写工具，直接调用同样拒绝", async () => {
  const { tools, calls } = fixture();
  const visible = new Set(tools.list(read.permissions).map(({ name }) => name));
  const writable = tools.list(write.permissions);
  assert.equal(writable.length, 47);
  assert.equal(new Set(writable.map(({ name }) => name)).size, 47);
  assert.ok(visible.has("list_messages") && visible.has("subscribe_run"));
  assert.ok(!visible.has("send_prompt") && !visible.has("open_session"));
  assert.deepEqual(tools.list({}), []);
  for (const { name } of writable.filter(({ name }) => !visible.has(name))) {
    await assert.rejects(tools.call(name, {}, read), { code: "FORBIDDEN" });
  }
  await assert.rejects(tools.call("connector/call", {}, write), { code: "NOT_FOUND" });
  await assert.rejects(tools.call("list_projects", {}, { actorId: "x", permissions: {} }), { code: "FORBIDDEN" });
  assert.deepEqual(calls, []);
});

test("工作区文件工具只读即可调用，并校验分页和编码参数", async () => {
  const file = { path: "README.md", content: "源码 <thinking>标签</thinking>", nextOffset: null };
  const { tools, calls } = fixture({ read_workspace_file: file });
  for (const name of ["list_workspace_files", "read_workspace_file"]) assert.ok(tools.list(read.permissions).some((entry) => entry.name === name));
  await tools.call("list_workspace_files", { sessionId: "s1", path: ".", offset: 100, limit: 10 }, read);
  assert.deepEqual(await tools.call("read_workspace_file", { sessionId: "s1", path: "README.md" }, read), file);
  await tools.call("read_workspace_file", { sessionId: "s1", path: "photo.png", encoding: "base64", offset: 1024, maxBytes: 1048576 }, read);
  assert.equal(calls.length, 3);
  for (const args of [
    { sessionId: "s1" },
    { sessionId: "s1", path: "a", offset: -1 },
    { sessionId: "s1", path: "a", maxBytes: 1048577 },
    { sessionId: "s1", path: "a", maxBytes: 3 },
    { sessionId: "s1", path: "a", encoding: "binary" },
  ]) await assert.rejects(tools.call("read_workspace_file", args, read), { code: "INVALID_ARGUMENT" });
  assert.equal(calls.length, 3);
});

test("项目文件工具验证批次和嵌套字段，读写权限和注解分离", async () => {
  const { tools, calls } = fixture();
  const readName = "read_project_files";
  const editName = "edit_project_files";
  const projectId = "project-1";
  const readEntry = { path: "README.md", startLine: 1, endLine: 2 };
  const editEntry = { path: "README.md", expectedVersion: "a".repeat(64), oldText: "原文", newText: "" };
  assert.deepEqual(tools.list(read.permissions).find(({ name }) => name === readName).annotations,
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.ok(!tools.list(read.permissions).some(({ name }) => name === editName));
  assert.deepEqual(tools.list({ edit: true }).find(({ name }) => name === editName).annotations,
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  await assert.rejects(tools.call(editName, { projectId, entries: [editEntry] }, read), { code: "FORBIDDEN" });

  for (const [name, entry] of [[readName, readEntry], [editName, editEntry]]) {
    for (const args of [
      { entries: [entry] },
      { projectId, entries: [] },
      { projectId, entries: Array(17).fill(entry) },
      { projectId, entries: [{ ...entry, path: "a".repeat(1025) }] },
      { projectId, entries: [{ ...entry, extra: true }] },
    ]) await assert.rejects(tools.call(name, args, write), { code: "INVALID_ARGUMENT" });
  }
  for (const fields of [{ startLine: 0 }, { startLine: 1.5 }, { endLine: "2" }]) {
    await assert.rejects(tools.call(readName, { projectId, entries: [{ ...readEntry, ...fields }] }, read), { code: "INVALID_ARGUMENT" });
  }
  for (const fields of [
    { expectedVersion: "g".repeat(64) }, { expectedVersion: "a".repeat(63) },
    { oldText: "" }, { oldText: "字".repeat(8193) }, { newText: "字".repeat(8193) }, { newText: undefined },
  ]) await assert.rejects(tools.call(editName, { projectId, entries: [{ ...editEntry, ...fields }] }, write), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(calls, []);

  const readArgs = { projectId, entries: [{ path: "a".repeat(1024) }, readEntry] };
  const editArgs = { projectId, entries: [editEntry, ...Array.from({ length: 15 }, (_, i) => ({ ...editEntry, oldText: `${i}`.padEnd(8192, "字"), newText: "字".repeat(8192) }))] };
  await tools.call(readName, readArgs, read);
  await tools.call(editName, editArgs, write);
  assert.deepEqual(calls, [
    { operation: "connector/call", args: [readName, readArgs, read.actorId] },
    { operation: "connector/call", args: [editName, editArgs, write.actorId] },
  ]);
});

test("项目任务工具只接受固定任务和合法游标，读输出也需要终端权限", async () => {
  const { tools, calls } = fixture();
  const projectId = "project-1";
  const task = { projectId, taskId: "task-1" };
  const taskTypes = ["git_status", "git_diff", "git_log"];
  const start = "run_project_task";
  const output = "read_project_task_output";
  const stop = "stop_project_task";
  const readNames = tools.list(read.permissions).map(({ name }) => name);
  const writeTools = new Map(tools.list(terminal.permissions).map((tool) => [tool.name, tool]));
  assert.ok(readNames.includes("read_project_files"));
  assert.ok(!writeTools.has("edit_project_files"));
  assert.deepEqual(writeTools.get(start).inputSchema.properties.taskType, { type: "string", enum: taskTypes });
  assert.deepEqual(writeTools.get(output).inputSchema.properties.cursor,
    { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

  for (const [name, title, args] of [
    [start, "运行项目任务", { projectId, taskType: "git_status" }],
    [output, "读取项目任务输出", task],
    [stop, "停止项目任务", task],
  ]) {
    const { inputSchema, annotations } = writeTools.get(name);
    assert.ok(!readNames.includes(name));
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(inputSchema.required, Object.keys(args));
    assert.deepEqual(annotations,
      { title, readOnlyHint: name === output, destructiveHint: false, idempotentHint: name !== start, openWorldHint: false });
    await assert.rejects(tools.call(name, args), { code: "FORBIDDEN" });
    await assert.rejects(tools.call(name, args, read), { code: "FORBIDDEN" });
    await assert.rejects(tools.call(name, { ...args, extra: true }, terminal), { code: "INVALID_ARGUMENT" });
    for (const key of Object.keys(args)) {
      const missing = { ...args };
      delete missing[key];
      await assert.rejects(tools.call(name, missing, terminal), { code: "INVALID_ARGUMENT" });
    }
  }
  await assert.rejects(tools.call(start, { projectId, taskType: "git_fetch" }, write), { code: "INVALID_ARGUMENT" });
  for (const cursor of [-1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(tools.call(output, { ...task, cursor }, terminal), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(calls, []);

  const requests = [
    ...taskTypes.map((taskType) => [start, { projectId, taskType }, terminal]),
    [output, task, terminal],
    [output, { ...task, cursor: 0 }, terminal],
    [output, { ...task, cursor: Number.MAX_SAFE_INTEGER }, terminal],
    [stop, task, terminal],
  ];
  for (const [name, args, actor] of requests) await tools.call(name, args, actor);
  assert.deepEqual(calls, requests.map(([name, args, actor]) => ({ operation: "connector/call", args: [name, args, actor.actorId] })));
});

test("公布的 schema 也是调用边界，拒绝多余字段、错误类型与缺少项目", async () => {
  const { tools, calls } = fixture();
  const schema = tools.list(read.permissions).find(({ name }) => name === "list_messages").inputSchema;
  assert.equal(schema.additionalProperties, false);
  schema.properties.extra = { type: "string" };
  const cases = [
    ["list_messages", { sessionId: "s1", extra: true }],
    ["list_messages", { sessionId: "s1", limit: "1" }],
    ["subscribe_run", { ...scope, actorId: "injected" }],
    ["get_run_events", { ...scope, afterSeq: -1 }],
    ["create_session", { title: "你好" }],
    ["set_session_model", { sessionId: "s1" }],
    ["set_session_model", { sessionId: "s1", thinkingLevel: "invalid" }],
    ["answer_question", { sessionId: "s1", requestId: "input-1", answers: [[{ label: "不允许" }]] }],
    ["list_projects", JSON.parse('{"__proto__":{}}')],
  ];
  for (const [name, args] of cases) await assert.rejects(tools.call(name, args, write), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(calls, []);
  const prompt = { sessionId: "s1", prompt: "你好", idempotencyKey: "key-1" };
  await tools.call("send_prompt", prompt, write);
  assert.deepEqual(calls, [["ensure", "s1"], { operation: "connector/call", args: ["send_prompt", prompt, write.actorId] }]);
  await tools.call("send_prompt", { sessionId: "s1", prompt: "无需编号" }, write);
  await tools.call("get_run_status", { sessionId: "s1", queueItemId: "queue:q1" }, read);
  assert.equal(calls.at(-1).args[1].queueItemId, "queue:q1");
});

test("立即发送沿用写权限和共享调用，三个定位参数必填", async () => {
  const input = { ...scope, queueItemId: "queue:q1" };
  const receipt = { status: "accepted", ...input };
  const { tools, calls } = fixture({ send_queue_item_now: receipt });
  assert.ok(tools.list({ messages: true }).some(({ name }) => name === "send_queue_item_now"));
  assert.ok(!tools.list(read.permissions).some(({ name }) => name === "send_queue_item_now"));
  await assert.rejects(tools.call("send_queue_item_now", input, read), { code: "FORBIDDEN" });
  for (const key of Object.keys(input)) {
    const missing = { ...input };
    delete missing[key];
    await assert.rejects(tools.call("send_queue_item_now", missing, write), { code: "INVALID_ARGUMENT" });
    await assert.rejects(tools.call("send_queue_item_now", { ...input, [key]: 1 }, write), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(tools.call("send_queue_item_now", { ...input, prompt: "另发内容" }, write), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(calls, []);
  assert.deepEqual(await tools.call("send_queue_item_now", input, write), receipt);
  assert.deepEqual(calls, [{ operation: "connector/call", args: ["send_queue_item_now", input, write.actorId] }]);
});

test("三个事件工具调用插件事件层，订阅回执交给连接路由", async () => {
  const { tools, calls } = fixture();
  const cursor = { epoch: "e", afterSeq: 0 };
  assert.deepEqual(await tools.call("get_run_events", { ...scope, ...cursor }, read), { events: [] });
  assert.deepEqual(await tools.call("subscribe_run", scope, read), { ...scope, cursor, snapshot: null, subscribed: true });
  assert.deepEqual(await tools.call("unsubscribe_run", scope, read), { ...scope, subscribed: false });
  assert.deepEqual(calls, [["get", { ...scope, ...cursor }], ["snapshot", scope]]);
});

test("历史消息和工作更新只返回公开字段", async () => {
  const { tools } = fixture({
    list_messages: { nextCursor: "cursor-2", messages: [
      { id: "a", role: "assistant", runId: "r1", content: [{ type: "thinking", text: "PRIVATE_REASONING" }, { type: "text", text: "可见", providerReplay: "PRIVATE_REPLAY" }], thinking: "PRIVATE_INTERNAL" },
      { id: "t", role: "tool", toolName: "Shell", content: "PRIVATE_TOOL", toolResult: { apiKey: "PRIVATE_KEY" } },
      { id: "s", role: "system", content: "PRIVATE_SYSTEM" },
    ] },
    list_work_updates: { items: [
      { messageId: "a", sessionTitle: "项目", role: "assistant", runId: null, text: "完成 <thinking>PRIVATE_REASONING</thinking>token=PRIVATE_TOKEN", thinking: "PRIVATE_INTERNAL" },
    ], hasMore: true, nextCursor: "cursor-3", extra: { password: "PRIVATE_PASSWORD" } },
  });
  const history = await tools.call("list_messages", { sessionId: "s1", cursor: "cursor-1", limit: 1 }, read);
  assert.deepEqual(history, { nextCursor: "cursor-2", messages: [
    { id: "a", role: "assistant", runId: "r1", content: [{ type: "text", text: "可见" }] },
    { id: "t", role: "tool", toolName: "Shell" },
  ] });
  const updates = await tools.call("list_work_updates", { start: "2026-10-01T00:00:00Z", end: "2026-10-02T00:00:00Z", cursor: "cursor" }, read);
  assert.deepEqual(updates, { hasMore: true, nextCursor: "cursor-3", items: [
    { messageId: "a", sessionTitle: "项目", role: "assistant", runId: null, text: "完成 token=[已隐藏]" },
  ] });
});

test("订阅期间撤销权限时，写请求不会发给宿主", async () => {
  const { tools, calls } = fixture();
  await assert.rejects(tools.call("send_prompt", { sessionId: "s1", prompt: "你好", idempotencyKey: "key" }, {
    ...write, authorize: () => ({ ...write, permissions: { read: true, edit: true, terminal: true, messages: false } }),
  }), { code: "FORBIDDEN" });
  assert.deepEqual(calls, [["ensure", "s1"]]);
});

test("四个开关的全部组合：发现和直接调用一致，单开一项不借用其他权限", async () => {
  const { tools } = fixture();
  const samples = [
    ["read", "list_projects", {}],
    ["messages", "send_prompt", { sessionId: "s1", prompt: "消息" }],
    ["edit", "edit_project_files", { projectId: "p1", entries: [{ path: "a", expectedVersion: "0".repeat(64), oldText: "a", newText: "b" }] }],
    ["terminal", "read_project_task_output", { projectId: "p1", taskId: "t1" }],
  ];
  for (let mask = 0; mask < 16; mask++) {
    const permissions = Object.fromEntries(samples.map(([flag], i) => [flag, Boolean(mask & (1 << i))]));
    const catalog = tools.list(permissions).map(tool => tool.name);
    for (const [flag, name, args] of samples) {
      assert.equal(catalog.includes(name), permissions[flag], `${mask}: ${name}`);
      const result = tools.call(name, args, { actorId: "actor", permissions });
      if (permissions[flag]) await result;
      else await assert.rejects(result, { code: "FORBIDDEN" });
    }
  }
});
