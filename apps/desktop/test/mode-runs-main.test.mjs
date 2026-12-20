import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createModeRunCoordinator, modeContinuationOrigin, modeContinuationRequest, MODE_CONTINUATION_CONTENT } =
  await import("../electron/main/runtime/mode-runs.ts");
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { registerModesIpc } = await import("../electron/main/ipc/modes-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");
const { parseModeTurnNotice } = await import("../../../packages/agent-runtime/src/modes/mode-params.ts");

const staged = {
  version: 1,
  id: "feature",
  label: "Feature",
  description: "",
  permission: "agent",
  prompt: "",
  source: "user",
  artifacts: [],
  budget: { maxTurns: 20, maxTokens: null },
  returnTo: "agent",
  stages: [{ id: "build", prompt: "", permission: "agent", loop: true, onEnter: [], onCompaction: [], exit: [] }],
};

function run(overrides = {}) {
  return {
    id: "run1",
    sessionId: "s1",
    modeId: "feature",
    snapshotHash: "h",
    input: "build it",
    stageId: "build",
    state: "running",
    revision: 3,
    roundsCompleted: 0,
    tokensUsed: 0,
    maxTurns: 20,
    maxTokens: null,
    artifactPaths: {},
    createdAt: "t",
    updatedAt: "t",
    ...overrides,
  };
}

function fixture({ open = null, claim, settle = { run: null, continue: false }, pendingReturn = null, catalogModes = null, featureReturnTo = "agent", reviewDefinition, ptcSnapshot } = {}) {
  const calls = [];
  const continuations = [];
  const aborts = [];
  const notices = [];
  let sessionMode = "feature";
  const host = {
    async call(method, params) {
      if (method === "session.get") return { session: { mode: sessionMode } };
      calls.push({ method, params });
      if (method === "modes.get") return { run: open };
      if (method === "modes.start" || method === "modes.claimTurn") {
        return claim ?? { claimed: true, run: run({ activeTurnId: params.turnId }), enteredStage: method === "modes.start", definition: staged };
      }
      if (method === "modes.settleTurn" || method === "goals.setStatus" || method === "goals.clear") return settle;
      if (method === "modes.userControl" || method === "modes.resolve" || method === "modes.update") {
        if (method === "modes.userControl" && params.action === "remove") sessionMode = pendingReturn ?? "agent";
        return settle;
      }
      if (method === "modes.settleReturn") {
        if (params.mode === undefined) return { pending: pendingReturn, applied: null };
        sessionMode = params.modeSnapshot ? params.mode : "agent";
        return { pending: null, applied: sessionMode };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const catalog = {
    async definition(id) {
      if (catalogModes && !catalogModes.includes(id)) return undefined;
      if (id === "feature") return { ...staged, returnTo: featureReturnTo };
      if (id === "goal") return { ...staged, id: "goal", source: "builtin" };
      if (id === "review") return reviewDefinition ?? { ...staged, id: "review", stages: [] };
      return undefined;
    },
  };
  const coordinator = createModeRunCoordinator({
    getHost: () => host,
    catalog,
    startContinuation: async (sessionId, origin, content) => {
      continuations.push({ sessionId, origin, content });
    },
    abortTurn: async (sessionId, turnId) => {
      aborts.push({ sessionId, turnId });
    },
    notifyTurn: async (sessionId, turnId, notice) => {
      notices.push({ sessionId, turnId, ...notice });
    },
    logger: { app() {} },
    isQuitting: () => false,
  });
  return { coordinator, calls, continuations, aborts, notices };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("simple custom modes resolve their definition for prompt dispatch", async () => {
  const { coordinator } = fixture();
  assert.equal((await coordinator.definitionForPrompt("review")).id, "review");
  assert.equal((await coordinator.definitionForPrompt("review")).permission, "agent");
  await assert.rejects(coordinator.definitionForPrompt("missing"), { errorCode: "MODE_NOT_FOUND" });
});

test("Agent and Plan dispatch use builtin runtime instructions unless the user overrides them", async () => {
  const shipped = createModeRunCoordinator({
    catalog: { definition: async (id) => ({ ...staged, id, stages: [], source: "builtin" }) },
  });
  assert.equal(await shipped.definitionForPrompt("agent"), undefined);
  assert.equal(await shipped.definitionForPrompt("plan"), undefined);

  const override = { ...staged, id: "plan", stages: [], permission: "contract", prompt: "Plan my way.", source: "user" };
  const customized = createModeRunCoordinator({
    catalog: { definition: async (id) => (id === "plan" ? override : undefined) },
  });
  assert.equal(await customized.definitionForPrompt("plan"), override);
  assert.equal(await customized.definitionForPrompt("agent"), undefined);
});

test("a user turn in a simple mode claims nothing", async () => {
  const { coordinator, calls } = fixture();
  const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "review", content: "x", origin: "user" });
  assert.equal(prepared.definition.id, "review");
  assert.equal(prepared.modeTurn, undefined);
  assert.deepEqual(calls.map(call => call.method), ["modes.get"]);
});

test("the first user turn of a staged mode starts a run and carries the snapshot", async () => {
  const { coordinator, calls } = fixture();
  const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "build it", origin: "user" });
  assert.deepEqual(calls.map((call) => call.method), ["modes.get", "modes.start"]);
  assert.deepEqual(calls[1].params, { sessionId: "s1", input: "build it", turnId: "t1" });
  assert.equal(prepared.definition.id, "feature");
  assert.deepEqual(prepared.modeTurn, {
    runId: "run1",
    stageId: "build",
    origin: "user",
    enteredStage: true,
    input: "build it",
    artifactPaths: {},
  });
  assert.equal(coordinator.claimedTurns().get("t1").runId, "run1");
});

