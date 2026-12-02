import { isSubagentStyle, resolveSubagentStyle, type AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { SettingsRow } from "../primitives";

export function ChatSettingsSubagentStyle({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  return <SettingsRow title={t("settings.subagentStyle")} description={t("settings.subagentStyleDesc")}>
    <SettingsMenuSelect label={t("settings.subagentStyle")} value={resolveSubagentStyle(settings)}
      options={[
        { id: "transcript", label: t("settings.subagentStyleTranscript") },
        { id: "rows", label: t("settings.subagentStyleRows") },
        { id: "bar", label: t("settings.subagentStyleBar") },
      ]}
      onChange={(value) => {
        if (isSubagentStyle(value)) void saveSettings({ subagentStyle: value });
      }} />
  </SettingsRow>;
}
