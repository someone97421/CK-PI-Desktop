"use strict";
const { createHash, randomUUID } = require("node:crypto");

const text = (text, key, title) => ({ kind: "text", text, key, title });
const shortId = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 24);
const labels = { pending: "待确认", invalidated: "配置已变更", submitting: "提交中", submitted: "已提交",
  rejected: "已忽略", skipped: "已忽略", queued: "排队中", running: "运行中", succeeded: "成功", failed: "失败", canceled: "已取消" };
const pending = item => !item.taskId && ["pending", "invalidated"].includes(item.status);
exports.pending = pending;

function findCard(state, { projectId, workSessionId, confirmationId }) {
  return state.confirmations.find(c => c.id === confirmationId && c.workSessionId === workSessionId && c.projectId === projectId);
}
function samePage(connection, request) {
  return !connection.controller.signal.aborted && request.pageId === connection.context?.pageId &&
    request.params.projectId === connection.context?.projectId && request.channel === connection.channel;
}
function release(connection, request, error) {
  if (connection.approvals.get(request.key) !== request) return;
  clearTimeout(request.timer);
  connection.approvals.delete(request.key);
  if (error) (connection.approvalErrors ??= new Map()).set(request.key, error);
  if (!connection.controller.signal.aborted) void pi.ui.refreshInlineView({ sessionId: request.sessionId });
}

// 动作只来自插件在点击时重建的按钮，面板及嵌入页只处理保存，不指定操作或请求路径。
async function submit(connection, { params, decision }) {
  const { projectId, confirmationId, nodeId } = params;
  const root = `/api/projects/${encodeURIComponent(projectId)}/agent/confirmations/${encodeURIComponent(confirmationId)}`;
  const single = nodeId !== undefined;
  const suffix = decision === "approve" ? "approve" : single ? "decision" : "reject";
  const path = single ? `${root}/nodes/${encodeURIComponent(nodeId)}/${suffix}` : `${root}/${suffix}`;
  await connection.request(path, { method: "POST", body: suffix === "decision" ? { decision: "reject" } : {} });
}
async function dispatch(connection, sessionId, key, selected, readWork) {
  const requests = connection.approvals ??= new Map();
  if (requests.has(key)) return;
  const request = { ...selected, key, sessionId, readWork, channel: connection.channel, pageId: connection.context?.pageId };
  connection.approvalErrors?.delete(key);
  requests.set(key, request);
  if (!connection.context?.projectId) {
    try { await submit(connection, request); }
    finally { release(connection, request); }
    return;
  }
  request.approval = randomUUID();
  request.expires = Date.now() + 30000;
  request.timer = setTimeout(() => release(connection, request, "保存超时，请重新打开原项目后确认"), 30000);
  try {
    await pi.ui.revealView({ viewId: "canvas", sessionId, canvasId: connection.canvasId,
      location: JSON.stringify({ approval: request.approval, channel: request.channel }) });
  } catch (error) {
    if (!request.consumed) release(connection, request);
    throw error;
  }
}
exports.claim = (connection, approval) => {
  for (const request of connection.approvals?.values() ?? []) {
    if (!approval || request.approval !== approval || request.claimed || Date.now() >= request.expires || !samePage(connection, request)) continue;
    request.claimed = true;
    return request.params;
  }
  return null;
};
exports.finish = async (connection, { approval, flushed, error, channel }) => {
  const request = [...(connection.approvals?.values() ?? [])].find(r => r.approval === approval && r.claimed && !r.consumed);
  if (!request || channel !== request.channel) throw new Error("本次确认已失效，请刷新卡片");
  request.consumed = true;
  clearTimeout(request.timer);
  try {
    const { projectId, workSessionId, confirmationId, nodeId } = request.params;
    if (error) throw new Error(error);
    if (flushed?.projectId !== projectId || flushed.workSessionId !== workSessionId || flushed.confirmationId !== confirmationId ||
        !samePage(connection, request) || Date.now() >= request.expires) throw new Error("未确认原项目的保存结果，请重新确认");
    const state = await readCardState(connection, request.readWork, request.params);
    const card = findCard(state, request.params);
    if (!samePage(connection, request) || Date.now() >= request.expires ||
        !card?.items.some(item => pending(item) && (nodeId === undefined || item.nodeId === nodeId))) {
      throw new Error("确认单状态已变化，请刷新卡片");
    }
    await submit(connection, request);
  } catch (failure) {
    release(connection, request, failure.message);
    throw failure;
  }
  release(connection, request);
  return null;
};

