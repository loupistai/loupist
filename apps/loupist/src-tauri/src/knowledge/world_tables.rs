//! Maintenance of the World tables during live publication.

use rusqlite::Connection;
use serde_json::Value;

use super::KnowledgeResult;
pub(crate) use crate::store::upgrade::knowledge_13_to_14::clear;
use crate::store::upgrade::knowledge_13_to_14::guarded;
#[cfg(test)]
pub(crate) use crate::store::upgrade::knowledge_13_to_14::TABLES;
pub(crate) use crate::store::upgrade::knowledge_13_to_14::{apply, rebuild, stamp};

pub(crate) fn erase_owner(connection: &Connection, loupist_id: &str) -> KnowledgeResult<()> {
    let mut statement = connection.prepare(
        "SELECT record_id FROM knowledge_records WHERE owner_loupist_id = ?1 AND kind = 'world'
         UNION SELECT world_record_id FROM knowledge_world_nodes WHERE loupist_id = ?1
         UNION SELECT world_record_id FROM knowledge_world_claims WHERE loupist_id = ?1",
    )?;
    let worlds = statement
        .query_map([loupist_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for world in worlds {
        clear(connection, &world)?;
    }
    // An empty projection has no owned node or claim rows to discover. A
    // stamp whose World record went first cannot authorize a read.
    connection.execute(
        "DELETE FROM knowledge_world_tables_state AS state
         WHERE NOT EXISTS (
             SELECT 1 FROM knowledge_records WHERE record_id = state.world_record_id
         ) AND NOT EXISTS (
             SELECT 1 FROM knowledge_world_nodes WHERE world_record_id = state.world_record_id
         ) AND NOT EXISTS (
             SELECT 1 FROM knowledge_world_claims WHERE world_record_id = state.world_record_id
         )",
        [],
    )?;
    Ok(())
}

/// The publication hook. `previous` is the head before this publication and
/// its payload; tables stamped there move by id, any others are rebuilt.
pub(super) fn after_publication(
    connection: &Connection,
    world_record_id: &str,
    loupist_id: &str,
    previous: Option<(&str, &str)>,
    revision_id: &str,
    next: &Value,
    at_ms: i64,
) -> KnowledgeResult<()> {
    guarded(connection, world_record_id, revision_id, || {
        let stamped = stamp(connection, world_record_id)?;
        match previous {
            Some((previous_id, payload))
                if stamped.is_some_and(|stamp| stamp.revision_id == previous_id) =>
            {
                let previous: Value = serde_json::from_str(payload)?;
                apply(
                    connection,
                    world_record_id,
                    loupist_id,
                    &previous,
                    revision_id,
                    next,
                    at_ms,
                )
            }
            _ => rebuild(
                connection,
                world_record_id,
                loupist_id,
                revision_id,
                next,
                at_ms,
            ),
        }
    })?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod oracle {
    //! Table contents as comparable values, for the oracle and upgrade tests.
    use rusqlite::{types::Value as Sql, Connection};

    /// Every row of the four row tables and the stamp's revision, sorted;
    /// `built_at_ms` is left out.
    pub(crate) fn contents(connection: &Connection, world_record_id: &str) -> Vec<Vec<Sql>> {
        let mut out = Vec::new();
        for (table, columns) in [
            (
                "knowledge_world_nodes",
                "node_id, loupist_id, name, kind, body_json",
            ),
            (
                "knowledge_world_claims",
                "claim_id, loupist_id, relation, status, valid_at, invalid_at, publication_time, recorded_at_ms, body_json",
            ),
            ("knowledge_world_claim_endpoints", "claim_id, node_id, role"),
            (
                "knowledge_world_claim_evidence",
                "claim_id, span_id, source_record_id, publication_time",
            ),
            ("knowledge_world_tables_state", "revision_id, counts_json"),
        ] {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT '{table}', {columns} FROM {table} WHERE world_record_id = ?1 ORDER BY {columns}"
                ))
                .unwrap();
            let width = statement.column_count();
            let rows = statement
                .query_map([world_record_id], |row| {
                    (0..width).map(|index| row.get(index)).collect()
                })
                .unwrap();
            for row in rows {
                out.push(row.unwrap());
            }
        }
        out
    }

    /// The rows a fresh `rebuild` from `snapshot_json` writes, read inside a
    /// savepoint that is then rolled back.
    pub(crate) fn rebuilt(
        connection: &Connection,
        world_record_id: &str,
        loupist_id: &str,
        revision_id: &str,
        snapshot_json: &str,
    ) -> Vec<Vec<Sql>> {
        connection
            .execute_batch("SAVEPOINT oracle_rebuild")
            .unwrap();
        super::rebuild(
            connection,
            world_record_id,
            loupist_id,
            revision_id,
            &serde_json::from_str(snapshot_json).unwrap(),
            0,
        )
        .unwrap();
        let rows = contents(connection, world_record_id);
        connection
            .execute_batch("ROLLBACK TO oracle_rebuild; RELEASE oracle_rebuild")
            .unwrap();
        rows
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use rusqlite::Connection;
    use serde_json::Value;

    use super::super::canonical::{canonical_string, to_value};
    use super::super::model::*;
    use super::super::{KnowledgeStore, KnowledgeWrite};
    use super::oracle::{contents, rebuilt};

    const WORLD: &str = "rec_world";
    const OWNER: &str = "loupist-a";
    /// Spans the owner's Sources hold, one another Loupist's Source holds, and
    /// one no Source holds.
    const SPANS: [&str; 5] = ["spn_a1", "spn_a2", "spn_b1", "spn_other", "spn_gone"];

    /// SplitMix64: a seeded generator with no dependency.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn below(&mut self, bound: usize) -> usize {
            (self.next() % bound as u64) as usize
        }
        fn chance(&mut self, percent: u64) -> bool {
            self.next() % 100 < percent
        }
        fn pick<'a, T>(&mut self, items: &'a [T]) -> Option<&'a T> {
            (!items.is_empty()).then(|| &items[self.below(items.len())])
        }
    }

    const NAMES: [&str; 8] = [
        "Northwind Traders",
        "Société Lumière",
        "東邦精機",
        "Ålesund Kraft AS",
        "Banco del Sur",
        "Mumbai Freight Ltd",
        "삼한전자",
        "Kaapstad Mining",
    ];
    const KINDS: [&str; 4] = ["Organization", "Place", "Product", "Entity"];
    const RELATIONS: [&str; 4] = ["SUPPLIES", "COMPETES_WITH", "OWNS", "REPORTS"];
    const TIMES: [(TimePrecision, &str); 4] = [
        (TimePrecision::Year, "2024"),
        (TimePrecision::Month, "2025-03"),
        (TimePrecision::Date, "2026-01-15"),
        (TimePrecision::Instant, "2026-06-30T09:00:00+09:00"),
    ];

    fn time(rng: &mut Rng) -> Option<TimePoint> {
        rng.chance(60).then(|| {
            let (precision, value) = TIMES[rng.below(TIMES.len())];
            TimePoint {
                precision,
                value: Some(value.into()),
                approximate: rng.chance(20),
            }
        })
    }

    fn figure(rng: &mut Rng) -> Option<EvidenceFigure> {
        [
            None,
            Some(EvidenceFigure::Matched),
            Some(EvidenceFigure::Rounded),
            Some(EvidenceFigure::NotFound),
        ][rng.below(4)]
    }

    /// The host qualifiers a snapshot holds: an ending, a conflict, and a
    /// restatement that reopened the claim with its gaps.
    fn qualifiers(rng: &mut Rng) -> Vec<Qualifier> {
        let qualifier = |key: &str, value: &str| Qualifier {
            key: key.into(),
            value: value.into(),
        };
        let mut out = Vec::new();
        if rng.chance(20) {
            out.push(qualifier(SUPERSEDED_BY_SPAN, "spn_a2"));
            out.push(qualifier(END_BASIS, "stated"));
        }
        if rng.chance(15) {
            out.push(qualifier(CONFLICTS_WITH_CLAIM, "claim-1"));
        }
        if rng.chance(15) {
            out.push(qualifier(REOPENED_AT, "2026-04-01"));
            out.push(qualifier(REOPENED_BY_SPAN, "spn_b1"));
            out.push(qualifier(LAPSED, "2025-11-30/2026-04-01"));
        }
        out
    }

    fn new_node(rng: &mut Rng, serial: &mut u32) -> GraphNode {
        *serial += 1;
        let mut properties = BTreeMap::new();
        if rng.chance(30) {
            properties.insert("ticker".into(), Value::String("NWT".into()));
        }
        if rng.chance(20) {
            properties.insert(
                "userAliases".into(),
                serde_json::json!(["Nordvind", "ノースウィンド"]),
            );
        }
        GraphNode {
            id: format!("node-{serial}"),
            name: NAMES[rng.below(NAMES.len())].into(),
            aliases: Vec::new(),
            description: String::new(),
            kind: KINDS[rng.below(KINDS.len())].into(),
            source_role: "described".into(),
            properties,
        }
    }

    /// A temporal block as a reading of restatements leaves it: links with
    /// reaffirming witnesses and assertions with their days and reopening.
    /// The tables do not project it; it rides in the snapshot beside them.
    fn temporal(rng: &mut Rng, body: &WorldSnapshotBody) -> WorldTemporal {
        let mut temporal = WorldTemporal::default();
        let ids: Vec<&str> = body.claims.iter().map(|claim| claim.id.as_str()).collect();
        if ids.len() < 2 || !rng.chance(50) {
            return temporal;
        }
        let day = |value: &str| TimePoint {
            precision: TimePrecision::Date,
            value: Some(value.into()),
            approximate: false,
        };
        let witness = |span: &str, value: &str| AssertionWitness {
            span: span.into(),
            publication: Some(day(value)),
        };
        temporal.links.push(AssertionLink {
            left: ids[0].into(),
            right: ids[1].into(),
            same_assertion: true,
            selected_by: Some(witness("spn_a1", "2025-11-30")),
            same_assertion_by: Some(witness("spn_a1", "2025-11-30")),
            reaffirmed_by: vec![witness("spn_b1", "2026-04-01")],
        });
        temporal.assertions.insert(
            ids[1].into(),
            AssertionSources {
                source_ids: ["rec_src_a".to_owned()].into(),
                witness: Some(witness("spn_a1", "2025-11-30")),
                stated: None,
                days: vec![day("2025-11-30"), day("2026-04-01")],
                reopened: Some(Reopened {
                    at: day("2026-04-01"),
                    by_span: "spn_b1".into(),
                }),
                lapsed: vec![Lapse {
                    from: day("2025-11-30"),
                    to: day("2026-04-01"),
                }],
                uncertain: rng
                    .chance(30)
                    .then(|| ("rec_src_b".into(), vec![witness("spn_b1", "2025-12-01")]))
                    .into_iter()
                    .collect(),
                recording_recovered: rng.chance(50),
                reading_identity: rng.chance(30).then_some(ReadingIdentity {
                    original: [1; 32],
                    current: [2; 32],
                }),
            },
        );
        temporal
    }

    fn new_claim(rng: &mut Rng, serial: &mut u32, nodes: &[GraphNode]) -> Option<GraphClaim> {
        let from = rng.pick(nodes)?.id.clone();
        let to = rng.pick(nodes)?.id.clone();
        *serial += 1;
        let mut endpoints = vec![ClaimEndpoint {
            node_id: from.clone(),
            role: "subject".into(),
        }];
        if to != from || rng.chance(50) {
            endpoints.push(ClaimEndpoint {
                node_id: to,
                role: "object".into(),
            });
        }
        Some(GraphClaim {
            id: format!("claim-{serial}"),
            proposition: format!("Statement {serial}"),
            attribution: "filing".into(),
            relation: RELATIONS[rng.below(RELATIONS.len())].into(),
            endpoints,
            qualifiers: qualifiers(rng),
            evidence: (0..rng.below(3))
                .map(|_| EvidenceBinding {
                    span_id: SPANS[rng.below(SPANS.len())].into(),
                    role: BindingRole::Supports,
                    attribution: "filing".into(),
                    figure_check: figure(rng),
                    passage: rng.chance(40).then(|| PassageRange {
                        chunk_index: rng.below(4) as u32,
                        char_start: 10,
                        char_end: 90,
                    }),
                })
                .collect(),
            status: ClaimStatus::Active,
            recorded_at_ms: rng.chance(80).then_some(1_700_000_000_000),
            publication_time: time(rng),
            effective_time: None,
            valid_at: time(rng),
            invalid_at: time(rng),
            expired_at: None,
        })
    }

    /// One publication's edit: nodes and claims added, changed, merged or removed.
    fn step(rng: &mut Rng, serial: &mut u32, body: &mut WorldSnapshotBody) {
        match rng.below(9) {
            0 | 1 => {
                let node = new_node(rng, serial);
                body.nodes.push(node);
            }
            2 | 3 => {
                if let Some(claim) = new_claim(rng, serial, &body.nodes) {
                    body.claims.push(claim);
                }
            }
            4 => {
                if let Some(index) = (!body.nodes.is_empty()).then(|| rng.below(body.nodes.len())) {
                    let node = &mut body.nodes[index];
                    match rng.below(3) {
                        0 => node.name = NAMES[rng.below(NAMES.len())].into(),
                        1 => node.aliases.push(format!("alias {}", rng.below(100))),
                        _ => node.description = format!("Described {}", rng.below(100)),
                    }
                }
            }
            5 => {
                if let Some(index) = (!body.claims.is_empty()).then(|| rng.below(body.claims.len()))
                {
                    let claim = &mut body.claims[index];
                    match rng.below(4) {
                        0 => {
                            claim.status = [
                                ClaimStatus::Active,
                                ClaimStatus::Disputed,
                                ClaimStatus::Withdrawn,
                            ][rng.below(3)]
                        }
                        1 => claim.invalid_at = time(rng),
                        2 => claim.evidence.push(EvidenceBinding {
                            span_id: SPANS[rng.below(SPANS.len())].into(),
                            role: BindingRole::Opposes,
                            attribution: "report".into(),
                            figure_check: figure(rng),
                            passage: None,
                        }),
                        _ => claim.proposition = format!("Revised {}", rng.below(100)),
                    }
                }
            }
            6 => {
                // A merge: the second node's claims move to the first.
                if body.nodes.len() >= 2 {
                    let kept = body.nodes[rng.below(body.nodes.len())].id.clone();
                    let merged = body.nodes[rng.below(body.nodes.len())].id.clone();
                    if kept != merged {
                        body.nodes.retain(|node| node.id != merged);
                        for claim in &mut body.claims {
                            for endpoint in &mut claim.endpoints {
                                if endpoint.node_id == merged {
                                    endpoint.node_id = kept.clone();
                                }
                            }
                            let mut seen = std::collections::BTreeSet::new();
                            claim
                                .endpoints
                                .retain(|e| seen.insert((e.node_id.clone(), e.role.clone())));
                        }
                    }
                }
            }
            7 => {
                if let Some(index) = (!body.nodes.is_empty()).then(|| rng.below(body.nodes.len())) {
                    let removed = body.nodes.remove(index).id;
                    body.claims
                        .retain(|claim| claim.endpoints.iter().all(|e| e.node_id != removed));
                }
            }
            _ => {
                if let Some(index) = (!body.claims.is_empty()).then(|| rng.below(body.claims.len()))
                {
                    body.claims.remove(index);
                }
            }
        }
    }

    /// The snapshot as a build writes it; some time points omit `approximate`,
    /// as snapshots from builds before that field do.
    fn snapshot(rng: &mut Rng, body: &WorldSnapshotBody) -> String {
        let mut value = to_value(body).unwrap();
        for claim in value["claims"].as_array_mut().unwrap() {
            for key in ["publicationTime", "validAt", "invalidAt"] {
                if let Some(Value::Object(point)) = claim.get_mut(key) {
                    if point.get("approximate") == Some(&Value::Bool(false)) && rng.chance(50) {
                        point.remove("approximate");
                    }
                }
            }
        }
        canonical_string(&value)
    }

    /// The Knowledge schema in memory, with Source rows that hold `SPANS`. The
    /// Source rows carry only what the span lookup reads, so references are off.
    fn scratch() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(&super::super::schema::embedded_ddl())
            .unwrap();
        connection
            .execute_batch("PRAGMA foreign_keys = OFF")
            .unwrap();
        sources(&connection);
        connection
    }

    fn sources(connection: &Connection) {
        connection
            .execute_batch(
                "INSERT INTO knowledge_records VALUES ('rec_src_a', 'source', 'loupist-a', 'A', 1);
                 INSERT INTO knowledge_records VALUES ('rec_src_b', 'source', 'loupist-a', 'B', 1);
                 INSERT INTO knowledge_records VALUES ('rec_src_o', 'source', 'loupist-b', 'O', 1);",
            )
            .unwrap();
        for (record, capture, publication, spans) in [
            (
                "rec_src_a",
                "cap_a",
                Some(r#"{"approximate":false,"precision":"date","value":"2026-02-03"}"#),
                &["spn_a1", "spn_a2"][..],
            ),
            ("rec_src_b", "cap_b", None, &["spn_b1"][..]),
            ("rec_src_o", "cap_o", None, &["spn_other"][..]),
        ] {
            connection
                .execute(
                    "INSERT INTO knowledge_source_captures (record_id, capture_id, source_id,
                       received_at_ms, coverage, authorship, created_at_ms, publication_time_json,
                       origin_locator, provider_identity)
                     VALUES (?1, ?2, 'src', 1, 'metadata_only', 'publisher', 1, ?3, 'locator', 'provider')",
                    rusqlite::params![record, capture, publication],
                )
                .unwrap();
            for span in spans {
                connection
                    .execute(
                        "INSERT INTO knowledge_source_spans VALUES (?1, ?2, ?3, 'rep', '{}', 'digest', '', 1)",
                        rusqlite::params![record, span, capture],
                    )
                    .unwrap();
            }
        }
    }

    /// Each row's `body_json` is its snapshot object's canonical text.
    fn assert_bodies(connection: &Connection, snapshot_json: &str, context: &str) {
        let snapshot: Value = serde_json::from_str(snapshot_json).unwrap();
        for (table, key, column) in [
            ("knowledge_world_nodes", "nodes", "node_id"),
            ("knowledge_world_claims", "claims", "claim_id"),
        ] {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT {column}, body_json FROM {table} WHERE world_record_id = ?1"
                ))
                .unwrap();
            let stored: BTreeMap<String, String> = statement
                .query_map([WORLD], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let expected: BTreeMap<String, String> = snapshot[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| {
                    (
                        item["id"].as_str().unwrap().to_owned(),
                        canonical_string(item),
                    )
                })
                .collect();
            assert_eq!(stored, expected, "{context}: {table} bodies");
            for (id, body) in &stored {
                assert!(
                    snapshot_json.contains(body.as_str()),
                    "{context}: {id} is a byte range of the snapshot"
                );
            }
        }
    }

    fn run_seed(seed: u64) {
        let connection = scratch();
        let mut rng = Rng(seed);
        let mut serial = 0;
        let mut body = WorldSnapshotBody {
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            relation_vocabulary: Vec::new(),
            temporal: Default::default(),
        };
        let mut previous: Option<(String, String)> = None;
        for publication in 0..16 {
            for _ in 0..1 + rng.below(4) {
                step(&mut rng, &mut serial, &mut body);
            }
            body.temporal = temporal(&mut rng, &body);
            let next = snapshot(&mut rng, &body);
            let revision = format!("rev_{publication}");
            let context = format!("seed {seed} publication {publication} (replay with LOUPIST_WORLD_TABLES_SEED={seed})");
            match &previous {
                // Some publications rebuild, as a World with no stamp does.
                Some((_, payload)) if !rng.chance(15) => super::apply(
                    &connection,
                    WORLD,
                    OWNER,
                    &serde_json::from_str(payload).unwrap(),
                    &revision,
                    &serde_json::from_str(&next).unwrap(),
                    publication,
                )
                .unwrap(),
                _ => super::rebuild(
                    &connection,
                    WORLD,
                    OWNER,
                    &revision,
                    &serde_json::from_str(&next).unwrap(),
                    publication,
                )
                .unwrap(),
            }
            assert_eq!(
                contents(&connection, WORLD),
                rebuilt(&connection, WORLD, OWNER, &revision, &next),
                "{context}: the tables equal a rebuild row for row"
            );
            assert_bodies(&connection, &next, &context);
            previous = Some((revision, next));
        }
    }

    #[test]
    fn apply_equals_rebuild_over_seeded_publication_sequences() {
        let seeds: Vec<u64> = match std::env::var("LOUPIST_WORLD_TABLES_SEED") {
            Ok(seed) => vec![seed.parse().expect("a numeric seed")],
            Err(_) => (0..200).collect(),
        };
        for seed in seeds {
            run_seed(seed);
        }
    }

    #[test]
    fn evidence_names_the_owners_source_and_its_publication_time() {
        let connection = scratch();
        let evidence: Vec<Value> = ["spn_a1", "spn_b1", "spn_other", "spn_gone", "spn_a1"]
            .iter()
            .map(|span| serde_json::json!({"spanId": span, "role": "supports", "attribution": "filing"}))
            .collect();
        let snapshot = serde_json::json!({
            "annotations": [], "relationVocabulary": [],
            "nodes": [{"id": "n1", "name": "Banco del Sur", "aliases": [], "description": "",
                       "kind": "Organization", "sourceRole": "described", "properties": {}}],
            "claims": [{"id": "c1", "proposition": "Reports a figure", "attribution": "filing",
                        "relation": "REPORTS", "endpoints": [{"nodeId": "n1", "role": "subject"}],
                        "qualifiers": [], "status": "active", "recordedAtMs": null,
                        "publicationTime": null, "effectiveTime": null, "validAt": null,
                        "invalidAt": null, "expiredAt": null,
                        "evidence": evidence}],
        });
        super::rebuild(&connection, WORLD, OWNER, "rev_1", &snapshot, 5).unwrap();
        let mut statement = connection
            .prepare("SELECT span_id, source_record_id, publication_time FROM knowledge_world_claim_evidence ORDER BY span_id")
            .unwrap();
        let rows: Vec<(String, Option<String>, Option<String>)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let publication = r#"{"approximate":false,"precision":"date","value":"2026-02-03"}"#;
        assert_eq!(
            rows,
            vec![
                (
                    "spn_a1".into(),
                    Some("rec_src_a".into()),
                    Some(publication.into())
                ),
                ("spn_b1".into(), Some("rec_src_b".into()), None),
                ("spn_gone".into(), None, None),
                ("spn_other".into(), None, None),
            ]
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT revision_id, built_at_ms, counts_json FROM knowledge_world_tables_state",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?)),
                )
                .unwrap(),
            (
                "rev_1".into(),
                5,
                r#"{"claims":1,"endpoints":1,"evidence":4,"nodes":1}"#.into()
            )
        );
    }

    // --- Through publication -------------------------------------------------

    fn open_store() -> (tempfile::TempDir, KnowledgeStore) {
        let directory = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        (directory, store)
    }

    fn node(id: &str, name: &str) -> GraphNode {
        GraphNode {
            id: id.into(),
            name: name.into(),
            aliases: Vec::new(),
            description: String::new(),
            kind: "Organization".into(),
            source_role: "described".into(),
            properties: BTreeMap::new(),
        }
    }

    fn claim(id: &str, from: &str, to: &str, span: Option<&str>) -> GraphClaim {
        GraphClaim {
            id: id.into(),
            proposition: format!("{from} supplies {to}"),
            attribution: "filing".into(),
            relation: "SUPPLIES".into(),
            endpoints: vec![
                ClaimEndpoint {
                    node_id: from.into(),
                    role: "supplier".into(),
                },
                ClaimEndpoint {
                    node_id: to.into(),
                    role: "customer".into(),
                },
            ],
            qualifiers: Vec::new(),
            evidence: span
                .map(|span| EvidenceBinding {
                    span_id: span.into(),
                    role: BindingRole::Supports,
                    attribution: "filing".into(),
                    figure_check: None,
                    passage: None,
                })
                .into_iter()
                .collect(),
            status: ClaimStatus::Active,
            recorded_at_ms: Some(1),
            publication_time: None,
            effective_time: None,
            valid_at: None,
            invalid_at: None,
            expired_at: None,
        }
    }

    fn seal(
        store: &KnowledgeStore,
        world: &str,
        expected: Option<&str>,
        actor: &str,
        nodes: Vec<GraphNode>,
        claims: Vec<GraphClaim>,
        dependencies: Vec<EvidenceRevision>,
    ) -> WorldRevision {
        store
            .transact(|write| {
                super::super::world::seal_world_with_actor(
                    write.tx,
                    SealWorld {
                        loupist_id: OWNER.into(),
                        record_id: world.into(),
                        expected_revision_id: expected.map(str::to_owned),
                        at_ms: 10,
                        nodes: nodes.clone(),
                        claims: claims.clone(),
                        annotations: Vec::new(),
                        dependencies: dependencies.clone(),
                    },
                    actor,
                    None,
                    None,
                    &[],
                )
            })
            .unwrap()
    }

    fn new_world(store: &KnowledgeStore) -> String {
        store
            .create_record(CreateRecord {
                loupist_id: OWNER.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap()
            .record_id
    }

    /// The head's stamp and whether the tables equal a rebuild of its snapshot.
    fn state(write: &KnowledgeWrite<'_>, world: &str) -> (Option<String>, String, bool) {
        let head: String = write
            .tx
            .query_row(
                "SELECT revision_id FROM knowledge_record_heads WHERE record_id = ?1",
                [world],
                |row| row.get(0),
            )
            .unwrap();
        let snapshot: String = write
            .tx
            .query_row(
                "SELECT snapshot_json FROM knowledge_world_snapshots WHERE revision_id = ?1",
                [&head],
                |row| row.get(0),
            )
            .unwrap();
        let stamp = super::stamp(write.tx, world)
            .unwrap()
            .map(|s| s.revision_id);
        let equal = contents(write.tx, world) == rebuilt(write.tx, world, OWNER, &head, &snapshot);
        (stamp, head, equal)
    }

    #[test]
    fn publication_moves_the_stamp_and_a_failed_build_still_publishes_unstamped() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let first = seal(
            &store,
            &world,
            None,
            "user",
            vec![node("n1", "Northwind"), node("n2", "東邦精機")],
            vec![claim("c1", "n1", "n2", None)],
            Vec::new(),
        );
        let second = seal(
            &store,
            &world,
            Some(&first.revision_id),
            "user",
            vec![node("n1", "Northwind"), node("n3", "Banco del Sur")],
            vec![claim("c2", "n3", "n1", None)],
            Vec::new(),
        );
        store
            .read(|write| {
                assert_eq!(
                    state(write, &world),
                    (
                        Some(second.revision_id.clone()),
                        second.revision_id.clone(),
                        true
                    )
                );
                Ok(())
            })
            .unwrap();
        // Any failure inside the build: here, every claim row is refused.
        store
            .transact(|write| {
                write.tx.execute_batch(
                    "CREATE TEMP TRIGGER world_tables_injected BEFORE INSERT ON main.knowledge_world_claims
                     BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let third = seal(
            &store,
            &world,
            Some(&second.revision_id),
            "user",
            vec![node("n1", "Northwind"), node("n3", "Banco del Sur")],
            vec![claim("c2", "n3", "n1", None), claim("c3", "n1", "n3", None)],
            Vec::new(),
        );
        store
            .read(|write| {
                let head = super::super::revision::current_head(write.tx, &world)?;
                assert_eq!(
                    head,
                    Some(third.revision_id.clone()),
                    "the publication committed"
                );
                assert_eq!(
                    super::stamp(write.tx, &world)?,
                    None,
                    "the stamp is cleared"
                );
                assert!(
                    contents(write.tx, &world).is_empty(),
                    "no stale row is left"
                );
                Ok(())
            })
            .unwrap();
        store
            .transact(|write| {
                write
                    .tx
                    .execute_batch("DROP TRIGGER temp.world_tables_injected")?;
                Ok(())
            })
            .unwrap();
        let fourth = seal(
            &store,
            &world,
            Some(&third.revision_id),
            "user",
            vec![node("n1", "Northwind")],
            Vec::new(),
            Vec::new(),
        );
        store
            .read(|write| {
                assert_eq!(
                    state(write, &world),
                    (
                        Some(fourth.revision_id.clone()),
                        fourth.revision_id.clone(),
                        true
                    ),
                    "an unstamped World is rebuilt at its next publication"
                );
                Ok(())
            })
            .unwrap();
    }

    fn retain(store: &KnowledgeStore, bytes: &[u8], chat: Option<&str>) -> RetainedSource {
        store
            .retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: OWNER.into(),
                at_ms: 2,
                title: "Annual report".into(),
                source_class: SourceClass::PublisherDocument,
                origin_locator: "https://example.test/report".into(),
                provider_identity: "example-publisher".into(),
                authorship: Authorship::Publisher,
                coverage: Coverage::IncludedFull,
                origin_chat_id: chat.map(str::to_owned),
                request_ref: None,
                declared_digest: None,
                publication_time: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: "doc-report".into(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: bytes.to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: bytes.len() as u64,
                    },
                    context_note: "exact retained range".into(),
                }),
            })
            .unwrap()
    }

    #[test]
    fn memory_reset_and_owner_erasure_remove_the_rows() {
        let (_directory, store) = open_store();
        store
            .transact(|write| {
                write.tx.execute_batch(
                    "CREATE TABLE IF NOT EXISTS app_settings(id TEXT PRIMARY KEY, data_json TEXT NOT NULL)",
                )?;
                Ok(())
            })
            .unwrap();
        let own = retain(&store, b"Research the Loupist saved", Some("chat-research"));
        let world = new_world(&store);
        let dependencies = vec![EvidenceRevision {
            record_id: own.record_id.clone(),
            revision_digest: own.revision_digest.clone(),
            role: DependencyRole::WorldSource,
        }];
        let nodes = vec![node("user-a", "User A"), node("user-b", "User B")];
        let first = seal(
            &store,
            &world,
            None,
            "user",
            nodes.clone(),
            vec![claim(
                "user-claim",
                "user-a",
                "user-b",
                own.span_id.as_deref(),
            )],
            dependencies.clone(),
        );
        let mut more = nodes;
        more.extend([node("own-a", "Own A"), node("own-b", "Own B")]);
        seal(
            &store,
            &world,
            Some(&first.revision_id),
            "loupist",
            more,
            vec![
                claim("user-claim", "user-a", "user-b", own.span_id.as_deref()),
                claim("owned", "own-a", "own-b", None),
            ],
            dependencies,
        );
        let claims = |write: &KnowledgeWrite<'_>| -> Vec<String> {
            let mut statement = write
                .tx
                .prepare("SELECT claim_id FROM knowledge_world_claims ORDER BY claim_id")
                .unwrap();
            let ids = statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            ids
        };
        store
            .read(|write| {
                assert_eq!(claims(write), ["owned", "user-claim"]);
                let source: String = write.tx.query_row(
                    "SELECT source_record_id FROM knowledge_world_claim_evidence WHERE claim_id = 'user-claim'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(source, own.record_id);
                Ok(())
            })
            .unwrap();
        let counts = store
            .read(|write| super::super::memory_reset::preview(write.tx, OWNER))
            .unwrap();
        store
            .transact(|write| {
                super::super::memory_reset::reset(write.tx, write.blobs, OWNER, &counts, 20)
            })
            .unwrap();
        store
            .read(|write| {
                assert_eq!(
                    claims(write),
                    ["user-claim"],
                    "the reset claim's row is gone"
                );
                let (stamp, head, equal) = state(write, &world);
                assert_eq!(stamp.as_deref(), Some(head.as_str()));
                assert!(equal);
                Ok(())
            })
            .unwrap();
        store
            .transact(|write| super::super::erase_loupist_private(write.tx, OWNER))
            .unwrap();
        store
            .read(|write| {
                for table in super::TABLES {
                    let count: i64 = write.tx.query_row(
                        &format!("SELECT count(*) FROM {table}"),
                        [],
                        |row| row.get(0),
                    )?;
                    assert_eq!(count, 0, "{table}");
                }
                Ok(())
            })
            .unwrap();
    }
}
