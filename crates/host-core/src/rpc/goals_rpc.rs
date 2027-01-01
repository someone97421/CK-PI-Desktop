//! Thin adapter for the persisted autonomous goal (issue #1995): the
//! `goals.*` methods and the `goals.changed` notification. Every rule lives in
//! `crate::session_goals`; this module only parses, dispatches and announces.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{emit_notification, rpc_err, JsonRpcError};
use crate::db::now_ms;
use crate::session_goals::{self, SessionGoal, DUE_LIST_LIMIT};
use crate::state::AppState;

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(value)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))
}

/// `GOAL_*` and `MODE_*` failures keep their code as the wire `errorCode`; a
/// checkpoint drives a run, so its run failures must reach the client intact.
/// Anything else is an internal error.
pub(super) fn error(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message.split(':').next().unwrap_or_default().trim();
    if code == crate::task_slot::TASK_SLOT_OCCUPIED_CODE {
        return rpc_err(
            crate::task_slot::TASK_SLOT_OCCUPIED_RPC_CODE,
            message,
            crate::task_slot::TASK_SLOT_OCCUPIED_CODE,
        );
    }
    if code == "SESSION_NOT_FOUND" {
        return rpc_err(1007, message, "GOAL_SESSION_NOT_FOUND");
    }
    let known = code.starts_with("GOAL_") || code.starts_with("MODE_");
    if known && code.chars().all(|ch| ch.is_ascii_uppercase() || ch == '_') {
        let rpc_code = if code.ends_with("_NOT_FOUND") {
            1007
        } else {
            1002
        };
        let code = code.to_string();
        rpc_err(rpc_code, message, &code)
    } else {
        rpc_err(1000, message, "INTERNAL")
    }
}

fn goal_value(goal: Option<&SessionGoal>) -> Value {
    goal.map(SessionGoal::wire).unwrap_or(Value::Null)
}

/// `goals.changed { sessionId, goal }`; `goal` is null when the session has no
/// goal left after the change.
pub(super) async fn notify(
    tx: &mpsc::UnboundedSender<String>,
    session_id: &str,
    goal: Option<&SessionGoal>,
) {
    emit_notification(
        tx,
        "goals.changed",
        json!({ "sessionId": session_id, "goal": goal_value(goal) }),
    )
    .await;
}

