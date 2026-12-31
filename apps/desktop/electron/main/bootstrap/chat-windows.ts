import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserWindow, WebContents } from "electron";
import { CHAT_WINDOW_OWNER } from "../../shared/chat-window";
import { sendToLiveRenderer } from "../renderer-send";
import { emptyWorkPanelReservationState, type WindowBounds } from "../work-panel-window";
import type { WindowMenuRendererReadyGate } from "./window";

export class ChatWindowState {
  workspace?: { path: string | null; projectKey?: string };
  pluginSession: { sessionId: string; projectPath: string | null } | null = null;
  pluginRevision = 0;
  warmingSessionId: string | null = null;
  initialSessionId?: string;
  mainWindow: BrowserWindow | null = null;
  menuRendererReadyGate: WindowMenuRendererReadyGate | null = null;
  notificationViewingSessionId: string | null = null;
  requestedWorkPanelReservation = 0;
  workPanelReservation = emptyWorkPanelReservationState();
  workPanelDisplayKey: string | null = null;
  workPanelBaseBounds: WindowBounds | null = null;
  workPanelLastAppliedBounds: WindowBounds | null = null;
  expectedWorkPanelBounds: WindowBounds | null = null;
  workPanelUserMovePending = false;
  workPanelNativeResizeActive = false;
  workPanelChatResizeTimer: NodeJS.Timeout | null = null;
  workPanelChatResizeActive = false;
  setWorkPanelChatWidthForWindow: ((width: number) => number) | null = null;
}

// 仅登记应用聊天窗口；插件、悬浮层和预览页不能成为桌面 IPC 的接收端。
const windows = new Map<BrowserWindow, ChatWindowState>();
const caller = new AsyncLocalStorage<number>();
let owner: BrowserWindow | undefined;
export function registerChatWindow(window: BrowserWindow, state: ChatWindowState) {
  const activate = () => {
    windows.delete(window);
    windows.set(window, state);
  };
  activate();
  window.on("focus", activate);
  owner ??= window;
  window.webContents.on("did-finish-load", () => {
    if (owner === window) sendToLiveRenderer(window, CHAT_WINDOW_OWNER, true);
  });
  window.once("closed", () => {
    windows.delete(window);
    if (owner !== window) return;
    owner = getActiveChatWindow() ?? undefined;
    if (owner) sendToLiveRenderer(owner, CHAT_WINDOW_OWNER, true);
  });
}

export function chatWindows() { return windows.keys(); }
export function isChatWindow(window: BrowserWindow) { return windows.has(window); }
export function getActiveChatWindow(): BrowserWindow | null {
  let active: BrowserWindow | null = null;
  for (const window of windows.keys()) {
    if (window.isDestroyed()) continue;
    if (window.isFocused()) return window;
    active = window;
  }
  return active;
}

export function chatWindowState(window: BrowserWindow | null = getActiveChatWindow()) {
  return window ? windows.get(window) : undefined;
}

export function windowViewingSession(sessionId: string) {
  const active = getActiveChatWindow();
  if (chatWindowState(active)?.notificationViewingSessionId === sessionId) return active;
  for (const [window, state] of windows) {
    if (state.notificationViewingSessionId === sessionId && !window.isDestroyed()) return window;
  }
  return null;
}

// 请求的异步调用链只保留 ID，不延长已关闭窗口的生命期。
export function withChatWindow<T>(sender: WebContents, run: () => T): T {
  return caller.run(sender.id, run);
}

export function invokingChatWindow() {
  const id = caller.getStore();
  if (id === undefined) return;
  for (const window of windows.keys()) {
    if (!window.isDestroyed() && window.webContents.id === id) return window;
  }
}
