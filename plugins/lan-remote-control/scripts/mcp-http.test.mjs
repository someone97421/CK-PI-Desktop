import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createConnector } = require("../mcp/index.cjs");
const { createStore, digest } = require("../mcp/store.cjs");
const { createRemoteServer } = require("../server/index.cjs");
const account = { username: "operator", password: "mcp-test-password" };
const protocolVersion = "2025-06-18";
const keyPath = "/mcp";
const oauthPath = "/mcp/oauth";
const redirectUri = "http://127.0.0.1:32101/callback";
const sendPrompt = { name: "send_prompt", arguments: { sessionId: "desktop-a", prompt: "测试", idempotencyKey: "test-prompt" } };
const sendQueueItemNow = { name: "send_queue_item_now", arguments: { sessionId: "desktop-a", queueItemId: "queue:q1", runId: "run-a" } };
const subscribedA = { sessionId: "desktop-a", runId: "run-a" };
const subscribedB = { sessionId: "desktop-b", runId: "run-b" };

// 仅用于测试的内存密文存储，跨实例复用，未接入系统凭据存储。
function memoryCredentials() {
  const key = randomBytes(32);
  let record;
  return {
    read() {
      if (!record) return null;
      const decipher = createDecipheriv("aes-256-gcm", key, record.nonce);
      decipher.setAuthTag(record.tag);
      return Buffer.concat([decipher.update(record.ciphertext), decipher.final()]).toString("utf8");
    },
    write(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      record = { nonce, ciphertext, tag: cipher.getAuthTag() };
    },
  };
}

