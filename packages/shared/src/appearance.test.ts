import { describe, expect, it } from "vitest";
import { APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX, isAppearanceSettings, normalizeAppearance, normalizeHexColor, resetModeAppearance } from "./appearance.js";

describe("optional appearance settings", () => {
  it("normalizes HEX without accepting partial or CSS values", () => {
    expect(normalizeHexColor(" #aBc ")).toBe("#AABBCC");
    expect(normalizeHexColor("#123aBc")).toBe("#123ABC");
    for (const value of ["abc", "#12", "#12345", "#12345678", "red", "var(--x)", null]) {
      expect(normalizeHexColor(value)).toBeUndefined();
    }
  });

  it("validates known colors and fonts while allowing future keys", () => {
    expect(isAppearanceSettings({})).toBe(true);
    expect(isAppearanceSettings({ light: { ui: { family: "'Inter', sans-serif", weight: 500 }, accent: "#abc", future: 1 } })).toBe(true);
    for (const value of [null, [], { light: [] }, { dark: { code: { weight: 1001 } } }, { light: { ui: { family: "x; color: red" } } }, { dark: { accent: "red" } }]) {
      expect(isAppearanceSettings(value)).toBe(false);
    }
  });

  it("normalizes corrupted optional fields without discarding future settings", () => {
    expect(normalizeAppearance(undefined)).toBeUndefined();
    expect(normalizeAppearance({ future: true, light: { accent: "#abc", background: "bad", ui: { family: "Inter", weight: 1001 }, future: 7 }, dark: null }))
      .toEqual({ future: true, light: { accent: "#AABBCC", ui: { family: "Inter" }, future: 7 } });
  });

  it("resets only the selected mode's known appearance fields", () => {
    const appearance = { light: { accent: "#ABCDEF", ui: { weight: 600 }, buttonHighlightRadius: 0, future: 1 }, dark: { background: "#121212", buttonHighlightRadius: 8 } };
    const settings = { theme: "system", fontFamily: "Inter", fontScale: 1.2, appearance, future: "keep" };
    const next = { ...settings, appearance: resetModeAppearance(appearance, "light") };
    expect(next).toEqual({ ...settings, appearance: { light: { future: 1 }, dark: appearance.dark } });
    expect(appearance.light.accent).toBe("#ABCDEF");
  });

  it("keeps valid button highlight radii and drops only invalid stored values", () => {
    for (const radius of [0, APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX]) {
      const appearance = { light: { buttonHighlightRadius: radius } };
      expect(isAppearanceSettings(appearance)).toBe(true);
      expect(normalizeAppearance(appearance)).toEqual(appearance);
    }
    for (const radius of [-1, 1.5, APPEARANCE_BUTTON_HIGHLIGHT_RADIUS_MAX + 1, "8"]) {
      const appearance = { light: { buttonHighlightRadius: radius, foreground: "#ABCDEF" } };
      expect(isAppearanceSettings(appearance)).toBe(false);
      expect(normalizeAppearance(appearance)).toEqual({ light: { foreground: "#ABCDEF" } });
    }
  });

  it("preserves the complete CSS weight range including variable fractional values", () => {
    for (const weight of [1, 50, 100, 350.5, 900, 950, 1000]) {
      const appearance = { dark: { code: { weight } } };
      expect(isAppearanceSettings(appearance)).toBe(true);
      expect(normalizeAppearance(appearance)).toEqual(appearance);
    }
    for (const weight of [0, -1, 1000.1, NaN, Infinity, "400"]) {
      expect(isAppearanceSettings({ light: { ui: { weight } } })).toBe(false);
    }
  });
});
