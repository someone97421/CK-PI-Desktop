//! The Goal layer on top of a run (issue #1995): the model's checkpoint
//! (`GoalCheckpoint` → `goals.checkpoint`) and the structural evidence audit a
//! Goal completion must pass. Neither replaces the run state machine nor the
//! configured exit gates.

use std::collections::BTreeMap;

use serde_json::json;

use super::model::*;
use super::repository;
use super::snapshot_tests::goal_snapshot;
use super::tests::{
    claim, complete, configure, control_run, fixture, session, settle, start_run, Fixture,
};
use super::*;
use crate::db::now_ms;
use crate::session_goals::{self, CheckpointParams, GoalBudget, GoalStatus};

/// The wire `errorCode` a failure maps to, without its detail.
fn code(error: &anyhow::Error) -> String {
    error
        .to_string()
        .split(':')
        .next()
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn goal_session(fx: &Fixture) -> String {
    goal_session_with_budget(fx, GoalBudget::default())
}

fn goal_session_with_budget(fx: &Fixture, budget: GoalBudget) -> String {
    let sid = session(fx, "agent");
    configure(&fx.db, &sid, "goal", Some(&goal_snapshot())).unwrap();
    session_goals::start_goal(&fx.db, &sid, "Make the suite pass", None, budget).unwrap();
    sid
}

#[test]
fn pending_plan_blocks_both_goal_start_paths_even_without_a_plan_slot() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    configure(&fx.db, &sid, "goal", Some(&goal_snapshot())).unwrap();
    fx.db.conn().execute(
        "INSERT INTO plan_approvals (request_id, session_id, turn_id, tool_call_id, kind,
            plan_json, title, question, status, created_at, updated_at, expires_at, version)
         VALUES ('pending', ?1, 't1', 'tc1', 'plan', '# P', 'T', 'Q', 'pending', 1, 1, 9999999999999, 1)",
        [&sid],
    ).unwrap();
    let params = || StartParams {
        session_id: sid.clone(), input: "ship it".into(), turn_id: "turn".into(),
        bind_existing_goal: false,
    };
    for result in [
        start(&fx.db, &fx.workspace, params()),
        start_goal(&fx.db, &fx.workspace, params(), &goal_snapshot()),
    ] {
        assert_eq!(code(&result.err().unwrap()), "TASK_SLOT_OCCUPIED");
    }
    assert!(repository::open_run(fx.db.conn(), &sid).unwrap().is_none());
}

fn checkpoint(
    fx: &Fixture,
    session_id: &str,
    run_id: &str,
    turn_id: &str,
    note: Option<&str>,
    resume_in_minutes: Option<i64>,
) -> anyhow::Result<session_goals::GoalCheckpoint> {
    session_goals::checkpoint_goal(
        &fx.db,
        CheckpointParams {
            session_id: session_id.into(),
            run_id: run_id.into(),
            turn_id: turn_id.into(),
            note: note.map(str::to_string),
            resume_in_minutes,
        },
    )
}

fn artifact(markdown: &str) -> Option<BTreeMap<String, String>> {
    Some(BTreeMap::from([("goal".to_string(), markdown.to_string())]))
}

