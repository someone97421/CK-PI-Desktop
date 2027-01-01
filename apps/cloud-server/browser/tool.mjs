import { onLoad } from '../../desktop/resources/plugins/pi.browser/main.js';

// 内置 pi.browser 在首次 await 前同步取用 API；不跨 await 持有全局绑定，
// 不修改插件源码，沿用同一份工具说明、模式约束、参数及多模态返回协议。
function callBuiltin(pi, fn, input) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'pi');
  Object.defineProperty(globalThis, 'pi', { value: pi, configurable: true });
  try { return fn(input); }
  finally {
    if (previous) Object.defineProperty(globalThis, 'pi', previous);
    else delete globalThis.pi;
  }
}

let registration;
await callBuiltin({ agent: { registerTool(tool) { registration = tool; } } }, onLoad);
const { execute, name, schema, ...metadata } = registration;
export const definition = {
  ...metadata, name: `plugin_pi_browser_${name}`, pluginId: 'pi.browser', parameters: schema,
};

export function runBrowserTool(args, navigate, use) {
  const browser = {
    navigate,
    snapshot: () => use(page => page.cdp.snapshot(page)),
    screenshot: input => use(page => page.screenshot(input)),
    console: ({ limit }) => use(page => ({ messages: page.cdp.console(limit) })),
    evaluate: ({ expression }) => use(page => page.cdp.evaluate(page, expression)),
    click: ({ uid }) => use(page => page.cdp.click(page, uid)),
    fill: ({ uid, text }) => use(page => page.cdp.fill(page, uid, text)),
    cdp: ({ method, params }) => use(page => page.cdp.send(page, method, params)),
  };
  return callBuiltin({ browser }, execute, args);
}

// BrowserPreview 是 sidecar 本地工具，与插件导航共用同一个会话页面。
export function browserPreview(browser) {
  return async ({ sessionId, args }) => {
    try {
      const path = args?.path?.trim();
      if (!path) throw new Error('缺少 path');
      await browser.execute(sessionId, { action: 'navigate', path });
      return { ok: true, content: `浏览器已打开 ${path}。` };
    } catch (error) {
      return { ok: false, isError: true, content: `BrowserPreview: ${error.message}` };
    }
  };
}
