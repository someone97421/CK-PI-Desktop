import { registerSessionModelIpc } from "./session-model-ipc";
import { VOICE_POINTING } from "../../shared/voice-pointing";
import { samplePointing } from "./voice-pointing";
import { registerVoiceRecorder } from "./voice-recorder";
import { join } from "node:path";
import { dialog, net, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { err, ErrorCodes, IPC, IPC_WHITELIST, ok, type LifecycleDialogChoice, type Result } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { SubagentSnapshotStore } from "../runtime/subagent-snapshot-store";
import type { HostProcess } from "../host-process";
import { ROUTE_LOCAL, type BackendRouter } from "../remote/backend-router";
import { createRendererFileReader } from "../renderer-file-reader";
import { remoteWorkspaceForFiles } from "../remote/workspace-file-scope";
import { createRemotePluginViewHandler } from "../remote-plugin-view";
import { registerAgentExtensionIpc } from "../agent-extensions-ipc";
import { readNpmPath, writeNpmPath } from "../npm-preferences";
import type { SessionSkillScopes } from "../runtime/session-skill-scopes";
import { markComposerReferences } from "../session-references";
import { registerAgentIpc } from "./agent-ipc";
import { registerBackgroundTasksIpc } from "./background-tasks-ipc";
import { registerAppIpc } from "./app-ipc";
import { registerDiagnosticsIpc } from "./diagnostics-ipc";
import { registerStartupAnimationIpc } from "./startup-animation-ipc";
import { registerMarketIpc } from "./market-ipc";
import { registerMcpIpc } from "./mcp-ipc";
import type { McpOAuthManager } from "../mcp-oauth";
import { searchMcpMarket } from "../mcp-registry-catalog";
import { registerNotificationIpc } from "./notification-ipc";
import { registerPluginIpc } from "./plugin-ipc";
import { registerPluginUiIpc } from "./plugin-ui-ipc";
import { registerPluginLauncherIpc } from "./plugin-launcher-ipc";
import { registerJevIpc } from "./jev-ipc";
import { registerModesIpc } from "./modes-ipc";
import { registerExpertsIpc } from "./experts-ipc";
import type { ExpertServices } from "../experts";
import type { ModeServices } from "../runtime/mode-services";
import { registerProviderIpc } from "./provider-ipc";
import { registerPiSyncIpc } from "./pi-sync-ipc";
import { registerPullsIpc } from "./pulls-ipc";
import { registerScheduledIpc } from "./scheduled-ipc";
import { sessionForFiles } from "../remote/workspace-file-scope";
import { registerSessionIpc } from "./session-ipc";
import { registerSettingsIpc } from "./settings-ipc";
import { registerComputerIpc } from "./computer-ipc";
import { registerSidebarCollaborationIpc } from "./sidebar-collaboration-ipc";
import { registerConfigSyncIpc } from "./config-sync-ipc";
import { registerGoalsIpc } from "./goals-ipc";
import { registerSkillsIpc } from "./skills-ipc";
import { registerAgentImportIpc } from "./agent-import-ipc";
import { registerRemoteHostIpc } from "./remote-host-ipc";
import { fetchSkillMarketDocument, searchSkillMarket } from "../skill-market-catalog";
import { registerWindowIpc } from "./window-ipc";
import { chatWindows, chatWindowState, getActiveChatWindow, invokingChatWindow, withChatWindow } from "../bootstrap/chat-windows";
import { sendToLiveRenderer } from "../renderer-send";
import { registerWorktreeIpc } from "./worktree-ipc";
import { createComposerTemplateLoader, registerWorkspaceIpc } from "./workspace-ipc";
import { registerComposerIpc } from "./composer-ipc";
import { registerBrowserReferenceIpc } from "./browser-reference-ipc";
import { registerSpeechIpc } from "./speech-ipc";
import { registerLiveVoiceIpc } from "./live-voice-ipc";
import type { LiveCallService } from "../live-voice/call-service";
import type { ComposerSuggestionAnswer } from "../services/composer-suggestion";
import type { IpcRegistrar } from "./types";
import type { createTraySessions } from "../tray-sessions";
import type { createTaskbarUnreadBadge } from "../taskbar-unread-badge";
import { registerStorageIpc } from "../storage/ipc";
import { requestStorageRestart } from "../storage/bootstrap";
import { getModuleDirectory } from "../module-path";
import { rememberComposerPickerSelection } from "../composer-picker";

export type RegisterIpcDependencies = {
  subagentContinuations?: import("../runtime/subagent-handoff").DeliveryView;
  isQuitting: () => boolean;
  ipcMain: IpcMain;
  getMainWindow: () => BrowserWindow | null;
  /** Renderer-ready handoff for queued Windows Explorer launches. */
  takeTemporaryWorkspaces?: () => { workspacePaths: string[] };
  getHost: () => HostProcess | null;
  traySessions: ReturnType<typeof createTraySessions>;
  taskbarUnreadBadge: ReturnType<typeof createTaskbarUnreadBadge>;
  getSidecar: () => AgentSidecar | null;
  prepareLocalPrompt: (sessionId: string) => Promise<void>;
  subagentSnapshots: SubagentSnapshotStore;
  getAgentHostBridge: () => AgentHostBridge | null;
  /**
   * Resolves the remote backend router once it exists. Renderer IPC calls whose
   * session is owned by a paired remote host are forwarded through it; every
   * other call — including all internal invokes — runs the local handler
   * unchanged. Null until the router is wired (and in tests).
   */
  getBackendRouter?: () => BackendRouter | null;
  getNotificationViewingSessionId: () => string | null;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  setCacheWarmingViewingSession: (sessionId: string | null) => void;
  applyForegroundCacheWarming: (settings?: { foregroundCacheWarmingEnabled?: unknown } | null) => void;
  publishComputerGrant: (grant: import("@pi-desktop/shared").ComputerGrantView | null) => void;
  /** The session on screen, as the shell reported it (plugin `session:activated`). */
  setActivePluginSession: (
    next: { sessionId: string; projectPath: string | null } | null,
  ) => void;
  /** The shell's answer to a composer suggestion it was offered (ADR 0333). */
  settleComposerSuggestion: (answer: ComposerSuggestionAnswer) => boolean;
  settleComposerReferences: (answer: import("@pi-desktop/shared").PluginReferenceAnswer) => boolean;
  dropPluginFile: (payload: unknown) => Promise<import("@pi-desktop/shared").ComposerPastedFile | null>;
  activeUserSubagentDocuments: (...args: any[]) => Promise<any>;
  disabledBuiltinSubagents: () => Promise<string[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  completionNoticeTurns: Set<string>;
  /** The Skill sources each admitted turn published (ADR remote-project-skills). */
  skillScopes: SessionSkillScopes;
  /** Mode definition catalog and staged run coordination (ADR mode-definitions). */
  modeServices: ModeServices;
  expertServices?: ExpertServices;
  liveCallService?: LiveCallService;
  mcpOAuth?: McpOAuthManager;
  markLifecycleDialogRendererReady: (window: BrowserWindow) => boolean;
  respondLifecycleDialog: (senderWindowId: number, requestId: unknown, choice: LifecycleDialogChoice) => boolean;
  [name: string]: any;
};

function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  return fn()
    .then((data) => ok(data))
    .catch((e: any) =>
      err(
        e?.data?.errorCode || e?.errorCode || ErrorCodes.INTERNAL,
        e instanceof Error ? e.message : String(e),
        { retriable: e?.data?.retriable === true, details: e?.data },
      ),
    );
}

const registeredIpcHandlers = new Map<string, (...args: unknown[]) => Promise<Result<unknown>>>();

export async function invokeRegisteredIpc(channel: string, ...args: unknown[]): Promise<Result<unknown>> {
  if (!IPC_WHITELIST.has(channel)) return err(ErrorCodes.UNAUTHORIZED, `IPC channel is not allowed: ${channel}`);
  const handler = registeredIpcHandlers.get(channel);
  if (!handler) return err(ErrorCodes.NOT_FOUND, `IPC channel is not registered: ${channel}`);
  if (channel === IPC.invoke.composerPasteFiles && args[0] && typeof args[0] === "object") {
    const input = args[0] as { files?: Array<{ data?: unknown }> };
    if (Array.isArray(input.files)) {
      args[0] = { ...input, files: input.files.map((file) => ({
        ...file,
        data: typeof file.data === "string" ? Uint8Array.from(Buffer.from(file.data, "base64")) : file.data,
      })) };
    }
  }
  return handler(...args);
}

export function registerIpcHandlers(dependencies: RegisterIpcDependencies) {
  const {
    ipcMain,
    getMainWindow,
    getHost,
    getSidecar,
    getAgentHostBridge,
    getBackendRouter,
    getNotificationViewingSessionId,
    setNotificationViewingSessionId,
    setCacheWarmingViewingSession,
    setActivePluginSession,
    settleComposerSuggestion,
    settleComposerReferences,
    dropPluginFile,
    getPluginLauncherWindow,
    togglePluginLauncher,
    openPluginMarket,
    safeOpenExternal,
    updater,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    isTurnDispatchable,
    sessionProjects,
    skillScopes,
    persistenceOutbox,
    logger,
    plugins,
    localApps,
    speech,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    sessionConfiguration,
    beginTranscriptRewrite,
    forgetTranscriptRewriteHistory,
    recordTurnStart,
    stripWinLongPrefix,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    applyTemporaryWorkspaceContextMenu,
    applyForegroundCacheWarming,
    resolveEffectiveCommandShell,
    applyAppearanceIcon,
    modelsDevCatalog,
    vendorOAuth,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    agentExtensions,
    activeUserSkills,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    pluginActiveInProject,
    getWorkPanelReservationWidth,
    setWorkPanelReservationWidth,
    setWorkPanelReservation,
    getWorkPanelChatWidthSetter,
    applyCloseBehavior,
    getCloseBehavior,
    respondClosePrompt,
    isMacosWindowTranslucent,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    traySessions,
    taskbarUnreadBadge,
    executeNativeMenuAction,
    scheduledRunsBySession,
    isDevelopmentBuild,
    browserHost,
    clipboardHistory,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    withGitBranch,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    userMcp,
    mcpOAuth,
    refreshUserMcp,
    describeError,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale,
    getPluginPanelTheme,
    isDeveloperMode,
    sendToRenderer,
    liveCallService,
  } = dependencies;


  const sessionWrites = new Set<string>([
    IPC.invoke.sessionCreate, IPC.invoke.sessionFork, IPC.invoke.sessionMoveProject, IPC.invoke.sessionImportRun,
    IPC.invoke.sessionRename, IPC.invoke.sessionDelete, IPC.invoke.sessionDeriveTitle, IPC.invoke.sessionConfigure,
    IPC.invoke.sessionConfigureModel, IPC.invoke.sessionDeleteMessage, IPC.invoke.sessionReplaceMessages,
    IPC.invoke.sessionActivateRevision, IPC.invoke.sessionRetractPendingPrompt,
  ]);
  const notificationWrites = new Set<string>([
    IPC.invoke.notificationClear, IPC.invoke.notificationMarkRead, IPC.invoke.notificationMarkAllRead,
  ]);
  // 本地写入的返回值只更新发起端；让其他窗口重读已落盘的数据，不重放操作。
  function notifyPeers(channel: string, input: unknown) {
    const settings = channel === IPC.invoke.settingsSet || channel === IPC.invoke.settingsImportConfig;
    if (!settings && !sessionWrites.has(channel) && !notificationWrites.has(channel)) return;
    const sender = invokingChatWindow();
    if (!sender) return;
    const id = typeof input === "string" ? input : input && typeof input === "object" && "sessionId" in input ? input.sessionId : undefined;
    for (const window of chatWindows()) {
      if (window === sender) continue;
      if (settings) sendToLiveRenderer(window, IPC.event.settingsChanged, { reload: true });
      else sendToLiveRenderer(window, IPC.event.sessionsChanged, {
        reason: notificationWrites.has(channel) ? "window.notifications" : channel === IPC.invoke.sessionDelete ? "window.deleted" : "window.changed",
        sessionId: typeof id === "string" ? id : undefined,
      });
    }
  }
  const ipcHandlers = new Map<string, (...args: any[]) => Promise<any>>();
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    const handler = async (...args: any[]) => {
      // 远端路由已在外层分流。仅在首次派发前恢复，绝不重放已交给执行端的请求。
      if (channel === IPC.invoke.agentPrompt) await dependencies.prepareLocalPrompt(args[0].sessionId);
      const result = await fn(...args);
      traySessions.observeInvoke(channel);
      taskbarUnreadBadge.observeInvoke(channel);
      return result;
    };
    ipcHandlers.set(channel, handler);
    // The interception seam for remote-host routing: a renderer call whose
    // session is owned by a paired remote host is served over RACP-WS; every
    // other call (and every internal invoke, which never reaches this wrapper)
    // runs the existing local handler byte-for-byte unchanged.
    const invoke = (...args: unknown[]) => wrap(async () => {
      const router = getBackendRouter?.();
      if (router) {
        const outcome = await router.route(channel, args);
        if (outcome !== ROUTE_LOCAL) return outcome.value;
      }
      return handler(...args);
    });
    registeredIpcHandlers.set(channel, invoke);
    ipcMain.handle(channel, (event, ...args) => withChatWindow(event.sender, async () => {
      if ((channel === IPC.invoke.agentPrompt || channel === IPC.invoke.agentSteer || channel === IPC.invoke.agentQueuePush) &&
          event.sender === getMainWindow()?.webContents && event.senderFrame === event.sender.mainFrame) {
        markComposerReferences(args[0]);
      }
      const result = await invoke(...args);
      if (result.ok) notifyPeers(channel, args[0]);
      return result;
    }));
  };
  const internalEvents = new WeakSet<IpcMainInvokeEvent>();
  const internalSender = () => {
    const window = getMainWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) return window.webContents;
    const mainFrame = { routingId: 0, processId: 0, url: "" };
    return { id: 0, mainFrame, getURL: () => "", getZoomFactor: () => 1 } as IpcMainInvokeEvent["sender"];
  };
  const handleWithEvent = (
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<any>,
  ) => {
    registeredIpcHandlers.set(channel, (...args) => wrap(async () => {
      const sender = internalSender();
      const event = { sender, senderFrame: sender.mainFrame, frameId: sender.mainFrame.routingId, processId: sender.mainFrame.processId } as IpcMainInvokeEvent;
      internalEvents.add(event);
      try { return await fn(event, ...args); }
      finally { internalEvents.delete(event); }
    }));
    ipcMain.handle(channel, (event, ...args) => withChatWindow(event.sender, () => wrap(() => fn(event, ...args))));
  };
  const assertMainWindowSender = (event: IpcMainInvokeEvent): void => {
    if (internalEvents.has(event)) return;
    if (event.sender.id !== getMainWindow()?.webContents.id) {
      throw Object.assign(new Error("renderer is not the main window"), {
        errorCode: "PERMISSION_DENIED",
      });
    }
  };

  const optionalWorkspaceRoot = async (): Promise<string | null> => {
    const local = chatWindowState(invokingChatWindow());
    if (local?.workspace) return local.workspace.path;
    const currentHost = getHost();
    if (!currentHost) return null;
    try {
      const result = (await currentHost.call("workspace.get")) as {
        workspace: { path?: string } | null;
      };
      return result.workspace?.path ?? null;
    } catch {
      return null;
    }
  };

  const registrar: IpcRegistrar = {
    ipcMain,
    handle,
    handleWithEvent,
    assertMainWindowSender,
  };
  const voiceRecorder = registerVoiceRecorder(ipcMain, getMainWindow, getHost, error =>
    logger.app("diagnostics", "warn", "录音快捷键或浮条异常", { data: String(error) }),
    event => plugins.sendLanEvent("sidepanel.voice", event));
  ipcMain.handle(VOICE_POINTING, (event, ...args: Parameters<typeof samplePointing>) => {
    assertMainWindowSender(event);
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("仅主窗口可采集指引画面");
    return samplePointing(...args);
  });
  registerStorageIpc({ registrar, getMainWindow, restart: requestStorageRestart });
  registerBrowserReferenceIpc({ registrar, sendToRenderer });

  if (dependencies.takeTemporaryWorkspaces) {
    registrar.handle(IPC.invoke.temporaryWorkspaceTake, async () =>
      dependencies.takeTemporaryWorkspaces!(),
    );
  }
  registerAppIpc({
    registrar,
    getHost,
    getPluginLauncherWindow,
    togglePluginLauncher,
    safeOpenExternal,
    updater,
  });
  registerNotificationIpc({
    registrar,
    getHost,
    getMainWindow: getActiveChatWindow,
    getViewingSessionId: getNotificationViewingSessionId,
    setViewingSessionId: (id, cacheWarming) => {
      setNotificationViewingSessionId(id);
      setCacheWarmingViewingSession(cacheWarming ? id : null);
    },
    sendToRenderer,
  });
  registerBackgroundTasksIpc({ registrar, getHost });
  registerSidebarCollaborationIpc(registrar, getHost);
  registerSessionModelIpc({ registrar, getHost, getSidecar, activeTurns, acquireSessionOperation,
    enrichSession, plugins, isTurnDispatchable, approvedExecutionIdsBySession, sessionConfiguration,
    getTurnFinalization: dependencies.getTurnFinalization, resolveSessionModel: dependencies.resolveSessionModel });
  registerSessionIpc({
    subagentSnapshots: dependencies.subagentSnapshots,
    requestActivity: () => getAgentHostBridge()?.requests?.activity() ?? {},
    registrar,
    getHost,
    getSidecar,
    getPendingAsks: (sessionId) => getAgentHostBridge()?.agentHost.getPendingAsks(sessionId),
    dataDir,
    activeTurns,
    isSessionBusy: dependencies.isSessionBusy,
    isQuitting: dependencies.isQuitting,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    sessionConfiguration,
    beginTranscriptRewrite,
    forgetTranscriptRewriteHistory,
    stripWinLongPrefix,
    modeCatalog: dependencies.modeServices.catalog,
    getExpertServices: () => dependencies.expertServices ?? null,
    onSessionMoved: (id) => skillScopes.revoke(id),
    cancelSubagentDeliveries: dependencies.subagentContinuations?.cancel,
    onSessionDeleted: (sessionId) => {
      pluginViews.closeContext({ sessionId });
      browserHost.forgetSession(sessionId);
      getAgentHostBridge()?.agentHost.forgetSession(sessionId);
      plugins.taskContinuations?.stop(sessionId);
      getAgentHostBridge()?.requests?.forget(sessionId);
      dependencies.subagentContinuations?.cancel(sessionId);
      void dependencies.expertServices?.instances.deactivateSession(sessionId).catch(() => undefined);
      void dependencies.expertServices?.confirmations.cancelForSession(sessionId).catch(() => undefined);
      dependencies.continuationCircuitBreaker?.reset(sessionId);
      skillScopes.revoke(sessionId);
    },
  });
  registerComputerIpc({ registrar, getHost, publishGrant: dependencies.publishComputerGrant });
  registerSettingsIpc({
    clearComputerGrant: () => dependencies.publishComputerGrant(null),
    registrar,
    getHost,
    getSidecar,
    getMainWindow,
    sendToRenderer,
    dataDir,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    applyPreventScreenSleep,
    applyTemporaryWorkspaceContextMenu,
    applyKeepAwakeWhileRunning,
    applyForegroundCacheWarming,
    applyUpdatePreference: (preference) => updater.setPreference(preference),
    resolveEffectiveCommandShell,
    applyAppearanceIcon,
    liveCallService,
  });
  registerConfigSyncIpc({
    registrar,
    getHost,
    sendToRenderer,
  });
  registerGoalsIpc({ registrar, getHost, runs: dependencies.modeServices.runs });
  const invalidateCacheWarming = async () => {
    await getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined);
  };
  registerProviderIpc({
    registrar,
    invalidateCacheWarming,
    getHost,
    modelsDevCatalog,
    vendorOAuth,
    logger,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    onProviderInvalidated: async (providerId) => {
      await getSidecar()?.call("agent.invalidateCacheWarming", { providerId }).catch(() => undefined);
      await liveCallService?.invalidateProvider(providerId);
    },
  });
  registerPiSyncIpc({
    registrar,
    getHost,
    logger,
  });
  registerJevIpc({ registrar, logger });
  registerModesIpc({ registrar, catalog: dependencies.modeServices.catalog, runs: dependencies.modeServices.runs });
  if (dependencies.expertServices) {
    registerExpertsIpc({
      registrar,
      getHost,
      registry: dependencies.expertServices.registry,
      confirmations: dependencies.expertServices.confirmations,
    });
  }
  registerWorktreeIpc({
    registrar,
    getHost,
    logger,
    openPath: (path) => shell.openPath(path),
    stripWinLongPrefix,
  });
  const loadComposerTemplatesCached = createComposerTemplateLoader(logger);
  const composerCommandService = registerComposerIpc({
    getComposerSession: (id) => sessionForFiles(getHost, id, getSidecar),
    registrar,
    userMcp,
    refreshUserMcp,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    activeUserSkills,
    disabledBuiltinSkills,
    pluginActiveInProject,
    loadComposerTemplatesCached,
  });
  registerWindowIpc({
    setTraySessionPreferences: traySessions.setPreferences,
    registrar,
    getMainWindow,
    getWorkPanelReservationWidth,
    setWorkPanelReservationWidth,
    setWorkPanelReservation,
    getWorkPanelChatWidthSetter,
    applyCloseBehavior,
    getCloseBehavior,
    respondClosePrompt,
    isMacosWindowTranslucent,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    executeNativeMenuAction,
  });
  registerPullsIpc({ registrar, getHost });
  registerScheduledIpc({
    registrar,
    getHost,
    scheduledRunsBySession,
    onSessionsChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "scheduled.delete" }),
    isQuitting: dependencies.isQuitting,
    invoke: async (channel, args) => {
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error("scheduled prompt handler unavailable");
      return handler(...args);
    },
  });
  registerWorkspaceIpc({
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
    onProjectRemoved: (projectPath) => pluginViews.closeContext({ projectPath }),
  });

  registerAgentExtensionIpc({
    handle,
    bridge: agentExtensions,
    window: getMainWindow,
    dialogs: dialog,
    getLocale: getUpdaterLocale,
    getNpmPath: () => readNpmPath(dataDir),
    setNpmPath: (path) => writeNpmPath(dataDir, path),
    importRoot: join(dataDir, "plugins", "imported"),
    loadDevPlugin: async (path) => {
      const currentHost = getHost();
      if (!currentHost) throw new Error("host unavailable");
      const loaded = await currentHost.call<{ plugin: any }>("plugins.loadDev", { path });
      await plugins.loadFromPath(path, loaded.plugin?.permissions ?? [], { development: true });
      if (loaded.plugin?.id) plugins.watchDevPlugin(loaded.plugin.id);
      sendToRenderer(IPC.event.pluginChanged, { reason: "importExtension", pluginId: loaded.plugin?.id });
      return loaded;
    },
    runCommand: async (input) => {
      const currentSidecar = getSidecar();
      if (!currentSidecar) throw new Error("agent sidecar unavailable");
      return currentSidecar.call<{ handled: boolean }>("extensions.command.run", input);
    },
  });
  registerAgentIpc({
    subagentSnapshots: dependencies.subagentSnapshots,
    registrar,
    getHost,
    getSidecar,
    getAgentHostBridge,
    cancelSessionTools: (sessionId: string, reason?: string) => {
      plugins.cancelSessionTools(sessionId, reason);
      userMcp.cancelSessionCalls(sessionId);
      dependencies.expertServices?.mcp.cancelSessionCalls(sessionId);
    },
    logger,
    agentExtensions,
    persistenceOutbox,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    recordTurnStart,
    observePersistedUserMessage: dependencies.observePersistedUserMessage,
    pluginTasks: plugins.taskContinuations,
    scheduledRunsBySession,
    isTurnDispatchable,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    acquireSessionOperation,
    sessionConfiguration,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    setNotificationViewingSessionId,
    optionalWorkspaceRoot,
    composerCommandService,
    turnSkillSources: {
      published: (sessionId, turnId) => skillScopes.published(sessionId, turnId),
      current: (projectPath, binding) => activeUserSkills(projectPath, binding),
    },
    loadComposerTemplatesCached,
    modeRuns: dependencies.modeServices.runs,
    expertServices: dependencies.expertServices,
    continuationCircuitBreaker: dependencies.continuationCircuitBreaker,
    subagentContinuations: dependencies.subagentContinuations,
    onBackgroundWorkDrained: dependencies.onBackgroundWorkDrained,
  });

  registerPluginIpc({
    registrar,
    getHost,
    plugins,
    agentExtensions,
    browserHost,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    sendToRenderer,
    logger,
  });


  registerMcpIpc({
    registrar,
    getHost,
    invalidateCacheWarming,
    userMcp,
    oauth: mcpOAuth,
    currentWorkspacePath,
    refreshUserMcp,
    describeError,
    sendToRenderer,
    searchMcpMarket,
  });


  registerSkillsIpc({
    registrar,
    getHost,
    searchSkillMarket,
    fetchSkillMarketDocument,
    optionalWorkspaceRoot,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    stripWinLongPrefix,
    sendToRenderer,
    logger,
  });


  registerAgentImportIpc({
    registrar,
    getHost,
    invalidateCacheWarming,
    sendToRenderer,
    refreshUserMcp,
    currentWorkspacePath,
  });

  registerPluginUiIpc({
    registrar,
    plugins,
    getHost,
    browserHost,
    pluginViews,
    pluginPanels,
    pluginActiveInProject,
    currentWorkspacePath,
    getUpdaterLocale,
    getPluginPanelTheme,
    setActivePluginSession,
    settleComposerSuggestion,
    settleComposerReferences,
    dropPluginFile,
  });
  const remotePluginView = createRemotePluginViewHandler({
    plugins, pluginPanels, getHost, pluginActiveInProject, getUpdaterLocale, browserHost,
  });
  registeredIpcHandlers.set(IPC.invoke.remotePluginView, (request) => wrap(() => remotePluginView(request)));
  registerPluginLauncherIpc({
    registrar,
    getHost,
    getPluginLauncherWindow,
    plugins,
    localApps,
    getLocale: getUpdaterLocale,
    openPluginMarket,
  });
  registerSpeechIpc({ registrar, speech });

  if (liveCallService) {
    registerLiveVoiceIpc({ registrar, service: liveCallService, getMainWindow });
  }

  registerRemoteHostIpc({ registrar });

  registerMarketIpc({
    registrar,
    getHost,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    pluginActiveInProject,
    sendToRenderer,
  });


  registerDiagnosticsIpc({
    registrar,
    dataDir,
    stripWinLongPrefix,
    isDeveloperMode,
    getMainWindow,
  });

  registerStartupAnimationIpc({ registrar, dataDir, stripWinLongPrefix });

  plugins?.setServices?.({
    voiceRecorder,
    invokeIpc: invokeRegisteredIpc,
    getRendererRoot: () => join(getModuleDirectory(import.meta.url), "../renderer").replace(/\.asar([/\\])/, ".asar.unpacked$1"),
    readRendererFile: createRendererFileReader({
      isRemote: async (sessionId) => Boolean(await remoteWorkspaceForFiles(getHost, sessionId, getSidecar)),
      resolve: async (input) => {
        const result = await invokeRegisteredIpc(IPC.invoke.fsResolveRef, { ref: input.path, sessionId: input.sessionId });
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
        return result.data as import("@pi-desktop/shared").FsChatRefResolveResult;
      },
    }),
    readRendererResource: async (url: string) => {
      if (!/^(pi-genui|plugin-renderer|plugin-asset|appearance-media):\/\//.test(url)) {
        throw new Error("unsupported renderer resource");
      }
      const response = await net.fetch(url);
      const headers: Record<string, string> = {};
      for (const name of ["content-type", "content-security-policy"]) {
        const value = response.headers.get(name);
        if (value) headers[name] = value;
      }
      return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()).toString("base64") };
    },
    importUploadedFiles: async (input: { sessionId?: string; draftId?: string; files: Array<{ path: string; name?: string }> }) => {
      const token = rememberComposerPickerSelection(input.files.map((file) => file.path), internalSender().id);
      const result = await invokeRegisteredIpc(IPC.invoke.composerImportFiles, { sessionId: input.sessionId, draftId: input.draftId, token });
      if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
      const imported = result.data as { files: Array<{ path: string; name: string }> };
      return { ...imported, files: imported.files.map((file, index) => ({ ...file, name: input.files[index]?.name || file.name })) };
    },
  });


  return async (channel: string, args: readonly unknown[] = []) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) {
      throw Object.assign(new Error(`IPC channel is not available to external agents: ${channel}`), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return handler(...args);
  };
}
