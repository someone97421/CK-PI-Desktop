import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSubagentContinuationCoordinator } = await import("../electron/main/runtime/subagent-continuations.ts");
const { assertReportCurrent, persistTaskReport, recordPromptReceipt } = await import("../electron/main/runtime/subagent-handoff.ts");
const summary = { sessionId: "s", delegationId: "d", parentToolCallId: "call", taskTurnId: "t", agentName: "fixer", startedAt: 1, turns: 1, toolCalls: 2, status: "running" };
const delivery = { delegationId: "d", agentName: "fixer", turns: 2, toolCalls: 3, durationMs: 10, status: "completed", report: "done", reportKind: "final" };
const started = { sessionId: "s", phase: "started", summary };
const settled = { sessionId: "s", phase: "settled", summary: { ...summary, status: "completed" }, delivery };
function fixture(t, { admit, start, taskStatus = "running", onRead, competingResult, afterAccept, beforeAck, onAcknowledged, onSessionSettledWithoutStart, status, loseAppendAck, failSecondAppend } = {}) {
  const messages = [], starts = [], notices = [], acks = [];
  let pending = [];
  let appendCalls = 0;
  const makeSidecar = () => ({ async call(method, params) {
    if (method === "agent.getStatus" && status) return { status: status() };
    if (method === "agent.listSubagents") return { subagents: [], pendingDeliveryCount: pending.length };
    if (method === "agent.listPendingSubagentDeliveries") return { sessions: pending.length
      ? [{ sessionId: "s", ids: pending.map(item => item.deliveryId ?? item.delegationId) }] : [] };
    if (method === "agent.claimSubagentDeliveries") return { deliveries: pending.splice(0) };
    if (method === "agent.ackSubagentDeliveries") { await beforeAck?.(); acks.push(...params.ids); return { acknowledged: params.ids }; }
    if (method === "agent.requeueSubagentDeliveries") { pending.push(...params.deliveries); return { ok: true }; }
    assert.fail(method);
  } });
  let task = { id: "call", turnId: "t", toolName: "Task", toolCallId: "call", role: "tool", toolResult: { details: { delegationId: "d", status: taskStatus } } };
  const host = { async call(method, params) {
    if (method === "session.appendMessage") {
      appendCalls += 1;
      if (failSecondAppend && appendCalls === 2) throw new Error("transient host unavailable");
      if (params.retryFromTurnId || params.retryFromTurnIds) {
        const candidates = [...new Set([...(params.retryFromTurnIds ?? []), ...(params.retryFromTurnId ? [params.retryFromTurnId] : [])])];
        const prior = messages.find(row => row.id === params.message.id && candidates.includes(row.turnId));
        if (!prior) {
          if (messages.some(row => row.id === params.message.id)) {
            throw Object.assign(new Error("Invalid TaskReport retry"), { errorCode: "INVALID_PARAMS" });
          }
          messages.push(params.message);
          return { ok: true, rebound: true };
        }
        prior.turnId = params.turnId;
        return { ok: true, rebound: true };
      }
      messages.push(params.message);
      if (loseAppendAck && messages.length === 1) throw new Error("lost append acknowledgement");
      if (params.message.toolName === "Task") task = competingResult
        ? { ...task, toolResult: { details: { delegationId: "d", ...competingResult } } } : params.message;
      return { ok: true };
    }
    assert.equal(method, "session.get");
    await onRead?.();
    return { session: { messages: [task] } };
  } };
  let sidecar = makeSidecar();
  const coordinator = createSubagentContinuationCoordinator({ getSidecar: () => sidecar, getHost: () => host,
    log() {}, isQuitting: () => false, debounceMs: 0, onChanged: (_, rows) => notices.push(rows),
    onAcknowledged, onSessionSettledWithoutStart,
    start: async (sid, origin) => {
      starts.push(origin);
      const turn = `turn-${starts.length}`;
      admit?.();
      await persistTaskReport(origin, sid, turn, host, sidecar, () => true, () => {});
      if (start) await start(origin, turn);
      recordPromptReceipt(origin, turn, { accepted: true, turnId: turn });
      afterAccept?.();
    },
  });
  t.after(() => coordinator.dispose());
  coordinator.lifecycle(sidecar, started);
  return { coordinator, messages, starts, notices, acks,
    inspect(id, notify = true) {
      pending = pending.filter(item => (item.deliveryId ?? item.delegationId) !== id);
      if (notify) coordinator.lifecycle(sidecar, { sessionId: "s", phase: "inspected", ids: [id] });
    },
    sidecar: () => sidecar, list: async () => (await coordinator.list("s", sidecar)).subagents,
    enqueue: (item = delivery) => { pending.push(item); coordinator.wake(); },
    exit: async (confirmed = true) => {
      const old = sidecar;
      sidecar = makeSidecar();
      await coordinator.exited(old, confirmed);
      coordinator.wake();
      return old;
    },
  };
}

