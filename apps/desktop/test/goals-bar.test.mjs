import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

// The catalogs come from source, so this test needs no built `@pi-desktop/i18n`.
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { catalogs } = await import("../../../packages/i18n/src/index.ts");

/*
 * The session's durable goal bar above the composer (issue #1995).
 *
 * Rendered through the real component, store and locale with nothing stubbed,
 * so each assertion is what the user actually sees. A session without a goal
 * must keep the composer exactly as it was, and every decision (pause, edit,
 * clear) must name the revision the user acted on.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const fixture = (overrides = {}) => ({
  sessionId: "session-goal",
  objective: "Ship the persistent goal",
  acceptance: "The bar shows the goal after a Goal send",
  acceptanceRevision: 1,
  status: "active",
  revision: 4,
  maxTurns: 5,
  maxTokens: 20_000,
  turnsUsed: 3,
  tokensUsed: 1_200,
  elapsedMs: 90_000,
  nextDueAt: null,
  lastRunId: "run-1",
  createdAt: "2026-11-24T00:00:00Z",
  updatedAt: "2026-11-24T00:00:00Z",
  ...overrides,
});

const goalRun = (overrides = {}) => ({
  id: "run-1",
  sessionId: "session-goal",
  modeId: "goal",
  stageId: "work",
  state: "running",
  revision: 9,
  input: "Ship the persistent goal",
  roundsCompleted: 3,
  elapsedMs: 90_000,
  maxTurns: 5,
  maxTokens: 20_000,
  ...overrides,
});

/** Goal API stub recording every request. */
function stubDeps(goal, overrides = {}) {
  const calls = [];
  const deps = {
    updateGoal: async (request) => {
      calls.push(["goals.update", request]);
      return { ...goal, revision: goal.revision + 1, ...(request.objective ? { objective: request.objective } : {}) };
    },
    setGoalStatus: async (request) => {
      calls.push(["goals.setStatus", request]);
      return { ...goal, status: request.status, revision: goal.revision + 1 };
    },
    clearGoal: async (sessionId) => {
      calls.push(["goals.clear", sessionId]);
      return { ok: true };
    },
    ...overrides,
  };
  return { calls, deps };
}

async function withGoalBar(run) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { GoalBar, GoalBarPanel } = await server.ssrLoadModule("/src/features/goals/GoalBar.tsx");
    const { goalSupersedes, useGoalsStore } = await server.ssrLoadModule("/src/features/goals/goals-store.ts");
    const { useModesStore } = await server.ssrLoadModule("/src/features/modes/modes-store.ts");
    const actions = await server.ssrLoadModule("/src/features/goals/goal-actions.ts");
    const model = await server.ssrLoadModule("/src/features/goals/goal-model.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const translate = (node) => createElement(I18nextProvider, { i18n }, node);
    const seed = (goal, run = null) => {
      // `renderToStaticMarkup` reads the store's *initial* snapshot, so the test
      // seeds exactly what a first render would see (same as the dock tests).
      Object.assign(useGoalsStore.getInitialState(), { goals: { [goal.sessionId]: goal } });
      Object.assign(useModesStore.getInitialState(), { runs: run ? { [run.sessionId]: run } : {} });
    };
    const clear = () => {
      Object.assign(useGoalsStore.getInitialState(), { goals: {} });
      Object.assign(useModesStore.getInitialState(), { runs: {} });
    };
    const renderSession = (sessionId) => renderToStaticMarkup(translate(createElement(GoalBar, { sessionId })));
    const renderPanel = (goal, defaultExpanded = false) =>
      renderToStaticMarkup(translate(createElement(GoalBarPanel, { goal, defaultExpanded })));
    await run({ renderSession, renderPanel, seed, clear, actions, model, goalSupersedes });
  } finally {
    await server.close();
  }
}

test("a session without a goal renders nothing at all", async () => {
  await withGoalBar(async ({ renderSession, clear }) => {
    clear();
    assert.equal(renderSession("session-goal"), "");
  });
});

