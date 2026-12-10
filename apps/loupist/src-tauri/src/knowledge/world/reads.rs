//! Reads of a World's head from the Knowledge 14 tables.
//!
//! The snapshot stays the store. A reader asks [`mirrors`] whether the tables
//! are stamped at the revision it reads and that revision is the head; only
//! then does it read rows, and otherwise it parses the snapshot as before. Each
//! row's `body_json` is the snapshot's own object, so both paths parse the same
//! node and claim. Rows come in id order, which is the order a sealed snapshot
//! holds them in.

use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};

use super::super::canonical::from_json;
use super::super::error::KnowledgeResult;
use super::super::model::{GraphClaim, GraphNode};

/// The readers that may read the tables. The equivalence oracle has a row
/// for each.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Reader {
    /// The claim states a Lens page read checks its sections against.
    LensPage,
    /// The claim and node lookups of the change feed and filing comparison.
    ChangeFeed,
    /// The neighbourhood of `knowledge_world_query` around a centre node.
    CentreNode,
    /// Bounded search, browse, and single-claim reads of `knowledge_world_query`.
    WorldQuery,
    /// The nodes and claims the knowledge map counts.
    Map,
    /// The claims a World search hit is hydrated with.
    SearchHits,
}

/// Whether `reader` of `revision_id` of the World `record_id` may read the
/// tables: the revision is the head and the tables are stamped at it.
pub(crate) fn mirrors(
    tx: &Connection,
    reader: Reader,
    record_id: &str,
    revision_id: &str,
) -> KnowledgeResult<bool> {
    let mirrored = stamped_head(tx, record_id, revision_id)?;
    test_switch::record(record_id, reader, mirrored);
    Ok(mirrored)
}

