// 仅在 Cloud 构建副本中并入 network-proxy.ts，共用 Chromium 凭据中继和环境变量逻辑。
import { createServer } from "node:http";
import { isIP } from "node:net";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { installCloudFiles, downloads, answer } from './cloud-files';
import { cloudActivity } from './cloud-activity';
import * as configTransfer from './config-transfer';

type ConfigAction = (deps: configTransfer.ConfigDependencies) => Promise<unknown>;
let withConfig: (run: ConfigAction) => Promise<unknown>;
let configChanged: () => void;
export function bindCloudConfig(transfer: typeof withConfig, changed: typeof configChanged) {
  withConfig = transfer;
  configChanged = changed;
}

const routesPath = "/data/cloud-routes.json";
type Routes = { default: string; browser: string; model: string };
const initial: Routes = { default: "direct", browser: "", model: "" };
const modelScope = new AsyncLocalStorage<boolean>();
export const withCloudModel = <T>(fn: () => T) => modelScope.run(true, fn);
export const modelSession = () => session.fromPartition("cloud-model");
const browserSession = () => session.fromPartition("persist:work-browser");
const otherSessions = new Set<Session>();
let probing = false;
let routes: Routes | undefined;
let sidecarProxy: NetworkProxySettings & { model: NetworkProxySettings };
let notifySidecar: () => Promise<unknown>;
export function bindCloudSidecar(notify: () => Promise<unknown>) { notifySidecar = notify; }

function route(value: unknown): string {
  if (value === "direct") return value;
  if (typeof value !== "string") throw new Error("缺少线路");
  return assertCustomProxyUrl(value);
}
function parseRoutes(input: Routes): Routes {
  return { default: route(input.default), browser: input.browser === "" ? "" : route(input.browser),
    model: input.model === "" ? "" : route(input.model) };
}
function settingsFor(value: string): NetworkProxySettings {
  return value === "direct" ? { mode: "direct" } : { mode: "custom", url: value };
}

const partitions = { browser: browserSession, model: modelSession };
const relays = new Map<keyof typeof partitions, AuthenticatedProxyRelay>();
async function activate(next: Routes) {
  const previous = routes;
  const defaultChanged = previous?.default !== next.default;
  if (defaultChanged) await applyNetworkProxy(settingsFor(next.default));
  for (const key of ["browser", "model"] as const) {
    const value = next[key] || next.default;
    if (previous && (previous[key] || previous.default) === value) continue;
    const { config, relay } = await chromiumConfigFor(settingsFor(value), false);
    const ses = partitions[key]();
    try {
      await ses.setProxy(config);
      // 只清理换线的浏览器；默认网络和模型的在途请求继续完成。
      if (key === "browser" && previous) await ses.closeAllConnections();
    } catch (error) {
      await relay?.close();
      throw error;
    }
    void relays.get(key)?.close(true);
    if (relay) relays.set(key, relay);
    else relays.delete(key);
  }
  routes = next;
  if (defaultChanged || !previous || (previous.model || previous.default) !== (next.model || next.default)) {
    sidecarProxy = { ...applied, model: settingsFor(next.model || next.default) };
    process.env.PI_DESKTOP_PROXY_JSON = JSON.stringify(sidecarProxy);
    if (previous) await notifySidecar();
  }
}

async function save(next: Routes) {
  const previous = routes!;
  const temp = routesPath + ".tmp";
  writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
  try {
    await activate(next);
    renameSync(temp, routesPath);
  } catch (error) {
    routes = next;
    try { await activate(previous); } finally { rmSync(temp, { force: true }); }
    throw error;
  }
}

