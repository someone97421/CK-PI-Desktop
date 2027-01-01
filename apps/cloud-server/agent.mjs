import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AgentHost } from '../../packages/agent-host/dist/index.js';
import { loadInstructionChain } from '../../packages/agent-runtime/dist/index.js';
import { globalInstructions } from './web/common.mjs';
import { recordActiveBackgroundSubagents, hasActiveBackgroundSubagents, isBackgroundSubagentTurnActive }
  from '../desktop/electron/main/runtime/background-subagent-registry.ts';
import { BackgroundRuntime } from './background/index.mjs';
import { browserPreview } from './browser/index.mjs';
import {
  AgentSidecar, PlanExecutionDispatcher, createHeadlessLaunchResolver,
  createHostQueueStore, createHostSessionPort, listPendingToolRequests,
} from '../../packages/host-runtime/dist/index.js';
import { IPC, ErrorCodes } from '../../packages/shared/dist/index.js';

const principal = { subject: 'cloud', roles: ['owner'], pairedDevice: true };
const invalid = message => Object.assign(new Error(message), { errorCode: ErrorCodes.INVALID_ARGUMENT });
function summary({ turn, content, userMessageId, sessionMessageId, deliveryUncertain, priority, attachments }) {
  return { id: turn.id, sessionId: turn.sessionId, content, userMessageId, sessionMessageId, attachments,
    deliveryUncertain, priority, position: turn.queuePosition ?? 0, createdAt: turn.startedAt };
}

