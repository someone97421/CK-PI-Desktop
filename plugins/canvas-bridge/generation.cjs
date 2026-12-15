"use strict";

// 用本次 prepare 返回的确认单做基线，不读取可能已被后续生成覆盖的节点输出。
exports.generationKey = (connection, projectId, workSessionId, confirmationId) =>
  JSON.stringify([connection.profile.id, projectId, workSessionId, confirmationId]);

function outcome(item, confirmation, state, projectId) {
  const { id: itemId, nodeId, taskId, decision } = item;
  const { id: confirmationId, workSessionId } = confirmation;
  const detail = { workSessionId, confirmationId, itemId, nodeId, taskId, decision };
  if (decision === "skip" || decision === "reject") return { ...detail, status: decision };
  if (item.status === "failed" || (item.status === "invalidated" && !taskId)) {
    return { ...detail, status: item.status, error: item.error };
  }
  if (!taskId) return;
  const task = state.tasks.find(t => t.id === taskId && t.projectId === projectId && t.nodeId === nodeId &&
    t.agentContext?.workSessionId === workSessionId && t.agentContext.confirmationId === confirmationId &&
    t.agentContext.itemId === itemId);
  if (!task || !["succeeded", "failed", "canceled"].includes(task.status)) return;
  const { outputAssetIds = [], primaryOutputAssetId, error } = task.result ?? {};
  const assetIds = task.status === "succeeded" ? [...new Set([primaryOutputAssetId, ...outputAssetIds].filter(Boolean))] : [];
  return { ...detail, status: task.status, assetIds, error };
}

exports.checkGenerations = async function checkGenerations(connection, keys, canReport, readWork, review) {
  const completed = [], outcomes = [], work = new Map();
  let projectId;
  for (const key of keys) {
    const [profile, project, workSessionId, confirmationId] = JSON.parse(key);
    if (profile !== connection.profile.id || (connection.context?.projectId && connection.context.projectId !== project)) {
      completed.push(key);
      continue;
    }
    // 不同画布项目不共用同一组媒体编号。
    projectId ??= project;
    if (project !== projectId) continue;
    if (!work.has(workSessionId)) work.set(workSessionId, []);
    work.get(workSessionId).push({ key, confirmationId });
  }
  for (const [workSessionId, requests] of work) {
    const args = { projectId, workSessionId };
    let state;
    try {
      state = await readWork("canvas_work_state", args);
    } catch (error) {
      if (error.code !== "WORK_SESSION_NOT_FOUND" && error.code !== "PROJECT_NOT_FOUND") throw error;
      completed.push(...requests.map(request => request.key));
      continue;
    }
    let waiting = false;
    for (const { key, confirmationId } of requests) {
      const confirmation = state.confirmations.find(c => c.id === confirmationId && c.workSessionId === workSessionId);
      if (!confirmation?.items.length) {
        completed.push(key);
        continue;
      }
      const results = confirmation.items.map(item => outcome(item, confirmation, state, projectId));
      if (results.some(item => !item)) waiting = true;
      else if (canReport) {
        completed.push(key);
        outcomes.push(...results);
      }
    }
    if (waiting) await readWork("canvas_work_heartbeat", args);
  }
  if (!outcomes.length) return { completed };
  const assetIds = [...new Set(outcomes.flatMap(item => item.assetIds ?? []))];
  const preview = assetIds.length ? await review(connection, { projectId, assetIds }) : undefined;
  connection.controller.signal.throwIfAborted();
  if (connection.context?.projectId && connection.context.projectId !== projectId) return { completed };
  const text = JSON.stringify({ projectId, outcomes, review: preview && JSON.parse(preview.text) });
  return { completed, report: { ...preview, text } };
};
