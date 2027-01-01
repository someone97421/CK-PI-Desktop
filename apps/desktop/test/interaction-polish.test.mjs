import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();

test("high-traffic chrome uses shared motion tokens on hover fills", () => {
  for (const selector of [
    ".jump-latest-btn",
    ".stop-btn",
    ".composer-plus-item",
    ".search-item",
    ".footer-action",
    ".notification-item",
    ".work-panel-subagent-back",
  ]) {
    // Match the selector anywhere in a rule's selector list, and require the
    // transition inside that rule's own body — a shared list is as valid as a
    // standalone block.
    const re = new RegExp(
      `${selector.replace(/\./g, "\\.")}[^{}]*\\{[^}]*transition:[^;]*var\\(--motion-duration-fast\\)`,
    );
    assert.match(styles, re, `${selector} should transition with motion tokens`);
  }
});

test("empty-home stack gap stays within the 24px workstation ceiling", () => {
  // The resizing override also mentions `.home-stack-inner`; pin the
  // standalone rule so this check does not bind to `transition: none`.
  const block = styles.match(/^\.home-stack-inner\s*\{[\s\S]*?\}/m)?.[0] ?? "";
  assert.match(block, /gap:\s*(?:1[0-9]px|2[0-4]px)/);
  assert.doesNotMatch(block, /gap:\s*2[5-9]px|gap:\s*[3-9]\dpx/);
});

test("所有平台均使用透明轨道，悬停、聚焦或滚动时显示细滑块", () => {
  assert.match(
    styles,
    /^::-webkit-scrollbar\s*\{[^}]*width:\s*6px;[^}]*height:\s*6px;[^}]*background:\s*transparent;/m,
  );
  assert.match(styles, /^::-webkit-scrollbar-track,\s*::-webkit-scrollbar-corner\s*\{\s*background:\s*transparent;/m);
  assert.match(
    styles,
    /^::-webkit-scrollbar-thumb\s*\{\s*background:\s*transparent;/m,
  );
  // Revealed by the owning scroller's hover/focus state or scroll-reveal mark.
  assert.match(
    styles,
    /^:hover::-webkit-scrollbar-thumb,\s*:focus-within::-webkit-scrollbar-thumb,\s*\[data-scrolling\]::-webkit-scrollbar-thumb\s*\{[^}]*color-mix\([^;]*16%/m,
  );
  // Strengthens under the pointer and while dragged.
  assert.match(
    styles,
    /^::-webkit-scrollbar-thumb:hover,\s*::-webkit-scrollbar-thumb:active\s*\{[^}]*color-mix\([^;]*28%/m,
  );
});

test("聊天滚动条固定宽命中区，靠近或拖动时可见宽度从 4px 变为 12px", () => {
  assert.match(styles, /:is\(\.thread-scroll, \.subagent-transcript-scroll\)::-webkit-scrollbar:vertical\s*\{\s*width: 18px;/);
  assert.match(styles, /::-webkit-scrollbar-thumb:vertical\s*\{\s*border-width: 1px 7px;\s*border-radius: 9px \/ 3px;/);
  assert.match(styles, /::-webkit-scrollbar-thumb:vertical:hover,[^{}]*::-webkit-scrollbar-thumb:vertical:active\s*\{\s*border-width: 1px 3px;\s*border-radius: 9px \/ 7px;/);
});

test("除工具栏和隐藏滚动条的子代理横栏外，不覆盖 WebKit 滚动条伪元素", () => {
  const css = styles.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /@supports selector\(::-webkit-scrollbar\)\s*\{\s*\.composer-toolbar-scroll\s*\{\s*scrollbar-width: auto;\s*scrollbar-color: auto;/);
  assert.match(css, /\.subagent-strip-scroll::-webkit-scrollbar\s*\{\s*display: none;/);
  assert.doesNotMatch(css.replace(/\.(?:composer-toolbar-scroll|subagent-strip-scroll)\s*\{[^{}]*\}/g, ""), /scrollbar-(width|color)\s*:/);
});

test("渲染入口在所有平台启用滚动提示", async () => {
  const main = await readFile(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.match(main, /import \{ installScrollbarReveal \} from "\.\/lib\/scrollbar-reveal";/);
  assert.match(main, /^  if \(!preview\) installScrollbarReveal\(document\);$/m);
});

test("all renderer scrollbars share the compact reveal contract", () => {
  assert.doesNotMatch(styles, /\.sidebar-session-groups[^{}]*::-webkit-scrollbar/);
  assert.doesNotMatch(styles, /--sidebar-scrollbar-thumb-hover/);
  assert.match(styles, /:focus-within::-webkit-scrollbar-thumb/);
});
