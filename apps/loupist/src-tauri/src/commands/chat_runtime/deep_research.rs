//! Continue for a deep research reply that did not finish: the host composes
//! the user message, selects the `deep-research` Skill again and keeps the
//! stopped reply's limit (docs/runtime/chat-turns.md#deep-research-time-budget).
use super::*;
use crate::agent_harness::interface::InterfaceLocale;
use crate::commands::{
    loupist_configuration,
    types::{ChatDeepResearchRequest, InteractiveChatSendRequest},
};
use crate::domain::{ChatDeepResearch, ChatMessage, ChatSession, DeepResearchOutcome};

/// The composer's current choices; the host supplies the message itself.
#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ChatDeepResearchContinueRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub plan_provider: Option<String>,
    pub run_id: String,
    pub loupist_id: String,
    pub thread_id: String,
    pub use_memory: bool,
    pub update_memory: bool,
    pub model_profile_id: String,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
}

#[tauri::command(rename_all = "snake_case")]
pub async fn chat_deep_research_continue(
    request: ChatDeepResearchContinueRequest,
    on_event: Channel<ChatStreamEvent>,
    state: State<'_, AppState>,
) -> Result<RunStarted, CommandError> {
    let send = continue_request(state.inner(), request)?;
    send_chat(send, ChatEventSink::from(on_event), state.inner(), None).await
}

pub(super) fn continue_request(
    state: &AppState,
    request: ChatDeepResearchContinueRequest,
) -> Result<InteractiveChatSendRequest, CommandError> {
    require_text(&request.loupist_id, "Loupist", 512)?;
    require_text(&request.thread_id, "Chat thread", 512)?;
    state.ensure_loupist_available(&request.loupist_id)?;
    let chat = state
        .store
        .get_chat(&request.thread_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("chat thread"))?;
    if chat.loupist_id != request.loupist_id {
        return Err(CommandError::conflict(
            "chat thread does not belong to the selected Loupist",
        ));
    }
    let (deep, reply) = continuable_reply(&chat)?;
    let mut language = loupist_configuration(state, &request.loupist_id)?
        .appearance
        .language;
    crate::agent_harness::interface::resolve_language(&mut language);
    let minutes = u32::try_from(deep.limit_ms / 60_000).unwrap_or(u32::MAX);
    let turn = ChatSendRequest {
        plan_provider: request.plan_provider,
        run_id: request.run_id,
        loupist_id: request.loupist_id,
        thread_id: request.thread_id,
        prompt: continue_prompt(InterfaceLocale::from_language(&language)),
        use_memory: request.use_memory,
        update_memory: request.update_memory,
        as_of: reply.as_of.clone(),
        model_profile_id: request.model_profile_id,
        thinking_level: request.thinking_level,
        run_options: request.run_options,
        mentioned_connection_ids: Vec::new(),
        attachments: Vec::new(),
        pins: Vec::new(),
        selected_artifact: None,
        deep_research: Some(ChatDeepResearchRequest { minutes }),
    };
    Ok(InteractiveChatSendRequest {
        turn,
        replace_last_exchange: None,
        edit_message_id: None,
        continue_from: Some(reply.id.clone()),
    })
}

/// The session's last reply, when it is a deep research reply that did not
/// finish, with the as-of date its request set.
fn continuable_reply(chat: &ChatSession) -> Result<(ChatDeepResearch, &ChatMessage), CommandError> {
    let reply = chat
        .messages
        .iter()
        .rfind(|message| message.role == crate::domain::ChatRole::Assistant)
        .filter(|message| !message.is_bot_post());
    match reply.and_then(|reply| reply.deep.clone().map(|deep| (deep, reply))) {
        Some((deep, _)) if deep.outcome == DeepResearchOutcome::Finished => {
            Err(CommandError::invalid(
                "this deep research reply finished; there is nothing to continue",
            ))
        }
        Some(found) => Ok(found),
        None => Err(CommandError::invalid(
            "the session's last reply is not a deep research reply",
        )),
    }
}

