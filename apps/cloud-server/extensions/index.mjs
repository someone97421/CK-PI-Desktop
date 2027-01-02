import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { IPC } from '../../../packages/shared/dist/index.js';
import { registerMcpIpc } from '../../desktop/electron/main/ipc/mcp-ipc.ts';
import { McpServerClient } from '../../desktop/electron/main/plugin-mcp.ts';
import { UserMcpRuntime } from '../../desktop/electron/main/user-mcp.ts';
import { runtimeToolDefinitions, toolBinding } from '../../desktop/electron/main/runtime/tool-binding.ts';
import { createPlugins } from './plugins.mjs';
import { createCompletionEvents, createCompletionServices } from '../completion/index.mjs';

export async function createExtensions(options) {
  const { host, root, dataDir, emit, browser, terminal } = options;
  const handlers = new Map();
  const sessions = new Map();
  const home = join(root, 'home');
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state') };
  const spawnImpl = (file, args, options) => spawn(file, args, { ...options, env: { ...options.env, ...env } });
  let current = (await host.call('workspace.get')).workspace?.path ?? join(root, 'workspace');
  const workspace = () => current;
  const mcp = new UserMcpRuntime({ createClient: config => new McpServerClient({ ...config, spawnImpl }) });
  async function refreshUserMcp(projectPath = current) {
    const { servers } = await host.call('mcp.active', { projectPath });
    // setRecords 仅摘除失效连接，离开缓存后 disposeAll 不再能关闭其 stdio 子进程。
    const previous = [...mcp.entries.values()];
    mcp.setRecords(servers, projectPath);
    for (const entry of previous) {
      if (!mcp.entries.has(entry.key)) entry.client.close();
    }
    return servers;
  }
  registerMcpIpc({
    registrar: { handle: (channel, fn) => handlers.set(channel, fn) },
    getHost: () => host, currentWorkspacePath: workspace, userMcp: mcp, refreshUserMcp,
    describeError: error => error.message, sendToRenderer: emit,
  });
  // 依赖桌面登录窗口和网络会话的入口交给外层报告不支持。
  for (const key of ['mcpOauthStart', 'mcpOauthCancel', 'mcpMarketSearch']) handlers.delete(IPC.invoke[key]);
  const completion = createCompletionServices(options);
  const { runtime, active, views, unsubscribe, refreshAppearance } = await createPlugins({
    host, root, dataDir, emit, env, spawnImpl, workspace, sessions, handlers, browser, terminal, completion,
  });

  async function launch({ sessionId, projectPath = null, cwd, mode, codemodeEnabled, turnId }) {
    const session = { projectPath, cwd: cwd ?? projectPath ?? current, mode, turnId };
    sessions.set(sessionId, session);
    await refreshUserMcp(projectPath);
    const tools = await mcp.toolsForProject(projectPath, session.cwd);
    const inScope = item => active(item.pluginId, projectPath);
    return {
      pluginTools: runtimeToolDefinitions(runtime.getTools().filter(inScope), tools, projectPath, codemodeEnabled || mode === 'ptc'),
      pluginSkills: runtime.getSkills().filter(inScope).map(({ id, name, description }) => ({ id, name, description })),
    };
  }

  async function execute(q, current) {
    const { sessionId, executionId, toolName, turnId, ptcBinding } = q;
    const session = sessions.get(sessionId);
    const beforeDispatch = () => {
      const live = sessions.get(sessionId);
      const replaced = live !== session && !(q.backgroundSubagent && live && live.projectPath === session?.projectPath);
      if (!session || replaced || (current && !current()) || (session.turnId && session.turnId !== turnId)) {
        throw Object.assign(new Error('工具调用所属会话已结束'), { code: 'TOOL_TURN_CANCELLED' });
      }
    };
    try {
      beforeDispatch();
      const { projectPath, cwd } = session;
      const mode = q.mode ?? session.mode;
      const missing = () => Object.assign(new Error(`工具未启用或绑定已失效：${toolName}`), { code: 'TOOL_NOT_FOUND' });
      if (mode === 'ptc' && !ptcBinding) throw missing();
      let content;
      if (toolName.startsWith('mcp_')) {
        content = await mcp.callTool(toolName, q.args, projectPath, sessionId, cwd, ptcBinding ?? undefined, beforeDispatch);
      } else {
        const tool = runtime.getTools().find(item => item.fullName === toolName);
        if (!tool || !active(tool.pluginId, projectPath) || (ptcBinding && ptcBinding !== toolBinding(tool, projectPath, toolName))) throw missing();
        content = await tool.execute(q.args, { sessionId, turnId, toolCallId: q.toolCallId, beforeDispatch,
          background: q.backgroundSubagent, agentId: q.backgroundDelegationId, mode: mode === 'ptc' ? 'agent' : mode });
      }
      beforeDispatch();
      return { executionId, ok: true, content: content ?? null };
    } catch (error) {
      return { executionId, ok: false, errorCode: error.errorCode ?? error.code ?? 'TOOL_FAILED', content: { error: error.message } };
    }
  }

  function cancel(sessionId) {
    sessions.delete(sessionId);
    mcp.cancelSessionCalls(sessionId);
    runtime.cancelSessionTools(sessionId);
  }
  return {
    launch, execute, cancel, views, refreshAppearance,
    ...createCompletionEvents({ runtime, active, sessions }),
    loadSkillBody(id, sessionId) {
      const session = sessions.get(sessionId);
      if (session && runtime.getSkills().some(s => s.id === id && active(s.pluginId, session.projectPath))) return runtime.loadSkillBody(id);
    },
    async invoke(channel, args) {
      const handler = handlers.get(channel);
      if (!handler) return undefined;
      current = (await host.call('workspace.get')).workspace?.path ?? join(root, 'workspace');
      return handler(...args);
    },
    async stop() {
      unsubscribe();
      for (const id of sessions.keys()) cancel(id);
      mcp.disposeAll();
      await runtime.disposeAll();
    },
  };
}
