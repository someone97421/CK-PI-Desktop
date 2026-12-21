import type { PluginWorkspaceInfo } from "@pi-desktop/shared";

type SessionWorkspace = string | { path: string; projectKey?: string; project: boolean; isolated?: boolean } | null;

export type PluginWorkspaceServices = {
  getWorkspacePath: () => string | null;
  getWorkspacePathForSession?: (sessionId: string) => SessionWorkspace | Promise<SessionWorkspace>;
  getWorkspaceInfo?: (workspacePath?: string | null, projectKey?: string) => PluginWorkspaceInfo | null;
};

/** 文件根与项目元数据共用宿主解析的会话目录。 */
export async function pluginWorkspacePath(services: PluginWorkspaceServices, sessionId?: string): Promise<string | null> {
  const scoped = sessionId ? await services.getWorkspacePathForSession?.(sessionId) : null;
  return typeof scoped === "string" ? scoped : scoped?.path ?? services.getWorkspacePath();
}

const singleRoot = (path: string | null): PluginWorkspaceInfo | null => path
  ? { path, name: path.split(/[\\/]/).filter(Boolean).at(-1) || path }
  : null;

export async function pluginWorkspaceForCall(services: PluginWorkspaceServices, sessionId?: string): Promise<PluginWorkspaceInfo | null> {
  const scoped = sessionId ? await services.getWorkspacePathForSession?.(sessionId) : null;
  if (scoped != null) {
    const path = typeof scoped === "string" ? scoped : scoped.path;
    if (typeof scoped !== "string" && (!scoped.project || scoped.isolated)) return singleRoot(path);
    const info = services.getWorkspaceInfo?.(path, typeof scoped === "string" ? undefined : scoped.projectKey);
    return info?.path === path ? info : singleRoot(path);
  }
  const info = services.getWorkspaceInfo?.();
  return info !== undefined ? info : singleRoot(services.getWorkspacePath());
}
