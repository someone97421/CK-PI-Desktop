import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import {
  COMPOSER_TPS_REFRESH_MS,
  composerRuntimeMetrics,
  composerStreamingMessage,
  composerTtftMs,
  nextComposerTpsRefresh,
  type ComposerRuntimeMetrics,
} from "../lib/composer-placeholder-metrics.ts";

export const COMPACT_ROTATION_INTERVAL_MS = 4_000;
export const COMPACT_HINT_COUNT = 3;

export function useComposerPlaceholder({
  activeSessionId,
  activeTurnId,
  running,
  allowIdleRotation,
  messages,
  waitingForFirstResponse,
}: {
  activeSessionId: string | null | undefined;
  activeTurnId?: string;
  running: boolean;
  allowIdleRotation: boolean;
  messages: readonly UiMessage[];
  waitingForFirstResponse: boolean;
}) {
  const [hint, setHint] = useState<{ index: number; previous?: number }>({ index: 0 });
  const [sample, setSample] = useState<{ key: string; metrics?: ComposerRuntimeMetrics }>();
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const streaming = running && activeTurnId && !waitingForFirstResponse
    ? composerStreamingMessage(messages, activeTurnId)
    : undefined;
  const sampleKey = streaming ? JSON.stringify([activeSessionId, activeTurnId, streaming.id]) : null;
  const ttftMs = composerTtftMs(streaming);

  // 提示被遮挡或窗口失焦时停表，恢复时一次跳过已过的轮次，保留原节拍。
  const idleClock = useRef<{ nextAt: number } | null>(null);
  useLayoutEffect(() => {
    if (running) {
      idleClock.current = null;
      return;
    }
    idleClock.current ??= { nextAt: performance.now() + COMPACT_ROTATION_INTERVAL_MS };
    const clock = idleClock.current;
    if (!allowIdleRotation) return;
    let timer: number | undefined;
    const sync = () => {
      window.clearTimeout(timer);
      if (document.hidden || !document.hasFocus()) return;
      const now = performance.now();
      if (now >= clock.nextAt) {
        const steps = 1 + Math.floor((now - clock.nextAt) / COMPACT_ROTATION_INTERVAL_MS);
        clock.nextAt += steps * COMPACT_ROTATION_INTERVAL_MS;
        setHint((current) => {
          const index = (current.index + steps) % COMPACT_HINT_COUNT;
          return index === current.index ? current : { index, previous: current.index };
        });
      }
      timer = window.setTimeout(sync, Math.ceil(clock.nextAt - now));
    };
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [running, allowIdleRotation]);

  useEffect(() => {
    if (!sampleKey) return;
    let lastRefreshAt: number | undefined;
    const refresh = () => {
      const now = nextComposerTpsRefresh(Date.now(), lastRefreshAt);
      if (now === undefined) return;
      lastRefreshAt = now;
      setSample({ key: sampleKey, metrics: composerRuntimeMetrics(messagesRef.current, now, activeTurnId) });
    };
    refresh();
    const timer = window.setInterval(refresh, COMPOSER_TPS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [activeTurnId, sampleKey]);

  const throughput = sample?.key === sampleKey ? sample.metrics : undefined;
  return {
    compactIndex: hint.index,
    previousCompactIndex: hint.previous,
    metrics: streaming ? { ...throughput, ttftMs, estimated: throughput?.estimated ?? true } : undefined,
  };
}
