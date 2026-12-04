//! The Bot queue and durable handoff outcomes. The queue predates
//! folder-owned databases and lives in the catalog. A proposal and its handoff
//! outcome commit in the same owner database transaction; a leftover catalog
//! row is safe to clear after a crash.
use crate::{
    app::{AppState, CommandError},
    commands::{map_internal, map_sqlite, map_store, now_ms},
    store::{StoreError, StoreResult},
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

use super::types::{
    HandoffOutcome, HandoffResolution, LearningQuestion, QuestionReceipt, LEARNING_HANDOFF_PREFIX,
};

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct BotQuestion {
    pub receipt: QuestionReceipt,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learning_question: Option<LearningQuestion>,
    pub model_profile_id: String,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
    pub use_memory: bool,
    pub update_memory: bool,
    pub created_at_ms: i64,
}

const QUEUE_DDL: &str = "CREATE TABLE IF NOT EXISTS bot_schedule_questions (
    loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
    id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(loupist_id,id)
) STRICT;";

// Task status changes also happen during scheduler recovery and through direct
// store operations. Keeping the transitions here covers all writers, including
// proposal visit decline/restore and eventual deletion.
const RESOLUTION_DDL: &str = "
CREATE TABLE IF NOT EXISTS bot_handoff_resolutions (
    loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
    handoff_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    task_id TEXT,
    PRIMARY KEY(loupist_id,handoff_id)
) STRICT;
CREATE INDEX IF NOT EXISTS bot_handoff_resolutions_by_task
    ON bot_handoff_resolutions(loupist_id,task_id) WHERE task_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS bot_handoff_task_updated
AFTER UPDATE OF status, data_json ON scheduled_tasks
BEGIN
    UPDATE bot_handoff_resolutions SET outcome=CASE
        WHEN json_extract(NEW.data_json,'$.declined_in_visit') IS NOT NULL THEN 'declined'
        WHEN json_extract(NEW.data_json,'$.awaiting_confirmation')=1 THEN 'proposed'
        ELSE NEW.status END
    WHERE loupist_id=NEW.loupist_id AND task_id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS bot_handoff_task_deleted
AFTER DELETE ON scheduled_tasks
BEGIN
    UPDATE bot_handoff_resolutions SET outcome=CASE
        WHEN outcome IN ('proposed','declined') THEN 'declined'
        ELSE 'deleted' END
    WHERE loupist_id=OLD.loupist_id AND task_id=OLD.id;
END;";

fn is_learning(id: &str) -> bool {
    id.starts_with(LEARNING_HANDOFF_PREFIX)
}

pub(crate) fn is_schedule(id: &str) -> bool {
    id.strip_prefix(crate::chat::home::HANDOFF_PREFIX)
        .is_some_and(|suffix| suffix.starts_with('-'))
}

pub(crate) fn is_tracked_handoff(id: &str) -> bool {
    is_learning(id) || is_schedule(id)
}

/// A pending request's expiration travels with proposal creation into the
/// owner transaction. A previously associated proposal has no deadline and
/// can only use the idempotent path for its own task.
#[derive(Clone)]
pub(crate) struct PendingHandoff {
    pub id: String,
    pub expires_at_ms: Option<i64>,
}

fn queued(state: &AppState, owner: &str) -> Result<Vec<BotQuestion>, CommandError> {
    let db = state.store.lock().map_err(map_store)?;
    db.execute_batch(QUEUE_DDL).map_err(map_sqlite)?;
    let mut stmt = db
        .prepare("SELECT body FROM bot_schedule_questions WHERE loupist_id=?1 ORDER BY rowid")
        .map_err(map_sqlite)?;
    let rows = stmt
        .query_map([owner], |row| row.get::<_, String>(0))
        .map_err(map_sqlite)?;
    rows.map(|row| serde_json::from_str(&row.map_err(map_sqlite)?).map_err(map_internal))
        .collect()
}

fn ensure_resolution_table(db: &Connection) -> StoreResult<()> {
    db.execute_batch(RESOLUTION_DDL)?;
    Ok(())
}