/// `(action, gate_index, passed, evidence)` of every gate the Host recorded.
fn gate_rows(fx: &Fixture, run_id: &str) -> Vec<(String, i64, Option<i64>, Option<String>)> {
    let conn = fx.db.conn();
    let mut statement = conn
        .prepare(
            "SELECT action, gate_index, passed, evidence FROM mode_gate_results
             WHERE run_id = ?1 ORDER BY id",
        )
        .unwrap();
    let rows = statement
        .query_map([run_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    rows
}

const INSUFFICIENT: &str = "# Objective\nship it\n# Acceptance criteria\n\
    - the suite passes\n- the tray opens\n# Evidence\n- the suite ran\n";
const SUFFICIENT: &str = "# Objective\nship it\n# Acceptance criteria\n\
    - the suite passes\n- the tray opens\n# Evidence\n\
    - `cargo test`: 42 passed\n- launched the app and opened the tray\n";

#[test]
fn a_checkpoint_mirrors_usage_pauses_the_run_and_schedules_the_resumption() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    let goal = session_goals::goal_for_run(fx.db.conn(), &run)
        .unwrap()
        .unwrap();
    assert_eq!(goal.last_run_id.as_deref(), Some(run.id.as_str()));
    // One finished turn is what the goal must count.
    let settled = settle(&fx, &run, "t1", TurnOutcome::Completed);
    assert!(settled.continue_run);
    let claimed = claim(&fx, &settled.run, "t1", Origin::Host);
    assert!(claimed.claimed);
    let before = now_ms();

    let checked = checkpoint(
        &fx,
        &sid,
        &run.id,
        "t1",
        Some("waiting for the build"),
        Some(30),
    )
    .unwrap();
    assert_eq!(checked.run.state, RunState::Paused);
    assert_eq!(checked.goal.turns_used, 1);
    assert_eq!(checked.goal.tokens_used, 100);
    assert_eq!(checked.goal.last_run_id.as_deref(), Some(run.id.as_str()));
    assert_eq!(checked.goal.revision, 1, "a checkpoint is not a goal edit");
    let due = checked.goal.next_due_at.expect("a resumption is scheduled");
    let window = 30 * 60_000;
    assert!(
        (before + window..=now_ms() + window).contains(&due),
        "due {due} is not 30 minutes after {before}"
    );

    // The same turn can checkpoint again after the Host resumes its run.
    let paused = open_run(&fx.db, &sid).unwrap().unwrap();
    control_run(&fx, &paused, ControlAction::Resume).unwrap();
    let again = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    assert_eq!(again.goal.turns_used, 1);
    assert_eq!(again.goal.tokens_used, 100);
    assert_eq!(again.goal.next_due_at, None);
}

#[test]
fn checkpoints_on_the_same_run_count_the_usage_once() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    let settled = settle(&fx, &run, "t1", TurnOutcome::Completed);
    let claimed = claim(&fx, &settled.run, "t1", Origin::Host);
    assert!(claimed.claimed);

    let first = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    assert_eq!((first.goal.turns_used, first.goal.tokens_used), (1, 100));
    assert_eq!(first.goal.run_base_turns, 1);
    assert_eq!(first.goal.run_base_tokens, 100);
    assert_eq!(first.goal.last_run_id.as_deref(), Some(run.id.as_str()));

    let paused = open_run(&fx.db, &sid).unwrap().unwrap();
    control_run(&fx, &paused, ControlAction::Resume).unwrap();
    let again = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    assert_eq!((again.goal.turns_used, again.goal.tokens_used), (1, 100));
    assert_eq!(again.goal.run_base_turns, 1);
    assert_eq!(again.goal.run_base_tokens, 100);
    assert_eq!(again.goal.revision, 1);
}

#[test]
fn manually_pausing_a_goal_run_clears_its_automatic_deadline() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    session_goals::set_goal_next_due(&fx.db, &sid, Some(now_ms() + 60_000)).unwrap();
    let paused = user_control(
        &fx.db,
        ControlParams {
            session_id: sid.clone(),
            run_id: run.id,
            expected_revision: run.revision,
            action: ControlAction::Pause,
        },
    )
    .unwrap();
    assert_eq!(paused.run.state, RunState::Paused);
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(goal.status, GoalStatus::Paused);
    assert_eq!(goal.next_due_at, None);
}

#[test]
fn a_new_run_receives_only_the_persistent_goals_remaining_budget() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let first = start_run(&fx, &sid, "t1").run;
    let settled = settle(&fx, &first, "t1", TurnOutcome::Completed);
    let claimed = claim(&fx, &settled.run, "t2", Origin::Host);
    settle(&fx, &claimed.run, "t2", TurnOutcome::Completed);
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    session_goals::update_goal(
        &fx.db,
        &sid,
        goal.revision,
        None,
        None,
        Some(Some(5)),
        Some(Some(500)),
    )
    .unwrap();
    let stopped = control_run(
        &fx,
        &open_run(&fx.db, &sid).unwrap().unwrap(),
        ControlAction::Stop,
    )
    .unwrap();
    assert_eq!(stopped.run.state, RunState::Stopped);
    configure(&fx.db, &sid, "goal", Some(&goal_snapshot())).unwrap();
    let next = start_run(&fx, &sid, "t3").run;
    assert_eq!(next.max_turns, Some(3));
    assert_eq!(next.max_tokens, Some(300));
}

