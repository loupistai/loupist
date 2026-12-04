// Use the production modules in this crate to time internal storage entry
// points without adding a public benchmarking API to the desktop library.
// Cargo also builds an example harness under --all-targets. Keep the storage
// test registrations in the desktop library's harness.
#![cfg(not(test))]
#![allow(dead_code, unused_imports)]

include!("../src/lib.rs");

// Admit the existing canonical encoder as a sibling of its dependencies.
#[allow(
    clippy::duplicate_mod,
    reason = "measure the production encoder without widening its visibility"
)]
#[path = "../src/knowledge/canonical.rs"]
mod canonical;
mod error {
    pub use crate::knowledge::{KnowledgeError, KnowledgeResult};
}
mod model {
    pub use crate::knowledge::{EvidenceRevision, RecordKind};
}
use knowledge::schema;

mod benchmark {
    use std::collections::{BTreeMap, HashMap, HashSet};
    use std::hint::black_box;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::time::Instant;

    use rusqlite::{params, Connection, OpenFlags};
    use serde::Serialize;
    use serde_json::{json, Value};

    use crate::commands::knowledge::as_of::{self, Cutoff};
    use crate::knowledge::{
        self, world_evidence, world_store, world_tables, AssertionLink, AssertionSources,
        AssertionWitness, Authorship, BindingRole, BlobStore, ClaimEndpoint, ClaimStatus, Coverage,
        DependencyRole, EvidenceBinding, EvidenceRevision, GraphClaim, GraphNode,
        KnowledgeMapQuery, KnowledgeStore, KnowledgeWrite, Qualifier, RepresentationRole,
        RetainMaterial, RetainNewSource, SealWorld, Selector, SourceClass, TimePoint,
        TimePrecision, TopicAnnotation, WorldGraphQuery, WorldSnapshotBody,
    };
    use crate::store::{
        upgrade::{self, knowledge_13_to_14},
        user_context::MapContext,
        SqliteStore,
    };

    type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
    const RUNS: usize = 5;
    const OWNER: &str = "world-bench";
    const WORLD: &str = "rec_00000000000000000000000000000001";
    const REVISION: &str = "rev_00000000000000000000000000000001";
    const AT: i64 = 1_735_689_600_000; // 2025-01-01 UTC
    const MB: f64 = 1_000_000.0;
    const KIB: f64 = 1024.0;
    const USAGE: &str =
        "world_bench --claims N --nodes M [--profile <folder copy>] [--assert-budgets]";

    #[derive(Default)]
    struct Options {
        claims: usize,
        nodes: usize,
        profile: Option<PathBuf>,
        assert_budgets: bool,
    }

    impl Options {
        fn parse() -> Result<Option<Self>> {
            let mut options = Self::default();
            let mut args = std::env::args_os().skip(1);
            while let Some(arg) = args.next() {
                match arg.to_str() {
                    Some("--help" | "-h") => return Ok(None),
                    Some("--claims") => options.claims = size(args.next())?,
                    Some("--nodes") => options.nodes = size(args.next())?,
                    Some("--profile") => {
                        options.profile = Some(args.next().ok_or("missing profile folder")?.into());
                    }
                    Some("--assert-budgets") => options.assert_budgets = true,
                    _ => return Err(USAGE.into()),
                }
            }
            if options.claims == 0 || options.nodes == 0 {
                return Err(USAGE.into());
            }
            Ok(Some(options))
        }
    }

    fn size(arg: Option<std::ffi::OsString>) -> Result<usize> {
        arg.and_then(|value| value.to_str()?.parse().ok())
            .ok_or_else(|| "expected a positive integer for claims or nodes".into())
    }

    fn output(program: &str, args: &[&str]) -> Option<String> {
        let output = Command::new(program).args(args).output().ok()?;
        let value = String::from_utf8(output.stdout).ok()?;
        (output.status.success() && !value.trim().is_empty()).then(|| value.trim().to_owned())
    }

