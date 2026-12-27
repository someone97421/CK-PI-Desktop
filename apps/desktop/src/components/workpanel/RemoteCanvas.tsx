import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IPC, type PluginReferenceOffer } from "@pi-desktop/shared";
import { composerDraftBridge } from "../../features/chat/composer/plugins/draft-bridge";
import { api } from "../../lib/api";
import { shouldReopenPluginView } from "../../lib/plugin-view-open-request";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { useAppStore } from "../../stores/app-store";
import { IconPlug } from "../icons";
import { Button } from "../ui";
import type { RemotePluginViewTab } from "./RemotePluginViewTab";
import { WorkTabEmpty } from "./WorkTabEmpty";
import html from "../../../../../plugins/canvas-bridge/panel/index.html?raw";
import css from "../../../../../plugins/canvas-bridge/panel/panel.css?raw";
import embed from "../../../../../plugins/canvas-bridge/panel/embed.js?raw";
import panel from "../../../../../plugins/canvas-bridge/panel/panel.js?raw";

// 只有随渲染器编译的面板拥有同源访问权。租约、会话和定位信息不写入文档。
const srcDoc = html.replace(/<link rel="stylesheet"[^>]*>|<script defer[^>]*><\/script>/g, "");
type Props = Parameters<typeof RemotePluginViewTab>[0];
type Shot = { data: string; mimeType: "image/png"; width: number; height: number };
type CanvasEvent = { pluginId: string; viewId: string; sessionId: string; event: string;
  payload: { canvasId: string; path?: string; requestId?: string } };
type Mount = { load: (frame: HTMLIFrameElement) => void };

