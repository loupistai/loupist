use std::collections::BTreeMap;

use rusqlite::Connection;

use super::super::canonical::from_json;
use super::super::model::{EvidenceRevision, GraphClaim, WorldSnapshotBody, WorldTemporal};
use super::log::link_pair;
use super::{encode, KnowledgeResult};

pub(in crate::knowledge) fn assemble(
    connection: &Connection,
    world: &str,
) -> KnowledgeResult<WorldSnapshotBody> {
    let nodes = bodies(
        connection,
        world,
        "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id = ?1 ORDER BY node_id",
    )?;
    let claims: Vec<GraphClaim> = bodies(
        connection,
        world,
        "SELECT body_json FROM knowledge_world_claims WHERE world_record_id = ?1 ORDER BY claim_id",
    )?;
    let annotations = bodies(connection, world,
        "SELECT body_json FROM knowledge_world_annotations WHERE world_record_id = ?1 ORDER BY topic_id")?;
    let links = bodies(
        connection,
        world,
        "SELECT body_json FROM knowledge_world_links WHERE world_record_id = ?1 ORDER BY ordinal",
    )?;
    let mut stmt = connection.prepare_cached(
        "SELECT claim_id, assertion_json FROM knowledge_world_claims
         WHERE world_record_id = ?1 AND assertion_json IS NOT NULL ORDER BY claim_id",
    )?;
    let mut assertions = BTreeMap::new();
    for row in stmt.query_map([world], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (id, json) = row?;
        assertions.insert(id, from_json(&json)?);
    }
    Ok(WorldSnapshotBody {
        nodes,
        relation_vocabulary: super::super::world::relation_vocabulary(&claims),
        claims,
        annotations,
        temporal: WorldTemporal { links, assertions },
    })
}

pub(super) fn table_dependencies(
    connection: &Connection,
    world: &str,
) -> KnowledgeResult<Vec<EvidenceRevision>> {
    let mut stmt = connection.prepare_cached(
        "SELECT record_id, role, revision_digest FROM knowledge_world_dependencies
         WHERE world_record_id = ?1 ORDER BY record_id, role",
    )?;
    let mut dependencies = Vec::new();
    for row in stmt.query_map([world], |row| {
        Ok((row.get(0)?, row.get::<_, String>(1)?, row.get(2)?))
    })? {
        let (record_id, role, revision_digest) = row?;
        dependencies.push(EvidenceRevision {
            record_id,
            revision_digest,
            role: serde_json::from_value(serde_json::Value::String(role))?,
        });
    }
    Ok(dependencies)
}

fn bodies<T: serde::de::DeserializeOwned>(
    connection: &Connection,
    world: &str,
    sql: &str,
) -> KnowledgeResult<Vec<T>> {
    let mut stmt = connection.prepare_cached(sql)?;
    let rows = stmt.query_map([world], |row| row.get::<_, String>(0))?;
    rows.map(|row| from_json(&row?)).collect()
}

pub(super) type Images = BTreeMap<(String, String), String>;

/// Read the canonical images exactly as stored. Verify hashes against the
/// stored bytes, including a malformed row, rather than reserializing it.
pub(super) fn images(connection: &Connection, world: &str) -> KnowledgeResult<Images> {
    let mut stmt = connection.prepare_cached(
        "SELECT 'node', node_id, body_json FROM knowledge_world_nodes WHERE world_record_id = ?1
         UNION ALL SELECT 'claim', claim_id, body_json FROM knowledge_world_claims WHERE world_record_id = ?1
         UNION ALL SELECT 'assertion', claim_id, assertion_json FROM knowledge_world_claims
           WHERE world_record_id = ?1 AND assertion_json IS NOT NULL
         UNION ALL SELECT 'annotation', topic_id, body_json FROM knowledge_world_annotations WHERE world_record_id = ?1
         UNION ALL SELECT 'dependency', record_id || ':' || role, revision_digest FROM knowledge_world_dependencies
           WHERE world_record_id = ?1",
    )?;
    let mut images = stmt
        .query_map([world], |row| Ok(((row.get(0)?, row.get(1)?), row.get(2)?)))?
        .collect::<Result<Images, _>>()?;
    let mut stmt = connection.prepare_cached(
        "SELECT ordinal, left_claim_id, right_claim_id, body_json FROM knowledge_world_links
         WHERE world_record_id = ?1 ORDER BY ordinal",
    )?;
    let mut pairs = BTreeMap::<String, Vec<String>>::new();
    for row in stmt.query_map([world], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })? {
        let (ordinal, left, right, body) = row?;
        let pair = link_pair(&left, &right);
        images.insert(("link_order".into(), ordinal.to_string()), encode(&pair)?);
        pairs.entry(pair).or_default().push(body);
    }
    for (pair, rows) in pairs {
        images.insert(("links".into(), pair), format!("[{}]", rows.join(",")));
    }
    Ok(images)
}
