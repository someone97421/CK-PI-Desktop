import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PluginHomeMascotSlotProps } from "@pi-desktop/plugin-sdk";
import type { SlotEntry } from "../plugins/renderer-slots/registry";
import { SlotBoundary, slotElement, useSlotEntries } from "../plugins/renderer-slots/use-slots";
import { useAppStore } from "../stores/app-store";
import { useAppearanceMedia } from "../lib/appearance-media";
import { useThemeMode } from "../hooks/use-theme-mode";
import { GlowOrb, OrbLight, orbColors } from "./GlowOrb";
import { splitOrb } from "./orb-split";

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

function playbackState(motion: MediaQueryList) {
  return { hidden: document.hidden, focused: document.hasFocus(), reducedMotion: motion.matches };
}

function useMascotPlayback() {
  const [motion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)"));
  const [{ hidden, focused, reducedMotion }, setPlayback] = useState(() => playbackState(motion));

  useEffect(() => {
    const update = () => setPlayback(playbackState(motion));
    const unsubscribe = watchPlayback(update);
    motion.addEventListener("change", update);
    return () => {
      unsubscribe();
      motion.removeEventListener("change", update);
    };
  }, [motion]);
  return { hidden, focused, reducedMotion };
}

function HomeOrb({ size, visible }: { size: number; visible: boolean }) {
  const { t } = useTranslation();
  const { hidden, focused, reducedMotion } = useMascotPlayback();
  const active = visible && !hidden && focused && !reducedMotion;
  const round = useRef(0);
  const animations = useRef<Animation[]>([]);

  useEffect(() => {
    if (!active) return;
    return () => {
      animations.current.forEach((animation) => animation.cancel());
      animations.current = [];
    };
  }, [active]);

  return (
    <button
      type="button"
      className="home-orb"
      aria-label={t("chat.splitOrb")}
      disabled={reducedMotion}
      onMouseDown={(event) => event.preventDefault()}
      onClick={({ currentTarget }) => {
        if (!active || animations.current.some((animation) => animation.playState === "running")) return;
        animations.current = splitOrb(currentTarget, round.current++);
      }}
    >
      <GlowOrb size={size} active={active} />
      {orbColors.map((color) => (
        <span key={color} className="orb-agent" aria-hidden>
          <OrbLight color={color} size={size} />
        </span>
      ))}
    </button>
  );
}

function PluginMascot({ entry, size, visible }: { entry: SlotEntry; size: number; visible: boolean }) {
  const theme = useThemeMode();
  const { hidden, focused, reducedMotion } = useMascotPlayback();
  const stage = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ clientX: number; clientY: number } | null>(null);
  const interactive = visible && !hidden && focused;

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
      <Suspense fallback={<GlowOrb size={size} active={false} />}>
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
  const orb = <HomeOrb size={size} visible={visible} />;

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
        <SlotBoundary key={plugin.sequence} entry={plugin} fallback={orb}>
          <PluginMascot entry={plugin} size={size} visible={visible} />
        </SlotBoundary>
      ) : orb}
    </div>
  );
}
