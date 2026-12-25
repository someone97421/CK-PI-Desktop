import type { AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SettingsToggle } from "../../../components/ui";
import { DEFAULT_NOTIFICATION_SOUNDS } from "../../../lib/notification-sound";
import { NOTIFICATION_SOUND_GROUPS } from "../../../lib/settings-search";
import { SettingsCard, SettingsRow } from "../primitives";

export function NotificationSettings({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const sounds = { ...DEFAULT_NOTIFICATION_SOUNDS, ...settings.notificationSounds };
  return (
    <div className="settings-stack">
      {NOTIFICATION_SOUND_GROUPS.map(({ title, items }) => (
        <SettingsCard
          key={title}
          title={t(`settings.sounds.${title}`)}
          description={t(`settings.sounds.${title}Desc`)}
        >
          {items.map((key) => {
            const label = t(`settings.sounds.${key}`);
            return (
              <SettingsRow key={key} title={label}>
                <SettingsToggle
                  label={label}
                  checked={sounds[key]}
                  disabled={key !== "enabled" && !sounds.enabled}
                  onChange={() => void saveSettings({
                    notificationSounds: { ...settings.notificationSounds, [key]: !sounds[key] },
                  })}
                />
              </SettingsRow>
            );
          })}
        </SettingsCard>
      ))}
    </div>
  );
}
