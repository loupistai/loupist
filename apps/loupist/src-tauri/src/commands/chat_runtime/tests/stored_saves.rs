use super::*;
use crate::commands::chat_runtime::{completion, pending_save, saves};
use crate::store::pending_save as durable;

async fn three_sources(fixture: &PendingMemoryFixture) {
    let mut save_refs = Vec::new();
    for (index, body) in [
        "First delivered notice.",
        "Second delivered notice.",
        "Third delivered notice.",
    ]
    .into_iter()
    .enumerate()
    {
        let capture = fixture
            .stage(ToolMethod::PastedCapture, json!({"text":body}))
            .await;
        let saved=fixture.stage(ToolMethod::SourceSave,json!({"result_ref":capture["result_ref"],"title":"Capacity notice","coverage":"included_full"})).await;
        save_refs.push(saved["saveRef"].clone());
        if index == 1 {
            fixture
                .executor
                .capture
                .staged_sources
                .lock()
                .await
                .last_mut()
                .unwrap()
                .material_role = "invalid".into();
        }
    }
    fixture.stage(ToolMethod::JournalSave,json!({"judgment":"Capacity needs independent confirmation.","sourceReads":[save_refs[1]]})).await;
    fixture.stage(ToolMethod::NoteSave,json!({"workingNote":{"title":"Independent check","markdown":"Check capacity at the next release.","changeSummary":"Started the check"},"sourceReads":[save_refs[0]]})).await;
    let first = fixture
        .stage(
            ToolMethod::PastedCapture,
            json!({"text":"First delivered notice.","publisher":"Field Office"}),
        )
        .await;
    fixture.stage(ToolMethod::SourceSave,json!({"result_ref":first["result_ref"],"title":"Capacity notice","coverage":"included_full"})).await;
}

fn assert_partial(state: &AppState, owner: &str, thread: &str, message: &str) {
    let stored = state
        .store
        .get_chat_in_loupist(owner, thread)
        .unwrap()
        .unwrap();
    let update = stored
        .messages
        .iter()
        .find(|m| m.id == message)
        .unwrap()
        .memory_update
        .as_ref()
        .unwrap();
    assert_eq!(update.skip_reason, None);
    assert_eq!(
        update.changes.iter().filter(|c| c.kind == "Source").count(),
        2
    );
    let refused = update.discarded_memory_items.as_ref().unwrap();
    assert_eq!(refused.len(), 2);
    assert!(update
        .changes
        .iter()
        .any(|c| c.kind == "Research" && c.title == "Independent check"));
    assert!(!update.changes.iter().any(|c| c.kind == "Journal"));
    assert_eq!(refused[0].title, "Capacity notice");
    let source = update
        .changes
        .iter()
        .find(|change| change.kind == "Source")
        .unwrap();
    let reference = source.knowledge.as_ref().unwrap();
    let first = crate::commands::knowledge::source_read(
        state,
        crate::commands::knowledge::KnowledgeSourceReadRequest {
            loupist_id: owner.to_owned(),
            record_id: reference.record_id.clone(),
            revision_id: reference.revision_id.clone(),
            source_id: None,
            span_id: None,
            purpose: "renderer_inspection".into(),
            world_record_id: None,
            world_revision_id: None,
            figure: None,
        },
    )
    .unwrap();
    assert_eq!(
        first.provided.and_then(|p| p.stated_publisher).as_deref(),
        Some("Field Office")
    );
    let db = state.store.lock_loupist(owner).unwrap();
    let records: i64 = db
        .query_row(
            "SELECT count(*) FROM knowledge_records WHERE kind='source' AND owner_loupist_id=?1",
            [owner],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(records, 2);
    let data:String=db.query_row("SELECT data_json FROM app_settings WHERE id GLOB 'save-outcomes/v1/*' AND json_extract(data_json,'$.reply')=?1",[message],|r|r.get(0)).unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&data).unwrap();
    let items = receipt["items"].as_array().unwrap();
    let source_order = items
        .iter()
        .filter(|i| i["kind"] == "source")
        .map(|i| i["outcome"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        source_order,
        ["already_known", "refused", "applied", "applied"]
    );
    assert_eq!(
        items
            .iter()
            .filter(|i| i["kind"] == "source" && i["outcome"] == "refused")
            .count(),
        1
    );
    assert_eq!(
        items
            .iter()
            .filter(|i| i["kind"] == "source" && i["outcome"] == "applied")
            .count(),
        2
    );
    assert!(items
        .iter()
        .any(|i| i["kind"] == "journal_entry" && i["outcome"] == "dependent"));
    assert!(items
        .iter()
        .any(|i| i["kind"] == "note" && i["outcome"] == "applied"));
}

const USER_TEXT: &str = "First delivered notice. Second delivered notice. Third delivered notice. The publisher was Field Office.";

#[tokio::test(start_paused = true)]
async fn live_refuses_one_of_three_with_the_same_display_title() {
    let fixture = PendingMemoryFixture::new(USER_TEXT);
    three_sources(&fixture).await;
    commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "Here are the notices.",
        Some(|| {}),
    )
    .await;
    assert_partial(
        &fixture.executor.state,
        &fixture.chat.loupist_id,
        &fixture.chat.id,
        "settled-reply",
    );
}

