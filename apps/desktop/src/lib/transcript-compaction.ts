import type { ContextCompactionMark } from "@pi-desktop/shared";

export type TranscriptCompactionMark = ContextCompactionMark & { contextUsageMessageId?: string };

/** Row reuse and React memoization must agree, including on a text-only backfill. */
export function compactionMarksEqual(a: TranscriptCompactionMark, b: TranscriptCompactionMark): boolean {
  return a === b || (
    a.id === b.id && a.throughMessageId === b.throughMessageId &&
    a.generation === b.generation && a.summarized === b.summarized && a.fallback === b.fallback &&
    a.summaryTokens === b.summaryTokens && a.summary === b.summary && a.contextUsageMessageId === b.contextUsageMessageId &&
    a.summaryModelId === b.summaryModelId && a.summaryThinkingLevel === b.summaryThinkingLevel &&
    a.createdAt === b.createdAt && a.modelId === b.modelId && a.providerId === b.providerId
  );
}
