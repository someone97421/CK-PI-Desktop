import { describe, expect, it } from "vitest";
import { isSubagentStyle, resolveSubagentStyle } from "./subagent-style.js";

describe("子代理显示", () => {
  it.each([undefined, "bar", "rows", "transcript", "unknown"])("配置 %s 使用对话拓扑", (style) => {
    expect(resolveSubagentStyle({ subagentStyle: style })).toBe("transcript");
    expect(isSubagentStyle(style)).toBe(style === "transcript");
  });
});
