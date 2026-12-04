use super::*;
use crate::{
    domain::ChatMessage,
    test_fixtures::{chat_message, chat_session, create_folder_loupist, loupist_profile},
};
use std::path::{Path, PathBuf};

const OWNER: &str = "owner-a";
const START: i64 = 1_800_000_000_000;
fn seed(store: &SqliteStore, owner: &str, thread: &str) -> ChatSession {
    let mut chat = chat_session(thread, owner);
    chat.messages
        .push(chat_message("user", ChatRole::User, "remember this"));
    store.create_chat(&chat).unwrap();
    chat
}
fn answer(base: &ChatSession, reply: &str) -> ChatSession {
    let mut chat = base.clone();
    chat.messages.push(ChatMessage {
        created_at_ms: START,
        ..chat_message(reply, ChatRole::Assistant, "saved answer")
    });
    chat.updated_at_ms = START;
    chat
}
fn staged(store: &SqliteStore, chat: &ChatSession, reply: &str, bytes: &[u8]) -> Prepared {
    let witness = capture_witness(store, &chat.loupist_id, START - 1).unwrap();
    stage(
        store,
        chat,
        reply,
        "user",
        "run",
        witness,
        1,
        bytes.len(),
        || Ok(bytes.into()),
        vec!["offered".into()],
        vec![],
        START,
    )
    .unwrap()
}
fn t1(store: &SqliteStore, old: &ChatSession, new: &ChatSession, p: &Prepared) {
    store
        .replace_chat_with(old, new, |tx| {
            assert!(publish(tx, p)?);
            Ok(())
        })
        .unwrap()
}
fn path(root: &Path, h: &PendingHeaderV1) -> PathBuf {
    root.join("knowledge-blobs")
        .join("pending-v1")
        .join(owner_token(&h.loupist_id))
        .join(thread_token(&h.loupist_id, &h.thread_id))
        .join(&h.nonce)
}
fn status(store: &SqliteStore, owner: &str, thread: &str, reply: &str) -> Option<(String, u64)> {
    overlays_in(&store.lock_loupist(owner).unwrap(), owner, thread)
        .unwrap()
        .remove(reply)
}
fn new_store(path: &Path) -> SqliteStore {
    let db = SqliteStore::open(path).unwrap();
    db.create_loupist(&loupist_profile(OWNER)).unwrap();
    db
}

