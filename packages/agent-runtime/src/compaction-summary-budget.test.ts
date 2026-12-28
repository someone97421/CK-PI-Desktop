import { describe, expect, it } from "vitest";
import {
  compactionSummaryLimits,
  createSummaryRequestBudget,
  rejectSummaryText,
  SummaryCorrectionAllowance,
  summaryBodyBudget,
  summaryRequestPlan,
  summaryThinkingLevel,
} from "./compaction-summary-budget.js";

describe("工作模型摘要预算", () => {
  it.each([
    [32_000, 8_192, 1_024, 1_536, 614],
    [500_000, undefined, 5_000, 7_500, 3_000],
    [500_000, 16_000, 5_000, 7_500, 3_000],
    [500_000, 128_000, 6_400, 9_600, 3_840],
    [1_000_000, undefined, 8_192, 12_288, 4_915],
    [500_000, 256_000, 8_192, 12_288, 4_915],
  ] as const)("窗口 %i，手动输出 %s", (inputLimit, configuredMaxOutput, target, softLimit, retryTarget) => {
    expect(summaryBodyBudget({ inputLimit, configuredMaxOutput })).toEqual({ target, softLimit, retryTarget });
  });

  it("切换摘要服务只改变实际请求额度", () => {
    for (const modelMaxTokens of [1_500, 128_000]) {
      const budget = createSummaryRequestBudget({ inputLimit: 500_000 }, {
        hardLimit: 950_000, requestHeadroom: 50_000, modelMaxTokens,
      });
      expect(budget.body).toEqual({ target: 5_000, softLimit: 7_500, retryTarget: 3_000 });
      expect(budget.limits.legacyOutput).toBe(modelMaxTokens);
    }
  });
});

describe("compactionSummaryLimits (#3099)", () => {
  it("caps the reported 265K session at 8 192 tokens instead of 53 000", () => {
    // contextWindow 265 000, maxTokens 128 000 → headroom 66 250, hardLimit 198 750.
    const limits = compactionSummaryLimits({ hardLimit: 198_750, requestHeadroom: 66_250, modelMaxTokens: 128_000 });
    expect(limits).toEqual({ summaryCap: 8_192, fileCap: 1_024, legacyOutput: 53_000 });
  });

  it("scales with the window between the floor and the ceiling", () => {
    // 100K window: 5% of 83 616 is 4 180.
    expect(compactionSummaryLimits({ hardLimit: 83_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 }))
      .toEqual({ summaryCap: 4_180, fileCap: 522, legacyOutput: 8_192 });
  });

  it("keeps a usable floor on a small window, but never exceeds the model's own output", () => {
    // 32K window: 5% of 15 616 is 780, below the 2 048 floor.
    expect(compactionSummaryLimits({ hardLimit: 15_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 }).summaryCap)
      .toBe(2_048);
    expect(compactionSummaryLimits({ hardLimit: 15_616, requestHeadroom: 16_384, modelMaxTokens: 1_500 }))
      .toEqual({ summaryCap: 1_500, fileCap: 187, legacyOutput: 1_500 });
  });

  it("does not truncate summary output when normal request headroom is narrowed (#3114)", () => {
    // 32K window with decoupled 8% request safety headroom (2 560) still gets a 2 048 summary cap
    // and full 6 400-token output allowance (enough for bodyCap + low reasoning reserve).
    const small = compactionSummaryLimits({
      contextWindow: 32_000,
      hardLimit: 29_440,
      requestHeadroom: 2_560,
      modelMaxTokens: 8_192,
    });
    expect(small).toEqual({ summaryCap: 2_048, fileCap: 256, legacyOutput: 6_400 });

    // 272K / 105K with 5% request safety headroom (13 600) keeps full 8 192 summary cap.
    const large = compactionSummaryLimits({
      contextWindow: 272_000,
      hardLimit: 258_400,
      requestHeadroom: 13_600,
      modelMaxTokens: 105_000,
    });
    expect(large).toEqual({ summaryCap: 8_192, fileCap: 1_024, legacyOutput: 54_400 });
  });
});