async function fixture(context, { remoteAccess = false, sendWebhook } = {}) {
  assert.ok(process.env.PI_SCRATCH_DIR, "PI_SCRATCH_DIR 必须设置");
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "lan-mcp-http-test-"));
  const rendererDir = join(dataDir, "renderer");
  const credentials = memoryCredentials();
  const invocations = [];
  let config;
  let server;
  let connector;
  let toolOutput = { status: "accepted", runId: "run-a" };
  const desktop = {
    async invoke(input) { invocations.push(input); return toolOutput; },
    async subscribe({ sessionId }) {
      return { subscriptionId: `sub-${sessionId}`, snapshot: { queuedTurns: [], items: [], activeItems: [], pendingInputs: [], pendingApprovals: [] } };
    },
    async unsubscribe() {},
  };
  async function stop() {
    try { await connector?.close(); } finally { await server?.stop(); }
  }
  context.after(async () => {
    try { await stop(); } finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  await mkdir(rendererDir);
  await writeFile(join(rendererDir, "index.html"), "<!doctype html><title>MCP 回归</title>");
  async function start(port = 0) {
    connector = createConnector({
      desktop, config, credentials, sendWebhook,
      getDataPath: () => dataDir,
      getPort: () => server.getStatus().port,
      verifyCredentials: (username, password) => server.verifyCredentials(username, password),
      saveConfig: async (next) => { config = structuredClone(next); },
    });
    if (config?.enabled) await connector.initialize();
    server = createRemoteServer({ dataDir, rendererDir, mcp: connector, ipcInvoke: () => "网页远控仍可用" });
    await server.setPassword(account.password, account.username);
    await server.start({ port, remoteAccess });
  }
  await start();
  const root = () => `http://127.0.0.1:${server.getStatus().port}`;
  return {
    root, invocations,
    turnEnded: payload => connector.onTurnEnded(payload),
    setToolOutput(value) { toolOutput = value; },
    panel: (channel, input) => connector.panel(channel, input),
    listener: () => server.getStatus(),
    async restart() {
      const port = server.getStatus().port;
      await stop();
      await start(port);
    },
    listen: (options) => server.start(options),
    event(target, kind, event) {
      connector.onDesktopEvent({
        kind, at: "2026-06-01T12:00:00.000Z", sessionId: target.sessionId, subscriptionId: `sub-${target.sessionId}`,
        payload: { ...event, sessionId: target.sessionId, turnId: target.runId, ts: Date.now() },
      });
    },
  };
}

function http(root, route, { body, headers, method = body === undefined ? "GET" : "POST", signal = AbortSignal.timeout(4000) } = {}) {
  return fetch(`${root}${route}`, {
    method, signal, redirect: "manual",
    headers: { ...(body === undefined || body instanceof URLSearchParams ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined || body instanceof URLSearchParams ? body : JSON.stringify(body),
  });
}

function mcpHeaders(token, sessionId) {
  return { ...(token && { Authorization: `Bearer ${token}` }), ...(sessionId && { "Mcp-Session-Id": sessionId, "Mcp-Protocol-Version": protocolVersion }) };
}

async function rpc(root, token, method, { sessionId, params, path = keyPath, id = 1, status = 200 } = {}) {
  const response = await http(root, path, {
    headers: { Accept: "application/json, text/event-stream", ...mcpHeaders(token, sessionId) },
    body: { jsonrpc: "2.0", method, id, params },
  });
  const raw = await response.text();
  assert.equal(response.status, status, raw);
  if (token) assert.ok(!raw.includes(token), "MCP 响应泄露了当前凭据");
  return { body: JSON.parse(raw), raw, sessionId: response.headers.get("Mcp-Session-Id"), headers: response.headers };
}

async function initialize(root, token, path = keyPath) {
  const result = await rpc(root, token, "initialize", { path, params: { protocolVersion, capabilities: {}, clientInfo: { name: "HTTP 回归", version: "1" } } });
  assert.ok(result.sessionId);
  assert.equal(result.body.result.protocolVersion, protocolVersion);
  assert.deepEqual(result.body.result.capabilities.events, path === keyPath ? undefined : {});
  const response = await http(root, path, {
    headers: mcpHeaders(token, result.sessionId), body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.equal(response.status, 202);
  return result.sessionId;
}

async function listTools(root, token, sessionId, path) {
  const { body } = await rpc(root, token, "tools/list", { sessionId, path });
  return body.result.tools.map(({ name }) => name);
}

async function assertReadOnly(root, token, sessionId, path) {
  const tools = await listTools(root, token, sessionId, path);
  assert.ok(tools.includes("list_projects"));
  assert.ok(tools.includes("subscribe_run"));
  for (const name of ["send_prompt", "send_queue_item_now", "create_session", "abort_run", "rename_session"]) assert.ok(!tools.includes(name), name);
  for (const params of [sendPrompt, sendQueueItemNow]) {
    const denied = await rpc(root, token, "tools/call", { sessionId, params, path });
    assert.equal(denied.body.result.isError, true);
    assert.equal(JSON.parse(denied.body.result.content[0].text).code, "FORBIDDEN");
  }
}

const readOnly = { read: true, messages: false, edit: false, terminal: false };

test("旧 Key 和 OAuth 按记录迁移并保留原令牌，单项修改在重载后不串权", async () => {
  const memory = memoryCredentials();
  const levels = ["read", "write"];
  const legacy = {
    version: 1, clients: [],
    keys: levels.map(permission => ({ id: `key-${permission}`, hash: digest(`key-${permission}`), permission })),
    grants: levels.map(permission => ({ id: `grant-${permission}`, permission })),
    tokens: levels.map(level => ({ type: "access", grantId: `grant-${level}`, hash: digest(`token-${level}`), expiresAt: Date.now() + 3600000 })),
    eventSubscriptions: [{ owner: "grant-read", id: "sub-1" }],
  };
  memory.write(JSON.stringify(legacy));
  const store = createStore(memory);
  await store.load();
  for (const level of levels) {
    const expected = { ...readOnly, messages: level === "write" };
    assert.deepEqual(store.authorize("key", `key-${level}`).permissions, expected);
    assert.deepEqual(store.authorize("oauth", `token-${level}`).permissions, expected);
  }
  await store.update("keys", { id: "key-read", permissions: { read: false, terminal: true } });
  await store.close();
  const saved = JSON.parse(memory.read());
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.tokens, legacy.tokens);
  assert.deepEqual(saved.eventSubscriptions, legacy.eventSubscriptions);
  const reloaded = createStore(memory);
  await reloaded.load();
  assert.deepEqual(reloaded.authorize("key", "key-read").permissions, { ...readOnly, read: false, terminal: true });
  assert.deepEqual(reloaded.authorize("key", "key-write").permissions, { ...readOnly, messages: true });
  assert.deepEqual(reloaded.authorize("oauth", "token-read").permissions, readOnly);
  await reloaded.close();
});

async function createKey(fx, name = "回归测试 Key") {
  const { status } = await fx.panel("mcp.key.create", { name, permissions: { messages: true, edit: true, terminal: true } });
  const key = status.keys.find((key) => key.name === name);
  assert.ok(key);
  assert.deepEqual(key.permissions, readOnly);
  assert.equal(typeof key.key, "string");
  return key;
}

async function webToken(root) {
  const response = await http(root, "/api/login", { body: { ...account, name: "网页测试设备" } });
  assert.equal(response.status, 200);
  return (await response.json()).result.token;
}

async function assertWebAccess(root, token, status = 200) {
  const response = await http(root, "/api/ipc", { headers: mcpHeaders(token), body: { channel: "settings:get", args: [] } });
  assert.equal(response.status, status);
  const value = await response.json();
  if (status === 200) assert.equal(value, "网页远控仍可用");
  else assert.equal(value.error.code, status === 401 ? "UNAUTHORIZED" : "REMOTE_DISABLED");
}

async function oauthForm(root, url, values, headers) {
  return http(root, new URL(url).pathname, { body: new URLSearchParams(values), headers });
}

async function assertOAuthError(response, error) {
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, error);
}

async function oauthClient(fx, callbackUri = redirectUri) {
  const root = fx.root();
  const base = `${root}/connector`;
  await fx.panel("mcp.configure", { enabled: true, oauthEnabled: true, externalBaseUrl: base });
  const resource = `${base}/mcp/oauth`;
  const { headers } = await rpc(root, undefined, "initialize", { path: oauthPath, status: 401 });
  const metadata = headers.get("WWW-Authenticate");
  assert.ok(metadata.includes('scope="mcp"'));
  const metadataUrl = new URL(/resource_metadata="([^"]+)"/.exec(metadata)[1]);
  assert.equal(metadataUrl.origin, root);
  const discovery = await http(root, metadataUrl.pathname);
  assert.equal(discovery.status, 200);
  const protectedResource = await discovery.json();
  assert.equal(protectedResource.resource, resource);
  assert.deepEqual(protectedResource.scopes_supported, ["mcp"]);
  assert.deepEqual(protectedResource.authorization_servers, [base]);
  const serverMetadata = await http(root, `/.well-known/oauth-authorization-server${new URL(base).pathname}`);
  assert.equal(serverMetadata.status, 200);
  const endpoints = await serverMetadata.json();
  assert.equal(endpoints.issuer, base);
  assert.ok(endpoints.code_challenge_methods_supported.includes("S256"));
  const registered = await http(root, new URL(endpoints.registration_endpoint).pathname, {
    body: { client_name: "HTTP 回归客户端", redirect_uris: [callbackUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.ok(client.client_id);
  assert.equal(client.token_endpoint_auth_method, "none");
  return { ...endpoints, client_id: client.client_id, scope: "mcp", resource, path: new URL(resource).pathname };
}

async function authorize(root, client, { checkErrors = false } = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const { client_id, scope, resource } = client;
  const url = new URL(client.authorization_endpoint);
  url.search = new URLSearchParams({ client_id, scope, resource, state, redirect_uri: redirectUri, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  if (checkErrors) {
    const invalidScope = new URL(url);
    invalidScope.searchParams.set("scope", "mcp unexpected");
    await assertOAuthError(await http(root, invalidScope.pathname + invalidScope.search), "invalid_scope");
  }
  const form = await http(root, url.pathname + url.search);
  assert.equal(form.status, 200);
  const setCookie = form.headers.get("Set-Cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.ok(setCookie.includes(`Path=${url.pathname}`));
  const cookie = setCookie.split(";", 1)[0];
  const html = await form.text();
  const ticket = /name="ticket" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(ticket);
  assert.equal(cookie, `mcp_authorize=${ticket}`);
  const credentials = { ...account, ticket, decision: "allow" };
  if (checkErrors) {
    await assertOAuthError(await oauthForm(root, url, credentials), "invalid_request");
    const wrongPassword = await oauthForm(root, url, { ...credentials, password: "incorrect" }, { Cookie: cookie });
    assert.equal(wrongPassword.status, 200);
    assert.match(await wrongPassword.text(), /账号或密码不正确/);
  }
  const approval = await oauthForm(root, url, credentials, { Cookie: cookie });
  assert.equal(approval.status, 302);
  const callback = new URL(approval.headers.get("Location"));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("state"), state);
  assert.equal(callback.searchParams.get("iss"), client.issuer);
  const code = callback.searchParams.get("code");
  assert.ok(code);
  const exchange = { grant_type: "authorization_code", client_id, code, redirect_uri: redirectUri, code_verifier: verifier, scope, resource };
  if (checkErrors) {
    await assertOAuthError(await oauthForm(root, client.token_endpoint, { ...exchange, code_verifier: "X".repeat(43) }), "invalid_grant");
    await assertOAuthError(await oauthForm(root, client.token_endpoint, { ...exchange, resource: `${root}/mcp` }), "invalid_grant");
  }
  const token = await oauthForm(root, client.token_endpoint, exchange);
  const result = await token.json();
  assert.equal(token.status, 200, JSON.stringify(result));
  assert.equal(result.scope, "mcp");
  assert.equal(result.token_type, "Bearer");
  assert.ok(result.access_token && result.refresh_token);
  if (checkErrors) await assertOAuthError(await oauthForm(root, client.token_endpoint, exchange), "invalid_grant");
  return result;
}

function refresh(root, client, refresh_token, resource = client.resource) {
  return oauthForm(root, client.token_endpoint, { grant_type: "refresh_token", client_id: client.client_id, scope: client.scope, resource, refresh_token });
}

async function* parseSse(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = /^data: (.+)$/m.exec(raw)?.[1];
      if (data) yield { raw, id: /^id: (.+)$/m.exec(raw)?.[1], message: JSON.parse(data) };
    }
  }
  assert.equal(buffer, "", "SSE 关闭时残留不完整事件");
}

async function openStream(context, root, token, sessionId, { path = keyPath, lastEventId } = {}) {
  const controller = new AbortController();
  context.after(() => controller.abort());
  const response = await http(root, path, {
    signal: AbortSignal.any([controller.signal, context.signal]),
    headers: { ...mcpHeaders(token, sessionId), Accept: "text/event-stream", ...(lastEventId && { "Last-Event-ID": lastEventId }) },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
  const events = parseSse(response.body);
  return { events, disconnect: () => controller.abort() };
}

async function readEvent({ events }) {
  const { done, value } = await events.next();
  assert.equal(done, false, "事件流提前关闭");
  assert.equal(value.message.method, "notifications/message");
  return { ...value, data: value.message.params.data };
}

const timeout = { timeout: 8000 };

test("Key 默认只读，改权立即作用于原会话，撤销后断连，网页继续可用", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  assert.equal((await fx.panel("mcp.status")).status.enabled, false);
  const web = await webToken(root);
  const key = await createKey(fx);
  const otherKey = await createKey(fx, "另一把 Key");
  for (const path of [keyPath, oauthPath]) await rpc(root, key.key, "initialize", { path, status: 503 });
  await assertWebAccess(root, web);
  await fx.panel("mcp.configure", { enabled: true });
  await rpc(root, web, "initialize", { status: 401 });
  await assertWebAccess(root, key.key, 401);
  const readSession = await initialize(root, key.key);
  await assertReadOnly(root, key.key, readSession);
  assert.equal(fx.invocations.length, 0);
  await fx.panel("mcp.key.update", { id: key.id, permissions: { messages: true } });
  const writeSession = readSession;
  const writeTools = await listTools(root, key.key, writeSession);
  for (const name of ["send_prompt", "send_queue_item_now"]) assert.ok(writeTools.includes(name), name);
  fx.setToolOutput({ status: "accepted", runId: "run-a", echoed: `${key.key} ${otherKey.key}` });
  const sent = await rpc(root, key.key, "tools/call", { sessionId: writeSession, params: sendPrompt });
  assert.equal(sent.body.result.structuredContent.status, "accepted");
  assert.equal(JSON.parse(sent.body.result.content[0].text).runId, "run-a");
  assert.ok(!sent.raw.includes(otherKey.key), "工具结果泄露另一把 Key");
  assert.deepEqual(fx.invocations, [{ operation: "connector/call", args: [sendPrompt.name, sendPrompt.arguments, key.id] }]);
  const steered = await rpc(root, key.key, "tools/call", { sessionId: writeSession, params: sendQueueItemNow });
  assert.equal(steered.body.result.structuredContent.status, "accepted");
  assert.deepEqual(fx.invocations.at(-1), { operation: "connector/call", args: [sendQueueItemNow.name, sendQueueItemNow.arguments, key.id] });
  await fx.panel("mcp.key.update", { id: key.id, permissions: { messages: false } });
  const downgraded = writeSession;
  await assertReadOnly(root, key.key, downgraded);
  const stream = await openStream(context, root, key.key, downgraded);
  await fx.panel("mcp.key.revoke", { id: key.id });
  assert.equal((await stream.events.next()).done, true);
  await rpc(root, key.key, "tools/call", { sessionId: downgraded, params: sendPrompt, status: 401 });
  assert.equal(fx.invocations.length, 2);
  const otherSession = await initialize(root, otherKey.key);
  await fx.panel("mcp.configure", { enabled: false });
  assert.equal(fx.root(), root);
  await rpc(root, otherKey.key, "tools/list", { sessionId: otherSession, status: 503 });
  await assertWebAccess(root, web);
});

test("浏览器授权结束表单后独立导航，保留 Google 回调参数且诊断不包含凭据", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  const callback = "https://oauth-redirect.googleusercontent.com/r/example?source=web";
  const client = await oauthClient(fx, callback);
  const metadata = await http(root, "/connector/.well-known/oauth-authorization-server");
  assert.equal((await metadata.json()).issuer, client.issuer);
  const status = async () => (await fx.panel("mcp.status")).status;
  const verifier = randomBytes(32).toString("base64url");
  const state = 'private+state&"<test>';
  const url = new URL(client.authorization_endpoint);
  url.search = new URLSearchParams({ client_id: client.client_id, resource: client.resource, state,
    redirect_uri: callback, response_type: "code", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  async function submit(decision) {
    const form = await http(root, url.pathname + url.search);
    const cookie = form.headers.get("Set-Cookie").split(";", 1)[0];
    const ticket = /name="ticket" value="([^"]+)"/.exec(await form.text())[1];
    const response = await oauthForm(root, url, { ...account, ticket, decision }, { Cookie: cookie, Accept: "text/html,application/xhtml+xml" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Location"), null);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
    const page = await response.text();
    assert.doesNotMatch(page, /<script|<form|<test>/i);
    assert.ok(!page.includes(ticket) && !page.includes(account.password));
    const target = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(page)[1];
    assert.equal(/<a href="([^"]+)"/.exec(page)[1], target);
    const result = new URL(target.replaceAll("&amp;", "&"));
    assert.equal(result.origin + result.pathname, new URL(callback).origin + new URL(callback).pathname);
    assert.equal(result.searchParams.get("source"), "web");
    assert.equal(result.searchParams.get("state"), state);
    return result.searchParams;
  }
  const denied = await submit("deny");
  assert.equal(denied.get("error"), "access_denied");
  assert.equal(denied.has("code"), false);
  assert.equal((await status()).grants.length, 0);
  const approved = await submit("allow");
  const code = approved.get("code");
  assert.ok(code);
  assert.equal((await status()).grants[0].phase, "pending");
  const exchange = { grant_type: "authorization_code", client_id: client.client_id, code, redirect_uri: callback, code_verifier: verifier };
  await assertOAuthError(await oauthForm(root, client.token_endpoint, { ...exchange, code_verifier: "incorrect" }), "invalid_grant");
  const response = await oauthForm(root, client.token_endpoint, exchange);
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.equal((await status()).grants[0].phase, "issued");
  const session = await initialize(root, tokens.access_token, client.path);
  await listTools(root, tokens.access_token, session, client.path);
  const { grants, oauthDiagnostics } = await status();
  assert.equal(grants[0].phase, "connected");
  assert.equal(oauthDiagnostics[0].stage, "获取工具列表");
  assert.ok(oauthDiagnostics.some(item => item.status === 400 && item.error === "invalid_grant"));
  for (const value of [state, encodeURIComponent(state), callback, verifier, code, tokens.access_token, tokens.refresh_token, account.password]) {
    assert.ok(!JSON.stringify(oauthDiagnostics).includes(value));
  }
  await submit("allow");
  const later = Date.now() + 61_000;
  context.mock.method(Date, "now", () => later);
  assert.deepEqual((await status()).grants.map(grant => grant.phase), ["connected", "expired"]);
});

test("OAuth 用远控账号授权，检查 PKCE 和资源，刷新重放废弃授权令牌，撤销立即关闭流", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  const client = await oauthClient(fx);
  const key = await createKey(fx);
  const first = await authorize(root, client, { checkErrors: true });
  const sessionId = await initialize(root, first.access_token, client.path);
  await assertReadOnly(root, first.access_token, sessionId, client.path);
  assert.equal(fx.invocations.length, 0);
  const grant = (await fx.panel("mcp.status")).status.grants[0];
  await fx.panel("mcp.grant.update", { id: grant.id, permissions: { messages: true } });
  const writable = sessionId;
  const writeTools = await listTools(root, first.access_token, writable, client.path);
  for (const name of ["send_prompt", "send_queue_item_now"]) assert.ok(writeTools.includes(name), name);
  const accepted = await rpc(root, first.access_token, "tools/call", { sessionId: writable, path: client.path, params: sendPrompt });
  assert.equal(accepted.body.result.structuredContent.status, "accepted");
  const steered = await rpc(root, first.access_token, "tools/call", { sessionId: writable, path: client.path, params: sendQueueItemNow });
  assert.equal(steered.body.result.structuredContent.status, "accepted");
  assert.deepEqual(fx.invocations.at(-1), { operation: "connector/call", args: [sendQueueItemNow.name, sendQueueItemNow.arguments, grant.id] });
  await fx.panel("mcp.grant.update", { id: grant.id, permissions: { messages: false } });
  await assertReadOnly(root, first.access_token, writable, client.path);
  for (const [token, path] of [[key.key, oauthPath], [key.key, client.path], [first.access_token, keyPath], [first.refresh_token, client.path]]) {
    await rpc(root, token, "initialize", { path, status: 401 });
  }
  const web = await webToken(root);
  await rpc(root, web, "initialize", { path: client.path, status: 401 });
  await assertWebAccess(root, first.access_token, 401);
  await assertOAuthError(await refresh(root, client, first.refresh_token, `${root}/mcp`), "invalid_grant");
  const rotated = await oauthForm(root, client.token_endpoint, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: first.refresh_token });
  assert.equal(rotated.status, 200);
  const next = await rotated.json();
  assert.equal(next.scope, "mcp");
  assert.notEqual(next.refresh_token, first.refresh_token);
  assert.notEqual(next.access_token, first.access_token);
  const rotatedSession = await initialize(root, next.access_token, oauthPath);
  const replayStream = await openStream(context, root, next.access_token, rotatedSession, { path: oauthPath });
  await assertOAuthError(await refresh(root, client, first.refresh_token), "invalid_grant");
  assert.equal((await replayStream.events.next()).done, true);
  await assertOAuthError(await refresh(root, client, next.refresh_token), "invalid_grant");
  for (const access of [first.access_token, next.access_token]) await rpc(root, access, "initialize", { path: oauthPath, status: 401 });

  const fresh = await authorize(root, client);
  const freshSession = await initialize(root, fresh.access_token, client.path);
  const stream = await openStream(context, root, fresh.access_token, freshSession, { path: client.path });
  const revoked = await oauthForm(root, client.revocation_endpoint, { client_id: client.client_id, token: fresh.refresh_token, token_type_hint: "refresh_token" });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), {});
  assert.equal((await stream.events.next()).done, true);
  await rpc(root, fresh.access_token, "tools/list", { sessionId: freshSession, path: client.path, status: 401 });
  await assertOAuthError(await refresh(root, client, fresh.refresh_token), "invalid_grant");
  await assertWebAccess(root, web);
});

test("Key 和 OAuth 共用项目文件读写权限与逐文件回执，正文不被截断且不泄露连接器凭据", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  const client = await oauthClient(fx);
  const key = await createKey(fx);
  const { access_token: access, refresh_token: refresh } = await authorize(root, client);
  const [grant] = (await fx.panel("mcp.status")).status.grants;
  const projectId = "42";
  const projectRead = { name: "read_project_files", arguments: { projectId, entries: [{ path: "README.md" }, { path: "missing.md" }] } };
  const source = `<thinking>源码标签</thinking>\npassword = "配置示例"\n${"字".repeat(1000)}\n`;
  const rawSource = `${source}${key.key} ${access} ${refresh}\n`;
  const version = createHash("sha256").update(rawSource).digest("hex");
  const readOutput = { projectId, results: [
    { path: "README.md", ok: true, version, content: rawSource },
    { path: "missing.md", ok: false, code: "NOT_FOUND", message: "项目或文件不存在。" },
  ] };
  const publicReadOutput = { projectId, results: [
    { ...readOutput.results[0], content: `${source}[已隐藏凭据] [已隐藏凭据] [已隐藏凭据]\n` }, readOutput.results[1],
  ] };
  const editOutput = { projectId, results: [
    { path: "README.md", ok: true, entryIndexes: [0, 1], version: createHash("sha256").update("更新后").digest("hex"), diff: "@@ 1 @@\n-源码标签\n+更新后" },
    { path: "other.md", ok: false, entryIndexes: [2], code: "CONFLICT", message: "文件版本已变更" },
  ] };

  for (const [path, token, actorId, update] of [[keyPath, key.key, key.id, "mcp.key.update"], [client.path, access, grant.id, "mcp.grant.update"]]) {
    const sessionId = await initialize(root, token, path);
    const call = (params) => rpc(root, token, "tools/call", { sessionId, path, params });
    const readTools = await listTools(root, token, sessionId, path);
    assert.ok(readTools.includes(projectRead.name));
    assert.ok(!readTools.includes("edit_project_files"));
    fx.setToolOutput(readOutput);
    const { body: { result: readResult }, raw } = await call(projectRead);
    for (const secret of [key.key, access, refresh]) assert.ok(!raw.includes(secret));
    assert.deepEqual(readResult.structuredContent, publicReadOutput);
    assert.deepEqual(JSON.parse(readResult.content[0].text), publicReadOutput);
    assert.deepEqual(fx.invocations.at(-1), { operation: "connector/call", args: [projectRead.name, projectRead.arguments, actorId] });

    const expectedVersion = readResult.structuredContent.results[0].version;
    const projectEdit = { name: "edit_project_files", arguments: { projectId, entries: [
      { path: "README.md", expectedVersion, oldText: "源码标签", newText: "更新后" },
      { path: "README.md", expectedVersion, oldText: "配置示例", newText: "" },
      { path: "other.md", expectedVersion: "0".repeat(64), oldText: "原文", newText: "更新后" },
    ] } };
    const calls = fx.invocations.length;
    const denied = (await call(projectEdit)).body.result;
    assert.equal(denied.isError, true);
    assert.equal(JSON.parse(denied.content[0].text).code, "FORBIDDEN");
    assert.equal(fx.invocations.length, calls);
    await fx.panel(update, { id: actorId, permissions: { edit: true, read: false } });
    const writeTools = await listTools(root, token, sessionId, path);
    assert.deepEqual(writeTools, [projectEdit.name]);
    assert.equal(JSON.parse((await call(projectRead)).body.result.content[0].text).code, "FORBIDDEN");
    fx.setToolOutput(editOutput);
    const { result } = (await call(projectEdit)).body;
    assert.deepEqual(result.structuredContent, editOutput);
    assert.deepEqual(JSON.parse(result.content[0].text), editOutput);
    assert.deepEqual(fx.invocations.at(-1), { operation: "connector/call", args: [projectEdit.name, projectEdit.arguments, actorId] });
    await fx.panel(update, { id: actorId, permissions: { edit: false } });
    assert.equal(JSON.parse((await call(projectEdit)).body.result.content[0].text).code, "FORBIDDEN");
    assert.deepEqual(await listTools(root, token, sessionId, path), []);
  }
});

test("Key 和 OAuth 共用项目任务目录、参数校验与权限分派", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  const client = await oauthClient(fx);
  const key = await createKey(fx);
  const { access_token: access } = await authorize(root, client);
  const [grant] = (await fx.panel("mcp.status")).status.grants;
  const task = { projectId: "42", taskId: "task-1" };
  const start = { name: "run_project_task", arguments: { projectId: task.projectId, taskType: "git_diff" } };
  const output = { name: "read_project_task_output", arguments: { ...task, cursor: 0 } };
  const stop = { name: "stop_project_task", arguments: task };

  for (const [path, token, actorId, update] of [[keyPath, key.key, key.id, "mcp.key.update"], [client.path, access, grant.id, "mcp.grant.update"]]) {
    const sessionId = await initialize(root, token, path);
    const call = async (params) => (await rpc(root, token, "tools/call", { sessionId, path, params })).body.result;
    const readTools = await listTools(root, token, sessionId, path);
    assert.ok(readTools.includes("read_project_files"));
    for (const name of [start.name, output.name, stop.name, "edit_project_files"]) assert.ok(!readTools.includes(name), name);
    const beforeRead = fx.invocations.length;
    for (const params of [start, output, stop]) {
      const denied = await call(params);
      assert.equal(denied.isError, true);
      assert.equal(JSON.parse(denied.content[0].text).code, "FORBIDDEN");
    }
    assert.equal(fx.invocations.length, beforeRead);
    const readReceipt = { ...task, output: "替身输出" };
    await fx.panel(update, { id: actorId, permissions: { terminal: true, read: false } });
    const writeTools = await listTools(root, token, sessionId, path);
    assert.deepEqual(writeTools.sort(), [start.name, output.name, stop.name].sort());
    const beforeWrite = fx.invocations.length;
    for (const params of [start, output, stop]) {
      assert.ok(writeTools.includes(params.name), params.name);
      const invalid = await call({ ...params, arguments: { ...params.arguments, extra: true } });
      assert.equal(invalid.isError, true);
      assert.equal(JSON.parse(invalid.content[0].text).code, "INVALID_ARGUMENT");
    }
    assert.equal(fx.invocations.length, beforeWrite);
    for (const [params, receipt] of [[start, { ...task, status: "running" }], [output, readReceipt], [stop, { ...task, status: "stopped" }]]) {
      fx.setToolOutput(receipt);
      assert.deepEqual((await call(params)).structuredContent, receipt);
    }
    assert.deepEqual(fx.invocations.slice(beforeWrite), [start, output, stop].map(({ name, arguments: args }) => ({ operation: "connector/call", args: [name, args, actorId] })));
    await fx.panel(update, { id: actorId, permissions: { terminal: false } });
    for (const params of [start, output, stop]) assert.equal(JSON.parse((await call(params)).content[0].text).code, "FORBIDDEN");
  }
});

test("MCP 和网页远控各自控制 LAN 访问（真实网卡连接）", timeout, async (context) => {
  const lan = Object.values(networkInterfaces()).flat().find((item) => item.family === "IPv4" && !item.internal);
  if (!lan) { context.skip("本机无非回环 IPv4 网卡"); return; }
  const fx = await fixture(context, { remoteAccess: true });
  const root = fx.root();
  const lanRoot = `http://${lan.address}:${fx.listener().port}`;
  await fx.panel("mcp.configure", { enabled: true });
  const { key } = await createKey(fx);
  const web = await webToken(lanRoot);
  await initialize(root, key);
  await rpc(lanRoot, key, "initialize", { status: 403 });
  await assertWebAccess(lanRoot, web);

  await fx.panel("mcp.configure", { allowLan: true });
  await fx.listen({ port: 0, remoteAccess: false });
  assert.equal(fx.listener().remoteAccess, false);
  assert.equal(fx.root(), root);
  await initialize(lanRoot, key);
  await assertWebAccess(lanRoot, web, 403);
  await assertWebAccess(root, web);

  await fx.listen({ port: 0, remoteAccess: true });
  await fx.panel("mcp.configure", { enabled: false });
  assert.equal(fx.root(), root);
  await rpc(lanRoot, key, "initialize", { status: 503 });
  await assertWebAccess(lanRoot, web);
});

test("SSE 仅向订阅目标的 MCP 会话投递，断线按 Last-Event-ID 补读，总开关结束事件流", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  await fx.panel("mcp.configure", { enabled: true });
  const { key } = await createKey(fx);
  const web = await webToken(root);
  const sessionA = await initialize(root, key);
  const sessionB = await initialize(root, key);
  assert.notEqual(sessionA, sessionB);
  for (const [sessionId, target] of [[sessionA, subscribedA], [sessionB, subscribedB]]) {
    const response = await rpc(root, key, "tools/call", { sessionId, params: { name: "subscribe_run", arguments: target } });
    assert.equal(response.body.result.structuredContent.subscribed, true);
  }
  const streamA = await openStream(context, root, key, sessionA);
  const streamB = await openStream(context, root, key, sessionB);
  fx.event(subscribedA, "agent.event", { event: { type: "agent_start" } });
  fx.event(subscribedB, "agent.event", { event: { type: "agent_start" } });
  const firstA = await readEvent(streamA);
  assert.ok(firstA.id);
  assert.equal(firstA.data.seq, 1);
  assert.equal(firstA.data.sessionId, subscribedA.sessionId);
  assert.equal(firstA.data.runId, subscribedA.runId);
  const firstB = await readEvent(streamB);
  assert.equal(firstB.data.sessionId, subscribedB.sessionId);
  assert.equal(firstB.data.runId, subscribedB.runId);
  fx.event(subscribedA, "agent.event", { event: { type: "message_start", message: { id: "live-a", role: "assistant", content: `实时消息 ${key}` } } });
  const lastA = await readEvent(streamA);
  assert.equal(lastA.data.runId, subscribedA.runId);
  assert.equal(lastA.data.seq, 2);
  assert.match(lastA.data.text, /^实时消息/);
  assert.ok(lastA.id);
  assert.ok(!lastA.raw.includes(key), "SSE 实时事件泄露 Key");
  streamA.disconnect();
  await assert.rejects(streamA.events.next(), { name: "AbortError" });
  fx.event(subscribedA, "agent.event", { event: { type: "message_start", message: { id: "msg-a", role: "assistant", content: `公开消息 ${key}` } } });
  fx.event(subscribedA, "agent.turnEnded", { reason: "completed" });
  const reconnectedA = await openStream(context, root, key, sessionA, { lastEventId: lastA.id });
  const recovered = await readEvent(reconnectedA);
  assert.equal(recovered.data.type, "recovery");
  assert.equal(recovered.data.gap, false);
  assert.deepEqual(recovered.data.events.map(({ sessionId, runId, seq, type }) => ({ sessionId, runId, seq, type })), [
    { ...subscribedA, seq: 3, type: "text" }, { ...subscribedA, seq: 4, type: "completed" },
  ]);
  assert.match(recovered.data.events[0].text, /^公开消息/);
  assert.ok(!recovered.raw.includes(key), "SSE 补读泄露 Key");
  fx.event(subscribedB, "agent.turnEnded", { reason: "completed" });
  assert.deepEqual((await readEvent(streamB)).data.runId, subscribedB.runId);
  await fx.panel("mcp.configure", { enabled: false });
  assert.equal((await reconnectedA.events.next()).done, true);
  assert.equal((await streamB.events.next()).done, true);
  await rpc(root, key, "tools/list", { sessionId: sessionA, status: 503 });
  await assertWebAccess(root, web);
});

