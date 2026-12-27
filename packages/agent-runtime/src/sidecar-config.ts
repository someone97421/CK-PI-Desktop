import {
  SESSION_THINKING_LEVELS,
  type SessionThinkingLevel,
  type ThinkingLevel,
} from "@pi-desktop/shared";

const THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const DEFAULT_REASONING_LEVELS: ThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
];

export function normalizeThinkingLevel(value: unknown): SessionThinkingLevel {
  return typeof value === "string" &&
    (SESSION_THINKING_LEVELS as readonly string[]).includes(value)
    ? (value as SessionThinkingLevel)
    : "omit";
}

export function normalizeSupportedThinkingLevels(
  value: unknown,
  supportsReasoning: boolean,
): ThinkingLevel[] {
  if (!supportsReasoning) return Array.isArray(value) && value.includes("off") ? ["off"] : [];
  if (!Array.isArray(value)) return [...DEFAULT_REASONING_LEVELS];
  const levels = value.filter(
    (level): level is ThinkingLevel =>
      typeof level === "string" &&
      THINKING_LEVELS.includes(level as ThinkingLevel),
  );
  return [...new Set(levels)];
}
