//! Durable autonomous goals (issue #1995).
//!
//! One goal per session. host-core is the authority for the persisted
//! objective, its acceptance criteria, the status machine and the usage
//! counters; the runtime only reports turns and Electron main only dispatches
//! them. Every mutation of the goal itself is a revision compare-and-swap, so a
//! stale window can never overwrite a newer decision.
//!
//! This module is data and protocol only: prompting, tools and the resumption
//! loop live above it.

mod audit;
mod model;
mod repository;

#[cfg(test)]
mod tests;

use anyhow::{anyhow, Result};

use crate::db::{now_ms, Connection, Database};
use crate::mode_runs::{self, claimed_run_only, ControlAction, ControlParams, ModeRun, RunState};

pub use audit::{audit_goal_artifact, GoalAudit};
pub use model::{
    CheckpointParams, GoalBudget, GoalStatus, SessionGoal, SessionParams, SetDueParams,
    SetStatusParams, StartParams, UpdateParams, DUE_LIST_LIMIT, MAX_SAFE_INTEGER, MAX_TEXT_BYTES,
    MAX_TURNS,
};

/// Character bound for one checkpoint note; the runtime tool applies the same
/// bound so the model sees the limit before the Host refuses the call.
pub const MAX_NOTE_CHARS: usize = 2_000;
/// Shortest and longest `resumeInMinutes` a checkpoint may ask for.
pub const MIN_RESUME_MINUTES: i64 = 1;
pub const MAX_RESUME_MINUTES: i64 = 1_440;

/// Every goal failure is `CODE` or `CODE: detail`; the RPC adapter maps the
/// code onto the wire `errorCode`.
pub(crate) fn goal_error(code: &str) -> anyhow::Error {
    anyhow!(code.to_string())
}

pub(crate) fn goal_error_detail(code: &str, detail: impl std::fmt::Display) -> anyhow::Error {
    anyhow!("{code}: {detail}")
}

fn invalid(detail: &str) -> anyhow::Error {
    goal_error_detail("GOAL_INVALID_ARGUMENT", detail)
}

/// Bound the caller text the table also constrains: a non-blank value of at
/// most [`MAX_TEXT_BYTES`] characters.
fn valid_text(value: &str, name: &str) -> Result<()> {
    if value.trim().is_empty() {
        return Err(invalid(&format!("{name} is required")));
    }
    if value.chars().count() > MAX_TEXT_BYTES {
        return Err(invalid(&format!(
            "{name} is longer than {MAX_TEXT_BYTES} characters"
        )));
    }
    Ok(())
}

/// A blank acceptance is the same as none; anything else must be valid text.
fn optional_text(value: Option<&str>, name: &str) -> Result<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.trim().is_empty() {
        return Ok(None);
    }
    valid_text(value, name)?;
    Ok(Some(value.to_string()))
}

fn require_goal(conn: &Connection, session_id: &str) -> Result<SessionGoal> {
    repository::read(conn, session_id)?.ok_or_else(|| goal_error("GOAL_NOT_FOUND"))
}

fn check_revision(goal: &SessionGoal, expected: i64) -> Result<()> {
    if goal.revision != expected {
        return Err(goal_error("GOAL_REVISION_CONFLICT"));
    }
    Ok(())
}

/// Never hand out a revision a JavaScript client cannot represent exactly.
fn next_revision(current: i64) -> Result<i64> {
    current
        .checked_add(1)
        .filter(|next| *next <= MAX_SAFE_INTEGER)
        .ok_or_else(|| goal_error("GOAL_REVISION_OVERFLOW"))
}

fn budget_turns(value: i64) -> Result<i64> {
    if !(1..=MAX_TURNS).contains(&value) {
        return Err(invalid(&format!(
            "maxTurns must be between 1 and {MAX_TURNS}"
        )));
    }
    Ok(value)
}

fn budget_tokens(value: i64) -> Result<i64> {
    if !(0..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(invalid("maxTokens must be between 0 and 9007199254740991"));
    }
    Ok(value)
}

/// The session's goal, if it has one.
pub fn read_goal(db: &Database, session_id: &str) -> Result<Option<SessionGoal>> {
    repository::read(db.conn(), session_id)
}

