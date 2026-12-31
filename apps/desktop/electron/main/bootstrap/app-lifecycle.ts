import {
  app, BrowserWindow, Menu, nativeImage, nativeTheme, powerSaveBlocker, screen, Tray,
  type MenuItemConstructorOptions,
} from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  APP_MENU_COMMANDS,
  APP_NAME,
  IPC,
  isThemeColorScheme,
  traySessionTitle,
  migrateKeybindingOverrides,
  resolveFontScale,
  type AppMenuCommand,
  type AppSettings,
  type CloseBehavior,
  type KeybindingOverrides,
  type NativeMenuAction,
} from "@pi-desktop/shared";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import { installApplicationMenu } from "../application-menu";
import { createTraySessions } from "../tray-sessions";
import { createTaskbarUnreadBadge } from "../taskbar-unread-badge";
import { createRendererStallRecovery } from "./renderer-stall";
import { createWindow, type WindowLifecycleDependencies, type WindowLifecycleState } from "./window";
import { chatWindows, chatWindowState, invokingChatWindow, windowViewingSession } from "./chat-windows";
import { windowToggleAction } from "./window-visibility";
import type { BrowserHost } from "../browser-host";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import type { PluginViewHost } from "../plugin-view-host";
import type { HostProcess } from "../host-process";
import { syncPluginDisplayLocale } from "../plugin-display-locale";
import { createPowerSaveBlockerController } from "../keep-awake";
import type { PluginAppearance } from "../../shared/plugin-panel-chrome";
import { defaultAppIconPath, readAppearanceIconPath } from "../appearance-media";
import { resolveAppearance as resolveAppearanceTokens } from "../../../shared/appearance-palette";
import { resolvePluginAppearance } from "../plugin-appearance";

export type ApplicationLifecycleState = {
  windowCreationPromise: Promise<void> | null;
  applicationBooted: boolean;
  pendingApplicationMenuCommands: AppMenuCommand[];
  appliedMenuSettings: string | null;
  repairRemoteCredentials?: () => Promise<void>;
};

export type ApplicationAppearanceState = {
  updaterLocale: string;
  pluginPanelTheme: "light" | "dark";
  appThemePreference: string;
  /** Appearance type scale the app is painting (D343 / ADR 0180). */
  fontScale: number;
  broadcastAppearanceSignature: string;
  customAppearance?: Pick<AppSettings, "appearance" | "fontFamily">;
};

export type ApplicationLifecycleDependencies = {
  state: WindowLifecycleState;
  appState: ApplicationLifecycleState;
  appearanceState: ApplicationAppearanceState;
  dataDir: string;
  isDevelopmentBuild: boolean;
  windowsAllowedToClose: WeakSet<BrowserWindow>;
  windowMinWidth: number;
  windowMinHeight: number;
  windowBoundsSettleMs: number;
  workPanelNativeResizeSettleMs: number;
  chatResizeSettleMs: number;
  sendToRenderer: (channel: string, payload: unknown) => void;
  safeOpenExternal: (rawUrl: unknown) => Promise<void>;
  showPluginLauncher: () => Promise<void>;
  askCloseBehavior: (window: BrowserWindow) => Promise<CloseBehavior | null>;
  applyCloseBehavior: (behavior: CloseBehavior) => void;
  browserHost: BrowserHost;
  pluginViews: PluginViewHost;
  plugins: PluginRuntime;
  logger: Pick<Logger, "app">;
  refreshReleaseNotes: () => void;
  applyPluginLauncherShortcut: (keybindings?: KeybindingOverrides) => void;
  applyToggleWindowShortcut: (keybindings?: KeybindingOverrides) => void;
  broadcastPluginPanelEvent: (event: string, payload: unknown) => void;
  getHost: () => HostProcess | null;
  getRunningSessionIds: () => Iterable<string>;
};

