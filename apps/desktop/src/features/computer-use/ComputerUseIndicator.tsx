import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconMonitor } from "../../components/icons";
import { Badge, Button } from "../../components/ui";
import type { ComputerGrantView } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { computerUseApi } from "./computer-use-api";
import "../../styles/computer-use.css";

type ActiveGrant = { grant: ComputerGrantView; turnId?: string };

export function ComputerUseIndicator({ sessionId, abort }: {
  sessionId: string | undefined;
  abort: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const enabled = useAppStore((state) => state.settings?.computerUse?.enabled === true);
  const [active, setActive] = useState<ActiveGrant | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setActive(null);
      return;
    }
    function update(grant: ComputerGrantView | null) {
      if (grant?.state !== "active") {
        setActive(null);
        return;
      }
      const turnId = useAppStore.getState().agentStatuses[grant.sessionId]?.currentTurnId;
      setActive((previous) => ({
        grant,
        turnId: previous?.grant.grantId === grant.grantId ? previous.turnId : turnId,
      }));
    }
    let awaitingSnapshot = true;
    const unsubscribe = computerUseApi.onGrantChanged((grant) => {
      awaitingSnapshot = false;
      update(grant);
    });
    void computerUseApi.grant().then(({ grant }) => {
      if (awaitingSnapshot) update(grant);
    }).catch(() => undefined);
    return () => {
      awaitingSnapshot = false;
      unsubscribe();
    };
  }, [enabled]);

  if (!enabled || !active) return null;
  const { grant, turnId } = active;
  const busy = stopping === grant.grantId;
  const stop = async () => {
    setStopping(grant.grantId);
    const state = useAppStore.getState();
    const ownsTurn = Boolean(turnId) && grant.sessionId === sessionId && state.activeSessionId === sessionId
      && state.agentStatuses[grant.sessionId]?.currentTurnId === turnId;
    // 两个请求在同一次点击内发出，不等撤销返回后再去停止那时的前台会话。
    const results = await Promise.allSettled([
      computerUseApi.revokeGrant(grant.grantId),
      ownsTurn ? abort() : undefined,
    ]);
    setStopping((id) => id === grant.grantId ? null : id);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      const error = failure.reason;
      state.showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  return (
    <div className="computer-use-indicator" role="status" aria-label={t("computerUse.title")}>
      <IconMonitor size={14} aria-hidden="true" />
      <span className="computer-use-indicator-target" title={grant.targetLabel}>{grant.targetLabel}</span>
      <Badge tone={grant.capture === "a11y-and-pixels" ? "warning" : "neutral"}>
        {grant.capture === "a11y-and-pixels"
          ? t("computerUse.captureWithPixels")
          : t("computerUse.captureA11yOnly")}
      </Badge>
      <span className="computer-use-indicator-budget">
        {t("computerUse.stepsLeft", { count: grant.remainingBudget })}
      </span>
      <Button size="sm" variant="primary" onClick={() => void stop()} disabled={busy} aria-busy={busy}>
        {t("computerUse.stop")}
      </Button>
    </div>
  );
}
