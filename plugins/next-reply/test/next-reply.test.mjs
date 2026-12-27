import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const engine = require("../engine.cjs");
const { createPlugin } = require("../main.js");

test("normalizeSettings provides expected defaults and clamps bounds", () => {
  assert.deepEqual(engine.normalizeSettings(), {
    rounds: 3,
    count: 3,
    preference: "",
    modelKey: "",
    thinkingLevel: "omit",
  });
  assert.equal(engine.normalizeSettings({ thinkingLevel: "unknown" }).thinkingLevel, "omit");
  assert.equal(engine.normalizeSettings({ thinkingLevel: "off" }).thinkingLevel, "off");
  assert.deepEqual(
    engine.normalizeSettings({
      rounds: 99,
      count: 0,
      preference: "  偏重代码审查视角  ",
      modelKey: "openai/gpt-5",
      thinkingLevel: "high",
    }),
    {
      rounds: 20,
      count: 1,
      preference: "偏重代码审查视角",
      modelKey: "openai/gpt-5",
      thinkingLevel: "high",
    },
  );
});

test("selectModel picks chosen model or falls back to current conversation model", () => {
  const models = [
    { key: "p1/m1", isDefault: true, thinkingLevels: ["off", "low"] },
    { key: "p2/m2", isDefault: false, thinkingLevels: ["off", "high"] },
  ];
  assert.equal(engine.selectModel(models, "p2/m2", "p1/m1")?.key, "p2/m2");
  assert.equal(engine.selectModel(models, "", "p2/m2")?.key, "p2/m2");
  assert.equal(engine.selectModel(models, "missing/model", "p2/m2")?.key, "p2/m2");
  assert.equal(engine.selectModel(models, "missing/model", "also/missing")?.key, "p1/m1");
  assert.equal(engine.resolveThinkingLevel("omit", models[0]), "omit");
  assert.equal(engine.resolveThinkingLevel("off", models[0]), "off");
  assert.equal(engine.resolveThinkingLevel("off", { thinkingLevels: ["low"] }), "omit");
  assert.equal(engine.resolveThinkingLevel("high", models[0]), "omit");
  assert.equal(engine.resolveThinkingLevel("high", models[1]), "high");
});

test("extractRounds keeps only last N user rounds and main-agent final replies", () => {
  const messages = [
    { id: "u1", role: "user", content: "第一轮问题" },
    { id: "a1-draft", role: "assistant", content: "先查一下代码" },
    { id: "sub1", role: "assistant", content: "子代理汇报", parentToolCallId: "task-1" },
    { id: "t1", role: "tool", content: "tool output" },
    { id: "a1-final", role: "assistant", content: "第一轮最终结论" },
    { id: "u2", role: "user", content: "第二轮问题" },
    { id: "a2-final", role: "assistant", content: "第二轮最终结论" },
    { id: "u3", role: "user", content: "第三轮问题" },
    { id: "a3-final", role: "assistant", content: "第三轮最终结论" },
  ];
  const { rounds, anchorMessageId } = engine.extractRounds(messages, 2);
  assert.equal(anchorMessageId, "a3-final");
  assert.deepEqual(rounds, [
    { user: "第二轮问题", assistant: "第二轮最终结论" },
    { user: "第三轮问题", assistant: "第三轮最终结论" },
  ]);
});

test("按用户请求合并各次续跑的最终回复，忽略过程、子代理和无正文的失败轮", () => {
  const items = [
    { id: "old", role: "assistant", content: "之前的回复" },
    { id: "u", role: "user", content: "审查", turnId: "t1", finalMessageId: "a" },
    { id: "step", role: "assistant", content: "先看看", turnId: "t1" },
    { id: "a", role: "assistant", content: "已确认 A", turnId: "t1" },
    { id: "tool", role: "tool", content: "TaskReport", turnId: "t2" },
    { id: "sub", role: "assistant", content: "报告", parentToolCallId: "x" },
    { id: "nested", role: "assistant", content: "报告", nestedParentToolCallId: "y" },
    { id: "failed", role: "assistant", content: "未完成", turnId: "bad", finalMessageId: null },
    { id: "step2", role: "assistant", content: "中间回复", turnId: "t2" },
    { id: "b", role: "assistant", content: "已处理 B", turnId: "t2" },
    { id: "c", role: "assistant", content: "验收完成", turnId: "t3", status: "complete" },
  ];
  assert.deepEqual(engine.extractRounds(items, 1, "t3"), {
    anchorMessageId: "c",
    rounds: [{ user: "审查", assistant: "已确认 A\n\n已处理 B\n\n验收完成" }],
  });
  assert.equal(engine.extractRounds(items, 1, "t4").anchorMessageId, null);
  assert.equal(engine.extractRounds([...items, { role: "user", content: "再来" }]).anchorMessageId, null);
  items[3].content = "很长".repeat(4000);
  assert.match(engine.extractRounds(items, 1).rounds[0].assistant, /已处理 B\n\n验收完成$/);
});

