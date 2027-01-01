import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fetch as undiciFetch, getGlobalDispatcher } from 'undici';
import { SocketReader } from '../../../packages/agent-runtime/dist/socks5.js';
import { createNetwork } from './index.mjs';

const initial = { default: 'direct', browser: '', model: '' };
async function fixture(t) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-network-'));
  const models = [], browsers = [];
  const agent = { sidecar: { async call(method, { networkProxy }) {
    assert.equal(method, 'sidecar.configure');
    models.push(networkProxy);
  } } };
  const browser = { setProxy(url) { browsers.push(url); } };
  const start = () => createNetwork({ root, agent, browser });
  const network = await start();
  t.after(async () => {
    await network.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { root, path: join(root, 'cloud-routes.json'), start, network, models, browsers, browser, agent };
}

test('按有效线路热更新，原子保存后重启可恢复，损坏配置不降级', async t => {
  const { network, path, models, browsers, start } = await fixture(t);
  const proxy = 'socks5h://127.0.0.1:9444';
  const next = { ...initial, default: proxy };
  assert.deepEqual(await network.routes(next), { ok: true });
  assert.deepEqual(models, [{ mode: 'direct' }, { mode: 'custom', url: proxy }]);
  assert.deepEqual(browsers, ['', 'socks5://127.0.0.1:9444']);
  await network.routes({ ...next, model: 'direct' });
  assert.equal(browsers.length, 2);
  const saved = { ...next, model: 'direct', browser: 'direct' };
  await network.routes(saved);
  assert.equal(models.length, 3);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await network.stop();
  await (await start()).stop();
  assert.deepEqual(models.at(-1), { mode: 'direct' });
  assert.equal(browsers.at(-1), '');
  await writeFile(path, '{');
  await assert.rejects(start(), /无法读取/);
});

test('失败回滚两端并清理临时文件，后续任务仍可提交', async t => {
  const { root, network, path, models, browser, browsers, agent } = await fixture(t);
  await network.routes(initial);
  const proxy = 'http://127.0.0.1:7890';
  browser.setProxy = url => { browsers.push(url); if (url) throw new Error('内部错误'); };
  await assert.rejects(network.routes({ ...initial, default: proxy }), { status: 500 });
  assert.deepEqual(browsers.slice(-2), [proxy, '']);
  assert.deepEqual(models.at(-1), { mode: 'direct' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), initial);
  assert.deepEqual(await readdir(root), ['cloud-routes.json']);
  await assert.rejects(network.routes({ default: 'direct' }), { status: 400 });
  await assert.rejects(network.probe({ url: 'bad' }), { status: 400 });
  const call = agent.sidecar.call;
  agent.sidecar.call = async () => { agent.sidecar.call = call; throw new Error('内部错误'); };
  const next = { ...initial, model: proxy };
  await Promise.all([assert.rejects(network.routes(next), { status: 500 }), network.routes(next)]);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), next);
});

