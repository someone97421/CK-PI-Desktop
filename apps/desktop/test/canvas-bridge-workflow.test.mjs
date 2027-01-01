import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(raw ? JSON.parse(raw) : {});
    });
    req.on("error", reject);
  });
}

function mcpOk(structuredContent, extraContent = []) {
  return {
    success: true,
    data: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, ...extraContent],
      structuredContent,
      isError: false,
    },
  };
}

function mcpErr(structuredContent) {
  return {
    success: true,
    data: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError: true,
    },
  };
}

test("canvas-bridge delegates quick workflow tools to native canvas MCP while preserving reference activation, session reuse, validation details, and confirmation wait", async () => {
  const toolCalls = [];
  let workStateReads = 0;
  let workState;

  const remoteTools = [
    {
      name: "canvas_quick_inspect",
      description: "native quick inspect",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          nodeId: { type: "string" },
          nodeIds: { type: "array", items: { type: "string" }, maxItems: 10 },
          imageDetail: { type: "string", enum: ["thumbnail", "original"] },
          includeImages: { type: "boolean" },
        },
        required: ["projectId"],
      },
    },
    {
      name: "canvas_quick_create_node",
      description: "native quick create",
      annotations: { readOnlyHint: false },
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          workSessionId: { type: "string" },
          nodeType: { type: "string" },
          data: { type: "object" },
          prepareGeneration: { type: "boolean" },
          providerConfigId: { type: "string" },
        },
        required: ["projectId", "nodeType", "data"],
      },
    },
    {
      name: "canvas_view_images",
      description: "view images",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] },
    },
    {
      name: "canvas_view_video",
      description: "view video",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { projectId: {}, assetId: {}, includeAudio: {} }, required: ["projectId", "assetId"] },
    },
    {
      name: "canvas_prepare_generation",
      description: "prepare generation",
      annotations: { readOnlyHint: false },
      inputSchema: { type: "object", properties: { projectId: { type: "string" }, workSessionId: { type: "string" } }, required: ["projectId", "workSessionId"] },
    },
    {
      name: "canvas_wait_for_work",
      description: "should not override local tool",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: {} },
    },
  ];

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/agent/instance" && req.method === "GET") return send(200, { success: true, data: { brandId: "canvas" } });
    if (req.url === "/api/agent/browser-session" && req.method === "POST") return send(200, { success: true, data: {} });
    if (req.url === "/api/agent/connections" && req.method === "POST") return send(200, { success: true, data: { token: "test-token" } });
    if (req.url === "/api/agent/tools" && req.method === "GET") return send(200, { success: true, data: { tools: remoteTools } });
    if (req.url === "/api/agent/tools/call" && req.method === "POST") {
      const { name, arguments: args } = await readJsonBody(req);
      toolCalls.push({ name, args });
      const image = id => ({ type: "image", mimeType: "image/webp", data: Buffer.from(id).toString("base64") });
      if (name === "canvas_prepare_generation") return send(200, mcpOk({ data: { id: "conf-2", status: "pending" } }));
      if (name === "canvas_work_heartbeat") return send(200, mcpOk({ data: {} }));
      if (name === "canvas_node_details") return send(200, mcpOk({ data: { nodes: [
        { node: { id: "video", type: "video-asset", data: { assetId: "clip" } } },
      ] } }));
      if (name === "canvas_view_video") {
        const content = [image("sheet")];
        if (args.includeAudio && args.assetId !== "silent") content.push({ type: "audio", mimeType: "audio/mpeg", data: "YWJj" });
        return send(200, mcpOk({ success: true, assetId: args.assetId }, content));
      }
      if (name === "canvas_view_images") {
        if (args.assetIds.includes("missing")) return send(200, mcpErr({ code: "NOT_READY", error: "素材未就绪" }));
        return send(200, mcpOk({ success: true, assets: args.assetIds.map(assetId => ({ assetId, mode: args.detail })) }, args.assetIds.map(image)));
      }
      if (name === "canvas_quick_inspect") {
        if (args.nodeIds) {
          const nodes = args.nodeIds.map(id => ({ id, assetId: id.split(":")[0] }));
          const assets = [...new Set(nodes.map(node => node.assetId))].slice(0, 6);
          const first = assets.filter(id => !id.startsWith("video-"));
          return send(200, mcpOk({ success: true, data: { nodes } }, first.map(image)));
        }
        return send(200, mcpOk(
          {
            success: true,
            data: {
              projectId: args.projectId,
              recommended: { nodeType: "image-gen", accounts: [{ id: "cfg-1", name: "主号" }] },
            },
          },
          args.includeImages ? [{ type: "image", mimeType: "image/webp", data: "AAAA" }] : [],
        ));
      }
      if (name === "canvas_quick_create_node") {
        if (args.data?.mode === "invalid") {
          return send(200, mcpErr({
            success: false,
            code: "VALIDATION_FAILED",
            error: "参数预校验失败",
            data: {
              phase: "validation",
              projectId: args.projectId,
              workSessionId: "ws-reused",
              invalidFields: [{ key: "outputFormat", reason: "transparent requires png" }],
              fields: [{ key: "outputFormat", options: ["png"] }],
            },
          }));
        }
        if (args.data?.mode === "prepare-error") {
          return send(200, mcpOk({
            success: true,
            data: {
              projectId: args.projectId,
              workSessionId: args.workSessionId,
              nodeId: "node-err",
              generationError: { success: false, code: "CONFIG_NOT_AVAILABLE", error: "指定账号不可用" },
            },
          }));
        }
        return send(200, mcpOk({
          success: true,
          data: {
            projectId: args.projectId,
            workSessionId: args.workSessionId || "ws-new",
            nodeId: "node-1",
            generation: args.prepareGeneration ? { id: "conf-1", status: "pending" } : undefined,
          },
        }));
      }
      if (name === "canvas_work_state") {
        workStateReads += 1;
        if (workState) return send(200, mcpOk({ data: workState }));
        return send(200, mcpOk({
          success: true,
          data: {
            confirmations: [{
              id: "conf-1",
              workSessionId: args.workSessionId,
              items: [{ nodeId: "node-1", status: "submitted", taskId: "task-1" }],
            }],
            tasks: [{ id: "task-1", status: "succeeded" }],
          },
        }));
      }
      return send(404, { success: false, error: `unexpected tool ${name}` });
    }
    send(404, { success: false, error: "not found" });
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-bridge-test-"));
  const registeredTools = new Map();
  const previousPi = globalThis.pi;

  const capabilities = { viewCapture: true, composerInsertReferences: true };
  globalThis.pi = {
    app: { getCapabilities: async () => capabilities },
    plugin: { getDataPath: async () => dataDir },
    agent: {
      registerTool: async def => { registeredTools.set(def.name, def); },
      unregisterTool: async name => { registeredTools.delete(name); },
    },
    commands: { register: async () => {}, unregister: async () => {} },
    session: { getActive: async () => null },
    ui: { revealView: async () => {} },
    composer: { insertReferences: async () => ({}) },
    views: { capture: async () => ({ width: 100, height: 100, mimeType: "image/png", data: "" }) },
  };

  const pluginPath = require.resolve("../../../plugins/canvas-bridge/main.cjs");
  delete require.cache[pluginPath];
  const plugin = require(pluginPath);

  try {
    await plugin.onLoad();
    assert.equal(registeredTools.has("canvas_quick_inspect"), false);
    assert.equal(registeredTools.has("canvas_quick_create_node"), false);
    assert.equal(registeredTools.has("canvas_wait_for_work"), true);

    const state = await plugin.onPanelInvoke("canvas.connect", { sessionId: "s-1", address, kind: "local" });
    assert.equal(state.status, "connected");
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "connections.json"), "utf8"));
    assert.equal(saved.agentTokens[JSON.stringify(["s-1", state.activeProfileId])], "test-token");
    assert.doesNotMatch(JSON.stringify(state), /test-token/);
    await plugin.onPanelInvoke("canvas.context", {
      sessionId: "s-1",
      channel: state.channel,
      context: { projectId: "proj-1", projectName: "测试项目", pageId: "p-1", selectedNodeIds: [], viewport: {} },
    });

    assert.equal(registeredTools.get("canvas_quick_inspect")?.activateOnReference, true);
    assert.equal(registeredTools.get("canvas_quick_inspect")?.risk, "low");
    assert.equal(registeredTools.get("canvas_quick_create_node")?.activateOnReference, true);
    assert.equal(registeredTools.get("canvas_quick_create_node")?.risk, "medium");
    assert.equal(registeredTools.get("canvas_wait_for_work")?.description.includes("should not override"), false);

    const inspectOut = await registeredTools.get("canvas_quick_inspect").execute(
      { nodeId: "asset-1", includeImages: true },
      { sessionId: "s-1" },
    );
    assert.equal(inspectOut.images.length, 1);
    assert.equal(JSON.parse(inspectOut.text).data.recommended.accounts[0].id, "cfg-1");
    assert.equal(toolCalls.at(-1).args.imageDetail, "thumbnail");
    const ctx = { sessionId: "s-1" };
    const inspect = registeredTools.get("canvas_quick_inspect").execute;
    await inspect({ nodeId: "one", includeImages: true, imageDetail: "original" }, ctx);
    assert.equal(toolCalls.at(-1).args.imageDetail, "original");
    const first = ["a", "b", "c", "d", "e", "f"];
    const batch = await inspect({ nodeIds: [...first, "a:copy", "g", "h", "i"], includeImages: true }, ctx);
    assert.deepEqual(toolCalls.at(-1).args, { projectId: "proj-1", assetIds: ["g", "h", "i"], detail: "thumbnail" });
    assert.deepEqual(batch.images.map(item => Buffer.from(item.data, "base64").toString()), [...first, "g", "h", "i"]);
    const partial = await inspect({ nodeIds: [...first, "missing"], includeImages: true }, ctx);
    assert.equal(partial.images.length, 6);
    assert.match(partial.text, /素材未就绪/);
    const mixed = await inspect({ nodeIds: [...first.map(id => `video-${id}`), "g"], includeImages: true }, ctx);
    assert.equal(mixed.images.length, 1);
    assert.match(mixed.text, /video-a/);
    const video = registeredTools.get("canvas_view_video").execute;
    const silent = await video({ assetId: "silent", includeAudio: true }, ctx);
    assert.equal(JSON.parse(silent.text).audioStatus, "画布未返回音轨");
    const audioFilePath = path.join(dataDir, "preview.mp3");
    const exported = await video({ assetId: "clip", audioFilePath }, ctx);
    assert.equal(exported.images.length, 1);
    assert.equal(JSON.parse(exported.text).audioFilePath, audioFilePath);
    assert.equal(fs.readFileSync(audioFilePath, "utf8"), "abc");
    await assert.rejects(video({ assetId: "clip", audioFilePath }, ctx), { code: "EEXIST" });

    const invalidOut = await registeredTools.get("canvas_quick_create_node").execute(
      { nodeType: "image-gen", data: { mode: "invalid" } },
      { sessionId: "s-1" },
    );
    assert.equal(invalidOut.code, "VALIDATION_FAILED");
    assert.equal(invalidOut.data.invalidFields[0].key, "outputFormat");

    const created = await registeredTools.get("canvas_quick_create_node").execute(
      { nodeType: "image-gen", data: { prompt: "ok" }, prepareGeneration: true, providerConfigId: "cfg-1", wait: "completed" },
      { sessionId: "s-1", log: () => {} },
    );
    const createCall = toolCalls.find(c => c.name === "canvas_quick_create_node" && c.args.providerConfigId === "cfg-1");
    assert.equal(createCall.args.workSessionId, "ws-reused");
    assert.equal(createCall.args.providerConfigId, "cfg-1");
    assert.equal(workStateReads, 1);
    assert.equal(created.data.generation.followUp.status, "settled");

    const prepErr = await registeredTools.get("canvas_quick_create_node").execute(
      { nodeType: "image-gen", data: { mode: "prepare-error" }, prepareGeneration: true, providerConfigId: "bad-cfg" },
      { sessionId: "s-1", log: () => {} },
    );
    assert.equal(prepErr.data.generationError.code, "CONFIG_NOT_AVAILABLE");
    assert.equal(workStateReads, 1);

    const preview = registeredTools.get("canvas_quick_review").execute;
    const oldVideo = await preview({ nodeIds: ["video"] }, ctx);
    assert.equal(oldVideo.audio, undefined);
    assert.equal(toolCalls.at(-1).args.includeAudio, false);
    assert.match((await video({ assetId: "clip", includeAudio: true }, ctx)).text, /audioFilePath/);
    capabilities.pluginToolAudio = capabilities.pluginContactSheet = true;
    globalThis.pi.agent.contactSheet = async images => ({ mimeType: "image/png", data: String(images.length) });
    const mixedReview = await preview({ nodeIds: ["video"], assetIds: [...first, "g"] }, ctx);
    assert.equal(mixedReview.audio.data, "YWJj");
    assert.equal(mixedReview.images.length, 3);
    assert.equal(mixedReview.images[1].data, "6");
    const withAudio = await video({ assetId: "clip", includeAudio: true }, ctx);
    assert.equal(withAudio.audio.data, "YWJj");
    assert.ok(!withAudio.text.includes("YWJj"));

    const keys = [];
    const tracking = { ...ctx, trackTask: async key => { keys.push(key); return true; } };
    const tracked = await registeredTools.get("canvas_quick_create_node").execute({
      nodeType: "image-gen", data: { prompt: "私人正文" }, prepareGeneration: true,
    }, tracking);
    assert.equal(tracked.data.generation.followUp.status, "tracked");
    const prepared = await registeredTools.get("canvas_prepare_generation").execute({ workSessionId: "ws-reused", wait: "none" }, tracking);
    assert.equal(prepared.followUp.status, "tracked");
    assert.equal(keys.length, 2);
    assert.doesNotMatch(keys.join(), /私人正文|test-token/);
    assert.equal(workStateReads, 1);
    const workSessionId = "ws-reused";
    workState = { confirmations: [
      { id: "historical", workSessionId, items: [{ nodeId: "a", taskId: "old" }] },
      { id: "conf-1", workSessionId, items: [{ id: "i", nodeId: "a", taskId: "t" }] },
      { id: "conf-2", workSessionId, items: [
        { id: "j", nodeId: "b", status: "failed", error: "生成失败" },
        { id: "k", nodeId: "c", decision: "skip" }, { id: "l", nodeId: "d", decision: "reject" },
      ] },
    ], tasks: [
      { id: "old", status: "succeeded", result: { outputAssetIds: ["old-output"] } },
      { id: "t", nodeId: "a", projectId: "proj-1", status: "succeeded", result: { outputAssetIds: ["new", "other"], primaryOutputAssetId: "new" },
        agentContext: { workSessionId, itemId: "unrelated", confirmationId: "conf-1" } },
    ] };
    const check = canReport => plugin.onTaskCheck({ ...ctx, keys, canReport });
    assert.deepEqual(await check(false), { completed: [] });
    assert.equal(toolCalls.at(-1).name, "canvas_work_heartbeat");
    assert.equal(workStateReads, 2);
    workState.tasks[1].agentContext.itemId = "i";
    assert.deepEqual(await check(false), { completed: [] });
    assert.equal(toolCalls.at(-1).name, "canvas_work_state");
    const done = await check(true);
    assert.deepEqual(done.completed, keys);
    assert.deepEqual(JSON.parse(done.report.text).outcomes.map(item => item.status), ["succeeded", "failed", "skip", "reject"]);
    assert.deepEqual(toolCalls.at(-1).args.assetIds, ["new", "other"]);
    assert.equal(done.report.images.length, 2);
    let stopped;
    globalThis.pi.agent.stopTasks = async id => { stopped = id; };
    await plugin.onPanelInvoke("canvas.context", { ...ctx, channel: state.channel, context: { projectId: "other" } });
    assert.equal(stopped, ctx.sessionId);
    assert.deepEqual(await check(true), { completed: keys });
  } finally {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("送审卡兼容单张和批量分页回执，查询可找回原单，不重放写入或复制卡片", async t => {
  const { CanvasConnection } = require("../../../plugins/canvas-bridge/connection.cjs");
  const tools = new Map(), calls = [], refreshes = [];
  const projectId = "project", workSessionId = "work", sessionId = "session";
  const single = { id: "one", projectId, workSessionId, status: "pending", items: [{ id: "a", nodeId: "a", status: "pending" }] };
  const batch = { ...single, id: "two", items: [...single.items, { id: "b", nodeId: "b", status: "pending" }] };
  const state = { confirmations: [single, batch], tasks: [] };
  const results = {
    canvas_quick_create_node: { workSessionId, generation: single }, canvas_prepare_generation: batch,
    canvas_work_state: state, canvas_confirmation: { ...batch, tasks: [] },
  };
  t.mock.method(CanvasConnection.prototype, "connect", async function () {
    this.tools = Object.keys(results).map(name => ({ name, inputSchema: { properties: { projectId: {} } } }));
  });
  let expired = false;
  t.mock.method(CanvasConnection.prototype, "callTool", async (name, args) => {
    calls.push(name);
    const { resultId = name, offset = 0 } = args;
    if (expired && name === "canvas_read_result") return mcpErr({ code: "RESULT_UNAVAILABLE", error: "快照已过期" });
    const json = JSON.stringify({ success: true, data: results[resultId] });
    const content = json.slice(offset, offset + 52);
    const end = offset + content.length;
    return mcpOk({ success: true, resultPage: { resultId, content, offset, totalChars: json.length, nextOffset: end < json.length ? end : null } });
  });
  const previous = globalThis.pi, dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cards-"));
  globalThis.pi = {
    app: { getCapabilities: async () => ({ viewCapture: true, composerInsertReferences: true }) },
    plugin: { getDataPath: async () => dir }, commands: { register() {}, unregister() {} },
    agent: { registerTool(tool) { tools.set(tool.name, tool.execute); }, unregisterTool() {} },
    ui: { refreshInlineView({ turnId }) { refreshes.push(turnId); } },
  };
  const entry = require.resolve("../../../plugins/canvas-bridge/main.cjs");
  delete require.cache[entry];
  const plugin = require(entry);
  t.after(async () => {
    await plugin.onUnload();
    globalThis.pi = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await plugin.onLoad();
  await plugin.onPanelInvoke("canvas.connect", { sessionId, address: "http://localhost" });
  const ctx = { sessionId, turnId: "first", trackTask: async () => true };
  const render = context => plugin.onPanelInvoke("inline.render", { viewId: "approvals", context });
  assert.equal(await render(ctx), null);
  const created = await tools.get("canvas_quick_create_node")({ projectId, prepareGeneration: true }, ctx);
  assert.equal(created.followUp.confirmationId, "one");
  assert.ok(created.resultPage.nextOffset);
  const prepared = await tools.get("canvas_prepare_generation")({ projectId, workSessionId }, ctx);
  assert.equal(prepared.followUp.confirmationId, "two");
  assert.deepEqual(refreshes, ["first", "first"]);
  const view = await render(ctx);
  assert.equal(view.children.length, 2);
  assert.match(JSON.stringify(view), /全部批准/);
  assert.equal(calls.filter(name => name === "canvas_work_state").length, 1);
  const later = { sessionId, turnId: "later" };
  await tools.get("canvas_confirmation")({ projectId, confirmationId: "two" }, later);
  assert.deepEqual(refreshes.slice(-2), ["later", "first"]);
  assert.match(JSON.stringify(await render(later)), /全部批准/);
  assert.equal(calls.filter(name => name === "canvas_work_state").length, 1);
  assert.equal(await render({ ...later, sessionId: "other" }), null);
  expired = true;
  assert.match(JSON.stringify(await render(later)), /快照已过期/);
  for (const op of ["canvas_quick_create_node", "canvas_prepare_generation"]) assert.equal(calls.filter(name => name === op).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "connections.json"))).cards.map(c => c.turnId), ["first", "later"]);
  const incomplete = await tools.get("canvas_prepare_generation")({ projectId, workSessionId }, ctx);
  assert.equal(incomplete.success, true);
  assert.match(incomplete.warning, /快照已过期/);
  assert.equal(calls.filter(name => name === "canvas_prepare_generation").length, 2);
  const lookup = await tools.get("canvas_confirmation")({ projectId, confirmationId: "two" }, ctx);
  assert.ok(lookup.resultPage.nextOffset);
  assert.match(lookup.warning, /快照已过期/);
  assert.deepEqual(refreshes, ["first", "first", "later", "first"]);
});

