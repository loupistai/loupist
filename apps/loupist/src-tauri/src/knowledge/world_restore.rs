//! Checkpoints and user-initiated World restore publications.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    canonical::{from_json, revision_digest},
    catalog::world_record,
    growth::{GrowthEvent, WorldGrowthPublication},
    model::{ClaimStatus, EvidenceRevision, OwnedRecord, RecordKind, WorldSnapshotBody},
    shared_pack::world_job_running,
    world::seal_world_with_provenance,
    world_store::{self, checkpoint, digest::Digest, project, RevisionRef, Snapshot, Store, Tier},
    world_tables::{DERIVED, WORLD_PROJECTION_VERSION},
    BlobStore, KnowledgeError, KnowledgeResult, SealWorld,
};

pub(crate) const UNAVAILABLE: &str = "World restore history is unavailable";
pub(crate) const BUSY: &str = "World restore is busy";
const HISTORY_UNAVAILABLE: KnowledgeError = KnowledgeError::Invalid(UNAVAILABLE);

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldCheckpoint {
    #[cfg_attr(test, ts(type = "number"))]
    pub seq: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub taken_at_ms: i64,
    pub reason: String,
    pub counts: WorldCheckpointCounts,
}

#[derive(Debug, serde::Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldCheckpointCounts {
    pub nodes: usize,
    pub claims: usize,
    pub endpoints: usize,
    pub evidence: usize,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldCheckpoints {
    pub checkpoints: Vec<WorldCheckpoint>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldRestorePreview {
    pub claims_removed: usize,
    pub claims_returned: usize,
    pub nodes_removed: usize,
    pub nodes_returned: usize,
    pub sources_read_since: Vec<String>,
    pub lens_sections_affected: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub revision_id: Option<String>,
}

pub(crate) fn checkpoints(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<WorldCheckpoints> {
    let Some(world) = world_record(tx, owner)? else {
        return Ok(WorldCheckpoints {
            checkpoints: vec![],
        });
    };
    let mut stmt = tx.prepare_cached(
        "SELECT seq, taken_at_ms, reason, counts_json FROM knowledge_world_checkpoints
         WHERE world_record_id = ?1 ORDER BY seq DESC LIMIT 2",
    )?;
    let checkpoints = stmt
        .query_map([&world.record_id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .map(|row| {
            let (seq, taken_at_ms, reason, counts) = row?;
            Ok(WorldCheckpoint {
                seq,
                taken_at_ms,
                reason,
                counts: from_json(&counts)?,
            })
        })
        .collect::<KnowledgeResult<_>>()?;
    Ok(WorldCheckpoints { checkpoints })
}

struct RestorePlan {
    world: OwnedRecord,
    head: RevisionRef,
    head_seq: i64,
    target: WorldSnapshotBody,
    dependencies: Vec<EvidenceRevision>,
    current: WorldSnapshotBody,
    preview: WorldRestorePreview,
}

fn prepare(
    tx: &Transaction<'_>,
    owner: &str,
    checkpoint_seq: i64,
    revision: &str,
) -> KnowledgeResult<RestorePlan> {
    let Some(world) = world_record(tx, owner)? else {
        return Err(HISTORY_UNAVAILABLE);
    };
    let world_id = &world.record_id;
    if world.revision_id.as_deref() != Some(revision) {
        return Err(KnowledgeError::RevisionConflict {
            expected: Some(revision.into()),
            actual: world.revision_id,
        });
    }
    let (head, current) = world_store::load_body(tx, world_id, Tier::All)?;
    let head_seq = tx.query_row(
        "SELECT seq FROM knowledge_world_revisions WHERE world_record_id = ?1 AND revision_id = ?2",
        params![world_id, revision],
        |row| row.get(0),
    ).optional()?.ok_or(HISTORY_UNAVAILABLE)?;
    if checkpoint_seq > head_seq {
        return Err(HISTORY_UNAVAILABLE);
    }
    let checkpoint =
        checkpoint::export_body(tx, world_id, checkpoint_seq).map_err(|error| match error {
            KnowledgeError::NotFound => HISTORY_UNAVAILABLE,
            other => other,
        })?;
    let snapshot =
        from_json::<Value>(&checkpoint.snapshot_json).map_err(|_| HISTORY_UNAVAILABLE)?;
    let dependencies: Vec<EvidenceRevision> =
        from_json(&checkpoint.dependency_json).map_err(|_| HISTORY_UNAVAILABLE)?;
    if matches!(world_store::store(tx, world_id)?, Store::Snapshot)
        && revision_digest(RecordKind::World, &snapshot, &dependencies)?
            != checkpoint.revision_digest
    {
        return Err(HISTORY_UNAVAILABLE);
    }
    let mut target: WorldSnapshotBody =
        serde_json::from_value(snapshot).map_err(|_| HISTORY_UNAVAILABLE)?;
    remove_historical_disputes(tx, owner, world_id, &checkpoint.revision_id, &mut target)?;
    let preview = changes(
        tx,
        owner,
        world_id,
        checkpoint_seq,
        head_seq,
        &current,
        &target,
    )?;
    Ok(RestorePlan {
        world,
        head,
        head_seq,
        target,
        dependencies,
        current,
        preview,
    })
}

/// A checkpoint can contain the disputed status written by a user correction
/// that has since been cleared. Recover the independently witnessed status
/// before the seal carries forward the current lifetime's standing decisions.
fn remove_historical_disputes(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    target: &mut WorldSnapshotBody,
) -> KnowledgeResult<()> {
    for claim in &mut target.claims {
        let Some(mark) = super::world_corrections::dispute(claim) else {
            continue;
        };
        if claim.status != ClaimStatus::Disputed {
            continue;
        }
        let Some(history) = world_store::claim_history(tx, owner, world, &claim.id, revision)?
        else {
            continue;
        };
        // Walk this lifetime's uninterrupted mark back to the transition
        // that first set it. Later ordinary changes to Disputed stand.
        let mut start = history.baseline;
        let mut possibly_user_status = true;
        for change in history.changes.iter().rev() {
            let before = change
                .before_json
                .as_deref()
                .map(from_json::<super::GraphClaim>)
                .transpose()?;
            let after = change
                .after_json
                .as_deref()
                .map(from_json::<super::GraphClaim>)
                .transpose()?;
            let Some(before) = before else {
                possibly_user_status = false;
                break;
            };
            if super::world_corrections::dispute(&before).as_ref() != Some(&mark) {
                start = change.seq;
                possibly_user_status = before.status == ClaimStatus::Active;
                break;
            }
            if after.is_none_or(|image| image.status != before.status) {
                possibly_user_status = false;
                break;
            }
        }
        if !possibly_user_status {
            continue;
        }
        // A checkpoint at or before the first surviving delta can use its
        // bound correction and paired user status transition. Boundaries
        // after that event exclude a prior incarnation with the same clock.
        let witnessed: bool = tx.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM knowledge_growth_events g
               JOIN knowledge_growth_events t ON t.loupist_id=g.loupist_id AND t.record_id=g.record_id
                 AND t.subject_id=g.subject_id AND t.actor='user' AND t.kind='claim_disputed'
                 AND json_extract(t.publication_json,'$.revisionId')=json_extract(g.publication_json,'$.revisionId')
               LEFT JOIN knowledge_world_revisions v ON v.world_record_id=g.record_id
                 AND v.revision_id=json_extract(g.publication_json,'$.revisionId')
               WHERE g.record_id=?1 AND g.loupist_id=?2 AND g.subject_id=?3 AND g.at_ms=?4
                 AND g.kind='claim_corrected' AND g.actor='user' AND json_extract(g.origin,'$.kind')='claim_correction'
                 AND json_extract(g.origin,'$.action')='dispute' AND json_type(g.origin,'$.pair') IS NULL
                 AND (v.seq=?5 OR (?5=?6 AND v.seq IS NULL))
                 AND NOT EXISTS (SELECT 1 FROM knowledge_growth_events newer
                    LEFT JOIN knowledge_world_revisions nv ON nv.world_record_id=newer.record_id
                      AND nv.revision_id=json_extract(newer.publication_json,'$.revisionId')
                    WHERE newer.record_id=g.record_id AND newer.loupist_id=g.loupist_id AND newer.rowid>g.rowid
                      AND (nv.seq IS NULL OR nv.seq<=?5) AND (newer.kind='world_restored'
                        OR (newer.subject_id=g.subject_id AND (newer.kind IN ('claim_added','claim_withdrawn')
                           OR (newer.kind='claim_disputed' AND newer.actor!='user')
                           OR (newer.kind='claim_corrected' AND json_extract(newer.origin,'$.action')='clear'))))))",
            params![world, owner, claim.id, mark.at_ms, start, history.baseline], |r| r.get(0))?;
        if witnessed {
            claim.status = ClaimStatus::Active;
        }
    }
    Ok(())
}

/// A restored checkpoint and today's head can contain different claims at
/// the same ID. Only continuous presence permits carrying a standing mark.
pub(super) fn restrict_standing(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    target_seq: i64,
    prior: &mut WorldSnapshotBody,
) -> KnowledgeResult<()> {
    use super::world_corrections::Standing;
    let mut continuity = BTreeMap::new();
    let mut continuous = |id: &str| -> KnowledgeResult<bool> {
        if let Some(value) = continuity.get(id) {
            return Ok(*value);
        }
        let history = world_store::claim_history(tx, owner, world, id, revision)?;
        let present = match history {
            Some(history) => {
                history.image(target_seq)?.is_some()
                    && history
                        .changes
                        .iter()
                        .filter(|c| c.seq > target_seq)
                        .all(|c| c.before_json.is_some() && c.after_json.is_some())
            }
            None => false,
        };
        continuity.insert(id.to_owned(), present);
        Ok(present)
    };
    for claim in &mut prior.claims {
        let mut marks = Standing::of(claim);
        if marks == Standing::default() {
            continue;
        }
        if !continuous(&claim.id)? {
            Standing::default().apply(claim);
        } else if let Some(partner) = &marks.keep_current {
            if !continuous(&partner.pair)? {
                marks.keep_current = None;
                marks.apply(claim);
            }
        }
    }
    Ok(())
}

fn changes(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    checkpoint_seq: i64,
    head_seq: i64,
    current: &WorldSnapshotBody,
    target: &WorldSnapshotBody,
) -> KnowledgeResult<WorldRestorePreview> {
    let old_claims: BTreeSet<_> = current.claims.iter().map(|claim| &claim.id).collect();
    let new_claims: BTreeMap<_, _> = target
        .claims
        .iter()
        .map(|claim| (&claim.id, claim.status))
        .collect();
    let old_nodes: BTreeSet<_> = current.nodes.iter().map(|node| &node.id).collect();
    let new_nodes: BTreeSet<_> = target.nodes.iter().map(|node| &node.id).collect();
    let fallen: BTreeSet<_> = current
        .claims
        .iter()
        .filter(|claim| match new_claims.get(&claim.id) {
            None => claim.status != ClaimStatus::Withdrawn,
            Some(status) => *status != claim.status && *status != ClaimStatus::Active,
        })
        .map(|claim| claim.id.clone())
        .collect();
    let mut stmt = tx.prepare_cached(
        "SELECT DISTINCT e.source_record_id
         FROM knowledge_world_episodes e
         JOIN knowledge_world_revisions r ON r.revision_id = e.sealed_revision_id
              AND r.world_record_id = e.world_record_id
         WHERE e.loupist_id = ?1 AND e.world_record_id = ?2 AND r.seq > ?3 AND r.seq <= ?4
         ORDER BY e.source_record_id",
    )?;
    let sources_read_since = stmt
        .query_map(params![owner, world, checkpoint_seq, head_seq], |row| {
            row.get(0)
        })?
        .collect::<Result<_, _>>()?;
    Ok(WorldRestorePreview {
        claims_removed: old_claims
            .iter()
            .filter(|id| !new_claims.contains_key(*id))
            .count(),
        claims_returned: new_claims
            .keys()
            .filter(|id| !old_claims.contains(*id))
            .count(),
        nodes_removed: old_nodes.difference(&new_nodes).count(),
        nodes_returned: new_nodes.difference(&old_nodes).count(),
        sources_read_since,
        lens_sections_affected: affected_sections(tx, owner, &fallen)?,
        revision_id: None,
    })
}

fn affected_sections(
    tx: &Transaction<'_>,
    owner: &str,
    fallen: &BTreeSet<String>,
) -> KnowledgeResult<usize> {
    if fallen.is_empty() {
        return Ok(0);
    }
    let mut stmt = tx.prepare_cached(
        "SELECT m.record_id FROM knowledge_lens_metadata m
         JOIN knowledge_record_heads h ON h.record_id = m.record_id
         WHERE m.loupist_id = ?1 AND m.archived_at_ms IS NULL AND m.kind <> 'principle'",
    )?;
    let mut count = 0;
    for row in stmt.query_map([owner], |row| row.get::<_, String>(0))? {
        let page = super::lens::read_page(tx, owner, &row?)?;
        count += page.body.to_body().contest(fallen, 0).len();
    }
    Ok(count)
}

pub(crate) fn preview(
    tx: &Transaction<'_>,
    owner: &str,
    checkpoint_seq: i64,
    revision: &str,
) -> KnowledgeResult<WorldRestorePreview> {
    Ok(prepare(tx, owner, checkpoint_seq, revision)?.preview)
}

pub(crate) fn restore(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    owner: &str,
    checkpoint_seq: i64,
    revision: &str,
    at_ms: i64,
) -> KnowledgeResult<WorldRestorePreview> {
    if world_job_running(tx, owner)? {
        return Err(KnowledgeError::Invalid(BUSY));
    }
    let RestorePlan {
        world,
        head,
        head_seq,
        target,
        dependencies,
        current,
        mut preview,
    } = prepare(tx, owner, checkpoint_seq, revision)?;
    let world_id = &world.record_id;
    let prior_dependencies = world_store::dependencies(tx, world_id)?;
    let dependency_json = world_store::encode(&prior_dependencies)?;
    let snapshot = match world_store::store(tx, world_id)? {
        Store::Snapshot => world_store::verified_snapshot_head(tx, world_id)?.checked_json()?,
        Store::Tables => world_store::encode(&current)?,
    };
    let counts =
        project::project(owner, &from_json(&snapshot)?, &current, &prior_dependencies)?.counts();
    checkpoint::take(
        tx,
        world_id,
        head_seq,
        &counts,
        &Snapshot {
            revision: &head,
            snapshot_json: &snapshot,
            dependency_json: &dependency_json,
        },
        checkpoint::Reason::BeforeRestore {
            target_seq: checkpoint_seq,
        },
        at_ms,
    )?;
    let restored = seal_world_with_provenance(
        tx,
        SealWorld {
            loupist_id: owner.into(),
            record_id: world_id.clone(),
            expected_revision_id: Some(head.revision_id),
            at_ms,
            nodes: target.nodes,
            claims: target.claims,
            annotations: target.annotations,
            dependencies,
        },
        "user",
        Some(json!({ "kind": "world_restore", "checkpointSeq": checkpoint_seq })),
        Some(target.temporal),
    )?;
    // The snapshot seal can succeed while discarding a broken mirror and its
    // history. Refuse the restore if undo would be lost.
    let undo_retained: bool = tx.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM knowledge_world_checkpoints c
             JOIN knowledge_world_revisions r ON r.world_record_id = c.world_record_id
                  AND r.seq = c.seq AND r.revision_id = c.revision_id
                  AND r.revision_digest = c.revision_digest
             WHERE c.world_record_id = ?1 AND c.seq = ?2
                   AND c.reason = 'before_restore' AND c.revision_id = ?3
         ) AND EXISTS(
             SELECT 1 FROM knowledge_world_revisions
             WHERE world_record_id = ?1 AND revision_id = ?4 AND origin = 'restore' AND seq > ?2
         )",
        params![world_id, head_seq, revision, restored.revision_id],
        |row| row.get(0),
    )?;
    if !undo_retained {
        return Err(HISTORY_UNAVAILABLE);
    }
    let mut event = GrowthEvent::new(
        owner, world_id, at_ms, "world_restored", "user",
        &format!(
            "World restored: {} relationships and {} names removed, {} relationships and {} names returned",
            preview.claims_removed, preview.nodes_removed, preview.claims_returned, preview.nodes_returned,
        ),
    );
    event.publication = Some(WorldGrowthPublication {
        revision_id: restored.revision_id.clone(),
        source: None,
        fact_subject_id: None,
    });
    event.origin = Some(json!({ "kind": "world_restore", "checkpointSeq": checkpoint_seq }));
    event.insert(tx)?;
    super::graph_jobs::reload_world(tx, blobs, owner, at_ms)?;
    super::world_store::known::clear_for_mutation(tx);
    preview.revision_id = Some(restored.revision_id);
    Ok(preview)
}

