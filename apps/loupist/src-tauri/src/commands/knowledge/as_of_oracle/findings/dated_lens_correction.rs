use super::*;
use crate::commands::knowledge::world_entity_corrections::{
    correct_entity, EntityCorrectRequest, EntityCorrection as Action,
};
use crate::knowledge::lens_page::{
    AnchorInput, Basis, BasisRef, LensOp, PageDelta, PageKind, PageTarget, SectionKey,
};

const OLD: &str = "node-c1";
const SURVIVOR: &str = "node-c0";
const FILE: &str = "2026-07-01";
const MERGE: &str = "2026-07-03";
const SPLIT: &str = "2026-07-05";

fn at(date: &str) -> i64 {
    local_ms(day(date), 12, 0)
}

fn file(b: &Built, target: PageTarget, text: &str, date: &str) -> String {
    knowledge(&b.state)
        .transact(|w| {
            Ok(w.file(
                LOUPIST,
                &crate::knowledge::test_support::user_origin(),
                vec![PageDelta {
                    target,
                    ops: vec![LensOp::Summary { text: text.into() }],
                }],
                at(date),
            )?[0]
                .record_id
                .clone())
        })
        .unwrap()
}

fn fixture() -> (Built, String) {
    subject(successor(), OLD, None)
}

fn subject(spec: Spec, node: &str, cited: Option<&str>) -> (Built, String) {
    let built = build_reading_epoch(
        &spec,
        &spec.plan(),
        AppState::for_persistent_test,
        true,
        Some(&|_, seal| (seal - 1, true)),
        |store, index, _| retain(store, &spec.sources[index]),
    );
    let mut ops = vec![LensOp::Summary {
        text: summary(node),
    }];
    if let Some(claim) = cited {
        ops.push(LensOp::Put {
            key: SectionKey::new("evidence").unwrap(),
            heading: "Evidence".into(),
            markdown: "A cited relationship.".into(),
            basis: Basis {
                refs: vec![BasisRef::Claim {
                    claim_id: claim.into(),
                }],
                uncertainty: None,
            },
            expected: None,
        });
    }
    let record = knowledge(&built.state)
        .transact(|w| {
            Ok(w.file(
                LOUPIST,
                &crate::knowledge::test_support::user_origin(),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Subject,
                        title: "Identity notes".into(),
                        anchors: vec![AnchorInput::Node {
                            node_id: node.into(),
                        }],
                    },
                    ops,
                }],
                at(FILE),
            )?[0]
                .record_id
                .clone())
        })
        .unwrap();
    (built, record)
}

fn summary(node: &str) -> String {
    format!("Supply [company](world:{node}).")
}
fn correct(b: &Built, action: Action, date: &str) {
    correct_entity(&b.state, entity_request(action), at(date)).unwrap();
}

