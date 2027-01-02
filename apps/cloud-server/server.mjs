import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HostProcess } from '../../packages/host-runtime/dist/index.js';
import { APP_VERSION, IPC } from '../../packages/shared/dist/index.js';
import { createRemoteServer } from '../../plugins/lan-remote-control/server.cjs';
import { createCloudIpc } from './ipc.mjs';
import { createAgent } from './agent.mjs';
import { createBackground } from './background/index.mjs';
import { createCatalog } from './web/providers.mjs';
import { createWebIpc } from './web/index.mjs';
import { createExtensions } from './extensions/index.mjs';
import { createBrowser } from './browser/index.mjs';
import { createSchedule } from './scheduled.mjs';
import { createTerminal } from './terminal/index.mjs';
import { managedPlugins } from './extensions/plugins.mjs';
import { createFiles } from './files/index.mjs';
import { createNetwork } from './network/index.mjs';
import { createOAuth } from './oauth/index.mjs';
import { createConnector } from './connector/index.mjs';
import { createPanels } from './panels.mjs';
import { activity, startControl } from './control.mjs';

const sidecarEntry = resolve(import.meta.dirname, '../../packages/agent-runtime/dist-bundle/sidecar.js');
const projectionDir = resolve(import.meta.dirname, '../../plugins/lan-remote-control/adapter');

// 管理中心重启后回收上一代设备，不清理同一代的其他用户。
function replacesDevice(name, previous) {
  const prefix = /^Cloud-[a-f0-9]{16} /.exec(name)?.[0];
  return prefix && previous.startsWith('Cloud-') && !previous.startsWith(prefix);
}

export async function startCloudServer({ root, hostCoreBinary, rendererDir, port = 7878, managed = false }) {
  if (!root) throw new Error('请指定独立的 Cloud 实例根目录');
  root = resolve(root);
  if (managed && (root !== '/data' || process.platform !== 'linux')) throw new Error('受管入口仅适用于 Linux 实例容器');
  const secret = await readFile(join(root, '.cloud-secret'), 'utf8');
  if (!secret.trim()) throw new Error('实例密钥为空');
  const home = join(root, 'home');
  const dataDir = join(home, '.pi-desktop');
  const workspace = join(root, 'workspace');
  await Promise.all([dataDir, workspace].map(path => mkdir(path, { recursive: true })));
  // 不继承本机的桌面插件、进程身份和会话目录。
  const env = {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'),
    PI_DESKTOP_ELECTRON_PID: undefined, PI_DESKTOP_DEFER_MARKET: '1', PI_DESKTOP_RESUME_SCHEDULE: '1',
    PI_DESKTOP_BUILTIN_PLUGINS_DIR: resolve(import.meta.dirname, '../desktop/resources/plugins'),
    PI_DESKTOP_HOST_MANAGED_PLUGINS: [...managedPlugins().keys()].join(','),
    PI_DESKTOP_AGENTS_DIR: undefined, PI_DESKTOP_REOPEN_DB: undefined,
    PI_SCRATCH_DIR: undefined, CK_CLOUD_SECRET: undefined,
  };
  const host = new HostProcess({ binaryPath: hostCoreBinary, dataDir, env, onStderr: text => process.stderr.write(text) });
  let remote, agent, background, extensions, stopping;
  const services = [];
  function own(service) { services.push(service); return service; }
  const emit = (channel, ...args) => {
    if (channel === IPC.event.settingsChanged) {
      void extensions?.refreshAppearance().catch(error => log('warn', `刷新插件外观失败：${error.message}`));
    }
    return remote?.broadcastIpc({ channel, args });
  };
  const log = (level, message) => { if (level !== 'info') console.error('[cloud]', message); };
  function stop() {
    stopping ??= (async () => {
      const errors = [];
      for (const service of services.reverse()) {
        try { await service.stop(); } catch (error) { errors.push(error); }
      }
      await host.dispose();
      if (errors.length) throw new AggregateError(errors, '无头服务关闭失败');
    })();
    return stopping;
  }
  const exited = new Promise(resolveExit => host.onExit(resolveExit));
  try {
    await host.handshake();
    const current = await host.call('workspace.get');
    if (!current.workspace) await host.call('workspace.set', { path: workspace });
    const network = own(await createNetwork({ root, managed }));
    const catalog = createCatalog();
    await catalog.loadLocal();
    const options = { host, root, dataDir, emit, log, catalog };
    const files = createFiles(options);
    const browser = own(createBrowser({ host, root, emit, isBusy: id => agent.busy(id) }));
    const oauth = own(createOAuth(options));
    const terminal = own(await createTerminal({ ...options, managed }));
    extensions = own(await createExtensions({ ...options, browser, terminal, oauth,
      hasPendingBackgroundWork: id => background.hasPendingBackgroundWork(id) }));
    const tools = [browser, { active: terminal.active, get tools() { return terminal.tools; },
      execute: (id, args, mode, name) => terminal.execute(id, name, args, mode) }];
    agent = own(createAgent({ ...options, sidecarEntry, env, extensions, tools, browser, oauth, prepareAttachments: files.prepareAttachments }));
    background = own(createBackground({ ...options, agent }));
    const sidecarExit = new Promise(resolveExit => agent.sidecar.onExit(resolveExit));
    await network.attach({ agent, browser });
    const web = createWebIpc({ ...options, agent, oauth, modelFetch: network.modelFetch });
    const panels = createPanels({ ...options, browser, terminal, extensions });
    const schedule = own(createSchedule({ ...options, agent }));
    await agent.start();
    await background.start();
    const invoke = createCloudIpc({ host, agent, root }, [background.invoke, agent.invoke, schedule.invoke, files.invoke, panels,
      browser.invoke, terminal.invoke, extensions.invoke, oauth.invoke, web]);
    const connector = own(createConnector({ ...options, agent, secret, invoke }));
    const control = { host, dataDir, emit, agent, background, browser, terminal, schedule, secret, network };
    if (managed) own(await startControl(control));
    remote = own(createRemoteServer({
      rendererDir, projectionDir, dataDir: join(dataDir, 'cloud-web'), version: APP_VERSION,
      ipcInvoke: invoke, rendererFile: files.rendererFile, rendererUpload: files.rendererUpload,
      upgradeRoutes: new Map([['/_cloud/execute', connector.upgrade]]), replacesDevice,
    }));
    if (!await remote.verifyCredentials('cloud', secret)) await remote.setPassword(secret, 'cloud');
    const status = await remote.start({ port, remoteAccess: managed });
    schedule.start();
    const closed = Promise.race([exited, sidecarExit]).then(async exit => {
      const intentional = exit.intentional || Boolean(stopping);
      await stop();
      return { ...exit, intentional };
    });
    return { status, stop, closed, activity: () => activity(control) };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (import.meta.main) {
  const [root, binary, renderer, flag] = process.argv.slice(2);
  if (!root || !binary || !renderer) throw new Error('用法：node server.mjs <实例根目录> <host-core> <Renderer 目录> [--managed]');
  const app = await startCloudServer({ root, hostCoreBinary: resolve(binary), rendererDir: resolve(renderer), managed: flag === '--managed' });
  process.once('SIGINT', app.stop);
  process.once('SIGTERM', app.stop);
  console.log(`Cloud 无头宿主已监听 ${app.status.url}`);
  const exit = await app.closed;
  if (!exit.intentional) throw new Error(`无头宿主子进程意外退出：${exit.signal ?? exit.code}`);
}
