use super::*;
use crate::domain::ChatMessageStatus;

fn bound_capture(user_message_id: Option<&str>, chat_id: &str) -> Arc<ToolCapture> {
    Arc::new(ToolCapture {
        principle_user_message_id: user_message_id.map(str::to_owned),
        bound_chat_id: Some(chat_id.into()),
        ..ToolCapture::default()
    })
}

async fn saved_source(executor: &AppToolExecutor, name: &str, contents: &str) -> String {
    let result_ref = captured_file(executor, name, contents).await;
    let delivery = new_id("save");
    let saved = executor
        .stage_source_save(
            &policy(true, true),
            json!({"result_ref": result_ref, "title": name, "coverage": "included_full"}),
            &delivery,
        )
        .await
        .unwrap();
    executor.capture.commit_delivery(&delivery).await;
    saved["saveRef"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn source_save_stages_exact_acknowledged_bytes_that_notes_can_cite() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let result_ref = captured_file(&executor, "report.txt", "Exact delivered report").await;
    let saved = executor
        .stage_source_save(
            &policy,
            json!({"result_ref": result_ref, "title": "Report", "coverage": "included_full"}),
            "save",
        )
        .await
        .unwrap();
    let lookup = json!({"saveRef": saved["saveRef"]});
    let note = |reference: &Value| {
        json!({"workingNote": {"title": "Report", "markdown": "The report says 42.",
            "changeSummary": "Saved", "expectedResearchId": null}, "sourceReads": [reference]})
    };
    assert!(
        executor.world_job(&policy, lookup.clone()).await.is_err(),
        "an unacknowledged save grants no authority"
    );
    assert!(executor
        .stage_research(&policy, note(&saved["saveRef"]), "note-before-ack")
        .await
        .is_err());

    executor.capture.commit_delivery("save").await;
    let status = executor.world_job(&policy, lookup).await.unwrap();
    assert_eq!(status["status"], "waiting_for_turn_commit");
    assert_eq!(
        executor.capture.staged_sources.lock().await[0]
            .bytes
            .as_ref(),
        b"Exact delivered report"
    );
    assert!(
        executor
            .stage_research(&policy, note(&json!(result_ref)), "producer-receipt")
            .await
            .is_err(),
        "a raw tool receipt is not a saved Source"
    );
    executor
        .stage_research(&policy, note(&saved["saveRef"]), "note")
        .await
        .unwrap();
    assert!(executor.capture.staged_research.lock().await.is_none());
    executor.capture.discard_delivery("note").await;
    assert!(executor.capture.staged_research.lock().await.is_none());
}

#[tokio::test]
async fn source_save_refuses_derived_output_saved_context_and_unseen_pages() {
    let page = format!("{}Closing figure.", "Operating details. ".repeat(4000));
    let _network = crate::web::script::install(vec![(
        "https://example.com/long-report",
        vec![crate::web::script::ok("text/plain", page.into_bytes())],
    )]);
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let mut past = chat("past-chat", "loupist-a", 1);
    past.messages = vec![
        chat_message("question", ChatRole::User, "A hypothetical scenario?"),
        chat_message("answer", ChatRole::Assistant, "A hypothetical scenario."),
    ];
    state.store.create_chat(&past).unwrap();
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    fs::write(temporary.path().join("loupist/rows.json"), "[1,2]").unwrap();
    let save = |result: Value, coverage: &str| json!({"result_ref": result["result_ref"], "title": "Saved", "coverage": coverage});

    let derived = executor
        .execute(
            &policy,
            ToolMethod::DatasetImport,
            json!({"path": "rows.json"}),
        )
        .await
        .unwrap();
    let recalled = executor
        .execute(
            &policy,
            ToolMethod::ConversationMemory,
            json!({"action": "read", "chatId": "past-chat", "messageId": "answer"}),
        )
        .await
        .unwrap();
    for refused in [derived, recalled] {
        assert!(refused["result_ref"].is_string());
        assert!(executor
            .stage_source_save(&policy, save(refused, "included_full"), "refused")
            .await
            .is_err());
    }

    let partial = executor
        .execute(
            &policy,
            ToolMethod::WebFetch,
            json!({"url": "https://example.com/long-report"}),
        )
        .await
        .unwrap();
    assert!(!partial["next_offset"].is_null());
    assert!(executor
        .stage_source_save(&policy, save(partial.clone(), "included_full"), "full")
        .await
        .is_err());
    assert!(executor.capture.staged_sources.lock().await.is_empty());
    executor
        .stage_source_save(
            &policy,
            save(partial.clone(), "included_excerpt"),
            "excerpt",
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("excerpt").await;
    let retained = executor.capture.staged_sources.lock().await[0]
        .bytes
        .clone();
    let delivered = executor
        .capture
        .run_result(partial["result_ref"].as_str().unwrap())
        .await
        .unwrap()
        .payload;
    assert_eq!(
        retained.as_ref(),
        serde_json::to_vec(&delivered).unwrap().as_slice()
    );
}

#[tokio::test]
async fn source_save_uses_the_dividend_calendar_truncation_flag() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let warning = "Only part of the range was read: call again with each window in page.pending_windows as start and end.";
    let result_ref = delivered(
        &executor.capture,
        RunResultProducer {
            origin: RunResultOrigin::AcquiredOriginal,
            runtime_id: "native-finance".into(),
            tool_name: "kis_dividend_calendar".into(),
            provider: Some(crate::finance_data::KIS_SOURCE_ID.into()),
        },
        json!({
            "tool": "kis_dividend_calendar",
            "page": {"truncated": true},
            "warnings": [warning],
        }),
    )
    .await;
    let save = |coverage| {
        json!({
            "result_ref": result_ref, "title": "KSD dividend calendar", "coverage": coverage
        })
    };
    assert!(matches!(
        executor.stage_source_save(&policy, save("included_full"), "full").await,
        Err(BrokerError::Execution(message)) if message.contains("full original")
    ));
    executor
        .stage_source_save(&policy, save("upstream_truncated"), "partial")
        .await
        .unwrap();
}

/// A statement read too large to deliver whole reaches the model as a
/// summary; saving it keeps every line item the host retained.
#[tokio::test]
async fn a_compacted_statement_read_is_saved_whole_as_a_source() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let request = json!({"company": "005930", "fiscal_year": 2025,
        "report_period": "annual", "basis": "consolidated"});
    let facts = (0..229_i64)
        .map(|index| {
            json!({"statement": if index < 60 { "IS" } else { "BS" },
                "label": format!("Line item {index}"), "canonical_concept": format!("concept_{index}"),
                "value": 1_000_000 * (index + 1), "cumulative_value": null, "currency": "KRW"})
        })
        .collect::<Vec<_>>();
    let statements = json!({"data": {"period": {"fiscal_year": 2025, "report_period": "annual",
        "basis": "consolidated", "period_end": "2025-12-31"}, "facts": facts}});
    assert!(statements.to_string().len() > 16 * 1024);
    let key = executor.persistent_request_key(&policy, ToolMethod::DartFinancials, &request, None);
    executor
        .retain_dataset(&key, &statements, json!({}))
        .unwrap();
    let mut call = request.clone();
    call["max_age"] = json!(3600);
    let read = executor
        .execute(&policy, ToolMethod::DartFinancials, call)
        .await
        .unwrap();
    assert_eq!(
        read["model_delivery"]["coverage"], "bounded_sample",
        "{read}"
    );
    assert!(read.pointer("/data/facts").is_none(), "{read}");

    let saved = executor
        .stage_source_save(
            &policy,
            json!({"result_ref": read["result_ref"], "coverage": "included_full",
                "title": "Samsung Electronics 2025 consolidated statements"}),
            "save",
        )
        .await
        .unwrap();
    assert_eq!(saved["status"], "staged");
    executor.capture.commit_delivery("save").await;
    let staged = executor.capture.staged_sources.lock().await.clone();
    let [source] = &staged[..] else {
        panic!("one Source is staged: {staged:?}");
    };
    let kept: Value = serde_json::from_slice(&source.bytes).unwrap();
    assert_eq!(kept["data"]["facts"], statements["data"]["facts"]);
    assert_eq!(source.coverage, "included_full");
}

