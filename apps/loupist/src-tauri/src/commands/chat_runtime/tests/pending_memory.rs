use super::*;
#[path = "large_source_save.rs"]
mod large_source_save;
#[path = "pending_actions.rs"]
mod pending_actions;
#[path = "pending_process_death.rs"]
mod pending_process_death;
#[path = "stored_saves.rs"]
mod stored_saves;
use crate::{
    broker::{ToolExecutor as _, ToolMethod, ToolPolicy},
    chat::surface::ChatSurface,
    commands::{assets::with_assets, knowledge::knowledge_blobs_for_loupist},
    domain::{MemoryUpdateChange, MemoryUpdateStatus},
    knowledge::{self, GraphProcessingSettings, KnowledgeResult, KnowledgeWrite},
};
use serde_json::Value;

pub(super) async fn commit_test_reply(
    state: &AppState,
    chat: &crate::domain::ChatSession,
    capture: &ToolCapture,
    content: &str,
    while_pending: Option<impl FnOnce()>,
) -> ChatMessage {
    let wait = while_pending.is_some();
    let loupist = chat.loupist_id.as_str();
    let older = while_pending.as_ref().map(|_| {
        let (control, _) = chat_control_channel();
        state
            .register_chat_run("older".into(), loupist.into(), "older-chat".into(), control)
            .unwrap()
    });
    let (control, _) = chat_control_channel();
    let _run = state
        .register_chat_run("settled".into(), loupist.into(), chat.id.clone(), control)
        .unwrap();
    assert!(state
        .claim_run_completion("settled", RunKind::Chat)
        .unwrap());
    let pending = Arc::new(tokio::sync::Notify::new());
    let queued = pending.clone();
    let host_summary = Arc::new(std::sync::Mutex::new(None));
    let emitted_summary = host_summary.clone();
    // An interactive reply's stream ends with its stored answer while the
    // save waits on its own; another reply's stream reports the wait itself.
    let sink = ChatEventSink::new(move |event| {
        if let ChatStreamEvent::Completed {
            host_composed: true,
            final_text,
            ..
        } = &event
        {
            assert!(emitted_summary
                .lock()
                .unwrap()
                .replace(final_text.clone())
                .is_none());
        }
        if matches!(
            event,
            ChatStreamEvent::Saving {
                waiting_for_other_chat: true,
                ..
            } | ChatStreamEvent::Completed { .. }
        ) {
            queued.notify_one();
        }
        Ok(())
    });
    let reply = TerminalReply {
        state,
        on_event: &sink,
        run_id: "settled",
        loupist_id: loupist,
        thread_id: &chat.id,
        message_id: "settled-reply",
        memory_revision: &None,
        harness: &crate::agent_harness::snapshot("chat", &[], &[]).unwrap(),
    };
    let mut progress = ChatProgressProjection::new(now_ms());
    let mut failure = None;
    let model = execution_model();
    let title = String::new();
    let mut save = Box::pin(tokio::time::timeout(
        Duration::from_secs(660),
        completion::commit_completed_turn(completion::CompletedTurn {
            reply: &reply,
            task_loupist_id: loupist,
            execution_model: &model,
            capture,
            runtime_settled: true,
            save_started_at_ms: now_ms(),
            progress: &mut progress,
            failure: &mut failure,
            content: content.into(),
            instructions: Vec::new(),
            sealed_cache: None,
            task_pins: &[],
            task_update_memory: true,
            should_generate_title: false,
            fallback_title: &title,
            chat_started_at: Instant::now(),
            setup_ms: 0,
            first_text_ms: None,
            answer_text_ms: None,
            generation_ms: None,
            resumed: false,
            token_usage: AssistantTokenUsage::default(),
        }),
    ));
    if let (Some(reader), Some(while_pending)) = (older, while_pending) {
        tokio::select! {
            _ = pending.notified() => {}
            _ = &mut save => panic!("save finished before the older reader drained"),
        }
        tokio::time::advance(Duration::from_secs(599)).await;
        while_pending();
        drop(reader);
    }
    let _ = save.await.expect("the test reply should finish saving");
    let persisted = state.store.get_chat(&chat.id).unwrap().unwrap();
    let message = persisted
        .messages
        .into_iter()
        .find(|message| message.id == reply.message_id)
        .expect("the completed reply should still be stored");
    if message.host_composed {
        assert_eq!(
            host_summary.lock().unwrap().as_deref(),
            Some(message.content.as_str())
        );
    }
    let activity = message
        .progress
        .as_ref()
        .and_then(|progress| progress.save_activity.as_ref())
        .expect("the completed reply should have save progress");
    assert!(activity.finished_at_ms.is_some());
    assert_eq!(activity.waited_ms, if wait { 599_000 } else { 0 });
    message
}

