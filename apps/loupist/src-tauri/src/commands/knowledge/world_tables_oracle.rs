//! The World tables oracle (master plan 9.9, proof of phase 1).
//!
//! Reference, from the design: the Knowledge 14 tables are a projection of
//! each World's head snapshot. On the cutoff oracle's generator
//! ([`super::as_of_oracle`]), after the publications, Lens filing, recaptures
//! and Memory reset of a seed and after a table repair:
//! - T1: the tables equal a fresh rebuild from the head snapshot, stamped at
//!   the head.
//! - T2: every reader moved to the tables returns byte-equal results from the
//!   tables and from the snapshot (the test switch forces the snapshot), and
//!   with the World stamped at its head it did take the tables.
//! - T3: with the stamp at a revision that is not the head, or with no stamp,
//!   each moved reader takes the snapshot and still returns the same bytes.
//!
//! Seeds follow the cutoff oracle: `LOUPIST_ORACLE_SEEDS` (default 200) or
//! one `LOUPIST_ORACLE_SEED`. A failure prints each failing seed and its World.
use serde_json::{json, Value};

use super::as_of_oracle::{
    build, first_difference, for_each_seed, normalize, run_tool, Built, Spec, LOUPIST, SEARCH_WORD,
};
use crate::broker::ToolMethod;
use crate::knowledge::world_changes::{world_read_path as path, WorldReader};
use crate::knowledge::world_tables;

/// One entry point of a moved reader: its name, the reader it reaches, and
/// what it returns, serialized; `None` when this World gives it nothing to read.
struct Row {
    name: &'static str,
    reader: WorldReader,
    read: Read,
}

type Read = Box<dyn Fn(&Built) -> Option<String>>;

fn row(
    name: &'static str,
    reader: WorldReader,
    read: impl Fn(&Built) -> Option<String> + 'static,
) -> Row {
    Row {
        name,
        reader,
        read: Box::new(read),
    }
}

/// Every reader that may read the tables. A new one fails to compile here
/// until it has a row in [`rows`].
fn every_reader() -> Vec<WorldReader> {
    let all = [
        WorldReader::LensPage,
        WorldReader::ChangeFeed,
        WorldReader::CentreNode,
        WorldReader::WorldQuery,
        WorldReader::Map,
        WorldReader::SearchHits,
    ];
    for reader in all {
        match reader {
            WorldReader::LensPage
            | WorldReader::ChangeFeed
            | WorldReader::CentreNode
            | WorldReader::WorldQuery
            | WorldReader::Map
            | WorldReader::SearchHits => {}
        }
    }
    all.to_vec()
}

fn serialized<T: serde::Serialize, E: std::fmt::Debug>(result: Result<T, E>) -> String {
    match result {
        Ok(value) => serde_json::to_string(&value).unwrap(),
        Err(error) => format!("error: {error:?}"),
    }
}

/// Every entry point of a moved reader.
fn rows() -> Vec<Row> {
    let mut rows = vec![row("knowledge_lens_read", WorldReader::LensPage, |built| {
        let lens = built.lens.as_ref()?;
        Some(serialized(super::lens_read(
            &built.state,
            serde_json::from_value(json!({"loupistId": LOUPIST, "recordId": lens})).unwrap(),
        )))
    })];
    for (bridge, model, axis) in [
        (
            "knowledge_world_changes.recorded",
            "world_changes.recorded",
            "recorded",
        ),
        (
            "knowledge_world_changes.published",
            "world_changes.published",
            "published",
        ),
    ] {
        rows.push(row(bridge, WorldReader::ChangeFeed, move |built| {
            Some(serialized(super::world_changes::read_world_changes(
                &built.state,
                serde_json::from_value(json!({
                    "loupistId": LOUPIST, "since": "2025-12-01", "axis": axis, "limit": 50,
                }))
                .unwrap(),
            )))
        }));
        rows.push(row(model, WorldReader::ChangeFeed, move |built| {
            Some(tool(
                built,
                ToolMethod::WorldChanges,
                json!({"since": "2025-12-01", "axis": axis, "limit": 50}),
            ))
        }));
    }
    rows.push(row(
        "world_changes.between",
        WorldReader::ChangeFeed,
        |built| {
            let mut sources = built.sources.values();
            let (from, to) = (sources.next()?, sources.next()?);
            Some(tool(
                built,
                ToolMethod::WorldChanges,
                json!({"between": {"to": to.record_id, "from": from.record_id}}),
            ))
        },
    ));
    // Each node, a filtered and a paged neighbourhood, and an unknown centre.
    for (name, extra) in [
        ("knowledge_world_query.centre", json!({})),
        (
            "knowledge_world_query.centre filtered",
            json!({"kinds": ["person"], "search": "ledger"}),
        ),
        (
            "knowledge_world_query.centre paged",
            json!({"edgeLimit": 1}),
        ),
    ] {
        rows.push(row(name, WorldReader::CentreNode, move |built| {
            let mut pages = Vec::new();
            for node in ["node-c0", "node-c1", "node-p0", "node-p1", "node-missing"] {
                let mut query = json!({
                    "loupistId": LOUPIST, "recordId": built.world, "revisionId": "",
                    "centerNodeId": node,
                });
                query
                    .as_object_mut()
                    .unwrap()
                    .extend(extra.as_object().unwrap().clone());
                pages.push(serialized(super::world_query(
                    &built.state,
                    serde_json::from_value(query).unwrap(),
                )));
            }
            Some(pages.join("\n"))
        }));
    }
    rows.push(row("knowledge_map", WorldReader::Map, |built| {
        Some(serialized(super::map(
            &built.state,
            crate::knowledge::KnowledgeMapQuery {
                loupist_id: LOUPIST.into(),
                max_nodes: None,
                as_of: None,
            },
        )))
    }));
    rows.push(row("world_search.hits", WorldReader::SearchHits, |built| {
        Some(tool(
            built,
            ToolMethod::WorldSearch,
            json!({"query": SEARCH_WORD}),
        ))
    }));
    rows.push(row("world_read.centre", WorldReader::CentreNode, |built| {
        Some(tool(
            built,
            ToolMethod::WorldRead,
            json!({"scope": "world", "recordId": built.world, "centerNodeId": "node-c0"}),
        ))
    }));
    rows.push(row("knowledge_world_query.search", WorldReader::WorldQuery, |built| {
        let mut pages = Vec::new();
        for query in [
            json!({"loupistId": LOUPIST, "recordId": built.world, "revisionId": "", "search": SEARCH_WORD, "nodeLimit": 8, "edgeLimit": 8}),
            json!({"loupistId": LOUPIST, "recordId": built.world, "revisionId": "", "search": "node-missing-xyz", "nodeLimit": 8}),
            json!({"loupistId": LOUPIST, "recordId": built.world, "revisionId": "", "kinds": ["person"], "nodeLimit": 8, "edgeLimit": 2}),
            json!({"loupistId": LOUPIST, "recordId": built.world, "revisionId": "", "edgeLimit": 2}),
        ] {
            pages.push(serialized(super::world_query(
                &built.state,
                serde_json::from_value(query).unwrap(),
            )));
        }
        Some(pages.join("\n"))
    }));
    rows.push(row("world_read.search", WorldReader::WorldQuery, |built| {
        Some(tool(
            built,
            ToolMethod::WorldRead,
            json!({"scope": "world", "recordId": built.world, "search": SEARCH_WORD, "nodeLimit": 8}),
        ))
    }));
    rows
}

