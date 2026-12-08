//! Typed Home intake. The host assigns the Home, run and transcript IDs.
#[cfg(test)]
mod tests;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{
    app::{AppState, CommandError},
    chat::{
        bot_inbox::{self, BotInboxAttachment, BotInboxItem, BotInboxPreview, Submission},
        home,
    },
};

use super::{
    attachments::prepare_chat_attachments,
    map_internal, map_store, require_text,
    types::{
        ChatArtifactSelection, ChatAttachmentInput, ChatDeepResearchRequest, ChatKnowledgePin,
        ChatSendRequest,
    },
    MAX_PROMPT_BYTES,
};

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(deny_unknown_fields)]
pub struct BotInboxDraft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub plan_provider: Option<String>,
    pub prompt: String,
    pub use_memory: bool,
    pub update_memory: bool,
    pub as_of: Option<String>,
    pub model_profile_id: String,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub mentioned_connection_ids: Vec<String>,
    pub attachments: Vec<ChatAttachmentInput>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub pins: Vec<ChatKnowledgePin>,
    pub selected_artifact: Option<ChatArtifactSelection>,
    #[serde(rename = "deepResearch")]
    pub deep_research: Option<ChatDeepResearchRequest>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BotInboxSubmitRequest {
    pub loupist_id: String,
    pub client_uuid: String,
    pub draft: BotInboxDraft,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BotInboxRequest {
    pub loupist_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BotInboxEntryRequest {
    pub loupist_id: String,
    pub client_uuid: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BotInboxEditRequest {
    pub loupist_id: String,
    pub client_uuid: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub revision: i64,
    pub prompt: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BotInboxConnectivityRequest {
    pub online: bool,
}

fn owner(state: &AppState, owner: &str) -> Result<(), CommandError> {
    require_text(owner, "Loupist", 512)?;
    state.ensure_loupist_available(owner)?;
    if state
        .store
        .get_loupist_recorded(owner)
        .map_err(map_store)?
        .is_none()
    {
        return Err(CommandError::not_found("Loupist"));
    }
    Ok(())
}

fn client_uuid(id: &str) -> Result<String, CommandError> {
    uuid::Uuid::try_parse(id)
        .map(|id| id.to_string())
        .map_err(|_| CommandError::invalid("Bot submission ID must be a UUID"))
}

fn validate_prompt(prompt: &str) -> Result<&str, CommandError> {
    let prompt = prompt.trim();
    if prompt.len() > MAX_PROMPT_BYTES || prompt.contains('\0') {
        return Err(CommandError::invalid(format!(
            "prompt must contain at most {MAX_PROMPT_BYTES} bytes"
        )));
    }
    Ok(prompt)
}

pub(super) fn submit(
    state: &AppState,
    request: BotInboxSubmitRequest,
) -> Result<BotInboxItem, CommandError> {
    let BotInboxSubmitRequest {
        loupist_id,
        client_uuid: id,
        draft,
    } = request;
    owner(state, &loupist_id)?;
    let id = client_uuid(&id)?;
    // Fingerprint the requested settings, before Auto and defaults are frozen.
    // Idempotency still works when those defaults or the model catalog change.
    let fingerprint = crate::util::sha256(&serde_json::to_vec(&draft).map_err(map_internal)?);
    if let Some(saved) =
        bot_inbox::existing(state, &loupist_id, &id, &fingerprint).map_err(map_store)?
    {
        return Ok(saved);
    }
    let prompt = validate_prompt(&draft.prompt)?.to_owned();
    if prompt.is_empty() && draft.attachments.is_empty() {
        return Err(CommandError::invalid(
            "a prompt or at least one attachment is required",
        ));
    }
    super::chat_runtime::setup::validate_turn_as_of(draft.as_of.as_deref())?;
    super::chat_runtime::setup::validate_deep_research(draft.deep_research)?;
    super::knowledge::validate_selected_references(&draft.pins)?;
    let attachments = prepare_chat_attachments(&draft.attachments)?;
    let (model_profile_id, thinking_level, run_options) =
        if let Some(model) = draft.model_profile_id.strip_prefix("google-antigravity/") {
            if draft.plan_provider.is_some()
                || !draft.run_options.is_empty()
                || !attachments.is_empty()
                || !draft.pins.is_empty()
                || !draft.mentioned_connection_ids.is_empty()
                || draft.as_of.is_some()
                || draft.selected_artifact.is_some()
                || draft.deep_research.is_some()
            {
                return Err(CommandError::invalid(
                    "Choose an available Gemini model for a text-only message.",
                ));
            }
            crate::commands::provider_runtimes::google::validate_thinking_level(
                state,
                model,
                &draft.thinking_level,
            )?;
            (
                draft.model_profile_id,
                draft.thinking_level,
                Default::default(),
            )
        } else {
            let level = if draft.thinking_level.is_empty() {
                crate::providers::auto::research_level(state, &loupist_id, &draft.model_profile_id)?
            } else {
                draft.thinking_level
            };
            let choice = crate::providers::auto::admit(
                state,
                &draft.model_profile_id,
                &level,
                &draft.run_options,
            )?;
            if let Some(provider) = &draft.plan_provider {
                if provider != "openai"
                    || &choice.model.provider != provider
                    || choice.model.id != draft.model_profile_id
                    || crate::providers::catalog::saved_credential_kind(
                        &state.pi_agent_data_dir()?,
                        provider,
                    )?
                    .as_deref()
                        != Some("oauth")
                {
                    return Err(CommandError::new(
                        "provider_unavailable",
                        "The selected ChatGPT subscription is unavailable.",
                    ));
                }
            }
            (choice.model.id, choice.thinking_level, choice.run_options)
        };
    let thread_id = home::home_thread_id(&loupist_id);
    let branch = state
        .store
        .get_chat_in_loupist(&loupist_id, &thread_id)
        .ok()
        .flatten()
        .as_ref()
        .map(bot_inbox::branch);
    let turn = ChatSendRequest {
        plan_provider: draft.plan_provider,
        run_id: String::new(),
        loupist_id: loupist_id.clone(),
        thread_id,
        prompt: prompt.clone(),
        use_memory: draft.use_memory,
        update_memory: draft.update_memory,
        as_of: draft.as_of,
        model_profile_id,
        thinking_level,
        run_options,
        mentioned_connection_ids: draft.mentioned_connection_ids,
        attachments: Vec::new(),
        pins: draft.pins,
        selected_artifact: draft.selected_artifact,
        deep_research: draft.deep_research,
    };
    let preview = BotInboxPreview {
        prompt,
        attachments: attachments
            .iter()
            .map(|file| BotInboxAttachment {
                filename: file.record.filename.clone(),
                media_type: file.record.media_type.clone(),
                size_bytes: file.bytes.len() as u32,
            })
            .collect(),
        as_of: turn.as_of.clone(),
        use_memory: turn.use_memory,
        update_memory: turn.update_memory,
        model_profile_id: turn.model_profile_id.clone(),
        pins: turn.pins.clone(),
        selected_artifact: turn.selected_artifact.clone(),
    };
    let saved = bot_inbox::enqueue(
        state,
        &id,
        &fingerprint,
        Submission {
            turn,
            preview,
            attachments: attachments.into_iter().map(|file| file.bytes).collect(),
            branch,
        },
    )
    .map_err(map_store)?;
    Ok(saved)
}

#[tauri::command(async)]
pub fn bot_submit(
    request: BotInboxSubmitRequest,
    state: State<'_, AppState>,
) -> Result<BotInboxItem, CommandError> {
    let owner = request.loupist_id.clone();
    let item = submit(&state, request)?;
    bot_inbox::changed(&state, &owner, [item.clone()]);
    bot_inbox::wake(&state, &owner);
    Ok(item)
}

#[tauri::command(async)]
pub fn bot_inbox_snapshot(
    request: BotInboxRequest,
    state: State<'_, AppState>,
) -> Result<Vec<BotInboxItem>, CommandError> {
    owner(&state, &request.loupist_id)?;
    // Opening a folder reconciles terminal receipts left by the prior host.
    let _ = state.store.lock_loupist(&request.loupist_id);
    bot_inbox::snapshot(&state, &request.loupist_id).map_err(map_store)
}

#[tauri::command(async)]
pub fn bot_inbox_edit(
    request: BotInboxEditRequest,
    state: State<'_, AppState>,
) -> Result<BotInboxItem, CommandError> {
    owner(&state, &request.loupist_id)?;
    let item = bot_inbox::edit(
        &state,
        &request.loupist_id,
        &client_uuid(&request.client_uuid)?,
        request.revision,
        validate_prompt(&request.prompt)?,
    )
    .map_err(map_store)?;
    bot_inbox::changed(&state, &request.loupist_id, [item.clone()]);
    Ok(item)
}

#[tauri::command(async)]
pub fn bot_inbox_withdraw(
    request: BotInboxEntryRequest,
    state: State<'_, AppState>,
) -> Result<BotInboxItem, CommandError> {
    owner(&state, &request.loupist_id)?;
    let item = bot_inbox::withdraw(
        &state,
        &request.loupist_id,
        &client_uuid(&request.client_uuid)?,
    )
    .map_err(map_store)?;
    bot_inbox::changed(&state, &request.loupist_id, [item.clone()]);
    bot_inbox::wake(&state, &request.loupist_id);
    Ok(item)
}

#[tauri::command(async)]
pub fn bot_inbox_resume(
    request: BotInboxRequest,
    state: State<'_, AppState>,
) -> Result<Vec<BotInboxItem>, CommandError> {
    owner(&state, &request.loupist_id)?;
    let items = bot_inbox::resume(&state, &request.loupist_id).map_err(map_store)?;
    bot_inbox::changed(&state, &request.loupist_id, items.iter().cloned());
    bot_inbox::wake(&state, &request.loupist_id);
    Ok(items)
}

#[tauri::command(async)]
pub fn bot_inbox_connectivity(
    request: BotInboxConnectivityRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    bot_inbox::set_online(&state, request.online).map_err(map_store)
}
