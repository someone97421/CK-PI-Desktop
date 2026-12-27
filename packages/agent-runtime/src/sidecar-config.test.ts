import { describe, expect, it } from "vitest";
import {
  normalizeSupportedThinkingLevels,
  normalizeThinkingLevel,
} from "./sidecar-config.js";

describe("sidecar thinking-level boundary", () => {
  it("preserves supported levels from IPC params", () => {
    expect(normalizeThinkingLevel("high")).toBe("high");
    expect(normalizeThinkingLevel("off")).toBe("off");
    expect(normalizeThinkingLevel("omit")).toBe("omit");
  });

  it("缺省或非法参数统一省略", () => {
    expect(normalizeThinkingLevel(undefined)).toBe("omit");
    expect(normalizeThinkingLevel(null)).toBe("omit");
    expect(normalizeThinkingLevel("invalid")).toBe("omit");
    expect(normalizeThinkingLevel(3)).toBe("omit");
  });

  it("normalizes provider capability metadata at the sidecar boundary", () => {
    expect(normalizeSupportedThinkingLevels(undefined, true)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(normalizeSupportedThinkingLevels(["high", "high", "invalid"], true)).toEqual([
      "high",
    ]);
    expect(normalizeSupportedThinkingLevels([], true)).toEqual([]);
    expect(normalizeSupportedThinkingLevels(["high"], false)).toEqual([]);
    expect(normalizeSupportedThinkingLevels(["off"], false)).toEqual(["off"]);
  });
});
