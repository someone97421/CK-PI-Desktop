import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { PluginHomeMascotSlotProps } from "@pi-desktop/plugin-sdk";
import type { SlotEntry } from "../plugins/renderer-slots/registry";
import { SlotBoundary, slotElement, useSlotEntries } from "../plugins/renderer-slots/use-slots";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import { useAppearanceMedia } from "../lib/appearance-media";
import { useThemeMode } from "../hooks/use-theme-mode";
import darkPoster from "../assets/brand/home-mascot.webp";
import lightPoster from "../assets/brand/home-mascot-light.webp";
import { createLiquidRing } from "./liquid-ring";

export const homeRingPosters = { dark: darkPoster, light: lightPoster };

function watchPlayback(update: () => void) {
  update();
  window.addEventListener("focus", update);
  window.addEventListener("blur", update);
  document.addEventListener("visibilitychange", update);
  return () => {
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", update);
    document.removeEventListener("visibilitychange", update);
  };
}

function LiquidRing({ size, visible }: { size: number; visible: boolean }) {
  const { t } = useTranslation();
  const theme = useThemeMode();
  const mascotUrl = homeRingPosters[theme];
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tap = useRef({ angle: 0, at: -2000 });
  const [ready, setReady] = useState(false);
  // 小尺寸保留细高光，大尺寸和高分屏限制实际绘制面积。
  const pixels = Math.min(448, Math.round(size * Math.max(1.5, window.devicePixelRatio)));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let ring: ReturnType<typeof createLiquidRing> = null;
    let frame = 0;
    let elapsed = 0;
    let last = 0;
    const draw = (now: number) => {
      if (!ring) return;
      frame = requestAnimationFrame(draw);
      if (last && now - last < 1000 / 30 - 1) return;
      if (last) elapsed += now - last;
      last = now;
      ring.draw(elapsed / 1000, tap.current.angle, (now - tap.current.at) / 1000);
    };
    const onLoss = () => {
      cancelAnimationFrame(frame);
      ring = null;
      setReady(false);
    };
    const update = () => {
      cancelAnimationFrame(frame);
      if (reduced.matches || !visible) return setReady(false);
      if (document.hidden || !document.hasFocus()) {
        if (!ring) setReady(false);
        return;
      }
      ring ??= createLiquidRing(canvas, theme === "light");
      if (!ring) return setReady(false);
      last = 0;
      draw(performance.now());
      setReady(true);
    };
    const unsubscribe = watchPlayback(update);
    reduced.addEventListener("change", update);
    canvas.addEventListener("webglcontextlost", onLoss);
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      reduced.removeEventListener("change", update);
      canvas.removeEventListener("webglcontextlost", onLoss);
      ring?.dispose();
    };
  }, [pixels, visible, theme]);

  return (
    <>
      {!ready && <img src={mascotUrl} alt="" width={size} height={size} draggable={false} />}
      <button
        type="button"
        className="home-liquid-ring"
        disabled={!ready}
        aria-label={t("chat.rippleRing")}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const x = event.clientX - rect.left - rect.width / 2;
          const y = rect.top + rect.height / 2 - event.clientY;
          tap.current = { angle: event.detail ? Math.atan2(y, x) : Math.PI / 2, at: performance.now() };
        }}
      >
        <canvas ref={canvasRef} width={pixels} height={pixels} />
      </button>
    </>
  );
}

function playbackState(motion: MediaQueryList) {
  return { hidden: document.hidden, focused: document.hasFocus(), reducedMotion: motion.matches };
}

function PluginMascot({ entry, size, visible }: { entry: SlotEntry; size: number; visible: boolean }) {
  const theme = useThemeMode();
  const [motion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)"));
  const [{ hidden, focused, reducedMotion }, setPlayback] = useState(() => playbackState(motion));
  const stage = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ clientX: number; clientY: number } | null>(null);
  const interactive = visible && !hidden && focused;

  useEffect(() => {
    const update = () => setPlayback(playbackState(motion));
    const unsubscribe = watchPlayback(update);
    motion.addEventListener("change", update);
    return () => {
      unsubscribe();
      motion.removeEventListener("change", update);
    };
  }, [motion]);

  useEffect(() => {
    if (!interactive) return;
    const track = ({ clientX, clientY }: PointerEvent) => { pointer.current = { clientX, clientY }; };
    const clear = () => { pointer.current = null; };
    window.addEventListener("pointermove", track, true);
    window.addEventListener("pointerdown", track, true);
    document.documentElement.addEventListener("pointerleave", clear);
    window.addEventListener("pointercancel", clear, true);
    return () => {
      clear();
      window.removeEventListener("pointermove", track, true);
      window.removeEventListener("pointerdown", track, true);
      document.documentElement.removeEventListener("pointerleave", clear);
      window.removeEventListener("pointercancel", clear, true);
    };
  }, [interactive]);

  // 不在高频移动事件中测量布局；读取时再换算，滚动、缩放后仍与当前画面一致。
  const getPointer = useCallback(() => {
    const point = pointer.current;
    if (!point || !stage.current) return null;
    const rect = stage.current.getBoundingClientRect();
    const x = point.clientX - rect.left;
    const y = point.clientY - rect.top;
    return { ...point, x, y, inside: x >= 0 && x < rect.width && y >= 0 && y < rect.height };
  }, []);

  const props: PluginHomeMascotSlotProps = {
    size, theme, reducedMotion, getPointer,
    visible: visible && !hidden,
    active: interactive && !reducedMotion,
  };
  return (
    <div className="home-mascot-stage" ref={stage}>
      <Suspense fallback={<img className="home-mascot-poster" src={homeRingPosters[theme]} alt="" draggable={false} />}>
        {slotElement(entry, props)}
      </Suspense>
    </div>
  );
}

export function HomeMascotLogo({ visible = true }: { visible?: boolean }) {
  const asset = useAppearanceMedia().home;
  const [failedUrl, setFailedUrl] = useState<string>();
  const source = useAppStore((state) => state.settings?.homeMascotSource ?? "media");
  const plugin = useSlotEntries("homeMascot").find((entry) => entry.id === source);
  const home = source === "media" && asset?.url !== failedUrl ? asset : null;
  const size = useAppStore((state) => state.settings?.homeMediaSize ?? 256);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoUrl = home?.mimeType.startsWith("video/") ? home.url : undefined;
  const ring = <LiquidRing size={size} visible={visible} />;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;
    return watchPlayback(() => {
      if (!visible || document.hidden || !document.hasFocus()) {
        video.pause();
      } else {
        void video.play().catch((error) => {
          // 切到后台时 pause() 会中断尚未完成的播放请求。
          if (error.name !== "AbortError" && videoRef.current === video) setFailedUrl(videoUrl);
        });
      }
    });
  }, [videoUrl, visible]);

  return (
    <div
      className="home-mascot-logo"
      data-testid="home-mascot-logo"
      style={{ width: size, height: size }}
      aria-hidden={home ? true : undefined}
    >
      {videoUrl ? (
        <video key={videoUrl} ref={videoRef} className="home-mascot-media" src={videoUrl} width={size} height={size}
          muted loop playsInline disablePictureInPicture onError={() => setFailedUrl(videoUrl)} />
      ) : home ? (
        <img className="home-mascot-media" src={home.url} alt="" width={size} height={size} draggable={false}
          onError={() => setFailedUrl(home.url)} />
      ) : plugin ? (
        <SlotBoundary key={plugin.sequence} entry={plugin} fallback={ring}>
          <PluginMascot entry={plugin} size={size} visible={visible} />
        </SlotBoundary>
      ) : ring}
    </div>
  );
}
