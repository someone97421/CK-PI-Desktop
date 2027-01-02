import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HostProcess } from '../../../packages/host-runtime/dist/index.js';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createExtensions } from './index.mjs';
import { createTerminal } from '../terminal/index.mjs';
import { createBrowser } from '../browser/index.mjs';

async function instance(t, bundled = false) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-extensions-'));
  const projectPath = join(root, 'workspace');
  const home = join(root, 'home');
  const dataDir = join(home, '.pi-desktop');
  await Promise.all([dataDir, projectPath].map(dir => mkdir(dir, { recursive: true })));
  const host = new HostProcess({ dataDir,
    onStderr: text => process.stderr.write(text),
    binaryPath: process.env.PI_HOST_CORE_BIN ?? resolve(import.meta.dirname, '../../../target/release/pi-desktop-host-core'),
    env: { HOME: home, PI_DESKTOP_BUILTIN_PLUGINS_DIR: bundled ? resolve(import.meta.dirname, '../../desktop/resources/plugins') : undefined,
      PI_DESKTOP_ELECTRON_PID: undefined,
      PATH: root, PI_DESKTOP_PLUGIN_MARKET_URL: 'file:///nonexistent-offline-catalog.json',
      PI_DESKTOP_AGENTS_DIR: undefined, PI_DESKTOP_REOPEN_DB: undefined, PI_SCRATCH_DIR: undefined } });
  let extensions, terminal, browser;
  t.after(async () => {
    try { await Promise.all([extensions?.stop(), terminal?.stop(), browser?.stop()]); }
    finally { await host.dispose(); await rm(root, { recursive: true, force: true }); }
  });
  await host.handshake();
  await host.call('workspace.set', { path: projectPath });
  const { session } = await host.call('session.create', { title: '工具', projectPath, mode: 'agent' });
  const events = [];
  const options = { host, root, dataDir, emit: (...args) => events.push(args) };
  if (bundled) {
    await host.call('plugins.disable', { id: 'pi.browser' });
    await host.call('plugins.setScope', { id: 'cc.fee.pi-terminal', scope: { mode: 'projects', projects: [projectPath] } });
    terminal = await createTerminal(options);
    browser = createBrowser({ ...options, isBusy: () => false, executable: process.execPath });
  }
  extensions = await createExtensions({ ...options, terminal, browser });
  const launch = { sessionId: session.id, projectPath, mode: 'agent', codemodeEnabled: true };
  const ipc = (key, ...args) => extensions.invoke(IPC.invoke[key], args);
  return { root, host, launch, extensions, ipc, events, terminal, browser };
}

const server = `
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }] }
    : method === 'tools/call' ? { content: [{ type: 'text', text: [params.arguments.value, process.env.HOME, process.cwd()].join('|') }] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`;

test('真实 host-core 保存、发现并通过 tools.execute 调用本地 stdio MCP，禁用立即生效', { timeout: 15000 }, async t => {
  const { host, root, launch, extensions, ipc, events } = await instance(t);
  assert.equal(await extensions.invoke('plugins.execute', []), undefined);
  const id = 'echo';
  await ipc('mcpUpsert', { id, command: process.execPath, args: ['-e', server], transport: 'stdio', enabled: true });
  assert.equal((await ipc('mcpTest', { id })).status.state, 'ready');
  assert.equal((await ipc('mcpList')).statuses[0].toolCount, 1);
  const { pluginTools: [tool] } = await extensions.launch(launch);
  assert.equal(tool.mcpServerId, id);
  assert.ok(tool.ptcBinding);
  host.onNotification(async (method, params) => {
    if (method === 'permissions.request') await host.call('permissions.resolve', { requestId: params.requestId, decision: 'allow-once' });
    if (method === 'plugins.execute') await host.call('plugins.resolveExecution', await extensions.execute(params));
  });
  const request = { sessionId: launch.sessionId, toolName: tool.name, toolCallId: 'cloud-echo', args: { value: '嗷呜' }, mode: 'agent' };
  const result = await host.call('tools.execute', request, 5000);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(JSON.stringify(result.content).includes(`嗷呜|${join(root, 'home')}|${launch.projectPath}`));
  await ipc('mcpSetEnabled', { id, enabled: false });
  assert.equal((await extensions.execute(request)).ok, false);
  assert.deepEqual((await extensions.launch(launch)).pluginTools, []);
  assert.ok(events.some(([channel]) => channel === IPC.event.pluginChanged));
});

