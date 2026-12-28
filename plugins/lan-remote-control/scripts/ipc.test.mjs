import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { runInNewContext } from "node:vm";
import WebSocket, { WebSocketServer } from "ws";

const require = createRequire(import.meta.url);
const { createRemoteServer } = require("../server/index.cjs");
const extension = "chrome-extension://afeafocngkodbmaipcngoamamfmekgfo";
const username = "admin";
const testPassword = "ipc-test-password";
const publicOrigin = "https://remote.example.test";

async function fixture(context, options = {}, access = {}) {
  assert.ok(process.env.PI_SCRATCH_DIR, "PI_SCRATCH_DIR 必须设置");
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "lan-ipc-test-"));
  const rendererDir = join(directory, "renderer");
  await mkdir(join(rendererDir, "assets"), { recursive: true });
  await writeFile(join(rendererDir, "index.html"), `<!doctype html><meta http-equiv="Content-Security-Policy" content="connect-src 'self';"><meta name="viewport" content="width=device-width"><title>renderer fixture</title><script src="./assets/app.js"></script>`);
  await writeFile(join(rendererDir, "assets/app.js"), "export const renderer = true;");
  const server = createRemoteServer({ dataDir: directory, rendererDir, ...options });
  context.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  const password = access.password === null ? null : testPassword;
  if (password) await server.setPassword(password);
  const { port } = await server.start({ port: 0, remoteAccess: access.remoteAccess ?? true });
  const endpoint = `http://127.0.0.1:${port}`;
  const post = (route, body, token, origin = extension) => fetch(`${endpoint}${route}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  let token, deviceId;
  if (password) {
    const login = await post("/api/login", { username, password, name: "IPC 测试设备" });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    ({ token, deviceId } = loginBody.result);
  }
  const connect = async (authenticate = true, sessionToken = token, options = {}) => {
    const socket = new WebSocket(`${endpoint.replace("http:", "ws:")}/ws`, { origin: extension, ...options });
    context.after(() => socket.terminate());
    await once(socket, "open");
    if (authenticate) {
      const ready = once(socket, "message");
      socket.send(JSON.stringify({ type: "auth", token: sessionToken }));
      const message = JSON.parse((await ready)[0]);
      assert.equal(message.type, "ready");
      assert.equal(message.protocolVersion, 2);
      socket.referenceConnectionId = message.connectionId;
    }
    return socket;
  };
  return { server, directory, rendererDir, endpoint, post, token, deviceId, connect };
}

test("侧栏只同步了浏览器引用时可以预绑定，但不能手动选为在线设备", async context => {
  const calls = [];
  const { connect } = await fixture(context, {
    ipcInvoke: async () => ({ ok: true }),
    browseRoute: async input => { calls.push(input); return { bound: true, browserId: input.browserId }; },
  });
  const page = await connect();
  const browserId = "remote-profile-0001";
  page.send(JSON.stringify({ type: "browser-context", browserId, active: true, tabs: [] }));
  const route = { type: "browse-route", action: "bind", browserId, sessionId: "ref" };
  const manual = once(page, "message");
  page.send(JSON.stringify({ ...route, requestId: 1, automatic: false }));
  assert.match(JSON.parse((await manual)[0]).error, /未连接/);
  const pending = once(page, "message");
  page.send(JSON.stringify({ ...route, requestId: 2, automatic: true }));
  assert.equal(JSON.parse((await pending)[0]).result.browserId, browserId);
  assert.deepEqual(calls, [{ action: "bind", sessionId: "ref", browserId, automatic: true }]);
});

test("远程 Browse 票据随页面失效，网页只能绑定设备，不能指定 Relay 或伪造上线", async context => {
  const calls = [];
  const { connect, endpoint } = await fixture(context, { browseRoute: async input => {
    calls.push(input);
    return { bound: input.action === "bind", browserId: input.browserId ?? null };
  } });
  const page = await connect();
  const browserId = "remote-profile-0001";
  async function request(message) {
    const reply = new Promise(resolve => {
      function receive(data) {
        const frame = JSON.parse(data.toString());
        if (frame.type === "browse-binding") return;
        page.off("message", receive);
        resolve(frame);
      }
      page.on("message", receive);
    });
    page.send(JSON.stringify(message));
    return reply;
  }
  const offer = { type: "browse-connect", browserId, label: "测试浏览器" };
  const first = await request(offer);
  const second = await request(offer);
  assert.equal(first.type, "browse-ticket");
  assert.notEqual(first.ticket, second.ticket);
  const route = { type: "browse-route", requestId: 1, sessionId: "test", browserId, port: 19988 };
  await request({ ...route, action: "online" });
  assert.deepEqual(calls, [{ action: "get", sessionId: "test" }]);
  const offline = await request({ ...route, action: "bind", automatic: true, browserId: "other-profile-0001" });
  assert.match(offline.error, /未连接/);
  const result = await request({ ...route, action: "bind", browserId: null });
  assert.equal(result.result.browserId, null);
  assert.deepEqual(calls[1], { action: "bind", sessionId: "test", browserId: null, automatic: false });
  // 同连接已声明的设备可在握手完成前预绑定，不为其创建在线租约。
  const pending = await request({ ...route, action: "bind", automatic: true });
  assert.equal(pending.result.browserId, browserId);
  assert.deepEqual(calls[2], { action: "bind", sessionId: "test", browserId, automatic: true });
  async function rejected(ticket) {
    const ws = new WebSocket(`${endpoint.replace("http:", "ws:")}/browse/extension`, { origin: extension });
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.send(JSON.stringify({ ticket }));
    assert.equal((await closed)[0], 4401);
  }
  await rejected(first.ticket);
  const closed = once(page, "close");
  page.close();
  await closed;
  await rejected(second.ticket);
});

test("无密码时仅监听回环，网页与扩展均无法取得令牌", async (context) => {
  const { server, endpoint, post, directory } = await fixture(context, {}, { password: null, remoteAccess: false });
  assert.equal(server.getStatus().remoteAccess, false);
  assert.equal(server.getStatus().passwordConfigured, false);
  assert.ok(server.getStatus().links.length > 0);
  assert.ok(server.getStatus().links.every(link => new URL(link.url).hostname.startsWith("127.")));
  await assert.rejects(server.start({ remoteAccess: true }), { code: "PASSWORD_REQUIRED" });
  assert.equal(server.getStatus().running, true);
  const health = await fetch(`${endpoint}/api/health`);
  assert.equal(health.status, 200);
  const { result } = await health.json();
  assert.equal(result.authMode, "password");
  assert.equal(result.requiresAuth, true);
  assert.equal(result.passwordConfigured, false);
  for (const origin of [publicOrigin, extension]) {
    const login = await post("/api/login", { username, password: testPassword, name: "未配置密码的设备" }, undefined, origin);
    assert.equal(login.status, 401);
    assert.equal((await login.json()).error.code, "UNAUTHORIZED");
  }
  for (const removed of [await fetch(`${endpoint}/api/extension-session`), await post("/api/extension-session", {})]) {
    assert.equal(removed.status, 404);
    assert.equal((await removed.json()).error.code, "NOT_FOUND");
  }
  assert.deepEqual(server.getStatus().devices, []);
  await assert.rejects(readFile(join(directory, "remote-access.json")), { code: "ENOENT" });
});

test("扩展用账号密码登录后可使用 WS、IPC、resource 与 file-view，注销立即失效", async (context) => {
  const calls = [];
  const { server, endpoint, post, connect, token } = await fixture(context, {
    ipcInvoke: (channel, args) => ({ channel, args }),
    rendererResource: () => ({ status: 200, headers: { "Content-Type": "text/plain" }, body: Buffer.from("resource").toString("base64") }),
    rendererFile: input => { calls.push(input); return { name: "index.html", body: Buffer.from("<p>preview</p>").toString("base64") }; },
  }, { remoteAccess: false });
  assert.equal((await post("/api/ipc", { channel: "settings:get", args: [] })).status, 401);
  const ipc = await post("/api/ipc", { channel: "settings:get", args: ["local"] }, token);
  assert.equal(ipc.status, 200);
  assert.deepEqual(await ipc.json(), { channel: "settings:get", args: ["local"] });
  const socket = await connect(true, token, { origin: publicOrigin });
  const event = { channel: "session:changed", args: ["local"] };
  const received = once(socket, "message");
  assert.equal(server.broadcastIpc(event), 1);
  assert.deepEqual(JSON.parse((await received)[0]), { type: "ipc-event", ...event });
  const resource = `${endpoint}/api/resource/${encodeURIComponent(token)}/pi-genui/assets/local.txt`;
  const response = await fetch(resource, { headers: { Origin: "null" } });
  assert.equal(response.status, 200); assert.equal(await response.text(), "resource");
  const file = await post("/api/file", { path: "/local/index.html", sessionId: "local-session" }, token);
  assert.equal(file.status, 200); await file.text();
  assert.ok(file.headers.get("X-File-Preview"));
  const preview = new URL(file.headers.get("X-File-Preview"), endpoint);
  const viewed = await fetch(preview, { headers: { Origin: "null" } });
  assert.equal(viewed.status, 200); assert.match(await viewed.text(), /preview/);
  assert.deepEqual(calls.at(-1), { path: "/local/index.html", sessionId: "local-session" });
  const closed = once(socket, "close");
  assert.equal((await post("/api/logout", {}, token)).status, 200);
  assert.equal((await closed)[0], 4403);
  assert.equal((await post("/api/ipc", { channel: "settings:get", args: [] }, token)).status, 401);
  assert.equal((await fetch(resource)).status, 401);
  assert.equal((await fetch(preview)).status, 401);
  assert.equal(server.broadcastIpc(event), 0);
});

test("网页和扩展设备统一撤销授权，改账号密码关闭旧 WS", async (context) => {
  const { server, post, connect, token, deviceId } = await fixture(context, { ipcInvoke: () => "authorized" });
  const credentials = { username, password: testPassword, name: "网页" };
  const webLogin = await post("/api/login", credentials, undefined, publicOrigin);
  assert.equal(webLogin.status, 200);
  const { result: web } = await webLogin.json();
  const extensionSocket = await connect();
  const webSocket = await connect(true, web.token);
  const extensionClosed = once(extensionSocket, "close");
  await server.revokeDevice(deviceId);
  assert.equal((await extensionClosed)[0], 4403);
  const ipc = { channel: "settings:get", args: [] };
  assert.equal((await post("/api/ipc", ipc, token)).status, 401);
  assert.equal(await (await post("/api/ipc", ipc, web.token)).json(), "authorized");

  const otherLogin = await post("/api/login", { ...credentials, name: "另一扩展" });
  assert.equal(otherLogin.status, 200);
  const { result: other } = await otherLogin.json();
  const otherSocket = await connect(true, other.token);
  const allClosed = [once(webSocket, "close"), once(otherSocket, "close")];
  await server.revokeAllDevices();
  assert.deepEqual((await Promise.all(allClosed)).map(([code]) => code), [4403, 4403]);
  for (const revoked of [web.token, other.token]) assert.equal((await post("/api/ipc", ipc, revoked)).status, 401);

  const beforeChange = await post("/api/login", credentials);
  assert.equal(beforeChange.status, 200);
  const { result: previous } = await beforeChange.json();
  const previousSocket = await connect(true, previous.token);
  const previousClosed = once(previousSocket, "close");
  const nextCredentials = { ...credentials, username: "operator", password: "changed-ipc-password" };
  await server.setPassword(nextCredentials.password, nextCredentials.username);
  assert.equal((await previousClosed)[0], 4403);
  assert.equal((await post("/api/ipc", ipc, previous.token)).status, 401);
  assert.equal((await post("/api/login", credentials)).status, 401);
  const next = await post("/api/login", nextCredentials);
  assert.equal(next.status, 200);
  assert.equal(server.getStatus().username, nextCredentials.username);
});

test("IPC 仅允许认证调用，校验参数并原样返回宿主 Result 与普通结果", async (context) => {
  const calls = [];
  const { post, token, server } = await fixture(context, { ipcInvoke: async (channel, args) => {
    calls.push({ channel, args });
    if (channel === "failure") throw Object.assign(new Error("宿主错误"), { code: "INVALID_PARAMS" });
    return channel === "plain" ? args : { success: false, error: "宿主 Result" };
  } });
  assert.equal((await post("/api/ipc", { channel: "settings:get", args: [] })).status, 401);
  for (const body of [{ channel: 3, args: [] }, { channel: "", args: [] }, { channel: "test", args: {} }, { channel: "test" }]) {
    assert.equal((await post("/api/ipc", body, token)).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await (await post("/api/ipc", { channel: "settings:get", args: [1, { value: true }] }, token)).json(), { success: false, error: "宿主 Result" });
  assert.deepEqual(calls[0], { channel: "settings:get", args: [1, { value: true }] });
  assert.deepEqual(await (await post("/api/ipc", { channel: "plain", args: ["value"] }, token)).json(), ["value"]);
  assert.equal((await post("/api/ipc", { channel: "failure", args: [] }, token)).status, 400);
  await server.revokeAllDevices();
  assert.equal((await post("/api/ipc", { channel: "plain", args: [] }, token)).status, 401);
});

test("IPC 回调缺失明确返回 UNSUPPORTED", async (context) => {
  const { post, token } = await fixture(context);
  const response = await post("/api/ipc", { channel: "settings:get", args: [] }, token);
  assert.equal(response.status, 501);
  assert.equal((await response.json()).error.code, "UNSUPPORTED");
});

test("WS 原样转发 IPC，仅交付已认证连接并在关闭或撤销后停止", async (context) => {
  const { connect, server } = await fixture(context);
  const unauthenticated = await connect(false);
  assert.equal(server.broadcastIpc({ channel: "changed", args: [] }), 0);
  const socket = await connect();
  const event = { channel: "session:changed", args: ["id", { status: "running" }] };
  const received = once(socket, "message");
  assert.equal(server.broadcastIpc(event), 1);
  assert.deepEqual(JSON.parse((await received)[0]), { type: "ipc-event", ...event });
  const closed = once(socket, "close"); socket.close(); await closed;
  assert.equal(server.broadcastIpc(event), 0);
  await connect();
  await server.revokeAllDevices();
  assert.equal(server.broadcastIpc(event), 0);
  unauthenticated.terminate();
});

test("renderer 静态根目录、SPA fallback、HEAD 和 CSP 保留 API 路由", async (context) => {
  const { endpoint, rendererDir } = await fixture(context);
  for (const route of ["/", "/sessions/session-id", "/settings/models/"]) {
    const response = await fetch(`${endpoint}${route}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /renderer fixture/);
    assert.doesNotMatch(html, /http-equiv="Content-Security-Policy"/);
    assert.match(html, /name="viewport"/);
    assert.match(html, /src="\/assets\/app.js"/);
    assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(html));
    const csp = response.headers.get("content-security-policy");
    const directives = csp.split(";").map(value => value.trim());
    assert.equal(directives.find(value => value.startsWith("connect-src ")), "connect-src 'self' ws: wss:");
    assert.match(csp, /worker-src 'self' blob:/);
    assert.match(csp, /img-src 'self' blob: data: https:/);
    assert.match(csp, /frame-src 'self'/);
    assert.equal(directives.find(value => value.startsWith("frame-ancestors ")), "frame-ancestors 'self' chrome-extension:");
    assert.match(csp, /media-src 'self' data: blob: https:/);
    assert.equal(response.headers.get("x-frame-options"), null);
  }
  const head = await fetch(`${endpoint}/sessions/id`, { method: "HEAD" });
  assert.equal(head.status, 200); assert.equal(await head.text(), "");
  assert.match(await (await fetch(`${endpoint}/assets/app.js`)).text(), /renderer = true/);
  for (const route of ["/assets/missing.js", "/api/missing"]) assert.equal((await fetch(`${endpoint}${route}`)).status, 404);
  assert.equal((await fetch(`${endpoint}/%2ehidden`)).status, 400);
  assert.match(await readFile(join(rendererDir, "index.html"), "utf8"), /http-equiv="Content-Security-Policy"/);
  for (const [extension, mime] of [["woff2", "font/woff2"], ["mp4", "video/mp4"], ["webm", "video/webm"], ["wasm", "application/wasm"]]) {
    await writeFile(join(rendererDir, `assets/test.${extension}`), "asset");
    const response = await fetch(`${endpoint}/assets/test.${extension}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), mime);
  }
});

test("Renderer 上传交给宿主复制，保留草稿身份且统一返回宿主响应", async (context) => {
  const imported = [];
  const { endpoint, token } = await fixture(context, { rendererUpload: async (input) => {
    imported.push(input);
    assert.equal(await readFile(input.files[0].path, "utf8"), "upload content");
    assert.ok(input.files[0].path.endsWith(input.files[0].name === "source.ts" ? ".ts" : ".CSV"));
    return { files: input.files.map(file => ({ ...file, path: `/host/draft/${file.name}` })) };
  } });
  const upload = (route, authorized = true, sessionId, name = "original.CSV", mime = "text/plain") => fetch(`${endpoint}${route}`, { method: "POST", headers: { Origin: extension, "Content-Type": mime, "X-Filename": name, ...(authorized ? { Authorization: `Bearer ${token}` } : {}), ...(sessionId ? { "X-Session-Id": sessionId } : {}) }, body: "upload content" });
  assert.equal((await upload("/api/upload?target=renderer", false)).status, 401);
  const response = await upload("/api/upload?target=renderer&draftId=draft-id");
  assert.equal(response.status, 200);
  const uploaded = await response.json();
  assert.deepEqual(Object.keys(uploaded), ["files"]);
  assert.equal(uploaded.files[0].path, "/host/draft/original.CSV");
  assert.equal(imported[0].draftId, "draft-id"); assert.equal(Object.hasOwn(imported[0], "sessionId"), false);
  assert.deepEqual(Object.keys(imported[0].files[0]).sort(), ["kind", "mimeType", "name", "path", "size"]);
  const current = await upload("/api/upload", true, "existing-session");
  const currentBody = await current.json();
  assert.deepEqual(Object.keys(currentBody), ["files"]);
  assert.equal(imported[1].sessionId, "existing-session");
  await assert.rejects(readFile(imported[1].files[0].path), { code: "ENOENT" });
  const source = await upload("/api/upload?target=renderer&draftId=draft-id", true, undefined, "source.ts", "application/octet-stream");
  assert.equal(source.status, 200);
  const sourceBody = await source.json();
  assert.deepEqual(Object.keys(sourceBody), ["files"]);
  assert.equal(sourceBody.files[0].path, "/host/draft/source.ts");
  assert.equal(sourceBody.files[0].mimeType, "application/octet-stream");
  assert.equal((await upload("/api/upload?target=legacy", true, "existing-session")).status, 400);
});


test("资源代理仅接受路径 token 和四协议，不转发请求或响应 cookie", async (context) => {
  const calls = [];
  const bytes = Buffer.from([0, 255, 128, 42]);
  const { endpoint, token, server } = await fixture(context, { rendererResource: async (...args) => {
    calls.push(args);
    return { status: 200, headers: { "Content-Type": "image/png", "Content-Length": "999", "Set-Cookie": "secret=value", Cookie: "secret=value", "Content-Encoding": "gzip", "Cache-Control": "public" }, body: bytes.toString("base64") };
  } });
  const prefix = `/api/resource/${encodeURIComponent(token)}`;
  assert.equal((await fetch(`${endpoint}/api/resource/invalid/pi-genui/assets/a.png`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
  for (const scheme of ["http", "https", "file", "javascript"]) assert.equal((await fetch(`${endpoint}${prefix}/${scheme}/assets/a.png`)).status, 403);
  assert.equal(calls.length, 0);
  for (const scheme of ["pi-genui", "plugin-renderer", "plugin-asset", "appearance-media"]) {
    const response = await fetch(`${endpoint}${prefix}/${scheme}/assets/a.png?key=x%2Fy`, { headers: { Cookie: "private=browser", Origin: "null" } });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.deepEqual(calls.at(-1), [`${scheme}://assets/a.png?key=x%2Fy`]);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("content-length"), "4");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cookie"), null);
    assert.equal(response.headers.get("content-encoding"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("access-control-allow-origin"), "null");
  }
  const head = await fetch(`${endpoint}${prefix}/pi-genui/assets/a.png`, { method: "HEAD" });
  assert.equal(head.status, 200); assert.equal(head.headers.get("content-length"), "4"); assert.equal(await head.text(), "");
  await server.revokeAllDevices();
  assert.equal((await fetch(`${endpoint}${prefix}/pi-genui/assets/a.png`)).status, 401);
});

