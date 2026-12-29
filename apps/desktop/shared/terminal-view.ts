export const TERMINAL_VIEW = { pluginId: "cc.fee.pi-terminal", viewId: "terminal" } as const;

/** 插件执行成功不代表终端操作成功；配置操作、空列表和关闭会话都不应新建标签。 */
export function hasTerminalSession(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true || "closed" in result) return false;
  if ("sessions" in result) return Array.isArray(result.sessions) && result.sessions.length > 0;
  return "sessionId" in result && typeof result.sessionId === "string" && result.sessionId.length > 0;
}
