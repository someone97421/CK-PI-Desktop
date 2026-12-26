import { summarizeStreamRate, type UiMessage } from "@pi-desktop/shared";
import { liveRequestMs, liveWaitMs } from "./live-stream-timing.ts";

export const COMPOSER_TPS_REFRESH_MS = 1_000;
export const CODE_POINTS_PER_ESTIMATED_TOKEN = 4;
/**
 * Maximum number of completed requests within the current round averaged for
 * fallback TPS when no live streaming rate is available. Scoped to the current
 * round (aligned with round-average TTFT and immune to cross-round/model
 * leakage) while capping at recent requests on long multi-tool rounds.
 */
export const COMPOSER_TPS_AVERAGE_WINDOW = 5;

export type ComposerRuntimeMetrics = {
  ttftMs: number;
  tps: number;
  estimated: boolean;
};

export function estimateOutputTokens(message: UiMessage): number {
  const visible = `${message.thinking ?? ""}${message.content ?? ""}`.trim();
  return visible
    ? Math.max(1, Math.ceil(Array.from(visible).length / CODE_POINTS_PER_ESTIMATED_TOKEN))
    : 0;
}

export function nextComposerTpsRefresh(
  now: number,
  lastRefreshAt: number | undefined,
): number | undefined {
  if (lastRefreshAt === undefined) return now;
  if (now - lastRefreshAt < COMPOSER_TPS_REFRESH_MS) return undefined;
  return now;
}

function isTopLevelValidAssistant(message: UiMessage): boolean {
  return (
    message.role === "assistant" &&
    !message.parentToolCallId &&
    !message.nestedParentToolCallId &&
    !message.error &&
    message.status !== "error" &&
    message.status !== "aborted"
  );
}

function currentRoundAssistants(
  messages: readonly UiMessage[],
  currentTurnId?: string,
): UiMessage[] {
  let roundStart = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user" && !message.steering) {
      roundStart = index + 1;
      break;
    }
  }

  const normalizedTurnId = currentTurnId?.trim() || undefined;
  const candidates: UiMessage[] = [];
  for (let index = roundStart; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isTopLevelValidAssistant(message)) continue;
    const messageTurnId = message.taskId ?? message.turnId?.trim();
    if (normalizedTurnId && messageTurnId !== normalizedTurnId &&
        (messageTurnId || message.status !== "streaming")) continue;
    candidates.push(message);
  }

  if (!normalizedTurnId && candidates.length > 0) {
    const latest = candidates[candidates.length - 1];
    const latestTurnId = latest.taskId ?? latest.turnId?.trim();
    if (latestTurnId) {
      return candidates.filter((message) => {
        const messageTurnId = message.taskId ?? message.turnId?.trim();
        return !messageTurnId || messageTurnId === latestTurnId;
      });
    }
  }

  return candidates;
}

function liveStreamingTps(
  message: UiMessage,
  now: number,
): { tps: number; estimated: boolean } | undefined {
  if (message.status !== "streaming") return undefined;
  const reported = message.usage?.outputTokens;
  const hasReported = typeof reported === "number" && Number.isFinite(reported) && reported > 0;
  const outputTokens = hasReported ? reported : estimateOutputTokens(message);
  if (outputTokens <= 0) return undefined;

  const durationMs = message.usage?.modelCall?.durationMs ?? liveRequestMs(message, now);
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return undefined;

  return {
    tps: Math.round(outputTokens * 10000 / durationMs) / 10,
    estimated: !hasReported || (!message.usage?.modelCall && (!message.modelStreamDurationMs || message.providerWaitMs === undefined)),
  };
}

export function composerRuntimeMetrics(
  messages: readonly UiMessage[],
  now = Date.now(),
  currentTurnId?: string,
): ComposerRuntimeMetrics {
  const roundAssistants = currentRoundAssistants(messages, currentTurnId);

  let ttftSum = 0;
  let ttftCount = 0;
  for (const message of roundAssistants) {
    const providerWaitMs = message.usage?.modelCall?.firstTokenMs ?? liveWaitMs(message);
    if (
      typeof providerWaitMs === "number" &&
      Number.isFinite(providerWaitMs) &&
      providerWaitMs >= 0
    ) {
      ttftSum += providerWaitMs;
      ttftCount += 1;
    }
  }
  const ttftMs = ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0;

  const latestAssistant = roundAssistants[roundAssistants.length - 1];
  const live = latestAssistant ? liveStreamingTps(latestAssistant, now) : undefined;
  if (live) {
    return { ttftMs, tps: live.tps, estimated: live.estimated };
  }

  const average = summarizeStreamRate(roundAssistants, COMPOSER_TPS_AVERAGE_WINDOW);
  if (average) {
    return { ttftMs, tps: average.tps, estimated: average.estimated };
  }

  return { ttftMs, tps: 0, estimated: false };
}
