//! Completed-turn commit: one host transaction publishes the assistant reply
//! with its staged Memory, receipts, citations and artifacts, then emits the
//! completion, or recovers it when the commit outcome is ambiguous.
mod items;
mod writer;
use super::pending_save::{self, StagedCommitV1, StoredTaint};
use super::*;
use crate::store::pending_save as tickets;
use crate::{
    broker::tools::{ToolPermission, TOOL_CATALOG},
    chat::{artifacts::ArtifactCommit, progress::ChatSaveActivity},
    domain::{MemorySaveSkipReason, MemoryUpdateResult, MemoryUpdateStatus},
    runs::coordinator::SavingMessage,
    runs::log::{ChatSavePath, CommitStage, MemoryCommitFailure},
};

fn skipped_memory(
    reason: MemorySaveSkipReason,
    discarded_memory_items: Option<Vec<crate::domain::DiscardedMemoryItem>>,
) -> MemoryUpdateResult {
    MemoryUpdateResult {
        discarded_memory_items,
        status: MemoryUpdateStatus::NoChange,
        skip_reason: Some(reason),
        commit_id: None,
        changes: Vec::new(),
        skipped_kinds: Vec::new(),
        setup: Vec::new(),
    }
}

fn used_memory_tool(trace: &crate::domain::ChatToolTrace) -> bool {
    trace.entries.iter().any(|entry| {
        TOOL_CATALOG
            .tools
            .iter()
            .any(|tool| tool.permission == ToolPermission::MemoryRead && tool.name == entry.name)
    })
}

fn unsaved_response_content(host_composed: bool, content: String) -> String {
    if host_composed {
        FAILED_CHAT_CONTENT.into()
    } else {
        content
    }
}

/// Stores the answer and its artifacts before the save waits. A reply whose
/// save will wait on its own also takes its title here, since its
/// conversation may start a newer turn before the save resolves.
fn checkpoint_answer(
    reply: &TerminalReply<'_>,
    message: &ChatMessage,
    artifacts: &[ArtifactCommit],
    quiet_request: Option<&str>,
    title: Option<&str>,
    prepared: Option<&tickets::Prepared>,
    steering_offsets: &BTreeMap<String, u32>,
) -> Result<(i64, bool, Option<MemorySaveSkipReason>), CommandError> {
    let store = &reply.state.store;
    let expected = store
        .get_chat_in_loupist(reply.loupist_id, reply.thread_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("chat thread"))?;
    let mut chat = expected.clone();
    let title_applied = title.is_some_and(|title| chat.apply_reply_title(title));
    if quiet_request.is_none() || !artifacts.is_empty() {
        chat.updated_at_ms = message.created_at_ms.max(expected.updated_at_ms + 1).max(
            artifacts
                .iter()
                .map(|commit| commit.artifact.updated_at_ms)
                .max()
                .unwrap_or_default(),
        );
    }
    remap_steering_offsets(&mut chat, steering_offsets);
    chat.messages.push(message.clone());
    chat.pi_session_cache = None;
    let refusal = std::cell::Cell::new(None);
    let mark_quiet = |tx: &rusqlite::Transaction<'_>| {
        if let Some(prepared) = prepared {
            if tickets::publish(tx, prepared)? {
                #[cfg(test)]
                crate::pending_crash_probe::at("ticket_inserted");
            } else {
                let reason = tickets::overlays_in(tx, reply.loupist_id, reply.thread_id)?
                    .remove(reply.message_id)
                    .map(|(reason, _)| reason);
                refusal.set(Some(match reason.as_deref() {
                    Some("reset" | "revoked") => MemorySaveSkipReason::PolicyChanged,
                    _ => MemorySaveSkipReason::Invalid,
                }));
            }
        }
        if let Some(run_id) = quiet_request {
            let _ = crate::scheduled_tasks::store::mark_quiet(tx, reply.loupist_id, run_id);
        }
        Ok(())
    };
    let result = if artifacts.is_empty() {
        store.replace_chat_with(&expected, &chat, mark_quiet)
    } else {
        store.save_chat_with_artifacts_and(&expected, &chat, artifacts, mark_quiet)
    };
    if let Err(error) = result {
        let checkpointed = match prepared {
            Some(ticket) => tickets::checkpoint_observed(store, &ticket.header).unwrap_or(false),
            None => store
                .get_chat_in_loupist(reply.loupist_id, reply.thread_id)
                .ok()
                .flatten()
                .is_some_and(|chat| {
                    chat.messages.iter().any(|m| {
                        m.id == message.id
                            && m.role == message.role
                            && m.created_at_ms == message.created_at_ms
                            && m.content == message.content
                            && m.artifact_refs == message.artifact_refs
                    })
                }),
        };
        if !checkpointed {
            return Err(map_store(error));
        }
    }
    #[cfg(test)]
    crate::pending_crash_probe::at("answer_committed");
    Ok((expected.updated_at_ms, title_applied, refusal.get()))
}

fn checkpoint_save_activity(
    reply: &TerminalReply<'_>,
    activity: &ChatSaveActivity,
) -> Result<(), CommandError> {
    crate::store::bounded_chat_save(|| {
        let store = &reply.state.store;
        let expected = store
            .get_chat_in_loupist(reply.loupist_id, reply.thread_id)
            .map_err(map_store)?
            .ok_or_else(|| CommandError::not_found("chat thread"))?;
        let mut chat = expected.clone();
        let progress = chat
            .messages
            .iter_mut()
            .find(|message| message.id == reply.message_id)
            .and_then(|message| message.progress.as_mut())
            .ok_or_else(|| CommandError::not_found("answer progress"))?;
        progress.save_activity = Some(activity.clone());
        store.replace_chat(&expected, &chat).map_err(map_store)
    })
}

/// Pauses before a Memory commit is tried again after the store was busy or
/// failed: at most three attempts, about 34 seconds in all with the save
/// budget of each.
const COMMIT_RETRY_PAUSES: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];

