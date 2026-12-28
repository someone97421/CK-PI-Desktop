"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createRemoteServer } = require("./server.cjs");
const network = require("./server/network.cjs");
const { createBrowseBridge } = require("./browse-bridge.cjs");
const { createConnector, normalizeConfig } = require("./mcp/index.cjs");

const SERVICE_ID = "lan-remote-control";
const COMMAND_OPEN = "lan-remote-control.open";
const PANEL_CHANNELS = Object.freeze([
  "remote.status", "remote.refresh", "remote.start", "remote.stop",
  "remote.link", "remote.indicator", "remote.setPassword",
  "remote.revoke", "remote.revokeAll",
  "mcp.status", "mcp.refresh", "mcp.configure", "mcp.key.create", "mcp.key.update",
  "mcp.key.revoke", "mcp.grant.update", "mcp.grant.revoke",
]);
const browse = createBrowseBridge();
const localOperations = {
  "browse.status": () => browse.status(),
  "browse.ensureRelay": () => browse.ensureRelay(),
  "browse.mintPairingCode": () => browse.mintPairingCode(),
};
let settings = { port: 7878, bindAddress: "", autoStart: false };
let unsaved = {};
let settingsError = null;
let initializationError = null;
let lastError = null;
let remote = null;
let connector = null;
let initializing = null;
let subscriptionId = null;
let rendererRoot = null;
let active = false;
let epoch = 0;
let retryTimer = null;
let livenessTimer = null;
let retryCount = 0;
let lifecycle = Promise.resolve();
let serviceRegistered = false;
let commandRegistered = false;

const failure = (error) => ({ code: String(error?.code || "INTERNAL"), message: String(error?.message || error) });
const fail = (code, message) => Object.assign(new Error(message), { code });
const serial = (operation) => {
  const result = lifecycle.then(operation);
  lifecycle = result.catch(() => undefined);
  return result;
};
const clearRetry = () => {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
};

function normalize(raw) {
  const port = Number(raw.port ?? 7878);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail("INVALID_PARAMS", "端口须为 1～65535 的整数");
  const bindAddress = typeof raw.bindAddress === "string" ? raw.bindAddress.trim() : "";
  return { port, bindAddress, autoStart: raw.autoStart === true, mcp: normalizeConfig(raw.mcp) };
}

async function readSettings() {
  try {
    const next = normalize({ ...await pi.plugin.getSettings(), ...unsaved });
    await connector?.applyConfig(next.mcp);
    settings = next;
    if (!Object.keys(unsaved).length) settingsError = null;
  } catch (error) {
    settingsError = failure(error).message;
    throw error;
  }
}

async function persist(partial) {
  settings = { ...settings, ...partial };
  unsaved = { ...unsaved, ...partial };
  try {
    await pi.plugin.setSettings(unsaved);
    unsaved = {};
    settingsError = null;
  } catch (error) {
    settingsError = `设置尚未保存：${error?.message || error}`;
    throw fail("SETTINGS_NOT_PERSISTED", settingsError);
  }
}

function ensureConnector() {
  if (!connector) connector = createConnector({
    desktop: pi.desktop,
    getDataPath: () => pi.plugin.getDataPath(),
    config: settings.mcp,
    getPort: () => remote?.getStatus().port ?? settings.port,
    version: pi.plugin.getManifest().version,
    verifyCredentials: (username, password) => remote.verifyCredentials(username, password),
    saveConfig: async (mcp) => {
      await pi.plugin.setSettings({ mcp });
      settings = { ...settings, mcp };
    },
  });
  return connector;
}

