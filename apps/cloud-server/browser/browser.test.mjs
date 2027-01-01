import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createBrowserStreams } from '../../../plugins/lan-remote-control/server/browser-streams.cjs';
import { browserPreview, createBrowser } from './index.mjs';

// 真实子进程和 fd 3/4，模拟 CDP 对端，不启动浏览器、不访问网络。
const fake = `#!/usr/bin/env node
import { appendFileSync, writeSync } from 'node:fs';
import { Socket } from 'node:net';
const log = data => appendFileSync('calls', JSON.stringify(data) + '\\n');
log({ pid: process.pid, args: process.argv.slice(2), home: process.env.HOME });
const send = data => writeSync(4, JSON.stringify(data) + '\\0');
const urls = new Map();
let left = '';
new Socket({fd: 3}).setEncoding('utf8').on('data', chunk => {
  const parts = (left + chunk).split('\\0');
  left = parts.pop();
  for (const part of parts) {
    const { id, sessionId, method, params } = JSON.parse(part);
    log({ sessionId, method, params });
    let result = {};
    if (method === 'Browser.close') process.exit(0);
    if (method === 'Target.createTarget') result.targetId = String(id);
    if (method === 'Target.attachToTarget') result.sessionId = params.targetId;
    if (method === 'Page.navigate') {
      urls.set(sessionId, params.url);
      result.loaderId = 'loader';
      send({ sessionId, method: 'Page.frameStoppedLoading', params: { frameId: sessionId } });
    }
    if (method === 'Page.getNavigationHistory') result = { currentIndex: 0, entries: [{url: urls.get(sessionId), title: '测试'}] };
    if (method === 'Page.captureScreenshot') result.data = 'YWJj';
    if (method === 'Page.startScreencast') send({ sessionId, method: 'Page.screencastFrame', params: {
      sessionId: 3, data: 'YWJj', metadata: { deviceWidth: 800, deviceHeight: 600 }
    }});
    if (method === 'Runtime.evaluate') {
      if (params.expression === '下载') send({ method: 'Browser.downloadWillBegin', params: { guid: 'd' } });
      if (params.expression === '完成') send({ method: 'Browser.downloadProgress', params: { guid: 'd', state: 'completed' } });
      result.result = { value: urls.get(sessionId) };
    }
    send({id, result, sessionId});
  }
});`;

function fixture(t, options = {}) {
  const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR, 'browser-'));
  const executable = join(root, 'fake.mjs');
  writeFileSync(executable, fake, { mode: 0o755 });
  const events = [];
  const host = { call: async (method, { id }) => ({ session: { projectPath: join(root, id) } }) };
  const browser = createBrowser({ root, executable, host, emit: (...event) => events.push(event), isBusy: () => false, ...options });
  t.after(async () => { await browser.stop(); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, 'home/.pi-desktop/chromium/calls');
  const calls = () => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const closed = () => calls().some(call => call.method === 'Browser.close');
  return Object.assign(browser, { root, events, calls, closed });
}

const nav = { action: 'navigate', url: 'localhost:8080' };
const evaluate = expression => ({ action: 'evaluate', expression });
const start = { action: 'start', width: 800, height: 600 };

test('按需启动、实例 profile 隔离、会话独立、关闭清理', async t => {
  const a = fixture(t), b = fixture(t);
  assert.equal(await a.invoke('other', []), undefined);
  assert.equal(await a.invoke(IPC.invoke.browserGetState, []), null);
  assert.deepEqual(await a.invoke(IPC.invoke.browserGetPages, [{ sessionId: 's' }]), []);
  assert.equal(a.tools[0].name, 'plugin_pi_browser_Browser');
  assert(!a.calls().length);
  await Promise.all([a.execute('s', nav), b.execute('s', nav),
    a.invoke(IPC.invoke.browserNavigate, [{ sessionId: 't', url: 'https://a.invalid' }])]);
  for (const host of [a, b]) {
    const launches = host.calls().filter(call => call.pid);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].home, join(host.root, 'home'));
    assert(launches[0].args.includes(`--user-data-dir=${host.root}/home/.pi-desktop/chromium/profile`));
    assert(!launches[0].args.includes('--no-sandbox'));
    assert(host.events.some(([channel]) => channel === IPC.event.browserPreview));
  }
  assert.equal((await a.execute('s', evaluate('location'))).result, 'http://localhost:8080/');
  assert.equal((await a.execute('t', evaluate('location'))).result, 'https://a.invalid/');
  assert.equal((await a.execute('t', { action: 'screenshot' })).images[0].data, 'YWJj');
  await assert.rejects(a.execute('t', { action: 'cdp', method: 'Browser.close' }), /not allowed/);
  await Promise.all([a.stop(), a.stop()]);
  assert(a.closed() && !b.closed());
  assert.throws(() => process.kill(a.calls()[0].pid, 0), { code: 'ESRCH' });
  await assert.rejects(a.execute('s', nav), /停止/);
});

