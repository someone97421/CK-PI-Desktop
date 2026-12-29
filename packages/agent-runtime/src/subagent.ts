/**
 * Subagents: bounded delegate agent loops spawned by the `Task` tool (ADR 0062).
 *
 * A delegate is a second pi `Agent` inside the same sidecar process, with its
 * own system prompt, its own (possibly pinned) provider/model, and only the
 * tools its definition declares. It shares the session's host connection, so
 * every tool call it makes goes through the same host-core permission and
 * containment path as the parent's.
 *
 * Two boundaries define the design:
 * - The parent receives bounded progress snapshots and the final report.
 *   Full child messages/tool rows remain in the transcript; they are not
 *   replayed wholesale into the parent's model context.
 * - 子代理由会话调度器持有，终态经主进程跨轮投递；停止当前轮不影响后台执行。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { mediaStore } from "./media-store.js";
import { toolExecutionMode, withDynamicTaskExecutionMode } from "./tool-execution-policy.js";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";
import {
  Agent,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
} from "@earendil-works/pi-agent-core";
import {
  isContextOverflow,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  addUsage,
  usageForEvent,
  cumulativeDelta,
  isCertificateVerificationError,
  subagentCanMutate,
  subagentToolsLabel,
  type AgentEventEnvelope,
  type MessageUsage,
  type ProviderRetryRule,
  type SubagentDefinition,
  type SubagentRunStatus as SharedSubagentRunStatus,
  type SubagentThinkingLevel,
  type UiMessage,
  type SubagentCollaborationSnapshot,
  type SubagentGuideReceipt,
} from "@pi-desktop/shared";
import { SubagentObserver, type SubagentObservation } from "./subagent-observer.js";
import {
  SUBAGENT_CHECKPOINT_FORMAT_VERSION,
  SUBAGENT_CONTEXT_CODEC_VERSION,
  computeToolsFingerprint,
  decodeAgentMessages,
  encodeAgentMessages,
  sanitizeBaseUrl,
  simplePromptFingerprint,
  SubagentCodecError,
  validateCheckpoint,
  validatePairedToolCalls,
  type SubagentCheckpoint,
} from "./subagent-checkpoint.js";
import { classifyAgentError } from "./agent-errors.js";
import { delegationReport, MAX_SUBAGENT_REPORT_CHARS, safeDelegationFailure } from "./delegation-report.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import {
  initialSystemTranscript,
  rebuildSystemTranscript,
  replaceSystemPrompt,
  syncSystemTools,
} from "./system-transcript.js";
import { recoverMalformedToolCalls } from "./tool-call-recovery.js";
import { withProviderFetchFailure } from "./provider-transport-recovery.js";
import {
  assistantContent,
  nowIso,
  usageFromPi,
} from "./agent-messages.js";
import { convertToLlm, createCompactionSummaryMessage } from "./pi-runtime-messages.js";
import {
  apiBindingForProviderModel,
  buildProviderModel,
  createProviderModels,
  mediaCapabilitiesForProvider,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { resolveCompactionProvider } from "./compaction-model.js";
import {
  prepareDelegateSummaryBudget,
  compactionThinkingLevel,
  fileOpsFromMessages,
  generateCompactionSummary,
  prepareLinearCheckpointPreparation,
  shapeCheckpointPreparation,
  stripCompactionFallbackNotice,
  subagentRetentionCandidates,
} from "./context-compaction.js";
import {
  contextBudgetFor,
  automaticCompactionThresholdFor,
  retainedUserMessageBudget,
  type ContextBudget,
} from "./context-budget.js";
import { effectiveModelContextWindow, estimateOutputCapInputTokens } from "./output-cap.js";
import {
  degradedDelegateMessages,
  subagentContextOverflowError,
} from "./subagent-context.js";
import { clampThinkingLevel } from "./thinking-level.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import type { ToolInputCapabilities } from "./read-media.js";
import {
  subagentModelBinding,
  type SubagentProviderRetryState,
} from "./subagent-model-binding.js";
import {
  dedupeToolCallMessages,
  createToolCallIdentity,
  reportDuplicateToolCallDrop,
} from "./tool-call-dedupe.js";
import { removeTrailingAssistantMessages } from "./system-transcript.js";
import { withModelToolDeclarations } from "./model-request-context.js";
import {
  matchesAdditionalProviderRetry,
  classifyProviderError,
  delayWithAbort,
  nextProviderRetryAttempt,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
} from "./provider-retry.js";

export const SUBAGENT_TOOL_NAME = "Task";
/** Report on the session's delegations without waiting (ADR 0089). */
export const SUBAGENT_LIST_TOOL_NAME = "TaskList";
/** Stop running delegations (ADR 0089). */
export const SUBAGENT_STOP_TOOL_NAME = "TaskStop";
export const SUBAGENT_GUIDE_TOOL_NAME = "TaskGuide";
export const SUBAGENT_INSPECT_TOOL_NAME = "TaskInspect";
export const SUBAGENT_RESUME_TOOL_NAME = "TaskResume";

export { MAX_SUBAGENT_REPORT_CHARS };

export type SubagentRunStatus = SharedSubagentRunStatus;

export type SubagentRunResult = {
  agentName: string;
  /** Provider/model used by this run after delegation resolution. */
  modelId: string;
  /** Thinking selection passed to the delegate after inheritance/clamping. */
  thinkingLevel: SubagentThinkingLevel;
  status: SubagentRunStatus;
  /** Text handed back to the parent model. */
  report: string;
  reportKind?: "final" | "partial" | "diagnostic";
  /** Provider requests the delegate spent. */
  turns: number;
  toolCalls: number;
  /** In-memory context checkpoints this delegate's run spent. */
  contextCompactions?: number;
  usage?: MessageUsage;
  /** 本轮新增用量；usage 保留整个子任务累计值。 */
  executionUsage?: MessageUsage;
  /** True when older working history had to be discarded without a summary. */
  contextDegraded?: boolean;
  modelFailures?: Array<{ model: string; code: string; message: string }>;
  /** True when the delegate response hit the model's output token limit. */
  outputTruncated?: boolean;
  /** File path in session scratch where the unclipped report was preserved (ADR 0062). */
  scratchReportPath?: string;
  error?: {
    code: string;
    message: string;
    charactersProduced?: number;
    resumeId?: string;
  };
};

export type SubagentToolOutcome = {
  isError?: boolean;
  terminate?: boolean;
  error?: { code: string; message: string };
};

export type SubagentRunOptions = {
  definition: SubagentDefinition;
  sessionId: string; contextStrategy?: string;
  /** Parent durable turn; child rows are attributed to the same turn. */
  turnId?: string;
  /** `Task` call that owns this delegate. */
  parentToolCallId: string;
  /** Session scratch workspace root for persistent spillover artifacts (ADR 0062). */
  scratchDir?: string;
  /** The delegated instruction, written by the parent model. */
  task: string;
  /** Provider resolved by Electron main (the definition's pin, or the
   * session's provider when the definition pins nothing). */
  provider: RuntimeProviderConfig;
  /** Inherited session policy for retrying transient provider failures. */
  providerRetryCount?: number;
  providerRetryRules?: ProviderRetryRule[];
  thinkingLevel: SubagentThinkingLevel;
  /** Per-run `Task.thinkingLevel` override; wins over fallback pin levels. */
  thinkingOverride?: SubagentThinkingLevel;
  /** User-owned definition pins only, in configured order. Missing bindings fail visibly. */
  fallbackModels?: Array<{ key: string; provider?: RuntimeProviderConfig }>;
  /** Original parent thinking selection, before primary-model clamping. */
  inheritedThinkingLevel?: SubagentThinkingLevel;
  onModelChange?: (provider: RuntimeProviderConfig, thinkingLevel: SubagentThinkingLevel) => void;
  onModelStarted?: () => void;
  /** Fully composed child system prompt (see `composeSubagentSystemPrompt`). */
  systemPrompt: string;
  /** Host-backed tools, built by the session runtime so a delegate's calls
   * take the exact same path as the parent's. */
  tools: AgentTool[];
  /** Delegate-local visibility, computed at model boundaries. */
  activeToolNames?: () => ReadonlySet<string>;
  activeExtensionTools?: () => string[];
  /** Optional permission-checked inputs to load before the first request. */
  prepareSystemPrompt?: (signal: AbortSignal) => Promise<string>;
  /** Ordered preparation owned by this delegate, never the parent's prompt state. */
  beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
  /** After pi ends one turn of this delegate, its tool batch included. */
  onTurnEnd?: (message: AgentMessage) => void;
  onEvent: (envelope: AgentEventEnvelope) => void;
  /**
   * Result of the parent's own `afterToolCall` bookkeeping for one call, so a
   * host failure reaches the delegate's tool-error channel the same way it
   * reaches the parent's.
   */
  resolveToolOutcome?: (
    context: AfterToolCallContext,
  ) => SubagentToolOutcome | undefined;
  signal?: AbortSignal;
  delegationId?: string;
  reportIntervalSteps?: number;
  onObservation?: (event: SubagentObservation) => void;
  /**
   * Summary model inherited from the parent. It is used only when it is
   * available and at least as wide as the delegate's own model, so a delegate
   * never sends its history to a summary model that cannot hold it.
   */
  compactionProvider?: RuntimeProviderConfig;
  /** The session's automatic-compaction setting; false disables checkpoints. */
  compactionEnabled?: boolean;
  /**
   * Internal checkpoint payload supplied when restoring from persistent snapshot.
   * Direct message and observer state restoration without model execution.
   */
  restoredCheckpoint?: SubagentCheckpoint;
  /** Initial context used by focused callers and fallback boundary checks. */
  initialMessages?: AgentMessage[];
  /** Primary model before fallback was applied, for faithful persistence restore */
  primaryProvider?: RuntimeProviderConfig;
};

