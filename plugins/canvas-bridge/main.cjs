"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { lifecycle, mcpResult, structured, completeValue, toolText, toolOutput, throwIfToolError,
  inspectImages, prepareArgs, download, waitForWork } = require("./operations.cjs");
const { ConnectionStore } = require("./store.cjs");
const { CanvasConnection, fail } = require("./connection.cjs");
const { quickReview } = require("./review.cjs");
const { generationKey, checkGenerations } = require("./generation.cjs");
const approvals = require("./approvals.cjs");
const events = require("./card-events.cjs");
const eventTasks = connection => capabilities.pluginTaskEvents && connection.tools.some(tool => tool.name === "canvas_card_reviews");
const LOCAL_TOOLS = new Set(["canvas_viewport_screenshot", "canvas_wait_for_work", "canvas_download_asset", "canvas_quick_review"]);
const REFERENCE_ACTIVE_REMOTE_TOOLS = new Set(["canvas_quick_inspect", "canvas_quick_create_node", "canvas_view_images", "canvas_prepare_generation"]);
const VIEW = "canvas";
const sessions = new Map();
const registered = new Set();
let store;
let capabilities;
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
  const previous = state.connection?.profile.id ?? store.value.sessions[sessionId]?.profileId;
  if (previous && previous !== profile.id) await pi.agent.stopTasks?.(sessionId);
  state.connection?.close();
  const epoch = ++state.epoch;
  const connection = new CanvasConnection(profile);
  connection.turnForKey = key => store.value.cards?.find(card => card.sessionId === sessionId && card.key === key)?.turnId;
  Object.assign(state, { status: "connecting", error: undefined, connection, attempted: true, workSessions: new Map() });
  const task = (async () => {
    try {
      const binding = JSON.stringify([sessionId, profile.id]);
      const savedToken = store.value.agentTokens?.[binding];
      await connection.connect(savedToken);
      if (!active || state.epoch !== epoch) { connection.close(); return snapshot(sessionId); }
      if (savedToken && savedToken !== connection.token) {
        await pi.agent.stopTasks?.(sessionId);
        if (!active || state.epoch !== epoch) { connection.close(); return snapshot(sessionId); }
        void pi.ui.showToast("原画布凭据已失效，已重新连接。旧卡不再自动跟进，请在画布查看原任务。", "warn");
      }
      await registerCanvasTools(connection.tools);
      if (!active || state.epoch !== epoch) { connection.close(); return snapshot(sessionId); }
      (store.value.agentTokens ??= {})[binding] = connection.token;
      store.connected(sessionId, connection.profile, connection.tools);
      state.status = "connected";
      if (store.value.cards?.some(card => card.sessionId === sessionId)) {
        void pi.ui.refreshInlineView?.({ sessionId });
        if (eventTasks(connection)) void pi.agent.notifyTasks(sessionId);
      }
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
  void pi.ui.refreshInlineView?.({ sessionId });
  await pi.agent.stopTasks?.(sessionId);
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
// 桌面端对带图结果只将 text 和 images 发给模型，附加状态也必须出现在正文中。
function videoOutput(result, audioInfo) {
  const output = toolOutput(result);
  if (!output?.images) return { ...output, ...audioInfo };
  return { ...output, ...audioInfo, text: JSON.stringify({ ...(result.structuredContent ?? { text: output.text }), ...audioInfo }) };
}

function registerCanvasTools(tools) {
  const update = async () => {
    const available = new Map(tools.map(tool => [tool.name, tool]));
    for (const state of sessions.values()) {
      if (state.status !== "connected") continue;
      for (const tool of state.connection.tools) if (!available.has(tool.name)) available.set(tool.name, tool);
    }
    for (const name of lifecycle) available.delete(name);
    for (const tool of available.values()) {
      if (LOCAL_TOOLS.has(tool.name)) continue;
      if (!/^canvas_[a-z0-9_]+$/.test(tool.name)) throw fail("INVALID_TOOL", "画布工具名称格式无效");
      let schema = tool.inputSchema;
      let description = tool.description;
      if (schema?.required?.some(key => key === "projectId" || key === "pageId")) {
        schema = { ...schema, required: schema.required.filter(key => key !== "projectId" && key !== "pageId") };
      }
      if (tool.name === "canvas_prepare_generation" || tool.name === "canvas_quick_create_node") {
        schema = { ...schema, properties: { ...schema.properties,
          wait: { type: "string", enum: ["none", "completed"], description: "送审默认立即返回，不代替人工确认。仅用户明确要求等待时使用 completed。" },
        } };
      }
      if (tool.name === "canvas_view_video") {
        schema = { ...schema, properties: { ...schema.properties,
          audioFilePath: { type: "string", description: "需要音轨时传本机新 MP3 文件绝对路径，自动开启 includeAudio" },
        } };
      }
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
async function downloadAsset(args, context) {
  const sessionId = sessionKey(context?.sessionId);
  await stateFor(sessionId);
  return download(current(sessionId), args, context?.signal);
}
function review(connection, args, signal) {
  return quickReview(connection, {
    ...args, includeAudio: !!capabilities.pluginToolAudio && args.includeAudio !== false,
  }, signal, capabilities.pluginContactSheet ? pi.agent.contactSheet : undefined);
}

async function bindCard(key, { sessionId, turnId, log }) {
  if (!turnId) return;
  const cards = store.value.cards ??= [];
  const previous = cards.find(card => card.sessionId === sessionId && card.key === key);
  const oldTurn = previous?.turnId;
  if (oldTurn !== turnId) {
    if (previous) previous.turnId = turnId;
    else cards.push({ sessionId, turnId, key });
    store.save();
  }
  // 同一确认单只保留一个操作入口，换轮后也要撤下原轮的卡片。
  try {
    await pi.ui.refreshInlineView?.({ sessionId, turnId });
    if (oldTurn && oldTurn !== turnId) await pi.ui.refreshInlineView?.({ sessionId, turnId: oldTurn });
  } catch (error) { log?.(`画布审批卡刷新失败：${error.message}`); }
}

async function followGeneration(connection, projectId, workSessionId, confirmation, wait, context, startedAt) {
  if (confirmation?.status !== "pending" || !workSessionId) return;
  if (!confirmation.id || connection.controller.signal.aborted) return;
  const { sessionId, turnId } = context;
  const key = generationKey(connection, projectId, workSessionId, confirmation.id);
  await bindCard(key, context);
  const eventMode = eventTasks(connection);
  const track = async () => {
    if (!context.trackTask || connection.controller.signal.aborted ||
        (connection.context?.projectId && connection.context.projectId !== projectId)) return;
    try {
      if (await context.trackTask(key, eventMode ? { mode: "event" } : undefined)) {
        if (eventMode) events.subscribe(connection, sessionId, projectId, workSessionId, [key]);
        return { status: "tracked", projectId, workSessionId, confirmationId: confirmation.id };
      }
      context.log?.("当前回合未能登记画布后台跟进");
    } catch (error) {
      context.signal?.throwIfAborted();
      context.log?.(`画布后台跟进登记失败：${error.message}`);
    }
  };
  if (wait !== "completed") return track();
  context?.log?.("等待画布中的生成确认和任务结果");
  const remaining = Math.max(1, Math.min(85, Math.floor((95000 - (Date.now() - startedAt)) / 1000)));
  const follow = await waitForWork(connection, projectId, workSessionId, remaining, context?.signal, confirmation.id);
  if (follow.status === "waiting") return await track() ?? follow;
  if (turnId) await pi.ui.refreshInlineView?.({ sessionId, turnId });
  return follow;
}

async function executeCanvasTool(name, input, context) {
  const startedAt = Date.now();
  const sessionId = sessionKey(context?.sessionId);
  await stateFor(sessionId);
  const state = record(sessionId);
  const connection = current(sessionId);
  const definition = connection.tools.find(tool => tool.name === name);
  if (!definition) throw fail("TOOL_UNAVAILABLE", "当前画布版本没有这个工具");
  const { wait, audioFilePath, ...args } = input || {};
  if (name === "canvas_view_video" && audioFilePath) args.includeAudio = true;
  const properties = definition.inputSchema.properties || {};
  await prepareArgs(connection, name, args, properties, context?.signal);
  const quick = name === "canvas_quick_create_node";
  if (quick && !args.workSessionId) {
    const cached = state.workSessions.get(args.projectId);
    if (cached) args.workSessionId = cached;
  }
  const result = mcpResult(await connection.callTool(name, args, context?.signal));
  if (quick || name === "canvas_prepare_generation" || name === "canvas_confirmation") {
    const receipt = structured(result);
    let value = receipt;
    if (receipt?.resultPage && !result.isError && (!quick || args.prepareGeneration)) {
      try { value = await completeValue(connection, result, context.signal); }
      catch (error) {
        context.signal?.throwIfAborted();
        connection.controller.signal.throwIfAborted();
        // 续读失败仍保留原始成功回执，尤其不能让调用方误判写入失败。
        const warning = `未能读取完整确认单，请在画布核对原任务：${error.message}`;
        await pi.ui.showToast?.(warning, "warn");
        return { ...receipt, warning };
      }
    }
    const workSessionId = quick ? value?.data?.workSessionId : args.workSessionId;
    if (quick) {
      if (typeof workSessionId === "string" && workSessionId.trim()) state.workSessions.set(args.projectId, workSessionId.trim());
      if (result.isError && value?.code === "WORK_SESSION_NOT_FOUND" && !input?.workSessionId) state.workSessions.delete(args.projectId);
      if (result.isError && (value?.code === "VALIDATION_FAILED" || value?.data?.operationId)) return value;
    }
    throwIfToolError(result);
    if (quick && !args.prepareGeneration) return toolOutput(result);
    const card = quick ? value?.data?.generation : value?.data;
    if (name === "canvas_confirmation") {
      // 明确查询待审单时只恢复指定卡片，不重新送审或登记后台任务。
      if (card?.id === args.confirmationId && card.projectId === args.projectId && card.workSessionId && card.items.some(approvals.pending)) {
        await bindCard(generationKey(connection, card.projectId, card.workSessionId, card.id), context);
      }
      return toolOutput(result);
    }
    const followUp = await followGeneration(connection, args.projectId, workSessionId, card, wait, context, startedAt);
    if (!followUp) return toolOutput(result);
    if (!quick || receipt.resultPage) return { ...receipt, followUp };
    return { ...value, data: { ...value.data, generation: { ...card, followUp } } };
  }
  throwIfToolError(result);
  if (name === "canvas_quick_inspect" && args.includeImages) {
    return inspectImages(connection, args, result, context?.signal);
  }
  if (name === "canvas_view_video" && args.includeAudio) {
    const audio = result.content.find(block => block.type === "audio");
    if (!audio) return videoOutput(result, { audioStatus: result.structuredContent?.audioError || "画布未返回音轨" });
    if (!audioFilePath && capabilities.pluginToolAudio && audio.mimeType === "audio/mpeg") {
      return { ...videoOutput(result, { audioStatus: "attached" }), audio: { mimeType: audio.mimeType, data: audio.data } };
    }
    if (!audioFilePath) return videoOutput(result, { audioStatus: "音轨未交给模型，请传 audioFilePath 导出 MP3 后读取" });
    await fs.promises.writeFile(audioFilePath, Buffer.from(audio.data, "base64"), { flag: "wx" });
    return videoOutput(result, { audioFilePath: path.resolve(audioFilePath) });
  }
  if (name === "canvas_instance") {
    const value = structured(result);
    if (value && typeof value === "object") return { ...value, baseUrl: connection.profile.address };
  }
  if (name === "canvas_read_skill") {
    const value = structured(result);
    const skill = typeof value?.data?.content === "string" ? value.data.content : toolText(result);
    return `${skill}\n\n> [画布插件直连] 工具复用当前登录、项目和同项目页面，无需核对内部端口、/agent-setup 或读取账号配置。原件用 canvas_download_asset：单份 nodeId 或 assetId + filePath，批量 nodeIds 或 assetIds + directory，逐项检查错误。视频音轨用 includeAudio，旧宿主可用 audioFilePath 导出 MP3。\n> canvas_prepare_generation 和 canvas_quick_create_node（prepareGeneration=true）：pending 表示已送审、未提交。简报后结束本轮，不轮询。tracked 由宿主按整卡跟进，收到结果后统一点评。`;
  }
  return toolOutput(result);
}
async function updateContext(sessionId, payload) {
  const connection = current(sessionId, payload.channel);
  if (payload.context == null && connection.canvasId !== payload.canvasId) return { ok: true };
  const project = payload.context?.projectId;
  if (project && connection.lastProject && connection.lastProject !== project) {
    for (const stream of connection.streams?.values() ?? []) stream.controller.abort();
    connection.streams?.clear();
    await pi.agent.stopTasks?.(sessionId);
  }
  if (payload.canvasId && !connection.canvasLeases.has(payload.canvasId)) return { ok: false };
  if ((connection.context?.projectId !== project || connection.context?.pageId !== payload.context?.pageId) &&
      store.value.cards?.some(card => card.sessionId === sessionId)) {
    void pi.ui.refreshInlineView?.({ sessionId });
  }
  if (project) connection.lastProject = project;
  connection.canvasId = payload.canvasId;
  if (payload.context == null) {
    connection.context = null;
    connection.rect = null;
    return { ok: true };
  }
  connection.context = payload.context;
  connection.rect = payload.rect ?? null;
  return { ok: true };
}
function nodeReferences(sessionId, payload) {
  const connection = current(sessionId, payload.channel);
  const result = payload.result;
  if (!result?.projectId || !Array.isArray(result.nodes)) throw fail("INVALID_SELECTION", "未收到有效的画布节点");
  const projectName = result.projectName || (connection.context?.projectId === result.projectId ? connection.context.projectName : undefined) || result.projectId;
  return result.nodes.map(node => ({
    label: String(node.label || node.id).slice(0, 64),
    description: `${projectName} · ${node.type || "节点"}`,
    data: { connectionId: connection.profile.id, address: connection.profile.address, projectId: result.projectId, nodeId: node.id, type: node.type },
    viewId: VIEW,
    location: JSON.stringify({ connectionId: connection.profile.id, projectId: result.projectId, nodeIds: [node.id] }),
  }));
}
async function capture(sessionId, payload = {}) {
  const connection = current(sessionId, payload.channel);
  const rect = payload.rect ?? connection.rect;
  if (!connection.context?.projectId || !rect) throw fail("NO_VIEWPORT", "请先在右侧打开画布项目");
  return pi.views.capture({ viewId: VIEW, sessionId, rect,
    ...(connection.canvasId ? { canvasId: connection.canvasId } : {}) });
}

exports.onLoad = async () => {
  capabilities = await pi.app.getCapabilities();
  if (!capabilities.viewCapture || !capabilities.composerInsertReferences) throw fail("HOST_UPDATE_REQUIRED", "请更新助手以启用插件视图截图和节点引用接口");
  store = new ConnectionStore(await pi.plugin.getDataPath());
  active = true;
  if (hasResumableConnection()) await registerCanvasTools(store.value.tools);
  await pi.agent.registerTool({
    name: "canvas_quick_review", risk: "low", activateOnReference: true,
    description: "按节点或资产批量速览图片、视频宫格和文本，按需附首条可用音轨；返回编号与资产对应关系。",
    schema: { type: "object", properties: {
      projectId: { type: "string" }, nodeIds: { type: "array", items: { type: "string" }, minItems: 1 },
      assetIds: { type: "array", items: { type: "string" }, minItems: 1 }, includeAudio: { type: "boolean" },
    } },
    execute: async (args, context) => {
      const sessionId = sessionKey(context?.sessionId);
      await stateFor(sessionId);
      const connection = current(sessionId);
      const projectId = args.projectId || connection.context?.projectId;
      if (!projectId) throw fail("NO_PROJECT", "请打开画布项目或提供 projectId");
      return review(connection, { ...args, projectId }, context.signal);
    },
  });
  registered.add("canvas_quick_review");
  await pi.agent.registerTool({
    name: "canvas_download_asset", risk: "medium", activateOnReference: true,
    description: "复用登录下载原件，不覆盖已有文件。单份用 assetId 或 nodeId + filePath；批量用 assetIds 或 nodeIds + directory，按序号和原名保存，逐项返回结果。",
    schema: { type: "object", properties: {
      projectId: { type: "string", description: "默认使用右侧画布当前项目" },
      assetId: { type: "string" }, nodeId: { type: "string" },
      nodeIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 },
      assetIds: { type: "array", items: { type: "string" }, minItems: 1 },
      filePath: { type: "string", description: "含文件名的本机绝对路径" },
      directory: { type: "string", description: "本机已有目录的绝对路径" },
    } },
    execute: downloadAsset,
  });
  registered.add("canvas_download_asset");
  await pi.agent.registerTool({ name: "canvas_viewport_screenshot", description: "获取当前对话右侧画布的可见视口截图。", risk: "low", schema: { type: "object", properties: {} },
    execute: async (_args, context) => {
      const sessionId = sessionKey(context?.sessionId);
      await stateFor(sessionId);
      const image = await capture(sessionId);
      return { text: "当前画布视口", width: image.width, height: image.height, images: [{ mimeType: image.mimeType, data: image.data }] };
    } });
  registered.add("canvas_viewport_screenshot");
  await pi.agent.registerTool({ name: "canvas_wait_for_work", description: "仅用户明确要求等待时使用；正常送审后不调用。", risk: "low", activateOnReference: true,
    schema: { type: "object", properties: { projectId: { type: "string" }, workSessionId: { type: "string" }, seconds: { type: "integer", minimum: 1, maximum: 85, default: 85 } }, required: ["workSessionId"] },
    execute: async (args, context) => {
      const sessionId = sessionKey(context?.sessionId);
      await stateFor(sessionId);
      const connection = current(sessionId);
      const projectId = args?.projectId || connection.context?.projectId;
      if (!projectId || !args?.workSessionId) throw fail("INVALID_ARGUMENT", "缺少项目或工作会话 ID");
      const seconds = args.seconds ?? 85;
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 85) throw fail("INVALID_ARGUMENT", "等待时间应在 1～85 秒之间");
      return waitForWork(connection, projectId, args.workSessionId, seconds, context?.signal);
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
function reader(connection) {
  return async (name, args) => {
    const result = mcpResult(await connection.callTool(name, args, connection.controller.signal));
    throwIfToolError(result);
    return (await completeValue(connection, result, connection.controller.signal))?.data;
  };
}
exports.onTaskCheck = async ({ sessionId, keys, canReport, reason }) => {
  await stateFor(sessionId);
  const state = record(sessionId);
  if (state.status !== "connected") return { completed: state.status === "disconnected" ? keys : [] };
  const connection = current(sessionId);
  const read = reader(connection);
  if (eventTasks(connection) && reason && reason !== "poll") return events.check(connection, { sessionId, keys, canReport, reason }, read, review);
  return checkGenerations(connection, keys, canReport, read, review);
};
exports.onTaskReported = async ({ sessionId, keys }) => {
  await stateFor(sessionId);
  const connection = current(sessionId);
  if (!eventTasks(connection)) return;
  const read = reader(connection);
  const failures = [];
  const results = new Map();
  for (const key of keys) {
    const [profile, projectId, workSessionId, confirmationId] = JSON.parse(key);
    if (connection.profile.id !== profile || !connection.turnForKey(key)) continue;
    const args = { projectId, workSessionId };
    const scope = JSON.stringify(args);
    try {
      if (!results.has(scope)) results.set(scope, read("canvas_card_reviews", args));
      const result = await results.get(scope);
      if (result.reviews.some(item => item.confirmationId === confirmationId)) {
        await read("canvas_ack_card_review", { ...args, confirmationId });
      }
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "部分画布点评未能确认");
};
exports.onPanelInvoke = async (channel, payload = {}) => {
  if (channel === "inline.render" || channel === "inline.action") {
    const { sessionId, turnId } = payload.context;
    if (payload.viewId !== "approvals" || !turnId) return null;
    const cards = store.value.cards?.filter(card => card.sessionId === sessionId && card.turnId === turnId);
    if (!cards?.length) return null;
    await stateFor(sessionId);
    const connection = record(sessionId).connection;
    return approvals.render(connection, sessionId, cards, channel === "inline.action" && payload.action, reader(connection));
  }
  const sessionId = sessionKey(payload.sessionId);
  switch (channel) {
    case "canvas.claimApproval": return approvals.claim(current(sessionId, payload.channel), payload.approval);
    case "canvas.finishApproval": return approvals.finish(current(sessionId, payload.channel), payload);
    case "canvas.state": return stateFor(sessionId);
    case "canvas.connect": return connect(sessionId, payload);
    case "canvas.disconnect": return disconnect(sessionId);
    case "canvas.context": return updateContext(sessionId, payload);
    case "canvas.reference": return pi.composer.insertReferences({ sessionId, references: nodeReferences(sessionId, payload) });
    case "canvas.resolveReferences": return nodeReferences(sessionId, payload);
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
    fastWorkflow: "默认复用当前项目和登录。取原件直接用 canvas_download_asset（nodeIds + directory 批量，nodeId + filePath 单份）。canvas_quick_inspect 可带 includeImages=true，批量速览用 canvas_quick_review。单节点用 canvas_quick_create_node，可设 prepareGeneration=true 和顶层 providerConfigId；多账号无指定或有效偏好先询问。多镜头批量 canvas_edit、canvas_prepare_generation；pending 表示已送审、未提交。简报后结束本轮，不轮询。tracked 由宿主按整卡跟进，收到结果后统一点评。" }) };
};
exports.onUnload = async () => {
  active = false;
  for (const state of sessions.values()) { ++state.epoch; state.connection?.close(); }
  sessions.clear();
  await Promise.allSettled([...registered].map(name => pi.agent.unregisterTool(name)));
  registered.clear();
  await Promise.allSettled([pi.commands.unregister("canvas-bridge.open"), pi.commands.unregister("canvas-bridge.disconnect")]);
};
