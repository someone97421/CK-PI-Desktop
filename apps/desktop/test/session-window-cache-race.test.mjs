import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { api } = await import("../src/lib/api.ts");

test("a late bounded session read preserves a newer idle edit cache", async t => {
  const old = [{ id: "answer", role: "assistant", content: "before edit" }];
  const edited = [{ ...old[0], content: "after edit" }];
  const state = { activeSessionId: "other", retainedTranscripts: {}, runningSessions: {} };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  runtime.cacheSessionTranscript("session", old, { messageStart: 10, hasMoreBefore: true });
  let finish;
  t.mock.method(api, "getSession", () => new Promise(resolve => { finish = resolve; }));
  const pending = runtime.loadSessionDetail("session", { messageLimit: 100, contentLimit: 65536 });
  runtime.cacheSessionTranscript("session", edited, { messageStart: 0, hasMoreBefore: false });
  const queued = { id: "old-branch", role: "assistant", content: "旧分支" };
  finish({ session: { id: "session", messages: old, messageStart: 10, hasMoreBefore: true }, pendingMessages: [queued] });
  assert.equal((await pending).session.messages[0].content, "before edit");
  assert.equal(runtime.liveSessionTranscripts.has("session"), false);
  assert.equal(runtime.sessionTranscriptCache.get("session"), edited);
  assert.deepEqual(runtime.sessionHistoryCache.get("session"), { messageStart: 0, hasMoreBefore: false });
});

test("an unchanged bounded read still hydrates the transcript and its window", async t => {
  const state = { retainedTranscripts: {}, runningSessions: {} };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  const messages = [{ id: "answer", role: "assistant", content: "saved answer" }];
  t.mock.method(api, "getSession", async () => ({ session: { id: "session", messages, messageStart: 5, hasMoreBefore: true } }));
  await runtime.loadSessionDetail("session", { messageLimit: 100, contentLimit: 65536 });
  assert.deepEqual(runtime.sessionTranscriptCache.get("session"), messages);
  assert.deepEqual(runtime.sessionHistoryCache.get("session"), { messageStart: 5, hasMoreBefore: true, contentLimited: true });
});

test("live session reads still merge a streamed tail rather than discarding it", async t => {
  const saved = { id: "prompt", role: "user", content: "question" };
  const streamed = { id: "live", role: "assistant", content: "partial", status: "streaming" };
  const state = { retainedTranscripts: {}, runningSessions: { session: true } };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  let finish;
  t.mock.method(api, "getSession", () => new Promise(resolve => { finish = resolve; }));
  const reading = runtime.loadSessionDetail("session", { messageLimit: 100 });
  runtime.cacheSessionTranscript("session", [saved, streamed]);
  finish({ session: { id: "session", messages: [saved] } });
  await reading;
  assert.deepEqual(runtime.sessionTranscriptCache.get("session"), [saved, streamed]);
});

test("重连时按 ID 将未落盘回复插回两次提问之间，补写后不重复，历史坐标不变", async t => {
  const state = { retainedTranscripts: {}, runningSessions: {} };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  const row = (id, role, time) => ({ id, role, content: "相同正文", createdAt: new Date(time).toISOString(), status: "complete" });
  const first = row("q1", "user", 1);
  const answer = row("a1", "assistant", 2);
  const next = row("q2", "user", 3);
  const last = row("a2", "assistant", 4);
  let persisted = false;
  t.mock.method(api, "getSession", async (_id, options) => {
    assert.equal(options.includePending, true);
    const messages = persisted ? [first, answer, next, last] : [first, next, { ...last, status: "streaming" }];
    return { session: { id: "s", messages, messageStart: 17, hasMoreBefore: true },
      pendingMessages: [last, answer, row("outside", "assistant", 0), { ...first, content: "旧快照" }] };
  });
  for (const saved of [false, true]) {
    persisted = saved;
    const { session } = await runtime.loadSessionDetail("s", { messageLimit: 100, contentLimit: 65536 });
    assert.deepEqual(session.messages, [first, answer, next, last]);
    assert.equal(runtime.sessionHistoryCache.get("s").messageStart, 17);
  }
});

test("待写消息不能掩盖正式历史的异常空读", async t => {
  const state = { retainedTranscripts: {}, runningSessions: {} };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  t.mock.method(api, "getSession", async () => ({
    session: { id: "s", messages: [], messageCount: 100 },
    pendingMessages: [{ id: "new", role: "assistant", content: "最新回复" }],
  }));
  const detail = await runtime.loadSessionDetail("s", { messageLimit: 100 });
  assert.deepEqual(detail.session.messages, []);
  assert.equal(runtime.sessionTranscriptCache.has("s"), false);
});
