import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function installNetwork(replace, root) {
  const main = 'apps/desktop/electron/main/';
  const runtime = 'packages/agent-runtime/src/';
  const proxy = main + 'network-proxy.ts';
  const node = runtime + 'node-proxy.ts';
  const relay = runtime + 'authenticated-proxy-relay.ts';
  const section = (file, start, end, body) => {
    const text = readFileSync(join(root, file), 'utf8');
    const a = text.indexOf(start), b = text.indexOf(end, a + start.length);
    if (a < 0 || b < 0 || text.lastIndexOf(start) !== a) throw new Error(`网络注入锚点失效：${file} ${start}`);
    replace(file, text.slice(a, b), body);
  };
  const fragment = name => readFileSync(new URL(name, import.meta.url), 'utf8');

  // 停止接收新连接，允许老隧道自然结束，避免中断并行请求。
  replace(relay, 'close(): Promise<void>;', 'close(drain?: boolean): Promise<void>;');
  replace(relay, 'close: () =>', 'close: (drain = false) =>');
  replace(relay, 'for (const client of clients) client.destroy();', 'if (!drain) for (const client of clients) client.destroy();');
  replace(proxy, 'await previous.close();', 'void previous.close(true);');
  section(proxy, 'export async function applyNetworkProxyFromAppSettings(', 'function installSessionHook()', fragment('main.ts') + '\n');
  replace(proxy, '    void applyToSession(ses, chromiumConfigFromApplied());', `    if (probing || ses === session.defaultSession) return;
    otherSessions.add(ses);
    void applyToSession(ses, chromiumConfigFromApplied());`);
  section(proxy, '  await applyToSession(session.defaultSession, config);', '\n}', `  await applyToSession(session.defaultSession, config);
  for (const ses of otherSessions) await applyToSession(ses, config);`);
  replace(proxy, '  globalThis.fetch = net.fetch.bind(net) as typeof fetch;', `  globalThis.fetch = (input, init) => {
    const target = input instanceof URL ? input.href : input;
    return modelScope.getStore() ? modelSession().fetch(target, init) : net.fetch(target, init);
  };`);
  replace(proxy, 'export function currentNetworkProxy(): NetworkProxySettings {\n  return applied;', 'export function currentNetworkProxy(): NetworkProxySettings {\n  return sidecarProxy;');
  section(proxy, '  if (next.mode === "custom") {\n    process.env.PI_DESKTOP_PROXY_JSON', '  installSessionHook();', '');
  replace(main + 'index.ts', 'const getSidecar = () => mainState.sidecar;', `import { bindCloudSidecar } from "./network-proxy";
const getSidecar = () => mainState.sidecar;
bindCloudSidecar(async () => getSidecar()?.call("sidecar.configure", { networkProxy: currentNetworkProxy() }));`);
  replace(main + 'runtime/sidecar.ts', '    await s.call("sidecar.configure", {', `    let sent;
    do {
      sent = currentNetworkProxy();
      await s.call("sidecar.configure", {`);
  replace(main + 'runtime/sidecar.ts', '      networkProxy: currentNetworkProxy(),', '      networkProxy: sent,');
  replace(main + 'runtime/sidecar.ts', '    if (isQuitting() || s.isClosed()) throw new Error("sidecar closed during configuration");', `    } while (sent !== currentNetworkProxy());
    if (isQuitting() || s.isClosed()) throw new Error("sidecar closed during configuration");`);
  const live = main + 'live-voice/websocket-transport.ts';
  replace(live, 'import { net, session } from "electron";', 'import { modelSession } from "../network-proxy";');
  replace(live, 'net.fetch(url, init)', 'modelSession().fetch(url, init)');
  for (const url of ['url', 'input.url']) {
    replace(live, `session.defaultSession.resolveProxy(${url})`, `modelSession().resolveProxy(${url})`);
  }
  replace(main + 'live-voice/runtime.ts', 'import { net, type BrowserWindow } from "electron";', `import type { BrowserWindow } from "electron";
import { modelSession } from "../network-proxy";`);
  replace(main + 'live-voice/runtime.ts', 'net.fetch(url instanceof URL', 'modelSession().fetch(url instanceof URL');
  replace(main + 'oauth.ts', 'return await runWithProviderHeaders(row?.headers, fn);', 'return await withCloudModel(() => runWithProviderHeaders(row?.headers, fn));');
  replace(main + 'provider-metadata-fetch.ts', '  (url, init) => fetch(url, init),', '  (url, init) => modelSession().fetch(url, init),');
  replace(main + 'oauth.ts', 'import { registerBunOAuthFlows }', 'import { withCloudModel } from "./network-proxy";\nimport { registerBunOAuthFlows }');
  replace(main + 'provider-metadata-fetch.ts', 'export const fetchProviderMetadata =', 'import { modelSession } from "./network-proxy";\nexport const fetchProviderMetadata =');
  const retry = main + 'provider-certificate-retry.ts';
  replace(retry, 'import { ensureSystemProxyRelay } from "./network-proxy";', `import { modelSession } from "./network-proxy";
import { startSystemProxyRelay } from "@pi-desktop/agent-runtime/system-proxy-relay";`);
  section(retry, '  const relay = parseProxyUrl(await ensureSystemProxyRelay());', '\n};', `  const proxy = await startSystemProxyRelay(target => modelSession().resolveProxy(target));
  try {
    const relay = parseProxyUrl(proxy.url);
    init.signal.throwIfAborted();
    if (!relay.ok) throw new Error("模型中继地址无效");
    return await fetchHttpsMetadata(url, init, (host, port) => socks5Connect(relay.value, host, port));
  } finally { await proxy.close(); }`);

  // 保持 fetch 入口稳定，默认线路切换时不重置已装好的请求头包装器。
  replace(node, 'let originalFetch: typeof fetch | null = null;', fragment('sidecar.ts'));
  replace(node, '  originalFetch = globalThis.fetch;\n  originalDispatcher = getGlobalDispatcher();', `  globalThis.fetch = scopedFetch as unknown as typeof fetch;
  originalDispatcher = new Agent();`);
  replace(node, '  if (originalFetch) globalThis.fetch = originalFetch;\n', '');
  replace(node, '  globalThis.fetch = undiciFetch as unknown as typeof fetch;\n', '');
  replace(node, '  if (activeCustomSettings) return routeForSettings(activeCustomSettings);', `  if (modelPool) return modelPool.route;
  if (activeCustomSettings) return routeForSettings(activeCustomSettings);`);
  replace(node, '  lastTransportRebuildAt = now;', `  lastTransportRebuildAt = now;
  if (modelPool) {
    switchModel(modelSettings);
    return { rebuilt: true, route };
  }`);
  const sidecar = runtime + 'sidecar.ts';
  replace(sidecar, 'import { applyNodeNetworkProxy }', 'import { configureCloudProxy }');
  replace(sidecar, '  normalizeNetworkProxy,\n', '');
  section(sidecar, '        applyNodeNetworkProxy(', '\n      }', '        configureCloudProxy(params.networkProxy);');
  replace(sidecar, 'applyNodeNetworkProxy(normalizeNetworkProxy(JSON.parse(bootProxy)));', 'configureCloudProxy(JSON.parse(bootProxy));');
  replace(runtime + 'provider-binding.ts', 'export function createAccountModels(', 'import { cloudModels } from "./node-proxy.js";\nexport function createAccountModels(');
  replace(runtime + 'provider-binding.ts', '  return models;\n}\n\n/** A single account', '  return cloudModels(models);\n}\n\n/** A single account');
  replace(runtime + 'jev-classifier-tool.ts', 'const models = createModels();', 'import { cloudModels } from "./node-proxy.js";\nconst models = cloudModels(createModels());');
  replace(runtime + 'responses-websocket.ts', 'import { WebSocket, getGlobalDispatcher } from "undici";', `import { WebSocket } from "undici";
import { modelDispatcher as getGlobalDispatcher } from "./node-proxy.js";`);
}
