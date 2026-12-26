import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import type { AssistantTurnEntry } from "../../../lib/assistant-turns";
import { loadRequestUsage, type RequestUsage } from "../../../lib/request-usage-history";
import { useAppStore } from "../../../stores/app-store";

/** 仅当分页截断了已完成请求时补齐统计，不改变聊天记录的阅读窗口。 */
export function useRequestUsage(sessionId: string, entry: AssistantTurnEntry, current: RequestUsage) {
  const taskId = !entry.continues && entry.task?.status !== "running" ? entry.task?.id : undefined;
  const root = entry.earlierSegments?.find(segment => segment.task) ?? entry;
  const truncated = taskId && !root.sourceMessages?.some(row => row.role === "user" && !row.steering);
  const before = useAppStore(state => {
    if (!truncated) return;
    const page = state.transcriptViews[sessionId] ?? state.sessionHistory[sessionId];
    return page?.hasMoreBefore ? page.messageStart : undefined;
  });
  const active = useAppStore(state => Boolean(before) && state.activeSessionId === sessionId);
  const key = before && `${sessionId}:${taskId}:${before}:${current.usage?.totalTokens}`;
  const [loaded, setLoaded] = useState<{ key: string; result?: RequestUsage }>();
  useEffect(() => {
    if (!active || !key || !taskId || !before) return;
    const state = useAppStore.getState();
    if (state.activeSessionId !== sessionId) return;
    const messages = state.transcriptViews[sessionId]?.messages ?? state.messages;
    const controller = new AbortController();
    const finish = (result?: RequestUsage) => {
      if (!controller.signal.aborted) setLoaded({ key, result });
    };
    void loadRequestUsage(taskId, { messages, messageStart: before, hasMoreBefore: true }, async messageBefore => {
      const { session } = await api.getSession(sessionId, { messageBefore, messageLimit: 500, contentLimit: 256 });
      return session ?? undefined;
    }, controller.signal).then(finish, () => finish());
    return () => controller.abort();
  }, [active, key, before, sessionId, taskId]);
  if (!key) return current;
  if (loaded?.key === key && loaded.result?.usage) return loaded.result;
  // 历史未补齐时不能把未加载的主代理消息误标为子代理消耗。
  return { ...current, mainUsage: undefined, incomplete: true };
}