const MATERIAL: &str = "The manufacturer published a new capacity estimate.";
const USER_MESSAGE: &str = "save-request";

struct PendingMemoryFixture {
    _root: tempfile::TempDir,
    chat: crate::domain::ChatSession,
    executor: AppToolExecutor,
    policy: ToolPolicy,
}

impl PendingMemoryFixture {
    fn new(user_text: &str) -> Self {
        Self::for_surface(user_text, ChatSurface::Session)
    }

    fn for_surface(user_text: &str, surface: ChatSurface) -> Self {
        use crate::commands::tests::{chat, profile, seed_profile};

        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let profile = profile("pending-memory", &root.path().join("workspace"), 1);
        seed_profile(&state.store, &profile);
        let thread_id = if surface.is_bot() {
            crate::chat::home::home_thread_id(&profile.id)
        } else {
            "pending-chat".into()
        };
        let mut chat = chat(&thread_id, &profile.id, 1);
        chat.messages.push(crate::test_fixtures::chat_message(
            USER_MESSAGE,
            ChatRole::User,
            user_text,
        ));
        state.store.create_chat(&chat).unwrap();
        let policy = ToolPolicy {
            loupist_id: profile.id.clone(),
            session_id: chat.id.clone(),
            use_memory: true,
            propose_memory_updates: true,
            memory_proposal_budget: 4,
            as_of: None,
            display_currency: None,
        };
        let mut capture = ToolCapture::for_chat("settled-reply".into());
        capture.reset_witness = Some(
            crate::store::pending_save::capture_witness(&state.store, &profile.id, now_ms())
                .unwrap(),
        );
        capture.bound_chat_id = Some(chat.id.clone());
        capture.principle_user_message_id = Some(USER_MESSAGE.into());
        capture.surface = Some(surface);
        let executor = AppToolExecutor {
            state,
            capture: Arc::new(capture),
            loupist_id: profile.id,
            capability_ids: Default::default(),
        };
        Self {
            _root: root,
            chat,
            executor,
            policy,
        }
    }

    async fn stage(&self, method: ToolMethod, arguments: Value) -> Value {
        self.executor
            .execute(&self.policy, method, arguments)
            .await
            .unwrap()
    }

    fn enable_graph_capture(&self) {
        let loupist = &self.policy.loupist_id;
        with_assets(&self.executor.state, loupist, true, |tx| {
            knowledge::store_settings(
                tx,
                loupist,
                &GraphProcessingSettings {
                    enrichment_enabled: true,
                    paused: true,
                    helper_provider: Some("openai".into()),
                    helper_model: Some("fixture-model".into()),
                    ..Default::default()
                },
            )
        })
        .unwrap();
    }

    async fn pending_checkpoint(&self) -> String {
        use crate::commands::chat_runtime::pending_save;
        use crate::store::pending_save as tickets;
        let now = now_ms();
        let chat = &self.chat;
        let state = &self.executor.state;
        let mut answer = crate::test_fixtures::chat_message(
            "saved-reply",
            ChatRole::Assistant,
            "Here are the reports.",
        );
        answer.created_at_ms = now;
        answer.performance = Some(stored_saves::performance());
        answer.memory_update = Some(crate::domain::MemoryUpdateResult {
            status: MemoryUpdateStatus::NoChange,
            skip_reason: Some(crate::domain::MemorySaveSkipReason::Interrupted),
            discarded_memory_items: None,
            commit_id: None,
            changes: vec![],
            skipped_kinds: vec![],
            setup: vec![],
        });
        let plan = pending_save::StagedCommitV1 {
            sources: self.executor.capture.staged_sources.lock().await.clone(),
            principles: self.executor.capture.staged_principles.lock().await.clone(),
            setup: self.executor.capture.staged_setup.lock().await.clone(),
            user_message_id: Some(USER_MESSAGE.into()),
            surface: Some(ChatSurface::Session),
            update_memory: true,
            started_at_ms: now - 1,
            created_at_ms: now,
            ..Default::default()
        };
        let witness = tickets::capture_witness(&state.store, &chat.loupist_id, now - 1).unwrap();
        let stage = pending_save::prepare_live(
            state,
            &chat.id,
            &chat.loupist_id,
            "original",
            &answer,
            &plan,
            &witness,
        )
        .unwrap();
        let mut saved = chat.clone();
        saved.updated_at_ms = now;
        saved.messages.push(answer.clone());
        state
            .store
            .replace_chat_with(chat, &saved, |tx| tickets::publish(tx, &stage).map(|_| ()))
            .unwrap();
        tickets::mark_pending(&state.store, &stage.header, now, false).unwrap();
        answer.id
    }