export function createAgent({ host, dataDir, sidecarEntry, env, emit, log, extensions, tools, browser, oauth, catalog, prepareAttachments }) {
  const disabledSubagents = new Set();
  const getHost = () => host;
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: [sidecarEntry], env: { ...process.env, ...env, PI_DESKTOP_DATA_DIR: dataDir } },
    onStderr: text => process.stderr.write(text),
  });
  const getSidecar = () => sidecar;
  const auth = oauth.launch(sidecar);
  const base = createHeadlessLaunchResolver({ getHost, dataDir, log, resolveVendorBinding: auth.resolveVendorBinding,
    globalInstructionPath: globalInstructions(dataDir),
    catalog: { modelConfig: (target, modelId) => catalog.modelConfigFor({ ...target, modelId }) } });
  const launch = { async resolve(...args) {
    const resolved = await base.resolve(...args);
    const params = resolved.sidecarParams;
    const extra = await extensions.launch({ sessionId: args[0], projectPath: resolved.projectPath, mode: params.mode });
    params.subagentsEnabled = !disabledSubagents.has(args[0]);
    params.backgroundJobContinuationEnabled = args[2].backgroundJobContinuationEnabled !== false && params.mode === 'agent';
    params.pluginTools = [...extra.pluginTools, ...tools.flatMap(service => service.active && !service.active(resolved.projectPath) ? [] : service.tools)];
    params.pluginSkills.push(...extra.pluginSkills);
    auth.bind(params, hasDelegates(args[0]));
    return resolved;
  } };
  const runtime = new BackgroundRuntime({ getHost, getSidecar, launch, log, prepareAttachments,
    persistencePath: join(dataDir, 'turn-persistence.json') });
  const plans = new PlanExecutionDispatcher({ getHost, getSidecar, launch, runtime, log });
  const interrupted = new Set();
  const registry = { sidecar };
  const hasDelegates = id => hasActiveBackgroundSubagents(registry, id);
  function release(sessionId) {
    if (hasDelegates(sessionId)) return;
    extensions.cancel(sessionId);
    auth.release(sessionId);
  }
  const offDelegates = sidecar.onNotification((method, payload) => {
    if (method !== 'subagent.statusChanged') return;
    const { sessionId } = payload;
    const previous = hasDelegates(sessionId);
    recordActiveBackgroundSubagents(registry, payload);
    if (previous && !hasDelegates(sessionId)) {
      void runtime.withSessionOperation(sessionId, async () => {
        if (!runtime.activeTurnId(sessionId)) release(sessionId);
      }).catch(error => log('warn', '后台工具释放失败', { error: String(error) }));
    }
  });
  const agent = new AgentHost({
    sessions: createHostSessionPort(getHost), queueStore: createHostQueueStore(getHost), runtime,
    hasPendingTranscriptMessage: async (id, message) => runtime.hasPendingTranscriptMessage(id, message),
    onQueueChange(sessionId, entries) {
      emit(IPC.event.agentQueueChanged, { sessionId, entries: entries.map(summary) });
    },
    approvals: {
      listPendingTools: sessionId => listPendingToolRequests(getHost, sessionId),
      resolveTool: (requestId, decision) => host.call('permissions.resolve', { requestId, decision }),
      resolveContract: resolvePlan,
    },
  });
  async function resolvePlan(input) {
    const result = await host.call('plans.resolve', input);
    if (input.action === 'approve') await plans.dispatchExecutionForProposal(input.proposalId);
    return result;
  }
  runtime.attachHost(host);
  runtime.attachSidecar(sidecar);
  runtime.onEvent(envelope => {
    extensions.onEvent(envelope);
    agent.ingest(envelope, { interrupted: interrupted.has(envelope.turnId) });
    emit(IPC.event.agentMessage, envelope);
  });
  runtime.onSteeringPersistence((id, message, persisted) => {
    const task = persisted ? agent.retryPendingQueueAttachment(id) : agent.failPromotedDeliveryPersistence(id, message);
    Promise.resolve(task).catch(error => log('warn', '队列消息持久化失败', { error: String(error) }));
  });
  runtime.onTurnEnded(info => {
    const { sessionId, turnId, reason } = info;
    extensions.onTurnEnded(info);
    release(sessionId);
    interrupted.delete(turnId);
    agent.endTurn(sessionId, turnId, reason === 'aborted' ? 'interrupted' : reason === 'error' ? 'failed' : 'completed');
    emit(IPC.event.sessionsChanged, { sessionId });
  });
  sidecar.setHost(host);
  sidecar.setProjectInstructionResolver(({ projectPath, path }) => loadInstructionChain(projectPath, path, globalInstructions(dataDir)));
  sidecar.setLocalTool('BrowserPreview', browserPreview(browser));
  sidecar.setLocalTool('Skill', async ({ args, sessionId }) => {
    const plugin = await extensions.loadSkillBody(args.id, sessionId);
    if (plugin) return { ok: true, content: plugin };
    const { session } = await host.call('session.get', { id: sessionId, messageLimit: 1 });
    const { skill, body } = await host.call('skills.read', { id: args.id, projectPath: session?.projectPath ?? null });
    if (!skill || typeof body !== 'string') return { ok: false, isError: true, content: '技能不可用' };
    return { ok: true, content: `# Skill: ${skill.name} (${skill.id})\n\n${body}` };
  });

  async function send(request, queue = false) {
    const { sessionId, content = '', sessionMessageId, idempotencyKey, attachments } = request;
    if (!sessionId || typeof content !== 'string' || (!content.trim() && !sessionMessageId && !attachments?.length)) throw invalid('缺少会话或消息内容');
    if (request.startGoal) {
      throw Object.assign(new Error('本宿主暂不支持目标任务'), { errorCode: ErrorCodes.UNSUPPORTED });
    }
    const userMessageId = request.userMessageId ?? request.messageId;
    const params = {
      sessionId, admission: queue ? 'queue' : 'reject_if_busy', idempotencyKey,
      input: { text: content, sessionMessageId, userMessageId, attachments },
      context: { requestId: randomUUID(), idempotencyKey },
    };
    const result = queue && request.immediateSend && !sessionMessageId
      ? await agent.enqueueTurn(principal, params, 'send-now')
      : await agent.startTurn(principal, params);
    const id = result.turn.id;
    if (!queue) return { accepted: true, turnId: agent.runtimeTurnId(sessionId, id) };
    const entry = agent.queueEntries(sessionId).find(row => row.turn.id === id);
    return { ...summary(entry ?? { turn: result.turn, content, userMessageId, sessionMessageId }), promotion: result.promotion };
  }

  async function invoke(channel, [input]) {
    const { sessionId, turnId } = input ?? {};
    const op = IPC.invoke;
    switch (channel) {
      case op.agentPrompt: return send(input);
      case op.agentQueuePush: return send(input, true);
      case op.agentQueueList:
        if (input.attach) await agent.attach(principal, { sessionId, role: 'owner', includeSnapshot: false });
        return { entries: agent.queueEntries(sessionId).map(summary) };
      case op.agentQueueRemove: await agent.cancelTurn(principal, turnId); return { ok: true };
      case op.agentQueuePrioritize: await agent.prioritizeTurn(principal, turnId); return { ok: true };
      case op.agentQueueReorder:
        if (!['up', 'down'].includes(input.direction)) throw invalid('队列移动方向无效');
        return agent.reorderTurn(principal, turnId, input.direction);
      case op.agentQueueSteer: return agent.steerQueuedTurn(principal, input);
      case op.agentGetStatus: {
        const status = await runtime.getStatus(input);
        const currentTurnId = runtime.activeTurnId(input);
        return { status: currentTurnId ? { ...status, isRunning: true, currentTurnId } : status };
      }
      case op.agentSteer:
        if (!input.expectedTurnId || (!input.content?.trim() && !input.attachments?.length)) throw invalid('缺少目标回合或消息');
        return runtime.steer({ sessionId, turnId: input.expectedTurnId, content: input.content ?? '', userMessageId: input.messageId, attachments: input.attachments });
      case op.sessionSubagents:
        if (!sessionId) throw invalid('缺少会话标识');
        if (input.enabled === true) disabledSubagents.delete(sessionId);
        if (input.enabled === false) disabledSubagents.add(sessionId);
        return { enabled: !disabledSubagents.has(sessionId) };
      case op.agentStopSubagents: return sidecar.call('agent.stopSubagents', input);
      case op.subagentStop: return sidecar.call('agent.subagentStop', input);
      case op.subagentGuide: return sidecar.call('agent.subagentGuide', input);
      case op.agentCompact:
        return runtime.withSessionOperation(sessionId, async () => {
          if (runtime.isBusy(sessionId)) throw Object.assign(new Error('当前会话正在执行'), { errorCode: ErrorCodes.AGENT_BUSY });
          try { return await runtime.compact(sessionId); }
          finally { release(sessionId); }
        });
      case op.agentStop:
        if (turnId && runtime.activeTurnId(sessionId) !== turnId) return { requested: false };
        return runtime.stop(sessionId);
      case op.agentAbort: {
        const target = runtime.activeTurnId(sessionId);
        if (!target || (turnId && target !== turnId)) return { aborted: false };
        interrupted.add(target);
        await runtime.abort(sessionId, target);
        return { aborted: true };
      }
      case op.toolResolvePermission: {
        const result = await host.call('permissions.resolve', input);
        agent.settleApprovalExternally(input.requestId, { decision: input.decision });
        return result;
      }
      case op.askToolResolve:
        await runtime.respondInput(input);
        agent.settleInputExternally(sessionId, input.requestId);
        return { ok: true };
      case op.plansResolve: {
        const result = await resolvePlan(input);
        agent.settleApprovalExternally(input.proposalId, {});
        return result;
      }
    }
  }
  async function execute(q) {
    const { executionId, sessionId, turnId, toolName } = q;
    const current = () => sessionId && turnId && (q.backgroundSubagent === true
      ? isBackgroundSubagentTurnActive(registry, sessionId, turnId, q.backgroundDelegationId)
      : runtime.isTurnDispatchable(sessionId, turnId) && !interrupted.has(turnId));
    const cancelled = { executionId, ok: false, errorCode: 'TOOL_TURN_CANCELLED', content: { error: '工具所属回合已结束' } };
    if (!current()) return cancelled;
    try {
      const service = tools.find(item => item.tools.some(tool => tool.name === toolName));
      const result = service
        ? { executionId, ok: true, content: await service.execute(sessionId, q.args, q.mode, toolName) }
        : await extensions.execute(q, current);
      return current() ? result : cancelled;
    } catch (error) {
      return { executionId, ok: false, errorCode: error.errorCode ?? 'TOOL_FAILED', content: { error: error.message } };
    }
  }
  const detach = host.onNotification((method, q) => {
    if (method !== 'plugins.execute') return;
    void execute(q).then(result => host.call('plugins.resolveExecution', result))
      .catch(() => log('warn', '工具执行回执未送达'));
  });
  return {
    sidecar, runtime, configuration: runtime.configuration, agentHost: agent, invoke, send,
    pendingAsks: id => agent.getPendingAsks(id),
    busy: id => id ? runtime.isBusy(id) || hasDelegates(id) : runtime.hasPendingWork() || agent.queue.hasQueuedTurns(),
    async start() {
      await host.call('session.recoverInflightMessages');
      await sidecar.call('sidecar.configure', { hostBinary: host.binaryPath, dataDir });
      await agent.start();
      await plans.drainApprovedPlanExecutions();
    },
    async stop() {
      detach();
      offDelegates();
      plans.dispose();
      await sidecar.dispose();
      await runtime.dispose();
      agent.dispose();
    },
  };
}
