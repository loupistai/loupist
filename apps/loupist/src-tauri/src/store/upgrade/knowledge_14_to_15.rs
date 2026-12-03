//! Frozen Knowledge 14 → 15 step for the snapshot-backed World store.

use rusqlite::{params, Transaction};

use super::{StoreError, StoreResult};
use crate::knowledge::KnowledgeError;

mod project;

const DDL: &str = r#"
-- P2-S1: what the five tables lacked
ALTER TABLE knowledge_world_claims ADD COLUMN assertion_json TEXT;        -- temporal.assertions[claim_id], canonical
CREATE TABLE knowledge_world_annotations (
    world_record_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    body_json TEXT NOT NULL,                                               -- the TopicAnnotation, canonical
    PRIMARY KEY (world_record_id, topic_id)
) STRICT;
CREATE TABLE knowledge_world_links (
    world_record_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,                                              -- position in temporal.links
    left_claim_id TEXT NOT NULL,
    right_claim_id TEXT NOT NULL,
    body_json TEXT NOT NULL,                                               -- the AssertionLink, canonical
    PRIMARY KEY (world_record_id, ordinal)
) STRICT;
CREATE INDEX knowledge_world_links_by_left ON knowledge_world_links (world_record_id, left_claim_id);
CREATE INDEX knowledge_world_links_by_right ON knowledge_world_links (world_record_id, right_claim_id);
CREATE TABLE knowledge_world_witnesses (                                   -- every cited span that is not a claim's evidence
    world_record_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL,                                              -- 'claim_end' | 'assertion' | 'link' | 'annotation'
    owner_id TEXT NOT NULL,                                                -- claim id, link ordinal as text, or topic id
    span_id TEXT NOT NULL,
    PRIMARY KEY (world_record_id, owner_kind, owner_id, span_id)
) STRICT;
CREATE INDEX knowledge_world_witnesses_by_span ON knowledge_world_witnesses (world_record_id, span_id);
CREATE TABLE knowledge_world_dependencies (
    world_record_id TEXT NOT NULL,
    record_id TEXT NOT NULL,
    role TEXT NOT NULL,                                                    -- DependencyRole::as_str
    revision_digest TEXT NOT NULL,
    PRIMARY KEY (world_record_id, record_id, role)
) STRICT;

-- P2-S2: the state row says which store a World is on, and where its head is
ALTER TABLE knowledge_world_tables_state ADD COLUMN store TEXT NOT NULL DEFAULT 'snapshot';   -- 'snapshot' | 'tables'
ALTER TABLE knowledge_world_tables_state ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE knowledge_world_tables_state ADD COLUMN content_digest TEXT;
ALTER TABLE knowledge_world_tables_state ADD COLUMN projection INTEGER NOT NULL DEFAULT 1;   -- 1 = phase 1 tables only, 2 = complete

-- P2-S3: history
CREATE TABLE knowledge_world_revisions (                                   -- one row per publication
    world_record_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    revision_id TEXT NOT NULL,
    revision_digest TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
    origin TEXT NOT NULL,                                                  -- fixed tag, 3.5
    counts_json TEXT NOT NULL,
    PRIMARY KEY (world_record_id, seq)
) STRICT;
CREATE UNIQUE INDEX knowledge_world_revisions_by_id ON knowledge_world_revisions (revision_id);
CREATE TABLE knowledge_world_row_log (                                     -- both images of every object a publication changed
    world_record_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,                                                    -- 'node' | 'claim' | 'assertion' | 'annotation' | 'links' | 'link_order' | 'dependency'
    object_id TEXT NOT NULL,                                               -- links: endpoint pair; link_order: decimal ordinal
    -- A link_order image is a JSON string containing the endpoint pair at that ordinal.
    before_json TEXT,                                                      -- NULL: did not exist
    after_json TEXT,                                                       -- NULL: removed
    PRIMARY KEY (world_record_id, seq, kind, object_id)
) STRICT;
CREATE INDEX knowledge_world_row_log_by_object ON knowledge_world_row_log (world_record_id, kind, object_id, seq);
CREATE TABLE knowledge_world_checkpoints (
    world_record_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    revision_id TEXT NOT NULL,
    revision_digest TEXT NOT NULL,
    taken_at_ms INTEGER NOT NULL CHECK (taken_at_ms >= 0),
    reason TEXT NOT NULL,                                                  -- 'first' | 'periodic' | 'conversion' | 'before_restore' | 'after_reset'
    counts_json TEXT NOT NULL,
    dependency_json TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,                                           -- the original head snapshot text
    PRIMARY KEY (world_record_id, seq)
) STRICT;

