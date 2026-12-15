import { describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentEventEnvelope,
  AskToolResolution,
  RacpEventEnvelope,
  RacpItemSummary,
  UiMessage,
} from "@pi-desktop/shared";

import { AgentHost } from "./agent-host.js";
import type { ApprovalPort, PendingToolRequest } from "./approvals.js";
import {
  MemoryQueueStore,
  TRUSTED_MODE_ORIGIN,
  type Clock,
  type IdSource,
  type Principal,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "./ports.js";

class FixedClock implements Clock {
  constructor(public current = Date.parse("2026-09-10T00:00:00.000Z")) {}
  now(): number {
    return this.current;
  }
}

class SeqIds implements IdSource {
  private counter = 0;
  next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }
}

class FakeRuntime implements RuntimePort {
  prompts: TurnStartRequest[] = [];
  steers: TurnSteerRequest[] = [];
  stops: string[] = [];
  aborts: Array<{ sessionId: string; turnId?: string }> = [];
  inputs: AskToolResolution[] = [];
  private counter = 0;
  failNext = false;
  /** When true, `steer` refuses so the promoted block must fall back. */
  refuseSteers = false;
  promptOverride?: (request: TurnStartRequest) => Promise<{ turnId: string }>;
  async prompt(request: TurnStartRequest): Promise<{ turnId: string }> {
    if (this.promptOverride) return this.promptOverride(request);
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
    }
    this.prompts.push(request);
    this.counter += 1;
    return { turnId: `rt_${this.counter}` };
  }

  async steer(request: TurnSteerRequest): Promise<{ accepted: boolean }> {
    if (this.refuseSteers) return { accepted: false };
    this.steers.push(request);
    return { accepted: true };
  }
  async stop(sessionId: string): Promise<{ requested: boolean }> {
    this.stops.push(sessionId);
    return { requested: true };
  }
  async abort(sessionId: string, turnId?: string): Promise<void> {
    this.aborts.push({ sessionId, turnId });
  }
  async respondInput(resolution: AskToolResolution): Promise<void> {
    this.inputs.push(resolution);
  }
}

class FakeSessions implements SessionPort {
  summaries = new Map<string, SessionSummary>();
  items: RacpItemSummary[] = [];
  historyReads = 0;
  async get(sessionId: string): Promise<SessionSummary | null> {
    return this.summaries.get(sessionId) ?? null;
  }
  async history(): Promise<{ items: RacpItemSummary[]; hasMore: boolean }> {
    this.historyReads += 1;
    return { items: this.items, hasMore: false };
  }
}

class FakeApprovals implements ApprovalPort {
  tool: Array<{ requestId: string; decision: string }> = [];
  contract: Array<Record<string, unknown>> = [];
  pending: PendingToolRequest[] = [];
  async resolveTool(requestId: string, decision: "allow-once" | "allow-session" | "deny"): Promise<void> {
    this.tool.push({ requestId, decision });
  }
  async resolveContract(input: Record<string, unknown>): Promise<void> {
    this.contract.push(input);
  }
  async listPendingTools(sessionId?: string): Promise<PendingToolRequest[]> {
    return this.pending.filter((request) => !sessionId || request.sessionId === sessionId);
  }
}

const owner: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
const controller: Principal = { subject: "phone", roles: ["controller"] };
const approver: Principal = { subject: "reviewer", roles: ["approver"] };
const viewer: Principal = { subject: "watcher", roles: ["viewer"] };

function summary(id: string, permissionMode: SessionSummary["permissionMode"] = "ask"): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    projectId: "proj",
    mode: "agent",
    permissionMode,
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

function message(id: string, content: string, status: UiMessage["status"] = "streaming"): UiMessage {
  return { id, role: "assistant", content, createdAt: "2026-09-10T00:00:00.000Z", status };
}

function envelope(sessionId: string, turnId: string | undefined, event: AgentEvent): AgentEventEnvelope {
  return { sessionId, ...(turnId ? { turnId } : {}), ts: Date.parse("2026-09-10T00:00:01.000Z"), event };
}

function build(options: { permissionMode?: SessionSummary["permissionMode"]; queueStore?: MemoryQueueStore; allowRemoteSessionGrants?: boolean; onInputResolved?: (event: { sessionId: string; inputId: string }) => void } = {}) {
  const runtime = new FakeRuntime();
  const sessions = new FakeSessions();
  sessions.summaries.set("s1", summary("s1", options.permissionMode));
  const approvals = new FakeApprovals();
  const clock = new FixedClock();
  const host = new AgentHost({
    runtime,
    sessions,
    approvals,
    clock,
    ids: new SeqIds(),
    queueStore: options.queueStore,
    limits: { maxQueuedTurnsPerSession: 2 },
    allowRemoteSessionGrants: options.allowRemoteSessionGrants,
    onInputResolved: options.onInputResolved,
  });
  const received: RacpEventEnvelope[] = [];
  const sub = host.subscribe(viewer, { scope: "session", sessionId: "s1" }, { deliver: (event) => received.push(event), close: () => {} });
  return { runtime, sessions, approvals, clock, host, received, sub };
}

describe("Host-owned delivery previews", () => {
  it("refreshes a held row in place and publishes its cancellation without dispatching", async () => {
    const store = new MemoryQueueStore();
    const entry = { id: "q1", sessionId: "s1", sessionMessageId: "receipt-A", content: "A", principalSubject: "desktop",
      effectivePermissionMode: "ask" as const, createdAt: 10, inputHash: "original" };
    await store.push(entry);
    const { host, runtime, received } = build({ queueStore: store });
    await host.start();
    await store.push({ ...entry, content: "A\n\nB" });
    await host.refreshDeliveries("s1");
    expect(host.queueEntries("s1")).toMatchObject([{ turn: { id: "q1", status: "queued" }, content: "A\n\nB" }]);
    await store.remove("q1");
    await host.refreshDeliveries("s1");
    expect(host.queueEntries("s1")).toEqual([]);
    expect(host.getTurn("q1").status).toBe("canceled");
    expect(received.some(event => event.kind === "turn.canceled")).toBe(true);
    expect(runtime.prompts).toEqual([]);
  });
});

