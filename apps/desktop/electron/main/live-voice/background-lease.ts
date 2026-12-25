import type { BrowserWindow, WebContents } from "electron";

// 实时通话和消息录音可同时占用主窗口，只在最后一个使用者离开时恢复原值。
const leases = new WeakMap<WebContents, { previous: boolean; count: number }>();

export function acquireBackgroundLease(window: BrowserWindow | null): () => void {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    throw Object.assign(new Error("Live Voice owner window is unavailable"), { errorCode: "LIVE_INVALID_OWNER" });
  }
  const contents = window.webContents;
  let lease = leases.get(contents);
  if (!lease) {
    lease = { previous: contents.getBackgroundThrottling(), count: 0 };
    contents.setBackgroundThrottling(false);
    leases.set(contents, lease);
  }
  lease.count++;
  return () => {
    if (!lease) return;
    const current = lease;
    lease = undefined;
    if (--current.count > 0) return;
    leases.delete(contents);
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(current.previous);
  };
}
