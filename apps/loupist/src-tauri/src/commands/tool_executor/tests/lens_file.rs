use super::knowledge_seam::{retain_publisher_source, seal_world};
use super::*;
use crate::knowledge::lens_page::{BasisRef, FilingOrigin};
use crate::knowledge::KnowledgeStore;

fn knowledge(state: &AppState) -> KnowledgeStore {
    KnowledgeStore::attach(
        state.store.clone(),
        crate::commands::knowledge::knowledge_blobs(state).unwrap(),
    )
}

fn turn_capture() -> Arc<ToolCapture> {
    Arc::new(ToolCapture {
        principle_user_message_id: Some("user-1".into()),
        bound_chat_id: Some("chat-a".into()),
        ..ToolCapture::default()
    })
}

async fn acknowledged_world_read(executor: &AppToolExecutor, world: &Value) -> (String, String) {
    let read = executor
        .world_read(
            &policy(true, true),
            json!({"scope":"world", "recordId": world["recordId"], "revisionId": world["revisionId"]}),
            "world-read",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("world-read").await;
    let view: Value = serde_json::from_str(read["text"].as_str().unwrap()).unwrap();
    let claim = view["edges"][0]["claim"]["id"].as_str().unwrap().to_owned();
    (read["readRef"].as_str().unwrap().to_owned(), claim)
}

fn subject_fact(basis: Value) -> Value {
    json!({
        "pages": [{
            "page": {"create": {"kind": "subject", "title": "Analytical Engine", "about": [{"name": "Analytical Engine"}]}},
            "ops": [{"op": "put", "key": "facts", "heading": "Facts", "markdown": "Ada described the engine.", "basis": basis},
                {"op": "summary", "text": "The history of the Analytical Engine."}]
        }],
        "rationale": "The source states who described the engine."
    })
}

async fn commit_turn(
    state: &AppState,
    capture: &ToolCapture,
    message_id: &str,
) -> Vec<crate::domain::MemoryUpdateChange> {
    commit_turn_in(state, capture, "chat-a", message_id).await
}

async fn commit_turn_in(
    state: &AppState,
    capture: &ToolCapture,
    chat_id: &str,
    message_id: &str,
) -> Vec<crate::domain::MemoryUpdateChange> {
    let filings = capture.staged_filings.lock().await.clone();
    let sources = capture.staged_sources.lock().await.clone();
    let reads = capture.staged_reads.lock().await.clone();
    let blobs = crate::commands::knowledge::knowledge_blobs(state).unwrap();
    let mut connection = state.store.lock().unwrap();
    let tx = connection.transaction().unwrap();
    let saved = crate::commands::knowledge::persist_saved_turn_sources(
        &tx,
        &blobs,
        "loupist-a",
        chat_id,
        message_id,
        now_ms(),
        &[],
        true,
        &sources,
        &reads,
        None,
    )
    .unwrap();
    let mut changes = saved.changes;
    changes.extend(
        commit_filings(
            &tx,
            &blobs,
            "loupist-a",
            &FilingOrigin::Turn {
                chat_id: chat_id.into(),
                message_id: message_id.into(),
                user_message_id: Some("user-1".into()),
                unattended: capture.unattended_run_id.is_some(),
            },
            now_ms(),
            &filings,
            &saved.retained,
        )
        .unwrap()
        .0,
    );
    tx.commit().unwrap();
    changes
}

fn log_rows(state: &AppState) -> Vec<(String, String, Option<String>)> {
    let connection = state.store.lock().unwrap();
    let mut query = connection
        .prepare("SELECT outcome, origin, message_id FROM knowledge_lens_log ORDER BY rowid")
        .unwrap();
    query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

fn field_of(error: BrokerError) -> String {
    match error {
        BrokerError::InvalidArguments { field, .. } => field,
        other => panic!("expected a field refusal, got {other:?}"),
    }
}

#[tokio::test]
async fn filing_checks_basis_for_creates_and_puts_and_keeps_the_summary() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let mut policy = policy(true, true);
    policy.as_of = Some("2026-04-01".into());
    for kind in ["subject", "idea"] {
        for grounded in [false, true] {
            let capture = turn_capture();
            let executor = executor_for(&state, capture.clone());
            let title = format!("{kind} case {grounded}");
            let summary = "This page tracks operating risks.";
            let missing_summary = json!({
                "pages": [{"page": {"create":{"kind":kind,"title":title}},
                    "ops":[{"op":"put","key":"facts","heading":"Facts","markdown":"A dated report.", "basis":said()}]}],
                "rationale":"Record the operating risks."
            });
            let error = executor
                .stage_lens_file(&policy, missing_summary, "missing")
                .await
                .unwrap_err();
            assert_eq!(field_of(error), "pages[0].ops");
            let cases = [
                ("checks", None, false, true, grounded),
                ("would-break", None, false, true, grounded),
                ("question", Some("open_question"), false, true, grounded),
                ("unsure", Some("check"), false, false, false),
                ("assertion", Some("fact"), false, true, false),
                ("plain", None, false, true, false),
                ("view", Some("view"), true, false, false),
                ("assessed-view", Some("view"), true, true, true),
                ("evidence-for", None, true, false, true),
            ];
            let ops_for = |suffix: &str| {
                cases
                    .iter()
                    .map(|(key, role, cited, uncertain, _)| {
                        let mut basis = if *cited { said() } else { json!({}) };
                        if *uncertain {
                            basis["uncertainty"] = json!("Pending the operator's next report.");
                        }
                        json!({"op":"put", "key":format!("{key}{suffix}"), "heading":"Review",
                        "markdown":"Review the operating risks.", "basis":basis, "role":role})
                    })
                    .collect::<Vec<_>>()
            };
            let mut create_ops = ops_for("");
            if grounded {
                create_ops.push(json!({"op":"put","key":"facts","heading":"Facts",
                    "markdown":"A dated report.", "basis":said()}));
            } else {
                // Without a grounded section in this request, preserve only
                // the variations that don't themselves establish one.
                create_ops.truncate(7);
            }
            create_ops.push(json!({"op":"summary","text":summary}));
            let stage = |page, ops| json!({"pages":[{"page":page,"ops":ops}], "rationale":"Track the operating risks."});
            executor
                .stage_lens_file(
                    &policy,
                    stage(json!({"create":{"kind":kind,"title":title}}), create_ops),
                    "create",
                )
                .await
                .unwrap();
            capture.commit_delivery("create").await;
            let created = commit_turn(&state, &capture, &format!("{kind}-{grounded}-create")).await;
            let verify = |change: &crate::domain::MemoryUpdateChange, skip: usize| {
                for ((key, _, _, _, allowed), outcome) in
                    cases.iter().take(skip).zip(&change.outcomes)
                {
                    assert_eq!(outcome.key.as_deref(), Some(*key), "{kind} {grounded}");
                    assert_eq!(
                        outcome.outcome,
                        if *allowed { "added" } else { "refused_basis" },
                        "{kind} {grounded} {key}"
                    );
                }
            };
            let case_count = if grounded { cases.len() } else { 7 };
            verify(&created[0], case_count);
            let record = &created[0].record_id;
            let capture = turn_capture();
            let executor = executor_for(&state, capture.clone());
            let read_policy = ToolPolicy {
                as_of: None,
                ..policy.clone()
            };
            executor
                .lens_read(&read_policy, json!({"recordId":record}), "read")
                .await
                .unwrap();
            capture.commit_delivery("read").await;
            let mut puts = ops_for("");
            puts.truncate(case_count);
            let exact = knowledge(&state)
                .read(|read| read.read_page("loupist-a", record))
                .unwrap();
            for op in &mut puts {
                if let Some(section) = exact
                    .body
                    .sections()
                    .iter()
                    .find(|section| Some(section.key.as_str()) == op["key"].as_str())
                {
                    op["expected"] = json!(section.digest);
                    op["markdown"] = json!("Review the latest operating risks.");
                }
            }
            let mut future = puts[0].clone();
            future["asOf"] = json!("2026-04-02");
            let error = executor
                .stage_lens_file(
                    &policy,
                    stage(json!({"recordId":record}), vec![future]),
                    "future",
                )
                .await
                .unwrap_err();
            assert_eq!(field_of(error), "pages[0].ops[0].asOf");
            executor
                .stage_lens_file(&policy, stage(json!({"recordId":record}), puts), "put")
                .await
                .unwrap();
            capture.commit_delivery("put").await;
            let updated = commit_turn(&state, &capture, &format!("{kind}-{grounded}-put")).await;
            for ((key, _, _, _, allowed), outcome) in
                cases.iter().take(case_count).zip(&updated[0].outcomes)
            {
                assert_eq!(outcome.key.as_deref(), Some(*key));
                assert_eq!(
                    outcome.outcome,
                    if *allowed {
                        "replaced"
                    } else {
                        "refused_basis"
                    }
                );
            }
            let page = knowledge(&state)
                .read(|read| read.read_page("loupist-a", record))
                .unwrap();
            assert_eq!(page.body.to_body().summary(), summary);
            if grounded {
                let check = page
                    .body
                    .sections()
                    .iter()
                    .find(|section| section.key.as_str() == "checks")
                    .unwrap();
                assert_eq!(
                    check.role,
                    Some(crate::knowledge::lens_page::SectionRole::Check)
                );
                assert_eq!(check.as_of.as_deref(), Some("2026-04-01"));
            }
        }
    }
}

#[tokio::test]
async fn a_world_fact_files_a_section_with_a_claim_basis_and_a_log_row_at_commit() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let source = retain_publisher_source(&state, b"Ada described the engine.");
    let world = seal_world(&state, &source, &["Ada described the engine"]);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let world = json!({"recordId": world.record_id, "revisionId": world.revision_id});
    let (read_ref, claim_id) = acknowledged_world_read(&executor, &world).await;
    let staged = executor
        .stage_lens_file(
            &policy(true, true),
            subject_fact(json!({"refs": [{"world": read_ref, "claimId": claim_id}]})),
            "file",
        )
        .await
        .unwrap();
    assert_eq!(staged["status"], "staged");
    assert_eq!(staged["durable"], false);
    assert_eq!(staged["pages"][0]["title"], "Analytical Engine");
    assert_eq!(staged["pages"][0]["kind"], "subject");
    assert!(capture.staged_filings.lock().await.is_empty());
    executor.capture.commit_delivery("file").await;
    assert_eq!(capture.staged_filings.lock().await.len(), 1);
    assert!(
        log_rows(&state).is_empty(),
        "nothing lands before the reply commits"
    );

    let changes = commit_turn(&state, &capture, "assistant-1").await;
    assert_eq!(changes.len(), 1);
    let change = &changes[0];
    assert_eq!(
        (change.kind.as_str(), change.operation.as_str()),
        ("Lens", "create")
    );
    assert_eq!(change.title, "Analytical Engine");
    assert_eq!(change.outcomes.len(), 2);
    assert_eq!(change.outcomes[0].outcome, "added");
    assert_eq!(change.outcomes[0].key.as_deref(), Some("facts"));
    assert!(!change.outcomes[0].op_id.is_empty());
    let page = knowledge(&state)
        .read(|read| read.read_page("loupist-a", &change.record_id))
        .unwrap();
    assert_eq!(
        page.body.sections()[0].basis.refs,
        vec![BasisRef::Claim { claim_id }]
    );
    assert_eq!(
        log_rows(&state),
        vec![
            ("added".into(), "turn".into(), Some("assistant-1".into())),
            (
                "summarized".into(),
                "turn".into(),
                Some("assistant-1".into())
            ),
        ]
    );
    let learned =
        crate::chat::handoff::learned_digest(&state, "loupist-a", &["assistant-1".into()])
            .unwrap()
            .unwrap();
    assert_eq!(learned.message_id, "assistant-1");
    assert_eq!(learned.pages[0].record_id, change.record_id);
    assert!(learned.pages[0].created);
}

