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
import { addSummaryUsage } from "./compaction-summary-input.js";
import {
  estimateSummaryTokens,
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

function newSummaryPrompt(): string {
  return `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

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

function updateSummaryPrompt(): string {
  return `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
}

function turnPrefixPrompt(): string {
  return `This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

Summarize the prefix to provide context for the retained suffix:

## Original Request
[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

Be concise. Focus on what's needed to understand the kept suffix.`;
}

type SummaryRequestOptions = {
  previousSummary?: string;
  customInstructions?: string;
  errorLabel?: string;
  thinkingLevel?: RuntimeThinkingLevel;
  signal?: AbortSignal;
  retry?: RetryPolicy;
  callbacks?: RetryCallbacks;
  prompt?: () => string;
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
  const requestOptions: SimpleStreamOptions = {
    maxTokens,
    ...(reasoning ? { reasoning } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  let response: AssistantMessage;
  const errorLabel = options.errorLabel ?? "Summarization";
  try {
    response = await retryAssistantCall(
      () => models.completeSimple(model, context, requestOptions),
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
          error instanceof Error ? error.message : `${errorLabel} aborted`,
        ),
      };
    }
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        error instanceof Error ? error.message : `${errorLabel} failed`,
      ),
    };
  }
  if (response.stopReason === "aborted" || options.signal?.aborted) {
    return {
      ok: false,
      error: new CompactionError("aborted", response.errorMessage || `${errorLabel} aborted`),
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: ${response.errorMessage || "Unknown error"}`,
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

/**
 * One summary within `bodyCap` visible tokens. The reply is accepted only
 * when it has text, was not cut at the output limit, and fits the cap; one
 * rejection per logical compaction is asked again, shorter, through the
 * shared correction allowance. A cancelled request is never retried.
 */
async function requestSummary(
  messages: AgentMessage[],
  model: Model<Api>,
  budget: SummaryRequestBudget,
  bodyCap: number,
  options: SummaryRequestOptions,
  models: Models,
): Promise<Result<{ text: string; usage: Usage }>> {
  let plan = summaryRequestPlan(
    model, summaryThinkingLevel(model, options.thinkingLevel), bodyCap, budget.limits.legacyOutput,
  );
  const { target } = summaryBodyBudget({ ...budget.limits, summaryCap: plan.bodyCap }, 0);
  const previousSummary = options.previousSummary;
  const prompt = options.prompt ?? (previousSummary ? updateSummaryPrompt : newSummaryPrompt);
  const instructions = options.customInstructions
    ? `${prompt()}\n\nAdditional focus: ${options.customInstructions}`
    : prompt();
  const conversation = serializeConversation(convertToLlm(messages));
  let head = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (previousSummary) {
    head += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  const errorLabel = options.errorLabel ?? "Summarization";
  let usage: Usage | undefined;
  const promptText = head + instructions;
  for (;;) {
    const sent = await sendSummaryRequest(promptText, model, plan.maxTokens, plan.thinking, options, models);
    if (!sent.ok) return sent;
    usage = addSummaryUsage(usage, sent.value.usage);
    const rejection = rejectSummaryText(sent.value.text, sent.value.stopReason, plan.bodyCap);
    if (!rejection) return { ok: true, value: { text: sent.value.text, usage: usage ?? sent.value.usage } };
    if (options.signal?.aborted) {
      return { ok: false, error: new CompactionError("aborted", `${errorLabel} aborted`) };
    }
    if (!budget.correction.take()) {
      return {
        ok: false,
        error: new CompactionError(
          "summary_rejected",
          `${errorLabel} failed: ${rejectionMessage(rejection.kind, rejection.tokens, plan.bodyCap)}`,
        ),
      };
    }
    // A reply that ran out of room — empty or cut off — may have spent the
    // ceiling on reasoning; the correction is asked for without it.
    if (rejection.kind !== "oversized" && plan.thinking) {
      plan = summaryRequestPlan(model, undefined, plan.bodyCap, budget.limits.legacyOutput);
    }
    const corrected = Math.max(1, Math.floor(target / 2));
    plan = { ...plan, maxTokens: corrected + plan.maxTokens - plan.bodyCap, bodyCap: corrected };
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
  return requestSummary(currentMessages, model, budget, budget.limits.summaryCap, {
    ...(customInstructions ? { customInstructions } : {}),
    ...(previousSummary ? { previousSummary } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

const SPLIT_TURN_SEPARATOR = "\n\n---\n\n**Turn Context (split turn):**\n\n";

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
  const { bodyCap } = summaryBodyBudget(budget.limits, estimateSummaryTokens(appendix));
  const shared = {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  };
  const history = {
    ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
    ...(customInstructions ? { customInstructions } : {}),
    ...shared,
  };
  let summary: string;
  let usage: Usage | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    // Both halves share the one body cap.
    const prefixCap = Math.max(
      1,
      Math.floor(bodyCap * 0.4) - estimateSummaryTokens(SPLIT_TURN_SEPARATOR),
    );
    const historyCap = Math.max(1, bodyCap - Math.floor(bodyCap * 0.4));
    let historyText = "No prior history.";
    let historyUsage: Usage | undefined;
    if (preparation.messagesToSummarize.length > 0) {
      const result = await requestSummary(
        preparation.messagesToSummarize, model, budget, historyCap, history, models,
      );
      if (!result.ok) return result;
      historyText = result.value.text;
      historyUsage = result.value.usage;
    }
    const prefix = await requestSummary(
      preparation.turnPrefixMessages,
      model,
      budget,
      prefixCap,
      { prompt: turnPrefixPrompt, errorLabel: "Turn prefix summarization", ...shared },
      models,
    );
    if (!prefix.ok) return prefix;
    summary = `${historyText}${SPLIT_TURN_SEPARATOR}${prefix.value.text}`;
    usage = addSummaryUsage(historyUsage, prefix.value.usage);
  } else {
    const result = await requestSummary(
      preparation.messagesToSummarize, model, budget, bodyCap, history, models,
    );
    if (!result.ok) return result;
    summary = result.value.text;
    usage = result.value.usage;
  }
  return {
    ok: true,
    value: {
      summary: summary + appendix,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: appendix ? { ...lists, fileAppendixOffset: summary.length } : lists,
    },
  };
}
