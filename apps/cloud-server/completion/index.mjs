import { createHeadlessLaunchResolver } from '../../../packages/host-runtime/dist/index.js';
import { ErrorCodes, IPC } from '../../../packages/shared/dist/index.js';
import { globalInstructions } from '../web/common.mjs';
import {
  createPluginCompletion, listReadyPluginModels, readPluginSessionContext,
} from '../../desktop/electron/main/plugin-agent-complete.ts';

// 插件仅收到模型摘要和补全文本。授权与模型配置由实例宿主管理，不经过网页或插件子进程。
export function createCompletionServices({ host, dataDir, catalog, log, oauth, emit, hasPendingBackgroundWork }) {
  const getHost = () => host;
  const launch = createHeadlessLaunchResolver({ getHost, dataDir, log,
    globalInstructionPath: globalInstructions(dataDir),
    resolveVendorBinding: oauth?.resolveVendorBinding,
    catalog: { modelConfig: (target, modelId) => catalog.modelConfigFor({ ...target, modelId }) },
  });
  async function resolveAgentModel(session, settings, overrides) {
    const { providerId, modelId, sidecarParams } = await launch.resolve(session.id ?? crypto.randomUUID(), session, settings, overrides);
    // 启动普通对话可回退到默认供应商；插件明确指定了接收内容的模型，不能换目标。
    if (providerId !== overrides.providerId || modelId !== overrides.modelId) {
      throw Object.assign(new Error('插件指定的模型不可用'), { code: ErrorCodes.MODEL_NOT_CONFIGURED });
    }
    return { providerId, modelId, provider: sidecarParams.provider, thinkingLevel: sidecarParams.thinkingLevel };
  }
  const call = method => (pluginId, input) => host.call(`plugin.session.${method}`, { ...input, pluginId });
  return {
    async listModels() {
      const [{ providers }, settings] = await Promise.all([
        host.call('providers.list', { includeDisabled: false }), host.call('settings.get'),
      ]);
      return listReadyPluginModels(providers, settings);
    },
    complete: createPluginCompletion({ getHost, resolveAgentModel, vendorOAuth: oauth }),
    getSessionContext: (id, stripToolName) => readPluginSessionContext(host, id, stripToolName),
    session: {
      list: call('list'),
      async get(pluginId, input) {
        const result = await call('get')(pluginId, input);
        if (input.includeBackgroundWork !== true || !result?.sessionId) return result;
        return { ...result, hasPendingBackgroundWork: await hasPendingBackgroundWork(result.sessionId) };
      },
      listMessages: call('listMessages'),
      getAutoTitleContext: call('autoTitleContext'),
      async setAutoTitle(pluginId, input) {
        const result = await call('setAutoTitle')(pluginId, input);
        if (result.updated) emit(IPC.event.sessionsChanged, { reason: 'plugin.session.setAutoTitle', pluginId, sessionId: input.sessionId });
        return result;
      },
    },
  };
}

// 每次 extensions.launch 都创建新的会话记录。只在首次事件通知开始，避免把工具循环误判成新一轮。
export function createCompletionEvents({ runtime, active, sessions }) {
  const started = new WeakSet();
  function broadcast(name, payload, session) {
    runtime.broadcastEvent(name, [payload], id => active(id, session.projectPath));
  }
  return {
    onEvent({ sessionId, turnId, event, parentToolCallId }) {
      const session = sessions.get(sessionId);
      if (!session || parentToolCallId || !turnId || (session.turnId && turnId !== session.turnId)) return;
      if (!started.has(session)) {
        started.add(session);
        broadcast('session:turnStarted', { sessionId, turnId }, session);
      }
      // 运行中追加的用户消息须等持久化回执，而首条消息在广播前已由 RuntimeService 写入。
      if (event.type === 'user_message_persisted' ||
          (event.type === 'message_end' && event.message.role === 'user' && !event.message.steering)) {
        broadcast('session:userMessagePersisted', { sessionId, turnId, messageId: event.message.id }, session);
      }
    },
    onTurnEnded({ sessionId, turnId, reason, settled }) {
      const session = sessions.get(sessionId);
      if (!session || (session.turnId && turnId !== session.turnId)) return;
      broadcast('session:turnEnded', { sessionId, turnId, reason: settled === false ? 'error' : reason }, session);
    },
  };
}
