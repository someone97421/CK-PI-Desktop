import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { IPC } from '../../../packages/shared/dist/index.js';
import { files } from '../../../docker/agent/cloud-overlay/files/service/files.mjs';
import { instanceConfigFiles } from '../control.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'config-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = { enterToSend: true, networkProxy: { mode: 'direct' } };
  const events = [];
  const provider = { id: 'one', name: '示例', hasSecret: true };
  const host = { async call(method, patch) {
    if (method === 'settings.get') return { ...settings };
    if (method === 'settings.set') { Object.assign(settings, patch); return { ok: true }; }
    if (method === 'providers.list') return { providers: [provider] };
    if (method === 'providers.getSecret') return { value: 'fixture-only' };
    if (method === 'providers.update') return { provider };
    throw new Error(method);
  } };
  const config = instanceConfigFiles({ host, dataDir: join(root, '.pi-desktop'), emit: channel => events.push(channel) });
  async function post(action, input) {
    const req = Readable.from([Buffer.from(typeof input === 'string' ? input : JSON.stringify(input))]);
    req.method = 'POST';
    req.url = `/_cloud/files/config-${action}`;
    const headers = new Map();
    const res = { statusCode: 200, setHeader: headers.set.bind(headers), removeHeader: headers.delete.bind(headers),
      end(body) { this.body = JSON.parse(body); } };
    await files(req, res, [], undefined, config);
    assert.equal(headers.get('Cache-Control'), 'no-store');
    if (res.statusCode !== 200) throw new Error(res.body.error);
    return res.body;
  }
  return { settings, events, post, path: join(root, '.pi/agent/AGENTS.md') };
}

const file = { kind: 'this-is-a-agent.config', version: 2, general: { enterToSend: false } };

test('超过普通 IPC 大小的配置直接上传，先预览再写入本实例，导出可再次导入', async t => {
  const { post, path, events, settings } = await fixture(t);
  const instructions = '测试内容'.repeat(30000);
  const preview = await post('preview', { ...file, instructions, network: { networkProxy: { mode: 'system' } } });
  assert.equal(preview.count, 2);
  assert.equal(preview.conflicts.length, 1);
  assert.ok(!JSON.stringify(preview).includes('测试内容'));
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal(settings.enterToSend, true);
  const result = await post('apply', { id: preview.id, mode: 'merge' });
  assert.equal(result.applied, 2);
  assert.equal(result.skipped, 1);
  assert.equal(settings.enterToSend, false);
  assert.equal(settings.networkProxy.mode, 'direct');
  assert.equal(await readFile(path, 'utf8'), instructions);
  assert.deepEqual(events, [IPC.event.settingsChanged, IPC.event.pluginChanged]);
  await assert.rejects(post('apply', { id: preview.id, mode: 'replace' }), /失效/);
  const exported = await post('export', { scopes: ['instructions', 'network'] });
  assert.equal(exported.instructions, instructions);
  assert.equal(exported.network.networkProxy, undefined);
  assert.equal(exported.general, undefined);
  const next = await post('preview', exported);
  assert.equal((await post('apply', { id: next.id, mode: null })).canceled, true);
});

test('无效文件、跨实例确认、取消和仅新增都不会覆盖现有设置', async t => {
  const { post, events, settings } = await fixture(t);
  const other = await fixture(t);
  await assert.rejects(post('preview', '{'), /JSON/);
  await assert.rejects(post('export', { scopes: [] }), /范围/);
  const { id } = await post('preview', file);
  await assert.rejects(other.post('apply', { id, mode: 'merge' }), /失效/);
  await assert.rejects(post('apply', { id, mode: 'unknown' }), /导入方式/);
  assert.equal((await post('apply', { id, mode: null })).canceled, true);
  assert.deepEqual(events, []);
  const next = await post('preview', file);
  assert.equal((await post('apply', { id: next.id, mode: 'skip' })).skipped, 1);
  assert.equal(settings.enterToSend, true);
});

test('提供商入口保留专用格式，不在预览回显凭据，也不接受全量备份', async t => {
  const { post } = await fixture(t);
  const exported = await post('export?providers=1', {});
  assert.equal(exported.kind, 'pi-desktop.providers');
  assert.equal(exported.providers[0].apiKey, 'fixture-only');
  await assert.rejects(post('preview?providers=1', file), /提供商配置文件/);
  const preview = await post('preview?providers=1', exported);
  assert.ok(!JSON.stringify(preview).includes('fixture-only'));
  const result = await post('apply', { id: preview.id, mode: 'replace' });
  assert.equal(result.updated, 1);
  assert.equal(result.failed, 0);
});