/// A Memory read tool's result and the receipts it staged.
/// Ids minted per read (untrusted delimiters, evidence ids) are normalized as
/// the cutoff oracle normalizes them.
fn tool(built: &Built, method: ToolMethod, params: Value) -> String {
    let answer = run_tool(built, None, method, params);
    normalize(
        &json!({"result": answer.result, "receipts": answer.receipts}),
        &built.names,
    )
    .to_string()
}

fn head(built: &Built) -> (String, Option<String>, String) {
    super::with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
        let head: String = tx.query_row(
            "SELECT revision_id FROM knowledge_record_heads WHERE record_id = ?1",
            [&built.world],
            |row| row.get(0),
        )?;
        let snapshot: String = tx.query_row(
            "SELECT snapshot_json FROM knowledge_world_snapshots WHERE revision_id = ?1",
            [&head],
            |row| row.get(0),
        )?;
        Ok((
            head,
            world_tables::stamp(tx, &built.world)?.map(|stamp| stamp.revision_id),
            snapshot,
        ))
    })
    .unwrap()
}

/// T1: the rows equal a rebuild from the head snapshot, stamped at the head.
fn tables_equal_rebuild(built: &Built, context: &str) -> Result<(), String> {
    let (head, stamp, snapshot) = head(built);
    if stamp.as_deref() != Some(head.as_str()) {
        return Err(format!(
            "T1 {context}: the World is stamped at {stamp:?}, not its head"
        ));
    }
    super::with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
        let stored = world_tables::oracle::contents(tx, &built.world);
        let rebuilt = world_tables::oracle::rebuilt(tx, &built.world, LOUPIST, &head, &snapshot);
        Ok(if stored == rebuilt {
            Ok(())
        } else {
            let first = stored
                .iter()
                .zip(&rebuilt)
                .find(|(left, right)| left != right)
                .map_or_else(
                    || format!("{} rows, a rebuild writes {}", stored.len(), rebuilt.len()),
                    |(left, right)| format!("{left:?} != {right:?}"),
                );
            Err(format!(
                "T1 {context}: the tables differ from a rebuild: {first}"
            ))
        })
    })
    .unwrap()
}

fn difference(left: &str, right: &str) -> String {
    match (
        serde_json::from_str::<Value>(left),
        serde_json::from_str::<Value>(right),
    ) {
        (Ok(left), Ok(right)) => {
            first_difference(&left, &right, "").unwrap_or_else(|| "the bytes differ".into())
        }
        _ => format!("{left} != {right}"),
    }
}

/// A Lens section that a read finds superseded is dated by the read's clock:
/// those dates are the same on both paths, but not to the millisecond.
fn clock_free(text: &str, started_ms: i64) -> String {
    fn walk(value: &mut Value, started_ms: i64) {
        match value {
            Value::Object(object) => {
                for (key, item) in object.iter_mut() {
                    if key == "sinceMs" && item.as_i64().is_some_and(|at| at >= started_ms) {
                        *item = json!("read time");
                    } else {
                        walk(item, started_ms);
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| walk(item, started_ms)),
            _ => {}
        }
    }
    match serde_json::from_str::<Value>(text) {
        Ok(mut value) => {
            walk(&mut value, started_ms);
            value.to_string()
        }
        Err(_) => text.to_owned(),
    }
}

/// T2 or T3: each row's tables answer is the snapshot's, and its reader took
/// the tables exactly when `stamped`.
fn readers_agree(built: &Built, stamped: bool, context: &str) -> Vec<String> {
    let mut failures = Vec::new();
    for Row { name, reader, read } in rows() {
        let started = crate::local_time::now().timestamp_millis();
        let (snapshot, consulted) = path::decisions(&built.world, || {
            path::on_snapshot(&built.world, || read(built))
        });
        let Some(snapshot) = snapshot else {
            continue;
        };
        let (answer, taken) = path::decisions(&built.world, || read(built));
        let snapshot = clock_free(&snapshot, started);
        let answer = clock_free(&answer.unwrap_or_default(), started);
        if answer != snapshot {
            failures.push(format!(
                "{context} {name}: the tables answer differs from the snapshot: {}",
                difference(&answer, &snapshot)
            ));
        }
        // A read that returned before it looked at World decided nothing.
        if !consulted.iter().any(|(decided, _)| *decided == reader) {
            continue;
        }
        let took = taken
            .iter()
            .any(|(decided, mirrored)| *decided == reader && *mirrored);
        if took {
            TOOK_TABLES.lock().unwrap().insert(reader);
        }
        if stamped && !took {
            failures.push(format!(
                "{context} {name}: stamped at the head, it read the snapshot"
            ));
        }
        if !stamped && took {
            failures.push(format!(
                "{context} {name}: not stamped at the head, it read the tables"
            ));
        }
    }
    failures
}

/// The readers that took the tables on some seed: each moved reader must.
static TOOK_TABLES: std::sync::Mutex<std::collections::BTreeSet<WorldReader>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

fn restamp(built: &Built, sql: &str) {
    super::with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
        tx.execute(sql, [&built.world])?;
        Ok(())
    })
    .unwrap();
}

