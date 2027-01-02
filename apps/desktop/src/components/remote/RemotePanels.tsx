import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { IconBrowser, IconChevronLeft, IconClose, IconExternal, IconPanelMaximize, IconPanelRestore, IconPin } from "../icons";
import { RemotePluginFrame } from "../workpanel/RemotePluginViewTab";
import "./remote-panels.css";

export type RemotePanelRequest = { pluginId: string; sessionId?: string; triggerId?: string; payload?: string };
type Props = { standalone?: RemotePanelRequest; onDetach?: (mode: "popup" | "tab", request: RemotePanelRequest) => void };
type Panel = { id: number; request: RemotePanelRequest; pinned: boolean };
type Rect = { left: number; top: number; width: number; height: number };

function viewport() {
  return { width: window.innerWidth, height: window.innerHeight, mobile: window.matchMedia("(max-width: 720px), (pointer: coarse) and (max-height: 520px)").matches };
}

function fit(rect: Rect, screen: ReturnType<typeof viewport>): Rect {
  const width = Math.min(screen.width, Math.max(320, rect.width));
  const height = Math.min(screen.height, Math.max(180, rect.height));
  return { width, height, left: Math.max(0, Math.min(rect.left, screen.width - width)), top: Math.max(0, Math.min(rect.top, screen.height - height)) };
}

