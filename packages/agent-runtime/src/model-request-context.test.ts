import { describe, expect, it } from "vitest";
import type { AgentContext } from "@earendil-works/pi-agent-core";
import { nextAutoCompactAt, prepareModelRequestContext, validateModelRequestContext, LocalContextLimitError } from "./model-request-context.js";
import { contextBudgetFor } from "./context-budget.js";
import { classifyAgentError } from "./agent-errors.js";

const context: AgentContext = { messages: [], tools: [] };
function fixture() {
  let tokens = 95;
  let compactions = 0;
  const setTokens = (value: number) => { tokens = value; };
  const budget = () => ({ ...contextBudgetFor({ contextWindow: 1000, maxTokens: 100 }, []), tokens, hardLimit: 100, autoCompactAt: 90 });
  const preparation = {
    enabled: true, requested: false, budget,
    compact: async () => { compactions++; setTokens(95); return { ok: true }; },
  };
  const validation = { context, enabled: true, budget, prepare: (value: AgentContext) => value, remind: (value: AgentContext) => value };
  return { preparation, validation, setTokens, compactions: () => compactions };
}

describe("final selected-model context", () => {
  it("accepts a checkpoint that fits the hard budget without repeating soft-threshold compaction", async () => {
    const f = fixture();
    await prepareModelRequestContext(f.preparation);
    expect(validateModelRequestContext(f.validation)).toBe(context);
    expect(f.compactions()).toBe(1);
  });
  it("超过软阈值的检查点在多轮请求间保持固定增长线，达到时再压一次", async () => {
    const f = fixture();
    const input = { ...f.preparation, checkpointTokens: 95 };
    for (const tokens of [95, 95, 96, 97]) {
      f.setTokens(tokens);
      await prepareModelRequestContext(input);
    }
    expect(f.compactions()).toBe(0);
    f.setTokens(98);
    await prepareModelRequestContext(input);
    expect(f.compactions()).toBe(1);
    await prepareModelRequestContext({ ...input, requested: true });
    expect(f.compactions()).toBe(2);
  });
  it("低水位恢复默认线，增长量封顶 8192，换小窗口不越过硬上限", () => {
    const budget = { ...fixture().preparation.budget(), hardLimit: 190_000, autoCompactAt: 160_000 };
    expect(nextAutoCompactAt(budget, 159_999)).toBe(160_000);
    expect(nextAutoCompactAt(budget, 160_000)).toBe(168_192);
    expect(nextAutoCompactAt(budget, 189_999)).toBe(190_000);
    expect(nextAutoCompactAt(budget, 200_000)).toBe(160_000);
  });
  it("counts declarations, steering and the request-only reminder before the guard", () => {
    const f = fixture(); f.setTokens(80);
    f.validation.prepare = value => { f.setTokens(85); return value; };
    f.validation.remind = value => { f.setTokens(101); return value; };
    let thrown: unknown;
    try {
      validateModelRequestContext({ ...f.validation, enabled: false });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LocalContextLimitError);
    expect(thrown).toHaveProperty("message", expect.stringContaining("CONTEXT_TOO_LARGE"));
    expect(classifyAgentError(thrown)).toMatchObject({
      code: "CONTEXT_TOO_LARGE", retriable: false, details: { origin: "local" },
    });
    expect(f.compactions()).toBe(0);
  });
  it.each(["failed", "throw", "oversized"])("compaction outcome %s is terminal and local", async kind => {
    const f = fixture();
    f.setTokens(101);
    const attempt = async () => {
      await prepareModelRequestContext({ ...f.preparation, compact: async () => {
        if (kind === "throw") throw new Error("fetch failed");
        return kind === "failed" ? { ok: false, message: "checkpoint write failed" } : { ok: true };
      } });
      return validateModelRequestContext(f.validation);
    };
    const result = attempt();
    await expect(result).rejects.toThrow("CONTEXT_COMPACTION_FAILED");
    await expect(result.catch(classifyAgentError)).resolves.toMatchObject({
      code: "CONTEXT_COMPACTION_FAILED", retriable: false, details: { origin: "local" },
    });
  });
  it("软阈值压缩失败保留原文，本回合不反复尝试，触及硬上限不能跳过", async () => {
    const f = fixture();
    const fail = async () => ({ ok: false, message: "summary unavailable" });
    await expect(prepareModelRequestContext({ ...f.preparation, compact: fail })).resolves.toBeUndefined();
    expect(validateModelRequestContext(f.validation)).toBe(context);
    await prepareModelRequestContext({ ...f.preparation, deferred: true });
    expect(f.compactions()).toBe(0);
    f.setTokens(100);
    await expect(prepareModelRequestContext({ ...f.preparation, deferred: true, compact: fail })).rejects.toThrow("summary unavailable");
  });
  it("preserves Stop while compaction is pending", async () => {
    const f = fixture(); const controller = new AbortController();
    const error = await prepareModelRequestContext({ ...f.preparation, signal: controller.signal,
      compact: async () => { controller.abort(); return { ok: true }; },
    }).catch((value: unknown) => value);
    expect(classifyAgentError(error)).toMatchObject({ code: "TURN_ABORTED", retriable: false });
  });
});
