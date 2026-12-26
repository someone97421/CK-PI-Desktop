import assert from "node:assert/strict";
import test from "node:test";
import {
  apportionPercentages,
  calculateSessionTimingBreakdown,
  calculateSessionTiming,
  loadEarlierModelResponseDuration,
  loadEarlierSessionTiming,
  sumModelResponseDuration,
  summarizeSessionUsage,
} from "../src/lib/session-timing.ts";

test("session response duration sums top-level model responses only", () => {
  assert.equal(
    sumModelResponseDuration([
      { role: "assistant", responseDurationMs: 1_250 },
      { role: "assistant", responseDurationMs: 2_000, parentToolCallId: "task-1" },
      { role: "assistant", responseDurationMs: 3_000, nestedParentToolCallId: "call-1" },
      { role: "tool", responseDurationMs: 4_000 },
      { role: "assistant", responseDurationMs: Number.NaN },
      { role: "assistant", responseDurationMs: -50 },
    ]),
    1_250,
  );
});

test("session timing uses elapsed wall time and includes the live model request", () => {
  const messages = [
    { role: "assistant", responseDurationMs: 2_500 },
    { role: "assistant", responseDurationMs: 1_500 },
  ];
  const idle = calculateSessionTiming({
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:10.000Z",
    isRunning: false,
    messages,
    now: Date.parse("2026-10-01T00:00:12.000Z"),
  });
  assert.deepEqual(idle, {
    elapsedMs: 10_000,
    modelResponseMs: 4_000,
    modelResponsePercent: 40,
  });

  const running = calculateSessionTiming({
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:10.000Z",
    isRunning: true,
    messages,
    now: Date.parse("2026-10-01T00:00:12.000Z"),
    activeModelRequestStartedAt: Date.parse("2026-10-01T00:00:09.000Z"),
  });
  assert.deepEqual(running, {
    elapsedMs: 12_000,
    modelResponseMs: 7_000,
    modelResponsePercent: 58,
  });

  const streaming = calculateSessionTiming({
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:10.000Z",
    isRunning: true,
    messages: [
      ...messages,
      {
        role: "assistant",
        status: "streaming",
        createdAt: "2026-10-01T00:00:10.000Z",
      },
    ],
    now: Date.parse("2026-10-01T00:00:12.000Z"),
  });
  assert.equal(streaming?.modelResponseMs, 6_000);
  assert.equal(streaming?.modelResponsePercent, 50);
});

test("earlier response durations load through bounded transcript pages", async () => {
  const pages = new Map([
    [2_500, {
      messages: [{ role: "assistant", responseDurationMs: 1_000 }],
      messageStart: 1_500,
      hasMoreBefore: true,
    }],
    [1_500, {
      messages: [{ role: "assistant", responseDurationMs: 2_000 }],
      messageStart: 500,
      hasMoreBefore: true,
    }],
    [500, {
      messages: [{ role: "assistant", responseDurationMs: 3_000 }],
      messageStart: 0,
      hasMoreBefore: false,
    }],
  ]);
  const reads = [];

  const durationMs = await loadEarlierModelResponseDuration(2_500, async (options) => {
    reads.push(options);
    return pages.get(options.messageBefore) ?? null;
  });

  assert.equal(durationMs, 6_000);
  assert.deepEqual(reads.map((read) => read.messageBefore), [2_500, 1_500, 500]);
  assert.ok(reads.every((read) => read.messageLimit === 1_000));
  assert.ok(reads.every((read) => read.contentLimit === 256));
});

test("earlier timing pages fail visibly when their cursor does not advance", async () => {
  await assert.rejects(
    loadEarlierModelResponseDuration(250, async () => ({
      messages: [],
      messageStart: 250,
      hasMoreBefore: true,
    })),
    /did not advance/,
  );
});

test("session timing separates provider wait, streamed response, and overlapping tools", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const at = (offsetMs) => new Date(start + offsetMs).toISOString();

  assert.deepEqual(
    calculateSessionTimingBreakdown({
      elapsedMs: 20_000,
      now: start + 20_000,
      messages: [
        {
          role: "assistant",
          createdAt: at(0),
          providerWaitMs: 1_000,
          modelStreamDurationMs: 2_000,
        },
        {
          role: "assistant",
          createdAt: at(0),
          providerWaitMs: 500,
          modelStreamDurationMs: 1_000,
          parentToolCallId: "delegate-1",
        },
        {
          role: "tool",
          createdAt: at(5_000),
          toolCompletedAt: at(9_000),
          toolDurationMs: 4_000,
        },
        {
          role: "tool",
          createdAt: at(7_000),
          toolCompletedAt: at(11_000),
          toolDurationMs: 4_000,
        },
        {
          role: "tool",
          createdAt: at(5_000),
          toolCompletedAt: at(19_000),
          toolDurationMs: 14_000,
          nestedParentToolCallId: "delegate-1",
        },
      ],
    }),
    {
      networkRequestMs: 1_000,
      networkRequestPercent: 5,
      modelResponseMs: 2_000,
      modelResponsePercent: 10,
      toolCallMs: 6_000,
      toolCallPercent: 30,
      otherMs: 11_000,
      otherPercent: 55,
    },
  );
});

