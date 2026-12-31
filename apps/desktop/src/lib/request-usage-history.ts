import type { SessionDetail, UiMessage } from "@pi-desktop/shared";
import { buildTranscriptEntries } from "./assistant-turns";
import { continuationSource } from "./continuation-source";
import { getRequestSummary, type AssistantTurnSummary } from "./transcript-summary";

export type RequestUsage = Pick<AssistantTurnSummary,
  "usage" | "mainUsage" | "usageByModel" | "streamRate" | "legacyUsage" | "incomplete" | "taskSegments">;

type UsagePage = Pick<SessionDetail, "messages" | "messageStart" | "hasMoreBefore">;
const turnOf = (row: UiMessage) => row.turnId ?? row.taskId ?? row.task?.id;

/** 从末次交付沿自动续轮的来源回溯；不按相邻关系拼接不相关的用户问题。 */
export async function loadRequestUsage(
  taskId: string,
  page: UsagePage,
  readBefore: (before: number) => Promise<UsagePage | undefined>,
  signal: AbortSignal,
): Promise<RequestUsage | undefined> {
  const rows: UiMessage[] = [];
  let root = taskId;
  let seenRoot = false;
  let index = page.messages.findLastIndex(row => turnOf(row) === taskId);
  if (index < 0) return;
  pages: while (!signal.aborted) {
    for (; index >= 0; --index) {
      const row = page.messages[index];
      if (row.parentToolCallId || row.nestedParentToolCallId) continue;
      const id = turnOf(row);
      // 计划执行等入口没有提问行。遇到前一个独立回合就停止，不回扫整个会话。
      if (seenRoot && id && id !== root) break pages;
      const source = continuationSource(row);
      if (id === root) {
        seenRoot = !source;
        if (source) root = source.requestId;
        if (row.role === "user" && !row.steering) {
          rows.push(row);
          break pages;
        }
      }
      if (source || (row.role === "assistant" && (row.usage || row.task))) rows.push(row);
    }
    if (!page.hasMoreBefore || !page.messageStart) break;
    const previous = await readBefore(page.messageStart);
    if (!previous || (previous.messageStart ?? 0) >= page.messageStart) return;
    page = previous;
    index = page.messages.length - 1;
  }
  if (signal.aborted || !seenRoot) return;
  const { entries } = buildTranscriptEntries(rows.reverse());
  const last = entries.find(entry => entry.kind === "assistant-turn" && entry.task?.id === taskId);
  if (last?.kind !== "assistant-turn") return;
  const { usage, mainUsage, usageByModel, streamRate, legacyUsage, incomplete, taskSegments } = getRequestSummary(last);
  return { usage, mainUsage, usageByModel, streamRate, legacyUsage, incomplete, taskSegments };
}