/// A fact from material the user pasted rests on the user-provided Source
/// saved in the same reply, not only on the user's word.
#[tokio::test]
async fn a_pasted_original_backs_a_subject_fact_through_its_saved_source() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let body = "Ada described the engine in her 1843 notes.";
    let expected = state.store.get_chat("chat-a").unwrap().unwrap();
    let mut pasted = expected.clone();
    pasted.messages.push(chat_message(
        "user-1",
        ChatRole::User,
        &format!("Keep this excerpt as a source and file it: {body}"),
    ));
    state.store.replace_chat(&expected, &pasted).unwrap();
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let policy = policy(true, true);
    let captured = executor
        .execute_for_delivery(
            &policy,
            ToolMethod::PastedCapture,
            json!({"text": body}),
            "paste",
        )
        .await
        .unwrap();
    executor.commit_delivery(&policy, "paste").await.unwrap();
    let saved = executor
        .stage_source_save(
            &policy,
            json!({"result_ref": captured["result_ref"], "title": "Ada notes", "coverage": "included_excerpt"}),
            "source-save",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("source-save").await;
    executor
        .stage_lens_file(
            &policy,
            subject_fact(json!({"refs": [{"source": saved["saveRef"]}]})),
            "file",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("file").await;
    let changes = commit_turn(&state, &capture, "assistant-1").await;
    let source = changes
        .iter()
        .find(|change| change.kind == "Source")
        .unwrap();
    assert!(source.user_provided);
    let retained = source.knowledge.clone().unwrap();
    let lens = changes.iter().find(|change| change.kind == "Lens").unwrap();
    let page = knowledge(&state)
        .read(|read| read.read_page("loupist-a", &lens.record_id))
        .unwrap();
    assert!(matches!(
        page.body.sections()[0].basis.refs.as_slice(),
        [BasisRef::Span { record_id, span_id, .. }]
            if *record_id == retained.record_id && Some(span_id) == retained.span_id.as_ref()
    ));
}

#[tokio::test]
async fn a_turn_stopped_before_completion_files_nothing() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let source = retain_publisher_source(&state, b"Ada described the engine.");
    let world = seal_world(&state, &source, &["Ada described the engine"]);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let world = json!({"recordId": world.record_id, "revisionId": world.revision_id});
    let (read_ref, claim_id) = acknowledged_world_read(&executor, &world).await;
    executor
        .stage_lens_file(
            &policy(true, true),
            subject_fact(json!({"refs": [{"world": read_ref, "claimId": claim_id}]})),
            "file",
        )
        .await
        .unwrap();
    executor.capture.discard_delivery("file").await;
    assert!(capture.staged_filings.lock().await.is_empty());
    assert!(log_rows(&state).is_empty());
    let pages = knowledge(&state)
        .read(|read| read.lens_index("loupist-a"))
        .unwrap();
    assert!(pages.iter().all(|page| page.title != "Analytical Engine"));
}

#[tokio::test]
async fn unknown_or_foreign_handles_refuse_by_field_without_echoing_them() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let source = retain_publisher_source(&state, b"Ada described the engine.");
    let world = seal_world(&state, &source, &["Ada described the engine"]);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let world = json!({"recordId": world.record_id, "revisionId": world.revision_id});
    let (read_ref, claim_id) = acknowledged_world_read(&executor, &world).await;
    let policy = policy(true, true);
    let refusal = |basis: Value| {
        let executor = &executor;
        let policy = &policy;
        async move {
            let error = executor
                .stage_lens_file(policy, subject_fact(basis), "file")
                .await
                .unwrap_err();
            let text = error.to_string();
            assert!(!text.contains("rdg_forged_model_text"), "{text}");
            field_of(error)
        }
    };
    assert_eq!(
        refusal(json!({"refs": [{"world": "rdg_forged_model_text", "claimId": claim_id}]})).await,
        "pages[0].ops[0].basis.refs[0].world"
    );
    assert_eq!(
        refusal(json!({"refs": [{"world": read_ref, "claimId": "claim-999"}]})).await,
        "pages[0].ops[0].basis.refs[0].claimId"
    );
    assert_eq!(
        refusal(json!({"refs": [{"source": "rdg_forged_model_text"}]})).await,
        "pages[0].ops[0].basis.refs[0].source"
    );
    assert_eq!(
        refusal(json!({"refs": [{"lens": "rdg_forged_model_text"}]})).await,
        "pages[0].ops[0].basis.refs[0].lens"
    );
    assert_eq!(
        refusal(json!({"refs": [{"source": read_ref}]})).await,
        "pages[0].ops[0].basis.refs[0].source"
    );
    assert!(capture.staged_filings.lock().await.is_empty());
}

