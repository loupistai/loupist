//! The user's answer to an approval card in a running Chat (composer spec D3).

use serde::Deserialize;
use tauri::State;

use crate::{
    app::{AppState, CommandError},
    chat::approvals::ApprovalDecision,
};

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct ApprovalDecideRequest {
    loupist_id: String,
    request_id: String,
    #[cfg_attr(test, ts(optional))]
    snapshot_epoch: Option<String>,
    #[cfg_attr(test, ts(optional))]
    snapshot_revision: Option<u64>,
    decision: ApprovalDecision,
}

/// Resumes the waiting tool call. "Always" is stored by the connection service for
/// this Loupist, connection and tool, and stays revocable in Settings › Connections.
#[tauri::command(rename_all = "snake_case")]
pub(crate) async fn chat_approval_decide(
    request: ApprovalDecideRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let receipt = crate::app::off_main_thread(&state, move |state| {
        state.ensure_loupist_available(&request.loupist_id)?;
        super::attention::guarded(
            state,
            &request.loupist_id,
            request.snapshot_epoch.as_deref(),
            request.snapshot_revision,
            || {
                crate::chat::waiting::submit(
                    &request.loupist_id,
                    &request.request_id,
                    request.decision,
                )
                .map_err(|_| CommandError::conflict("This approval is no longer waiting"))
            },
        )
    })
    .await?;
    if receipt.await.unwrap_or(false) {
        Ok(())
    } else {
        Err(CommandError::conflict(
            "The reviewed permission could not be applied.",
        ))
    }
}