test('任务与下载占用期间不回收，空闲回收后重新打开原页面', async t => {
  let busy = true;
  const a = fixture(t, { idleMs: 60, isBusy: id => busy && id === 's' });
  await a.execute('s', nav);
  await wait(140);
  assert(!a.closed());
  await a.execute('s', evaluate('下载'));
  busy = false;
  await wait(140);
  assert(!a.closed());
  await a.execute('s', evaluate('完成'));
  await t.waitFor(() => assert(a.closed()));
  assert.equal((await a.execute('s', evaluate('location'))).result, 'http://localhost:8080/');
  assert.equal(a.calls().filter(call => call.pid).length, 2);
});

test('原始远控流：取帧、输入、投射占用、断连释放', async t => {
  const a = fixture(t, { idleMs: 60 });
  const output = [], inFlight = new Set();
  const conn = { streams: new Map(), ws: { send: msg => output.push(msg) } };
  const streams = createBrowserStreams({ inFlight, activeConnection: () => true, sendWs: (_, msg) => output.push(msg),
    ipcInvoke: async (channel, args) => ({ ok: true, data: await a.invoke(channel, args) }), log: assert.fail });
  const send = request => streams.receive(conn, { id: 1, sessionId: 's', request });
  await send(start);
  assert.equal(output[0].started, true);
  await wait(140);
  assert(!a.closed());
  await send({ action: 'next' });
  assert.equal(output[1].subarray(4 + output[1].readUInt32BE()).toString(), 'abc');
  await send({ action: 'text', text: '输入', method: 'Browser.close' });
  assert(a.calls().some(call => call.method === 'Input.insertText' && call.params.text === '输入'));
  streams.close(conn);
  await Promise.all(inFlight);
  await t.waitFor(() => assert(a.closed()));
  assert(a.calls().some(call => call.method === 'Page.stopScreencast'));
});

test('代理切换不打断已有投射，释放后下一次使用生效', async t => {
  const a = fixture(t);
  const stream = payload => a.invoke(IPC.invoke.remotePluginView, [{ op: 'browser', sessionId: 's', streamId: '1', payload }]);
  assert(!a.busy());
  assert.throws(() => a.setProxy('http://user:pass@localhost:8888'), /代理/);
  assert.deepEqual(a.setProxy('socks5://localhost:9000'), { deferred: false });
  await assert.rejects(a.execute('s', evaluate('location'), 'plan'), /模式/);
  assert(!a.calls().length);
  await stream(start);
  assert(a.busy());
  assert(a.calls()[0].args.includes('--proxy-server=socks5://localhost:9000'));
  assert.deepEqual(a.setProxy(''), { deferred: true });
  assert.equal((await stream({ action: 'next' })).data, 'YWJj');
  assert(!a.closed());
  await stream({ action: 'stop' });
  assert(!a.busy());
  await a.execute('s', nav);
  assert(a.calls().filter(call => call.pid)[1].args.includes('--no-proxy-server'));
});

const chrome = process.env.CHROMIUM_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium');

