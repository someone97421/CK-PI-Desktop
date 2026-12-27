import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { BrowserHost } = await import("../electron/main/browser-host.ts");
const start = { action: "start", width: 640, height: 480 };
const next = { action: "next" };
const stop = { action: "stop" };

function harness(t) {
  const panes = [], loads = [];
  const host = new BrowserHost({
    isPluginLoaded: () => true,
    getFileRoots: async (id) => [`/workspace/${id}`],
    onState() {}, onRevealView: () => assert.fail("不能切换桌面标签"),
    createPane(onState) {
      let attached = false, state = null;
      const commands = [];
      const debug = Object.assign(new EventEmitter(), {
        attach() { attached = true; }, detach() { attached = false; this.emit("detach"); },
        isAttached: () => attached,
        async sendCommand(method, params) {
          commands.push([method, params]);
          if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
          if (method === "Page.captureScreenshot") return { data: "YQ==" };
        },
      });
      const wc = Object.assign(new EventEmitter(), {
        debugger: debug, isDestroyed: () => false, getZoomFactor: () => 1.25,
      });
      const pane = {
        debug, wc, commands, rendering: false, actions: [],
        getWebContents: () => wc, getState: () => state,
        setWindow() {}, setVisible() {}, dispose() {},
        action(action) { this.actions.push(action); },
        retainRendering() { this.rendering = true; return () => { this.rendering = false; }; },
        async navigateAndWait(url, root) {
          loads.push([url, root]);
          state = { url, title: url, isLoading: false, canGoBack: false, canGoForward: false };
          onState(state);
          return state;
        },
        frame(sessionId, data) {
          debug.emit("message", {}, "Page.screencastFrame", {
            sessionId, data, metadata: { deviceWidth: 1000, deviceHeight: 750, pageScaleFactor: 1 },
          });
        },
      };
      panes.push(pane);
      return pane;
    },
  });
  t.after(() => host.dispose());
  const send = (request, stream = "one", session = "A") => host.remoteBrowser(session, stream, request);
  return { host, panes, loads, send };
}

test("投屏复用会话页面和在途导航，后台加载工作区 HTML 不改变桌面选中项", async (t) => {
  const { host, send, panes, loads } = harness(t);
  host.setChromeSession("A", "desktop", "a.html");
  const current = await send({ ...start, location: "ignored.html" });
  assert.equal(current.tabId, "desktop");
  assert.equal(current.state.url, "a.html");
  const result = await send({ ...start, tabId: "other", location: "b.html" });
  assert.deepEqual(host.getContext(), { sessionId: "A", tabId: "desktop" });
  assert.deepEqual(loads, [["a.html", "/workspace/A"], ["b.html", "/workspace/A"]]);
  assert.equal(panes[0].rendering, false);
  assert.deepEqual(await send(next), { data: "YQ==", width: 800, height: 600, state: result.state });
  await assert.rejects(send(next, "one", "B"));
  await send({ action: "navigate", url: "c.html" });
  assert.deepEqual(loads.at(-1), ["c.html", "/workspace/A"]);
  for (const action of ["back", "forward", "reload", "stopLoading"]) await send({ action });
  assert.deepEqual(panes[1].actions, ["back", "forward", "reload", "stop"]);
});

test("同页只启动一次，逐帧 ACK、独立取最新帧，最后一个订阅离开才停止", async (t) => {
  const { send, panes } = harness(t);
  const request = { ...start, tabId: "tab", location: "index.html" };
  await Promise.all([send(request), send(request, "two")]);
  const [pane] = panes;
  const calls = (name) => pane.commands.filter(([method]) => method === name);
  assert.equal(calls("Page.startScreencast").length, 1);
  await send(next);
  const waiting = send(next);
  pane.frame(4, "Yg==");
  pane.frame(5, "Yw==");
  assert.deepEqual(calls("Page.screencastFrameAck").map(([, params]) => params.sessionId), [4, 5]);
  const frame = await waiting;
  assert.equal(frame.data, "Yw==");
  assert.equal(frame.width, 800);
  assert.equal(frame.height, 600);
  assert.deepEqual(await send(next, "two"), frame);
  await send(stop);
  assert.equal(calls("Page.stopScreencast").length, 0);
  const pending = assert.rejects(send(next, "two"), /停止/);
  await send(stop, "two");
  await pending;
  assert.equal(calls("Page.stopScreencast").length, 1);
  assert.equal(pane.rendering, false);
  assert.ok(pane.debug.isAttached());
  assert.equal(pane.debug.listenerCount("message"), 1);
});

test("拒绝非法字段，输入只传递已验证的字段", async (t) => {
  const { send, panes } = harness(t);
  await send({ ...start, location: "index.html" });
  const { commands } = panes[0];
  const before = commands.length;
  for (const request of [null, { action: "Runtime.evaluate" }, { ...start, height: 0 },
    { action: "text", text: {} }, { action: "mouse", type: "mouseMoved", x: NaN, y: 0 },
    { action: "key", type: "keyDown", key: "A", code: "KeyA", keyCode: 65, modifiers: 16 }]) {
    await assert.rejects(send(request), /无效/);
  }
  assert.equal(commands.length, before);
  await send({ action: "mouse", type: "mouseWheel", deltaY: 2, x: 5, y: 7, method: "Runtime.evaluate" });
  await send({ action: "key", type: "keyDown", key: "a", code: "KeyA", keyCode: 65, modifiers: 0, commands: ["paste"] });
  await send({ action: "text", text: "嗷呜", extra: 1 });
  assert.deepEqual(commands.slice(before), [
    ["Input.dispatchMouseEvent", { type: "mouseWheel", x: 5, y: 7, button: "none", deltaX: 0, deltaY: 2 }],
    ["Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 0 }],
    ["Input.insertText", { text: "嗷呜" }],
  ]);
});

test("静止两秒只回状态，断开调试器或销毁标签时清理订阅", async (t) => {
  const { host, send, panes } = harness(t);
  const request = { ...start, tabId: "tab", location: "index.html" };
  const { state } = await send(request);
  await send(next);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const idle = send(next);
  t.mock.timers.tick(2000);
  assert.deepEqual(await idle, { state });
  t.mock.timers.reset();
  panes[0].debug.detach();
  await assert.rejects(send(next));
  assert.equal(panes[0].rendering, false);
  await send(request);
  host.closeTab("A", "tab");
  await assert.rejects(send(next));
  assert.equal(panes[0].rendering, false);
});

test("闲置租约到期释放投屏，不销毁真实页面", async (t) => {
  const { host, send, panes } = harness(t);
  const schedule = globalThis.setTimeout;
  let expire;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 30_000) expire = fn;
    return schedule(fn, ms, ...args);
  });
  await send({ ...start, tabId: "page", location: "index.html" });
  expire();
  await assert.rejects(send(next));
  assert.equal(panes[0].rendering, false);
  assert.equal(host.getPages("A")[0].url, "index.html");
});