#[tokio::test]
async fn lens_file_requires_an_acknowledged_exact_read_and_saved_sources() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let policy = policy(true, true);
    let lens = crate::commands::knowledge::file_test_perspective(&state, "loupist-a", "Base");
    let revise = |expected: Option<&str>, basis: Value| {
        json!({
            "pages": [{
                "page": {"recordId": lens},
                "ops": [{"op": "put", "key": "beliefs", "heading": "Beliefs", "markdown": "Base, with liquidity first.",
                    "basis": basis, "expected": expected}]
            }],
            "rationale": "Refined the standing view."
        })
    };
    let unread = executor
        .stage_lens_file(&policy, revise(None, json!({})), "unread")
        .await
        .unwrap_err();
    assert_eq!(field_of(unread), "pages[0].page.recordId");
    let read = executor
        .lens_read(&policy, json!({"recordId": lens}), "lens-read")
        .await
        .unwrap();
    let delivered: Value = serde_json::from_str(read["text"].as_str().unwrap()).unwrap();
    let digest = delivered["body"]["sections"][0]["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(executor
        .stage_lens_file(&policy, revise(Some(&digest), json!({})), "unacknowledged")
        .await
        .is_err());
    executor.capture.commit_delivery("lens-read").await;
    let acknowledged = std::mem::take(&mut *capture.staged_reads.lock().await);
    *capture.context_reads.lock().await = acknowledged.clone();
    let context_only = executor
        .stage_lens_file(&policy, revise(Some(&digest), json!({})), "context-only")
        .await
        .unwrap_err();
    assert!(
        context_only.to_string().contains("lens_read"),
        "{context_only}"
    );
    *capture.staged_reads.lock().await = acknowledged;
    capture.context_reads.lock().await.clear();

    let result_ref = captured_file(&executor, "source.txt", "Exact acquired source").await;
    for unsaved in ["spn_forged_owned_id", result_ref.as_str()] {
        let error = executor
            .stage_lens_file(
                &policy,
                revise(Some(&digest), json!({"refs": [{"source": unsaved}]})),
                "unsaved-source",
            )
            .await
            .unwrap_err();
        assert!(!error.to_string().contains("spn_forged_owned_id"));
        assert_eq!(field_of(error), "pages[0].ops[0].basis.refs[0].source");
    }
    let saved = executor
        .stage_source_save(
            &policy,
            json!({"result_ref": result_ref, "title": "Source", "coverage": "included_full"}),
            "source-save",
        )
        .await
        .unwrap();
    let save_ref = saved["saveRef"].as_str().unwrap().to_owned();
    assert!(executor
        .stage_lens_file(
            &policy,
            revise(Some(&digest), json!({"refs": [{"source": save_ref}]})),
            "source-unacknowledged"
        )
        .await
        .is_err());
    executor.capture.commit_delivery("source-save").await;
    executor
        .stage_lens_file(
            &policy,
            revise(Some(&digest), json!({"refs": [{"source": save_ref}]})),
            "valid",
        )
        .await
        .unwrap();
    assert!(capture.staged_filings.lock().await.is_empty());
    executor.capture.commit_delivery("valid").await;
    assert_eq!(capture.staged_filings.lock().await.len(), 1);

    let changes = commit_turn(&state, &capture, "assistant-2").await;
    let change = changes
        .iter()
        .find(|change| change.kind == "Lens")
        .expect("the revised page is reported");
    assert_eq!(change.operation, "revise");
    assert_eq!(change.outcomes[0].outcome, "replaced");
    let page = knowledge(&state)
        .read(|read| read.read_page("loupist-a", &lens))
        .unwrap();
    let retained = changes
        .iter()
        .find(|change| change.kind == "Source")
        .and_then(|change| change.knowledge.clone())
        .expect("the Source was retained in the same commit");
    assert_eq!(
        page.body.sections()[0].basis.refs,
        vec![BasisRef::Span {
            record_id: retained.record_id,
            revision_digest: page.body.sections()[0]
                .basis
                .refs
                .first()
                .and_then(|reference| match reference {
                    BasisRef::Span {
                        revision_digest, ..
                    } => Some(revision_digest.clone()),
                    _ => None,
                })
                .unwrap(),
            span_id: retained.span_id.unwrap(),
        }]
    );
    assert_eq!(
        page.body.sections()[0].markdown,
        "Base, with liquidity first."
    );
}

#[tokio::test]
async fn a_create_whose_title_exists_merges_into_that_page() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let existing = knowledge(&state)
        .file_method(
            "loupist-a",
            "Hanbit diluted-share rule",
            "Divide by fully diluted shares.",
            &crate::knowledge::test_support::turn_origin("chat-0", "assistant-0"),
            1,
        )
        .unwrap();
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    executor
        .stage_lens_file(
            &policy(true, true),
            json!({
                "pages": [{
                    "page": {"create": {"kind": "method", "title": "hanbit diluted-share RULE"}},
                    "ops": [{"op": "put", "basis": {"refs": [{"said": true}]}, "key": "use-when", "heading": "Use when", "markdown": "Valuing fictional Hanbit companies."}]
                }],
                "rationale": "The user named when the rule applies."
            }),
            "file",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("file").await;
    let changes = commit_turn(&state, &capture, "assistant-3").await;
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].record_id, existing.record_id);
    assert_eq!(changes[0].operation, "revise");
    let pages = knowledge(&state)
        .read(|read| read.lens_index("loupist-a"))
        .unwrap();
    assert_eq!(
        pages
            .iter()
            .filter(|page| page.title == "Hanbit diluted-share rule")
            .count(),
        1
    );
    let page = knowledge(&state)
        .read(|read| read.read_page("loupist-a", &existing.record_id))
        .unwrap();
    let keys: Vec<&str> = page
        .body
        .sections()
        .iter()
        .map(|section| section.key.as_str())
        .collect();
    assert_eq!(keys, vec!["steps", "use-when"]);
}

#[tokio::test]
async fn an_unattended_run_refuses_said_and_admits_lens_file() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let capture = Arc::new(ToolCapture {
        principle_user_message_id: Some("user-1".into()),
        unattended_run_id: Some("run-1".into()),
        ..ToolCapture::default()
    });
    let executor = executor_for(&state, capture.clone());
    let error = executor
        .stage_lens_file(
            &policy(true, true),
            subject_fact(json!({"refs": [{"said": true}]})),
            "file",
        )
        .await
        .unwrap_err();
    assert_eq!(field_of(error), "pages[0].ops[0].basis.refs[0].said");
    assert!(crate::briefings::policy::allowed_name("lens_file"));
    assert!(crate::briefings::policy::allowed_method(
        ToolMethod::LensFile
    ));
    let interactive = executor_for(&state, turn_capture());
    let staged = interactive
        .stage_lens_file(
            &policy(true, true),
            subject_fact(json!({"refs": [{"said": true}]})),
            "file",
        )
        .await
        .unwrap();
    assert_eq!(staged["status"], "staged");
}

