//! Terminal Chat outcomes: the durable Memory trace, completed-reply events,
//! and the aborted/failed assistant messages every early exit persists.
use super::*;
use crate::store::SqliteStore;

#[derive(Clone)]
pub(in crate::commands) struct DurableMemoryTrace {
    pub(in crate::commands) refs: Vec<MemoryRefSnapshot>,
    pub(in crate::commands) observed_exact_count: u64,
    pub(in crate::commands) refs_truncated: bool,
    pub(in crate::commands) refs_digest: String,
}

pub(in crate::commands) fn durable_memory_trace(
    memories: impl IntoIterator<Item = MemoryRefSnapshot>,
) -> Result<DurableMemoryTrace, CommandError> {
    let all = memories
        .into_iter()
        .filter(|memory| memory.access == MemoryAccess::ExactRead)
        .map(|memory| (memory.read_ref.clone(), memory))
        .collect::<BTreeMap<_, _>>();
    let all_refs = all.into_values().collect::<Vec<_>>();
    let observed_exact_count = u64::try_from(all_refs.len())
        .map_err(|_| CommandError::internal("exact Memory read count overflowed"))?;
    let refs_digest = memory_refs_digest(&all_refs).map_err(map_internal)?;

    let refs = all_refs
        .into_iter()
        .take(MAX_MEMORY_REFS)
        .collect::<Vec<_>>();
    Ok(DurableMemoryTrace {
        refs_truncated: observed_exact_count > refs.len() as u64,
        refs,
        observed_exact_count,
        refs_digest,
    })
}

pub(super) fn empty_memory_trace() -> Result<DurableMemoryTrace, CommandError> {
    durable_memory_trace(Vec::new())
}

#[allow(clippy::too_many_arguments)]
pub(in crate::commands) fn emit_completed_chat(
    on_event: &ChatEventSink,
    run_id: &str,
    message: &ChatMessage,
    title: Option<String>,
    execution_model: &ExecutionModelLock,
    agent_harness: &AgentHarnessSnapshot,
    performance: ChatPerformanceDto,
    steering_offsets: &BTreeMap<String, u32>,
) {
    if !message.memory_refs.is_empty() {
        let _ = on_event.send(ChatStreamEvent::Memory {
            run_id: run_id.to_owned(),
            memories: message.memory_refs.iter().map(memory_ref_dto).collect(),
        });
    }
    if let Some(title) = title {
        let _ = on_event.send(ChatStreamEvent::Title {
            run_id: run_id.to_owned(),
            title,
        });
    }
    if let Some(result) = message.memory_update.clone() {
        let _ = on_event.send(ChatStreamEvent::MemoryUpdate {
            run_id: run_id.to_owned(),
            result: Box::new(result),
        });
    }
    for evidence in &message.evidence_refs {
        let _ = on_event.send(ChatStreamEvent::Evidence {
            run_id: run_id.to_owned(),
            evidence: Box::new(on_event.evidence_view(evidence)),
        });
    }
    for artifact in &message.artifact_refs {
        let _ = on_event.send(ChatStreamEvent::Artifact {
            run_id: run_id.to_owned(),
            artifact: artifact.clone(),
        });
    }
    let _ = on_event.send(ChatStreamEvent::Completed {
        discarded_memory_items: message
            .memory_update
            .as_ref()
            .and_then(|update| update.discarded_memory_items.clone()),
        save_activity: message
            .progress
            .as_ref()
            .and_then(|progress| progress.save_activity.clone()),
        memory_save_skip: message
            .memory_update
            .as_ref()
            .and_then(|update| update.skip_reason),
        research_session_id: message.research_session_id.clone(),
        research_sessions: message.research_sessions.clone(),
        lens_receipts: message.lens_receipts.clone(),
        tool_refusals: message.tool_refusals.clone(),
        offline_reads: message
            .tool_trace
            .as_ref()
            .is_some_and(crate::domain::ChatToolTrace::has_offline_read),
        unsaved_theses: message
            .tool_trace
            .as_ref()
            .map(crate::domain::ChatToolTrace::unsaved_theses)
            .unwrap_or_default(),
        host_composed: message.host_composed,
        run_id: run_id.to_owned(),
        message_id: message.id.clone(),
        final_text: message.content.clone(),
        steering_offsets: (!steering_offsets.is_empty()).then(|| steering_offsets.clone()),
        created_at: iso_time(message.created_at_ms).unwrap_or_default(),
        execution_model: Box::new(execution_model.clone()),
        agent_harness: Box::new(agent_harness.clone()),
        performance,
        replaced_model: message.replaced_model.clone(),
        as_of: message.as_of.clone(),
        number_checks: message.number_checks.clone(),
        checks_overflow: message.checks_overflow,
        as_of_report: message.as_of_report.clone().map(Box::new),
    });
}

