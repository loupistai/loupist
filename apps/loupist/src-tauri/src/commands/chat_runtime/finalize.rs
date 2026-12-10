//! Finalize phase: stop Pi, the broker and MCP, seal the reusable Pi cache,
//! then persist and emit exactly one terminal reply: stopped, completed (with
//! its Memory transaction, receipts and artifacts) or failed.
use super::completion::{commit_completed_turn, CompletedTurn};
use super::launch::{ChatTurnRuntime, LaunchedChatTurn, PiCacheSeal};
use super::progress::publish_settled_answer;
use super::stream::StreamedChatTurn;
use super::*;
use crate::chat::activity::ActivityRecorder;

pub(super) async fn finalize_chat_turn(mut turn: LaunchedChatTurn, streamed: StreamedChatTurn) {
    reject_queued_chat_controls(&mut turn.chat_controls);
    let notification = turn
        .capture
        .surface
        .as_ref()
        .filter(|surface| surface.interactive())
        .and_then(|_| turn.on_event.deep_research(ChatMessageStatus::Complete))
        .map(|deep| {
            (
                turn.app_state.clone(),
                turn.loupist_id.clone(),
                turn.thread_id.clone(),
                turn.message_id.clone(),
                deep.outcome == crate::domain::DeepResearchOutcome::Limit,
            )
        });
    Box::pin(settle_chat_turn(turn, streamed)).await;

    let Some((state, loupist_id, thread_id, message_id, reached_limit)) = notification else {
        return;
    };
    if state.run_coordinator.is_shutting_down() {
        return;
    }
    let Ok(Some(chat)) = state.store.get_chat(&thread_id) else {
        return;
    };
    let Some(answer) = chat
        .messages
        .iter()
        .find(|message| message.id == message_id && message.deep.is_some())
        .and_then(|message| {
            research_notification_text(message.status, reached_limit, &message.content)
        })
    else {
        return;
    };
    crate::briefings::desktop::notify_deep_research(&state, &loupist_id, &chat.title, answer).await;
}

fn research_notification_text(
    status: ChatMessageStatus,
    reached_limit: bool,
    text: &str,
) -> Option<&str> {
    let text = text.trim();
    match status {
        ChatMessageStatus::Aborted if !reached_limit => None,
        ChatMessageStatus::Aborted if text == crate::domain::STOPPED_REPLY_CONTENT => Some(""),
        ChatMessageStatus::Error if text.is_empty() || text == FAILED_CHAT_CONTENT => None,
        _ => Some(text),
    }
}

