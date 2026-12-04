use super::*;
use crate::{
    commands::chat_runtime::ChatAdmission,
    runs::coordinator::RunKind,
    test_fixtures::{chat_message, create_folder_loupist},
};

const OWNER: &str = "bot-inbox-test";

fn fixture() -> (tempfile::TempDir, AppState) {
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(root.path().join("app"));
    create_folder_loupist(&state.store, OWNER, &root.path().join("workspace"));
    (root, state)
}

fn submit_for(state: &AppState, owner: &str, id: &str) -> BotInboxItem {
    let turn: ChatSendRequest = serde_json::from_value(serde_json::json!({
        "run_id": "", "loupist_id": owner, "thread_id": super::super::home::home_thread_id(owner),
        "prompt": "Same prompt", "use_memory": false, "update_memory": false,
        "as_of": "2025-06-20", "model_profile_id": "fixture", "thinking_level": "high",
        "run_options": {"effort":"careful"}, "attachments": [],
        "pins": [{"kind":"source","recordId":"rec-report","revisionId":"rev-exact",
            "objectId":"report","label":"Report","spanId":"span"}],
    }))
    .unwrap();
    enqueue(
        state,
        id,
        "fingerprint",
        Submission {
            preview: BotInboxPreview {
                prompt: turn.prompt.clone(),
                attachments: vec![BotInboxAttachment {
                    filename: "table.csv".into(),
                    media_type: "text/csv".into(),
                    size_bytes: 4,
                }],
                as_of: turn.as_of.clone(),
                use_memory: turn.use_memory,
                update_memory: turn.update_memory,
                model_profile_id: turn.model_profile_id.clone(),
                pins: turn.pins.clone(),
                selected_artifact: None,
            },
            turn,
            attachments: vec![b"a,1\n".to_vec()],
            branch: None,
        },
    )
    .unwrap()
}

fn claim_for(
    state: &AppState,
    item: &BotInboxItem,
    run: &str,
) -> (Claim, ChatSendRequest, BotInboxItem) {
    claim(state, OWNER, item.seq, run.into()).unwrap().unwrap()
}

fn blob_count(state: &AppState) -> i64 {
    let db = state.store.lock().unwrap();
    db.query_row("SELECT count(*) FROM bot_inbox_attachments", [], |r| {
        r.get(0)
    })
    .unwrap()
}

