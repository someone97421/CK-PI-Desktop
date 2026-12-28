import { describe, expect, it } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AUTO_COMPACTION_TRIGGER_RATIO,
  automaticCompactionThresholdFor,
  COMPACTION_MAX_KEEP_RECENT_TOKENS,
  COMPACTION_MIN_KEEP_RECENT_TOKENS,
  COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
  contextBudgetFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget,
} from "./context-budget.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
} from "./provider-binding.js";

describe("contextBudgetFor", () => {
  it("derives separated hard limit and PI-Desktop automatic trigger independent of maxTokens", () => {
    expect(contextBudgetFor({ contextWindow: 256_000, maxTokens: 32_000 }, []))
      .toEqual({
        tokens: 0,
        contextWindow: 256_000,
        inputLimit: 256_000,
        hardLimit: 243_200,
        autoCompactAt: 230_400,
        requestHeadroom: 12_800,
        keepRecentTokens: 48_640,
      });
  });

  it.each([
    [32_000, 1_000, 28_800],
    [64_000, 16_000, 51_200],
    [131_072, 32_768, 104_858],
    [272_000, 32_768, 239_232],
    [272_000, 105_000, 217_600],
    [1_000_000, 105_000, 895_000],
  ])("两种内置策略按窗口 %i 和显式输出 %i 计算触发线 %i", (contextWindow, configuredMaxOutput, autoCompactAt) => {
    const model = { contextWindow, maxTokens: 8_192 };
    const expected = { ...contextBudgetLimitsFor(model), configuredMaxOutput, autoCompactAt };
    for (const strategy of [undefined, "pi-desktop", "codex"]) {
      const limits = contextBudgetLimitsFor({ ...model, configuredMaxOutput }, strategy);
      expect(limits).toEqual(expected);
      expect(automaticCompactionThresholdFor(limits, strategy)).toBe(autoCompactAt);
      expect(limits.autoCompactAt).toBeLessThan(limits.hardLimit);
    }
  });

  it("指定策略时仍优先采用预算中的触发线，仅有硬上限时保留兜底", () => {
    const limits = contextBudgetLimitsFor({ contextWindow: 272_000 });
    expect(automaticCompactionThresholdFor({ ...limits, autoCompactAt: 220_000 }, "codex")).toBe(220_000);
    expect(automaticCompactionThresholdFor({ hardLimit: 101 })).toBe(90);
    expect(AUTO_COMPACTION_TRIGGER_RATIO).toBe(0.9);
    expect(automaticCompactionThresholdFor({ hardLimit: 1 })).toBe(1);
  });

  it.each([8_192, 16_384, 32_768, 65_536, 105_000, 500_000, undefined, Number.NaN, 0])(
    "keeps 272K auto-compaction thresholds and hard limit invariant for maxTokens=%s",
    (maxTokens) => {
      const piLimits = contextBudgetLimitsFor({ contextWindow: 272_000, maxTokens }, "pi-desktop");
      const codexLimits = contextBudgetLimitsFor({ contextWindow: 272_000, maxTokens }, "codex");
      expect(piLimits.autoCompactAt).toBe(244_800);
      expect(codexLimits.autoCompactAt).toBe(244_800);
      expect(piLimits.hardLimit).toBe(258_400);
      expect(codexLimits.hardLimit).toBe(258_400);
      expect(Number.isNaN(piLimits.autoCompactAt)).toBe(false);
      expect(Number.isNaN(piLimits.hardLimit)).toBe(false);
    },
  );

  it("handles non-round context windows and independent input limits accurately", () => {
    const nonRoundPi = contextBudgetLimitsFor({ contextWindow: 131_072, maxTokens: 32_768 }, "pi-desktop");
    const nonRoundCodex = contextBudgetLimitsFor({ contextWindow: 131_072, maxTokens: 32_768 }, "codex");
    expect(Number.isInteger(nonRoundPi.autoCompactAt)).toBe(true);
    expect(nonRoundPi.autoCompactAt).toBe(117_964);
    expect(nonRoundCodex.autoCompactAt).toBe(Math.floor(131_072 * 0.9));

    // Independent input limit (e.g. models.dev limit.input < contextWindow)
    const inputCappedPi = contextBudgetLimitsFor(
      { contextWindow: 272_000, limit: { input: 200_000 }, maxTokens: 105_000, configuredMaxOutput: 32_000 },
      "pi-desktop",
    );
    const inputCappedCodex = contextBudgetLimitsFor(
      { contextWindow: 272_000, inputLimit: 200_000, maxTokens: 105_000 },
      "codex",
    );
    expect(inputCappedPi.contextWindow).toBe(272_000);
    expect(inputCappedPi.inputLimit).toBe(200_000);
    expect(inputCappedPi.hardLimit).toBe(190_000);
    expect(inputCappedPi.autoCompactAt).toBe(168_000);
    expect(inputCappedCodex.hardLimit).toBe(190_000);
    expect(inputCappedCodex.autoCompactAt).toBe(180_000);

    const configured = contextBudgetLimitsFor(
      { contextWindow: 400_000, catalogContextWindow: 200_000, maxTokens: 64_000 },
      "pi-desktop",
    );
    expect(configured.contextWindow).toBe(400_000);
    expect(configured).toEqual(contextBudgetLimitsFor({ contextWindow: 400_000, maxTokens: 64_000 }, "pi-desktop"));
  });

  it("clamps the small-window reserve and retained tail for a 32K window", () => {
    expect(contextBudgetLimitsFor({ contextWindow: 32_000, maxTokens: 8_000 }))
      .toEqual({
        contextWindow: 32_000,
        inputLimit: 32_000,
        hardLimit: 29_440,
        autoCompactAt: 28_800,
        requestHeadroom: 2_560,
        keepRecentTokens: 8_000,
      });
  });

  it("未显式配置输出时两种策略均使用 64K 窗口的 90%", () => {
    expect(contextBudgetLimitsFor({ contextWindow: 64_000, maxTokens: 16_000 }))
      .toEqual({
        contextWindow: 64_000,
        inputLimit: 64_000,
        hardLimit: 59_904,
        autoCompactAt: 57_600,
        requestHeadroom: 4_096,
        keepRecentTokens: 11_980,
      });
    expect(contextBudgetLimitsFor({ contextWindow: 64_000, maxTokens: 16_000 }, "codex").autoCompactAt)
      .toBe(57_600);
  });

  it("falls back to the package defaults when the model reports no window", () => {
    const budget = contextBudgetLimitsFor({});
    const fallback = contextBudgetLimitsFor({
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
    });

    expect(budget).toEqual(fallback);
    expect(budget.contextWindow).toBe(128_000);
    expect(budget.hardLimit).toBe(121_600);
    expect(budget.autoCompactAt).toBe(115_200);
    expect(budget.requestHeadroom).toBe(6_400);
    expect(budget.keepRecentTokens).toBe(24_320);
  });

  it("caps the retained tail on a very large window", () => {
    const budget = contextBudgetLimitsFor({
      contextWindow: 1_048_576,
      maxTokens: 64_000,
    });

    expect(budget.hardLimit).toBe(996_147);
    expect(budget.autoCompactAt).toBe(943_718);
    // Without the cap a 1M window would carry ~199K tokens forward.
    expect(budget.keepRecentTokens).toBe(COMPACTION_MAX_KEEP_RECENT_TOKENS);
  });

  it("never lets the retained tail exceed half of the hard limit", () => {
    for (const contextWindow of [
      1, 100, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 200_000, 256_000,
      1_048_576, 2_000_000,
    ]) {
      const budget = contextBudgetLimitsFor({ contextWindow });

      expect(budget.hardLimit).toBeGreaterThan(0);
      // A one-token window is degenerate: it can reserve nothing and still has
      // to leave a positive limit behind, so headroom may legitimately be zero.
      expect(budget.requestHeadroom).toBeGreaterThanOrEqual(0);
      expect(budget.requestHeadroom).toBeLessThan(contextWindow);
      expect(budget.keepRecentTokens).toBeGreaterThan(0);
      expect(budget.keepRecentTokens).toBeLessThanOrEqual(
        Math.max(1, Math.floor(budget.hardLimit * 0.5)),
      );
      expect(budget.keepRecentTokens).toBeLessThanOrEqual(
        COMPACTION_MAX_KEEP_RECENT_TOKENS,
      );
      // The minimum only applies while half the budget can still cover it.
      if (budget.hardLimit * 0.5 >= COMPACTION_MIN_KEEP_RECENT_TOKENS) {
        expect(budget.keepRecentTokens).toBeGreaterThanOrEqual(
          COMPACTION_MIN_KEEP_RECENT_TOKENS,
        );
      }
    }
  });

  it("counts the estimated tokens of the supplied context", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "count these tokens", timestamp: 1 },
    ];

    const empty = contextBudgetFor({ contextWindow: 256_000 }, []);
    const filled = contextBudgetFor({ contextWindow: 256_000 }, messages);

    expect(empty.tokens).toBe(0);
    expect(filled.tokens).toBeGreaterThan(0);
    // Only `tokens` depends on the messages; the thresholds are window-derived.
    expect({ ...filled, tokens: 0 }).toEqual(empty);
  });
});

