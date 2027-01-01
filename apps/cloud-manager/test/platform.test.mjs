import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { platform, random } from '../platform.mjs';
import { dependencyLibrary } from '../dependencies.mjs';
import { gateway } from '../gateway.mjs';
import { cloudMcp } from '../mcp.mjs';

async function setup(t) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const engine = {
    status: async () => ({ status: 'running' }), start: async i => calls.push(['start', i.id]),
    stop: async i => calls.push(['stop', i.id]), remove: async (i, data) => calls.push(['remove', i.id, data]),
    control: async (i, action, config) => calls.push([action, i.id, config]),
  };
  const password = random();
  const app = await platform(dir, engine, 'admin', password);
  const admin = await app.login('admin', password);
  const change = (me, action, input) => app.change(me, action, input, () => {});
  for (const name of ['甲', '乙']) await change(admin, 'user', { name, password });
  const a = await app.login('甲', password), b = await app.login('乙', password);
  for (const owner of [a, b, b]) await change(admin, 'instance', { name: '助手', ownerId: owner.id });
  return { app, admin, a, b, password, calls, change, reload: () => platform(dir, engine) };
}

test('用户只见本人实例；移除重建保留身份；有实例的账号不能误删', async t => {
  const { app, admin, a, b, change, calls } = await setup(t);
  const [one, two] = app.instances;
  assert.equal((await app.state(a)).instances.length, 1);
  assert.equal((await app.state(b)).instances.length, 2);
  await assert.rejects(change(a, 'stop', two), /未找到实例/);
  await assert.rejects(change(a, 'dependencies', { op: 'build' }), /管理员/);
  await assert.rejects(change(a, 'delete-instance', one), /管理员/);
  await assert.rejects(change(admin, 'delete-user', a), /转移/);
  await change(admin, 'remove', one);
  await change(a, 'start', one);
  assert.deepEqual(calls.slice(-2), [['remove', one.id, false], ['start', one.id]]);
  await change(admin, 'delete-instance', one);
  assert.deepEqual(calls.at(-1), ['remove', one.id, true]);
  await change(admin, 'delete-user', a);
  assert.equal(app.user(a.id), undefined);
});

test('代配和自管最后保存生效；私人线路隔离；配置失败不假报成功', async t => {
  const { app, admin, a, b, change, reload, calls } = await setup(t);
  const id = app.instances[0].id;
  const url = 'socks5://user:private@proxy.invalid:1080';
  await change(a, 'proxy', { name: '私人', url });
  const own = await app.state(a);
  const proxy = own.proxies[0].id;
  assert.equal((await app.state(b)).proxies.length, 0);
  for (const secret of [a.digest, 'private', app.instances[0].secret]) assert.ok(!JSON.stringify(own).includes(secret));
  await assert.rejects(change(b, 'routes', { id: app.instances[1].id, default: proxy, browser: '', model: '' }));
  await change(admin, 'routes', { id, default: 'direct', browser: proxy, model: '' });
  assert.equal(calls.at(-1)[2].browser, url);
  await assert.rejects(change(admin, 'instance', { id, name: '转移', ownerId: b.id }), /网络/);
  await change(a, 'routes', { id, default: 'direct', browser: '', model: proxy });
  assert.equal((await reload()).instances[0].routes.model, proxy);
  await assert.rejects(change(a, 'routes', { id, default: 'invalid', browser: '', model: '' }));
  assert.equal(app.instances[0].routes.model, proxy);
});

