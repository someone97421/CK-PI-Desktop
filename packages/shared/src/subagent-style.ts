/** 当前桌面支持的子代理显示方式。 */
export function isSubagentStyle(value: unknown): value is "transcript" {
  return value === "transcript";
}

/** @deprecated 桌面固定显示对话拓扑，保留旧调用签名。 */
export function resolveSubagentStyle(_settings?: { readonly subagentStyle?: unknown } | null): "transcript" {
  return "transcript";
}