test("Goal 首轮原子启动，没有验收文本时仍按版本识别长期目标", async () => {
  const claim = { claimed: true, run: run({ modeId: "goal" }), enteredStage: true, goalAcceptanceRevision: 1 };
  const { coordinator, calls } = fixture({ claim });
  const { modeTurn } = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "goal", content: "build it", origin: "user" });
  assert.deepEqual(calls.map(call => call.method), ["modes.get", "modes.start"]);
  assert.deepEqual(calls[1].params, { sessionId: "s1", input: "build it", turnId: "t1", persistentGoal: true });
  assert.equal(modeTurn.persistentGoal, true);
  assert.equal(modeTurn.goalAcceptanceRevision, 1);
  assert.equal(modeTurn.goalAcceptance, undefined);
});

test("Goal 续跑只使用认领时的验收快照，不拼接到目标正文", async () => {
  const open = run({ modeId: "goal" });
  for (const contract of [{}, { goalAcceptance: "Tests pass", goalAcceptanceRevision: 3 }]) {
    const claim = { claimed: true, run: open, definition: { ...staged, id: "goal" }, ...contract };
    const { coordinator, calls } = fixture({ open, claim });
    const { modeTurn } = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "goal", content: MODE_CONTINUATION_CONTENT, origin: "host" });
    assert.deepEqual(calls.map(call => call.method), ["modes.get", "modes.claimTurn"]);
    assert.equal(modeTurn.input, open.input);
    assert.equal(modeTurn.persistentGoal, contract.goalAcceptanceRevision === undefined ? undefined : true);
    assert.equal(modeTurn.goalAcceptanceRevision, contract.goalAcceptanceRevision);
    assert.equal(modeTurn.goalAcceptance, contract.goalAcceptance);
  }
});

