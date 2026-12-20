"use strict";
const { lifecycle, mcpResult, prepareArgs, inspectImages, download, waitForWork } = require("../operations.cjs");
const { quickReview } = require("../review.cjs");

const string = { type: "string" };
const ids = { type: "array", items: string, minItems: 1 };
const local = [
  { name: "canvas_open", description: "打开画布连接面板，返回本机链接、当前项目及选中节点。", inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true } },
  { name: "canvas_download_asset", description: "下载画布原件。单个节点或素材用 filePath，批量用 directory，均为本机绝对路径。",
    inputSchema: { type: "object", properties: { projectId: string, nodeId: string, assetId: string, nodeIds: { ...ids, maxItems: 100 }, assetIds: ids, filePath: string, directory: string } } },
  { name: "canvas_quick_review", description: "按节点或素材批量速览图片、视频抽帧及文本。", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { projectId: string, nodeIds: ids, assetIds: ids, includeAudio: { type: "boolean" } } } },
  { name: "canvas_wait_for_work", description: "限时等待指定工作会话，返回确认单和任务状态。",
    inputSchema: { type: "object", properties: { projectId: string, workSessionId: string, confirmationId: string,
      seconds: { type: "integer", minimum: 1, maximum: 85, default: 45 } }, required: ["workSessionId"] } },
];

function definitions(tools) {
  const result = new Map(local.map(tool => [tool.name, tool]));
  for (const { name, description, inputSchema, annotations } of tools) {
    if (lifecycle.has(name) || result.has(name) || !/^canvas_[a-z0-9_]+$/.test(name)) continue;
    const schema = { ...inputSchema };
    const upload = name === "canvas_import_asset";
    if (upload) schema.properties = { ...schema.properties, filePath: { type: "string", description: "本机文件绝对路径，可代替 base64 和 filename" } };
    if (schema.required) schema.required = schema.required.filter(key => key !== "projectId" && key !== "pageId" && !(upload && (key === "base64" || key === "filename")));
    result.set(name, { name, description, annotations, inputSchema: schema });
  }
  return result;
}

function json(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}
function media(value) {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (!value.images) return json(value);
  const content = [{ type: "text", text: value.text }, ...value.images.map(image => ({ type: "image", ...image }))];
  if (value.audio) content.push({ type: "audio", ...value.audio });
  return { content };
}

async function execute(connection, tool, input, signal) {
  const args = { ...input };
  const { name, inputSchema } = tool;
  await prepareArgs(connection, name, args, inputSchema.properties || {}, signal);
  if (name === "canvas_download_asset") return json(await download(connection, args, signal));
  if (name === "canvas_quick_review") return media(await quickReview(connection, { ...args, includeAudio: !!args.includeAudio }, signal));
  if (name === "canvas_wait_for_work") {
    const { workSessionId, seconds = 45, confirmationId } = args;
    if (!workSessionId || !Number.isInteger(seconds) || seconds < 1 || seconds > 85) throw new Error("请提供工作会话 ID 和 1～85 秒等待时间");
    return json(await waitForWork(connection, args.projectId, workSessionId, seconds, signal, confirmationId));
  }
  // 不根据进程或项目猜测工作会话：多个对话可能由同一宿主进程服务。
  const result = mcpResult(await connection.callTool(name, args, signal));
  if (!result.isError && name === "canvas_quick_inspect" && args.includeImages) {
    return media(await inspectImages(connection, args, result, signal));
  }
  return result;
}
module.exports = { definitions, execute, json };