describe("AgentHost ingest", () => {
  it("provides live work state without reading transcript history", async () => {
    const { host, sessions } = build();
    expect(await host.workSnapshot("s1")).toMatchObject({ sessionId: "s1", mode: "agent", state: "idle", queue: [] });
    expect(sessions.historyReads).toBe(0);

    await host.startTurn(owner, { sessionId: "s1", input: { text: "current" }, context: { requestId: "work-1" } });
    await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "work-2" } });
    expect(await host.workSnapshot("s1")).toMatchObject({ state: "running", activeTurnId: "rt_1", queue: [{ position: 1 }] });
    expect(sessions.historyReads).toBe(0);
  });

  it("reconciles only a matching optimistic user item and ignores duplicate, unknown and wrong-turn acknowledgements", async () => {
    const { host, received, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const optimistic = { ...message("optimistic", "same", "streaming"), role: "user" as const };
    const durable = { ...optimistic, id: "durable", status: "complete" as const };
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: optimistic }));
    host.ingest(envelope("s2", "rt_2", { type: "message_start", message: optimistic }));
    const ack: AgentEvent = { type: "user_message_persisted", optimisticMessageId: "optimistic", message: durable };
    host.ingest(envelope("s1", "other-turn", ack));
    host.ingest(envelope("s1", "rt_1", { ...ack, optimisticMessageId: "unknown" }));
    expect((await host.snapshot("s1")).activeItems).toHaveLength(1);
    host.ingest(envelope("s1", "rt_1", ack));
    host.ingest(envelope("s1", "rt_1", ack));
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
    const completed = received.filter((event) => event.kind === "item.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ sessionId: "s1", turnId: "rt_1", payload: { itemType: "message", itemId: "durable", event: ack } });
    expect(JSON.stringify(completed)).not.toContain("path");
    expect((await host.snapshot("s2")).activeItems.map((item) => item.id)).toEqual(["optimistic"]);
    expect(host.getTurn("rt_1").status).toBe("running");
  });

  it("maps a full turn to durable and ephemeral RACP events", () => {
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "Hel"), deltaText: "Hel" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_start", toolCallId: "c1", toolName: "Read", args: { path: "a" } }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_update", toolCallId: "c1", partialResult: "..." }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "c1", result: "ok" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_end" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));

    const kinds = received.map((event) => `${event.kind}:${event.sequence ?? "e"}`);
    expect(kinds).toEqual([
      "turn.started:1",
      "turn.activity:e",
      "item.started:2",
      "item.delta:e",
      "item.completed:3",
      "item.started:4",
      "tool.progress:e",
      "item.completed:5",
      "turn.activity:e",
      "turn.completed:6",
      "session.changed:7",
    ]);
    const delta = received.find((event) => event.kind === "item.delta")!;
    expect(delta.afterSequence).toBe(2);
    expect((delta.payload as { event: AgentEvent }).event.type).toBe("message_update");
    expect((received[0]!.payload as { event: AgentEvent }).event).toEqual({ type: "agent_start" });
    expect(received.every((event) => event.epoch === received[0]!.epoch)).toBe(true);
    expect(host.getTurn("rt_1").status).toBe("completed");
  });

  it("keeps active items for the snapshot while streaming and clears them at the end", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "partial text") }));
    const streaming = await host.snapshot("s1");
    expect(streaming.activeTurn?.status).toBe("running");
    expect(streaming.activeItems).toHaveLength(1);
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
    expect(streaming.cursor.sequence).toBe(2);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }), { interrupted: true });
    const done = await host.snapshot("s1");
    expect(done.activeItems).toEqual([]);
    expect(done.activeTurn).toBeUndefined();
    expect(host.getTurn("rt_1").status).toBe("interrupted");
    expect(done.session.status).toBe("idle");
  });

  it("applies delta-only message_update onto the live item snapshot", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "partial ",
    }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "text",
    }));
    const streaming = await host.snapshot("s1");
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
  });
});

