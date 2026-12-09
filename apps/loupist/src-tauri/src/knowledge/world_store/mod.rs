//! The snapshot-backed World store and its complete relational mirror.

pub(in crate::knowledge) mod assemble;
pub(crate) mod checkpoint;
mod correction_history;
pub(crate) use correction_history::{
    claim_at_publication, claim_history, committed_marks_match, verified_sequence,
};
pub(crate) mod ddl;
pub(crate) mod known;
pub(crate) mod read_position;
pub(crate) use known::clear_memo;
#[cfg(test)]
pub(crate) use known::load_known_input;
pub(in crate::knowledge) use known::memo_generation;
pub(in crate::knowledge) mod digest;
pub(in crate::knowledge) mod log;
pub(in crate::knowledge) mod project;

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::canonical::{canonical_string, from_json, revision_digest, to_value};
use super::model::{
    AssertionLink, AssertionSources, EvidenceRevision, GraphClaim, GraphNode, RecordKind,
    RecordRevision, WorldSnapshotBody,
};
use super::revision::StoredRevision;
use super::world::reads;
use super::world_tables::{Verdict, WORLD_PROJECTION_VERSION};
use super::{KnowledgeError, KnowledgeResult};

/// The frozen K15→K16 rebuild preserves every revision row verbatim. This
/// includes damaged historical World snapshots, which a schema upgrade
/// must carry across without interpreting or repairing their contents.
pub(crate) fn copy_revisions_for_knowledge_16(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "INSERT INTO revisions_v16(rowid,revision_id,record_id,revision_digest,payload_json,dependency_json,created_at_ms)
         SELECT rowid,revision_id,record_id,revision_digest,payload_json,dependency_json,created_at_ms
         FROM knowledge_record_revisions",
    )
}

/// Host-side identity of one World publication. Sequence zero identifies an
/// authenticated snapshot that was held outside the sequenced projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WorldPin {
    pub world_record_id: String,
    pub revision_id: String,
    pub seq: i64,
    held_revision: Option<(String, String)>,
    binding: String,
    incarnation: Option<String>,
}

pub(crate) const EXPIRED: KnowledgeError = KnowledgeError::Invalid("world_revision_expired");

