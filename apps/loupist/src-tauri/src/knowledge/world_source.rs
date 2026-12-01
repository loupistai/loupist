//! Resolve cited immutable spans through the current Source catalogs.
use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};

use super::authority::{require_record, revision_in_record};
use super::canonical::from_json;
use super::model::{
    EvidenceRevision, RecordKind, SourceRecordPayload, WorldSnapshotBody, SUPERSEDED_BY_SPAN,
};
use super::revision::{load_revision, load_revision_by_digest};
use super::{KnowledgeError, KnowledgeResult};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldSourceTarget {
    pub record_id: String,
    pub revision_id: String,
    pub source_id: String,
    pub span_id: String,
    pub world_record_id: String,
    pub world_revision_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SourceWorldClaim {
    pub world_record_id: String,
    pub world_revision_id: String,
    pub claim_id: String,
    pub proposition: String,
    pub relation: String,
    pub is_relationship: bool,
}

pub(super) fn related_claims(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    revision_id: &str,
    source_id: &str,
) -> KnowledgeResult<Vec<SourceWorldClaim>> {
    super::memory_controls::require_delivery(tx, loupist_id, record_id)?;
    let record = require_record(tx, loupist_id, record_id)?;
    if record.kind != RecordKind::Source {
        return Err(KnowledgeError::Invalid("record is not a source"));
    }
    let revision = load_revision(tx, revision_id)?;
    revision_in_record(&revision.record_id, record_id)?;
    let payload: SourceRecordPayload = from_json(&revision.payload_json)?;
    let source = payload.source;
    if source.source_id != source_id {
        return Err(KnowledgeError::NotFound);
    }
    let spans = source
        .captures
        .into_iter()
        .flat_map(|capture| capture.representations)
        .flat_map(|representation| representation.spans)
        .map(|span| span.span_id)
        .collect::<BTreeSet<_>>();
    let mut statement = tx.prepare("SELECT records.record_id, revisions.revision_id, revisions.payload_json FROM knowledge_records records JOIN knowledge_record_heads heads ON heads.record_id = records.record_id JOIN knowledge_record_revisions revisions ON revisions.revision_id = heads.revision_id WHERE records.owner_loupist_id = ?1 AND records.kind = 'world'")?;
    let rows = statement.query_map([loupist_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let spans_json = serde_json::to_string(&spans)?;
    let mut result = Vec::new();
    for row in rows {
        let (world_record_id, world_revision_id, payload) = row?;
        let body: WorldSnapshotBody = from_json(&payload)?;
        for claim in body.claims {
            let inline = claim
                .evidence
                .iter()
                .any(|evidence| spans.contains(&evidence.span_id));
            let assertion = body.temporal.assertions.get(&claim.id);
            let evicted = if !inline && assertion.is_some_and(|s| s.source_ids.contains(record_id))
            {
                // Complete membership can outlive a display slot. Bound both
                // columns of the reading-fact primary key for this Source revision.
                let (exact, plain) = super::world_episodes::matching_keys(&claim, assertion, true)?;
                tx.prepare_cached(
                    "SELECT EXISTS (
                       SELECT 1 FROM knowledge_world_reading_facts
                       WHERE fact IN (?1, ?2) AND episode_id IN (
                         SELECT episode_id FROM knowledge_world_episodes
                         WHERE loupist_id=?3 AND world_record_id=?4 AND source_record_id=?5
                           AND projection_at_ms IS NOT NULL
                           AND span_id IN (SELECT value FROM json_each(?6))
                       )
                     )",
                )?
                .query_row(
                    params![
                        exact,
                        plain,
                        loupist_id,
                        world_record_id,
                        record_id,
                        spans_json
                    ],
                    |row| row.get::<_, bool>(0),
                )?
            } else {
                false
            };
            if inline || evicted {
                result.push(SourceWorldClaim {
                    world_record_id: world_record_id.clone(),
                    world_revision_id: world_revision_id.clone(),
                    is_relationship: claim.connects_names(),
                    claim_id: claim.id,
                    proposition: claim.proposition,
                    relation: claim.relation,
                });
            }
        }
    }
    Ok(result)
}

/// A dated view can display a proven reading evicted from the current
/// citation slots. Authenticate every extra span against a live assertion
/// and its exact sealed episode before traversing the selected World.
fn accepted_spans(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    body: &WorldSnapshotBody,
    missing: &BTreeSet<&str>,
    removed: &BTreeSet<String>,
) -> KnowledgeResult<BTreeSet<String>> {
    let mut events = tx.prepare(
        "SELECT episode_id,source_record_id,span_id FROM knowledge_world_episodes
         WHERE loupist_id=?1 AND world_record_id=?2 AND projection_at_ms IS NOT NULL
           AND span_id IN (SELECT value FROM json_each(?3)) AND source_record_id NOT IN (SELECT value FROM json_each(?4))")?;
    let rows = events.query_map(
        rusqlite::params![
            owner,
            world,
            serde_json::to_string(missing)?,
            serde_json::to_string(removed)?
        ],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
            ))
        },
    )?;
    let episodes = rows.collect::<Result<BTreeMap<_, _>, _>>()?;
    let sources: BTreeSet<_> = episodes.values().map(|(s, _)| s.as_str()).collect();
    let mut pending = missing.clone();
    let mut accepted = BTreeSet::new();
    let mut facts = tx.prepare_cached(
        "SELECT episode_id FROM knowledge_world_reading_facts WHERE fact IN (?1,?2)",
    )?;
    for claim in &body.claims {
        let Some(assertion) = body.temporal.assertions.get(&claim.id) else {
            continue;
        };
        if !assertion
            .source_ids
            .iter()
            .any(|id| sources.contains(id.as_str()))
        {
            continue;
        }
        let (key, plain) = super::world_episodes::matching_keys(claim, Some(assertion), true)?;
        for id in facts.query_map(rusqlite::params![key, plain], |r| r.get::<_, String>(0))? {
            if let Some((source, span)) = episodes.get(&id?) {
                if assertion.source_ids.contains(source) {
                    pending.remove(span.as_str());
                    accepted.insert(source.clone());
                }
            }
        }
        if pending.is_empty() {
            return Ok(accepted);
        }
    }
    Err(KnowledgeError::Unauthorized(
        "span is outside the selected World",
    ))
}

