import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope, SubagentDefinition } from "@pi-desktop/shared";
import { SubagentObserver, type SubagentObservation } from "./subagent-observer.js";
import { boundedReport, MAX_SUBAGENT_REPORT_CHARS, SubagentRun } from "./subagent.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import type { RuntimeHost } from "./host-client.js";

afterEach(() => vi.restoreAllMocks());
const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", modelId: "model", baseUrl: "http://fixture.invalid/v1",
  apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const definition: SubagentDefinition = { name: "explorer", description: "Inspect files", tools: ["Read"], prompt: "Inspect and report", source: "builtin" };
const result = { content: [{ type: "text" as const, text: "ok" }], details: {} };
function reply(paths: string[] = []): AssistantMessage {
  return { role: "assistant", api: "openai-completions", provider: "fixture", model: "model", timestamp: Date.now(),
    usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: paths.length ? "toolUse" : "stop",
    content: paths.length ? paths.map((path) => ({ type: "toolCall" as const, name: "Read", id: path, arguments: { path } }))
      : [{ type: "text", text: "Completed the requested inspection." }],
  };
}
function setStream(agent: Agent, respond: (context: Context, index: number) => AssistantMessage) {
  let index = 0;
  const contexts: Context[] = [];
  agent.streamFunction = (_model, context, options) => {
    if (index >= 10) throw new Error("400 fixture exceeded ten model requests");
    contexts.push({ messages: structuredClone(context.messages) });
    const stream = createAssistantMessageEventStream();
    if (options?.signal?.aborted) {
      queueMicrotask(() => stream.push({ type: "error", reason: "aborted", error: { ...reply(), stopReason: "aborted" } }));
      return stream;
    }
    const message = respond(context, index++);
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    });
    return stream;
  };
  return contexts;
}
function child(execute: AgentTool["execute"], interval = 2) {
  const observations: SubagentObservation[] = [];
  const events: AgentEventEnvelope[] = [];
  const run = new SubagentRun({ definition, provider, sessionId: "s", turnId: "t", parentToolCallId: "task",
    delegationId: "child", reportIntervalSteps: interval, task: "Inspect", systemPrompt: "Inspect", thinkingLevel: "off",
    tools: [{ name: "Read", label: "Read", description: "Read", parameters: Type.Object({ path: Type.String() }), execute }],
    onObservation: (event) => observations.push(event), onEvent: (event) => events.push(event),
  });
  return { run, observations, events, agent: (run as unknown as { agent: Agent }).agent };
}
function parent(interval?: number) {
  const events: AgentEventEnvelope[] = [];
  const host = { call: vi.fn(async () => ({ ok: true, content: "ok" })) };
  const runtime = new DesktopAgentRuntime({ host: host as unknown as RuntimeHost, provider, sessionId: "s", turnId: "t", mode: "agent", thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: [{ ...definition, ...(interval === undefined ? {} : { reportIntervalSteps: interval }) }],
    onEvent: (event) => events.push(event),
  });
  return { runtime, events, host, internal: runtime as any };
}
// 仅替换供应商流，保留运行时对实际请求正文、成功响应与回执的检查。
function parentStream(fixture: ReturnType<typeof parent>, respond: Parameters<typeof setStream>[1]) {
  const fake = {} as Agent;
  const contexts = setStream(fake, respond);
  fixture.internal.models = { ...fixture.internal.models, stream: fake.streamFunction, streamSimple: fake.streamFunction };
  return contexts;
}


