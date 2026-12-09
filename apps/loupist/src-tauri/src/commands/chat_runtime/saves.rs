//! A reply's own Memory save once its conversation is free for the next turn
//! (docs/runtime/chat-turns.md#saves-that-wait-on-their-own): the sink the
//! save reports through after the reply's stream has ended, the query and
//! event that carry its wait and receipt by message, and the guards that keep
//! history rewrites away from a reply whose save is pending.
pub(crate) use super::save_scheduler::Scheduler;
use super::*;
use crate::{
    commands::types::{
        chat_dto_with_memory, ChatMessageDto, ChatSaveRequest, ChatSaveState, ChatSavesRequest,
        ChatThreadDto, PendingSaveReason, PendingSaveStatus,
    },
    events::ChatSaveChanged,
    runs::coordinator::{PendingSave, SaveWait},
    store::pending_save as durable,
};
#[cfg(test)]
pub(in crate::commands) async fn run_due(
    state: &AppState,
    owner: &str,
    now: i64,
) -> Result<(), CommandError> {
    Scheduler::scan_owner(state, owner, now)?;
    state.run_coordinator.drain().await
}

/// The reply a released save belongs to.
#[derive(Clone)]
pub(super) struct ReleasedSave {
    pub state: AppState,
    pub loupist_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub run_id: String,
    pub generation: Option<u64>,
}

impl ReleasedSave {
    fn publish(&self, pending: Option<ChatSaveState>, message: Option<ChatMessageDto>) {
        publish(
            &self.state,
            ChatSaveChanged {
                generation: message
                    .as_ref()
                    .and_then(|m| m.save_generation)
                    .or_else(|| pending.as_ref().and_then(|save| save.generation)),
                loupist_id: self.loupist_id.clone(),
                thread_id: self.thread_id.clone(),
                message_id: self.message_id.clone(),
                run_id: self.run_id.clone(),
                pending,
                message,
            },
        );
    }

    fn scope(state: &AppState, owner: &str, thread: &str, message: &str, attempt: &str) -> Self {
        Self {
            state: state.clone(),
            loupist_id: owner.into(),
            thread_id: thread.into(),
            message_id: message.into(),
            run_id: attempt.into(),
            generation: None,
        }
    }

    /// Reports the wait, and stores it for a renderer that asks later.
    pub(super) fn waiting(
        &self,
        waiting_for_other_chat: bool,
        blocking_chat_id: Option<String>,
        activity: crate::chat::progress::ChatSaveActivity,
    ) {
        let generation = self.generation;
        self.state.run_coordinator.note_save_wait(
            &self.run_id,
            SaveWait {
                generation,
                waiting_for_other_chat,
                activity: Some(activity.clone()),
            },
        );
        self.publish(
            Some(ChatSaveState {
                generation,
                run_id: self.run_id.clone(),
                thread_id: self.thread_id.clone(),
                message_id: self.message_id.clone(),
                waiting_for_other_chat,
                blocking_chat_id,
                save_activity: activity,
            }),
            None,
        );
    }

    /// The stored reply as the renderer shows it, with its receipt.
    fn stored_message(&self) -> Option<ChatMessageDto> {
        let chat = crate::store::bounded_chat_save(|| {
            self.state
                .store
                .get_chat_in_loupist(&self.loupist_id, &self.thread_id)
        })
        .ok()??;
        chat_dto_with_memory(&self.state, &chat)
            .ok()?
            .messages
            .into_iter()
            .find(|message| message.id == self.message_id)
    }

    fn forward(&self, event: ChatStreamEvent) -> Result<(), ()> {
        match event {
            ChatStreamEvent::Saving {
                waiting_for_other_chat,
                blocking_chat_id,
                save_activity: Some(activity),
                ..
            } => self.waiting(waiting_for_other_chat, blocking_chat_id, activity),
            // Each ends the save once its receipt is on the reply: only now
            // does the save stop holding back edits of that reply.
            ChatStreamEvent::Completed { .. }
            | ChatStreamEvent::Error { .. }
            | ChatStreamEvent::Aborted { .. } => {
                self.state
                    .run_coordinator
                    .note_receipt_written(&self.run_id);
                self.publish(None, self.stored_message());
            }
            _ => {}
        }
        Ok(())
    }
}

