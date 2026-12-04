use rusqlite::{params, Connection, OptionalExtension};

use super::{KnowledgeError, KnowledgeResult, Snapshot};

pub(crate) const PUBLICATIONS: i64 = 200;
const AGE_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

#[derive(Clone, Copy)]
pub(crate) enum Reason {
    First,
    Periodic,
    #[allow(
        dead_code,
        reason = "the restore command is implemented in the next lane"
    )]
    BeforeRestore {
        target_seq: i64,
    },
    AfterReset,
}

impl Reason {
    fn tag(self) -> &'static str {
        match self {
            Self::First => "first",
            Self::Periodic => "periodic",
            Self::BeforeRestore { .. } => "before_restore",
            Self::AfterReset => "after_reset",
        }
    }
}

pub(in crate::knowledge) fn due(
    connection: &Connection,
    world: &str,
    seq: i64,
    at_ms: i64,
) -> KnowledgeResult<Option<Reason>> {
    let latest: Option<(i64, i64)> = connection
        .query_row(
            "SELECT seq, taken_at_ms FROM knowledge_world_checkpoints
         WHERE world_record_id = ?1 ORDER BY seq DESC LIMIT 1",
            [world],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(match latest {
        None => Some(Reason::First),
        Some((previous, taken))
            if seq.saturating_sub(previous) >= PUBLICATIONS
                || at_ms.saturating_sub(taken) >= AGE_MS =>
        {
            Some(Reason::Periodic)
        }
        _ => None,
    })
}

pub(crate) fn take(
    connection: &Connection,
    world: &str,
    seq: i64,
    counts: &str,
    snapshot: &Snapshot<'_>,
    reason: Reason,
    taken_at_ms: i64,
) -> KnowledgeResult<()> {
    if let Reason::BeforeRestore { target_seq } = reason {
        let target_exists = target_seq == seq || connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_world_checkpoints WHERE world_record_id = ?1 AND seq = ?2)",
            params![world, target_seq],
            |row| row.get::<_, bool>(0),
        )?;
        if !target_exists {
            return Err(KnowledgeError::NotFound);
        }
    }
    connection.execute(
        "INSERT OR REPLACE INTO knowledge_world_checkpoints (
            world_record_id, seq, revision_id, revision_digest, taken_at_ms, reason,
            counts_json, dependency_json, snapshot_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            world,
            seq,
            snapshot.revision.revision_id,
            snapshot.revision.revision_digest,
            taken_at_ms,
            reason.tag(),
            counts,
            snapshot.dependency_json,
            snapshot.snapshot_json
        ],
    )?;
    if let Reason::BeforeRestore { target_seq } = reason {
        connection.execute(
            "DELETE FROM knowledge_world_checkpoints WHERE world_record_id = ?1
             AND seq NOT IN (?2, ?3)",
            params![world, seq, target_seq],
        )?;
    } else {
        connection.execute(
            "DELETE FROM knowledge_world_checkpoints WHERE world_record_id = ?1 AND seq IN (
               SELECT seq FROM knowledge_world_checkpoints WHERE world_record_id = ?1
               ORDER BY seq DESC LIMIT -1 OFFSET 2
             )",
            [world],
        )?;
    }
    let oldest: i64 = connection.query_row(
        "SELECT MIN(seq) FROM knowledge_world_checkpoints WHERE world_record_id = ?1",
        [world],
        |row| row.get(0),
    )?;
    prune_log(connection, world, oldest)
}

pub(in crate::knowledge) fn prune_log(
    connection: &Connection,
    world: &str,
    oldest: i64,
) -> KnowledgeResult<()> {
    for table in ["knowledge_world_row_log", "knowledge_world_revisions"] {
        connection
            .prepare_cached(&format!(
                "DELETE FROM {table} WHERE world_record_id = ?1 AND seq < ?2"
            ))?
            .execute(params![world, oldest])?;
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) struct Export {
    #[allow(dead_code, reason = "read by the follow-on restore command")]
    pub revision_id: String,
    #[allow(dead_code, reason = "read by the follow-on restore command")]
    pub revision_digest: String,
    pub dependency_json: String,
    pub snapshot_json: String,
}

pub(crate) fn export_body(
    connection: &Connection,
    world: &str,
    seq: i64,
) -> KnowledgeResult<Export> {
    connection.query_row(
        "SELECT revision_id, revision_digest, dependency_json, snapshot_json FROM knowledge_world_checkpoints
         WHERE world_record_id = ?1 AND seq = ?2",
        params![world, seq],
        |row| Ok(Export {
            revision_id: row.get(0)?, revision_digest: row.get(1)?,
            dependency_json: row.get(2)?, snapshot_json: row.get(3)?,
        }),
    ).optional()?.ok_or(KnowledgeError::NotFound)
}