describe("subagent continuous collaboration", () => {
  it("摘要和工具分页不截断代理对，按返回偏移可拼回完整结果", () => {
    const observer = new SubagentObserver("d", 1, "dispatch", () => {});
    const prefix = "中".repeat(499);
    const result = `${"a".repeat(2999)}🦖尾`;
    observer.noteStatement(`${prefix}🦖尾`);
    observer.begin("call", "Read", `${"a".repeat(239)}🦖尾`);
    observer.end("call", result, false);
    observer.completeTurn();
    const report = observer.snapshot().latestReport!;
    expect(report.statement).toBe(`${prefix}\n[truncated; inspect transcript by toolCallId]`);
    expect(report.steps[0].args).not.toMatch(/[\ud800-\udfff]/u);
    const read = (offset: number) => (observer.inspect(1, 1, offset).steps as { result: string; nextOffset: number | null }[])[0];
    const first = read(0);
    expect(first.nextOffset).toBe(2999);
    const last = read(first.nextOffset!);
    expect(last.nextOffset).toBeNull();
    expect(first.result + last.result).toBe(result);
    expect(read(3000).result).toBe("🦖尾");
  });

  it("长报告首尾均在完整字符处截断", () => {
    const marker = "\n\n[subagent report truncated]\n\n";
    const available = MAX_SUBAGENT_REPORT_CHARS - marker.length;
    const head = "甲".repeat(Math.ceil(available / 2) - 1);
    const tail = "乙".repeat(Math.floor(available / 2));
    expect(boundedReport(`${head}🦖${"中".repeat(100)}🦖${tail}`)).toBe(`${head}${marker}${tail}`);
  });

  it("recalls the same context for review fixes and separates new usage from lifetime usage", async () => {
    const calls: string[] = [];
    const fixture = child(async (_id, args: any) => { calls.push(args.path); return result; }, 3);
    const contexts = setStream(fixture.agent, (_context, index) => index === 0 ? reply(["initial"])
      : index === 2 ? reply(["revision"]) : reply());
    const first = await fixture.run.run();
    expect(first.status).toBe("completed");
    expect(fixture.run.canResume).toBe(true);
    expect(first.usage?.totalTokens).toBe(6);
    await Promise.resolve();
    expect(contexts).toHaveLength(2); // 完成后的等待不请求模型。
    const second = await fixture.run.resume("Review: fix the edge case", "turn-2", "resume-call");
    expect(second.status).toBe("completed");
    expect(JSON.stringify(contexts[2].messages)).toContain("initial");
    expect(JSON.stringify(contexts[2].messages)).toContain("Review: fix the edge case");
    expect(calls).toEqual(["initial", "revision"]);
    expect(second).toMatchObject({ turns: 4, toolCalls: 2, usage: { totalTokens: 12 }, executionUsage: { totalTokens: 6 } });
    expect(fixture.run.observation.snapshot()).toMatchObject({ execution: 2, segmentId: 2, completedSteps: 2, segmentCompletedSteps: 2 });
    expect(fixture.events.filter((event) => event.parentToolCallId === "resume-call").every((event) => event.turnId === "turn-2")).toBe(true);
    expect(fixture.observations.filter((event) => event.kind === "report").map((event) => event.report.execution)).toEqual([1, 2]);
    fixture.run.stop("user");
    expect(fixture.run.canResume).toBe(false);
    expect(() => fixture.run.resume("must not revive", "turn-2", "r3")).toThrow();
  });

  it("reports across several model-turn intervals without pausing or splitting a parallel tool batch", async () => {
    const calls: string[] = [];
    const { run, agent, observations } = child(async (_id, args: any) => { calls.push(args.path); return result; }, 2);
    const contexts = setStream(agent, (_ctx, index) => {
      if (index === 0) return reply(["a", "b", "c"]);
      if (index === 1) return reply(["d"]);
      if (index === 2) return reply(["e"]);
      return reply();
    });
    const finished = await run.run();
    expect(finished.status).toBe("completed");
    expect(calls).toEqual(["a", "b", "c", "d", "e"]);
    expect(contexts).toHaveLength(4);
    const reports = observations.filter((event) => event.kind === "report").map((event) => event.report);
    expect(reports.map((report) => [report.fromStep, report.toStep, report.reason])).toEqual([[1, 4, "interval"], [5, 5, "interval"]]);
    expect(run.observation.snapshot()).toMatchObject({ startedSteps: 5, completedSteps: 5, segmentCompletedSteps: 4 });
    expect(JSON.stringify(contexts)).not.toContain("Runtime subagent supervision");
  });

  it("finishes A, skips old B/C, inserts guidance in the same context and resets only the segment", async () => {
    const calls: string[] = [];
    const fixture = child(async (_id, args: any) => {
      calls.push(args.path);
      if (args.path === "a") expect(fixture.run.guide("Inspect d instead of b/c", 1, "guide-1").status).toBe("accepted");
      return result;
    }, 3);
    const contexts = setStream(fixture.agent, (context, index) => {
      if (!index) return reply(["a", "b", "c"]);
      if (index === 1) {
        expect(JSON.stringify(context.messages)).toContain("Inspect d instead of b/c");
        expect(context.messages.filter((message) => message.role === "toolResult")).toHaveLength(3);
        return reply(["d"]);
      }
      return reply();
    });
    const finished = await fixture.run.run();
    expect(finished.status).toBe("completed");
    expect(finished.toolCalls).toBe(2);
    expect(calls).toEqual(["a", "d"]);
    expect(contexts).toHaveLength(3);
    expect(fixture.run.observation.snapshot()).toMatchObject({ segmentId: 2, startedSteps: 2, completedSteps: 2,
      segmentCompletedSteps: 2, reportIntervalSteps: 1, latestGuide: { status: "applied" } });
    expect(fixture.observations.filter((event) => event.kind === "report").map((event) => event.report.reason)).toEqual(["guide", "interval", "interval"]);
    expect(fixture.events.filter((event) => event.event.type === "tool_end" && ["b", "c"].includes(event.event.toolCallId)))
      .toHaveLength(2);
  });

  it("latches guidance while the model is generating before any old tool starts", async () => {
    const calls: string[] = [];
    const fixture = child(async (_id, args: any) => { calls.push(args.path); return result; });
    setStream(fixture.agent, (_ctx, index) => {
      if (index === 0) { fixture.run.guide("Only inspect new", undefined, "early"); return reply(["old"]); }
      return index === 1 ? reply(["new"]) : reply();
    });
    expect((await fixture.run.run()).status).toBe("completed");
    expect(calls).toEqual(["new"]);
    expect(fixture.run.observation.snapshot().completedSteps).toBe(1);
  });

  it("stops independently, preserves completed effects and cancels accepted guidance", async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const fixture = child(async (_id, args: any) => { calls.push(args.path); started(); await blocked; return result; });
    setStream(fixture.agent, () => reply(["a", "b"]));
    const running = fixture.run.run();
    await entered;
    fixture.run.guide("new instruction", undefined, "pending");
    fixture.run.stop("user");
    expect(fixture.run.observation.snapshot()).toMatchObject({ phase: "stopping", stopSource: "user", latestGuide: { status: "cancelled" } });
    expect(fixture.run.guide("must not restart").status).toBe("rejected");
    release();
    expect((await running).status).toBe("aborted");
    expect(calls).toEqual(["a"]);
    const records = fixture.run.observation.inspect() as any;
    expect(records.steps[0].status).toBe("success"); // 已完成的副作用不能谎报成已撤销。
  });

  it("counts failed attempts once and redacts secrets from summaries and inspection", () => {
    const observations: SubagentObservation[] = [];
    const observer = new SubagentObserver("child", 1, "dispatch", (event) => observations.push(event), ["private-provider-secret"]);
    observer.begin("one", "Bash", { command: "api_key=secret-value password=\"two secret words\"", password: "hidden" });
    observer.begin("one", "Bash", {});
    observer.end("one", "Authorization: Bearer abc.def private-provider-secret", true);
    observer.end("one", "duplicate", false);
    observer.completeTurn();
    expect(observer.snapshot()).toMatchObject({ startedSteps: 1, completedSteps: 1, segmentCompletedSteps: 1 });
    const text = JSON.stringify([observations, observer.inspect()]);
    for (const secret of ["secret-value", "hidden", "abc.def", "private-provider-secret", "two secret words"]) expect(text).not.toContain(secret);
    expect((observer.inspect() as any).steps[0].status).toBe("error");
  });

  it("applies ordered guides once, rejects user-fixed interval changes and invalid values", () => {
    const observer = new SubagentObserver("child", 4, "definition", () => {});
    expect(observer.guide("change", 2).status).toBe("rejected");
    expect(observer.guide("bad", 0).status).toBe("rejected");
    observer.guide("first", undefined, "g1");
    observer.guide("second", 4, "g2");
    observer.guide("duplicate", undefined, "g1");
    const text = observer.applyGuides()!;
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
    expect(text).not.toContain("duplicate");
    observer.guidesApplied();
    expect(observer.applyGuides()).toBeUndefined();
    expect(observer.snapshot()).toMatchObject({ segmentId: 2, reportIntervalSteps: 4 });
  });

  it("bounds records and exposes truncation and continuation references", () => {
    const observer = new SubagentObserver("child", 1, "dispatch", () => {});
    for (let i = 0; i < 300; i++) { observer.begin(String(i), "Read", {}); observer.end(String(i), "x".repeat(20_000), false); }
    observer.completeTurn();
    const snapshot = observer.snapshot();
    expect(snapshot.latestReport).toMatchObject({ fromStep: 1, toStep: 300, truncated: true });
    const inspected = observer.inspect(1, 2) as any;
    expect(inspected.historyTruncated).toBe(true);
    expect(inspected.steps).toHaveLength(2);
    expect(inspected.steps[0].nextOffset).toBe(3000);
    observer.guide("Keep pending until the current tool finishes", undefined, "pending");
    for (let i = 0; i < 100; i++) observer.guide("invalid interval", 0, `rejected-${i}`);
    expect(observer.guides.length).toBeLessThanOrEqual(64);
    expect(observer.guides.find((guide) => guide.commandId === "pending")?.status).toBe("accepted");
    expect(observer.guide("must not reapply an evicted command", undefined, "rejected-0").status).toBe("rejected");
  });
});

