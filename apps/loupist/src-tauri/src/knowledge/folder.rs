//! Validate a copied Loupist folder before registering it for execution.
use super::{
    canonical::{digest_bytes, from_json, revision_digest},
    error::{KnowledgeError, KnowledgeResult},
    model::{validate_digest, EvidenceRevision, RecordKind, MAX_BLOB_BYTES},
    schema,
};
use crate::{
    fs::artifact_trust::{read_private_regular_file_bounded, ArtifactTrustError},
    store::{Standing, STORE_APPLICATION_ID, STORE_BASELINE_VERSION, STORE_SCHEMA_VERSION},
};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::path::Path;
pub(crate) fn validate_folder(directory: &Path) -> KnowledgeResult<()> {
    let database = directory.join("loupist.sqlite3");
    // Admission is read-only: a damaged or incomplete research folder must
    // never acquire an empty database as a side effect of validation.
    let metadata = std::fs::symlink_metadata(&database)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(KnowledgeError::Invalid(
            "Loupist folder database is not a regular file",
        ));
    }
    #[cfg(windows)]
    let _database_guard = crate::fs::windows::reopen_regular_no_reparse_for_identity(&database)?;
    let connection = Connection::open_with_flags(
        &database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    validate_folder_connection(&connection, directory)
}

fn validate_folder_connection(connection: &Connection, directory: &Path) -> KnowledgeResult<()> {
    let upgraded = admit_folder_schema(connection)?;
    validate_folder_rows(upgraded.as_ref().unwrap_or(connection), directory, false)
}

/// Check the versioned schema on the caller's snapshot. A legacy folder
/// needs one dry-run upgrade, with its writes isolated to the copy.
pub(crate) fn admit_folder_schema(connection: &Connection) -> KnowledgeResult<Option<Connection>> {
    let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let application_id: i64 =
        connection.query_row("PRAGMA application_id", [], |row| row.get(0))?;
    // The same typed states as opening the store: pre-ladder development formats
    // (with or without the application id) and newer Loupist data are refused.
    if (1..STORE_BASELINE_VERSION).contains(&version) {
        return Err(KnowledgeError::EarlierVersion);
    }
    if version > STORE_SCHEMA_VERSION && application_id == STORE_APPLICATION_ID {
        return Err(KnowledgeError::NewerVersion);
    }
    if version < STORE_BASELINE_VERSION || application_id != STORE_APPLICATION_ID {
        return Err(KnowledgeError::Invalid(
            "Loupist folder schema is unsupported",
        ));
    }
    let unsupported = |_| KnowledgeError::Invalid("Loupist folder schema is unsupported");
    let upgraded = match crate::store::schema_standing(connection).map_err(unsupported)? {
        Standing::Current => None,
        Standing::Earlier => return Err(KnowledgeError::EarlierVersion),
        Standing::Newer => return Err(KnowledgeError::NewerVersion),
        // Admission stays read-only: it validates an upgraded in-memory copy;
        // registration then upgrades the folder itself, after a backup.
        Standing::Upgradable => Some(
            crate::store::upgraded_copy(connection)
                .map_err(|_| KnowledgeError::Invalid("Loupist folder could not be upgraded"))?,
        ),
    };
    let current = upgraded.as_ref().unwrap_or(connection);
    let tables = folder_tables(current)?;
    match schema::inspect_knowledge(current, &tables)? {
        schema::SchemaState::Current => {}
        _ => {
            return Err(KnowledgeError::Invalid(
                "Loupist folder schema is unsupported",
            ))
        }
    }
    Ok(upgraded)
}

/// Validate the final folder state, including writes from any saved trigger,
/// inside the same transaction as the identity change.
#[cfg(unix)]
pub(crate) fn validate_remounted_folder(
    transaction: &rusqlite::Transaction<'_>,
    directory: &Path,
) -> KnowledgeResult<()> {
    validate_folder_rows(transaction, directory, true)
}