#[test]
fn a_new_run_adds_its_usage_to_the_goal_cumulative_total() {
    let fx = fixture();
    let sid = goal_session(&fx);

    let first_run = start_run(&fx, &sid, "a1").run;
    let settled = settle(&fx, &first_run, "a1", TurnOutcome::Completed);
    let claimed = claim(&fx, &settled.run, "a1", Origin::Host);
    assert!(claimed.claimed);
    let first = checkpoint(&fx, &sid, &first_run.id, "a1", None, None).unwrap();
    assert_eq!(first.goal.turns_used, 1);

    let paused = open_run(&fx.db, &sid).unwrap().unwrap();
    control_run(&fx, &paused, ControlAction::Stop).unwrap();
    // 内部停止只关闭运行，保留目标和累计用量。
    configure(&fx.db, &sid, "goal", Some(&goal_snapshot())).unwrap();
    let second_run = start_run(&fx, &sid, "b1").run;
    assert_ne!(second_run.id, first_run.id);
    let settled = settle(&fx, &second_run, "b1", TurnOutcome::Completed);
    let claimed = claim(&fx, &settled.run, "b2", Origin::Host);
    let settled = settle(&fx, &claimed.run, "b2", TurnOutcome::Completed);
    let claimed = claim(&fx, &settled.run, "b3", Origin::Host);
    let settled = settle(&fx, &claimed.run, "b3", TurnOutcome::Completed);
    assert_eq!(settled.run.rounds_completed, 3);
    let claimed = claim(&fx, &settled.run, "b3", Origin::Host);
    assert!(claimed.claimed);

    let second = checkpoint(&fx, &sid, &second_run.id, "b3", None, None).unwrap();
    // A new run's counters start at zero: its three turns must be added to the
    // one already counted for run A, not compared against the goal's total.
    assert_eq!(second.goal.turns_used, 4);
    assert_eq!(second.goal.tokens_used, 400);
    assert_eq!(second.goal.run_base_turns, 3);
    assert_eq!(second.goal.run_base_tokens, 300);
    assert_eq!(
        second.goal.last_run_id.as_deref(),
        Some(second_run.id.as_str())
    );
}

#[test]
fn usage_below_the_run_baseline_never_rewinds_the_goal() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    let settled = settle(&fx, &run, "t1", TurnOutcome::Completed);
    let claimed = claim(&fx, &settled.run, "t1", Origin::Host);
    assert!(claimed.claimed);
    let first = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    let before = (
        first.goal.turns_used,
        first.goal.tokens_used,
        first.goal.elapsed_ms,
    );

    // Simulate counters that fell below the baseline recorded for this run.
    fx.db
        .conn()
        .execute(
            "UPDATE mode_runs SET rounds_completed = 0, tokens_used = 0, elapsed_ms = 0
             WHERE id = ?1",
            [&run.id],
        )
        .unwrap();

    let paused = open_run(&fx.db, &sid).unwrap().unwrap();
    control_run(&fx, &paused, ControlAction::Resume).unwrap();
    let again = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    assert_eq!(
        (
            again.goal.turns_used,
            again.goal.tokens_used,
            again.goal.elapsed_ms
        ),
        before,
        "no negative delta may rewind or wrap the cumulative counters"
    );
    assert_eq!(again.goal.revision, 1);
}