#[test]
fn bot_inbox_reopens_exact_input_holds_and_atomically_consumes_private_bytes() {
    let (root, state) = fixture();
    let first = submit_for(&state, OWNER, "first");
    let second = submit_for(&state, OWNER, "second");
    assert!(first.seq < second.seq);
    assert_eq!(submit_for(&state, OWNER, "first").seq, first.seq);
    assert!(matches!(
        existing(&state, OWNER, "first", "other"),
        Err(StoreError::Conflict(_))
    ));
    let (_, _, claiming) = claim_for(&state, &first, "lost-claim");
    assert_eq!(claiming.state, BotInboxState::Claiming);
    state.close_for_restart_test();

    let state = AppState::for_folder_test(root.path().join("app"));
    let entries = snapshot(&state, OWNER).unwrap();
    assert!(entries
        .iter()
        .all(|entry| entry.state == BotInboxState::Held
            && entry.hold_reason == Some(BotInboxHold::Interrupted)));
    assert!(entries[0].revision > claiming.revision);
    assert_eq!(submit_for(&state, OWNER, "first").seq, first.seq);
    assert_eq!(
        resume(&state, OWNER)
            .unwrap()
            .iter()
            .map(|item| item.seq)
            .collect::<Vec<_>>(),
        vec![first.seq, second.seq]
    );
    let (head_claim, turn, _) = claim_for(&state, &first, "new-claim");
    assert_eq!(
        STANDARD.decode(&turn.attachments[0].data_base64).unwrap(),
        b"a,1\n"
    );
    assert_eq!(turn.as_of.as_deref(), Some("2025-06-20"));
    assert_eq!(turn.model_profile_id, "fixture");
    assert_eq!(turn.thinking_level, "high");
    assert_eq!(turn.run_options["effort"], "careful");
    assert!(!turn.use_memory && !turn.update_memory);
    assert_eq!(turn.pins[0].revision_id.as_deref(), Some("rev-exact"));

    let home = super::super::home::ensure_home_thread(&state, OWNER).unwrap();
    let mut next = home.clone();
    next.messages
        .push(chat_message("user", ChatRole::User, &turn.prompt));
    let spurious = Claim {
        seq: head_claim.seq,
        run_id: "wrong-run".into(),
        branch: None,
    };
    assert!(state
        .store
        .admit_bot_inbox_chat(&home, &next, &spurious, "user", "answer")
        .is_err());
    assert_eq!(state.store.get_chat(&home.id).unwrap().unwrap(), home);
    assert_eq!(blob_count(&state), 2);
    state
        .store
        .admit_bot_inbox_chat(&home, &next, &head_claim, "user", "answer")
        .unwrap();
    let admitted = &snapshot(&state, OWNER).unwrap()[0];
    assert_eq!(admitted.user_message_id.as_deref(), Some("user"));
    assert_eq!(admitted.state, BotInboxState::Admitted);
    assert_eq!(blob_count(&state), 1);
    assert!(head_claim.verify_chat(&next).is_err());
    assert!(claim(&state, OWNER, second.seq, "premature".into())
        .unwrap()
        .is_none());
    state.close_for_restart_test();

    let state = AppState::for_folder_test(root.path().join("app"));
    let chat = state.store.get_chat(&home.id).unwrap().unwrap();
    assert_eq!(chat.messages[1].id, "answer");
    assert_eq!(chat.messages[1].status, ChatMessageStatus::Aborted);
    assert_eq!(
        snapshot(&state, OWNER).unwrap()[0].state,
        BotInboxState::Interrupted
    );
    assert_eq!(
        withdraw(&state, OWNER, "second").unwrap().state,
        BotInboxState::Withdrawn
    );
    assert_eq!(blob_count(&state), 0);
}

#[test]
fn bot_inbox_two_windows_race_claim_and_withdraw() {
    let (_root, state) = fixture();
    let first = submit_for(&state, OWNER, "first");
    let next = submit_for(&state, OWNER, "second");
    std::thread::scope(|threads| {
        let a = threads.spawn(|| claim(&state, OWNER, first.seq, "race-a".into()).unwrap());
        let b = threads.spawn(|| claim(&state, OWNER, first.seq, "race-b".into()).unwrap());
        let c = threads.spawn(|| withdraw(&state, OWNER, "first"));
        let claims =
            i32::from(a.join().unwrap().is_some()) + i32::from(b.join().unwrap().is_some());
        assert_eq!(claims + i32::from(c.join().unwrap().is_ok()), 1);
    });
    let after = snapshot(&state, OWNER).unwrap();
    assert_eq!(after[1].seq, next.seq);
    assert!(matches!(
        after[0].state,
        BotInboxState::Withdrawn | BotInboxState::Claiming
    ));
    assert!(edit(&state, OWNER, "first", first.revision, "stale").is_err());
}

