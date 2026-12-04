use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::{encode, KnowledgeError, KnowledgeResult, RevisionRef};

/// Pair IDs use a literal separator. A colon in either claim ID is escaped
/// because host tokens also admit colon.
pub(super) fn link_pair(left: &str, right: &str) -> String {
    format!("{}:{}", left.replace(':', "%3A"), right.replace(':', "%3A"))
}

pub(super) enum Object<'a> {
    Json(&'a Value),
    Links(Vec<&'a Value>),
    Digest(&'a str),
    Pair(String),
}

impl PartialEq for Object<'_> {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Json(a), Self::Json(b)) => super::same_json(a, b),
            (Self::Links(a), Self::Links(b)) => {
                a.len() == b.len() && a.iter().zip(b).all(|(a, b)| super::same_json(a, b))
            }
            (Self::Digest(a), Self::Digest(b)) => a == b,
            (Self::Pair(a), Self::Pair(b)) => a == b,
            _ => false,
        }
    }
}

impl Object<'_> {
    fn image(&self) -> KnowledgeResult<String> {
        match self {
            Self::Json(value) => Ok(crate::knowledge::canonical::canonical_string(value)),
            Self::Links(items) => encode(items),
            Self::Digest(digest) => Ok((*digest).to_owned()),
            Self::Pair(pair) => encode(pair),
        }
    }
}

#[derive(Default)]
pub(super) struct Objects<'a>(BTreeMap<(&'static str, String), Object<'a>>);

impl<'a> Objects<'a> {
    pub(super) fn contains(&self, kind: &'static str, id: &str) -> bool {
        self.0.contains_key(&(kind, id.to_owned()))
    }

    pub(super) fn json(&mut self, kind: &'static str, id: &str, value: &'a Value) {
        self.insert(kind, id.to_owned(), Object::Json(value));
    }

    pub(super) fn insert(&mut self, kind: &'static str, id: String, object: Object<'a>) {
        self.0.insert((kind, id), object);
    }

    pub(super) fn link(&mut self, ordinal: usize, pair: String, value: &'a Value) {
        // The pair image alone cannot distinguish A,B,A from A,A,B. Keep
        // ordinal membership in the log so replay preserves the exact array.
        self.insert(
            "link_order",
            ordinal.to_string(),
            Object::Pair(pair.clone()),
        );
        let Object::Links(items) = self
            .0
            .entry(("links", pair))
            .or_insert_with(|| Object::Links(Vec::new()))
        else {
            unreachable!("links have array images");
        };
        items.push(value);
    }

    pub(super) fn diff(&self, next: &Self) -> KnowledgeResult<Vec<Change>> {
        let mut delta = Vec::new();
        for (key, after) in &next.0 {
            let before = self.0.get(key);
            if before != Some(after) {
                delta.push(Change {
                    kind: key.0,
                    object_id: key.1.clone(),
                    before_json: before.map(Object::image).transpose()?,
                    after_json: Some(after.image()?),
                });
            }
        }
        for (key, before) in &self.0 {
            if !next.0.contains_key(key) {
                delta.push(Change {
                    kind: key.0,
                    object_id: key.1.clone(),
                    before_json: Some(before.image()?),
                    after_json: None,
                });
            }
        }
        Ok(delta)
    }
}

pub(in crate::knowledge) struct Change {
    pub kind: &'static str,
    pub object_id: String,
    pub before_json: Option<String>,
    pub after_json: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
#[allow(
    dead_code,
    reason = "history readers are wired by the follow-on World lanes"
)]
pub(crate) struct LogEntry {
    pub seq: i64,
    pub before_json: Option<String>,
    pub after_json: Option<String>,
}

pub(in crate::knowledge) fn next_seq(connection: &Connection, world: &str) -> KnowledgeResult<i64> {
    let highest: i64 = connection.query_row(
        "SELECT MAX(COALESCE((SELECT MAX(seq) FROM knowledge_world_revisions WHERE world_record_id = ?1), 0),
                    COALESCE((SELECT MAX(seq) FROM knowledge_world_checkpoints WHERE world_record_id = ?1), 0))",
        [world],
        |row| row.get(0),
    )?;
    highest
        .checked_add(1)
        .ok_or(KnowledgeError::Invalid("world sequence exhausted"))
}

pub(in crate::knowledge) fn insert_revision(
    connection: &Connection,
    world: &str,
    seq: i64,
    revision: &RevisionRef,
    origin: &str,
    digest: &str,
    counts: &str,
) -> KnowledgeResult<()> {
    connection.execute(
        "INSERT INTO knowledge_world_revisions
         (world_record_id, seq, revision_id, revision_digest, content_digest, at_ms, origin, counts_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![world, seq, revision.revision_id, revision.revision_digest, digest, revision.at_ms, origin, counts],
    )?;
    Ok(())
}

pub(in crate::knowledge) fn write(
    connection: &Connection,
    world: &str,
    seq: i64,
    changes: &[Change],
    purge: bool,
) -> KnowledgeResult<()> {
    let mut stmt = connection.prepare_cached(
        "INSERT INTO knowledge_world_row_log (world_record_id, seq, kind, object_id, before_json, after_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    // At an erasure boundary a before image may contain the removed content.
    // The new checkpoint supplies the entire baseline at this sequence.
    if !purge {
        for change in changes {
            stmt.execute(params![
                world,
                seq,
                change.kind,
                change.object_id,
                change.before_json,
                change.after_json
            ])?;
        }
    }
    Ok(())
}

#[allow(
    dead_code,
    reason = "history readers are wired by the follow-on World lanes"
)]
fn entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<LogEntry> {
    Ok(LogEntry {
        seq: row.get(0)?,
        before_json: row.get(1)?,
        after_json: row.get(2)?,
    })
}