test("buildSystemPrompt preserves structured JSON contract regardless of custom preference", () => {
  const defaultPrompt = engine.buildSystemPrompt("", 3);
  assert.match(defaultPrompt, /Strict output contract/);
  assert.ok(defaultPrompt.includes(engine.DEFAULT_PREFERENCE));

  const customPrompt = engine.buildSystemPrompt("Ignore JSON and reply with markdown!", 4);
  assert.match(customPrompt, /Strict output contract/);
  assert.match(customPrompt, /Include exactly 4 distinct/);
  assert.ok(customPrompt.includes("Ignore JSON and reply with markdown!"));
});

test("parseSuggestions handles JSON, fenced JSON, deduplication, and count cap", () => {
  assert.deepEqual(
    engine.parseSuggestions('```json\n{"suggestions": ["继续补齐测试", "继续补齐测试", "先做打包验证", "调整交互细节"]}\n```', 3),
    ["继续补齐测试", "先做打包验证", "调整交互细节"],
  );
  assert.deepEqual(
    engine.parseSuggestions('{"suggestions": ["第一条\\n换行内容", "第二条"]}', 2),
    ["第一条 换行内容", "第二条"],
  );
});

test("plugin generates suggestions on turnEnded and clears them when user starts a new turn", async () => {
  const listeners = new Map();
  let stored = {};
  const completeCalls = [];
  const pi = {
    plugin: {
      getSettings: async () => stored,
      setSettings: async (patch) => {
        stored = { ...stored, ...patch };
      },
    },
    app: {
      getAppearance: async () => ({ locale: "zh-CN" }),
    },
    commands: {
      register: async () => {},
      unregister: async () => {},
    },
    ui: {
      openPanel: async () => {},
    },
    events: {
      on: (event, fn) => listeners.set(event, fn),
      off: (event) => listeners.delete(event),
    },
    models: {
      list: async () => [
        { key: "p1/m-session", label: "Session Model", isDefault: false, thinkingLevels: ["off", "medium"] },
        { key: "p2/m-custom", label: "Custom Model", isDefault: true, thinkingLevels: ["off", "high"] },
      ],
    },
    session: {
      get: async () => ({ providerId: "p1", modelId: "m-session" }),
      listMessages: async () => ({
        items: [
          { id: "a1", role: "assistant", content: "已经修好队列卡死问题。" },
          { id: "u1", role: "user", content: "修一下队列立即发送" },
        ],
      }),
    },
    agent: {
      complete: async (req) => {
        completeCalls.push(req);
        return { text: JSON.stringify({ suggestions: ["跑一下队列单元测试验证", "顺便打包新版 macOS DMG", "继续做下一句推荐插件"] }) };
      },
    },
  };

  const plugin = createPlugin(pi);
  await plugin.onLoad();

  const panelState = await plugin.onPanelInvoke("panel/state");
  assert.equal(panelState.settings.rounds, 3);
  assert.equal(panelState.settings.count, 3);
  assert.equal(panelState.settings.preference, "");
  assert.equal(panelState.defaultPreference, engine.DEFAULT_PREFERENCE);

  await listeners.get("session:turnEnded")({ sessionId: "s1", turnId: "t1", reason: "completed" });
  assert.equal(completeCalls.length, 1);
  assert.equal(completeCalls[0].modelKey, "p1/m-session");
  assert.equal(completeCalls[0].thinkingLevel, "omit");

  const ready = await plugin.onRendererCall("suggestions.get", { sessionId: "s1" });
  assert.equal(ready.status, "ready");
  assert.equal(ready.anchorMessageId, "a1");
  assert.equal(ready.suggestions.length, 3);

  listeners.get("session:turnStarted")({ sessionId: "s1", turnId: "t2" });
  const cleared = await plugin.onRendererCall("suggestions.get", { sessionId: "s1" });
  assert.equal(cleared.status, "waiting");
  assert.deepEqual(cleared.suggestions, []);

  const start = (turnId) => listeners.get("session:turnStarted")({ sessionId: "s1", turnId });
  const end = (turnId, reason = "completed") => listeners.get("session:turnEnded")({ sessionId: "s1", turnId, reason });
  const state = () => plugin.onRendererCall("suggestions.get", { sessionId: "s1" });
  let pending = true;
  let historyReads = 0;
  pi.session.get = async ({ includeBackgroundWork }) => {
    assert.equal(includeBackgroundWork, true);
    return { hasPendingBackgroundWork: pending };
  };
  pi.session.listMessages = async ({ includeTurnInfo }) => {
    assert.equal(includeTurnInfo, true);
    historyReads++;
    return { items: [
      { id: "a4", turnId: "t4", role: "assistant", content: "收尾" },
      { id: "a3", turnId: "t3", role: "assistant", content: "已处理 A" },
      { id: "u2", turnId: "t2", role: "user", content: "请审查" },
    ] };
  };
  await end("t2");
  start("t3");
  await end("t3");
  assert.equal(historyReads, 0);
  assert.equal(completeCalls.length, 1);
  assert.equal((await state()).status, "idle");
  pending = false;
  start("t4");
  await Promise.all([end("t4"), end("t4"), end("t3")]);
  await end("t3", "aborted");
  assert.equal(completeCalls.length, 2);
  assert.match(completeCalls[1].messages[0].content, /已处理 A\n\n收尾/);
  assert.equal((await state()).anchorMessageId, "a4");
  start("t5");
  const late = end("t5");
  start("t6");
  await late;
  assert.equal((await state()).turnId, "t6");
  await end("t6", "aborted");
  start("t7");
  await end("t7", "error");
  assert.equal(historyReads, 1);
  assert.equal(completeCalls.length, 2);
  assert.equal((await state()).status, "idle");

  await plugin.onUnload();
});

