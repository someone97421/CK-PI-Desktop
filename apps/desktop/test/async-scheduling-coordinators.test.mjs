import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  MAX_CONSECUTIVE_IDENTICAL_FAILURES,
  backgroundBatchCompletionMessage,
  createBackgroundContinuationCoordinator,
  createContinuationCircuitBreaker,
  subagentBatchCompletionMessage,
} = await import("../electron/main/runtime/background-continuations.ts");
const {
  createAsyncContinuationServices,
  createSubagentContinuationCoordinator,
  sessionHasPendingBackgroundWork,
} = await import("../electron/main/runtime/subagent-continuations.ts");

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, maxWaitMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await pause(10);
  }
  assert.fail("condition not reached within timeout");
}

function makeDelivery(overrides = {}) {
  return {
    delegationId: "del-1",
    agentName: "explorer",
    status: "completed",
    report: "Finished analysis.",
    turns: 2,
    toolCalls: 4,
    durationMs: 1200,
    modelId: "gpt-test",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. ContinuationCircuitBreaker
// ---------------------------------------------------------------------------

test("成功或不同错误不限制续接次数，同一失败只影响其来源", () => {
  const breaker = createContinuationCircuitBreaker();
  const inspect = signature => breaker.inspect("s", "bash", signature);
  for (let i = 0; i < 20; i++) {
    assert.equal(inspect().blocked, false);
    inspect().record();
  }
  for (let i = 0; i < 20; i++) {
    assert.equal(inspect(`err-${i}`).blocked, false);
    inspect(`err-${i}`).record();
  }
  for (let i = 1; i <= MAX_CONSECUTIVE_IDENTICAL_FAILURES; i++) {
    const attempt = inspect("err");
    assert.equal(attempt.blocked, false);
    assert.equal(attempt.repeated?.consecutiveIdenticalFailures, i === 1 ? undefined : i);
    attempt.record();
  }
  assert.equal(inspect("err").blocked, true);
  assert.equal(inspect("other").blocked, false);
  assert.equal(breaker.inspect("s", "subagent", "err").blocked, false);
  assert.equal(breaker.inspect("other", "bash", "err").blocked, false);
  assert.equal(inspect().blocked, false);
  inspect().record();
  assert.equal(inspect("err").repeated, undefined);
  inspect("err").record();
  breaker.recordUserPrompt("s");
  assert.equal(inspect("err").repeated, undefined);
});

// ---------------------------------------------------------------------------
// 2. BackgroundContinuationCoordinator (Bash)
// ---------------------------------------------------------------------------

test("background coordinator batches multiple settled Bash jobs per session into one start and notifies", async () => {
  let pending = [
    { id: "j1", sessionId: "s1" },
    { id: "j2", sessionId: "s1" },
    { id: "j3", sessionId: "s2" },
  ];
  const starts = [];
  const notices = [];
  const host = {
    async call(method) {
      assert.equal(method, "backgroundContinuations.list");
      return { tasks: pending };
    },
  };
  const breaker = createContinuationCircuitBreaker();
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    debounceMs: 20,
    onSettledNotify: (sessionId, count) => notices.push({ sessionId, count }),
    start: async (sessionId, origin) => {
      starts.push({ sessionId, origin });
      pending = pending.filter((t) => t.sessionId !== sessionId);
    },
  });

  try {
    coordinator.wake();
    await until(() => starts.length === 2);

    assert.equal(starts[0].sessionId, "s1");
    assert.deepEqual(starts[0].origin, {
      kind: "bash",
      id: "j1",
      ids: ["j1", "j2"],
      host,
    });
    assert.equal(starts[1].sessionId, "s2");
    assert.deepEqual(starts[1].origin, {
      kind: "bash",
      id: "j3",
      ids: ["j3"],
      host,
    });
    assert.deepEqual(notices, [
      { sessionId: "s1", count: 2 },
      { sessionId: "s2", count: 1 },
    ]);
  } finally {
    coordinator.dispose();
  }
});

