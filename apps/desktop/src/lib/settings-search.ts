/**
 * Data-only index of the settings IA, shared by the settings page nav and
 * the global search dialog. Keyword keys are the i18n keys of the rows
 * rendered inside each tab; search matches their translations, so a query
 * like "主题" or "theme" can surface the tab that owns the row.
 */

export type SettingsTabId = SettingsDestinationId | "general" | "ai";

export type SettingsDestinationId =
  | "appearance"
  | "chat"
  | "notifications"
  | "behavior"
  | "system"
  | "shortcuts"
  | "instructions"
  | "agent"
  | "skills"
  | "mcp"
  | "subagents"
  | "import"
  | "projects"
  | "sync"
  | "remoteHosts"
  | "voice"
  | "about";

export type SettingsNavGroupId =
  | "preferences"
  | "agent"
  | "workspace"
  | "system";

export const SETTINGS_NAV_GROUP_LABELS: Record<SettingsNavGroupId, string> = {
  preferences: "settings.groupPreferences",
  agent: "settings.groupAgent",
  workspace: "settings.groupWorkspace",
  system: "settings.groupSystem",
};

export type SettingsNavEntry = {
  id: SettingsDestinationId;
  /** Short label used by the rail and settings search results. */
  labelKey: string;
  /** Descriptive title used at the top of the selected settings page. */
  titleKey: string;
  subtitleKey?: string;
  /** Visual-only rail grouping; search remains a flat destination index. */
  group: SettingsNavGroupId;
  /** i18n keys of the rows inside the tab; search matches their translations. */
  keywordKeys: string[];
  /**
   * Destination only exists while `AppSettings.developerMode` is on; the
   * rail, the page, and settings search drop it together.
   */
  developerOnly?: true;
  /** Surface is omitted from packaged builds; development builds retain it. */
  developmentOnly?: true;
  /** Localized Experimental badge shown beside the rail row and page title. */
  experimentalBadgeKey?: string;
};

export const NOTIFICATION_SOUND_GROUPS = [
  { title: "playback", items: ["enabled", "backgroundOnly"] },
  { title: "tasks", items: ["taskCompleted", "taskFailed"] },
  { title: "requests", items: ["ask", "permission", "plan"] },
  { title: "feedback", items: ["success", "info", "warning", "error"] },
  { title: "plugins", items: ["pluginToast", "pluginNative", "pluginPermission"] },
] as const;

export const supportsSystemFonts = true;

export function appearanceNav(systemFonts: boolean): SettingsNavEntry {
  return {
    id: "appearance",
    labelKey: "settings.nav.appearance",
    titleKey: "settings.appearance",
    subtitleKey: systemFonts ? "settings.appearanceSubtitle" : undefined,
    group: "preferences",
    keywordKeys: [
      "settings.interface",
      "settings.appDisplayName",
      "settings.appDisplayNameDesc",
      "settings.theme",
      "settings.language",
      "settings.languageAuto",
      "settings.windowTranslucency",
      "settings.windowTranslucencyDesc",
      "settings.sidebarModules",
      "settings.sidebarModule.newTask",
      "settings.sidebarModule.scheduled",
      "settings.sidebarModule.pluginMarket",
      "settings.sidebarModule.pinnedSessions",
      "settings.sidebarModule.sessions",
      "settings.sidebarModule.sessionSort",
      "settings.sidebarModule.newSession",
      "settings.sidebarModule.projects",
      "settings.sidebarModule.newProject",
      "settings.sidebarModule.projectNewTask",
      "settings.startup",
      "settings.startupAnimation",
      "settings.startupAnimationDesc",
      "settings.startupAnimationSkipWhenReady",
      "settings.startupAnimationSkipWhenReadyDesc",
      "settings.fontSize",
      "settings.appearanceLight",
      "settings.appearanceDark",
      "settings.appearanceAccent",
      "settings.appearanceBackground",
      ...(systemFonts ? ["settings.font"] : []),
      "settings.appearanceForeground",
      ...(systemFonts ? ["settings.appearanceUiFont", "settings.appearanceContentFont", "settings.appearanceCodeFont"] : []),
      "settings.customAppIcon",
      "settings.customHomeMedia",
      "settings.customMediaSize",
    ],
  };
}

