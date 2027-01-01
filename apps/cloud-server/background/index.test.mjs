import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AgentHost } from '../../../packages/agent-host/dist/index.js';
import { IPC } from '../../../packages/shared/dist/index.js';
import { BackgroundRuntime, createBackground } from './index.mjs';

function link(call) {
  const listeners = new Set();
  return { call, listeners,
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    notify(...args) { for (const fn of listeners) fn(...args); },
  };
}

async function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const session = { id: 's', mode: 'agent', permissionMode: 'ask' };
  const jobs = new Map(), reports = new Map(), events = [], calls = [], warnings = [];
  const host = link(async (method, args) => {
    calls.push([method, args]);
    switch (method) {
      case 'settings.get': return { language: 'zh-CN' };
      case 'session.get': return { session };
      case 'session.beginTurn': return { turnId: 't', permissionCeiling: args.permissionCeiling };
      case 'session.appendMessage': case 'session.endTurn': return { ok: true };
      case 'backgroundContinuations.list': return { tasks: [...jobs.values()], pending: [...jobs.values()] };
      case 'backgroundContinuations.claim': {
        const row = jobs.get(args.id);
        jobs.delete(args.id);
        return { job: { kind: 'bash', id: args.id }, state: row.state };
      }
      case 'backgroundContinuations.consume': case 'backgroundContinuations.fail': jobs.delete(args.id); return { ok: true };
      case 'backgroundTasks.list': return { tasks: [...jobs.values()] };
      default: throw new Error(method);
    }
  });
  const sidecar = link(async (method, args) => {
    calls.push([method, args]);
    switch (method) {
      case 'agent.listPendingSubagentDeliveries': return { sessions: reports.size ? [{ sessionId: 's', ids: [...reports.keys()] }] : [] };
      case 'agent.claimSubagentDeliveries': return { deliveries: args.ids.map(id => reports.get(id)) };
      case 'agent.ackSubagentDeliveries': for (const id of args.ids) reports.delete(id); return { acknowledged: args.ids };
      case 'agent.getStatus': return { status: { isRunning: false } };
      case 'agent.listSubagents': return { subagents: [] };
      case 'agent.prompt': return sidecar.prompt(args);
      default: throw new Error(method);
    }
  });
  sidecar.prompt = ({ turnId }) => ({ accepted: true, turnId });
  sidecar.setProjectInstructionRoot = () => {};
  sidecar.onExit = fn => { sidecar.exit = fn; return () => { delete sidecar.exit; }; };
  const log = (...args) => warnings.push(args);
  const launch = { resolve: async sessionId => ({ providerId: 'p', modelId: 'm', sidecarParams: { sessionId } }) };
  const runtime = new BackgroundRuntime({ getHost: () => host, getSidecar: () => sidecar, launch, log });
  const agentHost = new AgentHost({ runtime, sessions: { get: async () => session } });
  runtime.onTurnEnded(({ sessionId, turnId }) => agentHost.endTurn(sessionId, turnId, 'failed'));
  const bg = createBackground({ host, agent: { runtime, agentHost, sidecar }, emit: (...args) => events.push(args), log });
  t.after(async () => { bg.stop(); agentHost.dispose(); await runtime.dispose(); });
  await bg.start();
  const tick = async (ms = 500) => { t.mock.timers.tick(ms); await setImmediate(); };
  const requests = name => calls.filter(([method]) => method === name).map(([, data]) => data);
  return { bg, host, sidecar, jobs, reports, events, requests, tick, runtime, warnings };
}

