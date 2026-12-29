import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capabilitiesFromModelConfig, modelConfigWithBinding } from "@pi-desktop/agent-runtime";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionLaunchRuntime } = await import("../electron/main/runtime/session-launch.ts");

function makeLaunchFixture(t, document, pluginConfig = () => ({})) {
  const root = mkdtempSync(join(tmpdir(), "pi-model-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "reviewer.md");
  writeFileSync(path, document);
  const provider = {
    id: "fixture-provider", vendorKey: "fixture", name: "Fixture", enabled: true,
    authKind: "none", baseUrl: "http://127.0.0.1:1/v1", apiStyle: "openai-chat",
    models: [
      { id: "parent" }, { id: "private", availableForSubagents: false },
      { id: "allowed", availableForSubagents: true },
    ].map((binding) => ({ ...binding, thinkingLevels: ["off"] })),
  };
  const providers = [provider];
  const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
  const { plugins, pluginActiveInProject } = pluginConfig(root);
  const runtime = createSessionLaunchRuntime({
    runtimeState: { host: {
      isAvailable: () => true,
      call: async (method) => {
        if (method === "commandShells.list") return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        if (method === "providers.list") return { providers };
        if (method === "settings.get") return {};
        if (method === "providers.getSecret") return {};
        if (method === "agents.active") return { subagents: [{ id: "reviewer", path }] };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "project.memory.get") return {};
        throw new Error(`Unexpected host call ${method}`);
      },
    } },
    logger: { app() {} }, userMcp: { setRecords() {}, toolsForProject: async () => [] },
    plugins: { listLoaded: () => [], getSkills: () => [], getTools: () => [{ pluginId: "test.reader", fullName: "plugin_test_reader_inspect", description: "Inspect" }], getAgentExtensions: () => [], ...plugins },
    sessionProjects: new Map(), dataDir: root, vendorOAuth: {},
    modelsDevCatalog: { configureAccount: () => {}, ensureLoaded: async () => {}, findModel: () => undefined },
    getWorkspacePath: () => root, pluginActiveInProject: pluginActiveInProject ?? (() => true),
    bindingForModel: (row, id) => row.models.find((m) => m.id === id),
    effectiveSubagentModelConfig: (row, id, catalog) => {
      const modelConfig = modelConfigWithBinding(catalog, row.models.find((m) => m.id === id));
      return { modelConfig, capabilities: capabilitiesFromModelConfig(modelConfig) };
    },
    normalizeThinkingLevel: () => "off",
  });
  const launch = (projectPath = root) => runtime.resolveAgentRuntimeLaunch("session", {
    providerId: provider.id, modelId: "parent", projectPath,
  }, {});
  return { root, provider, providers, launch, path, refresh: runtime.refreshSubagentModels };
}

test("launch resolves definition-only pins without granting Task.model selection (#286)", async (t) => {
  const { provider, providers, launch } = makeLaunchFixture(t,
    "---\nname: private-reviewer\ndescription: Fixture reviewer\nmodel: fixture/private\nfallbackModels: [fixture/backup]\n---\nInspect the fixture.\n");
  const initial = (await launch()).sidecarParams;
  assert.equal(initial.pluginTools.find((tool) => tool.name === "plugin_test_reader_inspect")?.pluginId, "test.reader");
  assert.ok(initial.subagentProviders["fixture/private"]);
  assert.ok(initial.subagentProviders["fixture/backup"]);
  assert.deepEqual(initial.subagents.find((d) => d.name === "private-reviewer").fallbackModels, [{ providerId: "fixture", modelId: "backup" }]);
  assert.deepEqual(initial.subagentModelKeys, ["fixture-provider/allowed"]);
  assert.equal(initial.subagents.find((d) => d.name === "private-reviewer").model.modelId, "private");

  // A pin already in the resolved map still needs an independent opt-in.
  provider.models[1].availableForSubagents = true;
  const optedIn = (await launch()).sidecarParams;
  assert.deepEqual(optedIn.subagentModelKeys, ["fixture-provider/private", "fixture-provider/allowed"]);
  provider.models[1].availableForSubagents = false;
  provider.models[2].availableForSubagents = false;
  const revoked = (await launch()).sidecarParams;
  assert.ok(revoked.subagentProviders["fixture/private"]);
  assert.deepEqual(revoked.subagentModelKeys, []);

  // A second configured account sharing the vendor alias cannot lend its
  // opt-in to the first account's private pin.
  providers.push({ ...provider, id: "other-account", name: "Other", models: [
    { id: "private", availableForSubagents: true, thinkingLevels: ["off"] },
  ] });
  const collision = (await launch()).sidecarParams;
  assert.equal(collision.subagentProviders["fixture/private"].id, provider.id);
  assert.equal(collision.subagentProviders["other-account/private"].id, "other-account");
  assert.deepEqual(collision.subagentModelKeys, ["other-account/private"]);
});

test("同回合更新固定账号与档位后重新解析，禁用后不复用旧凭据", async t => {
  const { path, provider, launch, refresh, root } = makeLaunchFixture(t,
    "---\nname: reviewer\ndescription: Review\nmodel: fixture/private\n---\nReview.\n");
  const initial = (await launch()).sidecarParams;
  assert.equal(initial.liveSubagentModels, true);
  writeFileSync(path, "---\nname: reviewer\ndescription: Review\nmodel: fixture-provider/allowed\nfallbackModels: [fixture-provider/private]\nfallbackThinkingLevels: [fixture-provider/private=high]\n---\nReview.\n");
  provider.name = "New gateway";
  const current = await refresh("reviewer", root);
  assert.equal(current.providers["fixture-provider/allowed"].name, "New gateway");
  assert.equal(current.fallbackThinkingLevels["fixture-provider/private"], "high");
  provider.enabled = false;
  const disabled = await refresh("reviewer", root);
  assert.deepEqual(disabled.providers, {});
  assert.match(disabled.failures["fixture-provider/allowed"], /disabled/);
});

test("launch only offers project-active configured MCP models with an authorized client", async (t) => {
  let clientAvailable = true;
  let settingsAvailable = true;
  let settingReads = 0;
  const { root, launch } = makeLaunchFixture(t,
    "---\nname: external-reviewer\ndescription: Fixture reviewer\nmodel: mcp:executor/vendor/primary\nfallbackModels: [mcp:executor/vendor/backup, mcp:executor/unselected]\n---\nInspect the fixture.\n",
    (root) => ({
      pluginActiveInProject: (id, project) => id === "executor" && project === root,
      plugins: {
        listLoaded: () => [{ manifest: { id: "executor", contributes: { subagentExecutor: { serverId: "worker", modelsSetting: "models" } } } }],
        subagentExecutorClient: () => clientAvailable ? {} : undefined,
        getPluginSettings: async () => {
          settingReads += 1;
          if (!settingsAvailable) throw new Error("settings unavailable");
          return [{ key: "models", value: '[{"id":"vendor/primary","name":"Primary"},{"id":"vendor/backup","name":"Backup"}]' }];
        },
      },
    }));

  const active = (await launch()).sidecarParams;
  assert.deepEqual(active.externalSubagentModels, {
    "mcp:executor/vendor/primary": { serverId: "executor", modelId: "vendor/primary" },
    "mcp:executor/vendor/backup": { serverId: "executor", modelId: "vendor/backup" },
  });
  assert.deepEqual(active.subagentModelKeys, ["mcp:executor/vendor/primary", "mcp:executor/vendor/backup", "fixture-provider/allowed"]);
  const definition = active.subagents.find((entry) => entry.name === "external-reviewer");
  assert.deepEqual(definition.model, { providerId: "mcp:executor", modelId: "vendor/primary" });
  assert.deepEqual(definition.fallbackModels.map(({ modelId }) => modelId), ["vendor/backup", "unselected"]);
  assert.equal(active.provider.modelId, "parent");

  const otherProject = (await launch(join(root, "other"))).sidecarParams;
  assert.deepEqual(otherProject.externalSubagentModels, {});
  clientAvailable = false;
  assert.deepEqual((await launch()).sidecarParams.externalSubagentModels, {});
  assert.equal(settingReads, 1);
  clientAvailable = true;
  settingsAvailable = false;
  const unavailable = (await launch()).sidecarParams;
  assert.deepEqual(unavailable.externalSubagentModels, {});
  assert.deepEqual(unavailable.subagentModelKeys, ["fixture-provider/allowed"]);
  assert.deepEqual(unavailable.subagents.find((entry) => entry.name === "external-reviewer"), definition);
  assert.equal(unavailable.provider.modelId, "parent");
});