fn read_resolution(
    db: &Connection,
    owner: &str,
    id: &str,
) -> StoreResult<Option<HandoffResolution>> {
    let row: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT outcome,task_id FROM bot_handoff_resolutions WHERE loupist_id=?1 AND handoff_id=?2",
            [owner, id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    row.map(|(outcome, task_id)| {
        Ok(HandoffResolution {
            handoff_id: id.into(),
            post_id: id.into(),
            outcome: serde_json::from_value(Value::String(outcome))?,
            task_id,
            expires_at_ms: None,
        })
    })
    .transpose()
}

fn task_id(owner: &str, source_message_id: &str, handoff_id: &str) -> String {
    format!(
        "learning-{}",
        &crate::util::sha256(format!("{owner}\0{source_message_id}\0{handoff_id}").as_bytes())
            [..32]
    )
}

// Older builds could save a proposal and crash before removing its queue row.
// Recover an exact hash match while its original proposal message is available.
fn legacy_proposal(
    db: &Connection,
    owner: &str,
    handoff_id: &str,
) -> StoreResult<Option<(String, &'static str)>> {
    let mut stmt = db.prepare(
        "SELECT id, json_extract(data_json,'$.proposed_in_message_id'),
         json_extract(data_json,'$.declined_in_visit') IS NOT NULL
         FROM scheduled_tasks WHERE loupist_id=?1 AND
         json_extract(data_json,'$.kind')='learning' AND
         json_extract(data_json,'$.proposed_in_message_id') IS NOT NULL",
    )?;
    let rows = stmt.query_map([owner], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, bool>(2)?,
        ))
    })?;
    for row in rows {
        let (id, source, declined) = row?;
        if id == task_id(owner, &source, handoff_id) {
            return Ok(Some((id, if declined { "declined" } else { "proposed" })));
        }
    }
    Ok(None)
}

fn legacy_schedule(
    db: &Connection,
    owner: &str,
    handoff_id: &str,
) -> StoreResult<Option<(String, String)>> {
    let id = format!("scheduled-{handoff_id}");
    let outcome = db
        .query_row(
            "SELECT CASE
                WHEN json_extract(data_json, '$.declined_in_visit') IS NOT NULL THEN 'declined'
                WHEN json_extract(data_json, '$.awaiting_confirmation')=1 THEN 'proposed'
                ELSE status END
             FROM scheduled_tasks WHERE loupist_id=?1 AND id=?2",
            [owner, &id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(outcome.map(|outcome| (id, outcome)))
}

fn reconcile(
    state: &AppState,
    owner: &str,
    queue: &[BotQuestion],
    ids: &[&str],
) -> Result<BTreeMap<String, HandoffResolution>, CommandError> {
    if !ids.iter().any(|id| is_tracked_handoff(id)) {
        return Ok(BTreeMap::new());
    }
    let mut db = state.store.lock_loupist(owner).map_err(map_store)?;
    ensure_resolution_table(&db).map_err(map_store)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sqlite)?;
    let mut resolutions = BTreeMap::new();
    let now = now_ms();
    for id in ids.iter().copied().filter(|id| is_tracked_handoff(id)) {
        let mut stored = read_resolution(&tx, owner, id).map_err(map_store)?;
        if stored.is_none() && is_schedule(id) {
            if let Some((task, outcome)) = legacy_schedule(&tx, owner, id).map_err(map_store)? {
                tx.execute(
                    "INSERT INTO bot_handoff_resolutions VALUES (?1,?2,?3,?4)",
                    params![owner, id, outcome, task],
                )
                .map_err(map_sqlite)?;
                stored = read_resolution(&tx, owner, id).map_err(map_store)?;
            }
        }
        if let Some(question) = queue.iter().find(|q| q.receipt.task_id == id) {
            let expires_at = question
                .created_at_ms
                .saturating_add(crate::chat::cards::CARD_TTL_MS);
            let expired = now >= expires_at;
            if stored.is_none() {
                let recovered = if is_learning(id) && question.learning_question.is_none() {
                    legacy_proposal(&tx, owner, id).map_err(map_store)?
                } else {
                    None
                };
                let (task, outcome) = recovered.as_ref().map_or_else(
                    || (None, if expired { "expired" } else { "pending" }),
                    |(task, outcome)| (Some(task.as_str()), *outcome),
                );
                tx.execute(
                    "INSERT INTO bot_handoff_resolutions VALUES (?1,?2,?3,?4)",
                    params![owner, id, outcome, task],
                )
                .map_err(map_sqlite)?;
                stored = read_resolution(&tx, owner, id).map_err(map_store)?;
            } else if expired {
                tx.execute(
                    "UPDATE bot_handoff_resolutions SET outcome='expired'
                     WHERE loupist_id=?1 AND handoff_id=?2 AND outcome='pending'",
                    params![owner, id],
                )
                .map_err(map_sqlite)?;
                stored = read_resolution(&tx, owner, id).map_err(map_store)?;
            }
            if let Some(item) = stored
                .as_mut()
                .filter(|item| item.outcome == HandoffOutcome::Pending)
            {
                item.expires_at_ms = Some(expires_at);
            }
        }
        resolutions.insert(
            id.to_owned(),
            stored.unwrap_or_else(|| HandoffResolution {
                handoff_id: id.into(),
                post_id: id.into(),
                outcome: HandoffOutcome::Unknown,
                task_id: None,
                expires_at_ms: None,
            }),
        );
    }
    tx.commit().map_err(map_sqlite)?;
    Ok(resolutions)
}

pub(crate) fn resolutions(
    state: &AppState,
    owner: &str,
    ids: &[&str],
) -> Result<BTreeMap<String, HandoffResolution>, CommandError> {
    if !ids.iter().any(|id| is_tracked_handoff(id)) {
        return Ok(BTreeMap::new());
    }
    reconcile(state, owner, &queued(state, owner)?, ids)
}

/// Committed outcomes also belong to historical receipts after their queue row is gone.
pub(crate) fn all_resolutions(
    state: &AppState,
    owner: &str,
) -> StoreResult<Vec<HandoffResolution>> {
    let db = state.store.lock_loupist(owner)?;
    ensure_resolution_table(&db)?;
    let mut stmt=db.prepare("SELECT handoff_id,outcome,task_id FROM bot_handoff_resolutions WHERE loupist_id=?1 ORDER BY handoff_id")?;
    let rows = stmt.query_map([owner], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get(2)?))
    })?;
    rows.map(|row| {
        let (id, outcome, task_id) = row?;
        Ok(HandoffResolution {
            post_id: id.clone(),
            handoff_id: id,
            outcome: serde_json::from_value(Value::String(outcome))?,
            task_id,
            expires_at_ms: None,
        })
    })
    .collect()
}