#[tokio::test]
async fn credential_like_text_is_refused_as_sensitive_memory() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let secret = json!({
        "pages": [{
            "page": {"create": {"kind": "method", "title": "Broker login"}},
            "ops": [{"op": "put", "key": "steps", "heading": "Steps", "markdown": "api_key=sk-live-abcdefghijklmnopqrstuvwx"}]
        }],
        "rationale": "Kept the key."
    });
    let error = executor
        .execute(&policy(true, true), ToolMethod::LensFile, secret)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("credential"), "{error}");
    let refusals = capture.tool_refusals.lock().unwrap().clone();
    assert_eq!(refusals.len(), 1);
    assert_eq!(refusals[0].tool_name, "lens_file");
    assert_eq!(
        refusals[0].reason,
        crate::domain::ChatToolRefusalReason::SensitiveMemory
    );
    assert!(capture.staged_filings.lock().await.is_empty());
}

#[tokio::test]
async fn a_handoff_card_and_a_scheduled_delivery_carry_what_the_run_learned() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    executor
        .stage_lens_file(
            &policy(true, true),
            json!({
                "pages": [{
                    "page": {"create": {"kind": "method", "title": "Covenant headroom check"}},
                    "ops": [{"op": "put", "basis": {"refs": [{"said": true}]}, "key": "steps", "heading": "Steps", "markdown": "Compare cash to the covenant floor."},
                        {"op": "summary", "text": "Check covenant headroom.", "said": true}]
                }],
                "rationale": "A reusable check from this session."
            }),
            "file",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("file").await;
    let changes = commit_turn(&state, &capture, "final-1").await;
    let record_id = changes[0].record_id.clone();

    let handoff: crate::chat::handoff::Handoff = serde_json::from_value(json!({
        "id": "handoff-1",
        "loupist_id": "loupist-a",
        "request_key": "covenants",
        "chat_id": "chat-session",
        "title": "Covenant headroom",
        "prompt": "Check covenant headroom.",
        "run": {
            "model_profile_id": "fixture",
            "thinking_level": "medium",
            "run_options": {},
            "use_memory": true,
            "update_memory": true
        },
        "status": "done",
        "run_id": "run-1",
        "message_id": "final-1",
        "created_at_ms": 1,
        "finished_at_ms": 2
    }))
    .unwrap();
    let card = crate::chat::handoff::message(&state, &handoff, None)
        .unwrap()
        .handoff
        .unwrap();
    let learned = card.learned.clone().expect("the card carries learned");
    assert_eq!(learned.message_id, "final-1");
    let wire = json!({"messageId": "final-1", "pages": [{"recordId": record_id,
        "title": "Covenant headroom check", "kind": "method", "created": true,
        "outcomes": [{"opId": learned.pages[0].outcomes[0].op_id, "outcome": "added", "key": "steps"},
            {"opId": learned.pages[0].outcomes[1].op_id, "outcome": "summarized"}]}]});
    assert_eq!(serde_json::to_value(&card).unwrap()["learned"], wire);

    let run = crate::scheduled_tasks::types::Run {
        usage: None,
        budget: None,
        failure_streak: None,
        first_run: false,
        discarded_memory_items: None,
        memory_save_skip: None,
        briefing_context: None,
        kind: crate::scheduled_tasks::types::TaskKind::Briefing,
        read_at_ms: None,
        summary: "Covenants hold.".into(),
        quiet: false,
        message_id: Some("final-1".into()),
        skipped_tools: Vec::new(),
        id: "scheduled-run-1".into(),
        task_id: "task-1".into(),
        loupist_id: "loupist-a".into(),
        task_revision: 1,
        task_title: "Morning briefing".into(),
        thread_id: Some("chat-run".into()),
        run_id: "run-1".into(),
        scheduled_for_ms: 1,
        started_at_ms: 1,
        finished_at_ms: Some(2),
        status: crate::scheduled_tasks::types::RunStatus::Succeeded,
        error: None,
        trigger: None,
        undo: None,
        provider: None,
    };
    let post = crate::chat::home::delivery_message(&state, &run).unwrap();
    let delivery = post.delivery.unwrap();
    assert_eq!(
        delivery.learned.as_ref().unwrap().pages[0].record_id,
        record_id
    );
    assert_eq!(serde_json::to_value(&delivery).unwrap()["learned"], wire);
    let nothing = crate::chat::handoff::learned_digest(&state, "loupist-a", &["final-9".into()]);
    assert!(nothing.unwrap().is_none());
    assert!(
        crate::chat::handoff::learned_digest(&state, "loupist-gone", &["final-1".into()]).is_err(),
        "a failed read is not 'nothing filed'"
    );
    let mut handoff = handoff;
    handoff.loupist_id = "loupist-gone".into();
    let unreadable = crate::chat::handoff::message(&state, &handoff, None).unwrap();
    assert!(unreadable.handoff.unwrap().learned.is_none());
}

fn said() -> Value {
    json!({"refs": [{"said": true}]})
}

#[tokio::test]
async fn text_the_commit_would_refuse_is_refused_at_staging_by_its_field() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let source = retain_publisher_source(&state, b"Ada described the engine.");
    seal_world(&state, &source, &["Ada described the engine"]);
    let subject = |about: Value, ops: Value| json!({"page": {"create": {"kind": "subject", "title": "Hanbit Battery", "about": about}}, "ops": ops});
    let method = |markdown: &str| {
        json!({"page": {"create": {"kind": "method", "title": "Graph check"}},
            "ops": [{"op": "put", "key": "steps", "heading": "Steps", "markdown": markdown}]})
    };
    let cases = [
        (
            subject(
                json!([]),
                json!([{"op": "put", "key": "facts", "heading": "Facts",
                    "markdown": "Supplies [Northgate](world:northgate-motors).", "basis": said()}]),
            ),
            "pages[0].ops[0].markdown",
        ),
        (
            subject(
                json!([{"nodeId": "hanbit-battery"}]),
                json!([{"op": "put", "key": "facts", "heading": "Facts",
                    "markdown": "Makes LFP cathode.", "basis": said()}]),
            ),
            "pages[0].page.create.about[0].nodeId",
        ),
        (
            subject(
                json!([]),
                json!([{"op": "put", "key": "facts", "heading": "Facts", "markdown": "Makes cathode.", "basis": said()},
                    {"op": "summary", "text": "Partner of [Northgate](world:northgate-motors)."}]),
            ),
            "pages[0].ops[1].text",
        ),
        (
            method("Open world://ada first."),
            "pages[0].ops[0].markdown",
        ),
        (
            method("Start at [Ada](world:ada)."),
            "pages[0].ops[0].markdown",
        ),
        (
            method("Start at [Ada][a].\n\n[a]: world:ada"),
            "pages[0].ops[0].markdown",
        ),
    ];
    for (page, field) in cases {
        let capture = turn_capture();
        let executor = executor_for(&state, capture.clone());
        let refused = executor
            .execute(
                &policy(true, true),
                ToolMethod::LensFile,
                json!({"pages": [page], "rationale": "What the user said."}),
            )
            .await
            .unwrap_err();
        assert_eq!(field_of(refused), field);
        assert!(capture.staged_filings.lock().await.is_empty());
    }
    // A link to a node the World holds stages on a subject page.
    let capture = turn_capture();
    executor_for(&state, capture.clone())
        .execute(
            &policy(true, true),
            ToolMethod::LensFile,
            json!({"pages": [subject(json!([{"nodeId": "ada"}]), json!([{"op": "put", "key": "facts",
                "heading": "Facts", "markdown": "Read by [Ada](world:ada).", "basis": said()},
                {"op": "summary", "text": "The user's account of Ada."}]))],
                "rationale": "What the user said."}),
        )
        .await
        .unwrap();
    assert_eq!(capture.staged_filings.lock().await.len(), 1);
}