async function ensureRemote() {
  if (remote) return remote;
  if (initializing) return initializing;
  initializing = (async () => {
    for (const name of ["getRendererRoot", "invokeIpc", "subscribeIpc", "unsubscribeIpc", "importUploadedFiles", "readRendererResource"]) {
      if (typeof pi.desktop?.[name] !== "function") throw fail("UNSUPPORTED", `当前宿主缺少 Renderer 转换能力：${name}`);
    }
    const root = await pi.desktop.getRendererRoot();
    if (typeof root !== "string" || !path.isAbsolute(root) || !fs.existsSync(path.join(root, "index.html"))) {
      throw fail("RENDERER_UNAVAILABLE", "当前安装的 Renderer 不可用，请先构建或更新主程序");
    }
    rendererRoot = root;
    const dataDir = await pi.plugin.getDataPath();
    if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) throw fail("DATA_DIR_UNAVAILABLE", "宿主没有返回插件数据目录");
    remote = createRemoteServer({
      rendererDir: rendererRoot, dataDir,
      projectionDir: path.join(__dirname, "adapter"),
      version: pi.plugin.getManifest().version,
      name: "lan-remote-control",
      ipcInvoke: (channel, args) => pi.desktop.invokeIpc(channel, args),
      browseRoute: pi.desktop.browseRoute,
      sidepanelVoice: typeof pi.desktop.sidepanelVoice === "function" ? pi.desktop.sidepanelVoice.bind(pi.desktop) : null,
      rendererUpload: (input) => pi.desktop.importUploadedFiles(input),
      rendererResource: (url) => pi.desktop.readRendererResource(url),
      rendererFile: (input) => {
        if (typeof pi.desktop.readRendererFile !== "function") throw fail("UNSUPPORTED", "请更新主程序以启用文件预览和下载");
        return pi.desktop.readRendererFile(input);
      },
      localOperations,
      mcp: {
        handle: (req, res, url) => ensureConnector().handle(req, res, url),
        wantsLan: () => ensureConnector().wantsLan(),
      },
    });
    initializationError = null;
    return remote;
  })();
  try { return await initializing; }
  catch (error) {
    const next = failure(error);
    if (next.code.startsWith("AUTH_FILE_") && next.code !== initializationError?.code) {
      console.warn(`远控监听未启动：${next.code}。${next.message}`);
    }
    initializationError = next;
    throw error;
  }
  finally { initializing = null; }
}

async function subscribe() {
  if (subscriptionId) return;
  const result = await pi.desktop.subscribeIpc();
  if (!result?.subscriptionId) throw fail("UNSUPPORTED", "宿主未建立 Renderer 事件订阅");
  subscriptionId = result.subscriptionId;
}

async function unsubscribe() {
  if (!subscriptionId) return;
  await pi.desktop.unsubscribeIpc(subscriptionId);
  subscriptionId = null;
}

async function stopListener() {
  try { await remote?.stop(); }
  finally { await unsubscribe(); }
}

function scheduleRetry() {
  clearRetry();
  if (!active) return;
  const delay = Math.min(3000 * 2 ** Math.min(retryCount++, 5), 60000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void serial(() => restore()).catch(() => undefined);
  }, delay);
  retryTimer.unref?.();
}

async function restore() {
  if (!active) return;
  const requestedEpoch = epoch;
  try {
    let persistenceError;
    if (Object.keys(unsaved).length) {
      try { await persist(unsaved); } catch (error) { persistenceError = error; }
    }
    const server = await ensureRemote();
    if (!active || requestedEpoch !== epoch) return;
    await subscribe();
    if (!active || requestedEpoch !== epoch) { await unsubscribe(); return; }
    try {
      await server.start({ address: settings.bindAddress, port: settings.port, remoteAccess: settings.autoStart });
    } catch (error) {
      if (settings.autoStart && active && requestedEpoch === epoch) {
        await server.start({ port: settings.port, remoteAccess: false });
      }
      throw error;
    }
    if (!active || requestedEpoch !== epoch) { await stopListener(); return; }
    // 先恢复网页与侧栏监听；MCP 的钥匙串或文件故障不能阻塞它们。
    if (settings.mcp?.enabled) void ensureConnector().recoverCredentials();
    if (persistenceError) throw persistenceError;
    lastError = null;
    retryCount = 0;
    clearRetry();
  } catch (error) {
    lastError = failure(error);
    if (!remote?.getStatus().running) {
      try { await unsubscribe(); } catch (cleanupError) { lastError = failure(cleanupError); }
    }
    scheduleRetry();
    throw error;
  }
}

