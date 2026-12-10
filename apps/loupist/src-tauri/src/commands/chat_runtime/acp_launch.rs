//! Pre-admission launch and prompt preparation for Google Antigravity ACP turns.

use std::{collections::BTreeSet, path::Path, sync::Arc};

use serde_json::Value;

use super::{
    launch::{build_turn_capture, build_turn_envelope, CaptureSetupParams, CardUpdate},
    setup::TurnEnvelopeInputs,
    *,
};
use crate::{
    commands::provider_runtimes::{
        acp::AcpPromptBlock,
        google::{self, Client},
    },
    commands::tool_executor::AppToolExecutor,
    domain::{ChatMessage, ChatRole, ChatSession, LoupistProfile},
    mcp_bridge::{McpBridgeConfig, McpBridgeHandle},
    providers::catalog::ExecutionModelLock,
};

const SYSTEM_PROMPT_MD: &str = include_str!("../../../../agent/SYSTEM.md");
const MAX_EXPLICIT_SKILL_BYTES: usize = 24 * 1024;

pub(super) struct PreopenedAcpTurn {
    pub capture: Arc<ToolCapture>,
    pub result_links: std::sync::mpsc::Receiver<(String, String)>,
    pub entity_links: std::sync::mpsc::Receiver<(String, Vec<String>)>,
    pub card_rx: tokio::sync::mpsc::UnboundedReceiver<(Option<String>, CardUpdate)>,
    pub mcp_bridge: McpBridgeHandle,
    pub client: Client,
    pub execution_model: ExecutionModelLock,
    pub turn_envelope: String,
    #[cfg(feature = "eval-harness")]
    pub trace_payload: Value,
    #[cfg(feature = "eval-harness")]
    pub language: String,
    #[cfg(feature = "eval-harness")]
    pub display_currency: Option<String>,
}

impl PreopenedAcpTurn {
    pub(super) async fn close(self, stop: bool) {
        let _ = self.client.close(stop).await;
        self.mcp_bridge.shutdown().await;
    }
}

pub(super) struct PreopenAcpParams<'a> {
    pub state: &'a AppState,
    pub run_id: &'a str,
    pub request: &'a ChatSendRequest,
    pub profile: &'a LoupistProfile,
    pub workspace_dir: &'a Path,
    pub scratch_dir: &'a Path,
    pub policy: crate::broker::ToolPolicy,
    pub native_roots: crate::agent_harness::native_policy::NativeRoots,
    pub harness: &'a AgentHarnessSnapshot,
    pub preloaded_capabilities: BTreeSet<String>,
    pub enabled_component_ids: &'a [String],
    pub runtime_components: &'a [crate::agent_harness::AgentRuntimeComponent],
    pub model: &'a crate::providers::catalog::ConfiguredModel,
    pub thinking_level: &'a str,
    pub execution_model: ExecutionModelLock,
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
    pub saved_keys_needing_permission: &'a std::collections::BTreeSet<String>,
    pub web_search_policy: crate::web::WebSearchPolicy,
    pub envelope: TurnEnvelopeInputs,
    pub continue_plan_path: Option<&'a str>,
    pub pending_user_message: &'a ChatMessage,
    pub explicit_skill_names: &'a [String],
    pub enabled_skill_ids: &'a [String],
    pub learning_skill_active: bool,
    pub on_event: &'a ChatEventSink,
    pub cancel: &'a mut tokio::sync::watch::Receiver<bool>,
}

