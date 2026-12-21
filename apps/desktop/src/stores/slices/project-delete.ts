import { projectKeyOf } from "../../lib/project-identity";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import { removeRecentProject } from "../../lib/recent-projects";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";

/** Normalize and deduplicate the paths returned by the host. */
export function collectDeletedProjectKeys(removedPaths: readonly string[] = []): string[] {
  const keys = new Set<string>();
  for (const raw of removedPaths) {
    const key = normalizeProjectPath(raw);
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * Activate the most recent remaining open project that still succeeds; if every
 * candidate fails (for example, a moved folder or offline remote host), fall
 * back to clearing the active workspace so deletion never aborts mid-cleanup.
 */
export async function activateFallbackOrClear(
  {
    get,
    runtime,
  }: {
    get: () => AppState;
    runtime: SessionRuntime;
  },
  candidates: readonly string[],
  intent: number,
): Promise<void> {
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    try {
      const workspace = await get().activateProject(candidate, {
        navigationIntent: intent,
      });
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      if (workspace) return;
    } catch {
      if (!runtime.navigationIntentIsCurrent(intent)) return;
    }
  }
  await get().clearProject({ navigationIntent: intent });
}

export function clearRecentProjectPaths(paths: readonly string[]): void {
  for (const target of paths) {
    try {
      removeRecentProject(target);
    } catch {
      // Recent projects are a best-effort renderer cache.
    }
  }
}

export async function closeDeletedProjectPaths(
  {
    get,
    set,
    runtime,
  }: {
    get: () => AppState;
    set: (updater: (state: AppState) => Partial<AppState>) => void;
    runtime: SessionRuntime;
  },
  keys: readonly string[],
): Promise<void> {
  const keySet = new Set(keys);
  const state = get();
  const activeKey = state.activeProjectPath ?? (state.workspace && projectKeyOf(state.workspace));
  const isRemoved = (path: string) => keySet.has(normalizeProjectPath(path) ?? "");
  const activeMatches = activeKey && isRemoved(activeKey);
  const remainingPaths = state.openProjectPaths.filter((path) => !isRemoved(path));
  set((current) => ({
    openProjectPaths: remainingPaths,
    openProjects: current.openProjects.filter((project) => !isRemoved(projectKeyOf(project))),
  }));
  if (activeMatches) {
    const intent = runtime.beginNavigationIntent();
    await activateFallbackOrClear({ get, runtime }, remainingPaths, intent);
  }
}
