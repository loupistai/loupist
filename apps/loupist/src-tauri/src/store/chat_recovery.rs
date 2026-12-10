//! Reconcile the canonical transcript before this host can use a folder.

use rusqlite::{params, Connection, TransactionBehavior};

use crate::{
    chat::{bot_inbox, control::ChatControlOutcome},
    commands::{new_id, now_ms},
    domain::{ChatMessage, ChatMessageStatus, ChatRole, ChatSession, STOPPED_REPLY_CONTENT},
};

use super::{from_json, to_json, StoreError, StoreResult};

/// One checkpoint per session, keyed to the exact request that will be admitted.
impl super::SqliteStore {
    pub(crate) fn checkpoint_deep_turn(
        conn: &rusqlite::Transaction,
        thread: &str,
        request: &str,
        limit: u64,
        plan: Option<&str>,
    ) -> StoreResult<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS deep_turn_checkpoints (
            thread TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
            request TEXT NOT NULL, limit_ms INTEGER NOT NULL, plan TEXT) STRICT",
        )?;
        conn.execute(
            "INSERT OR REPLACE INTO deep_turn_checkpoints VALUES (?1, ?2, ?3, ?4)",
            params![
                thread,
                request,
                i64::try_from(limit)
                    .map_err(|_| StoreError::Invalid("Invalid time limit".into()))?,
                plan
            ],
        )?;
        Ok(())
    }

    pub(crate) fn checkpoint_deep_plan(
        &self,
        owner: &str,
        thread: &str,
        request: &str,
        plan: &str,
    ) -> StoreResult<()> {
        self.lock_loupist(owner)?.execute(
            "UPDATE deep_turn_checkpoints SET plan=?3 WHERE thread=?1 AND request=?2",
            params![thread, request, plan],
        )?;
        Ok(())
    }
}

/// The app catalog retains queued inputs even when their folders are offline.
pub(super) fn recover_bot_inbox(connection: &mut Connection) -> StoreResult<()> {
    crate::chat::bot_inbox::recover(connection)
}

/// Called under the folder's instance lock, before the connection is published.
/// A request and any accepted steers are durable before the reply. An answer
/// awaiting Memory is already a Complete message with its interrupted receipt.
pub(super) fn stop_interrupted_turns(
    connection: &mut Connection,
    catalog: &mut Connection,
    loupist_id: &str,
) -> StoreResult<()> {
    let bound = bot_inbox::interrupted_ids(catalog, loupist_id)?;
    let has_checkpoints: bool = connection.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='deep_turn_checkpoints')", [], |row| row.get(0))?;
    let interrupted = {
        let mut statement = connection.prepare(
            "SELECT id, data_json FROM chat_sessions WHERE loupist_id = ?1
             AND json_valid(data_json)
             AND (json_extract(data_json, '$.messages[#-1].role') = 'user' OR id = ?2)",
        )?;
        let bot_id = crate::chat::home::home_thread_id(loupist_id);
        let rows = statement.query_map(params![loupist_id, bot_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut interrupted = Vec::new();
        for row in rows {
            let (id, json) = row?;
            let Ok(mut chat) = from_json::<ChatSession>(&json) else {
                continue;
            };
            if chat.id != id || chat.loupist_id != loupist_id {
                continue;
            }
            // Bot may already show an independent delivery from a previous
            // launch. It does not answer an interrupted request of its own.
            let Some(request) = chat
                .messages
                .iter()
                .rfind(|message| !message.steer && !message.is_bot_post())
                .filter(|message| message.role == ChatRole::User)
            else {
                continue;
            };
            let finished_at_ms = now_ms().max(chat.updated_at_ms.saturating_add(1));
            let mut reply = ChatMessage::terminal_reply(
                bound
                    .get(&request.id)
                    .cloned()
                    .or_else(|| {
                        chat.messages
                            .last()?
                            .steering
                            .as_ref()
                            .map(|steer| steer.answer_id.clone())
                    })
                    .unwrap_or_else(|| new_id("message")),
                ChatMessageStatus::Aborted,
                STOPPED_REPLY_CONTENT.into(),
                finished_at_ms,
                request.as_of.clone(),
            )
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
            if has_checkpoints {
                use rusqlite::OptionalExtension;
                if let Some((limit_ms, plan)) = connection.query_row(
                    "SELECT limit_ms, plan FROM deep_turn_checkpoints WHERE thread=?1 AND request=?2",
                    params![id, request.id], |row| Ok((u64::from(row.get::<_, u32>(0)?), row.get::<_, Option<String>>(1)?))
                ).optional()? {
                    reply.deep = Some(crate::domain::DeepResearchTurn { limit_ms, reached_limit: false }.settle(reply.status));
                    if let Some(path) = plan {
                        reply.progress = crate::chat::progress::ChatProgressProjection::new(request.created_at_ms)
                            .with_active_plan(Some(path)).finish(finished_at_ms, true);
                    }
                }
            }
            chat.messages.push(reply);
            for record in chat.control_receipts.values_mut() {
                if matches!(record.outcome, ChatControlOutcome::Pending) {
                    record.outcome = ChatControlOutcome::Rejected(
                        "The active response ended before the instruction reached its context"
                            .into(),
                    );
                }
            }
            // An untitled session takes the title its reply would have given it.
            chat.title_unfinished_reply();
            chat.updated_at_ms = finished_at_ms;
            chat.pi_session_cache = None;
            if chat.validate().is_ok() {
                interrupted.push((chat, json));
            }
        }
        interrupted
    };
    if interrupted.is_empty() {
        return bot_inbox::reconcile_interrupted(catalog, connection, loupist_id, &bound);
    }
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for (chat, expected) in interrupted {
        let changed = transaction.execute(
            "UPDATE chat_sessions SET updated_at_ms = ?2, data_json = ?3
             WHERE id = ?1 AND loupist_id = ?4 AND data_json = ?5",
            params![
                chat.id,
                chat.updated_at_ms,
                to_json(&chat)?,
                loupist_id,
                expected
            ],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict(
                "Chat changed during interruption recovery",
            ));
        }
    }
    transaction.commit()?;
    bot_inbox::reconcile_interrupted(catalog, connection, loupist_id, &bound)
}

