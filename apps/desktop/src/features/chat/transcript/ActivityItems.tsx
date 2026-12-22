import { Fragment, memo } from "react";
import type { AssistantActivityItem } from "../../../lib/assistant-turns";
import { isDelegationActivityItem, type DelegationActivityItem, type SubagentOutcome, type SubagentTiming } from "../../../lib/subagent-topology";
import { isSkippedTool } from "../../../lib/tool-display";
import { reviewChangeFromMessage } from "../../../lib/workspace-review";
import { ReviewChangeCard } from "../../../components/ReviewChangeCard";
import { ThinkingRow } from "./shared";
import { HostedSearchRow } from "./HostedSearchRow";
import { SubagentTopology } from "./SubagentTopology";
import { ToolRow } from "./ToolRow";
import { ScriptActivityRow } from "./ScriptActivityRow";
import { useRenderBlocks, type RenderBlock } from "./render-blocks";

function itemKey(item: AssistantActivityItem) {
  if (item.kind === "tool") return item.message.id;
  if (item.kind === "hostedSearch") return `hosted-search-${item.message.id}-${item.round.id}`;
  return `thinking-${item.message.id}`;
}

type ActivityItemsProps = {
  items: readonly AssistantActivityItem[];
  isLast: boolean;
  isActive: boolean;
  delegateItems: DelegationActivityItem[];
  delegationStatuses: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings: ReadonlyMap<string, SubagentTiming>;
  onUserInteraction: () => void;
};

type ActivityItemBlockProps = Omit<ActivityItemsProps, "items" | "delegateItems" | "delegationStatuses" | "delegationTimings"> & {
  block: RenderBlock<AssistantActivityItem>;
  lastItem?: AssistantActivityItem;
  topologyItem?: AssistantActivityItem;
  delegateItems?: DelegationActivityItem[];
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

const ActivityItemBlock = memo(function ActivityItemBlock({
  block, isLast, isActive, lastItem, topologyItem,
  delegateItems, delegationStatuses, delegationTimings, onUserInteraction,
}: ActivityItemBlockProps) {
  return <>{block.items.map((item) => {
    if (Boolean(isDelegationActivityItem(item))) {
      if (item !== topologyItem || !delegateItems) return null;
      return <SubagentTopology
        key="subagent-topology"
        items={delegateItems}
        delegationStatuses={delegationStatuses}
        delegationTimings={delegationTimings}
        onUserInteraction={onUserInteraction}
      />;
    }
    const autoOpenLatest = isLast && item === lastItem;
    if (item.kind === "tool") {
      if (item.message.toolName === "codemode" && !item.message.parentToolCallId && !isSkippedTool(item.message)) {
        return <ScriptActivityRow key={item.message.id} message={item.message} calls={item.nested} onUserInteraction={onUserInteraction} />;
      }
      if (reviewChangeFromMessage(item.message)) {
        return <ReviewChangeCard
          key={item.message.id}
          message={item.message}
          asToolRow
        />;
      }
      return <Fragment key={item.message.id}>
        <ToolRow imagesInTurn message={item.message} autoOpen={autoOpenLatest}
          onUserInteraction={onUserInteraction} {...(item.delegate ? { delegate: item.delegate } : {})} />
        <ReviewChangeCard message={item.message} />
      </Fragment>;
    }
    if (item.kind === "hostedSearch") return <HostedSearchRow
      key={`hosted-search-${item.message.id}-${item.round.id}`}
      messageId={item.message.id}
      round={item.round}
      replay={item.message.hostedSearch?.replay}
      streaming={isActive && item.message.status === "streaming"}
      autoOpen={autoOpenLatest}
      onUserInteraction={onUserInteraction}
    />;
    const streaming = isActive && item.message.status === "streaming";
    return <ThinkingRow
      key={`thinking-${item.message.id}`}
      message={item.message}
      streaming={streaming}
      autoOpen={streaming}
      onUserInteraction={onUserInteraction}
    />;
  })}</>;
});

export const ActivityItems = memo(function ActivityItems({ items, ...context }: ActivityItemsProps) {
  const blocks = useRenderBlocks(items, itemKey);
  const lastItem = items.at(-1);
  const topologyItem = context.delegateItems[0];
  return <>{blocks.map((block) => {
    const ownsLast = lastItem !== undefined && block.items.includes(lastItem);
    const ownsTopology = topologyItem !== undefined && block.items.includes(topologyItem);
    return <ActivityItemBlock
      key={block.key}
      block={block}
      isLast={ownsLast && context.isLast}
      isActive={context.isActive}
      lastItem={ownsLast ? lastItem : undefined}
      topologyItem={ownsTopology ? topologyItem : undefined}
      delegateItems={ownsTopology ? context.delegateItems : undefined}
      delegationStatuses={ownsTopology ? context.delegationStatuses : undefined}
      delegationTimings={ownsTopology ? context.delegationTimings : undefined}
      onUserInteraction={context.onUserInteraction}
    />;
  })}</>;
});
