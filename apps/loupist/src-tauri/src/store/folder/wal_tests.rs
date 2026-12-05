use super::tests::{read_cutoff, world_folder};
use super::*;
use crate::{
    knowledge::KnowledgeStore,
    test_fixtures::{chat_session, create_folder_loupist},
};
use std::{sync::mpsc, time::Duration};

#[test]
fn folder_wal_reads_committed_memory_and_other_owners_write_during_publication() {
    let (temporary, store, owner, memory, world) = world_folder();
    let assets = crate::knowledge::staged_embed_assets();
    crate::knowledge::local_model(&assets).unwrap();
    create_folder_loupist(&store, "other", &temporary.path().join("other"));
    let chat = chat_session("visible-chat", &owner.id);
    store.create_chat(&chat).unwrap();
    std::thread::scope(|scope| {
        let mut writer = store.lock_loupist(&owner.id).unwrap();
        let tx = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        tx.execute("UPDATE knowledge_erasure SET armed=1", [])
            .unwrap();
        let (done, received) = mpsc::channel();
        let store = &store;
        scope.spawn(move || {
            let reader = store.lock_loupist_read(&owner.id).unwrap();
            assert!(reader.is_readonly("main").unwrap());
            assert_eq!(
                reader
                    .query_row("SELECT armed FROM knowledge_erasure", [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            drop(reader);
            assert_eq!(
                store.get_chat_in_loupist(&owner.id, &chat.id).unwrap(),
                Some(chat.clone())
            );
            read_cutoff(&memory, &owner, &world).unwrap();
            // A missing derived index on the committed head must let the
            // caller answer from its snapshot while the writer is occupied.
            let index = crate::knowledge::world_extract::query_world(
                &memory,
                &owner.id,
                &world.record_id,
                &world.revision_id,
                "fact",
                &assets,
            )
            .unwrap();
            assert!(index.is_none());
            let other_chat = chat_session("other-chat", "other");
            store.create_chat(&other_chat).unwrap();
            assert!(store
                .get_chat_in_loupist("other", &chat.id)
                .unwrap()
                .is_none());
            assert!(memory
                .try_transact::<()>(|_| panic!("contended writer"))
                .unwrap()
                .is_none());
            done.send(()).unwrap();
        });
        let result = received.recv_timeout(Duration::from_secs(5));
        tx.rollback().unwrap();
        drop(writer);
        result.expect("same-Loupist reads and another writer completed during the transaction");
    });
}

#[test]
fn folder_wal_reader_limit_deadline_and_attach_drain() {
    let (_temporary, store, owner, _memory, _world) = world_folder();
    let readers: Vec<_> = (0..4)
        .map(|_| store.lock_loupist_read(&owner.id).unwrap())
        .collect();
    let blocked = crate::store::bounded_chat_save_within(Duration::from_millis(20), || {
        store.lock_loupist_read(&owner.id)
    });
    assert!(matches!(blocked, Err(StoreError::ChatSaveDeadline)));
    std::thread::scope(|scope| {
        let (done, received) = mpsc::channel();
        let store = &store;
        let owner = &owner.id;
        scope.spawn(move || {
            store
                .with_bot_inbox_chat(owner, |tx, _| {
                    for schema in ["main", "asset_folder"] {
                        let mode: String =
                            tx.pragma_query_value(Some(schema), "journal_mode", |r| r.get(0))?;
                        assert_eq!(mode, "delete");
                    }
                    Ok(())
                })
                .unwrap();
            done.send(()).unwrap();
        });
        assert!(received.recv_timeout(Duration::from_millis(30)).is_err());
        drop(readers);
        received.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    let writer = store.lock_loupist(&owner.id).unwrap();
    assert_eq!(
        writer
            .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    assert_eq!(
        writer
            .query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn folder_wal_checkpoint_failure_retains_registration_and_then_closes_portably() {
    let (temp, store, owner, memory, world) = world_folder();
    let dir = store.loupist_data_dir(&owner.id).unwrap();
    let path = dir.join("loupist.sqlite3");
    let generation = store.folder_generation(&owner.id);
    let pin =
        Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    pin.execute_batch("BEGIN; SELECT count(*) FROM loupist_profiles")
        .unwrap();
    store
        .create_chat(&chat_session("after-reader", &owner.id))
        .unwrap();
    store
        .lock_loupist(&owner.id)
        .unwrap()
        .busy_timeout(Duration::ZERO)
        .unwrap();
    assert!(store.delete_loupist(&owner).is_err());
    assert_eq!(store.folder_generation(&owner.id), generation);
    assert!(crate::app::AppInstanceLock::acquire(&dir).is_err());
    assert!(store.get_loupist_recorded(&owner.id).unwrap().is_some());
    assert!(super::super::schema::sqlite_side_path(&path, "-wal").is_file());
    drop(pin);
    store.delete_loupist(&owner).unwrap();
    assert_eq!(store.folder_generation(&owner.id), 0);
    assert!(memory.read(|_| Ok(())).is_err());
    assert_eq!(&std::fs::read(&path).unwrap()[18..20], &[1, 1]);
    for suffix in ["-wal", "-shm"] {
        assert!(!super::super::schema::sqlite_side_path(&path, suffix).exists());
    }
    let copy = temp.path().join("portable");
    let data = copy.join(".loupist");
    std::fs::create_dir_all(&data).unwrap();
    let copied = data.join("loupist.sqlite3");
    std::fs::copy(path, &copied).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&copied, std::fs::Permissions::from_mode(0o400)).unwrap();
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o500)).unwrap();
    }
    let root = BoundLoupistRoot::open_unbound(copy.canonicalize().unwrap()).unwrap();
    let copied_profile = store.folder_profile(&root).unwrap().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&copied, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    store.register_existing_folder(&copied_profile).unwrap();
    let reopened = KnowledgeStore::for_loupist(store.clone(), &owner.id).unwrap();
    assert_ne!(store.folder_generation(&owner.id), generation);
    read_cutoff(&reopened, &owner, &world).unwrap();
    store.close_folders().unwrap();
    assert!(store.lock_loupist_read(&owner.id).is_err());
}

#[cfg(unix)]
#[test]
fn folder_relocated_close_failure_observes_retained_writer_writes() {
    let (temp, store, owner, _, _) = world_folder();
    let original = store.loupist_data_dir(&owner.id).unwrap();
    let moved = temp.path().canonicalize().unwrap().join("moved-data");
    let generation = store.folder_generation(&owner.id);
    let writer = store.lock_loupist(&owner.id).unwrap();
    writer.busy_timeout(Duration::ZERO).unwrap();
    let old_writer_cache = -1234_i64;
    writer
        .pragma_update(None, "cache_size", old_writer_cache)
        .unwrap();
    checkpoint(&writer).unwrap();
    drop(writer);

    std::fs::rename(&original, &moved).unwrap();
    let moved_root = BoundLoupistRoot::open_unbound(moved.clone()).unwrap();
    let blocker = Connection::open_with_flags(
        moved.join("loupist.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    // An empty WAL can be checkpointed, but this reader blocks leaving WAL.
    blocker
        .execute_batch("BEGIN; SELECT count(*) FROM loupist_profiles")
        .unwrap();
    let error = store
        .retire_folder(&owner.id, Some(&moved_root))
        .err()
        .expect("the external reader still pins the journal mode");
    assert!(matches!(error, StoreError::Sqlite(ref error) if matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )));
    drop(blocker);

    // Restore the registered folder. The disposable alias keeps the already
    // open SQLite handle's second pathname attached to that same inode.
    std::fs::rename(&moved, &original).unwrap();
    std::os::unix::fs::symlink(&original, &moved).unwrap();
    assert_eq!(
        moved.join("loupist.sqlite3").canonicalize().unwrap(),
        original.join("loupist.sqlite3")
    );

    let read_stamp = |armed| {
        let reader = store.lock_loupist_read(&owner.id).unwrap();
        let seen: i64 = reader
            .query_row("SELECT armed FROM knowledge_erasure", [], |row| row.get(0))
            .unwrap();
        assert_eq!(seen, armed);
        reader
            .map_content_stamp()
            .expect("the registered folder can be stamped")
    };
    let mut stamp = read_stamp(0);
    assert_eq!(store.folder_generation(&owner.id), generation);
    for armed in [1_i64, 0] {
        let writer = store.lock_loupist(&owner.id).unwrap();
        let cache: i64 = writer
            .pragma_query_value(None, "cache_size", |row| row.get(0))
            .unwrap();
        assert_ne!(
            cache, old_writer_cache,
            "the relocated writer was installed before close failed"
        );
        assert_eq!(
            writer
                .prepare_cached("UPDATE knowledge_erasure SET armed=?1")
                .unwrap()
                .execute([armed])
                .unwrap(),
            1
        );
        drop(writer);

        let next = read_stamp(armed);
        assert_ne!(next, stamp);
        stamp = next;
    }
    store.close_folders().unwrap();
}

#[test]
fn folder_wal_recovers_committed_frames_after_process_kill() {
    const ENV: &str = "LOUPIST_FOLDER_WAL_KILL_FIXTURE";
    const OWNER: &str = "wal-crash";
    const COLD: &str = "wal-cold-remove";
    if let Some(root) = std::env::var_os(ENV).map(PathBuf::from) {
        let store = SqliteStore::open_catalog(root.join("host.sqlite3")).unwrap();
        store
            .create_chat(&chat_session("paid-commit", OWNER))
            .unwrap();
        store
            .create_chat(&chat_session("cold-commit", COLD))
            .unwrap();
        std::fs::write(root.join("committed"), b"ready").unwrap();
        loop {
            std::thread::park();
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let host = temp.path().join("host.sqlite3");
    let store = SqliteStore::open_catalog(&host).unwrap();
    create_folder_loupist(&store, OWNER, &temp.path().join("workspace"));
    create_folder_loupist(&store, COLD, &temp.path().join("cold"));
    drop(store);
    let test = std::thread::current()
        .name()
        .expect("named test")
        .to_string();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &test])
        .env(ENV, temp.path())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let end = std::time::Instant::now() + Duration::from_secs(15);
    while !temp.path().join("committed").exists() && std::time::Instant::now() < end {
        assert!(
            child.try_wait().unwrap().is_none(),
            "WAL writer exited before committing"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(temp.path().join("committed").exists());
    let database = temp.path().join("workspace/.loupist/loupist.sqlite3");
    assert!(
        super::super::schema::sqlite_side_path(&database, "-wal")
            .metadata()
            .unwrap()
            .len()
            > 32
    );
    let restarted = SqliteStore::open_catalog(&host).unwrap();
    let cold = restarted.get_loupist_recorded(COLD).unwrap().unwrap();
    assert_eq!(restarted.folder_generation(COLD), 0);
    restarted.delete_loupist(&cold).unwrap();
    let cold_db = temp.path().join("cold/.loupist/loupist.sqlite3");
    assert_eq!(&std::fs::read(&cold_db).unwrap()[18..20], &[1, 1]);
    assert!(!super::super::schema::sqlite_side_path(&cold_db, "-wal").exists());
    let copied = temp.path().join("cold-copy.sqlite3");
    std::fs::copy(&cold_db, &copied).unwrap();
    let reader =
        Connection::open_with_flags(copied, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        reader
            .query_row("SELECT id FROM chat_sessions", [], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "cold-commit"
    );
    assert_eq!(
        restarted.get_chat_in_loupist(OWNER, "paid-commit").unwrap(),
        Some(chat_session("paid-commit", OWNER))
    );
    restarted.close_folders().unwrap();
    assert_eq!(&std::fs::read(database).unwrap()[18..20], &[1, 1]);
}

#[cfg(unix)]
#[test]
fn folder_replacing_regular_file_fences_cached_readers_and_callbacks() {
    let (_temp, store, owner, memory, world) = world_folder();
    read_cutoff(&memory, &owner, &world).unwrap();
    let generation = store.folder_generation(&owner.id);
    let dir = store.loupist_data_dir(&owner.id).unwrap();
    let path = dir.join("loupist.sqlite3");
    let original = dir.join("displaced.sqlite3");
    let copy = dir.join("replacement.sqlite3");
    store
        .lock_loupist(&owner.id)
        .unwrap()
        .execute("VACUUM INTO ?1", [copy.to_str().unwrap()])
        .unwrap();
    assert!(store.is_current_folder(&owner.id, generation));
    std::fs::rename(&path, &original).unwrap();
    std::fs::rename(&copy, &path).unwrap();
    assert!(!store.is_current_folder(&owner.id, generation));
    assert!(memory.read(|_| Ok(())).is_err());
    assert!(store.lock_loupist(&owner.id).is_err());
    std::fs::rename(&original, path).unwrap();
    store.close_folders().unwrap();
}

#[test]
fn folder_reservation_scan_refuses_a_live_owner_with_unreadable_reservations() {
    let (temp, store, owner, _memory, _world) = world_folder();
    create_folder_loupist(&store, "admission", &temp.path().join("admission"));
    store
        .lock_loupist(&owner.id)
        .unwrap()
        .execute_batch("ALTER TABLE scheduled_task_runs RENAME TO displaced_runs")
        .unwrap();
    assert!(
        crate::scheduled_tasks::allowance::Admission::prepare(&store, Some("admission")).is_err()
    );
}

#[tokio::test]
async fn folder_shutdown_retries_mode_switch_after_checkpoint_succeeds() {
    let temp = tempfile::tempdir().unwrap();
    let state = crate::app::AppState::for_folder_test(temp.path().join("app"));
    let owner = "portable-shutdown";
    create_folder_loupist(&state.store, owner, &temp.path().join("workspace"));
    let database = state
        .store
        .loupist_data_dir(owner)
        .unwrap()
        .join("loupist.sqlite3");
    let db = state.store.lock_loupist(owner).unwrap();
    db.busy_timeout(Duration::ZERO).unwrap();
    checkpoint(&db).unwrap();
    // An independent reader of an empty WAL does not block TRUNCATE, yet
    // switching to rollback journals still needs an exclusive database lock.
    let external =
        Connection::open_with_flags(&database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    external
        .execute_batch("BEGIN; SELECT COUNT(*) FROM loupist_profiles")
        .unwrap();
    checkpoint(&db).unwrap();
    drop(db);
    assert!(state
        .shutdown()
        .await
        .unwrap_err()
        .message
        .contains("close Loupist folders"));
    assert!(crate::app::AppInstanceLock::acquire(database.parent().unwrap()).is_err());
    assert_eq!(state.store.folder_generation(owner), 0);
    drop(external);
    state.shutdown().await.unwrap();
    assert_eq!(&std::fs::read(database).unwrap()[18..20], &[1, 1]);
}