test("资源代理重写 HTML/CSS/JS 四协议 URL，保留 GenUI CSP 和相对资源 token", async (context) => {
  const requests = [];
  const html = `<meta http-equiv="Content-Security-Policy" content="default-src pi-genui:; script-src pi-genui: 'unsafe-inline'; img-src plugin-asset: appearance-media:;"><script src="plugin-renderer://plugin/main.js"></script><img src="plugin-asset://plugin/logo.png"><img src="appearance-media://theme/bg.png"><a href="pi-genui://assets/other.html">跳转</a><script src="./child.js"></script><img src="/root.png">`;
  const sources = {
    "/dir/index.html": ["text/html; charset=utf-8", html],
    "/dir/style.css": ["text/css", `@import "plugin-renderer://plugin/theme.css"; .a { background: url(pi-genui://assets/a.png); } .b { background: url(/root.png); }`],
    "/dir/main.js": ["application/javascript", `const asset = "plugin-asset://plugin/logo.png"; const local = "./child.js";`],
    "/dir/child.js": ["text/javascript", `export default "appearance-media://theme/bg.png";`],
  };
  const { endpoint, token } = await fixture(context, { rendererResource: async url => {
    requests.push(url);
    const entry = sources[new URL(url).pathname];
    return { status: entry ? 200 : 404, headers: { "content-type": entry?.[0] || "text/plain", "content-security-policy": "default-src pi-genui:; script-src plugin-renderer: 'unsafe-inline'; img-src plugin-asset://plugin appearance-media:;" }, body: Buffer.from(entry?.[1] || "missing").toString("base64") };
  } });
  const prefix = `/api/resource/${encodeURIComponent(token)}`;
  const pageUrl = `${endpoint}${prefix}/pi-genui/assets/dir/index.html?source=original`;
  const response = await fetch(pageUrl);
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.equal(requests[0], "pi-genui://assets/dir/index.html?source=original");
  assert.match(text, /http-equiv="Content-Security-Policy"/);
  assert.match(text, /default-src 'self'/);
  assert.match(text, /'unsafe-inline'/);
  assert.doesNotMatch(text, /(?:pi-genui|plugin-renderer|plugin-asset|appearance-media):/);
  for (const path of ["plugin-renderer/plugin/main.js", "plugin-asset/plugin/logo.png", "appearance-media/theme/bg.png", "pi-genui/assets/other.html", "pi-genui/assets/root.png"]) assert.ok(text.includes(`${prefix}/${path}`), path);
  assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(text));
  assert.doesNotMatch(response.headers.get("content-security-policy"), /pi-genui:|plugin-renderer:|plugin-asset:|appearance-media:/);
  assert.match(response.headers.get("content-security-policy"), /script-src 'self' 'unsafe-inline'/);
  assert.equal(response.headers.get("x-frame-options"), null);
  const child = new URL("./child.js", pageUrl);
  assert.ok(child.pathname.startsWith(prefix));
  const childResponse = await fetch(child);
  assert.ok((await childResponse.text()).includes(`${prefix}/appearance-media/theme/bg.png`));
  for (const name of ["style.css", "main.js"]) {
    const asset = await fetch(new URL(name, pageUrl));
    const source = await asset.text();
    assert.equal(asset.status, 200);
    assert.doesNotMatch(source, /(?:pi-genui|plugin-renderer|plugin-asset|appearance-media):/);
    assert.ok(source.includes(prefix));
  }
  const missing = await fetch(new URL("missing.png", pageUrl));
  assert.equal(missing.status, 404); assert.equal(await missing.text(), "missing");
});

