import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createNotificationChime,
  DEFAULT_NOTIFICATION_SOUNDS,
  playNotificationChime,
  shouldPlayToastSound,
} from "../src/lib/notification-sound.ts";

import { NOTIFICATION_SOUND_GROUPS, SETTINGS_NAV } from "../src/lib/settings-search.ts";
const toastSource = await readFile(
  new URL("../src/components/Toast.tsx", import.meta.url),
  "utf8",
);
const promptNotificationSource = await readFile(
  new URL("../src/stores/runtime/notification-runtime.ts", import.meta.url),
  "utf8",
);
const englishLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const chineseLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);
const shellNotificationSource = await readFile(
  new URL("../src/features/app/useAppShellRuntime.tsx", import.meta.url),
  "utf8",
);
const nativeNotificationSource = await readFile(
  new URL("../electron/main/ipc/notification-ipc.ts", import.meta.url),
  "utf8",
);
const pluginNotificationSource = await readFile(
  new URL("../electron/main/services/plugin-services.ts", import.meta.url),
  "utf8",
);
const pluginNativeSource = await readFile(
  new URL("../electron/main/services/desktop-services.ts", import.meta.url),
  "utf8",
);

function audioFixture() {
  const calls = { frequency: [], gain: [], start: [], stop: [], closes: 0 };
  const oscillator = {
    type: "",
    frequency: { setValueAtTime: (...args) => calls.frequency.push(args) },
    connect() {},
    start: (...args) => calls.start.push(args),
    stop: (...args) => calls.stop.push(args),
    onended: undefined,
  };
  const gain = {
    gain: {
      setValueAtTime: (...args) => calls.gain.push(["set", ...args]),
      linearRampToValueAtTime: (...args) => calls.gain.push(["linear", ...args]),
      exponentialRampToValueAtTime: (...args) => calls.gain.push(["exponential", ...args]),
    },
    connect() {},
  };
  const context = {
    state: "running",
    currentTime: 4,
    destination: {},
    createOscillator: () => oscillator,
    createGain: () => gain,
    resume: async () => undefined,
    close: async () => { calls.closes += 1; },
  };
  return { calls, context, oscillator };
}

test("notification chime is a brief, low-gain sine tone and releases audio resources", () => {
  const fixture = audioFixture();
  const play = createNotificationChime(() => fixture.context, () => 1_000);

  play();

  assert.equal(fixture.oscillator.type, "sine");
  assert.deepEqual(fixture.calls.frequency, [[660, 4]]);
  assert.deepEqual(fixture.calls.gain, [
    ["set", 0.0001, 4],
    ["linear", 0.022, 4.012],
    ["exponential", 0.0001, 4.16],
  ]);
  assert.deepEqual(fixture.calls.start, [[4]]);
  assert.deepEqual(fixture.calls.stop, [[4.17]]);
  fixture.oscillator.onended();
  assert.equal(fixture.calls.closes, 1);
});

test("notification chime coalesces rapid events and skips unavailable audio", () => {
  let now = 1_000;
  let created = 0;
  const play = createNotificationChime(() => {
    created += 1;
    return audioFixture().context;
  }, () => now);

  play();
  play();
  assert.equal(created, 1);
  now += 200;
  play();
  assert.equal(created, 2);
  assert.doesNotThrow(() => createNotificationChime(() => undefined, () => 1_000)());
});

test("toast chimes only for newly visible toasts that have not opted out", () => {
  const visible = new Set([2]);
  assert.equal(shouldPlayToastSound({ id: 1 }, visible), true);
  assert.equal(shouldPlayToastSound({ id: 2 }, visible), false);
  assert.equal(shouldPlayToastSound({ id: 3, sound: false }, visible), false);
});

