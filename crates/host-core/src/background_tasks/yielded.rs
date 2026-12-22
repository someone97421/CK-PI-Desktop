use std::{path::Path, time::Instant};
use tokio::sync::watch;

use super::{
    bump_change_counter, continuations, jobs, new_task, register_task, BackgroundTask, BackgroundTaskKind, BackgroundTaskState,
    TaskShared, MAX_RUNNING_TASKS_PER_SESSION, MAX_RUNNING_TASKS_TOTAL,
};

#[allow(clippy::too_many_arguments)]
pub(crate) async fn register_yielded_task(
    st: &mut crate::state::AppState,
    session_id: &str,
    command: &str,
    shell_id: &str,
    workspace: &Path,
    started_at: Instant,
    cancellation: Option<&watch::Receiver<bool>>,
    initial_output: TaskShared,
    source_turn: Option<&str>,
) -> Result<Option<(BackgroundTask, watch::Receiver<bool>, serde_json::Value)>, String> {
    if st.shutting_down
        || cancellation.is_some_and(|receiver| *receiver.borrow())
        || st.background_tasks.running_count_for(session_id) >= MAX_RUNNING_TASKS_PER_SESSION
        || st.background_tasks.running_count() >= MAX_RUNNING_TASKS_TOTAL
        || !crate::mode_runs::authorization(&st.db, session_id)
            .map_err(|err| err.to_string())?
            .is_some_and(|auth| {
                auth.mode == "agent" && auth.policy == crate::sessions::ToolPolicy::Agent
            })
    {
        return Ok(None);
    }
    let Some(turn_id) = source_turn.filter(|turn| continuations::can_auto_register(st, session_id, turn)) else {
        return Ok(None);
    };
    let (task, stop_rx) = new_task(
        session_id,
        command,
        shell_id,
        workspace,
        BackgroundTaskKind::Yielded,
        started_at,
        initial_output,
    );
    register_task(&mut st.background_tasks, &task);
    st.background_tasks.continuations.insert(
        task.id.clone(),
        continuations::Continuation {
            source_turn_id: turn_id.to_owned(),
            state: continuations::ContinuationState::Pending,
            on_abnormal_exit_only: false,
        },
    );
    let mut snapshot = jobs::snapshot(&task, true).await;
    if let Some(fields) = snapshot.as_object_mut() {
        fields.remove("exitCode");
    }
    snapshot["backgroundTaskId"] = serde_json::json!(task.id);
    snapshot["commandShellId"] = serde_json::json!(shell_id);
    let delivery = st.background_tasks.delivery(&task.id);
    snapshot["delivery"] = delivery.into();
    snapshot["message"] = if delivery == "on_settle" {
        "Bash is running. Do not poll. Continue independent work, or give a brief progress update and end this turn. The final result will be delivered automatically in a later turn; verify it then."
    } else {
        "Bash is running without automatic delivery. Do not poll or promise a notification. Report the pending job ID if blocked."
    }.into();
    bump_change_counter();
    Ok(Some((task, stop_rx, snapshot)))
}

impl BackgroundTask {
    pub(crate) async fn append_yielded_output(&self, is_stdout: bool, text: &str) {
        if !text.is_empty() {
            self.shared.lock().await.append_output(is_stdout, text);
        }
    }

    pub(crate) async fn finish_yielded(
        &self,
        state: BackgroundTaskState,
        exit_code: Option<i32>,
        error: Option<&str>,
    ) {
        let mut shared = self.shared.lock().await;
        if let Some(error) = error {
            shared.append_output(false, &format!("\n{error}\n"));
        }
        shared.state = state;
        shared.exit_code = exit_code;
        self.settled.send_replace(Some(self.started_at.elapsed()));
        bump_change_counter();
    }
}
