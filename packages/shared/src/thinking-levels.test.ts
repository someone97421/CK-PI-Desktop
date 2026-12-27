import { describe, expect, it } from "vitest";
import {
  highestSupportedThinkingLevel,
  initialThinkingLevelForBinding,
  initialThinkingLevelForUnmatchedModel,
  canonicalThinkingLevel,
  isSessionThinkingLevel,
  nearestSupportedThinkingLevel,
  publishedThinkingLevels,
  sessionThinkingMenuLevels,
  bindingDefaultThinkingMenuLevels,
  resolveBindingDefaultThinkingLevel,
} from "./thinking-levels.js";

describe("highestSupportedThinkingLevel", () => {
  it("returns the highest canonical level regardless of provider ordering", () => {
    expect(highestSupportedThinkingLevel(["high", "off", "low"])).toBe("high");
    expect(highestSupportedThinkingLevel(["max", "off", "xhigh"])).toBe("max");
  });

  it("falls back to off when no supported level is published", () => {
    expect(highestSupportedThinkingLevel(undefined)).toBe("off");
    expect(highestSupportedThinkingLevel([])).toBe("off");
  });
});

describe("nearestSupportedThinkingLevel", () => {
  it("keeps a requested level that is enabled", () => {
    expect(nearestSupportedThinkingLevel("low", ["low", "high", "max"])).toBe("low");
  });

  it("walks up first, then down, then off", () => {
    expect(nearestSupportedThinkingLevel("medium", ["low", "high", "max"])).toBe("high");
    expect(nearestSupportedThinkingLevel("max", ["off", "low"])).toBe("low");
    expect(nearestSupportedThinkingLevel("low", [])).toBe("off");
  });
});

for (const initial of [initialThinkingLevelForBinding, initialThinkingLevelForUnmatchedModel]) {
  describe(initial.name, () => {
    it("没有明确默认值时不选最高档，也不自动关闭", () => {
      expect(initial(undefined)).toBe("omit");
      expect(initial(undefined, ["low", "high"])).toBe("omit");
      expect(initial({ thinkingLevels: ["off"] })).toBe("omit");
      expect(initial({ thinkingLevels: [], defaultThinkingLevel: null })).toBe("omit");
      expect(initial({ thinkingLevels: ["low", "max", "high"], defaultThinkingLevel: null })).toBe("omit");
    });

    it("保留显式支持的档位和 omit", () => {
      for (const defaultThinkingLevel of ["off", "low", "high", "max", "omit"] as const) {
        expect(initial({
          thinkingLevels: ["high", "off", "max", "low"], defaultThinkingLevel,
        })).toBe(defaultThinkingLevel);
      }
      expect(initial({ thinkingLevels: ["off"], defaultThinkingLevel: "off" })).toBe("off");
      expect(initial({ thinkingLevels: ["off"], defaultThinkingLevel: "omit" })).toBe("omit");
    });

    it("失效档位不向上或向下替换，也不退到 off", () => {
      expect(initial({ thinkingLevels: ["low", "high", "max"], defaultThinkingLevel: "medium" })).toBe("omit");
      expect(initial({ thinkingLevels: ["off", "low"], defaultThinkingLevel: "max" })).toBe("omit");
      expect(initial({ thinkingLevels: ["off"], defaultThinkingLevel: "high" })).toBe("omit");
      expect(initial({ thinkingLevels: ["high"], defaultThinkingLevel: "off" })).toBe("omit");
    });
  });
}

it("已匹配模型的空绑定不允许从候选档位恢复失效默认值", () => {
  expect(initialThinkingLevelForBinding({ thinkingLevels: [], defaultThinkingLevel: "off" }, ["off"])).toBe("omit");
});

it("未知模型的空绑定尊重候选档位，没有候选限制时可选完整档位", () => {
  for (const defaultThinkingLevel of [null, "off", "high", "omit"] as const) {
    const binding = { thinkingLevels: [], defaultThinkingLevel };
    expect(initialThinkingLevelForUnmatchedModel(binding, ["off"])).toBe(defaultThinkingLevel === "off" ? "off" : "omit");
    expect(initialThinkingLevelForUnmatchedModel(binding)).toBe(defaultThinkingLevel ?? "omit");
  }
});

describe("publishedThinkingLevels", () => {
  it("returns the published levels in canonical order", () => {
    expect(publishedThinkingLevels({
      reasoning: true,
      supportedThinkingLevels: ["high", "off", "low"],
    })).toEqual(["off", "low", "high"]);
  });

  it("derives levels from a published level map when no list exists", () => {
    expect(publishedThinkingLevels({
      reasoning: true,
      thinkingLevelMap: { max: "max", off: "none", minimal: null },
    })).toEqual(["off", "max"]);
  });

  it("不支持推理的目录记录不自动填充绑定档位", () => {
    expect(publishedThinkingLevels({
      reasoning: false,
      supportedThinkingLevels: ["off"],
    })).toEqual([]);
  });

  it("falls back to low/medium/high only for a reasoning model with no level data", () => {
    expect(publishedThinkingLevels({ reasoning: true })).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(publishedThinkingLevels({ reasoning: false })).toEqual([]);
    expect(publishedThinkingLevels(undefined)).toEqual([]);
  });
});

describe("session thinking omit", () => {
  it("accepts omit as a session selector without treating it as a capability", () => {
    expect(isSessionThinkingLevel("omit")).toBe(true);
    expect(isSessionThinkingLevel("high")).toBe(true);
    expect(canonicalThinkingLevel("omit")).toBe("off");
    expect(canonicalThinkingLevel("high")).toBe("high");
    expect(isSessionThinkingLevel("turbo")).toBe(false);
  });

  it("会话与绑定默认值菜单始终首先提供 omit，不凭空添加 off", () => {
    for (const menu of [sessionThinkingMenuLevels, bindingDefaultThinkingMenuLevels]) {
      expect(menu([])).toEqual(["omit"]);
      expect(menu(["off"])).toEqual(["omit", "off"]);
      expect(menu(["high"])).toEqual(["omit", "high"]);
      expect(menu(["low", "high"])).toEqual(["omit", "low", "high"]);
      expect(menu(["off", "high"])).toEqual(["omit", "off", "high"]);
    }
  });

  it("绑定默认值只保留明确支持的选择，不取首档", () => {
    expect(resolveBindingDefaultThinkingLevel("omit", ["low", "high"])).toBe("omit");
    expect(resolveBindingDefaultThinkingLevel("omit", ["off"])).toBe("omit");
    expect(resolveBindingDefaultThinkingLevel(null, ["low", "high"])).toBe("omit");
    expect(resolveBindingDefaultThinkingLevel(null, [])).toBe("omit");
    expect(resolveBindingDefaultThinkingLevel("high", ["low", "high"])).toBe("high");
    expect(resolveBindingDefaultThinkingLevel("off", ["off"])).toBe("off");
    expect(resolveBindingDefaultThinkingLevel("off", [])).toBe("omit");
    expect(resolveBindingDefaultThinkingLevel("low", ["off", "high"])).toBe("omit");
  });
});
