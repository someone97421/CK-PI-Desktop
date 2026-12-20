import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import approvals from "../../../plugins/canvas-bridge/approvals.cjs";
import events from "../../../plugins/canvas-bridge/card-events.cjs";
import connectionApi from "../../../plugins/canvas-bridge/connection.cjs";

const key = id => JSON.stringify(["profile", "project", "work", id]);
const card = id => ({ id, projectId: "project", workSessionId: "work", items: [{ id: "i", nodeId: "n", status: "pending" }] });
const connect = () => ({ channel: "current", context: { projectId: "project" }, profile: { id: "profile" }, controller: new AbortController() });

test("嵌入桥只保存，不提交审批或暴露凭据", () => {
  const source = path => readFileSync(new URL(`../../../plugins/canvas-bridge/${path}`, import.meta.url), "utf8");
  const panel = source("panel/panel.js");
  assert.match(panel, /current\.call\('confirmation\.flush', params\)/);
  assert.doesNotMatch(panel, /confirmation\.decide|\/approve|\/reject|agentTokens/);
});

test("分片事件按卡刷新，历史卡不唤醒，进度不启动模型", async t => {
  const connection = connect(), calls = [];
  connection.origin = new URL("http://localhost");
  connection.turnForKey = k => k === key("one") ? "turn" : "other";
  const previous = globalThis.pi, fetch = globalThis.fetch;
  t.after(() => { connection.controller.abort(); globalThis.pi = previous; globalThis.fetch = fetch; });
  globalThis.pi = { ui: { refreshInlineView: input => calls.push(input) }, agent: { notifyTasks: id => calls.push(id) } };
  globalThis.fetch = async () => ({ ok: true, headers: new Headers({ "content-type": "text/event-stream" }),
    body: (async function* () {
      yield Buffer.from('event: card-review\ndata: {"confirmationId":"old"}\n\nevent: card-progress\ndata: {"confir');
      yield Buffer.from('mationId":"one"}\n\nevent: card-changed\ndata: {"confirmationId":"one"}\n\n');
      yield Buffer.from('event: card-settled\ndata: {"confirmationId":"one"}\n\n');
      yield Buffer.from('data: {"confirmationId":"one"}\r\n\r\n');
    })() });
  events.subscribe(connection, "session", "project", "work", [key("one")]);
  await new Promise(setImmediate);
  const refresh = { sessionId: "session", turnId: "turn" };
  assert.deepEqual(calls, [refresh, refresh, "session"]);
});

test("订阅失效后清理流，未授权不重复订阅，404 不循环自唤醒", async t => {
  const previous = globalThis.pi, fetch = globalThis.fetch;
  t.after(() => { globalThis.pi = previous; globalThis.fetch = fetch; });
  for (const status of [401, 403, 404]) {
    const connection = connect();
    connection.origin = new URL("http://localhost");
    const calls = [];
    globalThis.pi = { ui: { showToast: () => calls.push("toast") }, agent: { notifyTasks: () => calls.push("wake") } };
    globalThis.fetch = async () => { calls.push("fetch"); return { ok: false, status }; };
    const subscribe = () => events.subscribe(connection, "s", "project", "work", [key("one")]);
    subscribe();
    await new Promise(setImmediate);
    assert.equal(connection.streams.size, 0);
    subscribe();
    await new Promise(setImmediate);
    assert.deepEqual(calls, status === 404 ? ["fetch", "fetch"] : ["fetch", "toast"]);
    connection.controller.abort();
  }
});

