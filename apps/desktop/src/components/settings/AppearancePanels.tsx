import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX,
  APPEARANCE_CONTRAST_MAX,
  APPEARANCE_CONTRAST_MIN,
  APPEARANCE_DEFAULT_COLORS,
  APPEARANCE_DEFAULT_CONTRAST,
  FONT_SCALE_STEP, MIN_FONT_SCALE, MAX_FONT_SCALE, normalizeFontScale, resolveFontScale,
  normalizeHexColor,
  resetModeAppearance,
  resolveAppearanceContrast,
  type AppSettings,
  type ModeAppearance,
} from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { DEFAULT_CODE_FONT, DEFAULT_UI_FONT, readableFontFamily } from "../../lib/fonts";
import { supportsSystemFonts } from "../../lib/settings-search";
import { FontFamilyRow } from "./FontFamilyRow";
import { FontWeightControl } from "./FontWeightControl";
import { IconMoon, IconSun } from "../icons";
import { useThemeMode } from "../Markdown";
import { Button, HelpIcon, SegmentedControl } from "../ui";
import { SettingsRange } from "../../features/settings/primitives";

const THEME_DEFAULT_RADIUS_STOP = APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX + 1;

function ColorField({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState(value);
  // Keep a valid shorthand editable even after its normalized value is saved.
  useEffect(() => setDraft((current) => normalizeHexColor(current) === value ? current : value), [value]);
  const valid = normalizeHexColor(draft);
  return (
    <div className="appearance-color-field">
      <label className="settings-row-title" htmlFor={id}>{label}</label>
      <div className="appearance-color-inputs">
        <input type="color" aria-label={t("settings.appearanceColorPicker", { label })}
          value={value} onChange={(event) => { setDraft(event.target.value.toUpperCase()); onChange(event.target.value.toUpperCase()); }} />
        <input id={id} type="text" className="field-input appearance-hex" value={draft}
          aria-label={`${label} HEX`} aria-invalid={!valid} aria-describedby={!valid ? `${id}-error` : undefined}
          spellCheck={false} autoComplete="off" maxLength={7}
          onChange={(event) => {
            setDraft(event.target.value);
            const color = normalizeHexColor(event.target.value);
            if (color) onChange(color);
          }}
          onBlur={() => { if (valid) setDraft(valid); }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(value);
            if (event.key === "Enter" && valid) setDraft(valid);
          }} />
      </div>
      {!valid && <span id={`${id}-error`} className="appearance-error">{t("settings.appearanceHexError")}</span>}
    </div>
  );
}