test("忙碌重排后主模型读完报告，立即释放等待，运行时重启不补发", async t => {
  const drained = [];
  const f = fixture(t, { admit() { throw { errorCode: "AGENT_BUSY" }; }, onAcknowledged: id => drained.push(id) });
  f.coordinator.lifecycle(f.sidecar(), settled);
  f.enqueue();
  await t.waitFor(() => assert.equal(f.starts.length, 1));
  assert.equal((await f.coordinator.list("s", f.sidecar())).pendingDeliveryCount, 1);
  assert.equal(f.coordinator.pending("s"), true);
  f.coordinator.lifecycle({}, { sessionId: "s", phase: "inspected", ids: ["d"] });
  assert.equal(f.coordinator.pending("s"), true);
  f.inspect("d");
  assert.equal(f.coordinator.pending("s"), false);
  assert.equal(f.coordinator.hasOutstandingWork(), false);
  assert.deepEqual(drained, ["s"]);
  await f.exit();
  assert.equal(f.coordinator.hasOutstandingWork(), false);
  assert.equal(f.messages.length, 0);
  assert.deepEqual(f.acks, []);
});

test("同批已读一份只续跑未读项，不吞掉同一委派的新执行", async t => {
  let busy = true;
  const f = fixture(t, { admit() { if (busy) throw { errorCode: "AGENT_BUSY" }; } });
  f.enqueue();
  f.enqueue({ ...delivery, deliveryId: "d:2" });
  await t.waitFor(() => assert.equal(f.starts.length, 1));
  f.inspect("d");
  busy = false;
  assert.equal(f.coordinator.pending("s"), true);
  await t.waitFor(() => assert.deepEqual(f.acks, ["d:2"]), { timeout: 2500 });
  assert.deepEqual(f.starts.map(origin => origin.ids), [["d", "d:2"], ["d:2"]]);
  assert.deepEqual(f.messages.map(message => message.id), ["subagent-completion-d:2"]);
  assert.equal(f.coordinator.hasOutstandingWork(), false);
});

test("领取响应返回前收到已读确认，不再从旧响应发起续跑", async t => {
  const f = fixture(t);
  const call = f.sidecar().call;
  f.sidecar().call = async (method, params) => {
    const result = await call(method, params);
    if (method === "agent.claimSubagentDeliveries") f.inspect("d");
    return result;
  };
  f.enqueue();
  f.enqueue({ ...delivery, delegationId: "other" });
  await t.waitFor(() => assert.deepEqual(f.acks, ["other"]));
  assert.deepEqual(f.starts.map(origin => origin.ids), [["other"]]);
  assert.equal(f.coordinator.hasOutstandingWork(), false);
});

test("准备投递时收到部分已读确认，撤销旧准入后立即归还其余租约", async t => {
  const f = fixture(t, { admit() {
    if (f.starts.length === 1) f.inspect("d");
  } });
  f.enqueue();
  f.enqueue({ ...delivery, delegationId: "other" });
  await t.waitFor(() => assert.deepEqual(f.acks, ["other"]));
  assert.deepEqual(f.starts.map(origin => origin.ids), [["d", "other"], ["other"]]);
  assert.deepEqual(f.messages.map(message => message.id), ["subagent-completion-other"]);
  assert.equal(f.coordinator.hasOutstandingWork(), false);
});

