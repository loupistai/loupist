//! Stream phase: the turn's event loop. It multiplexes Pi events, Stop,
//! steering, approval cards, evidence/entity links, the commentary flush and
//! the provider watchdog until the turn completes, fails or is stopped.
use super::controls::{ControlBinding, Input, PiControls};
use super::launch::{CardUpdate, LaunchedChatTurn};
use super::*;

// Interactive and delegated work can outlast a scheduled request budget,
// but repeated model calls must still terminate when every call looks healthy.
pub(super) const MAX_CHAT_MODEL_ROUNDS: u32 = 256;
pub(super) const MODEL_ROUND_LIMIT_REACHED: &str = "This reply reached its model round limit.";
const LENGTH_TOOL_CONTINUATION: &str = "A tool call was cut short by the response length limit. Continue the original request using smaller steps and shorter tool calls. If using run_python, split the script. If you can already answer, give a concise summary of the results so far.";

/// Stream → finalize: what the event loop observed about the reply.
pub(super) struct StreamedChatTurn {
    pub content: String,
    pub has_interrupted_draft: bool,
    pub completed: bool,
    pub aborted: bool,
    pub terminal_completion_claimed: bool,
    pub failure: Option<String>,
    pub instructions: Vec<AcceptedChatControl>,
    pub first_text_ms: Option<u64>,
    pub answer_text_ms: Option<u64>,
    pub generation_ms: Option<u64>,
    pub token_usage: AssistantTokenUsage,
    pub progress: ChatProgressProjection,
    pub commentary: CommentaryCoalescer,
    pub envelope_compacted: bool,
}