pub(crate) fn pending(state: &AppState, owner: &str) -> Result<Vec<BotQuestion>, CommandError> {
    let queue = queued(state, owner)?;
    let ids = queue
        .iter()
        .map(|q| q.receipt.task_id.as_str())
        .collect::<Vec<_>>();
    let mut status = reconcile(state, owner, &queue, &ids)?;
    let mut pending = Vec::new();
    for mut question in queue {
        if let Some(resolution) = status.remove(&question.receipt.task_id) {
            if resolution.outcome != HandoffOutcome::Pending {
                clear_queue(state, owner, &question.receipt.task_id)?;
                continue;
            }
            question.receipt.resolution = Some(resolution);
        }
        pending.push(question);
    }
    Ok(pending)
}

pub(crate) fn enqueue(
    state: &AppState,
    owner: &str,
    mut question: BotQuestion,
) -> Result<BotQuestion, CommandError> {
    let id = question.receipt.task_id.clone();
    if let Some(record) = &question.learning_question {
        record.validate().map_err(map_store)?;
        if record.handoff_id != id
            || record.request != question.prompt
            || question.receipt.question_kind != Some(record.kind)
        {
            return Err(CommandError::invalid("Learning question identity changed"));
        }
    }
    if is_tracked_handoff(&id) {
        let mut status = resolutions(state, owner, &[&id])?;
        if let Some(resolution) = status.remove(&id) {
            if !matches!(
                resolution.outcome,
                HandoffOutcome::Unknown | HandoffOutcome::Pending
            ) {
                question.receipt.resolution = Some(resolution);
                return Ok(question);
            }
        }
    }
    let mut question: BotQuestion = {
        let mut db = state.store.lock().map_err(map_store)?;
        db.execute_batch(QUEUE_DDL).map_err(map_internal)?;
        let tx = db.transaction().map_err(map_internal)?;
        tx.execute(
            "INSERT OR IGNORE INTO bot_schedule_questions SELECT ?1,?2,?3
            WHERE (SELECT count(*) FROM bot_schedule_questions WHERE loupist_id=?1) < 100",
            params![
                owner,
                id,
                serde_json::to_string(&question).map_err(map_internal)?
            ],
        )
        .map_err(map_internal)?;
        let saved: String = tx
            .query_row(
                "SELECT body FROM bot_schedule_questions WHERE loupist_id=?1 AND id=?2",
                params![owner, id],
                |row| row.get(0),
            )
            .map_err(|_| CommandError::invalid("Too many pending Bot requests"))?;
        tx.commit().map_err(map_internal)?;
        serde_json::from_str(&saved).map_err(map_internal)?
    };
    if is_tracked_handoff(&id) {
        question.receipt.resolution = resolutions(state, owner, &[&id])?.remove(&id);
        if question.receipt.resolution.as_ref().is_some_and(|item| {
            !matches!(
                item.outcome,
                HandoffOutcome::Unknown | HandoffOutcome::Pending
            )
        }) {
            clear_queue(state, owner, &id)?;
        }
    }
    crate::briefings::desktop::changed(owner);
    Ok(question)
}

