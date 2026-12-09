use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension, Transaction};

use super::authority::{require_edit, require_record, OwnedRecordState};
use super::canonical::{canonical_string, from_json, revision_digest, to_value};
use super::error::{KnowledgeError, KnowledgeResult};
use super::model::{
    mint_id, validate_digest, validate_knowledge_id, validate_optional_knowledge_id, validate_time,
    EvidenceRevision, RecordKind, RecordRevision, MAX_WORLD_SNAPSHOT_BYTES,
};

#[derive(Debug, Clone)]
pub(super) struct StoredRevision {
    pub revision_id: String,
    pub record_id: String,
    pub kind: RecordKind,
    pub revision_digest: String,
    // The generic loader leaves World body and dependency bytes in SQLite.
    payload: Option<NonWorldPayload>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone)]
struct NonWorldPayload {
    json: String,
    dependencies: String,
}

impl StoredRevision {
    fn non_world_payload(&self) -> KnowledgeResult<&NonWorldPayload> {
        self.payload.as_ref().ok_or(KnowledgeError::Invalid(
            "World revisions must be read through world_store",
        ))
    }

    pub(super) fn payload_json(&self) -> KnowledgeResult<&str> {
        Ok(&self.non_world_payload()?.json)
    }

    pub(super) fn to_model(&self) -> KnowledgeResult<RecordRevision> {
        let payload = self.non_world_payload()?;
        Ok(RecordRevision {
            record_id: self.record_id.clone(),
            kind: self.kind,
            revision_id: self.revision_id.clone(),
            revision_digest: self.revision_digest.clone(),
            dependencies: from_json(&payload.dependencies)?,
            payload: from_json(&payload.json)?,
            created_at_ms: self.created_at_ms,
        })
    }
}

pub(super) struct PublishedRevision {
    pub revision_id: String,
    pub revision_digest: String,
}

impl PublishedRevision {
    pub(super) fn reference(&self, at_ms: i64) -> super::world_store::RevisionRef {
        super::world_store::RevisionRef {
            revision_id: self.revision_id.clone(),
            revision_digest: self.revision_digest.clone(),
            at_ms,
        }
    }
}

pub(super) fn normalize_dependencies(
    dependencies: &[EvidenceRevision],
    kind: RecordKind,
) -> KnowledgeResult<Vec<EvidenceRevision>> {
    let limit = if kind == RecordKind::World {
        super::MAX_WORLD_DEPENDENCIES
    } else {
        64
    };
    if dependencies.len() > limit {
        return Err(KnowledgeError::Invalid("too many dependencies"));
    }
    let mut normalized = Vec::with_capacity(dependencies.len());
    for dependency in dependencies {
        validate_knowledge_id(&dependency.record_id, "rec")?;
        validate_digest(&dependency.revision_digest)?;
        normalized.push(dependency.clone());
    }
    normalized.sort_by(|left, right| {
        (&left.record_id, left.role.as_str(), &left.revision_digest).cmp(&(
            &right.record_id,
            right.role.as_str(),
            &right.revision_digest,
        ))
    });
    normalized.dedup();
    let mut digests = BTreeMap::<String, String>::new();
    for dependency in &normalized {
        if let Some(prior) = digests.get(&dependency.record_id) {
            if prior != &dependency.revision_digest {
                return Err(KnowledgeError::ConflictingDependencyRevision);
            }
        } else {
            digests.insert(
                dependency.record_id.clone(),
                dependency.revision_digest.clone(),
            );
        }
    }
    Ok(normalized)
}

/// Widest `created_at_ms` encoding: serial type 6 and an 8-byte body.
const SQLITE_WIDE_INTEGER_SERIAL: u64 = 6;
const SQLITE_WIDE_INTEGER_BODY: usize = 8;
/// Header and cell bytes the record-size formula does not model. A payload that
/// passes is still inside `SQLITE_LIMIT_LENGTH` when SQLite encodes the row.
const SQLITE_RECORD_FRAMING_MARGIN: usize = 32;

fn sqlite_varint_len(mut value: u64) -> usize {
    let mut len = 1;
    while value >= 128 && len < 9 {
        value >>= 7;
        len += 1;
    }
    len
}

