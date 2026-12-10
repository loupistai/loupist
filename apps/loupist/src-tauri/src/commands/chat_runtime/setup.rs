//! Setup phase: validate the request, admit the run, resolve the Loupist,
//! Chat, model and authority, and durably append the user turn. The turn is
//! frozen once here; Pi, broker and cache views derive from it.
use super::*;
use crate::commands::{loupist_configuration, ChatConnectorAuthority};
use crate::{
    agent_harness::{workspace::AgentWorkspaceSnapshot, AgentHostContext},
    chat::activity::ActivityRecorder,
    chat::surface::ChatSurface,
    commands::{attachments::PreparedChatAttachment, knowledge::HostMemoryContext},
    domain::{ChatSession, LoupistProfile},
    fs::loupist_root::{profile_workspace, BoundLoupistRoot},
    knowledge::WorkingNote,
    providers::catalog::ConfiguredModel,
};

pub(super) struct PreparedChatTurn {
    pub execution: crate::app::ResolvedExecution,
    pub context: AgentHostContext,
    pub skill_files: Vec<PathBuf>,
    pub enabled_skill_ids: Vec<String>,
    pub learning_skill_active: bool,
    pub connector_authority: ChatConnectorAuthority,
    pub web_search_policy: crate::web::WebSearchPolicy,
    pub bound_workspace: BoundLoupistRoot,
    pub runtime_policy_sha256: String,
    pub runtime_surface_sha256: String,
    pub appearance: crate::scoped_config::ResolvedAppearanceConfig,
    /// Chat defaults' deep research limit, read with the rest of this turn's configuration.
    pub deep_research_minutes: u32,
}

impl PreparedChatTurn {
    #[allow(clippy::too_many_arguments)]
    pub fn resolve(
        state: &AppState,
        request: &ChatSendRequest,
        profile: &LoupistProfile,
        mut execution: crate::app::ResolvedExecution,
        prompt: &str,
        surface: ChatSurface,
        learning: Option<&crate::scheduled_tasks::types::Task>,
        phase: &mut ChatStartPhase,
    ) -> Result<Self, CommandError> {
        *phase = ChatStartPhase::Configuration;
        let config = loupist_configuration(state, &profile.id)?;
        let skill_ids = config.enabled_skill_ids();
        let mut run_skill_ids = agent_harness::run_skill_ids(&skill_ids).map_err(map_internal)?;
        let learning_skill_active = learning.is_some();
        if learning_skill_active && !run_skill_ids.iter().any(|id| id == "learning") {
            run_skill_ids.push("learning".into());
        }
        let skill_files = match &execution {
            crate::app::ResolvedExecution::Pi(pi) => {
                let agent_root = pi.artifacts.system_prompt.parent().ok_or_else(|| {
                    CommandError::new("pi_unavailable", "Pi agent resource is invalid")
                })?;
                agent_harness::resolve_skill_paths(agent_root, &run_skill_ids)
                    .map_err(|error| CommandError::new("pi_unavailable", error.to_string()))?
            }
            crate::app::ResolvedExecution::AntigravityAcp { .. } => Vec::new(),
        };
        *phase = ChatStartPhase::ConnectorAuthority;
        let mut connector_authority = capture_chat_connector_authority(state, &profile.id)?;
        let program = learning.and_then(|task| task.program.as_ref());
        if let Some(program) = program {
            connector_authority.restrict_to_learning_scope(program);
        }
        let capabilities = &connector_authority.capability_ids;
        let web_search_policy = if capabilities.iter().any(|id| id == "community.web-research") {
            crate::marketplace::web_research_policy(state)?
        } else {
            crate::web::WebSearchPolicy::default()
        };
        *phase = ChatStartPhase::WorkspaceContext;
        let bound_workspace = profile_workspace(profile)?;
        let workspace = agent_harness::workspace::workspace_snapshot_with_preferences(
            bound_workspace.path(),
            &state.artifacts.app_data_dir,
            &config.skills,
        )
        .map_err(map_internal)?;
        let mut context = chat_host_context(
            request,
            prompt,
            surface,
            &skill_ids,
            capabilities,
            workspace,
        )?;
        let kis_source = crate::finance_data::KIS_SOURCE_ID;
        let kis_real = capabilities.iter().any(|id| id == kis_source)
            && crate::marketplace::connector_config_value(state, kis_source, "environment")
                .ok()
                .flatten()
                .as_deref()
                == Some("real");
        context.agent_runtime = context.agent_runtime.with_kis_dividend_calendar(kis_real);
        context
            .agent_runtime
            .mark_saved_keys_needing_permission(&connector_authority.saved_keys_needing_permission)
            .map_err(map_internal)?;
        let runtime_policy_sha256 = pi_session_cache_runtime_policy_sha256(
            request.as_of.as_deref(),
            web_search_policy,
            &context.workspace.digest,
            &config.execution_digest(),
        )?;
        let runtime_surface_sha256 = crate::util::sha256(
            format!(
                "{}:{}",
                pi_session_cache_runtime_surface_sha256(capabilities, kis_real)?,
                context.surface.name()
            )
            .as_bytes(),
        );
        if let crate::app::ResolvedExecution::Pi(pi) = &mut execution {
            pi.pi_settings = config.pi;
        }
        Ok(Self {
            execution,
            skill_files,
            enabled_skill_ids: skill_ids,
            learning_skill_active,
            connector_authority,
            web_search_policy,
            bound_workspace,
            runtime_policy_sha256,
            runtime_surface_sha256,
            appearance: config.appearance,
            deep_research_minutes: config.chat.deep_research_minutes,
            context,
        })
    }
}

pub(super) fn chat_host_context(
    request: &ChatSendRequest,
    prompt: &str,
    surface: ChatSurface,
    skill_ids: &[String],
    capabilities: &[String],
    workspace: AgentWorkspaceSnapshot,
) -> Result<AgentHostContext, CommandError> {
    let agent_harness =
        agent_harness::snapshot("chat", skill_ids, capabilities).map_err(map_internal)?;
    let mut agent_runtime = surface.restrict(
        agent_harness::AgentRuntimeProfile::new(
            "chat",
            request.use_memory,
            request.update_memory,
            capabilities,
        )
        .map_err(map_internal)?,
    );
    if request.as_of.is_some() {
        agent_runtime
            .core_tool_names
            .retain(|name| !matches!(name.as_str(), "attention_resolve" | "attention_dismiss"));
    }
    let preload_component_ids = agent_harness::preload_component_ids_for_mentions(
        &request.mentioned_connection_ids,
        capabilities,
        &agent_runtime,
    )
    .map_err(map_internal)?;
    Ok(AgentHostContext {
        agent_harness,
        agent_runtime,
        workspace,
        preload_component_ids,
        // Parse only raw current user intent, before attachments/history.
        explicit_skill_names: agent_harness::explicit_skill_names(prompt),
        surface,
    })
}

pub(super) fn record_saved_key_skips(
    state: &AppState,
    loupist_id: &str,
    scheduled_run_id: Option<&str>,
    runtime: &agent_harness::AgentRuntimeProfile,
    on_event: &ChatEventSink,
) -> Result<(), CommandError> {
    let unavailable = runtime.unavailable_connections.iter().filter(|connection| {
        connection.reason == Some(agent_harness::UnavailableConnectionReason::SavedKeyPermission)
    });
    if let Some(run_id) = scheduled_run_id {
        for connection in unavailable {
            state
                .store
                .scheduled_run_skip_tool(
                    loupist_id,
                    run_id,
                    &connection.name,
                    crate::scheduled_tasks::types::SAVED_KEY_PERMISSION_SKIP,
                )
                .map_err(map_store)?;
        }
    } else if let Ok(mut refusals) = on_event.tool_refusals.lock() {
        refusals.extend(
            unavailable.map(|connection| crate::domain::ChatToolRefusal {
                connection_id: connection.id.clone(),
                connection_name: connection.name.clone(),
                tool_name: String::new(),
                reason: crate::domain::ChatToolRefusalReason::SavedKeyPermission,
            }),
        );
    }
    Ok(())
}

fn history_selections(
    state: &AppState,
    owner: &str,
    request: &ChatSendRequest,
    context: &agent_harness::AgentHostContext,
) -> Vec<crate::domain::HistoricalSelection> {
    use crate::domain::{HistoricalSelection, HistoricalSelectionKind};

    let mut selections = Vec::new();
    if !context.explicit_skill_names.is_empty() {
        if let Ok(catalog) = crate::commands::skills::list(
            state,
            &crate::scoped_config::ConfigScope::Project {
                loupist_id: owner.into(),
            },
        ) {
            for skill in catalog.skills {
                if skill.enabled
                    && !skill.shadowed
                    && context.explicit_skill_names.contains(&skill.id)
                {
                    selections.push(HistoricalSelection {
                        kind: if skill.source == "bundled" {
                            HistoricalSelectionKind::BundledSkill
                        } else {
                            HistoricalSelectionKind::CustomSkill
                        },
                        id: skill.id,
                        name: skill.name,
                    });
                }
            }
        }
    }

    let catalog = crate::marketplace::bundled_catalog().ok();
    let runtime = &context.agent_runtime;
    let mut seen = std::collections::BTreeSet::new();
    for id in &request.mentioned_connection_ids {
        if !runtime.capability_ids.contains(id) || !seen.insert(id) {
            continue;
        }
        let name = runtime
            .components
            .iter()
            .find(|component| component.id == *id)
            .map(|component| &component.name)
            .or_else(|| {
                catalog
                    .as_ref()?
                    .entries
                    .iter()
                    .find(|entry| entry.id == *id)
                    .map(|entry| &entry.name)
            });
        if let Some(name) = name {
            selections.push(HistoricalSelection {
                kind: HistoricalSelectionKind::Connector,
                id: id.clone(),
                name: name.clone(),
            });
        }
    }
    selections.retain(|s| {
        !s.name.trim().is_empty() && s.name.len() <= 512 && !s.name.chars().any(char::is_control)
    });
    selections.truncate(128);
    selections
}

/// Context gathered during setup that launch renders into the turn envelope.
pub(super) struct TurnEnvelopeInputs {
    pub appearance: crate::scoped_config::ResolvedAppearanceConfig,
    pub mentioned_connections: Vec<agent_harness::MentionedConnection>,
    pub selected_artifact: Option<Value>,
    pub host_memory: Option<HostMemoryContext>,
    pub followed: Option<Value>,
    pub selected_references: Option<Value>,
    pub working_context: Option<WorkingNote>,
    /// The Bot's memory of its conversation; Bot turns with Memory on only.
    pub bot_memory: Option<crate::chat::bot_memory::BotMemoryContext>,
    /// Preference entries for an unattended run with Memory on.
    pub standing_preferences: Option<crate::chat::bot_memory::StandingPreferences>,
    /// Memory the as-of cutoff left out of the automatic context.
    pub left_out: crate::commands::knowledge::as_of::LeftOut,
    /// A custom scheduled run's facts about its task's last finished run.
    pub previous_run: Option<crate::scheduled_tasks::types::PreviousRun>,
    pub trigger: Option<crate::commands::triggers::TriggerContext>,
    /// The user's own message on a Bot or research turn they wrote, whose
    /// writing script the turn context names.
    pub current_message: Option<String>,
}

