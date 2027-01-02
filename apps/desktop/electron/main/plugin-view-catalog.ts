import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePluginLocalizedString } from "@pi-desktop/plugin-sdk";
import type { PluginViewMeta } from "@pi-desktop/shared";
import type { PluginRuntime } from "./plugin-runtime";
import { pluginViewScope } from "./plugin-view-scope";

export function pluginViewKey(pluginId: string, viewId: string): string {
  return `${pluginId}/${viewId}`;
}

// 桌面、网页只展示当前项目已授权、实际有入口的视图；开发目录中的文件可能在加载后被删除。
export function collectPluginViews(
  plugins: PluginRuntime,
  active: (pluginId: string, projectPath: string | null) => boolean,
  projectPath: string | null,
  locale: string,
  builtin: readonly PluginViewMeta[] = [],
): PluginViewMeta[] {
  const views = [...builtin];
  for (const loaded of plugins.listLoaded()) {
    const pluginId = loaded.manifest.id;
    if (loaded.disposing || !loaded.permissions.has("ui.view") || !active(pluginId, projectPath)) continue;
    loaded.manifest.contributes?.views?.forEach((view, index) => {
      if (!view?.id || !view.entry || !existsSync(join(loaded.path, view.entry))) return;
      views.push({
        pluginId,
        viewId: view.id,
        ref: pluginViewKey(pluginId, view.id),
        title: resolvePluginLocalizedString(view.title, locale, view.id),
        pluginName: loaded.manifest.name,
        icon: view.icon,
        ...(view.acceptsTranscriptSelection === true ? { acceptsTranscriptSelection: true } : {}),
        placement: view.placement === "sidebar" ? "sidebar" : "workPanel",
        ...(view.placement !== "sidebar" && view.layout ? { layout: view.layout } : {}),
        ...(view.placement !== "sidebar" && view.sidebarEntry === true ? { sidebarEntry: true } : {}),
        ...(view.placement === "sidebar" && typeof view.dockTarget === "string" ? { dockTarget: view.dockTarget } : {}),
        scope: pluginViewScope(view),
        order: Number.isFinite(view.order) ? Number(view.order) : index,
      });
    });
  }
  return views.sort((a, b) => a.order - b.order || a.pluginName.localeCompare(b.pluginName) || a.viewId.localeCompare(b.viewId));
}