impl WorldPin {
    pub(crate) fn head(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<Option<Self>> {
        let binding = super::call_read::binding(tx, owner);
        let incarnation = super::call_read::generation(tx, owner)?.1;
        let pin = tx.query_row(
            "SELECT w.record_id,h.revision_id,coalesce(s.seq,0),r.revision_digest
             FROM knowledge_records w JOIN knowledge_record_heads h USING(record_id)
             JOIN knowledge_record_revisions r USING(record_id,revision_id)
             LEFT JOIN knowledge_world_tables_state s ON s.world_record_id=w.record_id AND s.revision_id=h.revision_id
             WHERE w.kind='world' AND w.owner_loupist_id=?1", [owner],
            |row| {
                let revision_id: String = row.get(1)?;
                let seq: i64 = row.get(2)?;
                let held_revision = if seq == 0 { Some((revision_id.clone(), row.get(3)?)) } else { None };
                Ok(Self { world_record_id: row.get(0)?, revision_id, seq, held_revision, binding, incarnation })
            },
        ).optional()?;
        if let Some(pin) = &pin {
            pin.validate(tx, owner)?;
        }
        Ok(pin)
    }

    pub(crate) fn revision(
        tx: &Transaction<'_>,
        owner: &str,
        record: &str,
        revision: &str,
    ) -> KnowledgeResult<Self> {
        super::authority::require_record(tx, owner, record)?;
        let (selected, _) = known::revision_ref(tx, revision).map_err(|error| {
            if matches!(error, KnowledgeError::NotFound) {
                EXPIRED
            } else {
                error
            }
        })?;
        super::authority::require_record(tx, owner, &selected)?;
        super::authority::revision_in_record(&selected, record)?;
        let head = Self::head(tx, owner)?.ok_or(EXPIRED)?;
        if head.world_record_id != record {
            return Err(KnowledgeError::NotFound);
        }
        if head.revision_id == revision {
            return Ok(head);
        }
        let seq = tx.query_row(
            "SELECT seq FROM knowledge_world_revisions WHERE world_record_id=?1 AND revision_id=?2",
            params![record,revision], |r| r.get(0),
        ).optional()?.ok_or(EXPIRED)?;
        let pin = Self {
            world_record_id: record.into(),
            revision_id: revision.into(),
            seq,
            held_revision: None,
            ..head
        };
        pin.validate(tx, owner)?;
        Ok(pin)
    }

    fn held_digest(&self) -> KnowledgeResult<&str> {
        self.held_revision
            .as_ref()
            .filter(|(revision, _)| revision == &self.revision_id)
            .map(|(_, digest)| digest.as_str())
            .ok_or(EXPIRED)
    }

    pub(super) fn validate_materialized(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
    ) -> KnowledgeResult<()> {
        if self.seq != 0 {
            return self.validate(tx, owner).map(|_| ());
        }
        self.held_digest()?;
        self.require_live_record(tx, owner)?;
        Ok(())
    }

    fn require_live_record(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
    ) -> KnowledgeResult<super::authority::OwnedRecordState> {
        if super::call_read::binding(tx, owner) != self.binding
            || super::call_read::generation(tx, owner)?.1 != self.incarnation
        {
            return Err(EXPIRED);
        }
        let record = super::authority::require_record(tx, owner, &self.world_record_id)?;
        if record.kind != RecordKind::World || record.head_revision_id.is_none() {
            return Err(EXPIRED);
        }
        Ok(record)
    }

    /// A later projection can import this very revision into its checkpoint
    /// chain. Use only its recorded sequence; a missing row has no replay.
    fn sequenced_after_hold(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
    ) -> KnowledgeResult<Option<Self>> {
        if self.seq != 0 {
            return Ok(None);
        }
        let digest = self.held_digest()?;
        let record = self.require_live_record(tx, owner)?;
        if record.head_revision_id.as_deref() == Some(&self.revision_id)
            && matches!(store(tx, &self.world_record_id)?, Store::Snapshot)
        {
            return Ok(None);
        }
        let seq = tx.query_row(
            "SELECT seq FROM knowledge_world_revisions WHERE world_record_id=?1 AND revision_id=?2 AND revision_digest=?3 AND seq>0",
            params![self.world_record_id,self.revision_id,digest], |row| row.get(0)
        ).optional()?.ok_or(EXPIRED)?;
        Ok(Some(Self {
            seq,
            ..self.clone()
        }))
    }

    pub(crate) fn validate(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
    ) -> KnowledgeResult<RevisionRef> {
        if self.seq == 0 {
            if let Some(sequenced) = self.sequenced_after_hold(tx, owner)? {
                return sequenced.validate(tx, owner);
            }
            let snapshot =
                verified_snapshot_head(tx, &self.world_record_id).map_err(|_| EXPIRED)?;
            if snapshot.revision.revision_digest != self.held_digest()? {
                return Err(EXPIRED);
            }
            snapshot.checked_payload().map_err(|_| EXPIRED)?;
            return Ok(snapshot.revision);
        }
        self.require_live_record(tx, owner)?;
        // An older checkpoint may remain available for restore after a rebuild
        // has restarted the log. The first retained revision anchors replay.
        tx.query_row(
            "SELECT r.revision_digest,r.at_ms FROM knowledge_world_revisions r
             JOIN knowledge_world_tables_state s USING(world_record_id)
             JOIN knowledge_record_heads h ON h.record_id=s.world_record_id AND h.revision_id=s.revision_id
             JOIN knowledge_world_revisions tip ON tip.world_record_id=s.world_record_id AND tip.seq=s.seq
                  AND tip.revision_id=s.revision_id AND tip.content_digest=s.content_digest
             JOIN knowledge_world_checkpoints base ON base.world_record_id=r.world_record_id
                  AND base.seq=(SELECT min(seq) FROM knowledge_world_revisions WHERE world_record_id=r.world_record_id)
             JOIN knowledge_world_revisions first ON first.world_record_id=base.world_record_id
                  AND first.seq=base.seq AND first.revision_id=base.revision_id AND first.revision_digest=base.revision_digest
             WHERE r.world_record_id=?1 AND r.revision_id=?2 AND r.seq=?3 AND s.projection=?4
                 AND r.seq BETWEEN base.seq AND s.seq
                 AND (SELECT count(*) FROM knowledge_world_revisions chain WHERE chain.world_record_id=r.world_record_id
                      AND chain.seq BETWEEN base.seq AND s.seq) = s.seq - base.seq + 1",
            params![self.world_record_id,self.revision_id,self.seq,WORLD_PROJECTION_VERSION],
            |r| Ok(RevisionRef { revision_id:self.revision_id.clone(), revision_digest:r.get(0)?, at_ms:r.get(1)? }),
        ).optional()?.ok_or(EXPIRED)
    }

    pub(crate) fn document(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
    ) -> KnowledgeResult<(WorldSnapshotBody, Vec<EvidenceRevision>)> {
        if let Some(sequenced) = self.sequenced_after_hold(tx, owner)? {
            return sequenced.document(tx, owner);
        }
        self.validate(tx, owner)?;
        if super::revision::current_head(tx, &self.world_record_id)?.as_ref()
            == Some(&self.revision_id)
        {
            return Ok((
                load_body(tx, &self.world_record_id, Tier::All)?.1,
                known::dependencies(tx, &self.world_record_id)?,
            ));
        }
        super::world_restore::retained_document(tx, owner, self)
    }

    /// Only undated storage reads receive images. Dated callers project the
    /// historical document through the same evidence policy as a fresh call.
    pub(crate) fn object_at(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        kind: &str,
        id: &str,
    ) -> KnowledgeResult<Option<String>> {
        if let Some(sequenced) = self.sequenced_after_hold(tx, owner)? {
            return sequenced.object_at(tx, owner, kind, id);
        }
        self.validate(tx, owner)?;
        if self.seq == 0
            || super::revision::current_head(tx, &self.world_record_id)?.as_deref()
                != Some(&self.revision_id)
        {
            let (body, deps) = self.document(tx, owner)?;
            let payload = to_value(&body)?;
            let projection = project::project(owner, &payload, &body, &deps)?;
            let verified = project::diff(&project::Projection::default(), &projection)?
                .changes
                .into_iter()
                .find(|change| change.kind == kind && change.object_id == id)
                .and_then(|change| change.after_json);
            if self.seq != 0
                && log::object_at(tx, &self.world_record_id, kind, id, self.seq)? != verified
            {
                return Err(EXPIRED);
            }
            return Ok(verified);
        }
        log::object_at(tx, &self.world_record_id, kind, id, self.seq)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RevisionRef {
    pub revision_id: String,
    pub revision_digest: String,
    pub at_ms: i64,
}

pub(crate) struct Snapshot<'a> {
    pub revision: &'a RevisionRef,
    pub snapshot_json: &'a str,
    pub dependency_json: &'a str,
}

#[derive(Clone, Copy)]
pub(crate) enum Tier {
    Live,
    All,
}

pub(super) enum Store {
    Snapshot,
    // Release A can exercise the table reader with a test-only state switch.
    Tables,
}

pub(super) fn store(connection: &Connection, world: &str) -> KnowledgeResult<Store> {
    let store = connection
        .query_row(
            "SELECT store FROM knowledge_world_tables_state WHERE world_record_id = ?1",
            [world],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    match store.as_deref() {
        None | Some("snapshot") => Ok(Store::Snapshot),
        Some("tables") if cfg!(test) => Ok(Store::Tables),
        _ => Err(KnowledgeError::Invalid("world store is unsupported")),
    }
}

pub(super) fn encode(value: &impl Serialize) -> KnowledgeResult<String> {
    Ok(canonical_string(&to_value(value)?))
}

fn same_json(left: &serde_json::Value, right: &serde_json::Value) -> bool {
    use serde_json::Value;
    match (left, right) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|((ak, av), (bk, bv))| ak == bk && same_json(av, bv))
        }
        (Value::Number(a), Value::Number(b)) if a.is_f64() && b.is_f64() => {
            a.as_f64().map(f64::to_bits) == b.as_f64().map(f64::to_bits)
        }
        _ => left == right,
    }
}

