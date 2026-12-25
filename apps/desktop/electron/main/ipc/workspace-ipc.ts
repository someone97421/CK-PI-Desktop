import { clipboard } from "electron";
import { registerSidebarPreferencesIpc } from "./sidebar-preferences-ipc";
import { hasAudioHeader } from "./voice-file";
import { clipboardTemporaryRoots, readDesktopClipboardSelection } from "../composer-clipboard-selection";
import { pasteComposerClipboardFiles, referenceComposerFiles } from "../composer-file-references";
import { NATIVE_DROP_SELECTION } from "../../shared/composer-file-transfer";
import { BrowserWindow, dialog, shell, type OpenDialogOptions } from "electron";
import { basename, dirname } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  ErrorCodes,
  IPC,
  isBrowserAction,
  type ComposerPasteFile,
  type FsChatRefProjectRoot,
  type FsChatRefResolveResult,
  type ProjectGroupRecord,
  type ProjectRecord,
  type ProjectWorkspace,
  type RemoteWorkspace,
  type WorkspaceFilesRequest,
} from "@pi-desktop/shared";
import {
  loadComposerTemplates,
  type ComposerTemplate,
} from "@pi-desktop/agent-runtime";
import { remoteWorkspaceForFiles, sessionForFiles } from "../remote/workspace-file-scope";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { cloneGitRepository } from "../git-clone";
import { resolveSessionWorkspace } from "../runtime/session-workspace";

import {
  importComposerFiles,
  createComposerChunkWriter,
  saveComposerPasteFiles,
} from "../composer-paste";
import {
  consumeComposerPickerSelection,
  rememberComposerPickerSelection,
} from "../composer-picker";
import { collectWorkspaceDiff } from "@pi-desktop/host-runtime";
import { parseAllowedExternalUrl } from "../safe-open-external";
import {
  isAttachmentBlobRef,
  listDir,
  readOpenableFile,
  readOpenableImage,
  readUserOpenableFile,
  resolveRealOpenablePath,
  resolveUserOpenablePath,
} from "@pi-desktop/host-runtime";
import { openReviewedFile } from "../reviewed-file-open";
import { openableMp4Path } from "../open-attachment-video";
import { isChatRefOutsideRoots, resolveChatFileRef, resolveExternalChatRef } from "../chat-ref-resolve";
import { rebaseWorktreeRef } from "../worktree-ref";
import { getWorkspaceFileIndex, searchWorkspaceFiles } from "../fs-index";
import {
  currentProjectKey,
  projectFolderPaths,
  refreshProjectGroups,
  rememberProjectGroups,
  workspaceRootsFor,
} from "../workspace-roots";
import { BROWSER_PLUGIN_ID, type BrowserHost } from "../browser-host";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { ClipboardHistory } from "../clipboard-history";
import { getModuleDirectory } from "../module-path";
import type { PluginRuntime } from "../plugin-runtime";
import type { IpcRegistrar } from "./types";

const projectIdentity = (value: string) =>
  value.startsWith("local-project:") || value.startsWith("remote-project:") ? value : resolve(value);
type FileWorkspaceScope = { sessionId?: string; temporaryWorkspacePath?: string | null };

export function createComposerTemplateLoader(
  logger: Pick<Logger, "app">,
): (root: string | null) => Promise<ComposerTemplate[]> {
  let cache: { key: string; at: number; templates: ComposerTemplate[] } | null = null;
  return async (root) => {
    const key = root ?? "";
    const now = Date.now();
    if (cache && cache.key === key && now - cache.at < 5000) {
      return cache.templates;
    }
    const { templates, diagnostics } = await loadComposerTemplates(root);
    for (const diagnostic of diagnostics) {
      logger.app("diagnostics", "warn", "composer template diagnostic", { data: diagnostic });
    }
    cache = { key, at: now, templates };
    return templates;
  };
}

export type WorkspaceIpcDependencies = {
  registrar: IpcRegistrar;
  getMainWindow: () => Electron.BrowserWindow | null;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  isDevelopmentBuild: boolean;
  plugins: PluginRuntime;
  browserHost: BrowserHost;
  clipboardHistory: ClipboardHistory;
  recordPastedClipboardFiles: (files: ComposerPasteFile[]) => void;
  currentWorkspacePath: () => string | null;
  setCurrentWorkspacePath: (path: string | null, projectKey?: string) => void;
  /** Release what other surfaces keep for a removed project (plugin view pages). */
  onProjectRemoved?: (projectPath: string) => void;
  withGitBranch: (workspace: ProjectWorkspace | null) => Promise<unknown>;
  stripWinLongPrefix: (path: string) => string;
};

