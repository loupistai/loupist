//! Frozen Knowledge 13 → 14 schema and v1 projection.
//!
//! Keep the JSON contract, row representation and SQL here readable by every
//! future migration. Live publication can reuse v1 until its shape changes.
use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Deserialize;
use serde_json::{Map, Value};

use super::{StoreError, StoreResult};
use crate::knowledge::{KnowledgeError, KnowledgeResult};
use format::{GraphClaim, GraphNode};

mod delta;
pub(crate) use delta::apply;
#[cfg(test)]
pub(crate) use delta::timed_apply;

pub(crate) const DDL: &str = r#"
CREATE TABLE knowledge_world_nodes (
    world_record_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    loupist_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    body_json TEXT NOT NULL,
    PRIMARY KEY (world_record_id, node_id)
) STRICT;
CREATE TABLE knowledge_world_claims (
    world_record_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    loupist_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    status TEXT NOT NULL,
    valid_at TEXT,
    invalid_at TEXT,
    publication_time TEXT,
    recorded_at_ms INTEGER,
    body_json TEXT NOT NULL,
    PRIMARY KEY (world_record_id, claim_id)
) STRICT;
CREATE TABLE knowledge_world_claim_endpoints (
    world_record_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    role TEXT NOT NULL,
    PRIMARY KEY (world_record_id, claim_id, node_id, role)
) STRICT;
CREATE INDEX knowledge_world_claim_endpoints_by_node
    ON knowledge_world_claim_endpoints (world_record_id, node_id, claim_id);
CREATE TABLE knowledge_world_claim_evidence (
    world_record_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    span_id TEXT NOT NULL,
    source_record_id TEXT,
    publication_time TEXT,
    PRIMARY KEY (world_record_id, claim_id, span_id)
) STRICT;
CREATE INDEX knowledge_world_claim_evidence_by_source
    ON knowledge_world_claim_evidence (world_record_id, source_record_id);
CREATE INDEX knowledge_world_claim_evidence_by_span
    ON knowledge_world_claim_evidence (world_record_id, span_id);
CREATE TABLE knowledge_world_tables_state (
    world_record_id TEXT PRIMARY KEY NOT NULL,
    revision_id TEXT NOT NULL,
    built_at_ms INTEGER NOT NULL CHECK (built_at_ms >= 0),
    counts_json TEXT NOT NULL
) STRICT;
"#;

/// Every table of the projection, children before the stamp.
pub(crate) const TABLES: [&str; 5] = [
    "knowledge_world_claim_evidence",
    "knowledge_world_claim_endpoints",
    "knowledge_world_claims",
    "knowledge_world_nodes",
    "knowledge_world_tables_state",
];

