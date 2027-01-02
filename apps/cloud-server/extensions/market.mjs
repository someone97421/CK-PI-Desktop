import { stat } from 'node:fs/promises';
import { IPC } from '../../../packages/shared/dist/index.js';
import { registerMarketIpc } from '../host-modules.mjs';
import { fail, localPath } from '../web/common.mjs';

const ipc = IPC.invoke;
// 仅复用不涉及桌面命令、插件运行态或透传整份参数的接口。
const shared = new Set([
  ipc.marketCompanions, ipc.marketPrepareCompanion, ipc.marketDiscardCompanion,
  ipc.marketRefresh, ipc.marketSearch, ipc.marketBrowse, ipc.marketGetDetail,
  ipc.marketCheckUpdates, ipc.marketReviewSummaries, ipc.marketReviewTickers,
]);

export function createMarket({ handlers, host, emit, root, activate }) {
  registerMarketIpc({
    getHost: () => host,
    registrar: { handle(channel, fn) { if (shared.has(channel)) handlers.set(channel, fn); } },
  });
  handlers.set(ipc.marketReviews, ({ pluginId, cursor, limit, sentiment, sort }) =>
    host.call('market.reviews', { pluginId, cursor, limit, sentiment, sort }));
  handlers.set(ipc.marketCancelInstall, ({ id }) => host.call('market.cancelInstall', { id }));
  handlers.set(ipc.pluginSetAutoUpdate, ({ id, enabled }) => host.call('plugins.setAutoUpdate', { id, enabled }));

  // Host 校验和解包后才有真实的清单路径，此时注册表已写入；由 activate 统一检查能力、
  // 切换运行态并通知界面，即使新版本不能启动也不能继续使用旧进程。
  async function install(method, params) {
    const installed = await host.call(method, params);
    await activate(installed.result.plugin);
    return installed;
  }
  handlers.set(ipc.marketInstall, async ({ id, version, enable, autoUpdate, grantedPermissions, companionReviewId }) => {
    // Rust 将无法反序列化的授权当作未指定，不能把畸形授权变成默认授权。
    if (grantedPermissions !== undefined && (!Array.isArray(grantedPermissions) ||
      !grantedPermissions.every(key => typeof key === 'string'))) fail('无效的插件权限列表');
    return companionReviewId !== undefined
      ? install('market.installCompanion', { id, reviewId: companionReviewId, grantedPermissions })
      : install('market.install', { id, version, enable, autoUpdate, grantedPermissions });
  });
  handlers.set(ipc.pluginInstallFromPackage, async input => {
    const path = await localPath(root, input?.path);
    // Host 的包安装也接受目录；这里只对应桌面的单文件选择器。
    if (!/\.(piplug|zip)$/i.test(path) || !(await stat(path)).isFile()) fail('请选择 .piplug 或 .zip 插件包文件');
    return install('plugins.installFromPackage', { path, enable: true });
  });
  handlers.set(ipc.marketApplyUpdates, async input => {
    const applied = await host.call('market.applyUpdates', { onlyAuto: input?.onlyAuto ?? true });
    // 整批已持久化，一个插件启动失败不应让后续插件停留在旧版本。
    const results = await Promise.allSettled(applied.results.map(({ plugin }) => activate(plugin)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return applied;
  });
  return host.onNotification((method, payload) => {
    if (method === 'plugin.installProgress') emit(IPC.event.pluginInstallProgress, payload);
  });
}
