//! `knowledge_entity_figures` and `world_read`'s `figures` (worlds.md
//! "Structured figures"): one entity's structured figures through the cutoff
//! projection.
use super::*;
use crate::knowledge::world_figures::{self, EntityFigures, EntityFiguresRequest};

#[tauri::command(async)]
pub fn knowledge_entity_figures(
    request: EntityFiguresRequest,
    state: State<'_, AppState>,
) -> Result<EntityFigures, CommandError> {
    entity_figures(state.inner(), request)
}

pub(crate) fn entity_figures(
    state: &AppState,
    request: EntityFiguresRequest,
) -> Result<EntityFigures, CommandError> {
    admit(state, &request.loupist_id)?;
    // The date exactly as the World query takes it.
    let cutoff = as_of::Cutoff::requested(request.as_of.as_deref())?;
    let as_of = cutoff.map(as_of::Cutoff::day);
    let loupist_id = request.loupist_id.clone();
    let node = match (request.node_id, request.asset_id) {
        (Some(node), None) => Ok(node),
        (None, Some(asset)) if crate::knowledge::assets::valid_asset_id(&asset) => Err(asset),
        _ => {
            return Err(CommandError::invalid(
                "name exactly one of nodeId and a valid assetId",
            ))
        }
    };
    with_loupist_knowledge(state, &loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let none = || EntityFigures {
            as_of: as_of.clone(),
            rows: Vec::new(),
        };
        let node = match node {
            Ok(node) => node,
            // An asset page's figures are those of the World name it is matched to.
            Err(asset) => match crate::knowledge::assets::get_page(tx, &loupist_id, &asset)?
                .ok_or(KnowledgeError::NotFound)?
                .entity_id
            {
                Some(node) => node,
                None => return Ok(none()),
            },
        };
        let Some(revision) = crate::knowledge::world_changes::world_head_revision(tx, &loupist_id)?
        else {
            return Ok(none());
        };
        figures_at(&write, &loupist_id, &revision, &node, cutoff)
    })
}

/// One entity's figures in a World revision, through the cutoff projection
/// when there is a cutoff. `world_read` with `figures` reads its own revision.
pub(in crate::commands) fn figures_at(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    revision_id: &str,
    node_id: &str,
    cutoff: Option<as_of::Cutoff>,
) -> crate::knowledge::KnowledgeResult<EntityFigures> {
    let revision = write.get_revision(loupist_id, revision_id)?;
    let mut body = serde_json::from_value(revision.payload)?;
    if let Some(cutoff) = cutoff {
        as_of::project_snapshot(write, loupist_id, revision_id, cutoff, &mut body)?;
    }
    let spans = world_figures::cited_spans(&body, node_id);
    let mut sources = std::collections::BTreeMap::new();
    for chunk in spans.chunks(256) {
        sources.extend(write.world_source_targets(
            loupist_id,
            &revision.record_id,
            revision_id,
            chunk,
        )?);
    }
    Ok(world_figures::entity_figures(
        &body,
        node_id,
        &sources,
        cutoff.map(as_of::Cutoff::day),
    ))
}

/// `world_read` with `figures`: the figures of the World revision the read
/// delivered.
pub(in crate::commands) fn read_figures(
    state: &AppState,
    loupist_id: &str,
    revision_id: &str,
    node_id: &str,
    cutoff: Option<as_of::Cutoff>,
) -> Result<EntityFigures, CommandError> {
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        figures_at(&write, loupist_id, revision_id, node_id, cutoff)
    })
}
