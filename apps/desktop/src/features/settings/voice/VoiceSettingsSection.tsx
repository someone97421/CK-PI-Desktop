import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_AUDIO_ENHANCEMENT_PROMPT, DEFAULT_VIDEO_ENHANCEMENT_PROMPT, type AppSettings, type ProviderPublic, type SessionThinkingLevel } from "@pi-desktop/shared";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { Button, Input, SettingsToggle, Textarea } from "../../../components/ui";
import { enhancementModels } from "../../chat/composer/voice-model";
import { SettingsCard, SettingsRow } from "../primitives";
import { RecordingSettings } from "./RecordingSettings";

type Enhancement = NonNullable<AppSettings["audioEnhancement"]>;
type Props = {
  settings: AppSettings;
  providers: ProviderPublic[];
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
};

export function VoiceSettingsSection(props: Props) {
  return (
    <div className="settings-stack">
      <RecordingSettings />
      <MediaEnhancement {...props} media="audio" />
      <MediaEnhancement {...props} media="video" />
    </div>
  );
}

function MediaEnhancement({ media, settings, providers, saveSettings }: Props & { media: "audio" | "video" }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const audio = media === "audio";
  const key = audio ? "audioEnhancement" : "videoEnhancement";
  const defaultPrompt = audio ? DEFAULT_AUDIO_ENHANCEMENT_PROMPT : DEFAULT_VIDEO_ENHANCEMENT_PROMPT;
  const promptTitle = t(audio ? "settings.recording.audioPrompt" : "settings.recording.videoPrompt");
  const config: Enhancement = settings[key] ?? {
    enabled: false, providerId: "", modelId: "", contextTurns: 2, prompt: defaultPrompt,
  };
  const choices = enhancementModels(providers, media).map(({ provider, model }) => ({
    id: JSON.stringify([provider.id, model.id]), label: `${provider.name} · ${model.alias || model.id}`,
    providerId: provider.id, modelId: model.id, thinkingLevels: model.thinkingLevels,
  }));
  const selected = choices.find(c => c.providerId === config.providerId && c.modelId === config.modelId);
  const levels: SessionThinkingLevel[] = ["omit", ...(selected?.thinkingLevels ?? [])];
  const thinkingLevel = levels.find(level => level === config.thinkingLevel) ?? "omit";
  const unavailable = !choices.length ? t(audio ? "settings.recording.audioEmpty" : "settings.recording.videoEmpty")
    : !selected && config.modelId ? t("settings.recording.unavailable") : undefined;

  function update(patch: Partial<Enhancement>) {
    setFailed(false);
    void saveSettings({ [key]: { ...config, ...patch } }).catch(() => setFailed(true));
  }

  return (
    <>
      <SettingsCard title={t(audio ? "settings.recording.audio" : "settings.recording.video")}
        description={t(audio ? "settings.recording.audioPriority" : "settings.recording.videoPriority")}>
        <SettingsRow title={t("settings.recording.model")} detail={unavailable}>
          <SettingsMenuSelect label={t("settings.recording.model")} disabled={!choices.length}
            value={selected?.id ?? ""} options={selected ? choices : [
              { id: "", label: t("settings.recording.select"), disabled: true }, ...choices,
            ]} onChange={id => {
              const next = choices.find(c => c.id === id);
              if (next) update({ providerId: next.providerId, modelId: next.modelId,
                thinkingLevel: next.thinkingLevels.find(level => level === thinkingLevel) ?? "omit" });
            }} />
        </SettingsRow>
        <SettingsRow title={t("extensions.subagents.thinking")}>
          <SettingsMenuSelect label={t("extensions.subagents.thinking")} disabled={levels.length === 1}
            value={thinkingLevel} options={levels.map(id => ({
              id, label: id === "omit" ? `omit · ${t("extensions.subagents.thinkingOmit")}` : id,
            }))} onChange={id => update({ thinkingLevel: levels.find(level => level === id) })} />
        </SettingsRow>
        <SettingsRow title={t("settings.recording.enable")} description={t("settings.recording.privacy")}>
          <SettingsToggle label={t("settings.recording.enable")} checked={config.enabled}
            disabled={!selected && !config.enabled} onChange={() => update({ enabled: !config.enabled })} />
        </SettingsRow>
        <SettingsRow title={t("settings.recording.turns")} description={t("settings.recording.turnsHint")}
          detail={invalid && <span role="alert" className="shortcut-error">{t("settings.recording.invalid")}</span>}>
          <div className="settings-number-control">
            <Input type="number" min={0} step={1} required inputMode="numeric" disabled={!config.modelId}
              key={config.contextTurns} defaultValue={config.contextTurns} aria-label={t("settings.recording.turns")}
              aria-invalid={invalid} onChange={() => setInvalid(false)}
              onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
              onBlur={({ currentTarget: field }) => {
                const next = field.valueAsNumber;
                if (!field.validity.valid || !Number.isSafeInteger(next)) {
                  setInvalid(true);
                  field.value = String(config.contextTurns);
                } else if (next !== config.contextTurns) update({ contextTurns: next });
              }} />
          </div>
        </SettingsRow>
        {failed && <div role="alert" className="shortcut-error">{t("settings.recording.saveFailed")}</div>}
      </SettingsCard>
      <SettingsCard title={promptTitle} action={
        <Button size="sm" variant="ghost" disabled={!config.modelId}
          onClick={() => {
            if (config.prompt !== defaultPrompt) update({ prompt: defaultPrompt });
          }}>
          {t("settings.recording.reset")}
        </Button>
      }>
        <Textarea rows={6} disabled={!config.modelId} aria-label={promptTitle}
          key={config.prompt} defaultValue={config.prompt} onBlur={({ currentTarget: field }) => {
            const prompt = field.value.trim() ? field.value : defaultPrompt;
            field.value = prompt;
            if (prompt !== config.prompt) update({ prompt });
          }} />
      </SettingsCard>
    </>
  );
}
