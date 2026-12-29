import { randomUUID } from "node:crypto";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
  isSubagentAssignableTool, isSubagentExtensionSelected, resolveSubagentToolNames, SUBAGENT_ASSIGNABLE_TOOLS, SUBAGENT_INHERIT_DENY_TOOLS,
  SUBAGENT_SKILL_PREFIX,
  type SubagentDefinition, type SubagentExtensionLoading, type TrustedExtensionLoadReport, type TrustedExtensionSpec,
} from "@pi-desktop/shared";
import { Type } from "typebox";
import { searchDeferredTools } from "./deferred-tool-activation.js";
import { scopeSafeToolNames } from "./delegation-scope.js";
import type { RuntimeExpertConfig } from "./expert-finish-gate.js";
import { filterNonExpertToolNames } from "./expert-runtime-bridge.js";
import { pluginSkillsPrompt, SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import type { PluginSkillDef } from "./plugin-skills.js";

const SKILL = SKILL_TOOL_NAME;
const SEARCH = "ToolSearch";
const MAX_CATALOG_TOOLS = 40;

type ToolCategory = "plugins" | "mcp";
type Rule = NonNullable<SubagentExtensionLoading[keyof SubagentExtensionLoading]>;
export type ExtensionToolOrigin = {
  name: string;
  pluginId?: string;
  mcpServerId?: string;
  /** Stable across wrapper rebuilds, not across replacement registrations. */
  registration?: object;
};

/** Trusted extensions may choose arbitrary tool names. Bind them to the
 * loaded plugin, never to a guessed prefix or the extension's file path. */
export function trustedToolOrigins(
  specs: readonly TrustedExtensionSpec[], reports: readonly TrustedExtensionLoadReport[],
): Map<string, ExtensionToolOrigin> {
  const owners = new Map(specs.map(spec => [spec.id, spec]));
  const result = new Map<string, ExtensionToolOrigin>();
  for (const report of reports) {
    const spec = owners.get(report.extensionId);
    if (report.state !== "loaded" || spec?.source !== "plugin" || !spec.pluginId) continue;
    for (const name of report.toolNames) {
      result.set(name, { name, pluginId: spec.pluginId, registration: spec });
    }
  }
  return result;
}

/** Only the registry can bind a private skill to a user role. A bundled role
 * with the same name must not inherit that binding. */
export function ownedSubagentSkills(role: SubagentDefinition) {
  return role.source === "user" && !role.modeOwner && role.extensionLoading?.skills
    ? role.privateSkills?.filter(skill => skill.id.startsWith(SUBAGENT_SKILL_PREFIX)) ?? [] : [];
}

/** Build the same guarded executor for a private-only catalog without adding
 * Skill to the parent's prompt, ToolSearch or PTC controls. */
export function withDelegateSkillExecutor(
  tools: AgentTool[], skill: AgentTool | undefined, roles: readonly SubagentDefinition[],
): AgentTool[] {
  return skill && !tools.includes(skill) && roles.some(role => ownedSubagentSkills(role).length)
    ? [...tools, skill] : tools;
}

function admits(rule: Rule | undefined, id: string, inherited: boolean): boolean {
  if (!rule) return inherited;
  return rule.mode !== "off" && isSubagentExtensionSelected(rule, id);
}

export function selectSubagentExtensions(options: {
  definition: SubagentDefinition;
  legacy: readonly string[];
  availableNames: readonly string[];
  nativeNames: ReadonlySet<string>;
  origins: readonly ExtensionToolOrigin[];
  skills: readonly PluginSkillDef[];
  parentDeferred: ReadonlySet<string>;
  parentActive: ReadonlySet<string>;
}) {
  const { definition, nativeNames } = options;
  const loading = definition.source === "user" ? definition.extensionLoading : undefined;
  const deferred = new Map<string, { id: string; initiallyActive: boolean }>();
  const selected = new Map<string, string>();
  if (!loading) return { names: [...options.legacy], skills: undefined, eagerSkills: false, deferred, selected };

  const legacy = new Set(options.legacy);
  const available = new Set(options.availableNames);
  const names = new Set<string>();
  const base = definition.inheritTools && !definition.tools.length ? SUBAGENT_ASSIGNABLE_TOOLS : definition.tools;
  for (const name of base) {
    if (isSubagentAssignableTool(name) && nativeNames.has(name) && available.has(name) && legacy.has(name)) names.add(name);
  }
  const skills: PluginSkillDef[] = [];
  if (nativeNames.has(SKILL) && available.has(SKILL)) {
    const seen = new Set<string>();
    for (const skill of options.skills) {
      if (!skill.id || seen.has(skill.id) || /^(mode|expert):/.test(skill.id) || skill.id.startsWith(SUBAGENT_SKILL_PREFIX)) continue;
      if (!admits(loading.skills, skill.id, legacy.has(SKILL))) continue;
      seen.add(skill.id);
      skills.push(skill);
    }
    for (const skill of ownedSubagentSkills(definition)) {
      if (seen.has(skill.id) || !admits(loading.skills, skill.id, false)) continue;
      seen.add(skill.id);
      skills.push(skill);
    }
    if (skills.length) names.add(SKILL);
  }
  const origins = new Map(options.origins.map(origin => [origin.name, origin]));
  for (const name of available) {
    const source = origins.get(name);
    if (!source || nativeNames.has(name) || isSubagentAssignableTool(name) || name === SKILL ||
        SUBAGENT_INHERIT_DENY_TOOLS.includes(name) || Boolean(source.mcpServerId) === Boolean(source.pluginId)) continue;
    const category: ToolCategory = source.mcpServerId ? "mcp" : "plugins";
    const id = source.mcpServerId || source.pluginId;
    const rule = loading[category];
    if (!id || !admits(rule, id, legacy.has(name))) continue;
    names.add(name);
    selected.set(name, category + ":" + id);
    if (rule?.mode === "auto" || (rule?.mode === "follow" && options.parentDeferred.has(name))) {
      deferred.set(name, { id, initiallyActive: rule.mode === "follow" && options.parentActive.has(name) });
    }
  }
  return { names: [...names], skills, eagerSkills: loading.skills?.mode === "all", deferred, selected };
}

type ExtensionSelection = ReturnType<typeof selectSubagentExtensions>;

export function selectDelegateTools(options: {
  definition: SubagentDefinition;
  catalog: ReadonlyMap<string, AgentTool>;
  builtins: WeakSet<AgentTool>;
  catalogSkill?: AgentTool;
  origins: WeakMap<AgentTool, ExtensionToolOrigin>;
  expert?: RuntimeExpertConfig;
  allowed: (name: string) => boolean;
  skills: readonly PluginSkillDef[];
  parentDeferred: ReadonlySet<string>;
  parentActive: ReadonlySet<string>;
  writeScope?: readonly string[];
}) {
  const { definition, builtins, allowed, expert } = options;
  // Do not publish a new Skill tool to the session for a private-only catalog.
  const catalog = options.catalogSkill && !options.catalog.has(SKILL) && ownedSubagentSkills(definition).length
    ? new Map(options.catalog).set(SKILL, options.catalogSkill) : options.catalog;
  const parentNames = filterNonExpertToolNames([...catalog.keys()], expert);
  const nativeNames = new Set<string>();
  const origins: ExtensionToolOrigin[] = [];
  if (definition.source === "user" && definition.extensionLoading) {
    for (const [name, tool] of catalog) {
      if (builtins.has(tool) || tool === options.catalogSkill) nativeNames.add(name);
      const source = options.origins.get(tool);
      if (source) origins.push(source);
    }
  }
  const extensions = selectSubagentExtensions({
    definition, availableNames: parentNames.filter(allowed),
    legacy: resolveSubagentToolNames(definition, parentNames).filter(allowed),
    nativeNames, origins, skills: options.skills, parentDeferred: options.parentDeferred, parentActive: options.parentActive,
  });
  const names = options.writeScope ? scopeSafeToolNames(extensions.names, options.writeScope).kept : extensions.names;
  const tools = names.flatMap(name => {
    const tool = catalog.get(name);
    return tool && (!options.writeScope || builtins.has(tool) || tool === options.catalogSkill) ? [tool] : [];
  });
  return { tools, extensions };
}

/** One catalog per delegate, never the parent's ToolSearch closure. */
export function delegateToolActivation(
  tools: readonly AgentTool[],
  deferred: ReadonlyMap<string, { id?: string; initiallyActive: boolean }>,
  history: readonly AgentMessage[] = [],
  restored: readonly string[] = [],
) {
  const catalog = tools.filter(tool => deferred.has(tool.name));
  const eligible = new Set(catalog.map(tool => tool.name));
  const active = new Set(catalog.filter(tool => deferred.get(tool.name)?.initiallyActive).map(tool => tool.name));
  function activate(names: readonly unknown[]): string[] {
    const added: string[] = [];
    for (const name of names) {
      if (typeof name !== "string" || !eligible.has(name) || active.has(name)) continue;
      active.add(name);
      added.push(name);
    }
    return added;
  }
  if (Array.isArray(restored)) activate(restored);
  for (const message of history) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== SEARCH) continue;
    const details: unknown = message.details;
    if (details && typeof details === "object" && "addedToolNames" in details && Array.isArray(details.addedToolNames)) {
      activate(details.addedToolNames);
    }
  }
  const names = () => new Set(tools.filter(tool => !eligible.has(tool.name) || active.has(tool.name)).map(tool => tool.name));
  const pending = catalog.filter(tool => !active.has(tool.name));
  if (!pending.length) return { names, search: undefined, guidance: undefined };
  const preview = pending.slice(0, MAX_CATALOG_TOOLS).map(tool =>
    `- ${tool.name}: ${tool.description.replace(/\s+/gu, " ").slice(0, 140)}`,
  );
  if (pending.length > preview.length) preview.push(`- ${pending.length - preview.length} more; search by source name or capability.`);
  const search: AgentTool = {
    name: SEARCH,
    label: "Tool Search",
    description: "Find and activate this delegate's on-demand tools. Activation takes effect on the next model turn and does not bypass approval.",
    parameters: Type.Object({ query: Type.String({ description: "Exact tool name, source id, or short capability description." }) }),
    executionMode: "sequential",
    execute: async (_id, params) => {
      const query = params && typeof params === "object" && "query" in params ? params.query : undefined;
      const phrase = typeof query === "string" ? query.trim().replace(/^\++/, "") : "";
      const exact = catalog.find(tool => tool.name.toLowerCase() === phrase.toLowerCase());
      const candidates = catalog.map(tool => ({
        name: tool.name, description: `${deferred.get(tool.name)?.id ?? ""} ${tool.description}`,
      }));
      const matches = exact ? [exact.name] : searchDeferredTools(phrase, candidates.filter(tool => !active.has(tool.name)));
      if (!matches.length) matches.push(...searchDeferredTools(phrase, candidates));
      const addedToolNames = activate(matches);
      const text = addedToolNames.length ? `Activated on-demand tools: ${addedToolNames.join(", ")}. They are available on the next model turn.`
        : matches.length ? `These tools are already active: ${matches.join(", ")}.` : "No matching on-demand tool.";
      return { content: [{ type: "text", text }], details: { addedToolNames } };
    },
  };
  return { names: () => new Set([...names(), SEARCH]), search, guidance: `On-demand tools (use ToolSearch before calling an inactive tool):\n${preview.join("\n")}` };
}

