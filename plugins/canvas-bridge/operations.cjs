"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { fail } = require("./connection.cjs");

const lifecycle = new Set(["canvas_begin_turn", "canvas_card_reviews", "canvas_ack_card_review"]);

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

// 只为插件内部消费的结果续读快照。对外仍保留画布的分页，绝不重放原写操作。
async function completeValue(connection, result, signal) {
  const value = structured(result);
  if (!value?.resultPage) return value;
  const { resultId, totalChars } = value.resultPage;
  if (typeof resultId !== "string" || !resultId || !Number.isSafeInteger(totalChars) || totalChars <= 0) {
    throw fail("INVALID_RESULT_PAGE", "画布结果分页信息无效");
  }
  let page = value.resultPage, json = "";
  for (;;) {
    if (page?.resultId !== resultId || page.totalChars !== totalChars || page.offset !== json.length ||
        typeof page.content !== "string" || !page.content.length) {
      throw fail("INVALID_RESULT_PAGE", "画布结果分页不连续");
    }
    json += page.content;
    if (page.nextOffset === null && json.length === totalChars) return JSON.parse(json);
    if (page.nextOffset !== json.length || json.length >= totalChars) throw fail("INVALID_RESULT_PAGE", "画布结果分页长度异常");
    const next = mcpResult(await connection.callTool("canvas_read_result", { resultId, offset: page.nextOffset }, signal));
    throwIfToolError(next);
    page = structured(next)?.resultPage;
  }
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
  const text = output.text ?? JSON.stringify(value);
  return { text: `${text}\n${JSON.stringify({ preview })}`, images };
}

async function prepareArgs(connection, name, args, properties, signal) {
  if (name === "canvas_quick_inspect" && args.includeImages && "imageDetail" in properties) args.imageDetail ??= "thumbnail";
  if ("projectId" in properties && !args.projectId) args.projectId = connection.context?.projectId;
  if ("pageId" in properties && !args.pageId && connection.context && args.projectId === connection.context.projectId) args.pageId = connection.context.pageId;
  if ("projectId" in properties && !args.projectId) throw fail("NO_PROJECT", "请打开画布项目或提供 projectId");
  if (name === "canvas_import_asset" && typeof args.filePath === "string" && args.filePath.trim()) {
    const filePath = args.filePath.trim();
    const bytes = await fs.promises.readFile(filePath, { signal });
    args.base64 = bytes.toString("base64");
    if (!args.filename) args.filename = path.basename(filePath);
    delete args.filePath;
  }
}

async function download(connection, { projectId, assetId, nodeId, nodeIds, assetIds, filePath, directory }, requestSignal) {
  projectId ||= connection.context?.projectId;
  if (!projectId) throw fail("NO_PROJECT", "请打开画布项目或提供 projectId");
  const batch = Boolean(nodeIds || assetIds);
  if ([assetId, nodeId, nodeIds, assetIds].filter(Boolean).length !== 1 || (batch ? !directory || filePath : !filePath || directory)) {
    throw fail("INVALID_ARGUMENT", "单份传 assetId 或 nodeId 和 filePath；批量传 assetIds 或 nodeIds 和 directory");
  }
  const ids = [...new Set(nodeIds || assetIds || [nodeId || assetId])];
  const signal = requestSignal ? AbortSignal.any([connection.controller.signal, requestSignal]) : connection.controller.signal;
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
      latest = (await completeValue(connection, result, combined))?.data;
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

module.exports = { lifecycle, mcpResult, structured, completeValue, toolText, toolOutput, throwIfToolError, inspectImages, prepareArgs, download, waitForWork };
