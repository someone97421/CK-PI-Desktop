import { readVoiceBlob } from "../voice-media";
import type { ComposerFileReference } from "./model";

let stopActive: (() => void) | undefined;

export function voiceChipButton(
  { path, sessionId }: ComposerFileReference,
  duration: string,
  svg: (key: string) => string,
) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "composer-voice-play";
  const icon = document.createElement("span");
  icon.className = "composer-chip-icon";
  button.append(icon, duration);
  const zh = document.documentElement.lang.startsWith("zh");
  const labels = {
    play: zh ? "播放语音" : "Play voice message",
    pause: zh ? "暂停语音" : "Pause voice message",
    loading: zh ? "加载中，点击取消" : "Loading, click to cancel",
    retry: zh ? "播放失败，点击重试" : "Playback failed, click to retry",
  };
  function render(action: keyof typeof labels) {
    button.dataset.action = action;
    button.title = labels[action];
    button.setAttribute("aria-label", `${button.title} · ${duration}`);
    icon.innerHTML = svg(action);
  }
  render("play");

  let context: AudioContext | undefined;
  // 原生删除、重绘或卸载编辑器都可能绕过删除按钮。只在试听期间观察祖先链。
  const observer = new MutationObserver(() => { if (!button.isConnected) stop(); });
  function stop() {
    observer.disconnect();
    if (stopActive === stop) stopActive = undefined;
    if (context) void context.close();
    context = undefined;
    render("play");
  }

  async function toggle() {
    if (button.dataset.action === "loading") return stop();
    if (context) {
      const current = context;
      if (current.state === "running") await current.suspend();
      else await current.resume();
      if (context === current) render(current.state === "running" ? "pause" : "play");
      return;
    }
    stopActive?.();
    stopActive = stop;
    for (let node = button.parentNode; node; node = node.parentNode) {
      observer.observe(node, { childList: true });
    }
    render("loading");
    // 手机浏览器要求在点击手势内解锁音频，不能等远端读取完成再创建。
    const current = new AudioContext();
    context = current;
    const [blob] = await Promise.all([readVoiceBlob(path, sessionId || undefined), current.resume()]);
    if (context !== current) return;
    const buffer = await current.decodeAudioData(await blob.arrayBuffer());
    if (context !== current) return;
    const source = current.createBufferSource();
    source.buffer = buffer;
    source.connect(current.destination);
    source.onended = () => { if (context === current) stop(); };
    source.start();
    render("pause");
  }

  button.addEventListener("mousedown", event => event.preventDefault());
  button.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  });
  button.addEventListener("click", event => {
    event.stopPropagation();
    const pending = toggle();
    const current = context;
    void pending.catch(() => {
      if (context !== current) return;
      stop();
      render("retry");
    });
  });
  return button;
}