async fn settle_chat_turn(turn: LaunchedChatTurn, streamed: StreamedChatTurn) {
    // Bound in reverse of the field order. Locals drop in reverse, so once the
    // reply is terminal the link receivers, sink and Stop/steer channels drop
    // before the tool capture, and the run lease (turn resources) after it.
    let LaunchedChatTurn {
        connector_seal,
        gone_retry: _,
        carried_progress: _,
        continue_plan_path: _,
        pins: task_pins,
        fallback_title,
        should_generate_title,
        memory_revision,
        message_id: task_message_id,
        execution_model,
        update_memory: task_update_memory,
        use_memory: task_use_memory,
        harness,
        mut turn_resources,
        setup_ms,
        chat_started_at,
        thread_id,
        loupist_id: task_loupist_id,
        app_state,
        capture,
        activity_recorder,
        chat_controls: _chat_controls,
        runtime,
        cancel: _cancel,
        card_rx: _card_rx,
        entity_links,
        run_id: task_run_id,
        on_event,
        result_links,
        provider_idle_timeout: _,
        provider_wait_started_at: _,
        progress_started_at_ms: _,
    } = turn;
    let StreamedChatTurn {
        mut content,
        has_interrupted_draft,
        mut completed,
        aborted,
        terminal_completion_claimed,
        mut failure,
        instructions,
        first_text_ms,
        answer_text_ms,
        generation_ms,
        token_usage,
        mut progress,
        mut commentary,
        envelope_compacted,
    } = streamed;
    let save_started_at_ms = now_ms();
    // Interactive turns classify their settled work before showing a save.
    if completed && !aborted && !capture.surface.as_ref().is_some_and(|s| s.interactive()) {
        let _ = on_event.send(ChatStreamEvent::Saving {
            run_id: task_run_id.clone(),
            waiting_for_other_chat: false,
            blocking_chat_id: None,
            final_text: None,
            steering_offsets: None,
            number_checks: None,
            checks_overflow: false,
            save_activity: Some(crate::chat::progress::ChatSaveActivity {
                started_at_ms: save_started_at_ms,
                finished_at_ms: None,
                waited_ms: 0,
                blocking_chat_id: None,
            }),
        });
    }
    let (sealed_cache, runtime_settled) = Box::pin(settle_turn_runtime(SettleTurn {
        on_event: &on_event,
        task_run_id: &task_run_id,
        app_state: &app_state,
        task_loupist_id: &task_loupist_id,
        progress: &mut progress,
        commentary: &mut commentary,
        token_usage,
        activity_recorder,
        aborted,
        completed: &mut completed,
        failure: &mut failure,
        runtime,
        capture: capture.as_ref(),
        turn_resources: &mut turn_resources,
        harness: &harness,
        execution_model: &execution_model,
        task_use_memory,
        task_update_memory,
        envelope_compacted,
    }))
    .await;
    // An HTTP response can reach ACP while its receipt is still committing.
    // Shutdown joined those handlers, so the final link channels are now settled.
    for (call_id, evidence_id) in result_links.try_iter() {
        progress.attach_result(&call_id, &evidence_id);
    }
    for (call_id, ids) in entity_links.try_iter() {
        progress.attach_entities(&call_id, &ids);
    }
    crate::knowledge::world_store::clear_memo();
    let reply = TerminalReply {
        state: &app_state,
        on_event: &on_event,
        run_id: &task_run_id,
        loupist_id: &task_loupist_id,
        thread_id: &thread_id,
        message_id: &task_message_id,
        memory_revision: &memory_revision,
        harness: &harness,
    };

    let mut drafts = Vec::new();
    let connections = capture.turn_taint.connection_ids();
    let eligible = (aborted || failure.is_some())
        && task_use_memory
        && task_update_memory
        && runtime_settled
        && !capture.as_of_turn()
        && !capture.turn_taint.memory_blocked()
        && on_event.deep_research(ChatMessageStatus::Aborted).is_some();
    let guards = if eligible {
        super::pending_save::connection_guards(
            &app_state,
            &task_loupist_id,
            connections.iter().map(String::as_str).collect(),
        )
        .ok()
        .flatten()
    } else {
        None
    };
    if guards.is_some() {
        let evidence = capture.evidence_refs.lock().await.clone();
        for mut commit in capture.artifacts.lock().await.clone() {
            if let crate::chat::artifacts::ChatArtifactPayload::Markdown { draft, .. } =
                &mut commit.revision.payload
            {
                *draft = true;
                if commit.artifact.current_revision > 1 {
                    commit.artifact.id = new_id("artifact");
                    commit.artifact.current_revision = 1;
                    commit.artifact.created_at_ms = commit.artifact.updated_at_ms;
                    commit.revision.artifact_id.clone_from(&commit.artifact.id);
                    commit.revision.revision = 1;
                }
                if capture
                    .check_report(&mut commit.revision, &evidence)
                    .await
                    .is_ok()
                {
                    drafts.push(commit);
                }
            }
        }
    }
    let draft_save = capture
        .reset_witness
        .as_ref()
        .filter(|_| !drafts.is_empty())
        .map(|w| (drafts.as_slice(), w));
    let persist_interruption = |text, trace, model, progress, status| {
        let authority = draft_save.and_then(|_| crate::marketplace::try_connector_lifecycle_lock());
        let allowed = authority.is_some()
            && crate::commands::read_chat_connector_authority(&app_state, &task_loupist_id)
                .is_ok_and(|current| current.sha256 == connector_seal);
        persist_terminal_with_drafts(
            &app_state.store,
            &on_event,
            &task_run_id,
            &thread_id,
            &task_message_id,
            text,
            trace,
            memory_revision.clone(),
            model,
            harness.clone(),
            progress,
            status,
            &BTreeMap::new(),
            draft_save.filter(|_| allowed),
        )
    };
    if aborted {
        let progress_snapshot =
            finish_chat_progress(&on_event, &task_run_id, &mut progress, now_ms(), true);
        let memories = capture
            .memories
            .try_lock()
            .map(|memories| memories.values().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let aborted_content = if content.trim().is_empty() {
            crate::domain::STOPPED_REPLY_CONTENT.to_owned()
        } else {
            content.clone()
        };
        let persist_result = durable_memory_trace(memories).and_then(|trace| {
            persist_interruption(
                aborted_content,
                trace,
                execution_model.clone(),
                progress_snapshot,
                ChatTerminalStatus::Aborted,
            )
        });
        match persist_result {
            Ok(_) => return,
            Err(error) => {
                on_event.set_failure_kind(ChatFailureKind::StoreFailed);
                failure = Some(error.message);
            }
        }
    } else if completed {
        let committed = Box::pin(commit_completed_turn(CompletedTurn {
            reply: &reply,
            task_loupist_id: &task_loupist_id,
            execution_model: &execution_model,
            capture: capture.as_ref(),
            runtime_settled,
            save_started_at_ms,
            progress: &mut progress,
            failure: &mut failure,
            content: std::mem::take(&mut content),
            instructions,
            sealed_cache: sealed_cache.as_ref().map(|(cache, _)| cache.clone()),
            task_pins: &task_pins,
            task_update_memory,
            should_generate_title,
            fallback_title: &fallback_title,
            chat_started_at,
            setup_ms,
            first_text_ms,
            answer_text_ms,
            generation_ms,
            resumed: sealed_cache.as_ref().is_some_and(|(_, resumed)| *resumed),
            token_usage,
        }))
        .await;
        if committed.is_break() {
            return;
        }
    }
    if let Some(reason) = failure.as_deref() {
        if on_event.failure_kind() == ChatFailureKind::Other {
            on_event.set_failure_kind(classify_turn_failure(
                &CommandError::internal(reason),
                ChatFailureKind::Other,
            ));
        }
        let keep_text = keeps_interrupted_text(on_event.failure_kind());
        let terminal_completion_claimed = terminal_completion_claimed
            || (keep_text
                && matches!(
                    app_state.claim_run_completion(&task_run_id, RunKind::Chat),
                    Ok(true)
                ));
        if keep_text && terminal_completion_claimed {
            if let Some(text) = interrupted_answer_text(has_interrupted_draft, &progress) {
                let settled = if content.is_empty() {
                    text.to_owned()
                } else {
                    format!("\n\n{text}")
                };
                content.push_str(&settled);
                publish_settled_answer(
                    &on_event,
                    &task_run_id,
                    &mut progress,
                    &mut commentary,
                    &settled,
                );
            }
        }
        progress.fail_plan();
        let progress_snapshot =
            finish_chat_progress(&on_event, &task_run_id, &mut progress, now_ms(), false);
        if terminal_completion_claimed {
            let text = if keep_text && !content.trim().is_empty() {
                &content
            } else {
                FAILED_CHAT_CONTENT
            };
            if keep_text
                && draft_save.is_some()
                && empty_memory_trace()
                    .and_then(|trace| {
                        persist_interruption(
                            text.to_owned(),
                            trace,
                            execution_model.clone(),
                            progress_snapshot.clone(),
                            ChatTerminalStatus::Error,
                        )
                    })
                    .is_ok()
            {
                return;
            }
            let _ = reply.failed_with_text(text, execution_model, progress_snapshot);
        } else {
            let _ = reply.failed_with_stop_precedence(execution_model, progress_snapshot);
        }
    }
}

pub(super) fn interrupted_answer_text(
    has_interrupted_draft: bool,
    progress: &ChatProgressProjection,
) -> Option<&str> {
    progress
        .live_commentary_text()
        .filter(|text| has_interrupted_draft && !text.trim().is_empty())
}

/// Borrowed view of a streamed turn while its processes stop.
struct SettleTurn<'a> {
    on_event: &'a ChatEventSink,
    task_run_id: &'a str,
    app_state: &'a AppState,
    task_loupist_id: &'a str,
    progress: &'a mut ChatProgressProjection,
    commentary: &'a mut CommentaryCoalescer,
    token_usage: AssistantTokenUsage,
    activity_recorder: ActivityRecorder,
    aborted: bool,
    completed: &'a mut bool,
    failure: &'a mut Option<String>,
    runtime: ChatTurnRuntime,
    capture: &'a ToolCapture,
    turn_resources: &'a mut ChatTurnResources,
    harness: &'a AgentHarnessSnapshot,
    execution_model: &'a ExecutionModelLock,
    task_use_memory: bool,
    task_update_memory: bool,
    envelope_compacted: bool,
}