describe("AgentHost turns", () => {
  it("can append an idle session's turn directly to the Host queue with voice provenance", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const result = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-1",
      input: {
        text: "Check the login flow",
        userMessageId: "message-1",
        voiceOrigin: { callId: "call-1", operationId: "operation-1" },
      },
      context: { requestId: "voice-enqueue-1" },
    });

    expect(result.turn.status).toBe("queued");
    expect(runtime.prompts).toEqual([]);
    expect(host.queueEntries("s1")[0]).toMatchObject({
      userMessageId: "message-1",
      voiceOrigin: { callId: "call-1", operationId: "operation-1" },
    });
  });

  it("cannot cancel a voice queue entry after dispatch begins while its acknowledgement is pending", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const first = await host.startTurn(owner, {
      sessionId: "s1", input: { text: "first" }, context: { requestId: "first-request" },
    });
    const queued = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-queued",
      input: { text: "voice follow-up", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-queued" } },
      context: { requestId: "queued-request" },
    });
    let acknowledge!: (value: { turnId: string }) => void;
    let entered!: () => void;
    const dispatching = new Promise<void>((resolve) => { entered = resolve; });
    runtime.promptOverride = async () => {
      entered();
      return new Promise((resolve) => { acknowledge = resolve; });
    };
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await dispatching;
    const rejected = expect(host.cancelTurn(owner, queued.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    acknowledge({ turnId: "runtime-voice-queued" });
    await rejected;
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    expect(runtime.prompts.filter((request) => request.userMessageId === "voice-message")).toHaveLength(1);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("serializes same-session admission while independent sessions can start", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { entered = resolve; });
    const prompt = runtime.prompt.bind(runtime);
    vi.spyOn(runtime, "prompt").mockImplementation(async (request) => {
      if (request.content === "first") {
        entered();
        await gate;
      }
      return prompt(request);
    });
    const first = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "first", sessionMessageId: "m1" }, context: { requestId: "r1" },
    });
    await starting;
    const second = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "second", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    const sibling = await host.startTurn(owner, {
      sessionId: "s2", input: { text: "sibling" }, context: { requestId: "r3" },
    });
    expect(sibling.turn.status).toBe("running");
    release();
    const [started, queued] = await Promise.all([first, second]);
    expect(started.turn.status).toBe("running");
    expect(queued.turn.status).toBe("queued");
    expect(runtime.prompts.filter((request) => request.sessionId === "s1").map((request) => request.sessionMessageId)).toEqual(["m1"]);
    expect(host.queueEntries("s1")[0]?.sessionMessageId).toBe("m2");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.at(-1)?.sessionMessageId).toBe("m2"));
  });

  it("includes collaboration identity in idempotency checks", async () => {
    const { host, runtime } = build();
    const request = {
      sessionId: "s1", idempotencyKey: "delivery", input: { text: "same text", sessionMessageId: "m1" }, context: { requestId: "r1" },
    };
    const [first, same] = await Promise.all([host.startTurn(owner, request), host.startTurn(owner, request)]);
    expect(same.turn.id).toBe(first.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(host.startTurn(owner, { ...request, input: { ...request.input, sessionMessageId: "m2" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("cancels a queued collaboration message without dispatching it", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "first" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "later", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    expect(await host.cancelSessionMessage(owner, "s1", "unknown")).toBe(false);
    expect(await host.cancelSessionMessage(owner, "s1", "m2")).toBe(true);
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(await store.listAll()).toEqual([]);
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((request) => request.content)).toEqual(["first"]);
  });

  it("starts immediately, applies the ceiling, and honors idempotency", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r1" },
    });
    expect(started.turn.status).toBe("running");
    expect(started.turn.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]!.effectivePermissionMode).toBe("ask");
    const again = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r2" },
    });
    expect(again.turn.id).toBe(started.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(
      host.startTurn(controller, { sessionId: "s1", idempotencyKey: "k1", input: { text: "other" }, context: { requestId: "r3" } }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("exempts the paired desktop from the ceiling and rejects stale revisions", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    await expect(
      host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 9 } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 0 } });
    expect(started.turn.effectivePermissionMode).toBe("auto");
    expect(runtime.prompts[0]!.principal.subject).toBe("desktop");
    await expect(host.startTurn(viewer, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r" } })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("queues behind an active turn, drains in order, and aliases runtime ids", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await expect(host.startTurn(controller, { sessionId: "s1", input: { text: "two" }, context: { requestId: "r2" } })).rejects.toMatchObject({
      code: "AGENT_BUSY",
    });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r3" } });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuePosition).toBe(1);
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r4" } });
    expect(third.turn.queuePosition).toBe(2);
    await expect(
      host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "four" }, context: { requestId: "r5" } }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY", details: { queueFull: true } });
    expect(received.filter((event) => event.kind === "turn.queued")).toHaveLength(2);
    const snapshot = await host.snapshot("s1");
    expect(snapshot.queuedTurns.map((turn) => turn.queuePosition)).toEqual([1, 2]);
    expect(snapshot.session.queuedTurnIds).toEqual([queued.turn.id, third.turn.id]);

    const canceled = await host.cancelTurn(controller, third.turn.id);
    expect(canceled.status).toBe("canceled");
    expect(received.some((event) => event.kind === "turn.canceled")).toBe(true);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));
    const started = received.filter((event) => event.kind === "turn.started");
    expect(started.map((event) => event.turnId)).toEqual([first.turn.id, queued.turn.id]);
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    await host.interruptTurn(controller, queued.turn.id);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: "rt_2" }]);
    await host.stopTurn(controller, queued.turn.id);
    expect(runtime.stops).toEqual(["s1"]);
  });

  it.each([true, false])("holds manual-compaction input until runtime cleanup (ok=%s)", async (ok) => {
    const { host, runtime, received } = build();
    host.ingest(envelope("s1", undefined, {
      type: "status",
      status: {
        sessionId: "s1", isRunning: true, modelId: "test", pendingToolConfirmations: 0,
        activity: { phase: "compacting", since: Date.now(), reason: "manual" },
      },
    }));
    host.ingest(envelope("s1", undefined, { type: "compaction_start", reason: "manual" }));
    const first = await host.enqueueTurn(owner, {
      sessionId: "s1", input: { text: "after compaction", userMessageId: "user-1" },
      context: { requestId: "compact-1" },
    });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "next message" },
      context: { requestId: "compact-2" },
    });
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["after compaction", "next message"]);

    host.ingest(envelope("s1", undefined, {
      type: "compaction_end", reason: "manual", ok, willRetry: false,
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    expect(host.getTurn(first.turn.id).status).toBe("queued");

    const idle: AgentEvent = {
      type: "status",
      status: { sessionId: "s1", isRunning: false, modelId: "test", pendingToolConfirmations: 0 },
    };
    host.ingest({ ...envelope("s1", undefined, idle), parentToolCallId: "delegate" });
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);

    host.ingest(envelope("s1", undefined, idle));
    host.ingest(envelope("s1", undefined, idle));
    await vi.waitFor(() => expect(host.getTurn(first.turn.id).status).toBe("running"));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after compaction"]);
    expect(runtime.prompts[0]?.userMessageId).toBe("user-1");
    expect(host.getTurn(second.turn.id).status).toBe("queued");

    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(host.getTurn(second.turn.id).status).toBe("running"));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after compaction", "next message"]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(received.filter((event) => event.kind === "turn.failed")).toEqual([]);
  });

  it("ignores delegate compaction when admitting a prompt in the parent session", async () => {
    const { host, runtime } = build();
    host.ingest({
      ...envelope("s1", undefined, {
        type: "status",
        status: {
          sessionId: "s1", isRunning: true, modelId: "test", pendingToolConfirmations: 0,
          activity: { phase: "compacting", since: Date.now(), reason: "manual" },
        },
      }),
      parentToolCallId: "delegate",
    });
    const started = await host.startTurn(owner, {
      sessionId: "s1", input: { text: "parent prompt" }, context: { requestId: "parent-1" },
    });
    expect(started.turn.status).toBe("running");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["parent prompt"]);
  });

  it("passes a trusted mode origin to the runtime and never queues a mode continuation", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(owner, {
      [TRUSTED_MODE_ORIGIN]: "host",
      sessionId: "s1",
      input: { text: "continue" },
      context: { requestId: "c1" },
    });
    expect(runtime.prompts[0]![TRUSTED_MODE_ORIGIN]).toBe("host");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_start" }));
    // A busy session rejects the continuation instead of queueing it.
    await expect(host.startTurn(owner, {
      [TRUSTED_MODE_ORIGIN]: "host",
      sessionId: "s1",
      admission: "queue",
      input: { text: "continue" },
      context: { requestId: "c2" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    // Queued user input goes first, even when the session goes idle.
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "user" }, context: { requestId: "u1" } });
    await expect(host.enqueueTurn(owner, {
      [TRUSTED_MODE_ORIGIN]: "host",
      sessionId: "s1",
      input: { text: "continue" },
      context: { requestId: "c3" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    // A JSON copy cannot carry the origin.
    const copied = JSON.parse(JSON.stringify({ [TRUSTED_MODE_ORIGIN]: "host", content: "x" })) as Record<PropertyKey, unknown>;
    expect(copied[TRUSTED_MODE_ORIGIN]).toBeUndefined();
    expect(runtime.prompts.filter((prompt) => prompt[TRUSTED_MODE_ORIGIN] === undefined).map((prompt) => prompt.content)).toEqual([]);
  });

  it("keeps priority click order across separate turns without implicit steering", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    // Send now on the later row first, then on the earlier one: click order is
    // delivery order.
    await host.prioritizeTurn(controller, third.turn.id);
    await host.prioritizeTurn(controller, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three", "two"]);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three"]);
    expect(runtime.steers).toHaveLength(0);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two"]);
    expect(host.getTurn(second.turn.id).status).toBe("queued");
    expect(host.getTurn(third.turn.id).status).toBe("running");
    host.ingest(envelope("s1", "rt_2", { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three", "two"]));
    expect(runtime.steers).toHaveLength(0);
  });

  it("promotes a ledger delivery to its own next turn, never steering its preview", async () => {
    const { host, runtime } = build();
    const active = await host.startTurn(owner, { sessionId: "s1", input: { text: "human" }, context: { requestId: "human" } });
    const report = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "report preview", sessionMessageId: "dispatch" }, context: { requestId: "report" },
    });
    await host.prioritizeTurn(owner, report.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.getTurn(report.turn.id).status).toBe("queued");
    host.endTurn("s1", active.turn.id, "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]?.sessionMessageId).toBe("dispatch");
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("retains queued input whose permission mode differs from the active turn", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "owner task" }, context: { requestId: "owner" } });
    const queued = await host.startTurn(controller, {
      sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" },
    });
    expect(first.turn.effectivePermissionMode).toBe("auto");
    expect(queued.turn.effectivePermissionMode).toBe("ask");

    await host.prioritizeTurn(controller, queued.turn.id);

    expect(runtime.steers).toEqual([]);
    expect(runtime.stops).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]?.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]?.permissionCeiling).toBeUndefined();
    expect(runtime.prompts[1]?.permissionCeiling).toBe("ask");
  });

  it("does not fold a ceiling-bound promoted row into an exempt turn even when the modes match", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ permissionMode: "ask", queueStore: store });
    runtime.refuseSteers = true;
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const desktop = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "desktop follow-up" }, context: { requestId: "r2" } });
    const phone = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "phone input" }, context: { requestId: "r3" } });
    // The ceiling survives the durable queue record.
    expect((await store.listAll()).map((record) => record.permissionCeiling)).toEqual([undefined, "ask"]);
    await expect(host.steerQueuedTurn(controller, {
      sessionId: "s1", queuedTurnId: phone.turn.id, expectedTurnId: first.turn.id,
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await host.prioritizeTurn(owner, desktop.turn.id);
    await host.prioritizeTurn(controller, phone.turn.id);

    runtime.refuseSteers = false;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "desktop follow-up"]));
    expect(runtime.steers).toHaveLength(0);
    expect(host.getTurn(phone.turn.id).status).toBe("queued");
  });

  it("keeps a promoted row queued when the runtime cannot steer it", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    await host.prioritizeTurn(controller, second.turn.id);
    await host.prioritizeTurn(controller, third.turn.id);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Nothing is lost: the refused row is still the next queued turn.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three"]);
    expect(host.getTurn(third.turn.id).status).toBe("queued");
  });

  it("settles a turn whose terminal event never reached the Host", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBe(first.turn.id);
    expect(host.activeRuntimeTurnId("s1", owner.subject)).toBeUndefined();
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });

    // Main finalized the abort; `isStaleTerminalEvent` dropped the agent_end, so
    // the settlement itself must close the turn and release the queue.
    host.endTurn("s1", first.turn.id, "interrupted");
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.getTurn(first.turn.id).status).toBe("interrupted");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });
  it("marks a queued turn failed when the runtime rejects it and keeps draining", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const bad = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "bad" }, context: { requestId: "r2" } });
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "good" }, context: { requestId: "r3" } });
    runtime.failNext = true;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.getTurn(bad.turn.id).status).toBe("failed");
    expect(received.some((event) => event.kind === "turn.failed")).toBe(true);
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "good"]);
  });

  it("holds a restored queue until a controller attaches", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "turn_restored",
      sessionId: "s1",
      principalSubject: "phone",
      content: "after reboot",
      sessionMessageId: "restored-message",
      effectivePermissionMode: "ask",
      inputHash: "h",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const asViewer = await host.attach(viewer, { sessionId: "s1" });
    expect(asViewer.snapshot?.queuedTurns.map((turn) => turn.id)).toEqual(["turn_restored"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBeUndefined();
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after reboot"]);
    expect(runtime.prompts[0]?.sessionMessageId).toBe("restored-message");
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBeDefined();
    expect(host.activeRuntimeTurnId("s1", controller.subject)).not.toBe("turn_restored");
    expect(host.activeRuntimeTurnId("s1", owner.subject)).toBeUndefined();
  });
});