#[tokio::test]
async fn bot_inbox_stop_and_reconnect_preserve_fifo_and_other_homes() {
    let (root, state) = fixture();
    let other = "other-inbox";
    create_folder_loupist(&state.store, other, &root.path().join("other-workspace"));
    let home = super::super::home::home_thread_id(OWNER);
    let admission = ChatAdmission::new(&state, "displayed", OWNER, &home).unwrap();
    let first = submit_for(&state, OWNER, "first");
    let second = submit_for(&state, OWNER, "second");
    set_online(&state, false).unwrap();
    pause_for_stop(&state, OWNER, "displayed").unwrap();
    assert!(state
        .claim_run_completion("displayed", RunKind::Chat)
        .unwrap());
    assert!(state.cancel_run("displayed", RunKind::Chat).await.is_err());
    set_online(&state, true).unwrap();
    let current = snapshot(&state, OWNER).unwrap();
    assert!(current.iter().all(|item| item.state == BotInboxState::Held
        && item.hold_reason == Some(BotInboxHold::ReplyStopped)));
    let third = submit_for(&state, OWNER, "third");
    assert_eq!(third.state, BotInboxState::Held);
    let others = submit_for(&state, other, "other");
    assert_eq!(others.state, BotInboxState::Queued);
    assert!(claim(&state, other, others.seq, "other-home".into())
        .unwrap()
        .is_some());
    assert_eq!(
        edit(&state, OWNER, "second", current[1].revision, "Revised")
            .unwrap()
            .preview
            .unwrap()
            .prompt,
        "Revised"
    );
    assert_eq!(
        withdraw(&state, OWNER, "third").unwrap().state,
        BotInboxState::Withdrawn
    );
    drop(admission);
    let resumed = resume(&state, OWNER).unwrap();
    assert_eq!(
        resumed.iter().map(|item| item.seq).collect::<Vec<_>>(),
        [first.seq, second.seq]
    );
    assert!(claim(&state, OWNER, second.seq, "out-of-order".into())
        .unwrap()
        .is_none());
    assert_eq!(
        claim_for(&state, &first, "first-in-order").1.prompt,
        "Same prompt"
    );
}

#[tokio::test]
async fn bot_inbox_ordinary_messages_leave_waiting_cards_actionable() {
    use crate::chat::{
        approvals::{self, ApprovalDecision},
        questions::{self, QuestionAnswer},
    };
    let (_root, state) = fixture();
    let thread = super::super::home::home_thread_id(OWNER);
    let _run = ChatAdmission::new(&state, "parked-home", OWNER, &thread).unwrap();
    let question = questions::register("inbox-question", OWNER, Some(&thread), None, 2);
    let approval = approvals::register("inbox-approval", OWNER);
    let input = submit_for(&state, OWNER, "ordinary");

    assert!(dispatch_next(&state, OWNER).await.unwrap());
    assert_eq!(snapshot(&state, OWNER).unwrap()[0].revision, input.revision);
    questions::answer(OWNER, "inbox-question", QuestionAnswer::Choice(1)).unwrap();
    approvals::decide(OWNER, "inbox-approval", ApprovalDecision::Once).unwrap();
    assert_eq!(question.await.unwrap(), QuestionAnswer::Choice(1));
    let submitted = approval.await.unwrap();
    assert_eq!(submitted.decision, ApprovalDecision::Once);
    submitted.finish(true);
}

#[tokio::test]
async fn bot_inbox_reconnect_only_releases_offline_holds() {
    let (_root, state) = fixture();
    let thread = super::super::home::home_thread_id(OWNER);
    let _run = ChatAdmission::new(&state, "busy-home", OWNER, &thread).unwrap();
    set_online(&state, false).unwrap();
    let accepted = submit_for(&state, OWNER, "offline");
    assert_eq!(accepted.hold_reason, Some(BotInboxHold::Offline));
    set_online(&state, true).unwrap();
    let next = &snapshot(&state, OWNER).unwrap()[0];
    assert_eq!(next.state, BotInboxState::Queued);
    assert!(next.revision > accepted.revision);
    withdraw(&state, OWNER, "offline").unwrap();
    signal(&state, OWNER);
}