fn check(built: &Built, context: &str) -> Vec<String> {
    let mut failures = Vec::new();
    if let Err(found) = tables_equal_rebuild(built, context) {
        failures.push(found);
    }
    failures.extend(readers_agree(built, true, &format!("T2 {context}")));
    restamp(
        built,
        "UPDATE knowledge_world_tables_state SET revision_id = 'rev_not_the_head' WHERE world_record_id = ?1",
    );
    failures.extend(readers_agree(
        built,
        false,
        &format!("T3 {context} stale stamp"),
    ));
    restamp(
        built,
        "DELETE FROM knowledge_world_tables_state WHERE world_record_id = ?1",
    );
    failures.extend(readers_agree(
        built,
        false,
        &format!("T3 {context} no stamp"),
    ));
    // Repair from the same sealed bytes a subsequent publication can rebuild.
    let (head, _, snapshot) = head(built);
    super::with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
        world_tables::rebuild(
            tx,
            &built.world,
            LOUPIST,
            &head,
            &serde_json::from_str(&snapshot)?,
            1,
        )
    })
    .unwrap();
    if let Err(found) = tables_equal_rebuild(built, &format!("{context} after repair")) {
        failures.push(found);
    }
    failures.extend(readers_agree(
        built,
        true,
        &format!("T2 {context} after repair"),
    ));
    failures
}

#[test]
fn t1_t3_moved_readers_answer_the_same_from_the_tables_and_the_snapshot() {
    for_each_seed("tables", |seed| {
        let spec = Spec::generate(seed);
        let mut failures = check(&build(&spec, &spec.plan()), "full World");
        // A shorter sequence of the same publications, as each cutoff's
        // prefix World reads them.
        if let Some(cutoff) = spec.cutoffs.first() {
            failures.extend(check(
                &build(&spec, &spec.prefix_plan(*cutoff)),
                &format!("prefix World {cutoff}"),
            ));
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("\n"))
        }
    });
    let took = TOOK_TABLES.lock().unwrap();
    for reader in every_reader() {
        assert!(
            took.contains(&reader),
            "{reader:?} never read the World tables"
        );
        assert!(
            rows().iter().any(|row| row.reader == reader),
            "{reader:?} has no row"
        );
    }
}
/// The benchmark of 9.9, on this host. One command, one line per measure:
///
/// `cargo test --release --manifest-path apps/loupist/src-tauri/Cargo.toml --lib
/// world_tables_benchmark -- --ignored --nocapture --test-threads=1`
///
/// A seeded World of 10,000 claims and 1,500 nodes; each line gives the median
/// over the runs on the snapshot path and on the tables path, and the target.
#[test]
#[ignore = "benchmark: run it on purpose, in release"]
fn world_tables_benchmark() {
    bench::run();
}

mod bench {
    use std::collections::BTreeMap;
    use std::time::Instant;

    use serde_json::{json, Value};

    use super::super::as_of_oracle::{knowledge, Rng, LOUPIST};
    use super::path;
    use crate::app::AppState;
    use crate::knowledge::lens_page::{
        Basis, BasisRef, FilingOrigin, LensOp, PageDelta, PageKind, PageTarget, SectionKey,
    };
    use crate::knowledge::{
        Authorship, BindingRole, ClaimEndpoint, ClaimStatus, Coverage, CreateRecord,
        EvidenceBinding, GraphClaim, GraphNode, KnowledgeStore, RecordKind, RepresentationRole,
        RetainMaterial, RetainNewSource, SealWorld, Selector, SourceClass, TimePoint,
        TimePrecision,
    };

    const NODES: usize = 1_500;
    const CLAIMS: usize = 10_000;
    const SOURCES: usize = 40;
    const PUBLICATIONS: usize = 7;
    const RUNS: usize = 15;
    /// A node with many claims, as a large company is in a real World.
    const HUB_CLAIMS: usize = 400;

    /// Fictional names from several markets and scripts.
    const STEMS: &[&str] = &[
        "Northwind",
        "Lumière",
        "東邦",
        "Ålesund",
        "Banco del Sur",
        "Mumbai Freight",
        "삼한",
        "Kaapstad",
        "Vltava",
        "Sahel",
        "Tasman",
        "Llanura",
    ];
    const SUFFIXES: &[&str] = &[
        "AS",
        "S.A.",
        "株式会社",
        "Ltd",
        "GmbH",
        "a.s.",
        "Pty Ltd",
        "S.A.B.",
    ];
    const RELATIONS: &[&str] = &["SUPPLIES", "COMPETES_WITH", "OWNS", "CFO_OF", "REPORTS"];

    fn node(index: usize, rng: &mut Rng) -> GraphNode {
        GraphNode {
            id: format!("node-{index:05}"),
            name: format!("{} {} {index}", rng.pick(STEMS), rng.pick(SUFFIXES)),
            aliases: Vec::new(),
            description: format!("A fictional company, number {index}."),
            kind: if index.is_multiple_of(5) {
                "person"
            } else {
                "company"
            }
            .into(),
            source_role: "subject".into(),
            properties: Default::default(),
        }
    }

    fn day(rng: &mut Rng) -> TimePoint {
        TimePoint {
            precision: TimePrecision::Date,
            value: Some(format!(
                "20{:02}-{:02}-{:02}",
                20 + rng.below(6),
                1 + rng.below(12),
                1 + rng.below(28)
            )),
            approximate: false,
        }
    }

    fn claim(serial: usize, rng: &mut Rng, spans: &[String]) -> GraphClaim {
        let from = if serial < HUB_CLAIMS {
            1
        } else {
            rng.below(NODES)
        };
        let mut to = rng.below(NODES);
        if to == from {
            to = (to + 1) % NODES;
        }
        GraphClaim {
            id: format!("claim-{serial:06}"),
            proposition: format!("Statement {serial} of a fictional filing."),
            attribution: "filing".into(),
            relation: rng.pick(RELATIONS).to_string(),
            endpoints: vec![
                ClaimEndpoint {
                    node_id: format!("node-{from:05}"),
                    role: "subject".into(),
                },
                ClaimEndpoint {
                    node_id: format!("node-{to:05}"),
                    role: "object".into(),
                },
            ],
            qualifiers: Vec::new(),
            evidence: (0..1 + rng.below(2))
                .map(|_| EvidenceBinding {
                    span_id: rng.pick(spans).clone(),
                    role: BindingRole::Supports,
                    attribution: "filing".into(),
                    figure_check: None,
                    passage: None,
                })
                .collect(),
            status: ClaimStatus::Active,
            recorded_at_ms: Some(1_750_000_000_000 + serial as i64),
            publication_time: Some(day(rng)),
            effective_time: None,
            valid_at: rng.chance(1, 2).then(|| day(rng)),
            invalid_at: rng.chance(1, 10).then(|| day(rng)),
            expired_at: None,
        }
    }

