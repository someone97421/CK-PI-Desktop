import { createRoot } from "react-dom/client";
import type { ComputerCursorEvent } from "@pi-desktop/shared";
import { computerUseApi } from "./computer-use-api";
import "../../styles/computer-cursor.css";

type DrawEvent = Extract<ComputerCursorEvent, { x: number }>;

function feedbackFor(event: DrawEvent) {
  if (event.kind === "move") return event.action === "long_press" ? "holding" : undefined;
  if (event.kind === "type") return "type";
  return event.action;
}

function CursorTrail({ from, to }: { from: DrawEvent; to: DrawEvent }) {
  const dx = from.x - to.x;
  const dy = from.y - to.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return null;
  const length = Math.min(22, distance * 1.6);
  return (
    <g className="computer-cursor-trail" transform={`rotate(${Math.atan2(dy, dx) * 180 / Math.PI})`}>
      <circle cx={length} r="1.5" opacity="0.23" />
      <circle cx={length * 0.7} r="2.2" opacity="0.46" />
      <circle cx={length * 0.36} r="3" opacity="0.78" />
    </g>
  );
}

function ComputerCursor({ event, previous }: { event: DrawEvent; previous?: DrawEvent }) {
  const left = event.x - (event.overlayOrigin?.x ?? window.screenX);
  const top = event.y - (event.overlayOrigin?.y ?? window.screenY);
  const feedback = feedbackFor(event);
  return (
    <svg className="computer-cursor" viewBox="-26 -26 60 60" width="60" height="60" style={{ left, top }}>
      <defs>
        <linearGradient id="cursor-ink" x2="0.35" y2="1">
          <stop stopColor="#20d4ff" />
          <stop offset="0.56" stopColor="#3971ff" />
          <stop offset="1" stopColor="#7549ee" />
        </linearGradient>
      </defs>
      {previous && event.kind === "move" && !event.action && (
        <CursorTrail key={`${event.x}:${event.y}`} from={previous} to={event} />
      )}
      {feedback && (
        <g className="computer-cursor-feedback" data-action={feedback}>
          <circle r="14" />
          {feedback === "right_click" && <path d="M0 -14 A14 14 0 0 1 0 14 Z" />}
          {feedback === "double_click" && <circle r="9" />}
          {feedback === "holding" && <circle className="computer-cursor-hold" r="14" pathLength="1" />}
        </g>
      )}
      <path
        className="computer-cursor-pointer"
        data-action={feedback}
        d="M0 0 V21.5 L5.5 16 L9.5 25.5 L14 23.5 L10 14.5 H18 Z"
        fill="url(#cursor-ink)"
        stroke="white"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  let sequence = 0;
  let previous: DrawEvent | undefined;
  const unsubscribe = computerUseApi.onCursor((event) => {
    const draw = "x" in event ? event : undefined;
    // 滑行时复用箭头；动作使用独立帧，保证连续点击能重新播放波纹。
    const key = draw?.kind === "move" && !draw.action ? "glide" : ++sequence;
    root.render(draw ? <ComputerCursor key={key} event={draw} previous={previous} /> : null);
    previous = draw;
  });
  window.addEventListener("pagehide", unsubscribe, { once: true });
}
