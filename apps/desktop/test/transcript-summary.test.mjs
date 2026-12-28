import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  assistantTurnContent, assistantTurnMessages, assistantTurnUsage,
  assistantTurnResponseDuration, assistantTurnResponseOutputTokens,
  assistantTurnResponseOutputIsEstimated, assistantTurnTools,
  buildTranscriptEntries,
} = await import("../src/lib/assistant-turns.ts");
const { getAssistantTurnSummary, getRequestSummary, getAssistantTurnContent, messageContentFacts, reuseReferences } = await import("../src/lib/transcript-summary.ts");
const { summarizeModelCalls } = await import("@pi-desktop/shared");
const { processContainsMessage, projectTurnProcess } = await import("../src/lib/turn-process.ts");
const { activitySummary } = await import("../src/lib/activity-summary.ts");
const { cachedActivitySummary, countProcessSteps, activityTimingInputs } = await import("../src/lib/transcript-activity-summary.ts");
const { collectDelegationStatuses, collectDelegationTimings, delegationTimingBounds } = await import("../src/lib/subagent-topology.ts");
const { reconcileRenderBlocks, TRANSCRIPT_RENDER_BLOCK_SIZE } = await import("../src/features/chat/transcript/render-blocks.ts");

const message = (id, content, extra = {}) => ({
  id, role: "assistant", content, createdAt: "2026-09-17T00:00:00.000Z", ...extra,
});
const entry = (messages) => ({ kind: "assistant-turn", id: "turn", parts: messages.map((message) => ({ kind: "message", message })) });

const commentarySignature = JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" });
const textBlock = (text, signature) => ({ type: "text", length: text.length, signature });

test("压缩记录跟随任务状态展示，隐藏锚点与同一条消息上的多次压缩都不丢失", () => {
  const marks = ["hidden", "reply", "reply"].map((throughMessageId, index) => ({
    id: `cp-${index}`, throughMessageId, generation: index + 1, summarized: true, summary: `摘要${index}`,
  }));
  for (const status of ["running", "completed", "aborted", "failed"]) {
    const task = { id: "task", status, finalMessageId: "reply" };
    const { entries } = buildTranscriptEntries([
      message("user", "问题", { role: "user", task }),
      message("hidden", "", { role: "system", modelSystem: {}, taskId: task.id }),
      message("reply", "回答", { status: "complete", taskId: task.id }),
    ], marks);
    const turn = entries.find(item => item.kind === "assistant-turn");
    const { process, responses } = projectTurnProcess(turn);
    const [shown, hidden] = status === "running" ? [process, responses] : [responses, process];
    assert.deepEqual(shown.filter(part => part.kind === "compaction").map(part => part.mark), marks);
    assert.ok(!hidden.some(part => part.kind === "compaction"));
    if (status === "completed") {
      assert.deepEqual(responses.map(part => part.mark?.id ?? part.message.id), ["cp-0", "reply", "cp-1", "cp-2"]);
      assert.equal(getAssistantTurnContent(turn), "回答");
    }
  }
});

test("Responses commentary alone is progress, not thinking, an answer or an action target", () => {
  const content = "Checking the files 🔍.";
  const providerReplay = { version: 1, blocks: [textBlock(content, commentarySignature)] };
  for (const extra of [{ status: "streaming" }, { status: "complete" },
    { status: "error", error: { code: "INTERNAL", message: "Offline" } },
    { status: "complete", outputTruncated: true }]) {
    const row = message("reply", content, { providerReplay, ...extra });
    const [turn] = buildTranscriptEntries([row]).entries;
    const summary = getAssistantTurnSummary(turn);
    assert.deepEqual(summary.process.map((part) => [part.kind, part.message.content]), [["message", content]]);
    assert.ok(processContainsMessage(summary.process, row.id));
    assert.equal(countProcessSteps(summary.process), 1);
    assert.deepEqual(summary.responses.map(({ message }) => [message.content, message.error, message.outputTruncated]),
      row.error || row.outputTruncated ? [["", row.error, row.outputTruncated]] : []);
    assert.equal(summary.hasContent, false);
    assert.equal(summary.actionMessage, undefined);
    assert.equal(getAssistantTurnContent(turn), "");
    assert.equal(assistantTurnContent(turn), "");
  }
});

test("signed Responses blocks do not enter the raw reply or duplicate its metrics", () => {
  const intro = message("intro", "Unmarked earlier text.");
  const progress = "Looking up references.";
  const second = "Checking the result.";
  const raw = `**A 🔍${progress} and ${second}B**`;
  const reply = "**A 🔍 and B**";
  const row = message("reply", raw, {
    status: "complete", thinking: "Why", responseDurationMs: 17,
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    providerReplay: { version: 1, blocks: [
      textBlock("**A 🔍"), textBlock(progress, commentarySignature),
      { type: "thinking", length: 3, signature: commentarySignature },
      textBlock(" and ", "opaque-provider-signature"), textBlock(second, commentarySignature),
      textBlock("B**", JSON.stringify({ v: 1, id: "msg_final", phase: "final_answer" })),
    ] },
  });
  const [turn] = buildTranscriptEntries([intro, row]).entries;
  const { process, responses } = projectTurnProcess(turn);
  assert.deepEqual(process.filter((part) => part.kind === "message").map((part) => part.message.content), [intro.content, progress, second]);
  assert.deepEqual(responses.map((part) => part.message.content), [reply]);
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.activityItems.map((item) => item.kind), ["thinking"]);
  assert.equal(summary.actionMessage.id, row.id);
  assert.equal(summary.actionMessage.content, reply);
  assert.deepEqual(summary.usage, row.usage);
  assert.equal(summary.responseDurationMs, 17);
  assert.equal(summary.responseOutputTokens, 2);
  assert.equal(getAssistantTurnContent(turn), `${intro.content}\n\n${reply}`);
  assert.equal(assistantTurnContent(turn), `${intro.content}\n\n${reply}`);
  assert.equal(row.content, raw);
});

