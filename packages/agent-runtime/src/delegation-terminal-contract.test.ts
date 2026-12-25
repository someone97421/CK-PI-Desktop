import { describe, expect, it } from "vitest";
import { safeDelegationFailure, terminalDelegationResult } from "./delegation-report.js";
import type { SubagentRunResult } from "./subagent.js";

const repeated = { count: 3, code: "PROVIDER_RATE_LIMITED" };
const base: SubagentRunResult = {
  agentName: "tester", modelId: "local", thinkingLevel: "off", status: "completed",
  turns: 12, toolCalls: 30, report: "42 assertions, 2 failed.",
};
const run = { delegationId: "d3", stopRequested: false };
const raw = "private fixture provider response";

describe("terminal report boundaries", () => {
  it("delivers negative business findings without inheriting a recovered provider error", () => {
    const result = terminalDelegationResult(run, { ...base, error: { code: repeated.code, message: raw } });
    expect(result).toEqual({ ...base, reportKind: "final" });
  });
  it("does not promote system notes to a successful report", () => {
    const result = terminalDelegationResult(run, { ...base, report: "  " }, ["Worktree retained"]);
    expect(result).toMatchObject({ status: "failed", reportKind: "diagnostic", error: { code: "SUBAGENT_NO_REPORT" } });
    expect(result.report).toContain("Worktree retained");
  });
  it("caps long output but preserves both ends without inventing a model failure", () => {
    const report = `start${"x".repeat(12_000)}end`;
    const result = terminalDelegationResult(run, { ...base, report });
    expect(result.report).toHaveLength(12_000);
    expect(result.report).toMatch(/^start.*truncated.*end$/s);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
  });
  it("超时保留部分输出与诊断", () => {
    const result = terminalDelegationResult(run, { ...base, status: "timed_out" });
    expect(result).toMatchObject({ report: base.report, reportKind: "partial", error: { code: "SUBAGENT_TIMEOUT" } });
  });
  it("honors a user stop even if a parent interruption and a provider error race it", () => {
    const result = terminalDelegationResult({ ...run, stopRequested: true, parentErrorInterrupted: true },
      { ...base, status: "failed", error: { code: repeated.code, message: raw } });
    expect(result).toMatchObject({ status: "aborted", reportKind: "partial", report: base.report });
    expect(result.error).toBeUndefined();
  });
  it.each(["__proto__", "constructor", "toString", "UNKNOWN_VENDOR", repeated.code])("sanitizes %s diagnostics", code => {
    const diagnostic = safeDelegationFailure({ code, message: raw, resumeId: "bad\nvalue", charactersProduced: -1 });
    expect(diagnostic).toEqual({ code: code === repeated.code ? code : "SUBAGENT_UNKNOWN_FAILURE", message: expect.any(String) });
    expect(diagnostic.message.length).toBeGreaterThan(0);
    expect(diagnostic.message.length).toBeLessThanOrEqual(512);
    expect(diagnostic.message).not.toContain(raw);
  });
});
