import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  createWorkPanelSlice,
  switchWorkPanelSession,
} = await import("../src/stores/slices/work-panel-slice.ts");
const {
  fileWorkPanelTab,
  pluginWorkPanelTab,
  toolWorkPanelTab,
} = await import("../src/lib/work-panel-tabs.ts");
const { TERMINAL_VIEW, hasTerminalSession } = await import("../shared/terminal-view.ts");
const terminal = pluginWorkPanelTab(TERMINAL_VIEW.pluginId, TERMINAL_VIEW.viewId);

const projectView = {
  pluginId: "example",
  viewId: "panel",
  ref: "example/panel",
  title: "Panel",
  pluginName: "Example",
  order: 0,
  placement: "workPanel",
  scope: "project",
};
const projectTab = pluginWorkPanelTab(projectView.pluginId, projectView.viewId);
const sessionView = {
  ...projectView,
  viewId: "session-panel",
  ref: "example/session-panel",
  title: "Session Panel",
  scope: "session",
};
const sessionTab = pluginWorkPanelTab(sessionView.pluginId, sessionView.viewId);

function setup(overrides = {}) {
  let state = {
    activeSessionId: "A",
    sessions: [
      { id: "A", projectPath: "/project" },
      { id: "B", projectPath: "/project" },
      { id: "D", projectPath: "/other" },
    ],
    sessionSort: "recent",
    workPanelOpen: false,
    workPanelWidth: 420,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelFileRequest: null,
    workPanelContexts: {},
    pluginViews: [],
    fileManagerTabReceipts: {},
    fileManagerProjects: new Set(),
    ...overrides,
  };
  const get = () => state;
  const set = (patch) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  };
  Object.assign(state, createWorkPanelSlice({ get, set, isSessionSelectionPending: () => false }));
  const select = (id) => {
    set({
      ...switchWorkPanelSession(state, id),
      activeSessionId: id,
    });
  };
  return { get, set, select };
}

test("仅实际存在终端会话的成功结果补入口", () => {
  assert.ok(hasTerminalSession({ ok: true, sessionId: "pty-1" }));
  assert.ok(hasTerminalSession({ ok: true, sessions: [{ id: "pty-1" }] }));
  for (const result of [null, { ok: false, sessionId: "pty-1" }, { ok: true, sessions: [] },
    { ok: true, sessionId: "pty-1", closed: true }, { ok: true, sessionId: "*", closed: 0 }, { ok: true, settings: {} }]) {
    assert.equal(hasTerminalSession(result), false);
  }
});

test("助手使用终端只补一个标签，收起时不展开，打开时不切走当前文件", () => {
  const { get } = setup({ workPanelRevealNonce: 0 });
  get().openWorkPanelTabForSession("A", terminal, "background");
  get().openWorkPanelTabForSession("A", terminal, "background");
  assert.deepEqual(get().workPanelTabs, [terminal]);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelRevealNonce, 0);
  get().openWorkPanel();
  assert.equal(get().activeWorkPanelTabId, terminal.id);
  get().closeWorkPanelTab(terminal.id);
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTab(file);
  const { workPanelFileRequest, workPanelRevealNonce } = get();
  get().openWorkPanelTabForSession("A", terminal, "background");
  assert.deepEqual(get().workPanelTabs, [file, terminal]);
  assert.equal(get().activeWorkPanelTabId, file.id);
  assert.equal(get().workPanelFileRequest, workPanelFileRequest);
  assert.equal(get().workPanelRevealNonce, workPanelRevealNonce);
});

test("后台终端归调用方会话，切回时仍收起，不给远程主机会话添加本机入口", () => {
  const { get, select } = setup();
  get().openWorkPanelTabForSession("B", terminal, "background");
  get().openWorkPanelTabForSession("remote:other", terminal, "background");
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().workPanelContexts["remote:other"], undefined);
  select("B");
  assert.deepEqual(get().workPanelTabs, [terminal]);
  assert.equal(get().workPanelOpen, false);
});

test("closing the final tab collapses the panel and keeps the width preference", () => {
  const { get } = setup();
  const review = toolWorkPanelTab("review");
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTab(review);
  get().openWorkPanelTab(file);

  get().closeWorkPanelTab(file.id);
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, [review]);

  get().closeWorkPanelTab(review.id);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().activeWorkPanelTabId, null);
  assert.equal(get().workPanelWidth, 420);

  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, []);
  get().openNewWorkPanelTab();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelTabs.length, 1);
  assert.equal(get().workPanelTabs[0].kind, "new");
});

