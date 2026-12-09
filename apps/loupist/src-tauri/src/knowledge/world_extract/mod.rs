//! World extraction and World graph retrieval in Rust.
//!
//! This replaces the Python Graphiti worker and its Neo4j index with the same
//! stages, prompts (adapted from graphiti-core 0.30.1 under Apache-2.0, see
//! `prompts/NOTICE`), response schemas and model path. The derived index
//! lives in the Loupist's database beside the canonical World it is built from.
//!
mod bridge;
pub(crate) mod hints;
mod index;
#[cfg(test)]
pub(in crate::knowledge) use index::ensure as ensure_index_fixture;
pub(in crate::knowledge) use index::{discard_text_index, purge as purge_index};
mod job;
pub(super) mod ontology;
mod pipeline;
pub(in crate::knowledge) use pipeline::MappedEpisode;
mod projection;
mod prompts;
mod pyjson;
mod schema;
mod search;
mod text;

use std::path::Path;

use rusqlite::OptionalExtension;
use serde_json::{json, Value};

use super::error::KnowledgeResult;
use super::model::WorldSnapshotBody;
use super::world_store::{self, Tier};
use super::{KnowledgeError, KnowledgeStore};

#[cfg(test)]
pub(crate) use job::drive_job;
#[cfg(any(test, feature = "eval-harness"))]
pub(crate) use job::drive_job_with_account;
#[cfg(test)]
pub(crate) use job::drive_job_with_slots;
#[cfg(test)]
pub(crate) use job::drive_preclaimed;
pub(in crate::knowledge) use job::{
    current_followed, map_inputs, map_inputs_with_scope, world_is_full,
};
pub(crate) use job::{drive_preclaimed_with_fast, ModelCharge, ResolutionSlot};
#[cfg(feature = "eval-harness")]
pub(crate) use prompts::eval_override::world_prompts_sha256;
pub(crate) use text::casefold;

const QUERY_LIMIT: usize = 25;

/// The canonical body of the requested World head. Callers establish
/// record/revision authority before reaching this internal loader.
pub(super) fn load_body(
    tx: &rusqlite::Transaction<'_>,
    revision_id: &str,
    tier: Tier,
) -> KnowledgeResult<WorldSnapshotBody> {
    super::model::validate_knowledge_id(revision_id, "rev")?;
    let world = tx
        .query_row(
            "SELECT record_id FROM knowledge_record_heads WHERE revision_id = ?1",
            [revision_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or(KnowledgeError::NotFound)?;
    Ok(world_store::load_body(tx, &world, tier)?.1)
}

/// Hybrid World search over the derived index for one sealed revision.
/// Returns `None` when that revision is not the
/// indexed head, so the caller answers from the canonical snapshot instead.
pub(crate) fn query_world(
    store: &KnowledgeStore,
    loupist_id: &str,
    world_record_id: &str,
    revision_id: &str,
    search_text: &str,
    assets: &Path,
) -> KnowledgeResult<Option<Value>> {
    if !job::ensure_index(
        store,
        loupist_id,
        world_record_id,
        revision_id,
        assets,
        false,
    )? {
        return Ok(None);
    }
    let query = search_text.replace('\n', " ");
    let vector = index::embed_texts(assets, std::slice::from_ref(&query))?
        .pop()
        .unwrap_or_default();
    let model = index::model_stamp(assets)?;
    store.read(|read| {
        if !index::current(read.tx, loupist_id, world_record_id, revision_id, &model)? {
            return Ok(None);
        }
        let mut body = load_body(read.tx, revision_id, Tier::All)?;
        super::world_corrections::authenticate(read.tx, loupist_id, &mut body.claims)?;
        let mut nodes = Vec::with_capacity(body.nodes.len());
        for node in &body.nodes {
            let mut hit = super::graph_projection::worker_node(node)?;
            hit["aliases"] =
                serde_json::json!(super::identity::spellings(node).skip(1).collect::<Vec<_>>());
            nodes.push(hit);
        }
        let mut claims = Vec::with_capacity(body.claims.len());
        for claim in &body.claims {
            claims.push(super::graph_projection::worker_claim(claim)?);
        }
        let ranked = if claims.is_empty() {
            Vec::new()
        } else {
            let vectors = index::load_vectors(read.tx, loupist_id, world_record_id)?;
            let Ok((edge_hits, node_hits)) = index::hybrid_hits(
                read.tx,
                loupist_id,
                world_record_id,
                search_text,
                &vector,
                &vectors,
                QUERY_LIMIT,
            ) else {
                return Ok(None);
            };
            search::rank_hybrid_claims(&edge_hits, &node_hits, &claims, QUERY_LIMIT)
        };
        let view = search::page_claims(
            world_record_id,
            revision_id,
            &nodes,
            &ranked,
            &search::PageLimits {
                node_limit: QUERY_LIMIT,
                edge_limit: QUERY_LIMIT,
                byte_limit: 262_144,
            },
        );
        Ok(Some(json!({
            "mode": "hybrid",
            "indexed": true,
            "revisionId": revision_id,
            "generationId": null,
            "view": {
                "view": view,
                "usage": {
                    "llm_calls": 0,
                    "embedding_calls": 1,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "certainty": "accounted",
                },
            },
        })))
    })
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use tests::jobs::repeat_filed_fact;