#[test]
fn crash_matrix_reopen_twice() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("main.sqlite3");
    let store = new_store(&database);
    let original = seed(&store, OWNER, "one");
    let saved = answer(&original, "answer");
    let abandoned = staged(&store, &saved, "answer", b"before checkpoint");
    let abandoned_path = path(dir.path(), &abandoned.header);
    assert!(abandoned_path.exists());
    let aborted = store.replace_chat_with(&original, &saved, |tx| {
        assert!(publish(tx, &abandoned)?);
        Err(StoreError::Conflict("injected T1 rollback"))
    });
    assert!(aborted.is_err());
    reconcile(&store, OWNER, START).unwrap();
    assert!(
        abandoned_path.exists(),
        "active leases survive idle reconciliation"
    );
    drop(abandoned);
    drop(store);
    let store = SqliteStore::open(&database).unwrap();
    reconcile(&store, OWNER, START).unwrap();
    assert!(!abandoned_path.exists());
    assert_eq!(
        store.get_chat(&original.id).unwrap(),
        Some(original.clone())
    );

    let ticket = staged(&store, &saved, "answer", b"after checkpoint");
    t1(&store, &original, &saved, &ticket);
    let file = path(dir.path(), &ticket.header);
    drop(ticket);
    drop(store);
    let store = SqliteStore::open(&database).unwrap();
    reconcile(&store, OWNER, START + 1).unwrap();
    let head = tickets(&store, OWNER).unwrap().pop().unwrap();
    assert_eq!(head.state, SaveState::Pending);
    assert_eq!(head.generation, 2);
    assert!(file.exists());
    reconcile(&store, OWNER, START + 2).unwrap();
    assert_eq!(tickets(&store, OWNER).unwrap(), vec![head.clone()]);
    let claimed = claim(&store, &head, START + 2).unwrap();
    assert_eq!(read(&store, &claimed.header).unwrap(), b"after checkpoint");
    let rollback: StoreResult<()> = with_tx(&store, OWNER, |tx| {
        consume(tx, &claimed.header)?;
        tx.execute(
            "INSERT INTO main.app_settings VALUES('atomic-test','true')",
            [],
        )?;
        Err(StoreError::Conflict("injected T2 rollback"))
    });
    assert!(rollback.is_err());
    assert!(get::<bool>(&store.lock().unwrap(), "atomic-test")
        .unwrap()
        .is_none());
    assert_eq!(
        tickets(&store, OWNER).unwrap(),
        vec![claimed.header.clone()]
    );
    with_tx(&store, OWNER, |tx| {
        tx.execute(
            "INSERT INTO main.app_settings VALUES('atomic-test','true')",
            [],
        )?;
        consume(tx, &claimed.header)
    })
    .unwrap();
    assert!(with_tx(&store, OWNER, |tx| consume(tx, &claimed.header)).is_err());
    with_tx(&store, OWNER, |tx| {
        assert!(consumed_in(tx, &claimed.header)?);
        let mut other = claimed.header.clone();
        other.nonce = uuid::Uuid::new_v4().simple().to_string();
        assert!(!consumed_in(tx, &other)?);
        Ok(())
    })
    .unwrap();
    let generation = claimed.header.generation + 1;
    drop(claimed);
    drop(store);
    for _ in 0..2 {
        let store = SqliteStore::open(&database).unwrap();
        reconcile(&store, OWNER, START + 3).unwrap();
        assert!(tickets(&store, OWNER).unwrap().is_empty());
        assert_eq!(
            status(&store, OWNER, "one", "answer"),
            Some(("applied".into(), generation))
        );
        assert_eq!(
            get::<bool>(&store.lock().unwrap(), "atomic-test").unwrap(),
            Some(true)
        );
        assert!(!file.exists());
        assert_eq!(store.get_chat("one").unwrap().unwrap().messages.len(), 2);
    }
}

#[test]
fn reservations_cover_encoder_failure_quota_and_partial_unlink() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    let saved = answer(&seed(&store, OWNER, "one"), "answer");
    let witness = capture_witness(&store, OWNER, START).unwrap();
    let encode_called = std::cell::Cell::new(false);
    let too_big = stage(
        &store,
        &saved,
        "answer",
        "user",
        "run",
        witness.clone(),
        1,
        MAX_BYTES + 1,
        || {
            encode_called.set(true);
            Ok(Vec::new())
        },
        vec![],
        vec![],
        START,
    );
    assert!(too_big.is_err() && !encode_called.get());
    let ok = stage(
        &store,
        &saved,
        "answer",
        "user",
        "run",
        witness.clone(),
        1,
        MAX_BYTES,
        || {
            assert_eq!(used(&store.lock().unwrap(), OWNER)?, MAX_BYTES);
            Err(StoreError::Conflict("crash before file allocation"))
        },
        vec![],
        vec![],
        START,
    );
    assert!(ok.is_err());
    reconcile(&store, OWNER, START).unwrap();
    assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 0);

    let ticket = staged(&store, &saved, "answer", b"small");
    let file = path(dir.path(), &ticket.header);
    let partial = file.with_extension("partial");
    std::fs::rename(&file, &partial).unwrap();
    std::fs::create_dir(&file).unwrap(); // unlinkat refuses a directory
    drop(ticket);
    assert!(reconcile(&store, OWNER, START).is_err());
    assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 5);
    std::fs::remove_dir(&file).unwrap();
    reconcile(&store, OWNER, START).unwrap();
    assert!(!partial.exists());
    assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 0);
}

