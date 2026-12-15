import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CONTEXT_WINDOW_PRESETS,
  MAX_OUTPUT_PRESETS,
  matchPresetIndex,
} from "../src/lib/model-limit-presets.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("preset ladders use exact token counts including the published catalog limits", () => {
  assert.deepEqual(CONTEXT_WINDOW_PRESETS, [
    { label: "128k", tokens: 128_000 },
    { label: "256k", tokens: 256_000 },
    { label: "500k", tokens: 500_000 },
    { label: "1M", tokens: 1_000_000 },
  ]);
  assert.deepEqual(MAX_OUTPUT_PRESETS, [
    { label: "8Ki", tokens: 8_192 },
    { label: "64k", tokens: 64_000 },
    { label: "64Ki", tokens: 65_536 },
    { label: "128k", tokens: 128_000 },
    { label: "384Ki", tokens: 393_216 },
  ]);
});

test("preset labels stay language-neutral tokens", () => {
  for (const preset of [...CONTEXT_WINDOW_PRESETS, ...MAX_OUTPUT_PRESETS]) {
    assert.match(preset.label, /^\d+(?:\.\d+)?(?:k|Ki|M|Mi)$/);
  }
});

test("matchPresetIndex highlights only an exact token count", () => {
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 128_000), 0);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 256_000), 1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 500_000), 2);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 1_000_000), 3);
  assert.equal(matchPresetIndex(MAX_OUTPUT_PRESETS, 8_192), 0);
  assert.equal(matchPresetIndex(MAX_OUTPUT_PRESETS, 393_216), 4);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 1_048_576), -1);
  assert.equal(matchPresetIndex(MAX_OUTPUT_PRESETS, 8_000), -1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 0), -1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, null), -1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, undefined), -1);
});

test("both numeric limit fields wire their own preset ladder", async () => {
  const pane = await read("../src/components/settings/ModelAdvancedSettings.tsx");
  assert.equal(pane.split("<TokenLimitField").length - 1, 2);
  assert.match(pane, /presets=\{CONTEXT_WINDOW_PRESETS\}\s*value=\{binding\.contextWindow\}/);
  assert.match(pane, /presets=\{MAX_OUTPUT_PRESETS\}\s*value=\{binding\.maxTokens\}/);
  assert.match(pane, /contextWindow: tokens,\s*contextWindowSource: "user"/);
  assert.match(pane, /maxTokens: tokens,\s*maxTokensSource: "user"/);
  assert.match(pane, /className="provider-limit-field-head"[\s\S]*?type="number"[\s\S]*?className="provider-limit-presets"/);
  assert.match(pane, /onChange\(Number\(event\.target\.value\) \|\| 0\)/);
  assert.match(pane, /onClick=\{\(\) => onChange\(preset\.tokens\)\}/);
  assert.match(pane, /matchPresetIndex\(presets, value\)/);
  assert.match(pane, /aria-pressed=\{on\}/);
  assert.match(pane, /"provider-thinking-chip",\s*on && "selected"/);
});

test("the preset track styles reuse the segmented-track tokens", async () => {
  const css = await read("../src/styles/model-config.css");
  assert.match(css, /\.provider-limit-presets \{[^}]*grid-auto-flow: column;[^}]*grid-auto-columns: minmax\(0, 1fr\);/);
});