fn validate_folder_rows(
    connection: &Connection,
    directory: &Path,
    remount: bool,
) -> KnowledgeResult<()> {
    #[cfg(all(test, unix))]
    VALIDATION_COUNT.with(|count| count.set(count.get() + 1));
    let profiles = {
        let mut statement = connection
            .prepare("SELECT id, workspace_root, updated_at_ms, data_json FROM loupist_profiles")?;
        let rows = statement
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if profiles.len() != 1 {
        return Err(KnowledgeError::Invalid(
            "a Loupist folder must contain exactly one Loupist",
        ));
    }
    let (loupist_id, root, updated, data) = &profiles[0];
    let profile: crate::domain::LoupistProfile = serde_json::from_str(data)?;
    profile
        .validate()
        .map_err(|_| KnowledgeError::Invalid("Loupist profile is invalid"))?;
    if &profile.id != loupist_id
        || &profile.workspace_root != root
        || &profile.updated_at_ms != updated
    {
        return Err(KnowledgeError::Invalid(
            "Loupist profile metadata is inconsistent",
        ));
    }
    if remount {
        // Check ownership even for derived text. Any effects of clearing the
        // cache must precede validation of the rest of the snapshot.
        super::world_extract::discard_text_index(connection, |table| {
            validate_table_owner(connection, table, loupist_id)
        })?;
    }
    // Knowledge's private records intentionally lack profile foreign keys;
    // enforce single-Loupist ownership when admitting a portable folder.
    for table in folder_tables(connection)? {
        validate_table_owner(connection, &table, loupist_id)?;
    }
    super::graph_jobs::validate_saved_settings(connection)?;
    crate::scheduled_tasks::store::validate_saved_tasks(connection)
        .map_err(|_| KnowledgeError::Invalid("saved scheduled tasks are invalid"))?;
    let integrity: String =
        connection.query_row("PRAGMA main.integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(KnowledgeError::Invalid(
            "Loupist folder database is corrupt",
        ));
    }
    if connection
        .prepare("PRAGMA main.foreign_key_check")?
        .query([])?
        .next()?
        .is_some()
    {
        return Err(KnowledgeError::Invalid(
            "Loupist folder contains broken references",
        ));
    }
    let mut revisions = connection.prepare(
        "SELECT m.kind, r.revision_digest, r.payload_json, r.dependency_json
         FROM knowledge_record_revisions r
         JOIN knowledge_records m ON m.record_id = r.record_id AND m.kind <> 'world'",
    )?;
    let mut rows = revisions.query([])?;
    while let Some(row) = rows.next()? {
        let kind = RecordKind::parse(&row.get::<_, String>(0)?)?;
        let stored_digest: String = row.get(1)?;
        let payload: Value = from_json(&row.get::<_, String>(2)?)?;
        let dependencies: Vec<EvidenceRevision> = from_json(&row.get::<_, String>(3)?)?;
        if revision_digest(kind, &payload, &dependencies)? != stored_digest {
            return Err(KnowledgeError::DigestMismatch);
        }
    }
    super::world_store::validate_revision_digests(connection)?;
    let mut notes =
        connection.prepare("SELECT body_json, record_digest FROM knowledge_research_records")?;
    let mut rows = notes.query([])?;
    while let Some(row) = rows.next()? {
        let value: Value = from_json(&row.get::<_, String>(0)?)?;
        if super::canonical::digest_json(&value)? != row.get::<_, String>(1)? {
            return Err(KnowledgeError::DigestMismatch);
        }
    }
    let mut statement =
        connection.prepare("SELECT digest, byte_length FROM knowledge_blobs ORDER BY digest")?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (digest, length) in rows {
        read_retained_snapshot_blob(directory, &digest, length)?;
    }
    Ok(())
}

fn validate_table_owner(
    connection: &Connection,
    table: &str,
    loupist_id: &str,
) -> KnowledgeResult<()> {
    let quoted = format!("\"{}\"", table.replace('"', "\"\""));
    let mut columns = connection.prepare(&format!("PRAGMA main.table_info({quoted})"))?;
    let names = columns
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    for owner in ["loupist_id", "owner_loupist_id"] {
        if names.iter().any(|name| name == owner) {
            let foreign: bool = connection.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM main.{quoted} WHERE {owner}<>?1)"),
                [loupist_id],
                |r| r.get(0),
            )?;
            if foreign {
                return Err(KnowledgeError::Invalid(
                    "Loupist folder contains another Loupist's records",
                ));
            }
        }
    }
    Ok(())
}

fn folder_tables(connection: &Connection) -> KnowledgeResult<Vec<String>> {
    let tables = {
        let mut statement = connection.prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )?;
        let names = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        names
    };
    // Validation helpers use ordinary table names. With a catalog attached,
    // missing folder tables must not fall through to that catalog's tables.
    for required in [
        "loupist_profiles",
        "app_settings",
        "chat_sessions",
        "scheduled_tasks",
        "scheduled_task_runs",
        "scripts",
    ] {
        if !tables.iter().any(|table| table == required) {
            return Err(KnowledgeError::Invalid(
                "Loupist folder schema is incomplete",
            ));
        }
    }
    Ok(tables)
}

fn read_retained_snapshot_blob(
    directory: &Path,
    digest: &str,
    length: i64,
) -> KnowledgeResult<Vec<u8>> {
    validate_digest(digest)?;
    if length < 0 || length > MAX_BLOB_BYTES as i64 {
        return Err(KnowledgeError::Invalid("blob is too large"));
    }
    let path = directory
        .join("knowledge-blobs")
        .join("sha256")
        .join(&digest[..2])
        .join(digest);
    let bytes = read_snapshot_blob(&path)?;
    if bytes.len() as i64 != length || digest_bytes(&bytes) != digest {
        return Err(KnowledgeError::DigestMismatch);
    }
    Ok(bytes)
}

fn read_snapshot_blob(path: &Path) -> KnowledgeResult<Vec<u8>> {
    match read_private_regular_file_bounded(path, MAX_BLOB_BYTES as u64) {
        Ok(bytes) => Ok(bytes),
        Err(ArtifactTrustError::Oversized) => Err(KnowledgeError::Invalid("blob is too large")),
        Err(ArtifactTrustError::Untrusted) => {
            Err(KnowledgeError::Invalid("blob path is untrusted"))
        }
        Err(ArtifactTrustError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            Err(KnowledgeError::MissingBytes)
        }
        Err(error) => Err(error.into()),
    }
}

#[cfg(all(test, unix))]
thread_local! {
    static VALIDATION_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(all(test, unix))]
pub(crate) fn count_folder_validations<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let before = VALIDATION_COUNT.with(std::cell::Cell::get);
    let result = work();
    (result, VALIDATION_COUNT.with(std::cell::Cell::get) - before)
}