pub(super) fn assertion_spans(assertion: &AssertionSources) -> impl Iterator<Item = &str> {
    assertion
        .witness
        .iter()
        .map(|w| w.span.as_str())
        .chain(assertion.stated.iter().map(|s| s.witness.span.as_str()))
        .chain(assertion.reopened.iter().map(|r| r.by_span.as_str()))
}

pub(super) fn link_spans(link: &AssertionLink) -> impl Iterator<Item = &str> {
    link.selected_by
        .iter()
        .chain(&link.same_assertion_by)
        .chain(&link.reaffirmed_by)
        .map(|w| w.span.as_str())
}

pub(crate) fn load_body(
    connection: &Connection,
    world: &str,
    _tier: Tier,
) -> KnowledgeResult<(RevisionRef, WorldSnapshotBody)> {
    let head = connection.query_row(
        "SELECT r.revision_id, r.revision_digest, r.created_at_ms
         FROM knowledge_record_heads h
         JOIN knowledge_records w ON w.record_id = h.record_id AND w.kind = 'world'
         JOIN knowledge_record_revisions r ON r.record_id = h.record_id AND r.revision_id = h.revision_id
         WHERE h.record_id = ?1",
        [world],
        |row| Ok(RevisionRef { revision_id: row.get(0)?, revision_digest: row.get(1)?, at_ms: row.get(2)? }),
    ).optional()?.ok_or(KnowledgeError::NotFound)?;
    let mut body: WorldSnapshotBody = match store(connection, world)? {
        Store::Snapshot => from_json(&snapshot_json(connection, world, &head.revision_id)?)?,
        Store::Tables => assemble::assemble(connection, world)?,
    };
    super::world_entity_corrections::authenticate_world(connection, world, &mut body.nodes)?;
    Ok((head, body))
}

