import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunEvents } from "../mcp/events.cjs";
import { createTools } from "../mcp/tools.cjs";
import https from "node:https";
import dns from "node:dns";
import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { callbackUrl, signingKey, publicAddress, post, verify } from "../mcp/webhook.cjs";

const scope = { sessionId: "s1", runId: "turn-1" };
const at = "2026-10-01T00:00:00Z";
const message = (content) => ({ id: "m1", role: "assistant", content, createdAt: at, thinking: "PRIVATE_REASONING" });
const item = (id, turnId, itemType, content) => ({ id, turnId, itemType, content, createdAt: at, status: "completed" });

function fixture(t, overrides = {}) {
  const seen = [];
  const unsubscribed = [];
  const subscriptions = [];
  const active = new Map();
  const writes = [];
  let reads = 0;
  let beforeSubscribe = () => {};
  const baseline = {
    session: { id: "s1", status: "running" }, revision: 9, generatedAt: at, hasMoreHistory: false,
    activeTurn: { id: scope.runId, status: "running" }, queuedTurns: [], items: [], activeItems: [], pendingInputs: [], pendingApprovals: [],
    ...overrides,
  };
  const desktop = {
    subscribe: async ({ sessionId }) => {
      assert.ok(active.size < 16, "宿主拒绝第 17 个并发订阅");
      const subscriptionId = `sub-${sessionId}` + (subscriptions.includes(sessionId) ? `-${subscriptions.length}` : "");
      subscriptions.push(sessionId);
      active.set(subscriptionId, sessionId);
      beforeSubscribe();
      return { subscriptionId, snapshot: baseline };
    },
    getSessionSnapshot: async () => { reads++; return baseline; },
    unsubscribe: async (id) => { unsubscribed.push(id); active.delete(id); },
    invoke: async ({ args }) => { writes.push(args); return { status: "accepted" }; },
  };
  const events = createRunEvents({ desktop, onEvent: (event) => seen.push(event) });
  t.after(events.close);
  function frame(kind, payload, sessionId = scope.sessionId, subscriptionId = [...active].find(([, id]) => id === sessionId)?.[0]) {
    return { kind, at, sessionId, subscriptionId, payload: { sessionId, ...payload } };
  }
  let ts = 0;
  function agent(event, { runId = scope.runId, sessionId = scope.sessionId, ...meta } = {}) {
    return frame("agent.event", { turnId: runId, ts: ++ts, event, ...meta }, sessionId);
  }
  return {
    events, seen, unsubscribed, subscriptions, active, writes, desktop, agent, frame, send: events.onDesktopEvent,
    reads: () => reads, beforeSubscribe: (fn) => { beforeSubscribe = fn; },
  };
}

