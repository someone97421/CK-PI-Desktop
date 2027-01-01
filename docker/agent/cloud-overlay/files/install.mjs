import { copyFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';

export function installFiles(replace, root) {
  const main = 'apps/desktop/electron/main/';
  const bridge = 'apps/desktop/src/lib/web-preload-bridge.ts';
  copyFileSync(new URL('./main.ts', import.meta.url), join(root, main, 'cloud-files.ts'));
  replace('apps/desktop/src/main.tsx', '  language?.initLanguageSync();', `  language?.initLanguageSync();
  if (web) window.dispatchEvent(new Event('cloud-ready'));`);
  cpSync(new URL('./ui/', import.meta.url), join(root, 'apps/desktop/src/lib/cloud-files'), { recursive: true });
  // 配置通过原始文件请求传输，复用主进程写入与刷新，不在 Xvfb 上弹确认框。
  const settings = main + 'ipc/settings-ipc.ts';
  replace(settings, 'import { currentSystemProxyRelayUrl }', 'import { bindCloudConfig, currentSystemProxyRelayUrl }');
  replace(settings, '  handle(IPC.invoke.settingsExportConfig,', `  bindCloudConfig(run => withConfig(deps => {
    sidecar = getSidecar();
    return run({ ...deps, managedProxy: true });
  }), () => {
    notifyConfigImport();
    sendToRenderer(IPC.event.settingsChanged, { reload: true });
  });
  handle(IPC.invoke.settingsExportConfig,`);
  // 浏览器各自持有选择器，不占用桌面版的进程级原生窗口锁。
  const workspace = main + 'ipc/workspace-ipc.ts';
  replace(workspace, '  let projectPickerActive = false;\n', '');
  replace(workspace, `  const openProjectPicker = async (options: OpenDialogOptions) => {
    if (projectPickerActive) return null;
    projectPickerActive = true;
    try {
      const owner = getMainWindow();
      return owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
    } finally {
      projectPickerActive = false;
    }
  };`, '  const openProjectPicker = (options: OpenDialogOptions) => dialog.showOpenDialog(options);');
  replace(main + 'ipc/register.ts', 'const registeredIpcHandlers =', `import { cloudInvoke } from '../cloud-files';
const registeredIpcHandlers =`);
  replace(main + 'ipc/register.ts', '    invokeIpc: invokeRegisteredIpc,', `    invokeIpc: (channel: string, ...args: unknown[]) => channel === IPC.invoke.remotePluginView
      ? invokeRegisteredIpc(channel, ...args)
      : cloudInvoke(() => invokeRegisteredIpc(channel, ...args)),`);
  replace(bridge, 'import { IPC, parseBrowserReference,', `import { openCloudFiles, pickCloudFiles } from './cloud-files';
import { invokeConfigTransfer } from './cloud-files/config-transfer';
function cloudDownload(path: string) {
  const link = document.createElement('a');
  link.download = '';
  link.href = '/_cloud/files/download?' + new URLSearchParams({ path });
  link.click();
}
import { IPC, parseBrowserReference,`);
  replace(bridge, '        const result = await jsonRequest("/api/ipc", { channel, args }) as Result<T>;', `        const transfer = invokeConfigTransfer(channel, args);
        if (transfer) return { ok: true, data: await transfer as T };
        let response = await jsonRequest('/api/ipc', { channel, args });
        while (response?.cloudDialog) {
          const { id, picker } = response.cloudDialog;
          const cancel = () => navigator.sendBeacon('/_cloud/files/answer', JSON.stringify({ id, paths: [] }));
          window.addEventListener('pagehide', cancel, { once: true });
          const paths = await pickCloudFiles(picker).finally(() => window.removeEventListener('pagehide', cancel));
          response = await jsonRequest('/_cloud/files/answer', { id, paths });
        }
        if (response?.cloudReveal) openCloudFiles(response.cloudReveal);
        if (response?.cloudDownload) cloudDownload(response.cloudDownload);
        const result = response as Result<T>;`);

  // 沿用文件管理器已有的视图租约与项目路径解析，不向沙箱传送登录态。
  const views = 'plugins/lan-remote-control/server/plugin-views.cjs';
  replace(views, 'channel === "fm.composerFile" || channel === "fs.openInBrowser"',
    'channel === "fm.composerFile" || channel === "fs.openInBrowser" || channel === "fs.reveal" || channel === "fs.openDefault"');
  replace('apps/desktop/src/components/workpanel/RemotePluginViewTab.tsx', 'channel !== "fm.composerFile" && channel !== "fs.openInBrowser"',
    'channel !== "fm.composerFile" && channel !== "fs.openInBrowser" && channel !== "fs.reveal" && channel !== "fs.openDefault"');
  replace(main + 'services/plugin-services.ts', '          if (channel === "fs.reveal") shell.showItemInFolder(target);',
    `          if (context.remoteSession && channel !== 'fs.openInBrowser') return { ok: true, path: target };
          if (channel === "fs.reveal") shell.showItemInFolder(target);`);
  replace(bridge, 'channel: "fm.composerFile" | "fs.openInBrowser"', 'channel: "fm.composerFile" | "fs.openInBrowser" | "fs.reveal" | "fs.openDefault"');
  replace(bridge, '      if (channel === "fm.composerFile") {', `      if (channel === 'fs.reveal') openCloudFiles(result.path.slice(0, result.path.lastIndexOf('/')) || '/');
      if (channel === 'fs.openDefault') cloudDownload(result.path);
      if (channel === "fm.composerFile") {`);
}
