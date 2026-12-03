use super::*;
use crate::knowledge::{
    test_support::user_origin, CreateRecord, GraphNode, KnowledgeStore, RecordKind, SealWorld,
    SearchOptions,
};

fn pin(store: &KnowledgeStore, owner: &str) -> CallReadPin {
    store
        .read(|w| CallReadPin::acquire(w.tx, owner, None))
        .unwrap()
}

#[test]
fn concurrent_exact_lens_and_search_preserve_the_serial_same_time_generation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("library.sqlite3");
    let store = KnowledgeStore::open(&path).unwrap();
    let owner = "pin-lens-owner";
    let page = store
        .file_method(owner, "Decision", "cedar baseline", &user_origin(), 123)
        .unwrap();
    let baseline = pin(&store, owner);
    let search = |at: &CallReadPin| {
        store.read(|w| {
            Ok(
                w.prepare_search_at(owner, "lens", "cedar", 20, &SearchOptions::default(), at)?
                    .rank(None)
                    .documents,
            )
        })
    };
    let ranked = search(&baseline).unwrap();
    assert!(ranked.iter().any(|d| d.revision_id == page.revision_id));
    let ready = std::sync::Barrier::new(2);
    let written = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let writer = KnowledgeStore::open(&path).unwrap();
            ready.wait();
            writer
                .transact(|w| {
                    w.put_section(
                        owner,
                        &page.record_id,
                        "steps",
                        "juniper replacement",
                        &user_origin(),
                        123,
                    )
                })
                .unwrap();
            writer
                .file_method(
                    owner,
                    "Second decision",
                    "cedar newcomer",
                    &user_origin(),
                    123,
                )
                .unwrap();
            written.wait();
        });
        ready.wait();
        written.wait();
        assert_eq!(search(&baseline).unwrap(), ranked);
        store
            .read(|w| {
                let id = baseline.record(w.tx, owner, &page.record_id)?;
                let old = w.read_page_revision(owner, &page.record_id, &id)?;
                assert_eq!(page.delivery_text()?, old.delivery_text()?);
                assert!(baseline.validate(w.tx, "other-owner", None).is_err());
                Ok(())
            })
            .unwrap();
    });
    let after = pin(&store, owner);
    assert!(after.generation > baseline.generation);
    assert!(search(&after)
        .unwrap()
        .iter()
        .all(|d| d.revision_id != page.revision_id));
    store
        .transact(|w| w.forget_section(owner, &page.record_id, "steps", 124))
        .unwrap();
    store
        .read(|w| {
            assert_eq!(
                baseline.validate(w.tx, owner, None).unwrap_err().code(),
                "memory_revision_expired"
            );
            assert!(w
                .read_page_revision(owner, &page.record_id, &page.revision_id)
                .is_err());
            let bodies: i64 = w.tx.query_row(
                "SELECT count(*) FROM knowledge_record_revisions WHERE revision_id=?1",
                [&page.revision_id],
                |r| r.get(0),
            )?;
            assert_eq!(bodies, 0);
            Ok(())
        })
        .unwrap();
}

