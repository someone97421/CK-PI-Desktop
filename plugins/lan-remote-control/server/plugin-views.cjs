"use strict";

const { randomBytes } = require("node:crypto");
const http = require("./http.cjs");
const { openCanvasProxy } = require("./canvas-proxy.cjs");

const PREFIX = "/api/plugin-view/";
const HOST_CHANNEL = "pi-desktop/remotePluginView";
const HOST_EVENT = "pi-desktop/remotePluginViewEvent";
const MAX_PER_DEVICE = 32;
const IDLE_TTL_MS = 6 * 60 * 60 * 1000;
const VIEW_ID = /^[A-Za-z0-9_-]{43}$/;

const VIEW_CSP = [
  "sandbox allow-scripts allow-downloads allow-forms",
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self' chrome-extension:",
].join("; ");

function installBridge(invokeUrl, capabilities, panel) {
  const handlers = new Map();
  if (capabilities?.embeddedWidget) document.documentElement.dataset.piPluginPanelShape = "view";
  if (capabilities?.terminalLinks) {
    // 终端既会直接打开链接，也会先创建空窗口再设置 location.href。
    const openLink = url => {
      if (typeof url === "string" && /^https?:\/\//i.test(url)) {
        window.parent.postMessage({ type: "pi-plugin-view:terminal-link", url }, "*");
      }
    };
    window.open = url => {
      if (url) { openLink(url); return null; }
      return { location: { set href(value) { openLink(value); } } };
    };
  }
  // HTTP 局域网页中的文件拖动也需要 UUID；不依赖安全上下文。
  if (capabilities?.remoteFiles && !crypto.randomUUID) {
    crypto.randomUUID = () => {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      return Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
    };
  }
  let launcherPayload = panel?.launch ?? null;
  if (panel) {
    document.documentElement.style.setProperty("--pi-plugin-titlebar-height", "0px");
    window.addEventListener("pointerdown", () => window.parent.postMessage({ type: "pi-plugin-view:open" }, "*"), true);
  }
  async function invoke(channel, payload = {}) {
    if (panel && (channel === "ui.closePanel" || channel === "ui.openPanel")) {
      window.parent.postMessage({ type: channel === "ui.closePanel" ? "pi-plugin-view:close" : "pi-plugin-view:open" }, "*");
      return { ok: true };
    }
    if (capabilities?.remoteFiles && (channel === "fm.composerFile" || channel === "fs.openInBrowser")) {
      // 父页面用当前视图租约请求宿主解析路径，不接受 iframe 自报的绝对路径作为引用。
      if (window.parent === window) throw new Error("请在远控工作面板中打开文件管理器");
      const { port1, port2 } = new MessageChannel();
      return new Promise((resolve, reject) => {
        port1.onmessage = ({ data }) => {
          port1.close();
          if (data.error) reject(new Error(data.error));
          else resolve({ ok: true });
        };
        window.parent.postMessage({ type: "pi-plugin-view:file-action", channel, payload }, "*", [port2]);
      });
    }
    const response = await fetch(invokeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      body: JSON.stringify({ channel, payload: payload ?? {} }),
    });
    const reply = await response.json();
    if (!response.ok || reply.ok !== true) {
      throw Object.assign(new Error(reply.error?.message || "Plugin view request failed"), { code: reply.error?.code });
    }
    if (channel === "composer.addFileLines" && capabilities?.composerFileLines && reply.result?.ok && reply.result.reference) {
      window.parent.postMessage({ type: "pi-plugin-view:file-lines", reference: reply.result.reference }, "*");
    }
    return reply.result;
  }
  function off(event, handler) {
    const listeners = handlers.get(event);
    listeners?.delete(handler);
    if (listeners?.size === 0) handlers.delete(event);
  }
  function on(event, handler) {
    if (typeof event !== "string" || typeof handler !== "function") return () => {};
    const listeners = handlers.get(event) ?? new Set();
    listeners.add(handler);
    handlers.set(event, listeners);
    return () => off(event, handler);
  }
  const bridge = Object.freeze({
    ...(capabilities ? { capabilities: Object.freeze(capabilities) } : {}),
    invoke,
    send(channel, payload) {
      void invoke(channel, payload).catch(() => {});
      return { ok: true, accepted: true };
    },
    on,
    off,
    consumeLauncherPayload() {
      const current = launcherPayload;
      launcherPayload = null;
      return current;
    },
    getDroppedFilePath: () => null,
    widget: Object.freeze({
      on,
      invoke: async () => { throw new Error("Native plugin widgets are unavailable in the browser"); },
    }),
  });
  Object.defineProperty(window, "pluginBridge", { value: bridge, enumerable: true });
  window.addEventListener("message", ({ source, data }) => {
    if (window.parent === window || source !== window.parent || data?.type !== "pi-plugin-view:event" || typeof data.event !== "string") return;
    const { event, payload } = data;
    if (event === "launcher:payload") {
      launcherPayload = typeof payload?.triggerId === "string" && typeof payload.payload === "string"
        ? { triggerId: payload.triggerId, payload: payload.payload }
        : null;
    }
    for (const handler of [...(handlers.get(event) ?? [])]) {
      try { handler(payload); } catch (error) { console.error(error); }
    }
  });
  window.addEventListener("load", () => {
    if (window.parent !== window) window.parent.postMessage({ type: "pi-plugin-view:ready" }, "*");
  }, { once: true });
}

