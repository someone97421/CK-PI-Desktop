import type { AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "../../../components/ui";
import { TranscriptDisplayModeRow } from "../../../components/settings/TranscriptDisplayModeRow";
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
        <SettingsRow title={t("settings.enterToSend")}>
          <SegmentedControl
            value={settings.enterToSend ? "enter" : "mod-enter"}
            onChange={(value) => void saveSettings({ enterToSend: value === "enter" })}
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod-enter", label: "⌘/Ctrl+Enter" },
            ]}
            label={t("settings.enterToSend")}
            role="group"
          />
        </SettingsRow>
        <LargePasteThresholdRow settings={settings} saveSettings={saveSettings} />
        <LinkOpenTargetRow settings={settings} saveSettings={saveSettings} />
        <PreSendCompactRows settings={settings} saveSettings={saveSettings} />
      </SettingsCard>
    </div>
  );
}
