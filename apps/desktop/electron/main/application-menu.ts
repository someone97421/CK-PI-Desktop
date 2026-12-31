import { dialog, Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import {
  APP_NAME,
  KEYBOARD_SHORTCUTS,
  keybindingToElectronAccelerator,
  resolveKeybinding,
  type AppMenuCommand,
  type KeybindingOverrides,
  type KeyboardShortcutId,
  type NativeMenuAction,
  type ShortcutPlatform,
} from "@pi-desktop/shared";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";

export type ApplicationMenuOptions = {
  platform?: NodeJS.Platform;
  locale?: string;
  keybindings?: KeybindingOverrides;
  repairRemoteCredentials?: () => Promise<void>;
  newWindow?: () => void;
  /** Adds the devtools item to the View menu (settings.developerMode). */
  developerMode?: boolean;
  dispatch: (command: AppMenuCommand) => void;
  /** Executes configurable native menu actions when their shortcut is unbound. */
  dispatchNative: (action: NativeMenuAction) => void;
};

function appCommand(
  label: string,
  command: AppMenuCommand,
  dispatch: ApplicationMenuOptions["dispatch"],
  accelerator?: string,
): MenuItemConstructorOptions {
  return {
    label,
    accelerator,
    click: () => dispatch(command),
  };
}

function nativeAction(
  label: string,
  role: NonNullable<MenuItemConstructorOptions["role"]>,
  action: NativeMenuAction,
  accelerator: string | undefined,
  dispatchNative: ApplicationMenuOptions["dispatchNative"],
): MenuItemConstructorOptions {
  // Electron assigns a role's platform default whenever accelerator is absent.
  // A plain item keeps the command clickable without resurrecting that default.
  return accelerator
    ? { role, accelerator }
    : { label, click: () => dispatchNative(action) };
}

export function buildApplicationMenuTemplate({
  platform = process.platform,
  locale = "en",
  keybindings,
  repairRemoteCredentials,
  newWindow,
  developerMode = false,
  dispatch,
  dispatchNative,
}: ApplicationMenuOptions): MenuItemConstructorOptions[] {
  const isMac = platform === "darwin";
  const shortcutPlatform = platform as ShortcutPlatform;
  const labels = catalogs[resolveLocale(locale)];
  const template: MenuItemConstructorOptions[] = [];
  const accelerator = (id: KeyboardShortcutId) => {
    const shortcut = KEYBOARD_SHORTCUTS.find((candidate) => candidate.id === id);
    return shortcut
      ? keybindingToElectronAccelerator(
          resolveKeybinding(shortcut, keybindings, shortcutPlatform),
          shortcutPlatform,
        )
      : undefined;
  };

  if (isMac) {
    const zh = resolveLocale(locale) === "zh-CN";
    const repair: MenuItemConstructorOptions[] = repairRemoteCredentials ? [{
      label: zh ? "修复远控凭据…" : "Repair Remote Credentials…",
      click: async (item) => {
        item.enabled = false;
        try {
          await repairRemoteCredentials();
          await dialog.showMessageBox({ message: zh ? "远控 MCP 凭据可正常访问。" : "Remote MCP credentials are accessible." });
        } catch {
          await dialog.showMessageBox({ type: "warning", message: zh
            ? "未能恢复访问。请检查登录钥匙串，在授权时选择「始终允许」。原凭据未覆盖。"
            : "Check your login keychain and choose Always Allow when prompted. Existing credentials were not overwritten." });
        } finally { item.enabled = true; }
      },
    }] : [];
    template.push({
      label: APP_NAME,
      submenu: [
        { role: "about" },
        // Fork: the upstream update channel (GitHub Releases) is disabled.
        // appCommand(labels.menu.checkForUpdates, "checkForUpdates", dispatch),
        { type: "separator" },
        appCommand(
          labels.menu.settings,
          "openSettings",
          dispatch,
          accelerator("openSettings"),
        ),
        ...repair,
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    });
  }

  template.push(
    {
      label: labels.menu.file,
      submenu: [
        appCommand(labels.menu.newTask, "newTask", dispatch, accelerator("newTask")),
        ...(newWindow ? [{ label: resolveLocale(locale) === "zh-CN" ? "新建窗口" : "New Window",
          accelerator: "CmdOrCtrl+Shift+N", click: newWindow }] : []),
        appCommand(
          labels.menu.openProject,
          "openProject",
          dispatch,
          accelerator("openProject"),
        ),
        ...(!isMac
          ? ([
              { type: "separator" },
              appCommand(
                labels.menu.settings,
                "openSettings",
                dispatch,
                accelerator("openSettings"),
              ),
            ] satisfies MenuItemConstructorOptions[])
          : []),
        { type: "separator" },
        // One window-visibility key (D438, rebound by D439): `Alt+Shift+W`
        // hides the window the user is looking at and brings a hidden or
        // tray-minimized window back. The key is process-wide, so it avoids the
        // macOS close-window chord `Mod+W`. The retired `Mod+Shift+W` summon
        // item is gone; the label is locale-resolved at render time.
        {
          label: labels.menu.toggleWindow,
          accelerator: accelerator("toggleWindow"),
          click: () => dispatchNative("toggleMainWindow"),
        },
      ],
    },
    {
      label: labels.menu.edit,
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        ...(isMac
          ? ([
              { role: "pasteAndMatchStyle" },
              { role: "delete" },
            ] satisfies MenuItemConstructorOptions[])
          : []),
        { role: "selectAll" },
      ],
    },
    {
      label: labels.menu.view,
      submenu: [
        appCommand(labels.menu.search, "openSearch", dispatch, accelerator("openSearch")),
        appCommand(
          labels.menu.toggleSidebar,
          "toggleSidebar",
          dispatch,
          accelerator("toggleSidebar"),
        ),
        { type: "separator" },
        { role: "reload" },
        { type: "separator" },
        nativeAction(
          labels.menu.actualSize,
          "resetZoom",
          "resetZoom",
          accelerator("resetZoom"),
          dispatchNative,
        ),
        nativeAction(
          labels.menu.zoomIn,
          "zoomIn",
          "zoomIn",
          accelerator("zoomIn"),
          dispatchNative,
        ),
        nativeAction(
          labels.menu.zoomOut,
          "zoomOut",
          "zoomOut",
          accelerator("zoomOut"),
          dispatchNative,
        ),
        { type: "separator" },
        nativeAction(
          labels.menu.toggleFullScreen,
          "togglefullscreen",
          "toggleFullScreen",
          accelerator("toggleFullScreen"),
          dispatchNative,
        ),
        // Only surfaced with developer mode on, so the console stays out of
        // reach for regular users (settings.developerMode).
        ...(developerMode
          ? ([
              { type: "separator" },
              { role: "toggleDevTools", label: labels.menu.toggleDevTools },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: labels.menu.window,
      submenu: [
        { role: "minimize" },
        { role: "close", accelerator: "CmdOrCtrl+W" },
        ...(isMac
          ? ([
              { role: "zoom" },
              { type: "separator" },
              { role: "front" },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      role: "help",
      label: labels.menu.help,
      submenu: [
        appCommand(labels.menu.appHelp, "openHelp", dispatch),
        appCommand(labels.menu.openLogs, "openLogs", dispatch),
        // Fork: the upstream update channel (GitHub Releases) is disabled.
        // ...(!isMac
        //   ? ([
        //       { type: "separator" },
        //       appCommand(
        //         labels.menu.checkForUpdates,
        //         "checkForUpdates",
        //         dispatch,
        //       ),
        //     ] satisfies MenuItemConstructorOptions[])
        //   : []),
      ],
    },
  );

  return template;
}

export function installApplicationMenu(options: ApplicationMenuOptions) {
  if ((options.platform ?? process.platform) !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  const template = buildApplicationMenuTemplate(options);
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export function installEditableContextMenu(window: BrowserWindow) {
  window.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    const flags = params.editFlags;
    Menu.buildFromTemplate([
      { role: "undo", enabled: flags.canUndo },
      { role: "redo", enabled: flags.canRedo },
      { type: "separator" },
      { role: "cut", enabled: flags.canCut },
      { role: "copy", enabled: flags.canCopy },
      { role: "paste", enabled: flags.canPaste },
      { type: "separator" },
      { role: "selectAll", enabled: flags.canSelectAll },
    ]).popup({
      window,
      frame: params.frame ?? undefined,
      x: params.x,
      y: params.y,
      sourceType: params.menuSourceType,
    });
  });
}