/// Publishes pending narration, records usage and unfinished activity, then
/// stops Pi/Antigravity, the broker and MCP. Returns the optional Pi cache
/// and resumed flag when Pi settled cleanly.
async fn settle_turn_runtime(turn: SettleTurn<'_>) -> (Option<(PiSessionCache, bool)>, bool) {
    let SettleTurn {
        on_event,
        task_run_id,
        app_state,
        task_loupist_id,
        progress,
        commentary,
        token_usage,
        mut activity_recorder,
        aborted,
        completed,
        failure,
        runtime,
        capture,
        turn_resources,
        harness,
        execution_model,
        task_use_memory,
        task_update_memory,
        envelope_compacted,
    } = turn;

    // Abort, timeout, and failure leave the loop without waiting out the
    // narration window. Publish that text before runtime shutdown.
    publish_progress(on_event, task_run_id, progress, commentary);
    if token_usage.input > 0 || token_usage.output > 0 || token_usage.cache_read > 0 {
        if let Some((_, record)) = on_event
            .run_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
        {
            record.usage = token_usage.token_totals();
        }
    }
    let activity_settled = match tokio::time::timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || activity_recorder.finish_remaining(aborted, now_ms())),
    )
    .await
    {
        Ok(Ok(Ok(call_ids))) => {
            if !call_ids.is_empty() {
                for call_id in &call_ids {
                    progress.note_output(call_id);
                }
                publish_progress(on_event, task_run_id, progress, commentary);
            }
            true
        }
        Ok(Ok(Err(error))) => {
            *failure = Some(error.message);
            false
        }
        _ => {
            *failure = Some("Chat activity did not finish saving".into());
            false
        }
    };
    #[cfg(feature = "eval-harness")]
    if let (Some(capture), Some(reason)) = (&on_event.eval_pi_event, failure.as_deref()) {
        capture(
            &serde_json::json!({"type":"eval_error","message":crate::pi::e2e_failure_category(reason),"reason":reason}),
        );
    }
    #[cfg(any(debug_assertions, feature = "e2e"))]
    if let Some(reason) = failure.as_deref() {
        crate::pi::trace_e2e_failure("turn", reason);
    }
    match runtime {
        ChatTurnRuntime::Pi(pi_runtime) => {
            let super::launch::PiTurnRuntime {
                pi,
                mut pi_events,
                broker,
                cache_seal,
                resumed,
                ..
            } = *pi_runtime;
            let PiCacheSeal {
                connector_authority_cacheable: task_connector_authority_cacheable,
                connector_authority_sha256: task_connector_authority_sha256,
                runtime_policy_sha256,
                runtime_surface_sha256,
                derived_session_id: task_derived_session_id,
                sent_envelope_digest,
            } = cache_seal;
            // Warm replay skips SQLite's bounded, trust-aware bootstrap.
            let cache_entries = if *completed && !aborted && !capture.turn_taint.approval_tainted()
            {
                read_pi_entries(&pi, &mut pi_events, None).await.ok()
            } else {
                None
            };
            let pi_process_group_id = pi_process_group_id(&pi);
            let pi_stopped = if *completed && !aborted {
                pi.shutdown_settled().await
            } else {
                pi.shutdown(Duration::from_secs(2)).await
            }
            .is_ok();
            if !pi_stopped {
                if let Err(error) =
                    record_unconfirmed_pi_stop(turn_resources.pi_session(), pi_process_group_id)
                {
                    // Without a durable quarantine we cannot safely finalize this turn.
                    // Fail before committing, instead of appending an error after a saved reply.
                    on_event.set_failure_kind(ChatFailureKind::StoreFailed);
                    *completed = false;
                    *failure = Some(error.message);
                }
            }
            // A Pi child owns the JSONL. Only publish a cursor after it has
            // acknowledged a settled shutdown, otherwise a still-running child
            // could append after the cursor is sealed.
            let connector_authority_unchanged = cache_entries.is_some()
                && pi_stopped
                && task_connector_authority_cacheable
                && connector_authority_still_current(
                    app_state,
                    task_loupist_id,
                    &task_connector_authority_sha256,
                )
                .await;
            let sealed_cache = connector_authority_unchanged
                .then(|| {
                    cache_entries.and_then(|entries| {
                        let cache_scope = PiSessionCacheScope {
                            harness_digest: &harness.digest,
                            runtime_policy_sha256: &runtime_policy_sha256,
                            runtime_surface_sha256: &runtime_surface_sha256,
                            connector_authority_sha256: &task_connector_authority_sha256,
                            memory_access_enabled: task_use_memory,
                            memory_update_enabled: task_update_memory,
                            execution_model,
                        };
                        cache_from_entries(entries, &cache_scope, &task_derived_session_id).map(
                            |mut cache| {
                                cache.context_envelope_sha256 = sent_envelope_digest.clone();
                                cache.context_envelope_stale = envelope_compacted;
                                cache
                            },
                        )
                    })
                })
                .flatten();
            let broker_settled = broker.shutdown().await.is_ok();
            let mcp_settled = tokio::time::timeout(Duration::from_secs(10), capture.shutdown_mcp())
                .await
                .is_ok();
            // Pi owns the JSONL session file. Stop it before wiping an incomplete
            // run so a still-draining child cannot recreate a cache we just removed.
            if (aborted || !*completed) && pi_stopped {
                let _ = turn_resources.pi_session_mut().wipe();
            }
            let runtime_settled = activity_settled && broker_settled && mcp_settled && pi_stopped;
            let reusable = runtime_settled && !capture.turn_taint.approval_tainted();
            (
                sealed_cache.filter(|_| reusable).map(|c| (c, resumed)),
                runtime_settled,
            )
        }
        ChatTurnRuntime::AntigravityAcp {
            client, mcp_bridge, ..
        } => {
            let acp_stopped = tokio::time::timeout(
                Duration::from_secs(5),
                (*client).close(aborted || !*completed),
            )
            .await
            .is_ok_and(|res| res.is_ok());
            mcp_bridge.shutdown().await;
            let mcp_settled = tokio::time::timeout(Duration::from_secs(10), capture.shutdown_mcp())
                .await
                .is_ok();
            (None, activity_settled && mcp_settled && acp_stopped)
        }
    }
}

