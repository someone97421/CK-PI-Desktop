import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateOutputCapInputTokens } from "./output-cap.js";
import { selectRetainedTurns, selectRetainedUserMessages } from "./checkpoint-users.js";
import { retainedTailForContext } from "./checkpoint-retained-tail.js";
import {
  CHECKPOINT_TRUNCATION_MARKER,
  COMPACTION_RETAINED_TAIL_SHAPE,
  isRetainedTailMessage,
  replayRetainedTail,
} from "./compaction-tail.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(body: string, timestamp = 1): AgentMessage {
  return { role: "user", content: [{ type: "text", text: body }], timestamp };
}

function assistant(
  body: string,
  options: { timestamp?: number; stopReason?: string } = {},
): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: body }],
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage,
    stopReason: options.stopReason ?? "stop",
    timestamp: options.timestamp ?? 2,
  } as AgentMessage;
}

function toolCallAssistant(
  id: string,
  body = "reading",
  options: { timestamp?: number; stopReason?: string } = {},
): AgentMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text: body },
      { type: "toolCall", id, name: "Read", arguments: { path: "a.ts" } },
    ],
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage,
    stopReason: options.stopReason ?? "toolUse",
    timestamp: options.timestamp ?? 3,
  } as AgentMessage;
}

function toolResult(id: string, body: string, timestamp = 4): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "Read",
    content: [{ type: "text", text: body }],
    isError: false,
    timestamp,
  };
}

describe("checkpoint user retention", () => {
  it("prioritizes newer requests and returns them in chronological order", () => {
    const users = ["old".repeat(2000), "recent", "newest"].map((content, timestamp) => ({
      role: "user" as const, content, timestamp,
    }));
    const retained = selectRetainedUserMessages(users, 200);
    expect(retained.slice(-2)).toEqual(users.slice(-2));
    expect(retained[0]?.content).toContain(CHECKPOINT_TRUNCATION_MARKER.trim());
    expect(selectRetainedUserMessages(users, 0)).toEqual([]);
  });

  it.each(["a", "中"])("keeps a long %s request inside the shared output-cap estimate", (character) => {
    const content = character.repeat(4000);
    const messages = selectRetainedUserMessages([{ role: "user", content, timestamp: 1 }], 200);
    expect(messages[0]?.content).toContain(CHECKPOINT_TRUNCATION_MARKER.trim());
    expect(estimateOutputCapInputTokens({ messages })).toBeLessThanOrEqual(200);
  });
});

describe("replayRetainedTail", () => {
  it("replays a persisted window in order", () => {
    const window = [
      user("continue", 1),
      toolCallAssistant("call-1", "reading", { timestamp: 2 }),
      toolResult("call-1", "file contents"),
    ];

    expect(replayRetainedTail(JSON.parse(JSON.stringify(window)))).toEqual(window);
  });

  it("rejects entries that are not model messages", () => {
    const value = [
      { role: "user", content: [{ type: "text", text: "kept" }], timestamp: 1 },
      { role: "system", content: "not part of a tail" },
      { role: "toolResult", content: [{ type: "text", text: "no call id" }] },
      "not a message",
      null,
    ];

    expect(replayRetainedTail(value)).toEqual([
      { role: "user", content: [{ type: "text", text: "kept" }], timestamp: 1 },
    ]);
  });

  it("drops a result whose call is missing from the recorded window", () => {
    const value = [
      toolResult("call-9", "orphan"),
      user("continue", 2),
    ];

    expect(replayRetainedTail(value)).toEqual([user("continue", 2)]);
  });

  it("restores a missing timestamp so pi can file the message", () => {
    const replayed = replayRetainedTail([
      { role: "user", content: [{ type: "text", text: "kept" }] },
    ]);

    expect(replayed).toEqual([
      { role: "user", content: [{ type: "text", text: "kept" }], timestamp: 0 },
    ]);
  });

  it("returns undefined when the stored value is not a tail", () => {
    expect(replayRetainedTail(undefined)).toBeUndefined();
    expect(replayRetainedTail("two user lines")).toBeUndefined();
  });
});

describe("isRetainedTailMessage", () => {
  it("accepts the roles a tail carries", () => {
    expect(isRetainedTailMessage(user("a"))).toBe(true);
    expect(isRetainedTailMessage(assistant("a"))).toBe(true);
    expect(isRetainedTailMessage(toolResult("call-1", "a"))).toBe(true);
  });

  it("rejects anything the provider would not accept as context", () => {
    expect(isRetainedTailMessage({ role: "custom", content: "x" })).toBe(false);
    expect(isRetainedTailMessage({ role: "user" })).toBe(false);
    expect(isRetainedTailMessage({ role: "user", content: 42 })).toBe(false);
    expect(isRetainedTailMessage(null)).toBe(false);
  });
});

describe("the tail shape marker", () => {
  it("names the window a rebuild replays in full", () => {
    // `retainedTailForContext` narrows a tail to one user message unless the
    // checkpoint recorded this exact value, so it is a persisted contract.
    expect(COMPACTION_RETAINED_TAIL_SHAPE).toBe("recent_window");
  });
});

describe("按完整问答保留上下文", () => {
  it("只保留最终正文，工具、思考、进度和失败回复不计轮数", () => {
    const reply = assistant("答案");
    if (reply.role !== "assistant") throw new Error("需要助手消息");
    reply.content.unshift({ type: "thinking", thinking: "推理" },
      { type: "text", text: "进度", textSignature: '{"v":1,"id":"msg_progress","phase":"commentary"}' });
    const tail = selectRetainedTurns([
      user("旧问"), assistant("旧答"), user("提问"), toolCallAssistant("read"), toolResult("read", "工具内容"),
      reply, user("已停止"), assistant("未完成", { stopReason: "aborted" }),
    ], false, 1, 2000);
    expect(tail.map(m => m.role)).toEqual(["user", "assistant"]);
    expect(tail[0]).toMatchObject({ content: "提问" });
    expect(tail[1]).toMatchObject({ content: [{ type: "text", text: "答案" }], usage: { totalTokens: 0 } });
  });

  it("优先当前请求，历史问答整轮取舍，连续压缩不重复保留", () => {
    const history = [user("旧问"), assistant("很长".repeat(2000)), user("问"), assistant("答")];
    const tail = selectRetainedTurns([...history, user("当前"), toolCallAssistant("read")], true, "auto", 300);
    expect(tail.map(m => m.role)).toEqual(["user", "assistant", "user"]);
    expect(tail[2]).toMatchObject({ content: "当前" });
    expect(selectRetainedTurns(history.slice(0, 2), false, 1, 300)).toEqual([]);
    const restored = retainedTailForContext(tail, { retainedTailShape: "recent_window", retainedTailBeforeSummary: true });
    const next = selectRetainedTurns([...restored!, assistant("新答")], false, 1, 300);
    expect(next).toMatchObject([{ content: "当前" }, { content: [{ text: "新答" }] }]);
  });
});
