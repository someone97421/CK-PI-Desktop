import { createAsyncContinuationServices } from "./runtime/subagent-continuations";
import {
  app,
  BrowserWindow,
  ipcMain,
  powerMonitor,
} from "electron";
import { join } from "node:path";
import { hasSingleInstanceLock, initialTemporaryWorkspace, isDevelopmentBuild, onMacTemporaryWorkspaceLaunch } from "./installation";
import { getStorageBootstrap } from "./storage/bootstrap";
import { SubagentSnapshotStore } from "./runtime/subagent-snapshot-store";
import { createSubagentSessionAuthority } from "./runtime/subagent-session-authority";
import {
  createDefaultLocalAppDeps,
  createLocalAppCatalog,
  type LocalAppCatalog,
} from "./local-apps";
import {
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  disposeSystemProxyRelay,
  ensureSystemProxyRelay,
  testNetworkProxy,
} from "./network-proxy";
import { installInsecureEndpointNotice } from "./network-notice";
import {
  APP_VERSION,
  IPC,
  type ComputerGrantView,
  IPC_WHITELIST,
  PLUGIN_REFERENCE_OFFER,
  isActiveInProject,
  type ActivationScope,
  type AgentEventEnvelope,
  type CloseBehavior,
  type KeybindingOverrides,
  type PlanExecutionFinishStatus,
} from "@pi-desktop/shared";
import { AgentExtensionBridge } from "./agent-extensions";
import {
  currentProjectKey,
  setCurrentProjectKey,
  knownProjectGroups,
  pluginWorkspaceInfo,
  refreshProjectGroups,
} from "./workspace-roots";
import { PersistenceOutbox } from "./persistence-outbox";
import { QueuedSteeringReceipts, createQueuedSteeringJournal } from "./queued-steering-receipts";
import { Logger } from "./logger";
import { describeError, installMainProcessErrorHandlers } from "./main-process-errors";
import {
  ModelsDevCatalog,
  catalogModelConfigFor,
} from "./models-dev-catalog";
import { VendorOAuth } from "./oauth";
import { AppUpdaterController } from "./updater";
import {
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type WorkPanelReservationState,
} from "./work-panel-window";
import { InflightCheckpointer } from "@pi-desktop/host-runtime";
import { withGitBranch } from "./workspace-git";
import { createPlanUiProbe } from "./plan-ui-probe";
import { registerIpcHandlers } from "./ipc/register";
import { noteSessionStorageActivity } from "./services/session-storage";
import { MainProcessState } from "./bootstrap/main-state";
import { registerApplicationActivation } from "./bootstrap/app-activation";
import {
  createTemporaryWorkspaceRuntime,
} from "./temporary-workspace";
import { createHostRuntime } from "./runtime/host";
import { createSidecarRuntime } from "./runtime/sidecar";
import { createComputerCursorOverlay } from "./computer-use/cursor-overlay";
import { createForegroundCacheWarming } from "./runtime/foreground-cache-warming";
import { createEventPersistence } from "./runtime/event-persistence";
import { createPlanRuntime } from "./runtime/plans";
import { createModeServices } from "./runtime/mode-services";
import { createGoalResumptions } from "./runtime/goal-resumptions";
import { createExpertServices, type ExpertServices } from "./experts";
import { createRuntimeLifecycle } from "./runtime/lifecycle";
import {
  createProviderCatalogRuntime,
} from "./runtime/provider-catalog";
import { createSessionLaunchRuntime } from "./runtime/session-launch";
import { createSessionConfigurationQueue } from "./runtime/session-configuration";
import { createSessionCoordination } from "./runtime/session-coordination";
import { createScheduledRuntime } from "./runtime/scheduled";
import { createDesktopServices } from "./services/desktop-services";
import { createPluginServices } from "./services/plugin-services";
import { PluginTasks } from "./runtime/plugin-tasks";
import { publishRemotePluginViewEvent } from "./remote-plugin-view";
import type { ComposerSuggestionAnswer } from "./services/composer-suggestion";
import { wirePluginThemeRuntimeServices } from "./plugin-theme-services";
import { createSessionCollaborationService } from "./services/session-collaboration";
import { createApplicationLifecycle } from "./bootstrap/app-lifecycle";
import { registerApplicationStartup } from "./bootstrap/startup";
import { prewarmBuiltinViews } from "./builtin-view-warmup";
import { createLauncher } from "./bootstrap/launcher";
import { chatWindows, chatWindowState, invokingChatWindow, isChatWindow, windowViewingSession } from "./bootstrap/chat-windows";
import { OPEN_CHAT_WINDOW } from "../shared/chat-window";
import { createCloseBehaviorRuntime } from "./bootstrap/close-behavior";
import { registerShutdownHandlers } from "./bootstrap/shutdown";
import { stripWinLongPrefix } from "./path-utils";
import { sendToLiveRenderer } from "./renderer-send";

const dataDir = getStorageBootstrap().preferences.roots.data;
// 所有消费者和子进程共用完成冷维护后的有效业务目录。
process.env.PI_DESKTOP_DATA_DIR = dataDir;

// Native resize streams can pause briefly while the pointer crosses a display
// scale boundary. Keep recovery out of that gesture and only run it after the
// bounds have been stable for one short interaction window.
const WINDOW_BOUNDS_SETTLE_MS = 300;
const WORK_PANEL_NATIVE_RESIZE_SETTLE_MS = 180;
const WORK_PANEL_CHAT_RESIZE_SETTLE_MS = WINDOW_BOUNDS_SETTLE_MS + 120;

const mainState = new MainProcessState();
// 数据变化同步到每个聊天窗口；菜单、交互和原生视图事件只发送一次。
const sharedWindowEvents = new Set<string>([
  IPC.event.agentMessage, IPC.event.agentQueueChanged, IPC.event.sessionsChanged, IPC.event.notificationChanged,
  IPC.event.hostStatus, IPC.event.settingsChanged, IPC.event.configSyncChanged, IPC.event.backgroundTasksChanged,
  IPC.event.subagentsChanged, IPC.event.computerGrantChanged, IPC.event.providerContextChanged, IPC.event.plansChanged,
  IPC.event.modesChanged, IPC.event.goalsChanged, IPC.event.modesCatalogChanged, IPC.event.expertsChanged,
  IPC.event.sessionTaskChanged, IPC.event.todosChanged, IPC.event.updatesState, IPC.event.pluginChanged,
  IPC.event.pluginContextCardsChanged, IPC.event.pluginInlineViewChanged, IPC.event.remoteInteractions,
]);
const viewEvents = new Set<string>([
  IPC.event.browserState, IPC.event.browserPreview, IPC.event.browserOpenFile, IPC.event.pluginViewLayout,
  IPC.event.browserReferenceInsertRequested, IPC.event.composerBrowserElement, IPC.event.pluginViewReveal,
  IPC.event.composerFile, IPC.event.composerFileLines, IPC.event.composerReference, PLUGIN_REFERENCE_OFFER,
]);
const {
  launcherState,
  runtimeState,
  applicationLifecycleState,
  applicationAppearanceState,
  planRuntimeState,
  startupState,
  shutdownState,
  windowsAllowedToClose,
} = mainState;

