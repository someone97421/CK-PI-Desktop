import type { ReactNode } from "react";
import { IconArrowUp, IconClose, IconStop } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { waveBars, type VoiceWave } from "./voice-capture";

type Props = {
  wave: VoiceWave;
  zh: boolean;
  onStop?: () => void;
  position?: number;
  children?: ReactNode;
  insert?: ReactNode;
  send?: { tooltip: string; onClick: () => void; disabled?: boolean; pending?: boolean };
  onCancel: () => void;
  busy: boolean;
};

export function VoiceRecordBar({ wave, zh, onStop, position = 0, children, insert, send, onCancel, busy }: Props) {
  const seconds = onStop ? Math.floor(wave.seconds) : Math.ceil(wave.seconds);
  return <div className="voice-record-bar" data-live={!!onStop}>
    {onStop ? <TooltipButton type="button" className="icon-btn" tooltip={zh ? "停止录音并预览" : "Stop and preview"}
      onClick={onStop} disabled={!wave.seconds}>
      <IconStop size={16} />
    </TooltipButton> : children}
    <svg className="voice-wave" viewBox={`0 0 ${waveBars * 4} 32`} preserveAspectRatio="none" aria-hidden="true">
      {wave.peaks.map((value, index) => {
        const h = Math.min(32, 2 + 30 * Math.sqrt(value));
        const played = index * wave.seconds < position * waveBars;
        return <rect key={index} x={(waveBars - wave.peaks.length + index) * 4} y={(32 - h) / 2}
          width="2.5" height={h} rx="1.25" opacity={onStop || played ? 1 : 0.5} />;
      })}
    </svg>
    <span className="voice-time">{String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</span>
    {insert}
    {send && <TooltipButton type="button" className="send-btn" disabled={busy || send.disabled} onClick={send.onClick}
      aria-keyshortcuts="Enter" tooltip={send.pending ? (zh ? "正在发送" : "Sending") : send.tooltip}>
      {send.pending ? "…" : <IconArrowUp size={16} />}
    </TooltipButton>}
    <TooltipButton type="button" className="icon-btn" disabled={busy} onClick={onCancel} tooltip={zh ? "取消录音" : "Discard recording"}>
      <IconClose size={16} />
    </TooltipButton>
  </div>;
}