test("桌面事件递增续读，重复帧与其他订阅不进入当前序列", async (t) => {
  const { events, seen, agent, frame, send } = fixture(t);
  const { cursor } = await events.snapshot(scope);
  const queue = frame("agent.queueChanged", { entries: [{ id: scope.runId, position: 1, content: "PRIVATE_QUEUE" }] });
  send(queue);
  send(structuredClone(queue));
  send(frame("agent.queueChanged", { entries: [] }));
  send(agent({ type: "agent_start" }));
  send(agent({ type: "turn_start" }));
  send(agent({ type: "message_start", message: message("") }));
  send(agent({ type: "message_update", stream: "delta", message: message(""), deltaThinking: "PRIVATE_DELTA" }));
  const hello = agent({ type: "message_update", stream: "delta", message: message(""), deltaText: "你好", deltaThinking: "PRIVATE_DELTA" });
  send(hello);
  send(structuredClone(hello));
  send({ ...agent({ type: "message_update", stream: "delta", message: message(""), deltaText: "错订阅" }), subscriptionId: "other" });
  for (const deltaText of [" apiKey=", "PRIVATE_", "KEY"]) {
    send(agent({ type: "message_update", stream: "delta", message: message(""), deltaText }));
  }
  send(agent({ type: "tool_start", toolCallId: "tool-1", toolName: "Read", args: { password: "PRIVATE_ARGS" } }));
  send(agent({ type: "tool_update", toolCallId: "tool-1", partialResult: "PRIVATE_PARTIAL" }));
  send(agent({ type: "tool_end", toolCallId: "tool-1", result: "PRIVATE_RESULT" }));
  send(agent({ type: "tool_start", toolCallId: "task-1", toolName: "Task", args: { prompt: "PRIVATE_TASK" } }));
  send(agent({ type: "tool_end", toolCallId: "task-1", result: "PRIVATE_REPORT", isError: true }));
  send(agent({ type: "asktool_request", request: { requestId: "ask", sessionId: "s1", questions: [{ question: "继续？", options: [{ label: "继续", description: "PRIVATE_DETAIL" }] }] } }));
  const terminal = frame("agent.turnEnded", { turnId: scope.runId, reason: "completed" });
  send(terminal);
  send(terminal);
  send(agent({ type: "agent_start" }, { runId: "other" }));
  send(agent({ type: "agent_start" }, { sessionId: "s2" }));
  const replay = await events.get({ ...scope, ...cursor });
  assert.equal(replay.gap, false);
  assert.deepEqual(replay.events.map(({ type }) => type), ["queue", "queue", "start", "text", "text", "text", "tool", "tool", "tool", "subtask", "subtask", "input", "completed"]);
  assert.deepEqual(replay.events.map(({ seq }) => seq), Array.from({ length: replay.events.length }, (_, index) => index + 1));
  assert.deepEqual(seen.filter(({ runId }) => runId === scope.runId), replay.events);
  assert.equal(replay.events[3].text, "你好");
  assert.deepEqual(replay.events[11].input.questions[0].options, ["继续"]);
  assert.doesNotMatch(JSON.stringify(replay), /PRIVATE_|错订阅/);
  assert.deepEqual((await events.get({ ...scope, ...replay.cursor })).events, []);
  for (const [reason, type] of [["aborted", "cancelled"], ["error", "failed"]]) {
    send(frame("agent.turnEnded", { turnId: reason, reason }));
    assert.equal(seen.at(-1).type, type);
  }
});

test("快照只输出指定运行，保留注册后先于回执到达的事件", async (t) => {
  const { events, agent, send, subscriptions, unsubscribed, reads, beforeSubscribe } = fixture(t, {
    items: [item("m1", scope.runId, "message", message("旧消息")), item("t", scope.runId, "tool", { toolName: "Read", result: "PRIVATE_RESULT" }), item("m-other", "other", "message", message("PRIVATE_OTHER"))],
    activeItems: [item("m1", scope.runId, "message", message("进行中 Authorization: Bearer PRIVATE_TOKEN"))],
    pendingInputs: [{ id: "ask", turnId: scope.runId, questions: [{ id: "q", question: "继续？", options: ["继续"], privateNote: "PRIVATE_NOTE" }] }],
  });
  beforeSubscribe(() => send(agent({ type: "agent_start" })));
  const [first, second] = await Promise.all([events.snapshot(scope), events.snapshot(scope)]);
  assert.deepEqual(first, second);
  assert.deepEqual(subscriptions, [scope.sessionId]);
  assert.equal(reads(), 0);
  assert.deepEqual(first.snapshot.items.map(({ id }) => id), ["m1", "t"]);
  assert.match(first.snapshot.items[0].content.content, /进行中 Authorization: \[已隐藏\]/);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_/);
  assert.deepEqual((await events.get({ ...scope, ...first.cursor })).events.map(({ type }) => type), ["start"]);
  await events.close();
  assert.deepEqual(unsubscribed, ["sub-s1"]);
});