#[tokio::test]
async fn an_op_the_policy_refuses_at_commit_is_logged_and_the_reply_still_commits() {
    use crate::knowledge::{GraphNode, SealWorld};
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let source = retain_publisher_source(&state, b"Ada described the engine.");
    let world = seal_world(&state, &source, &["Ada described the engine"]);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    executor
        .stage_lens_file(
            &policy(true, true),
            json!({"pages": [{"page": {"create": {"kind": "subject", "title": "Analytical Engine"}},
                "ops": [{"op": "put", "key": "facts", "heading": "Facts",
                        "markdown": "Ada described [the engine](world:engine).", "basis": said()},
                    {"op": "put", "key": "overview", "heading": "Overview",
                        "markdown": "A mechanical computer.", "basis": said()},
                    {"op": "summary", "text": "The history of the Analytical Engine."}]}],
                "rationale": "What the user said."}),
            "file",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("file").await;
    // The World drops the engine before the reply commits.
    knowledge(&state)
        .transact(|write| {
            write.seal_world(SealWorld {
                loupist_id: "loupist-a".into(),
                record_id: world.record_id.clone(),
                expected_revision_id: Some(world.revision_id.clone()),
                at_ms: 1_700_000_000_001,
                nodes: vec![GraphNode {
                    id: "ada".into(),
                    name: "ada".into(),
                    aliases: Vec::new(),
                    description: "The ada.".into(),
                    kind: "Person".into(),
                    source_role: "source".into(),
                    properties: Default::default(),
                }],
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
        })
        .unwrap();
    let changes = commit_turn(&state, &capture, "assistant-1").await;
    assert_eq!(changes.len(), 1);
    let outcomes: Vec<(&str, Option<&str>)> = changes[0]
        .outcomes
        .iter()
        .map(|outcome| (outcome.outcome.as_str(), outcome.key.as_deref()))
        .collect();
    assert_eq!(
        outcomes,
        [
            ("refused_text", None),
            ("added", Some("overview")),
            ("summarized", None)
        ]
    );
    assert_eq!(
        log_rows(&state)
            .iter()
            .map(|(outcome, ..)| outcome.as_str())
            .collect::<Vec<_>>(),
        ["refused_text", "added", "summarized"]
    );
}

#[tokio::test]
async fn a_page_archived_or_removed_before_the_reply_commits_is_logged_refused_and_the_rest_files()
{
    use crate::knowledge::lens_page::{Basis, LensOp, PageDelta, PageKind, PageTarget, SectionKey};
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let method = |title: &str| PageDelta {
        target: PageTarget::Create {
            kind: PageKind::Method,
            title: title.into(),
            anchors: Vec::new(),
        },
        ops: vec![LensOp::Put {
            key: SectionKey::new("steps").unwrap(),
            heading: "Steps".into(),
            markdown: "Read the filing.".into(),
            basis: Basis::default(),
            expected: None,
        }],
    };
    let pages: Vec<String> = knowledge(&state)
        .transact(|write| {
            write.file(
                "loupist-a",
                &crate::knowledge::test_support::turn_origin("chat-a", "assistant-0"),
                vec![method("Archived check"), method("Removed check")],
                1_000,
            )
        })
        .unwrap()
        .into_iter()
        .map(|page| page.record_id)
        .collect();
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let policy = policy(true, true);
    for (index, record_id) in pages.iter().enumerate() {
        let delivery = format!("read-{index}");
        executor
            .lens_read(&policy, json!({"recordId": record_id}), &delivery)
            .await
            .unwrap();
        executor.capture.commit_delivery(&delivery).await;
    }
    let revise = |record_id: &str| {
        let digest = knowledge(&state)
            .read(|w| w.read_page("loupist-a", record_id))
            .unwrap()
            .revision_digest;
        json!({"page": {"recordId": record_id}, "ops": [{"op": "summary", "text": "Checked again.", "said": true,"expected": digest}]})
    };
    executor
        .stage_lens_file(
            &policy,
            json!({"pages": [revise(&pages[0]), revise(&pages[1]),
                {"page": {"create": {"kind": "method", "title": "Fresh check"}},
                    "ops": [{"op": "put", "basis": {"refs": [{"said": true}]}, "key": "steps", "heading": "Steps", "markdown": "Start here."},
                        {"op": "summary", "text": "A fresh check.", "said": true}]}],
                "rationale": "Revised two checks and wrote a third."}),
            "file",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("file").await;
    knowledge(&state)
        .transact(|write| {
            write.set_lens_archived("loupist-a", &pages[0], true, "Hide.", 1_001, "user")
        })
        .unwrap();
    {
        let mut connection = state.store.lock().unwrap();
        let tx = connection.transaction().unwrap();
        let mut controls = crate::knowledge::memory_controls::load(&tx, "loupist-a").unwrap();
        controls.removed.insert(pages[1].clone());
        crate::knowledge::memory_controls::save(&tx, "loupist-a", &controls).unwrap();
        tx.commit().unwrap();
    }
    let changes = commit_turn(&state, &capture, "assistant-1").await;
    let outcomes: Vec<(&str, Vec<&str>)> = changes
        .iter()
        .map(|change| {
            (
                change.title.as_str(),
                change
                    .outcomes
                    .iter()
                    .map(|outcome| outcome.outcome.as_str())
                    .collect(),
            )
        })
        .collect();
    assert_eq!(
        outcomes,
        [
            ("Archived check", vec!["refused_inactive"]),
            ("Removed check", vec!["refused_inactive"]),
            ("Fresh check", vec!["added", "summarized"]),
        ]
    );
    assert!(
        knowledge(&state)
            .transact(|write| write.forget_section("loupist-a", &pages[0], "steps", 1_002))
            .is_err(),
        "the user restores an archived page before editing it"
    );
}

fn method_pages(prefix: &str, pages: usize, ops: usize) -> Value {
    let pages: Vec<Value> = (0..pages)
        .map(|page| {
            json!({
                "page": {"create": {"kind": "method", "title": format!("{prefix} method {page}")}},
                "ops": std::iter::once(json!({"op": "summary", "text": "A check.", "said": true})).chain((1..ops).map(|op| json!({
                    "op": "put", "basis": {"refs": [{"said": true}]}, "key": format!("s{op}"), "heading": format!("Step {op}"),
                    "markdown": format!("Check {op}.")
                }))).collect::<Vec<_>>()
            })
        })
        .collect();
    json!({"pages": pages, "rationale": "Budget check."})
}

#[tokio::test]
async fn parallel_lens_file_calls_share_one_turn_budget() {
    use crate::commands::tool_executor::lens_file::{MAX_TURN_OPS, MAX_TURN_PAGES};

    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let policy = policy(true, true);
    const OPS_PER_PAGE: usize = 8;
    // Exhaust the page budget and the operation budget in separate turns.
    for (pages, ops) in [
        (MAX_TURN_PAGES, 1),
        (MAX_TURN_OPS / OPS_PER_PAGE, OPS_PER_PAGE),
    ] {
        let capture = turn_capture();
        let executor = executor_for(&state, capture.clone());
        let first = executor.execute_for_delivery(
            &policy,
            ToolMethod::LensFile,
            method_pages("a", pages, ops),
            "p1",
        );
        let second = executor.execute_for_delivery(
            &policy,
            ToolMethod::LensFile,
            method_pages("b", 1, ops),
            "p2",
        );
        let (first, second) = tokio::join!(first, second);
        let refused = match (first, second) {
            (Ok(_), Err(refused)) | (Err(refused), Ok(_)) => refused,
            (first, second) => panic!("exactly one call fits: {first:?} {second:?}"),
        };
        assert_eq!(field_of(refused), "pages");
        // A call that was never delivered gives its share back.
        capture.discard_delivery("p1").await;
        capture.discard_delivery("p2").await;
        executor
            .execute_for_delivery(
                &policy,
                ToolMethod::LensFile,
                method_pages("c", pages, ops),
                "p3",
            )
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn a_create_landing_on_a_page_the_turn_did_not_read_only_adds_sections() {
    use crate::knowledge::lens_page::{
        Basis, BasisRef, LensOp, PageDelta, PageKind, PageTarget, SectionKey,
    };
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    crate::commands::knowledge::file_test_perspective(&state, "loupist-a", "Liquidity first.");
    let idea = knowledge(&state)
        .transact(|write| {
            write.file(
                "loupist-a",
                &crate::knowledge::test_support::turn_origin("chat-a", "assistant-0"),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Idea,
                        title: "Hanbit pricing power".into(),
                        anchors: Vec::new(),
                    },
                    ops: vec![
                        LensOp::Put {
                            key: SectionKey::new("claim").unwrap(),
                            heading: "Claim".into(),
                            markdown: "Hanbit can raise LFP prices.".into(),
                            basis: Basis {
                                refs: vec![BasisRef::UserSaid {
                                    message_id: "user-0".into(),
                                }],
                                uncertainty: None,
                            },
                            expected: None,
                        },
                        LensOp::Summary {
                            text: "The user's idea: Hanbit can raise prices.".into(),
                        },
                    ],
                }],
                1_000,
            )
        })
        .unwrap()[0]
        .record_id
        .clone();
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let policy = policy(true, true);
    let call = |page: Value| json!({"pages": [page], "rationale": "Rewrote what the turn found."});
    for page in [
        json!({"page": {"create": {"kind": "perspective", "title": "Anything at all"}},
            "ops": [{"op": "summary", "text": "Momentum over liquidity."}]}),
        json!({"page": {"create": {"kind": "idea", "title": "hanbit PRICING power"}},
            "ops": [{"op": "put", "key": "checks", "heading": "Checks", "markdown": "Watch prices.", "basis": said()},
                {"op": "idea_status", "status": "refuted", "why": "No basis."}]}),
    ] {
        let refused = executor
            .stage_lens_file(&policy, call(page), "unread")
            .await
            .unwrap_err();
        assert!(refused.to_string().contains("lens_read"), "{refused}");
        assert!(field_of(refused).ends_with(".op"));
    }
    assert!(capture.staged_filings.lock().await.is_empty());
    // After an exact read the same create revises the page.
    let read = executor
        .lens_read(&policy, json!({"recordId": idea}), "read")
        .await
        .unwrap();
    executor.capture.commit_delivery("read").await;
    let delivered: Value = serde_json::from_str(read["text"].as_str().unwrap()).unwrap();
    executor
        .stage_lens_file(
            &policy,
            call(
                json!({"page": {"create": {"kind": "idea", "title": "hanbit PRICING power"}},
                "ops": [{"op": "summary", "text": "Refuted by the 2026 contract.", "expected":delivered["revisionDigest"]}]}),
            ),
            "read-then-file",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("read-then-file").await;
    let changes = commit_turn(&state, &capture, "assistant-1").await;
    assert_eq!(changes[0].record_id, idea);
    assert_eq!(changes[0].outcomes[0].outcome, "summarized");
}

#[tokio::test]
async fn control_characters_are_refused_before_staging() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let call = |title: &str, heading: &str, markdown: &str, summary: &str, rationale: &str| {
        json!({"pages": [{"page": {"create": {"kind": "method", "title": title}},
            "ops": [{"op": "put", "key": "steps", "heading": heading, "markdown": markdown},
                {"op": "summary", "text": summary}]}],
            "rationale": rationale})
    };
    let clean = [
        "Hanbit rule",
        "Steps",
        "Divide by shares.",
        "Summary",
        "Why.",
    ];
    for field in 0..clean.len() {
        let mut texts = clean;
        texts[field] = "Hidden\u{1b}[8m text\u{8}";
        let capture = turn_capture();
        let refused = executor_for(&state, capture.clone())
            .execute(
                &policy(true, true),
                ToolMethod::LensFile,
                call(texts[0], texts[1], texts[2], texts[3], texts[4]),
            )
            .await;
        assert!(refused.is_err(), "{field}");
        assert!(capture.staged_filings.lock().await.is_empty());
    }
}

#[tokio::test]
async fn research_filed_in_two_chats_from_two_saved_sources_queues_one_method_review() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let settings = crate::knowledge::GraphProcessingSettings {
        enrichment_enabled: true,
        helper_provider: Some("fixture".into()),
        helper_model: Some("fixture".into()),
        ..Default::default()
    };
    crate::knowledge::store_settings(&state.store.lock().unwrap(), "loupist-a", &settings).unwrap();
    let reviews = || -> Vec<String> {
        let connection = state.store.lock().unwrap();
        let mut query = connection
            .prepare("SELECT status FROM knowledge_learning_reviews")
            .unwrap();
        query
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    for (chat, company) in [("chat-a", "Hanbit Motors"), ("chat-b", "Daeil Steel")] {
        let capture = Arc::new(ToolCapture {
            principle_user_message_id: Some(format!("user-{chat}")),
            bound_chat_id: Some(chat.into()),
            ..ToolCapture::default()
        });
        let executor = executor_for(&state, capture.clone());
        let policy = policy(true, true);
        let result_ref = captured_file(
            &executor,
            &format!("{chat}.txt"),
            &format!("{company} margins fell during its capacity ramp."),
        )
        .await;
        let saved = executor
            .stage_source_save(
                &policy,
                json!({"result_ref": result_ref, "title": format!("{company} filing"), "coverage": "included_full"}),
                "source-save",
            )
            .await
            .unwrap();
        executor.capture.commit_delivery("source-save").await;
        executor
            .stage_lens_file(
                &policy,
                json!({
                    "pages": [{
                        "page": {"create": {"kind": "subject", "title": company, "about": [{"name": company}]}},
                        "ops": [{"op": "put", "key": "ramp", "heading": "Capacity ramp",
                            "markdown": "Margins fell while the new line ramped.",
                            "basis": {"refs": [{"source": saved["saveRef"]}]}},
                            {"op": "summary", "text": "Margin pressure during the capacity ramp."}]
                    }],
                    "rationale": "The filing reports margin pressure during the ramp."
                }),
                "file",
            )
            .await
            .unwrap();
        executor.capture.commit_delivery("file").await;
        assert!(reviews().is_empty(), "one Chat alone starts no review");
        commit_turn_in(&state, &capture, chat, &format!("assistant-{chat}")).await;
    }
    assert!(reviews().is_empty(), "names the World has not confirmed");
    let node = |id: &str, name: &str, aliases: &[&str]| crate::knowledge::GraphNode {
        id: id.into(),
        name: name.into(),
        aliases: aliases.iter().map(|alias| (*alias).to_owned()).collect(),
        description: format!("The {name}."),
        kind: "company".into(),
        source_role: "organization".into(),
        properties: Default::default(),
    };
    // World processing publishes onto the Loupist's World record.
    let (record_id, head): (String, Option<String>) = state
        .store
        .lock()
        .unwrap()
        .query_row(
            "SELECT r.record_id, h.revision_id FROM knowledge_records r
             LEFT JOIN knowledge_record_heads h ON h.record_id = r.record_id
             WHERE r.owner_loupist_id = 'loupist-a' AND r.kind = 'world'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    knowledge(&state)
        .transact(|write| {
            write.seal_world(crate::knowledge::SealWorld {
                loupist_id: "loupist-a".into(),
                record_id,
                expected_revision_id: head,
                at_ms: 1_700_000_000_000,
                // The name a page filed under binds only as the World spells
                // it, as a name or an alias.
                nodes: vec![
                    node("hanbit", "Hanbit Motors Co., Ltd.", &["Hanbit Motors"]),
                    node("daeil", "Daeil Steel", &[]),
                ],
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
        })
        .unwrap();
    assert_eq!(reviews(), ["queued"]);
}

#[tokio::test]
async fn a_turn_writes_a_method_only_from_the_users_words() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, turn_capture());
    let method = |basis: Value| {
        json!({"pages": [{"page": {"create": {"kind": "method", "title": "Margin ramp check"}},
            "ops": [{"op": "put", "key": "steps", "heading": "Steps", "markdown": "Compare utilization with ramp cost.", "basis": basis},
                {"op": "summary", "text": "Compare utilization with ramp cost.", "said": true}]}],
            "rationale": "A check from this research."})
    };
    let unasked = executor
        .stage_lens_file(&policy(true, true), method(json!({"refs": []})), "unasked")
        .await
        .unwrap_err()
        .to_string();
    assert!(
        unasked.starts_with("pages[0].ops[0].basis: a method is written only from the user's"),
        "{unasked}"
    );
    assert!(executor.capture.staged_filings.lock().await.is_empty());
    executor
        .stage_lens_file(
            &policy(true, true),
            method(json!({"refs": [{"said": true}]})),
            "asked",
        )
        .await
        .expect("the user's words admit a method");
    executor.capture.commit_delivery("asked").await;
}

#[tokio::test]
async fn retiring_or_resummarizing_a_method_needs_the_users_words() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, turn_capture());
    use crate::knowledge::lens_page::{Basis, LensOp, PageDelta, PageKind, PageTarget, SectionKey};
    let record_id = knowledge(&state)
        .transact(|write| {
            write.file(
                "loupist-a",
                &crate::knowledge::test_support::turn_origin("chat-a", "assistant-0"),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Method,
                        title: "Dividend cover check".into(),
                        anchors: Vec::new(),
                    },
                    ops: vec![LensOp::Put {
                        key: SectionKey::new("steps").unwrap(),
                        heading: "Steps".into(),
                        markdown: "Divide earnings by dividends.".into(),
                        basis: Basis::default(),
                        expected: None,
                    }],
                }],
                1_000,
            )
        })
        .unwrap()[0]
        .record_id
        .clone();
    let read = executor
        .lens_read(&policy(true, true), json!({"recordId": record_id}), "read")
        .await
        .unwrap();
    executor.capture.commit_delivery("read").await;
    let delivered: Value = serde_json::from_str(read["text"].as_str().unwrap()).unwrap();
    let digest = delivered["body"]["sections"][0]["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    let change = |op: Value| json!({"pages": [{"page": {"recordId": record_id}, "ops": [op]}], "rationale": "Edit the method."});
    for (op, field) in [
        (
            json!({"op": "retire", "key": "steps", "expected": digest, "why": "Not needed."}),
            "said",
        ),
        (
            json!({"op": "summary", "text": "Applies to every payer.", "expected":delivered["revisionDigest"]}),
            "said",
        ),
    ] {
        let error = executor
            .stage_lens_file(&policy(true, true), change(op), "unasked")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with(&format!(
                "pages[0].ops[0].{field}: a method is written only"
            )),
            "{error}"
        );
    }
    executor
        .stage_lens_file(
            &policy(true, true),
            change(json!({"op": "summary", "text": "The user's narrower scope.", "said": true, "expected":delivered["revisionDigest"]})),
            "asked",
        )
        .await
        .expect("the user's words admit a summary change");
}

