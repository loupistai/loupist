//! Claim presence and images in the owner's retained, contiguous World history.
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Deserialize;

use super::{
    checked_payload, checkpoint, from_json, log, project, EvidenceRevision, GraphClaim,
    KnowledgeError, KnowledgeResult, WorldSnapshotBody, WORLD_PROJECTION_VERSION,
};

// Missing or damaged optional history withholds attribution. A storage or
// authorization failure must still reach the caller.
fn optional_proof<T>(result: KnowledgeResult<T>) -> KnowledgeResult<Option<T>> {
    match result {
        Ok(proof) => Ok(Some(proof)),
        Err(
            KnowledgeError::Json(_) | KnowledgeError::Invalid(_) | KnowledgeError::DigestMismatch,
        ) => Ok(None),
        Err(error) => Err(error),
    }
}

fn snapshot_content_digest(
    owner: &str,
    snapshot: &serde_json::Value,
    dependencies: &[EvidenceRevision],
) -> KnowledgeResult<String> {
    let body = WorldSnapshotBody::deserialize(snapshot)?;
    let projection = project::project(owner, snapshot, &body, dependencies)?;
    crate::knowledge::world_tables::projected_digest(&projection)
}

/// Test only the private correction marks in a surviving committed snapshot. A missing document
/// or manifest has no independent image. A present foreign, damaged or
/// contradictory image rules out the receipt, including at a privacy boundary.
pub(crate) fn committed_marks_match(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    claim: &str,
    matches: impl FnOnce(crate::knowledge::world_corrections::Standing) -> bool,
) -> KnowledgeResult<Option<bool>> {
    let doc = tx
        .query_row(
            "SELECT r.record_id, w.owner_loupist_id, r.revision_digest
           FROM knowledge_record_revisions r JOIN knowledge_records w ON w.record_id=r.record_id
           WHERE r.revision_id=?1",
            [revision],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((record, document_owner, digest)) = doc else {
        return Ok(None);
    };
    if record != world || document_owner != owner {
        return Ok(Some(false));
    }
    let Some((_, document, _)) =
        optional_proof(super::committed_document(tx, world, revision, &digest))?
    else {
        return Ok(Some(false));
    };
    if let Some(manifest) = document.get("worldStore") {
        let valid = manifest["seq"].as_i64().is_some_and(|seq| seq > 0)
            && manifest["contentDigest"]
                .as_str()
                .is_some_and(|encoded| super::digest::Digest::parse(encoded).is_ok());
        return Ok((!valid).then_some(false));
    }
    let matched = document["claims"]
        .as_array()
        .and_then(|claims| claims.iter().find(|c| c["id"] == claim))
        .and_then(|c| GraphClaim::deserialize(c).ok())
        .is_some_and(|c| matches(crate::knowledge::world_corrections::Standing::of(&c)));
    Ok(Some(matched))
}

/// A correctly stamped sequence for this owner's current World head.
pub(crate) fn verified_sequence(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
) -> KnowledgeResult<Option<i64>> {
    let owned = crate::knowledge::authority::require_record(tx, owner, world)?;
    if owned.owner_loupist_id != owner || owned.kind != super::RecordKind::World {
        return Err(KnowledgeError::NotFound);
    }
    let stamp = tx.query_row(
        "SELECT s.seq, r.revision_digest, CASE WHEN s.store='tables' THEN s.content_digest END
         FROM knowledge_world_tables_state s
         JOIN knowledge_record_heads h ON h.record_id=s.world_record_id AND h.revision_id=s.revision_id
         JOIN knowledge_record_revisions r ON r.record_id=h.record_id AND r.revision_id=h.revision_id
         JOIN knowledge_world_revisions v ON v.world_record_id=h.record_id AND v.revision_id=h.revision_id
           AND v.seq=s.seq AND v.revision_digest=r.revision_digest AND v.content_digest=s.content_digest
         WHERE s.world_record_id=?1 AND s.revision_id=?2 AND s.projection=?3
           AND (s.store='tables' OR (s.store='snapshot' AND EXISTS (SELECT 1 FROM knowledge_world_snapshots snap
             WHERE snap.record_id=h.record_id AND snap.revision_id=h.revision_id
               AND snap.revision_digest=r.revision_digest AND snap.snapshot_json=r.payload_json COLLATE BINARY)))",
        params![world, revision, WORLD_PROJECTION_VERSION],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?))).optional()?;
    let Some((seq, revision_digest, table_digest)) = stamp else {
        return Ok(None);
    };
    let Some((_, payload, dependencies)) = optional_proof(super::committed_document(
        tx,
        world,
        revision,
        &revision_digest,
    ))?
    else {
        return Ok(None);
    };
    if let Some(digest) = table_digest {
        let agrees = match payload.get("worldStore") {
            Some(manifest) => {
                manifest["seq"].as_i64() == Some(seq)
                    && manifest["contentDigest"].as_str() == Some(digest.as_str())
            }
            None => {
                optional_proof(snapshot_content_digest(owner, &payload, &dependencies))?.as_ref()
                    == Some(&digest)
            }
        };
        if !agrees || super::recompute_digest(tx, world)? != digest {
            return Ok(None);
        }
    }
    Ok(Some(seq))
}

