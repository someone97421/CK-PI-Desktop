"use strict";
const { AsyncResource } = require("node:async_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { pending } = require("./approvals.cjs");
const { generationKey } = require("./generation.cjs");

// 模块加载时没有工具调用上下文；后台推送不能继承已结束的工具调用身份。
const background = new AsyncResource("canvas-card-events");
const scopeOf = (projectId, workSessionId) => JSON.stringify([projectId, workSessionId]);

exports.subscribe = function subscribe(connection, sessionId, projectId, workSessionId, keys) {
  const streams = connection.streams ??= new Map();
  const scope = scopeOf(projectId, workSessionId);
  const existing = streams.get(scope);
  if (existing) {
    for (const key of keys) existing.keys.add(key);
    return;
  }
  const controller = new AbortController();
  const tracked = new Set(keys);
  streams.set(scope, { controller, keys: tracked });
  const signal = AbortSignal.any([controller.signal, connection.controller.signal]);
  const path = `/api/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(workSessionId)}/card-reviews/events`;
  background.runInAsyncScope(async () => {
    const wake = (turns, settled) => {
      if (signal.aborted) return;
      const updates = [...turns].map(turnId => pi.ui.refreshInlineView({ sessionId, turnId }));
      void Promise.all([...updates, settled && pi.agent.notifyTasks(sessionId)]).catch(error => {
        if (!signal.aborted) console.warn("画布任务唤醒失败", error.message);
      });
    };
    let retry = 1000;
    while (!signal.aborted) {
      try {
        const response = await fetch(new URL(path, connection.origin), { signal, redirect: "error", headers: {
          accept: "text/event-stream", authorization: `Bearer ${connection.token}`,
          ...(connection.ticket ? { "x-canvas-mcp-ticket": connection.ticket } : {}),
        } });
        if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
          await response.body?.cancel();
          if ([401, 403, 404].includes(response.status)) {
            // 失效身份需由重连恢复，已删除会话交给正常结算检查清理。
            if (response.status === 404) wake([], true);
            else if (!signal.aborted) await pi.ui.showToast(`画布订阅已失效（HTTP ${response.status}），请重新连接`, "warn");
            return;
          }
          throw new Error(`画布事件流不可用（HTTP ${response.status}）`);
        }
        const decoder = new TextDecoder();
        let buffer = "", name = "";
        for await (const chunk of response.body) {
          const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
          buffer = lines.pop();
          const turns = new Set();
          let settled = false;
          for (const line of lines) {
            if (line.startsWith("event:")) name = line.slice(6).trim();
            if (!line.startsWith("data:")) continue;
            const terminal = name === "card-review" || name === "card-settled";
            if (!terminal && name !== "card-progress" && name !== "card-changed") continue;
            const { confirmationId } = JSON.parse(line.slice(5));
            const key = generationKey(connection, projectId, workSessionId, confirmationId);
            if (!tracked.has(key)) continue;
            const turnId = connection.turnForKey(key);
            if (turnId) turns.add(turnId);
            settled ||= terminal;
          }
          retry = 1000;
          if (settled || turns.size) wake(turns, settled);
        }
      } catch (error) {
        if (!signal.aborted) console.warn("画布事件流断开", error.message);
      }
      if (!signal.aborted) await delay(retry, undefined, { signal }).catch(() => {});
      retry = Math.min(30000, retry * 2);
    }
  });
};

exports.check = async function check(connection, { sessionId, keys, reason, canReport }, read, review) {
  const groups = new Map(), completed = [], reviews = [];
  let reportProject, deferred = false;
  for (const key of keys) {
    const [profile, projectId, workSessionId, confirmationId] = JSON.parse(key);
    if (profile !== connection.profile.id || (connection.context?.projectId && connection.context.projectId !== projectId)) {
      completed.push(key);
      continue;
    }
    const scope = scopeOf(projectId, workSessionId);
    if (!groups.has(scope)) groups.set(scope, { projectId, workSessionId, requests: new Map() });
    groups.get(scope).requests.set(confirmationId, key);
  }
  // 同一工作会话可分批登记；先到的检查结果不能关闭后来确认单的订阅。
  for (const [scope, { projectId, workSessionId, requests }] of groups) {
    exports.subscribe(connection, sessionId, projectId, workSessionId, requests.values());
    const args = { projectId, workSessionId };
    try {
      let state = await read("canvas_work_state", args);
      const owned = state.confirmations.filter(card => card.workSessionId === workSessionId && card.projectId === projectId);
      // 服务端追加顺序才是边界，不依赖并发工具返回顺序。
      const last = reason === "user-turn" && owned.findLast(card => requests.has(card.id));
      const result = last ? await read("canvas_begin_turn", { ...args, throughConfirmationId: last.id }) : await read("canvas_card_reviews", args);
      if (last) {
        state = await read("canvas_work_state", args);
        await pi.ui.refreshInlineView({ sessionId });
      }
      for (const [id, key] of requests) {
        if (result.runningConfirmationIds.includes(id)) continue;
        const item = result.reviews.find(r => r.workSessionId === workSessionId && r.confirmationId === id);
        if (!item) {
          const card = state.confirmations.find(c => c.id === id && c.workSessionId === workSessionId);
          if (card?.items.some(pending)) continue;
        } else {
          if (!canReport) continue;
          if (reportProject && reportProject !== projectId) { deferred = true; continue; }
          reportProject = projectId;
          reviews.push(item);
        }
        completed.push(key);
      }
    } catch (error) {
      if (!["WORK_SESSION_NOT_FOUND", "PROJECT_NOT_FOUND"].includes(error.code)) throw error;
      completed.push(...requests.values());
    }
    const stream = connection.streams.get(scope);
    if (!stream) continue;
    for (const key of requests.values()) if (completed.includes(key)) stream.keys.delete(key);
    if (!stream.keys.size) {
      stream.controller.abort();
      connection.streams.delete(scope);
    }
  }
  if (!reviews.length) return { completed };
  const assetIds = [...new Set(reviews.flatMap(r => r.items.flatMap(item => item.taskStatus === "succeeded" ? item.outputAssetIds : [])))];
  const preview = assetIds.length ? await review(connection, { projectId: reportProject, assetIds }) : undefined;
  connection.controller.signal.throwIfAborted();
  if (connection.context?.projectId && connection.context.projectId !== reportProject) return { completed };
  // 其他项目使用独立的媒体编号；下一次空闲时继续，不依赖 SSE 重发。
  if (deferred) await pi.agent.notifyTasks(sessionId);
  return { completed, report: { ...preview, text: JSON.stringify({ projectId: reportProject, reviews, review: preview && JSON.parse(preview.text) }) } };
};
