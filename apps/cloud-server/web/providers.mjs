import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCodes, IPC, inferEndpointProfile, normalizeApiStyle, resolveBindingLimits, stableSubagentPins,
} from '../../../packages/shared/dist/index.js';
import {
  capabilitiesFromModelConfig, mediaCapabilitiesForProvider, modelConfigWithBinding, visionFromModelConfig,
} from '../../../packages/agent-runtime/dist/index.js';
import { ModelsDevCatalog, modelInfoFromModelsDev } from '../../desktop/electron/main/models-dev-catalog.ts';
import { probeModelList, probeProviderEndpoint } from '../../desktop/electron/main/model-discovery.ts';
import { fail, required } from './common.mjs';

const channel = IPC.invoke;
const catalogPath = resolve(import.meta.dirname, '../../desktop/resources/models.dev/api.json');
const sensitive = new Set([
  channel.providersCreate, channel.providersUpdate, channel.providersSetSecret, channel.providersTest,
  channel.providersListModels, channel.secretsSet,
]);

// Host 的 ProviderPublic 不含密钥。不要把运行时连接配置、原始探测结果或带密钥的请求 URL 发给网页。
function publicRow({ apiKey, secretValue, accessToken, refreshToken, ...row }) {
  return row;
}

async function update(host, input) {
  const { providers } = await host.call('providers.list', { includeDisabled: true });
  const previous = providers.find(row => row.id === input.id);
  if (previous?.hasSecret && input.baseUrl !== undefined && input.baseUrl !== previous.baseUrl &&
      input.authKind !== 'none' && !input.secretValue &&
      URL.parse(input.baseUrl)?.origin !== URL.parse(previous.baseUrl)?.origin) {
    fail('切换供应商地址时请重新填写密钥');
  }
  // 供应商改名时只更新会失效的引用，不能让旧名称绑定到另一个账号。
  const name = input.name?.trim();
  if (previous && name && name !== previous.name) {
    const renamed = providers.map(row => row === previous ? { ...row, name } : row);
    const { subagents } = await host.call('agents.list');
    for (const agent of subagents) {
      const pins = stableSubagentPins(agent, providers, renamed);
      if (pins.model === (agent.model ?? '') && isDeepStrictEqual(pins.fallbackModels, agent.fallbackModels ?? [])) continue;
      const result = await host.call('agents.update', { id: agent.id, subagent: pins });
      if (!result.subagent) fail('子代理绑定未保存', ErrorCodes.INTERNAL);
    }
  }
  return host.call('providers.update', input);
}

export const createCatalog = () => new ModelsDevCatalog({ catalogPath });