    async fn stage_source(&self) -> Value {
        let pasted = self
            .stage(ToolMethod::PastedCapture, json!({"text": MATERIAL}))
            .await;
        self.stage(ToolMethod::SourceSave, json!({
            "result_ref": pasted["result_ref"], "title": "Capacity notice", "coverage": "included_full",
        })).await["saveRef"].clone()
    }

    async fn finish(&self, kind: &str) -> MemoryUpdateChange {
        let message = commit_test_reply(
            &self.executor.state,
            &self.chat,
            &self.executor.capture,
            "I kept what you asked for.",
            Some(|| {}),
        )
        .await;
        let update = message.memory_update.unwrap();
        assert_eq!(update.status, MemoryUpdateStatus::Applied, "{update:?}");
        assert!(update.discarded_memory_items.is_none());
        let mut changes = update
            .changes
            .into_iter()
            .filter(|change| change.kind == kind);
        let change = changes.next().unwrap();
        assert!(changes.next().is_none());
        change
    }

    fn read(
        &self,
        verify: impl FnOnce(&rusqlite::Transaction<'_>, KnowledgeWrite<'_>, &str) -> KnowledgeResult<()>,
    ) {
        let state = &self.executor.state;
        let loupist = &self.policy.loupist_id;
        let blobs = knowledge_blobs_for_loupist(state, loupist).unwrap();
        with_assets(state, loupist, false, |tx| {
            verify(tx, KnowledgeWrite::bind(tx, &blobs), loupist)
        })
        .unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn an_explicit_bot_memory_edit_waits_for_the_older_reader() {
    let fixture = PendingMemoryFixture::for_surface("Please keep answers short.", ChatSurface::Bot);
    fixture
        .stage(
            ToolMethod::BotMemory,
            json!({"changes": [
                {"action": "remember", "kind": "preference", "text": "Keep answers short"}
            ]}),
        )
        .await;
    let state = &fixture.executor.state;
    let chat = &fixture.chat;
    let reply = commit_test_reply(
        state,
        chat,
        &fixture.executor.capture,
        "Will do.",
        Some(|| {
            let waiting = state.store.get_chat(&chat.id).unwrap().unwrap();
            assert!(waiting.bot_memory.unreviewed.is_empty());
        }),
    )
    .await;
    assert!(reply.memory_update.unwrap().skip_reason.is_none());
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    let context = crate::chat::bot_memory::context(&stored, None);
    assert_eq!(context.block["entries"][0]["text"], "Keep answers short");
}

#[tokio::test(start_paused = true)]
async fn a_staged_bot_hand_off_waits_for_the_older_reader() {
    use crate::chat::handoff::{self, HandoffRequest, HandoffRun, StagedHandoff};

    let fixture =
        PendingMemoryFixture::for_surface("Compare these manufacturers.", ChatSurface::Bot);
    let capture = &fixture.executor.capture;
    capture
        .research_handoffs
        .lock()
        .await
        .reserve(
            StagedHandoff {
                request: HandoffRequest::parse(&json!({
                    "title": "Manufacturer comparison",
                    "question": "Compare these manufacturers.",
                    "requestKey": "manufacturers"
                }))
                .unwrap(),
                run: HandoffRun {
                    model_profile_id: "fixture".into(),
                    thinking_level: "medium".into(),
                    run_options: Default::default(),
                    use_memory: true,
                    update_memory: true,
                },
            },
            "fixture-delivery",
        )
        .unwrap();
    capture
        .research_handoffs
        .lock()
        .await
        .settle("fixture-delivery", true);

    let state = &fixture.executor.state;
    let chat = &fixture.chat;
    let owner = &chat.loupist_id;
    let earlier =
        handoff::commit_standalone(state, owner, &handoff::staged_fixture("earlier")).unwrap();
    let (earlier_run, _) = handoff::claim_fixture(state, &earlier, "earlier-handoff");
    let reply = commit_test_reply(
        state,
        chat,
        capture,
        "I opened a session.",
        Some(|| {
            let handoffs = handoff::list(state, owner).unwrap();
            assert_eq!(handoffs.len(), 1);
            assert_eq!(handoffs[0].id, earlier.id);

            // A result for an earlier session can reach Bot while this reply's
            // save is still waiting for the older reader.
            handoff::finish_done_fixture(state, owner, &earlier.id, None).unwrap();
            drop(earlier_run);
            assert_eq!(
                crate::chat::home::deliver_finished_runs(state, owner).unwrap(),
                1
            );
            assert_eq!(
                crate::chat::home::deliver_finished_runs(state, owner).unwrap(),
                0
            );
            let posted = state.store.get_chat(&chat.id).unwrap().unwrap();
            let last = posted.messages.last().unwrap();
            assert_eq!(last.handoff.as_ref().unwrap().handoff_id, earlier.id);
            assert!(last.progress.is_none());
        }),
    )
    .await;
    let handoffs = handoff::list(state, owner).unwrap();
    assert_eq!(handoffs.len(), 2);
    let current = handoffs
        .iter()
        .find(|handoff| handoff.id != earlier.id)
        .unwrap();
    assert_eq!(reply.research_sessions.len(), 1);
    assert_eq!(reply.research_sessions[0].chat_id, current.chat_id);
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    let reply_at = stored
        .messages
        .iter()
        .position(|message| message.id == reply.id)
        .unwrap();
    let earlier_posts = stored.messages[reply_at + 1..].iter().filter(|message| {
        message
            .handoff
            .as_ref()
            .is_some_and(|handoff| handoff.handoff_id == earlier.id)
    });
    assert_eq!(earlier_posts.count(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_pending_save_keeps_the_source_bytes() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.stage_source().await;
    let change = fixture.finish("Source").await;
    let target = change.knowledge.unwrap();
    fixture.read(|_, write, _| {
        let (bytes, _) = write.read_revision_span_bytes(
            &target.record_id,
            target.span_id.as_deref().unwrap(),
            &crate::util::sha256(MATERIAL.as_bytes()),
        )?;
        assert_eq!(bytes, MATERIAL.as_bytes());
        Ok(())
    });
}

#[tokio::test(start_paused = true)]
async fn a_pending_save_keeps_a_lens_section() {
    let fixture =
        PendingMemoryFixture::new("Keep this method. Compare design and operating capacity.");
    fixture.stage(ToolMethod::LensFile, json!({
        "pages": [{
            "page": {"create": {"kind": "method", "title": "Capacity checks"}},
            "ops": [
                {"op": "put", "key": "steps", "heading": "Steps", "markdown": "Compare design and operating capacity.", "basis": {"refs": [{"said": true}]}},
                {"op": "summary", "text": "Check capacity by comparing its design and operating figures.", "said": true}
            ]
        }],
        "rationale": "Keep the comparison method."
    })).await;
    let change = fixture.finish("Lens").await;
    fixture.read(|_, write, loupist| {
        let page = write.read_page(loupist, &change.record_id)?;
        assert_eq!(page.title, "Capacity checks");
        assert_eq!(
            page.body.summary(),
            "Check capacity by comparing its design and operating figures."
        );
        assert_eq!(page.body.sections()[0].heading, "Steps");
        Ok(())
    });
}

#[tokio::test(start_paused = true)]
async fn a_pending_save_keeps_a_journal_entry() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    let source = fixture.stage_source().await;
    let judgment = "Treat the capacity increase as provisional.";
    fixture
        .stage(
            ToolMethod::JournalSave,
            json!({"judgment": judgment, "sourceReads": [source]}),
        )
        .await;
    let change = fixture.finish("Journal").await;
    fixture.read(|_, write, loupist| {
        assert_eq!(
            write.get_journal(loupist, &change.record_id)?.judgment,
            judgment
        );
        Ok(())
    });
}

#[tokio::test(start_paused = true)]
async fn a_pending_save_keeps_a_working_note() {
    let fixture = PendingMemoryFixture::new("Keep a note about checking operating capacity.");
    let markdown = "Check operating capacity against the next filing.";
    fixture.stage(ToolMethod::NoteSave, json!({
        "workingNote": {"title":"Capacity check","markdown":markdown,"changeSummary":"Started the capacity check"}
    })).await;
    let change = fixture.finish("Research").await;
    fixture.read(|_, write, loupist| {
        assert_eq!(
            write
                .read_working_note(loupist, &change.record_id)?
                .markdown,
            markdown
        );
        Ok(())
    });
}

#[tokio::test(start_paused = true)]
async fn a_pending_save_keeps_the_world_enqueue() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.enable_graph_capture();
    fixture.stage_source().await;
    let change = fixture.finish("Source").await;
    fixture.read(|tx, _, loupist| {
        let job = knowledge::get_job(tx, loupist, &change.world_job_id.unwrap())?;
        assert_eq!(job.status, "paused_budget");
        assert_eq!(
            job.document.source_binding.unwrap().source_record_id,
            change.knowledge.unwrap().record_id
        );
        Ok(())
    });
}

#[tokio::test(start_paused = true)]
async fn replay_shares_world_context_only_across_released_source_items() {
    use crate::{commands::chat_runtime::pending_save, store::pending_save as tickets};

    const REFUSED: &str = "This Source must roll back after its World is created.";
    const TEXT: [&str; 2] = [MATERIAL, "The carrier signed another transport contract."];
    const PRICE: &str = "date,symbol,open,close\n2025-01-02,ABC,20,21\n";

    for (price, rollback_first) in [(false, false), (true, false), (true, true)] {
        let fixture = PendingMemoryFixture::new(MATERIAL);
        fixture.enable_graph_capture();
        fixture.stage_source().await;
        let state = &fixture.executor.state;
        let owner = &fixture.chat.loupist_id;
        {
            let mut staged = fixture.executor.capture.staged_sources.lock().await;
            let template = staged.pop().unwrap();
            let file = |name: &str, bytes: &str, media_type: &str| {
                crate::commands::tool_executor::StagedSource {
                    source_class: knowledge::SourceClass::UserFile,
                    title: name.into(),
                    bytes: bytes.as_bytes().into(),
                    media_type: media_type.into(),
                    origin: format!("reports/{name}"),
                    request_ref: format!("save-{name}"),
                    result_ref: format!("file-{name}"),
                    provider_identity: "local_file".into(),
                    document_id: name.into(),
                    provided: None,
                    ..template.clone()
                }
            };
            if rollback_first {
                staged.push(file("refused.txt", REFUSED, "text/plain"));
            }
            if price {
                staged.push(file("prices.csv", PRICE, "text/csv"));
            }
            staged.push(file("first.txt", TEXT[0], "text/plain"));
            staged.push(file("second.txt", TEXT[1], "text/plain"));
        }
        if rollback_first {
            // The first item has retained bytes and sealed an empty World by
            // the time its missing job makes the item roll back.
            with_assets(state, owner, true, |tx| {
                tx.execute_batch(
                    "CREATE TRIGGER refuse_first_source_job BEFORE INSERT ON knowledge_graph_outbox
                     WHEN json_extract(NEW.payload_json,'$.body') LIKE 'This Source must roll back%'
                     BEGIN SELECT RAISE(IGNORE); END;",
                )?;
                Ok(())
            })
            .unwrap();
        }

        let reply = fixture.pending_checkpoint().await;
        let pending = tickets::tickets(&state.store, owner).unwrap();
        let [ticket] = pending.as_slice() else {
            panic!("expected one pending reply")
        };
        let claim = tickets::claim(&state.store, ticket, ticket.due_at_ms).unwrap();
        let prepared = pending_save::prepare_replay(state, &claim.header).unwrap();
        let (saved, counts) = knowledge::measure_enqueue_reads(|| {
            completion::apply_replay(state, &claim.header, prepared)
        });
        let saved = saved.unwrap().unwrap();
        assert_eq!(saved.message.id, reply);
        let update = saved.message.memory_update.unwrap();
        let expected = 2 + usize::from(price);
        assert_eq!(update.changes.len(), expected);
        assert_eq!(source_records(&fixture), expected as i64);
        assert_eq!(
            counts,
            (
                expected + usize::from(rollback_first),
                1 + usize::from(rollback_first)
            )
        );
        assert_eq!(
            update.discarded_memory_items.unwrap_or_default().len(),
            usize::from(rollback_first)
        );
        fixture.read(|tx, write, owner| {
            let jobs = knowledge::list_jobs(tx, owner)?;
            assert_eq!(jobs.len(), expected);
            let world = jobs.first().unwrap().world_record_id.as_str();
            let revision = jobs.first().unwrap().world_revision_id.as_str();
            assert!(jobs
                .iter()
                .all(|job| job.world_record_id == world && job.world_revision_id == revision));
            for (index, change) in update.changes.iter().enumerate() {
                let job = knowledge::get_job(tx, owner, change.world_job_id.as_ref().unwrap())?;
                let input = if price && index == 0 {
                    PRICE
                } else {
                    TEXT[index - usize::from(price)]
                };
                if price && index == 0 {
                    assert_eq!(job.status, "price_data");
                    assert_eq!(job.document.extraction.max_llm_calls, 0);
                    assert!(job.document.body.is_empty());
                } else {
                    assert_eq!(job.status, "paused_budget");
                    assert_eq!(job.document.body, input);
                }
                let binding = job.document.source_binding.unwrap();
                let reference = change.knowledge.as_ref().unwrap();
                assert_eq!(binding.source_record_id, reference.record_id);
                assert_eq!(binding.source_revision_id, reference.revision_id);
                assert_eq!(
                    binding.payload_digest,
                    crate::util::sha256(input.as_bytes())
                );
                let (bytes, _) = write.read_revision_span_bytes(
                    &binding.source_record_id,
                    &binding.span_id,
                    &binding.payload_digest,
                )?;
                assert_eq!(bytes, input.as_bytes());
            }
            Ok(())
        });
    }
}

#[tokio::test(start_paused = true)]
async fn a_late_dont_save_keeps_the_answer_without_a_lens_delivery_or_source() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    let state = &fixture.executor.state;
    let owner = &fixture.chat.loupist_id;
    let capture = &fixture.executor.capture;
    let lens =
        crate::commands::knowledge::file_test_perspective(state, owner, "Compare capacity units.");
    fixture
        .stage(ToolMethod::LensRead, json!({"recordId":lens}))
        .await;
    assert!(capture
        .staged_reads
        .lock()
        .await
        .iter()
        .any(|read| read.record_id == lens));
    fixture.stage_source().await;
    capture
        .turn_taint
        .mark("test-connection", "Test connection", true);

    let message = commit_test_reply(
        state,
        &fixture.chat,
        capture,
        "Here is the notice.",
        None::<fn()>,
    )
    .await;
    assert_eq!(message.content, "Here is the notice.");
    assert!(message.lens_receipts.is_empty());
    assert_eq!(source_records(&fixture), 0);
    assert!(
        crate::commands::knowledge::memory_usage::usage(state, owner)
            .unwrap()
            .is_empty()
    );
    let db = state.store.lock_loupist(owner).unwrap();
    assert!(
        crate::store::pending_save::overlays_in(&db, owner, &fixture.chat.id)
            .unwrap()
            .is_empty()
    );
}

/// A research reply may keep every Source its budget admits and file several
/// Lens pages. The receipt listing them must not refuse the turn's whole save.
#[tokio::test(start_paused = true)]
async fn a_reply_at_the_source_limit_and_with_three_lens_pages_saves_them_all() {
    let source_limit = crate::broker::MAX_CHAT_TURN_SOURCES as usize;
    let notices = (1..=source_limit)
        .map(|index| format!("Notice {index}: the maker revised capacity line {index}."))
        .collect::<Vec<_>>();
    let fixture = PendingMemoryFixture::new(&format!(
        "Keep these methods and notices.\n{}",
        notices.join("\n")
    ));
    for (index, notice) in notices.iter().enumerate() {
        let pasted = fixture
            .stage(ToolMethod::PastedCapture, json!({"text": notice}))
            .await;
        fixture.stage(ToolMethod::SourceSave, json!({
            "result_ref": pasted["result_ref"], "title": format!("Capacity notice {}", index + 1), "coverage": "included_full",
        })).await;
    }
    let pages = ["Capacity checks", "Utilization checks", "Inventory checks"].map(|title| json!({
        "page": {"create": {"kind": "method", "title": title}},
        "ops": [
            {"op": "put", "key": "steps", "heading": "Steps", "markdown": "Compare design and operating capacity.", "basis": {"refs": [{"said": true}]}},
            {"op": "summary", "text": format!("{title} compare design and operating figures."), "said": true}
        ]
    }));
    fixture
        .stage(
            ToolMethod::LensFile,
            json!({"pages": pages, "rationale": "Keep the comparison methods."}),
        )
        .await;
    let message = commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "I kept the notices and filed three methods.",
        Some(|| {}),
    )
    .await;
    let update = message.memory_update.unwrap();
    assert_eq!(update.skip_reason, None, "{update:?}");
    assert_eq!(update.status, MemoryUpdateStatus::Applied);
    let count = |kind: &str| {
        update
            .changes
            .iter()
            .filter(|change| change.kind == kind)
            .count()
    };
    assert_eq!(count("Source"), source_limit);
    assert_eq!(source_records(&fixture), source_limit as i64);
    assert_eq!(count("Lens"), 3);
}

