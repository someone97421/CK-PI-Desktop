import type { Api, Model, StopReason, Usage } from "@earendil-works/pi-ai";
import { compactionSummaryOutputBudget, estimatePromptTextTokens } from "./compaction-summary-input.js";
import type { RuntimeThinkingLevel } from "./pi-runtime-types.js";

/** 自定义策略的历史拼接和文件附录沿用原预算，不限制模型生成的正文。 */
export const COMPACTION_SUMMARY_CAP_TOKENS = 8_192;
/** Smallest visible summary a small window still gets, so a handoff fits. */
export const COMPACTION_SUMMARY_CAP_FLOOR_TOKENS = 2_048;
/** Share of the safe request budget the summary may take. */
export const COMPACTION_SUMMARY_CAP_RATIO = 0.05;
/** Largest file appendix appended after the model-written body. */
export const COMPACTION_FILE_APPENDIX_CAP_TOKENS = 1_024;
/** Share of the summary cap the file appendix may take. */
export const COMPACTION_FILE_APPENDIX_CAP_RATIO = 0.125;

/** 思考与正文共享输出上限时，minimal 单独预留，其余等级共用预算。 */
export const COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS = {
  minimal: 2_048,
  low: 4_096,
} as const;

/**
 * APIs whose adapters add the thinking budget on top of `maxTokens`
 * (pi-ai `adjustMaxTokensForThinking`). Every other API counts reasoning
 * against the same ceiling as the visible answer.
 */
const ADDITIVE_THINKING_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "bedrock-converse-stream",
]);

export type CompactionSummaryLimits = {
  /** 自定义策略拼接历史的上限。 */
  summaryCap: number;
  /** Largest file appendix. */
  fileCap: number;
  /** The output allowance a summary request had before these limits. */
  legacyOutput: number;
};

export function compactionSummaryLimits(input: {
  contextWindow?: number;
  inputLimit?: number;
  hardLimit: number;
  requestHeadroom: number;
  modelMaxTokens?: number;
}): CompactionSummaryLimits {
  const legacyOutput = compactionSummaryOutputBudget(input);
  const share = Math.floor(Math.max(0, input.hardLimit) * COMPACTION_SUMMARY_CAP_RATIO);
  const clamped = Math.min(
    COMPACTION_SUMMARY_CAP_TOKENS,
    Math.max(COMPACTION_SUMMARY_CAP_FLOOR_TOKENS, share),
  );
  const summaryCap = Math.max(1, Math.min(legacyOutput, clamped));
  const fileCap = Math.min(
    COMPACTION_FILE_APPENDIX_CAP_TOKENS,
    Math.floor(summaryCap * COMPACTION_FILE_APPENDIX_CAP_RATIO),
  );
  return { summaryCap, fileCap, legacyOutput };
}

type WorkingBudget = { inputLimit: number; configuredMaxOutput?: number };

/** 只读当前工作模型的有效窗口和手动输出上限，不随摘要服务或回退模型改变。 */
export function summaryBodyBudget({ inputLimit, configuredMaxOutput = 0 }: WorkingBudget) {
  const target = Math.min(8_192, Math.max(1_024, Math.floor(inputLimit / 100), Math.floor(configuredMaxOutput / 20)));
  return { target, softLimit: Math.floor(target * 1.5), retryTarget: Math.floor(target * 0.6) };
}

type SummaryThinking = Exclude<RuntimeThinkingLevel, "off">;
export function summaryThinkingLevel(
  model: Pick<Model<Api>, "reasoning">,
  level: RuntimeThinkingLevel | undefined,
): SummaryThinking | undefined {
  if (!model.reasoning || !level || level === "off") return undefined;
  return level;
}

/** Smallest body worth keeping reasoning for; below it reasoning is dropped instead. */
export const COMPACTION_SUMMARY_MIN_REASONING_BODY_TOKENS = 1_024;

export type SummaryRequestPlan = {
  thinking: SummaryThinking | undefined;
  /** 本次请求分配给正文的空间，不是验收线。 */
  bodyCap: number;
  /** Output ceiling sent to the provider. */
  maxTokens: number;
};

/** omit 时服务端仍可能推理，给共享输出额度的接口保留空间。 */
export function summaryRequestPlan(
  model: Pick<Model<Api>, "api" | "reasoning">,
  requested: SummaryThinking | undefined,
  bodyCap: number,
  legacyOutput: number,
): SummaryRequestPlan {
  const plain = Math.max(1, Math.min(bodyCap, legacyOutput));
  if (!model.reasoning || ADDITIVE_THINKING_APIS.has(model.api)) {
    return { thinking: requested, bodyCap: plain, maxTokens: plain };
  }
  const reserve = COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS[requested === "minimal" ? "minimal" : "low"];
  const thinking = legacyOutput - reserve >= Math.min(plain, COMPACTION_SUMMARY_MIN_REASONING_BODY_TOKENS)
    ? requested : undefined;
  return { thinking, bodyCap: plain, maxTokens: Math.min(legacyOutput, plain + reserve) };
}

/** Model-aware (CJK-corrected) token estimate of summary text. */
export function estimateSummaryTokens(text: string): number {
  return text ? estimatePromptTextTokens(text) : 0;
}

export type SummaryRejection = "empty" | "truncated" | "oversized";

/**
 * Host-side acceptance of one summary response. A reply the provider cut at
 * its output limit is rejected even when it carries text: a summary that
 * stops mid-section reads as complete and silently drops the rest.
 */
export function rejectSummaryText(
  text: string,
  stopReason: StopReason,
  bodyCap: number,
  usage?: Pick<Usage, "output" | "reasoning">,
): { kind: SummaryRejection; tokens: number } | undefined {
  // 只按当前这一次响应判定，不把前一次生成、思考或宿主追加的文件列表计入正文。
  const { output, reasoning } = usage ?? {};
  const tokens = output !== undefined && reasoning !== undefined && Number.isSafeInteger(output) &&
    Number.isSafeInteger(reasoning) && reasoning >= 0 && output > reasoning
    ? output - reasoning : estimateSummaryTokens(text);
  if (!text.trim()) return { kind: "empty", tokens };
  if (stopReason === "length") return { kind: "truncated", tokens };
  if (tokens > bodyCap) return { kind: "oversized", tokens };
  return undefined;
}

/**
 * Shared by every request of one logical compaction: at most one content
 * correction (a summary rejected as empty, truncated, or oversized is asked
 * for once more, shorter). Provider retries are separate and handled by the
 * retry policy; a cancelled request is never retried.
 */
export class SummaryCorrectionAllowance {
  private used = false;

  take(): boolean {
    if (this.used) return false;
    this.used = true;
    return true;
  }

  get spent(): boolean {
    return this.used;
  }
}

/** Everything one summary request needs to stay inside the budget. */
export type SummaryRequestBudget = {
  body: ReturnType<typeof summaryBodyBudget>;
  /** 物理请求额度独立于验收线，让偏长的正文有机会正常结束再精简。 */
  bodyCap: number;
  limits: CompactionSummaryLimits;
  correction: SummaryCorrectionAllowance;
  onCorrection?: (reason: SummaryRejection, tokens: number) => void;
};

export function createSummaryRequestBudget(
  working: WorkingBudget,
  input: Parameters<typeof compactionSummaryLimits>[0],
): SummaryRequestBudget {
  const body = summaryBodyBudget(working);
  const limits = compactionSummaryLimits(input);
  return {
    body,
    bodyCap: Math.min(limits.legacyOutput, body.target * 2),
    limits,
    correction: new SummaryCorrectionAllowance(),
  };
}
