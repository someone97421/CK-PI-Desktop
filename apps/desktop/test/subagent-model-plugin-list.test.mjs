import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { IPC } from "@pi-desktop/shared";

test("the plugin list publishes subagent models only with a live authorized executor and current settings", async () => {
  const source = await readFile(new URL("../electron/main/ipc/plugin-ipc.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => name === "@pi-desktop/shared" ? { IPC } : {});

  const row = { id: "fixture", enabled: true, status: "ready", settings: [] };
  const executor = { serverId: "runner", modelsSetting: "models" };
  const settings = [{ key: "models", scope: "plugin", value: "[]" }];
  const routes = new Map();
  let clientAvailable = true;
  let settingsAvailable = true;
  exports.registerPluginIpc({
    registrar: { handle: (id, handler) => routes.set(id, handler), handleWithEvent() {} },
    getHost: () => ({ call: async () => ({ plugins: [row] }) }),
    rememberPluginScopes() {},
    plugins: {
      getAgentExtensions: () => [], rendererDescriptor: () => undefined, getComposerTransforms: () => [],
      getLoaded: () => ({ ready: true, manifest: { contributes: { subagentExecutor: executor } } }),
      subagentExecutorClient: () => clientAvailable ? {} : undefined,
      getPluginSettings: async () => {
        if (!settingsAvailable) throw new Error("settings unavailable");
        return settings;
      },
    },
  });
  const read = async () => (await routes.get(IPC.invoke.pluginList)()).plugins[0];
  assert.deepEqual((await read()).subagentExecutor, executor);
  assert.deepEqual((await read()).settings, settings);
  clientAvailable = false;
  assert.equal((await read()).subagentExecutor, undefined);
  clientAvailable = true;
  settingsAvailable = false;
  assert.equal((await read()).subagentExecutor, undefined);
});