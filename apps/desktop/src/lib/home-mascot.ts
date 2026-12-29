// builtin 是旧版外观设置保存的默认来源，不额外写入用户配置。
export const DEFAULT_MASCOT_PLUGIN = "local.glow-orb";
export const DEFAULT_MASCOT_SLOT = `${DEFAULT_MASCOT_PLUGIN}:orb`;

export function homeMascotSource(preferred: string | undefined, hasMedia: boolean, available: readonly string[]) {
  if ((!preferred || preferred === "media") && hasMedia) return "media";
  if (preferred && available.includes(preferred)) return preferred;
  if (available.includes(DEFAULT_MASCOT_SLOT)) return DEFAULT_MASCOT_SLOT;
  return hasMedia ? "media" : "";
}