test("缓存耗尽、提前游标和服务重启都返回可续读的快照", async (t) => {
  const first = fixture(t);
  const { cursor } = await first.events.snapshot(scope);
  for (let index = 0; index < 260; index++) first.send(first.agent({ type: "tool_update", toolCallId: "tool-1" }));
  const gap = await first.events.get({ ...scope, ...cursor });
  assert.equal(gap.gap, true);
  assert.equal(gap.reason, "events_expired");
  assert.equal(gap.cursor.afterSeq, 260);
  assert.equal(gap.snapshot.activeTurn.id, scope.runId);
  assert.equal(first.reads(), 1);
  assert.equal((await first.events.get({ ...scope, ...gap.cursor, afterSeq: 261 })).reason, "cursor_ahead");
  const second = fixture(t);
  const restarted = await second.events.get({ ...scope, ...gap.cursor });
  assert.equal(restarted.reason, "epoch_changed");
  assert.notEqual(restarted.cursor.epoch, gap.cursor.epoch);
  assert.equal(second.subscriptions.length, 0);
  const resumed = await second.events.snapshot(scope);
  assert.deepEqual((await second.events.get({ ...scope, ...resumed.cursor })).events, []);
});

test("缺少前缀的碎片被隐藏，完整消息恢复公开文字", async (t) => {
  const { events, agent, send } = fixture(t);
  const { cursor } = await events.snapshot(scope);
  send(agent({ type: "message_update", stream: "delta", message: message(""), deltaText: "PRIVATE_FRAGMENT" }));
  send(agent({ type: "message_end", message: message("token=PRIVATE_FRAGMENT 安全正文") }));
  const { events: frames } = await events.get({ ...scope, ...cursor });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].reset, true);
  assert.equal(frames[0].text, "token=[已隐藏] 安全正文");
});

test("保留 16 个显式订阅时，第 17 个会话仍能发送，释放和重订阅会标记缺口", async (t) => {
  const f = fixture(t);
  const { cursor } = await f.events.snapshot(scope);
  f.send(f.agent({ type: "agent_start" }));
  f.events.retain(scope.sessionId);
  for (let i = 2; i <= 16; i++) f.events.retain(`s${i}`);
  const tools = createTools({ desktop: f.desktop, events: f.events });
  const auth = { actorId: "actor", permissions: { messages: true } };
  const sendTo = (i) => tools.call("send_prompt", { sessionId: `s${i}`, prompt: "发送", idempotencyKey: `key-${i}` }, auth);
  await Promise.all(Array.from({ length: 16 }, (_, i) => sendTo(i + 2)));
  assert.equal(f.writes.length, 16);
  assert.equal(f.active.size, 16);
  assert.deepEqual(f.unsubscribed, ["sub-s1"]);
  assert.ok(f.writes.some(([, args]) => args.sessionId === "s17"));
  const notice = f.seen.at(-1);
  assert.equal(notice.type, "gap");
  assert.equal(notice.reason, "subscription_evicted");
  assert.equal(notice.epoch, cursor.epoch);

  const gap = await f.events.get({ ...scope, ...cursor });
  assert.equal(gap.gap, true);
  assert.equal(gap.reason, "subscription_evicted");
  assert.equal(gap.snapshot.activeTurn.id, scope.runId);
  assert.equal(f.subscriptions.length, 17);
  const reopened = await f.events.snapshot(scope);
  assert.notEqual(reopened.cursor.epoch, gap.cursor.epoch);
  assert.equal(f.active.size, 16);
  f.send(f.frame("agent.event", { turnId: scope.runId, ts: 10, event: { type: "turn_start" } }, scope.sessionId, "sub-s1"));
  f.send(f.agent({ type: "agent_start" }));
  const result = await f.events.get({ ...scope, ...reopened.cursor });
  assert.equal(result.gap, false);
  assert.deepEqual(result.events.map(({ type, seq }) => [type, seq]), [["start", 1]]);
});

test("读查询不占用宿主订阅，释放一方的保留不会影响另一方", async (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 20; i++) await f.events.get({ ...scope, sessionId: `s${i}` });
  assert.equal(f.active.size, 0);
  const releaseOne = f.events.retain(scope.sessionId);
  const releaseOther = f.events.retain(scope.sessionId);
  await f.events.snapshot(scope);
  releaseOne();
  releaseOne();
  for (let i = 2; i <= 17; i++) await f.events.ensure(`s${i}`);
  assert.deepEqual(f.unsubscribed, ["sub-s2"]);
  releaseOther();
  await f.events.ensure("s18");
  assert.deepEqual(f.unsubscribed, ["sub-s2", "sub-s1"]);
});

