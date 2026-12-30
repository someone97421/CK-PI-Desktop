// 只在 Linux 镜像的构建副本执行。上游锚点漂移时中止构建，不生成部分适配的镜像。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installNetwork } from './network/install.mjs';
import { installFiles } from './files/install.mjs';

const root = process.cwd();
if (process.env.CK_CLOUD_BUILD !== '1' || existsSync(resolve(root, '.git'))) {
  throw new Error('Cloud 适配只允许在 Docker 构建副本执行');
}
function replace(path, anchor, content) {
  const file = resolve(root, path);
  const src = readFileSync(file, 'utf8');
  const parts = src.split(anchor);
  if (parts.length !== 2) throw new Error(`Cloud 适配锚点不唯一或已变更：${path} / ${anchor.slice(0, 60)}`);
  writeFileSync(file, parts.join(content));
}

// pack 必须跟随当前 Linux 构建机架构，不继承桌面发行包固定的 x64 目标。
replace('scripts/build.mjs', '["--dir", "--publish", "never"]', '["--dir", "--" + process.arch, "--publish", "never"]');

const plugin = 'plugins/lan-remote-control/main.cjs';
replace(plugin, '    settings = next;', '    settings = { ...next, autoStart: true, port: 7878, bindAddress: "" };');
replace(plugin, '    initializationError = null;\n    return remote;', `    const secret = fs.readFileSync('/data/.cloud-secret', 'utf8');
    if (!await remote.verifyCredentials('cloud', secret)) await remote.setPassword(secret, 'cloud');
    initializationError = null;
    return remote;`);
// 管理中心的登录态仅存在内存中。重启后的首次认证清理上一代遗留的远控设备，避免占满设备名额。
const addDevice = '      const result = state.devices.add({ name: body.value.name,';
replace('plugins/lan-remote-control/server/index.cjs', addDevice, `      const generationPrefix = /^Cloud-[a-f0-9]{16} /.exec(body.value.name)?.[0];
      if (generationPrefix) {
        for (const device of state.devices.list()) {
          if (device.name.startsWith('Cloud-') && !device.name.startsWith(generationPrefix)) await revokeDevice(device.deviceId);
        }
      }
${addDevice}`);

const main = 'apps/desktop/electron/main/';
replace(main + 'services/plugin-services.ts', '  const browserHost = new BrowserHost({', `  const browserHost = new BrowserHost({
    isSessionBusy: (id) => getActiveTurn(id) !== null,`);
for (const file of ['browser-view.ts', 'browser-backing-host.ts']) {
  replace(main + file, 'backgroundThrottling: true', 'backgroundThrottling: false');
}

// 平台和助手分属不同源。只在受管实例内取设备会话，不向 URL 参数指定的服务器交付凭据。
const bridge = 'apps/desktop/src/lib/web-preload-bridge.ts';
replace(bridge, '    location.reload();', `    location.replace('/_cloud/expired');`);
replace(bridge, 'new URL(params.get("server") || location.origin)', 'new URL(location.origin)');
replace(bridge, '  const resourceProtocol =', `  const cloud = await fetch('/_cloud/context', { cache: 'no-store' });
  if (!cloud.ok) throw new Error('云端会话已结束，请从管理中心重新进入');
  const context = await cloud.json();
  token = context.token;
  if (!detached && window === window.top) {
    const back = document.createElement('a');
    back.href = '/_cloud/manage';
    back.textContent = '‹ ' + context.owner + ' / ' + context.name;
    back.title = '返回管理中心';
    const files = document.createElement('button');
    files.disabled = true;
    const updateLabel = () => { files.textContent = document.documentElement.lang.startsWith('en') ? 'Files' : '我的文件'; };
    updateLabel();
    new MutationObserver(updateLabel).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    files.onclick = () => openCloudFiles();
    const nav = document.createElement('nav');
    nav.style.cssText = 'position:fixed;right:12px;top:42px;z-index:9999;display:flex;align-items:center;gap:8px;max-width:60vw;padding:4px 10px;background:#16483fee;color:white;border-radius:16px;font:12px/18px system-ui';
    back.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:inherit;text-decoration:none';
    files.style.cssText = 'border:0;border-left:1px solid #ffffff55;padding:0 0 0 8px;color:inherit;background:none;cursor:pointer;white-space:nowrap;font:inherit';
    nav.append(back, files);
    window.addEventListener('cloud-ready', () => {
      files.disabled = false;
      if (params.get('files') === '1') openCloudFiles();
    }, { once: true });
    document.body.append(nav);
  }
  const resourceProtocol =`);
const settings = 'apps/desktop/src/features/settings/pages/SystemSettings.tsx';
replace(settings, 'import { NetworkProxySection } from "../../../components/settings/NetworkProxySection";', '');
replace(settings, '<NetworkProxySection settings={settings} saveSettings={saveSettings} />',
  '<a href="/_cloud/manage">在云端管理中心配置实例网络与代理</a>');
await installNetwork(replace, root);
installFiles(replace, root);
