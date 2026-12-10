use super::*;
use crate::{
    chat::artifacts::{
        ArtifactCommit, ChatArtifact, ChatArtifactKind, ChatArtifactPayload, ChatArtifactRevision,
    },
    commands::{
        knowledge::with_loupist_knowledge,
        tests::{
            chat,
            chat_behavior::{install_chat_rpc_fixture, send_request},
            initialized_workspace, profile, seed_profile,
        },
        tool_executor::StagedPrinciple,
        types::chat_dto,
    },
};
use std::{fs, sync::Mutex};

const PARTIAL: &str = "Revenue increased while operating costs";
const PROMPT: &str = "Compare the results.";

fn assistant_start() -> Value {
    json!({"type":"message_start","message":{"role":"assistant"}})
}

fn text_delta(text: &str) -> Value {
    json!({"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":text}})
}

fn assistant_end(reason: &str, content: Value) -> Value {
    json!({"type":"message_end","message":{"role":"assistant","stopReason":reason,"content":content}})
}

async fn reopen_interrupted_reply(
    events: Vec<Value>,
    expected_text: &str,
    failure_kind: Option<ChatFailureKind>,
) {
    reopen_scripted_reply(events, None, expected_text, failure_kind, false).await;
}

async fn reopen_scripted_reply(
    events: Vec<Value>,
    continuation: Option<Vec<Value>>,
    expected_text: &str,
    failure_kind: Option<ChatFailureKind>,
    private: bool,
) {
    let root = tempfile::tempdir().unwrap();
    let app_dir = root.path().join("app");
    let workspace = root.path().join("workspace");
    initialized_workspace(&workspace, "interrupted-reply");
    let mut state = AppState::for_persistent_test(app_dir.clone());
    install_chat_rpc_fixture(
        &mut state,
        root.path(),
        include_str!("../../tests/fixtures/model_gone_pi.py"),
    );
    fs::write(
        root.path().join("prompt-events.json"),
        serde_json::to_vec(&events).unwrap(),
    )
    .unwrap();
    if let Some(events) = &continuation {
        fs::write(
            root.path().join("continuation-events.json"),
            serde_json::to_vec(events).unwrap(),
        )
        .unwrap();
    }
    let profile = profile("loupist-interrupted", &workspace, 1);
    seed_profile(&state.store, &profile);
    let chat = chat("chat-interrupted", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();
    let mut request = send_request("interrupted-reply", &profile.id, &chat.id, PROMPT);
    request.use_memory = !private;
    request.update_memory = !private;
    let emitted = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&emitted);
    let sink = ChatEventSink::new(move |event| {
        seen.lock().unwrap().push(event);
        Ok(())
    });
    let ControlFlow::Continue(turn) = setup::admit_chat_turn(request, sink, &state, None).unwrap()
    else {
        panic!("turn must be admitted")
    };
    let ControlFlow::Continue(mut turn) = launch::launch_chat_turn(turn, &state).await.unwrap()
    else {
        panic!("fixture must launch")
    };
    turn.capture
        .staged_principles
        .lock()
        .await
        .push(StagedPrinciple {
            ack_ref: None,
            record_id: format!("rec_{}", uuid::Uuid::new_v4().simple()),
            expected_revision_id: None,
            input: crate::knowledge::PrincipleInput {
                kind: None,
                title: None,
                statement: "Compare both periods using the same units.".into(),
                why: None,
                example: None,
                origin: "settings".into(),
                origin_chat_id: None,
                origin_message_id: None,
            },
        });
    let at = now_ms();
    turn.capture.artifacts.lock().await.push(ArtifactCommit {
        artifact: ChatArtifact {
            id: "draft-document".into(),
            chat_session_id: chat.id.clone(),
            kind: ChatArtifactKind::Markdown,
            title: "Comparison".into(),
            current_revision: 1,
            created_at_ms: at,
            updated_at_ms: at,
        },
        revision: ChatArtifactRevision::new(
            "draft-document".into(),
            1,
            ChatArtifactPayload::Markdown {
                number_checks: Vec::new(),
                checks_overflow: false,
                draft: false,
                schema: "loupist-markdown/1".into(),
                markdown: "Draft comparison.".into(),
            },
            turn.message_id.clone(),
            at,
        )
        .unwrap(),
        datasets: vec![],
    });
    let deep = failure_kind == Some(ChatFailureKind::ProviderTimeout);
    let retain_report = deep && !private;
    if deep {
        turn.on_event
            .set_deep_research(crate::domain::DeepResearchTurn {
                limit_ms: 900_000,
                reached_limit: false,
            });
    }
    let streamed = stream::stream_chat_turn(&mut turn).await;
    finalize::finalize_chat_turn(turn, streamed).await;
    let received = fs::read_to_string(root.path().join("continuation.txt")).ok();
    assert_eq!(received.is_some(), continuation.is_some());
    if let Some(prompt) = received {
        assert!(prompt.contains("shorter tool calls"));
    }
    state.close_after_turns_for_restart_test().await;

    let mut state = AppState::for_persistent_test(app_dir);
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    assert_eq!(stored.messages.len(), 2);
    let answer = stored.messages.last().unwrap();
    let completed = failure_kind.is_none();
    assert_eq!(
        answer.status,
        if completed {
            ChatMessageStatus::Complete
        } else {
            ChatMessageStatus::Error
        }
    );
    assert_eq!(answer.failure_kind, failure_kind);
    assert!(answer.content == expected_text, "reopened text differs");
    let view = chat_dto(&stored).unwrap();
    let view = view.messages.last().unwrap();
    assert!(
        view.content == expected_text,
        "reopened reader text differs"
    );
    assert_eq!(view.placeholder, expected_text == FAILED_CHAT_CONTENT);
    assert_eq!(answer.memory_update.is_some(), completed);
    assert_eq!(!answer.artifact_refs.is_empty(), completed || retain_report);
    if retain_report {
        assert_eq!(
            answer.deep.as_ref().unwrap().primary_report_ref.as_ref(),
            answer.artifact_refs.first()
        );
        let snapshot = state
            .store
            .read_chat_artifact("draft-document", Some(1))
            .unwrap()
            .unwrap();
        assert!(matches!(
            snapshot.revision.payload,
            ChatArtifactPayload::Markdown { draft: true, .. }
        ));
    }
    assert_eq!(
        state
            .store
            .get_chat_artifact("draft-document")
            .unwrap()
            .is_some(),
        completed || retain_report
    );
    let principles = with_loupist_knowledge(&state, &profile.id, |tx, _| {
        crate::knowledge::principles::principle_list(tx, &profile.id, false)
    })
    .unwrap();
    assert_eq!(principles.len(), usize::from(completed));
    {
        let emitted = emitted.lock().unwrap();
        let terminal = emitted
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    ChatStreamEvent::Error { .. }
                        | ChatStreamEvent::Completed { .. }
                        | ChatStreamEvent::Aborted { .. }
                )
            })
            .collect::<Vec<_>>();
        match (failure_kind, terminal.as_slice()) {
            (
                Some(expected),
                [ChatStreamEvent::Error {
                    failure_kind,
                    final_text,
                    placeholder,
                    ..
                }],
            ) => {
                assert_eq!(*failure_kind, expected);
                assert!(*final_text == expected_text, "terminal text differs");
                assert_eq!(*placeholder, expected_text == FAILED_CHAT_CONTENT);
                assert!(!emitted.iter().any(|event| matches!(
                    event,
                    ChatStreamEvent::Saving { .. }
                        | ChatStreamEvent::MemoryUpdate { .. }
                        | ChatStreamEvent::Artifact { .. }
                )));
            }
            (None, [ChatStreamEvent::Completed { final_text, .. }]) => {
                assert_eq!(final_text, expected_text);
            }
            _ => panic!("expected one terminal event with the turn's outcome"),
        }
    }
    if !completed && !retain_report {
        let retry_after_disconnect = failure_kind == Some(ChatFailureKind::Offline);
        if retry_after_disconnect {
            fs::remove_file(root.path().join("prompt-events.json")).unwrap();
            install_chat_rpc_fixture(
                &mut state,
                root.path(),
                include_str!("../../tests/fixtures/model_gone_pi.py"),
            );
        }
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(state);
        let receipt = chat_retry_last(
            ChatRetryRequest {
                loupist_id: profile.id.clone(),
                thread_id: chat.id.clone(),
            },
            app.state(),
        )
        .unwrap();
        assert_eq!(receipt.prompt, PROMPT);
        assert!(app
            .state::<AppState>()
            .store
            .get_chat(&chat.id)
            .unwrap()
            .unwrap()
            .messages
            .is_empty());
        if retry_after_disconnect {
            let (sent, mut terminal) = tokio::sync::mpsc::unbounded_channel();
            let sink = ChatEventSink::new(move |event| {
                if matches!(
                    event,
                    ChatStreamEvent::Completed { .. }
                        | ChatStreamEvent::Error { .. }
                        | ChatStreamEvent::Aborted { .. }
                ) {
                    sent.send(event).unwrap();
                }
                Ok(())
            });
            send_chat(
                send_request("retry-interrupted", &profile.id, &chat.id, &receipt.prompt),
                sink,
                &app.state::<AppState>(),
                None,
            )
            .await
            .unwrap();
            assert!(matches!(
                tokio::time::timeout(Duration::from_secs(10), terminal.recv())
                    .await
                    .unwrap(),
                Some(ChatStreamEvent::Completed { final_text, .. }) if final_text == "Answered on Auto."
            ));
        }
    }
}

