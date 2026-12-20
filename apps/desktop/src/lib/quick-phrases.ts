import type { AppSettings, QuickPhrase } from "@pi-desktop/shared";

const LEGACY_KEY = "pi.desktop.quickPhrases";
const EMPTY: readonly QuickPhrase[] = [];

export function selectQuickPhrases(state: { settings?: AppSettings }) {
  return state.settings?.quickPhrases ?? EMPTY;
}

function isQuickPhrase(entry: unknown): entry is QuickPhrase {
  return !!entry && typeof entry === "object" &&
    "id" in entry && typeof entry.id === "string" && !!entry.id &&
    "title" in entry && typeof entry.title === "string" && !!entry.title.trim() &&
    "body" in entry && typeof entry.body === "string" && !!entry.body.trim();
}

/** 仅在启动读取设置后迁移；数据库中的空列表也优先于旧缓存。 */
export async function migrateQuickPhrases<T extends AppSettings>(
  settings: T,
  save: (patch: Partial<AppSettings>) => Promise<unknown>,
  warn: (key: "settings.quickPhraseReadFailed" | "settings.quickPhraseMigrationFailed") => void,
): Promise<T> {
  if (settings.quickPhrases !== undefined) return settings;
  let raw: string | null;
  let phrases: QuickPhrase[];
  try {
    raw = localStorage.getItem(LEGACY_KEY);
    if (raw === null) return settings;
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) throw new Error("快捷短语格式无效");
    phrases = entries.filter(isQuickPhrase);
    if (phrases.length !== entries.length) {
      warn("settings.quickPhraseReadFailed");
      return phrases.length ? { ...settings, quickPhrases: phrases } : settings;
    }
  } catch {
    warn("settings.quickPhraseReadFailed");
    return settings;
  }
  try {
    await save({ quickPhrases: phrases });
    if (localStorage.getItem(LEGACY_KEY) === raw) localStorage.removeItem(LEGACY_KEY);
  } catch {
    warn("settings.quickPhraseMigrationFailed");
  }
  return { ...settings, quickPhrases: phrases };
}
