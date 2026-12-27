"use strict";
const http = require("node:http");
const https = require("node:https");
const { randomUUID } = require("node:crypto");

const fail = (code, message) => Object.assign(new Error(message), { code });
const transport = url => url.protocol === "https:" ? https : http;
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

class CanvasConnection {
  constructor(profile) {
    this.profile = profile;
    this.origin = new URL(profile.address);
    this.cookies = new Map();
    this.channel = randomUUID();
    this.controller = new AbortController();
    this.sockets = new Set();
    this.canvasLeases = new Map();
    this.requests = new Set();
    this.tools = [];
    this.server = null;
    this.context = null;
    this.rect = null;
    this.token = null;
    this.ticket = null;
  }
  remember(headers) {
    for (const cookie of headers["set-cookie"] || []) {
      const pair = cookie.split(";", 1)[0];
      const at = pair.indexOf("=");
      if (at < 1) continue;
      const name = pair.slice(0, at);
      const maxAge = /;\s*max-age=\s*(-?\d+)/i.exec(cookie);
      const expires = /;\s*expires=([^;]+)/i.exec(cookie)?.[1];
      const expired = maxAge ? Number(maxAge[1]) <= 0 : Boolean(expires && Date.parse(expires) <= Date.now());
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(at + 1));
    }
  }
  cookieHeader() {
    return this.cookies.size ? [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; ") : undefined;
  }
  pageHeaders(extra = {}) {
    const cookie = this.cookieHeader();
    return { host: this.origin.host, origin: this.origin.origin, "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}), ...extra };
  }
  async request(pathname, { method = "GET", body, agent = false, signal } = {}) {
    const url = new URL(pathname, this.origin);
    const headers = agent ? { authorization: `Bearer ${this.token}`, ...(this.ticket ? { "x-canvas-mcp-ticket": this.ticket } : {}) } : this.pageHeaders();
    headers["accept"] = "application/json";
    headers["accept-encoding"] = "identity";
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (payload) { headers["content-type"] = "application/json"; headers["content-length"] = String(payload.length); }
    const timeout = AbortSignal.timeout(120000);
    const combined = AbortSignal.any([this.controller.signal, timeout, ...(signal ? [signal] : [])]);
    return new Promise((resolve, reject) => {
      const req = transport(url).request(url, { method, headers, signal: combined }, res => {
        if (!agent) this.remember(res.headers);
        const chunks = [];
        let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > 64 * 1024 * 1024) { res.destroy(fail("RESPONSE_TOO_LARGE", "画布返回内容超过 64 MiB")); return; }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let value;
          try { value = JSON.parse(text); } catch { value = null; }
          if (res.statusCode >= 300 || !value) {
            const loginRequired = res.headers["x-nas-login-required"] !== undefined || String(res.headers.location || "").includes("/__gateway/login");
            const error = fail(loginRequired ? "NAS_LOGIN_REQUIRED" : `HTTP_${res.statusCode}`, value?.error || (res.statusCode === 404 ? "画布尚未提供插件接入接口，请更新画布服务" : `画布请求失败（HTTP ${res.statusCode}）`));
            error.status = res.statusCode;
            if (value?.code === "INVALID_AGENT_CREDENTIAL") error.code = value.code;
            reject(error);
          } else if (value.success === false) reject(fail(value.code || "CANVAS_ERROR", value.error || "画布操作失败"));
          else resolve(value);
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  }
  async connect(savedToken) {
    let nas = this.profile.kind === "nas";
    if (this.profile.kind === "auto") {
      try { await this.request("/api/agent/instance"); }
      catch (error) { if (error.code === "NAS_LOGIN_REQUIRED" || error.status === 401) nas = true; else throw error; }
    }
    if (nas) {
      if (!this.profile.username || !this.profile.password) throw fail("NAS_LOGIN_REQUIRED", "请输入 NAS 画布账号和密码");
      const login = await this.request("/__gateway/api/login", { method: "POST", body: { username: this.profile.username, password: this.profile.password, remember: true } });
      if (login.data?.role !== "user") throw fail("NAS_ACCOUNT_REQUIRED", "请使用有个人画布空间的账号登录");
    }
    await this.request("/api/agent/browser-session", { method: "POST", body: {} });
    const loadTools = async token => {
      this.ticket = null;
      this.token = token ?? (await this.request("/api/agent/connections", {
        method: "POST", body: { name: "这是一个助手 · 画布插件" },
      })).data?.token;
      if (typeof this.token !== "string" || !this.token) throw fail("INVALID_CONNECTION", "画布没有返回 Agent 连接凭据");
      // 新版 NAS 的持久 Key 自带成员路由；旧网关仍需单独申请票据。
      if (nas && !/^mcp\.[\w-]+\.[\w-]{43}$/.test(this.token)) {
        const response = await this.request("/__gateway/api/mcp-install-ticket", {
          method: "POST", body: { token: this.token },
        }).catch(error => {
          // 网关升级后旧票据路由已移除，只允许用已登录的页面重新取一次现有 Key。
          if (token && error.status === 404) throw fail("LEGACY_TICKET_REMOVED", "画布已升级到持久 Key");
          throw error;
        });
        this.ticket = response.data?.ticket;
        if (typeof this.ticket !== "string") throw fail("INVALID_CONNECTION", "NAS 没有返回账号路由票据");
      }
      return this.request("/api/agent/tools", { agent: true });
    };
    const definitions = await loadTools(savedToken).catch(error => {
      if (!savedToken || (error.code !== "INVALID_AGENT_CREDENTIAL" && error.code !== "LEGACY_TICKET_REMOVED")) throw error;
      return loadTools();
    });
    this.tools = definitions.data?.tools ?? definitions.tools;
    if (!Array.isArray(this.tools) || this.tools.some(tool => typeof tool.name !== "string" || !tool.inputSchema)) {
      throw fail("INVALID_TOOLS", "画布工具清单格式不受支持，请更新画布服务");
    }
    this.profile = { ...this.profile, kind: nas ? "nas" : "local" };
    await this.listen();
  }
  callTool(name, args, signal) {
    return this.request("/api/agent/tools/call", { agent: true, method: "POST", body: { name, arguments: args }, signal });
  }
  listen() {
    this.server = http.createServer((req, res) => this.proxy(req, res));
    this.server.on("connection", socket => this.trackSocket(socket));
    this.server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        this.server.on("error", () => this.close());
        this.localOrigin = `http://127.0.0.1:${this.server.address().port}`;
        this.frameUrl = `${this.localOrigin}/?canvasEmbed=1&embedChannel=${this.channel}`;
        resolve();
      });
    });
  }
  trackSocket(socket) {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }
  proxyHeaders(req, upgrade = false) {
    const headers = { ...req.headers };
    for (const name of HOP_HEADERS) delete headers[name];
    delete headers.authorization;
    delete headers["x-canvas-mcp-ticket"];
    headers.host = this.origin.host;
    if (headers.origin) headers.origin = this.origin.origin;
    headers.referer = `${this.origin.origin}/`;
    headers["sec-fetch-site"] = "same-origin";
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    if (upgrade) { headers.connection = "Upgrade"; headers.upgrade = "websocket"; }
    return headers;
  }
  target(req) {
    if (req.headers.host !== new URL(this.localOrigin).host || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      throw fail("INVALID_REQUEST", "无效的画布页面请求");
    }
    const url = new URL(req.url, this.origin);
    if (url.origin !== this.origin.origin) throw fail("INVALID_REQUEST", "无效的画布页面请求");
    return url;
  }
  proxy(req, res) {
    let url;
    try { url = this.target(req); } catch { res.writeHead(400).end(); return; }
    // 远控代理在连接存活期间持有此响应。退出、换账号或插件卸载都会随本地套接字一起断开。
    if (req.headers["x-pi-canvas-lease"] !== undefined) {
      if (req.headers["x-pi-canvas-lease"] !== this.channel) return res.writeHead(409).end();
      const id = req.headers["x-pi-canvas-id"];
      if (!id) return res.writeHead(400).end();
      this.canvasLeases.set(id, res);
      res.once("close", () => {
        if (this.canvasLeases.get(id) !== res) return;
        this.canvasLeases.delete(id);
        if (this.canvasId !== id) return;
        this.canvasId = undefined;
        this.context = null;
        this.rect = null;
      });
      res.writeHead(200, { "x-pi-canvas-lease": this.channel, "cache-control": "no-store" });
      res.flushHeaders();
      return;
    }
    const upstream = transport(url).request(url, { method: req.method, headers: this.proxyHeaders(req), signal: this.controller.signal }, remote => {
      this.remember(remote.headers);
      const headers = { ...remote.headers };
      for (const name of HOP_HEADERS) delete headers[name];
      delete headers["set-cookie"];
      if (headers.location) {
        try {
          const destination = new URL(headers.location, url);
          if (destination.origin === this.origin.origin) headers.location = `${this.localOrigin}${destination.pathname}${destination.search}${destination.hash}`;
        } catch {}
      }
      res.writeHead(remote.statusCode, headers);
      remote.on("error", () => res.destroy());
      remote.pipe(res);
    });
    this.requests.add(upstream);
    upstream.once("close", () => this.requests.delete(upstream));
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" }).end("画布连接已断开");
      else res.destroy();
    });
    req.on("aborted", () => upstream.destroy());
    res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
  }
  upgrade(req, socket, head) {
    let url;
    try { url = this.target(req); } catch { socket.destroy(); return; }
    const upstream = transport(url).request(url, { headers: this.proxyHeaders(req, true), signal: this.controller.signal });
    this.requests.add(upstream);
    upstream.once("close", () => this.requests.delete(upstream));
    upstream.on("error", () => socket.destroy());
    upstream.on("response", response => { response.resume(); socket.destroy(); });
    upstream.on("upgrade", (response, remote, remoteHead) => {
      this.trackSocket(remote);
      this.remember(response.headers);
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (const [name, value] of Object.entries(response.headers)) {
        if (name === "set-cookie") continue;
        for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) lines.push(`${name}: ${item}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      socket.pipe(remote).pipe(socket);
      socket.once("close", () => remote.destroy());
      remote.once("close", () => socket.destroy());
    });
    socket.once("close", () => upstream.destroy());
    upstream.end();
  }
  close() {
    this.controller.abort();
    for (const request of this.approvals?.values() ?? []) clearTimeout(request.timer);
    this.approvals?.clear();
    for (const request of this.requests) request.destroy();
    for (const socket of this.sockets) socket.destroy();
    this.server?.close();
    this.cookies.clear();
    this.token = null;
    this.ticket = null;
  }
}
module.exports = { CanvasConnection, fail };
