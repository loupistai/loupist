//! Launch phase: start the tool broker, build the turn envelope, launch or
//! resume Pi and send the prompt. Every exit before Pi accepts the prompt
//! stops what already started and records the reply as failed or stopped.
use super::setup::{AdmittedChatTurn, TurnEnvelopeInputs};
use super::*;
use crate::{
    broker::ToolBrokerHandle,
    chat::activity::ActivityRecorder,
    domain::{ChatSession, LoupistProfile},
};

const PENDING_ATTENTION_HINT: &str = "Items are waiting in Needs you. When the user approves, changes, answers, cancels or replaces one (such as \"turn it on\", \"change it to 8am and turn it on\", \"cancel that\" or \"just check it once now\"), call attention_list first.";

/// A card a tool call shows while it waits for the user.
pub(super) enum CardUpdate {
    Approval(crate::chat::approvals::ChatApproval),
    Question(crate::chat::questions::ChatQuestion),
}

pub(super) type CardReceiver = tokio::sync::mpsc::UnboundedReceiver<(Option<String>, CardUpdate)>;

pub(super) struct PiTurnRuntime {
    pub(super) pi: PiProcess,
    pub(super) pi_events: tokio::sync::broadcast::Receiver<PiEvent>,
    pub(super) broker: ToolBrokerHandle,
    pub(super) cache_seal: PiCacheSeal,
    pub(super) prompt_request_id: u64,
    pub(super) resumed: bool,
}

pub(super) enum ChatTurnRuntime {
    Pi(Box<PiTurnRuntime>),
    AntigravityAcp {
        client: Box<crate::commands::provider_runtimes::google::Client>,
        mcp_bridge: crate::mcp_bridge::McpBridgeHandle,
        prompt_blocks: Vec<crate::commands::provider_runtimes::acp::AcpPromptBlock>,
    },
}

pub(super) struct CaptureBundle {
    pub capture: Arc<ToolCapture>,
    pub result_rx: std::sync::mpsc::Receiver<(String, String)>,
    pub entity_rx: std::sync::mpsc::Receiver<(String, Vec<String>)>,
    pub card_rx: CardReceiver,
}

pub(super) struct CaptureSetupParams<'a> {
    pub state: &'a AppState,
    pub profile: &'a LoupistProfile,
    pub run_id: &'a str,
    pub request: &'a ChatSendRequest,
    pub chat: &'a ChatSession,
    pub assistant_message_id: &'a str,
    pub user_message_id: &'a str,
    pub reset_witness: crate::knowledge::memory_reset::ResetWitness,
    pub surface: &'a crate::chat::surface::ChatSurface,
    pub host_handoff: bool,
    pub untrusted_context: bool,
    pub retained_handoff_text: bool,
    pub handoff_trust: Option<&'a crate::chat::handoff::HandoffTrust>,
    pub has_attachments_or_images: bool,
    pub envelope: &'a TurnEnvelopeInputs,
    pub native_roots: crate::agent_harness::native_policy::NativeRoots,
    pub scratch_dir: &'a Path,
    pub saved_keys_needing_permission: &'a std::collections::BTreeSet<String>,
    pub web_search_policy: crate::web::WebSearchPolicy,
    pub provider: &'a str,
    pub execution_model: &'a ExecutionModelLock,
    pub on_event: &'a ChatEventSink,
    pub cancel: tokio::sync::watch::Receiver<bool>,
}

/// Launch → stream → finalize: the live turn that the spawned task owns.
///
/// Fields follow the order in which the turn task first used each value.
/// Finalize binds them in reverse, so once the reply is terminal they drop
/// in this order: the sink and the Stop/steer channels before the tool
/// capture, and the run lease (turn resources) after it.
pub(super) struct LaunchedChatTurn {
    pub connector_seal: String,
    pub progress_started_at_ms: i64,
    pub provider_wait_started_at: Instant,
    pub provider_idle_timeout: Duration,
    pub result_links: std::sync::mpsc::Receiver<(String, String)>,
    pub on_event: ChatEventSink,
    pub run_id: String,
    pub entity_links: std::sync::mpsc::Receiver<(String, Vec<String>)>,
    pub card_rx: CardReceiver,
    pub cancel: tokio::sync::watch::Receiver<bool>,
    pub runtime: ChatTurnRuntime,
    pub chat_controls: ChatControlReceiver,
    pub activity_recorder: ActivityRecorder,
    pub capture: Arc<ToolCapture>,
    pub app_state: AppState,
    pub loupist_id: String,
    pub thread_id: String,
    pub chat_started_at: Instant,
    pub setup_ms: u64,
    pub turn_resources: ChatTurnResources,
    pub harness: AgentHarnessSnapshot,
    pub use_memory: bool,
    pub update_memory: bool,
    pub execution_model: ExecutionModelLock,
    pub message_id: String,
    pub memory_revision: Option<String>,
    pub should_generate_title: bool,
    pub fallback_title: String,
    pub continue_plan_path: Option<String>,
    pub pins: Vec<crate::commands::ChatKnowledgePin>,
    /// What one Auto retry needs after a 404 `model_not_found`; spent once.
    pub gone_retry: Option<Box<super::model_gone::GoneRetrySeed>>,
    /// The first attempt's progress when the turn runs again on Auto.
    pub carried_progress: Option<ChatProgressProjection>,
}

/// What this turn's Pi JSONL must still match before a later turn resumes it.
pub(super) struct PiCacheSeal {
    pub connector_authority_cacheable: bool,
    pub connector_authority_sha256: String,
    pub runtime_policy_sha256: String,
    pub runtime_surface_sha256: String,
    pub derived_session_id: String,
    pub sent_envelope_digest: String,
}

/// Copy the scheduled run's change-feed bounds onto the turn. An id that is
/// not a scheduled run, and a store read that fails, leave both fields unset.
pub(super) fn bind_scheduled_run_context(
    capture: &mut ToolCapture,
    state: &AppState,
    loupist_id: &str,
    run_id: &str,
) {
    let Some(context) = crate::scheduled_tasks::scheduled_run_context(state, loupist_id, run_id)
        .ok()
        .flatten()
    else {
        return;
    };
    capture.previous_run_started_at_ms = Some(context.previous_run_started_at_ms);
    capture.first_run = context.first_run;
}

