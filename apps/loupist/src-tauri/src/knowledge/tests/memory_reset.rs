use super::*;
use crate::knowledge::{memory_controls, memory_reset};

#[test]
fn memory_reset_and_owner_erasure_drop_memoized_cutoff_worlds() {
    use crate::commands::knowledge::as_of::{world_claims_as_of, Cutoff};
    use crate::knowledge::world_store::known::{memo_entry_count, with_test_memo};

    const OWNER: &str = "loupist-a";
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            settings_table(write);
            Ok(())
        })
        .unwrap();
    let world = new_world(&store, OWNER, Vec::new(), Vec::new());
    let cutoff = Cutoff(chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap());
    let warm = || {
        store
            .read(|write| {
                // Reset can republish unchanged content to drop checkpoint history.
                let revision = write
                    .owned_record(OWNER, &world.record_id)?
                    .revision_id
                    .ok_or(KnowledgeError::NotFound)?;
                world_claims_as_of(write, OWNER, &revision, cutoff)
            })
            .unwrap();
        assert_eq!(memo_entry_count(), 1);
    };
    with_test_memo(|| {
        warm();
        let counts = store
            .read(|write| memory_reset::preview(write.tx, OWNER))
            .unwrap();
        store
            .transact(|write| memory_reset::reset(write.tx, write.blobs, OWNER, &counts, AT + 2))
            .unwrap();
        assert_eq!(memo_entry_count(), 0);

        warm();
        store
            .transact(|write| erase_loupist_private(write.tx, OWNER))
            .unwrap();
        assert_eq!(memo_entry_count(), 0);
    });
}

fn summarize(store: &KnowledgeStore, record_id: &str, text: &str, actor: &str, at_ms: i64) {
    use crate::knowledge::lens_page::{LensOp, PageDelta, PageTarget};
    store
        .transact(|write| {
            write.file(
                "loupist-a",
                &origin(actor),
                vec![PageDelta {
                    target: PageTarget::Existing {
                        record_id: record_id.into(),
                    },
                    ops: vec![LensOp::Summary { text: text.into() }],
                }],
                at_ms,
            )
        })
        .unwrap();
}

#[test]
fn reset_clears_a_loupist_summary_on_a_kept_page_and_keeps_the_users() {
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            settings_table(write);
            Ok(())
        })
        .unwrap();
    let learned = method(&store, "My research method", "user");
    store
        .transact(|write| {
            write.put_section(
                "loupist-a",
                &learned.record_id,
                "risks",
                "Market collapse is certain.",
                &origin("loupist"),
                AT + 1,
            )
        })
        .unwrap();
    summarize(
        &store,
        &learned.record_id,
        "Market collapse is certain.",
        "loupist",
        AT + 1,
    );
    let mine = method(&store, "My own summary", "user");
    summarize(
        &store,
        &mine.record_id,
        "My own conclusion.",
        "user",
        AT + 1,
    );
    let counts = store
        .read(|write| memory_reset::preview(write.tx, "loupist-a"))
        .unwrap();
    assert_eq!(counts.sections, 2, "the Loupist's section and its summary");
    store
        .transact(|write| memory_reset::reset(write.tx, write.blobs, "loupist-a", &counts, AT + 2))
        .unwrap();
    let learned = store.read_page("loupist-a", &learned.record_id).unwrap();
    assert!(
        !learned.markdown(false).contains("Market collapse"),
        "{}",
        learned.markdown(false)
    );
    assert_eq!(learned.body.sections().len(), 1);
    let mine = store.read_page("loupist-a", &mine.record_id).unwrap();
    assert_eq!(mine.body.summary(), "My own conclusion.");
    let remaining = store
        .read(|write| memory_reset::preview(write.tx, "loupist-a"))
        .unwrap();
    assert_eq!(remaining, memory_reset::ResetCounts::default());
}

fn node(id: &str, name: &str, kind: &str, properties: BTreeMap<String, Value>) -> GraphNode {
    GraphNode {
        source_role: "source".into(),
        ..super::node(id, name, kind, properties)
    }
}

fn settings_table(write: &KnowledgeWrite<'_>) {
    write
        .tx
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS app_settings(id TEXT PRIMARY KEY, data_json TEXT NOT NULL)",
        )
        .unwrap();
}

