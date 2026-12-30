"use strict";

const { randomUUID } = require("node:crypto");
const { readJsonBody, sendJson, applySecurityHeaders } = require("../server/http.cjs");
const network = require("../server/network.cjs");
const { createStore, fail } = require("./store.cjs");
const { createOAuth, externalBase } = require("./oauth.cjs");
const { createTools } = require("./tools.cjs");
const { createRunEvents } = require("./events.cjs");
const { createCompletionEvents } = require("./completion-events.cjs");
const { createCompletionReceipts } = require("./completion-receipts.cjs");
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const defaults = { enabled: false, allowLan: false, oauthEnabled: false, externalBaseUrl: "" };
const local = (address = "") => address === "::1" || address === "127.0.0.1" || address.startsWith("::ffff:127.") || address.startsWith("127.");
function normalizeConfig(input = {}) {
  const proxyMode = input.proxyMode ?? "system";
  const proxyUrl = String(input.proxyUrl ?? "").trim();
  if (!["system", "direct", "custom"].includes(proxyMode)) throw fail("INVALID_PARAMS", "未知代理模式");
  if (proxyMode === "custom") {
    const url = URL.parse(proxyUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) throw fail("INVALID_PARAMS", "请填写完整的 HTTP 或 HTTPS 代理地址，如 http://127.0.0.1:7890");
  }
  return { enabled: input.enabled === true, allowLan: input.allowLan === true, oauthEnabled: input.oauthEnabled === true, externalBaseUrl: externalBase(input.externalBaseUrl ?? ""), proxyMode, proxyUrl };
}