pub(super) async fn preopen_acp_turn(
    mut params: PreopenAcpParams<'_>,
) -> Result<PreopenedAcpTurn, CommandError> {
    let mut envelope_inputs = params.envelope;
    agent_harness::interface::resolve_language(&mut envelope_inputs.appearance.language);
    #[cfg(feature = "eval-harness")]
    let eval_language = envelope_inputs.appearance.language.clone();
    #[cfg(feature = "eval-harness")]
    let eval_display_currency = envelope_inputs.appearance.display_currency.clone();
    let capture_bundle = build_turn_capture(CaptureSetupParams {
        state: params.state,
        profile: params.profile,
        run_id: params.run_id,
        request: params.request,
        chat: params.chat,
        assistant_message_id: params.assistant_message_id,
        user_message_id: params.user_message_id,
        reset_witness: params.reset_witness,
        surface: params.surface,
        host_handoff: params.host_handoff,
        untrusted_context: params.untrusted_context,
        retained_handoff_text: params.retained_handoff_text,
        handoff_trust: params.handoff_trust,
        has_attachments_or_images: params.has_attachments_or_images,
        envelope: &envelope_inputs,
        native_roots: params.native_roots,
        scratch_dir: params.scratch_dir,
        saved_keys_needing_permission: params.saved_keys_needing_permission,
        web_search_policy: params.web_search_policy,
        provider: &params.model.provider,
        execution_model: &params.execution_model,
        on_event: params.on_event,
        cancel: params.cancel.clone(),
    });

    let turn_envelope = build_turn_envelope(
        envelope_inputs,
        params.state,
        params.profile,
        params.request.use_memory,
        params.surface,
        &capture_bundle.capture,
    )
    .await?;

    let defer_bot_replies = params.surface.is_bot();
    let turn_envelope = crate::commands::attachments::attach_handoff_note(
        &turn_envelope,
        Some(params.pending_user_message),
    );
    let previous_reply = params
        .chat
        .messages
        .iter()
        .rev()
        .find(|message| message.role == ChatRole::Assistant)
        .filter(|message| {
            !defer_bot_replies || !crate::commands::attachments::defer_bot_history_reply(message)
        });
    let turn_envelope = agent_harness::attach_unlinked_figures(&turn_envelope, previous_reply);
    let turn_envelope = if let Some(limit) =
        crate::runs::budget::for_chat(&params.profile.id, &params.chat.id)
            .and_then(|budget| budget.time_limit())
    {
        agent_harness::attach_deep_research_budget(
            &turn_envelope,
            limit.limit_minutes(),
            limit.grace_minutes(),
            params.continue_plan_path,
        )
    } else {
        turn_envelope
    };
    let turn_envelope = if let Some(path) = params.continue_plan_path {
        let mut fields: Value = serde_json::from_str(&turn_envelope).map_err(map_internal)?;
        fields[agent_harness::DEEP_RESEARCH_CONTINUE_BLOCK] =
            serde_json::json!({ "active_plan_path": path });
        fields.to_string()
    } else {
        turn_envelope
    };

    let (system_prompt_append, skill_references) = build_acp_system_prompt(
        params.explicit_skill_names,
        params.enabled_skill_ids,
        params.learning_skill_active,
        params.runtime_components,
    );

    #[cfg(feature = "eval-harness")]
    let trace_payload = serde_json::from_str::<Value>(&turn_envelope).unwrap_or(Value::Null);

    let executor = Arc::new(AppToolExecutor {
        state: params.state.clone(),
        capture: Arc::clone(&capture_bundle.capture),
        loupist_id: params.profile.id.clone(),
        capability_ids: params.harness.capability_ids.iter().cloned().collect(),
    });

    let mcp_bridge = McpBridgeHandle::start(McpBridgeConfig {
        policy: params.policy,
        executor,
        broker_dir: params.state.artifacts.broker_dir.clone(),
        workspace_dir: params.workspace_dir.to_path_buf(),
        enabled_capabilities: params.enabled_component_ids.iter().cloned().collect(),
        preloaded_capabilities: params.preloaded_capabilities,
        initial_mcp_tools: Vec::new(),
        skill_references,
    })
    .await
    .map_err(|error| CommandError::unavailable(&format!("Loupist MCP bridge: {error}")))?;

    let client = match google::open_for_turn(
        params.state,
        &params.model.model,
        params.thinking_level,
        system_prompt_append,
        &mcp_bridge,
        params.cancel,
    )
    .await
    {
        Ok(client) => client,
        Err(error) => {
            mcp_bridge.shutdown().await;
            return Err(error);
        }
    };

    params.execution_model.thinking_level = client.thinking_level.clone();
    params.execution_model.name = client.model.name.clone();
    if params.surface.is_bot() {
        if let Ok(selection) = crate::commands::workspace_ui::composer_model::for_bot_request(
            params.state,
            &params.profile.id,
            &params.request.model_profile_id,
            &params.execution_model,
        ) {
            if let Ok(mut guard) = capture_bundle.capture.research_handoffs.try_lock() {
                guard.bind_model(params.execution_model.clone(), selection);
            }
        }
    }

    Ok(PreopenedAcpTurn {
        capture: capture_bundle.capture,
        result_links: capture_bundle.result_rx,
        entity_links: capture_bundle.entity_rx,
        card_rx: capture_bundle.card_rx,
        mcp_bridge,
        client,
        execution_model: params.execution_model,
        turn_envelope,
        #[cfg(feature = "eval-harness")]
        trace_payload,
        #[cfg(feature = "eval-harness")]
        language: eval_language,
        #[cfg(feature = "eval-harness")]
        display_currency: eval_display_currency,
    })
}