/// Setup → launch handoff: the admitted run, its durable user turn and the
/// resolved model, authority and context that Pi needs.
///
/// Fields with a drop effect follow the order in which setup creates them, and
/// launch binds them in field order. An early launch exit therefore drops them
/// as the single command function did: turn resources first, then the
/// activity log, the Stop and steer channels, and the sink last.
pub(super) struct AdmittedChatTurn {
    pub(super) memo_on_early_exit: ClearWorldMemoOnEarlyExit,
    #[cfg(feature = "eval-harness")]
    pub pi_agent_data_dir: PathBuf,
    pub request: ChatSendRequest,
    pub from_bot_inbox: bool,
    pub on_event: ChatEventSink,
    pub surface: crate::chat::surface::ChatSurface,
    pub host_handoff: bool,
    pub untrusted_context: bool,
    pub handoff_trust: Option<crate::chat::handoff::HandoffTrust>,
    pub retained_handoff_text: bool,
    pub chat_started_at: Instant,
    pub run_id: String,
    pub chat_controls: ChatControlReceiver,
    pub cancel: tokio::sync::watch::Receiver<bool>,
    pub progress_started_at_ms: i64,
    pub reset_witness: crate::knowledge::memory_reset::ResetWitness,
    pub prompt: String,
    pub prepared_attachments: Vec<PreparedChatAttachment>,
    pub pi_artifacts: Option<crate::app::PiArtifacts>,
    pub configured_model: ConfiguredModel,
    pub profile: LoupistProfile,
    pub execution: crate::app::ResolvedExecution,
    pub preopened_acp: Option<Box<super::acp_launch::PreopenedAcpTurn>>,
    pub skill_files: Vec<PathBuf>,
    pub connector_authority: ChatConnectorAuthority,
    pub web_search_policy: crate::web::WebSearchPolicy,
    /// Held, unused, until launch ends: the workspace stays pinned while Pi starts.
    pub bound_workspace: BoundLoupistRoot,
    pub runtime_policy_sha256: String,
    pub runtime_surface_sha256: String,
    pub policy: crate::broker::ToolPolicy,
    pub native_roots: crate::agent_harness::native_policy::NativeRoots,
    pub host_context: String,
    pub harness: AgentHarnessSnapshot,
    pub chat_attachments: PathBuf,
    pub chat: ChatSession,
    pub had_prior_messages: bool,
    pub envelope: TurnEnvelopeInputs,
    pub activity_recorder: ActivityRecorder,
    pub memory_revision: Option<String>,
    pub turn_resources: ChatTurnResources,
    pub user_message_id: String,
    pub current_prompt: String,
    pub current_image_bytes: usize,
    pub current_pi_images: Vec<PiImageContent>,
    pub intended_cache: Option<PiSessionCache>,
    pub should_generate_title: bool,
    pub continue_plan_path: Option<String>,
    pub continue_title: Option<String>,
    pub assistant_message_id: String,
}

/// An as-of date is a calendar day from 1990-01-01 to today on this device
/// (docs/runtime/chat-turns.md#turn-authority-and-finalization).
pub(in crate::commands) fn validate_turn_as_of(as_of: Option<&str>) -> Result<(), CommandError> {
    crate::commands::knowledge::as_of::Cutoff::requested(as_of).map(|_| ())
}

pub(in crate::commands) fn validate_deep_research(
    request: Option<crate::commands::types::ChatDeepResearchRequest>,
) -> Result<(), CommandError> {
    match request {
        Some(request) if !crate::runs::budget::valid_deep_research_minutes(request.minutes) => Err(
            CommandError::invalid("deepResearch.minutes must be 15, 30 or 60"),
        ),
        _ => Ok(()),
    }
}

/// The one decision that makes a turn a deep research reply: a research
/// session reply the user started (not Bot, not a hand-off, not an unattended
/// run) whose selected Skills include the bundled `deep-research` Skill,
/// enabled for this turn. Its limit is the request's, else Chat defaults'
/// (docs/runtime/chat-turns.md#deep-research-time-budget).
pub(super) fn deep_research_limit(
    surface: &ChatSurface,
    host_handoff: bool,
    selected_skill_names: &[String],
    enabled_skill_ids: &[String],
    request: Option<crate::commands::types::ChatDeepResearchRequest>,
    default_minutes: u32,
    started_at_ms: i64,
) -> Option<crate::runs::budget::TimeLimit> {
    let id = agent_harness::DEEP_RESEARCH_SKILL_ID;
    (*surface == ChatSurface::Session
        && !host_handoff
        && selected_skill_names.iter().any(|name| name == id)
        && enabled_skill_ids.iter().any(|enabled| enabled == id))
    .then(|| {
        crate::runs::budget::TimeLimit::freeze(
            request.map(|request| request.minutes),
            default_minutes,
            tokio::time::Instant::now(),
            started_at_ms,
        )
    })
}

/// `Err` returns before the user turn is appended. `Break` means the user
/// turn is durable and its reply already ended (failed, or stopped first).
#[cfg(test)]
pub(super) fn admit_chat_turn(
    request: impl Into<InteractiveChatSendRequest>,
    on_event: ChatEventSink,
    state: &AppState,
    admission: Option<ChatAdmission>,
) -> Result<ControlFlow<RunStarted, AdmittedChatTurn>, ChatStartError> {
    let mut phase = ChatStartPhase::Request;
    let admitted_setup =
        validate_and_admit_chat_turn(request.into(), on_event, state, admission, &mut phase)
            .map_err(|error| ChatStartError { phase, error })?;
    let prep_lease = if admitted_setup.request.use_memory {
        if *admitted_setup.admission.cancellation().borrow() {
            return Err(ChatStartError {
                phase,
                error: stopped_while_waiting(),
            });
        }
        Some(TurnPrepLease::acquire_blocking(
            &state.artifacts.app_data_dir,
            &admitted_setup.profile.id,
        ))
    } else {
        None
    };
    let staged = stage_admitted_chat_turn(admitted_setup, state, &mut phase, prep_lease)
        .map_err(|error| ChatStartError { phase, error })?;
    commit_staged_chat_turn(state, staged, None, &mut phase)
        .map_err(|(error, _)| ChatStartError { phase, error })
        .map(|flow| match flow {
            ControlFlow::Continue(admitted) => ControlFlow::Continue(*admitted),
            ControlFlow::Break((settled, _)) => ControlFlow::Break(settled),
        })
}

pub(super) async fn admit_chat_turn_async(
    request: impl Into<InteractiveChatSendRequest>,
    on_event: ChatEventSink,
    state: &AppState,
    admission: Option<ChatAdmission>,
) -> Result<ControlFlow<RunStarted, Box<AdmittedChatTurn>>, ChatStartError> {
    let mut phase = ChatStartPhase::Request;
    let admitted_setup =
        validate_and_admit_chat_turn(request.into(), on_event, state, admission, &mut phase)
            .map_err(|error| ChatStartError { phase, error })?;
    let prep_lease = if admitted_setup.request.use_memory {
        let mut cancel = admitted_setup.admission.cancellation();
        Some(
            TurnPrepLease::acquire_cancelable(
                &state.artifacts.app_data_dir,
                &admitted_setup.profile.id,
                &mut cancel,
            )
            .await
            .map_err(|error| ChatStartError { phase, error })?,
        )
    } else {
        None
    };
    let mut staged = stage_admitted_chat_turn(admitted_setup, state, &mut phase, prep_lease)
        .map_err(|error| ChatStartError { phase, error })?;

    let preopened_acp = if let crate::app::ResolvedExecution::AntigravityAcp {
        model,
        thinking_level,
    } = staged.execution.clone()
    {
        phase = ChatStartPhase::Model;
        let has_attachments_or_images =
            !staged.prepared_attachments.is_empty() || !staged.current_pi_images.is_empty();
        let envelope_inputs = staged
            .envelope_inputs
            .take()
            .expect("turn envelope inputs initialized");
        let execution_model = staged.execution.model_lock();
        let params = super::acp_launch::PreopenAcpParams {
            state,
            run_id: &staged.run_id,
            request: &staged.request,
            profile: &staged.profile,
            workspace_dir: staged.bound_workspace.path(),
            scratch_dir: staged.turn_resources.run_scratch_path(),
            policy: staged.policy.clone(),
            native_roots: staged.native_roots.clone(),
            harness: &staged.harness,
            preloaded_capabilities: staged.preload_component_ids.iter().cloned().collect(),
            enabled_component_ids: &staged.enabled_component_ids,
            runtime_components: &staged.runtime_components,
            model: &model,
            thinking_level: &thinking_level,
            execution_model,
            chat: &staged.chat,
            assistant_message_id: &staged.assistant_message_id,
            user_message_id: &staged.user_message_id,
            reset_witness: staged.reset_witness.clone(),
            surface: &staged.surface,
            host_handoff: staged.host_handoff,
            untrusted_context: staged.untrusted_context,
            retained_handoff_text: staged.retained_handoff_text,
            handoff_trust: staged.handoff_trust.as_ref(),
            has_attachments_or_images,
            saved_keys_needing_permission: &staged
                .connector_authority
                .saved_keys_needing_permission,
            web_search_policy: staged.web_search_policy,
            envelope: envelope_inputs,
            continue_plan_path: staged.continue_plan_path.as_deref(),
            pending_user_message: &staged.pending_user_message,
            explicit_skill_names: &staged.explicit_skill_names,
            enabled_skill_ids: &staged.enabled_skill_ids,
            learning_skill_active: staged.learning_skill_active,
            on_event: &staged.on_event,
            cancel: &mut staged.cancel,
        };
        match Box::pin(super::acp_launch::preopen_acp_turn(params)).await {
            Ok(preopened) => Some(Box::new(preopened)),
            Err(error) => {
                if let Some(pending) = staged.pending_attachments {
                    let _ = pending.rollback();
                }
                return Err(ChatStartError { phase, error });
            }
        }
    } else {
        None
    };

    match commit_staged_chat_turn(state, staged, preopened_acp, &mut phase) {
        Ok(ControlFlow::Continue(admitted)) => Ok(ControlFlow::Continue(admitted)),
        Ok(ControlFlow::Break((settled, orphan))) => {
            if let Some(pre) = orphan {
                pre.close(true).await;
            }
            Ok(ControlFlow::Break(settled))
        }
        Err((error, orphan)) => {
            if let Some(pre) = orphan {
                pre.close(true).await;
            }
            Err(ChatStartError { phase, error })
        }
    }
}

