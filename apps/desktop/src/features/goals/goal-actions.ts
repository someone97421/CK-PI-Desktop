import type { SessionGoal } from "@pi-desktop/shared";
import { goalsApi } from "./goals-api";
import { isGoalConflict, goalUpdateRequest, type GoalDraft } from "./goal-model";

export type GoalActionDeps = {
  updateGoal: (request: Parameters<typeof goalsApi.update>[0]) => Promise<SessionGoal | null>;
  setGoalStatus: (request: Parameters<typeof goalsApi.setStatus>[0]) => Promise<SessionGoal | null>;
  clearGoal: (sessionId: string) => Promise<unknown>;
};

/** The real bridge; tests pass their own. */
export const goalActionDeps: GoalActionDeps = {
  updateGoal: (request) => goalsApi.update(request),
  setGoalStatus: (request) => goalsApi.setStatus(request),
  clearGoal: (sessionId) => goalsApi.clear(sessionId),
};

export type GoalEditOutcome =
  /** The draft changed nothing; no call was made. */
  | { status: "unchanged" }
  /** The draft cannot be sent (blank objective, out-of-range budget). */
  | { status: "invalid" }
  /** Another writer moved the revision first; the bar asks to reload. */
  | { status: "conflict" }
  | { status: "saved"; goal: SessionGoal | null };

export async function saveGoalEdit(
  input: { goal: SessionGoal; draft: GoalDraft },
  deps: GoalActionDeps = goalActionDeps,
): Promise<GoalEditOutcome> {
  const request = goalUpdateRequest(input.goal, input.draft);
  if (request === "invalid") return { status: "invalid" };
  if (request === null) return { status: "unchanged" };
  try {
    return { status: "saved", goal: await deps.updateGoal(request) };
  } catch (error) {
    if (isGoalConflict(error)) return { status: "conflict" };
    throw error;
  }
}

/** Pause or resume the goal; both directions are a revision-checked swap. */
export async function setGoalPaused(
  goal: SessionGoal,
  paused: boolean,
  deps: GoalActionDeps = goalActionDeps,
): Promise<SessionGoal | null> {
  return deps.setGoalStatus({
    sessionId: goal.sessionId,
    status: paused ? "paused" : "active",
    expectedRevision: goal.revision,
  });
}

/** Forget the goal entirely. */
export async function clearGoal(goal: SessionGoal, deps: GoalActionDeps = goalActionDeps): Promise<void> {
  await deps.clearGoal(goal.sessionId);
}