test("暂停长期目标通知当前轮收尾，恢复时只按 Host 指示续跑", async () => {
  const goal = { status: "paused" };
  const settle = { goal, run: run({ state: "paused", activeTurnId: "t1" }), continue: false };
  const { coordinator, notices, continuations } = fixture({ settle });
  assert.deepEqual(await coordinator.setGoalStatus({ sessionId: "s1", status: "paused", expectedRevision: 2 }), { goal });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "closeout" }]);
  await tick();
  assert.deepEqual(continuations, []);
  for (const resume of [false, true]) {
    const active = { status: "active" };
    Object.assign(settle, { goal: active, run: run({ activeTurnId: resume ? null : "t1" }), continue: resume });
    assert.deepEqual(await coordinator.setGoalStatus({ sessionId: "s1", status: "active", expectedRevision: 3 }), { goal: active });
    await tick();
    assert.deepEqual(continuations, resume ? [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }] : []);
  }
});

test("清除长期目标只中止同会话且匹配已停止运行的轮次", async () => {
  const open = run({ modeId: "goal" });
  const settle = { ok: true, run: null, continue: false };
  const claim = { claimed: true, run: open, definition: { ...staged, id: "goal" }, goalAcceptanceRevision: 1 };
  const { coordinator, aborts } = fixture({ open, claim, settle });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "goal", content: open.input, origin: "user" });
  await coordinator.clearGoal("s1");
  settle.run = { id: "other", state: "stopped" };
  await coordinator.clearGoal("s1");
  settle.run = { id: open.id, state: "stopped" };
  await coordinator.clearGoal("s2");
  assert.deepEqual(aborts, []);
  assert.deepEqual(await coordinator.clearGoal("s1"), { ok: true });
  assert.deepEqual(aborts, [{ sessionId: "s1", turnId: "t1" }]);
});

test("an open run is claimed with its revision, and a host turn without a run fails closed", async () => {
  const { coordinator, calls } = fixture({ open: run() });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "feature", content: "more", origin: "host" });
  assert.deepEqual(calls[1], {
    method: "modes.claimTurn",
    params: { sessionId: "s1", runId: "run1", expectedRevision: 3, turnId: "t2", origin: "host" },
  });
  const empty = fixture();
  await assert.rejects(
    empty.coordinator.prepareTurn({ sessionId: "s1", turnId: "t3", sessionMode: "feature", content: "x", origin: "host" }),
    { errorCode: "MODE_RUN_NOT_FOUND" },
  );
});

test("an open run keeps its snapshot when its catalog definition is removed or made simple", async () => {
  for (const catalogModes of [[], ["review"]]) {
    const snapshot = { ...staged, id: "review" };
    const { coordinator, calls } = fixture({
      open: run({ modeId: "review" }), catalogModes,
      claim: { claimed: true, run: run({ modeId: "review" }), enteredStage: false, definition: snapshot },
    });
    const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "review", content: "more", origin: "host" });
    assert.deepEqual(prepared.definition, snapshot);
    assert.equal(prepared.modeTurn.runId, "run1");
    assert.deepEqual(calls.map(call => call.method), ["modes.get", "modes.claimTurn"]);
  }
});

test("a saved ptc session uses its original policy and claims any existing stage before a user turn", async () => {
  const input = { sessionId: "s1", turnId: "t2", sessionMode: "ptc", content: "more", origin: "user" };
  const snapshot = { ...staged, id: "ptc" };
  const open = run({ modeId: "ptc" });
  const claim = { claimed: true, run: open, enteredStage: false, definition: snapshot };
  const resumed = fixture({ open, claim, ptcSnapshot: snapshot });
  const prepared = await resumed.coordinator.prepareTurn(input);
  assert.equal(prepared?.modeTurn?.runId, open.id);
  assert.deepEqual(prepared.definition, { ...snapshot, legacyPtc: true });
  const simple = { ...snapshot, permission: "contract", stages: [] };
  const saved = fixture({ ptcSnapshot: simple });
  assert.deepEqual(await saved.coordinator.prepareTurn(input), { definition: { ...simple, legacyPtc: true } });
  const starting = fixture({ ptcSnapshot: snapshot, claim });
  assert.equal((await starting.coordinator.prepareTurn(input)).definition.legacyPtc, true);
  assert.equal(starting.calls[1].method, "modes.start");
  const invalid = fixture({ ptcSnapshot: { ...simple, id: "agent" } });
  await assert.rejects(invalid.coordinator.prepareTurn(input), { errorCode: "MODE_SNAPSHOT_INVALID" });
  const fresh = fixture();
  assert.equal(await fresh.coordinator.prepareTurn(input), undefined);
  assert.equal(fresh.coordinator.claimedTurns().size, 0);
  const refused = fixture({ open, ptcSnapshot: snapshot, claim: { claimed: false, run: open } });
  await assert.rejects(refused.coordinator.prepareTurn(input), { errorCode: "MODE_CLAIM_REJECTED" });
});