describe("summary request output ceiling", () => {
  it("保留已选择的思考等级", () => {
    expect(summaryThinkingLevel({ reasoning: true }, "xhigh")).toBe("xhigh");
    expect(summaryThinkingLevel({ reasoning: true }, "high")).toBe("high");
    expect(summaryThinkingLevel({ reasoning: true }, "minimal")).toBe("minimal");
    expect(summaryThinkingLevel({ reasoning: true }, "off")).toBeUndefined();
    expect(summaryThinkingLevel({ reasoning: false }, "high")).toBeUndefined();
  });

  it("reserves reasoning on top of the body only where reasoning shares the ceiling", () => {
    const completions = { api: "openai-completions", reasoning: true } as const;
    expect(summaryRequestPlan(completions, "low", 4_096, 53_000)).toEqual({ thinking: "low", bodyCap: 4_096, maxTokens: 8_192 });
    expect(summaryRequestPlan({ api: "openai-responses", reasoning: true }, "minimal", 4_096, 53_000))
      .toEqual({ thinking: "minimal", bodyCap: 4_096, maxTokens: 6_144 });
    expect(summaryRequestPlan(completions, undefined, 4_096, 53_000))
      .toEqual({ thinking: undefined, bodyCap: 4_096, maxTokens: 8_192 });
    for (const api of ["anthropic-messages", "bedrock-converse-stream"] as const) {
      expect(summaryRequestPlan({ api, reasoning: true }, "low", 4_096, 53_000).maxTokens).toBe(4_096);
    }
    expect(summaryRequestPlan({ api: "openai-completions", reasoning: false }, undefined, 4_096, 53_000))
      .toEqual({ thinking: undefined, bodyCap: 4_096, maxTokens: 4_096 });
  });

  it("keeps the reasoning reserve when the model's own output limit is tight", () => {
    const completions = { api: "openai-completions", reasoning: true } as const;
    expect(summaryRequestPlan(completions, "low", 4_096, 6_144)).toEqual({ thinking: "low", bodyCap: 4_096, maxTokens: 6_144 });
    // 预算不足时省略思考，不自动降档；明确选择 minimal 则仍可用。
    expect(summaryRequestPlan(completions, "low", 2_048, 4_500)).toEqual({ thinking: undefined, bodyCap: 2_048, maxTokens: 4_500 });
    expect(summaryRequestPlan(completions, "minimal", 2_048, 4_500)).toEqual({ thinking: "minimal", bodyCap: 2_048, maxTokens: 4_096 });
    expect(summaryRequestPlan(completions, "low", 2_048, 2_500)).toEqual({ thinking: undefined, bodyCap: 2_048, maxTokens: 2_500 });
  });
});

describe("rejectSummaryText", () => {
  it("accepts a complete summary within the cap", () => {
    expect(rejectSummaryText("## Goal\nShip.", "stop", 100)).toBeUndefined();
  });

  it("有可靠拆分时按当次输出减思考计量，不因中文估算偏大而重写", () => {
    const text = "压".repeat(4_300);
    expect(rejectSummaryText(text, "stop", 4_096, { output: 4_060, reasoning: 95 })).toBeUndefined();
    expect(rejectSummaryText(text, "stop", 4_096, { output: 4_680, reasoning: 354 })).toEqual({ kind: "oversized", tokens: 4_326 });
    expect(rejectSummaryText(text, "length", 4_096, { output: 4_060, reasoning: 95 })?.kind).toBe("truncated");
    expect(rejectSummaryText(" ", "stop", 4_096, { output: 100, reasoning: 10 })?.kind).toBe("empty");
  });

  it("用量缺失、占位或矛盾时按原文估算", () => {
    for (const usage of [{ output: 10 }, { output: 0, reasoning: 0 }, { output: 60, reasoning: 70 }, { output: NaN, reasoning: 1 }]) {
      expect(rejectSummaryText("压".repeat(1_000), "stop", 800, usage)?.kind).toBe("oversized");
    }
  });

  it("rejects empty, length-truncated, and oversized summaries", () => {
    expect(rejectSummaryText("  ", "stop", 100)?.kind).toBe("empty");
    expect(rejectSummaryText("", "length", 100)?.kind).toBe("empty");
    expect(rejectSummaryText("## Goal\nShip the fix and then", "length", 100)?.kind).toBe("truncated");
    expect(rejectSummaryText("x".repeat(3_600), "stop", 1_000)).toEqual({ kind: "oversized", tokens: 1_029 });
  });

  it("charges CJK text at its real cost", () => {
    // 1 000 Han characters are ~1 000 tokens, not 1 000 / 3.5.
    expect(rejectSummaryText("压".repeat(1_000), "stop", 800)?.kind).toBe("oversized");
  });
});

describe("SummaryCorrectionAllowance", () => {
  it("grants exactly one correction per logical compaction", () => {
    const allowance = new SummaryCorrectionAllowance();
    expect(allowance.spent).toBe(false);
    expect(allowance.take()).toBe(true);
    expect(allowance.take()).toBe(false);
    expect(allowance.spent).toBe(true);
  });
});
