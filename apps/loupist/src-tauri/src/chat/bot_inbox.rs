//! Durable Home submissions. The catalog owns pending inputs even when a
//! workspace is unavailable. Only the Chat admission transaction consumes them.
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::{
    app::{AppState, CommandError, CommandErrorCode},
    commands::{
        map_store, now_ms,
        types::{ChatAttachmentInput, ChatSendRequest, ChatStreamEvent},
    },
    domain::{ChatMessageStatus, ChatRole, ChatSession},
    store::{StoreError, StoreResult},
};

#[cfg(test)]
mod tests;

const DISPATCH_RETRY: std::time::Duration = std::time::Duration::from_millis(250);
const MAX_PENDING: i64 = 32;
const MAX_ATTACHMENT_BYTES: i64 = 128 * 1024 * 1024;
const ROW: &str = "client_uuid, seq, revision, state, hold_reason, created_at_ms,
                   run_id, user_message_id, answer_id, preview";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BotInboxState {
    Queued,
    Claiming,
    Held,
    Admitted,
    Completed,
    Stopped,
    Failed,
    Interrupted,
    Withdrawn,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BotInboxHold {
    Offline,
    ReplyStopped,
    ReplyFailed,
    Interrupted,
    SetupFailed,
    HistoryChanged,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct BotInboxAttachment {
    pub filename: String,
    pub media_type: String,
    pub size_bytes: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct BotInboxPreview {
    pub prompt: String,
    pub attachments: Vec<BotInboxAttachment>,
    pub as_of: Option<String>,
    pub use_memory: bool,
    pub update_memory: bool,
    pub model_profile_id: String,
    pub pins: Vec<crate::commands::types::ChatKnowledgePin>,
    pub selected_artifact: Option<crate::commands::types::ChatArtifactSelection>,
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct BotInboxItem {
    pub client_uuid: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub seq: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub revision: i64,
    pub state: BotInboxState,
    pub hold_reason: Option<BotInboxHold>,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at_ms: i64,
    pub run_id: Option<String>,
    pub user_message_id: Option<String>,
    pub answer_id: Option<String>,
    pub preview: Option<BotInboxPreview>,
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct BotInboxChanged {
    pub loupist_id: String,
    pub item: BotInboxItem,
}

type Lanes = Mutex<HashMap<String, watch::Sender<()>>>;

#[derive(Clone, Default)]
pub(crate) struct Runtime {
    lanes: Arc<Lanes>,
    offline: Arc<AtomicBool>,
}

impl Runtime {
    pub(crate) fn offline(&self) -> bool {
        self.offline.load(Ordering::Acquire)
    }
}

fn init(db: &Connection) -> StoreResult<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS bot_inbox (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
            client_uuid TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            created_at_ms INTEGER NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('queued','claiming','held','admitted',
                'completed','stopped','failed','interrupted','withdrawn')),
            hold_reason TEXT,
            payload TEXT,
            preview TEXT,
            branch TEXT,
            run_id TEXT,
            user_message_id TEXT,
            answer_id TEXT,
            UNIQUE(loupist_id, client_uuid)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS bot_inbox_owner_seq ON bot_inbox(loupist_id, seq);
        CREATE UNIQUE INDEX IF NOT EXISTS bot_inbox_run ON bot_inbox(run_id) WHERE run_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS bot_inbox_attachments (
            seq INTEGER NOT NULL REFERENCES bot_inbox(seq) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            bytes BLOB NOT NULL,
            PRIMARY KEY(seq, position)
        ) STRICT;",
    )?;
    Ok(())
}

fn exists(db: &Connection) -> StoreResult<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bot_inbox')",
        [],
        |r| r.get(0),
    )?)
}