test("整卡状态暂未同步时保留提交中和运行中的任务", async () => {
  const connection = connect();
  connection.streams = new Map([[JSON.stringify(["project", "work"]), { controller: new AbortController(), keys: new Set() }]]);
  const options = { sessionId: "s", keys: [key("one")], reason: "event", canReport: true };
  const item = { status: "submitting" };
  const state = { confirmations: [{ ...card("one"), items: [item] }], tasks: [] };
  const read = async name => name === "canvas_work_state" ? state : { runningConfirmationIds: [], reviews: [] };
  assert.deepEqual(await events.check(connection, options, read), { completed: [] });
  Object.assign(item, { status: "submitted", taskId: "task" });
  state.tasks.push({ id: "task", status: "running" });
  assert.deepEqual(await events.check(connection, options, read), { completed: [] });
  state.tasks[0].status = "canceled";
  state.confirmations.push({ ...card("cleared"), items: [{ status: "submitted", taskId: "removed" }] });
  options.keys.push(key("cleared"));
  assert.deepEqual(await events.check(connection, options, read), { completed: options.keys });
  assert.equal(connection.streams.size, 0);
});

test("只有明确的凭据失效才重新签发，网络失败保留原身份", async () => {
  for (const code of ["INVALID_AGENT_CREDENTIAL", "HTTP_503"]) {
    const connection = new connectionApi.CanvasConnection({ address: "http://localhost", kind: "local" });
    let issued = 0;
    connection.listen = async () => {};
    connection.request = async path => {
      if (path === "/api/agent/browser-session") return {};
      if (path === "/api/agent/connections") { issued++; return { data: { token: "new" } }; }
      if (connection.token === "old") throw Object.assign(new Error(code), { code });
      return { data: { tools: [] } };
    };
    if (code === "HTTP_503") {
      await assert.rejects(connection.connect("old"), /HTTP_503/);
      assert.equal(issued, 0);
    } else {
      await connection.connect("old");
      assert.equal(issued, 1);
      assert.equal(connection.token, "new");
    }
    connection.close();
  }
});

test("NAS 升级移除旧票据路由，仅在旧缓存命中 404 时重新获取持久 Key", async () => {
  const token = `mcp.member.${"a".repeat(43)}`;
  for (const status of [404, 503]) {
    const connection = new connectionApi.CanvasConnection({ address: "http://localhost", kind: "nas", username: "user", password: "mock" });
    const paths = [];
    connection.listen = async () => {};
    connection.request = async path => {
      paths.push(path);
      if (path === "/__gateway/api/login") return { data: { role: "user" } };
      if (path === "/api/agent/browser-session") return {};
      if (path === "/__gateway/api/mcp-install-ticket") throw Object.assign(new Error(`HTTP ${status}`), { status });
      if (path === "/api/agent/connections") return { data: { token } };
      assert.equal(path, "/api/agent/tools");
      assert.equal(connection.token, token);
      assert.equal(connection.ticket, null);
      return { data: { tools: [] } };
    };
    if (status === 404) await connection.connect("legacy");
    else await assert.rejects(connection.connect("legacy"), /503/);
    assert.equal(paths.filter(path => path.endsWith("/connections")).length, status === 404 ? 1 : 0);
    assert.equal(paths.filter(path => path.endsWith("/mcp-install-ticket")).length, 1);
    connection.close();
  }
});

test("只允许原连接的待确认项，重复点击和面板重放不重复批准", async t => {
  const requests = [], connection = connect(), first = card("one");
  const posts = [];
  connection.request = async (...args) => posts.push(args);
  const previous = globalThis.pi;
  globalThis.pi = { ui: { refreshInlineView() {}, async revealView({ location }) { requests.push(JSON.parse(location)); } } };
  t.after(() => { globalThis.pi = previous; });
  const render = action => approvals.render(connection, "session", [{ key: key("one") }], action, async () => ({ confirmations: [first], tasks: [] }));
  const button = (await render()).children[0].children[1].children.find(node => node.text === "批准");
  await Promise.all([render(button.action), render(button.action)]);
  assert.equal(requests.length, 1);
  const { approval } = requests[0];
  const params = approvals.claim(connection, approval);
  assert.deepEqual(params, { projectId: "project", workSessionId: "work", confirmationId: "one", nodeId: "n" });
  assert.equal(approvals.claim(connection, approval), null);
  assert.equal(posts.length, 0);
  const receipt = { approval, channel: connection.channel, flushed: { projectId: "project", workSessionId: "work", confirmationId: "one" } };
  await approvals.finish(connection, receipt);
  await assert.rejects(approvals.finish(connection, receipt), /已失效/);
  assert.deepEqual(posts, [["/api/projects/project/agent/confirmations/one/nodes/n/approve", { method: "POST", body: {} }]]);
  await render(button.action);
  const second = requests[1].approval;
  approvals.claim(connection, second);
  await assert.rejects(approvals.finish(connection, { ...receipt, approval: second, flushed: { ...receipt.flushed, confirmationId: "other" } }), /保存结果/);
  await assert.rejects(approvals.finish(connection, { ...receipt, approval: second }), /已失效/);
  assert.equal(posts.length, 1);
  connection.channel = "new";
  await render(button.action);
  first.items[0].status = "submitting";
  assert.doesNotMatch(JSON.stringify(await render()), /批准|忽略/);
  assert.equal(requests.length, 2);
});