test("资源回调缺失和读取中授权撤销明确失败", async (context) => {
  const unsupported = await fixture(context);
  assert.equal((await fetch(`${unsupported.endpoint}/api/resource/${encodeURIComponent(unsupported.token)}/pi-genui/assets/a.png`)).status, 501);
  let resolveRead, started;
  const beginning = new Promise(resolve => { started = resolve; });
  const { endpoint, token, server } = await fixture(context, { rendererResource: () => new Promise(resolve => { resolveRead = resolve; started(); }) });
  const reading = fetch(`${endpoint}/api/resource/${encodeURIComponent(token)}/pi-genui/assets/a.png`);
  await beginning;
  await server.revokeAllDevices();
  resolveRead({ status: 200, headers: {}, body: Buffer.from("private").toString("base64") });
  assert.equal((await reading).status, 401);
});

test("资源改写归一父级和协议相对引用，单引号 GenUI meta CSP 仍有效", () => {
  const { rewriteResourceText } = require("../server/resources.cjs");
  const source = `<meta http-equiv="Content-Security-Policy" content='default-src pi-genui:;'><img src="../../above.png"><img src="//other/picture.png"><style>.a { background: url(../image.png); }</style>`;
  const result = rewriteResourceText(source, { token: "test-token", url: "pi-genui://assets/dir/index.html", html: true });
  assert.ok(result.includes('/api/resource/test-token/pi-genui/assets/above.png'));
  assert.ok(result.includes('/api/resource/test-token/pi-genui/other/picture.png'));
  assert.ok(result.includes('/api/resource/test-token/pi-genui/assets/image.png'));
  assert.ok(result.includes("content='default-src &#39;self&#39;;'"));
});

test("必须指定可读取的 Renderer，拒绝 webDir 回退", async (context) => {
  assert.throws(() => createRemoteServer({ webDir: "/legacy" }), { code: "RENDERER_UNAVAILABLE" });
  const { server, directory } = await fixture(context);
  await server.stop();
  for (const rendererDir of [join(directory, "missing"), join(directory, "empty"), join(directory, "file")]) {
    if (rendererDir.endsWith("empty")) await mkdir(rendererDir);
    if (rendererDir.endsWith("file")) await writeFile(rendererDir, "not a directory");
    const invalid = createRemoteServer({ dataDir: directory, rendererDir });
    await assert.rejects(invalid.start({ port: 0 }), { code: "RENDERER_UNAVAILABLE" });
    assert.equal(invalid.getStatus().running, false);
    assert.equal(invalid.getStatus().error.code, "RENDERER_UNAVAILABLE");
  }
});

