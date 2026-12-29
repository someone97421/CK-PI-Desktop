/** Shared public types grouped by the owning application domain. */
import type { CommandShellId } from "../command-shells.js";
import type { KeybindingOverrides } from "../keyboard-shortcuts.js";
import type { NetworkProxySettings } from "../network-proxy.js";
import type { NetworkPolicySettings } from "../network-policy.js";
import type { FileHostingSettings } from "../media-input.js";
import type { Mode } from "./common.js";
import type { GlobalPermissionMode } from "./permissions.js";
import type { PluginMarketSource } from "./plugins.js";
import type { SpeechSettings } from "./speech.js";
import type { SessionThinkingLevel, ThinkingLevel } from "./models.js";
import type { UpdatePreference } from "./platform.js";
import type { LiveVoiceSettings } from "./live-voice.js";

export type ThemePreference = "system" | "light" | "dark" | `plugin:${string}`;

export type AppearanceFont = { family?: string; weight?: number };
export type ModeAppearance = {
  accent?: string;
  background?: string;
  foreground?: string;
  /**
   * Surface separation for this palette, 0–100 (the Codex-style contrast
   * slider). `50` is the built-in baseline: lower flattens tiles, chips, and
   * borders into the page, higher sharpens section boundaries; absent means 50.
   * Contributed plugin themes own their own surfaces and never carry it.
   */
  contrast?: number;
  buttonHighlightRadius?: number;
  replyFontScale?: number;
  ui?: AppearanceFont;
  content?: AppearanceFont;
  code?: AppearanceFont;
};
export type AppearanceSettings = Partial<Record<"light" | "dark", ModeAppearance>>;

/**
 * What a TypeSafe key check answered.
 *
 * `ok` means the classifier answered this key at its own address. A refusal
 * carries the HTTP `status` and `message` when TypeSafe sent one; `message` is
 * provider text with the key already redacted.
 */
export type JevKeyCheckResult = {
  ok: boolean;
  status?: number;
  message?: string;
};

/**
 * What closing the main window does on Windows/Linux. macOS keeps the native
 * Dock lifecycle and never consults this preference.
 * - `ask`: transient unset state — the first close prompts once; after a
 *   choice is made it is remembered permanently and cannot be reverted
 * - `tray`: hide to the system tray; the app keeps running in the background
 * - `quit`: close the window and exit the app (legacy behavior)
 */
export type CloseBehavior = "ask" | "tray" | "quit";

export type TranscriptDisplayMode = "flat" | "command-first" | "fully-folded";

/** Transcript presentation or the fork's composer supervision bar. */
export type SubagentStyle = "transcript" | "rows" | "bar";

/**
 * Preferences for the user-supplied boot animation (D679 / ADR 0338).
 *
 * The file itself is never named here — it is discovered in
 * `<dataDir>/startup/` — so these are only the two choices discovery cannot
 * make: whether to play what it found, and whether a fast boot may cut the
 * playback short.
 */
export type StartupAnimationSettings = {
  /** `false` ignores a present file. Absent means play it. */
  enabled?: boolean;
  /**
   * End the animation as soon as the shell has its initial state, instead of
   * letting the video reach its last frame. Absent and `false` play it out,
   * which is the shipped behavior.
   */
  skipWhenReady?: boolean;
};

export type AudioEnhancementSettings = {
  enabled: boolean;
  providerId: string;
  modelId: string;
  thinkingLevel?: SessionThinkingLevel;
  contextTurns: number;
  prompt: string;
};

export type QuickPhrase = { id: string; title: string; body: string };

