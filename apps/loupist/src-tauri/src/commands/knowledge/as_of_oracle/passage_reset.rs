//! Selective Reset across two captures of one retained Source.
use super::reopened_rows::{day, persisted, restart};
use super::*;
use crate::commands::knowledge::with_loupist_knowledge;

#[test]
fn ordinary_publication_preserves_the_unreceipted_january_fourth() {
    ordinary_capped_reset(false, History::Publisher);
}

#[test]
fn ordinary_publication_preserves_the_unreceipted_january_fifth() {
    ordinary_capped_reset(true, History::Publisher);
}

#[test]
fn saved_dated_readings_recover_the_passage_after_legacy_eviction() {
    for swap in [false, true] {
        ordinary_capped_reset(swap, History::Saved);
    }
}

#[test]
fn witnessless_legacy_selective_reset_preserves_fact_with_unknown_end_date() {
    for swap in [false, true] {
        ordinary_capped_reset(swap, History::Witnessless);
    }
}

#[test]
fn complete_dense_readings_retain_january_fourth_fifth_and_corrected_sixth() {
    ordinary_capped_reset(false, History::Complete);
    ordinary_capped_reset(true, History::Complete);
    ordinary_capped_reset(false, History::CompleteCorrected);
}

#[test]
fn resetting_the_creator_keeps_a_repeat_as_the_first_proved_reading() {
    let mut spec = Spec::manual(
        vec![
            source("creator", Authorship::Publisher, None, "2026-02-21"),
            source(
                "repeat",
                Authorship::Publisher,
                Some("2026-04-12"),
                "2026-04-14",
            ),
        ],
        vec![claim("co-evidenced", [2, 0], &[1, 0])],
    );
    spec.reset = Some(0);
    let cutoff = day("2026-04-28");
    let full = build_with_complete_readings(&spec, &spec.plan());
    let prefix = build_with_complete_readings(&spec, &spec.prefix_plan(cutoff));
    let (_, reset) = persisted(&full);
    assert_eq!(
        reset.claims[0].recorded_at_ms,
        Some(spec.sources[1].ingest_at_ms - 1)
    );
    compare(&spec, cutoff, &full, &prefix).unwrap();
}

#[test]
fn projection_clocks_across_midnight_survive_creator_reset() {
    midnight_reset(true);
}

#[test]
fn legacy_midnight_reset_preserves_a_sibling_tick_and_marks_only_an_unproved_tick_unknown() {
    midnight_reset(false);
}

fn midnight_reset(complete: bool) {
    let midnight = chrono::DateTime::parse_from_rfc3339("2026-02-03T00:00:00Z")
        .unwrap()
        .timestamp_millis();
    for peer in [false, true] {
        let mut sources = vec![
            source(
                "creator",
                Authorship::Publisher,
                Some("2026-01-01"),
                "2026-01-02",
            ),
            source(
                "support",
                Authorship::Publisher,
                Some("2026-02-01"),
                "2026-02-02",
            ),
        ];
        sources[0].ingest_at_ms = midnight - 86_400_000;
        sources[1].ingest_at_ms = midnight + 5;
        let mut claims = vec![claim("x", [2, 0], &[0, 1])];
        if peer {
            claims.push(claim("peer", [3, 0], &[1]));
        }
        let mut spec = Spec::manual(sources, claims);
        if complete && peer {
            spec.claims[0].figure = Some(oracle_figure(&spec, 0, 0));
        }
        for tick in [midnight - 2, midnight + 2] {
            let build = |plan: &Plan| {
                build_reading_epoch(
                    &spec,
                    plan,
                    AppState::for_persistent_test,
                    true,
                    Some(&|i, seal| (if i == 0 { seal - 5 } else { tick }, complete)),
                    |s, i, _| retain(s, &spec.sources[i]),
                )
            };
            let b = build(&spec.plan());
            let mut prefix = spec.plan();
            prefix.ingest.retain(|(i, _)| *i == 1);
            let fresh = build(&prefix);
            forget_source(&b.state, &b.sources[&0], BTreeSet::new(), midnight + 10);
            let b = restart(b);
            if complete && peer {
                let (_, removed) = persisted(&b);
                let x = removed.claims.iter().find(|c| c.id == "x").unwrap();
                assert!(x
                    .qualifier(crate::knowledge::world_figures::FIGURE)
                    .is_none());
                let identity = removed.temporal.assertions["x"]
                    .reading_identity
                    .as_ref()
                    .unwrap();
                assert_ne!(identity.original, identity.current);
                assert_eq!(
                    identity.current,
                    crate::knowledge::world_episodes::fact_key(x).unwrap()
                );
            }
            for (world, after_reset) in [(&fresh, false), (&b, true)] {
                if !complete && !after_reset {
                    // A legacy prefix stores its first projection on the live claim.
                    let original = persisted(world).1;
                    assert_eq!(
                        original
                            .claims
                            .iter()
                            .find(|c| c.id == "x")
                            .unwrap()
                            .recorded_at_ms,
                        Some(tick)
                    );
                    continue;
                }
                let expected = (complete || peer).then_some(tick);
                for cutoff in ["2026-02-02", "2026-02-03"] {
                    let view = run_tool(
                        world,
                        Some(day(cutoff)),
                        ToolMethod::WorldRead,
                        json!({"scope":"world","recordId":world.world,"centerClaimId":"x"}),
                    );
                    assert_eq!(
                        view.receipts[0]["edges"][0]["claim"]["recordedAtMs"],
                        json!(expected)
                    );
                }
                let feed = run_tool(
                    world,
                    Some(day("2026-02-03")),
                    ToolMethod::WorldChanges,
                    json!({"since":"2026-01-01","axis":"recorded","kinds":["added"]}),
                );
                let rows: Vec<_> = feed.result["changes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|r| r["claimId"] == "x")
                    .collect();
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0]["recordedAtMs"], midnight + 5);
            }
        }
    }
}

