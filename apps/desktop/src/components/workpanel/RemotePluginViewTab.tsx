import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { shouldReopenPluginView } from "../../lib/plugin-view-open-request";
import { IconPlug } from "../icons";
import { Button } from "../ui";
import { WorkTabEmpty } from "./WorkTabEmpty";
import type { WorkPanelTab } from "../../lib/work-panel-tabs";
import { useAppStore } from "../../stores/app-store";

type Props = { pluginId: string; viewId: string; title: string; icon?: string; sessionId?: string; openTarget?: Pick<WorkPanelTab, "id" | "location" | "openRequest">; blocked?: boolean };
type PanelEvent = { event: string; payload: unknown };

export function RemotePluginViewTab({ pluginId, viewId, title, icon, sessionId, openTarget, blocked }: Props) {
  const { t } = useTranslation();
  const frame = useRef<HTMLIFrameElement>(null);
  const targetRef = useRef(openTarget);
  targetRef.current = openTarget;
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState<string>();
  const [generation, reload] = useState(0);
  const ready = useRef(false);
  const delivered = useRef<Props["openTarget"]>(undefined);
  const post = useCallback((item: PanelEvent) => frame.current?.contentWindow?.postMessage({ type: "pi-plugin-view:event", ...item }, "*"), []);
  const deliverTarget = useCallback(() => {
    const target = targetRef.current;
    if (!ready.current || !target?.location || target.openRequest?.handled) return;
    const requestId = target.openRequest?.id;
    const alreadyDelivered = requestId ? delivered.current?.openRequest?.id === requestId : delivered.current?.location === target.location;
    if (!alreadyDelivered) {
      post({ event: "view:open", payload: { path: target.location, ...(requestId ? { requestId } : {}) } });
      delivered.current = target;
    }
    if (sessionId && requestId) useAppStore.getState().acknowledgePluginViewOpen(sessionId, target.id, requestId);
  }, [post, sessionId]);

  useEffect(() => {
    const bridge = window.__piDesktopPluginViews;
    let disposed = false;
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
      if (message.data?.type === "pi-plugin-view:file-lines" && pluginId === "pi.file-manager" && viewId === "manager" && sessionId) {
        bridge?.addFileLines(sessionId, message.data.reference);
        return;
      }
      if (message.data?.type !== "pi-plugin-view:ready") return;
      window.clearTimeout(timeout);
      ready.current = true;
      for (const item of queued.splice(0)) post(item);
      deliverTarget();
    };
    window.addEventListener("message", handleReady);
    const unsubscribe = window.piDesktop?.on(IPC.event.remotePluginViewEvent, (value) => {
      const item = value as PanelEvent & { pluginId: string; sessionId?: string; viewId?: string };
      if (!item || item.pluginId !== pluginId || (item.sessionId && item.sessionId !== sessionId) || (item.viewId && item.viewId !== viewId)) return;
      if (ready.current) post({ event: item.event, payload: item.payload });
      else queued.push({ event: item.event, payload: item.payload });
    });
    const retry = () => reload(value => value + 1);
    const changed = api.onPluginChanged(change => {
      if (shouldReopenPluginView(pluginId, change)) retry();
    });
    window.addEventListener("pi-desktop:remote-reconnected", retry);
    if (bridge) {
      void bridge.open({ pluginId, viewId, sessionId }).then(handle => {
        lease = handle.id;
        if (disposed) { release(); return; }
        const entry = new URL(handle.url);
        const target = targetRef.current;
        delivered.current = target;
        if (target?.location && !target.openRequest?.handled) {
          entry.searchParams.set("piViewOpen", target.location);
          if (target.openRequest) entry.searchParams.set("piViewOpenRequestId", target.openRequest.id);
        }
        setSrc(entry.href);
        timeout = window.setTimeout(() => { release(); setError(""); setSrc(undefined); }, 30_000);
      }).catch(reason => { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)); });
    } else setError("");
    return () => {
      disposed = true;
      ready.current = false;
      window.clearTimeout(timeout);
      window.removeEventListener("message", handleReady);
      window.removeEventListener("pi-desktop:remote-reconnected", retry);
      unsubscribe?.(); changed(); release();
    };
  }, [pluginId, viewId, sessionId, generation, deliverTarget, post]);

  useEffect(deliverTarget, [deliverTarget, openTarget?.location, openTarget?.openRequest?.id]);

  return <div className="work-plugin-view" aria-busy={!src && error === undefined}>
    {error !== undefined ? <WorkTabEmpty icon={pluginViewIcon(icon) ?? IconPlug} title={title}>
      <Button size="sm" variant="ghost" title={error || t("panel.pluginView.failed")} onClick={() => reload(value => value + 1)}>{t("updates.retry")}</Button>
    </WorkTabEmpty> : src ? <iframe ref={frame} className="work-plugin-view-frame" src={src} title={title}
      sandbox="allow-scripts allow-forms allow-downloads" referrerPolicy="no-referrer" inert={blocked} /> : null}
  </div>;
}
