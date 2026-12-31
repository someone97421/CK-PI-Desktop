import { newPluginViewOpenIntent } from "../../lib/plugin-view-open-request";
import { TERMINAL_VIEW } from "../../../shared/terminal-view";
import { requestToggleSessionContext, setContextWorkPanelMaximized } from "../chat/context/context-pane";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSidebarTransition } from "./useSidebarTransition";
import { useDockLayout } from "./useDockLayout";
import { workPanelRequestedWidth } from "../../lib/work-panel-resize";
import { useCompactNavigation } from "./useCompactNavigation";
import { useTranslation } from "react-i18next";
import {
  KEYBOARD_SHORTCUTS,
  isActiveInProject,
  isThemeColorScheme,
  keybindingDisplayParts,
  keybindingMatchesEvent,
  resolveFontScale,
  resolveKeybinding,
  type AppMenuCommand,
  type KeyboardShortcutId,
  type ShortcutPlatform,
} from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { StartupAnimation } from "../../components/StartupAnimation";
import { api } from "../../lib/api";
import { canOpenChatWindow, isAdditionalChatWindow, openChatWindow } from "../../lib/chat-window";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { accentInkTokens, applyAppearance, resolveAppearance } from "../../lib/appearance";
import { installRendererApi } from "../../capture/renderer-api";
import { commitWorkPanelPresentation } from "../../lib/work-panel-presentation";
import { browserPluginTab, browserPluginTabForReveal, pluginWorkPanelTab } from "../../lib/work-panel-tabs";
import { settleLocalRunLoss } from "../../stores/runtime/run-loss-settlement";
import {
  MAIN_PANE_MIN_WIDTH,
  workPanelWidthForSidebarReopen,
} from "../../lib/work-panel-resize";
import { applyRendererPalette } from "../../lib/renderer-palette";
import { scheduledWorkspaceCache } from "../scheduled/scheduled-workspace-cache";
import { composerSuggestion } from "../chat/composer/plugins/suggestion-bridge";
import { composerDraftBridge } from "../chat/composer/plugins/draft-bridge";
import { mountSuggestionControls } from "../chat/composer/plugins/suggestion-controls";
import { usePluginBrowseState } from "../plugins/browse-state";
import { subscribeRemoteInteractions } from "../../lib/remote-interactions";
import { refreshModeRun, startModesSync } from "../modes/modes-sync";
import { refreshSessionGoal, startGoalsSync } from "../goals/goals-sync";
import { startExpertsSync } from "../experts/experts-sync";
import { playNotificationChime } from "../../lib/notification-sound";
import { loadSidebarWidth } from "../../lib/sidebar-preferences";
import { openChatFind } from "../../components/ChatFind";
import { StartupSplash } from "../../components/StartupSplash";
import { useStartupAnimation } from "./useStartupAnimation";
import { useStartupWatchdog } from "./useStartupWatchdog";
import { useTraySessions } from "./useTraySessions";
import { webProjectionEnabled } from "../../lib/web-projection";
import { useCompactHistory } from "./useCompactHistory";
import { usePluginPageGuard } from "../plugin-pages/use-plugin-page-guard";

const MODIFIER_ONLY_KEYS = new Set([
  "Alt",
  "AltGraph",
  "Control",
  "Meta",
  "Shift",
]);
const terminalTab = pluginWorkPanelTab(TERMINAL_VIEW.pluginId, TERMINAL_VIEW.viewId);