fn text_serial_len(bytes: usize) -> usize {
    sqlite_varint_len((bytes as u64).saturating_mul(2).saturating_add(13))
}

/// SQLite record bytes for the text payload, the other text columns, and one
/// widest integer. The header-size varint is included.
fn sqlite_text_row_bytes(payload_bytes: usize, sibling_text_bytes: &[usize]) -> usize {
    let mut serial = text_serial_len(payload_bytes) + sqlite_varint_len(SQLITE_WIDE_INTEGER_SERIAL);
    let mut body = payload_bytes + SQLITE_WIDE_INTEGER_BODY;
    for sibling in sibling_text_bytes {
        serial += text_serial_len(*sibling);
        body += *sibling;
    }
    let mut header = serial.saturating_add(1);
    loop {
        let next = serial.saturating_add(sqlite_varint_len(header as u64));
        if next == header {
            return header + body;
        }
        header = next;
    }
}

/// Refuse a World snapshot before SQLite binds it. Exactly 900 MB is allowed.
/// The whole revision or snapshot row, not only the JSON, must fit in
/// `SQLITE_LIMIT_LENGTH` (equal to the limit is legal; one byte over is not).
pub(super) fn ensure_world_snapshot_fits(
    connection: &Connection,
    payload_bytes: usize,
    sibling_text_bytes: &[usize],
) -> KnowledgeResult<()> {
    if payload_bytes > MAX_WORLD_SNAPSHOT_BYTES {
        return Err(KnowledgeError::Invalid("world snapshot is too large"));
    }
    let sqlite_limit =
        usize::try_from(connection.limit(rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH)?)
            .unwrap_or(0);
    let row = sqlite_text_row_bytes(payload_bytes, sibling_text_bytes)
        .saturating_add(SQLITE_RECORD_FRAMING_MARGIN);
    if payload_bytes > sqlite_limit || row > sqlite_limit {
        return Err(KnowledgeError::Invalid("world snapshot is too large"));
    }
    Ok(())
}

pub(super) fn current_head(
    tx: &Transaction<'_>,
    record_id: &str,
) -> KnowledgeResult<Option<String>> {
    Ok(tx
        .query_row(
            "SELECT revision_id FROM knowledge_record_heads WHERE record_id = ?1",
            [record_id],
            |row| row.get(0),
        )
        .optional()?)
}

pub(super) fn publish_revision(
    tx: &Transaction<'_>,
    module: &OwnedRecordState,
    loupist_id: &str,
    expected_revision_id: Option<&str>,
    payload: &serde_json::Value,
    dependencies: &[EvidenceRevision],
    at_ms: i64,
) -> KnowledgeResult<PublishedRevision> {
    require_edit(module, loupist_id)?;
    validate_time(at_ms)?;
    validate_optional_knowledge_id(&expected_revision_id.map(str::to_string), "rev")?;
    let dependencies = normalize_dependencies(dependencies, module.kind)?;
    let head = current_head(tx, &module.record_id)?;
    if head.as_deref() != expected_revision_id {
        return Err(KnowledgeError::RevisionConflict {
            expected: expected_revision_id.map(str::to_string),
            actual: head,
        });
    }
    let digest = revision_digest(module.kind, payload, &dependencies)?;
    let revision_id = mint_id("rev");
    let payload_json = canonical_string(payload);
    let dependency_json = canonical_string(&to_value(&dependencies)?);
    if module.kind == RecordKind::World {
        ensure_world_snapshot_fits(
            tx,
            payload_json.len(),
            &[
                revision_id.len(),
                module.record_id.len(),
                digest.len(),
                dependency_json.len(),
            ],
        )?;
    }
    // The transaction replaces the current document atomically. Readers never
    // observe a missing head, and rollback restores the previous body in full.
    if let Some(previous) = &head {
        if module.kind == RecordKind::Lens {
            super::lens::retain_page(tx, loupist_id, &module.record_id, previous)?;
        }
        tx.execute("UPDATE knowledge_erasure SET armed = 1 WHERE id = 1", [])?;
        tx.execute(
            "DELETE FROM knowledge_record_heads WHERE record_id = ?1",
            [&module.record_id],
        )?;
        if module.kind == RecordKind::World {
            tx.execute(
                "DELETE FROM knowledge_world_snapshots WHERE record_id = ?1",
                [&module.record_id],
            )?;
            tx.execute(
                "DELETE FROM knowledge_search_documents WHERE record_id = ?1",
                [&module.record_id],
            )?;
            tx.execute(
                "DELETE FROM knowledge_record_revisions WHERE record_id = ?1",
                [&module.record_id],
            )?;
        }
        tx.execute("UPDATE knowledge_erasure SET armed = 0 WHERE id = 1", [])?;
    }
    tx.execute(
        "INSERT INTO knowledge_record_revisions (
            revision_id, record_id, revision_digest, payload_json, dependency_json, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            revision_id,
            module.record_id,
            digest,
            payload_json,
            dependency_json,
            at_ms
        ],
    )?;
    tx.execute(
        "INSERT INTO knowledge_record_heads (record_id, revision_id) VALUES (?1, ?2)",
        params![module.record_id, revision_id],
    )?;
    prune_retained(tx, loupist_id, false)?;
    Ok(PublishedRevision {
        revision_id,
        revision_digest: digest,
    })
}