    fn spans(store: &KnowledgeStore) -> Vec<String> {
        (0..SOURCES)
            .map(|index| {
                let bytes = format!("Fictional filing {index} with figures.").into_bytes();
                let end = bytes.len() as u64;
                store
                    .retain_new_source(RetainNewSource {
                        origin: None,
                        loupist_id: LOUPIST.into(),
                        at_ms: 10 + index as i64,
                        title: format!("Filing {index}"),
                        source_class: SourceClass::PublisherDocument,
                        origin_locator: format!("https://filings.example.test/{index}"),
                        provider_identity: "fixture".into(),
                        authorship: Authorship::Publisher,
                        coverage: Coverage::IncludedFull,
                        origin_chat_id: None,
                        request_ref: None,
                        declared_digest: None,
                        material: Some(RetainMaterial {
                            media_type: "text/plain".into(),
                            role: RepresentationRole::Original,
                            document_id: format!("doc-{index}"),
                            parser_version: None,
                            parent_representation_id: None,
                            input_span_ids: Vec::new(),
                            selector: Selector::ByteRange { start: 0, end },
                            context_note: "Filing".into(),
                            bytes,
                        }),
                        publication_time: None,
                    })
                    .unwrap()
                    .span_id
                    .unwrap()
            })
            .collect()
    }

    fn median(mut runs: Vec<f64>) -> f64 {
        runs.sort_by(f64::total_cmp);
        runs[runs.len() / 2]
    }

    fn timed(mut read: impl FnMut()) -> f64 {
        read();
        median(
            (0..RUNS)
                .map(|_| {
                    let started = Instant::now();
                    read();
                    started.elapsed().as_secs_f64() * 1_000.0
                })
                .collect(),
        )
    }

    fn cold(state: &AppState, read: impl FnOnce()) -> f64 {
        super::super::with_loupist_knowledge(state, LOUPIST, |tx, _| {
            tx.flush_prepared_statement_cache();
            tx.execute_batch("PRAGMA shrink_memory")?;
            Ok(())
        })
        .unwrap();
        let started = Instant::now();
        read();
        started.elapsed().as_secs_f64() * 1_000.0
    }

    fn compare(
        state: &AppState,
        world: &str,
        head: &str,
        measure: &str,
        target: &str,
        read: impl Fn() -> String,
    ) {
        let started = crate::local_time::now().timestamp_millis();
        let mut tables = String::new();
        let cold_tables = cold(state, || tables = read());
        let mut snapshot = String::new();
        let cold_snapshot = cold(state, || snapshot = path::on_snapshot(world, &read));
        let tables = super::clock_free(&tables, started);
        assert_eq!(super::clock_free(&snapshot, started), tables);
        let warm_tables = timed(|| {
            read();
        });
        let warm_snapshot = timed(|| {
            path::on_snapshot(world, &read);
        });
        let stamp = |revision: &str| {
            super::super::with_loupist_knowledge(state, LOUPIST, |tx, _| {
                tx.execute("UPDATE knowledge_world_tables_state SET revision_id = ?1 WHERE world_record_id = ?2",
                    [revision, world])?;
                Ok(())
            }).unwrap();
        };
        stamp("rev_stale");
        let mut stale = String::new();
        let cold_stale = cold(state, || stale = read());
        assert_eq!(super::clock_free(&stale, started), tables);
        let warm_stale = timed(|| {
            read();
        });
        stamp(head);
        println!(
            "world_tables_bench {measure} warm ms tables={warm_tables:.2} forced={warm_snapshot:.2} stale={warm_stale:.2}; cold SQLite-cache ms tables={cold_tables:.2} forced={cold_snapshot:.2} stale={cold_stale:.2}; target {target}"
        );
    }

    fn plans(state: &AppState, world: &str, node: &str, claims: usize) {
        super::super::with_loupist_knowledge(state, LOUPIST, |tx, _| {
            for (label, sql, node) in [
                ("centre endpoint selection", crate::knowledge::world_changes::BENCH_CLAIMS_TOUCHING, Some(node)),
                (
                    "reference IN subquery",
                    "SELECT claim.body_json FROM knowledge_world_claims claim
         WHERE claim.world_record_id = ?1 AND claim.claim_id IN (
           SELECT endpoint.claim_id FROM knowledge_world_claim_endpoints endpoint
           WHERE endpoint.world_record_id = ?1 AND endpoint.node_id = ?2
         )
         ORDER BY claim.claim_id",
                    Some(node),
                ),
                ("whole-World claim count", "SELECT count(*) FROM knowledge_world_claims WHERE world_record_id = ?1", None),
                ("whole-World node count", "SELECT count(*) FROM knowledge_world_nodes WHERE world_record_id = ?1", None),
            ] {
                let args = std::iter::once(world).chain(node).collect::<Vec<_>>();
                let params = || rusqlite::params_from_iter(args.iter().copied());
                let mut explain = tx.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                let plan = explain.query_map(params(), |row| row.get::<_, String>(3))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let mut statement = tx.prepare_cached(sql)?;
                let elapsed = timed(|| {
                    let mut rows = statement.query(params()).unwrap();
                    while let Some(row) = rows.next().unwrap() {
                        std::hint::black_box(row.get_ref(0).unwrap());
                    }
                });
                println!("world_tables_bench size={claims} {label} SQL-only median ms={elapsed:.3} plan={plan:?}");
            }
            Ok(())
        }).unwrap();
    }

    fn write_plans(state: &AppState, world: &str) {
        super::super::with_loupist_knowledge(state, LOUPIST, |tx, _| {
            for table in [
                "knowledge_world_claims",
                "knowledge_world_claim_endpoints",
                "knowledge_world_claim_evidence",
            ] {
                let mut explain = tx.prepare(&format!(
                    "EXPLAIN QUERY PLAN DELETE FROM {table} WHERE world_record_id = ?1 AND claim_id = ?2"
                ))?;
                let plan = explain
                    .query_map([world, "claim-000000"], |row| row.get::<_, String>(3))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                println!("world_tables_bench delta DELETE {table} plan={plan:?}");
            }
            Ok(())
        })
        .unwrap();
    }

    fn seal(
        store: &KnowledgeStore,
        world: &str,
        head: &str,
        nodes: &[GraphNode],
        claims: &[GraphClaim],
        at_ms: i64,
    ) -> (String, f64, f64) {
        let started = Instant::now();
        let (revision, body_ms) = store
            .transact(|write| {
                let started = Instant::now();
                let revision = write.seal_world(SealWorld {
                    loupist_id: LOUPIST.into(),
                    record_id: world.into(),
                    expected_revision_id: Some(head.into()),
                    at_ms,
                    nodes: nodes.to_vec(),
                    claims: claims.to_vec(),
                    annotations: Vec::new(),
                    dependencies: Vec::new(),
                })?;
                Ok((
                    revision.revision_id,
                    started.elapsed().as_secs_f64() * 1_000.0,
                ))
            })
            .unwrap();
        (revision, body_ms, started.elapsed().as_secs_f64() * 1_000.0)
    }