test('Node 插件注册、执行、重新绑定与禁用，缺少桌面能力时不加载', async t => {
  const { root, extensions, ipc, launch } = await instance(t);
  const path = join(root, 'plugin');
  await mkdir(path);
  const id = 'example.echo';
  const grantedPermissions = ['agent.tool.register'];
  const manifest = { schemaVersion: 1, id, name: '回显', main: 'main.cjs', version: '1.0.0', permissions: grantedPermissions };
  await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(join(path, 'main.cjs'), `exports.onLoad = () => pi.agent.registerTool({ name:'echo', description:'回显',
    schema:{ type:'object', properties:{} }, execute: async () => process.env.HOME });`);
  await ipc('pluginLoadDevConfirm', { path, grantedPermissions });
  const { pluginTools: [tool] } = await extensions.launch(launch);
  assert.equal(tool.pluginId, id);
  const request = { sessionId: launch.sessionId, toolName: tool.name, args: {}, ptcBinding: tool.ptcBinding };
  assert.equal((await extensions.execute(request)).content, join(root, 'home'));
  await ipc('pluginReload', id);
  assert.equal((await extensions.execute(request)).ok, false);
  await ipc('pluginDisable', id);
  assert.deepEqual((await extensions.launch(launch)).pluginTools, []);
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ ...manifest, permissions: ['desktop.control'] }));
  await assert.rejects(ipc('pluginEnable', id), { errorCode: 'UNSUPPORTED' });
  assert.equal((await ipc('pluginList')).plugins.find(p => p.id === id).enabled, false);
});

test('内置宿主接管旧卷启停和项目范围，重复热更新不产生第二套工具', async t => {
  const { extensions, ipc, launch, browser, terminal } = await instance(t, true);
  const id = 'cc.fee.pi-terminal';
  const list = async name => (await ipc('pluginList')).plugins.find(row => row.id === name);
  assert.equal(await list('local.lan-remote-control'), undefined);
  assert.equal((await list('pi.browser')).enabled, false);
  assert.deepEqual(browser.tools, []);
  assert.equal(terminal.active(null), false);
  assert.equal(terminal.active(launch.projectPath), true, terminal.error);
  assert.equal((await list(id)).status, 'ready');
  assert.equal((await list('pi.file-manager')).status, 'ready');
  await ipc('pluginEnable', 'pi.browser');
  assert.equal((await list('pi.browser')).status, 'ready');
  await ipc('pluginSetScope', { id: 'pi.browser', scope: { mode: 'projects', projects: [launch.projectPath] } });
  assert.equal(browser.active(null), false);
  assert.equal(browser.active(launch.projectPath), true);
  await ipc('pluginSetScope', { id, scope: { mode: 'projects', projects: ['/other'] } });
  await assert.rejects(terminal.execute(launch.sessionId, 'plugin_cc_fee_pi_terminal_session', { action: 'list' }), /当前项目/);
  await ipc('pluginDisable', id);
  assert.deepEqual(terminal.tools, []);
  await ipc('pluginEnable', id);
  await ipc('pluginReload', id);
  assert.equal(terminal.active(launch.projectPath), false);
  assert.equal(terminal.tools.length, 8);
  assert.equal(browser.tools.length, 1);
  const { pluginTools } = await extensions.launch(launch);
  assert(!pluginTools.some(tool => [id, 'pi.browser', 'local.lan-remote-control'].includes(tool.pluginId)));
});

