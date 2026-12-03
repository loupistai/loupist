//! N1R: the Knowledge 13 → 14 step with damaged profiles and interrupted
//! starts. Each test opens a profile the way a start does and checks that
//! every World ends stamped at its head with rows equal to a rebuild, or
//! unstamped with no row, and that nothing Knowledge 13 wrote changed.
use super::*;
use crate::knowledge::world_store::ddl;
use crate::knowledge::world_tables::{oracle, stamp, TABLES};
use crate::knowledge::KNOWLEDGE_SCHEMA_VERSION;
use crate::store::upgrade::BASELINE_FIXTURE;
use crate::store::STORE_SCHEMA_VERSION;
use rusqlite::{types::Value, Connection};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

mod knowledge_15;
mod knowledge_16;

fn versions(connection: &Connection) -> (i64, i64) {
    (
        connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap(),
        connection
            .query_row("SELECT version FROM knowledge_schema", [], |row| row.get(0))
            .unwrap(),
    )
}

/// Every row of `tables`, by rowid; a table that does not exist is absent.
fn rows_of(connection: &Connection, tables: &[&str]) -> BTreeMap<String, Vec<Vec<Value>>> {
    let mut out = BTreeMap::new();
    for table in tables {
        let sql = if *table == "knowledge_world_reading_facts" {
            format!("SELECT * FROM {table} ORDER BY fact, episode_id")
        } else {
            format!("SELECT rowid, * FROM \"{table}\" ORDER BY rowid")
        };
        let mut statement = connection.prepare(&sql).unwrap();
        let width = statement.column_count();
        let values = statement
            .query_map([], |row| (0..width).map(|index| row.get(index)).collect())
            .unwrap()
            .collect::<Result<Vec<Vec<Value>>, _>>()
            .unwrap();
        out.insert((*table).to_owned(), values);
    }
    out
}

fn all_tables(connection: &Connection) -> Vec<String> {
    let mut statement = connection
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap();
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    names
}

/// Every row of every table but the World tables and the version row.
fn knowledge_thirteen_rows(connection: &Connection) -> BTreeMap<String, Vec<Vec<Value>>> {
    let tables: Vec<String> = all_tables(connection)
        .into_iter()
        .filter(|table| {
            !TABLES.contains(&table.as_str())
                && !ddl::TABLES.contains(&table.as_str())
                && !matches!(
                    table.as_str(),
                    "knowledge_revision_intervals"
                        | "knowledge_read_generations"
                        | "knowledge_read_positions"
                        | "knowledge_schema"
                )
        })
        .collect();
    let names: Vec<&str> = tables.iter().map(String::as_str).collect();
    rows_of(connection, &names)
}

/// The snapshot and revision rows, compared byte for byte.
fn snapshot_rows(connection: &Connection) -> BTreeMap<String, Vec<Vec<Value>>> {
    rows_of(
        connection,
        &["knowledge_world_snapshots", "knowledge_record_revisions"],
    )
}

fn world_tables_exist(connection: &Connection) -> Vec<String> {
    all_tables(connection)
        .into_iter()
        .filter(|table| TABLES.contains(&table.as_str()))
        .collect()
}

fn backups(directory: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(directory)
        .unwrap()
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let name = path.file_name()?.to_str()?;
            name.starts_with("loupist.sqlite3.upgrade-backup-")
                .then_some(path.clone())
        })
        .collect();
    found.sort();
    found
}

/// The baseline fixture upgraded to store current and Knowledge `version`.
fn profile_at(directory: &Path, version: i64) -> PathBuf {
    let path = directory.join("loupist.sqlite3");
    let mut db = Connection::open(&path).unwrap();
    db.execute_batch(BASELINE_FIXTURE).unwrap();
    crate::store::upgrade::upgrade_ladders_for_test(&mut db, STORE_SCHEMA_VERSION, version);
    db.execute_batch(crate::store::user_context::FOLLOWS_DDL)
        .unwrap();
    assert_eq!(versions(&db), (STORE_SCHEMA_VERSION, version));
    path
}