#[test]
fn a_truncated_support_recovers_the_sole_readings_sibling_clock() {
    use crate::knowledge::memory_reset;
    let midnight = chrono::DateTime::parse_from_rfc3339("2026-02-03T00:00:00Z")
        .unwrap()
        .timestamp_millis();
    let mut sources = vec![
        source(
            "creator",
            Authorship::Publisher,
            Some("2026-01-01"),
            "2026-01-02",
        ),
        source(
            "survivor",
            Authorship::Publisher,
            Some("2026-02-01"),
            "2026-02-02",
        ),
    ];
    sources[0].ingest_at_ms = midnight - 86_400_000;
    sources[1].ingest_at_ms = midnight + 5;
    let mut claims: Vec<_> = (0..256)
        .map(|n| claim(&format!("aux{n}"), [1, 0], &[0, 1]))
        .collect();
    claims.push(claim("x", [2, 0], &[0, 1]));
    claims.push(claim("peer", [3, 0], &[1]));
    let spec = Spec::manual(sources, claims);
    let build = |plan: &Plan| {
        build_reading_epoch(
            &spec,
            plan,
            AppState::for_persistent_test,
            true,
            Some(&|i, seal| (if i == 0 { seal - 5 } else { midnight - 2 }, false)),
            |store, i, _| {
                let mut req = filing_request(&spec.sources[i]);
                if i == 0 {
                    req.origin_chat_id = Some(SESSION.into());
                }
                store.retain_new_source(req).unwrap()
            },
        )
    };
    let mut prefix = spec.plan();
    prefix.ingest.retain(|(i, _)| *i == 1);
    let fresh = build(&prefix);
    assert_eq!(
        persisted(&fresh)
            .1
            .claims
            .iter()
            .find(|c| c.id == "x")
            .unwrap()
            .recorded_at_ms,
        Some(midnight - 2)
    );
    let b = build(&spec.plan());
    let eps = with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
        crate::knowledge::world_episodes::by_source(tx, LOUPIST, &b.sources[&1].record_id)
    })
    .unwrap();
    assert_eq!(eps.len(), 1);
    assert!(eps[0].changes.created.iter().any(|id| id == "peer"));
    assert!(!eps[0].changes.supported.iter().any(|id| id == "x"));
    assert_eq!(eps[0].changes.truncated.get("supported"), Some(&1));
    let before = persisted(&b).1;
    let survivor = b.sources[&1].span_id.as_ref().unwrap();
    assert!(before
        .claims
        .iter()
        .find(|c| c.id == "x")
        .unwrap()
        .evidence
        .iter()
        .any(|e| &e.span_id == survivor));
    assert_eq!(
        before
            .claims
            .iter()
            .find(|c| c.id == "peer")
            .unwrap()
            .recorded_at_ms,
        Some(midnight - 2)
    );
    with_loupist_knowledge(&b.state, LOUPIST, |tx, blobs| {
        let preview = memory_reset::preview(tx, LOUPIST)?;
        assert_eq!(preview.sources, 1);
        memory_reset::reset(tx, blobs, LOUPIST, &preview, midnight + 20)
    })
    .unwrap();
    let mut b = restart(b);
    for retry in [false, true] {
        if retry {
            with_loupist_knowledge(&b.state, LOUPIST, |tx, blobs| {
                let preview = memory_reset::preview(tx, LOUPIST)?;
                assert_eq!(preview, Default::default());
                memory_reset::reset(tx, blobs, LOUPIST, &preview, midnight + 25)
            })
            .unwrap();
            b = restart(b);
        }
        assert_eq!(
            persisted(&b)
                .1
                .claims
                .iter()
                .find(|c| c.id == "x")
                .unwrap()
                .recorded_at_ms,
            Some(midnight - 2)
        );
        let view = run_tool(
            &b,
            Some(day("2026-02-03")),
            ToolMethod::WorldRead,
            json!({"scope":"world","recordId":b.world,"centerClaimId":"x"}),
        );
        assert_eq!(
            view.receipts[0]["edges"][0]["claim"]["recordedAtMs"],
            midnight - 2
        );
    }
}

