import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { HostProcess, RuntimeService } from '../../../packages/host-runtime/dist/index.js';
import { createSessionConfigurationQueue } from '../../desktop/electron/main/runtime/session-configuration.ts';
import { IPC, PROTOCOL_VERSION } from '../../../packages/shared/dist/index.js';
import { createWebIpc } from './index.mjs';

const binaryPath = process.env.PI_HOST_CORE_BIN ?? resolve(import.meta.dirname, '../../../target/release/pi-desktop-host-core');
const c = IPC.invoke;

async function instance(t) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'web-ipc-'));
  const home = join(root, 'home');
  const dataDir = join(home, '.pi-desktop');
  const workspace = join(root, 'workspace');
  await Promise.all([dataDir, workspace].map(path => mkdir(path, { recursive: true })));
  const host = new HostProcess({ binaryPath, dataDir, onStderr: () => {}, env: {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'),
    PI_DESKTOP_PLUGIN_MARKET_URL: pathToFileURL(join(root, 'absent.json')).href,
    PI_DESKTOP_AGENTS_DIR: undefined, PI_DESKTOP_BUILTIN_PLUGINS_DIR: undefined,
    PI_DESKTOP_ELECTRON_PID: undefined, PI_DESKTOP_REOPEN_DB: undefined,
    CK_CLOUD_SECRET: undefined, PI_SCRATCH_DIR: undefined,
  } });
  t.after(async () => {
    try { await host.dispose(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await host.handshake();
  await host.call('workspace.set', { path: workspace });
  const events = [];
  const runtime = new RuntimeService({ getHost: () => host, log() {} });
  t.after(() => runtime.dispose());
  const calls = [];
  const agent = {
    runtime, busy: id => runtime.isBusy(id),
    configuration: createSessionConfigurationQueue({ getHost: () => host, isTurnActive: () => false, onChanged() {}, log() {} }),
    agentHost: { forgetSession: id => calls.push(['forget', id]) },
    sidecar: {
      clearProjectInstructionRoot: id => calls.push(['root', id]),
      clearVendorAuthBindings: id => calls.push(['auth', id]),
      async call(method, { sessionId }) { calls.push([method, sessionId]); return { ok: true }; },
    },
  };
  const invoke = createWebIpc({ host, agent, root, dataDir, emit: (...args) => events.push(args) });
  const ipc = (name, ...args) => invoke(name, args);
  return { host, ipc, events, workspace, agent, calls };
}

test('改写与下轮准入共用会话锁，运行中或释放失败均不落库', async t => {
  const { host, ipc, agent, calls } = await instance(t);
  const { session: { id } } = await host.call('session.create', { mode: 'agent' });
  const input = { sessionId: id };
  const writes = [
    [c.sessionReplaceMessages, { ...input, messages: [] }], [c.sessionDeleteMessage, { ...input, messageId: 'm' }],
    [c.sessionActivateRevision, { ...input, rootUserId: 'u', revisionIndex: 0 }],
    [c.sessionMoveProject, { ...input, projectPath: null }], [c.sessionDelete, id],
  ];
  const busy = t.mock.method(agent.runtime, 'isBusy', () => true);
  for (const args of writes) await assert.rejects(ipc(...args), { errorCode: 'AGENT_BUSY' });
  assert.deepEqual(calls, []);
  busy.mock.restore();
  const failed = t.mock.method(agent.sidecar, 'call', async () => { throw new Error('释放失败'); });
  for (const args of writes) await assert.rejects(ipc(...args), /释放失败/);
  assert.ok((await ipc(c.sessionOpen, id)).session);
  failed.mock.restore();
  calls.length = 0;
  const call = host.call.bind(host);
  t.mock.method(host, 'call', async (method, params) => {
    const result = await call(method, params);
    if (method === 'session.replaceMessages') calls.push('已替换');
    return result;
  });
  const replace = ipc(...writes[0]);
  const next = agent.runtime.withSessionOperation(id, async () => calls.push('下一轮'));
  await Promise.all([replace, next]);
  assert.deepEqual(calls, [['root', id], ['auth', id], ['agent.disposeSession', id], '已替换', '下一轮']);
  await ipc(c.sessionDelete, id);
  assert.deepEqual(calls.at(-1), ['forget', id]);
});

test('网页启动读取真实 Host 快照；设置保存、关闭引导不互相覆盖', async t => {
  const { ipc, host, workspace } = await instance(t);
  await ipc(c.projectClear);
  assert.equal((await ipc(c.projectSet, workspace)).workspace.path, workspace);
  const [version, health, settings, onboarding, notifications, plans, providers] = await Promise.all([
    ipc(c.appGetVersion), ipc(c.appHealth), ipc(c.settingsGet), ipc(c.appGetOnboarding),
    ipc(c.notificationList, { limit: 200 }), ipc(c.plansPending), ipc(c.providersList),
  ]);
  assert.equal(version.protocolVersion, PROTOCOL_VERSION);
  assert.equal(version.hostProtocolVersion, health.protocolVersion);
  assert.equal(health.ok, true);
  assert.equal(settings.defaultMode, 'agent');
  assert.ok(onboarding.showChecklist);
  assert.deepEqual(notifications.notifications, []);
  assert.deepEqual(plans.plans, []);
  assert.deepEqual(providers.providers, []);
  await ipc(c.settingsSet, { theme: 'light' });
  await ipc(c.appDismissOnboarding);
  const password = randomUUID();
  await ipc(c.settingsSet, { networkProxy: { mode: 'direct', url: `http://user:${password}@127.0.0.1:3128` } });
  const snapshot = await ipc(c.settingsGet);
  assert.ok(!JSON.stringify(snapshot).includes(password));
  await ipc(c.settingsSet, { networkProxy: snapshot.networkProxy });
  assert.ok(!JSON.stringify(snapshot).includes(password));
  assert.ok((await host.call('settings.get')).networkProxy.url.includes(password));
  assert.equal((await ipc(c.settingsGet)).theme, 'light');
  assert.equal((await ipc(c.appGetOnboarding)).showChecklist, false);
  await assert.rejects(ipc(c.providersCreate, { name: '无效', secretValue: [password] }),
    error => !error.message.includes(password));
  const sidebar = { openProjectPaths: [workspace], sessionMeta: {}, projectMeta: {}, sessionView: {} };
  assert.equal(await ipc(c.sidebarPreferencesSet, sidebar), null);
  assert.deepEqual(await ipc(c.sidebarPreferencesGet), sidebar);
  for (const name of ['constructor', 'providers.getSecret', c.providersGetSecret, c.sessionGet, c.projectGet, c.agentPrompt]) {
    assert.equal(await ipc(name), undefined);
  }
});

test('供应商密钥只用于已保存端点；模型缓存、会话模型与分叉走真实 Host', async t => {
  const { ipc, host, workspace } = await instance(t);
  const secretValue = randomUUID();
  const calls = [];
  const endpoint = createServer((req, res) => {
    calls.push({ path: req.url, authorized: req.headers.authorization === `Bearer ${secretValue}` });
    res.end(JSON.stringify({ data: [{ id: 'served' }, { id: req.headers.authorization }] }));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => endpoint.close());
  const baseUrl = `http://127.0.0.1:${endpoint.address().port}/v1`;
  const { provider } = await ipc(c.providersCreate, {
    name: '回环验证', vendorKey: 'custom', baseUrl, secretValue, apiStyle: 'chat_completions', models: [{ id: 'manual' }],
  });
  const providerId = provider.id;
  assert.equal(provider.hasSecret, true);
  assert.ok(!JSON.stringify([provider, await ipc(c.providersList)]).includes(secretValue));
  const before = await ipc(c.providersListModels, { providerId, source: 'cache' });
  assert.deepEqual(before.models.map(row => row.modelId), ['manual']);
  assert.equal(calls.length, 0);
  const live = await ipc(c.providersListModels, { providerId, source: 'refresh' });
  assert.equal(live.source, 'remote', live.error);
  assert.deepEqual(live.models.map(row => row.modelId), ['served', 'manual']);
  assert.equal(calls[0].authorized, true);
  assert.equal((await ipc(c.providersTest, providerId)).network, 'ok');
  await ipc(c.providersListModels, { providerId, baseUrl: `${baseUrl}/different`, source: 'refresh' });
  await assert.rejects(ipc(c.providersUpdate, { id: providerId, baseUrl: 'https://elsewhere.invalid/v1' }));
  assert.equal(calls.at(-1).authorized, false);
  const cached = await ipc(c.providersListModels, { providerId, source: 'cache' });
  assert.ok(cached.models.some(row => row.modelId === 'served'));
  assert.ok(!JSON.stringify(cached).includes(secretValue));
  await ipc(c.providersUpdate, { id: providerId, name: '改名' });
  const { session: { id } } = await host.call('session.create', { mode: 'agent', projectPath: workspace });
  const model = { providerId, modelId: 'manual' };
  await assert.rejects(ipc(c.sessionConfigureModel, id, { ...model, turnId: 'invalid' }));
  await ipc(c.sessionConfigureModel, id, model);
  await ipc(c.sessionConfigure, id, { mode: 'chat', permissionMode: 'ask', modeSnapshot: { id: 'bogus' } });
  await ipc(c.sessionRename, id, '会话');
  const { session } = await ipc(c.sessionOpen, id);
  assert.equal(session.title, '会话');
  assert.equal(session.mode, 'plan');
  assert.equal(session.modelId, 'manual');
  await ipc(c.sessionCompactionModelSet, { sessionId: id, model });
  assert.deepEqual(await ipc(c.sessionCompactionModelGet, { sessionId: id }), model);
  const fork = await ipc(c.sessionFork, { sessionId: id, title: '副本' });
  assert.notEqual(fork.session.id, id);
  assert.ok((await ipc(c.sessionDelete, id)).ok);
  assert.ok((await ipc(c.providersDelete, providerId)).ok);
});

test('内置与用户技能状态持久化，只有成功变更才广播', async t => {
  const { ipc, events } = await instance(t);
  const { builtins } = await ipc(c.skillBuiltinList);
  const id = builtins[0].id;
  await ipc(c.skillBuiltinSetEnabled, { id, enabled: false });
  assert.equal((await ipc(c.skillBuiltinList)).builtins.find(row => row.id === id).enabled, false);
  assert.deepEqual(events, [[IPC.event.pluginChanged, { reason: 'skill' }]]);
  await assert.rejects(ipc(c.skillSetEnabled, { id }));
  assert.equal(events.length, 1);
  const { skill } = await ipc(c.skillCreate, { name: 'web-local', description: '仅测试', body: '本地测试' });
  assert.ok((await ipc(c.skillList, null)).skills.some(row => row.id === skill.id));
  assert.ok((await ipc(c.composerCommands, { skillsOnly: true })).commands.some(row => row.skillId === skill.id));
  assert.match((await ipc(c.skillRead, skill.id)).body, /本地测试/);
  await ipc(c.skillRemove, skill.id);
  assert.equal((await ipc(c.skillRead, skill.id)).skill, null);
  assert.ok(Array.isArray((await ipc(c.subagentCatalog, { mode: 'agent' })).builtins));
});
