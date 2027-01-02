import { existsSync, readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

// 仅在加载复用的 TS 入口时补齐桌面构建器支持的相对导入，不影响插件或用户代码。
const main = new URL('../desktop/electron/main/', import.meta.url);
const broker = new URL('ipc/browser-reference-ipc.ts', main);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(main.href) && specifier.startsWith('.')) {
      const ts = new URL(specifier.replace(/\.js$/, '') + '.ts', context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== broker.href) return next(url, context);
    // 此模块的构造参数属性需要转译，不能直接擦除类型。
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(broker, 'utf8'), { mode: 'transform' }) };
  },
});
export let PluginRuntime, remote, BrowserReferenceBroker, registerMarketIpc, collectPluginViews;
export let prompt, createMcpControlController, createRemoteMcpControl, REMOTE_CONNECTOR_PLUGIN_ID;
try {
  ({ PluginRuntime } = await import('../desktop/electron/main/plugin-runtime.ts'));
  remote = await import('../desktop/electron/main/remote-plugin-view.ts');
  ({ registerMarketIpc } = await import('../desktop/electron/main/ipc/market-ipc.ts'));
  ({ collectPluginViews } = await import('../desktop/electron/main/plugin-view-catalog.ts'));
  ({ BrowserReferenceBroker } = await import(broker.href));
  prompt = await import('../desktop/electron/main/prompt-attachments.ts');
  ({ createMcpControlController } = await import('../desktop/electron/main/mcp-control.ts'));
  ({ createRemoteMcpControl, REMOTE_CONNECTOR_PLUGIN_ID } = await import('../desktop/electron/main/remote-mcp-control.ts'));
} finally { hooks.deregister(); }