pub(in crate::commands) struct CanonicalCompletionExpectation<'a> {
    pub content: &'a str,
    pub memory_revision: &'a Option<String>,
    pub execution_model: &'a ExecutionModelLock,
    pub agent_harness: &'a AgentHarnessSnapshot,
    pub performance: &'a ChatPerformanceDto,
    pub title: Option<&'a str>,
}

pub(in crate::commands) fn recovered_canonical_completion(
    store: &SqliteStore,
    thread_id: &str,
    message_id: &str,
    expected: CanonicalCompletionExpectation<'_>,
) -> Option<(ChatMessage, Option<String>)> {
    let chat = store.get_chat(thread_id).ok()??;
    let message = chat
        .messages
        .iter()
        .find(|message| message.id == message_id)?;
    if message.role != ChatRole::Assistant
        || message.status != ChatMessageStatus::Complete
        || message.content != expected.content
        || &message.memory_revision != expected.memory_revision
        || message.execution_model.as_ref() != Some(expected.execution_model)
        || message.agent_harness.as_ref() != Some(expected.agent_harness)
        || message.performance.as_ref() != Some(expected.performance)
        || message
            .memory_update
            .as_ref()
            .is_some_and(|update| update.skip_reason.is_some())
    {
        return None;
    }
    let title = expected
        .title
        .filter(|expected| chat.title.as_str() == *expected)
        .map(|_| chat.title.clone());
    Some((message.clone(), title))
}

pub(in crate::commands) const FAILED_CHAT_CONTENT: &str = "Response could not be completed.";

pub(super) fn keeps_interrupted_text(kind: ChatFailureKind) -> bool {
    matches!(
        kind,
        ChatFailureKind::RateLimited
            | ChatFailureKind::PlanLimit
            | ChatFailureKind::OutOfCredit
            | ChatFailureKind::PiExited
            | ChatFailureKind::OutputLimit
            | ChatFailureKind::Offline
            | ChatFailureKind::ProviderTimeout
    )
}

pub(in crate::commands) fn interrupted_reply_placeholder(
    message: &ChatMessage,
) -> Option<&'static str> {
    (message.role == ChatRole::Assistant
        && message.status == ChatMessageStatus::Error
        && message.failure_kind.is_some_and(keeps_interrupted_text))
    .then_some(FAILED_CHAT_CONTENT)
}

