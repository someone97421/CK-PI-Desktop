import http from 'node:http';
import { check, random } from './platform.mjs';
import { host } from './engine.mjs';
import { cloudMcp } from './mcp.mjs';

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function read(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= limit, '请求内容过大', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

const generation = random(8);
async function device(item, name) {
  const response = await fetch(`http://${host(item)}:7878/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ username: 'cloud', password: item.secret, name: `Cloud-${generation} ${name.slice(0, 24)}` }),
  });
  const result = (await response.json()).result;
  check(response.ok && result?.token, '远控未就绪或设备登录失败，请检查实例日志', 502);
  return result.token;
}

// 实例使用独立源。管理 Cookie、上游 Set-Cookie 和代理控制头都不跨越边界。
function forward(req, res, grant, head, sandbox = false) {
  const socket = head ? res : null;
  const headers = { ...req.headers };
  for (const key of ['cookie', 'forwarded', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'proxy-authorization']) delete headers[key];
  const files = !sandbox && !socket && req.url.startsWith('/_cloud/files/');
  if (files) {
    headers.authorization = `Bearer ${grant.item.secret}`;
    req.setTimeout(300_000);
  }
  const upstream = http.request({ host: host(grant.item), port: files ? 7879 : 7878, method: req.method, path: req.url, headers });
  const close = () => { upstream.destroy(); res.destroy(); };
  grant.active.add(close);
  res.once('close', () => { grant.active.delete(close); upstream.destroy(); });
  upstream.on('error', () => {
    if (socket || res.headersSent) return res.destroy();
    json(res, { error: '助手未连接，请返回管理中心检查运行状态' }, 502);
  });
  upstream.on('response', remote => {
    if (socket) { remote.destroy(); return socket.destroy(); }
    const headers = { ...remote.headers };
    for (const key of Object.keys(headers)) {
      if ((!sandbox && key.startsWith('access-control-')) || ['set-cookie', 'clear-site-data', 'alt-svc'].includes(key)) delete headers[key];
    }
    res.writeHead(remote.statusCode, headers);
    remote.on('error', () => res.destroy());
    remote.pipe(res);
  });
  if (!socket) return req.pipe(upstream);
  upstream.on('upgrade', (remote, peer, pending) => {
    if (socket.destroyed) return peer.destroy();
    socket.on('error', () => peer.destroy());
    peer.on('error', () => socket.destroy());
    socket.on('close', () => peer.destroy());
    peer.on('close', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\n');
    for (const [key, value] of Object.entries(remote.headers)) {
      if (key.startsWith('sec-websocket-') || key === 'connection' || key === 'upgrade') socket.write(`${key}: ${value}\r\n`);
    }
    socket.write('\r\n');
    if (pending.length) socket.write(pending);
    if (head.length) peer.write(head);
    socket.pipe(peer).pipe(socket);
  });
  upstream.end();
}

export function gateway(platform, origin, assets, openDevice = device) {
  const secure = origin.protocol === 'https:';
  const { power } = platform;
  const mcp = cloudMcp(platform, origin);
  const key = secure ? '__Host-ck-cloud' : 'ck-cloud';
  const sessions = new Map(), tickets = new Map(), grants = new Map();
  const site = (item, session) => `${item.site}-${session.alias}.${origin.host}`;
  const manage = origin.origin + '/?manage=1';
  const cookie = req => req.headers.cookie?.split(/;\s*/).find(s => s.startsWith(key + '='))?.slice(key.length + 1);
  const set = (res, value) => res.setHeader('Set-Cookie', `${key}=${value}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  const redirect = (res, location) => { res.writeHead(303, { location, 'cache-control': 'no-store' }); res.end(); };
  function revoke({ userId, session, instanceId, sleeping }) {
    if (!sleeping && (instanceId || userId)) mcp.invalidate({ instanceId, userId });
    const match = s => s === session || s.me.id === userId;
    for (const [id, s] of sessions) if (match(s)) sessions.delete(id);
    for (const [id, t] of tickets) if (match(t.session) || t.item.id === instanceId) tickets.delete(id);
    for (const [id, g] of grants) {
      if (!match(g.session) && g.item.id !== instanceId) continue;
      grants.delete(id);
      for (const close of g.active) close();
      void fetch(`http://${host(g.item)}:7878/api/logout`, { method: 'POST', headers: { authorization: `Bearer ${g.token}` },
        redirect: 'error', signal: AbortSignal.timeout(3000) }).then(r => r.body?.cancel()).catch(() => {});
    }
  }
  power.disconnect = item => revoke({ instanceId: item.id, sleeping: true });
  const live = s => s?.me.enabled && s.until > Date.now() && sessions.get(s.id) === s;
  const valid = g => g && live(g.session) && platform.instances.includes(g.item) && (g.session.me.admin || g.session.me.id === g.item.ownerId);
  // 沙箱里的插件不能携带 Cookie。只转发 V2 自己签发的视图、预览及画布能力路径，
  // 且必须有当前子域对应的有效授权。普通 IPC、上下文和 /ws 仍要求该实例的 Cookie。
  function sandboxGrant(req, ws = false) {
    if (req.headers.origin && req.headers.origin !== 'null') return;
    const url = new URL(req.url, origin);
    const canvas = /^\/__pi_canvas\/[\w-]{43}\//.test(url.pathname);
    if (!canvas && (ws || !(/^\/api\/(plugin-view|file-view|resource)\/[\w-]{43}\//.test(url.pathname) ||
      (/^\/(canvas\/[^/]+)?$/.test(url.pathname) && /^[\w-]{43}$/.test(url.searchParams.get('__piCanvasTicket')))))) return;
    return [...grants.values()].find(g => valid(g) && site(g.item, g.session) === req.headers.host);
  }
  const timer = setInterval(() => {
    for (const session of sessions.values()) if (!live(session)) revoke({ session });
    for (const [id, t] of tickets) if (t.until <= Date.now()) tickets.delete(id);
  }, 60000);
  timer.unref();
  const schedule = () => { void power.sweep(); mcp.watch(); };
  const scheduler = setInterval(schedule, 15_000);
  scheduler.unref();
  let mutations = Promise.resolve();
  async function manager(req, res, path) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (req.method === 'GET' && assets.has(path)) {
      const { type, content } = assets.get(path);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(content);
    }
    const session = sessions.get(cookie(req));
    if (req.method === 'GET' && path === '/api/state') {
      check(live(session), '请登录', 401);
      const result = await platform.state(session.me);
      check(live(session), '登录已失效', 401);
      return json(res, result);
    }
    check(path.startsWith('/api/') && req.method === 'POST', '未找到入口', 404);
    check(req.headers.origin === origin.origin && req.headers['content-type']?.split(';')[0] === 'application/json', '请求来源无效', 403);
    // 带完整间接依赖的锁文件可能超过普通表单大小；先校验管理员会话。
    const deps = path === '/api/dependencies';
    if (deps) {
      check(live(session), '请登录', 401);
      check(session.me.admin, '需要管理员操作', 403);
    }
    const input = JSON.parse(await read(req, deps ? 32 * 1024 * 1024 : undefined));
    check(input && typeof input === 'object' && !Array.isArray(input), '请求格式无效');
    const action = path.slice(5);
    if (action === 'login') {
      const me = await platform.login(input.name, input.password);
      if (session) revoke({ session });
      const id = random();
      sessions.set(id, { me, id, alias: random(10), until: Date.now() + 7 * 86400000 });
      set(res, id);
      return json(res, {});
    }
    check(live(session), '请登录', 401);
    if (action === 'logout') {
      revoke({ session });
      set(res, '');
      return json(res, {});
    }
    if (action === 'enter') {
      const item = platform.instance(session.me, input.id);
      const siteId = item.site;
      await power.use(item, () => live(session) && item.site === siteId);
      const ticket = random();
      tickets.set(ticket, { item, session, files: input.files === true, until: Date.now() + 60000 });
      return json(res, { ticket, url: `${origin.protocol}//${site(item, session)}/_cloud/enter` });
    }
    if (action === 'diagnose') {
      const item = platform.instance(session.me, input.id);
      const siteId = item.site;
      const release = power.hold(item);
      const info = await platform.change(session.me, action, input, revoke).finally(release);
      check(live(session) && platform.instances.includes(item) && item.site === siteId, '登录或实例归属已变更', 403);
      return json(res, info);
    }
    // 只串行化管理操作，不阻塞正在转发的对话、文件和浏览器投射。
    const task = mutations.then(() => {
      check(live(session), '登录已失效', 401);
      if (action === 'mcp') return mcp.panel(platform.instance(session.me, input.id), input);
      return platform.change(session.me, action, input, revoke);
    });
    mutations = task.catch(() => {});
    return json(res, await task);
  }
  async function route(req, res) {
    const path = req.url.split('?')[0];
    if (req.headers.host === origin.host) return manager(req, res, path);
    if (req.headers.host?.startsWith('mcp-')) return mcp.handle(req, res);
    const item = platform.instances.find(i => req.headers.host?.startsWith(i.site + '-') && req.headers.host.endsWith('.' + origin.host));
    check(item, '域名或实例不存在', 404);
    if (path === '/_cloud/manage') return redirect(res, manage);
    if (path === '/_cloud/enter') {
      check(req.method === 'POST' && req.headers.origin === origin.origin, '请从管理中心进入', 403);
      const ticket = new URLSearchParams(await read(req)).get('ticket');
      const t = tickets.get(ticket);
      tickets.delete(ticket);
      check(valid(t) && t.item === item && t.until > Date.now() && site(item, t.session) === req.headers.host, '入口已失效，请重新进入', 403);
      let grant = [...grants.values()].find(g => g.session === t.session && g.item === item);
      if (!grant) {
        const token = await power.use(item, () => valid(t) && site(item, t.session) === req.headers.host,
          () => openDevice(item, t.session.me.name));
        check(valid(t) && site(item, t.session) === req.headers.host, '实例归属或登录已变更', 403);
        grant = { id: random(), item, token, session: t.session, active: new Set() };
        grants.set(grant.id, grant);
      }
      set(res, grant.id);
      return redirect(res, t.files ? '/?files=1' : '/');
    }
    const sandbox = sandboxGrant(req);
    if (sandbox) return forward(req, res, sandbox, null, true);
    const grant = grants.get(cookie(req));
    if (!valid(grant) || grant.item !== item || site(item, grant.session) !== req.headers.host) {
      if (path === '/') return redirect(res, manage);
      check(false, '请从管理中心重新进入', 401);
    }
    if (path === '/_cloud/expired') {
      grants.delete(grant.id);
      for (const close of grant.active) close();
      return redirect(res, manage);
    }
    if (path === '/_cloud/context') return json(res, { token: grant.token, name: item.name, owner: platform.user(item.ownerId).name });
    if (!['HEAD', 'GET'].includes(req.method)) check(req.headers.origin === `${origin.protocol}//${req.headers.host}`, '请求来源无效', 403);
    if (path === '/_cloud/activity' && req.method === 'POST') {
      power.touch(item);
      return json(res, {});
    }
    if ((path.startsWith('/_cloud/files/') && !path.endsWith('/list')) || path === '/api/upload' || path === '/api/file') {
      res.once('close', power.hold(item));
    }
    forward(req, res, grant);
  }
  const server = http.createServer((req, res) => {
    route(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      json(res, { error: error.status ? error.message : '服务请求失败，请检查实例状态' }, error.status || 502);
    });
  });
  // 大文件按流转发，使用空闲超时而非整次上传的总时限。
  server.requestTimeout = 0;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.headers.upgrade?.toLowerCase() !== 'websocket') return socket.destroy();
    try {
      const sandbox = sandboxGrant(req, true);
      if (sandbox) return forward(req, socket, sandbox, head, true);
      const grant = grants.get(cookie(req));
      if (!valid(grant) || req.headers.host !== site(grant.item, grant.session) || req.headers.origin !== `${origin.protocol}//${req.headers.host}`) return socket.destroy();
      forward(req, socket, grant, head);
    } catch { socket.destroy(); }
  });
  server.once('listening', schedule);
  server.on('close', () => { clearInterval(timer); clearInterval(scheduler); mcp.close(); });
  return server;
}