export type SubagentRestoreOptions = Omit<SubagentRunOptions, "task" | "delegationId" | "thinkingOverride"> & {
  delegationId?: string;
};

/**
 * Compose the delegate's system prompt.
 *
 * The session runtime owns the shared parts (shell dialect, scratch
 * directory, project instruction chain) because it is the only place that
 * knows them; this function only decides the framing and the ordering, with
 * the definition body ahead of the workspace guidance so a project's own
 * instructions still have the last word.
 */
export function composeSubagentSystemPrompt(options: {
  definition: SubagentDefinition;
  /** Guidance blocks inherited from the session (shell, scratch, rules). */
  guidance?: string[];
  /** Spawn-time tool names after inherit resolution. */
  toolNames?: readonly string[];
  /** Effective reporting interval selected for this delegation. */
  reportIntervalSteps?: number;
}): string {
  const { definition } = options;
  const resolved = options.toolNames;
  const toolList =
    resolved && resolved.length > 0
      ? resolved.join(", ")
      : subagentToolsLabel(definition);
  const framing = [
    `You are the \"${definition.name}\" subagent inside PI-Desktop, working on one task delegated by the main agent.`,
    `You cannot see the user, ask questions, or delegate further. Complete the assigned task within its stated scope and constraints using the tools you have: ${toolList}.`,
    "The main agent owns overall direction and scope changes. Use judgment for execution details within the brief; when progress requires a broader scope or a change of direction, report the evidence and blocker for the main agent to decide.",
    "Use the brief's approximate model-turn range to pace your work toward a concrete result. Return as soon as the task is complete. The range is a flexible estimate, not a quota or hard cutoff; if you expect to substantially exceed it, wrap up with current findings, remaining work and the reason.",
    subagentCanMutate(definition, resolved)
      ? "You may change files, but only the ones the task is about; leave everything else untouched."
      : "You have no tools that change files or run commands, so never report an edit you could not have made.",
    "Your final message is the report the main agent receives when you finish. Make it self-contained: what you did, what you found with exact paths and line numbers, and anything you could not finish.",
    "Keep the report tight. Report findings, not narration, and never pad it with a summary of your own process.",
  ].join("\n");
  const interval = definition.reportIntervalSteps ?? options.reportIntervalSteps;
  const convergenceTurns = interval === undefined ? undefined : String(Math.max(1, Math.floor(interval * 2 / 3)));
  const prompt = interval === undefined
    ? definition.prompt
    : definition.prompt
        .replaceAll("{{convergenceTurns}}", convergenceTurns!)
        .replaceAll("{{convergenceToolCalls}}", convergenceTurns!);
  return [framing, prompt, ...(options.guidance ?? [])]
    .filter((block) => block.trim().length > 0)
    .join("\n\n");
}

export { boundedReport } from "./delegation-report.js";

/** Keep opaque provider/tool-call ids inside the session scratch directory. */
function scratchPathSegment(value: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..") {
    return value;
  }
  return `id-${encodeURIComponent(value)}`;
}

export { addUsage };

/**
 * Prefix on the in-memory summary message. A delegate that is never told its
 * history was checkpointed re-reads its own summary as fresh work and repeats
 * completed steps.
 */
const SUBAGENT_CHECKPOINT_NOTICE =
  "[delegate context checkpoint: earlier work was summarized below. Continue the delegated task from here; do not redo completed steps.]";
const SUBAGENT_CHECKPOINT_FAILURE_MESSAGE =
  "The delegate context could not be reduced below its model's safe budget, so it was not sent.";

function isUnconfirmedProviderStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 409 || status === 499;
}

/** 同一内存上下文可执行多轮；正常完成才可被父 Agent 显式召回。 */
export class SubagentRun {
  readonly observation: SubagentObserver;
  private readonly uniqueToolCalls: ReturnType<typeof createToolCallIdentity>;
  private readonly agent: Agent;
  private catalog: AgentTool[];
  private readonly opts: SubagentRunOptions;
  private currentAssistant?: UiMessage;
  private lastReportText = "";
  private lastReportTruncated = false;
  private partialOutput = "";
  private turns = 0;
  private toolCalls = 0;
  private usage?: MessageUsage;
  private executionUsage?: MessageUsage;
  private executing = false;
  private lastStatus?: SubagentRunStatus;
  private modelHasStarted = false;
  private initialRequestRejected = false;
  private unconfirmedProviderOutcome = false;
  private hasAcceptedGuide = false;
  private currentTurnSettledOk = false;
  private streamError?: { code: string; message: string };
  private mutationTermination?: { code: string; message: string };
  private turnAborted = false;
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  private providerRetryInProgress = false;
  private providerRetryAttempt = 0;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SubagentThinkingLevel;
  private fallbackIndex = 0;
  private readonly primaryProvider: RuntimeProviderConfig;
  private readonly attemptedModels = new Set<string>();
  private readonly modelFailures: NonNullable<SubagentRunResult["modelFailures"]> = [];
  private readonly retryState: SubagentProviderRetryState;
  private readonly runAbortController = new AbortController();
  /**
   * Context checkpoint state is kept in the live run and serialized by
   * `exportSnapshot`, so compaction remains resumable across process restarts.
   */
  private checkpointSummary?: string;
  private checkpointTokensBefore = 0;
  /** The summary message currently at the head of the in-memory transcript. */
  private summaryMessage?: AgentMessage;
  private contextCompactions = 0;
  /** One overflow-driven checkpoint retry per execution, as in the session. */
  private contextDegraded = false;
  private overflowCompactionAttempted = false;
  private pendingOverflowCompaction = false;
  /** Set when the context could not be reduced: the run fails visibly. */
  private contextFailure?: { code: string; message: string };

  /** 工具读取随当前绑定及故障切换模型更新，不继承主代理的媒体开关。 */
  get inputCapabilities(): ToolInputCapabilities {
    return {
      supportsVision: visionFromModelConfig(this.provider.modelConfig),
      ...mediaCapabilitiesForProvider(this.provider),
    };
  }

  private noteModelStarted(): void {
    if (this.modelHasStarted) return;
    this.modelHasStarted = true;
    this.opts.onModelStarted?.();
  }