#[test]
fn a_complete_evicted_reading_is_navigable_only_while_its_source_survives() {
    let sources = (0..37)
        .map(|i| {
            let day = (day("2026-01-01") + Duration::days(i)).to_string();
            source(
                &format!("filing{i}"),
                Authorship::Publisher,
                Some(&day),
                &day,
            )
        })
        .collect();
    let spec = Spec::manual(
        sources,
        vec![claim("x", [2, 0], &(0..36).collect::<Vec<_>>())],
    );
    let built = build_reading_epoch(
        &spec,
        &spec.plan(),
        AppState::for_persistent_test,
        true,
        Some(&|_, tick| (tick, true)),
        |s, i, _| retain(s, &spec.sources[i]),
    );
    let (revision, body) = persisted(&built);
    let cited: BTreeSet<_> = body.claims[0]
        .evidence
        .iter()
        .map(|b| b.span_id.as_str())
        .chain(body.temporal.witness_spans())
        .collect();
    let (index, span) = (0..36)
        .map(|i| (i, built.sources[&i].span_id.as_ref().unwrap()))
        .find(|(_, span)| !cited.contains(span.as_str()))
        .expect("a real reading outside the citation cap");
    let store = knowledge(&built.state);
    // An ordinary reseal pins only the Sources for its displayed citations.
    let head = store
        .transact(|w| {
            w.seal_world(crate::knowledge::SealWorld {
                loupist_id: LOUPIST.into(),
                record_id: built.world.clone(),
                expected_revision_id: Some(revision.revision_id.clone()),
                at_ms: revision.created_at_ms + 1,
                nodes: body.nodes,
                claims: body.claims,
                annotations: body.annotations,
                dependencies: revision
                    .dependencies
                    .into_iter()
                    .filter(|d| d.record_id != built.sources[&index].record_id)
                    .collect(),
            })
        })
        .unwrap();
    drop(store);
    let span = span.clone();
    let built = restart(built);
    let store = knowledge(&built.state);
    let backlinks = |index: usize| {
        let src = &built.sources[&index];
        store.read(|w| {
            w.source_related_claims(LOUPIST, &src.record_id, &src.revision_id, &src.source_id)
        })
    };
    let links = backlinks(index).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(
        (&links[0].world_record_id, &links[0].world_revision_id),
        (&built.world, &head.revision_id)
    );
    assert_eq!(links[0].claim_id, "x");
    assert!(backlinks(36).unwrap().is_empty());
    let resolve = |span: &String| {
        store.read(|w| {
            w.world_source_targets(
                LOUPIST,
                &built.world,
                &head.revision_id,
                std::slice::from_ref(span),
            )
        })
    };
    assert_eq!(
        resolve(&span).unwrap()[&span].record_id,
        built.sources[&index].record_id
    );
    assert!(resolve(built.sources[&36].span_id.as_ref().unwrap()).is_err());
    store
        .transact(|w| {
            let mut controls = crate::knowledge::memory_controls::load(w.transaction(), LOUPIST)?;
            controls
                .removed
                .insert(built.sources[&index].record_id.clone());
            crate::knowledge::memory_controls::save(w.transaction(), LOUPIST, &controls)
        })
        .unwrap();
    assert!(resolve(&span).is_err());
    assert!(backlinks(index).is_err());
    store
        .transact(|write| {
            let tx = write.transaction();
            tx.execute_batch(
                "CREATE TEMP TRIGGER readings_must_be_erased_first
             BEFORE DELETE ON main.knowledge_world_episodes
             WHEN EXISTS (
                 SELECT 1 FROM knowledge_world_reading_facts WHERE episode_id = OLD.episode_id
             )
             BEGIN SELECT RAISE(ABORT, 'episode still has reading facts'); END;",
            )?;
            crate::knowledge::erase_loupist_private(tx, LOUPIST)?;
            Ok(())
        })
        .unwrap();
}

fn save_passage_reading(store: &KnowledgeStore, span: &str, cutoff: &str, at: i64) {
    let world = store
        .list_records(LOUPIST)
        .unwrap()
        .into_iter()
        .find(|r| r.kind == RecordKind::World)
        .unwrap();
    let turn_id = format!("turn-{span}");
    store
        .transact(|w| {
            let rev = w.get_revision(LOUPIST, world.revision_id.as_ref().unwrap())?;
            let request = crate::commands::knowledge::HostReadRequest {
                scope: "world".into(),
                record_id: world.record_id.clone(),
                revision_id: world.revision_id.clone(),
                center_claim_id: Some("x".into()),
                as_of: Some(day(cutoff)),
                span_id: None,
                search: String::new(),
                center_node_id: None,
                kinds: vec![],
                relations: vec![],
                binding_roles: vec![],
                statuses: vec![],
                node_limit: None,
                edge_limit: None,
                byte_limit: None,
                lens_status: "considered".into(),
            };
            let (text, revision, _, payload) =
                crate::commands::knowledge::chat_reads::capture_world_read(
                    w, LOUPIST, &request, &rev,
                )?;
            let crate::commands::tool_executor::AckedPayload::World {
                revision_digest,
                view_json,
                view_digest,
            } = payload
            else {
                panic!("expected World payload");
            };
            assert_eq!(text, view_json);
            let actual: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert!(actual["sourceTargets"][span]["readArgs"].is_object());
            assert!(actual["edges"][0]["claim"]["evidence"]
                .as_array()
                .unwrap()
                .iter()
                .any(|binding| binding["spanId"] == span));
            w.open_turn(crate::knowledge::OpenTurn {
                loupist_id: LOUPIST.into(),
                chat_session_id: SESSION.into(),
                turn_id: turn_id.clone(),
                at_ms: at,
            })?;
            w.record_acked_world(
                LOUPIST,
                &turn_id,
                at,
                &world.record_id,
                &revision,
                &revision_digest,
                &view_json,
                &view_digest,
            )
        })
        .unwrap();
}