export function RemotePanels({ standalone, onDetach }: Props) {
  const [screen, setScreen] = useState(viewport);
  const [stack, setStack] = useState<Panel[]>([]);
  const sequence = useRef(0);
  const active = stack[stack.length - 1];
  const close = (id: number) => setStack(items => items.filter(item => item.id !== id));
  const raise = (id: number, togglePin = false) => setStack(items => {
    const panel = items.find(item => item.id === id);
    if (!panel || (!togglePin && items[items.length - 1] === panel)) return items;
    return [...items.filter(item => item !== panel), togglePin ? { ...panel, pinned: !panel.pinned } : panel];
  });

  useEffect(() => {
    const dismiss = (event: Event) => {
      const pluginId = (event as CustomEvent<string>).detail;
      if (standalone?.pluginId === pluginId) window.close();
      else setStack(items => items.filter(item => item.request.pluginId !== pluginId));
    };
    window.addEventListener("pi-desktop:close-remote-panel", dismiss);
    return () => window.removeEventListener("pi-desktop:close-remote-panel", dismiss);
  }, [standalone]);

  useEffect(() => {
    if (standalone) return;
    const resize = () => setScreen(viewport());
    const open = (event: Event) => {
      const request = (event as CustomEvent<RemotePanelRequest>).detail;
      if (!request?.pluginId) return;
      const id = ++sequence.current;
      setStack(items => {
        const existing = items.find(item => item.request.pluginId === request.pluginId && item.request.sessionId === request.sessionId);
        if (!existing) return [...items, { id, request, pinned: false }];
        return [...items.filter(item => item !== existing), { ...existing, request }];
      });
    };
    window.addEventListener("resize", resize);
    window.addEventListener("pi-desktop:open-remote-panel", open);
    return () => {
      window.removeEventListener("resize", resize);
      window.removeEventListener("pi-desktop:open-remote-panel", open);
    };
  }, [standalone]);

  // 手机只占用一个返回记录，不把启动参数写进历史。
  const mobileId = !standalone && screen.mobile ? active?.id : undefined;
  const ownsHistory = useRef(false);
  useEffect(() => {
    if (!mobileId) {
      if (ownsHistory.current && history.state?.piRemotePanel) history.back();
      ownsHistory.current = false;
      return;
    }
    if (!ownsHistory.current) {
      history.pushState({ ...history.state, piRemotePanel: true }, "");
      ownsHistory.current = true;
    }
    const back = () => { ownsHistory.current = false; close(mobileId); };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [mobileId]);

  if (standalone) return <div className="remote-panel is-full">
    <RemotePluginFrame {...standalone} viewId="@panel" title={standalone.pluginId} onClose={() => window.close()}
      onActivate={() => window.focus()} onOpened={({ title }) => { document.title = title || standalone.pluginId; }} />
  </div>;
  if (!active) return null;
  // 只改层级，避免调整 DOM 顺序导致 iframe 被浏览器重新加载。
  return <div className="remote-panel-layer">
    {[...stack].sort((a, b) => a.id - b.id).map(panel => <PanelWindow key={panel.id} panel={panel} screen={screen}
      zIndex={stack.indexOf(panel) + (panel.pinned && !screen.mobile ? stack.length : 0)} active={active === panel}
      activate={() => raise(panel.id)} pin={() => raise(panel.id, true)} close={() => close(panel.id)} onDetach={onDetach} />)}
  </div>;
}

type WindowProps = Pick<Props, "onDetach"> & {
  panel: Panel; screen: ReturnType<typeof viewport>; zIndex: number; active: boolean;
  activate: () => void; pin: () => void; close: () => void;
};

function PanelWindow({ panel, screen, zIndex, active, activate, pin, close, onDetach }: WindowProps) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const { request, pinned } = panel;
  const [title, setTitle] = useState(request.pluginId);
  const [resizable, setResizable] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [bounds, setBounds] = useState<Rect>();
  const drag = useRef<{ x: number; y: number; rect: Rect; resize: boolean } | null>(null);
  const full = screen.mobile || maximized;
  const centered = (width = 720, height = 540) => {
    const offset = ((panel.id - 1) % 6) * 24;
    return { width, height, left: (screen.width - width) / 2 + offset, top: (screen.height - height) / 2 + offset };
  };
  const rect = fit(bounds ?? centered(), screen);
  const start = (event: PointerEvent<HTMLElement>, resize: boolean) => {
    if (full || event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, rect, resize };
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    const from = drag.current;
    if (!from || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    const { left, top, width, height } = from.rect;
    setBounds(fit(from.resize
      ? { left, top, width: Math.min(width + dx, screen.width - left), height: Math.min(height + dy, screen.height - top) }
      : { left: left + dx, top: top + dy, width, height }, screen));
  };
  const button = (label: string, Icon: typeof IconClose, action: () => void, pressed?: boolean) =>
    <button type="button" aria-label={label} aria-pressed={pressed} title={label} onClick={action}><Icon size={16} /></button>;
  const maximize = () => setMaximized(value => !value);
  return <section className={`remote-panel${full ? " is-full" : ""}${screen.mobile ? " is-mobile" : ""}`}
    role="dialog" aria-label={title} inert={screen.mobile && !active} style={{ ...(!full && rect), zIndex }}
    onPointerDownCapture={activate} onFocusCapture={activate}>
    <header>
      {screen.mobile && button(zh ? "返回" : "Back", IconChevronLeft, close)}
      <span title={title} onPointerDown={event => start(event, false)} onPointerMove={move}
        onDoubleClick={!screen.mobile && resizable ? maximize : undefined}>{title}</span>
      {!screen.mobile && button(pinned ? (zh ? "取消置顶" : "Unpin") : (zh ? "置顶" : "Always on top"), IconPin, pin, pinned)}
      {onDetach && button(zh ? "独立窗口打开" : "Open in new window", IconBrowser, () => onDetach("popup", request))}
      {onDetach && button(zh ? "在新标签页打开" : "Open in new tab", IconExternal, () => onDetach("tab", request))}
      {!screen.mobile && resizable && (maximized ? button(zh ? "还原" : "Restore", IconPanelRestore, maximize)
        : button(zh ? "最大化" : "Maximize", IconPanelMaximize, maximize))}
      {!screen.mobile && button(zh ? "关闭" : "Close", IconClose, close)}
    </header>
    <RemotePluginFrame {...request} viewId="@panel" title={title} onClose={close} onActivate={activate}
      onOpened={options => {
        setTitle(options.title || request.pluginId);
        setResizable(options.resizable !== false);
        if (options.resizable === false) setMaximized(false);
        setBounds(previous => previous ?? centered(options.width, options.height));
      }} />
    {!full && resizable && <div className="remote-panel-grip" title={zh ? "调整大小" : "Resize"}
      onPointerDown={event => start(event, true)} onPointerMove={move} />}
  </section>;
}
