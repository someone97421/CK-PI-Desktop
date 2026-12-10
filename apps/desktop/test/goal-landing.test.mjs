import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { landGoalAfterStart } = await import(
  "../electron/main/runtime/goal-landing.ts"
);
const { createModeRunCoordinator, MODE_CONTINUATION_CONTENT } = await import("../electron/main/runtime/mode-runs.ts");

/*
 * Sending a prompt in Goal mode keeps the session's durable goal in step with
 * the run it started (issue #1995). The rules matter because the composer's
 * goal bar, the checkpoint tool and the resumption loop all read that record:
 * an existing goal must not be duplicated (the Host refuses it), a changed
 * objective must be edited in place, and none of this may fail the send.
 */

/** Host stub: `answers[method]` is a value, a function, or an Error to throw. */
function host(answers) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      const answer = typeof answers[method] === "function" ? answers[method](params, calls) : answers[method];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
}

const goal = (overrides = {}) => ({
  sessionId: "s1",
  objective: "Ship it",
  acceptance: null,
  status: "active",
  revision: 3,
  maxTurns: null,
  maxTokens: null,
  turnsUsed: 0,
  tokensUsed: 0,
  elapsedMs: 0,
  nextDueAt: null,
  lastRunId: null,
  createdAt: "2026-11-24T00:00:00Z",
  updatedAt: "2026-11-24T00:00:00Z",
  ...overrides,
});

function deps(hostStub, warnings = []) {
  return {
    getHost: () => hostStub,
    logger: {
      app: (scope, level, message, data) => warnings.push({ scope, level, message, data }),
    },
  };
}

const input = { sessionId: "s1", objective: "Ship it", maxTurns: 25, maxTokens: 100_000 };

test("a session without a goal starts one from the run's objective and budget", async () => {
  const hostStub = host({
    "goals.get": { goal: null },
    "goals.start": { goal: goal() },
  });
  const landed = await landGoalAfterStart(deps(hostStub), input);

  assert.equal(landed.objective, "Ship it");
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.start"]);
  assert.deepEqual(hostStub.calls[1].params, {
    sessionId: "s1",
    objective: "Ship it",
    budget: { maxTurns: 25, maxTokens: 100_000 },
  });
});

test("a finished goal is replaced by the new one", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ status: "achieved" }) },
    "goals.start": { goal: goal({ objective: "Ship the next thing" }) },
  });
  await landGoalAfterStart(deps(hostStub), { ...input, objective: "Ship the next thing" });
  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.start"]);
});

test("an open goal with another objective is edited, not restarted", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ objective: "Old objective" }) },
    "goals.update": { goal: goal({ revision: 4 }) },
  });
  await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.update"]);
  assert.deepEqual(hostStub.calls[1].params, {
    sessionId: "s1",
    expectedRevision: 3,
    objective: "Ship it",
  });
});

test("a paused goal that already says the same thing is resumed", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ status: "paused" }) },
    "goals.setStatus": { goal: goal({ status: "active", revision: 4 }) },
  });
  await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(hostStub.calls.map((call) => call.method), ["goals.get", "goals.setStatus"]);
  assert.deepEqual(hostStub.calls[1].params, {
    sessionId: "s1",
    status: "active",
    expectedRevision: 3,
  });
});

test("a paused goal with another objective is edited first, then resumed", async () => {
  const hostStub = host({
    "goals.get": { goal: goal({ status: "paused", objective: "Old objective" }) },
    "goals.update": { goal: goal({ status: "paused", revision: 4 }) },
    "goals.setStatus": { goal: goal({ status: "active", revision: 5 }) },
  });
  const landed = await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(hostStub.calls.map((call) => call.method), [
    "goals.get",
    "goals.update",
    "goals.setStatus",
  ]);
  assert.equal(landed.status, "active");
});

test("a revision conflict re-reads the goal and retries the edit once", async () => {
  let reads = 0;
  const hostStub = host({
    "goals.get": () => {
      reads += 1;
      return { goal: goal({ objective: "Old objective", revision: reads === 1 ? 3 : 7 }) };
    },
    "goals.update": (params) => {
      if (params.expectedRevision === 3) {
        return Object.assign(new Error("GOAL_REVISION_CONFLICT"), { errorCode: "GOAL_REVISION_CONFLICT" });
      }
      return { goal: goal({ revision: 8 }) };
    },
  });
  await landGoalAfterStart(deps(hostStub), input);

  assert.deepEqual(
    hostStub.calls.map((call) => `${call.method}:${call.params?.expectedRevision ?? ""}`),
    ["goals.get:", "goals.update:3", "goals.get:", "goals.update:7"],
  );
});

test("a goal that conflicts twice is left alone and never fails the send", async () => {
  const warnings = [];
  const hostStub = host({
    "goals.get": { goal: goal({ objective: "Old objective" }) },
    "goals.update": Object.assign(new Error("GOAL_REVISION_CONFLICT"), {
      errorCode: "GOAL_REVISION_CONFLICT",
    }),
  });
  const landed = await landGoalAfterStart(deps(hostStub, warnings), input);

  assert.equal(landed, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].data.data, "GOAL_REVISION_CONFLICT");
});

