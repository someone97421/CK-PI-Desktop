import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../plugins/canvas-bridge/", import.meta.url));
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const config = read("mcp.json").mcpServers.canvas;

async function client(t, home, name) {
  const child = spawn(process.execPath, config.args.map(arg => arg.replace("${PLUGIN_ROOT}", root)), {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const notifications = [];
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: ++id }) + "\n");
    for (;;) {
      const line = await output.next();
      assert.equal(line.done, false, "MCP 进程提前退出");
      const message = JSON.parse(line.value);
      if (message.method) { notifications.push(message.method); continue; }
      assert.equal(message.id, id);
      return message;
    }
  }
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1" } });
  assert.equal(init.result.capabilities.tools.listChanged, true);
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  const list = async () => (await rpc("tools/list")).result.tools;
  const { url } = (await call("canvas_open")).structuredContent;
  function post(route, data, origin = new URL(url).origin) {
    return fetch(url + route, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(data) });
  }
  async function tab(key) {
    const stream = await fetch(`${url}events?tab=${key}`);
    const rows = createInterface({ input: Readable.fromWeb(stream.body) })[Symbol.asyncIterator]();
    return async () => {
      for (;;) {
        const { value: line, done } = await rows.next();
        assert.equal(done, false, "面板事件流提前关闭");
        if (line.startsWith("data: ")) return JSON.parse(line.slice(6));
      }
    };
  }
  return { rpc, call, list, post, tab, notifications, url, capabilities: init.result.capabilities, async close() {
    const exit = once(child, "exit");
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  } };
}

async function canvas(t, nas) {
  const calls = [];
  const token = nas === "new" ? `mcp.user.${"x".repeat(43)}` : "test-token";
  const names = ["canvas_context", "canvas_read_skill", "canvas_quick_create_node", "canvas_import_asset", "canvas_view_images",
    "canvas_work_state", "canvas_prepare_generation", "canvas_card_reviews", "canvas_begin_turn", "canvas_ack_card_review", "canvas_asset"];
  const tools = names.map(name => ({ name, description: name, inputSchema: { type: "object", properties: { projectId: {}, pageId: {} }, required: ["projectId"] } }));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const ok = (data, extra = []) => res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ data }) }, ...extra], structuredContent: { data } }));
    const reply = data => res.end(JSON.stringify({ success: true, data }));
    if (req.url === "/api/agent/instance") return nas ? res.writeHead(401).end("{}") : reply({});
    if (req.url === "/__gateway/api/login") {
      assert.equal(body.password, "mock-password");
      res.setHeader("set-cookie", "nas=mock-cookie");
      return reply({ role: "user" });
    }
    if (req.url === "/api/agent/browser-session") {
      if (nas) assert.match(req.headers.cookie, /nas=mock-cookie/);
      res.setHeader("set-cookie", "page=local");
      return reply({});
    }
    if (req.url === "/api/agent/connections") return reply({ token });
    if (req.url === "/__gateway/api/mcp-install-ticket") {
      assert.equal(nas, "old");
      return reply({ ticket: "test-ticket" });
    }
    if (req.url === "/assets/A/example.png") {
      assert.match(req.headers.cookie, /page=local/);
      return res.end("pixels");
    }
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.headers["x-canvas-mcp-ticket"], nas === "old" ? "test-ticket" : undefined);
    if (req.url === "/api/agent/tools") return reply({ tools });
    if (req.url === "/api/projects/A/agent/sessions/work/card-reviews/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end('event: card-review\ndata: {"confirmationId":"other"}\n\nevent: card-review\ndata: {"confirmationId":"card"}\n\n');
    }
    assert.equal(req.url, "/api/agent/tools/call");
    calls.push(body);
    if (body.name === "canvas_prepare_generation") return ok({ id: "card", status: "pending" });
    if (body.name === "canvas_work_state") return ok({ confirmations: [{ workSessionId: "work", items: [{ taskId: "task" }] }], tasks: [{ id: "task", status: "succeeded" }] });
    if (body.name === "canvas_asset") return ok({ filename: "example.png" });
    if (body.name === "canvas_view_images") return ok({}, [{ type: "image", mimeType: "image/png", data: "YWJj" }]);
    if (body.name === "canvas_quick_create_node") return res.end(JSON.stringify({ isError: true, content: [], structuredContent: { code: "VALIDATION_FAILED" } }));
    return ok(body.arguments);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { address: `http://127.0.0.1:${server.address().port}`, calls };
}

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-portable-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("双端清单、工具发现、选中页、素材、送审和断开均通过实际 stdio 入口", { timeout: 10000 }, async t => {
  assert.equal(config.command, "node");
  assert.deepEqual(read("mcp_config.json").mcpServers.canvas.args, config.args);
  const home = temporaryHome(t);
  const { address, calls } = await canvas(t);
  const host = await client(t, home, "codex-mcp-client");
  const tools = await host.list();
  const open = tools.find(tool => tool.name === "canvas_open");
  assert.equal(open._meta, undefined);
  assert.equal(host.capabilities.resources, undefined);
  assert.deepEqual((await host.rpc("resources/list")).result.resources, []);
  assert.equal((await host.rpc("resources/read", { uri: "ui://canvas-bridge/workspace.html" })).error.code, -32002);
  assert.match(await (await fetch(host.url)).text(), /连接画布/);
  const next = await host.tab("first");
  assert.deepEqual(await next(), {});
  assert.equal((await host.post("connect", { address }, "https://invalid.test")).status, 403);
  assert.equal((await host.post("connect", { address })).status, 204);
  const { channel } = await next();
  const connected = await host.list();
  assert.deepEqual(connected.find(tool => tool.name === "canvas_open"), open);
  const names = connected.map(tool => tool.name);
  assert.ok(names.includes("canvas_read_skill"));
  assert.ok(!names.includes("canvas_begin_turn") && !names.includes("canvas_ack_card_review"));
  assert.equal((await host.rpc("tools/call", { name: "canvas_begin_turn" })).error.code, -32602);
  assert.deepEqual(host.notifications, ["notifications/tools/list_changed"]);
  const context = { projectId: "A", pageId: "page", selectedNodeIds: ["node"] };
  await host.post("context", { channel, tab: "first", context });
  assert.deepEqual((await host.call("canvas_open")).structuredContent.pages, [context]);
  await host.call("canvas_context");
  assert.deepEqual(calls.at(-1).arguments, { projectId: "A", pageId: "page" });
  await host.call("canvas_context", { projectId: "B" });
  assert.deepEqual(calls.at(-1).arguments, { projectId: "B" });
  const filePath = path.join(home, "original.png");
  await host.call("canvas_download_asset", { assetId: "id", filePath });
  assert.equal(fs.readFileSync(filePath, "utf8"), "pixels");
  assert.equal((await host.call("canvas_download_asset", { assetId: "id", filePath })).isError, true);
  await host.call("canvas_import_asset", { filePath });
  assert.equal(calls.at(-1).arguments.base64, Buffer.from("pixels").toString("base64"));
  assert.ok(!("filePath" in calls.at(-1).arguments));
  assert.equal((await host.call("canvas_view_images")).content[1].type, "image");
  assert.equal((await host.call("canvas_quick_create_node")).structuredContent.code, "VALIDATION_FAILED");
  const work = { workSessionId: "work" };
  assert.equal((await host.call("canvas_prepare_generation", work)).structuredContent.data.status, "pending");
  assert.equal((await next()).confirmationId, "card");
  assert.equal((await host.call("canvas_wait_for_work", work)).structuredContent.status, "settled");
  const other = await host.tab("second");
  await other();
  await host.post("context", { channel, tab: "second", context: { projectId: "B" } });
  assert.equal((await host.call("canvas_context")).isError, true);
  assert.equal((await host.post("disconnect", { channel })).status, 204);
  assert.equal((await host.post("context", { channel, tab: "first", context })).status, 400);
  assert.deepEqual(await host.list(), tools);
  await host.close();
});

