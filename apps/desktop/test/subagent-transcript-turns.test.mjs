import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { buildSubagentTranscript } = await import(
  "../src/lib/subagent-transcript.ts"
);

function message(id, content, extra = {}) {
  return { id, content, ...extra };
}

function taskCall(id, task, extra = {}) {
  return message(id, "", {
    role: "tool",
    toolName: "Task",
    toolCallId: id,
    toolArgs: { task },
    ...extra,
  });
}

test("并行子代理的压缩各自计次，续跑保留顺序，不出现在主聊天和工具列表", async () => {
  const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
  const compact = (id, parentToolCallId, summary) => message(id, "", {
    role: "tool", toolName: "TaskCompaction", toolCallId: id, parentToolCallId,
    toolResult: { details: { generation: 1, summary } },
  });
  const messages = [
    taskCall("task-a", "任务 A", { toolResult: { delegationId: "a" } }),
    taskCall("task-b", "任务 B", { toolResult: { delegationId: "b" } }),
    message("before", "之前", { role: "assistant", parentToolCallId: "task-a" }),
    compact("cp-a", "task-a"), compact("cp-b", "task-b", "摘要 B"),
    message("after", "之后", { role: "assistant", parentToolCallId: "task-a" }),
    taskCall("resume", "继续", { toolArgs: { resume: "task-a" }, toolResult: { delegationId: "a" } }),
    compact("cp-resume", "resume", "摘要 A"),
  ];
  const [start, resumed] = buildSubagentTranscript(messages, "a").turns;
  assert.deepEqual(start.timeline.map(item => item.kind), ["reply", "compaction", "reply"]);
  assert.equal(start.timeline[1].mark.fallback, "retained_tail");
  assert.equal(resumed.timeline[0].mark.generation, 2);
  assert.equal(resumed.timeline[0].mark.summary, "摘要 A");
  const [other] = buildSubagentTranscript(messages, "b").turns;
  assert.equal(other.timeline[0].mark.generation, 1);
  assert.equal(other.timeline[0].mark.summary, "摘要 B");
  assert.equal(other.timeline[0].mark.summaryTokens, 1);
  const { entries, visible } = buildTranscriptEntries(messages);
  assert.ok(!visible.some(row => row.toolName === "TaskCompaction"));
  assert.ok(!entries.some(entry => entry.kind === "compaction"));
  assert.ok(!entries[0].parts[0].items.some(item => item.delegate?.items.some(row => row.message.toolName === "TaskCompaction")));
});

test("one Task call becomes one user turn followed by the delegate's rows", () => {
  const messages = [
    taskCall("call-1", "Find all call sites of resize()", {
      toolResult: { delegationId: "del-1" },
    }),
    message("step-1", "grep resize(", {
      role: "tool",
      parentToolCallId: "call-1",
      agentName: "explorer",
    }),
    message("note-1", "Found three call sites.", {
      role: "assistant",
      parentToolCallId: "call-1",
      thinking: "Check the header first.",
      agentName: "explorer",
    }),
  ];
  const transcript = buildSubagentTranscript(messages, "del-1");
  assert.ok(transcript);
  assert.equal(transcript.agentName, "explorer");
  assert.equal(transcript.turns.length, 1);
  assert.equal(transcript.turns[0].task, "Find all call sites of resize()");
  assert.deepEqual(
    transcript.turns[0].rows.map((row) => row.kind),
    ["tool", "thinking", "answer"],
  );
  assert.equal(transcript.selectedTurn, transcript.turns[0]);
  assert.deepEqual(transcript.turns[0].timeline[0].entry.parts.map((part) => part.kind), ["activity", "message"]);
});

test("a resumed delegation renders follow-up prompts as further user turns", () => {
  const messages = [
    taskCall("call-1", "First prompt", {
      toolResult: { delegationId: "del-1" },
    }),
    message("answer-1", "First answer.", {
      role: "assistant",
      parentToolCallId: "call-1",
    }),
    taskCall("call-2", "Follow-up prompt", {
      toolArgs: { task: "Follow-up prompt", resume: "call-1" },
      toolResult: { delegationId: "del-1" },
    }),
    message("answer-2", "Second answer.", {
      role: "assistant",
      parentToolCallId: "call-2",
    }),
  ];
  const transcript = buildSubagentTranscript(messages, "del-1");
  assert.equal(transcript.turns.length, 2);
  assert.equal(transcript.turns[0].task, "First prompt");
  assert.deepEqual(
    transcript.turns[0].rows.map((row) => row.message.id),
    ["answer-1"],
  );
  assert.equal(transcript.turns[1].task, "Follow-up prompt");
  assert.deepEqual(
    transcript.turns[1].rows.map((row) => row.message.id),
    ["answer-2"],
  );
});

test("a chain is recognized from either end of the resume links", () => {
  // Only the resumed call carries the result payload; the original call is
  // linked backward through the runtime's resume record.
  const messages = [
    taskCall("call-1", "Original prompt"),
    taskCall("call-2", "Follow-up prompt", {
      toolArgs: { task: "Follow-up prompt", resume: "call-1" },
      toolResult: { delegationId: "del-1" },
    }),
    message("answer-1", "Original answer.", {
      role: "assistant",
      parentToolCallId: "call-1",
    }),
  ];
  const transcript = buildSubagentTranscript(messages, "del-1");
  assert.equal(transcript.turns.length, 2);
  assert.equal(transcript.turns[0].task, "Original prompt");
});