const getHost = () => mainState.host;
const getMainWindow = () => mainState.mainWindow;
const getSidecar = () => mainState.sidecar;
const foregroundCacheWarming = createForegroundCacheWarming({ getMainWindow, getSidecar });

let applicationLifecycle: ReturnType<typeof createApplicationLifecycle> | null = null;
let launcherRuntime: ReturnType<typeof createLauncher> | null = null;
let closeBehaviorRuntime: ReturnType<typeof createCloseBehaviorRuntime> | null = null;
const showPluginLauncherForLifecycle = (): Promise<void> => {
  if (!launcherRuntime) {
    return Promise.reject(new Error("launcher is not initialized"));
  }
  return launcherRuntime.showPluginLauncher();
};
const applyPluginLauncherShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyPluginLauncherShortcut(keybindings);
};
const applyToggleWindowShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyToggleWindowShortcut(keybindings);
};
const applyCloseBehaviorForLifecycle = (next: CloseBehavior) => {
  if (!closeBehaviorRuntime) {
    throw new Error("close behavior runtime is not initialized");
  }
  closeBehaviorRuntime.applyCloseBehavior(next);
};
const askCloseBehaviorForLifecycle = (
  window: BrowserWindow,
): Promise<CloseBehavior | null> => {
  if (!closeBehaviorRuntime) {
    return Promise.reject(new Error("close behavior runtime is not initialized"));
  }
  return closeBehaviorRuntime.askCloseBehavior(window);
};

const desktopServices = createDesktopServices({
  getLogger: () => logger,
  getMainWindow,
});
const {
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  recordPastedClipboardFiles,
  safeOpenExternal,
} = desktopServices;

// Agent extensions (D387/D388, ADR 0214): plugins contribute the modules,
// the sidecar loads them; this bridge carries commands, diagnostics, and
// prompts between the two.
const agentExtensions = new AgentExtensionBridge({
  hasRenderer: () =>
    !!mainState.mainWindow &&
    !mainState.mainWindow.isDestroyed() &&
    !mainState.mainWindow.webContents.isDestroyed(),
  onChanged: () => sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
  onPrompt: (prompt) => {
    logger.app("plugin", "info", "extension prompt", {
      sessionId: prompt.sessionId,
      data: { promptId: prompt.promptId, kind: prompt.request.kind, extensionId: prompt.extensionId },
    });
    sendToRenderer(IPC.event.extensionsUiPrompt, prompt);
  },
  onToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  onStatus: (event) => sendToRenderer(IPC.event.extensionsStatus, event),
});

const logger = new Logger(
  dataDir,
  isDevelopmentBuild ? "debug" : "info",
  { mirrorConsole: isDevelopmentBuild },
);
installMainProcessErrorHandlers({
  emit: (record) => {
    logger.app("runtime", "error", record.message, {
      code: record.code,
      data: { recoverable: record.recoverable, detail: record.detail },
    });
  },
});

const persistenceOutbox = new PersistenceOutbox(dataDir, (level, message, data) => {
  logger.app("persistence", level, message, { data });
}, {
  onSteeringAppendSettled: (sessionId) => {
    void mainState.agentHostBridge?.agentHost.retryPendingQueueAttachment(sessionId).catch((error) => {
      logger.app("persistence", "warn", "queue attachment reconciliation failed", { sessionId, data: String(error) });
    });
  },
});
const queuedSteeringReceipts = new QueuedSteeringReceipts(dataDir, (level, message, data) => {
  logger.app("persistence", level, message, { data });
});
const queuedSteeringJournal = createQueuedSteeringJournal({
  receipts: queuedSteeringReceipts, outbox: persistenceOutbox, getHost,
});
const steeringReplies = new Set<string>();
const scheduledRuntime = createScheduledRuntime({
  dataDir,
  getHost,
  logger,
});
const { importLegacyScheduled } = scheduledRuntime;
// The reply currently streaming in each session, checkpointed to host-core so
// a quit or crash mid-reply keeps the text the user already saw (D299). A
// checkpoint is a best-effort write against a live host; the outbox is not
// involved because a stale checkpoint must never be replayed after the final
// row.
const inflightCheckpointer = new InflightCheckpointer(async (checkpoint) => {
  if (!mainState.host || !mainState.host.isAvailable()) return;
  await mainState.host.call(
    "session.saveInflightMessage",
    {
      sessionId: checkpoint.sessionId,
      turnId: checkpoint.turnId,
      message: checkpoint.message,
    },
    5_000,
  );
});

const updater = new AppUpdaterController({
  logger,
  send: sendToRenderer,
  currentVersion: APP_VERSION,
  isPackaged: !isDevelopmentBuild,
  getLocale: () => mainState.updaterLocale,
  readUpdateSettings: async () => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    return host.call<{
      updatePreference?: unknown;
      lastNotifiedUpdateVersion?: unknown;
    }>("settings.get");
  },
  persistLastNotifiedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    await host.call("settings.set", { lastNotifiedUpdateVersion: version });
  },
  persistDismissedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    await host.call("settings.set", { updateDismissedVersion: version });
  },
});

/**
 * Vendor-account logins. Holds the pi-ai credential plumbing so tokens stay in
 * this process; the renderer sees progress events and the sidecar sees only
 * resolved request auth.
 */
const modelsDevCatalog = new ModelsDevCatalog({
  catalogPath: app.isPackaged
    ? join(process.resourcesPath, "models.dev", "api.json")
    : join(app.getAppPath(), "resources", "models.dev", "api.json"),
});

const vendorOAuth = new VendorOAuth({
  call: <T,>(method: string, params?: unknown): Promise<T> => {
    const currentHost = getHost();
    if (!currentHost) throw new Error("host unavailable");
    return currentHost.call<T>(method, params);
  },
  emit: (event) => sendToRenderer(IPC.event.providersOauth, event),
  openExternal: async (url) => {
    await safeOpenExternal(url);
  },
  getPluginOAuthBridge: () => pluginServices.plugins,
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  onAccountModels: (id, models) => modelsDevCatalog.setAccountModels(id, models),
  onAccountRemoved: (id) => modelsDevCatalog.deleteAccount(id),
  modelConfigFor: async ({ providerId, vendorKey, option }) => {
    await modelsDevCatalog.ensureLoaded();
    return catalogModelConfigFor(modelsDevCatalog, {
      providerId,
      vendorKey,
      baseUrl: option.baseUrl,
      apiStyle: option.apiStyle,
      modelId: option.modelId,
    });
  },
});