test("unknown signatures and unusable Responses replay offsets leave the original row intact", () => {
  const content = "Checking. Answer.";
  const marked = textBlock("Checking.", commentarySignature);
  const rest = textBlock(" Answer.");
  const invalidBlocks = [
    null, [marked], [marked, { ...rest, length: rest.length + 1 }],
    [marked, null, rest], [marked, { type: "unknown", length: 0 }, rest],
    [marked, { ...rest, length: -1 }], [marked, { ...rest, length: 1.5 }],
    [marked, { ...rest, length: String(rest.length) }],
    [marked, { type: "thinking" }, rest], [marked, { ...rest, signature: 42 }],
  ];
  const replays = [
    undefined, { version: 2, blocks: [marked, rest] },
    ...invalidBlocks.map((blocks) => ({ version: 1, blocks })),
    ...[undefined, "msg_legacy", "{", '{"v":2,"id":"m","phase":"commentary"}', '{"v":1,"phase":"commentary"}']
      .map((signature) => ({ version: 1, blocks: [textBlock(content, signature)] })),
  ];
  for (const providerReplay of replays) {
    const row = message("reply", content, { providerReplay });
    const turn = entry([row]);
    const summary = getAssistantTurnSummary(turn);
    assert.deepEqual(summary.process, []);
    assert.equal(summary.responses[0].message, row);
    assert.equal(summary.actionMessage, row);
    assert.equal(getAssistantTurnContent(turn), content);
  }
});

test("tail text updates do not read historical assistant content", () => {
  let reads = 0;
  const old = Array.from({ length: 1024 }, (_, index) => ({
    ...message(`old-${index}`, ""),
    get content() { reads += 1; return `progress ${index}`; },
  }));
  const first = entry([...old, message("tail", "a", { status: "streaming" })]);
  getAssistantTurnSummary(first);
  reads = 0;
  const second = { ...first, parts: [...first.parts.slice(0, -1), { kind: "message", message: message("tail", "ab", { status: "streaming" }) }] };
  assert.equal(getAssistantTurnSummary(second).hasContent, true);
  assert.equal(reads, 0);
  assert.equal(getAssistantTurnContent(second), [...old.map((_, index) => `progress ${index}`), "ab"].join("\n\n"));
  assert.equal(reads, 0, "copy uses cached per-message text");
});

test("任务优先使用已保存的分模型用量和总量，不用当前窗口的部分消息覆盖", () => {
  const usageByModel = [
    { modelId: "main", inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    { modelId: "worker", inputTokens: 4, outputTokens: 1, totalTokens: 5 },
  ];
  const usage = { inputTokens: 16, outputTokens: 4, totalTokens: 20 };
  const task = { id: "t", status: "completed", usage, usageByModel };
  const partial = message("tail", "回答", { modelId: "other", usage: usageByModel[1] });
  const turn = { ...entry([partial]), sourceMessages: [partial], task };
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage, usage);
  assert.equal(summary.usageByModel, usageByModel);
  const modelsOnly = getAssistantTurnSummary({ ...turn, task: { ...task, usage: undefined } });
  assert.deepEqual(modelsOnly.usage, usage);
  const operations = usageByModel.map(row => ({ ...row, operationId: row.modelId }));
  const ledgerOnly = getAssistantTurnSummary({ ...turn, task: {
    ...task, usageByModel: undefined, usage: { ...usage, aggregation: "aggregate", operations },
  } });
  assert.deepEqual(ledgerOnly.usageByModel, usageByModel);
});

test("同模型按实际调用去重档位，历史分段合并不丢失档位或重复计量", () => {
  const unit = { inputTokens: 4, outputTokens: 1, totalTokens: 5 };
  const operations = ["high", "medium", "high", "off"].map((thinkingLevel, i) => ({
    ...unit, operationId: String(i), modelId: i === 3 ? "summary" : "main", thinkingLevel,
  }));
  const first = { ...entry([]), task: { id: "a", status: "completed", usage: {
    inputTokens: 16, outputTokens: 4, totalTokens: 20, aggregation: "aggregate", operations,
  } } };
  const rows = getAssistantTurnSummary(first).usageByModel;
  assert.deepEqual(rows.map(row => [row.modelId, row.thinkingLevels]), [["main", ["high", "medium"]], ["summary", ["off"]]]);
  const resumed = getRequestSummary({ ...entry([]), earlierSegments: [first], task: {
    id: "b", status: "completed", usageByModel: [{ ...unit, modelId: "main", thinkingLevels: ["medium", "low"] }],
  } });
  assert.deepEqual(resumed.usageByModel[0].thinkingLevels, ["high", "medium", "low"]);
  assert.equal(resumed.usageByModel[0].totalTokens, 20);
  assert.equal(resumed.usage.totalTokens, 25);
});

test("MCP 用量根据同一请求的完整委派标识显示思考级别，不改变模型小计", () => {
  const id = "mcp:example/gemini-4-neon";
  const usage = { inputTokens: 4, outputTokens: 1, totalTokens: 5 };
  const usageByModel = [id, "mcp:other/gemini-4-neon", "gemini-4-neon"].map(modelId => ({ modelId, ...usage }));
  const task = { id: "t", status: "completed", usageByModel };
  const items = ["medium", "medium", "high", "omit"].map((thinkingLevel, i) => ({
    kind: "tool", message: message(`tool${i}`, "", { role: "tool", toolName: "Task",
      toolResult: { details: { modelId: id, thinkingLevel } } }),
  }));
  const summary = getAssistantTurnSummary({ ...entry([]), task, parts: [{ kind: "activity", items }] });
  assert.deepEqual(summary.usageByModel, [{ ...usageByModel[0], thinkingLevels: ["medium", "high"] }, ...usageByModel.slice(1)]);
  assert.equal(summary.usage.totalTokens, 15);
  assert.equal(usageByModel[0].thinkingLevels, undefined);
});

test("旧任务仅回退汇总本轮已加载的主模型和子代理，同一请求只计一次", () => {
  const task = { id: "t", status: "completed" };
  const usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
  const main = message("main", "回答", { taskId: "t", usage, modelId: "alias", responseModelId: "actual" });
  const child = message("child", "子代理", { taskId: "t", parentToolCallId: "call", modelId: "child",
    providerId: "mcp:example", usage: { ...usage, operationId: "worker-request" } });
  const sourceMessages = [main, child, { ...child, id: "echo" }, { ...main, id: "live", status: "streaming" }];
  const turn = { ...entry([main]), task, sourceMessages };
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage.totalTokens, 14);
  assert.deepEqual(summary.usageByModel.map(row => row.modelId), ["actual", "mcp:example/child"]);
  const saved = { inputTokens: 10, outputTokens: 8, totalTokens: 18 };
  const historical = getAssistantTurnSummary({ ...turn, task: { ...task, usage: saved } });
  assert.equal(historical.usage, saved);
  assert.deepEqual(historical.usageByModel, summary.usageByModel);
});

