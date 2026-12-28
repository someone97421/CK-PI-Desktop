import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppearanceMedia } from "../lib/appearance-media";
import { GlowOrb } from "./GlowOrb";
import { cx } from "./ui";

/** Full-window boot surface shown until host/settings bootstrap finishes. */
export function StartupSplash({ exiting = false }: { exiting?: boolean }) {
  const { t } = useTranslation();
  const { icon } = useAppearanceMedia();
  const [failedUrl, setFailedUrl] = useState<string>();

  return (
    <div
      className={cx("startup-splash", exiting && "is-exiting")}
      role="status"
      aria-live="polite"
      aria-busy={!exiting}
      data-testid="startup-splash"
    >
      <div className="startup-splash-card">
        {icon && icon.url !== failedUrl ? (
          <div className="startup-splash-mark" aria-hidden>
            <img className="brand-logo" src={icon.url} alt="" width={64} height={64}
              draggable={false} onError={() => setFailedUrl(icon.url)} />
          </div>
        ) : (
          <div className="startup-orb" aria-hidden>
            <GlowOrb size={100} />
          </div>
        )}
        <div className="startup-splash-copy">
          <div className="startup-splash-name">{t("app.shellName")}</div>
          <div className="startup-splash-tagline">{t("app.tagline")}</div>
        </div>
        <div className="startup-splash-track" aria-hidden>
          <span className="startup-splash-bar" />
        </div>
        <span className="sr-only">{t("app.starting")}</span>
      </div>
    </div>
  );
}