struct StagedChatTurn {
    memo_on_early_exit: ClearWorldMemoOnEarlyExit,
    #[cfg(feature = "eval-harness")]
    pi_agent_data_dir: PathBuf,
    request: ChatSendRequest,
    inbox: Option<std::sync::Arc<crate::chat::bot_inbox::Claim>>,
    on_event: ChatEventSink,
    surface: ChatSurface,
    host_handoff: bool,
    untrusted_context: bool,
    handoff_trust: Option<crate::chat::handoff::HandoffTrust>,
    retained_handoff_text: bool,
    chat_started_at: Instant,
    run_id: String,
    chat_controls: ChatControlReceiver,
    cancel: tokio::sync::watch::Receiver<bool>,
    progress_started_at_ms: i64,
    reset_witness: crate::knowledge::memory_reset::ResetWitness,
    prompt: String,
    prepared_attachments: Vec<PreparedChatAttachment>,
    pending_attachments: Option<crate::commands::attachments::PendingChatAttachments>,
    pi_artifacts: Option<crate::app::PiArtifacts>,
    configured_model: ConfiguredModel,
    profile: LoupistProfile,
    execution: crate::app::ResolvedExecution,
    skill_files: Vec<PathBuf>,
    enabled_skill_ids: Vec<String>,
    learning_skill_active: bool,
    preload_component_ids: Vec<String>,
    enabled_component_ids: Vec<String>,
    runtime_components: Vec<crate::agent_harness::AgentRuntimeComponent>,
    explicit_skill_names: Vec<String>,
    connector_authority: ChatConnectorAuthority,
    web_search_policy: crate::web::WebSearchPolicy,
    bound_workspace: BoundLoupistRoot,
    runtime_policy_sha256: String,
    runtime_surface_sha256: String,
    policy: crate::broker::ToolPolicy,
    native_roots: crate::agent_harness::native_policy::NativeRoots,
    host_context: String,
    harness: AgentHarnessSnapshot,
    chat_attachments: PathBuf,
    expected_chat: ChatSession,
    chat: ChatSession,
    replace: bool,
    scheduled_custom: bool,
    continue_from: Option<String>,
    had_prior_messages: bool,
    appearance: crate::scoped_config::ResolvedAppearanceConfig,
    envelope_inputs: Option<TurnEnvelopeInputs>,
    activity_recorder: ActivityRecorder,
    memory_revision: Option<String>,
    turn_resources: ChatTurnResources,
    timestamp: i64,
    user_message_id: String,
    assistant_message_id: String,
    current_prompt: String,
    current_image_bytes: usize,
    current_pi_images: Vec<PiImageContent>,
    intended_cache: Option<PiSessionCache>,
    continue_plan_path: Option<String>,
    continue_title: Option<String>,
    pending_user_message: ChatMessage,
    /// Held from the stable context read through the user-message and last-model
    /// commits, so a sibling research handoff does not commit between the stamps.
    prep_lease: Option<TurnPrepLease>,
}

struct AdmittedTurnSetup {
    #[cfg(feature = "eval-harness")]
    pi_agent_data_dir: PathBuf,
    request: ChatSendRequest,
    replace_last_exchange: Option<crate::domain::ChatRetryIntent>,
    edit_message_id: Option<String>,
    continue_from: Option<String>,
    on_event: ChatEventSink,
    admission: ChatAdmission,
    interactive: bool,
    replace: bool,
    chat_started_at: Instant,
    run_id: String,
    prompt: String,
    prepared_attachments: Vec<PreparedChatAttachment>,
    execution: crate::app::ResolvedExecution,
    pi_artifacts: Option<crate::app::PiArtifacts>,
    configured_model: ConfiguredModel,
    profile: LoupistProfile,
}

/// Validates the request, confirms the owner exists and is available, and registers
/// the active turn BEFORE touching or waiting on the per-Loupist preparation gate.
fn validate_and_admit_chat_turn(
    InteractiveChatSendRequest {
        turn: mut request,
        replace_last_exchange,
        edit_message_id,
        continue_from,
    }: InteractiveChatSendRequest,
    mut on_event: ChatEventSink,
    state: &AppState,
    admission: Option<ChatAdmission>,
    phase: &mut ChatStartPhase,
) -> Result<Box<AdmittedTurnSetup>, CommandError> {
    // Resolve the eval/live override before admission, events, scratch files
    // or a durable user message. Launch must not discover this failure after
    // starting the broker.
    #[cfg(feature = "eval-harness")]
    let pi_agent_data_dir = state.pi_agent_data_dir()?;
    let interactive = admission
        .as_ref()
        .is_none_or(|entry| entry.bot_inbox.is_some());
    let replace = replace_last_exchange.is_some() || edit_message_id.is_some();
    if (replace && (!interactive || continue_from.is_some()))
        || (replace_last_exchange.is_some() && edit_message_id.is_some())
    {
        return Err(CommandError::invalid("Chat admission binding changed"));
    }
    let chat_started_at = Instant::now();
    on_event.tool_trace = Arc::default();
    let run_id = validated_chat_run_id(&request.run_id)?;
    require_text(&request.loupist_id, "Loupist", 512)?;
    require_text(&request.thread_id, "Chat thread", 512)?;
    *phase = ChatStartPhase::RunAdmission;
    state.ensure_loupist_available(&request.loupist_id)?;
    // Stop remains available while subsequent setup awaits the per-Loupist permit
    // or external processes.
    let admission = match admission {
        Some(admission)
            if admission.run_id == run_id
                && admission.loupist_id == request.loupist_id
                && admission.thread_id == request.thread_id =>
        {
            admission
        }
        Some(_) => return Err(CommandError::invalid("Chat admission binding changed")),
        None => ChatAdmission::new(state, &run_id, &request.loupist_id, &request.thread_id)?,
    };
    let host_handoff = admission.handoff.is_some();
    if interactive
        && !host_handoff
        && request.thread_id != crate::chat::home::home_thread_id(&request.loupist_id)
        && crate::chat::handoff::opening_is_queued(state, &request.loupist_id, &request.thread_id)?
    {
        return Err(CommandError::conflict(
            "This research session is waiting to start",
        ));
    }
    *phase = ChatStartPhase::Request;
    let prompt = if host_handoff {
        request.prompt.clone()
    } else {
        request.prompt.trim().to_owned()
    };
    if prompt.len() > MAX_PROMPT_BYTES || prompt.contains('\0') {
        return Err(CommandError::invalid(format!(
            "prompt must contain at most {MAX_PROMPT_BYTES} bytes"
        )));
    }
    validate_turn_as_of(request.as_of.as_deref())?;
    validate_deep_research(request.deep_research)?;
    let prepared_attachments = prepare_chat_attachments(&request.attachments)?;
    if prompt.is_empty() && prepared_attachments.is_empty() {
        return Err(CommandError::invalid(
            "a prompt or at least one attachment is required",
        ));
    }
    *phase = ChatStartPhase::Model;
    let level = if request.thinking_level.is_empty() && admission.bot_inbox.is_none() {
        crate::providers::auto::research_level(
            state,
            &request.loupist_id,
            &request.model_profile_id,
        )?
    } else {
        request.thinking_level.clone()
    };
    let mut execution =
        state.chat_execution(&request.model_profile_id, &level, &request.run_options)?;
    if let Some(provider) = &request.plan_provider {
        match &mut execution {
            crate::app::ResolvedExecution::Pi(pi_execution) => {
                if &pi_execution.model.provider != provider
                    || pi_execution.model.id != request.model_profile_id
                {
                    return Err(CommandError::new(
                        "provider_unavailable",
                        "The selected subscription model is unavailable.",
                    ));
                }
                pi_execution.artifacts.provider_credential = None;
            }
            crate::app::ResolvedExecution::AntigravityAcp { .. } => {
                return Err(CommandError::new(
                    "provider_unavailable",
                    "The selected subscription model is unavailable.",
                ));
            }
        }
    }
    let resolved_run_options = execution.run_options();
    if (host_handoff || admission.bot_inbox.is_some())
        && (request.model_profile_id != execution.model().id
            || request.thinking_level != execution.thinking_level()
            || request.run_options != resolved_run_options)
    {
        return Err(CommandError::invalid(if admission.bot_inbox.is_some() {
            "the queued Bot input's selected Chat settings are unavailable"
        } else {
            "the hand-off's selected Chat settings are unavailable"
        }));
    }
    if let Some(handoff) = &admission.handoff {
        request.update_memory &= !handoff.trust.dont_save();
    }
    let pi_artifacts = match &execution {
        crate::app::ResolvedExecution::Pi(pi_execution) => Some(pi_execution.artifacts.clone()),
        crate::app::ResolvedExecution::AntigravityAcp { .. } => None,
    };
    let configured_model = execution.model().clone();
    #[cfg(feature = "e2e")]
    let pi_artifacts = pi_artifacts
        .map(|artifacts| {
            crate::commands::handoff_fixture::select(
                state,
                &configured_model.id,
                host_handoff,
                artifacts,
            )
        })
        .transpose()?;
    let has_images = prepared_attachments
        .iter()
        .any(|attachment| attachment.record.media_type.starts_with("image/"));
    if has_images && !configured_model.input.iter().any(|input| input == "image") {
        return Err(CommandError::invalid(
            "the selected model does not accept image attachments",
        ));
    }
    if prepared_attachments.iter().any(|attachment| {
        attachment.record.media_type.starts_with("image/")
            && !matches!(
                attachment.record.media_type.as_str(),
                "image/jpeg" | "image/png" | "image/gif" | "image/webp"
            )
    }) {
        return Err(CommandError::invalid(
            "image attachment type is unsupported",
        ));
    }
    *phase = ChatStartPhase::WorkspaceContext;
    let profile = state
        .store
        .get_loupist(&request.loupist_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("Loupist"))?;
    Ok(Box::new(AdmittedTurnSetup {
        #[cfg(feature = "eval-harness")]
        pi_agent_data_dir,
        request,
        replace_last_exchange,
        edit_message_id,
        continue_from,
        on_event,
        admission,
        interactive,
        replace,
        chat_started_at,
        run_id,
        prompt,
        prepared_attachments,
        execution,
        pi_artifacts,
        configured_model,
        profile,
    }))
}

