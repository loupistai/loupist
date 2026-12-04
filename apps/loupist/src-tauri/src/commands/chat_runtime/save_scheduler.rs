//! One replay scheduler per app. Only a claimed reply owns a run lease.
use super::*;
use crate::{
    chat::progress::ChatSaveActivity,
    commands::types::ChatSaveRequest,
    runs::coordinator::{RunLease, SavingMessage},
    store::pending_save::{self as durable, PendingHeaderV1, SaveState},
};
use std::{
    collections::{BTreeSet, HashSet},
    sync::{Mutex, Weak},
};
use tokio::sync::Notify;

type ReplyKey = (String, String, String);

#[derive(Clone, Default)]
pub(crate) struct Scheduler {
    manual: Arc<Mutex<BTreeSet<ReplyKey>>>,
    changed: Arc<Notify>,
}

impl Scheduler {
    pub(super) fn manual(&self, request: &ChatSaveRequest) {
        self.manual
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((
                request.loupist_id.clone(),
                request.thread_id.clone(),
                request.message_id.clone(),
            ));
        self.wake();
    }

    pub(crate) fn wake(&self) {
        self.changed.notify_one();
    }

    /// Tauri owns the returned Arc. The timer releases it between passes.
    pub(crate) fn start(state: &AppState) -> Arc<AppState> {
        let owner = Arc::new(state.clone());
        tauri::async_runtime::spawn(Self::run(Arc::downgrade(&owner)));
        owner
    }

    async fn run(app: Weak<AppState>) {
        let Some(state) = app.upgrade() else { return };
        let changed = state.pending_saves.changed.clone();
        let mut idle = state.run_coordinator.idle_changes();
        drop(state);
        loop {
            let Some(state) = app.upgrade() else { return };
            if state.run_coordinator.is_shutting_down() {
                return;
            }
            let pass = tauri::async_runtime::spawn_blocking(move || Self::scan(&state)).await;
            if pass.is_err() {
                eprintln!("Pending Memory save discovery stopped unexpectedly");
            }
            // Idle, manual requests, and a timer for delayed or remounted
            // folders all enter through the same head-selection path.
            tokio::select! {
                _ = changed.notified() => {},
                result = idle.changed() => if result.is_err() {return},
                _ = tokio::time::sleep(Duration::from_secs(30)) => {},
            }
        }
    }

    fn scan(state: &AppState) {
        let Ok(owners) = state.store.list_loupists() else {
            return;
        };
        for profile in owners {
            if state.run_coordinator.is_shutting_down() {
                break;
            }
            if state.store.is_folder_catalog() && !durable::recovery_candidate(&profile) {
                continue;
            }
            if state.ensure_loupist_available(&profile.id).is_err() {
                continue;
            }
            if let Err(error) = Self::scan_owner(state, &profile.id, now_ms()) {
                if !matches!(
                    error.code.as_str(),
                    "loupist_storage_unavailable"
                        | "loupist_newer_version"
                        | "loupist_earlier_version"
                        | "conflict"
                        | "maintenance_active"
                ) {
                    eprintln!("Pending Memory save discovery: {}", error.code);
                }
            }
        }
    }

    pub(super) fn scan_owner(state: &AppState, owner: &str, now: i64) -> Result<(), CommandError> {
        let store = &state.store;
        // Corrupt control rows are repaired by reconciliation before ordered discovery.
        let before = durable::tickets(store, owner).unwrap_or_default();
        if durable::reconcile(store, owner, now).is_err() {
            // Claim independently checks the bound root, expiry, lineage and reset.
            // A deferred unlink in a different Chat must not block eligible heads.
            eprintln!("Pending Memory save reconciliation will be retried");
        }
        let heads = durable::tickets(store, owner).map_err(map_store)?;
        for old in before {
            if !heads
                .iter()
                .any(|h| h.nonce == old.nonce && h.generation == old.generation)
            {
                saves::publish_stored(state, owner, &old.thread_id, &old.message_id, None);
            }
        }
        let mut seen = HashSet::new();
        let scheduler = &state.pending_saves;
        let pending: BTreeSet<_> = heads
            .iter()
            .map(|h| (owner.to_owned(), h.thread_id.clone(), h.message_id.clone()))
            .collect();
        scheduler
            .manual
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|key| key.0 != owner || pending.contains(key));
        for head in heads {
            if !seen.insert(head.thread_id.clone())
                || head.state != SaveState::Pending
                || head.due_at_ms > now
            {
                continue;
            }
            let key = (
                owner.to_owned(),
                head.thread_id.clone(),
                head.message_id.clone(),
            );
            let manual = scheduler
                .manual
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&key);
            let attempt = new_id("save-again");
            let mut leaving = crate::chat::bot_memory::Leaving::default();
            leaving.extend_ids(head.leaving_ids.clone());
            let message = SavingMessage {
                thread_id: head.thread_id.clone(),
                message_id: head.message_id.clone(),
                reviewed: head.reviewed.clone(),
                leaving,
            };
            let Some(lease) = state.run_coordinator.prepare_stored_save(
                owner,
                &attempt,
                message,
                manual,
                || state.ensure_loupist_available(owner),
            )?
            else {
                continue;
            };
            let claimed = match durable::claim(store, &head, now) {
                Ok(claimed) => claimed,
                Err(crate::store::StoreError::Conflict(_)) => continue,
                Err(error) => {
                    eprintln!("Pending Memory save claim: {}", map_store(error).code);
                    continue;
                }
            };
            scheduler
                .manual
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
            let state = state.clone();
            tauri::async_runtime::spawn(async move {
                apply(state, claimed, attempt, lease).await;
            });
        }
        Ok(())
    }
}