test("重试快照与领取之间发生部分已读，未读报告立即重新入队", async t => {
  const f = fixture(t, { admit() {
    if (f.starts.length === 1) throw { errorCode: "AGENT_BUSY" };
  } });
  const call = f.sidecar().call;
  let claims = 0;
  f.sidecar().call = async (method, params) => {
    if (method === "agent.claimSubagentDeliveries" && ++claims === 2) f.inspect("d");
    return call(method, params);
  };
  f.enqueue();
  f.enqueue({ ...delivery, delegationId: "other" });
  await t.waitFor(() => assert.deepEqual(f.acks, ["other"]), { timeout: 2500 });
  assert.equal(claims, 3);
  assert.equal(f.coordinator.hasOutstandingWork(), false);
});

test("漏掉已读通知时按完整快照收尾，租约尚在时不清理也不重发", async t => {
  const f = fixture(t, { admit() { throw { errorCode: "AGENT_BUSY" }; } });
  f.coordinator.lifecycle(f.sidecar(), settled);
  f.enqueue();
  await t.waitFor(() => assert.equal(f.starts.length, 1));
  f.inspect("d", false);
  let leased = true, reads = 0;
  const call = f.sidecar().call;
  f.sidecar().call = async (method, params) => {
    const result = await call(method, params);
    if (method === "agent.listPendingSubagentDeliveries") {
      reads++;
      result.inFlight = leased ? [{ sessionId: "s", ids: ["d"] }] : [];
    }
    return result;
  };
  f.coordinator.wake();
  await t.waitFor(() => assert.ok(reads));
  assert.equal(f.coordinator.pending("s"), true);
  leased = false;
  f.coordinator.wake();
  await t.waitFor(() => assert.equal(f.coordinator.hasOutstandingWork(), false));
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.acks, []);
});

test("部分已读后重试已经落盘的报告仍重绑原消息，不创建新副本", async t => {
  const f = fixture(t, { start(_, turn) { if (turn === "turn-1") throw { code: -32000, data: { promptAccepted: false } }; } });
  f.enqueue();
  f.enqueue({ ...delivery, delegationId: "other" });
  await t.waitFor(() => assert.equal(f.messages.length, 1));
  const original = f.messages[0].id;
  f.inspect("d");
  await t.waitFor(() => assert.deepEqual(f.acks, ["other"]), { timeout: 2500 });
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].id, original);
  assert.equal(f.messages[0].turnId, "turn-2");
});

test("同一委派再次执行时，报告和确认使用独立回执 ID", async t => {
  const f = fixture(t);
  f.enqueue();
  await t.waitFor(() => assert.deepEqual(f.acks, ["d"]));
  f.enqueue({ ...delivery, deliveryId: "d:2" });
  await t.waitFor(() => assert.deepEqual(f.acks, ["d", "d:2"]));
  assert.deepEqual(f.messages.map(row => row.id), ["subagent-completion-d", "subagent-completion-d:2"]);
  assert.deepEqual(f.messages.map(row => row.toolArgs.delegationIds), [["d"], ["d"]]);
});

test("未收到续跑开始事件时，异常提示仍归属对应执行且不覆盖更新的执行", async () => {
  const { createSubagentRecovery } = await import("../electron/main/runtime/subagent-recovery.ts");
  let execution = 2;
  const sidecar = { call: async () => ({ subagents: [{ ...summary, execution, executionId: `d:${execution}` }] }) };
  const recovery = createSubagentRecovery({ getSidecar: () => sidecar, getHost: () => null, log() {} });
  recovery.show({ sessionId: "s", deliveries: [{ ...delivery, deliveryId: "d:2" }] }, "delivery_unconfirmed");
  const [notice] = (await recovery.list("s", sidecar)).subagents;
  assert.equal(notice.executionId, "d:2");
  assert.equal(notice.issue, "delivery_unconfirmed");
  execution = 3;
  const [current] = (await recovery.list("s", sidecar)).subagents;
  assert.equal(current.execution, 3);
  assert.equal(current.issue, undefined);
});

test("an explicit pre-admission RPC failure retries the saved report, not the worker", async t => {
  const { rpcErrorFromWire } = await import("@pi-desktop/shared");
  const f = fixture(t, { start: (_, turn) => {
    if (turn === "turn-1") throw rpcErrorFromWire({ code: -32000, message: "history revision changed",
      data: { errorCode: "INTERNAL", promptAccepted: false } });
  } });
  f.enqueue();
  await t.waitFor(() => assert.deepEqual(f.acks, ["d"]), { timeout: 4000 });
  assert.equal(f.starts.length, 2);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].toolName, "TaskReport");
  assert.equal(f.messages[0].turnId, "turn-2");
});

