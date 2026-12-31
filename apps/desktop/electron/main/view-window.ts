import type { BrowserWindow } from "electron";
import { getActiveChatWindow, invokingChatWindow, isChatWindow, withChatWindow } from "./bootstrap/chat-windows";

// 插件页面走独立的 panel IPC；隐藏或浮动后依然属于创建它的聊天窗口。
const owners = new Map<number, BrowserWindow>();

export function bindViewWindow(senderId: number, window: BrowserWindow): void {
  owners.set(senderId, window);
}

export function releaseViewWindow(senderId: number): void {
  owners.delete(senderId);
}

export function withViewWindow<T>(window: BrowserWindow | null, run: () => T): T | undefined {
  if (window?.isDestroyed()) return;
  return window && isChatWindow(window) ? withChatWindow(window.webContents, run) : run();
}

export function withViewSender<T>(senderId: number, run: () => T): T | undefined {
  return withViewWindow(owners.get(senderId) ?? null, run);
}

export function currentViewWindow(): BrowserWindow | null {
  return invokingChatWindow() ?? getActiveChatWindow();
}
