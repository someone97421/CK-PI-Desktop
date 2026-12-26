import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  defaultVoiceBinding, matchesVoiceShortcut, voiceBindingFromEvent, voiceShortcutLabel,
} from "../electron/shared/voice-shortcut.ts";

const input = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };

test("单独修饰键区分左右，组合键不允许额外修饰位", () => {
  for (const [name, bit] of [["Control", "ctrl"], ["Alt", "alt"], ["Shift", "shift"], ["Meta", "meta"]]) {
    const code = `${name}Right`;
    const event = { ...input, code, [`${bit}Key`]: true };
    const binding = voiceBindingFromEvent(event);
    assert.deepEqual(binding, { ...defaultVoiceBinding, code });
    assert.equal(matchesVoiceShortcut(event, binding), true);
    assert.equal(matchesVoiceShortcut({ ...event, code: `${name}Left` }, binding), false);
  }
  const event = { ...input, ctrlKey: true, shiftKey: true, code: "KeyK" };
  const binding = voiceBindingFromEvent(event);
  assert.equal(voiceShortcutLabel(binding), "Ctrl + Shift + K");
  assert.equal(matchesVoiceShortcut({ ...event, metaKey: true }, binding), false);
  assert.equal(voiceBindingFromEvent({ ...input, code: "Escape" }).code, "Escape");
});

test("鼠标中、右、侧键支持组合，左键不参与绑定", () => {
  assert.equal(voiceBindingFromEvent({ ...input, button: 0 }), null);
  for (const button of [1, 2, 3, 4]) {
    const event = { ...input, button, altKey: true };
    const binding = { ...defaultVoiceBinding, code: `Mouse${button}`, alt: true };
    assert.deepEqual(voiceBindingFromEvent(event), binding);
    assert.equal(matchesVoiceShortcut(event, binding), true);
    assert.equal(matchesVoiceShortcut({ ...event, altKey: false }, binding), false);
  }
});

test("保留旧版关闭状态，捕获期间暂停监听，发布不递归", async t => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
  });
  t.after(() => server.close());
  const storage = new Map();
  const published = [];
  const target = Object.assign(new EventTarget(), {
    clearTimeout, setTimeout, piDesktop: { voicePointing: { publishSettings: value => published.push(value) } },
  });
  for (const [key, value] of Object.entries({ window: target, localStorage: {
    getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v),
  } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const shortcuts = await server.ssrLoadModule("/src/features/chat/composer/voice-shortcut.ts");
  const { publishRecorderSettings } = await server.ssrLoadModule("/src/features/chat/composer/voice-capture.ts");
  assert.equal(shortcuts.voiceShortcutEnabled(), true);
  assert.equal(shortcuts.globalVoiceShortcutEnabled(), false);
  assert.deepEqual(shortcuts.voiceBinding(), defaultVoiceBinding);
  storage.set("pi.desktop.voiceRecordRightAlt", "false");
  assert.equal(shortcuts.voiceShortcutEnabled(), false);
  shortcuts.setVoiceShortcutEnabled(true);
  shortcuts.setGlobalVoiceShortcutEnabled(true);
  let notifications = 0;
  target.addEventListener("pi-desktop:voice-settings", () => {
    notifications++;
    publishRecorderSettings();
  });
  const release = shortcuts.captureVoiceShortcut(shortcuts.setVoiceBinding);
  publishRecorderSettings();
  const send = (type, code) => target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
    ...input, code, ctrlKey: true,
  }));
  assert.equal(send("keydown", "ControlLeft"), false);
  assert.equal(send("keydown", "KeyK"), false);
  assert.equal(send("keyup", "KeyK"), false);
  release();
  publishRecorderSettings();
  assert.equal(notifications, 2);
  assert.deepEqual(published.map(s => s.shortcut), [false, true]);
  assert.deepEqual(published[1].binding, { ...defaultVoiceBinding, code: "KeyK", ctrl: true });
  assert.equal(published[1].global, true);
});