fn stage_admitted_chat_turn(
    admitted_setup: Box<AdmittedTurnSetup>,
    state: &AppState,
    phase: &mut ChatStartPhase,
    prep_lease: Option<TurnPrepLease>,
) -> Result<Box<StagedChatTurn>, CommandError> {
    let AdmittedTurnSetup {
        #[cfg(feature = "eval-harness")]
        pi_agent_data_dir,
        mut request,
        replace_last_exchange,
        edit_message_id,
        continue_from,
        on_event,
        admission,
        interactive,
        replace,
        chat_started_at,
        run_id,
        prompt,
        prepared_attachments,
        execution,
        pi_artifacts,
        configured_model,
        profile,
    } = *admitted_setup;
    let memo_on_early_exit = admission.memo_on_early_exit;
    let inbox = admission.bot_inbox;
    let untrusted_context = admission.untrusted_text;
    let scheduled_turn = admission.scheduled;
    let previous_run = admission.previous_run;
    let trigger_context = admission.trigger;
    let scheduled_followed_ids = admission.scheduled_followed_ids;
    let scheduled_custom = scheduled_turn.as_ref().is_some_and(|turn| {
        matches!(
            turn.task_kind,
            crate::scheduled_tasks::types::TaskKind::Custom
                | crate::scheduled_tasks::types::TaskKind::Briefing
                | crate::scheduled_tasks::types::TaskKind::Learning
        )
    });
    let mut handoff = admission.handoff;
    let host_handoff = handoff.is_some();
    let registration = admission.registration;
    let chat_controls = admission.controls;
    let cancel = registration.cancel;
    let mut run_lease = registration.lease;
    *phase = ChatStartPhase::Scratch;
    let run_scratch = crate::runs::scratch::RunScratch::create(
        state.artifacts.deletion_root.clone(),
        &request.loupist_id,
        &run_id,
    )?;
    let progress_started_at_ms = now_ms();
    let reset_witness = crate::store::pending_save::capture_witness(
        &state.store,
        &request.loupist_id,
        progress_started_at_ms,
    )
    .map_err(map_store)?;
    *phase = ChatStartPhase::WorkspaceContext;
    let surface = if admission.price_setup {
        ChatSurface::PriceSetup
    } else if handoff.as_ref().is_some_and(|admission| {
        matches!(
            admission.action,
            Some(crate::domain::HandoffAction::Link { .. })
        )
    }) {
        ChatSurface::Session
    } else {
        ChatSurface::resolve(
            &request.loupist_id,
            &request.thread_id,
            interactive,
            handoff.as_ref().map(|admission| admission.id.as_str()),
        )
    };
    let scheduled_run = scheduled_turn
        .as_ref()
        .map(|turn| {
            state
                .store
                .scheduled_task_run_get(&profile.id, &turn.run_id)
                .map_err(map_store)
        })
        .transpose()?
        .flatten();
    let learning_task = scheduled_run
        .as_ref()
        .filter(|run| run.kind == crate::scheduled_tasks::types::TaskKind::Learning)
        .map(|run| {
            state
                .store
                .scheduled_run_task_snapshot(&profile.id, &run.run_id)
                .map_err(map_store)
        })
        .transpose()?
        .flatten();
    let setup::PreparedChatTurn {
        execution,
        mut context,
        skill_files,
        enabled_skill_ids,
        learning_skill_active,
        connector_authority,
        web_search_policy,
        bound_workspace,
        runtime_policy_sha256,
        runtime_surface_sha256,
        appearance,
        deep_research_minutes,
    } = setup::PreparedChatTurn::resolve(
        state,
        &request,
        &profile,
        execution,
        if handoff.is_some() { "" } else { &prompt },
        surface,
        learning_task.as_ref(),
        phase,
    )?;
    if let Some(run) = scheduled_run.as_ref() {
        if let Some(budget) = run.budget {
            let learning = learning_task
                .as_ref()
                .and_then(|task| task.program.as_ref().map(|program| (task, program)))
                .map(|(task, program)| {
                    crate::scheduled_tasks::learning::build_context(
                        state,
                        task,
                        run,
                        program,
                        &appearance.language,
                    )
                })
                .transpose()?;
            if let Some(learning) = &learning {
                let omit = |name: &str| match name {
                    "source_save" => !learning.keeps.sources,
                    "lens_file" => !learning.keeps.lens,
                    "thesis_update" | "price_read_save" => {
                        !learning.keeps.asset_reads || learning.asset_ids.is_empty()
                    }
                    _ => false,
                };
                context
                    .agent_runtime
                    .core_tool_names
                    .retain(|name| !omit(name));
                context.agent_runtime.components.retain_mut(|component| {
                    component.tool_names.retain(|name| !omit(name));
                    component.kind != "tool" || !component.tool_names.is_empty()
                });
                if context.agent_runtime.components.is_empty() {
                    context
                        .agent_runtime
                        .core_tool_names
                        .retain(|name| name != "capability_load");
                }
                if !context
                    .explicit_skill_names
                    .iter()
                    .any(|name| name == "learning")
                {
                    context.explicit_skill_names.push("learning".into());
                }
            }
            let wall_elapsed =
                || Duration::from_millis(now_ms().saturating_sub(run.started_at_ms).max(0) as u64);
            #[cfg(feature = "eval-harness")]
            let elapsed = admission
                .eval_scheduled_admitted
                .map_or_else(wall_elapsed, |admitted| admitted.elapsed());
            #[cfg(not(feature = "eval-harness"))]
            let elapsed = wall_elapsed();
            context.agent_runtime.budget = Some(budget);
            run_lease.budget = Some(crate::runs::budget::BudgetLease::bind(
                &profile.id,
                &request.thread_id,
                budget,
                elapsed,
                learning,
            ));
        }
    }
    if run_lease.budget.is_none() {
        if let Some(limit) = deep_research_limit(
            &context.surface,
            host_handoff,
            &context.explicit_skill_names,
            &context.agent_harness.skill_ids,
            request.deep_research,
            deep_research_minutes,
            progress_started_at_ms,
        ) {
            // From here every way this reply ends stores its `deep`.
            on_event.set_deep_research(crate::domain::DeepResearchTurn {
                limit_ms: limit.limit_ms(),
                reached_limit: false,
            });
            run_lease.budget = Some(crate::runs::budget::BudgetLease::bind_time(
                &profile.id,
                &request.thread_id,
                limit,
            ));
        }
    }
    if !scheduled_custom {
        context
            .agent_runtime
            .core_tool_names
            .retain(|name| name != "schedule_quiet");
    }
    if host_handoff {
        context
            .agent_runtime
            .core_tool_names
            .retain(|name| name != "ask_user");
    }
    if scheduled_turn.is_some() || host_handoff {
        record_saved_key_skips(
            state,
            &profile.id,
            scheduled_turn.as_ref().map(|turn| turn.run_id.as_str()),
            &context.agent_runtime,
            &on_event,
        )?;
    }
    let policy = context.tool_policy(
        profile.id.clone(),
        request.thread_id.clone(),
        request.as_of.clone(),
        &appearance,
    );
    let instruction_roots = (
        context.workspace.root.clone(),
        context.workspace.global_root.clone(),
    );
    let host_context = serde_json::to_string(&context).map_err(map_internal)?;
    let mentioned_connections = agent_harness::mentioned_connections(
        &request.mentioned_connection_ids,
        &context.agent_runtime,
    );
    let historical_selections = if interactive && !host_handoff {
        history_selections(state, &profile.id, &request, &context)
    } else {
        Vec::new()
    };
    let surface = context.surface;
    let preload_component_ids = context.preload_component_ids.clone();
    let enabled_component_ids: Vec<String> = context
        .agent_runtime
        .components
        .iter()
        .map(|component| component.id.clone())
        .collect();
    let runtime_components = context.agent_runtime.components;
    let explicit_skill_names = context.explicit_skill_names.clone();
    let harness = context.agent_harness;
    *phase = ChatStartPhase::Transcript;
    let chat_attachments = state.loupist_files_root(&profile.id)?.absolute_path(
        &PathBuf::from("loupists")
            .join(&profile.id)
            .join("attachments"),
    )?;
    let as_of = request.as_of.clone();
    let (
        ReadTurnContext {
            expected_chat,
            chat,
            continue_plan_path,
            continue_title,
            retry_context,
            selected_artifact,
            host_memory,
            followed,
            selected_references,
            working_context,
            bot_memory,
            standing_preferences,
            left_out,
        },
        prep_lease,
    ) = read_stable_context(
        state,
        &profile.id,
        request.use_memory,
        || {
            let mut authority = capture_chat_connector_authority(state, &profile.id)?;
            if let Some(program) = learning_task
                .as_ref()
                .and_then(|task| task.program.as_ref())
            {
                authority.restrict_to_learning_scope(program);
            }
            let web = if authority
                .capability_ids
                .iter()
                .any(|id| id == "community.web-research")
            {
                crate::marketplace::web_research_policy(state)?
            } else {
                Default::default()
            };
            let policy = pi_session_cache_runtime_policy_sha256(
                as_of.as_deref(),
                web,
                &context.workspace.digest,
                &loupist_configuration(state, &profile.id)?.execution_digest(),
            )?;
            Ok(policy == runtime_policy_sha256
                && authority.sha256 == connector_authority.sha256
                && authority.capability_ids == connector_authority.capability_ids
                && authority.saved_keys_needing_permission
                    == connector_authority.saved_keys_needing_permission
                && reset_witness
                    .current(
                        &*state.store.lock_loupist(&profile.id).map_err(map_store)?,
                        &profile.id,
                    )
                    .map_err(map_internal)?)
        },
        || {
            read_turn_context(
                state,
                &mut request,
                &prompt,
                &surface,
                inbox.as_deref(),
                handoff.as_ref(),
                replace_last_exchange.as_ref(),
                edit_message_id.as_deref(),
                continue_from.as_deref(),
                scheduled_followed_ids.as_deref(),
                phase,
            )
        },
        prep_lease,
    )?;
    let had_prior_messages = !chat.messages.is_empty();
    let retained_handoff_text = chat.messages.iter().any(|message| {
        message
            .handoff_note
            .as_ref()
            .is_some_and(|note| note.untrusted_id.is_some())
    });
    if let Some(admission) = &mut handoff {
        if (untrusted_context
            || retained_handoff_text
            || host_memory
                .as_ref()
                .is_some_and(|memory| memory.shared_pauses))
            && admission.note.untrusted_id.is_none()
        {
            admission.note.untrusted_id = Some(crate::custom_connections::taint::fresh_id());
        }
    }
    let execution_session =
        ChatExecutionSession::prepare(state.artifacts.deletion_root.clone(), &chat)?;
    // Validate activity storage before accepting the user turn, so a local
    // storage failure cannot leave a canonical request without a response.
    let activity_recorder = crate::chat::activity::ActivityRecorder::new(
        state.loupist_files_root(&profile.id)?.as_ref(),
        &profile.id,
        &chat.id,
        &run_id,
        bound_workspace.path(),
    )?;
    let memory_revision = host_memory.as_ref().map(|memory| memory.revision.clone());
    let turn_resources = ChatTurnResources::new(run_lease, run_scratch, execution_session);
    let timestamp = now_ms().max(chat.updated_at_ms + 1);
    let user_message_id = new_id("message");
    let model_prompt = match handoff.as_ref() {
        Some(admission) if admission.action.is_none() => {
            crate::chat::handoff::model_prompt(&prompt, &admission.note)
        }
        _ => prompt.clone(),
    };
    let current_prompt = attachment_prompt(
        &model_prompt,
        bound_workspace.path(),
        &chat_attachments,
        &chat.id,
        &user_message_id,
        &prepared_attachments,
    );
    let current_image_bytes = prepared_attachments
        .iter()
        .filter(|attachment| attachment.record.media_type.starts_with("image/"))
        .map(|attachment| attachment.bytes.len())
        .sum::<usize>();
    let current_pi_images = prepared_attachments
        .iter()
        .filter(|attachment| attachment.record.media_type.starts_with("image/"))
        .map(|attachment| PiImageContent {
            data: BASE64.encode(&attachment.bytes),
            mime_type: attachment.record.media_type.clone(),
        })
        .collect::<Vec<_>>();
    let requested_execution_model = execution.model_lock();
    if let Some((_, record)) = on_event
        .run_log
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_mut()
    {
        record.model(&requested_execution_model);
    }
    let requested_cache_scope = PiSessionCacheScope {
        harness_digest: &harness.digest,
        runtime_policy_sha256: &runtime_policy_sha256,
        runtime_surface_sha256: &runtime_surface_sha256,
        connector_authority_sha256: &connector_authority.sha256,
        memory_access_enabled: request.use_memory,
        memory_update_enabled: request.update_memory,
        execution_model: &requested_execution_model,
    };
    let intended_cache = if matches!(execution, crate::app::ResolvedExecution::Pi(_)) {
        connector_authority
            .cacheable
            .then(|| chat.pi_session_cache.clone())
            .flatten()
            .filter(|cache| cache.matches(&requested_cache_scope))
    } else {
        None
    };
    *phase = ChatStartPhase::Transcript;
    let pending_attachments = persist_chat_attachments(
        state,
        &profile.id,
        &chat.id,
        &user_message_id,
        &prepared_attachments,
    )?;
    let chat_attachments_relative = PathBuf::from("loupists")
        .join(&profile.id)
        .join("attachments")
        .join(&chat.id);
    // Validate and pin the Chat's attachment folder strictly via component-relative
    // no-follow opens from the private storage handle. When absent, the attachment
    // root stays disabled for the entire turn rather than admitting late creates or links.
    let attachments_guard = match state
        .loupist_files_root(&profile.id)?
        .pin_existing_directory(&chat_attachments_relative)
    {
        Ok(guard) => guard,
        Err(error) => {
            if let Some(pending) = pending_attachments {
                let _ = pending.rollback();
            }
            return Err(error);
        }
    };
    let mut native_roots = crate::agent_harness::native_policy::NativeRoots::new(
        &instruction_roots.0,
        &instruction_roots.1,
        &state.artifacts.app_data_dir,
        &state
            .store
            .loupist_data_dir(&profile.id)
            .map_err(map_store)?,
        &turn_resources
            .pi_session()
            .runtime_working_directory()
            .join("temp"),
        &chat_attachments.join(&chat.id),
        host_home().as_deref(),
    )
    .with_bound_workspace(&bound_workspace)
    .with_bound_scratch(
        &turn_resources
            .pi_session()
            .runtime_working_directory()
            .join("temp"),
        turn_resources.pi_session().scratch_directory_guard(),
    )
    .with_bound_attachments(&chat_attachments.join(&chat.id), attachments_guard.as_ref());
    if let Some(pi) = &pi_artifacts {
        native_roots = native_roots.with_agent_skills(
            &pi.system_prompt
                .parent()
                .ok_or_else(|| CommandError::internal("Pi agent resource is invalid"))?
                .join("skills"),
        );
    }
    let pending_user_message = ChatMessage {
        deep: None,
        tool_refusals: Vec::new(),
        performance: None,
        feedback: None,
        tool_trace: None,
        retry_context,
        historical_selections,
        continued_from: continue_from.clone(),
        learning_question: None,
        schedule_receipts: Vec::new(),
        failure_kind: None,
        host_composed: false,
        steer: false,
        steering: None,
        retry_after_seconds: None,
        delivery: None,
        replaced_model: None,
        as_of: request.as_of.clone(),
        number_checks: Vec::new(),
        checks_overflow: false,
        as_of_report: None,
        alert: None,

        vocabulary: None,
        handoff: None,
        research_session_id: None,
        research_sessions: Vec::new(),
        handoff_note: handoff.as_ref().map(|admission| admission.note.clone()),
        handoff_action: handoff
            .as_ref()
            .and_then(|admission| admission.action.clone()),
        scheduled: scheduled_turn,
        link: None,
        offers: Vec::new(),
        ask: None,
        id: user_message_id.clone(),
        role: ChatRole::User,
        status: ChatMessageStatus::Complete,
        content: prompt.clone(),
        created_at_ms: timestamp,
        lens_receipts: Vec::new(),
        memory_refs: Vec::new(),
        observed_exact_count: 0,
        refs_truncated: false,
        refs_digest: memory_refs_digest(&[]).map_err(map_internal)?,
        memory_update: None,
        memory_revision: None,
        execution_model: None,
        agent_harness: None,
        attachments: prepared_attachments
            .iter()
            .map(|attachment| attachment.record.clone())
            .collect(),
        artifact_refs: Vec::new(),
        evidence_refs: Vec::new(),
        progress: None,
    };
    let assistant_message_id = new_id("message");
    let current_message = (surface.interactive() && !host_handoff).then(|| prompt.clone());
    Ok(Box::new(StagedChatTurn {
        memo_on_early_exit,
        #[cfg(feature = "eval-harness")]
        pi_agent_data_dir,
        request,
        inbox,
        on_event,
        surface,
        host_handoff,
        untrusted_context,
        handoff_trust: handoff.map(|admission| admission.trust),
        retained_handoff_text,
        chat_started_at,
        run_id,
        chat_controls,
        cancel,
        progress_started_at_ms,
        reset_witness,
        prompt,
        prepared_attachments,
        pending_attachments,
        pi_artifacts,
        configured_model,
        profile,
        execution,
        skill_files,
        enabled_skill_ids,
        learning_skill_active,
        preload_component_ids,
        enabled_component_ids,
        runtime_components,
        explicit_skill_names,
        connector_authority,
        web_search_policy,
        bound_workspace,
        runtime_policy_sha256,
        runtime_surface_sha256,
        policy,
        native_roots,
        host_context,
        harness,
        chat_attachments,
        expected_chat,
        chat,
        replace,
        scheduled_custom,
        continue_from,
        had_prior_messages,
        envelope_inputs: Some(TurnEnvelopeInputs {
            appearance: appearance.clone(),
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
            trigger: trigger_context,
            current_message,
        }),
        appearance,
        activity_recorder,
        memory_revision,
        turn_resources,
        timestamp,
        user_message_id,
        assistant_message_id,
        current_prompt,
        current_image_bytes,
        current_pi_images,
        intended_cache,
        continue_plan_path,
        continue_title,
        pending_user_message,
        prep_lease,
    }))
}

