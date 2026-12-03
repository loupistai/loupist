use super::*;
use crate::store::upgrade::upgrade_as_build_for_test;

fn frozen_source(db: &Connection) {
    db.execute_batch(
        "INSERT INTO knowledge_records VALUES ('rec_a','source','owner','Captured',5);
        INSERT INTO knowledge_record_revisions VALUES ('rev_a','rec_a','digest-a','{}','[]',5);
        INSERT INTO knowledge_record_heads VALUES ('rec_a','rev_a');",
    )
    .unwrap();
}

#[test]
fn frozen_fifteen_head_survives_rebuild_and_sixteen_keeps_adjacent_intervals() {
    let dir = tempfile::tempdir().unwrap();
    let path = profile_at(dir.path(), 15);
    frozen_source(&raw(&path));
    let payload = rows_of(&raw(&path), &["knowledge_record_revisions"]);
    let store = SqliteStore::open_folder(&path).unwrap();
    {
        let db = store.lock().unwrap();
        assert_eq!(rows_of(&db, &["knowledge_record_revisions"]), payload);
        db.execute_batch(
            "BEGIN;
            INSERT INTO knowledge_record_revisions VALUES ('rev_b','rec_a','digest-b','{}','[]',5);
            DELETE FROM knowledge_record_heads WHERE record_id='rec_a';
            INSERT INTO knowledge_record_heads VALUES ('rec_a','rev_b');
            COMMIT;",
        )
        .unwrap();
        let intervals=db.prepare("SELECT revision_id,first_generation,end_generation FROM knowledge_revision_intervals ORDER BY first_generation")
            .unwrap().query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,Option<i64>>(2)?))).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
        assert_eq!(
            intervals,
            vec![("rev_a".into(), 0, Some(1)), ("rev_b".into(), 1, None)]
        );
        assert!(db.execute("UPDATE knowledge_record_revisions SET payload_json='null' WHERE revision_id='rev_a'",[]).is_err());
        assert!(db
            .execute(
                "DELETE FROM knowledge_record_revisions WHERE revision_id='rev_a'",
                []
            )
            .is_err());
        assert!(!db
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
    }
    drop(store);
    let mut reopened = raw(&path);
    assert!(upgrade_as_build_for_test(&mut reopened, STORE_SCHEMA_VERSION, 15).is_err());
    drop(reopened);
    let again = SqliteStore::open_folder(&path).unwrap();
    assert_eq!(
        again
            .lock()
            .unwrap()
            .query_row(
                "SELECT revision_id FROM knowledge_record_heads WHERE record_id='rec_a'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "rev_b"
    );
}

#[test]
fn failed_sixteen_upgrade_rolls_back_to_a_readable_fifteen_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = profile_at(dir.path(), 15);
    let db = raw(&path);
    frozen_source(&db);
    db.execute_batch(
        "CREATE TRIGGER fail_sixteen BEFORE UPDATE ON knowledge_schema WHEN NEW.version=16
        BEGIN SELECT RAISE(ABORT,'test interruption'); END;",
    )
    .unwrap();
    let before = rows_of(
        &db,
        &["knowledge_record_heads", "knowledge_record_revisions"],
    );
    drop(db);
    assert!(SqliteStore::open_folder(&path).is_err());
    for copy in std::iter::once(path.clone()).chain(backups(dir.path())) {
        let mut db = raw(&copy);
        assert_eq!(versions(&db).1, 15);
        assert!(!all_tables(&db).contains(&"knowledge_revision_intervals".to_owned()));
        assert_eq!(
            rows_of(
                &db,
                &["knowledge_record_heads", "knowledge_record_revisions"]
            ),
            before
        );
        assert_eq!(
            upgrade_as_build_for_test(&mut db, STORE_SCHEMA_VERSION, 15).unwrap(),
            None
        );
    }
    assert!(!backups(dir.path()).is_empty());
    raw(&path)
        .execute_batch("DROP TRIGGER fail_sixteen")
        .unwrap();
    drop(SqliteStore::open_folder(&path).unwrap());
    assert_eq!(versions(&raw(&path)).1, KNOWLEDGE_SCHEMA_VERSION);
}
