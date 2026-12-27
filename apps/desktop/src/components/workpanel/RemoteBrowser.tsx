import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserState } from "@pi-desktop/shared";
import { connectRemoteBrowser } from "../../lib/remote-browser-transport";
import { IconChevronLeft, IconChevronRight, IconClose, IconExternal, IconGlobe, IconKeyboard, IconPlus, IconRefresh } from "../icons";
import { Button, TooltipButton } from "../ui";
import { bindBrowserKeyboard, bindBrowserPointer } from "./remote-browser-input";
import "./remote-browser.css";

type Props = {
  sessionId: string;
  tabId?: string;
  location?: string;
  blocked?: boolean;
  onDetach?: (mode: "popup" | "tab", tabId: string) => void;
};

const labels = {
  zh: {
    browser: "远程浏览器", back: "后退", forward: "前进", reload: "刷新", stop: "停止加载", address: "输入网址",
    popup: "在独立窗口中打开", tab: "在新标签页中打开", keyboard: "远程键盘", connecting: "正在连接…",
    loading: "正在加载…", retry: "重新连接", offline: "连接中断", failed: "页面加载失败",
  },
  en: {
    browser: "Remote browser", back: "Back", forward: "Forward", reload: "Reload", stop: "Stop loading", address: "Enter a URL",
    popup: "Open in new window", tab: "Open in new tab", keyboard: "Remote keyboard", connecting: "Connecting…",
    loading: "Loading…", retry: "Reconnect", offline: "Disconnected", failed: "Page failed to load",
  },
};

export function RemoteBrowser(props: Props) {
  return <BrowserView key={JSON.stringify([props.sessionId, props.tabId])} {...props} />;
}