/// Called inside the task creation transaction, before the catalog queue is
/// cleared. Only a still-pending handoff can be consumed by a new proposal.
pub(crate) fn associate_proposal_in(
    db: &Connection,
    owner: &str,
    handoff: &PendingHandoff,
    task: &str,
) -> StoreResult<()> {
    let changed = db.execute(
        "UPDATE bot_handoff_resolutions SET outcome='proposed',task_id=?3
         WHERE loupist_id=?1 AND handoff_id=?2 AND outcome='pending' AND task_id IS NULL AND ?4>?5",
        params![owner, handoff.id, task, handoff.expires_at_ms, now_ms()],
    )?;
    if changed == 0
        && read_resolution(db, owner, &handoff.id)?.is_none_or(|item| {
            item.outcome != HandoffOutcome::Proposed || item.task_id.as_deref() != Some(task)
        })
    {
        return Err(StoreError::Conflict("handoff is no longer pending"));
    }
    Ok(())
}

pub(crate) fn decline(state: &AppState, owner: &str, id: &str) -> Result<(), CommandError> {
    let expires_at = resolutions(state, owner, &[id])?
        .remove(id)
        .filter(|item| item.outcome == HandoffOutcome::Pending && item.task_id.is_none())
        .and_then(|item| item.expires_at_ms)
        .ok_or_else(|| CommandError::conflict("handoff is no longer pending"))?;
    let db = state.store.lock_loupist(owner).map_err(map_store)?;
    let changed = db
        .execute(
            "UPDATE bot_handoff_resolutions SET outcome='declined'
         WHERE loupist_id=?1 AND handoff_id=?2 AND outcome='pending' AND task_id IS NULL AND ?3>?4",
            params![owner, id, expires_at, now_ms()],
        )
        .map_err(map_sqlite)?;
    drop(db);
    if changed != 1 {
        return Err(CommandError::conflict("handoff is no longer pending"));
    }
    resolve(state, owner, id)
}

pub(crate) fn resolve(state: &AppState, owner: &str, id: &str) -> Result<(), CommandError> {
    clear_queue(state, owner, id)?;
    crate::briefings::desktop::changed(owner);
    Ok(())
}

fn clear_queue(state: &AppState, owner: &str, id: &str) -> Result<(), CommandError> {
    state
        .store
        .lock()
        .map_err(map_store)?
        .execute(
            "DELETE FROM bot_schedule_questions WHERE loupist_id=?1 AND id=?2",
            [owner, id],
        )
        .map_err(map_sqlite)?;
    Ok(())
}

pub(crate) fn learning_model_context(question: &LearningQuestion) -> Value {
    json!({
        "handoff_id": question.handoff_id,
        "prompt": question.request,
        "subjects": question.subjects,
        "question": "Ask whether the user wants a learning program and whether they have a cadence preference.",
        "answer": "This is a host learning handoff. When the user wants the program, propose it with learning_program_save: use this handoff_id as request_key and use the prompt, answer and subjects as the brief's context. Nothing runs before user confirmation. If the user declines or a listed task already does this work, clear this request with schedule_delete and expected_revision 1."
    })
}