export function RemoteCanvas({ pluginId, viewId, sessionId, title, icon, blocked, openTarget }: Props) {
  const { t } = useTranslation();
  const [generation, reload] = useState(0);
  const [mount, setMount] = useState<Mount>();
  const [error, setError] = useState<string>();
  const deliver = useRef<((target: Props["openTarget"]) => void) | undefined>(undefined);
  const latest = useRef(openTarget);
  latest.current = openTarget;

  useLayoutEffect(() => {
    const views = window.__piDesktopPluginViews;
    setMount(undefined);
    setError(undefined);
    if (!views || !sessionId) { setError(""); return; }
    let disposed = false;
    let lease: string | undefined;
    let closePanel: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    const release = () => {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      deliver.current = undefined;
      closePanel?.();
      if (lease) void views.close(lease).catch(() => undefined);
    };
    const fail = (reason: unknown) => {
      if (disposed) return;
      release();
      setError(reason instanceof Error ? reason.message : String(reason));
    };
    const retry = () => reload(value => value + 1);
    const hide = (event: PageTransitionEvent) => { if (!event.persisted) release(); };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pi-desktop:remote-reconnected", retry);
    const changed = api.onPluginChanged(change => { if (shouldReopenPluginView(pluginId, change)) retry(); });

    void views.open({ pluginId, viewId, sessionId }).then(handle => {
      if (disposed) { void views.close(handle.id).catch(() => undefined); return; }
      lease = handle.id;
      if (!handle.canvasId) throw new Error("主机未返回画布标识");
      const invoke = async (channel: string, payload: unknown) => {
        if (disposed) throw new Error("画布已关闭");
        const result = await views.canvasInvoke(handle.id, channel, payload);
        if (disposed) throw new Error("画布已关闭");
        return result;
      };
      const insert = (references: PluginReferenceOffer["references"]) => {
        const state = useAppStore.getState();
        if (disposed || state.page !== "chat" || state.selectingSessionId || state.activeSessionId !== sessionId) throw new Error("会话已切换");
        const result = composerDraftBridge.insertReferences({ sessionId, pluginId, references,
          requestId: crypto.randomUUID(), expiresAt: Date.now() + 10000 });
        if (!result?.inserted) throw new Error("当前输入框无法插入引用");
        return result;
      };
      let open: ((payload: { path: string }) => void) | undefined;
      let capture: (() => Promise<Shot>) | undefined;
      const queued: string[] = [];
      unsubscribe = window.piDesktop?.on(IPC.event.remotePluginViewEvent, value => {
        const item = value as CanvasEvent;
        if (item?.pluginId !== pluginId || item.viewId !== viewId || item.sessionId !== sessionId ||
            item.payload?.canvasId !== handle.canvasId) return;
        const { path, requestId } = item.payload;
        if (item.event === "view:open" && path) {
          if (open) open({ path }); else queued.push(path);
        } else if (item.event === "canvas:capture" && requestId) {
          const shot = capture ? capture() : Promise.reject(new Error("画布尚未连接"));
          void shot.then(shot => ({ requestId, shot }), error => ({ requestId, error: error.message }))
            .then(result => invoke("canvas.captureResult", result))
            .catch(error => { if (!disposed) console.warn("画布截图回传失败", error); });
        }
      });
      setMount({ load(frame) {
        const doc = frame.contentDocument;
        if (disposed || !doc || doc.URL !== "about:srcdoc" || !frame.contentWindow) return;
        closePanel?.();
        const bridge = {
          remoteOrigin: location.origin,
          query: { piSessionId: sessionId },
          on(_event: "view:open", listener: typeof open) { open = listener; },
          bindCanvas(take: () => Promise<Shot>, close: () => void) { capture = take; closePanel = close; },
          async invoke(channel: string, payload: unknown) {
            const result = await invoke(channel, payload);
            if (channel !== "canvas.reference") return result;
            const { references } = result as { references: { label: string; send: string }[] };
            return insert(references.map(({ label, send }) => ({ label, send })));
          },
          async insertScreenshot(shot: Shot) {
            const data = Uint8Array.from(atob(shot.data), char => char.charCodeAt(0)).buffer;
            const { files } = await api.pasteFiles(sessionId, [{ name: "画布截图.png", mimeType: shot.mimeType, data }]);
            insert(files.map(file => ({ file })));
          },
        };
        Object.assign(frame.contentWindow, { pluginBridge: bridge });
        const style = doc.createElement("style");
        style.textContent = css;
        doc.head.append(style);
        for (const source of [embed, panel]) {
          const script = doc.createElement("script");
          script.textContent = source;
          doc.body.append(script);
        }
        if (!open || !capture) return fail(new Error("画布面板初始化失败"));
        for (const path of queued.splice(0)) open({ path });
        let delivered: Props["openTarget"];
        deliver.current = target => {
          if (!target?.location || target.openRequest?.handled) return;
          const id = target.openRequest?.id;
          if (id ? delivered?.openRequest?.id === id : delivered?.location === target.location) return;
          open?.({ path: target.location });
          delivered = target;
          if (id) useAppStore.getState().acknowledgePluginViewOpen(sessionId, target.id, id);
        };
        deliver.current(latest.current);
      } });
    }).catch(fail);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pi-desktop:remote-reconnected", retry);
      changed();
      release();
    };
  }, [pluginId, viewId, sessionId, generation]);

  useLayoutEffect(() => { deliver.current?.(openTarget); }, [openTarget]);
  return <div className="work-plugin-view" aria-busy={!mount && error === undefined}>
    {error !== undefined ? <WorkTabEmpty icon={pluginViewIcon(icon) ?? IconPlug} title={title}>
      <Button size="sm" variant="ghost" title={error || t("panel.pluginView.failed")} onClick={() => reload(value => value + 1)}>{t("updates.retry")}</Button>
    </WorkTabEmpty> : mount ? <iframe className="work-plugin-view-frame" srcDoc={srcDoc} title={title}
      onLoad={event => mount.load(event.currentTarget)} referrerPolicy="no-referrer" inert={blocked} /> : null}
  </div>;
}
