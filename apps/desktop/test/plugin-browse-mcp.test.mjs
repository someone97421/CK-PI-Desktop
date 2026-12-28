import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { BrowseMcpRoutes } = await import("../electron/main/plugin-browse-mcp.ts");
const { McpServerClient } = await import("../electron/main/plugin-mcp.ts");

const a = "browser_A-123456";
const b = "browser_B-123456";
const bind = (sessionId, browserId, automatic = false) => ({ action: "bind", sessionId, browserId, automatic });
const online = (browserId, port) => ({ action: "online", browserId, leaseId: randomUUID(), port });

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "browse-routes-"));
  const routes = new BrowseMcpRoutes(dir);
  const children = [];
  const options = {
    pluginId: "local.lan-remote-control",
    rootPath: dir,
    server: { id: "browse", transport: "stdio", command: "node" },
    values: { OPENCODE_BROWSER_PORT: "19988" },
    spawnImpl(_command, _args, { env }) {
      const child = Object.assign(new EventEmitter(), {
        env, stdin: new PassThrough(), stdout: new PassThrough(), calls: 0,
        kill() { this.killed = true; queueMicrotask(() => this.emit("exit", 0)); },
      });
      children.push(child);
      child.stdin.on("data", chunk => {
        const { method, id } = JSON.parse(chunk.toString());
        if (id === undefined) return;
        if (method === "tools/call") child.calls++;
        const result = method === "tools/list" ? { tools: [{ name: "click" }] }
          : method === "tools/call" ? { port: env.OPENCODE_BROWSER_PORT } : {};
        queueMicrotask(() => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"));
      });
      return child;
    },
  };
  const local = new McpServerClient(options);
  t.after(() => {
    routes.close();
    local.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, routes, children, call: (id, router = routes) => router.call(id, local, options, "click", {}) };
}

test("跨机侧栏先收到引用来源时首条消息预绑定，握手前绝不调用本机", async t => {
  const { routes, call, children } = setup(t);
  const { IPC } = await import("@pi-desktop/shared");
  const { connectBrowse, noteBrowseSource, prepareBrowsePrompt, receiveBrowse } = await import("../src/lib/remote-browse.ts");
  const ws = Object.assign(new EventTarget(), {
    readyState: WebSocket.OPEN,
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type === "browse-disconnect") return;
      const result = routes.handle(frame);
      queueMicrotask(() => receiveBrowse(ws, { ...frame, result }));
    },
  });
  globalThis.window = new EventTarget();
  globalThis.parent = { postMessage() {} };
  t.after(() => {
    ws.dispatchEvent(new Event("close"));
    delete globalThis.window;
    delete globalThis.parent;
  });
  connectBrowse(ws, "connection", "chrome-extension://example", []);
  noteBrowseSource(ws, a);
  await prepareBrowsePrompt(IPC.invoke.agentPrompt, { sessionId: "remote" });
  await assert.rejects(call("remote"), /离线/);
  assert.equal(children.length, 0);
  window.dispatchEvent(Object.assign(new Event("message"), {
    source: parent, origin: "chrome-extension://example",
    data: { type: "pi-desktop:browse-disconnect", connectionId: "connection", browserId: a },
  }));
  await prepareBrowsePrompt(IPC.invoke.agentPrompt, { sessionId: "disconnected" });
  await assert.rejects(call("disconnected"), /离线/);
  routes.handle(online(a, 40101));
  assert.deepEqual(await call("remote"), { port: "40101" });
  routes.handle(bind("local", null));
  await prepareBrowsePrompt(IPC.invoke.agentPrompt, { sessionId: "local" });
  assert.deepEqual(await call("local"), { port: "19988" });
});

test("自动绑定不覆盖手动选择；离线和重启保留绑定，不误用本机", async t => {
  const { routes, call, dir, children } = setup(t);
  assert.deepEqual(routes.handle({ action: "get", sessionId: "s" }), { browserId: null, bound: false });
  assert.deepEqual(routes.handle(bind("s", a, true)), { browserId: a, bound: true });
  assert.deepEqual(routes.handle(bind("s", b, true)), { browserId: a, bound: true });
  routes.handle(bind("local", null));
  routes.close();
  const restarted = new BrowseMcpRoutes(dir);
  assert.deepEqual(restarted.handle(bind("local", a, true)), { browserId: null, bound: true });
  await assert.rejects(call("s", restarted), /离线/);
  assert.equal(children.length, 0);
  assert.deepEqual(await call("local", restarted), { port: "19988" });
  assert.deepEqual(await call("fresh", restarted), { port: "19988" });
  assert.equal(children.length, 1);
});

test("按设备复用连接，替换、迟到下线及卸载按租约隔离", async t => {
  const { routes, children, call, dir } = setup(t);
  const first = online(a, 40101);
  routes.handle(first);
  routes.handle(online(b, 40102));
  routes.handle(bind("s", a));
  routes.handle(bind("same", a));
  routes.handle(bind("other", b));
  const results = await Promise.all([call("s"), call("same"), call("other")]);
  assert.deepEqual(results.map(r => r.port), ["40101", "40101", "40102"]);
  assert.equal(children.length, 2);
  assert.equal(children[0].env.OPENCODE_BROWSER_HOME, join(dir, "remote-browse", first.leaseId));
  assert.equal(children[0].env.OPENCODE_BROWSER_TOOLS, "all");
  const next = online(a, 40103);
  routes.handle(next);
  assert.ok(children[0].killed);
  routes.handle({ ...first, action: "offline" });
  assert.deepEqual(await call("s"), { port: "40103" });
  routes.handle({ ...next, action: "offline" });
  assert.ok(children[2].killed);
  await assert.rejects(call("same"), /离线/);
  assert.equal(children[1].killed, undefined);
  routes.close();
  assert.ok(children[1].killed);
});

test("等待握手时切换目标不会转发或重放原请求", async t => {
  const { routes, children, call } = setup(t);
  routes.handle(online(a, 40101));
  routes.handle(bind("s", a));
  const pending = call("s");
  routes.handle(bind("s", null));
  routes.handle(bind("s", a));
  await assert.rejects(pending, /已切换/);
  assert.equal(children.length, 1);
  assert.equal(children[0].calls, 0);
});

test("拒绝无效设备、租约及端口，损坏的持久化文件不回退本机", async t => {
  const { routes, children, call, dir } = setup(t);
  for (const bad of [bind("s", "../browser_A-123456"), online(a, 0), { ...online(a, 40101), leaseId: "../escape" }]) {
    assert.throws(() => routes.handle(bad), { code: "INVALID_PARAMS" });
  }
  writeFileSync(join(dir, "browse-bindings.json"), "{");
  await assert.rejects(call("s", new BrowseMcpRoutes(dir)), SyntaxError);
  assert.equal(children.length, 0);
});
