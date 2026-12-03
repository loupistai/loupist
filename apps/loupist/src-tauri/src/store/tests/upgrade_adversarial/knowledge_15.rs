use super::*;
use crate::knowledge::world_evidence;
use crate::store::tests::upgrade::shape;
use crate::store::upgrade::{upgrade_as_build_for_test, upgrade_ladders_for_test};

const OWNER: &str = "loupist-a";
const DOWNGRADE: &str = include_str!("../fixtures/downgrade-15-to-14.sql");

fn assert_foreign_keys(connection: &Connection) {
    assert!(!connection
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .exists([])
        .unwrap());
}

/// A World published before Knowledge 14, whose v1 projection was built by the
/// same frozen ladder step as on a previously upgraded profile.
fn projected_profile(directory: &Path) -> (PathBuf, String) {
    let path = profile_at(directory, 13);
    let mut db = raw(&path);
    let world = insert_good_world(&db, OWNER, 1, &[]);
    upgrade_ladders_for_test(&mut db, STORE_SCHEMA_VERSION, 14);
    assert!(stamp(&db, &world).unwrap().is_some());
    (path, world)
}

#[test]
fn fresh_knowledge_fifteen_has_all_world_tables() {
    let store = SqliteStore::open_in_memory().unwrap();
    let db = store.lock().unwrap();
    let tables = all_tables(&db);
    for table in TABLES.into_iter().chain(ddl::TABLES.iter().copied()) {
        assert!(tables.iter().any(|name| name == table), "{table}");
    }
    assert_foreign_keys(&db);
}

#[test]
fn direct_and_skipped_release_upgrades_seed_the_head_once() {
    for version in [12, 13, 14] {
        let directory = tempfile::tempdir().unwrap();
        let (path, world) = if version == 14 {
            projected_profile(directory.path())
        } else {
            let path = profile_at(directory.path(), version);
            let world = insert_good_world(&raw(&path), OWNER, 1, &[]);
            (path, world)
        };
        let before = snapshot_rows(&raw(&path));
        {
            let store = SqliteStore::open_folder(&path).unwrap();
            let db = store.lock().unwrap();
            assert_eq!(
                versions(&db),
                (STORE_SCHEMA_VERSION, KNOWLEDGE_SCHEMA_VERSION)
            );
            assert_eq!(snapshot_rows(&db), before);
            assert_eq!(
                crate::knowledge::world_tables::verify(&db, &world),
                crate::knowledge::world_tables::Verdict::Equal
            );
            assert!(db
                .query_row(
                    "SELECT state.projection = 2 AND state.store = 'snapshot'
                         AND length(state.content_digest) = 64
                         AND r.content_digest = state.content_digest
                         AND c.reason = 'first' AND c.seq = 1 AND r.seq = 1 AND state.seq = 1
                         AND s.snapshot_json = c.snapshot_json COLLATE BINARY
                         AND head.dependency_json = c.dependency_json COLLATE BINARY
                         AND head.revision_digest = c.revision_digest
                         AND head.revision_digest = r.revision_digest
                         AND c.counts_json = state.counts_json AND r.counts_json = c.counts_json
                     FROM knowledge_world_tables_state state
                     JOIN knowledge_record_revisions head ON head.revision_id = state.revision_id
                     JOIN knowledge_world_snapshots s ON s.revision_id = head.revision_id
                     JOIN knowledge_world_checkpoints c
                       ON c.world_record_id = state.world_record_id AND c.revision_id = head.revision_id
                     JOIN knowledge_world_revisions r
                       ON r.world_record_id = state.world_record_id AND r.revision_id = head.revision_id
                     WHERE state.world_record_id = ?1",
                    [&world],
                    |row| row.get::<_, bool>(0),
                )
                .unwrap());
            assert_foreign_keys(&db);
            world_evidence::check_start(&db, &world, OWNER).unwrap();
            assert!(world_evidence::read(&db, &world).unwrap().is_some());
        }
        let backup = backups(directory.path());
        assert_eq!(backup.len(), 1);
        assert_eq!(versions(&raw(&backup[0])).1, version);
        assert_eq!(snapshot_rows(&raw(&backup[0])), before);

        let history = &["knowledge_world_checkpoints", "knowledge_world_revisions"];
        let seeded = rows_of(&raw(&path), history);
        assert!(seeded.values().all(|rows| rows.len() == 1));
        let reopened = SqliteStore::open_folder(&path).unwrap();
        assert_eq!(rows_of(&reopened.lock().unwrap(), history), seeded);
        assert_eq!(backups(directory.path()), backup);
    }
}