/// Another writer, such as a World publication, holds the Loupist's store for
/// `hold` from the moment the save waits, then lets go.
fn hold_the_store<'h>(
    fixture: &PendingMemoryFixture,
    hold: Duration,
    holder: &'h std::cell::RefCell<Option<std::thread::JoinHandle<()>>>,
) -> impl FnOnce() + 'h {
    let state = fixture.executor.state.clone();
    let loupist = fixture.policy.loupist_id.clone();
    move || {
        let (locked, store_held) = std::sync::mpsc::channel();
        *holder.borrow_mut() = Some(std::thread::spawn(move || {
            let _connection = state.store.lock_loupist(&loupist).unwrap();
            locked.send(()).unwrap();
            std::thread::sleep(hold);
        }));
        store_held.recv().unwrap();
    }
}

fn source_records(fixture: &PendingMemoryFixture) -> i64 {
    let mut count = 0;
    fixture.read(|tx, _, loupist| {
        count = tx.query_row(
            "SELECT COUNT(*) FROM knowledge_records WHERE owner_loupist_id = ?1 AND kind = 'source'",
            [loupist],
            |row| row.get(0),
        )?;
        Ok(())
    });
    count
}

/// A save whose store stays busy through every retry says so, rather than only
/// that saving failed, and lists what it did not keep.
#[tokio::test(start_paused = true)]
async fn a_save_behind_a_store_busy_past_every_retry_names_the_cause() {
    use crate::{commands::chat_runtime::pending_save, store::pending_save as tickets};

    crate::store::TEST_SAVE_BUDGET.set(Some(Duration::from_secs(1)));
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.stage_source().await;
    let holder = std::cell::RefCell::new(None);
    // Three attempts of a second each; the skipped receipt is written after.
    let message = commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "I kept the notice.",
        Some(hold_the_store(
            &fixture,
            Duration::from_millis(3_500),
            &holder,
        )),
    )
    .await;
    holder.into_inner().unwrap().join().unwrap();
    let update = message.memory_update.unwrap();
    assert_eq!(
        update.skip_reason,
        Some(crate::domain::MemorySaveSkipReason::StoreBusy)
    );
    assert_eq!(
        update.discarded_memory_items.unwrap()[0].title,
        "Capacity notice"
    );
    assert_eq!(source_records(&fixture), 0);

    // All live attempts rolled back. The original admitted Source can still land once.
    crate::store::TEST_SAVE_BUDGET.set(None);
    let state = &fixture.executor.state;
    let owner = &fixture.chat.loupist_id;
    let pending = tickets::tickets(&state.store, owner).unwrap();
    let [ticket] = pending.as_slice() else {
        panic!("the exhausted save must keep its one ticket");
    };
    assert_eq!(ticket.message_id, message.id);
    assert_eq!(ticket.state, tickets::SaveState::Pending);
    let claim = tickets::claim(&state.store, ticket, ticket.due_at_ms).unwrap();
    let input = pending_save::prepare_replay(state, &claim.header).unwrap();
    let saved = completion::apply_replay(state, &claim.header, input)
        .unwrap()
        .unwrap();
    assert_eq!(saved.message.id, message.id);
    assert_eq!(
        saved.message.memory_update.unwrap().status,
        MemoryUpdateStatus::Applied
    );
    assert_eq!(source_records(&fixture), 1);
    assert!(tickets::tickets(&state.store, owner).unwrap().is_empty());
    assert!(tickets::claim(&state.store, ticket, ticket.due_at_ms).is_err());
}