#[test]
fn reset_clock_rollback_and_same_reply_in_another_owner() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    store.create_loupist(&loupist_profile("owner-b")).unwrap();
    let a = seed(&store, OWNER, "one");
    let b = seed(&store, "owner-b", "two");
    let saved_a = answer(&a, "same");
    let saved_b = answer(&b, "same");
    let p = staged(&store, &saved_a, "same", b"erase pending data");
    let q = staged(&store, &saved_b, "same", b"keep pending data");
    t1(&store, &b, &saved_b, &q);
    let blobs = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs")).unwrap();
    with_tx(&store, OWNER, |tx| {
        let counts = crate::knowledge::memory_reset::preview(tx, OWNER).unwrap();
        assert_eq!(
            counts,
            crate::knowledge::memory_reset::ResetCounts::default()
        );
        crate::knowledge::memory_reset::reset(tx, &blobs, OWNER, &counts, START - 10_000).unwrap();
        Ok(())
    })
    .unwrap();
    reconcile(&store, OWNER, START).unwrap();
    assert!(!path(dir.path(), &p.header).exists());
    store
        .replace_chat_with(&a, &saved_a, |tx| {
            assert!(!publish(tx, &p)?);
            Ok(())
        })
        .unwrap();
    assert_eq!(status(&store, OWNER, "one", "same").unwrap().0, "reset");
    assert!(matches!(
        wake(&store, OWNER, "one", "same", START),
        Err(StoreError::Conflict("pending_save_reset"))
    ));
    assert_eq!(tickets(&store, "owner-b").unwrap(), vec![q.header.clone()]);
    assert_eq!(read(&store, &q.header).unwrap(), b"keep pending data");
}

#[test]
fn a_newer_payload_with_valid_authority_is_retired_on_both_launches() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("main.sqlite3");
    let store = new_store(&database);
    let original = seed(&store, OWNER, "thread");
    let saved = answer(&original, "answer");
    let prepared = staged(&store, &saved, "answer", b"future-format-private-data");
    t1(&store, &original, &saved, &prepared);
    let mut header = prepared.header.clone();
    drop(prepared);
    header.payload_version = 3;
    // Model a future writer with a genuine local admission and intact bytes.
    with_tx(&store, OWNER, |tx| {
        let proof = header.attestation()?;
        let mut admission = get::<Admission>(tx, &admission_key(&header))?.unwrap();
        admission.proof.clone_from(&proof);
        let mut charge = get::<Charge>(tx, &header.file())?.unwrap();
        charge.admission = proof;
        put(tx, &admission_key(&header), &admission)?;
        put(tx, &header.file(), &charge)?;
        put(tx, &header.key(TICKET), &header)
    })
    .unwrap();
    let file = path(dir.path(), &header);
    assert!(file.exists());
    drop(store);
    for launch in 1..=2 {
        let store = SqliteStore::open(&database).unwrap();
        reconcile(&store, OWNER, START + launch).unwrap();
        assert!(tickets(&store, OWNER).unwrap().is_empty());
        assert_eq!(
            status(&store, OWNER, "thread", "answer").unwrap().0,
            "unsupported"
        );
        assert!(wake(&store, OWNER, "thread", "answer", START + launch).is_err());
        assert_eq!(store.get_chat("thread").unwrap().as_ref(), Some(&saved));
        assert!(!file.exists());
        assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 0);
    }
}

#[test]
fn retries_preserve_order_backoff_expiry_and_independent_chat() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    let first = seed(&store, OWNER, "same-thread");
    let after = answer(&first, "first");
    let p = staged(&store, &after, "first", b"one");
    t1(&store, &first, &after, &p);
    mark_pending(&store, &p.header, START, false).unwrap();
    drop(p);
    let later = answer(&after, "second");
    let p = staged(&store, &later, "second", b"two");
    t1(&store, &after, &later, &p);
    mark_pending(&store, &p.header, START, false).unwrap();
    drop(p);
    let other = seed(&store, OWNER, "different");
    let saved = answer(&other, "first");
    let p = staged(&store, &saved, "first", b"unrelated");
    t1(&store, &other, &saved, &p);
    mark_pending(&store, &p.header, START + 1000, false).unwrap();
    drop(p);
    let find = |thread: &str, reply: &str| {
        tickets(&store, OWNER)
            .unwrap()
            .into_iter()
            .find(|h| h.thread_id == thread && h.message_id == reply)
            .unwrap()
    };
    assert!(claim(&store, &find("same-thread", "second"), START).is_err());
    let other = claim(&store, &find("different", "first"), START + 1000).unwrap();
    let mut now = START + 1000;
    for minutes in [1, 5, 30, 120, 120] {
        let head = find("same-thread", "first");
        let p = claim(&store, &head, now).unwrap();
        mark_pending(&store, &p.header, now, true).unwrap();
        drop(p);
        assert_eq!(
            find("same-thread", "first").due_at_ms,
            now + minutes * 60_000
        );
        assert!(claim(&store, &find("same-thread", "first"), now).is_err());
        now += 1;
        wake(&store, OWNER, "same-thread", "first", now).unwrap();
    }
    reconcile(&store, OWNER, START + LIFETIME - 1).unwrap();
    assert_eq!(tickets(&store, OWNER).unwrap().len(), 3);
    reconcile(&store, OWNER, START + LIFETIME).unwrap();
    assert_eq!(
        status(&store, OWNER, "same-thread", "first").unwrap().0,
        "expired"
    );
    assert_eq!(tickets(&store, OWNER).unwrap(), vec![other.header]);
}