/// `Break` means the reply already ended (failed, or stopped first) and was
/// recorded; the user turn stays durable either way.
pub(super) async fn launch_chat_turn(
    turn: AdmittedChatTurn,
    state: &AppState,
) -> Result<ControlFlow<RunStarted, LaunchedChatTurn>, CommandError> {
    // Bound in setup's creation order: an early exit drops the turn resources
    // first and the sink last, as when setup and launch were one function.
    let AdmittedChatTurn {
        memo_on_early_exit,
        from_bot_inbox,
        #[cfg(feature = "eval-harness")]
        pi_agent_data_dir,
        request,
        on_event,
        surface,
        host_handoff,
        untrusted_context,
        handoff_trust,
        retained_handoff_text,
        chat_started_at,
        run_id,
        chat_controls,
        mut cancel,
        progress_started_at_ms,
        reset_witness,
        prompt,
        prepared_attachments,
        pi_artifacts,
        configured_model,
        profile,
        execution,
        preopened_acp,
        skill_files,
        connector_authority,
        web_search_policy,
        bound_workspace: _bound_workspace,
        runtime_policy_sha256,
        runtime_surface_sha256,
        policy,
        native_roots,
        host_context,
        harness,
        chat_attachments,
        mut chat,
        had_prior_messages,
        mut envelope,
        activity_recorder,
        memory_revision,
        mut turn_resources,
        user_message_id,
        current_prompt,
        current_image_bytes,
        current_pi_images,
        intended_cache,
        should_generate_title,
        continue_plan_path,
        continue_title,
        assistant_message_id,
    } = turn;
    let reply = TerminalReply {
        state,
        on_event: &on_event,
        run_id: &run_id,
        loupist_id: &chat.loupist_id,
        thread_id: &chat.id,
        message_id: &assistant_message_id,
        memory_revision: &memory_revision,
        harness: &harness,
    };

    let pi_execution = match execution {
        crate::app::ResolvedExecution::AntigravityAcp { .. } => {
            let pre = *preopened_acp
                .ok_or_else(|| CommandError::internal("Antigravity ACP turn was not preopened"))?;
            let is_handoff = handoff_trust.is_some();
            let defer_bot_replies = surface.is_bot();
            let rendered_turn_envelope = agent_harness::render_turn_context(&pre.turn_envelope);
            let mut historical_images = Vec::new();
            let history_slice = &chat.messages[..chat.messages.len().saturating_sub(1)];
            let acp_prompt = match crate::commands::attachments::pi_chat_turn_prompt_with_material(
                &current_prompt,
                &rendered_turn_envelope,
                is_handoff,
                Some(ColdChatBootstrap {
                    attachments_root: &chat_attachments,
                    thread_id: &chat.id,
                    history: history_slice,
                    defer_bot_replies,
                    current_image_bytes,
                    current_image_count: current_pi_images.len(),
                    historical_images: &mut historical_images,
                }),
            ) {
                Ok((prompt, material)) => {
                    material.admit(&pre.capture);
                    prompt
                }
                Err(error) => {
                    on_event.set_failure_kind(classify_turn_failure(
                        &CommandError::internal(error.to_string()),
                        ChatFailureKind::ProtocolError,
                    ));
                    let exec_model = pre.execution_model.clone();
                    pre.close(true).await;
                    return Ok(ControlFlow::Break(
                        reply.failed_with_stop_precedence(exec_model, None),
                    ));
                }
            };
            #[cfg(feature = "eval-harness")]
            if let Some(observe) = &on_event.eval_pi_event {
                let language = if pre.language == "system" {
                    crate::briefings::system_language()
                } else {
                    pre.language.clone()
                };
                observe(&serde_json::json!({
                    "type": "eval_admission",
                    "run_id": run_id,
                    "thread_id": request.thread_id,
                    "surface": surface.name(),
                    "prompt": (!surface.interactive()).then_some(&current_prompt),
                    "resolved_appearance": language,
                    "display_currency": pre.display_currency,
                    "interface_name_count": pre.trace_payload["interface"]["names"]
                        .as_object()
                        .map_or(0, |names| names.len()),
                    "resumed": false,
                }));
            }
            let mut images = historical_images;
            images.extend(current_pi_images);
            let prompt_blocks = super::acp_launch::build_acp_prompt_blocks(acp_prompt, images);
            let setup_ms = elapsed_millis(chat_started_at);
            #[cfg(feature = "e2e")]
            eprintln!("Loupist E2E Chat diagnostic: phase=prompt category=sent");
            let provider_wait_started_at = Instant::now();
            let provider_idle_timeout = crate::pi::PI_HTTP_IDLE_TIMEOUT;
            #[cfg(test)]
            let provider_idle_timeout = on_event
                .provider_idle_timeout
                .unwrap_or(provider_idle_timeout);
            if *cancel.borrow() {
                let exec_model = pre.execution_model.clone();
                pre.close(true).await;
                return Ok(ControlFlow::Break(
                    reply.failed_with_stop_precedence(exec_model, None),
                ));
            }
            let fallback_title = continue_title.unwrap_or_else(|| {
                fallback_request_title(
                    &prompt,
                    if prompt.is_empty() {
                        Some(prepared_attachments[0].record.filename.as_str())
                    } else {
                        None
                    },
                )
            });
            let _ = &envelope;
            let _ = &skill_files;
            let _ = &connector_authority;
            let _ = &web_search_policy;
            let _ = &runtime_policy_sha256;
            let _ = &runtime_surface_sha256;
            let _ = &policy;
            let _ = &native_roots;
            let _ = &host_context;
            let _ = &had_prior_messages;
            let _ = &intended_cache;
            let _ = &from_bot_inbox;
            memo_on_early_exit.launched();
            return Ok(ControlFlow::Continue(LaunchedChatTurn {
                connector_seal: connector_authority.sha256,
                progress_started_at_ms,
                provider_wait_started_at,
                provider_idle_timeout,
                result_links: pre.result_links,
                on_event,
                run_id,
                entity_links: pre.entity_links,
                card_rx: pre.card_rx,
                cancel,
                runtime: ChatTurnRuntime::AntigravityAcp {
                    client: Box::new(pre.client),
                    mcp_bridge: pre.mcp_bridge,
                    prompt_blocks,
                },
                chat_controls,
                activity_recorder,
                capture: pre.capture,
                app_state: state.clone(),
                loupist_id: profile.id,
                thread_id: chat.id,
                chat_started_at,
                setup_ms,
                turn_resources,
                harness,
                use_memory: request.use_memory,
                update_memory: request.update_memory,
                execution_model: pre.execution_model,
                message_id: assistant_message_id,
                memory_revision,
                should_generate_title,
                fallback_title,
                continue_plan_path,
                pins: request.pins,
                gone_retry: None,
                carried_progress: None,
            }));
        }
        crate::app::ResolvedExecution::Pi(pi_execution) => *pi_execution,
    };

    let pi_artifacts = pi_artifacts.ok_or_else(|| CommandError::unavailable("pi"))?;
    let broker_socket =
        tool_broker_endpoint(state.artifacts.broker_dir.join(format!("{run_id}.sock")));
    agent_harness::interface::resolve_language(&mut envelope.appearance.language);
    let execution_model_lock = pi_execution.model_lock();
    let CaptureBundle {
        capture,
        result_rx,
        entity_rx,
        card_rx,
    } = build_turn_capture(CaptureSetupParams {
        state,
        profile: &profile,
        run_id: &run_id,
        request: &request,
        chat: &chat,
        assistant_message_id: &assistant_message_id,
        user_message_id: &user_message_id,
        reset_witness,
        surface: &surface,
        host_handoff,
        untrusted_context,
        retained_handoff_text,
        handoff_trust: handoff_trust.as_ref(),
        has_attachments_or_images: !prepared_attachments.is_empty()
            || !current_pi_images.is_empty(),
        envelope: &envelope,
        native_roots,
        scratch_dir: turn_resources.run_scratch_path(),
        saved_keys_needing_permission: &connector_authority.saved_keys_needing_permission,
        web_search_policy,
        provider: &configured_model.provider,
        execution_model: &execution_model_lock,
        on_event: &on_event,
        cancel: cancel.clone(),
    });
    let app_state = state.clone();
    let executor = Arc::new(AppToolExecutor {
        state: app_state.clone(),
        capture: capture.clone(),
        loupist_id: profile.id.clone(),
        capability_ids: harness.capability_ids.iter().cloned().collect(),
    });
    let broker = match start_tool_broker(broker_socket.clone(), policy, executor).await {
        Ok(broker) => broker,
        Err(_) => {
            on_event.set_failure_kind(ChatFailureKind::ProtocolError);
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(pi_execution.model_lock(), None),
            ));
        }
    };
    if *cancel.borrow() {
        let _ = broker.shutdown().await;
        return Ok(ControlFlow::Break(
            reply.failed_with_stop_precedence(pi_execution.model_lock(), None),
        ));
    }
    #[cfg(feature = "eval-harness")]
    let eval_appearance = envelope.appearance.clone();
    let turn_envelope = match Box::pin(build_turn_envelope(
        envelope,
        state,
        &profile,
        request.use_memory,
        &surface,
        &capture,
    ))
    .await
    {
        Ok(envelope) => envelope,
        Err(error) => {
            on_event.set_failure_kind(classify_turn_failure(&error, ChatFailureKind::StoreFailed));
            let _ = broker.shutdown().await;
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(pi_execution.model_lock(), None),
            ));
        }
    };
    let mut pi_config = chat_pi_launch_config(
        &pi_artifacts,
        &state.artifacts.app_data_dir,
        &profile.id,
        &run_id,
        broker_socket,
        broker.token().to_owned(),
        turn_resources.pi_session(),
    );
    pi_config.pi_settings = pi_execution.pi_settings.clone();
    #[cfg(feature = "eval-harness")]
    {
        pi_config.agent_data_dir = pi_agent_data_dir;
    }
    #[cfg(any(test, feature = "e2e"))]
    let pi_config = match crate::app::with_live_pi_agent_data_dir_override(pi_config) {
        Ok(config) => config,
        Err(_) => {
            on_event.set_failure_kind(ChatFailureKind::ProtocolError);
            let _ = broker.shutdown().await;
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(pi_execution.model_lock(), None),
            ));
        }
    };
    let is_handoff = handoff_trust.is_some();
    let defer_bot_replies = surface.is_bot();
    let turn_envelope =
        crate::commands::attachments::attach_handoff_note(&turn_envelope, chat.messages.last());
    let previous_reply = chat
        .messages
        .iter()
        .rev()
        .find(|message| message.role == ChatRole::Assistant)
        .filter(|message| {
            !defer_bot_replies || !crate::commands::attachments::defer_bot_history_reply(message)
        });
    let turn_envelope = agent_harness::attach_unlinked_figures(&turn_envelope, previous_reply);
    let turn_envelope = if let Some(limit) =
        crate::runs::budget::for_chat(&profile.id, &chat.id).and_then(|budget| budget.time_limit())
    {
        agent_harness::attach_deep_research_budget(
            &turn_envelope,
            limit.limit_minutes(),
            limit.grace_minutes(),
            continue_plan_path.as_deref(),
        )
    } else {
        turn_envelope
    };
    let turn_envelope = if let Some(path) = &continue_plan_path {
        let mut fields: Value = serde_json::from_str(&turn_envelope).map_err(map_internal)?;
        fields[agent_harness::DEEP_RESEARCH_CONTINUE_BLOCK] =
            serde_json::json!({"active_plan_path": path});
        fields.to_string()
    } else {
        turn_envelope
    };
    let pi_config = match pi_config
        .with_skills(skill_files)
        .and_then(|config| config.with_host_context(host_context))
        .and_then(|config| {
            let continuation = pi_chat_turn_prompt(
                &current_prompt,
                &agent_harness::render_turn_context(&turn_envelope),
                is_handoff,
                None,
            )
            .map_err(|_| crate::pi::PiError::InvalidLaunchValue)?;
            config.with_continuation_prompt(continuation)
        }) {
        Ok(config) => config,
        Err(error) => {
            on_event.set_failure_kind(classify_turn_failure(
                &CommandError::internal(error.to_string()),
                ChatFailureKind::ProtocolError,
            ));
            let _ = broker.shutdown().await;
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(pi_execution.model_lock(), None),
            ));
        }
    };
    let previous_envelope_digest = intended_cache.as_ref().and_then(|cache| {
        (!cache.context_envelope_stale && !cache.context_envelope_sha256.is_empty())
            .then(|| cache.context_envelope_sha256.clone())
    });
    let resume = select_chat_pi_resume(
        intended_cache,
        had_prior_messages,
        turn_resources.pi_session().pi_session_id(),
        || uuid::Uuid::new_v4().to_string(),
    );
    let (pi, pi_events, execution_model, session_state, resumed) = match Box::pin(
        launch_chat_pi_resuming(
            pi_config.clone(),
            &pi_execution,
            turn_resources.pi_session_mut(),
            resume,
            &mut cancel,
        ),
    )
    .await
    {
        Ok(launched) => launched,
        Err(_error) => {
            on_event.set_failure_kind(classify_turn_failure(&_error, ChatFailureKind::PiExited));
            #[cfg(feature = "eval-harness")]
            if let Some(capture) = &on_event.eval_pi_event {
                // Pi failed before the prompt was sent, so no model call ran.
                capture(
                    &serde_json::json!({"type":"eval_error","phase":"launch","code":_error.code,"message":crate::pi::e2e_failure_category(&_error.message),"reason":_error.message}),
                );
            }
            #[cfg(feature = "e2e")]
            if _error.code != "chat_cancelled" {
                crate::pi::trace_e2e_failure("launch", &_error.message);
            }
            let _ = broker.shutdown().await;
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(pi_execution.model_lock(), None),
            ));
        }
    };
    let full_turn_envelope = turn_envelope;
    let mut historical_images = Vec::new();
    let (turn_envelope, sent_envelope_digest) = agent_harness::maybe_abbreviate_envelope(
        &full_turn_envelope,
        previous_envelope_digest.as_deref(),
        resumed,
    );
    let turn_envelope = agent_harness::render_turn_context(&turn_envelope);
    let pi_prompt = match crate::commands::attachments::pi_chat_turn_prompt_with_material(
        &current_prompt,
        &turn_envelope,
        is_handoff,
        (!resumed).then_some(ColdChatBootstrap {
            attachments_root: &chat_attachments,
            thread_id: &chat.id,
            history: &chat.messages[..chat.messages.len().saturating_sub(1)],
            defer_bot_replies,
            current_image_bytes,
            current_image_count: current_pi_images.len(),
            historical_images: &mut historical_images,
        }),
    ) {
        Ok((prompt, material)) => {
            material.admit(&capture);
            prompt
        }
        Err(error) => {
            on_event.set_failure_kind(classify_turn_failure(
                &CommandError::internal(error.to_string()),
                ChatFailureKind::ProtocolError,
            ));
            let _ = shutdown_failed_chat_setup(pi, turn_resources.pi_session_mut()).await;
            let _ = broker.shutdown().await;
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(execution_model, None),
            ));
        }
    };
    let historical_image_count = historical_images.len();
    let mut pi_images = historical_images;
    pi_images.extend(current_pi_images);
    if *cancel.borrow() {
        let _ = shutdown_failed_chat_setup(pi, turn_resources.pi_session_mut()).await;
        let _ = broker.shutdown().await;
        return Ok(ControlFlow::Break(
            reply.failed_with_stop_precedence(execution_model, None),
        ));
    }
    let prompt_request_id = match pi.prompt_with_images(&pi_prompt, &pi_images).await {
        Ok(id) => id,
        Err(error) => {
            on_event.set_failure_kind(classify_turn_failure(
                &CommandError::internal(error.to_string()),
                ChatFailureKind::ProtocolError,
            ));
            let _ = shutdown_failed_chat_setup(pi, turn_resources.pi_session_mut()).await;
            let _ = broker.shutdown().await;
            return Ok(ControlFlow::Break(
                reply.failed_with_stop_precedence(execution_model, None),
            ));
        }
    };
    #[cfg(feature = "eval-harness")]
    if let Some(observe) = &on_event.eval_pi_event {
        let language = if eval_appearance.language == "system" {
            crate::briefings::system_language()
        } else {
            eval_appearance.language
        };
        let sent: Value = serde_json::from_str(&turn_envelope).expect("rendered turn envelope");
        observe(&serde_json::json!({
            "type": "eval_admission",
            "run_id": run_id,
            "thread_id": request.thread_id,
            "surface": surface.name(),
            "prompt": (!surface.interactive()).then_some(&current_prompt),
            "resolved_appearance": language,
            "display_currency": eval_appearance.display_currency,
            "interface_name_count": sent["interface"]["names"].as_object().map_or(0, |names| names.len()),
            "resumed": resumed,
        }));
    }
    let setup_ms = elapsed_millis(chat_started_at);
    #[cfg(feature = "e2e")]
    eprintln!("Loupist E2E Chat diagnostic: phase=prompt category=sent");
    let provider_wait_started_at = Instant::now();
    let provider_idle_timeout = crate::pi::PI_HTTP_IDLE_TIMEOUT;
    #[cfg(test)]
    let provider_idle_timeout = on_event
        .provider_idle_timeout
        .unwrap_or(provider_idle_timeout);
    if *cancel.borrow() {
        let _ = pi.abort().await;
        let _ = shutdown_failed_chat_setup(pi, turn_resources.pi_session_mut()).await;
        let _ = broker.shutdown().await;
        return Ok(ControlFlow::Break(
            reply.failed_with_stop_precedence(execution_model, None),
        ));
    }
    let task_run_id = run_id.clone();
    let thread_id = chat.id.clone();
    let task_message_id = assistant_message_id.clone();
    let task_loupist_id = profile.id.clone();
    let task_use_memory = request.use_memory;
    let task_update_memory = request.update_memory;
    let task_pins = request.pins.clone();
    // The turn no longer needs its input buffers after prompt submission.
    // Retain them for the exceptional model-gone retry without copying the
    // entire transcript or base64 image strings on every turn.
    let mut history = std::mem::take(&mut chat.messages);
    history.pop();
    let gone_retry = (!from_bot_inbox && !host_handoff).then(|| {
        Box::new(super::model_gone::GoneRetrySeed {
            pi_config,
            turn_envelope: full_turn_envelope,
            current_prompt,
            chat_id: chat.id.clone(),
            history,
            defer_bot_replies,
            chat_attachments,
            current_image_bytes,
            current_pi_images: pi_images.split_off(historical_image_count),
        })
    });
    let task_connector_authority_sha256 = connector_authority.sha256;
    let task_connector_authority_cacheable = connector_authority.cacheable;
    let task_derived_session_id = session_state.session_id;
    let fallback_title = continue_title.unwrap_or_else(|| {
        fallback_request_title(
            &prompt,
            if prompt.is_empty() {
                Some(prepared_attachments[0].record.filename.as_str())
            } else {
                None
            },
        )
    });
    memo_on_early_exit.launched();
    Ok(ControlFlow::Continue(LaunchedChatTurn {
        connector_seal: task_connector_authority_sha256.clone(),
        progress_started_at_ms,
        provider_wait_started_at,
        provider_idle_timeout,
        result_links: result_rx,
        on_event,
        run_id: task_run_id,
        entity_links: entity_rx,
        card_rx,
        cancel,
        runtime: ChatTurnRuntime::Pi(Box::new(PiTurnRuntime {
            pi,
            pi_events,
            broker,
            cache_seal: PiCacheSeal {
                connector_authority_cacheable: task_connector_authority_cacheable,
                connector_authority_sha256: task_connector_authority_sha256,
                runtime_policy_sha256,
                runtime_surface_sha256,
                derived_session_id: task_derived_session_id,
                sent_envelope_digest,
            },
            prompt_request_id,
            resumed,
        })),
        chat_controls,
        activity_recorder,
        capture,
        app_state,
        loupist_id: task_loupist_id,
        thread_id,
        chat_started_at,
        setup_ms,
        turn_resources,
        harness,
        use_memory: task_use_memory,
        update_memory: task_update_memory,
        execution_model,
        message_id: task_message_id,
        memory_revision,
        should_generate_title,
        fallback_title,
        continue_plan_path,
        pins: task_pins,
        gone_retry,
        carried_progress: None,
    }))
}