describe("parent supervision connectivity", () => {
  function interceptChildren(paths: string[] | string[][]) {
    const turns = Array.isArray(paths[0]) ? paths as string[][] : (paths.length ? [paths as string[]] : []);
    const original = SubagentRun.prototype.run;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      setStream((this as any).agent, (_ctx, index) => index < turns.length ? reply(turns[index]) : reply());
      return original.call(this);
    });
  }

  it("accepts a maximum-length user recall instruction together with the runtime context note", async () => {
    interceptChildren([]);
    const fixture = parent(1);
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "inspect" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await record.completion;
    const contexts = setStream((record.run as any).agent, () => reply());
    const instruction = "请复核边界".repeat(2_000); // 12,000 UTF-16 code units, the tool's user-input limit.
    const accepted = await fixture.internal.buildSubagentResumeTool().execute("resume-long", {
      delegationId: record.delegationId,
      expectedExecution: 1,
      instruction,
    });
    expect(accepted.isError).toBeUndefined();
    await record.completion;
    expect(record).toMatchObject({ execution: 2, status: "completed" });
    expect(record.run.canResume).toBe(true);
    expect(JSON.stringify(contexts)).toContain("[Resumed Context Note");
    expect(JSON.stringify(contexts)).toContain(instruction);
    await fixture.runtime.dispose();
  });

  it("recalls across parent turns, rejects stale commands and settles only the new execution", async () => {
    interceptChildren([]);
    const fixture = parent(3);
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "implement" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await record.completion;
    expect(fixture.runtime.subagentRecallStatus(record.delegationId)).toMatchObject({ canResume: true, execution: 1 });
    expect(fixture.internal.runningDelegations()).toHaveLength(0);
    const originalRun = record.run;
    const scheduler = fixture.internal.subagentScheduler;
    expect(scheduler.claimDeliveries("s")).toMatchObject([{ delegationId: record.delegationId, report: record.result.report }]);
    const firstResult = record.result;
    const oldCompletion = record.completion;
    fixture.internal.turnEpoch += 1;
    fixture.internal.turnId = "review-turn";
    fixture.internal.turnSubagentUsage = undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fixture.host.call.mockImplementation(async () => { await held; return { ok: true, content: "fixed" }; });
    const contexts = setStream((record.run as any).agent, (_context, index) => !index ? reply(["fix"]) : reply());
    const resume = fixture.internal.buildSubagentResumeTool();
    const params = { delegationId: record.delegationId, expectedExecution: 1, instruction: "Fix review findings" };
    const accepted = await resume.execute("resume-2", params);
    expect(accepted.details).toMatchObject({ delegationId: record.delegationId, execution: 2, status: "running", turnId: "review-turn" });
    expect(record.run).toBe(originalRun);
    expect(record.completion).not.toBe(oldCompletion);
    expect((await resume.execute("resume-2", params)).details.duplicate).toBe(true);
    expect((await resume.execute("another", params)).isError).toBe(true);
    expect(() => fixture.runtime.stopSubagent(record.delegationId, "user", 1)).toThrow("execution changed");
    fixture.internal.settleDelegation(record, firstResult, 1);
    expect(record.status).toBe("running");
    expect(record.result).toBeUndefined();
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    release();
    await record.completion;
    // 第一轮迟到的确认不能标记第二轮已投递。
    scheduler.ackDeliveries("s", [record.delegationId]);
    expect(record.reportDelivered).toBe(false);
    const deliveryId = `${record.delegationId}:2`;
    expect(scheduler.claimDeliveries("s")).toMatchObject([{
      delegationId: record.delegationId, deliveryId, report: record.result.report,
    }]);
    scheduler.ackDeliveries("s", [deliveryId]);
    expect(scheduler.outstandingDeliveryCount("s")).toBe(0);
    expect(contexts[0].messages.filter((message) => message.role === "user")).toHaveLength(2);
    expect(record.result).toMatchObject({ usage: { totalTokens: 9 }, executionUsage: { totalTokens: 6 } });
    expect(fixture.internal.turnSubagentUsage.totalTokens).toBe(6);
    const result2 = await fixture.internal.buildSubagentListTool().execute("latest", {});
    expect(result2.details.delegations[0]).toMatchObject({ execution: 2, status: "completed", canResume: true });
    expect(record.executionHistory).toHaveLength(2);
    expect(record.parentToolCallIds).toEqual(["task", "resume-2"]);
    expect(fixture.events.some((event) => event.turnId === "review-turn" && event.event.type === "message_end" && event.event.message.toolName === "TaskExecution")).toBe(true);
    await fixture.runtime.dispose();
    expect(fixture.runtime.subagentRecallStatus(record.delegationId).canResume).toBe(false);
  });

  it("connects actual parent tool dispatch, review, recall and the second result in one conversation", async () => {
    interceptChildren([]);
    const fixture = parent(2);
    expect(fixture.internal.agent.state.tools.some((tool: AgentTool) => tool.name === "TaskResume")).toBe(true);
    expect(fixture.internal.agent.state.tools.map((tool: AgentTool) => tool.name)).toEqual(
      expect.arrayContaining(["TaskGuide", "TaskSend", "TaskInspect"]),
    );
    const call = (name: string, id: string, args: Record<string, JsonValue>): AssistantMessage => ({ ...reply(), stopReason: "toolUse",
      content: [{ type: "toolCall", name, id, arguments: args }] });
    setStream(fixture.internal.agent, (_context, index) => index === 0
      ? call("Task", "launch", { agent: "explorer", task: "Implement the first pass", description: "First pass" })
      : reply());
    await fixture.runtime.prompt("Implement the first pass", undefined, "parent-launch");
    expect(fixture.internal.delegations.size).toBe(1);
    const record = [...fixture.internal.delegations.values()][0] as any;
    await record.completion;
    const scheduler = fixture.internal.subagentScheduler;
    const consumeReport = (deliveryId: string) => {
      expect(record.reportDelivered).toBe(false);
      expect(scheduler.claimDeliveries("s", [deliveryId])).toMatchObject([{
        delegationId: record.delegationId, report: record.result.report,
      }]);
      scheduler.ackDeliveries("s", [deliveryId]);
      expect(scheduler.claimDeliveries("s")).toEqual([]);
    };
    consumeReport(record.delegationId);
    setStream(fixture.internal.agent, (_context, index) => index === 0
      ? call("TaskResume", "review-fix", { delegationId: record.delegationId, expectedExecution: 1, instruction: "Review found an edge case; fix it" })
      : reply());
    await fixture.runtime.prompt(`Review and fix: ${record.result.report}`, undefined, "parent-review");
    await record.completion;
    consumeReport(`${record.delegationId}:2`);
    expect(record).toMatchObject({ execution: 2, status: "completed", reportDelivered: true });
    expect(record.executionHistory).toHaveLength(2);
    expect(record.run.agent.state.messages.filter((message: any) => message.role === "user").map((message: any) => message.content[0].text))
      .toEqual(["Implement the first pass", "Review found an edge case; fix it"]);
    const snapshots = fixture.events.filter((event) => event.event.type === "message_end" && event.event.message.toolName === "TaskResume");
    expect(snapshots.some((event: any) => event.event.message.toolResult.details.status === "completed")).toBe(true);
    expect(fixture.runtime.getStatus().isRunning).toBe(false);
    await fixture.runtime.dispose();
  });

  it("refuses full capacity, stopped, failed without context, foreign and released contexts without starting work", async () => {
    interceptChildren([]);
    const fixture = parent(1);
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "inspect" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await record.completion;
    const resume = fixture.internal.buildSubagentResumeTool();
    const params = { delegationId: record.delegationId, expectedExecution: 1, instruction: "Fix" };
    for (let i = 0; i < 20; i++) fixture.internal.delegations.set(`busy-${i}`, { status: "running" });
    expect((await resume.execute("full", params)).details.error).toContain("concurrency");
    for (let i = 0; i < 20; i++) fixture.internal.delegations.delete(`busy-${i}`);
    record.status = "failed";
    record.contextReleased = true;
    expect((await resume.execute("failed", params)).isError).toBe(true);
    record.contextReleased = false;
    record.status = "completed";
    fixture.runtime.stopSubagent(record.delegationId, "user", 1);
    expect((await resume.execute("stopped", params)).isError).toBe(true);
    expect(record.run.observation.snapshot().stopSource).toBe("user");
    expect((await resume.execute("foreign", { ...params, delegationId: "other-session" })).details.error).toContain("unavailable");
    fixture.internal.delegations.delete(record.delegationId);
    expect((await resume.execute("released", params)).details.error).toContain("recovery");
    expect(fixture.runtime.subagentRecallStatus(record.delegationId)).toMatchObject({ status: "unavailable", canResume: false });
    await fixture.runtime.dispose();
  });

  it("stops a recalled execution and cannot revive it with an accepted duplicate command", async () => {
    interceptChildren([]);
    const fixture = parent(2);
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "inspect" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await record.completion;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    fixture.host.call.mockImplementation(async () => { entered(); await held; return { ok: true, content: "finished in-flight" }; });
    setStream((record.run as any).agent, (_context, index) => !index ? reply(["active", "old-next"]) : reply());
    const tool = fixture.internal.buildSubagentResumeTool();
    const params = { delegationId: record.delegationId, expectedExecution: 1, instruction: "Revise" };
    await tool.execute("recall", params);
    await started;
    fixture.runtime.stopSubagent(record.delegationId, "user", 2);
    release();
    await record.completion;
    expect(record.status).toBe("stopped");
    expect((await tool.execute("recall", params)).details.duplicate).toBe(true);
    expect((await tool.execute("new-recall", { ...params, expectedExecution: 2 })).isError).toBe(true);
    expect(record.execution).toBe(2);
    expect(record.run.canResume).toBe(false);
    await fixture.runtime.dispose();
  });

  it("requires a dispatch interval when unset, while a user-fixed interval wins", async () => {
    interceptChildren([]);
    const fixture = parent();
    const task = fixture.internal.buildSubagentTool();
    const missing = await task.execute("bad", { agent: "explorer", task: "inspect" });
    expect(missing.details.error).toContain("reportIntervalSteps");
    expect(fixture.internal.delegations.size).toBe(0);
    for (const interval of [0, -1, 1.5, "4"]) {
      expect((await task.execute("bad", { agent: "explorer", task: "inspect", reportIntervalSteps: interval })).details.error).toBeTruthy();
    }
    const fixed = parent(3);
    const start = await fixed.internal.buildSubagentTool().execute("ok", { agent: "explorer", task: "inspect", reportIntervalSteps: 8 });
    expect(start.details.collaboration).toMatchObject({ reportIntervalSteps: 3, intervalSource: "definition" });
    await Promise.all([...fixed.internal.delegations.values()].map((record: any) => record.completion));
    await fixture.runtime.dispose(); await fixed.runtime.dispose();
  });

  it("增量报告仅送达一次，不抢占跨轮最终报告队列", async () => {
    interceptChildren([["a"], ["b"]]);
    const fixture = parent(1);
    let release!: () => void;
    const block = new Promise<void>((resolve) => { release = resolve; });
    fixture.host.call.mockImplementation(async (_method?: unknown, params?: any) => {
      if (params?.args?.path === "b") await block;
      return { ok: true, content: "ok" };
    });
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "inspect" });
    await vi.waitFor(() => expect(fixture.internal.hasSupervision()).toBe(true));
    expect(fixture.internal.takeSupervision()).toContain("Runtime subagent supervision");
    expect(fixture.internal.subagentScheduler.claimDeliveries("s")).toEqual([]);
    expect(fixture.internal.takeSupervision()).toBe("");
    release();
    await fixture.internal.delegations.get(start.details.delegationId).completion;
    expect(fixture.internal.subagentScheduler.claimDeliveries("s")).toMatchObject([{ delegationId: start.details.delegationId }]);
    expect(fixture.events.some((event) => event.event.type === "message_end" && event.event.message.toolName === "TaskReport")).toBe(true);
    await fixture.runtime.dispose();
  });

  it("feeds reports into an active parent at a model boundary without a second concurrent prompt", async () => {
    const fixture = parent(1);
    const record = { delegationId: "child", agentName: "explorer", parentToolCallId: "task", startedEpoch: fixture.internal.turnEpoch };
    const contexts = setStream(fixture.internal.agent, (_ctx, index) => {
      if (!index) fixture.internal.onSubagentObservation(record, { kind: "stop", source: "user" });
      return reply();
    });
    await fixture.internal.agent.prompt("Independent work");
    expect(contexts).toHaveLength(2);
    expect(JSON.stringify(contexts[1].messages)).toContain("Do not recreate it");
    expect(fixture.internal.agent.state.messages.filter((message: any) => message.role === "user")).toHaveLength(1);
    expect(fixture.internal.agent.state.messages.some((message: any) => message.role === "custom" && message.customType === "subagent-supervision")).toBe(true);
    expect(fixture.internal.takeSupervision()).toBe("");
    await fixture.runtime.dispose();
  });

  it("主轮工具执行期间完成的报告随工具结果插投，确认后可显式重读", async () => {
    interceptChildren(["child-held"]);
    const fixture = parent(32);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fixture.host.call.mockImplementation(async (_method?: unknown, params?: any) => {
      if (params?.args?.path === "child-held") await held;
      return { ok: true, content: "ok" };
    });
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "Inspect independently" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    fixture.internal.agent.setTools([{
      name: "Read", label: "Read", description: "Independent parent work", parameters: Type.Object({ path: Type.String() }),
      execute: async () => {
        release();
        await record.completion;
        expect(record.reportDelivered).toBe(false);
        return result;
      },
    }]);
    const contexts = parentStream(fixture, (_context, index) => !index ? reply(["parent-work"]) : reply());
    await fixture.internal.trackTurnOperation("t", () => fixture.internal.agent.prompt("Continue independent work"));
    expect(contexts).toHaveLength(2);
    const tail = contexts[1].messages;
    expect(tail.slice(0, contexts[0].messages.length)).toEqual(contexts[0].messages);
    expect(tail.findIndex(m => m.role === "toolResult" && m.toolCallId === "parent-work")).toBeGreaterThan(0);
    expect(JSON.stringify(tail.at(-1))).toContain(record.result.report);
    expect(record.reportDelivered).toBe(true);
    expect(fixture.internal.agent.state.messages.filter((message: any) => message.role === "user")).toHaveLength(1);
    const scheduler = fixture.internal.subagentScheduler;
    expect(scheduler.outstandingDeliveryCount("s")).toBe(0);
    const reread = await fixture.internal.buildSubagentInspectTool().execute("reread", { delegationId: record.delegationId });
    expect(reread.content[0].text).toContain("child-held");
    expect(reread.details.executions).toMatchObject([{ execution: 1, report: record.result.report }]);
    expect(fixture.internal.hasBoundaryReports()).toBe(false);
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    await fixture.runtime.dispose();
  });

  it("调度器已投递的最终报告不再从活动轮边界重复送达", async () => {
    interceptChildren([]);
    const fixture = parent(32);
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "Inspect" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await record.completion;
    const scheduler = fixture.internal.subagentScheduler;
    expect(scheduler.claimDeliveries("s")).toMatchObject([{ delegationId: record.delegationId, report: record.result.report }]);
    scheduler.ackDeliveries("s", [record.delegationId]);
    const contexts = setStream(fixture.internal.agent, () => reply());
    await fixture.internal.agent.prompt("Finish using the report already read");
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    expect(contexts).toHaveLength(1);
    await fixture.runtime.dispose();
  });

  it("快照保存不阻塞报告投递，保存结束后不会重复投递", async () => {
    interceptChildren([]);
    const fixture = parent(32);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const saving = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(fixture.internal.persistenceClient, "isMemoryOnly").mockReturnValue(false);
    vi.spyOn(fixture.internal.persistenceClient, "commitSnapshot").mockImplementation(async () => {
      entered();
      await held;
      return { revision: 1, durableReady: false };
    });
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "Inspect" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await saving;
    const contexts = setStream(fixture.internal.agent, () => reply());
    const scheduler = fixture.internal.subagentScheduler;
    try {
      await record.completion;
      expect(record).toMatchObject({ status: "completed", settling: false, reportDelivered: false });
      expect(scheduler.claimDeliveries("s")).toMatchObject([{ delegationId: record.delegationId, report: record.result.report }]);
      scheduler.ackDeliveries("s", [record.delegationId]);
      expect(contexts).toHaveLength(0);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(record.snapshotPending).toBe(false));
    expect(fixture.runtime.subagentRecallStatus(record.delegationId)).toMatchObject({ canResume: true, execution: 1 });
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    expect(contexts).toHaveLength(0);
    await fixture.runtime.dispose();
  });

  it.each(["settling", "previous-turn", "cancelled", "fatal-error"])("keeps a %s final report out of active boundary delivery", async (state) => {
    interceptChildren([]);
    const fixture = parent(32);
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "Inspect" });
    const record = fixture.internal.delegations.get(start.details.delegationId);
    await record.completion;
    if (state === "settling") record.settling = true;
    if (state === "previous-turn") record.startedEpoch -= 1;
    if (state === "cancelled") fixture.internal.runCancelled = true;
    if (state === "fatal-error") fixture.internal.turnHadError = true;
    expect(fixture.internal.hasBoundaryReports()).toBe(false);
    expect(record.reportDelivered).toBe(false);
    record.settling = false;
    await fixture.runtime.dispose();
  });

  it("增量报告不唤醒空闲主轮，拒绝跨会话和过期控制", async () => {
    interceptChildren([["a"], ["b"]]);
    const fixture = parent(1);
    let release!: () => void;
    const block = new Promise<void>((resolve) => { release = resolve; });
    fixture.host.call.mockImplementation(async (_method?: unknown, params?: any) => {
      if (params?.args?.path === "b") await block;
      return { ok: true, content: "ok" };
    });
    const start = await fixture.internal.buildSubagentTool().execute("task", { agent: "explorer", task: "inspect" });
    const contexts = setStream(fixture.internal.agent, () => reply());
    await vi.waitFor(() => expect(fixture.internal.hasSupervision()).toBe(true));
    expect(contexts).toHaveLength(0);
    expect(fixture.internal.takeSupervision()).toContain("Runtime subagent supervision");
    release();
    await fixture.internal.delegations.get(start.details.delegationId).completion;
    expect(() => fixture.runtime.stopSubagent("foreign")).toThrow("not found");
    expect((await fixture.internal.buildSubagentGuideTool().execute("guide", { delegationId: start.details.delegationId, instruction: "stale" })).details.error).toBeTruthy();
    expect((await fixture.internal.buildSubagentSendTool().execute("send", { delegationId: start.details.delegationId, instruction: "stale" })).isError).toBe(true);
    await fixture.runtime.dispose();
  });

  it("stops one child promptly without aborting its sibling and suppresses late reports after session stop", async () => {
    interceptChildren(["held"]);
    const fixture = parent(1);
    let release!: () => void;
    const block = new Promise<void>((resolve) => { release = resolve; });
    fixture.host.call.mockImplementation(async () => { await block; return { ok: true, content: "ok" }; });
    const task = fixture.internal.buildSubagentTool();
    const first = await task.execute("one", { agent: "explorer", task: "one" });
    const second = await task.execute("two", { agent: "explorer", task: "two" });
    const receipt = fixture.runtime.stopSubagent(first.details.delegationId);
    expect(receipt).toMatchObject({ collaboration: { phase: "stopping", stopSource: "user" } });
    expect(fixture.internal.delegations.get(second.details.delegationId).run.observation.snapshot().phase).toBe("running");
    await fixture.runtime.abort();
    expect(fixture.internal.delegations.get(second.details.delegationId).status).toBe("running");
    const stopping = fixture.runtime.stopSubagents([], { suppressDelivery: true });
    release();
    await stopping;
    await Promise.all([...fixture.internal.delegations.values()].map((record: any) => record.completion));
    expect(fixture.internal.subagentScheduler.claimDeliveries("s", [second.details.delegationId])).toEqual([]);
    expect(fixture.internal.takeSupervision()).toBe("");
    await fixture.runtime.dispose();
  });

  it("coalesces backlogged reports with explicit ranges and ignores stale epochs", async () => {
    const fixture = parent(1);
    const record = { delegationId: "child", agentName: "explorer", parentToolCallId: "task", startedEpoch: fixture.internal.turnEpoch };
    const observer = new SubagentObserver("child", 1, "dispatch", (event) => fixture.internal.onSubagentObservation(record, event));
    for (let i = 1; i <= 14; i++) { observer.begin(String(i), "Read", { path: `file-${i}` }); observer.end(String(i), "ok", false); observer.completeTurn(); }
    expect(fixture.internal.supervisionInbox.size).toBe(9);
    expect(fixture.internal.takeSupervision()).toContain("reports 1-6");
    fixture.internal.turnEpoch += 1;
    fixture.internal.onSubagentObservation(record, { kind: "stop", source: "user" });
    expect(fixture.internal.hasSupervision()).toBe(false);
    await fixture.runtime.dispose();
  });

  it("reads persisted detail pages only for the selected child and redacts full-record output", async () => {
    const fixture = parent(1);
    const c = child(async () => result);
    fixture.internal.delegations.set("child", { delegationId: "child", parentToolCallId: "task", status: "completed", run: c.run });
    fixture.host.call.mockImplementation(async () => ({ session: { messages: [
      { id: "ours", parentToolCallId: "task", toolCallId: "ours", toolName: "Read", content: "password=secret-value" },
      { id: "other", parentToolCallId: "foreign", content: "private sibling output" },
    ], messageStart: 10, hasMoreBefore: true } }) as any);
    const inspected = await fixture.internal.buildSubagentInspectTool().execute("inspect", { delegationId: "child", history: true });
    expect(inspected.details.history).toHaveLength(1);
    expect(inspected.details.nextMessageBefore).toBe(10);
    expect(inspected.content[0].text).not.toContain("secret-value");
    expect(inspected.content[0].text).not.toContain("private sibling output");
    expect(fixture.host.call.mock.calls[0]).toEqual(["session.get", expect.objectContaining({ id: "s", messageLimit: 20 })]);
    await fixture.runtime.dispose();
  });
});

