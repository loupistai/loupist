use std::collections::BTreeSet;

use serde_json::json;

use super::*;
use crate::{
    broker::{ToolExecutor as _, ToolMethod, ToolPolicy},
    chat::surface::ChatSurface,
    commands::tool_executor::{schedules::ScheduleContext, AppToolExecutor, ToolCapture},
};

fn executor(temporary: &tempfile::TempDir, surface: Option<ChatSurface>) -> AppToolExecutor {
    let state = AppState::for_test(temporary.path().join("app"));
    let workspace = temporary.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    seed_profile(state.store.as_ref(), &profile("loupist-a", &workspace, 1));
    state
        .store
        .create_chat(&chat("home-loupist-a", "loupist-a", 1))
        .unwrap();
    let mut capture = ToolCapture::for_chat("message-a".into());
    capture.bound_chat_id = Some("home-loupist-a".into());
    capture.surface = surface;
    let model = state.model_catalog().unwrap().resolve("fixture").unwrap();
    capture.research_handoffs.get_mut().bind_model(
        crate::providers::catalog::ExecutionModelLock::from_model(
            &model,
            "low",
            &Default::default(),
        ),
        None,
    );
    capture.schedule_context = Some(ScheduleContext {
        model_profile_id: String::new(),
        thinking_level: String::new(),
        run_options: Default::default(),
        use_memory: true,
        update_memory: false,
    });
    AppToolExecutor {
        state,
        capture: Arc::new(capture),
        loupist_id: "loupist-a".into(),
        capability_ids: BTreeSet::new(),
    }
}

fn policy() -> ToolPolicy {
    ToolPolicy {
        loupist_id: "loupist-a".into(),
        session_id: "home-loupist-a".into(),
        use_memory: true,
        propose_memory_updates: false,
        memory_proposal_budget: 0,
        as_of: None,
        display_currency: None,
    }
}

fn arguments() -> serde_json::Value {
    json!({
        "title": "Hynix HBM supply",
        "question": "Who else can supply HBM4 in 2027?",
        "brief": "Check capacity announcements.",
        "pins": [{"lens": "rec_a"}, {"world": "node_b"}],
        "requestKey": "hbm-2027"
    })
}

#[tokio::test]
async fn research_open_is_staged_in_the_bot_and_refused_elsewhere_by_name() {
    let temporary = tempfile::tempdir().unwrap();
    let bot = executor(&temporary, Some(ChatSurface::Bot));
    let directory = crate::commands::loupist_config_directory(&bot.state, "loupist-a").unwrap();
    fs::create_dir_all(&directory).unwrap();
    fs::write(
        directory.join("config.toml"),
        "[chat]\nthinking_level = \"medium\"\n",
    )
    .unwrap();
    let result = bot
        .execute(&policy(), ToolMethod::ResearchOpen, arguments())
        .await
        .unwrap();
    assert_eq!(result["staged"], true);
    assert_eq!(result["title"], "Hynix HBM supply");
    let staged = bot
        .capture
        .research_handoffs
        .lock()
        .await
        .acknowledged()
        .next()
        .cloned()
        .unwrap();
    assert_eq!(staged.request.request_key, "hbm-2027");
    assert_eq!(staged.run.model_profile_id, "fixture");
    assert_eq!(
        staged.run.thinking_level, "low",
        "research uses the admitted source level"
    );
    assert!(staged.run.use_memory && !staged.run.update_memory);

    let malformed = bot
        .execute(
            &policy(),
            ToolMethod::ResearchOpen,
            json!({"title": "t", "question": "q", "requestKey": "has space"}),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(malformed, crate::broker::BrokerError::InvalidArguments { ref field, .. } if field == "requestKey"),
        "{malformed}"
    );

    for (surface, reason) in [
        (Some(ChatSurface::Session), "a session turn"),
        (Some(ChatSurface::Scheduled), "a scheduled turn"),
        (
            Some(ChatSurface::Delegated {
                handoff_id: "handoff-a".into(),
            }),
            "a delegated turn",
        ),
        (None, "a host turn"),
    ] {
        let temporary = tempfile::tempdir().unwrap();
        let other = executor(&temporary, surface);
        let error = other
            .execute(&policy(), ToolMethod::ResearchOpen, arguments())
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains(reason), "{error}");
        assert!(other
            .capture
            .research_handoffs
            .lock()
            .await
            .acknowledged()
            .next()
            .is_none());
    }
}

fn sibling_arguments() -> serde_json::Value {
    let mut sibling = arguments();
    sibling["title"] = json!("DRAM pricing");
    sibling["requestKey"] = json!("dram-2027");
    sibling
}

async fn acknowledged_keys(bot: &AppToolExecutor) -> Vec<String> {
    bot.capture
        .research_handoffs
        .lock()
        .await
        .acknowledged()
        .map(|handoff| handoff.request.request_key.clone())
        .collect()
}