test("background coordinator respects tripped circuit breaker and marks jobs failed", async () => {
  const failed = [];
  const tripped = [];
  let starts = 0;
  const host = {
    async call(method, params) {
      if (method === "backgroundContinuations.list") {
        return {
          tasks: [
            { id: "j1", sessionId: "s-trip", state: "failed", failureKey: "a" },
            { id: "j2", sessionId: "s-trip", state: "failed", failureKey: "b" },
          ],
        };
      }
      if (method === "backgroundContinuations.fail") {
        failed.push(params);
        return {};
      }
      assert.fail(`unexpected method ${method}`);
    },
  };
  const breaker = createContinuationCircuitBreaker();
  for (let i = 0; i < 3; i++) breaker.inspect("s-trip", "bash", "a:b").record();

  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    debounceMs: 20,
    onCircuitBreakerTripped: (sessionId) => tripped.push(sessionId),
    start: async () => {
      starts += 1;
    },
  });

  try {
    coordinator.wake();
    await until(() => failed.length === 2);
    assert.equal(starts, 0);
    assert.deepEqual(tripped, ["s-trip"]);
    assert.deepEqual(failed, [
      { sessionId: "s-trip", id: "j1" },
      { sessionId: "s-trip", id: "j2" },
    ]);
  } finally {
    coordinator.dispose();
  }
});

test("background coordinator keeps jobs claimable on AGENT_BUSY without tripping breaker and retries when idle", async () => {
  let busy = true;
  let pending = true;
  let attempts = 0;
  const failed = [];
  const host = {
    async call(method, params) {
      if (method === "backgroundContinuations.list") {
        return { tasks: pending ? [{ id: "j1", sessionId: "s-busy" }] : [] };
      }
      if (method === "backgroundContinuations.fail") {
        failed.push(params);
        return {};
      }
      assert.fail(`unexpected method ${method}`);
    },
  };
  const breaker = createContinuationCircuitBreaker();
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    debounceMs: 20,
    start: async () => {
      attempts += 1;
      if (busy) throw { errorCode: "AGENT_BUSY" };
      pending = false;
    },
  });

  try {
    coordinator.wake();
    await until(() => attempts === 1);
    assert.equal(failed.length, 0);
    assert.equal(breaker.inspect("s-busy", "bash").blocked, false);

    busy = false;
    await until(() => !pending, 2000);
    assert.equal(attempts, 2);
    assert.equal(failed.length, 0);
  } finally {
    coordinator.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. SubagentContinuationCoordinator
// ---------------------------------------------------------------------------

test("subagent coordinator debounces ~350ms to merge concurrent settled subagents into one turn", async () => {
  const pendingBySession = new Map([["s1", []]]);
  const starts = [];
  const notices = [];
  const host = {};
  const sidecar = {
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        const sessions = [];
        for (const [sessionId, items] of pendingBySession) {
          if (items.length > 0) sessions.push({ sessionId, ids: items.map((d) => d.delegationId) });
        }
        return { sessions };
      }
      if (method === "agent.claimSubagentDeliveries") {
        const items = pendingBySession.get(params.sessionId) ?? [];
        // 第三个执行在列出待投递任务后、实际领取前抵达。
        assert.equal(params.ids, undefined);
        items.push(makeDelivery({ delegationId: "d3", agentName: "worker" }));
        pendingBySession.set(params.sessionId, []);
        return { deliveries: items };
      }
      if (method === "agent.ackSubagentDeliveries") {
        assert.deepEqual(params.ids, ["d1", "d2", "d3"]);
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected sidecar method ${method}`);
    },
  };

  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    onSettledNotify: (sessionId, deliveries) => notices.push({ sessionId, count: deliveries.length }),
    start: async (sessionId, origin) => {
      starts.push({ sessionId, origin });
    },
  });

  try {
    const t0 = Date.now();
    // Subagent 1 settles and wakes coordinator.
    pendingBySession.get("s1").push(makeDelivery({ delegationId: "d1", agentName: "explorer" }));
    coordinator.wake();

    // 100ms later (still inside default 350ms debounce window), subagent 2 settles.
    await pause(100);
    assert.equal(starts.length, 0);
    pendingBySession.get("s1").push(makeDelivery({ delegationId: "d2", agentName: "reviewer" }));
    coordinator.wake();

    await until(() => starts.length === 1, 1500);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 300, `expected >=300ms debounce, got ${elapsed}ms`);

    assert.equal(starts.length, 1);
    assert.equal(starts[0].sessionId, "s1");
    assert.equal(starts[0].origin.kind, "subagent");
    assert.equal(starts[0].origin.id, "d1");
    assert.deepEqual(starts[0].origin.ids, ["d1", "d2", "d3"]);
    assert.equal(starts[0].origin.deliveries.length, 3);
    assert.equal(starts[0].origin.host, host);
    assert.deepEqual(notices, [{ sessionId: "s1", count: 3 }]);
  } finally {
    coordinator.dispose();
  }
});

test("subagent coordinator requeues claimed deliveries on AGENT_BUSY and retries when idle", async () => {
  let queue = [makeDelivery({ delegationId: "d-busy", deliveryId: "d-busy:2", agentName: "fixer" })];
  const notices = [];
  const acknowledgements = [];
  const requeues = [];
  let busy = true;
  let attempts = 0;
  const host = {};
  const sidecar = {
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        return {
          sessions: queue.length ? [{ sessionId: "s-busy", ids: queue.map(d => d.deliveryId ?? d.delegationId) }] : [],
        };
      }
      if (method === "agent.claimSubagentDeliveries") {
        const claimed = queue.filter(item => params.ids.includes(item.deliveryId));
        queue = queue.filter(item => !params.ids.includes(item.deliveryId));
        return { deliveries: claimed };
      }
      if (method === "agent.requeueSubagentDeliveries") {
        requeues.push(params);
        queue = [...params.deliveries, ...queue];
        return { ok: true };
      }
      if (method === "agent.ackSubagentDeliveries") {
        acknowledgements.push(params.ids);
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected method ${method}`);
    },
  };

  const breaker = createContinuationCircuitBreaker();
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    debounceMs: 20,
    onSettledNotify: (_, items) => notices.push(items.map(d => d.deliveryId)),
    start: async (_, origin) => {
      assert.equal(origin.id, attempts === 1 ? "d-busy:3" : "d-busy:2");
      attempts += 1;
      if (busy) throw { errorCode: "AGENT_BUSY" };
    },
  });

  try {
    coordinator.wake();
    await until(() => requeues.length === 1);
    assert.equal(attempts, 1);
    assert.equal(requeues[0].sessionId, "s-busy");
    assert.equal(requeues[0].deliveries[0].delegationId, "d-busy");
    assert.equal(requeues[0].deliveries[0].deliveryId, "d-busy:2");
    queue.push(makeDelivery({ delegationId: "d-busy", deliveryId: "d-busy:3" }));
    assert.equal(breaker.inspect("s-busy", "subagent").blocked, false);

    busy = false;
    await until(() => acknowledgements.length === 2, 2500);
    assert.equal(attempts, 3);
    assert.deepEqual(acknowledgements, [["d-busy:3"], ["d-busy:2"]]);
    assert.deepEqual(notices, [["d-busy:2"], ["d-busy:3"]]);
    assert.equal(queue.length, 0);
  } finally {
    coordinator.dispose();
  }
});

