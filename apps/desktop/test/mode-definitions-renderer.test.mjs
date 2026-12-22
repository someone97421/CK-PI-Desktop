/**
 * Renderer rules for user-definable modes (ADR mode-definitions): what the
 * composer picker offers, what the run status bar says and sends, how the
 * plan pipeline treats Goal and user modes, what Settings → Modes creates,
 * and that a custom mode id survives the renderer's normalization paths.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { register } from "node:module";
import * as shared from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const picker = await import("../src/features/modes/mode-picker-model.ts");
const runModel = await import("../src/features/modes/mode-run-model.ts");
const store = await import("../src/features/modes/modes-store.ts");
const modesApi = await import("../src/features/modes/modes-api.ts");
const planning = await import("../src/stores/helpers/planning-projection.ts");
const safety = await import("../src/lib/remote-session-safety.ts");
const pluginViewApi = await import("../src/lib/plugin-view-api.ts");
const suggestionMessage = await import("../src/lib/composer-suggestion-message.ts");
const transcriptDisplayMode = await import("../src/lib/transcript-display-mode.ts");
const archiveSettings = await import("../src/lib/session-auto-archive.ts");

const t = (key) => `t:${key}`;

const RUN = {
  id: "run-1",
  sessionId: "session-1",
  modeId: "review",
  snapshotHash: "hash",
  input: "review it",
  stageId: "design",
  state: "running",
  revision: 7,
  roundsCompleted: 2,
  tokensUsed: 10,
  maxTurns: 20,
  maxTokens: null,
  artifactPaths: {},
  createdAt: "2026-11-07T00:00:00Z",
  updatedAt: "2026-11-07T00:00:00Z",
};

test("内置模式使用本地化名称，历史自定义模式只显示原 ID", () => {
  assert.equal(picker.modeDisplayLabel(t, "agent"), "t:settings.modeAgent");
  assert.equal(picker.modeDisplayLabel(t, "ptc"), "t:settings.modePtc");
  assert.equal(picker.modeDisplayLabel(t, "plan"), "t:settings.modePlan");
  assert.equal(picker.modeDisplayLabel(t, "goal"), "t:settings.modeGoal");
  assert.equal(picker.modeDisplayLabel(t, "review"), "review");
});

test("输入框显示基础模式名称并保留 Plan 规划文案", () => {
  const source = fs.readFileSync(
    new URL("../src/features/chat/composer/ComposerModePicker.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\$\{mode\}\./);
  assert.doesNotMatch(source, /MODE_LABEL_KEYS\[/);
  assert.match(source, /const planningCopy = t\("plan\.planning"\)/);
});

test("运行推送忽略无效快照并接受清空状态", () => {
  assert.equal(modesApi.parseModesChangedEvent({ sessionId: "s", run: { id: "r" } }), null);
  assert.deepEqual(modesApi.parseModesChangedEvent({ sessionId: "s", run: null }), { sessionId: "s", run: null });
});

test("every run state has its own label and the controls the run allows", () => {
  const cases = [
    [{ state: "running" }, "running", { pause: true, resume: false, stop: true, remove: true, edit: true, approve: false, reject: false }],
    [{ state: "waiting", waitReason: "approval" }, "waitingApproval", { pause: true, resume: false, stop: true, remove: true, edit: true, approve: true, reject: true }],
    [{ state: "waiting", waitReason: "retries" }, "blocked", { pause: true, resume: false, stop: true, remove: true, edit: true, approve: false, reject: false }],
    [{ state: "waiting", waitReason: "turn_end" }, "waitingInput", { pause: true, resume: false, stop: true, remove: true, edit: true, approve: false, reject: false }],
    [{ state: "waiting", waitReason: "error" }, "error", { pause: true, resume: false, stop: true, remove: true, edit: true, approve: false, reject: false }],
    [{ state: "paused" }, "paused", { pause: false, resume: true, stop: true, remove: true, edit: true, approve: false, reject: false }],
    [{ state: "budget_exhausted" }, "budgetExhausted", { pause: false, resume: true, stop: true, remove: true, edit: true, approve: false, reject: false }],
  ];
  const labels = new Set();
  for (const [run, key, controls] of cases) {
    assert.equal(runModel.modeRunStateKey(run), key, JSON.stringify(run));
    assert.deepEqual(runModel.modeRunControls(run), controls, key);
    labels.add(runModel.MODE_RUN_STATE_LABEL_KEYS[key]);
  }
  assert.equal(labels.size, cases.length);
  const finished = runModel.modeRunControls({ state: "finished" });
  assert.deepEqual([finished.stop, finished.remove, finished.edit], [false, false, false]);
});

test("a run edit sends only what changed and rejects an empty objective or an out-of-range budget", () => {
  const run = { ...RUN, input: "ship it", maxTurns: 20, maxTokens: null };
  const draft = runModel.modeRunDraft(run);
  assert.deepEqual(draft, { input: "ship it", maxTurns: "20", maxTokens: "" });
  assert.equal(runModel.modeUpdateRequest(run, draft), null, "nothing changed");
  assert.deepEqual(runModel.modeUpdateRequest(run, { ...draft, input: "  ship it with docs " }), {
    sessionId: "session-1",
    runId: "run-1",
    expectedRevision: 7,
    input: "ship it with docs",
  });
  assert.deepEqual(runModel.modeUpdateRequest(run, { ...draft, maxTurns: "", maxTokens: "50000" }), {
    sessionId: "session-1",
    runId: "run-1",
    expectedRevision: 7,
    budget: { maxTurns: null, maxTokens: 50000 },
  });
  for (const invalid of [{ input: " " }, { maxTurns: "0" }, { maxTurns: "10001" }, { maxTurns: "2.5" }, { maxTokens: "999" }, { maxTokens: "-5" }]) {
    assert.equal(runModel.modeUpdateRequest(run, { ...draft, ...invalid }), "invalid", JSON.stringify(invalid));
  }
  assert.equal(runModel.parseModeBudgetField(" 12 ", "maxTurns"), 12);
  assert.equal(runModel.parseModeBudgetField("", "maxTokens"), null);
});

test("control and resolve requests carry the revision the user acted on", () => {
  assert.deepEqual(runModel.modeControlRequest(RUN, "pause"), {
    sessionId: "session-1",
    runId: "run-1",
    expectedRevision: 7,
    action: "pause",
  });
  assert.deepEqual(runModel.modeResolveRequest({ ...RUN, revision: 9 }, "approve"), {
    sessionId: "session-1",
    runId: "run-1",
    expectedRevision: 9,
    action: "approve",
  });
  assert.deepEqual(runModel.modeRunRounds(RUN), { completed: 2, max: "20" });
  assert.deepEqual(runModel.modeRunRounds({ roundsCompleted: 3, maxTurns: null }), { completed: 3, max: "∞" });
});

test("mode failures are named in the user's language", () => {
  const failure = (code, message = "raw") => Object.assign(new Error(message), { code });
  assert.equal(runModel.modeErrorMessage(t, failure("MODE_RUN_ACTIVE")), "t:modes.errors.runActive");
  assert.equal(runModel.modeErrorMessage(t, failure("MODE_NOT_FOUND")), "t:modes.errors.notFound");
  assert.equal(
    runModel.modeErrorMessage(t, failure("MODE_DEFINITION_INVALID", "stages: unknown key")),
    "t:modes.errors.definitionInvalid stages: unknown key",
  );
  assert.equal(runModel.modeErrorMessage(t, failure("SOMETHING_ELSE", "kept")), "kept");
  for (const key of runModel.MODE_ERROR_MESSAGE_KEYS) assert.match(key, /^modes\.errors\./);
});

test("a run read that a push overtakes is dropped, and a closing push is reported", async () => {
  const sessionId = "store-session";
  let release;
  const pending = store.loadModeRun(sessionId, () => new Promise((resolve) => { release = resolve; }));
  const pushed = { ...RUN, sessionId, revision: 8, state: "paused" };
  assert.deepEqual(store.applyModeRun(sessionId, pushed), { closed: false });
  release({ ...RUN, sessionId, revision: 7 });
  await pending;
  assert.equal(store.useModesStore.getState().runs[sessionId].revision, 8);
  assert.equal(store.openModeRun(sessionId).state, "paused");
  // An older revision of the same run never replaces a newer one.
  store.applyModeRun(sessionId, { ...pushed, revision: 5, state: "running" });
  assert.equal(store.useModesStore.getState().runs[sessionId].state, "paused");
  assert.deepEqual(store.applyModeRun(sessionId, { ...pushed, revision: 9, state: "stopped" }), { closed: true });
  assert.equal(store.openModeRun(sessionId), null);
});

test("Goal and user modes are never shown as Plan-style planning and keep their mode", () => {
  const agent = () => "agent";
  const plan = () => "plan";
  // Plan keeps the ADR 0053 behavior.
  assert.equal(planning.visiblePlanningState("plan", "planning", false), "planning");
  assert.equal(planning.modeAfterPlanningUpdate("agent", "planning", plan), "plan");
  assert.equal(planning.modeAfterPlanningUpdate("ptc", "planning", plan), "plan");
  assert.equal(planning.modeAfterPlanningUpdate("ptc", "inactive", agent), "ptc");
  assert.equal(planning.modeAfterPlanningUpdate("plan", "inactive", agent), "agent");
  // host-core answers `planning` for any non-Agent session.
  for (const mode of ["goal", "review"]) {
    assert.equal(planning.visiblePlanningState(mode, "planning", false), "inactive", mode);
    assert.equal(planning.visiblePlanningState(mode, "awaiting_approval", false), "inactive", mode);
    assert.equal(planning.modeAfterPlanningUpdate(mode, "planning", plan), mode, mode);
  }
  // A legacy Goal proposal still awaiting approval stays resolvable.
  assert.equal(planning.visiblePlanningState("goal", "awaiting_approval", true), "awaiting_approval");
  assert.equal(planning.modeAfterPlanningUpdate("goal", "inactive", agent, {
    kind: "goal", status: "approved",
  }), "agent");
  // Inactive Plan state does not establish a mode change for other modes.
  for (const mode of ["goal", "review"]) {
    assert.equal(planning.modeAfterPlanningUpdate(mode, "inactive", agent), mode);
  }
});

function loadApi(bridge) {
  const source = fs.readFileSync(new URL("../src/lib/api.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const imports = {
    "@pi-desktop/shared": shared,
    "@pi-desktop/i18n": { resolveLocale: (locale) => locale },
    "./plan-history": { projectPlanHistory: (messages) => messages },
    "./plugin-view-api": pluginViewApi,
    "./composer-suggestion-message": suggestionMessage,
    "./transcript-display-mode.ts": transcriptDisplayMode,
    "./session-auto-archive.ts": archiveSettings,
    "./remote-session-safety": safety,
    "./remote-ipc-safety": { guardRemoteInvocation() {} },
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", "window", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
    { piDesktop: bridge },
  );
  return module.exports;
}

test("a custom mode id survives the session list and detail reads; the default mode stays builtin", async () => {
  const session = { id: "s1", title: "Review", mode: "review-flow", source: "desktop" };
  const { api, normalizeSettings } = loadApi({
    invoke: async (channel) => {
      if (channel === shared.IPC.invoke.sessionList) return { ok: true, data: { sessions: [session, { ...session, id: "s2", mode: "Not A Mode" }] } };
      if (channel === shared.IPC.invoke.sessionGet) return { ok: true, data: { session: { ...session, messages: [] } } };
      throw new Error(`unexpected channel ${channel}`);
    },
  });
  const listed = await api.listSessions();
  assert.deepEqual(listed.sessions.map((item) => item.mode), ["review-flow", "agent"]);
  const detail = await api.getSession("s1");
  assert.equal(detail.session.mode, "review-flow");
  // 历史会话保留原 ID，默认设置只接受基础模式。
  assert.equal(normalizeSettings({ defaultMode: "review-flow" }).defaultMode, "agent");
  assert.equal(normalizeSettings({ defaultMode: "chat" }).defaultMode, "agent");
  assert.equal(normalizeSettings({ defaultMode: "ptc" }).defaultMode, "ptc");
});

test("Goal 默认预算接入智能体行为设置与搜索", () => {
  const page = fs.readFileSync(new URL("../src/features/settings/SettingsPage.tsx", import.meta.url), "utf8");
  const search = fs.readFileSync(new URL("../src/lib/settings-search.ts", import.meta.url), "utf8");
  const aiPage = fs.readFileSync(new URL("../src/features/settings/pages/AgentBehaviorSettings.tsx", import.meta.url), "utf8");
  assert.match(aiPage, /<GoalBudgetSettingsRow settings=\{settings\} saveSettings=\{saveSettings\}/);
  assert.match(page, /tab === "behavior"[\s\S]*?<AgentBehaviorSettings/);
  const aiSearch = search.slice(search.indexOf('id: "behavior"'), search.indexOf('id: "instructions"'));
  assert.match(aiSearch, /"settings.goalBudget"/);
});