    fn snapshot_of(state: &AppState, revision: &str) -> String {
        super::super::with_loupist_knowledge(state, LOUPIST, |tx, _| {
            Ok(tx.query_row(
                "SELECT snapshot_json FROM knowledge_world_snapshots WHERE revision_id = ?1",
                [revision],
                |row| row.get(0),
            )?)
        })
        .unwrap()
    }

    /// The table write of one publication (`apply` of its difference) and a
    /// full rebuild, timed inside a savepoint that is rolled back.
    fn table_write(
        state: &AppState,
        world: &str,
        previous: &Value,
        next: &Value,
    ) -> (f64, f64, f64, f64) {
        super::super::with_loupist_knowledge(state, LOUPIST, |tx, _| {
            tx.execute_batch("SAVEPOINT bench")?;
            let (plan_ms, write_ms) = crate::store::upgrade::knowledge_13_to_14::timed_apply(
                tx,
                world,
                LOUPIST,
                previous,
                "rev_bench",
                next,
                1,
            )?;
            tx.execute_batch("ROLLBACK TO bench; RELEASE bench; SAVEPOINT bench")?;
            let (old_plan, old_write) =
                crate::store::upgrade::knowledge_13_to_14::timed_reference_apply(
                    tx,
                    world,
                    LOUPIST,
                    previous,
                    "rev_bench",
                    next,
                    1,
                )?;
            tx.execute_batch("ROLLBACK TO bench; RELEASE bench; SAVEPOINT bench")?;
            let started = Instant::now();
            crate::knowledge::world_tables::rebuild(tx, world, LOUPIST, "rev_bench", next, 1)?;
            let rebuild_ms = started.elapsed().as_secs_f64() * 1_000.0;
            tx.execute_batch("ROLLBACK TO bench; RELEASE bench")?;
            Ok((plan_ms, write_ms, old_plan + old_write, rebuild_ms))
        })
        .unwrap()
    }

    pub(super) fn run() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_persistent_test(dir.path().join("app"));
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        crate::commands::tests::seed_profile(
            state.store.as_ref(),
            &crate::commands::tests::profile(LOUPIST, &workspace, 1),
        );
        let store = knowledge(&state);
        let mut rng = Rng::new(9_900);
        let spans = spans(&store);
        let mut nodes: Vec<GraphNode> = (0..NODES).map(|index| node(index, &mut rng)).collect();
        let mut claims: Vec<GraphClaim> = (0..CLAIMS)
            .map(|serial| claim(serial, &mut rng, &spans))
            .collect();
        let (world, empty) = store
            .transact(|write| {
                let record = write.create_record(CreateRecord {
                    loupist_id: LOUPIST.into(),
                    kind: RecordKind::World,
                    title: "World".into(),
                    at_ms: 2,
                })?;
                let sealed = write.seal_world(SealWorld {
                    loupist_id: LOUPIST.into(),
                    record_id: record.record_id.clone(),
                    expected_revision_id: None,
                    at_ms: 3,
                    nodes: Vec::new(),
                    claims: Vec::new(),
                    annotations: Vec::new(),
                    dependencies: Vec::new(),
                })?;
                Ok((record.record_id, sealed.revision_id))
            })
            .unwrap();
        let small = seal(&store, &world, &empty, &nodes, &claims[..1_000], 99).0;
        plans(&state, &world, "node-00001", 1_000);
        let mut head = seal(&store, &world, &small, &nodes, &claims, 100).0;
        // Publications as a reading leaves them: some claims revised or
        // ended, a few replaced by new ones, a node renamed.
        let mut writes = Vec::new();
        let mut rebuilds = Vec::new();
        let mut reference_writes = Vec::new();
        let mut planning = Vec::new();
        let mut prior_decoding = Vec::new();
        let mut writes_with_decode = Vec::new();
        let mut delta_only = Vec::new();
        let mut publication_inclusive = Vec::new();
        let mut transaction_overhead = Vec::new();
        let mut serial = CLAIMS;
        for publication in 0..PUBLICATIONS {
            let previous_json = snapshot_of(&state, &head);
            for _ in 0..40 {
                let index = rng.below(claims.len());
                claims[index].proposition = format!("Revised in publication {publication}.");
                if rng.chance(1, 4) {
                    claims[index].invalid_at = Some(day(&mut rng));
                }
            }
            for _ in 0..10 {
                let index = rng.below(claims.len());
                claims[index] = claim(serial, &mut rng, &spans);
                serial += 1;
            }
            let renamed = rng.below(NODES);
            nodes[renamed].aliases = vec![format!("Alias {publication}")];
            let mut next_claims = claims.clone();
            next_claims.sort_by(|a, b| a.id.cmp(&b.id));
            claims = next_claims;
            let next = serde_json::to_value(crate::knowledge::WorldSnapshotBody {
                nodes: nodes.clone(),
                claims: claims.clone(),
                annotations: Vec::new(),
                relation_vocabulary: Vec::new(),
                temporal: Default::default(),
            })
            .unwrap();
            let started = Instant::now();
            let previous = serde_json::from_str(&previous_json).unwrap();
            let decode_ms = started.elapsed().as_secs_f64() * 1_000.0;
            let (plan_ms, write_ms, reference, rebuild) =
                table_write(&state, &world, &previous, &next);
            reference_writes.push(reference);
            prior_decoding.push(decode_ms);
            writes.push(plan_ms + write_ms);
            writes_with_decode.push(decode_ms + plan_ms + write_ms);
            planning.push(plan_ms);
            delta_only.push(write_ms);
            rebuilds.push(rebuild);
            let (revision, body_ms, total_ms) = seal(
                &store,
                &world,
                &head,
                &nodes,
                &claims,
                200 + publication as i64,
            );
            head = revision;
            publication_inclusive.push(total_ms);
            transaction_overhead.push(total_ms - body_ms);
        }
        // A page citing a dozen claims, some ended, in four sections.
        let cited: Vec<String> = (0..12)
            .map(|index| claims[index * 700].id.clone())
            .collect();
        let ops = cited
            .chunks(3)
            .enumerate()
            .map(|(index, ids)| LensOp::Put {
                key: SectionKey::new(&format!("section-{index}")).unwrap(),
                heading: format!("Section {index}"),
                markdown: "What the cited facts say.".into(),
                basis: Basis {
                    refs: ids
                        .iter()
                        .map(|claim_id| BasisRef::Claim {
                            claim_id: claim_id.clone(),
                        })
                        .collect(),
                    uncertainty: None,
                },
                expected: None,
            })
            .collect();
        let lens = store
            .transact(|write| {
                write.file(
                    LOUPIST,
                    &FilingOrigin::User {
                        chat_id: None,
                        message_id: None,
                    },
                    vec![PageDelta {
                        target: PageTarget::Create {
                            kind: PageKind::Method,
                            title: "Supply chain".into(),
                            anchors: Vec::new(),
                        },
                        ops,
                    }],
                    1_000,
                )
            })
            .unwrap()
            .remove(0)
            .record_id;
        let mut degrees = BTreeMap::<&str, usize>::new();
        for claim in &claims {
            for end in &claim.endpoints {
                *degrees.entry(end.node_id.as_str()).or_default() += 1;
            }
        }
        let mut by_degree: Vec<(&str, usize)> = degrees.into_iter().collect();
        by_degree.sort_by_key(|(id, degree)| (*degree, *id));
        let typical = by_degree[by_degree.len() / 2].0.to_owned();
        let hub = by_degree.last().unwrap().0.to_owned();
        let lens_read = || {
            serde_json::to_string(
                &super::super::lens_read(
                    &state,
                    serde_json::from_value(json!({"loupistId": LOUPIST, "recordId": lens}))
                        .unwrap(),
                )
                .unwrap(),
            )
            .unwrap()
        };
        let centre = |node: &str| {
            let node = node.to_owned();
            let state = &state;
            let world = &world;
            move || {
                serde_json::to_string(
                    &super::super::world_query(
                        state,
                        serde_json::from_value(json!({
                            "loupistId": LOUPIST, "recordId": world, "revisionId": "",
                            "centerNodeId": node,
                        }))
                        .unwrap(),
                    )
                    .unwrap(),
                )
                .unwrap()
            }
        };
        println!(
            "world_tables_bench world: {} nodes, {} claims, {SOURCES} Sources, {RUNS} runs per path",
            nodes.len(),
            claims.len()
        );
        println!("world_tables_bench typical centre plan");
        plans(&state, &world, &typical, CLAIMS);
        println!("world_tables_bench hub centre plan");
        plans(&state, &world, &hub, CLAIMS);
        write_plans(&state, &world);
        compare(
            &state,
            &world,
            &head,
            "lens_page_read",
            "under 150 ms",
            lens_read,
        );
        compare(
            &state,
            &world,
            &head,
            &format!(
                "centre typical ({} claims)",
                by_degree[by_degree.len() / 2].1
            ),
            "under 50 ms",
            centre(&typical),
        );
        compare(
            &state,
            &world,
            &head,
            &format!("centre hub ({} claims)", by_degree.last().unwrap().1),
            "under 50 ms",
            centre(&hub),
        );
        println!(
            "world_tables_bench breakdown median ms prior_json_decode={:.2} planning={:.2} delta_sql_stamp={:.2} table_update_with_prior_decode={:.2} publication_commit_inclusive={:.2} transaction_commit_overhead={:.2}",
            median(prior_decoding), median(planning), median(delta_only), median(writes_with_decode), median(publication_inclusive), median(transaction_overhead)
        );
        println!(
            "world_tables_bench table_write_per_publication: median {:.1} ms over {PUBLICATIONS} publications, full rebuild {:.1} ms, full canonical comparison baseline {:.1} ms (target under 100 ms)",
            median(writes),
            median(rebuilds),
            median(reference_writes),
        );
    }
}