export const SETTINGS_NAV: SettingsNavEntry[] = [
  appearanceNav(supportsSystemFonts),
  {
    id: "chat",
    labelKey: "settings.nav.chat",
    titleKey: "settings.conversation",
    subtitleKey: "settings.conversationSubtitle",
    group: "preferences",
    keywordKeys: [
      "settings.chatDisplay",
      "settings.chatInput",
      "settings.linkOpenTarget",
      "settings.enterToSend",
      "settings.largePasteThreshold",
      "settings.preSendCompactIdleMinutes",
      "settings.preSendCompactIdleMinutesDesc",
      "settings.preSendCompactOnModelChange",
      "settings.preSendCompactOnModelChangeDesc",
      "settings.transcriptDisplayMode",
      "settings.transcriptDisplayModeDesc",
      "settings.contextUsageDisplay",
      "settings.contextUsageDisplayRemaining",
      "settings.contextUsageDisplayUsed",
      "settings.contextManagement",
      "settings.contextStrategy",
      "settings.contextStrategyDesc",
      "settings.contextPi",
      "settings.contextRetainedTurns",
      "settings.contextRetainedTurnsDesc",
    ],
  },
  {
    id: "notifications",
    labelKey: "settings.nav.notifications",
    titleKey: "settings.sounds.title",
    group: "preferences",
    keywordKeys: NOTIFICATION_SOUND_GROUPS.flatMap(({ title, items }) =>
      [title, ...items].map((key) => `settings.sounds.${key}`),
    ),
  },
  {
    id: "voice",
    labelKey: "settings.multimodal",
    titleKey: "settings.multimodal",
    group: "preferences",
    keywordKeys: [
      "settings.recording.device",
      "settings.recording.test",
      "settings.recording.shortcut",
      "settings.recording.title",
      "settings.recording.audio",
      "settings.recording.video",
      "settings.recording.enable",
      "extensions.subagents.thinking",
      "settings.recording.model",
      "settings.recording.turns",
      "settings.recording.audioPrompt",
      "settings.recording.videoPrompt",
    ],
  },
  {
    id: "shortcuts",
    labelKey: "settings.nav.shortcuts",
    titleKey: "settings.shortcuts",
    group: "preferences",
    keywordKeys: [
      "settings.keyboard",
      "settings.shortcutAction.openSearch",
      "settings.shortcutAction.findInChat",
      "settings.shortcutAction.openCommandPalette",
      "settings.shortcutAction.toggleSidebar",
      "settings.shortcutAction.openWorkPanel",
    ],
  },
  {
    id: "behavior",
    labelKey: "settings.nav.behavior",
    titleKey: "settings.agentBehavior",
    subtitleKey: "settings.agentBehaviorSubtitle",
    group: "agent",
    keywordKeys: [
      "settings.sessionDefaults",
      "settings.sessionArtifactsEnabled",
      "settings.sessionArtifactsEnabledHint",
      "settings.permissionMode",
      "settings.permissionModeAsk",
      "settings.permissionModeAcceptEdits",
      "settings.permissionModeAuto",
      "settings.mode",
      "settings.modePtc",
      "settings.goalBudget",
      "settings.goalBudgetDesc",
      "settings.goalBudgetTurns",
      "settings.goalBudgetTokens",
      "settings.commandShell",
      "settings.sessions",
      "settings.sessionAutoArchive",
      "settings.sessionAutoArchiveDesc",
      "settings.execution",
      "settings.backgroundJobContinuation",
      "settings.foregroundCacheWarming",
      "settings.foregroundCacheWarmingDesc",
      "settings.providerRetryCount",
      "settings.providerRetryCountDesc",
      "settings.runStatusReminder",
      "settings.runStatusReminderDesc",
      "settings.askToolTimeout",
      "settings.askToolTimeoutDesc",
      "settings.modeDesc",
      "settings.providerRetryRules",
      "computerUse.title",
      "computerUse.model",
      "computerUse.requestPermission",
    ],
  },
  {
    id: "instructions",
    labelKey: "settings.nav.instructions",
    titleKey: "settings.instructions",
    group: "agent",
    keywordKeys: [
      "settings.instructionsGlobal",
      "settings.instructionsPath",
      "settings.quickPhrases",
      "settings.quickPhraseAdd",
    ],
  },
  {
    id: "agent",
    labelKey: "settings.nav.models",
    titleKey: "settings.configuration",
    group: "agent",
    keywordKeys: [
      "settings.providers",
      "settings.defaultModel",
      "settings.imageModel",
      "settings.models",
      "settings.apiKey",
      "settings.baseUrl",
      "settings.apiStyle",
      "settings.responsesTransport",
      "settings.responsesWsIdle",
      "settings.imageInput",
      "settings.imageTransport",
      "settings.audioTransport",
      "settings.audioTransportDataFormat",
      "settings.videoInput",
      "settings.videoTransport",
      "settings.audioInput",
      "settings.audioVideoTransport",
      "settings.videoTransportBase64",
      "settings.videoTransportUrl",
      "settings.maxInlineAudioMB",
      "settings.maxInlineVideoMB",
      "settings.fileHostingTitle",
      "settings.fileHostingEnable",
      "settings.fileHostingOrder",
      "settings.fileHostingParameters",
      "settings.fileHostingTfLinkUserId",
      "settings.fileHostingImgbedDir",
      "settings.fileHostingImgbedRandomPath",
      "settings.fileHostingSaveToken",
      "settings.fileHostingCacheHours",
      "settings.fileHostingClearCache",
      "settings.litterboxExpiration",
      // Subscription accounts share the service list (D625).
      "settings.vendorAccounts",
      "settings.vendorSubscription",
      "settings.importTitle",
      "settings.importModelsScanDesc",
      "settings.importModelsTitle",
      "settings.importSourceClaudeCode",
      "settings.importSourceOpenCode",
      "settings.importSourceCodex",
      "settings.importSourcePi",
      "settings.importSourceCcSwitch",
    ],
  },
  {
    id: "skills",
    labelKey: "settings.nav.skills",
    titleKey: "settings.skills",
    group: "agent",
    keywordKeys: [
      "settings.skillsDescription",
      "settings.skillsGlobalPath",
      "settings.skillsProjectPath",
      "settings.globalScopeDescription",
      "settings.projectScopeDescription",
      "settings.capabilityPriority",
      "settings.importSkill",
      "settings.importSkillFromTools",
      "settings.importAgentSkillsTitle",
      "settings.importAgentSkillsDesc",
      "settings.capabilityFilterGlobal",
      "settings.capabilityFilterProject",
      "extensions.skills.add",
      "extensions.skills.edit",
      "extensions.skills.remove",
      "extensions.skills.reveal",
    ],
  },
  {
    id: "mcp",
    labelKey: "settings.nav.mcp",
    titleKey: "settings.mcp",
    group: "agent",
    keywordKeys: [
      "settings.mcpDescription",
      "settings.mcpGlobalPath",
      "settings.mcpProjectPath",
      "settings.globalScopeDescription",
      "settings.projectScopeDescription",
      "settings.addMcp",
      "settings.importMcpFromTools",
      "settings.importAgentMcpTitle",
      "settings.importAgentMcpDesc",
      "settings.editMcp",
      "settings.transport",
      "settings.capabilityFilterGlobal",
      "settings.capabilityFilterProject",
      "extensions.mcp.test",
      "extensions.mcp.remove",
    ],
  },
  {
    id: "subagents",
    labelKey: "settings.nav.subagents",
    titleKey: "settings.subagents",
    group: "agent",
    keywordKeys: [
      "settings.subagentsDescription",
      "settings.subagentsGlobalPath",
      "settings.subagentsOnlyGlobal",
      "settings.globalScopeDescription",
      "extensions.subagents.add",
      "extensions.subagents.edit",
      "extensions.subagents.remove",
      "extensions.subagents.reveal",
      "extensions.subagents.copy",
      "extensions.subagents.sourceBuiltin",
      "extensions.subagents.presetExplorerName",
      "extensions.subagents.presetReviewerName",
      "extensions.subagents.presetWorkerName",
      "extensions.subagents.presetUiDesignerName",
      "extensions.subagents.presetAdvisorName",
      "extensions.subagents.tools",
    ],
  },
  {
    id: "import",
    labelKey: "settings.nav.import",
    titleKey: "settings.import",
    group: "workspace",
    keywordKeys: [
      "settings.importTitle",
      "settings.importSourceClaudeCode",
      "settings.importSourceOpenCode",
      "settings.importSourceCodex",
      "settings.importSourcePi",
      "settings.importNoProject",
    ],
  },
  {
    id: "projects",
    labelKey: "settings.nav.projects",
    titleKey: "settings.projectArchive",
    group: "workspace",
    keywordKeys: [
      "project.title",
      "project.searchPlaceholder",
      "project.archive",
      "project.restore",
      "project.delete",
    ],
  },
  {
    id: "system",
    labelKey: "settings.nav.system",
    titleKey: "settings.system",
    subtitleKey: "settings.systemSubtitle",
    group: "system",
    keywordKeys: [
      "settings.configTransfer",
      "settings.closeBehaviorTitle",
      "settings.closeBehaviorTray",
      "settings.closeBehaviorQuit",
      "settings.power",
      "settings.autoLaunch",
      "settings.autoLaunchDesc",
      "settings.silentStartup",
      "settings.silentStartupDesc",
      "settings.keepAwakeWhileRunning",
      "settings.keepAwakeWhileRunningDesc",
      "settings.network",
      "settings.proxy",
      "settings.proxySystem",
      "settings.proxyDirect",
      "settings.proxyCustom",
      "settings.proxyUrl",
      "settings.networkRelaxedModeDesc",
      "settings.networkRelaxedModeStrictDesc",
      "settings.preventScreenSleep",
      "settings.preventScreenSleepDesc",
      "settings.temporaryWorkspaceContextMenu",
      "settings.temporaryWorkspaceContextMenuDesc",
      "settings.temporaryWorkspaceContextMenuMac",
      "settings.temporaryWorkspaceContextMenuMacDesc",
      "settings.storage.title",
      "settings.storage.dataPath",
      "settings.storage.cache",
      "settings.storage.clearCache",
      "settings.storage.backup",
      "settings.storage.removeBackup",
      "settings.storage.environmentManaged",
    ],
  },
  {
    id: "sync",
    labelKey: "settings.nav.sync",
    titleKey: "settings.configSync.title",
    group: "system",
    developerOnly: true,
    developmentOnly: true,
    experimentalBadgeKey: "settings.configSync.experimental",
    keywordKeys: [
      "settings.configSync.experimental",
      "settings.configSync.connectionTitle",
      "settings.configSync.endpoint",
      "settings.configSync.statusTitle",
      "settings.configSync.categoriesTitle",
      "settings.configSync.approvalsTitle",
      "settings.configSync.syncNow",
    ],
  },
  {
    id: "remoteHosts",
    labelKey: "settings.nav.remoteHosts",
    titleKey: "settings.remoteHosts.title",
    group: "system",
    developerOnly: true,
    developmentOnly: true,
    experimentalBadgeKey: "settings.remoteHosts.experimental",
    keywordKeys: [
      "settings.remoteHosts.title",
      "settings.remoteHosts.addTitle",
      "settings.remoteHosts.addSsh",
      "settings.remoteHosts.addPair",
      "settings.remoteHosts.pair",
      "settings.remoteHosts.fieldUrl",
      "settings.remoteHosts.fieldPairingToken",
      "settings.remoteHosts.sshHost",
      "settings.remoteHosts.sshAuthMode",
      "settings.remoteHosts.sshPassword",
      "settings.remoteHosts.statusOnline",
      "settings.remoteHosts.statusOffline",
      "settings.remoteHosts.experimental",
    ],
  },
  {
    id: "about",
    labelKey: "settings.nav.info",
    titleKey: "settings.about",
    group: "system",
    keywordKeys: [
      "settings.application",
      "settings.logs",
      "settings.feedback",
      "updates.title",
      "updates.preferenceTitle",
      "settings.developer",
      "settings.developerMode",
      "settings.devTools",
    ],
  },
];

