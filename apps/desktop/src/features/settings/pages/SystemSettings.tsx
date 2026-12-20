import type { AppSettings, ShortcutPlatform } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { ConfigTransferSection } from "../../../components/settings/ConfigTransferSection";
import { NetworkProxySection } from "../../../components/settings/NetworkProxySection";
import { SettingsToggle } from "../../../components/ui";
import { CloseBehaviorSection } from "../developer-sections";
import { SettingsCard, SettingsRow } from "../primitives";
import { StorageSettingsSection } from "../StorageSettingsSection";

export function SystemSettings({
  settings,
  saveSettings,
  platform,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  platform: ShortcutPlatform;
}) {
  const { t } = useTranslation();
  const menuLabel = t(platform === "darwin"
    ? "settings.temporaryWorkspaceContextMenuMac"
    : "settings.temporaryWorkspaceContextMenu");
  return (
    <div className="settings-stack">
      <NetworkProxySection settings={settings} saveSettings={saveSettings} />
      <StorageSettingsSection />
      <ConfigTransferSection />

      <SettingsCard title={t("settings.power")}>
        <SettingsRow title={t("settings.autoLaunch")} description={t("settings.autoLaunchDesc")}>
          <SettingsToggle
            checked={settings.autoLaunch === true}
            label={t("settings.autoLaunch")}
            onChange={() => void saveSettings({ autoLaunch: !settings.autoLaunch })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.silentStartup")} description={t("settings.silentStartupDesc")}>
          <SettingsToggle
            checked={settings.silentStartup === true}
            label={t("settings.silentStartup")}
            onChange={() => void saveSettings({ silentStartup: !settings.silentStartup })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.keepAwakeWhileRunning")} description={t("settings.keepAwakeWhileRunningDesc")}>
          <SettingsToggle
            checked={settings.keepAwakeWhileRunning !== false}
            label={t("settings.keepAwakeWhileRunning")}
            onChange={() => void saveSettings({
              keepAwakeWhileRunning: settings.keepAwakeWhileRunning === false,
            })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.preventScreenSleep")} description={t("settings.preventScreenSleepDesc")}>
          <SettingsToggle
            checked={settings.preventScreenSleep === true}
            label={t("settings.preventScreenSleep")}
            onChange={() => void saveSettings({ preventScreenSleep: !settings.preventScreenSleep })}
          />
        </SettingsRow>
        {(platform === "win32" || platform === "darwin") && (
          <SettingsRow
            title={menuLabel}
            description={t(platform === "darwin"
              ? "settings.temporaryWorkspaceContextMenuMacDesc"
              : "settings.temporaryWorkspaceContextMenuDesc")}
          >
            <SettingsToggle
              checked={settings.temporaryWorkspaceContextMenu !== false}
              label={menuLabel}
              onChange={() => void saveSettings({
                temporaryWorkspaceContextMenu: settings.temporaryWorkspaceContextMenu === false,
              })}
            />
          </SettingsRow>
        )}
      </SettingsCard>
      {platform !== "darwin" && <CloseBehaviorSection />}
    </div>
  );
}
