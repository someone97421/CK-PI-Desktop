import { describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { ExternalSubagentRun } from "./external-subagent.js";
import type { SubagentObservation } from "./subagent-observer.js";

const reply = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(serve: (params: { toolName: string; args: Record<string, unknown> }) => unknown) {
  const call = vi.fn((_method: string, params: unknown) =>
    Promise.resolve(serve(params as Parameters<typeof serve>[0])));
  const events: AgentEventEnvelope[] = [];
  const observations: SubagentObservation[] = [];
  const run = new ExternalSubagentRun({
    host: { call: <T>(method: string, params: unknown) => call(method, params) as Promise<T> },
    binding: { serverId: "example.executor-namespace", modelId: "vendor/model" }, modelKey: "mcp:example.plugin/vendor/model",
    agentName: "worker", delegationId: "delegate", sessionId: "session", turnId: "turn", parentToolCallId: "task-call",
    cwd: "/workspace", task: "brief", systemPrompt: "role prompt", thinkingLevel: "omit",
    reportIntervalSteps: 1, intervalSource: "definition", signal: new AbortController().signal,
    onEvent: (event) => events.push(event), onObservation: (event) => observations.push(event),
  });
  return { run, call, events, observations };
}

describe("external subagent execution", () => {
  it("routes the pin through its MCP namespace and replays tool rows without host execution", async () => {
    const { run, call, events, observations } = fixture(({ toolName, args }) => {
      if (toolName === "start") return reply({ runId: "wire-run" });
      if (args.cursor === 0) return reply({ cursor: 2, status: "running", events: [
        { kind: "text", text: "working" },
        { kind: "tool", id: "opaque", name: "Bash", status: "running", args: { command: "example" } },
      ] });
      const usage = { inputTokens: 4640, outputTokens: 213, cacheReadTokens: 21925, cacheWriteTokens: 0, reasoningTokens: 51, totalTokens: 26778 };
      return reply({ cursor: 3, status: "completed", result: "done", usage, events: [
        { kind: "tool", id: "opaque", name: "Bash", status: "success", result: "output" },
      ] });
    });
    expect(await run.run()).toMatchObject({ status: "completed", report: "done", modelId: "mcp:example.plugin/vendor/model", turns: 0, toolCalls: 1,
      usage: { reasoningTokens: 51, totalTokens: 26778 }, executionUsage: { totalTokens: 26778 } });
    expect(call.mock.calls).toEqual([
      ["subagents.external.call", { sessionId: "session", delegationId: "delegate", turnId: "turn", serverId: "example.executor-namespace", toolName: "start",
        args: { cwd: "/workspace", model: "vendor/model", task: "brief", systemPrompt: "role prompt" } }],
      ...[0, 2].map(cursor => ["subagents.external.call", { sessionId: "session", delegationId: "delegate", turnId: "turn", serverId: "example.executor-namespace", toolName: "poll", args: { runId: "wire-run", cursor } }]),
    ]);
    expect(events.map(({ event }) => event.type)).toEqual(["message_start", "message_update", "message_end", "tool_start", "tool_end"]);
    expect(events.every(({ parentToolCallId, agentName }) => parentToolCallId === "task-call" && agentName === "worker")).toBe(true);
    expect(events.at(-1)?.event).toMatchObject({ toolCallId: "delegate:mcp:opaque", isError: false });
    expect(run.observation.inspect()).toMatchObject({ steps: [{ toolCallId: "delegate:mcp:opaque", status: "success" }] });
    const reports = observations.filter(event => event.kind === "report");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ report: { reason: "completed", summary: "(1 tool calls; 0 failed or cancelled)." } });
  });

  it("counts completed tools once and flushes the remainder at settlement", async () => {
    const tools = Array.from({ length: 5 }, (_, i) => ({ kind: "tool", name: "read", id: String(i), status: "success" }));
    const events = [tools[0], ...tools];
    const { run, observations } = fixture(({ toolName }) => toolName === "start"
      ? reply({ runId: "wire-run", toolReportMultiplier: 4 })
      : reply({ cursor: events.length, status: "completed", events }));
    expect(await run.run()).toMatchObject({ turns: 0, toolCalls: 5 });
    expect(run.observation.snapshot().toolReportInterval).toBe(4);
    expect(observations.flatMap(e => e.kind === "report" ? [[e.report.reason, e.report.toStep]] : [])).toEqual([
      ["interval", 4], ["completed", 5],
    ]);
  });

  it("forwards one guide and does not report stopped before a terminal poll", async () => {
    const poll = deferred();
    const stop = vi.fn();
    const guide = vi.fn();
    const { run } = fixture(({ toolName, args }) => {
      if (toolName === "start") return reply({ runId: "wire-run" });
      if (toolName === "guide") guide(args);
      if (toolName === "stop") stop(args);
      return toolName === "poll" ? poll.promise : reply({});
    });
    const result = run.run();
    const settled = vi.fn();
    void result.then(settled);
    run.guide("corrected", undefined, "guide-id", "user");
    run.guide("corrected", undefined, "guide-id", "user");
    await vi.waitFor(() => expect(run.observation.snapshot().latestGuide?.reason).toMatch(/Received by the MCP server/));
    expect(guide.mock.calls).toEqual([[{ runId: "wire-run", instruction: "corrected" }]]);
    run.stop("user");
    run.stop("user");
    expect(stop.mock.calls).toEqual([[{ runId: "wire-run" }]]);
    expect(run.observation.snapshot().phase).toBe("stopping");
    expect(settled).not.toHaveBeenCalled();
    poll.resolve(reply({ cursor: 0, events: [], status: "stopped" }));
    expect(await result).toMatchObject({ status: "aborted" });
    expect(run.observation.snapshot()).toMatchObject({ phase: "finished", stopSource: "user", latestGuide: { status: "accepted" } });
  });

  it("fails visibly and requests cleanup when the poll response cannot be trusted", async () => {
    const { run, call } = fixture(({ toolName }) => {
      if (toolName === "start") return reply({ runId: "wire-run" });
      return toolName === "poll" ? reply({ events: [], cursor: -1, status: "running" }) : reply({});
    });
    expect(await run.run()).toMatchObject({ status: "failed", error: { code: "MCP_SUBAGENT_UNCONFIRMED" } });
    expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ toolName: "stop", args: { runId: "wire-run" } });
  });

  it("cancels an unconfirmed start by delegation ID without replaying start", async () => {
    const { run, call } = fixture(({ toolName }) => {
      if (toolName === "start") throw new Error("start timed out");
      return reply({});
    });
    expect(await run.run()).toMatchObject({ status: "failed", error: { code: "MCP_SUBAGENT_UNCONFIRMED" } });
    expect(call.mock.calls.map(([, params]) => params)).toEqual([
      expect.objectContaining({ toolName: "start", delegationId: "delegate" }),
      expect.objectContaining({ toolName: "stop", delegationId: "delegate", args: {} }),
    ]);
  });

  it("keeps the MCP failure code on a confirmed failed run", async () => {
    const { run, call } = fixture(({ toolName }) => toolName === "start" ? reply({ runId: "wire-run" })
      : reply({ cursor: 0, events: [], status: "failed", error: "Account disabled", errorCode: "ACCOUNT_DISABLED" }));
    expect(await run.run()).toMatchObject({ status: "failed", error: { code: "ACCOUNT_DISABLED", message: "Account disabled" } });
    expect(call).toHaveBeenCalledTimes(2);
  });
});