function createConnector({ desktop, config = defaults, getPort, verifyCredentials, saveConfig, version = "1", credentials, sendWebhook, getDataPath, adaptTools }) {
  let settings = normalizeConfig(config);
  let running = true;
  let failure = null;
  let loaded = false;
  let writeFailed = false;
  let initialized;
  const sessions = new Map();
  const requests = new Set();
  function endSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    for (const stream of session.streams) stream.res.end();
    session.streams.clear();
    for (const target of session.targets.values()) target.release();
    session.targets.clear();
  }
  function disconnect(actorId) {
    completion.cancel(actorId);
    for (const [id, session] of sessions) if (!actorId || session.actorId === actorId) endSession(id);
    for (const request of requests) if (!actorId || request.actorId === actorId) request.res.destroy();
  }
  const store = createStore({
    read: credentials?.read ?? (() => desktop.invoke({ operation: "connector/credentials/read", args: [] })),
    async write(value) {
      try {
        if (credentials?.write) await credentials.write(value);
        else await desktop.invoke({ operation: "connector/credentials/write", args: [value] });
        writeFailed = false;
      } catch (error) {
        if (!writeFailed) console.warn("远控 MCP 凭据写入失败，保留已生效的授权并等待恢复");
        writeFailed = true;
        throw error;
      }
    },
    onChange: disconnect,
    onPermissionsChange(actorId, patch) {
      if (patch.read === false) completion.cancel(actorId);
      for (const request of requests) if (request.actorId === actorId && patch[request.permission] === false) request.res.destroy();
      for (const session of sessions.values()) {
        if (session.actorId !== actorId) continue;
        for (const stream of session.streams) {
          writeEvent(stream, "notifications/tools/list_changed", {});
          if (patch.read === false) stream.res.end();
        }
        if (patch.read === false) {
          for (const target of session.targets.values()) target.release();
          session.targets.clear();
        }
      }
    },
  });
  const events = createRunEvents({ desktop, onEvent: (event) => publish(event) });
  const baseTools = createTools({ desktop, events });
  const tools = adaptTools ? adaptTools(baseTools) : baseTools;
  const completion = createCompletionEvents({
    receipts: createCompletionReceipts(getDataPath),
    store, active: () => running && settings.enabled && settings.oauthEnabled, send: sendWebhook,
    readSession: (actorId, sessionId) => {
      const grant = store.eventGrant(actorId);
      if (!grant) throw fail(-32001, "授权已失效");
      return tools.call("get_session", { sessionId }, { actorId, permissions: grant.permissions });
    },
  });
  const oauth = createOAuth({ store, getConfig: () => settings, verifyCredentials, active: () => running && settings.enabled && settings.oauthEnabled && !!settings.externalBaseUrl });
  async function initialize() {
    if (!initialized) initialized = store.load().then(() => {
      loaded = true;
      failure = null;
    }).catch(error => {
      initialized = null;
      if (!failure) console.warn("远控 MCP 凭据读取失败，等待自动恢复");
      failure = "远控 MCP 凭据读取失败，将自动重试。";
      throw error;
    });
    return initialized;
  }
  function pathFor(pathname) {
    const prefix = settings.externalBaseUrl ? new URL(settings.externalBaseUrl).pathname.replace(/\/$/, "") : "";
    return prefix && pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : pathname;
  }
  function owns(pathname) { return ["/mcp", "/mcp/oauth"].includes(pathFor(pathname)) || !!oauth.route(pathname); }
  function available(req, oauthEntry = false) {
    return running && settings.enabled && (!oauthEntry || settings.oauthEnabled) && (settings.allowLan || local(req.socket.remoteAddress));
  }
  function bearer(req) {
    const header = req.headers.authorization;
    return typeof header === "string" && /^Bearer /i.test(header) ? header.slice(7).trim() : "";
  }
  function authorized(req, kind) { return available(req, kind === "oauth") ? store.authorize(kind, bearer(req)) : null; }
  function scrub(value, token = "") {
    let text = JSON.stringify(value ?? null);
    for (const key of [...store.list().keys.map((item) => item.key), token]) if (key) text = text.split(key).join("[已隐藏凭据]");
    return JSON.parse(text);
  }
  function writeEvent(stream, method, params, id) {
    if (stream.res.destroyed || stream.res.writableEnded) return;
    if (stream.res.writableLength > 1024 * 1024) { stream.res.destroy(); return; }
    stream.res.write(`${id ? `id: ${id}\n` : ""}event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method, params: scrub(params, stream.token) })}\n\n`);
  }
  function eventId(event) { return Buffer.from(JSON.stringify({ sessionId: event.sessionId, runId: event.runId, seq: event.seq, epoch: event.epoch })).toString("base64url"); }
  function publish(event) {
    const target = `${event.sessionId}:${event.runId}`;
    for (const session of sessions.values()) {
      if (!session.targets.has(target)) continue;
      for (const stream of session.streams) {
        if (!authorized(stream.req, session.kind)) { stream.res.end(); continue; }
        writeEvent(stream, "notifications/message", { level: "info", logger: "run", data: event }, eventId(event));
      }
    }
  }
  function status() {
    const port = getPort();
    const base = `http://127.0.0.1:${port}`;
    return { ...settings, localUrl: `${base}/mcp`, oauthUrl: `${base}/mcp/oauth`,
      lanUrls: settings.allowLan ? network.listenerAddresses().filter((item) => !local(item.address)).map((item) => ({ address: item.address, keyUrl: `http://${item.address}:${port}/mcp`, oauthUrl: `http://${item.address}:${port}/mcp/oauth` })) : [],
      publicKeyUrl: settings.externalBaseUrl ? `${settings.externalBaseUrl}/mcp` : null, publicOAuthUrl: settings.externalBaseUrl ? `${settings.externalBaseUrl}/mcp/oauth` : null,
      ...oauth.status(), error: failure || (writeFailed ? "远控 MCP 凭据写入失败，未保存的操作需在恢复后重新执行。" : null) };
  }
  function originAllowed(req, oauthEndpoint) {
    if (!req.headers.origin || oauthEndpoint || req.headers.authorization) return true;
    const allowed = [`http://127.0.0.1:${getPort()}`, `http://localhost:${getPort()}`, ...network.listenerAddresses().map((item) => `http://${item.address}:${getPort()}`)];
    if (settings.externalBaseUrl) allowed.push(new URL(settings.externalBaseUrl).origin);
    return allowed.includes(req.headers.origin);
  }
  function authenticate(req, res, kind) {
    const principal = authorized(req, kind);
    if (!principal) {
      const challenge = kind === "oauth" && settings.externalBaseUrl ? `Bearer resource_metadata="${oauth.metadataUrl()}", scope="mcp"` : "Bearer";
      if (kind === "oauth" && req.headers.authorization) oauth.record("MCP 认证", 401, "UNAUTHORIZED");
      sendJson(res, 401, { error: "UNAUTHORIZED", message: "请提供有效的 Bearer 凭据" }, { "WWW-Authenticate": challenge });
    }
    return principal;
  }
  async function stream(req, res, session) {
    if (!String(req.headers.accept || "").includes("text/event-stream")) { sendJson(res, 406, { error: "事件通道需要 text/event-stream" }); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.flushHeaders();
    const entry = { req, res, token: bearer(req) };
    session.streams.add(entry);
    req.socket.setTimeout(0);
    res.write(": connected\n\n");
    const timer = setInterval(() => {
      if (!authorized(req, session.kind)) res.end();
      else res.write(": heartbeat\n\n");
    }, 15000);
    timer.unref?.();
    res.on("close", () => { clearInterval(timer); session.streams.delete(entry); });
    let last;
    if (req.headers["last-event-id"]) {
      try { last = JSON.parse(Buffer.from(String(req.headers["last-event-id"]), "base64url").toString("utf8")); }
      catch { writeEvent(entry, "notifications/message", { level: "warning", logger: "run", data: { type: "resync_required", reason: "游标无效，将从订阅位置恢复" } }); }
    }
    for (const target of session.targets.values()) {
      const position = last?.sessionId === target.sessionId && last?.runId === target.runId ? { afterSeq: last.seq, epoch: last.epoch } : target.cursor;
      try {
        const recovered = await events.get({ sessionId: target.sessionId, runId: target.runId, ...position });
        if ((last || recovered.gap || recovered.events.length) && authorized(req, session.kind)) writeEvent(entry, "notifications/message", { level: "info", logger: "run", data: { type: "recovery", ...recovered } }, eventId({ ...target, seq: recovered.cursor.afterSeq, epoch: recovered.cursor.epoch }));
      } catch { writeEvent(entry, "notifications/message", { level: "warning", logger: "run", data: { type: "resync_required", sessionId: target.sessionId, runId: target.runId, reason: "补读失败，请调用 get_run_events" } }); }
    }
  }
  async function handle(req, res, url) {
    if (!owns(url.pathname)) return false;
    applySecurityHeaders(res);
    const route = pathFor(url.pathname);
    const isOAuth = route !== "/mcp";
    const oauthEndpoint = Boolean(oauth.route(url.pathname));
    if (!available(req, isOAuth)) { sendJson(res, settings.enabled ? 403 : 503, { error: "NOT_AVAILABLE", message: "此 MCP 入口未开放" }); return true; }
    if (!originAllowed(req, oauthEndpoint)) { sendJson(res, 403, { error: "INVALID_ORIGIN" }); return true; }
    try {
      await initialize();
      if (await oauth.handle(req, res, url)) return true;
      const kind = isOAuth ? "oauth" : "key";
      const principal = authenticate(req, res, kind);
      if (!principal) return true;
      const sessionId = req.headers["mcp-session-id"];
      let session = typeof sessionId === "string" ? sessions.get(sessionId) : null;
      if (sessionId && (!session || session.actorId !== principal.actorId || session.kind !== kind)) {
        if (isOAuth) oauth.record("恢复 MCP 会话", 404, "SESSION_EXPIRED");
        sendJson(res, 404, { error: "SESSION_EXPIRED", message: "MCP 会话已失效，请重新初始化" });
        return true;
      }
      if (session) session.lastSeen = Date.now();
      if (req.method === "GET") {
        if (!session) sendJson(res, 400, { error: "SESSION_REQUIRED" });
        else await stream(req, res, session);
        return true;
      }
      if (req.method === "DELETE") { if (sessionId) endSession(sessionId); res.writeHead(204); res.end(); return true; }
      if (req.method !== "POST") { sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, { Allow: "POST, GET, DELETE" }); return true; }
      if (!String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) { sendJson(res, 415, { error: "JSON_REQUIRED" }); return true; }
      const body = await readJsonBody(req, { maxBytes: 2 * 1024 * 1024 });
      if (!body.ok) { sendJson(res, body.status, { error: body.code }); if (body.closeConnection) res.once("finish", () => req.socket.destroy()); return true; }
      const rpc = body.value;
      if (["events/list", "events/subscribe", "events/unsubscribe"].includes(rpc?.method)) {
        const method = rpc.method;
        console.info("MCP Events 入口", { method, kind });
        res.once("finish", () => {
          if (res.statusCode >= 400) console.warn("MCP Events HTTP 失败", { method, status: res.statusCode });
        });
      }
      const token = bearer(req);
      const current = authorized(req, kind);
      if (!current) { authenticate(req, res, kind); return true; }
      if (sessionId && sessions.get(sessionId) !== session) { sendJson(res, 404, { error: "SESSION_EXPIRED", message: "MCP 会话已失效，请重新初始化" }); return true; }
      if (rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || (rpc.id !== undefined && typeof rpc.id !== "string" && typeof rpc.id !== "number")) { sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "请求格式无效" } }); return true; }
      if (rpc.method.startsWith("notifications/")) { res.writeHead(202); res.end(); return true; }
      if (rpc.id === undefined) { sendJson(res, 400, { error: "REQUEST_ID_REQUIRED" }); return true; }
      if (isOAuth && (rpc.method === "initialize" || rpc.method === "tools/list")) {
        const stage = rpc.method === "initialize" ? "初始化 MCP" : "获取工具列表";
        res.once("finish", () => oauth.record(stage, res.statusCode, res.statusCode === 400 && !session ? "SESSION_REQUIRED" : undefined));
      }
      const permission = rpc.method === "tools/call" ? tools.permissionFor(rpc.params?.name) : rpc.method.startsWith("events/") ? "read" : undefined;
      const tracked = { actorId: current.actorId, permission, res };
      requests.add(tracked);
      try {
        let result;
        if (rpc.method === "initialize") {
          for (const [id, item] of sessions) if (Date.now() - item.lastSeen > 6 * 3600_000) endSession(id);
          if (sessions.size >= 128) throw fail("BUSY", "MCP 连接过多，请关闭闲置连接");
          const id = randomUUID();
          session = { id, actorId: current.actorId, kind, streams: new Set(), targets: new Map(), lastSeen: Date.now() };
          sessions.set(id, session);
          res.setHeader("Mcp-Session-Id", id);
          result = { protocolVersion: PROTOCOLS.includes(rpc.params?.protocolVersion) ? rpc.params.protocolVersion : PROTOCOLS[0], capabilities: { tools: { listChanged: true }, logging: {} }, serverInfo: { name: "this-is-a-agent-remote", version } };
          if (current.permissions.read) {
            result.capabilities.experimental = { runEvents: { subscribeTool: "subscribe_run", readTool: "get_run_events" } };
            if (kind === "oauth") result.capabilities.events = {};
          }
        } else {
          if (!session) { sendJson(res, 400, { error: "SESSION_REQUIRED" }); return true; }
          switch (rpc.method) {
            case "ping": result = {}; break;
            case "logging/setLevel": result = {}; break;
            case "tools/list": result = { tools: tools.list(current.permissions) }; break;
            case "tools/call": {
              const name = rpc.params?.name;
              const args = rpc.params?.arguments ?? {};
              try {
                const output = await tools.call(name, args, { ...current, authorize: () => authorized(req, kind) });
                if (res.destroyed) return true;
                if (!sessions.has(session.id)) {
                  if (!res.headersSent && !res.destroyed) sendJson(res, 404, { error: "SESSION_EXPIRED", message: "MCP 会话已失效，请重新初始化" });
                  return true;
                }
                const targetId = `${args.sessionId}:${args.runId}`;
                if (name === "subscribe_run" && !session.targets.has(targetId)) session.targets.set(targetId, { sessionId: args.sessionId, runId: args.runId, cursor: output.cursor, release: events.retain(args.sessionId) });
                if (name === "unsubscribe_run") { session.targets.get(targetId)?.release(); session.targets.delete(targetId); }
                const safe = scrub(output, token);
                result = { content: [{ type: "text", text: JSON.stringify(safe) }], structuredContent: typeof safe === "object" && safe !== null && !Array.isArray(safe) ? safe : { result: safe } };
              } catch (error) {
                const safeError = scrub({ code: error.code || "INTERNAL", message: error.message || "操作失败" }, token);
                result = { isError: true, content: [{ type: "text", text: JSON.stringify(safeError) }] };
              }
              break;
            }
            case "events/list": case "events/subscribe": case "events/unsubscribe": {
              if (kind !== "oauth") {
                console.warn("MCP Events 失败", { method: rpc.method, stage: "route", code: -32601 });
                sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "不支持的方法" } }); return true;
              }
              const diagnostic = { method: rpc.method, stage: "params" };
              try {
                result = await completion.handle(rpc.method, rpc.params, current.actorId, () => authorized(req, kind)?.permissions.read === true, diagnostic);
              } catch (error) {
                const known = [-32602, -32015, -32001].includes(error.code);
                if (error.code === -32001) diagnostic.stage = "auth";
                console.warn("MCP Events 失败", { ...diagnostic, code: known ? error.code : -32000 });
                if (!res.destroyed) sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id, error: known
                  ? { code: error.code, message: error.message, ...(error.data && { data: error.data }) }
                  : { code: -32000, message: "无法访问会话或保存订阅" } });
                return true;
              }
              break;
            }
            default: sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "不支持的方法" } }); return true;
          }
        }
        if (!authorized(req, kind)) { if (!res.destroyed) authenticate(req, res, kind); return true; }
        sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result });
      } finally { requests.delete(tracked); }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) sendJson(res, 500, { error: error.code || "INTERNAL", message: "MCP 连接器暂时不可用，请查看设置页状态" });
      else res.destroy();
    }
    return true;
  }
  return {
    initialize, handle, owns, status, store,
    credentialState() {
      if (!settings.enabled) return null;
      if (failure) return "mcpRead";
      if (writeFailed) return "mcpWrite";
      return loaded ? null : "starting";
    },
    async recoverCredentials() {
      if (!running || !settings.enabled) return;
      try {
        await initialize();
        if (writeFailed) await store.checkpoint();
      } catch { /* 读写处已记录故障，保留状态直到下次成功。 */ }
    },
    wantsLan: () => running && settings.enabled && settings.allowLan,
    onDesktopEvent: (event) => events.onDesktopEvent(event),
    onDesktopDisconnected: events.disconnected,
    onTurnEnded: completion.turnEnded,
    async configure(input) {
      const next = normalizeConfig({ ...settings, ...input });
      if (next.oauthEnabled && !next.externalBaseUrl) throw fail("INVALID_PARAMS", "请先填写 OAuth 对外基址");
      await initialize();
      await saveConfig(next);
      await this.applyConfig(next);
    },
    async applyConfig(input) {
      const next = normalizeConfig(input);
      if (JSON.stringify(next) === JSON.stringify(settings)) return;
      if (next.enabled === settings.enabled && next.allowLan === settings.allowLan && next.oauthEnabled === settings.oauthEnabled && next.externalBaseUrl === settings.externalBaseUrl) {
        settings = next;
        oauth.clearClientCache();
        return;
      }
      if (settings.externalBaseUrl !== next.externalBaseUrl) { await initialize(); await store.resetOAuth(); }
      settings = next;
      disconnect();
      oauth.reset();
    },
    async panel(channel, input = {}) {
      await initialize();
      switch (channel) {
        case "mcp.status": case "mcp.refresh": break;
        case "mcp.configure": await this.configure(input); break;
        case "mcp.key.create": await store.createKey(input); break;
        case "mcp.key.update": await store.update("keys", input); break;
        case "mcp.key.revoke": await store.revoke("keys", input.id); break;
        case "mcp.grant.update": await store.update("grants", input); break;
        case "mcp.grant.revoke": await store.revoke("grants", input.id); break;
        default: throw fail("UNSUPPORTED", "不支持的 MCP 管理操作");
      }
      return { ok: true, status: status() };
    },
    async close() { running = false; disconnect(); oauth.reset(); await events.close(); await store.close(); },
    resume() { running = true; },
  };
}
module.exports = { createConnector, normalizeConfig, local, PROTOCOLS };