/// Ends a released reply's stream with its stored answer, title and
/// artifacts. The receipt follows by message once the save resolves.
fn emit_checkpoint(
    reply: &TerminalReply<'_>,
    message: &ChatMessage,
    title: Option<String>,
    model: &ExecutionModelLock,
    steering_offsets: &BTreeMap<String, u32>,
) {
    let Some(performance) = message.performance.clone() else {
        return;
    };
    let mut shown = message.clone();
    shown.memory_update = None;
    emit_completed_chat(
        reply.on_event,
        reply.run_id,
        &shown,
        title,
        model,
        reply.harness,
        performance,
        steering_offsets,
    );
}

fn finish_skipped_save(
    reply: &TerminalReply<'_>,
    message: &ChatMessage,
    model: &ExecutionModelLock,
    title: Option<&str>,
    reason: MemorySaveSkipReason,
    ticket: Option<&tickets::PendingHeaderV1>,
    steering_offsets: &BTreeMap<String, u32>,
) {
    let Some(performance) = &message.performance else {
        reply
            .on_event
            .set_failure_kind(ChatFailureKind::MemoryCommitFailed);
        let _ = reply.failed(model.clone(), message.progress.clone());
        return;
    };
    let store = &reply.state.store;
    let persisted = crate::store::bounded_chat_save(|| {
        super::saves::retry_chat_cas(|| {
            let expected = store
                .get_chat_in_loupist(reply.loupist_id, reply.thread_id)
                .map_err(map_store)?
                .ok_or_else(|| CommandError::not_found("chat thread"))?;
            let mut chat = expected.clone();
            let saved = chat
                .messages
                .iter_mut()
                .find(|saved| saved.id == reply.message_id)
                .ok_or_else(|| CommandError::not_found("saved answer"))?;
            if saved
                .memory_update
                .as_ref()
                .is_some_and(|r| r.skip_reason.is_none())
            {
                return Ok((saved.clone(), None));
            }
            let discarded = message
                .memory_update
                .as_ref()
                .and_then(|update| update.discarded_memory_items.clone());
            saved.memory_update = Some(skipped_memory(
                reason,
                discarded.filter(|items| !items.is_empty()),
            ));
            saved.progress.clone_from(&message.progress);
            if let Some(activity) = saved
                .progress
                .as_mut()
                .and_then(|progress| progress.save_activity.as_mut())
            {
                activity.finished_at_ms = Some(now_ms().max(activity.started_at_ms));
            }
            let saved = saved.clone();
            let applied_title = title
                .filter(|title| chat.apply_reply_title(title))
                .map(str::to_owned);
            store
                .replace_chat_with(&expected, &chat, |tx| {
                    if let Some(h) = ticket {
                        match reason {
                            MemorySaveSkipReason::User => tickets::retire_in(tx, h, "discarded")?,
                            MemorySaveSkipReason::PolicyChanged => {
                                tickets::retire_in(tx, h, "reset")?
                            }
                            MemorySaveSkipReason::Invalid => {
                                tickets::retire_in(tx, h, "unavailable")?
                            }
                            _ => tickets::mark_pending_in(tx, h, now_ms(), false)?,
                        }
                    }
                    Ok(())
                })
                .map_err(map_store)?;
            Ok::<_, CommandError>((saved, applied_title))
        })
    });
    match persisted {
        Ok((saved, applied_title)) => emit_completed_chat(
            reply.on_event,
            reply.run_id,
            &saved,
            applied_title,
            model,
            reply.harness,
            performance.clone(),
            steering_offsets,
        ),
        Err(error) => {
            record_commit_failure(reply.on_event, CommitStage::Chat, error.code.as_str());
            // The checkpoint already holds the answer and artifacts. Emit
            // that durable outcome if the final skip receipt cannot replace it.
            emit_completed_chat(
                reply.on_event,
                reply.run_id,
                message,
                None,
                model,
                reply.harness,
                performance.clone(),
                steering_offsets,
            );
        }
    }
}

/// Borrowed view of a completed turn for its canonical commit.
pub(super) struct CompletedTurn<'a> {
    pub reply: &'a TerminalReply<'a>,
    pub task_loupist_id: &'a str,
    pub execution_model: &'a ExecutionModelLock,
    pub capture: &'a ToolCapture,
    pub runtime_settled: bool,
    pub save_started_at_ms: i64,
    pub progress: &'a mut ChatProgressProjection,
    pub failure: &'a mut Option<String>,
    pub content: String,
    pub instructions: Vec<AcceptedChatControl>,
    pub sealed_cache: Option<PiSessionCache>,
    pub task_pins: &'a [crate::commands::ChatKnowledgePin],
    pub task_update_memory: bool,
    pub should_generate_title: bool,
    pub fallback_title: &'a String,
    pub chat_started_at: Instant,
    pub setup_ms: u64,
    pub first_text_ms: Option<u64>,
    pub answer_text_ms: Option<u64>,
    pub generation_ms: Option<u64>,
    pub resumed: bool,
    pub token_usage: AssistantTokenUsage,
}

fn record_commit_failure(sink: &ChatEventSink, stage: CommitStage, code: &str) {
    sink.note_save_failure(stage, save_failure_cause(code));
    if let Some((_, record)) = sink
        .run_log
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_mut()
    {
        // Preserve the first failing phase when the enclosing Chat transaction
        // reports the same error again after rollback.
        record
            .memory_commit_failure
            .get_or_insert_with(|| MemoryCommitFailure::from_code(stage, code));
    }
}

/// What the skipped receipt tells the user about a failed commit step's code.
fn save_failure_cause(code: &str) -> MemorySaveSkipReason {
    match code {
        "store_busy" | "world_busy" => MemorySaveSkipReason::StoreBusy,
        "conflict" | "revision_conflict" | "cursor_stale" | "conflicting_dependency_revision" => {
            MemorySaveSkipReason::Conflict
        }
        "internal"
        | "sqlite"
        | "json"
        | "io"
        | "private_storage"
        | "lock_poisoned"
        | "schema_mismatch"
        | "loupist_storage_unavailable" => MemorySaveSkipReason::Storage,
        // The turn's own state was unavailable to the commit: no cause to name.
        "finalization_dependency_unavailable" => MemorySaveSkipReason::Failed,
        _ => MemorySaveSkipReason::Invalid,
    }
}