test("ask notifications use a stable title instead of the generated session title", () => {
  const askBranch = promptNotificationSource.match(
    /if \(kind === "ask"\) \{([\s\S]*?)\} else if \(kind === "permission"\)/,
  )?.[1];
  assert.ok(askBranch, "ask notification branch exists");
  assert.match(askBranch, /i18n\.t\("notifications\.askTitle"\)/);
  assert.doesNotMatch(askBranch, /sessionTitle/);
  assert.match(askBranch, /payload\?\.question/);
  assert.match(englishLocaleSource, /askTitle: "A question needs your answer"/);
  assert.match(chineseLocaleSource, /askTitle: "有问题需要你回答"/);
});

test("所有提示音均可独立控制，默认仅任务、交互请求和插件系统通知响铃", (t) => {
  let now = 1000;
  let count = 0;
  t.mock.method(Date, "now", () => now);
  globalThis.window = { AudioContext: class {
    constructor() { count++; return audioFixture().context; }
  } };
  globalThis.document = { hidden: false, hasFocus: () => true };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  function plays(settings, ...kinds) {
    now += 500;
    const before = count;
    playNotificationChime(settings, ...kinds);
    return count - before;
  }
  const enabled = ["taskCompleted", "taskFailed", "ask", "permission", "plan", "pluginNative"];
  const muted = ["info", "success", "warning", "error", "pluginToast", "pluginPermission"];
  for (const kind of [...enabled, ...muted]) {
    assert.equal(plays(undefined, kind), Number(enabled.includes(kind)), kind);
    assert.equal(plays({ [kind]: true }, kind), 1, kind);
    assert.equal(plays({ [kind]: false }, kind), 0, kind);
    assert.equal(plays({ enabled: false, [kind]: true }, kind), 0, kind);
  }
  assert.equal(plays({ info: true }, "pluginToast"), 0);
  assert.equal(plays({ warning: true, error: true }, "info", "warning", "error"), 1);
  assert.equal(plays({ backgroundOnly: true }, "ask"), 0);
  document.hasFocus = () => false;
  assert.equal(plays({ backgroundOnly: true }, "ask"), 1);
});

test("通知设置和搜索覆盖全部提示音开关", () => {
  const entry = SETTINGS_NAV.find(({ id }) => id === "notifications");
  const keys = NOTIFICATION_SOUND_GROUPS.flatMap(({ items }) => items);
  assert.deepEqual(keys.sort(), Object.keys(DEFAULT_NOTIFICATION_SOUNDS).sort());
  for (const key of keys) assert.ok(entry.keywordKeys.includes(`settings.sounds.${key}`));
});

test("app and plugin notification surfaces share one chime without native double-sounds", () => {
  assert.match(toastSource, /shouldPlayToastSound\(toast, visibleToastIds\.current\)/);
  assert.match(toastSource, /toast\.source === "plugin" \? "pluginToast" : toast\.variant/);
  assert.match(toastSource, /playNotificationChime\(.*notificationSounds, \.\.\.sounds\)/);
  assert.match(promptNotificationSource, /playNotificationChime\(.*notificationSounds, kind\)/);
  assert.match(promptNotificationSource, /get\(\)\.showToast\([\s\S]*sound: false/);
  assert.match(
    shellNotificationSource,
    /if \(!accepted\) return;\s*const failed = notification\.kind === "task.failed";\s*playNotificationChime\(.*failed \? "taskFailed" : "taskCompleted"\)/,
  );
  assert.match(nativeNotificationSource, /new SystemNotification\(\{ title, body, silent: true \}\)/);
  assert.match(shellNotificationSource, /api\.onNotificationSound\(\(kind\) => \{\s*playNotificationChime\(.*notificationSounds, kind\)/);
  assert.match(pluginNotificationSource, /if \(result\.shown\) sendToRenderer\(IPC\.event\.notificationSound, \{ kind: "pluginNative"/);
  assert.match(pluginNotificationSource, /permission === "granted"[\s\S]*IPC\.event\.notificationSound, \{ kind: "pluginPermission"/);
  assert.match(pluginNativeSource, /new SystemNotification\(\{ title, body, silent: true \}\)/);
});