#[tokio::test(start_paused = true)]
async fn a_save_behind_a_busy_store_saves_on_a_retry_and_only_once() {
    crate::store::TEST_SAVE_BUDGET.set(Some(Duration::from_secs(1)));
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.stage_source().await;
    let holder = std::cell::RefCell::new(None);
    let message = commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "I kept the notice.",
        Some(hold_the_store(
            &fixture,
            Duration::from_millis(1_500),
            &holder,
        )),
    )
    .await;
    holder.into_inner().unwrap().join().unwrap();
    let update = message.memory_update.unwrap();
    assert_eq!(update.skip_reason, None, "{update:?}");
    assert_eq!(update.status, MemoryUpdateStatus::Applied);
    assert!(update.discarded_memory_items.is_none());
    assert_eq!(
        update
            .changes
            .iter()
            .filter(|change| change.kind == "Source")
            .count(),
        1
    );
    assert_eq!(source_records(&fixture), 1);
}

/// One refused item does not lose the others: its stage is left out, the rest
/// saves, and the receipt names what was not kept and why.
#[tokio::test(start_paused = true)]
async fn one_refused_item_is_left_out_and_the_rest_of_the_turn_saves() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.stage_source().await;
    fixture
        .stage(
            ToolMethod::LensFile,
            json!({"pages": [{
                "page": {"create": {"kind": "method", "title": "Capacity checks"}},
                "ops": [
                    {"op": "put", "key": "steps", "heading": "Steps", "markdown": "Compare design and operating capacity.", "basis": {"refs": [{"said": true}]}},
                    {"op": "summary", "text": "Capacity checks compare design and operating figures.", "said": true}
                ]
            }], "rationale": "Keep the capacity method."}),
        )
        .await;
    // A principle edit naming a revision that does not exist is refused.
    fixture
        .executor
        .capture
        .staged_principles
        .lock()
        .await
        .push(stale_principle_edit("Check cash flow in both years".into()));
    let message = commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "I kept the notice and the principle.",
        Some(|| {}),
    )
    .await;
    let update = message.memory_update.unwrap();
    assert_eq!(update.skip_reason, None, "{update:?}");
    assert_eq!(update.status, MemoryUpdateStatus::Applied);
    assert_eq!(
        update
            .changes
            .iter()
            .map(|change| change.kind.as_str())
            .collect::<Vec<_>>(),
        ["Source", "Lens"]
    );
    let left_out = update.discarded_memory_items.unwrap();
    assert_eq!(left_out.len(), 1, "{left_out:?}");
    assert_eq!(
        left_out[0].kind,
        crate::domain::DiscardedMemoryKind::Principle
    );
    assert_eq!(
        left_out[0].reason,
        Some(crate::domain::MemorySaveSkipReason::Invalid)
    );
    assert_eq!(source_records(&fixture), 1);
}