pub(super) fn prepare_continuation(
    chat: &mut ChatSession,
    source: &str,
) -> Result<(Option<String>, Option<String>), CommandError> {
    let (_, reply) = continuable_reply(chat)?;
    if reply.id != source {
        return Err(CommandError::conflict("The reply to continue has changed"));
    }
    let plan = active_plan(chat, reply);
    // When a first attempt ended before a title could be published, derive it
    // from the request before appending the procedural Continue message.
    chat.title_unfinished_reply();
    let title = (chat.takes_reply_title() && !chat.title.is_empty()).then(|| chat.title.clone());
    Ok((plan, title))
}

/// Follow only typed Continue links in this transcript when a later attempt
/// ended before it could persist progress.
fn active_plan(chat: &ChatSession, reply: &ChatMessage) -> Option<String> {
    let mut id = reply.id.as_str();
    let mut previous_request = false;
    for message in chat.messages.iter().rev() {
        if previous_request && message.role == crate::domain::ChatRole::User && !message.steer {
            id = message.continued_from.as_deref()?;
            previous_request = false;
        } else if message.id == id {
            if let Some(path) = message
                .progress
                .as_ref()
                .and_then(|progress| progress.active_plan())
            {
                return Some(path.to_owned());
            }
            previous_request = true;
        }
    }
    None
}

const CONTINUE_EN: &str = "Continue this deep research from its plan file: keep the finished steps, go on from the first unfinished one, and read again what the report will cite.";
const CONTINUE_KO: &str = "계획 파일에 따라 이 심층 리서치를 계속하십시오. 완료된 단계는 그대로 두고 완료되지 않은 첫 단계부터 진행하며, 보고서에 인용할 자료는 다시 읽으십시오.";