pub(super) fn performance() -> ChatPerformanceDto {
    ChatPerformanceDto {
        setup_ms: 0,
        first_text_ms: None,
        answer_text_ms: None,
        generation_ms: 0,
        total_ms: 1,
        session_cache: ChatSessionCacheStatusDto::Cold,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        model_requests: None,
        cost_estimate: None,
    }
}

#[tokio::test]
async fn crash_matrix_reopen_twice() {
    // Independently reopen a real catalog, folder and blob root at each durable boundary.
    for phase in [
        "reservation",
        "failed-t1",
        "reset-at-t1",
        "t1",
        "promoted",
        "failed-t2",
        "lost-success",
    ] {
        let fixture = PendingMemoryFixture::new(USER_TEXT);
        three_sources(&fixture).await;
        let owner = fixture.chat.loupist_id.clone();
        let thread = fixture.chat.id.clone();
        let now = now_ms();
        let mut answer = crate::test_fixtures::chat_message(
            "answer",
            ChatRole::Assistant,
            "Here are the notices.",
        );
        answer.created_at_ms = now;
        answer.performance = Some(performance());
        answer.memory_update = Some(crate::domain::MemoryUpdateResult {
            status: MemoryUpdateStatus::NoChange,
            skip_reason: Some(crate::domain::MemorySaveSkipReason::Interrupted),
            discarded_memory_items: None,
            commit_id: None,
            changes: vec![],
            skipped_kinds: vec![],
            setup: vec![],
        });
        let inputs = pending_save::StagedCommitV1 {
            update_memory: true,
            started_at_ms: now - 1,
            created_at_ms: now,
            user_message_id: Some(USER_MESSAGE.into()),
            sources: fixture.executor.capture.staged_sources.lock().await.clone(),
            research: fixture
                .executor
                .capture
                .staged_research
                .lock()
                .await
                .clone(),
            ..Default::default()
        };
        let state = &fixture.executor.state;
        let witness = durable::capture_witness(&state.store, &owner, now - 1).unwrap();
        let prepared = pending_save::prepare_live(
            state, &thread, &owner, "test-run", &answer, &inputs, &witness,
        )
        .unwrap();
        let mut checkpoint = fixture.chat.clone();
        checkpoint.messages.push(answer.clone());
        checkpoint.updated_at_ms = now;
        if phase == "reset-at-t1" {
            let blobs = knowledge_blobs_for_loupist(state, &owner).unwrap();
            with_assets(state, &owner, true, |tx| {
                let counts = crate::knowledge::memory_reset::preview(tx, &owner)?;
                crate::knowledge::memory_reset::reset(tx, &blobs, &owner, &counts, now)?;
                Ok(())
            })
            .unwrap();
        }
        if phase != "reservation" {
            let stored = state
                .store
                .replace_chat_with(&fixture.chat, &checkpoint, |tx| {
                    assert_eq!(durable::publish(tx, &prepared)?, phase != "reset-at-t1");
                    if phase == "failed-t1" {
                        return Err(crate::store::StoreError::SaveTransactionFailed);
                    }
                    Ok(())
                });
            assert_eq!(stored.is_err(), phase == "failed-t1");
        }
        if matches!(phase, "promoted" | "failed-t2" | "lost-success") {
            let input = pending_save::prepare_replay(state, &prepared.header).unwrap();
            if phase == "failed-t2" {
                state
                    .store
                    .lock_loupist(&owner)
                    .unwrap()
                    .execute_batch(
                        "CREATE TRIGGER fail_receipt BEFORE UPDATE ON chat_sessions WHEN
                     json_extract(NEW.data_json,'$.messages[#-1].memoryUpdate.status')='applied'
                     BEGIN SELECT RAISE(ABORT,'injected final receipt failure'); END",
                    )
                    .unwrap();
                assert!(completion::apply_replay(state, &prepared.header, input).is_err());
                state
                    .store
                    .lock_loupist(&owner)
                    .unwrap()
                    .execute_batch("DROP TRIGGER fail_receipt")
                    .unwrap();
                assert_eq!(source_records(&fixture), 0);
            } else if phase == "lost-success" {
                completion::apply_replay(state, &prepared.header, input).unwrap();
            }
        }
        drop(prepared);
        let PendingMemoryFixture {
            _root, executor, ..
        } = fixture;
        let app = _root.path().join("app");
        executor.state.close_for_restart_test();
        for restart in 0..2 {
            let state = AppState::for_folder_test(app.clone());
            let heads = durable::tickets(&state.store, &owner).unwrap();
            if matches!(phase, "reservation" | "failed-t1") {
                assert!(heads.is_empty());
                let chat = state
                    .store
                    .get_chat_in_loupist(&owner, &thread)
                    .unwrap()
                    .unwrap();
                let [request, stopped] = chat.messages.as_slice() else {
                    panic!("{phase} restart {restart} must recover exactly one stopped reply");
                };
                assert_eq!(request.id, USER_MESSAGE);
                assert_eq!(request.role, ChatRole::User);
                assert_eq!(stopped.role, ChatRole::Assistant);
                assert_eq!(stopped.status, ChatMessageStatus::Aborted);
                assert_eq!(stopped.content, crate::domain::STOPPED_REPLY_CONTENT);
                assert_ne!(stopped.id, answer.id);
                assert!(stopped.memory_update.is_none());
                assert!(stopped.artifact_refs.is_empty());
                let db = state.store.lock_loupist(&owner).unwrap();
                assert_eq!(
                    db.query_row(
                        "SELECT count(*) FROM knowledge_records WHERE owner_loupist_id=?1 AND kind='source'",
                        [&owner],
                        |row| row.get::<_, i64>(0)
                    ).unwrap(),
                    0
                );
            } else if phase == "reset-at-t1" {
                assert!(heads.is_empty());
                let db = state.store.lock_loupist(&owner).unwrap();
                let status = durable::overlays_in(&db, &owner, &thread).unwrap();
                assert_eq!(status["answer"].0, "reset");
                assert_eq!(
                    db.query_row(
                        "SELECT count(*) FROM knowledge_records WHERE kind='source'",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                    0
                );
            } else {
                if restart == 0 && phase != "lost-success" {
                    assert_eq!(heads.len(), 1);
                    // Startup makes an abandoned live ticket due at recovery time.
                    assert_eq!(heads[0].state, durable::SaveState::Pending);
                    let claimed = durable::claim(&state.store, &heads[0], now_ms()).unwrap();
                    let input = pending_save::prepare_replay(&state, &claimed.header).unwrap();
                    completion::apply_replay(&state, &claimed.header, input).unwrap();
                } else {
                    assert!(heads.is_empty());
                }
                assert_partial(&state, &owner, &thread, "answer");
            }
            state.close_for_restart_test();
        }
    }
}

#[tokio::test(start_paused = true)]
async fn writes_revalidate_delivered_basis_for_focus_and_watchlist() {
    let fixture = PendingMemoryFixture::new("Unfollow the company and study its capital spending.");
    let state = &fixture.executor.state;
    let owner = fixture.chat.loupist_id.as_str();
    let row = state
        .store
        .asset_follow_name(
            owner,
            "Example Company",
            None,
            crate::commands::assets::wire::AssetReferenceOrigin::Agent,
            20,
        )
        .unwrap();
    fixture
        .stage(
            ToolMethod::LoupistSetup,
            json!({"focus":"Capital spending","unfollow":[{"asset":row.asset_id}]}),
        )
        .await;
    let reply = commit_test_reply(
        state,
        &fixture.chat,
        &fixture.executor.capture,
        "I reviewed the requested changes.",
        Some(|| {
            state
                .store
                .set_asset_followed(owner, &row.asset_id, None)
                .unwrap();
            // Even the same visible timestamp belongs to a different follow incarnation.
            state
                .store
                .set_asset_followed(owner, &row.asset_id, Some(20))
                .unwrap();
            let mut profile = state.store.get_loupist(owner).unwrap().unwrap();
            profile.focus = "Competing research focus".into();
            state.store.save_loupist(&profile).unwrap();
        }),
    )
    .await;
    let receipt = reply.memory_update.unwrap();
    let skipped = receipt.discarded_memory_items.unwrap();
    assert!(skipped
        .iter()
        .any(|i| i.kind == crate::domain::DiscardedMemoryKind::ResearchFocus));
    assert!(skipped
        .iter()
        .any(|i| i.kind == crate::domain::DiscardedMemoryKind::Watchlist));
    assert!(receipt.setup.is_empty());
    assert_eq!(
        state.store.get_loupist(owner).unwrap().unwrap().focus,
        "Competing research focus"
    );
    assert_eq!(
        state
            .store
            .asset_by_id(owner, &row.asset_id)
            .unwrap()
            .unwrap()
            .followed_at_ms,
        Some(20)
    );
}

#[tokio::test(start_paused = true)]
async fn writes_revalidate_delivered_basis_for_known_and_moved_principles() {
    use crate::knowledge::{principles, PrincipleInput};
    let fixture = PendingMemoryFixture::new(
        "Check operating cash and track capacity before acting on margins.",
    );
    let state = &fixture.executor.state;
    let owner = fixture.policy.loupist_id.as_str();
    let input = |statement: &str| PrincipleInput {
        statement: statement.into(),
        kind: None,
        title: None,
        why: None,
        example: None,
        origin: "settings".into(),
        origin_chat_id: None,
        origin_message_id: None,
    };
    let original = with_assets(state, owner, true, |tx| {
        principles::principle_save(tx, owner, None, None, input("Check liquidity"), 10)
    })
    .unwrap();
    let stable = with_assets(state, owner, true, |tx| {
        principles::principle_save(tx, owner, None, None, input("Check inventories"), 10)
    })
    .unwrap();
    fixture
        .stage(ToolMethod::LensRead, json!({"recordId":stable.record_id}))
        .await;
    fixture
        .stage(ToolMethod::LensRead, json!({"recordId":original.record_id}))
        .await;
    fixture
        .stage(
            ToolMethod::PrincipleSave,
            json!({"statement":"Check operating cash","replaces_record_id":original.record_id}),
        )
        .await;
    fixture
        .stage(
            ToolMethod::PrincipleSave,
            json!({"statement":"Track capacity"}),
        )
        .await;
    let reply = commit_test_reply(
        state,
        &fixture.chat,
        &fixture.executor.capture,
        &format!(
            "Apply [liquidity](lens:{}) and [inventories](lens:{}).",
            original.record_id, stable.record_id
        ),
        Some(|| {
            with_assets(state, owner, true, |tx| {
                principles::principle_save(
                    tx,
                    owner,
                    Some(&original.record_id),
                    Some(&original.revision_id),
                    input("Competing principle"),
                    20,
                )?;
                principles::principle_save(tx, owner, None, None, input("TRACK   CAPACITY"), 20)?;
                Ok(())
            })
            .unwrap();
        }),
    )
    .await;
    let update = reply.memory_update.unwrap();
    assert!(update.changes.is_empty());
    let refused = update.discarded_memory_items.unwrap();
    assert_eq!(refused.len(), 2);
    assert!(refused
        .iter()
        .any(|item| item.kind == crate::domain::DiscardedMemoryKind::LensApplication));
    let db = state.store.lock_loupist(owner).unwrap();
    let json:String=db.query_row("SELECT data_json FROM app_settings WHERE id GLOB 'save-outcomes/v1/*' AND json_extract(data_json,'$.reply')=?1",[reply.id],|r|r.get(0)).unwrap();
    let receipt: Value = serde_json::from_str(&json).unwrap();
    let statuses = receipt["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["kind"] == "principle")
        .map(|i| i["outcome"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(statuses, ["moved", "already_known"]);
    let applications = receipt["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["kind"] == "lens_application")
        .collect::<Vec<_>>();
    assert_eq!(applications.len(), 2);
    assert!(applications
        .iter()
        .any(|item| item["itemRef"] == original.record_id && item["outcome"] == "moved"));
    assert!(applications
        .iter()
        .any(|item| item["itemRef"] == stable.record_id && item["outcome"] == "applied"));
    drop(db);
    with_assets(state, owner, false, |tx| {
        assert_eq!(
            principles::principle_read(tx, owner, &original.record_id)?.statement,
            "Competing principle"
        );
        assert_eq!(principles::principle_list(tx, owner, false)?.len(), 3);
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn pending_save_replays_titled_and_legacy_principles_after_reopen() {
    use crate::knowledge::principles::{principle_read, PrincipleKind};

    let statement = "Check cash collection before trusting revenue growth.";
    let title = "Cash collection";
    let legacy_statement = "Check inventory before projecting margins.";
    let fixture = PendingMemoryFixture::new(&format!("{statement} {legacy_statement}"));
    let titled = fixture
        .stage(
            ToolMethod::PrincipleSave,
            json!({"statement":statement, "kind":"principle", "title":title}),
        )
        .await;
    let legacy = fixture
        .stage(
            ToolMethod::PrincipleSave,
            json!({"statement":legacy_statement}),
        )
        .await;
    let reply = fixture.pending_checkpoint().await;
    let owner = &fixture.chat.loupist_id;
    fixture.executor.state.close_for_restart_test();
    let state = AppState::for_folder_test(fixture._root.path().join("app"));
    saves::run_due(&state, owner, now_ms()).await.unwrap();

    with_assets(&state, owner, false, |tx| {
        let saved = principle_read(tx, owner, titled["recordId"].as_str().unwrap())?;
        assert_eq!(saved.statement, statement);
        assert_eq!(saved.kind, Some(PrincipleKind::Principle));
        assert_eq!(saved.title.as_deref(), Some(title));
        let saved = principle_read(tx, owner, legacy["recordId"].as_str().unwrap())?;
        assert_eq!(saved.statement, legacy_statement);
        assert_eq!((saved.kind, saved.title), (None, None));
        Ok(())
    })
    .unwrap();
    let chat = state.store.get_chat(&fixture.chat.id).unwrap().unwrap();
    let saved = crate::commands::types::chat_dto_with_memory(&state, &chat)
        .unwrap()
        .messages
        .pop()
        .unwrap();
    assert_eq!(saved.id, reply);
    let items = saved.item_outcomes.unwrap();
    assert_eq!(items[0].title, title);
    assert_eq!(items[1].title, legacy_statement);
}

#[tokio::test]
async fn replay_of_an_attested_owner_copy_keeps_sources_and_declines_host_setup() {
    let fixture = PendingMemoryFixture::new("Save the first report. Focus on earnings.");
    let capture = fixture
        .stage(
            ToolMethod::PastedCapture,
            json!({"text":"Save the first report."}),
        )
        .await;
    fixture.stage(ToolMethod::SourceSave,json!({"result_ref":capture["result_ref"],"title":"First report","coverage":"included_full"})).await;
    fixture
        .stage(ToolMethod::LoupistSetup, json!({"focus":"Earnings"}))
        .await;
    fixture.pending_checkpoint().await;
    let state = &fixture.executor.state;
    let owner = &fixture.chat.loupist_id;
    let original_focus = state.store.get_loupist(owner).unwrap().unwrap().focus;
    // The registered copy and the host's independent, exact admission refer
    // to different roots. The proof over the originating turn remains intact.
    assert_eq!(state.store.lock().unwrap().execute(
        "UPDATE main.app_settings SET data_json=json_set(data_json,'$.binding','original-root') WHERE id GLOB 'pending-admission/v1/*'",[],
    ).unwrap(),1);
    let header = durable::tickets(&state.store, owner).unwrap().remove(0);
    let claimed = durable::claim(&state.store, &header, now_ms()).unwrap();
    let prepared = pending_save::prepare_replay(state, &claimed.header).unwrap();
    let applied = completion::apply_replay(state, &claimed.header, prepared)
        .unwrap()
        .unwrap();
    let receipt = applied.message.memory_update.unwrap();
    assert!(receipt
        .changes
        .iter()
        .any(|c| c.kind == "Source" && c.title == "First report"));
    assert!(receipt.setup.is_empty());
    let refused = receipt.discarded_memory_items.unwrap();
    assert_eq!(refused.len(), 1);
    assert_eq!(
        refused[0].kind,
        crate::domain::DiscardedMemoryKind::ResearchFocus
    );
    assert_eq!(
        refused[0].reason,
        Some(crate::domain::MemorySaveSkipReason::PolicyChanged)
    );
    assert_eq!(
        state.store.get_loupist(owner).unwrap().unwrap().focus,
        original_focus
    );
}

#[test]
fn native_save_fixture_has_two_delayed_tickets_and_three_terminal_receipts() {
    let fixture = PendingMemoryFixture::new("Keep this rule.");
    let state = &fixture.executor.state;
    let owner = &fixture.chat.loupist_id;
    let mut authoring = fixture.chat.clone();
    authoring.id = "chat-authoring".into();
    authoring.pi_session_id = uuid::Uuid::new_v4().to_string();
    authoring.messages.push(crate::test_fixtures::chat_message(
        "assistant-authoring",
        ChatRole::Assistant,
        "Reviewed.",
    ));
    state.store.create_chat(&authoring).unwrap();
    pending_save::seed_e2e_pending_save(state, owner).unwrap();
    let tickets = durable::tickets(&state.store, owner).unwrap();
    assert_eq!(
        tickets
            .iter()
            .map(|h| h.message_id.as_str())
            .collect::<Vec<_>>(),
        ["assistant-pending-save", "assistant-discard-save"]
    );
    assert!(tickets.iter().all(|h| h.due_at_ms > now_ms()));
    let chat = state
        .store
        .get_chat_in_loupist(owner, "chat-pending-save")
        .unwrap()
        .unwrap();
    let reply = |id: &str| {
        chat.messages
            .iter()
            .find(|m| m.id == id)
            .unwrap()
            .memory_update
            .as_ref()
            .unwrap()
    };
    assert_eq!(reply("assistant-partial-save").changes.len(), 1);
    assert_eq!(
        reply("assistant-partial-save")
            .discarded_memory_items
            .as_ref()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        reply("assistant-legacy-save").skip_reason,
        Some(crate::domain::MemorySaveSkipReason::Deadline)
    );
    let db = state.store.lock_loupist(owner).unwrap();
    let overlay = durable::overlays_in(&db, owner, &chat.id).unwrap();
    assert_eq!(overlay["assistant-reset-save"].0, "reset");
    assert!(!overlay.contains_key("assistant-legacy-save"));
}