let sessionLaunchRuntime: ReturnType<typeof createSessionLaunchRuntime> | null = null;
const pluginServices = createPluginServices({
  dataDir,
  logger,
  pluginActiveInProject,
  getMainWindow: () => invokingChatWindow() ?? getMainWindow(),
  getHost,
  invalidateCacheWarming: async (sessionId) => {
    await getSidecar()?.call("agent.invalidateCacheWarming", sessionId ? { sessionId } : { all: true })
      .catch(() => undefined);
  },
  sendToRenderer,
  runPluginSessionMutation: async (sessionId, method, host, run) => {
    const release = await acquireSessionOperation(sessionId);
    let fence: ReturnType<typeof eventPersistence.beginTranscriptRewrite> | undefined;
    try {
      const appending = method === "plugin.session.appendMessage";
      const deleting = method === "plugin.session.delete";
      const busy = isSessionBusy(sessionId) || sessionConfiguration.hasPending(sessionId);
      if (!appending && busy) {
        throw Object.assign(new Error("Cannot rewrite the transcript of a running session"), {
          code: "TURN_RUNNING", errorCode: "TURN_RUNNING",
        });
      }
      if (appending && busy) {
        return await persistenceOutbox.prepareSessionReplacement(sessionId, () => host, run);
      }
      fence = eventPersistence.beginTranscriptRewrite(sessionId);
      const result = await persistenceOutbox.prepareSessionReplacement(sessionId, () => host, async () => {
        if (deleting) await subagentSnapshots.closeSession(sessionId);
        const sidecar = getSidecar();
        if (sidecar) {
          sidecar.clearProjectInstructionRoot(sessionId);
          sidecar.clearVendorAuthBindings(sessionId);
          await sidecar.call("agent.disposeSession", { sessionId });
        }
        return run();
      });
      const body = (result ?? {}) as Record<string, unknown>;
      const changed = deleting ? body.deleted === true
        : method === "plugin.session.deleteMessage" ? Number(body.deletedCount) > 0
        : method === "plugin.session.truncateFrom" ? Number(body.discardedCount) > 0
        : true;
      if (changed) fence.commit();
      else fence.rollback();
      if (deleting && changed) {
        await persistenceOutbox.dropSession(sessionId);
        sessionCoordination.forgetTranscriptRewriteHistory(sessionId);
        await subagentSnapshots.deleteSession(sessionId);
        sessionProjects.delete(sessionId);
        await sessionConfiguration.clear(sessionId);
      }
      return result;
    } catch (error) {
      fence?.rollback();
      throw error;
    } finally {
      release();
    }
  },
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale: () => mainState.updaterLocale,
  getPluginPanelTheme: () => mainState.pluginPanelTheme,
  getAppearance: () => {
    if (!applicationLifecycle) {
      throw new Error("application lifecycle is not initialized");
    }
    return applicationLifecycle.resolveAppearance();
  },
  getWorkspacePath: currentWorkspacePath,
  resolveSessionModel: (...args) => createdSessionLaunchRuntime.resolveSessionModel(...args),
  resolveAgentModel: (session, settings, overrides) => {
    if (!sessionLaunchRuntime) {
      throw new Error("session launch runtime is not initialized");
    }
    return sessionLaunchRuntime.resolveAgentModel(session, settings, overrides);
  },
  /**
   * The live turn of one session, read through the one map that owns turn
   * identity. Bound lazily because `activeTurns` is declared below, next to the
   * coordination instance that reads it too.
   */
  getActiveTurn: (sessionId) => activeTurns.get(sessionId) ?? null,
  hasPendingBackgroundWork: (sessionId): Promise<boolean> => hasPendingBackgroundWork(sessionId),
  isTurnDispatchable: (sessionId, turnId) => isTurnDispatchable(sessionId, turnId),
  /** The same scope lookup every plugin view IPC consults. */
  isPluginActiveInProject: (pluginId) => pluginActiveInProject(pluginId, currentWorkspacePath()),
  vendorOAuth,
});
const {
  plugins, userMcp,
  mcpOAuth,
  pluginScopes,
  sessionProjects,
  pluginPanels,
  pluginViews,
  browserHost,
  announceTurnEnded,
  observePersistedUserMessage,
  speech,
} = pluginServices;

const providerCatalogRuntime = createProviderCatalogRuntime({
  getHost,
  modelsDevCatalog,
});
const {
  bindingForModel,
  effectiveSubagentModelConfig,
  enrichProvider,
  enrichProviderList,
  sessionCapabilityContext,
  enrichSession,
  normalizeSettings,
  validateSettingsWrite,
  normalizeThinkingLevel,
  listRuntimeProviders,
} = providerCatalogRuntime;

const createdSessionLaunchRuntime = createSessionLaunchRuntime({
  getExpertServices: () => expertServices,
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath: currentWorkspacePath,
  resolveModeDefinition: (mode) => modeServices.catalog.definition(mode),
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  onLiveContextWindow: (providerId, modelId, contextWindow, metadata) =>
    sendToRenderer(IPC.event.providerContextChanged, {
      providerId,
      modelId,
      contextWindow,
      ...(metadata ?? {}),
    }),
});
sessionLaunchRuntime = createdSessionLaunchRuntime;
const {
  refreshUserMcp,
  activeUserSkills,
  activeUserSubagentDocuments,
  disabledBuiltinSubagents,
  disabledBuiltinSkills,
  loadUserSkillBody,
  resolveEffectiveCommandShell,
  resolveAgentRuntimeLaunch,
} = createdSessionLaunchRuntime;

/**
 * Refresh the cached plugin scopes from a `plugins.list` payload.
 *
 * Anything that changes a scope goes through host-core, so every read of the
 * list is also the moment to re-learn them.
 */
function rememberPluginScopes(list: Array<{ id?: string; scope?: ActivationScope }>): void {
  pluginScopes.clear();
  for (const plugin of list) {
    if (typeof plugin?.id === "string" && plugin.scope) {
      pluginScopes.set(plugin.id, plugin.scope);
    }
  }
}

/**
 * Whether a loaded plugin's contributions apply to `projectPath`.
 *
 * `enabled` is already implied — a disabled plugin is never loaded into the
 * runtime — so only the scope is consulted here. A plugin with no cached scope
 * counts as global, which is what every plugin installed before scopes existed
 * was.
 */
