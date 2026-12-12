"use strict";

const { createHash } = require("node:crypto");
const { lookup } = require("node:dns/promises");
const https = require("node:https");
const { HttpsProxyAgent } = require("https-proxy-agent");
const { isIP } = require("node:net");
const { readBody, sendJson, createRateLimiter } = require("../server/http.cjs");
const { fail, secret, digest, equal } = require("./store.cjs");
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const loopback = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

function externalBase(value) {
  if (!value) return "";
  let url;
  try { url = new URL(value); } catch { throw fail("INVALID_PARAMS", "OAuth 对外基址须为完整的 HTTPS 地址"); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url.hostname))) || url.username || url.password || url.search || url.hash) throw fail("INVALID_PARAMS", "OAuth 对外基址须使用 HTTPS，且不能带账号、查询参数或片段");
  return url.href.replace(/\/+$/, "");
}
function validateClient(value) {
  if (!value || !Array.isArray(value.redirect_uris) || !value.redirect_uris.length || value.redirect_uris.length > 16) throw fail("invalid_client_metadata", "需要客户端回调地址");
  for (const uri of value.redirect_uris) {
    let url;
    try { url = new URL(uri); } catch { throw fail("invalid_redirect_uri", "回调地址无效"); }
    if (url.hash || url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url.hostname)))) throw fail("invalid_redirect_uri", "回调地址须为 HTTPS 或本机回调");
  }
  const method = value.token_endpoint_auth_method ?? "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) throw fail("invalid_client_metadata", "不支持的客户端认证方式");
  if (value.grant_types && (!Array.isArray(value.grant_types) || !value.grant_types.includes("authorization_code"))) throw fail("invalid_client_metadata", "客户端需要支持授权码模式");
  if (value.response_types && (!Array.isArray(value.response_types) || !value.response_types.includes("code"))) throw fail("invalid_client_metadata", "客户端需要支持 code 响应类型");
  return { client_name: typeof value.client_name === "string" ? value.client_name.slice(0, 128) : "OAuth 客户端", redirect_uris: value.redirect_uris, token_endpoint_auth_method: method, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
}

// URL 型 client_id 的元数据来自外部网络，固定已解析的公网地址，禁止重定向到本机服务。
function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
  }
  return isIP(address) === 6 && !/^(?:0*:|::|f[cd]|fe[89ab])/i.test(address);
}
async function metadataText(body) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > 65536) throw fail("invalid_client", "客户端元数据过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readMetadata(url, { proxyMode, proxyUrl }) {
  const chatgpt = url.origin === "https://chatgpt.com" && !url.search && /^\/oauth\/[A-Za-z0-9_-]+\/client\.json$/.test(url.pathname);
  const headers = { Accept: "application/json" };
  const signal = AbortSignal.timeout(10000);
  try {
    if (chatgpt && proxyMode === "system") {
      const { net } = require("electron/utility");
      const response = await net.fetch(url.href, { headers, signal, redirect: "error", credentials: "omit", cache: "no-store" });
      if (response.status !== 200) { await response.body?.cancel(); throw fail("invalid_client", `无法读取客户端元数据（HTTP ${response.status}）`); }
      return await metadataText(response.body);
    }
    let options;
    if (chatgpt && proxyMode === "custom") {
      options = { agent: new HttpsProxyAgent(proxyUrl, { timeout: 10000 }) };
    } else {
      const address = await lookup(url.hostname, { family: 4 });
      if (!publicAddress(address.address)) throw fail("invalid_client", "客户端元数据必须位于公网 HTTPS 地址");
      options = { agent: false, lookup: (_host, opts, cb) => opts.all ? cb(null, [address]) : cb(null, address.address, address.family) };
    }
    const response = await new Promise((resolve, reject) => https.get(url, { ...options, headers, signal }, resolve).on("error", reject));
    if (response.statusCode !== 200) { response.destroy(); throw fail("invalid_client", `无法读取客户端元数据（HTTP ${response.statusCode}）`); }
    return await metadataText(response);
  } catch (error) {
    if (signal.aborted) throw fail("invalid_client", "读取客户端元数据超时");
    if (error.code === "invalid_client") throw error;
    throw fail("invalid_client", "无法读取客户端元数据，请检查网络或代理设置");
  }
}

async function fetchClient(id, config) {
  const url = new URL(id);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.pathname === "/") throw fail("invalid_client", "客户端元数据地址无效");
  const text = await readMetadata(url, config);
  const value = JSON.parse(text);
  const methods = value.token_endpoint_auth_methods_supported ?? [value.token_endpoint_auth_method ?? "none"];
  if (value.client_id !== id || !Array.isArray(methods) || !methods.includes("none")) throw fail("invalid_client", "客户端元数据身份或认证方式不匹配");
  return { ...validateClient({ ...value, token_endpoint_auth_method: "none" }), client_id: id };
}