#[allow(
    dead_code,
    reason = "history readers are wired by the follow-on World lanes"
)]
pub(crate) fn history(
    connection: &Connection,
    world: &str,
    kind: &str,
    id: &str,
) -> KnowledgeResult<Vec<LogEntry>> {
    let mut stmt = connection.prepare_cached(
        "SELECT seq, before_json, after_json
         FROM knowledge_world_row_log INDEXED BY knowledge_world_row_log_by_object
         WHERE world_record_id = ?1 AND kind = ?2 AND object_id = ?3 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![world, kind, id], entry)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

#[allow(
    dead_code,
    reason = "history readers are wired by the follow-on World lanes"
)]
pub(crate) fn object_at(
    connection: &Connection,
    world: &str,
    kind: &str,
    id: &str,
    seq: i64,
) -> KnowledgeResult<Option<String>> {
    let head: Option<i64> = connection.query_row(
        "SELECT s.seq FROM knowledge_world_tables_state s
         JOIN knowledge_record_heads h ON h.record_id = s.world_record_id AND h.revision_id = s.revision_id
         JOIN knowledge_world_revisions current ON current.world_record_id = s.world_record_id
              AND current.seq = s.seq AND current.revision_id = h.revision_id
         WHERE s.world_record_id = ?1 AND s.projection = ?3 AND ?2 BETWEEN 1 AND s.seq
           AND (SELECT COUNT(*) FROM knowledge_world_revisions
                WHERE world_record_id = ?1 AND seq BETWEEN ?2 AND s.seq) = s.seq - ?2 + 1",
        params![world, seq, super::WORLD_PROJECTION_VERSION],
        |row| row.get(0),
    ).optional()?;
    let Some(head) = head else {
        return Err(KnowledgeError::Invalid("world_revision_expired"));
    };
    let change = connection
        .query_row(
            "SELECT seq, before_json, after_json
         FROM knowledge_world_row_log INDEXED BY knowledge_world_row_log_by_object
         WHERE world_record_id = ?1 AND kind = ?2 AND object_id = ?3 AND seq > ?4 AND seq <= ?5
         ORDER BY seq LIMIT 1",
            params![world, kind, id, seq, head],
            entry,
        )
        .optional()?;
    if let Some(change) = change {
        return Ok(change.before_json);
    }
    current_object(connection, world, kind, id)
}

#[allow(
    dead_code,
    reason = "history readers are wired by the follow-on World lanes"
)]
fn current_object(
    connection: &Connection,
    world: &str,
    kind: &str,
    id: &str,
) -> KnowledgeResult<Option<String>> {
    let query = match kind {
        "node" => "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id = ?1 AND node_id = ?2",
        "claim" => "SELECT body_json FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = ?2",
        "assertion" => "SELECT assertion_json FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = ?2",
        "annotation" => "SELECT body_json FROM knowledge_world_annotations WHERE world_record_id = ?1 AND topic_id = ?2",
        "link_order" => {
            let ordinal = id.parse::<i64>().ok()
                .filter(|ordinal| *ordinal >= 0 && ordinal.to_string() == id)
                .ok_or(KnowledgeError::Invalid("world link ordinal is invalid"))?;
            let pair = connection.query_row(
                "SELECT left_claim_id, right_claim_id FROM knowledge_world_links WHERE world_record_id = ?1 AND ordinal = ?2",
                params![world, ordinal],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            ).optional()?;
            return pair.map(|(left, right)| encode(&link_pair(&left, &right))).transpose();
        }
        "links" | "dependency" => {
            let (left, right) = id.split_once(':').ok_or(KnowledgeError::Invalid("world object id is invalid"))?;
            if kind == "links" {
                let mut stmt = connection.prepare_cached(
                    "SELECT body_json FROM knowledge_world_links INDEXED BY knowledge_world_links_by_left
                     WHERE world_record_id = ?1 AND left_claim_id = ?2 AND right_claim_id = ?3 ORDER BY ordinal",
                )?;
                let rows = stmt.query_map(params![world, left.replace("%3A", ":"), right.replace("%3A", ":")], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                return Ok((!rows.is_empty()).then(|| format!("[{}]", rows.join(","))));
            }
            return Ok(connection.query_row(
                "SELECT revision_digest FROM knowledge_world_dependencies WHERE world_record_id = ?1 AND record_id = ?2 AND role = ?3",
                params![world, left, right],
                |row| row.get(0),
            ).optional()?);
        }
        _ => return Err(KnowledgeError::Invalid("world object kind is invalid")),
    };
    Ok(connection
        .query_row(query, params![world, id], |row| row.get(0))
        .optional()?
        .flatten())
}