function pluginActiveInProject(pluginId: string, projectPath: string | null | undefined): boolean {
  const scope = pluginScopes.get(pluginId);
  if (!scope) return true;
  return isActiveInProject({ enabled: true, scope }, projectPath);
}

/**
 * The workspace the window is showing, from the cache Main keeps in sync with
 * every `workspace.get` / open-folder result. Synchronous on purpose: scope
 * filtering runs inside IPC handlers that must not await the host.
 */
function currentWorkspacePath(): string | null {
  const workspace = chatWindowState(invokingChatWindow())?.workspace;
  if (workspace) return workspace.path;
  return (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath ?? null;
}

/** Push a panel event to detached windows and docked views. */
function broadcastPluginPanelEvent(event: string, payload: unknown): void {
  pluginPanels.broadcast(event, payload);
  pluginViews.broadcast(event, payload);
  if (event === "appearance:changed") {
    for (const loaded of plugins.listLoaded()) {
      if (!loaded.disposing && loaded.permissions.has("ui.view") && loaded.manifest.contributes?.views?.length) {
        publishRemotePluginViewEvent(plugins, loaded.manifest.id, event, payload);
      }
    }
  }
}

function setCurrentWorkspacePath(path: string | null, projectKey?: string): void {
  const local = chatWindowState(invokingChatWindow());
  const unchanged = local?.workspace?.path === path && local.workspace.projectKey === projectKey;
  if (local) local.workspace = { path, projectKey };
  if (!local || local === chatWindowState()) {
    (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath = path;
    setCurrentProjectKey(projectKey);
  }
  if (unchanged) return;
  const payload = pluginWorkspaceInfo(path, projectKey);
  broadcastPluginPanelEvent("workspace:changed", payload);
  plugins.broadcastEvent("workspace:changed", [payload]);
  // The group snapshot starts cold, so this first push can only carry the bare
  // workspace. Fetch the project's folders once and repeat it, so a plugin that
  // was already open sees them without waiting for the next switch; every later
  // switch finds the snapshot warm and broadcasts exactly once (ADR 0252).
  if (knownProjectGroups() === null) {
    void refreshProjectGroups(mainState.host).then((changed) => {
      if (!changed) return;
      const enriched = pluginWorkspaceInfo(currentWorkspacePath(), currentProjectKey());
      broadcastPluginPanelEvent("workspace:changed", enriched);
      plugins.broadcastEvent("workspace:changed", [enriched]);
    });
  }
}

function sendToRenderer(channel: string, payload: unknown) {
  applicationLifecycle?.traySessions.observeEvent(channel, payload);
  applicationLifecycle?.taskbarUnreadBadge.observeEvent(channel, payload);
  if (channel === IPC.event.pluginChanged) {
    applicationLifecycle?.applyNativeThemeSource({
      theme: applicationAppearanceState.appThemePreference,
    });
    foregroundCacheWarming.notePluginChanged(payload);
  }
  if (!IPC_WHITELIST.has(channel) && channel !== PLUGIN_REFERENCE_OFFER) return;
  const active = mainState.mainWindow;
  const navigationTarget = channel === IPC.event.sessionsChanged ? invokingChatWindow() ?? active : active;
  if (sharedWindowEvents.has(channel)) {
    for (const window of chatWindows()) {
      if (window === active) continue;
      // 会话列表需要同步，但项目切换和导航意图只交给操作窗口。
      const data = window !== navigationTarget && channel === IPC.event.sessionsChanged
        ? { ...payload as object, projectPath: undefined, selectSessionId: undefined } : payload;
      sendToLiveRenderer(window, channel, data);
    }
  } else {
    const session = payload && typeof payload === "object" && "sessionId" in payload ? payload.sessionId : null;
    const target = (viewEvents.has(channel) ? invokingChatWindow() : undefined)
      ?? (typeof session === "string" ? windowViewingSession(session) : null);
    if (target && target !== active && sendToLiveRenderer(target, channel, payload)) {
      plugins.publishIpcEvent(channel, payload);
      return;
    }
  }
  const data = navigationTarget === active ? payload : { ...payload as object, projectPath: undefined, selectSessionId: undefined };
  if (!sendToLiveRenderer(active, channel, data)) plugins.publishIpcEvent(channel, payload);
}

installInsecureEndpointNotice(sendToRenderer);

const temporaryWorkspaceRuntime = createTemporaryWorkspaceRuntime({
  onPending: (workspacePath) =>
    sendToRenderer(IPC.event.temporaryWorkspacePending, { workspacePath }),
  log: (message, data) => logger.app("diagnostics", "warn", message, { data }),
});
if (initialTemporaryWorkspace) {
  temporaryWorkspaceRuntime.enqueueFromCommandLine([
    "this-is-a-agent",
    "--temporary-workspace",
    initialTemporaryWorkspace,
  ]);
}

applicationLifecycle = createApplicationLifecycle({
  getRunningSessionIds: () => activeTurns.keys(),
  state: mainState,
  appState: applicationLifecycleState,
  appearanceState: applicationAppearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth: WINDOW_MIN_WIDTH,
  windowMinHeight: WINDOW_MIN_HEIGHT,
  windowBoundsSettleMs: WINDOW_BOUNDS_SETTLE_MS,
  workPanelNativeResizeSettleMs: WORK_PANEL_NATIVE_RESIZE_SETTLE_MS,
  chatResizeSettleMs: WORK_PANEL_CHAT_RESIZE_SETTLE_MS,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher: showPluginLauncherForLifecycle,
  askCloseBehavior: askCloseBehaviorForLifecycle,
  applyCloseBehavior: applyCloseBehaviorForLifecycle,
  browserHost,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes: () => updater.refreshReleaseNotes(),
  applyPluginLauncherShortcut: applyPluginLauncherShortcutForLifecycle,
  applyToggleWindowShortcut: applyToggleWindowShortcutForLifecycle,
  broadcastPluginPanelEvent,
  getHost,
});
const {
  applyDevelopmentBranding,
  hasVisibleWindow,
  restoreMainWindow,
  toggleMainWindow,
  createTray,
  applyAppearanceIcon,
  markMenuRendererReady,
  ensureWindow,
  revealMainWindowForUserAction,
  dispatchApplicationMenuCommand,
  executeNativeMenuAction,
  dispatchNativeMenuAction,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  disposePowerSaveBlockers,
  applyApplicationMenuSettings,
  applyAppThemePreference,
  broadcastAppearance,
  flushPendingApplicationMenuCommands,
} = applicationLifecycle;

wirePluginThemeRuntimeServices({
  plugins, getHost,
  appearance: applicationAppearanceState,
  sendToRenderer,
  applyAppThemePreference,
  broadcastAppearance,
});

closeBehaviorRuntime = createCloseBehaviorRuntime({
  state: mainState,
  dataDir,
  getLocale: () => mainState.updaterLocale,
  createTray,
  logger,
});
const {
  applyCloseBehavior,
  confirmQuitDialog,
  respondClosePrompt,
  markLifecycleDialogRendererReady,
  respondLifecycleDialog,
} = closeBehaviorRuntime;

const createdLauncher = createLauncher({
  state: mainState,
  launcherState,
  appState: applicationLifecycleState,
  logger,
  safeOpenExternal,
  toggleMainWindow,
  dataDir,
});
launcherRuntime = createdLauncher;
const {
  prewarmPluginLauncher,
  togglePluginLauncher,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
} = createdLauncher;

/** sessionId → open host turn id, for turn bookkeeping across agent events. */
const activeTurns = new Map<string, string>();
plugins.taskContinuations = new PluginTasks({
  dataDir,
  enabled: (id, project) => !mainState.quitting && !!mainState.agentHostBridge && !!getHost() &&
    !!plugins.getLoaded(id)?.child && pluginActiveInProject(id, project || null),
  busy: id => activeTurns.has(id),
  session: async id => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    return (await host.call<{ session?: import("@pi-desktop/shared").SessionSummary }>("session.get", {
      id, messageLimit: 1, contentLimit: 1,
    })).session;
  },
  check: (id, sessionId, keys, canReport, reason) => plugins.checkPluginTasks(id, sessionId, keys, canReport, reason),
  reported: (id, sessionId, keys) => plugins.confirmPluginTasks(id, sessionId, keys),
  deliver: async delivery => mainState.agentHostBridge?.startPluginContinuation(delivery),
  warn: message => logger.app("plugin", "warn", message),
});
persistenceOutbox.setOnMessagePersisted((sessionId, { turnId, message }) => {
  if (turnId && message && typeof message === "object" && "role" in message && message.role === "user" &&
      "steering" in message && message.steering && "createdAt" in message && typeof message.createdAt === "string") {
    plugins.taskContinuations?.steer(sessionId, turnId, Date.parse(message.createdAt));
  }
});
/** Host-verified completion turns whose first settled reply may be silent. */
const completionNoticeTurns = new Set<string>();
/** Plan submission turns end without a task-complete notification. */
const planSubmissionTurnIds = new Set<string>();
/** sessionId → host execution id for an approved plan currently dispatched. */
const approvedExecutionIdsBySession = new Map<string, string>();
/** executionId → durable execution turn identity. */
const approvedExecutionTurns = new Map<
  string,
  { sessionId: string; turnId: string }
>();
/** Claimed executions remain tracked even before their durable turn exists. */
const claimedExecutionSessions = new Map<string, string>();
/** Click/start deduplication for approved plan execution. */
const dispatchingApprovedExecutions = new Set<string>();
const startedApprovedExecutions = new Set<string>();
const finishedApprovedExecutions = new Set<string>();
const pendingExecutionFinishes = new Map<
  string,
  { status: PlanExecutionFinishStatus; errorCode?: string }
>();
const inFlightExecutionFinishes = new Set<string>();
const scheduledRunsBySession = new Map<string, string>();
/** Preserve tool metadata until the result is persisted at tool_end. Subagent
 * calls also carry their attribution, which is what lets a permission request
 * name the delegate that asked (ADR 0062). */
const activeToolCalls = new Map<
  string,
  {
    toolName: string;
    args: unknown;
    createdAt: string;
    turnId?: string;
    parentToolCallId?: string;
    agentName?: string;
  }
>();

const sessionCoordination = createSessionCoordination({
  activeTurns,
  getMainWindow,
  getViewingSessionId: () => chatWindowState()?.notificationViewingSessionId ?? null,
  onSessionActivity: (sessionId) => {
    void noteSessionStorageActivity(dataDir, sessionId).catch((error) => {
      logger.app("session", "warn", "scratch activity checkpoint failed", { sessionId, data: String(error) });
    });
  },
  /**
   * Plugin surfaces follow turn starts from here, so a selected session that
   * begins running is reported with the durable turn id instead of being
   * inferred from the previous turn's end.
   */
  onTurnStarted: (sessionId: string, turnId: string) => {
    foregroundCacheWarming.noteTurnStarted(sessionId);
    pluginServices.pluginSession.noteTurnStarted(sessionId, turnId);
    // A new turn owns the composer now, so a suggestion about the previous one
    // stops being shown and stops being showable (ADR 0333).
    pluginServices.composerSuggestion.noteTurnStarted(sessionId, turnId);
    pluginServices.announceObservedSession("session:turnStarted", { sessionId, turnId });
  },
});
const {
  activeTurnUsages,
  acquireSessionOperation,
  addActiveTurnUsage,
  activeToolCallKey,
  planSubmissionTurnKey,
  recordTurnStart,
  lockAbortReason,
  isTurnDispatchable,
  isSessionBusy,
  isStaleTerminalEvent,
} = sessionCoordination;

const sessionConfiguration = createSessionConfigurationQueue({
  getHost,
  isTurnActive: (sessionId) => activeTurns.has(sessionId),
  resolveModeSnapshot: (mode) => modeServices.catalog.snapshotFor(mode),
  onChanged: (sessionId, session, applied) => {
    if (session && applied) {
      void getSidecar()?.call("agent.invalidateCacheWarming", { sessionId }).catch(() => undefined);
    }
    if (session && applied && (applied.providerId !== undefined || applied.modelId !== undefined || applied.thinkingLevel !== undefined)) {
      plugins.broadcastEvent("session:modelChanged", [{
        sessionId,
        modelKey: session.providerId && session.modelId ? `${session.providerId}/${session.modelId}` : null,
        thinkingLevel: session.thinkingLevel,
      }]);
    }
    sendToRenderer(IPC.event.sessionsChanged, { reason: "session.configuration" });
    plugins.publishDesktopEvent({ sessionId, kind: "session.changed", payload: { reason: applied ? "configured" : "configuration-pending" } });
    if (!sessionConfiguration.hasPending(sessionId)) mainState.agentHostBridge?.agentHost.kick(sessionId);
  },
  log: (message, data) => logger.app("session", "warn", message, { data }),
});

/**
 * Applies a close-behavior choice. The tray icon is owned by D216 and stays
 * resident on every platform, so switching to "quit" must not destroy it —
 * minimize-to-tray still needs it to bring the window back.
 */
let runtimeLifecycle: ReturnType<typeof createRuntimeLifecycle> | null = null;
const superviseRestart = (kind: "host" | "sidecar"): Promise<void> => {
  if (!runtimeLifecycle) {
    return Promise.reject(new Error("runtime lifecycle is not initialized"));
  }
  return runtimeLifecycle.superviseRestart(kind);
};

const planUiProbe = createPlanUiProbe({
  getHost,
  getSidecar,
  logger,
});

let emitAgentEvent: (envelope: AgentEventEnvelope) => void = () => undefined;

const sessionCollaboration = createSessionCollaborationService({
  getHost,
  getSidecar,
  getBridge: () => mainState.agentHostBridge,
  getActiveTurn: (sessionId) => activeTurns.get(sessionId),
  flushTranscript: async (sessionId) =>
    await persistenceOutbox.flushWithin(getHost, 2_000, sessionId) && persistenceOutbox.size(sessionId) === 0,
  isPluginLoaded: (pluginId) => plugins.listLoaded().some((plugin) => plugin.manifest.id === pluginId),
  isQuitting: () => mainState.quitting,
  onChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "session.collaboration" }),
  log: (message, data) => logger.app("runtime", "warn", message, { data }),
});