describe("retainedUserMessageBudget", () => {
  it("uses the flat cap when the budget can afford it", () => {
    expect(retainedUserMessageBudget({ hardLimit: 224_000 })).toBe(
      COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
    );
  });

  it("clamps against half of the hard limit on a small window", () => {
    expect(retainedUserMessageBudget({ hardLimit: 16_000 })).toBe(8_000);
    expect(retainedUserMessageBudget({ hardLimit: 2_000 })).toBe(1_000);
  });

  it("stays positive when half the budget rounds to zero", () => {
    expect(retainedUserMessageBudget({ hardLimit: 1 })).toBe(1);
  });
});

describe("hosted search target model threading", () => {
  /** A Responses model carrying the identity an adapter stamps. */
  const model = (id: string): Model<"openai-responses"> => ({
    id,
    name: "test",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "http://localhost",
    reasoning: false,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });

  const searchHistory = (modelId: string, size: number): AssistantMessage => ({
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: modelId,
    content: [
      {
        type: "hostedSearch",
        phase: "web_search_call",
        blockId: "search_fixture",
        wire: {
          type: "web_search_call",
          id: "search_fixture",
          status: "completed",
          action: { type: "search", query: "a".repeat(size) },
        },
      },
    ],
    timestamp: 1,
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  it("charges the search history the target model replays", () => {
    const target = model("gpt-test");
    const small = contextBudgetFor(target, [searchHistory("gpt-test", 100)]).tokens;
    const large = contextBudgetFor(target, [searchHistory("gpt-test", 10_100)])
      .tokens;
    expect(small).toBeGreaterThan(0);
    expect(large - small).toBe(
      Math.ceil(10_100 / 3.5) - Math.ceil(100 / 3.5),
    );
  });

  it("charges nothing for search the target model cannot replay", () => {
    // The Responses adapter replays `web_search_call` items only for the model
    // that produced them: the request carries nothing for another id, so the
    // budget must not count it either.
    expect(
      contextBudgetFor(model("gpt-test"), [searchHistory("other-model", 10_000)])
        .tokens,
    ).toBe(0);
  });

  it("stays conservative when the caller has partial model facts", () => {
    // Window facts alone say nothing about which items the provider replays;
    // charging them keeps the hard limit safe.
    const tokens = contextBudgetFor(
      { contextWindow: 200_000, maxTokens: 8_192 },
      [searchHistory("other-model", 10_000)],
    ).tokens;
    expect(tokens).toBeGreaterThan(2_000);
  });

  it("derives the same thresholds from a full model as from its window facts", () => {
    const full = model("gpt-test");
    expect(contextBudgetLimitsFor(full)).toEqual(
      contextBudgetLimitsFor({
        contextWindow: full.contextWindow,
        maxTokens: full.maxTokens,
      }),
    );
  });
});