/// A raw connection as an older build's file is edited here: references off,
/// since the rows below carry only what the step reads.
fn raw(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    db
}

fn app_data(root: &tempfile::TempDir, name: &str) -> PathBuf {
    let directory = root.path().join(name);
    std::fs::create_dir(&directory).unwrap();
    directory
}

fn world_id(n: u32) -> String {
    format!("rec_{n:032x}")
}

fn revision_id(n: u32) -> String {
    format!("rev_{n:032x}")
}

fn node(id: &str, name: &str) -> serde_json::Value {
    json!({
        "id": id, "name": name, "aliases": [], "description": "", "kind": "Organization",
        "sourceRole": "described", "properties": {},
    })
}

fn claim(id: &str, from: &str, to: &str, spans: &[&str]) -> serde_json::Value {
    json!({
        "id": id, "proposition": format!("{from} supplies {to}"), "attribution": "filing",
        "relation": "SUPPLIES",
        "endpoints": [{"nodeId": from, "role": "supplier"}, {"nodeId": to, "role": "customer"}],
        "qualifiers": [], "status": "active", "recordedAtMs": 26,
        "publicationTime": {"precision": "date", "value": "2025-11-04"},
        "effectiveTime": null, "validAt": {"precision": "month", "value": "2025-10", "approximate": false},
        "invalidAt": null, "expiredAt": null,
        "evidence": spans.iter().map(|span| json!({"spanId": span, "role": "supports", "attribution": "filing"})).collect::<Vec<_>>(),
    })
}

fn snapshot(nodes: Vec<serde_json::Value>, claims: Vec<serde_json::Value>) -> String {
    json!({"nodes": nodes, "claims": claims, "annotations": [], "relationVocabulary": []})
        .to_string()
}

/// A World record; with `head`, its head revision with this payload, and with
/// `snapshot`, its snapshot row.
fn insert_world(
    db: &Connection,
    owner: &str,
    world: &str,
    head: Option<(&str, &str)>,
    snapshot: Option<&str>,
) {
    insert_world_with_dependencies(db, owner, world, head, snapshot, &[]);
}