/// A one-section fact page over a World claim, with the given role.
fn figure_page(read_ref: &str, claim_id: &str, markdown: &str, role: Option<&str>) -> Value {
    let title = format!("Example Holdings {}", role.unwrap_or("results"));
    json!({
        "pages": [{
            "page": {"create": {"kind": "subject", "title": title, "about": [{"name": title}]}},
            "ops": [{"op": "put", "key": "results", "heading": "Results", "markdown": markdown, "role": role,
                    "basis": {"refs": [{"world": read_ref, "claimId": claim_id}]}},
                {"op": "summary", "text": "Example Holdings' reported results."}]
        }],
        "rationale": "The filing states the year's results."
    })
}

async fn world_with(
    state: &AppState,
    proposition: &str,
) -> (Arc<ToolCapture>, AppToolExecutor, String, String) {
    let source = retain_publisher_source(state, proposition.as_bytes());
    let world = seal_world(state, &source, &[proposition]);
    let capture = turn_capture();
    let executor = executor_for(state, capture.clone());
    let world = json!({"recordId": world.record_id, "revisionId": world.revision_id});
    let (read_ref, claim_id) = acknowledged_world_read(&executor, &world).await;
    (capture, executor, read_ref, claim_id)
}

#[tokio::test]
async fn a_fact_section_whose_amount_differs_from_its_claim_is_refused_and_nothing_is_filed() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let (capture, executor, read_ref, claim_id) = world_with(
        &state,
        "Example Holdings reported revenue of KRW 123.4 billion in 2025.",
    )
    .await;
    for role in [None, Some("fact")] {
        let error = executor
            .stage_lens_file(
                &policy(true, true),
                figure_page(
                    &read_ref,
                    &claim_id,
                    "Revenue was KRW 12.34 billion in 2025.",
                    role,
                ),
                "file",
            )
            .await
            .unwrap_err();
        let BrokerError::FigureDiffers { field, figures } = &error else {
            panic!("expected figure_differs, got {error:?}");
        };
        assert_eq!(field, "pages[0].ops[0].markdown");
        assert_eq!(figures.len(), 1, "{figures:?}");
        assert!(figures[0].0.contains("12.34"), "{figures:?}");
        assert!(figures[0].1.contains("123.4"), "{figures:?}");
        let body = crate::broker::error_body(&error);
        assert_eq!(body["code"], "figure_differs", "{body}");
        assert_eq!(body["figures"][0]["cited"], json!(figures[0].1), "{body}");
    }
    capture.commit_delivery("file").await;
    assert!(capture.staged_filings.lock().await.is_empty());
    assert!(commit_turn(&state, &capture, "assistant-1")
        .await
        .iter()
        .all(|change| change.kind != "Lens"));
    assert!(log_rows(&state).is_empty());
}

