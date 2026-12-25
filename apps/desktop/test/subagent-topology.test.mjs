import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  collectDelegationFailures,
  collectDelegationStatuses,
  collectDelegationTimings,
  delegationIsCreating,
  delegationRoster,
  delegationRosterOutcome,
  delegationRosterSummary,
  delegationTimingBounds,
  isDelegationActivityItem,
  lifecycleKindOf,
  backgroundJobRowOf,
  subagentOutcome,
  summarizeSubagentActivity,
} = await import("../src/lib/subagent-topology.ts");

function task(id, toolStatus, resultStatus, timing = {}) {
  const message = {
    id,
    role: "tool",
    content: "",
    createdAt: "2026-08-10T00:00:00.000Z",
    toolName: "Task",
    toolCallId: id,
    toolStatus,
    toolArgs: { agent: "reviewer", description: `Task ${id}` },
    ...(resultStatus
      ? {
          toolResult: {
            details: {
              delegationId: id,
              status: resultStatus,
              ...timing,
            },
          },
        }
      : {}),
  };
  return { kind: "tool", message };
}

function lifecycle(toolName, details) {
  return {
    kind: "tool",
    message: {
      id: toolName,
      role: "tool",
      content: "",
      createdAt: "2026-08-10T00:00:00.000Z",
      toolName,
      toolCallId: toolName,
      toolStatus: "success",
      toolResult: { details },
    },
  };
}

test("用户插话跳过的调用不产生委派、失败计数或续接关系，真实错误保留原因", async () => {
  const { activitySummary } = await import("../src/lib/activity-summary.ts");
  const { delegationChainMaps } = await import("../src/lib/assistant-turns.ts");
  const { isSkippedTool } = await import("../src/lib/tool-display.ts");
  const text = "Skipped because new user input is waiting.";
  const skipped = ["Task", "TaskResume", "Bash", "plugin_example_run"].map(toolName => {
    const item = task(`skip-${toolName}`, "error");
    Object.assign(item.message, { toolName, isError: true, toolArgs: { delegationId: "prior" },
      toolResult: { content: [{ type: "text", text }], details: {} } });
    return item;
  });
  assert.ok(skipped.every(item => isSkippedTool(item.message)));
  assert.equal(skipped.filter(isDelegationActivityItem).length, 0);
  assert.equal(activitySummary(skipped).issues, 0);
  const { cachedActivitySummary } = await import("../src/lib/transcript-activity-summary.ts");
  assert.deepEqual(cachedActivitySummary(skipped).buckets.filter(bucket => bucket.count), [{ id: "skipped", count: 4 }]);
  const prior = task("prior", "success", "completed");
  assert.equal(delegationChainMaps([prior.message, ...skipped.map(item => item.message)]).childOf.size, 0);
  const rejected = task("rejected", "error");
  const error = "A write scope requires a local workspace and local tool execution.";
  rejected.message.toolResult = { content: [{ type: "text", text: error }], details: { error } };
  assert.equal(activitySummary([...skipped, rejected]).issues, 1);
  assert.deepEqual(collectDelegationFailures([rejected]).get("rejected"), { code: "", message: error });
  const echo = { ...skipped[0].message, isError: false, toolStatus: "success" };
  assert.equal(isSkippedTool(echo), false);
  assert.equal(isSkippedTool({ ...skipped[0].message, toolResult: { ...echo.toolResult, details: { error } } }), false);
});

test("同一子代理的召回轮次拥有独立状态、时间和详情定位", async () => {
  const first = task("child", "success", "completed", { executionId: "child", execution: 1, startedAt: 100, completedAt: 200 });
  const second = task("recall-call", "success", "running", { delegationId: "child", executionId: "child:2", execution: 2, startedAt: 300 });
  second.message.toolName = "TaskResume";
  const items = [first, lifecycle("TaskWait", { delegations: [{ delegationId: "child", executionId: "child", status: "completed" }] }), second];
  assert.equal(isDelegationActivityItem(second), true);
  const statuses = collectDelegationStatuses(items, { turnLive: true });
  assert.equal(subagentOutcome(first.message, statuses), "completed");
  assert.equal(subagentOutcome(second.message, statuses), "running");
  assert.deepEqual(summarizeSubagentActivity([first, second], statuses), { total: 1, finished: 0, running: 1, issues: 0, warnings: 0 });
  const timings = collectDelegationTimings(items);
  assert.equal(timings.get("child").completedAt, 200);
  assert.equal(timings.get("child:2").startedAt, 300);
  assert.equal(timings.get("child:2").completedAt, undefined);
  const { delegationIdForMessage } = await import("../src/lib/subagent-panel.ts");
  assert.equal(delegationIdForMessage(first.message), "child");
  assert.equal(delegationIdForMessage(second.message), "child:2");
});

