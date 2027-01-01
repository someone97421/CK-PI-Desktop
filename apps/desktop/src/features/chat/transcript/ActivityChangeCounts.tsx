import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { AssistantActivityItem, SubagentRunItem } from "../../../lib/assistant-turns";
import { summarizeTurnChanges } from "../../../lib/turn-changed-files";

export const ActivityChangeCounts = memo(function ActivityChangeCounts({ items }: {
  items: readonly (AssistantActivityItem | SubagentRunItem)[];
}) {
  const { t } = useTranslation();
  const tools = items.flatMap(item => {
    if (item.kind !== "tool") return [];
    return "nested" in item && item.nested?.length ? item.nested : [item.message];
  });
  const { additions, deletions } = summarizeTurnChanges(tools);
  if (!additions && !deletions) return null;
  return (
    <span className="diff-counts" aria-label={t("chat.reviewChangeCounts", { additions, deletions })}>
      {additions > 0 && <span className="diff-count-add">+{additions}</span>}
      {deletions > 0 && <span className="diff-count-del">−{deletions}</span>}
    </span>
  );
});
