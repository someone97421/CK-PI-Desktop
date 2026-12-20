import { create } from "zustand";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";

/** 每个会话只发送一个停止请求；等待回执按执行键隔离。 */
export const useStops = create<{
  busy: Record<string, { ids?: readonly string[] } | undefined>;
  pending: Record<string, string[]>;
}>(() => ({ busy: {}, pending: {} }));

export function stopExecutionKey(id: string, execution: number) {
  return execution === 1 ? id : `${id}:${execution}`;
}

export async function requestSubagentStop(sessionId: string, expectedExecutions: Record<string, number>) {
  const state = useStops.getState();
  if (state.busy[sessionId]) return;
  const delegationIds = Object.keys(expectedExecutions);
  const key = (id: string) => stopExecutionKey(id, expectedExecutions[id]);
  const ids = delegationIds.map(key);
  if (!ids.length || ids.some(id => state.pending[sessionId]?.includes(id))) return;
  useStops.setState(state => ({ busy: { ...state.busy, [sessionId]: { ids } } }));
  try {
    const result = await api.stopSubagents({ sessionId, delegationIds, expectedExecutions });
    if (result.pending.length) {
      const keys = result.pending.filter(id => delegationIds.includes(id)).map(key);
      useStops.setState(state => ({ pending: {
        ...state.pending,
        [sessionId]: [...new Set([...(state.pending[sessionId] ?? []), ...keys])],
      } }));
    }
  } catch (error) {
    useAppStore.getState().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
  } finally {
    useStops.setState(state => {
      const busy = { ...state.busy };
      delete busy[sessionId];
      return { busy };
    });
  }
}
