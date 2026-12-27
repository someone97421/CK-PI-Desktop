import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createRemotePluginViewHandler } = await import("../electron/main/remote-plugin-view.ts");

function makeHandler(path, manifest) {
  const calls = [];
  const projectPath = join(path, "project");
  const workspacePath = join(path, "worktree");
  const host = {
    async call(method, input) {
      calls.push([method, input]);
      if (method === "session.get" && ["s1", "s2"].includes(input.id)) {
        return { session: { projectPath: input.id === "s1" ? projectPath : join(path, "other"), worktree: true } };
      }
      if (method === "worktree.location" && input.sessionId === "s1") return { path: workspacePath };
      throw new Error(`Unexpected host call: ${method}`);
    },
  };
  const plugin = { path, manifest, permissions: new Set(["ui.view"]) };
  const invoke = createRemotePluginViewHandler({
    plugins: { getLoaded: (id) => id === manifest.id ? plugin : undefined },
    pluginPanels: { invokeRemoteView: async (...args) => { calls.push(args); return { ok: true }; } },
    getUpdaterLocale: () => "zh-CN",
    getHost: () => host,
    pluginActiveInProject: (id, project) => id === manifest.id && project === projectPath,
  });
  return {
    calls, projectPath, workspacePath, plugin,
    request: (op, options) => invoke({ op, pluginId: manifest.id, viewId: manifest.contributes.views[0].id, sessionId: "s1", ...options }),
  };
}

async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "remote-plugin-view-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "plugin");
  const files = {
    "index.html": `<!doctype html>
<link href='./panel.css?v=1' rel=stylesheet>
<link rel="modulepreload" href="./%73hared.mjs#bundle">
<script src="./panel.js" defer></script>
<script src="./assets/main.js"></script>
<script src="./server.js"></script>
<script src="./linked/outside.mjs"></script>
<!-- <script src="./commented.js"></script> -->
<script>const markup = '<link rel="stylesheet" href="./hidden.css">';</script>`,
    "panel.css": "body { color: blue; }",
    "panel.js": "void 0;",
    "shared.mjs": "export {};",
    "assets/chunks/view.js": "export {};",
    "static/panel.svg": "<svg/>",
    "assets/main.js": "backend entry",
    "assets/private/secret.js": "private",
    "assets/secrets.json": "{}",
    "server.js": "backend helper",
    "commented.js": "commented",
    "hidden.css": "hidden",
    "unreferenced.js": "unreferenced",
  };
  for (const [file, contents] of Object.entries(files)) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  const outside = join(dir, "external");
  await mkdir(outside);
  await writeFile(join(outside, "outside.mjs"), "outside the plugin");
  await symlink(outside, join(root, "linked"), "junction");
  await symlink(outside, join(root, "assets", "linked"), "junction");
  const manifest = { id: "test.panel", main: "assets/main.js", contributes: { views: [{ id: "panel", entry: "index.html" }] } };
  return { ...makeHandler(root, manifest), files };
}

test("弹窗使用独立的 ui.panel 权限和清单尺寸，不借用工作面板授权", async t => {
  const { plugin, request, calls, workspacePath } = await fixture(t);
  const target = { viewId: "@panel" };
  plugin.manifest.ui = { panel: "index.html", title: "设置", width: 512, height: 440 };
  await assert.rejects(request("open", target));
  plugin.permissions = new Set(["ui.panel"]);
  assert.deepEqual((await request("open", target)).panel, { title: "设置", width: 512, height: 440, resizable: true });
  await assert.rejects(request("open"));
  await assert.rejects(request("asset", { ...target, path: "assets/main.js" }));
  await request("invoke", { ...target, channel: "workspace.get" });
  assert.equal(calls.at(-1)[3].workspacePath, workspacePath);
});