test("非任务轮保留新旧模型混合用量，无用户消息分隔的后台续跑单独统计", () => {
  const usage = { inputTokens: 3, outputTokens: 1, totalTokens: 4 };
  const { entries } = buildTranscriptEntries([
    message("old", "第一步", { turnId: "one", modelId: "old", usage }),
    message("new", "第二步", { turnId: "one", usage: { ...usage, operationId: "b", modelId: "new" } }),
    message("report", "回报", { turnId: "two", role: "tool", toolName: "TaskReport", toolCallId: "report",
      toolResult: { automaticSubagentCompletion: true } }),
    message("next", "续跑", { turnId: "two", usage: { ...usage, operationId: "c", modelId: "next" } }),
  ]);
  assert.equal(entries.length, 2);
  const [first, next] = entries.map(getAssistantTurnSummary);
  assert.equal(first.usage.totalTokens, 8);
  assert.deepEqual(first.usageByModel.map(row => row.modelId).sort(), ["new", "old"]);
  assert.equal(next.usage.totalTokens, 4);
  assert.deepEqual(next.usageByModel.map(row => row.modelId), ["next"]);
});

test("thinking-only intermediate replies keep their usage in the turn totals", () => {
  const call = (reason, outputTokens) => ({
    operationId: `op-${outputTokens}`,
    aggregation: "operation",
    inputTokens: 10,
    outputTokens,
    totalTokens: 10 + outputTokens,
    modelCall: { durationMs: 1000, firstTokenMs: 100, stopReason: reason },
  });
  const { entries } = buildTranscriptEntries([
    message("user", "Investigate", { role: "user" }),
    message("step-1", "", { thinking: "Look first", usage: call("toolUse", 1), status: "complete", responseDurationMs: 1000, responseOutputTokens: 1 }),
    message("call-1", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("step-2", "", { thinking: "Look again", usage: call("toolUse", 2), status: "complete", responseDurationMs: 1000, responseOutputTokens: 2 }),
    message("call-2", "", { role: "tool", toolName: "Read", toolCallId: "c2" }),
    message("answer", "Done", { usage: call("stop", 3), status: "complete", responseDurationMs: 1000, responseOutputTokens: 3 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  // Only the answer has prose; the two reasoning-only steps are activity rows.
  assert.deepEqual(summary.messages.map((row) => row.id), ["answer"]);
  assert.equal(summary.usage?.outputTokens, 6);
  assert.equal(summary.usage?.inputTokens, 30);
  assert.equal(summary.responseOutputTokens, 6);
  assert.equal(summary.responseDurationMs, 3000);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 6);
  assert.equal(assistantTurnResponseOutputTokens(turn), 6);
  assert.equal(assistantTurnResponseDuration(turn), 3000);
  const calls = summarizeModelCalls(summary.usage);
  assert.equal(calls?.count, 3);
  assert.equal(calls?.complete, true);
  assert.deepEqual(Object.fromEntries(calls.reasons), { toolUse: 2, stop: 1 });
  assert.equal(calls.latency?.count, 3);
  assert.equal(calls.latency?.earliest, 100);
  assert.equal(summary.metaMessage?.id, "answer");
});

test("one assistant message spanning thinking and prose is counted once", () => {
  const usage = { operationId: "op-1", aggregation: "operation", inputTokens: 4, outputTokens: 5, totalTokens: 9 };
  const { entries } = buildTranscriptEntries([
    message("user", "Answer", { role: "user" }),
    message("reply", "Written", { thinking: "Reasoned", usage, status: "complete" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 5);
  assert.equal(summary.responseOutputTokens, 5);
});

test("a turn with only reasoning rows still exposes its turn meta", () => {
  const usage = {
    operationId: "op-only",
    aggregation: "operation",
    inputTokens: 3,
    outputTokens: 4,
    totalTokens: 7,
    modelCall: { durationMs: 500, firstTokenMs: 120, stopReason: "stop" },
  };
  const { entries } = buildTranscriptEntries([
    message("user", "Think it over", { role: "user" }),
    message("think-only", "", { thinking: "Reasoning", usage, modelId: "model-a", status: "complete" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages, []);
  assert.equal(summary.metaMessage?.id, "think-only");
  assert.equal(summary.latestUsageMessage?.id, "think-only");
  assert.equal(summary.usage?.outputTokens, 4);
});

test("filtered placeholder-thinking replies still count in turn usage and timing (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const call = (id, reason, outputTokens, durationMs) => ({
    operationId: id,
    aggregation: "operation",
    inputTokens: 100,
    outputTokens,
    totalTokens: 100 + outputTokens,
    modelCall: { durationMs, firstTokenMs: 100, stopReason: reason },
  });
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Investigate", { role: "user" }),
    message("hidden-1", "", {
      thinking: placeholder,
      modelId: "model-a",
      usage: call("op-1", "toolUse", 331, 1234),
      responseDurationMs: 1234,
      status: "complete",
    }),
    message("call-1", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("hidden-2", "", {
      thinking: placeholder,
      modelId: "model-a",
      usage: call("op-2", "toolUse", 169, 766),
      responseDurationMs: 766,
      status: "complete",
    }),
    message("call-2", "", { role: "tool", toolName: "Edit", toolCallId: "c2" }),
    message("answer", "Done", {
      modelId: "model-b",
      usage: call("op-3", "stop", 50, 500),
      responseDurationMs: 500,
      status: "complete",
    }),
  ]);
  assert.deepEqual(visible.map((row) => row.id), ["user", "call-1", "call-2", "answer"]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.ok(turn);
  assert.equal(JSON.stringify(turn.parts).includes("hidden-1"), false);
  assert.equal(JSON.stringify(turn.parts).includes("hidden-2"), false);
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages.map((row) => row.id), ["answer"]);
  assert.equal(summary.usage?.outputTokens, 550);
  assert.equal(summary.usage?.inputTokens, 300);
  assert.equal(summary.responseOutputTokens, 550);
  assert.equal(summary.responseDurationMs, 2500);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 550);
  assert.equal(assistantTurnResponseOutputTokens(turn), 550);
  assert.equal(assistantTurnResponseDuration(turn), 2500);
  const calls = summarizeModelCalls(summary.usage);
  assert.equal(calls?.count, 3);
  assert.deepEqual(Object.fromEntries(calls.reasons), { toolUse: 2, stop: 1 });
  assert.equal(summary.metaMessage?.id, "answer");
  assert.equal(summary.latestUsageMessage?.id, "answer");
});

test("a turn with only filtered placeholder-thinking replies exposes turn meta and usage (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const usage = {
    operationId: "op-hidden-only",
    aggregation: "operation",
    inputTokens: 40,
    outputTokens: 331,
    totalTokens: 371,
    modelCall: { durationMs: 1234, firstTokenMs: 200, stopReason: "stop" },
  };
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Run silently", { role: "user" }),
    message("hidden-only", "", {
      thinking: placeholder,
      modelId: "deepseek-v4.1-flash",
      usage,
      responseDurationMs: 1234,
      status: "complete",
    }),
  ]);
  assert.deepEqual(visible.map((row) => row.id), ["user"]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.ok(turn);
  assert.deepEqual(turn.parts, []);
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.metaMessage?.id, "hidden-only");
  assert.equal(summary.latestUsageMessage?.id, "hidden-only");
  assert.equal(summary.usage?.outputTokens, 331);
  assert.equal(summary.responseDurationMs, 1234);
  assert.equal(summary.responseOutputTokens, 331);
});

test("empty placeholder replies without usage or timing stay omitted (#2999)", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Hello", { role: "user" }),
    message("stub", "", {
      thinking: "[reasoning not retained for this turn]",
      modelId: "deepseek-v4.1-flash",
      status: "streaming",
    }),
  ]);
  assert.deepEqual(visible.map((row) => row.id), ["user"]);
  assert.equal(entries.filter((candidate) => candidate.kind === "assistant-turn").length, 0);
});