test("Browse 转换仅执行声明且已提供的操作，V1 业务路由和订阅不可用", async (context) => {
  const calls = [];
  const localOperations = Object.fromEntries(["browse.status", "browse.ensureRelay", "browse.mintPairingCode", "browse.arbitrary", "chat.send"].map(operation => [operation, () => { calls.push(operation); return { operation }; }]));
  const { endpoint, post, token, connect } = await fixture(context, { localOperations });
  assert.equal((await post("/api/rpc", { operation: "browse.status" })).status, 401);
  for (const operation of ["browse.status", "browse.ensureRelay", "browse.mintPairingCode"]) {
    const response = await post("/api/rpc", { operation, requestId: "connector-request" }, token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, result: { operation }, requestId: "connector-request" });
  }
  for (const operation of ["browse.arbitrary", "chat.send", "sessions.list", "capabilities", "models.list", "__proto__"]) {
    const response = await post("/api/rpc", { operation }, token);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "OPERATION_NOT_ALLOWED");
  }
  assert.equal(calls.length, 3);
  for (const route of ["/api/mutation/id", "/api/attachment/id"]) assert.equal((await fetch(`${endpoint}${route}`)).status, 404);
  const socket = await connect();
  const result = once(socket, "message");
  socket.send(JSON.stringify({ type: "subscribe", sessionId: "session" }));
  assert.equal(JSON.parse((await result)[0]).error.code, "INVALID_PARAMS");
  const pong = once(socket, "message");
  socket.send(JSON.stringify({ type: "ping" }));
  assert.equal(JSON.parse((await pong)[0]).type, "pong");
});

test("公网 Host、HTTPS Origin 和任意扩展 ID 共用登录，WS 仍校验令牌", async (context) => {
  const customExtension = `chrome-extension://${"b".repeat(32)}`;
  const host = new URL(publicOrigin).host;
  const { endpoint, connect } = await fixture(context, { ipcInvoke: () => ({ ok: true }) });
  const request = (route, origin, body, token) => new Promise((resolve, reject) => {
    const json = JSON.stringify(body);
    const headers = { Host: host, Origin: origin, "X-Forwarded-Proto": "https" };
    if (json !== undefined) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) });
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = httpRequest(`${endpoint}${route}`, { method: json === undefined ? "GET" : "POST", headers }, async (res) => {
      try {
        res.setEncoding("utf8");
        let content = "";
        for await (const chunk of res) content += chunk;
        resolve({ status: res.statusCode, body: JSON.parse(content) });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(json);
  });
  const health = await request("/api/health", publicOrigin);
  assert.equal(health.status, 200);
  assert.equal(health.body.result.authMode, "password");
  assert.equal(health.body.result.passwordConfigured, true);

  for (const [origin, credentials] of [
    [publicOrigin, { password: testPassword }],
    [customExtension, { username: "unknown", password: testPassword }],
  ]) {
    const rejected = await request("/api/login", origin, { ...credentials, name: "认证失败的设备" });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.body.error.code, "UNAUTHORIZED");
  }

  const ipcBody = { channel: "any", args: [] };
  assert.equal((await request("/api/ipc", publicOrigin, ipcBody)).status, 401);
  for (const [loginOrigin, ipcOrigin] of [[publicOrigin, customExtension], [customExtension, publicOrigin]]) {
    const login = await request("/api/login", loginOrigin, { username, password: testPassword, name: "统一登录设备" });
    assert.equal(login.status, 200);
    const { token } = login.body.result;
    const ipc = await request("/api/ipc", ipcOrigin, ipcBody, token);
    assert.deepEqual(ipc, { status: 200, body: { ok: true } });
    await connect(true, token, { origin: ipcOrigin, headers: { Host: host } });
  }

  for (const auth of [{ type: "auth" }, { type: "auth", token: "invalid-test-token" }]) {
    const socket = await connect(false, undefined, { origin: publicOrigin, headers: { Host: host } });
    const denied = once(socket, "message"), closed = once(socket, "close");
    socket.send(JSON.stringify(auth));
    assert.equal(JSON.parse((await denied)[0]).error.code, "UNAUTHORIZED");
    assert.equal((await closed)[0], 4401);
  }
});

test("网页远控同端口监听 IPv4 和可用的 IPv6，关闭后只保留本机或 MCP 的 IPv4 监听", async (context) => {
  let lan = false;
  let mcpCalls = 0;
  const mcp = { wantsLan: () => lan, handle: () => { mcpCalls++; return false; } };
  const { server } = await fixture(context, { mcp }, { remoteAccess: false });
  const os = require("node:os");
  const hasLoopback6 = Object.values(os.networkInterfaces()).flat().some(info => info.address === "::1");
  context.mock.method(os, "networkInterfaces", () => ({ en0: [
    { family: "IPv6", address: "2001:db8::1" },
    { family: 6, address: "fe80::1" },
    { family: 6, address: "::ffff:127.0.0.1" },
  ] }));
  const listenerAddresses = () => server._internals.listeners.map(({ server: listener }) => listener.address().address);
  const remote = await server.start({ port: server.getStatus().port, address: "127.0.0.1", remoteAccess: true });
  assert.equal(remote.bindAddress, "0.0.0.0");
  if (hasLoopback6) assert.equal(remote.ipv6Listening, true);
  assert.deepEqual(listenerAddresses(), remote.ipv6Listening ? ["0.0.0.0", "::"] : ["0.0.0.0"]);
  assert.equal((await fetch(`${remote.url}api/health`)).status, 200);
  if (remote.ipv6Listening) {
    assert.deepEqual(remote.links.slice(1).map(link => link.url), [`http://[2001:db8::1]:${remote.port}/`]);
    if (hasLoopback6) {
      const before = mcpCalls;
      const endpoint = `http://[::1]:${remote.port}`;
      assert.equal((await fetch(`${endpoint}/api/health`)).status, 200);
      await fetch(`${endpoint}/mcp`);
      assert.equal(mcpCalls, before);
    }
  } else assert.equal(remote.links.length, 1);
  assert.equal(new URL(remote.url).hostname, "127.0.0.1");
  lan = true;
  const mcpOnly = await server.start({ port: remote.port, remoteAccess: false });
  assert.deepEqual(listenerAddresses(), ["0.0.0.0"]);
  assert.equal(mcpOnly.ipv6Listening, false);
  assert.deepEqual(mcpOnly.links.map(link => link.address), ["127.0.0.1"]);
  lan = false;

  const local = await server.start({ port: remote.port, remoteAccess: false });
  assert.equal(local.port, remote.port);
  assert.equal(local.bindAddress, "127.0.0.1");
  assert.deepEqual(listenerAddresses(), ["127.0.0.1"]);
  assert.deepEqual(local.links.map(link => new URL(link.url).hostname), ["127.0.0.1"]);
});

