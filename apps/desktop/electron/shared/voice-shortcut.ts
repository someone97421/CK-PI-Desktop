export type VoiceBinding = { code: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean };

export const defaultVoiceBinding: VoiceBinding = {
  code: "AltRight", ctrl: false, alt: false, shift: false, meta: false,
};

export function voiceBindingFromEvent(event: KeyboardEvent | MouseEvent): VoiceBinding | null {
  const code = "code" in event ? event.code : event.button >= 1 && event.button <= 4 ? `Mouse${event.button}` : "";
  if (!code || code === "Unidentified") return null;
  return {
    code,
    ctrl: event.ctrlKey && code !== "ControlLeft" && code !== "ControlRight",
    alt: event.altKey && code !== "AltLeft" && code !== "AltRight",
    shift: event.shiftKey && code !== "ShiftLeft" && code !== "ShiftRight",
    meta: event.metaKey && code !== "MetaLeft" && code !== "MetaRight",
  };
}

export function matchesVoiceShortcut(event: KeyboardEvent | MouseEvent, binding: VoiceBinding): boolean {
  const key = voiceBindingFromEvent(event);
  return key !== null && key.code === binding.code && key.ctrl === binding.ctrl && key.alt === binding.alt
    && key.shift === binding.shift && key.meta === binding.meta;
}

export function voiceControl(binding?: VoiceBinding) {
  if (!binding || binding.ctrl || binding.alt || binding.shift || binding.meta) return;
  return binding.code === "Enter" ? "send" : binding.code === "Escape" ? "cancel" : undefined;
}

export function isVoiceModifier(key: string, binding: VoiceBinding): boolean {
  return (key === "Control" && binding.ctrl) || (key === "Shift" && binding.shift)
    || (key === "Alt" && binding.alt) || (key === "Meta" && binding.meta);
}

const labels: Record<string, string> = {
  ControlLeft: "Left Ctrl", ControlRight: "Right Ctrl", AltLeft: "Left Alt", AltRight: "Right Alt",
  ShiftLeft: "Left Shift", ShiftRight: "Right Shift", MetaLeft: "Left Meta", MetaRight: "Right Meta",
  Mouse1: "Mouse Middle", Mouse2: "Mouse Right", Mouse3: "Mouse Back", Mouse4: "Mouse Forward",
};

export function voiceShortcutLabel(binding: VoiceBinding): string {
  const key = labels[binding.code] ?? binding.code.replace(/^(Key|Digit)([A-Z0-9])$/, "$2");
  return [binding.ctrl && "Ctrl", binding.alt && "Alt", binding.shift && "Shift", binding.meta && "Meta", key]
    .filter(Boolean).join(" + ");
}
