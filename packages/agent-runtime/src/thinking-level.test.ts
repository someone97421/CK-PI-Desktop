import { describe, expect, it } from "vitest";
import { clampThinkingLevel as clampPiThinkingLevel } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { agentThinkingLevel, clampThinkingLevel, effectiveThinkingLevel, omitThinkingModel, requestThinkingLevel } from "./thinking-level.js";

describe("simple request thinking normalization", () => {
  const providers = builtinProviders();

  for (const providerId of ["openai", "azure", "openai-codex"]) {
    it(`${providerId} 实际模型不支持 off 时省略而非采用 Pi 的邻近档`, () => {
      const model = providers.find((provider) => provider.id === providerId)
        ?.getModels().find((entry) => entry.id === "gpt-6.1-sol");
      expect(model).toBeDefined();
      if (!model) throw new Error(`Missing ${providerId} GPT-6.1 Sol catalog entry`);
      const effective = clampPiThinkingLevel(model, "off");
      expect(effective).not.toBe("off");
      expect(effectiveThinkingLevel(model, "off")).toBe("omit");
      expect(requestThinkingLevel(model, "off")).toBeUndefined();
      expect(requestThinkingLevel(model, effective)).toBe(effective);
    });
  }

  it("encodes supported off as absent reasoning without changing Agent bookkeeping", () => {
    const model = providers.find((provider) => provider.id === "openai")
      ?.getModels().find((entry) => !entry.reasoning);
    expect(model).toBeDefined();
    if (!model) throw new Error("Missing non-reasoning catalog model");
    expect(effectiveThinkingLevel(model, "off")).toBe("off");
    expect(requestThinkingLevel(model, "off")).toBeUndefined();
    expect(requestThinkingLevel(model, "omit")).toBeUndefined();
    expect(agentThinkingLevel("off")).toBe("off");
  });
});

const reasoning = {
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "high"] as const,
};

describe("session thinking omit", () => {
  it("keeps omit on a reasoning model and maps bookkeeping to off", () => {
    expect(clampThinkingLevel(reasoning, "omit")).toBe("omit");
    expect(agentThinkingLevel("omit")).toBe("off");
    expect(agentThinkingLevel("high")).toBe("high");
  });

  it("非推理模型区分明确支持的 off 和省略", () => {
    const plain = { supportsReasoning: false, supportedThinkingLevels: ["off"] as const };
    expect(clampThinkingLevel(plain, "omit")).toBe("omit");
    expect(clampThinkingLevel(plain, "high")).toBe("omit");
    expect(clampThinkingLevel(plain, "off")).toBe("off");
  });

  it("省略时不让兼容适配器合成关闭开关，不改写绑定", () => {
    const model = { api: "openai-completions" as const, compat: { thinkingFormat: "qwen", supportsReasoningEffort: true } };
    expect(omitThinkingModel(model).compat).toEqual({ thinkingFormat: "openai", supportsReasoningEffort: false });
    expect(model.compat).toEqual({ thinkingFormat: "qwen", supportsReasoningEffort: true });
  });

  it("nulls the off mapping so adapters send no thinking field", () => {
    expect(omitThinkingModel({ thinkingLevelMap: { off: "none", high: "high" } }).thinkingLevelMap).toEqual({
      off: null,
      high: "high",
    });
  });
});