test("队列事件归入实际运行，并且分段凭据不会进入公开文本", async (t) => {
  const fx = fixture(t);
  await fx.events.ensure(scope.sessionId);
  fx.send(fx.frame("agent.queueChanged", { entries: [{ id: "queued-1", position: 1 }] }));
  fx.send(fx.agent({ type: "agent_start" }, { queueItemId: "queue:queued-1" }));
  const run = fx.seen.filter((event) => event.runId === scope.runId);
  assert.deepEqual(run.map(({ seq, type, queueItemId }) => ({ seq, type, queueItemId })), [
    { seq: 1, type: "queue", queueItemId: "queue:queued-1" },
    { seq: 2, type: "start", queueItemId: "queue:queued-1" },
  ]);
  fx.send(fx.agent({ type: "message_start", message: message("文本 pi_key_first") }));
  fx.send(fx.agent({ type: "message_update", stream: "delta", deltaText: "second", message: message("") }));
  assert.ok(!JSON.stringify(fx.seen).includes("first"));
  assert.ok(!JSON.stringify(fx.seen).includes("second"));
});

test("签名覆盖实际投递字节，轮换期双签，重定向只返回状态", async t => {
  const keys = [randomBytes(32), randomBytes(24)];
  const sub = { id: "sub_test", url: "https://receiver.example/callback", secret: `whsec_${keys[0].toString('base64')}`, previousSecret: `whsec_${keys[1].toString('base64')}`, previousUntil: Date.now() + 10000 };
  const event = { eventId: "evt_test", data: { sessionId: "会话" } };
  let lookup;
  const transport = t.mock.method(https, "request", (url, options, responded) => {
    lookup = options.lookup;
    assert.equal(url.hostname, "receiver.example");
    assert.equal(options.agent, false);
    const req = new EventEmitter();
    req.end = body => {
      const headers = options.headers;
      assert.deepEqual(body, Buffer.from(JSON.stringify(event)));
      assert.equal(headers["webhook-id"], event.eventId);
      assert.equal(headers["X-MCP-Subscription-Id"], sub.id);
      assert.equal(headers["webhook-signature"], keys.map(key => 'v1,' + createHmac('sha256', key).update(`${event.eventId}.${headers['webhook-timestamp']}.`).update(body).digest('base64')).join(' '));
      responded({ statusCode: 302, headers: { location: "https://other.example/" }, destroy() {} });
    };
    return req;
  });
  assert.deepEqual(await post(sub, event, event.eventId, new AbortController().signal), { status: 302 });
  assert.equal(transport.mock.callCount(), 1);
  t.mock.method(dns, "lookup", (_host, _options, done) => done(null, [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]));
  await assert.rejects(new Promise((resolve, reject) => lookup("receiver.example", { all: true }, (err, value) => err ? reject(err) : resolve(value))), { data: { reason: "invalid_address" } });
});

test("挑战只接受成功状态和原挑战回显，回调仅允许公网 HTTPS", async () => {
  for (const ip of ["127.0.0.1", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fc00::1", "2001:db8::1"]) assert.equal(publicAddress(ip), false);
  for (const url of ["http://receiver.example", "https://name:secret@receiver.example", "https://receiver.example/#fragment"]) assert.throws(() => callbackUrl(url));
  assert.throws(() => signingKey('whsec_' + Buffer.alloc(23).toString('base64')));
  const signal = new AbortController().signal;
  const requests = [];
  await verify({}, signal, async (_, body, id) => { requests.push([id, body.challenge]); return { status: 200, challenge: body.challenge }; });
  for (const status of [200, 302]) await assert.rejects(verify({}, signal, async (_, body, id) => {
    assert.notEqual(id, requests[0][0]);
    assert.notEqual(body.challenge, requests[0][1]);
    return { status, challenge: status === 200 ? requests[0][1] : body.challenge };
  }), { code: -32015, data: { reason: 'challenge_failed' } });
});
