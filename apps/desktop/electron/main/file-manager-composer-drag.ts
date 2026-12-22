import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { normalizeProjectPath, type SessionSummary } from "@pi-desktop/shared";
import { discardComposerFileReference, referenceComposerFiles } from "./composer-file-references.ts";
import {
  checkFileManagerComposerRegistry,
  fileLinePathInProject,
  fileManagerComposerTarget,
  type FileManagerComposerContext,
} from "./file-line-reference.ts";

const DRAG_TTL_MS = 60_000;
const MAX_PENDING_DRAGS = 8;
type Target = NonNullable<ReturnType<typeof fileManagerComposerTarget>>;
type DropSession = Pick<SessionSummary, "projectPath" | "projectKey" | "temporaryWorkspacePath" | "remoteWorkspace" | "worktree">;

function isUnavailablePath(error: NodeJS.ErrnoException) {
  return ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code ?? "");
}

async function resolveDragFile(path: string): Promise<string | null> {
  try {
    return (await lstat(path)).isFile() ? await realpath(path) : null;
  } catch (error) {
    if (isUnavailablePath(error as NodeJS.ErrnoException)) return null;
    throw error;
  }
}

/** 会话目录独立于项目根，引用只属于当前会话，不能跟随链接跳到其他会话。 */
export async function isSessionDirectoryFile(dataDir: string, sessionId: string, path: string, canonicalPath?: string) {
  if (!/^[\w-]+$/.test(sessionId) || !isAbsolute(path)) return false;
  const root = join(dataDir, "scratch", sessionId);
  const child = relative(root, path);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return false;
  const canonical = canonicalPath ?? await resolveDragFile(path);
  return canonical === join(await realpath(dataDir), "scratch", sessionId, child);
}

export function createFileManagerComposerDrag(
  context: FileManagerComposerContext,
  dataDir: string,
  now = Date.now,
) {
  const pending = new Map<string, {
    senderId: number;
    workspace: string;
    path: string;
    target: Target;
    selectionRevision: number;
    expiresAt: number;
  }>();

  return {
    begin(senderId: number, payload: unknown): string | null {
      const input = payload as { path?: unknown; workspace?: unknown } | null;
      const path = input?.path;
      const workspace = input?.workspace;
      if (
        typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || /[\0\r\n]/.test(path) ||
        typeof workspace !== "string" || workspace.length > 4096
      ) return null;
      const target = fileManagerComposerTarget(context, senderId, workspace);
      if (!target || (target.selected.projectPath && !isAbsolute(target.selected.projectPath))) return null;
      if (!/^[A-Za-z0-9_-]+$/.test(target.selected.sessionId)) return null;
      const startedAt = now();
      for (const [token, drag] of pending) {
        if (drag.expiresAt <= startedAt) pending.delete(token);
      }
      if (pending.size >= MAX_PENDING_DRAGS) {
        const oldest = pending.keys().next();
        if (!oldest.done) pending.delete(oldest.value);
      }
      const token = randomUUID();
      pending.set(token, {
        senderId, workspace, path, target,
        selectionRevision: context.pluginSession.getSelectionRevision(),
        expiresAt: startedAt + DRAG_TTL_MS,
      });
      return token;
    },

    async drop(payload: unknown) {
      const input = payload as { token?: unknown; sessionId?: unknown } | null;
      if (typeof input?.token !== "string") return null;
      const drag = pending.get(input.token);
      if (!drag) return null;
      pending.delete(input.token);
      const { target, path } = drag;
      const { sessionId, projectPath } = target.selected;
      if (drag.expiresAt <= now() || input.sessionId !== sessionId) return null;

      const isCurrent = () => {
        if (context.pluginSession.getSelectionRevision() !== drag.selectionRevision) return false;
        const current = fileManagerComposerTarget(context, drag.senderId, drag.workspace);
        return current?.loaded === target.loaded &&
          current.selected.sessionId === sessionId && current.selected.projectPath === projectPath;
      };
      if (!isCurrent()) return null;
      const host = await checkFileManagerComposerRegistry(context, target.loaded);
      if (context.getHost() !== host || !isCurrent()) return null;
      const { session } = await host.call<{ session?: DropSession }>(
        "session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 }, 5_000,
      );
      if (!session || session.remoteWorkspace ||
          normalizeProjectPath(session.projectPath) !== normalizeProjectPath(projectPath)) return null;

      const canonicalPath = await resolveDragFile(path);
      if (!canonicalPath) return null;
      const scratch = await isSessionDirectoryFile(dataDir, sessionId, path, canonicalPath);
      // 隔离检出不能把原项目文件当作其副本；会话目录则不依赖检出。
      const root = projectPath ?? session.temporaryWorkspacePath;
      const allowed = () => scratch || (!session.worktree && !!root &&
        fileLinePathInProject(path, root, canonicalPath, session.projectKey));
      if (context.getHost() !== host || !isCurrent() || !allowed()) return null;
      const [reference] = await referenceComposerFiles(dataDir, sessionId, scratch ? undefined : projectPath ?? undefined, [canonicalPath])
        .catch((error: NodeJS.ErrnoException) => {
          if ((error.path === canonicalPath || error.path === projectPath) && isUnavailablePath(error)) return [];
          throw error;
        });
      if (!reference) return null;
      if (reference.path === canonicalPath && context.getHost() === host &&
          isCurrent() && allowed()) return reference;
      await discardComposerFileReference(dataDir, reference.localReference);
      return null;
    },
  };
}
