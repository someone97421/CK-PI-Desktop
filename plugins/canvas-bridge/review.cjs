"use strict";

function ids(values) {
  return [...new Set(values.filter(id => typeof id === "string" && id.trim()).map(id => id.trim()))];
}

function* batches(items, size) {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

function unpack(response) {
  const result = response?.data?.content ? response.data : response;
  if (!Array.isArray(result?.content)) throw new Error("画布工具没有返回有效结果");
  const { content, isError } = result;
  let value = result.structuredContent;
  const text = content.find(block => block.type === "text")?.text;
  if (!value && text) {
    try { value = JSON.parse(text); } catch { /* 图片说明或纯文本错误 */ }
  }
  // 全部缩略图未命中时仍需逐项检查，裸资产 ID 可能指向视频。
  if (!Array.isArray(value?.assets) && (isError || value?.success === false)) {
    throw new Error(value?.error || text || "画布工具执行失败");
  }
  return { value, content };
}

function image(block) {
  if (block?.mimeType?.startsWith("image/") && block.data) return { mimeType: block.mimeType, data: block.data };
}

function describe({ node, summary }, assets) {
  const { id: nodeId, type, data = {} } = node;
  const assetIds = ids([data.primaryOutputAssetId, data.outputAssetId, data.resultAssetId,
    ...(Array.isArray(data.outputAssetIds) ? data.outputAssetIds : []), data.output?.assetId,
    data.assetId, data.latestMediaAssetId ?? data.latestFrameAssetId]);
  const kind = data.outputMediaType ?? data.latestMediaType ?? data.assetType ?? data.type ??
    (type === "asset-markdown" ? "markdown" : type?.match(/^(video|image|audio)-asset$/)?.[1]);
  for (const assetId of assetIds) {
    const item = assets.get(assetId) ?? { assetId };
    if (["image", "video", "audio", "markdown"].includes(kind)) item.type ??= kind;
    assets.set(assetId, item);
  }
  const result = { nodeId, type, name: node.ui?.label || summary?.name, status: data.status,
    lastTaskId: data.lastTaskId, error: data.error || undefined, assetIds };
  const text = [data.outputText, data.text, data.content].find(value => typeof value === "string" && value);
  if (text) {
    result.text = text.slice(0, 1000);
    if (text.length > result.text.length) result.textTruncated = true;
  } else if (!assetIds.length && !result.error) result.notPreviewed = "无文本或资产产物";
  return result;
}

function thumbnails(batch, { value, content }, previews) {
  const rows = value?.assets;
  if (!Array.isArray(rows)) throw new Error("缺少缩略图资产清单");
  const blocks = content.filter(block => block.type === "image");
  const hits = rows.filter(row => !row.error);
  // 成功项与像素一一对应；数量异常时不可错位验收。
  const byId = new Map(rows.map(row => [row.assetId, row]));
  const pictures = new Map(hits.map((row, i) => [row.assetId, image(blocks[i])]));
  for (const item of batch) {
    const row = byId.get(item.assetId);
    if (!row) item.error = "缩略图清单缺项";
    else if (row.error) {
      item.error = row.error;
    } else if (hits.length !== blocks.length || !pictures.get(item.assetId)) item.error = "缩略图与清单不匹配";
    else {
      item.type = "image";
      previews.set(item, pictures.get(item.assetId));
    }
  }
}

exports.quickReview = async function quickReview(connection, args, signal, makeSheet) {
  const { projectId, nodeIds = [], assetIds = [], includeAudio = true } = args;
  const nodes = [], assets = new Map(), previews = new Map(), images = [], warnings = [];
  let audio;
  function check() {
    signal?.throwIfAborted();
    connection.controller?.signal.throwIfAborted();
  }
  async function call(name, input) {
    check();
    const response = await connection.callTool(name, { projectId, ...input }, signal);
    check();
    return unpack(response);
  }
  check();
  for (const batch of batches(ids(nodeIds), 100)) {
    try {
      const { value } = await call("canvas_node_details", { nodeIds: batch, includeEdges: false });
      if (!Array.isArray(value?.data?.nodes)) throw new Error("缺少节点清单");
      const details = new Map(value.data.nodes.map(entry => [entry.node.id, entry]));
      for (const nodeId of batch) {
        const entry = details.get(nodeId);
        nodes.push(entry ? describe(entry, assets) : { nodeId, error: "未返回该节点" });
      }
    } catch (error) {
      check();
      nodes.push({ nodeIds: batch, error: error.message });
    }
  }
  for (const assetId of ids(assetIds)) if (!assets.has(assetId)) assets.set(assetId, { assetId });
  if (!nodes.length && !assets.size) throw new Error("请指定 nodeIds 或 assetIds");
  const items = [...assets.values()];
  for (const batch of batches(items.filter(item => !item.type || item.type === "image"), 6)) {
    try {
      thumbnails(batch, await call("canvas_view_images", {
        assetIds: batch.map(item => item.assetId), detail: "thumbnail",
      }), previews);
    } catch (error) {
      check();
      for (const item of batch) item.error = error.message;
    }
  }
  for (const item of items) {
    if (item.type === "audio" || item.type === "markdown") item.notPreviewed = "非图片或视频";
    // 图片接口对缺失、未就绪和非图片返回同一错误，仅对类型未知的此类资产试取视频。
    const possibleVideo = !item.type && item.error === "当前项目中没有已就绪的该图片资产";
    if (item.type !== "video" && !possibleVideo) continue;
    const requestAudio = includeAudio && !audio;
    try {
      const { value, content } = await call("canvas_view_video", { assetId: item.assetId, includeAudio: requestAudio });
      if (value?.assetId && value.assetId !== item.assetId) throw new Error("视频资产 ID 不匹配");
      const grid = image(content.find(block => block.type === "image"));
      if (!grid) throw new Error("缺少视频预览图");
      previews.set(item, grid);
      delete item.error;
      Object.assign(item, { type: "video", duration: value?.duration, hasAudio: value?.hasAudio });
      const track = content.find(block => block.type === "audio" && block.mimeType === "audio/mpeg" && block.data);
      if (requestAudio && track) {
        audio = { mimeType: track.mimeType, data: track.data };
        item.audio = "attached";
      } else if (item.hasAudio !== false) {
        if (requestAudio) item.audioError = value?.audioError || "未返回 MP3";
        else item.audio = includeAudio ? "仅附首条音轨" : "未请求";
      }
    } catch (error) {
      check();
      item.error = item.error ? `${item.error}；${error.message}` : error.message;
    }
  }
  const photos = items.filter(item => item.type === "image" && previews.has(item));
  if (makeSheet && photos.length > 6) {
    for (const group of batches(photos, 6)) {
      if (group.length === 1) break;
      try {
        const sheet = image(await makeSheet(group.map(item => previews.get(item))));
        check();
        if (!sheet) throw new Error("未返回有效联系表");
        previews.set(group[0], sheet);
        group.forEach((item, i) => {
          item.cell = i + 1;
          if (i) previews.delete(item);
        });
      } catch (error) {
        check();
        warnings.push(`联系表合成失败，保留单图：${error.message}`);
        break;
      }
    }
  }
  let sheetNumber;
  for (const item of items) {
    if (previews.has(item)) item.image = images.push(previews.get(item));
    if (item.cell === 1) sheetNumber = item.image;
    if (item.cell) item.image = sheetNumber;
  }
  const incomplete = nodes.some(node => node.error || node.notPreviewed || node.textTruncated || node.status === "failed") ||
    items.some(item => item.error || item.notPreviewed || item.audioError);
  return { text: JSON.stringify({ projectId, nodes, assets: items, incomplete, warnings: warnings.length ? warnings : undefined }),
    images, ...(audio ? { audio } : {}) };
};