test("a rejected claim runs a user turn plainly but refuses a continuation", async () => {
  const rejected = { claimed: false, run: null, enteredStage: false };
  const { coordinator } = fixture({ open: run({ activeTurnId: "other" }), claim: rejected });
  assert.equal(
    await coordinator.prepareTurn({ sessionId: "s1", turnId: "t4", sessionMode: "feature", content: "x", origin: "user" }),
    undefined,
  );
  await assert.rejects(
    coordinator.prepareTurn({ sessionId: "s1", turnId: "t5", sessionMode: "feature", content: "x", origin: "host" }),
    { errorCode: "MODE_CLAIM_REJECTED" },
  );
});

test("an accepted claim without its snapshot is abandoned instead of using an edited catalog", async () => {
  const { coordinator, calls } = fixture({
    open: run(), claim: { claimed: true, run: run(), enteredStage: false },
  });
  await assert.rejects(
    coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "feature", content: "more", origin: "user" }),
    { errorCode: "MODE_NOT_FOUND" },
  );
  assert.equal(coordinator.claimedTurns().size, 0);
  assert.equal(calls.at(-1).method, "modes.settleTurn");
  assert.equal(calls.at(-1).params.outcome, "aborted");
});

test("settling a claimed turn reports tokens and starts the Host continuation", async () => {
  const { coordinator, calls, continuations } = fixture({ settle: { run: run(), continue: true } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.settleTurn("s1", "t1", {
    reason: "completed",
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
  });
  const settle = calls.find((call) => call.method === "modes.settleTurn");
  assert.deepEqual(settle.params, { sessionId: "s1", runId: "run1", turnId: "t1", tokens: 125, outcome: "completed" });
  await tick();
  assert.deepEqual(continuations, [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }]);
  // A second settlement of the same turn is a no-op.
  await coordinator.settleTurn("s1", "t1", { reason: "completed" });
  assert.equal(calls.filter((call) => call.method === "modes.settleTurn").length, 1);
});

test("an unclaimed turn settles nothing", async () => {
  const { coordinator, calls } = fixture({ settle: { run: null, continue: true } });
  await coordinator.settleTurn("s1", "unknown", { reason: "completed" });
  await coordinator.settleTurn("remote:s1", "remote-turn", { reason: "completed" });
  await coordinator.abandonTurn("native-pi:s1", "native-turn");
  assert.deepEqual(calls, []);
});

test("被普通轮次抢先的目标只补查原来的运行", async () => {
  for (const sameRun of [true, false]) {
    const resumed = run({ modeId: "goal", activeTurnId: null });
    const open = sameRun ? resumed : { ...resumed, id: "replacement" };
    const { coordinator, continuations } = fixture({ open, settle: { goal: {}, run: resumed, continue: true } });
    await coordinator.setGoalStatus({ sessionId: "s1", status: "active", expectedRevision: 2 });
    await tick();
    await coordinator.settleTurn("s1", "plain", { reason: "completed" });
    await tick();
    assert.equal(continuations.length, sameRun ? 2 : 1);
  }
});

test("stop aborts the claimed turn; approval continues with the approval origin", async () => {
  const { coordinator, aborts, continuations } = fixture({ settle: { run: run(), continue: true } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "stop" });
  assert.deepEqual(aborts, [{ sessionId: "s1", turnId: "t1" }]);
  await coordinator.resolve({ sessionId: "s1", runId: "run1", expectedRevision: 4, action: "approve" });
  await tick();
  assert.ok(continuations.every((entry) => entry.origin === "approval"));
});

test("pause closes out the claimed turn once, without aborting it", async () => {
  const { coordinator, aborts, notices } = fixture({ settle: { run: run({ state: "paused", revision: 4 }), continue: false } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "pause" });
  assert.deepEqual(aborts, []);
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "closeout" }]);
  // An unchanged (already paused) run sends no second notice.
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 4, action: "pause" });
  assert.equal(notices.length, 1);
});

