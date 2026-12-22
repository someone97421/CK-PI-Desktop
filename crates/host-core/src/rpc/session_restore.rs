use serde_json::{json, Value};

use super::{remote_tools, rpc_err, session_display, JsonRpcError};
use crate::{
    db::Database,
    sessions::{self, SessionDetail},
    transcripts::restore,
};

pub(super) fn history_page(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let before = match params.get("beforeItemId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => {
            return Err(rpc_err(
                1002,
                "beforeItemId must be a string",
                "INVALID_PARAMS",
            ))
        }
    };
    let limit = params
        .get("messageLimit")
        .and_then(Value::as_u64)
        .filter(|limit| *limit > 0)
        .ok_or_else(|| rpc_err(1002, "positive messageLimit required", "INVALID_PARAMS"))?
        .try_into()
        .map_err(|_| rpc_err(1002, "invalid messageLimit", "INVALID_PARAMS"))?;
    let Some(summary) = sessions::session_summary(db, id).map_err(internal)? else {
        return Ok(json!({ "messages": [], "hasMoreBefore": false }));
    };
    let page = restore::history_page(db.data_dir(), id, before, limit).map_err(internal)?;
    // Use the same turn attribution as session.get, without returning the
    // session summary or unrelated compaction and plan records to RACP.
    let mut result = session_display::serialize(
        db,
        Some(SessionDetail {
            summary,
            messages: page
                .messages
                .into_iter()
                .map(sessions::record_to_ui)
                .collect(),
            plan_history: Vec::new(),
            navigation_parent: None,
            message_start: None,
            message_end: None,
            has_more_after: None,
            has_more_before: Some(page.has_more_before),
            compaction: None,
            compactions: Vec::new(),
        }),
    )?;
    Ok(json!({
        "messages": result["messages"].take(),
        "hasMoreBefore": page.has_more_before,
    }))
}

pub(super) fn contains_message(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let message_id = params
        .get("messageId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "messageId required", "INVALID_PARAMS"))?;
    // 旧版引导回执使用客户端 ID，只有同一轮的用户消息才可免于补写。
    if let Some(turn_id) = params.get("turnId").and_then(Value::as_str) {
        let contains: bool = db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM messages
                 WHERE session_id=?1 AND id=?2 AND turn_id=?3 AND role='user')",
                [id, message_id, turn_id],
                |row| row.get(0),
            )
            .map_err(|error| internal(error.into()))?;
        return Ok(json!({ "contains": contains }));
    }
    let contains = if sessions::session_summary(db, id)
        .map_err(internal)?
        .is_some()
    {
        restore::contains_message(db.data_dir(), id, message_id).map_err(internal)?
    } else {
        false
    };
    Ok(json!({ "contains": contains }))
}

fn internal(error: anyhow::Error) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

pub(super) fn subagent_results_page(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let after = params.get("after").and_then(Value::as_i64).unwrap_or(-1);
    let limit = params
        .get("messageLimit")
        .and_then(Value::as_u64)
        .filter(|limit| *limit > 0)
        .ok_or_else(|| rpc_err(1002, "positive messageLimit required", "INVALID_PARAMS"))?
        .min(100) as usize;
    let mut statement = db
        .conn()
        .prepare_cached(
            "SELECT id, seq FROM messages WHERE session_id = ?1 AND seq > ?2
         AND role = 'tool' AND tool_name IN ('Task', 'TaskExecution')
         ORDER BY seq LIMIT ?3",
        )
        .map_err(|error| internal(error.into()))?;
    let candidates = statement
        .query_map(rusqlite::params![id, after, limit as i64 + 1], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|error| internal(error.into()))?;
    let next = (candidates.len() > limit).then(|| candidates[limit - 1].1);
    let rows = &candidates[..candidates.len().min(limit)];
    let messages =
        restore::read_indexed_messages(db.data_dir(), id, rows.iter().map(|(id, _)| id.as_str()))
            .map_err(internal)?
            .into_iter()
            .map(sessions::record_to_ui)
            .collect::<Vec<_>>();
    Ok(json!({ "messages": messages, "next": next }))
}