async function probe(proxy?: string) {
  let ses: Session;
  if (proxy === undefined) ses = browserSession();
  else {
    probing = true;
    try { ses = session.fromPartition("cloud-probe", { cache: false }); }
    finally { probing = false; }
  }
  let relay: AuthenticatedProxyRelay | null = null;
  try {
    if (proxy !== undefined) {
      const resolved = await chromiumConfigFor(settingsFor(proxy), false);
      relay = resolved.relay;
      await ses.setProxy(resolved.config);
    }
    const start = performance.now();
    const res = await ses.fetch(process.env.CK_CLOUD_PROBE_URL || "https://api.ipify.org?format=json", {
      signal: AbortSignal.timeout(PROXY_TEST_TIMEOUT_MS), credentials: "omit", cache: "no-store",
    });
    if (!res.ok) throw new Error("检测服务不可用");
    const text = (await res.text()).trim();
    const ip = isIP(text) ? text : JSON.parse(text).ip;
    if (typeof ip !== "string" || !isIP(ip)) throw new Error("出口地址无效");
    return { ip, ms: Math.round(performance.now() - start) };
  } finally {
    if (proxy !== undefined) {
      try { await ses.closeAllConnections(); } finally { await relay?.close(); }
    }
  }
}

async function listenCloudNetwork() {
  const load = (name: string) => import(/* @vite-ignore */ `file:///opt/cloud/${name}.mjs`);
  const { files, createConfigFiles } = await load('files/files');
  const config = createConfigFiles(configTransfer, (run: ConfigAction) => withConfig(run), () => configChanged());
  const { environment } = await load('control');
  let pending = Promise.resolve();
  let transfers = 0;
  const server = createServer(async (req, res) => {
    function send(status: number, value: object) {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    }
    const secret = process.env.CK_CLOUD_SECRET;
    if (!secret || req.headers.authorization !== `Bearer ${secret}`) return send(401, { error: "认证失败" });
    if (req.url?.startsWith('/_cloud/files/')) {
      transfers++;
      try { return await files(req, res, downloads, answer, config); }
      finally { transfers--; }
    }
    if (req.method !== 'POST' || !req.url) return send(404, { error: '接口不存在' });
    try {
      req.setEncoding("utf8");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      if (req.url === '/activity') {
        const report = await cloudActivity();
        return send(200, { ...report, busy: report.busy || transfers > 0 });
      }
      if (['/diagnose', '/configure', '/clear-cache', '/shared-release'].includes(req.url)) {
        try {
          const result = await environment(req.url.slice(1), body);
          if (req.url === '/diagnose') result.version = app.getVersion();
          return send(200, result);
        }
        catch (error) { return send(400, { error: error instanceof Error ? error.message : '环境操作失败' }); }
      }
      if (req.url === "/probe") {
        const url = body.url === undefined ? undefined : route(body.url);
        try {
          const task = pending.then(() => probe(url));
          pending = task.then(() => {}, () => {});
          return send(200, await task);
        } catch { return send(502, { error: "出口检测失败，请检查线路和检测服务" }); }
      }
      if (req.url !== '/routes') return send(404, { error: '接口不存在' });
      const next = parseRoutes(body);
      const update = pending.then(() => save(next));
      pending = update.catch(() => {});
      try { await update; send(200, { ok: true }); }
      catch { send(500, { error: "线路应用或保存失败" }); }
    } catch { send(400, { error: "请求格式或代理地址无效" }); }
  });
  server.requestTimeout = 0;
  server.listen(7879, "0.0.0.0");
  app.once("will-quit", () => server.close());
}

async function startCloudNetwork() {
  let next = initial;
  try { next = parseRoutes(JSON.parse(readFileSync(routesPath, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("无法读取云端线路配置");
  }
  installCloudFiles(browserSession());
  modelSession();
  await activate(next);
  await listenCloudNetwork();
}
let startup: Promise<void> | undefined;
export async function applyNetworkProxyFromAppSettings(settings: unknown): Promise<NetworkProxySettings> {
  applyUserEndpointPolicyFromAppSettings(settings);
  await (startup ??= startCloudNetwork());
  return applied;
}