test("detects exact delegation activities without absorbing ordinary tools", () => {
  assert.equal(isDelegationActivityItem(task("one", "running")), true);
  assert.equal(
    isDelegationActivityItem({
      kind: "tool",
      message: { ...task("read", "success").message, toolName: "Read" },
    }),
    false,
  );
  // The lifecycle tools of ADR 0087 drive an existing delegation and must not
  // inflate the topology's subagent counts.
  for (const toolName of ["TaskWait", "TaskList", "TaskStop"]) {
    assert.equal(
      isDelegationActivityItem({
        kind: "tool",
        message: { ...task("lifecycle", "success").message, toolName },
      }),
      false,
      `${toolName} is not a delegation activity item`,
    );
  }
  assert.equal(
    isDelegationActivityItem({
      kind: "thinking",
      message: { ...task("thought", "success").message, role: "assistant" },
    }),
    false,
  );
});

test("prefers the structured delegate outcome over the transport status", () => {
  assert.equal(subagentOutcome(task("running", "running").message), "running");
  assert.equal(
    subagentOutcome(task("done", "success", "completed").message),
    "completed",
  );
  assert.equal(
    subagentOutcome(task("timeout", "success", "timed_out").message),
    "timed_out",
  );
  assert.equal(
    subagentOutcome(task("stop", "success", "aborted").message),
    "aborted",
  );
  assert.equal(
    subagentOutcome(task("stopped", "success", "stopped").message),
    "stopped",
  );
  assert.equal(
    subagentOutcome(task("fail", "success", "failed").message),
    "failed",
  );
  assert.equal(subagentOutcome(task("denied", "denied").message), "denied");
});

// ADR 0253 removed the turn limit and the `truncated` status with it. A row
// persisted by an older build still carries the string, so it must not be read
// as an outcome: the mapper ignores the unknown status and falls back to the
// transport status of the Task row.
test("rejects the legacy `truncated` status instead of mapping it to an outcome", () => {
  assert.equal(
    subagentOutcome(task("legacy", "success", "truncated").message),
    "completed",
  );
  const statuses = collectDelegationStatuses([
    lifecycle("TaskWait", {
      delegations: [
        { delegationId: "legacy", agent: "reviewer", status: "truncated" },
      ],
    }),
  ]);
  assert.equal(statuses.get("legacy"), undefined);
  assert.deepEqual(
    summarizeSubagentActivity([task("legacy", "success", "truncated")]),
    { total: 1, finished: 1, running: 0, issues: 0, warnings: 0 },
  );
});

test("running Task without a result handle is still being created", () => {
  // ADR 0089: the parent `Task` returns its structured handle (delegationId)
  // only at tool_end. A running row with no delegation payload is the window
  // where the delegate runtime is still spawning.
  assert.equal(delegationIsCreating(task("new", "running").message), true);
  // Once the Task result carries a delegationId, the delegate has started.
  assert.equal(
    delegationIsCreating(task("done", "running", "running").message),
    false,
  );
  assert.equal(
    delegationIsCreating(task("settled", "success", "completed").message),
    false,
  );
  // Not running is never treated as creating.
  assert.equal(delegationIsCreating(task("idle", "success").message), false);
});

test("uses delegation lifecycle timestamps instead of the immediate Task duration", () => {
  const timings = collectDelegationTimings([
    task("running", "success", "running", { startedAt: 1_000 }),
    lifecycle("TaskWait", {
      status: "completed",
      delegations: [
        {
          delegationId: "running",
          agent: "reviewer",
          status: "completed",
          startedAt: 1_000,
          completedAt: 4_250,
        },
      ],
    }),
  ]);

  assert.deepEqual(timings.get("running"), {
    startedAt: 1_000,
    completedAt: 4_250,
  });
});