fn spent(goal: &SessionGoal) -> bool {
    goal.max_turns.is_some_and(|n| goal.turns_used >= n)
        || goal.max_tokens.is_some_and(|n| goal.tokens_used >= n)
}

pub(crate) fn goal_for_run(conn: &Connection, run: &ModeRun) -> Result<Option<SessionGoal>> {
    if run.mode_id != "goal" {
        return Ok(None);
    }
    Ok(repository::read(conn, &run.session_id)?
        .filter(|g| g.last_run_id.as_deref() == Some(run.id.as_str())))
}

pub(crate) fn goal_allows_run(conn: &Connection, run: &ModeRun) -> Result<bool> {
    Ok(goal_for_run(conn, run)?.is_none_or(|g| g.status == GoalStatus::Active && !spent(&g)))
}

pub(crate) fn bind_new_run(
    conn: &Connection,
    run: &ModeRun,
    persistent: bool,
    mut existing: Option<SessionGoal>,
) -> Result<()> {
    if let Some(goal) = existing.as_mut().filter(|goal| !goal.status.is_terminal()) {
        if spent(goal) {
            return Err(goal_error("MODE_BUDGET_EXHAUSTED"));
        }
        if persistent && (goal.objective != run.input || goal.status == GoalStatus::Paused) {
            valid_text(&run.input, "objective")?;
            goal.objective.clone_from(&run.input);
            goal.status = GoalStatus::Active;
            let revision = goal.revision;
            goal.revision = next_revision(revision)?;
            goal.updated_at = now_ms();
            repository::update(conn, goal, revision)?;
        }
        repository::set_usage_baseline(conn, &run.session_id, &run.id, 0, 0, 0)?;
        repository::set_next_due(conn, &run.session_id, None)?;
    } else if persistent {
        valid_text(&run.input, "objective")?;
        let goal = new_goal(&run.session_id, &run.input, None, run.max_turns, run.max_tokens, existing.as_ref(), Some(run))?;
        repository::write(conn, &goal)?;
    }
    Ok(())
}

fn control_run(
    conn: &Connection,
    run: ModeRun,
    action: ControlAction,
) -> Result<Option<(ModeRun, bool)>> {
    let result = mode_runs::control_in(
        conn,
        ControlParams {
            session_id: run.session_id,
            run_id: run.id,
            expected_revision: run.revision,
            action,
        },
        false,
    )?;
    Ok(result.changed.then_some((result.run, result.continue_run)))
}

/// `goals.start`: open a goal, or replace the session's previous inactive one.
///
/// A replaced goal keeps its counters reset, its checkpoint note cleared and
/// its revision monotonic (`old + 1`), so a client holding the old revision
/// cannot act on the new objective. An `active` goal is never replaced.
pub fn start_goal(
    db: &Database,
    session_id: &str,
    objective: &str,
    acceptance: Option<&str>,
    budget: GoalBudget,
) -> Result<SessionGoal> {
    start_goal_with_run(db, session_id, objective, acceptance, budget).map(|(goal, _)| goal)
}

pub(crate) fn start_goal_with_run(
    db: &Database,
    session_id: &str,
    objective: &str,
    acceptance: Option<&str>,
    budget: GoalBudget,
) -> Result<(SessionGoal, Option<ModeRun>)> {
    valid_text(objective, "objective")?;
    let acceptance = optional_text(acceptance, "acceptance")?;
    let max_turns = budget.max_turns.map(budget_turns).transpose()?;
    let max_tokens = budget.max_tokens.map(budget_tokens).transpose()?;
    let conn = db.conn();
    if !repository::session_exists(conn, session_id)? {
        return Err(goal_error("GOAL_SESSION_NOT_FOUND"));
    }
    let existing = repository::read(conn, session_id)?;
    if existing
        .as_ref()
        .is_some_and(|goal| goal.status == GoalStatus::Active)
    {
        return Err(goal_error("GOAL_ACTIVE_EXISTS"));
    }
    let tx = conn.unchecked_transaction()?;
    let mut open = mode_runs::open_run(db, session_id)?.filter(|run| run.mode_id == "goal");
    let mut stopped = None;
    if open
        .as_ref()
        .is_some_and(|r| existing.as_ref().and_then(|g| g.last_run_id.as_ref()) == Some(&r.id))
    {
        if let Some(previous) = open.take() {
            stopped = control_run(&tx, previous, ControlAction::Stop)?.map(|(run, _)| run);
        }
    }
    let goal = new_goal(session_id, objective, acceptance, max_turns, max_tokens, existing.as_ref(), open.as_ref())?;
    repository::write(&tx, &goal)?;
    if open.is_some() {
        mode_runs::sync_goal_contract(&tx, &goal, true)?;
    }
    tx.commit()?;
    Ok((goal, stopped))
}

