//! Stream phase for Google Antigravity ACP turns: multiplexes ACP updates,
//! Stop cancellation, approval/question cards, evidence/entity links,
//! commentary flushing, and watchdogs until the turn settles.

use super::answer::AnswerStream;
use super::launch::CardReceiver;
use super::progress::{emit_chat_phase, publish_progress};
use super::stream::{asset_names, upsert_card, StreamedChatTurn};
use super::*;
use crate::chat::activity::ActivityRecorder;
use crate::commands::provider_runtimes::{
    acp::{AccountError, AcpEvent, AcpMessage, AcpPromptBlock, AcpStopReason},
    google::Client,
};
use crate::mcp_bridge::{
    adapter::{push_host_note, HostNoteQueue},
    McpToolEvent,
};
use crate::pi::response::AssistantTurnCapture;

pub(super) const TOKEN_LIMIT: &str = "The response reached its token limit.";

#[derive(Debug)]
pub(crate) struct AcpBudgetTracker<'a> {
    budget: Option<&'a crate::runs::budget::TurnBudget>,
    host_notes: Option<&'a HostNoteQueue>,
    active_calls: std::collections::BTreeSet<String>,
    rounds: u32,
    tool_batches: u32,
    result_since_batch: bool,
    request_ids: std::collections::BTreeSet<String>,
}

impl<'a> AcpBudgetTracker<'a> {
    pub(crate) fn new(
        budget: Option<&'a crate::runs::budget::TurnBudget>,
        host_notes: Option<&'a HostNoteQueue>,
    ) -> Self {
        Self {
            budget,
            host_notes,
            active_calls: std::collections::BTreeSet::new(),
            rounds: 0,
            tool_batches: 0,
            result_since_batch: false,
            request_ids: Default::default(),
        }
    }

    pub(crate) fn rounds(&self) -> u32 {
        self.rounds
    }

    fn push_scheduled_soft_note_if_due(&self) {
        let Some(budget) = self.budget else {
            return;
        };
        if budget.take_scheduled_soft_note() {
            if let Some(notes) = self.host_notes {
                push_host_note(notes, crate::runs::budget::scheduled_soft_limit_note());
            }
        }
    }

    pub(crate) fn observe_tool_start(&mut self, call_id: &str, now: Instant) {
        let was_empty = self.active_calls.is_empty();
        if !self.active_calls.insert(call_id.to_owned()) {
            return;
        }
        if was_empty || self.result_since_batch {
            self.result_since_batch = false;
            self.tool_batches = self.tool_batches.saturating_add(1);
            self.rounds = self.rounds.max(self.tool_batches);
        }
        if let Some(budget) = self.budget {
            budget.observe(self.rounds, now, std::iter::once(call_id));
            self.push_scheduled_soft_note_if_due();
        }
    }

    pub(crate) fn observe_tool_finish(&mut self, call_id: &str) {
        self.result_since_batch |= self.active_calls.remove(call_id);
    }

    pub(crate) fn observe_usage_round(&mut self, request_id: Option<String>, now: Instant) {
        if let Some(id) = request_id {
            self.request_ids.insert(id);
        }
        self.rounds = self.rounds.max(1).max(self.request_ids.len() as u32);
        if let Some(budget) = self.budget {
            budget.observe(self.rounds, now, std::iter::empty());
            self.push_scheduled_soft_note_if_due();
        }
    }
}

pub(super) struct AcpStreamTurn<'a> {
    pub progress_started_at_ms: i64,
    pub provider_wait_started_at: Instant,
    pub provider_idle_timeout: Duration,
    pub result_links: &'a mut std::sync::mpsc::Receiver<(String, String)>,
    pub on_event: &'a ChatEventSink,
    pub run_id: &'a str,
    pub entity_links: &'a mut std::sync::mpsc::Receiver<(String, Vec<String>)>,
    pub card_rx: &'a mut CardReceiver,
    pub cancel: &'a mut tokio::sync::watch::Receiver<bool>,
    pub client: &'a mut Client,
    pub tool_events: &'a mut tokio::sync::mpsc::Receiver<McpToolEvent>,
    pub host_notes: &'a HostNoteQueue,
    pub prompt_blocks: &'a [AcpPromptBlock],
    pub chat_controls: &'a mut ChatControlReceiver,
    pub activity_recorder: &'a mut ActivityRecorder,
    pub capture: &'a ToolCapture,
    pub app_state: &'a AppState,
    pub loupist_id: &'a str,
    pub thread_id: &'a str,
    pub chat_started_at: Instant,
    pub setup_ms: u64,
    pub carried_progress: &'a mut Option<ChatProgressProjection>,
    pub continue_plan_path: &'a Option<String>,
}

