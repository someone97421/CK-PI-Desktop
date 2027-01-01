import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelBinding } from "@pi-desktop/shared";
import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import { apiBindingForStyle } from "./provider-binding.js";
import { ResponsesWebSocket } from "./responses-websocket.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import { classifyProviderError, matchesAdditionalProviderRetry, nextProviderRetryAttempt } from "./provider-retry.js";

// 只替换网络端点；请求体、助手消息投影和流解析使用真实的普通 Responses 适配器。
const wire = vi.hoisted(() => ({
  frames: [] as string[], connections: 0, reject: false, disconnect: false, expired: false,
  callId: "call_1",
  terminal: undefined as unknown,
}));
vi.mock("undici", async importOriginal => ({
  ...await importOriginal<typeof import("undici")>(),
  WebSocket: class {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      wire.connections++;
      queueMicrotask(() => wire.reject ? this.onerror?.() : this.onopen?.());
    }
    close() { this.readyState = 3; }
    send(data: string) {
      wire.frames.push(data);
      queueMicrotask(() => {
        if (wire.disconnect) return this.onclose?.();
        const emit = (event: unknown) => this.onmessage?.({ data: JSON.stringify(event) });
        if (wire.terminal) return emit(wire.terminal);
        if (wire.expired && JSON.parse(data).previous_response_id) {
          return emit({ type: "error", error: { code: "previous_response_not_found" } });
        }
        const n = wire.frames.length;
        const item = n === 1
          ? { type: "function_call", id: "fc_1", call_id: wire.callId, name: "Read", arguments: '{"path":"a","limit":10}', status: "completed" }
          : { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "好的", annotations: [] }] };
        emit({ type: "response.created", response: { id: `resp_${n}` } });
        emit({ type: "response.output_item.added", output_index: 0, item });
        emit({ type: "response.output_item.done", output_index: 0, item });
        emit({ type: "response.completed", response: { id: `resp_${n}`, status: "completed", output: [item] } });
      });
    }
  },
}));