  constructor(opts: SubagentRunOptions) {
    this.opts = opts;
    const run = this;
    let status: SubagentProviderRetryState["status"];
    let failure: SubagentProviderRetryState["failure"];
    this.retryState = {
      claim: (error, phase) => this.claimProviderRetry(error, phase),
      // 前置请求修复可跳过 claim；保留传输证据，不让下一次响应覆盖。
      get status() { return status; },
      set status(value) {
        status = value;
        if (value !== undefined && isUnconfirmedProviderStatus(value)) run.unconfirmedProviderOutcome = true;
      },
      get failure() { return failure; },
      set failure(value) {
        failure = value;
        if (value) run.unconfirmedProviderOutcome = true;
      },
    };
    this.primaryProvider = opts.primaryProvider ?? opts.provider;
    const secrets = [opts.provider, ...(opts.fallbackModels ?? []).flatMap((entry) => entry.provider ? [entry.provider] : [])]
      .flatMap((provider) => [provider.apiKey ?? "", ...Object.entries(provider.headers ?? {}).filter(([key]) => /authorization|key|token|cookie/i.test(key)).map(([, value]) => String(value))]);

    if (opts.restoredCheckpoint) {
      this.observation = SubagentObserver.restore(
        opts.delegationId ?? opts.parentToolCallId,
        opts.restoredCheckpoint.observer,
        (event) => opts.onObservation?.(event),
        secrets,
      );
    } else {
      this.observation = new SubagentObserver(
        opts.delegationId ?? opts.parentToolCallId,
        opts.definition.reportIntervalSteps ?? opts.reportIntervalSteps!,
        opts.definition.reportIntervalSteps === undefined ? "dispatch" : "definition",
        (event) => opts.onObservation?.(event),
        secrets,
      );
    }
    this.provider = opts.provider;
    this.thinkingLevel = opts.thinkingLevel;
    let initialMessages: AgentMessage[] = opts.initialMessages ? [...opts.initialMessages] : [];

    if (opts.restoredCheckpoint) {
      const cp = opts.restoredCheckpoint;
      initialMessages = decodeAgentMessages(cp.messages);
      const summaryIdx = cp.compaction.summaryMessageIndex;
      if (summaryIdx !== undefined && initialMessages[summaryIdx]) {
        this.summaryMessage = initialMessages[summaryIdx];
      } else if (initialMessages[0]?.role === "compactionSummary") {
        this.summaryMessage = initialMessages[0];
      }
      this.checkpointSummary = cp.compaction.checkpointSummary;
      this.checkpointTokensBefore = cp.compaction.checkpointTokensBefore;
      this.contextCompactions = cp.compaction.contextCompactions;
      this.turns = cp.usage.turns;
      this.toolCalls = cp.usage.toolCalls;
      this.usage = cp.usage.usage ? { ...cp.usage.usage } : undefined;
      this.executionUsage = cp.usage.executionUsage ? { ...cp.usage.executionUsage } : undefined;
      this.lastReportText = cp.usage.lastReportText;
      this.lastStatus = cp.execution.lastStatus;
      this.executing = false;
      this.attemptedModels.add(`${opts.provider.id}/${opts.provider.modelId}`);
    } else {
      this.attemptedModels.add(`${opts.provider.id}/${opts.provider.modelId}`);
    }
    initialMessages = recoverMalformedToolCalls(initialMessages);
    this.uniqueToolCalls = createToolCallIdentity(initialMessages);

    const binding = this.modelBinding();
    this.catalog = this.wrapTools(opts.tools);
    const tools = this.visibleTools();
    this.agent = new Agent({
      identity: DESKTOP_AGENT_IDENTITY,
      streamFn: binding.streamFn,
      getApiKey: binding.getApiKey,
      convertToLlm: (messages) =>
        convertToLlm(this.dedupeToolCalls(messages)),
      // 每次模型请求都检查快照上下文，覆盖首次请求、恢复、重试与工具后续轮。
      transformContext: (messages, signal) => this.prepareRequestContext(messages, signal),
      prepareRequest: ({ context }) => {
        if (!this.opts.activeToolNames) return;
        const tools = this.visibleTools();
        this.agent.state.tools = tools;
        const prepared = withModelToolDeclarations(context, tools);
        this.agent.state.messages.push(...prepared.messages.slice(context.messages.length));
        return { context: prepared };
      },
      afterToolCall: async (context) => this.afterToolCall(context),
      beforeToolCall: async (context, signal) => {
        const blocked = this.beforeToolCall(context);
        if (blocked?.block) return blocked;
        return this.opts.beforeToolCall?.(context, signal);
      },
      initialState: {
        model: binding.model,
        tools,
        thinkingLevel: binding.agentThinkingLevel,
        messages: this.configuredExtensions
          ? this.selectedTranscript(opts.systemPrompt, tools, initialMessages)
          : initialMessages.some((message) => message.role === "system")
            ? syncSystemTools(replaceSystemPrompt(initialMessages, opts.systemPrompt), tools)
            : initialSystemTranscript(opts.systemPrompt, tools, initialMessages),
      },
      toolExecution: "parallel",
      // 同一安全点的多批指导一次注入，避免第二批又等一个轮次边界。
      steeringMode: "all",
    });
    this.agent.subscribe((event) => this.handleEvent(event));
  }
  private agentUsesTranscriptSystemMessages(): boolean {
    let current: object | null = this.agent.state as unknown as object;
    while (current) {
      const descriptor = Object.getOwnPropertyDescriptor(current, "systemPrompt");
      if (descriptor) return typeof descriptor.get === "function" && !descriptor.set;
      current = Object.getPrototypeOf(current) as object | null;
    }
    return false;
  }

  private get configuredExtensions(): boolean {
    return this.opts.definition.source === "user" && this.opts.definition.extensionLoading !== undefined;
  }

  /** History carries work, not grants. Keep one current baseline before the
   * resumed conversation so pi never prepends or folds a stale declaration. */
  private selectedTranscript(prompt: string, tools: AgentTool[], history: AgentMessage[]): AgentMessage[] {
    return [
      ...initialSystemTranscript(prompt, tools, []),
      ...history.filter(message => message.role !== "system"),
    ];
  }

  private wrapTools(tools: AgentTool[]): AgentTool[] {
    return tools.map(tool => withDynamicTaskExecutionMode({
      ...tool,
      executionMode: tool.executionMode === "parallel" ? toolExecutionMode(tool.name, true) : "sequential",
    }, () => this.agent?.state.messages.at(-1)));
  }

  private visibleTools(): AgentTool[] {
    const names = this.opts.activeToolNames?.();
    return names ? this.catalog.filter(tool => names.has(tool.name)) : this.catalog;
  }

  setSystemPrompt(prompt: string): void {
    this.opts.systemPrompt = prompt;
    this.agent.state.messages = replaceSystemPrompt(this.agent.state.messages, prompt);
  }

