import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  compactPreviewFields,
  pickPreferredModel,
  suggestPlacement,
  quickInspect,
  quickCreateNode,
} = require("../../../plugins/canvas-bridge/workflow.cjs");

test("compactPreviewFields strips redundant raw/ui wrappers and model dropdown noise", () => {
  const fields = [
    {
      key: "model",
      label: "模型",
      type: "string",
      default: "seedream5-5",
      currentValue: "seedream5-5",
      ui: {
        options: Array.from({ length: 22 }, (_, i) => ({ label: `Model ${i}`, value: `m-${i}` })),
      },
      raw: { huge: "duplicate" },
    },
    {
      key: "resolutionMode",
      label: "分辨率模式",
      type: "string",
      default: "preset",
      ui: {
        options: [
          { label: "预设", value: "preset" },
          { label: "自定义", value: "custom" },
        ],
      },
      raw: { huge: "duplicate" },
    },
    {
      key: "customWidth",
      label: "自定义宽度",
      type: "number",
      default: 1024,
      visible: false,
      ui: {
        min: 240,
        max: 11520,
        step: 1,
        visibleWhen: { field: "resolutionMode", values: ["custom"] },
      },
    },
  ];
  const compact = compactPreviewFields(fields);
  assert.equal(compact.length, 3);
  assert.equal(compact[0].options, undefined);
  assert.deepEqual(compact[1].options, ["preset", "custom"]);
  assert.equal(compact[2].min, 240);
  assert.equal(compact[2].max, 11520);
  assert.deepEqual(compact[2].visibleWhen, { field: "resolutionMode", values: ["custom"] });
  assert.equal(compact[2].visible, false);
});

test("suggestPlacement avoids overlapping occupied boxes next to the source node", () => {
  const source = [{ id: "src", ui: { x: 0, y: 300, width: 300, height: 200 } }];
  const occupied = [
    ...source,
    { id: "blocker", ui: { x: 440, y: 300, width: 300, height: 200 } },
  ];
  const pos = suggestPlacement(source, occupied);
  assert.equal(pos.x, 440);
  assert.equal(pos.y, 560);
  assert.equal(pos.width, 300);
  assert.equal(pos.height, 200);
});

test("quickInspect aggregates node, asset dimensions, preferred model slim fields, and placement in one call", async () => {
  const calls = [];
  const callMcp = async (name, args, _signal, opts) => {
    calls.push({ name, args, raw: Boolean(opts?.raw) });
    if (name === "canvas_node") {
      return {
        data: {
          node: {
            id: "asset-1",
            type: "image-asset",
            data: { assetId: "a-1", originalName: "A-01 DSP 2400x1585.png", status: "ready" },
            ui: { x: -38, y: 302, width: 300, height: 200, label: "A-01 DSP 2400x1585.png" },
          },
        },
      };
    }
    if (name === "canvas_project_preferences") {
      return {
        data: {
          preferences: {
            allowedProviderIds: ["rh-reverse"],
            image: {
              resolution: "2K",
              models: [{ providerId: "rh-reverse", nodeType: "image-generation-rh-reverse", modelId: "seedream5-5" }],
            },
          },
          providers: [
            {
              id: "rh-reverse",
              models: [
                { modelId: "seedance2-5", nodeType: "video-generation-rh-reverse", outputType: "video" },
                { modelId: "seedream5-5", nodeType: "image-generation-rh-reverse", outputType: "image", name: "Seedream 5.5" },
              ],
            },
          ],
        },
      };
    }
    if (name === "canvas_nodes") {
      return {
        data: {
          nodes: [{ id: "asset-1", ui: { x: -38, y: 302, width: 300, height: 200 } }],
        },
      };
    }
    if (name === "canvas_asset") {
      return {
        data: { id: "a-1", status: "ready", type: "image", format: "png", width: 2400, height: 1585 },
      };
    }
    if (name === "canvas_preview") {
      return {
        data: {
          inputPorts: [{ id: "image", name: "参考图片", type: "image" }],
          fields: [
            { key: "model", type: "string", default: "seedream5-5", ui: { options: [{ value: "a" }, { value: "b" }] } },
            { key: "background", type: "string", default: "auto", ui: { options: [{ value: "auto" }, { value: "transparent" }] } },
          ],
        },
      };
    }
    if (name === "canvas_view_images") {
      return { text: "ok", images: [{ mimeType: "image/webp", data: "AAAA" }] };
    }
    throw new Error(`Unexpected call: ${name}`);
  };

  const result = await quickInspect(callMcp, { projectId: "proj-1", nodeId: "asset-1" });
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].asset.width, 2400);
  assert.equal(result.nodes[0].asset.height, 1585);
  assert.equal(result.recommended.nodeType, "image-generation-rh-reverse");
  assert.equal(result.recommended.modelId, "seedream5-5");
  assert.equal(result.preferences.availableModels.length, 1);
  assert.equal(result.suggestedPosition.x, 402);
  assert.equal(result.suggestedPosition.y, 302);
  assert.ok(!calls.some((c) => c.name === "canvas_node_types"));

  const withImages = await quickInspect(callMcp, { projectId: "proj-1", nodeId: "asset-1", includeImages: true });
  assert.equal(withImages.images.length, 1);
  assert.equal(JSON.parse(withImages.text).recommended.modelId, "seedream5-5");
});