test('不监听端口：一次性入口、跨实例访问、转移后旧会话与停用账号', async t => {
  const { app, a, b, password } = await setup(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const origin = new URL('https://cloud.example');
  const server = gateway(app, origin, new Map(), async () => random());
  t.after(() => server.emit('close'));
  function send(path, data, cookie, host = origin.host) {
    const req = Readable.from([Buffer.from(typeof data === 'string' ? data : JSON.stringify(data ?? {}))]);
    Object.assign(req, { url: path, method: data ? 'POST' : 'GET', headers: { host, origin: origin.origin, cookie, 'content-type': 'application/json' } });
    return new Promise(resolve => {
      let status, next;
      const res = {
        setHeader(key, value) { if (key === 'Set-Cookie') next = value.split(';')[0]; },
        writeHead(code) { status = code; },
        end(body) { resolve({ status, cookie: next, data: body && JSON.parse(body) }); },
      };
      server.emit('request', req, res);
    });
  }
  const admin = (await send('/api/login', { name: 'admin', password })).cookie;
  const owner = (await send('/api/login', { name: a.name, password })).cookie;
  const [one, two] = app.instances;
  assert.equal((await send('/api/enter', two, owner)).status, 404);
  const { url, ticket } = (await send('/api/enter', one, owner)).data;
  const { host, pathname } = new URL(url);
  const entry = await send(pathname, `ticket=${ticket}`, null, host);
  assert.equal(entry.status, 303);
  assert.equal((await send(pathname, `ticket=${ticket}`, null, host)).status, 403);
  assert.equal((await send('/_cloud/context', null, entry.cookie, host)).status, 200);
  assert.equal((await send('/_cloud/context', null, entry.cookie, host.replace(one.site, two.site))).status, 401);
  assert.equal((await send('/api/instance', { id: one.id, name: one.name, ownerId: b.id }, admin)).status, 200);
  assert.equal((await send('/_cloud/context', null, entry.cookie, host)).status, 404);
  await send('/api/user', { id: a.id, name: a.name, enabled: false }, admin);
  assert.equal((await send('/api/state', null, owner)).status, 401);
});

test('休眠保留到期时间；忙碌、访问和手动停止优先于定时唤醒', async t => {
  const { app, a, calls, change, reload } = await setup(t);
  const [item] = app.instances;
  const now = Date.now();
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const report = { busy: true, nextWakeAt: now + 15 * 60_000 };
  app.engine.control = async () => report;
  app.engine.ready = async () => true;
  await change(a, 'idle', { id: item.id, idleMinutes: 1 });
  calls.length = 0;
  time += 61_000;
  await app.power.sweep();
  assert.equal(item.sleeping, undefined);
  report.busy = false;
  const release = app.power.hold(item);
  await assert.rejects(change(a, 'sleep', item), /使用/);
  release();
  time += 61_000;
  await app.power.sweep();
  assert.equal(item.sleeping.nextWakeAt, report.nextWakeAt - 120_000);
  const restored = await reload();
  time = item.sleeping.nextWakeAt;
  await restored.power.sweep();
  assert.deepEqual(calls, [['stop', item.id], ['start', item.id]]);
  await restored.change(a, 'stop', item, () => {});
  await restored.power.sweep();
  assert.equal(calls.at(-1)[0], 'stop');
  assert.equal(restored.instances[0].sleeping, undefined);
});

test('云 MCP 不为鉴权、工具发现和心跳启动实例；并发业务只启动一次，转移清除凭据', async t => {
  const { app, admin, a, b, calls, change, reload } = await setup(t);
  const [item] = app.instances;
  app.engine.control = async () => ({ busy: false, nextWakeAt: null });
  app.engine.ready = async () => true;
  const origin = new URL('https://cloud.example');
  const connector = cloudMcp(app, origin, () => ({ connect() {}, close() {}, invoke: async () => ({ projects: [] }) }));
  t.after(() => connector.close());
  await connector.panel(item, { channel: 'mcp.configure', input: { enabled: true, oauthEnabled: true } });
  const { keys: [key], keyUrl } = await connector.panel(item, { channel: 'mcp.key.create', input: { name: '测试' } });
  assert.ok(!JSON.stringify(await app.state(a)).includes(key.key));
  const saved = await reload();
  assert.ok(!JSON.stringify(saved.instances).includes(key.key));
  const other = cloudMcp(saved, origin);
  assert.equal((await other.panel(saved.instances[0], { channel: 'mcp.status' })).keys[0].key, key.key);
  other.close();
  await change(a, 'sleep', item);
  calls.length = 0;
  let session;
  async function rpc(method, name, token = key.key) {
    const req = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name } }))]);
    Object.assign(req, { url: '/mcp', method: 'POST', headers: { host: new URL(keyUrl).host,
      'content-type': 'application/json', authorization: `Bearer ${token}`, 'mcp-session-id': session } });
    let status, body;
    await connector.handle(req, { setHeader(k, v) { if (k === 'Mcp-Session-Id') session = v; },
      writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); } });
    return { status, ...body };
  }
  assert.equal((await rpc('initialize', undefined, 'invalid')).status, 401);
  assert.ok((await rpc('initialize')).result.capabilities);
  const list = (await rpc('tools/list')).result.tools.map(tool => tool.name);
  assert.ok(list.includes('instance_status') && !list.includes('instance_sleep'));
  await rpc('ping');
  assert.equal((await rpc('tools/call', 'instance_status')).result.structuredContent.status, 'sleeping');
  assert.ok((await rpc('tools/call', 'instance_wake')).result.isError);
  assert.deepEqual(calls, []);
  const results = await Promise.all([rpc('tools/call', 'list_projects'), rpc('tools/call', 'list_projects')]);
  assert.ok(results.every(r => r.result.structuredContent));
  assert.deepEqual(calls, [['start', item.id]]);
  await app.change(admin, 'instance', { id: item.id, name: item.name, ownerId: b.id }, connector.invalidate);
  await assert.rejects(rpc('ping'), /未开放/);
  assert.deepEqual((await connector.panel(item, { channel: 'mcp.status' })).keys, []);
});

