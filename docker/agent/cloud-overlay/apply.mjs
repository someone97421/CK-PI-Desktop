// 只在 Linux 镜像的构建副本执行。上游锚点漂移时中止构建，不生成部分适配的镜像。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installNetwork } from './network/install.mjs';
import { installFiles } from './files/install.mjs';
import { installProjects } from './projects/install.mjs';
import { installActivity } from './activity/install.mjs';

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
replace(bridge, '  interface Window {', '  interface Window {\n    cloudInstanceLabel?: string;');
replace(bridge, '  const resourceProtocol =', `  const cloud = await fetch('/_cloud/context', { cache: 'no-store' });
  if (!cloud.ok) throw new Error('云端会话已结束，请从管理中心重新进入');
  const context = await cloud.json();
  token = context.token;
  if (!detached && window === window.top) {
    window.cloudInstanceLabel = context.owner + ' / ' + context.name;
    if (params.get('files') === '1') window.addEventListener('cloud-ready', () => openCloudFiles(), { once: true });
  }
  const resourceProtocol =`);

const sidebar = 'apps/desktop/src/components/Sidebar.tsx';
replace(sidebar, 'import { TooltipButton, cx } from "./ui";', `import { TooltipButton, cx } from "./ui";
import { Cloud as CloudIcon } from 'lucide-react';
import { openCloudFiles } from '../lib/cloud-files';`);
replace(sidebar, '  const { t, i18n } = useTranslation();', `  const { t, i18n } = useTranslation();
  const cloudFilesLabel = i18n.language.startsWith('zh') ? '我的文件' : 'My files';
  const cloudManagerLabel = i18n.language.startsWith('zh') ? '返回管理中心' : 'Back to manager';`);
replace(sidebar, '            <RemoteAccessButton kind="computer" />', `            <RemoteAccessButton kind="computer" />
            {window.cloudInstanceLabel && <>
              <TooltipButton type="button" className="footer-action" data-nav="cloud-files"
                tooltip={cloudFilesLabel} ariaLabel={cloudFilesLabel} aria-haspopup="dialog"
                onClick={() => { closeMenus(false); openCloudFiles(); }}>
                <IconFolder size={14} aria-hidden />
              </TooltipButton>
              <TooltipButton type="button" className="footer-action" data-nav="cloud-manager"
                tooltip={cloudManagerLabel + ' · ' + window.cloudInstanceLabel} ariaLabel={cloudManagerLabel}
                onClick={() => location.assign('/_cloud/manage')}>
                <CloudIcon size={14} aria-hidden />
              </TooltipButton>
            </>}`);
replace('apps/desktop/src/styles/theme-overrides.css', '.footer-actions {\n  display: flex;',
  '.footer-actions {\n  display: flex;\n  flex-wrap: wrap;\n  min-width: 0;');
const settings = 'apps/desktop/src/features/settings/pages/SystemSettings.tsx';
replace(settings, 'import { NetworkProxySection } from "../../../components/settings/NetworkProxySection";', '');
replace('apps/desktop/src/lib/settings-search.ts', 'export const supportsSystemFonts = true;', 'export const supportsSystemFonts = false;');
replace(settings, '<NetworkProxySection settings={settings} saveSettings={saveSettings} />',
  '<a href="/_cloud/manage">在云端管理中心配置实例网络与代理</a>');
await installNetwork(replace, root);
installFiles(replace, root);
installProjects(replace, root);
installActivity(replace);

// 只记录真实交互，不把 WebSocket、后台轮询或浏览器投射当作人在使用。
replace(bridge, '  token = context.token;', `  token = context.token;
  let reported = 0;
  function reportActivity(event: Event) {
    if (!event.isTrusted || Date.now() - reported < 10_000) return;
    reported = Date.now();
    void fetch('/_cloud/activity', { method: 'POST' }).then(response => {
      if (response.status === 401) location.replace('/_cloud/manage');
    }).catch(() => { reported = 0; });
  }
  for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(event, reportActivity, { capture: true, passive: true });
  }`);

const peer = readFileSync(new URL('mcp.cjs', import.meta.url), 'utf8');
replace(plugin, 'function onDesktopEvent(event) { connector?.onDesktopEvent(event); }', `${peer}
function onDesktopEvent(event) { cloudSend({ event }); connector?.onDesktopEvent(event); }`);
replace(plugin, 'function onTurnEnded(event) { if (active)', 'function onTurnEnded(event) { cloudSend({ ended: event }); if (active)');
replace(plugin, '      mcp: {\n        handle:', `      mcp: {
        attachCloudPeer,
        handle:`);
replace(plugin, 'async function suspend() {', `async function suspend() {
  cloudPeer?.terminate();`);
const upgrade = '    if (isCanvasRequest(url)) return pluginViews.upgradeCanvas(req, socket, head, url);';
replace('plugins/lan-remote-control/server/index.cjs', upgrade, `    if (url.pathname === '/_cloud/execute') {
      if (req.headers.origin || req.headers.authorization !== 'Bearer ' + fs.readFileSync('/data/.cloud-secret', 'utf8')) {
        return rejectUpgrade(socket, 403, 'FORBIDDEN');
      }
      const Server = loadWebSocketServer();
      const bridge = new Server({ noServer: true, clientTracking: false });
      return bridge.handleUpgrade(req, socket, head, mcp.attachCloudPeer);
    }
${upgrade}`);
