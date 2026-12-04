//! Additional World storage schema in Knowledge 15.

pub(crate) const DDL: &str = r#"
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

/// Owner erasure removes these rows before removing their World records.
pub(crate) const TABLES: &[&str] = &[
    "knowledge_world_annotations",
    "knowledge_world_links",
    "knowledge_world_witnesses",
    "knowledge_world_dependencies",
    "knowledge_world_revisions",
    "knowledge_world_row_log",
    "knowledge_world_checkpoints",
    "knowledge_world_identity_log",
    "knowledge_world_identity_claims",
];
