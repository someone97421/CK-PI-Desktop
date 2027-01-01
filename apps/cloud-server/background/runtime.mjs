import { TRUSTED_BACKGROUND_CONTINUATION } from '../../../packages/agent-host/dist/index.js';
import { RuntimeService } from '../../../packages/host-runtime/dist/index.js';
import { isAgentLikeMode } from '../../../packages/shared/dist/index.js';
import { backgroundBatchCompletionMessage, handoff } from './modules.mjs';
import { createCloudConfiguration } from '../connector/control.mjs';

const failure = (errorCode, message) => Object.assign(new Error(message), { errorCode });

// 普通 prompt 会写入用户消息。只有 AgentHost 传递的宿主标记能进入工具结果通道。
export class BackgroundRuntime extends RuntimeService {
  #launch;
  #resume;
  constructor(options) {
    super(options);
    this.configuration = createCloudConfiguration(options.getHost(), this);
    this.#launch = options.launch;
  }

  // AgentHost 自己也会在 endTurn 时出队，不能只靠推迟外部 kick 来保证顺序。
  isBusy(id) {
    return super.isBusy(id) || this.configuration.hasPending(id);
  }

  async prepareTurn(id) {
    if (!super.isBusy(id) && this.configuration.hasPending(id)) await this.configuration.flush(id, true);
  }

  attachBackground(deps) {
    this.#resume = continuationHandler({ ...deps, runtime: this, launch: this.#launch });
    return () => { this.#resume = undefined; };
  }

  prompt(request) {
    const origin = request[TRUSTED_BACKGROUND_CONTINUATION];
    if (!origin) return super.prompt(request);
    const resume = this.#resume;
    if (!resume) throw new Error('后台续跑未连接');
    return this.withSessionOperation(request.sessionId, () => resume(request, origin));
  }
}

async function claimBash(host, sessionId, turnId, origin) {
  const { ids, sourceTurnId, requestId, consecutiveIdenticalFailures } = origin;
  const args = { sessionId, turnId };
  const jobs = ids.length === 1
    ? [await host.call('backgroundContinuations.claim', { ...args, id: ids[0] })]
    : (await host.call('backgroundContinuations.claimBatch', { ...args, ids })).jobs;
  // 领取前可能已被用户取消或读取，批次只交付 Host 实际认领的任务。
  if (!jobs.length || jobs.some(row => row?.job?.kind !== 'bash' || !ids.includes(row.job.id) ||
      !['exited', 'failed', 'stopped'].includes(row.state))) throw new Error('后台任务缺少有效的结束快照');
  return backgroundBatchCompletionMessage(jobs.map(row => row.job.id), turnId, jobs, sourceTurnId, requestId, consecutiveIdenticalFailures);
}

function continuationHandler({ host, runtime, sidecar, current, publish, launch }) {
  const transcript = {
    async call(method, args) {
      const receipt = await host.call(method, args);
      if (receipt?.ok !== true) throw new Error('未确认后台结果写入');
      return receipt;
    },
  };
  return async ({ sessionId, permissionCeiling }, origin) => {
    const report = origin.kind === 'subagent';
    function check(turnId) {
      if (!current() || origin.host !== host || (turnId && !runtime.isTurnDispatchable(sessionId, turnId))) {
        throw failure('PERMISSION_DENIED', '后台续跑已失效');
      }
      if (report) handoff.assertReportCurrent(origin, sidecar, sessionId);
    }
    check();
    if (runtime.isBusy(sessionId)) throw failure('AGENT_BUSY', '会话忙碌');
    const [settings, { session }] = await Promise.all([
      host.call('settings.get'), host.call('session.get', { id: sessionId, messageLimit: 1, contentLimit: 1 }),
    ]);
    if (!session) throw failure('SESSION_NOT_FOUND', '会话不存在');
    if (report ? !isAgentLikeMode(session.mode) : session.mode !== 'agent' || session.remoteWorkspace || settings.backgroundJobContinuationEnabled === false) {
      throw failure('PERMISSION_DENIED', '当前会话不允许后台续跑');
    }
    check();
    const { providerId, modelId, sidecarParams, projectPath } = await launch.resolve(sessionId, session, settings);
    check();
    sidecar.setProjectInstructionRoot(sessionId, projectPath);
    const turnId = await runtime.beginTurn(sessionId, providerId, modelId, undefined, permissionCeiling);
    const dispatchable = () => current() && runtime.isTurnDispatchable(sessionId, turnId);
    try {
      check(turnId);
      let message;
      if (report) {
        message = await handoff.persistTaskReport(origin, sessionId, turnId, transcript, sidecar, dispatchable, publish);
      } else {
        message = await claimBash(host, sessionId, turnId, origin);
        check(turnId);
        await transcript.call('session.appendMessage', { sessionId, turnId, message });
        check(turnId);
        publish({ sessionId, turnId, ts: Date.now(), event: { type: 'message_end', message } });
      }
      check(turnId);
      const receipt = await sidecar.call('agent.prompt', {
        ...sidecarParams, turnId, content: '', attachments: [], backgroundCompletion: message,
      });
      if (receipt?.turnId !== turnId) throw new Error('后台续跑未收到匹配的回执');
      if (report) handoff.recordPromptReceipt(origin, turnId, receipt);
      else if (receipt.accepted !== true) throw new Error('后台续跑被拒绝');
      return { turnId };
    } catch (error) {
      const code = error?.data?.errorCode ?? error?.errorCode ?? error?.code;
      await runtime.finishTurn(sessionId, 'error', typeof code === 'string' ? code : undefined, { turnId });
      // Bash 领取是一次性的；子代理报忙也必须明确未接收，才能走准入重试。
      if (code === 'AGENT_BUSY' && (!report || error.data?.promptAccepted !== false)) {
        throw new Error('后台续跑未确认接收', { cause: error });
      }
      throw error;
    }
  };
}
