use super::*;

#[test]
fn unsupported_persisted_definition_is_retained_and_blocks_a_pending_decision() {
    let (dir, mut store, user) = fixture();
    publish(&mut store, &user, &put("first", 0, edit("個", vec![])));
    store
        .put_draft(&user, &put("next", 1, edit("枚", vec![])))
        .unwrap();
    let request = review(&mut store, &user, "next");
    store.confirm(&user, &request).unwrap();
    drop(store);
    let future = r#"{"settings":{"fields":{"version":2,"fields":[]}},"pins":[]}"#;
    sql(&dir)
        .execute("UPDATE config SET document=? WHERE revision=1", [future])
        .unwrap();
    let mut store = reopen(&dir);
    assert_eq!(
        store.config(&user).unwrap(),
        Config {
            revision: 1,
            state: State::Unsupported
        }
    );
    assert_eq!(store.apply(&user, &request), Err(Error::Unsupported));
    let retained: String = sql(&dir)
        .query_row("SELECT document FROM config", [], |r| r.get(0))
        .unwrap();
    assert_eq!(retained, future);
}

#[test]
fn failed_commit_restores_confirmation_draft_and_head_then_retry_is_exact() {
    let (dir, mut store, user) = fixture();
    store
        .put_draft(&user, &put("d", 0, edit("個", vec![])))
        .unwrap();
    let request = review(&mut store, &user, "d");
    store.confirm(&user, &request).unwrap();
    // Another writer holds the WAL write lock until rollback.
    let reader = sql(&dir);
    reader
        .execute_batch("BEGIN IMMEDIATE; SELECT * FROM receipt;")
        .unwrap();
    assert_eq!(store.apply(&user, &request), Err(Error::Storage));
    reader.execute_batch("ROLLBACK;").unwrap();
    drop(store);
    let mut store = reopen(&dir);
    assert_eq!(store.config(&user).unwrap().revision, 0);
    assert!(store.draft(&user, "d").unwrap().is_some());
    assert_eq!(store.receipt(&user, &request.request_id).unwrap(), None);
    store.apply(&user, &request).unwrap();
    drop(store);
    let mut store = reopen(&dir);
    let receipt = store.receipt(&user, &request.request_id).unwrap().unwrap();
    assert_eq!(receipt.revision, 1);
    assert_eq!(store.apply(&user, &request).unwrap(), receipt);
    assert_eq!(store.config(&user).unwrap().revision, 1);
    assert_eq!(store.draft(&user, "d").unwrap(), None);
    store.set_access(&user.scope, "alice", false).unwrap();
    assert_eq!(
        store.receipt(&user, &request.request_id),
        Err(Error::Denied)
    );
    assert_eq!(store.apply(&user, &request), Err(Error::Denied));
    store.set_access(&user.scope, "alice", true).unwrap();
    assert_eq!(store.apply(&user, &request), Err(Error::Denied));
}

#[test]
fn competing_workspaces_serialize_one_successor_and_require_explicit_rebase() {
    let (dir, mut store, user) = fixture();
    let sibling = Context {
        workspace_id: "other".into(),
        ..user.clone()
    };
    let mut second = reopen(&dir);
    let a = put("same", 0, edit("一", vec![]));
    let b = put("same", 0, edit("二", vec![]));
    store.put_draft(&user, &a).unwrap();
    second.put_draft(&sibling, &b).unwrap();
    let first = review(&mut store, &user, "same");
    let next = review(&mut second, &sibling, "same");
    store.confirm(&user, &first).unwrap();
    second.confirm(&sibling, &next).unwrap();
    let outcomes = std::thread::scope(|scope| {
        let t = scope.spawn(|| store.apply(&user, &first));
        let other = second.apply(&sibling, &next);
        (t.join().unwrap(), other)
    });
    let (loser, stale, mut retry) = match outcomes {
        (Ok(_), Err(Error::HeadConflict)) => (&sibling, next, b),
        (Err(Error::HeadConflict), Ok(_)) => (&user, first, a),
        pair => panic!("expected a single successor, got {pair:?}"),
    };
    assert_eq!(store.config(loser).unwrap().revision, 1);
    assert_eq!(store.draft(loser, "same").unwrap().unwrap().base, 0);
    retry.request_id = "rebase".into();
    retry.expected_revision = 1;
    retry.base = 1;
    store.put_draft(loser, &retry).unwrap();
    assert_eq!(store.apply(loser, &stale), Err(Error::ReviewConflict));
    let rebased = review(&mut store, loser, "same");
    assert_eq!(store.apply(loser, &rebased), Err(Error::Unconfirmed));
    store.confirm(loser, &rebased).unwrap();
    assert_eq!(store.apply(loser, &rebased).unwrap().revision, 2);
}

