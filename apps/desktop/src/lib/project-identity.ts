// 身份只用于项目归属与操作，文件系统仍使用原始目录。
export function projectKeyOf(project: { path: string; projectKey?: string }) {
  return project.projectKey ?? project.path;
}

export function sessionProjectKey(session: { projectPath?: string | null; projectKey?: string }) {
  return session.projectKey ?? session.projectPath;
}