fn new_goal(
    session_id: &str, objective: &str, acceptance: Option<String>,
    max_turns: Option<i64>, max_tokens: Option<i64>, existing: Option<&SessionGoal>, open: Option<&ModeRun>,
) -> Result<SessionGoal> {
    let now = now_ms();
    let goal = SessionGoal {
        session_id: session_id.to_string(),
        objective: objective.to_string(),
        acceptance,
        acceptance_revision: existing.map_or(Ok(1), |goal| next_revision(goal.acceptance_revision))?,
        status: GoalStatus::Active,
        revision: match existing {
            Some(goal) => next_revision(goal.revision)?,
            None => 1,
        },
        max_turns,
        max_tokens,
        turns_used: 0,
        tokens_used: 0,
        elapsed_ms: 0,
        next_due_at: None,
        last_run_id: open.as_ref().map(|run| run.id.clone()),
        run_base_turns: open.as_ref().map_or(0, |run| run.rounds_completed),
        run_base_tokens: open.as_ref().map_or(0, |run| run.tokens_used),
        run_base_elapsed_ms: open.as_ref().map_or(0, |run| run.elapsed_ms),
        last_note: None,
        created_at: now,
        updated_at: now,
    };
    Ok(goal)
}

/// `goals.update`: edit the objective, the acceptance criteria or the budget.
/// Only the fields the caller supplied are written; a `null` clears a nullable
/// field. Editing a closed goal is refused, and an edit that changes nothing
/// leaves the revision untouched.
pub fn update_goal(
    db: &Database,
    session_id: &str,
    expected_revision: i64,
    objective: Option<&str>,
    acceptance: Option<Option<&str>>,
    max_turns: Option<Option<i64>>,
    max_tokens: Option<Option<i64>>,
) -> Result<SessionGoal> {
    if let Some(objective) = objective {
        valid_text(objective, "objective")?;
    }
    let acceptance = match acceptance {
        Some(text) => Some(optional_text(text, "acceptance")?),
        None => None,
    };
    let max_turns = match max_turns {
        Some(value) => Some(value.map(budget_turns).transpose()?),
        None => None,
    };
    let max_tokens = match max_tokens {
        Some(value) => Some(value.map(budget_tokens).transpose()?),
        None => None,
    };
    let conn = db.conn();
    let mut goal = require_goal(conn, session_id)?;
    check_revision(&goal, expected_revision)?;
    if goal.status.is_terminal() {
        return Err(goal_error("GOAL_CLOSED"));
    }
    let mut changed = false;
    let mut review_changed = false;
    if let Some(text) = objective.filter(|text| *text != goal.objective) {
        goal.objective = text.to_string();
        review_changed = true;
        changed = true;
    }
    if let Some(value) = acceptance {
        if goal.acceptance != value {
            goal.acceptance = value;
            goal.acceptance_revision = next_revision(goal.acceptance_revision)?;
            review_changed = true;
            changed = true;
        }
    }
    if let Some(limit) = max_turns {
        if goal.max_turns != limit {
            goal.max_turns = limit;
            changed = true;
        }
    }
    if let Some(limit) = max_tokens {
        if goal.max_tokens != limit {
            goal.max_tokens = limit;
            changed = true;
        }
    }
    if !changed {
        return Ok(goal);
    }
    goal.revision = next_revision(goal.revision)?;
    goal.updated_at = now_ms();
    let tx = conn.unchecked_transaction()?;
    repository::update(&tx, &goal, expected_revision)?;
    mode_runs::sync_goal_contract(&tx, &goal, review_changed)?;
    tx.commit()?;
    Ok(goal)
}

