import { createContext } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import { safeDecodeUri } from "./chat-links.ts";
import { toolResultDetails } from "./workspace-review.ts";

export const TurnFilePathsContext = createContext<readonly string[]>([]);

/** 只收录宿主实际返回的路径，不用模型传入的工具参数猜测目标。 */
export function turnFilePaths(tools: readonly UiMessage[]): string[] {
  const paths = new Set<string>();
  for (const tool of tools) {
    if (tool.toolStatus !== "success" || !["Read", "Write", "Edit"].includes(tool.toolName ?? "")) continue;
    const result = toolResultDetails(tool);
    if (typeof result?.path !== "string") continue;
    const path = result.path.replaceAll("\\", "/");
    if (typeof result.movedFrom === "string") paths.delete(result.movedFrom.replaceAll("\\", "/"));
    if (result.deleted === true) paths.delete(path);
    else paths.add(path);
  }
  return [...paths];
}

/** 在本轮内按完整路径段匹配；交给宿主精确打开，不能退回全项目模糊搜索。 */
export function turnFileHref(href: string, paths: readonly string[], root: string | null): string | null {
  const suffix = safeDecodeUri(href).slice("~turn/".length).replaceAll("\\", "/");
  const position = /:\d+(?::\d+)?$/.exec(suffix)?.[0] ?? "";
  const tail = suffix.slice(0, suffix.length - position.length);
  if (tail.split("/").some((part) => !part || part === "." || part === "..")) return null;
  const matches = paths.filter((path) => path === tail || path.endsWith(`/${tail}`));
  if (matches.length !== 1) return null;
  const path = matches[0];
  if (/^(?:\/|[a-z]:\/)/i.test(path)) return encodeURIComponent(path + position);
  if (!root || path.split("/").includes("..")) return null;
  return encodeURIComponent(`${root.replace(/[\\/]+$/, "")}/${path}${position}`);
}
