import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readVoiceBlob } from "../voice-media";
import { IconClose } from "../../../components/icons";
import { OverlayBackdrop, TooltipButton, portalOverlay } from "../../../components/ui";
import { useModalDialog } from "../../../lib/use-modal-dialog";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";

export { voiceDuration } from "../voice-media";

export function VoicePlayer({ path, duration, onClose }: {
  path: string; duration: string; onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useModalDialog(dialog, { onClose, initialFocusRef: close });
  const pane = useSlotSessionId();
  const sessionId = useAppStore((s) => pane || s.activeSessionId || undefined);
  const [src, setSrc] = useState<string | null>();
  useEffect(() => {
    let disposed = false;
    let url: string | undefined;
    setSrc(undefined);
    async function load() {
      const blob = await readVoiceBlob(path, sessionId);
      if (disposed) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }
    void load().catch(() => { if (!disposed) setSrc(null); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, sessionId]);
  return portalOverlay(<OverlayBackdrop className="overlay" onClick={onClose}>
    <div ref={dialog} className="dialog chat-voice-player" role="dialog" aria-modal="true" aria-label={duration}>
      {src ? <audio controls autoPlay src={src} onError={() => setSrc(null)} />
        : <span role="status">{t(src === null ? "chat.fileRefLookupFailed" : "common.loading")}</span>}
      <TooltipButton ref={close} type="button" tooltip={t("common.close")} onClick={onClose}>
        <IconClose size={16} />
      </TooltipButton>
    </div>
  </OverlayBackdrop>);
}