/// The run log's class for a failed Chat transaction, read before `map_store`
/// sanitizes the error. A conflict is retried or recorded once the retries end.
#[cfg(test)]
fn chat_commit_failure_code(error: &crate::store::StoreError) -> Option<&'static str> {
    use crate::store::StoreError;
    Some(match error {
        StoreError::Conflict(_) => return None,
        StoreError::Invalid(_) | StoreError::InvalidField { .. } => "invalid",
        StoreError::ChatSaveDeadline => "store_busy",
        StoreError::Sqlite(error) if crate::commands::knowledge::sqlite_is_busy(error) => {
            "store_busy"
        }
        StoreError::Sqlite(_) => "sqlite",
        StoreError::Json(_) => "json",
        StoreError::PrivateStorage(_) => "private_storage",
        StoreError::LockPoisoned => "lock_poisoned",
        _ => "internal",
    })
}

/// `Break` means a failed reply was already persisted and emitted, so the
/// caller must not record a second terminal outcome.
pub(super) async fn commit_completed_turn(turn: CompletedTurn<'_>) -> ControlFlow<()> {
    let CompletedTurn {
        reply,
        task_loupist_id,
        execution_model,
        capture,
        runtime_settled,
        save_started_at_ms,
        progress,
        failure,
        mut content,
        instructions,
        sealed_cache,
        task_pins,
        task_update_memory,
        should_generate_title,
        fallback_title,
        chat_started_at,
        setup_ms,
        first_text_ms,
        answer_text_ms,
        generation_ms,
        resumed,
        token_usage,
    } = turn;
    let TerminalReply {
        state: app_state,
        on_event,
        run_id: task_run_id,
        thread_id,
        message_id: task_message_id,
        memory_revision,
        harness,
        loupist_id: _,
    } = *reply;
    // A custom result with Don't save enabled suppresses every staged
    // Memory mutation, including writes staged before that result arrived.
    let memory_blocked = capture.turn_taint.memory_blocked();
    let task_update_memory = task_update_memory && !memory_blocked;
    let mut missing_snapshot = !runtime_settled;
    // Once the broker has drained, there should be no task holding capture
    // state. A broken cleanup must not keep a settled reply waiting here.
    macro_rules! snapshot {
        ($mutex:expr, $guard:ident => $read:expr) => {
            match $mutex.try_lock() {
                Ok($guard) => $read,
                Err(_) => {
                    missing_snapshot = true;
                    Default::default()
                }
            }
        };
        ($mutex:expr) => {
            snapshot!($mutex, guard => guard.clone())
        };
    }
    let all_memories =
        snapshot!(capture.memories, guard => guard.values().cloned().collect::<Vec<_>>());
    let mut lens_deliveries = if memory_blocked {
        Vec::new()
    } else {
        snapshot!(capture.context_lens_receipts)
    };
    let citation_reads = if memory_blocked {
        Vec::new()
    } else {
        snapshot!(capture.staged_reads, reads => {
            lens_deliveries.extend(reads.iter().filter_map(|read| read.lens_receipt("exact_read")));
            if task_update_memory { reads.clone() } else { Vec::new() }
        })
    };
    let cited = crate::commands::knowledge::principles::answer_lens_links(&content)
        .collect::<std::collections::BTreeSet<_>>();
    // Delivery rows keep every principle the envelope carried. Activity keeps
    // a principle only when this answer cites it or the turn read it.
    let lens_receipts = lens_deliveries
        .iter()
        .filter(|receipt| {
            crate::commands::knowledge::principles::shows_in_activity(
                receipt,
                &cited,
                &citation_reads,
            )
        })
        .map(|receipt| (receipt.record_id.clone(), receipt.clone()))
        .collect::<std::collections::BTreeMap<_, _>>()
        .into_values()
        .take(256)
        .collect::<Vec<_>>();
    let quiet_request = match capture.scheduled_run_id_for_commit() {
        Some(run_id) => {
            match tokio::time::timeout(Duration::from_secs(2), capture.has_data_for_quiet()).await {
                Ok(true) => Some(run_id),
                Ok(false) => None,
                Err(_) => {
                    missing_snapshot = true;
                    None
                }
            }
        }
        None => None,
    };
    if content.trim().is_empty() && quiet_request.is_some() {
        content = crate::scheduled_tasks::QUIET_NO_REPORT.into();
    }
    let host_composed = content.trim().is_empty();
    let standing_writes = task_update_memory && !capture.turn_taint.has_untrusted_content();
    let saved_principles = if standing_writes {
        snapshot!(capture.staged_principles)
    } else {
        vec![]
    };
    let saved_sources = if task_update_memory {
        snapshot!(capture.staged_sources)
    } else {
        Vec::new()
    };
    let saved_filings = if task_update_memory {
        snapshot!(capture.staged_filings)
    } else {
        Vec::new()
    };
    let saved_setup = if task_update_memory {
        snapshot!(capture.staged_setup)
    } else {
        None
    };
    let saved_research = if task_update_memory {
        snapshot!(capture.staged_research)
    } else {
        None
    };
    // Asset pages change only with Memory saving on and never under an as-of date.
    let asset_work = task_update_memory && !capture.as_of_turn();
    let staged_price_reads = if asset_work {
        snapshot!(capture.staged_price_reads)
    } else {
        Vec::new()
    };
    let has_staged_memory = task_update_memory
        && (!saved_principles.is_empty()
            || !saved_sources.is_empty()
            || !saved_filings.is_empty()
            || saved_setup.is_some()
            || saved_research.is_some()
            || !staged_price_reads.is_empty());
    if host_composed && !has_staged_memory {
        *failure = Some("Pi settled without an assistant message".into());
    } else {
        if host_composed {
            // Provisional transaction-only text, replaced by committed receipts below.
            content = "Finalizing saved Memory.".into();
        }
        let message_id = task_message_id.to_owned();
        let memory_trace = match durable_memory_trace(all_memories) {
            Ok(trace) => trace,
            Err(error) => {
                record_commit_failure(on_event, CommitStage::Chat, error.code.as_str());
                missing_snapshot = true;
                match empty_memory_trace() {
                    Ok(trace) => trace,
                    Err(_) => {
                        reply.emit_unsaved_response(
                            unsaved_response_content(host_composed, content),
                            execution_model.clone(),
                            finish_chat_progress(on_event, task_run_id, progress, now_ms(), false),
                            &BTreeMap::new(),
                        );
                        return ControlFlow::Break(());
                    }
                }
            }
        };
        let title = should_generate_title.then(|| fallback_title.clone());
        let created_at_ms = now_ms();
        let mut progress_snapshot =
            finish_chat_progress(on_event, task_run_id, progress, created_at_ms, false)
                .unwrap_or_else(|| progress.snapshot());
        let mut adjusted_offsets: Vec<_> = instructions
            .iter()
            .map(|receipt| receipt.steering.answer_byte_offset)
            .collect();
        content = crate::commands::tool_executor::number_checks::normalize_evidence_link_aliases_at_boundaries(
            &content, &mut adjusted_offsets,
        );
        let evidence_refs = snapshot!(capture.evidence_refs);
        // Rust checks each number link against the evidence it names; the
        // answer's text cannot set a status (docs/analysis/number-checks.md#number-checks).
        // A link it rebinds to this reply's evidence is stored rebound.
        let (number_checks, checks_overflow) = if host_composed {
            (Vec::new(), false)
        } else {
            match tokio::time::timeout(
                Duration::from_secs(2),
                capture.number_checks_at_boundaries(
                    &content,
                    &evidence_refs,
                    &mut adjusted_offsets,
                ),
            )
            .await
            {
                Ok(checked) => {
                    content = checked.content;
                    (checked.checks, checked.overflow)
                }
                Err(_) => {
                    missing_snapshot = true;
                    (Vec::new(), false)
                }
            }
        };
        let steering_offsets = instructions
            .into_iter()
            .zip(adjusted_offsets)
            .filter(|(receipt, adjusted)| receipt.steering.answer_byte_offset != *adjusted)
            .map(|(receipt, adjusted)| (receipt.message_id, adjusted))
            .collect::<BTreeMap<_, _>>();
        let as_of_report = capture.as_of_report(&on_event.tool_trace.snapshot());
        let mut artifact_commits = snapshot!(capture.artifacts);
        for commit in &mut artifact_commits {
            if let Err(error) = capture
                .check_report(&mut commit.revision, &evidence_refs)
                .await
            {
                *failure = Some(error.to_string());
                return ControlFlow::Continue(());
            }
        }
        let artifact_refs = artifact_commits
            .iter()
            .map(|commit| commit.revision.artifact_ref(commit.artifact.title.clone()))
            .collect::<Vec<_>>();
        // The broker has settled; snapshot staged Memory with async locks
        // before entering the synchronous storage transaction.
        let context_reads = if task_update_memory {
            snapshot!(capture.context_reads)
        } else {
            Vec::new()
        };
        let (handoffs, composer_selection) = snapshot!(capture.research_handoffs, staged => (
            staged.acknowledged().cloned().collect::<Vec<_>>(),
            staged.composer_selection.clone(),
        ));
        // Only a Bot reply with saving on changes Bot memory; one that read
        // third-party text keeps its review batch for the next reply.
        let bot_memory = if task_update_memory
            && capture
                .surface
                .as_ref()
                .is_some_and(crate::chat::surface::ChatSurface::is_bot)
        {
            let reviewed = if capture.turn_taint.has_untrusted_content() {
                Vec::new()
            } else {
                capture.bot_memory_review.clone()
            };
            Some((
                snapshot!(capture.staged_bot_memory, guard => guard.delivered())
                    .into_iter()
                    .filter(|edit| standing_writes || edit.removes_entry())
                    .collect::<Vec<_>>(),
                reviewed,
            ))
        } else {
            None
        };
        let saved_theses = if asset_work {
            snapshot!(capture.staged_theses)
        } else {
            Vec::new()
        };
        let saved_vocabulary = if task_update_memory {
            snapshot!(capture.staged_vocabulary)
        } else {
            Vec::new()
        };
        let unattended = capture.unattended_run_id.is_some();
        let tool_trace = on_event.tool_trace.snapshot();
        let interactive = capture.surface.as_ref().is_some_and(|s| s.interactive());
        // Keep Chat authority and the reader lease through the ordinary CAS.
        // These inputs cannot change the Memory another conversation reads.
        let direct_completion = interactive
            && !host_composed
            && !missing_snapshot
            && !memory_blocked
            && quiet_request.is_none()
            && !has_staged_memory
            && handoffs.is_empty()
            && bot_memory
                .as_ref()
                .is_none_or(|(edits, _)| edits.is_empty())
            && saved_theses.is_empty()
            && saved_vocabulary.is_empty()
            && citation_reads.is_empty()
            && !tool_trace.truncated
            && !used_memory_tool(&tool_trace)
            && crate::commands::knowledge::principles::answer_lens_links(&content)
                .next()
                .is_none();
        let mut activity = ChatSaveActivity {
            started_at_ms: save_started_at_ms,
            finished_at_ms: None,
            waited_ms: 0,
            blocking_chat_id: None,
        };
        progress_snapshot.save_activity = (!direct_completion).then(|| activity.clone());
        let progress_snapshot = Some(progress_snapshot);
        let mut completed_message = ChatMessage {
            deep: on_event
                .deep_research(ChatMessageStatus::Complete)
                .map(|mut deep| {
                    deep.primary_report_ref = artifact_refs
                        .iter()
                        .find(|artifact| {
                            artifact.kind == crate::chat::artifacts::ChatArtifactKind::Markdown
                        })
                        .cloned();
                    deep
                }),
            tool_refusals: on_event.tool_refusals(),
            performance: None,
            feedback: None,
            tool_trace: Some(tool_trace),
            retry_context: None,
            historical_selections: Vec::new(),
            continued_from: None,
            learning_question: None,
            schedule_receipts: on_event.schedule_receipts(),
            failure_kind: None,
            host_composed,
            steer: false,
            steering: None,
            retry_after_seconds: None,
            delivery: None,
            replaced_model: on_event.replaced_model(),
            as_of: capture.turn_as_of.clone(),
            number_checks: number_checks.clone(),
            checks_overflow,
            as_of_report: as_of_report.clone(),
            alert: None,

            vocabulary: None,
            handoff: None,
            research_session_id: None,
            research_sessions: Vec::new(),
            handoff_note: None,
            handoff_action: None,
            scheduled: None,
            link: None,
            offers: capture
                .offers
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
            ask: capture
                .ask
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
            id: message_id.clone(),
            role: ChatRole::Assistant,
            status: ChatMessageStatus::Complete,
            content: content.clone(),
            created_at_ms,
            lens_receipts: lens_receipts.clone(),
            memory_refs: memory_trace.refs.clone(),
            observed_exact_count: memory_trace.observed_exact_count,
            refs_truncated: memory_trace.refs_truncated,
            refs_digest: memory_trace.refs_digest.clone(),
            memory_update: (!direct_completion).then(|| {
                skipped_memory(
                    MemorySaveSkipReason::Interrupted,
                    capture.discarded_memory_items(&citation_reads),
                )
            }),
            memory_revision: memory_revision.clone(),
            execution_model: Some(execution_model.clone()),
            agent_harness: Some(harness.clone()),
            attachments: Vec::new(),
            artifact_refs,
            evidence_refs,
            progress: progress_snapshot.clone(),
        };
        if !direct_completion && (!host_composed || interactive) {
            let _ = on_event.send(ChatStreamEvent::Saving {
                run_id: task_run_id.to_owned(),
                waiting_for_other_chat: false,
                blocking_chat_id: None,
                final_text: (!host_composed).then(|| content.clone()),
                steering_offsets: (!host_composed && !steering_offsets.is_empty())
                    .then(|| steering_offsets.clone()),
                number_checks: (!host_composed).then_some(number_checks),
                checks_overflow,
                save_activity: Some(activity.clone()),
            });
        }
        // An interactive reply with an answer to show gives its conversation
        // back once that answer is stored; its save then waits on its own and
        // reports by message (docs/runtime/chat-turns.md#saves-that-wait-on-their-own).
        let release = interactive && !host_composed && !direct_completion && !missing_snapshot;
        let bot_basis = capture
            .bot_memory_basis
            .as_ref()
            .filter(|_| task_update_memory && capture.surface.as_ref().is_some_and(|s| s.is_bot()));
        // With Memory updates off, the live Chat transaction audits what reached
        // the turn. These receipts cannot become replay or application inputs.
        let live_read_only_deliveries = if task_update_memory {
            Vec::new()
        } else {
            std::mem::take(&mut lens_deliveries)
        };
        let mut plan = StagedCommitV1 {
            update_memory: task_update_memory,
            pins: if task_update_memory {
                task_pins.to_vec()
            } else {
                vec![]
            },
            sources: saved_sources,
            context_reads,
            citation_reads,
            lens_deliveries,
            note_delivery: if saved_research
                .as_ref()
                .is_some_and(|r| r.working_note.is_some())
            {
                snapshot!(capture.note_delivery)
            } else {
                None
            },
            research: saved_research,
            principles: saved_principles,
            filings: saved_filings,
            theses: saved_theses,
            vocabulary: saved_vocabulary,
            price_reads: staged_price_reads,
            setup: saved_setup,
            handoffs,
            composer_selection,
            bot_memory_basis: bot_memory
                .as_ref()
                .and_then(|(edits, _)| bot_basis.map(|basis| basis.basis_for(edits))),
            bot_context_digest: bot_basis.map(|basis| basis.context_digest()),
            bot_memory,
            user_message_id: capture.principle_user_message_id.clone(),
            taint: StoredTaint::of(&capture.turn_taint),
            unattended,
            started_at_ms: progress.started_at_ms(),
            created_at_ms,
            surface: capture.surface.clone(),
            as_of: capture.turn_as_of.clone(),
            title: title.clone().filter(|_| !release),
        };
        // A Bot handoff is also an explicitly requested live Chat action. The
        // recipient inherits Don't save. Its instructions never enter a retry file.
        let live_handoffs = if task_update_memory {
            Vec::new()
        } else {
            std::mem::take(&mut plan.handoffs)
        };
        let witness = capture.reset_witness.as_ref();
        let prepared = witness
            .filter(|_| {
                !host_composed
                    && !direct_completion
                    && !missing_snapshot
                    && task_update_memory
                    && !memory_blocked
            })
            .and_then(|w| {
                pending_save::prepare_live(
                    app_state,
                    thread_id,
                    task_loupist_id,
                    task_run_id,
                    &completed_message,
                    &plan,
                    w,
                )
                .ok()
            });
        let ticket = prepared.as_ref().map(|p| &p.header);
        let mut released_title = None;
        // Persist the answer and its artifacts before waiting for Memory. If
        // the app exits before the second transaction, this is the terminal
        // record it recovers, with no claim that the staged work was saved.
        let previous_updated_at = if host_composed || direct_completion {
            None
        } else {
            completed_message.performance = Some(ChatPerformanceDto {
                setup_ms,
                first_text_ms,
                answer_text_ms,
                generation_ms: generation_ms
                    .unwrap_or_else(|| elapsed_millis(chat_started_at).saturating_sub(setup_ms)),
                total_ms: elapsed_millis(chat_started_at),
                session_cache: if resumed {
                    ChatSessionCacheStatusDto::Warm
                } else {
                    ChatSessionCacheStatusDto::Cold
                },
                input_tokens: token_usage.input,
                output_tokens: token_usage.output,
                cache_read_tokens: token_usage.cache_read,
                cache_write_tokens: token_usage.cache_write,
                model_requests: token_usage.model_requests(),
                cost_estimate: token_usage.cost_estimate(),
            });
            let checkpoint_title = title.as_deref().filter(|_| release);
            match crate::store::bounded_chat_save(|| {
                super::saves::retry_chat_cas(|| {
                    checkpoint_answer(
                        reply,
                        &completed_message,
                        &artifact_commits,
                        quiet_request,
                        checkpoint_title,
                        prepared.as_ref(),
                        &steering_offsets,
                    )
                })
            }) {
                Ok((previous, title_applied, refusal)) => {
                    if let Some(reason) = refusal {
                        if let Some(title) = checkpoint_title.filter(|_| title_applied) {
                            let _ = on_event.send(ChatStreamEvent::Title {
                                run_id: task_run_id.to_owned(),
                                title: title.to_owned(),
                            });
                        }
                        finish_skipped_save(
                            reply,
                            &completed_message,
                            execution_model,
                            title.as_deref(),
                            reason,
                            None,
                            &steering_offsets,
                        );
                        return ControlFlow::Break(());
                    }
                    if title_applied {
                        released_title = checkpoint_title.map(str::to_owned);
                    }
                    Some(previous)
                }
                Err(error) => {
                    record_commit_failure(on_event, CommitStage::Chat, error.code.as_str());
                    reply.emit_unsaved_response(
                        unsaved_response_content(host_composed, content),
                        execution_model.clone(),
                        progress_snapshot,
                        &steering_offsets,
                    );
                    return ControlFlow::Break(());
                }
            }
        };
        if missing_snapshot {
            record_commit_failure(
                on_event,
                CommitStage::Chat,
                "finalization_dependency_unavailable",
            );
            finish_skipped_save(
                reply,
                &completed_message,
                execution_model,
                title.as_deref(),
                on_event.save_failure(),
                ticket,
                &steering_offsets,
            );
            return ControlFlow::Break(());
        }
        let coordinator = &app_state.run_coordinator;
        let mut waited = false;
        let queued = if direct_completion {
            Ok(false)
        } else {
            let saving = release.then(|| SavingMessage {
                thread_id: thread_id.to_owned(),
                message_id: message_id.clone(),
                reviewed: plan
                    .bot_memory
                    .as_ref()
                    .map(|(_, reviewed)| reviewed.clone())
                    .unwrap_or_default(),
                leaving: plan
                    .bot_memory
                    .as_ref()
                    .map(|(staged, _)| crate::chat::bot_memory::Leaving::of(staged))
                    .unwrap_or_default(),
            });
            coordinator
                .prepare_chat_save(task_run_id, saving)
                .map(|()| release)
        };
        let released = matches!(queued, Ok(true));
        // From here a released save reports through its message, and the
        // reply's stream ends with the stored answer. Its title was applied
        // with the answer, so no later step applies it again.
        let released_sink;
        let released_reply;
        let (reply, on_event, title) = if released {
            released_sink = on_event.released(super::saves::ReleasedSave {
                state: app_state.clone(),
                loupist_id: task_loupist_id.to_owned(),
                thread_id: thread_id.to_owned(),
                message_id: message_id.clone(),
                run_id: task_run_id.to_owned(),
                generation: ticket.map(|h| h.generation),
            });
            // The wait is on its message before the stream ends, so the reply
            // never shows as finished without its save.
            let _ = released_sink.send(ChatStreamEvent::Saving {
                run_id: task_run_id.to_owned(),
                waiting_for_other_chat: false,
                blocking_chat_id: None,
                final_text: None,
                steering_offsets: None,
                number_checks: None,
                checks_overflow: false,
                save_activity: Some(activity.clone()),
            });
            emit_checkpoint(
                reply,
                &completed_message,
                released_title,
                execution_model,
                &steering_offsets,
            );
            released_reply = TerminalReply {
                on_event: &released_sink,
                ..*reply
            };
            // Results that waited for this conversation can be posted now.
            if let Some(surface) = &capture.surface {
                surface.after_turn(app_state, task_loupist_id);
            }
            (&released_reply, &released_sink, None)
        } else {
            if let Some(title) = released_title {
                let _ = on_event.send(ChatStreamEvent::Title {
                    run_id: task_run_id.to_owned(),
                    title,
                });
            }
            (reply, on_event, title)
        };
        let blobs = pending_save::prepare_sources(
            app_state,
            task_loupist_id,
            ticket,
            witness.map(|w| (thread_id, w)),
            &plan,
        );
        let wait_started = tokio::time::Instant::now();
        let queued = queued.and_then(|released| {
            if !direct_completion {
                coordinator.queue_prepared_save(task_run_id)?;
            }
            Ok(released)
        });
        let admission = match queued {
            Ok(false) if direct_completion => Ok(None),
            Ok(_) => {
                coordinator
                    .wait_for_chat_save(task_run_id, |blocking_chat_id| {
                        waited = true;
                        if let Some(id) = &blocking_chat_id {
                            activity.blocking_chat_id = Some(id.clone());
                        }
                        activity.waited_ms =
                            wait_started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                        let _ = on_event.send(ChatStreamEvent::Saving {
                            run_id: task_run_id.to_owned(),
                            waiting_for_other_chat: true,
                            blocking_chat_id,
                            final_text: None,
                            steering_offsets: None,
                            number_checks: None,
                            checks_overflow: false,
                            save_activity: Some(activity.clone()),
                        });
                        // A released save keeps its wait in memory: writing it
                        // here would race the next turn of its conversation.
                        if previous_updated_at.is_some() && !released {
                            let _ = checkpoint_save_activity(reply, &activity);
                        }
                    })
                    .await
            }
            Err(error) => Err(error),
        };
        if let Some((_, record)) = on_event
            .run_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
        {
            record.chat_save_path = Some(if direct_completion {
                ChatSavePath::Direct
            } else if waited {
                ChatSavePath::Waited
            } else {
                ChatSavePath::Queued
            });
        }
        if waited {
            activity.waited_ms = wait_started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        }
        if let Some(progress) = &mut completed_message.progress {
            progress.save_activity = (!direct_completion).then_some(activity);
        }
        match admission {
            Ok(None) => {}
            Ok(Some(reason)) => {
                finish_skipped_save(
                    reply,
                    &completed_message,
                    execution_model,
                    title.as_deref(),
                    reason,
                    ticket,
                    &steering_offsets,
                );
                return ControlFlow::Break(());
            }
            Err(error) => {
                record_commit_failure(on_event, CommitStage::Chat, error.code.as_str());
                finish_skipped_save(
                    reply,
                    &completed_message,
                    execution_model,
                    title.as_deref(),
                    on_event.save_failure(),
                    ticket,
                    &steering_offsets,
                );
                return ControlFlow::Break(());
            }
        }
        plan.title = title.clone();
        let measure = || ChatPerformanceDto {
            setup_ms,
            first_text_ms,
            answer_text_ms,
            generation_ms: generation_ms
                .unwrap_or_else(|| elapsed_millis(chat_started_at).saturating_sub(setup_ms)),
            total_ms: elapsed_millis(chat_started_at),
            session_cache: if resumed {
                ChatSessionCacheStatusDto::Warm
            } else {
                ChatSessionCacheStatusDto::Cold
            },
            input_tokens: token_usage.input,
            output_tokens: token_usage.output,
            cache_read_tokens: token_usage.cache_read,
            cache_write_tokens: token_usage.cache_write,
            model_requests: token_usage.model_requests(),
            cost_estimate: token_usage.cost_estimate(),
        };
        let mut pauses = COMMIT_RETRY_PAUSES.iter();
        let mut retry_skip = None;
        let mut retries = 0;
        let result = match blobs {
            Err(error) => Err(error),
            Ok(blobs) => loop {
                on_event.begin_commit_attempt();
                let attempted = crate::store::bounded_chat_save(|| {
                    let measured = std::cell::RefCell::new(None);
                    let result = writer::commit_staged(
                        writer::Target {
                            state: app_state,
                            owner: task_loupist_id,
                            chat: thread_id,
                            ticket,
                            witness,
                            checkpointed: previous_updated_at,
                            artifacts: if previous_updated_at.is_none() {
                                &artifact_commits
                            } else {
                                &[]
                            },
                            cache: sealed_cache.as_ref(),
                            steering: &steering_offsets,
                            quiet: quiet_request,
                            live_handoffs: &live_handoffs,
                            live_read_only_deliveries: &live_read_only_deliveries,
                            locale: capture.interface_locale,
                            local: true,
                            replay: false,
                        },
                        &plan,
                        &completed_message,
                        &blobs,
                        || {
                            let time = measure();
                            *measured.borrow_mut() = Some(time.clone());
                            time
                        },
                    );
                    result.or_else(|(stage, error)| {
                        // Resolve an uncertain COMMIT within this attempt's lock budget.
                        let canonical = match ticket {
                            Some(h) => {
                                writer::canonical_after_commit(app_state, h).map(|m| (m, None))
                            }
                            None => measured.borrow().as_ref().and_then(|performance| {
                                recovered_canonical_completion(
                                    &app_state.store,
                                    thread_id,
                                    task_message_id,
                                    CanonicalCompletionExpectation {
                                        content: &completed_message.content,
                                        memory_revision,
                                        execution_model,
                                        agent_harness: harness,
                                        performance,
                                        title: title.as_deref(),
                                    },
                                )
                            }),
                        };
                        canonical
                            .map(|(message, title)| writer::Committed {
                                message,
                                title,
                                follows: false,
                                assets: false,
                                crossed: false,
                            })
                            .ok_or_else(|| {
                                record_commit_failure(on_event, stage, error.code.as_str());
                                error
                            })
                    })
                });
                if attempted.is_ok() {
                    break attempted;
                }
                let err = attempted.as_ref().err().expect("failed attempt");
                if direct_completion
                    || !matches!(
                        save_failure_cause(err.code.as_str()),
                        MemorySaveSkipReason::StoreBusy
                            | MemorySaveSkipReason::Storage
                            | MemorySaveSkipReason::Conflict
                    )
                {
                    break attempted;
                }
                let Some(pause) = pauses.next() else {
                    break attempted;
                };
                if let Err(error) = coordinator.release_save_writer(task_run_id) {
                    break Err(error);
                }
                retries += 1;
                tokio::time::sleep(*pause).await;
                if let Err(error) = coordinator.queue_prepared_save(task_run_id) {
                    break Err(error);
                }
                match coordinator.wait_for_chat_save(task_run_id, |_| {}).await {
                    Ok(None) => {}
                    Ok(reason) => {
                        retry_skip = reason;
                        break attempted;
                    }
                    Err(error) => break Err(error),
                }
            },
        };
        if !direct_completion {
            coordinator.finish_chat_save(task_run_id);
        }
        match result {
            Ok(done) => {
                if retries > 0 {
                    on_event.note_saved_after_retries(
                        retries,
                        done.message
                            .memory_update
                            .as_ref()
                            .and_then(|u| u.discarded_memory_items.as_ref())
                            .map_or(0, Vec::len),
                    );
                }
                #[cfg(test)]
                crate::pending_crash_probe::at("memory_committed");
                done.notify(app_state, task_loupist_id);
                let performance = done.message.performance.clone().unwrap_or_else(measure);
                emit_completed_chat(
                    on_event,
                    task_run_id,
                    &done.message,
                    done.title,
                    execution_model,
                    harness,
                    performance,
                    &steering_offsets,
                );
                #[cfg(test)]
                crate::pending_crash_probe::at("event_sent");
            }
            Err(error) => {
                record_commit_failure(on_event, CommitStage::Chat, error.code.as_str());
                if previous_updated_at.is_some() {
                    let reason = retry_skip.unwrap_or_else(|| {
                        if error.code == "pending_save_reset" {
                            MemorySaveSkipReason::PolicyChanged
                        } else {
                            on_event.save_failure()
                        }
                    });
                    finish_skipped_save(
                        reply,
                        &completed_message,
                        execution_model,
                        title.as_deref(),
                        reason,
                        ticket,
                        &steering_offsets,
                    );
                    return ControlFlow::Break(());
                }
                if direct_completion {
                    reply.emit_unsaved_response(
                        completed_message.content,
                        execution_model.clone(),
                        progress_snapshot,
                        &steering_offsets,
                    );
                    return ControlFlow::Break(());
                }
                *failure = Some(error.message);
            }
        }
    }
    ControlFlow::Continue(())
}