for (const nas of ["new", "old"]) test(`NAS ${nas}：凭据隔离、重启恢复及显式断开`, { timeout: 10000 }, async t => {
  const home = temporaryHome(t);
  const { address } = await canvas(t, nas);
  const first = await client(t, home, "antigravity");
  const response = await first.post("connect", { address, username: "user", password: "mock-password", remember: "on" });
  assert.equal(response.status, 204);
  assert.doesNotMatch(JSON.stringify(await first.call("canvas_open")), /mock-password|mock-cookie|test-token|test-ticket|mcp\.user/);
  await first.close();
  const other = await client(t, home, "codex");
  assert.equal((await other.list()).find(tool => tool.name === "canvas_open")._meta, undefined);
  assert.equal((await other.call("canvas_open")).structuredContent.connected, false);
  await other.close();
  const second = await client(t, home, "antigravity");
  assert.ok((await second.list()).some(tool => tool.name === "canvas_context"));
  const next = await second.tab("restored");
  const { channel } = await next();
  await second.post("disconnect", { channel });
  assert.deepEqual(fs.readdirSync(path.join(home, ".canvas-bridge")), []);
  await second.close();
});

test("MCP Apps 只初始化一次，页面重载后仍可主动引用节点", { timeout: 5000 }, async t => {
  const host = await client(t, temporaryHome(t), "antigravity");
  const { runInNewContext } = await import("node:vm");
  const open = (await host.list()).find(tool => tool.name === "canvas_open");
  assert.deepEqual(host.capabilities.resources, {});
  assert.equal(open._meta["com.google.antigravity/ui"].entrypoints[0].type, "aux_pane");
  assert.equal((await host.rpc("resources/list")).result.resources[0].uri, open._meta.ui.resourceUri);
  const app = (await host.rpc("resources/read", { uri: open._meta.ui.resourceUri })).result.contents[0];
  assert.ok(app.text.includes(host.url));
  const messages = [];
  const parent = { postMessage: data => messages.push(data) };
  let receive, channel;
  const frame = { contentWindow: { postMessage(data, origin, ports) {
    assert.equal(origin, new URL(host.url).origin);
    channel = ports[0];
  } } };
  t.after(() => channel?.close());
  runInNewContext(app.text.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { querySelector: () => frame }, parent, MessageChannel,
    addEventListener: (_, callback) => { receive = callback; },
  });
  assert.equal(messages[0].method, "ui/initialize");
  receive({ source: parent, data: { jsonrpc: "2.0", id: 1, result: { hostCapabilities: { updateModelContext: {} } } } });
  assert.equal(messages[1].method, "ui/notifications/initialized");
  assert.ok(!("id" in messages[1]));
  frame.onload();
  assert.equal(messages.length, 2);
  channel.postMessage({ projectId: "A", nodes: [{ id: "node" }] });
  await t.waitFor(() => assert.equal(messages.length, 3));
  assert.equal(messages[2].method, "ui/update-model-context");
  assert.equal(JSON.parse(messages[2].params.content[0].text).nodes[0].id, "node");
  await host.close();
});
