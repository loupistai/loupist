use super::*;
use crate::commands::{
    chat_runtime::saves,
    records,
    types::{
        chat_dto_with_memory, ChatFeedbackRequest, ChatSaveRequest, PendingSaveReason,
        PendingSaveStatus,
    },
};

#[tokio::test]
async fn pending_save_actions_keep_newer_turns_feedback_and_one_canonical_generation() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.stage_source().await;
    let reply = fixture.pending_checkpoint().await;
    let state = &fixture.executor.state;
    let owner = &fixture.chat.loupist_id;
    let thread = &fixture.chat.id;
    let request = ChatSaveRequest {
        loupist_id: owner.clone(),
        thread_id: thread.clone(),
        message_id: reply.clone(),
    };
    let stored = || {
        state
            .store
            .get_chat_in_loupist(owner, thread)
            .unwrap()
            .unwrap()
    };
    let first = chat_dto_with_memory(state, &stored())
        .unwrap()
        .messages
        .pop()
        .unwrap();
    assert_eq!(first.pending_save, Some(PendingSaveStatus::Pending));
    let feedback = records::set_feedback(
        state,
        ChatFeedbackRequest {
            loupist_id: owner.clone(),
            thread_id: thread.clone(),
            message_id: reply.clone(),
            rating: Some(crate::domain::ChatFeedbackRating::Up),
            correction: Some("Check the time period.".into()),
        },
    )
    .unwrap();
    let previous = stored();
    let mut newer = previous.clone();
    newer.title = "A later title".into();
    newer.messages.push(crate::test_fixtures::chat_message(
        "new-question",
        ChatRole::User,
        "What about this quarter?",
    ));
    newer.updated_at_ms += 1;
    state.store.replace_chat(&previous, &newer).unwrap();
    saves::save_again(state, &request).unwrap();
    saves::save_again(state, &request).unwrap();
    saves::run_due(state, owner, now_ms()).await.unwrap();
    saves::run_due(state, owner, now_ms()).await.unwrap();
    let saved = stored();
    assert_eq!(saved.title, newer.title);
    assert_eq!(saved.messages.last().unwrap().id, "new-question");
    assert_eq!(saved.messages[1].feedback.as_ref(), Some(&feedback));
    let latest = chat_dto_with_memory(state, &saved).unwrap();
    assert!(latest.messages[1].save_generation > first.save_generation);
    assert!(latest.messages[1].pending_save.is_none());
    assert_eq!(
        latest.messages[1]
            .memory_update
            .as_ref()
            .unwrap()
            .changes
            .iter()
            .filter(|item| item.kind == "Source")
            .count(),
        1
    );
}

#[tokio::test]
async fn pending_save_discard_is_reply_scoped_and_repeatable() {
    let fixture = PendingMemoryFixture::new(MATERIAL);
    fixture.stage_source().await;
    let reply = fixture.pending_checkpoint().await;
    let state = &fixture.executor.state;
    let owner = &fixture.chat.loupist_id;
    let thread = &fixture.chat.id;
    let mut peer = fixture.chat.clone();
    peer.id = "peer-chat".into();
    peer.messages.push(crate::test_fixtures::chat_message(
        &reply,
        ChatRole::Assistant,
        "Other conversation.",
    ));
    state.store.create_chat(&peer).unwrap();
    let mut request = ChatSaveRequest {
        loupist_id: owner.clone(),
        thread_id: peer.id.clone(),
        message_id: reply,
    };
    assert!(saves::discard(state, &request).is_err());
    request.thread_id = thread.clone();
    saves::discard(state, &request).unwrap();
    saves::discard(state, &request).unwrap();
    saves::run_due(state, owner, now_ms()).await.unwrap();
    let unchanged = state
        .store
        .get_chat_in_loupist(owner, &peer.id)
        .unwrap()
        .unwrap();
    assert_eq!(unchanged, peer);
    let stored = state
        .store
        .get_chat_in_loupist(owner, thread)
        .unwrap()
        .unwrap();
    let message = chat_dto_with_memory(state, &stored)
        .unwrap()
        .messages
        .pop()
        .unwrap();
    assert_eq!(
        message.pending_save_reason,
        Some(PendingSaveReason::Discarded)
    );
    assert!(message.pending_save.is_none());
    assert!(message.memory_update.unwrap().changes.is_empty());
}