/// The committed goal to announce after the state lock is released.
struct Announce {
    session_id: String,
    goal: Option<SessionGoal>,
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let mut guard = state.lock().await;
    let st = &mut *guard;
    let mut changed_run = None;
    let mut changed_task: Option<crate::session_experts::SessionTaskSlot> = None;
    let (response, announce) = match method {
        "goals.get" => {
            let p: session_goals::SessionParams = parse(params)?;
            let goal = session_goals::read_goal(&st.db, &p.session_id).map_err(error)?;
            return Ok(json!({ "goal": goal_value(goal.as_ref()) }));
        }
        "goals.start" => {
            let p: session_goals::StartParams = parse(params)?;
            let (slot, goal) = crate::task_slot::start_goal_with_budget(
                &st.db,
                &p.session_id,
                &p.objective,
                p.acceptance.as_deref(),
                p.budget,
            )
            .map_err(error)?;
            changed_task = Some(slot);
            let announce = Announce {
                session_id: goal.session_id.clone(),
                goal: Some(goal.clone()),
            };
            (json!({ "goal": goal.wire() }), announce)
        }
        "goals.update" => {
            let p: session_goals::UpdateParams = parse(params)?;
            let acceptance = p.acceptance.as_ref().map(|text| text.as_deref());
            let goal = session_goals::update_goal(
                &st.db,
                &p.session_id,
                p.expected_revision,
                p.objective.as_deref(),
                acceptance,
                p.max_turns,
                p.max_tokens,
            )
            .map_err(error)?;
            if p.objective.is_some() || p.acceptance.is_some() || p.max_turns.is_some() || p.max_tokens.is_some() {
                changed_run = crate::mode_runs::open_run(&st.db, &p.session_id)
                    .map_err(error)?
                    .filter(|r| goal.last_run_id.as_deref() == Some(r.id.as_str()));
            }
            let announce = Announce {
                session_id: goal.session_id.clone(),
                goal: Some(goal.clone()),
            };
            (json!({ "goal": goal.wire() }), announce)
        }
        "goals.setStatus" => {
            let p: session_goals::SetStatusParams = parse(params)?;
            if let Some(due) = &p.expected_due {
                due.check(&st.db, &p.session_id).map_err(error)?;
            }
            // `continue` is the run controller's answer, as in `modes.control`:
            // a resumed run that no turn holds needs Main to start its next turn.
            let change = session_goals::change_goal_status(
                &st.db,
                &p.session_id,
                p.status,
                p.expected_revision,
                p.expected_idle_run,
            )
            .map_err(error)?;
            changed_run = change.changed_run;
            changed_task = crate::task_slot::read_slot(st.db.conn(), &change.goal.session_id).ok();
            let announce = Announce {
                session_id: change.goal.session_id.clone(),
                goal: Some(change.goal.clone()),
            };
            (
                json!({
                    "goal": change.goal.wire(),
                    "run": changed_run.as_ref().map(|run| run.wire()),
                    "continue": change.continue_run,
                    "resumedRun": change.resumed_run,
                }),
                announce,
            )
        }
        "goals.clear" => {
            let p: session_goals::SessionParams = parse(params)?;
            let (_, run) =
                session_goals::clear_goal_and_run(&st.db, &p.session_id).map_err(error)?;
            changed_run = run;
            changed_task = crate::task_slot::read_slot(st.db.conn(), &p.session_id).ok();
            let announce = Announce {
                session_id: p.session_id,
                goal: None,
            };
            (json!({ "ok": true, "run": changed_run.as_ref().map(|run| run.wire()), "continue": false }), announce)
        }
        "goals.checkpoint" => {
            let p: session_goals::CheckpointParams = parse(params)?;
            let checkpoint = session_goals::checkpoint_goal(&st.db, p).map_err(error)?;
            changed_run = Some(checkpoint.run.clone());
            changed_task =
                crate::task_slot::read_slot(st.db.conn(), &checkpoint.goal.session_id).ok();
            let announce = Announce {
                session_id: checkpoint.goal.session_id.clone(),
                goal: Some(checkpoint.goal.clone()),
            };
            (
                json!({ "goal": checkpoint.goal.wire(), "run": checkpoint.run.wire(), "continue": false }),
                announce,
            )
        }
        "goals.setNextDue" => {
            let p: session_goals::SetDueParams = parse(params)?;
            if let Some(due) = &p.expected_due {
                due.check(&st.db, &p.session_id).map_err(error)?;
            } else if let Some(expected) = p.expected_next_due_at {
                let current = session_goals::read_goal(&st.db, &p.session_id).map_err(error)?;
                if current.as_ref().map(|goal| goal.next_due_at) != Some(expected) {
                    return Ok(json!({ "goal": goal_value(current.as_ref()) }));
                }
            }
            let goal = session_goals::set_goal_next_due(&st.db, &p.session_id, p.next_due_at)
                .map_err(error)?;
            let announce = Announce {
                session_id: goal.session_id.clone(),
                goal: Some(goal.clone()),
            };
            (json!({ "goal": goal.wire() }), announce)
        }
        "goals.resumeDue" => {
            let result = session_goals::resume_due(&st.db, parse(params)?).map_err(error)?;
            drop(guard);
            if let Some(run) = result.changed_run {
                super::modes_rpc::notify(tx, &run).await;
            }
            return Ok(json!({ "continue": result.continue_run }));
        }
        "goals.cloudActivity" => {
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
                .chain(goal)
                .min();
            return Ok(json!({ "busy": busy, "nextWakeAt": next }));
        }
        "goals.due" => {
            // Read-only: Main polls this from its existing tick and owns the
            // dispatch, so nothing is announced here.
            let due =
                session_goals::list_due_goals(&st.db, now_ms(), DUE_LIST_LIMIT).map_err(error)?;
            let goals: Vec<Value> = due.iter().map(SessionGoal::wire).collect();
            return Ok(json!({ "goals": goals }));
        }
        _ => {
            return Err(rpc_err(
                -32601,
                format!("method not found: {method}"),
                "NOT_FOUND",
            ))
        }
    };
    drop(guard);
    if let Some(run) = changed_run.as_ref() {
        crate::rpc::modes_rpc::notify(tx, run).await;
    }
    if let Some(task) = changed_task.as_ref() {
        emit_notification(
            tx,
            "task.changed",
            json!({ "sessionId": announce.session_id, "task": task }),
        )
        .await;
    }
    notify(tx, &announce.session_id, announce.goal.as_ref()).await;
    Ok(response)
}
