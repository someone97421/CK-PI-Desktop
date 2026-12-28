/**
 * Context thresholds derived from the active model's window.
 *
 * The session runtime and its subagents must arrive at the same numbers: a
 * child that computed a looser budget than its parent would keep issuing
 * requests the parent already considers unsafe. Both therefore read the
 * formula from here instead of each owning a copy that can drift.
 *
 * Deliberately dependency-light — token estimation uses the pi-ai utility
 * boundary through the desktop-owned compatibility adapter, so this module
 * stays usable from any runtime context and can never form a cycle with
 * `runtime.ts`.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { builtinAutoCompactionThresholdFor, resolveEffectiveInputLimit } from "@pi-desktop/shared";
export {
  builtinAutoCompactionThresholdFor, resolveEffectiveInputLimit, resolveBuiltinContextStrategy,
  piDesktopAutoCompactionThreshold, codexAutoCompactionThreshold, type BuiltinContextStrategyId,
  PI_DESKTOP_COMPACTION_RESERVE_FLOOR_TOKENS, PI_DESKTOP_COMPACTION_RESERVE_RATIO,
  PI_DESKTOP_COMPACTION_MAX_RESERVE_RATIO, CODEX_AUTO_COMPACTION_TRIGGER_RATIO,
} from "@pi-desktop/shared";
import { estimateContextTokens } from "./pi-runtime-estimates.js";
import { DEFAULT_CONTEXT_WINDOW } from "./provider-binding.js";

/**
 * Legacy reserve-floor constant retained for callers that reference the old
 * 16,384-token floor; strategy thresholds and request safety headroom now
 * live in separate constants below (issue #3114).
 */
export const COMPACTION_RESERVE_FLOOR_TOKENS = 16_384;
/**
 * Host-owned request safety headroom between `hardLimit` and the effective
 * input limit (issue #3114). Decoupled from `model.maxTokens` — actual output
 * tokens are clamped dynamically by `clampOutputToContext` — while remaining
 * strictly above both built-in automatic compaction thresholds (<= 90%).
 */
export const REQUEST_SAFETY_RESERVE_FLOOR_TOKENS = 4_096;
export const REQUEST_SAFETY_RESERVE_RATIO = 0.05;
export const REQUEST_SAFETY_MAX_RESERVE_RATIO = 0.08;
/**
 * Retained-tail target as a share of the safe budget, bounded so a 32K window
 * still keeps a usable tail and a 1M window does not carry the whole session
 * forward. A single fixed token count cannot serve both.
 */
export const COMPACTION_KEEP_RECENT_RATIO = 0.2;
export const COMPACTION_MIN_KEEP_RECENT_TOKENS = 8_000;
export const COMPACTION_MAX_KEEP_RECENT_TOKENS = 64_000;
/**
 * Cap on the user messages carried across a compaction boundary, matching
 * Codex's `COMPACT_USER_MESSAGE_MAX_TOKENS`. Clamped against the safe budget so
 * a small model window is not filled by retention alone.
 */
export const COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS = 20_000;

/**
 * 工作模型的有效输入窗口和手动输出上限决定触发线。硬上限独立，
 * 实际请求的输出额度仍由 clampOutputToContext 按剩余空间裁剪。
 */
export type ContextBudget = {
  /** Estimated tokens in the reconstructed model context. */
  tokens: number;
  /** 绑定后的有效上下文窗口。 */
  contextWindow: number;
  /** Effective input-token limit (capped by independent model input limit when declared). */
  inputLimit: number;
  configuredMaxOutput?: number;
  /** Point where an uncompacted provider request is no longer allowed. */
  hardLimit: number;
  /** Automatic compaction trigger for the active strategy, capped at `hardLimit`. */
  autoCompactAt: number;
  /** Safety headroom reserved between `hardLimit` and `inputLimit`. */
  requestHeadroom: number;
  /** Approximate recent-context tokens a checkpoint should retain. */
  keepRecentTokens: number;
};

/** Fallback trigger ratio when a caller supplies only `{ hardLimit }`. */
export const AUTO_COMPACTION_TRIGGER_RATIO = 0.9;

function positiveTokenCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.round(value));
}

/** 优先复用工作模型的预算，只有不完整的预算才需要推算。 */
export function automaticCompactionThresholdFor(
  budget: Pick<ContextBudget, "hardLimit"> & Partial<ContextBudgetLimits>,
  strategy?: string,
): number {
  const hardLimit = Math.max(1, Math.round(budget.hardLimit));
  const trigger = positiveTokenCount(budget.autoCompactAt);
  if (trigger !== undefined) return Math.min(trigger, hardLimit);
  const window = positiveTokenCount(budget.inputLimit) ?? positiveTokenCount(budget.contextWindow) ??
    (budget.requestHeadroom !== undefined && Number.isFinite(budget.requestHeadroom)
      ? hardLimit + Math.max(0, budget.requestHeadroom) : undefined);
  return window === undefined ? Math.max(1, Math.floor(hardLimit * AUTO_COMPACTION_TRIGGER_RATIO))
    : Math.min(hardLimit, builtinAutoCompactionThresholdFor(window, strategy, budget.configuredMaxOutput));
}

