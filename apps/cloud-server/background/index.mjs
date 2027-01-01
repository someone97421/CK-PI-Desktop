import { TRUSTED_BACKGROUND_CONTINUATION } from '../../../packages/agent-host/dist/index.js';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createAsyncContinuationServices, registerBackgroundTasksIpc, subagentBatchKey } from './modules.mjs';
import { BackgroundRuntime } from './runtime.mjs';

export { BackgroundRuntime };
const principal = { subject: 'cloud', roles: ['owner'], pairedDevice: true };

export function createBackground({ host, agent, emit, log }) {
  const { runtime, agentHost, sidecar } = agent;
  if (!(runtime instanceof BackgroundRuntime)) throw new Error('后台续跑需要 BackgroundRuntime');
  let started = false, closed = false, exited = false, starting = 0;
  const activeTurns = new Set();
  let language = 'zh-CN';
  const current = () => !closed && !exited;
  const getHost = () => closed ? null : host;
  const getSidecar = () => current() ? sidecar : null;
  const warn = (message, error) => log('warn', message, { error: String(error) });
  const publish = envelope => {
    if (!current()) return;
    activeTurns.add(envelope.turnId);
    agentHost.ingest(envelope);
    emit(IPC.event.agentMessage, envelope);
  };

  const running = new Set();
  const services = createAsyncContinuationServices({
    getHost, getSidecar, log: warn, isQuitting: () => !started || closed,
    async start(sessionId, origin) {
      if (!current()) throw new Error('后台续跑已关闭');
      starting++;
      try {
        return await agentHost.startTurn(principal, {
          [TRUSTED_BACKGROUND_CONTINUATION]: origin,
          sessionId, admission: 'reject_if_busy', input: { text: 'Background job result ready' },
          context: { requestId: `background-continuation-${origin.id}`,
            ...(origin.kind === 'subagent' && { idempotencyKey: `task-report-${subagentBatchKey(sessionId, origin.ids)}` }) },
        });
      } finally { starting--; }
    },
    onChanged(sessionId, subagents) {
      if (closed) return;
      if (subagents.some(item => item.status === 'running')) running.add(sessionId);
      else running.delete(sessionId);
      emit(IPC.event.subagentsChanged, { sessionId, subagents });
    },
    onRecoveredTask(sessionId, message) {
      if (!closed) emit(IPC.event.agentMessage, { sessionId, turnId: message.turnId, ts: Date.now(), event: { type: 'message_end', message } });
    },
    getLocale: () => language,
    shouldNotifySession: current,
    sendToast: message => emit(IPC.event.toast, { message }),
    notifyPaused: (sessionId, message) => log('warn', message, { sessionId }),
    onSessionDrained(sessionId) {
      if (current()) emit(IPC.event.sessionsChanged, { sessionId });
    },
  });
  const { backgroundContinuations: bash, subagentContinuations: tasks, circuitBreaker } = services;
  const wake = () => { bash.wake(); tasks.wake(); };
  const off = [
    runtime.attachBackground({ host, sidecar, current, publish }),
    host.onNotification((method, payload) => {
      if (method !== 'backgroundTasks.changed') return;
      bash.wake();
      emit(IPC.event.backgroundTasksChanged, payload);
    }),
    sidecar.onNotification((method, payload) => {
      if (!current()) return;
      switch (method) {
        case 'subagent.lifecycle': tasks.lifecycle(sidecar, payload); break;
        case 'subagent.statusChanged': tasks.status(sidecar, payload); break;
        case 'subagent.deliveriesReady': tasks.wake(); break;
        // 只认 sidecar 的原生回执，不能把本地合成的错误事件当作已接收。
        case 'agent.event': tasks.observe(sidecar, payload); break;
      }
    }),
    sidecar.onExit(({ intentional, code, signal }) => {
      exited = true;
      running.clear();
      if (!intentional) void tasks.exited(sidecar, code != null || signal != null).catch(error => warn('子代理中断状态核对失败', error));
    }),
    runtime.onEvent(envelope => {
      bash.observe(envelope);
      const { event, sessionId, parentToolCallId } = envelope;
      if (!parentToolCallId && event.type === 'message_start' && event.message.role === 'user') circuitBreaker.recordUserPrompt(sessionId);
    }),
    runtime.onTurnEnded(({ turnId }) => { activeTurns.delete(turnId); wake(); }),
  ];

  const handlers = new Map();
  registerBackgroundTasksIpc({ getHost, registrar: { handle: (channel, handler) => handlers.set(channel, handler) } });
  handlers.set(IPC.invoke.subagentsList, input => {
    if (input?.activeSessionIdsOnly) return sidecar.call('agent.listSubagents', { activeSessionIdsOnly: true });
    const id = typeof input === 'string' ? input : input?.sessionId;
    if (!id?.trim()) throw new Error('缺少会话标识');
    return tasks.list(id.trim(), getSidecar());
  });
  return {
    async start() {
      const settings = await host.call('settings.get');
      language = settings.language === 'en' ? 'en' : 'zh-CN';
      started = true;
      if (current()) wake();
    },
    invoke: (channel, [input]) => handlers.get(channel)?.(input),
    busy: () => !closed && Boolean(starting || activeTurns.size || running.size || tasks.hasOutstandingWork()),
    hasPendingBackgroundWork: services.hasPendingBackgroundWork,
    stop() {
      if (closed) return;
      closed = true;
      for (const detach of off) detach();
      services.dispose();
      running.clear();
      handlers.clear();
      activeTurns.clear();
    },
  };
}