#[tokio::test]
async fn interrupted_reply_at_provider_length_reopens_and_only_complete_turns_commit() {
    for (reason, kind) in [
        ("length", Some(ChatFailureKind::OutputLimit)),
        ("stop", None),
    ] {
        reopen_interrupted_reply(
            vec![
                assistant_start(),
                text_delta(PARTIAL),
                assistant_end(reason, json!([{"type":"text","text":PARTIAL}])),
                json!({"type":"agent_settled"}),
            ],
            PARTIAL,
            kind,
        )
        .await;
    }
}

#[tokio::test]
async fn interrupted_reply_at_local_cap_reopens_with_only_the_admitted_prefix() {
    let text = "é".repeat(MAX_CHAT_OUTPUT_BYTES / 2);
    reopen_interrupted_reply(
        vec![assistant_start(), text_delta(&text), text_delta("overflow")],
        &text,
        Some(ChatFailureKind::OutputLimit),
    )
    .await;
}

#[tokio::test]
async fn pi_dispatch_keeps_an_empty_length_stop_without_a_truncated_tool() {
    reopen_interrupted_reply(
        vec![
            assistant_start(),
            assistant_end("length", json!([])),
            json!({"type":"agent_settled"}),
        ],
        FAILED_CHAT_CONTENT,
        Some(ChatFailureKind::OutputLimit),
    )
    .await;
}