const model: Model<"openai-responses"> = {
  api: "openai-responses", provider: "gateway", id: "test", name: "test", baseUrl: "https://gateway.invalid/v1",
  reasoning: false, input: ["text", "image"], contextWindow: 128000, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const user: Message = { role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA".repeat(1000) }], timestamp: 1 };
const tool: Message = { role: "toolResult", toolCallId: "call_1|fc_1", toolName: "Read", content: [{ type: "text", text: "内容" }], isError: false, timestamp: 2 };
const next: Message = { role: "user", content: "继续", timestamp: 3 };
const adapter = apiBindingForStyle("responses").adapter();
const session = new ResponsesWebSocket();
const http = vi.fn<typeof fetch>();
async function request(messages: Message[], mode: "websocket" | "auto" = "auto", apiKey = "test", responsesWsIdleMinutes?: ModelBinding["responsesWsIdleMinutes"]) {
  const { signal } = new AbortController();
  session.begin(signal);
  const message = await adapter.stream(model, normalizeContext({ messages: convertToLlm(messages) }), {
    signal, apiKey, sessionId: "session", maxRetries: 0, fetch: session.transport(model, "provider", { responsesTransport: mode, responsesWsIdleMinutes }, http),
  }).result();
  return { message, transfer: session.finish(model, message, signal) };
}

afterEach(() => {
  session.close();
  vi.useRealTimers();
  wire.terminal = undefined;
  wire.callId = "call_1";
  Object.assign(wire, { frames: [], connections: 0, reject: false, disconnect: false, expired: false });
  http.mockReset();
});

describe("普通 Responses WebSocket", () => {
  it("默认保活 30 分钟，复用后按新时长重新计时，0 不主动关闭", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await request([user]);
    vi.advanceTimersByTime(29 * 60_000);
    await request([next], "auto", "test", 5);
    vi.advanceTimersByTime(4 * 60_000);
    expect(wire.connections).toBe(1);
    await request([next]);
    expect(wire.connections).toBe(1);
    vi.advanceTimersByTime(30 * 60_000);
    await request([next], "websocket", "test", 0);
    expect(wire.connections).toBe(2);
    vi.advanceTimersByTime(120 * 60_000);
    await request([next]);
    expect(wire.connections).toBe(2);
  });

  it("媒体仅发一次，工具结果和后续对话均通过上一轮 ID 续接", async () => {
    const first = await request([user]);
    expect(first.message.stopReason).toBe("toolUse");
    const second = await request([user, first.message, tool]);
    const third = await request([user, first.message, tool, second.message, next]);
    expect(wire.connections).toBe(1);
    expect(wire.frames[0]).toContain("data:image/png;base64,");
    expect(JSON.parse(wire.frames[1])).toMatchObject({ type: "response.create", store: false, prompt_cache_key: "session",
      previous_response_id: "resp_1", input: [{ type: "function_call_output" }] });
    expect(JSON.parse(wire.frames[2])).toMatchObject({ previous_response_id: "resp_2", input: [{ role: "user" }] });
    expect(wire.frames.slice(1).join("")).not.toContain("base64");
    expect(third.transfer).toMatchObject({ incremental: 1, reused: 1, sentBytes: Buffer.byteLength(wire.frames[2]) });
    expect(third.transfer!.fullBytes).toBeGreaterThan(third.transfer!.sentBytes);
  });

  it("上游返回 84 位调用 ID 时全量重发短 ID 配对，下一轮恢复增量", async () => {
    wire.callId = `call_${"a".repeat(79)}`;
    const first = await request([user]);
    const history = [user, first.message, { ...tool, toolCallId: `${wire.callId}|fc_1` }];
    const second = await request(history);
    const replay = JSON.parse(wire.frames[1]);
    expect(replay).not.toHaveProperty("previous_response_id");
    const [, call, result] = replay.input;
    expect(call).toMatchObject({ type: "function_call", id: "fc_1" });
    expect(call.call_id.length).toBeLessThanOrEqual(64);
    expect(result).toMatchObject({ type: "function_call_output", call_id: call.call_id });
    expect(first.message.content[0]).toMatchObject({ id: `${wire.callId}|fc_1` });
    await request([...history, second.message, next]);
    expect(JSON.parse(wire.frames[2]).previous_response_id).toBe("resp_2");
  });

  it("历史改动后重发全量，凭据变更后重连", async () => {
    const { message } = await request([user]);
    await request([next, message, tool]);
    expect(JSON.parse(wire.frames[1])).not.toHaveProperty("previous_response_id");
    await request([user], "auto", "another");
    expect(wire.connections).toBe(2);
  });

  it("续接明确失效时只恢复一次，统计包括被拒绝的载荷", async () => {
    const { message } = await request([user]);
    wire.expired = true;
    const result = await request([user, message, tool]);
    expect(wire.frames).toHaveLength(3);
    expect(JSON.parse(wire.frames[2])).not.toHaveProperty("previous_response_id");
    expect(result.transfer).toMatchObject({ incremental: 1, full: 1, sentBytes: Buffer.byteLength(wire.frames.slice(1).join("")) });
  });

  it("仅自动模式在握手失败时回落，默认 HTTP 保持原 fetch", async () => {
    expect(session.transport(model, "provider", undefined, http)).toBe(http);
    wire.reject = true;
    http.mockResolvedValue(new Response("", { status: 403 }));
    await request([user], "websocket");
    expect(http).not.toHaveBeenCalled();
    expect((await request([user])).transfer?.fallback).toBe(1);
    expect(http).toHaveBeenCalledOnce();
  });

  it("增量断线交给通用重试，重连后全量携带已有工具结果", async () => {
    const { message } = await request([user]);
    const history = [user, message, tool];
    wire.disconnect = true;
    const result = await request(history);
    expect(result.message.stopReason).toBe("error");
    const error = classifyProviderError(result.message, 200);
    expect(nextProviderRetryAttempt(error, 0, 1)).toBe(1);
    expect(nextProviderRetryAttempt(error, 1, 1)).toBeUndefined();
    expect(nextProviderRetryAttempt(error, 100, 0)).toBe(101);
    expect(wire.frames).toHaveLength(2);
    expect(JSON.parse(wire.frames[1]).previous_response_id).toBe("resp_1");
    wire.disconnect = false;
    expect((await request(history)).message.stopReason).toBe("stop");
    expect(wire.connections).toBe(2);
    const replay = JSON.parse(wire.frames[2]);
    expect(replay).not.toHaveProperty("previous_response_id");
    expect(replay.input).toEqual(expect.arrayContaining([expect.objectContaining({ type: "function_call_output" })]));
    expect(http).not.toHaveBeenCalled();
  });
});

it("网关首帧明确拒绝时向 SDK 传回状态和错误信息", async () => {
  wire.terminal = { type: "error", status: 429, error: { code: "rate_limit_exceeded", message: "限流测试" } };
  const { message } = await request([user]);
  expect(message.errorMessage).toContain("限流测试");
  expect(http).not.toHaveBeenCalled();
});

it("HTTP 200 后的字符串参数超长错误不触发默认或额外重试", async () => {
  wire.terminal = { type: "error", error: { code: "string_above_max_length",
    message: "Invalid 'input[236].call_id': Expected a string with maximum length 64, but got a string with length 84 instead." } };
  const { message } = await request([user]);
  const error = classifyProviderError(message, 200);
  expect(error).toMatchObject({ code: "PROVIDER_ERROR", retriable: false, message: expect.stringContaining("call_id") });
  expect(nextProviderRetryAttempt(error, 0, 30)).toBeUndefined();
  expect(matchesAdditionalProviderRetry(error, [{ providerId: "gateway", keyword: "call_id" }], "gateway", 200)).toBe(false);
});

it("上游取消时保留已报告用量，不把取消当作完成", async () => {
  wire.terminal = { type: "response.done", response: { status: "cancelled", usage: { input_tokens: 18, output_tokens: 2 } } };
  const { message } = await request([user]);
  expect(message.errorMessage).toContain("cancelled");
  expect(message.usage.input).toBe(18);
});
