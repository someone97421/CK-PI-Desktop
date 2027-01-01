import { EventEmitter } from 'node:events';
import { BrowserCdp } from '../../desktop/electron/main/browser-cdp.ts';
import { respond, watchPreview } from './preview.mjs';

export function normalizeUrl(raw) {
  const value = raw?.trim();
  if (!value) throw new Error('缺少浏览器地址');
  const hostPort = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+):\d+(?:[/?#]|$)/i.test(value);
  const url = new URL(!hostPort && /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `http://${value}`);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('浏览器地址仅支持 HTTP(S)');
  return url.href;
}

// 只适配 BrowserCdp 和 RemoteBrowser 实际消费的接口。flatten 模式的 sessionId 不是业务会话 ID。
export class Page extends EventEmitter {
  cdp = new BrowserCdp();
  debugger = new EventEmitter();
  pane = { retainRendering: () => () => {} };
  getZoomFactor() { return 1; }
  getTitle() { return this.tab.state.title; }
  getURL() { return this.tab.state.url; }
  isDestroyed() { return this.destroyed; }

  constructor(tab, connection, targetId, sessionId, publish) {
    super();
    this.tab = tab;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.publish = publish;
    this.destroyed = false;
    this.send = (method, params) => connection.send(method, params, sessionId);
    Object.assign(this.debugger, {
      isAttached: () => !this.destroyed, sendCommand: this.send,
      // CDP 会话由宿主维护，停用工具域不应断开投射。
      detach() {},
    });
  }

  destroy() {
    this.destroyed = true;
    this.unwatch?.();
    this.emit('destroyed');
    this.cdp.detach();
    this.tab.state = { ...this.tab.state, isLoading: false, canGoBack: false, canGoForward: false };
  }

  update(change) {
    if (this.destroyed) return;
    this.tab.state = { ...this.tab.state, ...change };
    this.publish(this.tab.state);
  }

  message(method, params) {
    this.debugger.emit('message', null, method, params);
    if (method === 'Fetch.requestPaused') {
      void respond(this, params).catch(error => {
        if (!this.destroyed) console.warn('响应预览请求失败', error);
      });
    } else if (method === 'Page.frameStartedLoading' && params.frameId === this.targetId) {
      this.update({ isLoading: true, loadError: undefined });
    } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      const { url, unreachableUrl } = params.frame;
      this.unwatch?.();
      try { this.unwatch = watchPreview(this, url); }
      catch (error) { console.warn('监听预览目录失败', error); }
      this.update({ url: unreachableUrl || url, title: '' });
    } else if (method === 'Page.navigatedWithinDocument' && params.frameId === this.targetId) {
      this.update({ url: params.url });
      this.refresh();
    } else if (method === 'Page.frameStoppedLoading' && params.frameId === this.targetId) {
      this.update({ isLoading: false });
      this.emit('loaded');
      this.refresh();
    }
  }

  refresh() {
    void this.history().catch(error => {
      if (!this.destroyed) console.warn('刷新浏览器历史失败', error);
    });
  }

  async history() {
    const { currentIndex, entries } = await this.send('Page.getNavigationHistory');
    const entry = entries[currentIndex];
    if (entry && !this.tab.state.isLoading && !this.tab.state.loadError) {
      this.update({ url: entry.url, title: entry.title, canGoBack: currentIndex > 0, canGoForward: currentIndex + 1 < entries.length });
    }
    return { currentIndex, entries };
  }

  async navigate(url) {
    this.update({ url, isLoading: true, loadError: undefined });
    try {
      const result = await this.send('Page.navigate', { url });
      if (result.errorText) throw new Error(result.errorText);
      if (result.loaderId && this.tab.state.isLoading) {
        await new Promise((resolve, reject) => {
          const done = error => {
            clearTimeout(timer);
            this.off('loaded', done);
            this.off('destroyed', closed);
            if (error) reject(error); else resolve();
          };
          const closed = () => done(new Error('页面已关闭'));
          const timer = setTimeout(() => done(new Error('网页加载超时')), 30_000);
          this.once('loaded', done);
          this.once('destroyed', closed);
        });
      }
      this.update({ isLoading: false });
      await this.history();
      return this.tab.state;
    } catch (error) {
      this.update({ url, isLoading: false, loadError: error.message });
      throw error;
    }
  }

  async action(action) {
    if (action === 'reload') return this.send('Page.reload');
    if (action === 'stop' || action === 'stopLoading') return this.send('Page.stopLoading');
    if (action !== 'back' && action !== 'forward') throw new Error('未知浏览器操作');
    const { currentIndex, entries } = await this.history();
    const entry = entries[currentIndex + (action === 'back' ? -1 : 1)];
    if (entry) await this.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  }

  // 桌面截图依赖 nativeImage；无头宿主直接让 Chromium 按比例输出 JPEG。
  async screenshot({ fullPage }) {
    const params = { format: 'jpeg', quality: 70 };
    if (fullPage) {
      const { cssContentSize: { width, height } } = await this.send('Page.getLayoutMetrics');
      params.clip = { x: 0, y: 0, width, height, scale: Math.min(1, 1280 / width, 2048 / height) };
      params.captureBeyondViewport = true;
    }
    const { data } = await this.send('Page.captureScreenshot', params);
    if (!data) throw new Error('截图失败');
    return { mimeType: 'image/jpeg', data };
  }
}
