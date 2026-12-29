import { isTranscriptDisplayMode } from "../../../src/lib/transcript-display-mode.ts";
import { resolveSessionAutoArchiveDays } from "../../../src/lib/session-auto-archive.ts";
import {
  ErrorCodes as SharedErrorCodes,
  SESSION_THINKING_LEVELS,
  defaultCommandShellForPlatform,
  isCommandShellId,
  isAppearanceSettings,
  fileHostingWriteError,
  isProviderRetryCount,
  isValidProviderRetryRules,
  normalizeProviderRetryRules,
  normalizeFileHostingSettings,
  normalizeSidebarModulePreferences,
  sidebarModulesWriteError,
  normalizeRunStatusReminderMinutes,
  MAX_RUN_STATUS_REMINDER_MINUTES,
  normalizeAskToolTimeoutMinutes,
  MAX_ASK_TOOL_TIMEOUT_MINUTES,
  readProviderRetryCount,
  validateNetworkProxy,
  validateSpeechSettings,
  withoutRetiredSettings,
  type CommandShellId,
  type ModelBinding,
  type SessionThinkingLevel,
} from "@pi-desktop/shared";
import {
  mediaCapabilitiesForProvider,
  capabilitiesFromModelConfig,
  modelConfigWithContextPercent,
  modelConfigWithBinding,
  type ModelConfig,
  visionFromModelConfig,
  type ThinkingCapabilities,
} from "@pi-desktop/agent-runtime";
import { resolveBindingLimits } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
} as const;

export type RuntimeProvider = {
  id: string;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  modelId?: string;
  models?: ModelBinding[];
  defaultModelId?: string;
  apiKey?: string;
  authKind?: string;
  apiStyle?: string;
  /** Plugin-owned trusted agent key; no host secret is associated with it. */
  extensionAgentKey?: string;
  hasSecret?: boolean;
  hasOauth?: boolean;
  oauthAccountLabel?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  supportsVision?: boolean;
};

export type RuntimeSession = {
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
};

export type SessionCapabilityDefaults = {
  defaultProviderId?: string;
  defaultModelId?: string;
};

export type ProviderCatalogRuntimeDependencies = {
  getHost: () => HostProcess | null;
  modelsDevCatalog: ModelsDevCatalog;
};

