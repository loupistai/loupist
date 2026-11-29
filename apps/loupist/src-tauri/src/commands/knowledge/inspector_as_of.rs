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

/// [`node_known`] in its own transaction.
pub(in crate::commands) fn node_known_by(
    state: &AppState,
    loupist_id: &str,
    node_id: &str,
    cutoff: as_of::Cutoff,
) -> Result<bool, CommandError> {
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        node_known(
            &KnowledgeWrite::bind(tx, blobs),
            loupist_id,
            node_id,
            cutoff,
        )
    })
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