/// Read the frozen snapshot representation used by the parity and corruption fixtures.
#[cfg(test)]
pub(crate) fn archived_world_columns(
    connection: &Connection,
    revision: &str,
) -> KnowledgeResult<(String, String)> {
    Ok(connection.query_row(
        "SELECT r.payload_json,r.dependency_json FROM knowledge_record_revisions r
         JOIN knowledge_records m USING(record_id) WHERE r.revision_id=?1 AND m.kind='world'",
        [revision],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

fn snapshot_json(connection: &Connection, world: &str, revision: &str) -> KnowledgeResult<String> {
    connection
        .query_row(
            "SELECT snapshot_json FROM knowledge_world_snapshots WHERE record_id = ?1 AND revision_id = ?2",
            params![world, revision], |row| row.get(0),
        )
        .optional()?
        .ok_or(KnowledgeError::NotFound)
}

/// Materialize the catalog's portable view of the selected World revision.
pub(super) fn record_revision(
    tx: &Transaction<'_>,
    revision: StoredRevision,
) -> KnowledgeResult<RecordRevision> {
    let world = &revision.record_id;
    if super::revision::current_head(tx, world)?.as_deref() != Some(&revision.revision_id) {
        return Err(KnowledgeError::NotFound);
    }
    let (payload, dependencies) = match store(tx, world)? {
        Store::Snapshot => verified_snapshot_head(tx, world)?.checked_payload()?,
        Store::Tables => (
            to_value(&assemble::assemble(tx, world)?)?,
            assemble::table_dependencies(tx, world)?,
        ),
    };
    Ok(RecordRevision {
        record_id: revision.record_id,
        kind: RecordKind::World,
        revision_id: revision.revision_id,
        revision_digest: revision.revision_digest,
        created_at_ms: revision.created_at_ms,
        dependencies,
        payload,
    })
}

pub(super) struct PublicationHead {
    pub revision: RevisionRef,
    pub body: WorldSnapshotBody,
    projection: Option<(String, String)>,
}

impl PublicationHead {
    pub(super) fn projection_input(
        &self,
    ) -> KnowledgeResult<Option<(Value, Vec<EvidenceRevision>)>> {
        self.projection
            .as_ref()
            .map(|(payload, deps)| Ok((from_json(payload)?, from_json(deps)?)))
            .transpose()
    }
}

/// The previous snapshot can be missing or different on a damaged World.
/// Publication still uses the committed revision for its diff and rebuilds
/// the projection instead of advancing a stamp whose snapshot no longer agrees.
pub(super) fn publication_head(
    connection: &Connection,
    world: &str,
) -> KnowledgeResult<Option<PublicationHead>> {
    let stored = connection.query_row(
        "SELECT r.revision_id, r.revision_digest, r.created_at_ms, r.payload_json, r.dependency_json,
                EXISTS(SELECT 1 FROM knowledge_world_snapshots s
                       WHERE s.record_id = r.record_id AND s.revision_id = r.revision_id
                         AND s.revision_digest = r.revision_digest AND s.snapshot_json = r.payload_json COLLATE BINARY)
         FROM knowledge_record_heads h
         JOIN knowledge_records w ON w.record_id = h.record_id AND w.kind = 'world'
         JOIN knowledge_record_revisions r ON r.record_id = h.record_id AND r.revision_id = h.revision_id
         WHERE h.record_id = ?1",
        [world],
        |row| Ok((
            RevisionRef { revision_id: row.get(0)?, revision_digest: row.get(1)?, at_ms: row.get(2)? },
            row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, bool>(5)?,
        )),
    ).optional()?;
    let Some((revision, json, deps, matches_snapshot)) = stored else {
        return Ok(None);
    };
    let body = from_json(&json)?;
    Ok(Some(PublicationHead {
        revision,
        body,
        projection: matches_snapshot.then_some((json, deps)),
    }))
}

pub(super) struct VerifiedSnapshotHead {
    pub owner: String,
    pub revision: RevisionRef,
    snapshot_json: String,
    dependency_json: String,
}

/// The builder can stamp a snapshot only if its stored revision agrees.
pub(super) fn verified_snapshot_head(
    connection: &Connection,
    world: &str,
) -> KnowledgeResult<VerifiedSnapshotHead> {
    let (head, agrees) = connection.query_row(
        "SELECT w.owner_loupist_id, r.revision_id, r.revision_digest, r.created_at_ms,
                s.snapshot_json, r.dependency_json,
                s.revision_digest = r.revision_digest AND s.snapshot_json = r.payload_json COLLATE BINARY
         FROM knowledge_records w
         JOIN knowledge_record_heads h ON h.record_id = w.record_id
         JOIN knowledge_world_snapshots s ON s.record_id = w.record_id AND s.revision_id = h.revision_id
         JOIN knowledge_record_revisions r ON r.record_id = w.record_id AND r.revision_id = h.revision_id
         WHERE w.record_id = ?1 AND w.kind = 'world'",
        [world],
        |row| Ok((VerifiedSnapshotHead {
            owner: row.get(0)?,
            revision: RevisionRef { revision_id: row.get(1)?, revision_digest: row.get(2)?, at_ms: row.get(3)? },
            snapshot_json: row.get(4)?,
            dependency_json: row.get(5)?,
        }, row.get::<_, bool>(6)?)),
    ).optional()?.ok_or(KnowledgeError::NotFound)?;
    if !agrees {
        return Err(KnowledgeError::DigestMismatch);
    }
    Ok(head)
}

impl VerifiedSnapshotHead {
    pub(super) fn snapshot(&self) -> Snapshot<'_> {
        Snapshot {
            revision: &self.revision,
            snapshot_json: &self.snapshot_json,
            dependency_json: &self.dependency_json,
        }
    }

    pub(super) fn document(&self) -> KnowledgeResult<ProjectionDocument> {
        let (snapshot, dependencies) = self.checked_payload()?;
        Ok(ProjectionDocument {
            body: WorldSnapshotBody::deserialize(&snapshot)?,
            snapshot,
            dependencies,
        })
    }

    fn checked_payload(&self) -> KnowledgeResult<(Value, Vec<EvidenceRevision>)> {
        checked_payload(
            &self.snapshot_json,
            &self.dependency_json,
            &self.revision.revision_digest,
        )
    }

    pub(super) fn checked_json(self) -> KnowledgeResult<String> {
        self.document()?;
        Ok(self.snapshot_json)
    }
}

pub(super) struct ProjectionDocument {
    snapshot: Value,
    body: WorldSnapshotBody,
    dependencies: Vec<EvidenceRevision>,
}

impl ProjectionDocument {
    pub(super) fn project<'a>(
        &'a self,
        owner: &'a str,
    ) -> KnowledgeResult<project::Projection<'a>> {
        project::project(owner, &self.snapshot, &self.body, &self.dependencies)
    }
}

