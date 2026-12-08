use super::*;
use crate::{
    domain::ChatSession,
    knowledge::BlobStore,
    store::{pending_save as tickets, SqliteStore, StoreError, StoreResult},
};
use rusqlite::{params, OptionalExtension, Transaction};

pub(super) struct Target<'a> {
    pub state: &'a AppState,
    pub owner: &'a str,
    pub chat: &'a str,
    pub ticket: Option<&'a tickets::PendingHeaderV1>,
    pub witness: Option<&'a crate::knowledge::memory_reset::ResetWitness>,
    pub checkpointed: Option<i64>,
    pub artifacts: &'a [ArtifactCommit],
    pub cache: Option<&'a PiSessionCache>,
    pub steering: &'a BTreeMap<String, u32>,
    pub quiet: Option<&'a str>,
    pub live_handoffs: &'a [crate::chat::handoff::StagedHandoff],
    pub live_read_only_deliveries: &'a [crate::domain::LensReceipt],
    pub locale: Option<crate::agent_harness::interface::InterfaceLocale>,
    pub local: bool,
    pub replay: bool,
}

fn resolve_host_locale(
    state: &AppState,
    owner: &str,
) -> crate::agent_harness::interface::InterfaceLocale {
    let mut language = crate::commands::loupist_configuration(state, owner)
        .map(|config| config.appearance.language)
        .unwrap_or_else(|_| "en".to_owned());
    crate::agent_harness::interface::resolve_language(&mut language);
    crate::agent_harness::interface::InterfaceLocale::from_language(&language)
}

pub(in crate::commands::chat_runtime) struct Committed {
    pub message: ChatMessage,
    pub title: Option<String>,
    pub follows: bool,
    pub assets: bool,
    pub crossed: bool,
}

impl Committed {
    pub(in crate::commands::chat_runtime) fn notify(&self, state: &AppState, owner: &str) {
        crate::briefings::desktop::attention_changed();
        if !self.message.research_sessions.is_empty() {
            crate::chat::handoff::changed(state, owner);
            crate::chat::handoff::send_created(state, owner);
        }
        if self
            .message
            .memory_update
            .as_ref()
            .is_some_and(|u| !u.changes.is_empty())
        {
            state.graph.wake();
        }
        if self.follows {
            crate::commands::assets::follows_changed(state);
        } else if self.assets {
            crate::commands::assets::changed();
        }
        if self.crossed {
            let _ = crate::store::bounded_chat_save(|| {
                crate::chat::home::deliver_finished_runs(state, owner)
            });
        }
        if self
            .message
            .memory_update
            .as_ref()
            .is_some_and(|u| !u.setup.is_empty())
        {
            let _ = state.store.resync_folder_registration(owner);
        }
    }
}