pub(super) fn load_revision(
    tx: &Transaction<'_>,
    revision_id: &str,
) -> KnowledgeResult<StoredRevision> {
    validate_knowledge_id(revision_id, "rev")?;
    let Some(revision) = load_revision_optional(tx, revision_id)? else {
        return Err(KnowledgeError::NotFound);
    };
    Ok(revision)
}

// Source material is immutable; metadata edits and added captures replace only
// its catalog. Trusted World references resolve their retained span in this catalog.
pub(super) fn current_source(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<StoredRevision> {
    let record = require_record(tx, loupist_id, record_id)?;
    if record.kind != RecordKind::Source {
        return Err(KnowledgeError::Invalid("record is not a Source"));
    }
    load_revision(
        tx,
        record
            .head_revision_id
            .as_deref()
            .ok_or(KnowledgeError::NotFound)?,
    )
}

pub(super) fn load_revision_by_digest(
    tx: &Transaction<'_>,
    record_id: &str,
    digest: &str,
) -> KnowledgeResult<StoredRevision> {
    validate_knowledge_id(record_id, "rec")?;
    validate_digest(digest)?;
    let revision_id: Option<String> = tx
        .query_row(
            "SELECT r.revision_id FROM knowledge_record_revisions r LEFT JOIN knowledge_record_heads h USING(record_id,revision_id)
             WHERE r.record_id = ?1 AND r.revision_digest = ?2
             ORDER BY h.revision_id IS NULL,r.rowid DESC LIMIT 1",
            params![record_id, digest],
            |row| row.get(0),
        )
        .optional()?;
    let Some(revision_id) = revision_id else {
        return Err(KnowledgeError::NotFound);
    };
    load_revision(tx, &revision_id)
}

pub(super) fn visible_by_digest(
    tx: &Transaction<'_>,
    module: &OwnedRecordState,
    digest: &str,
) -> KnowledgeResult<StoredRevision> {
    load_revision_by_digest(tx, &module.record_id, digest)
}

fn load_revision_optional(
    tx: &Transaction<'_>,
    revision_id: &str,
) -> KnowledgeResult<Option<StoredRevision>> {
    let row = tx
        .query_row(
            "SELECT r.revision_id, r.record_id, m.kind, r.revision_digest,
                    CASE WHEN m.kind <> 'world' THEN r.payload_json END,
                    CASE WHEN m.kind <> 'world' THEN r.dependency_json END, r.created_at_ms
             FROM knowledge_record_revisions r
             JOIN knowledge_records m ON m.record_id = r.record_id
             WHERE r.revision_id = ?1",
            [revision_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()?;
    let Some((
        revision_id,
        record_id,
        kind,
        revision_digest,
        payload_json,
        dependency_json,
        created_at_ms,
    )) = row
    else {
        return Ok(None);
    };
    Ok(Some(StoredRevision {
        revision_id,
        record_id,
        kind: RecordKind::parse(&kind)?,
        revision_digest,
        payload: payload_json
            .zip(dependency_json)
            .map(|(json, dependencies)| NonWorldPayload { json, dependencies }),
        created_at_ms,
    }))
}

/// Keep a bounded window across *owner* publications, regardless of equal
/// timestamps or clock corrections. A head can be older than the window.
pub(crate) const RETAINED_GENERATIONS: i64 = 200;

pub(super) fn prune_retained(
    tx: &Transaction<'_>,
    owner: &str,
    erase: bool,
) -> KnowledgeResult<()> {
    let mut stmt = tx.prepare_cached(
        "SELECT i.revision_id FROM knowledge_revision_intervals i
         JOIN knowledge_records r ON r.record_id=i.record_id AND r.owner_loupist_id=?1
         JOIN knowledge_read_generations g ON g.loupist_id=?1
         WHERE i.end_generation IS NOT NULL AND (?2 OR i.end_generation <= g.generation - ?3)",
    )?;
    let ids = stmt
        .query_map(params![owner, erase, RETAINED_GENERATIONS], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    delete_retained(tx, &ids)
}

pub(super) fn delete_retained(tx: &Transaction<'_>, ids: &[String]) -> KnowledgeResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let armed = tx.query_row("SELECT armed FROM knowledge_erasure WHERE id=1", [], |r| {
        r.get::<_, bool>(0)
    })?;
    tx.execute("UPDATE knowledge_erasure SET armed=1 WHERE id=1", [])?;
    for id in ids {
        tx.execute(
            "DELETE FROM knowledge_search_documents WHERE revision_id=?1",
            [id],
        )?;
        tx.execute(
            "DELETE FROM knowledge_revision_intervals WHERE revision_id=?1",
            [id],
        )?;
        tx.execute(
            "DELETE FROM knowledge_record_revisions WHERE revision_id=?1",
            [id],
        )?;
    }
    tx.execute("UPDATE knowledge_erasure SET armed=?1 WHERE id=1", [armed])?;
    Ok(())
}

pub(super) fn revoke_reads(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<()> {
    invalidate_read_pins(tx, owner)?;
    prune_retained(tx, owner, true)
}

/// End admitted reads without discarding retained publication history.
pub(super) fn invalidate_read_pins(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<()> {
    advance_read_incarnation(tx, owner)?;
    super::call_read::erase_binding(tx, owner);
    Ok(())
}

/// Revoke this owner's pins on commit, including materialized windows when
/// next validated. A rolled-back write leaves the admitted incarnation valid.
pub(super) fn advance_read_incarnation(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<()> {
    tx.execute(
        "INSERT INTO knowledge_read_generations(loupist_id,generation,incarnation)
         VALUES (?1,1,lower(hex(randomblob(16)))) ON CONFLICT(loupist_id) DO UPDATE
         SET generation=generation+1, incarnation=excluded.incarnation",
        [owner],
    )?;
    super::world_store::known::clear_for_mutation(tx);
    Ok(())
}

#[cfg(test)]
mod snapshot_row_tests {
    use super::ensure_world_snapshot_fits;

    const LIMIT: i32 = 64_000;

    fn limited() -> rusqlite::Connection {
        let connection = rusqlite::Connection::open_in_memory().expect("memory");
        connection
            .set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH, LIMIT)
            .expect("limit");
        connection
    }

    fn too_big(error: &rusqlite::Error) -> bool {
        matches!(
            error,
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error {
                    code: rusqlite::ErrorCode::TooBig,
                    ..
                },
                _
            )
        )
    }

    fn largest_accepted(connection: &rusqlite::Connection, siblings: &[usize]) -> usize {
        let mut low = 0usize;
        let mut high = usize::try_from(LIMIT).unwrap();
        while low < high {
            let mid = low + (high - low).div_ceil(2);
            if ensure_world_snapshot_fits(connection, mid, siblings).is_ok() {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        low
    }

    #[test]
    fn revision_and_snapshot_rows_commit_or_are_refused_before_sqlite_toobig() {
        let revision_siblings = [36usize, 36, 64, 2];
        let snapshot_siblings = [36usize, 36, 36, 64];
        let revision_id = format!("rev_{}", "a".repeat(32));
        let record_id = format!("rec_{}", "b".repeat(32));
        let digest = "c".repeat(64);
        let snapshot_id = format!("snp_{}", "d".repeat(32));
        assert_eq!(revision_id.len(), 36);
        assert_eq!(record_id.len(), 36);
        assert_eq!(digest.len(), 64);
        assert_eq!(snapshot_id.len(), 36);

        prove_revision(&revision_id, &record_id, &digest, &revision_siblings);
        prove_snapshot(
            &snapshot_id,
            &record_id,
            &revision_id,
            &digest,
            &snapshot_siblings,
        );
    }

    fn prove_revision(revision_id: &str, record_id: &str, digest: &str, siblings: &[usize]) {
        let connection = limited();
        connection
            .execute_batch(
                "CREATE TABLE knowledge_record_revisions (
                    revision_id TEXT PRIMARY KEY NOT NULL,
                    record_id TEXT NOT NULL,
                    revision_digest TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    dependency_json TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL
                );",
            )
            .expect("schema");
        let overflow = "x".repeat(63_999);
        assert!(ensure_world_snapshot_fits(&connection, overflow.len(), siblings).is_err());
        let unguarded = connection.execute(
            "INSERT INTO knowledge_record_revisions (
                revision_id, record_id, revision_digest, payload_json, dependency_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![revision_id, record_id, digest, overflow, "[]", i64::MAX],
        );
        assert!(too_big(
            &unguarded.expect_err("unguarded overflow must fail")
        ));

        let accepted = largest_accepted(&connection, siblings);
        let payload = "y".repeat(accepted);
        assert!(ensure_world_snapshot_fits(&connection, payload.len(), siblings).is_ok());
        assert!(ensure_world_snapshot_fits(&connection, payload.len() + 1, siblings).is_err());
        let tx = connection.unchecked_transaction().expect("begin");
        tx.execute(
            "INSERT INTO knowledge_record_revisions (
                revision_id, record_id, revision_digest, payload_json, dependency_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![revision_id, record_id, digest, payload, "[]", i64::MAX],
        )
        .expect("accepted payload steps");
        tx.commit().expect("commit");
        let stored: i64 = connection
            .query_row(
                "SELECT length(CAST(payload_json AS BLOB)) FROM knowledge_record_revisions",
                [],
                |row| row.get(0),
            )
            .expect("stored");
        assert_eq!(stored, i64::try_from(accepted).unwrap());
    }

    fn prove_snapshot(
        snapshot_id: &str,
        record_id: &str,
        revision_id: &str,
        digest: &str,
        siblings: &[usize],
    ) {
        let connection = limited();
        connection
            .execute_batch(
                "CREATE TABLE knowledge_world_snapshots (
                    snapshot_id TEXT PRIMARY KEY NOT NULL,
                    record_id TEXT NOT NULL,
                    revision_id TEXT NOT NULL,
                    revision_digest TEXT NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL
                );",
            )
            .expect("schema");
        let overflow = "x".repeat(63_999);
        assert!(ensure_world_snapshot_fits(&connection, overflow.len(), siblings).is_err());
        let unguarded = connection.execute(
            "INSERT INTO knowledge_world_snapshots (
                snapshot_id, record_id, revision_id, revision_digest, snapshot_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                snapshot_id,
                record_id,
                revision_id,
                digest,
                overflow,
                i64::MAX
            ],
        );
        assert!(too_big(
            &unguarded.expect_err("unguarded overflow must fail")
        ));

        let accepted = largest_accepted(&connection, siblings);
        let payload = "y".repeat(accepted);
        assert!(ensure_world_snapshot_fits(&connection, payload.len(), siblings).is_ok());
        assert!(ensure_world_snapshot_fits(&connection, payload.len() + 1, siblings).is_err());
        let tx = connection.unchecked_transaction().expect("begin");
        tx.execute(
            "INSERT INTO knowledge_world_snapshots (
                snapshot_id, record_id, revision_id, revision_digest, snapshot_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                snapshot_id,
                record_id,
                revision_id,
                digest,
                payload,
                i64::MAX
            ],
        )
        .expect("accepted payload steps");
        tx.commit().expect("commit");
    }
}