fn entity_request(action: Action) -> EntityCorrectRequest {
    EntityCorrectRequest {
        loupist_id: LOUPIST.into(),
        node_id: SURVIVOR.into(),
        action,
        other_node_id: Some(OLD.into()),
        alias: None,
    }
}
fn read(b: &Built, id: &str, revision: Option<&str>, cutoff: Option<&str>) -> Answer {
    let mut args = json!({"recordId":id});
    if let Some(rev) = revision {
        args["revisionId"] = json!(rev);
    }
    run_tool(b, cutoff.map(day), ToolMethod::LensRead, args)
}
fn assert_page(a: &Answer, revision: &str, subject: &str, link: &str, updated: &str) {
    let page = view(a);
    assert_eq!(a.result["revisionId"], revision, "{}", a.result);
    assert_eq!(page["revisionId"], revision);
    assert_eq!(page["body"]["summary"], summary(link));
    assert_eq!(
        crate::knowledge::lens_page::world_link_ids(page["body"]["summary"].as_str().unwrap()),
        [link]
    );
    assert_eq!(page["links"], json!([]));
    assert_eq!(page["updatedAtMs"], at(updated));
    let anchors = page["anchors"].as_array().unwrap();
    for (role, node) in [("subject", subject), ("mention", link)] {
        assert_eq!(
            anchors
                .iter()
                .filter(|a| a["role"] == role)
                .map(|a| a["nodeId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [node]
        );
    }
}
fn head(b: &Built, id: &str) -> String {
    knowledge(&b.state)
        .read(|w| Ok(w.read_page(LOUPIST, id)?.revision_id))
        .unwrap()
}
fn assert_expired(a: Answer) {
    assert_eq!(
        a.result["error"]["code"], "memory_revision_expired",
        "{}",
        a.result
    );
    assert!(a.result.get("text").is_none());
    assert!(a.result.get("readRef").is_none());
    assert_eq!(a.staged, "[] {}"); // No staged reads or Memory references.
}
fn inspector(b: &Built, id: &str, node: &str, cutoff: &str) -> Option<String> {
    super::super::super::inspector_as_of::lens_pages_for_node(
        &b.state,
        serde_json::from_value(json!({"loupistId":LOUPIST,"nodeId":node,"asOf":cutoff})).unwrap(),
    )
    .unwrap()
    .into_iter()
    .find(|page| page.record_id == id)
    .map(|p| p.summary)
}

#[test]
fn explicit_merged_head_cannot_deliver_before_merge() {
    let (b, id) = fixture();
    let original = head(&b, &id);
    correct(&b, Action::Merge, MERGE);
    let merged = head(&b, &id);
    assert_page(&read(&b, &id, None, Some(FILE)), &original, OLD, OLD, FILE);
    assert_expired(read(&b, &id, Some(&merged), Some(FILE)));
    assert_page(
        &read(&b, &id, Some(&merged), Some(MERGE)),
        &merged,
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
}

#[test]
fn explicit_split_head_cannot_deliver_during_the_merge() {
    let (b, id) = fixture();
    let original = head(&b, &id);
    correct(&b, Action::Merge, MERGE);
    let merged = head(&b, &id);
    correct(&b, Action::Split, SPLIT);
    let split = head(&b, &id);
    assert_expired(read(&b, &id, Some(&split), Some(MERGE)));
    assert_page(
        &read(&b, &id, None, Some(MERGE)),
        &merged,
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
    assert_page(
        &read(&b, &id, Some(&original), Some(MERGE)),
        &original,
        OLD,
        OLD,
        FILE,
    );
    assert_page(&read(&b, &id, None, None), &split, OLD, SURVIVOR, SPLIT);
    assert_page(
        &read(&b, &id, None, Some(SPLIT)),
        &split,
        OLD,
        SURVIVOR,
        SPLIT,
    );
}

#[test]
fn an_unversioned_later_applied_anchor_is_absent_at_the_earlier_cutoff() {
    let (b, id) = fixture();
    knowledge(&b.state)
        .transact(|w| {
            w.record_applied(
                LOUPIST,
                "synthetic-turn",
                &id,
                &BTreeSet::from([SURVIVOR.to_owned()]),
                at(MERGE),
            )
        })
        .unwrap();
    for retained in [false, true] {
        if retained {
            file(
                &b,
                PageTarget::Existing {
                    record_id: id.clone(),
                },
                "Later.",
                SPLIT,
            );
        }
        let earlier = view(&read(&b, &id, None, Some(FILE)));
        assert!(earlier["anchors"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["role"] != "applied"));
        assert_eq!(inspector(&b, &id, SURVIVOR, FILE), None);
        let later = view(&read(&b, &id, None, Some(MERGE)));
        assert!(later["anchors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["role"] == "applied" && a["nodeId"] == SURVIVOR));
        assert_eq!(inspector(&b, &id, SURVIVOR, MERGE), Some(summary(OLD)));
    }
}

#[test]
fn inspector_membership_and_summary_use_the_same_publication() {
    let (b, id) = fixture();
    correct(&b, Action::Merge, MERGE);
    correct(&b, Action::Split, SPLIT);
    for (date, target, link) in [
        (FILE, OLD, OLD),
        (MERGE, SURVIVOR, SURVIVOR),
        (SPLIT, OLD, SURVIVOR),
    ] {
        assert_eq!(
            inspector(&b, &id, target, date),
            Some(summary(link)),
            "{date} {target}"
        );
    }
    assert_eq!(inspector(&b, &id, SURVIVOR, FILE), None);
}

fn prune(b: &Built) {
    // Advance the owner horizon and publish another real page to run the retention policy.
    knowledge(&b.state).transact(|w| {
        w.transaction().execute("UPDATE knowledge_read_generations SET generation=generation+201 WHERE loupist_id=?1",[LOUPIST])?;
        Ok(())
    }).unwrap();
    file(
        b,
        PageTarget::Create {
            kind: PageKind::Method,
            title: "Other publication".into(),
            anchors: vec![],
        },
        "Unrelated.",
        SPLIT,
    );
}

#[test]
fn a_pruned_premerge_publication_never_falls_back_to_the_merged_head() {
    let (b, id) = fixture();
    let original = head(&b, &id);
    correct(&b, Action::Merge, MERGE);
    prune(&b);
    knowledge(&b.state)
        .read(|w| {
            assert!(w.get_revision(LOUPIST, &original).is_err());
            Ok(())
        })
        .unwrap();
    assert_expired(read(&b, &id, None, Some(FILE)));
    assert_expired(read(&b, &id, Some(&original), Some(FILE)));
    assert_eq!(inspector(&b, &id, OLD, FILE), None);
    assert_page(
        &read(&b, &id, None, None),
        &head(&b, &id),
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
}

fn import_baseline(mut b: Built) -> Built {
    {
        let db = b.state.store.lock_loupist(LOUPIST).unwrap();
        crate::store::upgrade::drop_read_membership_for_test(&db);
    }
    b.state.close_for_restart_test();
    b.state = AppState::for_persistent_test(b._dir.path().join("app"));
    b
}

#[test]
fn a_later_merge_preserves_an_unchanged_imported_subject() {
    let (b, id) = subject(successor(), SURVIVOR, None);
    let imported = head(&b, &id);
    let b = import_baseline(b);
    let cutoff = "2026-07-02";
    let before = read(&b, &id, None, Some(cutoff));
    assert_page(&before, &imported, SURVIVOR, SURVIVOR, FILE);
    assert_eq!(
        inspector(&b, &id, SURVIVOR, cutoff),
        Some(summary(SURVIVOR))
    );
    correct(&b, Action::Merge, MERGE);
    assert_eq!(head(&b, &id), imported);
    // The World read positions have a separate retention horizon.
    knowledge(&b.state)
        .transact(|w| {
            w.transaction().execute(
                "DELETE FROM knowledge_read_positions WHERE world_record_id=?1",
                [&b.world],
            )?;
            Ok(())
        })
        .unwrap();
    let delivered = read(&b, &id, None, Some(cutoff));
    assert_eq!(
        (
            delivered.result["error"]["code"].as_str(),
            inspector(&b, &id, SURVIVOR, cutoff)
        ),
        (None, Some(summary(SURVIVOR)))
    );
    assert_page(&delivered, &imported, SURVIVOR, SURVIVOR, FILE);
}

#[test]
fn a_same_seal_contest_preserves_the_identity_update_time() {
    let mut spec = successor();
    spec.claims[2].endpoints = [0, 1];
    let (b, id) = subject(spec, OLD, Some("other"));
    let filed = head(&b, &id);
    let revision_count = || {
        knowledge(&b.state)
            .read(|w| {
                Ok(w.transaction().query_row(
                    "SELECT COUNT(*) FROM knowledge_revision_intervals WHERE record_id=?1",
                    [&id],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .unwrap()
    };
    let before = revision_count();
    knowledge(&b.state)
        .transact(|w| {
            w.transaction().execute_batch(
                "CREATE TRIGGER fail_lens_merge BEFORE INSERT ON knowledge_world_identity_log
                 BEGIN SELECT RAISE(ABORT,'failure after Lens follow-ups'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    assert!(correct_entity(&b.state, entity_request(Action::Merge), at(MERGE)).is_err());
    assert_eq!(revision_count(), before);
    assert_page(&read(&b, &id, None, Some(MERGE)), &filed, OLD, OLD, FILE);
    assert_eq!(inspector(&b, &id, OLD, MERGE), Some(summary(OLD)));
    knowledge(&b.state)
        .transact(|w| {
            w.transaction()
                .execute_batch("DROP TRIGGER fail_lens_merge")?;
            Ok(())
        })
        .unwrap();
    correct(&b, Action::Merge, MERGE);
    let latest = head(&b, &id);
    let retargeted: String = knowledge(&b.state)
        .read(|w| {
            Ok(w.transaction().query_row(
                "SELECT i.revision_id FROM knowledge_revision_intervals i
             JOIN knowledge_record_revisions r USING(record_id, revision_id)
             WHERE i.record_id=?1 AND r.created_at_ms=?2 AND i.revision_id<>?3",
                rusqlite::params![id, at(MERGE), latest],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    let current = view(&read(&b, &id, None, None));
    assert_eq!(current["body"]["sections"][0]["contested"], true);
    assert_eq!(inspector(&b, &id, OLD, FILE), Some(summary(OLD)));
    assert_eq!(inspector(&b, &id, SURVIVOR, MERGE), Some(summary(SURVIVOR)));
    assert_page(
        &read(&b, &id, None, Some(MERGE)),
        &latest,
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
    for revision in [&retargeted, &latest] {
        assert_page(
            &read(&b, &id, Some(revision), Some(MERGE)),
            revision,
            SURVIVOR,
            SURVIVOR,
            MERGE,
        );
    }
}

#[test]
fn a_contested_head_keeps_the_identity_update_time_after_pruning() {
    let (b, id) = subject(successor(), OLD, Some("other"));
    correct(&b, Action::Merge, MERGE);
    let merged = head(&b, &id);
    correct_claim(
        &b.state,
        ClaimCorrectRequest {
            loupist_id: LOUPIST.into(),
            claim_id: "other".into(),
            action: ClaimCorrection::Dispute,
        },
        at(SPLIT),
    )
    .unwrap();
    let latest = head(&b, &id);
    assert_ne!(merged, latest);
    assert_page(
        &read(&b, &id, None, Some(SPLIT)),
        &latest,
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
    prune(&b);
    assert_expired(read(&b, &id, Some(&merged), Some(SPLIT)));
    assert_eq!(inspector(&b, &id, SURVIVOR, SPLIT), Some(summary(SURVIVOR)));
    assert_page(
        &read(&b, &id, None, Some(SPLIT)),
        &latest,
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
}

#[test]
fn an_imported_identity_rewrite_cannot_be_undone_by_its_filing_log() {
    let (b, id) = fixture();
    correct(&b, Action::Merge, MERGE);
    let merged = head(&b, &id);
    prune(&b);
    let b = import_baseline(b);
    assert_expired(read(&b, &id, None, Some(FILE)));
    assert_eq!(inspector(&b, &id, OLD, FILE), None);
    assert_page(
        &read(&b, &id, None, Some(MERGE)),
        &merged,
        SURVIVOR,
        SURVIVOR,
        MERGE,
    );
}

#[test]
fn migrated_filing_only_history_replays_a_preupgrade_summary() {
    let (b, id) = fixture();
    let method = file(
        &b,
        PageTarget::Create {
            kind: PageKind::Method,
            title: "Comparison".into(),
            anchors: vec![],
        },
        "Compare suppliers.",
        FILE,
    );
    let linked = format!("{} Use [comparison](lens:{method}).", summary(OLD));
    let middle = "2026-07-02";
    file(
        &b,
        PageTarget::Existing {
            record_id: id.clone(),
        },
        &linked,
        middle,
    );
    file(
        &b,
        PageTarget::Existing {
            record_id: id.clone(),
        },
        "Later filing.",
        MERGE,
    );
    let baseline = head(&b, &id);
    prune(&b);
    let b = import_baseline(b);
    let check_link = || {
        let answer = read(&b, &id, None, Some(middle));
        let page = view(&answer);
        assert_eq!(answer.result["revisionId"], baseline);
        assert_eq!(page["body"]["summary"], linked);
        assert_eq!(page["updatedAtMs"], at(middle));
        assert_eq!(
            page["links"],
            json!([{"recordId":method,"title":"Comparison","kind":"method"}])
        );
        assert_eq!(
            inspector(&b, &id, OLD, middle).as_deref(),
            Some(linked.as_str())
        );
    };
    check_link();
    assert_page(&read(&b, &id, None, Some(FILE)), &baseline, OLD, OLD, FILE);
    assert_eq!(inspector(&b, &id, OLD, FILE), Some(summary(OLD)));
    file(
        &b,
        PageTarget::Existing {
            record_id: id.clone(),
        },
        "Post-upgrade filing.",
        SPLIT,
    );
    check_link();
    assert_page(&read(&b, &id, None, Some(FILE)), &baseline, OLD, OLD, FILE);
    assert_eq!(inspector(&b, &id, OLD, FILE), Some(summary(OLD)));
}
