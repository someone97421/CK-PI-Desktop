import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { THINKING_LEVELS, sessionThinkingMenuLevels, imageGenerationBindings, type SubagentThinkingLevel, type ProviderPublic } from "@pi-desktop/shared";
import { thinkingProviderForModel } from "../../features/chat/composer/model";
import { providerThinkingLevels } from "../../lib/session-thinking";
import { useAppStore } from "../../stores/app-store";
import { Button, Field } from "../ui";
import { SubagentModelPicker } from "./SubagentModelPicker";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import {
  groupSubagentModelChoices,
  subagentModelDisplay,
  subagentModelSelectValue,
  type SubagentModelChoice,
} from "./subagent-models";

export function SubagentThinkingSelect({ choice, providers, value, label, inheritLabel, onChange }: {
  choice?: Pick<SubagentModelChoice, "providerId" | "modelId"> | null;
  providers: readonly ProviderPublic[];
  value: SubagentThinkingLevel | "";
  label: string;
  inheritLabel: string;
  onChange: (level: SubagentThinkingLevel | "") => void;
}) {
  const { t } = useTranslation();
  const catalog = useAppStore((state) => choice && state.providerModels[choice.providerId]);
  const provider = providers.find((entry) => entry.id === choice?.providerId);
  // 跟随会话或尚不能解析的模型，没有固定能力表，保留用户的显式偏好。
  const levels = sessionThinkingMenuLevels(provider && choice
    ? providerThinkingLevels(thinkingProviderForModel(provider, choice.modelId, catalog ?? undefined))
    : THINKING_LEVELS);
  return <SettingsMenuSelect
    fullWidth
    label={label}
    value={value && !levels.includes(value) ? "omit" : value}
    onChange={(id) => onChange(levels.find((level) => level === id) ?? "")}
    options={[
      { id: "", label: inheritLabel },
      ...levels.map((id) => ({ id, label: id === "omit" ? t("extensions.subagents.thinkingOmit") : id })),
    ]}
  />;
}

/** Ordered alternatives use the same configured-model catalog as the primary. */
export function SubagentFallbackModels({ primary, values, choices, providers, thinkingLevels, onChange, onThinkingChange }: {
  primary: string;
  values: string[];
  choices: SubagentModelChoice[];
  providers: readonly ProviderPublic[];
  thinkingLevels: Record<string, SubagentThinkingLevel>;
  onThinkingChange: (pin: string, level: SubagentThinkingLevel | "") => void;
  onChange: (values: string[]) => void;
}) {
  const { t } = useTranslation();
  // Read the settings slices and the discovered catalog through reactive
  // subscriptions: getState() here kept stale metadata when the catalog
  // slice swapped providerModels without re-rendering this component.
  const settings = useAppStore((state) => state.settings);
  const providerModels = useAppStore((state) => state.providerModels);
  const images = useMemo(
    () => imageGenerationBindings(
      settings?.imageGenerationModels,
      settings?.imageGeneration,
    ),
    [settings?.imageGenerationModels, settings?.imageGeneration],
  );
  const selected = new Set([primary, ...values].map((pin) => subagentModelSelectValue(pin, choices, providers)));
  const available = choices.filter((choice) => !selected.has(choice.value));
  const showMcpHint = available.some((choice) => choice.value.startsWith("mcp:")) || values.some((pin) => pin.startsWith("mcp:"));
  const rows = values.map((pin) => {
    const choice = subagentModelDisplay(pin, providers, images, providerModels, choices);
    return { choice, text: choice ? `${choice.providerName}/${choice.modelName ?? choice.modelId}` : pin };
  });
  const move = (index: number, delta: number) => {
    const next = [...values];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    onChange(next);
  };
  return (
    <Field
      label={t("extensions.subagents.fallbackModels")}
      hint={showMcpHint
        ? `${t("extensions.subagents.fallbackModelsHint")} ${t("extensions.subagents.fallbackModelsMcpHint")}`
        : t("extensions.subagents.fallbackModelsHint")}
    >
      <ol className="space-y-2">
        {values.map((pin, index) => {
          const { choice, text } = rows[index];
          const duplicate = rows.some((other, position) => position !== index && other.text === text);
          const sameProvider = choice && rows.some((other, position) =>
            position !== index && other.text === text && other.choice?.providerId === choice.providerId);
          const identity = duplicate
            ? `${text} (${!choice || sameProvider ? `${index + 1}: ${pin}` : choice.providerId})`
            : text;
          const status = choice?.status ?? "unavailable";
          const label = status === "available" ? identity : `${identity} (${t(
            status === "disabled" ? "settings.providerDisabledBadge" : "settings.catalogSourceEmpty",
          )})`;
          return (
            <li key={`${index}:${pin}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2">
              <span className="min-w-0 flex-1 break-all text-sm">{index + 1}. {label}</span>
              <Button size="sm" variant="secondary" disabled={index === 0} onClick={() => move(index, -1)}
                aria-label={t("extensions.subagents.fallbackMoveUp", { model: label })}>↑</Button>
              <Button size="sm" variant="secondary" disabled={index === values.length - 1} onClick={() => move(index, 1)}
                aria-label={t("extensions.subagents.fallbackMoveDown", { model: label })}>↓</Button>
              <Button size="sm" variant="secondary" onClick={() => onChange(values.filter((_, position) => position !== index))}
                aria-label={t("extensions.subagents.fallbackRemove", { model: label })}>×</Button>
              <div className="w-full">
                <SubagentThinkingSelect
                  choice={choice}
                  providers={providers}
                  label={`${label} · ${t("extensions.subagents.thinking")}`}
                  inheritLabel={t("extensions.subagents.fallbackThinkingInherit")}
                  value={thinkingLevels[pin] ?? ""}
                  onChange={(level) => onThinkingChange(pin, level)}
                />
              </div>
            </li>
          );
        })}
      </ol>
      <SubagentModelPicker
        value=""
        groups={groupSubagentModelChoices(available)}
        orphanPin={null}
        allowInherit={false}
        disabled={available.length === 0}
        label={t("extensions.subagents.fallbackAdd")}
        emptyLabel={t("extensions.subagents.fallbackAdd")}
        onChange={(pin) => onChange([...values, pin])}
      />
    </Field>
  );
}