#[cfg(unix)]
#[test]
fn private_name_substitution_never_reads_or_unlinks_outside() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    let base = seed(&store, OWNER, "one");
    let saved = answer(&base, "reply");
    let p = staged(&store, &saved, "reply", b"private");
    t1(&store, &base, &saved, &p);
    let file = path(dir.path(), &p.header);
    assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    let external = dir.path().join("untouched");
    std::fs::write(&external, b"private").unwrap();
    std::fs::remove_file(&file).unwrap();
    symlink(&external, &file).unwrap();
    assert!(read(&store, &p.header).is_err());
    drop(p);
    reconcile(&store, OWNER, START).unwrap();
    assert!(file.symlink_metadata().is_err());
    assert_eq!(std::fs::read(&external).unwrap(), b"private");
    assert_eq!(
        status(&store, OWNER, "one", "reply").unwrap().0,
        "unavailable"
    );
}

#[test]
fn folder_primary_save_rolls_back_both_files_and_restores_journal_modes() {
    let dir = tempfile::tempdir().unwrap();
    let catalog = SqliteStore::open_catalog(dir.path().join("app/catalog.db")).unwrap();
    create_folder_loupist(&catalog, OWNER, &dir.path().join("folder"));
    catalog
        .lock()
        .unwrap()
        .execute("INSERT INTO main.app_settings VALUES('poison','1')", [])
        .unwrap();
    catalog
        .lock_loupist(OWNER)
        .unwrap()
        .execute("INSERT INTO main.app_settings VALUES('poison','2')", [])
        .unwrap();
    let edit = |tx: &Transaction<'_>, alias: &str| -> StoreResult<()> {
        assert_eq!(alias, "save_catalog");
        for schema in ["main", "save_catalog"] {
            let mode: String = tx.pragma_query_value(Some(schema), "journal_mode", |r| r.get(0))?;
            let sync: i64 = tx.pragma_query_value(Some(schema), "synchronous", |r| r.get(0))?;
            assert_eq!(mode, "delete");
            assert_eq!(sync, 2);
        }
        let values: (String, String) = tx.query_row(
            "SELECT m.data_json,c.data_json FROM main.app_settings m
            JOIN save_catalog.app_settings c USING(id) WHERE m.id='poison'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(values, ("2".into(), "1".into()));
        tx.execute(
            "UPDATE main.app_settings SET data_json='3' WHERE id='poison'",
            [],
        )?;
        tx.execute(
            "UPDATE save_catalog.app_settings SET data_json='4' WHERE id='poison'",
            [],
        )?;
        Ok(())
    };
    assert!(catalog
        .with_save_catalog(OWNER, |tx, alias| {
            edit(tx, alias)?;
            Err::<(), _>(StoreError::Conflict("abort both databases"))
        })
        .is_err());
    catalog.with_save_catalog(OWNER, edit).unwrap();
    assert_eq!(
        get::<u32>(&catalog.lock().unwrap(), "poison").unwrap(),
        Some(4)
    );
    let folder = catalog.lock_loupist(OWNER).unwrap();
    assert_eq!(get::<u32>(&folder, "poison").unwrap(), Some(3));
    assert_eq!(
        folder
            .query_row(
                "SELECT COUNT(*) FROM pragma_database_list WHERE name='save_catalog'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    drop(folder);
    assert_eq!(
        catalog
            .lock()
            .unwrap()
            .pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
}

#[test]
fn accessible_and_offline_remove_revoke_before_next_bind() {
    for offline in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("folder");
        let parked = dir.path().join("unplugged");
        let app = dir.path().join("app/catalog.db");
        let store = SqliteStore::open_catalog(&app).unwrap();
        create_folder_loupist(&store, OWNER, &root);
        let profile = store.get_loupist_recorded(OWNER).unwrap().unwrap();
        let base = seed(&store, OWNER, "thread");
        let saved = answer(&base, "reply");
        let p = staged(&store, &saved, "reply", b"retire only these bytes");
        t1(&store, &base, &saved, &p);
        let h = p.header.clone();
        drop(p);
        drop(store);
        let store = SqliteStore::open_catalog(&app).unwrap();
        if offline {
            std::fs::rename(&root, &parked).unwrap();
        }
        store.delete_loupist(&profile).unwrap();
        assert!(store.get_loupist_recorded(OWNER).unwrap().is_none());
        if offline {
            assert!(path(&parked.join(".loupist"), &h).exists());
            std::fs::rename(&parked, &root).unwrap();
        } else {
            assert!(!path(&root.join(".loupist"), &h).exists());
        }
        drop(store);
        let store = SqliteStore::open_catalog(&app).unwrap();
        let bound = BoundLoupistRoot::open_unbound(root.canonicalize().unwrap()).unwrap();
        let imported = store.folder_profile(&bound).unwrap().unwrap();
        store.register_existing_folder(&imported).unwrap();
        assert!(tickets(&store, OWNER).unwrap().is_empty());
        assert!(!path(&root.join(".loupist"), &h).exists());
        assert_eq!(
            store
                .get_chat_in_loupist(OWNER, "thread")
                .unwrap()
                .unwrap()
                .messages,
            saved.messages
        );
        assert_eq!(
            status(&store, OWNER, "thread", "reply").unwrap().0,
            "revoked"
        );
    }
}

#[test]
fn oldest_pending_eviction_preserves_live_reservation_and_shared_blob() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    let base = seed(&store, OWNER, "chat-a");
    let saved = answer(&base, "a");
    let p = staged(&store, &saved, "a", b"one");
    t1(&store, &base, &saved, &p);
    let bytes = b"shared committed Source";
    let digest = promote(&store, &p.header, bytes).unwrap();
    let blobs = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs")).unwrap();
    with_tx(&store,OWNER,|tx|{
        tx.execute("INSERT INTO knowledge_blobs(digest,byte_length,media_type,created_at_ms) VALUES(?1,?2,'text/plain',?3)",
            params![digest,bytes.len() as i64,START])?;
        Ok(())
    }).unwrap();
    mark_pending(&store, &p.header, START, false).unwrap();
    drop(p);
    let base = seed(&store, OWNER, "chat-b");
    let saved = answer(&base, "b");
    let p = staged(&store, &saved, "b", b"two");
    t1(&store, &base, &saved, &p);
    let original = path(dir.path(), &p.header);
    let witness = capture_witness(&store, OWNER, START).unwrap();
    let next = answer(&saved, "c");
    let denied = stage(
        &store,
        &next,
        "c",
        "user",
        "run",
        witness,
        1,
        MAX_BYTES,
        || panic!("insufficient budget"),
        vec![],
        vec![],
        START,
    );
    assert!(denied.is_err());
    assert_eq!(status(&store, OWNER, "chat-a", "a").unwrap().0, "evicted");
    assert_eq!(
        std::fs::read(blobs.path_for(&digest).unwrap()).unwrap(),
        bytes
    );
    assert!(original.exists());
    assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 3);
}