function status() {
  const base = remote?.getStatus() ?? {
    phase: "stopped", running: false, links: [], devices: [],
    passwordConfigured: false, addresses: network.listenerAddresses(),
  };
  return {
    ...base,
    localRunning: base.running,
    running: base.running && base.remoteAccess === true,
    phase: base.running && !base.remoteAccess ? "stopped" : base.phase,
    links: base.remoteAccess ? base.links : [],
    url: base.remoteAccess ? base.url : null,
    settings: { ...settings }, settingsError,
    autoStart: { enabled: settings.autoStart, persisted: Object.keys(unsaved).length === 0, pending: retryTimer !== null },
    renderer: { ready: rendererRoot !== null },
    error: initializationError || lastError || base.error || null,
  };
}

function indicator() {
  const state = status();
  const running = state.running;
  let issue = null;
  if (state.settingsError) issue = "settings";
  else if ((settings.autoStart && !running) || (settings.mcp?.enabled && !state.localRunning) || state.restartRequired) {
    const code = state.error?.code;
    issue = code === "PORT_IN_USE" || code === "EADDRINUSE" ? "port"
      : code === "PASSWORD_REQUIRED" ? "password" : "listener";
  } else if (settings.mcp?.enabled) issue = connector?.credentialState() ?? null;
  if (issue === "starting") return { running, starting: true };
  return issue ? { running, failed: true, issue } : { running };
}

async function start(input) {
  const requestedEpoch = epoch;
  return serial(async () => {
    if (!active || requestedEpoch !== epoch) throw fail("CANCELED", "开启请求已取消");
    const requested = normalize({ ...settings, port: input.port ?? settings.port, autoStart: true });
    settings = requested;
    try { await persist({ port: settings.port, autoStart: true }); }
    catch (error) { lastError = failure(error); scheduleRetry(); throw error; }
    if (!active || requestedEpoch !== epoch) throw fail("CANCELED", "开启请求已取消");
    if (remote?.getStatus().running && remote.getStatus().port !== settings.port) await remote.stop();
    await restore();
    return { ok: true, status: status() };
  });
}

function stop() {
  epoch++;
  settings.autoStart = false;
  clearRetry();
  return serial(async () => {
    let writeError;
    try { await persist({ autoStart: false }); } catch (error) { writeError = error; }
    await restore();
    lastError = writeError ? failure(writeError) : null;
    retryCount = 0;
    if (writeError) throw writeError;
    return { ok: true, status: status() };
  });
}

async function onPanelInvoke(channel, payload) {
  const input = payload && typeof payload === "object" ? payload : {};
  try {
    if (channel.startsWith("mcp.")) return await serial(async () => {
      await ensureRemote();
      const result = await ensureConnector().panel(channel, input);
      if (channel === "mcp.configure" && active) await restore();
      return { ...result, status: connector.status() };
    });
    switch (channel) {
      case "remote.status":
      case "remote.refresh":
        return { ok: true, status: status() };
      case "remote.indicator": return indicator();
      case "remote.start": return await start(input);
      case "remote.stop": return await stop();
      case "remote.link": return status().running ? remote.createLink() : { ok: false, error: { code: "NOT_RUNNING", message: "请先开启访问" } };
      case "remote.setPassword":
        return await serial(async () => {
          const server = await ensureRemote();
          await server.setPassword(input.password, input.username);
          if (active && settings.autoStart) scheduleRetry();
          return { ok: true, status: status() };
        });
      case "remote.revoke":
        return await serial(async () => {
          if (typeof input.deviceId !== "string" || !input.deviceId) throw fail("INVALID_PARAMS", "缺少设备 ID");
          await (await ensureRemote()).revokeDevice(input.deviceId);
          return { ok: true, status: status() };
        });
      case "remote.revokeAll":
        return await serial(async () => {
          await (await ensureRemote()).revokeAllDevices();
          return { ok: true, status: status() };
        });
      default: throw fail("UNSUPPORTED", `不支持的设置操作：${channel}`);
    }
  } catch (error) {
    return { ok: false, error: failure(error), status: channel.startsWith("mcp.") ? connector?.status() : status() };
  }
}

