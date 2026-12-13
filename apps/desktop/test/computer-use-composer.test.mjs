import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("原生电脑操作状态条独占工具栏上方一行，两个停止入口都保留草稿", async () => {
  const [composer, toolbar, css] = await Promise.all([
    source("components/Composer.tsx"),
    source("features/chat/composer/ComposerToolbar.tsx"),
    source("styles/computer-use.css"),
  ]);
  const row = composer.slice(composer.indexOf("<ComposerInput"), composer.indexOf("<ComposerToolbar"));
  assert.match(row, /localToolsAllowed && \(\s*<ComputerUseIndicator/);
  assert.doesNotMatch(toolbar, /ComputerUseIndicator/);
  assert.match(css, /\.computer-use-indicator\s*\{[^}]*flex-wrap:\s*wrap/);
  for (const entry of [row, toolbar]) assert.match(entry, /abort\(\{ preserveDraft: hasDraftContent \}\)/);
});

test("停止前核对授权会话与轮次，不在撤销返回时重新调用停止", async () => {
  const indicator = await source("features/computer-use/ComputerUseIndicator.tsx");
  const stop = indicator.slice(indicator.indexOf("const stop = async"));
  assert.match(stop, /grant\.sessionId === sessionId && state\.activeSessionId === sessionId/);
  assert.match(stop, /currentTurnId === turnId/);
  assert.match(stop, /Promise\.allSettled\(\[\s*computerUseApi\.revokeGrant\(grant\.grantId\),\s*ownsTurn \? abort\(\)/);
  assert.equal(stop.match(/\babort\(\)/g)?.length, 1);
  assert.doesNotMatch(stop, /setActive\(null\)/);
});
