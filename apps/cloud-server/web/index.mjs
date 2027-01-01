import {
  APP_NAME, APP_VERSION, ErrorCodes, IPC, PROTOCOL_VERSION, normalizeAskToolTimeoutMinutes,
  normalizeRunStatusReminderMinutes, normalizeNetworkProxy, redactProxyUrl, validateNetworkProxy, withoutRetiredSettings,
} from '../../../packages/shared/dist/index.js';
import { readSidebarBackup, writeSidebarBackup } from '../../desktop/electron/main/sidebar-preferences.ts';
import { WebInputError, fail, required } from './common.mjs';
import { providerIpc } from './providers.mjs';
import { sessionIpc } from './sessions.mjs';
import { skillIpc } from './skills.mjs';
import { surfaceIpc } from './surfaces.mjs';

const channel = IPC.invoke;
const notifications = new Set([channel.notificationMarkRead, channel.notificationMarkAllRead, channel.notificationClear]);

function publicSettings(value) {
  const settings = withoutRetiredSettings(value);
  const proxy = normalizeNetworkProxy(settings.networkProxy);
  return {
    ...settings,
    networkProxy: proxy.url ? { ...proxy, url: redactProxyUrl(proxy.url) } : proxy,
    keepAwakeWhileRunning: settings.keepAwakeWhileRunning !== false,
    backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled !== false,
    codemodeEnabled: settings.codemodeEnabled === true,
    runStatusReminderMinutes: normalizeRunStatusReminderMinutes(settings.runStatusReminderMinutes),
    askToolTimeoutMinutes: normalizeAskToolTimeoutMinutes(settings.askToolTimeoutMinutes),
  };
}

export function createWebIpc({ host, agent, root, dataDir, emit, oauth, modelFetch, catalog }) {
  const providers = providerIpc(host, oauth, modelFetch, catalog);
  const handlers = {
    ...providers.handlers,
    ...sessionIpc({ host, agent, root, dataDir, providers }),
    ...skillIpc({ host, root, emit }),
    ...surfaceIpc({ host, root }),
    [channel.appGetVersion]: async () => {
      const version = await host.call('app.getVersion');
      return {
        name: APP_NAME, version: APP_VERSION, protocolVersion: PROTOCOL_VERSION,
        hostVersion: version.version, hostProtocolVersion: version.protocolVersion,
        platform: process.platform, arch: process.arch,
      };
    },
    [channel.appHealth]: () => host.call('app.health'),
    [channel.appGetOnboarding]: () => host.call('app.getOnboarding'),
    [channel.appDismissOnboarding]: () => host.call('settings.set', { onboardingDismissed: true }),
    [channel.settingsGet]: async () => publicSettings(await host.call('settings.get')),
    [channel.settingsSet]: async input => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('设置格式无效');
      const patch = { ...withoutRetiredSettings(input) };
      // 网页会回写整个设置快照，脱敏后的占位符不能覆盖原密码。
      if (patch.networkProxy?.url) {
        const { networkProxy } = await host.call('settings.get');
        if (networkProxy?.url && redactProxyUrl(networkProxy.url) === patch.networkProxy.url) {
          patch.networkProxy = { ...patch.networkProxy, url: networkProxy.url };
        }
      }
      if (patch.networkProxy !== undefined) {
        const proxy = validateNetworkProxy(patch.networkProxy);
        if (!proxy.ok) fail('代理设置无效');
        patch.networkProxy = proxy.value;
      }
      return host.call('settings.set', patch);
    },
    [channel.settingsDataDirectoryGet]: () => ({ path: dataDir, overriddenByEnvironment: true }),
    [channel.commandShellList]: () => host.call('commandShells.list'),
    [channel.sidebarPreferencesGet]: () => readSidebarBackup(dataDir),
    [channel.sidebarPreferencesSet]: input => { writeSidebarBackup(dataDir, input); return null; },
    [channel.notificationList]: ({ unreadOnly, limit } = {}) => host.call('notification.list', { unreadOnly, limit }),
    [channel.notificationMarkRead]: ({ id }) => host.call('notification.markRead', { id }),
    [channel.notificationMarkAllRead]: () => host.call('notification.markAllRead'),
    [channel.notificationClear]: () => host.call('notification.clear'),
    [channel.plansPending]: input => host.call('plans.pending', input?.sessionId ? { sessionId: required(input.sessionId, 'sessionId') } : {}),
    [channel.statsGetTokenUsageHistory]: input => host.call('stats.getTokenUsageHistory', input ?? {}),
  };
  return async (name, args = []) => {
    if (typeof name !== 'string' || !Object.hasOwn(handlers, name)) return undefined;
    try {
      const data = await handlers[name](...args);
      if (data?.ok !== false) {
        if (name === channel.settingsSet) emit(IPC.event.settingsChanged, { reload: true });
        if (notifications.has(name)) emit(IPC.event.sessionsChanged, { reason: 'window.notifications' });
      }
      return data;
    } catch (error) {
      // serde 的类型错误可能携带输入原文，不能经统一错误外层回显配置和凭据。
      if (!(error instanceof WebInputError) && (providers.sensitive.has(name) || name === channel.settingsSet)) {
        fail('配置操作失败，请检查参数和供应商设置', error.data?.errorCode ?? error.errorCode ?? ErrorCodes.INTERNAL);
      }
      throw error;
    }
  };
}
