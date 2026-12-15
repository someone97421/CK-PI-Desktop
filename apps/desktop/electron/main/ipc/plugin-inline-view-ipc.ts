import { IPC, type PluginInlineViewMeta, type PluginInlineViewRequest } from "@pi-desktop/shared";
import { isPluginInlineNode } from "@pi-desktop/plugin-sdk";
import type { PluginRuntime } from "../plugin-runtime";
import type { IpcRegistrar } from "./types";

/** 内嵌内容走插件进程，宿主只公开已声明的位置和固定的渲染/操作通道。 */
export function registerPluginInlineViewIpc({
  registrar,
  plugins,
  pluginActiveInProject,
  currentWorkspacePath,
  getUpdaterLocale,
}: {
  registrar: IpcRegistrar;
  plugins: PluginRuntime;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentWorkspacePath: () => string | null;
  getUpdaterLocale: () => string;
}) {
  const pendingActions = new Set<string>();
  const available = (pluginId: string, slot: PluginInlineViewMeta["slot"]) => {
    const loaded = plugins.getLoaded(pluginId);
    const permission = slot === "chat.turn" ? "agent.tool.register"
      : slot === "subagent.supervision" ? "desktop.control" : undefined;
    return permission && loaded?.permissions.has("ui.view") && loaded.permissions.has(permission)
      && pluginActiveInProject(pluginId, currentWorkspacePath()) ? loaded : undefined;
  };

  registrar.handle(IPC.invoke.pluginInlineViews, async () => {
    const views: PluginInlineViewMeta[] = [];
    for (const loaded of plugins.listLoaded()) {
      const pluginId = loaded.manifest.id;
      for (const view of loaded.manifest.contributes?.inlineViews ?? []) {
        const { slot } = view;
        if (!available(pluginId, slot)) continue;
        if (slot === "subagent.supervision") views.push({ pluginId, viewId: view.id, slot });
        if (slot === "chat.turn") {
          // 只按注册表中的完整名称匹配，不能从可能有歧义的工具前缀推断归属。
          const toolNames = plugins.getTools().filter((tool) => tool.pluginId === pluginId).map((tool) => tool.fullName);
          views.push({ pluginId, viewId: view.id, slot, toolNames });
        }
      }
    }
    return views;
  });

  registrar.handle(IPC.invoke.pluginInlineView, async (request: PluginInlineViewRequest) => {
    const loaded = available(request.pluginId, request.slot);
    const contribution = loaded?.manifest.contributes?.inlineViews?.find(
      (view) => view.id === request.viewId && view.slot === request.slot,
    );
    if (!loaded || !contribution) {
      if (request.action) throw new Error("Plugin inline view is unavailable");
      return null;
    }
    const { slot, context, action, pluginId, viewId } = request;
    if (!context || typeof context.sessionId !== "string" || !context.sessionId
      || (action !== undefined && (typeof action !== "string" || !action))) {
      throw new Error("Invalid inline view request");
    }
    let actionKey: string | undefined;
    let payloadContext;
    if (slot === "chat.turn") {
      const { sessionId, turnId } = context;
      if (sessionId.startsWith("remote:") || typeof turnId !== "string" || !turnId) {
        throw new Error("Invalid inline view request");
      }
      payloadContext = { sessionId, turnId, locale: getUpdaterLocale() };
      // 多窗口或卡片重新挂载时，也只允许同一张卡片执行一个操作。
      if (action) actionKey = JSON.stringify([pluginId, viewId, sessionId, turnId]);
    } else {
      if (typeof context.delegationId !== "string" || !context.delegationId
        || typeof context.running !== "boolean" || typeof context.live !== "boolean" || typeof context.compact !== "boolean") {
        throw new Error("Invalid inline view request");
      }
      payloadContext = { ...context, locale: getUpdaterLocale() };
    }
    if (actionKey && pendingActions.has(actionKey)) throw new Error("Inline action already in progress");
    if (actionKey) pendingActions.add(actionKey);
    try {
      const result = await plugins.invokePanelBridge(pluginId, action ? "inline.action" : "inline.render", {
        viewId, context: payloadContext, ...(action ? { action } : {}),
      });
      // 插件停用、重载或项目切换后，旧调用的结果不能重新显示。
      if (available(pluginId, slot) !== loaded) return null;
      if (!isPluginInlineNode(result)) throw new Error("Invalid plugin inline content");
      return result;
    } finally {
      if (actionKey) pendingActions.delete(actionKey);
    }
  });
}
