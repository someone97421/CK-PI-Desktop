import { ChevronDown, ChevronUp, Pause, Pencil, Play, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isSessionGoalClosed } from "@pi-desktop/shared";
import type { ModeControlAction, ModeResolveAction, ModeRun, SessionGoal } from "@pi-desktop/shared";
import { Badge, Button, TooltipButton } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";
import { ModeRunActions, ModeRunStatusPanel, MODE_RUN_STATE_TONES, useSessionModeRun } from "../modes/ModeRunStatusBar";
import { ModeRunElapsed } from "../modes/ModeRunElapsed";
import { modesApi } from "../modes/modes-api";
import { applyRunUpdate, refreshModeRun } from "../modes/modes-sync";
import {
  modeControlRequest, modeErrorMessage, modeResolveRequest, modeRunControls,
  modeRunRounds, modeRunStateKey, MODE_RUN_STATE_LABEL_KEYS,
} from "../modes/mode-run-model";
import { clearGoal, saveGoalEdit, setGoalPaused } from "./goal-actions";
import {
  GOAL_STATUS_LABEL_KEYS,
  goalControls,
  goalErrorCode,
  goalErrorMessage,
  goalTurns,
  type GoalDraft,
} from "./goal-model";
import { useGoalsStore } from "./goals-store";
import { applyGoalUpdate, refreshSessionGoal } from "./goals-sync";
import { GoalEditForm } from "./GoalEditForm";
import "../../styles/goals.css";

const STATUS_TONES = {
  active: "success",
  paused: "neutral",
  achieved: "success",
  abandoned: "neutral",
} as const;

/** Reads the session's goal when the session opens; `goals.changed` keeps it. */
export function useSessionGoal(sessionId: string | null | undefined): SessionGoal | null {
  const goal = useGoalsStore((state) => (sessionId ? state.goals[sessionId] ?? null : null));
  useEffect(() => {
    if (!sessionId) return;
    void refreshSessionGoal(sessionId).catch((error: unknown) => {
      console.warn("[goals] goal load failed", error);
    });
  }, [sessionId]);
  return goal;
}

/**
 * The session's durable goal, attached above the composer (issue #1995).
 *
 * Starting a goal stays the Goal-mode send in the composer.
 */
export function GoalBar({ sessionId, goal }: { sessionId: string; goal: SessionGoal | null }) {
  const run = useSessionModeRun(sessionId);
  const goalRun = run?.modeId === "goal" && run.id === goal?.lastRunId ? run : null;
  return (
    <>
      {goal ? <GoalBarPanel key={sessionId} goal={goal} run={isSessionGoalClosed(goal.status) ? null : goalRun} /> : null}
      {run && !goalRun ? <ModeRunStatusPanel key={run.id} run={run} /> : null}
    </>
  );
}

