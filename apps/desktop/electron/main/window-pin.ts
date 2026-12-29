import type { BrowserWindow } from "electron";

// 按窗口记录手动置顶，不能把 macOS 窗口恢复时的临时浮层当成用户选择。
const pinned = new WeakSet<BrowserWindow>();

export function isWindowPinned(window: BrowserWindow): boolean {
  return pinned.has(window);
}

export function toggleWindowPin(window: BrowserWindow): void {
  window.setAlwaysOnTop(!isWindowPinned(window));
  if (window.isAlwaysOnTop()) pinned.add(window);
  else pinned.delete(window);
}
