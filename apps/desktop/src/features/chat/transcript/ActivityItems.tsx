import { Fragment, memo } from "react";
import type { AssistantActivityItem } from "../../../lib/assistant-turns";
import { isDelegationActivityItem, type DelegationActivityItem, type SubagentOutcome, type SubagentTiming } from "../../../lib/subagent-topology";
import { reviewChangeFromMessage } from "../../../lib/workspace-review";
import { ReviewChangeCard } from "../../../components/ReviewChangeCard";
import { thinkingRowStartsOpen } from "../../../lib/activity-group-folding";
import { ThinkingRow } from "./shared";
import { HostedSearchRow } from "./HostedSearchRow";
import { SubagentTopology } from "./SubagentTopology";
import { SubagentRowCard } from "./SubagentRowCard";
import { ToolRow } from "./ToolRow";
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
  live: boolean;
  delegateItems: DelegationActivityItem[];
  /** `rows` subagent style: every delegation renders as its own card. */
  delegateCards: boolean;
  delegationStatuses: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings: ReadonlyMap<string, SubagentTiming>;
  onUserInteraction: () => void;
  /** `resolveAutoCollapseThinking`: folded reasoning stays folded by default. */
  collapseThinking: boolean;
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
  block, isLast, isActive, delegateCards, lastItem, topologyItem,
  delegateItems, delegationStatuses, delegationTimings, onUserInteraction,
  collapseThinking,
}: ActivityItemBlockProps) {
  return <>{block.items.map((item) => {
    const delegation = Boolean(isDelegationActivityItem(item));
    if (delegation && !delegateCards) {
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
      // Single-row style: each delegation is its own card, never an
      // expandable tool row; its transcript opens in the Work panel.
      if (delegateCards && delegation) {
        return <SubagentRowCard
          key={item.message.id}
          message={item.message}
          {...(item.delegate ? { delegate: item.delegate } : {})}
          delegationStatuses={delegationStatuses}
          delegationTimings={delegationTimings}
          onUserInteraction={onUserInteraction}
        />;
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
    // Reasoning folds once it stops streaming, unless the reader turned
    // `autoCollapseThinking` off; the row keeps its own explicit choice either
    // way.
    const streaming = isActive && item.message.status === "streaming";
    return <ThinkingRow
      key={`thinking-${item.message.id}`}
      message={item.message}
      streaming={streaming}
      autoOpen={thinkingRowStartsOpen({ streaming, collapseSettled: collapseThinking })}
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
    // A single card reads its own delegation from the turn-wide maps, so only
    // blocks that hold one re-render when another delegate settles.
    const ownsCards = context.delegateCards && block.items.some(isDelegationActivityItem);
    const delegationState = ownsTopology || ownsCards;
    return <ActivityItemBlock
      key={block.key}
      block={block}
      isLast={ownsLast && context.isLast}
      isActive={context.isActive}
      live={context.live}
      lastItem={ownsLast ? lastItem : undefined}
      delegateCards={context.delegateCards}
      topologyItem={ownsTopology ? topologyItem : undefined}
      delegateItems={ownsTopology ? context.delegateItems : undefined}
      delegationStatuses={delegationState ? context.delegationStatuses : undefined}
      delegationTimings={delegationState ? context.delegationTimings : undefined}
      onUserInteraction={context.onUserInteraction}
      collapseThinking={context.collapseThinking}
    />;
  })}</>;
});
