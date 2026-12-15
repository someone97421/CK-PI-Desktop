/** A command and its receipt belong to the retained tab, never to a global view. */
export type PluginViewOpenIntent = {
  id: string;
  automatic?: boolean;
  handled?: boolean;
};

export function newPluginViewOpenIntent(): PluginViewOpenIntent {
  return { id: crypto.randomUUID() };
}

// 工具目录、扩展诊断和服务状态的刷新不改变正在展示的页面。
const metadataChanges = new Set([
  "agentExtensions", "mcp", "skill", "subagent", "scaffold", "service", "themes",
]);

export function shouldReopenPluginView(
  pluginId: string,
  change: { pluginId?: string; reason?: string },
): boolean {
  if (change.pluginId && change.pluginId !== pluginId) return false;
  return !change.reason || !metadataChanges.has(change.reason);
}
