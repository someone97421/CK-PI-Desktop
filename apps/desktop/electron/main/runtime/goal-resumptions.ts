import type { GoalDueResult, ModeRunResult, SessionGoal } from "@pi-desktop/shared";

/** Model-facing content of a Host-started resumption; the stage brief carries the rest. */
export const GOAL_RESUME_CONTENT =
  "The goal's waiting period is over. Continue the objective from the goal artifact and the stage brief.";

const RETRIABLE_ERRORS = new Set([
  "AGENT_BUSY",
  "AGENT_UNAVAILABLE",
  "HOST_UNAVAILABLE",
  "MODE_CLAIM_REJECTED",
  "MODE_CONTINUATION_SKIPPED",
  "MODE_REVISION_CONFLICT",
  "MODE_RUN_ACTIVE",
]);

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}

function errorCode(error: unknown): string | undefined {
  const failure = error as { data?: { errorCode?: string }; errorCode?: string } | null;
  return failure?.data?.errorCode ?? failure?.errorCode;
}

export function createGoalResumptions(options: {
  getHost: () => Host | null;
  startContinuation: (sessionId: string, runId: string, nextDueAt: number) => Promise<unknown>;
  report: (error: unknown) => void;
  isQuitting: () => boolean;
}): { tick: () => Promise<void> } {
  const inFlight = new Set<string>();
  const isCurrent = (host: Host) => !options.isQuitting() && options.getHost() === host;

  async function resume(host: Host, goal: SessionGoal, expectedNextDueAt: number): Promise<void> {
    const { sessionId } = goal;
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
    if (!isCurrent(host)) return;
    if (!run || run.modeId !== "goal" || run.id !== goal.lastRunId) {
      throw failure("MODE_RUN_NOT_FOUND", "the checkpoint's Goal run is no longer open");
    }
    if (run.activeTurnId) throw failure("MODE_CLAIM_REJECTED", "the goal run is busy");
    if (run.state === "paused") {
      await host.call("modes.control", {
        sessionId,
        runId: run.id,
        expectedRevision: run.revision,
        action: "resume",
      });
    } else if (run.state !== "running") {
      throw failure("MODE_RUN_CLOSED", `the goal run is ${run.state}`);
    }
    if (!isCurrent(host)) return;
    await options.startContinuation(sessionId, run.id, expectedNextDueAt);
    if (!isCurrent(host)) return;
    // A fast checkpoint in the new turn may already have set another deadline.
    await host.call("goals.setNextDue", { sessionId, nextDueAt: null, expectedNextDueAt }).catch(options.report);
  }

  return {
    async tick(): Promise<void> {
      const host = options.getHost();
      if (!host || options.isQuitting()) return;
      const { goals } = await host.call<GoalDueResult>("goals.due");
      for (const goal of goals) {
        if (!isCurrent(host)) return;
        if (goal.nextDueAt === null || inFlight.has(goal.sessionId)) continue;
        inFlight.add(goal.sessionId);
        try {
          await resume(host, goal, goal.nextDueAt);
        } catch (error) {
          options.report(error);
          // An expired deadline is already due on the next tick. Do not rewrite
          // it on a transient failure or overwrite a concurrent user decision.
          if (isCurrent(host) && !RETRIABLE_ERRORS.has(errorCode(error) ?? "")) {
            await host.call("goals.setStatus", {
              sessionId: goal.sessionId,
              status: "paused",
              expectedRevision: goal.revision,
            }).catch(options.report);
          }
        } finally {
          inFlight.delete(goal.sessionId);
        }
      }
    },
  };
}