test("reads settled delegation status from a persisted TaskWait result", () => {
  const statuses = collectDelegationStatuses([
    task("running", "success", "running"),
    lifecycle("TaskWait", {
      delegations: [
        {
          delegationId: "running",
          status: "completed",
          startedAt: 1_000,
          completedAt: 4_250,
        },
      ],
    }),
  ]);

  assert.equal(statuses.get("running"), "completed");
  assert.equal(
    subagentOutcome(task("running", "success", "running").message, statuses),
    "completed",
  );
});
test("preserves denied lifecycle outcomes", () => {
  const statuses = collectDelegationStatuses([
    lifecycle("TaskWait", {
      delegations: [
        { delegationId: "denied", agent: "reviewer", status: "denied" },
      ],
    }),
  ]);
  assert.equal(statuses.get("denied"), "denied");
  assert.equal(
    delegationRosterOutcome(delegationRoster({
      toolName: "TaskWait",
      toolResult: {
        details: {
          delegations: [{ delegationId: "denied", agent: "reviewer", status: "denied" }],
        },
      },
    })),
    "denied",
  );
});

test("reads stopped status from TaskStop, including a running snapshot", () => {
  const statuses = collectDelegationStatuses([
    task("d1", "success", "running"),
    lifecycle("TaskStop", {
      stopped: [
        { delegationId: "d1", agent: "explorer", status: "running" },
      ],
    }),
  ]);
  assert.equal(statuses.get("d1"), "stopped");
  assert.equal(
    subagentOutcome(task("d1", "success", "running").message, statuses),
    "stopped",
  );
});

test("unconfirmed live outcomes are neither running nor finished and cannot overwrite a terminal snapshot", () => {
  const lost = task("lost", "success", "running");
  const settled = task("settled", "success", "failed");
  const report = lifecycle("TaskReport", { delegations: [{ delegationId: "found", status: "completed" }] });
  const found = task("found", "success", "running");
  const liveSubagents = new Map(["lost", "settled", "found"].map(delegationId => [delegationId, {
    delegationId, status: "running", issue: "outcome_unconfirmed",
  }]));
  for (const turnLive of [true, false]) {
    const statuses = collectDelegationStatuses([lost, settled, found, report], { turnLive, liveSubagents });
    assert.equal(subagentOutcome(lost.message, statuses), "unconfirmed");
    assert.equal(subagentOutcome(settled.message, statuses), "failed");
    assert.equal(subagentOutcome(found.message, statuses), "completed");
    const summary = summarizeSubagentActivity([lost], statuses);
    assert.equal(summary.running, 0);
    assert.equal(summary.finished, 0);
  }
});

// Issue #161: the status says *that* a delegate failed; the error says why.
// `Task` returns before the delegate settles (ADR 0089), so only the lifecycle
// rows can carry the reason.
test("reads a failed delegation's error from a TaskWait roster entry", () => {
  const failures = collectDelegationFailures([
    task("d1", "success", "running"),
    lifecycle("TaskWait", {
      delegations: [
        {
          delegationId: "d1",
          status: "failed",
          error: { code: "SUBAGENT_FAILED", message: "Provider returned 500." },
        },
      ],
    }),
  ]);

  assert.deepEqual(failures.get("d1"), {
    code: "SUBAGENT_FAILED",
    message: "Provider returned 500.",
  });
});

test("reads a failed delegation's error from TaskStop's `stopped` list", () => {
  const failures = collectDelegationFailures([
    lifecycle("TaskStop", {
      stopped: [
        {
          delegationId: "d9",
          status: "aborted",
          error: {
            code: "DELEGATION_ABORTED",
            message: "Parent turn ended.",
          },
        },
      ],
    }),
  ]);

  assert.deepEqual(failures.get("d9"), {
    code: "DELEGATION_ABORTED",
    message: "Parent turn ended.",
  });
});