test("根目录面板开放入口、显式脚本和样式以及构建静态资源", async (t) => {
  const { request, files } = await fixture(t);
  assert.equal((await request("open")).entry, "index.html");
  for (const [path, mime] of [
    ["index.html", "text/html"], ["panel.js", "text/javascript"], ["shared.mjs", "text/javascript"],
    ["panel.css", "text/css"], ["assets/chunks/view.js", "text/javascript"], ["static/panel.svg", "image/svg+xml"],
  ]) {
    const asset = await request("asset", { path });
    assert.equal(asset.contentType.split(";")[0], mime, path);
    assert.equal(Buffer.from(asset.body, "base64").toString(), files[path], path);
  }
});

test("面板拒绝后台、私有、未引用和越界资源", async (t) => {
  const { request } = await fixture(t);
  for (const path of [
    "assets/main.js", "server.js", "assets/private/secret.js", "assets/secrets.json", "unreferenced.js", "commented.js",
    "hidden.css", "../outside.mjs", "assets/../panel.js", "/panel.js", "linked/outside.mjs", "assets/linked/outside.mjs",
  ]) {
    await assert.rejects(request("asset", { path }), { errorCode: "NOT_FOUND" }, path);
  }
  await assert.rejects(request("open", { sessionId: "s2" }), { errorCode: "NOT_FOUND" });
  await assert.rejects(request("asset", { pluginId: "other.plugin", path: "panel.js" }), { errorCode: "NOT_FOUND" });
});

test("调用把请求会话的项目与实际 worktree 交给原面板桥", async (t) => {
  const { request, calls, projectPath, workspacePath } = await fixture(t);
  const payload = { path: "src" };
  assert.deepEqual(await request("invoke", { channel: "panel.list", payload }), { ok: true });
  assert.deepEqual(calls, [
    ["session.get", { id: "s1", messageLimit: 1, contentLimit: 1 }],
    ["worktree.location", { sessionId: "s1" }],
    ["test.panel", "panel.list", payload, { sessionId: "s1", projectPath, workspacePath }],
  ]);
});

test("内置 PI-Terminal 的实际入口和全部 JS/CSS 可由宿主读取", async () => {
  const root = fileURLToPath(new URL("../resources/plugins/cc.fee.pi-terminal/", import.meta.url));
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  const { request } = makeHandler(root, manifest);
  const { entry } = await request("open");
  assert.equal(entry, "views/index.html");
  const html = await readFile(join(root, entry), "utf8");
  const references = [...html.matchAll(/\b(?:src|href)="\.\/([^"\s]+\.(?:js|css))"/g)].map(([, path]) => path);
  assert.deepEqual(references.sort(), ["assets/view.css", "assets/view.js", "assets/xterm.css"]);
  for (const path of [entry, ...references.map((ref) => `${dirname(entry)}/${ref}`)]) {
    const asset = await request("asset", { path });
    assert.deepEqual(Buffer.from(asset.body, "base64"), await readFile(join(root, path)), path);
  }
});

test("远控会话型视图从主机获取上下文，不接受页面改写会话", async t => {
  const { request, plugin, projectPath, calls } = await fixture(t);
  plugin.manifest.contributes.views[0].scope = "session";
  assert.deepEqual((await request("open")).context, { scope: "session", projectPath, sessionId: "s1" });
  await request("invoke", { channel: "blender.check", payload: { sessionId: "s2" } });
  assert.equal(calls.at(-1)[2].sessionId, "s1");
});

test("宠物面板只额外提供其引用的两个共享模块", async () => {
  const root = fileURLToPath(new URL("../../../plugins/codex-pet/", import.meta.url));
  const { request, plugin } = makeHandler(root, { id: "local.codex-pet", main: "main.cjs", ui: { panel: "ui/index.html" }, contributes: { views: [{ id: "@panel" }] } });
  plugin.permissions.add("ui.panel");
  assert.equal((await request("open")).capabilities.embeddedWidget, true);
  for (const path of ["shared/format.js", "shared/geometry.js"]) assert.ok((await request("asset", { path })).body);
  await assert.rejects(request("asset", { path: "renderer/index.js" }));
});