test("an active Goal and its run share one status/control bar", async () => {
  await withGoalBar(async ({ renderSession, seed }) => {
    seed(fixture(), goalRun());
    const html = renderSession("session-goal");
    assert.match(html, /role="region"/);
    assert.match(html, /aria-label="Session goal"/);
    assert.match(html, /data-status="active"/);
    assert.ok(html.includes("Ship the persistent goal"), html);
    assert.ok(html.includes("Rounds 3/5"), html);
    assert.match(html, /aria-label="Pause goal"/);
    assert.match(html, /aria-label="Edit goal"/);
    assert.match(html, /aria-label="Remove"/);
    assert.ok(html.includes(catalogs.en.modes.run.stop), html);
    assert.match(html, /Elapsed /);
    assert.equal((html.match(/data-testid="(?:goal-bar|mode-run-bar)"/g) ?? []).length, 1, "one region owns Goal and run state");
    assert.ok(!html.includes("Resume goal"), html);
    assert.match(html, /aria-expanded="false"/);
    // Collapsed: details and the note stay out of the way.
    assert.ok(!html.includes(catalogs.en.goalBar.evidenceNote), html);
  });
});

test("a paused Goal run offers Resume instead of Pause in the same bar", async () => {
  await withGoalBar(async ({ renderSession, seed }) => {
    seed(fixture({ status: "paused" }), goalRun({ state: "paused" }));
    const html = renderSession("session-goal");
    assert.ok(html.includes("Paused"), html);
    assert.match(html, /aria-label="Resume goal"/);
    assert.ok(!html.includes("Pause goal"), html);
  });
});

test("目标保留审批，其他运行单独显示，跨会话不串状态", async () => {
  await withGoalBar(async ({ renderSession, seed }) => {
    seed(fixture(), goalRun({ state: "waiting", waitReason: "approval" }));
    const approval = renderSession("session-goal");
    assert.ok(approval.includes(catalogs.en.modes.run.approve));
    assert.ok(approval.includes(catalogs.en.modes.run.reject));
    assert.equal(renderSession("other-session"), "");
    seed(fixture(), goalRun({ modeId: "plan" }));
    const separate = renderSession("session-goal");
    assert.match(separate, /data-testid="mode-run-bar"/);
    assert.match(separate, /3\/5 turns/);
    seed(fixture({ status: "paused" }));
    assert.match(renderSession("session-goal"), /aria-label="Resume goal"/);
  });
});

test("an achieved or abandoned goal shows only its status and Clear", async () => {
  await withGoalBar(async ({ renderSession, renderPanel, seed }) => {
    for (const [status, label] of [["achieved", "Achieved"], ["abandoned", "Abandoned"]]) {
      seed(fixture({ status }));
      const html = renderSession("session-goal");
      assert.ok(html.includes(label), `${status}: ${html}`);
      assert.match(html, /aria-label="Clear goal"/, status);
      assert.ok(!html.includes("Pause goal"), `${status} offers no pause`);
      assert.ok(!html.includes("Resume goal"), `${status} offers no resume`);
      assert.ok(!html.includes("Edit goal"), `${status} offers no edit`);
      assert.ok(!html.includes("Show goal details"), `${status} offers no details`);
      // A leftover open run from before the close must not expose run controls.
      const withRun = renderPanel(fixture({ status }), false, goalRun({ state: "paused" }));
      assert.ok(withRun.includes(label), `${status} with run: ${withRun}`);
      assert.match(withRun, /aria-label="Clear goal"/, status);
      assert.ok(!withRun.includes("Pause goal"), `${status} with run offers no pause`);
      assert.ok(!withRun.includes("Resume goal"), `${status} with run offers no resume`);
      assert.ok(!withRun.includes("Stop run"), `${status} with run offers no stop`);
    }
  });
});

test("the expanded goal states that the completion evidence is self-reported", async () => {
  await withGoalBar(async ({ renderPanel }) => {
    const html = renderPanel(fixture(), true);
    assert.ok(html.includes(catalogs.en.goalBar.evidenceNote), html);
    assert.match(html, /The model reports its evidence/);
    assert.match(html, /checks that entries are present, not that the work was independently verified/);
    // The expanded view carries the objective, the criteria and the budget.
    assert.ok(html.includes("Ship the persistent goal"), html);
    assert.ok(html.includes("The bar shows the goal after a Goal send"), html);
    assert.ok(html.includes("Max turns"), html);
    assert.ok(html.includes("1,200 tokens") || html.includes("1200 tokens"), html);
  });
});

test("editing a goal sends only goals.update with the revision the user acted on", async () => {
  await withGoalBar(async ({ actions, model }) => {
    const goal = fixture();
    const { calls, deps } = stubDeps(goal);
    const draft = { ...model.goalDraft(goal), objective: "Ship the persistent goal, revised" };
    const outcome = await actions.saveGoalEdit({ goal, draft }, deps);

    assert.equal(outcome.status, "saved");
    assert.deepEqual(calls, [
      [
        "goals.update",
        {
          sessionId: "session-goal",
          expectedRevision: 4,
          objective: "Ship the persistent goal, revised",
        },
      ],
    ]);
  });
});