pub(crate) fn edit_from_run(conn: &Connection, run: &mut ModeRun) -> Result<()> {
    let Some(mut goal) = goal_for_run(conn, run)? else {
        return Ok(());
    };
    if goal.status.is_terminal() {
        return Ok(());
    }
    valid_text(&run.input, "objective")?;
    let revision = goal.revision;
    goal.objective.clone_from(&run.input);
    let prior_turns = goal.turns_used - goal.run_base_turns;
    let prior_tokens = goal.tokens_used - goal.run_base_tokens;
    goal.max_turns = run.max_turns.map(|n| n.saturating_add(prior_turns).clamp(1, MAX_TURNS));
    goal.max_tokens = run.max_tokens.map(|n| n.saturating_add(prior_tokens).clamp(0, MAX_SAFE_INTEGER));
    run.max_turns = goal.max_turns.map(|n| (n - prior_turns).max(0));
    run.max_tokens = goal.max_tokens.map(|n| n.saturating_sub(prior_tokens).max(0));
    goal.revision = next_revision(revision)?;
    goal.updated_at = now_ms();
    repository::update(conn, &goal, revision)
}

pub(crate) fn user_control_for_run(
    conn: &Connection,
    run: &ModeRun,
    action: &ControlAction,
) -> Result<bool> {
    let Some(mut goal) = goal_for_run(conn, run)? else {
        return Ok(false);
    };
    let status = match action {
        ControlAction::Remove => return repository::delete(conn, &run.session_id),
        _ if goal.status.is_terminal() => return Ok(false),
        ControlAction::Pause => GoalStatus::Paused,
        ControlAction::Resume if spent(&goal) => return Err(goal_error("MODE_BUDGET_EXHAUSTED")),
        ControlAction::Resume => GoalStatus::Active,
        ControlAction::Stop => GoalStatus::Abandoned,
    };
    if goal.status == status && goal.next_due_at.is_none() {
        return Ok(false);
    }
    let revision = goal.revision;
    goal.status = status;
    goal.next_due_at = None;
    goal.revision = next_revision(revision)?;
    goal.updated_at = now_ms();
    repository::update(conn, &goal, revision)?;
    Ok(true)
}

#[cfg(test)]
pub fn set_goal_status(
    db: &Database,
    session_id: &str,
    status: GoalStatus,
    expected_revision: i64,
) -> Result<SessionGoal> {
    set_goal_status_with_run(db, session_id, status, expected_revision).map(|(goal, _)| goal)
}

pub fn set_goal_status_with_run(
    db: &Database,
    session_id: &str,
    status: GoalStatus,
    expected_revision: i64,
) -> Result<(SessionGoal, Option<(ModeRun, bool)>)> {
    let conn = db.conn();
    let mut goal = require_goal(conn, session_id)?;
    check_revision(&goal, expected_revision)?;
    if goal.status.is_terminal() {
        return Err(goal_error("GOAL_CLOSED"));
    }
    if goal.status == status {
        return Ok((goal, None));
    }
    if status == GoalStatus::Active && spent(&goal) {
        return Err(goal_error("MODE_BUDGET_EXHAUSTED"));
    }
    goal.status = status;
    goal.next_due_at = None;
    goal.revision = next_revision(goal.revision)?;
    goal.updated_at = now_ms();
    let tx = conn.unchecked_transaction()?;
    repository::update(&tx, &goal, expected_revision)?;
    let run = mode_runs::open_run(db, session_id)?
        .filter(|r| goal.last_run_id.as_deref() == Some(r.id.as_str()));
    let changed = match run {
        Some(r) if status == GoalStatus::Paused => control_run(&tx, r, ControlAction::Pause)?,
        Some(r) if status.is_terminal() => control_run(&tx, r, ControlAction::Stop)?,
        Some(r)
            if status == GoalStatus::Active
                && matches!(r.state, RunState::Paused | RunState::BudgetExhausted) =>
        {
            control_run(&tx, r, ControlAction::Resume)?
        }
        _ => None,
    };
    tx.commit()?;
    Ok((goal, changed))
}