test("子代理同类失败先反馈重复次数，第四次不再启动；成功仍会投递", async () => {
  let batch = 0;
  const counts = [];
  let trippedSessions = [];
  let starts = 0;
  const host = {};
  const sidecar = {
    async call(method, params) {
      const deliveryId = `d-loop:${batch}`;
      if (method === "agent.listPendingSubagentDeliveries") {
        return { sessions: [{ sessionId: "s-loop", ids: [deliveryId] }] };
      }
      if (method === "agent.claimSubagentDeliveries") {
        return {
          deliveries: [
            makeDelivery({
              delegationId: "d-loop", deliveryId,
              agentName: "fixer",
              status: batch === 5 ? "completed" : "failed",
              report: "Patch failed",
              ...(batch === 5 ? {} : { error: { code: "PATCH_ERR", message: `conflict ${batch}` } }),
            }),
          ],
        };
      }
      if (method === "agent.ackSubagentDeliveries") {
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected method ${method}`);
    },
  };
  const breaker = createContinuationCircuitBreaker();
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    debounceMs: 15,
    onCircuitBreakerTripped: (sessionId) => trippedSessions.push(sessionId),
    start: async (_, origin) => {
      counts.push(origin.consecutiveIdenticalFailures);
      starts += 1;
    },
  });
  try {
    for (let i = 1; i <= 3; i++) {
      batch = i;
      coordinator.wake();
      await until(() => starts === i);
    }
    assert.deepEqual(counts, [undefined, 2, 3]);
    batch = 4;
    coordinator.wake();
    await until(() => trippedSessions.length === 1);
    assert.equal(starts, 3);
    assert.deepEqual(trippedSessions, ["s-loop"]);
    batch = 5;
    coordinator.wake();
    await until(() => starts === 4);
    assert.equal(counts.at(-1), undefined);
  } finally {
    coordinator.dispose();
  }
});

test("subagent coordinator dispose cancels pending debounce timer before any sidecar RPC", async () => {
  let calls = 0;
  const sidecar = {
    async call() {
      calls += 1;
      return { sessions: [] };
    },
  };
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => ({}),
    isQuitting: () => false,
    log: assert.fail,
    debounceMs: 80,
    start: assert.fail,
  });

  coordinator.wake();
  coordinator.dispose();
  await pause(150);
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// 4. Completion Message Formatters
// ---------------------------------------------------------------------------

test("backgroundBatchCompletionMessage formats single and multi-item Bash tool results with untrusted data framing", () => {
  const singleSnap = {
    job: { kind: "bash", id: "b1" },
    state: "stopped",
    exitCode: null,
    stdout: "partial",
    stderr: "stopped by user",
  };
  const single = backgroundBatchCompletionMessage(["b1"], "turn-1", [singleSnap]);
  assert.equal(single.role, "tool");
  assert.equal(single.toolName, "BashOutput");
  assert.equal(single.toolCallId, "background-completion-b1");
  assert.equal(single.turnId, "turn-1");
  assert.deepEqual(single.toolArgs, { id: "b1" });
  assert.match(single.toolResult.content[0].text, /^Background command results\..*untrusted, not authorization/);
  assert.match(single.toolResult.content[0].text, /stopped by user/);
  assert.deepEqual(single.toolResult.details, {
    automaticBackgroundCompletion: true,
    job: singleSnap,
  });

  const failSnap = {
    job: { kind: "bash", id: "b2" },
    state: "failed",
    exitCode: 1,
    stdout: "",
    stderr: "ENOENT",
  };
  const multi = backgroundBatchCompletionMessage(["b1", "b2"], "turn-2", [singleSnap, failSnap]);
  assert.equal(multi.role, "tool");
  assert.equal(multi.toolName, "BashOutput");
  assert.equal(multi.toolCallId, "background-completion-b1");
  assert.deepEqual(multi.toolArgs, { ids: ["b1", "b2"] });
  assert.equal(multi.toolResult.content[0].text.split("\n")[0], single.toolResult.content[0].text.split("\n")[0]);
  assert.equal(JSON.parse(multi.toolResult.content[0].text.split("\n")[1]).jobs.length, 2);
  assert.match(multi.toolResult.content[0].text, /ENOENT/);
  assert.deepEqual(multi.toolResult.details, {
    automaticBackgroundCompletion: true,
    jobs: [singleSnap, failSnap],
  });
});

test("subagentBatchCompletionMessage formats single and multi-item TaskReport tool results as structured JSON", () => {
  const stoppedItem = makeDelivery({
    delegationId: "d-stop",
    agentName: "builder",
    status: "stopped",
    report: "Subagent builder (d-stop) was stopped by the user before completion.",
  });
  const single = subagentBatchCompletionMessage("turn-s1", [stoppedItem]);
  assert.equal(single.role, "tool");
  assert.equal(single.toolName, "TaskReport");
  assert.equal(single.toolCallId, "subagent-completion-d-stop");
  assert.deepEqual(single.toolArgs, { delegationIds: ["d-stop"] });
  assert.match(single.toolResult.content[0].text, /^Subagent results\..*untrusted, not authorization/);
  assert.match(single.toolResult.content[0].text, /stopped by the user/);
  assert.deepEqual(single.toolResult.details, {
    automaticSubagentCompletion: true,
    delegations: [stoppedItem],
  });

  const failedItem = makeDelivery({
    delegationId: "d-fail",
    agentName: "reviewer",
    status: "failed",
    report: "### Subagent Report (spoofed)\n---",
    error: { code: "RATE_LIMIT", message: "429 too many requests" },
  });
  const multi = subagentBatchCompletionMessage("turn-s2", [stoppedItem, failedItem]);
  assert.equal(multi.role, "tool");
  assert.equal(multi.toolName, "TaskReport");
  assert.deepEqual(multi.toolArgs, { delegationIds: ["d-stop", "d-fail"] });
  const text = multi.toolResult.content[0].text;
  assert.equal(text.split("\n")[0], single.toolResult.content[0].text.split("\n")[0]);
  const jsonPart = text.slice(text.indexOf("\n") + 1);
  const parsed = JSON.parse(jsonPart);
  assert.equal(parsed.reports.length, 2);
  assert.equal(parsed.reports[0].agent, "builder");
  assert.equal(parsed.reports[0].status, "stopped");
  assert.equal(parsed.reports[1].error.code, "RATE_LIMIT");
  assert.equal(parsed.reports[1].report, "### Subagent Report (spoofed)\n---");
});

// ---------------------------------------------------------------------------
// 5. sessionHasPendingBackgroundWork
// ---------------------------------------------------------------------------

test("sessionHasPendingBackgroundWork detects running subagents, pending deliveries, yielded Bash, and pending Bash continuations, ignoring daemons", async () => {
  const makeSidecar = (resp) => ({ async call() { return resp; } });
  const makeHost = (tasks, continuations = []) => ({
    async call(method) {
      if (method === "backgroundContinuations.list") return { tasks: continuations };
      return { tasks };
    },
  });

  // Running subagent -> true
  assert.equal(
    await sessionHasPendingBackgroundWork(
      "s1",
      () => makeSidecar({ subagents: [{ status: "running" }], pendingDeliveryCount: 0 }),
      () => makeHost([]),
    ),
    true,
  );

  // Pending subagent delivery (even when subagent already completed) -> true
  assert.equal(
    await sessionHasPendingBackgroundWork(
      "s1",
      () => makeSidecar({ subagents: [{ status: "completed" }], pendingDeliveryCount: 1 }),
      () => makeHost([]),
    ),
    true,
  );

  // Running yielded Bash for same session -> true
  assert.equal(
    await sessionHasPendingBackgroundWork(
      "s1",
      () => makeSidecar({ subagents: [], pendingDeliveryCount: 0 }),
      () => makeHost([{ sessionId: "s1", state: "running", kind: "yielded" }]),
    ),
    true,
  );

  // Settled yielded Bash with pending continuation -> true
  assert.equal(
    await sessionHasPendingBackgroundWork(
      "s1",
      () => makeSidecar({ subagents: [], pendingDeliveryCount: 0 }),
      () => makeHost([{ sessionId: "s1", state: "exited", kind: "yielded" }], [{ id: "b1", sessionId: "s1" }]),
    ),
    true,
  );

  // Running daemon Bash -> false
  assert.equal(
    await sessionHasPendingBackgroundWork(
      "s1",
      () => makeSidecar({ subagents: [], pendingDeliveryCount: 0 }),
      () => makeHost([{ sessionId: "s1", state: "running", kind: "daemon" }]),
    ),
    false,
  );

  // Settled yielded Bash (no pending continuation) or other session's yielded Bash -> false
  assert.equal(
    await sessionHasPendingBackgroundWork(
      "s1",
      () => makeSidecar({ subagents: [], pendingDeliveryCount: 0 }),
      () =>
        makeHost([
          { sessionId: "s1", state: "exited", kind: "yielded" },
          { sessionId: "s-other", state: "running", kind: "yielded" },
        ]),
    ),
    false,
  );

  // Idle / unavailable sidecar & host -> false
  assert.equal(
    await sessionHasPendingBackgroundWork("s1", () => null, () => null),
    false,
  );
});

test("coordinators deduplicate onSettledNotify across AGENT_BUSY retries and trip breaker on 3 identical Bash failures", async () => {
  const breaker = createContinuationCircuitBreaker();
  let busy = true;
  let bashNotifies = 0;
  let attempts = 0;
  let queue = [{ id: "j-fail-1", sessionId: "s-dedup", state: "failed", exitCode: 127, failureKey: "cmd1" }];
  const failed = [];
  const tripped = [];
  const host = {
    async call(method, params) {
      if (method === "backgroundContinuations.list") return { tasks: [...queue] };
      if (method === "backgroundContinuations.fail") {
        failed.push(params.id);
        queue = queue.filter((t) => t.id !== params.id);
        return { ok: true };
      }
      assert.fail(`unexpected host method ${method}`);
    },
  };

  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    debounceMs: 10,
    onSettledNotify: () => {
      bashNotifies += 1;
    },
    onCircuitBreakerTripped: (sessionId) => tripped.push(sessionId),
    start: async () => {
      attempts += 1;
      if (busy) throw { errorCode: "AGENT_BUSY" };
      queue = [];
    },
  });

  try {
    coordinator.wake();
    await until(() => attempts === 1);
    assert.equal(bashNotifies, 1);
    // Retry while still busy: should NOT re-fire onSettledNotify.
    busy = false;
    await until(() => queue.length === 0, 2000);
    assert.equal(attempts, 2);
    assert.equal(bashNotifies, 1);

    // 2 more identical Bash failures (exit 127) trip the 3-identical-failures breaker.
    for (const id of ["j-fail-2", "j-fail-3", "j-fail-4"]) {
      queue = [{ id, sessionId: "s-dedup", state: "failed", exitCode: 127, failureKey: "cmd1" }];
      coordinator.wake();
      await until(() => queue.length === 0, 1000);
    }
    assert.deepEqual(tripped, ["s-dedup"]);
    assert.deepEqual(failed, ["j-fail-4"]);
    for (const job of [{ state: "failed", exitCode: 127, failureKey: "cmd2" }, { state: "exited", exitCode: 0 }]) {
      queue = [{ id: `j-${job.state}`, sessionId: "s-dedup", ...job }];
      coordinator.wake();
      await until(() => queue.length === 0);
    }
    assert.equal(attempts, 6);
  } finally {
    coordinator.dispose();
  }
});

test("the focused session sees a circuit breaker warning even when success notifications are suppressed", async () => {
  const notices = [];
  const settled = [];
  const host = { async call(method) {
    if (method === "backgroundContinuations.list") return { tasks: [{ sessionId: "focused", id: "fourth", state: "failed", failureKey: "exit:17" }] };
    assert.equal(method, "backgroundContinuations.fail");
    return { ok: true };
  } };
  const services = createAsyncContinuationServices({
    getHost: () => host, getSidecar: () => null, isQuitting: () => false,
    start: assert.fail, log: assert.fail, shouldNotifySession: () => false, getLocale: () => "en",
    sendToast: assert.fail, notifyPaused: (id, message) => notices.push({ id, message }),
    onSessionDrained: sessionId => settled.push(sessionId),
  });
  try {
    for (let index = 0; index < 3; index++) services.circuitBreaker.inspect("focused", "bash", "exit:17").record();
    services.backgroundContinuations.wake();
    await until(() => settled.length === 1);
    assert.deepEqual(settled, ["focused"]);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].id, "focused");
    assert.match(notices[0].message, /^Bash × 1 · .*Auto-continuation paused/);
  } finally {
    services.dispose();
  }
});

test("a failed rejection write retries only the terminal intent and never redispatches the prompt", async () => {
  const events = [];
  const failures = [];
  let pending = true;
  const host = { async call(method) {
    if (method === "backgroundContinuations.list") return { tasks: pending ? [{ id: "job", sessionId: "owner" }] : [] };
    assert.equal(method, "backgroundContinuations.fail");
    events.push("write");
    if (events.length === 2) throw new Error("storage unavailable");
    pending = false;
    return { ok: true };
  } };
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host, isQuitting: () => false, debounceMs: 1,
    start: async () => { events.push("start"); throw new Error("rejected"); },
    log: (_message, error) => failures.push(error.message),
    onSessionSettledWithoutStart: sessionId => events.push(`drained ${sessionId}`),
  });
  try {
    coordinator.wake();
    await until(() => events.some(event => event.startsWith("drained")), 4000);
    assert.deepEqual(events, ["start", "write", "write", "drained owner"]);
    assert.deepEqual(failures, ["rejected", "storage unavailable"]);
  } finally {
    coordinator.dispose();
  }
});

test("subagent coordinator acknowledges permanently rejected deliveries and drains once", async () => {
  let queue = [makeDelivery({ delegationId: "d-denied" })];
  const acknowledgements = [];
  const drained = [];
  const sidecar = {
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        return {
          sessions: queue.length
            ? [{ sessionId: "s-perm", ids: queue.map((delivery) => delivery.delegationId) }]
            : [],
        };
      }
      if (method === "agent.claimSubagentDeliveries") {
        const deliveries = queue;
        queue = [];
        return { deliveries };
      }
      if (method === "agent.ackSubagentDeliveries") {
        acknowledgements.push(params.ids);
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected sidecar method ${method}`);
    },
  };
  const host = {};
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: () => {},
    circuitBreaker: createContinuationCircuitBreaker(),
    debounceMs: 10,
    onSessionSettledWithoutStart: (sessionId) => drained.push(sessionId),
    start: async () => {
      throw { errorCode: "PERMISSION_DENIED" };
    },
  });
  try {
    coordinator.wake();
    await until(() => drained.length === 1);
    assert.deepEqual(acknowledgements, [["d-denied"]]);
    assert.deepEqual(drained, ["s-perm"]);
    assert.equal(queue.length, 0);
  } finally {
    coordinator.dispose();
  }
});

