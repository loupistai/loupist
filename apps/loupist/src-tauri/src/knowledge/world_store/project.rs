use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

use rusqlite::{params, params_from_iter, types::Value as Sql, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::log::{Change, Object, Objects};
use super::{KnowledgeError, KnowledgeResult};
use crate::knowledge::canonical::canonical_string;
use crate::knowledge::model::{EvidenceRevision, WorldSnapshotBody};

pub(in crate::knowledge) const NODES: &str = "knowledge_world_nodes";
pub(in crate::knowledge) const CLAIMS: &str = "knowledge_world_claims";
pub(in crate::knowledge) const ENDPOINTS: &str = "knowledge_world_claim_endpoints";
pub(in crate::knowledge) const EVIDENCE: &str = "knowledge_world_claim_evidence";
pub(in crate::knowledge) const ANNOTATIONS: &str = "knowledge_world_annotations";
pub(in crate::knowledge) const LINKS: &str = "knowledge_world_links";
pub(in crate::knowledge) const WITNESSES: &str = "knowledge_world_witnesses";
pub(in crate::knowledge) const DEPENDENCIES: &str = "knowledge_world_dependencies";
pub(in crate::knowledge) const STATE: &str = "knowledge_world_tables_state";

const TABLES: [Table; 8] = [
    Table { name: NODES, key: "node_id", columns: "loupist_id, name, kind, body_json, degree, identity_keys, search_text" },
    Table { name: CLAIMS, key: "claim_id", columns: "loupist_id, relation, status, valid_at, invalid_at, publication_time, recorded_at_ms, body_json, assertion_json, source_node_id, target_node_id, endpoint_count, search_text" },
    Table { name: ENDPOINTS, key: "claim_id, node_id, role", columns: "" },
    Table { name: EVIDENCE, key: "claim_id, span_id", columns: "source_record_id, publication_time" },
    Table { name: ANNOTATIONS, key: "topic_id", columns: "body_json" },
    Table { name: LINKS, key: "ordinal", columns: "left_claim_id, right_claim_id, body_json" },
    Table { name: WITNESSES, key: "owner_kind, owner_id, span_id", columns: "" },
    Table { name: DEPENDENCIES, key: "record_id, role", columns: "revision_digest" },
];

struct Table {
    name: &'static str,
    key: &'static str,
    columns: &'static str,
}

impl Table {
    fn columns(&self) -> impl Iterator<Item = &str> {
        self.key
            .split(", ")
            .chain(self.columns.split(", ").filter(|s| !s.is_empty()))
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Key<'a> {
    Text(Cow<'a, str>),
    Integer(i64),
}

impl Key<'_> {
    fn sql(&self) -> Sql {
        match self {
            Self::Text(text) => Sql::Text(text.to_string()),
            Self::Integer(value) => Sql::Integer(*value),
        }
    }
}

impl<'a> From<&'a str> for Key<'a> {
    fn from(value: &'a str) -> Self {
        Self::Text(Cow::Borrowed(value))
    }
}

enum Cell<'a> {
    Text(Cow<'a, str>),
    Integer(i64),
    Json(&'a Value),
    Null,
}

impl PartialEq for Cell<'_> {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Text(a), Self::Text(b)) => a.as_ref() == b.as_ref(),
            (Self::Integer(a), Self::Integer(b)) => a == b,
            (Self::Json(a), Self::Json(b)) => super::same_json(a, b),
            (Self::Null, Self::Null) => true,
            _ => false,
        }
    }
}

impl Cell<'_> {
    fn sql(&self) -> Sql {
        match self {
            Self::Text(text) => Sql::Text(text.as_ref().into()),
            Self::Integer(value) => Sql::Integer(*value),
            Self::Json(value) => Sql::Text(canonical_string(value)),
            Self::Null => Sql::Null,
        }
    }
}

type KeyTuple<'a> = Vec<Key<'a>>;
type Row<'a> = Vec<Cell<'a>>;
type Rows<'a> = BTreeMap<KeyTuple<'a>, Row<'a>>;

#[derive(Default)]
pub(in crate::knowledge) struct Projection<'a> {
    tables: BTreeMap<&'static str, Rows<'a>>,
    objects: Objects<'a>,
}

impl<'a> Projection<'a> {
    fn rows(&mut self, table: &'static str) -> &mut Rows<'a> {
        self.tables.entry(table).or_default()
    }

    pub(super) fn image_rows(&self) -> &Objects<'a> {
        &self.objects
    }

    pub(in crate::knowledge) fn counts(&self) -> String {
        let count = |table| self.tables.get(table).map_or(0, BTreeMap::len);
        canonical_string(&json!({
            "nodes": count(NODES),
            "claims": count(CLAIMS),
            "endpoints": count(ENDPOINTS),
            "evidence": count(EVIDENCE),
        }))
    }

