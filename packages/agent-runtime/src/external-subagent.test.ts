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
    expect(events.map(({ event }) => event.type)).toEqual(["message_start", "message_update", "message_end", "tool_start", "tool_end", "usage"]);
    expect(events.at(-1)?.event).toMatchObject({ type: "usage", usage: { operationId: expect.any(String), providerId: "mcp:example.plugin", modelId: "vendor/model", totalTokens: 26778, cacheReadTokens: 21925 } });
    expect(events.every(({ parentToolCallId, agentName }) => parentToolCallId === "task-call" && agentName === "worker")).toBe(true);
    expect(events.at(-2)?.event).toMatchObject({ toolCallId: "delegate:mcp:opaque", isError: false });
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
    expect(run.canFallbackBeforeStart).toBe(false);
    expect(run.observation.snapshot()).toMatchObject({ phase: "finished", stopSource: "user", latestGuide: { status: "accepted" } });
  });

  it.each(["invalid reply", "disconnected"])("fails visibly and requests cleanup after a poll with %s", async (failure) => {
    const { run, call } = fixture(({ toolName }) => {
      if (toolName === "start") return reply({ runId: "wire-run" });
      if (toolName !== "poll") return reply({});
      if (failure === "disconnected") throw new Error("poll disconnected");
      return reply({ events: [], cursor: -1, status: "failed", canFallbackBeforeStart: true });
    });
    expect(await run.run()).toMatchObject({ status: "failed", error: { code: "MCP_SUBAGENT_UNCONFIRMED" } });
    expect(run.canFallbackBeforeStart).toBe(false);
    expect(call.mock.calls.slice(-2).map(([, p]) => p)).toMatchObject([
      { toolName: "stop", args: { runId: "wire-run" } }, { toolName: "release", args: { runId: "wire-run" } },
    ]);
  });

  it("cancels an unconfirmed start by delegation ID without replaying start", async () => {
    const { run, call } = fixture(({ toolName }) => {
      if (toolName === "start") throw new Error("start timed out");
      return reply({});
    });
    expect(await run.run()).toMatchObject({ status: "failed", error: { code: "MCP_SUBAGENT_UNCONFIRMED" } });
    expect(run.canFallbackBeforeStart).toBe(false);
    expect(call.mock.calls.map(([, params]) => params)).toEqual([
      expect.objectContaining({ toolName: "start", delegationId: "delegate" }),
      expect.objectContaining({ toolName: "stop", delegationId: "delegate", args: {} }),
    ]);
  });

  it("keeps the MCP failure code on a confirmed failed run", async () => {
    const { run, call } = fixture(({ toolName }) => toolName === "start" ? reply({ runId: "wire-run" })
      : reply({ cursor: 0, events: [], status: "failed", error: "Account disabled", errorCode: "ACCOUNT_DISABLED" }));
    expect(await run.run()).toMatchObject({ status: "failed", error: { code: "ACCOUNT_DISABLED", message: "Account disabled" } });
    expect(run.canFallbackBeforeStart).toBe(false);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("allows fallback only when a terminal failure explicitly confirms no work began", async () => {
    const poll = deferred();
    const { run, call } = fixture(({ toolName }) => toolName === "start" ? reply({ runId: "wire-run" }) : poll.promise);
    const result = run.run();
    expect(run.canFallbackBeforeStart).toBe(false);
    poll.resolve(reply({ cursor: 0, events: [], status: "failed", error: "Could not initialize ACP", canFallbackBeforeStart: true }));
    expect(await result).toMatchObject({ status: "failed" });
    expect(run.canFallbackBeforeStart).toBe(true);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: "completed" },
    { result: "partial answer" },
    { usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } },
    { canFallbackBeforeStart: "true" },
  ])("does not allow fallback with a conflicting terminal payload: %o", async (payload) => {
    const { run } = fixture(({ toolName }) => toolName === "start" ? reply({ runId: "wire-run" })
      : reply({ cursor: 0, events: [], status: "failed", canFallbackBeforeStart: true, ...payload }));
    await run.run();
    expect(run.canFallbackBeforeStart).toBe(false);
  });

  it("does not allow fallback after earlier execution events even if the final page is empty", async () => {
    const { run } = fixture(({ toolName, args }) => {
      if (toolName === "start") return reply({ runId: "wire-run" });
      if (args.cursor === 0) return reply({ cursor: 1, status: "running", events: [
        { kind: "tool", id: "tool", name: "read", status: "success" },
      ] });
      return reply({ cursor: 1, events: [], status: "failed", canFallbackBeforeStart: true });
    });
    expect(await run.run()).toMatchObject({ status: "failed", toolCalls: 1 });
    expect(run.canFallbackBeforeStart).toBe(false);
  });

  it("does not allow fallback after the user stopped the run", async () => {
    const poll = deferred();
    const { run, call } = fixture(({ toolName }) => toolName === "start" ? reply({ runId: "wire-run" })
      : toolName === "poll" ? poll.promise : reply({}));
    const result = run.run();
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    run.stop("user");
    poll.resolve(reply({ cursor: 0, events: [], status: "failed", canFallbackBeforeStart: true }));
    expect(await result).toMatchObject({ status: "failed" });
    expect(run.canFallbackBeforeStart).toBe(false);
  });
});
