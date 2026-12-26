import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shortcuts from "../electron/shared/voice-shortcut.ts";

// 用实际组件的事件处理函数，模拟麦克风和渲染，不依赖系统输入法或音频设备。
const source = await readFile(new URL("../src/features/chat/composer/VoiceRecorder.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

function mount({ hasAudio = true, failOnce = false, click = false, pet = false, pointing = false, shortcut = true, web = false, settings } = {}) {
  const input = { closest: () => null };
  const handlers = {};
  const listen = (name, fn) => { handlers[name] = fn; };
  input.addEventListener = (name, fn) => listen(name === "blur" ? "editorBlur" : name, fn);
  const document = { activeElement: input, addEventListener: listen, hidden: false };
  let time = 0;
  const calls = [];
  const hooks = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useLayoutEffect: fn => fn(), useCallback: fn => fn, useEffectEvent: fn => fn,
      useRef: current => hooks[cursor++] ??= { current },
      useState(initial) {
        const i = cursor++;
        if (!(i in hooks)) hooks[i] = initial;
        return [hooks[i], next => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-i18next": { useTranslation: () => ({ i18n: { language: "zh" } }) },
    "./voice-shortcut": { voiceShortcutEnabled: () => shortcut, voiceBinding: () => shortcuts.defaultVoiceBinding,
      globalVoiceShortcutEnabled: () => false, voiceShortcutCapturing: () => false },
    "../../../../electron/shared/voice-shortcut": shortcuts,
    "../../../stores/app-store": { useAppStore: { getState: () => ({}) } },
    "../../../lib/notification-sound": { playNotificationChime: (_, kind) => {
      assert.equal(kind, "recordingStopped");
      handlers.chimes = (handlers.chimes ?? 0) + 1;
    } },
    "../../../components/ui": { TooltipButton: "tooltip" },
    "./voice-pointing": { capturePointing: () => ({ close() {}, finish: async () => {
      handlers.pages = (handlers.pages ?? 0) + 1;
      return { files: [], failed: false };
    } }) },
    "./voice-capture": { voicePointingEnabled: () => pointing, captureVoice(delay, progress, fail, mode, tick, timeout, lease) {
      if (lease) handlers.status = { state: "recording", ...lease.claim };
      calls.push(delay);
      handlers.interrupt = fail;
      handlers.timeout = timeout;
      const wave = { seconds: 3, peaks: [0.5] };
      progress(hasAudio ? wave : { seconds: 0, peaks: [] });
      return {
        hasAudio, close: () => calls.push("close"),
        finish() {
          calls.push("finish");
          if (failOnce) { failOnce = false; throw new Error("WAV"); }
          return hasAudio ? { ...wave, file: new File([], "voice.wav") } : undefined;
        },
      };
    } },
  };
  const exports = {};
  runInNewContext(compiled, {
    exports, require: id => modules[id] ?? {}, navigator: { mediaDevices: { getUserMedia: assert.fail } },
    window: { addEventListener: listen, AudioContext: class {}, AudioWorkletNode: class {},
      piDesktop: { voicePointing: web && !settings ? undefined : {
        settings,
        setRecorderStatus: status => { handlers.status = status; },
        onRecorderCommand: fn => { handlers.command = fn; },
      } } },
    performance: { now: () => time },
    document,
  });
  const recorder = exports.VoiceRecorder({ editor: { current: input }, remote: web, enabled: true, onConfirm: assert.fail });
  function render() {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (!node?.props) return;
      nodes.push(node);
      [node.props.children].flat().forEach(visit);
    }
    visit(recorder.type(recorder.props));
    return type => nodes.find(n => n.type === type)?.props;
  }
  const key = (code, extra) => {
    const event = { code, key: code, target: input, ctrlKey: false, metaKey: false, shiftKey: false, altKey: true, preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; }, ...extra };
    handlers.keydown(event);
    return event;
  };
  const initial = render();
  if (pet) handlers.command({ action: "start" });
  else if (click) initial("tooltip").onClick({});
  else key("AltRight");
  render();
  return { calls, handlers, key, render, document, advance: ms => { time += ms; },
    release(ms = 400) { time += ms; handlers.keyup({ code: "AltRight", preventDefault() {} }); } };
}

test("自定义组合键和鼠标侧键替换右 Alt，长按只生成一次录音", () => {
  for (const code of ["KeyK", "Mouse3"]) {
    const binding = { ...shortcuts.defaultVoiceBinding, code, ctrl: true };
    const r = mount({ settings: { binding, shortcut: true, pointing: false } });
    assert.deepEqual(r.calls, []);
    const mods = { ctrlKey: true, altKey: false, shiftKey: false, metaKey: false };
    const mouse = { ...mods, button: 3, preventDefault() {}, stopPropagation() {} };
    if (code === "Mouse3") r.handlers.mousedown(mouse);
    else r.key(code, mods);
    r.key("ControlLeft", { ...mods, key: "Control", repeat: true });
    assert.deepEqual(r.calls, [0]);
    r.advance(400);
    if (code === "Mouse3") r.handlers.mouseup(mouse);
    else r.handlers.keyup({ code, preventDefault() {} });
    assert.deepEqual(r.calls, [0, "finish"]);
  }
});

test("远控语音键按下即录，短按再点结束，长按松手结束", () => {
  for (const duration of [80, 320]) {
    const r = mount({ web: true, shortcut: false });
    const mic = r.render()("tooltip");
    const event = { isPrimary: true, button: 0, pointerId: 7, currentTarget: { setPointerCapture() {} }, preventDefault() {} };
    mic.onPointerDown(event);
    assert.deepEqual(r.calls, [0]);
    r.advance(duration);
    mic.onPointerUp(event);
    mic.onLostPointerCapture(event);
    mic.onClick({ detail: 1, nativeEvent: { pointerType: "touch" } });
    if (duration < 320) {
      assert.deepEqual(r.calls, [0]);
      mic.onPointerDown(event);
      mic.onPointerUp(event);
    }
    assert.deepEqual(r.calls, [0, "finish"]);
  }
});

test("右 Alt 长按松手、按到其他键、输入法介入及失焦都只生成一次预览", () => {
  for (const interrupt of [() => {}, r => r.key("ShiftLeft"), r => r.handlers.compositionstart(), r => r.handlers.blur()]) {
    const r = mount();
    interrupt(r);
    r.release();
    assert.ok(r.render()("audio"));
    assert.deepEqual(r.calls, [0, "finish"]);
    assert.equal(r.handlers.chimes, 1);
  }
});

test("Alt+Enter 在首帧前放行，已有音频只结束录音，不发送草稿", () => {
  for (const hasAudio of [false, true]) {
    const r = mount({ hasAudio });
    const event = r.key("Enter");
    assert.equal(!!event.prevented && !!event.stopped, hasAudio);
    r.release();
    assert.equal(!!r.render()("audio"), hasAudio);
    assert.deepEqual(r.calls, [0, hasAudio ? "finish" : "close"]);
    if (hasAudio) assert.ok(r.key("Enter", { repeat: true }).stopped);
  }
});

test("Esc 明确取消，后续松手不恢复录音", () => {
  const r = mount();
  assert.ok(r.key("Escape").stopped);
  r.release();
  assert.deepEqual(r.calls, [0, "close"]);
  assert.equal(r.handlers.chimes, undefined);
  assert.equal(r.render()("audio"), undefined);
});

test("设备中断保留已录音频，封装失败可重试且不重新采集", () => {
  const partial = mount();
  partial.handlers.interrupt();
  assert.ok(partial.render()("audio"));
  const r = mount({ failOnce: true });
  r.release();
  const retry = r.render()("button");
  assert.equal(retry.children, "重试");
  r.key("AltRight");
  retry.onClick();
  assert.ok(r.render()("audio"));
  assert.deepEqual(r.calls, [0, "finish", "finish"]);
  assert.equal(r.handlers.chimes, 1);
});

test("右 Alt 短按转持续录音，忽略重复键和两路重复松键，再按停止", () => {
  const r = mount();
  const { id } = r.handlers.status;
  r.release(319);
  r.handlers.command({ action: "release", id, first: true });
  r.key("AltRight", { repeat: true });
  r.key("KeyA");
  assert.deepEqual(r.calls, [0]);
  r.key("AltRight");
  r.release();
  r.handlers.command({ action: "release", id, first: false });
  assert.deepEqual(r.calls, [0, "finish"]);
  assert.equal(r.handlers.chimes, 1);
  assert.ok(r.render()("audio"));
});

test("最小化后仅靠全局右 Alt：短按第二次结束，长按在首次松手时结束", () => {
  for (const duration of [80, 320]) {
    const r = mount({ pointing: true });
    const { id } = r.handlers.status;
    r.handlers.editorBlur();
    r.handlers.blur();
    r.document.hidden = true;
    r.handlers.visibilitychange?.();
    r.advance(duration);
    assert.deepEqual(r.calls, [0]);
    r.handlers.command({ action: "release", id, first: true });
    if (duration < 320) {
      assert.deepEqual(r.calls, [0]);
      r.handlers.command({ action: "release", id, first: false });
    }
    assert.deepEqual(r.calls, [0, "finish"]);
    assert.equal(r.handlers.chimes, 1);
    assert.equal(r.handlers.pages, 1);
  }
});

test("宠物、主窗口和快捷键共用录音，预览中不能重开，关闭快捷键不影响宠物", () => {
  for (const pet of [true, false]) {
    const r = mount({ click: !pet, pet, shortcut: false });
    const { id, state, shortcut } = r.handlers.status;
    assert.equal(state, "recording");
    assert.equal(shortcut, false);
    r.handlers.command({ action: "start" });
    r.key("AltRight");
    r.handlers.blur();
    r.document.hidden = true;
    r.handlers.visibilitychange?.();
    assert.deepEqual(r.calls, [0]);
    if (pet) r.render()("tooltip").onClick({});
    else r.handlers.command({ action: "stop", id });
    assert.ok(r.render()("audio"));
    assert.equal(r.handlers.status.state, "preview");
    r.handlers.command({ action: "start" });
    assert.deepEqual(r.calls, [0, "finish"]);
    assert.equal(r.handlers.chimes, 1);
  }
});

test("旧录音迟到的原生松键和宠物停止指令不能结束下一次录音", () => {
  const r = mount();
  const { id } = r.handlers.status;
  r.key("Escape");
  r.render();
  r.key("AltRight");
  r.render();
  assert.notEqual(r.handlers.status.id, id);
  r.handlers.command({ action: "release", id, first: false });
  r.handlers.command({ action: "stop", id });
  assert.deepEqual(r.calls, [0, "close", 0]);
  r.release();
});

test("普通录音与指哪说哪均可切出窗口，超时只生成预览，不发送", async () => {
  for (const pointing of [false, true]) {
    for (const click of [false, true]) {
      const r = mount({ click, pointing });
      r.handlers.editorBlur();
      r.handlers.blur();
      await new Promise(setImmediate);
      assert.equal(r.calls.length, 1);
      r.handlers.timeout();
      r.release();
      await new Promise(setImmediate);
      assert.deepEqual(r.calls, [0, "finish"]);
      assert.equal(r.handlers.chimes, 1);
      assert.equal(r.handlers.pages ?? 0, pointing ? 1 : 0);
      assert.ok(r.render()("audio"));
    }
  }
});

test("本机侧栏沿用桌面设置，切到网页后可从宠物结束；普通远控仍在失焦时停止", () => {
  const r = mount({ web: true, shortcut: false, settings: { shortcut: true, pointing: true, timeout: 60 } });
  r.release(80);
  r.handlers.blur();
  assert.equal(r.handlers.visibilitychange, undefined);
  assert.deepEqual(r.calls, [0]);
  r.handlers.command({ action: "stop", id: r.handlers.status.id });
  assert.deepEqual(r.calls, [0, "finish"]);
  assert.equal(r.handlers.pages, 1);
  assert.equal(r.handlers.chimes, 1);
  assert.ok(r.render()("audio"));
  const remote = mount({ web: true, pointing: true });
  remote.handlers.blur();
  assert.deepEqual(remote.calls, [0, "finish"]);
  assert.equal(remote.handlers.pages, undefined);
  assert.equal(remote.handlers.chimes, undefined);
});

test("主窗口录音时解除后台节流，宠物只可控制当前录音，页面销毁后注销监听", async () => {
  const source = await readFile(new URL("../electron/main/ipc/voice-recorder.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const channel = "voice:recorder";
  const { acquireBackgroundLease } = await import("../electron/main/live-voice/background-lease.ts");
  runInNewContext(outputText, { exports, Buffer, require: () => ({ VOICE_RECORDER: channel, acquireBackgroundLease,
    registerGlobalVoice: () => ({ reset() {}, configure() {}, visible: false }),
    samplePointing: async () => ({ crop: Uint8Array.of(1, 2), overview: Uint8Array.of(3) }),
  }), process: { platform: "win32" } });
  const ipc = new EventEmitter(), sender = new EventEmitter(), win = new EventEmitter();
  ipc.handle = (name, fn) => { assert.equal(name, channel); ipc.claim = fn; };
  const throttling = [], rpc = [], actions = [];
  Object.assign(sender, { mainFrame: {}, isDestroyed: () => false, getBackgroundThrottling: () => true,
    setBackgroundThrottling: value => throttling.push(value), send: (_, command) => actions.push(command.action) });
  Object.assign(win, { webContents: sender, isMinimized: () => true, isDestroyed: () => false });
  const host = { call: async (method, params) => rpc.push([method, params.id]) };
  const events = [];
  const { control, sidepanel, rightAltReleased, disconnectPlugin } = exports.registerVoiceRecorder(ipc, () => win, () => host, assert.fail, e => events.push(e));
  const event = { sender, senderFrame: sender.mainFrame };
  const update = status => ipc.emit(channel, event, status);
  assert.equal(control("start"), "unavailable");
  update({ state: "idle" });
  control("start");
  const claim = { id: 7, shortcut: true, held: false };
  assert.equal(ipc.claim(event, claim), true);
  assert.equal(await sidepanel("a", { action: "claim", ...claim }), false);
  win.emit("hide");
  control("start");
  assert.deepEqual(actions, ["start"]);
  control("stop");
  assert.deepEqual(actions, ["start", "stop"]);
  const releaseCall = acquireBackgroundLease(win);
  sender.emit("render-process-gone");
  assert.equal(control("state"), "unavailable");
  await new Promise(setImmediate);
  assert.deepEqual(throttling, [false]);
  releaseCall();
  assert.deepEqual(throttling, [false, true]);
  assert.deepEqual(rpc, [["keyboard.watchRightAlt", 1], ["keyboard.watchRightAlt", 0]]);

  update({ state: "idle" });
  update({ settings: { pointing: true, shortcut: true, timeout: 35 } });
  assert.equal((await sidepanel("a", { action: "settings" })).timeout, 35);
  assert.equal(await sidepanel("a", { action: "claim", ...claim }), true);
  assert.equal(ipc.claim(event, claim), false);
  assert.equal(await sidepanel("b", { action: "claim", ...claim }), false);
  await assert.rejects(sidepanel("b", { action: "frame", id: 7 }));
  assert.equal((await sidepanel("a", { action: "frame", id: 7 })).crop, "AQI=");
  await sidepanel("b", { action: "disconnect" });
  update({ end: 7 });
  sender.emit("did-navigate");
  rightAltReleased(1, false);
  assert.equal(events.length, 1);
  rightAltReleased(2, false);
  assert.equal(events.at(-1).command.id, 7);
  assert.equal(events.at(-1).connectionId, "a");
  assert.equal(control("stop"), "recording");
  assert.equal(events.at(-1).command.action, "stop");
  await sidepanel("a", { action: "disconnect" });
  await assert.rejects(sidepanel("a", { action: "cursor", id: 7 }));
  assert.equal(await sidepanel("b", { action: "claim", ...claim }), true);
  disconnectPlugin();
  assert.equal(control("state"), "unavailable");
  await new Promise(setImmediate);
  assert.deepEqual(rpc.map(([, id]) => id), [1, 0, 2, 0, 3, 0]);
});

test("侧栏按请求号接收乱序画面，断线终止录音并清掉在途采样", async () => {
  const { sidepanelVoice } = await import("../src/lib/sidepanel-voice.ts");
  const sent = [], commands = [];
  const socket = { readyState: WebSocket.OPEN, send: data => sent.push(JSON.parse(data)) };
  const client = sidepanelVoice(socket, { shortcut: true, pointing: true, timeout: 300 });
  const { bridge, receive } = client;
  bridge.onRecorderCommand(command => commands.push(command));
  const pending = bridge.claimRecorder({ id: 42, held: true, shortcut: true });
  assert.deepEqual(sent[0].request, { action: "claim", id: 42, held: true });
  receive({ type: "voice-result", requestId: 1, result: true });
  assert.equal(await pending, true);
  const frame = bridge.frame(), cursor = bridge.cursor();
  receive({ type: "voice-result", requestId: 3, result: { x: 10 } });
  receive({ type: "voice-result", requestId: 2, result: { crop: "AQI=", overview: "Aw==" } });
  assert.equal((await cursor).x, 10);
  assert.deepEqual([...(await frame).crop], [1, 2]);
  assert.deepEqual([...(await frame).overview], [3]);
  const last = bridge.cursor();
  client.close();
  await assert.rejects(last, /断开/);
  assert.deepEqual(commands, [{ action: "stop", id: 42 }]);
  await assert.rejects(bridge.frame(), /断开/);
});