#[test]
fn store_15_ladder_is_atomic_and_refuses_the_store_14_knowledge_15_reader() {
    use super::super::upgrade::{
        upgrade_as_build_for_test, upgrade_ladders_for_test, BASELINE_FIXTURE,
    };
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(BASELINE_FIXTURE).unwrap();
    upgrade_ladders_for_test(&mut db, 14, 15);
    // A conflicting schema object is a failed migration, including its version.
    db.execute_batch("CREATE TABLE pending_save_by_chat(dummy TEXT)")
        .unwrap();
    assert!(upgrade_as_build_for_test(&mut db, 15, 15).is_err());
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        14
    );
    db.execute_batch("DROP TABLE pending_save_by_chat").unwrap();
    upgrade_ladders_for_test(&mut db, 15, 15);
    assert!(matches!(
        upgrade_as_build_for_test(&mut db, 14, 15),
        Err(StoreError::NewerVersion)
    ));
    assert_eq!(db.query_row("SELECT count(*) FROM main.sqlite_schema WHERE name='pending_save_by_chat' AND type='index'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
}

#[test]
fn invalid_header_length_epoch_and_catalog_proof_never_authorize_another_reply() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("database"));
    let base = seed(&store, OWNER, "thread");
    let saved = answer(&base, "a");
    let p = staged(&store, &saved, "a", b"root payload");
    t1(&store, &base, &saved, &p);
    assert!(locally_admitted(&store, &p.header).unwrap());
    let mut forged = p.header.clone();
    forged.user_id = "a-different-user".into();
    assert!(!locally_admitted(&store, &forged).unwrap());
    assert!(with_tx(&store, OWNER, |tx| consume(tx, &forged)).is_err());

    let name = path(dir.path(), &p.header);
    let ticket = p.header.key(TICKET);
    drop(p);
    store.lock().unwrap().execute("UPDATE main.app_settings SET data_json=json_object('loupistId',?2,'oversized',?3) WHERE id=?1",
        params![ticket,OWNER,"x".repeat(MAX_HEADER+1)]).unwrap();
    assert!(status(&store, OWNER, "thread", "a").is_none());
    assert!(store
        .get_chat_in_loupist(OWNER, "thread")
        .unwrap()
        .is_some());
    reconcile(&store, OWNER, START).unwrap();
    assert!(!name.exists());
    assert!(tickets(&store, OWNER).unwrap().is_empty());
    assert_eq!(
        status(&store, OWNER, "thread", "a").unwrap().0,
        "unavailable"
    );
}

