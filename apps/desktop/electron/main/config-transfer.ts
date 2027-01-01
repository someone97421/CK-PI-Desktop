import { mergeFileHostingSettings, stableSubagentPins } from "@pi-desktop/shared";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  APPEARANCE_KEYS, CONFIG_SCOPES, CONFIG_SCOPE_LABELS, KEYBOARD_SHORTCUTS, SUBAGENT_THINKING_LEVELS,
  isSessionThinkingLevel,
  PORTABLE_SETTING_SCOPES, exportPortableSettings, parsePortableSettings, portableSettingLabel,
  defaultCommandShellForPlatform, isAllowedKeybinding, isReservedKeybinding, isReportIntervalSteps,
  parseProviderExportFile, planProviderImport,
  type AppSettings, type ConfigExportFile, type ConfigScope, type ConfigTransferResult,
  type UserSubagentRecord, type ShortcutPlatform, type PortableSettings, type CommandShellCatalog,
} from "@pi-desktop/shared";
import type { ProviderRow } from "./provider-config-transfer";
import type { HostProcess } from "./host-process";
import type { AppearanceMediaStore } from "./appearance-media";
import type { ConfigImportMode } from "./config-import-mode";
import { appearanceOf, appearanceLabels, parseAppearance } from "./config-transfer-appearance.ts";
import { collectProviderConfig, planOwnedProviderImport, removeImportedProviders, restoreImportedProviderOrder, saveImportedProvider } from "./provider-import.ts";
import { resolveDefaultUpdatePreference } from "./update-policy.ts";

export { collectProviderConfig };

