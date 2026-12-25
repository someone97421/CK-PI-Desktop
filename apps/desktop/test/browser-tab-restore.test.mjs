import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as workPanelResize from "../src/lib/work-panel-resize.ts";
import * as projectPluginViewCarry from "../src/lib/project-plugin-view-carry.ts";
import * as workPanelTabs from "../src/lib/work-panel-tabs.ts";
import * as sideChat from "../src/lib/side-chat.ts";
import * as projectFileManagerTab from "../src/lib/project-file-manager-tab.ts";

const { outputText } = ts.transpileModule(readFileSync(new URL("../src/stores/slices/work-panel-slice.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const closedBrowserTabs = [];
const imports = {
  "../../lib/project-file-manager-tab": projectFileManagerTab,
  "../../lib/side-chat": sideChat,
  "../../lib/api": {
    api: {
      pluginViewClose: async (_pluginId, _viewId, options) => {
        closedBrowserTabs.push(options);
      },
    },
  },
  "../../lib/remote-session-safety": { isRemoteSession: () => false },
  "../../lib/work-panel-tabs": workPanelTabs,
  "../../lib/project-plugin-view-carry": projectPluginViewCarry,
  "../../lib/work-panel-resize": workPanelResize,
};
const module = { exports: {} };
new Function("require", "exports", "module", outputText)((id) => {
  assert.ok(Object.hasOwn(imports, id), `Unexpected import: ${id}`);
  return imports[id];
}, module.exports, module);

function store() {
  let state = {
    activeSessionId: "A", sessions: [], pluginViews: [], workPanelOpen: false,
    workPanelTabs: [], activeWorkPanelTabId: null, workPanelFileRequest: null,
    workPanelContexts: {},
    fileManagerProjects: new Set(), fileManagerTabReceipts: {},
    sideChats: {}, sideChatTranscripts: {},
  };
  const get = () => state;
  const set = (value) => { state = { ...state, ...(typeof value === "function" ? value(state) : value) }; };
  Object.assign(state, module.exports.createWorkPanelSlice({ get, set, isSessionSelectionPending: () => false }));
  return { get, set };
}
const page = (sessionId, tabId, title) => ({ sessionId, tabId, title, url: `https://fixture.invalid/${title}`, isLoading: false, canGoBack: false, canGoForward: false });

test("renderer recovery restores owned Browser tabs without opening a collapsed panel", () => {
  const { get } = store();
  get().restoreBrowserWorkPanelTabs("A", [page("A", "a", "A"), page("B", "b", "B")]);
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), ["a"]);
  assert.equal(get().activeWorkPanelTabId, "a");
  assert.equal(get().workPanelOpen, false);
  get().openWorkPanel();
  assert.equal(get().workPanelOpen, true);
  get().collapseWorkPanel();
  assert.equal(get().workPanelContexts.A.tabs[0].id, "a");
});

test("background restore and navigation events only update the owning context", () => {
  const { get } = store();
  get().restoreBrowserWorkPanelTabs("B", [page("B", "b", "B")]);
  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().workPanelOpen, false);
  get().updateBrowserWorkPanelTab(page("B", "b", "Updated B"));
  assert.equal(get().workPanelContexts.B.tabs[0].label, "Updated B");
  assert.deepEqual(get().workPanelTabs, []);
});

test("renderer recovery does not duplicate tabs or replace a user-selected resource", () => {
  const { get } = store();
  get().openWorkPanelTab(workPanelTabs.toolWorkPanelTab("review"));
  get().restoreBrowserWorkPanelTabs("A", [page("A", "a", "A")]);
  get().restoreBrowserWorkPanelTabs("A", [page("A", "a", "Old A")]);
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), ["review", "a"]);
  assert.equal(get().activeWorkPanelTabId, "review");
  assert.equal(get().workPanelTabs[1].label, "A");
  get().closeWorkPanelTab("a");
  assert.deepEqual(get().workPanelTabs.map((tab) => tab.id), ["review"]);
});

test("仅在明确关闭会话级插件标签时通知所属实例，切换和折叠不释放", () => {
  closedBrowserTabs.length = 0;
  const { get, set } = store();
  const scoped = workPanelTabs.pluginWorkPanelTab("local.test", "window");
  const shared = workPanelTabs.pluginWorkPanelTab("local.test", "shared");
  set({ pluginViews: [{ ref: scoped.resource, scope: "session" }, { ref: shared.resource, scope: "project" }] });
  get().openWorkPanelTab(scoped);
  get().openWorkPanelTab(shared);
  get().collapseWorkPanel();
  assert.deepEqual(closedBrowserTabs, []);
  get().closeWorkPanelTab(scoped.id);
  get().closeAllWorkPanelTabs();
  assert.deepEqual(closedBrowserTabs, [{ sessionId: "A", tabId: scoped.id }]);
});

test("bulk tab closing retains the target and releases Browser resources", () => {
  closedBrowserTabs.length = 0;
  const { get, set } = store();
  const browserA = workPanelTabs.browserPluginTab("https://a.example");
  const browserB = workPanelTabs.browserPluginTab("https://b.example");
  const review = workPanelTabs.toolWorkPanelTab("review");
  const file = workPanelTabs.fileWorkPanelTab("src/App.tsx");
  const side = sideChat.sideChatWorkPanelTab("child");
  const otherSide = sideChat.sideChatWorkPanelTab("other-child");
  set({
    workPanelOpen: true,
    workPanelTabs: [browserA, review, browserB, file, side],
    activeWorkPanelTabId: file.id,
    sideChats: { child: { sessionId: "child" }, "other-child": { sessionId: "other-child" } },
    sideChatTranscripts: { child: [], "other-child": [] },
  });

  get().closeOtherWorkPanelTabs(review.id);

  assert.deepEqual(get().workPanelTabs, [review]);
  assert.equal(get().activeWorkPanelTabId, review.id);
  assert.equal(get().workPanelContexts.A.open, true);
  assert.deepEqual(get().workPanelContexts.A.tabs, [review]);
  assert.deepEqual(Object.keys(get().sideChats), ["other-child"]);
  assert.deepEqual(Object.keys(get().sideChatTranscripts), ["other-child"]);
  assert.deepEqual(closedBrowserTabs, [
    { sessionId: "A", tabId: browserA.id },
    { sessionId: "A", tabId: browserB.id },
  ]);

  const remainingBrowser = workPanelTabs.browserPluginTab("https://remaining.example");
  set({
    workPanelTabs: [review, remainingBrowser, otherSide],
    activeWorkPanelTabId: remainingBrowser.id,
  });
  get().closeAllWorkPanelTabs();

  assert.deepEqual(get().workPanelTabs, []);
  assert.equal(get().activeWorkPanelTabId, null);
  assert.equal(get().workPanelOpen, false);
  assert.equal(get().workPanelContexts.A.open, false);
  assert.equal(get().workPanelWidth, 420);
  assert.equal(get().workPanelFileRequest, null);
  assert.deepEqual(get().workPanelContexts.A.tabs, []);
  assert.deepEqual(get().sideChats, {});
  assert.deepEqual(get().sideChatTranscripts, {});
  assert.deepEqual(closedBrowserTabs[2], {
    sessionId: "A",
    tabId: remainingBrowser.id,
  });
});
