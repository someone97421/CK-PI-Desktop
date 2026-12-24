import { useMemo } from "react";
import type { TFunction } from "i18next";
import {
  COMPUTER_USE_DEFAULTS,
  type AppSettings,
  type ComputerUseSettings as ComputerUseSettingsValue,
  type ProviderPublic,
  needsAccessibilityRequest,
} from "@pi-desktop/shared";
import { Badge, Button, SettingsToggle } from "../../../components/ui";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { SettingsCard, SettingsRow } from "../primitives";
import { useComputerPermission } from "../../computer-use/use-computer-permission";
import "../../../styles/computer-use.css";

export function ComputerUseSettings({
  t,
  settings,
  providers,
  saveSettings,
}: {
  t: TFunction;
  settings: AppSettings;
  providers: ProviderPublic[];
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const value: ComputerUseSettingsValue = settings.computerUse ?? { enabled: false };
  const { capabilities, requesting, waiting, backendMissing, errorCode, requestPermission } = useComputerPermission();
  const models = useMemo(() => providers.filter((provider) => provider.enabled).flatMap((provider) =>
    provider.models.map((model) => ({
      id: `${provider.id}\u0000${model.id}`,
      label: `${provider.name} · ${model.id}`,
      binding: { providerId: provider.id, modelId: model.id },
    })),
  ), [providers]);
  const { model } = value;
  const selected = model && models.find(({ binding }) =>
    binding.providerId === model.providerId && binding.modelId === model.modelId,
  );
  const unsupported = capabilities?.backend === "unsupported";
  const accessibility = capabilities?.applicationAccessibility ?? capabilities?.accessibility;
  const needsPermission = capabilities && needsAccessibilityRequest(capabilities);
  const capture = value.defaultCapture ?? COMPUTER_USE_DEFAULTS.capture;

  const patch = (next: Partial<ComputerUseSettingsValue>) =>
    void saveSettings({ computerUse: { ...value, ...next } });

  return (
    <SettingsCard title={t("computerUse.title")}>
      <SettingsRow title={t("computerUse.enable")}>
        <SettingsToggle
          label={t("computerUse.enable")}
          checked={value.enabled}
          onChange={() => patch({ enabled: !value.enabled })}
        />
      </SettingsRow>

      {/* Readable before enabling: a platform without a backend should say so
          rather than let the user turn on a feature that cannot act. */}
      <SettingsRow title={t("computerUse.platform")}>
        <div className="computer-use-platform-status">
          {capabilities ? (
            <>
              <Badge tone={unsupported ? "warning" : "neutral"}>
                {unsupported ? t("computerUse.platformUnsupported") : capabilities.backend}
              </Badge>
              {needsPermission ? (
                <Button
                  size="sm"
                  className="computer-use-permission-button"
                  title={t("computerUse.requestPermission")}
                  disabled={requesting}
                  aria-busy={requesting}
                  onClick={() => { void requestPermission(); }}
                >
                  {requesting ? t("computerUse.requestingPermission") : t("computerUse.accessibilityMissing")}
                </Button>
              ) : (
                <Badge tone={accessibility === "granted" && !backendMissing ? "neutral" : "warning"}>
                  {backendMissing ? t("computerUse.appOnly") : t(`computerUse.permission.${accessibility}`)}
                </Badge>
              )}
            </>
          ) : (
            !errorCode && <span className="computer-use-hint">{t("computerUse.platformUnknown")}</span>
          )}
        </div>
      </SettingsRow>
      {errorCode ? (
        <p className="computer-use-status-error" role="status">
          {t("computerUse.permissionRequestFailed", { code: errorCode })}
        </p>
      ) : backendMissing ? (
        <div className="computer-use-hint" role="status">{t("computerUse.backendPermissionMissing")}</div>
      ) : needsPermission && (value.enabled || waiting) && (
        <div className="computer-use-hint" role="status">{t("computerUse.permissionPending")}</div>
      )}

      {value.enabled && (
        <>
          <SettingsRow title={t("computerUse.model")}>
            <SettingsMenuSelect
              className="settings-model-select"
              label={t("computerUse.model")}
              value={selected?.id ?? ""}
              disabled={!models.length}
              onChange={(id) => patch({ model: models.find((model) => model.id === id)?.binding ?? null })}
              options={[{ id: "", label: t("computerUse.chooseModel") }, ...models]}
            />
          </SettingsRow>
          {!selected && (
            <div className="computer-use-hint">
              {models.length ? t("computerUse.modelMissing") : t("computerUse.noModels")}
            </div>
          )}

          <SettingsRow title={t("computerUse.capture")}>
            <SettingsMenuSelect
              label={t("computerUse.capture")}
              value={capture}
              onChange={(next) => patch({ defaultCapture: next === "a11y-and-pixels" ? next : "a11y-only" })}
              options={[
                { id: "a11y-only", label: t("computerUse.captureA11yOnly") },
                { id: "a11y-and-pixels", label: t("computerUse.captureWithPixels") },
              ]}
            />
          </SettingsRow>
          {capture === "a11y-and-pixels" && capabilities?.platform === "darwin" && capabilities.capture !== "granted" && (
            <div className="computer-use-hint" role="status">{t("computerUse.capturePermissionMissing")}</div>
          )}
        </>
      )}
    </SettingsCard>
  );
}
