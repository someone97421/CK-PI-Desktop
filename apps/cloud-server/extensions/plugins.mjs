import { fork } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { PluginRuntime, REMOTE_CONNECTOR_PLUGIN_ID, remote } from '../host-modules.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC, ErrorCodes, isActiveInProject } from '../../../packages/shared/dist/index.js';
import { TERMINAL_VIEW } from '../../desktop/shared/terminal-view.ts';
import { pluginChildEnv } from '../../desktop/electron/main/child-process-env.ts';
import { createPluginContextCards, invalidateContextCardScope } from '../../desktop/electron/main/plugin-context-cards.ts';
import { readDevPluginDeclaration, widenedFsScope } from '../../desktop/electron/main/plugin-dev-approval.ts';

const main = new URL('../../desktop/electron/main/', import.meta.url);
const unsupported = message => Object.assign(new Error(message), { errorCode: ErrorCodes.UNSUPPORTED });

function checkCapabilities(path, declaration = readDevPluginDeclaration(path)) {
  const { permissions, manifest } = declaration;
  const vendor = join(path, 'vendor.json');
  if (existsSync(vendor)) {
    const { platform } = JSON.parse(readFileSync(vendor, 'utf8'));
    if (platform && platform !== `${process.platform}-${process.arch}`) throw unsupported(`需要原生运行环境 ${platform}`);
  }
  const missing = permissions.find(key => ['desktop.control', 'keyboard.globalShortcut', 'clipboard.read', 'clipboard.write', 'browser.cdp'].includes(key));
  if (missing) throw unsupported(`无头宿主不提供 ${missing}`);
  // 只读卡片与工具、技能一样，不依赖原生视图。
  const independent = permissions.includes('agent.tool.register') || manifest.contributes?.skills?.length ||
    (permissions.includes('agent.complete') && permissions.includes('models.list') &&
      (permissions.includes('session.autoTitle') || (permissions.includes('session.observe') && permissions.includes('session.read.all')))) ||
    (permissions.includes('ui.contextCards') && manifest.contributes?.contextCards?.length);
  if (!independent && permissions.some(p => ['ui.view', 'renderer.extension'].includes(p) ||
    (p === 'ui.panel' && !manifest.contributes?.mcpServers?.length))) throw unsupported('需要桌面视图');
  return declaration;
}