test("a code-only refresh preserves a reason only for the matching run and code", () => {
  const first = lifecycle("TaskWait", { delegations: [
    { delegationId: "d1", status: "failed", error: { code: "PROVIDER_ERROR", message: "Original reason" } },
  ] });
  const refresh = (id, code) => lifecycle("TaskList", { delegations: [
    { delegationId: id, status: "failed", errorCode: code },
  ] });
  const same = collectDelegationFailures([first, refresh("d1", "PROVIDER_ERROR"), refresh("d2", "PROVIDER_ERROR")]);
  assert.equal(same.get("d2").message, "");
  assert.equal(collectDelegationFailures([first, refresh("d1", "TIMEOUT")]).get("d1").message, "");
  assert.equal(same.get("d1").message, "Original reason");
});

test("a later lifecycle row replaces an earlier failure for the same delegate", () => {
  const failures = collectDelegationFailures([
    lifecycle("TaskWait", {
      delegations: [
        {
          delegationId: "d1",
          status: "failed",
          error: { code: "PROVIDER_ERROR", message: "first" },
        },
      ],
    }),
    lifecycle("TaskList", {
      delegations: [
        {
          delegationId: "d1",
          status: "failed",
          error: { code: "PROVIDER_ERROR", message: "second" },
        },
      ],
    }),
  ]);

  assert.equal(failures.get("d1").message, "second");
});

test("ignores roster entries that report no error at all", () => {
  const failures = collectDelegationFailures([
    lifecycle("TaskWait", {
      delegations: [
        { delegationId: "ok", status: "completed" },
        { delegationId: "empty", status: "failed", error: {} },
        { delegationId: "blank", status: "failed", error: { message: "   " } },
        { status: "failed", error: { code: "X", message: "no id" } },
      ],
    }),
  ]);

  assert.equal(failures.size, 0);
});

test("a refreshed Task row carries its terminal failure before lifecycle polling", () => {
  const failures = collectDelegationFailures([
    {
      kind: "tool",
      message: {
        ...task("d1", "error", "failed").message,
        toolResult: {
          details: {
            delegationId: "d1",
            status: "failed",
            error: { code: "PROVIDER_ERROR", message: "provider failed" },
          },
        },
      },
    },
  ]);

  assert.deepEqual(failures.get("d1"), { code: "PROVIDER_ERROR", message: "provider failed" });
});

test("a finished turn treats leftover running delegates as aborted", () => {
  const live = collectDelegationStatuses(
    [task("d1", "success", "running")],
    { turnLive: true },
  );
  assert.equal(live.get("d1"), undefined);
  assert.equal(
    subagentOutcome(task("d1", "success", "running").message, live),
    "running",
  );
  const settled = collectDelegationStatuses(
    [task("d1", "success", "running")],
    { turnLive: false },
  );
  assert.equal(settled.get("d1"), "aborted");
  assert.equal(
    subagentOutcome(task("d1", "success", "running").message, settled),
    "aborted",
  );
});

test("summarizes partial fan-out without deduplicating repeated agent names", () => {
  assert.deepEqual(
    summarizeSubagentActivity([
      task("one", "running"),
      task("two", "success", "completed"),
      task("three", "success", "timed_out"),
      task("four", "success", "aborted"),
      task("five", "success", "stopped"),
      task("six", "error", "failed"),
      task("seven", "denied"),
    ]),
    {
      total: 7,
      finished: 6,
      running: 1,
      issues: 2,
      warnings: 3,
    },
  );
  assert.deepEqual(summarizeSubagentActivity([]), {
    total: 0,
    finished: 0,
    running: 0,
    issues: 0,
    warnings: 0,
  });
});

test("a lifecycle row names the subagents it reports on (D268)", () => {
  // Presentation parity with the Task card: the row was called with bare
  // delegation ids, so its own arguments say nothing a reader can use. The
  // roster the runtime returned is what names the subagents.
  const wait = lifecycle("TaskWait", {
    delegations: [
      {
        delegationId: "d1",
        agent: "explorer",
        status: "completed",
        startedAt: 1000,
        completedAt: 4000,
      },
      { delegationId: "d2", agent: "fixer", status: "failed" },
    ],
  });
  assert.equal(lifecycleKindOf(wait.message), "wait");
  const roster = delegationRoster(wait.message);
  assert.deepEqual(roster, [
    {
      delegationId: "d1",
      agentName: "explorer",
      status: "completed",
      durationMs: 3000,
    },
    { delegationId: "d2", agentName: "fixer", status: "failed" },
  ]);
  assert.equal(delegationRosterSummary(roster), "explorer, fixer");
  // A failure in the roster outranks a completed sibling.
  assert.equal(delegationRosterOutcome(roster), "failed");
});