test("pause without a claimed turn sends no notice", async () => {
  const { coordinator, notices } = fixture({ settle: { run: run({ state: "paused", revision: 4 }), continue: false } });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "pause" });
  assert.deepEqual(notices, []);
});

test("remove releases the claimed turn to the return mode instead of aborting it", async () => {
  const { coordinator, aborts, notices, continuations } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(aborts, []);
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "agent" }]);
  await tick();
  assert.deepEqual(continuations, []);
});

test("an edit is forwarded to the Host as is and starts no turn", async () => {
  const { coordinator, calls, continuations } = fixture({ settle: { run: run({ input: "new", revision: 4 }), continue: false } });
  const request = { sessionId: "s1", runId: "run1", expectedRevision: 3, input: "new", budget: { maxTurns: 5, maxTokens: null } };
  const result = await coordinator.update(request);
  assert.deepEqual(calls, [{ method: "modes.update", params: request }]);
  assert.equal(result.run.input, "new");
  await tick();
  assert.deepEqual(continuations, []);
});

test("continuation authority survives only on the registered object", () => {
  const request = modeContinuationRequest({ sessionId: "s1", content: "x" }, "host");
  assert.equal(modeContinuationOrigin(request), "host");
  assert.equal(modeContinuationOrigin(structuredClone(request)), undefined);
  assert.equal(modeContinuationOrigin(JSON.parse(JSON.stringify(request))), undefined);
});

