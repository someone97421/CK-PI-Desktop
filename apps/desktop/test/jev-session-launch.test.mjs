import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch resolves Jev credentials only for opted-in Agent and PTC modes", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.jev-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const bundleDir = join(temp, "bundle");
    await build({
      stdin: { contents: `export * from "./session-launch";`,
        resolveDir: join(root, "apps/desktop/electron/main/runtime") },
      outdir: bundleDir,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      splitting: true,
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "stdin.js")).href);
    const provider = {
      id: "fixture-provider",
      name: "Fixture provider",
      authKind: "none",
      apiStyle: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "fixture-model",
      models: [],
    };
    const keyReads = [];
    const logs = [];
    let failJevSecretRead = false;
    let disabledSkills = [];
    let ptcSnapshot;
    const host = {
      isAvailable: () => true,
      async call(method, input) {
        if (method === "session.get") return { session: { mode: "ptc" } };
        if (method === "session.getScratchPath") return { path: join(temp, "scratch", input.sessionId) };
        if (method === "modes.get") {
          assert.deepEqual(input, { sessionId: "session-fixture", includePtcSnapshot: true });
          return { run: null, ptcSnapshot };
        }
        if (method === "commandShells.list") {
          const shell = {
            id: "bash",
            label: "Bash",
            dialect: "posix",
            available: true,
            isDefault: true,
          };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return { value: "" };
        if (method === "skills.disabledBuiltins") return { disabled: disabledSkills };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "agents.active") return { subagents: [] };
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        if (method === "secrets.getForRuntime") {
          keyReads.push(input);
          if (failJevSecretRead) throw new Error("private fixture detail");
          return { value: "jev-launch-fixture-key" };
        }
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const registrations = [{ fullName: "plugin_demo_echo", pluginId: "demo", description: "Echo" }];
    const serverTool = { fullName: "mcp_notes_find", serverId: "notes", binding: "notes-generation" };
    const dependencies = {
      runtimeState: {
        host,
        sidecar: { setVendorAuthBindings() {} },
        agentHostBridge: null,
      },
      logger: { app(...args) { logs.push(args); } },
      userMcp: { setRecords() {}, async toolsForProject() { return [serverTool]; } },
      plugins: {
        getTools: () => registrations,
        getSkills: () => [],
        listLoaded: () => [],
        getAgentExtensions: () => [],
      },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: { async bindingFor() { return undefined; } },
      modelsDevCatalog: {
        async ensureLoaded() {},
        configureAccount() {},
        findModel() { return undefined; },
      },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: () => undefined,
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    };
    const launchRuntime = createSessionLaunchRuntime(dependencies);
    const launch = async (mode, jevEnabled, extra = {}) =>
      launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: provider.id, modelId: provider.defaultModelId },
        {
          defaultProviderId: provider.id,
          defaultModelId: provider.defaultModelId,
          defaultMode: mode,
          jevEnabled,
          ...extra,
        },
      );

    const visualizationDirectory = join(temp, "visualizations", "session-fixture");
    const defaultLaunch = await launch("agent", false);
    assert.equal(defaultLaunch.sidecarParams.visualizationsDir, visualizationDirectory);
    const legacySettings = await launch("agent", false, { inlineVisualizations: false });
    assert.equal(legacySettings.sidecarParams.visualizationsDir, visualizationDirectory);

    disabledSkills = ["pi-desktop/visualize"];
    const withoutSkill = await launch("agent", false);
    assert.equal("visualizationsDir" in withoutSkill.sidecarParams, false);
    disabledSkills = [];
    keyReads.length = 0;

    for (const mode of ["agent", "ptc"]) {
      keyReads.length = 0;
      const { sidecarParams } = await launch(mode, true, { computerUse: { enabled: true } });
      assert.equal(sidecarParams.mode, mode);
      assert.equal(sidecarParams.jevApiKey, "jev-launch-fixture-key");
      assert.equal(sidecarParams.provider.apiKey, "");
      assert.equal(sidecarParams.computerUseEnabled, true);
      assert.deepEqual(keyReads, [{ secretRef: "secret:app:typesafe-jev" }]);
    }

    keyReads.length = 0;
    const disabledAgent = await launch("agent", false);
    assert.equal("jevApiKey" in disabledAgent.sidecarParams, false);
    assert.deepEqual(keyReads, []);

    for (const mode of ["plan", "goal"]) {
      const { sidecarParams } = await launch(mode, true, { computerUse: { enabled: true } });
      assert.equal("jevApiKey" in sidecarParams, false);
      assert.equal("computerUseEnabled" in sidecarParams, false);
      assert.deepEqual(keyReads, []);
    }

    const ptc = await launch("ptc", false, { codemodeEnabled: false, computerUse: { enabled: true }, backgroundJobContinuationEnabled: true });
    assert.equal("jevApiKey" in ptc.sidecarParams, false);
    assert.deepEqual(keyReads, []);
    assert.equal(ptc.sidecarParams.mode, "ptc");
    assert.equal(ptc.sidecarParams.codemodeEnabled, true);
    assert.equal(ptc.sidecarParams.computerUseEnabled, true);
    assert.equal(ptc.sidecarParams.backgroundJobContinuationEnabled, false);
    assert.equal("codemodeEnabled" in disabledAgent.sidecarParams, false);
    const codemodeAgent = await launch("agent", false, { codemodeEnabled: true, backgroundJobContinuationEnabled: true });
    assert.equal(codemodeAgent.sidecarParams.codemodeEnabled, true);
    assert.equal(codemodeAgent.sidecarParams.backgroundJobContinuationEnabled, true);
    const bindings = result => result.sidecarParams.pluginTools.map(tool => tool.ptcBinding);
    const original = bindings(ptc);
    assert.ok(original[0]);
    assert.equal(original[1], serverTool.binding);
    assert.deepEqual(bindings(codemodeAgent), original);
    registrations[0] = { ...registrations[0] };
    const replaced = bindings(await launch("agent", false, { codemodeEnabled: true }));
    assert.notEqual(replaced[0], original[0]);
    const optedOut = await launch("agent", false, { codemodeEnabled: false });
    assert.equal("codemodeEnabled" in optedOut.sidecarParams, false);
    assert.deepEqual(bindings(optedOut), [undefined, undefined]);
    for (const mode of ["plan", "goal"]) {
      const restricted = await launch(mode, false, { codemodeEnabled: true });
      assert.equal("codemodeEnabled" in restricted.sidecarParams, false);
    }
    const fallback = await launch("custom", false);
    assert.equal(fallback.sidecarParams.mode, "agent");

    // 旧 PTC 会话保留快照，但磁盘模式包不再提供私有技能或角色。
    const folder = join(temp, ".pi", "modes", "ptc");
    await mkdir(join(folder, "skills"), { recursive: true });
    await writeFile(join(folder, "mode.yaml"), "name: ptc\npermission: agent\npromptFile: prompt.md\n");
    await writeFile(join(folder, "prompt.md"), "Disk override.");
    await writeFile(join(folder, "skills", "visible.md"), "---\nname: visible\n---\nCheck.");
    ptcSnapshot = { id: "ptc", source: "user", stages: [], permission: "agent", prompt: "Historical mode." };
    const launchSaved = async () => (await launch("ptc", true, {
      codemodeEnabled: true, computerUse: { enabled: true },
    })).sidecarParams;
    keyReads.length = 0;
    const saved = await launchSaved();
    assert.deepEqual(keyReads, []);
    for (const field of ["jevApiKey", "codemodeEnabled", "computerUseEnabled"]) assert.equal(field in saved, false, field);
    assert.ok(saved.pluginTools[0].ptcBinding);
    assert.deepEqual(saved.modeDefinition, ptcSnapshot);
    assert.deepEqual(saved.subagents, ptc.sidecarParams.subagents);
    const privateSkills = params => params.pluginSkills.map(skill => skill.id).filter(id => id.startsWith("mode:"));
    assert.deepEqual(privateSkills(saved), []);
    ptcSnapshot = undefined;
    const builtin = await launchSaved();
    assert.equal(builtin.codemodeEnabled, true);
    assert.equal(builtin.jevApiKey, "jev-launch-fixture-key");
    assert.deepEqual(privateSkills(builtin), []);

    failJevSecretRead = true;
    const unavailable = await launch("agent", true);
    assert.equal("jevApiKey" in unavailable.sidecarParams, false);
    assert.equal(JSON.stringify(logs).includes("private fixture detail"), false);
    assert.deepEqual(logs, [[
      "session",
      "warn",
      "Jev API key could not be loaded",
      { sessionId: "session-fixture" },
    ]]);
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