export function restrictDelegateSkill(tool: AgentTool, skills: readonly PluginSkillDef[], stillAvailable: (id: string) => boolean): AgentTool {
  const ids = new Set(skills.map(skill => skill.id));
  return {
    ...tool,
    execute: async (callId, params, signal, update) => {
      const id = params && typeof params === "object" && "id" in params && typeof params.id === "string" ? params.id.trim() : "";
      if (!ids.has(id) || !stillAvailable(id)) throw new Error("Skill is not available to this delegate. Use an id from its Skills section.");
      const result = await tool.execute(callId, { id }, signal, update);
      signal?.throwIfAborted();
      if (!stillAvailable(id)) throw new Error("Skill is not available to this delegate.");
      // A failed host lookup can return the session-wide list; a restricted
      // delegate must not see unselected IDs in tool details or text.
      if ("isError" in result && result.isError === true) {
        return { ...result, content: [{ type: "text", text: `Skill '${id}' could not be loaded.` }], details: undefined };
      }
      return result;
    },
  };
}

export async function loadDelegateSkillGuidance(options: {
  skills: readonly PluginSkillDef[];
  load: (id: string) => ReturnType<AgentTool["execute"]>;
  signal: AbortSignal;
}): Promise<string | undefined> {
  if (!options.skills.length) return undefined;
  const sections: string[] = [];
  for (const skill of options.skills) {
    options.signal.throwIfAborted();
    const result = await options.load(skill.id);
    const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    sections.push([`## ${skill.id} — ${skill.name}`, skill.description, text || "Skill could not be loaded."].filter(Boolean).join("\n"));
  }
  return ["# Skills (preloaded)", ...sections].join("\n\n");
}

