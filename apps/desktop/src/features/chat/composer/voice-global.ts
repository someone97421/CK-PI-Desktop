import i18n from "i18next";
import type { Point, VoiceFloatState, VoiceGlobalCommand } from "../../../../electron/shared/voice-pointing";
import { isVoiceModifier, matchesVoiceShortcut, voiceBindingFromEvent, voiceControl } from "../../../../electron/shared/voice-shortcut";
import { useAppStore } from "../../../stores/app-store";
import { playNotificationChime } from "../../../lib/notification-sound";
import { captureVoice, voicePointingEnabled } from "./voice-capture";
import { capturePointing } from "./voice-pointing";
import { globalVoiceShortcutEnabled, voiceBinding, voiceShortcutCapturing, voiceShortcutEnabled } from "./voice-shortcut";
import { deliverVoice, recentVoiceSession, voiceDestination } from "./voice-delivery";

type Take = {
  id: number;
  destination?: string;
  pressedAt: number;
  view: VoiceFloatState;
  capture?: ReturnType<typeof captureVoice>;
  pointing?: ReturnType<typeof capturePointing>;
  preview?: Promise<{ file: File; images: File[] } | undefined>;
  submitting?: boolean;
};

// 独立于输入框的生命周期：主窗口隐藏、切换设置页或拖到别的会话都不卸载录音。
export function installGlobalVoice() {
  const bridge = window.piDesktop?.voicePointing;
  if (!bridge?.onGlobalCommand || !bridge.updateFloat) return;
  const update = bridge.updateFloat;
  let active: Take | undefined;
  let hover: HTMLElement | undefined;
  let dragging = false;
  let sequence = 0;
  let native = false;
  const enabled = () => !voiceShortcutCapturing() && voiceShortcutEnabled() && globalVoiceShortcutEnabled();
  const zh = () => (i18n.resolvedLanguage ?? i18n.language ?? "zh").startsWith("zh");

  function render(take: Take, patch: Partial<VoiceFloatState>) {
    if (take !== active) return;
    Object.assign(take.view, patch);
    update(take.view);
  }
  function highlight(point?: Point) {
    hover?.removeAttribute("data-voice-drop");
    hover = point ? document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>("[data-sidebar-session-row]") ?? undefined : undefined;
    const id = hover?.dataset.sidebarSessionRow;
    if (!id || !voiceDestination(id)) return;
    hover?.setAttribute("data-voice-drop", "true");
    return id;
  }
  function discard() {
    active?.capture?.close();
    active?.pointing?.close();
    active = undefined;
    dragging = false;
    highlight();
    update(null);
  }
  function finish(take: Take) {
    if (!take.preview) take.preview = prepare(take);
    return take.preview;
  }
  async function prepare(take: Take) {
    try {
      const clip = take.capture?.finish();
      take.capture = undefined;
      if (!clip) throw new Error(zh() ? "未录到声音，请重新录制" : "No audio recorded. Try again.");
      render(take, { phase: "preparing", seconds: clip.seconds, peaks: clip.peaks });
      playNotificationChime(useAppStore.getState().settings?.notificationSounds, "recordingStopped");
      const pages = await take.pointing?.finish().catch(() => ({ files: [], failed: true }));
      if (take !== active) return;
      const images = pages?.files ?? [];
      render(take, { phase: "preview", images: images.length, pointing: false,
        error: pages?.failed ? (zh() ? "部分指引未采集" : "Some frames were missed") : take.view.error });
      return { file: clip.file, images };
    } catch (reason) {
      take.pointing?.close();
      render(take, { phase: "error", error: String(reason instanceof Error ? reason.message : reason) });
    }
  }
  async function submit(take: Take, dropId?: string) {
    if (take.submitting || dragging || take.view.phase === "error") return;
    take.submitting = true;
    try {
      const clip = await finish(take);
      if (!clip || active !== take) return;
      render(take, { phase: "sending", error: undefined });
      await deliverVoice(clip.file, clip.images, dropId ?? take.destination, !!dropId, take.view.zh);
      discard();
    } catch (error) {
      render(take, { phase: "preview", error: error instanceof Error ? error.message : String(error) });
    } finally { take.submitting = false; }
  }
  const start = () => {
    const session = recentVoiceSession();
    const take: Take = { id: --sequence, destination: session?.id, pressedAt: performance.now(),
      view: { phase: "recording", seconds: 0, peaks: [], title: session?.title || (zh() ? "新对话" : "New chat"),
        theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
        zh: zh(), pointing: voicePointingEnabled() } };
    active = take;
    const fail = (reason: unknown) => {
      if (take !== active) return;
      if (take.capture?.hasAudio) { void finish(take); return; }
      take.pointing?.close();
      const busy = reason instanceof Error && reason.message === "recorder-busy";
      render(take, { phase: "error", error: busy ? (zh() ? "已有录音进行中" : "Recorder busy")
        : (zh() ? "请检查麦克风及授权" : "Check microphone access") });
    };
    try {
      if (take.view.pointing) take.pointing = capturePointing(bridge, () => {
        render(take, { error: zh() ? "部分指引未采集" : "Some frames were missed" });
      });
      take.capture = captureVoice(0, wave => render(take, wave), fail, "record", take.pointing?.tick,
        () => void finish(take), { bridge, claim: { id: take.id, held: false, shortcut: false } });
    } catch (reason) { fail(reason); }
  };
  function handle(command: VoiceGlobalCommand) {
    const take = active;
    const { action } = command;
    if (action === "support") {
      native = command.supported;
      if (!native) useAppStore.getState().showToast(zh() ? "此键位无法全局监听，仍可在本窗口使用" : "Global binding unavailable. The shortcut still works in this window.", { variant: "info" });
      return;
    }
    if (action === "down" || action === "up") {
      if (!enabled()) return;
      if (!take) {
        const event = new CustomEvent("pi-desktop:voice-hotkey", { detail: command, cancelable: true });
        if (window.dispatchEvent(event) && action === "down") start();
      } else if (take.view.phase === "recording" && (action === "down" || performance.now() - take.pressedAt >= 320)) {
        void finish(take);
      } else if (action === "down" && take.view.phase === "error") {
        discard();
        start();
      } else if (action === "down" && take.view.phase === "preview") {
        const control = voiceControl(voiceBinding());
        if (control === "send") void submit(take);
        else if (control === "cancel") discard();
      }
      return;
    }
    if (!take || take.view.phase === "sending") return;
    switch (action) {
      case "cancel": discard(); break;
      case "stop": void finish(take); break;
      case "send": void submit(take); break;
      case "drag-start":
        dragging = true;
        // 拖动后不再采集侧栏或切换窗口的画面。
        void finish(take);
        window.dispatchEvent(new Event("pi-desktop:voice-drag"));
        break;
      case "drag-move": highlight(command.point); break;
      case "drop": {
        const id = dragging && highlight(command.point);
        dragging = false;
        highlight();
        if (id) void submit(take, id);
        break;
      }
      case "drag-cancel": dragging = false; highlight(); break;
    }
  }
  bridge.onGlobalCommand(handle);
  bridge.onRecorderCommand(command => {
    if (command.action === "stop" && active?.id === command.id) void finish(active);
  });
  // 本窗口内拦下已绑定按键，原生通知和 DOM 不得各触发一次。
  let held = "";
  const press = (event: KeyboardEvent | MouseEvent) => {
    if (!enabled() || !matchesVoiceShortcut(event, voiceBinding())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (native || held || ("repeat" in event && event.repeat)) return;
    held = voiceBinding().code;
    handle({ action: "down", background: false });
  };
  const release = (event?: KeyboardEvent | MouseEvent) => {
    if (!held || (event && voiceBindingFromEvent(event)?.code !== held &&
        !("key" in event && isVoiceModifier(event.key, voiceBinding())))) return;
    held = "";
    handle({ action: "up", background: false });
  };
  window.addEventListener("blur", () => release());
  window.addEventListener("keydown", press, true);
  window.addEventListener("keyup", release, true);
  window.addEventListener("mousedown", press, true);
  window.addEventListener("mouseup", release, true);
  for (const event of ["contextmenu", "auxclick"] as const) window.addEventListener(event, e => {
    if (enabled() && matchesVoiceShortcut(e, voiceBinding())) e.preventDefault();
  }, true);
  window.addEventListener("pi-desktop:voice-settings", () => {
    if (!enabled()) {
      native = false;
      held = "";
      if (active?.view.phase === "recording") void finish(active);
    }
  });
  window.addEventListener("pagehide", discard);
}
