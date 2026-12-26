import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, AppearanceMediaKind } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { refreshAppearanceMedia, useAppearanceMedia } from "../../lib/appearance-media";
import { useSlotEntries } from "../../plugins/renderer-slots/use-slots";
import { IconSparkles } from "../icons";
import { Button, HelpIcon, Select } from "../ui";
import { SettingsCard, SettingsRange, SettingsRow } from "../../features/settings/primitives";
import defaultIcon from "../../assets/brand/logo-dark.png";
import { useThemeMode } from "../../hooks/use-theme-mode";
import { homeRingPosters } from "../HomeMascotLogo";

type Action = `${AppearanceMediaKind}:choose` | `${AppearanceMediaKind}:reset` | "icon:apply";

export function AppearanceMediaSection({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const media = useAppearanceMedia();
  const defaultHome = homeRingPosters[useThemeMode()];
  const mascots = useSlotEntries("homeMascot");
  const preferred = settings.homeMascotSource ?? "media";
  const source = preferred === "media" && !media.home ? "builtin" : preferred;
  const plugin = mascots.find((entry) => entry.id === source);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<AppearanceMediaKind | null>(null);
  const [systemIcon, setSystemIcon] = useState<{ supported: boolean; pending: boolean; message?: string } | null>(null);
  const [systemError, setSystemError] = useState<string | null>(null);
  const [failedPreviews, setFailedPreviews] = useState<Partial<Record<AppearanceMediaKind, string>>>({});

  useEffect(() => {
    if (window.piDesktop?.platform !== "win32") return;
    let disposed = false;
    void api.getAppearanceSystemIcon().then((state) => {
      if (!disposed) setSystemIcon(state);
    }).catch((error: unknown) => {
      if (!disposed) setSystemError(String(error));
    });
    return () => { disposed = true; };
  }, [media.icon?.url]);

  async function update(kind: AppearanceMediaKind, action: "choose" | "reset") {
    if (busy) return;
    setBusy(`${kind}:${action}`);
    setError(null);
    if (kind === "icon") setSystemError(null);
    try {
      if (action === "choose") {
        const result = await api.selectAppearanceMedia(kind);
        if (result.canceled) return;
        await refreshAppearanceMedia();
        if (kind === "home" && preferred !== "media") await saveSettings({ homeMascotSource: "media" });
      } else {
        await api.resetAppearanceMedia(kind);
        await refreshAppearanceMedia();
      }
    } catch {
      setError(kind);
    } finally {
      setBusy(null);
    }
  }

  function selectSource(value: string) {
    if (value === "media" && !media.home) {
      void update("home", "choose");
    } else {
      void saveSettings({ homeMascotSource: value }).catch(() => undefined);
    }
  }

  async function applySystemIcon() {
    if (busy) return;
    setBusy("icon:apply");
    setSystemError(null);
    try {
      await api.applyAppearanceSystemIcon();
    } catch (error) {
      setSystemError(error instanceof Error ? error.message : String(error));
      setBusy(null);
    }
  }

  return (
    <SettingsCard title={t("settings.customMediaTitle")}>
      {(["icon", "home"] as const).map((kind) => {
        const asset = kind === "home" && source !== "media" ? null : media[kind];
        const previewFailed = !!asset && failedPreviews[kind] === asset.url;
        const previewUrl = asset && !previewFailed ? asset.url : kind === "home" ? defaultHome : defaultIcon;
        const onPreviewError = () => {
          if (asset) setFailedPreviews((current) => ({ ...current, [kind]: asset.url }));
        };
        const title = t(kind === "icon" ? "settings.customAppIcon" : "settings.customHomeMedia");
        const description = kind === "icon"
          ? systemIcon?.supported ? "settings.customAppIconSystemDesc" : "settings.customAppIconDesc"
          : "settings.customHomeMediaDesc";
        return (
          <div key={kind} className="appearance-media-control" role="group" aria-label={title}>
            <div className="appearance-media-preview" aria-hidden="true">
              {kind === "home" && plugin ? (
                <IconSparkles size={22} />
              ) : asset?.mimeType.startsWith("video/") && !previewFailed ? (
                <video key={asset.url} src={asset.url} autoPlay muted loop playsInline disablePictureInPicture onError={onPreviewError} />
              ) : (
                <img src={previewUrl} alt="" onError={onPreviewError} />
              )}
            </div>
            <div className="appearance-media-copy">
              <div className="settings-row-title">{title}<HelpIcon label={t(description)} /></div>
              {kind === "home" ? (
                <Select className="appearance-mascot-source" aria-label={title} disabled={!!busy}
                  value={source} onChange={(event) => selectSource(event.target.value)}>
                  <option value="builtin">{t("settings.homeRing")}</option>
                  <option value="media">{media.home?.originalName ?? t("settings.homePickMedia")}</option>
                  {source !== "builtin" && source !== "media" && !plugin && (
                    <option disabled value={source}>{t("settings.homePluginUnavailable", { id: source })}</option>
                  )}
                  {mascots.map((entry) => (
                    <option key={entry.id} value={entry.id}>{entry.label} · {entry.pluginId}</option>
                  ))}
                </Select>
              ) : (
                <span className="appearance-media-name" title={asset?.originalName}>
                  {asset?.originalName ?? t("settings.customMediaDefault")}
                </span>
              )}
            </div>
            {(kind === "icon" || asset) && <div className="appearance-media-buttons">
              <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void update(kind, "choose")}>
                {t("settings.customMediaChoose")}
              </Button>
              {asset && <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void update(kind, "reset")}>
                {t("settings.customMediaReset")}
              </Button>}
            </div>}
            {kind === "icon" && systemIcon?.supported && (
              <div className="appearance-media-system">
                <Button size="sm" variant="secondary" disabled={!!busy || (!systemIcon.pending && !systemIcon.message && !systemError)} onClick={() => void applySystemIcon()}>
                  {t(busy === "icon:apply" ? "settings.customAppIconApplying" : "settings.customAppIconApply")}
                </Button>
                <span className="appearance-media-name" role="status">
                  {t(systemIcon.pending ? "settings.customAppIconPending" : "settings.customAppIconApplied")}
                </span>
              </div>
            )}
            {kind === "icon" && (systemError || systemIcon?.message) && (
              <span role="alert" className="appearance-error">{systemError || systemIcon?.message}</span>
            )}
            {(error === kind || previewFailed) && <span role="alert" className="appearance-error">{t("settings.customMediaError")}</span>}
          </div>
        );
      })}
      <SettingsRow title={t("settings.customMediaSize")}>
        <div className="appearance-media-size">
          <SettingsRange min={64} max={500} step={4}
            label={t("settings.customMediaSize")}
            value={settings.homeMediaSize ?? 256}
            onChange={(value) => void saveSettings({ homeMediaSize: value }).catch(() => undefined)} />
          <span>{settings.homeMediaSize ?? 256} px</span>
        </div>
      </SettingsRow>
    </SettingsCard>
  );
}
