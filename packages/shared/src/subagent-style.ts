import type { SubagentStyle } from "./types/settings.js";

export function isSubagentStyle(value: unknown): value is SubagentStyle {
  return value === "transcript" || value === "rows" || value === "bar";
}

/** Older or unknown settings retain the topology; nothing is written back. */
export function resolveSubagentStyle(settings?: { readonly subagentStyle?: unknown } | null): SubagentStyle {
  const style = settings?.subagentStyle;
  return isSubagentStyle(style) ? style : "transcript";
}