test('公共依赖：构建与发布分离，重启保留清单，回滚不清理在用版本', async t => {
  const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'shared-deps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = { python: 'example', node: '', files: {} };
  const instance = { name: '助手', version: null };
  const manifest = { arch: process.arch, python: '3.11', nodeAbi: process.versions.modules,
    nodeVersion: process.version, packages: [], bytes: 42 };
  const jobs = new Map();
  const engine = {
    async buildDependencies(id, dir) {
      const input = join(dir, 'request.json');
      assert.deepEqual(JSON.parse(readFileSync(input)), source);
      rmSync(input);
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
      writeFileSync(join(dir, 'requirements.lock'), 'example==1');
      jobs.set(id, { result: Promise.withResolvers(), done: Promise.withResolvers() });
    },
    async dependencyBuild(id, remove) {
      const job = jobs.get(id);
      if (remove) return job.done.resolve();
      return job.result.promise;
    },
    sharedRelease: async item => item.version,
  };
  let call = await dependencyLibrary(root, engine, [instance]);
  const publish = id => call({ op: 'publish', id });
  const clean = id => call({ op: 'delete', id });
  async function build(ok) {
    const { releases: [entry] } = await call({ op: 'build', source });
    assert.equal(entry.status, 'building');
    await assert.rejects(publish(entry.id), /成功/);
    const job = jobs.get(entry.id);
    job.result.resolve({ ok, log: '日志', error: '安装失败' });
    await job.done.promise;
    assert.equal(entry.status, ok ? 'ready' : 'failed');
    assert.equal(existsSync(join(root, 'public/releases', entry.id)), false);
    return entry.id;
  }
  const one = await build(true);
  await publish(one);
  const failed = await build(false);
  await assert.rejects(publish(failed), /成功/);
  const two = await build(true);
  assert.equal((await call({ op: 'status' })).current, one);
  await publish(two);
  instance.version = two;
  call = await dependencyLibrary(root, engine, [instance]);
  assert.equal((await call({ op: 'status' })).current, two);
  assert.deepEqual(await call({ op: 'source', id: one }), source);
  assert.deepEqual(await call({ op: 'locks', id: one }), { 'requirements.lock': 'example==1' });
  await publish(one);
  await assert.rejects(clean(one), /当前发布/);
  await assert.rejects(clean(two), /使用此版本/);
  instance.version = one;
  await clean(two);
  assert.equal(existsSync(join(root, 'public/releases', two)), false);
  assert.equal((await publish(null)).current, null);
});
