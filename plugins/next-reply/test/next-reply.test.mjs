import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../engine.cjs");
const { createPlugin } = require("../main.js");

test("normalizeSettings provides expected defaults and clamps bounds", () => {
  assert.deepEqual(engine.normalizeSettings(), {
    rounds: 3,
    count: 3,
    preference: "",
    modelKey: "",
    thinkingLevel: "off",
  });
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
  assert.equal(engine.resolveThinkingLevel("high", models[0]), "off");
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

  const ready = await plugin.onRendererCall("suggestions.get", { sessionId: "s1" });
  assert.equal(ready.status, "ready");
  assert.equal(ready.anchorMessageId, "a1");
  assert.equal(ready.suggestions.length, 3);

  listeners.get("session:turnStarted")({ sessionId: "s1", turnId: "t2" });
  const cleared = await plugin.onRendererCall("suggestions.get", { sessionId: "s1" });
  assert.equal(cleared.status, "idle");
  assert.deepEqual(cleared.suggestions, []);

  await plugin.onUnload();
});