    fn witness(&mut self, kind: &'static str, id: Key<'a>, span: &'a str) {
        self.rows(WITNESSES)
            .insert(vec![kind.into(), id, span.into()], vec![]);
    }
}

/// Row JSON borrows the published document. This also preserves an older
/// snapshot's spelling of optional fields when rebuilding its mirror.
pub(in crate::knowledge) fn project<'a>(
    owner: &'a str,
    snapshot: &'a Value,
    body: &'a WorldSnapshotBody,
    dependencies: &'a [EvidenceRevision],
) -> KnowledgeResult<Projection<'a>> {
    let mut projection = Projection::default();
    let mut degrees = BTreeMap::<&str, i64>::new();
    for claim in &body.claims {
        let distinct: BTreeSet<&str> = claim
            .endpoints
            .iter()
            .map(|end| end.node_id.as_str())
            .collect();
        if distinct.len() > 1 {
            for id in distinct {
                *degrees.entry(id).or_default() += 1;
            }
        }
    }
    for (node, item) in body.nodes.iter().zip(items(snapshot, "nodes")?) {
        let degree = degrees.get(node.id.as_str()).copied().unwrap_or(0);
        let identity_keys = crate::store::upgrade::knowledge_17_to_18::node_identity_keys(node);
        let search_text = crate::store::upgrade::knowledge_17_to_18::node_search_text(node);
        let old = projection.rows(NODES).insert(
            vec![node.id.as_str().into()],
            vec![
                Cell::Text(Cow::Borrowed(owner)),
                Cell::Text(Cow::Borrowed(&node.name)),
                Cell::Text(Cow::Borrowed(&node.kind)),
                Cell::Json(item),
                Cell::Integer(degree),
                Cell::Text(Cow::Owned(identity_keys)),
                Cell::Text(Cow::Owned(search_text)),
            ],
        );
        if old.is_some() {
            return Err(KnowledgeError::Invalid("node id is duplicated"));
        }
        projection.objects.json("node", &node.id, item);
    }
    for (claim, item) in body.claims.iter().zip(items(snapshot, "claims")?) {
        let id = claim.id.as_str();
        let assertion = snapshot["temporal"]["assertions"].get(id);
        let time = |key| {
            item.get(key)
                .filter(|v| !v.is_null())
                .map_or(Cell::Null, Cell::Json)
        };
        let (source_node_id, target_node_id, endpoint_count) =
            crate::store::upgrade::knowledge_17_to_18::claim_endpoint_summary(claim);
        let search_text = crate::store::upgrade::knowledge_17_to_18::claim_search_text(claim);
        let old = projection.rows(CLAIMS).insert(
            vec![id.into()],
            vec![
                Cell::Text(Cow::Borrowed(owner)),
                Cell::Text(Cow::Borrowed(&claim.relation)),
                Cell::Text(Cow::Borrowed(claim.status.as_str())),
                time("validAt"),
                time("invalidAt"),
                time("publicationTime"),
                claim.recorded_at_ms.map_or(Cell::Null, Cell::Integer),
                Cell::Json(item),
                assertion.map_or(Cell::Null, Cell::Json),
                source_node_id.map_or(Cell::Null, |id| Cell::Text(Cow::Borrowed(id))),
                target_node_id.map_or(Cell::Null, |id| Cell::Text(Cow::Borrowed(id))),
                Cell::Integer(endpoint_count),
                Cell::Text(Cow::Owned(search_text)),
            ],
        );
        if old.is_some() {
            return Err(KnowledgeError::Invalid("claim id is duplicated"));
        }
        projection.objects.json("claim", id, item);
        if let Some(assertion) = assertion {
            projection.objects.json("assertion", id, assertion);
        }
        for end in &claim.endpoints {
            if !projection
                .tables
                .get(NODES)
                .is_some_and(|nodes| nodes.contains_key(&vec![end.node_id.as_str().into()]))
            {
                return Err(KnowledgeError::Invalid("claim endpoint is unknown"));
            }
            projection.rows(ENDPOINTS).insert(
                vec![
                    id.into(),
                    end.node_id.as_str().into(),
                    end.role.as_str().into(),
                ],
                vec![],
            );
        }
        for binding in &claim.evidence {
            projection
                .rows(EVIDENCE)
                .insert(vec![id.into(), binding.span_id.as_str().into()], vec![]);
        }
        for span in super::super::world::span_qualifiers(claim) {
            projection.witness("claim_end", id.into(), span);
        }
    }
    for (id, assertion) in &body.temporal.assertions {
        if !projection.objects.contains("claim", id) {
            return Err(KnowledgeError::Invalid("world assertion has no claim"));
        }
        for span in super::assertion_spans(assertion) {
            projection.witness("assertion", id.as_str().into(), span);
        }
    }
    for (annotation, item) in body.annotations.iter().zip(items(snapshot, "annotations")?) {
        let id = annotation.topic_id.as_str();
        if projection
            .rows(ANNOTATIONS)
            .insert(vec![id.into()], vec![Cell::Json(item)])
            .is_some()
        {
            return Err(KnowledgeError::Invalid("topic id is duplicated"));
        }
        projection.objects.json("annotation", id, item);
        for span in &annotation.source_span_ids {
            projection.witness("annotation", id.into(), span);
        }
    }
    if !body.temporal.links.is_empty() {
        for (ordinal, (link, item)) in body
            .temporal
            .links
            .iter()
            .zip(items(&snapshot["temporal"], "links")?)
            .enumerate()
        {
            let id = super::log::link_pair(&link.left, &link.right);
            projection.objects.link(ordinal, id, item);
            projection.rows(LINKS).insert(
                vec![Key::Integer(ordinal as i64)],
                vec![
                    Cell::Text(Cow::Borrowed(&link.left)),
                    Cell::Text(Cow::Borrowed(&link.right)),
                    Cell::Json(item),
                ],
            );
            for span in super::link_spans(link) {
                projection.witness("link", Key::Text(Cow::Owned(ordinal.to_string())), span);
            }
        }
    }
    for dep in dependencies {
        let role = dep.role.as_str();
        let key = vec![dep.record_id.as_str().into(), role.into()];
        let row = vec![Cell::Text(Cow::Borrowed(&dep.revision_digest))];
        if projection.rows(DEPENDENCIES).insert(key, row).is_some() {
            return Err(KnowledgeError::Invalid("world dependency is duplicated"));
        }
        projection.objects.insert(
            "dependency",
            format!("{}:{role}", dep.record_id),
            Object::Digest(&dep.revision_digest),
        );
    }
    Ok(projection)
}