export function useAppShellRuntime() {
  const projection = webProjectionEnabled(document.documentElement.dataset);
  const { t } = useTranslation();
  const platform = window.piDesktop?.platform ?? "darwin";
  const bootstrap = useAppStore((s) => s.bootstrap);
  const ready = useAppStore((s) => s.ready);
  const page = useAppStore((s) => s.page);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const acknowledgeSessionOutcome = useAppStore(
    (s) => s.acknowledgeSessionOutcome,
  );
  const showToast = useAppStore((s) => s.showToast);
  const handleAgentEvent = useAppStore((s) => s.handleAgentEvent);
  const handlePlansChanged = useAppStore((s) => s.handlePlansChanged);
  const abort = useAppStore((s) => s.abort);
  const settings = useAppStore((s) => s.settings);
  const subagentPanel = useAppStore((s) => s.subagentPanel);
  const closeSubagentPanel = useAppStore((s) => s.closeSubagentPanel);
  usePluginPageGuard();
  const workPanelOpen = useAppStore((s) => s.workPanelOpen);
  const terminalTitle = useAppStore((s) => !s.workPanelOpen && s.workPanelTabs.some((tab) => tab.id === terminalTab.id)
    ? s.pluginViews.find((view) => view.ref === terminalTab.resource)?.title : undefined);
  const subagentPanelOpen = Boolean(
    page === "chat" &&
      subagentPanel &&
      subagentPanel.sessionId === activeSessionId,
  );
  const pluginThemes = useAppStore((s) => s.pluginThemes);
  const refreshPluginThemes = useAppStore((s) => s.refreshPluginThemes);
  const plugins = useAppStore((s) => s.plugins);
  const projectPath = useAppStore((s) => s.workspace?.path ?? null);
  const remotePanelSession = document.documentElement.dataset.webRemote === "true" && page === "chat" ? activeSessionId : undefined;
  const workPanelVisible = workPanelOpen || subagentPanelOpen;
  /** Monotonic counter for the plugin active-session push. */
  const activeSessionSeq = useRef(0);
  const activeSessionIsRemote = useAppStore((s) =>
    isRemoteSession(s.sessions.find((session) => session.id === s.activeSessionId)
      ?? (s.activeSessionId ? { id: s.activeSessionId } : null)),
  );
  /** Identifies this renderer load: a reload restarts the counter, and the
   * main-side high-water mark must restart with it (#1753). */
  const sessionPushBootId = useRef(crypto.randomUUID());
  /** The project of the session on screen, for the plugin session snapshot. */
  const activeSessionProjectPath = useAppStore((s) =>
    s.activeSessionId
      ? (s.sessions.find((session) => session.id === s.activeSessionId)?.projectPath ?? null)
      : null,
  );
  const activeSessionIsolatedWorktree = useAppStore((s) => {
    if (!s.activeSessionId) return false;
    const session = s.sessions.find((item) => item.id === s.activeSessionId);
    return Boolean(session?.worktree && session.worktree.status !== "merged");
  });

  useEffect(() => {
    if (!ready || !activeSessionId || activeSessionIsRemote || activeSessionId.startsWith("remote:")) return;
    const state = useAppStore.getState();
    const tabs = state.workPanelContexts[activeSessionId]?.tabs ?? state.workPanelTabs;
    let current = true;
    void api.browserGetPages(activeSessionId).then((pages) => {
      if (!current) return;
      const live = useAppStore.getState();
      const liveTabs = live.workPanelContexts[activeSessionId]?.tabs ?? live.workPanelTabs;
      if (live.activeSessionId !== activeSessionId || liveTabs !== tabs) return;
      live.restoreBrowserWorkPanelTabs(activeSessionId, pages);
    }).catch((error) => console.warn("Browser tab restore failed", error));
    return () => { current = false; };
  }, [ready, activeSessionId, activeSessionIsRemote, workPanelOpen]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [sidebarWidth] = useState(() => loadSidebarWidth());
  const sidebarWidthRef = useRef(sidebarWidth);
  const [shellWidth, setShellWidth] = useState(() => window.innerWidth);
  const { sidebarCollapsed, setSidebarCollapsed, workPanelMaximized, setWorkPanelMaximized,
    autoCollapsedSidebarRef, workPanelWidth, workPanelYieldedWidth, setYielded, commitWidth,
    toggleLayout } = useDockLayout(shellWidth, sidebarWidth);
  const compact = shellWidth > 0 && shellWidth < 800;
  const { layer: compactLayer, setLayer: setCompactLayer, showChat: showCompactChat } = useCompactNavigation(compact, sidebarCollapsed, projection);
  const compactNav = useRef({ compact, layer: compactLayer });
  compactNav.current = { compact, layer: compactLayer };
  const { sidebarEntering, sidebarExiting, handleSidebarAnimationEnd } = useSidebarTransition(
    sidebarCollapsed,
    !compact && ready && page !== "settings",
  );
  const appShellRef = useRef<HTMLDivElement>(null);
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  const shellWidthRef = useRef(shellWidth);
  const workPanelWidthRef = useRef(workPanelWidth);
  const workPanelOpenRef = useRef(workPanelVisible);
  const workPanelMaximizedRef = useRef(false);
  sidebarCollapsedRef.current = sidebarCollapsed;
  sidebarWidthRef.current = sidebarWidth;
  shellWidthRef.current = shellWidth;
  workPanelWidthRef.current = workPanelWidth;
  workPanelOpenRef.current = workPanelVisible;

  // The shell is a fixed client area: the three-column budget needs its real
  // measured width, not the native window bounds, because the reservation seam
  // stays at zero.
  useLayoutEffect(() => {
    const shell = appShellRef.current;
    if (!shell) return;
    const update = () => setShellWidth(shell.getBoundingClientRect().width);
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(shell);
    return () => observer.disconnect();
  }, []);
  // The sidebar is a fixed-width column: it only collapses and opens.
  const handleSidebarWidthChange = useCallback(() => {}, []);
  const handleSidebarWidthCommit = useCallback(() => {}, []);
  // 重开侧栏时先压缩右侧面板，保留聊天宽度；不足最小宽度时使用重开目标宽度。
  const reopenSidebar = useCallback(() => {
    if (compactNav.current.compact) {
      setCompactLayer("projects");
      return;
    }
    if (!sidebarCollapsedRef.current) return;
    if (workPanelOpenRef.current && !workPanelMaximizedRef.current) {
      const currentPanelWidth = workPanelWidthRef.current;
      const width =
        appShellRef.current?.clientWidth ||
        shellWidthRef.current ||
        currentPanelWidth + MAIN_PANE_MIN_WIDTH;
      const nextPanelWidth = workPanelWidthForSidebarReopen({
        containerWidth: width,
        sidebarWidth: sidebarWidthRef.current,
        currentPanelWidth,
      });
      setYielded(nextPanelWidth < currentPanelWidth ? nextPanelWidth : null);
    }
    autoCollapsedSidebarRef.current = false;
    setSidebarCollapsed(false);
  }, [setCompactLayer]);
  useTraySessions({ setSearchOpen, reopenSidebar });
  useEffect(() => {
    const reveal = () => {
      setSearchOpen(false);
      useAppStore.getState().setPage("chat", { record: false });
      reopenSidebar();
    };
    window.addEventListener("pi-desktop:voice-drag", reveal);
    window.addEventListener("pi-desktop:voice-inserted", showCompactChat);
    return () => {
      window.removeEventListener("pi-desktop:voice-drag", reveal);
      window.removeEventListener("pi-desktop:voice-inserted", showCompactChat);
    };
  }, [reopenSidebar, showCompactChat]);

  // Stable identity: the keydown and native-menu handlers register once and
  // must never capture a stale `sidebarCollapsed`. Every invocation is a user
  // action, so it clears an automatic-collapse record before toggling.
  const toggleSidebar = useCallback(() => {
    if (compactNav.current.compact) {
      setCompactLayer(current => current === "projects" ? "chat" : "projects");
      return;
    }
    autoCollapsedSidebarRef.current = false;
    if (sidebarCollapsedRef.current) reopenSidebar();
    else setSidebarCollapsed(true);
  }, [reopenSidebar, setCompactLayer]);

  // The layout, not the user, yields the sidebar when the panel would push
  // MainChat under its floor. The record is remembered only until the panel
  // closes.
  const autoCollapseSidebar = useCallback(() => {
    if (compactNav.current.compact) return;
    if (sidebarCollapsedRef.current) return;
    autoCollapsedSidebarRef.current = true;
    setSidebarCollapsed(true);
  }, []);
  // Width the panel lent to a reopened sidebar returns once the sidebar has
  // finished collapsing, whichever path collapsed it.
  useEffect(() => {
    if (sidebarCollapsed && !sidebarExiting) {
      setYielded(null);
    }
  }, [sidebarCollapsed, sidebarExiting]);
  const [presentedWorkPanelOpen, setPresentedWorkPanelOpen] = useState(false);
  const [workPanelExiting, setWorkPanelExiting] = useState(false);
  workPanelMaximizedRef.current = workPanelMaximized;
  useLayoutEffect(() => {
    setContextWorkPanelMaximized(workPanelMaximized);
  }, [workPanelMaximized]);
  const workPanelReservationRequest = useRef(0);
  const workPanelExitGeneration = useRef(0);
  const workPanelExitClosing = useRef(false);
  const presentedWorkPanelRef = useRef(false);
  const workPanelExitingRef = useRef(false);
  useCompactHistory({ compact, projection, ready, page, layer: compactLayer, setLayer: setCompactLayer, reopenSidebar });
  const [backendDown, setBackendDown] = useState<
    {
      fatal: boolean;
      component?: string;
      message?: string;
      schema?: { found: number; supported: number };
    } | null
  >(null);
  // Boot-time notice that the build is not native to this CPU (for example
  // the Intel macOS build under Rosetta). It runs, just slower, so this is
  // a dismissible hint rather than a backend outage.
  const [archMismatch, setArchMismatch] = useState<{
    platform: string;
    processArch: string;
    machineArch: string;
  } | null>(null);
  const [splashPhase, setSplashPhase] = useState<"loading" | "exiting" | "done">(
    "loading",
  );
  const splashStartedAt = useRef(
    typeof performance !== "undefined" ? performance.now() : 0,
  );
  const bootstrapStartedRef = useRef(false);

  useEffect(() => {
    presentedWorkPanelRef.current = presentedWorkPanelOpen;
  }, [presentedWorkPanelOpen]);

  useEffect(() => {
    if (
      subagentPanel &&
      (page !== "chat" || subagentPanel.sessionId !== activeSessionId)
    ) {
      closeSubagentPanel();
    }
  }, [activeSessionId, closeSubagentPanel, page, subagentPanel]);

  // Destination pages own the center pane. Leaving Chat while previewing must
  // restore that pane before the destination is presented; otherwise the
  // sidebar can change `page` successfully while the route stays unmounted.
  useEffect(() => {
    if (workPanelMaximized && page !== "chat") {
      setWorkPanelMaximized(false);
    }
  }, [page, workPanelMaximized]);

  useEffect(() => {
    workPanelExitingRef.current = workPanelExiting;
  }, [workPanelExiting]);

  // Preview mode: MainChat is not rendered and the panel takes its width as
  // well, so the user can read a wide plugin view or preview. Transient: it is
  // never persisted and it ends with the panel.
  const toggleWorkPanelMaximize = useCallback(() => {
    if (compactNav.current.compact) {
      showCompactChat();
      return;
    }
    toggleLayout(workPanelMaximizedRef.current);
  }, [showCompactChat, toggleLayout]);

  const togglePresentedWorkPanel = useCallback(() => {
    const store = useAppStore.getState();
    if (compactNav.current.compact) {
      if (compactNav.current.layer === "workpanel") showCompactChat();
      else {
        if (!store.workPanelOpen && !store.subagentPanel) store.openWorkPanel();
        if (useAppStore.getState().workPanelOpen || store.subagentPanel) setCompactLayer("workpanel");
      }
      return;
    }
    if (workPanelExitingRef.current) {
      store.openWorkPanel();
      return;
    }
    // Close a visible subagent dock through the same path as Cmd/Ctrl+J.
    if (store.subagentPanel) {
      store.toggleWorkPanel();
      return;
    }
    // Prefer the visible presentation over a briefly stale session projection:
    // a second click on the same button must always collapse a panel the user
    // can currently see instead of routing through openWorkPanel again.
    if (store.workPanelOpen || presentedWorkPanelRef.current) {
      store.collapseWorkPanel();
      if (presentedWorkPanelRef.current && !workPanelExitingRef.current) {
        workPanelExitGeneration.current += 1;
        workPanelExitingRef.current = true;
        setWorkPanelExiting(true);
      }
      return;
    }
    store.openWorkPanel();
  }, [setCompactLayer, showCompactChat]);

  const finishWorkPanelExit = useCallback((generation: number) => {
    if (generation !== workPanelExitGeneration.current) return;
    if (workPanelExitClosing.current) return;
    if (!workPanelExitingRef.current) return;
    workPanelExitClosing.current = true;
    const request = ++workPanelReservationRequest.current;
    void commitWorkPanelPresentation({
      reservation: api.setWorkPanelReservation(0),
      isCurrent: () =>
        request === workPanelReservationRequest.current &&
        generation === workPanelExitGeneration.current,
      commit: () => {
        setPresentedWorkPanelOpen(false);
        setWorkPanelMaximized(false);
        setWorkPanelExiting(false);
        workPanelExitingRef.current = false;
        workPanelExitClosing.current = false;
        if (autoCollapsedSidebarRef.current) {
          autoCollapsedSidebarRef.current = false;
          setSidebarCollapsed(false);
        }
      },
    }).then((committed) => {
      // Reservation failed or was superseded — allow a later exit retry.
      if (!committed) workPanelExitClosing.current = false;
    });
  }, []);

  useEffect(() => {
    const pageHidesWorkPanel =
      page === "settings" || page === "plugins" || page === "scheduled" || page === "pluginView";
    const shouldPresent =
      ready && !pageHidesWorkPanel && (workPanelOpen || subagentPanelOpen);
    const request = ++workPanelReservationRequest.current;
    if (compact) {
      workPanelExitGeneration.current += 1;
      workPanelExitClosing.current = false;
      workPanelExitingRef.current = false;
      presentedWorkPanelRef.current = shouldPresent;
      setWorkPanelExiting(false);
      setPresentedWorkPanelOpen(shouldPresent);
      return;
    }

    if (shouldPresent) {
      // The panel is an internal flex column. Keep the reservation seam
      // explicitly at zero so opening it can only reflow the existing client
      // area; it must never grow the native window before mounting.
      workPanelExitGeneration.current += 1;
      workPanelExitClosing.current = false;
      workPanelExitingRef.current = false;
      setWorkPanelExiting(false);
      void commitWorkPanelPresentation({
        reservation: api.setWorkPanelReservation(0),
        isCurrent: () => request === workPanelReservationRequest.current,
        commit: () => setPresentedWorkPanelOpen(shouldPresent),
      });
      return;
    }

    // Close: keep the dock mounted through work-panel-out. The zero
    // reservation is already native-window-neutral, so only the flex column
    // collapses and returns its space to MainChat.
    if (presentedWorkPanelRef.current || workPanelExitingRef.current) {
      if (presentedWorkPanelRef.current && !workPanelExitingRef.current) {
        workPanelExitGeneration.current += 1;
        workPanelExitingRef.current = true;
        setWorkPanelExiting(true);
      }
      return;
    }

    void commitWorkPanelPresentation({
      reservation: api.setWorkPanelReservation(0),
      isCurrent: () => request === workPanelReservationRequest.current,
      commit: () => setPresentedWorkPanelOpen(shouldPresent),
    });
  }, [compact, page, ready, subagentPanelOpen, workPanelOpen]);

  // Fallback if animationend is skipped (display:none mid-flight, etc.).
  useEffect(() => {
    if (!workPanelExiting) return;
    const generation = workPanelExitGeneration.current;
    const timer = window.setTimeout(() => {
      finishWorkPanelExit(generation);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [workPanelExiting, finishWorkPanelExit]);

  // If the panel disappears without an exit commit (the active session closed
  // it, or the route changed), restore a sidebar this layout mechanism
  // collapsed — but never one the user collapsed manually.
  const previousWorkPanelOpen = useRef(workPanelVisible);
  useEffect(() => {
    if (
      previousWorkPanelOpen.current &&
      !workPanelVisible &&
      !presentedWorkPanelRef.current &&
      autoCollapsedSidebarRef.current
    ) {
      autoCollapsedSidebarRef.current = false;
      setSidebarCollapsed(false);
    }
    if (!workPanelVisible) setWorkPanelMaximized(false);
    previousWorkPanelOpen.current = workPanelVisible;
  }, [workPanelVisible]);

  const runMenuCommand = useCallback(
    async (command: AppMenuCommand) => {
      try {
        const store = useAppStore.getState();
        switch (command) {
          case "newTask":
            if (workPanelMaximizedRef.current) setWorkPanelMaximized(false);
            await store.newSession();
            if (compactNav.current.compact) showCompactChat();
            requestAnimationFrame(() =>
              document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus(),
            );
            break;
          case "openProject":
            await store.openProject();
            break;
          case "openSettings":
            if (compactNav.current.compact) store.setPage("settings");
            else store.setSettingsTab("general");
            break;
          case "openSearch":
          case "openCommandPalette":
            setSearchOpen(true);
            break;
          case "toggleSidebar":
            toggleSidebar();
            break;
          case "openHelp":
            store.setSettingsTab("about");
            break;
          case "openLogs":
            await api.openLogs();
            break;
          case "openPluginMarket":
            // Sent by the launcher's empty state: land on the marketplace tab
            // of the plugins page instead of the installed list.
            store.setPage("plugins");
            usePluginBrowseState.getState().setTab("market");
            break;
          case "checkForUpdates": {
            const updateState = await api.updatesCheck();
            if (updateState.status === "up-to-date") {
              showToast(t("updates.upToDate"), { variant: "success" });
            }
            break;
          }
        }
      } catch (menuError) {
        showToast(
          menuError instanceof Error ? menuError.message : String(menuError),
          { variant: "error" },
        );
      }
    },
    [showToast, toggleSidebar, showCompactChat],
  );

  useEffect(() => {
    const unsubscribe = api.onMenuCommand((command) => void runMenuCommand(command));
    return unsubscribe;
  }, [runMenuCommand]);

  useEffect(() => {
    // Fullscreen hides the macOS traffic lights; CSS shifts titlebar
    // controls left via this attribute.
    const off = api.onWindowFullScreen(({ fullScreen }) => {
      document.documentElement.dataset.fullscreen = fullScreen ? "true" : "false";
    });
    return off;
  }, []);

  useEffect(() => {
    const viewingSessionId = page === "chat" ? activeSessionId ?? null : null;
    void api
      .setNotificationViewingSession(viewingSessionId, page !== "settings")
      .catch(() => undefined);
  }, [activeSessionId, page]);

  /**
   * The selected session is shell state, so the shell publishes it. Plugin
   * `pi.session.getActive()` and `session:activated` read this instead of any
   * plugin guessing from the transcript.
   *
   * Each push carries a counter because two switches can be in flight at once:
   * a slower invoke must never land after a newer one and restore a session the
   * user already left.
   */
  useLayoutEffect(() => {
    // 页面重载后仍使用递增时间，避免新页面的低序号被主进程当成迟到消息。
    activeSessionSeq.current = Math.max(activeSessionSeq.current + 1, performance.timeOrigin + performance.now());
    const localSessionId = page === "chat" && !activeSessionIsRemote ? activeSessionId ?? null : null;
    void api
      .setPluginActiveSession({
        sessionId: localSessionId,
        projectPath: localSessionId ? activeSessionProjectPath : null,
        isolatedWorktree: Boolean(localSessionId && activeSessionIsolatedWorktree),
        seq: activeSessionSeq.current,
        bootId: sessionPushBootId.current,
      })
      .catch(() => undefined);
  }, [activeSessionId, activeSessionProjectPath, activeSessionIsRemote, activeSessionIsolatedWorktree, page]);

  useEffect(() => {
    const acknowledgeFocusedSession = () => {
      if (!ready || page !== "chat" || !activeSessionId) return;
      // Restoring the existing chat from the taskbar is a read action even
      // when the active session did not change. Keep the host row and shell
      // badge in sync with what the user can now see.
      void acknowledgeSessionOutcome(activeSessionId).catch(() => undefined);
    };

    window.addEventListener("focus", acknowledgeFocusedSession);
    return () => window.removeEventListener("focus", acknowledgeFocusedSession);
  }, [acknowledgeSessionOutcome, activeSessionId, page, ready]);

  useEffect(() => {
    if (!ready) return;
    void refreshPluginThemes();
    // Enabling, disabling or uninstalling a plugin changes which themes exist.
    // Runtime `themes.upsert` / `themes.remove` also emit this event.
    return api.onPluginChanged(() => void refreshPluginThemes());
  }, [ready, refreshPluginThemes]);

  useEffect(() => {
    if (!ready) return;
    // Host-originated settings writes (plugin `app.setTheme`) must reach the
    // renderer store or the shell keeps painting the previous preference.
    return api.onSettingsChanged((patch) => {
      if (patch.reload === true) {
        void api.getSettings().then(settings => useAppStore.setState({ settings }))
          .catch(error => console.error("同步窗口设置失败", error));
        return;
      }
      if (patch.theme === undefined) return;
      const current = useAppStore.getState().settings;
      if (!current) return;
      useAppStore.setState({
        settings: {
          ...current,
          theme: String(patch.theme) as typeof current.theme,
        },
      });
    });
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    void useAppStore.getState().refreshPlugins();
    return api.onPluginChanged(() => void useAppStore.getState().refreshPlugins());
  }, [ready]);

  // Work panel views are filtered by activation scope, so opening a different
  // project changes the list as much as installing a plugin does.
  useEffect(() => {
    if (!ready) return;
    const refresh = () => void useAppStore.getState().refreshPluginViews();
    refresh();
    return api.onPluginChanged(refresh);
  }, [ready, projectPath, remotePanelSession]);

  useLayoutEffect(() => {
    const preference = settings?.theme ?? "dark";
    const pluginTheme = preference.startsWith("plugin:")
      ? pluginThemes.find((entry) => entry.id === preference)
      : undefined;
    // A plugin theme whose provider was disabled or uninstalled falls back to
    // `system` instead of leaving the shell on a half-applied palette.
    const base: "system" | "light" | "dark" = pluginTheme
      ? pluginTheme.base
      : isThemeColorScheme(preference)
        ? preference
        : "system";

    const mq = window.matchMedia("(prefers-color-scheme: light)");
    let clearAppearance = () => {};
    let clearAccentInk = () => {};
    const apply = () => {
      clearAppearance();
      clearAccentInk();
      const resolvedTheme =
        base === "system" ? (mq.matches ? "light" : "dark") : base;
      applyRendererPalette(resolvedTheme, pluginTheme);
      const appearance = resolveAppearance({
        theme: preference,
        appearance: settings?.appearance,
        fontFamily: settings?.fontFamily,
      }, resolvedTheme);
      clearAppearance = applyAppearance(document.documentElement, appearance.tokens);
      document.documentElement.toggleAttribute("data-appearance-colors", appearance.colors);
      document.documentElement.toggleAttribute("data-appearance-typography", appearance.typography);
      // Read after all palette attributes are applied, including plugin selectors.
      clearAccentInk = applyAppearance(document.documentElement, accentInkTokens(document.documentElement));
      // A contributed theme may name the native window background for this
      // palette. Deriving it here (rather than remembering an applied value) is
      // what restores the host default on a switch, a disable, or an uninstall:
      // the plugin theme is gone from the catalog, so there is nothing left to
      // pass and the host colour wins.
      void api
        .setWindowBackgroundColor(
          resolvedTheme,
          pluginTheme?.windowBackground?.[resolvedTheme] ?? appearance.background,
          pluginTheme?.windowCornerRadius,
        )
        .catch(() => undefined);
    };
    apply();
    const onChange = () => apply();
    if (base === "system") mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
      clearAppearance();
      clearAccentInk();
      document.documentElement.removeAttribute("data-appearance-colors");
      document.documentElement.removeAttribute("data-appearance-typography");
    };
  }, [settings?.theme, settings?.appearance, settings?.fontFamily, pluginThemes]);

  // Global type scale: Settings persists a multiplier in
  // `AppSettings.fontScale`; the `--text-*` ramp multiplies from `--font-scale`.
  useEffect(() => {
    document.documentElement.style.setProperty(
      "--font-scale",
      String(resolveFontScale(settings ?? {})),
    );
  }, [settings?.fontScale]);

  useEffect(() => {
    if (bootstrapStartedRef.current) return;
    bootstrapStartedRef.current = true;
    // A tray activation must win over bootstrap's initial draft/plan navigation.
    void bootstrap().finally(() => {
      void api.menuRendererReady().catch(() => undefined);
    });
  }, [bootstrap]);

  // The menu/tray acknowledgement also follows `ready`, not only the first
  // attempt's `finally`. A startup the watchdog retried is exactly one whose
  // first attempt never settled, so that `finally` would never run and main
  // would keep gating menu commands and tray activation on a shell that is
  // already on screen. Repeating the call is harmless.
  useEffect(() => {
    if (!ready) return;
    void api.menuRendererReady().catch(() => undefined);
  }, [ready]);

  useEffect(() => {
    if (!ready || (platform !== "win32" && platform !== "darwin")) return;
    let disposed = false;
    let draining = false;
    let requested = false;
    const drain = async () => {
      requested = true;
      if (draining) return;
      draining = true;
      try {
        while (requested && !disposed) {
          requested = false;
          const { workspacePaths } = await api.takeTemporaryWorkspaces();
          for (const temporaryWorkspacePath of workspacePaths) {
            await useAppStore.getState().newSession({
              projectPath: null,
              temporaryWorkspacePath,
            });
          }
        }
      } catch (error) {
        useAppStore.getState().showToast(String(error), { variant: "error" });
      } finally {
        draining = false;
      }
    };
    // 先订阅再取队列，覆盖界面就绪期间到达的外部启动请求。
    const unsubscribe = api.onTemporaryWorkspacePending(() => void drain());
    void drain();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [ready, platform]);
  useEffect(() => startExpertsSync(), []);
  useEffect(() => startModesSync(), []);

  useEffect(() => {
    const unsubscribe = startGoalsSync();
    const reconnect = () => {
      const { activeSessionId } = useAppStore.getState();
      if (!activeSessionId) return;
      void Promise.all([refreshSessionGoal(activeSessionId), refreshModeRun(activeSessionId)]).catch(console.warn);
    };
    window.addEventListener("pi-desktop:remote-reconnected", reconnect);
    return () => {
      unsubscribe();
      window.removeEventListener("pi-desktop:remote-reconnected", reconnect);
    };
  }, []);

  // The Host owns the prompt queue (D375); mirror it whenever the visible
  // session changes so a reload or a switch shows the durable entries.
  useEffect(() => {
    if (!activeSessionId) return;
    void useAppStore.getState().refreshQueuedPrompts(activeSessionId);
  }, [activeSessionId, page]);

  useEffect(() => {
    const offEvent = api.onAgentEvent(handleAgentEvent);
    const offQueueChanged = api.onAgentQueueChanged((event) =>
      useAppStore.getState().applyQueueChanged(event),
    );
    const offPlansChanged = api.onPlansChanged(handlePlansChanged);
    const offTodosChanged = api.onTodosChanged((snapshot) =>
      useAppStore.getState().applyTodosChanged(snapshot),
    );
    // Host-pushed toasts (plugin runtime etc.) are informational.
    const offToast = api.onToast((message, source) => showToast(message, { source }));
    const offNotificationSound = api.onNotificationSound((kind) => {
      playNotificationChime(useAppStore.getState().settings?.notificationSounds, kind);
    });
    // The first plaintext hop to an endpoint the user typed. The shell owns the
    // wording, and recording `insecureNoticeAcknowledged` keeps it to once; a
    // failed write only means the notice shows again.
    const offInsecureEndpoint = api.onInsecureEndpointNotice(() => {
      showToast(
        `${t("settings.networkInsecureNoticeTitle")} — ${t("settings.networkInsecureNoticeBody")}`,
        { variant: "warning", duration: 12_000 },
      );
      const current = useAppStore.getState().settings;
      if (!current) return;
      void api
        .setSettings({
          ...current,
          networkPolicy: {
            ...(current.networkPolicy ?? {}),
            mode: current.networkPolicy?.mode ?? "relaxed",
            insecureNoticeAcknowledged: true,
          },
        })
        .catch(() => undefined);
    });
    // Agent-driven HTML preview: surface the browser tab when the agent
    // opens a workspace file in the embedded browser (BrowserPreview tool).
    const offBrowserState = api.onBrowserState((event) => useAppStore.getState().updateBrowserWorkPanelTab(event));
    const offBrowserPreview = api.onBrowserPreview((event) => {
      const state = useAppStore.getState();
      if (event.revealOnly) {
        const context = state.activeSessionId === event.sessionId
          ? { tabs: state.workPanelTabs, activeTabId: state.activeWorkPanelTabId }
          : state.workPanelContexts[event.sessionId];
        state.openWorkPanelTabForSession(
          event.sessionId,
          browserPluginTabForReveal(context?.tabs ?? [], context?.activeTabId ?? null, event.tabId),
        );
        return;
      }
      state.openWorkPanelTabForSession(event.sessionId, {
        ...browserPluginTab(event.path ?? event.url),
        ...(event.tabId ? { id: event.tabId } : {}),
      });
    });
    const offBrowserOpenFile = api.onBrowserOpenFile(({ path }) => {
      const state = useAppStore.getState();
      if (state.activeSessionId) {
        state.openWorkPanelTabForSession(state.activeSessionId, browserPluginTab(path));
      }
    });
    // 后台入口只记在发起调用的会话；主动展示仍需确认用户没有切走。
    const offPluginViewReveal = api.onPluginViewReveal((event) => {
      const state = useAppStore.getState();
      const tab = pluginWorkPanelTab(event.pluginId, event.viewId);
      const currentChat = state.page === "chat" && state.activeSessionId === event.sessionId;
      // 新终端可展开收起的面板，但不打断正在查看的内容或切换中的对话。
      const keepPanel = tab.id === terminalTab.id && !event.location
        && (!currentChat || state.selectingSessionId || state.workPanelOpen);
      if (event.background || keepPanel) {
        state.openWorkPanelTabForSession(event.sessionId, tab, "background");
        return;
      }
      if (!currentChat) return;
      if (isRemoteSession(state.sessions.find((session) => session.id === event.sessionId))) return;
      state.openWorkPanelTabForSession(event.sessionId, {
        ...tab,
        ...(event.location ? { location: event.location, openRequest: newPluginViewOpenIntent() } : {}),
      });
    });
    const offComposerReferences = document.documentElement.dataset.webRemote === "true" ? undefined :
      api.onPluginComposerReferences((event) => {
        const state = useAppStore.getState();
        if (Date.now() >= event.expiresAt) return;
        const current = state.page === "chat" && !state.selectingSessionId && state.activeSessionId === event.sessionId;
        const result = current ? composerDraftBridge.insertReferences(event) : null;
        void api.pluginComposerReferencesResult({ requestId: event.requestId, ...(result ?? (current
          ? { code: "COMPOSER_UNAVAILABLE", message: "the active composer cannot take input" }
          : { code: "SESSION_CHANGED", message: "the selected session changed" })) });
      });
    // The renderer owns the composer; only it can answer a target probe or offer.
    const unmountSuggestionControls = mountSuggestionControls();
    const offComposerSuggestion = api.onPluginComposerSuggestion((event) => {
      if (event.kind === "clear") {
        composerSuggestion.clear(event);
        return;
      }
      if (event.kind === "target") {
        const revision = composerSuggestion.getTarget(event.sessionId, event);
        void api.pluginComposerSuggestionResult({
          requestId: event.requestId,
          shown: revision !== null,
          ...(revision ? { revision } : {}),
        });
        return;
      }
      void api.pluginComposerSuggestionResult({ requestId: event.requestId, ...composerSuggestion.offer(event) });
    });
    const offHostStatus = api.onHostStatus((status) => {
      if (status.component !== "sidecar" && (!status.ok || status.restarted)) scheduledWorkspaceCache.clear();
      if (status.archMismatch) setArchMismatch(status.archMismatch);
      if (status.ok) {
        setBackendDown(null);
        if (status.restarted) {
          showToast(t("status.restored"), { variant: "success" });
          void useAppStore.getState().refreshPlanCheckpoints();
        }
      } else {
        setBackendDown({
          fatal: status.fatal === true,
          component: status.component,
          message: status.message,
          schema: status.schema,
        });
        // 本地执行端失联后收尾其会话展示；远程会话由各自连接维护。
        const store = useAppStore.getState();
        const isLocalAffected = (id: string | undefined): id is string =>
          id !== undefined &&
          store.sessions.find((session) => session.id === id)?.source !== "remote";
        const localAffected = new Set(
          Object.keys(store.runningSessions).filter(
            (id) => store.runningSessions[id] === true && isLocalAffected(id),
          ),
        );
        // 刚提交时当前会话可能尚未写入 runningSessions。
        if (store.isRunning && isLocalAffected(store.activeSessionId)) {
          localAffected.add(store.activeSessionId);
        }
        useAppStore.setState((state) => settleLocalRunLoss(state, [...localAffected]));
      }
    });
    const offNotificationChanged = api.onNotificationChanged((notification) => {
      const accepted = useAppStore.getState().receiveNotification(notification);
      // A host replay, renderer reload, or post-clear delayed event may refer
      // to a row that is already present/acknowledged. Do not surface a native
      // banner for an event the store intentionally rejected.
      if (!accepted || isAdditionalChatWindow()) return;
      const failed = notification.kind === "task.failed";
      playNotificationChime(useAppStore.getState().settings?.notificationSounds, failed ? "taskFailed" : "taskCompleted");
      const title = t(
        failed ? "notifications.failedTitle" : "notifications.completedTitle",
        { sessionTitle: notification.sessionTitle },
      );
      const body = failed
        ? notification.errorCode
          ? t("notifications.failedBodyWithCode", { code: notification.errorCode })
          : t("notifications.failedBody")
        : t("notifications.completedBody");
      void api
        .showNativeNotification({
          id: notification.id,
          sessionId: notification.sessionId,
          kind: "task",
          title,
          body,
          createdAt: notification.createdAt,
        })
        .catch(() => undefined);
    });
    const offRemoteInteractions = subscribeRemoteInteractions();
    const offSessionsChanged = api.onSessionsChanged((event) => {
      const store = useAppStore.getState();
      if (event.reason === "window.notifications") {
        void store.refreshNotifications().catch(error => console.error("同步通知失败", error));
        return;
      }
      if (event.reason === "window.deleted" && event.sessionId) store.forgetDeletedSession(event.sessionId);
      const revealImportedProjects =
        event.reason === "plugin.session.import" ||
        event.reason === "plugin.session.importBatch";
      void store
        .refreshSessions(
          revealImportedProjects ? { revealImportedProjects: true } : undefined,
        )
        .then(async () => {
          if (event.projectPath) {
            await useAppStore.getState().openProjectPath(event.projectPath);
          } else if (event.projectPath === null && !event.selectSessionId) {
            await useAppStore.getState().clearProject();
          }
          if (event.selectSessionId) {
            await useAppStore.getState().selectSession(event.selectSessionId);
          } else if (event.sessionId) {
            // A plugin message write named the session it changed. The sidebar
            // refresh above cannot repaint an open transcript, so re-read it —
            // but only when the user is looking at it and no turn owns it.
            const current = useAppStore.getState();
            if (
              current.page === "chat" && !current.selectingSessionId &&
              current.activeSessionId === event.sessionId &&
              current.runningSessions[event.sessionId] !== true
            ) {
              await current.selectSession(event.sessionId, { record: false });
            }
          }
        })
        .catch(() => undefined);
    });
    const offNotificationActivated = api.onNotificationActivated(
      ({ id, sessionId }) => {
        const store = useAppStore.getState();
        const matched = store.notifications.find((item) => item.id === id);
        if (matched) {
          void store.openNotification(id).catch((activationError) =>
            showToast(
              activationError instanceof Error
                ? activationError.message
                : String(activationError),
              { variant: "error" },
            ),
          );
        } else if (sessionId) {
          void store.selectSession(sessionId).catch((activationError) =>
            showToast(
              activationError instanceof Error
                ? activationError.message
                : String(activationError),
              { variant: "error" },
            ),
          );
        }
      },
    );
    const onKey = (e: KeyboardEvent) => {
      const modifierOnly = MODIFIER_ONLY_KEYS.has(e.key);
      if (modifierOnly || e.isComposing || e.keyCode === 229) return;
      const shortcut = KEYBOARD_SHORTCUTS.find((candidate) =>
        keybindingMatchesEvent(
          resolveKeybinding(
            candidate,
            settings?.keybindings,
            platform as ShortcutPlatform,
          ),
          e,
          platform as ShortcutPlatform,
        ),
      );
      if (!shortcut) {
        const pluginShortcut = plugins
          .filter((plugin) => isActiveInProject(plugin, projectPath))
          .flatMap((plugin) =>
            (plugin.settings ?? []).map((setting) => ({ plugin, setting })),
          )
          .find(
            ({ setting }) =>
              setting.type === "shortcut" &&
              typeof setting.command === "string" &&
              keybindingMatchesEvent(
                String(setting.value ?? setting.default ?? ""),
                e,
                platform as ShortcutPlatform,
              ),
          );
        if (!pluginShortcut) {
          if (platform === "darwin" || !canOpenChatWindow() || e.defaultPrevented || !e.ctrlKey || e.metaKey || e.altKey) return;
          const create = e.shiftKey && e.code === "KeyN";
          if (!create && (e.shiftKey || e.code !== "KeyW")) return;
          e.preventDefault();
          if (!e.repeat) {
            if (create) openChatWindow();
            else void api.windowControl("close");
          }
          return;
        }
        e.preventDefault();
        void api.executeCommand(pluginShortcut.setting.command!);
        return;
      }
      if (
        e.repeat &&
        (shortcut.id === "navigateBack" ||
          shortcut.id === "navigateForward")
      ) {
        return;
      }
      if (shortcut.id === "findInChat") return openChatFind(e);
      e.preventDefault();

      const runShortcut = (id: KeyboardShortcutId) => {
        switch (id) {
          case "navigateBack":
            useAppStore.getState().navBack();
            break;
          case "navigateForward":
            useAppStore.getState().navForward();
            break;
          case "newTask":
          case "openProject":
          case "openSettings":
            void runMenuCommand(id);
            break;
          case "openSearch":
          case "openCommandPalette":
            setSearchOpen(true);
            break;
          case "openPluginLauncher":
            void api.togglePluginLauncher();
            break;
          case "toggleSidebar":
            toggleSidebar();
            break;
          case "openWorkPanel": {
            const p = useAppStore.getState().page;
            if (p !== "settings" && p !== "plugins" && p !== "scheduled" && p !== "pluginView") {
              if (compactNav.current.compact) togglePresentedWorkPanel();
              else useAppStore.getState().toggleWorkPanel();
            }
            break;
          }
          case "toggleSessionContext":
            if (useAppStore.getState().page === "chat") {
              requestToggleSessionContext();
            }
            break;
          case "abort":
            void abort().catch((error) => {
              showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
            });
            break;
          case "toggleWindow":
            // The same native action the menu item runs (D438): hide the window
            // the user is looking at, or bring it back. The window's own close
            // button stays the only path into the close behaviour.
            void api.nativeMenuAction("toggleMainWindow");
            break;
          case "resetZoom":
          case "zoomIn":
          case "zoomOut":
          case "toggleFullScreen":
            void api.nativeMenuAction(id);
            break;
        }
      };
      runShortcut(shortcut.id);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      offEvent();
      offQueueChanged();
      offPlansChanged();
      offTodosChanged();
      offToast();
      offNotificationSound();
      offInsecureEndpoint();
      offBrowserPreview();
      offBrowserOpenFile();
      offBrowserState();
      offPluginViewReveal();
      offHostStatus();
      offNotificationChanged();
      offComposerSuggestion();
      offComposerReferences?.();
      unmountSuggestionControls();
      offSessionsChanged();
      offRemoteInteractions();
      offNotificationActivated();
      window.removeEventListener("keydown", onKey);
    };
  }, [
    bootstrap,
    handleAgentEvent,
    handlePlansChanged,
    showToast,
    abort,
    t,
    platform,
    runMenuCommand,
    plugins,
    projectPath,
    settings?.keybindings,
    toggleSidebar,
    togglePresentedWorkPanel,
  ]);

  useEffect(() => installRendererApi(), []);

  useEffect(() => {
    if (!ready) return;

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const minMs = reduceMotion ? 0 : 420;
    const exitMs = reduceMotion ? 0 : 280;
    const wait = Math.max(
      0,
      minMs - (performance.now() - splashStartedAt.current),
    );

    let cancelled = false;
    let endTimer: number | undefined;
    const startTimer = window.setTimeout(() => {
      if (cancelled) return;
      if (exitMs === 0) {
        setSplashPhase("done");
        return;
      }
      setSplashPhase("exiting");
      endTimer = window.setTimeout(() => {
        if (!cancelled) setSplashPhase("done");
      }, exitMs);
    }, wait);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      if (endTimer !== undefined) window.clearTimeout(endTimer);
    };
  }, [ready]);

  const {
    phase: watchdogPhase,
    waitedMs: startupWaitedMs,
    retry: retryStartup,
    retrying: startupRetrying,
  } = useStartupWatchdog(ready);
  const databaseHint = backendDown?.message === "DB_CORRUPT"
    ? t("status.dbCorrupt")
    : backendDown?.message === "DB_UNAVAILABLE" ? t("status.dbUnavailable") : undefined;
  const startupPhase = !ready && databaseHint ? "stalled" : watchdogPhase;
  const startupAnimation = useStartupAnimation(ready);
  // Whether a boot surface still stands between the user and the shell. The
  // reveal is deliberately outside it: the mask is already transparent to input
  // by then, so the window controls and the shell chrome come back for the
  // whole fade rather than snapping in at the end of it.
  const showSplash = startupAnimation.active
    ? startupAnimation.phase !== "reveal"
    : splashPhase !== "done";
  // Three surfaces answer the same question ("nothing to show yet") and exactly
  // one is ever mounted, so none has to fight the others' layering. The
  // recovery surface outranks both boot surfaces — a stalled launch must not be
  // left behind an opaque animation — and a user's animation outranks the brand
  // splash, which is what it was dropped in to replace.
  const splash =
    startupPhase !== "starting"
      ? null
      : startupAnimation.active
        ? (
            <StartupAnimation
              playing={startupAnimation.playing}
              videoRef={startupAnimation.videoRef}
              revealing={startupAnimation.phase === "reveal"}
              holdingLong={startupAnimation.holdingLong}
              onFirstFrame={startupAnimation.onFirstFrame}
              onAnimationEnd={startupAnimation.onAnimationEnd}
            />
          )
        : splashPhase !== "done"
          ? <StartupSplash exiting={splashPhase === "exiting"} />
          : null;

  const shortcutPlatform = platform as ShortcutPlatform;
  const toggleSidebarShortcut = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "toggleSidebar",
  );
  const sidebarToggleShortcut = toggleSidebarShortcut
    ? keybindingDisplayParts(
        resolveKeybinding(
          toggleSidebarShortcut,
          settings?.keybindings,
          shortcutPlatform,
        ),
        shortcutPlatform,
      ).join(shortcutPlatform === "darwin" ? "" : "+")
    : "";
  const toggleWorkPanelShortcutDefinition = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "openWorkPanel",
  );
  const workPanelToggleShortcut = toggleWorkPanelShortcutDefinition
    ? keybindingDisplayParts(
        resolveKeybinding(
          toggleWorkPanelShortcutDefinition,
          settings?.keybindings,
          shortcutPlatform,
        ),
        shortcutPlatform,
      ).join(shortcutPlatform === "darwin" ? "" : "+")
    : "";
  const showTerminalHint = Boolean(terminalTitle && !presentedWorkPanelOpen && !subagentPanelOpen);
  const workPanelToggleLabel = showTerminalHint ? `${t("nav.toggleWorkPanel")} · ${terminalTitle}` : t("nav.toggleWorkPanel");
  const workPanelToggleTooltip = workPanelToggleShortcut
    ? `${workPanelToggleLabel} ${workPanelToggleShortcut}`
    : workPanelToggleLabel;


  return {
    compact,
    compactLayer,
    showCompactChat,
    t,
    ready,
    page,
    activeSessionId,
    subagentPanel,
    subagentPanelOpen,
    closeSubagentPanel,
    workPanelOpen,
    showTerminalHint,
    searchOpen,
    setSearchOpen,
    sidebarCollapsed,
    setSidebarCollapsed,
    sidebarEntering,
    sidebarExiting,
    sidebarWidth,
    handleSidebarWidthChange,
    handleSidebarWidthCommit,
    toggleSidebar,
    reopenSidebar,
    autoCollapseSidebar,
    appShellRef,
    shellWidth,
    runMenuCommand,
    handleSidebarAnimationEnd,
    presentedWorkPanelOpen,
    workPanelExiting,
    workPanelExitGeneration,
    finishWorkPanelExit,
    togglePresentedWorkPanel,
    workPanelMaximized,
    toggleWorkPanelMaximize,
    backendDown,
    databaseHint,
    archMismatch,
    setArchMismatch,
    showSplash,
    splash,
    startupPhase,
    startupWaitedMs,
    retryStartup,
    startupRetrying,
    sidebarToggleShortcut,
    workPanelToggleTooltip,
    requestedWorkPanelWidth: workPanelRequestedWidth({
      containerWidth: shellWidth, sidebarWidth, sidebarCollapsed: sidebarCollapsed && !sidebarExiting,
      preferredWidth: workPanelWidth, yieldedWidth: workPanelYieldedWidth,
    }),
    commitWidth,
  };
}