pub(crate) fn recover(db: &mut Connection) -> StoreResult<()> {
    if !exists(db)? {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE bot_inbox SET revision=revision+1, hold_reason='interrupted'
         WHERE state='held' AND hold_reason='offline' AND loupist_id IN (
            SELECT loupist_id FROM bot_inbox WHERE state IN ('claiming','admitted')
         )",
        [],
    )?;
    // The Chat transaction distinguishes an unstarted claim from an admitted
    // request that may already have executed tools. Never replay the latter.
    tx.execute(
        "UPDATE bot_inbox SET revision=revision+1, hold_reason='interrupted',
            state=CASE WHEN state='admitted' THEN 'interrupted' ELSE 'held' END,
            run_id=CASE WHEN state='claiming' THEN NULL ELSE run_id END
         WHERE state IN ('queued','claiming','admitted')",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn interrupted_ids(
    db: &Connection,
    owner: &str,
) -> StoreResult<HashMap<String, String>> {
    if !exists(db)? {
        return Ok(HashMap::new());
    }
    let mut query = db.prepare(
        "SELECT user_message_id,answer_id FROM bot_inbox
        WHERE loupist_id=?1 AND state='interrupted' AND answer_id IS NOT NULL",
    )?;
    let ids = query
        .query_map([owner], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<HashMap<_, _>, _>>()?;
    Ok(ids)
}

pub(crate) fn reconcile_interrupted(
    catalog: &mut Connection,
    folder: &Connection,
    owner: &str,
    ids: &HashMap<String, String>,
) -> StoreResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let json: Option<String> = folder
        .query_row(
            "SELECT data_json FROM chat_sessions
        WHERE loupist_id=?1 AND id=?2",
            params![owner, super::home::home_thread_id(owner)],
            |r| r.get(0),
        )
        .optional()?;
    let Some(chat) = json.and_then(|json| serde_json::from_str::<ChatSession>(&json).ok()) else {
        return Ok(());
    };
    let tx = catalog.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut changed = Vec::new();
    for messages in std::iter::once(chat.messages.as_slice()).chain(
        chat.versions
            .iter()
            .map(|version| version.messages.as_slice()),
    ) {
        let mut user = None;
        for message in messages
            .iter()
            .filter(|message| !message.steer && !message.is_bot_post())
        {
            if message.role == ChatRole::User {
                user = Some(&message.id);
            } else if let Some(user) = user
                .take_if(|_| message.role == ChatRole::Assistant)
                .filter(|id| ids.contains_key(*id))
            {
                let (state, hold) = match message.status {
                    ChatMessageStatus::Complete => ("completed", None),
                    ChatMessageStatus::Error => ("failed", None),
                    _ => ("interrupted", Some("interrupted")),
                };
                changed.extend(update_items(
                    &tx,
                    "UPDATE bot_inbox SET state=?3,hold_reason=?4,answer_id=?5,revision=revision+1
                    WHERE loupist_id=?1 AND user_message_id=?2 AND state='interrupted'
                        AND (state!=?3 OR answer_id!=?5)",
                    params![owner, user, state, hold, message.id],
                )?);
            }
        }
    }
    tx.commit()?;
    if !changed.is_empty() {
        let owner = owner.to_owned();
        // Folder opening owns both store locks. Publish on the runtime so a
        // listener can read the reconciled receipt without re-entering them.
        tauri::async_runtime::spawn(async move {
            publish_changes(&owner, changed);
        });
    }
    Ok(())
}

fn decode<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<T>> {
    row.get::<_, Option<String>>(index)?
        .map(|value| {
            serde_json::from_str(&value).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    index,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()
}

fn enum_value<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<T>> {
    row.get::<_, Option<String>>(index)?
        .map(|value| {
            serde_json::from_value(serde_json::Value::String(value)).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    index,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()
}

fn item(row: &rusqlite::Row<'_>) -> rusqlite::Result<BotInboxItem> {
    Ok(BotInboxItem {
        client_uuid: row.get(0)?,
        seq: row.get(1)?,
        revision: row.get(2)?,
        state: enum_value(row, 3)?.ok_or(rusqlite::Error::InvalidQuery)?,
        hold_reason: enum_value(row, 4)?,
        created_at_ms: row.get(5)?,
        run_id: row.get(6)?,
        user_message_id: row.get(7)?,
        answer_id: row.get(8)?,
        preview: decode(row, 9)?,
    })
}

fn read(db: &Connection, owner: &str, id: &str) -> StoreResult<BotInboxItem> {
    Ok(db.query_row(
        &format!("SELECT {ROW} FROM bot_inbox WHERE loupist_id=?1 AND client_uuid=?2"),
        params![owner, id],
        item,
    )?)
}

pub(crate) fn snapshot(state: &AppState, owner: &str) -> StoreResult<Vec<BotInboxItem>> {
    let db = state.store.lock()?;
    if !exists(&db)? {
        return Ok(Vec::new());
    }
    let mut query = db.prepare(&format!(
        "SELECT {ROW} FROM bot_inbox WHERE loupist_id=?1 ORDER BY seq"
    ))?;
    let items = query
        .query_map([owner], item)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(items)
}

pub(crate) fn existing(
    state: &AppState,
    owner: &str,
    id: &str,
    fingerprint: &str,
) -> StoreResult<Option<BotInboxItem>> {
    let db = state.store.lock()?;
    if !exists(&db)? {
        return Ok(None);
    }
    existing_in(&db, owner, id, fingerprint)
}

fn existing_in(
    db: &Connection,
    owner: &str,
    id: &str,
    fingerprint: &str,
) -> StoreResult<Option<BotInboxItem>> {
    let saved: Option<String> = db
        .query_row(
            "SELECT fingerprint FROM bot_inbox WHERE loupist_id=?1 AND client_uuid=?2",
            params![owner, id],
            |r| r.get(0),
        )
        .optional()?;
    match saved {
        Some(saved) if saved == fingerprint => Ok(Some(read(db, owner, id)?)),
        Some(_) => Err(StoreError::Conflict(
            "Bot submission ID already has a different payload",
        )),
        None => Ok(None),
    }
}

pub(crate) struct Submission {
    pub(crate) turn: ChatSendRequest,
    pub(crate) preview: BotInboxPreview,
    pub(crate) attachments: Vec<Vec<u8>>,
    pub(crate) branch: Option<String>,
}

pub(crate) fn enqueue(
    state: &AppState,
    id: &str,
    fingerprint: &str,
    submission: Submission,
) -> StoreResult<BotInboxItem> {
    let owner = &submission.turn.loupist_id;
    let mut db = state.store.lock()?;
    init(&db)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(saved) = existing_in(&tx, owner, id, fingerprint)? {
        return Ok(saved);
    }
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM bot_inbox WHERE loupist_id=?1 AND state IN ('queued','claiming','held')",
        [owner], |r| r.get(0),
    )?;
    let bytes: i64 = tx.query_row(
        "SELECT coalesce(sum(length(bytes)),0) FROM bot_inbox_attachments
         WHERE seq IN (SELECT seq FROM bot_inbox WHERE loupist_id=?1)",
        [owner],
        |r| r.get(0),
    )?;
    let incoming = submission
        .attachments
        .iter()
        .map(|bytes| bytes.len() as i64)
        .sum::<i64>();
    if count >= MAX_PENDING || bytes + incoming > MAX_ATTACHMENT_BYTES {
        return Err(StoreError::Conflict("The Bot inbox is full"));
    }
    let prior: Option<String> = tx.query_row(
        "SELECT hold_reason FROM bot_inbox WHERE loupist_id=?1 AND state='held' ORDER BY seq LIMIT 1",
        [owner], |r| r.get(0),
    ).optional()?;
    let hold = prior.or_else(|| state.bot_inbox.offline().then(|| "offline".to_owned()));
    tx.execute(
        "INSERT INTO bot_inbox(loupist_id,client_uuid,fingerprint,created_at_ms,state,hold_reason,payload,preview,branch)
         VALUES(?1,?2,?3,?4,CASE WHEN ?5 IS NULL THEN 'queued' ELSE 'held' END,?5,?6,?7,?8)",
        params![owner,id,fingerprint,now_ms(),hold,serde_json::to_string(&submission.turn)?,
            serde_json::to_string(&submission.preview)?,submission.branch],
    )?;
    let seq = tx.last_insert_rowid();
    for (position, bytes) in submission.attachments.iter().enumerate() {
        tx.execute(
            "INSERT INTO bot_inbox_attachments VALUES(?1,?2,?3)",
            params![seq, position as i64, bytes],
        )?;
    }
    let saved = read(&tx, owner, id)?;
    tx.commit()?;
    Ok(saved)
}

pub(crate) fn edit(
    state: &AppState,
    owner: &str,
    id: &str,
    revision: i64,
    prompt: &str,
) -> StoreResult<BotInboxItem> {
    let mut db = state.store.lock()?;
    init(&db)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE bot_inbox SET payload=json_set(payload,'$.prompt',?4), preview=json_set(preview,'$.prompt',?4),
            revision=revision+1 WHERE loupist_id=?1 AND client_uuid=?2 AND revision=?3
            AND state IN ('queued','held') AND (?4!='' OR EXISTS(SELECT 1 FROM bot_inbox_attachments WHERE seq=bot_inbox.seq))",
        params![owner,id,revision,prompt],
    )?;
    if changed != 1 {
        return Err(StoreError::Conflict(
            "Bot input changed, was claimed, or has no content",
        ));
    }
    let saved = read(&tx, owner, id)?;
    tx.commit()?;
    Ok(saved)
}

pub(crate) fn withdraw(state: &AppState, owner: &str, id: &str) -> StoreResult<BotInboxItem> {
    let mut db = state.store.lock()?;
    init(&db)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE bot_inbox SET state='withdrawn', revision=revision+1, hold_reason=NULL,
            payload=NULL, preview=NULL, branch=NULL
         WHERE loupist_id=?1 AND client_uuid=?2 AND state IN ('queued','held')",
        params![owner, id],
    )?;
    let saved = read(&tx, owner, id)?;
    if changed == 0 && saved.state != BotInboxState::Withdrawn {
        return Err(StoreError::Conflict("Bot input was already claimed"));
    }
    delete_bytes(&tx, saved.seq)?;
    tx.commit()?;
    Ok(saved)
}

fn delete_bytes(tx: &Transaction<'_>, seq: i64) -> StoreResult<()> {
    tx.execute("DELETE FROM bot_inbox_attachments WHERE seq=?1", [seq])?;
    Ok(())
}

fn update_items(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> StoreResult<Vec<BotInboxItem>> {
    let mut statement = db.prepare(&format!("{sql} RETURNING {ROW}"))?;
    let mut items = statement
        .query_map(params, item)?
        .collect::<Result<Vec<_>, _>>()?;
    items.sort_by_key(|item| item.seq);
    Ok(items)
}

pub(crate) fn resume(state: &AppState, owner: &str) -> StoreResult<Vec<BotInboxItem>> {
    let db = state.store.lock()?;
    if !exists(&db)? || state.bot_inbox.offline() {
        return Ok(Vec::new());
    }
    update_items(
        &db,
        "UPDATE bot_inbox SET state='queued', hold_reason=NULL, revision=revision+1,
            branch=CASE WHEN hold_reason='history_changed' THEN NULL ELSE branch END
         WHERE loupist_id=?1 AND state='held'",
        [owner],
    )
}

pub(crate) fn branch(chat: &ChatSession) -> String {
    let versions = chat
        .versions
        .iter()
        .map(|version| version.id.as_str())
        .collect::<Vec<_>>();
    crate::util::sha256(versions.join("\0").as_bytes())
}

fn head(db: &Connection, owner: &str) -> StoreResult<Option<BotInboxItem>> {
    if !exists(db)? {
        return Ok(None);
    }
    Ok(db
        .query_row(
            &format!(
                "SELECT {ROW} FROM bot_inbox WHERE loupist_id=?1
            AND state IN ('queued','claiming','held','admitted') ORDER BY seq LIMIT 1"
            ),
            [owner],
            item,
        )
        .optional()?)
}

pub(crate) struct Claim {
    seq: i64,
    run_id: String,
    branch: Option<String>,
}

impl Claim {
    pub(crate) fn run_id(&self) -> &str {
        &self.run_id
    }

    pub(crate) fn verify_chat(&self, chat: &ChatSession) -> Result<(), CommandError> {
        if self
            .branch
            .as_ref()
            .is_some_and(|saved| saved != &branch(chat))
        {
            return Err(CommandError::conflict(
                "Bot history changed while this input was waiting",
            ));
        }
        if chat
            .messages
            .iter()
            .rfind(|message| {
                !message.steer
                    && !message.is_bot_post()
                    && matches!(message.role, ChatRole::User | ChatRole::Assistant)
            })
            .is_some_and(|message| message.role == ChatRole::User)
        {
            return Err(CommandError::conflict(
                "Bot's previous answer has not settled",
            ));
        }
        Ok(())
    }

    pub(crate) fn is_admitted(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        user: &str,
        answer: &str,
    ) -> StoreResult<bool> {
        Ok(tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM main.bot_inbox WHERE seq=?1 AND loupist_id=?2
                AND run_id=?3 AND state='admitted' AND user_message_id=?4 AND answer_id=?5)",
            params![self.seq, owner, self.run_id, user, answer],
            |row| row.get(0),
        )?)
    }

    pub(crate) fn admit(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        user: &str,
        answer: &str,
    ) -> StoreResult<()> {
        let changed = tx.execute(
            "UPDATE main.bot_inbox SET state='admitted', revision=revision+1, user_message_id=?4,
                answer_id=?5, payload=NULL, preview=NULL, branch=NULL
             WHERE loupist_id=?1 AND seq=?2 AND run_id=?3 AND state='claiming'
                AND seq=(SELECT min(seq) FROM main.bot_inbox WHERE loupist_id=?1 AND state IN ('queued','claiming','held','admitted'))",
            params![owner,self.seq,self.run_id,user,answer],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("Bot inbox changed during admission"));
        }
        delete_bytes(tx, self.seq)
    }
}