const onBackgroundWorkDrained = (sessionId: string) => {
  void mainState.agentHostBridge?.requests.reconcile(sessionId);
  void planRuntime.reconcileScheduledRun(sessionId);
  void modeServices.runs.resumeIfDeferred(sessionId);
};
const continuationServices = createAsyncContinuationServices({
  getHost, getSidecar, acquireSessionOperation,
  onRecoveredTask: (sessionId, message) => sendToRenderer(IPC.event.agentMessage, { sessionId, turnId: message.turnId, ts: Date.now(), event: { type: "message_end", message } }),
  onChanged: (sessionId, subagents) => sendToRenderer(IPC.event.subagentsChanged, { sessionId, subagents }),
  start: async (sessionId, origin) => mainState.agentHostBridge
    ? mainState.agentHostBridge.startBackgroundContinuation(sessionId, origin)
    : Promise.reject(new Error("Agent Host unavailable")),
  isQuitting: () => mainState.quitting,
  log: (message, error) => logger.app("session", "warn", message, { data: String(error) }),
  sendToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  shouldNotifySession: (sessionId) => sessionCoordination.shouldCreateTaskNotification(sessionId),
  notifyPaused: (sessionId, content) => {
    const message = { id: crypto.randomUUID(), role: "system" as const, content, createdAt: new Date().toISOString() };
    emitAgentEvent({ sessionId, ts: Date.now(), event: { type: "message_end", message } });
    void persistenceOutbox.enqueue({ key: `message:${sessionId}:${message.id}`, sessionId, message }, getHost)
      .catch(error => logger.app("persistence", "warn", "后台任务暂停通知保存失败", { sessionId, data: String(error) }));
  },
  getLocale: () => mainState.updaterLocale,
  onSessionDrained: onBackgroundWorkDrained,
});
const { circuitBreaker: continuationCircuitBreaker, hasPendingBackgroundWork, backgroundContinuations, subagentContinuations } = continuationServices;