impl ChatEventSink {
    /// The sink a save reports through once its reply's stream has ended: it
    /// keeps the turn's run log, refusals and trace, and sends only to the
    /// message-scoped channel. The provider outcome was already recorded.
    pub(super) fn released(&self, save: ReleasedSave) -> Self {
        let record = self
            .run_log
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        Self {
            send: Arc::new(move |event| save.forward(event)),
            baseline: None,
            provider_outcome: None,
            run_log: Arc::new(std::sync::Mutex::new(record)),
            ..self.clone()
        }
    }
}

/// Every event this test process published, with the app data folder of the
/// app that published it: tests run side by side and reuse run ids.
#[cfg(test)]
static PUBLISHED: std::sync::Mutex<Vec<(std::path::PathBuf, ChatSaveChanged)>> =
    std::sync::Mutex::new(Vec::new());

/// What this app published for one save, with each event's place among
/// everything published.
#[cfg(test)]
pub(crate) fn published(state: &AppState, run_id: &str) -> Vec<(usize, ChatSaveChanged)> {
    PUBLISHED
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .enumerate()
        .filter(|(_, (app, event))| *app == state.artifacts.app_data_dir && event.run_id == run_id)
        .map(|(index, (_, event))| (index, event.clone()))
        .collect()
}

fn publish(state: &AppState, event: ChatSaveChanged) {
    #[cfg(test)]
    PUBLISHED
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .push((state.artifacts.app_data_dir.clone(), event.clone()));
    #[cfg(not(test))]
    let _ = state;
    crate::briefings::desktop::emit(crate::events::CHAT_SAVE_CHANGED, event);
}

pub(in crate::commands) fn publish_stored(
    state: &AppState,
    owner: &str,
    thread: &str,
    reply: &str,
    attempt: Option<&str>,
) {
    let id = attempt
        .map(str::to_owned)
        .unwrap_or_else(|| new_id("save-change"));
    let save = ReleasedSave::scope(state, owner, thread, reply, &id);
    save.publish(None, save.stored_message());
}

fn request_reply(state: &AppState, request: &ChatSaveRequest) -> Result<(), CommandError> {
    let ChatSaveRequest {
        loupist_id,
        thread_id,
        message_id,
    } = request;
    for (value, label) in [
        (loupist_id, "Loupist"),
        (thread_id, "Chat"),
        (message_id, "message"),
    ] {
        require_text(value, label, 512)?;
    }
    state.ensure_loupist_available(loupist_id)?;
    let chat = state
        .store
        .get_chat_in_loupist(loupist_id, thread_id)
        .map_err(map_store)?;
    if !chat.is_some_and(|chat| {
        chat.messages
            .iter()
            .any(|m| m.id == *message_id && m.role == ChatRole::Assistant)
    }) {
        return Err(CommandError::not_found("assistant reply"));
    }
    Ok(())
}

#[tauri::command(async, rename_all = "snake_case")]
pub fn chat_save_retry(
    request: ChatSaveRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    save_again(&state, &request)
}

pub(in crate::commands) fn save_again(
    state: &AppState,
    request: &ChatSaveRequest,
) -> Result<(), CommandError> {
    request_reply(state, request)?;
    match durable::wake(
        &state.store,
        &request.loupist_id,
        &request.thread_id,
        &request.message_id,
        now_ms(),
    ) {
        Ok(()) => {}
        Err(crate::store::StoreError::Conflict("pending_save_reset")) => {
            return Err(CommandError::new(
                CommandErrorCode::PendingSaveReset,
                "Memory was reset after this answer",
            ));
        }
        Err(crate::store::StoreError::Conflict(_)) if active(state, request)? => return Ok(()),
        Err(error) => return Err(map_store(error)),
    }
    state.pending_saves.manual(request);
    Ok(())
}

fn active(state: &AppState, request: &ChatSaveRequest) -> Result<bool, CommandError> {
    Ok(state
        .run_coordinator
        .pending_saves(&request.loupist_id, Some(&request.thread_id))?
        .into_iter()
        .any(|save| save.message.message_id == request.message_id))
}

