import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const LOCALES = ["en", "zh-CN"];
const [capsule, shared, css, styles, details, ...catalogs] = await Promise.all([
  read("../src/features/chat/transcript/TurnUsageCapsule.tsx"),
  read("../src/features/chat/transcript/shared.tsx"),
  read("../src/styles/messages.css"),
  read("../src/styles/usage-details.css"),
  read("../src/features/chat/context-usage/UsageDetails.tsx"),
  ...LOCALES.map((locale) => read(`../../../packages/i18n/src/locales/${locale}/index.ts`)),
]);

test("MessageMeta places the capsule immediately after the model chip", () => {
  assert.match(shared, /message-meta-chip model[\s\S]{0,400}?<TurnUsageCapsule/);
  assert.doesNotMatch(shared, /<TurnUsageCapsule[\s\S]{0,200}?message-meta-chip model/);
});

test("the capsule renders only from turn usage and replaces the legacy chip", () => {
  assert.match(shared, /turnUsageBreakdown\(usage\)\.totalTokens > 0/);
  assert.match(shared, /usage && showTurnUsage/);
  assert.match(shared, /estimated=\{streamRate\?\.estimated\}/);
  assert.match(capsule, /const breakdown = turnUsageBreakdown\(usage\)/);
  assert.match(capsule, /turn-usage-duration/);
  assert.match(shared, /taskSegments=\{taskSegments\}/);
  assert.match(details, /chat\.usageSegment/);
  assert.match(capsule, /estimated\s*\?/);
  assert.match(capsule, /chat\.usageThroughputEstimated/);
  assert.match(shared, /const showThroughput = !usage && throughput !== undefined/);
  assert.match(shared, /showThroughput \? \(/);
  assert.match(shared, /!modelId && !showThroughput && !showTurnUsage/);
});

test("the capsule opens shared usage details in a pane-bound dialog", () => {
  assert.match(capsule, /portalToBody\(popover\)/);
  assert.match(capsule, /placeTurnUsage\(trigger\.getBoundingClientRect\(\)/);
  assert.match(capsule, /const usagePane = "\.subagent-transcript-tab, \.main-pane"/);
  assert.match(capsule, /trigger\.closest\(usagePane\)/);
  assert.match(capsule, /aria-haspopup="dialog"/);
  assert.match(capsule, /aria-expanded=\{open\}/);
  assert.match(capsule, /aria-controls=\{open \? panelId : undefined\}/);
  assert.match(capsule, /chat\.usageTurnAria/);
  assert.match(capsule, /role="dialog"/);
  assert.match(shared, /<TurnUsageCapsule[^>]*usageByModel=\{usageByModel\}/);
  assert.match(capsule, /<UsageDetails usage=\{usage\} cost=\{cost\} usageByModel=\{usageByModel\}/);
  assert.match(capsule, /filter\(\(segment\) => segment\.tokens > 0\)/);
  assert.match(details, /usage\.cacheWriteTokens !== undefined/);
});

test("the capsule stays compact and the portaled overlay respects reduced motion", () => {
  assert.match(css, /\.turn-usage-capsule \{[\s\S]*?font-variant-numeric: tabular-nums/);
  assert.match(styles, /\.turn-usage-popover \{[\s\S]*?position: fixed/);
  assert.match(styles, /background: var\(--ds-bg-elevated-opaque\)/);
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transition: none;[\s\S]*?animation: none;/);
  assert.doesNotMatch(styles, /#[\da-f]{3,8}\b/i);
});

test("every locale adds the turn aria label and total label exactly once", () => {
  for (const [index, locale] of LOCALES.entries()) {
    const source = catalogs[index];
    assert.equal((source.match(/"?usageTurnAria"?\s*:/g) ?? []).length, 1, `${locale} defines usageTurnAria once`);
    assert.equal((source.match(/"?usageTotal"?\s*:/g) ?? []).length, 1, `${locale} defines usageTotal once`);
    assert.match(source, /usageByModel:\s*"[^"]+"/);
    assert.match(source, /usageModelCount:\s*"[^"]*\{\{amount\}\}/);
    assert.match(source, /"?usageTurnAria"?\s*:\s*"[^"]*\{\{speed\}\}[^"]*\{\{count\}\}[^"]*"/,
      `${locale} keeps speed and count placeholders`);
  }
});
