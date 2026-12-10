//! Additive World indexing columns and B-tree indexes for bounded SQL overview,
//! search, and growth first-seen reads (Knowledge 17 → 18).
use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Transaction};

use super::StoreResult;
use crate::knowledge::identity;
use crate::knowledge::{GraphClaim, GraphNode};

pub(crate) const DDL: &str = r#"
ALTER TABLE knowledge_world_nodes ADD COLUMN degree INTEGER NOT NULL DEFAULT 0 CHECK (degree >= 0);
ALTER TABLE knowledge_world_nodes ADD COLUMN identity_keys TEXT NOT NULL DEFAULT '';
ALTER TABLE knowledge_world_nodes ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
ALTER TABLE knowledge_world_claims ADD COLUMN source_node_id TEXT;
ALTER TABLE knowledge_world_claims ADD COLUMN target_node_id TEXT;
ALTER TABLE knowledge_world_claims ADD COLUMN endpoint_count INTEGER NOT NULL DEFAULT 0 CHECK (endpoint_count >= 0);
ALTER TABLE knowledge_world_claims ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
CREATE INDEX knowledge_world_nodes_by_degree
    ON knowledge_world_nodes (world_record_id, degree DESC, node_id ASC);
CREATE INDEX knowledge_world_nodes_by_identity
    ON knowledge_world_nodes (world_record_id, node_id, identity_keys);
CREATE INDEX knowledge_world_nodes_search
    ON knowledge_world_nodes (world_record_id, kind, node_id, search_text);
CREATE INDEX knowledge_world_claims_by_endpoint_count
    ON knowledge_world_claims (world_record_id, endpoint_count, recorded_at_ms DESC);
CREATE INDEX knowledge_world_claims_by_status
    ON knowledge_world_claims (world_record_id, status, claim_id);
CREATE INDEX knowledge_world_claims_facts_by_node
    ON knowledge_world_claims (world_record_id, source_node_id, recorded_at_ms DESC, claim_id ASC, relation, status)
    WHERE endpoint_count = 1;
CREATE INDEX knowledge_world_claims_by_recorded
    ON knowledge_world_claims (world_record_id, recorded_at_ms DESC, claim_id ASC);
CREATE INDEX knowledge_world_claims_search
    ON knowledge_world_claims (world_record_id, claim_id, search_text);
CREATE INDEX knowledge_growth_events_by_subject
    ON knowledge_growth_events (loupist_id, kind, subject_id, at_ms);
CREATE INDEX knowledge_growth_events_by_record_kind
    ON knowledge_growth_events (loupist_id, kind, record_id, at_ms);
"#;

/// Unit separator delimiting indexed identity tokens and search fields.
pub(crate) const FIELD_SEP: char = '\x1f';

/// Normalized spellings and symbol property values for fast watchlist candidate lookup.
pub(crate) fn node_identity_keys(node: &GraphNode) -> String {
    let mut keys = BTreeSet::new();
    for spelling in identity::spellings(node) {
        let norm = identity::normalized(spelling);
        if !norm.is_empty() {
            keys.insert(norm);
        }
    }
    keys.extend(identity::symbol_property_values(node));
    join_fields(keys.iter().map(String::as_str))
}

/// Lowercased node fields matching `world_filter::node_matches`.
pub(crate) fn node_search_text(node: &GraphNode) -> String {
    let mut parts: Vec<String> = identity::spellings(node)
        .chain([node.description.as_str(), node.kind.as_str()])
        .filter(|text| !text.is_empty())
        .map(str::to_lowercase)
        .collect();
    parts.shrink_to_fit();
    join_fields(parts.iter().map(String::as_str))
}

/// Lowercased claim fields matching `world_filter::claim_matches_search`.
pub(crate) fn claim_search_text(claim: &GraphClaim) -> String {
    let parts: Vec<String> = [
        claim.proposition.as_str(),
        claim.attribution.as_str(),
        claim.relation.as_str(),
    ]
    .into_iter()
    .chain(claim.qualifiers.iter().map(|item| item.value.as_str()))
    .filter(|text| !text.is_empty())
    .map(str::to_lowercase)
    .collect();
    join_fields(parts.iter().map(String::as_str))
}

/// First endpoint, sole other distinct endpoint (when binary), and distinct endpoint count.
pub(crate) fn claim_endpoint_summary(claim: &GraphClaim) -> (Option<&str>, Option<&str>, i64) {
    let source = claim.endpoints.first().map(|end| end.node_id.as_str());
    let distinct: BTreeSet<&str> = claim
        .endpoints
        .iter()
        .map(|end| end.node_id.as_str())
        .collect();
    let count = i64::try_from(distinct.len()).unwrap_or(i64::MAX);
    let target = if distinct.len() == 2 {
        distinct.into_iter().find(|id| Some(*id) != source)
    } else {
        None
    };
    (source, target, count)
}

fn join_fields<'a>(fields: impl Iterator<Item = &'a str>) -> String {
    let mut out = String::new();
    for (index, field) in fields.enumerate() {
        if index > 0 {
            out.push(FIELD_SEP);
        }
        out.push_str(field);
    }
    out
}

pub(super) fn upgrade(tx: &Transaction<'_>) -> StoreResult<()> {
    tx.execute_batch(DDL)?;
    let claim_rows: Vec<(String, String, String)> = {
        let mut stmt =
            tx.prepare("SELECT world_record_id, claim_id, body_json FROM knowledge_world_claims")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut degrees = BTreeMap::<(String, String), i64>::new();
    {
        let mut update = tx.prepare(
            "UPDATE knowledge_world_claims
             SET source_node_id = ?1, target_node_id = ?2, endpoint_count = ?3, search_text = ?4
             WHERE world_record_id = ?5 AND claim_id = ?6",
        )?;
        for (world_record_id, claim_id, body_json) in claim_rows {
            let Ok(claim) = serde_json::from_str::<GraphClaim>(&body_json) else {
                continue;
            };
            let distinct: BTreeSet<&str> = claim
                .endpoints
                .iter()
                .map(|end| end.node_id.as_str())
                .collect();
            if distinct.len() > 1 {
                for node_id in &distinct {
                    *degrees
                        .entry((world_record_id.clone(), (*node_id).to_owned()))
                        .or_default() += 1;
                }
            }
            let (source, target, count) = claim_endpoint_summary(&claim);
            let search = claim_search_text(&claim);
            update.execute(params![
                source,
                target,
                count,
                search,
                world_record_id,
                claim_id
            ])?;
        }
    }
    let node_rows: Vec<(String, String, String)> = {
        let mut stmt =
            tx.prepare("SELECT world_record_id, node_id, body_json FROM knowledge_world_nodes")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    {
        let mut update = tx.prepare(
            "UPDATE knowledge_world_nodes
             SET degree = ?1, identity_keys = ?2, search_text = ?3
             WHERE world_record_id = ?4 AND node_id = ?5",
        )?;
        for (world_record_id, node_id, body_json) in node_rows {
            let degree = degrees
                .get(&(world_record_id.clone(), node_id.clone()))
                .copied()
                .unwrap_or(0);
            let Ok(node) = serde_json::from_str::<GraphNode>(&body_json) else {
                if degree > 0 {
                    update.execute(params![degree, "", "", world_record_id, node_id])?;
                }
                continue;
            };
            let keys = node_identity_keys(&node);
            let search = node_search_text(&node);
            update.execute(params![degree, keys, search, world_record_id, node_id])?;
        }
    }
    Ok(())
}