/// Runs until Pi settles the turn, Stop wins, the watchdog fires or the
/// event stream fails. Pi and its channels stay owned by `turn`.
pub(super) async fn stream_chat_turn(turn: &mut LaunchedChatTurn) -> StreamedChatTurn {
    if matches!(
        turn.runtime,
        super::launch::ChatTurnRuntime::AntigravityAcp { .. }
    ) {
        let LaunchedChatTurn {
            progress_started_at_ms,
            provider_wait_started_at,
            provider_idle_timeout,
            ref mut result_links,
            ref on_event,
            run_id: ref task_run_id,
            ref mut entity_links,
            ref mut card_rx,
            ref mut cancel,
            runtime:
                super::launch::ChatTurnRuntime::AntigravityAcp {
                    ref mut client,
                    ref prompt_blocks,
                    ref mut mcp_bridge,
                    ..
                },
            ref mut chat_controls,
            ref mut activity_recorder,
            ref capture,
            ref app_state,
            loupist_id: ref profile_id,
            ref thread_id,
            chat_started_at,
            setup_ms,
            ref mut carried_progress,
            ref continue_plan_path,
            ..
        } = *turn
        else {
            unreachable!();
        };
        return Box::pin(super::acp_stream::stream_acp_turn(
            super::acp_stream::AcpStreamTurn {
                progress_started_at_ms,
                provider_wait_started_at,
                provider_idle_timeout,
                result_links,
                on_event,
                run_id: task_run_id,
                entity_links,
                card_rx,
                cancel,
                client: client.as_mut(),
                tool_events: &mut mcp_bridge.tool_events,
                host_notes: &mcp_bridge.host_notes,
                prompt_blocks,
                chat_controls,
                activity_recorder,
                capture: capture.as_ref(),
                app_state,
                loupist_id: profile_id,
                thread_id,
                chat_started_at,
                setup_ms,
                carried_progress,
                continue_plan_path,
            },
        ))
        .await;
    }

    let LaunchedChatTurn {
        progress_started_at_ms,
        provider_wait_started_at,
        provider_idle_timeout,
        ref mut result_links,
        ref on_event,
        run_id: ref task_run_id,
        ref message_id,
        ref mut entity_links,
        ref mut card_rx,
        ref mut cancel,
        runtime: super::launch::ChatTurnRuntime::Pi(ref mut pi_runtime),
        ref mut chat_controls,
        ref mut activity_recorder,
        ref capture,
        ref app_state,
        loupist_id: ref profile_id,
        ref thread_id,
        chat_started_at,
        setup_ms,
        ref mut gone_retry,
        ref mut carried_progress,
        ref continue_plan_path,
        ..
    } = *turn
    else {
        unreachable!();
    };
    let super::launch::PiTurnRuntime {
        ref mut pi,
        ref mut pi_events,
        mut prompt_request_id,
        resumed,
        ..
    } = **pi_runtime;
    let mut envelope_compacted = false;
    let mut content = String::new();
    let mut pending_tool_calls = std::collections::BTreeSet::new();
    let mut successful_tool_calls = 0usize;
    let mut length_tool_recovery_attempted = false;
    let mut assistant_capture = AssistantTurnCapture::default();
    let mut completed = false;
    let mut aborted = false;
    let mut terminal_completion_claimed = false;
    let mut failure: Option<String> = None;
    let control_binding = ControlBinding {
        store: &app_state.store,
        loupist_id: profile_id,
        thread_id,
        run_id: task_run_id,
        answer_id: message_id,
        on_event,
    };
    let mut controls = PiControls::default();
    let mut controls_open = true;
    let mut instructions = Vec::new();
    let mut soft_budget_note = false;
    let mut budget_note = false;
    let mut stop_drain = None;
    let mut first_text_ms: Option<u64> = None;
    let mut answer_text_ms: Option<u64> = None;
    let mut generation_ms: Option<u64> = None;
    let mut token_usage = AssistantTokenUsage::default();
    let budget = crate::runs::budget::for_chat(profile_id, thread_id);
    let mut budget_changes = budget.as_ref().map(|budget| budget.subscribe_changes());
    let budget_timer = tokio::time::sleep_until(budget.as_ref().map_or_else(
        || Instant::now() + std::time::Duration::from_secs(24 * 60 * 60),
        |budget| budget.deadline(),
    ));
    tokio::pin!(budget_timer);
    if let Some(turn_budget) = budget.as_ref().and_then(|budget| budget.turn_budget()) {
        let _ = on_event.send(ChatStreamEvent::TurnBudget {
            run_id: task_run_id.clone(),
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
    let mut watchdog_expiry_event_deferrals = 0_usize;
    let mut announced_phase: Option<ChatRunPhase> = None;
    let mut commentary = CommentaryCoalescer::new();
    // Polled only after a narration window is armed. The deadline is reset
    // to that window; this initial sleep is not a flush.
    let commentary_flush = tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60));
    tokio::pin!(commentary_flush);
    loop {
        if let Some(budget) = budget.as_ref().filter(|_| stop_drain.is_none()) {
            let now = Instant::now();
            let step = budget.step(now, *cancel.borrow(), || {
                assistant_capture.finish_settled().is_err()
            });
            if step.soft_note && !step.note && !step.cancel {
                soft_budget_note = true;
            }
            if step.note && !step.cancel {
                budget_note = true;
                soft_budget_note = false;
            }
            if step.cancel {
                let _ = app_state
                    .cancel_run(task_run_id, crate::runs::coordinator::RunKind::Chat)
                    .await;
                aborted = true;
                let _ = pi.abort().await;
                if !controls.has_user_input() {
                    break;
                }
                stop_drain = Some(Instant::now() + Duration::from_secs(2));
            }
            budget_timer.as_mut().reset(budget.deadline());
        }
        if budget_note && controls.can_send() && stop_drain.is_none() && !*cancel.borrow() {
            budget_note = false;
            soft_budget_note = false;
            if let Some(id) = pi.steer(&crate::runs::budget::time_limit_note()).await {
                controls.sent(id, Input::BudgetNote);
            }
        } else if soft_budget_note
            && controls.can_send()
            && stop_drain.is_none()
            && !*cancel.borrow()
        {
            soft_budget_note = false;
            let remaining = budget
                .as_ref()
                .map_or(1, |budget| budget.soft_remaining_minutes(Instant::now()));
            if let Some(id) = pi
                .steer(&crate::runs::budget::soft_time_limit_note(remaining))
                .await
            {
                controls.sent(id, Input::BudgetNote);
            }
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
        // A window that has already elapsed is published before the next
        // Pi event. Fair select would otherwise keep a busy event stream
        // ahead of the flush timer. Idle runs still wake from that timer.
        if commentary.is_due(Instant::now()) {
            publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
            continue;
        }
        let select_mode =
            provider_wait_watchdog.select_mode(Instant::now(), watchdog_expiry_event_deferrals);
        if stop_drain.is_none() && select_mode == FirstProviderBodyWatchdogSelectMode::Timeout {
            if *cancel.borrow() || cancel.has_changed().is_err() {
                aborted = true;
                let _ = pi.abort().await;
            } else {
                failure = Some(provider_wait_watchdog.timeout_failure().into());
            }
            break;
        }
        let input = if let Some(deadline) = stop_drain {
            match tokio::time::timeout_at(deadline, pi_events.recv()).await {
                Ok(event) => ChatLoopInput::PiEvent(event),
                Err(_) => break,
            }
        } else {
            match select_mode {
                FirstProviderBodyWatchdogSelectMode::Fair => {
                    // Keep Tokio's default fair branch polling while streaming:
                    // a busy Pi event stream must not starve a queued steer.
                    tokio::select! {
                        _ = &mut commentary_flush, if commentary.is_pending() => ChatLoopInput::CommentaryFlush,
                        _ = &mut provider_wait_timer => ChatLoopInput::WatchdogElapsed,
                        _ = &mut budget_timer, if budget.is_some() && !*cancel.borrow() => continue,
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
                                        run_id: task_run_id.clone(),
                                        budget: turn_budget,
                                    });
                                }
                                budget_timer.as_mut().reset(budget.deadline());
                            }
                            continue;
                        }
                        changed = cancel.changed() => ChatLoopInput::CancelChanged(changed),
                        control = chat_controls.recv(), if controls_open && controls.can_send() => ChatLoopInput::Control(control),
                        card = card_rx.recv(), if cards_open => ChatLoopInput::Card(card),
                        event = pi_events.recv() => ChatLoopInput::PiEvent(event),
                    }
                }
                FirstProviderBodyWatchdogSelectMode::PrioritizeQueuedPiEvent => {
                    receive_expired_watchdog_input(
                        provider_wait_timer.as_mut(),
                        cancel,
                        (controls_open && controls.can_send()).then_some(&mut *chat_controls),
                        pi_events,
                        &mut watchdog_expiry_event_deferrals,
                    )
                    .await
                }
                FirstProviderBodyWatchdogSelectMode::Timeout => {
                    unreachable!("handled before select")
                }
            }
        };
        let input = match input {
            ChatLoopInput::WatchdogElapsed => {
                let Some(event) = take_queued_pi_event_after_watchdog_expiry(
                    pi_events,
                    &mut watchdog_expiry_event_deferrals,
                ) else {
                    failure = Some(provider_wait_watchdog.timeout_failure().into());
                    break;
                };
                ChatLoopInput::PiEvent(event)
            }
            input => input,
        };
        match input {
            ChatLoopInput::CommentaryFlush => {
                publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
                continue;
            }
            ChatLoopInput::Card(Some((call_id, card))) => {
                upsert_card(&mut progress, call_id.as_deref(), card);
                publish_progress(on_event, task_run_id, &mut progress, &mut commentary);
                continue;
            }
            ChatLoopInput::Card(None) => {
                cards_open = false;
                continue;
            }
            ChatLoopInput::CancelChanged(changed) => {
                if changed.is_err() || *cancel.borrow() {
                    aborted = true;
                    let _ = pi.abort().await;
                    if !controls.has_user_input() {
                        break;
                    }
                    stop_drain = Some(Instant::now() + Duration::from_secs(2));
                    reject_queued_chat_controls(chat_controls);
                }
                continue;
            }
            ChatLoopInput::Control(control) => {
                let Some(control) = control else {
                    controls_open = false;
                    continue;
                };
                if *cancel.borrow() {
                    control.complete(Err(ChatControlError::Closed));
                    continue;
                }
                if let Err(error) = control_binding.reserve(&control) {
                    control.complete(Err(ChatControlError::Rejected(error.message)));
                    continue;
                }
                if *cancel.borrow() {
                    control_binding.reject(control, "The active response is stopping");
                    continue;
                }
                match pi.steer(&control.prompt).await {
                    Some(id) => controls.sent(id, Input::User(control)),
                    None => control_binding.reject(control, "Pi did not accept the instruction"),
                }
                continue;
            }
            ChatLoopInput::PiEvent(event) => {
                let now = Instant::now();
                provider_wait_watchdog.observe(&event, now);
                let deadline = provider_wait_watchdog.deadline();
                provider_wait_timer.as_mut().reset(deadline);
                if deadline > now {
                    watchdog_expiry_event_deferrals = 0;
                }
                match event {
                    Ok(PiEvent::Rpc { payload }) => {
                        if let Some((_, record)) = on_event
                            .run_log
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .as_mut()
                        {
                            record.observe_pi_tool(&payload);
                        }
                        #[cfg(feature = "eval-harness")]
                        if let Some(capture) = &on_event.eval_pi_event {
                            capture(&payload);
                        }
                        let step = pi_dispatch::apply_pi_rpc(
                            pi_dispatch::PiRpcTurn {
                                content: &mut content,
                                pending_tool_calls: &mut pending_tool_calls,
                                successful_tool_calls: &mut successful_tool_calls,
                                assistant_capture: &mut assistant_capture,
                                completed: &mut completed,
                                aborted: &mut aborted,
                                terminal_completion_claimed: &mut terminal_completion_claimed,
                                failure: &mut failure,
                                controls: &mut controls,
                                control_binding: &control_binding,
                                instructions: &mut instructions,
                                first_text_ms: &mut first_text_ms,
                                answer_text_ms: &mut answer_text_ms,
                                generation_ms: &mut generation_ms,
                                token_usage: &mut token_usage,
                                progress: &mut progress,
                                commentary: &mut commentary,
                                announced_phase: &mut announced_phase,
                                envelope_compacted: &mut envelope_compacted,
                                on_event,
                                task_run_id,
                                activity_recorder,
                                capture: capture.as_ref(),
                                pi,
                                app_state,
                                prompt_request_id,
                                length_tool_recovery_attempted,
                                chat_started_at,
                                setup_ms,
                                resumed,
                            },
                            &payload,
                        )
                        .await;
                        if let Some(budget) = budget.as_ref().filter(|_| {
                            matches!(
                                payload["type"].as_str(),
                                Some("message_end" | "auto_compaction_end")
                            )
                        }) {
                            let calls = payload["type"]
                                .as_str()
                                .filter(|kind| {
                                    *kind == "message_end"
                                        && payload["message"]["role"] == "assistant"
                                })
                                .and_then(|_| {
                                    payload
                                        .pointer("/message/content")
                                        .and_then(Value::as_array)
                                })
                                .into_iter()
                                .flatten()
                                .filter(|entry| entry["type"] == "toolCall")
                                .filter_map(|entry| entry["id"].as_str());
                            budget.observe(token_usage.requests, now, calls);
                        }
                        if matches!(step, pi_dispatch::PiRpcStep::Break) {
                            break;
                        }
                        if budget.as_ref().is_none_or(|budget| !budget.scheduled())
                            && token_usage.requests >= MAX_CHAT_MODEL_ROUNDS
                            && assistant_capture.finish_settled().is_err()
                            && stop_drain.is_none()
                            && !*cancel.borrow()
                        {
                            on_event.set_failure_kind(ChatFailureKind::OutputLimit);
                            failure = Some(MODEL_ROUND_LIMIT_REACHED.into());
                            let _ = pi.abort().await;
                            break;
                        }
                        if stop_drain.is_some() && !controls.has_user_input() {
                            break;
                        }
                        if matches!(step, pi_dispatch::PiRpcStep::RecoverLengthTool) {
                            if aborted || *cancel.borrow() || cancel.has_changed().is_err() {
                                aborted = true;
                                break;
                            }
                            if budget.as_ref().is_some_and(|b| b.exhausted(Instant::now())) {
                                continue; // Let the turn's budget cancel it.
                            }
                            length_tool_recovery_attempted = true;
                            // The model already processed this turn. Even a 404 on
                            // the continuation cannot restart it on another model.
                            *gone_retry = None;
                            match pi.prompt(LENGTH_TOOL_CONTINUATION).await {
                                Ok(id) => prompt_request_id = id,
                                Err(error) => {
                                    failure = Some(error.to_string());
                                    break;
                                }
                            }
                        }
                        if matches!(
                            step,
                            pi_dispatch::PiRpcStep::Continue {
                                arm_commentary: true
                            }
                        ) {
                            commentary_flush
                                .as_mut()
                                .reset(commentary.deadline().expect("commentary window armed"));
                        }
                    }
                    Ok(PiEvent::ProtocolError { message }) => {
                        failure = Some(message);
                        break;
                    }
                    Ok(PiEvent::Exited) => {
                        failure = Some(match pi.try_exit_code() {
                            Some(code) => {
                                #[cfg(feature = "e2e")]
                                eprintln!(
                                    "Loupist E2E Chat diagnostic: phase=process_exit exit={code}"
                                );
                                format!("Pi stopped before the turn settled (exit code {code})")
                            }
                            None => "Pi stopped before the turn settled".into(),
                        });
                        break;
                    }
                    Err(error) => {
                        failure = Some(pi_event_stream_failure(error).into());
                        break;
                    }
                }
            }
            ChatLoopInput::WatchdogElapsed => unreachable!("normalized before dispatch"),
        }
    }
    if completed || aborted || terminal_completion_claimed {
        reject_queued_chat_controls(chat_controls);
    }
    controls.reject_remaining(&control_binding);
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
        instructions,
        first_text_ms,
        answer_text_ms,
        generation_ms,
        token_usage,
        progress,
        commentary,
        envelope_compacted,
    }
}

pub(super) fn upsert_card(
    progress: &mut ChatProgressProjection,
    call_id: Option<&str>,
    card: CardUpdate,
) {
    match card {
        CardUpdate::Approval(approval) => progress.upsert_approval(call_id, approval),
        CardUpdate::Question(question) => progress.upsert_question(call_id, question),
    };
}

/// Catalog names for progress labels.
pub(super) fn asset_names(state: &AppState, loupist_id: &str) -> crate::chat::progress::AssetNames {
    let rows = state
        .store
        .assets_list(loupist_id, false)
        .unwrap_or_default();
    crate::chat::progress::AssetNames::new(rows.iter().map(|row| {
        let item = crate::store::user_context::MapContextItem::from(row);
        (item.symbol, item.market, row.name.clone())
    }))
}