#[tokio::test]
async fn pi_dispatch_recovers_once_after_a_truncated_tool_or_keeps_the_length_failure() {
    let truncated = |id: &str| {
        vec![
            assistant_start(),
            text_delta("Working before the tool call."),
            assistant_end(
                "length",
                json!([
                    {"type":"text","text":"Working before the tool call."},
                    {"type":"toolCall","id":id,"name":"world_read","arguments":{}}
                ]),
            ),
            json!({"type":"tool_execution_start","toolCallId":id,"toolName":"world_read","args":{}}),
            json!({"type":"tool_execution_end","toolCallId":id,"toolName":"world_read","isError":true}),
        ]
    };
    let mut partial = truncated("call-a");
    partial.extend([
        assistant_start(),
        text_delta(PARTIAL),
        assistant_end("length", json!([{"type":"text","text":PARTIAL}])),
        json!({"type":"agent_settled"}),
    ]);
    reopen_interrupted_reply(partial, PARTIAL, Some(ChatFailureKind::OutputLimit)).await;

    // Pi can try again before settling, with only reasoning in its last message.
    let mut first = truncated("call-a");
    first.extend([
        assistant_start(),
        assistant_end("length", json!([])),
        json!({"type":"agent_settled"}),
    ]);
    let success = vec![
        assistant_start(),
        text_delta("Revenue rose."),
        assistant_end("stop", json!([{"type":"text","text":"Revenue rose."}])),
        json!({"type":"agent_settled"}),
    ];
    reopen_scripted_reply(first, Some(success), "Revenue rose.", None, false).await;

    let mut direct = truncated("call-a");
    direct.push(json!({"type":"agent_settled"}));
    let mut retry = truncated("call-b");
    retry.push(json!({"type":"agent_settled"}));
    reopen_scripted_reply(
        direct,
        Some(retry),
        FAILED_CHAT_CONTENT,
        Some(ChatFailureKind::OutputLimit),
        false,
    )
    .await;
}

#[tokio::test]
async fn acp_stream_max_tokens_keeps_partial_text_as_an_output_limit_failure() {
    use crate::commands::tests::chat_behavior::{
        drain, install_google_fixture, link_google_fixture,
    };

    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    initialized_workspace(&workspace, "acp-limit");
    let app_dir = root.path().join("app");
    let state = AppState::for_persistent_test(app_dir.clone());
    install_google_fixture(&state);
    let catalog = link_google_fixture(&state).await.unwrap();
    let model = catalog
        .models
        .iter()
        .find(|m| m.provider == crate::commands::provider_runtimes::google::PROVIDER)
        .unwrap();
    let owner = profile("loupist-acp-limit", &workspace, 1);
    seed_profile(&state.store, &owner);
    let thread = chat("chat-acp-limit", &owner.id, 1);
    state.store.create_chat(&thread).unwrap();
    let mut request = send_request("acp-limit", &owner.id, &thread.id, "exercise output limit");
    request.model_profile_id = model.id.clone();
    request.thinking_level = "off".into();
    send_chat(request, ChatEventSink::new(|_| Ok(())), &state, None)
        .await
        .unwrap();
    drain(&state).await;
    state.close_after_turns_for_restart_test().await;

    let reopened = AppState::for_persistent_test(app_dir);
    let stored = reopened.store.get_chat(&thread.id).unwrap().unwrap();
    let answer = stored.messages.last().unwrap();
    assert_eq!(answer.failure_kind, Some(ChatFailureKind::OutputLimit));
    assert_eq!(
        answer.content,
        "Google fixture answered exercise output limit"
    );
}