test("设备记录兼容重启，注销与改密立即撤销令牌和 WS", async (context) => {
  const { server, rendererDir, directory, token, post, connect } = await fixture(context);
  const socket = await connect();
  const closed = once(socket, "close");
  assert.equal((await post("/api/logout", {}, token)).status, 200);
  await closed;
  assert.equal((await post("/api/ipc", { channel: "any", args: [] }, token)).status, 401);
  const login = await (await post("/api/login", { username, password: testPassword, name: "持久设备" })).json();
  const persistedToken = login.result.token;
  await server.stop();
  const restarted = createRemoteServer({ rendererDir, dataDir: directory, ipcInvoke: () => "persisted" });
  context.after(() => restarted.stop());
  const { port } = await restarted.start({ port: 0 });
  const request = () => fetch(`http://127.0.0.1:${port}/api/ipc`, { method: "POST", headers: { Origin: extension, Authorization: `Bearer ${persistedToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ channel: "any", args: [] }) });
  assert.equal(await (await request()).json(), "persisted");
  await restarted.setPassword("new-ipc-password");
  assert.equal((await request()).status, 401);
  const saved = await readFile(join(directory, "remote-access.json"), "utf8");
  assert.equal(JSON.parse(saved).version, 1);
  assert.ok(!saved.includes(persistedToken));
  assert.ok(!saved.includes("new-ipc-password"));
});

test("IPC 等待期间撤销授权不交付宿主结果", async (context) => {
  let release, notify;
  const started = new Promise(resolve => { notify = resolve; });
  const { post, token, server } = await fixture(context, { ipcInvoke: () => new Promise(resolve => { release = resolve; notify(); }) });
  const pending = post("/api/ipc", { channel: "any", args: [] }, token);
  await started;
  await server.revokeAllDevices();
  release({ secret: "host-result" });
  const response = await pending;
  assert.equal(response.status, 401);
  assert.ok(!(await response.text()).includes("host-result"));
});

test("密码、设备持久化与到期的独立回归", async () => {
  await import("./check-auth.mjs");
});

test("Renderer 上传支持空文件，宿主失败或缺失时清理暂存文件", async (context) => {
  let importedPath;
  const { endpoint, token, server } = await fixture(context, { rendererUpload: async input => {
    importedPath = input.files[0].path;
    assert.equal((await readFile(importedPath)).length, 0);
    throw Object.assign(new Error("导入失败"), { code: "INVALID_PARAMS" });
  } });
  const response = await fetch(`${endpoint}/api/upload?target=renderer&draftId=draft`, { method: "POST", headers: { Origin: extension, Authorization: `Bearer ${token}`, "X-Filename": encodeURIComponent("空文件.ts"), "Content-Type": "application/octet-stream" }, body: Buffer.alloc(0) });
  assert.equal(response.status, 400);
  await server.stop();
  await assert.rejects(readFile(importedPath), { code: "ENOENT" });
  const unsupported = await fixture(context);
  const missing = await fetch(`${unsupported.endpoint}/api/upload?target=renderer&draftId=draft`, { method: "POST", headers: { Origin: extension, Authorization: `Bearer ${unsupported.token}` }, body: "data" });
  assert.equal(missing.status, 501);
  assert.equal((await missing.json()).error.code, "UNSUPPORTED");
});

test("正常停服按可重连关闭，重新开启后原设备登录仍有效", async (context) => {
  const { server, connect, token } = await fixture(context, { ipcInvoke: () => ({ ok: true, data: "connected" }) });
  const socket = await connect();
  const closed = once(socket, "close");
  const stopping = server.stop();
  socket.send(JSON.stringify({ type: "ping" }));
  assert.equal((await closed)[0], 4001);
  await stopping;
  const { port } = await server.start({ port: 0 });
  const response = await fetch(`http://127.0.0.1:${port}/api/ipc`, {
    method: "POST", headers: { Origin: extension, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel: "settings:get", args: [] }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, data: "connected" });
});

test("插件适配层在入口和 SPA 注入，资源独立提供且不改 Renderer 文件", async (context) => {
  const projectionDir = fileURLToPath(new URL("../adapter/", import.meta.url));
  const { endpoint, rendererDir } = await fixture(context, { projectionDir });
  const original = '<!doctype html><html><head><script type="module" src="./assets/app.js"></script></head><body></body></html>';
  await writeFile(join(rendererDir, "index.html"), original);
  for (const route of ["/", "/sessions/id"]) {
    const response = await fetch(`${endpoint}${route}`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /href="\/__lan-remote\/file-actions\.css"/);
    assert.match(html, /src="\/__lan-remote\/projection.js"><\/script><\/head>/);
    assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(html));
  }
  for (const [name, mime] of [["projection.js", "javascript"], ["file-actions.css", "text/css"]]) {
    const route = `${endpoint}/__lan-remote/${name}`;
    const response = await fetch(route);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type").includes(mime));
    assert.equal(await response.text(), await readFile(join(projectionDir, name), "utf8"));
    const head = await fetch(route, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  }
  assert.equal((await fetch(`${endpoint}/__lan-remote/missing.js`)).status, 404);
  assert.equal(await readFile(join(rendererDir, "index.html"), "utf8"), original);
});

test("浏览器标签页绑定认证连接，引用仅发到目标端并在断线后清理", async (context) => {
  const calls = [];
  let resolveUpdate;
  const nextUpdate = () => new Promise(resolve => { resolveUpdate = resolve; });
  const { connect, server } = await fixture(context, { ipcInvoke: async (channel, args) => {
    calls.push({ channel, args });
    if (channel === "pi-desktop/browserReferences/update") resolveUpdate?.({ channel, args });
    return { ok: true, data: {} };
  } });
  const first = await connect();
  const second = await connect();
  assert.equal(typeof first.referenceConnectionId, "string");
  assert.notEqual(first.referenceConnectionId, second.referenceConnectionId);
  const updated = nextUpdate();
  const tabs = [{ kind: "page", tabId: 1, title: "引用测试", url: "https://example.test/" }];
  first.send(JSON.stringify({ type: "browser-context", browserId: "profile-a", active: true, sourceId: "ignored", tabs }));
  assert.deepEqual(await updated, { channel: "pi-desktop/browserReferences/update", args: [{ sourceId: first.referenceConnectionId, browserId: "profile-a", active: true, tabs }] });
  const event = { channel: "pi-desktop/browserReferences/event/insertRequested", args: [{ connectionId: first.referenceConnectionId, clientId: "target", draftKey: "draft", reference: tabs[0] }] };
  const delivered = once(first, "message");
  assert.equal(server.broadcastIpc(event), 1);
  assert.deepEqual(JSON.parse((await delivered)[0]), { type: "ipc-event", ...event });
  assert.equal(server.broadcastIpc({ ...event, args: [{ clientId: "desktop" }] }), 0);
  const cleared = nextUpdate();
  const closed = once(first, "close"); first.close(); await closed;
  assert.deepEqual(await cleared, { channel: "pi-desktop/browserReferences/update", args: [{ sourceId: first.referenceConnectionId, active: false, closed: true }] });
});

test("页面资源与状态读取超过旧总额度后，第二条消息仍只投递一次", async (context) => {
  const messages = [];
  const { endpoint, post, token } = await fixture(context, { ipcInvoke: async (channel, args) => {
    if (channel === "session:send") messages.push(args[0]);
    return { ok: true, data: { messages: [...messages] } };
  } });
  const send = text => post("/api/ipc", { channel: "session:send", args: [text] }, token);
  assert.equal((await send("第一条")).status, 200);
  for (let batch = 0; batch < 32; batch++) {
    await Promise.all(Array.from({ length: 10 }, async () => {
      const [asset, state] = await Promise.all([
        fetch(`${endpoint}/assets/app.js`),
        post("/api/ipc", { channel: "session:state", args: [] }, token),
      ]);
      assert.equal(asset.status, 200);
      assert.equal(state.status, 200);
      await Promise.all([asset.text(), state.json()]);
    }));
  }
  const second = await send("第二条");
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json()).data.messages, ["第一条", "第二条"]);
  assert.deepEqual(messages, ["第一条", "第二条"]);
  assert.equal((await post("/api/ipc", { channel: "session:send", args: ["未登录"] })).status, 401);
});

test("已登录 Browse RPC 不按调用次数中断", async (context) => {
  let calls = 0;
  const { post, token } = await fixture(context, { localOperations: {
    "browse.ensureRelay": async () => ({ ok: true, result: { calls: ++calls } }),
  } });
  for (let index = 0; index < 245; index++) {
    const response = await post("/api/rpc", { operation: "browse.ensureRelay" }, token);
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.equal(calls, 245);
});

test("浏览器上下文与心跳超过旧消息额度后仍保持事件同步", async (context) => {
  let updates = 0;
  const { connect, server } = await fixture(context, { ipcInvoke: async channel => {
    if (channel === "pi-desktop/browserReferences/update") updates++;
    return { ok: true, data: {} };
  } });
  const socket = await connect();
  for (let index = 0; index < 70; index++) {
    const reply = once(socket, "message");
    socket.send(JSON.stringify({ type: "browser-context", active: true, tabs: [] }));
    socket.send(JSON.stringify({ type: "ping" }));
    assert.equal(JSON.parse((await reply)[0]).type, "pong");
  }
  assert.equal(updates, 70);
  assert.equal(socket.readyState, WebSocket.OPEN);
  const event = { channel: "session:changed", args: ["session", { status: "idle" }] };
  const received = once(socket, "message");
  assert.equal(server.broadcastIpc(event), 1);
  assert.deepEqual(JSON.parse((await received)[0]), { type: "ipc-event", ...event });
});

test("文件交付保留原始字节、中文文件名和作用域，且只接受登录后的 POST", async (context) => {
  const calls = [];
  const bytes = Buffer.from([0, 255, 128, 13, 10, 42]);
  const { post, token, endpoint } = await fixture(context, { rendererFile: async (input) => {
    calls.push(input);
    if (input.path === "/missing") throw Object.assign(new Error("文件不存在"), { code: "NOT_FOUND" });
    return { name: "原始 文件.zip", body: bytes.toString("base64") };
  } });
  assert.equal((await post("/api/file", { path: "/file" })).status, 401);
  assert.equal((await fetch(`${endpoint}/api/file`)).status, 405);
  for (const input of [{}, { path: "" }, { path: "/file", sessionId: {} }]) assert.equal((await post("/api/file", input, token)).status, 400);
  assert.equal(calls.length, 0);
  const input = { path: "/host/worktree/原始 文件.zip", sessionId: "session-owner" };
  const response = await post("/api/file", input, token);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.deepEqual(calls, [input]);
  assert.equal(response.headers.get("Content-Type"), "application/zip");
  assert.equal(decodeURIComponent(response.headers.get("X-File-Name")), "原始 文件.zip");
  assert.match(response.headers.get("Content-Disposition"), /attachment;.*filename\*=UTF-8''/);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const missing = await post("/api/file", { path: "/missing" }, token);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.message, "文件不存在");
});

test("文件读取途中撤销登录时不交付文件，旧宿主返回明确不支持", async (context) => {
  let complete;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const { post, token, server } = await fixture(context, { rendererFile: async () => {
    started();
    return new Promise(resolve => { complete = resolve; });
  } });
  const pending = post("/api/file", { path: "/file" }, token);
  await began;
  await server.revokeAllDevices();
  complete({ name: "private.txt", body: Buffer.from("private bytes").toString("base64") });
  const response = await pending;
  assert.equal(response.status, 401);
  assert.doesNotMatch(await response.text(), /private bytes/);
  const old = await fixture(context);
  assert.equal((await old.post("/api/file", { path: "/file" }, old.token)).status, 501);
});

