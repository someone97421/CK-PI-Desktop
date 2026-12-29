import { acceptsCodemodePreference, isAgentLikeMode, resolveContextRetention, type SessionSummary } from "@pi-desktop/shared";
import { instructionRuntimeId } from "./context-providers";
import { legacyPtcResources } from "./legacy-ptc";
import { runtimeToolDefinitions } from "./tool-binding";
import { sessionSubagentsEnabled } from "./session-subagents";
import { join } from "node:path";
import {
  GEN_UI_DIRECTORY_NAME,
  DEFAULT_AUDIO_ENHANCEMENT_PROMPT,
  DEFAULT_VIDEO_ENHANCEMENT_PROMPT,
  ErrorCodes as SharedErrorCodes,
  isCommandShellCatalog,
  JEV_API_KEY_SECRET_REF,
  imageGenerationBindings,
  isImageOnlyChatModel,
  appDefaultThinkingLevel,
  isSessionThinkingLevel,
  modelWireIdsEqual,
  isLocalEngineBaseUrl, type LiveContextWindowMetadata,
  normalizeBuiltinMode,
  parsePluginSubagentModels,
  readProviderRetryCount,
  resolveBindingLimits,
  trustedExtensionAgentKeyFromProviderId,
  type AppSettings,
  type CommandShellCatalog,
  type McpServerRecord,
  type ModelBinding,
  type ModelInfo,
  type Mode,
  type ModeDefinition,
  type SessionThinkingLevel,
  type SubagentDefinition,
  type UserSubagentRecord,
  normalizeRunStatusReminderMinutes,
  normalizeAskToolTimeoutMinutes,
} from "@pi-desktop/shared";
import {
  capabilitiesFromModelConfig,
  mediaCapabilitiesForProvider,
  clampThinkingLevel,
  loadCustomSystemPrompt,
  loadInstructionChain,
  loadSubagentDefinitions,
  modelConfigWithBinding,
  modelConfigWithContextPercent,
  optionalProviderHeaders,
  resolveSubagentProviders,
  visionFromModelConfig,
  type RuntimeProviderConfig,
  type UserSubagentDocument,
} from "@pi-desktop/agent-runtime";
import { builtinSkills, VISUALIZE_SKILL_ID } from "../builtin-skills";
import { prepareConfigurationGuide } from "../configuration-guide";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import type { UserMcpRuntime } from "../user-mcp";
import type { RuntimeState } from "./context";
import { probeModelList } from "../model-discovery";
import type { RuntimeProvider } from "./provider-catalog";
import { getSessionCompactionModel } from "./session-compaction-models";
import { resolveSessionWorkspace } from "./session-workspace";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { loadRemoteWorkspaceInstructions } from "../remote/remote-workspace-instructions.js";
import { createUserSkillResolver } from "./user-skill-resolver";
import { createSessionSkillScopes } from "./session-skill-scopes";
import { prepareExpertForTurnLaunch, type ExpertServices, type ExpertSidecarPayload } from "../experts/index";
import { normalizeBaseMode, normalizeProviderRetryRules, type SessionExpertBinding } from "@pi-desktop/shared";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
  SHELL_NOT_FOUND: "SHELL_NOT_FOUND",
  PLAN_EXECUTION_INTERRUPTED: "PLAN_EXECUTION_INTERRUPTED",
  PLAN_PERMISSION_MODE_REQUIRED: "PLAN_PERMISSION_MODE_REQUIRED",
} as const;

export type SessionLaunchRuntimeDependencies = {
  runtimeState: RuntimeState;
  logger: Logger;
  userMcp: UserMcpRuntime;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  dataDir: string;
  vendorOAuth: VendorOAuth;
  modelsDevCatalog: ModelsDevCatalog;
  getWorkspacePath: () => string | null;
  resolveModeDefinition?: (mode: Mode) => Promise<ModeDefinition | undefined>;
  getExpertServices?: () => ExpertServices | undefined;
  pluginActiveInProject: (
    pluginId: string,
    projectPath: string | null | undefined,
  ) => boolean;
  bindingForModel: (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ) => ModelBinding | undefined;
  effectiveSubagentModelConfig: (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0],
  ) => {
    modelConfig: ReturnType<typeof modelConfigWithBinding>;
    capabilities: ReturnType<typeof capabilitiesFromModelConfig>;
  };
  normalizeThinkingLevel: (value: unknown) => SessionThinkingLevel;
  onLiveContextWindow?: (
    providerId: string,
    modelId: string,
    contextWindow: number,
    metadata?: LiveContextWindowMetadata,
  ) => void;
};

