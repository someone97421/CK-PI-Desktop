import { saveComposerPasteFiles } from "../composer-paste";
import { dialog, globalShortcut, ipcMain, session, shell, type BrowserWindow } from "electron";
import { basename, extname, join, relative } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { resolveRealOpenablePath } from "@pi-desktop/host-runtime";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { createPluginWorkspaceReader } from "../remote/plugin-workspace-files";
import { publishRemotePluginViewEvent } from "../remote-plugin-view";
import { requestCanvasCapture } from "../remote-canvas";
import {
  IPC,
  ErrorCodes,
  FILE_LINES_ADD_CHANNEL,
  type ActivationScope,
  type AppSettings,
  type BrowserState,
  type McpServerStatus,
  type ModelBinding,
  type ShortcutPlatform,
  type ThinkingLevel,
  type ProjectRecord,
  normalizeProjectPath,
} from "@pi-desktop/shared";
import {
  parseNetDomains,
  isDeniedFsPath,
  isFsPathInScope,
  resolvePluginLocalizedString,
  type PluginNativeNotificationInput,
  type PluginNativeNotificationResult,
  type PluginNotificationPermission,
  type PluginSessionUserMessagePersisted,
} from "@pi-desktop/plugin-sdk";
import {
  listReadyPluginModels,
  createPluginCompletion,
  readPluginSessionContext,
} from "../plugin-agent-complete";
import type { LegacyPromptEnhancementSettings } from "../plugin-prompt-enhancement-migration";
import { createFsConsentService } from "../plugin-fs-consent";
import { currentProjectKey, pluginWorkspaceInfo, projectFolderPaths } from "../workspace-roots";
import { createDesktopConsentService } from "../plugin-desktop-consent";
import { PluginRuntime, resolveInsidePlugin } from "../plugin-runtime";
import { createSpeechService } from "./speech-service";
import { PluginShortcutRegistry } from "../plugin-shortcut-registry";
import { reportPluginCrash, reportPluginRecovered } from "./plugin-host-events";
import { PluginWebSocketRegistry } from "../plugin-websocket";
import { hostGlobalShortcutBindings } from "../bootstrap/launcher";
import { createPluginRunService } from "../plugin-agent-run";
import { UserMcpRuntime } from "../user-mcp";
import {
  MCP_CALL_TIMEOUT_MS,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_TOOL_DISCOVERY_TIMEOUT_MS,
  McpServerClient,
} from "../plugin-mcp";
import { McpOAuthManager } from "../mcp-oauth";
import { PluginPanelHost } from "../plugin-panel-host";
import { pairedPanel, viewLayoutRequest, visibleWorkPanelSender } from "../plugin-view-layout";
import { PluginViewHost } from "../plugin-view-host";
import { SESSION_SCOPED_EVENTS, sessionEventScopeFilter } from "../plugin-session-scope";
import { BROWSER_PARTITION, BrowserPane } from "../browser-view";
import { createChromeCookieSyncer } from "../browser-cookie-sync";
import { BrowserBackingHost } from "../browser-backing-host";
import { BrowserHost, BROWSER_PLUGIN_ID } from "../browser-host";
import type { VendorOAuth } from "../oauth";
import type { ClipboardHistory } from "../clipboard-history";
import type { TurnEndedPayload } from "../runtime/session-coordination";
import { resolveSessionWorkspace } from "../runtime/session-workspace";
import { resolveBuiltinPluginsDir, type HostProcess } from "../host-process";
import type { createSessionLaunchRuntime } from "../runtime/session-launch";
import { createBrowserPanelPicker, createBrowserPluginService } from "./browser-plugin-service";
import { createPluginSessionContext } from "./plugin-session-context";
import { chatWindowState } from "../bootstrap/chat-windows";
import { artifactAnnouncements } from "./plugin-session-artifacts";
import { createPluginSessionDirectory } from "./plugin-session-directory";
import { createPluginProjectLister } from "./plugin-projects";
import { createComposerReferenceRelay as createPanelReferenceRelay } from "./composer-reference";
import { routeSubmittedReferences } from "./submitted-references";
import { createComposerSuggestionRelay } from "./composer-suggestion";
import { createComposerReferenceRelay } from "./composer-references";
import { createPluginModelContext } from "../runtime/plugin-model-context";
import type { Logger } from "../logger";
import { type ContextResult, sessionContextCache } from "../runtime/frozen-plugin-context";
import type { PluginAppearance } from "../../shared/plugin-panel-chrome";

import { addFileLinesFromView, canUseFileLineView, FILE_LINES_VIEW_KEY, fileLinePathInProject, type FileManagerComposerContext } from "../file-line-reference";
import { createFileManagerComposerDrag, isSessionDirectoryFile } from "../file-manager-composer-drag";
import { PLUGIN_PANEL_COMPOSER_FILE_DRAG_CHANNEL } from "../../shared/plugin-panel-chrome";

export type PluginServicesDependencies = {
  dataDir: string;
  logger: Logger;
  getMainWindow: () => BrowserWindow | null;
  getHost: () => HostProcess | null;
  invalidateCacheWarming: (sessionId?: string) => Promise<void>;
  sendToRenderer: (channel: string, payload: unknown) => void;
  runPluginSessionMutation: (
    sessionId: string,
    method: string,
    host: HostProcess,
    run: () => Promise<unknown>,
  ) => Promise<unknown>;
  safeOpenExternal: (rawUrl: unknown) => Promise<void>;
  stripWinLongPrefix: (path: string) => string;
  clipboardHistory: ClipboardHistory;
  getPluginNotificationPermission: () => PluginNotificationPermission;
  requestPluginNotificationPermission: () => Promise<PluginNotificationPermission>;
  showPluginNativeNotification: (
    input: PluginNativeNotificationInput,
  ) => Promise<PluginNativeNotificationResult>;
  getUpdaterLocale: () => string;
  getPluginPanelTheme: () => "light" | "dark";
  getAppearance: () => PluginAppearance;
  getWorkspacePath: () => string | null;
  resolveAgentModel: ReturnType<typeof createSessionLaunchRuntime>["resolveAgentModel"];
  resolveSessionModel: import("../runtime/session-model-resolution").SessionModelResolver;
  vendorOAuth: VendorOAuth;
  /** The live turn of one session, read from the host's own turn map. */
  getActiveTurn: (sessionId: string) => string | null;
  hasPendingBackgroundWork: (sessionId: string) => Promise<boolean>;
  isTurnDispatchable: (sessionId: string, turnId: string) => boolean;
  /**
   * Whether a plugin's contributions apply to the project the window shows.
   * Scope records live in Main, so this is the one lookup that decides.
   */
  isPluginActiveInProject: (pluginId: string) => boolean;
  /**
   * Scope check against an explicit project path, so the session-event
   * fan-out can hold the same line `session.getActive` does for sessions
   * that are not the window's own selection (#1754).
   */
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
};

