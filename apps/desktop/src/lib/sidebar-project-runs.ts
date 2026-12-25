/**
 * Sidebar project "running" affordance resolution.
 *
 * A project group header must answer "is anything under me actually
 * running?" while the group is collapsed, so the signal cannot live only on
 * the session rows: `.sidebar-session-group-body.project.collapsed` folds to
 * `0fr` and goes `inert`, which hides every row-level status dot.
 *
 * This module classifies projects with live work independently of rendering.
 */

/** 仅供状态展示；后台工作不占用主轮次的交互控制。 */
export function sidebarRunningSessions(
  turns: Readonly<Record<string, boolean>>,
  { bySession, runningBashBySession }: {
    bySession: Readonly<Record<string, readonly { status: string; issue?: string }[]>>;
    runningBashBySession: Readonly<Record<string, number>>;
  },
): Record<string, boolean> {
  const running = { ...turns };
  for (const [id, agents] of Object.entries(bySession)) {
    if (agents.some((agent) => agent.status === "running" && agent.issue !== "outcome_unconfirmed")) running[id] = true;
  }
  for (const [id, count] of Object.entries(runningBashBySession)) {
    if (count > 0) running[id] = true;
  }
  return running;
}

/** Live counts for one project group, local or remote. */
export type ProjectRunSummary = {
  /** 主轮次或后台任务仍在运行的会话数。 */
  running: number;
  /** Sessions blocked on a permission prompt. */
  waiting: number;
  /** Sessions shown under this project (used for the `n / total` read). */
  total: number;
};

export const EMPTY_PROJECT_RUN_SUMMARY: ProjectRunSummary = {
  running: 0,
  waiting: 0,
  total: 0,
};

/** Minimal session shape needed to classify one row. */
export type ProjectRunSession = { id: string };

/**
 * Classify one project's sessions. `runningSessions` and `pendingPermissions`
 * are keyed by session id, matching the store's shape.
 */
export function summarizeProjectRuns(
  sessions: readonly ProjectRunSession[],
  runningSessions: Record<string, boolean | undefined>,
  pendingPermissions: Record<string, readonly unknown[] | undefined>,
): ProjectRunSummary {
  let running = 0;
  let waiting = 0;
  for (const session of sessions) {
    if ((pendingPermissions[session.id]?.length ?? 0) > 0) {
      waiting += 1;
    } else if (runningSessions[session.id]) {
      running += 1;
    }
  }
  return { running, waiting, total: sessions.length };
}

/** True when the group deserves an affordance at all. */
export function projectRunSummaryIsLive(summary: ProjectRunSummary): boolean {
  return summary.running > 0 || summary.waiting > 0;
}

/** Total live sessions across every group; drives the section-level summary. */
export function totalRunningProjects(
  summaries: readonly ProjectRunSummary[],
): number {
  return summaries.reduce(
    (count, summary) => count + (projectRunSummaryIsLive(summary) ? 1 : 0),
    0,
  );
}