export type ConfigDependencies = {
  instructionPath: string;
  isPackaged: boolean;
  managedProxy?: boolean;
  host: HostProcess;
  saveSettings: (patch: Partial<AppSettings>) => Promise<unknown>;
  appearanceMedia?: AppearanceMediaStore;
  validateSettings?: (settings: Partial<AppSettings>) => unknown;
};
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function invalid(message: string): never { throw new Error(`配置文件无效：${message}`); }
async function readInstructions(path: string) {
  try { return await fs.readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

function remapMediaProviders(values: PortableSettings, resolveProvider: (id: string) => string): PortableSettings {
  const mapped = { ...values };
  const binding = <T extends { providerId: string }>(entry: T): T => ({ ...entry, providerId: resolveProvider(entry.providerId) });
  if (mapped.imageGeneration) mapped.imageGeneration = binding(mapped.imageGeneration);
  if (mapped.imageGenerationModels) mapped.imageGenerationModels = mapped.imageGenerationModels.map(binding);
  if (mapped.speech) mapped.speech = Object.fromEntries(Object.entries(mapped.speech)
    .map(([role, entry]) => [role, entry ? binding(entry) : entry]));
  return mapped;
}

/** 在任何写入之前检查所有范围；未知字段不能进入设置或子智能体写入接口。 */
function parseFile(raw: string, providersOnly: boolean): ConfigExportFile {
  let value: unknown;
  try { value = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { invalid("JSON 格式不正确"); }
  if (record(value) && value.kind === "pi-desktop.providers") {
    const parsed = parseProviderExportFile(value);
    if (!parsed.ok) invalid("模型文件格式或版本不正确");
    if (parsed.warnings.length || planProviderImport([], parsed.file.providers).duplicates.length) invalid("提供商条目无效或名称重复");
    return { kind: "this-is-a-agent.config", version: 1, exportedAt: parsed.file.exportedAt,
      models: { providers: parsed.file, defaults: {} } };
  }
  if (providersOnly) invalid("请在模型设置中选择提供商配置文件，完整备份请从系统设置导入");
  if (!record(value) || value.kind !== "this-is-a-agent.config" || ![1, 2].includes(value.version as number)) invalid("不支持的文件类型或版本");
  const file = value as unknown as ConfigExportFile;
  if (!CONFIG_SCOPES.some((scope) => file[scope] !== undefined)) invalid("没有可导入的范围");
  if (file.appearance !== undefined) file.appearance = parseAppearance(file.appearance);
  for (const scope of PORTABLE_SETTING_SCOPES) {
    if (file[scope] !== undefined) file[scope] = parsePortableSettings(file[scope], scope);
  }
  if (file.shortcuts !== undefined) {
    if (!record(file.shortcuts)) invalid("快捷键不正确");
    for (const [id, binding] of Object.entries(file.shortcuts)) {
      if (!KEYBOARD_SHORTCUTS.some((s) => s.id === id) || binding !== null &&
        (typeof binding !== "string" || !isAllowedKeybinding(binding) || isReservedKeybinding(binding, process.platform as ShortcutPlatform))) invalid(`快捷键 ${id} 不可用`);
    }
  }
  if (file.instructions !== undefined && typeof file.instructions !== "string") invalid("指令必须是文本");
  if (file.providerRefs !== undefined && (!Array.isArray(file.providerRefs) || file.providerRefs.some((r) =>
    !record(r) || typeof r.id !== "string" || typeof r.name !== "string" || r.ownerPluginId != null && typeof r.ownerPluginId !== "string"))) invalid("提供商映射不正确");
  if (file.models !== undefined) {
    if (!record(file.models) || !record(file.models.defaults)) invalid("模型配置不正确");
    const parsed = parseProviderExportFile(file.models.providers);
    if (!parsed.ok) invalid("模型文件格式或版本不正确");
    if (parsed.warnings.length) invalid(parsed.warnings.join("；"));
    file.models.providers = parsed.file;
    if (planProviderImport([], parsed.file.providers).duplicates.length) invalid("模型配置存在重复提供商名称");
    const keys = ["defaultProviderId", "defaultModelId", "compactionProviderId", "compactionModelId"];
    if (Object.entries(file.models.defaults).some(([k, v]) =>
      k === "defaultThinkingLevel" || k === "compactionThinkingLevel"
        ? v != null && !isSessionThinkingLevel(v)
        : !keys.includes(k) || typeof v !== "string")) invalid("默认模型不正确");
  }
  if (file.subagents !== undefined) {
    const s = file.subagents;
    if (!record(s) || !Array.isArray(s.owned) || !Array.isArray(s.disabledBuiltins) || s.disabledBuiltins.some((id) => typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 40)) invalid("子智能体配置不正确");
    const seen = new Set<string>();
    const keys = ["id", "name", "description", "body", "tools", "model", "fallbackModels", "fallbackThinkingLevels", "thinkingLevel", "maxTokens", "reportIntervalSteps", "enabled"];
    for (const agent of s.owned) {
      if (!record(agent) || typeof agent.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agent.id) || agent.id.length > 40 || seen.has(agent.id) ||
        Object.keys(agent).some((k) => !keys.includes(k)) || agent.name !== agent.id ||
        typeof agent.body !== "string" || typeof agent.description !== "string" || !agent.description.trim() ||
        !Array.isArray(agent.tools) || !agent.tools.length || agent.tools.some((t) => typeof t !== "string") ||
        typeof agent.enabled !== "boolean" || typeof agent.model !== "string" ||
        !Array.isArray(agent.fallbackModels) || agent.fallbackModels.some((m) => typeof m !== "string") ||
        typeof agent.thinkingLevel !== "string" || !["", ...SUBAGENT_THINKING_LEVELS].includes(agent.thinkingLevel) ||
        typeof agent.maxTokens !== "number" || !Number.isInteger(agent.maxTokens) || agent.maxTokens < 0) invalid("子智能体字段无效或名称重复");
      const fallbackPins = agent.fallbackModels;
      if (agent.fallbackThinkingLevels !== undefined && (!record(agent.fallbackThinkingLevels) ||
        Object.entries(agent.fallbackThinkingLevels).some(([pin, level]) =>
          !fallbackPins.includes(pin) || typeof level !== "string" ||
          !(SUBAGENT_THINKING_LEVELS as readonly string[]).includes(level)))) invalid("备用模型思考强度配置不正确");
      seen.add(agent.id);
      if (agent.reportIntervalSteps !== undefined && agent.reportIntervalSteps !== null && !isReportIntervalSteps(agent.reportIntervalSteps)) invalid("子智能体汇报间隔必须为正安全整数");
    }
  }
  return file;
}

export function validateConfigScopes(scopes: ConfigScope[]) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !CONFIG_SCOPES.includes(s))) throw new Error("请选择导出范围");
}

