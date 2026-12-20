import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { SETTINGS_NAV, resolveSettingsTab, searchSettings } = await import(
  "../src/lib/settings-search.ts"
);
const { parseCompactSettingsTarget } = await import("../src/features/settings/compact-settings-navigation.ts");
const { en } = await import(
  "../../../packages/i18n/src/locales/en/index.ts"
);
const { flattenCatalog } = await import("@pi-desktop/i18n");

const copy = flattenCatalog(en);
const t = (key) => copy[key] ?? key;

test("普通与紧凑设置保留旧入口，搜索锚点落到拆分后的页面", () => {
  assert.equal(resolveSettingsTab("general"), "appearance");
  assert.equal(resolveSettingsTab("ai"), "behavior");
  for (const [legacy, key, tab] of [
    ["general", "sidebarModule.sessions", "appearance"],
    ["general", "sidebarModule.projectNewTask", "appearance"],
    ["general", "sidebarModules", "appearance"],
    ["general", "configTransfer", "system"],
    ["ai", "providerRetryCount", "behavior"],
    ["ai", "preSendCompactIdleMinutes", "chat"],
  ]) {
    const anchor = `settings.${key}`;
    assert.equal(resolveSettingsTab(legacy, anchor), tab);
    assert.deepEqual(parseCompactSettingsTarget(`builtin:${legacy}#${anchor}`), { kind: "builtin", tab, anchor });
    const hits = searchSettings(anchor, (key) => key).filter((hit) => hit.rowKey === anchor);
    assert.deepEqual(hits.map((hit) => hit.tab), [tab]);
  }
});

test("会话设置索引对话显示，不恢复退役项", () => {
  const chat = SETTINGS_NAV.find((entry) => entry.id === "chat");
  assert.ok(chat);
  for (const key of ["showThinking", "subagentStyle", "autoCollapseSettledGroups", "autoCollapseThinking", "smoothStreaming", "inlineVisualizations"]) {
    assert.ok(!chat.keywordKeys.some(entry => entry.startsWith(`settings.${key}`)));
  }

  const titleHits = searchSettings("transcript display", t, {
    developerMode: false,
    includeDevelopmentOnly: false,
  }).filter((hit) => hit.tab === "chat");
  assert.ok(
    titleHits.some((hit) => hit.rowKey === "settings.transcriptDisplayMode"),
    "the transcript-display title is searchable",
  );

  const descriptionHits = searchSettings("assistant process", t, {
    developerMode: false,
    includeDevelopmentOnly: false,
  }).filter((hit) => hit.tab === "chat");
  assert.ok(
    descriptionHits.some(
      (hit) => hit.rowKey === "settings.transcriptDisplayModeDesc",
    ),
    "the transcript-display description is searchable",
  );
});