fn origin(actor: &str) -> lens_page::FilingOrigin {
    match actor {
        "loupist" => test_support::turn_origin("chat-research", "message-research"),
        "import" => lens_page::FilingOrigin::Import {
            pack: json!({"kind": "shared_pack"}),
        },
        _ => test_support::user_origin(),
    }
}

fn method(store: &KnowledgeStore, title: &str, actor: &str) -> PageRead {
    store
        .file_method("loupist-a", title, title, &origin(actor), AT)
        .unwrap()
}

#[test]
fn reset_removes_only_loupist_authored_memory_and_queues_world_reload() {
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            settings_table(write);
            Ok(())
        })
        .unwrap();
    let learned = method(&store, "Learned research method", "loupist");
    let user_method = method(&store, "My own method", "user");
    store
        .transact(|write| {
            write.put_section(
                "loupist-a",
                &user_method.record_id,
                "risks",
                "A risk the Loupist added.",
                &origin("loupist"),
                AT,
            )
        })
        .unwrap();
    let shared_method = method(&store, "Shared method", "import");
    let principle = store
        .transact(|write| {
            principles::principle_save(
                write.tx,
                "loupist-a",
                None,
                None,
                PrincipleInput {
                    kind: None,
                    title: None,
                    statement: "Check cash conversion".into(),
                    why: None,
                    example: None,
                    origin: "settings".into(),
                    origin_chat_id: None,
                    origin_message_id: None,
                },
                AT,
            )
        })
        .unwrap();
    let retained = |text: &[u8], actor: &str, authorship: Authorship| {
        let mut request = source_request("loupist-a", text);
        request.authorship = authorship;
        request.origin_chat_id = (actor == "loupist").then(|| "chat-research".into());
        store.retain_new_source(request).unwrap()
    };
    let research = retained(
        b"A public source saved during research",
        "loupist",
        Authorship::Publisher,
    );
    let manual = retained(
        b"A public source saved by the user",
        "user",
        Authorship::Publisher,
    );
    let user_source = retained(
        b"A private user file saved from Chat",
        "loupist",
        Authorship::User,
    );
    let shared_source = retained(
        b"An imported source",
        "import",
        Authorship::ImportedContributor,
    );
    let world = create(&store, "loupist-a", RecordKind::World, "World");
    let mut nodes = Vec::new();
    let mut claims = Vec::new();
    let mut dependencies = Vec::new();
    let mut head = None;
    for (actor, prefix, source) in [
        ("user", "user", &manual),
        ("import", "shared", &shared_source),
        ("loupist", "learned", &research),
    ] {
        let (left, right) = (format!("{prefix}-a"), format!("{prefix}-b"));
        nodes.extend([
            node(&left, &left, "Organization", BTreeMap::new()),
            node(&right, &right, "Organization", BTreeMap::new()),
        ]);
        let mut link = claim(
            &format!("{prefix}-claim"),
            &format!("{prefix} relationship"),
            &left,
            &right,
        );
        link.evidence.push(EvidenceBinding {
            span_id: source.span_id.clone().unwrap(),
            role: BindingRole::Supports,
            attribution: "Exact source".into(),
            figure_check: None,
            passage: None,
        });
        claims.push(link);
        dependencies.push(EvidenceRevision {
            record_id: source.record_id.clone(),
            revision_digest: source.revision_digest.clone(),
            role: DependencyRole::WorldSource,
        });
        let sealed = store
            .transact(|write| {
                super::super::world::seal_world_with_actor(
                    write.tx,
                    SealWorld {
                        loupist_id: "loupist-a".into(),
                        record_id: world.record_id.clone(),
                        expected_revision_id: head.clone(),
                        at_ms: AT,
                        nodes: nodes.clone(),
                        claims: claims.clone(),
                        annotations: Vec::new(),
                        dependencies: dependencies.clone(),
                    },
                    actor,
                    None,
                    None,
                    &[],
                )
            })
            .unwrap();
        head = Some(sealed.revision_id);
    }
    let counts = store
        .read(|write| memory_reset::preview(write.tx, "loupist-a"))
        .unwrap();
    assert_eq!(
        counts,
        memory_reset::ResetCounts {
            principles: 0,
            pages: 1,
            sections: 1,
            names: 2,
            relationships: 1,
            sources: 1
        }
    );
    store
        .transact(|write| memory_reset::reset(write.tx, write.blobs, "loupist-a", &counts, AT + 1))
        .unwrap();
    store.read(|write| {
        assert!(write.owned_record("loupist-a", &learned.record_id).is_err());
        let kept = write.read_page("loupist-a", &user_method.record_id)?;
        assert_eq!(kept.body.sections().len(), 1);
        assert_eq!(kept.body.sections()[0].key.as_str(), "steps");
        assert!(write.get_revision("loupist-a", &research.revision_id).is_err());
        for id in [&user_method.record_id, &shared_method.record_id, &principle.record_id, &manual.record_id, &user_source.record_id, &shared_source.record_id] { write.owned_record("loupist-a", id)?; }
        let head = write.owned_record("loupist-a", &world.record_id)?.revision_id.unwrap();
        let body: WorldSnapshotBody = serde_json::from_value(write.get_revision("loupist-a", &head)?.payload)?;
        assert_eq!(body.nodes.len(), 4);
        assert_eq!(body.claims.len(), 2);
        assert!(body.claims.iter().all(|c| !c.id.starts_with("learned")));
        // The retained immutable source still exists, but every public read is denied.
        let retained: bool = write.tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_source_captures WHERE record_id=?1)", [&research.record_id], |r| r.get(0))?;
        assert!(retained);
        let reload: bool = write.tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox WHERE loupist_id='loupist-a' AND status='queued')", [], |r| r.get(0))?;
        assert!(reload);
        let events: i64 = write.tx.query_row("SELECT count(*) FROM knowledge_growth_events WHERE kind='lens_archived' AND json_extract(origin,'$.kind')='memory_reset'", [], |r| r.get(0))?;
        assert_eq!(events, 1);
        assert_eq!(memory_reset::preview(write.tx, "loupist-a")?, memory_reset::ResetCounts::default());
        Ok(())
    }).unwrap();
}

