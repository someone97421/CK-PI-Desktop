import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createMarket } from './market.mjs';

function market({ root, reply, activate } = {}) {
  const handlers = new Map(), calls = [], events = [];
  let notify;
  const host = {
    async call(method, params) {
      calls.push([method, params]);
      return reply?.(method, params);
    },
    onNotification(fn) { notify = fn; return () => { notify = undefined; }; },
  };
  const stop = createMarket({ handlers, host, root, activate, emit: (...args) => events.push(args) });
  return { calls, events, stop, handlers, notify: (...args) => notify?.(...args),
    invoke: (key, input) => handlers.get(IPC.invoke[key])(input) };
}

test('市场按需读取，沿用分页和更新默认值，不接管桌面命令', async () => {
  const { handlers, calls, invoke } = market();
  assert.equal(handlers.has(IPC.invoke.commandPaletteExecute), false);
  assert.deepEqual(calls, []);
  await invoke('marketBrowse', { query: '工具', page: 2, pageSize: -1, seed: 3, url: '忽略' });
  await invoke('marketSearch', { category: '开发' });
  await invoke('marketGetDetail', 'demo');
  await invoke('marketReviews', { pluginId: 'demo', limit: 10, url: '忽略' });
  await invoke('marketCheckUpdates', { refreshRemote: false });
  await invoke('pluginSetAutoUpdate', { id: 'demo', enabled: false, enable: true });
  assert.deepEqual(calls, [
    ['market.browse', { query: '工具', category: '', sort: '', page: 2, pageSize: undefined, seed: 3 }],
    ['market.search', { query: '', category: '开发' }],
    ['market.getDetail', { id: 'demo' }],
    ['market.reviews', { pluginId: 'demo', cursor: undefined, limit: 10, sentiment: undefined, sort: undefined }],
    ['market.checkUpdates', { refreshRemote: false }],
    ['plugins.setAutoUpdate', { id: 'demo', enabled: false }],
  ]);
});

test('安装保留授权，配套包只消费确认过的 reviewId，取消和进度由 Host 决定', async () => {
  const plugin = { id: 'demo', enabled: true, path: '/plugins/demo' };
  const installed = { result: { plugin } };
  const active = [];
  const { invoke, calls, notify, events, stop } = market({
    reply: method => method === 'market.cancelInstall' ? { cancelled: false } : installed,
    activate: async row => active.push(row),
  });
  const params = { id: 'demo', version: '1', enable: true, autoUpdate: false, grantedPermissions: ['agent.tool.register'] };
  await assert.rejects(invoke('marketInstall', { ...params, grantedPermissions: [null] }), /权限/);
  assert.equal(await invoke('marketInstall', { ...params, url: '忽略' }), installed);
  await invoke('marketInstall', { ...params, companionReviewId: 'review' });
  assert.deepEqual(await invoke('marketCancelInstall', { id: 'demo' }), { cancelled: false });
  assert.deepEqual(calls, [
    ['market.install', params],
    ['market.installCompanion', { id: 'demo', reviewId: 'review', grantedPermissions: params.grantedPermissions }],
    ['market.cancelInstall', { id: 'demo' }],
  ]);
  assert.deepEqual(active, [plugin, plugin]);
  const progress = { pluginId: 'demo', phase: 'download' };
  notify('other', progress);
  notify('plugin.installProgress', progress);
  stop();
  notify('plugin.installProgress', progress);
  assert.deepEqual(events, [[IPC.event.pluginInstallProgress, progress]]);
});

test('批量更新默认只更新已授权项，缺少桌面能力时报错但仍刷新其余已更新的插件', async () => {
  const active = [];
  const { invoke, calls } = market({
    reply: () => ({ results: ['desktop', 'other'].map(id => ({ plugin: { id } })) }),
    activate: async ({ id }) => {
      active.push(id);
      if (id === 'desktop') throw new Error('需要桌面视图');
    },
  });
  await assert.rejects(invoke('marketApplyUpdates'), /桌面视图/);
  assert.deepEqual(calls, [['market.applyUpdates', { onlyAuto: true }]]);
  assert.deepEqual(active, ['desktop', 'other']);
});

test('本地包仅允许实例内的普通文件，不能透过链接逃出实例或用目录代替包', async t => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-market-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'data'), dataDir = join(root, 'home', '.pi-desktop');
  await mkdir(dataDir, { recursive: true });
  const path = join(root, 'demo.piplug'), outside = join(dir, 'outside.piplug');
  await writeFile(path, '');
  await writeFile(outside, '');
  await symlink(outside, join(root, 'link.piplug'));
  await mkdir(join(root, 'dir.piplug'));
  const plugin = { id: 'demo', path: join(dataDir, 'plugins', 'demo'), enabled: true };
  const { calls, invoke } = market({ root, reply: () => ({ result: { plugin } }), activate: async row => assert.equal(row, plugin) });
  for (const bad of ['demo.piplug', outside, join(root, 'link.piplug'), join(root, 'dir.piplug')]) {
    await assert.rejects(invoke('pluginInstallFromPackage', { path: bad }), /绝对路径|工作目录|插件包/);
  }
  await invoke('pluginInstallFromPackage', { path, enable: false });
  assert.deepEqual(calls, [['plugins.installFromPackage', { path: await realpath(path), enable: true }]]);
});
