import { useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokenCount, runElapsedMs, type MessageUsage } from "@pi-desktop/shared";
import type { AssistantTurnEntry, AssistantTurnPart } from "../../../lib/assistant-turns";
import { turnUsageBreakdown } from "../../../lib/context-usage";
import { DisclosureScope, disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { processContainsMessage } from "../../../lib/turn-process";
import "./task-delivery.css";

/** 只使用持久化的任务边界；旧历史不在视图层猜测结束时间。 */
export function TaskProcessDrawer({ task, processParts, usage, usageIncomplete, continues, requestTotalTokens, children }: {
  task: NonNullable<AssistantTurnEntry["task"]>;
  processParts: readonly AssistantTurnPart[];
  usage?: MessageUsage;
  usageIncomplete?: boolean;
  continues?: boolean;
  requestTotalTokens?: number;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const search = useContext(TranscriptSearchContext);
  const revealRequest = search && processContainsMessage(processParts, search.messageId)
    ? search.requestId : undefined;
  const disclosure = useAutomaticDisclosure<HTMLElement>(false, revealRequest, disclosureKey("task", task.id));
  const start = task.startedAt ? Date.parse(task.startedAt) : NaN;
  const end = task.endedAt ? Date.parse(task.endedAt) : NaN;
  const elapsed = task.runTiming ? runElapsedMs(task.runTiming)
    : Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
  const seconds = elapsed === undefined ? undefined : Math.round(elapsed / 1000);
  const duration = seconds === undefined
    ? t("chat.taskDelivery.durationUnknown")
    : t("chat.taskDelivery.duration", {
      minutes: Math.floor(seconds / 60), seconds: seconds % 60,
    });
  const total = requestTotalTokens ?? turnUsageBreakdown(usage).totalTokens;
  const segment = turnUsageBreakdown(task.usage).totalTokens;
  const combined = total > segment && segment > 0;

  return (
    <details open={disclosure.open} className="task-process-drawer">
      <summary
        ref={disclosure.titleRef}
        className="task-process-summary"
        title={task.estimatedDuration ? t("chat.taskDelivery.estimated") : undefined}
        onClick={(event) => { event.preventDefault(); disclosure.toggle(); }}
      >
        <span>
          {task.estimatedDuration ? "≈ " : ""}{duration}
          {" · "}{continues || combined ? `${t("chat.usageSegment")} ` : ""}
          {usage ? `${formatCompactTokenCount(combined ? segment : total)} tokens` : t("chat.taskDelivery.tokensUnknown")}
          {combined && ` · ${t("chat.usageTaskTotal")} ${formatCompactTokenCount(total)} tokens`}
          {usageIncomplete || task.usageIncomplete || !task.usage ? ` · ${t("chat.taskDelivery.incomplete")}` : ""}
          {task.status === "aborted" || task.status === "failed"
            ? ` · ${t(`chat.taskDelivery.${task.status}`)}` : ""}
        </span>
      </summary>
      <div ref={disclosure.bodyRef} className="task-process-content" {...disclosure.bodyEvents}>
        <DisclosureScope disclosure={disclosure}>{children}</DisclosureScope>
      </div>
    </details>
  );
}