/// A retained result larger than one Source holds is refused when it is
/// staged, with the narrower read that can be saved.
#[tokio::test]
async fn a_result_larger_than_one_source_is_refused_with_a_narrower_read() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let request = json!({"company": "005930", "fiscal_year": 2025,
        "report_period": "annual", "basis": "consolidated"});
    let label = "x".repeat(4_096);
    let facts = (0..2_200_i64)
        .map(|index| {
            json!({"statement": "BS", "label": format!("{label}{index}"),
            "value": index, "currency": "KRW"})
        })
        .collect::<Vec<_>>();
    let statements = json!({"data": {"period": {"fiscal_year": 2025}, "facts": facts}});
    assert!(statements.to_string().len() > crate::knowledge::MAX_BLOB_BYTES);
    let key = executor.persistent_request_key(&policy, ToolMethod::DartFinancials, &request, None);
    executor
        .retain_dataset(&key, &statements, json!({}))
        .unwrap();
    let mut call = request.clone();
    call["max_age"] = json!(3600);
    let read = executor
        .execute(&policy, ToolMethod::DartFinancials, call)
        .await
        .unwrap();

    let refused = executor
        .stage_source_save(
            &policy,
            json!({"result_ref": read["result_ref"], "coverage": "included_full",
                "title": "Samsung Electronics 2025 consolidated statements"}),
            "save",
        )
        .await
        .unwrap_err();
    let BrokerError::Execution(message) = refused else {
        panic!("an execution refusal: {refused:?}");
    };
    assert!(
        message.starts_with("This result is larger than the 8 MiB one Source holds")
            && message.contains("read a narrower range"),
        "{message}"
    );
    assert!(executor.capture.staged_sources.lock().await.is_empty());
}

