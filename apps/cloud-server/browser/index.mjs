import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { IPC, isActiveInProject, isAgentLikeMode } from '../../../packages/shared/dist/index.js';
import { remote as views } from '../host-modules.mjs';
import { RemoteBrowser } from '../../desktop/electron/main/remote-browser.ts';
import { parseRemoteBrowserRequest } from '../../desktop/electron/main/remote-browser-request.ts';
import { launchChromium } from './chromium.mjs';
import { Page, normalizeUrl } from './page.mjs';
import { definition, runBrowserTool } from './tool.mjs';
import { resolvePreview } from './preview.mjs';
export { browserPreview } from './tool.mjs';

const DEFAULT_TAB = 'plugin:pi.browser/browser';
const key = (session, id) => JSON.stringify([session, id]);
function required(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少浏览器会话或连接标识');
  return value.trim();
}

function proxyAddress(value) {
  if (!value.trim()) return '';
  const url = URL.parse(value);
  if (!url?.hostname || !['http:', 'https:', 'socks4:', 'socks5:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('Chromium 需要不含账密、路径的 HTTP(S) 或 SOCKS4/5 代理地址');
  }
  return `${url.protocol}//${url.host}`;
}

export function createBrowser({ root, host, emit, isBusy, executable = process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  proxy = process.env.CK_CLOUD_BROWSER_PROXY || '', idleMs = 300_000 }) {
  proxy = proxyAddress(proxy);
  if (!isAbsolute(root)) throw new Error('浏览器需要独立实例根目录');
  const tabs = new Map(), pages = new Map(), downloads = new Set();
  const remote = new RemoteBrowser();
  let connection, closing, stopped = false, timer, operations = 0, active;
  let row = { enabled: true }, failure;
  function probe() {
    try {
      if (!(process.getuid?.() > 0)) throw new Error('请以非 root 用户启动 Chromium 并保留沙箱');
      accessSync(executable, constants.X_OK);
      if (!statSync(executable).isFile()) throw new Error('Chromium 路径不是可执行文件');
      failure = undefined;
    } catch (error) { failure = error.message; }
  }
  probe();
  const available = () => !stopped && !failure && row.enabled;
  const enabled = project => available() && isActiveInProject(row, project);
  async function projectFor(id) {
    return (await views.remotePluginViewSession(host, required(id))).projectPath ?? null;
  }
  function check(project) {
    if (stopped) throw new Error('浏览器宿主已停止');
    if (!enabled(project)) throw new Error(failure ?? '当前项目未启用浏览器');
  }

  function release(page) {
    if (!page) return;
    remote.close(page);
    pages.delete(page.sessionId);
    page.tab.opening = undefined;
    page.destroy();
  }

  function shutdown() {
    clearTimeout(timer);
    if (!connection) return closing;
    for (const page of pages.values()) release(page);
    downloads.clear();
    closing = connection.close();
    connection = undefined;
    return closing;
  }

  function busy() {
    return operations > 0 || downloads.size > 0 || [...pages.values()].some(page =>
      remote.has(page) || page.tab.state.isLoading || isBusy(page.tab.state.sessionId));
  }

  // 代理是进程级启动参数。已有投射、任务和下载沿用本轮出口，不强关页面。
  function applyProxy() {
    if (connection && connection.proxy !== proxy && !busy()) shutdown();
  }

  function setProxy(value) {
    proxy = proxyAddress(value);
    applyProxy();
    return { deferred: Boolean(connection && connection.proxy !== proxy) };
  }

  function idle() {
    if (!connection || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (busy()) idle();
      else shutdown();
    }, idleMs);
    timer.unref();
  }

  async function use(project, fn) {
    check(project);
    applyProxy();
    operations++;
    try { return await fn(project); }
    finally { operations--; applyProxy(); idle(); }
  }

  async function connect(tab) {
    await closing;
    check(tab.project);
    if (!connection) {
      const client = connection = launchChromium(root, executable, proxy);
      client.proxy = proxy;
      client.events.once('disconnect', () => { if (connection === client) shutdown(); });
      client.events.on('message', (method, params, id) => {
        if (connection !== client) return;
        if (id) pages.get(id)?.message(method, params);
        else if (method === 'Target.detachedFromTarget') release(pages.get(params.sessionId));
        else if (method === 'Browser.downloadWillBegin') downloads.add(params.guid);
        else if (method === 'Browser.downloadProgress' && params.state !== 'inProgress') {
          downloads.delete(params.guid);
          applyProxy();
          idle();
        }
      });
      client.ready = client.send('Browser.setDownloadBehavior', {
        behavior: 'allow', downloadPath: client.downloads, eventsEnabled: true,
      }).then(() => client, error => {
        if (connection === client) shutdown();
        throw error;
      });
    }
    return connection.ready;
  }

  function tabFor(sessionId, tabId = DEFAULT_TAB, create = false, project) {
    const id = key(sessionId, tabId);
    if (!tabs.has(id) && create) tabs.set(id, { project, state: {
      sessionId, tabId, url: '', title: '', isLoading: false, canGoBack: false, canGoForward: false,
    } });
    const tab = tabs.get(id);
    if (!tab) throw new Error('浏览器页面不存在，请先导航');
    return tab;
  }

  async function open(tab, location) {
    const client = await connect(tab);
    if (tabs.get(key(tab.state.sessionId, tab.state.tabId)) !== tab) throw new Error('浏览器页面已关闭');
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    let page;
    try {
      const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
      if (connection !== client || tabs.get(key(tab.state.sessionId, tab.state.tabId)) !== tab) throw new Error('浏览器已关闭');
      page = new Page(tab, client, targetId, sessionId, state => emit(IPC.event.browserState, state));
      pages.set(sessionId, page);
      await page.cdp.attach(page);
      await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*.preview.invalid/*' }] });
      if (location && location !== 'about:blank') await page.navigate(normalizeUrl(location));
      return page;
    } catch (error) {
      if (page && !page.destroyed) release(page);
      if (connection === client) await client.send('Target.closeTarget', { targetId });
      throw error;
    }
  }

  function getPage(tab, location = tab.state.url) {
    if (!tab.opening) {
      const task = tab.opening = open(tab, location);
      task.catch(() => { if (task === tab.opening) tab.opening = undefined; });
    }
    return tab.opening;
  }

  async function navigate(sessionId, project, { url: raw, path }, reveal = false) {
    const preview = path && await resolvePreview(host, root, sessionId, path.trim());
    const url = preview?.url ?? normalizeUrl(raw);
    check(project);
    const tab = active = tabFor(sessionId, DEFAULT_TAB, true, project);
    const page = await getPage(tab, '');
    if (preview) tab.preview = preview;
    if (reveal) emit(IPC.event.browserPreview, { sessionId, tabId: DEFAULT_TAB, url });
    return page.navigate(url);
  }

  async function stream(request) {
    const id = required(request.sessionId);
    const lease = key(id, required(request.streamId));
    const input = parseRemoteBrowserRequest(request.payload);
    if (input.action === 'stop') {
      remote.stop(lease);
      return { ok: true };
    }
    // 投射启动时核实会话；后续帧复用该页面的项目，范围变更会同步撤销租约。
    const current = input.action === 'start' ? null : remote.get(lease);
    return use(current ? current.page.tab.project : await projectFor(id), project => control(id, lease, input, project, current));
  }

  async function control(id, lease, input, project, current) {
    if (input.action === 'start') {
      const tabId = input.tabId ?? DEFAULT_TAB;
      const tab = active = tabFor(id, tabId, Boolean(input.location) || tabId === DEFAULT_TAB, project);
      const page = await getPage(tab, tab.state.url || input.location);
      await remote.start(lease, page, input, async () => page);
      return { tabId, state: tab.state };
    }
    const { page, next } = current;
    if (input.action === 'next') return { ...await next(), state: page.tab.state };
    if (input.action === 'navigate') await page.navigate(normalizeUrl(input.url));
    else if (input.method) await page.cdp.send(page, input.method, input.params);
    else await page.action(input.action);
    return { state: page.tab.state };
  }

  async function invoke(channel, [input = {}]) {
    switch (channel) {
      case IPC.invoke.remotePluginView:
        if (input.op === 'browser') return stream(input);
        return undefined;
      case IPC.invoke.browserGetPages:
        if (!input.sessionId || !enabled(await projectFor(input.sessionId))) return [];
        return [...tabs.values()].map(tab => tab.state).filter(state => state.sessionId === input.sessionId);
      case IPC.invoke.browserGetState: {
        const tab = input.sessionId ? tabs.get(key(input.sessionId, input.tabId ?? DEFAULT_TAB)) : active;
        return tab && enabled(await projectFor(tab.state.sessionId)) ? tab.state : null;
      }
      case IPC.invoke.browserNavigate:
        return use(await projectFor(input.sessionId), project => navigate(required(input.sessionId), project, { url: input.url }));
      case IPC.invoke.browserAction: {
        const tab = input.sessionId ? tabFor(required(input.sessionId), input.tabId) : active;
        if (!tab) throw new Error('浏览器页面不存在');
        return use(await projectFor(tab.state.sessionId), async () => {
          await (await getPage(tab)).action(input.action);
          return { ok: true };
        });
      }
    }
  }

  async function execute(sessionId, args, mode = 'agent') {
    if (!isAgentLikeMode(mode) && !definition.planSafeActions.includes(args?.action)) {
      throw Object.assign(new Error('当前模式不允许此浏览器操作'), { errorCode: 'PERMISSION_DENIED' });
    }
    const id = required(sessionId);
    return use(await projectFor(id), project => runBrowserTool(args, input => navigate(id, project, input, true), async fn => fn(await getPage(tabFor(id)))));
  }

  function stop() {
    stopped = true;
    active = undefined;
    tabs.clear();
    return Promise.resolve(shutdown());
  }

  async function configure(next, reason) {
    row = next ?? { enabled: false };
    if (reason !== 'scope') probe();
    if (!available() || reason === 'reload') {
      active = undefined;
      tabs.clear();
      await shutdown();
      return;
    }
    for (const [id, tab] of tabs) {
      if (enabled(tab.project)) continue;
      if (active === tab) active = undefined;
      tabs.delete(id);
    }
    for (const page of pages.values()) {
      if (enabled(page.tab.project)) continue;
      release(page);
      await connection.send('Target.closeTarget', { targetId: page.targetId });
    }
  }
  return { invoke, stop, busy, setProxy, configure, active: enabled, execute,
    get available() { return available(); }, get error() { return failure; },
    get tools() { return available() ? [definition] : []; } };
}
