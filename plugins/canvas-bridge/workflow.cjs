"use strict";
const { randomBytes } = require("node:crypto");

const DEFAULT_WIDTH = 300;
const DEFAULT_HEIGHT = 200;

function shortId() {
  return randomBytes(4).toString("hex");
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractAssetId(node) {
  const data = node?.data;
  if (!isPlainObject(data)) return undefined;
  for (const key of ["assetId", "outputAssetId", "resultAssetId"]) {
    if (typeof data[key] === "string" && data[key].trim()) return data[key].trim();
  }
  if (Array.isArray(data.outputAssetIds) && typeof data.outputAssetIds[0] === "string" && data.outputAssetIds[0].trim()) {
    return data.outputAssetIds[0].trim();
  }
  if (isPlainObject(data.output) && typeof data.output.assetId === "string" && data.output.assetId.trim()) {
    return data.output.assetId.trim();
  }
  return undefined;
}

function compactPreviewFields(fields) {
  return asArray(fields).map((field) => {
    const out = { key: field.key };
    if (field.label) out.label = field.label;
    if (field.type) out.type = field.type;
    if (field.required) out.required = true;
    if (field.default !== undefined) out.default = field.default;
    if (field.currentValue !== undefined && field.currentValue !== field.default) out.currentValue = field.currentValue;
    if (field.visible === false) out.visible = false;
    const ui = isPlainObject(field.ui) ? field.ui : {};
    if (field.key !== "model") {
      if (Array.isArray(ui.options) && ui.options.length > 0) {
        out.options = ui.options.map((opt) => (isPlainObject(opt) ? opt.value : opt));
      } else if (Array.isArray(field.enum) && field.enum.length > 0) {
        out.options = field.enum;
      }
    }
    for (const bound of ["min", "max", "step"]) {
      if (typeof ui[bound] === "number") out[bound] = ui[bound];
      else if (typeof field[bound] === "number") out[bound] = field[bound];
    }
    if (typeof field.minLength === "number") out.minLength = field.minLength;
    if (typeof field.maxLength === "number") out.maxLength = field.maxLength;
    if (ui.visibleWhen) out.visibleWhen = ui.visibleWhen;
    if (ui.hiddenWhen) out.hiddenWhen = ui.hiddenWhen;
    return out;
  });
}

function pickPreferredModel(preferencesData, { targetKind = "image", nodeType, modelId, providerId } = {}) {
  const preferences = isPlainObject(preferencesData?.preferences) ? preferencesData.preferences : {};
  const providers = asArray(preferencesData?.providers);
  const kindPref = isPlainObject(preferences[targetKind]) ? preferences[targetKind] : {};
  const preferredModels = asArray(kindPref.models);
  const availableModels = [];
  for (const provider of providers) {
    for (const model of asArray(provider?.models)) {
      if (model.outputType && model.outputType !== targetKind) continue;
      availableModels.push({
        providerId: provider.id,
        nodeType: model.nodeType,
        modelId: model.modelId,
        ...(model.name ? { name: model.name } : {}),
      });
    }
  }

  let selected = null;
  if (nodeType || modelId) {
    const matched = availableModels.find((item) =>
      (!nodeType || item.nodeType === nodeType) && (!modelId || item.modelId === modelId),
    ) || preferredModels.find((item) =>
      (!nodeType || item.nodeType === nodeType) && (!modelId || item.modelId === modelId),
    );
    selected = {
      nodeType: nodeType || matched?.nodeType,
      modelId: modelId || matched?.modelId,
      providerId: providerId || matched?.providerId,
    };
  } else if (preferredModels.length > 0) {
    const top = preferredModels[0];
    selected = { nodeType: top.nodeType, modelId: top.modelId, providerId: top.providerId };
  } else if (availableModels.length > 0) {
    const top = availableModels[0];
    selected = { nodeType: top.nodeType, modelId: top.modelId, providerId: top.providerId };
  }

  const summary = {
    allowedProviderIds: asArray(preferences.allowedProviderIds),
    targetKind,
    ...(kindPref.aspectRatio ? { aspectRatio: kindPref.aspectRatio } : {}),
    ...(kindPref.resolution ? { resolution: kindPref.resolution } : {}),
    preferredModels,
    availableModels: availableModels.slice(0, 20),
    ...(preferences.instructions ? { instructions: preferences.instructions } : {}),
  };

  return { selected, summary };
}

function boxOf(node) {
  const ui = node?.ui || {};
  return {
    x: typeof ui.x === "number" ? ui.x : 0,
    y: typeof ui.y === "number" ? ui.y : 0,
    width: typeof ui.width === "number" && ui.width > 0 ? ui.width : DEFAULT_WIDTH,
    height: typeof ui.height === "number" && ui.height > 0 ? ui.height : DEFAULT_HEIGHT,
  };
}

function overlaps(a, b, margin = 24) {
  return a.x < b.x + b.width + margin &&
    a.x + a.width + margin > b.x &&
    a.y < b.y + b.height + margin &&
    a.y + a.height + margin > b.y;
}

function suggestPlacement(sourceNodes, existingNodes, options = {}) {
  const width = options.width ?? DEFAULT_WIDTH;
  const height = options.height ?? DEFAULT_HEIGHT;
  const gapX = options.gapX ?? 140;
  const gapY = options.gapY ?? 60;
  const occupied = asArray(existingNodes).map(boxOf);
  const sources = asArray(sourceNodes).map(boxOf);

  const baseX = sources.length > 0
    ? Math.round(Math.max(...sources.map((item) => item.x + item.width)) + gapX)
    : occupied.length > 0
      ? Math.round(Math.max(...occupied.map((item) => item.x + item.width)) + gapX)
      : 100;
  const baseY = sources.length > 0 ? Math.round(sources[0].y) : 100;

  const isFree = (x, y) => !occupied.some((box) => overlaps({ x, y, width, height }, box));
  if (isFree(baseX, baseY)) return { x: baseX, y: baseY, width, height };

  const stepY = height + gapY;
  for (let col = 0; col < 4; col += 1) {
    const x = baseX + col * (width + gapX);
    for (let row = 0; row <= 10; row += 1) {
      if (row === 0 && col === 0) continue;
      if (isFree(x, baseY + row * stepY)) return { x, y: baseY + row * stepY, width, height };
      if (row > 0 && isFree(x, baseY - row * stepY)) return { x, y: baseY - row * stepY, width, height };
    }
  }
  return { x: baseX, y: baseY + stepY, width, height };
}

function summarizeNode(node, asset) {
  const ui = boxOf(node);
  const data = isPlainObject(node?.data) ? node.data : {};
  const assetId = extractAssetId(node);
  const result = {
    id: node.id,
    type: node.type,
    label: node?.ui?.label || data.originalName || data.filename || node.id,
    ui,
    ...(typeof data.status === "string" ? { status: data.status } : {}),
    ...(typeof data.prompt === "string" && data.prompt ? { prompt: data.prompt } : {}),
    ...(assetId ? { assetId } : {}),
  };
  if (isPlainObject(asset)) {
    result.asset = {
      id: asset.id || assetId,
      ...(asset.status ? { status: asset.status } : {}),
      ...(asset.type ? { type: asset.type } : {}),
      ...(asset.format ? { format: asset.format } : {}),
      ...(typeof asset.width === "number" ? { width: asset.width } : {}),
      ...(typeof asset.height === "number" ? { height: asset.height } : {}),
      ...(asset.originalName ? { originalName: asset.originalName } : {}),
    };
  }
  return result;
}

async function quickInspect(callMcp, args, signal) {
  const projectId = args.projectId;
  const targetKind = args.targetKind === "video" ? "video" : "image";
  const rawNodeIds = Array.isArray(args.nodeIds)
    ? args.nodeIds
    : typeof args.nodeId === "string" && args.nodeId.trim()
      ? [args.nodeId.trim()]
      : [];
  const nodeIds = [...new Set(rawNodeIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))].slice(0, 10);

  const nodesFetch = nodeIds.length === 1
    ? callMcp("canvas_node", { projectId, nodeId: nodeIds[0] }, signal).then((res) => (res?.data?.node ? [res.data.node] : []))
    : nodeIds.length > 1
      ? callMcp("canvas_node_details", { projectId, nodeIds, includeEdges: false }, signal).then((res) => asArray(res?.data?.nodes))
      : Promise.resolve([]);

  const [fetchedNodes, prefsRes, allNodesRes] = await Promise.all([
    nodesFetch,
    callMcp("canvas_project_preferences", { projectId }, signal).catch(() => null),
    callMcp("canvas_nodes", { projectId, limit: 100 }, signal).catch(() => null),
  ]);

  const { selected, summary: preferences } = pickPreferredModel(prefsRes?.data, {
    targetKind,
    nodeType: args.nodeType,
    modelId: args.modelId,
    providerId: args.providerId,
  });

  const assetIds = [...new Set(fetchedNodes.map(extractAssetId).filter(Boolean))];
  const previewData = {};
  if (selected?.modelId) previewData.model = selected.modelId;
  if (selected?.providerId) previewData.provider = selected.providerId;

  const [assets, previewRes, imagesRes] = await Promise.all([
    Promise.all(assetIds.map((assetId) =>
      callMcp("canvas_asset", { projectId, assetId }, signal)
        .then((res) => [assetId, res?.data || null])
        .catch(() => [assetId, null]),
    )),
    selected?.nodeType
      ? callMcp("canvas_preview", { projectId, nodeType: selected.nodeType, data: previewData }, signal).catch(() => null)
      : Promise.resolve(null),
    args.includeImages === true && assetIds.length > 0
      ? callMcp("canvas_view_images", { projectId, assetIds: assetIds.slice(0, 6), detail: args.imageDetail === "thumbnail" ? "thumbnail" : "original" }, signal, { raw: true }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const assetMap = new Map(assets);
  const nodes = fetchedNodes.map((node) => summarizeNode(node, assetMap.get(extractAssetId(node))));
  const previewDataObj = previewRes?.data;
  const recommended = selected?.nodeType ? {
    nodeType: selected.nodeType,
    ...(selected.modelId ? { modelId: selected.modelId } : {}),
    ...(selected.providerId ? { providerId: selected.providerId } : {}),
    ...(previewDataObj ? {
      inputPorts: asArray(previewDataObj.inputPorts),
      ...(isPlainObject(previewDataObj.inputLimits) && Object.keys(previewDataObj.inputLimits).length > 0
        ? { inputLimits: previewDataObj.inputLimits }
        : {}),
      fields: compactPreviewFields(previewDataObj.fields),
    } : {}),
  } : null;

  const existingNodes = asArray(allNodesRes?.data?.nodes);
  const suggestedPosition = suggestPlacement(fetchedNodes, existingNodes);

  const payload = {
    projectId,
    targetKind,
    nodes,
    preferences,
    recommended,
    suggestedPosition,
  };

  if (imagesRes && Array.isArray(imagesRes.images) && imagesRes.images.length > 0) {
    return { text: JSON.stringify(payload), images: imagesRes.images };
  }
  return payload;
}

async function quickCreateNode(callMcp, sessionWorkCache, args, waitForWorkFn, signal) {
  const projectId = args.projectId;
  const nodeType = typeof args.nodeType === "string" ? args.nodeType.trim() : "";
  if (!nodeType) throw Object.assign(new Error("缺少 nodeType"), { code: "INVALID_ARGUMENT" });
  const data = isPlainObject(args.data) ? { ...args.data } : {};
  const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : undefined;
  const sources = asArray(args.sources).filter((src) => isPlainObject(src) && typeof src.nodeId === "string" && src.nodeId.trim());

  let workSessionId = typeof args.workSessionId === "string" && args.workSessionId.trim()
    ? args.workSessionId.trim()
    : sessionWorkCache.get(projectId);

  const needPosition = !isPlainObject(args.position) || typeof args.position.x !== "number" || typeof args.position.y !== "number";
  const [workRes, previewRes, sourceNodesRes, allNodesRes] = await Promise.all([
    workSessionId
      ? Promise.resolve(null)
      : callMcp("canvas_work_create", {
          projectId,
          goal: (typeof args.goal === "string" && args.goal.trim()) || label || `创建 ${nodeType} 节点`,
          todos: [{ id: "create", title: label || "创建并连接画布节点", status: "in_progress" }],
        }, signal),
    args.skipPreview === true
      ? Promise.resolve(null)
      : callMcp("canvas_preview", { projectId, nodeType, data }, signal),
    needPosition && sources.length > 0
      ? callMcp("canvas_node", { projectId, nodeId: sources[0].nodeId.trim() }, signal)
          .then((res) => (res?.data?.node ? [res.data.node] : []))
          .catch(() => [])
      : Promise.resolve([]),
    needPosition
      ? callMcp("canvas_nodes", { projectId, limit: 100 }, signal).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (!workSessionId) {
    workSessionId = workRes?.data?.id;
    if (!workSessionId) throw Object.assign(new Error("创建画布工作会话失败"), { code: "WORK_SESSION_FAILED" });
    sessionWorkCache.set(projectId, workSessionId);
  }

  const preview = previewRes?.data;
  if (preview) {
    const invalidFields = asArray(preview.invalidFields);
    const needsSelection = asArray(preview.needsSelection);
    const structuralErrors = asArray(preview.structuralErrors);
    if (invalidFields.length > 0 || needsSelection.length > 0 || structuralErrors.length > 0) {
      return {
        ok: false,
        phase: "validation",
        projectId,
        workSessionId,
        invalidFields,
        needsSelection,
        structuralErrors,
        warnings: asArray(preview.warnings),
        inputPorts: asArray(preview.inputPorts),
        fields: compactPreviewFields(preview.fields),
      };
    }
  }

  const position = needPosition
    ? suggestPlacement(sourceNodesRes, asArray(allNodesRes?.data?.nodes))
    : {
        x: args.position.x,
        y: args.position.y,
        width: typeof args.position.width === "number" ? args.position.width : DEFAULT_WIDTH,
        height: typeof args.position.height === "number" ? args.position.height : DEFAULT_HEIGHT,
      };

  const suffix = `${Date.now()}-${shortId()}`;
  const finalNodeId = typeof args.nodeId === "string" && args.nodeId.trim()
    ? args.nodeId.trim()
    : `${nodeType}-${suffix}`;
  const finalOperationId = typeof args.operationId === "string" && args.operationId.trim()
    ? args.operationId.trim()
    : `quick-create-${suffix}`;

  const defaultTargetHandle = asArray(preview?.inputPorts)[0]?.id || "image";
  const edges = sources.map((src, index) => ({
    id: `edge-${src.nodeId.trim()}-to-${finalNodeId}-${index + 1}`,
    source: src.nodeId.trim(),
    sourceHandle: typeof src.sourceHandle === "string" && src.sourceHandle.trim() ? src.sourceHandle.trim() : "output",
    target: finalNodeId,
    targetHandle: typeof src.targetHandle === "string" && src.targetHandle.trim() ? src.targetHandle.trim() : defaultTargetHandle,
  }));

  const operations = [
    {
      type: "add-node",
      node: {
        id: finalNodeId,
        type: nodeType,
        data,
        ui: { ...position, ...(label ? { label } : {}) },
      },
    },
    ...edges.map((edge) => ({ type: "add-edge", edge })),
  ];

  const editRes = await callMcp("canvas_edit", {
    projectId,
    workSessionId,
    operationId: finalOperationId,
    operations,
  }, signal);

  let generation;
  if (args.prepareGeneration === true) {
    const reqId = typeof args.requestId === "string" && args.requestId.trim()
      ? args.requestId.trim()
      : `req-${finalNodeId}`;
    const prep = await callMcp("canvas_prepare_generation", {
      projectId,
      workSessionId,
      requestId: reqId,
      nodeIds: [finalNodeId],
    }, signal);
    if (prep?.data?.status === "pending" && typeof waitForWorkFn === "function") {
      const followUp = await waitForWorkFn(projectId, workSessionId);
      generation = { ...prep, followUp };
    } else {
      generation = prep;
    }
  }

  return {
    ok: true,
    projectId,
    workSessionId,
    operationId: finalOperationId,
    nodeId: finalNodeId,
    position,
    edges,
    warnings: asArray(editRes?.data?.warnings),
    ...(preview?.effectiveValues ? { effectiveValues: preview.effectiveValues } : {}),
    ...(generation ? { generation } : {}),
  };
}

module.exports = {
  extractAssetId,
  compactPreviewFields,
  pickPreferredModel,
  suggestPlacement,
  quickInspect,
  quickCreateNode,
};