#[tokio::test]
async fn conversation_memory_reads_only_completed_messages_of_the_current_loupist() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    seed_loupist(&state, &temporary, "loupist-b");
    let message = |id: &str, role: ChatRole, status: ChatMessageStatus| ChatMessage {
        status,
        created_at_ms: 2,
        ..chat_message(id, role, &format!("research {id}"))
    };
    for (chat_id, loupist_id, messages) in [
        (
            "past-chat",
            "loupist-a",
            vec![
                message("complete-user", ChatRole::User, ChatMessageStatus::Complete),
                message(
                    "complete-answer",
                    ChatRole::Assistant,
                    ChatMessageStatus::Complete,
                ),
                message("failed-user", ChatRole::User, ChatMessageStatus::Complete),
                message(
                    "failed-answer",
                    ChatRole::Assistant,
                    ChatMessageStatus::Error,
                ),
                message("pending-user", ChatRole::User, ChatMessageStatus::Complete),
            ],
        ),
        (
            "other-chat",
            "loupist-b",
            vec![
                message("other-user", ChatRole::User, ChatMessageStatus::Complete),
                message(
                    "other-answer",
                    ChatRole::Assistant,
                    ChatMessageStatus::Complete,
                ),
            ],
        ),
    ] {
        let mut saved = chat(chat_id, loupist_id, 1);
        saved.messages = messages;
        saved.updated_at_ms = 2;
        state.store.create_chat(&saved).unwrap();
    }
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let found = executor
        .conversation_memory(
            &policy,
            json!({"action":"search","query":"research"}),
            "search",
        )
        .await
        .unwrap();
    let ids: Vec<_> = found["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["messageId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["complete-answer", "complete-user"]);
    let selected = executor
        .conversation_memory(
            &policy,
            json!({"action":"read","chatId":"past-chat","messageId":"complete-user","role":"user"}),
            "read",
        )
        .await
        .unwrap();
    assert_eq!(selected["text"], "research complete-user");
    assert_eq!(selected["notEvidence"], true);
    for (chat_id, message_id, role) in [
        ("past-chat", "complete-answer", Some("user")),
        ("past-chat", "failed-user", None),
        ("past-chat", "failed-answer", None),
        ("past-chat", "pending-user", None),
        ("other-chat", "other-answer", None),
    ] {
        let mut args = json!({"action":"read","chatId":chat_id,"messageId":message_id});
        if let Some(role) = role {
            args["role"] = json!(role);
        }
        assert!(
            executor
                .conversation_memory(&policy, args, "refused")
                .await
                .is_err(),
            "{message_id}"
        );
    }
    assert!(matches!(
        executor
            .conversation_memory(
                &ToolPolicy {
                    use_memory: false,
                    ..policy
                },
                json!({"action":"search","query":"research"}),
                "disabled",
            )
            .await,
        Err(BrokerError::MemoryDisabled)
    ));
}

#[tokio::test]
async fn conversation_memory_finds_and_pages_a_long_unicode_message_without_loss() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let original = format!(
        "{}삼성전자는 HBM capacity expansion을 가정한다. 끝.",
        "이전 문맥🙂 ".repeat(2500)
    );
    let mut saved = chat("ranked-chat", "loupist-a", 1);
    saved.messages = vec![
        chat_message("premise", ChatRole::User, &original),
        chat_message("answer", ChatRole::Assistant, "HBM is uncertain."),
    ];
    state.store.create_chat(&saved).unwrap();
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let policy = policy(true, false);
    let search = |query: &str| {
        executor.conversation_memory(
            &policy,
            json!({"action":"search","query":query,"role":"user"}),
            "search",
        )
    };
    let hit = search("삼성전자 HBM").await.unwrap()["messages"][0].clone();
    assert_eq!(hit["messageId"], "premise");
    assert!(hit["snippet"].as_str().unwrap().contains("삼성전자는 HBM"));
    // A lexical miss offers the recent-messages fallback instead of a dead end.
    let miss = search("original Korean premise").await.unwrap();
    assert!(miss["messages"].as_array().unwrap().is_empty());
    let recent = executor
        .conversation_memory(&policy, miss["fallbackArgs"].clone(), "recent")
        .await
        .unwrap();
    assert_eq!(recent["messages"][0]["messageId"], "premise");

    let mut offset = 0;
    let mut recovered = String::new();
    loop {
        let read = executor
            .conversation_memory(
                &policy,
                json!({"action":"read","chatId":"ranked-chat","messageId":"premise","offset":offset,"limit":7000}),
                "read",
            )
            .await
            .unwrap();
        recovered.push_str(read["text"].as_str().unwrap());
        match read["nextOffset"].as_u64() {
            Some(next) => offset = next,
            None => break,
        }
    }
    assert_eq!(recovered, original);
}

