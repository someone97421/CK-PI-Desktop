import { useEffect } from 'react';
import { Cloud, Folder } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AppSettings } from '@pi-desktop/shared';
import { Select, TooltipButton } from '../../desktop/src/components/ui';
import { ConfigTransferSection } from '../../desktop/src/components/settings/ConfigTransferSection';
import { SettingsCard, SettingsRange, SettingsRow } from '../../desktop/src/features/settings/primitives';
import { useHomeMascots } from '../../desktop/src/hooks/use-home-mascots';
import { DEFAULT_MASCOT_SLOT, homeMascotSource } from '../../desktop/src/lib/home-mascot';
import { openCloudFiles } from '../../../docker/agent/cloud-overlay/files/ui';
import { instanceLabel } from './bridge';

let openedFiles = false;
export function RemoteAccessButton({ kind }: { kind?: string }) {
  const { i18n } = useTranslation();
  const manage = kind === 'computer';
  const zh = i18n.language.startsWith('zh');
  const label = manage ? (zh ? '返回管理中心' : 'Back to manager') : (zh ? '我的文件' : 'My files');
  const Icon = manage ? Cloud : Folder;
  useEffect(() => {
    if (!manage && !openedFiles && new URLSearchParams(location.search).get('files') === '1') {
      openedFiles = true;
      openCloudFiles();
    }
  }, [manage]);
  return <TooltipButton type="button" className="footer-action" data-nav={manage ? 'cloud-manager' : 'cloud-files'}
    tooltip={manage ? `${label} · ${instanceLabel}` : label} ariaLabel={label}
    onClick={() => manage ? location.assign('/_cloud/manage') : openCloudFiles()}>
    <Icon size={14} aria-hidden />
  </TooltipButton>;
}

export function SystemSettings() {
  const { i18n } = useTranslation();
  return <div className="settings-stack">
    <a href="/_cloud/manage">{i18n.language.startsWith('zh') ? '在管理中心配置实例网络与代理' : 'Manage instance network and proxy'}</a>
    <ConfigTransferSection />
  </div>;
}

export function AppearanceMediaSection({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { mascots, builtin } = useHomeMascots();
  if (!mascots.length) return null;
  const source = homeMascotSource(settings.homeMascotSource, false, mascots.map(item => item.id));
  return <SettingsCard title={t('settings.customMediaTitle')}>
    <SettingsRow title={t('settings.customHomeMedia')}>
      <Select aria-label={t('settings.customHomeMedia')} value={source} onChange={event => {
        const value = event.target.value;
        void saveSettings({ homeMascotSource: value === DEFAULT_MASCOT_SLOT ? 'builtin' : value });
      }}>
        {!source && <option value="" disabled>{t('settings.homeNoMedia')}</option>}
        {mascots.map(item => <option key={item.id} value={item.id}>{item === builtin ? t('settings.homeOrb') : item.label}</option>)}
      </Select>
    </SettingsRow>
    {source && <SettingsRow title={t('settings.customMediaSize')}>
      <SettingsRange min={64} max={500} step={4} label={t('settings.customMediaSize')}
        value={settings.homeMediaSize ?? 256} onChange={value => void saveSettings({ homeMediaSize: value })} />
    </SettingsRow>}
  </SettingsCard>;
}