pub(super) fn build_acp_system_prompt(
    requested_skills: &[String],
    enabled_skill_ids: &[String],
    learning_skill_active: bool,
    runtime_components: &[crate::agent_harness::AgentRuntimeComponent],
) -> (String, crate::mcp_bridge::SkillReferences) {
    let mut references = crate::mcp_bridge::SkillReferences::new();
    let mut sections = Vec::with_capacity(6);
    sections.push(SYSTEM_PROMPT_MD.trim().to_owned());
    sections.push(
        "## Antigravity MCP Runtime\n\
         All built-in client tools are disabled in this session. Access workspace files strictly through the Loupist MCP workspace tools (`read`, `write`, `edit`, `ls`, `find`, `grep`) and invoke all Loupist research, data connection, memory, artifact, chart, and scheduling tools provided by the `loupist` MCP server through `call_mcp_tool` with `ServerName` set to `loupist`, the listed `ToolName`, and an `Arguments` object matching its schema. Use `capability_load` followed by `mcp_call` (or newly listed connection tools) when a task requires an external OpenBB or custom MCP connection."
            .to_owned(),
    );

    let connections: Vec<String> = runtime_components
        .iter()
        .filter(|component| component.connection.is_some() || component.server_id.is_some())
        .map(|component| {
            format!(
                "- `{}` ({}): {}",
                component.id, component.name, component.description
            )
        })
        .collect();
    if !connections.is_empty() {
        let mut lines = vec!["## Data Connections".to_owned()];
        lines.extend(connections);
        sections.push(lines.join("\n"));
    }

    let skills = agent_harness::skill_catalog(enabled_skill_ids);
    if !skills.is_empty() {
        let mut catalog_lines = vec!["## Available Skills".to_owned()];
        for skill in &skills {
            if skill.enabled || (learning_skill_active && skill.id == "learning") {
                catalog_lines.push(format!(
                    "- `{}` ({}): {}",
                    skill.id, skill.name, skill.description
                ));
            }
        }
        sections.push(catalog_lines.join("\n"));
    }

    let mut skill_bodies = Vec::new();
    let mut loaded_bytes = 0usize;
    let mut to_load: Vec<&str> = requested_skills.iter().map(String::as_str).collect();
    if learning_skill_active && !to_load.contains(&"learning") {
        to_load.push("learning");
    }
    for skill_id in to_load {
        let Some(body) = agent_harness::bundled_skill_content(skill_id)
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
        else {
            continue;
        };
        let files = agent_harness::bundled_skill_support_files(skill_id);
        let size = body.len() + files.iter().map(|(_, bytes)| bytes.len()).sum::<usize>();
        if loaded_bytes + size > MAX_EXPLICIT_SKILL_BYTES {
            continue;
        }
        loaded_bytes += size;
        skill_bodies.push(format!("### Skill `{skill_id}`\n{body}"));
        // These are the sealed manifest's embedded bytes. An MCP reference lookup
        // never follows a path or symlink supplied by the workspace.
        for &(path, bytes) in files {
            if let Some((_, name)) = path.split_once("/references/") {
                references.insert(format!("references/{name}"), bytes);
            }
        }
    }
    if !skill_bodies.is_empty() {
        sections.push(skill_bodies.join("\n\n"));
    }

    (sections.join("\n\n"), references)
}

pub(super) fn build_acp_prompt_blocks(
    prompt_text: String,
    images: Vec<PiImageContent>,
) -> Vec<AcpPromptBlock> {
    let mut blocks = Vec::with_capacity(1 + images.len());
    blocks.push(AcpPromptBlock::Text(prompt_text));
    for image in images {
        blocks.push(AcpPromptBlock::Image {
            data: image.data,
            mime_type: image.mime_type,
        });
    }
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_skill_bodies_and_references_share_the_byte_limit() {
        let skills: Vec<_> = agent_harness::skill_catalog(&[])
            .into_iter()
            .map(|entry| entry.id)
            .collect();
        let (prompt, references) = build_acp_system_prompt(&skills, &skills, false, &[]);
        let mut admitted_bytes = references.values().map(|bytes| bytes.len()).sum::<usize>();
        for id in skills {
            if prompt.contains(&format!("### Skill `{id}`\n")) {
                admitted_bytes += agent_harness::bundled_skill_content(&id).unwrap().len();
            }
        }
        assert!(admitted_bytes > 0 && admitted_bytes <= MAX_EXPLICIT_SKILL_BYTES);
    }
}