test("连接器重建后从内存密文替身恢复 Key、OAuth grant 和刷新能力，旧 MCP 会话失效", timeout, async (context) => {
  const fx = await fixture(context);
  const root = fx.root();
  const client = await oauthClient(fx);
  const key = await createKey(fx);
  const tokens = await authorize(root, client);
  const oldKeySession = await initialize(root, key.key);
  const oldOAuthSession = await initialize(root, tokens.access_token, client.path);
  const before = (await fx.panel("mcp.status")).status;
  assert.equal(before.grants.length, 1);
  assert.deepEqual(before.grants[0].permissions, readOnly);
  await fx.restart();
  assert.equal(fx.root(), root);
  const after = (await fx.panel("mcp.status")).status;
  assert.deepEqual(after.keys.map(({ id, name, permissions }) => ({ id, name, permissions })), [{ id: key.id, name: key.name, permissions: readOnly }]);
  assert.deepEqual(after.grants, before.grants);
  await rpc(root, key.key, "tools/list", { sessionId: oldKeySession, status: 404 });
  await rpc(root, tokens.access_token, "tools/list", { sessionId: oldOAuthSession, path: client.path, status: 404 });
  assert.ok((await listTools(root, key.key, await initialize(root, key.key))).includes("list_projects"));
  assert.ok((await listTools(root, tokens.access_token, await initialize(root, tokens.access_token, client.path), client.path)).includes("list_projects"));
  const rotated = await refresh(root, client, tokens.refresh_token);
  assert.equal(rotated.status, 200);
  const next = await rotated.json();
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  await initialize(root, next.access_token, client.path);
});

