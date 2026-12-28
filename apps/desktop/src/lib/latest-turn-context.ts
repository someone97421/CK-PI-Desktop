import type {
  ContextCompactionMark,
  MessageUsage,
  LiveContextWindowEntry,
  ModelInfo,
  ProviderPublic,
  StreamRate,
  UiMessage,
} from "@pi-desktop/shared";
import { DEFAULT_CONTEXT_WINDOW, resolveContextCapacity } from "./context-usage";
import { getSessionMessageSnapshot } from "./session-transcript-updates";
import { getTranscriptProjection } from "./transcript-projection";
import { getRequestSummary } from "./transcript-summary";

export type LatestTurnContextInspector = {
  usage: MessageUsage;
  turnUsage: MessageUsage;
  legacyUsage?: MessageUsage[];
  contextWindow: number;
  ceilingContextWindow?: number;
  contextWindowPercent?: number;
  inputLimit?: number;
  maxOutput?: number;
  contextWindowEstimated?: boolean;
  tools: UiMessage[];
  responseDurationMs?: number;
  streamRate?: StreamRate;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  /**
   * Estimated context after the newest compaction, present only while no
   * request after that compaction has reported usage (#2015).
   */
  compactedContextTokens?: number;
};

const inspectors = new WeakMap<object, LatestTurnContextInspector>();

function sameUsage(previous: MessageUsage, next: MessageUsage): boolean {
  return previous === next || (
    Object.keys(previous).length === Object.keys(next).length &&
    Object.keys(next).every((key) => previous[key as keyof MessageUsage] === next[key as keyof MessageUsage])
  );
}

/** The composer shares the transcript projection for the newest parent usage. */
export function latestTurnContextInspector(
  messages: UiMessage[],
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
  compactions?: readonly (ContextCompactionMark & { contextUsageMessageId?: string })[],
  currentModel?: { providerId?: string; modelId?: string },
  liveContextWindows?: Record<string, LiveContextWindowEntry>,
): LatestTurnContextInspector | undefined {
  const compaction = compactions?.at(-1);
  let latestUsageMessage: UiMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "assistant" && message.status !== "streaming" && message.usage &&
        !message.parentToolCallId && !message.nestedParentToolCallId) {
      latestUsageMessage = message;
      break;
    }
  }
  if (!latestUsageMessage?.usage) return undefined;
  const latestUsage = latestUsageMessage.usage;
  const snapshot = getSessionMessageSnapshot(messages);
  const compactionIndex = compaction ? snapshot.positions.get(compaction.throughMessageId) : undefined;
  const latestUsageIndex = snapshot.positions.get(latestUsageMessage.id);
  let usesCompactedContext = compaction?.contextUsageMessageId !== undefined
    ? compaction.contextUsageMessageId === latestUsageMessage.id
    : compactionIndex !== undefined && latestUsageIndex !== undefined && compactionIndex >= latestUsageIndex;
  // Failed or stopped replies may follow the checkpoint because they never entered model history.
  if (!usesCompactedContext && compaction?.contextUsageMessageId === undefined &&
    compaction?.createdAt && compactionIndex !== undefined && latestUsageMessage.role === "assistant") {
    const { status, isError, error, createdAt } = latestUsageMessage;
    usesCompactedContext = Boolean(status === "error" || status === "aborted" || isError || error) &&
      Date.parse(createdAt) < Date.parse(compaction.createdAt);
  }
  const compactedContextTokens = usesCompactedContext ? compaction?.contextTokens : undefined;
  const windowModel = compactedContextTokens !== undefined
    ? compaction?.providerId && compaction.modelId
      ? compaction
      : currentModel?.providerId && currentModel.modelId
        ? currentModel
        : latestUsageMessage
    : latestUsageMessage;
  const current = currentModel?.providerId && currentModel.modelId
    ? resolveContextCapacity(currentModel.providerId, currentModel.modelId, providerModels, providers, liveContextWindows)
    : undefined;
  const previousModelCapacity = resolveContextCapacity(
    windowModel?.providerId, windowModel?.modelId, providerModels, providers, liveContextWindows,
  );
  const capacity = current && (current.capped || previousModelCapacity?.capped) ? current : previousModelCapacity;
  const effectiveContextWindow = capacity?.effectiveWindow;

  const { entries } = getTranscriptProjection(messages, compactions);
  let latestTurn: ReturnType<typeof getRequestSummary> | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind !== "assistant-turn") continue;
    const summary = getRequestSummary(entry);
    if (summary.latestUsageMessage?.id === latestUsageMessage.id ||
        entry.modelMessages?.some(row => row.id === latestUsageMessage.id)) {
      latestTurn = summary;
      break;
    }
  }
  const result: LatestTurnContextInspector = {
    usage: latestUsage,
    turnUsage: latestTurn?.usage ?? latestUsage,
    legacyUsage: latestTurn?.legacyUsage,
    contextWindow: effectiveContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    inputLimit: capacity?.inputLimit,
    maxOutput: capacity?.maxOutput,
    ...(capacity?.capped ? { ceilingContextWindow: capacity.ceiling, contextWindowPercent: capacity.percent } : {}),
    ...(effectiveContextWindow === undefined ? { contextWindowEstimated: true } : {}),
    tools: latestTurn?.tools ?? [],
    responseDurationMs: latestTurn?.responseDurationMs,
    streamRate: latestTurn?.streamRate,
    responseOutputTokens: latestTurn?.responseOutputTokens,
    responseOutputEstimated: latestTurn?.responseOutputEstimated ?? false,
    ...(compactedContextTokens !== undefined ? { compactedContextTokens } : {}),
  };
  const previous = inspectors.get(snapshot.owner);
  if (previous && previous.usage === result.usage &&
    sameUsage(previous.turnUsage, result.turnUsage) &&
    previous.legacyUsage?.length === result.legacyUsage?.length &&
    (!previous.legacyUsage || previous.legacyUsage.every((record, index) => record === result.legacyUsage?.[index])) &&
    previous.contextWindow === result.contextWindow &&
    previous.maxOutput === result.maxOutput &&
    previous.inputLimit === result.inputLimit && previous.ceilingContextWindow === result.ceilingContextWindow &&
    previous.contextWindowPercent === result.contextWindowPercent &&
    previous.contextWindowEstimated === result.contextWindowEstimated &&
    previous.compactedContextTokens === result.compactedContextTokens &&
    previous.responseDurationMs === result.responseDurationMs &&
    previous.streamRate?.tps === result.streamRate?.tps &&
    previous.streamRate?.estimated === result.streamRate?.estimated &&
    previous.responseOutputTokens === result.responseOutputTokens &&
    previous.responseOutputEstimated === result.responseOutputEstimated &&
    previous.tools.length === result.tools.length &&
    previous.tools.every((tool, index) => tool === result.tools[index])
  ) return previous;
  inspectors.set(snapshot.owner, result);
  return result;
}