test('提交前临时文件丢失会撤销已应用的换线', async t => {
  const { root, network, path, models, browser, browsers } = await fixture(t);
  await network.routes(initial);
  browser.setProxy = async url => {
    browsers.push(url);
    if (url) await rm(join(root, (await readdir(root)).find(name => name.endsWith('.tmp'))));
  };
  await assert.rejects(network.routes({ ...initial, default: 'http://127.0.0.1:3128' }), { status: 500 });
  assert.equal(browsers.at(-1), '');
  assert.deepEqual(models.at(-1), { mode: 'direct' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), initial);
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

function probeTarget(t, target) {
  const prev = process.env.CK_CLOUD_PROBE_URL;
  process.env.CK_CLOUD_PROBE_URL = target;
  t.after(() => {
    if (prev === undefined) delete process.env.CK_CLOUD_PROBE_URL;
    else process.env.CK_CLOUD_PROBE_URL = prev;
  });
}

test('回环探测区分代理、直连及凭据中继，代理失效不回退直连', async t => {
  const original = getGlobalDispatcher();
  const { network, browsers, browser } = await fixture(t);
  const target = await listen(t, createServer((req, res) => res.end('{"ip":"::1"}')));
  probeTarget(t, target);
  const proxy = createServer((req, res) => res.end('192.0.2.1'));
  let auth;
  proxy.on('connect', (req, socket) => {
    auth = req.headers['proxy-authorization'];
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n192.0.2.1'));
  });
  const url = await listen(t, proxy);
  await network.routes({ default: url, model: 'direct', browser: url.replace('//', '//a:b@') });
  assert.match(browsers.at(-1), /^socks5:\/\/127\.0\.0\.1:\d+$/);
  const result = await network.probe({});
  assert.equal(result.ip, '192.0.2.1');
  assert.ok(result.ms >= 0);
  assert.equal(auth, 'Basic YTpi');
  assert.equal((await network.probe({ url: 'direct' })).ip, '::1');
  assert.equal(await (await network.defaultFetch(target)).text(), '192.0.2.1');
  assert.deepEqual(await (await network.modelFetch(target)).json(), { ip: '::1' });
  await network.routes({ default: url, model: browsers.at(-1), browser: url.replace('//', '//a:b@') });
  assert.equal(await (await network.modelFetch('http://model.invalid')).text(), '192.0.2.1');
  assert.equal(auth, 'Basic YTpi');
  browser.setProxy = () => ({ deferred: true });
  await network.routes(initial);
  await assert.rejects(network.probe({}), { status: 502 });
  browser.setProxy = () => ({ deferred: false });
  assert.equal((await network.probe({})).ip, '::1');
  proxy.close();
  await assert.rejects(network.probe({ url }), { status: 502 });
  assert.equal(getGlobalDispatcher(), original);
});

test('SOCKS 三种地址均由上游解析域名，探测、中继与模型传递解码后的凭据', async t => {
  const { network, browsers } = await fixture(t);
  const target = 'http://model.invalid:8080';
  const received = [];
  const proxy = await listen(t, createTcpServer(async socket => {
    const reader = new SocketReader(socket);
    const read = n => reader.readExact(n);
    const field = async () => (await read((await read(1))[0])).toString();
    const methods = await read((await read(2))[1]);
    assert.ok(methods.includes(2));
    socket.write(Buffer.from([5, 2]));
    assert.equal((await read(1))[0], 1);
    const user = await field(), pass = await field();
    socket.write(Buffer.from([1, 0]));
    assert.deepEqual([...await read(4)], [5, 1, 0, 3]);
    received.push([user, pass, await field(), (await read(2)).readUInt16BE()]);
    socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
    await reader.readUntil(Buffer.from('\r\n\r\n'));
    reader.dispose();
    socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n192.0.2.9');
  }));
  probeTarget(t, target);
  for (const scheme of ['socks', 'socks5', 'socks5h']) {
    const url = proxy.replace('http://', `${scheme}://a%40b:p%3Ass@`);
    await network.routes({ ...initial, browser: url, model: url });
    assert.match(browsers.at(-1), /^socks5:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await network.probe({ url })).ip, '192.0.2.9');
    assert.equal((await network.probe({})).ip, '192.0.2.9');
    assert.equal(await (await network.modelFetch(target)).text(), '192.0.2.9');
    assert.deepEqual(received.splice(0), Array(3).fill(['a@b', 'p:ss', 'model.invalid', 8080]));
  }
});

test('受管宿主在插件加载前生效，保留本地旁路、模型与探测，换线失败不影响旧线路，停止恢复', async t => {
  const original = getGlobalDispatcher(), nativeFetch = globalThis.fetch;
  const { root, browser, agent, network: dev } = await fixture(t);
  const target = 'http://catalog.invalid/';
  const local = await listen(t, createServer((req, res) => res.end('127.0.0.1')));
  const proxy = ip => {
    const server = createServer((req, res) => res.end(ip));
    server.on('connect', (req, socket) => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      socket.once('data', () => socket.end(`HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n${ip}`));
    });
    return listen(t, server);
  };
  const a = await proxy('192.0.2.1'), b = await proxy('192.0.2.2');
  const routes = { default: a, model: b, browser: 'direct' };
  await dev.routes(routes);
  assert.equal(getGlobalDispatcher(), original);
  await dev.stop();
  const network = await createNetwork({ root, managed: true });
  t.after(() => network.stop());
  assert.equal(await (await nativeFetch(new Request(target))).text(), '192.0.2.1');
  await network.attach({ agent, browser });
  assert.equal(await (await undiciFetch(target)).text(), '192.0.2.1');
  assert.equal(await (await fetch(local)).text(), '127.0.0.1');
  assert.equal(await (await network.modelFetch(target)).text(), '192.0.2.2');
  probeTarget(t, local);
  assert.equal((await network.probe({})).ip, '127.0.0.1');
  assert.equal((await network.probe({ url: b })).ip, '192.0.2.2');
  browser.setProxy = url => { if (url) throw new Error('浏览器不可用'); };
  await assert.rejects(network.routes({ ...routes, default: b, browser: b }), { status: 500 });
  assert.equal(await (await fetch(target)).text(), '192.0.2.1');
  await network.routes({ ...routes, default: b });
  assert.equal(await (await nativeFetch(target)).text(), '192.0.2.2');
  await network.stop();
  assert.equal(getGlobalDispatcher(), original);
  assert.equal(globalThis.fetch, nativeFetch);
});