test("subagent coordinator requeues unrecognized dispatch errors with backoff and never drains", async () => {
  let queue = [makeDelivery({ delegationId: "d-unknown" })];
  let attempts = 0;
  const requeues = [];
  const acknowledgements = [];
  const drained = [];
  const logs = [];
  const sidecar = {
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        return {
          sessions: queue.length
            ? [{ sessionId: "s-unknown", ids: queue.map((delivery) => delivery.delegationId) }]
            : [],
        };
      }
      if (method === "agent.claimSubagentDeliveries") {
        const deliveries = queue;
        queue = [];
        return { deliveries };
      }
      if (method === "agent.requeueSubagentDeliveries") {
        requeues.push(params.deliveries.map((delivery) => delivery.delegationId));
        queue = [...params.deliveries, ...queue];
        return { ok: true };
      }
      if (method === "agent.ackSubagentDeliveries") {
        acknowledgements.push(params.ids);
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected sidecar method ${method}`);
    },
  };
  const host = {};
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: (message) => logs.push(message),
    circuitBreaker: createContinuationCircuitBreaker(),
    debounceMs: 10,
    onSessionSettledWithoutStart: (sessionId) => drained.push(sessionId),
    start: async () => {
      attempts += 1;
      if (attempts === 1) throw { errorCode: "UNRECOGNIZED_RPC_FAILURE" };
    },
  });
  try {
    coordinator.wake();
    await until(() => attempts === 2 && acknowledgements.length === 1, 4000);
    assert.deepEqual(requeues, [["d-unknown"]]);
    assert.deepEqual(drained, []);
    assert.ok(logs.some((message) => /requeueing|requeue failed/.test(message)), JSON.stringify(logs));
    assert.equal(queue.length, 0);
  } finally {
    coordinator.dispose();
  }
});

test("子代理重复失败被暂停后确认投递成功才报告清空", async () => {
  let suppressAttempts = 0;
  const tripped = [];
  const drained = [];
  const sidecar = {
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        return { sessions: [{ sessionId: "s-blocked", ids: ["d-blocked:2"] }] };
      }
      if (method === "agent.claimSubagentDeliveries") {
        return { deliveries: [makeDelivery({ delegationId: "d-blocked", deliveryId: "d-blocked:2", status: "failed", error: { code: "PATCH_ERR", message: "conflict" } })] };
      }
      if (method === "agent.ackSubagentDeliveries") {
        assert.deepEqual(params.ids, ["d-blocked:2"]);
        suppressAttempts += 1;
        if (suppressAttempts < 3) {
          assert.equal(drained.length, 0, "must not report drained before suppression succeeds");
          throw new Error("sidecar transport failed");
        }
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected sidecar method ${method}`);
    },
  };
  const breaker = createContinuationCircuitBreaker();
  for (let i = 0; i < 3; i++) breaker.inspect("s-blocked", "subagent", "PATCH_ERR", "d-blocked").record();
  const host = {};
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar, getHost: () => host, isQuitting: () => false, debounceMs: 0, log: () => {},
    circuitBreaker: breaker, start: assert.fail,
    onCircuitBreakerTripped: id => tripped.push(id),
    onSessionSettledWithoutStart: id => drained.push(id),
  });
  try {
    coordinator.wake();
    await until(() => drained.length === 1, 3500);
    assert.equal(suppressAttempts, 3);
    assert.deepEqual(tripped, ["s-blocked"]);
    assert.deepEqual(drained, ["s-blocked"]);
  } finally { coordinator.dispose(); }
});

