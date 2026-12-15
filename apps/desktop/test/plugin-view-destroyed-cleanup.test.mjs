import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register, registerHooks } from "node:module";
import test from "node:test";

const electron = `data:text/javascript,${encodeURIComponent(`
  import { EventEmitter } from "node:events";
  export const BrowserWindow = {}, ipcMain = {}, Menu = {}, shell = {}, systemPreferences = {};
  export const session = { fromPartition: () => ({
    webRequest: { onBeforeRequest() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
  }) };

  export class WebContentsView {
    static instances = [];

    constructor() {
      const contents = Object.assign(new EventEmitter(), {
        id: WebContentsView.instances.length + 1,
        setWindowOpenHandler() {},
        setZoomFactor() {},
        async loadURL() {},
        isDestroyed: () => this.webContents === undefined,
        close: () => {
          // Electron clears the view's getter before emitting this event.
          this.webContents = undefined;
          contents.emit("destroyed");
        },
      });
      this.webContents = contents;
      WebContentsView.instances.push(this);
    }

    setBackgroundColor() {}
  }
`)}`;
registerHooks({ resolve(specifier, context, next) {
  return specifier === "electron" ? { url: electron, shortCircuit: true } : next(specifier, context);
} });
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { WebContentsView } = await import("electron");
const { PluginViewHost } = await import("../electron/main/plugin-view-host.ts");

test("a plugin view destroyed by Electron clears its registration and can reopen", async () => {
  const host = new PluginViewHost();
  const request = {
    pluginId: "fixture", viewId: "view", locale: "en", theme: "light",
    htmlPath: "/fixture/view.html",
  };
  host.open(request);
  const original = WebContentsView.instances.at(-1).webContents;
  assert.equal(host.pluginIdForSender(original.id), request.pluginId);

  original.close();
  assert.equal(host.pluginIdForSender(original.id), null);

  host.open(request);
  const reopened = WebContentsView.instances.at(-1).webContents;
  assert.notEqual(reopened.id, original.id);
  assert.equal(host.pluginIdForSender(reopened.id), request.pluginId);

  await host.dispose();
  assert.equal(reopened.isDestroyed(), true);
  assert.equal(host.pluginIdForSender(reopened.id), null);
});

test("同一画布重复显示和上报相同边界时不触发原生布局", async () => {
  const host = new PluginViewHost();
  const request = {
    pluginId: "local.canvas-bridge", viewId: "canvas", instance: "session:s1",
    locale: "zh-CN", theme: "dark", htmlPath: "/fixture/view.html",
  };
  let zoom = 1;
  const webContents = Object.assign(new EventEmitter(), {
    getZoomFactor: () => zoom, isDestroyed: () => false,
  });
  const children = [];
  const layouts = [];
  const surfaces = [];
  host.setWindow({
    webContents, isDestroyed: () => false,
    contentView: {
      children,
      addChildView: view => children.push(view),
      removeChildView: view => children.splice(children.indexOf(view), 1),
    },
  });
  const visible = value => host.setVisible(request.pluginId, request.viewId, value, request.instance);
  try {
    const rect = { x: 10, y: 20, width: 400, height: 300 };
    host.setBounds(rect);
    host.onSurface = surface => surfaces.push(surface);
    host.open(request);
    const view = WebContentsView.instances.at(-1);
    view.setBounds = bounds => layouts.push(bounds);
    visible(true);
    view.webContents.emit("did-finish-load");
    host.open(request);
    visible(true);
    host.setBounds(rect);
    host.setBounds({ ...rect, x: 10.4 });
    assert.deepEqual(children, [view]);
    assert.deepEqual(layouts, [rect]);
    assert.equal(surfaces.length, 1);

    zoom = 2;
    webContents.emit("zoom-changed");
    assert.deepEqual(layouts[1], { x: 21, y: 40, width: 800, height: 600 });
    host.setBounds({ ...rect, x: 30 });
    assert.equal(layouts[2].x, 60);
    visible(false);
    assert.equal(children.length, 0);
    visible(true);
    assert.deepEqual(children, [view]);
    assert.deepEqual(layouts[3], layouts[2]);
  } finally {
    await host.dispose();
  }
});
