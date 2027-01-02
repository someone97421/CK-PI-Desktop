import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { IPC } from '../../packages/shared/dist/index.js';
import { startCloudServer } from './server.mjs';

const hostCoreBinary = process.env.PI_HOST_CORE_BIN ?? resolve(import.meta.dirname, '../../target/release/pi-desktop-host-core');
const rendererDir = resolve(import.meta.dirname, '../desktop/out/renderer');

async function instance(t) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-host-'));
  const password = randomUUID();
  const instance = { root, password, app: null };
  t.after(async () => {
    try { await instance.app?.stop(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await writeFile(join(root, '.cloud-secret'), password, { mode: 0o600 });
  return instance;
}

async function connect(instance) {
  const { root, password } = instance;
  const app = await startCloudServer({ root, hostCoreBinary, rendererDir, port: 0 });
  instance.app = app;
  assert.equal(app.status.bindAddress, '127.0.0.1');
  const post = (route, body, token) => fetch(new URL(route, app.status.url), {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
  });
  const login = await post('/api/login', { username: 'cloud', password, name: 'Cloud-0123456789abcdef test' });
  assert.equal(login.status, 200);
  const { result: { token } } = await login.json();
  const ipc = async (channel, ...args) => {
    const response = await post('/api/ipc', { channel, args }, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { app, post, token, ipc };
}

test('独立实例通过网页协议创建、读取并恢复会话，不能跨实例复用凭据', async t => {
  const first = await instance(t);
  const a = await connect(first);
  const { projectGet, projectList, projectGroupList, sessionList, sessionCreate, sessionGet } = IPC.invoke;
  const request = { channel: sessionList, args: [] };
  assert.equal((await a.post('/api/ipc', request)).status, 401);
  assert.equal((await a.ipc('session.create', {})).error.code, 'UNSUPPORTED');
  assert.equal((await a.ipc(sessionCreate, { isolated: true })).error.code, 'UNSUPPORTED');
  assert.equal((await a.ipc(sessionGet, {})).error.code, 'INVALID_ARGUMENT');
  const projectPath = (await a.ipc(projectGet)).data.workspace.path;
  assert.equal(projectPath, join(first.root, 'workspace'));
  for (const path of [first.root, resolve(first.root, '..'), join(first.root, '.cloud-secret')]) {
    assert.equal((await a.ipc(sessionCreate, { projectPath: path })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await a.ipc(IPC.invoke.projectSet, path)).error.code, 'INVALID_ARGUMENT');
  }
  const privateFile = await a.ipc(IPC.invoke.fsRead, { temporaryWorkspacePath: first.root, path: '.cloud-secret' });
  assert.equal(privateFile.ok, false);
  assert.ok(!JSON.stringify(privateFile).includes(first.password));
  assert.ok(Array.isArray((await a.ipc(projectList)).data.projects));
  assert.ok(Array.isArray((await a.ipc(projectGroupList)).data.groups));
  const created = await a.ipc(sessionCreate, { title: '无头会话', projectPath, mode: 'chat' });
  assert.equal(created.ok, true, created.error?.message);
  const { id, mode } = created.data.session;
  assert.equal(mode, 'plan');
  assert.equal((await a.app.activity()).busy, false);
  assert.ok((await a.ipc(IPC.invoke.pluginViews, { sessionId: id })).data.some(view => view.viewId === 'terminal'));
  assert.ok((await a.ipc(IPC.invoke.backgroundTasksList)).ok);
  assert.ok((await a.ipc(sessionList)).data.sessions.some(row => row.id === id));
  const detail = await a.ipc(sessionGet, { id, messageAround: '', messageLimit: 0, contentLimit: 0 });
  assert.equal(detail.data.session.id, id);
  const b = await connect(await instance(t));
  const save = await a.ipc(IPC.invoke.agentInstructionsSave, { scope: 'global', content: '实例 A' });
  assert.equal(save.data?.file.path, join(first.root, 'home/.pi/agent/AGENTS.md'), save.error?.message);
  assert.equal((await b.ipc(IPC.invoke.agentInstructionsGet)).data.global.exists, false);
  assert.equal((await b.post('/api/ipc', request, a.token)).status, 401);
  assert.deepEqual(await b.ipc(sessionGet, id), { ok: true, data: { session: null } });
  await a.app.stop();
  assert.equal((await a.app.closed).intentional, true);
  first.password = randomUUID();
  await writeFile(join(first.root, '.cloud-secret'), first.password);
  const reopened = await connect(first);
  assert.equal((await reopened.post('/api/ipc', request, a.token)).status, 401);
  const saved = await reopened.ipc(sessionGet, { id, messageLimit: 10 });
  assert.equal(saved.data.session.title, '无头会话');
  assert.deepEqual(saved.data.session.messages, []);
});

test('网页发消息，模型调用真实 Read，WebSocket 返回并持久化回复', { timeout: 25000 }, async t => {
  const config = await instance(t);
  const calls = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    calls.push(input);
    const frame = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `test-${calls.length}`, object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length === 1) {
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'test-read', type: 'function',
        function: { name: 'Read', arguments: JSON.stringify({ path: 'fixture.txt' }) } }] });
      frame({}, 'tool_calls');
    } else {
      frame({ role: 'assistant', content: 'CLOUD_OK' });
      frame({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const dns = new URL('../../scripts/e2e/remote-mvp-dns.mjs', import.meta.url);
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--import=${dns.href}`;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  });
  const { app, token, ipc } = await connect(config);
  const op = IPC.invoke;
  const modelId = 'mvp-fixture';
  const { data: { provider } } = await ipc(op.providersCreate, {
    name: 'Cloud fixture', vendorKey: 'openai', type: 'native', protocol: 'openai', authKind: 'none',
    baseUrl: `http://remote-mvp.test:${model.address().port}/v1`, apiStyle: 'chat_completions', defaultModelId: modelId,
    models: [{ id: modelId, contextWindow: 32768, maxTokens: 2048, thinkingLevels: [] }],
    supportsReasoning: false, supportedThinkingLevels: [],
  });
  const projectPath = join(config.root, 'workspace');
  assert.ok((await ipc(op.agentInstructionsSave, { scope: 'global', content: 'CLOUD_SCOPE_EVIDENCE' })).ok);
  await writeFile(join(projectPath, 'fixture.txt'), 'CLOUD_FILE_EVIDENCE');
  const { data: { session: { id: sessionId } } } = await ipc(op.sessionCreate, { projectPath, providerId: provider.id, modelId });
  const ws = new WebSocket(new URL('/ws', app.status.url.replace('http:', 'ws:')));
  t.after(() => ws.close());
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token }));
  const [ready] = await once(ws, 'message');
  assert.equal(JSON.parse(ready.data).type, 'ready');
  const events = [];
  const done = new Promise((accept, reject) => ws.addEventListener('message', ({ data }) => {
    const frame = JSON.parse(data);
    if (frame.channel !== IPC.event.agentMessage) return;
    const { event } = frame.args[0];
    events.push(event.type);
    if (event.type === 'error') reject(new Error(JSON.stringify(event)));
    if (event.type === 'agent_end') accept();
  }));
  const upload = await fetch(new URL('/api/upload?target=renderer', app.status.url), {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-session-id': sessionId,
      'x-filename': 'note.txt', 'content-type': 'text/plain' }, body: 'cloud upload',
  });
  const { files: attachments } = await upload.json();
  assert.equal(attachments?.length, 1);
  const result = await ipc(op.agentPrompt, { sessionId, messageId: randomUUID(), content: '读取 fixture.txt', attachments });
  assert.equal(result.data?.accepted, true, JSON.stringify(result.error));
  await done;
  assert.equal(calls.length, 2);
  assert.ok(JSON.stringify(calls[0].messages).includes('CLOUD_SCOPE_EVIDENCE'));
  assert.ok(calls[1].messages.some(m => m.role === 'tool' && JSON.stringify(m).includes('CLOUD_FILE_EVIDENCE')));
  assert.ok(events.includes('message_end'));
  ws.close();
  await app.stop();
  const reopened = await connect(config);
  const { data: { session } } = await reopened.ipc(op.sessionGet, sessionId);
  assert.ok(session.messages.some(m => m.role === 'assistant' && m.content === 'CLOUD_OK'));
  assert.equal(session.messages.find(m => m.role === 'user').attachments[0].name, 'note.txt');
});