test("an unavailable Host or a Host failure only logs a warning", async () => {
  const warnings = [];
  assert.equal(await landGoalAfterStart(deps(null, warnings), input), null);
  assert.deepEqual(warnings, []);

  const failing = host({ "goals.get": new Error("host unavailable") });
  const failedWarnings = [];
  assert.equal(await landGoalAfterStart(deps(failing, failedWarnings), input), null);
  assert.equal(failedWarnings.length, 1);
  assert.equal(failedWarnings[0].level, "warn");
});

test("new fork Goal runs land the effective budget; claiming an older run does not create a goal", async () => {
  const definition = { id: "goal", source: "builtin", stages: [{ id: "work" }] };
  const run = { id: "r1", modeId: "goal", stageId: "work", input: input.objective, revision: 1, ...input, artifactPaths: {} };
  const claim = { claimed: true, run, definition, enteredStage: true };
  let open;
  let currentGoal = null;
  const hostStub = host({
    "modes.get": () => ({ run: open }),
    "session.get": { session: { mode: "goal" } },
    "modes.start": claim,
    "modes.claimTurn": claim,
    "goals.get": () => ({ goal: currentGoal }),
    "goals.start": { goal: goal({ lastRunId: run.id }) },
  });
  const coordinator = createModeRunCoordinator({
    ...deps(hostStub),
    catalog: { definition: async () => definition },
    isQuitting: () => false,
  });
  const turn = { sessionId: "s1", turnId: "t1", sessionMode: "goal", content: input.objective, origin: "user" };
  const fresh = (await coordinator.prepareTurn(turn)).modeTurn;
  assert.equal(fresh.runId, "r1");
  assert.equal(fresh.persistentGoal, true);
  assert.equal(fresh.input, input.objective);
  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["modes.get", "session.get", "modes.start", "goals.get", "goals.start"]);
  assert.deepEqual(hostStub.calls.at(-1).params.budget, { maxTurns: 25, maxTokens: 100_000 });

  open = run;
  hostStub.calls.length = 0;
  const legacy = (await coordinator.prepareTurn({ ...turn, turnId: "t2" })).modeTurn;
  assert.equal(legacy.runId, "r1");
  assert.equal(legacy.persistentGoal, undefined);
  assert.deepEqual(hostStub.calls.map(({ method }) => method), ["modes.get", "session.get", "modes.claimTurn", "goals.get"]);

  currentGoal = goal({ lastRunId: "old-run", acceptance: "Stale acceptance" });
  const continued = { ...turn, turnId: "t3", origin: "host", content: MODE_CONTINUATION_CONTENT };
  const unmatched = (await coordinator.prepareTurn(continued)).modeTurn;
  assert.equal(unmatched.persistentGoal, undefined);
  assert.equal(unmatched.input, input.objective);

  currentGoal = goal({ lastRunId: run.id, acceptance: "The new build opens on macOS." });
  const bound = (await coordinator.prepareTurn({ ...continued, turnId: "t4" })).modeTurn;
  assert.equal(bound.persistentGoal, true);
  assert.equal(bound.input, `${input.objective}\n\nAcceptance criteria:\nThe new build opens on macOS.`);
});

test("pausing a durable goal notifies the exact turn to close out", async () => {
  const paused = goal({ status: "paused" });
  const hostStub = host({
    "session.get": { session: { mode: "goal" } },
    "goals.setStatus": { goal: paused, run: { id: "r1", state: "paused", activeTurnId: "t1" }, continue: false },
  });
  const notices = [];
  const coordinator = createModeRunCoordinator({
    ...deps(hostStub),
    notifyTurn: async (...args) => { notices.push(args); },
    isQuitting: () => false,
  });

  assert.deepEqual(await coordinator.setGoalStatus({ sessionId: "s1", status: "paused", expectedRevision: 2 }), { goal: paused });
  assert.deepEqual(notices, [["s1", "t1", { runId: "r1", action: "closeout" }]]);
});

test("clearing a goal aborts only the turn claimed by the stopped run", async () => {
  const run = { id: "r1", modeId: "goal", input: input.objective, stageId: "work", revision: 1, artifactPaths: {} };
  let stoppedRun = null;
  const hostStub = host({
    "session.get": { session: { mode: "goal" } },
    "modes.get": { run },
    "modes.claimTurn": { claimed: true, run, definition: { id: "goal" } },
    "goals.get": { goal: goal({ lastRunId: run.id }) },
    "goals.clear": () => ({ ok: true, run: stoppedRun, continue: false }),
  });
  const aborts = [];
  const coordinator = createModeRunCoordinator({
    ...deps(hostStub),
    abortTurn: async (...args) => { aborts.push(args); },
    isQuitting: () => false,
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "goal", content: input.objective, origin: "user" });

  assert.deepEqual(await coordinator.clearGoal("s1"), { ok: true });
  stoppedRun = { id: "other-run", state: "stopped" };
  await coordinator.clearGoal("s1");
  assert.deepEqual(aborts, []);

  stoppedRun = { id: run.id, state: "stopped" }; // The Host releases activeTurnId when it stops a run.
  await coordinator.clearGoal("s2");
  assert.deepEqual(await coordinator.clearGoal("s1"), { ok: true });
  assert.deepEqual(aborts, [["s1", "t1"]]);
});
