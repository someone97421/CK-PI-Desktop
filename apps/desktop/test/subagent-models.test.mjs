/**
 * The subagent editor pins a model from the configured, runnable, explicitly
 * delegated list. These tests pin that mapping so a later edit cannot silently
 * expose an opted-out model, put the custom field back, or drop an existing
 * pin.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  groupSubagentModelChoices,
  isSubagentModelProvider,
  subagentModelChoices,
  subagentModelDisplay,
  subagentModelOrphanPin,
  subagentModelPin,
  subagentModelPinParts,
  subagentModelSelectValue,
  subagentPluginModelChoices,
} = await import("../src/components/settings/subagent-models.ts");
const { imageGenerationBindings, stableSubagentPins } = await import("@pi-desktop/shared");

const binding = (id, availableForSubagents = true) => ({
  id,
  contextWindow: 128_000,
  maxTokens: 8_192,
  thinkingLevels: [],
  defaultThinkingLevel: null,
  availableForSubagents,
});

const provider = (over = {}) => ({
  id: "p1",
  name: "Anthropic",
  vendorKey: "anthropic",
  enabled: true,
  hasSecret: true,
  hasOauth: false,
  authKind: "api_key_and_base_url",
  models: [binding("claude-haiku-4-5"), binding("claude-sonnet-4-6")],
  ...over,
});

test("a saved MCP model uses its configured label only when offered in this project", () => {
  const plugin = {
    id: "fixture", name: "Fixture", enabled: true, status: "ready",
    scope: { mode: "projects", projects: ["/work/allowed"] },
    subagentExecutor: { serverId: "executor", modelsSetting: "models" },
    settings: [{ key: "models", scope: "plugin", value: '[{"id":"vendor/review","name":"Review Model"}]' }],
  };
  const pin = "mcp:fixture/vendor/review";
  const choices = subagentPluginModelChoices([plugin], "/work/allowed/package");
  assert.deepEqual(groupSubagentModelChoices(choices), [{
    providerId: "mcp:fixture", providerName: "Fixture · MCP",
    choices: [{ value: pin, modelId: "vendor/review", modelName: "Review Model", providerId: "mcp:fixture", providerName: "Fixture · MCP" }],
  }]);
  assert.equal(subagentModelSelectValue(pin, choices), pin);
  assert.equal(subagentModelOrphanPin(pin, choices), null);
  assert.deepEqual(subagentModelDisplay(pin, [], undefined, undefined, choices), {
    providerId: "mcp:fixture", providerName: "Fixture · MCP", modelId: "vendor/review", modelName: "Review Model", status: "available",
  });
  assert.equal(subagentModelOrphanPin("mcp:fixture/vendor/REVIEW", choices), "mcp:fixture/vendor/REVIEW");
  assert.deepEqual(subagentPluginModelChoices([plugin], undefined), []);
  assert.deepEqual(subagentPluginModelChoices([plugin], "/work/other"), []);
  for (const change of [{ enabled: false }, { status: "error" }, { subagentExecutor: undefined }]) {
    assert.deepEqual(subagentPluginModelChoices([{ ...plugin, ...change }], "/work/allowed"), []);
  }
  assert.equal(subagentModelDisplay(pin, []), null);
  assert.equal(subagentModelOrphanPin(pin, []), pin);
});

test("saved model identity survives disable and re-enable without changing picker eligibility", () => {
  const configured = provider();
  const pin = "p1/claude-haiku-4-5";
  const available = subagentModelDisplay(pin, [configured]);
  assert.deepEqual(available, {
    providerId: "p1", providerName: "Anthropic", modelId: "claude-haiku-4-5", status: "available",
  });
  const disabled = { ...configured, enabled: false };
  assert.deepEqual(subagentModelDisplay(pin, [disabled]), { ...available, status: "disabled" });
  assert.deepEqual(subagentModelChoices([disabled]), []);
  assert.deepEqual(subagentModelDisplay(pin, [configured]), available);
  assert.deepEqual(subagentModelDisplay(pin, [{ ...configured, hasSecret: false }]), { ...available, status: "unavailable" });
});

test("display resolution accepts unique legacy aliases and rejects ambiguous account identity", () => {
  const first = provider({ name: "Shared Workspace", vendorKey: "custom" });
  const second = provider({ id: "p2", name: "Shared Workspace", vendorKey: "custom", enabled: false });
  assert.equal(subagentModelDisplay("Shared Workspace/claude-haiku-4-5", [first]).providerId, "p1");
  assert.equal(subagentModelDisplay("Shared Workspace/claude-haiku-4-5", [first, second]), null);
  assert.equal(subagentModelDisplay("p2/claude-haiku-4-5", [first, second]).providerId, "p2");
  assert.equal(subagentModelDisplay("custom/claude-haiku-4-5", [first]), null);
  const vendor = provider({ vendorKey: "shared_workspace", name: "Different", models: [] });
  assert.equal(subagentModelDisplay("Shared Workspace/claude-haiku-4-5", [first, vendor]), null);
  // An exact ID beats another provider's normalized name or vendor alias.
  assert.equal(subagentModelDisplay("p1/claude-haiku-4-5", [first, provider({ id: "p2", name: "p1" })]).providerId, "p1");
  assert.equal(subagentModelDisplay("Anthropic/CLAUDE-HAIKU-4-5", [provider()]).modelId, "claude-haiku-4-5");
  assert.equal(subagentModelDisplay("anthropic/claude-haiku-4-5", [provider(), provider({ id: "p2", enabled: false })]), null);
});

test("missing providers and bindings preserve unresolved pins instead of inventing identity", () => {
  assert.equal(subagentModelDisplay("deleted/claude-haiku-4-5", [provider()]), null);
  assert.equal(subagentModelDisplay("p1/deleted-model", [provider()]), null);
  assert.equal(subagentModelDisplay("not-a-pin", [provider()]), null);
  const legacy = provider({ models: [], defaultModelId: "legacy-model", enabled: false });
  assert.equal(subagentModelDisplay("p1/legacy-model", [legacy]).status, "disabled");
});

test("固定模型保存账号 ID，改名不影响选中和显示", () => {
  const account = provider({ name: "My Gateway", vendorKey: "custom" });
  const pin = subagentModelPin(account, "claude-haiku-4-5");
  const renamed = { ...account, name: "Renamed" };
  assert.equal(pin, "p1/claude-haiku-4-5");
  assert.equal(subagentModelOrphanPin(pin, subagentModelChoices([renamed])), null);
  assert.equal(subagentModelDisplay(pin, [renamed]).providerName, "Renamed");
});

test("旧主备绑定和档位一起换键，含禁用账号的歧义别名保持原样", () => {
  const rows = [provider(), provider({ id: "p2", vendorKey: "custom", name: "中转" })];
  const old = { model: "Anthropic/a", fallbackModels: ["中转/x/y", "mcp:plugin/z", "gone/b"],
    fallbackThinkingLevels: { "中转/x/y": "high", "mcp:plugin/z": "omit" } };
  assert.deepEqual(stableSubagentPins(old, rows), { model: "p1/a", fallbackModels: ["p2/x/y", "mcp:plugin/z", "gone/b"],
    fallbackThinkingLevels: { "p2/x/y": "high", "mcp:plugin/z": "omit" } });
  rows.push({ ...rows[1], id: "p3", enabled: false });
  assert.equal(stableSubagentPins(old, rows).fallbackModels[0], "中转/x/y");
  assert.equal(subagentModelOrphanPin("中转/claude-haiku-4-5", subagentModelChoices(rows), rows), "中转/claude-haiku-4-5");
});

test("重命名撞名时同时固定两边账号，思考等级随备用键迁移", () => {
  const before = [provider({ name: "A", vendorKey: "custom" }), provider({ id: "p2", name: "B", vendorKey: "custom" })];
  const after = [before[0], { ...before[1], name: "A" }];
  const old = { model: "B/main", fallbackModels: ["A/vendor/backup"], fallbackThinkingLevels: { " A/vendor/backup ": "high" } };
  const migrated = stableSubagentPins(old, before, after);
  assert.deepEqual(migrated, { model: "p2/main", fallbackModels: ["p1/vendor/backup"], fallbackThinkingLevels: { "p1/vendor/backup": "high" } });
  assert.deepEqual(stableSubagentPins(migrated, after), migrated);
});

test("every option the picker offers is a pin the editor will save", () => {
  // A custom endpoint's display name contains spaces, and the picker offers it.
  // The editor's draft check must accept exactly what the picker produces, or
  // the user can pick an option and then never save the sheet.
  const choices = subagentModelChoices([
    provider(),
    provider({ id: "p2", name: "My Gateway", vendorKey: "custom" }),
    provider({ id: "p3", name: "My Ollama", vendorKey: "" }),
  ]);
  assert.ok(choices.length > 0);
  for (const choice of choices) {
    assert.notEqual(
      subagentModelPinParts(choice.value),
      null,
      `${choice.value} is offered but not saveable`,
    );
  }
});

test("a pin needs a provider half, a model half, and keeps its own slashes", () => {
  assert.deepEqual(subagentModelPinParts("anthropic/claude-haiku-4-5"), {
    providerPart: "anthropic",
    modelId: "claude-haiku-4-5",
  });
  assert.deepEqual(subagentModelPinParts("  My Gateway/local-model  "), {
    providerPart: "My Gateway",
    modelId: "local-model",
  });
  // An openrouter-style model id carries its own slashes; only the first one
  // separates the provider.
  assert.deepEqual(subagentModelPinParts("openrouter/deepseek/deepseek-chat"), {
    providerPart: "openrouter",
    modelId: "deepseek/deepseek-chat",
  });
  // A bare id has no provider to look up, so it is not a pin.
  assert.equal(subagentModelPinParts("claude-haiku-4-5"), null);
  assert.equal(subagentModelPinParts("/claude-haiku-4-5"), null);
  assert.equal(subagentModelPinParts("anthropic/"), null);
});

test("the sheet lists configured models from enabled, credentialed providers", () => {
  const choices = subagentModelChoices([
    provider(),
    provider({
      id: "p2",
      name: "My Gateway",
      vendorKey: "",
      models: [binding("local-model")],
    }),
    provider({
      id: "off",
      name: "Disabled",
      vendorKey: "openai",
      enabled: false,
      models: [binding("gpt-5")],
    }),
    provider({
      id: "empty",
      name: "No key",
      vendorKey: "openai",
      hasSecret: false,
      authKind: "api_key_and_base_url",
      models: [binding("gpt-5")],
    }),
  ]);

  assert.deepEqual(
    choices.map((choice) => choice.value),
    ["p1/claude-haiku-4-5", "p1/claude-sonnet-4-6", "p2/local-model"],
  );
});

test("the sheet lists every configured binding regardless of the delegation flag", () => {
  // The editor no longer consults `availableForSubagents`: a model the user
  // configured in Settings is selectable, so the list cannot be empty while a
  // runnable provider exists.
  const choices = subagentModelChoices([
    provider({
      models: [
        binding("claude-haiku-4-5", true),
        binding("claude-sonnet-4-6", false),
        {
          ...binding("claude-opus-4-6"),
          availableForSubagents: undefined,
        },
      ],
    }),
  ]);
  assert.deepEqual(
    choices.map((choice) => choice.modelId),
    ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6"],
  );
});

test("a vendor-account row with only OAuth still offers its configured models", () => {
  const choices = subagentModelChoices([
    provider({
      id: "oauth",
      name: "Claude Pro",
      vendorKey: "anthropic",
      hasSecret: false,
      hasOauth: true,
      authKind: "oauth",
      models: [binding("claude-opus-4-6")],
    }),
  ]);
  assert.deepEqual(
    choices.map((choice) => choice.value),
    ["oauth/claude-opus-4-6"],
  );
});

test("a no-auth local provider still offers its configured models", () => {
  const choices = subagentModelChoices([
    provider({
      id: "local",
      name: "Ollama",
      vendorKey: "",
      hasSecret: false,
      authKind: "none",
      models: [binding("llama3")],
    }),
  ]);
  assert.deepEqual(
    choices.map((choice) => choice.value),
    ["local/llama3"],
  );
  assert.equal(
    isSubagentModelProvider(
      provider({ authKind: "none", hasSecret: false, vendorKey: "" }),
    ),
    true,
  );
});

test("相同厂商的不同账号按 ID 区分", () => {
  const choices = subagentModelChoices([
    provider({ name: "Anthropic work" }),
    provider({
      id: "p2",
      name: "Anthropic personal",
      vendorKey: "anthropic",
      models: [binding("claude-haiku-4-5")],
    }),
  ]);
  assert.deepEqual(choices.map((choice) => choice.value), [
    "p1/claude-haiku-4-5",
    "p1/claude-sonnet-4-6",
    "p2/claude-haiku-4-5",
  ]);
});

test("same-name providers fall back to the stored provider id", () => {
  const choices = subagentModelChoices([
    provider({ name: "Gateway", vendorKey: "custom" }),
    provider({ id: "p2", name: "Gateway", vendorKey: "custom" }),
  ]);
  assert.deepEqual(choices.map((choice) => choice.value), [
    "p1/claude-haiku-4-5",
    "p1/claude-sonnet-4-6",
    "p2/claude-haiku-4-5",
    "p2/claude-sonnet-4-6",
  ]);
});

test("choices group by the owning provider", () => {
  const groups = groupSubagentModelChoices(
    subagentModelChoices([
      provider(),
      provider({
        id: "p2",
        name: "My Gateway",
        vendorKey: "",
        models: [binding("local-model")],
      }),
    ]),
  );
  assert.deepEqual(
    groups.map((group) => ({
      providerName: group.providerName,
      models: group.choices.map((choice) => choice.modelId),
    })),
    [
      { providerName: "Anthropic", models: ["claude-haiku-4-5", "claude-sonnet-4-6"] },
      { providerName: "My Gateway", models: ["local-model"] },
    ],
  );
});

test("旧名称仍选中对应 ID", () => {
  const choices = subagentModelChoices([provider()]);
  assert.equal(
    subagentModelSelectValue("Anthropic/claude-haiku-4-5", choices),
    "p1/claude-haiku-4-5",
  );
  assert.equal(subagentModelOrphanPin("Anthropic/claude-haiku-4-5", choices), null);
  assert.equal(subagentModelSelectValue("", choices), "");
});

test("a pin that is no longer configured stays selectable", () => {
  const choices = subagentModelChoices([provider()]);
  assert.equal(
    subagentModelSelectValue("openai/gpt-5", choices),
    "openai/gpt-5",
  );
  assert.equal(subagentModelOrphanPin("openai/gpt-5", choices), "openai/gpt-5");
});

test("a pin keeps the full configured model id even when its suffix is another model", () => {
  const choices = subagentModelChoices([provider({ models: [binding("generic/model"), binding("model")] })]);
  assert.equal(subagentModelSelectValue("anthropic/model", choices), "p1/model");
  assert.equal(subagentModelSelectValue("anthropic/GENERIC/MODEL", choices), "p1/generic/model");
  assert.equal(subagentModelOrphanPin("anthropic/other/model", choices), "anthropic/other/model");
  const prefixedOnly = choices.slice(0, 1);
  assert.equal(subagentModelOrphanPin("anthropic/model", prefixedOnly), "anthropic/model");
});

test("the editor model field is a configured-only searchable picker with an empty-state action", async () => {
  const source = await readFile(
    new URL("../src/components/settings/SubagentEditorSheet.tsx", import.meta.url),
    "utf8",
  );
  const modelField = source.slice(
    source.indexOf('label={t("extensions.subagents.model")}'),
    source.indexOf('label={t("extensions.subagents.thinking")}'),
  );
  // A definition may pin any configured model, so the list is long enough that
  // a native <select> cannot serve it: the field is an anchored menu with a
  // filter field and its own scroll bound.
  assert.match(modelField, /<SubagentModelPicker/);
  assert.doesNotMatch(modelField, /<Select/);
  assert.doesNotMatch(modelField, /<optgroup/);
  assert.match(modelField, /extensions\.subagents\.modelPickEmpty/);
  assert.match(modelField, /extensions\.subagents\.modelPickEmptyAction/);
  assert.match(modelField, /setSettingsTab\("agent"\)/);
  // No hand-typed model id: the field never renders a free-text input.
  assert.doesNotMatch(modelField, /<Input/);
  assert.doesNotMatch(modelField, /modelPickCustom/);
  assert.match(source, /subagentModelChoices\(providers, imageGenerationBindings/);
  assert.match(source, /resetSubagentTemplate\(draft\)/);
});

test("both model pickers share the local project catalog, including with an MCP primary", async () => {
  const sheet = await readFile(new URL("../src/components/settings/SubagentEditorSheet.tsx", import.meta.url), "utf8");
  const field = sheet.slice(sheet.indexOf("function ModelField("), sheet.indexOf("function AdvancedFields("));
  assert.match(field, /workspace\?\.remote\s*\? modelChoices\s*:\s*\[\.\.\.modelChoices, \.\.\.subagentPluginModelChoices\(plugins, workspace\?\.path\)\]/);
  assert.match(field, /groupSubagentModelChoices\(choices\)/);
  assert.match(field, /^\s+<SubagentFallbackModels\s+primary=\{draft.model\}\s+values=\{draft.fallbackModels\}\s+choices=\{choices\}/m);
});

test("the model menu scrolls inside itself and filters, instead of using an OS-drawn list", async () => {
  const picker = await readFile(
    new URL("../src/components/settings/SubagentModelPicker.tsx", import.meta.url),
    "utf8",
  );
  // The anchored surface is what gives the list its own scroll bound; an
  // OS-drawn <select> popup runs off the window instead.
  assert.match(picker, /<AnchoredMenu/);
  assert.match(picker, /provider-service-menu/);
  assert.match(picker, /provider-service-results/);
  // A filter field, so a long list is searchable rather than only scrollable.
  assert.match(picker, /extensions\.subagents\.modelSearch/);
  assert.match(picker, /extensions\.subagents\.modelNoMatches/);
  // Grouped by provider, like the composer and the default-model picker.
  assert.match(picker, /provider-service-group/);
  // Inherit-session is the empty value, so Enter cannot test it for truthiness.
  assert.match(picker, /visibleIds\.includes\(activeId\)/);
});

test("the shared option-menu styles bound the list height and let it scroll", async () => {
  const styles = await readFile(
    new URL("../src/styles/model-config.css", import.meta.url),
    "utf8",
  );
  const results = styles.match(/\.provider-service-results \{([^}]*)\}/);
  assert.ok(results, ".provider-service-results rule is missing");
  assert.match(results[1], /overflow-y:\s*auto/);
  const menu = styles.match(/\.provider-service-menu \{([^}]*)\}/);
  assert.ok(menu, ".provider-service-menu rule is missing");
  assert.match(menu[1], /max-height:/);
});

test("model choices recompute when image metadata arrives while the sheet stays open", async () => {
  // Regression for the maintainer re-review of #2304: the editor's
  // modelChoices memo read settings.imageGenerationModels and providerModels
  // through useAppStore.getState() while depending only on [providers]. The
  // catalog slice swaps providerModels without replacing the providers array,
  // so image-only metadata that arrived after the sheet opened never
  // re-filtered the list until it was closed and reopened.
  const editorSource = await readFile(
    new URL("../src/components/settings/SubagentEditorSheet.tsx", import.meta.url),
    "utf8",
  );
  const fallbackSource = await readFile(
    new URL("../src/components/settings/SubagentFallbackModels.tsx", import.meta.url),
    "utf8",
  );
  const start = editorSource.indexOf("const modelChoices = useMemo(");
  const end = editorSource.indexOf("useEffect(", start);
  assert.ok(start !== -1 && end > start, "modelChoices memo block not found");
  const memoBlock = editorSource.slice(start, end);
  // The memo reads every input reactively: no getState() snapshot inside the
  // block, and the dependency array covers providers, the settings-derived
  // image bindings, and the discovered catalog.
  assert.doesNotMatch(memoBlock, /useAppStore\.getState\(\)/);
  assert.match(
    memoBlock,
    /\[providers, imageGenerationBindingsFromSettings, providerModels\]/,
  );
  // The settings-derived bindings memo subscribes to the image settings slices.
  assert.match(
    editorSource,
    /\[settings\?\.imageGenerationModels, settings\?\.imageGeneration\]/,
  );
  // The fallback rows read the same slices through subscriptions, not snapshots.
  assert.doesNotMatch(fallbackSource, /useAppStore\.getState\(\)/);
  assert.match(fallbackSource, /useAppStore\(\(state\) => state\.providerModels\)/);

  // Replay the maintainer's harness: with the providers reference unchanged,
  // metadata arriving late (unknown -> output:["image"]) must change the memo
  // result when the reactive inputs change. The memo callback is extracted
  // verbatim from the component source and re-run against each store state.
  const arrow = memoBlock.match(/useMemo\(\s*(\(\) => subagentModelChoices[\s\S]*?),\s*\[/);
  assert.ok(arrow, "memo callback not extractable");
  const runMemo = (imageGenerationBindingsFromSettings, providerModels) =>
    new Function(
      "subagentModelChoices",
      "providers",
      "imageGenerationBindingsFromSettings",
      "providerModels",
      `return (${arrow[1]})();`,
    )(subagentModelChoices, providers, imageGenerationBindingsFromSettings, providerModels);

  const lateProvider = provider({
    id: "p2",
    name: "My Gateway",
    vendorKey: "custom",
    models: [binding("custom-art")],
  });
  const providers = [provider(), lateProvider];
  const settings = {
    imageGenerationModels: [{ providerId: "p2", modelId: "custom-art" }],
    imageGeneration: null,
  };
  // Metadata unknown: the image-marked custom model stays chat-eligible.
  const before = runMemo(imageGenerationBindings(settings.imageGenerationModels, null), {});
  assert.deepEqual(before.map((choice) => choice.value), [
    "anthropic/claude-haiku-4-5",
    "anthropic/claude-sonnet-4-6",
    "My Gateway/custom-art",
  ]);
  // Metadata arrives while the sheet stays open: the same providers reference
  // plus the new providerModels slice must drop the pure image endpoint.
  const after = runMemo(
    imageGenerationBindings(settings.imageGenerationModels, null),
    { p2: [{ modelId: "custom-art", modalities: { output: ["image"] } }] },
  );
  assert.deepEqual(after.map((choice) => choice.value), [
    "anthropic/claude-haiku-4-5",
    "anthropic/claude-sonnet-4-6",
  ]);
});

test("主模型和回退模型按各自能力提供不传思考参数选项", async () => {
  const [editor, fallback] = await Promise.all(
    ["SubagentEditorSheet", "SubagentFallbackModels"].map((name) =>
      readFile(new URL(`../src/components/settings/${name}.tsx`, import.meta.url), "utf8"),
    ),
  );
  assert.match(editor, /<SubagentThinkingSelect[\s\S]*?extensions\.subagents\.thinkingInherit/);
  assert.match(fallback, /<SubagentThinkingSelect[\s\S]*?extensions\.subagents\.fallbackThinkingInherit/);
  assert.match(fallback, /sessionThinkingMenuLevels\([\s\S]*?providerThinkingLevels\(thinkingProviderForModel\(provider, choice\.modelId/);
  assert.match(fallback, /value && !levels\.includes\(value\) \? "omit" : value/);
  assert.match(fallback, /levels\.map\(\(id\) => \(\{ id, label: id === "omit" \? t\("extensions\.subagents\.thinkingOmit"\) : id/);
});