test("hidden replies preserve stream order for latest meta, gate streaming, and exclude nested rows (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const usage = (id, outputTokens) => ({
    operationId: id,
    aggregation: "operation",
    inputTokens: 10,
    outputTokens,
    totalTokens: 10 + outputTokens,
  });
  const { entries } = buildTranscriptEntries([
    message("user", "Work", { role: "user" }),
    message("answer", "First", {
      modelId: "model-first",
      usage: usage("op-1", 10),
      responseDurationMs: 400,
      status: "complete",
    }),
    message("tool", "", { role: "tool", toolName: "Read", toolCallId: "t1" }),
    message("hidden-child", "", {
      thinking: placeholder,
      parentToolCallId: "t1",
      usage: usage("op-child", 999),
      responseDurationMs: 9999,
      status: "complete",
    }),
    message("hidden-nested", "", {
      thinking: placeholder,
      nestedParentToolCallId: "t1",
      usage: usage("op-nested", 888),
      responseDurationMs: 8888,
      status: "complete",
    }),
    message("hidden-trailing", "", {
      thinking: placeholder,
      modelId: "model-last",
      usage: usage("op-2", 25),
      responseDurationMs: 600,
      status: "complete",
    }),
    message("hidden-streaming", "", {
      thinking: placeholder,
      usage: usage("op-live", 777),
      responseDurationMs: 7777,
      status: "streaming",
    }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.ok(turn);
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 35);
  assert.equal(summary.responseDurationMs, 1000);
  assert.equal(summary.responseOutputTokens, 35);
  assert.equal(summary.streaming, true);
  assert.equal(summary.metaMessage?.id, "hidden-streaming");
  assert.equal(summary.latestUsageMessage?.id, "hidden-streaming");
  // When only settled hidden rows exist, the trailing hidden row is the latest meta.
  const settledOnly = buildTranscriptEntries([
    message("user", "Work", { role: "user" }),
    message("answer", "First", { modelId: "model-first", usage: usage("op-1", 10), status: "complete" }),
    message("tool", "", { role: "tool", toolName: "Read", toolCallId: "t1" }),
    message("hidden-trailing", "", {
      thinking: placeholder,
      modelId: "model-last",
      usage: usage("op-2", 25),
      status: "complete",
    }),
  ]).entries.find((candidate) => candidate.kind === "assistant-turn");
  const settledSummary = getAssistantTurnSummary(settledOnly);
  assert.equal(settledSummary.metaMessage?.id, "hidden-trailing");
  assert.equal(settledSummary.latestUsageMessage?.id, "hidden-trailing");
  // Summary cache invalidates when modelMessages changes even if parts stays identical.
  const updatedHidden = {
    ...settledOnly.modelMessages[1],
    usage: usage("op-2", 40),
  };
  const updatedTurn = {
    ...settledOnly,
    modelMessages: [settledOnly.modelMessages[0], updatedHidden],
  };
  assert.equal(getAssistantTurnSummary({ ...settledOnly }), settledSummary);
  assert.equal(getAssistantTurnSummary(updatedTurn).usage?.outputTokens, 50);
  assert.equal(getAssistantTurnSummary(settledOnly).usage?.outputTokens, 35);
});