pub(crate) struct ClaimHistory {
    pub baseline: i64,
    end: i64,
    pub baseline_claim: Option<GraphClaim>,
    pub changes: Vec<log::LogEntry>,
}

impl ClaimHistory {
    /// The baseline proves presence there, but says nothing about its predecessor.
    pub fn image(&self, seq: i64) -> KnowledgeResult<Option<GraphClaim>> {
        if seq < self.baseline || seq > self.end {
            return Ok(None);
        }
        match self.changes.iter().rev().find(|c| c.seq <= seq) {
            Some(c) => c.after_json.as_deref().map(from_json).transpose(),
            None => Ok(self.baseline_claim.clone()),
        }
    }
}

pub(crate) fn claim_history(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    claim: &str,
    requested: &str,
) -> KnowledgeResult<Option<ClaimHistory>> {
    let Some(head) = crate::knowledge::catalog::world_record(tx, owner)?
        .filter(|r| r.record_id == world)
        .and_then(|r| r.revision_id)
    else {
        return Err(KnowledgeError::NotFound);
    };
    let Some(head_seq) = verified_sequence(tx, owner, world, &head)? else {
        return Ok(None);
    };
    Ok(optional_proof(retained_history(
        tx, owner, world, claim, requested, head_seq,
    ))?
    .flatten())
}

fn retained_history(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    claim: &str,
    requested: &str,
    head_seq: i64,
) -> KnowledgeResult<Option<ClaimHistory>> {
    let interval = tx.query_row(
        "WITH baseline AS (
             SELECT c.seq, base.content_digest FROM knowledge_world_checkpoints c
             JOIN knowledge_world_revisions base ON base.world_record_id=c.world_record_id AND base.seq=c.seq
               AND base.revision_id=c.revision_id AND base.revision_digest=c.revision_digest
             WHERE c.world_record_id=?1 ORDER BY c.seq LIMIT 1
         )
         SELECT c.seq, v.seq, c.content_digest FROM baseline c JOIN knowledge_world_revisions v ON v.world_record_id=?1
         WHERE v.revision_id=?2 AND v.seq BETWEEN c.seq AND ?3
           AND (SELECT COUNT(*) FROM knowledge_world_revisions chain WHERE chain.world_record_id=?1
             AND chain.seq BETWEEN c.seq AND ?3)=?3-c.seq+1",
        params![world, requested, head_seq], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_,String>(2)?))).optional()?;
    let Some((baseline, end, content_digest)) = interval else {
        return Ok(None);
    };
    let checkpoint = checkpoint::export_body(tx, world, baseline)?;
    let document = match super::store(tx, world)? {
        super::Store::Snapshot => {
            checked_payload(
                &checkpoint.snapshot_json,
                &checkpoint.dependency_json,
                &checkpoint.revision_digest,
            )?
            .0
        }
        super::Store::Tables => {
            // A table revision may commit a manifest. Its checkpoint contains
            // an exported body with the revision's projected content digest.
            let snapshot = from_json(&checkpoint.snapshot_json)?;
            let deps: Vec<EvidenceRevision> = from_json(&checkpoint.dependency_json)?;
            if snapshot_content_digest(owner, &snapshot, &deps)? != content_digest {
                return Ok(None);
            }
            snapshot
        }
    };
    let baseline_claim = document["claims"]
        .as_array()
        .and_then(|a| a.iter().find(|row| row["id"] == claim))
        .map(|v| serde_json::from_value::<GraphClaim>(v.clone()))
        .transpose()?;
    let mut image = baseline_claim.clone();
    let changes: Vec<_> = log::history(tx, world, "claim", claim)?
        .into_iter()
        .filter(|change| change.seq > baseline && change.seq <= end)
        .collect();
    for change in &changes {
        let before = change
            .before_json
            .as_deref()
            .map(from_json::<GraphClaim>)
            .transpose()?;
        if before != image {
            return Ok(None);
        }
        image = change.after_json.as_deref().map(from_json).transpose()?;
    }
    let end_image = log::object_at(tx, world, "claim", claim, end)?
        .as_deref()
        .map(from_json::<GraphClaim>)
        .transpose()?;
    if image != end_image {
        return Ok(None);
    }
    Ok(Some(ClaimHistory {
        baseline,
        end,
        baseline_claim,
        changes,
    }))
}

/// Historical rows (including a removal's before image) for presentation.
/// An unproven or expired row supplies no fact text or evidence.
pub(crate) fn claim_at_publication(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    claim: &str,
    revision: &str,
    before: bool,
) -> KnowledgeResult<Option<GraphClaim>> {
    let Some(history) = claim_history(tx, owner, world, claim, revision)? else {
        return Ok(None);
    };
    history.image(history.end - i64::from(before))
}