pub(super) async fn stream_acp_turn(turn: AcpStreamTurn<'_>) -> StreamedChatTurn {
    let AcpStreamTurn {
        progress_started_at_ms,
        provider_wait_started_at,
        provider_idle_timeout,
        result_links,
        on_event,
        run_id: task_run_id,
        entity_links,
        card_rx,
        cancel,
        client,
        prompt_blocks,
        tool_events,
        host_notes,
        chat_controls,
        activity_recorder,
        capture,
        app_state,
        loupist_id: profile_id,
        thread_id,
        chat_started_at,
        setup_ms,
        carried_progress,
        continue_plan_path,
    } = turn;

    let mut content = String::new();
    let mut assistant_message_open = false;
    let mut current_message_text = String::new();
    let mut pending_tool_calls = std::collections::BTreeSet::new();
    let mut deferred_results = Vec::new();
    let mut deferred_entities = Vec::new();
    let mut successful_tool_calls = 0usize;
    let mut assistant_capture = AssistantTurnCapture::default();
    let mut completed = false;
    let mut aborted = false;
    let mut terminal_completion_claimed = false;
    let mut failure: Option<String> = None;
    let mut controls_open = true;
    let mut first_text_ms: Option<u64> = None;
    let mut answer_text_ms: Option<u64> = None;
    let mut generation_ms: Option<u64> = None;
    let mut token_usage = AssistantTokenUsage {
        credential_kind: Some(crate::providers::status::CredentialKind::Plan),
        ..Default::default()
    };

    let budget = crate::runs::budget::for_chat(profile_id, thread_id);
    let mut budget_changes = budget.as_ref().map(|budget| budget.subscribe_changes());
    let mut budget_tracker = AcpBudgetTracker::new(budget.as_deref(), Some(host_notes));
    let budget_timer = tokio::time::sleep_until(budget.as_ref().map_or_else(
        || Instant::now() + std::time::Duration::from_secs(24 * 60 * 60),
        |budget| budget.deadline(),
    ));
    tokio::pin!(budget_timer);
    if let Some(turn_budget) = budget.as_ref().and_then(|budget| budget.turn_budget()) {
        let _ = on_event.send(ChatStreamEvent::TurnBudget {
            run_id: task_run_id.to_owned(),
            budget: turn_budget,
        });
    }

    let mut progress = carried_progress.take().unwrap_or_else(|| {
        let mut progress = ChatProgressProjection::new(progress_started_at_ms)
            .with_active_plan(continue_plan_path.clone());
        progress.set_asset_names(asset_names(app_state, profile_id));
        progress
    });
    let mut cards_open = true;
    let mut provider_wait_watchdog =
        ProviderWaitWatchdog::new(provider_wait_started_at, provider_idle_timeout);
    let provider_wait_timer = tokio::time::sleep_until(provider_wait_watchdog.deadline());
    tokio::pin!(provider_wait_timer);
    let mut announced_phase: Option<ChatRunPhase> = None;
    let mut commentary = CommentaryCoalescer::new();
    let commentary_flush = tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60));
    tokio::pin!(commentary_flush);

    if *cancel.borrow() {
        let _ = client.cancel_session().await;
        return StreamedChatTurn {
            content,
            has_interrupted_draft: assistant_capture.has_interrupted_draft(),
            completed: false,
            aborted: true,
            terminal_completion_claimed: false,
            failure: None,
            instructions: Vec::new(),
            first_text_ms,
            answer_text_ms,
            generation_ms,
            token_usage,
            progress,
            commentary,
            envelope_compacted: false,
        };
    }

    let mut wrap_up_prompt = None;
    let mut prompt_id = match client.send_prompt_blocks(prompt_blocks).await {
        Ok(id) => id,
        Err(error) => {
            on_event.set_retry_after_seconds(
                AccountError::from_io(&error).and_then(|account| account.1),
            );
            failure = Some(map_acp_error(error));
            return StreamedChatTurn {
                content,
                has_interrupted_draft: false,
                completed: false,
                aborted: false,
                terminal_completion_claimed: false,
                failure,
                instructions: Vec::new(),
                first_text_ms,
                answer_text_ms,
                generation_ms,
                token_usage,
                progress,
                commentary,
                envelope_compacted: false,
            };
        }
    };

    loop {
        if let Some(budget) = budget.as_ref() {
            let now = Instant::now();
            let step = budget.step(now, *cancel.borrow(), || {
                assistant_capture.finish_settled().is_err()
            });
            if step.soft_note && !step.note && !step.cancel {
                let remaining = budget.soft_remaining_minutes(now);
                push_host_note(
                    host_notes,
                    crate::runs::budget::soft_time_limit_note(remaining),
                );
            }
            if step.note && !step.cancel {
                // ACP accepts a new prompt after the active prompt has settled.
                // Cancel its generation, retaining the session and research context.
                wrap_up_prompt = Some(AcpPromptBlock::Text(crate::runs::budget::time_limit_note()));
                if let Err(error) = client.cancel_session().await {
                    failure = Some(map_acp_error(error));
                    break;
                }
            }
            if step.cancel {
                let _ = app_state
                    .cancel_run(task_run_id, crate::runs::coordinator::RunKind::Chat)
                    .await;
                aborted = true;
                let _ = client.cancel_session().await;
                break;
            }
            budget_timer.as_mut().reset(budget.deadline());
        }

        deferred_results.extend(result_links.try_iter());
        deferred_results.retain(|(call_id, evidence_id)| {
            if !progress.has_tool(call_id) {
                return true;
            }
            progress.attach_result(call_id, evidence_id);
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
            false
        });
        deferred_entities.extend(entity_links.try_iter());
        deferred_entities.retain(|(call_id, ids)| {
            if !progress.has_tool(call_id) {
                return true;
            }
            progress.attach_entities(call_id, ids);
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
            false
        });
        while let Ok((call_id, card)) = card_rx.try_recv() {
            upsert_card(&mut progress, call_id.as_deref(), card);
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
        }

        if commentary.is_due(Instant::now()) {
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
            continue;
        }

        if provider_wait_watchdog.select_mode(Instant::now(), 0)
            == FirstProviderBodyWatchdogSelectMode::Timeout
        {
            if *cancel.borrow() || cancel.has_changed().is_err() {
                aborted = true;
                let _ = client.cancel_session().await;
            } else {
                failure = Some(provider_wait_watchdog.timeout_failure().into());
            }
            break;
        }

        tokio::select! {
            _ = &mut commentary_flush, if commentary.is_pending() => {
                publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
            }
            _ = &mut provider_wait_timer => {
                failure = Some(provider_wait_watchdog.timeout_failure().into());
                break;
            }
            _ = &mut budget_timer, if budget.is_some() && !*cancel.borrow() => {}
            changed = async {
                match &mut budget_changes {
                    Some(changes) => changes.changed().await,
                    None => std::future::pending().await,
                }
            }, if budget_changes.is_some() => {
                if changed.is_err() {
                    budget_changes = None;
                } else if let Some(budget) = budget.as_ref() {
                    if let Some(turn_budget) = budget.turn_budget() {
                        let _ = on_event.send(ChatStreamEvent::TurnBudget {
                            run_id: task_run_id.to_owned(),
                            budget: turn_budget,
                        });
                    }
                    budget_timer.as_mut().reset(budget.deadline());
                }
            }
            changed = cancel.changed() => {
                if changed.is_err() || *cancel.borrow() {
                    aborted = true;
                    let _ = client.cancel_session().await;
                    break;
                }
            }
            control = chat_controls.recv(), if controls_open => {
                match control {
                    Some(control) => {
                        control.complete(Err(ChatControlError::Rejected(
                            "Mid-turn steering is not available on Google Antigravity yet".into(),
                        )));
                    }
                    None => controls_open = false,
                }
            }
            card = card_rx.recv(), if cards_open => match card {
                Some((call_id, card)) => {
                    upsert_card(&mut progress, call_id.as_deref(), card);
                    publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
                }
                None => cards_open = false,
            },
            msg = async {
                tokio::select! {
                    biased;
                    Some(tool) = tool_events.recv() => Ok(AcpMessage::Event(AcpEvent::Tool(tool))),
                    msg = client.read_next_prompt_message(prompt_id) => msg,
                }
            } => {
                let now = Instant::now();
                let synthetic = match &msg {
                    Ok(AcpMessage::Event(AcpEvent::TextDelta(_)))
                    | Ok(AcpMessage::Event(AcpEvent::ThoughtDelta)) => Ok(PiEvent::Rpc {
                        payload: serde_json::json!({
                            "type": "message_update",
                            "assistantMessageEvent": { "type": "text_delta" }
                        }),
                    }),
                    Ok(AcpMessage::Event(AcpEvent::Tool(McpToolEvent::Started { call_id: tool_call_id, .. }))) => {
                        Ok(PiEvent::Rpc {
                            payload: serde_json::json!({
                                "type": "tool_execution_start",
                                "toolCallId": tool_call_id
                            }),
                        })
                    }
                    Ok(AcpMessage::Event(AcpEvent::Tool(McpToolEvent::Finished { call_id: tool_call_id, .. }))) => {
                        Ok(PiEvent::Rpc {
                            payload: serde_json::json!({
                                "type": "tool_execution_end",
                                "toolCallId": tool_call_id
                            }),
                        })
                    }
                    Ok(AcpMessage::Event(AcpEvent::UsageUpdate { .. }))
                    | Ok(AcpMessage::Completed(_)) => Ok(PiEvent::Rpc {
                        payload: serde_json::json!({
                            "type": "message_end",
                            "message": { "role": "assistant" }
                        }),
                    }),
                    Ok(AcpMessage::Ignored) => Ok(PiEvent::Exited),
                    Err(_) => Err(tokio::sync::broadcast::error::RecvError::Closed),
                };
                if !matches!(msg, Ok(AcpMessage::Ignored)) {
                    provider_wait_watchdog.observe(&synthetic, now);
                }
                let deadline = provider_wait_watchdog.deadline();
                provider_wait_timer.as_mut().reset(deadline);

                match msg {
                    Ok(AcpMessage::Ignored) => {}
                    Ok(AcpMessage::Event(AcpEvent::ThoughtDelta)) => {
                        emit_chat_phase(
                            on_event,
                            task_run_id,
                            &mut announced_phase,
                            ChatRunPhase::Thinking,
                        );
                    }
                    Ok(AcpMessage::Event(AcpEvent::TextDelta(delta))) => {
                        let elapsed = elapsed_millis(chat_started_at);
                        first_text_ms.get_or_insert(elapsed);
                        if !delta.is_empty() {
                            answer_text_ms.get_or_insert(elapsed);
                        }
                        let mut answer = AnswerStream {
                            content: &mut content,
                            capture: &mut assistant_capture,
                            progress: &mut progress,
                            commentary: &mut commentary,
                            announced_phase: &mut announced_phase,
                            on_event,
                            run_id: task_run_id,
                        };
                        if !assistant_message_open {
                            if let Err(message) = answer.message_started(&serde_json::json!({
                                "message": { "role": "assistant" }
                            })) {
                                failure = Some(message.into());
                                let _ = client.cancel_session().await;
                                break;
                            }
                            assistant_message_open = true;
                            current_message_text.clear();
                        }
                        current_message_text.push_str(&delta);
                        match answer.text_delta(&delta) {
                            Ok(true) => {
                                commentary_flush
                                    .as_mut()
                                    .reset(commentary.deadline().expect("commentary window armed"));
                            }
                            Ok(false) => {}
                            Err(message) => {
                                failure = Some(message.into());
                                let _ = client.cancel_session().await;
                                break;
                            }
                        }
                    }
                    Ok(AcpMessage::Event(AcpEvent::Tool(McpToolEvent::Started { call_id: tool_call_id, name: stripped, input: args }))) => {
                        if assistant_message_open {
                            let mut answer = AnswerStream {
                                content: &mut content,
                                capture: &mut assistant_capture,
                                progress: &mut progress,
                                commentary: &mut commentary,
                                announced_phase: &mut announced_phase,
                                on_event,
                                run_id: task_run_id,
                            };
                            if let Err(message) = answer.message_ended(&serde_json::json!({
                                "message": {
                                    "role": "assistant",
                                    "stopReason": "toolUse",
                                    "content": [{
                                        "type": "text",
                                        "text": std::mem::take(&mut current_message_text)
                                    }]
                                }
                            })) {
                                failure = Some(message.into());
                                let _ = client.cancel_session().await;
                                break;
                            }
                            assistant_message_open = false;
                        }
                        assistant_capture.observe_tool_call();
                        pending_tool_calls.insert(tool_call_id.clone());
                        budget_tracker.observe_tool_start(&tool_call_id, now);
                        token_usage.requests = budget_tracker.rounds();
                        on_event.tool_trace.observe_start(&tool_call_id, &stripped, &args);
                        let started_at = now_ms();
                        let input_path = args.get("path").and_then(Value::as_str);
                        let file = input_path.and_then(|path| {
                            capture.file_labels.display(path, capture.native.roots()?)
                        });
                        let file_title = file.as_ref().map(|f| f.title.as_str());
                        progress.start_tool(&tool_call_id, &stripped, &args, None, started_at);
                        if input_path.is_some() {
                            progress.show_file_target(&tool_call_id, file_title);
                        }
                        match activity_recorder.start(
                            &tool_call_id,
                            &stripped,
                            &args,
                            started_at,
                            file.as_ref(),
                        ) {
                            Ok(Some(reference)) => progress.attach_activity(&tool_call_id, reference),
                            Ok(None) => {}
                            Err(error) => {
                                failure = Some(error.message);
                                let _ = client.cancel_session().await;
                                break;
                            }
                        }
                        publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
                        if budget.as_ref().is_none_or(|budget| !budget.scheduled())
                            && budget_tracker.rounds() >= super::stream::MAX_CHAT_MODEL_ROUNDS
                            && assistant_capture.finish_settled().is_err()
                            && !*cancel.borrow()
                        {
                            on_event.set_failure_kind(ChatFailureKind::OutputLimit);
                            failure = Some(super::stream::MODEL_ROUND_LIMIT_REACHED.into());
                            let _ = client.cancel_session().await;
                            break;
                        }
                    }
                    Ok(AcpMessage::Event(AcpEvent::Tool(McpToolEvent::Finished {
                        call_id: tool_call_id, failed, output: raw_output,
                    }))) => {
                        pending_tool_calls.remove(&tool_call_id);
                        budget_tracker.observe_tool_finish(&tool_call_id);
                        if !failed {
                            successful_tool_calls += 1;
                        }
                        on_event.tool_trace.observe_end(&tool_call_id, failed, &raw_output);
                        if let Err(error) = activity_recorder.finish(
                            &tool_call_id,
                            &raw_output,
                            failed,
                            now_ms(),
                        ) {
                            failure = Some(error.message);
                            let _ = client.cancel_session().await;
                            break;
                        }
                        let trace = on_event.tool_trace.snapshot();
                        let error = trace
                            .entries
                            .iter()
                            .rev()
                            .find(|entry| entry.call_id.as_deref() == Some(&tool_call_id))
                            .and_then(|entry| entry.error.as_ref());
                        progress.finish_tool_result(
                            &tool_call_id,
                            failed,
                            now_ms(),
                            &raw_output,
                            error,
                        );
                        publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
                    }
                    Ok(AcpMessage::Event(AcpEvent::UsageUpdate {
                        request_id, input_tokens,
                        output_tokens,
                        cached_tokens,
                        used_tokens,
                        cost_usd,
                    })) => {
                        budget_tracker.observe_usage_round(request_id, now);
                        token_usage.requests = budget_tracker.rounds();
                        if let Some(input) = input_tokens.or(used_tokens) {
                            token_usage.input = input;
                            token_usage.tokens_measured = true;
                        }
                        if let Some(output) = output_tokens {
                            token_usage.output = output;
                            token_usage.tokens_measured = true;
                        }
                        if let Some(cached) = cached_tokens {
                            token_usage.cache_read = cached;
                            token_usage.tokens_measured = true;
                        }
                        if let Some(cost) = cost_usd {
                            token_usage.cost.observe(&serde_json::json!({ "total": cost }));
                        }

                        if budget.as_ref().is_none_or(|budget| !budget.scheduled())
                            && budget_tracker.rounds() >= super::stream::MAX_CHAT_MODEL_ROUNDS
                            && assistant_capture.finish_settled().is_err()
                            && !*cancel.borrow()
                        {
                            on_event.set_failure_kind(ChatFailureKind::OutputLimit);
                            failure = Some(super::stream::MODEL_ROUND_LIMIT_REACHED.into());
                            let _ = client.cancel_session().await;
                            break;
                        }
                    }
                    Ok(AcpMessage::Completed(AcpStopReason::Cancelled)) if wrap_up_prompt.is_some() && !*cancel.borrow() => {
                        progress.finish_assistant_turn(false);
                        assistant_capture = AssistantTurnCapture::default();
                        assistant_message_open = false;
                        let note = wrap_up_prompt.take().unwrap();
                        match client.send_prompt_blocks(&[note]).await {
                            Ok(id) => prompt_id = id,
                            Err(error) => { failure = Some(map_acp_error(error)); break; }
                        }
                    }
                    Ok(AcpMessage::Completed(AcpStopReason::Cancelled)) => {
                        aborted = true;
                        break;
                    }
                    Ok(AcpMessage::Completed(AcpStopReason::MaxTokens)) => {
                        if assistant_message_open {
                            let mut answer = AnswerStream {
                                content: &mut content,
                                capture: &mut assistant_capture,
                                progress: &mut progress,
                                commentary: &mut commentary,
                                announced_phase: &mut announced_phase,
                                on_event,
                                run_id: task_run_id,
                            };
                            let _ = answer.message_ended(&serde_json::json!({
                                "message": {
                                    "role": "assistant",
                                    "stopReason": "length",
                                    "content": [{
                                        "type": "text",
                                        "text": std::mem::take(&mut current_message_text)
                                    }]
                                }
                            }));
                        }
                        failure = Some(TOKEN_LIMIT.into());
                        break;
                    }
                    Ok(AcpMessage::Completed(AcpStopReason::EndTurn)) => {
                        if assistant_message_open {
                            let mut answer = AnswerStream {
                                content: &mut content,
                                capture: &mut assistant_capture,
                                progress: &mut progress,
                                commentary: &mut commentary,
                                announced_phase: &mut announced_phase,
                                on_event,
                                run_id: task_run_id,
                            };
                            if let Err(message) = answer.message_ended(&serde_json::json!({
                                "message": {
                                    "role": "assistant",
                                    "stopReason": "stop",
                                    "content": [{
                                        "type": "text",
                                        "text": std::mem::take(&mut current_message_text)
                                    }]
                                }
                            })) {
                                failure = Some(message.into());
                                break;
                            }
                        }
                        let settled = assistant_capture.finish_settled().or_else(|reason| {
                            if pending_tool_calls.is_empty()
                                && (!content.trim().is_empty() || successful_tool_calls > 0)
                            {
                                Ok("")
                            } else {
                                Err(reason)
                            }
                        });
                        match settled {
                            Ok(authoritative) => {
                                match app_state.claim_run_completion(task_run_id, RunKind::Chat) {
                                    Ok(true) => {
                                        terminal_completion_claimed = true;
                                        if content.is_empty() && !authoritative.is_empty() {
                                            content = authoritative.to_owned();
                                        }
                                        completed = true;
                                        let elapsed = elapsed_millis(chat_started_at);
                                        let generation_elapsed = elapsed.saturating_sub(setup_ms);
                                        generation_ms = Some(generation_elapsed);
                                        let _ = on_event.send(ChatStreamEvent::GenerationFinished {
                                            run_id: task_run_id.to_owned(),
                                            performance: ChatPerformanceDto {
                                                setup_ms,
                                                first_text_ms,
                                                answer_text_ms,
                                                generation_ms: generation_elapsed,
                                                total_ms: elapsed,
                                                session_cache: ChatSessionCacheStatusDto::Cold,
                                                input_tokens: token_usage.input,
                                                output_tokens: token_usage.output,
                                                cache_read_tokens: token_usage.cache_read,
                                                cache_write_tokens: token_usage.cache_write,
                                                model_requests: token_usage.model_requests(),
                                                cost_estimate: token_usage.cost_estimate(),
                                            },
                                        });
                                    }
                                    Ok(false) => aborted = true,
                                    Err(error) => failure = Some(error.message),
                                }
                            }
                            Err(message) => failure = Some(message.into()),
                        }
                        break;
                    }
                    Err(error) => {
                        on_event.set_retry_after_seconds(AccountError::from_io(&error).and_then(|account| account.1));
            failure = Some(map_acp_error(error));
                        break;
                    }
                }
            }
        }
    }

    if completed || aborted || terminal_completion_claimed {
        reject_queued_chat_controls(chat_controls);
    }
    if let Some(limit) = budget.as_ref().and_then(|budget| budget.time_limit()) {
        let reached_limit = budget
            .as_ref()
            .is_some_and(|budget| budget.reached_time_limit());
        on_event.set_deep_research(crate::domain::DeepResearchTurn {
            limit_ms: limit.limit_ms(),
            reached_limit,
        });
    }
    if let Some(budget) = budget.as_ref().filter(|budget| budget.scheduled()) {
        let _ = crate::store::bounded_chat_save(|| {
            app_state.store.scheduled_run_set_budget_outcome(
                profile_id,
                task_run_id,
                budget.outcome(),
            )
        });
    }

    StreamedChatTurn {
        content,
        has_interrupted_draft: assistant_capture.has_interrupted_draft(),
        completed,
        aborted,
        terminal_completion_claimed,
        failure,
        instructions: Vec::new(),
        first_text_ms,
        answer_text_ms,
        generation_ms,
        token_usage,
        progress,
        commentary,
        envelope_compacted: false,
    }
}