#[cfg(test)]
mod crash_recovery_tests {
    use super::*;
    use crate::{
        app::AppState,
        chat::{approvals, home, questions},
        commands::fallback_chat_title,
        domain::prepare_chat_retry,
        test_fixtures::{chat_message, chat_session, create_folder_loupist},
    };

    const LOUPIST: &str = "recovery-test";

    struct Fixture {
        root: tempfile::TempDir,
        state: AppState,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let state = AppState::for_folder_test(root.path().join("app"));
            create_folder_loupist(&state.store, LOUPIST, &root.path().join("workspace"));
            Self { root, state }
        }

        fn restart(self) -> Self {
            self.state.close_for_restart_test();
            Self {
                state: AppState::for_folder_test(self.root.path().join("app")),
                root: self.root,
            }
        }

        fn read(&self, id: &str) -> ChatSession {
            self.state
                .store
                .get_chat_in_loupist(LOUPIST, id)
                .unwrap()
                .unwrap()
        }
    }

    fn interrupted_request(id: &str) -> ChatSession {
        let mut chat = chat_session(id, LOUPIST);
        let mut request = chat_message("request", ChatRole::User, "Check the annual report.");
        request.as_of = Some("2025-12-31".into());
        chat.messages.push(request);
        chat
    }

    fn assert_stopped(original: &ChatSession, recovered: &ChatSession) {
        assert_eq!(recovered.messages.len(), original.messages.len() + 1);
        assert_eq!(
            recovered.messages[..original.messages.len()],
            original.messages
        );
        let reply = recovered.messages.last().unwrap();
        assert_eq!(reply.role, ChatRole::Assistant);
        assert_eq!(reply.status, ChatMessageStatus::Aborted);
        assert_eq!(reply.content, STOPPED_REPLY_CONTENT);
        assert_eq!(reply.as_of, original.messages[0].as_of);
        assert!(reply.progress.is_none());
    }

    #[test]
    fn research_session_recovers_once_and_preserves_any_already_stopped_draft() {
        let fixture = Fixture::new();
        let mut interrupted = interrupted_request("interrupted");
        let mut steer = chat_message("steer", ChatRole::User, "Focus on cash flow.");
        steer.steer = true;
        interrupted.messages.push(steer.clone());
        let mut already_stopped = interrupted_request("already-stopped");
        let mut draft = chat_message("draft", ChatRole::Assistant, "Cash flow rose.");
        draft.status = ChatMessageStatus::Aborted;
        already_stopped.messages.push(draft);
        fixture.state.store.create_chat(&interrupted).unwrap();
        fixture.state.store.create_chat(&already_stopped).unwrap();
        assert_eq!(fixture.read(&interrupted.id), interrupted);

        let fixture = fixture.restart();
        let recovered = fixture.read(&interrupted.id);
        assert_stopped(&interrupted, &recovered);
        let (prompt, after_retry) =
            prepare_chat_retry(&recovered, recovered.updated_at_ms).unwrap();
        assert_eq!(prompt, interrupted.messages[0].content);
        assert_eq!(after_retry.messages, [steer]);
        assert_eq!(fixture.read(&already_stopped.id), already_stopped);
        assert_eq!(fixture.restart().read(&interrupted.id), recovered);
    }

    #[test]
    fn crash_recovery_never_splits_the_stopped_placeholder_at_a_delivered_steer() {
        let fixture = Fixture::new();
        let mut chat = interrupted_request("steered");
        let steer = ChatMessage::delivered_steer(
            "steer".into(),
            "Focus on cash flow.".into(),
            2,
            crate::domain::ChatSteer {
                client_id: "client".into(),
                run_id: "run".into(),
                answer_id: "answer".into(),
                answer_byte_offset: 4,
                delivery_state: crate::domain::ChatSteerDeliveryState::Delivered,
            },
        )
        .unwrap();
        chat.messages.push(steer);
        fixture.state.store.create_chat(&chat).unwrap();

        let recovered = fixture.restart().read(&chat.id);
        assert_stopped(&chat, &recovered);
        assert_eq!(recovered.messages.last().unwrap().id, "answer");
        let dto = crate::commands::types::chat_dto(&recovered).unwrap();
        assert!(dto.timeline.is_none());
        assert_eq!(dto.messages[1].id, "steer");
        assert_eq!(dto.messages[2].content, STOPPED_REPLY_CONTENT);
    }

    #[test]
    fn historical_embedded_instructions_survive_restart_and_reach_the_renderer() {
        let fixture = Fixture::new();
        let mut chat = interrupted_request("legacy-inline");
        let answer = chat_message("answer", ChatRole::Assistant, "한 둘");
        let mut historical = serde_json::to_value(&answer).unwrap();
        historical["delivered_instructions"] = serde_json::json!([{
            "message_id": "embedded", "prompt": "Check dates.", "created_at": "2025-01-03",
            "mode": "steer", "steering": {"clientId": "old-client", "runId": "old-run",
                "answerId": "answer", "answerByteOffset": 3, "deliveryState": "delivered"}
        }]);
        historical["steering_offsets"] = serde_json::json!({"embedded": 4});
        chat.messages.push(answer);
        fixture.state.store.create_chat(&chat).unwrap();
        fixture.state.store.lock_loupist(LOUPIST).unwrap().execute(
            "UPDATE chat_sessions SET data_json = json_set(data_json, '$.messages[1]', json(?2)) WHERE id = ?1",
            params![chat.id, historical.to_string()],
        ).unwrap();

        let fixture = fixture.restart();
        let saved = fixture.read(&chat.id);
        let mut continued = saved.clone();
        continued.messages.push(chat_message(
            "next",
            ChatRole::User,
            "Check the next filing.",
        ));
        fixture
            .state
            .store
            .replace_chat(&saved, &continued)
            .unwrap();
        assert!(matches!(
            fixture.state.store.replace_chat(&saved, &saved),
            Err(StoreError::Conflict(_))
        ));
        let saved = fixture.read(&chat.id);
        let dto = crate::commands::types::chat_dto(&saved).unwrap();
        assert_eq!(dto.messages.len(), 3);
        assert_eq!(dto.messages[1].content, "한 둘");
        let receipt = &dto.messages[1].delivered_instructions[0];
        assert_eq!(receipt.prompt, "Check dates.");
        assert_eq!(receipt.message_id, "embedded");
        assert_eq!(receipt.steering.answer_byte_offset, 3);
        assert_eq!(
            dto.messages[1].steering_offsets.as_ref().unwrap()["embedded"],
            4
        );
    }

    #[test]
    fn an_untitled_session_is_titled_from_its_interrupted_request() {
        let fixture = Fixture::new();
        let mut untitled = interrupted_request("untitled");
        untitled.title.clear();
        untitled.messages[0].content =
            "Check the annual report for segment margins and the outlook\nThen compare peers."
                .into();
        let mut file_only = interrupted_request("file-only");
        file_only.title.clear();
        file_only.messages[0].content.clear();
        file_only.messages[0]
            .attachments
            .push(crate::domain::ChatAttachment {
                id: "attachment".into(),
                filename: "annual-report.pdf".into(),
                media_type: "application/pdf".into(),
                size_bytes: 4,
                content_sha256: "a".repeat(64),
            });
        let titled = interrupted_request("titled");
        for chat in [&untitled, &file_only, &titled] {
            fixture.state.store.create_chat(chat).unwrap();
        }

        let fixture = fixture.restart();
        // The same derivation as a finished first turn, without a model call.
        assert_eq!(
            fixture.read("untitled").title,
            fallback_chat_title(&untitled.messages[0].content)
        );
        assert_eq!(
            fixture.read("untitled").title,
            "Check the annual report for segment…"
        );
        assert_eq!(fixture.read("file-only").title, "annual-report.pdf");
        assert_eq!(fixture.read("titled").title, "Test chat");
        assert_stopped(&titled, &fixture.read("titled"));
    }

    #[test]
    fn a_bot_turn_recovers_with_an_independent_post_and_retry_keeps_that_post() {
        let fixture = Fixture::new();
        let mut chat = interrupted_request(&home::home_thread_id(LOUPIST));
        let mut post =
            home::host_message("vocabulary", "Bot now tracks this topic.".into(), 2).unwrap();
        post.vocabulary = Some(crate::domain::HomeVocabulary {
            change_id: "change".into(),
            producer: "fixture".into(),
            labels: vec!["Cash flow".into()],
            labels_ko: vec![],
        });
        chat.messages.push(post.clone());
        fixture.state.store.create_chat(&chat).unwrap();

        let fixture = fixture.restart();
        let recovered = fixture.read(&chat.id);
        assert_stopped(&chat, &recovered);
        // Bot can post while the user is away. The recovered reply remains the
        // one the user can retry, and neither delivery is removed by doing so.
        let mut after_post = recovered.clone();
        let mut later = post.clone();
        later.id = "later-delivery".into();
        after_post.messages.push(later.clone());
        let (prompt, after_retry) =
            prepare_chat_retry(&after_post, recovered.updated_at_ms).unwrap();
        assert_eq!(prompt, chat.messages[0].content);
        assert_eq!(after_retry.messages, [post, later]);
    }

    #[test]
    fn a_chat_parked_on_a_question_recovers_without_a_live_question() {
        let fixture = Fixture::new();
        let chat = interrupted_request("question");
        fixture.state.store.create_chat(&chat).unwrap();
        let question = questions::register("recovery-question", LOUPIST, Some(&chat.id), None, 2);
        assert!(crate::chat::waiting::records(LOUPIST)
            .iter()
            .any(|r| r.source.chat.as_ref() == Some(&chat.id) && r.settled_at.is_none()));
        // A process exit loses the in-memory response channel; only the
        // admitted transcript is present when the new host opens the folder.
        drop(question);
        let fixture = fixture.restart();
        assert_stopped(&chat, &fixture.read(&chat.id));
        assert!(crate::chat::waiting::records(LOUPIST)
            .iter()
            .all(|r| r.source.chat.as_ref() != Some(&chat.id) || r.settled_at.is_some()));
    }

    #[test]
    fn a_chat_parked_on_approval_recovers_without_a_live_approval() {
        let fixture = Fixture::new();
        let chat = interrupted_request("approval");
        fixture.state.store.create_chat(&chat).unwrap();
        let approval = approvals::register("recovery-approval", LOUPIST);
        drop(approval);
        let fixture = fixture.restart();
        assert_stopped(&chat, &fixture.read(&chat.id));
        assert!(matches!(
            approvals::decide(
                LOUPIST,
                "recovery-approval",
                approvals::ApprovalDecision::Once
            ),
            Err(approvals::DecideError::NotWaiting)
        ));
    }
}