test("a lost append acknowledgement rebinds the saved report to the admitted retry", async context => {
  const state = fixture(context, { loseAppendAck: true });
  state.enqueue();
  await context.waitFor(() => assert.deepEqual(state.acks, ["d"]), { timeout: 4000 });
  assert.deepEqual(state.messages.map(row => row.turnId), ["turn-2"]);
});

test("a lost append acknowledgement followed by a failed retry still rebinds the original saved report", async context => {
  const state = fixture(context, { loseAppendAck: true, failSecondAppend: true });
  state.enqueue();
  await context.waitFor(() => assert.deepEqual(state.acks, ["d"]), { timeout: 6000 });
  assert.equal(state.starts.length, 3);
  assert.deepEqual(state.messages.map(row => row.turnId), ["turn-3"]);
  assert.equal((await state.list()).some(row => row.issue === "delivery_rejected"), false);
});

test("a sidecar exit holds the source session while its saved Task is being verified", async context => {
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  const state = fixture(context, { onRead() { reading.resolve(); return resume.promise; } });
  const exit = state.exit();
  await reading.promise;
  assert.equal(state.coordinator.pending("s"), true);
  assert.equal(state.coordinator.pending("other"), false);
  resume.resolve();
  await exit;
  await context.waitFor(() => assert.equal(state.starts.length, 1));
  assert.equal(state.coordinator.pending("s"), false);
});

test("a missing model rejects a report visibly and releases the waiting queue", async context => {
  const drained = [];
  const state = fixture(context, { admit() { throw Object.assign(new Error("model removed"), { errorCode: "MODEL_NOT_CONFIGURED" }); },
    onSessionSettledWithoutStart: sessionId => drained.push(sessionId) });
  state.enqueue();
  await context.waitFor(() => assert.equal(state.notices.length, 1));
  assert.equal((await state.list())[0].issue, "delivery_rejected");
  assert.deepEqual(drained, ["s"]);
  assert.equal(state.coordinator.pending("s"), false);
  assert.deepEqual(state.acks, ["d"]);
});

test("an ACK that outlives the accepted turn reconciles the scheduled run exactly once", async t => {
  const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
  const finished = [];
  const activeTurns = new Map([["s", "turn-1"]]);
  const runs = new Map([["s", new Map([["initial", "scheduled"]])]]);
  const held = Promise.withResolvers();
  let pending = true;
  const plans = createPlanRuntime({ coordination: { activeTurns }, scheduledRunsBySession: runs,
    runtimeState: { host: { async call(method, args) { finished.push([method, args]); } } },
    hasPendingBackgroundWork: async () => pending });
  const f = fixture(t, { beforeAck: async () => { await held.promise; pending = false; },
    onAcknowledged: id => plans.reconcileScheduledRun(id) });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.starts.length, 1));
  activeTurns.clear();
  await plans.reconcileScheduledRun("s");
  assert.deepEqual(finished, []);
  held.resolve();
  await t.waitFor(() => assert.equal(finished.length, 1));
  await plans.reconcileScheduledRun("s");
  assert.deepEqual(finished, [["scheduled.finishRun", { runId: "scheduled", status: "completed" }]]);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.acks, ["d"]);
});

test("an early ACK drains only the completed run after its continuation ends", async t => {
  const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
  const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
  const { claimScheduledRun, bindScheduledRun } = await import("../electron/main/runtime/scheduled-runner.ts");
  const activeTurns = new Map([["s", "turn-1"]]);
  const runs = new Map([["s", new Map([["initial", "scheduled"]])]]);
  claimScheduledRun(runs, "s", "waiting");
  const finished = [];
  const plans = createPlanRuntime({
    coordination: createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null }),
    scheduledRunsBySession: runs, activeToolCalls: new Map(), planSubmissionTurnIds: new Set(),
    runtimeState: { host: { async call(method, args) {
      if (method === "scheduled.finishRun") finished.push(args.runId);
      return { ok: true };
    } } },
    isQuitting: () => false, announceTurnEnded() {}, hasPendingBackgroundWork: async () => false,
  });
  const f = fixture(t, { onAcknowledged: id => plans.reconcileScheduledRun(id) });
  f.enqueue();
  await t.waitFor(() => assert.deepEqual(f.acks, ["d"]));
  assert.deepEqual(finished, []);
  await plans.finishTurn("s", "completed", undefined, { turnId: "turn-1" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(finished, ["scheduled"]);
  bindScheduledRun(runs, "s", "waiting", "turn-2");
  assert.equal(runs.get("s")?.get("turn-2"), "waiting");
});