#[test]
fn a_checkpoint_stores_its_note_and_keeps_the_previous_one_when_omitted() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    assert_eq!(
        session_goals::read_goal(&fx.db, &sid)
            .unwrap()
            .unwrap()
            .last_note,
        None
    );

    let checked = checkpoint(
        &fx,
        &sid,
        &run.id,
        "t1",
        Some("waiting for the build"),
        Some(5),
    )
    .unwrap();
    assert_eq!(
        checked.goal.last_note.as_deref(),
        Some("waiting for the build")
    );
    assert_eq!(checked.goal.revision, 1, "a note is not a goal edit");
    // The note is persisted, not only echoed back in the answer.
    assert_eq!(
        session_goals::read_goal(&fx.db, &sid)
            .unwrap()
            .unwrap()
            .last_note
            .as_deref(),
        Some("waiting for the build")
    );

    // An omitted or blank note keeps the last statement instead of clearing it.
    let paused = open_run(&fx.db, &sid).unwrap().unwrap();
    control_run(&fx, &paused, ControlAction::Resume).unwrap();
    let again = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    assert_eq!(
        again.goal.last_note.as_deref(),
        Some("waiting for the build")
    );
    let paused = open_run(&fx.db, &sid).unwrap().unwrap();
    control_run(&fx, &paused, ControlAction::Resume).unwrap();
    let blank = checkpoint(&fx, &sid, &run.id, "t1", Some("   "), None).unwrap();
    assert_eq!(
        blank.goal.last_note.as_deref(),
        Some("waiting for the build")
    );
}

#[test]
fn a_checkpoint_needs_an_active_goal_and_its_own_open_claimed_run() {
    let fx = fixture();
    let without_goal = session(&fx, "agent");
    configure(&fx.db, &without_goal, "goal", Some(&goal_snapshot())).unwrap();
    let run = start_run(&fx, &without_goal, "t1").run;
    let error = checkpoint(&fx, &without_goal, &run.id, "t1", None, None).unwrap_err();
    assert_eq!(code(&error), "GOAL_NOT_FOUND");

    let sid = goal_session(&fx);
    let other = start_run(&fx, &sid, "t1").run;
    let error = checkpoint(&fx, &sid, "no-such-run", "t1", None, None).unwrap_err();
    assert_eq!(code(&error), "MODE_RUN_NOT_FOUND");
    // Another session's run is not this goal's run.
    let foreign = session(&fx, "agent");
    configure(&fx.db, &foreign, "goal", Some(&goal_snapshot())).unwrap();
    let foreign_run = start_run(&fx, &foreign, "t1").run;
    let error = checkpoint(&fx, &sid, &foreign_run.id, "t1", None, None).unwrap_err();
    assert_eq!(code(&error), "MODE_RUN_NOT_FOUND");
    // A closed run leaves the goal without a resumption.
    control_run(&fx, &other, ControlAction::Stop).unwrap();
    let error = checkpoint(&fx, &sid, &other.id, "t1", None, None).unwrap_err();
    assert_eq!(code(&error), "GOAL_NOT_FOUND");
}

#[test]
fn a_checkpoint_from_another_turn_is_refused() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    // A settled turn no longer holds the claim; an injected conversation turn
    // must not be able to park this run or set a resumption timer.
    settle(&fx, &run, "t1", TurnOutcome::Completed);
    let error = checkpoint(&fx, &sid, &run.id, "t2", Some("checkpoint"), Some(15)).unwrap_err();
    assert_eq!(code(&error), "MODE_CLAIM_MISMATCH");
    let open = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(open.state, RunState::Running, "the run keeps running");
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(goal.next_due_at, None, "no timer was scheduled");
    assert_eq!(goal.last_note, None, "no note was stored");

    // A new turn that really owns the claim is accepted.
    let claimed = claim(&fx, &open, "t2", Origin::Host);
    assert!(claimed.claimed, "the fresh turn must hold the run claim");
    let checked = checkpoint(&fx, &sid, &run.id, "t2", Some("checkpoint"), Some(15)).unwrap();
    assert_eq!(checked.run.state, RunState::Paused);
    assert_eq!(checked.goal.last_note.as_deref(), Some("checkpoint"));
    assert!(checked.goal.next_due_at.is_some());
    drop(claimed);
}

