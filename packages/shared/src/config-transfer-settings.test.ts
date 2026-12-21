import { describe, expect, it } from "vitest";
import { normalizeFileHostingSettings } from "./file-hosting.js";
import type { AppSettings } from "./types/settings.js";
import {
  exportPortableSettings,
  parsePortableSettings,
  portableSettingLabel,
  PORTABLE_SETTING_KEYS,
  PORTABLE_SETTING_SCOPES,
  withoutRetiredSettings,
} from "./config-transfer-settings.js";

const settings: AppSettings = {
  defaultMode: "agent",
  theme: "dark",
  enterToSend: true,
  onboardingDismissed: false,
};

const image = { providerId: "source-provider", modelId: "image-model" };
const speech = {
  providerId: "source-provider",
  modelId: "speech-model",
  protocol: "openai_audio",
};

describe("可迁移应用设置", () => {
  it("旧文件缺少字段时不补默认，也不引入其他范围或未知字段", () => {
    for (const scope of PORTABLE_SETTING_SCOPES) {
      expect(parsePortableSettings({}, scope)).toEqual({});
    }
    expect(parsePortableSettings({
      enterToSend: false,
      infiniteProviderRetry: true,
      theme: "light",
      liveVoice: {},
      onboardingDismissed: true,
      lastNotifiedUpdateVersion: "old-version",
      jevApiKey: "example-only",
      unknown: "ignored",
    }, "general")).toEqual({ enterToSend: false });
    expect(parsePortableSettings(Object.create({ enterToSend: false }), "general")).toEqual({});
  });

  it("忽略退休设置的值并保留同一份旧配置中的其他字段", () => {
    const retired = {
      sidebarRunningIndicators: false, sidebarRunningBadge: "old", sidebarRunningRail: true,
      sidebarSessionTime: null, showThinking: "old", autoCollapseThinking: false,
      autoCollapseSettledGroups: true, subagentStyle: "rows", smoothStreaming: false,
      inlineVisualizations: true,
      scheduledTasksEnabled: false, radialMenu: { enabled: true },
      sidebarRecentSessionsFoldable: true, recentSessionsPageSize: 5,
    };
    const input = Object.freeze({ ...retired, enterToSend: false });
    expect(withoutRetiredSettings(input)).toEqual({ enterToSend: false });
    expect(input).toEqual({ ...retired, enterToSend: false });
    expect(parsePortableSettings(input, "general")).toEqual({ enterToSend: false });
  });

  it("保留 PTC 默认模式、归档周期、插件上下文策略和后台续接开关", () => {
    const ai = { sessionAutoArchiveDays: 14, contextStrategy: "plugin:demo/custom", backgroundJobContinuationEnabled: false } as const;
    const source = { ...settings, ...ai, defaultMode: "ptc" };
    expect(exportPortableSettings(source, "general").defaultMode).toBe("ptc");
    expect(exportPortableSettings(source, "ai")).toMatchObject(ai);
  });

  it("旧压缩设置按原行为导入，指定轮数和插件选择可一起导出", () => {
    expect(parsePortableSettings({ contextStrategy: "pi-desktop" }, "ai").contextRetainedTurns).toBe(0);
    expect(parsePortableSettings({ contextStrategy: "codex" }, "ai").contextRetainedTurns).toBe("auto");
    expect(parsePortableSettings({}, "ai")).not.toHaveProperty("contextRetainedTurns");
    for (const contextStrategy of ["codex", "plugin:demo/custom"]) {
      const prefs = { contextStrategy, contextRetainedTurns: 3 };
      expect(exportPortableSettings({ ...settings, ...prefs }, "ai")).toMatchObject(prefs);
    }
  });

  it("导出已确认的有效默认值并保留平台相关字段缺失", () => {
    expect(exportPortableSettings(settings, "general")).toEqual({
      defaultMode: "agent",
      defaultPermissionMode: "auto",
      enterToSend: true,
      largePasteThreshold: 600,
      keepAwakeWhileRunning: true,
      preventScreenSleep: false,
    });
    expect(exportPortableSettings(settings, "ai")).toEqual({
      providerRetryCount: 10,
      runStatusReminderMinutes: 0,
      askToolTimeoutMinutes: 0,
      preSendCompactIdleMinutes: 0,
      preSendCompactOnModelChange: false,
      jevEnabled: false,
      sessionAutoArchiveDays: null,
      contextStrategy: "codex",
      contextRetainedTurns: "auto",
      backgroundJobContinuationEnabled: true,
    });
    expect(exportPortableSettings(settings, "network")).toEqual({
      networkProxy: { mode: "system" },
      networkPolicy: { mode: "relaxed" },
      pluginMarketSource: "official",
      pluginMarketCustomUrl: "",
    });
  });

  it("重试次数迁移旧开关并优先使用新字段", () => {
    expect(parsePortableSettings({ infiniteProviderRetry: true }, "ai"))
      .toEqual({ providerRetryCount: 0 });
    expect(parsePortableSettings({ infiniteProviderRetry: false }, "ai"))
      .toEqual({ providerRetryCount: 10 });
    expect(parsePortableSettings({ providerRetryCount: 3, infiniteProviderRetry: true }, "ai"))
      .toEqual({ providerRetryCount: 3 });
    expect(exportPortableSettings({ ...settings, providerRetryCount: 0 }, "ai"))
      .toMatchObject({ providerRetryCount: 0 });
  });

  it("提问超时设置能导入导出，旧文件仍不补默认值", () => {
    expect(parsePortableSettings({ askToolTimeoutMinutes: 3 }, "ai"))
      .toEqual({ askToolTimeoutMinutes: 3 });
    expect(exportPortableSettings({ ...settings, askToolTimeoutMinutes: 3 }, "ai"))
      .toMatchObject({ askToolTimeoutMinutes: 3 });
    expect(parsePortableSettings({}, "ai")).not.toHaveProperty("askToolTimeoutMinutes");
  });

  it("发送前压缩设置能导入导出，缺少字段时不会覆盖本机值", () => {
    const enabled = { preSendCompactIdleMinutes: 30, preSendCompactOnModelChange: true };
    expect(exportPortableSettings({ ...settings, ...enabled }, "ai")).toMatchObject(enabled);
    expect(parsePortableSettings(enabled, "ai")).toEqual(enabled);
    expect(parsePortableSettings({ preSendCompactIdleMinutes: 0 }, "ai"))
      .toEqual({ preSendCompactIdleMinutes: 0 });
    expect(parsePortableSettings({ preSendCompactOnModelChange: false }, "ai"))
      .toEqual({ preSendCompactOnModelChange: false });
  });

  it("空媒体配置能清除目标配置，生图旧绑定能展开为候选列表", () => {
    expect(exportPortableSettings(settings, "media")).toEqual({
      imageGeneration: null,
      imageGenerationModels: [],
      fileHosting: normalizeFileHostingSettings(undefined),
      speech: {},
    });
    expect(exportPortableSettings({ ...settings, imageGeneration: image }, "media"))
      .toMatchObject({ imageGeneration: image, imageGenerationModels: [image] });
    expect(parsePortableSettings({ imageGeneration: null, imageGenerationModels: null }, "media"))
      .toEqual({ imageGeneration: null, imageGenerationModels: null });
  });

  it("保留有效宿主结构、提供商引用和语音附加参数，忽略嵌套未知字段", () => {
    const source = {
      imageGeneration: { ...image, secret: "example-only" },
      fileHosting: {
        litterbox: { enabled: true, expiration: "12h", token: "example-only" },
        publicUrl: "https://example.invalid",
      },
      speech: {
        transcribe: {
          ...speech,
          secret: "example-only",
          path: "/audio?api_key=example-only&region=cn",
          extra: {
            language: "zh",
            max_tokens: "100",
            apiKey: "example-only",
            sessionToken: "example-only",
            Authorization: "Bearer example-only",
            header: "Bearer example-only",
          },
        },
        unknown: { token: "example-only" },
      },
    };
    expect(parsePortableSettings(source, "media")).toEqual({
      imageGeneration: image,
      fileHosting: { litterbox: { enabled: true, expiration: "12h" } },
      speech: {
        transcribe: {
          ...speech,
          path: "/audio?api_key=example-only&region=cn",
          extra: { language: "zh", max_tokens: "100", apiKey: "example-only", sessionToken: "example-only",
            Authorization: "Bearer example-only", header: "Bearer example-only" },
        },
      },
    });
    expect(source.speech.transcribe.extra.apiKey).toBe("example-only");
  });

  it("旧嵌套字段缺失时不补默认，网络通知回执保持本机", () => {
    expect(parsePortableSettings({ fileHosting: { litterbox: { enabled: true } } }, "media"))
      .toEqual({ fileHosting: { litterbox: { enabled: true } } });
    expect(parsePortableSettings({
      networkPolicy: { mode: "strict", insecureNoticeAcknowledged: true, unknown: false },
      networkProxy: { mode: "direct", allowFakeIp: true },
    }, "network")).toEqual({
      networkPolicy: { mode: "strict" },
      networkProxy: { mode: "direct" },
    });
  });

  it("迁移代理认证和自定义地址参数，保持原配置可用", () => {
    expect(parsePortableSettings({
      networkProxy: { mode: "custom", url: "http://name:example-only@localhost:7890" },
      pluginMarketCustomUrl: "https://name:example-only@example.invalid/catalog?token=example-only&channel=beta",
    }, "network")).toEqual({
      networkProxy: { mode: "custom", url: "http://name:example-only@localhost:7890" },
      pluginMarketCustomUrl: "https://name:example-only@example.invalid/catalog?token=example-only&channel=beta",
    });
  });

  it.each([
    ["general", { defaultMode: "unknown" }],
    ["general", { defaultPermissionMode: "inherit" }],
    ["general", { enterToSend: "true" }],
    ["general", { largePasteThreshold: 0 }],
    ["general", { largePasteThreshold: 1.5 }],
    ["general", { defaultCommandShell: "unknown" }],
    ["general", { updatePreference: null }],
    ["ai", { providerRetryCount: -1 }],
    ["ai", { providerRetryCount: 1.5 }],
    ["ai", { providerRetryCount: "3" }],
    ["ai", { infiniteProviderRetry: "yes" }],
    ["ai", { runStatusReminderMinutes: 1441 }],
    ["ai", { runStatusReminderMinutes: Infinity }],
    ["ai", { askToolTimeoutMinutes: -1 }],
    ["ai", { askToolTimeoutMinutes: 1.5 }],
    ["ai", { askToolTimeoutMinutes: 1441 }],
    ["ai", { askToolTimeoutMinutes: Infinity }],
    ["ai", { preSendCompactIdleMinutes: -1 }],
    ["ai", { preSendCompactIdleMinutes: 1.5 }],
    ["ai", { preSendCompactIdleMinutes: Number.MAX_SAFE_INTEGER + 1 }],
    ["ai", { preSendCompactOnModelChange: "true" }],
    ["ai", { jevEnabled: null }],
    ["ai", { sessionAutoArchiveDays: 8 }],
    ["ai", { contextStrategy: false }],
    ["ai", { contextRetainedTurns: -1 }],
    ["ai", { contextRetainedTurns: 2.5 }],
    ["ai", { contextRetainedTurns: "3" }],
    ["ai", { backgroundJobContinuationEnabled: "false" }],
    ["media", { imageGeneration: {} }],
    ["media", { imageGenerationModels: [null] }],
    ["media", { imageGenerationModels: Array(129).fill(image) }],
    ["media", { fileHosting: null }],
    ["media", { fileHosting: { litterbox: { expiration: "forever" } } }],
    ["media", { speech: [] }],
    ["media", { speech: { transcribe: { ...speech, protocol: "Invalid Protocol" } } }],
    ["network", { networkProxy: { mode: "unknown" } }],
    ["network", { networkProxy: { mode: "custom" } }],
    ["network", { networkPolicy: { mode: "unknown" } }],
    ["network", { pluginMarketSource: "unknown" }],
    ["network", { pluginMarketCustomUrl: "file:///catalog.json" }],
  ] as const)("%s 范围拒绝非法值并返回中文错误", (scope, input) => {
    expect(() => parsePortableSettings(input, scope)).toThrow(/迁移设置「.+」/);
  });

  it("所有可迁移字段都有中文冲突项名称", () => {
    for (const scope of PORTABLE_SETTING_SCOPES) {
      for (const key of PORTABLE_SETTING_KEYS[scope]) {
        expect(portableSettingLabel(key)).toMatch(/[\u4e00-\u9fff]/);
      }
    }
  });
});