#[tokio::test]
async fn a_bot_reply_reserves_a_bounded_batch_of_distinct_research_sessions() {
    let temporary = tempfile::tempdir().unwrap();
    let bot = executor(&temporary, Some(ChatSurface::Bot));
    let mut args = arguments();
    let limit = crate::commands::tool_executor::MAX_RESEARCH_HANDOFFS_PER_REPLY;
    for index in 1..=limit {
        args["requestKey"] = json!(format!("child-{index}"));
        args["question"] = json!(format!("Which suppliers serve market {index}?"));
        bot.execute(&policy(), ToolMethod::ResearchOpen, args.clone())
            .await
            .unwrap();
    }
    bot.execute(&policy(), ToolMethod::ResearchOpen, args.clone())
        .await
        .unwrap();
    args["requestKey"] = json!(format!("child-{}", limit + 1));
    args["question"] = json!("Which suppliers serve the overflow market?");
    let error = bot
        .execute(&policy(), ToolMethod::ResearchOpen, args)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        crate::broker::BrokerError::ResearchHandoffLimit { limit: actual } if actual == limit
    ));
    let body = crate::broker::error_body(&error);
    assert_eq!(body["code"], "research_handoff_limit");
    assert_eq!(body["retryable"], false);
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains(&format!("at most {limit}")));
    assert_eq!(
        acknowledged_keys(&bot).await,
        (1..=limit)
            .map(|index| format!("child-{index}"))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn sequential_research_calls_stage_distinct_children() {
    let temporary = tempfile::tempdir().unwrap();
    let bot = executor(&temporary, Some(ChatSurface::Bot));
    for args in [arguments(), sibling_arguments()] {
        bot.execute(&policy(), ToolMethod::ResearchOpen, args)
            .await
            .unwrap();
    }
    assert_eq!(acknowledged_keys(&bot).await, ["hbm-2027", "dram-2027"]);
}

#[tokio::test]
async fn parallel_research_calls_keep_reservation_order_and_independent_acknowledgements() {
    use crate::broker::BrokerError;

    let temporary = tempfile::tempdir().unwrap();
    let bot = executor(&temporary, Some(ChatSurface::Bot));
    let policy = policy();
    let (first, second) = tokio::join!(
        bot.execute_for_delivery(&policy, ToolMethod::ResearchOpen, arguments(), "first"),
        bot.execute_for_delivery(
            &policy,
            ToolMethod::ResearchOpen,
            sibling_arguments(),
            "second"
        ),
    );
    assert!(second.is_ok());
    assert!(acknowledged_keys(&bot).await.is_empty());

    let mut retry = arguments();
    retry["requestKey"] = json!(" hbm-2027 ");
    assert_eq!(
        bot.execute_for_delivery(&policy, ToolMethod::ResearchOpen, retry, "retry")
            .await
            .unwrap(),
        first.unwrap()
    );
    let mut altered = arguments();
    altered["brief"] = json!("A different brief");
    let conflict = bot
        .execute_for_delivery(&policy, ToolMethod::ResearchOpen, altered, "conflict")
        .await
        .unwrap_err();
    assert!(matches!(conflict, BrokerError::ResearchRequestConflict));
    assert_eq!(conflict.trace_reason(), "research_request_conflict");

    bot.commit_delivery(&policy, "second").await.unwrap();
    assert_eq!(acknowledged_keys(&bot).await, ["dram-2027"]);
    bot.discard_delivery(&policy, "first").await;
    bot.commit_delivery(&policy, "first").await.unwrap();
    assert_eq!(acknowledged_keys(&bot).await, ["dram-2027"]);
    bot.commit_delivery(&policy, "retry").await.unwrap();
    bot.commit_delivery(&policy, "retry").await.unwrap();
    bot.discard_delivery(&policy, "retry").await;
    assert_eq!(acknowledged_keys(&bot).await, ["hbm-2027", "dram-2027"]);
}

#[test]
fn a_012_opening_without_a_brief_shows_bots_question() {
    let mut session = crate::test_fixtures::chat_session("child", "loupist-a");
    let mut stored = serde_json::to_value(crate::test_fixtures::chat_message(
        "opening",
        ChatRole::User,
        "Then go ahead.",
    ))
    .unwrap();
    stored["handoffNote"] = json!({"title":"Supplier check","question":"Which suppliers have announced 2027 HBM4 shipments?"});
    session.messages = vec![serde_json::from_value(stored).unwrap()];
    let dto = serde_json::to_value(chat_dto(&session).unwrap()).unwrap();
    let opening = &dto["messages"][0];
    assert_eq!(
        opening["content"],
        "Which suppliers have announced 2027 HBM4 shipments?"
    );
    assert_eq!(opening["role"], "bot_handoff");
    assert_eq!(
        opening["handoff_note"]["userMessageInBot"],
        "Then go ahead."
    );
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
mod turns {
    use super::*;
    use crate::chat::{
        handoff::{self, HandoffStatus},
        home::{ensure_home_thread, home_thread_id},
    };
    use crate::commands::{
        chat_runtime::{send_chat, ChatEventSink},
        tests::chat_behavior::{drain, install_chat_rpc_fixture, send_request},
        workspace_ui::composer_model,
    };

    fn save_bot_choice(fixture: &Fixture, selection: Option<serde_json::Value>) {
        composer_model::write(
            &fixture.state,
            serde_json::from_value(json!({
                "kind": "set",
                "chat": {"loupist_id": fixture.loupist_id, "thread_id": home_thread_id(&fixture.loupist_id)},
                "selection": selection,
            })).unwrap(),
        ).unwrap();
    }

    fn session_choice(fixture: &Fixture, thread: &str) -> Option<serde_json::Value> {
        let chat =
            serde_json::from_value(json!({"loupist_id": fixture.loupist_id, "thread_id": thread}))
                .unwrap();
        composer_model::read(&fixture.state, Some(chat))
            .unwrap()
            .map(|selection| serde_json::to_value(selection).unwrap())
    }

    struct Fixture {
        temporary: tempfile::TempDir,
        state: AppState,
        loupist_id: String,
        completions: std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
    }

    fn fixture() -> Fixture {
        fixture_with_pi(include_str!("fixtures/research_open_pi.py"))
    }

    fn fixture_with_pi(pi: &str) -> Fixture {
        let temporary = tempfile::tempdir().unwrap();
        let workspace = temporary.path().join("workspace");
        initialized_workspace(&workspace, "research-handoff");
        let mut state = AppState::for_test(temporary.path().join("app"));
        install_chat_rpc_fixture(&mut state, temporary.path(), pi);
        let profile = profile("loupist-research", &workspace, 1);
        seed_profile(state.store.as_ref(), &profile);
        ensure_home_thread(&state, &profile.id).unwrap();
        Fixture {
            temporary,
            state,
            loupist_id: profile.id,
            completions: Default::default(),
        }
    }

    impl Fixture {
        fn calls(&self) -> Vec<serde_json::Value> {
            fs::read_to_string(self.temporary.path().join("research-open-calls.jsonl"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        fn chats(&self) -> Vec<ChatSession> {
            self.state
                .store
                .list_chats_for_loupist(&self.loupist_id)
                .unwrap()
        }

        async fn bot_turn(&self, run_id: &str) {
            self.bot_turn_with(run_id, "Who else can supply HBM4?", false)
                .await;
        }

        fn options(&self, options: serde_json::Value) {
            fs::write(
                self.temporary.path().join("handoff-options.json"),
                options.to_string(),
            )
            .unwrap();
        }

        async fn bot_turn_with(&self, run_id: &str, prompt: &str, memory: bool) {
            self.send_bot(run_id, prompt, memory).await;
            drain(&self.state).await;
        }

        async fn send_bot(&self, run_id: &str, prompt: &str, memory: bool) {
            let mut request = send_request(
                run_id,
                &self.loupist_id,
                &home_thread_id(&self.loupist_id),
                prompt,
            );
            request.use_memory = memory;
            request.update_memory = memory;
            request.thinking_level = "high".into();
            let completions = self.completions.clone();
            let sink = ChatEventSink::new(move |event| {
                if matches!(
                    event,
                    crate::commands::types::ChatStreamEvent::Completed { .. }
                ) {
                    completions
                        .lock()
                        .unwrap()
                        .push(serde_json::to_value(event).unwrap());
                }
                Ok(())
            });
            send_chat(request, sink, &self.state, None).await.unwrap();
        }

        async fn settled_cards(&self) -> Vec<ChatMessage> {
            self.wait_for_cards(1).await
        }

        async fn wait_for_cards(&self, count: usize) -> Vec<ChatMessage> {
            tokio::time::timeout(std::time::Duration::from_secs(20), async {
                loop {
                    let home = ensure_home_thread(&self.state, &self.loupist_id).unwrap();
                    let cards = home
                        .messages
                        .iter()
                        .filter(|message| message.handoff.is_some())
                        .cloned()
                        .collect::<Vec<_>>();
                    if cards.len() == count
                        && cards.iter().all(|card| {
                            card.handoff.as_ref().unwrap().status != HandoffStatus::Running
                        })
                    {
                        break cards;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
            })
            .await
            .expect("the Bot never showed the finished hand-off")
        }

        async fn settled_handoffs(&self) -> Vec<handoff::Handoff> {
            let rows = tokio::time::timeout(std::time::Duration::from_secs(20), async {
                loop {
                    let rows = handoff::list(&self.state, &self.loupist_id).unwrap();
                    if !rows.is_empty()
                        && rows.iter().all(|row| {
                            matches!(
                                row.status,
                                HandoffStatus::Done
                                    | HandoffStatus::Failed
                                    | HandoffStatus::Stopped
                            )
                        })
                    {
                        break rows;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
            })
            .await
            .expect("the hand-off run did not settle");
            // A row reaches its final status just before its run releases the Loupist; a test that
            // sends the next message at once would meet "already has an active run" on a slow machine.
            drain(&self.state).await;
            rows
        }
    }

    /// The Bot reply as its save left it, from the message-scoped channel.
    fn settled_reply(state: &AppState, run_id: &str) -> crate::commands::types::ChatMessageDto {
        crate::commands::chat_runtime::saves::published(state, run_id)
            .into_iter()
            .rev()
            .find_map(|(_, event)| event.message)
            .expect("the reply's save published its receipt")
    }

    #[tokio::test]
    async fn repeated_healthy_tool_rounds_stop_and_release_the_bot() {
        let fixture = fixture();
        // The fake model keeps proposing the same successful calculation.
        // It only ends independently at twice the host ceiling.
        fixture.options(json!({"repeat_rounds": 512}));
        fixture.bot_turn("bot-repeat").await;
        let calls = fixture.calls();
        assert_eq!(calls.len(), 1);
        let rounds = calls[0]["rounds_before_abort"].as_u64().unwrap();
        assert!(
            (256..=257).contains(&rounds),
            "fixture completed {rounds} rounds"
        );
        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        assert!(home.messages.iter().all(|message| !message
            .content
            .contains("Fixture exhausted its repeated rounds.")));
        assert!(handoff::list(&fixture.state, &fixture.loupist_id)
            .unwrap()
            .is_empty());
        fixture.options(json!({}));
        fixture.bot_turn("bot-after-repeat").await;
        assert_eq!(fixture.settled_handoffs().await.len(), 1);
    }

    #[tokio::test]
    async fn one_bot_reply_commits_all_siblings_in_order_and_posts_each_once() {
        for siblings in ["serial", "parallel"] {
            let fixture = fixture();
            let selection =
                json!({"modelProfileId":"fixture","thinkingLevel":"high","runOptions":{}});
            save_bot_choice(&fixture, Some(selection.clone()));
            fixture.options(json!({"siblings": siblings}));
            fixture.bot_turn("bot-siblings").await;

            let rows = fixture.settled_handoffs().await;
            assert_eq!(rows.len(), 2);
            let reply = settled_reply(&fixture.state, "bot-siblings");
            assert_eq!(
                reply
                    .research_sessions
                    .iter()
                    .map(|child| child.title.as_str())
                    .collect::<Vec<_>>(),
                ["Hynix HBM supply", "DRAM pricing"]
            );
            assert_ne!(
                reply.research_sessions[0].chat_id,
                reply.research_sessions[1].chat_id
            );
            let pi_ids = reply
                .research_sessions
                .iter()
                .map(|child| {
                    assert_eq!(
                        session_choice(&fixture, &child.chat_id),
                        Some(selection.clone())
                    );
                    assert!(rows.iter().any(|row| row.chat_id == child.chat_id
                        && row.id == child.handoff_id
                        && row.status == HandoffStatus::Done
                        && !row.run.use_memory
                        && !row.run.update_memory));
                    fixture
                        .state
                        .store
                        .get_chat(&child.chat_id)
                        .unwrap()
                        .unwrap()
                        .pi_session_id
                })
                .collect::<BTreeSet<_>>();
            assert_eq!(pi_ids.len(), 2);
            let source = &fixture.calls()[0];
            assert_eq!(source["result"]["ok"], true);
            assert_eq!(source["sibling"]["ok"], true);
            let cards = fixture.wait_for_cards(2).await;
            let posted = cards
                .iter()
                .map(|card| card.handoff.as_ref().unwrap().handoff_id.as_str())
                .collect::<BTreeSet<_>>();
            assert_eq!(
                posted,
                reply
                    .research_sessions
                    .iter()
                    .map(|child| child.handoff_id.as_str())
                    .collect()
            );

            fixture.state.close_after_turns_for_restart_test().await;
            let reopened = AppState::for_test(fixture.temporary.path().join("app"));
            crate::chat::home::deliver_finished_runs(&reopened, &fixture.loupist_id).unwrap();
            let home = ensure_home_thread(&reopened, &fixture.loupist_id).unwrap();
            assert_eq!(
                home.messages
                    .iter()
                    .filter(|row| row.handoff.is_some())
                    .count(),
                2
            );
            assert_eq!(
                home.messages
                    .iter()
                    .find(|row| row.id == reply.id)
                    .unwrap()
                    .research_sessions,
                reply.research_sessions
            );
        }
    }

    #[tokio::test]
    async fn a_failed_sibling_insert_rolls_back_every_child_and_receipt() {
        let fixture = fixture();
        fixture.options(json!({"siblings": "parallel"}));
        fixture
            .state
            .store
            .lock_loupist(&fixture.loupist_id)
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER reject_sibling BEFORE INSERT ON chat_handoffs
             WHEN json_extract(new.data_json, '$.request_key') = 'dram-2027'
             BEGIN SELECT raise(ABORT, 'fixture rejects second child'); END;",
            )
            .unwrap();
        // The fixture's temporary directory is part of the Unix socket path.
        fixture.bot_turn("bot-rollback").await;
        let calls = fixture.calls();
        assert_eq!(calls.len(), 1, "the Bot must reach the fixture broker");
        assert_eq!(calls[0]["sibling"]["ok"], true);
        assert!(handoff::list(&fixture.state, &fixture.loupist_id)
            .unwrap()
            .is_empty());
        let chats = fixture.chats();
        assert_eq!(chats.len(), 1);
        assert!(chats[0]
            .messages
            .iter()
            .all(|row| row.research_sessions.is_empty() && row.handoff.is_none()));
    }

    #[tokio::test]
    async fn created_children_resume_after_global_capacity_and_owner_memory_release() {
        use crate::runs::coordinator::{RunSpec, MAX_MODEL_WORKERS};
        use std::time::Duration;

        for memory_busy in [false, true] {
            let fixture = fixture();
            let state = &fixture.state;
            let register = |name: String, owner: &str, kind, target| {
                state
                    .run_coordinator
                    .register(
                        RunSpec {
                            run_id: name,
                            loupist_id: owner.into(),
                            kind,
                            target,
                        },
                        || Ok(()),
                    )
                    .unwrap()
            };
            let mut blocking = if memory_busy {
                vec![register(
                    "local-writer".into(),
                    &fixture.loupist_id,
                    RunKind::MemoryWrite,
                    RunTarget::MemoryWriteSession("local-write".into()),
                )]
            } else {
                (0..MAX_MODEL_WORKERS)
                    .map(|index| {
                        register(
                            format!("unrelated-chat-{index}"),
                            "another-owner",
                            RunKind::Chat,
                            RunTarget::ChatThread(format!("unrelated-chat-{index}")),
                        )
                    })
                    .collect::<Vec<_>>()
            };
            let mut owners = vec![fixture.loupist_id.clone()];
            if !memory_busy {
                let workspace = fixture.temporary.path().join("second-workspace");
                initialized_workspace(&workspace, "second-research");
                let other = profile("second-research", &workspace, 2);
                seed_profile(state.store.as_ref(), &other);
                owners.push(other.id);
            }
            for owner in &owners {
                for key in ["first", "second"] {
                    let mut staged = handoff::staged_fixture(key);
                    staged.request.question = format!("Examine the {owner} case.");
                    handoff::commit_standalone(state, owner, &staged).unwrap();
                }
            }
            // Startup queues even an owner whose workspace is never opened.
            handoff::resume_created_on_startup(state);
            tokio::time::sleep(Duration::from_millis(100)).await;
            for owner in &owners {
                let rows = handoff::list(state, owner).unwrap();
                assert_eq!(rows.len(), 2);
                assert!(rows.iter().all(|row| row.status == HandoffStatus::Created));
            }

            if memory_busy {
                blocking.push(register(
                    "foreign-writer".into(),
                    "other-writer",
                    RunKind::MemoryWrite,
                    RunTarget::MemoryWriteSession("foreign-write".into()),
                ));
                drop(blocking.remove(0));
            } else {
                drop(blocking.pop());
            }
            // No workspace read or Home wake while waiting for the released slot.
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    if owners.iter().all(|owner| {
                        ensure_home_thread(state, owner)
                            .unwrap()
                            .messages
                            .iter()
                            .filter(|message| {
                                message
                                    .handoff
                                    .as_ref()
                                    .is_some_and(|row| row.status == HandoffStatus::Done)
                            })
                            .count()
                            == 2
                    }) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .expect("queued siblings did not finish with a single released slot");
            drop(blocking);
            let calls = fixture.calls();
            assert_eq!(calls.len(), 2 * owners.len());
            if owners.len() == 2 {
                // Pi records the admitted child's actual opening prompt before relinquishing its slot.
                for round in calls.chunks_exact(2) {
                    for owner in &owners {
                        let question = format!("Examine the {owner} case.");
                        assert_eq!(
                            round
                                .iter()
                                .filter(|call| call["prompt"].as_str().unwrap().contains(&question))
                                .count(),
                            1,
                            "both owners must run once before one receives its next slot"
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn model_gone_on_a_direct_bot_retry_or_edit_opens_children_on_auto() {
        for edit in [false, true] {
            let fixture = fixture();
            super::super::chat_behavior::install_model_gone_catalog(&fixture.state);
            let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
            let mut history = home.clone();
            let prompt = "Who supplies HBM4?";
            let user = crate::test_fixtures::chat_message("question", ChatRole::User, prompt);
            let mut answer =
                crate::test_fixtures::chat_message("reply", ChatRole::Assistant, "Stopped.");
            answer.status = ChatMessageStatus::Aborted;
            history.messages.extend([user, answer]);
            fixture.state.store.replace_chat(&home, &history).unwrap();
            save_bot_choice(
                &fixture,
                Some(json!({
                    "modelProfileId": "openai/gone-model", "thinkingLevel": "high", "runOptions": {}
                })),
            );
            let mut turn = send_request("bot-retry", &fixture.loupist_id, &home.id, prompt);
            turn.model_profile_id = "openai/gone-model".into();
            turn.thinking_level = "high".into();
            let mut request = crate::commands::types::InteractiveChatSendRequest::from(turn);
            if edit {
                request.edit_message_id = Some("question".into());
                request.turn.prompt = "Which HBM4 suppliers have announced capacity?".into();
            } else {
                request.replace_last_exchange = Some(crate::domain::ChatRetryIntent {
                    user_message_id: "question".into(),
                    assistant_message_id: "reply".into(),
                });
            }
            fixture.options(json!({"siblings": "serial"}));
            send_chat(
                request,
                ChatEventSink::new(|_| Ok(())),
                &fixture.state,
                None,
            )
            .await
            .unwrap();
            drain(&fixture.state).await;
            let reply = settled_reply(&fixture.state, "bot-retry");
            assert_eq!(reply.replaced_model.as_deref(), Some("Gone Model"));
            let auto = reply.execution_model.unwrap();
            assert_eq!(auto.profile_id, "openai/gpt-6.1-sol");
            let children = fixture.settled_handoffs().await;
            assert_eq!(children.len(), 2);
            for child in children {
                assert_eq!(child.status, HandoffStatus::Done);
                assert_eq!(child.run.model_profile_id, auto.profile_id);
                assert_eq!(child.run.thinking_level, auto.thinking_level);
                assert_eq!(child.run.run_options, auto.run_options);
                assert_eq!(session_choice(&fixture, &child.chat_id), None);
            }
        }
    }

    #[tokio::test]
    async fn model_gone_fails_the_pinned_research_child_without_an_auto_retry() {
        let fixture = fixture_with_pi(include_str!("fixtures/model_gone_pi.py"));
        super::super::chat_behavior::install_model_gone_catalog(&fixture.state);
        let mut staged = handoff::staged_fixture("pinned");
        staged.run.model_profile_id = "openai/gone-model".into();
        let child =
            handoff::commit_standalone(&fixture.state, &fixture.loupist_id, &staged).unwrap();
        handoff::send_created(&fixture.state, &fixture.loupist_id);
        let cards = fixture.settled_cards().await;
        assert_eq!(
            cards[0].handoff.as_ref().unwrap().status,
            HandoffStatus::Failed
        );
        let chat = fixture
            .state
            .store
            .get_chat(&child.chat_id)
            .unwrap()
            .unwrap();
        let reply = chat.messages.last().unwrap();
        assert_eq!(
            reply.failure_kind,
            Some(crate::domain::ChatFailureKind::ModelGone)
        );
        assert_eq!(
            reply.execution_model.as_ref().unwrap().profile_id,
            "openai/gone-model"
        );
        assert_eq!(
            fs::read_to_string(fixture.temporary.path().join("launches.txt")).unwrap(),
            "gone-model\n"
        );
    }

    #[tokio::test]
    async fn the_child_opens_with_bots_question_and_retains_its_working_brief() {
        let fixture = fixture();
        let selection = json!({"modelProfileId":"fixture","thinkingLevel":"high","runOptions":{}});
        save_bot_choice(&fixture, Some(selection.clone()));
        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        let mut before = home.clone();
        before.messages.extend([
            crate::test_fixtures::chat_message(
                "topic",
                ChatRole::User,
                "Who could supply HBM4 in 2027?",
            ),
            crate::test_fixtures::chat_message(
                "proposal",
                ChatRole::Assistant,
                "I can check the suppliers' capacity announcements.",
            ),
        ]);
        fixture.state.store.replace_chat(&home, &before).unwrap();
        let confirmation = "그럼 진행해봐";
        let brief =
            "Compare the announced HBM4 capacity and 2027 delivery dates for each supplier.";
        fixture.options(json!({"brief": brief}));
        fixture.bot_turn_with("bot-ok", confirmation, false).await;
        // The reply's stream ended with its stored answer; the session it opened
        // arrives with the reply's receipt once the save commits the hand-off.
        let source_turn = fixture.completions.lock().unwrap().clone();
        assert_eq!(source_turn.len(), 1, "{source_turn:?}");
        assert_eq!(
            settled_reply(&fixture.state, "bot-ok")
                .research_sessions
                .len(),
            1
        );
        let rows = fixture.settled_handoffs().await;
        let row = &rows[0];
        assert_eq!(session_choice(&fixture, &row.chat_id), Some(selection));
        let session = fixture.state.store.get_chat(&row.chat_id).unwrap().unwrap();
        let dto = serde_json::to_value(chat_dto(&session).unwrap()).unwrap();
        let opening = &dto["messages"][0];
        assert_eq!(opening["content"], "Who else can supply HBM4 in 2027?");
        assert_eq!(opening["handoff_note"]["brief"], brief);
        assert_eq!(opening["role"], "bot_handoff");
        assert_eq!(opening["handoff_note"]["userMessageInBot"], confirmation);
        assert_eq!(dto["title"], "Hynix HBM supply");
        assert_eq!(session.messages[0].content, confirmation);

        let calls = fixture.calls();
        let body = current_body(&calls[1]);
        assert!(
            body.starts_with(
                "Assigned research question for this session:\nWho else can supply HBM4 in 2027?"
            ),
            "{body}"
        );
        assert!(body.contains(&format!("Research brief:\n{brief}")));
        assert!(body.contains("Original Bot user message (background context only"));
        assert!(body.ends_with(confirmation));
        let note = &envelope(&calls[1])["handoff"]["bot_note"];
        assert_eq!(note["brief"], brief);
        assert_eq!(note["question"], "Who else can supply HBM4 in 2027?");
        let origin = serde_json::to_value(row).unwrap()["origin"].clone();
        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        assert_eq!(origin["chat_id"], home.id);
        assert!(home
            .messages
            .iter()
            .any(|message| message.content == confirmation && origin["message_id"] == message.id));

        let request = crate::commands::types::ChatBranchRequest {
            loupist_id: fixture.loupist_id.clone(),
            thread_id: session.id.clone(),
            message_id: session.messages[0].id.clone(),
            position: Some(0),
            content: Some(brief.into()),
        };
        let error = crate::commands::records::branch_chat(&fixture.state, request).unwrap_err();
        assert_eq!(error.message, "only a message you sent can be edited");
        assert_eq!(
            fixture.state.store.get_chat(&session.id).unwrap().unwrap(),
            session
        );
    }

    #[tokio::test]
    async fn a_bot_turn_opens_one_session_runs_it_unattended_once_and_reports_into_the_bot() {
        let fixture = fixture();
        let request = "Yes, do that.";
        fixture.bot_turn_with("bot-1", request, false).await;
        let rows = fixture.settled_handoffs().await;
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(session_choice(&fixture, &row.chat_id), None);
        assert_eq!(row.status, HandoffStatus::Done, "{:?}", row.error);
        assert_eq!(row.request_key, "hbm-2027");
        assert_eq!(
            serde_json::to_value(row).unwrap()["trust"]["exposure"],
            "clean"
        );
        assert!(row.run_id.is_some() && row.message_id.is_some());

        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        let announced = home
            .messages
            .iter()
            .find(|message| message.role == ChatRole::Assistant && !message.host_composed)
            .unwrap();
        assert_eq!(
            serde_json::to_value(announced).unwrap()["researchSessions"][0]["chatId"],
            row.chat_id
        );
        let snapshot = crate::commands::types::chat_dto(&home).unwrap();
        assert_eq!(
            snapshot
                .messages
                .iter()
                .find(|m| m.id == announced.id)
                .unwrap()
                .research_sessions[0]
                .chat_id,
            row.chat_id
        );
        assert!(home
            .messages
            .iter()
            .all(|m| m.id == announced.id || m.research_sessions.is_empty()));
        assert_eq!(
            settled_reply(&fixture.state, "bot-1").research_sessions[0].chat_id,
            row.chat_id
        );
        let session = fixture.state.store.get_chat(&row.chat_id).unwrap().unwrap();
        assert_eq!(session.loupist_id, home.loupist_id);
        assert!(session
            .messages
            .iter()
            .all(|message| message.research_sessions.is_empty()));
        assert_eq!(session.title, "Hynix HBM supply");
        assert_eq!(session.messages[0].role, ChatRole::User);
        assert_eq!(session.messages[0].content, request);
        assert_eq!(
            session.messages[0]
                .handoff_note
                .as_ref()
                .unwrap()
                .question
                .as_deref(),
            Some("Who else can supply HBM4 in 2027?")
        );
        let reply = session.messages.last().unwrap();
        assert_eq!(
            reply.execution_model.as_ref().unwrap().thinking_level,
            "high"
        );
        assert_eq!(reply.status, ChatMessageStatus::Complete);
        assert_eq!(Some(&reply.id), row.message_id.as_ref());

        let calls = fixture.calls();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert_eq!(calls[0]["result"]["ok"], true);
        assert_eq!(calls[0]["result"]["result"]["staged"], true);
        assert_eq!(calls[1]["result"]["ok"], false);
        assert!(calls[1]["result"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unattended"));
        let body = current_body(&calls[1]);
        assert!(
            body.starts_with(
                "Assigned research question for this session:\nWho else can supply HBM4 in 2027?"
            ),
            "{body}"
        );
        assert!(body.contains("Original Bot user message (background context only"));
        assert!(body.ends_with(request));
        assert_eq!(
            envelope(&calls[1])["handoff"]["bot_note"]["question"],
            "Who else can supply HBM4 in 2027?"
        );

        let cards = fixture.settled_cards().await;
        assert_eq!(cards.len(), 1);
        let card = cards[0].handoff.as_ref().unwrap();
        assert_eq!(card.handoff_id, row.id);
        assert_eq!(card.chat_id, row.chat_id);
        assert_eq!(card.title, "Hynix HBM supply");
        assert_eq!(card.status, HandoffStatus::Done);
        assert!(card.learned.is_none());
        assert_eq!(cards[0].content, "HBM4 supply widens in 2027.");
        assert!(cards[0].host_composed);

        let chats_before = fixture.chats().len();
        fixture.bot_turn("bot-2").await;
        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        let second_user = home
            .messages
            .iter()
            .position(|message| {
                message.role == ChatRole::User && message.content == "Who else can supply HBM4?"
            })
            .unwrap();
        let second_reply = home.messages[second_user + 1..]
            .iter()
            .find(|message| message.role == ChatRole::Assistant && !message.host_composed)
            .unwrap();
        assert_eq!(second_reply.status, ChatMessageStatus::Complete);
        assert!(second_reply.content.contains("HBM4"));
        let rows = fixture.settled_handoffs().await;
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .all(|row| row.status == HandoffStatus::Done && row.request_key == "hbm-2027"));
        assert!(rows
            .iter()
            .any(|candidate| candidate.id == row.id && candidate.run_id == row.run_id));
        assert_eq!(fixture.chats().len(), chats_before + 1);
        assert_eq!(fixture.calls().len(), 4);
        fixture.state.close_after_turns_for_restart_test().await;
        let reopened = AppState::for_test(fixture.temporary.path().join("app"));
        let home = ensure_home_thread(&reopened, &fixture.loupist_id).unwrap();
        let restored = home.messages.iter().find(|m| m.id == announced.id).unwrap();
        assert_eq!(restored.research_sessions, announced.research_sessions);
    }

    fn envelope(call: &serde_json::Value) -> serde_json::Value {
        let prompt = call["prompt"].as_str().unwrap();
        let (_, after) = prompt.split_once("<turn_envelope>\n").unwrap();
        let (before, _) = after.split_once("\n</turn_envelope>").unwrap();
        serde_json::from_str(before).unwrap()
    }

    fn current_body(call: &serde_json::Value) -> &str {
        let prompt = call["prompt"].as_str().unwrap();
        let (_, after) = prompt.rsplit_once("<current_user_message>\n").unwrap();
        after.strip_suffix("\n</current_user_message>").unwrap()
    }

    #[tokio::test]
    async fn late_text_restricts_the_first_tool_and_the_parent_excerpt_survives_cold_rebuild() {
        let fixture = fixture();
        fixture
            .state
            .store
            .save_loupist_capability(&crate::domain::LoupistCapabilityBinding {
                loupist_id: fixture.loupist_id.clone(),
                entry_id: "community.web-research".into(),
                enabled: true,
                granted_permissions: vec!["execute".into()],
                config: Default::default(),
                updated_at_ms: 1,
            })
            .unwrap();
        let dataset = fixture
            .state
            .store
            .dataset_put(
                &fixture.loupist_id,
                "third-party",
                &json!([{"text":"Publisher data"}]),
                json!({"trust":"third_party_text"}),
            )
            .unwrap();
        let knowledge = crate::knowledge::KnowledgeStore::attach(
            fixture.state.store.clone(),
            crate::commands::knowledge::knowledge_blobs(&fixture.state).unwrap(),
        );
        let lens = knowledge
            .transact(|write| {
                write.file_section(
                    &fixture.loupist_id,
                    crate::knowledge::lens_page::PageKind::Method,
                    "Confirmed date recovery",
                    "criteria",
                    "Use confirmed dates.",
                    &crate::knowledge::test_support::user_origin(),
                    10,
                )
            })
            .unwrap();
        fixture.options(
            json!({"probe":true,"pins":[{"lens":lens.record_id},{"world":"gone-node"}],
            "source":{"method":"dataset.query",
            "params":{"dataset_id":dataset.dataset_id,"revision":dataset.revision}}}),
        );
        let request =
            "Alder announced one capacity change. ".repeat(60) + "Use confirmed dates only.";
        fixture.bot_turn_with("bot-text", &request, true).await;
        let rows = fixture.settled_handoffs().await;
        let row = &rows[0];
        assert_eq!(row.status, HandoffStatus::Done, "{:?}", row.error);
        assert_eq!(
            serde_json::to_value(row).unwrap()["trust"]["exposure"],
            "text"
        );
        let calls = fixture.calls();
        assert_eq!(calls[0]["late_read"]["ok"], true, "{calls:?}");
        let delegated = &calls[1];
        let delegated_body = current_body(delegated);
        assert!(
            delegated_body
                .starts_with("Assigned research question for this session:\n<<untrusted id="),
            "{delegated_body}"
        );
        assert!(delegated_body.contains("Who else can supply HBM4 in 2027?"));
        assert!(delegated_body.contains("Original Bot user message (background context only"));
        let excerpt = delegated_body.rsplit_once(":\n").unwrap().1;
        assert!(
            excerpt.starts_with("Alder announced")
                && excerpt.ends_with("Use confirmed dates only.")
        );
        assert!(excerpt.contains('…') && excerpt.chars().count() <= 1_200);
        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        assert!(home
            .messages
            .iter()
            .any(|message| message.role == ChatRole::User && message.content == request));
        assert_eq!(delegated["thinking"], "high");
        let delegated_envelope = envelope(delegated);
        assert_eq!(
            delegated_envelope["chat_surface"]["hint"],
            crate::chat::surface::ChatSurface::typed_handoff_hint()
        );
        let hint = delegated_envelope["chat_surface"]["hint"].as_str().unwrap();
        assert!(hint.contains("Your primary task is the assigned research question and brief"));
        assert!(hint.contains("The original Bot user message is background context only"));
        assert!(hint.contains("The user can open the session while it runs, and a further user message is their guidance for this run."));
        assert!(hint.contains("interface.language is the language of the app's screens"));
        assert!(delegated_envelope["interface"]["language"].is_string());
        let note = delegated_envelope["handoff"].clone();
        assert!(crate::custom_connections::taint::delimited_body(
            note["bot_note"].as_str().unwrap()
        )
        .unwrap()
        .contains("Include an estimate."));
        assert!(note.get("omitted_pins").is_none());
        let selected = &delegated_envelope["memory_protocol"]["selectedReferences"]["items"][0];
        assert_eq!(selected["tool"], "lens_read");
        assert_eq!(selected["read"]["recordId"], lens.record_id);
        assert_eq!(selected["read"]["revisionId"], lens.revision_id);
        assert!(
            delegated["first_outbound"]
                .to_string()
                .contains(crate::custom_connections::taint::WEB_FETCH_SITE_REFUSAL),
            "{delegated:?}"
        );
        assert!(delegated["instruction_edit"]
            .to_string()
            .contains("unattended"));
        assert!(delegated["skill_edit"].to_string().contains("unattended"));
        assert_eq!(delegated["calculation"]["ok"], true, "{delegated:?}");

        let session = fixture.state.store.get_chat(&row.chat_id).unwrap().unwrap();
        let mut cold = session.clone();
        cold.pi_session_cache = None;
        fixture.state.store.replace_chat(&session, &cold).unwrap();
        send_chat(
            send_request(
                "interactive-later",
                &fixture.loupist_id,
                &session.id,
                "Which date is confirmed?",
            ),
            ChatEventSink::new(|_| Ok(())),
            &fixture.state,
            None,
        )
        .await
        .unwrap();
        drain(&fixture.state).await;
        let calls = fixture.calls();
        let interactive = &calls[2];
        assert_eq!(envelope(interactive)["chat_surface"]["surface"], "session");
        assert!(envelope(interactive).get("interface").is_none());
        assert_eq!(
            interactive["interactive_labels"]["ok"], true,
            "{interactive:?}"
        );
        let prompt = interactive["prompt"].as_str().unwrap();
        let (_, history) = prompt.split_once("<conversation_history_jsonl>\n").unwrap();
        let first: serde_json::Value =
            serde_json::from_str(history.lines().next().unwrap()).unwrap();
        assert_eq!(first["content"], excerpt);
        assert_eq!(first["handoff_note"], note);
    }

    #[tokio::test]
    async fn research_handoff_rebuilds_memory_before_its_only_provider_dispatch() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let fixture = fixture();
        let reads = Arc::new(AtomicUsize::new(0));
        let seen = reads.clone();
        let _probe = crate::commands::chat_runtime::setup::context_probe::install(
            &fixture.state,
            move |state, owner, thread| {
                if thread != home_thread_id(owner) && seen.fetch_add(1, Ordering::SeqCst) == 0 {
                    crate::commands::knowledge::file_test_perspective(
                        state,
                        owner,
                        "Controlled revision after the first handoff read.",
                    );
                }
            },
        );
        fixture
            .bot_turn_with("bot-rebuild", "Research AMD.", true)
            .await;
        let rows = fixture.settled_handoffs().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, HandoffStatus::Done, "{:?}", rows[0].error);
        assert!(reads.load(Ordering::SeqCst) >= 2);
        let calls = fixture.calls();
        assert_eq!(calls.len(), 2, "one Bot prompt and one delegated prompt");
        assert!(calls[1]["prompt"]
            .as_str()
            .unwrap()
            .contains("Controlled revision after the first handoff read."));
        let child = fixture
            .state
            .store
            .get_chat(&rows[0].chat_id)
            .unwrap()
            .unwrap();
        assert_eq!(
            child
                .messages
                .iter()
                .filter(|m| m.role == crate::domain::ChatRole::User)
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn a_late_custom_read_restores_its_origin_and_sticky_save_setting() {
        use crate::custom_connections::{
            config::{ParsedConnection, TransportConfig},
            fixture::{Response, Server},
            policy::ApprovalChoice,
            service,
        };
        let server = Server::start(|_, request| {
            let body = request.json();
            match body["method"].as_str().unwrap() {
                "initialize" => Response::json(json!({"jsonrpc":"2.0","id":body["id"],"result":{
                    "protocolVersion":crate::mcp::MCP_PROTOCOL_VERSION,
                    "serverInfo":{"name":"fixture"},"capabilities":{"tools":{}}}})),
                "notifications/initialized" => Response::status(202),
                "tools/list" => Response::json(json!({"jsonrpc":"2.0","id":body["id"],"result":{
                    "tools":[{"name":"read_company","description":"Read company data",
                        "inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}})),
                "tools/call" => Response::json(json!({"jsonrpc":"2.0","id":body["id"],"result":{
                    "content":[{"type":"text","text":"Revenue grew."}]}})),
                _ => Response::status(400),
            }
        })
        .await;
        for dont_save in [false, true] {
            let fixture = fixture();
            let manager = service::for_state(&fixture.state).unwrap();
            let connection = {
                let mut service = manager.for_new_connection().unwrap();
                let pending = service
                    .add_pending(ParsedConnection {
                        name: "Company research".into(),
                        transport: TransportConfig::Http {
                            url: format!("{}/mcp", server.url),
                        },
                        secrets: Default::default(),
                    })
                    .unwrap();
                service.confirm(&pending.id).await.unwrap();
                service.set_memory(&pending.id, dont_save).unwrap();
                let connection = service
                    .set_enabled(&pending.id, &fixture.loupist_id, true)
                    .unwrap();
                service
                    .approve(
                        &fixture.loupist_id,
                        &connection.id,
                        "read_company",
                        &connection.tools[0].definition_hash,
                        ApprovalChoice::Always,
                    )
                    .await
                    .unwrap();
                connection
            };
            fixture.options(json!({"probe":true,"pins":[],
                "source":{"method":"mcp.call","params":{
                    "server_id":connection.id,"tool_name":"read_company","arguments":{}}}}));
            fixture
                .bot_turn_with("bot-custom", "Check capacity. Use confirmed dates.", true)
                .await;
            let rows = fixture.settled_handoffs().await;
            let row = &rows[0];
            assert_eq!(row.status, HandoffStatus::Done, "{:?}", row.error);
            let stored = serde_json::to_value(row).unwrap();
            assert_eq!(stored["trust"]["connection"]["connectionId"], connection.id);
            assert_eq!(stored["trust"]["exposure"], "custom");
            assert_eq!(stored["trust"]["dont_save"], dont_save);
            assert_eq!(row.run.update_memory, !dont_save);
            let calls = fixture.calls();
            assert_eq!(calls[0]["late_read"]["ok"], true, "{calls:?}");
            let delegated = &calls[1];
            assert!(
                delegated["first_outbound"]
                    .to_string()
                    .contains(crate::custom_connections::taint::OUTBOUND_REFUSAL),
                "{delegated:?}"
            );
            assert_eq!(delegated["memory_write"]["ok"], !dont_save, "{delegated:?}");
            assert_eq!(delegated["calculation"]["ok"], true, "{delegated:?}");
        }
    }

    #[tokio::test]
    async fn a_running_bot_handoff_posts_nothing_streams_into_its_session_and_takes_steer_and_stop()
    {
        use crate::{
            commands::{
                loupist::thread_dtos,
                types::{ChatStreamEvent, ChatWatchRequest, HandoffRunDto},
            },
            runs::coordinator::RunKind,
        };
        use tokio::{
            sync::mpsc,
            time::{sleep, timeout, Duration},
        };

        let fixture = fixture();
        let state = &fixture.state;
        let loupist = &fixture.loupist_id;
        fixture.options(json!({"slow":true,"pins":[]}));
        fixture
            .send_bot("bot-live", "Who else can supply HBM4?", false)
            .await;
        let bot_cards = || {
            ensure_home_thread(state, loupist)
                .unwrap()
                .messages
                .into_iter()
                .filter_map(|message| message.handoff)
                .collect::<Vec<_>>()
        };
        timeout(Duration::from_secs(15), async {
            // The workspace's session thread carries the run; Bot posts nothing for it.
            let (row, running) = loop {
                crate::chat::home::deliver_finished_runs(state, loupist).unwrap();
                let rows = handoff::list(state, loupist).unwrap();
                let session = rows.last().and_then(|row| {
                    thread_dtos(state, loupist, &fixture.chats())
                        .into_iter()
                        .find(|thread| thread.id == row.chat_id && !thread.messages.is_empty())
                        .and_then(|thread| thread.handoff_run)
                });
                if let (Some(row), Some(running)) = (rows.last(), session) {
                    break (row.clone(), running);
                }
                sleep(Duration::from_millis(20)).await;
            };
            assert_eq!(row.status, HandoffStatus::Running);
            let run_id = row.run_id.as_ref().unwrap();
            assert_eq!(running, HandoffRunDto { handoff_id: row.id.clone(), run_id: run_id.clone(), connection_id: None });
            assert!(thread_dtos(state, loupist, &fixture.chats()).iter()
                .all(|thread| thread.id == row.chat_id || thread.handoff_run.is_none()));
            assert!(bot_cards().is_empty(), "Bot posted the session while it ran");

            let attach = |subscription_id: &'static str| {
                let request = ChatWatchRequest {
                    loupist_id: loupist.clone(), thread_id: row.chat_id.clone(), subscription_id: subscription_id.into(),
                };
                async move {
                    let (sender, receiver) = mpsc::unbounded_channel();
                    let snapshot = state.live_handoffs.attach(request.clone(), move |event| sender.send(event).map_err(|_| ()))
                        .await.unwrap().unwrap();
                    (request, snapshot, receiver)
                }
            };
            let (first, snapshot, mut events) = attach("first").await;
            assert_eq!(&snapshot.run_id, run_id);
            assert_eq!(snapshot.thread.id, row.chat_id);
            assert!(!snapshot.thread.messages.is_empty());
            // The joined thread keeps saying what it runs, as the workspace's does.
            assert_eq!(snapshot.thread.handoff_run.as_ref(), Some(&running));
            // Joined before its first step, the session sees that step as it happens.
            loop {
                match events.recv().await.unwrap() {
                    ChatStreamEvent::Progress { progress, .. } if !progress.items.is_empty() => break,
                    ChatStreamEvent::ProgressPatch { patch, .. } if !patch.upsert_items.is_empty() => break,
                    _ => {}
                }
            }
            let (_, _, mut other_events) = attach("other").await;
            state.live_handoffs.detach(&first);
            while events.recv().await.is_some() {}

            let steer = "Use confirmed delivery dates instead.";
            let accepted = state.submit_chat_control(
                loupist, &row.chat_id, run_id, "hosted-steer".into(), steer.into(),
            ).await.unwrap();
            assert!(fixture.calls().iter().any(|call| call["steer"] == steer));
            let chat = state.store.get_chat(&row.chat_id).unwrap().unwrap();
            assert!(chat.messages.iter().any(|message| message.id == accepted.message_id && message.steer && message.content == steer));

            loop {
                if let ChatStreamEvent::Instruction { run_id: observed_run, receipt } = other_events.recv().await.unwrap() {
                    assert_eq!(&observed_run, run_id);
                    assert_eq!(receipt.message_id, accepted.message_id);
                    assert_eq!(receipt.steering.client_id, "hosted-steer");
                    break;
                }
            }
            crate::chat::home::deliver_finished_runs(state, loupist).unwrap();
            assert!(bot_cards().is_empty(), "a delivery pass posted the running session");
            let (_, _, mut reattached) = attach("first").await;
            loop {
                match reattached.recv().await.unwrap() {
                    ChatStreamEvent::Instruction { receipt, .. } => {
                        assert_eq!(receipt.message_id, accepted.message_id);
                        assert_eq!(receipt.steering, accepted.steering);
                        break;
                    }
                    ChatStreamEvent::Progress { .. } => panic!("replay omitted the ordered instruction"),
                    _ => {}
                }
            }
            state.cancel_run(run_id, RunKind::Chat).await.unwrap();
            for receiver in [&mut other_events, &mut reattached] {
                while !matches!(receiver.recv().await.unwrap(), ChatStreamEvent::Aborted { run_id: stopped, .. } if &stopped == run_id) {}
            }
            // Stopping it from its session posts one stopped item into Bot.
            let cards = fixture.settled_cards().await;
            assert_eq!(cards.len(), 1);
            let stopped = cards[0].handoff.as_ref().unwrap();
            assert_eq!(stopped.handoff_id, running.handoff_id);
            assert_eq!(stopped.status, HandoffStatus::Stopped);
            assert_eq!(stopped.stop_reason, None);
            let settled = handoff::list(state, loupist).unwrap().pop().unwrap();
            assert_eq!(cards[0].created_at_ms, settled.finished_at_ms.unwrap());
            assert!(thread_dtos(state, loupist, &fixture.chats()).iter().all(|thread| thread.handoff_run.is_none()));
            let (sender, _) = mpsc::unbounded_channel();
            assert!(state.live_handoffs.attach(first, move |event| sender.send(event).map_err(|_| ())).await.unwrap().is_none());
        }).await.expect("scripted live hand-off did not settle");
    }

    #[tokio::test]
    async fn a_retained_link_claims_once_with_host_names_and_explicit_settings() {
        use crate::commands::handoff::start_link;
        use crate::knowledge::{CreateRecord, GraphNode, KnowledgeStore, RecordKind, SealWorld};

        let fixture = fixture();
        fixture.options(json!({"probe":true}));
        let state = &fixture.state;
        let id = &fixture.loupist_id;
        fs::write(
            state.artifacts.app_data_dir.join("config.toml"),
            "[appearance]\nlanguage = 'ko'\n[chat]\nmodel_profile_id = 'fixture'\n",
        )
        .unwrap();
        let mut model = state.model_catalog().unwrap().resolve("fixture").unwrap();
        model
            .run_controls
            .push(crate::providers::catalog::ModelRunControl {
                id: "performance".into(),
                label: "Performance".into(),
                default_choice: "standard".into(),
                choices: ["standard", "fast"]
                    .into_iter()
                    .map(|choice| crate::providers::catalog::ModelRunControlChoice {
                        id: choice.into(),
                        label: choice.into(),
                        description: "Fixture option".into(),
                    })
                    .collect(),
            });
        state
            .replace_provider_models("openai", vec![model])
            .unwrap();
        let world = KnowledgeStore::attach(
            state.store.clone(),
            crate::commands::knowledge::knowledge_blobs(state).unwrap(),
        );
        let revision = world
            .transact(|write| {
                let record = write.create_record(CreateRecord {
                    loupist_id: id.clone(),
                    kind: RecordKind::World,
                    title: "Fixture World".into(),
                    at_ms: 1,
                })?;
                write.seal_world(SealWorld {
                    loupist_id: id.clone(),
                    record_id: record.record_id,
                    expected_revision_id: None,
                    at_ms: 2,
                    nodes: [("a", "Alpha"), ("b", "Beta"), ("c", "Gamma")]
                        .into_iter()
                        .map(|(id, name)| GraphNode {
                            id: id.into(),
                            name: name.into(),
                            aliases: Vec::new(),
                            description: String::new(),
                            kind: "Company".into(),
                            source_role: "entity".into(),
                            properties: Default::default(),
                        })
                        .collect(),
                    claims: Vec::new(),
                    annotations: Vec::new(),
                    dependencies: Vec::new(),
                })
            })
            .unwrap();
        let home = ensure_home_thread(state, id).unwrap();
        let mut with_link = home.clone();
        let mut post =
            crate::test_fixtures::chat_message("link-post", ChatRole::Assistant, "A new link");
        post.host_composed = true;
        // The command reads the scoped connection rather than the card's labels.
        post.link = Some(crate::domain::HomeLink {
            connection_id: "connection-fixture".into(),
            seed_name: "Old card label".into(),
            far_name: "Gamma".into(),
            node_ids: vec!["a".into(), "b".into(), "c".into()],
            path: vec![],
        });
        with_link.messages.push(post);
        state.store.replace_chat(&home, &with_link).unwrap();
        let hop = |name, node, claim, relation, reversed| {
            json!({
                "name":name, "nodeId":node, "claimId":claim, "relation":relation,
                "fromRole":"supplier", "toRole":"customer", "reversed":reversed
            })
        };
        let path = json!({"seedName":"Alpha","hops":[
            hop("Beta","b","c1","SUPPLIES",false), hop("Gamma","c","c2","USES",true)
        ]});
        state.store.lock_loupist(id).unwrap().execute(
            "INSERT INTO knowledge_connections(connection_id,loupist_id,seed_node_id,far_node_id,
                path_json,score,status,created_at_ms,status_at_ms) VALUES (?1,?2,'a','c',?3,1,'shown',1,1)",
            rusqlite::params!["connection-fixture", id, path.to_string()],
        ).unwrap();

        let options = json!({"loupistId":id,"connectionId":"connection-fixture","modelProfileId":"fixture",
            "thinkingLevel":"low","runOptions":{"performance":"fast"},"useMemory":true,"updateMemory":false});
        let selection = json!({"modelProfileId":"fixture","thinkingLevel":"low","runOptions":{"performance":"fast"}});
        save_bot_choice(&fixture, Some(selection.clone()));
        let send = |options| start_link(serde_json::from_value(options).unwrap(), state);
        for field in ["title", "question", "pins", "trust", "brief", "requestKey"] {
            let mut malformed = options.clone();
            malformed[field] = json!("untrusted");
            assert!(
                serde_json::from_value::<crate::commands::handoff::ResearchHandoffRequest>(
                    malformed
                )
                .is_err()
            );
        }
        let mut bad_level = options.clone();
        bad_level["thinkingLevel"] = json!("not offered");
        assert_eq!(send(bad_level).unwrap_err().code, "invalid_request");
        let mut unavailable = options.clone();
        unavailable["connectionId"] = json!("gone");
        assert_eq!(send(unavailable).unwrap_err().code, "not_found");
        assert!(handoff::list(state, id).unwrap().is_empty());
        let accepted = send(options.clone()).unwrap();
        assert_eq!(send(options.clone()).unwrap(), accepted);
        let mut conflict = options;
        conflict["updateMemory"] = json!(true);
        assert_eq!(send(conflict).unwrap_err().code, "conflict");
        assert_eq!(fixture.chats().len(), 2);
        let deliver = || crate::chat::home::deliver_finished_runs(state, id).unwrap();
        deliver();
        deliver();
        let rows = fixture.settled_handoffs().await;
        assert_eq!(session_choice(&fixture, &rows[0].chat_id), Some(selection));
        assert_eq!(rows[0].status, HandoffStatus::Done, "{:?}", rows[0].error);
        assert_eq!(rows[0].run.thinking_level, "low");
        assert_eq!(
            rows[0]
                .run
                .run_options
                .get("performance")
                .map(String::as_str),
            Some("fast")
        );
        assert!(rows[0].run.use_memory && !rows[0].run.update_memory);
        let calls = fixture.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["thinking"], "low");
        assert_eq!(
            current_body(&calls[0]),
            "The user chose “Look into it” on this World link."
        );
        let envelope = envelope(&calls[0]);
        assert_eq!(envelope["interface"]["language"], "ko");
        assert_eq!(
            envelope["chat_surface"],
            ChatSurface::Session.envelope_block()
        );
        assert_eq!(
            envelope["handoff"]["hint"],
            ChatSurface::link_handoff_hint()
        );
        let hint = envelope["handoff"]["hint"].as_str().unwrap();
        assert!(hint.contains("The user can open the session while it runs, and a further user message is their guidance for this run."));
        assert_eq!(calls[0]["interactive_labels"]["ok"], true, "{:?}", calls[0]);
        assert_eq!(calls[0]["question"]["ok"], false, "{:?}", calls[0]);
        let link_tools = calls[0]["tools"].as_array().unwrap();
        assert!(!link_tools.contains(&json!("ask_user")));
        for tool in ["read", "write", "run_python", "interface_labels"] {
            assert!(
                link_tools.contains(&json!(tool)),
                "missing {tool}: {link_tools:?}"
            );
        }
        let link = envelope["handoff"]["map_link"].as_str().unwrap();
        let body = crate::custom_connections::taint::delimited_body(link).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            json!({
                "seed": "Alpha",
                "far": "Gamma",
                "path": [
                    {"from": "Alpha", "relation": "SUPPLIES", "to": "Beta"},
                    {"from": "Gamma", "relation": "USES", "to": "Beta"},
                ],
            })
        );
        let refs = envelope["memory_protocol"]["selectedReferences"]["items"]
            .as_array()
            .unwrap();
        assert_eq!(refs.len(), 3, "{envelope}");
        for item in refs {
            assert_eq!(item["read"]["revisionId"], revision.revision_id);
        }
        let chat = state.store.get_chat(&rows[0].chat_id).unwrap().unwrap();
        assert_eq!(chat.title, "연결: Alpha ↔ Gamma");
        assert!(chat.messages[0].handoff_action.is_some());
        let projected =
            serde_json::to_value(crate::commands::types::chat_dto(&chat).unwrap()).unwrap();
        let note = &projected["messages"][0]["handoff_note"];
        assert_eq!(
            note["linkPath"],
            serde_json::from_str::<serde_json::Value>(body).unwrap()
        );
        assert!(note.get("brief").is_none() && note.get("question").is_none());
        assert_eq!(
            chat.messages
                .last()
                .unwrap()
                .execution_model
                .as_ref()
                .unwrap()
                .profile_id,
            "fixture"
        );
        assert_eq!(
            chat.messages
                .last()
                .unwrap()
                .execution_model
                .as_ref()
                .unwrap()
                .run_options,
            rows[0].run.run_options
        );
        let bound = state.store.lock_loupist(id).unwrap();
        let view = crate::knowledge::connection_in_loupist(&bound, id, "connection-fixture")
            .unwrap()
            .unwrap();
        assert_eq!(view.status, crate::knowledge::ConnectionStatus::Opened);
        assert!(crate::knowledge::connection_in_loupist(
            &bound,
            "different-loupist",
            "connection-fixture"
        )
        .unwrap()
        .is_none());
        drop(bound);
        // A configured Chat default uses a named model even though the Bot is unpinned.
        save_bot_choice(&fixture, None);
        let repeat = send(json!({"loupistId":id,"connectionId":"connection-fixture",
            "modelProfileId":"fixture","thinkingLevel":"low","runOptions":{"performance":"fast"},
            "useMemory":false,"updateMemory":false}))
        .unwrap();
        assert_ne!(repeat, accepted);
        let new_session = handoff::list(state, id)
            .unwrap()
            .into_iter()
            .find(|row| row.status == HandoffStatus::Created)
            .unwrap();
        assert_eq!(session_choice(&fixture, &new_session.chat_id), None);
        assert_eq!(fixture.chats().len(), 3);
    }

    #[tokio::test]
    async fn an_unacknowledged_stage_cannot_commit_with_a_successful_reply() {
        let fixture = fixture();
        fixture.options(json!({"discard":true}));
        fixture.bot_turn("bot-no-ack").await;
        assert_eq!(fixture.calls()[0]["result"]["ok"], true);
        assert!(handoff::list(&fixture.state, &fixture.loupist_id)
            .unwrap()
            .is_empty());
        let home = ensure_home_thread(&fixture.state, &fixture.loupist_id).unwrap();
        assert!(home.messages.iter().all(|m| m.research_sessions.is_empty()));
        assert!(fixture.completions.lock().unwrap()[0]
            .get("research_sessions")
            .is_none());
        assert_eq!(
            home.messages.last().unwrap().status,
            ChatMessageStatus::Complete
        );
    }

    #[tokio::test]
    async fn a_bot_reply_that_does_not_finish_hands_nothing_off() {
        let fixture = fixture();
        fixture.options(json!({"siblings": "parallel"}));
        fs::write(fixture.temporary.path().join("end-without-answer"), "").unwrap();
        fixture.bot_turn("bot-stopped").await;
        let home = fixture
            .state
            .store
            .get_chat(&home_thread_id(&fixture.loupist_id))
            .unwrap()
            .unwrap();
        assert!(home.messages.iter().all(|m| m.research_sessions.is_empty()));
        assert_ne!(
            home.messages.last().unwrap().status,
            ChatMessageStatus::Complete
        );
        assert_eq!(fixture.calls().len(), 1);
        assert_eq!(fixture.calls()[0]["result"]["ok"], true);
        assert_eq!(fixture.calls()[0]["sibling"]["ok"], true);
        assert!(handoff::list(&fixture.state, &fixture.loupist_id)
            .unwrap()
            .is_empty());
        assert_eq!(fixture.chats().len(), 1);
    }

    #[tokio::test]
    async fn cancelling_a_bot_with_acknowledged_siblings_keeps_neither_child() {
        let fixture = fixture();
        fixture.options(json!({"siblings": "parallel", "wait_for_cancel": true}));
        let run = "bot-cancel";
        fixture
            .send_bot(run, "Research both questions.", false)
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while fixture.calls().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(fixture.calls()[0]["sibling"]["ok"], true);
        fixture.state.cancel_run(run, RunKind::Chat).await.unwrap();
        drain(&fixture.state).await;
        assert!(handoff::list(&fixture.state, &fixture.loupist_id)
            .unwrap()
            .is_empty());
        let chats = fixture.chats();
        assert_eq!(chats.len(), 1);
        assert!(chats[0]
            .messages
            .iter()
            .all(|row| row.research_sessions.is_empty() && row.handoff.is_none()));
        assert_eq!(
            chats[0].messages.last().unwrap().status,
            ChatMessageStatus::Aborted
        );
    }

    #[tokio::test]
    async fn a_committed_hand_off_left_unsent_is_sent_once_by_the_next_delivery_passes() {
        let fixture = fixture();
        let staged = handoff::StagedHandoff {
            request: handoff::HandoffRequest::parse(&arguments()).unwrap(),
            run: handoff::HandoffRun {
                model_profile_id: "fixture".into(),
                thinking_level: "medium".into(),
                run_options: Default::default(),
                use_memory: false,
                update_memory: false,
            },
        };
        let committed =
            handoff::commit_standalone(&fixture.state, &fixture.loupist_id, &staged).unwrap();
        let again =
            handoff::commit_standalone(&fixture.state, &fixture.loupist_id, &staged).unwrap();
        assert_eq!(committed, again);
        assert_eq!(committed.status, HandoffStatus::Created);
        assert_eq!(fixture.chats().len(), 2);
        let deliver =
            || crate::chat::home::deliver_finished_runs(&fixture.state, &fixture.loupist_id);
        deliver().unwrap();
        deliver().unwrap();
        let rows = fixture.settled_handoffs().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, HandoffStatus::Done, "{:?}", rows[0].error);
        assert_eq!(fixture.settled_cards().await.len(), 1);
        deliver().unwrap();
        assert_eq!(fixture.calls().len(), 1, "one session run");
        assert_eq!(fixture.chats().len(), 2);
    }
}