fn map_acp_error(error: std::io::Error) -> String {
    if let Some(account) = AccountError::from_io(&error) {
        return account.0.host_message().to_owned();
    }
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        "Sign in to Google Antigravity before chatting.".to_owned()
    } else {
        "Google Antigravity could not finish replying.".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::{BrokerError, InProcessBroker, ToolExecutor, ToolMethod, ToolPolicy};
    use crate::mcp_bridge::adapter::{DispatchOutcome, McpAdapter};
    use crate::pi::provider_failure::ProviderFailure;
    use crate::runs::budget::{soft_time_limit_note, BudgetLease, TimeLimit};
    use crate::scheduled_tasks::types::{BudgetOutcome, LearningBudget, RunBudget};
    use serde_json::{json, Value};
    use std::{collections::BTreeSet, path::PathBuf, sync::Arc};

    #[derive(Default)]
    struct StubExecutor {
        overlap: Option<Arc<tokio::sync::Barrier>>,
    }

    #[async_trait::async_trait]
    impl ToolExecutor for StubExecutor {
        async fn execute(
            &self,
            _policy: &ToolPolicy,
            method: ToolMethod,
            params: Value,
        ) -> Result<Value, BrokerError> {
            if params.get("overlap").and_then(Value::as_bool) == Some(true) {
                if let Some(barrier) = &self.overlap {
                    barrier.wait().await;
                }
            }
            match method {
                ToolMethod::WebSearch => {
                    Ok(json!({ "results": [{ "title": "KOSPI 200 filing" }] }))
                }
                ToolMethod::NoteSave => Ok(json!({ "saved": true })),
                _ => Err(BrokerError::MethodDenied),
            }
        }
    }

    fn acp_test_policy(session_id: &str) -> ToolPolicy {
        ToolPolicy {
            loupist_id: "loupist-acp-test".into(),
            session_id: session_id.into(),
            use_memory: true,
            propose_memory_updates: true,
            memory_proposal_budget: 2,
            as_of: None,
            display_currency: None,
        }
    }

    async fn call_mcp_tool(adapter: &McpAdapter, id: i64, name: &str, arguments: Value) -> Value {
        let mut delivery = adapter.delivery();
        let outcome = adapter
            .handle_rpc(
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "tools/call",
                    "params": { "name": name, "arguments": arguments }
                }),
                &mut delivery,
            )
            .await;
        let DispatchOutcome::Response(response) = outcome else {
            panic!("expected tools/call response");
        };
        delivery.settle(adapter, true).await.unwrap();
        response["result"].clone()
    }

    #[tokio::test]
    async fn time_budget_acp_reads_succeed_and_receive_queued_host_notes() {
        let policy = acp_test_policy("thread-acp-time");
        let broker = Arc::new(InProcessBroker::new(
            policy.clone(),
            Arc::new(StubExecutor::default()),
        ));
        let (events_tx, _events_rx) = tokio::sync::mpsc::channel(16);
        let adapter = McpAdapter::new(
            events_tx,
            broker,
            PathBuf::new(),
            BTreeSet::from(["web-research".into()]),
            BTreeSet::from(["web-research".into()]),
            vec![],
            Default::default(),
        );
        let limit = TimeLimit::freeze(Some(15), 30, Instant::now(), 1_000);
        let _lease = BudgetLease::bind_time(&policy.loupist_id, &policy.session_id, limit);

        // Even before any ACP event is processed on the stream loop, Form::Time
        // must not hang waiting for call_id registration or deny the read.
        push_host_note(&adapter.host_notes(), soft_time_limit_note(4));
        let mut failed_delivery = adapter.delivery();
        let _ = adapter
            .handle_rpc(
                json!({"jsonrpc":"2.0","id":0,"method":"tools/call",
            "params":{"name":"web_search","arguments":{"query":"prior"}}}),
                &mut failed_delivery,
            )
            .await;
        failed_delivery.settle(&adapter, false).await.unwrap();
        let result = tokio::time::timeout(
            Duration::from_millis(500),
            call_mcp_tool(&adapter, 1, "web_search", json!({ "query": "SK Hynix" })),
        )
        .await
        .expect("ACP read under Form::Time must not hang");
        assert_eq!(result["isError"], Value::Bool(false));
        let texts: Vec<&str> = result["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect();
        assert_eq!(texts.len(), 2);
        assert!(texts[0].contains("KOSPI 200 filing"));
        assert!(texts[1].contains("loupist-host-note/1"));
        assert!(texts[1].contains("4 minutes remain"));
    }

    #[tokio::test]
    async fn filings_prompt_references_resolve_without_workspace_files() {
        let temp = tempfile::tempdir().unwrap();
        let skills = vec!["filings".into()];
        let (prompt, references) =
            super::super::acp_launch::build_acp_system_prompt(&skills, &skills, false, &[]);
        assert!(prompt.contains("references/earnings-review.md"));
        let bytes = references["references/earnings-review.md"];
        let broker = Arc::new(InProcessBroker::new(
            acp_test_policy("skills"),
            Arc::new(StubExecutor::default()),
        ));
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        let adapter = McpAdapter::new(
            tx,
            broker,
            temp.path().into(),
            Default::default(),
            Default::default(),
            vec![],
            references,
        );
        let read = |path| call_mcp_tool(&adapter, 1, "read", json!({"path":path}));
        assert_eq!(
            read("references/earnings-review.md").await["content"][0]["text"]
                .as_str()
                .unwrap()
                .trim(),
            std::str::from_utf8(bytes).unwrap().trim()
        );
        for path in ["references/../SKILL.md", "references/missing.md"] {
            assert_eq!(read(path).await["isError"], true);
        }
    }

    #[tokio::test]
    async fn scheduled_acp_parallel_reads_admit_soft_note_and_enforce_hard_ceiling() {
        let policy = acp_test_policy("thread-acp-scheduled");
        let broker = Arc::new(InProcessBroker::new(
            policy.clone(),
            Arc::new(StubExecutor {
                overlap: Some(Arc::new(tokio::sync::Barrier::new(2))),
            }),
        ));
        let (events_tx, mut events_rx) = tokio::sync::mpsc::channel(32);
        let adapter = McpAdapter::new(
            events_tx,
            broker,
            PathBuf::new(),
            BTreeSet::from(["web-research".into(), "memory-save".into()]),
            BTreeSet::from(["web-research".into(), "memory-save".into()]),
            vec![],
            Default::default(),
        );
        let total = 3 + crate::runs::budget::GRACE_ROUNDS;
        let frozen = RunBudget::freeze(LearningBudget { soft: 2, hard: 3 }, total, total);
        let lease = BudgetLease::bind(
            &policy.loupist_id,
            &policy.session_id,
            frozen,
            Duration::ZERO,
            None,
        );
        let budget = crate::runs::budget::for_chat(&policy.loupist_id, &policy.session_id).unwrap();
        let host_notes = adapter.host_notes();

        let observer = tokio::spawn(async move {
            let mut tracker = AcpBudgetTracker::new(Some(&budget), Some(&host_notes));
            while let Some(event) = events_rx.recv().await {
                match event {
                    McpToolEvent::Started { call_id, .. } => {
                        tracker.observe_tool_start(&call_id, Instant::now());
                    }
                    McpToolEvent::Finished { call_id, .. } => {
                        tracker.observe_tool_finish(&call_id);
                    }
                }
            }
            tracker.rounds()
        });

        // Round 1: two overlapping reads share one round and both succeed.
        let (r1a, r1b) = tokio::join!(
            call_mcp_tool(
                &adapter,
                1,
                "web_search",
                json!({ "query": "one", "overlap": true })
            ),
            call_mcp_tool(
                &adapter,
                2,
                "web_search",
                json!({ "query": "two", "overlap": true })
            ),
        );
        assert_eq!(r1a["isError"], Value::Bool(false));
        assert_eq!(r1b["isError"], Value::Bool(false));

        // Round 2: crosses `soft` (2) -> succeeds and receives scheduled soft host note.
        let r2 = call_mcp_tool(&adapter, 3, "web_search", json!({ "query": "three" })).await;
        assert_eq!(r2["isError"], Value::Bool(false));
        let r2_texts: Vec<&str> = r2["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect();
        assert_eq!(r2_texts.len(), 2);
        assert!(r2_texts[1].contains("soft request threshold"));

        // Round 3: hits `hard` (3) -> read deterministically refused; note_save still admitted.
        let r3 = call_mcp_tool(&adapter, 4, "web_search", json!({ "query": "four" })).await;
        assert_eq!(r3["isError"], Value::Bool(true));
        assert!(r3["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("method_denied"));

        let save = call_mcp_tool(&adapter, 5, "note_save", json!({})).await;
        assert_eq!(save["isError"], Value::Bool(false));
        assert_eq!(lease.budget().outcome(), BudgetOutcome::Refused);

        drop(adapter);
        let rounds = observer.await.unwrap();
        assert!(rounds >= 3, "expected >= 3 observed rounds, got {rounds}");
    }

    #[test]
    fn budget_counts_new_batches_while_one_tool_is_still_running() {
        let mut tracker = AcpBudgetTracker::new(None, None);
        let now = Instant::now();
        tracker.observe_tool_start("pending", now);
        for index in 0..300 {
            let call = index.to_string();
            tracker.observe_tool_start(&call, now);
            tracker.observe_tool_finish(&call);
            assert_eq!(tracker.rounds(), index + 1);
        }
    }

    #[test]
    fn budget_counts_distinct_identified_requests_and_ignores_usage_revisions() {
        let mut tracker = AcpBudgetTracker::new(None, None);
        for id in [None, Some("a"), Some("a"), None, Some("b"), Some("b")] {
            tracker.observe_usage_round(id.map(str::to_owned), Instant::now());
        }
        assert_eq!(tracker.rounds(), 2);
    }

    #[test]
    fn map_acp_error_preserves_account_failure_kinds() {
        let cases = [
            (
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    AccountError(ProviderFailure::PlanLimit, None),
                ),
                crate::pi::provider_failure::PLAN_LIMIT,
                ChatFailureKind::PlanLimit,
            ),
            (
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    AccountError(ProviderFailure::RateLimited, None),
                ),
                crate::pi::provider_failure::RATE_LIMITED,
                ChatFailureKind::RateLimited,
            ),
            (
                std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    AccountError(ProviderFailure::NeedsReconnect, None),
                ),
                crate::pi::provider_failure::NEEDS_RECONNECT,
                ChatFailureKind::NeedsReconnect,
            ),
        ];
        for (error, expected_msg, expected_kind) in cases {
            let mapped = map_acp_error(error);
            assert_eq!(mapped, expected_msg);
            assert_eq!(
                super::super::classify_turn_failure(
                    &CommandError::internal(mapped),
                    ChatFailureKind::Other
                ),
                expected_kind
            );
        }
        assert_eq!(
            map_acp_error(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "plain permission error"
            )),
            "Sign in to Google Antigravity before chatting."
        );
    }
}