#[test]
fn expiry_and_chat_deletion_release_prepared_names_preserving_other_threads() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("database"));
    let first = seed(&store, OWNER, "first");
    let first_answer = answer(&first, "shared-id");
    let p = staged(&store, &first_answer, "shared-id", b"old pending");
    t1(&store, &first, &first_answer, &p);
    let retained = promote(&store, &p.header, b"uncommitted promotion").unwrap();
    let retained = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs"))
        .unwrap()
        .path_for(&retained)
        .unwrap();
    assert!(retained.exists());
    mark_pending(&store, &p.header, START, false).unwrap();
    drop(p);
    let second = seed(&store, OWNER, "second");
    let second_answer = answer(&second, "shared-id");
    let q = staged(&store, &second_answer, "shared-id", b"other");
    t1(&store, &second, &second_answer, &q);
    let mut rewritten = first_answer.clone();
    rewritten.messages.pop();
    assert!(store.replace_chat(&first_answer, &rewritten).is_err());
    store.delete_chat(&first_answer).unwrap();
    assert!(!retained.exists());
    assert!(store.get_chat("first").unwrap().is_none());
    assert!(status(&store, OWNER, "first", "shared-id").is_none());
    assert_eq!(read(&store, &q.header).unwrap(), b"other");
}

#[test]
fn reset_at_the_original_millisecond_and_incarnation_recreation_close_the_witness() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    let original = capture_witness(&store, OWNER, START).unwrap();
    let blobs = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs")).unwrap();
    with_tx(&store, OWNER, |tx| {
        let counts = crate::knowledge::memory_reset::preview(tx, OWNER).unwrap();
        crate::knowledge::memory_reset::reset(tx, &blobs, OWNER, &counts, START).unwrap();
        assert!(!original.current(tx, OWNER)?);
        let equal = ResetWitness::capture(tx, OWNER, START)?;
        assert!(
            !equal.current(tx, OWNER)?,
            "a frozen reset at exactly the turn's start wins"
        );
        Ok(())
    })
    .unwrap();
    let before = capture_witness(&store, OWNER, START + 1).unwrap();
    store.delete_loupist(&loupist_profile(OWNER)).unwrap();
    store.create_loupist(&loupist_profile(OWNER)).unwrap();
    let after = capture_witness(&store, OWNER, START + 2).unwrap();
    assert_ne!(before.incarnation, after.incarnation);
    with_tx(&store, OWNER, |tx| {
        assert!(!before.current(tx, OWNER)?);
        assert!(after.current(tx, OWNER)?);
        Ok(())
    })
    .unwrap();
}