#[tokio::test]
async fn bot_inbox_waits_for_maintenance_and_dispatches_without_another_wake() {
    let (_root, state) = fixture();
    let lease = state.maintenance.begin_update().unwrap();
    let queued = submit_for(&state, OWNER, "maintenance");
    let (_signal, receiver) = watch::channel(());
    let lane = drain_lane(&state, OWNER, receiver);
    tokio::pin!(lane);

    // Poll the lane through its first admission attempt while the update owns the gate.
    tokio::select! {
        biased;
        () = &mut lane => panic!("the lane exited during maintenance"),
        () = std::future::ready(()) => {},
    }
    let before = &snapshot(&state, OWNER).unwrap()[0];
    assert_eq!(before.state, BotInboxState::Queued);
    assert_eq!(before.revision, queued.revision);

    drop(lease);
    tokio::time::timeout(std::time::Duration::from_secs(5), lane)
        .await
        .unwrap();
    let after = &snapshot(&state, OWNER).unwrap()[0];
    // This fixture has no Pi runtime. The claim is visible in its revision history
    // before setup reports the unavailable runtime.
    assert_eq!(after.state, BotInboxState::Held);
    assert_eq!(after.hold_reason, Some(BotInboxHold::SetupFailed));
    assert_eq!(after.revision, queued.revision + 2);
}

#[tokio::test]
async fn bot_inbox_retries_a_busy_store_without_another_wake() {
    let (_root, state) = fixture();
    super::super::home::ensure_home_thread(&state, OWNER).unwrap();
    let queued = submit_for(&state, OWNER, "busy-store");
    state
        .store
        .lock()
        .unwrap()
        .busy_timeout(std::time::Duration::ZERO)
        .unwrap();
    let writer = Connection::open(state.store.database_path().unwrap()).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    let error = dispatch_next(&state, OWNER).await.unwrap_err();
    assert_eq!(error.code, CommandErrorCode::StoreBusy, "{error}");

    let (_signal, receiver) = watch::channel(());
    let lane = drain_lane(&state, OWNER, receiver);
    tokio::pin!(lane);
    tokio::select! {
        biased;
        () = &mut lane => panic!("the lane exited while the store was busy"),
        () = std::future::ready(()) => {},
    }
    assert_eq!(
        snapshot(&state, OWNER).unwrap()[0].revision,
        queued.revision
    );

    writer.execute_batch("ROLLBACK").unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), lane)
        .await
        .unwrap();
    let after = &snapshot(&state, OWNER).unwrap()[0];
    assert_eq!(after.hold_reason, Some(BotInboxHold::SetupFailed));
    assert_eq!(after.revision, queued.revision + 2);
}

#[tokio::test]
async fn bot_inbox_holds_all_queued_inputs_after_a_nonretryable_preclaim_error() {
    let (_root, state) = fixture();
    let first = submit_for(&state, OWNER, "first");
    let second = submit_for(&state, OWNER, "second");
    state.quarantine_loupist(
        OWNER,
        crate::app::QuarantineSource::Deletion,
        "fixture unavailable",
    );
    assert_eq!(
        dispatch_next(&state, OWNER).await.unwrap_err().code,
        CommandErrorCode::LoupistStorageUnavailable
    );

    let (_signal, receiver) = watch::channel(());
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        drain_lane(&state, OWNER, receiver),
    )
    .await
    .unwrap();

    let held = snapshot(&state, OWNER).unwrap();
    assert_eq!(held.len(), 2);
    for (entry, original) in held.iter().zip([first, second]) {
        assert_eq!(entry.seq, original.seq);
        assert_eq!(entry.revision, original.revision + 1);
        assert_eq!(entry.state, BotInboxState::Held);
        assert_eq!(entry.hold_reason, Some(BotInboxHold::SetupFailed));
        assert!(entry.run_id.is_none() && entry.preview.is_some());
    }
    assert_eq!(blob_count(&state), 2);
}

