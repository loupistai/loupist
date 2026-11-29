//! The user's section edit: who owns the section afterwards, what it keeps,
//! the state rule on what it keeps, stale revisions, undo, the history's
//! before and after texts, and the page under a cutoff before and after it.
use super::*;
use crate::knowledge::lens_page::PageKind;
use crate::knowledge::KnowledgeStore;

const LOUPIST: &str = "loupist-a";

fn store() -> (tempfile::TempDir, KnowledgeStore) {
    let directory = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
    (directory, store)
}

fn turn() -> FilingOrigin {
    FilingOrigin::Turn {
        chat_id: "chat-1".into(),
        message_id: "reply-1".into(),
        user_message_id: Some("user-1".into()),
        unattended: false,
    }
}

/// A claim no World holds, so a section citing it is written contested.
fn unheld_claim() -> BasisRef {
    BasisRef::Claim {
        claim_id: "clm_unheld".into(),
    }
}

fn said() -> BasisRef {
    BasisRef::UserSaid {
        message_id: "user-1".into(),
    }
}

/// A subject page about a fictional Norwegian maker, one section citing a
/// claim and the user's message, filed by the agent at 100.
fn page(store: &KnowledgeStore) -> String {
    let filed = store
        .transact(|write| {
            write.file(
                LOUPIST,
                &turn(),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Subject,
                        title: "Halvorsen Cellworks ASA".into(),
                        anchors: vec![],
                    },
                    ops: vec![
                        LensOp::Summary {
                            text: "Battery cells from Mo i Rana.".into(),
                        },
                        LensOp::Put {
                            key: SectionKey::new("facts").unwrap(),
                            heading: "Facts".into(),
                            markdown: "Output rose to 4 GWh in 2025.".into(),
                            basis: Basis {
                                refs: vec![unheld_claim(), said()],
                                uncertainty: None,
                            },
                            expected: None,
                        },
                    ],
                }],
                100,
            )
        })
        .unwrap();
    filed[0].record_id.clone()
}

fn read(store: &KnowledgeStore, record_id: &str) -> PageRead {
    store
        .read(|write| write.read_page(LOUPIST, record_id))
        .unwrap()
}

fn facts(page: &PageRead) -> SectionView {
    page.body
        .sections()
        .iter()
        .find(|section| section.key.as_str() == "facts")
        .unwrap()
        .clone()
}

fn edit(
    store: &KnowledgeStore,
    record_id: &str,
    markdown: &str,
    refs: Option<Vec<BasisRef>>,
    revision: &str,
    at_ms: i64,
) -> KnowledgeResult<()> {
    store.transact(|write| {
        write.edit_lens_section(
            LOUPIST,
            &SectionEdit {
                record_id: record_id.into(),
                section_key: "facts".into(),
                markdown: markdown.into(),
                refs,
                revision: revision.into(),
            },
            at_ms,
        )
    })
}

#[test]
fn the_edit_makes_the_section_the_users_and_keeps_what_the_user_keeps() {
    let (_dir, store) = store();
    let record_id = page(&store);
    let before = read(&store, &record_id);
    let agent = facts(&before);
    assert_eq!(agent.origin, Origin::Loupist);
    assert_eq!(agent.user_edited, None);
    assert!(agent.contested);

    // Every ref kept: the text and origin change, heading, role and date stay,
    // and the state rule still contests the unheld claim.
    edit(
        &store,
        &record_id,
        "Output rose to 4.2 GWh in 2025.",
        None,
        &before.revision_id,
        200,
    )
    .unwrap();
    let after = read(&store, &record_id);
    let edited = facts(&after);
    assert_eq!(edited.markdown, "Output rose to 4.2 GWh in 2025.");
    assert_eq!(edited.origin, Origin::User);
    assert_eq!(edited.heading, agent.heading);
    assert_eq!(edited.as_of, agent.as_of);
    assert_eq!(edited.basis.refs, agent.basis.refs);
    assert_eq!(edited.user_edited, Some(UserEdited { at_ms: 200 }));
    assert!(edited.contested);
    assert_eq!(edited.contested_claim_ids, vec!["clm_unheld".to_owned()]);

    // Dropping the claim keeps the user's message: the state rule runs on
    // what remains, so the section is current again.
    edit(
        &store,
        &record_id,
        "Output rose to 4.2 GWh in 2025.",
        Some(vec![said()]),
        &after.revision_id,
        300,
    )
    .unwrap();
    let kept = facts(&read(&store, &record_id));
    assert_eq!(kept.basis.refs, vec![said()]);
    assert!(!kept.contested);
    assert_eq!(kept.user_edited, Some(UserEdited { at_ms: 300 }));
}