/// The host-composed Continue message. The `$deep-research` mention selects
/// the Skill; the Skill recognizes a resume by its plan file.
pub(super) fn continue_prompt(locale: InterfaceLocale) -> String {
    // The user sees this as their own message, so it is in the session's
    // language; the renderer's `chat:deep.continueMessage` shows the same text.
    let sentence = match locale {
        InterfaceLocale::English => CONTINUE_EN,
        InterfaceLocale::Korean => CONTINUE_KO,
    };
    format!(
        "${} {sentence}",
        crate::agent_harness::DEEP_RESEARCH_SKILL_ID
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{ChatMessageStatus, DeepResearchTurn};

    fn reply(deep: Option<ChatDeepResearch>) -> ChatMessage {
        ChatMessage {
            deep,
            as_of: Some("2024-03-29".into()),
            ..ChatMessage::terminal_reply(
                "reply-1".into(),
                ChatMessageStatus::Aborted,
                "Teilbericht".into(),
                1,
                Some("2024-03-29".into()),
            )
            .unwrap()
        }
    }

    fn session(messages: Vec<ChatMessage>) -> ChatSession {
        let mut chat = crate::test_fixtures::chat_session("chat-a", "loupist-a");
        chat.messages = messages;
        chat
    }

    #[test]
    fn a_stored_deep_reply_round_trips_and_an_older_reply_reads_as_ordinary() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        crate::test_fixtures::create_folder_loupist(&state.store, "loupist-a", root.path());
        let deep = DeepResearchTurn {
            limit_ms: 1_800_000,
            reached_limit: true,
        }
        .settle(ChatMessageStatus::Complete);
        let mut older = reply(None);
        older.id = "reply-0".into();
        let chat = session(vec![older, reply(Some(deep.clone()))]);
        state.store.create_chat(&chat).unwrap();
        let stored = state.store.get_chat("chat-a").unwrap().unwrap();
        assert_eq!(stored.messages[0].deep, None);
        assert_eq!(stored.messages[1].deep, Some(deep));
        let read =
            serde_json::to_value(crate::commands::types::chat_dto(&stored).unwrap()).unwrap();
        let messages = read["messages"].as_array().unwrap();
        assert!(messages[0].get("deep").is_none());
        assert_eq!(
            messages[1]["deep"],
            serde_json::json!({"limitMs": 1_800_000, "outcome": "limit"})
        );
        // A message stored before the field existed has no key at all.
        let mut legacy = serde_json::to_value(&stored.messages[0]).unwrap();
        assert!(legacy.get("deep").is_none());
        legacy.as_object_mut().unwrap().remove("deep");
        let legacy: ChatMessage = serde_json::from_value(legacy).unwrap();
        assert_eq!(legacy.deep, None);
    }

    #[test]
    fn the_wire_uses_the_names_the_composer_sends_and_the_header_reads() {
        let mut send = serde_json::json!({
            "run_id": "run-1", "loupist_id": "loupist-a", "thread_id": "chat-a",
            "prompt": "$deep-research Lithiumversorgung bis 2030", "use_memory": true,
            "update_memory": true, "model_profile_id": "model-a", "thinking_level": "low",
            "run_options": {}, "attachments": [], "deepResearch": {"minutes": 60}
        });
        let request: ChatSendRequest = serde_json::from_value(send.clone()).unwrap();
        assert_eq!(
            request.deep_research.map(|request| request.minutes),
            Some(60)
        );
        let field = send
            .as_object_mut()
            .unwrap()
            .remove("deepResearch")
            .unwrap();
        send["deep_research"] = field;
        assert!(serde_json::from_value::<ChatSendRequest>(send).is_err());
        let limit = crate::runs::budget::TimeLimit::freeze(
            Some(15),
            30,
            tokio::time::Instant::now(),
            1_732_000_000_000,
        );
        assert_eq!(
            serde_json::to_value(ChatStreamEvent::TurnBudget {
                run_id: "run-1".into(),
                budget: limit.turn_budget(),
            })
            .unwrap(),
            serde_json::json!({
                "type": "turn_budget", "run_id": "run-1",
                "budget": {"startedAtMs": 1_732_000_000_000_i64, "limitMs": 900_000, "elapsedMs": 0, "pausedAtMs": null}
            })
        );
    }

    /// A stopped (Stop, the hard stop, a quit) or failed deep research reply
    /// is written by the terminal path with its outcome; an ordinary reply
    /// written the same way has none.
    #[test]
    fn the_terminal_path_stores_stopped_and_failed_deep_replies_as_such() {
        let root = tempfile::tempdir().unwrap();
        let store = crate::store::SqliteStore::open(root.path().join("test.sqlite")).unwrap();
        crate::commands::tests::seed_profile(
            &store,
            &crate::commands::tests::profile("loupist-a", &root.path().join("work"), 1),
        );
        let cases = [
            (
                "chat-stop",
                true,
                ChatTerminalStatus::Aborted,
                Some(DeepResearchOutcome::Stopped),
            ),
            (
                "chat-fail",
                true,
                ChatTerminalStatus::Error,
                Some(DeepResearchOutcome::Failed),
            ),
            ("chat-plain", false, ChatTerminalStatus::Aborted, None),
        ];
        for (id, deep, status, expected) in cases {
            let mut chat = crate::commands::tests::chat(id, "loupist-a", 1);
            chat.messages = vec![crate::test_fixtures::chat_message(
                "request",
                crate::domain::ChatRole::User,
                "$deep-research Wie verändert sich das Lithiumangebot?",
            )];
            store.create_chat(&chat).unwrap();
            let sink = ChatEventSink::new(|_| Ok(()));
            if deep {
                sink.set_deep_research(DeepResearchTurn {
                    limit_ms: 900_000,
                    reached_limit: true,
                });
            }
            persist_and_emit_terminal_chat(
                &store,
                &sink,
                "run-deep",
                id,
                &format!("reply-{id}"),
                "Teilbericht".into(),
                empty_memory_trace().unwrap(),
                None,
                crate::providers::catalog::ExecutionModelLock {
                    profile_id: "provider-a/model-a".into(),
                    name: "Model A".into(),
                    provider: "provider-a".into(),
                    model: "model-a".into(),
                    thinking_level: "medium".into(),
                    run_options: Default::default(),
                },
                crate::agent_harness::snapshot("chat", &[], &[]).unwrap(),
                None,
                status,
                &BTreeMap::new(),
            )
            .unwrap();
            let stored = store.get_chat(id).unwrap().unwrap();
            let reply = stored.messages.last().unwrap();
            assert_eq!(
                reply.deep.clone().map(|deep| deep.outcome),
                expected,
                "{id}"
            );
        }
    }

    #[test]
    fn continue_selects_the_skill_again() {
        let prompt = continue_prompt(InterfaceLocale::English);
        assert_eq!(
            crate::agent_harness::explicit_skill_names(&prompt),
            vec![crate::agent_harness::DEEP_RESEARCH_SKILL_ID.to_owned()]
        );
        let prompt = continue_prompt(InterfaceLocale::Korean);
        assert!(crate::agent_harness::explicit_skill_names(&prompt)
            .contains(&crate::agent_harness::DEEP_RESEARCH_SKILL_ID.to_owned()));
        assert!(prompt.ends_with(CONTINUE_KO));
        assert!(continue_prompt(InterfaceLocale::English).ends_with(CONTINUE_EN));
    }

    #[test]
    fn typed_continue_pins_the_investigation_title_and_inherits_a_plan_after_early_failure() {
        use crate::chat::progress::ChatProgressProjection;
        use crate::domain::ChatRole;

        let request = crate::test_fixtures::chat_message(
            "request",
            ChatRole::User,
            "$deep-research Compare freight costs",
        );
        let deep = DeepResearchTurn {
            limit_ms: 900_000,
            reached_limit: false,
        }
        .settle(ChatMessageStatus::Aborted);
        let mut stopped = reply(Some(deep.clone()));
        let path = "outputs/freight/plan.md";
        stopped.progress = ChatProgressProjection::new(1)
            .with_active_plan(Some(path.into()))
            .finish(2, true);
        let mut chat = session(vec![request, stopped]);
        chat.title.clear();
        let mut continued = crate::test_fixtures::chat_message(
            "continue",
            ChatRole::User,
            &continue_prompt(InterfaceLocale::English),
        );
        continued.continued_from = Some("reply-1".into());
        let mut early_failure = reply(Some(deep));
        early_failure.id = "reply-2".into();
        chat.messages.extend([continued, early_failure]);
        assert!(prepare_continuation(&mut chat, "reply-1").is_err());
        let (plan, title) = prepare_continuation(&mut chat, "reply-2").unwrap();
        assert_eq!(plan.as_deref(), Some(path));
        assert_eq!(title.as_deref(), Some("Compare freight costs"));
        assert!(chat.title_provisional);
        assert!(chat.apply_reply_title(title.as_deref().unwrap()));
        assert_eq!(chat.title, "Compare freight costs");
        assert!(!chat.title_provisional);
        chat.title = "Renamed investigation".into();
        assert_eq!(prepare_continuation(&mut chat, "reply-2").unwrap().1, None);
        assert_eq!(chat.title, "Renamed investigation");
    }

    #[test]
    fn only_an_unfinished_deep_research_reply_continues_with_its_limit_and_date() {
        let stopped = DeepResearchTurn {
            limit_ms: 3_600_000,
            reached_limit: true,
        };
        for status in [ChatMessageStatus::Aborted, ChatMessageStatus::Error] {
            let chat = session(vec![reply(Some(stopped.settle(status)))]);
            let (deep, reply) = continuable_reply(&chat).unwrap();
            assert_eq!(deep.limit_ms, 3_600_000);
            assert_eq!(reply.as_of.as_deref(), Some("2024-03-29"));
        }
        let at_limit = session(vec![reply(Some(
            stopped.settle(ChatMessageStatus::Complete),
        ))]);
        assert_eq!(
            continuable_reply(&at_limit).unwrap().0.outcome,
            DeepResearchOutcome::Limit
        );
        let finished = DeepResearchTurn {
            limit_ms: 900_000,
            reached_limit: false,
        }
        .settle(ChatMessageStatus::Complete);
        assert!(continuable_reply(&session(vec![reply(Some(finished))])).is_err());
        assert!(continuable_reply(&session(vec![reply(None)])).is_err());
        assert!(continuable_reply(&session(Vec::new())).is_err());
    }
}