test("远端画布绑定真实会话，不依赖浏览器插件，引用只交给发起端", async t => {
  const { RemoteCanvas } = await import("../electron/main/remote-canvas.ts");
  const root = fileURLToPath(new URL("../../../plugins/canvas-bridge/", import.meta.url));
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  const plugin = { path: root, manifest, permissions: new Set(manifest.permissions) };
  const host = { call: async (_, { id }) => ({ session: { projectPath: root, remoteWorkspace: id === "ssh" } }) };
  const windows = [];
  const remoteCanvas = new RemoteCanvas(() => {
    const guest = new EventEmitter();
    const wc = guest.webContents = new EventEmitter();
    wc.mainFrame = {};
    wc.id = windows.length + 1;
    wc.send = (channel, data) => { guest.event = { channel, data }; };
    wc.ipc = { handle: (_, fn) => { guest.invoke = (channel, payload) => fn({ senderFrame: wc.mainFrame }, channel, payload); } };
    wc.loadURL = async url => { guest.url = new URL(url); };
    wc.setWindowOpenHandler = () => {};
    wc.isDestroyed = guest.isDestroyed = () => !!guest.closed;
    guest.destroy = () => { guest.closed = true; guest.emit("closed"); };
    guest.setContentSize = (w, h) => { guest.size = [w, h]; };
    wc.debugger = Object.assign(new EventEmitter(), {
      attach() { this.live = true; }, detach() { this.live = false; }, isAttached() { return this.live; },
      async sendCommand(method) {
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 600, clientHeight: 480 } };
        if (method === "Page.captureScreenshot") return { data: "jpeg" };
      },
    });
    windows.push(guest);
    return guest;
  });
  t.after(() => remoteCanvas.dispose());
  const invoke = createRemotePluginViewHandler({
    pluginViews: { remoteCanvas }, plugins: { getLoaded: id => id === manifest.id ? plugin : undefined },
    getHost: () => host, getUpdaterLocale: () => "zh-CN", getPluginPanelTheme: () => "dark",
    pluginActiveInProject: (id, project) => id === manifest.id && project === root,
    pluginPanels: { async invokeRemoteView(id, channel, input, scope) {
      assert.equal(id, manifest.id);
      assert.equal(input.sessionId, "s1");
      assert.equal(scope.sessionId, "s1");
      if (channel === "canvas.resolveReferences") return [{ label: "节点", data: { nodeId: "n1" }, viewId: "canvas", location: "n1" }];
      return channel;
    } },
  });
  const send = (streamId, payload, sessionId = "s1") => invoke({ op: "browser", streamId, sessionId, payload });
  const start = { action: "start", surface: "canvas", width: 600, height: 480, clientId: "one" };
  await assert.rejects(send("gone", start, "ssh"));
  assert.equal((await send("a", start)).tabId, "canvas");
  await send("b", { ...start, clientId: "two" });
  const [first, second] = windows;
  assert.equal(first.url.protocol, "file:");
  assert.equal(first.url.searchParams.get("piSessionId"), "s1");
  assert.equal(first.url.searchParams.get("piViewScope"), "session");
  assert.equal(await first.invoke("canvas.connect", { sessionId: "other" }), "canvas.connect");
  remoteCanvas.reveal("s1", first.webContents.id, "节点定位");
  assert.equal(first.event.data.path, "节点定位");
  assert.equal(second.event, undefined);
  assert.throws(() => remoteCanvas.reveal("s2", first.webContents.id, "其他会话"));
  await assert.rejects(send("a", { action: "navigate", url: "about:blank" }));
  const result = first.invoke("canvas.reference", {});
  const other = await send("b", { action: "next" });
  assert.equal(other.state.canvasOffer, undefined);
  const { state: { canvasOffer } } = await send("a", { action: "next" });
  assert.equal(canvasOffer.references[0].label, "节点");
  await send("a", { action: "canvasAnswer", answer: { requestId: canvasOffer.requestId, inserted: 1 } });
  assert.deepEqual(await result, { inserted: 1 });
  await send("a", { action: "stop" });
  await send("c", { ...start, width: 480 });
  assert.equal(windows.length, 2);
  assert.deepEqual(first.size, [480, 480]);
  remoteCanvas.closeContext({ sessionId: "s1" });
  assert.ok(first.closed && second.closed);
});
