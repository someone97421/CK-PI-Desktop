//! 只加速无需归档的尾部删除。调用者全程持有 Host 状态锁。
use super::*;
use crate::transcripts::cut::{self, CutAt};

#[cfg(test)]
mod tests;

pub(super) fn cut_suffix(
    db: &Database,
    session_id: &str,
    from_message_id: Option<&str>,
    truncate_before: Option<i64>,
) -> Result<Option<TruncateFromResult>> {
    let at = match from_message_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => CutAt::Message(id),
        None => match truncate_before.and_then(|n| usize::try_from(n).ok()) {
            Some(count) => CutAt::Count(count),
            None => return Ok(None),
        },
    };
    // 编辑和重新生成通常从用户消息开始，直接走原归档路径。
    let eligible: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1)
         AND NOT EXISTS(SELECT 1 FROM message_revisions WHERE session_id=?1)
         AND NOT EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id=?2 AND role='user')",
        params![session_id, from_message_id.map(str::trim)],
        |row| row.get(0),
    )?;
    if !eligible || session_has_running_turn(db, session_id)? {
        return Ok(None);
    }
    let created_at = session_created_at(db, session_id)?;
    let Some(plan) = cut::plan(db.data_dir(), session_id, &created_at, at)? else {
        return Ok(None);
    };
    if !index_mirrors(db, session_id, &plan.ids, plan.kept)? {
        return Ok(None);
    }
    let kept_count = i64::try_from(plan.kept)?;
    let discarded_count = i64::try_from(plan.ids.len() - plan.kept)?;
    history_mutations::invalidate_strategy_cache(db, session_id)?;
    // 先在事务内改索引，原子替换文件后才提交；中断遗留的旧索引下次走全量重写。
    let tx = db.conn().unchecked_transaction()?;
    tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND seq >= ?2")?
        .execute(params![session_id, kept_count])?;
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![kept_count, now_ms(), session_id])?;
    cut::commit(db.data_dir(), session_id, &plan)?;
    tx.commit()?;
    crate::session_artifacts::prune_after_rewrite(db, session_id);
    let _ = transcripts::remove_inflight(db.data_dir(), session_id);
    Ok(Some(TruncateFromResult {
        ok: true,
        kept_count,
        discarded_count,
        aborted_turn_id: None,
        revision: None,
    }))
}

// 保留区仍在流式写入、用户轮未回填或序号不一致时必须从转录重建索引。
fn index_mirrors(db: &Database, session_id: &str, ids: &[String], kept: usize) -> Result<bool> {
    let last_seq: i64 = db
        .conn()
        .prepare_cached("SELECT last_seq FROM sessions WHERE id = ?1")?
        .query_row(params![session_id], |row| row.get(0))?;
    if usize::try_from(last_seq).ok() != Some(ids.len()) {
        return Ok(false);
    }
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, seq, (role = 'user' AND (user_round IS NULL OR seq >= ?2)) OR (seq < ?2 AND streaming IS 1)
         FROM messages WHERE session_id = ?1 ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![session_id, i64::try_from(kept)?])?;
    let mut expected = ids.iter().zip(0i64..);
    while let Some(row) = rows.next()? {
        let (id, seq): (String, i64) = (row.get(0)?, row.get(1)?);
        let outdated: bool = row.get(2)?;
        if outdated || expected.next() != Some((&id, seq)) {
            return Ok(false);
        }
    }
    Ok(expected.next().is_none())
}