#[test]
fn saved_reading_follows_the_corrected_paste_after_reset_and_retry() {
    ordinary_capped_reset(false, History::CorrectedPaste);
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum History {
    Publisher,
    Saved,
    CorrectedPaste,
    Witnessless,
    Complete,
    CompleteCorrected,
}

/// S owns captures 3 and 4, R owns 5 and 6. Each catalog has a January 4
/// and a January 5 capture. The background capture pair R is the only
/// Source the public Reset plan may remove.
fn ordinary_capped_reset(swap: bool, history: History) {
    capped_reset(swap, history, false, false);
}

#[test]
fn a_surviving_source_establishes_membership_after_both_possible_dates() {
    for history in [History::Witnessless, History::Complete] {
        capped_reset(false, history, true, false);
    }
}

#[test]
fn a_later_proved_repeat_preserves_the_possible_earlier_readings() {
    for history in [History::Witnessless, History::Complete] {
        for swap in [false, true] {
            capped_reset(swap, history, false, true);
        }
    }
}

fn capped_reset(swap: bool, history: History, remove_displayed: bool, third: bool) {
    use crate::knowledge::{memory_reset, world_extract, AddToWorld};
    let legacy = history != History::Publisher;
    let complete = matches!(history, History::Complete | History::CompleteCorrected);
    let correction = matches!(
        history,
        History::CorrectedPaste | History::CompleteCorrected
    );
    let (s, r) = if swap { (4, 5) } else { (3, 6) };
    let expected = if correction {
        "2026-01-06"
    } else if swap {
        "2026-01-05"
    } else {
        "2026-01-04"
    };
    let mut sources: Vec<_> = (0..41)
        .map(|i| {
            let offset = match i {
                5 => 3,
                6 => 4,
                _ => i,
            };
            let d = (day("2026-01-01") + Duration::days(offset)).to_string();
            let mut src = source(&format!("filing{i}"), Authorship::Publisher, Some(&d), &d);
            src.ingest_at_ms = local_ms(day("2026-03-01"), 10, 0) + 10000 * i;
            src
        })
        .collect();
    let asserted: Vec<usize> = (0..41)
        .filter(|i| *i == 0 || *i == s || *i == r || *i >= 7)
        .collect();
    let mut claims: Vec<_> = (0..256)
        .map(|n| claim(&format!("aux{n}"), [1, 0], &[0, 3, 4, 5, 6]))
        .collect();
    let mut x = claim("x", [2, 0], &asserted);
    x.relation = "LEADS".into();
    x.proposition = "The executive leads the company.".into();
    for (i, source) in sources.iter_mut().enumerate().skip(36) {
        source.text = format!("{} Filing supplement {i}.", x.proposition);
    }
    claims.push(x);
    let mut y = claim("y", [3, 0], &[2]);
    y.relation = "LEADS".into();
    claims.push(y);
    let z_support: Vec<_> = [0, 7 - s, 11 - r].into_iter().chain(7..40).collect();
    claims.push(claim("z", [1, 0], &z_support));
    let mut spec = Spec::manual(sources, claims);
    let check_surfaces = complete || history == History::Witnessless;
    if check_surfaces {
        spec.claims[257].figure = Some(oracle_figure(&spec, 257, 2));
        spec.lens = Some(LensSpec {
            at_ms: spec.sources[38].ingest_at_ms + 1,
            sections: vec![("evidence-for".into(), vec![257])],
            quote: None,
            by_turn: false,
            spans: vec![],
        });
    }
    for node in &mut spec.nodes {
        node.source_role = "source".into();
    }
    let selection = if legacy { 39 } else { 35 };
    spec.links.push(LinkSpec {
        left: 256,
        right: 257,
        selected_by: selection,
        same_by: Some(selection),
        also_same_by: vec![],
    });
    // Legacy snapshots use the original citation rotation through reading
    // 39, then publish another ordinary reading. For live publication,
    // stop at 35 and let four actual jobs rotate the head. The fresh World
    // omits both R captures at ingestion.
    let paste = |store: &KnowledgeStore, when: &str| {
        let mut req = filing_request(&spec.sources[3]);
        req.source_class = SourceClass::UserProvided;
        req.provider_identity = "user".into();
        req.authorship = Authorship::User;
        req.origin_chat_id = Some(SESSION.into());
        req.publication_time = Some(date(when));
        let origin = crate::knowledge::ProvidedOrigin {
            chat_id: SESSION.into(),
            message_id: format!("msg-{when}"),
            pasted_at_ms: req.at_ms,
            stated_publisher: None,
            stated_url: None,
        };
        store
            .transact(|w| {
                w.retain_new_source_with_origin(
                    req,
                    "reply",
                    crate::knowledge::JobOrigin::Chat,
                    Some(&origin),
                )
            })
            .unwrap()
    };
    let build = |fresh| {
        let mut plan = spec.plan();
        plan.ingest
            .retain(|(i, _)| (*i < if legacy { 40 } else { 36 }) && !(fresh && matches!(i, 5 | 6)));
        build_reading_epoch(
            &spec,
            &plan,
            AppState::for_persistent_test,
            false,
            complete.then_some(&(|_, t| (t, true))),
            |store, i, read| {
                if matches!(history, History::Saved | History::CorrectedPaste)
                    && !fresh
                    && (i == s + 1 || i == r + 1)
                {
                    let prior = i - 1;
                    let date = spec.sources[prior]
                        .publication
                        .as_ref()
                        .unwrap()
                        .value
                        .as_deref()
                        .unwrap();
                    save_passage_reading(
                        store,
                        read[&prior].span_id.as_deref().unwrap(),
                        date,
                        spec.sources[prior].ingest_at_ms + 1,
                    );
                }
                if correction && i == 3 {
                    return paste(store, "2026-01-04");
                }
                let mut req = filing_request(&spec.sources[i]);
                if matches!(i, 5 | 6) || (remove_displayed && !matches!(i, 2..=4)) {
                    req.origin_chat_id = Some(SESSION.into());
                }
                if matches!(i, 4 | 6) || (third && i == 7) {
                    let prior = &read[&if i == 7 { 4 } else { i - 1 }];
                    store
                        .retain_source(req.into_capture(
                            prior.record_id.clone(),
                            Some(prior.revision_id.clone()),
                            Some(prior.source_id.clone()),
                        ))
                        .unwrap()
                } else {
                    store.retain_new_source(req).unwrap()
                }
            },
        )
    };
    if remove_displayed {
        let b = build(false);
        let (_, previous) = persisted(&b);
        let x = previous.claims.iter().find(|c| c.id == "x").unwrap();
        assert_eq!(x.evidence.len(), 32);
        let source = b.sources[&s].record_id.clone();
        assert!(x
            .evidence
            .iter()
            .all(|e| (3..=4).all(|i| Some(&e.span_id) != b.sources[&i].span_id.as_ref())));
        let reset = |b: &Built, counts| {
            with_loupist_knowledge(&b.state, LOUPIST, |tx, blobs| {
                let preview = memory_reset::preview(tx, LOUPIST)?;
                assert_eq!((preview.sources, preview.relationships), counts);
                memory_reset::reset(
                    tx,
                    blobs,
                    LOUPIST,
                    &preview,
                    spec.sources[40].ingest_at_ms + 5000,
                )
            })
            .unwrap();
        };
        reset(&b, (36, 0));
        let mut b = restart(b);
        for retry in [false, true] {
            if retry {
                reset(&b, (0, 0));
                b = restart(b);
            }
            let (head, body) = persisted(&b);
            assert_eq!(
                body.temporal.assertions["x"].source_ids,
                [source.clone()].into()
            );
            let check = |claim: &crate::knowledge::GraphClaim| {
                let time = claim.publication_time.as_ref().unwrap();
                if complete {
                    assert_eq!(time.value.as_deref(), Some(expected));
                    assert!(claim
                        .evidence
                        .iter()
                        .any(|e| Some(&e.span_id) == b.sources[&s].span_id.as_ref()));
                } else {
                    assert_eq!(time.precision, crate::knowledge::TimePrecision::Unknown);
                    assert!(time.value.is_none());
                    assert!(claim.evidence.is_empty());
                }
            };
            check(body.claims.iter().find(|c| c.id == "x").unwrap());
            for (cut, visible) in [
                ("2026-01-03", false),
                ("2026-01-04", complete),
                ("2026-01-05", true),
                ("2026-04-01", true),
            ] {
                let cutoff = crate::commands::knowledge::as_of::Cutoff(day(cut));
                knowledge(&b.state)
                    .read(|w| {
                        let map = crate::commands::knowledge::as_of::world_as_of(
                            w,
                            LOUPIST,
                            &head.revision_id,
                            cutoff,
                        )?;
                        let claim = map.body.claims.iter().find(|c| c.id == "x");
                        assert_eq!(claim.is_some(), visible, "{history:?} {cut}");
                        if let Some(x) = claim {
                            check(x);
                        }
                        let replay = crate::commands::knowledge::as_of::Replay::load(
                            w,
                            LOUPIST,
                            &head.revision_id,
                            Some(cutoff),
                        )?;
                        assert_eq!(replay.at(i64::MAX).contains_key("x"), visible);
                        Ok(())
                    })
                    .unwrap();
                let answer = run_tool(
                    &b,
                    Some(day(cut)),
                    ToolMethod::WorldRead,
                    json!({"scope":"world","recordId":b.world,"centerClaimId":"x"}),
                );
                assert_eq!(
                    answer.receipts.iter().any(|v| v["edges"]
                        .as_array()
                        .is_some_and(|edges| edges.iter().any(|e| e["claim"]["id"] == "x"))),
                    visible
                );
            }
        }
        return;
    }
    let read = |b: &Built| {
        let answer = run_tool(
            b,
            Some(day("2026-04-01")),
            ToolMethod::WorldRead,
            json!({"scope":"world","recordId":b.world,"centerClaimId":"y"}),
        );
        assert_eq!(answer.receipts.len(), 1, "{}", answer.result);
        let end = &answer.receipts[0]["edges"][0]["claim"]["invalidAt"];
        assert!(end.is_object(), "Y must have an end: {end}");
        if end["value"].is_null() {
            assert_eq!(end["precision"], "unknown");
        }
        end["value"].clone()
    };
    for fresh in [true, false] {
        let b = build(fresh);
        let store = knowledge(&b.state);
        let passage = b.sources[&s].span_id.as_ref().unwrap();
        let before = persisted(&b).1;
        let x = before.claims.iter().find(|c| c.id == "x").unwrap();
        if !fresh {
            assert_eq!(x.evidence.iter().any(|e| &e.span_id == passage), !legacy);
        }
        let ep = with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
            crate::knowledge::world_episodes::by_source(tx, LOUPIST, &b.sources[&s].record_id)
        })
        .unwrap();
        assert_eq!(ep.len(), if third { 3 } else { 2 });
        assert!(ep
            .iter()
            .filter(|e| !third || Some(&e.span_id) != b.sources[&7].span_id.as_ref())
            .all(|e| e.changes.truncated.get("supported") == Some(&1)
                && !e.changes.supported.contains(&x.id)));
        let remaining = if legacy { 40..41 } else { 36..40 };
        for i in remaining {
            let filed = retain(&store, &spec.sources[i]);
            let job = world_extract::repeat_filed_fact(
                &store,
                AddToWorld {
                    loupist_id: LOUPIST.into(),
                    world_record_id: b.world.clone(),
                    world_revision_id: persisted(&b).0.revision_id,
                    source_record_id: filed.record_id,
                    source_revision_id: filed.revision_id,
                    span_id: filed.span_id.clone().unwrap(),
                    binding_role: "extracted_from".into(),
                    at_ms: spec.sources[i].ingest_at_ms,
                },
                &spec.nodes[2].name,
                &spec.nodes[0].name,
                "LEADS",
                &x.proposition,
            );
            let rev = store
                .get_revision(LOUPIST, job.document.sealed_revision_id.as_ref().unwrap())
                .unwrap();
            let body: crate::knowledge::WorldSnapshotBody =
                serde_json::from_value(rev.payload).unwrap();
            let after = body.claims.iter().find(|c| c.id == "x").unwrap();
            assert!(after
                .evidence
                .iter()
                .any(|e| Some(&e.span_id) == filed.span_id.as_ref()));
            if !legacy {
                assert!(after.evidence.iter().any(|e| &e.span_id == passage));
            }
        }
        if correction {
            let updated = paste(&store, expected);
            assert_eq!(updated.span_id, b.sources[&3].span_id);
            assert_ne!(updated.revision_id, b.sources[&4].revision_id);
        }
        drop(store);
        let b = restart(b);
        if !fresh {
            assert_eq!(
                read(&b),
                if correction {
                    "2026-01-05"
                } else {
                    "2026-01-04"
                }
            );
            let preview = with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
                memory_reset::preview(tx, LOUPIST)
            })
            .unwrap();
            assert_eq!((preview.sources, preview.relationships), (1, 0));
            let reset_start = std::time::Instant::now();
            with_loupist_knowledge(&b.state, LOUPIST, |tx, blobs| {
                memory_reset::reset(
                    tx,
                    blobs,
                    LOUPIST,
                    &preview,
                    spec.sources[40].ingest_at_ms + 5000,
                )
            })
            .unwrap();
            let reset = reset_start.elapsed();
            let open_start = std::time::Instant::now();
            let b = restart(b);
            let reopen = open_start.elapsed();
            let read_start = std::time::Instant::now();
            let first_reopen = read(&b);
            let world_read = read_start.elapsed();
            let removed = &b.sources[&5].record_id;
            let (head, surviving) = persisted(&b);
            let map_start = std::time::Instant::now();
            knowledge(&b.state)
                .read(|write| {
                    let map = crate::commands::knowledge::as_of::world_as_of(
                        write,
                        LOUPIST,
                        &head.revision_id,
                        crate::commands::knowledge::as_of::Cutoff(day("2026-04-01")),
                    )?;
                    let export = crate::knowledge::shared_pack::export_snapshot(
                        write.transaction(),
                        LOUPIST,
                    )?;
                    if check_surfaces {
                        let y = map.body.claims.iter().find(|c| c.id == "y").unwrap();
                        let figures = crate::knowledge::world_figures::entity_figures(
                            &map.body,
                            &y.endpoints[0].node_id,
                            &BTreeMap::new(),
                            Some("2026-04-01".into()),
                        );
                        let cell = figures
                            .rows
                            .iter()
                            .flat_map(|row| &row.cells)
                            .find(|c| c.claim_id == "y")
                            .unwrap();
                        assert!(cell.ended.is_some());
                    }
                    for claims in [&map.body.claims, &export.claims] {
                        let end = claims
                            .iter()
                            .find(|c| c.id == "y")
                            .unwrap()
                            .invalid_at
                            .as_ref()
                            .unwrap();
                        assert_eq!(serde_json::to_value(end)?["value"], first_reopen);
                    }
                    assert!(export.spans.values().all(|s| &s.record_id != removed));
                    if correction {
                        assert_eq!(
                            export.spans[b.sources[&s].span_id.as_ref().unwrap()]
                                .publication_time
                                .as_ref()
                                .unwrap()
                                .value
                                .as_deref(),
                            Some("2026-01-06")
                        );
                    }
                    Ok(())
                })
                .unwrap();
            if check_surfaces {
                let map_and_export = map_start.elapsed();
                let replay_start = std::time::Instant::now();
                for cutoff in [None, Some(day("2026-04-01"))] {
                    let history = run_tool(
                        &b,
                        cutoff,
                        ToolMethod::WorldRead,
                        json!({"scope":"world","recordId":b.world,"centerClaimId":"y","history":true}),
                    );
                    let ended = &history.result["lineage"]["ended"]["end"];
                    assert!(ended.is_object(), "{}", history.result);
                    assert_eq!(ended["value"], first_reopen);
                    if first_reopen.is_null() {
                        assert_eq!(ended["precision"], "unknown");
                    }
                    let page = run_tool(
                        &b,
                        cutoff,
                        ToolMethod::LensRead,
                        json!({"recordId":b.lens.as_ref().unwrap()}),
                    );
                    let page: Value =
                        serde_json::from_str(page.result["text"].as_str().unwrap()).unwrap();
                    let section = page["body"]["sections"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|s| s["key"] == "evidence-for")
                        .unwrap();
                    assert_eq!(section["contested"], false, "{section}");
                    assert_eq!(section["claimIds"], json!(["y"]), "{section}");
                }
                eprintln!(
                    "dense {history:?} swap={swap} reset={reset:?} reopen={reopen:?} world={world_read:?} dated_map_and_export={map_and_export:?} live_and_dated_lineage_and_lens={:?}",
                    replay_start.elapsed()
                );
            }
            assert!(head.dependencies.iter().all(|d| &d.record_id != removed));
            assert!(surviving
                .temporal
                .assertions
                .values()
                .all(|a| !a.source_ids.contains(removed)));
            let controls = with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
                crate::knowledge::memory_controls::load(tx, LOUPIST)
            })
            .unwrap();
            assert!(controls.removed.contains(removed));
            assert!(!controls.removed.contains(&b.sources[&s].record_id));
            assert!(
                with_loupist_knowledge(&b.state, LOUPIST, |tx, blobs| memory_reset::reset(
                    tx,
                    blobs,
                    LOUPIST,
                    &preview,
                    spec.sources[40].ingest_at_ms + 5500
                ))
                .is_err()
            );
            with_loupist_knowledge(&b.state, LOUPIST, |tx, blobs| {
                let retry = memory_reset::preview(tx, LOUPIST)?;
                assert_eq!(retry, Default::default());
                memory_reset::reset(
                    tx,
                    blobs,
                    LOUPIST,
                    &retry,
                    spec.sources[40].ingest_at_ms + 6000,
                )
            })
            .unwrap();
            let after_retry = read(&restart(b));
            assert_eq!(
                (first_reopen, after_retry),
                if history == History::Witnessless {
                    (json!(null), json!(null))
                } else {
                    (json!(expected), json!(expected))
                }
            );
        } else {
            assert_eq!(read(&b), expected);
        }
    }
}