fn items<'a>(body: &'a Value, key: &str) -> KnowledgeResult<&'a [Value]> {
    body[key]
        .as_array()
        .map(Vec::as_slice)
        .ok_or(KnowledgeError::Invalid("world snapshot is invalid"))
}

pub(in crate::knowledge) struct Delta<'a> {
    previous: &'a Projection<'a>,
    next: &'a Projection<'a>,
    pub(in crate::knowledge) changes: Vec<Change>,
}

pub(in crate::knowledge) fn diff<'a>(
    previous: &'a Projection<'a>,
    next: &'a Projection<'a>,
) -> KnowledgeResult<Delta<'a>> {
    Ok(Delta {
        previous,
        next,
        changes: previous.objects.diff(&next.objects)?,
    })
}

/// SQL rows and object images use the same structural comparison. Only rows
/// being inserted or updated are materialized as canonical text.
pub(in crate::knowledge) fn write_delta(
    connection: &Connection,
    world: &str,
    owner: &str,
    delta: &Delta<'_>,
) -> KnowledgeResult<()> {
    let empty = Rows::new();
    for table in &TABLES {
        let before = delta.previous.tables.get(table.name).unwrap_or(&empty);
        let after = delta.next.tables.get(table.name).unwrap_or(&empty);
        let mut delete = format!("DELETE FROM {} WHERE world_record_id = ?1", table.name);
        for (index, column) in table.key.split(", ").enumerate() {
            write!(delete, " AND {column} = ?{}", index + 2).expect("write to String");
        }
        let mut remove = connection.prepare_cached(&delete)?;
        for key in before.keys().filter(|key| !after.contains_key(*key)) {
            let bind: Vec<_> = std::iter::once(Sql::Text(world.into()))
                .chain(key.iter().map(Key::sql))
                .collect();
            remove.execute(params_from_iter(bind))?;
        }
        let columns = table.columns().collect::<Vec<_>>();
        let bind = vec!["?"; columns.len() + 1].join(", ");
        let mut put = connection.prepare_cached(&format!(
            "INSERT OR REPLACE INTO {} (world_record_id, {}) VALUES ({bind})",
            table.name,
            columns.join(", "),
        ))?;
        for (key, cells) in after
            .iter()
            .filter(|(key, row)| before.get(*key) != Some(*row))
        {
            let mut bind: Vec<_> = std::iter::once(Sql::Text(world.into()))
                .chain(key.iter().map(Key::sql))
                .chain(cells.iter().map(Cell::sql))
                .collect();
            if table.name == EVIDENCE {
                let Key::Text(span) = &key[1] else {
                    unreachable!("evidence span key")
                };
                bind.extend(span_source(connection, owner, span)?);
            }
            put.execute(params_from_iter(bind))?;
        }
    }
    Ok(())
}