-- P2-S4: the record a merge is undone from (section 7.1)
CREATE TABLE knowledge_world_identity_log (
    world_record_id TEXT NOT NULL,
    decision_id TEXT NOT NULL,                                             -- mint_id("idd")
    seq INTEGER NOT NULL,                                                  -- the publication that applied it
    at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
    origin TEXT NOT NULL,                                                  -- 'resolver' | 'same_chunk' | 'repair' | 'user'
    kind TEXT NOT NULL,                                                    -- 'resolved' (a mention joined a node) | 'merged' (two stored nodes joined)
    survivor_node_id TEXT NOT NULL,
    absorbed_node_id TEXT,                                                 -- NULL for 'resolved'
    absorbed_json TEXT,                                                    -- the absorbed GraphNode, or the mention {name, kind, aliases}; NULL once purged (3.5)
    survivor_before_json TEXT,                                             -- 'merged' only: the survivor's GraphNode before the decision
    episode_id TEXT,                                                       -- the episode that made a pipeline decision
    added_aliases_json TEXT,                                               -- the spellings the decision added to the survivor; NULL once purged
    undone_seq INTEGER,                                                    -- the publication that split it, if any
    undone_at_ms INTEGER,
    PRIMARY KEY (world_record_id, decision_id)
) STRICT;
CREATE INDEX knowledge_world_identity_log_by_survivor ON knowledge_world_identity_log (world_record_id, survivor_node_id, seq);
CREATE TABLE knowledge_world_identity_claims (                             -- the endpoints the decision pointed at the survivor
    world_record_id TEXT NOT NULL,
    decision_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    role TEXT NOT NULL,
    dropped_json TEXT,                                                     -- the claim, when the decision removed it (both ends became one node)
    PRIMARY KEY (world_record_id, decision_id, claim_id, role)
) STRICT;
"#;

pub(super) fn upgrade(tx: &Transaction<'_>) -> StoreResult<()> {
    tx.execute_batch(DDL)?;
    // A savepoint rollback can abort SQLite's active statements.
    let worlds = {
        let mut heads = tx.prepare(
            "SELECT record.record_id, head.revision_id
             FROM knowledge_records record
             JOIN knowledge_record_heads head ON head.record_id = record.record_id
             WHERE record.kind = 'world'
             ORDER BY record.record_id",
        )?;
        let rows = heads.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut checkpoint = tx.prepare(
        "INSERT INTO knowledge_world_checkpoints (
             world_record_id, seq, revision_id, revision_digest, taken_at_ms,
             reason, counts_json, dependency_json, snapshot_json
         )
         SELECT s.record_id, 1, r.revision_id, r.revision_digest, ?3, 'first',
                COALESCE(state.counts_json, '{}'), r.dependency_json, s.snapshot_json
         FROM knowledge_world_snapshots s
         JOIN knowledge_record_revisions r
           ON r.record_id = s.record_id AND r.revision_id = s.revision_id
         LEFT JOIN knowledge_world_tables_state state
           ON state.world_record_id = s.record_id AND state.revision_id = s.revision_id
         WHERE s.record_id = ?1 AND s.revision_id = ?2",
    )?;
    let taken_at_ms = chrono::Utc::now().timestamp_millis().max(0);
    let mut unbuilt = 0usize;
    for (world, head) in worlds {
        let was_autocommit = tx.is_autocommit();
        tx.execute_batch("SAVEPOINT knowledge_15_world")?;
        let result = (|| {
            checkpoint.execute(params![world, head, taken_at_ms])?;
            project::complete(tx, &world, &head)?;
            tx.execute_batch("RELEASE knowledge_15_world")?;
            Ok::<_, KnowledgeError>(())
        })();
        if let Err(error) = result {
            if !was_autocommit && tx.is_autocommit() {
                return Err(match error {
                    KnowledgeError::Sqlite(error) => StoreError::Sqlite(error),
                    other => StoreError::Upgrade(other.to_string()),
                });
            }
            tx.execute_batch("ROLLBACK TO knowledge_15_world; RELEASE knowledge_15_world")?;
            // Copy unreadable or divergent snapshots byte for byte. A head
            // without a snapshot supplies no checkpoint.
            checkpoint.execute(params![world, head, taken_at_ms])?;
            unbuilt += 1;
        }
    }
    if unbuilt > 0 {
        eprintln!(
            "Loupist left {unbuilt} World projections incomplete during the Knowledge 15 upgrade"
        );
    }
    Ok(())
}
