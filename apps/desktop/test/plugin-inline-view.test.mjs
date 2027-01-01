import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";
import { registerPluginInlineViewIpc } from "../electron/main/ipc/plugin-inline-view-ipc.ts";
import { inlineTurnTools } from "../src/lib/inline-turn-tools.ts";

const target = { pluginId: "demo", viewId: "card", slot: "chat.turn" };
const context = { sessionId: "session", turnId: "turn" };
const toolName = "plugin_demo_lookup";

function setup() {
  const handlers = new Map();
  const permissions = new Set(["ui.view", "agent.tool.register"]);
  const inlineViews = [{ id: "card", slot: "chat.turn" }, { id: "watch", slot: "subagent.supervision" }];
  const loaded = { permissions, manifest: { id: "demo", contributes: { inlineViews } } };
  const calls = [];
  const plugins = {
    getLoaded: (id) => id === "demo" ? loaded : undefined,
    listLoaded: () => [loaded],
    getTools: () => [{ pluginId: "demo", fullName: toolName }, { pluginId: "demo.lookup", fullName: `${toolName}_other` }],
    invokePanelBridge: async (...args) => { calls.push(args); return null; },
  };
  registerPluginInlineViewIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, plugins,
    pluginActiveInProject: () => true, currentWorkspacePath: () => null, getUpdaterLocale: () => "zh-CN",
  });
  return { permissions, calls, plugins, list: handlers.get(IPC.invoke.pluginInlineViews), invoke: handlers.get(IPC.invoke.pluginInlineView) };
}

test("轮次和监督视图分别校验权限，轮次只传持久标识与宿主语言", async () => {
  const { permissions, calls, list, invoke } = setup();
  assert.deepEqual(await list(), [{ ...target, toolNames: [toolName] }]);
  const watch = { pluginId: "demo", viewId: "watch", slot: "subagent.supervision" };
  assert.equal(await invoke({ ...watch, context }), null);
  await invoke({ ...target, context: { ...context, toolArgs: "private", toolResult: "private" } });
  assert.deepEqual(calls, [["demo", "inline.render", { viewId: "card", context: { ...context, locale: "zh-CN" } }]]);
  await assert.rejects(invoke({ ...target, context: { sessionId: "session" } }), /Invalid/);
  await assert.rejects(invoke({ ...target, context: { ...context, sessionId: "remote:other" } }), /Invalid/);
  permissions.delete("agent.tool.register");
  permissions.add("desktop.control");
  assert.deepEqual(await list(), [watch]);
  await assert.rejects(invoke({ ...target, context, action: "confirm" }), /unavailable/);
  permissions.delete("ui.view");
  assert.deepEqual(await list(), []);
});

test("同卡片操作防重，失败释放锁，其他轮次互不阻塞", async () => {
  const { plugins, invoke } = setup();
  const request = { ...target, context, action: "confirm" };
  const pending = Promise.withResolvers();
  plugins.invokePanelBridge = async (_id, channel, payload) => {
    assert.equal(channel, "inline.action");
    assert.equal(payload.action, "confirm");
    return payload.context.turnId === context.turnId ? pending.promise : null;
  };
  const first = invoke(request);
  await assert.rejects(invoke(request), /already in progress/);
  assert.equal(await invoke({ ...request, context: { ...context, turnId: "second" } }), null);
  pending.reject(new Error("cancelled"));
  await assert.rejects(first, /cancelled/);
  plugins.invokePanelBridge = async () => ({ kind: "text", text: "ok" });
  assert.equal((await invoke(request)).text, "ok");
});

function renderer(path, modules) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { fileName: path, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => modules[name] ?? {});
  return exports;
}

test("历史工具按持久轮次去重，仅挂载完整工具名匹配的视图；刷新按插件、会话和轮次隔离", async () => {
  assert.ok(IPC.event.pluginInlineViewChanged && IPC_WHITELIST.has(IPC.event.pluginInlineViewChanged));
  const tool = { role: "tool", toolName, turnId: "turn", id: "message", content: "private", toolStatus: "running" };
  const finished = { ...tool, toolStatus: "success", taskId: "different" };
  const turns = inlineTurnTools([tool, { ...finished, id: "another" }, { ...tool, turnId: undefined },
    { ...tool, toolName: "Read" }, { ...tool, turnId: "nested", parentToolCallId: "parent" }]);
  assert.deepEqual(turns, [{ turnId: "turn", completedByTool: new Map([[toolName, 1]]) }]);
  assert.deepEqual(inlineTurnTools([{ ...finished, turnId: undefined, taskId: "turn" }]), turns);
  let emit, unsubscribe;
  const noop = () => {};
  const store = renderer("../src/lib/plugin-inline-views.ts", {
    react: { useSyncExternalStore(subscribe, read) { unsubscribe ??= subscribe(noop); return read(); } },
    "../stores/app-store": { useAppStore: { subscribe: () => noop } },
    "./api": { api: {
      onPluginChanged: () => noop,
      onPluginInlineViewChanged(listener) { emit = listener; return () => { emit = undefined; }; },
      listPluginInlineViews: async () => [
        { ...target, toolNames: [toolName] },
        { ...target, pluginId: "other", toolNames: [`${toolName}_other`] },
      ],
    } },
  });
  store.usePluginInlineViews();
  await Promise.resolve();
  const jsx = (type, props) => ({ type, props });
  const { PluginInlineSlot } = renderer("../src/components/PluginInlineSlot.tsx", {
    "../lib/plugin-inline-views": store, "react/jsx-runtime": { jsx, jsxs: jsx },
  });
  const slots = tools => PluginInlineSlot({ slot: "chat.turn", context, completedByTool: tools[0].completedByTool })
    .props.children.flat().filter(Boolean).map(node => [node.props.view.pluginId, node.props.completed]);
  assert.deepEqual(slots(inlineTurnTools([tool])), [["demo", 0]]);
  assert.deepEqual(slots(turns), [["demo", 1]]);
  assert.deepEqual(slots(inlineTurnTools([finished, { ...finished, id: "another" }])), [["demo", 2]]);
  let refreshes = 0;
  const off = store.subscribeInlineTurn("demo", "session", "turn", () => refreshes++);
  const catalog = store.usePluginInlineViews();
  emit({ pluginId: "other", ...context });
  emit({ pluginId: "demo", ...context, sessionId: "other" });
  emit({ pluginId: "demo", ...context, turnId: "other" });
  assert.equal(refreshes, 0);
  assert.equal(store.usePluginInlineViews(), catalog);
  await Promise.resolve();
  assert.equal(store.usePluginInlineViews(), catalog);
  emit({ pluginId: "demo", ...context });
  emit({ pluginId: "demo", sessionId: "session" });
  off();
  emit({ pluginId: "demo", ...context });
  assert.equal(refreshes, 2);
  unsubscribe();
  assert.equal(emit, undefined);
});
