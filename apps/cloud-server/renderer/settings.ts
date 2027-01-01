import * as desktop from '../../desktop/src/lib/settings-search.ts';
export * from '../../desktop/src/lib/settings-search.ts';

// 目录、紧凑导航和全局搜索共用同一能力判断，旧链接也不能挂载桌面页。
export const supportsSystemFonts = false;
const unavailable = new Set(['about', 'import', 'remoteHosts', 'sync']);
const nativeRows = new Set(['settings.customAppIcon', 'settings.windowTranslucency', 'settings.windowTranslucencyDesc']);
function available(entry: desktop.SettingsNavEntry) {
  if (entry.id === 'system') return { ...entry, subtitleKey: undefined, keywordKeys: ['settings.configTransfer', 'settings.network', 'settings.proxy'] };
  if (entry.id === 'appearance') {
    const appearance = desktop.appearanceNav(supportsSystemFonts);
    return { ...appearance, keywordKeys: appearance.keywordKeys.filter(key =>
      !nativeRows.has(key) && !key.startsWith('settings.startup')) };
  }
  return entry;
}
export const SETTINGS_NAV = desktop.SETTINGS_NAV.filter(entry => !unavailable.has(entry.id)).map(available);
export function visibleSettingsNav(...args: Parameters<typeof desktop.visibleSettingsNav>) {
  return desktop.visibleSettingsNav(...args).filter(entry => !unavailable.has(entry.id)).map(available);
}
export function resolveSettingsTab(...args: Parameters<typeof desktop.resolveSettingsTab>) {
  const tab = desktop.resolveSettingsTab(...args);
  return unavailable.has(tab) ? 'appearance' : tab;
}
export function searchSettings(query: string, t: (key: string) => string, options: desktop.SettingsSearchOptions = {}) {
  return desktop.searchSettings(query, t, { ...options, limit: Infinity }).filter(hit => {
    const entry = SETTINGS_NAV.find(item => item.id === hit.tab);
    return entry && (!hit.rowKey || entry.keywordKeys.includes(hit.rowKey));
  }).slice(0, options.limit ?? 8);
}