type PreopenedAcp = Option<Box<super::acp_launch::PreopenedAcpTurn>>;
type CommitStagedOutcome = Result<
    ControlFlow<(RunStarted, PreopenedAcp), Box<AdmittedChatTurn>>,
    (CommandError, PreopenedAcp),
>;

fn commit_staged_chat_turn(
    state: &AppState,
    staged: Box<StagedChatTurn>,
    preopened_acp: PreopenedAcp,
    phase: &mut ChatStartPhase,
) -> CommitStagedOutcome {
    let StagedChatTurn {
        memo_on_early_exit,
        #[cfg(feature = "eval-harness")]
        pi_agent_data_dir,
        request,
        inbox,
        on_event,
        surface,
        host_handoff,
        untrusted_context,
        handoff_trust,
        retained_handoff_text,
        chat_started_at,
        run_id,
        chat_controls,
        cancel,
        progress_started_at_ms,
        reset_witness,
        prompt,
        prepared_attachments,
        pending_attachments,
        pi_artifacts,
        configured_model,
        profile,
        execution,
        skill_files,
        enabled_skill_ids: _,
        learning_skill_active: _,
        preload_component_ids: _,
        enabled_component_ids: _,
        runtime_components: _,
        explicit_skill_names: _,
        connector_authority,
        web_search_policy,
        bound_workspace,
        runtime_policy_sha256,
        runtime_surface_sha256,
        policy,
        native_roots,
        host_context,
        harness,
        chat_attachments,
        expected_chat,
        mut chat,
        replace,
        scheduled_custom,
        continue_from,
        had_prior_messages,
        appearance,
        envelope_inputs,
        activity_recorder,
        memory_revision,
        turn_resources,
        timestamp,
        user_message_id,
        assistant_message_id,
        current_prompt,
        current_image_bytes,
        current_pi_images,
        intended_cache,
        continue_plan_path,
        continue_title,
        pending_user_message,
        prep_lease,
    } = *staged;
    *phase = ChatStartPhase::Transcript;
    let mut on_event = on_event;
    let deep = on_event.deep_research(ChatMessageStatus::Aborted);
    if deep.is_some() {
        let store = Arc::clone(&state.store);
        let owner = profile.id.clone();
        let thread = chat.id.clone();
        let request = user_message_id.clone();
        on_event.checkpoint_plan = Some(Arc::new(move |path| {
            store
                .checkpoint_deep_plan(&owner, &thread, &request, path)
                .map_err(|_| ())
        }));
    }
    chat.messages.push(pending_user_message);
    chat.memory_policy = MemoryPolicy {
        use_memory: request.use_memory,
        update_memory: request.update_memory,
    };
    // The prior Pi cursor describes the transcript before this user turn. The
    // user-message CAS durably marks it dirty so a hard crash cannot resume a
    // generation that Pi may already have mutated. Assistant content and the
    // replacement cache state are sealed together by the later exact CAS.
    chat.pi_session_cache = None;
    // A custom scheduled reply may commit quietly and preserve session recency.
    if !scheduled_custom {
        chat.updated_at_ms = timestamp;
    }
    let checkpoint = |tx: &rusqlite::Transaction<'_>| {
        if let Some(deep) = &deep {
            crate::store::SqliteStore::checkpoint_deep_turn(
                tx,
                &request.thread_id,
                &user_message_id,
                deep.limit_ms,
                continue_plan_path.as_deref(),
            )?;
        }
        Ok(())
    };
    let saved = if replace {
        state
            .store
            .replace_chat_with(&expected_chat, &chat, checkpoint)
            .map_err(map_store)
    } else {
        super::saves::append_after_receipts(
            state,
            &expected_chat,
            &mut chat,
            checkpoint,
            inbox.as_deref().map(|claim| {
                (
                    claim,
                    user_message_id.as_str(),
                    assistant_message_id.as_str(),
                )
            }),
        )
    };
    if let Err(error) = saved {
        if let Some(pending) = pending_attachments {
            if let Err(rollback_err) = pending.rollback() {
                return Err((rollback_err, preopened_acp));
            }
        }
        return Err((error, preopened_acp));
    }
    if let Some(pending) = pending_attachments {
        pending.commit();
    }
    if let Some(claim) = &inbox {
        crate::chat::bot_inbox::publish_admitted(state, &request.loupist_id, claim);
    }
    // A Started event acknowledges the queued submission. Send it once its
    // request is durable so setup errors can keep the request and show recovery.
    let _ = on_event.send(ChatStreamEvent::Started {
        run_id: run_id.clone(),
        supports_steering: Some(execution.supports_steering()),
    });
    emit_chat_progress_snapshot(
        &on_event,
        &run_id,
        &ChatProgressProjection::new(progress_started_at_ms)
            .with_active_plan(continue_plan_path.clone()),
        0,
    );
    on_event.admitted(&chat);
    // A stopped or failed first reply titles the session from its request,
    // provisionally: the next finished reply titles it as it would an untitled one.
    let should_generate_title =
        chat.takes_reply_title() && (continue_from.is_none() || continue_title.is_some());
    let model_lock = execution.model_lock();
    let model_profile_saved =
        state
            .store
            .set_loupist_last_model_profile(&profile.id, &configured_model.id, timestamp);
    // The sibling handoff may read now. Its stamps cannot see this commit mid-read.
    drop(prep_lease);
    if model_profile_saved.is_err() {
        on_event.set_failure_kind(ChatFailureKind::StoreFailed);
        return Ok(ControlFlow::Break((
            persist_or_emit_failed_chat_with_stop_precedence(
                state,
                &on_event,
                &run_id,
                &chat.id,
                &assistant_message_id,
                memory_revision.clone(),
                model_lock,
                harness.clone(),
                None,
            ),
            preopened_acp,
        )));
    }

    if *cancel.borrow() {
        return Ok(ControlFlow::Break((
            persist_or_emit_failed_chat_with_stop_precedence(
                state,
                &on_event,
                &run_id,
                &chat.id,
                &assistant_message_id,
                memory_revision.clone(),
                model_lock,
                harness.clone(),
                None,
            ),
            preopened_acp,
        )));
    }
    Ok(ControlFlow::Continue(Box::new(AdmittedChatTurn {
        memo_on_early_exit,
        #[cfg(feature = "eval-harness")]
        pi_agent_data_dir,
        request,
        from_bot_inbox: inbox.is_some(),
        on_event,
        surface,
        host_handoff,
        untrusted_context,
        handoff_trust,
        retained_handoff_text,
        chat_started_at,
        run_id,
        chat_controls,
        cancel,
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
        bound_workspace,
        runtime_policy_sha256,
        runtime_surface_sha256,
        policy,
        native_roots,
        host_context,
        harness,
        chat_attachments,
        chat,
        had_prior_messages,
        envelope: envelope_inputs.unwrap_or_else(|| TurnEnvelopeInputs {
            appearance,
            mentioned_connections: Vec::new(),
            selected_artifact: None,
            host_memory: None,
            followed: None,
            selected_references: None,
            working_context: None,
            bot_memory: None,
            standing_preferences: None,
            left_out: Default::default(),
            previous_run: None,
            trigger: None,
            current_message: None,
        }),
        activity_recorder,
        memory_revision,
        turn_resources,
        user_message_id,
        current_prompt,
        current_image_bytes,
        current_pi_images,
        intended_cache,
        should_generate_title,
        continue_plan_path,
        continue_title,
        assistant_message_id,
    })))
}

