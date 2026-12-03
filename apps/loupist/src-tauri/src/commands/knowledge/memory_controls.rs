use super::*;
use crate::knowledge::{
    memory_controls as storage, memory_controls::MemoryControls, memory_reset,
    memory_reset::ResetCounts,
};

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PauseRequest {
    pub loupist_id: String,
    pub record_id: String,
    pub paused: bool,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetRequest {
    pub loupist_id: String,
    pub confirm: bool,
    pub expected: ResetCounts,
}

#[tauri::command(async)]
pub fn knowledge_memory_controls(
    state: State<'_, AppState>,
    request: KnowledgeCatalogRequest,
) -> Result<MemoryControls, CommandError> {
    admit(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id, |tx, _| {
        storage::load(tx, &request.loupist_id)
    })
}
#[tauri::command(async)]
pub fn knowledge_lens_pause(
    state: State<'_, AppState>,
    request: PauseRequest,
) -> Result<MemoryControls, CommandError> {
    let _activity = admit_mutation(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id, |tx, _| {
        storage::pause(tx, &request.loupist_id, &request.record_id, request.paused)
    })
}
#[tauri::command(async)]
pub fn knowledge_memory_reset_preview(
    state: State<'_, AppState>,
    request: KnowledgeCatalogRequest,
) -> Result<ResetCounts, CommandError> {
    admit(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id, |tx, _| {
        memory_reset::preview(tx, &request.loupist_id)
    })
}
#[tauri::command(async)]
pub fn knowledge_memory_reset(
    state: State<'_, AppState>,
    request: ResetRequest,
) -> Result<ResetCounts, CommandError> {
    let _activity = admit_mutation(&state, &request.loupist_id)?;
    if !request.confirm {
        return Err(CommandError::invalid("Reset needs confirmation"));
    }
    let (counts, retired) = with_loupist_knowledge(&state, &request.loupist_id, |tx, blobs| {
        let before =
            crate::store::pending_save::headers(tx, &request.loupist_id).unwrap_or_default();
        let counts = memory_reset::reset(
            tx,
            blobs,
            &request.loupist_id,
            &request.expected,
            crate::commands::now_ms(),
        )?;
        Ok((counts, before))
    })?;
    for ticket in retired {
        crate::commands::chat_runtime::saves::publish_stored(
            &state,
            &request.loupist_id,
            &ticket.thread_id,
            &ticket.message_id,
            None,
        );
    }
    crate::store::pending_save::reconcile(
        &state.store,
        &request.loupist_id,
        crate::commands::now_ms(),
    )
    .map_err(crate::commands::map_store)?;
    state.graph.wake();
    Ok(counts)
}