fn claim(
    state: &AppState,
    owner: &str,
    seq: i64,
    run_id: String,
) -> StoreResult<Option<(Claim, ChatSendRequest, BotInboxItem)>> {
    let mut db = state.store.lock()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(next) =
        head(&tx, owner)?.filter(|row| row.seq == seq && row.state == BotInboxState::Queued)
    else {
        return Ok(None);
    };
    if state.bot_inbox.offline() {
        return Ok(None);
    }
    let (payload, branch) = tx.query_row(
        "SELECT payload,branch FROM bot_inbox WHERE seq=?1",
        [seq],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
    )?;
    let mut turn: ChatSendRequest = serde_json::from_str(&payload)?;
    turn.run_id.clone_from(&run_id);
    let preview = next
        .preview
        .ok_or(StoreError::Conflict("Bot input preview is missing"))?;
    let mut query =
        tx.prepare("SELECT bytes FROM bot_inbox_attachments WHERE seq=?1 ORDER BY position")?;
    let bytes = query
        .query_map([seq], |r| r.get::<_, Vec<u8>>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(query);
    if bytes.len() != preview.attachments.len() {
        return Err(StoreError::Conflict("Bot input attachments are missing"));
    }
    turn.attachments = preview
        .attachments
        .into_iter()
        .zip(bytes)
        .map(|(file, bytes)| ChatAttachmentInput {
            filename: file.filename,
            media_type: file.media_type,
            data_base64: STANDARD.encode(bytes),
        })
        .collect();
    tx.execute(
        "UPDATE bot_inbox SET state='claiming', revision=revision+1, run_id=?2 WHERE seq=?1",
        params![seq, run_id],
    )?;
    let saved = read(&tx, owner, &next.client_uuid)?;
    tx.commit()?;
    Ok(Some((
        Claim {
            seq,
            run_id,
            branch,
        },
        turn,
        saved,
    )))
}

pub(crate) fn changed(
    state: &AppState,
    owner: &str,
    items: impl IntoIterator<Item = BotInboxItem>,
) {
    publish_changes(owner, items);
    signal(state, owner);
}

fn publish_changes(owner: &str, items: impl IntoIterator<Item = BotInboxItem>) {
    for item in items {
        crate::briefings::desktop::emit(
            crate::events::BOT_INBOX_CHANGED,
            BotInboxChanged {
                loupist_id: owner.into(),
                item,
            },
        );
    }
}

fn signal(state: &AppState, owner: &str) {
    let lanes = state
        .bot_inbox
        .lanes
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if let Some(signal) = lanes.get(owner) {
        signal.send_replace(());
    }
}

pub(crate) fn publish_admitted(state: &AppState, owner: &str, claim: &Claim) {
    let entry = (|| -> StoreResult<BotInboxItem> {
        let db = state.store.lock()?;
        Ok(db.query_row(
            &format!("SELECT {ROW} FROM bot_inbox WHERE seq=?1"),
            [claim.seq],
            item,
        )?)
    })();
    if let Ok(entry) = entry {
        changed(state, owner, [entry]);
    }
}

impl BotInboxHold {
    fn as_str(self) -> &'static str {
        match self {
            Self::Offline => "offline",
            Self::ReplyStopped => "reply_stopped",
            Self::ReplyFailed => "reply_failed",
            Self::Interrupted => "interrupted",
            Self::SetupFailed => "setup_failed",
            Self::HistoryChanged => "history_changed",
        }
    }
}