export function createProviderCatalogRuntime({
  getHost,
  modelsDevCatalog,
}: ProviderCatalogRuntimeDependencies) {
  const bindingForModel = (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ): ModelBinding | undefined =>
    provider.models?.find((binding) =>
      binding.id.trim().toLowerCase() === modelId.trim().toLowerCase(),
    );

  const modelsDevModelFor = (provider: RuntimeProvider, modelId: string) =>
    modelsDevCatalog.findModel({
      providerId: provider.id,
      vendorKey: provider.vendorKey,
      baseUrl: provider.baseUrl,
      modelId,
    });

  const effectiveConfigWithBinding = (config: ModelConfig, binding?: ModelBinding) => {
    // Applying the original binding again must not replace a refreshed
    // catalog-sourced output cap with its stale saved snapshot.
    const limits = resolveBindingLimits(config, binding);
    return modelConfigWithBinding(limits.catalogConfig, limits.binding);
  };

  /**
   * Apply the exact provider/model binding before exposing a model to a
   * subagent. The catalog supplies the baseline, but an explicit binding owns
   * the effective thinking capability for the endpoint.
   */
  const effectiveSubagentModelConfig = (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig?: ModelConfig,
  ) => {
    modelsDevCatalog.configureAccount(provider);
    const modelConfig = modelsDevCatalog.modelConfigFor({
      providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
    }, catalogModelConfig);
    const binding = bindingForModel(provider, modelId);
    const effectiveModelConfig = modelConfigWithContextPercent(
      effectiveConfigWithBinding(modelConfig, binding), binding?.contextWindowPercent,
    );
    return {
      modelConfig: effectiveModelConfig,
      capabilities: capabilitiesFromModelConfig(effectiveModelConfig),
    };
  };

  const enrichProvider = <T extends RuntimeProvider>(
    provider: T,
    selectedModelId?: string,
  ): T & ThinkingCapabilities & { supportsVision: boolean } => {
    const modelId =
      selectedModelId ||
      provider.modelId ||
      provider.models?.[0]?.id ||
      provider.defaultModelId ||
      "";
    modelsDevCatalog.configureAccount(provider);
    const catalogConfig = catalogModelConfigFor(modelsDevCatalog, {
      providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
    });
    const modelConfig = effectiveConfigWithBinding(
      catalogConfig,
      bindingForModel(provider, modelId),
    );
    const audioInputModelIds: string[] = [];
    const videoInputModelIds: string[] = [];
    const models = provider.models?.map((binding) => {
      const catalogConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, apiStyle: provider.apiStyle, modelId: binding.id,
      });
      // A user-pinned window/cap is never replaced by the published number
      // (spec §9.1, issue #1176); an inherited one keeps following the catalog.
      const limits = resolveBindingLimits(catalogConfig, binding);
      const media = mediaCapabilitiesForProvider({
        apiStyle: provider.apiStyle, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl,
        modelConfig: modelConfigWithBinding(limits.catalogConfig, limits.binding),
      });
      if (media.supportsAudio) audioInputModelIds.push(binding.id);
      if (media.supportsVideo) videoInputModelIds.push(binding.id);
      return {
        ...binding,
        contextWindow: limits.binding.contextWindow ?? limits.catalogConfig.contextWindow,
        maxTokens: limits.binding.maxTokens ?? limits.catalogConfig.maxTokens,
        maxTokensSource: limits.binding.maxTokens == null ? "catalog" as const : limits.binding.maxTokensSource,
      };
    });
    return {
      ...provider,
      ...(models ? { models } : {}),
      audioInputModelIds,
      videoInputModelIds,
      ...(modelConfig.source !== "generic"
        ? {
            contextWindow: modelConfig.contextWindow,
            maxOutputTokens: modelConfig.maxTokens,
          }
        : {}),
      ...capabilitiesFromModelConfig(modelConfig),
      supportsVision: visionFromModelConfig(modelConfig),
    };
  };

  const normalizeThinkingLevel = (value: unknown): SessionThinkingLevel =>
    typeof value === "string" &&
    (SESSION_THINKING_LEVELS as readonly string[]).includes(value)
      ? (value as SessionThinkingLevel)
      : "omit";

  const normalizeSettings = <T>(
    settings: T,
  ): T & { defaultCommandShell: CommandShellId; providerRetryCount: number } => {
    const value = (
      settings && typeof settings === "object" ? settings : {}
    ) as T & { defaultCommandShell?: unknown; transcriptDisplayMode?: unknown; providerRetryRules?: unknown };
    return {
      ...withoutRetiredSettings(value),
      providerRetryCount: readProviderRetryCount(value),
      providerRetryRules: normalizeProviderRetryRules(value.providerRetryRules),
      runStatusReminderMinutes: normalizeRunStatusReminderMinutes(
        (value as T & { runStatusReminderMinutes?: unknown }).runStatusReminderMinutes,
      ),
      askToolTimeoutMinutes: normalizeAskToolTimeoutMinutes(
        (value as T & { askToolTimeoutMinutes?: unknown }).askToolTimeoutMinutes,
      ),
      keepAwakeWhileRunning: (value as T & { keepAwakeWhileRunning?: unknown })
        .keepAwakeWhileRunning !== false,
      backgroundJobContinuationEnabled: (value as T & { backgroundJobContinuationEnabled?: unknown }).backgroundJobContinuationEnabled !== false,
      codemodeEnabled: (value as T & { codemodeEnabled?: unknown }).codemodeEnabled === true,
      jevEnabled: (value as T & { jevEnabled?: unknown }).jevEnabled === true,
      fileHosting: normalizeFileHostingSettings((value as T & { fileHosting?: unknown }).fileHosting),
      ...(Object.prototype.hasOwnProperty.call(value, "sidebarModules")
        ? { sidebarModules: normalizeSidebarModulePreferences((value as T & { sidebarModules?: unknown }).sidebarModules) }
        : {}),
      transcriptDisplayMode: isTranscriptDisplayMode(value.transcriptDisplayMode) ? value.transcriptDisplayMode : "fully-folded",
      sessionContextDefaultOpen: (value as T & { sessionContextDefaultOpen?: unknown }).sessionContextDefaultOpen !== false,
      sessionAutoArchiveDays: resolveSessionAutoArchiveDays((value as T & { sessionAutoArchiveDays?: unknown }).sessionAutoArchiveDays),
      defaultCommandShell: isCommandShellId(value.defaultCommandShell)
        ? value.defaultCommandShell
        : defaultCommandShellForPlatform(process.platform),
    };
  };

  const validateSettingsWrite = <T>(settings: T): T => {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      return settings;
    }
    const value = withoutRetiredSettings(settings) as T & {
      defaultCommandShell?: unknown;
      providerRetryCount?: unknown;
      providerRetryRules?: unknown;
      runStatusReminderMinutes?: unknown;
      askToolTimeoutMinutes?: unknown;
      keepAwakeWhileRunning?: unknown;
      jevEnabled?: unknown;
      backgroundJobContinuationEnabled?: unknown;
      codemodeEnabled?: unknown;
      fileHosting?: unknown;
      sidebarModules?: unknown;
      updatePreference?: unknown;
      lastNotifiedUpdateVersion?: unknown;
      networkProxy?: unknown;
      appearance?: unknown;
      appDisplayName?: unknown;
      macosWindowTranslucency?: unknown;
      startupAnimation?: unknown;
      transcriptDisplayMode?: unknown;
      sessionAutoArchiveDays?: unknown;
      sessionContextDefaultOpen?: unknown;
    };
    for (const key of ["backgroundJobContinuationEnabled", "codemodeEnabled"] as const) {
      if (Object.prototype.hasOwnProperty.call(value, key) && typeof value[key] !== "boolean") {
        throw Object.assign(new Error(`${key} is invalid`), { errorCode: ErrorCodes.INVALID_PARAMS });
      }
    }
    const sidebarModulesProblem = sidebarModulesWriteError(value.sidebarModules);
    if (sidebarModulesProblem) {
      throw Object.assign(new Error(sidebarModulesProblem), { errorCode: ErrorCodes.INVALID_PARAMS });
    }
    const fileHostingProblem = fileHostingWriteError(value.fileHosting);
    if (fileHostingProblem) {
      throw Object.assign(new Error(fileHostingProblem), { errorCode: ErrorCodes.INVALID_PARAMS });
    }
    if (value.appearance !== undefined && !isAppearanceSettings(value.appearance)) {
      throw Object.assign(new Error("appearance is invalid"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "appDisplayName") &&
      (typeof value.appDisplayName !== "string" || value.appDisplayName.length > 64)
    ) {
      throw Object.assign(new Error("appDisplayName is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "defaultCommandShell") &&
      !isCommandShellId(value.defaultCommandShell)
    ) {
      throw Object.assign(new Error("defaultCommandShell is invalid"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (
      Object.hasOwn(value, "providerRetryCount") &&
      !isProviderRetryCount(value.providerRetryCount)
    ) {
      throw Object.assign(new Error("providerRetryCount is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.hasOwn(value, "providerRetryRules") && !isValidProviderRetryRules(value.providerRetryRules)) {
      throw Object.assign(new Error("providerRetryRules is invalid"), { errorCode: ErrorCodes.INVALID_PARAMS });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "askToolTimeoutMinutes") &&
      normalizeAskToolTimeoutMinutes(value.askToolTimeoutMinutes) !== value.askToolTimeoutMinutes
    ) {
      throw Object.assign(new Error(`askToolTimeoutMinutes must be an integer between 0 and ${MAX_ASK_TOOL_TIMEOUT_MINUTES}`), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "runStatusReminderMinutes") &&
      normalizeRunStatusReminderMinutes(value.runStatusReminderMinutes) !== value.runStatusReminderMinutes
    ) {
      throw Object.assign(new Error(`runStatusReminderMinutes must be an integer between 0 and ${MAX_RUN_STATUS_REMINDER_MINUTES}`), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "keepAwakeWhileRunning") &&
      typeof value.keepAwakeWhileRunning !== "boolean"
    ) {
      throw Object.assign(new Error("keepAwakeWhileRunning is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "jevEnabled") &&
      typeof value.jevEnabled !== "boolean"
    ) {
      throw Object.assign(new Error("jevEnabled is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "transcriptDisplayMode") &&
      !isTranscriptDisplayMode(value.transcriptDisplayMode)
    ) {
      throw Object.assign(new Error("transcriptDisplayMode is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "sessionContextDefaultOpen") && typeof value.sessionContextDefaultOpen !== "boolean") {
      throw Object.assign(new Error("sessionContextDefaultOpen is invalid"), { errorCode: ErrorCodes.INVALID_PARAMS });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "macosWindowTranslucency") &&
      typeof value.macosWindowTranslucency !== "boolean"
    ) {
      throw Object.assign(new Error("macosWindowTranslucency is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "startupAnimation")) {
      const startupAnimation = value.startupAnimation;
      if (
        !startupAnimation ||
        typeof startupAnimation !== "object" ||
        Array.isArray(startupAnimation) ||
        Object.entries(startupAnimation).some(
          ([key, field]) =>
            (key !== "enabled" && key !== "skipWhenReady") ||
            typeof field !== "boolean",
        )
      ) {
        throw Object.assign(new Error("startupAnimation is invalid"), {
          errorCode: ErrorCodes.INVALID_PARAMS,
        });
      }
    }
    if (value.sessionAutoArchiveDays != null && !resolveSessionAutoArchiveDays(value.sessionAutoArchiveDays)) {
      throw Object.assign(new Error("sessionAutoArchiveDays is invalid"), { errorCode: ErrorCodes.INVALID_PARAMS });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "updatePreference") &&
      value.updatePreference !== "automatic" &&
      value.updatePreference !== "manual"
    ) {
      throw Object.assign(new Error("updatePreference is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "lastNotifiedUpdateVersion") &&
      (typeof value.lastNotifiedUpdateVersion !== "string" ||
        value.lastNotifiedUpdateVersion.trim().length === 0 ||
        value.lastNotifiedUpdateVersion.length > 128)
    ) {
      throw Object.assign(new Error("lastNotifiedUpdateVersion is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "networkProxy")) {
      const proxy = validateNetworkProxy(value.networkProxy);
      if (!proxy.ok) {
        throw Object.assign(new Error(proxy.error), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      value.networkProxy = proxy.value;
    }
    if (Object.prototype.hasOwnProperty.call(value, "speech")) {
      const speech = (value as { speech?: unknown }).speech;
      (value as T & { speech?: unknown }).speech = validateSpeechSettings(speech) ??
        (speech === undefined ? undefined : {});
    }
    return value;
  };

  const listRuntimeProviders = async (includeDisabled = true) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = await host.call<{ providers: RuntimeProvider[] }>(
      "providers.list",
      { includeDisabled },
    );
    await modelsDevCatalog.ensureLoaded();
    for (const provider of result.providers) modelsDevCatalog.configureAccount(provider);
    return result.providers;
  };

  const enrichProviderList = async <T extends RuntimeProvider>(result: {
    providers: T[];
  }) => {
    await modelsDevCatalog.ensureLoaded();
    return {
      ...result,
      providers: result.providers.map((provider) => enrichProvider(provider)),
    };
  };

  const loadSessionCapabilityDefaults =
    async (): Promise<SessionCapabilityDefaults> => {
      const host = getHost();
      if (!host) return {};
      try {
        const settings = await host.call<SessionCapabilityDefaults>("settings.get");
        return {
          defaultProviderId: settings?.defaultProviderId,
          defaultModelId: settings?.defaultModelId,
        };
      } catch {
        return {};
      }
    };

  const sessionCapabilityContext = async () => {
    const [providers, defaults] = await Promise.all([
      listRuntimeProviders(),
      loadSessionCapabilityDefaults(),
    ]);
    return { providers, defaults };
  };

  const resolveSessionCapabilityTarget = (
    session: RuntimeSession,
    providers: readonly RuntimeProvider[],
    defaults?: SessionCapabilityDefaults,
  ): { provider: RuntimeProvider; modelId: string } | null => {
    const pinnedProvider = session.providerId
      ? providers.find((item) => item.id === session.providerId)
      : undefined;
    if (session.providerId && (!pinnedProvider || pinnedProvider.enabled === false)) return null;
    const provider =
      pinnedProvider ||
      (defaults?.defaultProviderId
        ? providers.find((item) => item.id === defaults.defaultProviderId)
        : undefined);
    if (!provider) return null;
    const pinnedModelId =
      pinnedProvider && session.modelId ? session.modelId : undefined;
    const inheritedModelId =
      provider.id === defaults?.defaultProviderId
        ? defaults.defaultModelId
        : undefined;
    const modelId =
      pinnedModelId ||
      inheritedModelId ||
      provider.models?.[0]?.id ||
      provider.defaultModelId;
    if (!modelId) return null;
    return { provider, modelId };
  };

  const enrichSession = <T extends RuntimeSession>(
    session: T,
    providers: readonly RuntimeProvider[],
    defaults?: SessionCapabilityDefaults,
  ): T & ThinkingCapabilities & { supportsVision: boolean } => {
    const target = resolveSessionCapabilityTarget(session, providers, defaults);
    if (!target) {
      return {
        ...session,
        supportsReasoning: false,
        supportsVision: false,
        supportedThinkingLevels: [],
      };
    }
    const { provider, modelId } = target;
    modelsDevCatalog.configureAccount(provider);
    const catalogConfig = catalogModelConfigFor(modelsDevCatalog, {
      providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
    });
    const modelConfig = effectiveConfigWithBinding(
      catalogConfig,
      bindingForModel(provider, modelId),
    );
    return {
      ...session,
      ...capabilitiesFromModelConfig(modelConfig),
      supportsVision: visionFromModelConfig(modelConfig),
    };
  };

  return {
    bindingForModel,
    modelsDevModelFor,
    effectiveSubagentModelConfig,
    enrichProvider,
    normalizeThinkingLevel,
    normalizeSettings,
    validateSettingsWrite,
    listRuntimeProviders,
    enrichProviderList,
    sessionCapabilityContext,
    enrichSession,
  };
}