/// Check the databases in a closed, disposable profile copy and run the
/// same upgrade the host uses. Inventory the DB and headed World counts
/// before entering the writable path. Release rehearsal runs this twice on
/// each copy and records the receipt by fixture ID.
#[test]
#[ignore = "rehearsal: set the disposable profile root and expected counts"]
fn world_tables_rehearsal() {
    let root = std::env::var_os("LOUPIST_WORLD_TABLES_PROFILE")
        .expect("set LOUPIST_WORLD_TABLES_PROFILE to a closed disposable copy");
    let expected = |name: &str| -> usize {
        std::env::var(name)
            .unwrap_or_else(|_| panic!("set {name} from the input manifest"))
            .parse()
            .expect("expected count must be numeric")
    };
    rehearsal::check(
        std::path::Path::new(&root),
        expected("LOUPIST_WORLD_TABLES_EXPECTED_DBS"),
        expected("LOUPIST_WORLD_TABLES_EXPECTED_WORLDS"),
    )
    .unwrap_or_else(|reason| panic!("{reason}"));
    if let Some(comparisons) = std::env::var_os("LOUPIST_WORLD_TABLES_PUBLIC_READS") {
        let catalog = std::path::Path::new(&root).join("reading-catalog");
        rehearsal::compare_release_reads(catalog, std::path::Path::new(&comparisons));
    }
}