#[test]
fn a_repaired_endpoint_keeps_only_the_same_facts_original_reading_identity() {
    let b = saved_support_fixture();
    let (_, previous) = persisted(&b);
    let old = previous.claims.iter().find(|c| c.id == "x").unwrap();
    let mut renamed = old.clone();
    let merged = [(renamed.endpoints[0].node_id.clone(), "survivor".to_owned())].into();
    renamed.endpoints[0].node_id = "survivor".to_owned();
    let mut temporal = previous.temporal.clone();
    crate::knowledge::world_episodes::remap_readings(
        &previous,
        std::slice::from_ref(&renamed),
        &mut temporal,
        &merged,
    )
    .unwrap();
    let identity = temporal.assertions["x"].reading_identity.as_ref().unwrap();
    assert_eq!(
        identity.original,
        crate::knowledge::world_episodes::fact_key(old).unwrap()
    );
    assert_eq!(
        identity.current,
        crate::knowledge::world_episodes::fact_key(&renamed).unwrap()
    );
    renamed.proposition = "Different assertion".to_owned();
    let mut other = previous.temporal.clone();
    crate::knowledge::world_episodes::remap_readings(&previous, &[renamed], &mut other, &merged)
        .unwrap();
    assert!(other.assertions["x"].reading_identity.is_none());
}