/**
 * The only model facts the budget depends on. Kept structural and optional so a
 * pi-ai `Model` passes directly, while a catalog entry that never reported a
 * window still falls back to the package defaults instead of producing NaN.
 */
export type ContextBudgetModel = {
  contextWindow?: number;
  /** 未设置有效窗口时采用的目录值。 */
  catalogContextWindow?: number;
  /** Independent input-token limit (e.g. models.dev `limit.input < limit.context`). */
  limit?: { context?: number; input?: number };
  /** Explicit independent input-token limit override. */
  inputLimit?: number;
  maxTokens?: number;
  configuredMaxOutput?: number;
};

/**
 * Estimation input. A full pi-ai `Model` additionally carries the replay
 * identity (`api`/`provider`/`id`) that hosted-search token estimation needs,
 * which is why it is named on its own next to the partial window facts above.
 */
export type ContextBudgetModelInput = ContextBudgetModel | Model<Api>;

/** Thresholds only, for callers that already know their own token count. */
export type ContextBudgetLimits = Omit<ContextBudget, "tokens">;

/** 绑定已选择有效窗口，目录值只用于缺省回退。 */
export function resolveEffectiveContextWindow(model: ContextBudgetModel): number {
  return positiveTokenCount(model.contextWindow) ?? positiveTokenCount(model.catalogContextWindow) ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * Derive the separated request-safety, automatic-compaction, and retention
 * thresholds for a model window without estimating message tokens.
 */
export function contextBudgetLimitsFor(
  model: ContextBudgetModel,
  strategy?: string,
): ContextBudgetLimits {
  const contextWindow = resolveEffectiveContextWindow(model);
  const inputLimit = resolveEffectiveInputLimit(model, contextWindow);
  const safetyReserve = Math.min(
    Math.max(
      REQUEST_SAFETY_RESERVE_FLOOR_TOKENS,
      Math.ceil(inputLimit * REQUEST_SAFETY_RESERVE_RATIO),
    ),
    Math.floor(inputLimit * REQUEST_SAFETY_MAX_RESERVE_RATIO),
  );
  const requestHeadroom = Math.min(inputLimit - 1, safetyReserve);
  const hardLimit = Math.max(1, inputLimit - requestHeadroom);
  const configuredMaxOutput = positiveTokenCount(model.configuredMaxOutput);
  const autoCompactAt = Math.max(
    1,
    Math.min(builtinAutoCompactionThresholdFor(inputLimit, strategy, configuredMaxOutput), hardLimit),
  );
  const keepRecentTokens = Math.min(
    Math.max(
      COMPACTION_MIN_KEEP_RECENT_TOKENS,
      Math.min(
        COMPACTION_MAX_KEEP_RECENT_TOKENS,
        Math.floor(hardLimit * COMPACTION_KEEP_RECENT_RATIO),
      ),
    ),
    // A retained tail wider than half the safe budget would leave the summary
    // no room, so the min/max clamp above never wins on a small window.
    Math.max(1, Math.floor(hardLimit * 0.5)),
  );
  return {
    contextWindow,
    inputLimit,
    ...(configuredMaxOutput !== undefined ? { configuredMaxOutput } : {}),
    hardLimit,
    autoCompactAt,
    requestHeadroom,
    keepRecentTokens,
  };
}

/**
 * Token estimate of `messages` as the target model will carry them.
 *
 * Hosted search is model-dependent: the Responses adapter replays a
 * `web_search_call` only for the model that produced it, so `api` is the
 * discriminant that says whether a target model is known at all. A caller with
 * partial model facts (a catalog entry, a caller test) has no target and keeps
 * the conservative estimate — every search block is charged rather than
 * assumed away.
 */
function estimateContextTokensFor(
  model: ContextBudgetModelInput,
  messages: AgentMessage[],
): ReturnType<typeof estimateContextTokens> {
  return "api" in model
    ? estimateContextTokens(messages, model)
    : estimateContextTokens(messages);
}

/** Thresholds for a model window and strategy, plus the estimated size of `messages`. */
export function contextBudgetFor(
  model: ContextBudgetModelInput,
  messages: AgentMessage[],
  strategy?: string,
): ContextBudget {
  return {
    tokens: estimateContextTokensFor(model, messages).tokens,
    ...contextBudgetLimitsFor(model, strategy),
  };
}

/**
 * Cap on the active user message a checkpoint carries forward. Codex uses a
 * flat 20k; the clamp keeps a small model window from being filled by
 * retention alone, which would leave the summary no room.
 */
export function retainedUserMessageBudget(
  budget: Pick<ContextBudget, "hardLimit">,
): number {
  return Math.max(
    1,
    Math.min(
      COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
      Math.floor(budget.hardLimit * 0.5),
    ),
  );
}