function onIpcEvent(event) { remote?.broadcastIpc(event); }
function onVoiceEvent(event) { remote?.broadcastVoice(event); }
function onDesktopEvent(event) { connector?.onDesktopEvent(event); }
function onTurnEnded(event) { if (active) return connector?.onTurnEnded(event); }
function onSettingsChanged() {
  void serial(async () => {
    try {
      const previous = settings;
      await readSettings();
      if (active) {
        if (remote?.getStatus().running && previous.port !== settings.port) await remote.stop();
        await restore();
      }
    } catch (error) { lastError = failure(error); }
  });
}

function startLiveness() {
  if (livenessTimer) return;
  livenessTimer = setInterval(() => {
    void serial(async () => {
      if (!active) return;
      try {
        if (Object.keys(unsaved).length) await persist(unsaved);
        else if (settingsError) {
          await readSettings();
          await restore();
          return;
        }
        if (!retryTimer) {
          const current = remote?.getStatus();
          if (!current?.running || current.restartRequired || current.remoteAccess !== settings.autoStart) await restore();
          else if (settings.mcp?.enabled && connector?.credentialState()) await connector.recoverCredentials();
        }
      } catch (error) { lastError = failure(error); }
    });
  }, 30000);
  livenessTimer.unref?.();
}

async function suspend() {
  active = false;
  epoch++;
  clearRetry();
  if (livenessTimer) clearInterval(livenessTimer);
  livenessTimer = null;
  return serial(async () => {
    try { await stopListener(); }
    finally {
      const previous = connector;
      connector = null;
      try { await previous?.close(); } finally { await browse.stop(); }
    }
  });
}

async function onLoad() {
  active = true;
  try { await readSettings(); } catch (error) { settingsError = failure(error).message; }
  try { await ensureRemote(); } catch { /* 设置页显示初始化失败的原因。 */ }
  pi.events.on("desktop:ipc-event", onIpcEvent);
  if (typeof pi.desktop.sidepanelVoice === "function") pi.events.on("sidepanel.voice", onVoiceEvent);
  pi.events.on("desktop:event", onDesktopEvent);
  pi.events.on("session:turnEnded", onTurnEnded);
  pi.events.on("plugin:settingsChanged", onSettingsChanged);
  browse.open();
  await pi.commands.register({ id: COMMAND_OPEN, title: "局域网远控 V2", run: () => pi.ui.openPanel({ title: "局域网远控 V2" }) });
  commandRegistered = true;
  pi.services.register({
    id: SERVICE_ID,
    start: () => {
      const wasActive = active;
      active = true;
      browse.open();
      startLiveness();
      if (!wasActive) void serial(() => restore()).catch(() => undefined);
    },
    stop: suspend,
  });
  serviceRegistered = true;
  startLiveness();
  await serial(() => restore()).catch(() => undefined);
  try { await browse.ensureRelay(); } catch (error) { lastError = failure(error); }
}

async function onUnload() {
  await suspend();
  pi.events.off("desktop:ipc-event", onIpcEvent);
  if (typeof pi.desktop.sidepanelVoice === "function") pi.events.off("sidepanel.voice", onVoiceEvent);
  pi.events.off("desktop:event", onDesktopEvent);
  pi.events.off("session:turnEnded", onTurnEnded);
  pi.events.off("plugin:settingsChanged", onSettingsChanged);
  if (commandRegistered) { await pi.commands.unregister(COMMAND_OPEN); commandRegistered = false; }
  if (serviceRegistered) { await pi.services.unregister(SERVICE_ID); serviceRegistered = false; }
  remote = null;
  rendererRoot = null;
}

module.exports = { onLoad, onUnload, onPanelInvoke, PANEL_CHANNELS, SERVICE_ID, COMMAND_OPEN };