pub(super) fn restore_context(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    if sessions::session_summary(db, id)
        .map_err(internal)?
        .is_none()
    {
        return Ok(json!({ "session": null }));
    }
    let excluded: Vec<String> = params
        .get("excludeMessageIds")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let continuation = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(cursor) => Some((
            cursor
                .get("position")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok())
                .filter(|position| *position > 0)
                .ok_or_else(|| rpc_err(1002, "invalid cursor position", "INVALID_PARAMS"))?,
            cursor
                .get("generation")
                .and_then(Value::as_str)
                .filter(|generation| !generation.is_empty())
                .ok_or_else(|| rpc_err(1002, "invalid cursor generation", "INVALID_PARAMS"))?,
        )),
    };
    let limit = match params.get("messageLimit") {
        Some(limit) => Some(
            limit
                .as_u64()
                .and_then(|value| usize::try_from(value).ok())
                .filter(|limit| *limit > 0)
                .ok_or_else(|| rpc_err(1002, "positive messageLimit required", "INVALID_PARAMS"))?,
        ),
        None => None,
    };
    let read = crate::transcripts::context_restore::read_context(
        db.data_dir(),
        id,
        &excluded,
        continuation.map_or(0, |cursor| cursor.0),
        continuation.map(|cursor| cursor.1),
        limit,
    )
    .map_err(internal)?;
    Ok(json!({ "session": {
        "messages": read.messages.into_iter().map(sessions::record_to_ui).collect::<Vec<_>>(),
        "compaction": read.compaction,
        "nextCursor": read.next_position.map(|position| json!({"position": position, "generation": read.generation})),
        "excludedCheckpointAnchor": read.excluded_checkpoint_anchor,
        "readBytes": read.read_bytes,
    }}))
}

pub(super) fn get_metadata(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let session = sessions::session_summary(db, id)
        .map_err(internal)?
        .map(|summary| remote_tools::session_value(db, summary))
        .transpose()?;
    Ok(json!({ "session": session }))
}

pub(super) fn get_session(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let message_before = params.get("messageBefore").and_then(|v| v.as_i64());
    let message_around = params
        .get("messageAround")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let message_limit = params.get("messageLimit").and_then(|v| v.as_i64());
    let snapshot = params.get("messageRevision");
    let revision = match snapshot {
        None | Some(Value::Null) => None,
        Some(Value::String(revision)) if !revision.is_empty() => Some(revision.as_str()),
        Some(_) => return Err(rpc_err(1002, "invalid messageRevision", "INVALID_PARAMS")),
    };
    if snapshot.is_some()
        && (message_limit.is_none()
            || message_around.is_some()
            || message_before.is_some() != revision.is_some())
    {
        return Err(rpc_err(
            1002,
            "messageRevision requires a tail or continuation window",
            "INVALID_PARAMS",
        ));
    }
    if message_before.is_some_and(|value| value < 0)
        || message_limit.is_some_and(|value| value <= 0)
        || (message_around.is_some() && (message_before.is_some() || message_limit.is_none()))
    {
        return Err(rpc_err(
            1002,
            "session read window must use non-negative messageBefore and positive messageLimit",
            "INVALID_PARAMS",
        ));
    }
    let content_limit = params
        .get("contentLimit")
        .and_then(|v| v.as_u64())
        .map(|limit| limit.min(256 * 1024) as usize);
    if params
        .get("contentLimit")
        .and_then(|value| value.as_u64())
        .is_some_and(|value| value == 0)
    {
        return Err(rpc_err(
            1002,
            "session contentLimit must be positive",
            "INVALID_PARAMS",
        ));
    }
    let (session, revision) = sessions::get_session_with_snapshot(
        db,
        id,
        sessions::SessionReadOptions {
            message_around,
            message_before,
            message_limit,
            content_limit,
        },
        snapshot.is_some(),
        revision,
    )
    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    let mut session = remote_tools::decorate_session(db, session_display::serialize(db, session)?)?;
    if let Some(revision) = revision {
        session["messageRevision"] = json!(revision);
    }
    Ok(json!({ "session": session }))
}
