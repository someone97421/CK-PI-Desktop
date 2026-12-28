import { CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY } from "./trusted-extensions.js";
import type { ModelBinding } from "./types/models.js";

export const MIN_ADJUSTABLE_CONTEXT_WINDOW = 128_000;

export function isContextWindowAdjustable(ceiling: number): boolean {
  return Number.isSafeInteger(ceiling) && ceiling > MIN_ADJUSTABLE_CONTEXT_WINDOW;
}

export function minContextWindowPercent(ceiling: number): number {
  return isContextWindowAdjustable(ceiling) ? Math.ceil(MIN_ADJUSTABLE_CONTEXT_WINDOW * 100 / ceiling) : 100;
}

export function applyContextWindowPercent(ceiling: number, preference?: number | null) {
  const adjustable = isContextWindowAdjustable(ceiling);
  const minPercent = minContextWindowPercent(ceiling);
  const requested = typeof preference === "number" && Number.isFinite(preference) ? Math.round(preference) : 100;
  const percent = Math.min(100, Math.max(minPercent, requested));
  const effectiveWindow = percent === 100 ? ceiling : Math.round(ceiling * percent / 100);
  return { adjustable, minPercent, percent, effectiveWindow, capped: percent < 100 };
}

/** 旧版导出，仅供已有调用方兼容；内置策略共用动态触发线。 */
export const PI_DESKTOP_COMPACTION_RESERVE_FLOOR_TOKENS = 16_000;
export const PI_DESKTOP_COMPACTION_RESERVE_RATIO = 0.15;
export const PI_DESKTOP_COMPACTION_MAX_RESERVE_RATIO = 0.25;
/** 未手动设置输出长度时的触发比例，也是动态触发上界。 */
export const CODEX_AUTO_COMPACTION_TRIGGER_RATIO = 0.9;

export type BuiltinContextStrategyId =
  | typeof DEFAULT_CONTEXT_STRATEGY
  | typeof CODEX_CONTEXT_STRATEGY;

/** Normalize any strategy identifier to the built-in threshold policy it inherits. */
export function resolveBuiltinContextStrategy(
  strategy?: string,
): BuiltinContextStrategyId {
  return strategy === CODEX_CONTEXT_STRATEGY
    ? CODEX_CONTEXT_STRATEGY
    : DEFAULT_CONTEXT_STRATEGY;
}

/** 旧绑定未标来源时沿用手填语义；目录值和运行时兜底不参与压缩策略。 */
export function configuredMaxOutput(binding?: Pick<ModelBinding, "maxTokens" | "maxTokensSource"> | null) {
  return binding?.maxTokensSource === "catalog" ? undefined : positiveTokenCount(binding?.maxTokens);
}

/** 两种内置策略只在保留原文等方面有差异，自动触发统一按工作模型计算。 */
export function builtinAutoCompactionThresholdFor(
  effectiveWindow: number, _strategy?: string, maxOutput?: number,
): number {
  const window = Math.max(1, Math.round(effectiveWindow));
  const reserve = positiveTokenCount(maxOutput) ?? 0;
  return Math.max(Math.ceil(window * 0.8), Math.min(window - reserve, Math.floor(window * CODEX_AUTO_COMPACTION_TRIGGER_RATIO)));
}

export function piDesktopAutoCompactionThreshold(effectiveWindow: number, maxOutput?: number): number {
  return builtinAutoCompactionThresholdFor(effectiveWindow, DEFAULT_CONTEXT_STRATEGY, maxOutput);
}

export function codexAutoCompactionThreshold(effectiveWindow: number, maxOutput?: number): number {
  return builtinAutoCompactionThresholdFor(effectiveWindow, CODEX_CONTEXT_STRATEGY, maxOutput);
}

function positiveTokenCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.round(value));
}

/** Resolve the effective input capacity, bounded by any independent input limit. */
export function resolveEffectiveInputLimit(
  model: { inputLimit?: number; limit?: { context?: number; input?: number } },
  contextWindow: number,
): number {
  const explicitInput = positiveTokenCount(model.inputLimit);
  const limitInput = positiveTokenCount(model.limit?.input);
  const limitContext = positiveTokenCount(model.limit?.context);
  // `limit.input === limit.context` is a mirror of the context window (as in
  // `genericModelConfig`), not an independent input cap that should clamp a
  // different `contextWindow`. Only treat `limit.input` as an independent limit
  // when `limit.context` is absent or strictly larger than `limit.input`.
  const declaredInput =
    explicitInput ??
    (limitInput !== undefined && (limitContext === undefined || limitInput < limitContext)
      ? limitInput
      : undefined);
  return declaredInput === undefined
    ? contextWindow
    : Math.min(contextWindow, declaredInput);
}
