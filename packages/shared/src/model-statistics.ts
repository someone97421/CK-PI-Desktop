import { aggregateUsage } from "./message-usage.js";
import type { MessageUsage, ModelCall, UiMessage } from "./types/messages.js";

type UsageMessage = Pick<UiMessage, "role" | "status" | "parentToolCallId" | "nestedParentToolCallId" | "usage">;

export function summarizeMessageUsage(messages: readonly UsageMessage[], earlier?: MessageUsage) {
  const rows = earlier ? [earlier] : [];
  for (const message of messages) {
    if (message.role === "assistant" && message.status !== "streaming" && message.usage &&
        !message.parentToolCallId && !message.nestedParentToolCallId) rows.push(message.usage);
  }
  return summarizeUsageRows(rows);
}

export function summarizeUsageRows(rows: readonly MessageUsage[]) {
  const usage = aggregateUsage(rows);
  if (!usage || rows.length < 2) return usage;
  if (rows.some((row) => row.outputTokens > 0 && row.reasoningTokens === undefined)) delete usage.reasoningTokens;
  return usage;
}

type Reason = NonNullable<ModelCall["stopReason"]>;

// 供应商的输出量可能包含首个可见增量之前的推理，默认吞吐必须覆盖整个请求。
function messageDuration(message: UiMessage): number | undefined {
  if (message.responseDurationMs !== undefined) return message.responseDurationMs;
  const { providerWaitMs: wait, modelStreamDurationMs: stream } = message;
  return wait !== undefined && wait >= 0 && stream !== undefined && stream > 0 ? wait + stream : undefined;
}

export type StreamRate = { tps: number; estimated: boolean; replyStreamTps?: number };

/** 同一次请求可能同时出现在消息和汇总账本中，按物理请求去重后再加权。 */
export function summarizeStreamRate(messages: readonly UiMessage[], recent?: number): StreamRate | undefined {
  const samples = new Map<string, { tokens: number; ms: number; estimated: boolean; measured: boolean; replyMs?: number }>();
  const untimed = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || message.status === "streaming" ||
        message.parentToolCallId || message.nestedParentToolCallId) continue;
    const usage = message.usage;
    const records = usage?.operations?.length ? usage.operations : [usage];
    const single = records.length === 1;
    for (const record of records) {
      const reported = record?.outputTokens ?? 0;
      const estimated = reported <= 0;
      const tokens = estimated && single ? message.responseOutputTokens : reported;
      if (!tokens || tokens <= 0 || !Number.isFinite(tokens)) continue;
      const key = record?.operationId ? `operation:${record.operationId}` : `row:${message.id}`;
      const call = record?.modelCall;
      const ms = call?.durationMs ?? (single ? messageDuration(message) : undefined);
      const previous = samples.get(key);
      if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
        if (!previous) untimed.add(key);
        continue;
      }
      const measured = call !== undefined;
      if (!previous || (previous.estimated && !estimated) ||
          (previous.estimated === estimated && measured && !previous.measured)) {
        // 仅在确认没有推理和工具参数时，单独估算正文的流式速度。
        const replyMs = !estimated && call?.stopReason === "stop" && record?.reasoningTokens === 0 &&
          call.firstTokenMs !== undefined && call.firstTokenMs >= 0 && call.firstTokenMs < ms
          ? ms - call.firstTokenMs : undefined;
        samples.set(key, { tokens, ms, estimated, measured, replyMs });
        untimed.delete(key);
      }
    }
  }
  if (!samples.size) return undefined;
  let output = 0;
  let duration = 0;
  let replyTokens = 0;
  let replyDuration = 0;
  let estimated = untimed.size > 0;
  const values = samples.values();
  for (const sample of recent ? [...values].slice(-recent) : values) {
    duration += sample.ms;
    output += sample.tokens;
    estimated ||= sample.estimated;
    if (sample.replyMs !== undefined) {
      replyDuration += sample.replyMs;
      replyTokens += sample.tokens;
    }
  }
  return {
    tps: Math.round(output * 10000 / duration) / 10, estimated,
    ...(replyDuration > 0 ? { replyStreamTps: Math.round(replyTokens * 10000 / replyDuration) / 10 } : {}),
  };
}

export function summarizeModelCalls(usage: MessageUsage) {
  const records = usage.operations?.length ? usage.operations : [usage];
  const reasons = new Map<Reason, number>();
  let count = 0;
  let durationMs = 0;
  let output = 0;
  let timedMs = 0;
  let timedOutput = 0;
  let fastest = 0;
  let rateCount = 0;
  let slowest = Infinity;
  let latencyCount = 0;
  let latencySum = 0;
  let earliest = Infinity;
  let latest = 0;
  for (const record of records) {
    const call = record.modelCall;
    if (!call || !Number.isFinite(call.durationMs) || call.durationMs < 0) continue;
    count++;
    durationMs += call.durationMs;
    output += record.outputTokens;
    const ms = call.durationMs;
    if (ms > 0 && record.outputTokens > 0) {
      timedMs += ms;
      timedOutput += record.outputTokens;
      rateCount++;
      const rate = record.outputTokens * 1000 / ms;
      slowest = Math.min(slowest, rate);
      fastest = Math.max(fastest, rate);
    }
    const latency = call.firstTokenMs;
    if (typeof latency === "number" && latency >= 0 && latency <= call.durationMs) {
      latencyCount++;
      latencySum += latency;
      earliest = Math.min(earliest, latency);
      latest = Math.max(latest, latency);
    }
    const reason = call.stopReason;
    if (reason && ["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(reason)) {
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  if (!count) return undefined;
  return {
    count, durationMs, reasons, complete: count === records.length && output === usage.outputTokens,
    average: timedMs > 0 ? timedOutput * 1000 / timedMs : undefined,
    rates: rateCount > 1 ? { fastest, slowest } : undefined,
    latency: latencyCount ? { count: latencyCount, average: latencySum / latencyCount, earliest, latest } : undefined,
  };
}