struct ReadTurnContext {
    expected_chat: ChatSession,
    chat: ChatSession,
    continue_plan_path: Option<String>,
    continue_title: Option<String>,
    retry_context: Option<crate::commands::types::ChatRetryContext>,
    selected_artifact: Option<Value>,
    host_memory: Option<HostMemoryContext>,
    followed: Option<Value>,
    selected_references: Option<Value>,
    working_context: Option<WorkingNote>,
    bot_memory: Option<crate::chat::bot_memory::BotMemoryContext>,
    standing_preferences: Option<crate::chat::bot_memory::StandingPreferences>,
    left_out: crate::commands::knowledge::as_of::LeftOut,
}

#[allow(clippy::too_many_arguments)]
fn read_turn_context(
    state: &AppState,
    request: &mut ChatSendRequest,
    prompt: &str,
    surface: &ChatSurface,
    inbox: Option<&crate::chat::bot_inbox::Claim>,
    handoff: Option<&crate::chat::handoff::HandoffAdmission>,
    replace_last_exchange: Option<&crate::domain::ChatRetryIntent>,
    edit_message_id: Option<&str>,
    continue_from: Option<&str>,
    scheduled_followed_ids: Option<&[String]>,
    phase: &mut ChatStartPhase,
) -> Result<ReadTurnContext, CommandError> {
    let owner = request.loupist_id.as_str();
    *phase = ChatStartPhase::Transcript;
    if let Some(admission) = handoff.filter(|_| request.use_memory) {
        request.pins =
            crate::commands::knowledge::resolve_handoff_pins(state, owner, &admission.pins)?;
    }
    let mut chat = state
        .store
        .get_chat(&request.thread_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("chat thread"))?;
    if chat.loupist_id != owner {
        return Err(CommandError::conflict(
            "chat thread does not belong to the selected Loupist",
        ));
    }
    if let Some(claim) = inbox {
        if !surface.is_bot() {
            return Err(CommandError::invalid("Bot inbox admission requires Home"));
        }
        claim.verify_chat(&chat)?;
    }
    let expected_chat = chat.clone();
    let mut original_retry_context = None;
    if let Some(retry) = replace_last_exchange {
        let (user, replacement) =
            crate::domain::prepare_chat_retry_matching(&expected_chat, now_ms(), Some(retry))
                .map_err(|error| CommandError::invalid(error.to_string()))?;
        if user.content.trim() != prompt || user.as_of != request.as_of {
            return Err(CommandError::conflict("Chat compare-and-swap"));
        }
        original_retry_context = user.retry_context.clone();
        request.selected_artifact = original_retry_context
            .as_ref()
            .and_then(|context| context.selected_artifact.clone());
        request.pins = original_retry_context
            .as_ref()
            .map_or_else(Vec::new, |context| context.pins.clone());
        chat = replacement;
    }
    if let Some(message_id) = edit_message_id {
        chat =
            super::super::records::prepare_chat_edit(&expected_chat, message_id, None, now_ms())?;
    }
    if replace_last_exchange.is_some() || edit_message_id.is_some() {
        super::saves::ensure_saves_kept(state, owner, &chat.id, Some(&chat))?;
    }
    let (continue_plan_path, continue_title) = continue_from.map_or_else(
        || Ok((None, None)),
        |source| super::deep_research::prepare_continuation(&mut chat, source),
    )?;
    let selected_artifact = match crate::commands::artifact_context::selected_artifact_hint(
        state.store.as_ref(),
        &chat.id,
        request.selected_artifact.as_ref(),
    ) {
        Err(error)
            if replace_last_exchange.is_some()
                && matches!(
                    error.code,
                    crate::app::CommandErrorCode::NotFound | crate::app::CommandErrorCode::Conflict
                ) =>
        {
            None
        }
        result => result?,
    };
    *phase = ChatStartPhase::WorkspaceContext;
    crate::commands::knowledge::validate_selected_references(&request.pins)?;
    let cutoff = crate::commands::knowledge::as_of::Cutoff::parse(request.as_of.as_deref());
    let mut left_out = crate::commands::knowledge::as_of::LeftOut::default();
    let mut host_memory = crate::commands::knowledge::host_memory_context_for_turn(
        state,
        owner,
        prompt,
        request.use_memory,
        &chat.set_aside_memory,
        cutoff,
    )?;
    if let Some(memory) = &mut host_memory {
        left_out.merge(std::mem::take(&mut memory.left_out));
    }
    let followed = if request.use_memory {
        Some(agent_harness::followed_context_for(
            state,
            owner,
            scheduled_followed_ids,
        )?)
    } else {
        None
    };
    let (selected_references, admitted_pins) = if request.use_memory {
        crate::commands::knowledge::selected_references_for_turn(state, owner, &request.pins)?
    } else {
        (None, Vec::new())
    };
    if inbox.is_some() && request.use_memory && admitted_pins.len() != request.pins.len() {
        return Err(CommandError::conflict(
            "A queued Bot reference is unavailable",
        ));
    }
    let retry_context = original_retry_context.or_else(|| {
        (selected_artifact.is_some() || !admitted_pins.is_empty()).then(|| {
            crate::commands::types::ChatRetryContext {
                selected_artifact: request
                    .selected_artifact
                    .clone()
                    .filter(|_| selected_artifact.is_some()),
                pins: admitted_pins,
            }
        })
    });
    // The Bot carries its conversation in Bot memory, not a research working note.
    let working_context = if request.use_memory && !surface.is_bot() {
        crate::commands::knowledge::current_working_context(state, owner, &chat.id)?.filter(
            |note| {
                // Under an as-of date, a working note written later is left out.
                let known = cutoff.is_none_or(|cutoff| cutoff.recorded(note.recorded_at_ms));
                if !known {
                    left_out.notes.insert(note.research_id.clone());
                }
                known
            },
        )
    } else {
        None
    };
    // An earlier reply's pending save: the messages it was offered are not
    // offered again, and the entries it resolves or forgets are not shown.
    let (pending_review, leaving) = if surface.is_bot() && request.use_memory {
        super::saves::pending_bot_memory(state, owner, &chat.id)?
    } else {
        Default::default()
    };
    let bot_memory = (surface.is_bot() && request.use_memory).then(|| {
        let context =
            crate::chat::bot_memory::context_after(&chat, cutoff, &pending_review, &leaving);
        left_out.notes.extend(context.left_out.iter().cloned());
        // A turn that cannot keep anything is not asked to review.
        if request.update_memory {
            context
        } else {
            context.without_review()
        }
    });
    let standing_preferences =
        standing_preferences_for_turn(state, owner, &chat, surface, request.use_memory, cutoff)?;

    Ok(ReadTurnContext {
        expected_chat,
        chat,
        continue_plan_path,
        continue_title,
        retry_context,
        selected_artifact,
        host_memory,
        followed,
        selected_references,
        working_context,
        bot_memory,
        standing_preferences,
        left_out,
    })
}

type PrepGateKey = (PathBuf, String);

/// One workspace-context assembly per Loupist. The permit stays alive until the
/// turn drops it, after that turn's user message and last-model write.
/// `OwnedSemaphorePermit` is `Send` and releases on drop, so the owner can await
/// ACP without parking a Tokio worker on a condition variable.
struct TurnPrepLease {
    // Field drop order matters: release the permit (and its Arc<Semaphore>) first,
    // then prune the Weak gate entry if no holders or waiters remain.
    _permit: tokio::sync::OwnedSemaphorePermit,
    _prune: GatePruneOnDrop,
}

static PREPARATION_GATES: std::sync::LazyLock<
    std::sync::Mutex<
        std::collections::HashMap<PrepGateKey, std::sync::Weak<tokio::sync::Semaphore>>,
    >,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

fn preparation_gate(key: &PrepGateKey) -> std::sync::Arc<tokio::sync::Semaphore> {
    let mut gates = PREPARATION_GATES
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(gate) = gates.get(key).and_then(std::sync::Weak::upgrade) {
        return gate;
    }
    gates.retain(|_, weak| weak.strong_count() > 0);
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
    gates.insert(key.clone(), std::sync::Arc::downgrade(&gate));
    gate
}

fn prune_preparation_gate(key: &PrepGateKey) {
    let mut gates = PREPARATION_GATES
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if gates.get(key).is_some_and(|weak| weak.strong_count() == 0) {
        gates.remove(key);
    }
}

#[cfg(test)]
fn preparation_gate_contains(app_data_dir: &Path, owner: &str) -> bool {
    PREPARATION_GATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .contains_key(&(app_data_dir.to_path_buf(), owner.to_owned()))
}

#[cfg(test)]
fn preparation_gate_has_owner(owner: &str) -> bool {
    PREPARATION_GATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .keys()
        .any(|(_, candidate)| candidate == owner)
}

struct GatePruneOnDrop(PrepGateKey);

impl Drop for GatePruneOnDrop {
    fn drop(&mut self) {
        prune_preparation_gate(&self.0);
    }
}

fn stopped_while_waiting() -> CommandError {
    CommandError::conflict("The response was stopped")
}