test("a saved Agent prompt override reaches sidecar validation and restore removes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-agent-prompt-override-"));
  try {
    const catalog = createModeCatalogService({ dir });
    const original = await catalog.read("agent");
    const promptLine = "Please keep answers concise.";
    const edited = `${original.source}\n${promptLine}\n`;
    assert.equal((await catalog.validate("agent", edited)).ok, true);
    await catalog.write("agent", edited);

    const coordinator = createModeRunCoordinator({
      catalog, getHost: () => null, startContinuation: async () => {}, abortTurn: async () => {},
      notifyTurn: async () => {}, logger: { app() {} }, isQuitting: () => false,
    });
    const selected = await coordinator.definitionForPrompt("agent");
    assert.equal(selected.source, "user");
    assert.ok(selected.prompt.includes(promptLine));
    const sidecarDefinition = toSidecarModeDefinition(selected);
    const launch = parseModeLaunchParams({ mode: "agent", modeDefinition: sidecarDefinition });
    assert.equal(launch.modeDefinition.prompt, selected.prompt);

    await catalog.remove("agent");
    assert.equal(await coordinator.definitionForPrompt("agent"), undefined);
    assert.equal(parseModeLaunchParams({ mode: "agent" }).modeDefinition, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PTC never edits or resets a pre-upgrade mode, including a bundle shadowing mode.md", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ptc-mode-upgrade-"));
  try {
    const catalog = createModeCatalogService({ dir });
    const shipped = await catalog.read("ptc");
    const folder = join(dir, "ptc");
    await mkdir(folder);
    const legacy = "---\nname: ptc\npermission: agent\n---\nLegacy instructions.";
    const manifest = "name: ptc\npromptFile: prompt.md\n";
    const bundle = { source: `builtinOverride: ptc\n${manifest}`, prompt: "New instructions.", agents: {} };
    await writeFile(join(folder, "mode.md"), legacy);
    for (const file of ["mode.md", "mode.yaml"]) {
      if (file === "mode.yaml") {
        await writeFile(join(folder, file), manifest);
        await writeFile(join(folder, "prompt.md"), "Old instructions.");
      }
      const state = await catalog.refresh();
      assert.equal(state.modes.find(mode => mode.reserved)?.filePath, join(folder, file));
      assert.equal((await catalog.definition("ptc")).source, "builtin");
      await assert.rejects(catalog.read("ptc"), /rename/i);
      await assert.rejects(catalog.write("ptc", shipped.source), /rename/i);
      await assert.rejects(catalog.writeBundle("ptc", bundle), /rename/i);
      await assert.rejects(catalog.remove("ptc"), /rename/i);
      assert.equal(await readFile(join(folder, "mode.md"), "utf8"), legacy);
    }
    assert.equal(await readFile(join(folder, "mode.yaml"), "utf8"), manifest);
    assert.equal(await readFile(join(folder, "prompt.md"), "utf8"), "Old instructions.");
    await rm(folder, { recursive: true });
    await catalog.write("ptc", `${shipped.source}\nAdded instructions.`);
    assert.match((await catalog.definition("ptc")).prompt, /Added instructions/);
    await catalog.remove("ptc");
    await assert.rejects(catalog.writeBundle("ptc", { ...bundle, source: manifest }), /builtinOverride/);
    await catalog.writeBundle("ptc", bundle);
    assert.equal((await catalog.definition("ptc")).prompt, bundle.prompt);
    await catalog.remove("ptc");
    assert.deepEqual(await catalog.read("ptc"), shipped);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the catalog reads, validates, writes and deletes user modes in its own directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const changes = [];
    const catalog = createModeCatalogService({ dir, onChanged: (next) => changes.push(next) });
    const initial = await catalog.catalog();
    assert.deepEqual(initial.modes.slice(0, 4).map((mode) => mode.id), ["agent", "ptc", "plan", "goal"]);
    assert.equal(initial.directory, dir);

    const source = "---\nname: review\nlabel: Review\npermission: contract\n---\nReview only.\n";
    assert.equal((await catalog.validate("review", source)).ok, true);
    const invalid = await catalog.validate("review", "---\nname: review\ntools: [Read]\n---\n");
    assert.equal(invalid.ok, false);
    // A builtin's folder only accepts that builtin, in its own shape.
    await assert.rejects(catalog.write("plan", source), { errorCode: "MODE_DEFINITION_INVALID" });
    await assert.rejects(catalog.write("review", "---\nname: review\npermission: auto\n---\n"), { errorCode: "MODE_DEFINITION_INVALID" });

    const written = await catalog.write("review", source);
    assert.ok(written.modes.some((mode) => mode.id === "review" && mode.available));
    assert.equal(await readFile(join(dir, "review", "mode.md"), "utf8"), source);
    assert.equal((await catalog.read("review")).source, source);
    assert.equal((await catalog.read("plan")).builtin, true);
    assert.equal((await catalog.snapshotFor("review")).permission, "contract");
    assert.equal(await catalog.snapshotFor("plan"), undefined);
    await assert.rejects(catalog.snapshotFor("missing"), { errorCode: "MODE_NOT_FOUND" });

    // Editing a builtin writes its override; deleting it restores the shipped one.
    const shippedGoal = (await catalog.read("goal")).source;
    const goal = shippedGoal.replace("maxTurns: 20", "maxTurns: 50");
    assert.equal((await catalog.validate("goal", goal)).ok, true);
    const customized = await catalog.write("goal", goal);
    assert.equal(await readFile(join(dir, "goal", "mode.md"), "utf8"), goal);
    assert.ok(customized.modes.some((mode) => mode.id === "goal" && mode.source === "builtin" && mode.customized));
    assert.deepEqual(await catalog.read("goal"), { id: "goal", source: goal, filePath: join(dir, "goal", "mode.md"), builtin: true });
    assert.equal((await catalog.snapshotFor("goal")).budget.maxTurns, 50);
    await catalog.remove("goal");
    assert.deepEqual(await catalog.read("goal"), { id: "goal", source: shippedGoal, builtin: true });
    assert.equal((await catalog.definition("goal")).source, "builtin");
    await assert.rejects(catalog.remove("goal"), { errorCode: "MODE_NOT_FOUND" });

    // A broken override is reported and the shipped builtin keeps running.
    await mkdir(join(dir, "goal"), { recursive: true });
    await writeFile(join(dir, "goal", "mode.md"), "---\nname: goal\n---\nmine\n");
    const refreshed = await catalog.refresh();
    assert.ok(refreshed.modes.some((mode) => mode.id === "goal" && mode.customized && mode.available));
    assert.ok(refreshed.diagnostics.some((item) => item.modeId === "goal" && item.errors.length > 0));
    assert.equal((await catalog.definition("goal")).source, "builtin");

    // Outside its own folder a builtin id is still reserved.
    await mkdir(join(dir, "shadow"), { recursive: true });
    await writeFile(join(dir, "shadow", "mode.md"), "---\nname: plan\n---\nmine\n");
    assert.ok((await catalog.refresh()).modes.some((mode) => mode.id === "plan" && mode.reserved));
    assert.equal(await catalog.snapshotFor("plan"), undefined);

    const removed = await catalog.remove("review");
    assert.ok(!removed.modes.some((mode) => mode.id === "review"));
    assert.ok(changes.length >= 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a closed run hands the session its existing return mode with a snapshot (#2204)", async () => {
  const { coordinator, calls } = fixture({ pendingReturn: "review" });
  const closed = run({ state: "finished" });
  assert.deepEqual(await Promise.all([
    coordinator.settleReturn("s1", closed),
    coordinator.settleReturn("s1", closed),
  ]), [true, true]);
  const settles = calls.filter((call) => call.method === "modes.settleReturn");
  assert.equal(settles.length, 2);
  assert.equal(settles[1].params.mode, "review");
  assert.equal(settles[1].params.modeSnapshot.id, "review");
});

test("a deleted return mode is settled without a snapshot, so the Host falls back to agent (#2204)", async () => {
  const { coordinator, calls } = fixture({ pendingReturn: "review", catalogModes: ["feature"] });
  assert.equal(await coordinator.settleReturn("s1", run({ state: "stopped" })), true);
  const last = calls.filter((call) => call.method === "modes.settleReturn").at(-1);
  assert.deepEqual(last.params, { sessionId: "s1", runId: "run1", mode: "review" });
});

test("an open run or a settled session asks the Host nothing more (#2204)", async () => {
  const open = fixture({ pendingReturn: "review" });
  assert.equal(await open.coordinator.settleReturn("s1", run({ state: "paused" })), false);
  assert.deepEqual(open.calls, []);
  const settled = fixture();
  assert.equal(await settled.coordinator.settleReturn("s1", run({ state: "finished" })), false);
  assert.equal(settled.calls.length, 1);
});

test("remove uses the claimed return target even when the source file now points at builtin PTC", async () => {
  const { coordinator, notices } = fixture({
    open: run(), featureReturnTo: "ptc",
    claim: { claimed: true, run: run({ activeTurnId: "t1" }), definition: { ...staged, returnTo: "plan" } },
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "plan" }]);
});

