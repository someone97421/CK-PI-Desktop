import { useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { TooltipButton } from "../../../components/ui";
import { IconStop } from "../../../components/icons";
import { requestSubagentStop, stopExecutionKey, useStops } from "../../../lib/subagent-stops";
import { useAppStore } from "../../../stores/app-store";

export function SubagentStopButton({
  sessionId,
  delegationId,
  execution,
  expectedExecutions,
  running,
  name,
  compact = false,
}: {
  sessionId?: string | null;
  delegationId?: string;
  execution?: number;
  expectedExecutions?: Record<string, number>;
  running: boolean;
  name?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const source = useAppStore(state => state.sessions.find(session => session.id === sessionId)?.source);
  const executions: Record<string, number> = delegationId && execution !== undefined
    ? { [delegationId]: execution }
    : delegationId ? {} : expectedExecutions ?? {};
  const ids = Object.keys(executions).filter(id => Number.isSafeInteger(executions[id]) && executions[id] > 0);
  const keys = ids.map(id => stopExecutionKey(id, executions[id]));
  const busy = useStops(state => sessionId ? state.busy[sessionId] : undefined);
  const stopping = useStops(state => !!sessionId && keys.some(key => state.pending[sessionId]?.includes(key)));
  const stoppingRequest = busy?.ids?.some(key => keys.includes(key));
  const keysIdentity = JSON.stringify(keys);
  useEffect(() => {
    if (!sessionId || running || !stopping) return;
    const settledKeys = new Set<string>(JSON.parse(keysIdentity));
    useStops.setState(state => ({ pending: {
      ...state.pending,
      [sessionId]: (state.pending[sessionId] ?? []).filter(key => !settledKeys.has(key)),
    } }));
  }, [sessionId, running, stopping, keysIdentity]);
  if (!running || !localToolsAllowed || !sessionId || ids.length === 0 || source === "remote" || source === "pi-native") return null;

  const stop = () => requestSubagentStop(sessionId, Object.fromEntries(ids.map(id => [id, executions[id]])));
  const label = stoppingRequest || stopping
    ? t("chat.stoppingSubagents")
    : delegationId
      ? t("chat.stopSubagentNamed", { name: name ?? t("chat.subagentUnnamed") })
      : t("chat.stopAllSubagents");
  return (
    <TooltipButton
      type="button"
      className={`stop-btn subagent-stop-button${stoppingRequest || stopping ? " is-stopping" : ""}`}
      tooltip={label}
      ariaLabel={label}
      disabled={!!busy || stopping}
      onClick={() => void stop()}
    >
      {stoppingRequest || stopping ? <span className="tool-spinner" aria-hidden /> : <IconStop size={compact ? 13 : 11} />}
    </TooltipButton>
  );
}