/// Each case saves the real bounded host view. Only the competing historical
/// row, the missing intermediate episode, or the current fact is injected.
fn saved_support_fixture() -> Built {
    let dates = ["2026-01-01", "2026-01-02", "2026-01-03"];
    let sources = dates
        .iter()
        .enumerate()
        .map(|(i, d)| source(&format!("filing{i}"), Authorship::Publisher, Some(d), d))
        .collect();
    let mut claims: Vec<_> = (0..256)
        .map(|i| claim(&format!("aux{i}"), [1, 0], &[0, 2]))
        .collect();
    claims.push(claim("x", [2, 0], &[0, 2]));
    let spec = Spec::manual(sources, claims);
    let b = build(&spec, &spec.plan());
    let span = b.sources[&2].span_id.as_ref().unwrap();
    save_passage_reading(
        &knowledge(&b.state),
        span,
        dates[2],
        spec.sources[2].ingest_at_ms + 1,
    );
    b
}

fn accepts_saved_support(b: &Built, body: &crate::knowledge::WorldSnapshotBody) -> bool {
    with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
        crate::knowledge::world_episodes::delivered_support(
            tx,
            LOUPIST,
            &b.world,
            body,
            &BTreeSet::new(),
        )
    })
    .unwrap()
    .get("x")
    .is_some_and(|eps| eps.iter().any(|id| id == "eps_oracle_2"))
}

