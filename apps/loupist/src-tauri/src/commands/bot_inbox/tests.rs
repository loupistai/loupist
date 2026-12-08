use super::*;
use crate::{chat::bot_inbox::BotInboxState, test_fixtures::create_folder_loupist};

fn request(owner: &str, id: &str, private: bool) -> BotInboxSubmitRequest {
    serde_json::from_value(serde_json::json!({
        "loupist_id":owner,
        "client_uuid":id,
        "draft":{
            "prompt":"Same question.",
            "use_memory":!private,
            "update_memory":false,
            "as_of":"2025-12-31",
            "model_profile_id":"fixture",
            "thinking_level":"medium",
            "run_options":{},
            "attachments":[]
        }
    }))
    .unwrap()
}

#[test]
fn bot_inbox_repeated_wire_submission_conflicts_on_changed_controls() {
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(root.path().join("app"));
    let owner = "bot-inbox-command";
    create_folder_loupist(&state.store, owner, &root.path().join("workspace"));
    let id = uuid::Uuid::new_v4().to_string();
    let receipt = submit(&state, request(owner, &id, false)).unwrap();
    let duplicate = submit(&state, request(owner, &id, false)).unwrap();
    assert_eq!(duplicate.seq, receipt.seq);
    assert_eq!(duplicate.state, BotInboxState::Queued);
    let conflict = submit(&state, request(owner, &id, true)).unwrap_err();
    assert_eq!(conflict.code, crate::app::CommandErrorCode::Conflict);
    assert_eq!(bot_inbox::snapshot(&state, owner).unwrap().len(), 1);
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn bot_inbox_live_turns_follow_a_released_save_and_deliver_host_cards_first() {
    use crate::{
        commands::{chat_runtime::ChatAdmission, tests::chat_behavior::install_chat_rpc_fixture},
        domain::ChatRole,
        runs::coordinator::{RunKind, SavingMessage},
        scheduled_tasks::{
            service,
            types::{Schedule, TaskDraft, TaskStatus, TaskTarget},
        },
        test_fixtures::chat_message,
    };
    use std::{fs, time::Duration};

    let root = tempfile::Builder::new()
        .prefix("bot-inbox-")
        .tempdir_in("/tmp")
        .unwrap();
    let app = root.path().join("app");
    let mut state = AppState::for_folder_test(app.clone());
    let source = include_str!("../tests/fixtures/model_gone_pi.py").replace(
        "        scripted = root / \"prompt-events.json\"",
        "        with (root / \"prompts.jsonl\").open(\"a\") as prompts:\n            prompts.write(json.dumps(request[\"message\"]) + \"\\n\")\n        import time\n        for attempt in range(600):\n            if (root / \"watch-attached\").exists():\n                break\n            time.sleep(0.02)\n        scripted = root / \"prompt-events.json\"",
    );
    install_chat_rpc_fixture(&mut state, root.path(), &source);
    let owner = "inbox-home";
    create_folder_loupist(&state.store, owner, &root.path().join("workspace"));
    let mut thread = home::ensure_home_thread(&state, owner).unwrap();
    let empty = thread.clone();
    thread.messages.push(chat_message(
        "previous-user",
        ChatRole::User,
        "Previous question.",
    ));
    thread.messages.push(chat_message(
        "previous-answer",
        ChatRole::Assistant,
        "An earlier answer.",
    ));
    state.store.replace_chat(&empty, &thread).unwrap();
    let older_save = ChatAdmission::new(&state, "earlier-save", owner, &thread.id).unwrap();

    let task_id = "bot-handoff-inbox-order";
    service::create(
        &state,
        owner,
        TaskDraft {
            title: "Check delivery order".into(),
            prompt: "Compare these reports.".into(),
            schedule: Schedule::Weekly {
                days: vec![1],
                hour: 8,
                minute: 0,
                timezone: "UTC".into(),
            },
            target: TaskTarget::NewChat,
            model_profile_id: "fixture".into(),
            thinking_level: "medium".into(),
            run_options: BTreeMap::new(),
            use_memory: false,
            update_memory: false,
            status: TaskStatus::Active,
        },
        Some(task_id),
    )
    .unwrap();
    let a = submit(
        &state,
        request(owner, &uuid::Uuid::new_v4().to_string(), false),
    )
    .unwrap();
    let b = submit(
        &state,
        request(owner, &uuid::Uuid::new_v4().to_string(), true),
    )
    .unwrap();
    assert!(a.seq < b.seq);
    bot_inbox::wake(&state, owner);
    bot_inbox::wake(&state, owner);
    assert_eq!(
        bot_inbox::snapshot(&state, owner).unwrap()[0].state,
        BotInboxState::Queued
    );

    assert!(state
        .claim_run_completion("earlier-save", RunKind::Chat)
        .unwrap());
    state
        .run_coordinator
        .queue_chat_save(
            "earlier-save",
            Some(SavingMessage {
                thread_id: thread.id.clone(),
                message_id: "previous-answer".into(),
                reviewed: vec![],
                leaving: Default::default(),
            }),
        )
        .unwrap();
    let active = tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            let first = bot_inbox::snapshot(&state, owner).unwrap().remove(0);
            assert_ne!(first.state, BotInboxState::Held, "{first:?}");
            if first.state == BotInboxState::Admitted {
                break first;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the first inbox run must admit");
    let watch = crate::commands::types::ChatWatchRequest {
        loupist_id: owner.into(),
        thread_id: thread.id.clone(),
        subscription_id: "home-visit".into(),
    };
    let (send, mut events) = tokio::sync::mpsc::unbounded_channel();
    let baseline = state
        .live_handoffs
        .attach(watch.clone(), move |event| send.send(event).map_err(|_| ()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(Some(&baseline.run_id), active.run_id.as_ref());
    assert_eq!(
        baseline.thread.messages.last().map(|message| &message.id),
        active.user_message_id.as_ref()
    );
    let replayed = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(event) = events.recv().await {
            if matches!(
                event,
                crate::commands::types::ChatStreamEvent::Started { .. }
            ) {
                return true;
            }
        }
        false
    })
    .await
    .unwrap();
    assert!(replayed);
    state.live_handoffs.detach(&watch);
    fs::write(root.path().join("watch-attached"), b"").unwrap();

    let settled = tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            let snapshot = bot_inbox::snapshot(&state, owner).unwrap();
            assert!(
                !snapshot
                    .iter()
                    .any(|item| item.state == BotInboxState::Held),
                "{snapshot:?}"
            );
            if snapshot
                .iter()
                .all(|item| item.state == BotInboxState::Completed)
            {
                break snapshot;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("both inbox turns must finish while the preceding save waits");
    assert_eq!(
        state
            .run_coordinator
            .pending_saves(owner, Some(&thread.id))
            .unwrap()
            .len(),
        1
    );
    let stored = state.store.get_chat(&thread.id).unwrap().unwrap();
    let ids = stored
        .messages
        .iter()
        .map(|message| message.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(&ids[..3], ["previous-user", "previous-answer", task_id]);
    assert_eq!(
        ids[3..],
        settled
            .iter()
            .flat_map(|item| [
                item.user_message_id.as_deref().unwrap(),
                item.answer_id.as_deref().unwrap()
            ])
            .collect::<Vec<_>>()
    );
    assert_eq!(stored.messages[3].content, stored.messages[5].content);
    assert!(!stored.memory_policy.use_memory);
    assert_eq!(home::deliver_finished_runs(&state, owner).unwrap(), 0);
    let prompts = fs::read_to_string(root.path().join("prompts.jsonl")).unwrap();
    let prompts = prompts
        .lines()
        .map(|line| serde_json::from_str::<String>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(prompts.len(), 2);
    assert!(prompts
        .iter()
        .all(|prompt| prompt.contains(r#""surface":"bot""#)));
    assert!(prompts[0].contains("memory_protocol"));
    drop(older_save);
    state.close_after_turns_for_restart_test().await;
    let reopened = AppState::for_folder_test(app);
    let replay = bot_inbox::snapshot(&reopened, owner).unwrap();
    assert_eq!(replay[0].answer_id, settled[0].answer_id);
    assert_eq!(replay[1].answer_id, settled[1].answer_id);
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn repeated_memory_conflicts_keep_the_inbox_input_until_one_successful_dispatch() {
    use crate::commands::{
        chat_runtime::setup::{context_probe, PREP_ATTEMPTS},
        tests::chat_behavior::install_chat_rpc_fixture,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let root = tempfile::tempdir().unwrap();
    let mut state = AppState::for_folder_test(root.path().join("app"));
    let provider = include_str!("../tests/fixtures/model_gone_pi.py").replace(
        "        appearance = root",
        "        with (root / 'provider-prompts.jsonl').open('a') as log:\n            log.write(json.dumps(request['message']) + '\\n')\n        appearance = root",
    );
    install_chat_rpc_fixture(&mut state, root.path(), &provider);
    let owner = "inbox-conflict";
    create_folder_loupist(&state.store, owner, &root.path().join("workspace"));
    let original = home::ensure_home_thread(&state, owner).unwrap();
    let reads = Arc::new(AtomicUsize::new(0));
    let seen = reads.clone();
    let probe = context_probe::install(&state, move |state, owner, _| {
        let n = seen.fetch_add(1, Ordering::SeqCst);
        crate::commands::knowledge::file_test_perspective(
            state,
            owner,
            &format!("Policy revision {n}"),
        );
    });
    let id = uuid::Uuid::new_v4().to_string();
    let submitted = submit(&state, request(owner, &id, false)).unwrap();
    let wait = |status| {
        let state = &state;
        async move {
            tokio::time::timeout(std::time::Duration::from_secs(20), async {
                loop {
                    let current = bot_inbox::snapshot(state, owner).unwrap().remove(0);
                    if current.state == status {
                        return current;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    bot_inbox::wake(&state, owner);
    let held = wait(BotInboxState::Held).await;
    assert_eq!(reads.load(Ordering::SeqCst), PREP_ATTEMPTS);
    assert_eq!(held.seq, submitted.seq);
    assert_eq!(held.preview.unwrap().prompt, "Same question.");
    assert_eq!(
        home::ensure_home_thread(&state, owner).unwrap().messages,
        original.messages
    );
    let prompts = root.path().join("provider-prompts.jsonl");
    assert!(!prompts.exists());
    drop(probe);
    bot_inbox::resume(&state, owner).unwrap();
    bot_inbox::wake(&state, owner);
    bot_inbox::wake(&state, owner);
    let completed = wait(BotInboxState::Completed).await;
    assert_eq!(completed.seq, submitted.seq);
    assert_eq!(
        submit(&state, request(owner, &id, false)).unwrap().seq,
        completed.seq
    );
    let chat = home::ensure_home_thread(&state, owner).unwrap();
    assert_eq!(
        chat.messages
            .iter()
            .filter(|m| m.content == "Same question.")
            .count(),
        1
    );
    let prompts = std::fs::read_to_string(prompts).unwrap();
    assert_eq!(prompts.lines().count(), 1);
    assert!(prompts.contains("Same question."));
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn google_bot_inbox_stops_before_text_delivers_one_card_and_resumes() {
    use crate::commands::tests::chat_behavior::{install_google_fixture, link_google_fixture};
    use crate::runs::coordinator::RunKind;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(root.path().join("app"));
    let owner = "google-bot-queue";
    create_folder_loupist(&state.store, owner, &root.path().join("workspace"));
    let fixtures = install_google_fixture(&state);
    std::fs::write(fixtures.join("thinking-config"), []).unwrap();
    let catalog = link_google_fixture(&state).await.unwrap();
    let model = catalog
        .models
        .iter()
        .find(|m| m.provider == "google-antigravity" && m.reasoning)
        .unwrap();
    let enqueue = |prompt: &str| {
        let mut entry = request(owner, &uuid::Uuid::new_v4().to_string(), true);
        entry.draft.as_of = None;
        entry.draft.model_profile_id = model.id.clone();
        entry.draft.thinking_level = "xhigh".into();
        entry.draft.prompt = prompt.into();
        submit(&state, entry).unwrap()
    };
    let wait = |index: usize, expected: BotInboxState| {
        let state = &state;
        async move {
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    let item = bot_inbox::snapshot(state, owner).unwrap().remove(index);
                    if item.state == expected {
                        break item;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    enqueue("wait without text");
    enqueue("answer from the resumed queue");
    bot_inbox::wake(&state, owner);
    let active = wait(0, BotInboxState::Admitted).await;
    let prompts = fixtures.join("google-turns.jsonl");
    tokio::time::timeout(Duration::from_secs(10), async {
        while !prompts.is_file() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    home::queue_price_setup_reply(&state, owner, "synthetic-run", "Card from another session")
        .unwrap();
    assert_eq!(home::deliver_finished_runs(&state, owner).unwrap(), 0);
    let run = active.run_id.unwrap();
    bot_inbox::pause_for_stop(&state, owner, &run).unwrap();
    state.cancel_run(&run, RunKind::Chat).await.unwrap();
    wait(0, BotInboxState::Stopped).await;
    assert_eq!(
        wait(1, BotInboxState::Held).await.hold_reason,
        Some(bot_inbox::BotInboxHold::ReplyStopped)
    );
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let home = home::ensure_home_thread(&state, owner).unwrap();
            if home
                .messages
                .iter()
                .any(|m| m.content == "Card from another session")
            {
                assert_eq!(
                    home.messages
                        .iter()
                        .filter(|m| m.content == "Card from another session")
                        .count(),
                    1
                );
                assert!(home
                    .messages
                    .iter()
                    .any(|m| m.content == crate::domain::STOPPED_REPLY_CONTENT));
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    bot_inbox::resume(&state, owner).unwrap();
    bot_inbox::wake(&state, owner);
    wait(1, BotInboxState::Completed).await;
    let transcript = std::fs::read_to_string(prompts).unwrap();
    assert_eq!(transcript.lines().count(), 2);
    for line in transcript.lines() {
        let receipt: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(receipt["thought"], "extra");
    }
    let second_prompt =
        serde_json::from_str::<serde_json::Value>(transcript.lines().nth(1).unwrap()).unwrap()
            ["prompt"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned();
    assert!(second_prompt.contains("Card from another session"));
    assert!(second_prompt.contains(r#""status":"aborted""#));
    assert!(second_prompt.contains("answer from the resumed queue"));
    // A queued draft retains its submitted branch until the user accepts a new one.
    bot_inbox::set_online(&state, false).unwrap();
    enqueue("queued before the history edit");
    let before = home::ensure_home_thread(&state, owner).unwrap();
    let mut edited = before.clone();
    let archived = std::mem::take(&mut edited.messages);
    edited.versions.push(crate::domain::ChatVersion {
        id: "synthetic-before-edit".into(),
        after_message_id: None,
        messages: archived,
        archived_at_ms: before.updated_at_ms,
    });
    state.store.replace_chat(&before, &edited).unwrap();
    bot_inbox::set_online(&state, true).unwrap();
    bot_inbox::resume(&state, owner).unwrap();
    bot_inbox::wake(&state, owner);
    assert_eq!(
        wait(2, BotInboxState::Held).await.hold_reason,
        Some(bot_inbox::BotInboxHold::HistoryChanged)
    );
    assert_eq!(
        std::fs::read_to_string(fixtures.join("google-turns.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    state.close_after_turns_for_restart_test().await;
}