function createOAuth({ store, getConfig, verifyCredentials, active }) {
  const pending = new Map();
  const codes = new Map();
  const clientCache = new Map();
  const loginLimit = createRateLimiter({ windowMs: 60_000, max: 6 });
  const registrationLimit = createRateLimiter({ windowMs: 60_000, max: 20 });
  const paths = new Set(["/oauth/register", "/oauth/authorize", "/oauth/token", "/oauth/revoke"]);
  function base() { return getConfig().externalBaseUrl; }
  function resource() { return `${base()}/mcp/oauth`; }
  function prefix() { return base() ? new URL(base()).pathname.replace(/\/$/, "") : ""; }
  function route(path) {
    const root = prefix();
    if (path === `/.well-known/oauth-protected-resource${root}/mcp/oauth` || path === "/.well-known/oauth-protected-resource") return "resource";
    if (path === `/.well-known/oauth-authorization-server${root}` || path === `${root}/.well-known/oauth-authorization-server` || path === `${root}/.well-known/openid-configuration`) return "server";
    const normalized = root && path.startsWith(`${root}/`) ? path.slice(root.length) : path;
    return paths.has(normalized) ? normalized : null;
  }
  async function client(id) {
    const registered = store.client(id);
    if (registered) return registered;
    if (typeof id !== "string" || !id.startsWith("https://")) throw fail("invalid_client", "客户端未注册");
    const cached = clientCache.get(id);
    if (cached && cached.until > Date.now()) return cached.value;
    const config = getConfig();
    const value = await fetchClient(id, config);
    if (config !== getConfig()) return value;
    if (clientCache.size > 128) clientCache.delete(clientCache.keys().next().value);
    clientCache.set(id, { value, until: Date.now() + 300_000 });
    return value;
  }
  function requireActive() {
    if (!active()) throw fail("temporarily_unavailable", "OAuth 连接器已关闭");
  }
  async function body(req) {
    const result = await readBody(req, { maxBytes: 65536 });
    if (!result.ok) throw fail("invalid_request", result.message);
    const type = String(req.headers["content-type"] || "").split(";")[0];
    if (type === "application/json") {
      const parsed = JSON.parse(result.buffer.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw fail("invalid_request", "请求体无效");
      return parsed;
    }
    if (type !== "application/x-www-form-urlencoded") throw fail("invalid_request", "请求体须为表单或 JSON");
    return Object.fromEntries(new URLSearchParams(result.buffer.toString("utf8")));
  }
  async function authenticateClient(req, input) {
    let id = input.client_id, supplied = input.client_secret, method = supplied ? "client_secret_post" : "none";
    if (req.headers.authorization?.startsWith("Basic ")) {
      const text = Buffer.from(req.headers.authorization.slice(6), "base64").toString("utf8");
      const separator = text.indexOf(":");
      if (separator < 0) throw fail("invalid_client", "客户端认证失败");
      id = decodeURIComponent(text.slice(0, separator)); supplied = decodeURIComponent(text.slice(separator + 1)); method = "client_secret_basic";
    }
    const found = await client(id);
    if (found.token_endpoint_auth_method !== method || (method !== "none" && !equal(found.client_secret, supplied))) throw fail("invalid_client", "客户端认证失败");
    return found;
  }
  function redirect(req, res, target, values) {
    const url = new URL(target);
    for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    res.setHeader("Cache-Control", "no-store");
    if (!req.headers.accept?.includes("text/html")) {
      res.writeHead(302, { Location: url.href });
      res.end();
      return;
    }
    // 先结束登录表单的 POST，再由新文档导航，避免 form-action 拦截回调的后续跳转。
    const href = escape(url.href);
    const title = values.error ? "已取消授权" : "已同意授权";
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="refresh" content="0;url=${href}"><title>${title} · 这是一个助手</title>
      <style>body{font:16px/1.6 system-ui;color:#1d2527;background:#f5f6f7;text-align:center;padding:12vh 20px}a{color:#146b56}</style></head>
      <body><main><h1>${title}</h1><p>正在返回 ${escape(url.origin)}…</p>
      <a href="${href}" rel="noreferrer">未自动跳转？点击继续</a></main></body></html>`);
  }
  function form(res, ticket, item, message = "") {
    const cookiePath = `${prefix()}/oauth/authorize`;
    const redirectOrigin = new URL(item.redirectUri).origin;
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Set-Cookie", `mcp_authorize=${ticket}; HttpOnly; SameSite=Lax; Path=${cookiePath}; Max-Age=600${base().startsWith("https:") ? "; Secure" : ""}`);
    res.setHeader("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权连接 · 这是一个助手</title><style>body{font:16px system-ui;background:#f5f6f7;color:#1d2527;margin:0;padding:8vh 24px}main{max-width:400px;margin:auto;background:white;border:1px solid #dce2e2;border-radius:20px;padding:32px}h1{font-size:24px}label{display:block;margin:18px 0 6px}input{box-sizing:border-box;width:100%;font:inherit;padding:12px;border:1px solid #cbd3d2;border-radius:8px}button{font:inherit;padding:11px 18px;margin:20px 8px 0 0;border:0;border-radius:8px;cursor:pointer}button[value=allow]{background:#146b56;color:white}.hint{font-size:13px;color:#586762;line-height:1.6}.error{color:#b32929}</style><main><p class="hint">这是一个助手 · MCP 连接器</p><h1>允许 ${escape(item.client.client_name)} 连接？</h1><p class="hint">首次授权仅开启「可读」。之后可在电脑的 MCP 连接器管理页分别调整可读、收发消息、编辑和终端权限，也可撤销授权。</p><p class="hint">返回地址：${escape(redirectOrigin)}</p><p class="error">${escape(message)}</p><form method="post" action="${escape(`${prefix()}/oauth/authorize`)}"><input type="hidden" name="ticket" value="${escape(ticket)}"><label for="username">远控账号</label><input id="username" name="username" autocomplete="username" required><label for="password">远控密码</label><input id="password" name="password" type="password" autocomplete="current-password" required><button name="decision" value="allow">授权连接</button><button name="decision" value="deny" formnovalidate>取消</button></form></main></html>`);
  }
  function prune() {
    for (const collection of [pending, codes]) for (const [key, value] of collection) if (value.until <= Date.now()) collection.delete(key);
  }
  // 只接收内部步骤名、状态码和协议错误码，不保留请求内容。
  const diagnostics = [];
  function record(stage, status, error) {
    diagnostics.unshift({ at: Date.now(), stage, status, error });
    if (diagnostics.length > 20) diagnostics.pop();
  }
  return {
    route,
    record,
    status() {
      prune();
      const waiting = new Set(Array.from(codes.values(), item => item.grantId));
      const { keys, grants } = store.list();
      for (const grant of grants) {
        if (waiting.has(grant.id)) grant.phase = "pending";
        else if (!store.eventGrant(grant.id)) grant.phase = "expired";
        else grant.phase = grant.lastUsedAt ? "connected" : "issued";
      }
      return { keys, grants, oauthDiagnostics: diagnostics.slice() };
    },
    resource,
    metadataUrl: () => `${new URL(base()).origin}/.well-known/oauth-protected-resource${prefix()}/mcp/oauth`,
    clearClientCache: () => clientCache.clear(),
    reset: () => { pending.clear(); codes.clear(); clientCache.clear(); diagnostics.length = 0; },
    async handle(req, res, url) {
      const endpoint = route(url.pathname);
      if (!endpoint) return false;
      let stage = { resource: "发现 MCP 资源", server: "发现授权服务", "/oauth/register": "注册客户端",
        "/oauth/authorize": req.method === "GET" ? "打开授权页" : "提交授权",
        "/oauth/token": "交换令牌", "/oauth/revoke": "撤销令牌" }[endpoint];
      let problem;
      try {
        requireActive();
        prune();
        if (endpoint === "resource" || endpoint === "server") {
          if (req.method !== "GET") throw fail("invalid_request", "发现接口只接受 GET");
          sendJson(res, 200, endpoint === "resource" ? { resource: resource(), authorization_servers: [base()], scopes_supported: ["mcp"], bearer_methods_supported: ["header"], resource_name: "这是一个助手" } : {
            issuer: base(), authorization_endpoint: `${base()}/oauth/authorize`, token_endpoint: `${base()}/oauth/token`, registration_endpoint: `${base()}/oauth/register`, revocation_endpoint: `${base()}/oauth/revoke`,
            response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], scopes_supported: ["mcp"], token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"], client_id_metadata_document_supported: true,
          });
          return true;
        }
        if (endpoint === "/oauth/authorize" && req.method === "GET") {
          const input = Object.fromEntries(url.searchParams);
          const found = await client(input.client_id);
          requireActive();
          if (!found.redirect_uris.includes(input.redirect_uri)) throw fail("invalid_request", "回调地址与客户端注册信息不一致");
          if (input.response_type !== "code" || input.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}=?$/.test(input.code_challenge || "")) throw fail("invalid_request", "授权需要授权码和 PKCE S256");
          if (input.resource !== undefined && input.resource !== resource()) throw fail("invalid_target", "资源地址与 OAuth 入口不一致");
          if (input.scope && input.scope.split(/\s+/).some((scope) => !["mcp", "openid", "offline_access"].includes(scope))) throw fail("invalid_scope", "不支持的授权范围");
          if (pending.size >= 256) throw fail("temporarily_unavailable", "待授权请求过多，请稍后重试");
          const ticket = secret("");
          const item = { client: found, redirectUri: input.redirect_uri, resource: input.resource ?? resource(), state: input.state, challenge: input.code_challenge.replace(/=+$/, ""), until: Date.now() + 600_000 };
          pending.set(ticket, item);
          form(res, ticket, item);
          return true;
        }
        if (req.method !== "POST") throw fail("invalid_request", "此接口只接受 POST");
        const input = await body(req);
        requireActive();
        if (endpoint === "/oauth/register") {
          if (!registrationLimit.take(req.socket.remoteAddress)) throw fail("temporarily_unavailable", "注册请求过多，请稍后重试");
          const registered = await store.registerClient(validateClient(input));
          requireActive();
          sendJson(res, 201, registered);
        } else if (endpoint === "/oauth/authorize") {
          const item = pending.get(input.ticket);
          const cookie = String(req.headers.cookie || "").split(/;\s*/).find((part) => part.startsWith("mcp_authorize="))?.slice(14);
          if (!item || item.until <= Date.now() || !equal(cookie, input.ticket)) throw fail("invalid_request", "授权页面已过期，请重新连接");
          if (input.decision === "deny") {
            stage = "取消授权";
            pending.delete(input.ticket);
            redirect(req, res, item.redirectUri, { error: "access_denied", state: item.state });
            return true;
          }
          if (input.decision !== "allow") throw fail("invalid_request", "请选择授权或取消");
          if (!loginLimit.take(`${req.socket.remoteAddress}:${String(input.username || "").slice(0, 64)}`)) throw fail("temporarily_unavailable", "登录尝试过多，请稍后再试");
          const verified = await verifyCredentials(input.username, input.password);
          requireActive();
          if (!verified) { stage = "登录未通过"; form(res, input.ticket, item, "账号或密码不正确"); return true; }
          if (pending.get(input.ticket) !== item) throw fail("invalid_request", "授权请求已处理");
          pending.delete(input.ticket);
          const grant = await store.grant(item.client);
          const code = secret("");
          codes.set(digest(code), { ...item, grantId: grant.id, until: Date.now() + 60_000 });
          stage = "返回授权码，等待换码";
          redirect(req, res, item.redirectUri, { code, state: item.state, iss: base() });
        } else {
          if (endpoint === "/oauth/token" && input.grant_type === "refresh_token") stage = "刷新令牌";
          const found = await authenticateClient(req, input);
          requireActive();
          if (endpoint === "/oauth/revoke") {
            if (typeof input.token !== "string") throw fail("invalid_request", "缺少令牌");
            await store.revokeToken(input.token, found.client_id);
            sendJson(res, 200, {});
          } else if (input.grant_type === "authorization_code") {
            const hash = typeof input.code === "string" ? digest(input.code) : "";
            const item = codes.get(hash);
            const verifier = input.code_verifier;
            if (!item || item.until <= Date.now() || item.client.client_id !== found.client_id || item.redirectUri !== input.redirect_uri || (input.resource !== undefined && item.resource !== input.resource) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier || "") || !equal(item.challenge, createHash("sha256").update(verifier).digest("base64url"))) throw fail("invalid_grant", "授权码、回调或 PKCE 校验失败");
            codes.delete(hash);
            const tokens = await store.issue(item.grantId, found.client_id, item.resource);
            requireActive();
            sendJson(res, 200, tokens);
          } else if (input.grant_type === "refresh_token") {
            const previous = typeof input.refresh_token === "string" && store.refresh(input.refresh_token);
            if (!previous || previous.clientId !== found.client_id || (input.resource !== undefined && previous.resource !== input.resource) || previous.resource !== resource()) throw fail("invalid_grant", "刷新令牌或资源地址无效");
            const tokens = await store.issue(previous.grantId, found.client_id, previous.resource, previous.hash);
            requireActive();
            sendJson(res, 200, tokens);
          } else throw fail("unsupported_grant_type", "只支持授权码与刷新令牌");
        }
      } catch (error) {
        const supported = new Set(["invalid_request", "invalid_client", "invalid_client_metadata", "invalid_redirect_uri", "invalid_grant", "invalid_target", "invalid_scope", "unsupported_grant_type", "temporarily_unavailable"]);
        const code = supported.has(error.code) ? error.code : "server_error";
        problem = code;
        sendJson(res, code === "invalid_client" ? 401 : code === "server_error" ? 500 : 400, { error: code, error_description: code === "server_error" ? "授权服务暂时不可用" : error.message });
      } finally {
        record(stage, res.statusCode, problem);
      }
      return true;
    },
  };
}
module.exports = { createOAuth, externalBase, validateClient };
