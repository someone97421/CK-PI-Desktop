import type { AppSettings, ShortcutPlatform } from "@pi-desktop/shared";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppearancePanels } from "../../../components/settings/AppearancePanels";
import { AppearanceMediaSection } from "../../../components/settings/AppearanceMediaSection";
import { FontSizeRow } from "../../../components/settings/FontSizeRow";
import { LanguageRow } from "../../../components/settings/LanguageRow";
import { MacosWindowTranslucencyRow } from "../../../components/settings/MacosWindowTranslucencyRow";
import { SidebarModulesSettings } from "../../../components/settings/SidebarModulesSettings";
import { StartupAnimationRows } from "../../../components/settings/StartupAnimationRows";
import { ThemeRow } from "../../../components/settings/ThemeRow";
import { getSettingsSaveError, subscribeSettingsSaveError } from "../../../lib/settings-save";
import { AppDisplayNameRow, SettingsCard } from "../primitives";

export function AppearanceSettings({
  settings,
  saveSettings,
  platform,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  platform: ShortcutPlatform;
}) {
  const { t } = useTranslation();
  const saveError = useSyncExternalStore(subscribeSettingsSaveError, getSettingsSaveError);
  return (
    <div className="settings-stack">
      <SettingsCard title={t("settings.interface")}>
        <AppDisplayNameRow settings={settings} saveSettings={saveSettings} />
        <ThemeRow settings={settings} saveSettings={saveSettings} />
        <LanguageRow settings={settings} saveSettings={saveSettings} />
        <FontSizeRow settings={settings} saveSettings={saveSettings} />
        {platform === "darwin" && (
          <MacosWindowTranslucencyRow settings={settings} saveSettings={saveSettings} />
        )}
      </SettingsCard>

      <SidebarModulesSettings settings={settings} saveSettings={saveSettings} />

      <SettingsCard title={t("settings.startup")}>
        <StartupAnimationRows settings={settings} saveSettings={saveSettings} />
      </SettingsCard>

      <div className="appearance-settings">
        {saveError && <p className="appearance-error" role="alert">{t("settings.appearanceSaveError")}</p>}
        <AppearancePanels key={settings.theme} settings={settings} saveSettings={saveSettings} />
        <AppearanceMediaSection settings={settings} saveSettings={saveSettings} />
      </div>
    </div>
  );
}