export async function createPlugins({ host, dataDir, emit, env, spawnImpl, workspace, sessions, handlers, browser, terminal, completion }) {
  // 宿主直接提供的实现不再派生通用插件进程。远控是 Web 传输本身，没有独立的插件开关。
  const managed = new Map([['pi.browser', browser], [TERMINAL_VIEW.pluginId, terminal], [REMOTE_CONNECTOR_PLUGIN_ID, null]]);
  const visible = id => !managed.has(id) || Boolean(managed.get(id));
  // 默认实现从进程环境读取桌面数据目录；同一 Node 进程可运行多个独立测试实例。
  class InstanceRuntime extends PluginRuntime {
    pluginDataDir(id) { return join(dataDir, 'plugins', 'data', id.replace(/[^a-zA-Z0-9._-]/g, '_')); }
  }
  const unavailable = async () => { throw unsupported('无头宿主不提供该桌面操作'); };
  const runtime = new InstanceRuntime({
    ...completion,
    hostEntry: fileURLToPath(new URL('plugin-host-process.mjs', main)),
    spawnProcess({ entry, pluginId, pluginPath }) {
      const child = fork(entry, [], { cwd: pluginPath, serialization: 'advanced',
        execArgv: ['--import', new URL('../completion/bundled-entry.mjs', import.meta.url).href],
        env: { ...pluginChildEnv(pluginId), ...env } });
      child.on('error', error => {
        emit(IPC.event.toast, { message: `${pluginId}: ${error.message}`, level: 'error' });
        child.kill();
      });
      return {
        onMessage: fn => child.on('message', fn),
        onExit: fn => child.once('close', code => fn(code ?? 1)),
        postMessage: message => child.send(message),
        kill: () => child.kill(),
      };
    },
    getWorkspacePath: workspace,
    getWorkspacePathForSession: id => sessions.get(id)?.cwd,
    showToast: (message, level) => emit(IPC.event.toast, { message, level }),
    openPanel: unavailable, readClipboard: unavailable,
    notify: ({ title, body }) => emit(IPC.event.toast, { message: [title, body].filter(Boolean).join(': ') }),
    writeClipboard: unavailable, readClipboardHistory: unavailable,
    mcp: { spawnImpl },
  });
  const records = new Map();
  const errors = new Map();
  const active = (id, project) => records.has(id) && isActiveInProject(records.get(id), project) && runtime.getLoaded(id)?.ready;
  const changed = (reason, pluginId) => emit(IPC.event.pluginChanged, { reason, pluginId });
  async function load(row) {
    records.set(row.id, row);
    try {
      checkCapabilities(row.path);
      await runtime.loadFromPath(row.path, row.permissions, { expectedPluginId: row.id, development: row.source === 'dev' });
      errors.delete(row.id);
    } catch (error) {
      errors.set(row.id, error.message);
      await runtime.unload(row.id);
      throw error;
    }
  }
  const { plugins } = await host.call('plugins.list');
  for (const row of plugins) {
    if (!visible(row.id)) continue;
    records.set(row.id, row);
    if (managed.has(row.id)) {
      // 终端在创建时已按注册表启动了共享 PTY 进程。
      if (row.id === 'pi.browser') await browser.configure(row, 'startup');
    } else if (row.enabled && row.path) {
      try { await load(row); } catch { /* 单个插件不可用时，管理页显示具体原因。 */ }
    }
  }
  const ipc = IPC.invoke;
  handlers.set(ipc.pluginThemes, () => runtime.getThemes());
  handlers.set(ipc.pluginContextCardsRead, async id => {
    if (!id || typeof id !== 'string' || /^(remote|remote-project|native-pi):/.test(id)) return [];
    // Web 端的选择是各标签页本地状态。逐请求用宿主会话解析项目，不把读取当成操作授权。
    const [session, { language }] = await Promise.all([remote.remotePluginViewSession(host, id), host.call('settings.get')]);
    const selection = { id, projectPath: session.projectPath ?? null, isolatedWorktree: Boolean(session.worktree) };
    const cards = createPluginContextCards({ plugins: runtime, selection: () => selection,
      currentWorkspacePath: workspace, pluginActiveInProject: active, locale: () => language });
    const groups = await cards.read(id, () => true);
    return groups.map(({ onAction, items, ...group }) => ({ ...group, items: items.map(({ onSelect, ...item }) => item) }));
  });
  handlers.set(ipc.pluginList, async () => {
    const result = await host.call('plugins.list');
    return { plugins: await Promise.all(result.plugins.filter(row => visible(row.id)).map(async row => {
      const { ui, ...summary } = row;
      if (!row.enabled) return summary;
      const service = managed.get(row.id);
      if (service) return service.available ? summary : { ...summary, status: 'error', errorMessage: service.error ?? '宿主服务未运行' };
      if (!runtime.getLoaded(row.id)?.ready) return { ...summary, status: 'error', errorMessage: errors.get(row.id) ?? '插件未运行' };
      return row.settings?.length ? { ...summary, settings: await runtime.getPluginSettings(row.id) } : summary;
    })) };
  });
  handlers.set(ipc.pluginSettingsGet, async id => ({ settings: await runtime.getPluginSettings(id) }));
  handlers.set(ipc.pluginSettingsSet, async ({ id, settings }) => ({ settings: await runtime.setPluginSettings(id, settings) }));

  // 同一插件的持久化和运行态切换按请求顺序完成，避免旧的异步加载覆盖后来的禁用。
  const pending = new Map();
  function update(id, reason, scope) {
    const task = (pending.get(id) ?? Promise.resolve()).then(async () => {
      const row = records.get(id);
      if (!row) throw new Error(`找不到插件 ${id}`);
      const service = managed.get(id);
      if (reason === 'enable' && !service) checkCapabilities(row.path);
      if (reason === 'reload') {
        if (!row.enabled) throw new Error(`插件未启用 ${id}`);
        if (!service && row.source === 'dev') {
          const { permissions, fs, manifest } = checkCapabilities(row.path);
          const loaded = runtime.getLoaded(id);
          const addedPermissions = [...permissions.filter(p => !loaded?.permissions.has(p)),
            ...widenedFsScope(loaded?.fsPolicy ?? {}, fs)];
          if (addedPermissions.length) return { plugin: row, review: { kind: 'reload', path: row.path, id,
            name: manifest.name, version: manifest.version, permissions, addedPermissions } };
        }
      }
      const result = reason === 'reload' ? { plugin: row } : reason === 'scope'
        ? await host.call('plugins.setScope', { id, scope }) : await host.call(`plugins.${reason}`, { id });
      const next = reason === 'uninstall' ? undefined : result.plugin;
      if (next) records.set(id, next);
      else records.delete(id);
      try {
        if (service) {
          await service.configure(next, reason);
          if (next?.enabled && reason !== 'scope' && !service.available) throw unsupported(service.error ?? '宿主服务未运行');
        } else if (reason === 'scope') invalidateContextCardScope(runtime.getLoaded(id));
        else if (next?.enabled) await load(next);
        else {
          await runtime.unload(id);
          errors.delete(id);
        }
        return result;
      } finally { changed(reason, id); }
    });
    const done = () => { if (pending.get(id) === settled) pending.delete(id); };
    const settled = task.then(done, done);
    pending.set(id, settled);
    return task;
  }
  handlers.set(ipc.pluginSetScope, ({ id, scope }) => update(id, 'scope', scope));
  handlers.set(ipc.pluginEnable, id => update(id, 'enable'));
  handlers.set(ipc.pluginDisable, id => update(id, 'disable'));
  handlers.set(ipc.pluginUninstall, id => update(id, 'uninstall'));
  handlers.set(ipc.pluginReload, id => update(id, 'reload'));
  async function loadDev(path, grantedPermissions = [], expectedId) {
    const declaration = readDevPluginDeclaration(path);
    const { manifest } = declaration;
    if (managed.has(manifest.id)) throw unsupported('此插件由宿主接管');
    checkCapabilities(path, declaration);
    if (expectedId && manifest.id !== expectedId) throw new Error('插件 ID 已改变');
    const result = await host.call('plugins.loadDev', { path, grantedPermissions });
    await load(result.plugin);
    changed(expectedId ? 'reload' : 'loadDev', result.plugin.id);
    return { ...result, grantedPermissions };
  }
  handlers.set(ipc.pluginLoadDevConfirm, ({ path, grantedPermissions }) => loadDev(path, grantedPermissions));
  handlers.set(ipc.pluginReloadConfirm, ({ id, grantedPermissions }) => {
    const row = records.get(id);
    if (row?.source !== 'dev') throw new Error(`找不到开发插件 ${id}`);
    return loadDev(row.path, grantedPermissions, id);
  });
  return { runtime, active };
}