test("a new active turn during the drain check postpones scheduled settlement", async () => {
  const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
  const activeTurns = new Map();
  const finished = [];
  const check = Promise.withResolvers();
  const plans = createPlanRuntime({ coordination: { activeTurns },
    scheduledRunsBySession: new Map([["s", new Map([["initial", "scheduled"]])]]),
    runtimeState: { host: { async call(method) { finished.push(method); } } },
    hasPendingBackgroundWork: () => check.promise });
  const draining = plans.reconcileScheduledRun("s");
  activeTurns.set("s", "new-turn");
  check.resolve(false);
  await draining;
  assert.deepEqual(finished, []);
  activeTurns.clear();
  await plans.reconcileScheduledRun("s");
  assert.deepEqual(finished, ["scheduled.finishRun"]);
});

test("an uncertain background check or replaced Host cannot consume a scheduled run", async () => {
  const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
  const finished = [], warnings = [];
  const runtimeState = { host: { async call() { finished.push("old"); } } };
  const runs = new Map([["s", new Map([["initial", "scheduled"]])]]);
  const check = Promise.withResolvers();
  let unavailable = true;
  const plans = createPlanRuntime({ coordination: { activeTurns: new Map() },
    runtimeState, scheduledRunsBySession: runs,
    logger: { app: (...args) => warnings.push(args) },
    async hasPendingBackgroundWork() {
      if (unavailable) throw new Error("sidecar unavailable");
      return check.promise;
    } });
  await plans.reconcileScheduledRun("s");
  assert.equal(warnings.length, 1);
  unavailable = false;
  const draining = plans.reconcileScheduledRun("s");
  runtimeState.host = { async call(_method, args) { finished.push(args.runId); } };
  check.resolve(false);
  await draining;
  assert.deepEqual(finished, []);
  await plans.reconcileScheduledRun("s");
  assert.deepEqual(finished, ["scheduled"]);
});

test("only a confirmed worker exit with trusted start can settle an interrupted Task", async t => {
  const f = fixture(t);
  await f.exit();
  await t.waitFor(() => assert.equal(f.messages.length, 2));
  assert.equal(f.starts[0].deliveries[0].error.code, "SUBAGENT_RUNTIME_INTERRUPTED");
  assert.equal(f.messages[0].toolResult.details.status, "failed");
  assert.equal(f.messages[1].toolName, "TaskReport");
  assert.equal(f.acks.length, 0);
});

test("transport loss is not failure; a refresh sees unconfirmed outcome", async t => {
  const f = fixture(t);
  await f.exit(false);
  assert.equal((await f.list())[0].issue, "outcome_unconfirmed");
  assert.equal(f.notices.at(-1)[0].issue, "outcome_unconfirmed");
  assert.equal(f.starts.length, 0);
});

test("the saved terminal result wins over a process exit before claim", async t => {
  const f = fixture(t, { taskStatus: "completed" });
  f.coordinator.lifecycle(f.sidecar(), settled);
  const old = await f.exit();
  f.coordinator.lifecycle(old, started);
  await t.waitFor(() => assert.equal(f.messages.length, 1));
  assert.deepEqual(f.starts[0].deliveries, [delivery]);
  assert.equal(f.messages.length, 1);
});

test("a terminal snapshot without body cannot be invented as an interruption", async t => {
  const f = fixture(t, { taskStatus: "completed" });
  await f.exit();
  assert.equal((await f.list())[0].issue, "report_missing");
  assert.equal(f.starts.length, 0);
});

