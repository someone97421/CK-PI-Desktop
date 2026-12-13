import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalResumptions } = await import(
  "../electron/main/runtime/goal-resumptions.ts"
);
const { createModeRunCoordinator, MODE_CONTINUATION_CONTENT } = await import("../electron/main/runtime/mode-runs.ts");

/** Host stub: `answers[method]` is a value, a function, or an Error. */
function host(answers, onCall = () => {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      onCall(method, params);
      const answer = typeof answers[method] === "function" ? answers[method](params) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

function goalRun(overrides = {}) {
  return { run: { id: "run-1", modeId: "goal", state: "running", revision: 3, ...overrides } };
}

function dueGoal(sessionId = "s1", overrides = {}) {
  return { sessionId, revision: 3, nextDueAt: 1, lastRunId: "run-1", ...overrides };
}

test("a due goal is dispatched first and cleared only afterwards", async () => {
  const events = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": goalRun(),
  }, (method) => { events.push(["call", method]); });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { events.push(["continue", sessionId]); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(events, [
    ["call", "goals.due"],
    ["call", "modes.get"],
    ["continue", "s1"],
    ["call", "goals.setNextDue"],
  ]);
  const cleared = hostStub.calls.find((call) => call.method === "goals.setNextDue");
  assert.deepEqual(cleared.params, { sessionId: "s1", nextDueAt: null, expectedNextDueAt: 1 });
});

test("a paused goal run is resumed through modes.control first", async () => {
  const calls = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": goalRun({ state: "paused" }),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { calls.push(sessionId); },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();

  const control = hostStub.calls.find((call) => call.method === "modes.control");
  assert.deepEqual(control.params, {
    sessionId: "s1", runId: "run-1", expectedRevision: 3, action: "resume",
  });
  assert.deepEqual(calls, ["s1"]);
});

test("a busy goal run is reported and retried on the next tick", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": goalRun({ activeTurnId: "turn-9" }),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch a busy run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.equal(reported.length, 1);
  assert.ok(!hostStub.calls.some(({ method }) => method === "goals.setNextDue"), "a busy run needs no deadline rewrite");
});

test("a goal without an open goal run is left for the user", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": { run: null },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("nothing to continue"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");
  assert.equal(
    hostStub.calls.filter((call) => call.method === "goals.setNextDue").length,
    0,
    "the status change, not a separate deadline write, pauses an orphaned goal"
  );
});

test("one failing goal does not stop the next one", async () => {
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal("a"), dueGoal("b")] },
    "modes.get": (params) => goalRun(params.sessionId === "a" ? { state: "finished" } : {}),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(continued, ["b"]);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_CLOSED");
});

test("a quitting app dispatches nothing", async () => {
  const hostStub = host({ "goals.due": { goals: [dueGoal()] }, "modes.get": goalRun() });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch while quitting"); },
    report: () => {},
    isQuitting: () => true,
  });
  await runner.tick();

  assert.deepEqual(hostStub.calls, []);
});

test("a replaced host stops the loop before it dispatches", async () => {
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": () => { currentHost = null; return goalRun(); },
  });
  let currentHost = hostStub;
  const runner = createGoalResumptions({
    getHost: () => currentHost,
    startContinuation: async () => { dispatches += 1; },
    report: () => {},
    isQuitting: () => false,
  });
  let dispatches = 0;
  await runner.tick();

  assert.equal(dispatches, 0);
  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["goals.due", "modes.get"]);
});

test("a failed deadline clear keeps the goal due after dispatch", async () => {
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "goals.setNextDue": new Error("host unavailable"),
    "modes.get": goalRun(),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => { continued.push(sessionId); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });
  await runner.tick();

  assert.deepEqual(continued, ["s1"], "the goal was dispatched before the clear failed");
  assert.equal(reported.length, 1);
  assert.deepEqual(
    hostStub.calls.filter((call) => call.method === "goals.setNextDue").map((call) => call.params.nextDueAt),
    [null],
    "no successful clear happened, so the goal remains due"
  );
});

test("a failed dispatch keeps the deadline and the next tick retries", async () => {
  let nextDueAt = 1;
  const continued = [];
  const reported = [];
  const hostStub = host({
    "goals.due": () => ({ goals: nextDueAt === null ? [] : [dueGoal("s1", { nextDueAt })] }),
    "modes.get": goalRun(),
    "goals.setNextDue": (params) => { nextDueAt = params.nextDueAt; },
  });
  let attempts = 0;
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async (sessionId) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("agent busy"), { errorCode: "AGENT_BUSY" });
      }
      continued.push(sessionId);
    },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  assert.ok(nextDueAt > 0, "a failed dispatch does not clear the deadline");
  assert.deepEqual(continued, []);
  assert.equal(reported.length, 1);

  await runner.tick();
  assert.deepEqual(continued, ["s1"]);
  assert.equal(reported.length, 1);
  assert.equal(nextDueAt, null, "the successful dispatch clears the deadline");
});

