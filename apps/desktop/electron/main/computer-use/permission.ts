import { shell, systemPreferences } from "electron";
import { needsAccessibilityRequest, type ComputerCapabilities } from "@pi-desktop/shared";

/** Fixed OS pane only; neither renderer nor model can supply an external URL. */
export const ACCESSIBILITY_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/** The app and its Rust child can have different TCC identities. Do not conflate them. */
export function applicationAccessibility(
  capabilities: ComputerCapabilities,
  prompt = false,
): ComputerCapabilities {
  if (capabilities.platform !== "darwin" || capabilities.backend !== "macos-ax") return capabilities;
  const granted = systemPreferences.isTrustedAccessibilityClient(false)
    || (prompt && systemPreferences.isTrustedAccessibilityClient(true));
  // AX 只回答当前进程是否受信任，无法区分未申请、拒绝和更新后旧授权失效。
  return { ...capabilities, applicationAccessibility: granted ? "granted" : "denied" };
}

/** TCC may not show another prompt, so expose the switch in System Settings. */
export async function openAccessibilitySettings(
  capabilities: ComputerCapabilities,
  openExternal: (url: string) => Promise<void> = (url) => shell.openExternal(url),
): Promise<boolean> {
  if (!needsAccessibilityRequest(capabilities)) return false;
  await openExternal(ACCESSIBILITY_SETTINGS_URL);
  return true;
}
