import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readVoiceBlob } from "../voice-media";
import { IconClose, IconExternal } from "../../../components/icons";
import { OverlayBackdrop, TooltipButton, portalOverlay } from "../../../components/ui";
import { useModalDialog } from "../../../lib/use-modal-dialog";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";

export { voiceDuration } from "../voice-media";

export function VoicePlayer({ path, label, mimeType, onOpen, onClose, children }: {
  path: string;
  label: string;
  mimeType: string;
  onOpen?: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useModalDialog(dialog, { onClose, initialFocusRef: close });
  const pane = useSlotSessionId();
  const sessionId = useAppStore((s) => pane || s.activeSessionId || undefined);
  const [src, setSrc] = useState<string | null>();
  const audio = mimeType.startsWith("audio/");
  useEffect(() => {
    if (!audio) return;
    let disposed = false;
    let url: string | undefined;
    setSrc(undefined);
    async function load() {
      const blob = await readVoiceBlob(path, sessionId, mimeType);
      if (disposed) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }
    void load().catch(() => { if (!disposed) setSrc(null); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [audio, path, sessionId, mimeType]);
  return portalOverlay(<OverlayBackdrop className="overlay" onClick={onClose}>
    <div ref={dialog} className="dialog chat-voice-player" role="dialog" aria-modal="true" aria-label={label}>
      <div className="chat-voice-controls">
        {!audio ? <span dir="auto" className="composer-chip-name" title={label}>{label}</span>
          : src ? <audio controls autoPlay src={src} onError={() => setSrc(null)} />
          : <span role="status">{t(src === null ? "chat.fileRefLookupFailed" : "common.loading")}</span>}
        {onOpen && <TooltipButton type="button" tooltip={t("chat.openFile")} onClick={() => { onClose(); onOpen(); }}>
          <IconExternal size={16} />
        </TooltipButton>}
        <TooltipButton ref={close} type="button" tooltip={t("common.close")} onClick={onClose}>
          <IconClose size={16} />
        </TooltipButton>
      </div>
      {children}
    </div>
  </OverlayBackdrop>);
}
