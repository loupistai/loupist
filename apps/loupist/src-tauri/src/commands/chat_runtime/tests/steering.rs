use super::*;
use crate::commands::tests::{
    chat,
    chat_behavior::{install_chat_rpc_fixture, send_request},
    initialized_workspace, profile, seed_profile,
};

const RUN: &str = "steering-run";
const CLIENT: &str = "instruction-1";
const INSTRUCTION: &str = "Use the prior quarter.";
const BEFORE: &str = "영업이익 [12](citation_url=#evidence-example).";
const AFTER: &str = "전분기 영업이익은 11입니다.";
const REPAIRED_BEFORE: &str = "영업이익 [12](#evidence-example).";

fn user(text: &str) -> [Value; 2] {
    let message = json!({"role": "user", "content": [{"type":"text","text":text}]});
    [
        json!({"type": "message_start", "message": message}),
        json!({"type": "message_end", "message": message}),
    ]
}

fn answer(text: &str) -> [Value; 4] {
    [
        json!({"type":"message_start","message":{"role":"assistant"}}),
        json!({"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":text}}),
        json!({"type":"message_end","message":{
            "role":"assistant","stopReason":"stop","content":[{"type":"text","text":text}]
        }}),
        json!({"type":"turn_end"}),
    ]
}

fn ack(disposition: &str) -> Value {
    json!({"type":"response","success":true,"data":{"disposition":disposition}})
}

#[derive(Clone, Copy, Debug)]
enum Case {
    StopQueued,
    FinishQueued,
    FinishMissingAck,
    FinishHandled,
    DeliveredBeforeAck,
    DeliveredWithAckAfterFinish,
}

#[tokio::test]
async fn steering_uses_pi_context_boundaries_and_never_waits_for_ack_at_finish() {
    for case in [
        Case::StopQueued,
        Case::FinishQueued,
        Case::FinishMissingAck,
        Case::FinishHandled,
        Case::DeliveredBeforeAck,
        Case::DeliveredWithAckAfterFinish,
    ] {
        timeout(Duration::from_secs(20), exercise(case))
            .await
            .unwrap_or_else(|_| panic!("steering case {case:?} timed out"));
    }
}

