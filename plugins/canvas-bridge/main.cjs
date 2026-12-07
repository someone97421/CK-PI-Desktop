"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { ConnectionStore } = require("./store.cjs");
const { CanvasConnection, fail } = require("./connection.cjs");
const LOCAL_TOOLS = new Set(["canvas_viewport_screenshot", "canvas_wait_for_work"]);
const REFERENCE_ACTIVE_REMOTE_TOOLS = new Set(["canvas_quick_inspect", "canvas_quick_create_node", "canvas_view_images", "canvas_prepare_generation"]);
const VIEW = "canvas";
const sessions = new Map();
const registered = new Set();
let store;
let active = false;
let toolRegistration = Promise.resolve();

function sessionKey(value) {
  if (typeof value !== "string" || !value.trim()) throw fail("NO_SESSION", "请先打开助手对话");
  return value;
}
function record(sessionId) {
  sessionId = sessionKey(sessionId);
  if (!sessions.has(sessionId)) sessions.set(sessionId, { status: "disconnected", attempted: false, epoch: 0, connection: null, pending: null, workSessions: new Map() });
  return sessions.get(sessionId);
}
function snapshot(sessionId) {
  const state = record(sessionId), connection = state.connection;
  return { status: state.status, error: state.error, profiles: store.profiles(),
    activeProfileId: connection?.profile.id ?? store.value.sessions[sessionId]?.profileId ?? store.value.lastProfileId,
    ...(state.status === "connected" ? { frameUrl: connection.frameUrl, channel: connection.channel, context: connection.context } : {}) };
}
function current(sessionId, channel) {
  const state = record(sessionId);
  if (state.status !== "connected" || !state.connection) throw fail("NOT_CONNECTED", "当前对话尚未连接画布，请打开右侧画布面板连接");
  if (channel !== undefined && channel !== state.connection.channel) throw fail("STALE_CONNECTION", "画布连接已切换，请重新抓取");
  return state.connection;
}
function hasResumableConnection() {
  for (const state of sessions.values()) if (state.status === "connected" || state.status === "connecting") return true;
  const saved = Object.values(store.value.sessions);
  return saved.length ? saved.some(item => item.autoConnect !== false) : Boolean(store.value.lastProfileId);
}
async function connect(sessionId, input) {
  const state = record(sessionId);
  const profile = store.resolve(input);
  state.connection?.close();
  const epoch = ++state.epoch;
  const connection = new CanvasConnection(profile);
  Object.assign(state, { status: "connecting", error: undefined, connection, attempted: true, workSessions: new Map() });
  const task = (async () => {
    try {
      await connection.connect();
      if (!active || state.epoch !== epoch) { connection.close(); return snapshot(sessionId); }
      await registerCanvasTools(connection.tools);
      if (!active || state.epoch !== epoch) { connection.close(); return snapshot(sessionId); }
      store.connected(sessionId, connection.profile, connection.tools);
      state.status = "connected";
    } catch (error) {
      connection.close();
      if (state.epoch === epoch) Object.assign(state, { status: "error", error: error.message, connection: null });
    } finally {
      if (state.pending === task) state.pending = null;
    }
    return snapshot(sessionId);
  })();
  state.pending = task;
  return task;
}
async function disconnect(sessionId) {
  const state = record(sessionId);
  ++state.epoch;
  state.pending = null;
  state.connection?.close();
  Object.assign(state, { status: "disconnected", error: undefined, connection: null, attempted: true, workSessions: new Map() });
  store.disconnect(sessionId);
  await registerCanvasTools(hasResumableConnection() ? store.value.tools : []);
  return snapshot(sessionId);
}
async function stateFor(sessionId) {
  const state = record(sessionId);
  if (state.pending) return state.pending;
  if (!state.attempted) {
    state.attempted = true;
    const profileId = store.resumeProfile(sessionId);
    if (profileId) return connect(sessionId, { profileId });
  }
  return snapshot(sessionId);
}
function mcpResult(response) {
  const result = response.data?.content ? response.data : response;
  if (!Array.isArray(result.content)) throw fail("INVALID_TOOL_RESULT", "画布工具没有返回有效结果");
  return result;
}
function structured(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content.find(block => block.type === "text")?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}
function toolText(result) {
  return result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}