export function providerIpc(host, oauth, metadataFetch, catalog = createCatalog()) {
  function enrich(row, selected) {
    const provider = publicRow(row);
    catalog.configureAccount(provider);
    const { id: providerId, vendorKey, baseUrl, apiStyle } = provider;
    const target = { providerId, vendorKey, baseUrl, apiStyle };
    const audioInputModelIds = [], videoInputModelIds = [];
    const modelId = selected ?? provider.models[0]?.id ?? provider.defaultModelId ?? '';
    let config;
    const models = provider.models.map(binding => {
      const limits = resolveBindingLimits(catalog.modelConfigFor({ ...target, modelId: binding.id }), binding);
      const modelConfig = modelConfigWithBinding(limits.catalogConfig, limits.binding);
      if (binding.id === modelId) config = modelConfig;
      const media = mediaCapabilitiesForProvider({ ...target, modelConfig });
      if (media.supportsAudio) audioInputModelIds.push(binding.id);
      if (media.supportsVideo) videoInputModelIds.push(binding.id);
      return { ...binding, contextWindow: modelConfig.contextWindow, maxTokens: modelConfig.maxTokens,
        maxTokensSource: limits.binding.maxTokens == null ? 'catalog' : limits.binding.maxTokensSource };
    });
    config ??= catalog.modelConfigFor({ ...target, modelId });
    return { ...provider, models, audioInputModelIds, videoInputModelIds,
      ...(config.source !== 'generic' && { contextWindow: config.contextWindow, maxOutputTokens: config.maxTokens }),
      ...capabilitiesFromModelConfig(config), supportsVision: visionFromModelConfig(config) };
  }
  async function get(id, modelId) {
    const { provider } = await host.call('providers.get', { id: required(id, 'providerId') });
    if (!provider) fail('供应商不存在', ErrorCodes.NOT_FOUND);
    await catalog.loadLocal();
    return enrich(provider, modelId);
  }
  async function save(request) {
    const [{ provider }] = await Promise.all([request, catalog.loadLocal()]);
    return { provider: provider && enrich(provider) };
  }
  function lookup(target) {
    const model = catalog.publishedModelFor(target);
    return model ? modelInfoFromModelsDev(model, target.providerId) : catalog.settingsMetadataFor(target) ?? null;
  }
  async function probe(provider, input, test = false) {
    const baseUrl = input.baseUrl ?? provider?.baseUrl;
    const apiStyle = input.apiStyle ?? provider?.apiStyle ?? 'chat_completions';
    const profile = inferEndpointProfile({ baseUrl, apiStyle: normalizeApiStyle(apiStyle), explicitApiStyle: true,
      providerKey: input.vendorKey ?? provider?.vendorKey });
    if (!profile) fail('供应商地址无效');
    // 草稿允许探测新地址，但只有已保存的目标才可使用该账号的密钥及请求头。
    const saved = provider && baseUrl === provider.baseUrl && apiStyle === (provider.apiStyle ?? 'chat_completions');
    const apiKey = input.apiKey ?? (saved && provider.hasSecret ? (await host.call('providers.getSecret', { id: provider.id })).value : undefined);
    const headers = input.headers ?? (saved ? provider.headers : undefined);
    const run = test ? probeProviderEndpoint : probeModelList;
    const result = await run({ metadataFetch, baseUrl: profile.effectiveBaseUrl, discoveryStyle: profile.discoveryStyle,
      apiStyle, apiKey, headers, allowOrigin: new URL(baseUrl).origin, signal: AbortSignal.timeout(test ? 8000 : 12000) });
    if (test) return { ok: true, network: 'ok', status: result.status };
    const models = result.models.filter(row => !apiKey || (!row.modelId.includes(apiKey) && !row.displayName.includes(apiKey)));
    return { models, saved, complete: result.complete, effectiveBaseUrl: profile.effectiveBaseUrl, discoveryStyle: profile.discoveryStyle };
  }
  async function listModels(input) {
    const req = typeof input === 'string' ? { providerId: input } : input ?? {};
    const provider = req.providerId ? await get(req.providerId) : undefined;
    await catalog.loadLocal();
    const providerId = provider?.id ?? '';
    const target = { providerId, vendorKey: req.vendorKey ?? provider?.vendorKey,
      baseUrl: req.baseUrl ?? provider?.baseUrl, apiStyle: req.apiStyle ?? provider?.apiStyle };
    const endpoint = provider && { baseUrl: provider.baseUrl ?? '', apiStyle: provider.apiStyle ?? '' };
    const format = row => {
      const { modelId } = row;
      const info = lookup({ ...target, modelId });
      const config = catalog.modelConfigFor({ ...target, modelId });
      return { ...info, modelId, providerId, displayName: info?.displayName ?? row.displayName,
        capabilities: info?.capabilities ?? row.capabilities ?? ['text'], source: row.source ?? info?.source ?? 'discovered',
        discoveryState: row.discoveryState, modalities: info?.modalities ?? config.modalities,
        supportedThinkingLevels: info?.supportedThinkingLevels ?? config.supportedThinkingLevels,
        contextWindow: row.reportedContextWindow ?? row.contextWindow ?? config.contextWindow,
        maxTokens: row.maxTokens ?? config.maxTokens };
    };
    function withBindings(rows) {
      const seen = new Set(rows.map(row => row.modelId.toLowerCase()));
      const ids = provider?.models.map(row => row.id) ?? [];
      if (!ids.length && provider?.defaultModelId) ids.push(provider.defaultModelId);
      return rows.concat(ids.filter(id => !seen.has(id.toLowerCase())).map(modelId => format({ modelId, displayName: modelId, source: 'user' })));
    }
    if (req.source === 'cache') {
      if (!provider) fail('需要指定缓存所属供应商');
      const { models } = await host.call('providers.listModels', { providerId, endpoint });
      return { models: withBindings(models.map(format)), source: 'cache' };
    }
    if (provider?.authKind === 'oauth') {
      const models = await oauth.listModels(providerId);
      return { models: withBindings(models.map(format)), source: 'remote' };
    }
    let remote, error;
    if (target.baseUrl) {
      try { remote = await probe(provider, req); }
      catch (cause) { error = cause.status ? `模型发现失败：HTTP ${cause.status}` : '无法从供应商获取模型列表'; }
    }
    if (remote?.models.length) {
      const models = remote.models.map(row => format({ ...row, discoveryState: 'published' }));
      if (remote.saved && target.vendorKey === provider.vendorKey) {
        await host.call('providers.cacheModels', { providerId, endpoint, complete: remote.complete,
          models: models.map((row, i) => ({ ...row, reportedContextWindow: remote.models[i].contextWindow })) });
      }
      return { models: withBindings(models), source: 'remote', effectiveBaseUrl: remote.effectiveBaseUrl, discoveryStyle: remote.discoveryStyle };
    }
    const rows = catalog.modelsForProvider({ ...target, includeNonChat: true });
    return { models: withBindings(rows), source: rows.length ? 'catalog' : 'fallback', error };
  }
  const handlers = {
    [channel.providersList]: async () => {
      const { providers } = await host.call('providers.list', { includeDisabled: true });
      if (providers.length) await catalog.loadLocal();
      return { providers: providers.map(row => enrich(row)) };
    },
    [channel.providersCreate]: input => save(host.call('providers.create', input)),
    [channel.providersUpdate]: input => save(update(host, input)),
    [channel.providersSetSecret]: ({ id, secretValue }) => save(host.call('providers.setSecret', { id, secretValue })),
    [channel.providersDelete]: async id => {
      const result = await host.call('providers.delete', { id });
      if (result.ok) catalog.deleteAccount(id);
      return result;
    },
    [channel.providersReorder]: ({ id, targetId, placement }) => host.call('providers.reorder', { id, targetId, placement }),
    [channel.providersSetModelContextPercent]: async ({ providerId, modelId, percent }) => {
      const { vendorKey, baseUrl, apiStyle } = await get(providerId);
      const config = catalog.modelConfigFor({ providerId, vendorKey, baseUrl, apiStyle, modelId });
      return save(host.call('providers.setModelContextPercent', { providerId, modelId, percent,
        catalogWindow: config.contextWindow, catalogOutput: config.maxTokens }));
    },
    [channel.providersTest]: async id => {
      const { ok, provider } = await host.call('providers.testConnection', { id });
      if (provider?.authKind === 'oauth') return oauth.test(id);
      if (!ok || !provider.baseUrl) return { ok: false, network: 'skipped' };
      try { return await probe(provider, {}, true); }
      catch (error) {
        if (error.errorCode) throw error;
        const status = error.status;
        return { ok: false, network: 'failed', status,
          errorCode: status === 401 || status === 403 ? ErrorCodes.PROVIDER_UNAUTHORIZED :
            status === 429 ? ErrorCodes.PROVIDER_RATE_LIMITED : undefined };
      }
    },
    [channel.providersListModels]: listModels,
    [channel.providersLookupModel]: async ({ providerId, vendorKey, modelId, baseUrl }) => {
      if (!modelId?.trim()) return { info: null };
      if (!vendorKey && providerId) vendorKey = (await get(providerId)).vendorKey;
      await catalog.loadLocal();
      return { info: lookup({ providerId: providerId ?? '', vendorKey, modelId: modelId.trim(), baseUrl }) };
    },
    [channel.providersModelCatalogStatus]: async () => { await catalog.loadLocal(); return { status: catalog.getStatus() }; },
    [channel.providersRefreshModelCatalog]: async () => ({ refreshed: await catalog.refresh(), status: catalog.getStatus() }),
    [channel.secretsSet]: ({ secretRef, value }) => host.call('secrets.set', { secretRef, value }),
    [channel.secretsHas]: secretRef => host.call('secrets.has', { secretRef }),
    [channel.secretsDelete]: secretRef => host.call('secrets.delete', { secretRef }),
  };
  return { handlers, get, sensitive };
}