export function registerWorkspaceIpc({
  registrar,
  getMainWindow,
  getHost,
  getSidecar,
  dataDir,
  isDevelopmentBuild,
  plugins,
  browserHost,
  clipboardHistory,
  recordPastedClipboardFiles,
  currentWorkspacePath,
  setCurrentWorkspacePath,
  withGitBranch,
  stripWinLongPrefix,
  onProjectRemoved,
}: WorkspaceIpcDependencies): void {
  let host: HostProcess | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      getSidecar();
      return fn(...args);
    });
  };
  const handleWithEvent = (
    channel: string,
    fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => Promise<any>,
  ) => {
    registrar.handleWithEvent(channel, async (event, ...args) => {
      host = getHost();
      getSidecar();
      return fn(event, ...args);
    });
  };
  const invalidateCacheWarming = async () => {
    await getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined);
  };
  const assertMainWindowSender = registrar.assertMainWindowSender;
  registerSidebarPreferencesIpc({ registrar, dataDir });
  let composerPickerActive = false;
  let projectPickerActive = false;

  const composerStorageOwner = async (input: { sessionId?: unknown; draftId?: unknown }): Promise<string> => {
    if (typeof input.draftId === "string" && input.draftId) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.draftId)) {
        throw Object.assign(new Error("invalid draft id"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
      }
      return input.draftId.toLowerCase();
    }
    if (!host) throw new Error("host unavailable");
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) {
      throw Object.assign(new Error("session required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const result = await host.call<{ session?: unknown }>("session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 });
    if (!result.session) {
      throw Object.assign(new Error("session not found"), { errorCode: ErrorCodes.NOT_FOUND });
    }
    return sessionId;
  };

  // Native composer dialogs are process-wide; reject duplicate requests while
  // one is open instead of queueing another dialog behind it.
  const openComposerPicker = async (
    event: Electron.IpcMainInvokeEvent,
    options: OpenDialogOptions,
  ): Promise<{ token: string | null; canceled: boolean }> => {
    if (composerPickerActive) return { token: null, canceled: true };
    composerPickerActive = true;
    try {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const result = owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) {
        return { token: null, canceled: true };
      }
      return {
        token: rememberComposerPickerSelection(result.filePaths, event.sender.id),
        canceled: false,
      };
    } finally {
      composerPickerActive = false;
    }
  };

  const openProjectPicker = async (options: OpenDialogOptions) => {
    if (projectPickerActive) return null;
    projectPickerActive = true;
    try {
      const owner = getMainWindow();
      return owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
    } finally {
      projectPickerActive = false;
    }
  };

  const managedProject = async (input: unknown, folderOnly = false) => {
    if (!host) throw new Error("host unavailable");
    const requestedPath = typeof input === "string" ? input.trim() : "";
    if (!requestedPath) {
      throw Object.assign(new Error("project path required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const key = projectIdentity(requestedPath);
    const { projects } = await host.call<{ projects: ProjectRecord[] }>("projects.list");
    const project = projects.find((item) => projectIdentity(item.projectKey ?? item.path) === key)
      ?? (folderOnly ? projects.find((item) => projectIdentity(item.path) === key) : undefined);
    if (!project || !isAbsolute(project.path)) {
      throw Object.assign(new Error("project not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const projectPath = project.path;
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw Object.assign(new Error("project folder not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return { key, path: projectPath };
  };

  handle(IPC.invoke.projectGet, async () => {
    if (!host) throw new Error("host unavailable");
    let res = (await host.call("workspace.get")) as {
      workspace: ProjectWorkspace | null;
    };
    // Dev convenience only: never auto-open the app bundle directory as the
    // workspace in a packaged build.
    const seed =
      process.env.PI_DESKTOP_SEED_WORKSPACE ||
      process.env.PI_DESKTOP_WORKSPACE ||
      (isDevelopmentBuild
        ? join(getModuleDirectory(import.meta.url), "../../..")
        : "");
    if (!res.workspace && seed) {
      try {
        res = (await host.call("workspace.set", { path: seed })) as {
          workspace: ProjectWorkspace | null;
        };
      } catch {
        // ignore seed failures
      }
    }
    setCurrentWorkspacePath(res.workspace?.path ?? null, res.workspace?.projectKey);
    return { workspace: await withGitBranch(res.workspace) };
  });
  handle(IPC.invoke.projectGroupCreateRemote, async (input: { name?: unknown; hostKey?: unknown; path?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const hostKey = typeof input.hostKey === "string" ? input.hostKey.trim() : "";
    const path = typeof input.path === "string" ? input.path.trim() : "";
    if (!name || Array.from(name).length > 80 || !hostKey || hostKey.length > 200 || hostKey.includes(":")
      || !path.startsWith("/") || path.length > 4096 || /[\u0000-\u001f]/.test(hostKey + path)) {
      throw Object.assign(new Error("invalid remote project"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const boot = getActiveRemoteHostsBoot();
    if (!boot) throw new Error("remote hosts unavailable");
    const directory = await boot.browseProjects(hostKey, path);
    const created = await host.call("project.group.createRemote", { name, remote: { hostKey, path: directory.path } });
    void refreshProjectGroups(host);
    return created;
  });
  handle(IPC.invoke.projectList, async () => {
    if (!host) throw new Error("host unavailable");
    return host.call("projects.list");
  });
  handle(IPC.invoke.projectGroupList, async () => {
    if (!host) throw new Error("host unavailable");
    const result = (await host.call("project.groups.list")) as {
      groups?: ProjectGroupRecord[];
    };
    // Main answers the plugin-facing workspace payload from this snapshot, so
    // the one authoritative list call is what keeps it warm.
    rememberProjectGroups(result?.groups ?? null);
    return result;
  });
  handle(
    IPC.invoke.projectGroupCreate,
    async (input: { name?: unknown; folders?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const folders = Array.isArray(input.folders)
        ? input.folders.filter((path): path is string => typeof path === "string")
        : [];
      if (!name || folders.length === 0) {
        throw Object.assign(new Error("project group name and folders required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const safeFolders = [
        ...new Set(
          folders
            .map((path) => path.trim())
            .filter((path) => path.length > 0)
            .map((path) => resolve(path)),
        ),
      ];
      if (safeFolders.some((path) => !existsSync(path) || !statSync(path).isDirectory())) {
        throw Object.assign(new Error("project group folders must be directories"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const created = await host.call("project.group.create", {
        name,
        folders: safeFolders,
      });
      await invalidateCacheWarming();
      void refreshProjectGroups(host);
      return created;
    },
  );
  handle(
    IPC.invoke.projectGroupUpdate,
    async (input: {
      groupId?: unknown;
      name?: unknown;
      folders?: unknown;
      primary?: unknown;
      instructions?: unknown;
    } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const folders = Array.isArray(input.folders)
        ? input.folders.filter((path): path is string => typeof path === "string")
        : [];
      const primary = typeof input.primary === "string" ? input.primary.trim() : "";
      if (input.instructions !== undefined && typeof input.instructions !== "string") {
        throw Object.assign(new Error("project instructions must be text"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const instructionUpdate = input.instructions === undefined ? {} : { instructions: input.instructions };
      if (!groupId || !name || folders.length === 0) {
        throw Object.assign(new Error("project group id, name and folders required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (folders.every((path) => path.startsWith("remote-project:"))) {
        const result = await host.call("project.group.update", {
          groupId,
          name,
          folders,
          ...(primary ? { primary } : {}),
          ...instructionUpdate,
        });
        await invalidateCacheWarming();
        void refreshProjectGroups(host);
        return result;
      }
      const safeFolders = [
        ...new Set(
          folders
            .map((path) => path.trim())
            .filter((path) => path.length > 0)
            .map((path) => resolve(path)),
        ),
      ];
      // No blanket existence pre-check here: the host validates the submitted
      // roots (folders new to the group must exist on disk) while roots the
      // group already owns may have been renamed or unmounted externally and
      // must stay editable so the group can be healed (#1869).
      // The promoted primary must be one of the folders this call keeps.
      const safePrimary = primary ? resolve(primary) : "";
      if (safePrimary && !safeFolders.includes(safePrimary)) {
        throw Object.assign(new Error("project group primary must be one of its folders"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const updated = await host.call<{ group: ProjectGroupRecord; workspace?: ProjectWorkspace }>("project.group.update", {
        groupId,
        name,
        folders: safeFolders,
        ...(safePrimary ? { primary: safePrimary } : {}),
        ...instructionUpdate,
      });
      if (updated.workspace) setCurrentWorkspacePath(updated.workspace.path, updated.workspace.projectKey);
      await invalidateCacheWarming();
      void refreshProjectGroups(host);
      return updated;
    },
  );
  handle(
    IPC.invoke.projectGroupRename,
    async (input: { groupId?: unknown; name?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!groupId || !name) {
        throw Object.assign(new Error("project group id and name required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const renamed = await host.call("project.group.rename", { groupId, name });
      await invalidateCacheWarming();
      void refreshProjectGroups(host);
      return renamed;
    },
  );
  handle(IPC.invoke.projectGroupMemoryGet, async (input: { groupId?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
    if (!groupId) throw new Error("project group id required");
    return host.call("project.group.memory.get", { groupId });
  });
  handle(
    IPC.invoke.projectGroupMemorySave,
    async (input: { groupId?: unknown; entries?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      if (!groupId || !Array.isArray(input.entries)) {
        throw new Error("project group id and entries required");
      }
      const result = await host.call("project.group.memory.set", { groupId, entries: input.entries });
      await invalidateCacheWarming();
      return result;
    },
  );
  handle(
    IPC.invoke.projectGroupInstructionsGet,
    async (input: { groupId?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      if (!groupId) throw new Error("project group id required");
      return host.call("project.group.instructions.get", { groupId });
    },
  );
  handle(
    IPC.invoke.projectGroupInstructionsSave,
    async (input: { groupId?: unknown; content?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const content = typeof input.content === "string" ? input.content : "";
      if (!groupId) throw new Error("project group id required");
      const result = await host.call("project.group.instructions.set", { groupId, content });
      await invalidateCacheWarming();
      return result;
    },
  );
  handle(IPC.invoke.projectOpenFolder, async (path: string) => {
    const { path: projectPath } = await managedProject(path, true);
    const openError = await shell.openPath(stripWinLongPrefix(projectPath));
    if (openError) throw new Error(openError);
    return { ok: true, path: projectPath };
  });
  handle(IPC.invoke.projectOpen, async () => {
    if (!host) throw new Error("host unavailable");
    const result = await openProjectPicker({
      properties: ["openDirectory", "createDirectory"],
    });
    if (!result || result.canceled || !result.filePaths[0]) {
      return { workspace: null, canceled: true };
    }
    const res = (await host.call("workspace.set", {
      path: result.filePaths[0],
    })) as { workspace: ProjectWorkspace | null };
    setCurrentWorkspacePath(res.workspace?.path ?? result.filePaths[0], res.workspace?.projectKey);
    return { workspace: await withGitBranch(res.workspace), canceled: false };
  });
  handle(IPC.invoke.projectPickFolders, async (input: { single?: boolean; defaultPath?: string } = {}) => {
    const result = await openProjectPicker({
      defaultPath: input.defaultPath,
      properties: input.single
        ? ["openDirectory", "createDirectory"]
        : ["openDirectory", "multiSelections", "createDirectory"],
    });
    if (!result || result.canceled || !result.filePaths.length) return { folders: [], canceled: true };
    const folders = await Promise.all(
      result.filePaths.map(async (path) => {
        try {
          return await realpath(path);
        } catch {
          // A path that vanished or cannot be resolved keeps its picked
          // spelling, so one stale entry cannot drop every other folder.
          return path;
        }
      }),
    );
    return { folders: [...new Set(folders)], canceled: false };
  });
  handle(IPC.invoke.projectClone, async (input: { url?: string } = {}) => {
    const parentDefault = currentWorkspacePath()
      ? dirname(currentWorkspacePath()!)
      : homedir();
    const picked = await openProjectPicker({
      defaultPath: parentDefault,
      properties: ["openDirectory", "createDirectory"],
    });
    if (!picked || picked.canceled || !picked.filePaths[0]) {
      return { workspace: null, canceled: true };
    }
    const dest = await cloneGitRepository({
      url: input.url ?? "",
      parentPath: picked.filePaths[0],
    });
    const workspace = await withGitBranch({
      path: dest,
      name: dest.split(/[\\/]/).filter(Boolean).at(-1) || dest,
    });
    return { workspace, canceled: false };
  });

  handle(
    IPC.invoke.projectCloneCheckout,
    async (input: { url?: unknown; parentPath?: unknown } = {}) => {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      const parentPath =
        typeof input.parentPath === "string" ? input.parentPath.trim() : "";
      if (!url || !parentPath) {
        throw Object.assign(
          new Error("repository URL and parent folder required"),
          { errorCode: ErrorCodes.INVALID_ARGUMENT },
        );
      }
      // Clone only. The renderer still creates the logical project group, so
      // the active host workspace stays untouched until activation.
      const dest = await cloneGitRepository({ url, parentPath });
      return {
        path: dest,
        name: dest.split(/[\\/]/).filter(Boolean).at(-1) || dest,
      };
    },
  );
  handle(IPC.invoke.projectSet, async (path: string) => {
    if (!host) throw new Error("host unavailable");
    const res = (await host.call("workspace.set", { path })) as {
      workspace: ProjectWorkspace | null;
    };
    setCurrentWorkspacePath(res.workspace?.path ?? null, res.workspace?.projectKey);
    return { workspace: await withGitBranch(res.workspace) };
  });
  handle(IPC.invoke.projectClear, async () => {
    setCurrentWorkspacePath(null);
    if (!host) throw new Error("host unavailable");
    return host.call("workspace.clear");
  });
  handle(IPC.invoke.projectRemove, async (input: { path?: unknown; deleteGroup?: unknown } = {}) => {
    const requestedPath = typeof input.path === "string" ? input.path.trim() : "";
    if (!requestedPath) throw Object.assign(new Error("project path required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    if (!host) throw new Error("host unavailable");
    // Deletion only touches host records, so a moved/deleted folder stays deletable.
    const projectPath = projectIdentity(requestedPath);
    const result = (await host.call("projects.remove", {
      path: projectPath,
      ...(input.deleteGroup === true ? { deleteGroup: true } : {}),
    })) as { removed?: boolean; sessionsRemoved?: number; removedPaths?: unknown };
    const removed = Boolean(result?.removed);
    const removedPaths = Array.isArray(result?.removedPaths)
      ? result.removedPaths.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [projectPath];
    const affected = [...new Set([projectPath, ...removedPaths].map(projectIdentity))];
    if (removed) {
      for (const path of affected) onProjectRemoved?.(path);
      void refreshProjectGroups(host);
    }
    const workspaceKey = currentProjectKey() ?? currentWorkspacePath();
    if (removed && workspaceKey && affected.includes(projectIdentity(workspaceKey))) {
      setCurrentWorkspacePath(null);
      await host.call("workspace.clear");
    }
    return { removed, sessionsRemoved: Number(result?.sessionsRemoved ?? 0), removedPaths };
  });

  handle(
    IPC.invoke.projectMemoryGet,
    async (input: { projectPath?: unknown } = {}) => {
      const { key: projectPath } = await managedProject(input.projectPath);
      if (!host) throw new Error("host unavailable");
      return host.call("project.memory.get", { path: projectPath });
    },
  );

  handle(
    IPC.invoke.projectMemorySave,
    async (input: {
      projectPath?: unknown;
      content?: unknown;
      entries?: unknown;
    } = {}) => {
      const { key: projectPath } = await managedProject(input.projectPath);
      if (!host) throw new Error("host unavailable");
      const result = await host.call("project.memory.set", {
        path: projectPath,
        ...(Array.isArray(input.entries)
          ? { entries: input.entries }
          : { content: typeof input.content === "string" ? input.content : "" }),
      });
      await invalidateCacheWarming();
      return result;
    },
  );

  handleWithEvent(NATIVE_DROP_SELECTION, async (event, paths: string[]) => {
    assertMainWindowSender(event);
    return { token: rememberComposerPickerSelection(paths, event.sender.id) };
  });

  handleWithEvent(IPC.invoke.composerPickFiles, async (event) =>
    openComposerPicker(event, {
      properties: ["openFile", "multiSelections"],
    }),
  );

  handleWithEvent(IPC.invoke.composerPickPhotos, async (event) =>
    openComposerPicker(event, {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff"] },
      ],
    }),
  );

  handleWithEvent(
    IPC.invoke.composerImportFiles,
    async (
      event,
      input: { sessionId?: unknown; draftId?: unknown; token?: unknown; reference?: unknown } = {},
    ) => {
      assertMainWindowSender(event);
      const sessionId = await composerStorageOwner(input);
      let projectPath: string | undefined;
      const reference = input.reference === true || input.reference === "fallback" || input.reference === "path";
      if (reference && !input.draftId) {
        if (!host) throw new Error("host unavailable");
        const { session } = await host.call<{
          session?: { projectPath?: string; remoteWorkspace?: unknown; source?: string };
        }>("session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 });
        if (!session) throw Object.assign(new Error("session not found"), { errorCode: ErrorCodes.NOT_FOUND });
        if (session.remoteWorkspace || session.projectPath?.startsWith("remote-project:") || (session.source && session.source !== "desktop") || sessionId.startsWith("remote:")) {
          throw new Error("local file references require a local desktop session");
        }
        projectPath = session.projectPath?.trim() || undefined;
      }
      const { paths, dispose } = consumeComposerPickerSelection(input.token, event.sender.id);
      try {
        if (input.reference === "path" && !dispose) {
          return { files: await referenceComposerFiles(dataDir, sessionId, projectPath, paths) };
        }
        if (input.reference === true && !dispose) {
          const slots = await pasteComposerClipboardFiles(dataDir, sessionId, projectPath, paths, clipboardTemporaryRoots);
          const skippedFileIndices = slots.flatMap((file, index) => file ? [] : [index]);
          return {
            files: slots.filter(file => file !== null),
            ...(skippedFileIndices.length ? { skippedFileIndices } : {}),
          };
        }
        const overflow = input.reference === "fallback" && !dispose
          ? async (path: string) => (await referenceComposerFiles(dataDir, sessionId, projectPath, [path]))[0]
          : undefined;
        return { files: await importComposerFiles(dataDir, sessionId, paths, undefined, dispose && reference ? "stage" : overflow) };
      } finally {
        dispose?.();
      }
    },
  );

  handleWithEvent(
    IPC.invoke.clipboardRecordPaste,
    async (event, input: { text?: unknown } = {}) => {
      assertMainWindowSender(event);
      if (typeof input.text !== "string") {
        throw Object.assign(new Error("text must be a string"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      clipboardHistory.recordText(input.text);
      return { ok: true };
    },
  );

  handleWithEvent(IPC.invoke.composerReadClipboardDirectories, async (event, input?: { promisesOnly?: boolean }) => {
    assertMainWindowSender(event);
    return readDesktopClipboardSelection(clipboard, event.sender.id, input?.promisesOnly === true);
  });

  const writeChunk = createComposerChunkWriter(dataDir);
  handleWithEvent(
    IPC.invoke.composerPasteFiles,
    async (event, input: { sessionId?: unknown; draftId?: unknown; files?: unknown; chunk?: Parameters<typeof writeChunk>[1] } = {}) => {
      assertMainWindowSender(event);
      const sessionId = await composerStorageOwner(input);
      if (input.chunk) return writeChunk(sessionId, input.chunk);
      if (!Array.isArray(input.files)) {
        throw Object.assign(new Error("files must be an array"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const files = input.files as ComposerPasteFile[];
      const saved = await saveComposerPasteFiles(dataDir, sessionId, files);
      recordPastedClipboardFiles(files);
      return { files: saved };
    },
  );

  const remoteFileWorkspace = (sessionId?: string) => remoteWorkspaceForFiles(getHost, sessionId, getSidecar);
  const remoteScope = (scope: FileWorkspaceScope) =>
    !scope.sessionId && "temporaryWorkspacePath" in scope ? Promise.resolve(null) : remoteFileWorkspace(scope.sessionId);
  const readRemoteFiles = (remote: RemoteWorkspace, operation: Exclude<WorkspaceFilesRequest["operation"], `skills.${string}`>, ref?: string, mimeType?: string) => {
    const boot = getActiveRemoteHostsBoot();
    if (!boot) throw new Error("remote hosts unavailable");
    return boot.workspaceFiles(remote.hostKey, { path: remote.path, operation, ...(ref ? { ref } : {}), ...(mimeType ? { mimeType } : {}) });
  };
  const localFileStores = [join(dataDir, "scratch"), join(dataDir, "attachments")];
  const isLocalStoredFile = async (ref: string) => isAttachmentBlobRef(ref) || !!(await resolveRealOpenablePath(ref, null, localFileStores));

  handle(IPC.invoke.workspaceDiff, async (input: { sessionId?: string } = {}) => {
    const remote = await remoteFileWorkspace(input.sessionId);
    if (remote) return readRemoteFiles(remote, "diff");
    if (!host) throw new Error("host unavailable");
    const res = (await host.call("workspace.get")) as {
      workspace: { path: string } | null;
    };
    const cwd = res.workspace?.path;
    if (!cwd) {
      return { repo: false, clean: true, files: [] };
    }
    return collectWorkspaceDiff(cwd);
  });
  for (const [channel, method] of [
    [IPC.invoke.workspaceReviewTurns, "review.turns"],
    [IPC.invoke.workspaceReviewChanges, "review.changes"],
    [IPC.invoke.workspaceReviewContext, "review.context"],
    [IPC.invoke.sessionContextFiles, "review.sessionFiles"],
  ] as const) {
    handle(channel, async (input: unknown) => {
      if (!host) throw new Error("host unavailable");
      return host.call(method, input);
    });
  }
  handle(
    IPC.invoke.workspaceReviewRollback,
    async (input: { sessionId: string; snapshotId: string }) => {
      if (!host) throw new Error("host unavailable");
      return host.call("review.rollback", input);
    },
  );

  handle(IPC.invoke.workspaceReviewRollbackFile, async (input: unknown) => {
    if (!host) throw new Error("host unavailable");
    return host.call("review.rollbackFile", input);
  });
  handleWithEvent(IPC.invoke.workspaceReviewOpenFile, async (event, input: unknown) => {
    assertMainWindowSender(event);
    const owner = getHost();
    if (!owner) throw new Error("host unavailable");
    return openReviewedFile(input, {
      target: (sessionId, snapshotId) => owner.call<{ path: string }>("review.fileTarget", { sessionId, snapshotId }),
      isCurrent: () => getHost() === owner,
      stripPrefix: stripWinLongPrefix,
      openPath: path => shell.openPath(path),
      reveal: path => shell.showItemInFolder(path),
    });
  });

  handle(
    IPC.invoke.statsGetTokenUsageHistory,
    async (input?: { startDate?: number; endDate?: number; bucket?: string }) => {
      if (!host) throw new Error("host unavailable");
      return host.call("stats.getTokenUsageHistory", input ?? {});
    },
  );

  handle(
    IPC.invoke.browserNavigate,
    async (input: { url?: string; sessionId?: string } = {}) => {
      if (!plugins.getLoaded(BROWSER_PLUGIN_ID)) {
        throw Object.assign(new Error("Browser plugin is disabled"), {
          errorCode: "UNAVAILABLE",
        });
      }
      return browserHost.navigate(
        { url: String(input.url ?? "") },
        input.sessionId,
      );
    },
  );

  handle(IPC.invoke.browserAction, async (input: { action?: string } = {}) => {
    if (!plugins.getLoaded(BROWSER_PLUGIN_ID)) {
      throw Object.assign(new Error("Browser plugin is disabled"), {
        errorCode: "UNAVAILABLE",
      });
    }
    const action = input.action;
    if (isBrowserAction(action)) {
      browserHost.action(action);
    }
    return { ok: true };
  });

  handle(
    IPC.invoke.browserSetBounds,
    async () => {
      // Plugin chrome owns the clamped hole. Unclamped renderer bounds must
      // not place the guest over chat/composer.
      return { ok: true };
    },
  );

  handle(IPC.invoke.browserSetVisible, async (input: { visible?: boolean } = {}) => {
    if (!plugins.getLoaded(BROWSER_PLUGIN_ID) || input.visible !== true) {
      browserHost.setGuestVisible(BROWSER_PLUGIN_ID, false);
      return { ok: true };
    }
    browserHost.setGuestVisible(BROWSER_PLUGIN_ID, true);
    return { ok: true };
  });

  handle(IPC.invoke.browserOpenExternal, async (input: { url?: string } = {}) => {
    const raw = String(input.url ?? "").trim();
    if (raw) {
      const allowed = parseAllowedExternalUrl(raw);
      if (allowed) await shell.openExternal(allowed);
      return { ok: true };
    }
    browserHost.openExternal();
    return { ok: true };
  });

  handle(IPC.invoke.browserGetState, async () => {
    return browserHost.getState();
  });

  handle(IPC.invoke.browserGetPages, async (input: { sessionId?: string } = {}) => {
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId) return [];
    return browserHost.getPages(sessionId);
  });

  const fileWorkspace = async (scope: FileWorkspaceScope): Promise<{
    path: string | null; projectKey?: string; project: boolean; isolated?: boolean; parent?: string;
  }> => {
    if (scope.sessionId) {
      if (scope.sessionId.startsWith("native-pi:")) {
        const session = await sessionForFiles(getHost, scope.sessionId, getSidecar);
        return { path: session.projectPath?.trim() || null, project: true };
      }
      if (!host) throw new Error("host unavailable");
      return resolveSessionWorkspace(host, scope.sessionId);
    }
    if ("temporaryWorkspacePath" in scope) {
      return { path: scope.temporaryWorkspacePath?.trim() || null, project: false };
    }
    const owner = getHost();
    const result = await owner?.call<{ workspace: ProjectWorkspace | null }>("workspace.get").catch(() => null);
    const workspace = owner === getHost() ? result?.workspace : null;
    return { path: workspace?.path ?? null, projectKey: workspace?.projectKey, project: true };
  };

  handle(IPC.invoke.fsList, async (input: FileWorkspaceScope & { path?: string } = {}) => {
    const remote = await remoteScope(input);
    if (remote) return readRemoteFiles(remote, "list", input.path);
    const { path: root } = await fileWorkspace(input);
    if (!root) throw new Error("workspace required");
    return { entries: await listDir(root, String(input.path ?? "")) };
  });

  /**
   * Roots the host file tab may read besides the workspace: the session stores,
   * plus every *other* folder of the project group. ADR 0249 §5 makes a
   * registered group root a valid containment base, so a chat reference that
   * resolves in a sibling folder still opens instead of failing containment —
   * which is what a user without the file view would otherwise see.
   *
   * Both the spelling of the root and its `realpath` are returned: a producer
   * that canonicalizes what it records (image generation realpaths its output
   * directory) would otherwise write a path that no listed root contains when
   * `dataDir` or a project folder sits behind a link (`/var` on macOS, a linked
   * or synced folder). The two entries name the same directory, and every
   * candidate is still re-checked through `realpath` before a read is allowed.
   */
  const fsExtraRoots = async (workspaceRoot: string | null, requested: string, project: boolean, projectKey?: string): Promise<string[]> => {
    const roots = [
      join(dataDir, "scratch"),
      join(dataDir, "attachments"),
      ...(project ? projectFolderPaths(workspaceRoot, projectKey).filter((path) => path !== workspaceRoot) : []),
    ];
    // Explicit desktop file references may name files outside the project.
    if (isAbsolute(requested)) {
      roots.push(dirname(requested));
      try {
        roots.push(dirname(await realpath(requested)));
      } catch {
        // The read/open operation reports a missing or unreadable target.
      }
    }
    const canonical = await Promise.all(
      roots.map(async (root) => {
        try {
          return await realpath(root);
        } catch {
          return null;
        }
      }),
    );
    return [
      ...new Set([
        ...roots,
        ...canonical.filter((root): root is string => typeof root === "string"),
      ]),
    ];
  };

  /**
   * The session's own scratch directory (ADR 0124), or null when the session
   * is not known. host-core owns that layout, so it is asked rather than
   * re-derived here.
   */
  const sessionScratchRoot = async (
    sessionId: string | undefined,
  ): Promise<string | null> => {
    const id = String(sessionId ?? "").trim();
    if (!id || id.startsWith("native-pi:") || !host) return null;
    try {
      const result = await host.call<{ path: string }>("session.getScratchPath", {
        sessionId: id,
      });
      const path = String(result?.path ?? "").trim();
      return path || null;
    } catch {
      return null;
    }
  };

  /**
   * The open project as a whole, for completion and containment: its group's
   * folders primary-first, or just the workspace when no group resolves. A
   * single-folder project is a one-element list, so callers never special-case.
   */
  const projectRootsFor = (
    workspaceRoot: string | null,
    projectKey?: string,
  ): FsChatRefProjectRoot[] => {
    const { roots } = workspaceRootsFor(projectKey ?? workspaceRoot);
    if (roots && roots.length > 0) return roots;
    if (!workspaceRoot) return [];
    const name =
      workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? workspaceRoot;
    return [{ path: workspaceRoot, name, primary: true }];
  };

  handle(
    IPC.invoke.fsRead,
    async (input: FileWorkspaceScope & { path?: string; mimeType?: string } = {}) => {
      const requested = String(input.path ?? "").trim();
      if (await isLocalStoredFile(requested)) return readOpenableFile(requested, null, localFileStores, input.mimeType);
      const remote = await remoteScope(input);
      if (remote) return readRemoteFiles(remote, "read", requested, input.mimeType);
      const { path: workspaceRoot, project, projectKey } = await fileWorkspace(input);
      if (!workspaceRoot && !isAbsolute(requested) && !isAttachmentBlobRef(requested)) {
        throw new Error("workspace required");
      }
      return readUserOpenableFile(
        requested,
        workspaceRoot,
        await fsExtraRoots(workspaceRoot, requested, project, projectKey),
        input.mimeType,
      );
    },
  );

  handleWithEvent(IPC.invoke.fsReadVoice, async (event, { ref }: { ref: string }) => {
    assertMainWindowSender(event);
    // 持久化后的附件可能只有哈希，按真实路径授权，不信任渲染端传入的文件名或 MIME。
    const target = await resolveRealOpenablePath(ref, null, localFileStores);
    if (!target || !(await stat(target)).isFile()) throw new Error("音频附件不存在");
    const bytes = await readFile(target);
    if (!hasAudioHeader(bytes)) throw new Error("无法识别音频附件");
    return Uint8Array.from(bytes).buffer;
  });

  handle(
    IPC.invoke.fsReadImageDataUrl,
    async (input: FileWorkspaceScope & { ref?: string; mimeType?: string } = {}) => {
      const ref = String(input.ref ?? "").trim();
      if (await isLocalStoredFile(ref)) return readOpenableImage(ref, null, localFileStores, input.mimeType);
      const remote = await remoteScope(input);
      if (remote) return readRemoteFiles(remote, "image", ref, input.mimeType);
      const { path: workspaceRoot, project, projectKey } = await fileWorkspace(input);
      const requested = String(input.ref ?? "").trim();
      return readOpenableImage(
        requested,
        workspaceRoot,
        await fsExtraRoots(workspaceRoot, requested, project, projectKey),
        input.mimeType,
      );
    },
  );

  handleWithEvent(IPC.invoke.fsReveal, async (event, input: FileWorkspaceScope & { path?: string; directory?: boolean } = {}) => {
    if (input.directory === true) assertMainWindowSender(event);
    const remote = await remoteScope(input);
    if (input.directory === true) {
      if (remote || !input.sessionId || typeof input.path !== "string" || !isAbsolute(input.path)) {
        throw new Error("A local session and an absolute directory path are required");
      }
      const directory = await realpath(input.path);
      if (!(await stat(directory)).isDirectory()) throw new Error("Path is not a directory");
      shell.showItemInFolder(stripWinLongPrefix(directory));
      return { ok: true };
    }
    if (remote && !(await isLocalStoredFile(String(input.path ?? "")))) throw Object.assign(new Error("remote paths cannot be revealed on this computer"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    const requested = String(input.path ?? "").trim();
    const { path: workspaceRoot, project, projectKey } = await fileWorkspace(input);
    if (!workspaceRoot && !isAbsolute(requested) && !isAttachmentBlobRef(requested)) {
      throw new Error("workspace required");
    }
    const target = await resolveUserOpenablePath(
      requested,
      workspaceRoot,
      await fsExtraRoots(workspaceRoot, requested, project, projectKey),
    );
    if (!target) {
      throw Object.assign(new Error("path outside allowed roots"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    shell.showItemInFolder(stripWinLongPrefix(target));
    return { ok: true };
  });

  handle(IPC.invoke.fsOpen, async (input: FileWorkspaceScope & { path?: string; mimeType?: string } = {}) => {
    const remote = await remoteScope(input);
    if (remote && !(await isLocalStoredFile(String(input.path ?? "")))) throw Object.assign(new Error("remote paths cannot be opened on this computer"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    const { path: workspaceRoot, project, projectKey } = await fileWorkspace(input);
    const requested = String(input.path ?? "").trim();
    const target = await resolveUserOpenablePath(
      requested,
      workspaceRoot,
      await fsExtraRoots(workspaceRoot, requested, project, projectKey),
    );
    if (!target) {
      throw Object.assign(new Error("path is not openable"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!(await stat(target)).isFile()) {
      throw Object.assign(new Error("not a file"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const openPath = await openableMp4Path(dataDir, target, input.mimeType);
    const openError = await shell.openPath(stripWinLongPrefix(openPath));
    if (openError) throw new Error(openError);
    return { ok: true };
  });

  handle(IPC.invoke.fsIndex, async (input: FileWorkspaceScope = {}) => {
    const remote = await remoteScope(input);
    if (remote) return readRemoteFiles(remote, "index");
    const { path: root } = await fileWorkspace(input);
    if (!root) return { entries: [], truncated: false };
    return getWorkspaceFileIndex(root);
  });

  handle(IPC.invoke.fsSearch, async (input: FileWorkspaceScope & { query?: string } = {}) => {
    // Remote file services do not expose query search yet.
    if (await remoteScope(input)) return { entries: [], truncated: true };
    const { path: root } = await fileWorkspace(input);
    if (!root) return { entries: [], truncated: false };
    return searchWorkspaceFiles(root, String(input.query ?? ""));
  });

  /**
   * Resolve a file reference from chat to a real file (D320 follow-up).
   * The renderer knows the workspace but not where a session keeps its scratch
   * files, and completion needs a filesystem walk, so every root is resolved
   * here. Root order is the product contract inside `resolveChatFileRef`: the
   * whole project first — its group's folders, primary first — session scratch
   * second, attachments last.
   */
  handle(
    IPC.invoke.fsResolveRef,
    async (
      input: FileWorkspaceScope & { ref?: string; allowDirectory?: boolean } = {},
    ): Promise<FsChatRefResolveResult> => {
      const rawRef = String(input.ref ?? "").trim();
      if (!rawRef) return { match: null };
      const remote = await remoteScope(input);
      if (remote && !(await isLocalStoredFile(rawRef))) return await readRemoteFiles(remote, "resolve", rawRef) as FsChatRefResolveResult;
      const workspace = await fileWorkspace(input);
      const workspaceRoot = workspace.path;
      const temporaryWorkspace = !workspace.project;
      const ref = await rebaseWorktreeRef(
        rawRef,
        workspace.isolated && workspaceRoot && workspace.parent
          ? { worktree: workspaceRoot, parent: workspace.parent }
          : null,
      );
      const roots = {
        project: temporaryWorkspace && workspaceRoot
          ? [{ path: workspaceRoot, name: basename(workspaceRoot) || workspaceRoot, primary: true }]
          : projectRootsFor(workspaceRoot, workspace.projectKey),
        scratch: await sessionScratchRoot(input.sessionId),
        // The read guards accept the whole scratch store, so an absolute image
        // path from an earlier conversation completes instead of reporting a
        // restriction; shorthands still search the session's own store alone.
        containment: [{ kind: "scratch" as const, path: join(dataDir, "scratch") }],
        attachments: join(dataDir, "attachments"),
      };
      if (await isChatRefOutsideRoots(ref, roots)) {
        // An exact absolute path outside the managed roots opens when it names
        // an existing regular file (ADR 0339). Directories outside the roots
        // stay unreachable: the remote transport has no allowDirectory flag
        // either, so local and remote keep the same file-only contract there.
        return resolveExternalChatRef(ref);
      }
      return {
        match: await resolveChatFileRef(ref, roots, {
          allowDirectory: input.allowDirectory === true,
        }),
      };
    },
  );

}