fn provider_interruption(text: &str, reason: &str) -> Value {
    json!({"type":"message_end","message":{
        "role":"assistant",
        "content":[{"type":"text","text":text}],
        "stopReason":"error",
        "errorMessage":reason,
    }})
}

#[tokio::test]
async fn interrupted_reply_reopens_after_disconnect_or_provider_timeout() {
    for (error, kind) in [
        ("read ECONNRESET", ChatFailureKind::Offline),
        (
            "WebSocket idle timeout after 300000ms",
            ChatFailureKind::ProviderTimeout,
        ),
    ] {
        reopen_interrupted_reply(
            vec![
                assistant_start(),
                text_delta(PARTIAL),
                provider_interruption(PARTIAL, error),
                json!({"type":"agent_settled"}),
            ],
            PARTIAL,
            Some(kind),
        )
        .await;
    }
}

#[tokio::test]
async fn delegated_provider_timeout_survives_a_failed_terminal_handoff_write() {
    use crate::chat::{handoff, home};

    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    initialized_workspace(&workspace, "delegated-timeout");
    let mut state = AppState::for_persistent_test(root.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        root.path(),
        include_str!("../../tests/fixtures/model_gone_pi.py"),
    );
    let events = [
        assistant_start(),
        text_delta(PARTIAL),
        provider_interruption(PARTIAL, "WebSocket idle timeout after 300000ms"),
        json!({"type":"agent_settled"}),
    ];
    fs::write(
        root.path().join("prompt-events.json"),
        serde_json::to_vec(&events).unwrap(),
    )
    .unwrap();
    let profile = profile("delegated-timeout", &workspace, 1);
    seed_profile(&state.store, &profile);
    let id = &profile.id;
    let row = handoff::commit_standalone(
        &state,
        id,
        &handoff::StagedHandoff {
            request: handoff::HandoffRequest::parse(&json!({
                "title":"Supplier research", "question":PROMPT, "requestKey":"suppliers"
            }))
            .unwrap(),
            run: handoff::HandoffRun {
                model_profile_id: "fixture".into(),
                thinking_level: "medium".into(),
                run_options: Default::default(),
                use_memory: false,
                update_memory: false,
            },
        },
    )
    .unwrap();
    // The session error and hand-off receipt are separate commits. Fail only
    // the second write, after the real terminal event reached the host sink.
    state
        .store
        .lock_loupist(id)
        .unwrap()
        .execute_batch(
            "CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE ON chat_handoffs
         WHEN OLD.status='running' BEGIN SELECT RAISE(FAIL, 'fixture'); END;",
        )
        .unwrap();
    home::deliver_finished_runs(&state, id).unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let chat = state.store.get_chat(&row.chat_id).unwrap().unwrap();
            if chat
                .messages
                .last()
                .is_some_and(|reply| reply.failure_kind == Some(ChatFailureKind::ProviderTimeout))
                && handoff::running(&state, id).unwrap().is_empty()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("delegated timeout must be stored and release its lease");
    state
        .store
        .lock_loupist(id)
        .unwrap()
        .execute_batch("DROP TRIGGER fail_receipt")
        .unwrap();
    let results = handoff::for_delivery(&state, id).unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, handoff::HandoffStatus::Failed);
    assert_eq!(results[0].stop_reason, None);
}

#[tokio::test]
async fn interrupted_reply_attempt_stays_out_of_a_successful_retry() {
    let final_text = "The second attempt finished.";
    reopen_interrupted_reply(
        vec![
            assistant_start(),
            text_delta(PARTIAL),
            provider_interruption(PARTIAL, "read ECONNRESET"),
            json!({"type":"auto_retry_start","attempt":1,"maxAttempts":3}),
            assistant_start(),
            text_delta(final_text),
            assistant_end("stop", json!([{"type":"text","text":final_text}])),
            json!({"type":"auto_retry_end","success":true}),
            json!({"type":"agent_settled"}),
        ],
        final_text,
        None,
    )
    .await;
}

#[tokio::test]
async fn private_deep_research_timeout_preserves_prose_and_discards_the_report() {
    reopen_scripted_reply(
        vec![
            assistant_start(),
            text_delta(PARTIAL),
            provider_interruption(PARTIAL, "WebSocket idle timeout after 300000ms"),
            json!({"type":"agent_settled"}),
        ],
        None,
        PARTIAL,
        Some(ChatFailureKind::ProviderTimeout),
        true,
    )
    .await;
}