#[test]
fn bot_inbox_snapshot_lazily_reconciles_a_completed_reply_when_the_folder_returns() {
    use crate::commands::bot_inbox::{bot_inbox_snapshot, BotInboxRequest};
    use tauri::Manager;

    let (root, state) = fixture();
    let input = submit_for(&state, OWNER, "recovered");
    let (claim, turn, _) = claim_for(&state, &input, "recovered-run");
    let home = super::super::home::ensure_home_thread(&state, OWNER).unwrap();
    let mut admitted = home.clone();
    admitted
        .messages
        .push(chat_message("user", ChatRole::User, &turn.prompt));
    state
        .store
        .admit_bot_inbox_chat(&home, &admitted, &claim, "user", "answer")
        .unwrap();
    let mut completed = admitted.clone();
    completed.messages.push(chat_message(
        "answer",
        ChatRole::Assistant,
        "Recovered answer",
    ));
    state.store.replace_chat(&admitted, &completed).unwrap();
    state.close_for_restart_test();

    let workspace = root.path().join("workspace");
    let offline = root.path().join("offline");
    std::fs::rename(&workspace, &offline).unwrap();
    let app = tauri::test::mock_builder()
        .manage(AppState::for_folder_test(root.path().join("app")))
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let read = || {
        bot_inbox_snapshot(
            BotInboxRequest {
                loupist_id: OWNER.into(),
            },
            app.state(),
        )
        .unwrap()
        .remove(0)
    };
    let before = read();
    assert_eq!(before.state, BotInboxState::Interrupted);

    std::fs::rename(&offline, &workspace).unwrap();
    let after = read();
    assert_eq!(after.state, BotInboxState::Completed);
    assert_eq!(after.client_uuid, before.client_uuid);
    assert_eq!(after.revision, before.revision + 1);
    assert_eq!(after.answer_id.as_deref(), Some("answer"));
    assert_eq!(read().revision, after.revision);
}

#[test]
fn bot_inbox_catalog_erases_offline_owner_and_preserves_store_version() {
    let (root, state) = fixture();
    let profile = state.store.get_loupist_recorded(OWNER).unwrap().unwrap();
    let version = |state: &AppState| {
        state
            .store
            .lock()
            .unwrap()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))
            .unwrap()
    };
    let before = version(&state);
    let submitted = submit_for(&state, OWNER, "offline");
    assert_eq!(before, version(&state));
    assert_eq!(blob_count(&state), 1);
    std::fs::rename(root.path().join("workspace"), root.path().join("offline")).unwrap();
    state.store.delete_loupist(&profile).unwrap();
    assert!(snapshot(&state, OWNER).unwrap().is_empty());
    assert_eq!(blob_count(&state), 0);
    create_folder_loupist(
        &state.store,
        "new-owner",
        &root.path().join("new-workspace"),
    );
    assert!(submit_for(&state, "new-owner", "new").seq > submitted.seq);
}

#[test]
fn folder_bot_inbox_reconciles_committed_admission_after_journal_restore_contention() {
    let (_temp, state) = fixture();
    let item = submit_for(&state, OWNER, "restore-contention");
    let (claim, turn, _) = claim_for(&state, &item, "one-run");
    let home = super::super::home::ensure_home_thread(&state, OWNER).unwrap();
    let mut next = home.clone();
    next.messages
        .push(chat_message("user", ChatRole::User, &turn.prompt));
    let external =
        std::rc::Rc::new(rusqlite::Connection::open(state.store.database_path().unwrap()).unwrap());
    let pin = external.clone();
    state
        .store
        .lock()
        .unwrap()
        .busy_timeout(std::time::Duration::ZERO)
        .unwrap();
    crate::store::AFTER_ATTACHED_COMMIT.set(Some(Box::new(move || {
        pin.execute_batch("BEGIN; SELECT count(*) FROM loupist_profiles")
            .unwrap();
    })));
    let result = state
        .store
        .admit_bot_inbox_chat(&home, &next, &claim, "user", "answer");
    assert!(matches!(result, Err(StoreError::Conflict(message)) if message.contains("committed")));
    drop(external);
    state
        .store
        .admit_bot_inbox_chat(&home, &next, &claim, "user", "answer")
        .unwrap();
    assert_eq!(
        state.store.get_chat_in_loupist(OWNER, &home.id).unwrap(),
        Some(next)
    );
    assert_eq!(blob_count(&state), 0);
    let entries = snapshot(&state, OWNER).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].state, BotInboxState::Admitted);
    assert_eq!(entries[0].user_message_id.as_deref(), Some("user"));
}