function BrowserView({ sessionId, tabId, location, blocked, onDetach }: Props) {
  const { i18n } = useTranslation();
  const text = i18n.language.startsWith("zh") ? labels.zh : labels.en;
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const connection = useRef<ReturnType<typeof connectRemoteBrowser> | null>(null);
  const target = useRef(tabId);
  // 同一个标签的后续 location 更新来自宿主导航，不要因地址变化中断推流或输入。
  const initialLocation = useRef(location);
  const [state, setState] = useState<BrowserState | null>(null);
  const [connected, setConnected] = useState(false);
  const [painted, setPainted] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<string>();
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    const view = stage.current!;
    const screen = canvas.current!;
    const keyboard = input.current!;
    if (blocked) return;
    let disposed = false;
    let intersecting = false;
    let timer: number | undefined;
    let activeSize: { width: number; height: number } | undefined;
    let generation = 0;
    let failed = false;
    const send = (request: Record<string, unknown>) => connection.current?.send(request);
    const unbindPointer = bindBrowserPointer(screen, keyboard, send);
    const unbindKeyboard = bindBrowserKeyboard(keyboard, send);

    function disconnect() {
      generation++;
      window.clearTimeout(timer);
      connection.current?.close();
      connection.current = null;
      activeSize = undefined;
    }
    function connect(width: number, height: number) {
      disconnect();
      const current = generation;
      activeSize = { width, height };
      setError(undefined);
      setConnected(false);
      setPainted(false);
      function fail(message: string) {
        if (current !== generation) return;
        failed = true;
        keyboard.blur();
        disconnect();
        setConnected(false);
        setError(message);
      }
      try {
        const stream = connectRemoteBrowser({
          sessionId, tabId: target.current, width, height,
          location: initialLocation.current,
        }, {
          onState(next, id) {
            if (current !== generation) return;
            target.current = id;
            initialLocation.current = undefined;
            if (!next?.url || next.loadError) keyboard.blur();
            setConnected(true);
            setState(next);
          },
          async onFrame(jpeg, cssWidth, cssHeight) {
            if (current !== generation) return;
            try {
              const image = await createImageBitmap(jpeg);
              try {
                if (current !== generation) return;
                if (screen.width !== image.width) screen.width = image.width;
                if (screen.height !== image.height) screen.height = image.height;
                screen.getContext("2d", { alpha: false })!.drawImage(image, 0, 0);
                if (screen.dataset.width !== String(cssWidth) || screen.dataset.height !== String(cssHeight)) {
                  screen.dataset.width = String(cssWidth);
                  screen.dataset.height = String(cssHeight);
                  screen.style.setProperty("--viewport-ratio", String(cssWidth / cssHeight));
                }
                setPainted(true);
              } finally {
                image.close();
              }
            } catch (reason) {
              fail(String(reason));
            }
          },
          onError: fail,
        });
        if (current === generation) connection.current = stream;
        else stream.close();
      } catch (reason) {
        fail(String(reason));
      }
    }
    function measure() {
      if (disposed) return;
      window.clearTimeout(timer);
      const width = view.clientWidth;
      const height = view.clientHeight;
      if (document.hidden || !intersecting || !width || !height) {
        keyboard.blur();
        disconnect();
        setConnected(false);
        setPainted(false);
        return;
      }
      if (failed) return;
      if (!activeSize) return connect(width, height);
      // 软键盘收放时只缩放画面，避免重连打断地址栏编辑或输入法组词。
      const editing = document.activeElement === keyboard || document.activeElement === addressBar;
      if (activeSize.width === width && (activeSize.height === height || editing)) return;
      timer = window.setTimeout(() => connect(width, height), 180);
    }
    const addressBar = addressInput.current!;
    keyboard.addEventListener("blur", measure);
    addressBar.addEventListener("blur", measure);
    const resize = new ResizeObserver(measure);
    const visibility = new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      measure();
    });
    const reconnect = () => setAttempt(value => value + 1);
    resize.observe(view);
    visibility.observe(view);
    document.addEventListener("visibilitychange", measure);
    window.addEventListener("pi-desktop:remote-reconnected", reconnect);
    return () => {
      disposed = true;
      keyboard.removeEventListener("blur", measure);
      addressBar.removeEventListener("blur", measure);
      resize.disconnect();
      visibility.disconnect();
      document.removeEventListener("visibilitychange", measure);
      window.removeEventListener("pi-desktop:remote-reconnected", reconnect);
      unbindPointer();
      unbindKeyboard();
      disconnect();
    };
  }, [sessionId, blocked, attempt]);

  const send = (action: string) => connection.current?.send({ action });
  const address = draft ?? state?.url ?? location ?? "";
  const loading = state?.isLoading;
  const offline = error !== undefined;
  const failed = !loading && state?.loadError;
  const blank = !state?.url && !loading;
  const ready = connected && painted && !failed && !blank;
  const status = offline ? text.offline : !connected ? text.connecting : failed ? text.failed : blank ? text.address : text.loading;
  return (
    <section className="remote-browser" inert={blocked} aria-label={text.browser}>
      <div className="remote-browser-bar" data-loading={connected && loading}>
        <TooltipButton tooltip={text.back} disabled={!connected || !state?.canGoBack} onClick={() => send("back")}><IconChevronLeft /></TooltipButton>
        <TooltipButton tooltip={text.forward} disabled={!connected || !state?.canGoForward} onClick={() => send("forward")}><IconChevronRight /></TooltipButton>
        <TooltipButton tooltip={loading ? text.stop : text.reload} disabled={!connected || blank} onClick={() => send(loading ? "stopLoading" : "reload")}>
          {loading ? <IconClose /> : <IconRefresh size={14} />}
        </TooltipButton>
        <form onSubmit={event => {
          event.preventDefault();
          const url = address.trim();
          if (!connected || !url) return;
          connection.current?.send({ action: "navigate", url });
          addressInput.current?.blur();
        }}>
          <input ref={addressInput} aria-label={text.address} placeholder={text.address} value={address} inputMode="url" enterKeyHint="go"
            autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} disabled={!connected}
            onFocus={event => { setDraft(event.currentTarget.value); event.currentTarget.select(); }}
            onChange={event => setDraft(event.target.value)} onBlur={() => setDraft(undefined)}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === "Escape" && !event.nativeEvent.isComposing) event.currentTarget.blur();
            }} />
        </form>
        <TooltipButton tooltip={text.keyboard} aria-pressed={typing} disabled={!ready}
          onPointerDown={event => event.preventDefault()}
          onClick={() => typing ? input.current?.blur() : input.current?.focus({ preventScroll: true })}><IconKeyboard /></TooltipButton>
        {onDetach && <>
          <TooltipButton tooltip={text.popup} disabled={!connected} onClick={() => onDetach("popup", target.current!)}><IconExternal size={15} /></TooltipButton>
          <TooltipButton tooltip={text.tab} disabled={!connected} onClick={() => onDetach("tab", target.current!)}><IconPlus /></TooltipButton>
        </>}
      </div>
      <div className="remote-browser-stage" ref={stage}>
        <canvas ref={canvas} hidden={!ready} aria-label={state?.title || text.browser}
          onPointerDownCapture={event => { if (event.pointerType === "touch") addressInput.current?.blur(); }}
          onContextMenu={event => event.preventDefault()} />
        <textarea ref={input} aria-label={text.keyboard} tabIndex={-1} autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false}
          onFocus={() => setTyping(true)} onBlur={() => setTyping(false)} />
        {!ready && <div className="remote-browser-status" role={offline || failed ? "alert" : "status"}>
          <IconGlobe size={24} />
          <span>{status}</span>
          {(error || failed) && <small>{error || failed}</small>}
          {offline ? <Button size="sm" onClick={() => setAttempt(value => value + 1)}>{text.retry}</Button> :
            connected && failed ? <Button size="sm" onClick={() => send("reload")}>{text.reload}</Button> : null}
        </div>}
      </div>
    </section>
  );
}