test("missing-tab close and close-other keep an open panel open; close-all collapses", () => {
  const { get } = setup();
  get().openWorkPanel();
  get().closeWorkPanelTab("missing");
  assert.equal(get().workPanelOpen, true, "closing a missing tab on an open empty panel must not collapse it");

  const review = toolWorkPanelTab("review");
  const first = fileWorkPanelTab("src/App.tsx");
  const second = fileWorkPanelTab("src/main.tsx");
  get().openWorkPanelTab(review);
  get().openWorkPanelTab(first);
  get().openWorkPanelTab(second);
  get().closeOtherWorkPanelTabs(first.id);
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, [first]);

  get().closeAllWorkPanelTabs();
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().activeWorkPanelTabId, null);
  assert.equal(get().workPanelWidth, 420);
});

test("a final-tab collapse survives A to B to A with an outgoing project view", () => {
  const { get, select } = setup({ pluginViews: [projectView] });
  const review = toolWorkPanelTab("review");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("B", projectTab);

  get().closeWorkPanelTab(review.id);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [projectTab]);

  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelContexts.A.tabs, []);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().workPanelContexts.B.open, true);
  assert.deepEqual(get().workPanelContexts.B.tabs, [projectTab]);
});

test("a close-all collapse survives A to B to A with an outgoing project view", () => {
  const { get, select } = setup({ pluginViews: [projectView] });
  const review = toolWorkPanelTab("review");
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("A", file);
  get().openWorkPanelTabForSession("B", projectTab);

  get().closeAllWorkPanelTabs();
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [projectTab]);

  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelContexts.A.tabs, []);
  assert.deepEqual(get().workPanelTabs, []);
});

test("explicit reopen and a new tab recover the collapsed session and project continuity", () => {
  const { get, select } = setup({ pluginViews: [projectView] });
  const review = toolWorkPanelTab("review");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("B", projectTab);
  get().closeWorkPanelTab(review.id);
  select("B");
  select("A");
  assert.equal(get().workPanelOpen, false);

  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelTabs, []);

  get().openNewWorkPanelTab();
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelTabs.length, 1);
  assert.equal(get().workPanelTabs[0].kind, "new");
  const newTabId = get().workPanelTabs[0].id;

  select("B");
  select("A");
  assert.equal(get().workPanelOpen, true);
  assert.ok(get().workPanelTabs.some((tab) => tab.id === newTabId));
  assert.ok(get().workPanelTabs.some((tab) => tab.id === projectTab.id));
  assert.equal(get().activeWorkPanelTabId, projectTab.id);
});

test("session-scoped and other-project views do not reopen a dismissed destination", () => {
  const { get, select } = setup({ pluginViews: [projectView, sessionView] });
  const review = toolWorkPanelTab("review");
  get().openWorkPanelTabForSession("A", review);
  get().openWorkPanelTabForSession("B", sessionTab);
  get().closeWorkPanelTab(review.id);
  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [sessionTab]);
  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.deepEqual(get().workPanelTabs, []);

  get().openWorkPanelTabForSession("D", projectTab);
  select("D");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [projectTab]);
  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.deepEqual(get().workPanelTabs, []);
});

test("collapsing one session does not affect another session's retained panel", () => {
  const { get, select } = setup();
  const review = toolWorkPanelTab("review");
  const file = fileWorkPanelTab("src/App.tsx");
  get().openWorkPanelTab(review);
  get().openWorkPanelTabForSession("B", file);
  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [file]);

  select("A");
  assert.equal(get().workPanelOpen, true);
  get().closeWorkPanelTab(review.id);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.equal(get().workPanelContexts.B.open, true);

  select("B");
  assert.equal(get().workPanelOpen, true);
  assert.deepEqual(get().workPanelTabs, [file]);

  select("A");
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.deepEqual(get().workPanelTabs, []);

  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  get().openNewWorkPanelTab();
  select("B");
  select("A");
  assert.equal(get().workPanelOpen, true);
  assert.equal(get().workPanelTabs.length, 1);
  assert.equal(get().workPanelTabs[0].kind, "new");
});
