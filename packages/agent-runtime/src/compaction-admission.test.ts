import { describe, expect, it } from "vitest";
import {
  admitWithRetainedTailLadder,
  checkpointRapidRefillStreak,
  CompactionCircuitBreaker,
  COMPACTION_PAUSED_MESSAGES,
  nextRapidRefillStreak,
  retainedTailBudgetLadder,
} from "./compaction-admission.js";

describe("admitWithRetainedTailLadder", () => {
  const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
  const tail = [user("a".repeat(7_000)), user("b".repeat(7_000)), user("current request")];
  const size = (checkpoint: { retainedTail?: unknown[] }) =>
    80_000 + JSON.stringify(checkpoint.retainedTail ?? []).length;

  it("admits the full checkpoint untouched when it passes", () => {
    const result = admitWithRetainedTailLadder({
      checkpoint: { retainedTail: tail }, measure: () => 99_999, hardLimit: 100_000,
    });
    expect(result).toMatchObject({ ok: true, tailShrunk: false, after: 99_999 });
    if (result.ok) expect(result.checkpoint.retainedTail).toBe(tail);
  });

  it("shrinks only the optional tail, newest message first and kept whole", () => {
    const result = admitWithRetainedTailLadder({
      checkpoint: { retainedTail: tail, summary: "unchanged" },
      measure: size, hardLimit: 88_000,
    });
    expect(result).toMatchObject({ ok: true, tailShrunk: true, checkpoint: { summary: "unchanged" } });
    if (!result.ok) return;
    const kept = result.checkpoint.retainedTail as Array<{ content: string }>;
    expect(kept.at(-1)?.content).toBe("current request");
    expect(kept.length).toBeLessThan(tail.length + 1);
    expect(result.after).toBeLessThan(88_000);
  });

  it("fails without dropping the current request when even that cannot pass", () => {
    const result = admitWithRetainedTailLadder({
      checkpoint: { retainedTail: tail }, measure: () => 100_000, hardLimit: 100_000,
    });
    expect(result).toMatchObject({ ok: false, code: "over_hard_limit", after: 100_000 });
  });

  it("builds a strictly smaller ladder that ends at the current request alone", () => {
    expect(retainedTailBudgetLadder(20_000)).toEqual([10_000, 5_000, 0]);
    expect(retainedTailBudgetLadder(2)).toEqual([1, 0]);
    expect(retainedTailBudgetLadder(0)).toEqual([]);
  });
});

describe("rapid-refill streak", () => {
  it("counts consecutive checkpoints that followed the last one within three rounds", () => {
    expect(nextRapidRefillStreak({ reason: "threshold", hadCheckpoint: false, previousStreak: 0, roundsSinceCheckpoint: 1 })).toBe(0);
    expect(nextRapidRefillStreak({ reason: "threshold", hadCheckpoint: true, previousStreak: 2, roundsSinceCheckpoint: 3 })).toBe(3);
    expect(nextRapidRefillStreak({ reason: "threshold", hadCheckpoint: true, previousStreak: 2, roundsSinceCheckpoint: 4 })).toBe(0);
    expect(nextRapidRefillStreak({ reason: "manual", hadCheckpoint: true, previousStreak: 2, roundsSinceCheckpoint: 1 })).toBe(0);
  });

  it("reads the persisted streak defensively", () => {
    expect(checkpointRapidRefillStreak({ rapidRefillStreak: 3 })).toBe(3);
    for (const details of [undefined, null, [], { rapidRefillStreak: "3" }, { rapidRefillStreak: -1 }, { rapidRefillStreak: 1.5 }]) {
      expect(checkpointRapidRefillStreak(details)).toBe(0);
    }
  });
});

describe("CompactionCircuitBreaker", () => {
  const refill = { reason: "threshold" as const, bindingKey: "A", hasCheckpoint: true, rapidRefillStreak: 3, roundsSinceCheckpoint: 2 };

  it("pauses automatic compaction after three rapid refills, allowing one attempt per new prompt", () => {
    const breaker = new CompactionCircuitBreaker();
    expect(breaker.check(refill)).toEqual({ ok: false, kind: "rapid_refill", message: COMPACTION_PAUSED_MESSAGES.rapid_refill });
    breaker.setUserProbe(true);
    expect(breaker.check(refill)).toEqual({ ok: true });
    expect(breaker.check(refill)).toMatchObject({ ok: false, kind: "rapid_refill" });
    // The prompt's attempt belongs to its first compaction, refilling or not.
    breaker.setUserProbe(true);
    expect(breaker.check({ ...refill, rapidRefillStreak: 0 })).toEqual({ ok: true });
    expect(breaker.check(refill)).toMatchObject({ ok: false, kind: "rapid_refill" });
    expect(breaker.check({ ...refill, roundsSinceCheckpoint: 4 })).toEqual({ ok: true });
    expect(breaker.check({ ...refill, rapidRefillStreak: 2 })).toEqual({ ok: true });
    expect(breaker.check({ ...refill, reason: "manual" })).toEqual({ ok: true });
  });

  it("pauses after three consecutive automatic failures on one binding", () => {
    const breaker = new CompactionCircuitBreaker();
    const first = { ...refill, rapidRefillStreak: 0 };
    for (let i = 0; i < 2; i += 1) breaker.recordFailure("threshold", "A");
    expect(breaker.check(first)).toEqual({ ok: true });
    breaker.recordFailure("overflow", "A");
    expect(breaker.check(first)).toMatchObject({ ok: false, kind: "failures" });
    // 只放行用户主动发起的一次压缩，不清空失败计数。
    breaker.setUserProbe(true);
    breaker.setUserProbe(false);
    expect(breaker.check(first)).toMatchObject({ ok: false, kind: "failures" });
    breaker.setUserProbe(true);
    expect(breaker.check(first)).toEqual({ ok: true });
    expect(breaker.check(first)).toMatchObject({ ok: false, kind: "failures" });
    expect(breaker.check({ ...first, bindingKey: "B" })).toEqual({ ok: true });
    expect(breaker.check({ ...first, reason: "manual" })).toEqual({ ok: true });
    breaker.recordSuccess();
    expect(breaker.check(first)).toEqual({ ok: true });
  });

  it("restarts the failure count when the binding changes and ignores manual failures", () => {
    const breaker = new CompactionCircuitBreaker();
    breaker.recordFailure("threshold", "A");
    breaker.recordFailure("threshold", "A");
    breaker.recordFailure("threshold", "B");
    breaker.recordFailure("manual", "B");
    expect(breaker.check({ ...refill, rapidRefillStreak: 0, bindingKey: "B" })).toEqual({ ok: true });
    expect(breaker.check({ ...refill, rapidRefillStreak: 0, bindingKey: "A" })).toEqual({ ok: true });
  });
});