#[tauri::command(async, rename_all = "snake_case")]
pub fn chat_save_discard(
    request: ChatSaveRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    discard(&state, &request)
}

pub(in crate::commands) fn discard(
    state: &AppState,
    request: &ChatSaveRequest,
) -> Result<(), CommandError> {
    request_reply(state, request)?;
    if active(state, request)? {
        return Err(saving_conflict());
    }
    durable::discard(
        &state.store,
        &request.loupist_id,
        &request.thread_id,
        &request.message_id,
    )
    .map_err(map_store)?;
    state.pending_saves.wake();
    publish_stored(
        state,
        &request.loupist_id,
        &request.thread_id,
        &request.message_id,
        None,
    );
    Ok(())
}

/// Reads generations and canonical receipts from one SQLite snapshot. Chat
/// list/get can already be in flight when a retry or reset commits.
pub(in crate::commands) fn project(
    state: &AppState,
    chat: &crate::domain::ChatSession,
    dto: &mut ChatThreadDto,
) -> Result<(), CommandError> {
    if chat.messages.is_empty() {
        return Ok(());
    }
    let mut db = state
        .store
        .lock_loupist_read(&chat.loupist_id)
        .map_err(map_store)?;
    let tx = db.transaction().map_err(|e| map_store(e.into()))?;
    let watchlist =
        crate::store::save_outcomes::project(&tx, chat, dto, &state.credential_environment)
            .map_err(map_store)?;
    project_pending(&tx, chat, dto)?;
    drop(tx);
    drop(db);
    crate::store::save_outcomes::project_watchlist(&state.store, &chat.loupist_id, dto, &watchlist)
        .map_err(map_store)
}