test("读取请求体途中关闭收发消息，当次调用使用新授权且不进宿主", timeout, async (context) => {
  const fx = await fixture(context);
  await fx.panel("mcp.configure", { enabled: true });
  const key = await createKey(fx);
  await fx.panel("mcp.key.update", { id: key.id, permissions: { messages: true } });
  const sessionId = await initialize(fx.root(), key.key);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: sendPrompt });
  let req;
  const response = new Promise((resolve, reject) => {
    req = request(`${fx.root()}/mcp`, { method: "POST", headers: { ...mcpHeaders(key.key, sessionId), "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on("data", (part) => chunks.push(part));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on("error", reject);
    req.write(body.slice(0, 10));
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await fx.panel("mcp.key.update", { id: key.id, permissions: { messages: false } });
  req.end(body.slice(10));
  const result = await response;
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body.result.content[0].text).code, "FORBIDDEN");
  assert.equal(fx.invocations.length, 0);
});

test("OAuth 完成事件在 MCP 会话关闭和插件重建后继续按会话投递", timeout, async context => {
  const deliveries = [];
  let verifications = 0;
  const fx = await fixture(context, { sendWebhook: async (sub, body, id) => {
    if (body.type === "verification") { verifications++; return { status: 200, challenge: body.challenge }; }
    assert.equal(id, body.eventId);
    deliveries.push(body);
    return { status: 204 };
  } });
  const root = fx.root();
  const client = await oauthClient(fx);
  const { access_token: token } = await authorize(root, client);
  let sessionId = await initialize(root, token, client.path);
  const call = async (method, params) => (await rpc(root, token, method, { path: client.path, sessionId, params })).body;
  const catalog = (await call("events/list")).result.events;
  assert.deepEqual(catalog.map(row => row.name), ["agent.completed"]);
  const key = await createKey(fx);
  assert.equal((await rpc(root, key.key, "events/list", { sessionId: await initialize(root, key.key) })).body.error.code, -32601);
  const dest = { mode: "webhook", url: "https://receiver.example/callback" };
  const target = { name: "agent.completed", arguments: { sessionId: "test-session" }, delivery: dest };
  const params = { ...target, delivery: { ...dest, secret: `whsec_${randomBytes(32).toString("base64")}` } };
  const [a, b] = await Promise.all([call("events/subscribe", params), call("events/subscribe", params)]);
  assert.equal(a.result.id, b.result.id);
  assert.equal(verifications, 1);
  assert.equal(a.result.cursor, null);
  assert.equal(JSON.stringify(await fx.panel("mcp.status")).includes(params.delivery.secret), false);
  await http(root, client.path, { method: "DELETE", headers: mcpHeaders(token, sessionId) });
  const end = { sessionId: "test-session", turnId: "turn-one", reason: "completed", content: "不可传出的正文" };
  await fx.turnEnded({ ...end, sessionId: "other" });
  await fx.turnEnded({ ...end, reason: "error" });
  await fx.turnEnded({ ...end, reason: "aborted" });
  await Promise.all([fx.turnEnded(end), fx.turnEnded(end)]);
  assert.deepEqual(deliveries.map(event => event.data), [{ sessionId: "test-session", runId: "turn-one", status: "completed" }]);
  assert.deepEqual(Object.keys(deliveries[0]).sort(), ["cursor", "data", "eventId", "name", "timestamp"]);
  await fx.restart();
  await fx.turnEnded(end);
  await fx.turnEnded({ ...end, turnId: "turn-two" });
  assert.equal(deliveries.length, 2);
  sessionId = await initialize(root, token, client.path);
  assert.deepEqual((await call("events/unsubscribe", target)).result, {});
  assert.deepEqual((await call("events/unsubscribe", target)).result, {});
  await fx.turnEnded({ ...end, turnId: "after-unsubscribe" });
  assert.equal(deliveries.length, 2);
  await call("events/subscribe", params);
  const [grant] = (await fx.panel("mcp.status")).status.grants;
  await fx.panel("mcp.grant.update", { id: grant.id, permissions: { read: false, messages: true } });
  assert.deepEqual((await call("events/list")).result.events, []);
  assert.equal((await call("events/subscribe", params)).error.code, -32001);
  await fx.turnEnded({ ...end, turnId: "after-read-disabled" });
  assert.equal(deliveries.length, 2);
  await fx.panel("mcp.grant.revoke", { id: grant.id });
  await fx.turnEnded({ ...end, turnId: "after-revocation" });
  assert.equal(deliveries.length, 2);
});