test("session timing uses legacy model durations and live request/stream timers", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const breakdown = calculateSessionTimingBreakdown({
    elapsedMs: 10_000,
    now: start + 10_000,
    activeNetworkRequestStartedAt: start + 8_000,
    messages: [
      {
        role: "assistant",
        createdAt: new Date(start + 7_000).toISOString(),
        status: "streaming",
        providerWaitMs: 250,
        modelStreamDurationMs: 500,
      },
      {
        role: "assistant",
        createdAt: new Date(start).toISOString(),
        responseDurationMs: 1_000,
      },
    ],
  });

  assert.deepEqual(breakdown, {
    networkRequestMs: 2_250,
    networkRequestPercent: 23,
    modelResponseMs: 4_500,
    modelResponsePercent: 45,
    toolCallMs: 0,
    toolCallPercent: 0,
    otherMs: 3_250,
    otherPercent: 32,
  });
});

test("timing shares always cover the whole session and add up to 100", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const at = (offsetMs) => new Date(start + offsetMs).toISOString();
  const breakdown = calculateSessionTimingBreakdown({
    elapsedMs: 10_000,
    now: start + 10_000,
    messages: [
      { role: "assistant", createdAt: at(0), providerWaitMs: 1_000, modelStreamDurationMs: 2_000 },
      { role: "tool", createdAt: at(3_000), toolCompletedAt: at(6_000), toolDurationMs: 3_000 },
    ],
  });
  const percents = [
    breakdown.networkRequestPercent,
    breakdown.modelResponsePercent,
    breakdown.toolCallPercent,
    breakdown.otherPercent,
  ];
  assert.equal(breakdown.otherMs, 4_000);
  assert.equal(percents.reduce((sum, value) => sum + value, 0), 100);
  assert.deepEqual(percents, [10, 20, 30, 40]);

  // Overlapping timers never claim more than the elapsed window; the split
  // still closes at 100 with no other time left over.
  const overlapping = calculateSessionTimingBreakdown({
    elapsedMs: 5_000,
    now: start + 5_000,
    messages: [
      { role: "assistant", createdAt: at(0), providerWaitMs: 3_000, modelStreamDurationMs: 3_000 },
    ],
  });
  assert.equal(overlapping.otherMs, 0);
  assert.deepEqual(
    [
      overlapping.networkRequestPercent,
      overlapping.modelResponsePercent,
      overlapping.toolCallPercent,
      overlapping.otherPercent,
    ],
    [50, 50, 0, 0],
  );

  // A session without any measured activity has no timing signal: the zero
  // placeholder tool row keeps a zero share, but no other-time row and no
  // closed 100% split may be invented for it.
  const empty = calculateSessionTimingBreakdown({
    elapsedMs: 5_000,
    now: start + 5_000,
    messages: [],
  });
  assert.deepEqual(empty, {
    toolCallMs: 0,
    toolCallPercent: 0,
  });
  for (const message of [
    { role: "user", createdAt: at(0) },
    { role: "assistant", createdAt: at(0) },
  ]) {
    const legacy = calculateSessionTimingBreakdown({
      elapsedMs: 5_000,
      now: start + 5_000,
      messages: [message],
    });
    assert.deepEqual(legacy, { toolCallMs: 0, toolCallPercent: 0 });
  }
});

test("percent apportionment closes at 100 or reports no split", () => {
  // Largest remainder: tenths of a percent decide the extra points, ties by
  // row order; the shares always add up to 100.
  assert.deepEqual(apportionPercentages([1_000, 2_000, 3_000, 4_000], 10_000), [10, 20, 30, 40]);
  assert.deepEqual(apportionPercentages([22.5, 45, 0, 32.5], 100), [23, 45, 0, 32]);
  assert.deepEqual(apportionPercentages([1, 1, 1], 3), [34, 33, 33]);
  // Overlapping or over-budget timers scale down to the elapsed window first.
  assert.deepEqual(apportionPercentages([3_000, 3_000, 0], 5_000), [50, 50, 0]);
  assert.deepEqual(apportionPercentages([30, 0, 0], 10), [100, 0, 0]);
  // No elapsed span or no closing weights: no closed split is reported.
  assert.equal(apportionPercentages([1_000], 0), undefined);
  assert.equal(apportionPercentages([1_000], -5), undefined);
  assert.equal(apportionPercentages([], 1_000), undefined);
  assert.equal(apportionPercentages([0, 0, 0], 1_000), undefined);
  assert.equal(apportionPercentages([10], 1_000), undefined);
  assert.equal(apportionPercentages([1, 1, 1], 1_000), undefined);
  assert.equal(apportionPercentages([100, 100], 1_000), undefined);
  assert.equal(apportionPercentages([100], Infinity), undefined);
  assert.equal(apportionPercentages([100], NaN), undefined);
  assert.deepEqual(apportionPercentages([NaN, 1_000], 1_000), [0, 100]);
  assert.deepEqual(apportionPercentages([-5, 600, 400], 1_000), [0, 60, 40]);
});