#[derive(Clone, Copy)]
pub(super) enum ChatTerminalStatus {
    Aborted,
    Error,
    StoreFailed,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_and_emit_terminal_chat(
    store: &SqliteStore,
    on_event: &ChatEventSink,
    run_id: &str,
    thread_id: &str,
    message_id: &str,
    content: String,
    memory_trace: DurableMemoryTrace,
    memory_revision: Option<String>,
    execution_model: ExecutionModelLock,
    agent_harness: AgentHarnessSnapshot,
    progress: Option<ChatProgress>,
    terminal_status: ChatTerminalStatus,
    steering_offsets: &BTreeMap<String, u32>,
) -> Result<RunStarted, CommandError> {
    persist_terminal_with_drafts(
        store,
        on_event,
        run_id,
        thread_id,
        message_id,
        content,
        memory_trace,
        memory_revision,
        execution_model,
        agent_harness,
        progress,
        terminal_status,
        steering_offsets,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_terminal_with_drafts(
    store: &SqliteStore,
    on_event: &ChatEventSink,
    run_id: &str,
    thread_id: &str,
    message_id: &str,
    content: String,
    memory_trace: DurableMemoryTrace,
    memory_revision: Option<String>,
    execution_model: ExecutionModelLock,
    agent_harness: AgentHarnessSnapshot,
    progress: Option<ChatProgress>,
    terminal_status: ChatTerminalStatus,
    steering_offsets: &BTreeMap<String, u32>,
    drafts: Option<(
        &[crate::chat::artifacts::ArtifactCommit],
        &crate::knowledge::memory_reset::ResetWitness,
    )>,
) -> Result<RunStarted, CommandError> {
    let store_failed = matches!(terminal_status, ChatTerminalStatus::StoreFailed);
    // An earlier reply of this conversation may write its save receipt meanwhile.
    let (created_at_ms, title) = super::saves::retry_chat_cas(|| {
        let expected = store
            .get_chat(thread_id)
            .map_err(map_store)?
            .ok_or_else(|| CommandError::not_found("chat thread"))?;
        if store_failed
            && expected
                .messages
                .iter()
                .any(|message| message.id == message_id)
        {
            return Err(CommandError::conflict("Chat response is already saved"));
        }
        let created_at_ms = now_ms().max(expected.updated_at_ms + 1);
        let status = match terminal_status {
            ChatTerminalStatus::Aborted => ChatMessageStatus::Aborted,
            ChatTerminalStatus::Error | ChatTerminalStatus::StoreFailed => ChatMessageStatus::Error,
        };
        let as_of = expected
            .messages
            .iter()
            .rev()
            .find(|message| message.role == ChatRole::User && !message.steer)
            .and_then(|message| message.as_of.clone());
        let mut chat = expected.clone();
        chat.messages.push(ChatMessage {
            tool_refusals: on_event.tool_refusals(),
            tool_trace: Some(on_event.tool_trace.snapshot()),
            schedule_receipts: on_event.schedule_receipts(),
            failure_kind: (!matches!(terminal_status, ChatTerminalStatus::Aborted))
                .then(|| on_event.failure_kind()),
            retry_after_seconds: on_event.retry_after_seconds(),
            replaced_model: on_event.replaced_model(),
            deep: on_event.deep_research(status),
            memory_refs: memory_trace.refs.clone(),
            observed_exact_count: memory_trace.observed_exact_count,
            refs_truncated: memory_trace.refs_truncated,
            refs_digest: memory_trace.refs_digest.clone(),
            memory_revision: memory_revision.clone(),
            execution_model: Some(execution_model.clone()),
            agent_harness: Some(agent_harness.clone()),
            evidence_refs: on_event.evidence_refs(),
            progress: progress.clone(),
            ..ChatMessage::terminal_reply(
                message_id.to_owned(),
                status,
                if store_failed {
                    FAILED_CHAT_CONTENT.into()
                } else {
                    content.clone()
                },
                created_at_ms,
                as_of,
            )
            .map_err(map_internal)?
        });
        chat.updated_at_ms = created_at_ms;
        let title = chat.title_unfinished_reply();
        if let Some((commits, witness)) = drafts
            .filter(|_| expected.memory_policy.use_memory && expected.memory_policy.update_memory)
        {
            let mut with_drafts = chat.clone();
            let message = with_drafts.messages.last_mut().expect("just appended");
            message.artifact_refs = commits
                .iter()
                .map(|c| c.revision.artifact_ref(c.artifact.title.clone()))
                .collect();
            if let Some(deep) = &mut message.deep {
                deep.primary_report_ref = message.artifact_refs.first().cloned();
            }
            let result =
                store.save_chat_with_artifacts_and(&expected, &with_drafts, commits, |tx| {
                    if witness.current(tx, &expected.loupist_id)? {
                        Ok(())
                    } else {
                        Err(crate::store::StoreError::Conflict(
                            "draft permission changed",
                        ))
                    }
                });
            if result.is_ok() {
                return Ok((created_at_ms, title));
            }
        }
        store.replace_chat(&expected, &chat).map_err(map_store)?;
        Ok((created_at_ms, title))
    })?;
    if let Some(title) = title {
        let _ = on_event.send(ChatStreamEvent::Title {
            run_id: run_id.to_owned(),
            title,
        });
    }
    let _ = on_event.send(match terminal_status {
        ChatTerminalStatus::Aborted => ChatStreamEvent::Aborted {
            run_id: run_id.to_owned(),
        },
        ChatTerminalStatus::Error | ChatTerminalStatus::StoreFailed => ChatStreamEvent::Error {
            failure_kind: on_event.failure_kind(),
            retry_after_seconds: on_event.retry_after_seconds(),
            run_id: run_id.to_owned(),
            message: FAILED_CHAT_CONTENT.into(),
            message_id: message_id.to_owned(),
            placeholder: !store_failed && content == FAILED_CHAT_CONTENT,
            final_text: content,
            steering_offsets: (!steering_offsets.is_empty()).then(|| steering_offsets.clone()),
            created_at: iso_time(created_at_ms).unwrap_or_default(),
            execution_model: Box::new(execution_model),
            agent_harness: Box::new(agent_harness),
            progress,
        },
    });
    Ok(RunStarted {
        run_id: run_id.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_and_emit_aborted_chat(
    store: &SqliteStore,
    on_event: &ChatEventSink,
    run_id: &str,
    thread_id: &str,
    message_id: &str,
    content: String,
    memory_trace: DurableMemoryTrace,
    memory_revision: Option<String>,
    execution_model: ExecutionModelLock,
    agent_harness: AgentHarnessSnapshot,
    progress: Option<ChatProgress>,
) -> Result<RunStarted, CommandError> {
    persist_and_emit_terminal_chat(
        store,
        on_event,
        run_id,
        thread_id,
        message_id,
        content,
        memory_trace,
        memory_revision,
        execution_model,
        agent_harness,
        progress,
        ChatTerminalStatus::Aborted,
        &BTreeMap::new(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_and_emit_failed_chat(
    store: &SqliteStore,
    on_event: &ChatEventSink,
    run_id: &str,
    thread_id: &str,
    message_id: &str,
    content: &str,
    memory_revision: Option<String>,
    execution_model: ExecutionModelLock,
    agent_harness: AgentHarnessSnapshot,
    progress: Option<ChatProgress>,
) -> Result<RunStarted, CommandError> {
    persist_and_emit_terminal_chat(
        store,
        on_event,
        run_id,
        thread_id,
        message_id,
        content.to_owned(),
        empty_memory_trace()?,
        memory_revision,
        execution_model,
        agent_harness,
        progress,
        ChatTerminalStatus::Error,
        &BTreeMap::new(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_or_emit_failed_chat(
    store: &SqliteStore,
    on_event: &ChatEventSink,
    run_id: &str,
    thread_id: &str,
    message_id: &str,
    content: &str,
    memory_revision: Option<String>,
    execution_model: ExecutionModelLock,
    agent_harness: AgentHarnessSnapshot,
    progress: Option<ChatProgress>,
) -> RunStarted {
    match persist_and_emit_failed_chat(
        store,
        on_event,
        run_id,
        thread_id,
        message_id,
        content,
        memory_revision,
        execution_model.clone(),
        agent_harness.clone(),
        progress.clone(),
    ) {
        Ok(run) => run,
        Err(_) => {
            on_event.set_failure_kind(ChatFailureKind::StoreFailed);
            // The user turn was already durable. Never surface internal store
            // details or leave the renderer waiting if terminal persistence
            // itself is unavailable.
            let _ = on_event.send(ChatStreamEvent::Error {
                failure_kind: on_event.failure_kind(),
                retry_after_seconds: on_event.retry_after_seconds(),
                run_id: run_id.to_owned(),
                message: FAILED_CHAT_CONTENT.into(),
                message_id: message_id.to_owned(),
                final_text: content.to_owned(),
                steering_offsets: None,
                placeholder: content == FAILED_CHAT_CONTENT,
                created_at: iso_time(now_ms()).unwrap_or_default(),
                execution_model: Box::new(execution_model),
                agent_harness: Box::new(agent_harness),
                progress,
            });
            RunStarted {
                run_id: run_id.to_owned(),
            }
        }
    }
}

/// Persists an early failure only if terminal completion wins the same
/// coordinator boundary as Stop. A launch/configuration error can arrive
/// while its await is in flight, after the user message is already durable.
/// In that race, a successful Stop must be represented as an aborted
/// assistant message rather than an Error that resurfaces after reload.
#[allow(clippy::too_many_arguments)]
pub(in crate::commands) fn persist_or_emit_failed_chat_with_stop_precedence(
    state: &AppState,
    on_event: &ChatEventSink,
    run_id: &str,
    thread_id: &str,
    message_id: &str,
    memory_revision: Option<String>,
    execution_model: ExecutionModelLock,
    agent_harness: AgentHarnessSnapshot,
    progress: Option<ChatProgress>,
) -> RunStarted {
    if matches!(state.claim_run_completion(run_id, RunKind::Chat), Ok(false)) {
        let Ok(memory_trace) = empty_memory_trace() else {
            let _ = on_event.send(ChatStreamEvent::Aborted {
                run_id: run_id.to_owned(),
            });
            return RunStarted {
                run_id: run_id.to_owned(),
            };
        };
        return match persist_and_emit_aborted_chat(
            state.store.as_ref(),
            on_event,
            run_id,
            thread_id,
            message_id,
            crate::domain::STOPPED_REPLY_CONTENT.into(),
            memory_trace,
            memory_revision,
            execution_model,
            agent_harness,
            progress,
        ) {
            Ok(run) => run,
            Err(_) => {
                let _ = on_event.send(ChatStreamEvent::Aborted {
                    run_id: run_id.to_owned(),
                });
                RunStarted {
                    run_id: run_id.to_owned(),
                }
            }
        };
    }
    persist_or_emit_failed_chat(
        state.store.as_ref(),
        on_event,
        run_id,
        thread_id,
        message_id,
        FAILED_CHAT_CONTENT,
        memory_revision,
        execution_model,
        agent_harness,
        progress,
    )
}

/// The assistant reply that every terminal outcome of one turn is recorded
/// under. Launch and finalize use it so each exit names the same reply.
pub(super) struct TerminalReply<'a> {
    pub state: &'a AppState,
    pub on_event: &'a ChatEventSink,
    pub run_id: &'a str,
    pub loupist_id: &'a str,
    pub thread_id: &'a str,
    pub message_id: &'a str,
    pub memory_revision: &'a Option<String>,
    pub harness: &'a AgentHarnessSnapshot,
}

impl TerminalReply<'_> {
    /// Keep the answer in the live view and try to record a failure for reopen.
    pub fn emit_unsaved_response(
        &self,
        content: String,
        execution_model: ExecutionModelLock,
        progress: Option<ChatProgress>,
        steering_offsets: &BTreeMap<String, u32>,
    ) {
        self.on_event.set_failure_kind(ChatFailureKind::StoreFailed);
        if crate::store::bounded_chat_save(|| {
            persist_and_emit_terminal_chat(
                self.state.store.as_ref(),
                self.on_event,
                self.run_id,
                self.thread_id,
                self.message_id,
                content.clone(),
                empty_memory_trace()?,
                self.memory_revision.clone(),
                execution_model.clone(),
                self.harness.clone(),
                progress.clone(),
                ChatTerminalStatus::StoreFailed,
                steering_offsets,
            )
        })
        .is_ok()
        {
            return;
        }
        let _ = self.on_event.send(ChatStreamEvent::Error {
            failure_kind: ChatFailureKind::StoreFailed,
            retry_after_seconds: None,
            run_id: self.run_id.to_owned(),
            message: FAILED_CHAT_CONTENT.into(),
            message_id: self.message_id.to_owned(),
            final_text: content,
            steering_offsets: (!steering_offsets.is_empty()).then(|| steering_offsets.clone()),
            placeholder: false,
            created_at: iso_time(now_ms()).unwrap_or_default(),
            execution_model: Box::new(execution_model),
            agent_harness: Box::new(self.harness.clone()),
            progress,
        });
    }

    /// Records a failed reply unless Stop claimed the run first.
    pub fn failed_with_stop_precedence(
        &self,
        execution_model: ExecutionModelLock,
        progress: Option<ChatProgress>,
    ) -> RunStarted {
        persist_or_emit_failed_chat_with_stop_precedence(
            self.state,
            self.on_event,
            self.run_id,
            self.thread_id,
            self.message_id,
            self.memory_revision.clone(),
            execution_model,
            self.harness.clone(),
            progress,
        )
    }

    /// Records a failed reply without consulting Stop.
    pub fn failed(
        &self,
        execution_model: ExecutionModelLock,
        progress: Option<ChatProgress>,
    ) -> RunStarted {
        self.failed_with_text(FAILED_CHAT_CONTENT, execution_model, progress)
    }

    pub fn failed_with_text(
        &self,
        content: &str,
        execution_model: ExecutionModelLock,
        progress: Option<ChatProgress>,
    ) -> RunStarted {
        persist_or_emit_failed_chat(
            self.state.store.as_ref(),
            self.on_event,
            self.run_id,
            self.thread_id,
            self.message_id,
            content,
            self.memory_revision.clone(),
            execution_model,
            self.harness.clone(),
            progress,
        )
    }
}