#[test]
fn reset_refuses_a_running_world_job_without_changing_lens_or_source() {
    let (_temp, store) = open_store();
    let learned = method(&store, "A method", "loupist");
    let source = retain_text(&store, "loupist-a", b"Research material");
    store
        .transact(|write| {
            settings_table(write);
            let settings = GraphProcessingSettings {
                enrichment_enabled: true,
                helper_provider: Some("fixture".into()),
                helper_model: Some("fixture-local".into()),
                ..Default::default()
            };
            assert!(write
                .enqueue_source_world("loupist-a", &source, &settings, AT)?
                .is_some());
            write.tx.execute(
                "UPDATE knowledge_graph_outbox SET status='running' WHERE loupist_id='loupist-a'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let counts = store
        .read(|write| memory_reset::preview(write.tx, "loupist-a"))
        .unwrap();
    let error = store
        .transact(|write| memory_reset::reset(write.tx, write.blobs, "loupist-a", &counts, AT + 1))
        .unwrap_err();
    assert!(matches!(
        error,
        KnowledgeError::Invalid("world processing is busy")
    ));
    store
        .read(|write| {
            write.owned_record("loupist-a", &learned.record_id)?;
            assert!(memory_controls::load(write.tx, "loupist-a")?
                .removed
                .is_empty());
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_cleared_user_dispute_protects_the_claim_on_selective_reset_but_not_full_erasure() {
    use crate::commands::knowledge::world_corrections::{
        correct_claim, ClaimCorrectRequest, ClaimCorrection,
    };

    let temp = tempfile::tempdir().unwrap();
    let state = crate::app::AppState::for_test(temp.path().join("app"));
    let owner = "loupist-a";
    crate::test_fixtures::create_folder_loupist(&state.store, owner, &temp.path().join("work"));
    state
        .store
        .create_chat(&crate::test_fixtures::chat_session("chat-research", owner))
        .unwrap();
    let store = KnowledgeStore::attach(
        state.store.clone(),
        crate::commands::knowledge::knowledge_blobs(&state).unwrap(),
    );
    let mut source = source_request(owner, b"The sole evidence retained during research.");
    source.origin_chat_id = Some("chat-research".into());
    let source = store.retain_new_source(source).unwrap();
    let world = create(&store, owner, RecordKind::World, "World");
    let mut fact = claim("research-claim", "The observed relationship", "a", "b");
    fact.evidence.push(EvidenceBinding {
        span_id: source.span_id.clone().unwrap(),
        role: BindingRole::Supports,
        attribution: "Source".into(),
        figure_check: None,
        passage: None,
    });
    store
        .transact(|write| {
            super::super::world::seal_world_with_actor(
                write.tx,
                SealWorld {
                    loupist_id: owner.into(),
                    record_id: world.record_id.clone(),
                    expected_revision_id: None,
                    at_ms: AT + 1,
                    nodes: vec![
                        node("a", "A", "Organization", BTreeMap::new()),
                        node("b", "B", "Organization", BTreeMap::new()),
                    ],
                    claims: vec![fact],
                    annotations: vec![],
                    dependencies: vec![EvidenceRevision {
                        record_id: source.record_id.clone(),
                        revision_digest: source.revision_digest.clone(),
                        role: DependencyRole::WorldSource,
                    }],
                },
                "loupist",
                None,
                None,
                &[],
            )
        })
        .unwrap();
    let preview = || store.read(|r| memory_reset::preview(r.tx, owner)).unwrap();
    let before = preview();
    assert_eq!((before.relationships, before.sources), (1, 1));
    for (index, action) in [ClaimCorrection::Dispute, ClaimCorrection::Clear]
        .into_iter()
        .enumerate()
    {
        correct_claim(
            &state,
            ClaimCorrectRequest {
                loupist_id: owner.into(),
                claim_id: "research-claim".into(),
                action,
            },
            AT + 2 + index as i64,
        )
        .unwrap();
        let after = preview();
        assert_eq!((after.relationships, after.sources), (0, 0));
    }
    let counts = preview();
    store
        .transact(|w| memory_reset::reset(w.tx, w.blobs, owner, &counts, AT + 4))
        .unwrap();
    store.transact(|w| {
        w.owned_record(owner, &source.record_id)?;
        let head = w.owned_record(owner, &world.record_id)?.revision_id.unwrap();
        let body: WorldSnapshotBody = serde_json::from_value(w.get_revision(owner, &head)?.payload)?;
        let claim = body.claims.iter().find(|c| c.id == "research-claim").unwrap();
        assert_eq!(claim.status, ClaimStatus::Active);
        assert!(claim.qualifier(USER_DISPUTE).is_none());
        let count = |tx: &rusqlite::Transaction<'_>| tx.query_row(
            "SELECT count(*) FROM knowledge_growth_events WHERE loupist_id=?1 AND kind='claim_corrected'",
            [owner], |r| r.get::<_, i64>(0),
        );
        assert_eq!(count(w.tx)?, 2);
        erase_loupist_private(w.tx, owner)?;
        assert_eq!(count(w.tx)?, 0);
        assert!(w.owned_record(owner, &source.record_id).is_err());
        assert!(w.owned_record(owner, &world.record_id).is_err());
        Ok(())
    }).unwrap();
}

#[test]
fn reset_keeps_user_claims_and_independent_support_and_removes_owned_unbacked_claims() {
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            settings_table(write);
            Ok(())
        })
        .unwrap();
    let mut request = source_request("loupist-a", b"Research retained by the Loupist");
    request.origin_chat_id = Some("chat-research".into());
    let own = store.retain_new_source(request).unwrap();
    let other = retain_text(&store, "loupist-a", b"Evidence the user kept");
    let world = create(&store, "loupist-a", RecordKind::World, "World");
    let mut nodes = vec![
        node("user-a", "User A", "Organization", BTreeMap::new()),
        node("user-b", "User B", "Organization", BTreeMap::new()),
    ];
    let binding = |span: &Option<String>| EvidenceBinding {
        span_id: span.clone().unwrap(),
        role: BindingRole::Supports,
        attribution: "Source".into(),
        figure_check: None,
        passage: None,
    };
    let mut user_claim = claim(
        "user-claim",
        "A relationship the user wrote",
        "user-a",
        "user-b",
    );
    user_claim.evidence.push(binding(&own.span_id));
    let dependencies = vec![
        EvidenceRevision {
            record_id: own.record_id.clone(),
            revision_digest: own.revision_digest.clone(),
            role: DependencyRole::WorldSource,
        },
        EvidenceRevision {
            record_id: other.record_id.clone(),
            revision_digest: other.revision_digest.clone(),
            role: DependencyRole::WorldSource,
        },
    ];
    let mut claims = vec![user_claim];
    let first = store
        .transact(|write| {
            super::super::world::seal_world_with_actor(
                write.tx,
                SealWorld {
                    loupist_id: "loupist-a".into(),
                    record_id: world.record_id.clone(),
                    expected_revision_id: None,
                    at_ms: AT,
                    nodes: nodes.clone(),
                    claims: claims.clone(),
                    annotations: vec![],
                    dependencies: dependencies.clone(),
                },
                "user",
                None,
                None,
                &[],
            )
        })
        .unwrap();
    nodes.extend([
        node("own-a", "Own A", "Organization", BTreeMap::new()),
        node("own-b", "Own B", "Organization", BTreeMap::new()),
    ]);
    claims.push(claim(
        "owned-no-support",
        "Learned without saved support",
        "own-a",
        "own-b",
    ));
    let mut mixed = claim(
        "mixed",
        "A relationship with independent support",
        "user-a",
        "user-b",
    );
    mixed.evidence = vec![binding(&own.span_id), binding(&other.span_id)];
    claims.push(mixed);
    store
        .transact(|write| {
            super::super::world::seal_world_with_actor(
                write.tx,
                SealWorld {
                    loupist_id: "loupist-a".into(),
                    record_id: world.record_id.clone(),
                    expected_revision_id: Some(first.revision_id.clone()),
                    at_ms: AT + 1,
                    nodes: nodes.clone(),
                    claims: claims.clone(),
                    annotations: vec![],
                    dependencies: dependencies.clone(),
                },
                "loupist",
                None,
                None,
                &[],
            )
        })
        .unwrap();
    let counts = store
        .read(|write| memory_reset::preview(write.tx, "loupist-a"))
        .unwrap();
    assert_eq!(
        (counts.names, counts.relationships, counts.sources),
        (2, 1, 0)
    );
    store
        .transact(|write| memory_reset::reset(write.tx, write.blobs, "loupist-a", &counts, AT + 2))
        .unwrap();
    store
        .read(|write| {
            let head = write
                .owned_record("loupist-a", &world.record_id)?
                .revision_id
                .unwrap();
            let body: WorldSnapshotBody =
                serde_json::from_value(write.get_revision("loupist-a", &head)?.payload)?;
            assert_eq!(body.claims.len(), 2);
            assert_eq!(
                body.claims
                    .iter()
                    .find(|c| c.id == "user-claim")
                    .unwrap()
                    .evidence
                    .len(),
                1
            );
            assert_eq!(
                body.claims
                    .iter()
                    .find(|c| c.id == "mixed")
                    .unwrap()
                    .evidence
                    .len(),
                2
            );
            write.owned_record("loupist-a", &own.record_id)?;
            Ok(())
        })
        .unwrap();
}

fn publish_reset_fixture(
    store: &KnowledgeStore,
    owner: &str,
    world: &str,
    source: &RetainedSource,
    settings: &mut GraphProcessingSettings,
    add_claim: bool,
) -> String {
    use crate::knowledge::{graph_jobs, graph_projection};
    let head = store
        .read(|w| w.owned_record(owner, world))
        .unwrap()
        .revision_id
        .unwrap();
    let rev = store.get_revision(owner, &head).unwrap();
    let mut body: WorldSnapshotBody = serde_json::from_value(rev.payload).unwrap();
    if add_claim {
        let mut extra = claim("unrelated", "A separately filed fact", "a", "b");
        extra.evidence = vec![EvidenceBinding {
            span_id: source.span_id.clone().unwrap(),
            role: BindingRole::ExtractedFrom,
            attribution: "publisher".into(),
            figure_check: None,
            passage: None,
        }];
        body.claims.push(extra);
    }
    let artifact = json!({"format":"loupist.world_graph_snapshot",
        "nodes": body.nodes.iter().map(graph_projection::worker_node).collect::<KnowledgeResult<Vec<_>>>().unwrap(),
        "claims": body.claims.iter().map(graph_projection::worker_claim).collect::<KnowledgeResult<Vec<_>>>().unwrap(),
        "temporal": body.temporal,
    }).to_string();
    let job = store
        .graph_accept_episode(
            settings,
            graph_jobs::AddToWorld {
                loupist_id: owner.into(),
                world_record_id: world.into(),
                world_revision_id: head,
                source_record_id: source.record_id.clone(),
                source_revision_id: source.revision_id.clone(),
                span_id: source.span_id.clone().unwrap(),
                at_ms: AT + 10,
                binding_role: "extracted_from".into(),
            },
        )
        .unwrap();
    let job = store
        .graph_mark_running(settings, &job.job_id, AT + 11)
        .unwrap();
    let published = store
        .transact(|w| {
            graph_jobs::publish_host_extraction(
                w,
                settings,
                &job.job_id,
                job.document.attempt_id.as_deref().unwrap(),
                &artifact,
                &sha256(artifact.as_bytes()),
                AT + 12,
                false,
                &[],
                crate::knowledge::world_episodes::AcceptedReading {
                    inherited_figures: Default::default(),
                    projected_at_ms: AT + 12,
                    claims: add_claim
                        .then(|| "unrelated".to_owned())
                        .into_iter()
                        .collect(),
                },
            )
        })
        .unwrap();
    assert_eq!(published.status, "completed");
    published.document.sealed_revision_id.unwrap()
}

#[test]
fn reset_preview_and_reopen_keep_a_protected_source_outside_the_displayed_bindings() {
    reset_capped_filing(true);
}

#[test]
fn reset_preview_and_reopen_forget_only_an_off_display_source() {
    reset_capped_filing(false);
}

fn reset_capped_filing(only_protected: bool) {
    let (dir, store) = open_store();
    let owner = "loupist-a";
    let world = create(&store, owner, RecordKind::World, "World");
    let mut sources = Vec::new();
    let mut x = claim("x", "Ledger revenue", "a", "b");
    let mut assertions = AssertionSources::default();
    for i in 0..40 {
        let mut req = source_request(owner, format!("Synthetic filing {i}").as_bytes());
        let date = chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap() + chrono::Duration::days(i);
        let time = TimePoint {
            value: Some(date.to_string()),
            precision: TimePrecision::Date,
            approximate: false,
        };
        req.publication_time = Some(time.clone());
        if (i != 4) == only_protected {
            req.origin_chat_id = Some("chat-research".into());
        }
        let source = store.retain_new_source(req).unwrap();
        let span = source.span_id.clone().unwrap();
        assertions.source_ids.insert(source.record_id.clone());
        assertions.add_day(&time);
        if i == 0 {
            assertions.witness = Some(AssertionWitness {
                span: span.clone(),
                publication: Some(time),
            });
        }
        if i == 0 || i >= 9 {
            x.evidence.push(EvidenceBinding {
                span_id: span,
                attribution: "fixture".into(),
                role: BindingRole::Supports,
                figure_check: None,
                passage: None,
            });
        }
        sources.push(source);
    }
    assert_eq!(x.evidence.len(), 32);
    let mut y = x.clone();
    y.id = "y".into();
    let mut y_assertions = assertions.clone();
    y_assertions.source_ids.remove(&sources[4].record_id);
    y_assertions.days.remove(4);
    store
        .transact(|w| {
            settings_table(w);
            super::super::world::seal_world_with_provenance(
                w.tx,
                SealWorld {
                    loupist_id: owner.into(),
                    record_id: world.record_id.clone(),
                    expected_revision_id: None,
                    at_ms: AT,
                    nodes: vec![
                        node("a", "Alpha", "Organization", BTreeMap::new()),
                        node("b", "Beta", "Organization", BTreeMap::new()),
                    ],
                    claims: vec![x, y],
                    annotations: vec![],
                    dependencies: sources
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| *i == 0 || *i >= 9)
                        .map(|(_, s)| s)
                        .map(|s| EvidenceRevision {
                            record_id: s.record_id.clone(),
                            revision_digest: s.revision_digest.clone(),
                            role: DependencyRole::WorldSource,
                        })
                        .collect(),
                },
                "loupist",
                None,
                Some(WorldTemporal {
                    links: vec![],
                    assertions: BTreeMap::from([
                        ("x".into(), assertions),
                        ("y".into(), y_assertions),
                    ]),
                }),
            )?;
            Ok(())
        })
        .unwrap();
    let mut settings = GraphProcessingSettings {
        enrichment_enabled: true,
        helper_provider: Some("fixture".into()),
        helper_model: Some("fixture".into()),
        ..Default::default()
    };
    let published = publish_reset_fixture(
        &store,
        owner,
        &world.record_id,
        &sources[39],
        &mut settings,
        false,
    );
    let dependencies = store.get_revision(owner, &published).unwrap().dependencies;
    assert_eq!(dependencies.len(), 32);
    assert!(!dependencies
        .iter()
        .any(|d| d.record_id == sources[4].record_id));
    let plan = store.read(|w| memory_reset::preview(w.tx, owner)).unwrap();
    assert_eq!(
        (plan.relationships, plan.sources),
        if only_protected { (1, 39) } else { (0, 1) }
    );
    store
        .transact(|w| memory_reset::reset(w.tx, w.blobs, owner, &plan, AT + 1))
        .unwrap();
    drop(store);
    let reopened = KnowledgeStore::open(dir.path().join("knowledge.sqlite")).unwrap();
    let head = reopened
        .read(|w| w.owned_record(owner, &world.record_id))
        .unwrap()
        .revision_id
        .unwrap();
    let view=reopened.query_world(serde_json::from_value(json!({"loupistId":owner,"recordId":world.record_id,"revisionId":head,"asOf":"2026-03-01"})).unwrap()).unwrap();
    let body: WorldSnapshotBody =
        serde_json::from_value(reopened.get_revision(owner, &head).unwrap().payload).unwrap();
    let survivors: Vec<_> = sources
        .iter()
        .enumerate()
        .filter(|(i, _)| (*i == 4) == only_protected)
        .collect();
    assert_eq!(
        body.temporal.assertions["x"].source_ids,
        survivors.iter().map(|(_, s)| s.record_id.clone()).collect()
    );
    assert_eq!(
        body.temporal.assertions["x"]
            .days
            .iter()
            .map(|t| t.value.clone().unwrap())
            .collect::<Vec<_>>(),
        survivors
            .iter()
            .map(
                |(i, _)| (chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap()
                    + chrono::Duration::days(*i as i64))
                .to_string()
            )
            .collect::<Vec<_>>()
    );
    assert_eq!(view.edges.len(), if only_protected { 1 } else { 2 });
    let c = &view.edges.iter().find(|e| e.claim.id == "x").unwrap().claim;
    let expected = if only_protected { 4 } else { 0 };
    let span = sources[expected].span_id.as_ref().unwrap();
    assert!(c.evidence.iter().any(|e| &e.span_id == span));
    let target = reopened
        .read(|w| {
            w.world_source_targets(owner, &world.record_id, &head, std::slice::from_ref(span))
        })
        .unwrap();
    assert_eq!(target[span].record_id, sources[expected].record_id);
    let job = reopened
        .graph_jobs(owner)
        .unwrap()
        .into_iter()
        .find(|j| j.document.episode_kind == "world_recovery")
        .unwrap();
    let completed = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(crate::knowledge::world_extract::drive_job(
            &reopened,
            &mut settings,
            &job.job_id,
            "missing",
            AT + 20,
            &[],
            &crate::knowledge::staged_embed_assets(),
            |_| async { panic!("reindex requested inference") },
        ))
        .unwrap();
    assert_eq!(completed.status, "completed");
    let indexed: bool = reopened.read(|w| Ok(w.tx.query_row("SELECT EXISTS(SELECT 1 FROM world_index_claim_text WHERE world_record_id=?1 AND claim_id='x')", [&world.record_id], |r| r.get(0))?)).unwrap();
    assert!(indexed);
    let unrelated = reopened
        .retain_new_source(source_request(owner, b"An unrelated filing"))
        .unwrap();
    let final_head = publish_reset_fixture(
        &reopened,
        owner,
        &world.record_id,
        &unrelated,
        &mut settings,
        true,
    );
    let final_world: WorldSnapshotBody =
        serde_json::from_value(reopened.get_revision(owner, &final_head).unwrap().payload).unwrap();
    assert!(final_world.claims.iter().any(|c| c.id == "unrelated"));
}