fn checked_payload(
    json: &str,
    dependency_json: &str,
    expected_digest: &str,
) -> KnowledgeResult<(Value, Vec<EvidenceRevision>)> {
    let payload = from_json(json)?;
    let dependencies: Vec<EvidenceRevision> = from_json(dependency_json)?;
    if revision_digest(RecordKind::World, &payload, &dependencies)? != expected_digest {
        return Err(KnowledgeError::DigestMismatch);
    }
    Ok((payload, dependencies))
}

/// Log repair authenticates its replay against the committed World revision.
pub(super) fn committed_document(
    connection: &Connection,
    world: &str,
    revision: &str,
    expected_digest: &str,
) -> KnowledgeResult<(i64, Value, Vec<EvidenceRevision>)> {
    let (at_ms, payload, dependencies) = connection
        .query_row(
            "SELECT r.created_at_ms, r.payload_json, r.dependency_json
         FROM knowledge_record_revisions r
         JOIN knowledge_records w ON w.record_id = r.record_id AND w.kind = 'world'
         WHERE r.record_id = ?1 AND r.revision_id = ?2 AND r.revision_digest = ?3",
            params![world, revision, expected_digest],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or(KnowledgeError::DigestMismatch)?;
    let (payload, dependencies) = checked_payload(&payload, &dependencies, expected_digest)?;
    Ok((at_ms, payload, dependencies))
}

/// Verify all World revisions and bind each retained snapshot to its revision.
pub(super) fn validate_revision_digests(connection: &Connection) -> KnowledgeResult<()> {
    let has_invalid_snapshot: bool = connection.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM knowledge_world_snapshots s
             WHERE NOT EXISTS (
                 SELECT 1 FROM knowledge_record_revisions r
                 JOIN knowledge_records w ON w.record_id = r.record_id AND w.kind = 'world'
                 WHERE r.revision_id = s.revision_id AND r.record_id = s.record_id
                   AND r.revision_digest = s.revision_digest
                   AND r.payload_json = s.snapshot_json COLLATE BINARY
             )
         )",
        [],
        |row| row.get(0),
    )?;
    if has_invalid_snapshot {
        return Err(KnowledgeError::DigestMismatch);
    }

    let mut stmt = connection.prepare(
        "SELECT r.revision_digest, r.payload_json, r.dependency_json
         FROM knowledge_record_revisions r
         JOIN knowledge_records w ON w.record_id = r.record_id AND w.kind = 'world'",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        checked_payload(
            &row.get::<_, String>(1)?,
            &row.get::<_, String>(2)?,
            &row.get::<_, String>(0)?,
        )?;
    }
    Ok(())
}

#[allow(dead_code, reason = "used by the follow-on World reader lanes")]
pub(crate) fn dependencies(
    connection: &Connection,
    world: &str,
) -> KnowledgeResult<Vec<EvidenceRevision>> {
    match store(connection, world)? {
        Store::Tables => assemble::table_dependencies(connection, world),
        Store::Snapshot => {
            let json: Option<String> = connection.query_row(
                "SELECT r.dependency_json FROM knowledge_record_heads h
                 JOIN knowledge_records w ON w.record_id = h.record_id AND w.kind = 'world'
                 JOIN knowledge_record_revisions r ON r.record_id = h.record_id AND r.revision_id = h.revision_id
                 WHERE h.record_id = ?1",
                [world], |row| row.get(0),
            ).optional()?;
            json.map(|json| from_json(&json))
                .transpose()
                .map(Option::unwrap_or_default)
        }
    }
}

