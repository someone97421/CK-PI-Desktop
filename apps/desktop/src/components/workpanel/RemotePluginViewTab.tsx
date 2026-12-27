import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { shouldReopenPluginView } from "../../lib/plugin-view-open-request";
import { IconPlug } from "../icons";
import { Button } from "../ui";
import { WorkTabEmpty } from "./WorkTabEmpty";
import { browserPluginTab, type WorkPanelTab } from "../../lib/work-panel-tabs";
import { useAppStore } from "../../stores/app-store";

type Props = { pluginId: string; viewId: string; title: string; icon?: string; sessionId?: string; openTarget?: Pick<WorkPanelTab, "id" | "location" | "openRequest">; blocked?: boolean };
type PanelEvent = { event: string; payload: unknown };

type PanelOptions = { title?: string; width?: number; height?: number; resizable?: boolean };
type FrameProps = Props & {
  triggerId?: string;
  payload?: string;
  onOpened?: (options: PanelOptions) => void;
  onClose?: () => void;
  onActivate?: () => void;
  onDelivered?: (tabId: string, requestId: string) => void;
};

export function RemotePluginViewTab(props: Props) {
  const { sessionId } = props;
  return <RemotePluginFrame {...props} onDelivered={(tabId, requestId) => {
    if (sessionId) useAppStore.getState().acknowledgePluginViewOpen(sessionId, tabId, requestId);
  }} />;
}