test("earlier timing pages include request, response, and tool metadata", async () => {
  const pages = new Map([
    [2_000, {
      messages: [{
        role: "assistant",
        createdAt: "2026-10-01T00:00:00.000Z",
        providerWaitMs: 700,
        modelStreamDurationMs: 1_200,
        usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125, operationId: "one" },
      }],
      messageStart: 1_000,
      hasMoreBefore: true,
    }],
    [1_000, {
      messages: [{
        role: "tool",
        createdAt: "2026-10-01T00:00:01.000Z",
        toolCompletedAt: "2026-10-01T00:00:03.000Z",
        toolDurationMs: 2_000,
      }],
      messageStart: 0,
      hasMoreBefore: false,
    }],
  ]);
  const reads = [];

  const totals = await loadEarlierSessionTiming(2_000, async (options) => {
    reads.push(options);
    return pages.get(options.messageBefore) ?? null;
  });

  assert.equal(totals.providerWaitMs, 700);
  assert.equal(summarizeSessionUsage([], totals.usageByTask).totalTokens, 125);
  assert.equal(totals.modelResponseMs, 1_200);
  assert.equal(totals.toolMessageCount, 1);
  assert.equal(totals.toolTimingCount, 1);
  assert.deepEqual(totals.toolIntervals, [{
    start: Date.parse("2026-10-01T00:00:01.000Z"),
    end: Date.parse("2026-10-01T00:00:03.000Z"),
  }]);
  assert.deepEqual(reads.map((read) => read.messageBefore), [2_000, 1_000]);
});

test("跨页的回合只计一次，迟到的 MCP 回执归回原回合，不污染历史缓存", async () => {
  const main = { operationId: "main", inputTokens: 80, outputTokens: 20, totalTokens: 100, modelCall: { durationMs: 500 } };
  const task = { id: "first", status: "completed", usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
  const settled = { ...task, usage: { inputTokens: 90, outputTokens: 25, cacheReadTokens: 35, totalTokens: 150 } };
  const history = await loadEarlierSessionTiming(2, async ({ messageBefore }) => ({
    messages: messageBefore === 2 ? [{ role: "assistant", task, usage: main }] : [{ role: "user", task }],
    messageStart: messageBefore - 1, hasMoreBefore: messageBefore > 1,
  }));
  const visible = [
    { role: "assistant", taskId: "second", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } },
    { role: "tool", task: settled, parentToolCallId: "delegate" },
    { role: "assistant", task: settled, usage: main },
    { role: "tool", task },
  ];
  const total = summarizeSessionUsage(visible, history.usageByTask);
  assert.equal(total.totalTokens, 160);
  assert.equal(total.inputTokens, 98);
  assert.equal(total.outputTokens, 27);
  assert.equal(total.cacheReadTokens, 35);
  assert.equal(total.operations[0].modelCall.durationMs, 500);
  assert.deepEqual(summarizeSessionUsage(visible, history.usageByTask), total);
  assert.equal(summarizeSessionUsage([], history.usageByTask).totalTokens, 100);
});

test("没有完整快照时按物理请求去重，子代理只贡献消耗，不参与主模型测速", () => {
  const main = { operationId: "main", inputTokens: 20, outputTokens: 5, totalTokens: 25, modelCall: { durationMs: 500 } };
  const child = { ...main, operationId: "child", modelCall: { durationMs: 100 } };
  const total = summarizeSessionUsage([
    { role: "assistant", turnId: "a", usage: main },
    { role: "assistant", turnId: "a", parentToolCallId: "task", usage: child },
    { role: "assistant", turnId: "b", nestedParentToolCallId: "task", usage: child },
    { role: "assistant", status: "streaming", usage: { ...child, operationId: "partial" } },
    { role: "tool", usage: { ...child, operationId: "estimate" } },
  ]);
  assert.equal(total.totalTokens, 50);
  assert.deepEqual(total.operations.map(op => op.modelCall?.durationMs), [500, undefined]);
  assert.equal(child.modelCall.durationMs, 100);
});
