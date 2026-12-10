import { useEffect, useRef, useState } from "react";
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
  messages,
  waitingForFirstResponse,
}: {
  activeSessionId: string | null | undefined;
  activeTurnId?: string;
  running: boolean;
  messages: readonly UiMessage[];
  waitingForFirstResponse: boolean;
}) {
  const [compactIndex, setCompactIndex] = useState(0);
  const [sample, setSample] = useState<{ key: string; metrics?: ComposerRuntimeMetrics }>();
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const streaming = running && activeTurnId && !waitingForFirstResponse
    ? composerStreamingMessage(messages, activeTurnId)
    : undefined;
  const sampleKey = streaming ? JSON.stringify([activeSessionId, activeTurnId, streaming.id]) : null;
  const ttftMs = composerTtftMs(streaming);

  useEffect(() => {
    if (running) return;
    const timer = window.setInterval(() => setCompactIndex((index) => index + 1), COMPACT_ROTATION_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [running]);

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
    compactIndex: compactIndex % COMPACT_HINT_COUNT,
    previousCompactIndex: compactIndex ? (compactIndex - 1) % COMPACT_HINT_COUNT : undefined,
    metrics: streaming ? { ...throughput, ttftMs, estimated: throughput?.estimated ?? true } : undefined,
  };
}
