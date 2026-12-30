import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { platform, random } from '../platform.mjs';
import { gateway } from '../gateway.mjs';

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