#[tokio::test]
async fn parallel_journal_saves_reserve_one_slot_and_discard_releases_it() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, bound_capture(Some("user-message"), "chat-a"));
    let turn = policy(true, true);
    let save_ref = saved_source(&executor, "source.txt", "Margins improved.").await;
    let params = json!({"judgment":"Margins will improve", "sourceReads":[save_ref]});
    // Queue both calls before allowing staging. This makes the old
    // check-then-stage race deterministic under Tokio's FIFO mutex.
    let pending = executor.capture.pending_deliveries.lock().await;
    let saves = async {
        tokio::join!(
            executor.stage_journal(&turn, params.clone(), "journal-a", false),
            executor.stage_journal(&turn, params.clone(), "journal-b", false)
        )
    };
    tokio::pin!(saves);
    tokio::select! {
        _ = &mut saves => panic!("staging must wait for the pending-delivery lock"),
        _ = tokio::task::yield_now() => {}
    }
    drop(pending);
    let (a, b) = saves.await;
    assert_eq!(
        usize::from(a.is_ok()) + usize::from(b.is_ok()),
        1,
        "{a:?} {b:?}"
    );
    let accepted = if a.is_ok() { "journal-a" } else { "journal-b" };
    executor.capture.discard_delivery(accepted).await;
    executor
        .stage_journal(&turn, params.clone(), "retry", false)
        .await
        .unwrap();
    executor.capture.commit_delivery("retry").await;
    assert!(executor
        .stage_journal(&turn, params.clone(), "after-ack", false)
        .await
        .is_err());
    assert!(executor
        .capture
        .staged_research
        .lock()
        .await
        .as_ref()
        .unwrap()
        .journal
        .is_some());
}

#[tokio::test]
async fn note_and_journal_saves_refuse_unbound_unacknowledged_or_malformed_input() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, bound_capture(Some("user-message"), "chat-a"));
    let policy = policy(true, true);
    let save_ref = saved_source(&executor, "source.txt", "Margins improved.").await;
    let journal = json!({"judgment":"Margins will improve", "sourceReads":[save_ref]});
    for unbound in [
        bound_capture(None, "chat-a"),
        bound_capture(Some("user-message"), "other-chat"),
    ] {
        let executor = executor_for(&state, unbound);
        let own_source = saved_source(&executor, "own.txt", "Margins improved.").await;
        assert!(executor
            .stage_journal(
                &policy,
                json!({"judgment":"Margins will improve", "sourceReads":[own_source]}),
                "unbound",
                false
            )
            .await
            .is_err());
    }
    for (field, value) in [
        ("sourceReads", json!(["unacknowledged"])),
        ("worldReads", json!(["unacknowledged"])),
        ("lensReads", json!(["unacknowledged"])),
        ("sourceReads", json!([])),
        ("judgment", json!("")),
        ("check", json!({"claim":"missing metric"})),
        ("entities", json!(["duplicate", "duplicate"])),
    ] {
        let mut request = journal.clone();
        request[field] = value;
        assert!(
            executor
                .stage_journal(&policy, request, "invalid-journal", false)
                .await
                .is_err(),
            "{field}"
        );
        executor.capture.commit_delivery("invalid-journal").await;
    }

    let note = json!({"title":"Review", "markdown":"Evidence", "changeSummary":"New"});
    let with_note = |field: &str, value: Value| {
        let mut request = json!({"workingNote": note});
        request[field] = value;
        request
    };
    for request in [
        json!({}),
        json!({"workingNote": "not an object"}),
        json!({"workingNote": {"title": 12, "markdown": "Evidence", "changeSummary": "New"}}),
        json!({"workingNote": {"title": "Review", "markdown": "Invalid\u{0001}text", "changeSummary": "New"}}),
        with_note("sourceReads", json!("not an array")),
        with_note("lensReads", json!(["duplicate", " duplicate "])),
        with_note(
            "worldReads",
            json!((0..=8).map(|i| format!("read-{i}")).collect::<Vec<_>>()),
        ),
    ] {
        assert!(
            executor
                .stage_research(&policy, request.clone(), "invalid-note")
                .await
                .is_err(),
            "{request}"
        );
        executor.capture.commit_delivery("invalid-note").await;
    }
    assert!(executor.capture.staged_research.lock().await.is_none());

    // The same capture accepts the valid forms, so each refusal above is field-specific.
    executor
        .stage_journal(&policy, journal, "journal", false)
        .await
        .unwrap();
    executor.capture.discard_delivery("journal").await;
    executor
        .stage_research(&policy, with_note("sourceReads", json!([save_ref])), "note")
        .await
        .unwrap();
}