test("目标与总预算一次写入，由宿主同步运行", async () => {
  await withGoalBar(async ({ actions, model }) => {
    const goal = fixture({ turnsUsed: 2, tokensUsed: 5000 });
    const { calls, deps } = stubDeps(goal);
    const draft = { ...model.goalDraft(goal), objective: "Ship it differently", maxTurns: "8", maxTokens: "24000" };
    const outcome = await actions.saveGoalEdit({ goal, draft }, deps);
    assert.equal(outcome.status, "saved");
    assert.deepEqual(calls, [["goals.update", {
      sessionId: "session-goal", expectedRevision: 4, objective: "Ship it differently", maxTurns: 8, maxTokens: 24000,
    }]]);
  });
});

test("a revision conflict is reported so the bar can ask for a reload", async () => {
  await withGoalBar(async ({ actions, model }) => {
    const goal = fixture();
    const conflict = Object.assign(new Error("goal conflict"), { code: "GOAL_REVISION_CONFLICT" });
    const { calls, deps } = stubDeps(goal, {
      updateGoal: async () => {
        throw conflict;
      },
    });
    const draft = { ...model.goalDraft(goal), objective: "Ship it differently" };
    const outcome = await actions.saveGoalEdit({ goal, draft }, deps);

    assert.equal(outcome.status, "conflict");
    assert.deepEqual(calls, []);
  });
});

test("a draft that changes nothing is not sent", async () => {
  await withGoalBar(async ({ actions, model }) => {
    const goal = fixture();
    const { calls, deps } = stubDeps(goal);
    const outcome = await actions.saveGoalEdit({ goal, draft: model.goalDraft(goal) }, deps);
    assert.equal(outcome.status, "unchanged");
    assert.deepEqual(calls, []);
  });
});

test("pause and clear name the revision and the session", async () => {
  await withGoalBar(async ({ actions }) => {
    const goal = fixture();
    const { calls, deps } = stubDeps(goal);
    await actions.setGoalPaused(goal, true, deps);
    await actions.clearGoal(goal, deps);
    assert.deepEqual(calls, [
      ["goals.setStatus", { sessionId: "session-goal", status: "paused", expectedRevision: 4 }],
      ["goals.clear", "session-goal"],
    ]);
  });
});

test("every goal copy is present in the supported catalogs", async () => {
  await withGoalBar(async ({ model }) => {
    const keys = [
      "region",
      "objective",
      "acceptance",
      "expand",
      "collapse",
      "turns",
      "turnsUsed",
      "tokensUsed",
      "maxTurns",
      "maxTokens",
      "unlimited",
      "usage",
      "evidenceNote",
      "pause",
      "resume",
      "edit",
      "editRegion",
      "save",
      "cancel",
      "editHint",
      "clear",
      "clearConfirm",
      "clearConfirmAction",
      "reload",
      ...model.GOAL_ERROR_MESSAGE_KEYS.map((key) => key.replace(/^goalBar\./, "")),
      ...Object.values(model.GOAL_STATUS_LABEL_KEYS).map((key) => key.replace(/^goalBar\./, "")),
    ];
    const flatten = (value, prefix = "") =>
      Object.entries(value).flatMap(([key, entry]) =>
        entry && typeof entry === "object" ? flatten(entry, `${prefix}${key}.`) : [`${prefix}${key}`],
      );
    for (const [locale, catalog] of Object.entries(catalogs)) {
      const present = new Set(flatten(catalog.goalBar));
      for (const key of keys) {
        assert.ok(present.has(key), `${locale} is missing goalBar.${key}`);
      }
    }
    assert.match(catalogs.en.goalBar.evidenceNote, /The model reports its evidence.*not that the work was independently verified/);
    assert.match(catalogs["zh-CN"].goalBar.evidenceNote, /完成证据由模型报告.*不代表已独立验证/);
  });
});

test("a LAN reconnect can replace a deleted goal with a newer goal at revision one", async () => {
  await withGoalBar(async ({ goalSupersedes }) => {
    const old = fixture({ revision: 9 });
    const fresh = fixture({ revision: 1, createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z" });
    assert.equal(goalSupersedes(old, fresh), true);
    assert.equal(goalSupersedes(fresh, old), false);
    assert.equal(goalSupersedes(fresh, { ...fresh, updatedAt: old.updatedAt }), false);
  });
});
