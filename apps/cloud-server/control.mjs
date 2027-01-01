import { createServer } from 'node:http';
import { once } from 'node:events';
import { APP_VERSION, IPC } from '../../packages/shared/dist/index.js';
import * as configTransfer from '../desktop/electron/main/config-transfer.ts';
import { globalInstructions } from './web/common.mjs';
import { createConfigFiles, files } from '../../docker/agent/cloud-overlay/files/service/files.mjs';
import { environment } from '../../docker/agent/environment/control.mjs';

// 与现有管理中心约定一致：探测失败不能当作空闲，不能因为没有 WebSocket 就停止实例。
export async function activity({ host, agent, background: continuationsService, browser, terminal, schedule }) {
  const occupied = { busy: true, nextWakeAt: null };
  const busy = () => agent.busy() || continuationsService.busy() || browser.busy() || schedule.busy();
  if (busy()) return occupied;
  const [report, background, continuations, plans, health, delegates, shell] = await Promise.all([
    host.call('goals.cloudActivity', {}, 5000), host.call('backgroundTasks.list', {}, 5000),
    host.call('backgroundContinuations.list', {}, 5000), host.call('plans.queuedExecutions', {}, 5000),
    agent.sidecar.call('sidecar.health', {}, 5000),
    agent.sidecar.call('agent.listSubagents', { activeSessionIdsOnly: true }, 5000), terminal.busy(),
  ]);
  if (busy() || shell || health.busy !== false || delegates.sessionIds.length || plans.executions.length ||
      continuations.tasks.length || continuations.pending.length || background.tasks.some(task =>
        !['exited', 'failed', 'stopped'].includes(task.state) || (task.continuation !== undefined &&
          !['started', 'consumed', 'cancelled', 'failed'].includes(task.continuation)))) return occupied;
  return report;
}

export function instanceConfigFiles({ host, dataDir, emit }) {
  return createConfigFiles(configTransfer, run => run({
    host, instructionPath: globalInstructions(dataDir), managedProxy: true, isPackaged: false,
    saveSettings: patch => host.call('settings.set', patch),
  }), () => {
    emit(IPC.event.settingsChanged, { reload: true });
    emit(IPC.event.pluginChanged, { reason: 'subagent' });
  });
}

// 文件与环境服务操作的是整个容器文件系统，只在实例镜像入口启用。
export async function startControl(options) {
  const { network, secret } = options;
  const config = instanceConfigFiles(options);
  let transfers = 0;
  const server = createServer(async (req, res) => {
    function send(status, body) {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    }
    if (req.headers.authorization !== `Bearer ${secret}`) return send(401, { error: '认证失败' });
    try {
      if (req.url.startsWith('/_cloud/files/')) {
        transfers++;
        try { return await files(req, res, [], () => { throw new Error('不存在待处理的原生选择器'); }, config); }
        finally { transfers--; }
      }
      if (req.method !== 'POST') return send(404, { error: '接口不存在' });
      req.setEncoding('utf8');
      let raw = '';
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const action = req.url.slice(1);
      if (action === 'activity') {
        const report = await activity(options);
        return send(200, { ...report, busy: report.busy || transfers > 0 });
      }
      if (action === 'probe' || action === 'routes') return send(200, await network[action](body));
      if (['diagnose', 'configure', 'clear-cache', 'shared-release'].includes(action)) {
        const result = await environment(action, body);
        if (action === 'diagnose') result.version = APP_VERSION;
        return send(200, result);
      }
      send(404, { error: '接口不存在' });
    } catch (error) {
      if (error instanceof SyntaxError) return send(400, { error: '请求格式错误' });
      send(error.status || 500, { error: error.status ? error.message : '实例控制操作失败' });
    }
  });
  server.requestTimeout = 0;
  server.listen(7879, '0.0.0.0');
  await once(server, 'listening');
  return { stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