test('Bash 失败照实作为工具结果提交，回合关闭前保持占用', async t => {
  const { bg, host, jobs, events, requests, tick, runtime, warnings } = await setup(t);
  jobs.set('b', { sessionId: 's', id: 'b', state: 'failed' });
  host.notify('backgroundTasks.changed', {});
  assert.equal((await bg.invoke(IPC.invoke.backgroundTasksList, [])).tasks.length, 1);
  await tick();
  assert.deepEqual(warnings, []);
  const [prompt] = requests('agent.prompt');
  assert.equal(prompt.content, '');
  assert.equal(prompt.backgroundCompletion.toolResult.details.job.state, 'failed');
  assert.deepEqual(requests('session.appendMessage').map(item => item.message.role), ['tool']);
  assert.ok(events.some(([key]) => key === IPC.event.toast));
  assert.ok(bg.busy());
  await runtime.finishTurn('s', 'completed', undefined, { turnId: 't' });
  assert.equal(bg.busy(), false);
});

test('Bash 续跑回执错位只标记失败，不重放', async t => {
  const { jobs, sidecar, requests, tick } = await setup(t);
  jobs.set('b', { sessionId: 's', id: 'b', state: 'exited' });
  sidecar.prompt = () => ({ accepted: true, turnId: 'other' });
  await tick(); await tick(5000);
  assert.equal(requests('agent.prompt').length, 1);
  assert.equal(requests('backgroundContinuations.fail').length, 1);
  assert.equal(requests('session.endTurn')[0].status, 'error');
});

test('子代理交付超时后只核对回执；不因再次收到就绪通知重复发送', async t => {
  const { bg, sidecar, reports, requests, tick } = await setup(t);
  const delivery = { delegationId: 'd', agentName: 'worker', status: 'completed', report: 'done' };
  reports.set('d', delivery);
  sidecar.prompt = () => { throw new Error('timeout'); };
  sidecar.notify('subagent.deliveriesReady', { sessionId: 's' });
  await tick();
  assert.ok(bg.busy());
  assert.equal(requests('agent.ackSubagentDeliveries').length, 0);
  sidecar.notify('subagent.deliveriesReady', { sessionId: 's' });
  await tick(2000); await tick(2000);
  assert.equal(requests('agent.prompt').length, 1);
  assert.equal(requests('agent.ackSubagentDeliveries').length, 1);
  assert.equal((await bg.invoke(IPC.invoke.subagentsList, ['s'])).subagents[0].issue, 'delivery_unconfirmed');
  assert.equal(bg.busy(), false);
});

test('关闭移除订阅及定时器，不再领取后台任务', async t => {
  const { bg, host, sidecar, requests, tick } = await setup(t);
  sidecar.notify('subagent.statusChanged', { sessionId: 's', subagents: [{ status: 'running', delegationId: 'd' }] });
  assert.ok(bg.busy());
  bg.stop(); bg.stop();
  await tick(5000);
  assert.equal(host.listeners.size + sidecar.listeners.size, 0);
  assert.equal(sidecar.exit, undefined);
  assert.equal(requests('backgroundContinuations.list').length, 0);
  assert.equal(requests('agent.listPendingSubagentDeliveries').length, 0);
});

test('子代理收到匹配的回执后确认交付，报告不转为用户消息', async t => {
  const { reports, requests, tick, warnings } = await setup(t);
  reports.set('d', { delegationId: 'd', agentName: 'worker', status: 'failed', report: 'failed' });
  await tick();
  assert.deepEqual(warnings, []);
  const [prompt] = requests('agent.prompt');
  assert.equal(prompt.backgroundCompletion.toolResult.details.delegations[0].status, 'failed');
  assert.equal(prompt.userMessageId, undefined);
  assert.equal(reports.size, 0);
});

test('领取后关闭，即使写入回执迟到也不会发出续跑', async t => {
  const { bg, jobs, host, requests, tick } = await setup(t);
  const gate = Promise.withResolvers();
  const call = host.call;
  host.call = (method, args) => method === 'session.appendMessage' ? gate.promise : call(method, args);
  jobs.set('b', { sessionId: 's', id: 'b', state: 'exited' });
  await tick();
  assert.equal(jobs.size, 0);
  bg.stop();
  gate.resolve({ ok: true });
  await tick();
  assert.equal(requests('agent.prompt').length, 0);
  assert.equal(requests('session.endTurn')[0].status, 'error');
});