const modeServices = createModeServices({
  getHost,
  getAgentHostBridge: () => mainState.agentHostBridge,
  getSidecar,
  logger,
  isQuitting: () => mainState.quitting,
  hasPendingBackgroundWork,
});

const planRuntime = createPlanRuntime({
  runtimeState,
  planState: planRuntimeState,
  logger,
  sendToRenderer,
  coordination: sessionCoordination,
  scheduledRunsBySession,
  activeToolCalls,
  planSubmissionTurnIds,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  approvedExecutionTurns,
  startedApprovedExecutions,
  finishedApprovedExecutions,
  dispatchingApprovedExecutions,
  inFlightExecutionFinishes,
  pendingExecutionFinishes,
  announceTurnEnded,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
  persistInterruptionMessage: (sessionId, turnId, message) =>
    eventPersistence.persistInterruptionMessage(sessionId, turnId, message),
  acquireSessionOperation,
  resolveAgentRuntimeLaunch,
  isQuitting: () => mainState.quitting,
  sessionConfiguration,
  onTurnSettled: async (sessionId, turnId) => {
    try {
      await sessionCollaboration.settle(sessionId, turnId);
    } finally {
      backgroundContinuations.wake();
      subagentContinuations.wake();
    }
  },
  onTurnEnded: (sessionId, turnId, end) => modeServices.runs.settleTurn(sessionId, turnId, end),
  onTurnStarted: (sessionId, turnId) => expertServices?.instances.markTurnStarted(sessionId, turnId),
  onTurnFinalized: (sessionId, turnId) => expertServices?.instances.markTurnEnded(sessionId, turnId),
  hasPendingBackgroundWork,
  settleTranscript: sessionId => persistenceOutbox.settleSession(sessionId, getHost),
});
const {
  finishTurn,
  finishApprovedExecution,
  dispatchApprovedPlan,
  drainApprovedPlanExecutions,
  dispatchExecutionForProposal,
} = planRuntime;

const eventPersistence = createEventPersistence({
  runtimeState,
  steeringReplies,
  completionNoticeTurns,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  approvedExecutionIdsBySession,
  approvedExecutionTurns,
  pendingExecutionFinishes,
  planSubmissionTurnIds,
  planSubmissionTurnKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage,
  logger,
  finishTurn,
  isStaleTerminalEvent,
  transcriptRewrite: sessionCoordination,
  finishApprovedExecution,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
});
const { persistAgentEvent } = eventPersistence;

const subagentSnapshots = new SubagentSnapshotStore({
  dataDir,
  sessionAuthority: createSubagentSessionAuthority(dataDir, getHost),
});

const computerCursorOverlay = createComputerCursorOverlay({
  log: (message, data) => logger.app("runtime", "warn", message, data),
});
function publishComputerGrant(grant: ComputerGrantView | null): void {
  sendToRenderer(IPC.event.computerGrantChanged, { grant });
  if (!grant || grant.state !== "active") computerCursorOverlay.close();
}