fn project_pending(
    tx: &rusqlite::Transaction<'_>,
    chat: &crate::domain::ChatSession,
    dto: &mut ChatThreadDto,
) -> Result<(), CommandError> {
    let mut overlays = durable::overlays_in(tx, &chat.loupist_id, &chat.id).map_err(map_store)?;
    if overlays.is_empty() {
        return Ok(());
    }
    use rusqlite::OptionalExtension;
    let json: Option<String> = tx
        .query_row(
            "SELECT data_json FROM main.chat_sessions WHERE id=?1 AND loupist_id=?2",
            rusqlite::params![chat.id, chat.loupist_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| map_store(e.into()))?;
    let Some(json) = json else { return Ok(()) };
    let canonical: crate::domain::ChatSession =
        serde_json::from_str(&json).map_err(map_internal)?;
    for (source, shown) in chat.messages.iter().zip(&mut dto.messages) {
        let Some((status, generation)) = overlays.remove(&source.id) else {
            continue;
        };
        if let Some(saved) = canonical.messages.iter().find(|m| {
            m.id == source.id
                && m.role == ChatRole::Assistant
                && m.created_at_ms == source.created_at_ms
                && m.content == source.content
        }) {
            shown.memory_update.clone_from(&saved.memory_update);
            shown.progress.clone_from(&saved.progress);
            shown.save_generation = Some(generation);
            use PendingSaveReason as Reason;
            (shown.pending_save, shown.pending_save_reason) = match status.as_str() {
                "pending" => (Some(PendingSaveStatus::Pending), None),
                "live" | "applied" => (None, None),
                "discarded" => (None, Some(Reason::Discarded)),
                "reset" => (Some(PendingSaveStatus::NotKept), Some(Reason::Reset)),
                "expired" => (Some(PendingSaveStatus::NotKept), Some(Reason::Expired)),
                _ => (Some(PendingSaveStatus::NotKept), Some(Reason::Unavailable)),
            };
        }
    }
    Ok(())
}

/// Patch an earlier Home card while a newer reply may still be streaming.
pub(crate) fn publish_message_update(
    state: &AppState,
    before: &crate::domain::ChatSession,
    committed: &crate::domain::ChatSession,
) {
    let changed: std::collections::BTreeSet<_> = before
        .messages
        .iter()
        .zip(&committed.messages)
        .filter(|(old, new)| old.offers != new.offers || old.ask != new.ask)
        .map(|(_, new)| new.id.as_str())
        .collect();
    if changed.is_empty() {
        return;
    }
    let Ok(thread) = chat_dto_with_memory(state, committed) else {
        return;
    };
    for message in thread
        .messages
        .into_iter()
        .filter(|message| changed.contains(message.id.as_str()))
    {
        publish(
            state,
            ChatSaveChanged {
                loupist_id: committed.loupist_id.clone(),
                thread_id: committed.id.clone(),
                message_id: message.id.clone(),
                run_id: String::new(),
                generation: message.save_generation,
                pending: None,
                message: Some(message),
            },
        );
    }
}

fn save_state(save: PendingSave) -> Option<ChatSaveState> {
    let activity = save.wait.activity?;
    Some(ChatSaveState {
        generation: save.wait.generation,
        run_id: save.run_id,
        thread_id: save.message.thread_id,
        message_id: save.message.message_id,
        waiting_for_other_chat: save.wait.waiting_for_other_chat,
        blocking_chat_id: activity.blocking_chat_id.clone(),
        save_activity: activity,
    })
}

/// The Loupist's replies whose saves wait on their own, oldest first. A
/// renderer reads them after it subscribes to `chat-save-changed`.
#[tauri::command(rename_all = "snake_case")]
pub fn chat_saves(
    request: ChatSavesRequest,
    state: State<'_, AppState>,
) -> Result<Vec<ChatSaveState>, CommandError> {
    pending_save_states(&state, &request.loupist_id)
}

pub(in crate::commands) fn pending_save_states(
    state: &AppState,
    loupist_id: &str,
) -> Result<Vec<ChatSaveState>, CommandError> {
    require_text(loupist_id, "Loupist", 512)?;
    state.ensure_loupist_available(loupist_id)?;
    Ok(state
        .run_coordinator
        .pending_saves(loupist_id, None)?
        .into_iter()
        .filter_map(save_state)
        .collect())
}

/// The refusal a history rewrite gets while a reply it would move or remove
/// is saving; the same one it got while that reply held the conversation.
fn saving_conflict() -> CommandError {
    CommandError::conflict("this Loupist target already has an active run")
}

/// Refuses a rewrite of the thread (`next`, or deletion with `None`) that
/// would move or remove a reply whose save is pending. Called under the
/// rewrite's own thread registration, so no new save can be released meanwhile.
pub(in crate::commands) fn ensure_saves_kept(
    state: &AppState,
    loupist_id: &str,
    thread_id: &str,
    next: Option<&crate::domain::ChatSession>,
) -> Result<(), CommandError> {
    let pending = state
        .run_coordinator
        .pending_saves(loupist_id, Some(thread_id))?;
    let kept = |message_id: &str| {
        next.is_some_and(|chat| chat.messages.iter().any(|message| message.id == message_id))
    };
    if pending.iter().any(|save| !kept(&save.message.message_id)) {
        return Err(saving_conflict());
    }
    if next.is_some()
        && durable::tickets(&state.store, loupist_id)
            .map_err(map_store)?
            .iter()
            .any(|save| save.thread_id == thread_id && !kept(&save.message_id))
    {
        return Err(saving_conflict());
    }
    Ok(())
}

/// Refuses a change to one reply while its save is pending; it applies once
/// the save has its receipt.
pub(in crate::commands) fn ensure_not_saving(
    state: &AppState,
    loupist_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<(), CommandError> {
    if state
        .run_coordinator
        .pending_saves(loupist_id, Some(thread_id))?
        .iter()
        .any(|save| save.message.message_id == message_id)
    {
        return Err(saving_conflict());
    }
    Ok(())
}

/// What pending saves in this thread hold of Bot memory: the review ids they
/// were offered, which a newer turn is not offered again (a skipped save leaves
/// them queued), and the entries they resolve or forget, which a newer turn
/// does not see. This is the one way a pending save shapes a later turn.
pub(in crate::commands) fn pending_bot_memory(
    state: &AppState,
    loupist_id: &str,
    thread_id: &str,
) -> Result<
    (
        std::collections::BTreeSet<String>,
        crate::chat::bot_memory::Leaving,
    ),
    CommandError,
> {
    let mut review = std::collections::BTreeSet::new();
    let mut leaving = crate::chat::bot_memory::Leaving::default();
    for save in state
        .run_coordinator
        .pending_saves(loupist_id, Some(thread_id))?
    {
        review.extend(save.message.reviewed);
        leaving.extend(save.message.leaving);
    }
    for ticket in durable::tickets(&state.store, loupist_id)
        .map_err(map_store)?
        .into_iter()
        .filter(|ticket| ticket.thread_id == thread_id)
    {
        review.extend(ticket.reviewed);
        leaving.extend_ids(ticket.leaving_ids);
    }
    Ok((review, leaving))
}

/// Retries a read-modify-write of one Chat row when another writer won its
/// compare-and-swap. A released save's receipt and the next turn's writes on
/// the same conversation can meet; each re-reads the row and applies its own
/// change again.
pub(crate) fn retry_chat_cas<T>(
    mut body: impl FnMut() -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    const ATTEMPTS: usize = 4;
    let mut attempt = 1;
    loop {
        match body() {
            Err(error) if attempt < ATTEMPTS && is_chat_cas_conflict(&error) => attempt += 1,
            result => return result,
        }
    }
}

/// A lost Chat compare-and-swap, with or without artifacts (`store.rs`).
pub(in crate::commands) fn is_chat_cas_conflict(error: &CommandError) -> bool {
    error.code == "conflict"
        && matches!(
            error.message.as_str(),
            "Chat compare-and-swap" | "artifact Chat update" | "artifact Chat compare-and-swap"
        )
}

/// Whether `current` differs from `base` only in the receipts and save
/// progress of the same messages: what a pending save writes on its own.
pub(in crate::commands) fn only_receipts_changed(
    base: &crate::domain::ChatSession,
    current: &crate::domain::ChatSession,
) -> bool {
    if base.messages.len() != current.messages.len() {
        return false;
    }
    let mut normalized = current.clone();
    for (message, original) in normalized.messages.iter_mut().zip(&base.messages) {
        if message.id != original.id {
            return false;
        }
        message.memory_update.clone_from(&original.memory_update);
        message.progress.clone_from(&original.progress);
        message
            .research_sessions
            .clone_from(&original.research_sessions);
    }
    normalized == *base
}

/// Stores a turn's user message (`chat`, built on `expected`). While the turn
/// set up, an earlier reply's pending save may have written its receipt to
/// the same row: the message is then appended to that newer row. Any other
/// change keeps the conflict.
pub(super) fn append_after_receipts(
    state: &AppState,
    expected: &crate::domain::ChatSession,
    chat: &mut crate::domain::ChatSession,
    checkpoint: impl Fn(&rusqlite::Transaction) -> crate::store::StoreResult<()>,
    inbox: Option<(&crate::chat::bot_inbox::Claim, &str, &str)>,
) -> Result<(), CommandError> {
    let mut base = expected.clone();
    for _ in 0..4 {
        let saved = match inbox {
            Some((claim, user, answer)) => state
                .store
                .admit_bot_inbox_chat(&base, chat, claim, user, answer),
            None => state.store.replace_chat_with(&base, chat, &checkpoint),
        };
        match saved {
            Ok(()) => return Ok(()),
            Err(error) => {
                let error = map_store(error);
                if !is_chat_cas_conflict(&error) {
                    return Err(error);
                }
                let current = state
                    .store
                    .get_chat_in_loupist(&chat.loupist_id, &chat.id)
                    .map_err(map_store)?
                    .ok_or_else(|| CommandError::not_found("chat thread"))?;
                if !only_receipts_changed(&base, &current) {
                    return Err(error);
                }
                for (message, stored) in chat.messages.iter_mut().zip(&current.messages) {
                    message.memory_update.clone_from(&stored.memory_update);
                    message.progress.clone_from(&stored.progress);
                    message
                        .research_sessions
                        .clone_from(&stored.research_sessions);
                }
                chat.updated_at_ms = chat.updated_at_ms.max(current.updated_at_ms);
                base = current;
            }
        }
    }
    Err(CommandError::conflict("Chat compare-and-swap"))
}