pub(crate) fn export(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<String> {
    let world = world_record(tx, owner)?.ok_or(KnowledgeError::NotFound)?;
    match world_store::store(tx, &world.record_id)? {
        Store::Snapshot => {
            world_store::verified_snapshot_head(tx, &world.record_id)?.checked_json()
        }
        Store::Tables => {
            let (_, body) = world_store::load_body(tx, &world.record_id, Tier::All)?;
            world_store::encode(&body)
        }
    }
}

type Images = BTreeMap<(String, String), String>;

fn images(delta: &project::Delta<'_>) -> Images {
    delta
        .changes
        .iter()
        .filter_map(|change| {
            Some((
                (change.kind.into(), change.object_id.clone()),
                change.after_json.clone()?,
            ))
        })
        .collect()
}

fn replay_images(tx: &Transaction<'_>, world: &str, seq: i64) -> KnowledgeResult<Images> {
    let start: i64 = tx
        .query_row(
            "SELECT c.seq FROM knowledge_world_checkpoints c
         JOIN knowledge_world_revisions r ON r.world_record_id = c.world_record_id
              AND r.seq = c.seq AND r.revision_id = c.revision_id
              AND r.revision_digest = c.revision_digest
         WHERE c.world_record_id = ?1 AND c.seq <= ?2 AND c.seq = (
             SELECT MIN(seq) FROM knowledge_world_revisions WHERE world_record_id = ?1
         )",
            params![world, seq],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .ok_or(HISTORY_UNAVAILABLE)?;
    let revisions: i64 = tx.query_row(
        "SELECT COUNT(*) FROM knowledge_world_revisions
         WHERE world_record_id = ?1 AND seq BETWEEN ?2 AND ?3",
        params![world, start, seq],
        |row| row.get(0),
    )?;
    if start <= 0 || revisions != seq - start + 1 {
        return Err(HISTORY_UNAVAILABLE);
    }
    let baseline = checkpoint::export_body(tx, world, start)?;
    let payload: Value = from_json(&baseline.snapshot_json)?;
    let body = WorldSnapshotBody::deserialize(&payload)?;
    let dependencies: Vec<EvidenceRevision> = from_json(&baseline.dependency_json)?;
    let empty = project::Projection::default();
    let baseline = project::project("", &payload, &body, &dependencies)?;
    let mut images = images(&project::diff(&empty, &baseline)?);
    let mut stmt = tx.prepare_cached(
        "SELECT kind, object_id, before_json, after_json FROM knowledge_world_row_log
         WHERE world_record_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq, kind, object_id",
    )?;
    for row in stmt.query_map(params![world, start, seq], |row| {
        Ok((
            (row.get(0)?, row.get(1)?),
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })? {
        let (key, before, after) = row?;
        if images.get(&key) != before.as_ref() || before == after {
            return Err(HISTORY_UNAVAILABLE);
        }
        if let Some(image) = after {
            images.insert(key, image);
        } else {
            images.remove(&key);
        }
    }
    Ok(images)
}

fn replay_document(images: &Images) -> KnowledgeResult<(Value, Vec<EvidenceRevision>)> {
    use std::collections::VecDeque;
    let mut nodes: Vec<Value> = Vec::new();
    let mut claims: Vec<Value> = Vec::new();
    let mut annotations: Vec<Value> = Vec::new();
    let mut assertions = serde_json::Map::new();
    let mut pairs = BTreeMap::<&str, VecDeque<Value>>::new();
    let mut order = BTreeMap::<usize, String>::new();
    let mut dependencies = Vec::new();
    for ((kind, id), image) in images {
        match kind.as_str() {
            "node" => nodes.push(from_json(image)?),
            "claim" => claims.push(from_json(image)?),
            "annotation" => annotations.push(from_json(image)?),
            "assertion" => {
                assertions.insert(id.clone(), from_json(image)?);
            }
            "links" => {
                pairs.insert(id, from_json(image)?);
            }
            "link_order" => {
                let ordinal = id.parse().map_err(|_| HISTORY_UNAVAILABLE)?;
                if order.insert(ordinal, from_json(image)?).is_some() {
                    return Err(HISTORY_UNAVAILABLE);
                }
            }
            "dependency" => {
                let (record_id, role) = id.rsplit_once(':').ok_or(HISTORY_UNAVAILABLE)?;
                dependencies.push(EvidenceRevision {
                    record_id: record_id.into(),
                    role: serde_json::from_value(Value::String(role.into()))?,
                    revision_digest: image.clone(),
                });
            }
            _ => return Err(HISTORY_UNAVAILABLE),
        }
    }
    let mut links: Vec<Value> = Vec::with_capacity(order.len());
    for (ordinal, pair) in order {
        if ordinal != links.len() {
            return Err(HISTORY_UNAVAILABLE);
        }
        links.push(
            pairs
                .get_mut(pair.as_str())
                .and_then(VecDeque::pop_front)
                .ok_or(HISTORY_UNAVAILABLE)?,
        );
    }
    if pairs.values().any(|rows| !rows.is_empty()) {
        return Err(HISTORY_UNAVAILABLE);
    }
    Ok((
        json!({
            "nodes": nodes, "claims": claims, "annotations": annotations, "relationVocabulary": [],
            "temporal": { "assertions": assertions, "links": links },
        }),
        dependencies,
    ))
}

pub(super) fn retained_document(
    tx: &Transaction<'_>,
    owner: &str,
    pin: &world_store::WorldPin,
) -> KnowledgeResult<(WorldSnapshotBody, Vec<EvidenceRevision>)> {
    let checked = || -> KnowledgeResult<_> {
        let replayed = replay_images(tx, &pin.world_record_id, pin.seq)?;
        let (payload, deps) = replay_document(&replayed)?;
        let mut body = WorldSnapshotBody::deserialize(&payload)?;
        let projection = project::project(owner, &payload, &body, &deps)?;
        let empty = project::Projection::default();
        let delta = project::diff(&empty, &projection)?;
        let mut digest = Digest::default();
        digest.apply(&delta.changes);
        let expected: String = tx.query_row(
            "SELECT content_digest FROM knowledge_world_revisions WHERE world_record_id=?1 AND seq=?2 AND revision_id=?3",
            params![pin.world_record_id,pin.seq,pin.revision_id], |r|r.get(0),
        )?;
        if digest.hex() != expected || images(&delta) != replayed {
            return Err(world_store::EXPIRED);
        }
        body.relation_vocabulary = super::world::relation_vocabulary(&body.claims);
        Ok((body, deps))
    };
    checked().map_err(|err| match err {
        KnowledgeError::Json(_)
        | KnowledgeError::Invalid(_)
        | KnowledgeError::DigestMismatch
        | KnowledgeError::NotFound => world_store::EXPIRED,
        other => other,
    })
}

/// Repair rows without advancing the head. Release A's snapshot can also
/// authenticate link order, which is replayed but excluded from the digest.
#[allow(
    dead_code,
    reason = "converted World support repair is exposed in Release B"
)]
pub(crate) fn rebuild_from_log(tx: &mut Transaction<'_>, world: &str) -> KnowledgeResult<()> {
    let (owner, store, seq, expected, revision_id, stored_digest): (String, String, i64, String, String, String) = tx.query_row(
        "SELECT w.owner_loupist_id, s.store, r.seq, r.content_digest, h.revision_id, r.revision_digest
         FROM knowledge_records w JOIN knowledge_record_heads h ON h.record_id = w.record_id
         JOIN knowledge_world_revisions r ON r.world_record_id = w.record_id AND r.revision_id = h.revision_id
         JOIN knowledge_world_tables_state s ON s.world_record_id = w.record_id
         WHERE w.record_id = ?1 AND w.kind = 'world'",
        [world],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
    ).optional()?.ok_or(HISTORY_UNAVAILABLE)?;
    let (head_at_ms, head_payload, head_dependencies) =
        world_store::committed_document(tx, world, &revision_id, &stored_digest)
            .map_err(invalid_history)?;

    let empty = project::Projection::default();
    let replayed = replay_images(tx, world, seq).map_err(invalid_history)?;
    let (payload, deps) = replay_document(&replayed).map_err(invalid_history)?;
    let body = WorldSnapshotBody::deserialize(&payload).map_err(|_| HISTORY_UNAVAILABLE)?;
    let projection = project::project(&owner, &payload, &body, &deps).map_err(invalid_history)?;
    let delta = project::diff(&empty, &projection).map_err(invalid_history)?;
    let mut digest = Digest::default();
    digest.apply(&delta.changes);
    if digest.hex() != expected || images(&delta) != replayed {
        return Err(HISTORY_UNAVAILABLE);
    }
    match store.as_str() {
        "snapshot" => {
            let body =
                WorldSnapshotBody::deserialize(&head_payload).map_err(|_| HISTORY_UNAVAILABLE)?;
            let head = project::project(&owner, &head_payload, &body, &head_dependencies)?;
            if images(&project::diff(&empty, &head)?) != replayed {
                return Err(HISTORY_UNAVAILABLE);
            }
        }
        "tables"
            if head_payload["worldStore"]["seq"].as_i64() == Some(seq)
                && head_payload["worldStore"]["contentDigest"].as_str() == Some(&expected) => {}
        _ => return Err(HISTORY_UNAVAILABLE),
    }
    let savepoint = tx.savepoint()?;
    for table in DERIVED.iter().filter(|&&table| table != project::STATE) {
        savepoint.execute(
            &format!("DELETE FROM {table} WHERE world_record_id = ?1"),
            [world],
        )?;
    }
    project::write_delta(&savepoint, world, &owner, &delta)?;
    savepoint.execute(
        "UPDATE knowledge_world_tables_state
         SET revision_id = ?2, seq = ?3, content_digest = ?4, counts_json = ?5,
             projection = ?6, built_at_ms = ?7 WHERE world_record_id = ?1",
        params![
            world,
            revision_id,
            seq,
            expected,
            projection.counts(),
            WORLD_PROJECTION_VERSION,
            head_at_ms
        ],
    )?;
    savepoint.commit()?;
    Ok(())
}

fn invalid_history(error: KnowledgeError) -> KnowledgeError {
    match error {
        KnowledgeError::Json(_) | KnowledgeError::Invalid(_) | KnowledgeError::DigestMismatch => {
            HISTORY_UNAVAILABLE
        }
        other => other,
    }
}
