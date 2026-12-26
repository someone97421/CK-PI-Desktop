import { createRoot } from "react-dom/client";
import type { VoiceFloatAction, VoiceFloatState } from "../electron/shared/voice-pointing";
import { IconGripVertical, IconImage } from "./components/icons";
import { VoiceRecordBar } from "./features/chat/composer/VoiceRecordBar";

const bridge = (window as typeof window & {
  voiceFloat: {
    onState(listener: (state: VoiceFloatState) => void): void;
    action(action: VoiceFloatAction): void;
  };
}).voiceFloat;

const panel = document.querySelector("main")!;
const root = createRoot(panel);

let drag: { id: number; x: number; y: number; started: boolean } | undefined;
let frame = 0;

panel.addEventListener("pointerdown", (event) => {
  if (drag || !event.isPrimary || event.button !== 0 || !panel.classList.contains("ready")) return;
  if (event.target instanceof Element && event.target.closest("button")) return;
  panel.setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, x: event.screenX, y: event.screenY, started: false };
});

panel.addEventListener("pointermove", (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  if (!drag.started) {
    if (Math.hypot(event.screenX - drag.x, event.screenY - drag.y) < 5) return;
    drag.started = true;
    panel.classList.add("dragging");
    bridge.action("drag-start");
  } else if (!frame) {
    frame = requestAnimationFrame(() => {
      frame = 0;
      bridge.action("drag-move");
    });
  }
});

function finishDrag(action: "drop" | "drag-cancel") {
  if (!drag) return;
  const { id, started } = drag;
  drag = undefined;
  cancelAnimationFrame(frame);
  frame = 0;
  panel.classList.remove("dragging");
  if (panel.hasPointerCapture(id)) panel.releasePointerCapture(id);
  if (started) bridge.action(action);
}

panel.addEventListener("pointerup", (event) => {
  if (drag?.id === event.pointerId) finishDrag("drop");
});
for (const type of ["pointercancel", "lostpointercapture"] as const) {
  panel.addEventListener(type, (event) => {
    if (drag?.id === event.pointerId) finishDrag("drag-cancel");
  });
}

function render(state: VoiceFloatState) {
  const { phase, zh, title, pointing, images = 0, error } = state;
  const live = phase === "recording";
  const ready = live || phase === "preview";
  if (!ready && phase !== "preparing") finishDrag("drag-cancel");
  panel.classList.toggle("ready", ready);
  document.documentElement.lang = zh ? "zh-CN" : "en";
  document.documentElement.dataset.theme = state.theme;

  const label = {
    recording: zh ? "录音中" : "Recording",
    preparing: zh ? "正在处理…" : "Processing…",
    preview: zh ? "预览" : "Preview",
    sending: zh ? "正在发送…" : "Sending…",
    error: zh ? "语音处理失败" : "Voice processing failed",
  }[phase];
  const destination = title || (zh ? "最近会话" : "Recent chat");
  const dragHint = zh ? "拖到侧栏会话，只插入草稿" : "Drop on a sidebar chat to insert without sending";
  const message = error || (phase === "error" ? label : "");
  root.render(<>
    <VoiceRecordBar wave={state} zh={zh} onStop={live ? () => bridge.action("stop") : undefined}
      onCancel={() => bridge.action("cancel")} busy={phase === "sending"}
      send={ready ? { onClick: () => bridge.action("send"),
        tooltip: zh ? "发送至最近会话（回车）" : "Send to recent chat (Enter)" } : undefined}>
      {ready && <span className="voice-grip" title={dragHint}><IconGripVertical size={16} /></span>}
    </VoiceRecordBar>
    <div className="voice-pointing" role="status" aria-label={label}>
      {message ? <span className="voice-warning" role="alert" title={message}>{message}</span> : <>
        <bdi title={destination}>{destination}</bdi>
        {images > 0 ? <span className="voice-images"><IconImage size={13} />{zh ? `${images} 张图` : `${images} image${images === 1 ? "" : "s"}`}</span>
          : pointing && live && <span>{zh ? "指哪说哪" : "Point & Speak"}</span>}
        {ready ? <span title={dragHint}>{zh ? "拖到侧栏会话" : "Drag to a chat"}</span> : <span>{label}</span>}
      </>}
    </div>
  </>);
}

if (bridge) bridge.onState(render);
else root.render(<span role="status">未连接 · Voice unavailable</span>);