fn insert_world_with_dependencies(
    db: &Connection,
    owner: &str,
    world: &str,
    head: Option<(&str, &str)>,
    snapshot: Option<&str>,
    dependencies: &[crate::knowledge::EvidenceRevision],
) {
    db.execute(
        "INSERT INTO knowledge_records (record_id, kind, owner_loupist_id, title, created_at_ms) VALUES (?1, 'world', ?2, 'World', 26)",
        rusqlite::params![world, owner],
    )
    .unwrap();
    let Some((head, payload)) = head else {
        return;
    };
    // A readable historical World carries its format-1 canonical digest.
    // The truncated-JSON fixture deliberately has no valid revision preimage.
    let digest = match serde_json::from_str::<serde_json::Value>(payload) {
        Ok(body) => {
            let revision = json!({
                "formatVersion": 1, "kind": "world", "payload": body, "dependencies": dependencies
            });
            let canonical =
                crate::knowledge::canonicalize_json_text(&revision.to_string()).unwrap();
            crate::util::sha256(canonical.as_bytes())
        }
        Err(_) => crate::util::sha256(payload.as_bytes()),
    };
    db.execute(
        "INSERT INTO knowledge_record_revisions (revision_id, record_id, revision_digest, payload_json, dependency_json, created_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, 26)",
        rusqlite::params![head, world, digest, payload, serde_json::to_string(dependencies).unwrap()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO knowledge_record_heads (record_id, revision_id) VALUES (?1, ?2)",
        rusqlite::params![world, head],
    )
    .unwrap();
    if let Some(snapshot) = snapshot {
        db.execute(
            "INSERT INTO knowledge_world_snapshots (snapshot_id, record_id, revision_id, revision_digest, snapshot_json, created_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, 26)",
            rusqlite::params![format!("snp-{world}"), world, head, digest, snapshot],
        )
        .unwrap();
    }
}

fn insert_good_world(db: &Connection, owner: &str, n: u32, spans: &[&str]) -> String {
    let world = world_id(n);
    let body = snapshot(
        vec![
            node("n-osaka", "大阪精密"),
            node("n-lyon", "Lumière SA"),
            node("n-pune", "Pune Castings Pvt Ltd"),
        ],
        vec![
            claim("clm_a", "n-osaka", "n-lyon", spans),
            claim("clm_b", "n-pune", "n-osaka", &[]),
        ],
    );
    insert_world(
        db,
        owner,
        &world,
        Some((&revision_id(n), &body)),
        Some(&body),
    );
    world
}

/// A Source of `owner` that holds `spans`, written as an older build left it.
fn insert_source(db: &Connection, owner: &str, record: &str, spans: &[String]) {
    db.execute(
        "INSERT INTO knowledge_records (record_id, kind, owner_loupist_id, title, created_at_ms) VALUES (?1, 'source', ?2, 'Report', 1)",
        rusqlite::params![record, owner],
    )
    .unwrap();
    let capture = format!("cap_{}", &record[4..]);
    db.execute(
        "INSERT INTO knowledge_source_captures (record_id, capture_id, source_id, received_at_ms, coverage,
           authorship, created_at_ms, publication_time_json, origin_locator, provider_identity)
         VALUES (?1, ?2, 'src', 1, 'metadata_only', 'publisher', 1,
           '{\"approximate\":false,\"precision\":\"date\",\"value\":\"2025-06-30\"}', 'locator', 'provider')",
        rusqlite::params![record, capture],
    )
    .unwrap();
    for span in spans {
        db.execute(
            "INSERT INTO knowledge_source_spans VALUES (?1, ?2, ?3, 'rep', '{}', 'digest', '', 1)",
            rusqlite::params![record, span, capture],
        )
        .unwrap();
    }
}

/// Every World is stamped at its head with rows equal to a rebuild, or, if
/// listed in `unbuilt`, has no stamp and no row. Worlds without a head or
/// snapshot must have no row either.
fn assert_worlds(db: &Connection, unbuilt: &[&str]) {
    let worlds: Vec<(String, String, Option<String>, Option<String>)> = {
        let mut statement = db
            .prepare(
                "SELECT r.record_id, r.owner_loupist_id, h.revision_id, s.snapshot_json
                 FROM knowledge_records r
                 LEFT JOIN knowledge_record_heads h ON h.record_id = r.record_id
                 LEFT JOIN knowledge_world_snapshots s ON s.revision_id = h.revision_id
                 WHERE r.kind = 'world' ORDER BY r.record_id",
            )
            .unwrap();
        let rows = statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        rows
    };
    for (world, owner, head, snapshot) in &worlds {
        let rows = oracle::contents(db, world);
        let stamped = stamp(db, world).unwrap().map(|stamp| stamp.revision_id);
        match (unbuilt.contains(&world.as_str()), head, snapshot) {
            (false, Some(head), Some(snapshot)) => {
                assert_eq!(
                    stamped.as_ref(),
                    Some(head),
                    "{world} is stamped at its head"
                );
                assert_eq!(
                    rows,
                    oracle::rebuilt(db, world, owner, head, snapshot),
                    "{world}'s rows equal a rebuild"
                );
            }
            _ => {
                assert_eq!(stamped, None, "{world} is unstamped");
                assert!(rows.is_empty(), "{world} has no row");
            }
        }
    }
}

// --- Item 1: the step on bad data -----------------------------------------

