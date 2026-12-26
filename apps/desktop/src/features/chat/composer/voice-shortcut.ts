import { defaultVoiceBinding, voiceBindingFromEvent, type VoiceBinding } from "../../../../electron/shared/voice-shortcut";

// 沿用原开关，保留用户明确关闭的选择。
const enabledKey = "pi.desktop.voiceRecordRightAlt";
const bindingKey = "pi.desktop.voiceRecordBinding";
const globalKey = "pi.desktop.voiceRecordGlobal";

export function voiceBinding(): VoiceBinding {
  try {
    const value = JSON.parse(localStorage.getItem(bindingKey) ?? "null");
    if (typeof value?.code === "string" && value.code && typeof value.ctrl === "boolean"
      && typeof value.alt === "boolean" && typeof value.shift === "boolean" && typeof value.meta === "boolean") return value;
  } catch { /* 存储不可用或格式损坏时使用默认键位。 */ }
  return defaultVoiceBinding;
}

export function voiceShortcutEnabled(): boolean {
  try { return localStorage.getItem(enabledKey) !== "false"; } catch { return true; }
}

export function globalVoiceShortcutEnabled(): boolean {
  try { return localStorage.getItem(globalKey) === "true"; } catch { return false; }
}

export function setVoiceBinding(binding: VoiceBinding) {
  localStorage.setItem(bindingKey, JSON.stringify(binding));
}

export function setVoiceShortcutEnabled(enabled: boolean) {
  localStorage.setItem(enabledKey, String(enabled));
}

export function setGlobalVoiceShortcutEnabled(enabled: boolean) {
  localStorage.setItem(globalKey, String(enabled));
}

let capturing = false;
export function voiceShortcutCapturing(): boolean { return capturing; }

export function captureVoiceShortcut(finish: (binding: VoiceBinding | null) => void) {
  capturing = true;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let pending: VoiceBinding | null = null;
  let timer: number | undefined;
  function block(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function down(event: KeyboardEvent | MouseEvent) {
    if ("button" in event && event.button === 0) return;
    block(event);
    if ("repeat" in event && event.repeat) return;
    pending = voiceBindingFromEvent(event);
  }
  function up(event: KeyboardEvent | MouseEvent) {
    if ("button" in event && event.button === 0) return;
    block(event);
    if (!pending) return;
    // macOS 按住 Command 时可能只派发 Command 的抬起事件。
    const metaRelease = pending.meta && "code" in event && event.key === "Meta" && !pending.code.startsWith("Mouse");
    if (!metaRelease && voiceBindingFromEvent(event)?.code !== pending.code) return;
    // 鼠标抬起后同一轮还会派发 auxclick 或 contextmenu。
    if ("button" in event) timer = window.setTimeout(() => finish(pending), 0);
    else finish(pending);
  }
  function pointer(event: PointerEvent) {
    if (event.button !== 0) event.stopImmediatePropagation();
  }
  window.addEventListener("keydown", down, options);
  window.addEventListener("keyup", up, options);
  window.addEventListener("mousedown", down, options);
  window.addEventListener("mouseup", up, options);
  window.addEventListener("pointerdown", pointer, options);
  window.addEventListener("pointerup", pointer, options);
  window.addEventListener("auxclick", block, options);
  window.addEventListener("contextmenu", block, options);
  window.addEventListener("blur", () => finish(null), options);
  return () => {
    controller.abort();
    window.clearTimeout(timer);
    capturing = false;
  };
}