#[tokio::test]
async fn misrouted_note_references_name_the_right_field_without_echoing_model_text() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let capture = bound_capture(Some("user-message"), "chat-a");
    let executor = executor_for(&state, capture.clone());
    let policy = policy(true, true);
    let result_ref = captured_file(&executor, "source.txt", "value 42").await;
    let lens = crate::commands::knowledge::file_test_perspective(&state, "loupist-a", "Base");
    let lens_read = executor
        .lens_read(&policy, json!({"recordId": lens}), "lens")
        .await
        .unwrap();
    executor.capture.commit_delivery("lens").await;
    let lens_ref = lens_read["readRef"].as_str().unwrap().to_owned();
    let socket = tool_broker_endpoint(temporary.path().join("routes.sock"));
    let broker = start_tool_broker(socket.clone(), policy, Arc::new(executor))
        .await
        .unwrap();
    for (method, base) in [
        (
            "note.save",
            json!({"workingNote": {"title":"Review", "markdown":"Evidence", "changeSummary":"New", "expectedResearchId":null}}),
        ),
        (
            "journal.save",
            json!({"judgment":"Wait", "reasoning":"Evidence"}),
        ),
    ] {
        for (reference, guidance) in [
            (lens_ref.as_str(), "lensReads"),
            (result_ref.as_str(), "source_save"),
            ("rdg_untrusted_model_text", "acknowledged"),
        ] {
            let mut request = base.clone();
            request["sourceReads"] = json!([reference]);
            let rejected = broker_request(&socket, broker.token(), method, request).await;
            let message = rejected["error"]["message"].as_str().unwrap();
            assert!(message.contains(guidance), "{method}: {message}");
            assert!(!message.contains("rdg_untrusted_model_text"), "{message}");
            assert!(capture.staged_research.lock().await.is_none());
        }
        let mut corrected = base;
        corrected["lensReads"] = json!([lens_ref]);
        let accepted = broker_request(&socket, broker.token(), method, corrected).await;
        assert!(accepted.get("error").is_none(), "{accepted}");
        assert!(capture.staged_research.lock().await.take().is_some());
    }
    broker.shutdown().await.unwrap();
}

#[tokio::test]
async fn principle_save_publishes_only_after_acknowledgment_and_turn_commit() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, bound_capture(Some("user-rule"), "chat-a"));
    let request = json!({"statement":"Check cash flow before profit"});
    assert!(executor
        .stage_principle_save(&policy(false, true), request.clone(), "memory-off")
        .await
        .is_err());
    executor
        .stage_principle_save(&policy(true, true), request.clone(), "cancelled")
        .await
        .unwrap();
    executor.capture.discard_delivery("cancelled").await;
    assert!(executor.capture.staged_principles.lock().await.is_empty());
    let accepted = executor
        .stage_principle_save(&policy(true, true), request, "accepted")
        .await
        .unwrap();
    executor.capture.commit_delivery("accepted").await;
    let staged = executor.capture.staged_principles.lock().await.clone();
    {
        let mut connection = state.store.lock_loupist("loupist-a").unwrap();
        let tx = connection.transaction().unwrap();
        crate::commands::knowledge::principles::persist_principles(&tx, "loupist-a", &staged, 6)
            .unwrap();
        tx.commit().unwrap();
    }
    let context = crate::commands::knowledge::host_memory_context(&state, "loupist-a", "").unwrap();
    let principle = &context.principles[0];
    assert_eq!(principle.record_id, accepted["recordId"].as_str().unwrap());
    assert_eq!(principle.origin_message_id.as_deref(), Some("user-rule"));
    assert_eq!(principle.title, None);
    assert_eq!(principle.kind, None);

    // Replacing a principle requires that this turn was given its current revision.
    let replace = json!({"statement":"Check operating cash flow before profit",
        "replaces_record_id": principle.record_id});
    assert!(executor
        .stage_principle_save(&policy(true, true), replace.clone(), "unread")
        .await
        .is_err());
    executor
        .capture
        .principle_context
        .lock()
        .await
        .insert(principle.record_id.clone(), principle.revision_id.clone());
    executor
        .stage_principle_save(&policy(true, true), replace, "admitted")
        .await
        .unwrap();
}

