import { useTranslation } from "react-i18next";
import {
  SIDEBAR_MODULES,
  sidebarModuleEnabled,
  type AppSettings,
  type SidebarModuleId,
} from "@pi-desktop/shared";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { SettingsToggle } from "../ui";

export function SidebarModulesSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const modules = settings.sidebarModules;
  const toggle = (id: SidebarModuleId) =>
    void saveSettings({
      sidebarModules: { ...modules, [id]: !sidebarModuleEnabled(modules, id) },
    });

  return (
    <SettingsCard title={t("settings.sidebarModules")}>
      {SIDEBAR_MODULES.map((module) => {
        // 本分支没有侧栏版本入口，保留共享配置但不显示空开关。
        if (module.id === "buildVersion") return null;
        const parent = "parent" in module ? module.parent : undefined;
        const label = t(`settings.sidebarModule.${module.id}`);
        const unavailable = parent !== undefined && !sidebarModuleEnabled(modules, parent);
        return (
          <SettingsRow key={module.id} title={label} nested={parent !== undefined}>
            <SettingsToggle
              checked={sidebarModuleEnabled(modules, module.id)}
              label={label}
              disabled={unavailable}
              onChange={() => toggle(module.id)}
            />
          </SettingsRow>
        );
      })}
    </SettingsCard>
  );
}
