import { CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY, pluginStrategyKey, resolveContextRetention, type AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect, type MenuSelectOption } from "../../../components/settings/SettingsMenuSelect";
import { Input } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { SettingsCard, SettingsRow } from "../primitives";

export function ContextStrategySettings({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const plugins = useAppStore((state) => state.plugins);
  const showToast = useAppStore((state) => state.showToast);
  const { contextStrategy, contextRetainedTurns: turns } = resolveContextRetention(settings);
  const builtin = contextStrategy === DEFAULT_CONTEXT_STRATEGY || contextStrategy === CODEX_CONTEXT_STRATEGY;
  const options: MenuSelectOption[] = [
    { id: "builtin", label: t("settings.contextPi") },
    ...plugins.flatMap((plugin) => (plugin.contextStrategies ?? []).map((strategy) => ({
      id: pluginStrategyKey(plugin.id, strategy.id), label: `${strategy.name} · ${plugin.name}`,
    }))),
  ];
  if (!builtin && !options.some((option) => option.id === contextStrategy)) {
    options.push({ id: contextStrategy, label: t("settings.contextUnavailable", { id: contextStrategy }), disabled: true });
  }

  const current = turns === "auto" ? "" : String(turns);
  const commit = async (input: HTMLInputElement) => {
    const next = input.value === "" ? "auto" : input.valueAsNumber;
    if (!input.validity.valid || (next !== "auto" && !Number.isSafeInteger(next)) || next === turns) {
      input.value = current;
      return;
    }
    try {
      await saveSettings(resolveContextRetention({ contextRetainedTurns: next }));
    } catch {
      input.value = current;
      showToast(t("settings.contextRetentionSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsCard title={t("settings.contextManagement")}>
      {options.length > 1 && (
        <SettingsRow title={t("settings.contextStrategy")} description={t("settings.contextStrategyDesc")}>
          <SettingsMenuSelect label={t("settings.contextStrategy")} value={builtin ? "builtin" : contextStrategy} options={options}
            onChange={(id) => void saveSettings(resolveContextRetention({
              contextStrategy: id === "builtin" ? undefined : id, contextRetainedTurns: turns,
            }))} />
        </SettingsRow>
      )}
      {builtin && (
        <SettingsRow title={t("settings.contextRetainedTurns")} description={t("settings.contextRetainedTurnsDesc")}>
          <div className="settings-number-control">
            <Input key={current} type="number" min={0} step={1} inputMode="numeric" defaultValue={current}
              placeholder={t("settings.contextRetainedTurnsAuto")} aria-label={t("settings.contextRetainedTurns")}
              onBlur={(event) => void commit(event.currentTarget)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              }} />
          </div>
        </SettingsRow>
      )}
    </SettingsCard>
  );
}
