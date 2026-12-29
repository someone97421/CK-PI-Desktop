import type { AppSettings, GlobalPermissionMode, ProviderPublic } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { SegmentedControl, SettingsToggle } from "../../../components/ui";
import { resolveSessionAutoArchiveDays, SESSION_AUTO_ARCHIVE_DAYS } from "../../../lib/session-auto-archive";
import { GoalBudgetSettingsRow } from "../../modes/GoalBudgetSettingsRow";
import { ComputerUseSettings } from "../computer-use/ComputerUseSettings";
import {
  AskToolTimeoutRow,
  CommandShellRow,
  ProviderRetryCountRow,
  RunStatusReminderRow,
  SettingsCard,
  SettingsRow,
} from "../primitives";
import { ProviderRetrySettings } from "./ProviderRetrySettings";

export function AgentBehaviorSettings({
  settings,
  saveSettings,
  providers,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  providers: ProviderPublic[];
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-stack">
      <SettingsCard title={t("settings.sessionDefaults")} description={t("settings.sessionDefaultsCaption")}>
        <SettingsRow title={t("settings.mode")} description={t("settings.modeDesc")}>
          <SegmentedControl
            value={settings.defaultMode === "ptc" ? "ptc" : "agent"}
            onChange={(value) => void saveSettings({ defaultMode: value })}
            options={[
              { value: "agent", label: t("settings.modeAgent") },
              { value: "ptc", label: t("settings.modePtc") },
            ]}
            label={t("settings.mode")}
            role="group"
          />
        </SettingsRow>
        <GoalBudgetSettingsRow settings={settings} saveSettings={saveSettings} />
        <SettingsRow title={t("settings.sessionArtifactsEnabled")} description={t("settings.sessionArtifactsEnabledHint")}>
          <SettingsToggle
            checked={settings.sessionArtifactsEnabled === true}
            label={t("settings.sessionArtifactsEnabled")}
            onChange={() => void saveSettings({ sessionArtifactsEnabled: settings.sessionArtifactsEnabled !== true })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.permissionMode")} description={t("settings.permissionModeDesc")}>
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.permissionMode")}
            value={settings.defaultPermissionMode ?? "auto"}
            onChange={(mode) => void saveSettings({ defaultPermissionMode: mode as GlobalPermissionMode })}
            options={[
              { id: "ask", label: t("settings.permissionModeAsk") },
              { id: "accept-edits", label: t("settings.permissionModeAcceptEdits") },
              { id: "auto", label: t("settings.permissionModeAuto") },
            ]}
          />
        </SettingsRow>
        <CommandShellRow settings={settings} saveSettings={saveSettings} />
      </SettingsCard>

      <SettingsCard title={t("settings.sessions")}>
        <SettingsRow title={t("settings.sessionAutoArchive")} description={t("settings.sessionAutoArchiveDesc")}>
          <SettingsMenuSelect
            label={t("settings.sessionAutoArchive")}
            value={String(resolveSessionAutoArchiveDays(settings.sessionAutoArchiveDays) ?? "off")}
            options={[
              { id: "off", label: t("settings.sessionAutoArchiveOff") },
              ...SESSION_AUTO_ARCHIVE_DAYS.map(days => ({ id: String(days), label: t("settings.sessionAutoArchiveDays", { days }) })),
            ]}
            onChange={(id) => {
              const days = resolveSessionAutoArchiveDays(Number(id));
              if (id === "off" || days) void saveSettings({ sessionAutoArchiveDays: days ?? null });
            }}
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={t("settings.execution")}>
        <SettingsRow title={t("settings.foregroundCacheWarming")} description={t("settings.foregroundCacheWarmingDesc")}>
          <SettingsToggle
            checked={settings.foregroundCacheWarmingEnabled === true}
            label={t("settings.foregroundCacheWarming")}
            onChange={() => void saveSettings({ foregroundCacheWarmingEnabled: settings.foregroundCacheWarmingEnabled !== true })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.backgroundJobContinuation")} description={t("settings.backgroundJobContinuationDesc")}>
          <SettingsToggle
            checked={settings.backgroundJobContinuationEnabled !== false}
            label={t("settings.backgroundJobContinuation")}
            onChange={() => void saveSettings({ backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled === false })}
          />
        </SettingsRow>
        <ProviderRetryCountRow settings={settings} saveSettings={saveSettings} />
        <RunStatusReminderRow settings={settings} saveSettings={saveSettings} />
        <AskToolTimeoutRow settings={settings} saveSettings={saveSettings} />
      </SettingsCard>

      <ProviderRetrySettings rules={settings.providerRetryRules ?? []} saveSettings={saveSettings} />

      <ComputerUseSettings t={t} settings={settings} providers={providers} saveSettings={saveSettings} />
    </div>
  );
}