// 旧入口仍可带搜索锚点，优先落到该行拆分后的页面。
export function resolveSettingsTab(tab: SettingsTabId, anchor?: string | null): SettingsDestinationId {
  if (tab !== "general" && tab !== "ai") return tab;
  if (anchor) {
    const owner = SETTINGS_NAV.find((entry) => entry.keywordKeys.includes(anchor));
    if (owner) return owner.id;
  }
  return tab === "general" ? "appearance" : "behavior";
}

/**
 * Destinations the current mode offers. Unavailable destinations are omitted
 * from navigation and search rather than disabled.
 */
export function visibleSettingsNav(
  developerMode: boolean,
  includeDevelopmentOnly = true,
): SettingsNavEntry[] {
  return SETTINGS_NAV.filter(
    (entry) =>
      (entry.developerOnly !== true || developerMode) &&
      (entry.developmentOnly !== true || includeDevelopmentOnly),
  );
}

/** True when a stale selection points to a destination the current mode hides. */
export function isSettingsDestinationHidden(
  tab: SettingsTabId,
  developerMode: boolean,
  includeDevelopmentOnly = true,
): boolean {
  return !visibleSettingsNav(developerMode, includeDevelopmentOnly).some(
    (entry) => entry.id === resolveSettingsTab(tab),
  );
}

