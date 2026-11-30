import { useTranslation } from "react-i18next";
import type { SubagentGuideReceipt } from "@pi-desktop/shared";
import { CollapsibleUserText } from "./CollapsibleUserText";
import "./subagent-guidance.css";

export function SubagentGuidanceMessage({ guide, messageId }: {
  guide: SubagentGuideReceipt;
  messageId: string;
}) {
  const { t } = useTranslation();
  const receivedAt = new Date(guide.receivedAt).toLocaleString();
  const appliedAt = guide.appliedAt === undefined ? undefined : new Date(guide.appliedAt).toLocaleString();
  const statusHint = [
    t("chat.subagentGuidanceReceivedAt", { time: receivedAt }),
    appliedAt && t("chat.subagentGuidanceAppliedAt", { time: appliedAt }),
    (guide.status === "accepted" || guide.status === "applying") && t("chat.subagentGuidancePending"),
    guide.reason,
  ].filter(Boolean).join("\n");
  return <article className="message-row user subagent-guidance-message" data-message-id={messageId}>
    <div className="message-col">
      <div className="message-bubble">
        <header className="subagent-guidance-meta">
          {t(guide.source === "user" ? "chat.subagentGuidanceUserSender" : "chat.subagentGuidanceSender")}
        </header>
        <CollapsibleUserText messageId={messageId} dir="auto">{guide.instruction}</CollapsibleUserText>
        <footer className="subagent-guidance-meta" role="status" title={statusHint}>
          {t(`chat.subagentGuideState.${guide.status}`)}
        </footer>
      </div>
    </div>
  </article>;
}