fn mirrored(connection: &Connection, world: &str) -> KnowledgeResult<bool> {
    match store(connection, world)? {
        Store::Tables => Ok(true),
        Store::Snapshot => Ok(connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_world_tables_state s
             JOIN knowledge_record_heads h ON h.record_id = s.world_record_id AND h.revision_id = s.revision_id
             WHERE s.world_record_id = ?1 AND s.projection = ?2)",
            params![world, WORLD_PROJECTION_VERSION], |row| row.get(0),
        )?),
    }
}

/// Size gate checked before paid extraction. Knowledge 15 stores every live
/// row in these projections. Older mirrors fall back to the canonical head.
pub(in crate::knowledge) fn live_size(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
) -> KnowledgeResult<(usize, usize, usize)> {
    let record = super::authority::require_record(tx, owner, world)?;
    if record.kind != RecordKind::World {
        return Err(KnowledgeError::NotFound);
    }
    let snapshot_bytes = head_snapshot_bytes(tx, world)?;
    if mirrored(tx, world)? {
        let (nodes, claims): (i64, i64) = tx.query_row(
            "SELECT
                (SELECT count(*) FROM knowledge_world_nodes WHERE world_record_id = ?1 AND loupist_id = ?2),
                (SELECT count(*) FROM knowledge_world_claims WHERE world_record_id = ?1 AND loupist_id = ?2)",
            params![world, owner],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        return Ok((
            usize::try_from(nodes).unwrap_or(usize::MAX),
            usize::try_from(claims).unwrap_or(usize::MAX),
            snapshot_bytes,
        ));
    }
    let (_, body) = load_body(tx, world, Tier::Live)?;
    Ok((body.nodes.len(), body.claims.len(), snapshot_bytes))
}

/// Byte length of the head snapshot. `octet_length` stays in SQLite so a large
/// snapshot is not copied into the process. It counts UTF-8 bytes, not characters.
fn head_snapshot_bytes(tx: &Transaction<'_>, world: &str) -> KnowledgeResult<usize> {
    let bytes: Option<i64> = tx
        .query_row(
            "SELECT octet_length(s.snapshot_json)
             FROM knowledge_world_snapshots s
             JOIN knowledge_record_heads h
               ON h.record_id = s.record_id AND h.revision_id = s.revision_id
             WHERE s.record_id = ?1",
            [world],
            |row| row.get(0),
        )
        .optional()?;
    Ok(usize::try_from(bytes.unwrap_or(0)).unwrap_or(usize::MAX))
}

/// Vocabulary supplied to extraction. A fact about a single name (including
/// a self-edge with two roles) does not contribute to the relation counts.
pub(crate) fn observed_relations(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
) -> KnowledgeResult<Vec<String>> {
    let record = super::authority::require_record(tx, owner, world)?;
    if record.kind != RecordKind::World {
        return Err(KnowledgeError::NotFound);
    }
    if mirrored(tx, world)? {
        let mut statement = tx.prepare_cached(
            "SELECT c.relation FROM knowledge_world_claims c
             WHERE c.world_record_id = ?1 AND c.loupist_id = ?2
               AND (SELECT min(e.node_id) <> max(e.node_id)
                    FROM knowledge_world_claim_endpoints e
                    WHERE e.world_record_id = c.world_record_id AND e.claim_id = c.claim_id)
             GROUP BY c.relation ORDER BY count(*) DESC, c.relation LIMIT 16",
        )?;
        let rows = statement.query_map(params![world, owner], |row| row.get(0))?;
        return Ok(rows.collect::<Result<_, _>>()?);
    }
    let (_, body) = load_body(tx, world, Tier::Live)?;
    Ok(super::world::relation_vocabulary(&body.claims)
        .into_iter()
        .take(16)
        .map(|row| row.relation)
        .collect())
}

#[allow(dead_code, reason = "used by the follow-on World reader lanes")]
pub(crate) fn claims<'a>(
    tx: &Connection,
    world: &str,
    ids: impl IntoIterator<Item = &'a str>,
) -> KnowledgeResult<BTreeMap<String, GraphClaim>> {
    if mirrored(tx, world)? {
        return reads::claims_by_id(tx, world, ids);
    }
    let ids: BTreeSet<_> = ids.into_iter().collect();
    let (_, body) = load_body(tx, world, Tier::All)?;
    Ok(body
        .claims
        .into_iter()
        .filter(|claim| ids.contains(claim.id.as_str()))
        .map(|claim| (claim.id.clone(), claim))
        .collect())
}

