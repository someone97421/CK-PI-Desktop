import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createTerminal } from './index.mjs';

test('云端工作面板与终端工具共享真实 PTY，按项目隔离，SSH 档案重启后保留', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-terminal-'));
  const dataDir = join(root, 'home', '.pi-desktop');
  const projects = { a: join(root, 'a'), b: join(root, 'b') };
  await Promise.all([dataDir, ...Object.values(projects)].map(dir => mkdir(dir, { recursive: true })));
  const host = { async call(method, args) {
    if (method === 'plugins.list') return { plugins: [] };
    assert.equal(method, 'session.get');
    return { session: { projectPath: projects[args.id] } };
  } };
  const start = () => createTerminal({ root, dataDir, host, emit: () => {} });
  let terminal;
  t.after(async () => {
    try { await terminal?.stop(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  terminal = await start();
  const view = input => terminal.invoke(IPC.invoke.remotePluginView, [{
    pluginId: 'cc.fee.pi-terminal', viewId: 'terminal', sessionId: 'a', ...input,
  }]);
  const panel = (channel, payload, sessionId = 'a') => view({ op: 'invoke', channel, payload, sessionId });
  const tool = (action, args, mode) => terminal.execute('a', 'plugin_cc_fee_pi_terminal_session', { action, ...args }, mode);
  assert.equal(terminal.tools.length, 8);
  assert.equal(await view({ op: 'open', pluginId: 'pi.browser' }), undefined);
  assert.equal(await panel('workspace.get'), undefined);
  const opened = await view({ op: 'open' });
  assert.equal(opened.capabilities.terminalLinks, true);
  assert.match((await view({ op: 'asset', path: opened.entry })).contentType, /^text\/html/);
  await assert.rejects(view({ op: 'asset', path: 'views/../main.js' }));
  assert.equal(await terminal.busy(), false);
  const saved = await panel('term.profile.save', { name: 'offline', host: 'example.invalid', user: 'test', auth: 'agent' });
  assert.equal(saved.ok, true, saved.message);
  assert.equal((await panel('term.session.open', { kind: 'ssh', profileId: 'missing' })).code, 'NOT_FOUND');
  await assert.rejects(tool('create', {}, 'plan'));
  await panel('term.settings.set', { settings: { defaultShell: '/bin/sh' } });
  const local = await panel('term.session.open', { kind: 'local' });
  assert.equal(local.ok, true, local.message);
  assert.equal(local.relay, null);
  const id = local.session.id;
  assert.equal((await tool('list')).live, 1);
  assert.equal((await panel('term.sessions.list', {}, 'b')).sessions.length, 0);
  assert.equal(await terminal.busy(), true);
  const data = Buffer.from('echo "here:$PWD home:$HOME"\r').toString('base64');
  assert.equal((await panel('term.input', { id, data })).ok, true);
  let output = '';
  for (let i = 0; i < 40; i++) {
    const { chunks } = await panel('term.read', { id });
    output = chunks.map(chunk => Buffer.from(chunk.data, 'base64').toString()).join('');
    if (output.includes(`here:${projects.a} home:${join(root, 'home')}`)) break;
    await delay(50);
  }
  assert.ok(output.includes(`here:${projects.a} home:${join(root, 'home')}`));
  assert.equal((await tool('close', { sessionId: id })).ok, true);
  assert.equal(await terminal.busy(), false);
  assert.equal((await tool('create', { kind: 'local' })).ok, true);
  assert.equal(await terminal.busy(), true);
  await Promise.all([terminal.stop(), terminal.stop()]);
  terminal = await start();
  assert.equal((await panel('term.profile.list')).profiles[0].id, saved.profile.id);
  assert.equal((await panel('term.sessions.list')).sessions.length, 0);
  assert.equal(await terminal.busy(), false);
});