test("画布连续刷新保留项目，重连使用新通道，回首页后不再恢复旧项目", async () => {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: true, value: "", elements: { kind: { value: "auto" } },
      classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, replaceChildren() {},
    });
    return elements.get(id);
  };
  const connected = (channel) => ({
    status: "connected", channel, profiles: [{ id: "saved", address: "http://localhost" }],
    activeProfileId: "saved", frameUrl: `http://localhost/?canvasEmbed=1&embedChannel=${channel}`,
  });
  let page, report, reconnect;
  const pluginBridge = {
    on() {},
    async invoke(method, payload) {
      if (method === "canvas.state") return connected("old");
      if (method === "canvas.connect") {
        reconnect = payload;
        return connected("new");
      }
      assert.equal(method, "canvas.context");
    },
  };
  const sandbox = vm.createContext({
    URL, URLSearchParams, clearTimeout, location: { search: "?piSessionId=s1" },
    document: { getElementById: element }, window: { pluginBridge, addEventListener() {} },
    Option: class {}, ResizeObserver: class { observe() {} }, requestAnimationFrame: () => 1,
    CanvasEmbed: class {
      constructor(_frame, url, channel, onContext) {
        this.channel = channel;
        page = new URL(url);
        report = onContext;
      }
      close() { this.closed = true; }
    },
  });
  const panel = new URL("../../../plugins/canvas-bridge/panel/panel.js", import.meta.url);
  vm.runInContext(fs.readFileSync(panel, "utf8"), sandbox);
  const settle = () => vm.runInContext("queue", sandbox);
  await settle();
  report({ projectId: "p1" });
  element("refresh").onclick();
  await settle();
  assert.equal(page.pathname, "/canvas/p1");
  assert.equal(page.searchParams.get("embedChannel"), "old");
  report({ projectId: null });
  element("reconnect").onclick();
  await settle();
  assert.equal(reconnect.profileId, "saved");
  assert.equal(reconnect.sessionId, "s1");
  assert.equal(page.pathname, "/canvas/p1");
  assert.equal(page.searchParams.get("canvasEmbed"), "1");
  assert.equal(page.searchParams.get("embedChannel"), "new");
  report({ projectId: "p1" });
  report({ projectId: null });
  element("refresh").onclick();
  await settle();
  assert.equal(page.pathname, "/");
});