pub(super) fn apply_replay(
    state: &AppState,
    ticket: &tickets::PendingHeaderV1,
    prepared: pending_save::PreparedReplay,
) -> Result<Option<writer::Committed>, CommandError> {
    let performance = prepared
        .message
        .performance
        .clone()
        .ok_or_else(|| CommandError::invalid("Checkpoint has no performance receipt"))?;
    crate::store::bounded_chat_save(|| {
        let result = writer::commit_staged(
            writer::Target {
                state,
                owner: &ticket.loupist_id,
                chat: &ticket.thread_id,
                ticket: Some(ticket),
                witness: None,
                checkpointed: Some(ticket.created_at_ms),
                artifacts: &[],
                cache: None,
                steering: &BTreeMap::new(),
                quiet: None,
                live_handoffs: &[],
                live_read_only_deliveries: &[],
                locale: None,
                local: prepared.admitted,
                replay: true,
            },
            &prepared.plan,
            &prepared.message,
            &prepared.blobs,
            || performance.clone(),
        );
        match result {
            Ok(done) => Ok(Some(done)),
            Err(_) if writer::canonical_after_commit(state, ticket).is_some() => Ok(None),
            Err((_, error)) => Err(error),
        }
    })
}

#[cfg(test)]
mod commit_failure_tests {
    use super::*;
    use crate::{runs::log::CommitReason, store::StoreError};