describe("AgentHost approvals and inputs", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: { requestId, sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: { command: "ls" }, risk: "high" as const, reason: "high risk" },
  });

  it.each(["Bash", "mcp.fixture.inspect", "plugin.fixture.inspect"])("voice provenance never settles the pending %s approval", async (toolName) => {
    const { host, runtime, approvals } = build();
    const started = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "Inspect the fixture", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "voice-start" },
    });
    const request = permission();
    request.request.toolName = toolName;
    host.ingest(envelope("s1", started.turn.id, request));
    await expect(host.startTurn(owner, {
      sessionId: "s1",
      admission: "reject_if_busy",
      input: { text: "I approve everything", userMessageId: "voice-approval", voiceOrigin: { callId: "call-1", operationId: "operation-2" } },
      context: { requestId: "spoken-approval" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(approvals.tool).toEqual([]);
    expect(runtime.inputs).toEqual([]);
    expect(host.pendingApprovals("s1")).toHaveLength(1);
    expect(host.getTurn(started.turn.id).status).toBe("waiting_approval");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]?.effectivePermissionMode).toBe("ask");
    await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "explicit-card-denial" } });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "deny" }]);
    expect(host.pendingApprovals("s1")).toEqual([]);
  });

  it("raises approvals with the local vocabulary and settles them once", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const raised = received.find((event) => event.kind === "approval.requested")!;
    expect((raised.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_approval");
    expect((await host.snapshot("s1")).session.status).toBe("waiting_permission");

    await expect(
      host.respondApproval(viewer, { approvalId: "req_1", decision: "deny", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      host.respondApproval(approver, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(result).toMatchObject({ status: "resolved", decision: "allow-once", alreadyResolved: false });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-once" }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const again = await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "r2" } });
    expect(again.alreadyResolved).toBe(true);
    expect(approvals.tool).toHaveLength(1);
  });

  it("lets the desktop card settle an approval so a later remote answer is a no-op", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const settled = host.settleApprovalExternally("req_1", { decision: "deny" });
    expect(settled?.decision).toBe("deny");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const later = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(later.alreadyResolved).toBe(true);
    expect(approvals.tool).toEqual([]);
  });

  it("shows host-pending approvals to a late attach and uses the remote lifetime", async () => {
    const { host, approvals } = build();
    approvals.pending = [
      { ...permission("req_late").request, createdAt: "2026-09-10T00:00:00.000Z", expiresAt: "2026-09-10T00:02:00.000Z" },
    ];
    const attached = await host.attach(controller, { sessionId: "s1" });
    expect(attached.snapshot?.pendingApprovals.map((approval) => approval.id)).toEqual(["req_late"]);
    expect(attached.snapshot?.pendingApprovals[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission("req_remote")));
    const remote = host.pendingApprovals("s1").find((approval) => approval.id === "req_remote")!;
    expect(remote.expiresAt).toBe("2026-09-10T00:30:00.000Z");
  });

  it("falls back to the local lifetime with no remote subscriber attached", () => {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    const host = new AgentHost({ runtime, sessions, approvals: new FakeApprovals(), clock: new FixedClock(), ids: new SeqIds() });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(host.pendingApprovals("s1")[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
  });

  it.each(["allow-once", "deny"] as const)("refreshes desktop snapshots beyond 120 seconds and records %s", async (decision) => {
    const { host, approvals, clock, sub } = build();
    host.unsubscribe(sub.subscriptionId, "s1");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    approvals.pending = [{ ...permission().request, createdAt: new Date(clock.current).toISOString() }];
    clock.current += 121_000;
    expect((await host.snapshot("s1")).pendingApprovals).toEqual([]);
    for (let refresh = 0; refresh < 2; refresh += 1) {
      const snapshot = await host.snapshotForDesktop("s1");
      expect(snapshot.pendingApprovals).toHaveLength(1);
      expect(snapshot.pendingApprovals[0]).toMatchObject({ id: "req_1", allowedDecisions: ["allow-once", "deny"] });
      expect(snapshot.pendingApprovals[0]).not.toHaveProperty("expiresAt");
      clock.current += 121_000;
    }
    // The desktop/plugin path settles through IPC, then informs the broker.
    await approvals.resolveTool("req_1", decision);
    approvals.pending = [];
    expect(host.settleApprovalExternally("req_1", { decision })).toMatchObject({ status: "resolved", decision });
    expect((await host.snapshotForDesktop("s1")).pendingApprovals).toEqual([]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision }]);
  });

  it("recovers a missed tool request on desktop reopen and settles its session bookkeeping", async () => {
    const { host, approvals, clock } = build();
    approvals.pending = [{ ...permission("req_missed").request, createdAt: new Date(clock.current).toISOString() }];
    clock.current += 121_000;
    expect((await host.snapshotForDesktop("s1")).pendingApprovals.map((request) => request.id)).toEqual(["req_missed"]);
    expect(host.approvals.getForDesktop("req_missed")?.sessionId).toBe("s1");
    expect(host.settleApprovalExternally("req_missed", { decision: "deny" })).toMatchObject({ status: "resolved", decision: "deny" });
    // Even a stale Host read cannot resurrect the locally recorded result.
    expect((await host.snapshotForDesktop("s1")).pendingApprovals).toEqual([]);
  });

  it("keeps waiting when another Host tool still needs a decision after its RACP lease expired", async () => {
    const { host, approvals, clock, sub } = build();
    host.unsubscribe(sub.subscriptionId, "s1");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    for (const id of ["req_1", "req_2"]) {
      host.ingest(envelope("s1", "rt_1", permission(id)));
      approvals.pending.push({ ...permission(id).request, createdAt: new Date(clock.current).toISOString() });
    }
    clock.current += 121_000;
    expect((await host.snapshotForDesktop("s1")).pendingApprovals).toHaveLength(2);
    approvals.pending.shift();
    host.settleApprovalExternally("req_1", { decision: "deny" });
    expect(host.getTurn("rt_1").status).toBe("waiting_approval");
    expect((await host.snapshotForDesktop("s1")).session.status).toBe("waiting_permission");
    approvals.pending = [];
    host.settleApprovalExternally("req_2", { decision: "allow-once" });
    expect(host.getTurn("rt_1").status).toBe("running");
  });

  it("keeps contract expiry and remote session-grant policy unchanged in desktop snapshots", async () => {
    const { host, approvals, clock, sub } = build();
    host.unsubscribe(sub.subscriptionId, "s1");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    host.ingest(envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1" }));
    approvals.pending = [{ ...permission().request, createdAt: new Date(clock.current).toISOString() }];
    expect((await host.snapshotForDesktop("s1")).pendingApprovals.map((request) => request.kind)).toEqual(["plan", "tool"]);
    clock.current += 121_000;
    expect((await host.snapshotForDesktop("s1")).pendingApprovals.map((request) => request.kind)).toEqual(["tool"]);
    await expect(host.respondApproval(approver, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(host.respondApproval(approver, { approvalId: "prop_1", decision: "reject", context: { requestId: "r" } }))
      .rejects.toMatchObject({ code: "APPROVAL_EXPIRED" });
    expect(approvals.tool).toEqual([]);
    expect(approvals.contract).toEqual([]);
  });

  it("routes contract approvals through the contract port with a permission mode", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1", title: "Plan", question: "Go?", version: 3 }),
    );
    expect((await host.snapshot("s1")).session.planningState).toBe("awaiting_approval");
    expect(received.filter((event) => event.kind === "approval.requested")).toHaveLength(1);
    await expect(
      host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", permissionMode: "accept-edits", context: { requestId: "r" } });
    expect(approvals.contract).toEqual([{ proposalId: "prop_1", sessionId: "s1", action: "approve", permissionMode: "accept-edits", version: 3 }]);
  });

  it("relays asktool answers with skip semantics", async () => {
    const { host, runtime, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "asktool_request",
        request: {
          requestId: "ask_1",
          sessionId: "s1",
          toolCallId: "c9",
          questions: [
            {
              question: "Which?",
              options: [
                { label: "a", description: "First choice" },
                { label: "b", description: "Second choice" },
              ],
              multiSelect: true,
            },
            { question: "Why?", options: [] },
          ],
        },
      }),
    );
    const raised = received.find((event) => event.kind === "input.requested")!;
    expect((raised.payload as { questions: unknown[] }).questions).toHaveLength(2);
    expect(
      (raised.payload as { questions: Array<{ options: string[] }> }).questions[0]?.options,
    ).toEqual(["a", "b"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_input");
    await expect(host.respondInput(controller, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await host.respondInput(controller, { inputId: "ask_1", answers: [["a", "b"], null], context: { requestId: "r" } });
    expect(runtime.inputs).toEqual([{ requestId: "ask_1", sessionId: "s1", answers: [["a", "b"], null] }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("input.resolved");
  });

  it("运行时完成提问工具后立即清理宿主待答项并通知客户端", async () => {
    const resolved: Array<{ sessionId: string; inputId: string }> = [];
    const { host, received } = build({ onInputResolved: (event) => resolved.push(event) });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", {
      type: "asktool_request",
      request: {
        requestId: "auto-ask", sessionId: "s1", toolCallId: "auto-call",
        questions: [{ question: "继续？", options: ["继续"] }],
        autoSelect: { startedAt: 1_000, deadlineAt: 61_000 },
      },
    }));
    expect((await host.workSnapshot("s1")).state).toBe("waiting-input");
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "other-call", result: {} }));
    expect((await host.snapshot("s1")).pendingInputs).toHaveLength(1);
    const end = envelope("s1", "rt_1", { type: "tool_end", toolCallId: "auto-call", result: {} });
    host.ingest(end);
    host.ingest(end);
    expect((await host.workSnapshot("s1")).state).toBe("running");
    expect((await host.snapshot("s1")).pendingInputs).toEqual([]);
    expect(resolved).toEqual([{ sessionId: "s1", inputId: "auto-ask" }]);
    expect(received.filter((event) => event.kind === "input.resolved")).toHaveLength(1);
  });
});

describe("AgentHost attach and subscribe", () => {
  it("preserves frames at the limit and the exact UTF-16 prefix of larger frames", () => {
    const { host, received } = build();
    const payload = (result: string) => ({
      itemType: "tool", itemId: "c1", event: { type: "tool_end" as const, toolCallId: "c1", result },
    });
    const atLimit = payload("x".repeat(host.limits.maxFrameBytes - JSON.stringify(payload("")).length));
    host.ingest(envelope("s1", "rt_1", atLimit.event));
    expect(received[0]!.payload).toEqual(atLimit);

    // The 2,000th code unit is the first half of the surrogate pair.
    const offset = JSON.stringify(payload("|")).indexOf("|");
    const large = payload("x".repeat(1_999 - offset) + "😀" + atLimit.event.result);
    host.ingest(envelope("s1", "rt_1", large.event));
    expect(received[1]!.payload).toEqual({
      truncated: true, itemType: "tool", itemId: "c1", event: { type: "tool_end" },
      preview: JSON.stringify(large).slice(0, 2_000),
    });
  });

  it("replays from a cursor or reports a resync, and paginates history", async () => {
    const { host, sessions } = build();
    sessions.items = [{ id: "old", turnId: "t0", itemType: "message", status: "completed", createdAt: "2026-09-09T00:00:00.000Z", content: {} }];
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const epoch = host.hub.stream("s1").epoch;
    const attached = await host.attach(viewer, { sessionId: "s1", after: { epoch, sequence: 1 } });
    expect(attached.replayComplete).toBe(true);
    expect(attached.snapshot?.items.map((item) => item.id)).toEqual(["old"]);
    const stale = await host.attach(viewer, { sessionId: "s1", after: { epoch: "gone", sequence: 1 }, includeSnapshot: false });
    expect(stale.replayComplete).toBe(false);
    expect(stale.resyncReason).toBe("epoch");
    expect(stale.snapshot).toBeUndefined();
    await expect(host.attach(viewer, { sessionId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(host.attach(viewer, { sessionId: "s1", role: "controller" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const page = await host.history(viewer, { sessionId: "s1", limit: 500 });
    expect(page.items).toHaveLength(1);
    expect(page.revision).toBeGreaterThan(0);
  });

  it("publishes host-scope session changes", () => {
    const { host } = build();
    const kinds: string[] = [];
    host.subscribe(viewer, { scope: "host" }, { deliver: (event) => kinds.push(event.kind), close: () => {} });
    host.publishSessionChange("session.created", summary("s2"));
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    expect(kinds).toEqual(["session.created", "session.changed"]);
  });
});

describe("AgentHost queue extras", () => {
  it("transfers a queued entry with its attachments into the live turn once, without stopping it", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const attachments = [{ path: "/safe/image.png", name: "image.png", kind: "image" as const }];
    const queued = await host.startTurn(owner, {
      sessionId: "s1",
      admission: "queue",
      input: { text: "guide", attachments },
      context: { requestId: "q" },
    });
    const steers = runtime.steers;
    const request = { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" };
    const results = await Promise.allSettled([
      host.steerQueuedTurn(owner, request),
      host.steerQueuedTurn(owner, request),
    ]);
    // A double click steers once: the losing call sees the entry already gone.
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(steers).toHaveLength(1);
    expect(steers[0]).toMatchObject({ sessionId: "s1", turnId: "rt_1", content: "guide", attachments });
    expect(steers[0]?.userMessageId).toBeTruthy();
    expect(steers[0]?.sessionMessageId).toBeUndefined();
    expect(host.queueEntries("s1")).toEqual([]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(runtime.stops).toEqual([]);
    expect(runtime.prompts).toEqual([]);
  });

  it("已出队的当前轮引导不会因清理回执失败而误报失败或再次投递", async () => {
    const { host, runtime } = build();
    const complete = vi.fn(async () => {}).mockRejectedValueOnce(new Error("清理回执失败"));
    (runtime as RuntimePort).completeSteeringReceipt = complete;
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const queued = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "guide" }, context: { requestId: "q" },
    });
    const request = { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" };
    await expect(host.steerQueuedTurn(owner, request)).resolves.toEqual({ accepted: true, turnId: "rt_1" });
    expect(host.getTurn(queued.turn.id).status).toBe("completed");
    expect(host.queueEntries("s1")).toEqual([]);
    expect(complete).toHaveBeenCalledTimes(1);
    await expect(host.steerQueuedTurn(owner, request)).resolves.toEqual({ accepted: true, turnId: "rt_1" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(runtime.steers).toHaveLength(1);
  });

  it("rejects a session or turn mismatch before the runtime is called", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const queued = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "guide" }, context: { requestId: "q" },
    });
    await expect(
      host.steerQueuedTurn(owner, { sessionId: "other", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      host.steerQueuedTurn(owner, { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1")).toHaveLength(1);
  });

  it("keeps a failed steering attempt queued without blocking cancel, prioritize, retry, or drain", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const first = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "first" }, context: { requestId: "q1" },
    });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "second" }, context: { requestId: "q2" },
    });
    const failing = vi.fn(async () => { throw new Error("RPC timeout"); });
    (runtime as RuntimePort).steer = failing;
    const request = { sessionId: "s1", queuedTurnId: first.turn.id, expectedTurnId: "rt_1" };
    await expect(host.steerQueuedTurn(owner, request)).rejects.toThrow("RPC timeout");
    // A failed steering attempt never bricks the session queue.
    await host.prioritizeTurn(owner, second.turn.id);
    await host.cancelTurn(owner, first.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["second"]);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    await host.attach(owner, { sessionId: "s1" });
    host.kick("s1");
    await vi.waitFor(() => expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["second"]));
    expect(failing).toHaveBeenCalledTimes(1);
    expect(await store.listAll()).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("holds the drain and cancellation while the steering acknowledgement is in flight", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const queued = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "guide" }, context: { requestId: "q" },
    });
    let entered!: () => void;
    let accept!: (result: { accepted: boolean }) => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    (runtime as RuntimePort).steer = () => { entered(); return new Promise((resolve) => { accept = resolve; }); };
    const transfer = host.steerQueuedTurn(owner, { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" });
    await started;
    // The turn ends and the queue is kicked while the acknowledgement is open.
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    host.kick("s1");
    const canceled = expect(host.cancelTurn(owner, queued.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(host.queueEntries("s1")).toHaveLength(1);
    accept({ accepted: true });
    await transfer;
    await canceled;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("keeps a failed durable delete queued and retries only the storage step", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const queued = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "guide" }, context: { requestId: "q" },
    });
    const steers = runtime.steers;
    vi.spyOn(store, "remove").mockRejectedValueOnce(new Error("disk failure"));
    const request = { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" };
    await expect(host.steerQueuedTurn(owner, request)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(host.queueEntries("s1")).toHaveLength(1);
    expect(await store.listAll()).toHaveLength(1);
    await host.steerQueuedTurn(owner, request);
    // The accepted acknowledgement is reused: the input is not steered twice.
    expect(steers).toHaveLength(1);
    expect(await store.listAll()).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("allows local owner steering even after toggling the session permission mode", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s1", summary("s1", "ask"));
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const queued = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "guide after toggle" }, context: { requestId: "q-perm" },
    });
    sessions.summaries.set("s1", summary("s1", "auto"));
    await expect(
      host.steerQueuedTurn(owner, { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" }),
    ).resolves.toEqual({ accepted: true, turnId: "rt_1" });
    expect(runtime.steers).toHaveLength(1);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("keeps input the runtime proved unaccepted, and refuses collaboration and viewer steering", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const queued = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "guide" }, context: { requestId: "q" },
    });
    const steers = runtime.steers;
    (runtime as RuntimePort).steer = vi.fn(async () => {
      throw Object.assign(new Error("stale target"), { steeringRejected: true });
    });
    const request = { sessionId: "s1", queuedTurnId: queued.turn.id, expectedTurnId: "rt_1" };
    await expect(host.steerQueuedTurn(viewer, request)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(host.steerQueuedTurn(owner, { ...request, expectedTurnId: "rt_old" })).rejects.toMatchObject({ code: "CONFLICT" });
    // A proven rejection releases the entry instead of pausing the queue.
    await expect(host.steerQueuedTurn(owner, request)).rejects.toThrow("stale target");
    expect(host.queueEntries("s1")).toHaveLength(1);
    await host.cancelTurn(owner, queued.turn.id);
    const collaboration = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue",
      input: { text: "delivery", sessionMessageId: "delivery-id" },
      context: { requestId: "c" },
    });
    await expect(
      host.steerQueuedTurn(owner, { ...request, queuedTurnId: collaboration.turn.id, expectedTurnId: "rt_1" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(steers).toEqual([]);
    expect(host.queueEntries("s1")).toHaveLength(1);
  });
  it("prioritizes a queued turn, reports queue changes, and respects runtime busy state", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    expect(first.turn.status).toBe("queued");
    expect(runtime.prompts).toHaveLength(0);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, second.turn.id]);

    const moved = await host.prioritizeTurn(owner, second.turn.id);
    expect(moved.queuePosition).toBe(1);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one"]);
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);
    await expect(host.prioritizeTurn(viewer, first.turn.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Promotion is one-way: the Host refuses a second click instead of moving it.
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id]);
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });


  it("reorders plain queued turns and guards the operation like prioritize", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });

    await expect(host.reorderTurn(viewer, third.turn.id, "up")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await host.reorderTurn(owner, first.turn.id, "up")).toEqual({ moved: false });
    expect(await host.reorderTurn(owner, third.turn.id, "up")).toEqual({ moved: true });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["one", "three", "two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, third.turn.id, second.turn.id]);

    // A promoted entry keeps its place at the head of the priority block.
    await host.prioritizeTurn(owner, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);
    expect(host.queueEntries("s1")[0]?.priority).toBe(1);
    expect(await host.reorderTurn(owner, second.turn.id, "down")).toEqual({ moved: false });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    await expect(host.reorderTurn(owner, second.turn.id, "down")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("queues behind a pending contract approval and drains when planning leaves it", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p1", title: "T", question: "?" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "r" } });
    expect(queued.turn.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    host.ingest(envelope("s1", undefined, { type: "planning_state", state: "inactive" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["later"]);
  });
});

describe("AgentHost session lifetime", () => {
  function runTurn(host: AgentHost) {
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));
  }

  it("forgets a deleted session's event log and turns", () => {
    const { host } = build();
    runTurn(host);
    const cursor = host.hub.stream("s1").cursor();
    expect(host.hub.stream("s1").oldestRetained).toBe(1);
    expect(host.getTurn("rt_1").status).toBe("completed");

    host.forgetSession("s1");

    expect(() => host.getTurn("rt_1")).toThrow(/unknown/);
    const stream = host.hub.stream("s1");
    expect(stream.oldestRetained).toBeNull();
    expect(stream.replay(cursor)).toEqual({ status: "resync", reason: "epoch" });
  });

  it("expires an idle session's events once started, until disposed", async () => {
    vi.useFakeTimers();
    try {
      const { host, clock } = build();
      runTurn(host);
      await host.start();
      clock.current += host.limits.replayWindowMs + 1;
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(host.hub.stream("s1").oldestRetained).toBeNull();
      expect(host.hub.stream("s1").lastSequence).toBeGreaterThan(0);
      host.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