fn hold(tx: &Transaction<'_>, owner: &str, reason: BotInboxHold) -> StoreResult<Vec<BotInboxItem>> {
    update_items(
        tx,
        "UPDATE bot_inbox SET state='held', revision=revision+1, hold_reason=?2
         WHERE loupist_id=?1 AND (state='queued' OR (state='held' AND hold_reason='offline'))",
        params![owner, reason.as_str()],
    )
}

pub(crate) fn terminal(
    state: &AppState,
    owner: &str,
    run_id: &str,
    from_inbox: bool,
    event: &ChatStreamEvent,
) {
    let (status, answer, reason) = match event {
        ChatStreamEvent::Completed { message_id, .. } => {
            ("completed", Some(message_id.as_str()), None)
        }
        ChatStreamEvent::Aborted { .. } => ("stopped", None, Some(BotInboxHold::ReplyStopped)),
        ChatStreamEvent::Error { message_id, .. } => (
            "failed",
            Some(message_id.as_str()),
            Some(BotInboxHold::ReplyFailed),
        ),
        _ => return,
    };
    let result = crate::store::bounded_chat_save(|| -> StoreResult<Vec<BotInboxItem>> {
        let mut db = state.store.lock()?;
        if !exists(&db)? {
            return Ok(Vec::new());
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut items = update_items(
            &tx,
            "UPDATE bot_inbox SET state=?3, revision=revision+1, answer_id=coalesce(?4,answer_id)
             WHERE loupist_id=?1 AND run_id=?2 AND state='admitted'",
            params![owner, run_id, status, answer],
        )?;
        if let Some(reason) = reason.filter(|_| !from_inbox || !items.is_empty()) {
            items.extend(hold(&tx, owner, reason)?);
        }
        tx.commit()?;
        Ok(items)
    });
    match result {
        Ok(items) => changed(state, owner, items),
        Err(_) => eprintln!("Bot inbox could not record a terminal receipt"),
    }
}

pub(crate) fn pause_for_stop(
    state: &AppState,
    owner: &str,
    run_id: &str,
) -> Result<(), CommandError> {
    let mut db = state.store.lock().map_err(map_store)?;
    if !exists(&db).map_err(map_store)?
        || state.run_coordinator.active_home_owner(run_id)?.as_deref() != Some(owner)
    {
        return Ok(());
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(StoreError::from)
        .map_err(map_store)?;
    let items = hold(&tx, owner, BotInboxHold::ReplyStopped).map_err(map_store)?;
    tx.commit().map_err(StoreError::from).map_err(map_store)?;
    drop(db);
    changed(state, owner, items);
    Ok(())
}

fn setup_refused(
    state: &AppState,
    owner: &str,
    claim: &Claim,
    reason: BotInboxHold,
) -> StoreResult<()> {
    let mut db = state.store.lock()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut items = update_items(
        &tx,
        "UPDATE bot_inbox SET state='held', revision=revision+1, run_id=NULL, hold_reason=?2
         WHERE seq=?1 AND state='claiming'",
        params![claim.seq, reason.as_str()],
    )?;
    if !items.is_empty() {
        items.extend(hold(&tx, owner, reason)?);
    }
    tx.commit()?;
    drop(db);
    changed(state, owner, items);
    Ok(())
}

pub(crate) fn set_online(state: &AppState, online: bool) -> StoreResult<()> {
    let db = state.store.lock()?;
    state.bot_inbox.offline.store(!online, Ordering::Release);
    if !exists(&db)? {
        return Ok(());
    }
    let mut select = db.prepare(
        "SELECT DISTINCT loupist_id FROM bot_inbox WHERE state='queued' OR hold_reason=?1",
    )?;
    let owners = select
        .query_map([BotInboxHold::Offline.as_str()], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(select);
    for owner in &owners {
        let items = if online {
            update_items(
                &db,
                "UPDATE bot_inbox SET state='queued',hold_reason=NULL,revision=revision+1
                 WHERE loupist_id=?1 AND state='held' AND hold_reason=?2",
                params![owner, BotInboxHold::Offline.as_str()],
            )?
        } else {
            update_items(
                &db,
                "UPDATE bot_inbox SET state='held',hold_reason=?2,revision=revision+1
                 WHERE loupist_id=?1 AND state='queued'",
                params![owner, BotInboxHold::Offline.as_str()],
            )?
        };
        changed(state, owner, items);
    }
    drop(db);
    if online {
        for owner in owners {
            wake(state, &owner);
        }
    }
    Ok(())
}

pub(crate) fn wake(state: &AppState, owner: &str) {
    if state.run_coordinator.is_shutting_down() {
        return;
    }
    let mut lanes = state
        .bot_inbox
        .lanes
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if let Some(signal) = lanes.get(owner) {
        signal.send_replace(());
        return;
    }
    let (sender, signal) = watch::channel(());
    lanes.insert(owner.into(), sender);
    let owner = owner.to_owned();
    let state = state.clone();
    tauri::async_runtime::spawn(async move {
        drain_lane(&state, &owner, signal).await;
    });
}

async fn drain_lane(state: &AppState, owner: &str, mut signal: watch::Receiver<()>) {
    let mut runs = state.run_coordinator.subscribe();
    while !state.run_coordinator.is_shutting_down() {
        signal.borrow_and_update();
        runs.borrow_and_update();
        match dispatch_next(state, owner).await {
            Ok(true) => tokio::select! {
                _ = signal.changed() => {},
                _ = runs.changed() => {},
            },
            Err(error) if error.code == CommandErrorCode::StoreBusy => tokio::select! {
                _ = signal.changed() => {},
                _ = tokio::time::sleep(DISPATCH_RETRY) => {},
            },
            Err(error) if error.code == CommandErrorCode::MaintenanceActive => {
                let available = tokio::select! {
                    available = state.maintenance.wait_until_available() => available,
                    _ = signal.changed() => Ok(()),
                    _ = runs.changed() => Ok(()),
                };
                if available.is_err() {
                    hold_dispatch_failure(state, owner).await;
                }
            }
            Err(_) => hold_dispatch_failure(state, owner).await,
            Ok(false) => {
                // Serialize exit with wake so a submit racing an idle read is seen.
                let mut lanes = state
                    .bot_inbox
                    .lanes
                    .lock()
                    .unwrap_or_else(|err| err.into_inner());
                if signal.has_changed().unwrap_or(false) {
                    continue;
                }
                lanes.remove(owner);
                return;
            }
        }
    }
    state
        .bot_inbox
        .lanes
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .remove(owner);
}

async fn hold_dispatch_failure(state: &AppState, owner: &str) {
    // Keep the lane responsible for the hold if storage cannot record it yet.
    // A failed setup may also have left its own pre-admission claim behind.
    let persist = || -> StoreResult<Vec<BotInboxItem>> {
        let mut db = state.store.lock()?;
        if !exists(&db)? {
            return Ok(Vec::new());
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let items = update_items(
            &tx,
            "UPDATE bot_inbox SET state='held', revision=revision+1, run_id=NULL, hold_reason=?2
             WHERE loupist_id=?1 AND state IN ('queued','claiming')",
            params![owner, BotInboxHold::SetupFailed.as_str()],
        )?;
        tx.commit()?;
        Ok(items)
    };
    while !state.run_coordinator.is_shutting_down() {
        if let Ok(items) = persist() {
            changed(state, owner, items);
            return;
        }
        tokio::time::sleep(DISPATCH_RETRY).await;
    }
}

/// Returns true while this Home needs another wake. A live claim or admission
/// is a barrier even if the model slot was released before its event arrived.
async fn dispatch_next(state: &AppState, owner: &str) -> Result<bool, CommandError> {
    use crate::commands::chat_runtime::{send_chat, ChatAdmission, ChatEventSink};
    let next = {
        let db = state.store.lock().map_err(map_store)?;
        head(&db, owner).map_err(map_store)?
    };
    let Some(next) = next else {
        return Ok(false);
    };
    match next.state {
        BotInboxState::Claiming | BotInboxState::Admitted => return Ok(true),
        BotInboxState::Queued => {}
        _ => return Ok(false),
    }
    if state.bot_inbox.offline() || state.run_coordinator.is_shutting_down() {
        return Ok(false);
    }
    let thread = super::home::home_thread_id(owner);
    let run_id = format!("bot-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let mut admission = match ChatAdmission::new(state, &run_id, owner, &thread) {
        Ok(admission) => admission,
        Err(error)
            if matches!(
                error.code,
                CommandErrorCode::Conflict | CommandErrorCode::MemoryBusy
            ) =>
        {
            return Ok(true)
        }
        Err(error) => return Err(error),
    };
    super::home::deliver_before_bot_claim(state, owner)?;
    let Some((claim, turn, entry)) = claim(state, owner, next.seq, run_id).map_err(map_store)?
    else {
        return Ok(true);
    };
    changed(state, owner, [entry]);
    let claim = Arc::new(claim);
    admission.bot_inbox = Some(claim.clone());
    let live = state.live_handoffs.start(owner, &thread, claim.run_id());
    let baseline = live.chat.clone();
    let sink = ChatEventSink::new(move |event| {
        live.chat.publish(event);
        Ok(())
    })
    .with_baseline(move |chat| {
        if let Ok(thread) = crate::commands::types::chat_dto(chat) {
            baseline.set_baseline(thread);
        }
    });
    if let Err(error) = send_chat(turn, sink, state, Some(admission)).await {
        let reason = if error.message == "Bot history changed while this input was waiting" {
            BotInboxHold::HistoryChanged
        } else {
            BotInboxHold::SetupFailed
        };
        if setup_refused(state, owner, &claim, reason).is_err() {
            hold_dispatch_failure(state, owner).await;
        }
    }
    Ok(true)
}