#[test]
fn parallel_reservations_count_the_exact_limit_and_never_encode_the_loser() {
    use std::sync::{mpsc, Barrier};
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(new_store(&dir.path().join("db")));
    let chat = answer(&seed(&store, OWNER, "thread"), "reply");
    let witness = capture_witness(&store, OWNER, START).unwrap();
    let barrier = Barrier::new(2);
    let (admitted, seen) = mpsc::channel();
    let (racing, waiting) = mpsc::channel();
    std::thread::scope(|scope| {
        let full = scope.spawn(|| {
            stage(
                &store,
                &chat,
                "reply",
                "user",
                "first",
                witness.clone(),
                1,
                MAX_BYTES,
                || {
                    admitted.send(()).unwrap();
                    barrier.wait();
                    Ok(vec![0; MAX_BYTES])
                },
                vec![],
                vec![],
                START,
            )
            .unwrap()
        });
        seen.recv().unwrap();
        let excess = scope.spawn(|| {
            racing.send(()).unwrap();
            stage(
                &store,
                &chat,
                "reply",
                "user",
                "second",
                witness.clone(),
                1,
                1,
                || panic!("a reservation exceeding quota encoded bytes"),
                vec![],
                vec![],
                START,
            )
        });
        waiting.recv().unwrap();
        barrier.wait();
        let p = full.join().unwrap();
        assert!(matches!(
            excess.join().unwrap(),
            Err(StoreError::Conflict("pending save quota is full"))
        ));
        assert_eq!(
            std::fs::metadata(path(dir.path(), &p.header))
                .unwrap()
                .len(),
            MAX_BYTES as u64
        );
        drop(p);
    });
    reconcile(&store, OWNER, START).unwrap();
    assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 0);
}

#[test]
fn eight_mib_source_and_preexisting_unindexed_digest_are_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let store = new_store(&dir.path().join("db"));
    let original = seed(&store, OWNER, "edge");
    let saved = answer(&original, "answer");
    let p = staged(&store, &saved, "answer", b"manifest");
    t1(&store, &original, &saved, &p);
    let bytes = vec![21u8; 8 * 1024 * 1024];
    let blobs = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs")).unwrap();
    let digest = crate::util::sha256(&bytes);
    let path = blobs.path_for(&digest).unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    assert!(promote(&store, &p.header, &vec![21u8; bytes.len() + 1]).is_err());
    assert_eq!(promote(&store, &p.header, &bytes).unwrap(), digest);
    reject(&store, &p.header, "unavailable").unwrap();
    assert_eq!(
        std::fs::read(path).unwrap(),
        bytes,
        "an existing retained-tree file was never owned by this promotion"
    );
}

#[test]
fn an_exclusive_blob_cleanup_holds_no_connection_while_waiting_for_a_normal_installer() {
    use std::{sync::mpsc, time::Duration};
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(new_store(&dir.path().join("db")));
    let root = bound_root(&store, OWNER).unwrap();
    let ordinary = store.lock_loupist(OWNER).unwrap();
    let (started, starting) = mpsc::channel();
    let (arrived, arrival) = mpsc::channel();
    std::thread::scope(|threads| {
        let worker = threads.spawn(|| {
            started.send(()).unwrap();
            let _guard = blob_guard(&root, true).unwrap();
            let db = store.lock_loupist(OWNER).unwrap();
            assert_eq!(
                db.query_row("SELECT 1", [], |r| r.get::<_, i32>(0))
                    .unwrap(),
                1
            );
            arrived.send(()).unwrap();
        });
        starting.recv().unwrap();
        assert!(arrival.recv_timeout(Duration::from_millis(20)).is_err());
        drop(ordinary);
        arrival.recv_timeout(Duration::from_secs(5)).unwrap();
        worker.join().unwrap();
    });
}