#[cfg(test)]
pub fn clear_goal(db: &Database, session_id: &str) -> Result<bool> {
    clear_goal_with_run(db, session_id).map(|(removed, _)| removed)
}

pub fn clear_goal_with_run(db: &Database, session_id: &str) -> Result<(bool, Option<ModeRun>)> {
    let Some(goal) = read_goal(db, session_id)? else {
        return Ok((false, None));
    };
    let run = mode_runs::open_run(db, session_id)?
        .filter(|r| goal.last_run_id.as_deref() == Some(r.id.as_str()));
    let tx = db.conn().unchecked_transaction()?;
    let stopped = match run {
        Some(r) => control_run(&tx, r, ControlAction::Stop)?.map(|(r, _)| r),
        None => None,
    };
    let removed = repository::delete(&tx, session_id)?;
    tx.commit()?;
    Ok((removed, stopped))
}

/// Accumulate what the goal consumed. This is a settlement side fact: it never
/// changes the revision and never fails because the goal is gone.
#[cfg(test)]
pub fn record_goal_usage(
    db: &Database,
    session_id: &str,
    turns_delta: i64,
    tokens_delta: i64,
    elapsed_ms: i64,
) -> Result<Option<SessionGoal>> {
    let conn = db.conn();
    if !repository::add_usage(conn, session_id, turns_delta, tokens_delta, elapsed_ms)? {
        return Ok(None);
    }
    repository::read(conn, session_id)
}

/// Point the goal at the run that last carried it. A run belonging to another
/// session is refused rather than stored.
#[cfg(test)]
pub fn set_goal_last_run(db: &Database, session_id: &str, run_id: Option<&str>) -> Result<bool> {
    let conn = db.conn();
    if let Some(run_id) = run_id {
        if !repository::run_owned(conn, session_id, run_id)? {
            return Err(goal_error("GOAL_RUN_NOT_FOUND"));
        }
    }
    repository::set_last_run(conn, session_id, run_id)
}

/// Schedule (or cancel, with `None`) the Host's next resumption. Like usage,
/// this is not part of the goal's own contract and leaves the revision alone.
pub fn set_goal_next_due(
    db: &Database,
    session_id: &str,
    next_due_at: Option<i64>,
) -> Result<SessionGoal> {
    if next_due_at.is_some_and(|due| due < 0) {
        return Err(invalid("nextDueAt must not be negative"));
    }
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    if !repository::set_next_due(&tx, session_id, next_due_at)? {
        return Err(goal_error("GOAL_NOT_FOUND"));
    }
    let goal = require_goal(&tx, session_id)?;
    tx.commit()?;
    Ok(goal)
}

/// Active goals whose resumption is due at `due_before`, soonest first. The
/// page is capped at [`DUE_LIST_LIMIT`].
pub fn list_due_goals(db: &Database, due_before: i64, limit: usize) -> Result<Vec<SessionGoal>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    repository::list_due(db.conn(), due_before, limit.min(DUE_LIST_LIMIT))
}

/// A blank note is the same as none; anything else must fit the tool's bound.
fn optional_note(note: Option<&str>) -> Result<Option<&str>> {
    let Some(note) = note.filter(|note| !note.trim().is_empty()) else {
        return Ok(None);
    };
    if note.chars().count() > MAX_NOTE_CHARS {
        return Err(invalid(&format!(
            "note is longer than {MAX_NOTE_CHARS} characters"
        )));
    }
    Ok(Some(note))
}

fn resume_minutes(minutes: i64) -> Result<i64> {
    if !(MIN_RESUME_MINUTES..=MAX_RESUME_MINUTES).contains(&minutes) {
        return Err(invalid(&format!(
            "resumeInMinutes must be between {MIN_RESUME_MINUTES} and {MAX_RESUME_MINUTES}"
        )));
    }
    Ok(minutes)
}

