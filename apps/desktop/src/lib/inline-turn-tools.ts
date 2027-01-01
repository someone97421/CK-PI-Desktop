import type { UiMessage } from "@pi-desktop/shared";

/** 只取顶层插件工具的归属和完成次数，不读取参数或结果。 */
export function inlineTurnTools(tools: readonly UiMessage[]) {
  const turns = new Map<string, Map<string, number>>();
  for (const tool of tools) {
    const { role, parentToolCallId, toolName } = tool;
    // 工具快照可能只保留了执行时的 taskId，不能使用界面的分组 ID。
    const turnId = tool.turnId ?? tool.taskId;
    if (role !== "tool" || parentToolCallId || !turnId || !toolName?.startsWith("plugin_")) continue;
    let completedByTool = turns.get(turnId);
    if (!completedByTool) {
      completedByTool = new Map();
      turns.set(turnId, completedByTool);
    }
    const finished = tool.toolStatus ? tool.toolStatus !== "running" : tool.status === "complete";
    completedByTool.set(toolName, (completedByTool.get(toolName) ?? 0) + Number(finished));
  }
  return Array.from(turns, ([turnId, completedByTool]) => ({ turnId, completedByTool }));
}