#[test]
fn unticketed_live_sources_only_hold_a_cleanup_claim_until_commit_or_relaunch() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("main.sqlite3");
    let store = new_store(&database);
    let witness = capture_witness(&store, OWNER, START).unwrap();
    for commit in [false, true] {
        let bytes: &[u8] = if commit {
            b"accepted fallback"
        } else {
            b"abandoned fallback"
        };
        let digest = crate::util::sha256(bytes);
        let claim = begin_live_promotion(&store, OWNER, "fallback", &witness).unwrap();
        let other = tempfile::tempdir().unwrap();
        let mut foreign =
            crate::knowledge::BlobStore::open(other.path().join("knowledge-blobs")).unwrap();
        assert!(matches!(
            promote_live_into(&store, &claim, &mut foreign, bytes),
            Err(StoreError::Conflict(_))
        ));
        let mut blobs =
            crate::knowledge::BlobStore::open(claim.root.path().join("knowledge-blobs")).unwrap();
        promote_live_into(&store, &claim, &mut blobs, bytes).unwrap();
        drop(claim);
        let retained = blobs.path_for(&digest).unwrap();
        reconcile(&store, OWNER, START).unwrap();
        assert!(retained.exists());
        assert_eq!(used(&store.lock().unwrap(), OWNER).unwrap(), 0);
        assert!(tickets(&store, OWNER).unwrap().is_empty());
        if commit {
            with_tx(&store, OWNER, |tx| {
                tx.execute("INSERT INTO knowledge_blobs(digest,byte_length,media_type,created_at_ms) VALUES(?1,?2,'text/plain',?3)",params![digest,bytes.len() as i64,START])?;
                Ok(())
            }).unwrap();
        }
        drop(blobs);
        reconcile(&store, OWNER, START).unwrap();
        assert_eq!(retained.exists(), commit);
    }
}

thread_local! {
    static PROMOTION_HOOK: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
}

pub(super) fn after_promotion_claim() {
    if let Some(hook) = PROMOTION_HOOK.take() {
        hook();
    }
}

#[test]
fn reset_during_promotion_retires_the_ticket_and_collects_the_retained_name() {
    use std::sync::mpsc;
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("catalog.db");
    let store = new_store(&database);
    let original = seed(&store, OWNER, "thread");
    let saved = answer(&original, "reply");
    let p = staged(&store, &saved, "reply", b"original material");
    t1(&store, &original, &saved, &p);
    let bytes = b"an original being published";
    let digest = crate::util::sha256(bytes);
    let (claimed, reached) = mpsc::channel();
    let (resume, resumed) = mpsc::channel();
    std::thread::scope(|threads| {
        let header = &p.header;
        let store = &store;
        let promotion = threads.spawn(move || {
            PROMOTION_HOOK.set(Some(Box::new(move || {
                claimed.send(()).unwrap();
                resumed
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .unwrap();
            })));
            promote(store, header, bytes)
        });
        reached
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap();
        let blobs = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs")).unwrap();
        with_tx(store, OWNER, |tx| {
            let counts = crate::knowledge::memory_reset::preview(tx, OWNER).unwrap();
            crate::knowledge::memory_reset::reset(tx, &blobs, OWNER, &counts, START + 1).unwrap();
            assert!(validate(tx, header).is_err());
            Ok(())
        })
        .unwrap();
        resume.send(()).unwrap();
        promotion.join().unwrap().unwrap();
    });
    reconcile(&store, OWNER, START + 2).unwrap();
    let blob = crate::knowledge::BlobStore::open(dir.path().join("knowledge-blobs")).unwrap();
    assert!(!blob.path_for(&digest).unwrap().exists());
    assert!(!path(dir.path(), &p.header).exists());
    assert_eq!(status(&store, OWNER, "thread", "reply").unwrap().0, "reset");
    assert!(matches!(
        wake(&store, OWNER, "thread", "reply", START + 2),
        Err(StoreError::Conflict("pending_save_reset"))
    ));
    assert!(tickets(&store, OWNER).unwrap().is_empty());
}
