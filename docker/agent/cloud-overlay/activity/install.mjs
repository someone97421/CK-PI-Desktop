import { copyFileSync } from 'node:fs';

export function installActivity(replace) {
  const main = 'apps/desktop/electron/main/';
  copyFileSync(new URL('./cloud-activity.ts', import.meta.url), main + 'cloud-activity.ts');

  // hourly 按 now + 1h 排期；每次冷启动重新排期会让它永远推迟。迟到交给原有 due 的 90 秒窗口。
  const recover = `    // Restart starts from future occurrences; downtime never creates a burst.
    for task in super::list_tasks(db)? {
        if task.schedule.is_some() {
            reschedule(db, &task.id, now_ms())?;`;
  replace('crates/host-core/src/scheduled/automation.rs', recover, `    let now = now_ms();
    for task in super::list_tasks(db)? {
        if task.schedule.is_some() {
            if let Some(next) = task.next_run_at.as_deref().map(crate::db::ts_to_ms) {
                if task.cadence == "hourly" || next <= now { continue; }
            }
            reschedule(db, &task.id, now)?;`);

  // 由持有数据库的 host 提供只读摘要，管理中心不直接访问实例库。
  replace('crates/host-core/src/rpc/goals_rpc.rs', '        "goals.due" => {', `        "goals.cloudActivity" => {
            let (goal, busy): (Option<i64>, bool) = st.db.conn().query_row(
                "SELECT (SELECT MIN(next_due_at) FROM session_goal_state WHERE status = 'active'),
                        EXISTS(SELECT 1 FROM task_runs WHERE status = 'running') OR
                        EXISTS(SELECT 1 FROM mode_runs WHERE state = 'running' OR active_turn_id IS NOT NULL)",
                [], |row| Ok((row.get(0)?, row.get(1)?)),
            ).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let next = crate::scheduled::list_tasks(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .into_iter()
                .filter(|task| task.enabled && task.schedule.is_some() && task.cadence != "manual")
                .filter_map(|task| task.next_run_at.as_deref().map(crate::db::ts_to_ms))
                .chain(goal).min();
            return Ok(json!({ "busy": busy, "nextWakeAt": next }));
        }
        "goals.due" => {`);

  const size = '  size(sessionId: string): number {';
  replace('packages/agent-host/src/turn-queue.ts', size, `  hasQueuedTurns(): boolean {
    for (const queue of this.bySession.values()) if (queue.length) return true;
    return false;
  }

${size}`);
  const shutdown = 'registerShutdownHandlers({';
  replace(main + 'index.ts', shutdown, `import { bindCloudActivity } from "./cloud-activity";
bindCloudActivity(mainState, plugins, () =>
    activeTurns.size > 0 || sessionCoordination.turnFinalizations.size > 0 ||
    sessionCoordination.sessionOperationTails.size > 0 || scheduledRunsBySession.size > 0 ||
    claimedExecutionSessions.size > 0 || approvedExecutionIdsBySession.size > 0 ||
    dispatchingApprovedExecutions.size > 0 || pendingExecutionFinishes.size > 0 ||
    inFlightExecutionFinishes.size > 0 || persistenceOutbox.size() > 0 ||
    subagentContinuations.hasOutstandingWork() || plugins.hasVoiceRecording() ||
    updater.getState().status === 'downloading');
${shutdown}`);
}