#[tokio::test]
async fn principle_save_accepts_either_optional_field_and_keeps_preferences_in_bot() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, bound_capture(Some("user-rule"), "chat-a"));
    let policy = policy(true, true);
    let refused = executor
        .stage_principle_save(
            &policy,
            json!({"kind": "preference", "statement": "Answer in two lines"}),
            "preference",
        )
        .await
        .unwrap_err();
    assert!(crate::broker::error_body(&refused)
        .to_string()
        .contains("bot_memory"));
    executor.capture.commit_delivery("preference").await;
    assert!(executor.capture.staged_principles.lock().await.is_empty());

    for (delivery, args) in [
        (
            "kind-only",
            json!({"kind": "principle", "statement": "Check cash flow"}),
        ),
        (
            "title-only",
            json!({"title": "Reporting periods", "statement": "Match periods before comparing figures"}),
        ),
        (
            "both",
            json!({"kind": "principle", "title": "Net debt", "statement": "Subtract available cash before comparing leverage"}),
        ),
    ] {
        executor
            .stage_principle_save(&policy, args, delivery)
            .await
            .unwrap();
        executor.capture.commit_delivery(delivery).await;
    }
    let staged = executor.capture.staged_principles.lock().await.clone();
    let mut connection = state.store.lock_loupist("loupist-a").unwrap();
    let tx = connection.transaction().unwrap();
    let changes =
        crate::commands::knowledge::principles::persist_principles(&tx, "loupist-a", &staged, 6)
            .unwrap();
    assert_eq!(changes[0].title, "Check cash flow");
    assert_eq!(changes[1].title, "Reporting periods");
    let row = serde_json::to_value(&changes[2]).unwrap();
    assert_eq!(row["title"], "Net debt");
    assert_eq!(
        row["statement"],
        "Subtract available cash before comparing leverage"
    );
    let saved =
        crate::knowledge::principles::principle_read(&tx, "loupist-a", &changes[2].record_id)
            .unwrap();
    assert_eq!(saved.title.as_deref(), Some("Net debt"));
    assert_eq!(
        saved.kind,
        Some(crate::knowledge::principles::PrincipleKind::Principle)
    );
    tx.commit().unwrap();
    drop(connection);
    let page =
        crate::commands::knowledge::with_loupist_knowledge(&state, "loupist-a", |tx, blobs| {
            crate::knowledge::KnowledgeWrite::bind(tx, blobs)
                .read_page("loupist-a", &saved.record_id)
        })
        .unwrap();
    assert_eq!(page.title, "Net debt");
    assert_eq!(page.body.summary(), saved.statement);
}

#[tokio::test]
async fn a_saved_source_records_at_save_whether_it_may_ever_be_shared() {
    use crate::knowledge::Authorship;
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let executor = executor_for(&state, Arc::new(ToolCapture::default()));
    let producer = |runtime: &str, tool: &str, provider: &str| RunResultProducer {
        origin: RunResultOrigin::AcquiredOriginal,
        runtime_id: runtime.into(),
        tool_name: tool.into(),
        provider: Some(provider.into()),
    };
    for (producer, expected) in [
        // Every Korea Investment read is the user's own account data.
        (
            producer("native-finance", "kis_read", "koreainvestment.market-data"),
            Authorship::User,
        ),
        (
            producer("native-web", "web_fetch", "www.sec.gov"),
            Authorship::Publisher,
        ),
        // A fetched page's provider is its host: a name that starts like the
        // broker's is still a publisher, never the user's own words.
        (
            producer("native-web", "web_fetch", "kisrating.co.kr"),
            Authorship::Publisher,
        ),
        (
            producer("native-web", "web_fetch", "koreainvestment.example"),
            Authorship::Publisher,
        ),
        (
            producer("native-finance", "dart_filing_read", "opendart.disclosures"),
            Authorship::Publisher,
        ),
        (
            producer("native-finance", "krx_daily_quote", "krx.market-data"),
            Authorship::Publisher,
        ),
        (
            producer("openbb", "equity_price_quote", "sec"),
            Authorship::Publisher,
        ),
        // A producer the save path does not know stays private.
        (
            producer("future-runtime", "future_tool", "future-feed.data"),
            Authorship::Tool,
        ),
    ] {
        let label = format!(
            "{}:{}:{}",
            producer.runtime_id,
            producer.tool_name,
            producer.provider.as_deref().unwrap_or_default()
        );
        // A filing read is the whole filing only when the filing has one page.
        let payload = if producer.tool_name == "dart_filing_read" {
            json!({"source_id": "fixture", "data": {"document": {"page": 1, "pages": 1}}})
        } else {
            json!({"source_id": "fixture", "data": [1, 2]})
        };
        let result_ref = delivered(&executor.capture, producer, payload).await;
        let delivery = new_id("save");
        executor
            .stage_source_save(
                &policy(true, true),
                json!({"result_ref": result_ref, "title": label, "coverage": "included_full"}),
                &delivery,
            )
            .await
            .unwrap();
        executor.capture.commit_delivery(&delivery).await;
        let staged = executor.capture.staged_sources.lock().await;
        let saved = staged.iter().find(|source| source.title == label).unwrap();
        assert_eq!(saved.authorship, expected, "{label}");
    }
}

