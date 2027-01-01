import { ErrorCodes, IPC, OAUTH_AUTH_KIND } from '../../../packages/shared/dist/index.js';
import { createCatalog } from '../web/providers.mjs';
import { VendorOAuth } from '../../desktop/electron/main/oauth.ts';
import { fail, required, WebInputError } from '../web/common.mjs';

// pi-ai 的交互协议没有声明回调能力。仅在可选登录方式中代选无头分支，绝不把浏览器分支交给客户端选择。
const headlessMethod = new Map([
  ['anthropic', 'copy_code'], ['openai-codex', 'device_code'], ['radius', 'device-code'],
]);
const loopbackOnly = new Set(['openai', 'openrouter']);
const unsupported = '该登录方式需要客户端本地回调，云端不支持';

export function createOAuth({ host, emit, catalog = createCatalog(), createModels }) {
  const logins = new Map();
  // 供应商可能在 start 返回前同步发出提示或结束事件。两条路径共享同一份回执。
  function login(id) {
    if (!logins.has(id)) logins.set(id, Promise.withResolvers());
    return logins.get(id);
  }
  const starting = new Set();
  let stopped = false;
  const oauth = new VendorOAuth({
    call: (method, params) => host.call(method, params),
    createModels,
    // 让原界面显示可复制的授权链接，不在服务器打开浏览器。
    openExternal: async () => { throw new Error('请在客户端打开授权链接'); },
    onAccountModels: (id, models) => catalog.setAccountModels(id, models),
    onAccountRemoved: id => catalog.deleteAccount(id),
    async modelConfigFor({ providerId, vendorKey, option }) {
      await catalog.loadLocal();
      return catalog.modelConfigFor({ providerId, vendorKey, ...option });
    },
    emit(event) {
      const { loginId, vendorId, kind, request } = event;
      if (kind === 'prompt' && request.type === 'select' && headlessMethod.has(vendorId)) {
        const value = headlessMethod.get(vendorId);
        if (request.options.some(option => option.id === value)) {
          oauth.respond({ loginId, promptId: request.promptId, value });
        } else {
          login(loginId).unsupported = true;
          oauth.cancel(loginId);
        }
        return;
      }
      if (kind === 'done' || kind === 'error' || kind === 'cancelled') {
        const entry = login(loginId);
        if (entry.unsupported) event = { loginId, vendorId, kind: 'error', message: unsupported };
        entry.resolve();
      }
      // 上游错误可能包含响应正文或授权码，不向网页转发。
      if (!stopped) emit(IPC.event.providersOauth, kind === 'error' ? { ...event, message: '供应商授权失败，请重新登录' } : event);
    },
  });

  async function start(vendorId) {
    if (loopbackOnly.has(vendorId)) fail(unsupported, ErrorCodes.UNSUPPORTED);
    const result = await oauth.start(vendorId);
    login(result.loginId).promise.then(() => logins.delete(result.loginId));
    return result;
  }

  async function invoke(channel, [input]) {
    if (stopped) fail('授权服务已关闭', ErrorCodes.HOST_UNAVAILABLE);
    const op = IPC.invoke;
    try {
      switch (channel) {
        case op.providersOauthVendors: {
          const vendors = await oauth.listVendors();
          return { vendors: vendors.filter(row => !loopbackOnly.has(row.vendorId) || row.accounts.length) };
        }
        case op.providersOauthStart: {
          const pending = start(required(input, 'vendorId'));
          starting.add(pending);
          try { return await pending; } finally { starting.delete(pending); }
        }
        case op.providersOauthRespond: {
          const loginId = required(input?.loginId, 'loginId');
          const promptId = required(input?.promptId, 'promptId');
          if (input.value !== undefined && typeof input.value !== 'string') fail('授权输入无效');
          return { ok: oauth.respond({ loginId, promptId, value: input.value }) };
        }
        case op.providersOauthCancel: return { ok: oauth.cancel(required(input, 'loginId')) };
        case op.providersOauthDelete:
          await oauth.deleteAccount(required(input, 'providerId'));
          return { ok: true };
      }
    } catch (error) {
      if (error instanceof WebInputError) throw error;
      fail('无法操作供应商授权账号', ErrorCodes.INTERNAL);
    }
  }

  async function stop() {
    stopped = true;
    await Promise.allSettled(starting);
    for (const id of logins.keys()) oauth.cancel(id);
    await Promise.all([...logins.values()].map(entry => entry.promise));
  }

  // 仅由 AgentSidecar 校验会话绑定后按请求调用；不向网页暴露 resolveAuth 或凭据存储。
  async function resolveAuth(providerId) {
    if (stopped) fail('授权服务已关闭', ErrorCodes.HOST_UNAVAILABLE);
    try { return await oauth.resolveAuth(providerId); }
    catch { fail('无法获取供应商授权，请检查账号登录状态', ErrorCodes.PROVIDER_UNAUTHORIZED); }
  }

  async function resolveVendorBinding(providerId, modelId) {
    const { provider } = await host.call('providers.get', { id: providerId });
    if (provider?.ownerPluginId) fail('云端暂不支持插件供应商授权', ErrorCodes.UNSUPPORTED);
    if (!provider?.hasOauth) fail('请先登录供应商账号', ErrorCodes.PROVIDER_UNAUTHORIZED);
    try { return await oauth.bindingFor(providerId, modelId); }
    catch { fail('无法解析供应商账号模型', ErrorCodes.MODEL_NOT_CONFIGURED); }
  }

  function launch(sidecar) {
    sidecar.setVendorAuthResolver(({ providerId }) => resolveAuth(providerId));
    return {
      resolveVendorBinding,
      bind({ sessionId, provider, subagentProviders }, retainDelegates = false) {
        const rows = [provider, ...Object.values(subagentProviders)].filter(row => row.authKind === OAUTH_AUTH_KIND);
        if (retainDelegates) {
          for (const row of rows) sidecar.addVendorAuthBinding(sessionId, row.id);
        } else sidecar.setVendorAuthBindings(sessionId, rows.map(row => ({ providerId: row.id })));
      },
      release: sessionId => sidecar.clearVendorAuthBindings(sessionId),
    };
  }

  async function test(providerId) {
    try { await resolveAuth(providerId); return { ok: true, network: 'ok' }; }
    catch { return { ok: false, network: 'failed', errorCode: ErrorCodes.PROVIDER_UNAUTHORIZED }; }
  }
  async function listModels(providerId) {
    try { return await oauth.listModels(providerId); }
    catch { fail('无法读取供应商账号模型', ErrorCodes.MODEL_NOT_CONFIGURED); }
  }
  return { invoke, stop, launch, test, listModels, resolveAuth, resolveVendorBinding };
}
