import { describe, expect, it } from "vitest";
import {
  extractReferencedPluginIds,
  resolveReferencedPluginTools,
  searchDeferredTools,
  type DeferredToolCandidate,
  type PluginToolActivationIdentity,
} from "./deferred-tool-activation.js";

describe("extractReferencedPluginIds", () => {
  it("extracts unique plugin IDs only from valid v1 plugin reference blocks", () => {
    const text = [
      "[插件引用:local.canvas-bridge]",
      '{"version":1,"label":"A-01.png","data":{"nodeId":"n1"}}',
      "[/插件引用]",
      "[插件引用:local.canvas-bridge]",
      '{"version":1,"label":"A-02.png"}',
      "[/插件引用]",
      "[插件引用:demo.bad-version]",
      '{"version":2,"label":"future"}',
      "[/插件引用]",
      "[插件引用:demo.missing-label]",
      '{"version":1,"label":"   "}',
      "[/插件引用]",
      "[插件引用:demo.bad-json]",
      "{not-json}",
      "[/插件引用]",
      "[插件引用:demo.notes]",
      '{"version":1,"label":"会议纪要"}',
      "[/插件引用]",
    ].join("\n");

    expect(extractReferencedPluginIds(text)).toEqual(["local.canvas-bridge", "demo.notes"]);
  });

  it("returns empty array when no reference block exists", () => {
    expect(extractReferencedPluginIds("普通消息，不包含任何引用")).toEqual([]);
  });
});

describe("resolveReferencedPluginTools", () => {
  const ref = (pluginId: string) =>
    `[插件引用:${pluginId}]\n{"version":1,"label":"item"}\n[/插件引用]\n请处理`;

  it("activates only activateOnReference tools when a plugin marks a lean subset", () => {
    const tools: PluginToolActivationIdentity[] = [
      { name: "plugin_local_canvas_bridge_quick_inspect", pluginId: "local.canvas-bridge", activateOnReference: true },
      { name: "plugin_local_canvas_bridge_view_images", pluginId: "local.canvas-bridge", activateOnReference: true },
      { name: "plugin_local_canvas_bridge_director_edit", pluginId: "local.canvas-bridge" },
      { name: "plugin_other_tool", pluginId: "other.plugin", activateOnReference: true },
    ];
    expect(resolveReferencedPluginTools(ref("local.canvas-bridge"), tools, () => true)).toEqual([
      "plugin_local_canvas_bridge_quick_inspect",
      "plugin_local_canvas_bridge_view_images",
    ]);
  });

  it("activates all allowed tools for small unmarked plugins (<= 8) and skips large unmarked plugins", () => {
    const small: PluginToolActivationIdentity[] = [
      { name: "plugin_demo_notes_read", pluginId: "demo.notes" },
      { name: "plugin_demo_notes_write", pluginId: "demo.notes" },
    ];
    expect(resolveReferencedPluginTools(ref("demo.notes"), small, (name) => name.endsWith("_read"))).toEqual([
      "plugin_demo_notes_read",
    ]);

    const large: PluginToolActivationIdentity[] = Array.from({ length: 12 }, (_, i) => ({
      name: `plugin_demo_huge_tool_${i}`,
      pluginId: "demo.huge",
    }));
    expect(resolveReferencedPluginTools(ref("demo.huge"), large, () => true)).toEqual([]);
  });

  it("falls back to plugin prefix matching when pluginId is omitted, while excluding user MCP tools", () => {
    const tools: PluginToolActivationIdentity[] = [
      { name: "plugin_demo_notes_read" },
      { name: "plugin_demo_notes_mcp", mcpServerId: "srv-1" },
    ];
    expect(resolveReferencedPluginTools(ref("demo.notes"), tools, () => true)).toEqual([
      "plugin_demo_notes_read",
    ]);
  });
});

describe("searchDeferredTools", () => {
  const candidates: DeferredToolCandidate[] = [
    { name: "BrowserPreview", description: "Preview an HTML file in the built-in browser panel." },
    { name: "PluginCheck", description: "Validate a PI-Desktop plugin directory." },
    { name: "PluginPack", description: "Validate and package a PI-Desktop plugin." },
    { name: "plugin_local_canvas_bridge_canvas_node", description: "Inspect one node." },
    { name: "plugin_local_canvas_bridge_canvas_nodes", description: "List nodes." },
    { name: "plugin_local_canvas_bridge_canvas_node_types", description: "List node types." },
    { name: "plugin_local_canvas_bridge_canvas_node_details", description: "Batch node details." },
    { name: "plugin_local_canvas_bridge_canvas_project_preferences", description: "Project preferences." },
    { name: "plugin_local_canvas_bridge_canvas_work_create", description: "Create work session." },
    { name: "plugin_local_canvas_bridge_canvas_asset", description: "Inspect asset." },
    { name: "plugin_local_canvas_bridge_canvas_edit", description: "Edit canvas graph." },
  ];

  it("preserves single-term exact and top-4 bounded matching", () => {
    expect(searchDeferredTools("BrowserPreview", candidates)[0]).toBe("BrowserPreview");
    expect(searchDeferredTools("+BrowserPreview", candidates)[0]).toBe("BrowserPreview");
    expect(searchDeferredTools("canvas_node", candidates)).toHaveLength(4);
    expect(searchDeferredTools("canvas_node", candidates)[0]).toBe("plugin_local_canvas_bridge_canvas_node");
  });

  it("strips + prefixes and prevents broad prefixes from crowding out distinct batch terms", () => {
    const found = searchDeferredTools(
      "+canvas_node +canvas_project_preferences +canvas_work_create +canvas_asset +canvas_node_types",
      candidates,
    );
    expect(found).toEqual([
      "plugin_local_canvas_bridge_canvas_node",
      "plugin_local_canvas_bridge_canvas_project_preferences",
      "plugin_local_canvas_bridge_canvas_work_create",
      "plugin_local_canvas_bridge_canvas_asset",
      "plugin_local_canvas_bridge_canvas_node_types",
    ]);
  });

  it("keeps capability prose search bounded to 4 results", () => {
    const found = searchDeferredTools("validate plugin", candidates);
    expect(found.length).toBeLessThanOrEqual(4);
    expect(found).toContain("PluginCheck");
    expect(found).toContain("PluginPack");
  });
});
