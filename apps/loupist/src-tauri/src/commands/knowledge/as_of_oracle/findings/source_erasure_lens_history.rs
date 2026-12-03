use super::*;
use crate::knowledge::lens_page::{
    AnchorInput, Basis, BasisRef, LensOp, PageDelta, PageKind, PageTarget, SectionKey,
};
use crate::knowledge::test_support::user_origin;

const MAY: &str = "2026-05-01";
const ERASED: &str = "orchid-redaction-canary";

fn date(value: &str) -> NaiveDate {
    value.parse().unwrap()
}

fn lens_read(built: &Built, record: &str, cutoff: Option<NaiveDate>) -> Answer {
    run_tool(
        built,
        cutoff,
        ToolMethod::LensRead,
        json!({"recordId": record}),
    )
}

#[test]
fn source_erasure_preserves_the_unrelated_may_publication() {
    let spec = Spec::generate(7623620159);
    let cutoff = date(MAY);
    let full = build_with_complete_readings(&spec, &spec.plan());
    let prefix = build_with_complete_readings(&spec, &spec.prefix_of(&full, cutoff));
    let read = lens_read(&full, full.lens.as_deref().unwrap(), Some(cutoff));
    assert!(read.result["text"].is_string(), "{}", read.result);
    let page: Value = serde_json::from_str(read.result["text"].as_str().unwrap()).unwrap();
    let sections = page["body"]["sections"].as_array().unwrap();
    assert_eq!(sections.len(), 1);
    assert_eq!(sections[0]["key"], "checks");
    assert_eq!(
        sections[0]["basis"]["refs"],
        json!([{"kind":"claim","claimId":spec.claims[1].id}])
    );
    assert_eq!(sections[0]["contested"], false);
    assert!(sections[0].get("sinceMs").is_none());
    compare(&spec, cutoff, &full, &prefix).unwrap();

    let later = knowledge(&full.state)
        .file_method(
            LOUPIST,
            "Later method",
            "Later procedure",
            &user_origin(),
            local_ms(date("2026-05-02"), 12, 0),
        )
        .unwrap();
    let read = lens_read(&full, &later.record_id, Some(cutoff));
    assert_eq!(read.result["error"]["code"], "as_of_later");
    assert!(read.receipts.is_empty());
}

fn put(key: &str, markdown: &str, reference: BasisRef) -> LensOp {
    LensOp::Put {
        key: SectionKey::new(key).unwrap(),
        heading: markdown.into(),
        markdown: markdown.into(),
        basis: Basis {
            refs: vec![reference],
            uncertainty: None,
        },
        expected: None,
    }
}

#[test]
fn source_erasure_uses_the_support_available_when_the_section_was_filed() {
    let spec = Spec::generate(7623620094);
    let mut before_reset = spec.plan();
    before_reset.reset = None;
    let built = build_with_complete_readings(&spec, &before_reset);
    let store = knowledge(&built.state);
    let record = built.lens.as_deref().unwrap();
    let removed = &built.sources[&2];
    let independent = &built.sources[&1];
    let cl2 = &spec.claims[2].id;
    let april = date("2026-04-05");
    let late = local_ms(date("2026-04-24"), 12, 0);
    let mut prefix_plan = spec.prefix_of(&built, april);
    prefix_plan.reset = None;
    let prefix = build_with_complete_readings(&spec, &prefix_plan);
    compare_views(
        april,
        &built,
        &prefix,
        &[(
            "lens_read.sections".into(),
            lens_read(&built, record, Some(april)),
        )],
        &[(
            "lens_read.sections".into(),
            lens_read(&prefix, prefix.lens.as_deref().unwrap(), Some(april)),
        )],
    )
    .unwrap();
    let sections = |cutoff| {
        let answer = lens_read(&built, record, cutoff);
        let text = answer.result["text"].as_str().expect("Lens read delivered");
        serde_json::from_str::<Value>(text).unwrap()["body"]["sections"].clone()
    };
    assert_eq!(
        sections(Some(april))[0]["basis"]["refs"],
        json!([
            {"kind":"claim", "claimId":cl2},
            {"kind":"span", "recordId":independent.record_id, "revisionDigest":independent.revision_digest,
              "spanId":independent.span_id},
        ])
    );

    let (old_id, delivery) = store
        .transact(|write| {
            let early = write.read_page(LOUPIST, record)?;
            write.open_turn(crate::knowledge::OpenTurn {
                loupist_id: LOUPIST.into(),
                chat_session_id: SESSION.into(),
                turn_id: "old-claim-basis".into(),
                at_ms: late,
            })?;
            let text = early.delivery_text()?;
            let delivery = write.record_acked_lens(
                LOUPIST,
                "old-claim-basis",
                late,
                record,
                &early.revision_id,
                &early.revision_digest,
                &text,
                &crate::util::sha256(text.as_bytes()),
            )?;
            let file = |op, at_ms| {
                write.file(
                    LOUPIST,
                    &user_origin(),
                    vec![PageDelta {
                        target: PageTarget::Existing {
                            record_id: record.into(),
                        },
                        ops: vec![op],
                    }],
                    at_ms,
                )
            };
            file(
                put(
                    "independent",
                    "An unrelated span",
                    BasisRef::Span {
                        record_id: independent.record_id.clone(),
                        revision_digest: independent.revision_digest.clone(),
                        span_id: independent.span_id.clone().unwrap(),
                    },
                ),
                local_ms(date("2026-03-04"), 12, 0),
            )?;
            file(
                put(
                    "later-supported",
                    "An independently supported re-reading",
                    BasisRef::Claim {
                        claim_id: cl2.clone(),
                    },
                ),
                late,
            )?;
            Ok((early.revision_id, delivery))
        })
        .unwrap();

    forget_source(
        &built.state,
        removed,
        [spec.claims[0].id.clone()].into(),
        late + 1,
    );

    let keys = |value: Value| {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|section| section["key"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(keys(sections(Some(april))), ["independent"]);
    assert_eq!(keys(sections(None)), ["independent", "later-supported"]);
    store
        .read(|write| {
            assert!(write.get_revision(LOUPIST, &old_id).is_err());
            assert!(write
                .get_revision(LOUPIST, &independent.revision_id)
                .is_ok());
            assert!(!write.transaction().query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_lens_deliveries WHERE delivery_id=?1)",
                [&delivery],
                |row| row.get::<_, bool>(0),
            )?);
            Ok(())
        })
        .unwrap();
    let current = run_tool(
        &built,
        None,
        ToolMethod::WorldRead,
        json!({"scope":"world","recordId":built.world,"centerClaimId":cl2}),
    );
    assert!(current.result["text"].is_string());
    assert!(current.staged.contains(cl2));
}