test("同模型送审只在卡头显示一次模型，长节点名保留完整提示", async () => {
  const first = card("one"), nodeLabel = "S03 | 卷内商市·GPT 2.5", modelId = "openai/gpt-image-2-5-sunburst";
  first.items[0].snapshot = { nodeLabel, modelId };
  first.items.push({ id: "ii", nodeId: "nn", status: "pending", snapshot: { nodeLabel: "S04B", modelId } });
  const view = await approvals.render(connect(), "session", [{ key: key("one") }], undefined,
    async () => ({ confirmations: [first], tasks: [] }));
  const [header, ...rows] = view.children[0].children;
  assert.deepEqual(header.children.map(node => node.text), ["画布送审", "2 项", "定位全部", modelId]);
  assert.equal(rows[0].children[0].title, nodeLabel);
  assert.ok(rows.every(row => !row.children.some(node => node.text === modelId)));
});

test("没有嵌入页面时直接忽略，运行项只展示真实进度与定位", async t => {
  const previous = globalThis.pi;
  globalThis.pi = { ui: { refreshInlineView() {} } };
  t.after(() => { globalThis.pi = previous; });
  const connection = connect(), first = card("one"), posts = [];
  connection.context = null;
  connection.request = async (...args) => posts.push(args);
  first.items.push({ id: "ii", nodeId: "nn", status: "submitted", taskId: "task", snapshot: { nodeLabel: "月亮", modelId: "old" } });
  const task = { id: "task", nodeId: "nn", projectId: "project", status: "running", progress: 47, modelId: "actual",
    agentContext: { workSessionId: "work", confirmationId: "one", itemId: "ii" } };
  const render = action => approvals.render(connection, "session", [{ key: key("one") }], action, async () => ({ confirmations: [first], tasks: [task] }));
  const rows = (await render()).children[0].children;
  assert.match(JSON.stringify(rows[0]), /定位全部/);
  assert.deepEqual(rows[2].children.map(node => node.text), ["月亮", "actual", "运行中 47%", "定位"]);
  assert.doesNotMatch(JSON.stringify(rows[2]), /批准|忽略/);
  assert.match(JSON.stringify(rows[3]), /忽略其他/);
  await render(rows[1].children.find(node => node.text === "忽略").action);
  assert.deepEqual(posts, [["/api/projects/project/agent/confirmations/one/nodes/n/decision", { method: "POST", body: { decision: "reject" } }]]);
});

