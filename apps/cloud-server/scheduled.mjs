import { IPC } from '../../packages/shared/dist/index.js';
import { createScheduledRunner, executeScheduledTask } from '../desktop/electron/main/runtime/scheduled-runner.ts';

export function createSchedule({ host, agent, emit, log }) {
  const runs = new Map();
  let stopped = false;
  const execute = (id, automatic = false) => executeScheduledTask({
    host, id, automatic, runs, isCurrent: () => !stopped && host.isAvailable(),
    prompt: (sessionId, content) => agent.send({ sessionId, content }),
  });
  const runner = createScheduledRunner({ getHost: () => host, execute: id => execute(id, true),
    report: error => log('warn', `定时任务调度失败：${error.errorCode ?? error.code ?? 'INTERNAL'}`) });
  const detach = agent.runtime.onTurnEnded(({ sessionId, reason, errorCode }) => {
    const runId = runs.get(sessionId);
    if (!runId) return;
    runs.delete(sessionId);
    void host.call('scheduled.finishRun', { runId, status: reason, errorCode })
      .catch(() => log('warn', '定时任务结果保存失败'));
  });
  async function invoke(channel, [input, automatic]) {
    switch (channel) {
      case IPC.invoke.scheduledList: return host.call('scheduled.list');
      case IPC.invoke.scheduledListRuns: return host.call('scheduled.listRuns', input ?? {});
      case IPC.invoke.scheduledCreate: return host.call('scheduled.create', input);
      case IPC.invoke.scheduledUpdate: return host.call('scheduled.update', input);
      case IPC.invoke.scheduledDelete: {
        const result = await host.call('scheduled.delete', { id: input });
        emit(IPC.event.sessionsChanged, {});
        return result;
      }
      case IPC.invoke.scheduledExecute: return execute(input, automatic === true);
      case IPC.invoke.scheduledRun: {
        const result = await host.call('scheduled.run', { id: input });
        runs.set(result.sessionId, result.runId);
        return result;
      }
    }
  }
  return { invoke, start: runner.start, busy: () => runs.size > 0,
    stop() { stopped = true; runner.stop(); detach(); } };
}