pub(crate) fn stamped_head(
    tx: &Connection,
    record_id: &str,
    revision_id: &str,
) -> KnowledgeResult<bool> {
    if test_switch::snapshot_forced(record_id) {
        return Ok(false);
    }
    let stamped: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT state.revision_id, head.revision_id
             FROM knowledge_world_tables_state state
             LEFT JOIN knowledge_record_heads head ON head.record_id = state.world_record_id
             WHERE state.world_record_id = ?1",
            [record_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(stamped
        .is_some_and(|(stamp, head)| stamp == revision_id && head.as_deref() == Some(revision_id)))
}

/// The head World of `loupist_id` when the tables mirror it: its record and
/// head revision.
pub(crate) fn mirrored_head(
    tx: &Connection,
    reader: Reader,
    loupist_id: &str,
) -> KnowledgeResult<Option<(String, String)>> {
    let head: Option<(String, String)> = tx
        .query_row(
            "SELECT record.record_id, head.revision_id FROM knowledge_records record
             JOIN knowledge_record_heads head ON head.record_id = record.record_id
             WHERE record.owner_loupist_id = ?1 AND record.kind = 'world'
             ORDER BY record.record_id LIMIT 1",
            [loupist_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match head {
        Some((record, revision)) if mirrors(tx, reader, &record, &revision)? => {
            Ok(Some((record, revision)))
        }
        _ => Ok(None),
    }
}

fn bodies<T: serde::de::DeserializeOwned>(
    tx: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> KnowledgeResult<Vec<T>> {
    let mut statement = tx.prepare_cached(sql)?;
    let rows = statement.query_map(params, |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(from_json(&row?)?);
    }
    Ok(out)
}

/// Every node of the World, in id order.
pub(crate) fn nodes(tx: &Connection, record_id: &str) -> KnowledgeResult<Vec<GraphNode>> {
    let mut nodes = bodies(
        tx,
        "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id = ?1 ORDER BY node_id",
        [record_id],
    )?;
    crate::knowledge::world_entity_corrections::authenticate_world(tx, record_id, &mut nodes)?;
    Ok(nodes)
}

/// Every claim of the World, in id order.
pub(crate) fn claims(tx: &Connection, record_id: &str) -> KnowledgeResult<Vec<GraphClaim>> {
    bodies(
        tx,
        "SELECT body_json FROM knowledge_world_claims WHERE world_record_id = ?1 ORDER BY claim_id",
        [record_id],
    )
}

/// The claims among `ids` that the World holds, by id.
pub(crate) fn claims_by_id<'a>(
    tx: &Connection,
    record_id: &str,
    ids: impl IntoIterator<Item = &'a str>,
) -> KnowledgeResult<BTreeMap<String, GraphClaim>> {
    let mut out = BTreeMap::new();
    for id in ids {
        if out.contains_key(id) {
            continue;
        }
        let found = bodies::<GraphClaim>(
            tx,
            "SELECT body_json FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = ?2",
            params![record_id, id],
        )?;
        if let Some(claim) = found.into_iter().next() {
            out.insert(claim.id.clone(), claim);
        }
    }
    Ok(out)
}

/// The nodes among `ids` that the World holds, by id.
pub(crate) fn nodes_by_id<'a>(
    tx: &Connection,
    record_id: &str,
    ids: impl IntoIterator<Item = &'a str>,
) -> KnowledgeResult<BTreeMap<String, GraphNode>> {
    let mut out = BTreeMap::new();
    for id in ids {
        if out.contains_key(id) {
            continue;
        }
        let found = bodies::<GraphNode>(
            tx,
            "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id = ?1 AND node_id = ?2",
            params![record_id, id],
        )?;
        if let Some(node) = found.into_iter().next() {
            out.insert(node.id.clone(), node);
        }
    }
    Ok(out)
}

// Deduplicate claim IDs before fetching bodies because a node can fill more
// than one role in a claim. Keep the indexed endpoint match on the outer side.
pub(crate) const CLAIMS_TOUCHING_SQL: &str = "SELECT claim.body_json
     FROM (
         SELECT DISTINCT claim_id
         FROM knowledge_world_claim_endpoints INDEXED BY knowledge_world_claim_endpoints_by_node
         WHERE world_record_id = ?1 AND node_id = ?2
     ) endpoint
     CROSS JOIN knowledge_world_claims claim
     WHERE claim.world_record_id = ?1 AND claim.claim_id = endpoint.claim_id
     ORDER BY claim.claim_id";

/// The claims with an endpoint at `node_id`, in id order.
pub(crate) fn claims_touching(
    tx: &Connection,
    record_id: &str,
    node_id: &str,
) -> KnowledgeResult<Vec<GraphClaim>> {
    bodies(tx, CLAIMS_TOUCHING_SQL, params![record_id, node_id])
}

/// How many nodes and claims the World holds.
pub(crate) fn counts(tx: &Connection, record_id: &str) -> KnowledgeResult<(usize, usize)> {
    let count = |table: &str| -> KnowledgeResult<usize> {
        let count: i64 = tx.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE world_record_id = ?1"),
            [record_id],
            |row| row.get(0),
        )?;
        Ok(usize::try_from(count).unwrap_or(0))
    };
    Ok((
        count("knowledge_world_nodes")?,
        count("knowledge_world_claims")?,
    ))
}

/// The test switch of the equivalence oracle: a test can force the snapshot
/// path for one World and list the decisions its readers took. It is keyed by
/// the World's record, not the thread, since some readers run on a blocking
/// pool.
#[cfg(test)]
pub(crate) mod test_switch {
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::Mutex;

    use super::Reader;

    static FORCED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    static DECISIONS: Mutex<BTreeMap<String, Vec<(Reader, bool)>>> = Mutex::new(BTreeMap::new());

    pub(crate) fn snapshot_forced(record_id: &str) -> bool {
        FORCED.lock().unwrap().contains(record_id)
    }

    pub(crate) fn record(record_id: &str, reader: Reader, mirrored: bool) {
        if let Some(decisions) = DECISIONS.lock().unwrap().get_mut(record_id) {
            decisions.push((reader, mirrored));
        }
    }

    /// Runs `read` with the World `record_id` on the snapshot path whatever
    /// its stamp says.
    pub(crate) fn on_snapshot<R>(record_id: &str, read: impl FnOnce() -> R) -> R {
        FORCED.lock().unwrap().insert(record_id.to_owned());
        let out = read();
        FORCED.lock().unwrap().remove(record_id);
        out
    }

    /// Runs `read` and returns each decision a reader of the World
    /// `record_id` took in it: whether that reader read the tables.
    pub(crate) fn decisions<R>(
        record_id: &str,
        read: impl FnOnce() -> R,
    ) -> (R, Vec<(Reader, bool)>) {
        DECISIONS
            .lock()
            .unwrap()
            .insert(record_id.to_owned(), Vec::new());
        let out = read();
        let taken = DECISIONS
            .lock()
            .unwrap()
            .remove(record_id)
            .unwrap_or_default();
        (out, taken)
    }
}

#[cfg(not(test))]
pub(crate) mod test_switch {
    pub(crate) fn snapshot_forced(_: &str) -> bool {
        false
    }

    pub(super) fn record(_: &str, _: super::Reader, _: bool) {}
}