export function createApplicationLifecycle({
  state,
  appState,
  appearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth,
  windowMinHeight,
  windowBoundsSettleMs,
  workPanelNativeResizeSettleMs,
  chatResizeSettleMs,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher,
  askCloseBehavior,
  applyCloseBehavior,
  browserHost,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  broadcastPluginPanelEvent,
  getHost,
  getRunningSessionIds,
}: ApplicationLifecycleDependencies) {
  const getLocale = () => appearanceState.updaterLocale || app.getLocale();
  const recovery = createRendererStallRecovery(logger, getLocale, getRunningSessionIds);
  const traySessions = createTraySessions({
    getHost,
    getRunningSessionIds,
    isQuitting: () => state.quitting,
    onChanged: () => updateTrayMenu(),
    logger,
  });
  const taskbarUnreadBadge = createTaskbarUnreadBadge({
    getHost,
    getMainWindow: () => state.mainWindow,
    isQuitting: () => state.quitting,
    logger,
  });
  let trayActivationGeneration = 0;
  let trayIconSizePx = 0;

  function customIconPath(): string | null {
    return readAppearanceIconPath(dataDir);
  }

  function applyDevelopmentBranding() {
    if (process.platform !== "darwin" || !app.dock) return;
    const iconPath = customIconPath() ?? (isDevelopmentBuild ? defaultAppIconPath() : null);
    if (!iconPath) return;
    const icon = nativeImage.createFromPath(iconPath);
    if (!icon.isEmpty()) app.dock.setIcon(icon);
  }

  function trayIconPath() {
    const resourceRoot = app.isPackaged
      ? process.resourcesPath
      : join(app.getAppPath(), "build");
    const candidates =
      process.platform === "darwin"
        ? [join(resourceRoot, "tray-icon-mac.png"), join(resourceRoot, "tray-icon.png")]
        : [join(resourceRoot, "tray-icon.png")];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }

  function applyAppearanceIcon(path: string | null): void {
    if (state.tray) {
      const trayPath = path ?? trayIconPath();
      const source = trayPath && nativeImage.createFromPath(trayPath);
      if (source && !source.isEmpty()) {
        const size = trayIconSize();
        const trayIcon = source.resize(size);
        if (process.platform === "darwin" && !path) trayIcon.setTemplateImage(true);
        state.tray.setImage(trayIcon);
        trayIconSizePx = size.width;
      }
    }
    const appIconPath = path ?? defaultAppIconPath();
    if (!appIconPath) return;
    const appIcon = nativeImage.createFromPath(appIconPath);
    if (appIcon.isEmpty()) return;
    if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.setIcon(appIcon);
    if (process.platform === "darwin" && app.dock) app.dock.setIcon(appIcon);
  }

  /**
   * Tray icon size in physical pixels. Windows renders the tray at the
   * primary display's DPI, so a fixed 16px bitmap gets stretched blurry at
   * high display scaling; resize the source to the physical size instead
   * (issue #2784). macOS status items and Linux status notifiers take a
   * logical size, so they keep the fixed px below.
   */
  function trayIconSize() {
    if (process.platform === "darwin") return { width: 18, height: 18 };
    if (process.platform !== "win32") return { width: 16, height: 16 };
    const factor = screen.getPrimaryDisplay().scaleFactor;
    const size = Math.max(16, Math.round(16 * factor));
    return { width: size, height: size };
  }

  function hasVisibleWindow(): boolean {
    return BrowserWindow.getAllWindows().some(
      (window) => !window.isDestroyed() && window.isVisible(),
    );
  }

  function restoreMainWindow() {
    void ensureWindow()
      .then(() => {
        const window = state.mainWindow;
        if (!window || window.isDestroyed()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      })
      .catch((error) => {
      logger.app("diagnostics", "error", "tray restore failed", {
          data: String(error),
        });
      });
  }

  async function activateTraySession(sessionId: string | null) {
    const generation = ++trayActivationGeneration;
    await ensureWindow();
    const window = (sessionId && windowViewingSession(sessionId)) || state.mainWindow;
    if (!window || window.isDestroyed() || !(await waitForMenuRenderer(window))) return;
    if (generation !== trayActivationGeneration) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (sessionId) await traySessions.refresh();
    if (
      generation !== trayActivationGeneration ||
      window !== state.mainWindow ||
      window.isDestroyed()
    ) return;
    if (sessionId && !traySessions.canActivate(sessionId)) return;
    sendToRenderer(IPC.event.traySessionActivated, { sessionId });
  }

  function dispatchTrayActivation(sessionId: string | null) {
    void activateTraySession(sessionId).catch((error) => {
      logger.app("diagnostics", "error", "tray session activation failed", {
        data: String(error),
      });
    });
  }

  /**
   * One press of the merged window shortcut (D438): hide the window the user is
   * looking at, otherwise bring it back. Hiding is `Window.hide()` and never
   * the close path, so it raises no close-behaviour prompt, destroys no window,
   * and quits nothing — the tray (or the same key again) is the way back.
   */
  function toggleMainWindow() {
    const window = state.mainWindow;
    if (window && !window.isDestroyed() && windowToggleAction(window) === "hide") {
      window.hide();
      return;
    }
    restoreMainWindow();
  }

  function updateTrayMenu(locale = getLocale()) {
    if (!state.tray) return;
    const catalog = catalogs[resolveLocale(locale)];
    const labels = catalog.tray;
    const template: MenuItemConstructorOptions[] = [{ label: labels.open, click: restoreMainWindow }];
    for (const group of traySessions.getGroups()) {
      template.push({ type: "separator" }, { label: labels[group.kind], enabled: false });
      for (const session of group.sessions) {
        const title = traySessionTitle(session.title, catalog.chat.untitledTask);
        template.push({
          label: process.platform === "darwin" ? title : title.replace(/&/g, "&&"),
          click: () => dispatchTrayActivation(session.id),
        });
      }
      if (group.hasMore) {
        template.push({ label: labels.viewMore, click: () => dispatchTrayActivation(null) });
      }
    }
    template.push(
      { type: "separator" },
      recovery.trayItem(catalog.rendererStall.recover, restoreMainWindow),
      { label: labels.quit, click: () => app.quit() },
    );
    state.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  function loadTraySource() {
    const custom = customIconPath();
    const iconPath = custom ?? trayIconPath();
    if (!iconPath) {
      logger.app("lifecycle", "warn", "tray icon missing", {
        data: { packaged: app.isPackaged, resourcesPath: process.resourcesPath },
      });
      return null;
    }

    const source = nativeImage.createFromPath(iconPath);
    if (source.isEmpty()) {
      logger.app("lifecycle", "warn", "tray icon could not be loaded", {
        data: { iconPath },
      });
      return null;
    }
    return { source, custom };
  }

  /**
   * Rebuild the tray bitmap when the primary display's scale changes at
   * runtime (user changes Windows display scaling, or the primary display
   * itself changes). Without this the shell keeps stretching the icon created
   * at startup scale (issue #2784). The size check makes repeated topology
   * events cheap no-ops while the effective size is unchanged.
   */
  function refreshTrayIconOnDpiChange() {
    const size = trayIconSize();
    if (!state.tray || size.width === trayIconSizePx) return;
    const image = loadTraySource();
    if (!image) return;
    const { source } = image;
    state.tray.setImage(source.resize(size));
    trayIconSizePx = size.width;
  }

  function createTray() {
    if (state.tray) return;
    const image = loadTraySource();
    if (!image) return;
    const { source, custom } = image;
    const size = trayIconSize();
    const icon = source.resize(size);
    if (process.platform === "darwin" && !custom) icon.setTemplateImage(true);

    state.tray = new Tray(icon);
    trayIconSizePx = size.width;
    state.tray.setToolTip(APP_NAME);
    // macOS single-click opens its attached menu without focusing/reading a conversation.
    // mouse-enter/move/leave replace the native NSStatusItem with a custom view,
    // which hides the menu-bar extra. Keep hover retry on Windows/Linux only.
    if (process.platform !== "darwin") {
      state.tray.on("click", restoreMainWindow);
      state.tray.on("mouse-enter", () => { void traySessions.refresh(); });
      state.tray.on("right-click", () => { void traySessions.refresh(); });
    }
    state.tray.on("double-click", restoreMainWindow);
    updateTrayMenu();
    void traySessions.refresh();
    void taskbarUnreadBadge.refresh();
    // Window is live here; force-paint any count learned before the BrowserWindow existed.
    taskbarUnreadBadge.replay();
    if (process.platform === "win32") {
      // Same topology events as the window minimum-size reconciliation: a
      // scale change fires display-metrics-changed, a primary-display switch
      // fires display-added/removed. The refresh no-ops when the size is
      // unchanged. The tray lives for the app lifetime, so no removal.
      screen.on("display-metrics-changed", refreshTrayIconOnDpiChange);
      screen.on("display-added", refreshTrayIconOnDpiChange);
      screen.on("display-removed", refreshTrayIconOnDpiChange);
    }
  }



  function resetMenuRendererReady(window: BrowserWindow) {
    const local = chatWindowState(window);
    if (!local) return;
    local.menuRendererReadyGate?.resolve();
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((ready) => {
      resolve = ready;
    });
    local.menuRendererReadyGate = {
      window,
      ready: false,
      promise,
      resolve,
    };
  }

  function markMenuRendererReady(window: BrowserWindow): boolean {
    const local = chatWindowState(window);
    const gate = local?.menuRendererReadyGate;
    if (!local || gate?.window !== window || window.isDestroyed()) return false;
    gate.ready = true;
    gate.resolve();
    if (local.initialSessionId) {
      window.webContents.send(IPC.event.traySessionActivated, { sessionId: local.initialSessionId });
      local.initialSessionId = undefined;
    }
    return true;
  }

  async function waitForMenuRenderer(window: BrowserWindow): Promise<boolean> {
    const gate = chatWindowState(window)?.menuRendererReadyGate;
    if (gate?.window !== window) return false;
    await gate.promise;
    return (
      chatWindowState(window)?.menuRendererReadyGate === gate &&
      gate.ready &&
      !window.isDestroyed() &&
      !window.webContents.isDestroyed()
    );
  }

  async function revealMainWindowForUserAction(): Promise<boolean> {
    await ensureWindow();
    const window = state.mainWindow;
    if (!window || window.isDestroyed() || !(await waitForMenuRenderer(window))) return false;
    if (window !== state.mainWindow || window.isDestroyed()) return false;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  }

  function createWindowForLifecycle(showOnReady: boolean, placement?: WindowLifecycleDependencies["placement"]): Promise<void> {
    return createWindow({
      showOnReady,
      state,
      installRendererMonitor: recovery.install,
      dataDir,
      windowMinWidth,
      windowMinHeight,
      windowBoundsSettleMs,
      workPanelNativeResizeSettleMs,
      windowsAllowedToClose,
      placement,
      chatResizeSettleMs,
      resetMenuRendererReady,
      safeOpenExternal,
      showPluginLauncher,
      askCloseBehavior,
      applyCloseBehavior,
      createTray,
      browserHost,
      pluginViews,
      logger,
    });
  }

  async function openChatWindow(source: BrowserWindow | null, sessionId?: string, detached = false) {
    if (state.quitting) return;
    if (!source) { await ensureWindow(); return; }
    const cursor = detached ? screen.getCursorScreenPoint() : undefined;
    if (cursor) {
      for (const window of chatWindows()) {
        if (!window.isVisible() || window.isMinimized()) continue;
        const { x, y, width, height } = window.getBounds();
        if (cursor.x >= x && cursor.x < x + width && cursor.y >= y && cursor.y < y + height) return;
      }
    }
    const bounds = source.getNormalBounds();
    bounds.x = cursor ? cursor.x - Math.round(bounds.width / 2) : bounds.x + 32;
    bounds.y = cursor ? cursor.y - 24 : bounds.y + 32;
    await createWindowForLifecycle(true, { bounds, cursor, sessionId });
  }

  async function ensureWindow(showOnReady = true): Promise<boolean> {
    if (appState.windowCreationPromise) {
      await appState.windowCreationPromise;
      return true;
    }
    if (state.mainWindow && !state.mainWindow.isDestroyed()) return false;

    const creation = createWindowForLifecycle(showOnReady);
    appState.windowCreationPromise = creation;
    try {
      await creation;
      return true;
    } finally {
      if (appState.windowCreationPromise === creation) appState.windowCreationPromise = null;
    }
  }

  async function deliverApplicationMenuCommand(command: AppMenuCommand) {
    await ensureWindow();
    const window = state.mainWindow;
    if (!window || window.isDestroyed()) return;
    if (!(await waitForMenuRenderer(window))) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    sendToRenderer(IPC.event.menuCommand, { command });
  }

  function dispatchApplicationMenuCommand(command: AppMenuCommand) {
    if (!APP_MENU_COMMANDS.includes(command)) return;
    if (!appState.applicationBooted) {
      appState.pendingApplicationMenuCommands.push(command);
      return;
    }
    void deliverApplicationMenuCommand(command).catch((error) => {
      logger.app("diagnostics", "error", "application menu command failed", {
        data: String(error),
      });
    });
  }

  /**
   * Window zoom composes with the Appearance type scale inside a docked plugin
   * view, so a zoom applied to the main window has to reach those pages too.
   * Otherwise a panel that was in proportion drifts as soon as the user zooms
   * the app. A detached plugin window zooms only itself.
   */
  function resyncDockedPluginZoom(target: BrowserWindow) {
    if (target !== state.mainWindow) return;
    pluginViews.resyncZoom();
  }

  function executeNativeMenuAction(
    action: NativeMenuAction,
    target: BrowserWindow | null = invokingChatWindow() ?? state.mainWindow,
  ) {
    if (action === "restoreMainWindow" || action === "toggleMainWindow") {
      if (action === "restoreMainWindow") restoreMainWindow();
      else toggleMainWindow();
      const window = state.mainWindow;
      return {
        maximized: Boolean(window && !window.isDestroyed() && window.isMaximized()),
        fullScreen: Boolean(window && !window.isDestroyed() && window.isFullScreen()),
      };
    }
    if (!target || target.isDestroyed()) {
      return { maximized: false, fullScreen: false };
    }

    const contents = target.webContents;
    switch (action) {
      case "undo":
        contents.undo();
        break;
      case "redo":
        contents.redo();
        break;
      case "cut":
        contents.cut();
        break;
      case "copy":
        contents.copy();
        break;
      case "paste":
        contents.paste();
        break;
      case "selectAll":
        contents.selectAll();
        break;
      case "reload":
        contents.reload();
        break;
      case "zoomIn":
        contents.setZoomFactor(Math.min(3, contents.getZoomFactor() * 1.1));
        resyncDockedPluginZoom(target);
        break;
      case "zoomOut":
        contents.setZoomFactor(Math.max(0.5, contents.getZoomFactor() / 1.1));
        resyncDockedPluginZoom(target);
        break;
      case "resetZoom":
        contents.setZoomFactor(1);
        resyncDockedPluginZoom(target);
        break;
      case "toggleFullScreen": {
        // 先退出最大化，避免两个状态同时保留；离开全屏后恢复原来的最大化状态。
        if (!target.isFullScreen()) {
          const wasMaximized = target.isMaximized();
          if (wasMaximized) target.unmaximize();
          if (wasMaximized) {
            target.once("leave-full-screen", () => {
              if (target.isDestroyed() || target.isFullScreen()) return;
              target.maximize();
            });
          }
          target.setFullScreen(true);
          break;
        }
        target.setFullScreen(false);
        break;
      }
      case "minimize":
        target.minimize();
        break;
      case "toggleMaximize":
        // 最大化前先离开全屏，保持两种窗口状态互斥。
        if (target.isMaximized()) {
          target.unmaximize();
        } else {
          if (target.isFullScreen()) target.setFullScreen(false);
          target.maximize();
        }
        break;
      case "close":
        target.close();
        break;
    }

    return {
      maximized: !target.isDestroyed() && target.isMaximized(),
      fullScreen: !target.isDestroyed() && target.isFullScreen(),
    };
  }

  function dispatchNativeMenuAction(action: NativeMenuAction) {
    void executeNativeMenuAction(action);
  }


  function applyDeveloperMode(settings?: { developerMode?: unknown } | null) {
    const next = settings?.developerMode === true;
    if (next === state.developerMode) return;
    state.developerMode = next;
    // Leaving developer mode should not strand an open console.
    if (!next && state.mainWindow && !state.mainWindow.isDestroyed()) {
      if (state.mainWindow.webContents.isDevToolsOpened()) {
        state.mainWindow.webContents.closeDevTools();
      }
    }
  }

  const powerError = (kind: string, operation: string, error: unknown) => {
    logger.app("lifecycle", "warn", `power blocker ${kind} ${operation} failed`, {
      data: String(error),
    });
  };
  const displayBlocker = createPowerSaveBlockerController(
    powerSaveBlocker,
    "prevent-display-sleep",
    (operation, error) => powerError("display", operation, error),
  );
  const systemBlocker = createPowerSaveBlockerController(
    powerSaveBlocker,
    "prevent-app-suspension",
    (operation, error) => powerError("system", operation, error),
  );

  function applyPreventScreenSleep(settings?: { preventScreenSleep?: unknown } | null) {
    displayBlocker.setEnabled(settings?.preventScreenSleep === true);
  }

  function applyKeepAwakeWhileRunning(settings?: { keepAwakeWhileRunning?: unknown } | null) {
    systemBlocker.setEnabled(settings?.keepAwakeWhileRunning !== false);
  }

  function disposePowerSaveBlockers() {
    displayBlocker.dispose();
    systemBlocker.dispose();
  }

  /**
   * Drive Chromium and macOS native chrome (menus, vibrancy) from the same
   * theme preference the renderer paints. `system` keeps following the OS;
   * an explicit or plugin base locks the native appearance so a dark dock
   * cannot sit on a light Liquid Glass plate (D348). Missing `plugin:` themes
   * fall back to `system`, matching the renderer.
   */

  function applyNativeThemeSource(settings?: { theme?: unknown } | null) {
    const preference = settings?.theme;
    let next: "system" | "light" | "dark" = "system";
    if (isThemeColorScheme(preference)) {
      next = preference;
    } else if (typeof preference === "string" && preference.startsWith("plugin:")) {
      const pluginTheme = plugins.getThemes().find((theme) => theme.id === preference);
      if (pluginTheme?.base === "light" || pluginTheme?.base === "dark") {
        next = pluginTheme.base;
      }
    }
    if (nativeTheme.themeSource === next) return;
    nativeTheme.themeSource = next;
    // Only a translucent window owns a vibrancy material to re-apply; the
    // opaque surface is repainted through the background path instead.
    if (
      process.platform === "darwin" &&
      state.macosWindowTranslucency &&
      state.mainWindow &&
      !state.mainWindow.isDestroyed()
    ) {
      state.mainWindow.setVibrancy("sidebar");
    }
  }

  /**
   * Remember the surface the next main window is created with.
   * `settings.macosWindowTranslucency` cannot take effect on a live window —
   * Electron fixes `transparent` at creation — so a change is persisted and
   * applied on the next launch instead of mutating the current window.
   */
  function applyMacosWindowTranslucency(
    settings?: { macosWindowTranslucency?: unknown } | null,
  ) {
    // Absent means the shipped translucency: the setting is an opt-out for the
    // GPU cost of the material, never an opt-in that changes the default look.
    state.macosWindowTranslucency =
      process.platform === "darwin" && settings?.macosWindowTranslucency !== false;
  }

  /**
   * Apply only the `AppSettings.theme` preference to the host's appearance
   * state. Reused by `applyApplicationMenuSettings` so the full-settings path
   * and the narrow plugin `app.setTheme` path (ADR 0249) agree.
   *
   * Deliberately narrower than `applyApplicationMenuSettings`: theme changes
   * never touch the locale, keybindings, or developer-mode menu state, so a
   * caller that only knows the theme cannot reset those fields by passing a
   * partial settings object.
   */
  function applyAppThemePreference(preference: unknown) {
    appearanceState.appThemePreference = isThemeColorScheme(preference)
      ? preference
      : typeof preference === "string" && preference.startsWith("plugin:")
        ? preference
        : "system";
    applyNativeThemeSource({ theme: preference });
    if (isThemeColorScheme(preference)) {
      appearanceState.pluginPanelTheme = preference;
    } else if (typeof preference === "string" && preference.startsWith("plugin:")) {
      const pluginTheme = plugins.getThemes().find((theme) => theme.id === preference);
      appearanceState.pluginPanelTheme =
        pluginTheme?.base ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light");
    } else {
      appearanceState.pluginPanelTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    }
    // Panels mirror the app's palette/language live; push any change now.
    broadcastAppearance();
  }

  /** Keep native labels and accelerators aligned with persisted app settings. */
  function applyApplicationMenuSettings(settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    appearance?: AppSettings["appearance"];
    fontFamily?: AppSettings["fontFamily"];
    fontScale?: unknown;
  } | null) {
    const locale = resolveLocale(
      typeof settings?.language === "string" &&
      settings.language &&
      settings.language !== "auto"
        ? settings.language
        : app.getLocale(),
    );
    if (locale !== appearanceState.updaterLocale) {
      appearanceState.updaterLocale = locale;
      refreshReleaseNotes();
      // Plugin labels are resolved in the host (a plugin ships them per
      // locale), so the change is pushed there before the surfaces re-read.
      // `pluginChanged` is also what makes the Extensions page re-list, so a
      // language switch localizes the rows without a restart (ADR 0160).
      void syncPluginDisplayLocale(getHost(), locale)
        .then(() => sendToRenderer(IPC.event.pluginChanged, { reason: "locale" }))
        // Notifying is best-effort: a window that is already gone must not turn
        // a language change into an unhandled rejection.
        .catch(() => {});
    }
    appearanceState.customAppearance = { appearance: settings?.appearance, fontFamily: settings?.fontFamily };
    const fontScale = resolveFontScale({ fontScale: settings?.fontScale });
    appearanceState.fontScale = fontScale;
    applyAppThemePreference(settings?.theme);
    // A docked plugin view is its own web page, so the renderer's `--font-scale`
    // cannot reach it. The host repeats the Appearance type scale as that page's
    // zoom, which is what keeps the bundled Browser and Files panels in
    // proportion with the app (D343 / ADR 0180).
    pluginViews.setFontScale(fontScale);
    // Persisted keybindings can still carry the retired window ids (D438); the
    // main process is the only reader when the window never opens, so it folds
    // them itself instead of relying on a renderer write-back.
    const keybindings = migrateKeybindingOverrides(
      settings?.keybindings && typeof settings.keybindings === "object"
        ? (settings.keybindings as KeybindingOverrides)
        : undefined,
    );
    applyPluginLauncherShortcut(keybindings);
    applyToggleWindowShortcut(keybindings);
    const devMode = settings?.developerMode === true;
    const signature = JSON.stringify({ locale, keybindings, devMode });
    if (appState.appliedMenuSettings === signature) return;
    appState.appliedMenuSettings = signature;
    installApplicationMenu({
      locale,
      newWindow: () => void openChatWindow(state.mainWindow).catch((error) =>
        logger.app("lifecycle", "error", "新建窗口失败", { data: String(error) })),
      repairRemoteCredentials: appState.repairRemoteCredentials,
      keybindings,
      developerMode: devMode,
      dispatch: dispatchApplicationMenuCommand,
      dispatchNative: dispatchNativeMenuAction,
    });
    updateTrayMenu(locale);
  }

  /**
   * The appearance the host is currently showing, served to plugin panels and
   * plugin processes through `app.getAppearance`.
   *
   * The resolved `base` mirrors the window-chrome logic in `applyApplicationMenuSettings`:
   * an explicit light/dark preference wins, a `plugin:` preference resolves through
   * the contributed theme registry (falling back to `system` when the theme is gone),
   * and anything else follows the OS. `fontScale` is the Appearance type scale, not
   * the docked page's composed zoom, because plugins use it as a logical factor.
   */
  function resolveAppearance(): PluginAppearance {
    const appearance = resolvePluginAppearance({
      themePreference: appearanceState.appThemePreference,
      panelTheme: appearanceState.pluginPanelTheme,
      locale: appearanceState.updaterLocale,
      fontScale: appearanceState.fontScale,
      themes: plugins.getThemes().map((theme) => ({ ...theme, css: `${theme.css}\n${theme.variablesCss ?? ""}` })),
    });
    const { tokens } = resolveAppearanceTokens({
      ...appearanceState.customAppearance,
      theme: appearanceState.appThemePreference as AppSettings["theme"],
    }, appearance.base === "system" ? appearanceState.pluginPanelTheme : appearance.base);
    return { ...appearance, tokens };
  }

  /**
   * Push the current appearance to every open plugin panel and every loaded
   * plugin process, when it changed. Plugin-owned UI localizes from this
   * payload (ADR 0280).
   */
  function broadcastAppearance(): void {
    const appearance = resolveAppearance();
    const signature = JSON.stringify(appearance);
    if (signature === appearanceState.broadcastAppearanceSignature) return;
    appearanceState.broadcastAppearanceSignature = signature;
    broadcastPluginPanelEvent("appearance:changed", appearance);
    plugins.broadcastEvent("appearance:changed", [appearance]);
  }

  function refreshSystemAppearance(): void {
    if (nativeTheme.themeSource !== "system") return;
    appearanceState.pluginPanelTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    broadcastAppearance();
  }
  nativeTheme.on("updated", refreshSystemAppearance);
  app.once("will-quit", () => nativeTheme.removeListener("updated", refreshSystemAppearance));

  function flushPendingApplicationMenuCommands() {
    const commands = appState.pendingApplicationMenuCommands.splice(0);
    void (async () => {
      for (const command of commands) {
        await deliverApplicationMenuCommand(command);
      }
    })().catch((error) => {
      logger.app("diagnostics", "error", "queued application menu command failed", {
        data: String(error),
      });
    });
  }

  return {
    traySessions,
    taskbarUnreadBadge,
    applyDevelopmentBranding,
    hasVisibleWindow,
    restoreMainWindow,
    revealMainWindowForUserAction,
    toggleMainWindow,
    updateTrayMenu,
    createTray,
    applyAppearanceIcon,
    resetMenuRendererReady,
    markMenuRendererReady,
    waitForMenuRenderer,
    createWindowForLifecycle,
    openChatWindow,
    ensureWindow,
    deliverApplicationMenuCommand,
    dispatchApplicationMenuCommand,
    executeNativeMenuAction,
    dispatchNativeMenuAction,
    applyDeveloperMode,
    applyMacosWindowTranslucency,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    disposePowerSaveBlockers,
    applyNativeThemeSource,
    applyAppThemePreference,
    applyApplicationMenuSettings,
    resolveAppearance,
    broadcastAppearance,
    flushPendingApplicationMenuCommands,
  };
}