export function RemotePluginFrame(props: FrameProps) {
  const { pluginId, viewId, title, icon, sessionId, openTarget, blocked, triggerId, payload } = props;
  const { t } = useTranslation();
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState<string>();
  const [generation, reload] = useState(0);
  const ready = useRef(false);
  const delivered = useRef<Props["openTarget"]>(undefined);
  const post = useCallback((item: PanelEvent) => frame.current?.contentWindow?.postMessage({ type: "pi-plugin-view:event", ...item }, "*"), []);
  const deliverTarget = useCallback(() => {
    const target = latest.current.openTarget;
    if (!ready.current || !target?.location || target.openRequest?.handled) return;
    const requestId = target.openRequest?.id;
    const alreadyDelivered = requestId ? delivered.current?.openRequest?.id === requestId : delivered.current?.location === target.location;
    if (!alreadyDelivered) {
      post({ event: "view:open", payload: { path: target.location, ...(requestId ? { requestId } : {}) } });
      delivered.current = target;
    }
    if (requestId) latest.current.onDelivered?.(target.id, requestId);
  }, [post]);

  useEffect(() => {
    const bridge = window.__piDesktopPluginViews;
    let disposed = false;
    const onHide = (event: PageTransitionEvent) => { if (!event.persisted) release(); };
    let lease: string | undefined;
    let timeout: number | undefined;
    const queued: PanelEvent[] = [];
    ready.current = false;
    setSrc(undefined);
    setError(undefined);
    const release = () => {
      if (lease) void bridge?.close(lease).catch(() => undefined);
      lease = undefined;
    };
    const handleReady = (message: MessageEvent) => {
      const child = frame.current?.contentWindow;
      if (!child || message.source !== child || message.origin !== "null") return;
      if (message.data?.type === "pi-plugin-view:close") return latest.current.onClose?.();
      if (message.data?.type === "pi-plugin-view:open") return latest.current.onActivate?.();
      if (message.data?.type === "pi-plugin-view:file-lines" && pluginId === "pi.file-manager" && viewId === "manager" && sessionId) {
        bridge?.addFileLines(sessionId, message.data.reference);
        return;
      }
      if (message.data?.type === "pi-plugin-view:terminal-link" && pluginId === "cc.fee.pi-terminal" && viewId === "terminal" && sessionId) {
        const { url } = message.data;
        const state = useAppStore.getState();
        if (state.activeSessionId === sessionId && typeof url === "string" && /^https?:\/\//i.test(url)) {
          state.openWorkPanelTabForSession(sessionId, browserPluginTab(url));
        }
        return;
      }
      if (message.data?.type === "pi-plugin-view:file-action" && pluginId === "pi.file-manager" && viewId === "manager" && sessionId) {
        const { channel, payload } = message.data;
        const port = message.ports[0];
        if (!port) return;
        if (!bridge || !lease || (channel !== "fm.composerFile" && channel !== "fs.openInBrowser")) {
          port.postMessage({ error: "文件管理器连接已失效，请重新打开" });
          port.close();
          return;
        }
        void bridge.fileAction(lease, sessionId, channel, payload).then(path => {
          const state = useAppStore.getState();
          if (!disposed && channel === "fs.openInBrowser" && state.activeSessionId === sessionId) {
            state.openWorkPanelTabForSession(sessionId, browserPluginTab(path));
          }
          port.postMessage({ ok: true });
        }).catch(error => port.postMessage({ error: error.message })).finally(() => port.close());
        return;
      }
      if (message.data?.type !== "pi-plugin-view:ready") return;
      window.clearTimeout(timeout);
      ready.current = true;
      for (const item of queued.splice(0)) post(item);
      deliverTarget();
    };
    window.addEventListener("message", handleReady);
    window.addEventListener("pagehide", onHide);
    const unsubscribe = window.piDesktop?.on(IPC.event.remotePluginViewEvent, (value) => {
      const item = value as PanelEvent & { pluginId: string; sessionId?: string; viewId?: string };
      if (!item || item.pluginId !== pluginId || (item.sessionId && item.sessionId !== sessionId) || (item.viewId && item.viewId !== viewId)) return;
      const event = { event: item.event, payload: item.payload };
      if (ready.current) post(event);
      else queued.push(event);
    });
    const retry = () => reload(value => value + 1);
    const changed = api.onPluginChanged(change => {
      if (shouldReopenPluginView(pluginId, change)) retry();
    });
    window.addEventListener("pi-desktop:remote-reconnected", retry);
    if (bridge) {
      const input = { pluginId, viewId, sessionId, triggerId, payload };
      void bridge.open(input).then(handle => {
        lease = handle.id;
        if (disposed) { release(); return; }
        const entry = new URL(handle.url);
        if (latest.current.onOpened) {
          const { title, width, height, resizable }: typeof handle & PanelOptions = handle;
          latest.current.onOpened({ title, width, height, resizable });
        }
        const target = latest.current.openTarget;
        delivered.current = target;
        if (target?.location && !target.openRequest?.handled) {
          entry.searchParams.set("piViewOpen", target.location);
          if (target.openRequest) entry.searchParams.set("piViewOpenRequestId", target.openRequest.id);
        }
        setSrc(entry.href);
        timeout = window.setTimeout(() => { release(); setError(""); setSrc(undefined); }, 30_000);
      }).catch(reason => {
        release();
        if (!disposed) setError(reason instanceof Error ? reason.message : String(reason));
      });
    } else setError("");
    return () => {
      disposed = true;
      ready.current = false;
      window.clearTimeout(timeout);
      window.removeEventListener("message", handleReady);
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pi-desktop:remote-reconnected", retry);
      unsubscribe?.(); changed(); release();
    };
  }, [pluginId, viewId, sessionId, triggerId, payload, generation, deliverTarget, post]);

  useEffect(deliverTarget, [deliverTarget, openTarget?.location, openTarget?.openRequest?.id]);

  return <div className="work-plugin-view" aria-busy={!src && error === undefined}>
    {error !== undefined ? <WorkTabEmpty icon={pluginViewIcon(icon) ?? IconPlug} title={title}>
      <Button size="sm" variant="ghost" title={error || t("panel.pluginView.failed")} onClick={() => reload(value => value + 1)}>{t("updates.retry")}</Button>
    </WorkTabEmpty> : src ? <iframe ref={frame} className="work-plugin-view-frame" src={src} title={title}
      onFocus={props.onActivate} sandbox="allow-scripts allow-forms allow-downloads" referrerPolicy="no-referrer" inert={blocked} /> : null}
  </div>;
}