pub(super) fn commit_staged(
    target: Target<'_>,
    plan: &StagedCommitV1,
    answer: &ChatMessage,
    blobs: &BlobStore,
    measure: impl Fn() -> ChatPerformanceDto,
) -> Result<Committed, (CommitStage, CommandError)> {
    let Target {
        state,
        owner,
        chat,
        ticket,
        witness,
        checkpointed,
        artifacts,
        cache,
        steering,
        quiet,
        live_handoffs,
        live_read_only_deliveries,
        locale,
        local,
        replay,
    } = target;
    let host_locale = if answer.host_composed {
        locale.unwrap_or_else(|| resolve_host_locale(state, owner))
    } else {
        crate::agent_harness::interface::InterfaceLocale::English
    };
    #[cfg(test)]
    crate::pending_crash_probe::phase(&state.store, "writer");
    state
        .ensure_loupist_available(owner)
        .map_err(|error| (CommitStage::Chat, error))?;
    let connection_authority = if local {
        plan.connection_authority(state, owner)
            .map_err(|error| (CommitStage::Chat, error))?
    } else {
        None
    };
    let local = local && connection_authority.is_some();
    // Only an error escaping the transaction carries this phase to the run log.
    // Item refusals stay in the receipt and allow the next group to run.
    let mut stage = CommitStage::Chat;
    let attached = replay
        || plan.setup.is_some()
        || !plan.price_reads.is_empty()
        || plan.research.as_ref().is_some_and(|r| {
            [&r.journal, &r.thesis_pair]
                .into_iter()
                .flatten()
                .any(|j| j.thesis.is_some())
        });
    let mut persist = |tx: &Transaction<'_>, schema: &str| -> StoreResult<Committed> {
        if let Some(t) = ticket {
            tickets::validate(tx, t)?;
        }
        if let Some(w) = witness {
            if !w.current(tx, owner)? {
                return Err(StoreError::Conflict("pending_save_reset"));
            }
        } else if crate::knowledge::memory_reset::reset_since(tx, owner, plan.started_at_ms)? {
            return Err(StoreError::Conflict("pending_save_reset"));
        }
        let data: String = tx.query_row(
            "SELECT data_json FROM main.chat_sessions WHERE loupist_id=?1 AND id=?2",
            params![owner, chat],
            |r| r.get(0),
        )?;
        let expected: ChatSession = serde_json::from_str(&data)?;
        let admission = match ticket.filter(|_| replay) {
            Some(ticket) => tickets::admission_in(tx, schema, ticket)?,
            None => tickets::TicketAdmission::OriginalBinding,
        };
        let admitted_read = local
            && admission != tickets::TicketAdmission::Unverified
            && expected.memory_policy.use_memory;
        let local = admitted_read && expected.memory_policy.update_memory;
        let original_binding = local && admission == tickets::TicketAdmission::OriginalBinding;
        let mut provisional = expected.clone();
        if let Some(saved) = provisional.messages.iter_mut().find(|m| m.id == answer.id) {
            if checkpointed.is_none()
                || saved.content != answer.content
                || saved.role != ChatRole::Assistant
                || saved.created_at_ms != answer.created_at_ms
                || saved
                    .memory_update
                    .as_ref()
                    .is_some_and(|r| r.skip_reason.is_none())
            {
                return Err(StoreError::Conflict("Memory checkpoint changed"));
            }
            if !replay {
                saved.progress.clone_from(&answer.progress);
            }
        } else if checkpointed.is_some() {
            return Err(StoreError::Conflict("Memory checkpoint no longer exists"));
        } else {
            remap_steering_offsets(&mut provisional, steering);
            provisional.messages.push(answer.clone());
        }
        let group = items::GroupContext {
            owner,
            chat,
            reply: &answer.id,
            answer: &answer.content,
            blobs,
            catalog: schema,
            local_admission: original_binding,
        };
        let mut landed = if local {
            items::apply(tx, &group, plan, &mut stage)?
        } else {
            // A restored manifest is portable data. Without an independent
            // admission its instructions (including catalog and Bot edits)
            // confer no authority, even if their self-reported hashes match.
            let mut result = items::Landed::default();
            if let Some(items) = answer
                .memory_update
                .as_ref()
                .and_then(|u| u.discarded_memory_items.as_ref())
            {
                for item in items {
                    result.refuse(item.kind, &item.title, MemorySaveSkipReason::PolicyChanged);
                    result.outcome(
                        &answer.id,
                        item.kind,
                        &item.title,
                        crate::commands::types::SaveItemStatus::Refused,
                    );
                }
            }
            result
        };
        if admitted_read && !live_read_only_deliveries.is_empty() {
            stage = CommitStage::Deliveries;
            items::record_deliveries(tx, &group, &mut landed, live_read_only_deliveries, plan)?;
        }
        for staged in live_handoffs {
            stage = CommitStage::Handoff;
            items::apply_handoff(&mut landed, tx, owner, chat, plan, staged)?;
        }
        if let Some(selection) = plan
            .composer_selection
            .as_ref()
            .filter(|_| !landed.opened_handoffs.is_empty())
        {
            crate::commands::workspace_ui::composer_model::inherit(
                state,
                tx,
                owner,
                &landed.opened_handoffs,
                selection,
                attached.then_some(schema),
            )?;
        }
        let mut bot_invalidated = false;
        let bot_moved = match &plan.bot_context_digest {
            Some(digest) => expected.bot_memory.context_digest() != *digest,
            None => plan
                .bot_memory_basis
                .as_ref()
                .is_some_and(|basis| basis.changes != expected.bot_memory.changes),
        };
        if local && !original_binding {
            if let Some((edits, _)) = &plan.bot_memory {
                for (i, edit) in edits.iter().enumerate() {
                    let title = format!("Bot memory {}", i + 1);
                    let item_ref = if edit.entry_id.is_empty() {
                        &answer.id
                    } else {
                        &edit.entry_id
                    };
                    landed.policy_refusal(
                        item_ref,
                        crate::domain::DiscardedMemoryKind::BotMemory,
                        &title,
                    );
                }
            }
        }
        if let Some((edits, reviewed)) = plan.bot_memory.as_ref().filter(|_| original_binding) {
            use crate::commands::types::SaveItemStatus;
            use crate::domain::DiscardedMemoryKind::BotMemory;
            let outcomes = provisional.bot_memory.apply_on_basis(
                &provisional.messages,
                &answer.id,
                plan.created_at_ms,
                plan.bot_memory_basis.as_ref(),
                edits,
            );
            for (ordinal, (id, status, invalidates)) in outcomes.into_iter().enumerate() {
                let title = format!("Bot memory {}", ordinal + 1);
                if matches!(status, SaveItemStatus::Moved | SaveItemStatus::Refused) {
                    landed.refuse(
                        BotMemory,
                        &title,
                        if status == SaveItemStatus::Moved {
                            MemorySaveSkipReason::Conflict
                        } else {
                            MemorySaveSkipReason::Invalid
                        },
                    );
                }
                landed.outcome(&id, BotMemory, &title, status);
                bot_invalidated |= invalidates;
            }
            stage = CommitStage::BotMemory;
            crate::chat::bot_memory::settle_reply(
                &mut provisional,
                &answer.id,
                plan.created_at_ms,
                &[],
                reviewed,
                plan.user_message_id.as_deref(),
            )
            .map_err(StoreError::Invalid)?;
        }
        stage = CommitStage::Chat;
        let title = plan
            .title
            .as_ref()
            .filter(|title| (local || !replay) && provisional.apply_reply_title(title))
            .cloned();
        if bot_invalidated
            || answer.host_composed
            || (bot_moved
                && provisional
                    .messages
                    .last()
                    .is_some_and(|m| m.id == answer.id))
        {
            provisional.pi_session_cache = None;
        } else if !replay
            && provisional
                .messages
                .last()
                .is_some_and(|m| m.id == answer.id)
        {
            provisional.pi_session_cache = cache.cloned();
        }
        provisional.updated_at_ms = plan
            .created_at_ms
            .max(expected.updated_at_ms.saturating_add(1))
            .max(
                artifacts
                    .iter()
                    .map(|a| a.artifact.updated_at_ms)
                    .max()
                    .unwrap_or_default(),
            );
        SqliteStore::stage_chat_reply_in(tx, &expected, &provisional, artifacts)?;
        let performance = measure();
        let trace = landed.assets.trace_notes(performance.total_ms);
        let assets = landed
            .changes
            .iter()
            .any(|c| c.kind == crate::domain::PRICE_READ_CHANGE_KIND)
            || landed.outcomes.iter().any(|item| {
                item.kind == crate::domain::DiscardedMemoryKind::Thesis
                    && item.outcome == crate::commands::types::SaveItemStatus::Applied
            });
        let outcomes = landed.bounded_outcomes();
        let final_message = crate::commands::knowledge::write_chat_learning_report(
            tx,
            &provisional,
            &answer.id,
            plan.update_memory,
            landed.changes,
            landed.skipped,
            crate::commands::tool_executor::bounded_discarded_memory(landed.discarded),
            landed.setup,
            Some(performance),
            trace,
            quiet.map(|id| (id, checkpointed.unwrap_or(expected.updated_at_ms))),
            landed.handoffs,
            host_locale,
        )?;
        if plan.update_memory && !outcomes.is_empty() {
            let saved = provisional
                .messages
                .iter_mut()
                .find(|m| m.id == answer.id)
                .ok_or(StoreError::Conflict("Memory reply unavailable"))?;
            *saved = final_message.clone();
            crate::store::save_outcomes::write_item_outcomes(
                tx,
                &provisional,
                &answer.id,
                &outcomes,
                &state.credential_environment,
            )?;
        }
        if let Some(t) = ticket {
            tickets::consume(tx, t)?;
        }
        Ok(Committed {
            message: final_message,
            title,
            follows: landed.follows_changed,
            assets,
            crossed: landed.assets.crossed,
        })
    };
    let result = if attached {
        state.store.with_save_catalog(owner, persist)
    } else {
        (|| {
            let mut db = state.store.lock_loupist(owner)?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let result = persist(&tx, "main")?;
            tx.commit()?;
            Ok(result)
        })()
    };
    #[cfg(test)]
    crate::pending_crash_probe::phase(&state.store, "writer_done");
    result.map_err(|error| {
        let error = match error {
            StoreError::Conflict("pending_save_reset") => {
                CommandError::new("pending_save_reset", "Memory was reset after this reply.")
            }
            other => map_store(other),
        };
        (stage, error)
    })
}

pub(super) fn canonical_after_commit(
    state: &AppState,
    h: &tickets::PendingHeaderV1,
) -> Option<ChatMessage> {
    // Read the consumed nonce and canonical reply from one SQLite snapshot.
    let mut db = state.store.lock_loupist(&h.loupist_id).ok()?;
    let tx = db.transaction().ok()?;
    if !tickets::consumed_in(&tx, h).ok()? {
        return None;
    }
    let data: String = tx
        .query_row(
            "SELECT data_json FROM main.chat_sessions WHERE loupist_id=?1 AND id=?2",
            params![h.loupist_id, h.thread_id],
            |r| r.get(0),
        )
        .optional()
        .ok()??;
    let chat: ChatSession = serde_json::from_str(&data).ok()?;
    chat.messages.into_iter().find(|m| {
        m.id == h.message_id
            && m.created_at_ms == h.created_at_ms
            && m.role == ChatRole::Assistant
            && m.memory_update
                .as_ref()
                .is_some_and(|r| r.skip_reason.is_none())
    })
}
