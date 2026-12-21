"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const {
  DEFAULT_PREFERENCE,
  buildSystemPrompt,
  buildUserPrompt,
  extractRounds,
  normalizeSettings,
  parseSuggestions,
  resolveThinkingLevel,
  selectModel,
} = require("./engine.cjs");

const SETTINGS_KEY = "nextReply";
const CACHE_FILE_NAME = "suggestions-cache.json";
const MAX_TRACKED_SESSIONS = 64;
const MESSAGE_FETCH_LIMIT = 200;
const MESSAGE_CONTENT_LIMIT = 12000;
function emptySessionState(seq = 0) {
  return {
    status: "idle",
    turnId: null,
    anchorMessageId: null,
    suggestions: [],
    updatedAt: 0,
    generationSeq: seq,
  };
}

function createPlugin(pi) {
  let loaded = false;
  let lifecycle = 0;
  let settings = normalizeSettings();
  let commandLocale = null;
  let commandLocaleRevision = 0;
  let desiredCommandLocale = "zh-CN";
  let commandUpdate = Promise.resolve();
  const sessionStates = new Map();
  let cacheFilePath = null;
  let cacheWriteChain = Promise.resolve();

  async function resolveCacheFilePath() {
    if (cacheFilePath !== null) return cacheFilePath;
    if (typeof pi?.plugin?.getDataPath !== "function") return "";
    try {
      const dir = await pi.plugin.getDataPath();
      cacheFilePath = typeof dir === "string" && dir.trim()
        ? path.join(dir.trim(), CACHE_FILE_NAME)
        : "";
      return cacheFilePath;
    } catch {
      return "";
    }
  }

  async function restorePersistedSuggestions() {
    const filePath = await resolveCacheFilePath();
    if (!filePath) return;
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const entries = parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object"
        ? Object.entries(parsed.sessions)
        : [];
      for (const [sessionId, item] of entries.slice(-MAX_TRACKED_SESSIONS)) {
        if (typeof sessionId !== "string" || !sessionId.trim() || !item || typeof item !== "object") continue;
        const anchorMessageId = typeof item.anchorMessageId === "string" ? item.anchorMessageId.trim() : "";
        const suggestions = Array.isArray(item.suggestions)
          ? item.suggestions.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())
          : [];
        if (!anchorMessageId || !suggestions.length) continue;
        if (sessionStates.has(sessionId)) continue;
        sessionStates.set(sessionId, {
          status: "ready",
          turnId: typeof item.turnId === "string" && item.turnId.trim() ? item.turnId.trim() : null,
          anchorMessageId,
          suggestions,
          updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
          generationSeq: 0,
        });
      }
    } catch (error) {
      if (error && error.code !== "ENOENT") {
        console.error(
          "[ck.follow-up] failed to restore cached suggestions",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  function schedulePersistSuggestions() {
    const snapshot = {};
    for (const [sessionId, state] of sessionStates.entries()) {
      if (state.status !== "ready" || !state.anchorMessageId || !state.suggestions.length) continue;
      snapshot[sessionId] = {
        turnId: state.turnId,
        anchorMessageId: state.anchorMessageId,
        suggestions: state.suggestions,
        updatedAt: state.updatedAt,
      };
    }
    const serialized = JSON.stringify({ version: 1, sessions: snapshot });
    cacheWriteChain = cacheWriteChain
      .catch(() => undefined)
      .then(async () => {
        const filePath = await resolveCacheFilePath();
        if (!filePath) return;
        const dir = path.dirname(filePath);
        await fs.mkdir(dir, { recursive: true });
        const tmpPath = `${filePath}.tmp`;
        await fs.writeFile(tmpPath, serialized, "utf8");
        await fs.rename(tmpPath, filePath);
      })
      .catch((error) => {
        console.error(
          "[ck.follow-up] failed to persist cached suggestions",
          error instanceof Error ? error.message : String(error),
        );
      });
    return cacheWriteChain;
  }

  function getSessionState(sessionId) {
    let state = sessionStates.get(sessionId);
    if (!state) {
      state = emptySessionState(0);
      sessionStates.set(sessionId, state);
      if (sessionStates.size > MAX_TRACKED_SESSIONS) {
        const oldestKey = sessionStates.keys().next().value;
        if (oldestKey !== undefined && oldestKey !== sessionId) {
          sessionStates.delete(oldestKey);
        }
      }
    }
    return state;
  }

  function clearSessionSuggestions(sessionId, turnId = null, status = "idle") {
    if (!sessionId) return;
    const prev = getSessionState(sessionId);
    const hadReady = prev.status === "ready" && prev.suggestions.length > 0;
    const nextSeq = prev.generationSeq + 1;
    sessionStates.set(sessionId, {
      ...emptySessionState(nextSeq),
      status,
      turnId,
      updatedAt: Date.now(),
    });
    if (hadReady) void schedulePersistSuggestions();
  }

  async function readSettings() {
    const stored = await pi.plugin.getSettings();
    settings = normalizeSettings(stored?.[SETTINGS_KEY]);
    return settings;
  }

  function normalizeLocale(value) {
    return String(value || "zh-CN").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  }

  async function currentLocale() {
    try {
      const appearance = await pi.app.getAppearance();
      return normalizeLocale(appearance?.locale);
    } catch {
      return desiredCommandLocale;
    }
  }

  function onTurnStarted(payload) {
    if (!loaded) return;
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
    if (!sessionId) return;
    const turnId = payload.turnId?.trim() || null;
    // 结算事件可能晚于界面挂载。让气泡区分等待本轮结束与已经决定不生成。
    if (turnId && sessionStates.get(sessionId)?.turnId === turnId) return;
    clearSessionSuggestions(sessionId, turnId, "waiting");
  }

  async function onTurnEnded(payload) {
    if (!loaded) return;
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
    const turnId = typeof payload?.turnId === "string" ? payload.turnId.trim() : "";
    if (!sessionId) return;

    const prev = getSessionState(sessionId);
    if (turnId && prev.turnId === turnId && prev.status !== "waiting") return;
    // 只允许开始事件切换当前轮；磁盘恢复的缓存（序号 0）不代表本次已收到开始事件。
    if (prev.generationSeq > 0 && prev.turnId && turnId !== prev.turnId) return;
    if (payload?.reason !== "completed") {
      clearSessionSuggestions(sessionId, turnId);
      return;
    }

    const seq = prev.generationSeq + 1;
    const ownerLifecycle = lifecycle;
    sessionStates.set(sessionId, {
      status: "generating",
      turnId: turnId || null,
      anchorMessageId: null,
      suggestions: [],
      updatedAt: Date.now(),
      generationSeq: seq,
    });

    const isStale = () =>
      !loaded ||
      lifecycle !== ownerLifecycle ||
      sessionStates.get(sessionId)?.generationSeq !== seq;

    try {
      const sessionInfo = await pi.session.get({ sessionId, includeBackgroundWork: true });
      if (isStale()) return;
      if (sessionInfo.hasPendingBackgroundWork) {
        clearSessionSuggestions(sessionId, turnId);
        return;
      }
      const [current, messagePage, models] = await Promise.all([
        readSettings(),
        pi.session.listMessages({
          sessionId,
          limit: MESSAGE_FETCH_LIMIT,
          order: "desc",
          contentLimit: MESSAGE_CONTENT_LIMIT,
          includeTurnInfo: true,
        }),
        pi.models.list(),
      ]);
      if (isStale()) return;

      const chronological = Array.isArray(messagePage?.items)
        ? [...messagePage.items].reverse()
        : [];
      const { rounds, anchorMessageId } = extractRounds(chronological, current.rounds, turnId);
      if (!rounds.length || !anchorMessageId) {
        clearSessionSuggestions(sessionId, turnId);
        return;
      }

      sessionStates.set(sessionId, {
        status: "generating",
        turnId: turnId || null,
        anchorMessageId,
        suggestions: [],
        updatedAt: Date.now(),
        generationSeq: seq,
      });

      const sessionModelKey =
        sessionInfo?.providerId && sessionInfo?.modelId
          ? `${sessionInfo.providerId}/${sessionInfo.modelId}`
          : "";
      const model = selectModel(models, current.modelKey, sessionModelKey);
      if (!model) {
        clearSessionSuggestions(sessionId, turnId);
        return;
      }

      const completion = await pi.agent.complete({
        modelKey: model.key,
        thinkingLevel: resolveThinkingLevel(current.thinkingLevel, model),
        system: buildSystemPrompt(current.preference, current.count),
        messages: [
          {
            role: "user",
            content: buildUserPrompt(rounds, current.count),
          },
        ],
      });
      if (isStale()) return;

      const suggestions = parseSuggestions(completion?.text, current.count);
      sessionStates.set(sessionId, {
        status: suggestions.length ? "ready" : "idle",
        turnId: turnId || null,
        anchorMessageId: suggestions.length ? anchorMessageId : null,
        suggestions,
        updatedAt: Date.now(),
        generationSeq: seq,
      });
      void schedulePersistSuggestions();
    } catch (error) {
      if (!isStale()) {
        clearSessionSuggestions(sessionId, turnId);
        void schedulePersistSuggestions();
      }
      console.error(
        "[ck.follow-up] suggestion generation failed",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async function onSettingsChanged() {
    try {
      await readSettings();
    } catch (error) {
      console.error(
        "[ck.follow-up] settings reload failed",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  function queueConfigureCommand(locale) {
    desiredCommandLocale = locale;
    commandUpdate = commandUpdate
      .catch(() => undefined)
      .then(async () => {
        while (loaded && commandLocale !== desiredCommandLocale) {
          const nextLocale = desiredCommandLocale;
          if (commandLocale) await pi.commands.unregister("follow-up.configure");
          if (!loaded) return;
          await pi.commands.register({
            id: "follow-up.configure",
            title: nextLocale === "zh-CN" ? "追问：设置" : "Follow-Up: Settings",
            keywords: ["follow-up", "next", "reply", "suggestion", "追问", "推荐", "气泡"],
            category: nextLocale === "zh-CN" ? "追问" : "Follow-Up",
            run: () =>
              pi.ui.openPanel({
                title: nextLocale === "zh-CN" ? "追问" : "Follow-Up",
              }),
          });
          commandLocale = nextLocale;
        }
      })
      .catch((error) => {
        console.error(
          "[ck.follow-up] command update failed",
          error instanceof Error ? error.message : String(error),
        );
      });
    return commandUpdate;
  }

  async function onAppearanceChanged(appearance) {
    commandLocaleRevision += 1;
    await queueConfigureCommand(normalizeLocale(appearance?.locale));
  }

  async function onLoad() {
    if (loaded) return;
    loaded = true;
    lifecycle += 1;
    await readSettings();
    await restorePersistedSuggestions();
    pi.events.on("session:turnStarted", onTurnStarted);
    pi.events.on("session:userMessagePersisted", onTurnStarted);
    pi.events.on("session:turnEnded", onTurnEnded);
    pi.events.on("plugin:settingsChanged", onSettingsChanged);
    pi.events.on("appearance:changed", onAppearanceChanged);

    const rev = commandLocaleRevision;
    const locale = await currentLocale();
    if (rev === commandLocaleRevision) desiredCommandLocale = locale;
    await queueConfigureCommand(desiredCommandLocale);
  }

  async function onUnload() {
    if (!loaded) return;
    loaded = false;
    lifecycle += 1;
    sessionStates.clear();
    await cacheWriteChain;
    pi.events.off("session:turnStarted", onTurnStarted);
    pi.events.off("session:userMessagePersisted", onTurnStarted);
    pi.events.off("session:turnEnded", onTurnEnded);
    pi.events.off("plugin:settingsChanged", onSettingsChanged);
    pi.events.off("appearance:changed", onAppearanceChanged);
    await commandUpdate;
    if (commandLocale) {
      await pi.commands.unregister("follow-up.configure");
      commandLocale = null;
    }
  }

  async function onRendererCall(method, args) {
    if (method === "suggestions.get") {
      const sessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
      if (!sessionId) {
        return {
          status: "idle",
          turnId: null,
          anchorMessageId: null,
          suggestions: [],
          updatedAt: 0,
        };
      }
      const state = sessionStates.get(sessionId);
      if (!state) {
        return {
          status: "idle",
          turnId: null,
          anchorMessageId: null,
          suggestions: [],
          updatedAt: 0,
        };
      }
      return {
        status: state.status,
        turnId: state.turnId,
        anchorMessageId: state.anchorMessageId,
        suggestions: state.suggestions,
        updatedAt: state.updatedAt,
      };
    }
    throw Object.assign(new Error(`Unsupported renderer method: ${method}`), {
      code: "PLUGIN_CALL_NO_HANDLER",
    });
  }

  async function onPanelInvoke(channel, payload) {
    if (channel === "panel/state" || channel === "settings.load") {
      const [current, models, locale] = await Promise.all([
        readSettings(),
        pi.models.list(),
        currentLocale(),
      ]);
      return {
        settings: current,
        defaultPreference: DEFAULT_PREFERENCE,
        models,
        locale,
      };
    }
    if (channel === "panel/save" || channel === "settings.save") {
      const next = normalizeSettings(payload);
      await pi.plugin.setSettings({ [SETTINGS_KEY]: next });
      settings = next;
      return { settings: next };
    }
    throw Object.assign(new Error("Unsupported panel operation"), { code: "UNSUPPORTED" });
  }

  return { onLoad, onUnload, onRendererCall, onPanelInvoke };
}

const plugin = createPlugin(global.pi);
module.exports = { ...plugin, createPlugin };
