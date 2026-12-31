import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

test("只有当前运行的末行自动展开，清单只展示进度，思考可见性不干扰折叠", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  let state;
  let originalSettings;
  try {
    const { ActivityGroup } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    state = useAppStore.getInitialState();
    originalSettings = state.settings;
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const createdAt = "2026-10-17T00:00:00Z";
    const fixtures = [
      {
        kind: "tool",
        message: { id: "tool", role: "tool", toolName: "Read", toolCallId: "call", toolArgs: { path: "sample.txt" }, content: "sample result", toolStatus: "success", createdAt },
      },
      {
        kind: "hostedSearch",
        message: { id: "search", role: "assistant", content: "", status: "complete", createdAt },
        round: { id: "round", kind: "search", status: "completed", query: "example", sources: [] },
      },
    ];
    const [read, search] = fixtures;
    const running = { ...read, message: { ...read.message, toolStatus: "running" } };
    const searching = { ...search, message: { ...search.message, status: "streaming" }, round: { ...search.round, status: "searching" } };
    const todo = { ...read, message: { ...read.message, toolName: "TodoWrite", toolArgs: { todos: [
      { content: "hidden-input", status: "completed" }, { content: "pending", status: "pending" },
      { content: "cancelled", status: "cancelled" },
    ] } } };
    const render = (items, isActive) => renderToStaticMarkup(createElement(I18nextProvider, { i18n },
      createElement(ActivityGroup, { items, isActive })));
    const expanded = html => Array.from(html.matchAll(/class="tool-row-header"[^>]*aria-expanded="(true|false)"/g), match => match[1] === "true");
    for (const showThinking of [true, false]) {
      for (const transcriptDisplayMode of ["flat", "command-first", "fully-folded"]) {
        state.settings = { ...originalSettings, showThinking, transcriptDisplayMode };
        for (const item of [running, searching]) {
          assert.deepEqual(expanded(render([item], true)), [true]);
          assert.deepEqual(expanded(render([item], false)), [false]);
        }
        for (const item of [read, search, { ...search, message: searching.message }]) {
          assert.deepEqual(expanded(render([item], true)), [false]);
          assert.deepEqual(expanded(render([item], false)), [false]);
        }
        const summary = render([todo], true);
        assert.deepEqual(expanded(summary), [false]);
        assert.match(summary, /1\/2/);
        assert.doesNotMatch(summary, /hidden-input/);
        assert.deepEqual(expanded(render([{ ...todo, message: { ...todo.message, toolStatus: "running" } }], true)), [false]);
        assert.deepEqual(expanded(render([running, searching], true)), transcriptDisplayMode === "fully-folded" ? [] : [false, true]);
      }
    }
  } finally {
    if (state) state.settings = originalSettings;
    await server.close();
  }
});
