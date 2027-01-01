import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Agent, ProxyAgent, fetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { DEFAULT_NETWORK_PROXY_BYPASS, chromiumProxyRules, parseProxyUrl, proxyHasCredentials } from '../../../packages/shared/dist/index.js';
import { proxyBypassMatcher } from '../../../packages/agent-runtime/dist/node-proxy.js';
import { startAuthenticatedProxyRelay } from '../../../packages/agent-runtime/dist/authenticated-proxy-relay.js';

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function route(value) {
  if (value === 'direct') return value;
  const parsed = typeof value === 'string' && parseProxyUrl(value);
  if (!parsed.ok) throw failure(400, '请求格式或代理地址无效');
  return parsed.value.href;
}

function parseRoutes(body) {
  return {
    default: route(body?.default),
    browser: body.browser === '' ? '' : route(body.browser),
    model: body.model === '' ? '' : route(body.model),
  };
}

async function load(path) {
  try { return parseRoutes(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if (error.code === 'ENOENT') return { default: 'direct', browser: '', model: '' };
    throw new Error('无法读取云端线路配置');
  }
}

async function browserProxy(value) {
  if (value === 'direct') return { url: '' };
  const proxy = parseProxyUrl(value).value;
  if (proxyHasCredentials(proxy)) return startAuthenticatedProxyRelay(proxy);
  return { url: chromiumProxyRules(proxy).replace(/^socks:/, 'socks5:') };
}

function dispatcherFor(value) {
  if (value === 'direct') return new Agent();
  const proxy = parseProxyUrl(value).value;
  if (!proxy.isSocks) return new ProxyAgent(value);
  // undici 8 从 URL 直接转交 SOCKS 用户名和密码，会把 %40 等转义原样发给上游。
  const uri = new URL(value.replace(/^socks5h:/, 'socks5:'));
  uri.username = uri.password = '';
  return new ProxyAgent({ uri, username: proxy.username, password: proxy.password });
}

const bypass = proxyBypassMatcher(DEFAULT_NETWORK_PROXY_BYPASS);

// 仅受管容器独占进程。保留原生 fetch 和显式 dispatcher，按每一跳的目的地判断旁路。
function installHostRoute(value) {
  const original = getGlobalDispatcher();
  const direct = new Agent();
  let route = dispatcherFor(value);
  const host = direct.compose(next => (options, handler) => {
    const url = new URL(options.origin);
    return bypass(url.hostname, Number(url.port) || (url.protocol === 'https:' ? 443 : 80))
      ? next(options, handler) : route.dispatch(options, handler);
  });
  setGlobalDispatcher(host);
  return {
    replace(candidate) {
      const old = route;
      route = candidate;
      void old.close();
    },
    stop() {
      if (getGlobalDispatcher() === host) setGlobalDispatcher(original);
      void route.close();
      void direct.close();
    },
  };
}

// 显式请求独占连接池；关闭时允许调用方读完响应体。
async function request(value, url, init) {
  const dispatcher = dispatcherFor(value);
  try { return await fetch(url, { ...init, dispatcher }); }
  finally { void dispatcher.close(); }
}

async function detect(value) {
  const start = performance.now();
  const res = await request(value, process.env.CK_CLOUD_PROBE_URL || 'https://api.ipify.org?format=json', {
    signal: AbortSignal.timeout(8000), credentials: 'omit', cache: 'no-store',
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error('检测服务不可用');
  }
  const text = (await res.text()).trim();
  const ip = isIP(text) ? text : JSON.parse(text).ip;
  if (typeof ip !== 'string' || !isIP(ip)) throw new Error('出口地址无效');
  return { ip, ms: Math.round(performance.now() - start) };
}

export async function createNetwork({ root, managed = false, agent, browser }) {
  const path = join(root, 'cloud-routes.json');
  const initial = await load(path);
  const host = managed && installHostRoute(initial.default);
  let current, active, deferred = false;
  let needsRestore = false;
  let pending = Promise.resolve(), stopping;
  const retired = new Set();

  function enqueue(task) {
    if (stopping) throw failure(503, '网络服务已停止');
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  }

  // 原生 sidecar 只消费顶层 mode/url；给独立进程传实际模型线路，而非会被忽略的嵌套 model。
  function configure(value) {
    const networkProxy = value === 'direct' ? { mode: 'direct' } : { mode: 'custom', url: value };
    return agent.sidecar.call('sidecar.configure', { networkProxy });
  }

  async function collect() {
    if (deferred) return;
    for (const relay of retired) await relay.close();
    retired.clear();
  }

  async function activate(next, temp) {
    const model = next.model || next.default;
    const web = next.browser || next.default;
    const oldModel = current && (current.model || current.default);
    const oldWeb = current && (current.browser || current.default);
    const candidate = web === oldWeb ? active : await browserProxy(web);
    let candidateRoute;
    let switching = needsRestore;
    try {
      if (host && current && next.default !== current.default) candidateRoute = dispatcherFor(next.default);
      if (needsRestore || model !== oldModel) await configure(model);
      if (needsRestore || web !== oldWeb) {
        switching = true;
        deferred = Boolean((await browser.setProxy(candidate.url))?.deferred);
      }
      if (temp) await rename(temp, path);
    } catch (error) {
      void candidateRoute?.close();
      // 回滚本身也可能失败。下一次保存须重新应用两端，不能只比较磁盘值。
      const restoreModel = needsRestore || model !== oldModel;
      needsRestore = true;
      try {
        if (current && switching) deferred = Boolean((await browser.setProxy(active.url))?.deferred);
      } finally {
        if (candidate !== active) await candidate.close?.();
        if (current && restoreModel) await configure(oldModel);
      }
      needsRestore = false;
      throw error;
    }
    // 有投射或下载时 Chromium 仍依赖旧中继；等浏览器确认切换后再释放。
    if (active?.close && active !== candidate) retired.add(active);
    if (candidateRoute) host.replace(candidateRoute);
    current = next;
    needsRestore = false;
    active = candidate;
    await collect();
  }

  // 宿主路由早于插件加载，等 sidecar 和浏览器就绪再应用各自线路。
  async function attach(services) {
    ({ agent, browser } = services);
    try { await activate(initial); }
    catch {
      if (host) host.stop();
      throw new Error('无法应用云端线路配置');
    }
  }
  if (agent && browser) await attach({ agent, browser });

  return {
    attach,
    defaultFetch: (url, init) => request(current.default, url, init),
    modelFetch: (url, init) => request(current.model || current.default, url, init),
    async routes(body) {
      const next = parseRoutes(body);
      return enqueue(async () => {
        const temp = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
          await activate(next, temp);
          return { ok: true };
        } catch {
          await rm(temp, { force: true });
          throw failure(500, '线路应用或保存失败');
        }
      });
    },
    async probe(body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure(400, '请求格式或代理地址无效');
      const value = body.url === undefined ? undefined : route(body.url);
      return enqueue(async () => {
        try {
          if (value === undefined && needsRestore) throw new Error('线路尚未恢复');
          if (value === undefined && deferred) {
            deferred = Boolean((await browser.setProxy(active.url))?.deferred);
            if (deferred) throw new Error('浏览器尚未换线');
            await collect();
          }
          return await detect(value ?? (active.url || 'direct'));
        } catch { throw failure(502, '出口检测失败，请检查线路和检测服务'); }
      });
    },
    stop() {
      return stopping ??= pending.then(async () => {
        if (host) host.stop();
        await active?.close?.();
        deferred = false;
        await collect();
      });
    },
  };
}
