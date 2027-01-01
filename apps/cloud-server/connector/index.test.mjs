import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AgentHost } from '../../../packages/agent-host/dist/index.js';
import { HostProcess, createHostSessionPort, createHostQueueStore } from '../../../packages/host-runtime/dist/index.js';
import { createTools } from '../../../plugins/lan-remote-control/mcp/tools.cjs';
import { createRunEvents } from '../../../plugins/lan-remote-control/mcp/events.cjs';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createCloudIpc } from '../ipc.mjs';
import { createConnector } from './index.mjs';
import { createCloudConfiguration, createControl } from './control.mjs';

const WebSocket = createRequire(new URL('../../../plugins/lan-remote-control/package.json', import.meta.url))('ws');

test('管理中心执行桥：独立卷、鉴权、V2 调用、实时事件与连接交接', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-connector-'));
  const dataDir = join(root, 'home/.pi-desktop');
  const path = join(root, 'workspace');
  const secret = randomUUID();
  const host = new HostProcess({
    onStderr: text => process.stderr.write(text),
    binaryPath: process.env.PI_HOST_CORE_BIN ?? resolve(import.meta.dirname, '../../../target/release/pi-desktop-host-core'),
    dataDir, env: { HOME: join(root, 'home'), PI_DESKTOP_PLUGIN_MARKET_URL: pathToFileURL(join(root, 'missing.json')).href },
  });
  const server = createServer();
  const bus = new EventEmitter();
  const listen = name => fn => { bus.on(name, fn); return () => bus.off(name, fn); };
  const runtime = { onEvent: listen('event'), onTurnEnded: listen('ended'), activeTurnId: () => null };
  const agentHost = new AgentHost({
    runtime, sessions: createHostSessionPort(() => host), queueStore: createHostQueueStore(() => host),
    approvals: { listPendingTools: async () => [] },
  });
  const agent = { runtime, agentHost, configuration: createCloudConfiguration(host, runtime), pendingAsks: id => agentHost.getPendingAsks(id) };
  const turnId = randomUUID();
  const invoke = createCloudIpc({ host, agent, root }, [(channel, [input]) => {
    if (channel === IPC.invoke.agentPrompt) {
      assert.equal(input.content, '模拟发送');
      return { accepted: true, turnId };
    }
  }]);
  const connector = createConnector({ agent, host, root, dataDir, secret, invoke });
  t.after(async () => {
    connector.stop();
    server.close();
    agentHost.dispose();
    await host.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path);
  await mkdir(dataDir, { recursive: true });
  await host.handshake();
  await host.call('workspace.set', { path });
  server.on('upgrade', connector.upgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/_cloud/execute`;
  const connect = async (token = secret, origin) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, origin });
    await once(ws, 'open');
    return ws;
  };
  await assert.rejects(connect('wrong'), /403/);
  await assert.rejects(connect(secret, 'https://example.invalid'), /403/);
  const ws = await connect();
  const frames = [];
  let id = 0;
  async function call(method, input) {
    const response = once(bus, 'response');
    ws.send(JSON.stringify({ method, input, id: ++id }));
    const [frame] = await response;
    assert.equal(frame.id, id);
    if (frame.error) throw Object.assign(new Error(frame.error.message), frame.error);
    return frame.value;
  }
  const desktop = {
    invoke: ({ args }) => call('invoke', args), subscribe: input => call('subscribe', input),
    getSessionSnapshot: input => call('getSessionSnapshot', input), unsubscribe: id => call('unsubscribe', id),
  };
  const events = createRunEvents({ desktop, onEvent: () => {} });
  ws.on('message', raw => {
    const frame = JSON.parse(raw);
    if (frame.event) events.onDesktopEvent(frame.event);
    if (frame.id) bus.emit('response', frame);
    else frames.push(frame);
  });
  const tools = createTools({ desktop, events });
  const actorId = randomUUID();
  const run = (tool, input) => tools.call(tool, input, { actorId, permissions: { read: true, messages: true } });
  await assert.rejects(call('connector/credentials/read'), { code: 'NOT_FOUND' });
  await assert.rejects(call('invoke', ['settings.get', {}, actorId]), { code: 'NOT_FOUND' });
  await assert.rejects(call('invoke', ['list_projects', {}, '']), { code: 'INVALID_PARAMS' });
  await assert.rejects(run('run_project_task', {}), { code: 'FORBIDDEN' });
  const { projects: [project] } = await run('list_projects');
  const input = { projectId: project.projectId, title: '测试项目', idempotencyKey: randomUUID() };
  const { sessionId } = await run('create_session', input);
  assert.ok(sessionId);
  assert.equal((await run('create_session', input)).sessionId, sessionId);
  await assert.rejects(run('create_session', { ...input, title: '不同' }), { code: 'CONFLICT' });
  assert.equal((await run('create_temporary_session', {})).session.temporary, true);
  await writeFile(join(path, 'note.txt'), '项目文件');
  assert.equal((await run('read_workspace_file', { sessionId, path: 'note.txt' })).content, '项目文件');
  await assert.rejects(run('read_workspace_file', { sessionId, path: '..' }), { code: 'FORBIDDEN' });
  const files = await run('read_project_files', { projectId: project.projectId, entries: [{ path: 'note.txt' }] });
  assert.equal(files.results[0].content, '1: 项目文件');
  await assert.rejects(desktop.subscribe({ sessionId: randomUUID() }), { code: 'NOT_FOUND' });
  assert.equal(agentHost.hub.subscriptionCount(), 0);
  assert.equal((await run('send_prompt', { sessionId, prompt: '模拟发送' })).runId, turnId);
  assert.equal(agentHost.hub.subscriptionCount(), 1);
  const target = { sessionId, runId: turnId };
  const { cursor } = await run('subscribe_run', target);
  const start = { sessionId, turnId, ts: Date.now(), event: { type: 'agent_start' } };
  agentHost.ingest(start);
  bus.emit('event', start);
  bus.emit('event', { ...start, sessionId: 'other' });
  const { turn } = await agentHost.startTurn({ subject: 'cloud', roles: ['owner'], pairedDevice: true }, {
    sessionId, admission: 'queue', input: { text: '等待执行' }, context: { requestId: randomUUID() },
  });
  const { entries } = await run('list_queue', { sessionId });
  assert.equal(entries[0].queueItemId, `queue:${turn.id}`);
  assert.ok(frames.some(f => f.event?.kind === 'agent.queueChanged' && f.event.payload.entries[0]?.id === turn.id));
  const snapshot = await desktop.getSessionSnapshot({ sessionId });
  assert.equal(snapshot.queuedTurns[0].queueItemId, entries[0].queueItemId);
  bus.emit('ended', { sessionId, turnId, reason: 'completed' });
  await desktop.getSessionSnapshot({ sessionId });
  assert.deepEqual((await run('get_run_events', { ...target, ...cursor })).events.map(e => e.type), ['start', 'completed']);
  assert.ok(!frames.some(f => f.event?.sessionId === 'other'));
  await events.close();
  assert.equal(agentHost.hub.subscriptionCount(), 0);
  frames.length = 0;
  bus.emit('ended', { sessionId, turnId, reason: 'completed' });
  await desktop.subscribe({ sessionId });
  assert.deepEqual(frames, [{ ended: { sessionId, turnId, reason: 'completed' } }]);
  const closed = once(ws, 'close');
  const next = await connect();
  await closed;
  assert.equal(agentHost.hub.subscriptionCount(), 0);
  connector.stop();
  await once(next, 'close');
  assert.deepEqual(bus.eventNames(), []);
});

test('endTurn 自动出队必须等 MCP 延迟配置写入完成', { timeout: 3000 }, async t => {
  const sessionId = randomUUID();
  const session = { id: sessionId, mode: 'agent', permissionMode: 'ask', modelId: '旧模型' };
  const applying = Promise.withResolvers();
  const commit = Promise.withResolvers();
  const started = Promise.withResolvers();
  const host = { async call(method, params) {
    if (method === 'session.get') return { session };
    assert.equal(method, 'session.configure');
    applying.resolve();
    await commit.promise;
    session.modelId = params.modelId;
    return { session };
  } };
  let active = 'running';
  const bus = new EventEmitter();
  const runtime = {
    activeTurnId: () => active,
    onTurnEnded(fn) { bus.on('end', fn); return () => bus.off('end', fn); },
    isBusy: id => Boolean(active) || configuration.hasPending(id),
    async prompt() { started.resolve(session.modelId); return { turnId: 'next' }; },
  };
  const configuration = createCloudConfiguration(host, runtime);
  const agentHost = new AgentHost({ runtime, sessions: { get: async () => session } });
  const control = createControl({ host, agent: { agentHost, runtime, configuration }, dataDir: process.env.PI_SCRATCH_DIR });
  t.after(() => { control.stop(); agentHost.dispose(); });
  await agentHost.startTurn({ subject: 'cloud', roles: ['owner'], pairedDevice: true }, {
    sessionId, admission: 'queue', input: { text: '下一轮' }, context: { requestId: randomUUID() },
  });
  assert.equal((await configuration.configure(sessionId, { modelId: '新模型', deferUntilIdle: true })).queued, true);
  active = null;
  agentHost.endTurn(sessionId, 'running', 'completed');
  bus.emit('end', { sessionId });
  await applying.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(agentHost.queueEntries(sessionId).length, 1);
  commit.resolve();
  assert.equal(await started.promise, '新模型');
});
