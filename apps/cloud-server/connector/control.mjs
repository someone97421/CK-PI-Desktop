import { realpath } from 'node:fs/promises';
import { createMcpControlController, createRemoteMcpControl, REMOTE_CONNECTOR_PLUGIN_ID } from '../host-modules.mjs';
import { isAbsolute, relative, sep } from 'node:path';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createModeCatalogService } from '../../desktop/electron/main/runtime/mode-catalog.ts';
import { createSessionConfigurationQueue } from '../../desktop/electron/main/runtime/session-configuration.ts';

function queueList(agentHost, sessionId) {
  return agentHost.queueEntries(sessionId).map(({ turn, content }) => ({
    id: turn.id, sessionId, content, position: turn.queuePosition ?? 0, createdAt: turn.startedAt,
  }));
}

export function createCloudConfiguration(host, runtime) {
  return createSessionConfigurationQueue({
    getHost: () => host, isTurnActive: id => Boolean(runtime.activeTurnId(id)),
    resolveModeSnapshot: createModeCatalogService().snapshotFor,
    onChanged() {}, log: message => console.warn('[cloud-mcp]', message),
  });
}

export function createControl({ host, agent: { agentHost, runtime, configuration }, root, dataDir, invoke }) {
  const getHost = () => host;
  const bridge = { agentHost, queue: { list: id => queueList(agentHost, id) } };
  // endTurn 和终态事件都会尝试出队。草稿在应用成功前保持忙碌，不能在结束回调里等准入锁。
  const detach = runtime.onTurnEnded(({ sessionId }) => {
    void configuration.flush(sessionId).then(() => agentHost.kick(sessionId));
  });
  async function invokeIpc(channel, args) {
    const [input] = args;
    // 只有连接器内部创建的临时目录可传给 Host，不放宽网页 IPC 的创建参数。
    if (channel === IPC.invoke.sessionCreate && input.temporaryWorkspacePath) {
      return host.call('session.create', { ...input, mode: 'agent' });
    }
    if (channel === IPC.invoke.sessionConfigure) {
      const result = await runtime.withSessionOperation(input, () => configuration.configure(...args));
      if (!result.queued) agentHost.kick(input);
      return result;
    }
    if (channel === IPC.invoke.agentPrompt) await configuration.flush(input.sessionId, true);
    const result = await invoke(channel, args);
    if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
    if (channel === IPC.invoke.sessionGet && result.data.session) {
      return { ...result.data, session: configuration.decorate(result.data.session) };
    }
    return result.data;
  }
  const cleanup = [];
  const control = createMcpControlController({
    channels: IPC.invoke, invoke: invokeIpc,
    invokeRemoteConnector: createRemoteMcpControl({
      dataDir, getHost, getBridge: () => bridge, invokeIpc, onQuit: fn => cleanup.push(fn),
    }),
  });
  async function checkDirectory(path) {
    // 旧卷或外部导入的项目路径不能指向其他实例，也不能把含密钥的实例根当作项目。
    const [base, target] = await Promise.all([realpath(root), realpath(path)]);
    const diff = relative(base, target);
    if (!diff || isAbsolute(diff) || diff === '..' || diff.startsWith(`..${sep}`)) {
      throw Object.assign(new Error('工作区必须位于当前实例内'), { code: 'FORBIDDEN' });
    }
  }
  return {
    async call(args) {
      if (Array.isArray(args)) {
        const [tool, input] = args;
        if (['read_workspace_file', 'list_workspace_files', 'list_artifacts', 'read_artifact'].includes(tool)) {
          const { session } = await invokeIpc(IPC.invoke.sessionGet, [{ id: input?.sessionId, messageLimit: 1 }]);
          const path = session?.projectPath || session?.temporaryWorkspacePath;
          if (path) await checkDirectory(path);
        }
        if (['read_project_files', 'edit_project_files', 'run_project_task'].includes(tool)) {
          const { projects } = await invokeIpc(IPC.invoke.projectList, []);
          const project = projects.find(row => String(row.id) === input?.projectId);
          if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
          await checkDirectory(project.path);
        }
      }
      // 授权和密钥由管理端持有。不能从请求选择 operation、pluginId 或任意 IPC 通道。
      return control.invoke({ operation: 'connector/call', args, source: 'plugin',
        pluginContext: { pluginId: REMOTE_CONNECTOR_PLUGIN_ID } });
    },
    stop() { detach(); for (const fn of cleanup) fn(); },
  };
}