test("HTML 预览目录链支持相对资源、Windows 路径和 sandbox 来源，撤销后资源失效", async (context) => {
  const { fileViewUrl, parseFileViewUrl } = require("../server/files.cjs");
  for (const path of ["/project/中文 文件/index.html", "C:\\项目 文件\\index.html"]) {
    const url = fileViewUrl("token", { path, sessionId: "owner:session" });
    assert.deepEqual(parseFileViewUrl(url), { token: "token", input: { path: path.replaceAll("\\", "/"), sessionId: "owner:session" } });
  }
  const calls = [];
  const { endpoint, post, token, server } = await fixture(context, { rendererFile: async (input) => {
    calls.push(input);
    const name = input.path.split("/").at(-1);
    return { name, body: Buffer.from(name.endsWith(".html") ? '<link rel="stylesheet" href="./style.css"><script src="../app.js"></script>' : "resource").toString("base64") };
  } });
  const response = await post("/api/file", { path: "/project/中文/index.html", sessionId: "owner:session" }, token);
  const preview = new URL(response.headers.get("X-File-Preview"), endpoint);
  assert.equal(preview.origin, endpoint);
  for (const [relative, path, mime] of [["", "/project/中文/index.html", "text/html"], ["./style.css", "/project/中文/style.css", "text/css"], ["../app.js", "/project/app.js", "text/javascript"]]) {
    const result = await fetch(new URL(relative, preview), { headers: { Origin: "null" } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("Content-Type"), mime);
    assert.equal(result.headers.get("Access-Control-Allow-Origin"), "null");
    assert.match(result.headers.get("Content-Security-Policy"), /sandbox allow-scripts/);
    assert.equal(result.headers.get("Content-Disposition"), "inline");
    assert.deepEqual(calls.at(-1), { path, sessionId: "owner:session" });
  }
  await server.revokeAllDevices();
  assert.equal((await fetch(preview)).status, 401);
});

test("远端插件弹窗无活动会话时使用隔离实例，启动参数不进入地址或宿主窗口", async context => {
  const { post, token, endpoint } = await fixture(context, { ipcInvoke: (channel, [request]) => {
    assert.equal(channel, "pi-desktop/remotePluginView");
    assert.equal(request.viewId, "@panel");
    assert.equal(request.sessionId, "");
    if (request.op === "open") return { ok: true, data: { entry: "panel/index.html", panel: { title: "设置", width: 520 } } };
    assert.equal(request.op, "asset");
    return { ok: true, data: { contentType: "text/html", body: Buffer.from("<html><head></head></html>").toString("base64") } };
  } });
  const input = { pluginId: "fixture", viewId: "@panel", triggerId: "show", payload: "</script>秘密" };
  const { result } = await (await post("/api/plugin-view/open", input, token)).json();
  assert.equal(result.width, 520);
  assert.equal(result.title, "设置");
  assert.ok(!decodeURIComponent(result.url).includes(input.payload));
  const html = await (await fetch(endpoint + result.url)).text();
  assert.ok(html.includes("pi-plugin-view:close") && html.includes("秘密"));
  assert.ok(!html.includes(input.payload) && !html.includes(token));
});

function assertCanvasSandbox(response) {
  const policy = response.headers.get("content-security-policy");
  assert.match(policy, /(?:^|;)\s*sandbox\b/i);
  assert.doesNotMatch(policy, /allow-same-origin/i);
}

test("画布注入脚本在无存储权限的 HTTPS 和 IPv6 页面转发动态资源、请求与实时连接", async () => {
  const { injectCanvas } = require("../server/canvas-page.cjs");
  const base = "/__pi_canvas/test";
  const html = injectCanvas('<head></head><video poster="/p.jpg" src="/v.mp4"></video>', base);
  assert.ok(html.includes(`poster="${base}/p.jpg" src="${base}/v.mp4"`));
  const code = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const origin of [publicOrigin, "http://[2001:db8::1]:7878"]) {
    class Element { setAttribute(name, value) { this[name] = value; } }
    class Connection { constructor(url) { this.url = url; } }
    const env = {
      location: new URL(`${origin}/canvas/1?embedChannel=c`), URL, Request, crypto: {},
      parent: { postMessage() {} }, addEventListener() {}, WebSocket: Connection, EventSource: Connection,
      XMLHttpRequest: class { open(method, url) { this.url = url; } },
      fetch: async (url, init) => ({ url, init, headers: new Headers() }), Element,
    };
    for (const type of ["Image", "Media", "Video", "Link", "Script", "Source", "Anchor"]) env[`HTML${type}Element`] = class extends Element {};
    env.HTMLMediaElement.prototype.appendChild = function(child) { child.parentElement = this; };
    env.window = env;
    runInNewContext(code, env);
    env.localStorage.setItem("key", "test");
    assert.equal(env.localStorage.getItem("key"), "test");
    assert.equal((await env.fetch("/api/status")).url, origin + base + "/api/status");
    assert.equal((await env.fetch(origin + base + "/api/status")).url, origin + base + "/api/status");
    assert.equal(new env.WebSocket("/ws").url, origin.replace("http", "ws") + base + "/ws");
    assert.equal(new env.EventSource("/events").url, origin + base + "/events");
    const xhr = new env.XMLHttpRequest();
    xhr.open("POST", "/upload");
    assert.equal(xhr.url, origin + base + "/upload");
    const media = new env.HTMLMediaElement(), source = new env.HTMLSourceElement();
    source.setAttribute("src", "/v.mp4");
    media.appendChild(source);
    assert.equal(source.src, origin + base + "/v.mp4");
    assert.equal(media.crossOrigin, "anonymous");
  }
});