pub(super) fn build_turn_capture(params: CaptureSetupParams<'_>) -> CaptureBundle {
    let CaptureSetupParams {
        state,
        profile,
        run_id,
        request,
        chat,
        assistant_message_id,
        user_message_id,
        reset_witness,
        surface,
        host_handoff,
        untrusted_context,
        retained_handoff_text,
        handoff_trust,
        has_attachments_or_images,
        envelope,
        native_roots,
        scratch_dir,
        saved_keys_needing_permission,
        web_search_policy,
        provider,
        execution_model,
        on_event,
        cancel,
    } = params;
    let result_links = std::sync::mpsc::channel::<(String, String)>();
    let entity_links = std::sync::mpsc::channel::<(String, Vec<String>)>();
    // Approval and question cards wake the run loop even while a tool waits and no Pi event arrives.
    let (card_tx, card_rx) = tokio::sync::mpsc::unbounded_channel::<(Option<String>, CardUpdate)>();
    let mut capture = ToolCapture::for_chat(assistant_message_id.to_owned());
    capture.reset_witness = Some(reset_witness);
    let budget = crate::runs::budget::for_chat(&profile.id, &chat.id);
    let learning = budget.as_ref().and_then(|budget| budget.learning());
    // A store miss leaves the bounds unset so this run still starts.
    bind_scheduled_run_context(&mut capture, state, &profile.id, run_id);
    capture.unattended_run_id = (!surface.interactive()).then(|| run_id.to_owned());
    capture.surface = Some(surface.clone());
    capture.host_handoff = host_handoff;
    if has_attachments_or_images {
        capture.turn_taint.mark_approval_tainted();
    }
    capture.interface_locale = surface.interactive().then(|| {
        agent_harness::interface::InterfaceLocale::from_language(&envelope.appearance.language)
    });
    capture.price_setup_connect_failed = on_event.price_setup_connect_failed.clone();
    capture.tool_trace = on_event.tool_trace.clone();
    // A previous run's summary from an answer that read third-party text
    // arrives delimited and raises the tier, as `chat_history` returns it.
    capture.admit_untrusted_context(
        untrusted_context
            || learning.is_some_and(|learning| learning.untrusted)
            || retained_handoff_text
            || envelope.trigger.is_some()
            || chat
                .messages
                .iter()
                .any(crate::domain::ChatMessage::has_trigger_card)
            || handoff_trust.is_some_and(|trust| trust.untrusted())
            || envelope
                .previous_run
                .as_ref()
                .is_some_and(|run| run.untrusted),
    );
    if let Some(trust) = envelope
        .trigger
        .as_ref()
        .and_then(|check| check.custom_trust.as_ref())
    {
        trust.restore_custom(&capture.turn_taint);
    }
    if let Some(trust) = handoff_trust {
        trust.restore_custom(&capture.turn_taint);
    }
    capture.native = crate::commands::tool_executor::NativeGate::for_turn(native_roots);
    #[cfg(feature = "eval-harness")]
    {
        capture.eval_native_read = on_event.eval_native_read.clone();
    }
    // Sites the user names stay readable after third-party text arrives.
    // URLs in untrusted context do not confer the same authority.
    if !untrusted_context
        && chat
            .messages
            .last()
            .is_none_or(|message| message.handoff_action.is_none())
    {
        capture.turn_taint.note_user_text(&request.prompt);
    }
    capture.tool_refusals = on_event.tool_refusals.clone();
    capture.bound_chat_id = Some(chat.id.clone());
    capture.chat_run_id = Some(request.run_id.clone());
    capture.file_labels = crate::chat::local_files::FileLabels::for_chat(chat);
    capture.opening_task_id = chat
        .opening_scheduled_turn()
        .map(|turn| turn.task_id.clone());
    capture.turn_as_of = request.as_of.clone();
    capture.principle_user_message_id = Some(user_message_id.to_owned());
    capture.bot_memory_review = envelope
        .bot_memory
        .as_ref()
        .map(|memory| memory.reviewed.clone())
        .unwrap_or_default();
    capture.bot_memory_basis = surface.is_bot().then(|| chat.bot_memory.clone());
    if surface.is_bot() {
        let model = execution_model.clone();
        match crate::commands::workspace_ui::composer_model::for_bot_request(
            state,
            &profile.id,
            &request.model_profile_id,
            &model,
        ) {
            Ok(selection) => capture
                .research_handoffs
                .get_mut()
                .bind_model(model, selection),
            Err(error) => {
                eprintln!("Could not verify the Bot composer selection for research ({error})")
            }
        }
    }
    capture.schedule_context = Some(crate::commands::tool_executor::schedules::ScheduleContext {
        model_profile_id: request.model_profile_id.clone(),
        thinking_level: request.thinking_level.clone(),
        run_options: request.run_options.clone(),
        use_memory: request.use_memory,
        update_memory: request.update_memory,
    });
    let schedule_sink = on_event.clone();
    let schedule_run_id = run_id.to_owned();
    capture.schedule_sink = Some(Arc::new(move |receipt| {
        let _ = schedule_sink.send(ChatStreamEvent::Schedule {
            run_id: schedule_run_id.clone(),
            receipt,
        });
    }));
    let evidence_event_sink = on_event.clone();
    let evidence_run_id = run_id.to_owned();
    let result_link_tx = result_links.0.clone();
    capture.evidence_sink = Some(Arc::new(move |evidence, call_id| {
        if let Some(call_id) = call_id {
            let _ = result_link_tx.send((call_id, evidence.snapshot.id.clone()));
        }
        let _ = evidence_event_sink.send(ChatStreamEvent::Evidence {
            run_id: evidence_run_id.clone(),
            evidence: Box::new(evidence),
        });
    }));
    let artifact_event_sink = on_event.clone();
    let artifact_run_id = run_id.to_owned();
    capture.artifact_sink = Some(Arc::new(move |view| {
        let _ = artifact_event_sink.send(ChatStreamEvent::ArtifactStaged {
            run_id: artifact_run_id.clone(),
            view: Box::new(view),
        });
    }));
    let entity_link_tx = entity_links.0.clone();
    capture.entity_sink = Some(Arc::new(move |call_id, ids| {
        let _ = entity_link_tx.send((call_id, ids));
    }));
    let approval_tx = card_tx.clone();
    capture.approval_sink = Some(Arc::new(move |call_id, approval| {
        let _ = approval_tx.send((call_id, CardUpdate::Approval(approval)));
    }));
    if !host_handoff {
        capture.question_sink = Some(Arc::new(move |call_id, question| {
            let _ = card_tx.send((call_id, CardUpdate::Question(question)));
        }));
    }
    capture.mcp_scratch_root = Some(scratch_dir.join("mcp"));
    capture.saved_keys_needing_permission = saved_keys_needing_permission.clone();
    capture.mcp_pool = Some(state.mcp_pool.clone());
    capture.web_search_policy = web_search_policy;
    capture.set_chat_provider(provider);
    capture.search_cancel = crate::web::SearchCancel::from_watch(cancel);
    CaptureBundle {
        capture: Arc::new(capture),
        result_rx: result_links.1,
        entity_rx: entity_links.1,
        card_rx,
    }
}

