import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ContextCompactionReason } from "@pi-desktop/shared";
import { retainedTailTokens, shrinkRetainedTail } from "./checkpoint-users.js";

/**
 * Smaller budgets for the optional retained user-message tail, tried in order
 * when a checkpoint fails admission. The last rung keeps only the newest
 * message — the request being worked on — and is never dropped.
 */
export function retainedTailBudgetLadder(initial: number): number[] {
  const rungs = [Math.floor(initial / 2), Math.floor(initial / 4), 0];
  return rungs.filter((rung, index) => rung < initial && rungs.indexOf(rung) === index);
}

/** 只在触及安全上限时缩减可选原文，不重新生成摘要。 */
export function admitWithRetainedTailLadder<C extends { retainedTail?: unknown[] }>(input: {
  checkpoint: C;
  measure: (checkpoint: C) => number;
  hardLimit: number;
}): { ok: true; checkpoint: C; after: number; tailShrunk: boolean }
  | { ok: false; code: "over_hard_limit"; message: string; after: number } {
  let after = input.measure(input.checkpoint);
  if (after < input.hardLimit) {
    return { ok: true, checkpoint: input.checkpoint, after, tailShrunk: false };
  }
  const tail = input.checkpoint.retainedTail ?? [];
  const retained = tail.filter((message): message is UserMessage | AssistantMessage =>
    !!message && typeof message === "object" && "role" in message && (message.role === "user" || message.role === "assistant"));
  if (retained.length === tail.length && retained.length > 1) {
    for (const rung of retainedTailBudgetLadder(retainedTailTokens(retained))) {
      const checkpoint = { ...input.checkpoint, retainedTail: shrinkRetainedTail(retained, rung) };
      after = input.measure(checkpoint);
      if (after < input.hardLimit) return { ok: true, checkpoint, after, tailShrunk: true };
    }
  }
  return { ok: false, code: "over_hard_limit", after,
    message: "The checkpoint did not reduce context below the safe request budget" };
}

/** Model rounds after a checkpoint at or below which the context "refilled". */
export const COMPACTION_RAPID_REFILL_MAX_ROUNDS = 3;
/** Consecutive rapid refills after which automatic compaction pauses. */
export const COMPACTION_RAPID_REFILL_STREAK_LIMIT = 3;
/** Consecutive automatic failures after which automatic compaction pauses. */
export const COMPACTION_FAILURE_STREAK_LIMIT = 3;

export const COMPACTION_PAUSED_MESSAGES = {
  failures:
    `Automatic context compaction is paused after ${COMPACTION_FAILURE_STREAK_LIMIT} consecutive failures. Send a new message, run /compact, or switch models.`,
  rapid_refill:
    `Automatic context compaction is paused because the context refilled within ${COMPACTION_RAPID_REFILL_MAX_ROUNDS} model requests after each of the last ${COMPACTION_RAPID_REFILL_STREAK_LIMIT} compactions. Send a new message to continue, or run /compact.`,
} as const;

export type CompactionPauseKind = keyof typeof COMPACTION_PAUSED_MESSAGES;

/** The rapid-refill streak a new checkpoint records in its details. */
export function nextRapidRefillStreak(input: {
  reason: ContextCompactionReason;
  hadCheckpoint: boolean;
  previousStreak: number;
  roundsSinceCheckpoint: number;
}): number {
  if (input.reason === "manual" || !input.hadCheckpoint) return 0;
  return input.roundsSinceCheckpoint <= COMPACTION_RAPID_REFILL_MAX_ROUNDS
    ? input.previousStreak + 1
    : 0;
}

/** Reads the streak a checkpoint recorded; absent or malformed reads as 0. */
export function checkpointRapidRefillStreak(details: unknown): number {
  if (!details || typeof details !== "object" || Array.isArray(details)) return 0;
  const value = (details as { rapidRefillStreak?: unknown }).rapidRefillStreak;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Circuit breakers for automatic compaction. Neither limits how often a long
 * turn may compact; they stop the two loops that never converge.
 *
 * - Rapid refill: the streak lives in checkpoint details and the rounds are
 *   counted from the transcript, so it survives a runtime restart. The first
 *   automatic compaction after each user prompt is allowed; a checkpoint that
 *   again refills at once re-opens the breaker for the rest of the turn.
 * - 连续失败时暂停自动压缩。用户点「继续」或发新消息只放行一次，
 *   直到真正保存检查点才清除失败记录。
 *
 * A user's Stop is not a failure, and manual `/compact` is never blocked.
 */
export class CompactionCircuitBreaker {
  private failureStreak = 0;
  private failureBinding: string | undefined;
  private probe = false;

  setUserProbe(allowed: boolean): void {
    this.probe = allowed;
  }

  check(input: {
    reason: ContextCompactionReason;
    bindingKey: string;
    hasCheckpoint: boolean;
    rapidRefillStreak: number;
    roundsSinceCheckpoint: number;
  }): { ok: true } | { ok: false; kind: CompactionPauseKind; message: string } {
    if (input.reason === "manual") return { ok: true };
    if (this.probe) {
      this.probe = false;
      return { ok: true };
    }
    if (
      this.failureStreak >= COMPACTION_FAILURE_STREAK_LIMIT &&
      this.failureBinding === input.bindingKey
    ) {
      return { ok: false, kind: "failures", message: COMPACTION_PAUSED_MESSAGES.failures };
    }
    const refilling =
      input.hasCheckpoint &&
      input.rapidRefillStreak >= COMPACTION_RAPID_REFILL_STREAK_LIMIT &&
      input.roundsSinceCheckpoint <= COMPACTION_RAPID_REFILL_MAX_ROUNDS;
    if (refilling) {
      return { ok: false, kind: "rapid_refill", message: COMPACTION_PAUSED_MESSAGES.rapid_refill };
    }
    return { ok: true };
  }

  recordSuccess(): void {
    this.failureStreak = 0;
    this.failureBinding = undefined;
  }

  recordFailure(reason: ContextCompactionReason, bindingKey: string): void {
    if (reason === "manual") return;
    if (this.failureBinding !== bindingKey) {
      this.failureBinding = bindingKey;
      this.failureStreak = 0;
    }
    this.failureStreak += 1;
  }
}