const OPENING_HTML = /^(?:\uFEFF)?(?:\s|<!--[\s\S]*?-->)*(?:<!doctype\b[^>]*>(?:\s|<!--[\s\S]*?-->)*)?(?:<html\b(?:[^>"']|"[^"]*"|'[^']*')*>(?:\s|<!--[\s\S]*?-->)*)?(?:<head\b(?:[^>"']|"[^"]*"|'[^']*')*>)?/i;
const TAG_OR_RAW_TEXT = /<!--[\s\S]*?-->|<(script|style|textarea|title|xmp|iframe|noembed|noframes)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const META_CSP_ATTR = /(?:^|\s)http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy(?=[\s/>]))/i;

function injectBridge(html, invokeUrl, capabilities, panel) {
  const args = JSON.stringify([invokeUrl, capabilities ?? null, panel ?? null]).replace(/</g, "\\u003c");
  const script = `<script>(${installBridge.toString()})(...${args});</script>`;
  const source = html.replace(TAG_OR_RAW_TEXT, (tag) => {
    return /^<meta\b/i.test(tag) && META_CSP_ATTR.test(tag) ? "" : tag;
  });
  return source.replace(OPENING_HTML, (opening) => opening + script);
}

function relativePath(value) {
  return typeof value === "string" && !/[\\:\u0000-\u001f\u007f]/.test(value) &&
    value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function decodeAssetPath(value) {
  try {
    const segments = value.split("/").map(decodeURIComponent);
    const decoded = segments.join("/");
    return segments.some((segment) => segment.includes("/")) || !relativePath(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function createPluginViews({ ipcInvoke, authenticate, deviceActive, currentGeneration, inFlight, statusForCode, maxBodyBytes, adapterDir }) {
  const views = new Map();

  function release(id, view) {
    views.delete(id);
    view.proxy?.close();
  }

  function usable(view) {
    return view.generation === currentGeneration() && deviceActive(view.deviceId) && view.expiresAt > Date.now();
  }

  function sweep() {
    for (const [id, view] of views) if (!usable(view)) release(id, view);
  }

  function revoke(deviceId) {
    for (const [id, view] of views) if (view.deviceId === deviceId) release(id, view);
  }

  function acceptsEvent(deviceId, event) {
    if (typeof event?.event !== "string") return false;
    return [...views.values()].some((view) => view.ready && view.deviceId === deviceId && usable(view) &&
      view.input.pluginId === event.pluginId && (!event.viewId || view.input.viewId === event.viewId) &&
      (!view.canvasId || !event.payload?.canvasId || view.canvasId === event.payload.canvasId) &&
      (!event.sessionId || view.input.sessionId === event.sessionId));
  }

  function unauthorized(res) {
    http.sendError(res, 401, "UNAUTHORIZED", "plugin view authorization is missing or invalid");
  }

  async function invokeHost(input, authorized) {
    const denied = () => Object.assign(new Error("plugin view authorization is missing or invalid"), { code: "UNAUTHORIZED" });
    const task = Promise.resolve().then(() => {
      if (!authorized()) throw denied();
      return ipcInvoke(HOST_CHANNEL, [input]);
    });
    inFlight.add(task);
    try {
      const reply = await task;
      if (reply?.ok === true && Object.hasOwn(reply, "data")) return reply.data;
      if (reply?.ok === false) throw Object.assign(new Error(reply.error?.message), { code: reply.error?.code });
      throw new Error("invalid host IPC response");
    } catch (error) {
      throw authorized() ? error : denied();
    } finally {
      inFlight.delete(task);
    }
  }

  async function control(req, res, op) {
    if (req.method !== "POST") return http.sendError(res, 405, "METHOD_NOT_ALLOWED", "method not allowed");
    const device = authenticate(req);
    if (!device) return unauthorized(res);
    const generation = currentGeneration();
    const body = await http.readJsonBody(req, { maxBytes: maxBodyBytes });
    if (!body.ok) return http.sendBodyError(req, res, body);
    if (currentGeneration() !== generation || authenticate(req)?.id !== device.id) return unauthorized(res);
    if (op === "close") {
      const { id } = body.value;
      if (typeof id !== "string" || !VIEW_ID.test(id)) return http.sendError(res, 400, "INVALID_PARAMS", "invalid plugin view id");
      const view = views.get(id);
      if (view?.deviceId === device.id) {
        if (view.proxy) res.setHeader("Set-Cookie", view.proxy.clearCookie);
        release(id, view);
      }
      return http.sendResult(res, { closed: view?.deviceId === device.id });
    }
    const { pluginId, viewId, sessionId = "", triggerId, payload } = body.value;
    if (![pluginId, viewId].every(value => typeof value === "string" && value.trim()) ||
        typeof sessionId !== "string" || (viewId !== "@panel" && !sessionId.trim())) {
      return http.sendError(res, 400, "INVALID_PARAMS", "pluginId, viewId and sessionId are required");
    }
    if (typeof ipcInvoke !== "function") return http.sendError(res, 501, "UNSUPPORTED", "host IPC invoke is unavailable");
    sweep();
    if ([...views.values()].filter((view) => view.deviceId === device.id).length >= MAX_PER_DEVICE) {
      return http.sendError(res, 429, "RATE_LIMITED", "too many open plugin views");
    }
    const id = randomBytes(32).toString("base64url");
    const input = { pluginId, viewId, sessionId };
    const view = { deviceId: device.id, generation, input, expiresAt: Date.now() + IDLE_TTL_MS, ready: false };
    views.set(id, view);
    try {
      const authorized = () => usable(view) && views.get(id) === view;
      const result = await invokeHost({ op: "open", ...input }, authorized);
      if (!authorized()) return unauthorized(res);
      if (res.destroyed) return;
      if (!relativePath(result?.entry)) throw new Error("invalid plugin view entry");
      const entry = result.entry.split("/").map(encodeURIComponent).join("/");
      view.capabilities = result.capabilities;
      if (pluginId === "local.canvas-bridge" && viewId === "canvas") {
        if (!result.capabilities?.canvasProxy) throw new Error("请更新主程序以使用画布代理");
        view.canvasId = randomBytes(16).toString("hex");
        view.sidepanel = body.value.sidepanel === true;
        view.revision = 0;
      }
      if (viewId === "@panel") {
        if (!result.panel) throw new Error("当前主程序不支持远端插件弹窗");
        view.panel = { launch: typeof triggerId === "string" && typeof payload === "string" ? { triggerId, payload } : null };
      }
      view.ready = true;
      const query = new URLSearchParams();
      const context = result.context;
      if (context?.scope === "session" || context?.scope === "project") {
        query.set("piRemoteView", "1");
        query.set("piViewScope", context.scope);
        if (context.projectPath) query.set("piProjectPath", context.projectPath);
        if (context.scope === "session") query.set("piSessionId", sessionId);
      }
      const url = `${PREFIX}${id}/asset/${entry}` + (query.size ? `?${query}` : "");
      http.sendResult(res, { ...result.panel, id, url, canvasId: view.canvasId });
    } finally {
      if (!view.ready) views.delete(id);
    }
  }

  async function instance(req, res, pathname) {
    const match = /^([A-Za-z0-9_-]{43})\/(invoke|asset\/(.+))$/.exec(pathname);
    if (!match) return http.sendError(res, 404, "NOT_FOUND", "plugin view route not found");
    const [, id, action, asset] = match;
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Vary", "Origin");
    if (req.headers.origin === "null") res.setHeader("Access-Control-Allow-Origin", "null");
    // Applies even when an asset document is opened outside the parent's iframe.
    res.setHeader("Content-Security-Policy", VIEW_CSP);
    const view = views.get(id);
    const authorized = () => view?.ready && views.get(id) === view && usable(view) &&
      (req.headers.authorization === undefined || authenticate(req)?.id === view.deviceId);
    if (!authorized()) return unauthorized(res);
    // 文件管理器将 PDF 解析器打成 Blob Worker，脚本和页面仍使用原有沙箱。
    if (view.capabilities?.remoteFiles) res.setHeader("Content-Security-Policy", `${VIEW_CSP}; worker-src blob:`);
    if (action === "invoke") {
      if (req.method === "OPTIONS" && req.headers.origin === "null" && req.headers["access-control-request-method"] === "POST") {
        res.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type" });
        res.end();
        return;
      }
      if (req.method !== "POST") return http.sendError(res, 405, "METHOD_NOT_ALLOWED", "method not allowed");
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
        return http.sendError(res, 400, "INVALID_PARAMS", "JSON body required");
      }
      const body = await http.readJsonBody(req, { maxBytes: view.canvasId ? 16 * 1024 * 1024 : maxBodyBytes });
      if (!body.ok) return http.sendBodyError(req, res, body);
      const { channel, payload = {} } = body.value;
      if (typeof channel !== "string" || !channel.trim() || !payload || typeof payload !== "object" || Array.isArray(payload)) {
        return http.sendError(res, 400, "INVALID_PARAMS", "channel and object payload are required");
      }
      if (!authorized()) return unauthorized(res);
      view.expiresAt = Date.now() + IDLE_TTL_MS;
      const stateChange = view.canvasId && ["canvas.state", "canvas.connect", "canvas.disconnect"].includes(channel);
      const revision = stateChange ? ++view.revision : undefined;
      const result = await invokeHost({ op: "invoke", ...view.input, channel, payload, ...(view.canvasId ? { canvasId: view.canvasId } : {}) }, authorized);
      if (!authorized()) return unauthorized(res);
      if (stateChange) {
        if (view.revision !== revision) throw new Error("画布连接已切换");
        if (view.proxy && (view.proxy.channel !== result.channel || view.proxy.closed || result.status !== "connected")) {
          res.setHeader("Set-Cookie", view.proxy.clearCookie);
          view.proxy.close();
          view.proxy = undefined;
        }
        if (result.status === "connected") {
          if (!view.proxy) {
            if (!adapterDir) throw new Error("远控插件缺少画布资源目录");
            const proxy = await openCanvasProxy({ frameUrl: result.frameUrl, channel: result.channel, request: req, adapterDir,
              canvasId: view.canvasId, sidepanel: view.sidepanel, authorized: () => views.get(id) === view && usable(view) });
            if (!authorized() || view.revision !== revision) { proxy.close(); return unauthorized(res); }
            view.proxy = proxy;
          }
          return http.sendResult(res, { ...result, frameUrl: view.proxy.entry() });
        }
      }
      return http.sendResult(res, result);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return http.sendError(res, 405, "METHOD_NOT_ALLOWED", "method not allowed");
    const path = decodeAssetPath(asset);
    if (!path) return http.sendError(res, 400, "INVALID_PARAMS", "invalid plugin view asset path");
    view.expiresAt = Date.now() + IDLE_TTL_MS;
    const result = await invokeHost({ op: "asset", ...view.input, path }, authorized);
    if (!authorized()) return unauthorized(res);
    if (typeof result?.contentType !== "string" || typeof result.body !== "string") throw new Error("invalid plugin view asset response");
    const html = /^text\/html(?:\s*;|$)/i.test(result.contentType);
    const content = Buffer.from(result.body, "base64");
    const bytes = html ? Buffer.from(injectBridge(content.toString("utf8"), `${PREFIX}${id}/invoke`, view.capabilities, view.panel)) : content;
    res.writeHead(200, { "Content-Type": html ? "text/html; charset=utf-8" : result.contentType, "Content-Length": String(bytes.length) });
    res.end(req.method === "HEAD" ? undefined : bytes);
  }

  async function handle(req, res, pathname) {
    const action = pathname.slice(PREFIX.length);
    try {
      if (action === "open" || action === "close") await control(req, res, action);
      else await instance(req, res, action);
    } catch (error) {
      http.sendError(res, statusForCode(error?.code), error?.code ?? "INTERNAL", error?.message ?? "plugin view request failed");
    }
  }

  return { handle, sweep, revoke, acceptsEvent, clear() { for (const [id, view] of views) release(id, view); } };
}

module.exports = { createPluginViews, PREFIX, HOST_CHANNEL, HOST_EVENT };