#[test]
fn the_step_survives_bad_worlds_without_touching_good_ones_or_any_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let directory = app_data(&root, "app-data");
    let path = profile_at(&directory, 13);
    let db = raw(&path);
    let span_kept = format!("spn_{}", "1".repeat(32));
    let span_gone = format!("spn_{}", "9".repeat(32));
    insert_source(
        &db,
        "loupist-a",
        &world_id(900),
        std::slice::from_ref(&span_kept),
    );

    // One World per Loupist; World 20's owner holds `span_kept`.
    let good = insert_good_world(&db, "loupist-g1", 1, &[&span_kept]);
    let other_owner = insert_good_world(&db, "loupist-g2", 2, &[&span_kept]);
    let mut unbuilt = Vec::new();
    let bad = |n: u32, body: &str| {
        let owner = if n == 20 {
            "loupist-a".to_owned()
        } else {
            format!("loupist-w{n}")
        };
        insert_world(
            &db,
            &owner,
            &world_id(n),
            Some((&revision_id(n), body)),
            Some(body),
        );
        world_id(n)
    };
    // A truncated snapshot.
    let full = snapshot(vec![node("n1", "Northwind")], vec![]);
    unbuilt.push(bad(10, &full[..full.len() / 2]));
    // A claim whose endpoint names an absent node.
    unbuilt.push(bad(
        11,
        &snapshot(
            vec![node("n1", "Banco del Sur")],
            vec![claim("c1", "n1", "n-absent", &[])],
        ),
    ));
    // Duplicate node ids, then duplicate claim ids.
    unbuilt.push(bad(
        12,
        &snapshot(
            vec![
                node("n1", "Kaapstad Mining"),
                node("n1", "Cape Town Mining"),
            ],
            vec![],
        ),
    ));
    unbuilt.push(bad(
        13,
        &snapshot(
            vec![node("n1", "삼한전자"), node("n2", "東邦精機")],
            vec![claim("c1", "n1", "n2", &[]), claim("c1", "n2", "n1", &[])],
        ),
    ));
    // Not an object, an object without claims, and a claim that is a string.
    unbuilt.push(bad(14, "null"));
    unbuilt.push(bad(15, r#"{"nodes": []}"#));
    unbuilt.push(bad(
        16,
        &json!({"nodes": [node("n1", "Ålesund Kraft")], "claims": ["c1"], "annotations": []})
            .to_string(),
    ));
    // A field this build does not know, and a number JSON cannot hold.
    let mut unknown = node("n1", "Mumbai Freight");
    unknown["legacyScore"] = json!(3);
    unbuilt.push(bad(17, &snapshot(vec![unknown], vec![])));
    unbuilt.push(bad(
        18,
        r#"{"nodes":[{"id":"n1","name":"N","aliases":[],"description":"","kind":"Organization","sourceRole":"described","properties":{"value":1e400}}],"claims":[],"annotations":[],"relationVocabulary":[]}"#,
    ));
    // Builds: a span whose Source is gone, ids that differ by case or by
    // Unicode normalization, an endpoint repeated, an object with a key twice.
    let built_gone = bad(
        20,
        &snapshot(
            vec![node("n1", "Société Lumière"), node("n2", "Kaapstad Mining")],
            vec![claim(
                "c1",
                "n1",
                "n2",
                &[&span_gone, &span_kept, &span_gone],
            )],
        ),
    );
    let mut repeated = claim("c-rep", "Café", "Cafe\u{301}", &[]);
    repeated["endpoints"]
        .as_array_mut()
        .unwrap()
        .push(json!({"nodeId": "Café", "role": "supplier"}));
    let built_ids = bad(
        21,
        &snapshot(
            vec![
                node("Café", "Café Nord"),
                node("Cafe\u{301}", "Café Sud"),
                node("CAFÉ", "CAFÉ"),
            ],
            vec![
                claim("c1", "Café", "Cafe\u{301}", &[]),
                claim("C1", "Cafe\u{301}", "CAFÉ", &[]),
                repeated,
            ],
        ),
    );
    let built_twice = bad(
        22,
        r#"{"nodes":[{"id":"n0","id":"n1","name":"Northwind","aliases":[],"description":"","kind":"Organization","sourceRole":"described","properties":{}}],"claims":[],"annotations":[],"relationVocabulary":[]}"#,
    );
    // No head; a head without a snapshot row; a snapshot that disagrees with
    // the payload.
    insert_world(&db, "loupist-w30", &world_id(30), None, None);
    let headless_snapshot = world_id(31);
    insert_world(
        &db,
        "loupist-w31",
        &headless_snapshot,
        Some((&revision_id(31), &full)),
        None,
    );
    let divergent = world_id(32);
    insert_world(
        &db,
        "loupist-w32",
        &divergent,
        Some((&revision_id(32), &full)),
        Some(&snapshot(vec![node("n1", "Different snapshot")], vec![])),
    );
    unbuilt.push(divergent);
    let _ = (built_gone, built_ids, built_twice);
    let before = knowledge_thirteen_rows(&db);
    let snapshots_before = snapshot_rows(&db);
    drop(db);

    crate::store::upgrade::reset_knowledge_12_unreadable_for_test();
    drop(SqliteStore::open(&path).unwrap());
    let upgraded = Connection::open(&path).unwrap();
    assert_eq!(
        versions(&upgraded),
        (STORE_SCHEMA_VERSION, KNOWLEDGE_SCHEMA_VERSION)
    );
    let unbuilt: Vec<&str> = unbuilt.iter().map(String::as_str).collect();
    assert_worlds(&upgraded, &unbuilt);
    assert_eq!(
        crate::store::upgrade::knowledge_13_to_14::knowledge_14_unbuilt_for_test() as usize,
        unbuilt.len() + 1,
        "every bad World and the one without a snapshot row are counted"
    );
    assert!(stamp(&upgraded, &good).unwrap().is_some());
    assert!(stamp(&upgraded, &other_owner).unwrap().is_some());
    assert_eq!(
        snapshot_rows(&upgraded),
        snapshots_before,
        "no snapshot byte changed"
    );
    assert_eq!(
        knowledge_thirteen_rows(&upgraded),
        before,
        "nothing 13 wrote changed"
    );
    let evidence: Vec<(String, Option<String>)> = {
        let mut statement = upgraded
            .prepare(
                "SELECT span_id, source_record_id FROM knowledge_world_claim_evidence
                 WHERE world_record_id = ?1 ORDER BY span_id",
            )
            .unwrap();
        let rows = statement
            .query_map([world_id(20)], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        rows
    };
    assert_eq!(
        evidence,
        vec![(span_kept.clone(), Some(world_id(900))), (span_gone, None)],
        "a span no Source holds has no Source; a repeated span is one row"
    );
    let ids: i64 = upgraded
        .query_row(
            "SELECT count(*) FROM knowledge_world_nodes WHERE world_record_id = ?1",
            [world_id(21)],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(ids, 3, "case and normalization variants are separate nodes");
}

/// Ten thousand claims at the cap, citing spans of many Sources: the step
/// finishes, the World is stamped, and the time is reported.
#[test]
fn the_step_builds_a_world_at_the_claim_cap() {
    let root = tempfile::tempdir().unwrap();
    let directory = app_data(&root, "app-data");
    let path = profile_at(&directory, 13);
    let db = raw(&path);
    db.execute_batch("BEGIN").unwrap();
    let sources = 2_000;
    let span = |n: u32| format!("spn_{n:032x}");
    for s in 0..sources {
        insert_source(
            &db,
            "loupist-a",
            &format!("rec_{:032x}", 1_000_000 + s),
            &[span(2 * s), span(2 * s + 1)],
        );
    }
    let names = [
        "Northwind",
        "大阪精密",
        "Lumière SA",
        "Pune Castings",
        "Banco del Sur",
        "삼한전자",
    ];
    let nodes: Vec<_> = (0..1_500)
        .map(|n| node(&format!("n{n}"), &format!("{} {n}", names[n % names.len()])))
        .collect();
    let claims: Vec<_> = (0..10_000u32)
        .map(|c| {
            let a = format!("n{}", c % 1_500);
            let b = format!("n{}", (c * 7 + 1) % 1_500);
            let s1 = span(c % (2 * sources));
            let s2 = span((c * 13 + 1) % (2 * sources));
            claim(&format!("clm_{c}"), &a, &b, &[&s1, &s2])
        })
        .collect();
    let body = snapshot(nodes, claims);
    insert_world(
        &db,
        "loupist-a",
        &world_id(1),
        Some((&revision_id(1), &body)),
        Some(&body),
    );
    db.execute_batch("COMMIT").unwrap();
    let snapshots_before = snapshot_rows(&db);
    drop(db);

    let started = Instant::now();
    drop(SqliteStore::open(&path).unwrap());
    let elapsed = started.elapsed();
    eprintln!("N1R: the 13 → 14 step built 10,000 claims, 1,500 nodes and 20,000 evidence rows over {sources} Sources in {elapsed:?}");
    let upgraded = Connection::open(&path).unwrap();
    assert_worlds(&upgraded, &[]);
    assert_eq!(snapshot_rows(&upgraded), snapshots_before);
    let counts: String = upgraded
        .query_row(
            "SELECT counts_json FROM knowledge_world_tables_state WHERE world_record_id = ?1",
            [world_id(1)],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        counts,
        r#"{"claims":10000,"endpoints":20000,"evidence":20000,"nodes":1500}"#
    );
}

// --- Item 2: interruption ------------------------------------------------

/// Five Worlds of two owners at Knowledge 11.
fn five_worlds_at_eleven(directory: &Path) -> PathBuf {
    five_worlds_at(directory, 11)
}

fn five_worlds_at(directory: &Path, version: i64) -> PathBuf {
    let path = profile_at(directory, version);
    let db = raw(&path);
    // One World per Loupist.
    for n in 1..=5 {
        insert_good_world(&db, &format!("loupist-w{n}"), n, &[]);
    }
    path
}

/// Fails the 13 → 14 step at its last statement, after every table is built:
/// the version write. On disk this leaves what a process death anywhere in
/// the step leaves, since the step is one transaction.
const INTERRUPT_AT_FOURTEEN: &str = "CREATE TRIGGER n1r_interrupt BEFORE UPDATE ON knowledge_schema
     WHEN new.version = 14 BEGIN SELECT RAISE(ABORT, 'interrupted'); END;";

fn world_rows_by_world(db: &Connection) -> BTreeMap<String, Vec<Vec<Value>>> {
    (1..=5)
        .map(|n| (world_id(n), oracle::contents(db, &world_id(n))))
        .collect()
}

#[test]
fn an_upgrade_interrupted_before_fourteen_finishes_at_the_next_start_as_an_uninterrupted_one() {
    let root = tempfile::tempdir().unwrap();
    // The uninterrupted twin.
    let clean_dir = app_data(&root, "clean");
    let clean = five_worlds_at_eleven(&clean_dir);
    drop(SqliteStore::open(&clean).unwrap());
    let clean_db = Connection::open(&clean).unwrap();

    let directory = app_data(&root, "app-data");
    let path = five_worlds_at_eleven(&directory);
    Connection::open(&path)
        .unwrap()
        .execute_batch(INTERRUPT_AT_FOURTEEN)
        .unwrap();
    assert!(
        SqliteStore::open(&path).is_err(),
        "the first start stops in 13 → 14"
    );
    {
        let db = Connection::open(&path).unwrap();
        assert_eq!(
            versions(&db),
            (STORE_SCHEMA_VERSION, 13),
            "the prior steps committed"
        );
        assert_eq!(
            world_tables_exist(&db),
            Vec::<String>::new(),
            "nothing of 14 is left"
        );
        db.execute_batch("DROP TRIGGER n1r_interrupt").unwrap();
    }
    let first_backups = backups(&directory);
    assert_eq!(first_backups.len(), 1, "one backup before the first step");

    drop(SqliteStore::open(&path).unwrap());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        versions(&db),
        (STORE_SCHEMA_VERSION, KNOWLEDGE_SCHEMA_VERSION)
    );
    assert_worlds(&db, &[]);
    assert_eq!(world_rows_by_world(&db), world_rows_by_world(&clean_db));
    assert_eq!(
        knowledge_thirteen_rows(&db),
        knowledge_thirteen_rows(&clean_db)
    );
    let eleven: Vec<_> = backups(&directory)
        .into_iter()
        .filter(|backup| versions(&Connection::open(backup).unwrap()).1 == 11)
        .collect();
    assert_eq!(
        eleven, first_backups,
        "the backup from before the first step exists once"
    );
}

#[test]
fn a_start_after_a_finished_upgrade_does_nothing() {
    let root = tempfile::tempdir().unwrap();
    let directory = app_data(&root, "app-data");
    let path = five_worlds_at_eleven(&directory);
    drop(SqliteStore::open(&path).unwrap());
    let built: BTreeMap<_, _> = {
        let db = Connection::open(&path).unwrap();
        rows_of(&db, &TABLES)
    };
    let backups_after = backups(&directory);
    drop(SqliteStore::open(&path).unwrap());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        rows_of(&db, &TABLES),
        built,
        "the step runs once: built_at_ms is unchanged"
    );
    assert_eq!(backups(&directory), backups_after, "no second backup");
}

/// Disk full while the third World of five is built. SQLite rolls back the
/// whole transaction on SQLITE_FULL; the step must then fail whole, not go on
/// in autocommit and advance the version over a profile without the tables.
#[test]
fn disk_full_inside_the_third_world_leaves_thirteen_or_a_complete_fourteen() {
    let root = tempfile::tempdir().unwrap();
    let directory = app_data(&root, "app-data");
    let path = profile_at(&directory, 13);
    {
        let db = raw(&path);
        for n in [1, 2, 4, 5] {
            insert_good_world(&db, &format!("loupist-w{n}"), n, &[]);
        }
        // The third World is the large one.
        let nodes: Vec<_> = (0..400)
            .map(|n| node(&format!("n{n}"), "Kaapstad Mining"))
            .collect();
        let claims: Vec<_> = (0..2_000)
            .map(|c| {
                claim(
                    &format!("clm_{c}"),
                    &format!("n{}", c % 400),
                    &format!("n{}", (c + 1) % 400),
                    &[],
                )
            })
            .collect();
        let body = snapshot(nodes, claims);
        insert_world(
            &db,
            "loupist-w3",
            &world_id(3),
            Some((&revision_id(3), &body)),
            Some(&body),
        );
    }
    let mut db = Connection::open(&path).unwrap();
    let pages: i64 = db
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap();
    db.execute_batch(&format!("PRAGMA max_page_count = {}", pages + 40))
        .unwrap();
    let outcome = crate::store::upgrade::upgrade_with(
        &mut db,
        None,
        &[
            crate::store::upgrade::STORE,
            crate::store::upgrade::KNOWLEDGE,
        ],
    );
    let version = versions(&db).1;
    let tables = world_tables_exist(&db);
    drop(db);
    eprintln!(
        "N1R: disk full in the step: outcome {outcome:?}, version {version}, tables {tables:?}"
    );
    assert!(
        (version == 13 && tables.is_empty())
            || ([14, KNOWLEDGE_SCHEMA_VERSION].contains(&version) && tables.len() == TABLES.len()),
        "the step left Knowledge {version} with tables {tables:?}"
    );
    // The next start, with room on the disk, completes the ladder.
    drop(SqliteStore::open(&path).unwrap());
    let db = Connection::open(&path).unwrap();
    assert_eq!(versions(&db).1, KNOWLEDGE_SCHEMA_VERSION);
    assert_eq!(world_tables_exist(&db).len(), TABLES.len());
    assert_worlds(&db, &[]);
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    drop(db);
    let mut reopened = Connection::open(&path).unwrap();
    let tx = reopened.transaction().unwrap();
    crate::knowledge::erase_loupist_private(&tx, "loupist-w1").unwrap();
    assert!(oracle::contents(&tx, &world_id(1)).is_empty());
    assert!(stamp(&tx, &world_id(2)).unwrap().is_some());
    tx.commit().unwrap();
}

// --- Item 6: the refusal ---------------------------------------------------

#[test]
fn older_builds_refuse_a_newer_profile_without_writing() {
    let root = tempfile::tempdir().unwrap();
    let directory = app_data(&root, "app-data");
    let path = five_worlds_at_eleven(&directory);
    drop(SqliteStore::open(&path).unwrap());
    let bytes = std::fs::read(&path).unwrap();
    let backups_before = backups(&directory);
    for (store, knowledge) in [
        (STORE_SCHEMA_VERSION, 14),
        (STORE_SCHEMA_VERSION, 13),
        (STORE_SCHEMA_VERSION - 1, 13),
    ] {
        let mut db = Connection::open(&path).unwrap();
        assert!(
            matches!(
                crate::store::upgrade::upgrade_as_build_for_test(&mut db, store, knowledge),
                Err(StoreError::NewerVersion)
            ),
            "a build at store {store}, Knowledge {knowledge} refuses the profile as newer"
        );
        drop(db);
        assert_eq!(std::fs::read(&path).unwrap(), bytes, "nothing is written");
        assert_eq!(backups(&directory), backups_before, "no backup is taken");
    }
    // Admission's in-memory copy refuses it the same way.
    let source = Connection::open(&path).unwrap();
    let standing = crate::store::upgrade::standing(&source).unwrap();
    assert_eq!(standing, crate::store::upgrade::Standing::Current);
}

/// Two starts that stop in 13 → 14 before one that finishes: the backup from
/// before 11 → 12, the only one a build that knows Knowledge 11 can open, must
/// survive the pruning of the finished upgrade.
#[test]
fn the_pre_upgrade_backup_survives_two_interrupted_starts() {
    for version in [11, 12, 13] {
        let root = tempfile::tempdir().unwrap();
        let directory = app_data(&root, "app-data");
        let path = five_worlds_at(&directory, version);
        let original = knowledge_thirteen_rows(&raw(&path));
        Connection::open(&path)
            .unwrap()
            .execute_batch(INTERRUPT_AT_FOURTEEN)
            .unwrap();
        assert!(SqliteStore::open(&path).is_err());
        let first = backups(&directory).pop().unwrap();
        assert!(SqliteStore::open(&path).is_err());
        Connection::open(&path)
            .unwrap()
            .execute_batch("DROP TRIGGER n1r_interrupt")
            .unwrap();
        drop(SqliteStore::open(&path).unwrap());
        assert_eq!(
            versions(&Connection::open(&path).unwrap()).1,
            KNOWLEDGE_SCHEMA_VERSION
        );
        assert_eq!(backups(&directory).len(), 3);

        let restore = app_data(&root, "restore").join("loupist.sqlite3");
        std::fs::copy(&first, &restore).unwrap();
        let mut restored = Connection::open(&restore).unwrap();
        assert_eq!(versions(&restored), (STORE_SCHEMA_VERSION, version));
        assert_eq!(knowledge_thirteen_rows(&restored), original);
        assert_eq!(
            restored
                .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        crate::store::upgrade::upgrade_as_build_for_test(
            &mut restored,
            STORE_SCHEMA_VERSION,
            version,
        )
        .unwrap();
        drop(restored);
        // Remove the test fault embedded in the original image before retrying.
        Connection::open(&restore)
            .unwrap()
            .execute_batch("DROP TRIGGER n1r_interrupt")
            .unwrap();
        drop(SqliteStore::open(&restore).unwrap());
        assert_worlds(&raw(&restore), &[]);
    }
}
