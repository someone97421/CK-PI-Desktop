import { app, BrowserWindow, dialog } from "electron";
import {
  APPEARANCE_MEDIA_KINDS,
  IPC,
  fileHostingWriteError,
  isFileHostingHostId,
  normalizeFileHostingSettings,
  type FileHostingTestInput,
  type AppearanceMediaKind,
  type AppSettings,
  type ConfigScope,
  type UpdatePreference,
} from "@pi-desktop/shared";
import { globalInstructionPath } from "@pi-desktop/agent-runtime";
import { exportConfig, importConfig } from "../config-transfer-dialog";
import { importProviderConfig } from "../provider-config-transfer";
import { AppearanceMediaStore, readAppearanceIconPath } from "../appearance-media";
import { changeDataDirectory, getDataDirectoryState, openDataDirectory } from "../data-directory";
import { WindowsAppearanceIcons } from "../windows-appearance-icons";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";
import type { LiveCallService } from "../live-voice/call-service";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import { setAutoLaunch } from "../auto-launch";

const CACHE_WARMING_SETTINGS = [
  "codemodeEnabled", "backgroundJobContinuationEnabled", "contextStrategy", "contextRetainedTurns", "defaultCommandShell", "jevEnabled",
  "runStatusReminderMinutes", "compactionProviderId", "compactionModelId",
  "defaultThinkingLevel", "compactionThinkingLevel",
  "defaultProviderId", "defaultModelId", "defaultMode", "language",
  "imageGeneration", "imageGenerationModels", "computerUse",
  "fileHosting", "audioEnhancement", "videoEnhancement",
] as const satisfies readonly (keyof AppSettings)[];