#[test]
fn world_pin_across_publication_and_prune_in_snapshot_and_table_mode() {
    for mode in ["snapshot", "tables"] {
        let dir = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(dir.path().join("library.sqlite3")).unwrap();
        let owner = "pin-world-owner";
        let record = store
            .create_record(CreateRecord {
                loupist_id: owner.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 10,
            })
            .unwrap();
        let publish = |base: Option<String>, nodes: &[(&str, &str)]| {
            store
                .seal_world(SealWorld {
                    loupist_id: owner.into(),
                    record_id: record.record_id.clone(),
                    expected_revision_id: base,
                    at_ms: 10,
                    nodes: nodes
                        .iter()
                        .map(|(id, name)| GraphNode {
                            id: (*id).into(),
                            name: (*name).into(),
                            aliases: vec![],
                            description: String::new(),
                            kind: "Organization".into(),
                            source_role: "described".into(),
                            properties: Default::default(),
                        })
                        .collect(),
                    claims: vec![],
                    annotations: vec![],
                    dependencies: vec![],
                })
                .unwrap()
        };
        let first = publish(None, &[("a", "Old A"), ("b", "Old B")]);
        // A held snapshot can subsequently acquire an authenticated place
        // in the log. Compare its resumed object with the sequenced reader.
        let previously_held = store
            .transact(|w| {
                w.tx.execute_batch("SAVEPOINT prior_hold")?;
                w.tx.execute(
                    "DELETE FROM knowledge_world_tables_state WHERE world_record_id=?1",
                    [&record.record_id],
                )?;
                let pin = WorldPin::head(w.tx, owner)?.unwrap();
                assert_eq!(pin.seq, 0);
                w.tx.execute_batch("ROLLBACK TO prior_hold; RELEASE prior_hold")?;
                Ok(pin)
            })
            .unwrap();
        let call = pin(&store, owner);
        let world = call.world.as_ref().unwrap();
        let (serial, a, b) = store
            .read(|w| {
                Ok((
                    world.document(w.tx, owner)?.0,
                    world.object_at(w.tx, owner, "node", "a")?,
                    world.object_at(w.tx, owner, "node", "b")?,
                ))
            })
            .unwrap();
        assert!(a.unwrap().contains("Old A"));
        assert!(b.as_deref().unwrap().contains("Old B"));
        let next = publish(
            Some(first.revision_id),
            &[("a", "Changed A"), ("c", "New C")],
        );
        store
            .transact(|w| {
                if mode == "tables" {
                    w.tx.execute("UPDATE knowledge_erasure SET armed=1 WHERE id=1", [])?;
                    w.tx.execute(
                        "DELETE FROM knowledge_world_snapshots WHERE record_id=?1",
                        [&record.record_id],
                    )?;
                    w.tx.execute("UPDATE knowledge_erasure SET armed=0 WHERE id=1", [])?;
                }
                w.tx.execute(
                    "UPDATE knowledge_world_tables_state SET store=?1 WHERE world_record_id=?2",
                    params![mode, record.record_id],
                )?;
                Ok(())
            })
            .unwrap();
        store
            .read(|w| {
                let fresh = CallReadPin::acquire(w.tx, owner, None)?.world.unwrap();
                assert_eq!(fresh.revision_id, next.revision_id);
                assert_ne!(fresh.document(w.tx, owner)?.0, serial);
                assert_eq!(fresh.object_at(w.tx, owner, "node", "b")?, None);
                assert_eq!(previously_held.object_at(w.tx, owner, "node", "b")?, b);
                assert_eq!(world.document(w.tx, owner)?.0, serial);
                assert_eq!(world.object_at(w.tx, owner, "node", "b")?, b);
                assert_eq!(world.object_at(w.tx, owner, "node", "c")?, None);
                let mut forged = world.clone();
                forged.seq = fresh.seq;
                assert_eq!(
                    forged.validate(w.tx, owner).unwrap_err().code(),
                    "world_revision_expired"
                );
                forged.seq = 0;
                assert_eq!(
                    forged
                        .validate_materialized(w.tx, owner)
                        .unwrap_err()
                        .code(),
                    "world_revision_expired"
                );
                assert!(world.object_at(w.tx, "foreign-owner", "node", "a").is_err());
                Ok(())
            })
            .unwrap();
        store
            .transact(|w| {
                w.tx.execute(
                    "DELETE FROM knowledge_world_checkpoints WHERE world_record_id=?1",
                    [&record.record_id],
                )?;
                Ok(())
            })
            .unwrap();
        store
            .read(|w| {
                assert_eq!(
                    world
                        .object_at(w.tx, owner, "node", "a")
                        .unwrap_err()
                        .code(),
                    "world_revision_expired"
                );
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn parked_windows_reject_changed_authority_and_cancel_drops_the_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::open(dir.path().join("private.sqlite3")).unwrap();
    let owner = "pin-parked-owner";
    store
        .file_method(
            owner,
            "Decision",
            "private first edition",
            &user_origin(),
            45,
        )
        .unwrap();
    let original = pin(&store, owner);
    let windows = DiscoveryWindows::default();
    let data = SearchPage {
        pin: original.clone(),
        hits: serde_json::json!(["private first edition"]),
        capped: false,
        warnings: None,
    };
    let id = windows.remember("filter-1", 10, data.clone());
    assert!(windows.resume("filter-2", Some(10), Some(&id)).is_err());
    assert!(windows.resume("filter-1", Some(11), Some(&id)).is_err());
    assert_eq!(
        windows.resume("filter-1", None, Some(&id)).unwrap().1.hits,
        data.hits
    );
    let clone = std::sync::Arc::downgrade(&windows.entries);
    drop(windows);
    assert!(clone.upgrade().is_none());
    let windows = DiscoveryWindows::default();
    let token = windows.remember("filter-1", 10, data);
    store
        .transact(|w| {
            let counts = crate::knowledge::memory_reset::preview(w.tx, owner)?;
            crate::knowledge::memory_reset::reset(w.tx, w.blobs, owner, &counts, 45)?;
            Ok(())
        })
        .unwrap();
    assert!(windows.resume("filter-1", None, Some(&token)).is_err());
    store
        .read(|w| {
            assert_eq!(
                original.validate(w.tx, owner, None).unwrap_err().code(),
                "memory_revision_expired"
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn held_results_survive_publication_but_missing_history_and_unbinding_expire_reads() {
    let dir = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::open(dir.path().join("world.sqlite3")).unwrap();
    let owner = "pin-held-owner";
    let record = store
        .create_record(CreateRecord {
            loupist_id: owner.into(),
            kind: RecordKind::World,
            title: "World".into(),
            at_ms: 1,
        })
        .unwrap();
    let publish = |base| {
        store
            .seal_world(SealWorld {
                loupist_id: owner.into(),
                record_id: record.record_id.clone(),
                expected_revision_id: base,
                at_ms: 1,
                nodes: vec![],
                claims: vec![],
                annotations: vec![],
                dependencies: vec![],
            })
            .unwrap()
    };
    let first = publish(None);
    let second = publish(Some(first.revision_id));
    let third = publish(Some(second.revision_id));
    let admitted = pin(&store, owner);
    store
        .transact(|w| {
            w.tx.execute(
                "DELETE FROM knowledge_world_revisions WHERE world_record_id=?1 AND seq=2",
                [&record.record_id],
            )?;
            assert_eq!(
                admitted.validate(w.tx, owner, None).unwrap_err().code(),
                "world_revision_expired"
            );
            w.tx.execute(
                "DELETE FROM knowledge_world_tables_state WHERE world_record_id=?1",
                [&record.record_id],
            )?;
            Ok(())
        })
        .unwrap();
    let call = pin(&store, owner);
    let held = call.world.as_ref().unwrap();
    assert_eq!(held.seq, 0);
    assert_eq!(held.revision_id, third.revision_id);
    store
        .read(|w| {
            assert!(held.document(w.tx, owner)?.0.claims.is_empty());
            Ok(())
        })
        .unwrap();
    let windows = DiscoveryWindows::default();
    let token = windows.remember(
        "held",
        1,
        SearchPage {
            pin: call.clone(),
            hits: serde_json::json!(["retained view of held World"]),
            capped: false,
            warnings: None,
        },
    );
    publish(Some(third.revision_id));
    store
        .transact(|w| {
            call.validate_materialized(w.tx, owner, None)?;
            assert!(call
                .validate_materialized(w.tx, "foreign-owner", None)
                .is_err());
            assert!(call
                .validate_materialized(w.tx, owner, chrono::NaiveDate::from_ymd_opt(2026, 4, 1))
                .is_err());
            assert_eq!(
                windows.resume("held", Some(1), Some(&token))?.1.hits[0],
                "retained view of held World"
            );
            // No authenticated history for this revision remains. A request for
            // an uncaptured object must expire even while the ranked page is valid.
            w.tx.execute(
                "DELETE FROM knowledge_world_revisions WHERE world_record_id=?1 AND revision_id=?2",
                params![record.record_id, held.revision_id],
            )?;
            Ok(())
        })
        .unwrap();
    store
        .read(|w| {
            assert_eq!(
                held.document(w.tx, owner).unwrap_err().code(),
                "world_revision_expired"
            );
            Ok(())
        })
        .unwrap();
    store
        .transact(|w| {
            super::erase_binding(w.tx, owner);
            assert_eq!(
                call.validate_materialized(w.tx, owner, None)
                    .unwrap_err()
                    .code(),
                "world_revision_expired"
            );
            assert!(windows.resume("held", None, Some(&token)).is_err());
            Ok(())
        })
        .unwrap();
}