fn stale_principle_edit(statement: String) -> crate::commands::tool_executor::StagedPrinciple {
    crate::commands::tool_executor::StagedPrinciple {
        ack_ref: None,
        record_id: format!("rec_{}", uuid::Uuid::new_v4().simple()),
        expected_revision_id: Some(format!("rev_{}", uuid::Uuid::new_v4().simple())),
        input: crate::knowledge::PrincipleInput {
            kind: None,
            title: None,
            statement,
            why: None,
            example: None,
            origin: "settings".into(),
            origin_chat_id: None,
            origin_message_id: None,
        },
    }
}

#[tokio::test(start_paused = true)]
async fn completion_counts_all_thirty_three_refusals_with_bounded_receipt_details() {
    let mut fixture = PendingMemoryFixture::new("Save the capacity note and revise my rules.");
    Arc::get_mut(&mut fixture.executor.capture)
        .unwrap()
        .interface_locale = Some(crate::agent_harness::interface::InterfaceLocale::English);
    fixture
        .stage(
            ToolMethod::NoteSave,
            json!({"workingNote": {
                "title": "Capacity checks",
                "markdown": "Compare design and operating capacity.",
                "changeSummary": "Kept the capacity checks."
            }}),
        )
        .await;
    fixture
        .executor
        .capture
        .staged_principles
        .lock()
        .await
        .extend((1..=33).map(|index| stale_principle_edit(format!("Refused rule {index}"))));

    let message = commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "",
        None::<fn()>,
    )
    .await;
    assert!(message.host_composed);
    assert_eq!(
        message.content,
        "Saved \"Capacity checks\". 33 items could not be saved."
    );
    let update = message.memory_update.unwrap();
    assert_eq!(update.status, MemoryUpdateStatus::Applied);
    assert_eq!(update.changes.len(), 1);
    assert_eq!(
        update.discarded_memory_items.unwrap().len(),
        crate::domain::MAX_DISCARDED_MEMORY_ITEMS
    );
}
