import { useEffect, useRef, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import {
  COMPOSER_TPS_REFRESH_MS,
  composerRuntimeMetrics,
  nextComposerTpsRefresh,
  type ComposerRuntimeMetrics,
} from "../lib/composer-placeholder-metrics";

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
  const [sample, setSample] = useState<{
    sessionId: typeof activeSessionId;
    turnId: string;
    metrics?: ComposerRuntimeMetrics;
  }>();
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const waitingRef = useRef(waitingForFirstResponse);
  waitingRef.current = waitingForFirstResponse;

  useEffect(() => {
    if (running) return;
    const timer = window.setInterval(() => setCompactIndex((index) => index + 1), COMPACT_ROTATION_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => {
    if (!running || !activeTurnId) {
      setSample(undefined);
      return;
    }
    let lastRefreshAt: number | undefined;
    const refresh = () => {
      const now = nextComposerTpsRefresh(Date.now(), lastRefreshAt);
      if (now === undefined) return;
      lastRefreshAt = now;
      setSample({
        sessionId: activeSessionId,
        turnId: activeTurnId,
        metrics: waitingRef.current ? undefined : composerRuntimeMetrics(messagesRef.current, now, activeTurnId),
      });
    };
    refresh();
    const timer = window.setInterval(refresh, COMPOSER_TPS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [activeSessionId, activeTurnId, running]);

  return {
    compactIndex: compactIndex % COMPACT_HINT_COUNT,
    previousCompactIndex: compactIndex ? (compactIndex - 1) % COMPACT_HINT_COUNT : undefined,
    metrics: running && !waitingForFirstResponse && sample?.sessionId === activeSessionId && sample?.turnId === activeTurnId
      ? sample?.metrics : undefined,
  };
}