  private setAgentMessages(messages: AgentMessage[]): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      this.agent.state.messages = messages;
      return;
    }
    this.agent.state.messages = syncSystemTools(
      rebuildSystemTranscript(this.agent.state.messages, messages),
      this.agent.state.tools,
    );
  }


  get modelTurns(): number {
    return this.turns;
  }

  get currentThinkingLevel(): SubagentThinkingLevel {
    return this.thinkingLevel;
  }

  /** 混合链仅可替换明确被拒、没有进展且没有已受理指导的首次派单。 */
  get canFallbackBeforeStart(): boolean {
    return this.lastStatus === "failed" && !this.executing && this.initialRequestRejected &&
      !this.hasAcceptedGuide && !this.runSignal().aborted;
  }

  get canResume(): boolean {
    if (this.executing || (this.lastStatus !== "completed" && this.lastStatus !== "failed") ||
        this.runSignal().aborted || this.observation.snapshot().stopSource !== undefined || this.observation.hasGuides) return false;
    try {
      validatePairedToolCalls(dedupeToolCallMessages(this.resumableMessages()).messages);
      return true;
    } catch {
      return false;
    }
  }

  private resumableMessages(): AgentMessage[] {
    return this.agent.state.messages.filter((message) => message.role !== "assistant" ||
      (message.stopReason !== "error" && message.stopReason !== "aborted"));
  }

  run(): Promise<SubagentRunResult> {
    if (this.executing || this.lastStatus) throw new Error("Subagent already started; use resume after a completed or failed execution.");
    this.executing = true;
    return this.execute(this.opts.task);
  }

  resume(
    instruction: string, turnId: string | undefined, parentToolCallId: string,
    rebind?: (provider: RuntimeProviderConfig, active: string[] | undefined) => Pick<SubagentRunOptions,
      "definition" | "tools" | "activeToolNames" | "activeExtensionTools" | "prepareSystemPrompt" | "systemPrompt" |
      "beforeToolCall" | "onTurnEnd" | "onEvent" | "onObservation" | "onModelChange" | "resolveToolOutcome" |
      "providerRetryCount" | "providerRetryRules" | "compactionProvider" | "compactionEnabled" | "contextStrategy">,
  ): Promise<SubagentRunResult> {
    if (!this.canResume) throw new Error("Subagent is busy, stopped, or its context was released.");
    // The TaskResume tool bounds user input. Runtime-owned recovery context is
    // prepended after that validation and must not reject an otherwise legal
    // maximum-length user instruction after the execution has been registered.
    if (!instruction.trim()) throw new Error("instruction must not be empty.");
    if (rebind) {
      // 跨轮保留原模型和消息，但用当前会话的工具、权限与重试配置。
      const next = rebind(this.provider, this.opts.activeExtensionTools?.());
      Object.assign(this.opts, next);
      this.catalog = this.wrapTools(next.tools);
      const tools = this.visibleTools();
      this.agent.state.tools = tools;
      this.agent.state.messages = this.selectedTranscript(next.systemPrompt, tools, this.resumableMessages());
    } else {
      this.setAgentMessages(this.resumableMessages());
    }
    this.initialRequestRejected = false;
    this.mutationTermination = undefined;
    this.turnAborted = false;
    this.executing = true;
    this.opts.turnId = turnId;
    this.opts.parentToolCallId = parentToolCallId;
    this.executionUsage = undefined;
    this.lastReportText = "";
    this.partialOutput = "";
    this.lastReportTruncated = false;
    this.streamError = undefined;
    this.pendingProviderRetry = undefined;
    this.providerRetryAttempt = 0;
    this.observation.resume();
    return this.execute(instruction);
  }

  /** Restore an idle SubagentRun from a validated persistent checkpoint. */
  static restore(snapshot: SubagentCheckpoint, opts: SubagentRestoreOptions): SubagentRun {
    const validated = validateCheckpoint(snapshot);

    if (opts.sessionId !== validated.header.sessionId) {
      throw new SubagentCodecError(
        "SUBAGENT_CODEC_COMPATIBILITY_FAILED",
        `Session mismatch: expected '${validated.header.sessionId}', got '${opts.sessionId}'`,
      );
    }

    if (opts.definition.name !== validated.config.definition.name) {
      throw new SubagentCodecError("SUBAGENT_CODEC_COMPATIBILITY_FAILED", "Subagent identity does not match checkpoint");
    }
    // 提示词、工具、权限和模型用当前会话配置；显式思考档位沿用原任务。
    const { thinkingOverride } = validated.modelBinding;
    const thinkingLevel = thinkingOverride === undefined ? opts.thinkingLevel
      : thinkingOverride === "omit" ? "omit" : clampThinkingLevel(opts.provider, thinkingOverride);
    return new SubagentRun({
      ...opts,
      provider: opts.provider,
      primaryProvider: opts.provider,
      thinkingLevel,
      thinkingOverride,
      task: validated.config.task,
      delegationId: validated.header.delegationId,
      restoredCheckpoint: validated,
    });
  }

  /** Export current idle state after a completed or failed execution to an immutable checkpoint snapshot. */
  exportSnapshot(options: {
    projectRealPath: string;
    executionId: string;
    generation: number;
    appVersion?: string;
  }): SubagentCheckpoint {
    if (this.executing || (this.lastStatus !== "completed" && this.lastStatus !== "failed")) {
      throw new Error("Cannot export snapshot: subagent must be idle after a completed or failed execution.");
    }
    if (this.runSignal().aborted) {
      throw new Error("Cannot export snapshot: subagent execution was aborted.");
    }
    if (this.observation.hasGuides) {
      throw new Error("Cannot export snapshot: subagent has pending unapplied guides.");
    }
    if (this.pendingProviderRetry) {
      throw new Error("Cannot export snapshot: subagent has pending provider retries.");
    }

    const snapshotMessages: AgentMessage[] = this.dedupeToolCalls(this.resumableMessages()).filter(
      (message) => message.role !== "system",
    );
    const encodedMessages = encodeAgentMessages(snapshotMessages);
    const summaryIndex = this.summaryMessage
      ? snapshotMessages.indexOf(this.summaryMessage)
      : undefined;

    const delegationId = this.opts.delegationId ?? this.opts.parentToolCallId;
    const observerSnapshot = this.observation.exportState();
    const firstStepStart = observerSnapshot.steps[0]?.startedAt;
    const lastStepEnd = observerSnapshot.steps.at(-1)?.endedAt ?? Date.now();
    const activityDurationMs = (firstStepStart && lastStepEnd >= firstStepStart)
      ? (lastStepEnd - firstStepStart)
      : 0;

    const checkpoint: SubagentCheckpoint = {
      header: {
        formatVersion: SUBAGENT_CHECKPOINT_FORMAT_VERSION,
        contextCodecVersion: SUBAGENT_CONTEXT_CODEC_VERSION,
        sessionId: this.opts.sessionId,
        delegationId,
        projectRealPath: options.projectRealPath,
        createdAt: this.agent.state.messages[0]?.timestamp ?? Date.now(),
        savedAt: Date.now(),
        appVersion: options.appVersion,
      },
      execution: {
        execution: this.observation.snapshot().execution ?? 1,
        executionId: options.executionId,
        generation: options.generation,
        lastStatus: this.lastStatus === "failed" ? "failed" : "completed",
        parentTurnId: this.opts.turnId,
        parentToolCallId: this.opts.parentToolCallId,
      },
      compaction: {
        checkpointSummary: this.checkpointSummary,
        checkpointTokensBefore: this.checkpointTokensBefore,
        contextCompactions: this.contextCompactions,
        summaryMessageIndex: summaryIndex !== undefined && summaryIndex >= 0 ? summaryIndex : undefined,
      },
      modelBinding: {
        provider: {
          id: this.provider.id,
          name: this.provider.name,
          baseUrl: sanitizeBaseUrl(this.provider.baseUrl ?? ""),
          modelId: this.provider.modelId,
          api: apiBindingForProviderModel(this.provider).api,
          apiStyle: this.provider.apiStyle,
          authKind: this.provider.authKind ?? "",
          supportsReasoning: this.provider.supportsReasoning,
          supportedThinkingLevels: this.provider.supportedThinkingLevels,
          endpointFingerprint: simplePromptFingerprint(sanitizeBaseUrl(this.provider.baseUrl ?? "")),
        },
        primaryModel: {
          id: this.primaryProvider.id,
          modelId: this.primaryProvider.modelId,
          api: apiBindingForProviderModel(this.primaryProvider).api,
          endpointFingerprint: simplePromptFingerprint(sanitizeBaseUrl(this.primaryProvider.baseUrl ?? "")),
        },
        thinkingLevel: this.thinkingLevel,
        ...(this.opts.thinkingOverride !== undefined ? { thinkingOverride: this.opts.thinkingOverride } : {}),
        fallbackIndex: this.fallbackIndex,
        attemptedModels: Array.from(this.attemptedModels),
        modelFailures: [...this.modelFailures],
        fallbackModels: this.opts.fallbackModels?.map((f) => ({
          key: f.key,
          provider: f.provider
            ? {
                id: f.provider.id,
                name: f.provider.name,
                baseUrl: sanitizeBaseUrl(f.provider.baseUrl ?? ""),
                modelId: f.provider.modelId,
                api: apiBindingForProviderModel(f.provider).api,
                authKind: f.provider.authKind,
                endpointFingerprint: simplePromptFingerprint(sanitizeBaseUrl(f.provider.baseUrl ?? "")),
              }
            : undefined,
        })),
      },
      config: {
        task: this.opts.task,
        definition: { ...this.opts.definition },
        systemPrompt: this.opts.systemPrompt,
        systemPromptFingerprint: simplePromptFingerprint(this.opts.systemPrompt),
        toolNames: this.opts.tools.map((t) => t.name),
        ...(this.opts.activeExtensionTools ? { activeExtensionTools: this.opts.activeExtensionTools() } : {}),
        toolsFingerprint: computeToolsFingerprint(this.opts.tools),
        permissions: {
          subagentCanMutate: subagentCanMutate(this.opts.definition, this.opts.tools.map((t) => t.name)),
        },
      },
      usage: {
        turns: this.turns,
        toolCalls: this.toolCalls,
        usage: this.usage ? { ...this.usage } : undefined,
        executionUsage: this.executionUsage ? { ...this.executionUsage } : undefined,
        lastReportText: this.lastReportText,
        activityDurationMs,
      },
      observer: observerSnapshot,
      messages: encodedMessages,
    };

    return validateCheckpoint(checkpoint);
  }

  private async execute(instruction: string): Promise<SubagentRunResult> {
    const signal = this.runSignal();
    if (signal?.aborted) {
      return this.result("aborted", "");
    }
    // Recovery state is per execution: a `TaskResume` re-budgets the context and
    // gets its own single overflow attempt, exactly like a new session prompt.
    this.overflowCompactionAttempted = false;
    this.pendingOverflowCompaction = false;
    this.contextFailure = undefined;
    const onAbort = () => {
      this.observation.stop("session");
      // 停止优先：未注入的指导不再进入子上下文（回执已由 observation.stop 作废）。
      this.agent.clearSteeringQueue();
      this.runAbortController.abort();
      this.agent.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let caughtError: ReturnType<typeof classifyAgentError> | undefined;
    try {
      if (this.opts.prepareSystemPrompt) {
        const prompt = await this.opts.prepareSystemPrompt(signal);
        if (signal.aborted) return this.result("aborted", "");
        this.setSystemPrompt(prompt);
      }
      await this.agent.prompt(instruction);
      await this.agent.waitForIdle();
      while (!signal?.aborted) {
        if (this.pendingProviderRetry) {
          await this.retryPendingProviderFailure();
        } else if (this.contextFailure) {
          // Raised by the next-request hook; reported below.
          break;
        } else if (this.pendingOverflowCompaction) {
          this.pendingOverflowCompaction = false;
          const outcome = await this.checkpointAfterOverflow(signal);
          if (outcome === "aborted") {
            return this.result("aborted", "The delegated task was aborted.");
          }
          if (outcome === "compacted") {
            await this.agent.continue();
            await this.agent.waitForIdle();
          }
        } else if (this.streamError && this.useNextModel()) {
          await this.agent.continue();
          await this.agent.waitForIdle();
        } else if (!this.streamError && this.observation.hasGuides) {
          // 兜底路径：指导在本轮循环的空档（最后一次 steering 轮询之后）到达。
          // 仍然只走 steer + continue，绝不重发 prompt，也不重放工具结果。
          this.steerAcceptedGuides();
          if (signal.aborted || !this.agent.hasQueuedMessages()) {
            // 队列已空且无法再送达：明确作废，不空转、不谎报已应用。
            this.observation.cancelUndeliverableGuides("The guidance could not be delivered to the subagent's context.");
            break;
          }
          await this.agent.continue();
          await this.agent.waitForIdle();
        } else {
          break;
        }
      }
    } catch (error) {
      caughtError = classifyAgentError(error);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.finalizeCurrentAssistant();
    }

    const partial = this.partialOutput || this.lastReportText;
    if (signal?.aborted || this.turnAborted || caughtError?.code === "TURN_ABORTED") {
      return this.result("aborted", partial);
    }
    if (this.contextFailure) {
      return this.result("failed", "", this.contextFailure);
    }
    if (this.mutationTermination) {
      return this.result("failed", partial, this.mutationTermination);
    }
    if (this.streamError) {
      if (this.lastStatus === undefined && !this.opts.fallbackModels?.length && this.turns >= 1 &&
          !this.modelHasStarted && !this.unconfirmedProviderOutcome) {
        const failed = this.agent.state.messages.at(-1);
        // Agent 的调度异常也会生成 assistant 错误行；只有模型流结果带有本轮思考档位。
        if (failed?.role === "assistant" && failed.stopReason === "error" && failed.thinkingLevel !== undefined) {
          this.initialRequestRejected = this.isExplicitProviderRejection(classifyProviderError(failed, this.retryState.status));
        }
      }
    }
    const failure = caughtError ?? this.streamError;
    if (failure) return this.result("failed", partial, this.terminalError(failure));
    if (this.lastReportTruncated) {
      const produced = this.lastReportText.length;
      return this.result("failed", partial, {
        code: "SUBAGENT_OUTPUT_TRUNCATED", charactersProduced: produced,
        ...(this.opts.delegationId ? { resumeId: this.opts.delegationId } : {}),
      });
    }
    if (!this.lastReportText.trim()) return this.result("failed", "", { code: "SUBAGENT_NO_REPORT" });
    return this.result("completed", this.lastReportText);
  }

  private dedupeToolCalls(messages: AgentMessage[]): AgentMessage[] {
    const drop = dedupeToolCallMessages(messages);
    reportDuplicateToolCallDrop(this.opts.sessionId, drop);
    return drop.messages;
  }

  private recordUsage(usage: MessageUsage): void {
    this.usage = addUsage(this.usage, usage);
    this.executionUsage = addUsage(this.executionUsage, usage);
    this.emit({ type: "usage", usage });
  }

  private bindingFor(
    provider: RuntimeProviderConfig,
    thinkingLevel: SubagentThinkingLevel,
  ) {
    return subagentModelBinding({
      provider,
      thinkingLevel,
      sessionId: this.opts.sessionId,
      maxTokens: this.opts.definition.maxTokens,
      onUsage: usage => this.recordUsage(usage),
      uniqueToolCalls: this.uniqueToolCalls,
    }, this.retryState);
  }

  private modelBinding() {
    return this.bindingFor(this.provider, this.thinkingLevel);
  }

  /** The session's automatic-compaction setting gates the delegate's checkpoints. */
  private get compactionEnabled(): boolean {
    return this.opts.compactionEnabled !== false;
  }

  private modelContextWindow(): number {
    return effectiveModelContextWindow(this.agent.state.model);
  }

  /** Shared model-window budget, retained independently of snapshot format. */
  private contextBudget(messages: readonly AgentMessage[]): ContextBudget {
    const budget = contextBudgetFor(this.agent.state.model, [...messages], this.opts.contextStrategy);
    const requestTokens = estimateOutputCapInputTokens({
      messages: messages.filter(
        (message): message is Extract<AgentMessage, { content: unknown }> =>
          message.role !== "system" && "content" in message,
      ),
      systemPrompt: this.agent.state.systemPrompt,
      tools: this.agent.state.tools,
    }, this.agent.state.model);
    return { ...budget, tokens: Math.max(budget.tokens, requestTokens) };
  }


  /**
   * The summary binding for the delegate's current model. Re-resolved on every
   * checkpoint, so a fallback switch re-budgets against the model actually
   * bound. The parent's summary provider is used only when it is available and
   * at least as wide as the delegate's own model (`compaction-model.ts`).
   */
  private compactionBinding() {
    const provider =
      (this.opts.compactionProvider
        ? resolveCompactionProvider(this.provider, this.opts.compactionProvider)
        : undefined) ?? this.provider;
    const model = buildProviderModel(provider);
    return {
      provider,
      model,
      models: createProviderModels(provider, model),
      thinkingLevel: compactionThinkingLevel(provider),
    };
  }


  /**
   * Compact when the next provider request would cross the delegate's safe
   * budget. `false` means the context could not be reduced, and the caller must
   * fail loudly instead of issuing the request.
   */
  private async ensureContextFits(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const budget = this.contextBudget(this.agent.state.messages);
    if (!this.compactionEnabled) return budget.tokens < budget.hardLimit;
    if (budget.tokens < automaticCompactionThresholdFor(budget)) return true;
    if (await this.checkpointContext(signal) === "compacted") return true;
    const fits = this.contextBudget(this.agent.state.messages).tokens < budget.hardLimit;
    if (fits) this.contextFailure = undefined;
    return fits;
  }

  /** Transform runs after the pending prompt is appended, before every request. */
  private async prepareRequestContext(
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    const requestSignal = signal ?? this.runSignal();
    const throwIfAborted = () => {
      if (!requestSignal.aborted && !this.runSignal().aborted) return;
      const error = new Error("The delegated task was aborted during context preparation.");
      error.name = "AbortError";
      throw error;
    };
    throwIfAborted();
    this.setAgentMessages([...messages]);
    if (!(await this.ensureContextFits(requestSignal))) {
      throwIfAborted();
      this.contextFailure ??= { code: "CONTEXT_COMPACTION_FAILED", message: SUBAGENT_CHECKPOINT_FAILURE_MESSAGE };
      throw new Error(`CONTEXT_COMPACTION_FAILED: ${this.contextFailure.message}`);
    }
    throwIfAborted();
    // The core's transform only changes the outbound view. Mutate the loop's
    // array too so its next request cannot resurrect pre-checkpoint history.
    const prepared = this.agent.state.messages;
    messages.splice(0, messages.length, ...prepared);
    return messages;
  }

  /**
   * One overflow recovery per execution, like the session runtime: checkpoint
   * this delegate's context and continue the same model at the failed request.
   * A second overflow follows the ordinary fallback/failure path, so no model
   * is asked to retry an oversized request forever.
   */
  private async checkpointAfterOverflow(
    signal: AbortSignal,
  ): Promise<"compacted" | "unavailable" | "aborted"> {
    if (signal.aborted) return "aborted";
    // The rejected request's own assistant row must not enter the transcript the
    // checkpoint is built from, and `continue()` needs it gone.
    const transcript = [...this.agent.state.messages];
    const messages = [...transcript];
    if (messages.at(-1)?.role === "assistant") messages.pop();
    this.setAgentMessages(messages);
    const outcome = await this.checkpointContext(signal);
    if (outcome === "aborted") return "aborted";
    if (outcome === "compacted") return "compacted";
    // Nothing could be reduced: hand the request to the ordinary failure path,
    // which may still find a wider fallback model, and fail visibly if it does
    // not. The rejected row is restored because that path decides what to drop,
    // and no request is issued while it is still in place.
    this.setAgentMessages(transcript);
    this.contextFailure = undefined;
    this.streamError ??= {
      code: "CONTEXT_TOO_LARGE",
      message:
        "The provider rejected an oversized model context and it could not be reduced.",
    };
    return "unavailable";
  }

  /**
   * Checkpoint the delegate's context and persist that reduced state through
   * the existing snapshot codec. The summary covers everything older than the
   * boundary and the retained tail carries the delegated brief plus the newest
   * instruction, so the task, later guidance, completed changes and remaining
   * work all survive the boundary. An existing summary is updated rather than
   * replaced, the same way the session runtime accumulates one across
   * checkpoints.
   */
  private async checkpointContext(
    signal: AbortSignal,
  ): Promise<"compacted" | "failed" | "aborted"> {
    if (signal.aborted) return "aborted";
    const messages = this.agent.state.messages;
    const source = messages.filter(
      (message) => message !== this.summaryMessage && message.role !== "system",
    );
    if (source.length === 0) {
      this.contextFailure = { code: "CONTEXT_COMPACTION_FAILED", message: "No new history can be summarized to reduce the delegate context." };
      return "failed";
    }
    const budget = this.contextBudget(messages);
    const binding = this.compactionBinding();
    // Keep the real carried-forward summary and drop any recovery notice, so a
    // chained checkpoint updates the history it has instead of cementing a
    // failure notice that never was a summary.
    const previousSummary = stripCompactionFallbackNotice(this.checkpointSummary);
    const preparation = shapeCheckpointPreparation(
      prepareLinearCheckpointPreparation({
        messages: source,
        ...(previousSummary ? { previousSummary } : {}),
        fileOps: fileOpsFromMessages(source),
        budget,
      }),
      {
        retentionCandidates: subagentRetentionCandidates(source),
        retainedUserTokens: retainedUserMessageBudget(budget),
      },
    );

    let summary: string | undefined;
    let summaryThinkingLevel: MessageUsage["thinkingLevel"];
    // Do not send a summary request that cannot fit its model's window.
    // Failure retains the original transcript rather than omitting work.
    const summaryBudget = prepareDelegateSummaryBudget(preparation, budget, binding.model);
    if (summaryBudget) {
      const result = await generateCompactionSummary({
        preparation,
        budget: summaryBudget,
        provider: binding.provider,
        models: binding.models,
        model: binding.model,
        sessionId: this.opts.sessionId,
        ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
        signal,
        onUsage: usage => {
          summaryThinkingLevel = usage.thinkingLevel;
          this.recordUsage(usage);
        },
      });
      if (signal.aborted) return "aborted";
      if (result.ok) {
        summary = result.value.summary;
      }
    }

    const summarized = summary !== undefined && this.installCheckpoint(summary, preparation.retainedTail, budget);
    if (!summarized && !this.installDegradedContext(source, budget)) {
      this.contextFailure = subagentContextOverflowError(this.provider.modelId);
      return "failed";
    }
    // 只写子任务时间线，不触发主会话的压缩事件，也不把回执加入模型上下文。
    const id = `subagent-compaction:${randomUUID()}`;
    const details = {
      generation: this.contextCompactions + 1,
      ...(summarized ? { summary, modelId: binding.provider.modelId, providerId: binding.provider.id } : {}),
      ...(summarized && summaryThinkingLevel ? { summaryThinkingLevel } : {}),
    };
    if (summarized) this.contextCompactions += 1;
    this.emit({ type: "message_end", message: {
      id, role: "tool", toolName: "TaskCompaction", toolCallId: id,
      parentToolCallId: this.opts.parentToolCallId, agentName: this.opts.definition.name,
      createdAt: nowIso(), status: "complete", toolStatus: "success", content: "",
      toolResult: { details },
    } });
    return "compacted";
  }

  /** Install atomically only when the complete summary and retained instructions fit. */
  private installCheckpoint(
    summary: string,
    retainedTail: readonly AgentMessage[],
    budget: ContextBudget,
  ): boolean {
    const message = createCompactionSummaryMessage(
      `${SUBAGENT_CHECKPOINT_NOTICE}\n\n${summary}`,
      budget.tokens,
      Date.now(),
    );
    const messages: AgentMessage[] = [message, ...retainedTail];
    if (this.contextBudget(messages).tokens >= budget.hardLimit) return false;
    this.summaryMessage = message;
    this.checkpointSummary = summary;
    this.checkpointTokensBefore = budget.tokens;
    this.setAgentMessages(messages);
    return true;
  }
  /** Last-resort bounded context when summary generation cannot succeed. */
  private installDegradedContext(
    source: AgentMessage[],
    budget: ContextBudget,
  ): boolean {
    const degraded = degradedDelegateMessages(
      source,
      this.opts.task,
      this.agent.state.model,
      { systemPrompt: this.agent.state.systemPrompt, tools: this.agent.state.tools },
    );
    // 此助手消息的旧 usage 描述降级前窗口；边界已由逐消息估算保证。
    if (!degraded || this.contextBudget(degraded).tokens >= budget.hardLimit) {
      return false;
    }
    this.summaryMessage = undefined;
    this.checkpointSummary = undefined;
    this.checkpointTokensBefore = budget.tokens;
    this.contextDegraded = true;
    this.setAgentMessages(degraded);
    return true;
  }


  private useNextModel(): boolean {
    // An aborted turn never continues, whether the signal flipped yet or the
    // cancel was only visible on the settled message.
    if (this.runSignal().aborted || this.turnAborted || !this.streamError || this.streamError.code === "TURN_ABORTED") return false;
    if (!this.opts.fallbackModels?.length) return false;
    const failed = this.agent.state.messages.at(-1);
    // Only a provider's terminal assistant error permits fallback. Host/tool
    // failures, cancellation, and unexpected internal exceptions do not.
    if (failed?.role !== "assistant" || failed.stopReason !== "error") return false;
    if (readLocalRequestErrorDetails(failed)) return false;
    this.recordModelFailure(`${this.provider.id}/${this.provider.modelId}`, this.streamError);
    const carried = this.agent.state.messages.slice(0, -1);
    while (this.fallbackIndex < this.opts.fallbackModels.length) {
      const next = this.opts.fallbackModels[this.fallbackIndex++];
      if (!next.provider) {
        this.recordModelFailure(next.key, {
          code: "MODEL_NOT_CONFIGURED",
          message: "The configured fallback model could not be resolved.",
        });
        continue;
      }
      const identity = `${next.provider.id}/${next.provider.modelId}`;
      if (this.attemptedModels.has(identity)) continue;
      this.attemptedModels.add(identity);
      const requested = this.opts.thinkingOverride ?? this.opts.definition.fallbackThinkingLevels?.[next.key]
        ?? this.opts.definition.thinkingLevel ?? this.opts.inheritedThinkingLevel ?? this.opts.thinkingLevel;
      const thinking = requested === "omit" ? "omit" : clampThinkingLevel(next.provider, requested);
      const binding = this.bindingFor(next.provider, thinking);
      const budget = contextBudgetFor(binding.model, carried, this.opts.contextStrategy);
      if (budget.tokens >= budget.hardLimit) {
        this.recordModelFailure(identity, {
          code: "SUBAGENT_CONTEXT_OVERFLOW",
          message: `The carried context (~${budget.tokens} tokens) does not fit this model's safe budget (${budget.hardLimit} tokens).`,
        });
        continue;
      }
      this.provider = next.provider;
      this.thinkingLevel = thinking;
      this.agent.state.model = binding.model;
      this.agent.state.thinkingLevel = binding.agentThinkingLevel;
      this.agent.streamFunction = binding.streamFn;
      this.agent.getApiKey = binding.getApiKey;
      this.setAgentMessages(carried);
      this.streamError = undefined;
      this.providerRetryAttempt = 0;
      this.lastReportText = "";
      this.lastReportTruncated = false;
      this.opts.onModelChange?.(this.provider, this.thinkingLevel);
      this.partialOutput = "";
      return !this.runSignal().aborted;
    }
    return false;
  }

  private recordModelFailure(model: string, error: { code: string; message: string }): void {
    error = safeDelegationFailure(error);
    this.modelFailures.push({ model, ...error });
    this.emit({
      type: "message_end",
      message: {
        ...this.newAssistantRow(),
        content: `Model ${model} failed (${error.code}): ${error.message}`,
        status: "error",
        isError: true,
      },
    });
  }

  private isExplicitProviderRejection(error: ReturnType<typeof classifyAgentError>): boolean {
    if (error.details?.origin || error.code === "TURN_ABORTED" || error.code === "NETWORK_ERROR" ||
        error.code === "TIMEOUT" || error.code === "STREAM_FAILED") return false;
    // 真实的 HTTP 错误码优先；成功连接也可能在流内返回应用层拒绝。
    const wireStatus = this.retryState.status;
    const status = wireStatus !== undefined && wireStatus >= 400 ? wireStatus : error.details?.providerStatus;
    if (typeof status === "number" && status >= 400) {
      return status < 500 && !isUnconfirmedProviderStatus(status);
    }
    if (error.code === "PROVIDER_UNAUTHORIZED" || error.code === "MODEL_NOT_CONFIGURED" ||
        error.code === "CONTEXT_TOO_LARGE") return true;
    if (error.code !== "PROVIDER_ERROR") return false;
    // 通用分类不识别这些结构化模型拒绝码；计费等终态复用通用分类。
    return /(?:^|"code"\s*:\s*")(?:model_not_found|model_unavailable|model_not_available)\b/i.test(error.message) ||
      (wireStatus !== undefined && wireStatus >= 200 && wireStatus < 300 && !error.retriable);
  }

  private claimProviderRetry(
    error: ReturnType<typeof classifyAgentError>,
    _phase: "request" | "stream",
  ): number | undefined {
    const matched = matchesAdditionalProviderRetry(error, this.opts.providerRetryRules, this.provider.id, this.retryState.status);
    const attempt = nextProviderRetryAttempt(error, this.providerRetryAttempt, this.opts.providerRetryCount, matched);
    if (attempt !== undefined) {
      this.providerRetryAttempt = attempt;
      this.unconfirmedProviderOutcome ||= !this.isExplicitProviderRejection(error);
    }
    return attempt;
  }

  private async retryPendingProviderFailure(): Promise<void> {
    const retryError = this.pendingProviderRetry;
    if (!retryError) return;
    this.pendingProviderRetry = undefined;
    // A failed provider stream can leave more than one assistant row after a
    // tool round. Compaction may already have replaced the failed assistant
    // with a summary or retained user message, so an assistant tail is
    // optional. Remove any failed suffix before continuing.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.setAgentMessages(messages);
    this.providerRetryInProgress = true;
    try {
      const delayMs =
        retryError.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              this.providerRetryAttempt,
              this.retryState.headers,
            )
          : providerSetupRetryDelayMs(
              this.providerRetryAttempt,
              undefined,
              this.retryState.headers,
            );
      await delayWithAbort(delayMs, this.runSignal());
      if (this.opts.signal?.aborted) return;
      await this.agent.continue();
      await this.agent.waitForIdle();
    } finally {
      this.providerRetryInProgress = false;
    }
  }

  /** Map a terminal context rejection after every fallback had its chance. */
  private terminalError(error: { code: string; message: string }): { code: string; message: string } {
    if (error.code === "CONTEXT_TOO_LARGE" || error.code === "SUBAGENT_CONTEXT_OVERFLOW") {
      return subagentContextOverflowError(this.provider.modelId);
    }
    return error;
  }

  private saveScratchReport(text: string): string | undefined {
    if (!this.opts.scratchDir || text.length <= MAX_SUBAGENT_REPORT_CHARS) {
      return undefined;
    }
    try {
      const dir = join(
        this.opts.scratchDir,
        "delegations",
        scratchPathSegment(this.opts.parentToolCallId),
        `execution-${this.observation.snapshot().execution ?? 1}`,
      );
      mkdirSync(dir, { recursive: true });
      const target = join(dir, "report.md");
      writeFileSync(target, text, "utf8");
      return target;
    } catch {
      return undefined;
    }
  }

  private result(
    status: SubagentRunStatus,
    report: string,
    error?: Partial<SubagentRunResult["error"]>,
  ): SubagentRunResult {
    this.executing = false;
    this.lastStatus = status;
    if (status === "failed") this.pendingProviderRetry = undefined;
    // 本轮结束：队列里残留的未注入指导不得跨执行泄漏到下一次召回。
    this.agent.clearSteeringQueue();
    if (status === "aborted") this.observation.stop("session");
    this.observation.finish(status === "aborted" ? "stopped" : status === "completed" ? "completed" : "failed");
    const name = this.opts.definition.name;
    const text = report.trim();
    // A degraded run must say so, or the parent would read a partial answer
    // as a complete one (ADR 0299, decision 4).
    const degradationNote = this.contextDegraded
      ? "Note: this subagent's context exceeded its model's window and older working history was discarded without a summary, so this report may be incomplete."
      : this.contextCompactions > 0
        ? `Context: the delegate's own context was checkpointed ${this.contextCompactions} time(s) in memory; earlier history was summarized and every tool record is still in the transcript.`
        : undefined;
    const scratchReportPath = status === "completed" ? this.saveScratchReport(text) : undefined;
    const body = scratchReportPath
      ? `Complete subagent report (${text.length} characters) was saved to: ${scratchReportPath}`
      : text;
    return {
      agentName: name,
      modelId: this.provider.modelId,
      thinkingLevel: this.thinkingLevel,
      status,
      ...delegationReport(status, body, error, degradationNote),
      turns: this.turns,
      ...(this.contextDegraded ? { contextDegraded: true } : {}),
      toolCalls: this.toolCalls,
      ...(this.contextCompactions > 0
        ? { contextCompactions: this.contextCompactions }
        : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      executionUsage: this.executionUsage,
      ...(this.modelFailures.length ? { modelFailures: [...this.modelFailures] } : {}),
      ...(this.lastReportTruncated ? { outputTruncated: true } : {}),
      ...(scratchReportPath ? { scratchReportPath } : {}),
    };
  }

  /** Parent bookkeeping: host failures and a mutation-failure terminate. */
  private async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> {
    const parent = this.opts.resolveToolOutcome?.(context);
    const terminate = parent?.terminate === true;
    const result = await mediaStore.externalize(context.result);
    if (terminate && parent?.error) this.mutationTermination = parent.error;
    return {
      content: result.content,
      details: result.details,
      ...(parent?.isError ? { isError: true } : {}),
      ...(terminate ? { terminate: true } : {}),
    };
  }

  /**
   * TaskGuide 的入口。受理后立即把指导文本以 steer 排入子代理当前轮（与用户“立即发送”
   * 复用同一底层机制），不再等本轮结束后另发 prompt。返回的是本次命令的受理回执；
   * applying/applied/cancelled 的后续状态通过 observation 事件回执。
   */
  guide(instruction: string, interval?: number, commandId?: string, source?: SubagentGuideReceipt["source"]): SubagentGuideReceipt {
    const receipt = this.observation.guide(instruction, interval, commandId, source);
    if (receipt.status !== "accepted") return receipt;
    this.hasAcceptedGuide = true;
    if (this.executing) this.steerAcceptedGuides();
    return receipt;
  }

  /**
   * 把已受理的指导排入子代理当前轮：文本在下一个轮次边界注入模型上下文，
   * 正在运行的工具不被强杀，尚未进入执行批次的旧工具由 beforeToolCall 跳过。
   * 未运行（尚未开始或已在空档）时保持 accepted，由运行循环兜底送达。
   */
  private steerAcceptedGuides(): boolean {
    if (this.observation.stopping || this.runSignal().aborted) return false;
    const text = this.observation.applyGuides();
    if (!text) return false;
    const message: AgentMessage = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
    this.observation.bindSteeredMessage(message);
    this.agent.steer(message);
    return true;
  }

  stop(source: NonNullable<SubagentCollaborationSnapshot["stopSource"]>): void {
    this.observation.stop(source);
    // 停止优先：已排队但未注入的指导不再进入子上下文。
    this.agent.clearSteeringQueue();
    this.runAbortController.abort();
    this.agent.abort();
  }

  private beforeToolCall(context: BeforeToolCallContext): BeforeToolCallResult | undefined {
    if (this.runSignal().aborted || this.observation.stopping) {
      return { block: true, reason: "SUBAGENT_STOPPED: not executed; do not retry." };
    }
    if (this.observation.hasGuides) {
      return { block: true, reason: "SUBAGENT_GUIDED: not executed because parent guidance is pending. Replan after the guidance; do not retry the old plan automatically." };
    }
    if (this.observation.begin(context.toolCall.id, context.toolCall.name, context.args)) this.toolCalls += 1;
    return undefined;
  }

  private emit(event: AgentEventEnvelope["event"]): void {
    this.opts.onEvent({
      sessionId: this.opts.sessionId,
      turnId: this.opts.turnId,
      ts: Date.now(),
      event,
      parentToolCallId: this.opts.parentToolCallId,
      agentName: this.opts.definition.name,
    });
  }

  /**
   * Idle and duration watchdogs are withdrawn (D328). Stopping a delegate is
   * the parent agent's `TaskStop` or the user's Stop, not a timer, so the
   * only abort sources are the parent's signal and this run's own controller.
   */
  private runSignal(): AbortSignal {
    return AbortSignal.any(
      this.opts.signal
        ? [this.opts.signal, this.runAbortController.signal]
        : [this.runAbortController.signal],
    );
  }

  private newAssistantRow(): UiMessage {
    return {
      id: randomUUID(),
      role: "assistant",
      content: "",
      createdAt: nowIso(),
      status: "streaming",
      modelId: this.provider.modelId,
      providerId: this.provider.id,
      parentToolCallId: this.opts.parentToolCallId,
      agentName: this.opts.definition.name,
    };
  }

  /**
   * Translate delegate events into transcript events.
   *
   * Only message and tool events are forwarded. `agent_end`, `turn_end` and
   * error events stay inside: Electron main ends the durable turn on those,
   * and a delegate finishing must never end the parent's turn.
   */
  private handleEvent(event: AgentEvent): void {
    if (!this.modelHasStarted && !this.opts.fallbackModels?.length &&
        (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
        event.message.role === "assistant" && event.message.content.some((block) => {
          if (block.type === "text") return !!block.text.trim();
          if (block.type === "thinking") return !!block.thinking.trim() || !!block.thinkingSignature;
          return true; // 工具调用（含服务商托管工具）也是模型活动。
        })) this.noteModelStarted();
    switch (event.type) {
      case "turn_start":
        this.turns += 1;
        this.currentTurnSettledOk = false;
        this.opts.onObservation?.({ kind: "snapshot" });
        break;
      case "turn_end":
        if (this.currentTurnSettledOk) {
          this.noteModelStarted();
          this.observation.completeTurn();
        }
        this.currentTurnSettledOk = false;
        this.opts.onTurnEnd?.(event.message);
        break;
      case "message_start": {
        if (event.message.role === "user") {
          // 只有本运行以 steer 排入的指导消息才回执 applied（对象身份匹配）；
          // 父级任务/召回指令不改任何回执。指导行本身不进转录，只留 TaskGuidance 伪行。
          this.observation.noteInjectedMessage(event.message);
          break;
        }
        if (event.message.role !== "assistant") break;
        const content = assistantContent((event.message as AssistantMessage).content);
        const retryingAssistant = this.providerRetryInProgress
          ? this.currentAssistant
          : undefined;
        this.currentAssistant = {
          ...(retryingAssistant ?? this.newAssistantRow()),
          content: content.text,
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          status: "streaming",
        };
        if (retryingAssistant) {
          this.providerRetryInProgress = false;
          this.emit({ type: "message_update", message: this.currentAssistant });
        } else {
          this.emit({ type: "message_start", message: this.currentAssistant });
        }
        break;
      }
      case "message_update": {
        if (!this.currentAssistant || event.message.role !== "assistant") break;
        const content = assistantContent((event.message as AssistantMessage).content);
        const previousText = this.currentAssistant.content;
        const previousThinking = this.currentAssistant.thinking ?? "";
        const nextText = content.hasText ? content.text : previousText;
        const nextThinking = content.hasThinking
          ? content.thinking
          : previousThinking;
        const textDelta = content.hasText
          ? cumulativeDelta(previousText, content.text)
          : { delta: "", reset: false };
        const thinkingDelta = content.hasThinking
          ? cumulativeDelta(previousThinking, content.thinking)
          : { delta: "", reset: false };
        this.currentAssistant = {
          ...this.currentAssistant,
          content: nextText,
          ...(nextThinking ? { thinking: nextThinking } : {}),
          status: "streaming",
        };
        if (
          textDelta.delta ||
          thinkingDelta.delta ||
          textDelta.reset ||
          thinkingDelta.reset
        ) {
          this.emit({
            type: "message_update",
            message: this.currentAssistant,
            ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
            ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
            ...(textDelta.reset ? { resetText: true } : {}),
            ...(thinkingDelta.reset ? { resetThinking: true } : {}),
          });
        }
        break;
      }
      case "message_end": {
        if (event.message.role !== "assistant") break;
        const message = event.message as AssistantMessage;
        const content = assistantContent(message.content);
        const stopReason = message.stopReason as string | undefined;
        // Read the cancel off the settled message, the same way the session
        // runtime does: pi-ai wraps an AbortError that fired before the signal
        // flipped in a local marker whose preserved cause name is the only
        // trace of the Stop. An abort is not a failure, so it neither retries
        // nor produces an error row; other local errors stay terminal below.
        const localError = readLocalRequestErrorDetails(message);
        const aborted =
          stopReason === "aborted" || localError?.causeName === "AbortError";
        if (aborted) this.turnAborted = true;
        const streamFailure = !aborted && stopReason === "error";
        let classifiedError: ReturnType<typeof classifyAgentError> | undefined;
        let retryAttempt: number | undefined;
        if (streamFailure) {
          classifiedError = withProviderFetchFailure(
            classifyProviderError(message, this.retryState.status),
            this.retryState.failure,
          );
        }
        // Recover only a rejected request. A successful tool-use reply may
        // already have effects before the run loop yields; never replay it based
        // solely on oversized usage reported by a provider.
        const overflow = !localError && streamFailure && (
          isContextOverflow(message, this.modelContextWindow()) ||
          classifiedError?.code === "CONTEXT_TOO_LARGE"
        );
        const failed = streamFailure || overflow;
        if (failed) {
          const failure: ReturnType<typeof classifyAgentError> =
            classifiedError ?? {
              code: "CONTEXT_TOO_LARGE",
              message: "The provider stopped an oversized model context",
              retriable: false,
            };
          if (
            overflow &&
            this.compactionEnabled &&
            !this.overflowCompactionAttempted &&
            !this.runSignal().aborted
          ) {
            this.overflowCompactionAttempted = true;
            this.pendingOverflowCompaction = true;
          } else {
            retryAttempt = failure.details?.origin === "local"
              ? undefined : this.claimProviderRetry(failure, "stream");
            if (retryAttempt !== undefined) {
              this.pendingProviderRetry = failure;
            } else {
              this.streamError = failure.details?.origin === "local"
                ? failure
                : { code: failure.code, message: failure.message };
            }
          }
        }
        if (!failed && !aborted) {
          this.currentTurnSettledOk = true;
          this.providerRetryAttempt = 0;
        }
        const messageUsage = usageFromPi(message.usage);
        // Identified requests deduplicate; legacy streams still contribute their usage.
        this.usage = addUsage(this.usage, messageUsage);
        this.executionUsage = addUsage(this.executionUsage, messageUsage);
        // Failed attempts can only supply partial output. Only a clean
        // assistant message may replace the report, never a tool-only turn.
        const text = content.hasText ? content.text : this.currentAssistant?.content ?? "";
        if (failed || aborted) {
          if (text.trim()) this.partialOutput = text;
        } else if (stopReason === "length" || stopReason === "max_tokens") {
          this.lastReportText = text;
          this.lastReportTruncated = true;
          this.partialOutput = "";
        } else if (content.text.trim()) {
          this.lastReportText = content.text;
          this.lastReportTruncated = false;
          this.partialOutput = "";
          this.observation.noteStatement(content.text);
        }
        if (retryAttempt !== undefined) {
          this.currentAssistant = {
            ...(this.currentAssistant ?? this.newAssistantRow()),
            content: content.hasText
              ? content.text
              : (this.currentAssistant?.content ?? ""),
            ...(content.hasThinking && content.thinking
              ? { thinking: content.thinking }
              : {}),
            status: "streaming",
            ...(messageUsage ? { usage: messageUsage } : {}),
          };
          this.emit({ type: "message_update", message: this.currentAssistant });
          break;
        }
        const row: UiMessage = {
          ...(this.currentAssistant ?? this.newAssistantRow()),
          content: content.hasText
            ? content.text
            : (this.currentAssistant?.content ?? ""),
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          status: failed ? "error" : aborted ? "aborted" : "complete",
          ...(messageUsage ? { usage: messageUsage } : {}),
          ...(failed ? { isError: true } : {}),
          ...(classifiedError?.details?.origin === "local" ||
              isCertificateVerificationError(classifiedError?.details?.networkCode)
            ? { error: classifiedError } : {}),
        };
        this.currentAssistant = undefined;
        this.emit({ type: "message_end", message: row });
        break;
      }
      case "tool_execution_start":
        this.noteModelStarted();
        this.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        break;
      case "tool_execution_update":
        this.noteModelStarted();
        this.emit({
          type: "tool_update",
          toolCallId: event.toolCallId,
          partialResult: event.partialResult,
        });
        break;
      case "tool_execution_end": {
        this.noteModelStarted();
        this.observation.end(event.toolCallId, event.result, event.isError);
        const toolEnd = {
          type: "tool_end" as const,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        };
        const usage = usageForEvent({ sessionId: this.opts.sessionId, ts: Date.now(), event: toolEnd });
        if (usage) this.recordUsage(usage);
        this.emit(toolEnd);
        break;
      }
      default:
        break;
    }
  }

  /** Close a bubble left streaming when the run died without a message_end. */
  private finalizeCurrentAssistant(): void {
    if (!this.currentAssistant) return;
    if (this.currentAssistant.content.trim()) this.partialOutput = this.currentAssistant.content;
    this.streamError ??= safeDelegationFailure({ code: "STREAM_FAILED" });
    const row: UiMessage = { ...this.currentAssistant, status: "aborted" };
    this.currentAssistant = undefined;
    this.emit({ type: "message_end", message: row });
  }
}
