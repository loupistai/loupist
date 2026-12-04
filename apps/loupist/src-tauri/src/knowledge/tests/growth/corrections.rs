use super::*;
use crate::app::{AppState, CommandError};
use crate::commands::knowledge::world_corrections::{
    correct_claim, ClaimCorrectRequest, ClaimCorrection,
};

const OWNER: &str = "loupist-a";
const MONTH: i64 = 32 * 86_400_000;

struct Fixture {
    directory: tempfile::TempDir,
    state: AppState,
    store: KnowledgeStore,
    world: String,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(directory.path().join("app"));
        crate::test_fixtures::create_folder_loupist(
            &state.store,
            OWNER,
            &directory.path().join("workspace"),
        );
        let store = KnowledgeStore::for_loupist(state.store.clone(), OWNER).unwrap();
        let request = super::world_request(&store);
        let world = store.seal_world(request).unwrap().record_id;
        Self {
            directory,
            state,
            store,
            world,
        }
    }

    fn act(&self, id: &str, action: ClaimCorrection, ms: i64) -> Result<(), CommandError> {
        correct_claim(
            &self.state,
            ClaimCorrectRequest {
                loupist_id: OWNER.into(),
                claim_id: id.into(),
                action,
            },
            ms,
        )
    }

    fn publish(&self, at_ms: i64, change: impl FnOnce(&mut Vec<GraphClaim>)) -> String {
        self.store
            .transact(|w| {
                let (head, mut body) =
                    world_store::load_body(w.tx, &self.world, world_store::Tier::All)?;
                change(&mut body.claims);
                Ok(w.seal_world(SealWorld {
                    loupist_id: OWNER.into(),
                    record_id: self.world.clone(),
                    expected_revision_id: Some(head.revision_id),
                    at_ms,
                    nodes: body.nodes,
                    claims: body.claims,
                    annotations: body.annotations,
                    dependencies: vec![],
                })?
                .revision_id)
            })
            .unwrap()
    }

    fn publish_reading(
        &self,
        at_ms: i64,
        text: &str,
        change: impl FnOnce(&rusqlite::Transaction<'_>, &mut Vec<GraphClaim>) -> KnowledgeResult<()>,
    ) -> String {
        use crate::knowledge::world_episodes::{EpisodeModel, ReferenceBasis, WorldEpisode};
        let source = retain_text(&self.store, OWNER, text.as_bytes());
        self.store
            .transact(|w| {
                let (head, mut body) =
                    world_store::load_body(w.tx, &self.world, world_store::Tier::All)?;
                change(w.tx, &mut body.claims)?;
                let episode = WorldEpisode {
                    episode_id: format!("eps_reading_{at_ms}"),
                    loupist_id: OWNER.into(),
                    world_record_id: self.world.clone(),
                    job_id: format!("job-{at_ms}"),
                    sealed_revision_id: String::new(),
                    previous_revision_id: Some(head.revision_id.clone()),
                    source_record_id: source.record_id.clone(),
                    source_revision_id: source.revision_id.clone(),
                    span_id: source.span_id.clone().unwrap(),
                    chunk_index: Some(0),
                    chunk_count: Some(1),
                    char_start: Some(0),
                    char_end: Some(text.len() as u32),
                    reference_time: TimePoint::from_unix_ms(at_ms).value,
                    reference_basis: Some(ReferenceBasis::Received),
                    publication_time: None,
                    model: Some(EpisodeModel {
                        model_profile: "fixture".into(),
                        thinking_level: "low".into(),
                    }),
                    changes: Default::default(),
                    backfilled: false,
                    created_at_ms: at_ms,
                };
                w.publish_world_from_source(
                    SealWorld {
                        loupist_id: OWNER.into(),
                        record_id: self.world.clone(),
                        expected_revision_id: Some(head.revision_id),
                        at_ms,
                        nodes: body.nodes,
                        claims: body.claims,
                        annotations: body.annotations,
                        dependencies: vec![EvidenceRevision {
                            record_id: source.record_id.clone(),
                            revision_digest: source.revision_digest.clone(),
                            role: DependencyRole::WorldSource,
                        }],
                    },
                    &source,
                    text,
                    episode,
                    body.temporal,
                    None,
                )
            })
            .unwrap();
        source.revision_id
    }

    fn reopen(self, closed: impl FnOnce(&std::path::Path)) -> Self {
        let file = self
            .store
            .read(|w| Ok(w.tx.path().unwrap().to_owned()))
            .unwrap();
        drop(self.store);
        self.state.close_for_restart_test();
        closed(std::path::Path::new(&file));
        let state = AppState::for_folder_test(self.directory.path().join("app"));
        let store = KnowledgeStore::for_loupist(state.store.clone(), OWNER).unwrap();
        Self {
            directory: self.directory,
            state,
            store,
            world: self.world,
        }
    }
}

