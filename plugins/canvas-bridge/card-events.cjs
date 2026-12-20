"use strict";
const { AsyncResource } = require("node:async_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { pending } = require("./approvals.cjs");
const { generationKey } = require("./generation.cjs");

// 模块加载时没有工具调用上下文；后台推送不能继承已结束的工具调用身份。
const background = new AsyncResource("canvas-card-events");
const scopeOf = (projectId, workSessionId) => JSON.stringify([projectId, workSessionId]);

function awaitingResult(card, tasks) {
  if (!card || card.reviewedAt !== undefined) return false;
  return card.items.some(item => {
    if (pending(item) || item.status === "submitting") return true;
    if (!item.taskId) return false;
    // 已提交的任务可能已被用户清出历史；列表完整时以整卡结算为准。
    if (!tasks) return true;
    return tasks.some(t => t.id === item.taskId && !["succeeded", "failed", "canceled"].includes(t.status));
  });
}

exports.subscribe = function subscribe(connection, sessionId, projectId, workSessionId, keys, onEvent) {
  const streams = connection.streams ??= new Map();
  const scope = scopeOf(projectId, workSessionId);
  if (connection.deniedStreams?.has(scope)) return;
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
            // 404 交给已登记的任务检查处理，不能在重建流时循环自唤醒。
            if (!signal.aborted && response.status !== 404) {
              (connection.deniedStreams ??= new Set()).add(scope);
              const message = `画布订阅已失效（HTTP ${response.status}），请重新连接`;
              if (onEvent) onEvent({ error: message });
              else await pi.ui.showToast(message, "warn");
            }
            if (onEvent && response.status === 404) onEvent({ error: "画布工作会话不存在" });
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
            if (!line.trim()) { name = ""; continue; }
            if (line.startsWith("event:")) name = line.slice(6).trim();
            if (!line.startsWith("data:")) continue;
            const terminal = name === "card-review" || name === "card-settled";
            if (!terminal && name !== "card-progress" && name !== "card-changed") continue;
            const { confirmationId } = JSON.parse(line.slice(5));
            const key = generationKey(connection, projectId, workSessionId, confirmationId);
            if (!tracked.has(key)) continue;
            if (onEvent) {
              if (terminal) tracked.delete(key);
              onEvent({ confirmationId, name });
              if (!tracked.size) {
                if (streams.get(scope)?.controller === controller) streams.delete(scope);
                controller.abort();
                return;
              }
              continue;
            }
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
  }).finally(() => {
    if (streams.get(scope)?.controller === controller) streams.delete(scope);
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
      let state, last;
      if (reason === "user-turn") {
        state = await read("canvas_work_state", args);
        // 服务端追加顺序才是边界，不依赖并发工具返回顺序。
        last = state.confirmations.findLast(card => card.workSessionId === workSessionId &&
          card.projectId === projectId && requests.has(card.id));
      }
      let result = last ? await read("canvas_begin_turn", { ...args, throughConfirmationId: last.id })
        : await read("canvas_card_reviews", args);
      if (last) {
        state = undefined;
        try { await pi.ui.refreshInlineView({ sessionId }); }
        catch (error) { console.warn("画布审批卡刷新失败", error.message); }
      }
      // 点评接口不区分待批准和静默结束。只在需要时读明细，并防止两次读取间刚好批准而误删跟进。
      const unknown = [...requests.keys()].filter(id => !result.runningConfirmationIds.includes(id) &&
        !result.reviews.some(item => item.confirmationId === id));
      if (unknown.length && !state) {
        state = await read("canvas_work_state", args);
        if (state.confirmations.some(card => unknown.includes(card.id) && !awaitingResult(card, state.tasks))) {
          result = await read("canvas_card_reviews", args);
        }
      }
      for (const [id, key] of requests) {
        if (result.runningConfirmationIds.includes(id)) continue;
        const item = result.reviews.find(r => r.workSessionId === workSessionId && r.confirmationId === id);
        if (!item) {
          const card = state?.confirmations.find(c => c.id === id && c.workSessionId === workSessionId);
          if (!unknown.includes(id) || awaitingResult(card, state?.tasks)) continue;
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
    const stream = connection.streams?.get(scope);
    if (!stream) continue;
    for (const key of requests.values()) if (completed.includes(key)) stream.keys.delete(key);
    if (!stream.keys.size) {
      stream.controller.abort();
      connection.streams.delete(scope);
    }
  }
  if (!reviews.length) return { completed };
  const assetIds = [...new Set(reviews.flatMap(r => r.items.flatMap(item => item.taskStatus === "succeeded" ? item.outputAssetIds : [])))];
  let preview, summary;
  if (assetIds.length) {
    try {
      preview = await review(connection, { projectId: reportProject, assetIds });
      summary = JSON.parse(preview.text);
    } catch (error) {
      connection.controller.signal.throwIfAborted();
      console.warn("画布点评预览失败", error.message);
      preview = undefined;
      summary = { incomplete: true, warnings: ["预览读取失败，未验收作品内容"] };
    }
  }
  connection.controller.signal.throwIfAborted();
  if (connection.context?.projectId && connection.context.projectId !== reportProject) return { completed };
  // 其他项目使用独立的媒体编号；下一次空闲时继续，不依赖 SSE 重发。
  if (deferred) await pi.agent.notifyTasks(sessionId);
  return { completed, report: { ...preview, text: JSON.stringify({ projectId: reportProject, reviews, review: summary }) } };
};
