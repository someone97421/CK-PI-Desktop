import { useSyncExternalStore } from "react";
import type { PluginInlineViewChanged, PluginInlineViewMeta } from "@pi-desktop/shared";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";

const empty = { views: [] as PluginInlineViewMeta[], revision: 0, error: "" };
let snapshot = empty;
let generation = 0;
let dispose: (() => void) | undefined;
const listeners = new Set<() => void>();
const turnListeners = new Set<(event: PluginInlineViewChanged) => boolean>();

/** 所有卡片共用一个 IPC 订阅，刷新内容不重置目录或正在执行的操作。 */
export function subscribeInlineTurn(pluginId: string, sessionId: string, turnId: string, refreshTurn: () => void) {
  const listener = (event: PluginInlineViewChanged) => {
    if (event.pluginId !== pluginId || event.sessionId !== sessionId ||
      (event.turnId !== undefined && event.turnId !== turnId)) return false;
    refreshTurn();
    return true;
  };
  turnListeners.add(listener);
  return () => { turnListeners.delete(listener); };
}

function publish(next: typeof snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

async function refresh(keepMounted = false) {
  const request = ++generation;
  if (!keepMounted) publish({ views: [], revision: request, error: "" });
  try {
    const views = await api.listPluginInlineViews();
    // 未挂载的历史轮次也可能收到刷新，不应由此重挂载其他卡片。
    if (keepMounted && !snapshot.error && JSON.stringify(views) === JSON.stringify(snapshot.views)) return;
    if (request === generation) publish({ views, revision: request, error: "" });
  } catch (error) {
    if (request === generation && !keepMounted) publish({ views: [], revision: request, error: error instanceof Error ? error.message : String(error) });
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const offPlugin = api.onPluginChanged(() => { void refresh(); });
    const offTurn = api.onPluginInlineViewChanged((event) => {
      let matched = false;
      for (const notify of turnListeners) if (notify(event)) matched = true;
      // 插件可在首次连接后动态注册工具。仅在指定轮次尚无匹配视图时重读目录。
      if (!matched && event.turnId) void refresh(true);
    });
    const offWorkspace = useAppStore.subscribe((state, previous) => {
      if (state.workspace?.path !== previous.workspace?.path) void refresh();
    });
    dispose = () => { offPlugin(); offTurn(); offWorkspace(); };
    void refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      dispose?.();
      dispose = undefined;
      generation += 1;
      snapshot = empty;
    }
  };
}

/** 所有工具行共享一次贡献目录订阅；停用或重载时立即卸载旧内容。 */
export function usePluginInlineViews() {
  return useSyncExternalStore(subscribe, () => snapshot, () => empty);
}