let expertServices: ExpertServices | undefined;
const sidecarRuntime = createSidecarRuntime({
  computerCursorOverlay,
  publishComputerGrant,
  observeBackgroundResult: backgroundContinuations.observe,
  subagentContinuations,
  runtimeState,
  taskTranscript: sessionCoordination.taskTranscript,
  subagentSnapshots,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  readPluginModelContext: pluginServices.readPluginModelContext,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  skillScopes: createdSessionLaunchRuntime.skillScopes,
  refreshSubagentModels: createdSessionLaunchRuntime.refreshSubagentModels,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  getExpertServices: () => expertServices,
});
emitAgentEvent = sidecarRuntime.emitAgentEvent;
expertServices = createExpertServices({
  plugins, getHost, pluginActiveInProject, emitAgentEvent, logger, dataDir,
  onExpertsChanged: (payload) => sendToRenderer(IPC.event.expertsChanged, payload),
});
pluginServices.setExpertHooks({ handleStateCall: expertServices.handleStateBrokerCall, onPluginUnload: (pluginId) => { void expertServices?.instances.evictPlugin(pluginId); } });
const { startSidecar } = sidecarRuntime;
sessionCoordination.taskTranscript.setPublisher(async (sessionId, turnId, message, echo, taskFinalMessage) => {
  if (echo) emitAgentEvent({
    sessionId, turnId, ts: Date.now(),
    event: { type: "message_end", message, taskSummary: true, taskFinalMessage },
  });
  try {
    await persistenceOutbox.enqueue({ key: `message:${sessionId}:${message.id}`, sessionId, turnId, message }, getHost);
  } catch (error) {
    logger.app("persistence", "warn", "task summary enqueue failed", { sessionId, data: String(error) });
    throw error;
  }
});

const { startHost } = createHostRuntime({
  onArtifactsChanged: pluginServices.announceArtifactsChanged,
  onBackgroundTasksChanged: backgroundContinuations.wake,
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  expertServices,
  pluginActiveInProject,
  sendToRenderer,
  settleModeReturn: (sessionId, run) => modeServices.runs.settleReturn(sessionId, run),
  emitAgentEvent,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  ensureSystemProxyRelay,
});

runtimeLifecycle = createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar: async () => {
    await startSidecar();
    foregroundCacheWarming.sync();
  },
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting: () => mainState.quitting,
  getDisplayLocale: () => applicationAppearanceState.updaterLocale,
});
const { bootHostStatus, bootBackends, observePower, ensurePromptRuntime } = runtimeLifecycle;

let localAppsCatalog: LocalAppCatalog | null = null;
const localAppsReady = createDefaultLocalAppDeps().then((deps) => {
  const catalog = createLocalAppCatalog(deps);
  localAppsCatalog = catalog;
  void catalog.refresh().catch(() => undefined);
  return catalog;
});
const localApps: LocalAppCatalog = {
  list: async () => (await localAppsReady).list(),
  refresh: async () => (await localAppsReady).refresh(),
  launch: async (appId) => (await localAppsReady).launch(appId),
  isScanning: () => localAppsCatalog?.isScanning() ?? true,
  diagnostics: () => localAppsCatalog?.diagnostics() ?? [],
};

function registerIpc() {
  ipcMain.handle(OPEN_CHAT_WINDOW, (event, sessionId?: unknown, detached?: unknown) => {
    const source = BrowserWindow.fromWebContents(event.sender);
    if (!source || !isChatWindow(source) || source.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) return;
    return applicationLifecycle!.openChatWindow(source, typeof sessionId === "string" ? sessionId : undefined, detached === true);
  });
  const senderState = () => chatWindowState(invokingChatWindow());
  return registerIpcHandlers({
    publishComputerGrant,
    modeServices,
    traySessions: applicationLifecycle!.traySessions,
    taskbarUnreadBadge: applicationLifecycle!.taskbarUnreadBadge,
    ipcMain,
    getMainWindow: () => invokingChatWindow() ?? getMainWindow(),
    takeTemporaryWorkspaces: () => temporaryWorkspaceRuntime.takePending(),
    getHost,
    getSidecar,
    prepareLocalPrompt: async (sessionId) => {
      // 等 Host 恢复期间 Sidecar 也可能退出，恢复后再取当前会话的清理凭证。
      await ensurePromptRuntime(sessionId);
      const cleanup = sidecarRuntime.crashedTurnCleanup(sessionId);
      if (cleanup) {
        await cleanup;
        await ensurePromptRuntime(sessionId);
      }
    },
    getAgentHostBridge: () => mainState.agentHostBridge,
    getBackendRouter: () => startupState.backendRouter,
    getNotificationViewingSessionId: () => chatWindowState()?.notificationViewingSessionId ?? null,
    setNotificationViewingSessionId: (sessionId: string | null) => {
      const local = senderState();
      if (local) local.notificationViewingSessionId = sessionId;
    },
    setCacheWarmingViewingSession: (id) => {
      const local = senderState();
      if (local) local.warmingSessionId = id;
      if (local === chatWindowState()) foregroundCacheWarming.setViewingSession(id);
    },
    /** The shell reports the session on screen; plugin surfaces read it. */
    setActivePluginSession: (next) => {
      const local = senderState();
      if (local) {
        if (local.pluginSession?.sessionId !== next?.sessionId || local.pluginSession?.projectPath !== next?.projectPath) {
          local.pluginRevision++;
        }
        local.pluginSession = next;
      }
      if (local === chatWindowState()) pluginServices.pluginSession.setActiveSession(next);
    },
    /** The shell answers a composer suggestion through the same invoke list. */
    settleComposerSuggestion: (answer: ComposerSuggestionAnswer) =>
      pluginServices.composerSuggestion.settle(answer),
    settleComposerReferences: pluginServices.composerReferences.settle,
    dropPluginFile: pluginServices.dropPluginFile,
    getPluginLauncherWindow: () => mainState.pluginLauncherWindow,
    togglePluginLauncher,
    /** Same delivery path as the application menu, so readiness and focus are
     * handled once instead of by the launcher IPC. */
    openPluginMarket: () => dispatchApplicationMenuCommand("openPluginMarket"),
    safeOpenExternal,
    updater,
    dataDir,
    activeTurns,
    isSessionBusy: (sessionId: string) => isSessionBusy(sessionId) || sessionConfiguration.hasPending(sessionId),
    completionNoticeTurns,
    getTurnFinalization: (id: string, turn: string) => sessionCoordination.turnFinalizations.get(sessionCoordination.planSubmissionTurnKey(id, turn)),
    isTurnDispatchable,
    sessionProjects,
    skillScopes: createdSessionLaunchRuntime.skillScopes,
    persistenceOutbox,
    subagentSnapshots,
    logger,
    plugins,
    localApps,
    speech,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    sessionConfiguration,
    beginTranscriptRewrite: eventPersistence.beginTranscriptRewrite,
    forgetTranscriptRewriteHistory: sessionCoordination.forgetTranscriptRewriteHistory,
    recordTurnStart,
    observePersistedUserMessage,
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
    applyTemporaryWorkspaceContextMenu: temporaryWorkspaceRuntime.applyContextMenu,
    applyForegroundCacheWarming: foregroundCacheWarming.applySettings,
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
    pluginActiveInProject,
    getWorkPanelReservationWidth: () => senderState()?.requestedWorkPanelReservation ?? 0,
    setWorkPanelReservationWidth: (width: number) => {
      const local = senderState();
      if (local) local.requestedWorkPanelReservation = width;
    },
    setWorkPanelReservation: (state: WorkPanelReservationState) => {
      const local = senderState();
      if (local) local.workPanelReservation = state;
    },
    getWorkPanelChatWidthSetter: () => senderState()?.setWorkPanelChatWidthForWindow ?? null,
    applyCloseBehavior,
    getCloseBehavior: () => mainState.closeBehavior,
    respondClosePrompt,
    isMacosWindowTranslucent: () => mainState.macosWindowTranslucency,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    executeNativeMenuAction,
    scheduledRunsBySession,
    continuationCircuitBreaker, subagentContinuations,
    onBackgroundWorkDrained,
    isQuitting: () => mainState.quitting,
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
    resolveSessionModel: createdSessionLaunchRuntime.resolveSessionModel,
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
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale: () => mainState.updaterLocale,
    getPluginPanelTheme: () => mainState.pluginPanelTheme,
    isDeveloperMode: () => mainState.developerMode,
    sendToRenderer,
    expertServices,
  });
}