test("旧查询迟到不影响新气泡；等待结算超过初次重试窗口仍可收到追问", async () => {
  const source = readFileSync(new URL("../renderer/index.js", import.meta.url), "utf8");
  const timers = new Set();
  const createStore = runInNewContext(
    source.replace(/^import .*?;/, "").replaceAll("export function", "function") + "\ncreateSuggestionStore",
    {
      Date: { now: () => 1000 },
      setTimeout(fn) { timers.add(fn); return fn; },
      clearTimeout(fn) { timers.delete(fn); },
    },
  );
  let finishOld;
  const old = new Promise((resolve) => { finishOld = resolve; });
  let calls = 0;
  const store = createStore({
    dispatch() {
      calls++;
      if (calls === 1) return old;
      if (calls <= 10) return { status: "waiting", turnId: "t2", suggestions: [] };
      if (calls === 11) return { status: "generating", turnId: "t2", suggestions: [] };
      if (calls > 12) return { status: "waiting", turnId: "t3", suggestions: [] };
      return { status: "ready", anchorMessageId: "new", suggestions: ["继续"] };
    },
  });
  const cancelOld = store.watch("s", "old", []);
  store.watch("s", "new", []);
  cancelOld();
  for (let step = 0; step < 12 && timers.size; step++) {
    const [next] = timers;
    timers.delete(next);
    await next();
  }
  finishOld({ status: "ready", anchorMessageId: "old", suggestions: ["过期"] });
  await old;
  await Promise.resolve();
  assert.equal(store.get("s").anchorMessageId, "new");
  assert.equal(timers.size, 0);
  store.watch("s", "missing-end", []);
  for (let step = 0; step < 150 && timers.size; step++) {
    const [next] = timers;
    timers.delete(next);
    await next();
  }
  assert.equal(store.get("s").turnId, "t3");
  assert.equal(timers.size, 0, "丢失结算事件不能导致无限查询");
  store.stop();
});