/// Read inline binding IDs from the authoritative revision without allocating
/// nodes, claim text or temporal state. A current stamp certifies the shape of
/// the document. Citations outside inline bindings use the complete resolver.
#[derive(Deserialize)]
struct InlineCitations {
    claims: Vec<InlineClaim>,
}

#[derive(Deserialize)]
struct InlineClaim {
    evidence: Vec<InlineBinding>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InlineBinding {
    span_id: String,
}

impl InlineCitations {
    fn covers(&self, wanted: &BTreeSet<&str>) -> bool {
        let mut missing = wanted.clone();
        for binding in self.claims.iter().flat_map(|claim| &claim.evidence) {
            missing.remove(binding.span_id.as_str());
            if missing.is_empty() {
                return true;
            }
        }
        missing.is_empty()
    }
}

pub(super) fn resolve(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
    world_revision_id: &str,
    span_ids: &[String],
) -> KnowledgeResult<BTreeMap<String, WorldSourceTarget>> {
    if span_ids.len() > 256 {
        return Err(KnowledgeError::Invalid("too many Source targets"));
    }
    let module = require_record(tx, loupist_id, world_record_id)?;
    if module.kind != RecordKind::World {
        return Err(KnowledgeError::Invalid("record is not World"));
    }
    let world = load_revision(tx, world_revision_id)?;
    revision_in_record(&world.record_id, world_record_id)?;
    let wanted: BTreeSet<_> = span_ids.iter().map(String::as_str).collect();
    let mirrored = super::world::reads::stamped_head(tx, world_record_id, world_revision_id)?;
    let removed = super::memory_controls::load(tx, loupist_id)?.removed;
    let mut pending: Vec<EvidenceRevision> = from_json(&world.dependency_json)?;
    if !mirrored || !from_json::<InlineCitations>(&world.payload_json)?.covers(&wanted) {
        let body: WorldSnapshotBody = from_json(&world.payload_json)?;
        let cited: BTreeSet<_> = body
            .claims
            .iter()
            .flat_map(|claim| {
                claim
                    .evidence
                    .iter()
                    .map(|evidence| evidence.span_id.as_str())
                    .chain(claim.qualifier(SUPERSEDED_BY_SPAN))
            })
            .chain(
                body.annotations
                    .iter()
                    .flat_map(|annotation| annotation.source_span_ids.iter().map(String::as_str)),
            )
            .chain(body.temporal.witness_spans())
            .collect();
        let missing: BTreeSet<_> = wanted.difference(&cited).copied().collect();
        if !missing.is_empty() {
            if module.head_revision_id.as_deref() != Some(world_revision_id) {
                return Err(KnowledgeError::Unauthorized(
                    "span is outside the selected World",
                ));
            }
            for source in
                accepted_spans(tx, loupist_id, world_record_id, &body, &missing, &removed)?
            {
                if !pending.iter().any(|d| d.record_id == source) {
                    let kept = super::revision::current_source(tx, loupist_id, &source)?;
                    pending.push(EvidenceRevision {
                        record_id: source,
                        revision_digest: kept.revision_digest,
                        role: super::DependencyRole::WorldSource,
                    });
                }
            }
        }
    }
    let mut visited = BTreeSet::new();
    let mut result = BTreeMap::new();
    while let Some(dependency) = pending.pop() {
        if removed.contains(&dependency.record_id) {
            continue;
        }
        if !visited.insert((
            dependency.record_id.clone(),
            dependency.revision_digest.clone(),
        )) {
            continue;
        }
        if visited.len() > super::MAX_WORLD_DEPENDENCIES {
            return Err(KnowledgeError::Invalid(
                "World dependency closure is too large",
            ));
        }
        let record = require_record(tx, loupist_id, &dependency.record_id)?;
        let stored = if record.kind == RecordKind::Source {
            super::revision::current_source(tx, loupist_id, &dependency.record_id)?
        } else {
            load_revision_by_digest(tx, &dependency.record_id, &dependency.revision_digest)?
        };
        match stored.kind {
            RecordKind::Source => {
                let payload: SourceRecordPayload = from_json(&stored.payload_json)?;
                let source = payload.source;
                for capture in source.captures {
                    for representation in capture.representations {
                        for span in representation.spans {
                            if wanted.contains(span.span_id.as_str()) {
                                result
                                    .entry(span.span_id.clone())
                                    .or_insert(WorldSourceTarget {
                                        record_id: stored.record_id.clone(),
                                        revision_id: stored.revision_id.clone(),
                                        source_id: source.source_id.clone(),
                                        span_id: span.span_id,
                                        world_record_id: world_record_id.into(),
                                        world_revision_id: world_revision_id.into(),
                                    });
                            }
                        }
                    }
                }
            }
            RecordKind::World => {
                pending.extend(from_json::<Vec<EvidenceRevision>>(&stored.dependency_json)?)
            }
            RecordKind::Lens => {
                return Err(KnowledgeError::Invalid(
                    "World dependency target is invalid",
                ))
            }
        }
    }
    Ok(result)
}
