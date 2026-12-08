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
    acp::{AcpEvent, AcpMessage, AcpPromptBlock, AcpStopReason},
    google::Client,
};
use crate::pi::response::AssistantTurnCapture;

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
    let mut tool_names = std::collections::HashMap::<String, String>::new();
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
    let budget_timer = tokio::time::sleep_until(budget.as_ref().map_or_else(
        || Instant::now() + std::time::Duration::from_secs(24 * 60 * 60),
        |budget| budget.deadline(),
    ));
    tokio::pin!(budget_timer);
    if let Some(limit) = budget.as_ref().and_then(|budget| budget.time_limit()) {
        let _ = on_event.send(ChatStreamEvent::TurnBudget {
            run_id: task_run_id.to_owned(),
            budget: limit.turn_budget(),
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

    let prompt_id = match client.send_prompt_blocks(prompt_blocks).await {
        Ok(id) => id,
        Err(error) => {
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
            let step = budget.step(Instant::now(), *cancel.borrow(), || {
                assistant_capture.finish_settled().is_err()
            });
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

        while let Ok((call_id, evidence_id)) = result_links.try_recv() {
            progress.attach_result(&call_id, &evidence_id);
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
        }
        while let Ok((call_id, ids)) = entity_links.try_recv() {
            progress.attach_entities(&call_id, &ids);
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
        }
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
            msg = client.read_next_prompt_message(prompt_id) => {
                let now = Instant::now();
                let synthetic = match &msg {
                    Ok(AcpMessage::Event(AcpEvent::TextDelta(_)))
                    | Ok(AcpMessage::Event(AcpEvent::ThoughtDelta)) => Ok(PiEvent::Rpc {
                        payload: serde_json::json!({
                            "type": "message_update",
                            "assistantMessageEvent": { "type": "text_delta" }
                        }),
                    }),
                    Ok(AcpMessage::Event(AcpEvent::ToolCallStart { tool_call_id, .. })) => {
                        Ok(PiEvent::Rpc {
                            payload: serde_json::json!({
                                "type": "tool_execution_start",
                                "toolCallId": tool_call_id
                            }),
                        })
                    }
                    Ok(AcpMessage::Event(AcpEvent::ToolCallUpdate {
                        tool_call_id,
                        status,
                        ..
                    })) => {
                        let event_type = if matches!(
                            status.as_str(),
                            "completed" | "failed" | "cancelled" | "error"
                        ) {
                            "tool_execution_end"
                        } else {
                            "tool_execution_update"
                        };
                        Ok(PiEvent::Rpc {
                            payload: serde_json::json!({
                                "type": event_type,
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
                    Ok(AcpMessage::Event(AcpEvent::ToolCallStart {
                        tool_call_id,
                        title,
                        raw_input,
                    })) => {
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
                        let stripped = strip_mcp_tool_prefix(&title).to_owned();
                        pending_tool_calls.insert(tool_call_id.clone());
                        tool_names.insert(tool_call_id.clone(), stripped.clone());
                        let args = if raw_input.is_object() {
                            raw_input
                        } else {
                            serde_json::json!({})
                        };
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
                    }
                    Ok(AcpMessage::Event(AcpEvent::ToolCallUpdate {
                        tool_call_id,
                        status,
                        raw_output,
                    })) => {
                        let is_terminal = matches!(
                            status.as_str(),
                            "completed" | "failed" | "cancelled" | "error"
                        );
                        if is_terminal {
                            let failed = matches!(status.as_str(), "failed" | "cancelled" | "error");
                            pending_tool_calls.remove(&tool_call_id);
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
                    }
                    Ok(AcpMessage::Event(AcpEvent::UsageUpdate {
                        input_tokens,
                        output_tokens,
                        cached_tokens,
                        used_tokens,
                        cost_usd,
                    })) => {
                        token_usage.requests = token_usage.requests.saturating_add(1);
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
                        failure = Some("The response reached its token limit.".into());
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

pub(crate) fn strip_mcp_tool_prefix(title: &str) -> &str {
    title
        .strip_prefix("mcp_loupist_")
        .or_else(|| title.strip_prefix("mcp_loupist:"))
        .unwrap_or(title)
}

fn map_acp_error(error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        "Sign in to Google Antigravity before chatting.".to_owned()
    } else {
        "Google Antigravity could not finish replying.".to_owned()
    }
}