test("stop all while recovering invalidates the pending lookup and late settlement", async t => {
  const gate = Promise.withResolvers(), read = Promise.withResolvers();
  const f = fixture(t, { onRead: () => { read.resolve(); return gate.promise; } });
  const exit = f.exit();
  await read.promise;
  f.coordinator.cancel("s");
  gate.resolve();
  await exit;
  assert.deepEqual(await f.list(), []);
  assert.deepEqual(f.messages, []);
});

test("receipt polling does not exhaust retries after a late negative receipt", async t => {
  let polls = 0;
  const f = fixture(t, {
    status: () => { polls++; return { isRunning: true }; },
    start: (origin, turn) => {
      if (turn === "turn-1") throw new Error("lost response");
      if (turn === "turn-2") recordPromptReceipt(origin, turn, { accepted: false, turnId: turn });
    },
  });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.notices.at(-1)?.[0]?.issue, "delivery_unconfirmed"));
  for (let n = 1; n <= 5; n++) {
    f.coordinator.wake();
    await t.waitFor(() => assert.ok(polls >= n));
  }
  assert.equal(f.starts.length, 1);
  assert.throws(() => recordPromptReceipt(f.starts[0], "turn-1", { accepted: false, turnId: "turn-1" }), /No matching/);
  f.enqueue();
  await t.waitFor(() => assert.deepEqual(f.acks, ["d"]), { timeout: 4000 });
  assert.equal(f.starts.length, 3);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].turnId, "turn-3");
});

test("unknown acceptance waits for evidence from the original turn, not a fresh start", async t => {
  const f = fixture(t, { start: () => { throw new Error("lost response"); } });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.notices.at(-1)?.[0]?.issue, "delivery_unconfirmed"));
  f.inspect("d");
  assert.equal(f.coordinator.pending("s"), true);
  assert.equal((await f.list())[0].issue, "delivery_unconfirmed");
  const event = { sessionId: "s", turnId: "turn-1", event: { type: "turn_start" } };
  f.coordinator.observe({}, event);
  f.coordinator.observe(f.sidecar(), { ...event, turnId: "unknown" });
  assert.equal(f.acks.length, 0);
  f.coordinator.observe(f.sidecar(), event);
  await t.waitFor(() => assert.equal(f.acks.length, 1));
  assert.equal(f.starts.length, 1);
  assert.equal((await f.list()).some(row => row.issue), false);
});

test("confirmed idle after a lost prompt response releases FIFO without replay or success", async context => {
  const released = [];
  let running = true;
  const state = fixture(context, {
    start: () => { throw new Error("lost response"); },
    status: () => ({ isRunning: running }),
    onSessionSettledWithoutStart: sessionId => released.push(sessionId),
  });
  state.enqueue();
  await context.waitFor(() => assert.equal(state.notices.at(-1)?.[0]?.issue, "delivery_unconfirmed"));
  assert.equal(state.coordinator.pending("s"), true);
  running = false;
  state.coordinator.wake();
  await context.waitFor(() => assert.deepEqual(released, ["s"]));
  assert.equal(state.coordinator.pending("s"), false);
  assert.deepEqual(state.acks, ["d"]);
  assert.equal(state.starts.length, 1);
  assert.equal((await state.list())[0].issue, "delivery_unconfirmed");
  await state.exit();
  assert.equal(state.coordinator.pending("s"), false);
  assert.equal(state.starts.length, 1);
});

test("exit after ambiguous dispatch retains the report without replay on a replacement", async t => {
  const f = fixture(t, { start: () => { throw new Error("lost response"); } });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.notices.at(-1)?.[0]?.issue, "delivery_unconfirmed"));
  const old = await f.exit();
  assert.throws(() => assertReportCurrent(f.starts[0], old, "s"), { errorCode: "SUBAGENT_DELIVERY_REVOKED" });
  f.coordinator.observe(f.sidecar(), { sessionId: "s", turnId: "turn-1", event: { type: "turn_start" } });
  const [row] = await f.list();
  assert.equal(row.issue, "delivery_unconfirmed");
  assert.equal(row.report, delivery.report);
  assert.equal(f.coordinator.pending("s"), false);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.acks, []);
  f.coordinator.cancel("s");
  assert.deepEqual(await f.list(), []);
});