#[test]
fn saved_support_requires_the_same_structured_period_and_basis() {
    let b = saved_support_fixture();
    let body = persisted(&b).1;
    assert!(accepts_saved_support(&b, &body));
    let mut projected = body.clone();
    let x = projected.claims.iter_mut().find(|c| c.id == "x").unwrap();
    x.qualifiers.push(Qualifier {
        key: END_BASIS.into(),
        value: "reference".into(),
    });
    assert!(accepts_saved_support(&b, &projected));
    let x = projected.claims.iter_mut().find(|c| c.id == "x").unwrap();
    x.qualifiers.push(Qualifier {
        key: "original_relation".into(),
        value: "a different relation".into(),
    });
    assert!(!accepts_saved_support(&b, &projected));
    for (key, value) in [
        ("period", "Q2 2026"),
        ("period_end", "2026-08-28"),
        ("basis", "guidance"),
    ] {
        let mut changed = body.clone();
        let figure = changed
            .claims
            .iter_mut()
            .find(|c| c.id == "x")
            .unwrap()
            .qualifiers
            .iter_mut()
            .find(|q| q.key == "figure")
            .unwrap();
        let mut fields: Value = serde_json::from_str(&figure.value).unwrap();
        assert_ne!(fields[key], value);
        fields[key] = json!(value);
        // Serialize with the host's field order, so only the field under test differs.
        figure.value = serde_json::from_value::<Figure>(fields)
            .unwrap()
            .to_qualifier();
        assert!(!accepts_saved_support(&b, &changed), "{key}");
    }
}

