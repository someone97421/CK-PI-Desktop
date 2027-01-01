import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { HostProcess } from '../../../packages/host-runtime/dist/index.js';
import { IPC } from '../../../packages/shared/dist/index.js';
import { PluginRuntime } from '../host-modules.mjs';
import { createCatalog } from '../web/providers.mjs';
import { createCompletionEvents, createCompletionServices } from './index.mjs';

test('桌面内置标题与追问插件通过宿主读取会话、补全并返回真实插件结果', async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-completion-'));
  const dataDir = join(root, '.pi-desktop');
  await mkdir(dataDir);
  const desktop = resolve(import.meta.dirname, '../../desktop');
  const title = 'net.aiuo.session-title';
  const follow = 'ck.follow-up';
  const bundled = join(desktop, 'resources/plugins');
  const env = { HOME: root, PI_DESKTOP_DATA_DIR: dataDir, PI_DESKTOP_BUILTIN_PLUGINS_DIR: bundled,
    PI_DESKTOP_PLUGIN_MARKET_URL: 'file:///nonexistent-offline-catalog.json', PI_DESKTOP_ELECTRON_PID: undefined,
    PI_DESKTOP_AGENTS_DIR: undefined, PI_DESKTOP_REOPEN_DB: undefined };
  const host = new HostProcess({ dataDir, env,
    onStderr: text => process.stderr.write(text),
    binaryPath: process.env.PI_HOST_CORE_BIN ?? resolve(import.meta.dirname, '../../../target/release/pi-desktop-host-core') });
  const calls = [];
  const secretValue = crypto.randomUUID();
  const endpoint = createServer(async (req, res) => {
    const body = await json(req);
    calls.push({ body, authorized: req.headers.authorization === `Bearer ${secretValue}` });
    const content = JSON.stringify(body.messages).includes('suggestions')
      ? JSON.stringify({ suggestions: ['如何验证结果？', '请提供一个例子。'] }) : 'Title: 测试会话。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: crypto.randomUUID(), object: 'chat.completion.chunk', model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  let runtime;
  t.after(async () => {
    endpoint.close();
    try { await runtime?.disposeAll(); }
    finally { await host.dispose(); await rm(root, { recursive: true, force: true }); }
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  await host.handshake();
  await host.call('workspace.set', { path: root });
  const { provider } = await host.call('providers.create', { name: '回环', vendorKey: 'custom', secretValue,
    baseUrl: `http://127.0.0.1:${endpoint.address().port}/v1`, apiStyle: 'chat_completions', models: [{ id: 'model' }] });
  const events = [];
  const pending = new Set();
  const services = createCompletionServices({ host, dataDir, catalog: createCatalog(), log: console.log,
    emit: (...args) => events.push(args), hasPendingBackgroundWork: id => pending.has(id) });
  const models = await services.listModels();
  assert.equal(models[0].key, `${provider.id}/model`);
  assert.ok(!JSON.stringify(models).includes(secretValue));
  await assert.rejects(services.complete({ modelKey: 'missing/model' }), { code: 'MODEL_NOT_CONFIGURED' });
  assert.equal(calls.length, 0);
  class TestRuntime extends PluginRuntime {
    pluginDataDir(id) { return join(dataDir, 'plugins', 'data', id); }
  }
  runtime = new TestRuntime({ ...services, getWorkspacePath: () => root,
    hostEntry: join(desktop, 'electron/main/plugin-host-process.mjs'),
    spawnProcess({ entry, pluginPath }) {
      const execArgv = ['--import', new URL('./bundled-entry.mjs', import.meta.url).href];
      const child = fork(entry, [], { cwd: pluginPath, execArgv, serialization: 'advanced', env });
      return { postMessage: message => child.send(message), kill: () => child.kill(),
        onMessage: fn => child.on('message', fn), onExit: fn => child.once('close', fn) };
    },
  });
  for (const id of [title, follow]) {
    const { plugin } = await host.call('plugins.enable', { id });
    await runtime.loadFromPath(plugin.path, plugin.permissions, { expectedPluginId: id });
  }
  const { session } = await host.call('session.create', { projectPath: root, mode: 'chat', providerId: provider.id, modelId: 'model' });
  const sessionId = session.id;
  const sessions = new Map();
  const relay = createCompletionEvents({ runtime, sessions, active: (id, project) => project === root });
  const suggestions = () => runtime.callRenderer(follow, 'suggestions.get', { sessionId });
  async function turn() {
    const { turnId } = await host.call('session.beginTurn', { sessionId, providerId: provider.id, modelId: 'model' });
    sessions.set(sessionId, { projectPath: root });
    for (const role of ['user', 'assistant']) {
      const message = { role, id: `${role}-${turnId}`, content: role === 'user' ? '测试问题' : '这是测试回答',
        createdAt: new Date().toISOString(), status: 'complete' };
      await host.call('session.appendMessage', { sessionId, turnId, message });
      relay.onEvent({ sessionId, turnId, event: { type: 'message_end', message } });
    }
    await host.call('session.endTurn', { turnId, status: 'completed' });
    relay.onTurnEnded({ sessionId, turnId, reason: 'completed', settled: true });
    sessions.delete(sessionId);
    return turnId;
  }
  const first = await turn();
  await t.waitFor(async () => {
    assert.equal(events[0]?.[0], IPC.event.sessionsChanged);
    assert.equal((await suggestions()).status, 'ready');
  }, { timeout: 5000 });
  assert.equal((await host.call('session.getMetadata', { id: sessionId })).session.title, '测试会话');
  const result = await suggestions();
  assert.equal(result.anchorMessageId, `assistant-${first}`);
  assert.deepEqual(result.suggestions, ['如何验证结果？', '请提供一个例子。']);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ body, authorized }) => authorized && body.model === 'model' && JSON.stringify(body.messages).includes('测试问题')));
  pending.add(sessionId);
  const second = await turn();
  await t.waitFor(async () => {
    const next = await suggestions();
    assert.equal(next.turnId, second);
    assert.equal(next.status, 'idle');
  });
  assert.equal(calls.length, 2);
});

test('仅向项目内插件发送主轮次事件，插话等待写入确认，结算失败不触发完成', () => {
  const events = [];
  const sessions = new Map([['s', { turnId: 't', projectPath: 'p' }]]);
  const runtime = { broadcastEvent(name, [payload], filter) {
    assert.equal(filter('enabled'), true);
    assert.equal(filter('disabled'), false);
    events.push([name, payload]);
  } };
  const relay = createCompletionEvents({ runtime, sessions, active: (id, path) => path === 'p' && id === 'enabled' });
  const turn = { sessionId: 's', turnId: 't' };
  const message = { id: 'm', role: 'user', steering: true };
  const event = { type: 'message_end', message };
  relay.onEvent({ ...turn, event, parentToolCallId: 'child' });
  relay.onEvent({ ...turn, event, turnId: 'old' });
  assert.equal(events.length, 0);
  relay.onEvent({ ...turn, event });
  assert.deepEqual(events, [['session:turnStarted', turn]]);
  relay.onEvent({ ...turn, event: { type: 'user_message_persisted', message } });
  relay.onTurnEnded({ ...turn, reason: 'completed', settled: false });
  assert.deepEqual(events.slice(1), [
    ['session:userMessagePersisted', { ...turn, messageId: 'm' }],
    ['session:turnEnded', { ...turn, reason: 'error' }],
  ]);
});