/**
 * Session events whose payload describes the user's current selection. A
 * detached `ui.panel` window is application-scoped — it does not belong to a
 * session — so it never receives them; plugin processes and docked views do.
 */
export function createPluginServices({
  dataDir,
  logger,
  getMainWindow,
  getHost,
  runPluginSessionMutation,
  invalidateCacheWarming,
  sendToRenderer,
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale,
  getPluginPanelTheme,
  getAppearance,
  getWorkspacePath,
  resolveAgentModel,
  resolveSessionModel,
  vendorOAuth,
  getActiveTurn,
  hasPendingBackgroundWork,
  isTurnDispatchable,
  isPluginActiveInProject,
  pluginActiveInProject,
}: PluginServicesDependencies) {
  // A plugin request can lose its race with host shutdown or restart.
  const isHostUnavailable = (error: unknown): boolean =>
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE;
  const fileManagerComposerContext: FileManagerComposerContext & { pluginViews: PluginViewHost } = {
    get plugins() { return plugins; },
    get pluginViews() { return pluginViews; },
    get pluginSession() { return pluginSession; },
    pluginActiveInProject,
    getHost,
    getWorkspacePath,
  };
  const fileManagerComposerDrag = createFileManagerComposerDrag(fileManagerComposerContext, dataDir);
  let expertHooks: { handleStateCall?: (pluginId: string, api: string, args: unknown[]) => Promise<unknown>; onPluginUnload?: (pluginId: string) => void } = {};
  ipcMain.on(PLUGIN_PANEL_COMPOSER_FILE_DRAG_CHANNEL, (event, payload: unknown) => {
    event.returnValue = !event.sender.isDestroyed() && event.senderFrame && event.senderFrame === event.sender.mainFrame
      ? fileManagerComposerDrag.begin(event.sender.id, payload)
      : null;
  });
  const openFileInBrowser = async (fullPath: string): Promise<void> => {
    const preview = await browserHost.previewFile();
    if (!preview.ok) {
      throw Object.assign(new Error(preview.content), { code: "UNAVAILABLE" });
    }
    sendToRenderer(IPC.event.browserOpenFile, { path: fullPath });
  };
  const invokePanel: ConstructorParameters<typeof PluginPanelHost>[0] =
    async (pluginId, channel, payload, context) => {
      if (pluginId === "pi.file-manager" && (context?.senderId !== undefined || context?.remoteSession)) {
        const workspacePath = context.remoteSession
          ? context.workspaceScope?.path ?? null
          : pluginViews.workspacePathForSender(context.senderId!);
        const workspace = workspacePath === undefined ? undefined : workspacePath
          ? { path: workspacePath, name: basename(workspacePath) || workspacePath } : null;
        if (channel === "workspace.get" && workspace !== undefined) return workspace;
        if (workspacePath !== undefined &&
          (channel === "fs.openDefault" || channel === "fs.reveal" || channel === "fs.openInBrowser")) {
          const loaded = plugins.getLoaded(pluginId);
          if (!loaded?.permissions.has("fs.read")) throw new Error("PERMISSION_DENIED: fs.read");
          if (!workspacePath) throw new Error("workspace required");
          const target = await resolveRealOpenablePath(String(payload?.path ?? ""), workspacePath, []);
          if (!target || !(await stat(target)).isFile()) throw new Error("file not found in workspace");
          const rel = relative(await realpath(workspacePath), target).replace(/\\/g, "/");
          if (isDeniedFsPath(rel) || !isFsPathInScope(rel, loaded.manifest.fs?.read?.scope ?? [])) {
            throw new Error("PERMISSION_DENIED: file outside declared scope");
          }
          if (channel === "fs.reveal") shell.showItemInFolder(target);
          else if (channel === "fs.openInBrowser") {
            if (![".html", ".htm", ".xhtml"].includes(extname(target).toLowerCase())) {
              throw new Error("only HTML files can be opened in the Browser");
            }
            if (context.remoteSession) return { ok: true, path: target };
            await openFileInBrowser(target);
          } else {
            const error = await shell.openPath(target);
            if (error) throw new Error(error);
          }
          return { ok: true };
        }
        if (channel.startsWith("fm.")) {
          if (context.remoteSession && payload?.external === true) {
            throw new Error("External files require a host-selected file reference");
          }
          payload = { ...payload, __workspaceScope: workspace };
          if (channel === "fm.composerFile") {
            const sender = context.senderId;
            const loaded = plugins.getLoaded(pluginId);
            const root = workspacePath === undefined ? getWorkspacePath() : workspacePath;
            const revision = pluginSession.getSelectionRevision();
            const remote = context.remoteSession;
            const visible = () => remote ? pluginActiveInProject(pluginId, remote.projectPath) : pluginViews.isVisibleViewSender(sender, FILE_LINES_VIEW_KEY);
            if (!root || !visible() || !canUseFileLineView(loaded) || (!remote && !pluginActiveInProject(pluginId, root))) {
              throw new Error("File Manager unavailable");
            }
            const result = await plugins.invokePanelBridge(pluginId, channel, { ...payload, workspacePath: root },
              { ...context, workspaceScope: workspace });
            if (!result || typeof result !== "object" || !("ok" in result) || !result.ok) return result;
            const selected = remote ?? pluginSession.snapshot();
            if (!("path" in result) || typeof result.path !== "string" ||
                (payload.sessionDirectory !== undefined
                  ? !selected || !await isSessionDirectoryFile(dataDir, selected.sessionId, result.path)
                  : !fileLinePathInProject(result.path, root, undefined, root === getWorkspacePath() ? currentProjectKey() : undefined))) {
              throw new Error("File outside the active workspace");
            }
            if (!visible() || (!remote && pluginSession.getSelectionRevision() !== revision) || plugins.getLoaded(pluginId) !== loaded) {
              throw new Error("File Manager selection changed");
            }
            if (remote) return { ok: true, workspace: remote.projectPath ?? root, path: result.path };
            // 新任务没有会话 ID，仍由渲染端按当前草稿目录核对归属。
            sendToRenderer(IPC.event.composerFile, {
              sessionId: selected?.sessionId ?? null, workspace: root, path: result.path,
            });
            return { ok: true };
          }
          return plugins.invokePanelBridge(pluginId, channel, payload, { ...context, workspaceScope: workspace });
        }
      }
      if (context?.senderId !== undefined) {
        const pick = browserElementPicks.invoke(pluginId, channel, payload, context.senderId);
        if (pick) return pick;
      }
      return plugins.invokePanelBridge(pluginId, channel, payload, context);
    };
  const references = createPanelReferenceRelay(fileManagerComposerContext, () => getMainWindow()?.webContents,
    (page, request) => page.send(IPC.event.composerReference, request));
  ipcMain.handle(IPC.invoke.composerReferenceResult, (event, id: unknown, ok: unknown) => ({
    ok: true,
    data: !!event.senderFrame && event.senderFrame === event.sender.mainFrame && !event.senderFrame.detached &&
      references.answer(event.sender, id, ok),
  }));
  const pluginPanels = new PluginPanelHost(
    async (pluginId, channel, payload, context) => {
      if (channel === "view.designContext") {
        const { session } = visibleWorkPanelSender(fileManagerComposerContext, pluginId, context?.senderId);
        if (!session.sessionId || !plugins.getLoaded(pluginId)?.permissions.has("composer.suggest")) throw new Error("PERMISSION_DENIED: composer.suggest");
        const text = typeof payload?.text === "string" ? payload.text.trim() : "";
        if (!text || text.length > 200 || /[\r\n]/.test(text)) throw new Error("INVALID_ARGUMENT: expected a short context reference");
        return composerSuggestion.offer({ pluginId, sessionId: session.sessionId, text, ttlMs: 30000 });
      }
      if (channel === "view.setLayout" || channel === "view.setPlacement") {
        const loaded = plugins.getLoaded(pluginId);
        const pair = pairedPanel(loaded);
        const sender = context?.senderId;
        let mode = payload?.mode;
        if (channel === "view.setPlacement") {
          const placement = payload?.placement;
          if (!context?.userGesture || !loaded || loaded.disposing || !loaded.permissions.has("ui.panel") ||
              !loaded.permissions.has("ui.view")) throw new Error("PERMISSION_DENIED: view placement");
          if (placement !== "docked" && placement !== "detached") throw new Error("INVALID_ARGUMENT: placement");
          const target = pluginViews.placementTarget(pluginId, sender, placement);
          if (placement === "detached") visibleWorkPanelSender(fileManagerComposerContext, pluginId, sender);
          if (!pair || target.viewId !== pair.view.id) return pluginViews.moveView(target, placement);
          mode = placement === "detached" ? "detach" : "redock";
        } else if (mode === "detach" || mode === "redock") {
          throw new Error("INVALID_ARGUMENT: use view.setPlacement");
        }
        const panel = pair && pluginViews.panelForSender(pluginId, pair.view.id, sender);
        if (pair && panel) {
          if (payload?.width !== undefined) throw new Error("PERMISSION_DENIED: detached resize");
          const session = pluginSession.snapshot();
          if (mode === "redock" && (!session || !pluginActiveInProject(pluginId, session.projectPath))) {
            throw new Error("PERMISSION_DENIED: no active local session");
          }
          panel(mode);
          if (mode === "redock") sendToRenderer(IPC.event.pluginViewReveal,
            { pluginId, viewId: pair.view.id, sessionId: session!.sessionId });
          return;
        }
        if (mode === "detach" && loaded && pair) {
          pluginViews.openPairedPanel({ pluginId, title: loaded.manifest.name,
            width: pair.ui.width ?? 1024, height: pair.ui.height ?? 760, resizable: pair.ui.resizable,
            locale: getUpdaterLocale(), theme: getPluginPanelTheme(), htmlPath: join(loaded.path, pair.view.entry),
          }, pair.view.id);
          return;
        }
        const event = viewLayoutRequest(fileManagerComposerContext, pluginId, sender, mode, payload?.width);
        pluginViews.markEditor(sender, mode === "edit" || mode === "trial");
        sendToRenderer(IPC.event.pluginViewLayout, event);
        return;
      }
      if (channel === "composer.appendReference") return references.append(pluginId, context?.referenceClick === true, payload);
      if (channel === FILE_LINES_ADD_CHANNEL) return addFileLinesFromView(pluginId, context?.senderId, payload, {
        ...fileManagerComposerContext,
        publish: (selection) => sendToRenderer(IPC.event.composerFileLines, selection),
      });
      return invokePanel(pluginId, channel, payload, context);
    },
    // A panel reaching for an undeclared host is the shape an exfiltration
    // attempt takes, so it is logged like a denied API call rather than dropped
    // silently in the network layer.
    ({ pluginId, url }) => {
      logger.app("plugin", "warn", "plugin.api", {
        pluginId,
        code: "PERMISSION_DENIED",
        data: { api: "panel.egress", ok: false, url, ts: Date.now() },
      });
    },
    (pluginId, channel, error) => {
      logger.app("plugin", "warn", "plugin.panel.bridge", {
        pluginId,
        code: (error as { code?: string })?.code ?? "PANEL_BRIDGE_FAILED",
        data: { channel, error: String(error) },
      });
    },
  );
  const callPluginSessionHost = async (
    method: string,
    pluginId: string,
    input: Record<string, unknown>,
  ): Promise<unknown> => {
    const host = getHost();
    if (!host) {
      throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
    }
    const invoke = () => host.call(method, { ...input, pluginId });
    const mutatesTranscript = [
      "plugin.session.appendMessage",
      "plugin.session.replaceMessages",
      "plugin.session.deleteMessage",
      "plugin.session.truncateFrom",
      "plugin.session.delete",
    ].includes(method);
    if (mutatesTranscript) {
      await host.call("plugin.session.get", { pluginId, sessionId: input.sessionId, scope: input.scope });
    }
    const result = mutatesTranscript
      ? await runPluginSessionMutation(String(input.sessionId ?? ""), method, host, invoke)
      : await invoke();
    const body = (result ?? {}) as Record<string, unknown>;
    // 只在宿主确认会话可读后查询，普通读取不触发调度器和后台命令查询。
    if (method === "plugin.session.get" && input.includeBackgroundWork === true && typeof body.sessionId === "string") {
      return { ...body, hasPendingBackgroundWork: await hasPendingBackgroundWork(body.sessionId) };
    }
    const transcriptChanged =
      (method === "plugin.session.appendMessage" && typeof body.messageId === "string") ||
      (method === "plugin.session.replaceMessages" && typeof body.messageCount === "number") ||
      (method === "plugin.session.deleteMessage" && typeof body.deletedCount === "number") ||
      (method === "plugin.session.truncateFrom" && typeof body.keptCount === "number");
    const deleted = method === "plugin.session.delete" && body.deleted === true;
    const changed = transcriptChanged || deleted ||
      (method === "plugin.session.import" && body.imported === true) ||
      (method === "plugin.session.importBatch" && Number(body.imported ?? 0) > 0) ||
      (method === "plugin.session.rename" && body.updated === true) ||
      (method === "plugin.session.setAutoTitle" && body.updated === true);
    if (changed) {
      const sessionId = typeof input.sessionId === "string" ? input.sessionId : undefined;
      if ((transcriptChanged || deleted) && sessionId) await invalidateCacheWarming(sessionId);
      if (deleted && sessionId) {
        pluginViews.closeContext({ sessionId });
        browserHost.forgetSession(sessionId);
      }
      const payload = { reason: method, pluginId, ...(sessionId ? { sessionId } : {}) };
      sendToRenderer(IPC.event.sessionsChanged, payload);
      plugins.publishDesktopEvent({ kind: "session.changed", payload });
    }
    return result;
  };
  const callPluginProjectHost = async (
    pluginId: string,
    input: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!getHost()) {
      throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
    }
    const result = await getHost()!.call<{
      project?: { id?: number; path?: string; name?: string };
    }>("projects.create", { ...input, pluginId });
    const project = result.project;
    if (!project || typeof project.id !== "number" || !project.path || !project.name) {
      throw Object.assign(new Error("invalid project response"), { code: "INTERNAL" });
    }
    return { projectId: project.id, path: project.path, name: project.name };
  };
  /**
   * System-wide accelerators for plugins. Electron's `globalShortcut` is the
   * same registration API the app's own shortcuts use, so a plugin binding
   * conflicts with the host instead of fighting it, and the registry owns
   * every release path.
   */
  const shortcutPlatform: ShortcutPlatform =
    process.platform === "darwin"
      ? "darwin"
      : process.platform === "win32"
        ? "win32"
        : "linux";
  const pluginShortcuts = new PluginShortcutRegistry({
    platform: shortcutPlatform,
    // The launcher owns the app's own global accelerators; asking it what it
    // currently holds keeps a rebound accelerator available to plugins instead
    // of blocking the shipped default forever.
    hostBindings: hostGlobalShortcutBindings,
    register: (accelerator, handler) => globalShortcut.register(accelerator, handler),
    unregister: (accelerator) => {
      globalShortcut.unregister(accelerator);
    },
    // Late-bound: the runtime is constructed just below, and a trigger can
    // only arrive once the app is running and a plugin holds a shortcut.
    onTrigger: (entry) => {
      void plugins.triggerPluginShortcut(entry);
    },
    onRefused: (info) =>
      logger.app("plugin", "warn", "plugin global shortcut refused", { data: info }),
  });
  /**
   * Real-time sockets for plugins. The transport is `ws`, wrapped by a registry
   * that owns the budget, the bounds, and the release path; events are routed
   * to the owning plugin's process only.
   */
  const pluginSockets = new PluginWebSocketRegistry({
    onEvent: (pluginId, event) => plugins.deliverSocketEvent(pluginId, event),
  });
  const plugins: PluginRuntime = new PluginRuntime({
    pluginShortcuts,
    pluginSockets,
    providerOAuthPrompt: (pluginId, loginId, input) =>
      vendorOAuth.promptPluginOAuth(pluginId, loginId, input),
    providerOAuthNotify: (pluginId, loginId, event) =>
      vendorOAuth.notifyPluginOAuth(pluginId, loginId, event),
    getWorkspacePath: () => {
      // Filled after host boots; temporary stub until services rebinding.
      return null;
    },
    getLegacyPromptEnhancementSettings: async (): Promise<LegacyPromptEnhancementSettings | null> => {
      const host = getHost();
      if (!host?.isAvailable()) return null;
      const settings = await host.call<AppSettings>("settings.get");
      return {
        promptEnhancementProviderId: settings.promptEnhancementProviderId,
        promptEnhancementModelId: settings.promptEnhancementModelId,
        promptEnhancementThinkingLevel: settings.promptEnhancementThinkingLevel,
        promptEnhancementCustomTemplate: settings.promptEnhancementCustomTemplate,
        promptEnhancementUserTemplate: settings.promptEnhancementUserTemplate,
      };
    },
    showToast: (message) => sendToRenderer(IPC.event.toast, { message, source: "plugin" }),
    notify: (input) =>
      sendToRenderer(IPC.event.toast, {
        source: "plugin",
        message: `${input.title}${input.body ? `: ${input.body}` : ""}`,
      }),
    getNotificationPermission: getPluginNotificationPermission,
    requestNotificationPermission: async () => {
      const permission = await requestPluginNotificationPermission();
      if (permission === "granted") {
        sendToRenderer(IPC.event.notificationSound, { kind: "pluginPermission" });
      }
      return permission;
    },
    showNativeNotification: async (input) => {
      const result = await showPluginNativeNotification(input);
      if (result.shown) sendToRenderer(IPC.event.notificationSound, { kind: "pluginNative" });
      return result;
    },
    openExternal: async (url) => {
      await safeOpenExternal(url);
    },
    openPath: async (fullPath) => {
      const error = await shell.openPath(stripWinLongPrefix(fullPath));
      if (error) throw new Error(error);
    },
    revealPath: async (fullPath) => {
      shell.showItemInFolder(stripWinLongPrefix(fullPath));
    },
    readClipboard: async () => {
      const { clipboard } = await import("electron");
      return clipboard.readText();
    },
    writeClipboard: async (value) => {
      const { clipboard } = await import("electron");
      clipboard.writeText(value);
      clipboardHistory.recordText(value);
    },
    readClipboardHistory: async () => clipboardHistory.getHistory(),
    getLocale: () => getUpdaterLocale(),
    getAppearance: () => getAppearance(),
    openPanel: async (request) => {
      await pluginPanels.open({
        ...request,
        locale: getUpdaterLocale(),
        theme: getPluginPanelTheme(),
      });
    },
    closePanel: async (pluginId) => {
      await pluginPanels.close(pluginId);
    },
    // `net.fetch` is deliberately not overridden here: the runtime's own
    // implementation follows redirects by hand and re-checks the manifest
    // egress allowlist before every hop. A plain `fetch` service would let an
    // allowlisted host 30x the request straight out to an undeclared one.
    audit: (entry) => {
      logger.app("plugin", "info", "plugin.api", entry);
    },
    // A file access the manifest did not cover is decided by the user, natively
    // and synchronously: the plugin's call is still waiting on the answer, so
    // there is no window in which the access happens before consent.
    confirmFsAccess: createFsConsentService({
      getWindow: () => getMainWindow(),
      getLocale: () => getUpdaterLocale(),
    }),
    // A dangerous desktop operation (session delete, permission-mode change,
    // tool approval) requested by a plugin is decided by the user in a native
    // dialog that names the catalog operation, never plugin-authored text.
    confirmDesktopControl: createDesktopConsentService({
      getWindow: () => getMainWindow(),
      getLocale: () => getUpdaterLocale(),
    }),
    // The OS trash is what makes a plugin delete recoverable, and it is the
    // reason none of the user's data is copied anywhere by us.
    trashItem: async (fullPath) => {
      await shell.trashItem(fullPath);
    },
    pickDirectory: async () => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory"],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return result.filePaths[0];
    },
    handleExpertStateCall: (pluginId, api, args) => {
      if (!expertHooks.handleStateCall) throw Object.assign(new Error("Expert state API unavailable"), { code: "UNSUPPORTED" });
      return expertHooks.handleStateCall(pluginId, api, args);
    },
    protectedPaths: () => [dataDir],
    listModels: async () => {
      // Same D080 degrade as skills/MCP/subagent catalog reads: a dead
      // transport is expected during shutdown and supervised restarts.
      const host = getHost();
      if (!host?.isAvailable()) return [];
      try {
        const [listed, settings] = await Promise.all([
          host.call<{ providers: Array<{
            id: string;
            name: string;
            enabled?: boolean;
            hasSecret?: boolean;
            hasOauth?: boolean;
            authKind?: string;
            supportsReasoning?: boolean;
            supportedThinkingLevels?: ThinkingLevel[];
            defaultModelId?: string;
            models?: ModelBinding[];
          }> }>("providers.list", { includeDisabled: false }),
          host.call<AppSettings>("settings.get"),
        ]);
        return listReadyPluginModels(listed.providers ?? [], settings);
      } catch (error) {
        if (!isHostUnavailable(error)) throw error;
        return [];
      }
    },
    getSessionContext: async (sessionId, stripToolName) => {
      const host = getHost();
      if (!host) throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
      return readPluginSessionContext(host, sessionId, stripToolName);
    },
    session: {
      list: (pluginId, input) => callPluginSessionHost("plugin.session.list", pluginId, input),
      get: (pluginId, input) => callPluginSessionHost("plugin.session.get", pluginId, input),
      listMessages: (pluginId, input) =>
        callPluginSessionHost("plugin.session.listMessages", pluginId, input),
      getAutoTitleContext: (pluginId, input) =>
        callPluginSessionHost("plugin.session.autoTitleContext", pluginId, input),
      setAutoTitle: (pluginId, input) =>
        callPluginSessionHost("plugin.session.setAutoTitle", pluginId, input),
      import: (pluginId, input) => callPluginSessionHost("plugin.session.import", pluginId, input),
      importBatch: (pluginId, input) =>
        callPluginSessionHost("plugin.session.importBatch", pluginId, input),
      rename: (pluginId, input) => callPluginSessionHost("plugin.session.rename", pluginId, input),
      delete: (pluginId, input) => callPluginSessionHost("plugin.session.delete", pluginId, input),
      appendMessage: (pluginId, input) =>
        callPluginSessionHost("plugin.session.appendMessage", pluginId, input),
      replaceMessages: (pluginId, input) =>
        callPluginSessionHost("plugin.session.replaceMessages", pluginId, input),
      deleteMessage: (pluginId, input) =>
        callPluginSessionHost("plugin.session.deleteMessage", pluginId, input),
      truncateFrom: (pluginId, input) =>
        callPluginSessionHost("plugin.session.truncateFrom", pluginId, input),
    },
    project: {
      create: (pluginId, input) => callPluginProjectHost(pluginId, input),
    },
    // Read-only usage facts: the same host-owned session transport, no
    // mutation, so no `sessionsChanged` fan-out (callPluginSessionHost only
    // announces the mutating methods).
    usage: {
      listTurns: (pluginId, input) =>
        callPluginSessionHost("plugin.usage.listTurns", pluginId, input),
    },
    complete: createPluginCompletion({ getHost, resolveAgentModel, vendorOAuth }),
    onPluginSettingsChanged: (pluginId) => {
      sendToRenderer(IPC.event.pluginChanged, { reason: "settings", pluginId });
      void invalidateCacheWarming();
    },
    onPluginCrash: (info) => reportPluginCrash(
      { logger, pluginViews, browserHost, sendToRenderer, browserPluginId: BROWSER_PLUGIN_ID }, info,
    ),
    runAgent: createPluginRunService({ getHost, resolveSessionModel, vendorOAuth, dataDir },
      (pluginId, sessionId) => sendToRenderer(IPC.event.sessionsChanged, { reason: "pluginAgent.save", pluginId, sessionId })),
    onPluginRecovered: (info) => reportPluginRecovered({ logger, sendToRenderer }, info),
    // Supervision state is UI-only: the runtime owns restarts, the renderer just
    // reflects what happened.
    onServiceChange: (status) => {
      logger.app("plugin", "info", "plugin.service", {
        pluginId: status.pluginId,
        data: { serviceId: status.serviceId, state: status.state, restarts: status.restarts },
      });
      sendToRenderer(IPC.event.pluginChanged,{
        reason: "service",
        pluginId: status.pluginId,
      });
    },
    // Hot reload happens without anyone asking for it, so it has to report
    // itself: the plugins page reads status from the host, not from the edit.
    onPluginReloaded: async ({ pluginId, name, ok, message }) => {
      logger.app("plugin", ok ? "info" : "error", "development plugin reloaded", {
        pluginId,
        data: { ok, message },
      });
      sendToRenderer(IPC.event.toast, {
        source: "plugin",
        message: ok ? `Reloaded ${name}` : `Reload failed: ${name} — ${message ?? ""}`,
      });
      // Views and panels were loaded from the previous revision of the plugin's files.
      pluginViews.closePlugin(pluginId);
      await pluginPanels.close(pluginId, { force: true });
      if (pluginId === BROWSER_PLUGIN_ID) browserHost.disposeGuest();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "reload", pluginId });
    },
  });
  let userMcp: UserMcpRuntime;
  const mcpOAuth: McpOAuthManager = new McpOAuthManager({
    call: async (method, params) => {
      const h = getHost();
      if (!h) throw new Error("host unavailable");
      return h.call(method, params);
    },
    emit: (event) => sendToRenderer(IPC.event.mcpOauth, event),
    openExternal: (url) => safeOpenExternal(url),
    log: (level, message, data) => logger.app("plugin", level, message, { data }),
    onAuthorized: async (serverId, record): Promise<McpServerStatus> => {
      const existed = userMcp.listRecords().some((item) => item.id === serverId);
      userMcp.invalidate(serverId);
      // A server no workspace lists yet is tested as saved, without being
      // adopted into a list, and its probe connection is dropped afterwards.
      const status: McpServerStatus = await userMcp.test(serverId, null, existed ? undefined : record);
      if (!existed) userMcp.invalidate(serverId);
      sendToRenderer(IPC.event.pluginChanged, { reason: "mcp", pluginId: serverId });
      return status;
    },
  });
  userMcp = new UserMcpRuntime({
    createClient: (config) => new McpServerClient(config),
    oauth: mcpOAuth,
    connectTimeoutMs: MCP_CONNECT_TIMEOUT_MS,
    callTimeoutMs: MCP_CALL_TIMEOUT_MS,
    discoveryTimeoutMs: MCP_TOOL_DISCOVERY_TIMEOUT_MS,
    audit: (entry) => logger.app("plugin", "info", "mcp.api", entry),
    log: (level, message, data) => logger.app("plugin", level, message, { data }),
  });
  /**
   * host-core is the source of truth; this cache exists because scope has to be
   * consulted on every session assembly and every tool dispatch, which are hot
   * paths that must not wait on an RPC round trip. It is refreshed whenever the
   * plugin list is read.
   */
  const pluginScopes = new Map<string, ActivationScope>();
  /** Scope-check dispatch against the invoking session, not the selected window. */
  const sessionProjects = new Map<string, string | null>();
  const modelContext = createPluginModelContext({
    isDispatchable: isTurnDispatchable,
    projectFor: (sessionId) => sessionProjects.get(sessionId),
    inProject: pluginActiveInProject,
    instructionOwner: (id) => plugins.getLoaded(id),
    providers: (inScope) => plugins.modelContextProviders(inScope),
    sessionProviders: (inScope) => plugins.modelContextProviders(inScope, "sessionContext"),
    cache: sessionContextCache(
      async (input) => getHost()?.call<ContextResult>("plugin.sessionContext", input, 150),
      (pluginId) => logger.app("plugin", "warn", "plugin.sessionContext.failed", { pluginId })),
    projectId: async (projectPath, sessionId) => {
      try {
        const host = getHost();
        if (!host) return undefined;
        const result = await host.call<{ projects: ProjectRecord[] }>("projects.list", undefined, 100);
        const path = normalizeProjectPath(projectPath);
        const candidates = result.projects.filter((entry) => normalizeProjectPath(entry.path) === path);
        // 插件启用范围按目录判断，但传给模型上下文的 ID 必须属于工具所在的会话。
        let key: string | undefined;
        if (candidates.some((entry) => entry.projectKey)) {
          const { session } = await host.call<{ session?: { projectKey?: string; projectPath?: string } }>(
            "session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 }, 100,
          );
          if (!session?.projectPath) return undefined;
          key = session.projectKey;
        }
        const project = candidates.find((entry) => entry.projectKey === key);
        return project ? String(project.id) : undefined;
      } catch {
        // Project identity is advisory; the independent scope gate still applies.
        return undefined;
      }
    },
  });
  const emitBrowserState = (state: BrowserState) => {
    sendToRenderer(IPC.event.browserState, state);
  };
  const emitBrowserPresentationState = (state: BrowserState) => {
    pluginPanels.broadcast("browser:state", state);
    pluginViews.broadcast("browser:state", state);
    if (state.sessionId && pluginActiveInProject(BROWSER_PLUGIN_ID, sessionProjects.get(state.sessionId))) {
      publishRemotePluginViewEvent(plugins, BROWSER_PLUGIN_ID, "browser:state", state, state.sessionId);
    }
  };
  const broadcastSessionEvent = (event: string, payload: unknown): void => {
    const sessionId =
      (payload as { sessionId?: string } | null | undefined)?.sessionId ?? undefined;
    const inScope = sessionEventScopeFilter(
      event,
      sessionId,
      sessionProjects,
      pluginActiveInProject,
    );
    const scopeFilter = event === "session:artifactsChanged"
      ? (id: string) => !!inScope?.(id) && plugins.canReadArtifacts(id) && isPluginActiveInProject(id)
      : inScope;
    try {
      plugins.broadcastEvent(event, [payload], scopeFilter);
    } catch (error) {
      logger.app("plugin", "warn", `${event} plugin broadcast failed`, {
        sessionId,
        data: String(error),
      });
    }
    if (!SESSION_SCOPED_EVENTS.has(event)) {
      try {
        pluginPanels.broadcast(event, payload);
      } catch (error) {
        logger.app("plugin", "warn", `${event} panel broadcast failed`, {
          sessionId,
          data: String(error),
        });
      }
    }
    try {
      pluginViews.broadcast(event, payload, scopeFilter);
      if (sessionId) {
        const projectPath = sessionProjects.get(sessionId);
        for (const loaded of plugins.listLoaded()) {
          const pluginId = loaded.manifest.id;
          if (!loaded.disposing && loaded.permissions.has("ui.view") && loaded.manifest.contributes?.views?.length &&
            pluginActiveInProject(pluginId, projectPath)) {
            publishRemotePluginViewEvent(plugins, pluginId, event, payload, sessionId);
          }
        }
      }
    } catch (error) {
      logger.app("plugin", "warn", `${event} view broadcast failed`, {
        sessionId,
        data: String(error),
      });
    }
  };
  const announceObservedSession = (
    event: "session:turnStarted" | "session:userMessagePersisted",
    payload: { sessionId: string; turnId: string; messageId?: string },
  ): void => {
    // A missing mapping is not an invitation to use the window's project.
    if (!sessionProjects.has(payload.sessionId)) return;
    const projectPath = sessionProjects.get(payload.sessionId);
    plugins.broadcastEvent(event, [payload], (pluginId) => pluginActiveInProject(pluginId, projectPath));
  };
  const observePersistedUserMessage = (identity: PluginSessionUserMessagePersisted, content = ""): void => {
    announceObservedSession("session:userMessagePersisted", identity);
    if (sessionProjects.has(identity.sessionId)) {
      routeSubmittedReferences(plugins, identity, content, (id) => pluginActiveInProject(id, sessionProjects.get(identity.sessionId)));
    }
  };
  const announceTurnEnded = (payload: TurnEndedPayload): void => {
    plugins.taskContinuations?.end(payload.sessionId, payload.turnId, payload.reason === "aborted", payload.reason === "completed");
    modelContext.end(payload.sessionId, payload.turnId);
    broadcastSessionEvent("session:turnEnded", payload);
    // 保留局域网远控等订阅者使用的会话事件流。
    try {
      plugins.publishDesktopEvent({ kind: "agent.turnEnded", sessionId: payload.sessionId, payload });
    } catch (error) {
      logger.app("plugin", "warn", "turnEnded desktop stream failed", {
        sessionId: payload.sessionId,
        data: String(error),
      });
    }
    // The snapshot also carries the running turn, so a surface that subscribes
    // to `session:activated` learns the selected session went idle from the
    // same event stream it learns a switch from.
    pluginSession.noteTurnEnded(payload.sessionId, payload.turnId);
  };
  /**
   * The selected session and its running turn, as the plugin surfaces see it.
   *
   * Created after the two window hosts above because its fan-out reaches them,
   * and after nothing else: `announceTurnEnded` above notifies it, and that only
   * ever runs once this factory has returned.
   */
  const pluginSession = createPluginSessionContext({
    getWindowSelection: () => chatWindowState(getMainWindow()),
    getActiveTurn,
    announce: (event, payload) => {
      composerSuggestion.noteActiveSessionChanged();
      broadcastSessionEvent(event, payload);
    },
  });
  const composerSuggestion = createComposerSuggestionRelay({
    sendToRenderer,
    getActiveSession: () => pluginSession.snapshot(),
    regenerate: (owner, request) => plugins.broadcastEvent("composer:suggestionRegenerate", [request],
      (pluginId) => pluginId === owner && pluginActiveInProject(pluginId, pluginSession.snapshot()?.projectPath)),
    log: (message, data) => logger.app("plugin", "warn", message, { data }),
  });
  const composerReferences = createComposerReferenceRelay(sendToRenderer);
  const pluginViews = new PluginViewHost(({ pluginId, url }) => {
    logger.app("plugin", "warn", "plugin.api", {
      pluginId,
      code: "PERMISSION_DENIED",
      data: { api: "view.egress", ok: false, url, ts: Date.now() },
    });
  });
  pluginPanels.addSenderResolver((senderId) => pluginViews.pluginIdForSender(senderId));
  /**
   * The verified entry for a plugin's extra widget windows: the panel the
   * manifest declares, resolved inside the plugin directory under the same
   * `ui.panel` grant the host opens panels with. A page can ask for a widget
   * but never choose the URL that widget loads.
   */
  pluginPanels.setWidgetEntryResolver((pluginId) => {
    const loaded = plugins.getLoaded(pluginId);
    if (!loaded || !loaded.permissions.has("ui.panel")) return null;
    const panel = loaded.manifest.ui?.panel;
    if (!panel) return null;
    const htmlPath = resolveInsidePlugin(loaded.path, panel);
    if (!htmlPath) return null;
    const parsedNet = parseNetDomains(loaded.manifest.net?.domains);
    return {
      pluginId,
      title: resolvePluginLocalizedString(
        loaded.manifest.ui?.title,
        getUpdaterLocale(),
        loaded.manifest.name,
      ),
      locale: getUpdaterLocale(),
      theme: getPluginPanelTheme(),
      width: loaded.manifest.ui?.width ?? 480,
      height: loaded.manifest.ui?.height ?? 360,
      htmlPath,
      shape: "widget",
      alwaysOnTop: loaded.manifest.ui?.alwaysOnTop,
      netDomains: parsedNet.ok ? (parsedNet.domains ?? []) : [],
      netAnyHost: loaded.permissions.has("net.anyHost"),
      allowMicrophone: loaded.permissions.has("ui.microphone"),
      ...(loaded.development ? { development: true } : {}),
    };
  });
  pluginPanels.paired = {
    open(request) {
      const loaded = plugins.getLoaded(request.pluginId);
      const pair = pairedPanel(loaded);
      if (!loaded || !pair) return false;
      pluginViews.openPairedPanel({ ...request, netDomains: loaded.manifest.net?.domains?.map(String),
        netAnyHost: loaded.permissions.has("net.anyHost") }, pair.view.id);
      return true;
    },
    close: id => pluginViews.closePairedPanel(id),
  };
  pluginViews.onPanelDetached = ref => sendToRenderer(IPC.event.pluginViewLayout, { ref, mode: "detach" });
  pluginViews.onEditorVisible = ref => sendToRenderer(IPC.event.pluginViewLayout,
    { ref, mode: "edit", resume: true, sessionId: pluginSession.snapshot()?.sessionId });
  const browserBackingHost = new BrowserBackingHost();
  const chromeCookieSyncer = createChromeCookieSyncer({
    getCookieStore: () => session.fromPartition(BROWSER_PARTITION).cookies,
  });
  const browserHost = new BrowserHost({
    createPane: (onState, onOpenUrl) => new BrowserPane(onState, onOpenUrl, browserBackingHost),
    syncCookies: ({ url, force, scope }) =>
      scope === "all" || !url
        ? chromeCookieSyncer.syncAll()
        : chromeCookieSyncer.syncForUrl(url, { force }),
    onOpenUrl: (url, sessionId) => {
      void (async () => {
        const settings = await getHost()?.call<AppSettings>("settings.get");
        if (!sessionId || settings?.linkOpenTarget === "external" || !/^https?:/i.test(url)) {
          await shell.openExternal(url);
        } else {
          sendToRenderer(IPC.event.browserPreview, { sessionId, url });
        }
      })().catch((error) => logger.app("plugin", "warn", "browser.link.open.failed", { data: String(error) }));
    },
    isPluginLoaded: (pluginId) => Boolean(plugins.getLoaded(pluginId)),
    getFileRoots: async (sessionId) => {
      const visibleWorkspace = getWorkspacePath();
      if (!sessionId) return [...new Set([
        ...(visibleWorkspace ? [visibleWorkspace] : []),
        ...projectFolderPaths(visibleWorkspace, currentProjectKey()),
      ])];
      const host = getHost();
      if (!host) throw new Error("Browser preview host is unavailable.");
      const workspace = await resolveSessionWorkspace(host, sessionId);
      return [...new Set([
        workspace.path,
        ...(workspace.project && !workspace.isolated ? projectFolderPaths(workspace.path, workspace.projectKey) : []),
        join(dataDir, "scratch", sessionId),
      ])];
    },
    getScratchDir: (sessionId) => {
      if (!sessionId) return null;
      return join(dataDir, "scratch", sessionId);
    },
    onState: emitBrowserState,
    onPresentationState: emitBrowserPresentationState,
    onRevealView: (sessionId, tabId, location) =>
      sendToRenderer(IPC.event.browserPreview, { sessionId, tabId, ...(location ?? { revealOnly: true }) }),
  });
  const browserElementPicks = createBrowserPanelPicker(() => browserHost, fileManagerComposerContext, resolveBuiltinPluginsDir(), getMainWindow, dataDir);
  pluginViews.onSurface = (surface) => {
    browserHost.setChromeSurface(surface);
  };
  plugins.setServices({
    readRemoteWorkspaceFiles: createPluginWorkspaceReader({ getHost, getBoot: getActiveRemoteHostsBoot }),
    /**
     * The richer workspace payload, so `pi.workspace.get` and the
     * `workspace:changed` event both expose the open project's folder roots
     * (ADR 0252) instead of the bare primary path.
     */
    getWorkspaceInfo: (path, projectKey) => path === undefined
      ? pluginWorkspaceInfo(getWorkspacePath(), currentProjectKey())
      : pluginWorkspaceInfo(path, projectKey),
    listProjects: createPluginProjectLister(getHost, (operation) => {
      logger.app("plugin", "warn", "plugin.projects.unavailable", {
        code: "HOST_UNAVAILABLE", data: { operation },
      });
    }),
    openInBrowser: openFileInBrowser,
    // 工具按所属会话解析有效目录；isolated 目录不可用时直接报告失败。
    getWorkspacePathForSession: async (sessionId) => {
      const host = getHost();
      if (!host) throw new Error("Plugin workspace host is unavailable.");
      return resolveSessionWorkspace(host, sessionId);
    },
    agentExtensionsChanged: () =>
      sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
    /** `pi.session.getActive`: the selected session as the shell shows it. */
    getActiveSession: () => pluginSession.snapshot(),
    /**
     * The same project-scope check the view IPCs apply, so following a session
     * and revealing a view stay inside the project the plugin was activated in.
     */
    isPluginActiveInProject,
    pluginActiveInProject,
    artifacts: {
      getHost,
      getSelectionRevision: pluginSession.getSelectionRevision,
      reveal: path => shell.showItemInFolder(stripWinLongPrefix(path)),
      chooseCopy: async name => {
        const result = await dialog.showSaveDialog({ defaultPath: name });
        return result.canceled ? undefined : result.filePath;
      },
    },
    getActiveDirectory: createPluginSessionDirectory({ dataDir, getHost, pluginSession, pluginActiveInProject }),
    insertComposerAttachments: async (pluginId, input) => {
      const selection = pluginSession.getSelectionRevision();
      const files = input.attachments.map((item) => {
        const cleaned = item.data.replace(/\s+/g, "");
        if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
          throw Object.assign(new Error("attachment data must be valid base64"), { code: "INVALID_ARGUMENT" });
        }
        const bytes = Buffer.from(cleaned, "base64");
        if (bytes.byteLength === 0) {
          throw Object.assign(new Error("attachment data is empty"), { code: "INVALID_ARGUMENT" });
        }
        return {
          name: item.name,
          mimeType: item.mimeType,
          data: Uint8Array.from(bytes).buffer,
        };
      });
      const staged = await saveComposerPasteFiles(dataDir, input.sessionId, files).catch((error) => {
        if (error && typeof error === "object" && "code" in error) throw error;
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: "INVALID_ARGUMENT" });
      });
      if (pluginSession.getSelectionRevision() !== selection) {
        throw Object.assign(new Error("the selected session changed while staging attachments"), { code: "SESSION_CHANGED" });
      }
      return composerReferences.insert({
        pluginId,
        sessionId: input.sessionId,
        references: staged.map((file) => ({ file })),
      });
    },
    captureRemoteCanvas: (sessionId, canvasId) => requestCanvasCapture(sessionId, canvasId, requestId => {
      publishRemotePluginViewEvent(plugins, "local.canvas-bridge", "canvas:capture", { canvasId, requestId }, sessionId, "canvas");
    }),
    revealRemoteCanvas: (sessionId, canvasId, location) => {
      publishRemotePluginViewEvent(plugins, "local.canvas-bridge", "view:open", { canvasId, path: location }, sessionId, "canvas");
    },
    captureView: async (pluginId, input) => {
      const selection = pluginSession.getSelectionRevision();
      const captured = await pluginViews.capture(pluginId, input, pluginSession.snapshot()?.projectPath ?? null);
      if (pluginSession.getSelectionRevision() !== selection) {
        throw Object.assign(new Error("the selected session changed during capture"), { code: "SESSION_CHANGED" });
      }
      return captured;
    },
    insertComposerReferences: composerReferences.insert,
    /**
     * `pi.ui.revealView`: the runtime validated the view and the session; the
     * shell owns work-panel tabs, so it is the surface that opens the tab.
     */
    revealView: async ({ pluginId, viewId, sessionId, location }) => {
      sendToRenderer(IPC.event.pluginViewReveal, {
        pluginId,
        viewId,
        sessionId,
        ...(location ? { location } : {}),
      });
      if (location) publishRemotePluginViewEvent(plugins, pluginId, "view:open", { path: location }, sessionId, viewId);
    },
    /** `pi.composer.suggest`: relays offer to the shell composer. */
    suggestComposer: (offer) => composerSuggestion.offer(offer),
    getComposerSuggestionTarget: async (pluginId, input) => pluginActiveInProject(pluginId, pluginSession.snapshot()?.projectPath)
      ? composerSuggestion.getTarget(pluginId, input) : null,
    suggestComposerCandidates: (pluginId, input) => composerSuggestion.offerCandidates(pluginId, input),
    clearComposerSuggestion: (pluginId, sessionId) =>
      composerSuggestion.clearSuggestion(pluginId, sessionId),
    browser: createBrowserPluginService(browserHost, pluginViews, resolveBuiltinPluginsDir()),
    onPluginUnload: (pluginId) => {
      // 安装更新也会替换插件进程，旧页面不能继续使用上一版的桥接和连接。
      pluginViews.closePlugin(pluginId);
      if (pluginId === BROWSER_PLUGIN_ID) browserHost.disposeGuest();
      composerSuggestion.clearPlugin(pluginId);
      expertHooks.onPluginUnload?.(pluginId);
    },
  });
  const speech = createSpeechService({ dataDir, getHost, plugins, logger });
  return {
    plugins,
    userMcp,
    mcpOAuth,
    pluginScopes,
    sessionProjects,
    emitBrowserState,
    announceTurnEnded,
    announceArtifactsChanged: artifactAnnouncements(pluginSession.snapshot, broadcastSessionEvent),
    observePersistedUserMessage,
    readPluginModelContext: modelContext.read,
    announceObservedSession,
    pluginPanels,
    pluginViews,
    browserHost,
    pluginSession,
    composerSuggestion,
    composerReferences,
    dropPluginFile: fileManagerComposerDrag.drop,
    setExpertHooks: (next: typeof expertHooks) => { expertHooks = next; },
    speech,
  };
}