export function createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath,
  resolveModeDefinition,
  getExpertServices,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  onLiveContextWindow,
}: SessionLaunchRuntimeDependencies) {
  const isHostUnavailable = (error: unknown): boolean =>
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE;
  async function refreshUserMcp(
    projectPath: string | null | undefined = getWorkspacePath(),
  ): Promise<McpServerRecord[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.active", {
        projectPath: projectPath ?? null,
      });
      const servers = result.servers ?? [];
      userMcp.setRecords(servers, projectPath ?? null);
      return servers;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "mcp active list failed", { data: String(error) });
      }
      return [];
    }
  }

  // This runtime prepares and publishes each turn's Skill sources, so it owns
  // their registry; Main hands it to the sidecar and IPC revocation paths.
  const skillScopes = createSessionSkillScopes();
  const { activeUserSkills, prepareLaunch, loadUserSkillBody } = createUserSkillResolver(runtimeState, sessionProjects, logger, skillScopes);

  /** User subagent definitions filtered by project scope (D202). */
  async function activeUserSubagentDocuments(
    projectPath: string | undefined,
  ): Promise<UserSubagentDocument[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    let records: UserSubagentRecord[] = [];
    try {
      const result = await runtimeState.host!.call<{ subagents: UserSubagentRecord[] }>(
        "agents.active",
        { projectPath: projectPath ?? null },
      );
      records = result.subagents ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "subagent list failed", { data: String(error) });
      }
      return [];
    }
    const documents: UserSubagentDocument[] = [];
    const { readFile } = await import("node:fs/promises");
    for (const record of records) {
      try {
        documents.push({
          id: record.id, document: await readFile(record.path, "utf8"), filePath: record.path,
          ...(record.privateSkills?.length ? { privateSkills: record.privateSkills } : {}),
        });
      } catch (error) {
        logger.app("plugin", "warn", "subagent document unreadable", { data: { id: record.id, error: String(error) } });
      }
    }
    return documents;
  }

  /** Disabled builtin subagent ids (D202). */
  async function disabledBuiltinSubagents(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>("agents.disabledBuiltins");
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin subagent state failed", { data: String(error) });
      }
      return [];
    }
  }

  async function resolvePins(definitions: SubagentDefinition[], rows: RuntimeProvider[], current?: RuntimeProviderConfig) {
    return resolveSubagentProviders({
      definitions, providers: rows,
      getSecret: async id => (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
      resolveVendorBinding: async (pinned, id) => {
        const vendor = await vendorOAuth.bindingFor(pinned.id, id);
        const row = rows.find(candidate => candidate.id === pinned.id);
        if (!vendor || !row || !bindingForModel(row, id)?.contextWindowPercent) return vendor;
        return { ...vendor, modelConfig: effectiveSubagentModelConfig(row, id, vendor.modelConfig).modelConfig };
      },
      resolveModel: async (pinned, id) => {
        if (current?.modelConfig && pinned.id === current.id && modelWireIdsEqual(id, current.modelId)) {
          return { modelConfig: current.modelConfig, capabilities: capabilitiesFromModelConfig(current.modelConfig) };
        }
        const row = rows.find(candidate => candidate.id === pinned.id)!;
        return effectiveSubagentModelConfig(row, id, catalogModelConfigFor(modelsDevCatalog, {
          providerId: row.id, vendorKey: row.vendorKey, baseUrl: row.baseUrl, apiStyle: row.apiStyle, modelId: id,
        }));
      },
    });
  }

  // 仅在新委派时读取该角色当前的模型配置；工具、权限和提示词仍以本回合启动快照为准。
  async function refreshSubagentModels(name: string, projectPath: string | undefined) {
    const host = runtimeState.host;
    if (!host) throw new Error("host unavailable");
    const documents = await activeUserSubagentDocuments(projectPath);
    const catalog = await loadSubagentDefinitions(projectPath, { userDocuments: documents });
    const definition = catalog.definitions.find(item => item.name === name && item.source === "user");
    if (!definition) return null;
    const { model, fallbackModels, fallbackThinkingLevels, thinkingLevel } = definition;
    const [{ providers: rows }, settings] = await Promise.all([
      host.call<{ providers: RuntimeProvider[] }>("providers.list", { includeDisabled: true }),
      host.call<AppSettings>("settings.get"),
    ]);
    const { providers, failures } = await resolvePins([definition], rows);
    for (const binding of Object.values(providers)) binding.fileHosting = settings.fileHosting;
    return { model, fallbackModels, fallbackThinkingLevels, thinkingLevel, providers, failures };
  }

  /** Built-in skill activation is host-owned and defaults on. */
  async function disabledBuiltinSkills(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) {
      throw new Error("host unavailable while reading built-in skill activation");
    }
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>("skills.disabledBuiltins");
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin skill state failed", { data: String(error) });
      }
      throw error;
    }
  }

  async function resolveEffectiveCommandShell(): Promise<CommandShellCatalog> {
    if (!runtimeState.host) throw new Error("host unavailable");
    const catalog = await runtimeState.host!.call<CommandShellCatalog>("commandShells.list");
    if (!isCommandShellCatalog(catalog)) {
      throw Object.assign(new Error("Host returned an invalid command shell catalog"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (!catalog.effective || !catalog.effective.available) {
      throw Object.assign(
        new Error("No available command shell is configured for this session"),
        { errorCode: ErrorCodes.SHELL_NOT_FOUND },
      );
    }
    return catalog;
  }

  async function resolveAuxiliaryProvider(
    providers: RuntimeProvider[],
    settings: Pick<AppSettings, "imageGeneration" | "imageGenerationModels" | "fileHosting">,
    providerId?: string,
    modelId?: string,
  ): Promise<RuntimeProviderConfig | undefined> {
    if (!providerId || !modelId) return undefined;
    const row = providers.find(
      (candidate) => candidate.id === providerId && candidate.enabled !== false,
    );
    const binding = row && bindingForModel(row, modelId);
    // A stale selection must not resurrect a removed model or block the main turn.
    if (!row || !binding) return undefined;
    try {
      const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
      const vendorBinding = isVendorAccount
        ? await vendorOAuth.bindingFor(row.id, binding.id)
        : undefined;
      if (isVendorAccount && !vendorBinding) return undefined;
      const apiKey = isVendorAccount || row.authKind === "none"
        ? ""
        : (await runtimeState.host!.call<{ value?: string }>(
            "providers.getSecret", { id: row.id },
          )).value ?? "";
      if (!apiKey && !isVendorAccount && row.authKind !== "none") return undefined;
      const baseUrl = vendorBinding?.baseUrl ?? row.baseUrl;
      const catalogConfig = vendorBinding?.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
        vendorKey: row.vendorKey,
        baseUrl,
        apiStyle: vendorBinding?.apiStyle ?? row.apiStyle,
        modelId: binding.id,
      });
      const resolved = resolveBindingLimits(catalogConfig, binding);
      const modelConfig = modelConfigWithContextPercent(
        modelConfigWithBinding(resolved.catalogConfig, resolved.binding), binding.contextWindowPercent,
      );
      if (isImageOnlyChatModel(
        imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration),
        row.id,
        binding.id,
        modelConfig,
      )) return undefined;
      const capabilities = capabilitiesFromModelConfig(modelConfig);
      return {
        id: row.id,
        name: row.name,
        vendorKey: row.vendorKey,
        baseUrl,
        modelId: binding.id,
        apiKey,
        authKind: row.authKind,
        apiStyle: vendorBinding?.apiStyle ?? row.apiStyle,
        ...optionalProviderHeaders(row.headers),
        supportsReasoning: capabilities.supportsReasoning,
        supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
        modelConfig,
        fileHosting: settings.fileHosting,
      };
    } catch {
      // 辅助模型不可用时不阻断普通文本请求。
      return undefined;
    }
  }

  /**
   * The worktree root of an isolated session, resolved by host-core from its
   * own registry; `undefined` for every other session. A missing worktree
   * fails the launch instead of silently falling back to the main checkout.
   */
  async function isolatedWorkspaceRoot(
    sessionId: string,
    session: { worktree?: unknown } | null | undefined,
  ): Promise<string | undefined> {
    if (!session?.worktree) return undefined;
    if (!runtimeState.host) throw new Error("host unavailable");
    const result = await runtimeState.host.call<{ path?: string }>("worktree.location", {
      sessionId,
    });
    const root = typeof result.path === "string" ? result.path.trim() : "";
    if (!root) throw new Error("isolated worktree location unavailable");
    return root;
  }

  async function resolveAgentModel(
    session: any,
    settings: any,
    overrides: {
      providerId?: string;
      modelId?: string;
      thinkingLevel?: SessionThinkingLevel;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    await modelsDevCatalog.ensureLoaded();
    const { providers: allProviders } = await runtimeState.host!.call<{ providers: RuntimeProvider[] }>(
      "providers.list",
      { includeDisabled: true },
    );
    const providers = { providers: allProviders.filter(row => row.enabled !== false) };
    for (const row of providers.providers) modelsDevCatalog.configureAccount(row);
    const requestedProviderId = overrides.providerId ?? session.providerId;
    const extensionAgentKey = requestedProviderId
      ? trustedExtensionAgentKeyFromProviderId(requestedProviderId)
      : undefined;
    const provider: RuntimeProvider = extensionAgentKey
      ? {
          id: requestedProviderId!,
          name: "Plugin agent",
          modelId: overrides.modelId ?? session.modelId,
          authKind: "none",
          extensionAgentKey,
        }
      : requestedProviderId
        ? providers.providers.find((item) => item.id === requestedProviderId && item.enabled !== false)!
        :
        providers.providers.find((item) => item.id === settings.defaultProviderId) ||
        providers.providers.find(
          (item) => item.hasSecret || item.hasOauth || item.authKind === "none",
        ) ||
        providers.providers[0];
    if (!provider) {
      throw Object.assign(new Error("No provider configured"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    modelsDevCatalog.configureAccount(provider);
    // Plugin-owned agents resolve credentials and transport inside the trusted
    // extension; the host never reads or injects a secret for them.
    const isExtensionAgent = Boolean(extensionAgentKey);
    const isVendorAccount = !isExtensionAgent && provider.authKind === OAUTH_AUTH_KIND;
    const secret = isExtensionAgent || isVendorAccount
      ? { value: undefined }
      : await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
          id: provider.id,
        });
    if (!secret.value && !isExtensionAgent && !isVendorAccount && provider.authKind !== "none") {
      throw Object.assign(new Error("Provider API key missing"), {
        errorCode: ErrorCodes.PROVIDER_SECRET_MISSING,
      });
    }
    const modelId = isExtensionAgent
      ? overrides.modelId ?? session.modelId
      : (provider.id === requestedProviderId
        ? overrides.modelId ?? session.modelId
        : undefined) ||
      (provider.id === settings.defaultProviderId
        ? settings.defaultModelId
        : undefined) ||
      provider.models?.[0]?.id ||
      provider.defaultModelId;
    if (!modelId) {
      throw Object.assign(new Error("No model selected for provider"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    // The authenticated collection owns a vendor account's available model IDs
    // and wire endpoint. models.dev owns metadata; one account can span multiple
    // wire APIs and gateway catalogs.
    const vendorBinding = isVendorAccount
      ? await vendorOAuth
          .bindingFor(provider.id, modelId)
          .catch(() => undefined)
      : undefined;
    if (isVendorAccount && !vendorBinding) {
      throw Object.assign(
        new Error(`Vendor account does not offer model "${modelId}"`),
        { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED },
      );
    }
    const storedModel = bindingForModel(provider, modelId);
    const apiStyle = vendorBinding?.apiStyle ?? provider.apiStyle;
    const baseUrl = vendorBinding?.baseUrl ?? provider.baseUrl;
    const catalogModelConfig = vendorBinding?.modelConfig ??
      catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl,
        apiStyle,
        modelId,
      });
    const limits = resolveBindingLimits(catalogModelConfig, storedModel);
    const resolved = limits.binding
      ? modelConfigWithBinding(limits.catalogConfig, limits.binding)
      : limits.catalogConfig;
    const reportedWindow = !isVendorAccount && provider.vendorKey?.trim().toLowerCase() !== "custom" &&
      storedModel?.contextWindowSource === "catalog"
      ? await reportedContextWindow(provider, modelId, secret.value)
      : undefined;
    const modelConfig = modelConfigWithContextPercent(reportedWindow === undefined ? resolved : {
      ...resolved,
      contextWindow: reportedWindow,
      catalogContextWindow: reportedWindow,
      limit: {
        ...resolved.limit,
        context: reportedWindow,
        // 随目录窗口同步的输入值不是独立上限，实时窗口扩大时也要一同更新。
        ...(resolved.limit?.input !== undefined && resolved.limit.input === resolved.limit.context
          ? { input: reportedWindow } : {}),
      },
    }, storedModel?.contextWindowPercent);
    if (isImageOnlyChatModel(
      imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration),
      provider.id,
      modelId,
      modelConfig,
    )) {
      throw Object.assign(new Error("The image model cannot be used for conversation; select a chat model"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    const thinkingCapabilities = capabilitiesFromModelConfig(modelConfig);
    const thinkingLevel = clampThinkingLevel(
      thinkingCapabilities,
      normalizeThinkingLevel(
        overrides.thinkingLevel ??
          (provider.id === requestedProviderId ? session.thinkingLevel : undefined) ??
          appDefaultThinkingLevel(settings, provider.id, modelId) ??
          storedModel?.defaultThinkingLevel,
      ),
    );
    return {
      providerId: provider.id,
      modelId,
      thinkingLevel,
      providers,
      allProviders,
      account: provider,
      storedModel,
      modelConfig, thinkingCapabilities,
      provider: {
        id: provider.id,
        name: provider.name,
        vendorKey: provider.vendorKey,
        baseUrl,
        modelId,
        apiKey: secret.value || "",
        authKind: provider.authKind,
        extensionAgentKey: provider.extensionAgentKey,
        apiStyle,
        ...optionalProviderHeaders(provider.headers),
        supportsReasoning: thinkingCapabilities.supportsReasoning,
        supportsVision: visionFromModelConfig(modelConfig),
        supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
        ...(modelConfig ? { modelConfig } : {}),
        fileHosting: settings.fileHosting,
      },
    };
  }

  async function reportedContextWindow(provider: RuntimeProvider, modelId: string, credential?: string): Promise<number | undefined> {
    const baseUrl = (provider.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (isLocalEngineBaseUrl(baseUrl)) {
      const probeStartedAt = Date.now();
      try {
        const probe = await probeModelList({
          baseUrl, apiKey: credential || provider.apiKey || "unused", headers: provider.headers,
          discoveryStyle: "openai_models", signal: AbortSignal.timeout(1500),
        });
        const live = probe.models.find(m => modelWireIdsEqual(m.modelId, modelId))?.contextWindow;
        if (typeof live === "number" && Number.isSafeInteger(live) && live > 0) {
          onLiveContextWindow?.(provider.id, modelId, live, { baseUrl, probeStartedAt });
          return live;
        }
      } catch {
        // 本地引擎离线时仍可使用该端点上次发布的窗口。
      }
    }
    try {
      const result = await runtimeState.host?.call<{
        models: (Pick<ModelInfo, "modelId" | "discoveryState"> & { reportedContextWindow?: number })[];
      }>("providers.listModels", {
        providerId: provider.id,
        endpoint: { baseUrl: provider.baseUrl ?? "", apiStyle: provider.apiStyle ?? "" },
      });
      const window = result?.models.find((model) =>
        model.discoveryState === "published" && modelWireIdsEqual(model.modelId, modelId),
      )?.reportedContextWindow;
      return typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : undefined;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("provider", "warn", "model discovery cache read failed", { data: String(error) });
      }
      return undefined;
    }
  }

  async function resolveMediaEnhancements(runtimeProvider: RuntimeProviderConfig, providers: RuntimeProvider[], settings: AppSettings) {
    const native = mediaCapabilitiesForProvider(runtimeProvider);
    async function resolveEnhancement(config: AppSettings["audioEnhancement"], capability: "supportsAudio" | "supportsVideo", defaultPrompt: string) {
      if (!config?.enabled || native[capability]) return undefined;
      const provider = await resolveAuxiliaryProvider(providers, settings, config.providerId, config.modelId);
      if (!provider || !mediaCapabilitiesForProvider(provider)[capability]) return undefined;
      return {
        provider,
        thinkingLevel: provider.supportedThinkingLevels.find(level => level === config.thinkingLevel) ?? "omit" as const,
        prompt: config.prompt?.trim() || defaultPrompt,
        contextTurns: Number.isSafeInteger(config.contextTurns) && config.contextTurns >= 0 ? config.contextTurns : 2,
      };
    }
    return {
      audioEnhancement: await resolveEnhancement(settings.audioEnhancement, "supportsAudio", DEFAULT_AUDIO_ENHANCEMENT_PROMPT),
      videoEnhancement: await resolveEnhancement(settings.videoEnhancement, "supportsVideo", DEFAULT_VIDEO_ENHANCEMENT_PROMPT),
    };
  }

  async function resolveAgentRuntimeLaunch(
    sessionId: string,
    session: any,
    settings: any,
    overrides: {
      mode?: Mode;
      turnId?: string;
      providerId?: string;
      modelId?: string;
      thinkingLevel?: SessionThinkingLevel;
      /**
       * `false` for a one-shot request that borrows the session's identity
       * but never runs a turn in it (the voice classifier): it must not
       * re-register the project a running turn of that session resolves
       * Skills, plugins and tools against.
       */
      registerSession?: boolean;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    const registerSession = overrides.registerSession !== false;
    const remoteWorkspace = session.remoteWorkspace as { hostKey: string; path: string } | undefined;
    const skillSources = prepareLaunch(sessionId, remoteWorkspace);
    const remoteBoot = remoteWorkspace ? getActiveRemoteHostsBoot() : null;
    if (remoteWorkspace && !remoteBoot) throw new Error("remote host unavailable");
    const commandShell = remoteWorkspace
      ? await remoteBoot!.workspaceCommandShell(remoteWorkspace.hostKey)
      : (await resolveEffectiveCommandShell()).effective!;
    const {
      account: provider, providers, allProviders, storedModel, thinkingLevel, modelId,
      provider: runtimeProvider, modelConfig, thinkingCapabilities,
    } = await resolveAgentModel(session, settings, overrides);
    const sessionCompactionModel = getSessionCompactionModel(dataDir, sessionId);
    const resolveAux = (providerId?: string, modelId?: string) =>
      resolveAuxiliaryProvider(providers.providers, settings, providerId, modelId);
    const sessionCompaction = sessionCompactionModel &&
      await resolveAux(sessionCompactionModel.providerId, sessionCompactionModel.modelId);
    const compactionProvider = sessionCompaction ?? await resolveAux(settings.compactionProviderId, settings.compactionModelId);
    const { audioEnhancement, videoEnhancement } = await resolveMediaEnhancements(runtimeProvider, providers.providers, settings);
    const projectPath =
      session.projectPath?.trim() || session.temporaryWorkspacePath?.trim() || undefined;
    const localInstructionRoot = remoteWorkspace ? undefined : projectPath;
    // ADR 0329: an isolated session reads and writes files in its worktree.
    // `projectPath` stays the project identity (memory, skills, plugins, MCP,
    // subagents, group context); only files follow `workspaceRoot`. Remote
    // workspaces are never isolated.
    const workspaceRoot = remoteWorkspace
      ? undefined
      : await isolatedWorkspaceRoot(sessionId, session);
    let projectInstructions = await loadInstructionChain(
      remoteWorkspace ? undefined : (workspaceRoot ?? projectPath),
    );
    if (remoteWorkspace) {
      projectInstructions = await loadRemoteWorkspaceInstructions(
        remoteBoot!.workspaceFiles, remoteWorkspace, projectInstructions,
      );
    }
    // pi-compatible SYSTEM.md / APPEND_SYSTEM.md (issue #542): resolved once
    // per launch; a change retires the runtime through the reuse match.
    const customSystemPrompt = await loadCustomSystemPrompt(localInstructionRoot);
    let projectMemory: string | undefined;
    if (session.projectPath && projectPath) {
      try {
        const result = await runtimeState.host!.call<{
          context?: {
            roots?: Array<{ path?: string }>;
            instructions?: string;
            memory?: { content?: string };
          } | null;
        }>("project.group.context", { sessionId });
        const groupRoots = result.context?.roots ?? [];
        // An isolated session's root is its worktree; the group's other roots
        // are outside it and are not advertised (ADR 0329).
        const groupRootGuide = !workspaceRoot && groupRoots.length > 1
          ? [
              `Primary root: ${groupRoots[0]?.path ?? projectPath}`,
              ...groupRoots.slice(1).map((root) => `Additional root: ${root.path}`),
              "Use an absolute path when reading or editing an additional root.",
            ].join("\n")
          : "";
        const groupInstructions = result.context?.instructions?.trim();
        if (groupRootGuide || groupInstructions) {
          projectInstructions = {
            entries: [
              ...(projectInstructions?.entries ?? []),
              ...(groupRootGuide
                ? [{ source: "ChatGPT Project folders", content: groupRootGuide }]
                : []),
              ...(groupInstructions
                ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
                : []),
            ],
          };
        }
        const groupMemory = result.context?.memory?.content?.trim();
        if (groupMemory) projectMemory = groupMemory;
        if (!result.context) {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: session.projectKey ?? projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        }
      } catch {
        // Project context is best effort; it must never prevent a session launch.
        try {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: session.projectKey ?? projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        } catch {
          // Legacy memory is also best effort.
        }
      }
    }
    if (!remoteWorkspace && registerSession) sessionProjects.set(sessionId, projectPath ?? null);
    // Everything below is filtered by activation scope: a plugin, MCP server or
    // skill limited to certain projects must be invisible to a session on any
    // other one — not merely refused when called, since a tool the model can see
    // is a tool it will try.
    const userSkills = await activeUserSkills(projectPath, remoteWorkspace);
    await refreshUserMcp(projectPath);
    const mcpWorkingDirectory = projectPath ?? (await resolveSessionWorkspace(runtimeState.host!, sessionId)).path;
    const userMcpTools = await userMcp.toolsForProject(projectPath ?? null, mcpWorkingDirectory);
    // 启动只传技能摘要，调用时再按会话模式加载正文。
    const disabledSkillIds = await disabledBuiltinSkills();
    const mode = normalizeBuiltinMode(overrides.mode ?? session.mode ?? session.baseMode ?? settings.defaultMode);
    const legacy = await legacyPtcResources(runtimeState.host, mode, sessionId);
    const pluginSkills = [
      ...builtinSkills({
        disabledIds: disabledSkillIds,
        remote: Boolean(remoteWorkspace),
      }),
      ...plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      ...userSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
    ];
    // Subagents (ADR 0062): definitions are re-read per launch so editing
    // `~/.agents/subagents` or the registry takes effect on the next prompt, and every
    // pinned model is resolved here because credentials and the models.dev catalog
    // live on this side. The user's own definitions (D202) are scope-filtered like the
    // skills above; a delegate the model can see is one it will try to call.
    const subagentCatalog = await loadSubagentDefinitions(localInstructionRoot, {
      userDocuments: await activeUserSubagentDocuments(projectPath),
      // A switched-off builtin is dropped from what this prompt may delegate to.
      disabledBuiltins: await disabledBuiltinSubagents(),
    });
    const subagentBindings = await resolvePins(subagentCatalog.definitions, allProviders, runtimeProvider);
    // Delegation model catalog: every model binding flagged
    // `availableForSubagents` is pre-resolved so the system prompt can list
    // them and the parent agent can pass them to `Task.model` without an
    // extra RPC round-trip. Statically pinned entries from definitions take
    // precedence — they were resolved above with stricter diagnostics.
    const imageBindings = imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration);
    const externalSubagentModels: Record<string, { serverId: string; modelId: string }> = {};
    if (!remoteWorkspace) for (const { manifest } of plugins.listLoaded()) {
      const { id } = manifest;
      const executor = manifest.contributes?.subagentExecutor;
      if (!executor || !pluginActiveInProject(id, projectPath) || !plugins.subagentExecutorClient(id)) continue;
      try {
        const settings = await plugins.getPluginSettings(id);
        const selected = settings.find((entry) => entry.key === executor.modelsSetting);
        for (const model of parsePluginSubagentModels(selected?.value)) {
          externalSubagentModels[`mcp:${id}/${model.id}`] = { serverId: id, modelId: model.id };
        }
      } catch (error) {
        if (!isHostUnavailable(error)) {
          logger.app("plugin", "warn", "subagent executor settings failed", { sessionId, data: { id, error: String(error) } });
        }
      }
    }
    const subagentModelKeys: string[] = Object.keys(externalSubagentModels);
    for (const row of providers.providers) {
      if (!row.enabled) continue;
      for (const binding of row.models ?? []) {
        if (!binding.availableForSubagents) continue;
        const key = `${row.id}/${binding.id}`;
        if (subagentBindings.failures[key]) continue;
        if (subagentBindings.providers[key]) {
          if (isImageOnlyChatModel(imageBindings, row.id, binding.id, subagentBindings.providers[key].modelConfig)) continue;
          subagentModelKeys.push(key);
          continue; // already resolved, and independently opted in
        }
        const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
        let apiKey = "";
        if (!isVendorAccount && row.authKind !== "none") {
          try {
            apiKey =
              (
                await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
                  id: row.id,
                })
              ).value ?? "";
          } catch {
            continue; // skip if secret unavailable
          }
          if (!apiKey) continue;
        }
        let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
        let baseUrl = row.baseUrl;
        let apiStyle = row.apiStyle;
        if (isVendorAccount) {
          const vb = await vendorOAuth.bindingFor(row.id, binding.id).catch(() => undefined);
          if (!vb) continue;
          baseUrl = vb.baseUrl ?? baseUrl;
          apiStyle = vb.apiStyle ?? apiStyle;
          catalogModelConfig =
            vb.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
              providerId: row.id,
              vendorKey: row.vendorKey,
              baseUrl: vb.baseUrl ?? row.baseUrl,
              apiStyle: vb.apiStyle ?? row.apiStyle,
              modelId: binding.id,
            });
        } else {
          catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
            providerId: row.id,
            vendorKey: row.vendorKey,
            baseUrl: row.baseUrl,
            apiStyle: row.apiStyle,
            modelId: binding.id,
          });
        }
        const effective = row.id === provider.id && modelWireIdsEqual(binding.id, modelId)
          ? { modelConfig, capabilities: thinkingCapabilities }
          : effectiveSubagentModelConfig({ ...row, baseUrl, apiStyle }, binding.id, catalogModelConfig);
        if (isImageOnlyChatModel(imageBindings, row.id, binding.id, effective.modelConfig)) continue;
        const mc = effective.modelConfig;
        const caps = effective.capabilities;
        subagentBindings.providers[key] = {
          id: row.id,
          name: row.name,
          ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          modelId: binding.id,
          apiKey,
          ...(row.authKind ? { authKind: row.authKind } : {}),
          ...(apiStyle ? { apiStyle } : {}),
          ...optionalProviderHeaders(row.headers),
          supportsReasoning: caps.supportsReasoning, supportedThinkingLevels: [...caps.supportedThinkingLevels],
          ...(mc ? { modelConfig: mc } : {}),
        };
        subagentModelKeys.push(key);
      }
    }
    for (const binding of Object.values(subagentBindings.providers)) {
      binding.fileHosting = settings.fileHosting;
    }

    const subagentDiagnostics = [
      ...subagentCatalog.diagnostics,
      ...subagentBindings.diagnostics,
    ];
    if (subagentDiagnostics.length > 0) {
      logger.app("session", "warn", "subagent definitions have problems", {
        sessionId,
        data: { diagnostics: subagentDiagnostics },
      });
    }
    // Bind the vendor-account rows this turn is allowed to sign requests with:
    // the session's own provider, its compaction model and pinned subagent rows.
    // The sidecar may then ask main for request auth, but only for a row named here,
    // and the set is rewritten on every launch.
    runtimeState.sidecar?.setVendorAuthBindings(
      sessionId,
      [
        provider.id,
        ...(compactionProvider ? [compactionProvider.id] : []),
        ...(audioEnhancement ? [audioEnhancement.provider.id] : []),
        ...(videoEnhancement ? [videoEnhancement.provider.id] : []),
        ...Object.values(subagentBindings.providers).map((binding) => binding.id),
      ]
        .map((id) => providers.providers.find((row) => row.id === id))
        .flatMap((row) =>
          row?.authKind === OAUTH_AUTH_KIND
            ? [{ providerId: row.id }]
            : [],
        ),
    );
    const modeDefinition = legacy ? legacy.ptcSnapshot : await resolveModeDefinition?.(mode);
    if (remoteWorkspace && modeDefinition?.stages.length) {
      throw Object.assign(new Error("远程工作区不支持阶段模式"), { errorCode: "MODE_REMOTE_UNSUPPORTED" });
    }
    const baseMode = normalizeBaseMode(session.baseMode ?? mode);
    let expertPayload: ExpertSidecarPayload | undefined;
    const expertBinding = session.expert as SessionExpertBinding | null | undefined;
    const expertSvc = getExpertServices?.();
    if (expertBinding && expertSvc) {
      expertPayload = await prepareExpertForTurnLaunch({
        sessionId,
        binding: expertBinding,
        baseMode,
        projectPath: projectPath ?? null,
        workspacePath: workspaceRoot ?? projectPath,
        remoteWorkspace: Boolean(remoteWorkspace),
        host: runtimeState.host!,
        registry: expertSvc.registry,
        instances: expertSvc.instances,
        mcp: expertSvc.mcp,
        onExpertsChanged: expertSvc.onExpertsChanged,
      });
    }
    let jevApiKey: string | undefined;
    const codemodeEnabled = !legacy && (mode === "ptc" || (acceptsCodemodePreference(mode) && settings.codemodeEnabled === true));
    if (!legacy && isAgentLikeMode(mode) && settings.jevEnabled === true) {
      try {
        const saved = await runtimeState.host!.call<{ value?: string | null }>(
          "secrets.getForRuntime",
          { secretRef: JEV_API_KEY_SECRET_REF },
        );
        if (typeof saved.value === "string" && saved.value.trim().length > 0) {
          jevApiKey = saved.value;
        }
      } catch {
        logger.app("session", "warn", "Jev API key could not be loaded", {
          sessionId,
        });
      }
    }
    const scratchDir = join(dataDir, "scratch", sessionId);
    let configurationGuidePath: string | undefined;
    if (!remoteWorkspace) {
      try {
        configurationGuidePath = await prepareConfigurationGuide({
          scratchDir,
          dataDir,
          projectPath,
          workspaceRoot: workspaceRoot ?? projectPath ?? scratchDir,
        });
      } catch (error) {
        logger.app("session", "warn", "配置参考文档准备失败", {
          sessionId,
          data: String(error),
        });
      }
    }
    const localExpertRoleNames = new Set(
      (expertPayload?.localSubagents ?? []).map((sub) => sub.name.trim().toLowerCase()),
    );
    const subagents = expertPayload
      ? [
          ...expertPayload.localSubagents,
          ...(expertPayload.inheritGlobalSubagents
            ? subagentCatalog.definitions.filter(
                (def) => !localExpertRoleNames.has(def.name.trim().toLowerCase()),
              )
            : []),
        ]
      : subagentCatalog.definitions;
    const planTaskActive = session.task?.kind === "plan" && session.task?.phase !== "executing";
    // Published by the caller once the Host admits this launch's turn.
    const publishSkillSources = registerSession ? skillSources(projectPath, userSkills) : undefined;
    return {
      publishSkillSources,
      providerId: provider.id,
      modelId,
      projectPath,
      workspaceRoot,
      sidecarParams: {
        sessionId,
        pluginModelContextEnabled: true,
        mode,
        ...(modeDefinition ? { modeDefinition } : {}),
        sessionArtifactsEnabled: settings.sessionArtifactsEnabled === true,
        baseMode,
        ...(planTaskActive ? { planTaskActive: true } : {}),
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel,
        providerRetryCount: readProviderRetryCount(settings),
        providerRetryRules: normalizeProviderRetryRules(settings.providerRetryRules),
        runStatusReminderMinutes: normalizeRunStatusReminderMinutes(settings.runStatusReminderMinutes),
        askToolTimeoutMinutes: normalizeAskToolTimeoutMinutes(settings.askToolTimeoutMinutes),
        preSendCompactIdleMinutes: settings.preSendCompactIdleMinutes,
        preSendCompactOnModelChange: settings.preSendCompactOnModelChange,
        // The session `/fast` switch only reaches a model the user allowed it
        // for in model settings (ADR 0334).
        fastMode: session.fastMode === true && storedModel?.fastModeAllowed === true,
        ...(!legacy && isAgentLikeMode(mode) && settings.computerUse?.enabled === true ? { computerUseEnabled: true } : {}),
        backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled !== false && mode === "agent",
        ...(codemodeEnabled ? { codemodeEnabled } : {}),
        ...resolveContextRetention(settings),
        ...(jevApiKey ? { jevApiKey } : {}),
        commandShell,
        scratchDir,
        ...(configurationGuidePath ? { configurationGuidePath } : {}),
        // Remote-host tools write on that host; Main can only serve local files.
        // A disabled visualize skill also withholds the directory from the prompt.
        ...(remoteWorkspace || disabledSkillIds.includes(VISUALIZE_SKILL_ID)
          ? {}
          : { visualizationsDir: join(dataDir, GEN_UI_DIRECTORY_NAME, sessionId) }),
        attachmentsDir: join(dataDir, "attachments"),
        projectPath,
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        customSystemPrompt,
        projectInstructions,
        projectMemory,
        compactionProvider: compactionProvider && !sessionCompaction && isSessionThinkingLevel(settings.compactionThinkingLevel)
          ? { ...compactionProvider, compactionThinkingLevel: settings.compactionThinkingLevel }
          : compactionProvider,
        audioEnhancement,
        videoEnhancement,
        provider: runtimeProvider,
        pluginTools: [
          ...runtimeToolDefinitions(
            plugins.getTools().filter(tool => pluginActiveInProject(tool.pluginId, projectPath)),
            userMcpTools, projectPath, codemodeEnabled || mode === "ptc",
          ),
          ...(expertPayload?.mainPrivateTools ?? []).map((tool) => ({
            ...tool,
            name: tool.fullName,
            parameters: tool.schema,
          })),
          ...(expertPayload?.mainPrivateMcpTools ?? []).map((tool) => ({
            ...tool,
            name: tool.fullName,
            mcpServerId: tool.serverId,
            parameters: tool.schema,
          })),
        ],
        pluginSkills: [...pluginSkills, ...(expertPayload?.mainSkills ?? [])],
        ...(expertPayload ? { expert: expertPayload } : {}),
        contextStrategy: settings.contextStrategy,
        trustedExtensions: plugins
          .getAgentExtensions()
          .filter((extension) => pluginActiveInProject(extension.pluginId, projectPath))
          .flatMap((extension) => {
            const loaded = plugins.getLoaded(extension.pluginId);
            if (!loaded || loaded.disposing || !loaded.permissions.has("agent.extension")) return [];
            return [{
              id: extension.id, entry: extension.entry, pluginId: extension.pluginId,
              pluginRuntimeId: instructionRuntimeId(loaded),
              contextStrategies: loaded.manifest.contributes?.contextStrategies,
              label: extension.pluginName, source: "plugin" as const, root: extension.root,
            }];
          }),
        subagents,
        subagentsEnabled: sessionSubagentsEnabled(sessionId),
        subagentProviders: subagentBindings.providers,
        subagentFailures: subagentBindings.failures,
        liveSubagentModels: !remoteWorkspace && registerSession,
        subagentModelKeys,
        externalSubagentModels,
      },
    };
  }

  return {
    refreshUserMcp,
    activeUserSkills,
    activeUserSubagentDocuments,
    refreshSubagentModels,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    loadUserSkillBody,
    resolveEffectiveCommandShell,
    resolveAgentModel,
    async resolveSessionModel(_sessionId: string, session: Pick<SessionSummary, "providerId" | "modelId" | "thinkingLevel" | "fastMode">,
      settings: AppSettings, overrides?: Parameters<typeof resolveAgentModel>[2]) {
      const target = await resolveAgentModel(session, settings, overrides);
      return { provider: target.account, providers: target.providers, binding: target.provider, modelId: target.modelId, thinkingLevel: target.thinkingLevel,
        ...await resolveMediaEnhancements(target.provider, target.providers.providers, settings),
        fastMode: session.fastMode === true && target.storedModel?.fastModeAllowed === true };
    },
    resolveAgentRuntimeLaunch,
    skillScopes,
  };
}