#[test]
fn a_paused_goal_requires_an_explicit_resume_before_reclaiming() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    let paused =
        session_goals::set_goal_status(&fx.db, &sid, GoalStatus::Paused, goal.revision).unwrap();
    let error = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap_err();
    assert_eq!(code(&error), "GOAL_NOT_FOUND");

    let settled = settle(&fx, &run, "t1", TurnOutcome::Completed);
    assert!(!settled.continue_run);
    for origin in [Origin::User, Origin::Host, Origin::Approval] {
        assert!(!claim(&fx, &settled.run, "t2", origin).claimed);
    }
    let change = session_goals::change_goal_status(&fx.db, &sid, GoalStatus::Active, paused.revision, None)
        .unwrap();
    assert!(change.continue_run);
    let resumed = change.changed_run.unwrap();
    assert!(claim(&fx, &resumed, "t2", Origin::Host).claimed);
}

#[test]
fn a_checkpoint_does_not_let_an_ordinary_message_unpause_the_run() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;
    let checked = checkpoint(&fx, &sid, &run.id, "t1", None, None).unwrap();
    let settled = settle(&fx, &checked.run, "t1", TurnOutcome::Completed);
    assert!(!settled.continue_run);
    assert!(!claim(&fx, &settled.run, "t2", Origin::User).claimed);
    assert!(!claim(&fx, &settled.run, "t2", Origin::Host).claimed);
}

#[test]
fn settling_refreshes_elapsed_time_and_enforces_the_goal_budget() {
    let fx = fixture();
    let sid = goal_session_with_budget(
        &fx,
        GoalBudget {
            max_turns: Some(1),
            max_tokens: None,
        },
    );
    let run = start_run(&fx, &sid, "t1").run;
    fx.db
        .conn()
        .execute(
            "UPDATE mode_runs SET active_since_ms = ?1 WHERE id = ?2",
            rusqlite::params![now_ms() - 5_000, run.id],
        )
        .unwrap();

    let settled = settle(&fx, &run, "t1", TurnOutcome::Completed);
    assert!(!settled.continue_run);
    assert_eq!(settled.run.state, RunState::BudgetExhausted);
    let goal = session_goals::goal_for_run(fx.db.conn(), &settled.run)
        .unwrap()
        .unwrap();
    assert_eq!(goal.status, GoalStatus::Paused);
    assert_eq!((goal.turns_used, goal.tokens_used), (1, 100));
    assert!(goal.elapsed_ms >= 5_000);
    assert_eq!(goal.elapsed_ms, settled.run.elapsed_ms);
    assert!(!claim(&fx, &settled.run, "t2", Origin::User).claimed);
    assert!(!settle(&fx, &settled.run, "t1", TurnOutcome::Completed).changed);
}

#[test]
fn a_checkpoint_validates_its_note_and_its_resume_window() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;

    let long = "x".repeat(session_goals::MAX_NOTE_CHARS + 1);
    let error = checkpoint(&fx, &sid, &run.id, "t1", Some(&long), None).unwrap_err();
    assert_eq!(code(&error), "GOAL_INVALID_ARGUMENT");
    for minutes in [0, session_goals::MAX_RESUME_MINUTES + 1] {
        let error = checkpoint(&fx, &sid, &run.id, "t1", None, Some(minutes)).unwrap_err();
        assert_eq!(code(&error), "GOAL_INVALID_ARGUMENT");
    }
    // Nothing was written: the run still runs, no deadline is pending and the
    // refused note was not stored.
    let open = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(open.state, RunState::Running);
    assert_eq!(open.revision, run.revision);
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(goal.next_due_at, None);
    assert_eq!(goal.last_note, None);
}