#[test]
fn rollback_and_off_are_reviewed_successors_even_after_an_additive_migration() {
    let (dir, mut store, user) = fixture();
    publish(&mut store, &user, &put("first", 0, edit("個", vec![])));
    let original = store.config(&user).unwrap().state;
    store
        .put_draft(&user, &put("late", 1, edit("stale", vec![])))
        .unwrap();
    let late = review(&mut store, &user, "late");
    store.confirm(&user, &late).unwrap();
    let off = Document {
        settings: Settings::Off,
        pins: vec![],
    };
    publish(
        &mut store,
        &user,
        &put("disable", 1, Proposal::Edit(off.clone())),
    );
    store
        .put_draft(
            &user,
            &put("restore", 2, Proposal::Rollback { revision: 1 }),
        )
        .unwrap();
    drop(store);
    legacy_layout(&sql(&dir), 4);
    sql(&dir)
        .execute_batch(
            "
             UPDATE config SET annotation='future metadata' WHERE revision=1;
             PRAGMA user_version=4;",
        )
        .unwrap();
    Store::upgrade_stage(dir.path().join("store.db")).unwrap();
    let mut store = reopen(&dir);
    let restore = review(&mut store, &user, "restore");
    assert_eq!(store.apply(&user, &restore), Err(Error::Unconfirmed));
    assert_eq!(store.config(&user).unwrap().state, State::Available(off));
    store.confirm(&user, &restore).unwrap();
    assert_eq!(store.apply(&user, &restore).unwrap().revision, 3);
    assert_eq!(store.config(&user).unwrap().state, original);
    assert_eq!(store.apply(&user, &late), Err(Error::HeadConflict));
    publish(
        &mut store,
        &user,
        &put("blank", 3, Proposal::Rollback { revision: 0 }),
    );
    let head = store.config(&user).unwrap();
    assert_eq!(head.revision, 4);
    assert_eq!(
        head.state,
        State::Available(Document {
            settings: Settings::Blank,
            pins: vec![]
        })
    );
    let edges = sql(&dir)
        .prepare("SELECT parent,revision,rollback_from FROM config ORDER BY revision")
        .unwrap()
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<i64>>(2)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        edges,
        [(0, 1, None), (1, 2, None), (2, 3, Some(1)), (3, 4, Some(0))]
    );
    drop(store);
    sql(&dir).execute_batch("ANALYZE;").unwrap();
    assert_eq!(reopen(&dir).config(&user).unwrap(), head);
    let retained: (i64, String) = sql(&dir)
        .query_row(
            "SELECT user_version,annotation FROM pragma_user_version,config WHERE revision=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(retained, (7, "future metadata".into()));
}

#[test]
fn missing_confirmation_blocks_open_before_any_migration() {
    let scripts = [
        include_str!("../../migrations/0001.sql"),
        include_str!("../../migrations/0002.sql"),
        include_str!("../../migrations/0003.sql"),
    ];
    for version in 1..=3 {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.db");
        let db = sql(&dir);
        for script in &scripts[..version] {
            db.execute_batch(script).unwrap();
        }
        db.execute_batch(
            "PRAGMA application_id=0x41494531;
             INSERT INTO scope_access VALUES ('old','alice',9,1);
             DROP TABLE confirmation;",
        )
        .unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(matches!(Store::open(&path), Err(Error::Unsupported)));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[test]
fn changed_layout_blocks_grants_and_existing_access_without_running_triggers() {
    let (dir, mut store, user) = fixture();
    let path = dir.path().join("store.db");
    let db = sql(&dir);
    db.execute_batch("ANALYZE;").unwrap();
    assert_eq!(store.config(&user).unwrap().revision, 0);
    for change in [
        "CREATE TRIGGER audit AFTER INSERT ON scope_access
         BEGIN UPDATE scope_access SET enabled=0; END;",
        "DROP TRIGGER audit; DROP TABLE confirmation;",
    ] {
        db.execute_batch(change).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert_eq!(
            store.set_access(&user.scope, "bob", true),
            Err(Error::Unsupported)
        );
        assert_eq!(store.config(&user), Err(Error::Unsupported));
        assert!(matches!(Store::open(&path), Err(Error::Unsupported)));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[test]
fn an_unrecognized_upgrade_fences_existing_and_new_handles_without_rewriting_the_file() {
    let (dir, mut store, user) = fixture();
    publish(&mut store, &user, &put("first", 0, edit("one", vec![])));
    let path = dir.path().join("store.db");
    let db = sql(&dir);
    db.execute_batch("UPDATE config SET annotation='preserve me';")
        .unwrap();
    let mut compatible = reopen(&dir);
    // The version changes without a schema cookie change.
    db.execute_batch("PRAGMA user_version=99;").unwrap();
    let before = std::fs::read(&path).unwrap();
    assert_eq!(
        compatible.set_access(&user.scope, "alice", false),
        Err(Error::Unsupported)
    );
    assert!(matches!(Store::open(&path), Err(Error::NewerData)));
    assert_eq!(std::fs::read(&path).unwrap(), before);

    db.execute_batch(
        "PRAGMA user_version=7;
         ALTER TABLE config ADD COLUMN private_data BLOB;
         UPDATE config SET private_data=x'00ff';
         CREATE TABLE future_policy (writer INTEGER NOT NULL);
         INSERT INTO future_policy VALUES (9); PRAGMA wal_checkpoint(TRUNCATE);",
    )
    .unwrap();
    let before = std::fs::read(&path).unwrap();
    let input = put("next", 1, edit("two", vec![]));
    assert_eq!(compatible.put_draft(&user, &input), Err(Error::Unsupported));
    assert_eq!(
        store.bind_route(&user.scope, "new", Some("source")),
        Err(Error::Unsupported)
    );
    let object = ObjectRef {
        source_id: "source".into(),
        object_id: "one".into(),
        revision: "1".into(),
        representation: "json".into(),
    };
    assert_eq!(
        store.remove_passage("local", &object),
        Err(Error::Unsupported)
    );
    drop(compatible);
    drop(store);
    drop(db);
    for _ in 0..2 {
        assert!(matches!(Store::open(&path), Err(Error::Unsupported)));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}