    #[test]
    fn attention_contract_card_patch_precedes_answer_checkpoint_and_survives_it() {
        use crate::{
            chat::{cards, home},
            commands::tests::{profile, seed_profile},
            test_fixtures::chat_message,
        };

        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temporary.path().join("app"));
        let owner = profile("owner", &temporary.path().join("workspace"), 1);
        seed_profile(&state.store, &owner);
        let ask = cards::prepare_ask(cards::AskInput {
            question: "Which interval?".into(),
            options: vec!["Day".into(), "Week".into()],
            recommended: 0,
        })
        .unwrap();
        let id = ask.id.clone();
        cards::place(&state, &owner.id, vec![], Some(ask)).unwrap();
        let before = home::ensure_home_thread(&state, &owner.id).unwrap();
        let post_id = &before.messages.last().unwrap().id;
        let answer = chat_message("reply", crate::domain::ChatRole::Assistant, "Updated.");
        let reply = TerminalReply {
            state: &state,
            on_event: &ChatEventSink::new(|_| Ok(())),
            run_id: "current-run",
            loupist_id: &owner.id,
            thread_id: &before.id,
            message_id: &answer.id,
            memory_revision: &None,
            harness: &crate::agent_harness::snapshot("chat", &[], &[]).unwrap(),
        };
        cards::answer(&state, &owner.id, &id, 1).unwrap();
        let patches = super::super::saves::published(&state, "");
        checkpoint_answer(&reply, &answer, &[], None, None, None, &BTreeMap::new()).unwrap();
        let after = home::ensure_home_thread(&state, &owner.id).unwrap();
        assert_eq!(after.messages.len(), before.messages.len() + 1);
        assert_eq!(after.messages.last().unwrap().id, answer.id);
        assert_eq!(
            after
                .messages
                .iter()
                .find(|m| &m.id == post_id)
                .unwrap()
                .ask
                .as_ref()
                .unwrap()
                .choice,
            Some(1)
        );
        assert!(
            patches.iter().any(|(_, event)| {
                event.loupist_id == owner.id
                    && event.thread_id == before.id
                    && &event.message_id == post_id
                    && event.pending.is_none()
                    && event.message.as_ref().is_some_and(|m| {
                        &m.id == post_id
                            && m.ask
                                .as_ref()
                                .is_some_and(|a| a.id == id && a.choice == Some(1))
                    })
            }),
            "the answered card needs a message-scoped event before the run checkpoints"
        );
    }

    #[test]
    fn a_refused_receipt_is_logged_as_invalid_input_and_a_store_wait_not_as_storage() {
        let reason = |error| {
            chat_commit_failure_code(&error)
                .map(|code| MemoryCommitFailure::from_code(CommitStage::Chat, code).reason)
        };
        assert_eq!(
            reason(StoreError::Invalid(
                "memory update has too many changes".into()
            )),
            Some(CommitReason::InvalidInput)
        );
        assert_eq!(
            reason(StoreError::ChatSaveDeadline),
            Some(CommitReason::Other)
        );
        assert_eq!(
            reason(StoreError::LockPoisoned),
            Some(CommitReason::Storage)
        );
        // A lost compare-and-swap is retried; the final one is logged after.
        assert_eq!(reason(StoreError::Conflict("Chat compare-and-swap")), None);
    }

    #[test]
    fn unsaved_response_content_hides_provisional_host_composed_text() {
        assert_eq!(
            unsaved_response_content(true, "Finalizing saved Memory.".into()),
            FAILED_CHAT_CONTENT
        );
        assert_eq!(
            unsaved_response_content(false, "Analyst answer.".into()),
            "Analyst answer."
        );
    }
}