function toolOutput(result) {
  const text = toolText(result);
  const images = result.content.filter(block => block.type === "image").map(({ mimeType, data }) => ({ mimeType, data }));
  if (images.length) return { text, images };
  return result.structuredContent ?? text;
}
function throwIfToolError(result, fallback = "画布工具执行失败") {
  if (result.isError !== true) return;
  const value = structured(result);
  throw fail(value?.code || "CANVAS_TOOL_ERROR", value?.error || toolText(result) || fallback);
}
function registerCanvasTools(tools) {
  const update = async () => {
    const available = new Map(tools.map(tool => [tool.name, tool]));
    for (const state of sessions.values()) {
      if (state.status !== "connected") continue;
      for (const tool of state.connection.tools) if (!available.has(tool.name)) available.set(tool.name, tool);
    }
    for (const tool of available.values()) {
      if (LOCAL_TOOLS.has(tool.name)) continue;
      if (!/^canvas_[a-z0-9_]+$/.test(tool.name)) throw fail("INVALID_TOOL", "画布工具名称格式无效");
      let schema = tool.inputSchema;
      let description = tool.description;
      if (tool.name === "canvas_import_asset" && schema?.properties) {
        schema = {
          ...schema,
          properties: {
            ...schema.properties,
            filePath: { type: "string", description: "本机文件绝对路径（与 base64 二选一；插件会自动读取并转成 Base64 上传）" },
          },
          required: (schema.required || []).filter(field => field !== "base64" && field !== "filename"),
        };
        description = "将本机文件（filePath）或 Base64 内容（base64 + filename）导入当前画布项目。";
      }
      await pi.agent.registerTool({
        name: tool.name,
        description,
        schema,
        risk: tool.annotations?.readOnlyHint ? "low" : "medium",
        ...(REFERENCE_ACTIVE_REMOTE_TOOLS.has(tool.name) ? { activateOnReference: true } : {}),
        execute: (args, context) => executeCanvasTool(tool.name, args, context),
      });
      registered.add(tool.name);
    }
    for (const name of [...registered]) {
      if (available.has(name) || LOCAL_TOOLS.has(name)) continue;
      await pi.agent.unregisterTool(name);
      registered.delete(name);
    }
  };
  const pending = toolRegistration.then(update);
  toolRegistration = pending.catch(() => {});
  return pending;
}
async function executeCanvasTool(name, input, context) {
  const startedAt = Date.now();
  const sessionId = sessionKey(context?.sessionId);
  await stateFor(sessionId);
  const state = record(sessionId);
  const connection = current(sessionId);
  const definition = connection.tools.find(tool => tool.name === name);
  if (!definition) throw fail("TOOL_UNAVAILABLE", "当前画布版本没有这个工具");
  const args = { ...(input || {}) };
  const properties = definition.inputSchema.properties || {};
  if ("projectId" in properties && !args.projectId) args.projectId = connection.context?.projectId;
  if ("pageId" in properties && !args.pageId && args.projectId === connection.context?.projectId) args.pageId = connection.context.pageId;
  if ("projectId" in properties && !args.projectId) throw fail("NO_PROJECT", "请在右侧画布打开项目，或提供明确的 projectId");
  if (name === "canvas_quick_create_node" && !args.workSessionId) {
    const cached = state.workSessions.get(args.projectId);
    if (cached) args.workSessionId = cached;
  }
  if (name === "canvas_import_asset" && typeof args.filePath === "string" && args.filePath.trim()) {
    const filePath = args.filePath.trim();
    const bytes = fs.readFileSync(filePath);
    args.base64 = bytes.toString("base64");
    if (!args.filename) args.filename = path.basename(filePath);
    delete args.filePath;
  }
  const result = mcpResult(await connection.callTool(name, args, context?.signal));
  if (name === "canvas_quick_create_node") {
    const value = structured(result);
    const workSessionId = value?.data?.workSessionId;
    if (typeof workSessionId === "string" && workSessionId.trim()) {
      state.workSessions.set(args.projectId, workSessionId.trim());
    }
    if (result.isError === true && value?.code === "WORK_SESSION_NOT_FOUND" && !input?.workSessionId) {
      state.workSessions.delete(args.projectId);
    }
    if (result.isError === true && value?.code === "VALIDATION_FAILED") return value;
    throwIfToolError(result);
    if (args.prepareGeneration === true && value?.data?.generation?.status === "pending" && workSessionId) {
      context?.log("等待画布中的生成确认和任务结果");
      const remaining = Math.max(1, Math.min(85, Math.floor((95000 - (Date.now() - startedAt)) / 1000)));
      const follow = await waitForWork(connection, args.projectId, workSessionId, remaining, context?.signal);
      return {
        ...value,
        data: {
          ...value.data,
          generation: { ...value.data.generation, followUp: follow },
        },
      };
    }
    return toolOutput(result);
  }
  throwIfToolError(result);
  if (name === "canvas_instance") {
    const value = structured(result);
    if (value && typeof value === "object") return { ...value, baseUrl: connection.profile.address };
  }
  if (name === "canvas_read_skill") {
    const value = structured(result);
    const skill = typeof value?.data?.content === "string" ? value.data.content : toolText(result);
    const note = "\n\n> [画布插件直连说明] 当前所有 canvas_* 工具均已由画布插件直连用户右侧打开的画布实例（NAS/反代场景无需比对内部端口或核对 /agent-setup）。调用 canvas_prepare_generation 或 canvas_quick_create_node（prepareGeneration=true）返回 pending 后，插件会自动等待用户确认与任务结果（单次最长 85 秒），超时返回 waiting 时用 canvas_wait_for_work 继续等待。";
    return `${skill}${note}`;
  }
  if (name === "canvas_prepare_generation") {
    const value = structured(result);
    if (value?.data?.status === "pending") {
      context?.log("等待画布中的生成确认和任务结果");
      const remaining = Math.max(1, Math.min(85, Math.floor((95000 - (Date.now() - startedAt)) / 1000)));
      const follow = await waitForWork(connection, args.projectId, args.workSessionId, remaining, context?.signal);
      return { ...(value && typeof value === "object" ? value : {}), followUp: follow };
    }
  }
  return toolOutput(result);
}
async function waitForWork(connection, projectId, workSessionId, seconds, signal) {
  const deadline = Date.now() + seconds * 1000;
  const timeout = AbortSignal.timeout(seconds * 1000);
  const combined = AbortSignal.any([connection.controller.signal, timeout, ...(signal ? [signal] : [])]);
  let latest;
  try {
    while (Date.now() < deadline) {
      combined.throwIfAborted();
      const result = mcpResult(await connection.callTool("canvas_work_state", { projectId, workSessionId }, combined));
      throwIfToolError(result, "读取画布工作状态失败");
      latest = structured(result)?.data;
      if (!latest || !Array.isArray(latest.confirmations) || !Array.isArray(latest.tasks)) throw fail("INVALID_WORK_STATE", "画布工作状态格式无效");
      const confirmations = latest.confirmations.filter(item => item.workSessionId === workSessionId);
      const items = confirmations.flatMap(item => item.items);
      const waiting = items.length === 0 || items.some(item => {
        if (item.decision === "skip" || item.decision === "reject") return false;
        const task = latest.tasks.find(task => task.id === item.taskId);
        if (task) return !["succeeded", "failed", "canceled"].includes(task.status);
        return ["pending", "invalidated", "submitting"].includes(item.status) || Boolean(item.taskId);
      });
      if (!waiting) return { status: "settled", projectId, workSessionId, state: latest };
      const heartbeat = mcpResult(await connection.callTool("canvas_work_heartbeat", { projectId, workSessionId }, combined));
      throwIfToolError(heartbeat, "刷新画布工作心跳失败");
      await delay(Math.min(2000, Math.max(1, deadline - Date.now())), undefined, { signal: combined });
    }
  } catch (error) {
    if (!timeout.aborted || signal?.aborted || connection.controller.signal.aborted) throw error;
  }
  return { status: "waiting", projectId, workSessionId, state: latest, continuationTool: "canvas_wait_for_work" };
}
function updateContext(sessionId, payload) {
  const connection = current(sessionId, payload.channel);
  if (payload.context == null) {
    connection.context = null;
    connection.rect = null;
    return { ok: true };
  }
  connection.context = payload.context;
  connection.rect = payload.rect ?? null;
  return { ok: true };
}
async function references(sessionId, payload) {
  const connection = current(sessionId, payload.channel);
  const result = payload.result;
  if (!result?.projectId || !Array.isArray(result.nodes)) throw fail("INVALID_SELECTION", "未收到有效的画布节点");
  const projectName = result.projectName || (connection.context?.projectId === result.projectId ? connection.context.projectName : undefined) || result.projectId;
  return pi.composer.insertReferences({ sessionId, references: result.nodes.map(node => ({
    label: String(node.label || node.id).slice(0, 64),
    description: `${projectName} · ${node.type || "节点"}`,
    data: { connectionId: connection.profile.id, address: connection.profile.address, projectId: result.projectId, nodeId: node.id, type: node.type },
    viewId: VIEW,
    location: JSON.stringify({ connectionId: connection.profile.id, projectId: result.projectId, nodeIds: [node.id] }),
  })) });
}
async function capture(sessionId, payload = {}) {
  const connection = current(sessionId, payload.channel);
  const rect = payload.rect ?? connection.rect;
  if (!connection.context?.projectId || !rect) throw fail("NO_VIEWPORT", "请先在右侧打开画布项目");
  return pi.views.capture({ viewId: VIEW, sessionId, rect });
}