export function AppearancePanels({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const themeMode = useThemeMode();
  const [selection, setSelection] = useState<"light" | "dark">();
  const editing = selection ?? themeMode;
  const titles = { light: t("settings.appearanceLight"), dark: t("settings.appearanceDark") };
  const [resetVersion, setResetVersion] = useState({ light: 0, dark: 0 });
  const update = (mode: "light" | "dark", patch: Partial<ModeAppearance>, reset = false) => {
    const current = useAppStore.getState().settings ?? settings;
    return saveSettings({ appearance: reset ? resetModeAppearance(current.appearance, mode) : {
      ...current.appearance,
      [mode]: { ...current.appearance?.[mode], ...patch },
    } });
  };
  const scopes = [
    ["ui", "settings.appearanceUiFont", "settings.appearanceUiDesc"],
    ["content", "settings.appearanceContentFont", "settings.appearanceContentDesc"],
    ["code", "settings.appearanceCodeFont", "settings.appearanceCodeDesc"],
  ] as const;
  return (
    <div className="appearance-panels">
      <div className="appearance-panel-header">
        <div className="appearance-mode-picker">
          <SegmentedControl<"light" | "dark">
            label={t("settings.appearance")}
            value={editing}
            onChange={setSelection}
            options={[
              { value: "light", label: <><IconSun size={14} aria-hidden />{titles.light}</> },
              { value: "dark", label: <><IconMoon size={14} aria-hidden />{titles.dark}</> },
            ]}
          />
          <HelpIcon label={t("settings.appearanceAutoSave")} />
        </div>
        <Button variant="secondary" size="sm" aria-label={t("settings.appearanceResetMode", { mode: titles[editing] })}
          onClick={() => {
            setResetVersion((value) => ({ ...value, [editing]: value[editing] + 1 }));
            void update(editing, {}, true).catch(() => undefined);
          }}>{t("settings.appearanceReset")}</Button>
      </div>
      {(["light", "dark"] as const).map((mode) => {
        const panel = settings.appearance?.[mode] ?? {};
        const title = titles[mode];
        const contrast = resolveAppearanceContrast(panel.contrast ?? APPEARANCE_DEFAULT_CONTRAST[mode]);
        const radius = panel.buttonHighlightRadius;
        const radiusText = radius === undefined ? t("settings.appearanceButtonHighlightRadiusDefault") : `${radius} px`;
        return (
          <section key={mode} className="appearance-panel" aria-label={title} hidden={mode !== editing}>
            <div className="appearance-colors">
              {([
                ["accent", "settings.appearanceAccent"],
                ["background", "settings.appearanceBackground"],
                ["foreground", "settings.appearanceForeground"],
              ] as const).map(([key, label]) => (
                <ColorField key={`${key}-${resetVersion[mode]}`} label={t(label)}
                  value={panel[key] ?? APPEARANCE_DEFAULT_COLORS[mode][key]}
                  onChange={(value) => { void update(mode, { [key]: value }).catch(() => undefined); }} />
              ))}
            </div>

            <div className="appearance-range">
              <div className="settings-row-title">
                {t("settings.appearanceContrast")}
                <HelpIcon label={t("settings.appearanceContrastDesc")} />
              </div>
              <div className="appearance-range-slider">
                <SettingsRange
                  min={APPEARANCE_CONTRAST_MIN}
                  max={APPEARANCE_CONTRAST_MAX}
                  value={contrast}
                  label={t("settings.appearanceContrastMode", { mode: title })}
                  onChange={(value) => { void update(mode, { contrast: value }).catch(() => undefined); }}
                />
                <span className="appearance-range-value">{contrast}</span>
              </div>
            </div>
            <div className="appearance-range">
              <div className="settings-row-title">
                {t("settings.appearanceButtonHighlightRadius")}
                <HelpIcon label={t("settings.appearanceButtonHighlightRadiusDesc")} />
              </div>
              <div className="appearance-range-slider">
                <SettingsRange
                  min={0}
                  max={THEME_DEFAULT_RADIUS_STOP}
                  value={radius ?? THEME_DEFAULT_RADIUS_STOP}
                  label={t("settings.appearanceButtonHighlightRadiusMode", { mode: title })}
                  valueText={radiusText}
                  onChange={(value) => {
                    void update(mode, { buttonHighlightRadius: value === THEME_DEFAULT_RADIUS_STOP ? undefined : value }).catch(() => undefined);
                  }}
                />
                <span className="appearance-range-value">{radiusText}</span>
              </div>
            </div>
            <div className="appearance-range">
              <div className="settings-row-title">{t("settings.replyFontScale")}</div>
              <div className="appearance-range-slider">
                <SettingsRange min={MIN_FONT_SCALE * 100} max={MAX_FONT_SCALE * 100} step={FONT_SCALE_STEP * 100}
                  value={(panel.replyFontScale ?? resolveFontScale(settings)) * 100} label={t("settings.replyFontScale")}
                  onChange={(percent) => { void update(mode, { replyFontScale: normalizeFontScale(percent / 100) }).catch(() => undefined); }} />
                <span className="appearance-range-value">{Number(((panel.replyFontScale ?? resolveFontScale(settings)) * 100).toFixed(1))}%</span>
                <Button size="sm" variant="secondary" disabled={panel.replyFontScale === undefined}
                  onClick={() => { void update(mode, { replyFontScale: undefined }).catch(() => undefined); }}>{t("settings.followInterfaceSize")}</Button>
              </div>
            </div>
            {supportsSystemFonts && scopes.map(([scope, label, description]) => {
              const font = panel[scope];
              const fallback = scope === "code" ? DEFAULT_CODE_FONT : settings.fontFamily || DEFAULT_UI_FONT;
              const defaultLabel = scope === "code" ? t("settings.appearanceDefaultMono")
                : settings.fontFamily ? t("settings.appearanceLegacyFont", { font: readableFontFamily(settings.fontFamily) })
                  : t("settings.fontSystemDefault");
              const updateFont = (patch: NonNullable<ModeAppearance[typeof scope]>) => {
                const latest = useAppStore.getState().settings?.appearance?.[mode]?.[scope];
                return update(mode, { [scope]: { ...latest, ...patch } });
              };
              return <FontFamilyRow key={scope} title={t(label)} description={t(description)}
                settings={{ fontFamily: font?.family }} defaultFamily={fallback} defaultLabel={defaultLabel}
                saveSettings={(patch) => updateFont({ family: patch.fontFamily ?? "" })}
                weightControl={<FontWeightControl key={resetVersion[mode]} family={font?.family || fallback} value={font?.weight}
                  label={t("settings.appearanceWeightLabel", { scope: t(label) })}
                  onChange={(weight) => updateFont({ weight })} />} />;
            })}
          </section>
        );
      })}
    </div>
  );
}