describe("程序生成的子代理协调快照", () => {
  function register(fixture: ReturnType<typeof parent>, id = "child", status = "running") {
    const record = { delegationId: id, agentName: "explorer", status, startedEpoch: fixture.internal.turnEpoch,
      startedAt: Date.now(), reportDelivered: false, execution: 1, abort: () => {}, completion: Promise.resolve() };
    fixture.internal.delegations.set(id, record);
    return record;
  }

  it("末次生成期间完成的多个执行在同一回合合并，后续请求保持完整前缀", async () => {
    const fixture = parent();
    const scheduler = fixture.internal.subagentScheduler;
    const contexts = parentStream(fixture, (_context, index) => {
      if (index === 0) {
        for (const id of ["a", "b"]) {
          const record = register(fixture, id, "completed");
          Object.assign(record, { startedEpoch: -1, result: { status: "completed", report: `子代理结论-${id}` } });
          scheduler.recordSettled("s", record);
        }
      }
      return reply();
    });
    await fixture.runtime.prompt("首轮");
    expect(contexts).toHaveLength(2);
    expect(scheduler.outstandingDeliveryCount("s")).toBe(0);
    await fixture.runtime.prompt("接着做");
    expect(contexts).toHaveLength(3);
    expect(contexts[2].messages.slice(0, contexts[1].messages.length)).toEqual(contexts[1].messages);
    for (const id of ["a", "b"]) {
      expect(JSON.stringify(contexts[2].messages).split(`子代理结论-${id}`)).toHaveLength(2);
    }
    await fixture.runtime.dispose();
  });

  it("空回复恢复先清理助手尾消息，报告只随恢复请求投递一次", async () => {
    const fixture = parent();
    const { internal, runtime } = fixture;
    const contexts = parentStream(fixture, (_context, index) => {
      if (index) return reply();
      const record = register(fixture, "child", "completed");
      Object.assign(record, { result: { status: "completed", report: "空回复期间的结论" } });
      internal.subagentScheduler.recordSettled("s", record);
      return { ...reply(), content: [] };
    });
    await runtime.prompt("检查");
    expect(contexts).toHaveLength(2);
    expect(contexts[1].messages.some(message => message.role === "assistant")).toBe(false);
    expect(JSON.stringify(contexts[1].messages).split("空回复期间的结论")).toHaveLength(2);
    expect(internal.subagentScheduler.outstandingDeliveryCount("s")).toBe(0);
    await runtime.dispose();
  });

  it("自治进度重跑优先于阶段报告续接，收件箱保留至恢复请求", async () => {
    const fixture = parent();
    const { internal } = fixture;
    const record = register(fixture);
    internal.onSubagentObservation(record, { kind: "stop", source: "user" });
    internal.pendingProgressTurnRerun = true;
    expect(await internal.agent.finishTurn({ message: reply(), toolResults: [] })).toEqual({ action: "end" });
    expect(internal.hasSupervision()).toBe(true);
    internal.pendingProgressTurnRerun = false;
    const prepared = await internal.prepareSubagentCoordination({ messages: internal.agent.state.messages });
    expect(JSON.stringify(prepared.context.messages)).toContain("Do not recreate it");
    expect(internal.hasSupervision()).toBe(false);
    internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("同一次请求确认旧报告的完整检查与新报告的插投后刷新快照", async () => {
    const fixture = parent();
    const { internal } = fixture;
    const scheduler = internal.subagentScheduler;
    const complete = (id: string) => {
      const record = register(fixture, id, "completed");
      Object.assign(record, { result: { status: "completed", report: `结论-${id}` } });
      scheduler.recordSettled("s", record);
    };
    complete("old");
    internal.agent.setTools([{
      name: "TaskInspect", label: "TaskInspect", description: "检查", parameters: Type.Object({}),
      execute: async () => {
        complete("new");
        const details = { delegationId: "old", executions: [{ executionId: "old", report: "结论-old" }] };
        return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
      },
    }]);
    const contexts = parentStream(fixture, (_context, index) => index ? reply() : { ...reply(), stopReason: "toolUse",
      content: [{ type: "toolCall", name: "TaskInspect", id: "check", arguments: {} }] });
    await internal.trackTurnOperation("t", () => internal.agent.prompt("检查"));
    expect(contexts).toHaveLength(2);
    expect(scheduler.outstandingDeliveryCount("s")).toBe(0);
    const next = await internal.prepareSubagentCoordination(internal.rebuiltAgentContext());
    expect(next.context.messages.at(-1).content).toContain("Reports: 0 pending, 2 delivered");
    await fixture.runtime.dispose();
  });

  it("压缩期间新完成的报告一起进入下一次请求，失败重试不重复追加", async () => {
    const fixture = parent();
    const { internal } = fixture;
    const scheduler = internal.subagentScheduler;
    const release = scheduler.beginParentTurn("s", "t");
    const finish = (id: string) => {
      const record = register(fixture, id, "completed");
      Object.assign(record, { result: { status: "completed", report: `压缩边界-${id}` } });
      scheduler.recordSettled("s", record);
    };
    finish("a");
    internal.compactionEnabled = true;
    internal.contextBudget = vi.fn(() => ({ tokens: 10, hardLimit: 100 })).mockReturnValueOnce({ tokens: 100, hardLimit: 100 });
    internal.runCompaction = vi.fn(async () => { finish("b"); return true; });
    const first = await internal.prepareSubagentCoordination({ messages: internal.agent.state.messages });
    await internal.agent.finishTurn({ message: { stopReason: "error" }, toolResults: [] });
    expect(JSON.stringify(internal.agent.state.messages)).not.toContain("压缩边界-");
    const retry = await internal.prepareSubagentCoordination(internal.rebuiltAgentContext());
    for (const request of [first, retry]) {
      for (const id of ["a", "b"]) expect(JSON.stringify(request.context.messages).split(`压缩边界-${id}`)).toHaveLength(2);
    }
    expect(internal.runCompaction).toHaveBeenCalledTimes(1);
    release();
    expect(scheduler.claimDeliveries("s")).toHaveLength(2);
    scheduler.ackDeliveries("s");
    await fixture.runtime.dispose();
  });

  it("用户插投和终态共用下一次请求，不提前写入未确认正文", async () => {
    const fixture = parent();
    const { internal, runtime } = fixture;
    let staged = false;
    const contexts = parentStream(fixture, (_context, index) => {
      if (!index) {
        const record = register(fixture, "child", "completed");
        Object.assign(record, { result: { status: "completed", report: "与补充一起投递" } });
        internal.subagentScheduler.recordSettled("s", record);
        runtime.steer({ text: "用户补充" }, "t", { id: "extra", role: "user", content: "用户补充", status: "complete", createdAt: new Date().toISOString() });
      } else {
        staged = !JSON.stringify(internal.agent.state.messages).includes("与补充一起投递") &&
          internal.subagentScheduler.outstandingDeliveryCount("s") === 1;
      }
      return reply();
    });
    await runtime.prompt("检查", undefined, "t");
    expect(staged).toBe(true);
    expect(contexts).toHaveLength(2);
    const input = JSON.stringify(contexts[1].messages);
    expect(input).toContain("用户补充");
    expect(input.indexOf("与补充一起投递")).toBeGreaterThan(input.indexOf("用户补充"));
    expect(internal.subagentScheduler.outstandingDeliveryCount("s")).toBe(0);
    await runtime.dispose();
  });

  it("扩展移除报告时不确认、不污染后续前缀，退出后归还桌面续轮", async () => {
    const fixture = parent();
    const { internal, runtime } = fixture;
    internal.extensionContext = async (messages: unknown[]) => messages.filter(message => !JSON.stringify(message).includes("被移除的结论"));
    const contexts = parentStream(fixture, (_context, index) => {
      if (!index) {
        const record = register(fixture, "child", "completed");
        Object.assign(record, { result: { status: "completed", report: "被移除的结论" } });
        internal.subagentScheduler.recordSettled("s", record);
      }
      return reply();
    });
    await runtime.prompt("检查");
    expect(contexts).toHaveLength(2);
    expect(JSON.stringify(contexts)).not.toContain("被移除的结论");
    expect(JSON.stringify(internal.agent.state.messages)).not.toContain("被移除的结论");
    expect(JSON.stringify(internal.rebuiltAgentContext())).not.toContain("被移除的结论");
    expect(internal.subagentScheduler.claimDeliveries("s")).toMatchObject([{ report: "被移除的结论" }]);
    internal.subagentScheduler.ackDeliveries("s");
    await runtime.dispose();
  });

  it("阶段报告保留结论与操作，成功工具的大段正文只保留在审计记录里", async () => {
    const fixture = parent();
    const record = register(fixture);
    const observer = new SubagentObserver("child", 1, "dispatch", event => fixture.internal.onSubagentObservation(record, event));
    observer.begin("read-1", "Read", { path: "sample.ts" });
    observer.end("read-1", "工具返回的正文", false);
    observer.noteStatement("已定位入口");
    observer.completeTurn();
    const text = fixture.internal.takeSupervision();
    expect(text).toContain("已定位入口");
    expect(text).toContain("sample.ts");
    expect(text).not.toContain("工具返回的正文");
    expect(JSON.stringify(fixture.events)).toContain("工具返回的正文");
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("多个事件合并追加快照，后续请求保持已有前缀", async () => {
    const fixture = parent();
    const record = register(fixture);
    fixture.internal.markSubagentCoordination(record);
    fixture.internal.markSubagentCoordination(record);
    const contexts = setStream(fixture.internal.agent, () => reply());
    const initialSystem = fixture.internal.agent.state.messages.find((message: any) => message.role === "system").content;
    await fixture.internal.agent.prompt("检查");
    await fixture.internal.agent.prompt("继续");
    const snapshots = () => fixture.internal.agent.state.messages.filter((message: any) => fixture.internal.coordinationMessages.has(message));
    expect(snapshots()).toHaveLength(1);
    expect(JSON.stringify(contexts[0])).toContain("1 active");
    expect(JSON.stringify(contexts[1])).toContain("1 active");
    fixture.internal.markSubagentCoordination(record);
    await fixture.internal.agent.prompt("再继续");
    expect(fixture.internal.agent.state.messages.filter((message: any) => message.role === "assistant")).toHaveLength(3);
    expect(snapshots()).toHaveLength(2);
    expect(contexts[2].messages.slice(0, contexts[1].messages.length)).toEqual(contexts[1].messages);
    expect(JSON.stringify(fixture.internal.rebuiltAgentContext())).toContain("Subagent status (");
    expect(JSON.stringify(fixture.internal.rebuiltAgentContext())).toContain(JSON.stringify(initialSystem).slice(1, -1));
    expect(snapshots().every((message: any) => message.role === "custom" && message.customType === "subagent-coordination")).toBe(true);
    expect(fixture.internal.fullEntries.some((entry: any) => fixture.internal.coordinationMessages.has(entry.message))).toBe(false);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("真实回报和最终结算触发更新，区分报告投递与审阅", async () => {
    const fixture = parent();
    const record = register(fixture);
    const observer = new SubagentObserver("child", 1, "dispatch", (event) => fixture.internal.onSubagentObservation(record, event));
    observer.begin("read-1", "Read", {});
    observer.end("read-1", "ok", false);
    observer.completeTurn();
    expect(fixture.internal.coordinationVersion).toBe(1);
    Object.assign(record, { resolveCompletion: () => {}, toolCalls: 1, turns: 1 });
    await fixture.internal.settleDelegation(record, { agentName: "explorer", status: "completed", report: "结果", toolCalls: 1, turns: 1 });
    expect(fixture.internal.coordinationVersion).toBe(2);
    expect(fixture.internal.subagentCoordinationSnapshot()).toContain("Reports: 1 pending");
    const scheduler = fixture.internal.subagentScheduler;
    expect(scheduler.claimDeliveries("s")).toMatchObject([{ delegationId: record.delegationId, report: "结果" }]);
    expect(fixture.internal.subagentCoordinationSnapshot()).toContain("report pending");
    scheduler.ackDeliveries("s", [record.delegationId]);
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    expect(fixture.internal.coordinationVersion).toBe(2);
    expect(fixture.internal.subagentCoordinationSnapshot()).toContain("report delivered");
    expect(fixture.internal.subagentCoordinationSnapshot()).toContain("Delivery does not imply review");
    const old = register(fixture, "old", "completed");
    old.startedEpoch -= 1;
    expect(fixture.internal.subagentCoordinationSnapshot()).not.toContain("(old,");
    await fixture.runtime.dispose();
  });

  it.each(["manual", "threshold", "overflow"])("%s 压缩保存快照，并保留落盘期间的新事件", async (reason) => {
    const fixture = parent();
    const record = register(fixture);
    fixture.internal.appendLiveEntry("anchor", { role: "user", content: "原始任务", timestamp: 1 });
    fixture.internal.markSubagentCoordination(record);
    fixture.host.call.mockImplementation(async () => {
      fixture.internal.markSubagentCoordination(record);
      return { ok: true, content: "ok" };
    });
    const checkpoint = { id: "cp", summary: "任务摘要", firstKeptMessageId: "anchor", throughMessageId: "anchor",
      tokensBefore: 1000, retainedTail: [], details: { generation: 1 }, providerId: "fixture", modelId: "model", createdAt: new Date().toISOString() };
    expect(await fixture.internal.persistCheckpoint(checkpoint, reason, false, fixture.internal.currentModelBinding(), 100_000)).toBe(true);
    expect(fixture.internal.activeCompaction.summary).toContain("1 active");
    expect(JSON.stringify(fixture.internal.rebuiltAgentContext())).toContain("Subagent status (");
    expect(fixture.internal.coordinationConsumedVersion).toBe(1);
    expect(fixture.internal.coordinationVersion).toBe(2);
    const contexts = setStream(fixture.internal.agent, () => reply());
    await fixture.internal.agent.prompt("压缩后继续");
    expect(JSON.stringify(contexts[0]).match(/Subagent status \(/g)).toHaveLength(2);
    const compactionEntries = fixture.internal.entriesWithCompaction(fixture.internal.activeCompaction, false);
    expect(compactionEntries.find((entry: any) => entry.type === "compaction").summary).toBe("任务摘要");
    expect(fixture.internal.coordinationConsumedVersion).toBe(2);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("跨轮和重建保留快照与运行提醒的原位置，不追加空总览", async () => {
    const fixture = parent();
    const record = register(fixture);
    const user = { role: "user", content: "原始任务", timestamp: 1 };
    fixture.internal.appendLiveEntry("user", user);
    fixture.internal.setAgentMessages([user]);
    fixture.internal.markSubagentCoordination(record);
    await fixture.internal.prepareSubagentCoordination({ messages: fixture.internal.agent.state.messages });
    const first = fixture.internal.agent.state.messages.at(-1);
    const reminder = { role: "custom", customType: "run-status", display: false, content: "运行状态", timestamp: 2 };
    fixture.internal.rememberTransientStatusMessage(reminder);
    const assistant = reply();
    fixture.internal.appendLiveEntry("assistant", assistant);
    fixture.internal.setAgentMessages([user, assistant]);
    fixture.internal.markSubagentCoordination(record);
    await fixture.internal.prepareSubagentCoordination({ messages: fixture.internal.agent.state.messages });
    const second = fixture.internal.agent.state.messages.at(-1);
    fixture.internal.turnEpoch += 1;
    const nextUser = { role: "user", content: "新的任务", timestamp: 3 };
    fixture.internal.appendLiveEntry("next-user", nextUser);
    fixture.internal.setAgentMessages([user, assistant, nextUser]);
    const context = { messages: [...fixture.internal.agent.state.messages] };
    const updated = await fixture.internal.prepareSubagentCoordination(context);
    expect(updated.context.messages).toEqual(context.messages);
    const expected = [user, first, reminder, assistant, second, nextUser];
    expect(updated.context.messages.filter((message: any) => message.role !== "system")).toEqual(expected);
    expect(fixture.internal.rebuiltAgentContext().messages.filter((message: any) => message.role !== "system")).toEqual(expected);
    expect(fixture.internal.coordinationConsumedVersion).toBe(fixture.internal.coordinationVersion);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("恢复压缩摘要后追加快照，不改写已有摘要", async () => {
    const fixture = parent();
    const record = register(fixture);
    const summary = { role: "compactionSummary", summary: "任务摘要\n\n旧协调快照", timestamp: 1 };
    fixture.internal.activeCompaction = { summary: summary.summary, details: { subagentCoordination: "旧协调快照" } };
    fixture.internal.markSubagentCoordination(record);
    const updated = await fixture.internal.prepareSubagentCoordination({ messages: [summary] });
    expect(updated.context.messages[0]).toBe(summary);
    expect(updated.context.messages).toHaveLength(2);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("压缩落盘失败保留历史快照，成功后才清理", async () => {
    const fixture = parent();
    const record = register(fixture);
    fixture.internal.appendLiveEntry("anchor", { role: "user", content: "任务", timestamp: 1 });
    fixture.internal.markSubagentCoordination(record);
    await fixture.internal.prepareSubagentCoordination({ messages: fixture.internal.agent.state.messages });
    const history = [...fixture.internal.transientStatusMessages];
    const checkpoint = { id: "cp", summary: "任务摘要", firstKeptMessageId: "anchor", throughMessageId: "anchor",
      tokensBefore: 1000, retainedTail: [], providerId: "fixture", modelId: "model", createdAt: new Date().toISOString() };
    fixture.host.call.mockRejectedValueOnce(new Error("写入失败"));
    const save = () => fixture.internal.persistCheckpoint(checkpoint, "manual", false, fixture.internal.currentModelBinding(), 100_000);
    expect(await save()).toBe(false);
    expect(fixture.internal.transientStatusMessages).toEqual(history);
    expect(await save()).toBe(true);
    expect(fixture.internal.transientStatusMessages).toEqual([]);
    expect(JSON.stringify(fixture.internal.rebuiltAgentContext()).match(/Subagent status \(/g)).toHaveLength(1);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("投递最终正文后刷新状态，不重复投递正文", async () => {
    const fixture = parent();
    const record = register(fixture, "child", "completed");
    Object.assign(record, { result: { status: "completed", report: "最终报告正文" } });
    const scheduler = fixture.internal.subagentScheduler;
    scheduler.recordSettled("s", record);
    fixture.internal.markSubagentCoordination(record);
    const initial = await fixture.internal.prepareSubagentCoordination({ messages: fixture.internal.agent.state.messages });
    expect(JSON.stringify(initial.context.messages)).toContain("Reports: 1 pending");
    expect(scheduler.claimDeliveries("s")).toMatchObject([{ delegationId: record.delegationId, report: "最终报告正文" }]);
    scheduler.ackDeliveries("s", [record.delegationId]);
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    // 下次协调事件只刷新投递状态，不把报告正文写入快照。
    fixture.internal.markSubagentCoordination(record);
    const updated = await fixture.internal.prepareSubagentCoordination({ messages: fixture.internal.agent.state.messages });
    expect(JSON.stringify(updated.context.messages)).toContain("Reports: 0 pending");
    expect(JSON.stringify(updated.context.messages)).not.toContain("最终报告正文");
    expect(updated.context.messages.filter((message: any) => fixture.internal.coordinationMessages.has(message))).toHaveLength(2);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("快照触发压缩后即使事件已消费，仍拒绝超限请求", async () => {
    const fixture = parent();
    register(fixture);
    fixture.internal.contextBudget = () => ({ tokens: 100, hardLimit: 100 });
    fixture.internal.compactionEnabled = true;
    fixture.internal.runCompaction = vi.fn(async () => {
      fixture.internal.coordinationConsumedVersion = fixture.internal.coordinationVersion;
      fixture.internal.coordinationSnapshotEpoch = fixture.internal.turnEpoch;
      return true;
    });
    await expect(fixture.internal.prepareSubagentCoordination({ messages: fixture.internal.agent.state.messages }))
      .rejects.toThrow("CONTEXT_TOO_LARGE");
    expect(fixture.internal.runCompaction).toHaveBeenCalledTimes(1);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });

  it("快照要求安全预算时不保存超限检查点", async () => {
    const fixture = parent();
    register(fixture);
    fixture.internal.appendLiveEntry("anchor", { role: "user", content: "原始任务", timestamp: 1 });
    fixture.internal.contextBudget = () => ({ tokens: 100, hardLimit: 100 });
    const checkpoint = { id: "cp", summary: "任务摘要", firstKeptMessageId: "anchor", throughMessageId: "anchor",
      tokensBefore: 100, retainedTail: [], details: { generation: 1 }, providerId: "fixture", modelId: "model", createdAt: new Date().toISOString() };
    expect(await fixture.internal.persistCheckpoint(checkpoint, "threshold", false, fixture.internal.currentModelBinding(), 100)).toBe(false);
    expect(fixture.host.call.mock.calls.some(([method]: any[]) => method === "session.appendCompaction")).toBe(false);
    fixture.internal.delegations.clear();
    await fixture.runtime.dispose();
  });
});