async fn connector_authority_still_current(state: &AppState, loupist_id: &str, seal: &str) -> bool {
    let state = state.clone();
    let loupist_id = loupist_id.to_owned();
    let seal = seal.to_owned();
    // Brief connector activity should leave a warm cache usable. A cold
    // cache is sufficient if the stamp cannot be confirmed in time.
    let budget = Duration::from_secs(2);
    let deadline = std::time::Instant::now() + budget;
    tokio::time::timeout(
        budget,
        tokio::task::spawn_blocking(move || {
            let _guard = loop {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                if let Some(guard) = crate::marketplace::try_connector_lifecycle_lock() {
                    break guard;
                }
                std::thread::sleep(remaining.min(Duration::from_millis(10)));
            };
            crate::store::bounded_chat_save(|| {
                crate::commands::read_chat_connector_authority(&state, &loupist_id)
            })
            .is_ok_and(|current| current.cacheable && current.sha256 == seal)
        }),
    )
    .await
    .is_ok_and(|result| result.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settled_research_notifies_for_an_answer_or_limit_and_skips_stop_and_empty_failure() {
        use ChatMessageStatus::{Aborted, Complete, Error};
        assert_eq!(
            research_notification_text(Complete, false, "Report"),
            Some("Report")
        );
        assert_eq!(
            research_notification_text(Aborted, true, "Findings"),
            Some("Findings")
        );
        assert_eq!(research_notification_text(Aborted, false, "Draft"), None);
        assert_eq!(research_notification_text(Error, false, "   "), None);
        assert_eq!(
            research_notification_text(Error, false, FAILED_CHAT_CONTENT),
            None
        );
        assert_eq!(
            research_notification_text(Error, false, "Recovered commentary"),
            Some("Recovered commentary")
        );
    }
}