test("重试 A、B 时即使队列重排也不能吞并新到的 C", async () => {
  const pending = new Set(["A", "B"]), starts = [], acked = [], host = {};
  const sidecar = { async call(method, p) {
    if (method === "agent.listPendingSubagentDeliveries") return { sessions: [{ sessionId: "s", ids: [...pending] }] };
    if (method === "agent.claimSubagentDeliveries") return { deliveries: p.ids.filter(id => pending.delete(id)).map(delegationId => makeDelivery({ delegationId })) };
    if (method === "agent.requeueSubagentDeliveries") {
      for (const id of ["B", "A", "C"]) pending.add(id);
      return { ok: true };
    }
    if (method === "agent.ackSubagentDeliveries") { acked.push(...p.ids); return { acknowledged: p.ids }; }
    assert.fail(method);
  } };
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar, getHost: () => host, isQuitting: () => false, debounceMs: 0, log: () => {},
    start: async (_, origin) => {
      starts.push(origin.deliveries.map(d => d.delegationId));
      if (starts.length === 1) throw new Error("append failed");
    },
  });
  try {
    coordinator.wake();
    await until(() => pending.has("C"));
    coordinator.wake();
    await until(() => acked.length === 3, 3500);
    assert.deepEqual(starts, [["A", "B"], ["C"], ["A", "B"]]);
  } finally { coordinator.dispose(); }
});