#[tokio::test]
async fn journal_world_links_and_checks_are_refused_before_a_save_slot_is_reserved() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    let capture = bound_capture(Some("user-message"), "chat-a");
    let executor = executor_for(&state, capture.clone());
    let turn = policy(true, true);
    let lens = crate::commands::knowledge::file_test_perspective(&state, "loupist-a", "Base");
    let read = executor
        .lens_read(&turn, json!({"recordId":lens}), "lens")
        .await
        .unwrap();
    capture.commit_delivery("lens").await;
    let valid = json!({"judgment":"The largest customer will stay below 60% of sales.",
        "lensReads":[read["readRef"]], "check":{"claim":"Concentration stays below 60%", "metric":"largest customer's share of sales",
        "threshold":60, "direction":"below", "unit":"%", "confidence":70, "byDate":"2026-12-15"}});
    let mut corpus = Vec::new();
    for value in [
        json!(["Hush Orchard"]),
        json!(["Zircon Loom", "ZQLM"]),
        json!(["unknown-node"]),
        json!(["/private/do-not-echo"]),
        json!(["api_key=do-not-echo"]),
        json!(["duplicate", "duplicate"]),
    ] {
        let mut args = valid.clone();
        args["entities"] = value;
        corpus.push(args);
    }
    for (field, value) in [
        ("threshold", Value::Null),
        ("direction", json!("at most")),
        ("unit", json!("")),
        ("unit", json!("x".repeat(81))),
        ("confidence", json!(75)),
        ("byDate", json!("2026-02-30")),
        ("byDate", Value::Null),
    ] {
        let mut args = valid.clone();
        args["check"][field] = value;
        corpus.push(args);
    }
    for args in corpus {
        let error = executor
            .stage_journal(&turn, args, "invalid-journal", false)
            .await
            .unwrap_err();
        let message = error.to_string();
        assert!(message.contains("journal"), "{message}");
        assert!(!message.contains("do-not-echo"), "{message}");
        assert!(capture.journal_delivery.lock().await.is_empty());
        assert!(capture.staged_research.lock().await.is_none());
        assert!(!capture
            .pending_deliveries
            .lock()
            .await
            .contains_key("invalid-journal"));
    }
    // A refusal must leave the same turn able to repair and stage the judgment.
    // Actual ids from this Loupist's complete World remain valid.
    let source = knowledge_seam::retain_publisher_source(&state, b"Ada described the engine.");
    knowledge_seam::seal_world(&state, &source, &["Ada described the engine."]);
    let mut valid = valid;
    valid["entities"] = json!(["ada", "engine"]);
    executor
        .stage_journal(&turn, valid, "repaired-journal", false)
        .await
        .unwrap();
    capture.commit_delivery("repaired-journal").await;
    assert!(capture
        .staged_research
        .lock()
        .await
        .as_ref()
        .unwrap()
        .journal
        .is_some());
}

fn thesis_request(asset: &str, role: &str) -> Value {
    let mut request = json!({"judgment":format!("My {role} for {asset}"),
        "thesis":{"asset":asset,"role":role}});
    if role == "line" {
        request["check"] = json!({"claim":"Operating margin below 8%", "metric":"operating margin", "direction":"below", "threshold":8, "unit":"%"});
    }
    request
}