/// Renders the per-turn context envelope sent with the prompt: live time, the
/// Memory index and charter, selected references, working notes, the Journal,
/// the selected artifact, principles and the Loupist's voice. The charter
/// delivery and principle context are admitted into `capture` here, before
/// Pi starts.
pub(super) async fn build_turn_envelope(
    inputs: TurnEnvelopeInputs,
    state: &AppState,
    profile: &LoupistProfile,
    use_memory: bool,
    surface: &crate::chat::surface::ChatSurface,
    capture: &ToolCapture,
) -> Result<String, CommandError> {
    let TurnEnvelopeInputs {
        appearance,
        mentioned_connections,
        selected_artifact,
        host_memory,
        followed,
        selected_references,
        working_context,
        bot_memory,
        standing_preferences,
        left_out,
        previous_run,
        trigger,
        current_message,
    } = inputs;
    capture.note_left_out(left_out);
    let (learned_index, charter, charter_read_ref) = if let Some(memory) = &host_memory {
        let learned_index = memory
            .entries
            .iter()
            .map(|entry| agent_harness::LearnedMemoryIndexEntry {
                id: entry.id.clone(),
                title: entry.title.clone(),
                summary: entry.summary.clone(),
                as_of: entry.as_of.clone(),
                kind: match entry.kind.as_str() {
                    "lens" => "Lens".to_string(),
                    "world" => "World".to_string(),
                    other => other.to_string(),
                },
                lens_kind: entry.lens_kind.map(|kind| kind.as_str().to_string()),
                sections: entry.lens_kind.map(|_| entry.sections),
                names: entry.map_names.clone(),
            })
            .collect::<Vec<_>>();
        let charter = memory
            .charter
            .clone()
            .filter(|body| !body.trim().is_empty());
        // Prompt injection is admitted here, before Pi starts. It is not a tool ACK.
        // A later research cite of charter_read_ref records this body, not a later read.
        if let (Some(_), Some(staged)) = (&charter, memory.charter_delivery.clone()) {
            if let Some(receipt) = staged.lens_receipt("context") {
                capture.context_lens_receipts.lock().await.push(receipt);
            }
            capture.context_reads.lock().await.push(staged);
        }
        capture.principle_context.lock().await.extend(
            memory
                .principles
                .iter()
                .map(|p| (p.record_id.clone(), p.revision_id.clone())),
        );
        // The user's rules and perspective must not leave in a URL after
        // third-party text arrives.
        for principle in &memory.principles {
            capture
                .turn_taint
                .protect_private_text(&principle.statement);
        }
        if let Some(charter) = &charter {
            capture.turn_taint.protect_private_text(charter);
        }
        if memory.shared_pauses {
            // A shared item accepted despite a scan finding pauses commands this turn.
            capture.turn_taint.mark_untrusted_text();
            capture.tool_trace.mark_untrusted_text();
        }
        (learned_index, charter, memory.charter_read_ref.clone())
    } else {
        (Vec::new(), None, None)
    };
    let lens_catalog = host_memory
        .as_ref()
        .map(|memory| (memory.lens_shown, memory.lens_total));
    // Scheduled runs and hand-offs read the clock here too, as their turn starts.
    let now = crate::local_time::now();
    let turn_envelope = agent_harness::turn_envelope_block(
        now,
        use_memory,
        &learned_index,
        charter.as_deref(),
        charter_read_ref.as_deref(),
        lens_catalog,
        host_memory
            .as_ref()
            .map(|memory| (memory.world_shown, memory.world_total)),
        &mentioned_connections,
    )
    .unwrap_or_else(|_| {
        serde_json::to_string(&serde_json::json!({
            "live_time": agent_harness::live_time_envelope(now)
        }))
        .unwrap_or_else(|_| r#"{"live_time":{"not_evidence":true}}"#.into())
    });
    let turn_envelope = agent_harness::attach_chat_surface(&turn_envelope, surface);
    let turn_envelope = match &previous_run {
        Some(run) => agent_harness::attach_previous_run(&turn_envelope, run),
        None => turn_envelope,
    };
    let turn_envelope = capture
        .bound_chat_id
        .as_deref()
        .and_then(|id| crate::runs::budget::for_chat(&profile.id, id))
        .and_then(|budget| {
            budget.learning().map(|learning| {
                agent_harness::attach_learning_context(&turn_envelope, &learning.body)
            })
        })
        .unwrap_or(turn_envelope);
    let turn_envelope = match &trigger {
        Some(trigger) => agent_harness::attach_trigger(&turn_envelope, trigger),
        None => turn_envelope,
    };
    let turn_envelope = agent_harness::attach_interface(
        &turn_envelope,
        !surface.interactive() || capture.host_handoff,
        &appearance,
    );
    let turn_envelope = match current_message.as_deref() {
        Some(message) => {
            agent_harness::message_script::attach_current_message_script(&turn_envelope, message)
        }
        None => turn_envelope,
    };
    let turn_envelope = match bot_memory {
        Some(memory) => {
            memory.protect(&capture.turn_taint);
            crate::chat::bot_memory::attach(&turn_envelope, memory.block)
        }
        None => turn_envelope,
    };
    let turn_envelope = match standing_preferences {
        Some(standing) => {
            standing.protect(&capture.turn_taint);
            crate::chat::bot_memory::attach_standing(&turn_envelope, standing.block)
        }
        None => turn_envelope,
    };
    let turn_envelope = match capture.turn_as_of.as_deref() {
        Some(cutoff) => agent_harness::attach_as_of(&turn_envelope, cutoff),
        None => turn_envelope,
    };
    let turn_envelope = agent_harness::attach_relevant_memory(
        &turn_envelope,
        host_memory
            .as_ref()
            .map(|memory| memory.relevant.as_slice())
            .unwrap_or_default(),
    );
    let turn_envelope = match &host_memory {
        Some(memory) => agent_harness::attach_world_kinds(&turn_envelope, &memory.world_kinds),
        None => turn_envelope,
    };
    let turn_envelope = crate::commands::knowledge::attach_selected_references(
        &turn_envelope,
        selected_references.as_ref(),
    );
    let turn_envelope = crate::commands::knowledge::attach_working_context(
        &turn_envelope,
        working_context.as_ref(),
    );
    let turn_envelope = match &host_memory {
        Some(memory) => crate::commands::knowledge::working_notes::attach_journal_fields(
            &turn_envelope,
            &memory.journal_context,
        )?,
        None => turn_envelope,
    };
    let turn_envelope = crate::commands::artifact_context::attach_selected_artifact(
        &turn_envelope,
        selected_artifact,
    );
    let turn_envelope = if let Some(memory) = &host_memory {
        crate::commands::knowledge::principles::attach_context(
            &turn_envelope,
            &memory.principles_block,
            &memory.principles,
        )
    } else {
        turn_envelope
    };
    // Record only the bounded principles actually put in this turn's envelope.
    if let Some(memory) = &host_memory {
        let attached = serde_json::from_str::<serde_json::Value>(&turn_envelope)
            .ok()
            .is_some_and(|value| {
                value["User principles"]
                    .as_str()
                    .is_some_and(|text| !text.is_empty())
            });
        if attached {
            capture
                .context_lens_receipts
                .lock()
                .await
                .extend(memory.principle_receipts.clone());
        }
    }
    // The research focus is the user's own words, like the perspective: it must not leave in a URL
    // after third-party text arrives.
    capture.turn_taint.protect_private_text(&profile.focus);
    let turn_envelope = agent_harness::attach_loupist_context(
        &turn_envelope,
        &profile.instructions,
        &profile.focus,
        profile.tone,
        followed.as_ref(),
    );
    if let Some(memory) = host_memory {
        crate::commands::knowledge::with_loupist_knowledge(state, &profile.id, |tx, _| {
            memory.pin.validate(tx, &profile.id, memory.pin.cutoff)
        })?;
    }
    if turn_envelope.contains("<<shared id=") {
        capture.turn_taint.mark_approval_tainted();
    }
    if surface.is_bot() {
        let count = crate::commands::attention::bot_pending_count(state, &profile.id)?;
        if count > 0 {
            let mut fields: Value = serde_json::from_str(&turn_envelope).map_err(map_internal)?;
            fields[agent_harness::PENDING_ATTENTION_BLOCK] = serde_json::json!({
                "count": count,
                "hint": PENDING_ATTENTION_HINT,
            });
            return Ok(fields.to_string());
        }
    }
    Ok(turn_envelope)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        chat::{
            bot_memory::{self, BotMemoryAction, BotMemoryKind, BotMemoryNote, StagedBotMemory},
            surface::ChatSurface,
        },
        commands::{
            knowledge::as_of::LeftOut,
            tests::{initialized_workspace, profile, seed_profile},
            tool_executor::ToolCapture,
        },
        custom_connections::taint::{WebFetchTarget, WEB_FETCH_PRIVATE_REFUSAL},
        domain::ChatRole,
        test_fixtures::chat_message,
    };
    use serde_json::Value;

    const PREFERENCE: &str = "Answer in two lines please";

    fn remember(id: &str, kind: BotMemoryKind, text: &str) -> StagedBotMemory {
        StagedBotMemory {
            entry_id: id.into(),
            action: BotMemoryAction::Remember(BotMemoryNote {
                kind,
                text: text.into(),
                basis: vec!["u1".into()],
            }),
        }
    }

    fn inputs() -> super::super::setup::TurnEnvelopeInputs {
        super::super::setup::TurnEnvelopeInputs {
            appearance: crate::scoped_config::ResolvedAppearanceConfig {
                theme: "light".into(),
                language: "en".into(),
                price_colors: "auto".into(),
                display_currency: None,
            },
            mentioned_connections: Vec::new(),
            selected_artifact: None,
            host_memory: None,
            followed: None,
            selected_references: None,
            working_context: None,
            bot_memory: None,
            standing_preferences: None,
            left_out: LeftOut::default(),
            previous_run: None,
            trigger: None,
            current_message: None,
        }
    }

    #[tokio::test]
    async fn attention_contract_cold_envelope_counts_only_this_bots_open_items() {
        use crate::chat::{cards, surface::ChatSurface};
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temporary.path().join("app"));
        let owner = profile("owner", &temporary.path().join("owner"), 1);
        let other = profile("other", &temporary.path().join("other"), 1);
        let question = "Scheduled question text, private to this card";
        for p in [&owner, &other] {
            seed_profile(&state.store, p);
            let ask = cards::prepare_ask(cards::AskInput {
                question: question.into(),
                options: vec!["First".into(), "Second".into()],
                recommended: 0,
            })
            .unwrap();
            cards::place(&state, &p.id, vec![], Some(ask)).unwrap();
        }
        let envelope = async |surface: ChatSurface| {
            let body = build_turn_envelope(
                inputs(),
                &state,
                &owner,
                false,
                &surface,
                &ToolCapture::default(),
            )
            .await
            .unwrap();
            serde_json::from_str::<Value>(&body).unwrap()
        };
        assert!(envelope(ChatSurface::Session)
            .await
            .get("pending_attention")
            .is_none());
        let bot = envelope(ChatSurface::Bot).await;
        assert_eq!(
            bot["pending_attention"],
            serde_json::json!({
                "count": 1,
                "hint": "Items are waiting in Needs you. When the user approves, changes, answers, cancels or replaces one (such as \"turn it on\", \"change it to 8am and turn it on\", \"cancel that\" or \"just check it once now\"), call attention_list first."
            })
        );
        assert!(!bot.to_string().contains(question));
        let ask = cards::waiting(&state, &owner.id).unwrap().pop().unwrap();
        cards::answer(&state, &owner.id, &ask.id, 1).unwrap();
        assert!(envelope(ChatSurface::Bot)
            .await
            .get("pending_attention")
            .is_none());
    }

    #[tokio::test]
    async fn a_research_turn_receives_standing_preferences_until_forget_and_keeps_them_out_of_urls()
    {
        let temporary = tempfile::tempdir().unwrap();
        let workspace = temporary.path().join("workspace");
        initialized_workspace(&workspace, "standing-research");
        let state = AppState::for_test(temporary.path().join("app"));
        let loupist = profile("loupist-a", &workspace, 1);
        seed_profile(state.store.as_ref(), &loupist);
        let expected = crate::chat::home::ensure_home_thread(&state, &loupist.id).unwrap();
        let mut home = expected.clone();
        home.messages.push(chat_message(
            "u1",
            ChatRole::User,
            "Answer in two lines please, and I decided to wait.",
        ));
        home.messages
            .push(chat_message("r1", ChatRole::Assistant, "I'll keep that."));
        bot_memory::settle_reply(
            &mut home,
            "r1",
            2,
            &[
                remember("bm-pref", BotMemoryKind::Preference, PREFERENCE),
                remember("bm-dec", BotMemoryKind::Decision, "Wait on the basket"),
            ],
            &[],
            Some("u1"),
        )
        .unwrap();
        home.updated_at_ms = expected.updated_at_ms.max(expected.created_at_ms) + 1;
        state.store.replace_chat(&expected, &home).unwrap();

        let capture = ToolCapture::default();
        let mut admitted = inputs();
        admitted.standing_preferences = super::super::setup::standing_preferences_for_turn(
            &state,
            &loupist.id,
            &home,
            &ChatSurface::Session,
            true,
            None,
        )
        .unwrap();
        let envelope = build_turn_envelope(
            admitted,
            &state,
            &loupist,
            true,
            &ChatSurface::Session,
            &capture,
        )
        .await
        .unwrap();
        let value: Value = serde_json::from_str(&envelope).unwrap();
        let entries = value["standing_preferences"]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["kind"], "preference");
        assert_eq!(entries[0]["text"], PREFERENCE);
        assert_eq!(
            value["standing_preferences"]["rule"],
            bot_memory::STANDING_PREFERENCES_RULE
        );
        assert!(!envelope.contains("Wait on the basket"));

        capture.turn_taint.mark_untrusted_text();
        let url = format!(
            "https://efts.sec.gov/LATEST/search-index?q={}",
            PREFERENCE.replace(' ', "%20")
        );
        assert_eq!(
            capture.turn_taint.web_fetch_target(&url),
            WebFetchTarget::Refused(WEB_FETCH_PRIVATE_REFUSAL)
        );

        let bot = build_turn_envelope(
            inputs(),
            &state,
            &loupist,
            true,
            &ChatSurface::Bot,
            &ToolCapture::default(),
        )
        .await
        .unwrap();
        let bot_value: Value = serde_json::from_str(&bot).unwrap();
        assert!(bot_value.get("standing_preferences").is_none());

        crate::commands::bot_memory::forget(
            &state,
            crate::commands::bot_memory::BotMemoryForgetRequest {
                loupist_id: loupist.id.clone(),
                id: "bm-pref".into(),
            },
        )
        .unwrap();
        let mut fresh = inputs();
        let home = state.store.get_chat(&home.id).unwrap().unwrap();
        fresh.standing_preferences = super::super::setup::standing_preferences_for_turn(
            &state,
            &loupist.id,
            &home,
            &ChatSurface::Session,
            true,
            None,
        )
        .unwrap();
        let again = build_turn_envelope(
            fresh,
            &state,
            &loupist,
            true,
            &ChatSurface::Session,
            &ToolCapture::default(),
        )
        .await
        .unwrap();
        let again_value: Value = serde_json::from_str(&again).unwrap();
        assert!(again_value.get("standing_preferences").is_none());
        assert!(!again.contains(PREFERENCE));
    }
}