#[test]
fn source_erasure_removes_old_and_mixed_lens_copies_and_rolls_back() {
    let mut spec = Spec::generate(7623620159);
    spec.reset = None;
    let built = build_with_complete_readings(&spec, &spec.plan());
    let store = knowledge(&built.state);
    let source = &built.sources[&1];
    let span = source.span_id.as_ref().unwrap();
    let node = &spec.nodes[spec.claims[1].endpoints[0]].id;
    let (mixed, safe) = store
        .transact(|write| {
            let filed = write
                .file(
                    LOUPIST,
                    &user_origin(),
                    vec![PageDelta {
                        target: PageTarget::Create {
                            kind: PageKind::Method,
                            title: "Mixed notes".into(),
                            anchors: vec![AnchorInput::Node {
                                node_id: node.clone(),
                            }],
                        },
                        ops: vec![
                            put(
                                "claim",
                                ERASED,
                                BasisRef::Claim {
                                    claim_id: spec.claims[2].id.clone(),
                                },
                            ),
                            put(
                                "source",
                                ERASED,
                                BasisRef::Span {
                                    record_id: source.record_id.clone(),
                                    revision_digest: source.revision_digest.clone(),
                                    span_id: span.clone(),
                                },
                            ),
                            put(
                                "checks",
                                "Cedar from the surviving source",
                                BasisRef::Claim {
                                    claim_id: spec.claims[1].id.clone(),
                                },
                            ),
                        ],
                    }],
                    local_ms(date("2026-08-09"), 12, 0),
                )?
                .remove(0);
            let safe = write.file_section(
                LOUPIST,
                PageKind::Method,
                "Unrelated method",
                "steps",
                "Kept word for word",
                &user_origin(),
                20,
            )?;
            write.put_section(
                LOUPIST,
                &safe.record_id,
                "steps",
                "Newer unrelated text",
                &user_origin(),
                21,
            )?;
            write.put_section(
                LOUPIST,
                &filed.record_id,
                "later",
                "Later membership",
                &user_origin(),
                local_ms(date("2026-08-10"), 12, 0),
            )?;
            Ok((filed, safe))
        })
        .unwrap();
    let before = store
        .transact(|w| {
            w.open_turn(crate::knowledge::OpenTurn {
                loupist_id: LOUPIST.into(),
                chat_session_id: SESSION.into(),
                turn_id: "old-lens-read".into(),
                at_ms: local_ms(date("2026-08-10"), 12, 0),
            })?;
            let deliver = |page: crate::knowledge::PageRead| {
                let text = page.delivery_text()?;
                w.record_acked_lens(
                    LOUPIST,
                    "old-lens-read",
                    page.updated_at_ms,
                    &page.record_id,
                    &page.revision_id,
                    &page.revision_digest,
                    &text,
                    &crate::util::sha256(text.as_bytes()),
                )
            };
            let old = w.read_page_revision(LOUPIST, &mixed.record_id, &mixed.revision_id)?;
            Ok((
                old.delivery_text()?,
                crate::knowledge::call_read::CallReadPin::acquire(w.transaction(), LOUPIST, None)?,
                deliver(old)?,
                deliver(safe.clone())?,
            ))
        })
        .unwrap();
    let cut = date("2026-08-09");
    assert!(before.0.contains(ERASED));
    let at = local_ms(date("2026-08-11"), 12, 0);
    let rolled_back = super::super::with_loupist_knowledge(&built.state, LOUPIST, |tx, blobs| {
        let refs = crate::knowledge::shared_pack::ImportRefs {
            claims: [spec.claims[2].id.clone()].into(),
            spans: [span.clone()].into(),
            sources: [source.record_id.clone()].into(),
            preserve_other_claims: true,
            ..Default::default()
        };
        crate::knowledge::shared_pack::remove_world_additions(
            tx,
            blobs,
            LOUPIST,
            &refs,
            at,
            "user",
            Some(json!({"kind":"memory_reset"})),
        )?;
        let mut controls = crate::knowledge::memory_controls::load(tx, LOUPIST)?;
        controls.removed.insert(source.record_id.clone());
        crate::knowledge::memory_controls::save(tx, LOUPIST, &controls)?;
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        assert!(write.get_revision(LOUPIST, &mixed.revision_id).is_err());
        Err::<(), _>(crate::knowledge::KnowledgeError::Invalid("force rollback"))
    });
    assert!(rolled_back.unwrap_err().message.contains("force rollback"));
    store
        .read(|w| {
            before.1.validate(w.transaction(), LOUPIST, None)?;
            assert_eq!(
                w.read_page_revision(LOUPIST, &mixed.record_id, &mixed.revision_id)?
                    .delivery_text()?,
                before.0
            );
            Ok(())
        })
        .unwrap();

    forget_source(&built.state, source, [spec.claims[2].id.clone()].into(), at);
    store
        .read(|w| {
            assert!(before.1.validate(w.transaction(), LOUPIST, None).is_err());
            assert_eq!(
                w.read_page_revision(LOUPIST, &safe.record_id, &safe.revision_id)?
                    .delivery_text()?,
                safe.delivery_text()?
            );
            assert!(w.get_revision(LOUPIST, &mixed.revision_id).is_err());
            let old_digest = serde_json::from_str::<Value>(&before.0)?["revisionDigest"]
                .as_str()
                .unwrap()
                .to_owned();
            assert!(w
                .visible_revision_by_digest(LOUPIST, &mixed.record_id, &old_digest)
                .is_err());
            assert!(w
                .read_page_revision(LOUPIST, &mixed.record_id, &mixed.revision_id)
                .is_err());
            assert!(w.get_revision(LOUPIST, &source.revision_id).is_err());
            let retained_delivery =
                |id: &str| {
                    w.transaction().query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_lens_deliveries WHERE delivery_id=?1)",
                [id], |row| row.get::<_, bool>(0))
                };
            assert!(!retained_delivery(&before.2)?);
            assert!(retained_delivery(&before.3)?);
            assert!(w
                .world_source_revision(
                    LOUPIST,
                    &built.world,
                    &w.owned_record(LOUPIST, &built.world)?.revision_id.unwrap(),
                    span
                )
                .is_err());
            Ok(())
        })
        .unwrap();
    for cutoff in [Some(cut), None] {
        let answer = lens_read(&built, &mixed.record_id, cutoff);
        assert!(!answer.result.to_string().contains(ERASED));
        let page: Value = serde_json::from_str(answer.result["text"].as_str().unwrap()).unwrap();
        let membership: Vec<&str> = page["body"]["sections"]
            .as_array()
            .unwrap()
            .iter()
            .map(|section| section["key"].as_str().unwrap())
            .collect();
        assert_eq!(
            membership,
            if cutoff.is_some() {
                vec!["checks"]
            } else {
                vec!["checks", "later"]
            }
        );
    }
    let explicit = run_tool(
        &built,
        Some(cut),
        ToolMethod::LensRead,
        json!({"recordId":mixed.record_id,"revisionId":mixed.revision_id}),
    );
    assert!(explicit.result.get("error").is_some());
    assert!(explicit.receipts.is_empty());
    let search = run_tool(
        &built,
        None,
        ToolMethod::LensSearch,
        json!({"query":ERASED}),
    );
    assert_eq!(search.result["hits"], json!([]));
    let undone = store.transact(|w| w.undo_op(LOUPIST, &mixed.outcomes[0].op_id, at + 1));
    assert!(undone.is_err());
    let source_read = run_tool(
        &built,
        Some(cut),
        ToolMethod::WorldRead,
        json!({"scope":"source","recordId":source.record_id,"spanId":span}),
    );
    assert!(source_read.result.get("error").is_some());
    assert!(source_read.result.get("text").is_none());
    assert!(source_read.receipts.is_empty());
    let world = run_tool(
        &built,
        Some(cut),
        ToolMethod::WorldRead,
        json!({"scope":"world","recordId":built.world}),
    );
    assert!(world.result["text"].is_string());
    assert!(!world.staged.contains(&spec.claims[2].id));
    assert!(!world.staged.contains(span));
    let pages = super::super::inspector_as_of::lens_pages_for_node(
        &built.state,
        serde_json::from_value(json!({"loupistId": LOUPIST,"nodeId": node,"asOf": cut})).unwrap(),
    )
    .unwrap();
    assert!(pages.iter().any(|page| page.record_id == mixed.record_id));
}