test("background controls describe the command, including pending stops and mixed lists", () => {
  const ref = { kind: "bash", id: "process" };
  const wait = lifecycle("TaskWait", { status: "timeout", job: ref }).message;
  assert.equal(backgroundJobRowOf(wait).command, "Bash");
  const pending = lifecycle("TaskStop", { job: { job: ref, command: "npm test", state: "running", stopRequested: true } }).message;
  assert.deepEqual(backgroundJobRowOf(pending), { kind: "stop", command: "npm test", state: "stopping" });
  const clipped = lifecycle("TaskWait", { job: { job: ref, command: "npm test", commandTruncated: true } }).message;
  assert.equal(backgroundJobRowOf(clipped).command, "npm test…");
  const mixed = lifecycle("TaskList", { delegations: [{ delegationId: "d", agent: "reviewer" }], backgroundJobs: { supported: true, tasks: [ref] } }).message;
  assert.equal(backgroundJobRowOf(mixed).count, 1);
  assert.equal(delegationRosterSummary(delegationRoster(mixed)), "reviewer");
  assert.equal(backgroundJobRowOf(lifecycle("TaskStop", { stopped: [] }).message), null);
  assert.equal(backgroundJobRowOf({ ...wait, toolArgs: { job: ref }, toolResult: undefined, toolStatus: "running" }).command, "Bash");
});

test("a repeated agent is counted, not listed twice", () => {
  const list = lifecycle("TaskList", {
    delegations: [
      { delegationId: "a", agent: "explorer", status: "completed" },
      { delegationId: "b", agent: "explorer", status: "completed" },
      { delegationId: "c", agent: "code-reviewer", status: "running" },
    ],
  });
  const roster = delegationRoster(list.message);
  assert.equal(delegationRosterSummary(roster), "explorer ×2, code-reviewer");
  // Anything still running keeps the whole row reading as running.
  assert.equal(delegationRosterOutcome(roster), "running");
});

test("TaskStop reads its roster from `stopped`, and Task has none", () => {
  const stop = lifecycle("TaskStop", {
    stopped: [{ delegationId: "s1", agent: "test-runner", status: "stopped" }],
  });
  assert.equal(lifecycleKindOf(stop.message), "stop");
  assert.equal(delegationRosterSummary(delegationRoster(stop.message)), "test-runner");
  assert.equal(delegationRosterOutcome(delegationRoster(stop.message)), "stopped");
  const stale = lifecycle("TaskStop", {
    stopped: [{ delegationId: "s2", agent: "explorer", status: "running" }],
  });
  assert.equal(delegationRosterOutcome(delegationRoster(stale.message)), "stopped");
  // The start call is not a lifecycle row: it keeps the topology card.
  const start = task("one", "running");
  assert.equal(lifecycleKindOf(start.message), null);
  assert.deepEqual(delegationRoster(start.message), []);
  assert.equal(delegationRosterSummary([]), "");
  assert.equal(delegationRosterOutcome([]), null);
});

test("topology elapsed bounds follow this card's Task ids, not a later fan-out", () => {
  const first = task("d1", "success", "running", {
    startedAt: 1_000,
  });
  const second = task("d2", "success", "completed", {
    startedAt: 2_000,
    completedAt: 5_000,
  });
  const later = task("d3", "success", "completed", {
    startedAt: 10_000,
    completedAt: 40_000,
  });
  const timings = collectDelegationTimings([first, second, later]);
  const running = delegationTimingBounds([first, second], timings);
  assert.equal(running.startedAt, 1_000);
  assert.equal(running.completedAt, undefined);
  const settled = collectDelegationTimings([
    task("d1", "success", "completed", { startedAt: 1_000, completedAt: 4_000 }),
    second,
  ]);
  assert.deepEqual(
    delegationTimingBounds(
      [
        task("d1", "success", "completed", {
          startedAt: 1_000,
          completedAt: 4_000,
        }),
        second,
      ],
      settled,
    ),
    { startedAt: 1_000, completedAt: 5_000 },
  );
});