#[tokio::test]
async fn a_check_section_may_state_another_figure_and_a_derived_one_files_as_not_found() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let (capture, executor, read_ref, claim_id) = world_with(
        &state,
        "Beispiel GmbH reported revenue of EUR 80 Mio. and operating profit of EUR 10 Mio. for the half year.",
    )
    .await;
    let threshold = executor
        .stage_lens_file(
            &policy(true, true),
            figure_page(
                &read_ref,
                &claim_id,
                "Recheck if half-year revenue falls below EUR 8 Mio.",
                Some("check"),
            ),
            "check",
        )
        .await
        .unwrap();
    assert!(threshold.get("number_checks").is_none(), "{threshold}");
    capture.commit_delivery("check").await;
    let margin = executor
        .stage_lens_file(
            &policy(true, true),
            figure_page(
                &read_ref,
                &claim_id,
                "Revenue was EUR 80 Mio. at an operating margin of 12.5%.",
                None,
            ),
            "margin",
        )
        .await
        .unwrap();
    assert_eq!(
        margin["number_checks"],
        json!([{"field": "pages[0].ops[0].markdown", "text": "12.5%", "status": "not_found"}]),
        "{margin}"
    );
    capture.commit_delivery("margin").await;
    let changes = commit_turn(&state, &capture, "assistant-1").await;
    let filed = changes
        .iter()
        .filter(|change| change.kind == "Lens")
        .collect::<Vec<_>>();
    assert!(!filed.is_empty());
    assert!(filed
        .iter()
        .flat_map(|change| &change.outcomes)
        .any(|outcome| outcome.key.as_deref() == Some("results")
            && matches!(outcome.outcome.as_str(), "added" | "replaced")));
}

