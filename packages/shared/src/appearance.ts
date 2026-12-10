import type { AppearanceFont, AppearanceSettings, ModeAppearance } from "./types/settings.js";
import { isFontScale } from "./font-size.js";

export const APPEARANCE_DEFAULT_COLORS = {
  light: { accent: "#6651D2", background: "#F1EEE5", foreground: "#444546" },
  dark: { accent: "#A0DC41", background: "#262628", foreground: "#D2C8BE" },
} as const;

export const APPEARANCE_DEFAULT_CONTRAST = { light: 50, dark: 75 } as const;

/** Slider bounds for a palette's surface-separation strength (see `contrast`). */
export const APPEARANCE_CONTRAST_MIN = 0;
export const APPEARANCE_CONTRAST_MAX = 100;
/** The built-in look: no surface or border amount is rewritten. */
export const APPEARANCE_CONTRAST_DEFAULT = 50;

export const APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX = 16;

const isButtonHighlightRadius = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) &&
  value >= 0 && value <= APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX;

export const isAppearanceContrast = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) &&
  value >= APPEARANCE_CONTRAST_MIN && value <= APPEARANCE_CONTRAST_MAX;

/** Reads the stored slider position; anything unusable means the default. */
export function resolveAppearanceContrast(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return APPEARANCE_CONTRAST_DEFAULT;
  return Math.min(APPEARANCE_CONTRAST_MAX, Math.max(APPEARANCE_CONTRAST_MIN, Math.round(value)));
}

export function normalizeHexColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const hex = value.trim();
  if (/^#[\da-f]{6}$/i.test(hex)) return hex.toUpperCase();
  if (/^#[\da-f]{3}$/i.test(hex)) {
    return `#${[...hex.slice(1)].map((digit) => digit + digit).join("")}`.toUpperCase();
  }
  return undefined;
}

export function resetModeAppearance(value: AppearanceSettings | undefined, mode: "light" | "dark"): AppearanceSettings {
  const panel = { ...value?.[mode] };
  for (const key of ["accent", "background", "foreground", "contrast", "buttonHighlightRadius", "replyFontScale", "ui", "content", "code"] as const) delete panel[key];
  return { ...value, [mode]: panel };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isAppearanceFontFamily = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 2048 && !/[;{}<>\u0000-\u001f]/.test(value);

export const isAppearanceFontWeight = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 1000;

/** Validate known fields only; future optional settings survive older clients. */
export function isAppearanceSettings(value: unknown): value is AppearanceSettings {
  if (!isObject(value)) return false;
  for (const mode of ["light", "dark"] as const) {
    const panel = value[mode];
    if (panel === undefined) continue;
    if (!isObject(panel)) return false;
    for (const key of ["accent", "background", "foreground"] as const) {
      if (panel[key] !== undefined && !normalizeHexColor(panel[key])) return false;
    }
    for (const scope of ["ui", "content", "code"] as const) {
      const font = panel[scope];
      if (font === undefined) continue;
      if (!isObject(font)) return false;
      if (font.family !== undefined && !isAppearanceFontFamily(font.family)) return false;
      if (font.weight !== undefined && !isAppearanceFontWeight(font.weight)) return false;
    }
    if (panel.contrast !== undefined && !isAppearanceContrast(panel.contrast)) return false;
    if (panel.buttonHighlightRadius !== undefined && !isButtonHighlightRadius(panel.buttonHighlightRadius)) return false;
    if (panel.replyFontScale !== undefined && !isFontScale(panel.replyFontScale)) return false;
  }
  return true;
}

/** Corrupt optional fields must not prevent booting or saving unrelated settings. */
export function normalizeAppearance(value: unknown): AppearanceSettings | undefined {
  if (!isObject(value)) return undefined;
  const result: AppearanceSettings = { ...value };
  for (const mode of ["light", "dark"] as const) {
    const raw = value[mode];
    if (raw === undefined) continue;
    if (!isObject(raw)) { delete result[mode]; continue; }
    const panel: ModeAppearance = { ...raw };
    for (const key of ["accent", "background", "foreground"] as const) {
      const color = normalizeHexColor(raw[key]);
      if (color) panel[key] = color;
      else delete panel[key];
    }
    for (const scope of ["ui", "content", "code"] as const) {
      const font = raw[scope];
      if (!isObject(font)) { delete panel[scope]; continue; }
      const normalized: AppearanceFont = { ...font };
      if (isAppearanceFontFamily(font.family)) normalized.family = font.family;
      else delete normalized.family;
      if (isAppearanceFontWeight(font.weight)) normalized.weight = font.weight;
      else delete normalized.weight;
      panel[scope] = normalized;
    }
    // A corrupt slider position is dropped rather than guessed at; the read path
    // treats a missing value as the default.
    if (!isAppearanceContrast(raw.contrast)) delete panel.contrast;
    if (!isButtonHighlightRadius(raw.buttonHighlightRadius)) delete panel.buttonHighlightRadius;
    if (!isFontScale(raw.replyFontScale)) delete panel.replyFontScale;
    result[mode] = panel;
  }
  return result;
}
