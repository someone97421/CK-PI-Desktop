import { VOICE_FLOAT, type VoiceFloatAction, type VoiceFloatState } from "../electron/shared/voice-pointing";

const bridge = (window as typeof window & {
  voiceFloat: {
    onState(listener: (state: VoiceFloatState) => void): void;
    action(action: VoiceFloatAction): void;
  };
}).voiceFloat;

const panel = document.querySelector("main")!;
const phaseLabel = document.getElementById("phase")!;
const time = document.querySelector("time")!;
const wave = document.getElementById("wave")!;
const bars = Array.from({ length: 24 }, () => document.createElement("i"));
const session = document.getElementById("session")!;
const images = document.getElementById("images")!;
const hint = document.getElementById("hint")!;
const error = document.getElementById("error")!;
const cancel = document.querySelector<HTMLButtonElement>("#cancel")!;
const stop = document.querySelector<HTMLButtonElement>("#stop")!;
const send = document.querySelector<HTMLButtonElement>("#send")!;
const sendLabel = send.querySelector("span")!;

cancel.onclick = () => bridge.action("cancel");
stop.onclick = () => bridge.action("stop");
send.onclick = () => bridge.action("send");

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

function renderWave(peaks: number[]) {
  // 保留整个可见时间段内的峰值；刚开始录音时从右侧填充。
  const stride = Math.max(1, peaks.length / bars.length);
  bars.forEach((bar, index) => {
    const end = peaks.length - Math.floor((bars.length - index - 1) * stride);
    const start = Math.max(0, peaks.length - Math.floor((bars.length - index) * stride));
    let peak = 0;
    for (let i = start; i < end; i++) peak = Math.max(peak, peaks[i]);
    bar.style.height = `${2 + 24 * Math.sqrt(Math.min(1, peak))}px`;
  });
}

function render({ phase, seconds, peaks, title, zh, images: count, pointing, error: message }: VoiceFloatState) {
  const ready = phase === "recording" || phase === "preview";
  if (!ready && phase !== "preparing") finishDrag("drag-cancel");
  panel.classList.toggle("ready", ready);
  const lang = zh ? "zh-CN" : "en";
  if (panel.dataset.phase !== phase || document.documentElement.lang !== lang) {
    document.documentElement.lang = lang;
    panel.dataset.phase = phase;
    phaseLabel.textContent = {
      recording: zh ? "录音中" : "Recording",
      preparing: zh ? "后台处理中…" : "Processing…",
      preview: zh ? "预览" : "Preview",
      sending: zh ? "发送中…" : "Sending…",
      error: zh ? "出错了" : "Error",
    }[phase];
    cancel.hidden = false;
    cancel.disabled = phase === "sending";
    cancel.ariaLabel = cancel.title = zh ? "取消" : "Cancel";
    stop.hidden = phase !== "recording";
    stop.ariaLabel = stop.title = zh ? "停止并预览" : "Stop and preview";
    send.hidden = !ready;
    sendLabel.textContent = zh ? "发送" : "Send";
    send.title = zh ? "发送至最近会话（回车）" : "Send to recent chat (Enter)";
    hint.hidden = !ready;
    hint.textContent = zh ? "拖到侧栏会话" : "Drag to a chat";
    hint.title = zh ? "拖到侧栏会话，只插入草稿" : "Drop on a sidebar chat to insert without sending";
  }
  time.textContent = [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map((part) => String(part).padStart(2, "0")).join(":");
  renderWave(peaks);
  session.hidden = phase === "error" || !!message;
  session.textContent = session.title = title || (zh ? "最近会话" : "Recent chat");
  images.hidden = phase === "error" || (!count && !pointing);
  images.textContent = count ? (zh ? `${count} 张图` : `${count} image${count === 1 ? "" : "s"}`)
    : (zh ? "指哪说哪" : "Point & Speak");
  const detail = message || (phase === "error" ? (zh ? "语音处理失败" : "Voice processing failed") : "");
  if (error.textContent !== detail) error.textContent = error.title = detail;
}

if (bridge) {
  wave.append(...bars);
  bridge.onState(render);
} else {
  phaseLabel.textContent = `未连接 · ${VOICE_FLOAT} unavailable`;
}