async fn apply(state: AppState, claim: durable::Prepared, attempt: String, lease: RunLease) {
    let h = &claim.header;
    let save = saves::ReleasedSave {
        state: state.clone(),
        loupist_id: h.loupist_id.clone(),
        thread_id: h.thread_id.clone(),
        message_id: h.message_id.clone(),
        run_id: attempt.clone(),
        generation: Some(h.generation),
    };
    let activity = ChatSaveActivity {
        started_at_ms: now_ms(),
        finished_at_ms: None,
        waited_ms: 0,
        blocking_chat_id: None,
    };
    save.waiting(false, None, activity.clone());
    let result = commit(&state, h, &attempt, |blocker, waited_ms| {
        let mut activity = activity.clone();
        activity.waited_ms = waited_ms;
        activity.blocking_chat_id.clone_from(&blocker);
        save.waiting(true, blocker, activity);
    })
    .await;
    use crate::domain::MemorySaveSkipReason as Skip;
    let result = match result {
        Ok(None) => Ok(()),
        Ok(Some(Skip::User)) => durable::reject(&state.store, h, "discarded"),
        Ok(Some(Skip::Interrupted)) => durable::mark_pending(&state.store, h, now_ms(), false),
        Ok(Some(_)) => durable::mark_pending(&state.store, h, now_ms(), true),
        Err(error) if error.code == "pending_save_reset" => {
            durable::reject(&state.store, h, "reset")
        }
        Err(error)
            if matches!(
                error.code.as_str(),
                "invalid"
                    | "invalid_request"
                    | "digest_mismatch"
                    | "missing_bytes"
                    | "not_found"
                    | "authorization_required"
            ) =>
        {
            durable::reject(&state.store, h, "unavailable")
        }
        // All transitions CAS this exact nonce and generation. A T2 that
        // committed before its result was lost cannot be charged or retried.
        Err(_) => durable::mark_pending(&state.store, h, now_ms(), true),
    };
    if let Err(error) = result {
        if !matches!(error, crate::store::StoreError::Conflict(_)) {
            eprintln!("Could not settle a pending Memory save");
        }
    }
    state.run_coordinator.note_receipt_written(&attempt);
    let owner = h.loupist_id.clone();
    drop(claim);
    if durable::reconcile(&state.store, &owner, now_ms()).is_err() {
        eprintln!("Pending Memory file cleanup will be retried");
    }
    saves::publish_stored(
        &state,
        &owner,
        &save.thread_id,
        &save.message_id,
        Some(&attempt),
    );
    drop(lease);
}

async fn commit(
    state: &AppState,
    h: &PendingHeaderV1,
    attempt: &str,
    mut waiting: impl FnMut(Option<String>, u64),
) -> Result<Option<crate::domain::MemorySaveSkipReason>, CommandError> {
    let header = h.clone();
    let prepared = crate::app::off_main_thread(state, move |state| {
        super::pending_save::prepare_replay(state, &header)
    })
    .await?;
    let queued_at = tokio::time::Instant::now();
    state.run_coordinator.queue_prepared_save(attempt)?;
    if let Some(reason) = state
        .run_coordinator
        .wait_for_chat_save(attempt, |blocker| {
            waiting(
                blocker,
                queued_at.elapsed().as_millis().min(u64::MAX as u128) as u64,
            )
        })
        .await?
    {
        return Ok(Some(reason));
    }
    let header = h.clone();
    let committed = crate::app::off_main_thread(state, move |state| {
        super::completion::apply_replay(state, &header, prepared)
    })
    .await;
    state.run_coordinator.finish_chat_save(attempt);
    if let Some(done) = committed? {
        done.notify(state, &h.loupist_id);
    }
    Ok(None)
}