/// How far `run_total` grew past the baseline recorded for this same run.
/// Repeated checkpoints of one run never count a turn twice, while a new run
/// starts from a zero baseline; a counter that cannot grow saturates at zero
/// instead of rewinding the goal's cumulative total.
fn growth(run_total: i64, baseline: i64) -> i64 {
    run_total.saturating_sub(baseline).max(0)
}

/// The goal after a model checkpoint: the goal it settled and the run it left.
#[derive(Debug, Clone, PartialEq)]
pub struct GoalCheckpoint {
    pub goal: SessionGoal,
    pub run: ModeRun,
}

fn account_run(conn: &Connection, run: &ModeRun, goal: &SessionGoal) -> Result<(i64, i64)> {
    let turns = growth(run.rounds_completed, goal.run_base_turns);
    let tokens = growth(run.tokens_used, goal.run_base_tokens);
    repository::add_usage(
        conn,
        &run.session_id,
        turns,
        tokens,
        growth(run.elapsed_ms, goal.run_base_elapsed_ms),
    )?;
    repository::set_usage_baseline(
        conn,
        &run.session_id,
        &run.id,
        run.rounds_completed,
        run.tokens_used,
        run.elapsed_ms,
    )?;
    Ok((
        goal.turns_used.saturating_add(turns),
        goal.tokens_used.saturating_add(tokens),
    ))
}

/// 与轮次在同一事务内结算；返回长期目标是否已用完累计预算。
pub(crate) fn settle_goal_run(conn: &Connection, run: &ModeRun) -> Result<bool> {
    let Some(mut goal) = goal_for_run(conn, run)? else {
        return Ok(false);
    };
    if goal.status.is_terminal() {
        return Ok(false);
    }
    let (turns, tokens) = account_run(conn, run, &goal)?;
    let exhausted = goal.max_turns.is_some_and(|max| turns >= max)
        || goal.max_tokens.is_some_and(|max| tokens >= max);
    if run.state == RunState::Finished || exhausted && goal.status == GoalStatus::Active {
        let revision = goal.revision;
        goal.status = if run.state == RunState::Finished {
            GoalStatus::Achieved
        } else {
            GoalStatus::Paused
        };
        goal.revision = next_revision(revision)?;
        goal.next_due_at = None;
        goal.updated_at = now_ms();
        repository::update(conn, &goal, revision)?;
    }
    Ok(exhausted)
}

/// `goals.checkpoint`: the model reports progress and stops for now.
///
/// The durable effects are, in this order: the run stops continuing, the run's
/// usage is mirrored into the goal, the goal points at the run and records the
/// checkpoint's note, and (when the caller asked for one) the Host schedules
/// the next resumption. Pausing before the accounting means a failure halfway
/// cannot leave a turn running while the goal already counts it. The `note` is
/// the model's own progress statement for this turn: an omitted or blank note
/// keeps whatever the previous checkpoint said rather than clearing it.
pub fn checkpoint_goal(db: &Database, params: CheckpointParams) -> Result<GoalCheckpoint> {
    let note = optional_note(params.note.as_deref())?;
    let minutes = params.resume_in_minutes.map(resume_minutes).transpose()?;
    let run = claimed_run_only(db, &params.session_id, &params.run_id, &params.turn_id)?;
    let goal = goal_for_run(db.conn(), &run)?
        .filter(|goal| goal.status == GoalStatus::Active)
        .ok_or_else(|| goal_error("GOAL_NOT_FOUND"))?;
    let tx = db.conn().unchecked_transaction()?;
    let paused = mode_runs::control_in(
        &tx,
        ControlParams {
            session_id: params.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            action: ControlAction::Pause,
        },
        false,
    )?
    .run;
    account_run(&tx, &paused, &goal)?;
    if let Some(note) = note {
        repository::set_last_note(&tx, &params.session_id, Some(note))?;
    }
    let next_due = minutes.map(|minutes| now_ms().saturating_add(minutes.saturating_mul(60_000)));
    repository::set_next_due(&tx, &params.session_id, next_due)?;
    let goal = require_goal(&tx, &params.session_id)?;
    tx.commit()?;
    Ok(GoalCheckpoint { goal, run: paused })
}