fn span_source(connection: &Connection, owner: &str, span: &str) -> KnowledgeResult<[Sql; 2]> {
    Ok(connection.prepare_cached(
        "SELECT s.record_id, c.publication_time_json
         FROM knowledge_source_spans s
         JOIN knowledge_source_captures c ON c.record_id = s.record_id AND c.capture_id = s.capture_id
         JOIN knowledge_records r ON r.record_id = s.record_id
         WHERE r.owner_loupist_id = ?1 AND s.span_id = ?2 ORDER BY s.record_id LIMIT 1",
    )?.query_row(params![owner, span], |row| Ok([row.get(0)?, row.get(1)?]))
        .optional()?.unwrap_or([Sql::Null, Sql::Null]))
}

pub(in crate::knowledge) fn differences(
    connection: &Connection,
    world: &str,
    owner: &str,
    projection: &Projection<'_>,
) -> KnowledgeResult<BTreeMap<&'static str, u32>> {
    let mut mismatches = BTreeMap::new();
    let mut span_sources = BTreeMap::new();
    for table in &TABLES {
        let mut stmt = connection.prepare_cached(&format!(
            "SELECT {} FROM {} WHERE world_record_id = ?1",
            table.columns().collect::<Vec<_>>().join(", "),
            table.name,
        ))?;
        let n = stmt.column_count();
        let mut stored = stmt
            .query_map([world], |row| {
                (0..n)
                    .map(|index| row.get(index))
                    .collect::<rusqlite::Result<Vec<Sql>>>()
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut expected = Vec::new();
        for (key, row) in projection.tables.get(table.name).into_iter().flatten() {
            let mut cells: Vec<_> = key
                .iter()
                .map(Key::sql)
                .chain(row.iter().map(Cell::sql))
                .collect();
            if table.name == EVIDENCE {
                let Key::Text(span) = &key[1] else {
                    unreachable!("evidence span key")
                };
                let source = match span_sources.entry(span) {
                    std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::btree_map::Entry::Vacant(entry) => {
                        entry.insert(span_source(connection, owner, span)?)
                    }
                };
                cells.extend(source.iter().cloned());
            }
            expected.push(cells);
        }
        // The primary key consists of text or integer columns. For endpoints
        // use the claim prefix to count a replaced role as one row change.
        let keys = if table.name == ENDPOINTS {
            1
        } else {
            table.key.split(", ").count()
        };
        let keyed = |rows: &mut Vec<Vec<Sql>>| {
            let mut groups = BTreeMap::<Vec<String>, Vec<Vec<Sql>>>::new();
            for row in rows.drain(..) {
                let key = row[..keys]
                    .iter()
                    .map(|value| match value {
                        Sql::Text(s) => s.clone(),
                        Sql::Integer(n) => n.to_string(),
                        _ => unreachable!("projection primary key"),
                    })
                    .collect();
                groups.entry(key).or_default().push(row);
            }
            groups
        };
        let mut actual = keyed(&mut stored);
        let mut changes = 0;
        for (key, want) in keyed(&mut expected) {
            let got = actual.remove(&key).unwrap_or_default();
            let common = want.iter().filter(|row| got.contains(row)).count();
            changes += want.len().max(got.len()) - common;
        }
        changes += actual.values().map(Vec::len).sum::<usize>();
        if changes != 0 {
            mismatches.insert(table.name, u32::try_from(changes).unwrap_or(u32::MAX));
        }
    }
    Ok(mismatches)
}

pub(in crate::knowledge) fn claim_spans(body: &WorldSnapshotBody) -> BTreeSet<&str> {
    body.claims
        .iter()
        .flat_map(|claim| {
            claim
                .evidence
                .iter()
                .map(|binding| binding.span_id.as_str())
                .chain(super::super::world::span_qualifiers(claim))
        })
        .chain(
            body.temporal
                .assertions
                .values()
                .flat_map(super::assertion_spans),
        )
        .chain(body.temporal.links.iter().flat_map(super::link_spans))
        .chain(
            body.annotations
                .iter()
                .flat_map(|a| a.source_span_ids.iter().map(String::as_str)),
        )
        .collect()
}

// A round trip may differ solely because an older snapshot omitted a
// default-valued field. Attribute that to the snapshot, a known table name.
pub(in crate::knowledge) fn body_differences(
    expected: &WorldSnapshotBody,
    stored: &WorldSnapshotBody,
) -> BTreeMap<&'static str, u32> {
    let mut tables: BTreeMap<_, _> = [
        (NODES, expected.nodes != stored.nodes),
        (
            CLAIMS,
            expected.claims != stored.claims
                || expected.temporal.assertions != stored.temporal.assertions,
        ),
        (ANNOTATIONS, expected.annotations != stored.annotations),
        (LINKS, expected.temporal.links != stored.temporal.links),
    ]
    .into_iter()
    .filter_map(|(table, differs)| differs.then_some((table, 1)))
    .collect();
    if tables.is_empty() {
        tables.insert("knowledge_world_snapshots", 1);
    }
    tables
}