export type AppSettings = {
  /** 按轮启用本地文件历史；缺省时不采集。 */
  sessionArtifactsEnabled?: boolean;
  /** 缺省表示尚未迁移；空数组表示用户已清空。 */
  quickPhrases?: QuickPhrase[];
  audioEnhancement?: AudioEnhancementSettings;
  videoEnhancement?: AudioEnhancementSettings;
  fileHosting?: FileHostingSettings;
  imageGeneration?: import("../image-generation.js").ImageGenerationBinding | null;
  /** All models marked for image generation; absent falls back to imageGeneration. */
  imageGenerationModels?: import("../image-generation.js").ImageGenerationBinding[] | null;
  computerUse?: import("../computer-use.js").ComputerUseSettings;
  defaultProviderId?: string;
  defaultModelId?: string;
  defaultThinkingLevel?: SessionThinkingLevel | null;
  /**
   * Optional model for context compaction. Empty strings (or absent fields)
   * mean compaction follows the current session's main model; a set pair
   * names a configured provider and one of its models. Persisted as an explicit
   * empty string when following, because the host merges incoming settings over
   * the stored object and an omitted key would keep the previous pin.
   */
  compactionProviderId?: string;
  compactionModelId?: string;
  compactionThinkingLevel?: SessionThinkingLevel | null;
  /** Compact before sending after this many idle minutes; 0 or absent disables it. */
  preSendCompactIdleMinutes?: number;
  /** Compact before sending with a different model; absent means false. */
  preSendCompactOnModelChange?: boolean;
  /** Per-install update behavior; absent uses the package's safe default. */
  updatePreference?: UpdatePreference;
  /** Last manually announced release; kept local to avoid repeating notices. */
  lastNotifiedUpdateVersion?: string;
  /** Host speech bindings. Absent means voice actions stay disabled. */
  speech?: SpeechSettings;
  /** App-owned real-time voice bindings; separate from local dictation. */
  liveVoice?: LiveVoiceSettings;
  defaultMode: Mode;
  /** 资源管理器右键菜单／访达快速操作的临时会话入口；Windows 与 macOS 上缺省开启。 */
  temporaryWorkspaceContextMenu?: boolean;
  providerRetryRules?: import("../provider-retry-rules.js").ProviderRetryRule[];
  /**
   * Budget a new builtin Goal run starts with. Absent or null keeps the
   * builtin default (20 turns, unlimited tokens); a null field is unlimited.
   * A running run keeps its own budget.
   */
  goalBudget?: import("./mode-runs.js").ModeRunBudget | null;
  /** Automatic retries after a retryable provider failure. 0 is unlimited; absent uses the default. */
  providerRetryCount?: number;
  /**
   * 运行状态提醒间隔（分钟，fork 定制）：主代理每次运行从本轮开始计时，每满该间隔
   * 在下一次模型请求的上下文末尾追加隐藏通知，报告运行时长与主代理累计 token。
   * 通知不写入持久化对话。0 或缺省表示关闭，最大 1440。
   */
  runStatusReminderMinutes?: number;
  /** 提问超时自动选择的等待分钟数；0 或缺省关闭。 */
  askToolTimeoutMinutes?: number;
  /** Allow Agent mode to call TypeSafe Jev for explicit structured classifications. */
  jevEnabled?: boolean;
  /** 应用运行期间阻止系统空闲休眠；缺省开启。 */
  keepAwakeWhileRunning?: boolean;
  autoLaunch?: boolean;
  silentStartup?: boolean;
  /** 仅控制提示音，不影响视觉通知或媒体播放。缺失的分类使用客户端默认值。 */
  notificationSounds?: Partial<Record<
    | "enabled" | "backgroundOnly"
    | "taskCompleted" | "taskFailed"
    | "ask" | "permission" | "plan"
    | "success" | "info" | "warning" | "error"
    | "pluginToast" | "pluginNative" | "pluginPermission",
    boolean
  >>;
  foregroundCacheWarmingEnabled?: boolean;
  /** Configured command shell for the agent Bash protocol tool. */
  defaultCommandShell?: CommandShellId;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementCustomTemplate?: boolean;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementUserTemplate?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementProviderId?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementModelId?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementThinkingLevel?: ThinkingLevel;
  /** 全局默认权限模式；缺省为 auto。 */
  defaultPermissionMode?: GlobalPermissionMode;
  theme: ThemePreference;
  /** Custom label shown in the desktop sidebar; empty uses the localized app name. */
  appDisplayName?: string;
  /**
   * macOS only: keep the native `sidebar` vibrancy material behind a
   * transparent window surface. This is the shipped look, so absent and `true`
   * both mean translucent; `false` paints an opaque surface, which keeps the
   * window out of WindowServer's per-frame recomposition path (#1064) at the
   * cost of the desktop blur. Other platforms ignore it. Electron fixes
   * `transparent` when the window is created, so a change applies on the next
   * launch.
   */
  macosWindowTranslucency?: boolean;
  /**
   * User-supplied boot animation played from `<dataDir>/startup/` (D679).
   *
   * Absent means the feature is on but dormant: with no file in that directory
   * the boot surface stays the brand splash, which is why no field here has to
   * be written for an existing installation to behave as it always did.
   */
  startupAnimation?: StartupAnimationSettings;
  /** UI language; `auto` (and absent) follows the OS locale. */
  language?: "auto" | "en" | "zh-CN";
  /**
   * Global UI font stack (CSS `font-family` value). Absent means the built-in
   * token stack; bundled open-source families and installed system families
   * are offered by the settings picker.
   */
  fontFamily?: string;
  /** Optional built-in theme overrides. Missing values keep the original tokens. */
  appearance?: AppearanceSettings;
  /**
   * Global UI type scale (D343). `1` is the product `--text-*` ramp.
   * Absent means 1. Range 0.8–1.5 in 0.025 steps. Window zoom is independent.
   */
  fontScale?: number;
  /** Home media display size in pixels (64–500); absent means 256. */
  homeMediaSize?: number;
  /** builtin、media 或插件的「插件 ID:动画 ID」。未设置时沿用原有的自定义媒体优先逻辑。 */
  homeMascotSource?: string;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  showThinking?: boolean;
  /** 普通轮次的过程展示方式；缺省全部折叠，任务级抽屉保持独立。 */
  transcriptDisplayMode?: TranscriptDisplayMode;
  contextStrategy?: string;
  /** 内置压缩保留的最近完整问答轮数；自动只受原文预算限制。 */
  contextRetainedTurns?: number | "auto";
  codemodeEnabled?: boolean;
  backgroundJobContinuationEnabled?: boolean;
  sessionAutoArchiveDays?: 7 | 14 | 30 | null;
  sidebarModules?: SidebarModulePreferences;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  autoCollapseSettledGroups?: boolean;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  subagentStyle?: SubagentStyle;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  autoCollapseThinking?: boolean;
  /** Open the context card on entry to a local conversation. Missing means on. */
  sessionContextDefaultOpen?: boolean;
  /** @deprecated 保留旧客户端设置兼容；当前展示使用 transcriptDisplayMode。 */
  keepCommandsExpanded?: boolean;
  /** 保留旧配置读取兼容；compact 隐藏思考，其他值显示。 */
  thinkingDisplayMode?: "detailed" | "compact";
  enterToSend: boolean;
  /** Text length above which a plain-text paste becomes a session file reference. */
  largePasteThreshold?: number;
  /** User overrides for the shared application shortcut map. */
  keybindings?: KeybindingOverrides;
  /** Unlocks the devtools console (settings button, F12, macOS View menu). */
  developerMode?: boolean;
  /** 插件市场渠道：官方、GitHub、CNB 镜像或自定义目录。 */
  pluginMarketSource?: PluginMarketSource;
  /** `pluginMarketSource` 为 `custom` 时使用的目录 URL。 */
  pluginMarketCustomUrl?: string;
  /**
   * Outbound proxy for app-owned HTTP (D340). Absent means System: Chromium
   * follows the OS proxy; Node sidecar traffic stays direct unless Custom
   * is set. See `network-proxy.ts`.
   */
  networkProxy?: NetworkProxySettings;
  /**
   * Trust policy for the network endpoints the user enters themselves: how a
   * user-supplied model base URL, MCP server, or market source is judged.
   * Absent means the defaults in `network-policy.ts`.
   */
  networkPolicy?: NetworkPolicySettings;
  /**
   * 点击聊天消息中 HTTP/HTTPS 链接时的目标。
   * `workpanel`：在工作面板的浏览器标签页中预览。
   * `external`：直接用系统默认浏览器打开（缺省）。
   */
  linkOpenTarget?: LinkOpenTarget;
  /**
   * Which context figure the composer ring and its summary lead with (D398).
   * `remaining` (default, absent) counts down from 100%; `used` counts up.
   * Color thresholds always follow remaining capacity, so the warning state
   * does not change meaning with this preference.
   */
  contextUsageDisplay?: ContextUsageDisplay;
  /**
   * Preferred centered chat band width in CSS px (D439). Absent means 760.
   * The live band is `min(available pane, this value)` so a squeezed sidebar
   * or work panel compresses without rewriting the preference.
   */
  chatContentMaxWidth?: number;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  smoothStreaming?: boolean;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  inlineVisualizations?: boolean;
  /** Keep the display awake while the app is running; absent defaults to false. */
  preventScreenSleep?: boolean;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  sidebarRunningIndicators?: boolean;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  sidebarRunningBadge?: boolean;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  sidebarRunningRail?: boolean;
  /** @deprecated 已退役，仅保留旧接口类型兼容。 */
  sidebarSessionTime?: boolean;
  onboardingDismissed: boolean;
};

export type LinkOpenTarget = "workpanel" | "external";

export type ContextUsageDisplay = "remaining" | "used";

export type SidebarModuleId =
  | "newTask" | "scheduled" | "pluginMarket" | "pinnedSessions" | "sessions"
  | "sessionSort" | "newSession" | "projects" | "newProject" | "projectNewTask" | "buildVersion";
export type SidebarModulePreferences = Partial<Record<SidebarModuleId, boolean>>;
