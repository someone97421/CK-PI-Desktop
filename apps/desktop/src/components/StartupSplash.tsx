import type { PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { useAppearanceMedia } from "../lib/appearance-media";
import { BrandLogo } from "./BrandLogo";
import { cx } from "./ui";

function followPointer({ currentTarget, clientX, clientY }: PointerEvent<HTMLDivElement>) {
  const rect = currentTarget.getBoundingClientRect();
  const x = clientX - rect.left - rect.width / 2;
  const y = clientY - rect.top - rect.height / 2;
  const distance = Math.max(90, Math.hypot(x, y));
  currentTarget.style.setProperty("--gaze-x", `${(x / distance) * 11}px`);
  currentTarget.style.setProperty("--gaze-y", `${(y / distance) * 11}px`);
}

/** Full-window boot surface shown until host/settings bootstrap finishes. */
export function StartupSplash({ exiting = false }: { exiting?: boolean }) {
  const { t } = useTranslation();
  const { icon } = useAppearanceMedia();

  return (
    <div
      className={cx("startup-splash", exiting && "is-exiting")}
      role="status"
      aria-live="polite"
      aria-busy={!exiting}
      data-testid="startup-splash"
    >
      <div className="startup-splash-card">
        {icon ? (
          <div className="startup-splash-mark" aria-hidden>
            <BrandLogo size={64} />
          </div>
        ) : (
          <div className="startup-orb" aria-hidden>
            <div
              className="startup-orb-field"
              onPointerMove={followPointer}
              onPointerLeave={({ currentTarget }) => {
                currentTarget.style.removeProperty("--gaze-x");
                currentTarget.style.removeProperty("--gaze-y");
              }}
            >
              <div className="startup-orb-body">
                <span className="startup-orb-light"><span /></span>
              </div>
            </div>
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
