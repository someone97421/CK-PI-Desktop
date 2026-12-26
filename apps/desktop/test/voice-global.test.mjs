import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const compile = async name => ts.transpileModule(await readFile(new URL(`../src/features/chat/composer/${name}.ts`, import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const controller = await compile("voice-global");
const delivery = await compile("voice-delivery");
const flush = () => new Promise(setImmediate);

function mount() {
  const sent = [], states = [], events = [];
  let command, resolveImages;
  const pages = new Promise(resolve => { resolveImages = resolve; });
  const row = { dataset: { sidebarSessionRow: "b" }, removeAttribute() {}, setAttribute() {} };
  const window = {
    piDesktop: { voicePointing: {
      updateFloat: view => {
        if (view) assert.equal(view.theme, "light");
        states.push(view?.phase ?? null);
      }, onGlobalCommand: fn => { command = fn; }, onRecorderCommand() {},
    } },
    dispatchEvent: event => { events.push(event.type); return true; }, addEventListener() {},
  };
  const state = {
    sessions: ["a", "b"].map(id => ({ id, title: id, providerId: "p", modelId: "m" })),
    activeSessionId: "a", providers: [{ id: "p", models: [{ id: "m" }] }],
    selectSession: async id => { state.activeSessionId = id; },
    sendPrompt: async (...args) => { sent.push(args); return true; },
  };
  const modules = {
    i18next: { default: { language: "zh" } },
    "@pi-desktop/shared": { serializeInlineComposerFileReferences: text => text },
    "../../../stores/app-store": { useAppStore: { getState: () => state, setState: patch => Object.assign(state, patch) } },
    "../../../lib/composer-draft-cache": {
      readComposerDraft: () => ({ text: events.includes("pi-desktop:snapshot-draft") ? "原草稿" : "旧缓存", fileReferences: [{ name: "old" }] }),
      writeComposerDraft() {}, draftFileReference: ref => ref,
    },
    "../../../lib/remote-session-safety": { sessionAllows: () => true },
    "../../../lib/notification-sound": { playNotificationChime() {} },
    "./voice-model": { recordingTarget: () => true },
    "./hooks/useVoiceSubmission": { stageVoiceChips: async (file, images, id) => [file, ...images].map(name => ({ name, token: `@${name}`, id })) },
    "./voice-shortcut": { voiceShortcutCapturing: () => false, voiceShortcutEnabled: () => true, globalVoiceShortcutEnabled: () => true },
    "./voice-pointing": { capturePointing: () => ({ finish: () => pages, close() {} }) },
    "./voice-capture": { voicePointingEnabled: () => true, captureVoice: (_, progress) => {
      progress({ seconds: 1, peaks: [] });
      return { finish: () => ({ file: "audio", seconds: 1, peaks: [] }), close() {} };
    } },
  };
  function load(source) {
    const exports = {};
    runInNewContext(source, { exports, window, performance, Event, CustomEvent, require: id => modules[id] ?? {},
      document: { documentElement: { dataset: { theme: "light" } }, elementFromPoint: x => x === 42 ? { closest: () => row } : null } });
    return exports;
  }
  modules["./voice-delivery"] = load(delivery);
  load(controller).installGlobalVoice();
  command({ action: "down", background: true });
  return { state, command, sent, states, events, finish: () => resolveImages({ files: ["page1", "page2"] }) };
}

test("后台回车等指引页合成后只发一次，目标锁定在录音开始时，不捎带草稿", async () => {
  const m = mount();
  m.state.activeSessionId = "b";
  m.command({ action: "send" });
  m.command({ action: "send" });
  assert.equal(m.sent.length, 0);
  m.finish(); await flush();
  assert.equal(m.sent.length, 1);
  assert.equal(m.sent[0][0], "@audio@page1@page2");
  assert.equal(m.sent[0][2], "a");
  assert.equal(m.sent[0][4], "voice-float");
  assert.equal(m.states.at(-1), null);
});

test("录音中拖动显示侧栏，空白处松手不丢失，目标会话只追加录音和配图", async () => {
  const m = mount();
  m.command({ action: "drag-start" });
  m.command({ action: "send" });
  m.command({ action: "drop", point: { x: 0, y: 0 } });
  m.finish(); await flush();
  assert.ok(m.events.includes("pi-desktop:voice-drag"));
  assert.equal(m.states.at(-1), "preview");
  m.command({ action: "drag-start" });
  m.command({ action: "drop", point: { x: 42, y: 4 } });
  await flush();
  assert.equal(m.sent.length, 0);
  assert.equal(m.state.composerPrefill.sessionId, "b");
  assert.equal(m.state.composerPrefill.text, "原草稿@audio@page1@page2");
  assert.equal(m.state.composerPrefill.fileReferences[0].name, "old");
  assert.equal(m.state.composerPrefill.fileReferences[3].id, "b");
});

test("合成中取消，异步完成也不能继续发送", async () => {
  const m = mount();
  m.command({ action: "send" }); m.command({ action: "cancel" });
  m.finish(); await flush();
  assert.equal(m.sent.length, 0);
  assert.equal(m.states.at(-1), null);
});
