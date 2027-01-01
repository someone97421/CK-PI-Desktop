import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorCodes, IPC } from '../../../packages/shared/dist/index.js';
import { createHeadlessLaunchResolver } from '../../../packages/host-runtime/src/launch-resolver.ts';
import { createOAuth } from './index.mjs';

const op = IPC.invoke;
function fixture() {
  const events = [], secrets = new Map();
  const finished = Promise.withResolvers();
  const vendor = { id: 'openai-codex', name: '模拟供应商', auth: { oauth: {} } };
  const model = { id: 'mock', api: 'openai-codex-responses', baseUrl: 'https://model.invalid' };
  let row;
  const host = { async call(method, input) {
    switch (method) {
      case 'providers.create': row = { ...input, id: 'p', enabled: true }; return { provider: row };
      case 'providers.update': Object.assign(row, input); return { provider: row };
      case 'providers.list': return { providers: row ? [row] : [] };
      case 'providers.get': return { provider: row };
      case 'providers.delete': row = undefined; return { ok: true };
      case 'secrets.set':
        secrets.set(input.secretRef, input.value);
        if (input.secretRef === 'secret:provider:p:oauth') row.hasOauth = true;
        return {};
      case 'secrets.getForRuntime': return { value: secrets.get(input.secretRef) };
      case 'commandShells.list': return { configuredId: null, choices: [], fallback: false,
        effective: { id: 'bash', dialect: 'posix', label: 'bash', isDefault: true, available: true } };
      case 'skills.active': case 'agents.active': case 'agents.disabledBuiltins': return {};
      default: throw Error(method);
    }
  } };
  const oauth = createOAuth({ host, emit(channel, event) {
    assert.equal(channel, IPC.event.providersOauth);
    events.push(event);
    if (event.kind === 'done' || event.kind === 'error') finished.resolve();
  }, createModels: store => ({
    getProviders: () => [vendor], getProvider: () => vendor, setProvider() {},
    refresh() {}, getAvailable: () => [model], getModel: () => model,
    async login(id, kind, interaction) {
      const method = await interaction.prompt({ type: 'select', options: [{ id: 'browser' }, { id: 'device_code' }] });
      assert.equal(method, 'device_code');
      const code = await interaction.prompt({ type: 'text', message: '模拟输入' });
      if (code !== 'mock-input') throw Error(code);
      await store.modify(id, () => ({ type: kind, refresh: 'mock-refresh' }));
    },
    async getAuth(id) {
      const next = await store.modify(id, old => ({ ...old, access: 'mock-access' }));
      return { auth: { apiKey: next.access } };
    },
  }) });
  return { oauth, events, host, secrets, finished: finished.promise };
}

async function prompt({ oauth, events }) {
  const { loginId } = await oauth.invoke(op.providersOauthStart, ['openai-codex']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events[0].request.type, 'text');
  return { loginId, promptId: events[0].request.promptId };
}

test('回环登录在创建账号前拒绝，停止服务清除未完成登录', async () => {
  const f = fixture();
  for (const id of ['openrouter', 'openai']) {
    await assert.rejects(f.oauth.invoke(op.providersOauthStart, [id]), { errorCode: ErrorCodes.UNSUPPORTED });
  }
  assert.equal(f.secrets.size, 0);
  await prompt(f);
  await f.oauth.stop();
  assert.deepEqual(await f.host.call('providers.list'), { providers: [] });
});

test('授权错误不把原始输入或响应带回网页', async () => {
  const f = fixture();
  await f.oauth.invoke(op.providersOauthRespond, [{ ...await prompt(f), value: 'mock-sensitive' }]);
  await f.finished;
  assert.equal(f.events.at(-1).kind, 'error');
  assert.doesNotMatch(JSON.stringify(f.events), /mock-sensitive/);
  await f.oauth.stop();
});

test('账号按模型解析，凭据仅走 sidecar 请求，未注入回调的宿主仍拒绝 OAuth', async () => {
  const f = fixture();
  const { oauth, host, secrets, events } = f;
  const request = await prompt(f);
  await oauth.invoke(op.providersOauthRespond, [{ ...request, value: 'mock-input' }]);
  await f.finished;
  assert.equal(events.at(-1).kind, 'done');
  const { provider } = await host.call('providers.get');
  provider.models[0].availableForSubagents = true;
  provider.baseUrl = 'https://row.invalid';
  const options = { getHost: () => host, dataDir: 'mock-instance', log() {} };
  await assert.rejects(createHeadlessLaunchResolver(options).resolve('s', {}, {}), /headless host/);
  let resolver, bindings;
  const launch = oauth.launch({
    setVendorAuthResolver(fn) { resolver = fn; },
    setVendorAuthBindings(id, rows) { bindings = rows; },
    clearVendorAuthBindings() { bindings = []; },
  });
  const { sidecarParams } = await createHeadlessLaunchResolver({ ...options, ...launch }).resolve('s', {}, {});
  assert.equal(sidecarParams.provider.baseUrl, 'https://model.invalid');
  assert.equal(sidecarParams.subagentProviders['p/mock'].apiKey, '');
  launch.bind(sidecarParams);
  assert.deepEqual([...new Set(bindings.map(row => row.providerId))], ['p']);
  assert.deepEqual(await resolver({ providerId: 'p' }), { apiKey: 'mock-access' });
  assert.match(secrets.get('secret:provider:p:oauth'), /mock-access/);
  assert.doesNotMatch(JSON.stringify([events, sidecarParams, await oauth.test('p')]), /mock-(access|refresh)/);
  launch.release('s');
  assert.deepEqual(bindings, []);
  await oauth.invoke(op.providersOauthDelete, ['p']);
  await oauth.stop();
});