// 单卡只取这张确认单及其任务，避免每次刷新都分页读取整个工作会话的编辑历史。
async function readCardState(connection, readWork, { projectId, workSessionId, confirmationId }) {
  if (confirmationId && connection.tools?.some(tool => tool.name === "canvas_confirmation")) {
    const card = await readWork("canvas_confirmation", { projectId, confirmationId });
    if (!Array.isArray(card?.items) || !Array.isArray(card.tasks)) throw new Error("画布确认单格式无效");
    return { confirmations: [card], tasks: card.tasks };
  }
  return readWork("canvas_work_state", { projectId, workSessionId });
}

exports.render = async function render(connection, sessionId, cards, action, readWork) {
  const children = [], states = new Map();
  for (const { key } of cards) {
    const [connectionId, projectId, workSessionId, confirmationId] = JSON.parse(key);
    const title = `画布送审 · ${confirmationId.slice(0, 8)}`;
    if (!connection || connectionId !== connection.profile.id) {
      children.push(text(`${title} · 请连接原画布`));
      continue;
    }
    const scope = JSON.stringify([projectId, workSessionId]);
    if (!states.has(scope)) states.set(scope, readCardState(connection, readWork, {
      projectId, workSessionId, confirmationId: cards.length === 1 ? confirmationId : undefined,
    }));
    let state;
    try { state = await states.get(scope); }
    catch (error) { children.push(text(`${title} · ${error.message}`)); continue; }
    connection.controller.signal.throwIfAborted();
    const params = { projectId, workSessionId, confirmationId };
    const card = findCard(state, params);
    if (!card) { children.push(text(`${title} · 未找到确认单`)); continue; }
    const active = connection.context?.projectId ? connection.context.projectId === projectId : !!connection.context || !connection.lastProject;
    const busy = connection.approvals?.has(key) ?? false;
    const id = (op, item) => shortId(connection.channel, sessionId, connection.context?.pageId, key, card.updatedAt, op, item?.id);
    let selected, focus;
    const locate = item => {
      const actionId = id("focus", item);
      if (action === actionId) focus = item ? [item.nodeId] : card.items.map(i => i.nodeId);
      return { kind: "action", action: actionId, text: item ? "定位" : "定位全部" };
    };
    const partial = card.items.some(item => item.taskId || item.status === "submitting");
    const buttons = (target, item) => {
      for (const decision of ["approve", "ignore"]) {
        const actionId = id(decision, item);
        if (action === actionId) selected = { params: item ? { ...params, nodeId: item.nodeId } : params, decision };
        const label = decision === "approve" ? "批准" : "忽略";
        target.push({ kind: "action", key: decision, action: actionId, disabled: busy,
          text: item ? label : partial && decision === "ignore" ? "忽略其他" : `全部${label}` });
      }
    };
    const items = card.items.map(item => {
      const task = state.tasks.find(t => t.id === item.taskId && t.projectId === projectId && t.nodeId === item.nodeId &&
        t.agentContext?.workSessionId === workSessionId && t.agentContext.confirmationId === confirmationId && t.agentContext.itemId === item.id);
      return { item, task, model: task?.modelId || item.snapshot?.modelId };
    });
    const sharedModel = items.every(({ model }) => model === items[0].model) && items[0]?.model;
    const heading = [text("画布送审"), text(`${items.length} 项`, "count")];
    if (items.length > 1) heading.push(locate());
    if (sharedModel) heading.push(text(sharedModel, "model", sharedModel));
    const rows = [{ kind: "row", key: "header", children: heading }];
    for (const { item, task, model } of items) {
      const status = task?.status ?? item.status;
      const progress = ["running", "queued"].includes(status) && Number.isFinite(task?.progress) ? ` ${task.progress}%` : "";
      const name = item.snapshot?.nodeLabel || item.nodeId;
      const line = [text(name, "name", name)];
      if (model && !sharedModel) line.push(text(model, "model", model));
      line.push(text(`${labels[status] ?? status}${progress}`, `status-${status}`), locate(item));
      if (active && pending(item)) buttons(line, item);
      const error = task?.result?.error ?? item.error;
      if (error) line.push(text(error, "error"));
      rows.push({ kind: "row", children: line });
    }
    if (card.items.some(pending)) {
      if (!active) rows.push(text("请定位到送审项目后确认"));
      else if (card.items.length > 1) {
        const line = [];
        buttons(line);
        rows.push({ kind: "row", key: "footer", children: line });
      }
      const error = connection.approvalErrors?.get(key);
      if (error) rows.push(text(error));
    }
    if (focus) await pi.ui.revealView({ viewId: "canvas", sessionId, canvasId: connection.canvasId,
      location: JSON.stringify({ connectionId, projectId, nodeIds: focus }) });
    if (selected && !busy) await dispatch(connection, sessionId, key, selected, readWork);
    children.push({ kind: "column", key: shortId(key), children: rows });
  }
  return { kind: "column", key: "canvas-approvals", children };
};