#[tokio::test]
async fn thesis_accepts_an_asset_id_or_a_unique_ticker() {
    use crate::knowledge::assets;
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    state
        .store
        .seed_followed_listing("loupist-a", "SAME", "NASDAQ", None)
        .unwrap();
    let nyse = state
        .store
        .seed_followed_listing("loupist-a", "SAME", "NYSE", None)
        .unwrap();
    let unknown = state
        .store
        .seed_followed_listing("loupist-a", "MARKETLESS", "UNKNOWN", None)
        .unwrap();
    for (index, (query, expected)) in [
        (nyse.asset_id.clone(), nyse.asset_id),
        ("MARKETLESS".to_owned(), unknown.asset_id),
    ]
    .into_iter()
    .enumerate()
    {
        let executor = executor_for(&state, bound_capture(Some("user"), "chat-a"));
        executor
            .stage_journal(
                &policy(true, true),
                thesis_request(&query, "reason"),
                "reason",
                false,
            )
            .await
            .unwrap();
        executor.capture.commit_delivery("reason").await;
        persist_turn(
            &state,
            "chat-a",
            &format!("qualified-{index}"),
            &executor.capture,
        )
        .await;
        crate::commands::assets::with_assets(&state, "loupist-a", false, |tx| {
            assert!(assets::get_page(tx, "loupist-a", &expected)?.is_some());
            Ok(())
        })
        .unwrap();
    }
    let executor = executor_for(&state, bound_capture(Some("user"), "chat-a"));
    for query in ["SAME:NYSE", "MARKETLESS:NYSE", "MARKETLESS:UNKNOWN"] {
        let error = executor
            .stage_journal(
                &policy(true, true),
                thesis_request(query, "reason"),
                "refused",
                false,
            )
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "thesis.asset: No asset matches.");
    }
    assert!(executor.capture.journal_delivery.lock().await.is_empty());
}

#[tokio::test]
async fn thesis_pair_reserves_only_one_reason_and_one_checked_line_for_the_same_asset() {
    for roles in [["reason", "line"], ["line", "reason"]] {
        let temporary = tempfile::tempdir().unwrap();
        let state = seeded_state(&temporary);
        for symbol in ["NVDA", "AMD"] {
            state
                .store
                .seed_followed_listing("loupist-a", symbol, "NASDAQ", None)
                .unwrap();
        }
        let executor = executor_for(&state, bound_capture(Some("user"), "chat-a"));
        let policy = policy(true, true);
        let first = executor
            .stage_journal(&policy, thesis_request("NVDA", roles[0]), "first", false)
            .await
            .unwrap();
        assert_eq!(first["saved_as"], roles[0]);
        if roles[0] == "line" {
            assert!(first["next"].as_str().unwrap().contains("no saved reason"));
        }
        executor.capture.commit_delivery("first").await;
        // Same role, another asset, a review and a line without a check cannot use the extra slot.
        for request in [
            thesis_request("NVDA", roles[0]),
            thesis_request("AMD", roles[1]),
            {
                let mut request = thesis_request("NVDA", "line");
                request.as_object_mut().unwrap().remove("check");
                request
            },
        ] {
            assert!(executor
                .stage_journal(&policy, request, "refused", false)
                .await
                .is_err());
        }
        let second = executor
            .stage_journal(&policy, thesis_request("NVDA", roles[1]), "second", false)
            .await
            .unwrap();
        assert_eq!(second["saved_as"], roles[1]);
        if roles[1] == "line" {
            assert!(!second["next"].as_str().unwrap().contains("no saved reason"));
        }
        executor.capture.commit_delivery("second").await;
        assert!(executor
            .stage_journal(&policy, thesis_request("NVDA", "reason"), "third", false)
            .await
            .is_err());
        let staged = executor.capture.staged_research.lock().await;
        assert!(staged.as_ref().unwrap().journal.is_some());
        assert!(staged.as_ref().unwrap().thesis_pair.is_some());
        assert_eq!(executor.capture.journal_delivery.lock().await.len(), 2);
    }
}

#[tokio::test]
async fn discarded_thesis_deliveries_release_their_slots_and_save_nothing() {
    let temporary = tempfile::tempdir().unwrap();
    let state = seeded_state(&temporary);
    for symbol in ["NVDA", "AMD"] {
        state
            .store
            .seed_followed_listing("loupist-a", symbol, "NASDAQ", None)
            .unwrap();
    }
    let executor = executor_for(&state, bound_capture(Some("user"), "chat-a"));
    let policy = policy(true, true);
    executor
        .stage_journal(&policy, thesis_request("NVDA", "reason"), "first", false)
        .await
        .unwrap();
    executor
        .stage_journal(&policy, thesis_request("NVDA", "line"), "second", false)
        .await
        .unwrap();
    executor.capture.discard_delivery("first").await;
    executor.capture.discard_delivery("second").await;
    assert!(executor.capture.staged_research.lock().await.is_none());
    assert!(executor.capture.journal_delivery.lock().await.is_empty());
    executor
        .stage_journal(
            &policy,
            thesis_request("AMD", "reason"),
            "replacement",
            false,
        )
        .await
        .unwrap();
}