#[test]
fn the_edit_refuses_a_stale_revision_a_new_ref_an_unknown_key_and_an_empty_basis() {
    let (_dir, store) = store();
    let record_id = page(&store);
    let first = read(&store, &record_id);
    edit(
        &store,
        &record_id,
        "Erste Fassung.",
        None,
        &first.revision_id,
        200,
    )
    .unwrap();

    // The revision the user read is no longer the head: the page's conflict.
    let stale = edit(
        &store,
        &record_id,
        "Zweite Fassung.",
        None,
        &first.revision_id,
        300,
    );
    assert!(matches!(
        stale,
        Err(KnowledgeError::RevisionConflict { .. })
    ));

    let head = read(&store, &record_id).revision_id;
    let invented = edit(
        &store,
        &record_id,
        "Zweite Fassung.",
        Some(vec![BasisRef::Claim {
            claim_id: "clm_other".into(),
        }]),
        &head,
        300,
    );
    assert!(matches!(invented, Err(KnowledgeError::Invalid(_))));

    let unknown = store.transact(|write| {
        write.edit_lens_section(
            LOUPIST,
            &SectionEdit {
                record_id: record_id.clone(),
                section_key: "risks".into(),
                markdown: "Neue Fassung.".into(),
                refs: None,
                revision: head.clone(),
            },
            300,
        )
    });
    assert!(matches!(unknown, Err(KnowledgeError::NotFound)));

    // A subject fact keeps a reference: the basis rule still applies, and a
    // refusal leaves neither a revision nor a log row behind.
    let rows_before = read(&store, &record_id).history.len();
    let empty = edit(&store, &record_id, "Ohne Beleg.", Some(vec![]), &head, 300);
    assert!(matches!(empty, Err(KnowledgeError::Invalid(_))));
    let unchanged = read(&store, &record_id);
    assert_eq!(unchanged.revision_id, head);
    assert_eq!(unchanged.history.len(), rows_before);
    assert_eq!(facts(&unchanged).markdown, "Erste Fassung.");
}

#[test]
fn history_keeps_the_edit_and_undo_restores_the_agents_text() {
    let (_dir, store) = store();
    let record_id = page(&store);
    let first = read(&store, &record_id);
    edit(
        &store,
        &record_id,
        "Produksjonen steg.",
        None,
        &first.revision_id,
        200,
    )
    .unwrap();
    let edited = read(&store, &record_id);
    let entry = &edited.history[0];
    assert_eq!(entry.origin, "user");
    assert_eq!(entry.outcome, "replaced");
    let history_entry = serde_json::to_value(entry).unwrap();
    assert!(history_entry.get("beforeText").is_none());
    assert!(history_entry.get("afterText").is_none());

    // Undo of the user's edit restores the text before it and clears the mark.
    let restored = store
        .transact(|write| write.undo_op(LOUPIST, &entry.op_id, 300))
        .unwrap();
    let section = facts(&restored);
    assert_eq!(section.markdown, "Output rose to 4 GWh in 2025.");
    assert_eq!(section.user_edited, None);
    assert_eq!(
        store
            .read(|write| write.lens_user_edited_sections(LOUPIST, &record_id))
            .unwrap(),
        BTreeSet::new()
    );
}

#[test]
fn a_page_under_a_cutoff_shows_the_edit_only_from_its_date() {
    let (_dir, store) = store();
    let record_id = page(&store);
    let first = read(&store, &record_id);
    edit(
        &store,
        &record_id,
        "4,2 GWh selon le rapport.",
        None,
        &first.revision_id,
        500,
    )
    .unwrap();
    let as_of = |until_ms: i64| {
        store
            .read(|write| write.read_lens_page_as_of(LOUPIST, &record_id, until_ms, None))
            .unwrap()
    };
    let before = facts(&as_of(499));
    assert_eq!(before.markdown, "Output rose to 4 GWh in 2025.");
    assert_eq!(before.origin, Origin::Loupist);
    assert_eq!(before.user_edited, None);
    let after = facts(&as_of(500));
    assert_eq!(after.markdown, "4,2 GWh selon le rapport.");
    assert_eq!(after.origin, Origin::User);
    assert_eq!(after.user_edited, Some(UserEdited { at_ms: 500 }));
}

#[test]
fn an_archived_page_is_restored_before_its_section_is_edited() {
    let (_dir, store) = store();
    let record_id = page(&store);
    let revision = read(&store, &record_id).revision_id;
    store
        .transact(|write| {
            write.set_lens_archived(
                LOUPIST,
                &record_id,
                true,
                "Archived by the user",
                150,
                "user",
            )
        })
        .unwrap();
    let refused = edit(&store, &record_id, "Neue Fassung.", None, &revision, 200);
    assert!(matches!(refused, Err(KnowledgeError::Invalid(_))));
}