#[test]
fn a_goal_completion_without_evidence_per_criterion_is_refused() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let run = start_run(&fx, &sid, "t1").run;

    let error = complete(&fx, &run, "t1", artifact(INSUFFICIENT)).unwrap_err();
    assert_eq!(code(&error), "MODE_EVIDENCE_INSUFFICIENT");
    // The run stays open and untouched: the model must add evidence and retry.
    let open = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(open.state, RunState::Running);
    assert_eq!(open.revision, run.revision);
    assert!(
        open.retry_counts.is_empty(),
        "the audit is not a gate retry"
    );
    let rows = gate_rows(&fx, &run.id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].2, Some(0), "the refused audit is recorded");
    let evidence = rows[0].3.clone().unwrap();
    assert!(evidence.starts_with("verdict=insufficient;"), "{evidence}");

    let outcome = complete(&fx, &run, "t1", artifact(SUFFICIENT)).unwrap();
    assert_eq!(outcome.status, StageStatus::Finished);
    let rows = gate_rows(&fx, &run.id);
    let audit = &rows[rows.len() - 2];
    assert_eq!(audit.0, "require");
    assert_eq!(audit.2, Some(1));
    let evidence = audit.3.clone().unwrap();
    assert!(evidence.starts_with("verdict=reported;"), "{evidence}");
    assert!(
        evidence.contains("not independent verification"),
        "{evidence}"
    );
    assert!(evidence.len() <= repository::MAX_EVIDENCE_BYTES);
    settle(&fx, &outcome.run, "t1", TurnOutcome::Completed);
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(goal.status, GoalStatus::Achieved);
    assert_eq!((goal.turns_used, goal.tokens_used), (1, 100));
}

#[test]
fn ordinary_goal_keeps_its_original_completion_gates() {
    let fx = fixture();
    for unbound_goal in [false, true] {
        let sid = if unbound_goal {
            goal_session(&fx)
        } else {
            session(&fx, "agent")
        };
        configure(&fx.db, &sid, "goal", Some(&goal_snapshot())).unwrap();
        let run = start_run(&fx, &sid, "t1").run;
        if unbound_goal {
            session_goals::set_goal_last_run(&fx.db, &sid, None).unwrap();
        }
        let outcome = complete(&fx, &run, "t1", artifact(INSUFFICIENT)).unwrap();
        assert_eq!(outcome.status, StageStatus::Finished);
        settle(&fx, &outcome.run, "t1", TurnOutcome::Completed);
        if unbound_goal {
            let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
            assert_eq!(goal.status, GoalStatus::Active);
            assert_eq!(goal.turns_used, 0);
        }
    }
}

#[test]
fn approval_finishes_the_goal_after_the_asking_turn_has_settled() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let mut snapshot = goal_snapshot();
    snapshot["stages"][0]["exit"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "kind": "ask" }));
    configure(&fx.db, &sid, "goal", Some(&snapshot)).unwrap();
    let run = start_run(&fx, &sid, "t1").run;
    let asked = complete(&fx, &run, "t1", artifact(SUFFICIENT)).unwrap();
    assert_eq!(asked.status, StageStatus::AwaitingApproval);
    let settled = settle(&fx, &asked.run, "t1", TurnOutcome::Completed);
    assert!(settled.run.active_turn_id.is_none());

    let resolved = resolve(
        &fx.db,
        ResolveParams {
            session_id: sid.clone(),
            run_id: run.id,
            expected_revision: settled.run.revision,
            action: ResolveAction::Approve,
        },
    )
    .unwrap();
    assert_eq!(resolved.run.state, RunState::Finished);
    assert!(!resolved.continue_run);
    let goal = session_goals::goal_for_run(fx.db.conn(), &resolved.run)
        .unwrap()
        .unwrap();
    assert_eq!(goal.status, GoalStatus::Achieved);
    assert_eq!((goal.turns_used, goal.tokens_used), (1, 100));
}