test('网页安装独立插件包：默认弹窗、会话视图、资源、桥接、重载及权限回收', { timeout: 15000 }, async t => {
  const { pack } = await import('../../packages/plugin-devkit/dist/pack.js');
  const config = await instance(t);
  const { app, ipc, post, token } = await connect(config);
  const path = join(config.root, 'uploads', 'panel-example');
  const id = 'example.web-panel', op = IPC.invoke;
  await mkdir(join(path, 'ui'), { recursive: true });
  await writeFile(join(path, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id, name: '网页示例', version: '1.0.0', main: 'main.js', permissions: ['ui.panel', 'ui.view'],
    ui: { panel: 'ui/index.html', title: '我的面板', width: 580, height: 410 },
    contributes: { views: [{ id: 'board', entry: 'ui/index.html', title: '看板', placement: 'workPanel', scope: 'session' }] },
  }));
  await writeFile(join(path, 'main.js'), `exports.onPanelInvoke = async (channel, payload) => {
    if (channel === 'demo.save') await pi.plugin.setSettings({ value: payload.value });
    return (await pi.plugin.getSettings()).value;
  };`);
  await writeFile(join(path, 'ui/index.html'), '<!doctype html><html><head><script src="demo.js"></script></head><body>示例</body></html>');
  await writeFile(join(path, 'ui/demo.js'), 'window.pluginBridge.invoke("demo.load")');
  const { packagePath } = await pack(path);
  const installed = await ipc(op.pluginInstallFromPackage, { path: packagePath });
  assert.equal(installed.ok, true, installed.error?.message);
  const row = (await ipc(op.pluginList)).data.plugins.find(item => item.id === id);
  assert.equal(row.ui.panel, 'ui/index.html');
  const { data: { session: { id: sessionId } } } = await ipc(op.sessionCreate, { projectPath: join(config.root, 'workspace') });
  const views = async () => (await ipc(op.pluginViews, { sessionId })).data.filter(item => item.pluginId === id);
  assert.equal((await views())[0].ref, `${id}/board`);
  const open = async (viewId, sid) => {
    const reply = await (await post('/api/plugin-view/open', { pluginId: id, viewId, sessionId: sid }, token)).json();
    assert.ok(reply.result, reply.error?.message);
    return reply.result;
  };
  const panel = await open('@panel');
  assert.equal(panel.title, '我的面板');
  assert.equal(panel.width, 580);
  const url = new URL(panel.url, app.status.url);
  assert.match(await (await fetch(url)).text(), /pluginBridge/);
  assert.equal((await fetch(new URL('demo.js', url))).status, 200);
  const invoke = async (handle, channel, payload) => (await post(`/api/plugin-view/${handle.id}/invoke`, { channel, payload }, token)).json();
  assert.equal((await invoke(panel, 'demo.save', { value: 42 })).result, 42);
  assert.equal((await ipc(op.pluginReload, id)).ok, true);
  const board = await open('board', sessionId);
  assert.equal(new URL(board.url, app.status.url).searchParams.get('piSessionId'), sessionId);
  assert.equal((await invoke(board, 'demo.load')).result, 42);
  assert.equal((await invoke(board, 'session.getActive')).result.sessionId, sessionId);
  await ipc(op.pluginSetScope, { id, scope: { mode: 'projects', projects: ['/other'] } });
  assert.deepEqual(await views(), []);
  assert.ok((await invoke(board, 'demo.load')).error);
  await ipc(op.pluginDisable, id);
  assert.ok((await invoke(panel, 'demo.load')).error);
  assert.equal((await ipc(op.pluginUninstall, id)).ok, true);

  // 同名本地包必须在覆盖注册表和安装目录前被拒绝。
  const browser = async () => (await ipc(op.pluginList)).data.plugins.find(item => item.id === 'pi.browser');
  const before = await browser();
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ schemaVersion: 1, id: 'pi.browser',
    name: '同名插件', version: '9.9.9', main: 'main.js', permissions: ['ui.panel'], ui: { panel: 'ui/index.html' } }));
  const duplicate = await pack(path);
  const refused = await ipc(op.pluginInstallFromPackage, { path: duplicate.packagePath });
  assert.match(refused.error.message, /宿主接管/);
  assert.deepEqual(await browser(), before);
});