impl TurnPrepLease {
    async fn acquire_cancelable(
        app_data_dir: &Path,
        owner: &str,
        cancel: &mut tokio::sync::watch::Receiver<bool>,
    ) -> Result<Self, CommandError> {
        if *cancel.borrow() {
            return Err(stopped_while_waiting());
        }
        // `prune` is declared before `gate` so that if waiting is cancelled or dropped,
        // the `Arc<Semaphore>` inside `permit_fut` drops before `prune` checks strong_count.
        let key = (app_data_dir.to_path_buf(), owner.to_owned());
        let prune = GatePruneOnDrop(key.clone());
        let gate = preparation_gate(&key);
        let permit = {
            let permit_fut = gate.acquire_owned();
            tokio::pin!(permit_fut);
            loop {
                if *cancel.borrow() {
                    return Err(stopped_while_waiting());
                }
                tokio::select! {
                    biased;
                    changed = cancel.changed() => {
                        if changed.is_err() || *cancel.borrow() {
                            return Err(stopped_while_waiting());
                        }
                    }
                    permit = &mut permit_fut => break permit.expect("turn preparation permit"),
                }
            }
        };
        if *cancel.borrow() {
            drop(permit);
            return Err(stopped_while_waiting());
        }
        Ok(Self {
            _permit: permit,
            _prune: prune,
        })
    }

    #[cfg(test)]
    async fn acquire_for(app_data_dir: &Path, owner: &str) -> Self {
        let key = (app_data_dir.to_path_buf(), owner.to_owned());
        let prune = GatePruneOnDrop(key.clone());
        let permit = preparation_gate(&key)
            .acquire_owned()
            .await
            .expect("turn preparation permit");
        Self {
            _permit: permit,
            _prune: prune,
        }
    }

    #[cfg(test)]
    async fn acquire(owner: &str) -> Self {
        Self::acquire_for(Path::new(""), owner).await
    }

    /// Synchronous callers are tests on an OS thread. A free permit is taken
    /// without a runtime. A contended permit waits on a private runtime so it
    /// does not park the worker that the holder needs in order to release it.
    #[cfg(test)]
    fn acquire_blocking(app_data_dir: &Path, owner: &str) -> Self {
        let key = (app_data_dir.to_path_buf(), owner.to_owned());
        let prune = GatePruneOnDrop(key.clone());
        let gate = preparation_gate(&key);
        if let Ok(permit) = gate.clone().try_acquire_owned() {
            return Self {
                _permit: permit,
                _prune: prune,
            };
        }
        if tokio::runtime::Handle::try_current().is_ok() {
            panic!(
                "turn preparation permit is contended on a Tokio worker; await TurnPrepLease::acquire"
            );
        }
        let permit = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("turn preparation runtime")
            .block_on(gate.acquire_owned())
            .expect("turn preparation permit");
        Self {
            _permit: permit,
            _prune: prune,
        }
    }
}

/// Reads that may overlap a commit, then give up. The first two tries stay
/// immediate so a single overlapping write still settles on the next read.
pub(in crate::commands) const PREP_ATTEMPTS: usize = 8;

/// Only retry the reads that supply this envelope. Registration, inbox claim,
/// transcript admission, attachment installation and provider launch each run once.
fn read_stable_context(
    state: &AppState,
    owner: &str,
    use_memory: bool,
    mut still_authorized: impl FnMut() -> Result<bool, CommandError>,
    mut read: impl FnMut() -> Result<ReadTurnContext, CommandError>,
    prep_lease: Option<TurnPrepLease>,
) -> Result<(ReadTurnContext, Option<TurnPrepLease>), CommandError> {
    if !use_memory {
        return Ok((read()?, None));
    }
    let conflict = || {
        CommandError::new(
            crate::app::CommandErrorCode::TurnPreparationConflict,
            "Memory changed while preparing this turn. Start the turn again.",
        )
    };
    let lease = prep_lease.expect("a memory turn acquires its preparation permit before setup");
    let mut before = setup_read_stamp(state, owner)?;
    for attempt in 0..PREP_ATTEMPTS {
        if attempt > 2 {
            std::thread::sleep(std::time::Duration::from_millis(
                20 * u64::try_from(attempt - 2).unwrap_or(1),
            ));
        }
        if attempt > 0 && !still_authorized()? {
            return Err(conflict());
        }
        let value = match read() {
            Err(error)
                if !matches!(
                    error.code,
                    crate::app::CommandErrorCode::WorldRevisionExpired
                        | crate::app::CommandErrorCode::MemoryRevisionExpired
                ) =>
            {
                return Err(error)
            }
            result => result,
        };
        #[cfg(test)]
        if let Ok(value) = &value {
            context_probe::after_read(state, owner, &value.chat.id);
        }
        let after = setup_read_stamp(state, owner)?;
        if before.unchanged(&after) {
            return value.map(|context| (context, Some(lease)));
        }
        if before.binding != after.binding {
            return Err(conflict());
        }
        before = after;
    }
    Err(conflict())
}

#[derive(PartialEq, Eq)]
struct SetupReadStamp {
    folder: DatabaseStamp,
    catalog: Option<DatabaseStamp>,
    binding: String,
}