async function canvasFixture(context) {
  const requests = [];
  const upstream = createServer((req, res) => {
    requests.push(req);
    if (req.url.startsWith("/video")) {
      return res.writeHead(206, { "Content-Range": "bytes 1-2/4", "Set-Cookie": "internal=1" }).end(Buffer.from([0, 255]));
    }
    if (req.url.startsWith("/assets/app.css")) {
      return res.writeHead(200, { "Content-Type": "text/css" }).end('a{background:url("/assets/bg.png")}b{src:url(//cdn.example/font)}');
    }
    if (req.url.startsWith("/canvas/expired?")) return res.writeHead(401, { "X-Nas-Login-Required": "1" }).end();
    res.writeHead(200, { "Content-Type": "text/html", ETag: "old" }).end(
      '<head><link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script></head>');
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  context.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const { CanvasConnection } = require("../../canvas-bridge/connection.cjs");
  const bridge = new CanvasConnection({ address: target });
  await bridge.listen();
  context.after(() => bridge.close());
  const ws = new WebSocketServer({ server: upstream });
  context.after(() => { for (const peer of ws.clients) peer.terminate(); ws.close(); });
  const calls = [];
  const remote = await fixture(context, {
    projectionDir: fileURLToPath(new URL("../adapter/", import.meta.url)),
    ipcInvoke: (_, [call]) => {
      calls.push(call);
      if (call.op === "open") return { ok: true, data: { entry: "panel/index.html", capabilities: { canvasProxy: true } } };
      return { ok: true, data: { status: "connected", channel: bridge.channel, frameUrl: bridge.frameUrl } };
    },
  });
  async function entry(view) {
    const reply = await remote.post(`/api/plugin-view/${view.id}/invoke`, { channel: "canvas.state" }, undefined, "null");
    assert.equal(reply.status, 200);
    assert.equal(calls.at(-1).canvasId, view.canvasId);
    const { frameUrl } = (await reply.json()).result;
    assert.match(frameUrl, /^\/\?canvasEmbed=1&embedChannel=[^&]+&__piCanvasTicket=[^&]+$/);
    const url = new URL(frameUrl, remote.endpoint);
    assert.equal(url.searchParams.get("embedChannel"), bridge.channel);
    return url;
  }
  async function open(projectId) {
    const input = { pluginId: "local.canvas-bridge", viewId: "canvas", sessionId: "s" };
    const { result: view } = await (await remote.post("/api/plugin-view/open", input, remote.token)).json();
    assert.ok(view.canvasId);
    const url = await entry(view);
    if (projectId) url.pathname = `/canvas/${encodeURIComponent(projectId)}`;
    assert.equal((await fetch(url, { method: "HEAD" })).status, 403);
    const response = await fetch(url, { redirect: "manual", headers: projectId ? { origin: "null" } : {} });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("etag"), null);
    assertCanvasSandbox(response);
    const html = await response.text();
    const capture = html.match(/src="(\/__pi_canvas\/[\w-]{43})\/__pi_canvas_capture\.js"/);
    assert.ok(capture, html);
    const prefix = capture[1];
    assert.ok(html.includes(`href="${prefix}/assets/app.css"`));
    assert.ok(html.includes(`src="${prefix}/assets/app.js"`));
    const request = requests.at(-1);
    assert.equal(request.url, url.pathname + new URL(bridge.frameUrl).search);
    assert.equal(request.headers["accept-encoding"], "identity");
    const base = remote.endpoint + prefix;
    return { ...view, url, base, events: base.replace("http:", "ws:") + "/events?v=1" };
  }
  async function connectCanvas(view) {
    const connected = once(ws, "connection");
    const client = new WebSocket(view.events, { origin: "null", headers: { cookie: "browser=1", authorization: "Bearer test" } });
    context.after(() => client.terminate());
    await once(client, "open");
    const [peer, request] = await connected;
    assert.equal(request.url, "/events?v=1");
    assert.equal(request.headers.origin, target);
    assert.equal(request.headers.authorization, undefined);
    return { client, peer, request };
  }
  return { ...remote, requests, bridge, target, entry, open, connectCanvas };
}

test("画布入口和恢复页使用一次性票据，同会话关闭仅释放对应视图的资源、连接及租约", { timeout: 10000 }, async context => {
  const { open, bridge, entry, post, token, connectCanvas } = await canvasFixture(context);
  const a = await open(), b = await open("项目 2");
  assert.notEqual(a.canvasId, b.canvasId);
  assert.notEqual(a.base, b.base);
  for (const view of [a, b]) assert.equal((await fetch(view.url, { redirect: "manual" })).status, 403);
  const invalid = new URL(a.url);
  invalid.searchParams.set("__piCanvasTicket", "invalid");
  assert.equal((await fetch(invalid)).status, 403);
  const login = await entry(a);
  login.pathname = "/canvas/expired";
  const denied = await fetch(login);
  assert.equal(denied.status, 401);
  assert.match(await denied.text(), /stage:'auth'/);
  const next = await entry(a);
  assert.notEqual(next.href, a.url.href);
  const { client, peer } = await connectCanvas(a);
  const disconnected = Promise.all([once(client, "close"), once(peer, "close")]);
  bridge.canvasId = a.canvasId;
  bridge.context = { projectId: "p" };
  const released = once(bridge.canvasLeases.get(a.canvasId), "close");
  const closed = await post("/api/plugin-view/close", { id: a.id }, token);
  assert.equal((await closed.json()).result.closed, true);
  assert.equal(closed.headers.get("set-cookie"), null);
  await Promise.all([released, disconnected]);
  assert.equal(bridge.context, null);
  assert.ok(bridge.canvasLeases.has(b.canvasId));
  assert.equal((await fetch(next, { redirect: "manual" })).status, 403);
  assert.equal((await fetch(a.base + "/__pi_canvas_capture.js")).status, 403);
  assert.equal((await fetch(b.base + "/__pi_canvas_capture.js")).status, 200);
});

test("画布私有路径限制来源，透传二进制 Range，撤销设备断开 WebSocket", { timeout: 10000 }, async context => {
  const { requests, target, endpoint, open, entry, connectCanvas, server, deviceId } = await canvasFixture(context);
  const view = await open();
  const script = view.base + "/__pi_canvas_capture.js";
  const headers = { origin: "null" };
  const page = await fetch(view.base + "/");
  assert.equal(page.status, 200);
  assertCanvasSandbox(page);
  assert.doesNotMatch(await page.text(), /__pi_canvas_capture\.js/);
  for (const origin of [endpoint, target]) {
    assert.equal((await fetch(script, { headers: { origin } })).status, 403);
  }
  const module = await fetch(script, { headers });
  assertCanvasSandbox(module);
  assert.equal(module.headers.get("access-control-allow-origin"), "null");
  assert.equal(await module.text(), await readFile(new URL("../adapter/canvas-capture.js", import.meta.url), "utf8"));
  const css = await fetch(view.base + "/assets/app.css", { headers });
  const basePath = new URL(view.base).pathname;
  assert.equal(await css.text(), `a{background:url("${basePath}/assets/bg.png")}b{src:url(//cdn.example/font)}`);
  const resource = `${view.base}/video?v=1`;
  const preflight = await fetch(resource, { method: "OPTIONS", headers: {
    ...headers, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "range",
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
  assert.match(preflight.headers.get("access-control-allow-methods"), /\bGET\b/);
  assert.match(preflight.headers.get("access-control-allow-headers"), /\brange\b/i);
  const video = await fetch(resource, { headers: { ...headers, cookie: "browser=1", range: "bytes=1-2", authorization: "Bearer test" } });
  assertCanvasSandbox(video);
  assert.equal(video.headers.get("access-control-allow-origin"), "null");
  const asset = requests.at(-1);
  assert.equal(video.status, 206);
  assert.equal(video.headers.get("content-range"), "bytes 1-2/4");
  assert.equal(video.headers.get("set-cookie"), null);
  assert.deepEqual([...new Uint8Array(await video.arrayBuffer())], [0, 255]);
  assert.equal(asset.url, "/video?v=1");
  assert.equal(asset.headers.range, "bytes=1-2");
  assert.equal(asset.headers.origin, target);
  assert.equal(asset.headers.cookie, undefined);
  assert.equal(asset.headers.authorization, undefined);

  for (const origin of [undefined, endpoint, target]) {
    const denied = new WebSocket(view.events, { origin });
    await assert.rejects(once(denied, "open"), error => error.code === "ECONNRESET" || error.message === "Unexpected server response: 403");
  }
  const { client, peer, request } = await connectCanvas(view);
  assert.equal(request.headers.cookie, "internal=1");
  const message = once(client, "message");
  peer.once("message", bytes => peer.send(bytes));
  client.send("hello");
  assert.equal((await message)[0].toString(), "hello");
  const pending = await entry(view);
  const closed = Promise.all([once(client, "close"), once(peer, "close")]);
  await server.revokeDevice(deviceId);
  await closed;
  assert.equal((await fetch(resource, { headers })).status, 403);
  assert.equal((await fetch(pending, { redirect: "manual" })).status, 403);
});

test("投屏客户端同序号不共享租约，二进制帧只发回请求方，断开释放各自订阅", async () => {
  const { createBrowserStreams } = await import("../server/browser-streams.cjs");
  const calls = [], frames = [], inFlight = new Set();
  const streams = createBrowserStreams({ inFlight, activeConnection: () => true, log: assert.fail,
    sendWs: (_, packet) => assert.ok(!packet.error, packet.error),
    ipcInvoke: async (_, [call]) => {
      calls.push(call);
      return { ok: true, data: call.payload.action === "start" ? { tabId: "browser" }
        : { data: "YQ==", width: 100, height: 80, state: null } };
    } });
  const client = () => ({ streams: new Map(), ws: { send: data => frames.push(data) } });
  const a = client(), b = client();
  const start = { id: 1, sessionId: "s", request: { action: "start" } };
  await streams.receive(a, start);
  await streams.receive(b, start);
  assert.notEqual(calls[0].streamId, calls[1].streamId);
  streams.close(a);
  await Promise.all(inFlight);
  assert.equal(calls[2].streamId, calls[0].streamId);
  await streams.receive(b, { id: 1, sessionId: "other", request: { action: "next" } });
  assert.equal(calls[3].sessionId, "s");
  assert.equal(calls[3].streamId, calls[1].streamId);
  assert.equal(frames.length, 1);
  const end = 4 + frames[0].readUInt32BE();
  assert.equal(JSON.parse(frames[0].toString("utf8", 4, end)).width, 100);
  assert.equal(frames[0].toString("utf8", end), "a");
  streams.close(b);
  await Promise.all(inFlight);
});

test("会话面板从授权租约取得会话标识，编码项目路径并保留相对资源", async t => {
  const sessionId = "s-remote";
  const projectPath = "C:/项目 & 草稿";
  const { endpoint, post, token } = await fixture(t, { ipcInvoke: async () => ({ ok: true, data: {
    entry: "renderer/index.html", context: { scope: "session", sessionId: "other", projectPath },
  } }) });
  const response = await post("/api/plugin-view/open", { pluginId: "local.blender-bridge", viewId: "blender", sessionId }, token);
  const { result } = await response.json();
  const page = new URL(result.url, endpoint);
  assert.equal(page.searchParams.get("piRemoteView"), "1");
  assert.equal(page.searchParams.get("piViewScope"), "session");
  assert.equal(page.searchParams.get("piSessionId"), sessionId);
  assert.equal(page.searchParams.get("piProjectPath"), projectPath);
  assert.equal(new URL("./panel.js", page).pathname, `/api/plugin-view/${result.id}/asset/renderer/panel.js`);
});

test("远控插件视图保留相对资源、注入同步桥并隔离设备凭据", async (context) => {
  const input = { pluginId: "fixture.plugin", viewId: "work", sessionId: "session-1" };
  const hostChannel = "pi-desktop/remotePluginView";
  const calls = [];
  const { server, endpoint, post, token, connect } = await fixture(context, { ipcInvoke: (channel, [request]) => {
    assert.equal(channel, hostChannel);
    calls.push(request);
    if (request.op === "open") return { ok: true, data: { entry: "panel/文件 面板/index.html", capabilities: { composerFileLines: true } } };
    if (request.op === "asset") {
      const html = request.path.endsWith(".html");
      const asset = html ? '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="connect-src none"><script type="module" src="./app.js"></script><link rel="stylesheet" href="../style.css"></head></html>' : "asset";
      return { ok: true, data: { contentType: html ? "text/html" : request.path.endsWith(".css") ? "text/css" : "text/javascript", body: Buffer.from(asset).toString("base64") } };
    }
    return { ok: true, data: { ok: false, error: { code: "PLUGIN_RESULT" } } };
  } });
  const otherLogin = await post("/api/login", { username, password: testPassword, name: "另一台设备" });
  const otherToken = (await otherLogin.json()).result.token;
  assert.equal((await post("/api/plugin-view/open", input)).status, 401);
  assert.equal((await post("/api/ipc", { channel: hostChannel, args: [] }, token)).status, 403);
  const socket = await connect();
  await connect(true, otherToken);
  const opened = await post("/api/plugin-view/open", input, token);
  assert.equal(opened.status, 200);
  const { ok, result: { id, url } } = await opened.json();
  assert.equal(ok, true);
  assert.match(id, /^[\w-]{43}$/);
  assert.equal(url, `/api/plugin-view/${id}/asset/panel/${encodeURIComponent("文件 面板")}/index.html`);
  assert.deepEqual(calls, [{ op: "open", ...input }]);
  assert.equal(url.includes(token), false);
  const entry = new URL(url, endpoint);
  assert.equal((await fetch(entry, { headers: { Authorization: `Bearer ${otherToken}` } })).status, 401);
  const document = await fetch(entry);
  const csp = document.headers.get("Content-Security-Policy");
  assert.match(csp, /sandbox allow-scripts/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(document.headers.get("Referrer-Policy"), "no-referrer");
  const html = await document.text();
  assert.match(html, /<head><script>\(function installBridge/);
  assert.ok(html.indexOf('"pluginBridge"') < html.indexOf('<script type="module"'));
  assert.match(html, /"composerFileLines":true/);
  assert.doesNotMatch(html, /http-equiv=/);
  assert.equal(html.includes(token), false);
  assert.deepEqual(calls.at(-1), { op: "asset", ...input, path: "panel/文件 面板/index.html" });
  for (const [relative, path, mime] of [["./app.js", "panel/文件 面板/app.js", "text/javascript"], ["../style.css", "panel/style.css", "text/css"]]) {
    const asset = await fetch(new URL(relative, entry), { headers: { Origin: "null" } });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("Content-Type"), mime);
    assert.equal(asset.headers.get("Access-Control-Allow-Origin"), "null");
    assert.equal(await asset.text(), "asset");
    assert.deepEqual(calls.at(-1), { op: "asset", ...input, path });
  }
  const invoke = `/api/plugin-view/${id}/invoke`;
  const preflight = await fetch(`${endpoint}${invoke}`, { method: "OPTIONS", headers: { Origin: "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  const invoked = await post(invoke, { channel: "test.action", payload: { x: 1 }, sessionId: "wrong" }, undefined, "null");
  assert.deepEqual(await invoked.json(), { ok: true, result: { ok: false, error: { code: "PLUGIN_RESULT" } } });
  assert.deepEqual(calls.at(-1), { op: "invoke", ...input, channel: "test.action", payload: { x: 1 } });
  const event = { channel: "pi-desktop/remotePluginViewEvent", args: [{ ...input, event: "changed", payload: 1 }] };
  const message = once(socket, "message");
  assert.equal(server.broadcastIpc(event), 1);
  assert.deepEqual(JSON.parse((await message)[0]), { type: "ipc-event", ...event });
  assert.deepEqual((await (await post("/api/plugin-view/close", { id }, otherToken)).json()).result, { closed: false });
  assert.equal((await fetch(entry, { method: "HEAD" })).status, 200);
  assert.deepEqual((await (await post("/api/plugin-view/close", { id }, token)).json()).result, { closed: true });
  assert.equal((await fetch(entry)).status, 401);
  assert.equal((await post(invoke, { channel: "test.action" }, undefined, "null")).status, 401);
  assert.equal(server.broadcastIpc(event), 0);
});

test("撤销设备阻止在途插件视图资产交付", async (context) => {
  let resolveAsset, assetStarted;
  const started = new Promise((resolve) => { assetStarted = resolve; });
  const { server, endpoint, post, token, deviceId } = await fixture(context, { ipcInvoke: (_channel, [request]) => {
    if (request.op === "open") return { ok: true, data: { entry: "panel/index.html" } };
    return new Promise((resolve) => { resolveAsset = resolve; assetStarted(); });
  } });
  const open = await post("/api/plugin-view/open", { pluginId: "plugin", viewId: "view", sessionId: "session" }, token);
  const entry = new URL((await open.json()).result.url, endpoint);
  const pending = fetch(entry);
  await started;
  await server.revokeDevice(deviceId);
  resolveAsset({ ok: true, data: { contentType: "text/html", body: Buffer.from("<title>asset</title>").toString("base64") } });
  assert.equal((await pending).status, 401);
  assert.equal((await fetch(entry)).status, 401);
});

async function exchange(socket, payload) {
  const response = once(socket, "message");
  socket.send(JSON.stringify(payload));
  return JSON.parse((await response)[0]);
}

const voiceSettings = { pointing: true, shortcut: false, timeout: 800 };

test("本机侧栏按连接转发语音请求和命令，仅向语音连接同步设置", async context => {
  const calls = [];
  const { server, endpoint, token, connect } = await fixture(context, {
    sidepanelVoice(id, request) {
      calls.push([id, request]);
      if (request.action === "settings") return voiceSettings;
      if (request.action === "cursor") throw new Error("cursor failed");
      if (request.action === "frame") return "YWJj";
      return true;
    },
  });
  const local = () => connect(false, token, { origin: endpoint });
  const a = await local(), b = await local(), web = await local();
  const auth = { type: "auth", token, sidepanelOrigin: extension };
  const ready = await exchange(a, auth);
  assert.deepEqual(ready.voice, voiceSettings);
  assert.deepEqual((await exchange(b, auth)).voice, voiceSettings);
  assert.ok(!("voice" in await exchange(web, { type: "auth", token })));
  const command = { action: "start" };
  const targeted = once(a, "message");
  server.broadcastVoice({ connectionId: ready.connectionId, command });
  assert.deepEqual(JSON.parse((await targeted)[0]), { type: "voice-event", command });
  const updates = [a, b].map(socket => once(socket, "message"));
  const settings = { ...voiceSettings, shortcut: true };
  server.broadcastVoice({ settings });
  for (const [raw] of await Promise.all(updates)) assert.deepEqual(JSON.parse(raw), { type: "voice-event", settings });
  assert.equal((await exchange(web, { type: "ping" })).type, "pong");
  const ask = request => exchange(a, { type: "voice", requestId: 5, request });
  const region = { x: 10, y: 20, displayId: 2, width: 1280, height: 720 };
  assert.ok((await ask({ action: "frame", id: 7, previous: {} })).error);
  for (const request of [{ action: "claim", id: 7, held: false }, { action: "frame", id: 7, previous: region, locator: region }, { action: "end", id: 7 }]) {
    assert.deepEqual(await ask(request), { type: "voice-result", requestId: 5, result: request.action === "frame" ? "YWJj" : true });
    assert.deepEqual(calls.at(-1), [ready.connectionId, request]);
  }
  assert.deepEqual(await ask({ action: "cursor", id: 7 }), { type: "voice-result", requestId: 5, error: "cursor failed" });
  for (const action of ["disconnect", "settings", "claim"]) assert.ok((await ask({ action, id: 7 })).error);
  assert.equal(calls.length, 6);
  await server.stop();
  assert.equal(calls.filter(([, r]) => r.action === "disconnect").length, 2);
});

test("非同源、非回环域名和非法扩展来源均不能取得语音能力", async context => {
  const calls = [];
  const { endpoint, token, connect } = await fixture(context, {
    sidepanelVoice: (...args) => calls.push(args),
  });
  const fake = `127.example.test:${new URL(endpoint).port}`;
  for (const [origin, sidepanelOrigin, host] of [[publicOrigin, extension], [`http://${fake}`, extension, fake], [endpoint, extension + "/"]]) {
    const socket = await connect(false, token, { origin, headers: { "X-Forwarded-For": "127.0.0.1", ...(host && { Host: host }) } });
    const ready = await exchange(socket, { type: "auth", token, sidepanelOrigin, ip: "127.0.0.1" });
    assert.equal(ready.type, "ready");
    assert.ok(!("voice" in ready));
    assert.ok((await exchange(socket, { type: "voice", requestId: 1, request: { action: "frame", id: 1 } })).error);
  }
  assert.deepEqual(calls, []);
});

test("读取语音设置期间撤销设备，重复认证和提前请求不生效，断开只清理一次", async context => {
  const calls = [];
  let release, notify;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { notify = resolve; });
  const { server, endpoint, token, deviceId, connect } = await fixture(context, {
    sidepanelVoice(id, { action }) {
      calls.push(action);
      if (action === "settings") { notify(); return pending; }
    },
  });
  const socket = await connect(false, token, { origin: endpoint });
  const messages = [];
  socket.on("message", raw => messages.push(JSON.parse(raw).type));
  const auth = JSON.stringify({ type: "auth", token, sidepanelOrigin: extension });
  socket.send(auth);
  socket.send(auth);
  socket.send(JSON.stringify({ type: "voice", requestId: 1, request: { action: "frame", id: 1 } }));
  await started;
  const closed = once(socket, "close");
  await server.revokeDevice(deviceId);
  release(voiceSettings);
  await closed;
  assert.deepEqual(calls, ["settings", "disconnect"]);
  assert.ok(!messages.includes("ready"));
});

test("登录中收到的桌面语音设置优先于先前请求的快照", async context => {
  const settings = { ...voiceSettings, timeout: 90 };
  const { server, endpoint, token, connect } = await fixture(context, {
    sidepanelVoice(_, { action }) {
      if (action === "settings") {
        server.broadcastVoice({ settings });
        return voiceSettings;
      }
    },
  });
  const socket = await connect(false, token, { origin: endpoint });
  const ready = await exchange(socket, { type: "auth", token, sidepanelOrigin: extension });
  assert.equal(ready.type, "ready");
  assert.deepEqual(ready.voice, settings);
});