test("恢复不切回合，新回合按服务端顺序截止，静默跳过、挂起运行中、只回报本卡作品", async t => {
  const previous = globalThis.pi;
  globalThis.pi = { ui: { refreshInlineView() {} } };
  t.after(() => { globalThis.pi = previous; });
  const connection = connect(), first = card("one"), second = card("two");
  connection.streams = new Map([[JSON.stringify(["project", "work"]), { controller: new AbortController(), keys: new Set() }]]);
  const boundaries = [], result = { runningConfirmationIds: ["one"], reviews: [] };
  const read = async (name, args) => {
    if (name === "canvas_work_state") return { confirmations: [first, second, card("later")] };
    if (name === "canvas_begin_turn") {
      boundaries.push(args.throughConfirmationId);
      second.items[0].status = "skipped";
    }
    return result;
  };
  const check = (reason, keys) => events.check(connection, { sessionId: "session", keys, reason, canReport: true }, read,
    async (_, { assetIds }) => ({ text: JSON.stringify(assetIds) }));
  const keys = [key("two"), key("one")];
  assert.deepEqual(await check("restore", keys), { completed: [] });
  assert.deepEqual(await check("user-turn", keys), { completed: [key("two")] });
  result.runningConfirmationIds = [];
  result.reviews.push({ workSessionId: "work", confirmationId: "one", items: [{ taskStatus: "succeeded", outputAssetIds: ["original"] }] });
  const done = await check("event", [key("one")]);
  assert.deepEqual(JSON.parse(done.report.text).review, ["original"]);
  assert.deepEqual(boundaries, ["two"]);
});

test("跨项目同时完成时保留下一次唤醒，不混用项目媒体", async t => {
  const connection = connect(), wakes = [], previous = globalThis.pi;
  connection.context = null;
  globalThis.pi = { agent: { notifyTasks: id => wakes.push(id) } };
  t.after(() => { globalThis.pi = previous; });
  const projects = ["a", "b"];
  const keys = projects.map(id => JSON.stringify(["profile", id, "work", id]));
  connection.streams = new Map(projects.map(id => [JSON.stringify([id, "work"]), { controller: new AbortController(), keys: new Set() }]));
  const read = async (name, { projectId }) => name === "canvas_work_state"
    ? { confirmations: [{ ...card(projectId), projectId }] }
    : { runningConfirmationIds: [], reviews: [{ workSessionId: "work", confirmationId: projectId, items: [{ taskStatus: "failed" }] }] };
  const check = keys => events.check(connection, { sessionId: "session", keys, canReport: true, reason: "event" }, read);
  const first = await check(keys);
  assert.deepEqual(first.completed, [keys[0]]);
  assert.equal(JSON.parse(first.report.text).projectId, "a");
  const next = await check(keys.slice(1));
  assert.deepEqual(next.completed, [keys[1]]);
  assert.equal(JSON.parse(next.report.text).projectId, "b");
  assert.deepEqual(wakes, ["session"]);
});

test("已结算的卡片不依赖完整操作历史，预览出错仍回报真实作品", async () => {
  const connection = connect();
  connection.streams = new Map([[JSON.stringify(["project", "work"]), { controller: new AbortController(), keys: new Set() }]]);
  const item = { taskStatus: "succeeded", outputAssetIds: ["asset"] };
  const read = async name => {
    assert.equal(name, "canvas_card_reviews");
    return { runningConfirmationIds: [], reviews: [{ confirmationId: "one", workSessionId: "work", items: [item] }] };
  };
  const result = await events.check(connection, { sessionId: "s", keys: [key("one")], reason: "restore", canReport: true },
    read, async () => { throw new Error("图片暂不可用"); });
  const text = JSON.parse(result.report.text);
  assert.deepEqual(result.completed, [key("one")]);
  assert.deepEqual(text.reviews[0].items, [item]);
  assert.equal(text.review.incomplete, true);
  assert.equal(result.report.images, undefined);
});

test("读取待定卡片期间刚好批准，不将运行中的任务当作已忽略", async () => {
  const connection = connect();
  connection.streams = new Map([[JSON.stringify(["project", "work"]), { controller: new AbortController(), keys: new Set() }]]);
  let approved = false;
  const read = async name => {
    if (name === "canvas_work_state") {
      approved = true;
      return { confirmations: [{ ...card("one"), items: [{ status: "submitted", taskId: "task" }] }] };
    }
    return { runningConfirmationIds: approved ? ["one"] : [], reviews: [] };
  };
  const result = await events.check(connection, { sessionId: "s", keys: [key("one")], reason: "event", canReport: true }, read);
  assert.deepEqual(result, { completed: [] });
  assert.equal(connection.streams.size, 1);
});