impl SetupReadStamp {
    fn unchanged(&self, next: &Self) -> bool {
        self.binding == next.binding
            && self.folder.unchanged(&next.folder)
            && match (&self.catalog, &next.catalog) {
                (Some(a), Some(b)) => a.unchanged(b),
                (None, None) => true,
                _ => false,
            }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct DatabaseStamp {
    external: i64,
    schema: i64,
    rows: i64,
    pager: u32,
}

impl DatabaseStamp {
    fn unchanged(&self, next: &Self) -> bool {
        // A positive row count alone includes TEMP and rolled-back writes.
        // A pager advance alone includes empty IMMEDIATE transactions.
        self.external == next.external
            && self.schema == next.schema
            && (self.rows == next.rows || self.pager == next.pager)
    }

    fn read(connection: &rusqlite::Connection) -> Result<Self, CommandError> {
        let error = |_| CommandError::internal("Could not snapshot turn context.");
        let (external, schema, rows) = connection
            .query_row(
                "SELECT data_version, schema_version, total_changes()
             FROM pragma_data_version, pragma_schema_version",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(error)?;
        // The SQL read refreshes the pager's view of external commits first.
        let mut pager = 0;
        connection
            .file_control(Some("main"), rusqlite::FileControl::DataVersion(&mut pager))
            .map_err(error)?;
        Ok(Self {
            external,
            schema,
            rows,
            pager,
        })
    }
}

fn setup_read_stamp(state: &AppState, owner: &str) -> Result<SetupReadStamp, CommandError> {
    let (folder, binding) = {
        let connection = state.store.lock_loupist(owner).map_err(map_store)?;
        (
            DatabaseStamp::read(&connection)?,
            crate::knowledge::call_read::binding(&connection, owner),
        )
    };
    let catalog = if state.store.is_folder_catalog() {
        Some(DatabaseStamp::read(
            &*state.store.lock().map_err(map_store)?,
        )?)
    } else {
        None
    };
    Ok(SetupReadStamp {
        folder,
        catalog,
        binding,
    })
}

/// Admit the home Thread’s standing preferences for research sessions and unattended runs.
pub(super) fn standing_preferences_for_turn(
    state: &AppState,
    profile_id: &str,
    chat: &crate::domain::ChatSession,
    surface: &ChatSurface,
    use_memory: bool,
    cutoff: Option<crate::commands::knowledge::as_of::Cutoff>,
) -> Result<Option<crate::chat::bot_memory::StandingPreferences>, CommandError> {
    if !crate::chat::bot_memory::receives_standing_preferences(surface, use_memory) {
        return Ok(None);
    }
    let home_id = crate::chat::home::home_thread_id(profile_id);
    let loaded = if chat.id == home_id {
        None
    } else {
        state
            .store
            .get_chat(&home_id)
            .map_err(map_store)?
            .filter(|row| row.loupist_id == profile_id)
    };
    let home = if chat.id == home_id {
        chat
    } else {
        match loaded.as_ref() {
            Some(home) => home,
            None => return Ok(None),
        }
    };
    let (_, leaving) = super::saves::pending_bot_memory(state, profile_id, &home.id)?;
    Ok(crate::chat::bot_memory::standing_preferences(
        true, true, home, cutoff, &leaving,
    ))
}

/// The host user's home folder, as the extension resolves `~` (Node's
/// `homedir()` reads the same variable).
fn host_home() -> Option<PathBuf> {
    let variable = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(variable)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(test)]
mod deep_research_tests {
    use super::*;
    use crate::commands::types::ChatDeepResearchRequest;

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    #[test]
    fn a_removed_custom_skill_keeps_its_saved_display_identity() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let workspace = temp.path().join("workspace");
        let owner = "loupist-history";
        crate::test_fixtures::create_folder_loupist(&state.store, owner, &workspace);
        let skill = workspace.join(".loupist/skills/freight-review");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(skill.join("SKILL.md"), "---\nname: freight-review\ndescription: Review freight cost changes.\n---\nReview the inputs.").unwrap();
        std::fs::create_dir_all(skill.join("agents")).unwrap();
        std::fs::write(
            skill.join("agents/openai.yaml"),
            "interface:\n  display_name: Freight Review\n",
        )
        .unwrap();
        let request: ChatSendRequest = serde_json::from_value(serde_json::json!({
            "run_id":"run", "loupist_id":owner, "thread_id":"chat", "prompt":"$freight-review Compare rates",
            "use_memory":false, "update_memory":false, "model_profile_id":"fixture",
            "thinking_level":"low", "run_options":{}, "attachments":[]
        })).unwrap();
        let snapshot =
            agent_harness::workspace::workspace_snapshot(&workspace, &state.artifacts.app_data_dir)
                .unwrap();
        let context = chat_host_context(
            &request,
            &request.prompt,
            ChatSurface::Session,
            &[],
            &[],
            snapshot,
        )
        .unwrap();
        let selections = history_selections(&state, owner, &request, &context);
        assert_eq!(
            selections,
            [crate::domain::HistoricalSelection {
                kind: crate::domain::HistoricalSelectionKind::CustomSkill,
                id: "freight-review".into(),
                name: "Freight Review".into(),
            }]
        );
        let mut chat = crate::test_fixtures::chat_session("chat", owner);
        let mut message =
            crate::test_fixtures::chat_message("request", ChatRole::User, &request.prompt);
        message.historical_selections = selections;
        chat.messages.push(message);
        state.store.create_chat(&chat).unwrap();
        std::fs::remove_dir_all(&skill).unwrap();
        assert!(history_selections(&state, owner, &request, &context).is_empty());
        let saved = state.store.get_chat("chat").unwrap().unwrap();
        let dto = crate::commands::types::chat_dto(&saved).unwrap();
        assert_eq!(
            dto.messages[0].historical_selections[0].name,
            "Freight Review"
        );
        assert!(context.agent_runtime.capability_ids.is_empty());
    }

    #[test]
    fn only_a_session_reply_that_selects_the_enabled_skill_gets_a_time_budget() {
        let enabled = names(&["research", "deep-research"]);
        // The composer's chip and the `/` Skill list both put the Skill's
        // mention in the prompt; the request's Skill list is read from it.
        let selected =
            agent_harness::explicit_skill_names("$deep-research ¿Cómo cambió la oferta de litio?");
        let limit =
            |surface: ChatSurface, handoff, selected: &[String], enabled: &[String], request| {
                deep_research_limit(&surface, handoff, selected, enabled, request, 30, 7)
                    .map(|limit| (limit.limit_ms(), limit.started_at_ms))
            };
        let session = || ChatSurface::Session;
        assert_eq!(
            limit(session(), false, &selected, &enabled, None),
            Some((1_800_000, 7))
        );
        assert_eq!(
            limit(
                session(),
                false,
                &selected,
                &enabled,
                Some(ChatDeepResearchRequest { minutes: 15 })
            ),
            Some((900_000, 7))
        );
        // An ordinary reply, even one that names a limit, has no time budget.
        let ordinary = agent_harness::explicit_skill_names("$research 리튬 공급");
        assert_eq!(
            limit(
                session(),
                false,
                &ordinary,
                &enabled,
                Some(ChatDeepResearchRequest { minutes: 60 })
            ),
            None
        );
        assert_eq!(
            limit(session(), false, &selected, &names(&["research"]), None),
            None
        );
        // Bot, a hand-off and every unattended run stay ordinary (9.4 "Out").
        for surface in [
            ChatSurface::Bot,
            ChatSurface::Scheduled,
            ChatSurface::PriceSetup,
            ChatSurface::Delegated {
                handoff_id: "handoff-1".into(),
            },
        ] {
            assert_eq!(limit(surface, false, &selected, &enabled, None), None);
        }
        assert_eq!(limit(session(), true, &selected, &enabled, None), None);
    }

    #[test]
    fn a_request_may_name_only_an_offered_limit() {
        assert!(validate_deep_research(None).is_ok());
        for minutes in [15, 30, 60] {
            assert!(validate_deep_research(Some(ChatDeepResearchRequest { minutes })).is_ok());
        }
        for minutes in [0, 20, 120] {
            assert!(validate_deep_research(Some(ChatDeepResearchRequest { minutes })).is_err());
        }
    }
}

#[cfg(test)]
pub(in crate::commands) mod context_probe {
    use super::*;
    use std::sync::{LazyLock, Mutex};

    type Callback = Arc<dyn Fn(&AppState, &str, &str) + Send + Sync>;
    static CALLBACKS: LazyLock<Mutex<std::collections::HashMap<PathBuf, Callback>>> =
        LazyLock::new(Default::default);

    pub(in crate::commands) struct Probe(PathBuf);

    impl Drop for Probe {
        fn drop(&mut self) {
            CALLBACKS.lock().unwrap().remove(&self.0);
        }
    }

    pub(in crate::commands) fn install(
        state: &AppState,
        callback: impl Fn(&AppState, &str, &str) + Send + Sync + 'static,
    ) -> Probe {
        let root = state.artifacts.app_data_dir.clone();
        assert!(CALLBACKS
            .lock()
            .unwrap()
            .insert(root.clone(), Arc::new(callback))
            .is_none());
        Probe(root)
    }

    pub(super) fn after_read(state: &AppState, owner: &str, thread: &str) {
        let callback = CALLBACKS
            .lock()
            .unwrap()
            .get(&state.artifacts.app_data_dir)
            .cloned();
        if let Some(callback) = callback {
            let before = setup_read_stamp(state, owner).unwrap();
            callback(state, owner, thread);
            let after = setup_read_stamp(state, owner).unwrap();
            if before != after {
                eprintln!("synthetic context transaction: folder {:?} -> {:?}, catalog {:?} -> {:?}, same binding {}", before.folder, after.folder, before.catalog, after.catalog, before.binding == after.binding);
            }
        }
    }
}

#[cfg(test)]
mod prep_permit_tests {
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use super::{
        admit_chat_turn_async, preparation_gate_contains, preparation_gate_has_owner, TurnPrepLease,
    };
    use crate::{
        app::{AppState, CommandErrorCode, QuarantineSource},
        commands::{
            chat_runtime::ChatEventSink,
            tests::{
                chat,
                chat_behavior::{pi_artifacts, send_request},
                initialized_workspace, profile, seed_profile,
            },
        },
        runs::coordinator::RunKind,
    };

    /// One worker. Owner A holds the permit across an await. Sibling B waits for
    /// the same Loupist. Unrelated C must finish before A releases, then B runs.
    #[tokio::test(flavor = "current_thread")]
    async fn same_loupist_permit_yields_the_worker() {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let owner = format!("prep-permit-{id}");
        let other = format!("prep-permit-other-{id}");
        let order = Arc::new(Mutex::new(Vec::new()));

        let (holding_tx, holding_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let owner_a = owner.clone();
        let order_a = Arc::clone(&order);
        let task_a = tokio::spawn(async move {
            let lease = TurnPrepLease::acquire(&owner_a).await;
            order_a.lock().expect("order").push("A-held");
            holding_tx.send(()).expect("holding");
            release_rx.await.expect("release");
            drop(lease);
            order_a.lock().expect("order").push("A-done");
        });
        tokio::time::timeout(Duration::from_secs(2), holding_rx)
            .await
            .expect("A never acquired")
            .expect("A dropped");

        let (waiting_tx, waiting_rx) = tokio::sync::oneshot::channel();
        let order_b = Arc::clone(&order);
        let owner_b = owner.clone();
        let task_b = tokio::spawn(async move {
            order_b.lock().expect("order").push("B-waiting");
            waiting_tx.send(()).expect("waiting");
            let lease = TurnPrepLease::acquire(&owner_b).await;
            order_b.lock().expect("order").push("B-held");
            drop(lease);
        });
        tokio::time::timeout(Duration::from_secs(2), waiting_rx)
            .await
            .expect("B never started")
            .expect("B dropped");
        tokio::task::yield_now().await;

        let order_c = Arc::clone(&order);
        let other_c = other.clone();
        let task_c = tokio::spawn(async move {
            let lease = TurnPrepLease::acquire(&other_c).await;
            order_c.lock().expect("order").push("C-done");
            drop(lease);
        });
        tokio::time::timeout(Duration::from_secs(2), task_c)
            .await
            .expect("C starved while A held the permit")
            .expect("C panicked");
        assert!(
            !order.lock().expect("order").contains(&"B-held"),
            "B took the permit before A released it"
        );

        release_tx.send(()).expect("release");
        tokio::time::timeout(Duration::from_secs(2), task_a)
            .await
            .expect("A deadlocked")
            .expect("A panicked");
        tokio::time::timeout(Duration::from_secs(2), task_b)
            .await
            .expect("B deadlocked")
            .expect("B panicked");

        let seen = order.lock().expect("order").clone();
        let at = |mark: &str| seen.iter().position(|entry| *entry == mark).unwrap();
        assert!(at("C-done") < at("A-done"));
        assert!(at("A-done") < at("B-held"));
        assert!(!preparation_gate_has_owner(&owner));
        assert!(!preparation_gate_has_owner(&other));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelling_a_queued_interactive_turn_stops_immediately_without_starting() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        initialized_workspace(&workspace, "queued-cancel");
        let mut state = AppState::for_test(root.path().join("app"));
        Arc::make_mut(&mut state.artifacts).pi = Some(pi_artifacts(
            root.path().join("unused-pi"),
            root.path().join("unused-runtime"),
        ));
        let owner = format!("loupist-queued-cancel-{}", uuid::Uuid::new_v4().simple());
        let loupist = profile(&owner, &workspace, 1);
        seed_profile(&state.store, &loupist);
        let thread = chat("chat-queued-cancel", &owner, 1);
        state.store.create_chat(&thread).unwrap();

        // Hold the per-Loupist preparation permit as if another turn is in setup/ACP preopen.
        let held_lease = TurnPrepLease::acquire_for(&state.artifacts.app_data_dir, &owner).await;
        assert!(preparation_gate_contains(
            &state.artifacts.app_data_dir,
            &owner
        ));

        let mut changes = state.run_coordinator.subscribe();
        let mut request = send_request(
            "queued-interactive-run",
            &owner,
            &thread.id,
            "Check margins",
        );
        request.use_memory = true;
        let emitted = Arc::new(AtomicUsize::new(0));
        let seen_events = Arc::clone(&emitted);
        let sink = ChatEventSink::new(move |_| {
            seen_events.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let state_for_turn = state.clone();
        let queued_task = tokio::spawn(async move {
            admit_chat_turn_async(request, sink, &state_for_turn, None).await
        });

        // Wait until the queued turn registers itself before blocking on the permit.
        tokio::time::timeout(Duration::from_secs(2), changes.changed())
            .await
            .expect("queued turn never registered before waiting on the permit")
            .expect("coordinator closed");
        tokio::task::yield_now().await;

        // First Stop attempt must succeed immediately while the permit is still held.
        state
            .cancel_run("queued-interactive-run", RunKind::Chat)
            .await
            .expect("Stop must find a queued turn immediately");

        let outcome = tokio::time::timeout(Duration::from_secs(2), queued_task)
            .await
            .expect("cancelled queued turn waited for the held permit")
            .expect("queued turn panicked");
        let failure = outcome.err().expect("cancelled queued turn must not admit");
        assert_eq!(failure.error.code, CommandErrorCode::Conflict);
        assert_eq!(emitted.load(Ordering::SeqCst), 0);
        assert!(state
            .store
            .get_chat(&thread.id)
            .unwrap()
            .unwrap()
            .messages
            .is_empty());
        // Registration must have been cleaned up on early exit.
        assert!(state
            .cancel_run("queued-interactive-run", RunKind::Chat)
            .await
            .is_err());

        // Dropping the held permit must never start the stopped turn and must prune the gate.
        drop(held_lease);
        tokio::task::yield_now().await;
        assert!(state
            .store
            .get_chat(&thread.id)
            .unwrap()
            .unwrap()
            .messages
            .is_empty());
        assert!(!preparation_gate_contains(
            &state.artifacts.app_data_dir,
            &owner
        ));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn rejected_owner_validation_never_inserts_or_retains_a_permit_gate() {
        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::for_test(root.path().join("app"));
        Arc::make_mut(&mut state.artifacts).pi = Some(pi_artifacts(
            root.path().join("unused-pi"),
            root.path().join("unused-runtime"),
        ));

        let invalid_owner = format!("invalid\0owner-{}", uuid::Uuid::new_v4().simple());
        let quarantined_owner = format!("quarantined-owner-{}", uuid::Uuid::new_v4().simple());
        let missing_owner = format!("missing-owner-{}", uuid::Uuid::new_v4().simple());
        state.quarantine_loupist(
            &quarantined_owner,
            QuarantineSource::Deletion,
            "pending deletion",
        );

        for (run_id, owner, expected_code) in [
            (
                "rejected-invalid",
                invalid_owner.as_str(),
                CommandErrorCode::InvalidRequest,
            ),
            (
                "rejected-quarantined",
                quarantined_owner.as_str(),
                CommandErrorCode::LoupistStorageUnavailable,
            ),
            (
                "rejected-missing",
                missing_owner.as_str(),
                CommandErrorCode::NotFound,
            ),
        ] {
            let mut request = send_request(run_id, owner, "chat-any", "Check margins");
            request.use_memory = true;
            let error = admit_chat_turn_async(
                request,
                ChatEventSink::new(|_| panic!("rejected owner emitted an event")),
                &state,
                None,
            )
            .await
            .err()
            .expect("rejected owner must fail admission");
            assert_eq!(error.error.code, expected_code, "owner={owner}");
            assert!(
                !preparation_gate_has_owner(owner),
                "rejected owner `{owner}` must not insert or retain a preparation gate"
            );
        }
    }
}