mod rehearsal {
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};

    use rusqlite::{Connection, OpenFlags, OptionalExtension};

    use crate::knowledge::world_tables;

    type Result<T> = std::result::Result<T, &'static str>;

    struct Input {
        path: PathBuf,
        versions: (i64, i64),
        worlds: Vec<(String, String, String)>,
        backups: BTreeSet<String>,
        authority: String,
    }

    fn databases(directory: &Path) -> Result<Vec<PathBuf>> {
        let mut found = Vec::new();
        let mut pending = vec![directory.to_path_buf()];
        while let Some(folder) = pending.pop() {
            for entry in std::fs::read_dir(folder).map_err(|_| "unreadable directory")? {
                let entry = entry.map_err(|_| "unreadable directory entry")?;
                let kind = entry.file_type().map_err(|_| "unreadable file type")?;
                if kind.is_dir() {
                    pending.push(entry.path());
                } else if kind.is_file()
                    && matches!(
                        entry.file_name().to_str(),
                        Some("loupist.sqlite3" | "catalog.sqlite3")
                    )
                {
                    found.push(entry.path());
                }
            }
        }
        found.sort();
        Ok(found)
    }

    fn backup_names(database: &Path) -> Result<BTreeSet<String>> {
        let name = database
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("invalid database name")?;
        let prefix = format!("{name}.upgrade-backup-");
        let mut names = BTreeSet::new();
        for entry in std::fs::read_dir(database.parent().ok_or("missing parent")?)
            .map_err(|_| "unreadable backup directory")?
        {
            let entry = entry.map_err(|_| "unreadable backup entry")?;
            if entry
                .file_type()
                .map_err(|_| "unreadable backup type")?
                .is_file()
            {
                if let Some(name) = entry
                    .file_name()
                    .to_str()
                    .filter(|name| name.starts_with(&prefix))
                {
                    names.insert(name.to_owned());
                }
            }
        }
        Ok(names)
    }

    fn read_only(path: &Path) -> Result<Connection> {
        Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| "could not open database read-only")
    }

    fn versions(db: &Connection) -> Result<(i64, i64)> {
        let store = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| "unreadable store version")?;
        let knowledge = db
            .query_row(
                "SELECT version FROM knowledge_schema WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|_| "unreadable Knowledge version")?;
        Ok((store, knowledge))
    }

    fn headed_worlds(db: &Connection) -> Result<Vec<(String, String, String)>> {
        let mut statement = db
            .prepare(
                "SELECT record.record_id, record.owner_loupist_id, head.revision_id
             FROM knowledge_records record
             JOIN knowledge_record_heads head ON head.record_id = record.record_id
             WHERE record.kind = 'world' ORDER BY record.record_id",
            )
            .map_err(|_| "could not enumerate Worlds")?;
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .and_then(|rows| rows.collect())
            .map_err(|_| "could not enumerate World rows")
    }

    fn authority(db: &Connection, version: i64) -> Result<String> {
        use sha2::{Digest, Sha256};

        let mut queries = vec![
            "SELECT * FROM knowledge_record_revisions ORDER BY revision_id",
            "SELECT * FROM knowledge_world_snapshots ORDER BY snapshot_id",
        ];
        if version >= 12 {
            queries.push("SELECT * FROM knowledge_growth_events ORDER BY rowid");
        }
        if version == 12 {
            queries.push(
                "SELECT episode_id,loupist_id,world_record_id,job_id,sealed_revision_id,
                previous_revision_id,source_record_id,source_revision_id,span_id,chunk_index,
                chunk_count,char_start,char_end,reference_time,reference_basis,publication_json,
                model_json,changes_json,backfilled,created_at_ms
                FROM knowledge_world_episodes ORDER BY episode_id",
            );
        }
        if version >= 13 {
            queries.extend([
                "SELECT * FROM knowledge_world_episodes ORDER BY episode_id",
                "SELECT * FROM knowledge_world_reading_facts ORDER BY fact, episode_id",
            ]);
        }
        let mut hash = Sha256::new();
        for sql in queries {
            hash.update(sql);
            let mut statement = db.prepare(sql).map_err(|_| "unreadable authority table")?;
            let width = statement.column_count();
            let mut rows = statement
                .query([])
                .map_err(|_| "unreadable authority query")?;
            while let Some(row) = rows.next().map_err(|_| "unreadable authority row")? {
                for column in 0..width {
                    use rusqlite::types::ValueRef;
                    let value = row
                        .get_ref(column)
                        .map_err(|_| "unreadable authority field")?;
                    match value {
                        ValueRef::Null => hash.update([0]),
                        ValueRef::Integer(value) => {
                            hash.update([1]);
                            hash.update(value.to_be_bytes());
                        }
                        ValueRef::Real(value) => {
                            hash.update([2]);
                            hash.update(value.to_bits().to_be_bytes());
                        }
                        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
                            hash.update([if matches!(value, ValueRef::Text(_)) {
                                3
                            } else {
                                4
                            }]);
                            hash.update((bytes.len() as u64).to_be_bytes());
                            hash.update(bytes);
                        }
                    }
                }
            }
        }
        let digest = hash.finalize();
        Ok(hex::encode(digest))
    }

    fn inventory(path: PathBuf) -> Result<Input> {
        let db = read_only(&path)?;
        let versions = versions(&db)?;
        let worlds = headed_worlds(&db)?;
        let backups = backup_names(&path)?;
        let authority = authority(&db, versions.1)?;
        Ok(Input {
            path,
            versions,
            worlds,
            backups,
            authority,
        })
    }

    fn check_integrity(db: &Connection) -> Result<()> {
        let integrity: String = db
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(|_| "integrity check failed")?;
        if integrity != "ok" {
            return Err("database failed integrity check");
        }
        if db
            .prepare("PRAGMA foreign_key_check")
            .and_then(|mut statement| statement.exists([]))
            .map_err(|_| "could not check foreign keys")?
        {
            return Err("database has foreign-key violations");
        }
        Ok(())
    }

    fn check_world(
        db: &Connection,
        (world, owner, head): &(String, String, String),
    ) -> Result<(usize, String)> {
        let stamped = world_tables::stamp(db, world).map_err(|_| "unreadable World stamp")?;
        if stamped.as_ref().map(|stamp| &stamp.revision_id) != Some(head) {
            return Err("World is not stamped at its head");
        }
        let snapshot: Option<String> = db.query_row(
            "SELECT s.snapshot_json FROM knowledge_world_snapshots s
             JOIN knowledge_record_revisions r
               ON r.record_id = s.record_id AND r.revision_id = s.revision_id
             WHERE s.record_id = ?1 AND s.revision_id = ?2 AND s.snapshot_json = r.payload_json COLLATE BINARY
               AND s.revision_digest = r.revision_digest",
            [world, head],
            |row| row.get(0),
        ).optional().map_err(|_| "unreadable World heads")?;
        let snapshot = snapshot.ok_or("snapshot and revision payload are missing or divergent")?;
        let body = serde_json::from_str(&snapshot).map_err(|_| "unreadable snapshot")?;
        let stored = world_tables::oracle::contents(db, world);
        db.execute_batch("SAVEPOINT rehearsal")
            .map_err(|_| "could not start comparison")?;
        world_tables::rebuild(db, world, owner, head, &body, 0)
            .map_err(|_| "snapshot could not be projected")?;
        let rebuilt = world_tables::oracle::contents(db, world);
        db.execute_batch("ROLLBACK TO rehearsal; RELEASE rehearsal")
            .map_err(|_| "could not revert comparison")?;
        let digest = |rows: &_| crate::util::sha256(format!("{rows:?}").as_bytes());
        let stored_digest = digest(&stored);
        if stored != rebuilt {
            println!(
                "World row mismatch rows={}/{} sha256={}/{}",
                stored.len(),
                rebuilt.len(),
                stored_digest,
                digest(&rebuilt)
            );
            return Err("World rows differ from a fresh rebuild");
        }
        Ok((stored.len(), stored_digest))
    }

    fn check_database(input: &Input, number: usize) -> Result<()> {
        let current = (
            crate::store::STORE_SCHEMA_VERSION,
            crate::knowledge::KNOWLEDGE_SCHEMA_VERSION,
        );
        drop(crate::store::SqliteStore::open(&input.path).map_err(|_| "app upgrade failed")?);
        let source = read_only(&input.path)?;
        check_integrity(&source)?;
        if versions(&source)? != current || headed_worlds(&source)? != input.worlds {
            return Err("upgrade version or head inventory differed");
        }
        if authority(&source, input.versions.1)? != input.authority {
            return Err("authoritative revision, snapshot or reading rows changed");
        }
        let after = backup_names(&input.path)?;
        let new: Vec<_> = after.difference(&input.backups).collect();
        if input.versions != current {
            let [name] = new.as_slice() else {
                return Err("expected one pre-upgrade backup");
            };
            let path = input.path.with_file_name(name);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if path
                    .symlink_metadata()
                    .map_err(|_| "unreadable backup")?
                    .permissions()
                    .mode()
                    & 0o777
                    != 0o600
                {
                    return Err("pre-upgrade backup permissions differ from 0600");
                }
            }
            let backup = read_only(&path)?;
            if versions(&backup)? != input.versions || headed_worlds(&backup)? != input.worlds {
                return Err("backup version or head inventory differed");
            }
            check_integrity(&backup)?;
            if authority(&backup, input.versions.1)? != input.authority {
                return Err("backup authority differs from the original");
            }
        } else if after != input.backups {
            return Err("backup set changed on current-version open");
        }
        println!("DB {number} Store/Knowledge {:?} -> {current:?}, Worlds={}, backups={}->{}, integrity=ok",
            input.versions, input.worlds.len(), input.backups.len(), after.len());
        println!(
            "DB {number} pre-upgrade authority sha256={}",
            input.authority
        );
        let scratch = tempfile::tempdir().map_err(|_| "could not start scratch copy")?;
        let copy = scratch.path().join("copy.sqlite3");
        let mut db = Connection::open(copy).map_err(|_| "could not open scratch copy")?;
        let backup = rusqlite::backup::Backup::new(&source, &mut db)
            .map_err(|_| "could not prepare scratch copy")?;
        if backup
            .step(-1)
            .map_err(|_| "could not copy DB to scratch")?
            != rusqlite::backup::StepResult::Done
        {
            return Err("database was busy during the scratch copy");
        }
        drop(backup);
        for (index, world) in input.worlds.iter().enumerate() {
            let (rows, digest) = check_world(&db, world)?;
            println!(
                "DB {number} World {} rows={rows} sha256={digest}",
                index + 1
            );
        }
        Ok(())
    }

    pub(super) fn check(
        root: &Path,
        expected_dbs: usize,
        expected_worlds: usize,
    ) -> std::result::Result<(), String> {
        // Reject the live profile before any inventory, even if its path was
        // spelled through a symlink. Do not follow links during traversal.
        let root = root
            .canonicalize()
            .map_err(|_| "unreadable profile copy root")?;
        if std::env::var_os("HOME").is_some_and(|home| {
            let live = PathBuf::from(home).join(".loupist");
            root.starts_with(&live) || live.starts_with(&root)
        }) {
            return Err("rehearsal requires a disposable profile copy".into());
        }
        let paths = databases(&root)?;
        if paths.is_empty() || paths.len() != expected_dbs {
            return Err(format!(
                "database inventory expected={expected_dbs} actual={}",
                paths.len()
            ));
        }
        let inputs = paths
            .into_iter()
            .map(inventory)
            .collect::<Result<Vec<_>>>()?;
        let worlds: usize = inputs.iter().map(|input| input.worlds.len()).sum();
        if worlds != expected_worlds {
            return Err(format!(
                "World inventory expected={expected_worlds} actual={worlds}"
            ));
        }
        for (index, input) in inputs.iter().enumerate() {
            check_database(input, index + 1)
                .map_err(|reason| format!("DB {}: {reason}", index + 1))?;
        }
        Ok(())
    }

    // Optional, generated by the separate older-release test binary. The
    // fixture owns its catalog and retained blobs and is opened afresh each run.
    pub(super) fn compare_release_reads(catalog: PathBuf, comparisons: &Path) {
        let input = std::fs::read(comparisons).expect("read generated release comparisons");
        let reads: Vec<serde_json::Value> =
            serde_json::from_slice(&input).expect("decode release comparisons");
        assert_eq!(
            reads.len(),
            2,
            "expected live and dated release comparisons"
        );
        let state = crate::app::AppState::for_persistent_test(catalog);
        for (index, read) in reads.into_iter().enumerate() {
            let query =
                serde_json::from_value(read["query"].clone()).expect("decode release query");
            let view = super::super::world_query(&state, query)
                .unwrap_or_else(|_| panic!("release public read {} failed", index + 1));
            let actual = serde_json::to_value(view).expect("encode current World view");
            let expected = &read["expected"];
            let digest =
                |value: &serde_json::Value| crate::util::sha256(value.to_string().as_bytes());
            assert!(
                expected == &actual,
                "release public read {} disagrees sha256={}/{}",
                index + 1,
                digest(expected),
                digest(&actual)
            );
            println!(
                "release public read {} equal sha256={}",
                index + 1,
                digest(&actual)
            );
        }
        state.close_for_restart_test();
    }

    #[test]
    fn rehearsal_refuses_an_empty_tree_or_an_unexpected_inventory() {
        let directory = tempfile::tempdir().unwrap();
        assert!(check(directory.path(), 0, 0).is_err());
        let path = directory.path().join("catalog.sqlite3");
        drop(crate::store::SqliteStore::open(&path).unwrap());
        let bytes = std::fs::read(&path).unwrap();
        assert!(check(directory.path(), 1, 1).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        check(directory.path(), 1, 0).unwrap();
    }

    #[test]
    fn rehearsal_checks_frozen_k6_through_upgrade_reopen_and_a_bad_stamp() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("catalog.sqlite3");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(crate::store::upgrade::BASELINE_FIXTURE)
            .unwrap();
        let body = r#"{"nodes":[],"claims":[],"annotations":[]}"#;
        db.execute_batch(
            "INSERT INTO knowledge_records VALUES ('world','world','loupist-a','World',1);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO knowledge_record_revisions VALUES ('head','world','digest',?1,'[]',1)",
            [body],
        )
        .unwrap();
        db.execute(
            "INSERT INTO knowledge_record_heads VALUES ('world','head')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO knowledge_world_snapshots VALUES ('snapshot','world','head','digest',?1,1)",
            [body],
        ).unwrap();
        drop(db);

        check(directory.path(), 1, 1).unwrap();
        let before = std::fs::read(&path).unwrap();
        check(directory.path(), 1, 1).unwrap();
        assert_eq!(before, std::fs::read(&path).unwrap());
        let db = Connection::open(&path).unwrap();
        db.execute(
            "UPDATE knowledge_world_tables_state SET revision_id='stale'",
            [],
        )
        .unwrap();
        drop(db);
        assert!(check(directory.path(), 1, 1)
            .unwrap_err()
            .contains("not stamped"));
    }
}
