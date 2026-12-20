import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const { searchSettings } = await import("../src/lib/settings-search.ts");
const { en } = await import("../../../packages/i18n/src/locales/en/index.ts");
const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
const { flattenCatalog } = await import("../../../packages/i18n/src/locale-info.ts");
const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });

const retired = {
  scheduledTasksEnabled: false,
  radialMenu: { enabled: true },
};

test("old settings load without retired preferences and unrelated edits still save", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const stored = { ...retired, theme: "light", transcriptDisplayMode: "flat", keepCommandsExpanded: false };
    for (const read of [main.normalizeSettings, renderer.normalizeSettings]) {
      const displayed = read(stored);
      assert.equal(displayed.transcriptDisplayMode, "flat");
      for (const key of Object.keys(retired)) assert.equal(Object.hasOwn(displayed, key), false, key);
      assert.equal(displayed.theme, "light");
      assert.equal(displayed.keepCommandsExpanded, false);
    }
    const displayed = renderer.normalizeSettings(main.normalizeSettings(stored));
    const written = main.validateSettingsWrite(renderer.validateSettingsWrite({ ...displayed, theme: "dark" }));
    assert.equal(written.theme, "dark");
    assert.equal(stored.scheduledTasksEnabled, false);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("写入时保留平铺布局并移除已废弃的总开关", () => {
  for (const validate of [renderer.validateSettingsWrite, main.validateSettingsWrite]) {
    assert.deepEqual(validate({ ...retired, transcriptDisplayMode: "flat" }), { transcriptDisplayMode: "flat" });
  }
});

test("scheduled tasks no longer appear as a Behavior switch", () => {
  for (const [catalog, query] of [[en, "scheduled tasks"], [zhCN, "定时任务"]]) {
    const copy = flattenCatalog(catalog);
    const hits = searchSettings(query, (key) => copy[key] ?? key);
    assert.ok(!hits.some((hit) => hit.rowKey === "settings.scheduledTasks"));
  }
});