test('真实 Chromium：HTML 预览、相对资源、隔离、截图和关闭', { skip: !existsSync(chrome) }, async t => {
  const host = { call(method, { id }) {
    assert.equal(method, 'session.get');
    return { session: { projectPath: id === 'outside' ? b.root : project } };
  } };
  const a = fixture(t, { host, executable: chrome, proxy: 'http://127.0.0.1:1' });
  const b = fixture(t);
  const project = join(a.root, 'workspace');
  const dir = join(project, '页面');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '首页 #1.html');
  writeFileSync(file, '<link rel="stylesheet" href="a.css?v=1"><script type="module" src="模块.js"></script><p>测试</p>');
  writeFileSync(join(dir, 'a.css'), 'p { color: red }');
  writeFileSync(join(dir, '模块.js'), 'document.title = "已加载"');
  writeFileSync(join(b.root, 'other.html'), '其他实例');
  writeFileSync(join(project, 'private.txt'), '上级目录');
  symlinkSync(join(b.root, 'other.html'), join(dir, 'escape.html'));
  symlinkSync(join(project, 'private.txt'), join(dir, 'escape.txt'));
  const preview = browserPreview(a);
  for (const path of ['', '页面/escape.html', '../fake.mjs', join(b.root, 'other.html')]) {
    assert.equal((await preview({ sessionId: 's', args: { path } })).isError, true);
  }
  await assert.rejects(a.execute('outside', { action: 'navigate', path: 'other.html' }), /实例/);
  const profile = join(a.root, 'home/.pi-desktop/chromium/profile');
  assert(!existsSync(profile));
  const result = await preview({ sessionId: 's', args: { path: '页面/首页 #1.html' } });
  assert.equal(result.ok, true, result.content);
  const read = async expression => (await a.execute('s', evaluate(expression))).result;
  assert.equal(await read('document.title'), '已加载');
  assert.equal(await read('getComputedStyle(document.querySelector("p")).color'), 'rgb(255, 0, 0)');
  for (const path of ['escape.html', 'escape.txt', '..%2Fprivate.txt']) {
    assert.equal(await read(`fetch('${path}').then(r => r.text(), () => '拒绝')`), '拒绝');
  }
  const { state } = await a.execute('s', { action: 'navigate', path: file });
  assert.match(state.url, /^https:\/\/[\w-]+\.preview\.invalid\//);
  assert(a.events.some(([channel, data]) => channel === IPC.event.browserPreview && data.url === state.url));
  await assert.rejects(a.execute('another', { action: 'navigate', url: state.url }), /ACCESS_DENIED/);
  const scratch = join(a.root, 'home/.pi-desktop/scratch/another');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, 'test.html'), '<title>独立会话</title>');
  await a.execute('another', { action: 'navigate', path: 'test.html' });
  assert.equal((await a.execute('another', evaluate('document.title'))).result, '独立会话');
  assert.equal(await read('document.title'), '已加载');
  const shot = await a.execute('s', { action: 'screenshot' });
  assert.equal(Buffer.from(shot.images[0].data, 'base64').readUInt16BE(), 0xffd8);
  writeFileSync(join(dir, '模块.js'), 'document.title = "已刷新"');
  await t.waitFor(async () => assert.equal(await read('document.title'), '已刷新'), { timeout: 5000 });
  const pid = Number(readlinkSync(join(profile, 'SingletonLock')).split('-').at(-1));
  assert(pid > 0);
  process.kill(pid, 0);
  assert(!existsSync(join(profile, 'DevToolsActivePort')));
  await a.stop();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('范围切换释放越界页面，禁用后工具、预览、投射和页面状态同步失效', async t => {
  const a = fixture(t);
  await a.execute('s', nav);
  await a.execute('t', nav);
  await a.configure({ enabled: true, scope: { mode: 'projects', projects: [join(a.root, 's')] } }, 'scope');
  assert(a.calls().some(c => c.method === 'Target.closeTarget'));
  assert.equal(await a.invoke(IPC.invoke.browserGetState, [{ sessionId: 't' }]), null);
  await assert.rejects(a.invoke(IPC.invoke.browserNavigate, [{ sessionId: 't', url: nav.url }]), /未启用/);
  await assert.rejects(a.invoke(IPC.invoke.remotePluginView, [{ op: 'browser', sessionId: 't', streamId: 'a', payload: start }]), /未启用/);
  assert.equal((await a.execute('s', evaluate('location'))).result, 'http://localhost:8080/');
  await a.configure({ enabled: false }, 'disable');
  assert(a.closed());
  assert.deepEqual(a.tools, []);
  assert.equal((await browserPreview(a)({ sessionId: 's', args: { path: 'a.html' } })).isError, true);
  await a.configure({ enabled: true }, 'enable');
  assert.equal(a.tools.length, 1);
  assert.deepEqual(await a.invoke(IPC.invoke.browserGetPages, [{ sessionId: 's' }]), []);
});