#[allow(dead_code)]
mod format {
    use serde::Deserialize;
    use serde_json::Value;
    use std::collections::{BTreeMap, BTreeSet};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct WorldEnvelope {
        nodes: serde::de::IgnoredAny,
        claims: serde::de::IgnoredAny,
        annotations: Vec<TopicAnnotation>,
        #[serde(default)]
        relation_vocabulary: Vec<RelationCount>,
        #[serde(default)]
        temporal: WorldTemporal,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct TopicAnnotation {
        topic_id: String,
        markdown: String,
        source_span_ids: Vec<String>,
    }

    #[derive(Default, Deserialize)]
    #[serde(default, rename_all = "camelCase", deny_unknown_fields)]
    struct WorldTemporal {
        links: Vec<AssertionLink>,
        assertions: BTreeMap<String, AssertionSources>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct AssertionLink {
        left: String,
        right: String,
        same_assertion: bool,

        #[serde(default)]
        selected_by: Option<AssertionWitness>,

        #[serde(default)]
        same_assertion_by: Option<AssertionWitness>,

        #[serde(default)]
        reaffirmed_by: Vec<AssertionWitness>,
    }

    #[derive(Default, Deserialize)]
    #[serde(default, rename_all = "camelCase", deny_unknown_fields)]
    struct AssertionSources {
        uncertain: BTreeMap<String, Vec<AssertionWitness>>,

        recording_recovered: bool,

        reading_identity: Option<ReadingIdentity>,
        source_ids: BTreeSet<String>,
        witness: Option<AssertionWitness>,
        stated: Option<StatedEnd>,

        days: Vec<Time>,

        reopened: Option<Reopened>,

        lapsed: Vec<Lapse>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ReadingIdentity {
        original: [u8; 32],
        current: [u8; 32],
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Reopened {
        at: Time,
        by_span: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Lapse {
        from: Time,
        to: Time,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct AssertionWitness {
        span: String,
        publication: Option<Time>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct StatedEnd {
        time: Time,
        witness: AssertionWitness,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RelationCount {
        relation: String,
        claims: u32,
        #[serde(default)]
        last_recorded_at_ms: Option<i64>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct GraphNode {
        pub id: String,
        pub name: String,
        aliases: Vec<String>,
        description: String,
        pub kind: String,
        source_role: String,
        properties: BTreeMap<String, Value>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct GraphClaim {
        pub id: String,
        proposition: String,
        attribution: String,
        pub relation: String,
        pub endpoints: Vec<Endpoint>,
        qualifiers: Vec<Qualifier>,
        pub evidence: Vec<Binding>,
        pub status: Status,
        pub recorded_at_ms: Option<i64>,
        publication_time: Option<Time>,
        effective_time: Option<Time>,
        valid_at: Option<Time>,
        invalid_at: Option<Time>,
        expired_at: Option<Time>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct Endpoint {
        pub node_id: String,
        pub role: String,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Qualifier {
        key: String,
        value: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct Binding {
        pub span_id: String,
        role: Role,
        attribution: String,
        figure_check: Option<Figure>,
        passage: Option<Passage>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Role {
        ExtractedFrom,
        Supports,
        Opposes,
        Context,
        Analysis,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Figure {
        Matched,
        Rounded,
        NotFound,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Passage {
        chunk_index: u32,
        char_start: u32,
        char_end: u32,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub(super) enum Status {
        Active,
        Disputed,
        Withdrawn,
    }

    impl Status {
        pub(super) fn as_str(&self) -> &'static str {
            match self {
                Self::Active => "active",
                Self::Disputed => "disputed",
                Self::Withdrawn => "withdrawn",
            }
        }
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Time {
        precision: Precision,
        value: Option<String>,
        #[serde(default)]
        approximate: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Precision {
        Unknown,
        Year,
        Month,
        Date,
        Instant,
    }
}

fn canonical_string(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => out.push_str(&number.to_string()),
        Value::String(text) => out.push_str(&json_string(text)),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => write_object(map, out),
    }
}

fn write_object(map: &Map<String, Value>, out: &mut String) {
    let mut keys: Vec<&String> = map.keys().collect();
    keys.sort();
    out.push('{');
    for (index, key) in keys.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&json_string(key));
        out.push(':');
        write_canonical(&map[*key], out);
    }
    out.push('}');
}

fn json_string(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

#[derive(Debug, Clone, PartialEq)]
struct NodeRow {
    name: String,
    kind: String,
    body_json: String,
}

#[derive(Debug, Clone, PartialEq)]
struct ClaimRow {
    relation: String,
    status: &'static str,
    valid_at: Option<String>,
    invalid_at: Option<String>,
    publication_time: Option<String>,
    recorded_at_ms: Option<i64>,
    body_json: String,
    endpoints: BTreeSet<(String, String)>,
    spans: BTreeSet<String>,
}

/// The rows one snapshot projects to, by node and claim id.
#[derive(Debug, Default, PartialEq)]
struct Projection {
    nodes: BTreeMap<String, NodeRow>,
    claims: BTreeMap<String, ClaimRow>,
}

/// What `apply` writes: rows to remove and rows to (re)write, by id.
#[derive(Debug, Default)]
struct Delta<'a> {
    removed_nodes: Vec<&'a str>,
    written_nodes: Vec<(&'a str, &'a NodeRow)>,
    removed_claims: Vec<&'a str>,
    written_claims: Vec<(&'a str, &'a ClaimRow)>,
}

fn project_node(item: &Value) -> KnowledgeResult<(String, NodeRow)> {
    let node = GraphNode::deserialize(item)?;
    Ok((
        node.id,
        NodeRow {
            name: node.name,
            kind: node.kind,
            body_json: canonical_string(item),
        },
    ))
}

fn project_claim(
    item: &Value,
    has_node: impl Fn(&str) -> bool,
) -> KnowledgeResult<(String, ClaimRow)> {
    let claim = GraphClaim::deserialize(item)?;
    if claim
        .endpoints
        .iter()
        .any(|endpoint| !has_node(&endpoint.node_id))
    {
        return Err(KnowledgeError::Invalid("claim endpoint is unknown"));
    }
    let time = |key: &str| {
        item.get(key)
            .filter(|value| !value.is_null())
            .map(canonical_string)
    };
    Ok((
        claim.id,
        ClaimRow {
            relation: claim.relation,
            status: claim.status.as_str(),
            valid_at: time("validAt"),
            invalid_at: time("invalidAt"),
            publication_time: time("publicationTime"),
            recorded_at_ms: claim.recorded_at_ms,
            body_json: canonical_string(item),
            endpoints: claim
                .endpoints
                .into_iter()
                .map(|endpoint| (endpoint.node_id, endpoint.role))
                .collect(),
            spans: claim
                .evidence
                .into_iter()
                .map(|evidence| evidence.span_id)
                .collect(),
        },
    ))
}

fn items<'a>(snapshot: &'a Value, key: &str) -> KnowledgeResult<&'a [Value]> {
    snapshot
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or(KnowledgeError::Invalid("world snapshot is invalid"))
}

/// Each row keeps the snapshot's canonical object.
fn project(snapshot: &Value) -> KnowledgeResult<Projection> {
    format::WorldEnvelope::deserialize(snapshot)?;
    let mut projection = Projection::default();
    for item in items(snapshot, "nodes")? {
        let (id, row) = project_node(item)?;
        if projection.nodes.insert(id, row).is_some() {
            return Err(KnowledgeError::Invalid("node id is duplicated"));
        }
    }
    for item in items(snapshot, "claims")? {
        let (id, row) = project_claim(item, |id| projection.nodes.contains_key(id))?;
        if projection.claims.insert(id, row).is_some() {
            return Err(KnowledgeError::Invalid("claim id is duplicated"));
        }
    }
    Ok(projection)
}

/// The difference between two projections by id: an object whose canonical
/// text changed is rewritten whole, an object that is gone is removed.
fn diff<'a>(previous: &'a Projection, next: &'a Projection) -> Delta<'a> {
    let mut delta = Delta::default();
    for id in previous.nodes.keys() {
        if !next.nodes.contains_key(id) {
            delta.removed_nodes.push(id);
        }
    }
    for (id, row) in &next.nodes {
        if previous.nodes.get(id) != Some(row) {
            delta.written_nodes.push((id, row));
        }
    }
    for id in previous.claims.keys() {
        if !next.claims.contains_key(id) {
            delta.removed_claims.push(id);
        }
    }
    for (id, row) in &next.claims {
        if previous.claims.get(id) != Some(row) {
            delta.written_claims.push((id, row));
        }
    }
    delta
}

fn write_delta(
    connection: &Connection,
    world_record_id: &str,
    loupist_id: &str,
    delta: &Delta<'_>,
) -> KnowledgeResult<()> {
    let mut remove_node = connection.prepare_cached(
        "DELETE FROM knowledge_world_nodes WHERE world_record_id = ?1 AND node_id = ?2",
    )?;
    for id in &delta.removed_nodes {
        remove_node.execute(params![world_record_id, id])?;
    }
    let mut write_node = connection.prepare_cached(
        "INSERT OR REPLACE INTO knowledge_world_nodes
           (world_record_id, node_id, loupist_id, name, kind, body_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for (id, row) in &delta.written_nodes {
        write_node.execute(params![
            world_record_id,
            id,
            loupist_id,
            row.name,
            row.kind,
            row.body_json
        ])?;
    }
    for id in delta
        .removed_claims
        .iter()
        .chain(delta.written_claims.iter().map(|(id, _)| id))
    {
        for table in TABLES[..3].iter() {
            connection
                .prepare_cached(&format!(
                    "DELETE FROM {table} WHERE world_record_id = ?1 AND claim_id = ?2"
                ))?
                .execute(params![world_record_id, id])?;
        }
    }
    let mut write_claim = connection.prepare_cached(
        "INSERT INTO knowledge_world_claims
           (world_record_id, claim_id, loupist_id, relation, status, valid_at, invalid_at,
            publication_time, recorded_at_ms, body_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?;
    let mut write_endpoint = connection.prepare_cached(
        "INSERT INTO knowledge_world_claim_endpoints (world_record_id, claim_id, node_id, role)
         VALUES (?1, ?2, ?3, ?4)",
    )?;
    let mut write_evidence = connection.prepare_cached(
        "INSERT INTO knowledge_world_claim_evidence
           (world_record_id, claim_id, span_id, source_record_id, publication_time)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    // The Source that holds a span, among the World owner's records, and that
    // capture's stated publication time. Spans are immutable, so a claim whose
    // object is unchanged keeps the rows it was given.
    let mut span_source = connection.prepare_cached(
        "SELECT s.record_id, c.publication_time_json
         FROM knowledge_source_spans s
         JOIN knowledge_source_captures c
           ON c.record_id = s.record_id AND c.capture_id = s.capture_id
         JOIN knowledge_records r ON r.record_id = s.record_id
         WHERE r.owner_loupist_id = ?1 AND s.span_id = ?2
         ORDER BY s.record_id LIMIT 1",
    )?;
    for (id, row) in &delta.written_claims {
        write_claim.execute(params![
            world_record_id,
            id,
            loupist_id,
            row.relation,
            row.status,
            row.valid_at,
            row.invalid_at,
            row.publication_time,
            row.recorded_at_ms,
            row.body_json
        ])?;
        for (node_id, role) in &row.endpoints {
            write_endpoint.execute(params![world_record_id, id, node_id, role])?;
        }
        for span_id in &row.spans {
            let (source, publication) = span_source
                .query_row(params![loupist_id, span_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })
                .optional()?
                .map_or((None, None), |(source, publication)| {
                    (Some(source), publication)
                });
            write_evidence.execute(params![world_record_id, id, span_id, source, publication])?;
        }
    }
    Ok(())
}

fn write_stamp(
    connection: &Connection,
    world_record_id: &str,
    revision_id: &str,
    projection: &Projection,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let counts = serde_json::json!({
        "claims": projection.claims.len(),
        "endpoints": projection.claims.values().map(|claim| claim.endpoints.len()).sum::<usize>(),
        "evidence": projection.claims.values().map(|claim| claim.spans.len()).sum::<usize>(),
        "nodes": projection.nodes.len(),
    });
    store_stamp(connection, world_record_id, revision_id, &counts, at_ms)
}

fn store_stamp(
    connection: &Connection,
    world_record_id: &str,
    revision_id: &str,
    counts: &Value,
    at_ms: i64,
) -> KnowledgeResult<()> {
    connection.execute(
        "INSERT OR REPLACE INTO knowledge_world_tables_state
           (world_record_id, revision_id, built_at_ms, counts_json)
         VALUES (?1, ?2, ?3, ?4)",
        params![
            world_record_id,
            revision_id,
            at_ms.max(0),
            canonical_string(counts)
        ],
    )?;
    Ok(())
}

/// Replaces a World's rows with the projection of `snapshot` and stamps them
/// at `revision_id`.
pub(crate) fn rebuild(
    connection: &Connection,
    world_record_id: &str,
    loupist_id: &str,
    revision_id: &str,
    snapshot: &Value,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let next = project(snapshot)?;
    clear(connection, world_record_id)?;
    write_delta(
        connection,
        world_record_id,
        loupist_id,
        &diff(&Projection::default(), &next),
    )?;
    write_stamp(connection, world_record_id, revision_id, &next, at_ms)
}

#[cfg(test)]
pub(crate) fn timed_reference_apply(
    connection: &Connection,
    world_record_id: &str,
    loupist_id: &str,
    previous: &Value,
    revision_id: &str,
    next: &Value,
    at_ms: i64,
) -> KnowledgeResult<(f64, f64)> {
    let start = std::time::Instant::now();
    let before = project(previous)?;
    let after = project(next)?;
    let delta = diff(&before, &after);
    let planned = start.elapsed();
    let start = std::time::Instant::now();
    write_delta(connection, world_record_id, loupist_id, &delta)?;
    write_stamp(connection, world_record_id, revision_id, &after, at_ms)?;
    Ok((
        planned.as_secs_f64() * 1_000.0,
        start.elapsed().as_secs_f64() * 1_000.0,
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Stamp {
    pub revision_id: String,
}

pub(crate) fn stamp(
    connection: &Connection,
    world_record_id: &str,
) -> KnowledgeResult<Option<Stamp>> {
    Ok(connection
        .query_row(
            "SELECT revision_id FROM knowledge_world_tables_state WHERE world_record_id = ?1",
            [world_record_id],
            |row| row.get(0),
        )
        .optional()?
        .map(|revision_id| Stamp { revision_id }))
}

/// Removes a World's rows and its stamp.
pub(crate) fn clear(connection: &Connection, world_record_id: &str) -> KnowledgeResult<()> {
    for table in TABLES {
        connection
            .prepare_cached(&format!("DELETE FROM {table} WHERE world_record_id = ?1"))?
            .execute([world_record_id])?;
    }
    Ok(())
}

fn require_transaction(connection: &Connection) -> KnowledgeResult<()> {
    if connection.is_autocommit() {
        return Err(KnowledgeError::Invalid(
            "World table write lost its transaction",
        ));
    }
    Ok(())
}

/// A local failure may fall back only after the savepoint is restored and
/// there is no stamp for the revision readers are about to see.
pub(crate) fn guarded(
    connection: &Connection,
    world_record_id: &str,
    revision_id: &str,
    build: impl FnOnce() -> KnowledgeResult<()>,
) -> KnowledgeResult<bool> {
    require_transaction(connection)?;
    connection.execute_batch("SAVEPOINT world_tables")?;
    let attempt = build().and_then(|()| {
        require_transaction(connection)?;
        connection.execute_batch("RELEASE world_tables")?;
        require_transaction(connection)
    });
    let Err(error) = attempt else { return Ok(true) };

    require_transaction(connection)?;
    connection.execute_batch("ROLLBACK TO world_tables; RELEASE world_tables")?;
    require_transaction(connection)?;

    // Keep invalidation atomic too. If cleanup is blocked by a local
    // statement error, a restored stamp for an older revision is safe.
    connection.execute_batch("SAVEPOINT world_tables_cleanup")?;
    let cleanup = clear(connection, world_record_id).and_then(|()| {
        require_transaction(connection)?;
        connection.execute_batch("RELEASE world_tables_cleanup")?;
        Ok(())
    });
    if cleanup.is_err() {
        require_transaction(connection)?;
        connection
            .execute_batch("ROLLBACK TO world_tables_cleanup; RELEASE world_tables_cleanup")?;
    }
    require_transaction(connection)?;
    if stamp(connection, world_record_id)?.is_some_and(|stamp| stamp.revision_id == revision_id) {
        return Err(KnowledgeError::Invalid(
            "World table recovery recreated its stamp",
        ));
    }
    eprintln!(
        "Loupist left World tables unbuilt ({})",
        failure_kind(&error)
    );
    Ok(false)
}
/// A fixed tag: messages can quote stored text.
fn failure_kind(error: &KnowledgeError) -> &'static str {
    match error {
        KnowledgeError::Sqlite(_) => "sqlite",
        KnowledgeError::Json(_) => "json",
        _ => "invalid",
    }
}

/// How many Worlds a head rebuild stamped and left unbuilt.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HeadsBuilt {
    pub built: u32,
    pub unbuilt: u32,
}

/// Rebuilds every World from its head snapshot, one World at a time. A World
/// whose snapshot is missing or does not project is left unstamped.
fn rebuild_heads(connection: &Connection, at_ms: i64) -> KnowledgeResult<HeadsBuilt> {
    let worlds = {
        let mut statement = connection.prepare(
            "SELECT record.record_id, record.owner_loupist_id, head.revision_id
             FROM knowledge_records record
             JOIN knowledge_record_heads head ON head.record_id = record.record_id
             WHERE record.kind = 'world'
             ORDER BY record.record_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut counts = HeadsBuilt::default();
    for (world, owner, revision) in worlds {
        let built = guarded(connection, &world, &revision, || {
            let snapshot: String = connection
                .query_row(
                    "SELECT s.snapshot_json
                     FROM knowledge_world_snapshots s
                     JOIN knowledge_record_revisions r
                       ON r.revision_id = s.revision_id AND r.record_id = s.record_id
                     WHERE s.record_id = ?1 AND s.revision_id = ?2
                       AND s.snapshot_json = r.payload_json COLLATE BINARY
                       AND s.revision_digest = r.revision_digest",
                    params![world, revision],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or(KnowledgeError::NotFound)?;
            let snapshot: Value = serde_json::from_str(&snapshot)?;
            rebuild(connection, &world, &owner, &revision, &snapshot, at_ms)
        })?;
        if built {
            counts.built += 1;
        } else {
            counts.unbuilt += 1;
        }
    }
    Ok(counts)
}

#[cfg(test)]
thread_local! {
    static UNBUILT: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn knowledge_14_unbuilt_for_test() -> u32 {
    UNBUILT.with(std::cell::Cell::get)
}

pub(super) fn upgrade(tx: &Transaction<'_>) -> StoreResult<()> {
    tx.execute_batch(DDL)?;
    let built = rebuild_heads(tx, chrono::Utc::now().timestamp_millis()).map_err(|error| {
        StoreError::Upgrade(format!(
            "World tables could not be rebuilt ({})",
            failure_kind(&error)
        ))
    })?;
    if built.unbuilt > 0 {
        eprintln!(
            "Loupist left {} Worlds unbuilt while upgrading to Knowledge 14",
            built.unbuilt
        );
    }
    #[cfg(test)]
    UNBUILT.with(|cell| cell.set(built.unbuilt));
    Ok(())
}