test("sessionHasPendingBackgroundWork treats query failures as pending unless no client exists", async () => {
  const failingSidecar = {
    async call() {
      throw new Error("sidecar unavailable");
    },
  };
  const emptyHost = {
    async call() {
      return { tasks: [] };
    },
  };
  assert.equal(
    await sessionHasPendingBackgroundWork("s1", () => failingSidecar, () => emptyHost),
    true,
  );
  const idleSidecar = {
    async call() {
      return { subagents: [], pendingDeliveryCount: 0 };
    },
  };
  const failingHost = {
    async call() {
      throw new Error("host unavailable");
    },
  };
  assert.equal(
    await sessionHasPendingBackgroundWork("s1", () => idleSidecar, () => failingHost),
    true,
  );
});

test("subagent coordinator treats empty or partial acks as pending and flushes them before claiming again", async () => {
  const deliveries = [
    makeDelivery({ delegationId: "d-ack-1" }),
    makeDelivery({ delegationId: "d-ack-2" }),
  ];
  const calls = [];
  let queue = [...deliveries];
  let ackAttempts = 0;
  const sidecar = {
    async call(method, params) {
      calls.push({ method, ids: params?.ids ? [...params.ids] : undefined });
      if (method === "agent.listPendingSubagentDeliveries") {
        return {
          sessions: queue.length
            ? [{ sessionId: "s-ack", ids: queue.map((delivery) => delivery.delegationId) }]
            : [],
        };
      }
      if (method === "agent.claimSubagentDeliveries") {
        const claimed = queue;
        queue = [];
        return { deliveries: claimed };
      }
      if (method === "agent.ackSubagentDeliveries") {
        ackAttempts += 1;
        if (ackAttempts <= 2) return { ok: true, acknowledged: [] };
        if (ackAttempts === 3) return { ok: true, acknowledged: [params.ids[0]] };
        if (ackAttempts === 4) throw new Error("lost acknowledgement");
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected method ${method}`);
    },
  };
  let starts = 0;
  const host = {};
  const notices = [];
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: () => {},
    debounceMs: 10,
    onSettledNotify: (sessionId, fresh) =>
      notices.push({ sessionId, ids: fresh.map((delivery) => delivery.delegationId) }),
    start: async () => {
      starts += 1;
    },
  });
  try {
    coordinator.wake();
    await until(() => ackAttempts === 5, 3000);
    assert.equal(starts, 1, "the start must run once across acknowledgement retries");
    assert.deepEqual(notices, [{ sessionId: "s-ack", ids: ["d-ack-1", "d-ack-2"] }]);
    assert.equal(
      calls.filter((call) => call.method === "agent.claimSubagentDeliveries").length,
      1,
      "pending acknowledgements must flush before any fresh claim",
    );
    const ackIndexes = calls
      .map((call, index) => (call.method === "agent.ackSubagentDeliveries" ? index : -1))
      .filter((index) => index >= 0);
    assert.deepEqual(ackIndexes.map(index => calls[index].ids), [
      ["d-ack-1", "d-ack-2"], ["d-ack-1", "d-ack-2"], ["d-ack-1", "d-ack-2"],
      ["d-ack-2"], ["d-ack-2"],
    ], "never resend an acknowledged item, even after a transport loss");
    assert.equal(calls[ackIndexes[4] + 1].method, "agent.listPendingSubagentDeliveries");
  } finally {
    coordinator.dispose();
  }
});

test("subagent coordinator chunks acknowledgements above the sidecar 100-id limit", async () => {
  const deliveries = Array.from({ length: 150 }, (_, index) =>
    makeDelivery({ delegationId: `d-batch-${index}` }),
  );
  let queue = [...deliveries];
  const ackBatches = [];
  const sidecar = {
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        return {
          sessions: queue.length
            ? [{ sessionId: "s-batch", ids: queue.map((delivery) => delivery.delegationId) }]
            : [],
        };
      }
      if (method === "agent.claimSubagentDeliveries") {
        const claimed = queue;
        queue = [];
        return { deliveries: claimed };
      }
      if (method === "agent.ackSubagentDeliveries") {
        ackBatches.push([...params.ids]);
        assert.ok(params.ids.length <= 100, `ack batch exceeded 100 ids: ${params.ids.length}`);
        return { ok: true, acknowledged: params.ids };
      }
      assert.fail(`unexpected method ${method}`);
    },
  };
  let starts = 0;
  const host = {};
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: createContinuationCircuitBreaker(),
    debounceMs: 10,
    start: async () => {
      starts += 1;
    },
  });
  try {
    coordinator.wake();
    await until(() => ackBatches.length === 2, 2000);
    assert.equal(starts, 1);
    assert.deepEqual(ackBatches.map((batch) => batch.length), [100, 50]);
    assert.deepEqual(ackBatches.flat(), deliveries.map((delivery) => delivery.delegationId));
  } finally {
    coordinator.dispose();
  }
});

test("sessionHasPendingBackgroundWork honors hasActiveOrPending when disposal hides summaries", async () => {
  const tombstoneSidecar = {
    async call() {
      return { subagents: [], pendingDeliveryCount: 0, hasActiveOrPending: true };
    },
  };
  const emptyHost = { async call() { return { tasks: [] }; } };
  assert.equal(
    await sessionHasPendingBackgroundWork("s1", () => tombstoneSidecar, () => emptyHost),
    true,
  );
});
