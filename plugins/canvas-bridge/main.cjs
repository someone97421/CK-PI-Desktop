"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { ConnectionStore } = require("./store.cjs");
const { CanvasConnection, fail } = require("./connection.cjs");
const { quickReview } = require("./review.cjs");
const { generationKey, checkGenerations } = require("./generation.cjs");
const approvals = require("./approvals.cjs");
const events = require("./card-events.cjs");
const lifecycle = new Set(["canvas_begin_turn", "canvas_card_reviews", "canvas_ack_card_review"]);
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
      if (eventTasks(connection) && store.value.cards?.some(card => card.sessionId === sessionId)) {
        void pi.ui.refreshInlineView({ sessionId });
        void pi.agent.notifyTasks(sessionId);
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
// 桌面端对带图结果只将 text 和 images 发给模型，附加状态也必须出现在正文中。
function videoOutput(result, audioInfo) {
  const output = toolOutput(result);
  if (!output?.images) return { ...output, ...audioInfo };
  return { ...output, ...audioInfo, text: JSON.stringify({ ...(result.structuredContent ?? { text: output.text }), ...audioInfo }) };
}

async function inspectImages(connection, args, result, signal) {
  const output = toolOutput(result);
  const value = structured(result);
  const nodes = value?.data?.nodes;
  if (!Array.isArray(nodes)) return output;
  const ids = [...new Set(nodes.map(node => node.assetId).filter(Boolean))];
  const images = output.images ?? [];
  if (images.length >= ids.length) return output;
  // 画布快查最多 10 个节点，服务端只尝试前 6 个不同资产（含非图片）。
  const remaining = ids.slice(6);
  const preview = { requested: ids.length, firstBatchReceived: images.length };
  if (remaining.length && args.imageDetail !== "original" && connection.tools.some(tool => tool.name === "canvas_view_images")) {
    try {
      const extra = mcpResult(await connection.callTool("canvas_view_images", {
        projectId: args.projectId, assetIds: remaining, detail: "thumbnail",
      }, signal));
      preview.additional = structured(extra)?.assets;
      throwIfToolError(extra);
      images.push(...(toolOutput(extra).images ?? []));
    } catch (error) {
      signal?.throwIfAborted();
      connection.controller.signal.throwIfAborted();
      preview.error = error.message;
      preview.unavailable = remaining;
    }
  } else if (remaining.length) {
    preview.notRequested = remaining;
  }
  preview.received = images.length;
  if (!images.length) return { ...value, preview };
  // 首批全缺图时 toolOutput 返回结构化对象而非 text，补图后仍要保留节点上下文。
  const text = output.text ?? JSON.stringify(value);
  return { text: `${text}\n${JSON.stringify({ preview })}`, images };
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
async function downloadAsset({ projectId, assetId, nodeId, nodeIds, assetIds, filePath, directory }, context) {
  const sessionId = sessionKey(context?.sessionId);
  await stateFor(sessionId);
  const connection = current(sessionId);
  projectId ||= connection.context?.projectId;
  if (!projectId) throw fail("NO_PROJECT", "请在右侧画布打开项目，或提供明确的 projectId");
  const batch = Boolean(nodeIds || assetIds);
  if ([assetId, nodeId, nodeIds, assetIds].filter(Boolean).length !== 1 || (batch ? !directory || filePath : !filePath || directory)) {
    throw fail("INVALID_ARGUMENT", "单份传 assetId 或 nodeId 和 filePath；批量传 assetIds 或 nodeIds 和 directory");
  }
  const ids = [...new Set(nodeIds || assetIds || [nodeId || assetId])];
  const signal = context?.signal ? AbortSignal.any([connection.controller.signal, context.signal]) : connection.controller.signal;
  const nodes = new Map();
  if (nodeId || nodeIds) {
    const result = mcpResult(await connection.callTool("canvas_node_details", { projectId, nodeIds: ids, includeEdges: false }, signal));
    throwIfToolError(result);
    for (const { node } of structured(result).data.nodes) nodes.set(node.id, node.data);
  }
  const downloads = new Map();
  async function resolveItem(id, index) {
    let key = id;
    if (nodeId || nodeIds) {
      const data = nodes.get(id);
      if (!data) throw fail("NODE_NOT_FOUND", `找不到节点 ${id}`);
      const outputs = Array.isArray(data.outputAssetIds) ? data.outputAssetIds : [];
      key = data.assetId || data.outputAssetId || data.resultAssetId || data.output?.assetId ||
        (outputs.includes(data.primaryOutputAssetId) ? data.primaryOutputAssetId : outputs.length === 1 ? outputs[0] : undefined);
      if (!key) throw fail("NO_ASSET_FILE", outputs.length ? `请指定 assetId：${outputs.join("、")}` : "节点没有明确素材，请从任务结果指定 assetId");
    }
    if (!downloads.has(key)) downloads.set(key, saveAsset(connection, projectId, key, filePath, directory, index, signal));
    const saved = await downloads.get(key);
    return nodeId || nodeIds ? { ...saved, nodeId: id } : saved;
  }
  if (!batch) return resolveItem(ids[0], 0);
  const items = [];
  for (let start = 0; start < ids.length; start += 3) {
    signal.throwIfAborted();
    const group = await Promise.allSettled(ids.slice(start, start + 3).map((id, i) => resolveItem(id, start + i)));
    signal.throwIfAborted();
    items.push(...group.map((item, i) => item.status === "fulfilled" ? item.value : {
      [nodeIds ? "nodeId" : "assetId"]: ids[start + i], error: item.reason.message, code: item.reason.code,
    }));
  }
  return { projectId, items };
}
async function saveAsset(connection, projectId, assetId, filePath, directory, index, signal) {
  const result = mcpResult(await connection.callTool("canvas_asset", { projectId, assetId }, signal));
  throwIfToolError(result);
  const asset = structured(result)?.data;
  if (!asset?.filename) throw fail("NO_ASSET_FILE", "画布未返回素材文件名");
  const generated = asset.source === "generated";
  const key = encodeURIComponent(generated ? asset.id : asset.filename);
  const url = `${connection.localOrigin}/${generated ? "outputs" : "assets"}/${encodeURIComponent(projectId)}/${key}`;
  const filename = path.basename(asset.originalName || asset.filename).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  const target = filePath ? path.resolve(filePath) : path.resolve(directory, `${index + 1}-${filename}`);
  const response = await fetch(url, { redirect: "manual", signal });
  if (response.status !== 200 || response.headers.get("content-type")?.startsWith("text/html")) {
    await response.body?.cancel();
    if (response.status === 401 || response.headers.has("x-nas-login-required") || response.headers.get("location")?.includes("/__gateway/login")) {
      throw fail("NAS_LOGIN_REQUIRED", "画布登录已失效，请在插件中重新连接");
    }
    throw fail("DOWNLOAD_FAILED", `画布原件下载失败（HTTP ${response.status}）`);
  }
  const output = fs.createWriteStream(target, { flags: "wx" });
  let created = false;
  output.once("open", () => { created = true; });
  try {
    await pipeline(response.body, output, { signal });
  } catch (error) {
    if (created) await fs.promises.rm(target, { force: true });
    throw error;
  }
  return { projectId, assetId, filePath: target, filename: asset.originalName || asset.filename, bytes: output.bytesWritten };
}
function review(connection, args, signal) {
  return quickReview(connection, {
    ...args, includeAudio: !!capabilities.pluginToolAudio && args.includeAudio !== false,
  }, signal, capabilities.pluginContactSheet ? pi.agent.contactSheet : undefined);
}

async function followGeneration(connection, projectId, workSessionId, confirmation, wait, context, startedAt) {
  if (confirmation?.status !== "pending" || !workSessionId) return;
  if (!confirmation.id || connection.controller.signal.aborted) return;
  const { sessionId, turnId } = context;
  const key = generationKey(connection, projectId, workSessionId, confirmation.id);
  if (turnId) {
    const cards = store.value.cards ??= [];
    if (!cards.some(card => card.sessionId === sessionId && card.key === key)) {
      cards.push({ sessionId, turnId, key });
      store.save();
      try { await pi.ui.refreshInlineView?.({ sessionId, turnId }); }
      catch (error) { context.log?.(`画布审批卡刷新失败：${error.message}`); }
    }
  }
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
  if (name === "canvas_quick_inspect" && args.includeImages && "imageDetail" in properties) {
    args.imageDetail ??= "thumbnail";
  }
  if ("projectId" in properties && !args.projectId) args.projectId = connection.context?.projectId;
  if ("pageId" in properties && !args.pageId && connection.context && args.projectId === connection.context.projectId) args.pageId = connection.context.pageId;
  if ("projectId" in properties && !args.projectId) throw fail("NO_PROJECT", "请在右侧画布打开项目，或提供明确的 projectId");
  if (name === "canvas_quick_create_node" && !args.workSessionId) {
    const cached = state.workSessions.get(args.projectId);
    if (cached) args.workSessionId = cached;
  }
  if (name === "canvas_import_asset" && typeof args.filePath === "string" && args.filePath.trim()) {
    const filePath = args.filePath.trim();
    const bytes = await fs.promises.readFile(filePath, { signal: context?.signal });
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
    if (result.isError === true && (value?.code === "VALIDATION_FAILED" || value?.data?.operationId)) return value;
    throwIfToolError(result);
    const follow = args.prepareGeneration && await followGeneration(connection, args.projectId, workSessionId, value?.data?.generation, wait, context, startedAt);
    if (follow) {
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
  if (name === "canvas_prepare_generation") {
    const value = structured(result);
    const followUp = await followGeneration(connection, args.projectId, args.workSessionId, value?.data, wait, context, startedAt);
    if (followUp) return { ...value, followUp };
  }
  return toolOutput(result);
}
async function waitForWork(connection, projectId, workSessionId, seconds, signal, confirmationId) {
  const deadline = Date.now() + seconds * 1000;
  const timeout = AbortSignal.timeout(seconds * 1000);
  const combined = AbortSignal.any([connection.controller.signal, timeout, ...(signal ? [signal] : [])]);
  let latest;
  let nextHeartbeat = 0;
  try {
    while (Date.now() < deadline) {
      combined.throwIfAborted();
      const result = mcpResult(await connection.callTool("canvas_work_state", { projectId, workSessionId }, combined));
      throwIfToolError(result, "读取画布工作状态失败");
      latest = structured(result)?.data;
      if (!latest || !Array.isArray(latest.confirmations) || !Array.isArray(latest.tasks)) throw fail("INVALID_WORK_STATE", "画布工作状态格式无效");
      const confirmations = latest.confirmations.filter(item => item.workSessionId === workSessionId && (!confirmationId || item.id === confirmationId));
      const items = confirmations.flatMap(item => item.items);
      const waiting = items.length === 0 || items.some(item => {
        if (item.decision === "skip" || item.decision === "reject") return false;
        const task = latest.tasks.find(task => task.id === item.taskId);
        if (task) return !["succeeded", "failed", "canceled"].includes(task.status);
        return ["pending", "invalidated", "submitting"].includes(item.status) || Boolean(item.taskId);
      });
      if (!waiting) return { status: "settled", projectId, workSessionId, state: latest };
      if (Date.now() >= nextHeartbeat) {
        const heartbeat = mcpResult(await connection.callTool("canvas_work_heartbeat", { projectId, workSessionId }, combined));
        throwIfToolError(heartbeat, "刷新画布工作心跳失败");
        nextHeartbeat = Date.now() + 15000;
      }
      await delay(Math.min(2000, Math.max(1, deadline - Date.now())), undefined, { signal: combined });
    }
  } catch (error) {
    if (!timeout.aborted || signal?.aborted || connection.controller.signal.aborted) throw error;
  }
  return { status: "waiting", projectId, workSessionId, state: latest, continuationTool: "canvas_wait_for_work" };
}
async function updateContext(sessionId, payload) {
  const connection = current(sessionId, payload.channel);
  const project = payload.context?.projectId;
  if (project && connection.lastProject && connection.lastProject !== project) {
    for (const stream of connection.streams?.values() ?? []) stream.controller.abort();
    connection.streams?.clear();
    await pi.agent.stopTasks?.(sessionId);
  }
  if ((connection.context?.projectId !== project || connection.context?.pageId !== payload.context?.pageId) &&
      store.value.cards?.some(card => card.sessionId === sessionId)) {
    void pi.ui.refreshInlineView?.({ sessionId });
  }
  if (project) connection.lastProject = project;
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
    return structured(result)?.data;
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