function cacheWarmingSettingsChanged(patch: unknown, before: AppSettings, after: AppSettings): boolean {
  if (!patch || typeof patch !== "object") return false;
  return CACHE_WARMING_SETTINGS.some(key => Object.hasOwn(patch, key) &&
    JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

export type SettingsIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  getMainWindow: () => BrowserWindow | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  clearComputerGrant: () => void;
  dataDir: string;
  normalizeSettings: (settings: unknown) => unknown;
  validateSettingsWrite: (settings: unknown) => any;
  testNetworkProxy: (settings: unknown) => Promise<unknown>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  currentNetworkProxy: () => unknown;
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    fontScale?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  applyPreventScreenSleep: (settings?: { preventScreenSleep?: unknown } | null) => void;
  applyKeepAwakeWhileRunning: (settings?: { keepAwakeWhileRunning?: unknown } | null) => void;
  applyTemporaryWorkspaceContextMenu: (settings?: { temporaryWorkspaceContextMenu?: unknown } | null) => Promise<void>;
  applyForegroundCacheWarming: (settings?: { foregroundCacheWarmingEnabled?: unknown } | null) => void;
  applyUpdatePreference: (preference: UpdatePreference) => void;
  resolveEffectiveCommandShell: () => Promise<unknown>;
  applyAppearanceIcon: (path: string | null) => void;
  liveCallService?: Pick<LiveCallService, "beginSettingsWrite" | "settingsWritten">;
};

/** Register app settings and command-shell channels. */
export function registerSettingsIpc({
  registrar,
  getHost,
  getSidecar,
  getMainWindow,
  sendToRenderer,
  clearComputerGrant,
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
  applyUpdatePreference,
  resolveEffectiveCommandShell,
  applyAppearanceIcon,
  liveCallService,
}: SettingsIpcDependencies): void {
  const systemIcons = new WindowsAppearanceIcons(dataDir);
  void app.whenReady().then(() => systemIcons.initialize()).catch((error) => systemIcons.reportError(error));
  const appearanceMedia = new AppearanceMediaStore(dataDir, (state) => {
    systemIcons.selectionChanged();
    applyAppearanceIcon(readAppearanceIconPath(dataDir));
    sendToRenderer(IPC.event.appearanceMediaChanged, state);
    for (const window of BrowserWindow.getAllWindows()) {
      if (window !== getMainWindow() && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IPC.event.appearanceMediaChanged, state);
      }
    }
  });
  const assertMediaKind = (value: unknown): AppearanceMediaKind => {
    if (typeof value !== "string" || !(APPEARANCE_MEDIA_KINDS as readonly string[]).includes(value)) {
      throw new Error("不支持的外观媒体类型");
    }
    return value as AppearanceMediaKind;
  };
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      return fn(...args);
    });
  };

  handle(IPC.invoke.settingsGet, async () => {
    if (!host) throw new Error("host unavailable");
    const settings = await host.call("settings.get");
    return normalizeSettings(settings);
  });

  handle(IPC.invoke.settingsDataDirectoryGet, async () => getDataDirectoryState(dataDir));
  handle(IPC.invoke.settingsDataDirectoryChange, async () => {
    if (!host) throw new Error("host unavailable");
    const settings = await host.call<AppSettings>("settings.get");
    return changeDataDirectory(dataDir, settings.language);
  });
  handle(IPC.invoke.settingsDataDirectoryOpen, async () => openDataDirectory(dataDir));
  handle(IPC.invoke.networkProxyTest, async (settings: unknown) => {
    return testNetworkProxy(settings);
  });
  handle(IPC.invoke.fileHostingTest, async (input: FileHostingTestInput) => {
    if (!isFileHostingHostId(input?.hostId)) throw new Error("未知文件托管平台");
    const problem = fileHostingWriteError(input?.settings);
    if (problem) throw new Error(problem);
    if (!sidecar) throw new Error("文件托管上传进程不可用");
    return sidecar.call("fileHosting.test", { hostId: input.hostId, settings: normalizeFileHostingSettings(input.settings) });
  });
  handle(IPC.invoke.fileHostingClearCache, async () => {
    if (sidecar) await sidecar.call("fileHosting.clearCache");
    return { ok: true };
  });

  const saveSettings = async (settings: unknown, owner: HostProcess | null) => {
    if (!owner) throw new Error("host unavailable");
    const validatedSettings = validateSettingsWrite(settings);
    const currentSettings = await owner.call<AppSettings>("settings.get");
    const prospectiveSettings = validatedSettings && typeof validatedSettings === "object" && !Array.isArray(validatedSettings)
      ? { ...currentSettings, ...(validatedSettings as Partial<AppSettings>) }
      : currentSettings;
    const temporaryWorkspaceSettingChanged =
      validatedSettings && typeof validatedSettings === "object" && !Array.isArray(validatedSettings) &&
      Object.prototype.hasOwnProperty.call(validatedSettings, "temporaryWorkspaceContextMenu");
    if (temporaryWorkspaceSettingChanged) {
      await applyTemporaryWorkspaceContextMenu(prospectiveSettings);
    }
    const releaseSettingsWrite = liveCallService?.beginSettingsWrite(prospectiveSettings);
    let result: { ok: true };
    const autoLaunchChanged = typeof validatedSettings?.autoLaunch === "boolean";
    let settingsSaved = false;
    try {
      if (autoLaunchChanged) {
        setAutoLaunch(validatedSettings.autoLaunch);
      }
      result = await owner.call<{ ok: true }>("settings.set", validatedSettings);
      settingsSaved = true;
      if (getHost() === owner) {
        if (validatedSettings?.computerUse && currentSettings.computerUse?.enabled &&
            JSON.stringify(currentSettings.computerUse) !== JSON.stringify(prospectiveSettings.computerUse)) {
          clearComputerGrant();
        }
        const invalidation = cacheWarmingSettingsChanged(validatedSettings, currentSettings, prospectiveSettings)
          ? getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined)
          : undefined;
        if (typeof validatedSettings?.foregroundCacheWarmingEnabled === "boolean") {
          applyForegroundCacheWarming(validatedSettings);
        }
        await invalidation;
      }
      await liveCallService?.settingsWritten(prospectiveSettings);
    } catch (error) {
      if (autoLaunchChanged && !settingsSaved) {
        try { setAutoLaunch(currentSettings.autoLaunch === true); } catch { }
      }
      if (temporaryWorkspaceSettingChanged) {
        try { await applyTemporaryWorkspaceContextMenu(currentSettings); } catch { }
      }
      throw error;
    } finally {
      releaseSettingsWrite?.();
    }
    const updatePreference = (validatedSettings as { updatePreference?: unknown })
      .updatePreference;
    if (updatePreference === "automatic" || updatePreference === "manual") {
      applyUpdatePreference(updatePreference);
    }
    if (typeof (validatedSettings as { keepAwakeWhileRunning?: unknown })
      .keepAwakeWhileRunning === "boolean") {
      applyKeepAwakeWhileRunning(validatedSettings as { keepAwakeWhileRunning: boolean });
    }
    if (typeof (validatedSettings as { preventScreenSleep?: unknown })
      .preventScreenSleep === "boolean") {
      applyPreventScreenSleep(validatedSettings as { preventScreenSleep: boolean });
    }
    await applyNetworkProxyFromAppSettings(prospectiveSettings);
    if (sidecar) {
      try {
        await sidecar.call("sidecar.configure", {
          hostBinary: owner.binaryPath,
          dataDir,
          networkProxy: currentNetworkProxy(),
          systemProxyRelayUrl: currentSystemProxyRelayUrl(),
        });
      } catch {
        // Sidecar will pick up PI_DESKTOP_PROXY_JSON on the next spawn.
      }
    }
    applyApplicationMenuSettings(prospectiveSettings);
    applyDeveloperMode(prospectiveSettings);
    return result;
  };
  handle(IPC.invoke.settingsSet, (settings: unknown) => saveSettings(settings, host));
  handle(IPC.invoke.appearanceMediaGet, () => appearanceMedia.getState());
  handle(IPC.invoke.appearanceSystemIconGet, () => systemIcons.getStatus());
  handle(IPC.invoke.appearanceSystemIconApply, () => systemIcons.applyAndRestart());
  handle(IPC.invoke.appearanceMediaSelect, async (rawKind: unknown) => {
    const kind = assertMediaKind(rawKind);
    const filters = kind === "icon"
      ? [{ name: "PNG 图标", extensions: ["png"] }]
      : [{ name: "主页媒体", extensions: ["png", "gif", "webp", "mp4", "webm"] }];
    const picked = await dialog.showOpenDialog({
      title: kind === "icon" ? "选择应用图标" : "选择主页媒体",
      properties: ["openFile"],
      filters,
    });
    if (picked.canceled || !picked.filePaths[0]) {
      return { canceled: true, state: await appearanceMedia.getState() };
    }
    const state = await appearanceMedia.replaceFromPath(kind, picked.filePaths[0]);
    return { state };
  });
  handle(IPC.invoke.appearanceMediaReset, async (rawKind: unknown) => {
    const kind = assertMediaKind(rawKind);
    const state = await appearanceMedia.reset(kind);
    return state;
  });

  // 文件操作和冲突确认留在主进程；不向渲染进程返回密钥。
  const configDependencies = (transferHost: HostProcess) => ({
    host: transferHost,
    instructionPath: globalInstructionPath(),
    isPackaged: app.isPackaged,
    saveSettings: (patch: Partial<AppSettings>) => saveSettings(patch, transferHost),
    validateSettings: validateSettingsWrite,
    appearanceMedia,
  });
  const notifyConfigImport = () => {
    sendToRenderer(IPC.event.pluginChanged, { reason: "subagent" });
    for (const window of BrowserWindow.getAllWindows()) {
      if (window !== getMainWindow() && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IPC.event.pluginChanged, { reason: "subagent" });
      }
    }
  };
  let transferring = false;
  const withConfig = async <T>(run: (deps: ReturnType<typeof configDependencies>) => Promise<T>) => {
    if (transferring) throw new Error("正在处理配置，请稍候");
    const transferHost = getHost();
    if (!transferHost) throw new Error("host unavailable");
    transferring = true;
    try {
      return await run(configDependencies(transferHost));
    } finally {
      transferring = false;
    }
  };
  const transfer = (scopes?: ConfigScope[], providerOnly = false) => withConfig(async deps => {
    const result = providerOnly
      ? await importProviderConfig({ getHost: () => deps.host, saveSettings: deps.saveSettings })
      : scopes === undefined ? await importConfig(deps) : await exportConfig(deps, scopes);
    if (scopes === undefined && !result.canceled) notifyConfigImport();
    return result;
  });
  handle(IPC.invoke.settingsExportConfig, (scopes: ConfigScope[]) => {
    if (!Array.isArray(scopes)) throw new Error("请选择导出范围");
    return transfer(scopes);
  });
  handle(IPC.invoke.settingsImportConfig, () => transfer());
  handle(IPC.invoke.providersImportConfig, () => transfer(undefined, true));

  handle(IPC.invoke.commandShellList, async () => resolveEffectiveCommandShell());
}
