import type { AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { TranscriptDisplayModeRow } from "../../../components/settings/TranscriptDisplayModeRow";
import { SettingsToggle } from "../../../components/ui";
import {
  ContextUsageDisplayRow,
  LargePasteThresholdRow,
  LinkOpenTargetRow,
  PreSendCompactRows,
  SettingsCard,
  SettingsRow,
} from "../primitives";
import { ContextStrategySettings } from "./ContextStrategySettings";

export function ConversationSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-stack">
      <SettingsCard title={t("settings.chatDisplay")} description={t("settings.chatDisplayCaption")}>
        <TranscriptDisplayModeRow settings={settings} saveSettings={saveSettings} />
        <ContextUsageDisplayRow settings={settings} saveSettings={saveSettings} />
      </SettingsCard>

      <ContextStrategySettings settings={settings} saveSettings={saveSettings} />

      <SettingsCard title={t("settings.chatInput")}>
        <SettingsRow
          title={t("settings.enterToSend")}
          description={t("settings.enterToSendDesc")}
        >
          <SettingsToggle
            checked={settings.enterToSend}
            label={t("settings.enterToSend")}
            onChange={() => void saveSettings({ enterToSend: !settings.enterToSend })}
          />
        </SettingsRow>
        <LargePasteThresholdRow settings={settings} saveSettings={saveSettings} />
        <LinkOpenTargetRow settings={settings} saveSettings={saveSettings} />
        <PreSendCompactRows settings={settings} saveSettings={saveSettings} />
      </SettingsCard>
    </div>
  );
}