// Default hardening for every web contents Electron creates.
app.on("web-contents-created", (_event, contents) => {
  const send = contents.send.bind(contents);
  contents.send = (channel: string, ...args: unknown[]) => {
    if (contents === mainState.mainWindow?.webContents) plugins.publishIpcEvent(channel, ...args);
    send(channel, ...args);
  };
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => { event.preventDefault(); });
});

app.on("browser-window-created", (_event, window) => {
  queueMicrotask(() => {
    const local = chatWindowState(window);
    if (!local) return;
    foregroundCacheWarming.observeWindow(window);
    window.on("focus", () => {
      foregroundCacheWarming.setViewingSession(local.warmingSessionId);
      pluginServices.pluginSession.setActiveSession(local.pluginSession);
      if (local.workspace) {
        (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath = local.workspace.path;
        setCurrentProjectKey(local.workspace.projectKey);
      }
    });
  });
});
void app.whenReady().then(() => {
  foregroundCacheWarming.observePowerMonitor(powerMonitor);
  observePower(powerMonitor);
});

app.once("will-quit", () => { void expertServices?.dispose(); });
const goalResumptions = createGoalResumptions({
  getHost,
  startContinuation: modeServices.runs.resumeGoalContinuation,
  report: (error) => logger.app("runtime", "warn", "goal resumption failed", { data: String(error) }),
  isQuitting: () => mainState.quitting,
});

registerApplicationStartup({
  queuedSteeringJournal,
  hasPendingTranscriptMessage: (sessionId, messageId) => persistenceOutbox.hasPendingMessage(sessionId, messageId),
  isQuitting: () => mainState.quitting,
  hasSingleInstanceLock,
  state: startupState,
  dataDir,
  logger,
  updater,
  modelsDevCatalog,
  plugins,
  isSessionBusy: (sessionId) => isSessionBusy(sessionId) || sessionConfiguration.hasPending(sessionId),
  prepareSessionForTurn: async (sessionId) => {
    if (!activeTurns.has(sessionId)) await sessionConfiguration.flush(sessionId);
  },
  getHost,
  getMainWindow,
  sendToRenderer,
  applyDevelopmentBranding,
  createTray,
  dispatchApplicationMenuCommand,
  dispatchNativeMenuAction,
  prewarmPluginLauncher,
  prewarmBuiltinViews: () => prewarmBuiltinViews(plugins, pluginViews, id => pluginActiveInProject(id, currentWorkspacePath()), mainState),
  registerIpc,
  bootBackends,
  planUiProbe,
  resumeDueGoals: goalResumptions.tick,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  applyTemporaryWorkspaceContextMenu: (settings) =>
    temporaryWorkspaceRuntime.applyContextMenu(settings).catch((error) => {
      logger.app("diagnostics", "warn", "Temporary workspace context menu refresh failed", {
        data: String(error),
      });
    }),
  applyForegroundCacheWarming: foregroundCacheWarming.applySettings,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  ensureWindow,
  revealMainWindow: revealMainWindowForUserAction,
  bootHostStatus,
  flushPendingApplicationMenuCommands,
  invokeSessionCollaboration: sessionCollaboration.invoke,
  onSessionQueueChange: () => {
    void sessionCollaboration.drain().catch((error: unknown) => {
      logger.app("runtime", "warn", "session callback drain failed", { data: String(error) });
    });
  },
});

registerShutdownHandlers({
  hasSingleInstanceLock,
  state: shutdownState,
  requiresQuitConfirmationForFocus: () => {
    if (process.platform !== "win32") return false;
    const focused = BrowserWindow.getFocusedWindow();
    return focused !== null && focused !== getMainWindow();
  },
  hasActiveSessionWork: () =>
    activeTurns.size > 0 ||
    sessionCoordination.turnFinalizations.size > 0 ||
    sessionCoordination.sessionOperationTails.size > 0 ||
    plugins.hasVoiceRecording() ||
    scheduledRunsBySession.size > 0 ||
    claimedExecutionSessions.size > 0 ||
    subagentContinuations.hasOutstandingWork(),
  getHost,
  getSidecar,
  getMcpControl: () => mainState.mcpControl,
  activeTurns,
  persistenceOutbox,
  closeSubagentSnapshots: () => subagentSnapshots.closeOwner(),
  flushTaskSummaries: () => sessionCoordination.taskTranscript.flush(),
  inflightCheckpointer,
  flushEventPersistence: eventPersistence.flush,
  pluginPanels,
  plugins, userMcp,
  mcpOAuth,
  browserHost,
  pluginViews,
  composerSuggestion: pluginServices.composerSuggestion,
  updater,
  logger,
  confirmQuitDialog,
  disposePowerSaveBlockers,
  disposeSystemProxyRelay,
  disposeContinuations: () => { mainState.agentHostBridge?.requests.dispose(); continuationServices.dispose(); },
});

registerApplicationActivation({
  restoreMainWindow,
  isQuitting: () => mainState.quitting,
  isApplicationBooted: () => applicationLifecycleState.applicationBooted,
  hasVisibleWindow,
  onTemporaryWorkspaceLaunch: (commandLine, additionalData) =>
    temporaryWorkspaceRuntime.enqueueFromCommandLine(commandLine, additionalData),
});

onMacTemporaryWorkspaceLaunch((workspacePath) => {
  temporaryWorkspaceRuntime.enqueueFromCommandLine([], { temporaryWorkspacePath: workspacePath });
  restoreMainWindow();
});