test("parallel delegates never mix into each other's turns", () => {
  const messages = [
    taskCall("call-a", "Task A", {
      toolResult: { delegationId: "del-a" },
    }),
    taskCall("call-b", "Task B", {
      toolResult: { delegationId: "del-b" },
    }),
    message("answer-a", "Answer A.", {
      role: "assistant",
      parentToolCallId: "call-a",
      agentName: "explorer",
    }),
    message("answer-b", "Answer B.", {
      role: "assistant",
      parentToolCallId: "call-b",
      agentName: "reviewer",
    }),
  ];
  const a = buildSubagentTranscript(messages, "del-a");
  const b = buildSubagentTranscript(messages, "del-b");
  assert.equal(a.agentName, "explorer");
  assert.deepEqual(
    a.turns.flatMap((turn) => turn.rows.map((row) => row.message.id)),
    ["answer-a"],
  );
  assert.equal(b.agentName, "reviewer");
  assert.deepEqual(
    b.turns.flatMap((turn) => turn.rows.map((row) => row.message.id)),
    ["answer-b"],
  );
});

test("nested tools stay with their owning delegate, not their tool parent", () => {
  const messages = [
    taskCall("task-1", "Inspect files", { toolResult: { delegationId: "delegate-1" } }),
    message("root-read", "root result", {
      role: "tool", toolName: "Read", nestedParentToolCallId: "root-code",
    }),
    message("code-1", "running", {
      role: "tool", toolName: "codemode", parentToolCallId: "task-1", agentName: "reader",
    }),
    message("nested-read", "delegate result", {
      role: "tool", toolName: "Read", parentToolCallId: "task-1",
      nestedParentToolCallId: "code-1", agentName: "reader",
    }),
  ];
  const transcript = buildSubagentTranscript(messages, "delegate-1");
  assert.equal(transcript.agentName, "reader");
  assert.deepEqual(transcript.turns[0].rows.map((row) => row.message.id), ["code-1", "nested-read"]);
  assert.equal(transcript.turns[0].rows[1].message.nestedParentToolCallId, "code-1");
  assert.equal(buildSubagentTranscript(messages, "root-code"), null);
});

test("an unknown delegation id yields no transcript", () => {
  const messages = [taskCall("call-1", "Task", {
    toolResult: { delegationId: "del-1" },
  })];
  assert.equal(buildSubagentTranscript(messages, "missing"), null);
  assert.equal(buildSubagentTranscript(messages, ""), null);
});

test("a call with no task argument degrades to an empty prompt", () => {
  const messages = [
    message("call-1", "", {
      role: "tool",
      toolName: "Task",
      toolCallId: "call-1",
      toolArgs: {},
      toolResult: { delegationId: "del-1" },
    }),
  ];
  const transcript = buildSubagentTranscript(messages, "del-1");
  assert.equal(transcript.turns[0].task, "");
});

test("delegate guidance separates replies without appearing in tool groups", () => {
  const child = { parentToolCallId: "call-1" };
  const guidance = (id, guide) => message(id, "", {
    ...child, role: "tool", toolName: "TaskGuidance",
    toolResult: { guide: { commandId: id, delegationId: "del-1", receivedAt: 1, ...guide } },
  });
  const transcript = buildSubagentTranscript([
    taskCall("call-1", "Task", { toolResult: { delegationId: "del-1" } }),
    message("read", "Read result", { ...child, role: "tool", toolName: "Read" }),
    guidance("parent-guide", { instruction: "Check the output", status: "applied" }),
    guidance("user-guide", { source: "user", instruction: "Keep the summary short", status: "accepted" }),
    message("answer", "Done", { ...child, role: "assistant" }),
  ], "del-1");
  const timeline = transcript.turns[0].timeline;
  assert.deepEqual(timeline.map(({ kind }) => kind), ["reply", "guidance", "guidance", "reply"]);
  assert.equal(timeline[0].entry.parts[0].items[0].message.id, "read");
  assert.equal(timeline[1].guide.instruction, "Check the output");
  assert.equal(timeline[2].guide.source, "user");
  assert.equal(timeline[2].guide.status, "accepted");
  assert.equal(timeline[3].entry.parts[0].message.id, "answer");
});
test("a delegation turn uses the shared process layout and keeps its answer separate", () => {
  const child = { parentToolCallId: "task-1", turnId: "parent-turn" };
  const messages = [
    taskCall("task-1", "Inspect files", { toolResult: { delegationId: "delegate-1" } }),
    message("think", "", { ...child, role: "assistant", thinking: "Check the files." }),
    message("read", "a file", { ...child, role: "tool", toolName: "Read" }),
    message("run", "command output", { ...child, role: "tool", toolName: "Bash" }),
    message("progress", "One more check.", { ...child, role: "assistant" }),
    message("grep", "another file", { ...child, role: "tool", toolName: "Grep" }),
    message("answer", "Done.", { ...child, role: "assistant" }),
  ];
  const { turns: [turn] } = buildSubagentTranscript(messages, "delegate-1");
  assert.equal(turn.reply.id, "task-1");
  const { process, responses } = projectTurnProcess(turn.reply);
  assert.deepEqual(responses.map((part) => part.message.id), ["answer"]);
  assert.ok(process.some((part) => part.kind === "message" && part.message.id === "progress"));
  assert.deepEqual(segmentTurnProcess(process, "command-first").map((segment) => segment.kind), ["process", "run", "process"]);
  assert.deepEqual(segmentTurnProcess(process, "fully-folded").map((segment) => segment.kind), ["process"]);
});