test("a permanent failure pauses the goal so later ticks skip it", async () => {
  const reported = [];
  let status = "active";
  let due = 1;
  const hostStub = host({
    "goals.due": () => ({ goals: due === null ? [] : [dueGoal("s1", { revision: 7, nextDueAt: due })] }),
    "modes.get": { run: null },
    "goals.setStatus": (params) => {
      status = params.status;
      due = null; // the real Host clears nextDueAt when it pauses the goal
      return { goal: { sessionId: params.sessionId, status, revision: params.expectedRevision + 1 } };
    },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch without a run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  assert.equal(status, "paused");
  assert.deepEqual(hostStub.calls.find((c) => c.method === "goals.setStatus").params, {
    sessionId: "s1", status: "paused", expectedRevision: 7,
  });
  assert.equal(
    hostStub.calls.filter((c) => c.method === "goals.setNextDue").length,
    0,
    "a paused goal no longer needs a deadline backfill"
  );
  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorCode, "MODE_RUN_NOT_FOUND");

  const attemptCount = hostStub.calls.filter((c) => c.method === "modes.get").length;
  await runner.tick();
  assert.equal(
    hostStub.calls.filter((c) => c.method === "modes.get").length,
    attemptCount,
    "the paused goal is absent from the due list on the next tick"
  );
  assert.equal(reported.length, 1, "the same error is not reported twice");
});

test("a conflicting pause does not clear a possibly changed deadline", async () => {
  const reported = [];
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": { run: null },
    "goals.setStatus": Object.assign(new Error("revision conflict"), { errorCode: "GOAL_REVISION_CONFLICT" }),
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { throw new Error("must not dispatch without a run"); },
    report: (error) => reported.push(error),
    isQuitting: () => false,
  });

  await runner.tick();
  const clears = hostStub.calls.filter((c) => c.method === "goals.setNextDue");
  assert.deepEqual(clears, []);
  assert.equal(reported.length, 2, "the original failure and the failed pause are both visible");
});

test("a newer deadline written during dispatch is not removed", async () => {
  let nextDueAt = 1;
  const hostStub = host({
    "goals.due": { goals: [dueGoal()] },
    "modes.get": goalRun(),
    "goals.setNextDue": (request) => {
      if (request.expectedNextDueAt === nextDueAt) nextDueAt = request.nextDueAt;
    },
  });
  const runner = createGoalResumptions({
    getHost: () => hostStub,
    startContinuation: async () => { nextDueAt = 42; },
    report: (error) => { throw error; },
    isQuitting: () => false,
  });
  await runner.tick();
  assert.equal(nextDueAt, 42);
});

test("a rejected timed claim does not start the ordinary unclaimed-turn continuation", async () => {
  const hostStub = host({
    "modes.get": goalRun({ id: "replacement" }),
    "session.get": { session: { mode: "goal" } },
  });
  const ordinary = [];
  const coordinator = createModeRunCoordinator({
    getHost: () => hostStub,
    startContinuation: async (sessionId, origin, content) => {
      if (content === MODE_CONTINUATION_CONTENT) ordinary.push(sessionId);
      else await coordinator.prepareTurn({ sessionId, turnId: "timed-turn", sessionMode: "goal", origin, content });
    },
    isQuitting: () => false,
  });

  await assert.rejects(coordinator.resumeGoalContinuation("s1", "run-1", 1), { errorCode: "MODE_CONTINUATION_SKIPPED" });
  // Finalization must still identify the rejected timed turn after dispatch returns.
  await coordinator.settleTurn("s1", "timed-turn", { reason: "aborted" });
  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["modes.get"]);

  await coordinator.settleTurn("s1", "user-turn", { reason: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(ordinary, [], "无待续跑请求的普通轮次不能启动替换后的目标");
  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["modes.get"]);
});

test("a changed deadline prevents the timed turn from claiming even the same run", async () => {
  const hostStub = host({
    "modes.get": goalRun(),
    "session.get": { session: { mode: "goal" } },
    "goals.get": { goal: dueGoal("s1", { status: "active", nextDueAt: 42 }) },
  });
  const coordinator = createModeRunCoordinator({
    getHost: () => hostStub,
    startContinuation: (sessionId, origin, content) =>
      coordinator.prepareTurn({ sessionId, turnId: "timed-turn", sessionMode: "goal", origin, content }),
    isQuitting: () => false,
  });
  await assert.rejects(coordinator.resumeGoalContinuation("s1", "run-1", 1), { errorCode: "MODE_CONTINUATION_SKIPPED" });
  await coordinator.settleTurn("s1", "timed-turn", { reason: "aborted" });
  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["modes.get", "session.get", "goals.get"]);
});
