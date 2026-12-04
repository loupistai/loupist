//! The entity inspector's reads under World's As of date: its Lens notes and
//! its Thesis read. A name the cutoff projection does not know has neither;
//! a note or a read that existed by then shows as it stood.

use super::{admit, as_of, with_loupist_knowledge, KnowledgeLensPagesForNodeRequest};
use crate::app::{AppState, CommandError};
use crate::knowledge::{KnowledgeWrite, PageSummary};

/// The node is a name of World as the cutoff projection leaves it.
pub(in crate::commands) fn node_known(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    node_id: &str,
    cutoff: as_of::Cutoff,
) -> crate::knowledge::KnowledgeResult<bool> {
    let Some(revision) =
        crate::knowledge::world_changes::world_head_revision(write.transaction(), loupist_id)?
    else {
        return Ok(false);
    };
    Ok(as_of::world_as_of(write, loupist_id, &revision, cutoff)?
        .body
        .nodes
        .iter()
        .any(|node| node.id == node_id))
}

/// Explicit asset bindings follow the same dated partition as the World inspector.
/// Older profiles with no entity corrections use the existing asset matcher.
pub(in crate::commands) fn asset_identity(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    node: &str,
    cutoff: as_of::Cutoff,
) -> crate::knowledge::KnowledgeResult<
    Option<(
        Vec<crate::knowledge::GraphNode>,
        crate::knowledge::world_entity_corrections::DatedReferences,
    )>,
> {
    use crate::knowledge::{
        world_changes, world_entity_corrections::DatedReferences, world_store::known,
        KnowledgeError,
    };
    let tx = write.transaction();
    let head = world_changes::world_head_revision(tx, owner)?.ok_or(KnowledgeError::NotFound)?;
    let (record, _) = known::world_revision(tx, owner, &head)?;
    let visible = as_of::world_as_of(write, owner, &head, cutoff)?.body.nodes;
    if !visible.iter().any(|n| n.id == node) {
        return Err(KnowledgeError::NotFound);
    }
    if !known::has_entity_actions(tx, owner, &record)? {
        return Ok(None);
    }
    Ok(Some((
        visible,
        DatedReferences::load(tx, owner, cutoff.end_ms())?,
    )))
}

/// `knowledge_lens_pages_for_node`: the Lens pages about a World name, today or
/// as they stood at the end of `asOf`.
pub(in crate::commands) fn lens_pages_for_node(
    state: &AppState,
    request: KnowledgeLensPagesForNodeRequest,
) -> Result<Vec<PageSummary>, CommandError> {
    admit(state, &request.loupist_id)?;
    let cutoff = as_of::Cutoff::requested(request.as_of.as_deref())?;
    with_loupist_knowledge(state, &request.loupist_id, |tx, blobs| {
        let write = KnowledgeWrite::bind(tx, blobs);
        let Some(cutoff) = cutoff else {
            return write.pages_for_node(&request.loupist_id, &request.node_id);
        };
        if !node_known(&write, &request.loupist_id, &request.node_id, cutoff)? {
            return Ok(Vec::new());
        }
        write.pages_for_node_as_of(&request.loupist_id, &request.node_id, cutoff.end_ms())
    })
}
