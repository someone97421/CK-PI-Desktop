import { fork } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { PluginRuntime, remote } from '../host-modules.mjs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC, isActiveInProject } from '../../../packages/shared/dist/index.js';
import { TERMINAL_VIEW } from '../../desktop/shared/terminal-view.ts';
import { resolveSessionWorkspace } from '../../desktop/electron/main/runtime/session-workspace.ts';
import { runtimeToolDefinitions } from '../../desktop/electron/main/runtime/tool-binding.ts';
import { pluginChildEnv } from '../../desktop/electron/main/child-process-env.ts';

const { pluginId, viewId } = TERMINAL_VIEW;
const builtin = resolve(import.meta.dirname, '../../desktop/resources/plugins', pluginId);
// 复用桌面端对会话、视图权限和静态资源边界的检查。仅补齐该模块省略的 TS 扩展名。
const main = new URL('../../desktop/electron/main/', import.meta.url);

function context(path, sessionId, projectPath) {
  return { workspaceScope: { path, name: basename(path) || path }, remoteSession: { sessionId, projectPath, activeTurn: null } };
}

export async function createTerminal({ host, root, dataDir, emit, managed = false }) {
  // 受管进程的环境由容器入口初始化。仅给内置终端继承，不扩散至普通插件或开发机。
  const shellEnv = managed ? Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('CK_CLOUD_') && !key.startsWith('PI_DESKTOP_'))) : {};
  const { plugins } = await host.call('plugins.list');
  let row = plugins.find(p => p.id === pluginId);
  if (!row) {
    const manifest = JSON.parse(await readFile(join(builtin, 'manifest.json'), 'utf8'));
    row = { id: pluginId, enabled: true, permissions: manifest.permissions, path: builtin };
  }
  let failure, loading = false;
  const home = join(root, 'home');
  const sessions = new Map();
  class TerminalRuntime extends PluginRuntime {
    pluginDataDir() { return join(dataDir, 'plugins', 'data', pluginId); }
  }
  // Web 和工具共用同一进程、同一份 PTY/SSH 注册表。剪贴板由 Web 客户端处理。
  const runtime = new TerminalRuntime({
    hostEntry: fileURLToPath(new URL('plugin-host-process.mjs', main)),
    spawnProcess({ entry, pluginPath }) {
      const child = fork(entry, [], { cwd: pluginPath, execArgv: [], serialization: 'advanced',
        env: { ...pluginChildEnv(pluginId), ...shellEnv, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
          XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state') } });
      child.on('error', error => {
        emit(IPC.event.toast, { message: `${pluginId}: ${error.message}`, level: 'error' });
        child.kill();
      });
      return {
        onMessage: fn => child.on('message', fn), onExit: fn => child.once('close', code => fn(code ?? 1)),
        postMessage: message => child.send(message), kill: () => child.kill(),
      };
    },
    getWorkspacePathForSession: id => sessions.get(id)?.path,
    notify: ({ title, body }) => emit(IPC.event.toast, { message: [title, body].filter(Boolean).join(': ') }),
    showToast: (message, level) => emit(IPC.event.toast, { message, level }),
  });
  const available = () => Boolean(row.enabled && !loading && !stopping && runtime.getLoaded(pluginId)?.ready);
  const active = (id, project) => id === pluginId && available() && isActiveInProject(row, project);
  const workspaces = new Map();
  let pending = 0;
  let stopping;
  async function configure(next, reason) {
    row = next ?? { enabled: false };
    if (reason === 'scope' || (reason === 'enable' && available())) return;
    loading = true;
    workspaces.clear();
    sessions.clear();
    failure = undefined;
    try {
      if (!row.enabled) return await runtime.unload(pluginId);
      const helper = process.platform === 'win32' ? 'fancy-pty-helper.exe' : 'fancy-pty-helper';
      await access(join(row.path, 'bin', `${process.platform}-${process.arch}`, helper), constants.X_OK);
      await access(join(row.path, 'views/index.html'));
      await runtime.loadFromPath(row.path, row.permissions.filter(p => !p.startsWith('clipboard.')), { expectedPluginId: pluginId });
    } catch (error) {
      failure = error.message;
      await runtime.unload(pluginId);
    } finally { loading = false; }
  }
  await configure(row, 'startup');
  async function run(fn) {
    if (stopping) throw new Error('终端插件已停止');
    pending++;
    try { return await fn(); } finally { pending--; }
  }
  function track(path) {
    workspaces.set(path, (workspaces.get(path) ?? 0) + 1);
  }
  const view = remote.createRemotePluginViewHandler({
    plugins: runtime, getHost: () => host, pluginActiveInProject: active,
    pluginPanels: {
      async invokeRemoteView(id, channel, payload, { workspacePath, sessionId, projectPath }) {
        // 浏览器的回环地址不属于实例。沿用插件的 term.read 轮询，不向客户端发送本机 relay 令牌。
        if (channel.startsWith('term.relay.')) return { ok: false, code: 'UNSUPPORTED', message: '云端终端使用轮询' };
        track(workspacePath);
        const result = await runtime.invokePanelBridge(id, channel, payload, context(workspacePath, sessionId, projectPath));
        if (result?.relay) result.relay = channel === 'term.ping' ? false : null;
        return result;
      },
    },
  });
  async function invoke(channel, [input]) {
    if (channel !== IPC.invoke.remotePluginView || input?.pluginId !== pluginId || input.viewId !== viewId ||
        !['open', 'asset', 'invoke'].includes(input.op)) return undefined;
    if (input.op === 'invoke' && (typeof input.channel !== 'string' || !input.channel.startsWith('term.'))) return undefined;
    return run(() => view(input));
  }
  async function execute(sessionId, toolName, args, mode = 'agent') {
    const tool = runtime.getTools().find(item => item.fullName === toolName);
    if (!tool || !available()) throw new Error('终端工具不可用');
    return run(async () => {
      const session = await remote.remotePluginViewSession(host, sessionId);
      if (!active(pluginId, session.projectPath)) throw new Error('当前项目未启用终端');
      const { path } = await resolveSessionWorkspace(host, sessionId, session);
      if (!active(pluginId, session.projectPath) || !runtime.getTools().includes(tool)) throw new Error('终端工具已失效');
      track(path);
      const scope = sessions.get(sessionId) ?? { path, calls: 0 };
      sessions.set(sessionId, scope);
      scope.calls++;
      try { return await tool.execute(args, { sessionId, mode }); }
      finally { if (--scope.calls === 0 && sessions.get(sessionId) === scope) sessions.delete(sessionId); }
    });
  }
  async function busy() {
    if (pending) return true;
    // 插件按工作目录隔离会话。切换项目、关闭网页后也要探测此前打开的终端。
    for (const [path, revision] of workspaces) {
      const result = await runtime.invokePanelBridge(pluginId, 'term.sessions.list', {}, context(path, '', null));
      if (revision !== workspaces.get(path) || !result?.ok ||
          result.sessions.some(s => s.hostKeyPending != null || !['closed', 'failed'].includes(s.status))) return true;
      workspaces.delete(path);
    }
    return pending > 0;
  }
  function stop() {
    workspaces.clear();
    sessions.clear();
    return stopping ??= runtime.disposeAll();
  }
  return { invoke, stop, busy, configure, active: project => active(pluginId, project), execute,
    get available() { return available(); }, get error() { return failure; },
    get tools() { return available() ? runtimeToolDefinitions(runtime.getTools(), [], null, false) : []; } };
}
