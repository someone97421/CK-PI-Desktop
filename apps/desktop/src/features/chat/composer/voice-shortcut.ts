const rightAltKey = "pi.desktop.voiceRecordRightAlt";

export function rightAltRecordingEnabled(): boolean {
  try {
    return localStorage.getItem(rightAltKey) === "true";
  } catch {
    // 存储不可用时不接管按键。
    return false;
  }
}

export function setRightAltRecording(enabled: boolean) {
  localStorage.setItem(rightAltKey, String(enabled));
}