    fn model() -> String {
        let model = if cfg!(target_os = "macos") {
            output("sysctl", &["-n", "hw.model"])
        } else {
            std::fs::read_to_string("/sys/devices/virtual/dmi/id/product_name")
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    std::fs::read_to_string("/proc/cpuinfo")
                        .ok()?
                        .lines()
                        .find_map(|line| {
                            let (key, value) = line.split_once(':')?;
                            matches!(key.trim(), "model name" | "Model")
                                .then(|| value.trim().to_owned())
                        })
                })
        };
        model.unwrap_or_else(|| std::env::consts::ARCH.to_owned())
    }

    fn revision() -> Result<Value> {
        let root = env!("CARGO_MANIFEST_DIR");
        let embedded = option_env!("LOUPIST_BENCH_COMMIT").map(str::to_owned);
        let commit = embedded
            .clone()
            .or_else(|| output("git", &["-C", root, "rev-parse", "HEAD"]))
            .filter(|value| value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or("cannot identify build commit")?;
        let dirty = !Command::new("git")
            .args([
                "-C",
                root,
                "status",
                "--porcelain",
                "--",
                "src",
                "examples",
                "Cargo.toml",
                "Cargo.lock",
            ])
            .output()
            .is_ok_and(|result| result.status.success() && result.stdout.is_empty());
        Ok(json!({
            "commit_sha": commit,
            "commit_source": if embedded.is_some() { "compiled_in" } else { "checkout_at_run" },
            "rust_source_dirty_at_run": dirty,
        }))
    }

    #[derive(Default)]
    struct Measurements(BTreeMap<&'static str, Vec<f64>>);

    impl Measurements {
        fn sample(&mut self, row: &'static str, value: f64) {
            self.0.entry(row).or_default().push(value);
        }

        fn time<T, E>(
            &mut self,
            row: &'static str,
            run: impl FnOnce() -> std::result::Result<T, E>,
        ) -> std::result::Result<T, E> {
            let start = Instant::now();
            let result = run()?;
            self.sample(row, start.elapsed().as_secs_f64() * 1000.0);
            Ok(black_box(result))
        }

        fn medians(&mut self) -> BTreeMap<&'static str, f64> {
            self.0
                .iter_mut()
                .map(|(&row, values)| {
                    assert_eq!(values.len(), RUNS, "{row} is missing samples");
                    values.sort_unstable_by(f64::total_cmp);
                    (row, values[RUNS / 2])
                })
                .collect()
        }
    }

    fn point(value: &str) -> TimePoint {
        TimePoint {
            precision: TimePrecision::Date,
            value: Some(value.into()),
            approximate: false,
        }
    }

    fn node_id(i: usize) -> String {
        format!("node-{i:08}")
    }

    fn source_count(options: &Options) -> usize {
        // Keep several filings per chunk at the baseline and bound the number
        // of dependencies at the proposed caps.
        options.claims.div_ceil(16).clamp(2, 1024)
    }

    fn source_pair(i: usize, sources: usize) -> [usize; 2] {
        let first = i % sources;
        [first, (first + sources / 2) % sources]
    }

    fn make_body(
        options: &Options,
        spans: &[String],
        deps: &[EvidenceRevision],
    ) -> WorldSnapshotBody {
        // Round-robin endpoints spread the claims across the node population.
        let nodes = (0..options.nodes)
            .map(|i| GraphNode {
                id: node_id(i),
                name: format!("Synthetic supplier {i:08}"),
                aliases: vec!["Synthetic alias".into()],
                description: "Synthetic entity summary. ".repeat(17),
                kind: "Organization".into(),
                source_role: "source".into(),
                properties: BTreeMap::new(),
            })
            .collect();
        let claims = (0..options.claims)
            .map(|i| GraphClaim {
                id: format!("claim-{i:08}"),
                proposition: format!(
                    "Synthetic contract {i:08} confirms that supplier {:08} will deliver components to buyer {:08}. The agreement covers production and quality inspections at the supplier site. The buyer will review purchase orders and adjust delivery schedules if demand changes during the reporting period.",
                    i % options.nodes,
                    (i + 1) % options.nodes,
                ),
                attribution: "synthetic filing".into(),
                relation: "SUPPLIES".into(),
                endpoints: vec![
                    ClaimEndpoint {
                        node_id: node_id(i % options.nodes),
                        role: "subject".into(),
                    },
                    ClaimEndpoint {
                        node_id: node_id((i + 1) % options.nodes),
                        role: "object".into(),
                    },
                ],
                qualifiers: vec![Qualifier {
                    key: "region".into(),
                    value: "example".into(),
                }],
                evidence: source_pair(i, spans.len())
                    .into_iter()
                    .map(|source| EvidenceBinding {
                        span_id: spans[source].clone(),
                        role: BindingRole::Supports,
                        attribution: "synthetic filing".into(),
                        figure_check: None,
                        passage: None,
                    })
                    .collect(),
                status: ClaimStatus::Active,
                recorded_at_ms: Some(AT),
                publication_time: Some(point("2025-01-01")),
                effective_time: None,
                valid_at: Some(point("2025-01-01")),
                invalid_at: Some(point("2025-02-01")),
                expired_at: None,
            })
            .collect::<Vec<_>>();
        let witness = |i| AssertionWitness {
            span: spans[source_pair(i, spans.len())[0]].clone(),
            publication: Some(point("2025-01-01")),
        };
        let mut temporal = knowledge::WorldTemporal::default();
        for i in (0..claims.len()).step_by(32) {
            temporal.assertions.insert(
                claims[i].id.clone(),
                AssertionSources {
                    source_ids: source_pair(i, deps.len())
                        .map(|source| deps[source].record_id.clone())
                        .into_iter()
                        .collect(),
                    witness: Some(witness(i)),
                    ..Default::default()
                },
            );
            if let Some(next) = claims.get(i + 1) {
                temporal.links.push(AssertionLink {
                    left: claims[i].id.clone(),
                    right: next.id.clone(),
                    same_assertion: false,
                    selected_by: Some(witness(i)),
                    same_assertion_by: None,
                    reaffirmed_by: Vec::new(),
                });
            }
        }
        WorldSnapshotBody {
            nodes,
            claims,
            annotations: spans
                .iter()
                .enumerate()
                .step_by(32)
                .map(|(i, span)| TopicAnnotation {
                    topic_id: format!("topic-{i:08}"),
                    markdown: format!("Supply agreement notes from filing {i:08}."),
                    source_span_ids: vec![span.clone()],
                })
                .collect(),
            temporal,
            relation_vocabulary: if options.nodes == 1 {
                Vec::new()
            } else {
                vec![knowledge::RelationCount {
                    relation: "SUPPLIES".into(),
                    claims: options.claims.try_into().expect("fixture claim count"),
                    last_recorded_at_ms: Some(AT),
                }]
            },
        }
    }

    fn seed_sources(
        db: &mut Connection,
        blobs: &BlobStore,
        count: usize,
    ) -> Result<(Vec<String>, Vec<EvidenceRevision>)> {
        let tx = db.transaction()?;
        let write = KnowledgeWrite::bind(&tx, blobs);
        let mut spans = Vec::with_capacity(count);
        let mut dependencies = Vec::with_capacity(count);
        for i in 0..count {
            let material = format!("Synthetic filing {i:08} describes active supply agreements.");
            let retained = write.retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: OWNER.into(),
                at_ms: AT,
                title: format!("Synthetic filing {i:08}"),
                source_class: SourceClass::PublisherDocument,
                origin_locator: format!("https://example.invalid/world-bench/{i}"),
                provider_identity: "world-bench".into(),
                authorship: Authorship::Publisher,
                coverage: Coverage::IncludedFull,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: format!("document-{i}"),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: material.as_bytes().to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: material.len() as u64,
                    },
                    context_note: String::new(),
                }),
                publication_time: Some(point("2025-01-01")),
            })?;
            spans.push(retained.span_id.ok_or("fixture Source has no span")?);
            dependencies.push(EvidenceRevision {
                record_id: retained.record_id,
                revision_digest: retained.revision_digest,
                role: DependencyRole::WorldSource,
            });
        }
        tx.execute(
            "INSERT INTO knowledge_records VALUES (?1, 'world', ?2, 'Synthetic World', ?3)",
            params![WORLD, OWNER, AT],
        )?;
        tx.commit()?;
        Ok((spans, dependencies))
    }

    fn seed_historical_sources(
        db: &mut Connection,
        blobs: &BlobStore,
        path: &Path,
        count: usize,
    ) -> Result<(Vec<String>, Vec<EvidenceRevision>)> {
        // The current Source writer publishes revision membership. Stage its
        // fixture rows separately and copy the tables that Knowledge 14 owned.
        drop(SqliteStore::open(path)?);
        let sources = seed_sources(&mut Connection::open(path)?, blobs, count)?;
        db.execute(
            "ATTACH DATABASE ?1 AS source_seed",
            [path.to_str().ok_or("invalid Source fixture path")?],
        )?;
        let tx = db.transaction()?;
        for table in [
            "knowledge_blobs",
            "knowledge_records",
            "knowledge_record_revisions",
            "knowledge_record_heads",
            "knowledge_sources",
            "knowledge_source_captures",
            "knowledge_source_representations",
            "knowledge_source_spans",
            "knowledge_search_documents",
            "knowledge_growth_events",
        ] {
            tx.execute(
                &format!("INSERT INTO main.{table} SELECT * FROM source_seed.{table}"),
                [],
            )?;
        }
        tx.commit()?;
        db.execute_batch("DETACH DATABASE source_seed")?;
        Ok(sources)
    }

    fn write_snapshot(
        db: &mut Connection,
        revision: &str,
        digest: &str,
        text: &str,
        deps: &str,
    ) -> Result<()> {
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO knowledge_record_revisions VALUES (?1,?2,?3,?4,?5,?6)",
            params![revision, WORLD, digest, text, deps, AT],
        )?;
        tx.execute(
            "INSERT INTO knowledge_world_snapshots VALUES (?1,?2,?1,?3,?4,?5)",
            params![revision, WORLD, digest, text, AT],
        )?;
        tx.execute(
            "INSERT INTO knowledge_record_heads VALUES (?1,?2)
             ON CONFLICT(record_id) DO UPDATE SET revision_id=excluded.revision_id",
            params![WORLD, revision],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn fetch_json<T: serde::de::DeserializeOwned>(db: &Connection, sql: &str) -> Result<Vec<T>> {
        let mut stmt = db.prepare(sql)?;
        let mut rows = stmt.query([WORLD])?;
        let mut objects = Vec::new();
        while let Some(row) = rows.next()? {
            objects.push(serde_json::from_slice(row.get_ref(0)?.as_bytes()?)?);
        }
        Ok(objects)
    }

    fn read_transaction<T>(
        db: &Connection,
        blobs: &BlobStore,
        op: impl FnOnce(&KnowledgeWrite<'_>) -> Result<T>,
    ) -> Result<T> {
        let tx = db.unchecked_transaction()?;
        op(&KnowledgeWrite::bind(&tx, blobs))
    }

    fn rss_bytes() -> Result<f64> {
        let pid = std::process::id().to_string();
        let kib: f64 = output("ps", &["-o", "rss=", "-p", &pid])
            .ok_or("cannot sample resident memory")?
            .parse()?;
        Ok(kib * KIB)
    }

    fn seal_change(
        db: &mut Connection,
        blobs: &BlobStore,
        body: &WorldSnapshotBody,
        deps: &[EvidenceRevision],
    ) -> Result<knowledge::WorldRevision> {
        let tx = db.transaction()?;
        let revision = KnowledgeWrite::bind(&tx, blobs).seal_world(change_request(body, deps))?;
        tx.commit()?;
        Ok(revision)
    }

    #[derive(Default)]
    struct PublicationTrace {
        mirror_start: Option<Instant>,
        mirror_end: Option<Instant>,
        search_start: Option<Instant>,
        commit_start: Option<Instant>,
    }

    unsafe extern "C" fn trace_statement(
        _: std::ffi::c_uint,
        context: *mut std::ffi::c_void,
        _: *mut std::ffi::c_void,
        sql: *mut std::ffi::c_void,
    ) -> std::ffi::c_int {
        // sqlite3_trace_v2 supplies a NUL-terminated SQL template for STMT
        // events. The registration below keeps the context alive and uses
        // the connection on this thread only.
        let sql = unsafe { std::ffi::CStr::from_ptr(sql.cast()) }.to_bytes();
        let trace = unsafe { &mut *context.cast::<PublicationTrace>() };
        if sql == b"SAVEPOINT world_tables" {
            trace.mirror_start = Some(Instant::now());
        } else if sql == b"RELEASE world_tables" {
            trace.mirror_end = Some(Instant::now());
        } else if sql.starts_with(
            b"DELETE FROM knowledge_search_documents WHERE record_id = ?1 AND revision_id = ?2",
        ) {
            trace.search_start = Some(Instant::now());
        } else if sql == b"COMMIT" {
            trace.commit_start = Some(Instant::now());
        }
        0
    }

    fn traced_seal(
        db: &mut Connection,
        blobs: &BlobStore,
        body: &WorldSnapshotBody,
        deps: &[EvidenceRevision],
        measurements: &mut Measurements,
    ) -> Result<knowledge::WorldRevision> {
        let mut trace = PublicationTrace::default();
        let handle = unsafe { db.handle() };
        let status = unsafe {
            rusqlite::ffi::sqlite3_trace_v2(
                handle,
                rusqlite::ffi::SQLITE_TRACE_STMT,
                Some(trace_statement),
                std::ptr::from_mut(&mut trace).cast(),
            )
        };
        if status != rusqlite::ffi::SQLITE_OK {
            return Err("cannot trace publication boundaries".into());
        }
        struct DisableTrace(*mut rusqlite::ffi::sqlite3);
        impl Drop for DisableTrace {
            fn drop(&mut self) {
                unsafe { rusqlite::ffi::sqlite3_trace_v2(self.0, 0, None, std::ptr::null_mut()) };
            }
        }
        let guard = DisableTrace(handle);
        let published = measurements.time("snapshot_publication_one_claim_changed_ms", || {
            seal_change(db, blobs, body, deps)
        })?;
        drop(guard);
        for (row, start, end) in [
            (
                "snapshot_apply_mirror_ms",
                trace.mirror_start,
                trace.mirror_end,
            ),
            (
                "search_index_payload_ms",
                trace.search_start,
                trace.commit_start,
            ),
        ] {
            let elapsed = end
                .zip(start)
                .map(|(end, start)| end.duration_since(start))
                .ok_or("publication did not reach the expected SQLite boundary")?;
            measurements.sample(row, elapsed.as_secs_f64() * 1000.0);
        }
        Ok(published)
    }

    fn change_request(body: &WorldSnapshotBody, deps: &[EvidenceRevision]) -> SealWorld {
        let mut claims = body.claims.clone();
        // Replace one claim's text at the current cap, keeping the same id.
        claims
            .last_mut()
            .expect("nonempty fixture")
            .proposition
            .push_str(" Revised.");
        SealWorld {
            loupist_id: OWNER.into(),
            record_id: WORLD.into(),
            expected_revision_id: Some(REVISION.into()),
            at_ms: AT + 1,
            nodes: body.nodes.clone(),
            claims,
            annotations: body.annotations.clone(),
            dependencies: deps.to_vec(),
        }
    }

    fn fits_snapshot(options: &Options) -> bool {
        options.claims <= knowledge::MAX_WORLD_CLAIMS && options.nodes <= knowledge::MAX_WORLD_NODES
    }

    fn table_bytes(db: &Connection, tables: &[&str]) -> rusqlite::Result<i64> {
        // Include table and index B-tree pages, excluding free and unrelated pages.
        db.query_row(
            "SELECT COALESCE(SUM(pgsize),0) FROM dbstat
             WHERE name IN (SELECT name FROM sqlite_schema
                            WHERE tbl_name IN (SELECT value FROM json_each(?1)))",
            [json!(tables).to_string()],
            |row| row.get(0),
        )
    }

    fn trial(
        options: &Options,
        assets: Option<&Path>,
        measurements: &mut Measurements,
    ) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("loupist.sqlite3");
        let blobs = BlobStore::open(dir.path().join("knowledge-blobs"))?;
        let mut db = Connection::open(&path)?;
        db.execute_batch(
            "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
        )?;
        upgrade::prepare_knowledge_14_fixture(&mut db)?;
        let (spans, deps) = seed_historical_sources(
            &mut db,
            &blobs,
            &dir.path().join("source-seed.sqlite3"),
            source_count(options),
        )?;
        let body = make_body(options, &spans, &deps);
        let mut revision_deps = deps.clone();
        revision_deps.sort_unstable_by(|left, right| left.record_id.cmp(&right.record_id));
        let deps_text = crate::canonical::canonical_string(&serde_json::to_value(&revision_deps)?);
        let (value, text) = measurements.time("serialize_document_ms", || -> Result<_> {
            let value = serde_json::to_value(&body)?;
            let text = crate::canonical::canonical_string(&value);
            Ok((value, text))
        })?;
        measurements.sample("document_bytes", text.len() as f64);
        measurements.time("write_document_twice_and_commit_ms", || {
            let digest = crate::canonical::revision_digest(
                knowledge::RecordKind::World,
                &value,
                &revision_deps,
            )?;
            write_snapshot(&mut db, REVISION, &digest, &text, &deps_text)
        })?;
        let parsed = measurements.time("parse_document_ms", || {
            serde_json::from_str::<WorldSnapshotBody>(&text)
        })?;
        let matches = measurements.time("structural_compare_ms", || -> Result<_> {
            Ok(black_box(&parsed) == black_box(&body))
        })?;
        if !matches {
            return Err("synthetic World failed its document round trip".into());
        }
        drop(parsed);

        measurements.time("phase_1_rebuild_and_commit_ms", || -> Result<_> {
            let tx = db.transaction()?;
            knowledge_13_to_14::rebuild(&tx, WORLD, OWNER, REVISION, &value, AT)?;
            tx.commit()?;
            Ok(())
        })?;
        drop(value);
        drop(text);

        // Time the real ladder with its durable commit. Profile-wide backup
        // latency is sampled separately.
        measurements.time("knowledge_14_to_15_upgrade_ms", || {
            upgrade::upgrade(&mut db, None)
        })?;
        measurements.sample(
            "row_tables_bytes",
            table_bytes(&db, world_tables::DERIVED)? as f64,
        );
        measurements.sample(
            "release_a_tables_bytes",
            table_bytes(&db, world_tables::ALL)? as f64,
        );
        let witnesses: i64 = db.query_row(
            "SELECT COUNT(*) FROM knowledge_world_witnesses WHERE world_record_id=?1",
            [WORLD],
            |row| row.get(0),
        )?;
        measurements.sample("witness_rows", witnesses as f64);

        measurements.time("assemble_claim_and_node_rows_ms", || -> Result<_> {
            let claims = fetch_json::<GraphClaim>(&db, "SELECT body_json FROM knowledge_world_claims WHERE world_record_id=?1 ORDER BY claim_id")?;
            let nodes = fetch_json::<GraphNode>(&db, "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id=?1 ORDER BY node_id")?;
            Ok((claims, nodes))
        })?;
        measurements.time("scan_evidence_rows_ms", || -> Result<_> {
            let mut stmt = db.prepare("SELECT claim_id, span_id FROM knowledge_world_claim_evidence WHERE world_record_id=?1")?;
            let mut rows = stmt.query([WORLD])?;
            while let Some(row) = rows.next()? {
                black_box((row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?));
            }
            Ok(())
        })?;
        for (row, check) in [
            (
                "verify_ms",
                world_tables::verify as fn(&Connection, &str) -> _,
            ),
            ("round_trip_ms", world_store::round_trip),
            ("replay_ms", world_store::replay),
        ] {
            let verdict = measurements.time(row, || -> Result<_> { Ok(check(&db, WORLD)) })?;
            if verdict != world_tables::Verdict::Equal {
                return Err(format!("synthetic World failed {row}: {verdict:?}").into());
            }
        }

        measurements.time("verify_round_trip_and_replay_ms", || {
            world_evidence::check(&db, WORLD, REVISION)
        })?;
        measurements.time("lens_claim_states_by_id_ms", || {
            world_store::claims(
                &db,
                WORLD,
                body.claims.iter().take(32).map(|claim| claim.id.as_str()),
            )
        })?;
        measurements.time("claims_of_one_node_ms", || {
            world_store::claims_of_node(&db, WORLD, &node_id(options.nodes / 2))
        })?;
        let query: WorldGraphQuery = serde_json::from_value(json!({
            "loupistId": OWNER, "recordId": WORLD, "revisionId": REVISION,
            "centerNodeId": node_id(options.nodes / 2),
        }))?;
        measurements.time("centre_node_world_query_ms", || {
            read_transaction(&db, &blobs, |write| Ok(write.query_world(query)?))
        })?;
        measurements.time("whole_map_read_ms", || {
            read_transaction(&db, &blobs, |write| {
                Ok(write.map(
                    &KnowledgeMapQuery {
                        loupist_id: OWNER.into(),
                        max_nodes: Some(1500),
                        as_of: None,
                    },
                    &MapContext::default(),
                    None,
                )?)
            })
        })?;
        let cutoff = Cutoff::parse(Some("2025-01-15")).ok_or("invalid fixture cutoff")?;
        read_transaction(&db, &blobs, |write| {
            for row in ["first_cutoff_read_ms", "later_cutoff_read_ms"] {
                let known = measurements.time(row, || {
                    as_of::world_claims_as_of(write, OWNER, REVISION, cutoff)
                })?;
                if known.len() != body.claims.len() {
                    return Err(format!(
                        "cutoff returned {} of {} fixture claims",
                        known.len(),
                        body.claims.len()
                    )
                    .into());
                }
            }
            Ok(())
        })?;
        let checkpoint: i64 = db.query_row(
            "SELECT length(CAST(snapshot_json AS BLOB)) + length(CAST(dependency_json AS BLOB))
             FROM knowledge_world_checkpoints WHERE world_record_id=?1 ORDER BY seq DESC LIMIT 1",
            [WORLD],
            |row| row.get(0),
        )?;
        measurements.sample("checkpoint_stored_payload_bytes", checkpoint as f64);

        let resident = Command::new(std::env::current_exe()?)
            .arg("--sample-resident-fixture")
            .arg(&path)
            .output()?;
        if !resident.status.success() {
            return Err("resident-memory fixture process failed".into());
        }
        let resident = std::str::from_utf8(&resident.stdout)?.trim().parse()?;
        measurements.sample("loaded_snapshot_rss_delta_bytes", resident);

        let backup = dir.path().join("upgrade.sqlite3");
        measurements.time("vacuum_into_ms", || {
            db.execute("VACUUM INTO ?1", [backup.to_str()])
        })?;
        measurements.sample(
            "vacuum_backup_bytes",
            std::fs::metadata(&backup)?.len() as f64,
        );
        std::fs::remove_file(backup)?;

        let index_store = if let Some(assets) = assets {
            let index_path = dir.path().join("index.sqlite3");
            std::fs::copy(&path, &index_path)?;
            let index_blobs = BlobStore::open(dir.path().join("knowledge-blobs"))?;
            let index_db = SqliteStore::open(&index_path)?;
            let store = KnowledgeStore::attach(index_db.into(), index_blobs);
            let hits = measurements.time("world_index_initial_sync_and_query_ms", || {
                knowledge::world_extract::query_world(
                    &store,
                    OWNER,
                    WORLD,
                    REVISION,
                    "synthetic",
                    assets,
                )
            })?;
            if hits.is_none() {
                return Err("cold World index was not searchable".into());
            }
            // A successful cold sync embeds each deduplicated text once. Its
            // vector rows retain the same digest for every use of that text.
            let index_db =
                Connection::open_with_flags(&index_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let embedded: i64 = index_db.query_row(
                "SELECT COUNT(*) FROM (
                    SELECT vector_digest FROM world_index_nodes WHERE loupist_id=?1 AND world_record_id=?2
                    UNION
                    SELECT vector_digest FROM world_index_claims WHERE loupist_id=?1 AND world_record_id=?2
                 )",
                params![OWNER, WORLD],
                |row| row.get(0),
            )?;
            if usize::try_from(embedded)? != options.nodes + options.claims {
                return Err(format!(
                    "cold World index embedded only {embedded} distinct row texts"
                )
                .into());
            }
            measurements.sample("cold_index_unique_texts_embedded", embedded as f64);
            Some((store, assets))
        } else {
            None
        };

        if fits_snapshot(options) {
            let published = traced_seal(&mut db, &blobs, &body, &deps, measurements)?;
            let log_count: i64 = db.query_row(
                "SELECT COUNT(*) FROM knowledge_world_row_log WHERE world_record_id=?1 AND seq=(SELECT MAX(seq) FROM knowledge_world_revisions WHERE world_record_id=?1)",
                [WORLD], |row| row.get(0),
            )?;
            if log_count != 1 {
                return Err("World publication did not write one changed claim".into());
            }
            let docs: (i64, i64) = db.query_row(
                "SELECT COUNT(*), COALESCE(SUM(length(CAST(search_text AS BLOB))), 0)
                 FROM knowledge_search_documents WHERE record_id=?1 AND revision_id=?2",
                params![WORLD, published.revision_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            measurements.sample("search_documents", docs.0 as f64);
            measurements.sample("search_document_text_bytes", docs.1 as f64);
            if let Some((store, assets)) = index_store {
                let index_head =
                    store.transact(|write| write.seal_world(change_request(&body, &deps)))?;
                let hits = measurements.time("world_index_delta_sync_and_query_ms", || {
                    knowledge::world_extract::query_world(
                        &store,
                        OWNER,
                        WORLD,
                        &index_head.revision_id,
                        "synthetic",
                        assets,
                    )
                })?;
                if hits.is_none() {
                    return Err("updated World index was not searchable".into());
                }
            }
        }

        // Time the committed writes for a one-claim delta separately from
        // planning. Stage a copy of an existing claim outside the sample, then
        // time the direct SQL inserts and commit with the indexes populated.
        row_write_sample(&mut db, measurements)?;
        Ok(())
    }

    fn row_write_sample(db: &mut Connection, measurements: &mut Measurements) -> Result<()> {
        let added = "claim-added".to_owned();
        let old = "claim-00000000";
        let tx = db.transaction()?;
        let body: String = tx.query_row(
            "SELECT body_json FROM knowledge_world_claims WHERE world_record_id=?1 AND claim_id=?2",
            params![WORLD, old],
            |row| row.get(0),
        )?;
        let mut claim: GraphClaim = serde_json::from_str(&body)?;
        claim.id.clone_from(&added);
        let body = crate::canonical::canonical_string(&serde_json::to_value(&claim)?);
        tx.execute(
            "CREATE TEMP TABLE bench_claim AS
             SELECT world_record_id, ?3 AS claim_id, loupist_id, relation, status, valid_at,
                    invalid_at, publication_time, recorded_at_ms, ?4 AS body_json, assertion_json
             FROM knowledge_world_claims WHERE world_record_id=?1 AND claim_id=?2",
            params![WORLD, old, added, body],
        )?;
        tx.commit()?;
        measurements.time("one_claim_row_writes_and_commit_ms", || -> Result<_> {
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO knowledge_world_claims SELECT * FROM bench_claim",
                [],
            )?;
            tx.execute(
                "INSERT INTO knowledge_world_claim_endpoints
                 SELECT world_record_id, ?3, node_id, role FROM knowledge_world_claim_endpoints
                 WHERE world_record_id=?1 AND claim_id=?2",
                params![WORLD, old, added],
            )?;
            tx.execute(
                "INSERT INTO knowledge_world_claim_evidence
                 SELECT world_record_id, ?3, span_id, source_record_id, publication_time
                 FROM knowledge_world_claim_evidence WHERE world_record_id=?1 AND claim_id=?2",
                params![WORLD, old, added],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    #[derive(Default)]
    struct ProfileCounts {
        claim_bytes: Vec<i64>,
        node_bytes: Vec<i64>,
        evidence: Vec<i64>,
        claims_by_source: HashMap<String, i64>,
        links: i64,
        largest_component: usize,
        worlds: usize,
    }

    #[derive(Serialize)]
    struct Distribution {
        samples: usize,
        mean: f64,
        median: f64,
        max: i64,
    }

    fn distribution(mut values: Vec<i64>) -> Option<Distribution> {
        values.sort_unstable();
        let max = *values.last()?;
        let middle = values.len() / 2;
        let median = (values[middle] as f64 + values[(values.len() - 1) / 2] as f64) / 2.0;
        let mean = values.iter().map(|&n| n as f64).sum::<f64>() / values.len() as f64;
        Some(Distribution {
            samples: values.len(),
            mean,
            median,
            max,
        })
    }

    impl ProfileCounts {
        fn claim<'a>(
            &mut self,
            bytes: i64,
            claim: &GraphClaim,
            spans: &'a HashMap<String, String>,
            mut sources: HashSet<&'a str>,
        ) {
            self.claim_bytes.push(bytes);
            self.evidence.push(claim.evidence.len() as i64);
            sources.extend(
                claim
                    .evidence
                    .iter()
                    .filter_map(|binding| spans.get(&binding.span_id).map(String::as_str)),
            );
            for source in sources {
                *self.claims_by_source.entry(source.to_owned()).or_default() += 1;
            }
        }

        fn links(&mut self, pairs: &[(String, String)], ids: &[String]) {
            // Undirected components of retained claims, including isolated
            // claims. Claim ids are scoped to the World being counted.
            let by_id: HashMap<_, _> = ids.iter().enumerate().map(|(i, id)| (id, i)).collect();
            let mut parent: Vec<_> = (0..ids.len()).collect();
            let mut size = vec![1; ids.len()];
            fn root(parent: &mut [usize], mut i: usize) -> usize {
                while parent[i] != i {
                    parent[i] = parent[parent[i]];
                    i = parent[i];
                }
                i
            }
            self.links += pairs.len() as i64;
            for (a, b) in pairs {
                let (Some(&a), Some(&b)) = (by_id.get(a), by_id.get(b)) else {
                    continue;
                };
                let (mut a, mut b) = (root(&mut parent, a), root(&mut parent, b));
                if a == b {
                    continue;
                }
                if size[a] < size[b] {
                    std::mem::swap(&mut a, &mut b);
                }
                parent[b] = a;
                size[a] += size[b];
            }
            self.largest_component = self
                .largest_component
                .max(size.into_iter().max().unwrap_or_default());
        }
    }

    fn copied_database(folder: &Path) -> Result<Connection> {
        let input = std::path::absolute(folder)?;
        let mut live_paths = Vec::new();
        if let Some(home) = std::env::var_os("HOME") {
            let home = std::path::absolute(home)?;
            let live = home.canonicalize()?.join(".loupist");
            live_paths.push(home.join(".loupist"));
            if let Ok(target) = live.canonicalize() {
                live_paths.push(target);
            }
            live_paths.push(live);
        }
        let is_live = |path: &Path| live_paths.iter().any(|live| path.starts_with(live));
        if is_live(&input) {
            return Err("live profile".into());
        }
        let folder = folder.canonicalize()?;
        if is_live(&folder) {
            return Err("live profile".into());
        }
        let folder = if folder.join("loupist.sqlite3").symlink_metadata().is_ok() {
            folder
        } else {
            let nested = folder.join(".loupist");
            if is_live(&nested) || !nested.symlink_metadata()?.is_dir() {
                return Err("profile copy has no database folder".into());
            }
            nested
        };
        let path = folder.join("loupist.sqlite3");
        let meta = path.symlink_metadata()?;
        if !meta.is_file() {
            return Err("profile database is not a regular file".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1 {
                return Err("profile database is hard-linked".into());
            }
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            if folder
                .join(format!("loupist.sqlite3{suffix}"))
                .symlink_metadata()
                .is_ok()
            {
                return Err("profile copy contains SQLite side files".into());
            }
        }
        // Immutable mode suppresses sidecars and lock writes even when the
        // copy's SQLite header retains WAL mode from its original opener.
        let mut uri = tauri::Url::from_file_path(path).map_err(|()| "invalid profile path")?;
        uri.set_query(Some("immutable=1"));
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_URI;
        let db = Connection::open_with_flags(uri.as_str(), flags)?;
        db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
        Ok(db)
    }

    fn has_table(db: &Connection, name: &str) -> Result<bool> {
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [name],
            |row| row.get(0),
        )?)
    }

    fn profile_stats(folder: &Path) -> Result<Value> {
        let db = copied_database(folder)?;
        let mut counts = ProfileCounts::default();
        let mut stmt = db.prepare("SELECT span_id, record_id FROM knowledge_source_spans")?;
        let spans = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<HashMap<String, String>>>()?;
        let mut heads = db.prepare(
            "SELECT h.record_id, s.snapshot_json FROM knowledge_record_heads h
             JOIN knowledge_records r ON r.record_id=h.record_id AND r.kind='world'
             LEFT JOIN knowledge_world_snapshots s ON s.record_id=h.record_id AND s.revision_id=h.revision_id",
        )?;
        let mut rows = heads.query([])?;
        while let Some(row) = rows.next()? {
            let world: String = row.get(0)?;
            let mut ids = Vec::new();
            let mut pairs = Vec::new();
            counts.worlds += 1;
            if let Some(text) = row.get::<_, Option<String>>(1)? {
                let body: WorldSnapshotBody = serde_json::from_str(&text)?;
                for node in &body.nodes {
                    counts
                        .node_bytes
                        .push(serde_json::to_vec(node)?.len() as i64);
                }
                for claim in &body.claims {
                    let sources = body
                        .temporal
                        .assertions
                        .get(&claim.id)
                        .into_iter()
                        .flat_map(|a| a.source_ids.iter().map(String::as_str))
                        .collect();
                    counts.claim(
                        serde_json::to_vec(claim)?.len() as i64,
                        claim,
                        &spans,
                        sources,
                    );
                    ids.push(claim.id.clone());
                }
                pairs.extend(
                    body.temporal
                        .links
                        .into_iter()
                        .map(|link| (link.left, link.right)),
                );
            } else {
                collect_table_stats(&db, &world, &mut counts, &spans, &mut ids, &mut pairs)?;
            }
            counts.links(&pairs, &ids);
        }

        let resolutions = if has_table(&db, "knowledge_world_episodes")? {
            let mut stmt = db.prepare(
                "SELECT COALESCE(json_array_length(changes_json,'$.entities_touched'),0) +
                        COALESCE(json_extract(changes_json,'$.truncated.entities_touched'),0)
                 FROM knowledge_world_episodes WHERE backfilled=0",
            )?;
            let values = stmt
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<i64>>>()?;
            distribution(values)
        } else {
            None
        };
        Ok(json!({
            "worlds": counts.worlds,
            "claim_json_bytes": distribution(counts.claim_bytes),
            "node_json_bytes": distribution(counts.node_bytes),
            "claims_per_cited_source": distribution(counts.claims_by_source.into_values().collect()),
            "evidence_bindings_per_claim": distribution(counts.evidence),
            "links": counts.links,
            "largest_link_component_claims": counts.largest_component,
            "estimated_resolutions_per_episode": resolutions,
            "resolutions_estimate_basis": "changed existing entities per non-backfilled episode, including truncated entries. Historical episodes do not preserve mention-level decisions.",
        }))
    }

    fn collect_table_stats(
        db: &Connection,
        world: &str,
        counts: &mut ProfileCounts,
        spans: &HashMap<String, String>,
        ids: &mut Vec<String>,
        pairs: &mut Vec<(String, String)>,
    ) -> Result<()> {
        let tables: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_world_tables_state s
             JOIN knowledge_record_heads h ON h.record_id=s.world_record_id AND h.revision_id=s.revision_id
             WHERE s.world_record_id=?1 AND s.store='tables')",
            [world], |row| row.get(0),
        )?;
        if !tables {
            return Err("profile head has neither a snapshot nor table storage".into());
        }
        let mut stmt = db.prepare(
            "SELECT length(CAST(body_json AS BLOB)) FROM knowledge_world_nodes WHERE world_record_id=?1",
        )?;
        counts.node_bytes.extend(
            stmt.query_map([world], |row| row.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        );
        let mut stmt = db.prepare(
            "SELECT body_json, assertion_json FROM knowledge_world_claims WHERE world_record_id=?1",
        )?;
        let mut rows = stmt.query([world])?;
        while let Some(row) = rows.next()? {
            let body = row.get_ref(0)?.as_bytes()?;
            let claim: GraphClaim = serde_json::from_slice(body)?;
            let assertion = row
                .get::<_, Option<String>>(1)?
                .map(|text| serde_json::from_str::<knowledge::AssertionSources>(&text))
                .transpose()?;
            let sources = assertion
                .iter()
                .flat_map(|a| a.source_ids.iter().map(String::as_str))
                .collect();
            counts.claim(body.len() as i64, &claim, spans, sources);
            ids.push(claim.id);
        }
        let mut stmt = db.prepare("SELECT left_claim_id, right_claim_id FROM knowledge_world_links WHERE world_record_id=?1")?;
        pairs.extend(
            stmt.query_map([world], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        );
        Ok(())
    }

    #[derive(Serialize)]
    struct Budget {
        operation: &'static str,
        statistic: &'static str,
        observed: Option<f64>,
        limit: f64,
        passed: bool,
    }

    fn budgets(options: &Options, samples: &Measurements) -> Vec<Budget> {
        let mut budgets = Vec::new();
        let mut check = |row, limit, p95| {
            let observed = samples
                .0
                .get(row)
                .map(|s| s[if p95 { RUNS - 1 } else { RUNS / 2 }]);
            budgets.push(Budget {
                operation: row,
                statistic: if p95 { "p95_nearest_rank" } else { "median" },
                observed,
                limit,
                passed: observed.is_some_and(|value| value <= limit),
            });
        };
        check("centre_node_world_query_ms", 50.0, false);
        check("lens_claim_states_by_id_ms", 150.0, false);
        check("vacuum_into_ms", 10_000.0, false);
        check("checkpoint_stored_payload_bytes", 64.0 * MB, false);
        let check_limit = if fits_snapshot(options) {
            500.0
        } else {
            2000.0
        };
        for operation in ["verify_ms", "round_trip_ms", "replay_ms"] {
            check(operation, check_limit, false);
        }
        if fits_snapshot(options) {
            check("first_cutoff_read_ms", 300.0, false);
            check("whole_map_read_ms", 150.0, false);
            check("loaded_snapshot_rss_delta_bytes", 64.0 * MB, false);
            check("snapshot_apply_mirror_ms", 100.0, false);
            check("knowledge_14_to_15_upgrade_ms", 2000.0, false);
        } else {
            check("first_cutoff_read_ms", 1000.0, false);
            check("whole_map_read_ms", 500.0, false);
            check("table_publication_ms", 250.0, true);
            check("extraction_graph_build_ms", 500.0, false);
            check("table_publication_write_bytes", 64.0 * KIB, false);
            check("later_cutoff_read_ms", 5.0, false);
            check("conversion_ms", 5000.0, false);
            check("loaded_live_body_bytes", 256.0 * MB, false);
        }
        budgets
    }

    pub(super) fn run() -> Result<bool> {
        let mut args = std::env::args_os().skip(1);
        if args.next().as_deref() == Some(std::ffi::OsStr::new("--sample-resident-fixture")) {
            let path = PathBuf::from(args.next().ok_or("missing resident fixture")?);
            let db = copied_database(path.parent().ok_or("missing resident fixture folder")?)?;
            let before = rss_bytes()?;
            let (_, live) = world_store::load_body(&db, WORLD, world_store::Tier::Live)?;
            let after = rss_bytes()?;
            black_box(live);
            println!("{}", (after - before).max(0.0));
            return Ok(true);
        }
        let Some(options) = Options::parse()? else {
            println!("{USAGE}");
            return Ok(true);
        };
        let build = revision()?;
        let profile = options.profile.as_deref().map(|path| {
            profile_stats(path).map_err(|_| "cannot inspect profile copy. Supply a closed, standalone folder containing loupist.sqlite3.")
        }).transpose()?;
        let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/embed_assets");
        let assets = (fits_snapshot(&options) && assets.join("model.safetensors").is_file())
            .then_some(assets.as_path());
        let model_load_ms = assets
            .map(|assets| {
                let start = Instant::now();
                let model = knowledge::local_model(assets)?;
                black_box(model);
                Ok::<_, String>(start.elapsed().as_secs_f64() * 1000.0)
            })
            .transpose()?;
        let mut samples = Measurements::default();
        for _ in 0..RUNS {
            trial(&options, assets, &mut samples)?;
        }
        let medians = samples.medians();
        let budgets = budgets(&options, &samples);
        let passed = budgets.iter().all(|row| row.passed);
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "machine": {"model": model(), "arch": std::env::consts::ARCH, "os": std::env::consts::OS},
                "build": build,
                "fixture": {
                    "claims": options.claims, "nodes": options.nodes, "sources": source_count(&options),
                    "spans": source_count(&options), "evidence_per_claim": 2, "runs": RUNS,
                    "annotations": source_count(&options).div_ceil(32),
                    "assertions": options.claims.div_ceil(32),
                    "links": (options.claims - 1).div_ceil(32),
                },
                "index_model_load_ms": model_load_ms,
                "median": medians,
                "budgets": budgets,
                "profile": profile,
                "notes": [
                    "The snapshot store and upgrade from Knowledge 14 use DELETE journal with FULL sync. The historical knowledge_14_to_15_upgrade_ms field includes the first checkpoint and all upgrades through the current schema. The profile-wide backup is timed separately.",
                    "Row table bytes cover the complete derived projection. Release A table bytes also include the revision log, checkpoints and identity tables. Both include their indexes.",
                    "The separate verify, round trip and replay samples check the migrated snapshot head. Replay starts from the first checkpoint.",
                    "The synthetic 100,000-claim fixture is a size test with all claims in a snapshot. It does not model an archive tier.",
                    "Missing budget observations are unqualified and fail --assert-budgets.",
                    "This revision has no table-store publication, production archive tier, or cutoff memo. Snapshot publication and its mirror and search index timings are included within today's admission limits.",
                    "Normalize and extraction Graph build lack isolated measurements in this build. The snapshot publication row includes normalization.",
                    "Resident snapshot RSS is the process delta in a fresh subprocess holding one loaded snapshot. It includes SQLite and allocator overhead.",
                    "The model loads once before the five trials. Each initial index sample embeds all distinct row texts into a fresh index and runs one query with the loaded model. The distinct row count excludes the query text.",
                ],
            }))?
        );
        Ok(!options.assert_budgets || passed)
    }
}

fn main() -> std::process::ExitCode {
    match benchmark::run() {
        Ok(true) => std::process::ExitCode::SUCCESS,
        Ok(false) => std::process::ExitCode::FAILURE,
        Err(error) => {
            eprintln!("world_bench: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