export async function buildConfig({ host, appearanceMedia, instructionPath, isPackaged, managedProxy }: ConfigDependencies, scopes: ConfigScope[]) {
  const settings = await host.call<AppSettings>("settings.get");
  const file: ConfigExportFile = { kind: "this-is-a-agent.config", version: 2, exportedAt: new Date().toISOString() };
  const portableSettings = { ...settings,
    defaultCommandShell: settings.defaultCommandShell ?? defaultCommandShellForPlatform(process.platform),
    temporaryWorkspaceContextMenu: settings.temporaryWorkspaceContextMenu ?? true,
    updatePreference: settings.updatePreference ?? resolveDefaultUpdatePreference(process.platform, isPackaged),
  };
  for (const scope of PORTABLE_SETTING_SCOPES) {
    if (scopes.includes(scope)) file[scope] = exportPortableSettings(portableSettings, scope);
  }
  if (managedProxy && file.network) delete file.network.networkProxy;
  if (scopes.includes("appearance")) file.appearance = {
    ...appearanceOf(settings),
    media: await appearanceMedia?.exportMedia(),
  };
  if (scopes.includes("shortcuts")) file.shortcuts = settings.keybindings ?? {};
  if (scopes.includes("instructions")) file.instructions = await readInstructions(instructionPath);
  if (scopes.includes("models")) {
    const collected = await collectProviderConfig(host);
    file.models = { providers: collected.file, defaults: {
      defaultProviderId: settings.defaultProviderId ?? "", defaultModelId: settings.defaultModelId ?? "",
      compactionProviderId: settings.compactionProviderId ?? "", compactionModelId: settings.compactionModelId ?? "",
      ...(settings.defaultThinkingLevel && { defaultThinkingLevel: settings.defaultThinkingLevel }),
      ...(settings.compactionThinkingLevel && { compactionThinkingLevel: settings.compactionThinkingLevel }),
    } };
    file.providerRefs = collected.providers.map(({ id, name, ownerPluginId }) => ({ id, name, ownerPluginId }));
  }
  if (scopes.includes("media") && !file.providerRefs) {
    const { providers } = await host.call<{ providers: ProviderRow[] }>("providers.list", { includeDisabled: true });
    file.providerRefs = providers.map(({ id, name, ownerPluginId }) => ({ id, name, ownerPluginId }));
  }
  if (scopes.includes("subagents")) {
    if (!file.providerRefs) {
      const { providers } = await host.call<{ providers: ProviderRow[] }>("providers.list", { includeDisabled: true });
      file.providerRefs = providers.map(({ id, name, ownerPluginId }) => ({ id, name, ownerPluginId }));
    }
    const { subagents } = await host.call<{ subagents: UserSubagentRecord[] }>("agents.list");
    const { disabled } = await host.call<{ disabled: string[] }>("agents.disabledBuiltins");
    file.subagents = { owned: [], disabledBuiltins: disabled };
    for (const agent of subagents) {
      const { body } = await host.call<{ body: string }>("agents.read", { id: agent.id });
      file.subagents.owned.push({ id: agent.id, name: agent.id, description: agent.description, body,
        tools: agent.tools, model: agent.model ?? "", fallbackModels: agent.fallbackModels ?? [],
        fallbackThinkingLevels: agent.fallbackThinkingLevels ?? {},
        thinkingLevel: agent.thinkingLevel ?? "", maxTokens: agent.maxTokens ?? 0,
        reportIntervalSteps: agent.reportIntervalSteps ?? null, enabled: agent.enabled });
    }
  }
  return `${JSON.stringify(file, null, 2)}\n`;
}

