/** 编辑器只保存稳定 ID，旧名称和厂商标识仅用于读回。 */
import {
  isActiveInProject,
  parsePluginSubagentModels,
  subagentPinProvider,
  modelWireIdsEqual as sameComposerModelId,
  type ModelInfo,
  type PluginSummary,
  type ProviderPublic,
} from "@pi-desktop/shared";
import { defaultModelOptions } from "./default-model";

export type SubagentModelChoice = {
  /** Frontmatter `model:` value. */
  value: string;
  modelId: string;
  modelName?: string;
  providerId: string;
  providerName: string;
  vendorKey?: string;
};

export type SubagentModelChoiceGroup = {
  providerId: string;
  providerName: string;
  choices: SubagentModelChoice[];
};

/** True when the Composer would offer this provider's configured models. */
export function isSubagentModelProvider(provider: ProviderPublic): boolean {
  return (
    provider.enabled &&
    (provider.hasSecret || Boolean(provider.hasOauth) || provider.authKind === "none")
  );
}

export function subagentModelPin(provider: Pick<ProviderPublic, "id">, modelId: string): string {
  return `${provider.id}/${modelId}`;
}

export function subagentModelPinParts(
  pin: string,
): { providerPart: string; modelId: string } | null {
  const trimmed = pin.trim();
  const slash = trimmed.indexOf("/");
  if (slash < 1 || slash === trimmed.length - 1) return null;
  return {
    providerPart: trimmed.slice(0, slash),
    modelId: trimmed.slice(slash + 1),
  };
}

/** Saved-row identity is independent of whether the picker can offer it. */
export function subagentModelDisplay(
  pin: string,
  providers: readonly ProviderPublic[],
  imageGeneration?: import("@pi-desktop/shared").ImageGenerationBindings | null,
  discovered?: Record<string, readonly ModelInfo[] | undefined>,
  choices: readonly SubagentModelChoice[] = [],
): { providerId: string; providerName: string; modelId: string; modelName?: string; status: "available" | "disabled" | "unavailable" } | null {
  if (pin.startsWith("mcp:")) {
    const choice = choices.find((choice) => choice.value === pin);
    if (!choice) return null;
    const { providerId, providerName, modelId, modelName } = choice;
    return { providerId, providerName, modelId, modelName, status: "available" };
  }
  const parts = subagentModelPinParts(pin);
  if (!parts) return null;
  const provider = subagentPinProvider(parts.providerPart, providers);
  if (!provider) return null;
  const model = defaultModelOptions([provider], imageGeneration, discovered).find((option) =>
    sameComposerModelId(parts.modelId, option.modelId));
  if (!model) return null;
  return {
    providerId: provider.id,
    providerName: provider.name,
    modelId: model.modelId,
    status: !provider.enabled ? "disabled" : isSubagentModelProvider(provider) ? "available" : "unavailable",
  };
}

/** Configured models the sheet can pin, in provider order, with unambiguous pins. */
export function subagentModelChoices(
  providers: readonly ProviderPublic[],
  imageGeneration?: import("@pi-desktop/shared").ImageGenerationBindings | null,
  discovered?: Record<string, readonly ModelInfo[] | undefined>,
): SubagentModelChoice[] {
  const runnableProviders = providers.filter(isSubagentModelProvider);
  const seen = new Set<string>();
  const choices: SubagentModelChoice[] = [];
  for (const { provider, modelId } of defaultModelOptions(
    runnableProviders,
    imageGeneration,
    discovered,
  )) {
    const value = subagentModelPin(provider, modelId);
    if (seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    choices.push({
      value,
      modelId,
      providerId: provider.id,
      providerName: provider.name,
      vendorKey: provider.vendorKey,
    });
  }
  return choices;
}

export function subagentPluginModelChoices(
  plugins: readonly PluginSummary[],
  projectPath: string | undefined,
): SubagentModelChoice[] {
  return plugins.flatMap((plugin) => {
    const executor = plugin.subagentExecutor;
    if (!executor || plugin.status !== "ready" || !isActiveInProject(plugin, projectPath)) return [];
    const setting = plugin.settings?.find((item) => item.scope === "plugin" && item.key === executor.modelsSetting);
    const providerId = `mcp:${plugin.id}`;
    return parsePluginSubagentModels(setting?.value ?? setting?.default).map(({ id, name }) => ({
      providerId,
      providerName: `${plugin.name} · MCP`,
      modelId: id,
      modelName: name,
      value: `${providerId}/${id}`,
    }));
  });
}

export function groupSubagentModelChoices(
  choices: readonly SubagentModelChoice[],
): SubagentModelChoiceGroup[] {
  const groups: SubagentModelChoiceGroup[] = [];
  for (const choice of choices) {
    const last = groups[groups.length - 1];
    if (last && last.providerId === choice.providerId) last.choices.push(choice);
    else {
      groups.push({
        providerId: choice.providerId,
        providerName: choice.providerName,
        choices: [choice],
      });
    }
  }
  return groups;
}

function selectedChoice(pin: string, choices: readonly SubagentModelChoice[], providers?: readonly ProviderPublic[]) {
  if (pin.startsWith("mcp:")) return choices.find(choice => choice.value === pin);
  const parts = subagentModelPinParts(pin);
  if (!parts) return undefined;
  const rows = providers ?? [...new Map(choices.map(choice => [choice.providerId, {
    id: choice.providerId, name: choice.providerName, vendorKey: choice.vendorKey,
  }])).values()];
  const row = subagentPinProvider(parts.providerPart, rows);
  return row && choices.find(choice => choice.providerId === row.id && sameComposerModelId(parts.modelId, choice.modelId));
}

export function subagentModelSelectValue(pin: string, choices: readonly SubagentModelChoice[], providers?: readonly ProviderPublic[]): string {
  return selectedChoice(pin.trim(), choices, providers)?.value ?? pin.trim();
}

/**
 * A pin that is not in the configured list, so the select must keep it as an
 * extra option instead of snapping to inherit on edit.
 */
export function subagentModelOrphanPin(
  pin: string,
  choices: readonly SubagentModelChoice[],
  providers?: readonly ProviderPublic[],
): string | null {
  const trimmed = pin.trim();
  if (!trimmed) return null;
  if (selectedChoice(trimmed, choices, providers)) return null;
  return trimmed;
}
