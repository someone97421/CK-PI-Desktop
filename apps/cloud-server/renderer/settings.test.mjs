import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTINGS_NAV, resolveSettingsTab, searchSettings, visibleSettingsNav } from './settings.ts';

test('云端设置目录、旧链接与搜索结果都排除桌面入口', () => {
  for (const entries of [SETTINGS_NAV, visibleSettingsNav(true)]) {
    assert.ok(entries.some(item => item.id === 'projects'));
    assert.ok(!entries.some(item => item.id === 'about' || item.id === 'import'));
  }
  assert.equal(resolveSettingsTab('about'), 'appearance');
  const search = query => searchSettings(query, key => key);
  for (const query of ['updates.', 'settings.autoLaunch', 'settings.startup', 'settings.customAppIcon', 'settings.storage']) {
    assert.deepEqual(search(query), []);
  }
  assert.ok(search('settings.proxy').some(hit => hit.tab === 'system'));
  assert.ok(search('settings.configTransfer').some(hit => hit.tab === 'system'));
  assert.deepEqual(search('settings.font').map(hit => hit.rowKey), ['settings.fontSize']);
  for (const key of ['settings.appearanceUiFont', 'settings.appearanceContentFont', 'settings.appearanceCodeFont']) {
    assert.deepEqual(search(key), []);
  }
});
