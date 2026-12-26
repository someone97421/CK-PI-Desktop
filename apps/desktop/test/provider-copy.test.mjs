import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
register(new URL('./helpers/react-alias-hooks.mjs', import.meta.url));
const { __mount, __render, __unmount } = await import('./helpers/react-hook-stub.mjs');
const { api } = await import('../src/lib/api.ts');
const { useProviderModels } = await import('../src/components/settings/useProviderModels.ts');
const { copyProviderConfiguration } = await import('../src/components/settings/provider-copy.ts');
const source = () => ({
  id: 'original', name: 'Example', authKind: 'api_key_and_base_url',
  baseUrl: 'https://api.example.test/v1', apiStyle: 'responses',
  hasSecret: true, secretRef: 'secret:original', secretValue: 'never-copy',
  headers: { 'X-Custom-Token': 'fixture-value', 'User-Agent': 'custom' },
  oauthAccountLabel: 'private-account', unknown: 'never-copy',
  models: [{ id: 'model', alias: 'Fast', contextWindow: 32000, maxTokens: 4000,
    thinkingLevels: ['off', 'high'], defaultThinkingLevel: 'high',
    supportsImages: true, supportsDocuments: null, availableForSubagents: true,
    contextWindowSource: 'catalog', maxTokensSource: 'user',
    videoTransport: 'url', maxInlineAudioMB: 2.5, maxInlineVideoMB: 21.75,
    secretValue: 'never-copy' }],
});
test('副本保留密钥来源和请求头，不复用原服务身份或登录信息', () => {
  const original=source(); const before=structuredClone(original);
  const copy=copyProviderConfiguration(original, 'Example (copy)');
  assert.equal(copy.keySourceId, original.id);
  assert.equal(copy.authKind, original.authKind);
  assert.deepEqual(copy.headers, original.headers);
  assert.equal(copy.oauthAccountLabel, undefined);
  copy.headers['User-Agent'] = 'changed';
  assert.equal(copy.apiStyle, 'responses');
  assert.equal(copy.baseUrl, original.baseUrl);
  assert.equal(copy.models[0].alias, 'Fast');
  assert.equal(copy.models[0].supportsImages, true);
  assert.equal(copy.models[0].supportsDocuments, null);
  assert.equal(copy.models[0].contextWindowSource, 'catalog');
  assert.equal(copy.models[0].maxTokensSource, 'user');
  assert.equal(copy.models[0].availableForSubagents, true);
  assert.equal(copy.models[0].videoTransport, 'url');
  assert.equal(copy.models[0].maxInlineAudioMB, 2.5);
  assert.equal(copy.models[0].maxInlineVideoMB, 21.75);
  assert.ok(!JSON.stringify(copy).includes('never-copy'));
  copy.name='Changed'; copy.apiStyle='anthropic_messages';
  copy.models[0].alias='Changed'; copy.models[0].thinkingLevels.push('low');
  copy.models.push({...copy.models[0],id:'another'});
  assert.deepEqual(original,before);
});
test('copy omits legacy video transport and unset media limits', () => {
  const original = source();
  original.models[0].videoTransport = 'provider-file';
  delete original.models[0].maxInlineAudioMB;
  delete original.models[0].maxInlineVideoMB;
  const [model] = copyProviderConfiguration(original, 'Copy').models;
  assert.ok(!Object.hasOwn(model, 'videoTransport'));
  assert.ok(!Object.hasOwn(model, 'maxInlineAudioMB'));
  assert.ok(!Object.hasOwn(model, 'maxInlineVideoMB'));
  assert.equal(original.models[0].videoTransport, 'provider-file');
});
test('each new copy has its own model settings and no stored-provider identity', () => {
  const original=source();
  const a=copyProviderConfiguration(original,'A'); const b=copyProviderConfiguration(original,'B');
  a.models[0].thinkingLevels.length=0;
  assert.deepEqual(b.models[0].thinkingLevels,['off','high']);
  assert.equal(a.id,undefined); assert.equal(a.hasSecret,undefined);
  assert.notEqual(a.headers, b.headers);
});
test('未设置密钥或无需认证时不读取原服务密钥', () => {
  assert.equal(copyProviderConfiguration({...source(),hasSecret:false},'Copy').keySourceId, undefined);
  assert.equal(copyProviderConfiguration({...source(),authKind:'none'},'Copy').keySourceId, undefined);
});
test('原地址包含参数、片段或路径时不擅自清空或改写', () => {
  for(const url of ['https://user:password@example.test/v1','https://example.test/?key=secret','https://example.test/#secret','https://example.test/v1/responses/']) {
    assert.equal(copyProviderConfiguration({...source(),baseUrl:url},'Copy').baseUrl,url);
  }
});
test('vendor account logins cannot become copied API-key services', () => {
  assert.throws(()=>copyProviderConfiguration({...source(),authKind:'oauth'},'Copy'),/cannot be copied/);
});

test('named services retain their effective protocol when legacy apiStyle is absent', () => {
  const copy=copyProviderConfiguration({...source(),vendorKey:'anthropic',baseUrl:'https://api.anthropic.com',apiStyle:undefined},'Copy');
  assert.equal(copy.apiStyle,'anthropic_messages');
});

test('explicit protocols take precedence over matching endpoint presets', () => {
  for (const apiStyle of ['chat_completions', 'responses', 'opencode_go']) {
    const copy=copyProviderConfiguration({...source(),vendorKey:'custom',baseUrl:'https://api.openai.com/v1',apiStyle},'Copy');
    assert.equal(copy.apiStyle,apiStyle);
  }
});

for (const supportsReasoningEffort of [true, false, null]) {
  test(`copy preserves reasoning effort override ${supportsReasoningEffort}`, () => {
    const original = source();
    original.models[0].supportsReasoningEffort = supportsReasoningEffort;
    assert.equal(copyProviderConfiguration(original, 'Copy').models[0].supportsReasoningEffort, supportsReasoningEffort);
  });
}

test('读取密钥时不探测，改址取消自动请求，手动获取使用副本的密钥和请求头', (t) => {
  t.after(__unmount);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const list = t.mock.method(api, 'listProviderModels', async () => ({ models: [], source: 'remote' }));
  const draft = copyProviderConfiguration(source(), 'Copy');
  const form = { baseUrl: draft.baseUrl, headers: draft.headers, apiStyle: draft.apiStyle, apiKey: '' };
  __mount(() => useProviderModels(false, form));
  t.mock.timers.tick(1000);
  assert.equal(list.mock.callCount(), 0);
  form.apiKey = 'fixture-key';
  __render(() => useProviderModels(true, form));
  t.mock.timers.tick(1000);
  assert.equal(list.mock.callCount(), 1);
  assert.deepEqual(list.mock.calls[0].arguments[0], form);
  __render(() => useProviderModels(true, { ...form, apiKey: 'replacement' }));
  const moved = { ...form, baseUrl: 'https://another.example.test/v1', apiKey: 'replacement' };
  const renderMoved = () => useProviderModels(true, { ...moved, manualOnly: true });
  __render(renderMoved);
  const discovery = __render(renderMoved);
  t.mock.timers.tick(1000);
  assert.equal(list.mock.callCount(), 1);
  assert.equal(discovery.canReload, true);
  discovery.reload();
  assert.equal(list.mock.callCount(), 2);
  assert.deepEqual(list.mock.calls[1].arguments[0], moved);
});
