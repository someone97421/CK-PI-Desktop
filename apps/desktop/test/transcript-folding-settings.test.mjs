import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });

test("main and renderer discard retired transcript preferences at settings boundaries", () => {
  const stored = {
    theme: "light",
    transcriptDisplayMode: "command-first",
    showThinking: false,
    autoCollapseThinking: false,
    autoCollapseSettledGroups: true,
    subagentStyle: "bar",
  };
  const previous = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    for (const resolved of [
      main.normalizeSettings(stored), renderer.normalizeSettings(stored),
      main.validateSettingsWrite(stored), renderer.validateSettingsWrite(stored),
    ]) {
      assert.equal(resolved.transcriptDisplayMode, "command-first");
      for (const key of ["showThinking", "autoCollapseThinking", "autoCollapseSettledGroups", "subagentStyle"]) {
        assert.equal(Object.hasOwn(resolved, key), false, key);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});