#[test]
fn acceptance_edit_invalidates_pending_approval_but_budget_edit_does_not() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let mut snapshot = goal_snapshot();
    snapshot["stages"][0]["exit"].as_array_mut().unwrap().push(json!({ "kind": "ask" }));
    configure(&fx.db, &sid, "goal", Some(&snapshot)).unwrap();
    let run = start_run(&fx, &sid, "t1").run;
    let asked = complete(&fx, &run, "t1", artifact(SUFFICIENT)).unwrap();
    assert_eq!(asked.status, StageStatus::AwaitingApproval);
    settle(&fx, &asked.run, "t1", TurnOutcome::Completed);
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    let edited = session_goals::update_goal(
        &fx.db, &sid, goal.revision, None, None, Some(Some(50)), None,
    ).unwrap();
    let pending = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(pending.wait_reason, Some(WaitReason::Approval));
    session_goals::update_goal(
        &fx.db, &sid, edited.revision, None, Some(Some("补齐验证")), None, None,
    ).unwrap();
    let current = open_run(&fx.db, &sid).unwrap().unwrap();
    assert!(current.revision > pending.revision);
    assert_eq!(current.state, RunState::Paused);
    assert!(current.completion_report.is_none());
    let error = resolve(&fx.db, ResolveParams {
        session_id: sid, run_id: run.id, expected_revision: current.revision,
        action: ResolveAction::Approve,
    }).unwrap_err();
    assert_eq!(code(&error), "MODE_NOT_AWAITING_APPROVAL");
}

#[test]
fn completion_rejects_a_stale_acceptance_revision_after_text_is_restored() {
    let fx = fixture();
    let sid = goal_session(&fx);
    let initial = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    session_goals::update_goal(
        &fx.db,
        &sid,
        initial.revision,
        None,
        Some(Some("criterion A")),
        None,
        None,
    )
    .unwrap();
    configure(&fx.db, &sid, "goal", Some(&goal_snapshot())).unwrap();
    let run = start_run(&fx, &sid, "t1").run;
    let claim = claim(&fx, &run, "t1", Origin::User);
    let frozen_revision = claim
        .goal_acceptance_revision
        .expect("claim freezes acceptance revision");
    assert_eq!(claim.goal_acceptance.as_deref(), Some("criterion A"));
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    session_goals::update_goal(
        &fx.db,
        &sid,
        goal.revision,
        None,
        Some(Some("criterion B")),
        None,
        None,
    )
    .unwrap();
    let goal = session_goals::read_goal(&fx.db, &sid).unwrap().unwrap();
    session_goals::update_goal(
        &fx.db,
        &sid,
        goal.revision,
        None,
        Some(Some("criterion A")),
        None,
        None,
    )
    .unwrap();
    let error = complete_stage(
        &fx.db,
        &fx.workspace,
        CompleteStageParams {
            session_id: sid,
            run_id: run.id,
            turn_id: "t1".into(),
            summary: "done".into(),
            artifacts: artifact(SUFFICIENT),
            input: Some("Make the suite pass".into()),
            goal_acceptance_revision: Some(frozen_revision),
            report: None,
        },
    )
    .unwrap_err();
    assert_eq!(code(&error), "MODE_GOAL_CONTRACT_CHANGED");
}

#[test]
fn a_custom_mode_completion_is_not_audited() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let snapshot = json!({
        "version": 1, "id": "scribed", "label": "Scribed", "description": "",
        "permission": "agent", "prompt": "", "source": "user",
        "artifacts": [{ "id": "plan", "path": ".pi/flow/{{run.id}}.md",
                        "requiredHeadings": ["Plan", "Risks"] }],
        "budget": { "maxTurns": 20, "maxTokens": null },
        "returnTo": "agent",
        "stages": [{ "id": "draft", "permission": "agent", "loop": false,
                     "exit": [{ "kind": "require", "artifact": "plan",
                                "onFail": { "retries": 1 } }] }]
    });
    configure(&fx.db, &sid, "scribed", Some(&snapshot)).unwrap();
    let run = start_run(&fx, &sid, "t1").run;
    // Two criteria and one evidence line would fail the Goal audit; this mode
    // has no Goal semantics, so it does not run.
    let markdown = "# Plan\n# Risks\n";
    let plan = Some(BTreeMap::from([("plan".to_string(), markdown.to_string())]));
    let outcome = complete(&fx, &run, "t1", plan).unwrap();
    assert_eq!(outcome.status, StageStatus::Finished);
    assert!(gate_rows(&fx, &run.id).iter().all(|row| !row
        .3
        .as_deref()
        .unwrap_or_default()
        .contains("verdict=")));
}