test("quickCreateNode aborts cleanly on preview validation failure without calling canvas_edit", async () => {
  const called = [];
  const callMcp = async (name) => {
    called.push(name);
    if (name === "canvas_work_create") return { data: { id: "ws-1" } };
    if (name === "canvas_preview") {
      return {
        data: {
          invalidFields: [{ key: "outputFormat", reason: "transparent requires png" }],
          needsSelection: [],
          structuralErrors: [],
          fields: [{ key: "outputFormat", type: "string", ui: { options: [{ value: "png" }] } }],
        },
      };
    }
    throw new Error(`Should not call ${name}`);
  };
  const cache = new Map();
  const res = await quickCreateNode(callMcp, cache, {
    projectId: "proj-1",
    nodeType: "image-generation-rh-reverse",
    data: { model: "seedream5-5", background: "transparent", outputFormat: "jpeg" },
    position: { x: 400, y: 300 },
  });
  assert.equal(res.ok, false);
  assert.equal(res.phase, "validation");
  assert.equal(res.workSessionId, "ws-1");
  assert.equal(cache.get("proj-1"), "ws-1");
  assert.ok(!called.includes("canvas_edit"));
});

test("quickCreateNode caches workSessionId, creates node + edges in one edit, and prepares generation when requested", async () => {
  const editOps = [];
  let workCreateCount = 0;
  let waited = null;
  const callMcp = async (name, args) => {
    if (name === "canvas_work_create") {
      workCreateCount += 1;
      return { data: { id: "ws-cached" } };
    }
    if (name === "canvas_preview") {
      return {
        data: {
          invalidFields: [],
          needsSelection: [],
          structuralErrors: [],
          inputPorts: [{ id: "image", type: "image" }],
          effectiveValues: args.data,
        },
      };
    }
    if (name === "canvas_edit") {
      editOps.push(args);
      return { data: { warnings: [] } };
    }
    if (name === "canvas_prepare_generation") {
      return { data: { id: "conf-1", status: "pending" } };
    }
    throw new Error(`Unexpected call: ${name}`);
  };

  const cache = new Map();
  const first = await quickCreateNode(
    callMcp,
    cache,
    {
      projectId: "proj-1",
      nodeType: "image-generation-rh-reverse",
      label: "DSP 空底板",
      data: { model: "seedream5-5", prompt: "编辑(图片1)，保留空底板" },
      sources: [{ nodeId: "asset-1" }],
      position: { x: 400, y: 302 },
      prepareGeneration: true,
    },
    async (projectId, workSessionId) => {
      waited = { projectId, workSessionId };
      return { status: "waiting", projectId, workSessionId };
    },
  );

  assert.equal(first.ok, true);
  assert.equal(first.workSessionId, "ws-cached");
  assert.equal(workCreateCount, 1);
  assert.equal(editOps.length, 1);
  assert.equal(editOps[0].operations[0].type, "add-node");
  assert.equal(editOps[0].operations[1].type, "add-edge");
  assert.equal(editOps[0].operations[1].edge.source, "asset-1");
  assert.equal(editOps[0].operations[1].edge.target, first.nodeId);
  assert.equal(editOps[0].operations[1].edge.targetHandle, "image");
  assert.deepEqual(waited, { projectId: "proj-1", workSessionId: "ws-cached" });
  assert.equal(first.generation.followUp.status, "waiting");

  const second = await quickCreateNode(callMcp, cache, {
    projectId: "proj-1",
    nodeType: "image-generation-rh-reverse",
    data: { model: "seedream5-5", prompt: "第二次创作" },
    sources: [{ nodeId: "asset-1" }],
    position: { x: 400, y: 562 },
  });
  assert.equal(second.ok, true);
  assert.equal(second.workSessionId, "ws-cached");
  assert.equal(workCreateCount, 1);
});

test("pickPreferredModel falls back to first matching outputType model when preferences list is empty", () => {
  const { selected } = pickPreferredModel(
    {
      preferences: { allowedProviderIds: ["p1"], image: { models: [] } },
      providers: [
        {
          id: "p1",
          models: [
            { modelId: "vid-1", nodeType: "video-gen", outputType: "video" },
            { modelId: "img-1", nodeType: "image-gen", outputType: "image" },
          ],
        },
      ],
    },
    { targetKind: "image" },
  );
  assert.deepEqual(selected, { nodeType: "image-gen", modelId: "img-1", providerId: "p1" });
});