test("permanent refusal preserves a viewable report without changing execution status", async t => {
  const f = fixture(t, { start: () => { throw { errorCode: "PERMISSION_DENIED" }; } });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.acks.length, 1));
  const [row] = await f.list();
  assert.equal(row.status, "completed");
  assert.equal(row.report, "done");
  assert.equal(row.issue, "delivery_rejected");
  assert.equal(row.deliveryErrorCode, "PERMISSION_DENIED");
});

test("Agent Host permission refusal before persistence retains the report without retrying", async t => {
  const { RacpError } = await import("@pi-desktop/agent-host");
  const f = fixture(t, { admit() { throw new RacpError("FORBIDDEN", "private rejection detail"); } });
  f.enqueue();
  await t.waitFor(() => assert.ok(f.notices.at(-1)?.[0]?.issue));
  const [row] = await f.list();
  assert.equal(row.issue, "delivery_rejected");
  assert.equal(row.deliveryErrorCode, "FORBIDDEN");
  assert.equal(row.errorCode, undefined);
  assert.equal(row.error, undefined);
  assert.equal(row.status, "completed");
  assert.equal(row.report, "done");
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.acks, ["d"]);
  assert.equal(f.starts.length, 1);
});

test("a racing persisted terminal snapshot cannot be overwritten by a synthetic failure", async t => {
  const f = fixture(t, { competingResult: { status: "completed", report: "already finished", reportKind: "final" } });
  await f.exit();
  const [row] = await f.list();
  assert.equal(row.status, "completed");
  assert.equal(row.report, "already finished");
  assert.equal(row.issue, "delivery_unconfirmed");
  assert.equal(f.starts.length, 0);
});

test("a cached settlement repairs its running Task before delivery on a replacement sidecar", async t => {
  const f = fixture(t);
  f.coordinator.lifecycle(f.sidecar(), settled);
  await f.exit();
  await t.waitFor(() => assert.equal(f.starts.length, 1));
  assert.deepEqual(f.messages.map(m => m.toolName), ["Task", "TaskReport"]);
  assert.equal(f.messages[0].toolResult.details.report, delivery.report);
  assert.equal(f.messages[0].toolResult.details.status, "completed");
});

test("an explicit negative receipt retries the same saved message, not the worker", async t => {
  const f = fixture(t, { start: (origin, turn) => {
    if (turn === "turn-1") recordPromptReceipt(origin, turn, { accepted: false, turnId: turn });
  } });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.acks.length, 1), { timeout: 4000 });
  assert.equal(f.starts.length, 2);
  assert.equal(f.messages.length, 1);
  assert.equal((await f.list()).some(row => row.issue), false);
});

test("an accepted parent error never restarts the prompt or worker", async t => {
  const f = fixture(t, { afterAccept() { throw new Error("parent failed"); } });
  f.enqueue();
  await t.waitFor(() => assert.equal(f.acks.length, 1));
  await f.exit();
  assert.equal(f.starts.length, 1);
  assert.equal(f.messages.length, 1);
  assert.equal((await f.list()).some(row => row.issue), false);
});

test("a competing Host terminal result does not inherit the cached report or error", async t => {
  const f = fixture(t, { competingResult: { status: "completed", report: "authoritative", reportKind: "final" } });
  f.coordinator.lifecycle(f.sidecar(), {
    ...settled, summary: { ...summary, status: "failed", error: "Incomplete", errorCode: "SUBAGENT_OUTPUT_TRUNCATED" },
    delivery: { ...delivery, status: "failed", report: "partial", reportKind: "partial", error: { code: "SUBAGENT_OUTPUT_TRUNCATED", message: "Incomplete" } },
  });
  await f.exit();
  const [row] = await f.list();
  assert.equal(row.status, "completed");
  assert.equal(row.report, "authoritative");
  assert.equal(row.reportKind, "final");
  assert.equal(row.errorCode, undefined);
  assert.equal(row.error, undefined);
  assert.equal(f.starts.length, 0);
});

test("a replacement runtime list failure does not hide unconfirmed work on reload", async t => {
  const f = fixture(t);
  await f.exit(false);
  f.sidecar().call = async () => { throw new Error("runtime starting"); };
  const [row] = await f.list();
  assert.equal(row.issue, "outcome_unconfirmed");
  assert.equal(f.starts.length, 0);
});