#[test]
fn corrupt_snapshot_is_copied_byte_for_byte_without_a_projection() {
    let directory = tempfile::tempdir().unwrap();
    let path = profile_at(directory.path(), 13);
    let world = world_id(1);
    let revision = revision_id(1);
    let original = " {\r\n  \"nodes\": [], \"claims\": [ \"大阪 — damaged object\" ], \"annotations\": []\r\n }\n";
    {
        let mut db = raw(&path);
        insert_world(
            &db,
            OWNER,
            &world,
            Some((&revision, original)),
            Some(original),
        );
        upgrade_ladders_for_test(&mut db, STORE_SCHEMA_VERSION, 14);
        assert!(stamp(&db, &world).unwrap().is_none());
    }
    let store = SqliteStore::open_folder(&path).unwrap();
    let db = store.lock().unwrap();
    let (checkpoint, stored): (Vec<u8>, Vec<u8>) = db
        .query_row(
            "SELECT CAST(c.snapshot_json AS BLOB), CAST(s.snapshot_json AS BLOB)
             FROM knowledge_world_checkpoints c
             JOIN knowledge_world_snapshots s
               ON s.record_id = c.world_record_id AND s.revision_id = c.revision_id
             WHERE c.world_record_id = ?1 AND c.seq = 1 AND c.reason = 'first'",
            [&world],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(checkpoint, original.as_bytes());
    assert_eq!(stored, original.as_bytes());
    assert_eq!(versions(&db).1, KNOWLEDGE_SCHEMA_VERSION);
    assert!(stamp(&db, &world).unwrap().is_none());
    assert!(rows_of(&db, &["knowledge_world_revisions"])["knowledge_world_revisions"].is_empty());
}

#[test]
fn knowledge_15_preserves_v1_rows_and_first_checkpoint_when_the_complete_build_fails() {
    for fault in [
        "DROP TRIGGER knowledge_record_revisions_no_update;
         UPDATE knowledge_record_revisions SET dependency_json = '{malformed';",
        "DROP TRIGGER knowledge_world_snapshots_no_update;
         UPDATE knowledge_world_snapshots SET snapshot_json = snapshot_json || char(10);",
        "DROP TRIGGER knowledge_world_snapshots_no_update;
         UPDATE knowledge_world_snapshots SET revision_digest = 'diverged';",
        "CREATE TRIGGER stop_projection AFTER UPDATE ON knowledge_world_tables_state
         BEGIN SELECT RAISE(FAIL, 'projection failed after touching v1 rows'); END;",
    ] {
        let directory = tempfile::tempdir().unwrap();
        let (path, world) = projected_profile(directory.path());
        let mut db = raw(&path);
        db.execute_batch(fault).unwrap();
        let before = rows_of(&db, &TABLES);
        let snapshots = snapshot_rows(&db);
        upgrade_ladders_for_test(&mut db, STORE_SCHEMA_VERSION, 15);
        assert_eq!(versions(&db).1, 15, "{fault}");
        db.execute_batch(DOWNGRADE).unwrap();
        assert_eq!(versions(&db).1, 14, "{fault}");
        assert_eq!(rows_of(&db, &TABLES), before, "{fault}");
        drop(db);

        let store = SqliteStore::open_folder(&path).unwrap();
        let db = store.lock().unwrap();
        assert_eq!(versions(&db).1, KNOWLEDGE_SCHEMA_VERSION, "{fault}");
        assert_eq!(snapshot_rows(&db), snapshots, "{fault}");
        assert!(db.query_row(
            "SELECT state.projection = 1 AND state.seq = 0 AND state.content_digest IS NULL
                 AND checkpoint.reason = 'first' AND checkpoint.seq = 1
                 AND checkpoint.snapshot_json = snapshot.snapshot_json COLLATE BINARY
                 AND checkpoint.dependency_json = revision.dependency_json COLLATE BINARY
             FROM knowledge_world_tables_state state
             JOIN knowledge_world_checkpoints checkpoint ON checkpoint.world_record_id = state.world_record_id
             JOIN knowledge_world_snapshots snapshot ON snapshot.revision_id = checkpoint.revision_id
             JOIN knowledge_record_revisions revision ON revision.revision_id = checkpoint.revision_id
             WHERE state.world_record_id = ?1",
            [&world], |row| row.get::<_, bool>(0),
        ).unwrap(), "{fault}");
        assert!(
            rows_of(&db, &["knowledge_world_revisions"])["knowledge_world_revisions"].is_empty(),
            "{fault}"
        );
    }
}

#[test]
fn knowledge_15_propagates_a_whole_transaction_rollback() {
    let directory = tempfile::tempdir().unwrap();
    let (path, _) = projected_profile(directory.path());
    let db = raw(&path);
    db.execute_batch(
        "CREATE TRIGGER stop_projection AFTER UPDATE ON knowledge_world_tables_state
         BEGIN SELECT RAISE(ROLLBACK, 'projection rolled back the migration'); END;",
    )
    .unwrap();
    let shape_before = shape(&db);
    let rows_before = rows_of(&db, &TABLES);
    drop(db);

    assert!(SqliteStore::open_folder(&path).is_err());
    let db = raw(&path);
    assert_eq!(versions(&db).1, 14);
    assert_eq!(shape(&db), shape_before);
    assert_eq!(rows_of(&db, &TABLES), rows_before);
}

#[test]
fn knowledge_15_frozen_projection_agrees_with_live_rows_for_every_kind() {
    let directory = tempfile::tempdir().unwrap();
    let path = profile_at(directory.path(), 14);
    let world = world_id(1);
    let revision = revision_id(1);
    let db = raw(&path);
    let mut claim_a = claim("c:a", "n1", "n2", &["spn_evidence"]);
    claim_a["qualifiers"] = json!([
        {"key": "superseded_by_span", "value": "spn_end"},
        {"key": "user_dispute", "value": "{\"atMs\":1}"}
    ]);
    let mut first = node("n1", "First");
    first["properties"] = json!({"userAliases":["old text"]});
    let body = json!({
        "nodes": [first, node("n2", "Second")],
        "claims": [claim_a, claim("c2", "n2", "n1", &[])],
        "annotations": [{"topicId": "topic", "markdown": "Notes", "sourceSpanIds": ["spn_note"]}],
        "temporal": {
            "assertions": {"c:a": {"witness": {"span": "spn_assertion", "publication": null}}},
            "links": [{"left": "c:a", "right": "c2", "sameAssertion": true,
                       "selectedBy": {"span": "spn_link", "publication": null}}]
        }
    })
    .to_string();
    insert_world_with_dependencies(
        &db,
        OWNER,
        &world,
        Some((&revision, &body)),
        Some(&body),
        &[crate::knowledge::EvidenceRevision {
            record_id: "rec_source".into(),
            revision_digest: "digest".into(),
            role: crate::knowledge::DependencyRole::WorldSource,
        }],
    );
    drop(db);

    let store = SqliteStore::open_folder(&path).unwrap();
    let db = store.lock().unwrap();
    use crate::knowledge::world_tables::{self, oracle, Verdict};
    assert_eq!(world_tables::verify(&db, &world), Verdict::Equal);
    assert_eq!(
        oracle::contents(&db, &world),
        oracle::rebuilt(&db, &world, OWNER, &revision, &body)
    );
}

#[test]
fn failed_fifteen_step_rolls_back_and_keeps_the_original_backup_across_retries() {
    for version in [13, 14] {
        let directory = tempfile::tempdir().unwrap();
        let (path, world) = if version == 14 {
            projected_profile(directory.path())
        } else {
            let path = profile_at(directory.path(), version);
            let world = insert_good_world(&raw(&path), OWNER, 1, &[]);
            (path, world)
        };
        let db = raw(&path);
        db.execute_batch(
            "CREATE TRIGGER interrupt_fifteen BEFORE UPDATE ON knowledge_schema
             WHEN new.version = 15 BEGIN SELECT RAISE(ROLLBACK, 'interrupted'); END;",
        )
        .unwrap();
        let before = snapshot_rows(&db);
        let expected_shape = {
            let mut copy = Connection::open_in_memory().unwrap();
            rusqlite::backup::Backup::new(&db, &mut copy)
                .unwrap()
                .step(-1)
                .unwrap();
            upgrade_ladders_for_test(&mut copy, STORE_SCHEMA_VERSION, 14);
            shape(&copy)
        };
        drop(db);

        assert!(SqliteStore::open_folder(&path).is_err());
        let initial_backup = backups(directory.path()).pop().unwrap();
        let backup_bytes = std::fs::read(&initial_backup).unwrap();
        assert!(SqliteStore::open_folder(&path).is_err());
        let pending_backups = backups(directory.path());
        assert_eq!(pending_backups.len(), 2);
        {
            let db = raw(&path);
            assert_eq!(versions(&db).1, 14);
            assert_eq!(shape(&db), expected_shape);
            assert_eq!(snapshot_rows(&db), before);
            assert!(stamp(&db, &world).unwrap().is_some());
            db.execute_batch("DROP TRIGGER interrupt_fifteen").unwrap();
        }
        drop(SqliteStore::open_folder(&path).unwrap());
        assert_eq!(versions(&raw(&path)).1, KNOWLEDGE_SCHEMA_VERSION);
        let retained = backups(directory.path());
        assert_eq!(retained.len(), 3);
        assert!(pending_backups
            .iter()
            .all(|backup| retained.contains(backup)));
        assert_eq!(std::fs::read(&initial_backup).unwrap(), backup_bytes);
        let mut restored = raw(&initial_backup);
        assert_eq!(versions(&restored).1, version);
        assert_eq!(snapshot_rows(&restored), before);
        assert_eq!(
            upgrade_as_build_for_test(&mut restored, STORE_SCHEMA_VERSION, version).unwrap(),
            None
        );
        assert_foreign_keys(&restored);
    }
}

#[test]
fn downgrade_restores_knowledge_fourteen_schema_and_snapshot_projection() {
    let directory = tempfile::tempdir().unwrap();
    let (path, world) = projected_profile(directory.path());
    let db = raw(&path);
    let before_shape = shape(&db);
    let before_snapshots = snapshot_rows(&db);
    let before_projection = rows_of(&db, &TABLES);
    drop(db);

    let mut db = raw(&path);
    upgrade_ladders_for_test(&mut db, STORE_SCHEMA_VERSION, 15);
    db.execute_batch(DOWNGRADE).unwrap();
    assert_eq!(versions(&db), (STORE_SCHEMA_VERSION, 14));
    assert_eq!(shape(&db), before_shape);
    assert_eq!(snapshot_rows(&db), before_snapshots);
    assert_eq!(rows_of(&db, &TABLES), before_projection);
    assert_eq!(
        upgrade_as_build_for_test(&mut db, STORE_SCHEMA_VERSION, 14).unwrap(),
        None
    );
    assert!(stamp(&db, &world).unwrap().is_some());
    assert_foreign_keys(&db);
}

#[test]
fn owner_erasure_clears_every_world_table_and_evidence() {
    let directory = tempfile::tempdir().unwrap();
    let path = profile_at(directory.path(), 13);
    let db = raw(&path);
    let world = insert_good_world(&db, OWNER, 1, &["spn-a"]);
    let other = insert_good_world(&db, "loupist-b", 2, &[]);
    drop(db);
    drop(SqliteStore::open_folder(&path).unwrap());
    let mut db = raw(&path);
    world_evidence::check(&db, &world, &revision_id(1)).unwrap();
    world_evidence::check(&db, &other, &revision_id(2)).unwrap();
    // Seed every table after the checks, which repair synthetic projection rows.
    db.execute_batch(&format!(
        "PRAGMA foreign_keys = ON;
         BEGIN;
         INSERT INTO knowledge_turns VALUES ('turn-a', '{OWNER}', 'chat-a', 1);
         INSERT INTO knowledge_world_deliveries VALUES
            ('del-a', 'turn-a', '{OWNER}', '{world}', '{revision}', 'digest', '{{}}', 'digest', 1);
         INSERT INTO knowledge_world_reading_facts VALUES ('ep-a', zeroblob(32));
         INSERT INTO knowledge_world_episodes (
            episode_id, loupist_id, world_record_id, job_id, sealed_revision_id,
            source_record_id, source_revision_id, span_id, changes_json, backfilled, created_at_ms
         ) VALUES ('ep-a', '{OWNER}', '{world}', 'job-a', '{revision}', 'rec-source', 'rev-source', 'spn-a', '{{}}', 1, 1);
         INSERT INTO knowledge_world_annotations VALUES ('{world}', 'topic-a', '{{}}');
         INSERT INTO knowledge_world_links VALUES ('{world}', 0, 'clm_a', 'clm_b', '{{}}');
         INSERT INTO knowledge_world_witnesses VALUES ('{world}', 'link', '0', 'spn-a');
         INSERT INTO knowledge_world_dependencies VALUES ('{world}', 'rec-source', 'evidence', 'digest');
         INSERT INTO knowledge_world_row_log VALUES ('{world}', 1, 'claim', 'clm_a', NULL, '{{}}');
         INSERT INTO knowledge_world_identity_log (
            world_record_id, decision_id, seq, at_ms, origin, kind, survivor_node_id
         ) VALUES ('{world}', 'idd-a', 1, 1, 'resolver', 'resolved', 'n-osaka');
         INSERT INTO knowledge_world_identity_claims VALUES ('{world}', 'idd-a', 'clm_a', 'supplier', NULL);
         COMMIT;",
        revision = revision_id(1)
    )).unwrap();
    let evidence = world_evidence::read(&db, &other).unwrap().unwrap();
    let tables: Vec<_> = all_tables(&db)
        .into_iter()
        .filter(|name| name.starts_with("knowledge_world_"))
        .collect();
    let tables: Vec<_> = tables.iter().map(String::as_str).collect();
    // Require evidence of erasure for every table the current schema defines.
    // A newly added table needs fixture content before this test can pass.
    for (table, rows) in rows_of(&db, &tables) {
        assert!(!rows.is_empty(), "fixture has no rows in {table}");
    }
    let tx = db.transaction().unwrap();
    crate::knowledge::erase_loupist_private(&tx, OWNER).unwrap();
    assert!(world_evidence::read(&tx, &world).unwrap().is_none());
    assert_eq!(world_evidence::read(&tx, &other).unwrap(), Some(evidence));
    assert_eq!(
        crate::knowledge::world_tables::verify(&tx, &other),
        crate::knowledge::world_tables::Verdict::Equal
    );
    assert!(tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_world_checkpoints WHERE world_record_id = ?1)",
            [&other],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    crate::knowledge::erase_loupist_private(&tx, "loupist-b").unwrap();
    tx.commit().unwrap();
    for (table, rows) in rows_of(&db, &tables) {
        assert!(rows.is_empty(), "owner erasure left rows in {table}");
    }
    assert!(!db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM app_settings WHERE id GLOB 'world_storage_evidence:*')",
            [],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    assert_foreign_keys(&db);
}