async fn exercise(case: Case) {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    initialized_workspace(&workspace, RUN);
    let app_dir = root.path().join("app");
    let mut state = AppState::for_persistent_test(app_dir.clone());
    install_chat_rpc_fixture(
        &mut state,
        root.path(),
        include_str!("../../tests/fixtures/model_gone_pi.py"),
    );
    let profile = profile("loupist-steering", &workspace, 1);
    seed_profile(&state.store, &profile);
    let thread = chat("steering-thread", &profile.id, 1);
    state.store.create_chat(&thread).unwrap();

    let mut setup_events = vec![json!({"type":"turn_start"})];
    setup_events.extend(user("Compare the results."));
    setup_events.extend(answer(BEFORE));
    std::fs::write(
        root.path().join("prompt-events.json"),
        serde_json::to_vec(&setup_events).unwrap(),
    )
    .unwrap();
    let settled = json!({"type":"agent_settled"});
    let delivered = matches!(
        case,
        Case::DeliveredBeforeAck | Case::DeliveredWithAckAfterFinish
    );
    let steering_events = match case {
        Case::StopQueued => vec![ack("queued")],
        Case::FinishQueued => vec![ack("queued"), settled],
        Case::FinishMissingAck => vec![settled],
        Case::FinishHandled => vec![ack("handled"), settled],
        Case::DeliveredBeforeAck | Case::DeliveredWithAckAfterFinish => {
            let mut events = vec![json!({"type":"turn_start"})];
            events.extend(user(INSTRUCTION));
            if matches!(case, Case::DeliveredBeforeAck) {
                events.push(ack("queued"));
            }
            events.extend(answer(AFTER));
            events.push(settled);
            if matches!(case, Case::DeliveredWithAckAfterFinish) {
                events.push(ack("queued"));
            }
            events
        }
    };
    std::fs::write(
        root.path().join("steer-events.json"),
        serde_json::to_vec(&steering_events).unwrap(),
    )
    .unwrap();
    let (publish, mut events) = tokio::sync::mpsc::unbounded_channel();
    send_chat(
        send_request(RUN, &profile.id, &thread.id, "Compare the results."),
        ChatEventSink::new(move |event| publish.send(event).map_err(|_| ())),
        &state,
        None,
    )
    .await
    .unwrap();
    loop {
        match events.recv().await {
            Some(ChatStreamEvent::Delta { text, .. }) if text == BEFORE => break,
            Some(ChatStreamEvent::Error { message, .. }) => {
                panic!("{case:?} failed before steering: {message}")
            }
            Some(_) => {}
            None => panic!("{case:?} closed the stream before the first answer"),
        }
    }
    let receipt = {
        let steer = state.submit_chat_control(
            &profile.id,
            &thread.id,
            RUN,
            CLIENT.into(),
            INSTRUCTION.into(),
        );
        tokio::pin!(steer);
        if matches!(case, Case::StopQueued) {
            tokio::select! {
                result = &mut steer => panic!("queue ACK settled the instruction: {result:?}"),
                () = async {
                    while !root.path().join("steer-observed").exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                } => {}
            }
            assert_eq!(
                state
                    .store
                    .get_chat(&thread.id)
                    .unwrap()
                    .unwrap()
                    .messages
                    .len(),
                1
            );
            state.cancel_run(RUN, RunKind::Chat).await.unwrap();
            steer.await
        } else {
            // An ignored or missing ACK must not hold up the completed reply.
            timeout(Duration::from_secs(2), steer).await.unwrap()
        }
    };
    let mut instruction = None;
    let mut post_steer_delta = false;
    let mut terminal_answer = None;
    loop {
        match events.recv().await.unwrap() {
            ChatStreamEvent::Instruction { receipt, .. } => {
                assert!(instruction.replace(receipt).is_none());
            }
            ChatStreamEvent::Delta { text, .. } if text.contains(AFTER) => {
                assert!(
                    instruction.is_some(),
                    "second answer preceded the instruction"
                );
                post_steer_delta = true;
            }
            ChatStreamEvent::Completed {
                final_text,
                steering_offsets,
                ..
            } => {
                assert!(!matches!(case, Case::StopQueued));
                terminal_answer = Some((final_text, steering_offsets));
                break;
            }
            ChatStreamEvent::Aborted { .. } => {
                assert!(matches!(case, Case::StopQueued));
                break;
            }
            ChatStreamEvent::Error { message, .. } => panic!("{case:?} failed: {message}"),
            _ => {}
        }
    }
    state.close_after_turns_for_restart_test().await;
    let restarted = AppState::for_persistent_test(app_dir);
    let stored = restarted.store.get_chat(&thread.id).unwrap().unwrap();
    let retry = restarted
        .submit_chat_control(
            &profile.id,
            &thread.id,
            RUN,
            CLIENT.into(),
            INSTRUCTION.into(),
        )
        .await;
    if delivered {
        let mut receipt = receipt.unwrap();
        assert_eq!(instruction.unwrap().steering, receipt.steering);
        let raw = receipt.steering.answer_byte_offset as usize;
        assert_eq!(raw, BEFORE.len());
        assert!(post_steer_delta);
        let (final_text, offsets) = terminal_answer.unwrap();
        assert_eq!(final_text, format!("{REPAIRED_BEFORE}\n\n{AFTER}"));
        assert!(!final_text.is_char_boundary(raw));
        let canonical = u32::try_from(REPAIRED_BEFORE.len()).unwrap();
        assert_eq!(
            offsets.unwrap(),
            BTreeMap::from([(receipt.message_id.clone(), canonical)])
        );
        assert!(final_text.is_char_boundary(canonical as usize));
        receipt.steering.answer_byte_offset = canonical;
        assert_eq!(
            retry.unwrap(),
            receipt,
            "replay must use the canonical boundary"
        );
        assert_eq!(stored.messages.len(), 3);
        let steer = &stored.messages[1];
        assert_eq!(steer.id, receipt.message_id);
        assert_eq!(steer.steering.as_ref(), Some(&receipt.steering));
        let parts = crate::chat::timeline::transcript(&stored.messages, true);
        assert_eq!(parts[1].text(), Some(REPAIRED_BEFORE));
        assert_eq!(parts[2].message.id, receipt.message_id);
        assert_eq!(parts[3].text(), Some(format!("\n\n{AFTER}").as_str()));
        let thread = crate::commands::types::chat_dto(&stored).unwrap();
        assert_eq!(thread.timeline.unwrap().len(), 4);
    } else {
        assert_eq!(receipt.unwrap_err().code, "conflict");
        assert!(retry.is_err());
        assert!(instruction.is_none());
        assert_eq!(stored.messages.len(), 2);
        assert!(stored.messages.iter().all(|message| !message.steer));
    }
}