export function GoalBarPanel({ goal, run: activeRun, defaultExpanded = false }: { goal: SessionGoal; run?: ModeRun | null; defaultExpanded?: boolean }) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<"clear" | "stop" | "remove" | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const detailsId = useId();
  const controls = goalControls(goal);
  const runControls = activeRun ? modeRunControls(activeRun) : null;
  const runState = activeRun ? modeRunStateKey(activeRun) : null;
  const runRounds = activeRun ? modeRunRounds(activeRun) : null;
  const turns = goalTurns(goal);

  // A new revision is a new decision point: an armed Clear does not carry over.
  useEffect(() => setConfirm(null), [goal.revision, activeRun?.id, activeRun?.revision]);

  const act = async (request: () => Promise<void>): Promise<void> => {
    // One request per decision: a double click must not send a second one.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await request();
    } catch (error) {
      const format = goalErrorCode(error)?.startsWith("MODE_") ? modeErrorMessage : goalErrorMessage;
      showToast(format(t, error), { variant: "error" });
      if (activeRun) void refreshModeRun(goal.sessionId).catch(() => undefined);
      void refreshSessionGoal(goal.sessionId).catch(() => undefined);
    } finally {
      inFlight.current = false;
      setBusy(false);
      setConfirm(null);
    }
  };

  const runAction = (action: ModeControlAction | ModeResolveAction) => act(async () => {
    if (!activeRun) return;
    const result = action === "approve" || action === "reject"
      ? await modesApi.resolveRun(modeResolveRequest(activeRun, action))
      : await modesApi.controlRun(modeControlRequest(activeRun, action));
    applyRunUpdate(goal.sessionId, result.run);
  });

  const togglePause = (paused: boolean) => {
    // 目标状态未变时宿主不会联动运行，例如目标仍活跃但运行被阻塞。
    if (activeRun && paused === (goal.status === "paused")) return runAction(paused ? "pause" : "resume");
    return act(async () => {
      const updated = await setGoalPaused(goal, paused);
      if (updated) applyGoalUpdate(goal.sessionId, updated);
    });
  };

  const clear = () =>
    act(async () => {
      await clearGoal(goal);
      await refreshSessionGoal(goal.sessionId);
    });

  const save = (draft: GoalDraft) =>
    act(async () => {
      const outcome = await saveGoalEdit({ goal, draft });
      if (outcome.status === "conflict") {
        setConflict(true);
        return;
      }
      setConflict(false);
      setEditing(false);
      if (outcome.status === "saved") applyGoalUpdate(goal.sessionId, outcome.goal);
    });

  const reload = () =>
    act(async () => {
      await refreshSessionGoal(goal.sessionId);
      setConflict(false);
      setEditing(false);
    });

  const goalButtons = (
    <>
      {(runControls ?? controls).pause ? (
        <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.pause")} disabled={busy} onClick={() => void togglePause(true)}>
          <Pause size={14} aria-hidden="true" />
        </TooltipButton>
      ) : null}
      {(runControls ?? controls).resume ? (
        <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.resume")} disabled={busy} onClick={() => void togglePause(false)}>
          <Play size={14} aria-hidden="true" />
        </TooltipButton>
      ) : null}
      {controls.edit && !editing ? (
        <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.edit")} disabled={busy}
          onClick={() => { setEditing(true); setExpanded(true); }}>
          <Pencil size={14} aria-hidden="true" />
        </TooltipButton>
      ) : null}
      {controls.expand ? (
        <TooltipButton className="icon-btn icon-btn-square" tooltip={expanded ? t("goalBar.collapse") : t("goalBar.expand")}
          aria-expanded={expanded} aria-controls={detailsId} disabled={busy} onClick={() => setExpanded((current) => !current)}>
          {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </TooltipButton>
      ) : null}
      {controls.clear ? (
        <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.clear")} disabled={busy} onClick={() => setConfirm("clear")}>
          <Trash2 size={14} aria-hidden="true" />
        </TooltipButton>
      ) : null}
    </>
  );

  return (
    <section
      className="goal-bar"
      role="region"
      aria-label={t("goalBar.region")}
      aria-busy={busy}
      data-status={goal.status}
      data-run-state={activeRun ? runState : undefined}
      data-testid="goal-bar"
    >
      <div className="goal-bar-summary">
        <span className="goal-bar-dot" aria-hidden="true" />
        <Badge tone={runState ? MODE_RUN_STATE_TONES[runState] : STATUS_TONES[goal.status]} className="goal-bar-status">
          {activeRun && runState ? t(MODE_RUN_STATE_LABEL_KEYS[runState]) : t(GOAL_STATUS_LABEL_KEYS[goal.status])}
        </Badge>
        <span className="goal-bar-objective" title={goal.objective}>
          {goal.objective}
        </span>
        {activeRun && runState && runRounds ? (
          <>
            <span className="goal-bar-run-stage" title={t("modes.run.stage")}>{activeRun.stageId}</span>
            <span className="goal-bar-turns">{t("modes.run.rounds", { completed: runRounds.completed, max: runRounds.max })}</span>
            <ModeRunElapsed run={activeRun} />
            {activeRun.lastError ? <span className="mode-run-error" title={activeRun.lastError}>{t("modes.run.lastError", { message: activeRun.lastError })}</span> : null}
          </>
        ) : (
          <span className="goal-bar-turns">{turns.max === null ? t("goalBar.turnsUsed", { used: turns.used }) : t("goalBar.turns", { used: turns.used, max: turns.max })}</span>
        )}
      </div>
      <div className="goal-bar-actions">
        {confirm === "clear" ? (
          <>
            <span className="goal-bar-confirm" role="alert">
              {t("goalBar.clearConfirm")}
            </span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(null)}>
              {t("goalBar.cancel")}
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void clear()}>
              {t("goalBar.clearConfirmAction")}
            </Button>
          </>
        ) : runControls ? (
          <ModeRunActions controls={runControls} busy={busy} confirm={confirm} setConfirm={setConfirm} control={runAction} resolve={runAction}>
            {goalButtons}
          </ModeRunActions>
        ) : goalButtons}
      </div>
      {expanded ? (
        <div className="goal-bar-details" id={detailsId}>
          <dl className="goal-bar-facts">
            <div className="goal-bar-fact">
              <dt>{t("goalBar.objective")}</dt>
              <dd className="goal-bar-objective-full">{goal.objective}</dd>
            </div>
            {goal.acceptance ? (
              <div className="goal-bar-fact">
                <dt>{t("goalBar.acceptance")}</dt>
                <dd className="goal-bar-acceptance">{goal.acceptance}</dd>
              </div>
            ) : null}
            <div className="goal-bar-fact">
              <dt>{t("goalBar.maxTurns")}</dt>
              <dd>{goal.maxTurns ?? t("goalBar.unlimited")}</dd>
            </div>
            <div className="goal-bar-fact">
              <dt>{t("goalBar.maxTokens")}</dt>
              <dd>{goal.maxTokens ?? t("goalBar.unlimited")}</dd>
            </div>
            <div className="goal-bar-fact">
              <dt>{t("goalBar.usage")}</dt>
              <dd>
                {turns.max === null
                  ? t("goalBar.turnsUsed", { used: turns.used })
                  : t("goalBar.turns", { used: turns.used, max: turns.max })}
                {" · "}
                {t("goalBar.tokensUsed", { used: goal.tokensUsed })}
              </dd>
            </div>
          </dl>
          {/* The Host audits the checkpoint structurally; it never verifies that
              the work was actually done, and the bar must not imply otherwise. */}
          <p className="goal-bar-evidence">{t("goalBar.evidenceNote")}</p>
        </div>
      ) : null}
      {editing ? (
        <GoalEditForm
          goal={goal}
          busy={busy}
          conflict={conflict}
          onSave={(draft) => void save(draft)}
          onCancel={() => {
            setEditing(false);
            setConflict(false);
          }}
          onReload={reload}
        />
      ) : null}
    </section>
  );
}
