import type { UiMessage } from "@pi-desktop/shared";

/** 展示分组的 ID 不一定是持久轮次；只取本轮顶层插件工具的归属，不读取参数或结果。 */
export function inlineTurnTools(tools: readonly UiMessage[]) {
  const turns = new Map<string, Set<string>>();
  for (const { role, parentToolCallId, toolName, turnId } of tools) {
    if (role !== "tool" || parentToolCallId || !turnId || !toolName?.startsWith("plugin_")) continue;
    let names = turns.get(turnId);
    if (!names) {
      names = new Set<string>();
      turns.set(turnId, names);
    }
    names.add(toolName);
  }
  return Array.from(turns, ([turnId, toolNames]) => ({ turnId, toolNames }));
}