test("hosted search rounds count one message once and tool rows stay out of turn usage", () => {
  const usage = { operationId: "op-search", aggregation: "operation", inputTokens: 5, outputTokens: 6, totalTokens: 11 };
  const toolUsage = { operationId: "op-tool", aggregation: "operation", inputTokens: 900, outputTokens: 900, totalTokens: 1800 };
  const { entries } = buildTranscriptEntries([
    message("user", "Search", { role: "user" }),
    message("search", "", {
      hostedSearch: { rounds: [{ id: "a", status: "completed" }, { id: "b", status: "completed" }] },
      usage, responseDurationMs: 400, status: "complete",
    }),
    message("tool", "", { role: "tool", toolName: "Bash", toolCallId: "t1", usage: toolUsage }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.activityItems.filter((item) => item.kind === "hostedSearch").length, 2);
  assert.equal(summary.usage?.outputTokens, 6);
  assert.equal(summary.usage?.inputTokens, 5);
  assert.equal(summary.responseOutputTokens, 6);
  assert.equal(summary.responseDurationMs, 400);
});

test("streaming reasoning-only rows stay out of the settled usage totals", () => {
  const settled = { operationId: "op-done", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const live = { operationId: "op-live", aggregation: "operation", inputTokens: 7, outputTokens: 8, totalTokens: 15 };
  const { entries } = buildTranscriptEntries([
    message("user", "Answer", { role: "user" }),
    message("answer", "Done", { usage: settled, status: "complete", responseDurationMs: 1_000, responseOutputTokens: 3 }),
    message("live", "", { thinking: "Still reasoning", usage: live, status: "streaming", responseDurationMs: 5_000, responseOutputTokens: 8 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 3);
  assert.equal(summary.responseOutputTokens, 3);
  assert.equal(summary.responseDurationMs, 1_000);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 3);
  assert.equal(assistantTurnResponseOutputTokens(turn), 3);
  assert.equal(assistantTurnResponseDuration(turn), 1_000);
});

test("an activity-only streaming reply marks the turn as streaming", () => {
  const usage = { operationId: "op-live", aggregation: "operation", inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  const { entries } = buildTranscriptEntries([
    message("user", "Go", { role: "user" }),
    message("live", "", { thinking: "Still reasoning", usage, status: "streaming" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages, []);
  assert.equal(summary.streaming, true);
  assert.equal(summary.hasError, false);
});

test("an activity-only errored item marks the turn as errored", () => {
  const errored = message("failed", "", {
    thinking: "Tried", status: "error", error: { code: "INTERNAL", message: "offline" },
  });
  const turn = {
    kind: "assistant-turn",
    id: "turn",
    parts: [{ kind: "activity", items: [{ kind: "thinking", message: errored }] }],
  };
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages, []);
  assert.equal(summary.hasError, true);
});

test("a settled aborted reasoning-only row still counts in the turn totals", () => {
  const usage = { operationId: "op-aborted", aggregation: "operation", inputTokens: 2, outputTokens: 2, totalTokens: 4 };
  const { entries } = buildTranscriptEntries([
    message("user", "Stop midway", { role: "user" }),
    message("stopped", "", { thinking: "Cut short", usage, status: "aborted", responseDurationMs: 900, responseOutputTokens: 2 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 2);
  assert.equal(summary.responseOutputTokens, 2);
  assert.equal(summary.responseDurationMs, 900);
});

test("a replaced copy of the same message id is counted once", () => {
  const usage = { operationId: "op-same", aggregation: "operation", inputTokens: 4, outputTokens: 5, totalTokens: 9 };
  const original = message("same", "", { thinking: "Reasoned", usage, status: "complete", responseDurationMs: 700, responseOutputTokens: 5 });
  const turn = {
    kind: "assistant-turn",
    id: "turn",
    parts: [
      { kind: "activity", items: [{ kind: "thinking", message: original }] },
      { kind: "message", message: { ...original } },
    ],
  };
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 5);
  assert.equal(summary.responseOutputTokens, 5);
  assert.equal(summary.responseDurationMs, 700);
  assert.equal(assistantTurnUsage(turn).outputTokens, 5);
});

test("delegate and nested usage stays out of the parent turn totals", () => {
  const parentUsage = { operationId: "op-parent", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const childUsage = { operationId: "op-child", aggregation: "operation", inputTokens: 90, outputTokens: 80, totalTokens: 170 };
  const nestedUsage = { operationId: "op-nested", aggregation: "operation", inputTokens: 40, outputTokens: 30, totalTokens: 70 };
  const turn = {
    kind: "assistant-turn",
    id: "turn",
    parts: [
      {
        kind: "activity",
        items: [{
          kind: "tool",
          message: message("task", "", { role: "tool", toolName: "Task", toolCallId: "t1" }),
          delegate: {
            items: [{
              kind: "answer",
              message: message("child", "delegated", { usage: childUsage, responseDurationMs: 2_000, responseOutputTokens: 80 }),
            }],
          },
        }],
      },
      {
        kind: "activity",
        items: [{ kind: "thinking", message: message("step", "", { thinking: "Reason", usage: parentUsage, responseDurationMs: 500, responseOutputTokens: 3 }) }],
      },
      {
        kind: "activity",
        items: [{
          kind: "thinking",
          message: message("nested-think", "", {
            thinking: "Nested", nestedParentToolCallId: "delegate", usage: nestedUsage, responseDurationMs: 700, responseOutputTokens: 30,
          }),
        }],
      },
      {
        kind: "activity",
        items: [{
          kind: "tool",
          message: message("script", "", { role: "tool", toolName: "codemode", toolCallId: "t2" }),
          nested: [message("nested-reply", "", { usage: nestedUsage })],
        }],
      },
    ],
  };
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 3);
  assert.equal(summary.usage?.inputTokens, 2);
  assert.equal(summary.responseOutputTokens, 3);
  assert.equal(summary.responseDurationMs, 500);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 3);
  assert.equal(assistantTurnResponseDuration(turn), 500);
  assert.equal(assistantTurnResponseOutputTokens(turn), 3);
});

test("cached turn aggregates and process topology match legacy helpers", () => {
  const fixtures = [
    [],
    [message("blank", " \n ")],
    [message("partial", " Part ", { status: "aborted" })],
    [message("a", " A ", { modelId: "model-a", usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7, cacheReadTokens: 0 }, responseDurationMs: 1200 }),
      message("b", " B ", { responseOutputTokens: 8, responseDurationMs: 400 }),
      message("c", " C ", { usage: { inputTokens: 8, outputTokens: 0, totalTokens: 8, cacheWriteTokens: 2, reasoningTokens: 6 }, responseOutputTokens: 9, responseDurationMs: -1 })],
    [message("a", " text ", { responseDurationMs: Infinity, responseOutputTokens: NaN }),
      message("error", "", { error: { code: "INTERNAL", message: "failed" } })],
  ];
  for (const messages of fixtures) {
    const turn = entry(messages);
    const summary = getAssistantTurnSummary(turn);
    assert.equal(getAssistantTurnSummary(turn), summary);
    assert.equal(getAssistantTurnSummary({ ...turn }), summary);
    assert.deepEqual(summary.messages, assistantTurnMessages(turn));
    assert.deepEqual(summary.tools, assistantTurnTools(turn));
    assert.deepEqual(summary.usage, assistantTurnUsage(turn));
    assert.equal(summary.responseDurationMs, assistantTurnResponseDuration(turn));
    assert.equal(summary.responseOutputTokens, assistantTurnResponseOutputTokens(turn));
    assert.equal(summary.responseOutputEstimated, assistantTurnResponseOutputIsEstimated(turn));
    assert.equal(summary.actionMessage, [...messages].reverse().find((m) => m.content.trim()));
    assert.equal(summary.metaMessage, [...messages].reverse().find((m) => m.modelId || m.usage || m.responseDurationMs || m.responseOutputTokens));
    assert.equal(summary.latestUsageMessage, [...messages].reverse().find((m) => m.usage));
    assert.equal(summary.hasError, messages.some((m) => Boolean(m.error)));
    assert.equal(summary.streaming, messages.some((m) => m.status === "streaming"));
    assert.deepEqual({ process: summary.process, responses: summary.responses }, projectTurnProcess(turn));
    assert.equal(getAssistantTurnContent(turn), assistantTurnContent(turn));
  }
});

test("same-id replacements and deferred older snapshots never share mutable facts", () => {
  const first = entry([message("same", "before", { status: "streaming" })]);
  const second = entry([message("same", "after", { status: "complete", responseOutputTokens: 10 })]);
  assert.equal(messageContentFacts(first.parts[0].message).trimmedContent, "before");
  assert.equal(getAssistantTurnContent(first), "before");
  assert.equal(getAssistantTurnContent(second), "after");
  assert.equal(getAssistantTurnSummary(second).streaming, false);
  assert.equal(getAssistantTurnSummary(first).streaming, true);
  assert.equal(getAssistantTurnContent(first), "before");
});

test("giant group summaries never reread historical tool payloads or thinking content", () => {
  let reads = 0;
  const old = Array.from({ length: 1024 }, (_, index) => index % 2 ? {
    kind: "thinking", message: { ...message(`think-${index}`, "", { thinking: "reasoning", status: "streaming" }),
      get content() { reads += 1; return ""; } },
  } : {
    kind: "tool", message: { ...message(`tool-${index}`, "", { role: "tool", toolName: "Bash", toolStatus: "success" }),
      get content() { reads += 1; return ""; },
      get toolResult() { reads += 1; return { details: { exitCode: 0 } }; } },
  });
  const first = [...old, { kind: "thinking", message: message("tail", "", { thinking: "a", status: "streaming" }) }];
  cachedActivitySummary(first);
  countProcessSteps([{ kind: "activity", items: first }]);
  reads = 0;
  const second = [...old, { kind: "thinking", message: message("tail", "", { thinking: "ab", status: "streaming" }) }];
  assert.equal(cachedActivitySummary(second).tools, 512);
  assert.equal(countProcessSteps([{ kind: "activity", items: second }]), 1025);
  assert.equal(reads, 0);
});

test("activity summary and step counts include tool, search and thinking rows", () => {
  const items = [
    { kind: "tool", message: message("bash", "", { toolName: "Bash", toolResult: { details: { exitCode: 1 } } }) },
    { kind: "tool", message: message("denied", "", { toolName: "Read", toolStatus: "denied" }) },
    { kind: "thinking", message: message("think", "", { thinking: "reason", status: "streaming" }) },
    { kind: "thinking", message: message("answer", "answer", { thinking: "reason", status: "streaming" }) },
    { kind: "hostedSearch", message: message("search", ""), round: { id: "r", status: "failed" } },
  ];
  for (const subset of [[], items, items.slice(0, 1), items.slice(2, 4), items.slice(4)]) {
    const cached = cachedActivitySummary(subset);
    const legacy = activitySummary(subset);
    // The cached summary is the production path; the legacy helper still owns
    // the row counts it always reported, and nothing else is shared any more.
    assert.equal(cached.tools, legacy.tools);
    assert.equal(cached.thinking, legacy.thinking);
    const parts = [{ kind: "activity", items: subset }, { kind: "message", message: message("progress", "progress") }];
    assert.equal(countProcessSteps(parts), 1 + subset.length);
  }
});

test("自动回报按实际份数统计，手动查询和后续操作仍计入工具数", () => {
  const tool = (id, toolName, details) => ({
    kind: "tool", message: message(id, "", { role: "tool", toolName, toolResult: { details } }),
  });
  const reports = [
    tool("sub", "TaskReport", { automaticSubagentCompletion: true, delegations: [{}, {}] }),
    tool("single", "BashOutput", { automaticBackgroundCompletion: true, job: {} }),
    tool("batch", "BashOutput", { automaticBackgroundCompletion: true, jobs: [{}, {}] }),
  ];
  assert.equal(cachedActivitySummary(reports).tools, 0);
  const mixed = cachedActivitySummary([
    ...reports, tool("manual", "BashOutput", { job: {} }), tool("read", "Read", {}),
  ]);
  assert.deepEqual(mixed.reports, { subagent: 2, command: 3 });
  assert.equal(mixed.tools, 2);
  assert.equal(mixed.buckets.reduce((sum, bucket) => sum + bucket.count, 0), 2);
});

test("后台命令等待与子代理等待归入不同的活动标题", () => {
  const job = { kind: "bash", id: "pull" };
  const rows = [
    { toolStatus: "running", toolArgs: { job } },
    { toolStatus: "success", toolResult: { details: { job: { job, command: "git pull", state: "exited" } } } },
    { toolStatus: "running", toolArgs: { job: { kind: "delegation", id: "d" } } },
    { toolStatus: "success", toolResult: { details: { delegations: [{ delegationId: "d", status: "completed" }] } } },
  ].map((fields, index) => ({
    kind: "tool",
    message: message(`wait-${index}`, "", { role: "tool", toolName: "TaskWait", ...fields }),
  }));
  assert.deepEqual(
    cachedActivitySummary(rows).buckets.filter((bucket) => bucket.count > 0),
    [{ id: "waitCommand", count: 2 }, { id: "delegate", count: 2 }],
  );
});

test("text and delegate-child changes keep tool inputs stable; cross-part TaskWait status/timing updates still propagate", () => {
  const task = { kind: "tool", message: message("task", "", { role: "tool", toolName: "Task", toolResult: { details: { delegationId: "d", status: "running", startedAt: 1000 } } }) };
  const wait = { kind: "tool", message: message("wait", "", { role: "tool", toolName: "TaskWait", toolResult: { details: { delegations: [{ delegationId: "d", status: "running", startedAt: 1000 }] } } }) };
  const first = { kind: "assistant-turn", id: "turn", parts: [
    { kind: "activity", items: [task] }, { kind: "message", message: message("progress", "wait") },
    { kind: "activity", items: [wait] },
  ] };
  const tools = getAssistantTurnSummary(first).tools;
  const textChanged = { ...first, parts: [first.parts[0], { kind: "message", message: message("progress", "waiting") }, first.parts[2]] };
  assert.equal(reuseReferences(tools, getAssistantTurnSummary(textChanged).tools), tools);
  const childChanged = { ...first, parts: [{ kind: "activity", items: [{ ...task, delegate: { items: [{ kind: "answer", message: message("child", "answer") }] } }] }, ...first.parts.slice(1)] };
  assert.equal(reuseReferences(tools, getAssistantTurnSummary(childChanged).tools), tools);
  const settledWait = { ...wait, message: { ...wait.message, toolResult: { details: { delegations: [{ delegationId: "d", status: "failed", startedAt: 1000, completedAt: 6000 }] } } } };
  const settled = { ...first, parts: [...first.parts.slice(0, -1), { kind: "activity", items: [settledWait] }] };
  assert.notEqual(reuseReferences(tools, getAssistantTurnSummary(settled).tools), tools);
  const inputs = getAssistantTurnSummary(settled).toolItems;
  const statuses = collectDelegationStatuses(inputs, { turnLive: true });
  const timings = collectDelegationTimings(inputs);
  assert.equal(statuses.get("d"), "failed");
  assert.deepEqual(delegationTimingBounds([task], timings), { startedAt: 1000, completedAt: 6000 });
  assert.equal(cachedActivitySummary([task]).tools, 1);
  assert.deepEqual(
    cachedActivitySummary([task]).buckets.filter((bucket) => bucket.count > 0),
    [{ id: "delegate", count: 1 }],
  );
  assert.equal(collectDelegationStatuses(getAssistantTurnSummary(first).toolItems, { turnLive: false }).get("d"), "aborted");
});

test("子代理完成回执先于父 Task 刷新时，主聊天状态和耗时同步收尾", () => {
  const task = { kind: "tool", message: message("task", "", {
    role: "tool", toolName: "Task",
    toolResult: { details: { delegationId: "d", status: "running", startedAt: 1000 } },
  }) };
  const first = { kind: "assistant-turn", id: "turn", parts: [
    { kind: "activity", items: [task] },
    { kind: "message", message: message("progress", "继续工作", { status: "streaming" }) },
  ] };
  const initial = getAssistantTurnSummary(first);
  const receipt = { kind: "tool", message: message("execution", "", {
    role: "tool", toolName: "TaskExecution",
    toolResult: { details: { delegationId: "d", status: "completed", startedAt: 1000, completedAt: 6000 } },
  }) };
  const settledTask = { ...task, delegate: { agentName: "worker", items: [receipt] } };
  const settled = { ...first, parts: [
    { kind: "activity", items: [settledTask] }, first.parts[1],
  ] };
  const summary = getAssistantTurnSummary(settled);
  assert.equal(reuseReferences(initial.tools, summary.tools), initial.tools);
  const inputs = reuseReferences(initial.toolItems, summary.toolItems);
  assert.notEqual(inputs, initial.toolItems);
  assert.equal(inputs[0].delegate.items[0], receipt);
  assert.equal(collectDelegationStatuses(initial.toolItems, { turnLive: true }).get("d"), undefined);
  assert.equal(collectDelegationStatuses(inputs, { turnLive: true }).get("d"), "completed");
  assert.deepEqual(delegationTimingBounds([settledTask], collectDelegationTimings(inputs)), {
    startedAt: 1000, completedAt: 6000,
  });
  const textChanged = { ...settled, parts: [settled.parts[0], {
    kind: "message", message: message("progress", "继续工作中", { status: "streaming" }),
  }] };
  assert.equal(reuseReferences(inputs, getAssistantTurnSummary(textChanged).toolItems), inputs);
});
test("script activity counts the actual operations without double counting the wrapper", () => {
  const script = { kind: "tool", message: message("parent", "", { toolName: "codemode" }), nested: [
    message("one", "", { toolName: "Read" }), message("two", "", { toolName: "Read" }), message("three", "", { toolName: "Write" }),
  ] };
  const result = cachedActivitySummary([script]);
  assert.equal(result.tools, 3);
  assert.deepEqual(result.buckets.filter(bucket => bucket.count), [{ id: "read", count: 2 }, { id: "write", count: 1 }]);
});

test("cached activity timing exactly preserves invalid timestamps and fallback durations", () => {
  const sets = [[], [message("a", "")], [message("bad", "", { createdAt: "invalid", toolDurationMs: 300 })],
    [message("epoch", "", { createdAt: "1970-01-01T00:00:00Z", toolDurationMs: -300 }), message("a", "", { toolCompletedAt: "2026-09-17T00:00:02Z" })]];
  for (const messages of sets) {
    const inputs = activityTimingInputs(messages.map((message) => ({ kind: "tool", message })));
    for (const startedAt of [1000, Date.parse("2026-09-17T00:00:00Z")]) {
      const legacy = Math.max(startedAt, ...messages.map((m) => Date.parse(m.toolCompletedAt || "") || (Date.parse(m.createdAt) || startedAt) + (m.toolDurationMs || 0)));
      assert.equal(Math.max(startedAt, inputs.recordedEnd, startedAt + inputs.missingStartDuration), legacy);
    }
  }
});


test("memo boundaries check scalar changes before identity and skip stable child scans", async () => {
  const { createServer } = await import("vite");
  const { fileURLToPath } = await import("node:url");
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn, TranscriptHistory, TranscriptTail } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { ActivityGroup, activityItemsEqual } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const noScan = (items) => new Proxy(items, { get(target, key, receiver) {
      if (key === "every" || key === "some") throw new Error("stable input was scanned");
      return Reflect.get(target, key, receiver);
    } });
    const stableInputs = noScan([message("stable", "text")]);
    assert.equal(reuseReferences(stableInputs, stableInputs), stableInputs);
    const item = { kind: "tool", message: message("tool", "", { toolName: "Read" }) };
    const part = { kind: "activity", items: noScan([item]) };
    const turn = { kind: "assistant-turn", id: "turn", anchorId: "anchor", parts: noScan([part]) };
    const props = { entry: turn, isActive: true };
    assert.equal(AssistantTurn.compare(props, { ...props }), true);
    assert.equal(AssistantTurn.compare(props, { ...props, isActive: false }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, runtimeActivity: { phase: "starting", since: 0 } }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, entry: { ...turn, anchorId: "new" } }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, entry: { ...turn } }), true);
    const hiddenMsg = message("hidden", "", { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    const turnWithHidden = { ...turn, modelMessages: [hiddenMsg] };
    assert.equal(AssistantTurn.compare({ ...props, entry: turnWithHidden }, { ...props, entry: { ...turnWithHidden } }), true);
    assert.equal(AssistantTurn.compare({ ...props, entry: turnWithHidden }, { ...props, entry: { ...turnWithHidden, modelMessages: [{ ...hiddenMsg }] } }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, entry: turnWithHidden }), false);
    assert.equal(AssistantTurn.compare({ ...props, entry: { ...turn, parts: [part] } }, { ...props, entry: { ...turn, parts: [part] } }), true);
    const history = { entries: noScan([turn]), isRunning: true };
    assert.equal(TranscriptHistory.compare(history, { ...history }), true);
    assert.equal(TranscriptHistory.compare(history, { ...history, isRunning: false }), false);
    const tail = { ...props, isRunning: true };
    assert.equal(TranscriptTail.compare(tail, { ...tail }), true);
    assert.equal(TranscriptTail.compare(tail, { ...tail, isRunning: false }), false);
    const group = { items: part.items, isActive: true, isLast: true };
    assert.equal(ActivityGroup.compare(group, { ...group }), true);
    assert.equal(ActivityGroup.compare(group, { ...group, isActive: false }), false);
    assert.equal(ActivityGroup.compare(group, { ...group, isLast: false }), false);
    assert.equal(ActivityGroup.compare(group, { ...group, endedAt: "now" }), false);
    const opaque = new Proxy(item, { get() { throw new Error("stable item was inspected"); } });
    assert.equal(activityItemsEqual(opaque, opaque), true);
    const running = { kind: "tool", message: message("code", "", { toolName: "codemode" }), nested: [message("child", "")] };
    assert.equal(activityItemsEqual(running, { ...running, nested: [message("child", "done")] }), false);
    const taskItems = [{ ...item, message: { ...item.message, toolName: "Task" } }];
    const taskGroup = { ...group, items: taskItems, turnDelegationStatuses: new Map([["d", "running"]]) };
    assert.equal(ActivityGroup.compare(taskGroup, { ...taskGroup, turnDelegationStatuses: new Map([["d", "completed"]]) }), false);
    assert.equal(ActivityGroup.compare(taskGroup, { ...taskGroup, turnDelegationTimings: new Map([["d", { completedAt: 6000 }]]) }), false);
    // User-path render: a completed turn containing only a filtered placeholder-thinking
    // reply with usage still renders its model badge and turn usage capsule (#2999).
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createInstance } = await import("i18next");
    const { I18nextProvider } = await import("react-i18next");
    const { catalogs, flattenCatalog } = await import("@pi-desktop/i18n");
    const { SlotSessionProvider } = await server.ssrLoadModule("/src/plugins/renderer-slots/use-slots.tsx");
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      keySeparator: false,
      resources: { en: { translation: flattenCatalog(catalogs.en) } },
    });
    const hiddenOnlyEntries = buildTranscriptEntries([
      message("user", "Run", { role: "user" }),
      message("hidden-only", "", {
        thinking: "[reasoning not retained for this turn]",
        modelId: "deepseek-v4.1-flash",
        responseDurationMs: 1234,
        status: "complete",
        usage: {
          operationId: "op-render",
          aggregation: "operation",
          inputTokens: 100,
          outputTokens: 331,
          totalTokens: 431,
          modelCall: { durationMs: 1234, firstTokenMs: 120, stopReason: "stop" },
        },
      }),
    ]).entries;
    const hiddenOnlyTurn = hiddenOnlyEntries.find((candidate) => candidate.kind === "assistant-turn");
    const html = renderToStaticMarkup(createElement(
      I18nextProvider,
      { i18n },
      createElement(
        SlotSessionProvider,
        { sessionId: "fixture" },
        createElement(AssistantTurn, { entry: hiddenOnlyTurn, isActive: false }),
      ),
    ));
    assert.match(html, /message-meta-chip model/);
    assert.match(html, /deepseek-v4\.1-flash/);
    assert.match(html, /turn-usage-capsule/);
    assert.match(html, /431/);
    const activeHtml = renderToStaticMarkup(createElement(
      I18nextProvider,
      { i18n },
      createElement(
        SlotSessionProvider,
        { sessionId: "fixture" },
        createElement(AssistantTurn, { entry: hiddenOnlyTurn, isActive: true }),
      ),
    ));
    assert.equal(activeHtml, "");
  } finally {
    await server.close();
  }
});

const keyOf = (item) => item.id;
test("giant turn/group blocks reconstruct at most one bounded tail block", () => {
  const items = Array.from({ length: 10784 }, (_, index) => ({ id: `row-${index}` }));
  const first = reconcileRenderBlocks(undefined, items, keyOf);
  const replacement = { id: items.at(-1).id };
  const second = reconcileRenderBlocks(first, [...items.slice(0, -1), replacement], keyOf);
  assert.equal(second.length, first.length);
  assert.deepEqual(second.map((b) => b.key), first.map((b) => b.key));
  const changed = second.filter((block, index) => block !== first[index]);
  assert.equal(changed.length, 1);
  assert.ok(changed[0].items.length <= TRANSCRIPT_RENDER_BLOCK_SIZE);
  assert.equal(reconcileRenderBlocks(second, [...items.slice(0, -1), replacement], keyOf), second);
});

test("ordering corrections never reuse a render-block key for disjoint segments", () => {
  const items = Array.from({ length: 128 }, (_, index) => ({ id: `r${index}` }));
  const first = reconcileRenderBlocks(undefined, items, keyOf);
  const reordered = [items[1], items[64], items[0], ...items.slice(2, 64), ...items.slice(65)];
  const second = reconcileRenderBlocks(first, reordered, keyOf);
  assert.deepEqual(second.flatMap((block) => block.items), reordered);
  assert.equal(new Set(second.map((block) => block.key)).size, second.length);
  assert.ok(second.every((block) => block.items.length <= TRANSCRIPT_RENDER_BLOCK_SIZE));
  assert.equal(reconcileRenderBlocks(second, reordered.slice(), keyOf), second);
});

test("prepend, same-id replacements, delete and append preserve existing block identities and ordering", () => {
  const items = Array.from({ length: 192 }, (_, index) => ({ id: `row-${index}` }));
  const first = reconcileRenderBlocks(undefined, items, keyOf);
  const prefix = [{ id: "prefix-a" }, { id: "prefix-b" }];
  const prepended = reconcileRenderBlocks(first, [...prefix, ...items], keyOf);
  assert.deepEqual(prepended.slice(1), first);
  first.forEach((block, index) => assert.equal(prepended[index + 1], block));
  const append = { id: "new-tail" };
  const appended = reconcileRenderBlocks(prepended, [...prefix, ...items, append], keyOf);
  prepended.forEach((block, index) => assert.equal(appended[index], block));
  const changed = [items[0], { id: items[1].id }, ...items.slice(2)];
  const replaced = reconcileRenderBlocks(first, changed, keyOf);
  assert.equal(replaced[0].key, first[0].key);
  assert.equal(replaced[1], first[1]);
  const removed = reconcileRenderBlocks(first, items.slice(1), keyOf);
  assert.equal(removed[0].key, first[0].key);
  assert.equal(removed[1], first[1]);
  for (const [blocks, expected] of [[prepended, [...prefix, ...items]], [appended, [...prefix, ...items, append]], [replaced, changed], [removed, items.slice(1)]]) {
    assert.deepEqual(blocks.flatMap((block) => block.items), expected);
    assert.equal(new Set(blocks.map((block) => block.key)).size, blocks.length);
    assert.ok(blocks.every((block) => block.items.length <= TRANSCRIPT_RENDER_BLOCK_SIZE));
  }
});