export async function prepareConfigImport(deps: ConfigDependencies, raw: string, providersOnly = false) {
  const { host, saveSettings, appearanceMedia, validateSettings, instructionPath, managedProxy } = deps;
  const result: ConfigTransferResult = { applied: 0, skipped: 0, failed: 0, warnings: [] };
  const file = parseFile(raw, providersOnly);
  // 外观导出内嵌原始媒体，不对它施加文件大小上限；其他范围沿用原限制。
  if (file.appearance === undefined && Buffer.byteLength(raw) > 20 * 1024 * 1024) throw new Error("配置文件不能超过 20 MB");
  if (managedProxy && file.network?.networkProxy !== undefined) {
    delete file.network.networkProxy;
    result.skipped++;
    result.warnings.push("实例代理由管理中心配置，已跳过文件中的代理设置。");
  }
  const settings = await host.call<AppSettings>("settings.get");
  const importedShell = file.general?.defaultCommandShell;
  if (importedShell !== undefined) {
    let available = false;
    try {
      const catalog = await host.call<CommandShellCatalog>("commandShells.list");
      available = catalog.choices.some((choice) => choice.id === importedShell && choice.available);
    } catch { }
    if (!available) {
      delete file.general!.defaultCommandShell;
      result.skipped++;
      result.warnings.push(`默认 Shell ${importedShell} 在目标机器不可用或无法确认，已保留本机设置。`);
    }
  }
  type Operation = { label: string; conflict: boolean; apply: () => Promise<unknown> };
  const operations: Operation[] = [];
  const removals: { label: string; apply: () => Promise<unknown> }[] = [];
  if (validateSettings) {
    const { media: _media, ...appearance } = file.appearance ?? {};
    validateSettings(appearance);
    for (const scope of PORTABLE_SETTING_SCOPES) if (file[scope]) validateSettings(file[scope]!);
  }
  const add = (label: string, conflict: boolean, apply: Operation["apply"]) => operations.push({ label, conflict, apply });
  if (file.appearance) {
    const current = appearanceOf(settings);
    for (const key of APPEARANCE_KEYS) {
      const value = file.appearance[key];
      if (value !== undefined && !isDeepStrictEqual(current[key], value)) add(`外观 · ${appearanceLabels[key]}`, true, () => saveSettings({ [key]: value }));
    }
    if (!appearanceMedia && record(file.appearance.media) && (file.appearance.media.icon || file.appearance.media.home)) {
      result.skipped++;
      result.warnings.push("当前宿主不支持自定义图标和主页媒体，已跳过媒体文件。");
    }
    if (appearanceMedia && record(file.appearance.media)) {
      const currentMedia = await appearanceMedia.exportMedia();
      for (const kind of ["icon", "home"] as const) {
        if (!Object.prototype.hasOwnProperty.call(file.appearance.media, kind)) continue;
        const asset = appearanceMedia.parseExportAsset(kind, file.appearance.media[kind]);
        // 格式不匹配的媒体直接忽略，不影响其他外观项导入。
        if (asset === undefined || isDeepStrictEqual(currentMedia[kind], asset)) continue;
        add(`外观 · ${kind === "icon" ? "应用图标" : "主页媒体"}`, currentMedia[kind] != null, async () => {
          await appearanceMedia.importAsset(kind, asset);
        });
      }
    }
  }
  if (file.shortcuts !== undefined && !isDeepStrictEqual(settings.keybindings ?? {}, file.shortcuts)) {
    add("快捷键", Object.keys(settings.keybindings ?? {}).length > 0, () => saveSettings({ keybindings: file.shortcuts }));
  }
  if (file.instructions !== undefined) {
    const current = await readInstructions(instructionPath);
    if (current !== file.instructions) add("全局指令", !!current.trim(), async () => {
      await fs.mkdir(dirname(instructionPath), { recursive: true });
      await fs.writeFile(instructionPath, file.instructions!, "utf8");
    });
  }
  let providers: ProviderRow[] = [];
  const providerChanges = { created: 0, updated: 0 };
  if (file.models || file.subagents || file.media) ({ providers } = await host.call<{ providers: ProviderRow[] }>("providers.list", { includeDisabled: true }));
  const refs = new Map((file.providerRefs ?? []).map((ref) => [ref.id, ref]));
  const resolveProvider = (id: string): string => {
    if (!id) return "";
    const ref = refs.get(id);
    const matches = providers.filter((p) => ref
      ? p.name.trim().toLowerCase() === ref.name.trim().toLowerCase() && (p.ownerPluginId ?? null) === (ref.ownerPluginId ?? null)
      : p.id === id);
    if (matches.length !== 1) throw new Error("依赖的模型提供商不存在或名称不唯一，请先导入或配置对应提供商");
    return matches[0].id;
  };
  if (file.models) {
    const plan = planOwnedProviderImport(providers, file.models.providers.providers);
    for (const step of plan.steps) add(`模型 · ${step.entry.name}`, step.action === "update", async () => {
      const provider = await saveImportedProvider(host, step);
      if (step.action === "create") providerChanges.created++; else providerChanges.updated++;
      providers = [...providers.filter((row) => row.id !== provider.id), provider];
    });
    for (const provider of plan.removals) removals.push({ label: `提供商 · ${provider.name}`, apply: async () => {
      await removeImportedProviders(host, [provider], providers, saveSettings);
      providers = providers.filter((row) => row.id !== provider.id);
    } });
    for (const [pk, mk, tk] of [
      ["defaultProviderId", "defaultModelId", "defaultThinkingLevel"],
      ["compactionProviderId", "compactionModelId", "compactionThinkingLevel"],
    ] as const) {
      const defaults = file.models.defaults;
      if (defaults[pk] === undefined || defaults[mk] === undefined) continue;
      let unchanged = false;
      try { unchanged = resolveProvider(defaults[pk]!) === (settings[pk] ?? "") && defaults[mk] === (settings[mk] ?? ""); } catch { /* 新提供商将在前面的操作中建立。 */ }
      const level = defaults[tk] ?? null;
      if (!unchanged || level !== (settings[tk] ?? null)) {
        add(pk === "defaultProviderId" ? "默认模型" : "压缩模型", !!settings[pk] || !!settings[mk],
          () => saveSettings({ [pk]: resolveProvider(defaults[pk]!), [mk]: defaults[mk], [tk]: level }));
      }
    }
  }
  if (file.subagents) {
    const { subagents } = await host.call<{ subagents: UserSubagentRecord[] }>("agents.list");
    const existing = new Set(subagents.map((a) => a.id));
    const addedCount = file.subagents.owned.filter((agent) => !existing.has(agent.id)).length;
    if (existing.size + addedCount > 64) {
      throw new Error(`当前有 ${existing.size} 个自定义子智能体，导入需新增 ${addedCount} 个，保存阶段会超过宿主的 64 个上限。请先移除不再需要的子智能体后重试；本次尚未写入配置。`);
    }
    const incoming = new Set(file.subagents.owned.map((agent) => agent.id));
    for (const agent of subagents.filter((row) => !incoming.has(row.id))) removals.push({
      label: `子智能体 · ${agent.id}`, apply: async () => {
        const removed = await host.call<{ ok: boolean }>("agents.remove", { id: agent.id });
        if (!removed.ok) throw new Error("子智能体移除失败");
      },
    });
    const pin = (value: string) => {
      if (!value) return "";
      const slash = value.indexOf("/");
      if (slash < 1) throw new Error("子智能体模型绑定格式不正确");
      const providerPart = value.slice(0, slash);
      // 同机恢复先认原账号，跨机再按导出引用映射到本机 ID。
      if (providerPart.startsWith("mcp:") || providers.some(row => row.id === providerPart)) return value;
      return refs.has(providerPart) ? `${resolveProvider(providerPart)}/${value.slice(slash + 1)}` : value;
    };
    for (const agent of file.subagents.owned) add(`子智能体 · ${agent.id}`, existing.has(agent.id), async () => {
      const { id, ...input } = agent;
      const subagent = {
        ...input,
        ...stableSubagentPins({
          model: pin(input.model ?? ""),
          fallbackModels: (input.fallbackModels ?? []).map(pin),
          fallbackThinkingLevels: Object.fromEntries(
            Object.entries(input.fallbackThinkingLevels ?? {}).map(([model, level]) => [pin(model), level]),
          ),
        }, providers),
      };
      const saved = await host.call<{ subagent: UserSubagentRecord | null }>(existing.has(id) ? "agents.update" : "agents.create", { id, subagent });
      if (!saved.subagent) throw new Error("子智能体保存失败");
    });
    const { disabled } = await host.call<{ disabled: string[] }>("agents.disabledBuiltins");
    const next = new Set(file.subagents.disabledBuiltins);
    for (const id of new Set([...disabled, ...next])) {
      if (disabled.includes(id) !== next.has(id)) add(`内置子智能体开关 · ${id}`, true, () => host.call("agents.setBuiltinEnabled", { id, enabled: !next.has(id) }));
    }
  }
  for (const scope of PORTABLE_SETTING_SCOPES) {
    const values = file[scope];
    if (!values) continue;
    for (const key of Object.keys(values) as (keyof AppSettings)[]) {
      const value = values[key];
      if (isDeepStrictEqual(settings[key], value)) continue;
      add(`${CONFIG_SCOPE_LABELS[scope]} · ${portableSettingLabel(key)}`, settings[key] !== undefined, async () => {
        if (key === "fileHosting") {
          const current = await host.call<AppSettings>("settings.get");
          return saveSettings({ fileHosting: mergeFileHostingSettings(current.fileHosting, value) });
        }
        const patch = remapMediaProviders({ [key]: value }, resolveProvider);
        return saveSettings(patch);
      });
    }
  }
  const preview = {
    scopes: CONFIG_SCOPES.filter((scope) => file[scope] !== undefined).map((scope) => CONFIG_SCOPE_LABELS[scope]),
    conflicts: operations.filter((op) => op.conflict).map((op) => op.label),
    removals: removals.map((op) => op.label), count: operations.length,
  };
  async function apply(mode: ConfigImportMode | null): Promise<ConfigTransferResult> {
    if (!mode) return { ...result, canceled: true };
    for (const op of operations) {
      if (op.conflict && mode === "skip") { result.skipped++; continue; }
      try { await op.apply(); result.applied++; }
      catch { result.failed++; result.warnings.push(`${op.label}：写入失败，请检查配置内容和依赖的模型提供商后重试。`); }
    }
    if (mode === "replace" && result.failed === 0) {
      if (file.models) {
        try { await restoreImportedProviderOrder(host, file.models.providers.providers, providers); }
        catch { result.failed++; result.warnings.push("提供商顺序恢复失败，未执行后续移除。"); }
      }
      for (const op of removals) {
        if (result.failed) { result.skipped++; continue; }
        try { await op.apply(); result.applied++; }
        catch { result.failed++; result.warnings.push(`${op.label}：移除未完成，其余条目已保留。`); }
      }
    } else if (mode === "replace" && removals.length) {
      result.skipped += removals.length;
      result.warnings.push("部分配置保存失败，未移除本机其他提供商或子智能体。");
    }
    return result;
  }
  return { preview, apply, providerChanges };
}