export type SettingsSearchHit = {
  tab: SettingsTabId;
  tabLabelKey: string;
  /** Matched row key; null when the tab label itself matched. */
  rowKey: string | null;
};

export type SettingsSearchOptions = {
  limit?: number;
  /** Search mirrors the rail, so developer-only tabs stay out of results. */
  developerMode?: boolean;
  /** Packaged builds omit experimental surfaces, even with developer mode on. */
  includeDevelopmentOnly?: boolean;
};

// A collapsed editor's fields should lead to its visible disclosure row.
const rowSearchAliases: Record<string, string[]> = {
  "settings.providerRetryRules": [
    "settings.providerRetryRulesDesc",
    "settings.retryStatusCode",
    "settings.retryKeyword",
    "settings.retryRuleAdd",
  ],
};

export function searchSettings(
  query: string,
  t: (key: string) => string,
  {
    limit = 8,
    developerMode = false,
    includeDevelopmentOnly = true,
  }: SettingsSearchOptions = {},
): SettingsSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: SettingsSearchHit[] = [];
  for (const entry of visibleSettingsNav(developerMode, includeDevelopmentOnly)) {
    if ([entry.labelKey, entry.titleKey].some((key) => t(key).toLowerCase().includes(q))) {
      hits.push({ tab: entry.id, tabLabelKey: entry.labelKey, rowKey: null });
    }
    for (const key of entry.keywordKeys) {
      if (t(key).toLowerCase().includes(q) || rowSearchAliases[key]?.some((alias) => t(alias).toLowerCase().includes(q))) {
        hits.push({ tab: entry.id, tabLabelKey: entry.labelKey, rowKey: key });
      }
    }
  }
  return hits.slice(0, limit);
}
