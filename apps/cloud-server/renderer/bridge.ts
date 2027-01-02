import { initializeWebPreloadBridge as connect } from '../../desktop/src/lib/web-preload-bridge';
import { IPC, type Result } from '@pi-desktop/shared';
import { openCloudFiles, pickCloudFiles } from '../../../docker/agent/cloud-overlay/files/ui';
import { invokeConfigTransfer } from '../../../docker/agent/cloud-overlay/files/ui/config-transfer';
import './cloud.css';

export let instanceLabel = '';

export async function initializeWebPreloadBridge() {
  const response = await fetch('/_cloud/context', { cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error('云端会话已结束，请从管理中心重新进入');
  const { token, owner, name } = await response.json();
  if (!token) throw new Error('管理中心未返回实例凭据');
  instanceLabel = `${owner} / ${name}`;
  const expired = () => location.replace('/_cloud/expired');
  await connect({ token, expired });
  const bridge = window.piDesktop!;
  const invoke = bridge.invoke;
  const pending = new Map<string, number>();
  const closePanel = (pluginId: string) => {
    const frame = pending.get(pluginId);
    if (frame !== undefined) cancelAnimationFrame(frame);
    pending.delete(pluginId);
    window.dispatchEvent(new CustomEvent('pi-desktop:close-remote-panel', { detail: pluginId }));
  };
  bridge.on('pi-cloud:plugin-panel', value => {
    const { pluginId, action } = value as { pluginId: string; action: 'open' | 'close' };
    if (action === 'close') return closePanel(pluginId);
    // 焦点可能在沙箱 iframe 中；后台页等恢复绘制再展示，不丢弃请求。
    if (!pending.has(pluginId)) pending.set(pluginId, requestAnimationFrame(() => {
      pending.delete(pluginId);
      void invoke(IPC.invoke.pluginOpenPanel, pluginId);
    }));
  });
  bridge.on(IPC.event.pluginChanged, value => {
    const { pluginId, reason } = value as { pluginId?: string; reason: string };
    if (pluginId && (reason === 'disable' || reason === 'uninstall')) closePanel(pluginId);
  });
  bridge.invoke = async <T>(channel: string, ...args: unknown[]): Promise<Result<T>> => {
    const transfer = invokeConfigTransfer(channel, args);
    if (transfer) return { ok: true, data: await transfer as T };
    if (channel === IPC.invoke.pluginInstallFromPackage || channel === IPC.invoke.pluginLoadDev) {
      const [path] = await pickCloudFiles(channel === IPC.invoke.pluginLoadDev
        ? { directory: true, path: '/data/projects' }
        : { extensions: ['piplug', 'zip'], path: '/data/uploads' });
      if (!path) return { ok: true, data: { canceled: true } as T };
      return invoke<T>(channel, { path });
    }
    if (channel === IPC.invoke.projectPickFolders) {
      const options = args[0] as { single?: boolean; defaultPath?: string } | undefined;
      const folders = await pickCloudFiles({ directory: true, multiple: !options?.single, path: options?.defaultPath ?? '/data/projects' });
      return { ok: true, data: { canceled: !folders.length, folders } as T };
    }
    if (channel === IPC.invoke.projectOpenFolder) {
      const path = args[0] as string;
      openCloudFiles(path);
      return { ok: true, data: { ok: true, path } as T };
    }
    return invoke<T>(channel, ...args);
  };
  let last = 0;
  const report = async (event: Event) => {
    if (!event.isTrusted || Date.now() - last < 10_000) return;
    last = Date.now();
    try {
      const result = await fetch('/_cloud/activity', { method: 'POST' });
      if (result.status === 401) expired();
    } catch { last = 0; }
  };
  for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(event, report, { capture: true, passive: true });
  }
}
