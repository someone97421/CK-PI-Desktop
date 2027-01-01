import { ErrorCodes, IPC, appDefaultThinkingLevel, isModeId, isSessionThinkingLevel } from '../../../packages/shared/dist/index.js';
import { clampThinkingLevel } from '../../../packages/agent-runtime/dist/index.js';
import { createModeCatalogService } from '../../desktop/electron/main/runtime/mode-catalog.ts';
import { getSessionCompactionModel, setSessionCompactionModel } from '../../desktop/electron/main/runtime/session-compaction-models.ts';
import { fail, projectKey, required } from './common.mjs';

const channel = IPC.invoke;

export function sessionIpc({ host, agent, root, dataDir, providers }) {
  const modes = createModeCatalogService();
  async function open(id) {
    const result = await host.call('session.get', { id: required(id, 'id'), messageLimit: 1 });
    if (!result.session) fail('会话不存在', ErrorCodes.NOT_FOUND);
    return result;
  }

  function idle(id, run) {
    const sessionId = required(id, 'sessionId');
    const { runtime } = agent;
    return runtime.withSessionOperation(sessionId, async () => {
      if (agent.busy(sessionId) || (await host.call('session.collaboration.status', { sessionId })).status === 'running') {
        fail('会话正在运行', ErrorCodes.AGENT_BUSY);
      }
      return run(sessionId);
    });
  }

  function rewrite(id, run) {
    return idle(id, async sessionId => {
      // 与 prompt 共用会话锁；释放失败时不能提交改写，否则下轮仍可能沿用旧上下文。
      agent.sidecar.clearProjectInstructionRoot(sessionId);
      agent.sidecar.clearVendorAuthBindings(sessionId);
      await agent.sidecar.call('agent.disposeSession', { sessionId });
      return run(sessionId);
    });
  }

  async function configureModel(id, config) {
    if (!config || Object.keys(config).some(key => !['providerId', 'modelId', 'thinkingLevel'].includes(key)) ||
        (config.thinkingLevel !== undefined && !isSessionThinkingLevel(config.thinkingLevel))) fail('无效的模型设置');
    const providerId = required(config.providerId, 'providerId');
    const modelId = required(config.modelId, 'modelId');
    const [{ session }, settings, provider] = await Promise.all([
      open(id), host.call('settings.get'), providers.get(providerId, modelId),
    ]);
    if (!provider.enabled) fail('供应商已停用', ErrorCodes.MODEL_NOT_CONFIGURED);
    if (provider.authKind === 'oauth') {
      if (!provider.hasOauth) fail('请先登录供应商账号', ErrorCodes.PROVIDER_UNAUTHORIZED);
    } else if (!provider.hasSecret && provider.authKind !== 'none') fail('未设置 API 密钥', ErrorCodes.PROVIDER_SECRET_MISSING);
    const binding = provider.models.find(row => row.id === modelId);
    const thinkingLevel = clampThinkingLevel(provider, config.thinkingLevel ?? session.thinkingLevel ??
      appDefaultThinkingLevel(settings, providerId, modelId) ?? binding?.defaultThinkingLevel ?? 'omit');
    // 不接收网页传入的 turnId/executionId。Rust 以持久化轮次校验，只允许空闲时保存。
    return host.call('session.configureModel', { id, providerId, modelId, thinkingLevel });
  }

  return {
    [channel.modesCatalog]: modes.catalog,
    [channel.projectSet]: async path => host.call('workspace.set', { path: await projectKey(root, path) }),
    [channel.projectClear]: () => host.call('workspace.clear'),
    [channel.modesRead]: id => modes.read(required(id, 'mode')),
    [channel.modesRunGet]: sessionId => host.call('modes.get', { sessionId }),
    [channel.goalsGet]: sessionId => host.call('goals.get', { sessionId }),
    [channel.todosGet]: ({ sessionId }) => host.call('todos.get', { sessionId }),
    [channel.sessionOpen]: open,
    [channel.sessionSearch]: ({ query, offset }) => host.call('search.sessions', { query, offset }),
    [channel.sessionSearchContext]: ({ sessionId, messageId, query, direction }) =>
      host.call('search.context', { sessionId, messageId, query, direction }),
    [channel.sessionCollaboration]: ({ sessionId }) => host.call('session.collaboration.status', { sessionId }),
    [channel.sessionCollaborationList]: () => host.call('session.collaboration.list', {}),
    [channel.sessionUsageCost]: ({ sessionId }) => host.call('session.usageCost', { sessionId }),
    [channel.sessionDelete]: sessionId => rewrite(sessionId, async id => {
      const result = await host.call('session.delete', { id });
      if (result.ok) {
        agent.agentHost.forgetSession(id);
        await agent.configuration.clear(id);
        if (getSessionCompactionModel(dataDir, id)) setSessionCompactionModel(dataDir, id, null);
      }
      return result;
    }),
    [channel.sessionRename]: (id, title) => host.call('session.rename', { id, title }),
    [channel.sessionDeriveTitle]: (id, title) => host.call('session.deriveTitle', { id, title }),
    [channel.sessionFork]: ({ sessionId, title, throughMessageId }) => host.call('session.fork', {
      sessionId, displayWindow: true, title: title?.trim() || undefined, throughMessageId: throughMessageId?.trim() || undefined,
    }),
    [channel.sessionMoveProject]: async ({ sessionId: id, projectPath }) => {
      const target = projectPath === null ? null : await projectKey(root, projectPath);
      return rewrite(id, sessionId => host.call('session.moveProject', { sessionId, projectPath: target }));
    },
    [channel.sessionConfigure]: (sessionId, config) => idle(sessionId, async id => {
      const mode = config.mode === 'chat' ? 'plan' : config.mode;
      if (!isModeId(mode)) fail('工作模式无效');
      const { providerId, modelId, thinkingLevel, permissionMode, fastMode } = config;
      return host.call('session.configure', {
        id, mode, providerId, modelId, thinkingLevel, permissionMode, fastMode, modeSnapshot: await modes.snapshotFor(mode),
      });
    }),
    [channel.sessionConfigureModel]: (sessionId, config) => idle(sessionId, id =>
      agent.configuration.saveModel(id, () => configureModel(id, config))),
    [channel.sessionCompactionModelGet]: ({ sessionId }) => getSessionCompactionModel(dataDir, required(sessionId, 'sessionId')),
    [channel.sessionCompactionModelSet]: async ({ sessionId, model }) => {
      await open(sessionId);
      if (model === null) return setSessionCompactionModel(dataDir, sessionId, null);
      const { providerId, modelId } = model;
      const provider = await providers.get(providerId);
      const available = provider.models.length ? provider.models.some(row => row.id === modelId) : provider.defaultModelId === modelId;
      if (!provider.enabled || !modelId || !available) fail('压缩模型不可用', ErrorCodes.MODEL_NOT_CONFIGURED);
      return setSessionCompactionModel(dataDir, sessionId, { providerId, modelId });
    },
    [channel.sessionReplaceMessages]: ({ sessionId: id, messages }) =>
      rewrite(id, sessionId => host.call('session.replaceMessages', { sessionId, messages })),
    [channel.sessionDeleteMessage]: ({ sessionId: id, messageId }) =>
      rewrite(id, sessionId => host.call('session.deleteMessage', { sessionId, messageId })),
    [channel.sessionSaveRevision]: ({ sessionId: id, rootUserId, messages, makeActive }) =>
      idle(id, sessionId => host.call('session.saveRevision', { sessionId, rootUserId, messages, makeActive })),
    [channel.sessionListRevisions]: ({ sessionId, rootUserId }) => host.call('session.listRevisions', { sessionId, rootUserId }),
    [channel.sessionActivateRevision]: ({ sessionId: id, rootUserId, revisionIndex, prefix, requireCanonicalPrefix }) =>
      rewrite(id, sessionId => host.call('session.activateRevision', {
        sessionId, rootUserId, revisionIndex, ...(requireCanonicalPrefix === true ? { requireCanonicalPrefix } : { prefix }),
      })),
  };
}