test("settled Task snapshots outrank stale lifecycle polling during a parallel fan-out", () => {
  const first = task("first", "success", "completed", { startedAt: 1000, completedAt: 5000 });
  const second = task("second", "success", "running", { startedAt: 1100 });
  const stalePoll = lifecycle("TaskList", { delegations: [
    { delegationId: "first", status: "running", startedAt: 1000 },
    { delegationId: "second", status: "running", startedAt: 1100 },
  ] });
  const items = [first, second, stalePoll];
  const statuses = collectDelegationStatuses(items, { turnLive: true });
  assert.equal(subagentOutcome(first.message, statuses), "completed");
  assert.equal(subagentOutcome(second.message, statuses), "running");
  assert.deepEqual(summarizeSubagentActivity([first, second], statuses), {
    total: 2, finished: 1, running: 1, issues: 0, warnings: 0,
  });
  assert.deepEqual(collectDelegationTimings(items).get("first"), {
    startedAt: 1000, completedAt: 5000,
  });
  // History reconstruction must preserve success, rather than infer abortion.
  assert.equal(collectDelegationStatuses(items, { turnLive: false }).get("first"), "completed");
});

test("原 Task 仍为运行中时，子记录的完成回执结束卡片和计时", () => {
  const item = task("child", "success", "running", { execution: 1, startedAt: 100 });
  item.delegate = { items: [lifecycle("TaskExecution", {
    delegationId: "child", execution: 1, status: "completed", startedAt: 100, completedAt: 200,
  })] };
  const staleList = lifecycle("TaskList", { delegations: [{ delegationId: "child", execution: 1, status: "running" }] });
  for (const turnLive of [true, false]) {
    const statuses = collectDelegationStatuses([item, staleList], { turnLive });
    assert.equal(subagentOutcome(item.message, statuses), "completed");
    assert.deepEqual(summarizeSubagentActivity([item], statuses), { total: 1, finished: 1, running: 0, issues: 0, warnings: 0 });
  }
  const timings = collectDelegationTimings([item, staleList]);
  assert.deepEqual(delegationTimingBounds([item], timings), { startedAt: 100, completedAt: 200 });
});

test("子记录的失败回执提供终态和具体错误", () => {
  const item = task("child", "success", "running");
  const error = { code: "PROVIDER_ERROR", message: "Provider stopped with: MALFORMED_FUNCTION_CALL" };
  item.delegate = { items: [lifecycle("TaskExecution", { delegationId: "child", status: "failed", error })] };
  assert.equal(subagentOutcome(item.message, collectDelegationStatuses([item])), "failed");
  assert.deepEqual(collectDelegationFailures([item]).get("child"), error);
});

test("其他任务和旧执行轮次的回执不能结束当前召回", () => {
  const item = task("recall", "success", "running", { delegationId: "child", execution: 2, startedAt: 300 });
  item.message.toolName = "TaskResume";
  item.delegate = { items: [
    lifecycle("TaskExecution", { delegationId: "child", execution: 1, status: "completed", completedAt: 200 }),
    lifecycle("TaskExecution", { delegationId: "other", execution: 2, status: "failed", completedAt: 400, error: { code: "OTHER" } }),
  ] };
  assert.equal(subagentOutcome(item.message, collectDelegationStatuses([item], { turnLive: true })), "running");
  assert.equal(collectDelegationTimings([item]).get("child:2").completedAt, undefined);
  assert.equal(collectDelegationFailures([item]).size, 0);
});

test("主轮结束不提前终结带执行回执的子任务，停止中等待真实终态", () => {
  const running = task("child", "success", "running", { execution: 1, statusRevision: 2 });
  const pending = lifecycle("TaskStop", { stopped: [], stopPending: [{ delegationId: "child", execution: 1, status: "running" }] });
  const statuses = collectDelegationStatuses([running, pending], { turnLive: false });
  assert.equal(subagentOutcome(running.message, statuses), "running");
  const ended = task("child", "success", "stopped", { execution: 1, statusRevision: 3 });
  assert.equal(subagentOutcome(ended.message, collectDelegationStatuses([ended, pending], { turnLive: false })), "stopped");
});
