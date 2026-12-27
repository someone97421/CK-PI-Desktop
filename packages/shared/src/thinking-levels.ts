import {
  SESSION_THINKING_LEVELS,
  THINKING_LEVELS,
  modelWireIdsEqual,
  type SessionThinkingLevel,
  type ThinkingLevel,
} from "./types.js";

export function isSessionThinkingLevel(value: unknown): value is SessionThinkingLevel {
  return typeof value === "string" && (SESSION_THINKING_LEVELS as readonly string[]).includes(value);
}

/** 仅在实际使用应用默认绑定时覆盖模型自己的初始等级。 */
export function appDefaultThinkingLevel(
  settings: { defaultProviderId?: unknown; defaultModelId?: unknown; defaultThinkingLevel?: unknown } | null | undefined,
  providerId?: string,
  modelId?: string,
): SessionThinkingLevel | undefined {
  if (!providerId || !modelId || providerId !== settings?.defaultProviderId ||
      !isSessionThinkingLevel(settings.defaultThinkingLevel)) return undefined;
  return !settings.defaultModelId || (typeof settings.defaultModelId === "string" && modelWireIdsEqual(modelId, settings.defaultModelId))
    ? settings.defaultThinkingLevel : undefined;
}

/** Map omit onto bookkeeping `off` for APIs that only accept canonical levels. */
export function canonicalThinkingLevel(level: SessionThinkingLevel): ThinkingLevel {
  return level === "omit" ? "off" : level;
}

/** Composer menu: do-not-send first, then the binding's enabled canonical levels. */
export function sessionThinkingMenuLevels(
  available: readonly ThinkingLevel[] | undefined,
): SessionThinkingLevel[] {
  return ["omit", ...(available ?? [])];
}

export const bindingDefaultThinkingMenuLevels = sessionThinkingMenuLevels;

/** Keep a stored default when it is still a legal picker value. */
export function resolveBindingDefaultThinkingLevel(
  stored: SessionThinkingLevel | null | undefined,
  enabled: readonly ThinkingLevel[] | undefined,
): SessionThinkingLevel {
  return stored && stored !== "omit" && enabled?.includes(stored) ? stored : "omit";
}

export function highestSupportedThinkingLevel(
  levels: readonly ThinkingLevel[] | undefined,
): ThinkingLevel {
  const supported = new Set(levels ?? []);
  for (let index = THINKING_LEVELS.length - 1; index >= 0; index -= 1) {
    const level = THINKING_LEVELS[index];
    if (supported.has(level)) return level;
  }
  return "off";
}

/** Binding fields that seed a new draft or session thinking level. */
export type ThinkingLevelBindingSource = {
  thinkingLevels?: readonly ThinkingLevel[] | null;
  defaultThinkingLevel?: SessionThinkingLevel | null;
};

/**
 * Clamp a requested level onto an enabled ladder with the canonical
 * nearest-supported rule: walk up first, then down, then `off`.
 */
export function nearestSupportedThinkingLevel(
  requested: ThinkingLevel,
  levels: readonly ThinkingLevel[] | undefined,
): ThinkingLevel {
  const supported = new Set(levels ?? []);
  if (supported.size === 0) return "off";
  if (supported.has(requested)) return requested;
  const requestedIndex = THINKING_LEVELS.indexOf(requested);
  for (let index = requestedIndex; index < THINKING_LEVELS.length; index += 1) {
    const candidate = THINKING_LEVELS[index];
    if (supported.has(candidate)) return candidate;
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const candidate = THINKING_LEVELS[index];
    if (supported.has(candidate)) return candidate;
  }
  return "off";
}

/** 只沿用当前模型仍支持的显式默认值。 */
export function initialThinkingLevelForBinding(
  binding: ThinkingLevelBindingSource | null | undefined,
  fallbackLevels?: readonly ThinkingLevel[],
): SessionThinkingLevel {
  return resolveBindingDefaultThinkingLevel(binding?.defaultThinkingLevel, binding?.thinkingLevels ?? fallbackLevels);
}

export function initialThinkingLevelForUnmatchedModel(
  binding: ThinkingLevelBindingSource | null | undefined,
  fallbackLevels?: readonly ThinkingLevel[],
): SessionThinkingLevel {
  return resolveBindingDefaultThinkingLevel(
    binding?.defaultThinkingLevel,
    binding?.thinkingLevels?.length ? binding.thinkingLevels : fallbackLevels?.length ? fallbackLevels : THINKING_LEVELS,
  );
}

/** Published record a thinking-level candidate list can be derived from. */
export type PublishedThinkingSource = {
  reasoning?: boolean;
  supportedThinkingLevels?: readonly ThinkingLevel[];
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
};

/**
 * Levels a model actually publishes, in canonical order.
 *
 * The list represents the levels published by the catalog. Settings uses it to
 * seed known-model bindings and explain the catalog baseline; it is not a gate
 * on explicit levels a user configures for a proxy or newly released model.
 */
export function publishedThinkingLevels(
  model?: PublishedThinkingSource | null,
): ThinkingLevel[] {
  if (!model) return [];
  // ADR 0114: no published reasoning support is an empty list, never a token
  // `off` entry.
  // Capability projections spell a non-reasoning model as `["off"]`, which would
  // otherwise surface as one enableable level.
  if (model.reasoning === false) return [];
  const published = new Set<ThinkingLevel>(model.supportedThinkingLevels ?? []);
  if (published.size === 0 && model.thinkingLevelMap) {
    for (const [level, value] of Object.entries(model.thinkingLevelMap)) {
      if (value !== null && value !== undefined) published.add(level as ThinkingLevel);
    }
  }
  if (published.size === 0) {
    return model.reasoning === true ? ["low", "medium", "high"] : [];
  }
  return THINKING_LEVELS.filter((level) => published.has(level));
}
