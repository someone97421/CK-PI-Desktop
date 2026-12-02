import { describe, expect, it } from "vitest";
import { isSubagentStyle, resolveSubagentStyle } from "./subagent-style.js";

describe("subagent style", () => {
  it("accepts the three supported settings values", () => {
    expect(isSubagentStyle("transcript")).toBe(true);
    expect(isSubagentStyle("rows")).toBe(true);
    expect(isSubagentStyle("bar")).toBe(true);
  });

  it("preserves the configured bar or row layout", () => {
    const settings = Object.freeze({ subagentStyle: "bar" });
    expect(resolveSubagentStyle(settings)).toBe("bar");
    expect(resolveSubagentStyle({ subagentStyle: "rows" })).toBe("rows");
  });

  it("keeps the topology for missing, explicit or unknown styles", () => {
    expect(resolveSubagentStyle()).toBe("transcript");
    expect(resolveSubagentStyle({ subagentStyle: "transcript" })).toBe("transcript");
    expect(resolveSubagentStyle({ subagentStyle: "unknown" })).toBe("transcript");
  });
});