test('有独立卡片的视图插件能读取会话卡片，不返回未接线的操作', async t => {
  const { root, ipc, launch } = await instance(t);
  const path = join(root, 'cards');
  await mkdir(path);
  const id = 'example.cards', grantedPermissions = ['ui.contextCards', 'ui.view'];
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ schemaVersion: 1, id, name: '卡片', main: 'main.cjs',
    version: '1.0.0', permissions: grantedPermissions, contributes: { contextCards: [{ id: 'info', title: '信息', onAction: 'open' }] } }));
  await writeFile(join(path, 'main.cjs'), `exports.onContextCardItems = input => [{ id: 'current', title: input.sessionId, onSelect: 'pick' }];`);
  await ipc('pluginLoadDevConfirm', { path, grantedPermissions });
  const [group] = await ipc('pluginContextCardsRead', launch.sessionId);
  assert.equal(group.pluginId, id);
  assert.equal(group.onAction, undefined);
  assert.deepEqual(group.items, [{ id: 'current', title: launch.sessionId }]);
  await ipc('pluginSetScope', { id, scope: { mode: 'projects', projects: ['/other'] } });
  assert.deepEqual(await ipc('pluginContextCardsRead', launch.sessionId), []);
});

test('无工具的开发插件可从目录审阅并加载，内置标题和追问使用相同面板通道', async t => {
  const { root, ipc, launch, host, extensions, events } = await instance(t, true);
  const path = join(root, 'panel-only'), id = 'example.panel-only';
  await mkdir(join(path, 'panel'), { recursive: true });
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ schemaVersion: 1, id, name: '仅面板',
    version: '1.0.0', main: 'main.js', permissions: ['ui.panel'], ui: { panel: 'panel/index.html' } }));
  await writeFile(join(path, 'panel/index.html'), '<!doctype html><title>示例</title>');
  await writeFile(join(path, 'main.js'), 'module.exports = {};');
  const { review } = await ipc('pluginLoadDev', { path });
  assert.equal(review.kind, 'load');
  assert.deepEqual(review.permissions, ['ui.panel']);
  assert.ok(!(await ipc('pluginList')).plugins.some(row => row.id === id));
  await ipc('pluginLoadDevConfirm', { path: review.path, grantedPermissions: review.permissions });
  for (const pluginId of [id, 'net.aiuo.session-title', 'ck.follow-up']) {
    if (pluginId !== id) await ipc('pluginEnable', pluginId);
    const panel = { pluginId, sessionId: launch.sessionId, viewId: '@panel' };
    const { entry } = await ipc('remotePluginView', { ...panel, op: 'open' });
    assert.equal(entry, 'panel/index.html');
    const invoke = channel => ipc('remotePluginView', { ...panel, op: 'invoke', channel });
    assert.ok((await invoke('app.getAppearance')).locale);
    if (pluginId !== id) {
      const state = await invoke('settings.load');
      assert.ok(state.settings && Array.isArray(state.models));
    }
    await assert.rejects(ipc('remotePluginView', { ...panel, op: 'asset', path: 'main.js' }));
  }
  await host.call('settings.set', { theme: 'light', language: 'en' });
  await extensions.refreshAppearance();
  assert.ok(events.some(([channel, event]) => channel === IPC.event.remotePluginViewEvent && event.pluginId === id &&
    event.event === 'appearance:changed' && event.payload.locale === 'en' && event.payload.base === 'light'));
});

test('离线市场演示包可检索、安装、打开面板、更新偏好和卸载', async t => {
  const { ipc } = await instance(t);
  const id = 'demo.hello';
  const list = async () => (await ipc('pluginList')).plugins.find(item => item.id === id);
  const { plugins } = await ipc('marketSearch', { query: 'hello' });
  assert.ok(plugins.some(plugin => plugin.id === id));
  const { result } = await ipc('marketInstall', { id, enable: true, autoUpdate: false,
    grantedPermissions: ['ui.panel', 'agent.tool.register', 'notify'] });
  assert.equal(result.plugin.id, id);
  assert.equal((await list()).ui.panel, 'renderer/index.html');
  const panel = await ipc('remotePluginView', { pluginId: id, sessionId: '', viewId: '@panel', op: 'open' });
  assert.equal(panel.panel.width, 420);
  await ipc('pluginSetAutoUpdate', { id, enabled: true });
  assert.equal((await list()).autoUpdate, true);
  await ipc('pluginUninstall', id);
  assert.equal(await list(), undefined);
});
