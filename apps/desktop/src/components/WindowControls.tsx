import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { IconPin } from "./icons";
import { TooltipButton } from "./ui";

/** 置顶由应用绘制；macOS 的另外三个按钮仍使用原生红绿灯。 */
export function WindowControls() {
  const { t } = useTranslation();
  const nativeButtons = window.piDesktop?.platform === "darwin";
  const showControls = !!window.piDesktop && document.documentElement.dataset.webRemote !== "true";
  const [pinned, setPinned] = useState(false);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!showControls) return;
    let mounted = true;
    void api.windowControl("getState").then((state) => {
      if (!mounted) return;
      setMaximized(state.maximized);
      setPinned(state.alwaysOnTop);
    }).catch(() => undefined);
    const unsubscribe = api.onWindowMaximized((e) =>
      setMaximized(e.maximized),
    );
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [showControls]);

  if (!showControls) return null;
  const pinLabel = pinned ? t("window.unpin") : t("window.pin");
  const pin = (
    <TooltipButton
      type="button"
      className="window-control-btn window-control-pin"
      tooltip={pinLabel}
      ariaLabel={pinLabel}
      aria-pressed={pinned}
      onClick={() => void api.windowControl("toggleAlwaysOnTop").then(
        (state) => setPinned(state.alwaysOnTop),
        (error) => useAppStore.getState().showToast(error instanceof Error ? error.message : String(error), { variant: "error" }),
      )}
    >
      <IconPin size={15} aria-hidden />
    </TooltipButton>
  );
  if (nativeButtons) return <div className="window-pin-mac no-drag">{pin}</div>;

  return (
    <div className="window-controls no-drag">
      {pin}
      <TooltipButton
        type="button"
        className="window-control-btn"
        tooltip={t("window.minimize", "Minimize")}
        ariaLabel={t("window.minimize", "Minimize")}
        onClick={() => void api.windowControl("minimize")}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden>
          <path d="M1 6h10" />
        </svg>
      </TooltipButton>
      <TooltipButton
        type="button"
        className="window-control-btn"
        tooltip={
          maximized
            ? t("window.restore", "Restore")
            : t("window.maximize", "Maximize")
        }
        ariaLabel={
          maximized
            ? t("window.restore", "Restore")
            : t("window.maximize", "Maximize")
        }
        onClick={() =>
          void api.windowControl("toggleMaximize").then((r) =>
            setMaximized(r.maximized),
          )
        }
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden>
          {maximized ? (
            <><path d="M4 3V1.5h6.5V8H9" /><rect x="1.5" y="4" width="6.5" height="6.5" rx=".5" /></>
          ) : (
            <rect x="1.5" y="1.5" width="9" height="9" rx=".5" />
          )}
        </svg>
      </TooltipButton>
      <TooltipButton
        type="button"
        className="window-control-btn window-control-close"
        tooltip={t("window.close", "Close")}
        ariaLabel={t("window.close", "Close")}
        onClick={() => void api.windowControl("close")}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden>
          <path d="m2 2 8 8m0-8-8 8" />
        </svg>
      </TooltipButton>
    </div>
  );
}
