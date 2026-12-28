import { randomUUID } from "node:crypto";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
  RetryCallbacks,
  RetryPolicy,
  SimpleStreamOptions,
  StopReason,
  Usage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { effectiveThinkingLevel, omitThinkingModel } from "./thinking-level.js";
import { addSummaryUsage, summaryMessages } from "./compaction-summary-input.js";
import {
  COMPACTION_SUMMARY_BODY_CAP_TOKENS,
  rejectSummaryText,
  summaryBodyBudget,
  summaryRequestPlan,
  summaryThinkingLevel,
  type SummaryRejection,
  type SummaryRequestBudget,
} from "./compaction-summary-budget.js";
import {
  checkpointFileLists,
  formatFileAppendix,
} from "./compaction-summary-text.js";
import { convertToLlm, serializeConversation, textFromContent } from "./pi-runtime-messages.js";
import type {
  CompactResult,
  CompactionPreparation,
  Result,
  RuntimeThinkingLevel,
} from "./pi-runtime-types.js";
import { CompactionError } from "./pi-runtime-types.js";

const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

function summaryPrompt(update: boolean): string {
  const task = update
    ? "Update the existing structured summary in <previous-summary>. Merge relevant prior context with new progress and decisions."
    : "Create a structured checkpoint summary of the conversation above for another LLM to continue the work.";
  return `${task}
Prioritize active goals, unresolved work, constraints and essential facts. Remove obsolete details, repetition and superseded decisions.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next steps]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
}

type SummaryRequestOptions = {
  previousSummary?: string;
  customInstructions?: string;
  thinkingLevel?: RuntimeThinkingLevel;
  signal?: AbortSignal;
  retry?: RetryPolicy;
  callbacks?: RetryCallbacks;
};

type SummaryResponse = {
  text: string;
  usage: Usage;
  stopReason: StopReason;
};

async function sendSummaryRequest(
  promptText: string,
  model: Model<Api>,
  maxTokens: number,
  reasoning: Exclude<RuntimeThinkingLevel, "off"> | undefined,
  options: SummaryRequestOptions,
  models: Models,
): Promise<Result<SummaryResponse>> {
  const context: Context = {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [{ type: "text", text: promptText }],
      timestamp: Date.now(),
    }],
  };
  // 预算不足或纠错时也必须省略思考参数，不能让适配器按 off 补发 none。
  const level = effectiveThinkingLevel(model, reasoning ?? (options.thinkingLevel === "off" ? "off" : "omit"));
  const requestModel = level === "omit" ? omitThinkingModel(model) : model;
  const requestOptions: SimpleStreamOptions = {
    maxTokens,
    ...(level !== "omit" && level !== "off" ? { reasoning: level } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  let response: AssistantMessage;
  try {
    response = await retryAssistantCall(
      () => models.completeSimple(requestModel, context, requestOptions),
      options.retry,
      options.signal,
      options.callbacks,
    );
  } catch (error) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        error: new CompactionError(
          "aborted",
          error instanceof Error ? error.message : "Summarization aborted",
        ),
      };
    }
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        error instanceof Error ? error.message : "Summarization failed",
      ),
    };
  }
  if (response.stopReason === "aborted" || options.signal?.aborted) {
    return {
      ok: false,
      error: new CompactionError("aborted", response.errorMessage || "Summarization aborted"),
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `Summarization failed: ${response.errorMessage || "Unknown error"}`,
      ),
    };
  }
  // Thinking blocks are excluded, so a thinking-only reply extracts to "".
  return {
    ok: true,
    value: {
      text: textFromContent(response.content),
      usage: response.usage,
      stopReason: response.stopReason,
    },
  };
}

/** 目标长度、接口输出额度和正文验收线独立；整次压缩只允许一次内容纠错。 */
async function requestSummary(
  messages: AgentMessage[],
  model: Model<Api>,
  budget: SummaryRequestBudget,
  options: SummaryRequestOptions,
  models: Models,
): Promise<Result<{ text: string; usage: Usage }>> {
  const { bodyCap, target } = summaryBodyBudget(budget.limits);
  let plan = summaryRequestPlan(
    model, summaryThinkingLevel(model, options.thinkingLevel), bodyCap, budget.limits.legacyOutput,
  );
  const previousSummary = options.previousSummary;
  const prompt = summaryPrompt(Boolean(previousSummary));
  const instructions = options.customInstructions ? `${prompt}\n\nAdditional focus: ${options.customInstructions}` : prompt;
  const conversation = serializeConversation(convertToLlm(messages));
  let head = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (previousSummary) {
    head += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  let usage: Usage | undefined;
  const base = `${head}${instructions}\n\nAim for approximately ${target} tokens and finish all sections.`;
  let promptText = base;
  // 超长仅触发一次精简；重写失败时仍可使用完整原稿，绝不拿空白或截断正文替代它。
  let complete: { text: string; tokens: number; usage: Usage } | undefined;
  for (;;) {
    const sent = await sendSummaryRequest(promptText, model, plan.maxTokens, plan.thinking, options, models);
    if (!sent.ok) {
      if (!complete || sent.error.code === "aborted" || options.signal?.aborted) return sent;
      return { ok: true, value: { text: complete.text, usage: complete.usage } };
    }
    usage = addSummaryUsage(usage, sent.value.usage);
    const rejection = rejectSummaryText(sent.value.text, sent.value.stopReason, COMPACTION_SUMMARY_BODY_CAP_TOKENS);
    if (!rejection) return { ok: true, value: { text: sent.value.text, usage: usage ?? sent.value.usage } };
    if (options.signal?.aborted) {
      return { ok: false, error: new CompactionError("aborted", "Summarization aborted") };
    }
    const reason = rejectionMessage(rejection.kind, rejection.tokens, COMPACTION_SUMMARY_BODY_CAP_TOKENS);
    if (!budget.correction.take()) {
      if (rejection.kind === "oversized" && (!complete || rejection.tokens < complete.tokens)) {
        return { ok: true, value: { text: sent.value.text, usage: usage ?? sent.value.usage } };
      }
      if (complete) return { ok: true, value: { text: complete.text, usage: usage ?? complete.usage } };
      return {
        ok: false,
        error: new CompactionError(
          "summary_rejected",
          `Summarization failed: ${reason}`,
        ),
      };
    }
    if (rejection.kind === "oversized") {
      complete = { text: sent.value.text, tokens: rejection.tokens, usage: sent.value.usage };
    }
    budget.onCorrection?.(rejection.kind, rejection.tokens);
    promptText = `${base}\nPrevious attempt: ${reason}. Rewrite the complete checkpoint concisely, keeping only what is needed to continue.`;
    // 截断或空回复可能用尽了推理额度。重写时取消显式推理，不再缩减可用输出。
    if (rejection.kind !== "oversized") {
      plan = summaryRequestPlan(model, undefined, plan.bodyCap, budget.limits.legacyOutput);
    }
  }
}

function rejectionMessage(kind: SummaryRejection, tokens: number, cap: number): string {
  switch (kind) {
    case "empty": return "empty summary text";
    case "truncated": return "summary was cut off at the output limit";
    case "oversized": return `summary of ~${tokens} tokens exceeds the ${cap}-token limit`;
  }
}

export async function generateSummaryWithUsage(
  currentMessages: AgentMessage[],
  models: Models,
  model: Model<Api>,
  budget: SummaryRequestBudget,
  customInstructions: string | undefined,
  previousSummary: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage }>> {
  return requestSummary(currentMessages, model, budget, {
    ...(customInstructions ? { customInstructions } : {}),
    ...(previousSummary ? { previousSummary } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

export async function compact(
  preparation: CompactionPreparation,
  models: Models,
  model: Model<Api>,
  budget: SummaryRequestBudget,
  customInstructions: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<CompactResult>> {
  const lists = checkpointFileLists(preparation.fileOps);
  const appendix = formatFileAppendix(lists, preparation.recentFileOps, budget.limits.fileCap);
  const result = await requestSummary(summaryMessages(preparation), model, budget, {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
    ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
    ...(customInstructions ? { customInstructions } : {}),
  }, models);
  if (!result.ok) return result;
  const { text: summary, usage } = result.value;
  return {
    ok: true,
    value: {
      summary: summary + appendix,
      tokensBefore: preparation.tokensBefore,
      usage,
      retainedTail: preparation.retainedTail,
      details: appendix ? { ...lists, fileAppendixOffset: summary.length } : lists,
    },
  };
}
