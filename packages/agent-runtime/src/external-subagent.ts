import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEventEnvelope, MessageUsage, SubagentGuideReceipt, SubagentThinkingLevel, UiMessage } from "@pi-desktop/shared";
import { nowIso } from "./agent-messages.js";
import type { RuntimeHost } from "./host-client.js";
import { boundedReport, type SubagentRunResult } from "./subagent.js";
import { SubagentObserver, type SubagentObservation } from "./subagent-observer.js";

export type ExternalSubagentModel = { serverId: string; modelId: string };
export type ExternalSubagentModels = Record<string, ExternalSubagentModel>;

export const EXTERNAL_SUBAGENT_NO_RESUME = "External MCP subagent context cannot be restored from a snapshot.";
export const isExternalSubagentModel = (key: string): boolean => key.startsWith("mcp:");

const POLL_INTERVAL_MS = 250;
const GUIDE_RPC_TIMEOUT_MS = 105_000;
const RPC_TIMEOUT_MS = 10_000;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mcpText(response: unknown): string {
  if (!object(response) || !Array.isArray(response.content)) throw new Error("Invalid MCP tool response.");
  const text = response.content.flatMap((block) =>
    object(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
  ).join("\n");
  if (response.isError) throw new Error(text || "MCP tool failed.");
  return text;
}

function mcpObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!object(value)) throw new Error("Expected an MCP tool response containing a JSON object.");
  return value;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function terminalUsage(value: unknown, modelId: string, providerId: string, operationId: string): MessageUsage | undefined {
  if (!object(value)) return undefined;
  const { inputTokens, outputTokens, totalTokens } = value;
  if (!tokenCount(inputTokens) || !tokenCount(outputTokens) || !tokenCount(totalTokens)) return undefined;
  const usage: MessageUsage = { inputTokens, outputTokens, totalTokens, modelId, providerId, operationId, aggregation: "operation", costStatus: "unknown" };
  for (const key of ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
    if (tokenCount(value[key])) usage[key] = value[key];
  }
  return usage;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Options = {
  host: RuntimeHost;
  binding: ExternalSubagentModel;
  modelKey: string;
  agentName: string;
  delegationId: string;
  sessionId: string;
  turnId?: string;
  parentToolCallId: string;
  cwd: string;
  systemPrompt: string;
  task: string;
  thinkingLevel: SubagentThinkingLevel;
  reportIntervalSteps: number;
  intervalSource: "definition" | "dispatch";
  signal: AbortSignal;
  onEvent: (envelope: AgentEventEnvelope) => void;
  onObservation: (observation: SubagentObservation) => void;
};

/** An MCP execution reports events; it does not request host tools. */
export class ExternalSubagentRun {
  readonly observation: SubagentObserver;
  private runId?: string;
  private fallbackBeforeStart = false;
  private startDispatched = false;
  private stoppingAt?: number;
  private stopRequest?: Promise<void>;
  private stopError?: string;
  private assistant?: UiMessage;
  private lastText = "";
  private readonly activeTools = new Set<string>();
  private pendingGuides: { commandId: string; instruction: string }[] = [];
  private sendingGuides = false;

  constructor(private readonly options: Options) {
    this.observation = new SubagentObserver(options.delegationId, options.reportIntervalSteps,
      options.intervalSource, options.onObservation, [], false);
  }

  get canFallbackBeforeStart(): boolean { return this.fallbackBeforeStart && !this.hasAcceptedGuide; }
  private hasAcceptedGuide = false;

  stop(source: "user" | "parent" | "session"): void {
    if (this.observation.snapshot().phase === "finished" || this.stoppingAt !== undefined) return;
    this.stoppingAt = Date.now();
    this.observation.stop(source);
    this.pendingGuides = [];
    this.sendStop();
  }

  guide(instruction: string, interval?: number, commandId?: string, source?: SubagentGuideReceipt["source"]): SubagentGuideReceipt {
    const previous = commandId ? this.observation.guides.find((guide) => guide.commandId === commandId) : undefined;
    if (previous) return { ...previous };
    const receipt = this.observation.guide(instruction, interval, commandId, source);
    if (receipt.status === "accepted" && !receipt.reason) {
      this.hasAcceptedGuide = true;
      this.pendingGuides.push({ commandId: receipt.commandId, instruction });
      void this.sendGuides();
    }
    return receipt;
  }

  async run(): Promise<SubagentRunResult> {
    const { signal, cwd, binding, systemPrompt, task, thinkingLevel } = this.options;
    const abort = () => this.stop("parent");
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted || this.stoppingAt !== undefined) return this.finish("stopped");
      this.startDispatched = true;
      const started = mcpObject(await this.call("start", {
        cwd, model: binding.modelId, systemPrompt, task,
        ...(thinkingLevel !== "omit" ? { thinkingLevel } : {}),
      }));
      if (started.status === "failed" && started.canFallbackBeforeStart === true && started.runId === undefined) {
        this.fallbackBeforeStart = this.stoppingAt === undefined && !signal.aborted;
        return this.finish(this.fallbackBeforeStart ? "failed" : "stopped", undefined,
          { code: "MCP_SUBAGENT_NOT_STARTED", message: typeof started.error === "string" ? started.error : "MCP delegation was rejected before dispatch." });
      }
      if (typeof started.runId !== "string" || !started.runId) throw new Error("MCP start did not return a runId.");
      this.runId = started.runId;
      const multiplier = started.toolReportMultiplier;
      if (typeof multiplier === "number" && Number.isFinite(multiplier) && multiplier > 0) {
        this.observation.toolReportMultiplier = multiplier;
      }
      this.sendStop();
      void this.sendGuides();
      let cursor = 0;
      let hasExecutionEvidence = false;
      while (true) {
        const polled = mcpObject(await this.call("poll", { runId: this.runId, cursor }));
        if (typeof polled.cursor !== "number" || !Number.isSafeInteger(polled.cursor) || polled.cursor < cursor ||
            !Array.isArray(polled.events) || (polled.events.length > 0 && polled.cursor === cursor)) {
          throw new Error("MCP poll returned an invalid cursor or event list.");
        }
        cursor = polled.cursor;
        const { status, result, error, errorCode } = polled;
        if (status !== "running" && status !== "completed" && status !== "failed" && status !== "stopped") {
          throw new Error("MCP poll returned an unknown run status.");
        }
        hasExecutionEvidence ||= cursor !== 0 || (result !== undefined && result !== "") || polled.usage !== undefined;
        for (const event of polled.events) this.replayEvent(event);
        if (status !== "running") {
          const { modelKey, binding, delegationId } = this.options;
          const usage = terminalUsage(polled.usage, binding.modelId, modelKey.slice(0, modelKey.indexOf("/")),
            `mcp:${JSON.stringify([delegationId, modelKey, this.runId])}`);
          if (usage && thinkingLevel !== "omit") usage.thinkingLevel = thinkingLevel;
          if (usage) this.emit({ type: "usage", usage });
          const outcome = this.finish(status, typeof result === "string" ? result : undefined,
            status === "failed" ? { code: typeof errorCode === "string" ? errorCode : "MCP_SUBAGENT_FAILED",
              message: typeof error === "string" ? error : "The MCP subagent failed." } : undefined, usage);
          this.fallbackBeforeStart = status === "failed" && polled.canFallbackBeforeStart === true &&
            !hasExecutionEvidence && this.stoppingAt === undefined && !signal.aborted;
          return outcome;
        }
        if (this.stoppingAt !== undefined && Date.now() - this.stoppingAt >= RPC_TIMEOUT_MS) {
          throw new Error(this.stopError ? `MCP stop failed: ${this.stopError}` : "MCP stop did not reach a terminal status in time.");
        }
        await delay(POLL_INTERVAL_MS);
      }
    } catch (error) {
      this.stoppingAt ??= Date.now();
      this.sendStop();
      await this.stopRequest;
      // 此后不再 poll；只有 stop 已送达，才释放宿主记录。停止失败仍留给 sidecar 关闭时收尾。
      if (this.runId && !this.stopError) await this.call("release", { runId: this.runId }).catch(() => {});
      return this.finish("failed", undefined, {
        code: "MCP_SUBAGENT_UNCONFIRMED",
        message: `Could not confirm MCP execution termination: ${errorMessage(error)}`,
      });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async call(toolName: "start" | "poll" | "guide" | "stop" | "release", args: Record<string, unknown>): Promise<string> {
    const { host, binding, sessionId, delegationId, turnId } = this.options;
    return mcpText(await host.call("subagents.external.call", {
      sessionId, delegationId, ...(turnId ? { turnId } : {}), serverId: binding.serverId, toolName, args,
    }, toolName === "guide" ? GUIDE_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS));
  }

  private sendStop(): void {
    if (!this.startDispatched || this.stoppingAt === undefined || this.stopRequest) return;
    this.stopRequest = this.call("stop", this.runId === undefined ? {} : { runId: this.runId }).then(() => {}, (error: unknown) => {
      this.stopError = errorMessage(error);
    });
  }

  private async sendGuides(): Promise<void> {
    if (this.runId === undefined || this.sendingGuides) return;
    this.sendingGuides = true;
    try {
      while (this.pendingGuides.length && !this.observation.stopping) {
        const guide = this.pendingGuides.shift()!;
        const failure = await this.call("guide", { runId: this.runId, instruction: guide.instruction })
          .then(() => undefined, (error: unknown) => `MCP guide failed: ${this.observation.safe(errorMessage(error), 500)}`);
        this.observation.noteExternalGuideDelivery(guide.commandId, failure);
      }
    } finally {
      this.sendingGuides = false;
    }
  }

  private replayEvent(event: unknown): void {
    if (!object(event)) throw new Error("Invalid MCP subagent event.");
    if (event.kind === "text" && typeof event.text === "string") {
      if (!event.text) return;
      if (!this.assistant) {
        const { modelKey, binding, parentToolCallId, agentName } = this.options;
        this.assistant = { id: randomUUID(), role: "assistant", content: "", createdAt: nowIso(),
          status: "streaming", modelId: binding.modelId, providerId: modelKey.slice(0, modelKey.indexOf("/")), parentToolCallId, agentName };
        this.emit({ type: "message_start", message: { ...this.assistant } });
      }
      this.assistant.content += event.text;
      this.observation.noteStatement(this.assistant.content.slice(-500));
      this.emit({ type: "message_update", message: { ...this.assistant }, deltaText: event.text });
      return;
    }
    if (event.kind !== "tool" || typeof event.id !== "string" || typeof event.name !== "string" ||
        (event.status !== "running" && event.status !== "success" && event.status !== "error")) {
      throw new Error("Invalid MCP subagent event.");
    }
    this.closeAssistant("complete");
    const id = `${this.options.delegationId}:mcp:${event.id}`;
    if (this.observation.begin(id, event.name, event.args)) {
      this.activeTools.add(id);
      this.emit({ type: "tool_start", toolCallId: id, toolName: event.name, args: event.args });
    }
    if (event.status !== "running") this.closeTool(id, event.result, event.status === "error");
  }

  private closeAssistant(status: UiMessage["status"]): void {
    if (!this.assistant) return;
    this.lastText = boundedReport(this.assistant.content);
    this.emit({ type: "message_end", message: { ...this.assistant, status } });
    this.assistant = undefined;
  }

  private closeTool(id: string, result: unknown, isError: boolean): void {
    if (!this.activeTools.delete(id)) return;
    const agentResult = { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) ?? "" }], details: result };
    this.emit({ type: "tool_end", toolCallId: id, result: agentResult, isError });
    this.observation.end(id, agentResult, isError);
  }

  private finish(status: "completed" | "failed" | "stopped", result?: string, error?: SubagentRunResult["error"], usage?: MessageUsage): SubagentRunResult {
    this.closeAssistant(status === "stopped" ? "aborted" : "complete");
    for (const id of this.activeTools.keys()) this.closeTool(id, "No terminal tool result was reported by MCP.", true);
    this.pendingGuides = [];
    this.observation.finish(status);
    const safeError = error && { ...error, message: this.observation.safe(error.message, 500) };
    const report = boundedReport([result || this.lastText, safeError?.message].filter(Boolean).join("\n\n"));
    return {
      agentName: this.options.agentName, modelId: this.options.modelKey, thinkingLevel: this.options.thinkingLevel,
      status: status === "stopped" ? "aborted" : status, report, turns: 0,
      ...(usage ? { usage, executionUsage: usage } : {}),
      toolCalls: this.observation.snapshot().startedSteps, ...(safeError ? { error: safeError } : {}),
    };
  }

  private emit(event: AgentEventEnvelope["event"]): void {
    const { sessionId, turnId, parentToolCallId, agentName, onEvent } = this.options;
    onEvent({ sessionId, turnId, parentToolCallId, agentName, ts: Date.now(), event });
  }
}
