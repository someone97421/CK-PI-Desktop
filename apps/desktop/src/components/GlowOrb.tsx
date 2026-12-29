import { useEffect, useRef } from "react";

export const orbColors = ["pink", "purple", "blue"] as const;

export function OrbLight({ color, size = 100 }: { color?: typeof orbColors[number]; size?: number }) {
  return (
    <span className="startup-orb-light" style={{ scale: size / 100 }}>
      {(color ? [color] : orbColors).map((hue) => <span key={hue} className={`orb-plume ${hue}`} />)}
      <i />
    </span>
  );
}

/** 开屏、首页和外观预览共用同一套光团轮廓。 */
export function GlowOrb({ size, active = true }: { size: number; active?: boolean }) {
  const field = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const node = field.current;
    if (!node || !active) return;
    const follow = ({ clientX, clientY }: PointerEvent) => {
      const rect = node.getBoundingClientRect();
      const x = clientX - rect.left - rect.width / 2;
      const y = clientY - rect.top - rect.height / 2;
      const distance = Math.max(90, rect.width / 2, Math.hypot(x, y));
      node.style.setProperty("--gaze-x", `${(x / distance) * 11}px`);
      node.style.setProperty("--gaze-y", `${(y / distance) * 11}px`);
    };
    const reset = () => {
      node.style.removeProperty("--gaze-x");
      node.style.removeProperty("--gaze-y");
    };
    window.addEventListener("pointermove", follow, true);
    document.documentElement.addEventListener("pointerleave", reset);
    window.addEventListener("pointercancel", reset, true);
    return () => {
      window.removeEventListener("pointermove", follow, true);
      document.documentElement.removeEventListener("pointerleave", reset);
      window.removeEventListener("pointercancel", reset, true);
      reset();
    };
  }, [active]);

  return (
    <span ref={field} className="startup-orb-field" aria-hidden data-paused={!active}
      style={{ width: size, height: size }}>
      <span className="startup-orb-body" style={{ scale: size / 100 }}>
        <OrbLight />
      </span>
    </span>
  );
}
