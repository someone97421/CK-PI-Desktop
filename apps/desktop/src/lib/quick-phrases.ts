import { useMemo, useSyncExternalStore } from "react";

export type QuickPhrase = { id: string; title: string; body: string };

const KEY = "pi.desktop.quickPhrases";

function read() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function parse(raw: string | null): QuickPhrase[] {
  if (!raw) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return [];
    return entries.filter((entry): entry is QuickPhrase =>
      entry !== null && typeof entry === "object" &&
      typeof entry.id === "string" && !!entry.id &&
      typeof entry.title === "string" && !!entry.title.trim() &&
      typeof entry.body === "string" && !!entry.body.trim(),
    );
  } catch {
    return [];
  }
}

function subscribe(notify: () => void) {
  window.addEventListener(KEY, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(KEY, notify);
    window.removeEventListener("storage", notify);
  };
}

export function useQuickPhrases(): readonly QuickPhrase[] {
  const raw = useSyncExternalStore(subscribe, read);
  return useMemo(() => parse(raw), [raw]);
}

export function saveQuickPhrases(phrases: readonly QuickPhrase[]) {
  localStorage.setItem(KEY, JSON.stringify(phrases));
  // 原生 storage 事件只通知其他窗口。
  window.dispatchEvent(new Event(KEY));
}
