//! An admitted local user intent. Both endpoints resolve in the owner's World transaction.
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::app::{AppState, CommandError};
use crate::knowledge::{world_entity_corrections, KnowledgeWrite};

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityCorrectRequest {
    pub loupist_id: String,
    pub node_id: String,
    pub action: EntityCorrection,
    #[serde(default, deserialize_with = "present_string")]
    #[cfg_attr(test, ts(optional))]
    pub other_node_id: Option<String>,
    #[serde(default, deserialize_with = "present_string")]
    #[cfg_attr(test, ts(optional))]
    pub alias: Option<String>,
}

fn present_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EntityCorrection {
    AddAlias,
    RemoveAlias,
    Merge,
    Split,
    KeepApart,
    ClearKeepApart,
}

#[tauri::command(async)]
pub fn knowledge_world_entity_correct(
    state: State<'_, AppState>,
    request: EntityCorrectRequest,
) -> Result<(), CommandError> {
    correct_entity(state.inner(), request, crate::commands::now_ms())
}

pub(crate) fn correct_entity(
    state: &AppState,
    request: EntityCorrectRequest,
    at_ms: i64,
) -> Result<(), CommandError> {
    let _admission = super::admit_mutation(state, &request.loupist_id)?;
    super::with_loupist_knowledge(state, &request.loupist_id, |tx, blobs| {
        world_entity_corrections::correct(&KnowledgeWrite::bind(tx, blobs), &request, at_ms)
    })?
}
