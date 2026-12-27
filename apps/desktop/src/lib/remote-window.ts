import type { RemotePanelRequest } from "../components/remote/RemotePanels";

type Detached = { kind: "panel"; request: RemotePanelRequest } | { kind: "browser"; sessionId: string; tabId: string };
const targetKey = "pi.remote.window";
export const detachedTokenKey = "pi.remote.window.token";

export function detachedTarget(): Detached | undefined {
  if (new URLSearchParams(location.search).get("surface") !== "remote-window") return;
  const value = sessionStorage.getItem(targetKey);
  if (!value) throw new Error("请从远控页面重新打开窗口 / Reopen from the remote page");
  return JSON.parse(value);
}

// 只在点击事件内同步开窗。启动参数和当前登录态留在新窗口的同源会话存储，不进入链接或历史。
export function detachRemoteWindow(mode: "popup" | "tab", target: Detached) {
  const child = window.open("", "_blank", mode === "popup" ? "popup,width=1080,height=760,resizable=yes" : "");
  if (!child) {
    window.alert(document.documentElement.lang.startsWith("zh") || navigator.language.startsWith("zh")
      ? "浏览器拦截了新窗口，请允许此站点弹窗。" : "Allow pop-ups for this site to open the window.");
    return;
  }
  try {
    const url = new URL(location.href);
    url.searchParams.delete("parentOrigin");
    url.searchParams.set("surface", "remote-window");
    url.hash = "";
    child.sessionStorage.setItem(targetKey, JSON.stringify(target));
    transferLogin(child);
    child.opener = null;
    child.location.replace(url.href);
  } catch (error) {
    child.close();
    throw error;
  }
}

let transferLogin: (child: Window) => void;
export function setRemoteWindowLogin(origin: string, getToken: () => string) {
  transferLogin = child => child.sessionStorage.setItem(`${detachedTokenKey}:${origin}`, getToken());
}