exports.onLoad = async () => {
  const capabilities = await pi.app.getCapabilities();
  if (!capabilities.viewCapture || !capabilities.composerInsertReferences) throw fail("HOST_UPDATE_REQUIRED", "请更新助手以启用插件视图截图和节点引用接口");
  store = new ConnectionStore(await pi.plugin.getDataPath());
  active = true;
  if (hasResumableConnection()) await registerCanvasTools(store.value.tools);
  await pi.agent.registerTool({ name: "canvas_viewport_screenshot", description: "获取当前对话右侧画布的可见视口截图。", risk: "low", schema: { type: "object", properties: {} },
    execute: async (_args, context) => {
      const sessionId = sessionKey(context?.sessionId);
      await stateFor(sessionId);
      const image = await capture(sessionId);
      return { text: "当前画布视口", width: image.width, height: image.height, images: [{ mimeType: image.mimeType, data: image.data }] };
    } });
  registered.add("canvas_viewport_screenshot");
  await pi.agent.registerTool({ name: "canvas_wait_for_work", description: "等待画布工作会话的人工确认和生成结果，可继续等待尚未完成的工作。", risk: "low", activateOnReference: true,
    schema: { type: "object", properties: { projectId: { type: "string" }, workSessionId: { type: "string" }, seconds: { type: "integer", minimum: 1, maximum: 85, default: 85 } }, required: ["projectId", "workSessionId"] },
    execute: async (args, context) => {
      const sessionId = sessionKey(context?.sessionId);
      await stateFor(sessionId);
      const connection = current(sessionId);
      if (!args || typeof args.projectId !== "string" || typeof args.workSessionId !== "string") throw fail("INVALID_ARGUMENT", "缺少项目或工作会话 ID");
      const seconds = args.seconds ?? 85;
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 85) throw fail("INVALID_ARGUMENT", "等待时间应在 1～85 秒之间");
      return waitForWork(connection, args.projectId, args.workSessionId, seconds, context?.signal);
    } });
  registered.add("canvas_wait_for_work");
  await pi.commands.register({ id: "canvas-bridge.open", title: "打开画布", run: () => pi.ui.revealView({ viewId: VIEW }) });
  await pi.commands.register({ id: "canvas-bridge.disconnect", title: "断开画布连接", run: async () => {
    const session = await pi.session.getActive();
    if (!session) throw fail("NO_SESSION", "请先打开助手对话");
    await disconnect(session.sessionId);
    await pi.ui.revealView({ viewId: VIEW, sessionId: session.sessionId, location: JSON.stringify({ disconnected: true }) });
  } });
};
exports.onPanelInvoke = async (channel, payload = {}) => {
  const sessionId = sessionKey(payload.sessionId);
  switch (channel) {
    case "canvas.state": return stateFor(sessionId);
    case "canvas.connect": return connect(sessionId, payload);
    case "canvas.disconnect": return disconnect(sessionId);
    case "canvas.context": return updateContext(sessionId, payload);
    case "canvas.reference": return references(sessionId, payload);
    case "canvas.capture": return capture(sessionId, payload);
    default: throw fail("UNSUPPORTED", "未知画布面板操作");
  }
};
exports.onModelContext = async input => {
  const state = sessions.get(input.sessionId);
  const connection = state?.status === "connected" ? state.connection : null;
  if (!connection?.context) return;
  const { projectId, projectName, pageId, selectedNodeIds, viewport } = connection.context;
  return { text: JSON.stringify({ source: "local.canvas-bridge", connectionId: connection.profile.id, address: connection.profile.address,
    projectId, projectName, pageId, selectedNodeIds: selectedNodeIds.slice(0, 40), viewport,
    fastWorkflow: "常规画布改图/创作优先三步：1) canvas_quick_inspect 查节点、素材宽高、首选模型精简参数、候选账号与空位（可设 includeImages=true 顺带看图）；2) canvas_view_images 看原图；3) canvas_quick_create_node 预校验并建下游节点连线（可设 prepareGeneration=true 并用顶层 providerConfigId 指定账号；多可用账号且无明确指定/有效偏好时先问用户）。" }) };
};
exports.onUnload = async () => {
  active = false;
  for (const state of sessions.values()) { ++state.epoch; state.connection?.close(); }
  sessions.clear();
  await Promise.allSettled([...registered].map(name => pi.agent.unregisterTool(name)));
  registered.clear();
  await Promise.allSettled([pi.commands.unregister("canvas-bridge.open"), pi.commands.unregister("canvas-bridge.disconnect")]);
};