export function prepareDelegateRun(options: {
  composePrompt: (skills: string | null | undefined, names: string[], search?: string) => string;
  delegateTools: readonly AgentTool[];
  extensions: ExtensionSelection;
  initialMessages?: readonly AgentMessage[];
  activeExtensionTools?: readonly string[];
  origins: WeakMap<AgentTool, ExtensionToolOrigin>;
  getCatalogTool: (name: string) => AgentTool | undefined;
  canUseTool: (name: string) => boolean;
  isSkillAvailable: (id: string) => boolean;
  scopeTools: (tools: AgentTool[]) => AgentTool[];
  releaseToolCall: (id: string) => void;
}) {
  const { delegateTools, extensions } = options;
  const skills = extensions.skills === undefined ? undefined : delegateTools.some(tool => tool.name === SKILL) ? extensions.skills : [];
  let skillsGuidance = skills === undefined ? undefined : pluginSkillsPrompt(skills) ?? null;
  const activation = delegateToolActivation(delegateTools, extensions.deferred, options.initialMessages, options.activeExtensionTools);
  const prompt = () => options.composePrompt(skillsGuidance, [...activation.names()], activation.guidance);
  const restrictedTools = delegateTools.map(tool => {
    if (skills && tool.name === SKILL) return restrictDelegateSkill(tool, skills, options.isSkillAvailable);
    if (!extensions.selected.has(tool.name)) return tool;
    return { ...tool, execute: async (...args: Parameters<AgentTool["execute"]>) => {
      // An already spawned delegate cannot dispatch a replacement registration.
      const current = options.getCatalogTool(tool.name);
      const registration = options.origins.get(tool)?.registration;
      if (!options.canUseTool(tool.name) || !current || !registration || options.origins.get(current)?.registration !== registration) {
        throw new Error("Extension tool registration changed. Start a new delegation.");
      }
      if (extensions.deferred.has(tool.name) && !activation.names().has(tool.name)) {
        throw new Error("Activate the tool with ToolSearch before using it.");
      }
      return tool.execute(...args);
    } };
  });
  if (activation.search) restrictedTools.push(activation.search);
  const tools = options.scopeTools(restrictedTools);
  const eagerSkillTool = extensions.eagerSkills ? tools.find(tool => tool.name === SKILL) : undefined;
  const prepareSystemPrompt = eagerSkillTool && skills?.length ? async (signal: AbortSignal) => {
    skillsGuidance = await loadDelegateSkillGuidance({
      skills, signal,
      load: async id => {
        const callId = randomUUID();
        try { return await eagerSkillTool.execute(callId, { id }, signal); }
        finally { options.releaseToolCall(callId); }
      },
    }) ?? null;
    return prompt();
  } : undefined;
  return {
    prompt, tools,
    activeToolNames: activation.search ? activation.names : undefined,
    activeExtensionTools: extensions.deferred.size ? () => [...activation.names()].filter(name => extensions.deferred.has(name)) : undefined,
    prepareSystemPrompt,
  };
}