#[test]
fn migrated_reading_with_unknown_chunk_cannot_establish_first_acceptance() {
    let b = saved_support_fixture();
    let body = persisted(&b).1;
    assert!(accepts_saved_support(&b, &body));
    knowledge(&b.state)
        .transact(|write| {
            let source = &b.sources[&2].record_id;
            let mut repeat =
                crate::knowledge::world_episodes::by_source(write.transaction(), LOUPIST, source)?
                    .remove(0);
            repeat.episode_id = "eps_repeat".into();
            repeat.job_id = "job_repeat".into();
            repeat.previous_revision_id = Some(repeat.sealed_revision_id);
            repeat.sealed_revision_id = "seal_repeat".into();
            write.insert_world_episode(&repeat)
        })
        .unwrap();
    // Another live reading of exactly this chunk demonstrably followed the saved seal.
    assert!(accepts_saved_support(&b, &body));
    with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
        // Backfills can be inserted in job ID order, after rows whose sealed
        // reading could have carried forward their old span-level binding.
        tx.execute("INSERT INTO knowledge_world_episodes
            (episode_id,loupist_id,world_record_id,job_id,sealed_revision_id,previous_revision_id,
             source_record_id,source_revision_id,span_id,changes_json,backfilled,created_at_ms)
            SELECT 'eps_legacy',loupist_id,world_record_id,'job_legacy','seal_legacy',previous_revision_id,
                   source_record_id,source_revision_id,span_id,'{}',1,created_at_ms-1
            FROM knowledge_world_episodes WHERE episode_id='eps_oracle_2'", [])?;
        Ok(())
    }).unwrap();
    assert!(!accepts_saved_support(&b, &body));
}

#[test]
fn missing_seal_between_creation_and_delivery_precludes_episode_proof() {
    let b = saved_support_fixture();
    let body = persisted(&b).1;
    assert!(accepts_saved_support(&b, &body));
    with_loupist_knowledge(&b.state, LOUPIST, |tx, _| {
        tx.execute_batch(
            "UPDATE knowledge_erasure SET armed=1 WHERE id=1;
            DELETE FROM knowledge_world_episodes WHERE episode_id='eps_oracle_1';
            UPDATE knowledge_erasure SET armed=0 WHERE id=1;",
        )?;
        Ok(())
    })
    .unwrap();
    assert!(!accepts_saved_support(&b, &body));
}