pub(crate) fn nodes<'a>(
    tx: &Connection,
    world: &str,
    ids: impl IntoIterator<Item = &'a str>,
) -> KnowledgeResult<BTreeMap<String, GraphNode>> {
    if mirrored(tx, world)? {
        let mut nodes: Vec<_> = reads::nodes_by_id(tx, world, ids)?.into_values().collect();
        super::world_entity_corrections::authenticate_world(tx, world, &mut nodes)?;
        return Ok(nodes.into_iter().map(|n| (n.id.clone(), n)).collect());
    }
    let ids: BTreeSet<_> = ids.into_iter().collect();
    let (_, body) = load_body(tx, world, Tier::All)?;
    Ok(body
        .nodes
        .into_iter()
        .filter(|node| ids.contains(node.id.as_str()))
        .map(|node| (node.id.clone(), node))
        .collect())
}

#[allow(dead_code, reason = "used by the follow-on World reader lanes")]
pub(crate) fn claims_of_node(
    tx: &Connection,
    world: &str,
    node_id: &str,
) -> KnowledgeResult<Vec<GraphClaim>> {
    if mirrored(tx, world)? {
        return reads::claims_touching(tx, world, node_id);
    }
    let (_, body) = load_body(tx, world, Tier::All)?;
    Ok(body
        .claims
        .into_iter()
        .filter(|claim| claim.endpoints.iter().any(|end| end.node_id == node_id))
        .collect())
}

#[allow(dead_code, reason = "used by the follow-on World reader lanes")]
pub(crate) fn cited_spans(
    connection: &Connection,
    world: &str,
) -> KnowledgeResult<BTreeSet<String>> {
    if mirrored(connection, world)? {
        let mut stmt = connection.prepare_cached(
            "SELECT span_id FROM knowledge_world_claim_evidence WHERE world_record_id = ?1
             UNION SELECT span_id FROM knowledge_world_witnesses WHERE world_record_id = ?1",
        )?;
        let rows = stmt.query_map([world], |row| row.get(0))?;
        return Ok(rows.collect::<Result<_, _>>()?);
    }
    let (_, body) = load_body(connection, world, Tier::All)?;
    Ok(project::claim_spans(&body)
        .into_iter()
        .map(str::to_owned)
        .collect())
}

#[allow(dead_code, reason = "used by the follow-on World reader lanes")]
pub(crate) fn span_cited(
    connection: &Connection,
    world: &str,
    span: &str,
) -> KnowledgeResult<bool> {
    if mirrored(connection, world)? {
        return Ok(connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_world_claim_evidence INDEXED BY knowledge_world_claim_evidence_by_span
                           WHERE world_record_id = ?1 AND span_id = ?2)
                  OR EXISTS(SELECT 1 FROM knowledge_world_witnesses INDEXED BY knowledge_world_witnesses_by_span
                           WHERE world_record_id = ?1 AND span_id = ?2)",
            params![world, span], |row| row.get(0),
        )?);
    }
    let (_, body) = load_body(connection, world, Tier::All)?;
    Ok(project::claim_spans(&body).contains(span))
}

pub(super) fn write_stamp(
    connection: &Connection,
    world: &str,
    revision: &RevisionRef,
    seq: i64,
    digest: &str,
    counts: &str,
) -> KnowledgeResult<()> {
    if seq <= 0 {
        return Err(KnowledgeError::Invalid(
            "world revision sequence is invalid",
        ));
    }
    connection.execute(
        "INSERT OR REPLACE INTO knowledge_world_tables_state
         (world_record_id, revision_id, built_at_ms, counts_json, store, seq, content_digest, projection)
         VALUES (?1, ?2, ?3, ?4, 'snapshot', ?5, ?6, ?7)",
        params![world, revision.revision_id, revision.at_ms, counts, seq, digest, WORLD_PROJECTION_VERSION],
    )?;
    Ok(())
}

pub(super) fn advance(
    connection: &Connection,
    world: &str,
    revision: &RevisionRef,
    seq: i64,
    origin: &str,
    digest: &str,
    counts: &str,
) -> KnowledgeResult<()> {
    log::insert_revision(connection, world, seq, revision, origin, digest, counts)?;
    write_stamp(connection, world, revision, seq, digest, counts)
}

pub(super) fn purge_history(
    connection: &Connection,
    world: &str,
    seq: i64,
    snapshot: &Snapshot<'_>,
    counts: &str,
) -> KnowledgeResult<()> {
    connection.execute(
        "DELETE FROM knowledge_world_checkpoints WHERE world_record_id = ?1 AND seq < ?2",
        params![world, seq],
    )?;
    checkpoint::prune_log(connection, world, seq)?;
    // There are no row-log images at a privacy boundary, even if a caller
    // already populated the sequence. The checkpoint is the new baseline.
    connection.execute(
        "DELETE FROM knowledge_world_row_log WHERE world_record_id = ?1",
        [world],
    )?;
    connection.execute(
        "UPDATE knowledge_world_identity_log SET absorbed_json = NULL, survivor_before_json = NULL,
            added_aliases_json = NULL WHERE world_record_id = ?1",
        [world],
    )?;
    connection.execute(
        "UPDATE knowledge_world_identity_claims SET dropped_json = NULL WHERE world_record_id = ?1",
        [world],
    )?;
    checkpoint::take(
        connection,
        world,
        seq,
        counts,
        snapshot,
        checkpoint::Reason::AfterReset,
        snapshot.revision.at_ms,
    )
}

