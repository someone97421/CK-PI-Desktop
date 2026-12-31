import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

async function loadOverlay(context) {
  const scratch = await mkdtemp(join(tmpdir(), "pi-cursor-win-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const stub = join(scratch, "electron.mjs");
  await writeFile(stub, `
    export const windows = [];
    export const systemPreferences = {
      reduced: false,
      getAnimationSettings() { return { prefersReducedMotion: this.reduced }; },
    };
    export const screen = {
      getCursorScreenPoint: () => ({ x: -1000, y: 300 }),
      screenToDipPoint: ({ x, y }) => ({ x: Math.round(x / 1.5), y: Math.round(y / 1.5) }),
      getDisplayNearestPoint: () => ({ bounds: { x: -1280, y: 0, width: 1280, height: 720 } }),
    };
    export class BrowserWindow {
      constructor(options) { windows.push(this); this.options = options; }
      events = [];
      webContents = { setWindowOpenHandler() {}, on() {}, send: (_, event) => this.events.push(event) };
      on() {}
      setIgnoreMouseEvents(value) { this.ignoresMouse = value; }
      setAlwaysOnTop() {}
      setPosition(x, y) { this.origin = [x, y]; }
      isVisible() { return this.visible; }
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
      loadFile() { return new Promise((resolve, reject) => { this.loaded = resolve; this.fail = reject; }); }
    }
  `);
  const outfile = join(scratch, "cursor.mjs");
  await build({
    stdin: {
      contents: 'export * from "./cursor-overlay.ts"; export { windows, screen, systemPreferences } from "electron";',
      resolveDir: join(root, "apps/desktop/electron/main/computer-use"),
    },
    outfile, bundle: true, platform: "node", format: "esm", alias: { electron: stub },
    define: { "process.platform": '"win32"', "process.env.ELECTRON_RENDERER_URL": "undefined" },
  });
  return import(pathToFileURL(outfile));
}

test("Windows positions only a click-through cursor on a scaled secondary display and drops stale loads", async (context) => {
  const { createComputerCursorOverlay, windows, systemPreferences } = await loadOverlay(context);
  systemPreferences.reduced = true;
  const overlay = createComputerCursorOverlay({});
  const show = { kind: "show", grantId: "first", bounds: { x: -1920, y: 0, width: 1920, height: 1080 } };
  overlay.apply(show);
  overlay.close();
  overlay.apply({ ...show, grantId: "second" });
  const [previous, active] = windows;
  assert.equal(previous.destroyed, true);
  assert.ok(active.ignoresMouse && active.options.transparent && !active.options.focusable);
  assert.ok(active.options.width < 100 && active.options.height < 100 && !active.options.show);
  const point = { grantId: "second", x: -900, y: 450, action: "right_click" };
  overlay.apply({ kind: "move", ...point });
  overlay.apply({ kind: "press", ...point });
  previous.fail(new Error("closed while loading"));
  active.loaded();
  await new Promise(setImmediate);
  assert.ok(active.visible && !active.destroyed);
  assert.deepEqual(active.origin, [-640, 260]);
  assert.deepEqual(active.events.at(-1), {
    ...point, kind: "press", x: -600, y: 300, overlayOrigin: { x: -640, y: 260 },
  });
  overlay.apply({ kind: "move", ...point, x: -1917, y: 3 });
  assert.deepEqual(active.origin, [-1280, 0]);
  assert.equal(active.events.at(-1).x, -1278);
  overlay.apply({ kind: "hide", grantId: "first" });
  assert.ok(!active.destroyed);
  overlay.apply({ kind: "hide", grantId: "second" });
  assert.ok(active.destroyed);
});

test("虚拟光标按弧线滑行，到达后才绘制操作结果，转向与停止不回放旧反馈", async (context) => {
  const { createComputerCursorOverlay, windows, screen } = await loadOverlay(context);
  let now = 0;
  context.mock.method(performance, "now", () => now);
  context.mock.timers.enable({ apis: ["setInterval"] });
  function advance(ms) {
    now += ms;
    context.mock.timers.tick(ms);
  }
  const overlay = createComputerCursorOverlay({});
  const show = { kind: "show", grantId: "a", bounds: { x: -1920, y: 0, width: 1920, height: 1080 } };
  overlay.apply(show);
  const [active] = windows;
  active.loaded();
  await new Promise(setImmediate);
  const point = { grantId: "a", x: -900, y: 450, action: "click" };
  overlay.apply({ kind: "move", ...point });
  assert.equal(active.events.at(-1).x, -1000);
  advance(104);
  const middle = active.events.at(-1);
  assert.equal(middle.x, -800);
  assert.ok(middle.y > 300);
  overlay.apply({ kind: "press", ...point });
  assert.ok(active.events.every(event => event.kind === "move" && !event.action));
  advance(112);
  assert.deepEqual(active.events.at(-1), {
    kind: "press", ...point, x: -600, y: 300, overlayOrigin: { x: -640, y: 260 },
  });

  overlay.apply({ kind: "move", ...point, x: -1500 });
  overlay.apply({ kind: "press", ...point, x: -1500 });
  advance(80);
  const beforeTurn = active.origin;
  overlay.apply({ kind: "move", ...point, y: 750 });
  assert.deepEqual(active.origin, beforeTurn);
  overlay.apply({ kind: "type", grantId: "a", x: -900, y: 750, chars: 3 });
  advance(416);
  assert.equal(active.events.filter(event => event.kind === "press").length, 1);
  assert.equal(active.events.at(-1).kind, "type");
  assert.equal(active.events.at(-1).y, 500);

  overlay.apply({ kind: "move", ...point });
  advance(32);
  overlay.apply(show);
  const count = active.events.length;
  advance(416);
  assert.equal(active.events.length, count);
  assert.equal(active.visible, false);
  screen.getCursorScreenPoint = () => ({ x: 500, y: 300 });
  overlay.apply({ kind: "move", ...point });
  assert.equal(active.events.at(-1).x, -600, "跨屏直接定位");
  overlay.apply({ kind: "move", ...point, x: -1500 });
  overlay.apply({ kind: "hide", grantId: "a" });
  const closedCount = active.events.length;
  advance(416);
  assert.ok(active.destroyed);
  assert.equal(active.events.length, closedCount);
});