test("remove releases the turn to agent when the return mode was deleted (#2204)", async () => {
  const { coordinator, notices } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
    catalogModes: ["feature"],
    pendingReturn: "review",
    featureReturnTo: "review",
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "agent" }]);
});

test("remove uses the Host return mode when the mode definition changed during the run", async () => {
  const { coordinator, notices } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
    pendingReturn: "review",
    featureReturnTo: "agent",
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].mode, "review");
  assert.equal(notices[0].modeDefinition.id, "review");
});

test("remove projects bundle metadata out of the sidecar notice and keeps it in the Host snapshot", async () => {
  const bundle = { subagents: [], includeGlobalSubagents: false, disabledSkills: [] };
  const expected = { ...staged, id: "review", permission: "contract", prompt: "Review only.", stages: [] };
  const reviewDefinition = { ...expected, bundle };
  const stopped = run({ state: "stopped", revision: 4, finishedAt: "t" });
  const { coordinator, calls, notices } = fixture({
    settle: { run: stopped, continue: false }, pendingReturn: "review", reviewDefinition,
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(parseModeTurnNotice(notices[0]), {
    turnId: "t1", runId: "run1", action: "release", mode: "review", modeDefinition: expected,
  });
  assert.deepEqual(calls.findLast((call) => call.method === "modes.settleReturn").params.modeSnapshot, { ...expected, bundle });
});

test("a user mode whose name differs from its directory is read, saved and deleted in place (#2202)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const source = "---\nname: review\nlabel: Review\npermission: contract\n---\nReview only.\n";
    await mkdir(join(dir, "my-review", "templates"), { recursive: true });
    await writeFile(join(dir, "my-review", "mode.md"), source);
    await writeFile(join(dir, "my-review", "templates", "notes.md"), "notes\n");
    const catalog = createModeCatalogService({ dir });

    const read = await catalog.read("review");
    assert.equal(read.source, source);
    assert.equal(read.filePath, join(dir, "my-review", "mode.md"));

    const edited = source.replace("Review only.", "Review twice.");
    assert.equal((await catalog.validate("review", edited)).ok, true);
    const written = await catalog.write("review", edited);
    assert.equal(await readFile(join(dir, "my-review", "mode.md"), "utf8"), edited);
    assert.equal(await readdir(dir).then((names) => names.join(",")), "my-review");
    assert.deepEqual(
      written.modes.filter((mode) => mode.id === "review").map((mode) => mode.available),
      [true],
    );

    const removed = await catalog.remove("review");
    assert.ok(!removed.modes.some((mode) => mode.id === "review"));
    assert.deepEqual(await readdir(dir), []);
    await assert.rejects(catalog.remove("review"), { errorCode: "MODE_NOT_FOUND" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a new mode id never overwrites another mode that lives in that directory (#2202)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const other = "---\nname: other\npermission: contract\n---\nOther.\n";
    await mkdir(join(dir, "review"), { recursive: true });
    await writeFile(join(dir, "review", "mode.md"), other);
    const catalog = createModeCatalogService({ dir });

    const source = "---\nname: review\npermission: contract\n---\nReview.\n";
    assert.equal((await catalog.validate("review", source)).ok, false);
    await assert.rejects(catalog.write("review", source), { errorCode: "MODE_DEFINITION_INVALID" });
    assert.equal(await readFile(join(dir, "review", "mode.md"), "utf8"), other);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the catalog channel rescans the directory and announces the change (#2203)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const changes = [];
    const catalog = createModeCatalogService({ dir, onChanged: (next) => changes.push(next) });
    const handlers = new Map();
    registerModesIpc({ registrar: { handle: (channel, fn) => handlers.set(channel, fn) }, catalog, runs: {} });
    const readCatalog = () => handlers.get(IPC.invoke.modesCatalog)();
    const write = async (name, label) => {
      await mkdir(join(dir, name), { recursive: true });
      await writeFile(join(dir, name, "mode.md"), `---\nname: ${name}\nlabel: ${label}\npermission: contract\n---\nx\n`);
    };
    await write("review", "First");
    assert.equal((await readCatalog()).modes.find((mode) => mode.id === "review")?.label, "First");

    await write("review", "Second");
    await write("debug", "Debug");
    const rescanned = await readCatalog();
    assert.equal(rescanned.modes.find((mode) => mode.id === "review")?.label, "Second");
    assert.ok(rescanned.modes.some((mode) => mode.id === "debug"));
    assert.equal((await catalog.definition("debug"))?.label, "Debug");
    assert.equal(changes.at(-1), rescanned);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