pub(crate) fn round_trip(connection: &Connection, world: &str) -> Verdict {
    checked(connection, world, || {
        let snapshot: String = connection.query_row(
            "SELECT s.snapshot_json FROM knowledge_world_snapshots s JOIN knowledge_record_heads h
             ON h.record_id = s.record_id AND h.revision_id = s.revision_id WHERE s.record_id = ?1",
            [world],
            |row| row.get(0),
        )?;
        let assembled = assemble::assemble(connection, world)?;
        if encode(&assembled)? == snapshot {
            return Ok(Verdict::Equal);
        }
        Ok(Verdict::Mismatch(project::body_differences(
            &from_json(&snapshot)?,
            &assembled,
        )))
    })
}

pub(crate) fn replay(connection: &Connection, world: &str) -> Verdict {
    checked(connection, world, || {
        let matched = replay_head(connection, world)?;
        Ok(if matched {
            Verdict::Equal
        } else {
            Verdict::Mismatch(BTreeMap::from([("knowledge_world_row_log", 1)]))
        })
    })
}

fn checked(
    connection: &Connection,
    world: &str,
    check: impl FnOnce() -> KnowledgeResult<Verdict>,
) -> Verdict {
    let result = mirrored(connection, world).and_then(|ready| {
        if ready {
            check()
        } else {
            Ok(Verdict::Unstamped)
        }
    });
    result.unwrap_or_else(|error| {
        Verdict::Unreadable(super::world_evidence::FailureKind::from(&error).tag())
    })
}

pub(super) fn recompute_digest(connection: &Connection, world: &str) -> KnowledgeResult<String> {
    Ok(digest_images(&assemble::images(connection, world)?))
}

fn digest_images(images: &assemble::Images) -> String {
    let mut digest = digest::Digest::default();
    for ((kind, id), image) in images {
        digest.move_item(kind, id, image, false);
    }
    digest.hex()
}

/// Replaying into the image map retains the pair arrays and their ordinal
/// membership, so equality checks the exact order that assembly will read.
fn replay_head(connection: &Connection, world: &str) -> KnowledgeResult<bool> {
    let (head, expected_digest): (i64, String) = connection.query_row(
        "SELECT seq, content_digest FROM knowledge_world_tables_state WHERE world_record_id = ?1",
        [world],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let start: Option<i64> = connection.query_row(
        "SELECT MIN(c.seq) FROM knowledge_world_checkpoints c
         JOIN knowledge_world_revisions r ON r.world_record_id = c.world_record_id
              AND r.seq = c.seq AND r.revision_id = c.revision_id
         WHERE c.world_record_id = ?1",
        [world],
        |row| row.get(0),
    )?;
    let Some(start) = start else { return Ok(false) };
    let revisions: i64 = connection.query_row(
        "SELECT COUNT(*) FROM knowledge_world_revisions WHERE world_record_id = ?1 AND seq BETWEEN ?2 AND ?3",
        params![world, start, head], |row| row.get(0),
    )?;
    if revisions != head - start + 1 {
        return Ok(false);
    }
    let baseline = checkpoint::export_body(connection, world, start)?;
    let snapshot: serde_json::Value = from_json(&baseline.snapshot_json)?;
    let body = serde::Deserialize::deserialize(&snapshot)?;
    let dependencies: Vec<EvidenceRevision> = from_json(&baseline.dependency_json)?;
    let projection = project::project("", &snapshot, &body, &dependencies)?;
    let mut images = assemble::Images::new();
    for entry in projection.image_rows().diff(&Default::default())? {
        if let Some(image) = entry.before_json {
            images.insert((entry.kind.into(), entry.object_id), image);
        }
    }
    let mut stmt = connection.prepare_cached(
        "SELECT kind, object_id, before_json, after_json FROM knowledge_world_row_log
         WHERE world_record_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq, kind, object_id",
    )?;
    for row in stmt.query_map(params![world, start, head], |row| {
        Ok((
            (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })? {
        let (key, before, after) = row?;
        if images.get(&key) != before.as_ref() {
            return Ok(false);
        }
        if let Some(image) = after {
            images.insert(key, image);
        } else {
            images.remove(&key);
        }
    }
    Ok(digest_images(&images) == expected_digest && images == assemble::images(connection, world)?)
}