#[tokio::test]
async fn an_unattended_run_leaves_a_section_the_user_edited_and_a_turn_may_replace_it() {
    use crate::knowledge::lens_page::{Basis, LensOp, PageDelta, PageKind, PageTarget, SectionKey};
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_persistent_test(temporary.path().join("app"));
    seed_loupist(&state, &temporary, "loupist-a");
    state
        .store
        .create_chat(&chat("chat-a", "loupist-a", 1))
        .unwrap();
    let section = |key: &str, markdown: &str| LensOp::Put {
        key: SectionKey::new(key).unwrap(),
        heading: key.into(),
        markdown: markdown.into(),
        basis: Basis::default(),
        expected: None,
    };
    let filed = knowledge(&state)
        .transact(|write| {
            write.file(
                "loupist-a",
                &crate::knowledge::test_support::turn_origin("chat-a", "assistant-0"),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Perspective,
                        title: "Standing view".into(),
                        anchors: Vec::new(),
                    },
                    ops: vec![
                        section("beliefs", "Cash conversion matters in every market."),
                        section("avoid", "Single-quarter extrapolation."),
                    ],
                }],
                1_000,
            )
        })
        .unwrap();
    let record_id = filed[0].record_id.clone();
    knowledge(&state)
        .transact(|write| {
            write.edit_lens_section(
                "loupist-a",
                &crate::knowledge::lens_page::SectionEdit {
                    record_id: record_id.clone(),
                    section_key: "beliefs".into(),
                    markdown: "Free cash flow, in the reporting currency, over two years.".into(),
                    refs: None,
                    revision: filed[0].revision_id.clone(),
                },
                2_000,
            )
        })
        .unwrap();
    let digests = |delivered: &Value| -> std::collections::BTreeMap<String, String> {
        delivered["body"]["sections"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                (
                    s["key"].as_str().unwrap().to_owned(),
                    s["digest"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    };
    let replace = |key: &str, digest: &str| {
        json!({"pages": [{"page": {"recordId": record_id}, "ops": [
            {"op": "put", "key": key, "heading": key, "markdown": "The agent's newer wording.", "expected": digest}
        ]}], "rationale": "A newer read of the same filings."})
    };
    let unattended = executor_for(
        &state,
        Arc::new(ToolCapture {
            unattended_run_id: Some("run-1".into()),
            ..ToolCapture::default()
        }),
    );
    let read = unattended
        .lens_read(&policy(true, true), json!({"recordId": record_id}), "read")
        .await
        .unwrap();
    unattended.capture.commit_delivery("read").await;
    let delivered: Value = serde_json::from_str(read["text"].as_str().unwrap()).unwrap();
    assert!(delivered["body"]["sections"][0]["userEdited"]["atMs"].is_number());
    let seen = digests(&delivered);
    let refused = unattended
        .stage_lens_file(
            &policy(true, true),
            replace("beliefs", &seen["beliefs"]),
            "edit",
        )
        .await
        .unwrap_err();
    assert!(refused.to_string().contains("user_edited"), "{refused}");
    assert_eq!(field_of(refused), "pages[0].ops[0].key");
    let retire = json!({"pages": [{"page": {"recordId": record_id}, "ops": [
        {"op": "retire", "key": "beliefs", "expected": seen["beliefs"], "why": "Superseded."}
    ]}], "rationale": "A newer read."});
    let refused = unattended
        .stage_lens_file(&policy(true, true), retire, "retire")
        .await
        .unwrap_err();
    assert!(refused.to_string().contains("user_edited"), "{refused}");
    unattended
        .stage_lens_file(
            &policy(true, true),
            replace("avoid", &seen["avoid"]),
            "other",
        )
        .await
        .expect("a section the agent wrote stays the run's to revise");

    unattended.capture.commit_delivery("other").await;
    // Restore the exact digest the unattended turn saw, with two user edits.
    for (at_ms, markdown) in [
        (3_000, "A temporarily different view."),
        (4_000, "Single-quarter extrapolation."),
    ] {
        knowledge(&state)
            .transact(|write| {
                let revision = write
                    .owned_record("loupist-a", &record_id)?
                    .revision_id
                    .unwrap();
                write.edit_lens_section(
                    "loupist-a",
                    &crate::knowledge::lens_page::SectionEdit {
                        record_id: record_id.clone(),
                        section_key: "avoid".into(),
                        markdown: markdown.into(),
                        refs: None,
                        revision,
                    },
                    at_ms,
                )
            })
            .unwrap();
    }
    let changes = commit_turn(&state, &unattended.capture, "assistant-race").await;
    assert_eq!(changes[0].outcomes[0].outcome, "skipped_stale");
    drop(unattended);
    state.close_for_restart_test();
    let reopened = AppState::for_persistent_test(temporary.path().join("app"));
    let interactive = executor_for(&reopened, turn_capture());
    let reopened_read = interactive
        .lens_read(&policy(true, true), json!({"recordId": record_id}), "read")
        .await
        .unwrap();
    let body: Value = serde_json::from_str(reopened_read["text"].as_str().unwrap()).unwrap();
    let section = body["body"]["sections"]
        .as_array()
        .unwrap()
        .iter()
        .find(|section| section["key"] == "avoid")
        .unwrap();
    assert_eq!(section["markdown"], "Single-quarter extrapolation.");
    assert_eq!(section["userEdited"]["atMs"], 4_000);
    interactive.capture.commit_delivery("read").await;
    interactive
        .stage_lens_file(
            &policy(true, true),
            replace("beliefs", &seen["beliefs"]),
            "edit",
        )
        .await
        .expect("an interactive turn may replace the user's section");
}

#[tokio::test]
async fn writes_revalidate_delivered_basis_for_summary_and_idea_status() {
    use crate::knowledge::lens_page::{
        Basis, IdeaStatus, LensOp, PageDelta, PageKind, PageTarget, SectionKey,
    };
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let store = knowledge(&state);
    let origin = crate::knowledge::test_support::turn_origin("chat-a", "original");
    let page = store
        .transact(|write| {
            write.file(
                "loupist-a",
                &origin,
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Idea,
                        title: "Capacity outlook".into(),
                        anchors: vec![],
                    },
                    ops: vec![
                        LensOp::Summary {
                            text: "Initial outlook.".into(),
                        },
                        LensOp::Put {
                            key: SectionKey::new("claim").unwrap(),
                            heading: "Capacity".into(),
                            markdown: "Check capacity.".into(),
                            basis: Basis {
                                refs: vec![BasisRef::UserSaid {
                                    message_id: "user-1".into(),
                                }],
                                uncertainty: None,
                            },
                            expected: None,
                        },
                    ],
                }],
                100,
            )
        })
        .unwrap()
        .remove(0);
    let capture = turn_capture();
    let executor = executor_for(&state, capture.clone());
    let policy = policy(true, true);
    let read = executor
        .lens_read(&policy, json!({"recordId":page.record_id}), "read")
        .await
        .unwrap();
    capture.commit_delivery("read").await;
    let delivered: Value = serde_json::from_str(read["text"].as_str().unwrap()).unwrap();
    let request = |digest: Value| {
        json!({"pages":[{"page":{"recordId":page.record_id},"ops":[
        {"op":"summary","text":"Staged outlook.","expected":digest},
        {"op":"idea_status","status":"supported","why":"Evidence arrived.","expected":digest}
    ]}],"rationale":"Update the outlook."})
    };
    assert!(executor
        .stage_lens_file(&policy, request(json!("f".repeat(64))), "wrong")
        .await
        .is_err());
    executor
        .stage_lens_file(
            &policy,
            request(delivered["revisionDigest"].clone()),
            "write",
        )
        .await
        .unwrap();
    capture.commit_delivery("write").await;
    store
        .transact(|write| {
            write.file(
                "loupist-a",
                &origin,
                vec![PageDelta {
                    target: PageTarget::Existing {
                        record_id: page.record_id.clone(),
                    },
                    ops: vec![
                        LensOp::Summary {
                            text: "Competing outlook.".into(),
                        },
                        LensOp::IdeaStatus {
                            status: IdeaStatus::Weakened,
                            why: "Competing evidence.".into(),
                        },
                    ],
                }],
                200,
            )
        })
        .unwrap();
    let changes = commit_turn(&state, &capture, "stale").await;
    assert_eq!(
        changes[0]
            .outcomes
            .iter()
            .map(|op| op.outcome.as_str())
            .collect::<Vec<_>>(),
        ["skipped_stale", "skipped_stale"]
    );
    let current = store
        .read(|read| read.read_page("loupist-a", &page.record_id))
        .unwrap();
    assert_eq!(current.body.summary(), "Competing outlook.");
    assert!(
        matches!(current.body.to_body(),crate::knowledge::lens_page::LensBody::Idea(_,idea) if idea.status==IdeaStatus::Weakened)
    );
}
