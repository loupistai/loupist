//! One Chat turn, in phases: `setup` admits the run and appends the user
//! turn, `launch` starts the broker and Pi, `stream` runs the event loop and
//! `finalize` (with `completion`) settles Pi and records the terminal reply.
mod acp_launch;
mod acp_stream;
mod answer;
mod completion;
mod controls;
pub(crate) mod deep_research;
mod finalize;
mod launch;
mod model_gone;
pub(crate) mod pending_save;
mod pi_dispatch;
mod pi_launch;
mod progress;
mod save_scheduler;
pub(crate) mod saves;
pub(super) mod setup;
mod stream;
mod terminal;
mod watchdog;

#[cfg(test)]
pub(super) use controls::deliver_fixture_chat_control;
pub(crate) use controls::replay_chat_control;
use controls::{reject_queued_chat_controls, remap_steering_offsets};
pub(super) use pi_launch::*;
pub(crate) use saves::publish_message_update;
pub(super) use terminal::*;
use watchdog::*;

use progress::{
    emit_chat_progress_snapshot, finish_chat_progress, publish_progress, CommentaryCoalescer,
};

use std::{
    collections::BTreeMap,
    ops::ControlFlow,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use tauri::{ipc::Channel, State};

use crate::{
    agent_harness::{self, AgentHarnessSnapshot},
    app::{AppState, CommandError, CommandErrorCode},
    broker::{start_tool_broker, tool_broker_endpoint},
    chat::control::{
        chat_control_channel, AcceptedChatControl, ChatControlError, ChatControlReceiver,
        ChatControlRequest,
    },
    chat::execution_session::ChatExecutionSession,
    chat::progress::{ChatProgress, ChatProgressOperation, ChatProgressProjection},
    chat::turn::ChatTurnResources,
    domain::{
        memory_refs_digest, ChatMessage, ChatMessageStatus, ChatRole, MemoryAccess, MemoryPolicy,
        MemoryRefSnapshot, PiSessionCache, PiSessionCacheScope, MAX_MEMORY_REFS,
    },
    pi::execution::{
        configure_pi_session_and_read_entries, read_pi_entries, PiEntriesState, PiExecutionConfig,
        PiSessionFileRequirement, PiSessionState,
    },
    pi::response::{AssistantTurnCapture, AssistantTurnEnd},
    pi::{PiError, PiEvent, PiImageContent, PiLaunchConfig, PiProcess},
    providers::catalog::ExecutionModelLock,
    runs::coordinator::{RunKind, RunRegistration, RunTarget},
    runs::log::{ChatStartFailure, ChatStartPhase, UsageSurface},
};
use tokio::time::Instant;

use super::{
    attachments::{
        attachment_prompt, persist_chat_attachments, pi_chat_turn_prompt, prepare_chat_attachments,
        ColdChatBootstrap,
    },
    capture_chat_connector_authority, fallback_request_title, iso_time, map_internal, map_store,
    new_id, now_ms, require_text,
    tool_executor::{AppToolExecutor, ToolCapture},
    types::{
        memory_ref_dto, ChatControlModeDto, ChatControlReceiptDto, ChatControlRequestDto,
        ChatPerformanceDto, ChatRunPhase, ChatSendRequest, ChatSessionCacheStatusDto,
        ChatStreamEvent, ChatWatchRequest, ChatWatchSnapshot, InteractiveChatSendRequest,
        RunStarted,
    },
    MAX_CHAT_OUTPUT_BYTES, MAX_PROMPT_BYTES,
};

use crate::{
    domain::{ChatCostEstimate, ChatFailureKind},
    providers::status::{live_credential_kind, CredentialKind},
};

type ChatEventCallback = dyn Fn(ChatStreamEvent) -> Result<(), ()> + Send + Sync;
type ChatRunLogCapture =
    Arc<std::sync::Mutex<Option<(Arc<crate::store::SqliteStore>, crate::runs::log::RunLog)>>>;
type ChatBaselineCallback = dyn Fn(&crate::domain::ChatSession) + Send + Sync;
#[cfg(feature = "eval-harness")]
type EvalPiEventCallback = dyn Fn(&Value) + Send + Sync;
#[cfg(feature = "eval-harness")]
pub(in crate::commands) type EvalNativeReadCallback = dyn Fn(&str, Value) + Send + Sync;

#[derive(Clone)]
pub(crate) struct ChatEventSink {
    #[cfg(test)]
    pub(crate) provider_idle_timeout: Option<Duration>,
    #[cfg(feature = "eval-harness")]
    pub(crate) eval_pi_event: Option<Arc<EvalPiEventCallback>>,
    #[cfg(feature = "eval-harness")]
    pub(crate) eval_native_read: Option<Arc<EvalNativeReadCallback>>,
    pub(in crate::commands) price_setup_connect_failed: Option<Arc<std::sync::atomic::AtomicBool>>,
    send: Arc<ChatEventCallback>,
    checkpoint_plan: Option<Arc<PlanCheckpoint>>,
    baseline: Option<Arc<ChatBaselineCallback>>,
    evidence: Arc<std::sync::Mutex<Vec<crate::commands::types::ChatEvidenceViewDto>>>,
    tool_refusals: Arc<std::sync::Mutex<Vec<crate::domain::ChatToolRefusal>>>,
    schedules: Arc<std::sync::Mutex<Vec<crate::scheduled_tasks::types::ScheduleReceipt>>>,
    tool_trace: Arc<crate::broker::ToolTraceCapture>,
    failure_kind: Arc<std::sync::Mutex<ChatFailureKind>>,
    /// The stage and cause of the first failed step of the current Memory
    /// commit attempt, for a retry and for the skipped receipt.
    save_failure: Arc<
        std::sync::Mutex<
            Option<(
                crate::runs::log::CommitStage,
                crate::domain::MemorySaveSkipReason,
            )>,
        >,
    >,
    retry_after_seconds: Arc<std::sync::Mutex<Option<u32>>>,
    run_log: ChatRunLogCapture,
    assistant_usage: Arc<std::sync::Mutex<ChatModelUsage>>,
    /// Provider status (W17): each terminal outcome on the run's credential.
    provider_outcome: Option<Arc<ProviderOutcomeCallback>>,
    replaced_model: Arc<std::sync::Mutex<Option<String>>>,
    deep_research: Arc<std::sync::Mutex<Option<crate::domain::DeepResearchTurn>>>,
}

type PlanCheckpoint = dyn Fn(&str) -> Result<(), ()> + Send + Sync;

type ProviderOutcomeCallback =
    dyn Fn(&crate::providers::catalog::ExecutionModelLock, Option<ChatFailureKind>) + Send + Sync;

impl ChatEventSink {
    pub(crate) fn new(
        send: impl Fn(ChatStreamEvent) -> Result<(), ()> + Send + Sync + 'static,
    ) -> Self {
        Self {
            #[cfg(test)]
            provider_idle_timeout: None,
            #[cfg(feature = "eval-harness")]
            eval_pi_event: None,
            #[cfg(feature = "eval-harness")]
            eval_native_read: None,
            price_setup_connect_failed: None,
            send: Arc::new(send),
            baseline: None,
            checkpoint_plan: None,
            evidence: Arc::default(),
            schedules: Arc::default(),
            tool_refusals: Arc::default(),
            tool_trace: Arc::default(),
            failure_kind: Arc::default(),
            save_failure: Arc::default(),
            retry_after_seconds: Arc::default(),
            run_log: Arc::default(),
            assistant_usage: Arc::default(),
            provider_outcome: None,
            replaced_model: Arc::default(),
            deep_research: Arc::default(),
        }
    }

    pub(crate) fn with_provider_outcome(
        mut self,
        callback: impl Fn(&crate::providers::catalog::ExecutionModelLock, Option<ChatFailureKind>)
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.provider_outcome = Some(Arc::new(callback));
        self
    }

    pub(crate) fn with_baseline(
        mut self,
        callback: impl Fn(&crate::domain::ChatSession) + Send + Sync + 'static,
    ) -> Self {
        self.baseline = Some(Arc::new(callback));
        self
    }

    pub(crate) fn send(&self, event: ChatStreamEvent) -> Result<(), ()> {
        if let (Some(checkpoint), ChatStreamEvent::ProgressPatch { patch, .. }) =
            (&self.checkpoint_plan, &event)
        {
            if let Some(plan) = &patch.active_plan_path {
                checkpoint(plan)?;
            }
        }
        if let ChatStreamEvent::Schedule { receipt, .. } = &event {
            let mut receipts = self
                .schedules
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if let Some(previous) = receipts
                .iter_mut()
                .find(|previous| previous.id() == receipt.id())
            {
                let mut merged = receipt.clone();
                if let (
                    crate::scheduled_tasks::types::ScheduleReceipt::Task(prev),
                    crate::scheduled_tasks::types::ScheduleReceipt::Task(next),
                ) = (&*previous, &mut merged)
                {
                    // A read can carry forward the action that produced this revision.
                    if prev.revision == next.revision
                        && prev.action != crate::scheduled_tasks::types::ScheduleAction::Viewed
                        && next.action == crate::scheduled_tasks::types::ScheduleAction::Viewed
                    {
                        next.action = prev.action;
                    }
                }
                *previous = merged;
            } else if receipts.len() < crate::scheduled_tasks::types::MAX_TASKS_PER_LOUPIST {
                receipts.push(receipt.clone());
            }
        }
        if let ChatStreamEvent::Evidence { evidence, .. } = &event {
            let mut snapshot = self
                .evidence
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if let Some(prior) = snapshot
                .iter_mut()
                .find(|prior| prior.snapshot.id == evidence.snapshot.id)
            {
                *prior = evidence.as_ref().clone();
            } else if snapshot.len() < crate::domain::MAX_CHAT_EVIDENCE_REFS {
                snapshot.push(evidence.as_ref().clone());
            }
        }
        if let Some(outcome) = &self.provider_outcome {
            match &event {
                ChatStreamEvent::Completed {
                    execution_model, ..
                } => outcome(execution_model, None),
                ChatStreamEvent::Error {
                    execution_model,
                    failure_kind,
                    ..
                } => outcome(execution_model, Some(*failure_kind)),
                _ => {}
            }
        }
        {
            let mut pending = self.run_log.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((_, record)) = pending.as_mut() {
                match &event {
                    ChatStreamEvent::MemoryUpdate { result, .. } => record.memory(result),
                    ChatStreamEvent::Completed {
                        execution_model,
                        memory_save_skip,
                        ..
                    } => record.end_turn(crate::runs::log::TurnEnd::Completed {
                        model: Some(execution_model),
                        memory_save_skip: *memory_save_skip,
                    }),
                    ChatStreamEvent::Error { failure_kind, .. } => {
                        record.end_turn(crate::runs::log::TurnEnd::Failed(*failure_kind))
                    }
                    ChatStreamEvent::Aborted { .. } => {
                        record.end_turn(crate::runs::log::TurnEnd::Cancelled)
                    }
                    _ => {}
                }
            }
            if matches!(
                &event,
                ChatStreamEvent::Completed { .. }
                    | ChatStreamEvent::Error { .. }
                    | ChatStreamEvent::Aborted { .. }
            ) {
                if let Some((store, mut record)) = pending.take() {
                    self.assistant_usage
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .apply(&mut record);
                    record.refusals(&self.tool_refusals());
                    record.trace(&self.tool_trace.snapshot());
                    record.connector_keychain_statuses =
                        self.tool_trace.connector_keychain_statuses();
                    crate::store::bounded_chat_save(|| record.record(store.as_ref()));
                }
            }
        }
        #[cfg(feature = "eval-harness")]
        let terminal = match &event {
            ChatStreamEvent::Completed { message_id, .. } => {
                Some(serde_json::json!({"status":"completed","message_id":message_id}))
            }
            ChatStreamEvent::Error { failure_kind, .. } => {
                Some(serde_json::json!({"status":"failed","failure_kind":failure_kind}))
            }
            ChatStreamEvent::Aborted { .. } => Some(serde_json::json!({"status":"aborted"})),
            _ => None,
        };
        let result = (self.send)(event);
        #[cfg(feature = "eval-harness")]
        if let (Some(observe), Some(terminal)) = (&self.eval_pi_event, terminal) {
            observe(&serde_json::json!({"type":"eval_terminal","terminal":terminal}));
        }
        result
    }

    fn observe_assistant_usage(
        &self,
        observe: impl Fn(&mut AssistantTokenUsage),
    ) -> AssistantTokenUsage {
        let mut usage = self
            .assistant_usage
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ChatModelUsage {
            turn,
            provider,
            accounts,
        } = &mut *usage;
        observe(turn);
        if let Some(account) = provider
            .as_ref()
            .and_then(|provider| accounts.get_mut(provider))
        {
            observe(account);
        }
        *turn
    }

    fn set_usage_account(&self, provider: &str, credential_kind: CredentialKind) {
        let mut usage = self
            .assistant_usage
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        usage.turn.credential_kind = Some(credential_kind);
        usage.provider = Some(provider.into());
        usage
            .accounts
            .entry(provider.into())
            .or_default()
            .credential_kind = Some(credential_kind);
    }

    fn set_retry_after_seconds(&self, seconds: Option<u32>) {
        *self
            .retry_after_seconds
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = seconds;
    }

    /// The provider's bounded wait, only for an answer that failed as busy.
    fn retry_after_seconds(&self) -> Option<u32> {
        if self.failure_kind() != ChatFailureKind::RateLimited {
            return None;
        }
        *self
            .retry_after_seconds
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn set_failure_kind(&self, kind: ChatFailureKind) {
        *self
            .failure_kind
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = kind;
    }

    /// Keeps the first cause: a rollback reports the same failure again.
    fn note_save_failure(
        &self,
        stage: crate::runs::log::CommitStage,
        reason: crate::domain::MemorySaveSkipReason,
    ) {
        self.save_failure
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get_or_insert((stage, reason));
    }

    fn commit_failure(
        &self,
    ) -> Option<(
        crate::runs::log::CommitStage,
        crate::domain::MemorySaveSkipReason,
    )> {
        *self
            .save_failure
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn save_failure(&self) -> crate::domain::MemorySaveSkipReason {
        self.commit_failure().map_or(
            crate::domain::MemorySaveSkipReason::Failed,
            |(_, reason)| reason,
        )
    }

    /// A new commit attempt reports its own first failure.
    fn begin_commit_attempt(&self) {
        *self
            .save_failure
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
    }

    /// A save that landed after a retry: the run log keeps the first failure
    /// only when stages were left out, and notes how it saved.
    fn note_saved_after_retries(&self, retried: usize, left_out: usize) {
        if let Some((_, record)) = self
            .run_log
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_mut()
        {
            if left_out == 0 {
                record.memory_commit_failure = None;
            }
            record.notes.push(format!(
                "Memory saved after {retried} retries with {left_out} stages left out."
            ));
        }
    }

    fn failure_kind(&self) -> ChatFailureKind {
        *self
            .failure_kind
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn tool_refusals(&self) -> Vec<crate::domain::ChatToolRefusal> {
        self.tool_refusals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// The model this turn's one Auto retry replaced (W17.5).
    fn set_replaced_model(&self, name: &str) {
        *self
            .replaced_model
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(name.chars().take(80).collect());
    }

    fn replaced_model(&self) -> Option<String> {
        self.replaced_model
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    fn set_deep_research(&self, turn: crate::domain::DeepResearchTurn) {
        *self
            .deep_research
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(turn);
    }

    /// A deep research reply's stored `deep`, settled by the status it is written with.
    fn deep_research(
        &self,
        status: crate::domain::ChatMessageStatus,
    ) -> Option<crate::domain::ChatDeepResearch> {
        self.deep_research
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .map(|turn| turn.settle(status))
    }

    fn schedule_receipts(&self) -> Vec<crate::scheduled_tasks::types::ScheduleReceipt> {
        self.schedules
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    fn evidence_refs(&self) -> Vec<crate::domain::ChatEvidenceRef> {
        self.evidence
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .map(|item| item.snapshot.clone())
            .collect()
    }

    fn evidence_view(
        &self,
        snapshot: &crate::domain::ChatEvidenceRef,
    ) -> crate::commands::types::ChatEvidenceViewDto {
        self.evidence
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .find(|item| item.snapshot.id == snapshot.id)
            .cloned()
            .unwrap_or_else(|| snapshot.clone().into())
    }

    fn admitted(&self, chat: &crate::domain::ChatSession) {
        if let Some(callback) = &self.baseline {
            callback(chat);
        }
    }
}

impl From<Channel<ChatStreamEvent>> for ChatEventSink {
    fn from(channel: Channel<ChatStreamEvent>) -> Self {
        Self::new(move |event| channel.send(event).map_err(|_| ()))
    }
}

fn pi_event_stream_failure(error: tokio::sync::broadcast::error::RecvError) -> &'static str {
    match error {
        tokio::sync::broadcast::error::RecvError::Lagged(_) => {
            "Pi event stream fell behind and was stopped safely"
        }
        tokio::sync::broadcast::error::RecvError::Closed => "Pi event stream was interrupted",
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct AssistantTokenUsage {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    reasoning: Option<u64>,
    requests: u32,
    tokens_measured: bool,
    tokens_partial: bool,
    cost: crate::runs::log::PiCost,
    credential_kind: Option<CredentialKind>,
}

#[derive(Default)]
struct ChatModelUsage {
    turn: AssistantTokenUsage,
    provider: Option<String>,
    accounts: BTreeMap<String, AssistantTokenUsage>,
}

impl ChatModelUsage {
    fn apply(&self, log: &mut crate::runs::log::RunLog) {
        use crate::store::model_usage::{ModelUsageAccount, ModelUsageMeasures};

        self.turn.apply(log);
        let final_provider = log
            .model
            .as_deref()
            .and_then(|model| model.split_once('/'))
            .map(|(provider, _)| provider);
        let measured = self.accounts.iter().filter(|(_, usage)| usage.requests > 0);
        if measured
            .clone()
            .all(|(provider, _)| Some(provider.as_str()) == final_provider)
        {
            return;
        }
        log.account_usage = measured
            .map(|(provider, usage)| {
                let tokens = usage.token_totals();
                let cost = usage.cost_estimate();
                ModelUsageAccount {
                    provider: provider.clone(),
                    credential_kind: usage.credential_kind,
                    measures: ModelUsageMeasures {
                        requests: usage.model_requests().map(u64::from),
                        input: tokens.as_ref().map(|tokens| tokens.input),
                        cached_input: tokens.as_ref().map(|tokens| tokens.cached_input),
                        output: tokens.as_ref().map(|tokens| tokens.output),
                        tokens_partial: usage.tokens_partial,
                        reasoning: usage.reasoning,
                        cost_microusd: cost.map(|estimate| estimate.microusd),
                        cost_from_provider: cost.map(|estimate| estimate.from_provider),
                    },
                }
            })
            .collect();
    }
}

impl AssistantTokenUsage {
    fn observe_message_end(&mut self, payload: &Value) {
        let message = &payload["message"];
        if message["role"].as_str() == Some("assistant") {
            self.observe(&message["usage"]);
        }
    }

    fn observe_compaction_end(&mut self, payload: &Value) {
        if let Some(usage) = crate::runs::log::compaction_usage(payload) {
            self.observe(usage);
        }
    }

    fn observe(&mut self, usage: &Value) {
        self.requests = self.requests.saturating_add(1);
        let tokens = crate::runs::log::PiTokenCounts::read(usage, "output");
        self.tokens_partial |= tokens.total_input().is_none() || tokens.output.is_none();
        let counts = [
            tokens.input,
            tokens.output,
            tokens.cache_read,
            tokens.cache_write,
        ];
        let totals = [self.input, self.output, self.cache_read, self.cache_write];
        let sums = std::array::from_fn(|i| totals[i].checked_add(counts[i].unwrap_or_default()));
        match sums {
            [Some(input), Some(output), Some(cache_read), Some(cache_write)]
                if input
                    .checked_add(cache_read)
                    .and_then(|sum| sum.checked_add(cache_write))
                    .is_some() =>
            {
                [self.input, self.output, self.cache_read, self.cache_write] =
                    [input, output, cache_read, cache_write];
                self.tokens_measured |= counts.iter().any(Option::is_some);
            }
            _ => self.tokens_partial = true,
        }
        if let Some(reasoning) = usage["reasoning"].as_u64() {
            self.reasoning = Some(self.reasoning.unwrap_or(0).saturating_add(reasoning));
        }
        if self.key_account() {
            self.cost.observe(&usage["cost"]);
        }
    }

    fn model_requests(&self) -> Option<u32> {
        (self.requests > 0).then_some(self.requests)
    }

    fn cost_estimate(&self) -> Option<ChatCostEstimate> {
        if self.key_account() {
            self.cost.estimate(u64::from(self.requests))
        } else {
            None
        }
    }

    fn key_account(&self) -> bool {
        matches!(
            self.credential_kind,
            Some(CredentialKind::ApiKey | CredentialKind::Environment)
        )
    }

    fn token_totals(&self) -> Option<crate::runs::log::Usage> {
        self.tokens_measured.then_some(crate::runs::log::Usage {
            input: self.input + self.cache_write,
            cached_input: self.cache_read,
            output: self.output,
        })
    }

    fn apply(&self, log: &mut crate::runs::log::RunLog) {
        log.requests = self.model_requests().map(u64::from);
        log.usage = self.token_totals();
        log.tokens_partial = self.tokens_partial;
        log.cost_estimate = self.cost_estimate();
        log.credential_kind = self.credential_kind;
        log.reasoning = self.reasoning;
    }
}

fn elapsed_millis(started_at: Instant) -> u64 {
    u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn chat_steer(
    request: ChatControlRequestDto,
    state: State<'_, AppState>,
) -> Result<ChatControlReceiptDto, CommandError> {
    let loupist_id = require_text(&request.loupist_id, "Loupist", 512)?;
    let thread_id = require_text(&request.thread_id, "Chat thread", 512)?;
    if thread_id == crate::chat::home::home_thread_id(&loupist_id) {
        return Err(CommandError::invalid(
            "Send a follow-up message in Bot. Use a Research Session to guide a running reply.",
        ));
    }
    let prompt = require_text(&request.prompt, "prompt", MAX_PROMPT_BYTES)?;
    let run_id = validated_chat_run_id(&request.expected_run_id)?;
    let client_id = require_text(&request.client_id, "instruction ID", 256)?;
    let accepted = state
        .submit_chat_control(&loupist_id, &thread_id, &run_id, client_id, prompt.clone())
        .await?;
    chat_control_receipt(accepted, prompt)
}

fn chat_control_receipt(
    accepted: AcceptedChatControl,
    prompt: String,
) -> Result<ChatControlReceiptDto, CommandError> {
    Ok(ChatControlReceiptDto {
        message_id: accepted.message_id,
        prompt,
        created_at: iso_time(accepted.created_at_ms)?,
        mode: ChatControlModeDto::Steer,
        steering: accepted.steering,
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn chat_send(
    request: InteractiveChatSendRequest,
    on_event: Channel<ChatStreamEvent>,
    state: State<'_, AppState>,
) -> Result<RunStarted, CommandError> {
    send_chat(request, ChatEventSink::from(on_event), state.inner(), None).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn chat_watch(
    request: ChatWatchRequest,
    on_event: Channel<ChatStreamEvent>,
    state: State<'_, AppState>,
) -> Result<Option<ChatWatchSnapshot>, CommandError> {
    validate_watch_request(&request)?;
    state.ensure_loupist_available(&request.loupist_id)?;
    state
        .live_handoffs
        .attach(request, move |event| on_event.send(event).map_err(|_| ()))
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub fn chat_unwatch(
    request: ChatWatchRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    validate_watch_request(&request)?;
    state.live_handoffs.detach(&request);
    Ok(())
}

fn validate_watch_request(request: &ChatWatchRequest) -> Result<(), CommandError> {
    require_text(&request.loupist_id, "Loupist", 512)?;
    require_text(&request.thread_id, "Chat thread", 512)?;
    require_text(&request.subscription_id, "Chat watch subscription", 128)?;
    Ok(())
}

/// A registered Chat owns both its cancellation identity and model capacity.
/// Scheduled claims obtain this while their SQLite transaction is still open,
/// so a busy target rolls back the occurrence instead of consuming it.
pub(crate) struct ChatAdmission {
    memo_on_early_exit: ClearWorldMemoOnEarlyExit,
    run_id: String,
    loupist_id: String,
    thread_id: String,
    registration: RunRegistration,
    controls: ChatControlReceiver,
    pub(crate) bot_inbox: Option<Arc<crate::chat::bot_inbox::Claim>>,
    pub(crate) untrusted_text: bool,
    /// The scheduled run this turn is; its request is then the task's, not the user's.
    pub(crate) scheduled: Option<crate::domain::ScheduledTurn>,
    /// A fixture run's recorded start is historical. Its budget still ticks
    /// from the scheduler's actual admission.
    #[cfg(feature = "eval-harness")]
    pub(crate) eval_scheduled_admitted: Option<tokio::time::Instant>,
    /// For a custom scheduled run, how its task's last finished run ended.
    pub(crate) previous_run: Option<crate::scheduled_tasks::types::PreviousRun>,
    pub(crate) trigger: Option<crate::commands::triggers::TriggerContext>,
    pub(crate) scheduled_followed_ids: Option<Vec<String>>,
    pub(crate) price_setup: bool,
    pub(crate) handoff: Option<crate::chat::handoff::HandoffAdmission>,
}

/// Setup and launch can end before the streaming turn owns finalization.
struct ClearWorldMemoOnEarlyExit(bool);

impl ClearWorldMemoOnEarlyExit {
    fn launched(mut self) {
        self.0 = false;
    }
}

impl Drop for ClearWorldMemoOnEarlyExit {
    fn drop(&mut self) {
        if self.0 {
            crate::knowledge::world_store::clear_memo();
        }
    }
}

impl ChatAdmission {
    pub(crate) fn cancellation(&self) -> tokio::sync::watch::Receiver<bool> {
        self.registration.cancel.clone()
    }

    pub(crate) fn new(
        state: &AppState,
        run_id: &str,
        loupist_id: &str,
        thread_id: &str,
    ) -> Result<Self, CommandError> {
        Self::register(state, run_id, loupist_id, thread_id, false)
    }

    pub(crate) fn new_background(
        state: &AppState,
        run_id: &str,
        loupist_id: &str,
        thread_id: &str,
    ) -> Result<Self, CommandError> {
        Self::register(state, run_id, loupist_id, thread_id, true)
    }

    fn register(
        state: &AppState,
        run_id: &str,
        loupist_id: &str,
        thread_id: &str,
        background: bool,
    ) -> Result<Self, CommandError> {
        let run_id = validated_chat_run_id(run_id)?;
        require_text(loupist_id, "Loupist", 512)?;
        require_text(thread_id, "Chat thread", 512)?;
        let (control, controls) = chat_control_channel();
        let registration = state.register_chat_workload(
            run_id.clone(),
            loupist_id.to_owned(),
            thread_id.to_owned(),
            control,
            background,
        )?;
        Ok(Self {
            memo_on_early_exit: ClearWorldMemoOnEarlyExit(true),
            run_id,
            loupist_id: loupist_id.to_owned(),
            thread_id: thread_id.to_owned(),
            registration,
            controls,
            bot_inbox: None,
            untrusted_text: false,
            scheduled: None,
            #[cfg(feature = "eval-harness")]
            eval_scheduled_admitted: None,
            previous_run: None,
            trigger: None,
            scheduled_followed_ids: None,
            price_setup: false,
            handoff: None,
        })
    }
}

#[derive(Debug)]
struct ChatStartError {
    phase: ChatStartPhase,
    error: CommandError,
}

impl ChatStartError {
    fn user_error(self) -> CommandError {
        use CommandErrorCode::*;
        let mut error = self.error;
        let message = match (self.phase, &error.code) {
            (_, InvalidConfiguration | ConfigurationUnavailable) => {
                "Correct the configuration file in Loupist settings → Chat defaults before sending."
            }
            (ChatStartPhase::Model, InvalidRequest) => {
                "Choose an available model in Chat or Loupist settings → Chat defaults."
            }
            (_, Internal | Io | PrivateStorage | Unlisted(_)) => "Could not start the response. Try again; if it keeps happening, quit Loupist and open it again.",
            _ => return error,
        };
        error.message = message.into();
        error.detail = None;
        error
    }
}

/// One execution path for interactive and scheduled Chat turns. The sink owns
/// presentation delivery; admission, persistence and tool authority stay here.
pub(crate) async fn send_chat(
    request: impl Into<InteractiveChatSendRequest>,
    mut on_event: ChatEventSink,
    state: &AppState,
    admission: Option<ChatAdmission>,
) -> Result<RunStarted, CommandError> {
    let request = request.into();
    let turn = &request.turn;
    let from_inbox = admission
        .as_ref()
        .is_some_and(|admission| admission.bot_inbox.is_some());
    if turn.thread_id == crate::chat::home::home_thread_id(&turn.loupist_id)
        && (admission.is_none() || from_inbox)
    {
        let publish = on_event.send.clone();
        let state = state.clone();
        let owner = turn.loupist_id.clone();
        let run_id = turn.run_id.clone();
        on_event.send = Arc::new(move |event| {
            crate::chat::bot_inbox::terminal(&state, &owner, &run_id, from_inbox, &event);
            publish(event)
        });
    }
    let on_event = on_event.with_provider_outcome({
        let state = state.clone();
        move |model, failure| crate::providers::status::record_chat_outcome(&state, model, failure)
    });
    // Sources this turn saves reach the Map before an older backlog.
    state
        .graph
        .note_attention(&turn.loupist_id, &turn.thread_id);
    let mut record =
        crate::runs::log::RunLog::new("chat", &turn.loupist_id, &turn.run_id, now_ms());
    record.chat_id = Some(turn.thread_id.clone());
    let (surface, task_id) = chat_usage_surface(
        admission
            .as_ref()
            .and_then(|admission| admission.scheduled.as_ref()),
        admission
            .as_ref()
            .is_some_and(|admission| admission.handoff.is_some()),
        &turn.loupist_id,
        &turn.thread_id,
    );
    record.surface = Some(surface);
    record.task_id = task_id;
    *on_event.run_log.lock().unwrap_or_else(|e| e.into_inner()) =
        Some((state.store.clone(), record));
    Box::pin(send_chat_inner(request, on_event.clone(), state, admission))
        .await
        .map_err(|failure| {
            if let Some((store, mut record)) = on_event
                .run_log
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                record.finish(
                    "failed",
                    Some(&crate::runs::log::enum_name(&classify_turn_failure(
                        &failure.error,
                        ChatFailureKind::Other,
                    ))),
                );
                record.chat_start_failure =
                    Some(ChatStartFailure::new(failure.phase, &failure.error.code));
                record.record(store.as_ref());
            }
            failure.user_error()
        })
}

fn chat_usage_surface(
    scheduled: Option<&crate::domain::ScheduledTurn>,
    handoff: bool,
    loupist_id: &str,
    thread_id: &str,
) -> (UsageSurface, Option<String>) {
    if let Some(turn) = scheduled {
        let surface = match turn.task_kind {
            crate::scheduled_tasks::types::TaskKind::Learning => UsageSurface::Learning,
            _ => UsageSurface::Scheduled,
        };
        (surface, Some(turn.task_id.clone()))
    } else if handoff {
        (UsageSurface::Handoff, None)
    } else if thread_id == crate::chat::home::home_thread_id(loupist_id) {
        (UsageSurface::Bot, None)
    } else {
        (UsageSurface::Research, None)
    }
}

/// Runs one Chat turn through its phases. Setup and launch run inline, so a
/// failure there settles before this command returns; stream and finalize run
/// on a spawned task that owns the live turn until its reply is terminal.
async fn send_chat_inner(
    request: InteractiveChatSendRequest,
    on_event: ChatEventSink,
    state: &AppState,
    admission: Option<ChatAdmission>,
) -> Result<RunStarted, ChatStartError> {
    crate::app::off_main_thread(state, crate::marketplace::reconcile_credential_presence)
        .await
        .map_err(|error| ChatStartError {
            phase: ChatStartPhase::CredentialPresence,
            error,
        })?;
    let funding = request
        .turn
        .plan_provider
        .as_deref()
        .map(|provider| {
            if provider != "openai"
                || crate::providers::unknown::profile_provider(&request.turn.model_profile_id)
                    != provider
            {
                return Err(CommandError::invalid(
                    "subscription does not match the selected model",
                ));
            }
            let lease = state.provider_support.pin_chatgpt_funding()?;
            if crate::providers::catalog::saved_credential_kind(
                &state.pi_agent_data_dir()?,
                provider,
            )?
            .as_deref()
                != Some("oauth")
            {
                return Err(CommandError::new(
                    "provider_unavailable",
                    "Reconnect the selected ChatGPT subscription or choose another account.",
                ));
            }
            Ok(lease)
        })
        .transpose()
        .map_err(|error| ChatStartError {
            phase: ChatStartPhase::Model,
            error,
        })?;
    let admitted = match Box::pin(setup::admit_chat_turn_async(
        request, on_event, state, admission,
    ))
    .await?
    {
        ControlFlow::Continue(admitted) => admitted,
        ControlFlow::Break(settled) => return Ok(settled),
    };
    let provider = admitted.configured_model.provider.clone();
    let credential_kind = if funding.is_some() {
        CredentialKind::Plan
    } else {
        live_credential_kind(state, &provider)
    };
    let mut launched = match Box::pin(launch::launch_chat_turn(*admitted, state))
        .await
        .map_err(|error| ChatStartError {
            phase: ChatStartPhase::Launch,
            error,
        })? {
        ControlFlow::Continue(launched) => Box::new(launched),
        ControlFlow::Break(settled) => return Ok(settled),
    };
    let run_id = launched.run_id.clone();
    launched
        .on_event
        .set_usage_account(&provider, credential_kind);
    tauri::async_runtime::spawn(async move {
        let _funding = funding;
        let mut streamed = Box::pin(stream::stream_chat_turn(&mut launched)).await;
        if model_gone::retryable(&launched, &streamed) {
            launched =
                match Box::pin(model_gone::relaunch_on_auto(*launched, credential_kind)).await {
                    model_gone::Relaunch::Retried(mut relaunched) => {
                        // The renderer's progress continues in sequence.
                        relaunched.carried_progress = Some(streamed.progress);
                        if relaunched.execution_model.provider != provider {
                            let kind = live_credential_kind(
                                &relaunched.app_state,
                                &relaunched.execution_model.provider,
                            );
                            relaunched
                                .on_event
                                .set_usage_account(&relaunched.execution_model.provider, kind);
                        }
                        streamed = Box::pin(stream::stream_chat_turn(&mut relaunched)).await;
                        relaunched
                    }
                    model_gone::Relaunch::Unchanged(unchanged) => unchanged,
                    model_gone::Relaunch::Settled => return,
                };
        }
        let surface = launched.capture.surface.clone();
        let (state, loupist_id) = (launched.app_state.clone(), launched.loupist_id.clone());
        Box::pin(finalize::finalize_chat_turn(*launched, streamed)).await;
        if let Some(surface) = surface {
            surface.after_turn(&state, &loupist_id);
        }
    });
    Ok(RunStarted { run_id })
}

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(super) use tests::commit_wide_evidence_reply;
#[cfg(test)]
mod usage_tests;

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ChatRetryRequest {
    loupist_id: String,
    thread_id: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatRetryReceipt {
    prompt: String,
    /// The as-of date the request was sent with; Retry repeats it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    as_of: Option<String>,
}

/// Legacy direct retry. Interactive Chat queues the expected exchange on
/// `chat_send` so its new request commits with the removal. This command
/// preserves steers and workspace files and clears the derived Pi cache.
#[tauri::command(async, rename_all = "snake_case")]
pub fn chat_retry_last(
    request: ChatRetryRequest,
    state: State<'_, AppState>,
) -> Result<ChatRetryReceipt, CommandError> {
    require_text(&request.loupist_id, "Loupist", 512)?;
    require_text(&request.thread_id, "Chat thread", 512)?;
    state.ensure_loupist_available(&request.loupist_id)?;
    // Hold the thread until the transcript is replaced. A busy check that
    // releases the lock first lets a new run start before the deletion lands.
    let _mutation = state.register_run(
        new_id("chat-mutation"),
        request.loupist_id.clone(),
        RunKind::ChatMutation,
        RunTarget::ChatThread(request.thread_id.clone()),
    )?;
    let chat = state
        .store
        .get_chat(&request.thread_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("chat thread"))?;
    if chat.loupist_id != request.loupist_id {
        return Err(CommandError::conflict(
            "chat thread does not belong to the selected Loupist",
        ));
    }
    let (prompt, next) = crate::domain::prepare_chat_retry(&chat, now_ms()).map_err(|error| {
        CommandError::invalid(match error {
            crate::domain::DomainError::Invalid(message) => message,
        })
    })?;
    saves::ensure_saves_kept(&state, &request.loupist_id, &request.thread_id, Some(&next))?;
    let as_of = chat
        .messages
        .iter()
        .rev()
        .find(|message| message.role == ChatRole::User && !message.steer)
        .and_then(|message| message.as_of.clone());
    state.store.replace_chat(&chat, &next).map_err(map_store)?;
    Ok(ChatRetryReceipt { prompt, as_of })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn chat_abort(run_id: String, state: State<'_, AppState>) -> Result<(), CommandError> {
    validated_chat_run_id(&run_id)?;
    if let Some(owner) = state.run_coordinator.active_home_owner(&run_id)? {
        crate::chat::bot_inbox::pause_for_stop(&state, &owner, &run_id)?;
    }
    state.cancel_run(&run_id, RunKind::Chat).await
}

fn validated_chat_run_id(value: &str) -> Result<String, CommandError> {
    crate::runs::id::validate_run_id(value, "Chat")
}

/// Classify only host-owned diagnostics; the persisted value is an enum allowlist.
fn classify_turn_failure(error: &CommandError, fallback: ChatFailureKind) -> ChatFailureKind {
    if matches!(error.code.as_str(), "conflict" | "memory_busy") {
        return ChatFailureKind::CancelledByConflict;
    }
    // Store/Memory boundaries classify their own errors without interpreting private details.
    if matches!(
        fallback,
        ChatFailureKind::StoreFailed | ChatFailureKind::MemoryCommitFailed
    ) {
        return fallback;
    }
    match error.message.as_str() {
        "Pi settled without an assistant message"
        | "Pi settled without authoritative assistant text"
        | "Pi settled with an incomplete tool request" => ChatFailureKind::EmptyReply,
        crate::pi::provider_failure::RATE_LIMITED => ChatFailureKind::RateLimited,
        crate::pi::provider_failure::NEEDS_RECONNECT => ChatFailureKind::NeedsReconnect,
        crate::pi::provider_failure::PLAN_LIMIT => ChatFailureKind::PlanLimit,
        crate::pi::provider_failure::PLAN_NOT_ELIGIBLE => ChatFailureKind::PlanNotEligible,
        crate::pi::provider_failure::OUT_OF_CREDIT => ChatFailureKind::OutOfCredit,
        crate::pi::provider_failure::MODEL_GONE => ChatFailureKind::ModelGone,
        crate::pi::provider_failure::NETWORK => ChatFailureKind::Offline,
        crate::pi::provider_failure::UNAVAILABLE => ChatFailureKind::ProviderUnavailable,
        crate::pi::provider_failure::CONTEXT_TOO_LONG => ChatFailureKind::ContextTooLong,
        crate::pi::provider_failure::OTHER | "Pi rejected the prompt" => {
            ChatFailureKind::ProviderError
        }
        crate::pi::response::LENGTH_LIMIT
        | acp_stream::TOKEN_LIMIT
        | "Pi assistant message exceeded its output limit" => ChatFailureKind::OutputLimit,
        reason if reason.starts_with("Pi stopped before the turn settled") => {
            ChatFailureKind::PiExited
        }
        crate::pi::provider_failure::TIMEOUT
        | "Pi did not emit provider body progress"
        | "Pi did not finish pre-body compaction"
        | "Pi stopped responding while waiting for the model"
        | CHAT_TOOL_SILENCE_FAILURE
        | CHAT_COMPACTION_TIMEOUT_FAILURE
        | "Pi session initialization timed out"
        | "Pi RPC write timed out" => ChatFailureKind::ProviderTimeout,
        reason
            if reason.starts_with("Pi runtime directory is missing")
                || reason.starts_with("Pi I/O failed")
                || reason == "Pi stopped during session initialization" =>
        {
            ChatFailureKind::PiExited
        }
        reason if reason.starts_with("Pi ") => ChatFailureKind::ProtocolError,
        _ => fallback,
    }
}