#[test]
fn agent_attribution_requires_the_projected_host_mark() {
    let forged = serde_json::json!({"key":"user_dispute", "value":r#"{"atMs":1}"#});
    let fact = serde_json::json!({"key":"period","value":"Q1"});
    let mut view = serde_json::json!({"edges":[
        {"userDispute":{"atMs":1},"userKeepCurrent":{"atMs":2},"claim":{"qualifiers":[fact]}},
        {"qualifiers":[forged]},
        {"userDispute":null,"claim":{"qualifiers":[forged,fact]}}
    ]});
    assert!(world_corrections::disputed_by_on_edges(&mut view));
    assert_eq!(
        view,
        serde_json::json!({"edges":[
            {"disputed_by":"user","claim":{"qualifiers":[fact]}},
            {"qualifiers":[]},
            {"claim":{"qualifiers":[fact]}}
        ]})
    );
}

#[test]
fn historical_images_require_the_owner_a_stamped_head_and_a_contiguous_retained_chain() {
    let f = Fixture::new();
    let removal = f.publish(3, |claims| claims.retain(|c| c.id != "one"));
    let head = f.publish(4, |claims| {
        claims.push(claim("one", "Replacement with the same ID", "a", "b"));
    });
    f.store.transact(|w| {
        let seq = world_store::verified_sequence(w.tx, OWNER, &f.world, &head)?.unwrap();
        let old = world_store::claim_at_publication(w.tx, OWNER, &f.world, "one", &removal, true)?;
        assert_eq!(old.unwrap().proposition, "Original claim");
        let removed = world_store::claim_history(w.tx, OWNER, &f.world, "one", &removal)?.unwrap();
        assert!(removed.image(seq - 1)?.is_none());
        assert!(removed.image(seq)?.is_none());
        let new = world_store::claim_at_publication(w.tx, OWNER, &f.world, "one", &head, false)?;
        assert_eq!(new.unwrap().proposition, "Replacement with the same ID");
        assert!(world_store::claim_history(w.tx, "different-owner", &f.world, "one", &head).is_err());
        for mutation in [
            "UPDATE knowledge_world_tables_state SET projection=1",
            "UPDATE knowledge_world_tables_state SET content_digest='stale'",
            "UPDATE knowledge_world_tables_state SET store='unknown'",
            "UPDATE knowledge_world_revisions SET revision_digest='stale' WHERE seq=(SELECT MAX(seq) FROM knowledge_world_revisions)",
            "DELETE FROM knowledge_world_revisions WHERE seq=(SELECT MAX(seq)-1 FROM knowledge_world_revisions)",
        ] {
            w.tx.execute_batch("SAVEPOINT damage_projection")?;
            w.tx.execute(mutation, [])?;
            assert!(world_store::claim_history(w.tx, OWNER, &f.world, "one", &head)?.is_none(), "{mutation}");
            w.tx.execute_batch("ROLLBACK TO damage_projection; RELEASE damage_projection")?;
        }
        w.tx.execute_batch("SAVEPOINT missing_table; DROP TABLE knowledge_world_checkpoints")?;
        assert!(matches!(
            world_store::claim_history(w.tx, OWNER, &f.world, "one", &head),
            Err(KnowledgeError::Sqlite(_))
        ));
        w.tx.execute_batch("ROLLBACK TO missing_table; RELEASE missing_table")?;
        Ok(())
    }).unwrap();
}

#[test]
fn corrupt_checkpoint_withholds_authority_but_keeps_live_claims_readable() {
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, 3).unwrap();
    for damaged in ["{", r#"{"claims":[]}"#] {
        let revision = f
            .store
            .transact(|w| {
                w.tx.execute(
                    "UPDATE knowledge_world_checkpoints SET snapshot_json=?1",
                    [damaged],
                )?;
                let head = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?.0;
                assert!(world_store::claim_history(
                    w.tx,
                    OWNER,
                    &f.world,
                    "one",
                    &head.revision_id
                )?
                .is_none());
                assert!(world_corrections::history(w.tx, OWNER, "one")?.is_empty());
                Ok(head.revision_id)
            })
            .unwrap();
        let view = f.store.query_world(serde_json::from_value(serde_json::json!({
            "loupistId": OWNER, "recordId": f.world, "revisionId": revision, "centerNodeId":"a"
        })).unwrap()).unwrap();
        let one = view.edges.iter().find(|edge| edge.id == "one").unwrap();
        assert_eq!(one.claim.proposition, "Original claim");
        assert!(one.user_dispute.is_none());
        assert!(f.act("two", ClaimCorrection::Dispute, 4).is_err());
        f.store
            .read(|w| {
                let head = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?.0;
                assert_eq!(head.revision_id, view.revision_id);
                let events: i64 = w.tx.query_row(
                    "SELECT COUNT(*) FROM knowledge_growth_events WHERE kind='claim_corrected'",
                    [],
                    |r| r.get(0),
                )?;
                assert_eq!(events, 1);
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn identical_snapshot_copies_with_a_stale_revision_digest_do_not_authorize_a_mark() {
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, 3).unwrap();
    f.store.transact(|w| {
        let (head, _) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
        w.tx.execute_batch(
            "SAVEPOINT damaged_head;
             DROP TRIGGER knowledge_record_revisions_no_update;
             DROP TRIGGER knowledge_world_snapshots_no_update;"
        )?;
        w.tx.execute(
            "UPDATE knowledge_record_revisions SET payload_json=json_set(payload_json,
             '$.claims[1].proposition','paired corruption') WHERE revision_id=?1", [&head.revision_id],
        )?;
        w.tx.execute(
            "UPDATE knowledge_world_snapshots SET snapshot_json=(SELECT payload_json
             FROM knowledge_record_revisions WHERE revision_id=?1) WHERE revision_id=?1",
            [&head.revision_id],
        )?;
        assert!(world_store::verified_sequence(w.tx, OWNER, &f.world, &head.revision_id)?.is_none());
        assert!(world_corrections::history(w.tx, OWNER, "one")?.is_empty());
        let query = serde_json::from_value(serde_json::json!({
            "loupistId": OWNER, "recordId": f.world, "revisionId": head.revision_id, "centerClaimId":"one"
        }))?;
        let view = w.query_world(query)?;
        let one = view.edges.iter().find(|item| item.id == "one").unwrap();
        assert_eq!(one.claim.proposition, "Original claim");
        assert!(one.user_dispute.is_none());
        w.tx.execute_batch("ROLLBACK TO damaged_head; RELEASE damaged_head")?;
        Ok(())
    }).unwrap();
}

#[test]
fn table_reads_verify_the_committed_release_a_snapshot_and_its_projection() {
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, 3).unwrap();
    f.store.transact(|w| {
        let (head, mut body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
        let read = || {
            w.query_world(serde_json::from_value(serde_json::json!({
                "loupistId": OWNER, "recordId": f.world, "revisionId": head.revision_id, "centerClaimId":"one"
            }))?)
        };
        let snapshot = read()?;
        w.tx.execute("UPDATE knowledge_world_tables_state SET store='tables' WHERE world_record_id=?1", [&f.world])?;
        let table = read()?;
        assert_eq!(table.edges, snapshot.edges);
        assert_eq!(table.edges[0].user_dispute.as_ref().unwrap().at_ms, 3);

        w.tx.execute_batch("SAVEPOINT damaged_row")?;
        w.tx.execute("UPDATE knowledge_world_claims SET body_json=json_set(body_json,'$.proposition','altered') WHERE claim_id='two'", [])?;
        assert!(read()?.edges[0].user_dispute.is_none());
        w.tx.execute_batch("ROLLBACK TO damaged_row; RELEASE damaged_row")?;

        // The committed document has a valid revision digest, but describes
        // a different projection than the one these tables now hold.
        body.claims[1].proposition = "A different snapshot".into();
        let changed = serde_json::to_value(body)?;
        let hash = crate::knowledge::canonical::revision_digest(RecordKind::World, &changed, &[])?;
        w.tx.execute_batch("SAVEPOINT different_document; DROP TRIGGER knowledge_record_revisions_no_update")?;
        w.tx.execute(
            "UPDATE knowledge_record_revisions SET payload_json=?1, revision_digest=?2 WHERE revision_id=?3",
            rusqlite::params![changed.to_string(), hash, head.revision_id],
        )?;
        w.tx.execute(
            "UPDATE knowledge_world_revisions SET revision_digest=?1 WHERE revision_id=?2",
            rusqlite::params![hash, head.revision_id],
        )?;
        assert!(world_store::verified_sequence(w.tx, OWNER, &f.world, &head.revision_id)?.is_none());
        w.tx.execute_batch("ROLLBACK TO different_document; RELEASE different_document")?;
        Ok(())
    }).unwrap();
}

#[test]
fn table_manifest_authenticates_the_exported_checkpoint_and_the_live_rows() {
    let f = Fixture::new();
    // This real dispute also takes the next periodic checkpoint. Convert its
    // committed document to the table-manifest shape used by restore repair.
    f.act("one", ClaimCorrection::Dispute, AT).unwrap();
    f.store.transact(|w| {
        let (head, seq, digest): (String, i64, String) = w.tx.query_row(
            "SELECT revision_id, seq, content_digest FROM knowledge_world_tables_state
             WHERE world_record_id=?1", [&f.world], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        let trigger: String = w.tx.query_row(
            "SELECT sql FROM sqlite_schema WHERE name='knowledge_record_revisions_no_update'",
            [], |r| r.get(0),
        )?;
        let replace_manifest = |manifest: &serde_json::Value| -> KnowledgeResult<String> {
            let hash = crate::knowledge::canonical::revision_digest(RecordKind::World, manifest, &[])?;
            w.tx.execute_batch("DROP TRIGGER knowledge_record_revisions_no_update")?;
            w.tx.execute(
                "UPDATE knowledge_record_revisions SET payload_json=?1, revision_digest=?2 WHERE revision_id=?3",
                rusqlite::params![manifest.to_string(), hash, head],
            )?;
            w.tx.execute_batch(&trigger)?;
            w.tx.execute(
                "UPDATE knowledge_world_revisions SET revision_digest=?1 WHERE revision_id=?2",
                rusqlite::params![hash, head],
            )?;
            Ok(hash)
        };
        let manifest = serde_json::json!({"worldStore":{"seq":seq,"contentDigest":digest}});
        let hash = replace_manifest(&manifest)?;
        let updated = w.tx.execute(
            "UPDATE knowledge_world_checkpoints SET revision_digest=?1 WHERE revision_id=?2",
            rusqlite::params![hash, head],
        )?;
        assert_eq!(updated, 1);
        w.tx.execute("DELETE FROM knowledge_world_checkpoints WHERE world_record_id=?1 AND seq<?2", rusqlite::params![f.world,seq])?;
        w.tx.execute("UPDATE knowledge_world_tables_state SET store='tables' WHERE world_record_id=?1", [&f.world])?;
        w.tx.execute_batch("UPDATE knowledge_erasure SET armed=1 WHERE id=1;
             DELETE FROM knowledge_world_snapshots;
             UPDATE knowledge_erasure SET armed=0 WHERE id=1;")?;
        let historical = world_store::claim_at_publication(w.tx, OWNER, &f.world, "one", &head, false)?.unwrap();
        assert_eq!(historical.proposition, "Original claim");
        assert_eq!(world_corrections::dispute(&historical).unwrap().at_ms, AT);
        assert_eq!(world_corrections::history(w.tx, OWNER, "one")?.len(), 1);
        for mutation in [
            "UPDATE knowledge_world_checkpoints SET snapshot_json=json_set(snapshot_json,'$.claims[1].proposition','different baseline')",
            "UPDATE knowledge_world_claims SET body_json=json_set(body_json,'$.proposition','different table row') WHERE claim_id='two'",
            "DROP TRIGGER knowledge_record_revisions_no_update; UPDATE knowledge_record_revisions SET payload_json=json_set(payload_json,'$.worldStore.seq',999)",
        ] {
            w.tx.execute_batch("SAVEPOINT invalid_table_proof")?;
            w.tx.execute_batch(mutation)?;
            assert!(world_store::claim_history(w.tx, OWNER, &f.world, "one", &head)?.is_none(), "{mutation}");
            w.tx.execute_batch("ROLLBACK TO invalid_table_proof; RELEASE invalid_table_proof")?;
        }
        // Validly hashed manifests must still name the current stamp exactly.
        for invalid in [
            serde_json::json!({"worldStore":{"seq":seq + 1,"contentDigest":digest}}),
            serde_json::json!({"worldStore":{"seq":seq,"contentDigest":"invalid"}}),
        ] {
            w.tx.execute_batch("SAVEPOINT wrong_manifest")?;
            replace_manifest(&invalid)?;
            assert!(world_store::verified_sequence(w.tx, OWNER, &f.world, &head)?.is_none());
            w.tx.execute_batch("ROLLBACK TO wrong_manifest; RELEASE wrong_manifest")?;
        }
        Ok(())
    }).unwrap();
}

#[test]
fn bound_decisions_use_commit_order_and_refuse_mirror_or_outer_transaction_loss() {
    use ClaimCorrection::{Clear, Dispute};
    let f = Fixture::new();
    let current = || {
        f.store
            .read(|w| {
                let (head, body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
                let (count, tables) = w.tx.query_row(
                    "SELECT (SELECT COUNT(*) FROM knowledge_growth_events WHERE kind='claim_corrected'),
                            (SELECT COUNT(*) FROM knowledge_growth_events),
                            (SELECT COUNT(*) FROM knowledge_world_revisions),
                            (SELECT COUNT(*) FROM knowledge_world_checkpoints),
                            (SELECT COUNT(*) FROM knowledge_world_row_log),
                            (SELECT COUNT(*) FROM knowledge_search_documents),
                            (SELECT COUNT(*) FROM knowledge_world_identity_log)",
                    [],
                    |r| Ok((r.get::<_, i64>(0)?, [
                        r.get::<_, i64>(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
                    ])),
                )?;
                Ok((head.revision_id, body, count, tables))
            })
            .unwrap()
    };
    for (table, failure) in [
        ("knowledge_record_heads", "ABORT, 'head failed'"),
        ("knowledge_world_row_log", "FAIL, 'delta failed'"),
        ("knowledge_world_row_log", "ROLLBACK, 'transaction lost'"),
        ("knowledge_growth_events", "IGNORE"),
    ] {
        let before = current();
        let trigger = format!(
            "CREATE TEMP TRIGGER fail_publication BEFORE INSERT ON {table}
             BEGIN SELECT RAISE({failure}); END;"
        );
        f.store
            .transact(|w| Ok(w.tx.execute_batch(&trigger)?))
            .unwrap();
        assert!(f.act("one", Dispute, AT).is_err(), "{table}");
        assert_eq!(current(), before, "{table}");
        f.store
            .transact(|w| Ok(w.tx.execute_batch("DROP TRIGGER fail_publication")?))
            .unwrap();
    }
    f.act("one", Dispute, AT).unwrap();
    let first = current();
    f.act("one", Dispute, AT - 1).unwrap();
    let repeat = current();
    assert_eq!(first.0, repeat.0);
    assert_eq!(first.1, repeat.1);
    assert_eq!((first.2, repeat.2), (1, 2));
    f.act("one", Clear, AT).unwrap();
    f.act("one", Dispute, AT).unwrap();
    let f = f.reopen(|_| {});
    f.store.read(|w| {
        let (_, body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
        let history = world_corrections::history(w.tx, OWNER, "one")?;
        let times: Vec<_> = history.iter().map(|m| m.at_ms).collect();
        assert_eq!(times, [AT, AT - 1, AT, AT]);
        assert_eq!(
            world_corrections::standing(&history, |_| true),
            world_corrections::Standing::of(&body.claims[0])
        );
        let linked: i64 = w.tx.query_row(
            "SELECT COUNT(*) FROM knowledge_growth_events g JOIN knowledge_world_revisions r
               ON r.world_record_id=g.record_id AND r.revision_id=json_extract(g.publication_json,'$.revisionId')
             WHERE g.kind='claim_corrected' AND g.actor='user'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(linked, 4);
        Ok(())
    }).unwrap();
}

#[test]
fn source_dispute_behind_a_user_mark_survives_clear_and_has_only_its_own_receipt() {
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, AT).unwrap();
    f.act("two", ClaimCorrection::Dispute, AT).unwrap();
    let publish = |at_ms: i64, text: &str, report_dispute: bool| {
        f.publish_reading(at_ms, text, |tx, claims| {
            let one = claims.iter_mut().find(|c| c.id == "one").unwrap();
            // Project the same independent input as the in-process extractor.
            one.status = world_corrections::reading_status(tx, OWNER, one)?.unwrap();
            one.qualifiers
                .retain(|q| !is_user_correction_qualifier(&q.key));
            if report_dispute {
                one.status = ClaimStatus::Disputed;
                // The independent verdict must keep its individual receipt
                // even when this same Source fills the growth-event budget.
                for n in 0..2001 {
                    claims.push(claim(
                        &format!("new{n:04}"),
                        "Another reported fact",
                        "a",
                        "b",
                    ));
                }
            }
            // "two" is an exact copy of a marked storage row such as repair
            // can carry forward. This Source gives it no verdict.
            Ok(())
        })
    };
    publish(AT + 1, "Another reading", false);
    // A non-Source seal receives no reading credit even for an unmarked copy.
    f.publish(AT + 2, |claims| {
        for claim in claims {
            claim
                .qualifiers
                .retain(|q| !is_user_correction_qualifier(&q.key));
        }
    });
    let witness = publish(AT + 3, "This report disputes the original claim", true);
    publish(AT + 4, "Later unrelated reading", false);
    f.act("one", ClaimCorrection::Clear, AT + 5).unwrap();
    f.act("two", ClaimCorrection::Clear, AT + 6).unwrap();
    f.store.read(|w| {
        let (_, body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
        let status = |id: &str| body.claims.iter().find(|c| c.id == id).unwrap().status;
        assert_eq!(status("one"), ClaimStatus::Disputed);
        assert_eq!(status("two"), ClaimStatus::Active);
        assert!(body.claims.iter().all(|c| world_corrections::dispute(c).is_none()));
        let mut receipts = w.tx.prepare("SELECT subject_id, json_extract(publication_json,'$.source.revisionId')
            FROM knowledge_growth_events WHERE record_id=?1 AND kind='claim_disputed' AND actor='processing'")?;
        let rows = receipts.query_map([&f.world], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?)))?
            .collect::<Result<Vec<_>,_>>()?;
        assert_eq!(rows, [("one".into(), witness)]);
        Ok(())
    }).unwrap();
}

#[test]
fn a_checkpoint_created_by_clear_preserves_the_witnessed_dispute_interval() {
    use world_corrections::{standing, Action};
    let f = Fixture::new();
    let first = AT;
    let clear = first + MONTH;
    let ordinary = f.publish(first - 1, |_| {});
    f.act("one", ClaimCorrection::Dispute, first).unwrap();
    f.act("one", ClaimCorrection::Dispute, first).unwrap();
    f.act("one", ClaimCorrection::Clear, clear).unwrap();
    f.publish(clear + MONTH, |_| {});
    let f = f.reopen(|_| {});
    f.store
        .transact(|w| {
            let retained: i64 = w.tx.query_row(
                "SELECT min(taken_at_ms) FROM knowledge_world_checkpoints WHERE world_record_id=?1",
                [&f.world],
                |r| r.get(0),
            )?;
            assert_eq!(retained, clear);
            let read = || world_corrections::history(w.tx, OWNER, "one");
            let made = read()?;
            let actions: Vec<_> = made.iter().map(|m| m.action).collect();
            assert_eq!(actions, [Action::Dispute, Action::Dispute, Action::Clear]);
            assert_eq!(standing(&made, |at| at < clear).dispute.unwrap().at_ms, first);
            assert_eq!(standing(&made, |at| at <= clear), Default::default());

            // A live foreign World and a genuine but unrelated, now-pruned
            // publication cannot vouch for either receipt.
            let foreign_world = w.create_record(CreateRecord {
                loupist_id: "other-owner".into(),
                kind: RecordKind::World,
                title: "Other World".into(),
                at_ms: 1,
            })?;
            let foreign = w.seal_world(SealWorld {
                loupist_id: "other-owner".into(),
                record_id: foreign_world.record_id,
                expected_revision_id: None,
                at_ms: 2,
                nodes: vec![],
                claims: vec![],
                annotations: vec![],
                dependencies: vec![],
            })?;
            let unknown = crate::knowledge::model::mint_id("rev");
            let head = w.owned_record(OWNER, &f.world)?.revision_id.unwrap();
            let has_mark = |revision: &str| {
                world_store::committed_marks_match(w.tx, OWNER, &f.world, revision, "one", |marks| {
                    marks.dispute.is_some()
                })
            };
            assert_eq!(has_mark(&head)?, Some(false));
            assert_eq!(has_mark(&foreign.revision_id)?, Some(false));
            assert_eq!(has_mark(&unknown)?, None);
            assert_eq!(
                world_store::committed_marks_match(w.tx, OWNER, &f.world, &head, "one", |marks| {
                    marks == Default::default()
                })?,
                Some(true)
            );
            for forged in [unknown, foreign.revision_id, ordinary] {
                w.tx.execute_batch("SAVEPOINT bad_dispute; DROP TRIGGER knowledge_growth_events_no_update")?;
                w.tx.execute(
                    "UPDATE knowledge_growth_events SET publication_json=json_object('revisionId',?1)
                     WHERE kind='claim_corrected' AND json_extract(origin,'$.action')='dispute'",
                    [forged],
                )?;
                assert!(standing(&read()?, |at| at < clear).dispute.is_none());
                w.tx.execute_batch("ROLLBACK TO bad_dispute; RELEASE bad_dispute")?;
            }
            Ok(())
        })
        .unwrap();
    f.publish(clear + MONTH + 1, |claims| claims.retain(|c| c.id != "one"));
    f.publish(clear + MONTH + 2, |claims| {
        claims.push(claim("one", "A later relationship", "a", "b"));
    });
    f.store
        .read(|w| {
            assert!(world_corrections::history(w.tx, OWNER, "one")?.is_empty());
            Ok(())
        })
        .unwrap();
}

#[test]
fn clear_checkpoint_preserves_a_user_dispute_without_a_status_transition() {
    use world_corrections::{standing, Action};
    for status in [ClaimStatus::Disputed, ClaimStatus::Withdrawn] {
        let f = Fixture::new();
        let dispute = AT + 1;
        let clear = dispute + MONTH;
        f.publish_reading(AT, "Independent verdict", |_, claims| {
            claims.iter_mut().find(|c| c.id == "one").unwrap().status = status;
            Ok(())
        });
        f.act("one", ClaimCorrection::Dispute, dispute).unwrap();
        f.act("one", ClaimCorrection::Clear, clear).unwrap();
        f.publish(clear + MONTH, |_| {});
        let f = f.reopen(|_| {});
        let clearing_event = super::events_since(&f.store, Some(clear))
            .into_iter()
            .find(|e| e.kind == "claim_corrected")
            .unwrap();
        assert_eq!(
            clearing_event.origin,
            Some(json!({"kind": "claim_correction", "action": "clear"}))
        );
        f.store.read(|w| {
            let oldest: i64 = w.tx.query_row(
                "SELECT MIN(taken_at_ms) FROM knowledge_world_checkpoints WHERE world_record_id=?1",
                [&f.world], |r| r.get(0),
            )?;
            assert_eq!(oldest, clear);
            let made = world_corrections::history(w.tx, OWNER, "one")?;
            assert_eq!(
                made.iter().map(|m| (m.action, m.at_ms)).collect::<Vec<_>>(),
                [(Action::Dispute, dispute), (Action::Clear, clear)]
            );
            assert_eq!(standing(&made, |at| at < clear).dispute.unwrap().at_ms, dispute);
            assert_eq!(standing(&made, |_| true), Default::default());
            let (_, body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
            assert_eq!(body.claims.iter().find(|c| c.id == "one").unwrap().status, status);
            let verdicts: i64 = w.tx.query_row(
                "SELECT COUNT(*) FROM knowledge_growth_events WHERE record_id=?1 AND subject_id='one'
                 AND kind IN ('claim_disputed','claim_withdrawn') AND actor='user'",
                [&f.world], |r| r.get(0),
            )?;
            assert_eq!(verdicts, 0, "the user's mark left the Source verdict in place");
            Ok(())
        }).unwrap();
    }
}

#[test]
fn a_partial_reset_keeps_dispute_history_separate_from_an_erased_keep_partner() {
    use world_corrections::{standing, Action, KeepCurrentMark, Standing};
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, AT).unwrap();
    f.act("one", ClaimCorrection::Clear, AT + 1).unwrap();
    f.act("one", ClaimCorrection::Dispute, AT + 2).unwrap();
    let source = retain_text(&f.store, OWNER, b"The partner's private evidence");
    let span = source.span_id.clone().unwrap();
    // Install both authenticated fields on one row. The reset removes the
    // partner and makes its own checkpoint the entire surviving history.
    let before_reset = f
        .store
        .transact(|w| {
            let (head, mut body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
            let partner = body.claims.iter_mut().find(|c| c.id == "two").unwrap();
            partner.evidence.push(EvidenceBinding {
                span_id: span.clone(),
                role: BindingRole::Supports,
                attribution: "Publisher".into(),
                figure_check: None,
                passage: None,
            });
            let one = body.claims.iter_mut().find(|c| c.id == "one").unwrap();
            let mut marks = Standing::of(one);
            marks.keep_current = Some(KeepCurrentMark {
                at_ms: AT + 3,
                pair: "two".into(),
            });
            marks.apply(one);
            let corrected = one.clone();
            let publication = w.seal_world_corrected(SealWorld {
                loupist_id: OWNER.into(),
                record_id: f.world.clone(),
                expected_revision_id: Some(head.revision_id),
                at_ms: AT + 3,
                nodes: body.nodes,
                claims: body.claims,
                annotations: body.annotations,
                dependencies: vec![EvidenceRevision {
                    record_id: source.record_id.clone(),
                    revision_digest: source.revision_digest.clone(),
                    role: DependencyRole::WorldSource,
                }],
            })?;
            world_corrections::record(
                w.tx,
                OWNER,
                &f.world,
                &corrected,
                Action::KeepCurrent,
                Some("two"),
                AT + 3,
                &publication.revision_id,
            )?;
            shared_pack::remove_world_additions(
                w.tx,
                w.blobs,
                OWNER,
                &shared_pack::ImportRefs {
                    claims: BTreeSet::from(["two".into()]),
                    spans: BTreeSet::from([span.clone()]),
                    sources: BTreeSet::from([source.record_id.clone()]),
                    preserve_other_claims: true,
                    ..Default::default()
                },
                AT + 4,
                "user",
                Some(serde_json::json!({"kind":"memory_reset"})),
            )?;
            Ok(publication.revision_id)
        })
        .unwrap();
    let f = f.reopen(|_| {});
    f.store
        .read(|w| {
            let made = world_corrections::history(w.tx, OWNER, "one")?;
            assert!(world_store::claim_at_publication(
                w.tx,
                OWNER,
                &f.world,
                "two",
                &before_reset,
                false
            )?
            .is_none());
            let (_, body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
            assert!(body
                .claims
                .iter()
                .flat_map(|c| &c.evidence)
                .all(|e| e.span_id != span));
            assert_eq!(
                made.iter().map(|m| m.action).collect::<Vec<_>>(),
                [Action::Dispute, Action::Clear, Action::Dispute]
            );
            assert_eq!(standing(&made, |at| at <= AT).dispute.unwrap().at_ms, AT);
            assert_eq!(standing(&made, |at| at <= AT + 1), Standing::default());
            assert_eq!(standing(&made, |_| true).dispute.unwrap().at_ms, AT + 2);
            assert!(standing(&made, |_| true).keep_current.is_none());
            Ok(())
        })
        .unwrap();
    f.publish(AT + 5, |claims| {
        claims.push(claim("two", "A different partner", "a", "b"))
    });
    f.act("one", ClaimCorrection::Clear, AT + 6).unwrap();
    f.store
        .read(|w| {
            assert!(world_corrections::history(w.tx, OWNER, "two")?.is_empty());
            assert!(world_corrections::history(w.tx, OWNER, "one")?
                .iter()
                .all(|m| m.pair.is_none()));
            Ok(())
        })
        .unwrap();
}

#[test]
fn rotated_bound_dispute_and_reused_id_reopen_with_separate_lifetimes() {
    let f = Fixture::new();
    for id in ["one", "two"] {
        f.act(id, ClaimCorrection::Dispute, AT).unwrap();
    }
    f.publish(AT + 1, |claims| {
        claims[0].status = ClaimStatus::Withdrawn;
        claims.retain(|c| c.id != "two");
    });
    f.publish(AT + 2, |claims| {
        claims.push(claim("two", "A new fact with a reused ID", "a", "b"));
    });
    // Two periodic checkpoints evict the correction revision and the removal.
    for n in 1..=2 {
        f.publish(AT + n * MONTH, |_| {});
    }
    let f = f.reopen(|_| {});
    assert!(f
        .act("two", ClaimCorrection::Clear, AT + 3 * MONTH)
        .is_err());
    f.act("one", ClaimCorrection::Clear, AT + 3 * MONTH)
        .unwrap();
    f.store
        .read(|w| {
            let (_, body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
            assert_eq!(body.claims[0].status, ClaimStatus::Withdrawn);
            assert_eq!(body.claims[1].status, ClaimStatus::Active);
            assert!(body
                .claims
                .iter()
                .all(|c| world_corrections::dispute(c).is_none()));
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_frozen_ambiguous_batch_before_the_knowledge_fifteen_baseline_confers_no_mark() {
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, AT).unwrap();
    f.publish(AT + 1, |claims| claims[0].status = ClaimStatus::Withdrawn);
    f.publish(AT + 2, |claims| {
        for i in 0..2001 {
            claims.push(claim(&format!("extra{i:04}"), "Independent fact", "a", "b"));
        }
    });
    let f = f.reopen(|file| {
        let db = rusqlite::Connection::open(file).unwrap();
        let trigger: String = db
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name='knowledge_growth_events_no_update'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        db.execute_batch("DROP TRIGGER knowledge_growth_events_no_update")
            .unwrap();
        db.execute(
            "UPDATE knowledge_growth_events SET publication_json=NULL WHERE kind='claim_corrected'",
            [],
        )
        .unwrap();
        db.execute_batch(&trigger).unwrap();
        crate::store::upgrade::drop_read_membership_for_test(&db);
        db.execute_batch(include_str!(
            "../../../store/tests/fixtures/downgrade-15-to-14.sql"
        ))
        .unwrap();
        assert_eq!(
            db.query_row("SELECT version FROM knowledge_schema", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            14
        );
    });
    f.store
        .read(|w| {
            assert_eq!(
                w.tx.query_row("SELECT version FROM knowledge_schema", [], |r| r
                    .get::<_, i64>(0))?,
                crate::knowledge::KNOWLEDGE_SCHEMA_VERSION
            );
            assert_eq!(
                w.tx.query_row(
                    "SELECT COUNT(*) FROM knowledge_world_revisions WHERE world_record_id=?1",
                    [&f.world],
                    |r| r.get::<_, i64>(0)
                )?,
                1
            );
            assert!(world_corrections::history(w.tx, OWNER, "one")?.is_empty());
            Ok(())
        })
        .unwrap();
    assert!(f.act("one", ClaimCorrection::Clear, AT + 3).is_err());
}

#[test]
fn a_stored_mark_requires_its_owner_world_subject_legal_origin_and_published_image() {
    let f = Fixture::new();
    f.act("one", ClaimCorrection::Dispute, AT).unwrap();
    let mutations = [
        "actor='processing'",
        "record_id='a-different-world'",
        "subject_id='two'",
        "loupist_id='somebody-else'",
        "kind='claim_disputed'",
        "origin='{}'",
        r#"origin='{"kind":"claim_correction","action":"keep_current"}'"#,
        r#"origin='{"kind":"claim_correction","action":"dispute","pair":"two"}'"#,
        "publication_json='{'",
        "publication_json=NULL, at_ms=at_ms+100",
        "publication_json=json_object('revisionId', 'not-a-revision')",
        "publication_json=json_object('revisionId', (SELECT revision_id FROM knowledge_world_revisions
             WHERE world_record_id=?1 ORDER BY seq LIMIT 1))",
    ];
    f.store.transact(|w| {
        for mutation in mutations {
            w.tx.execute_batch(
                "SAVEPOINT invalid_event; DROP TRIGGER knowledge_growth_events_no_update",
            )?;
            let sql = format!(
                "UPDATE knowledge_growth_events SET {mutation} WHERE record_id=?1 AND kind='claim_corrected'"
            );
            w.tx.execute(&sql, [&f.world])?;
            assert!(world_corrections::history(w.tx, OWNER, "one")?.is_empty(), "{mutation}");
            let (_, mut body) = world_store::load_body(w.tx, &f.world, world_store::Tier::All)?;
            world_corrections::authenticate(w.tx, OWNER, &mut body.claims)?;
            assert!(
                body.claims.iter().all(|c| world_corrections::dispute(c).is_none()),
                "{mutation}"
            );
            w.tx.execute_batch("ROLLBACK TO invalid_event; RELEASE invalid_event")?;
        }
        Ok(())
    }).unwrap();
}
