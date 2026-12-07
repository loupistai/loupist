//! Interactive text Chat through the unmodified Google ACP agent. Each turn
//! opens a fresh runtime session from the durable, approved text transcript.
use super::*;
use crate::commands::provider_runtimes::google as provider;
use sha2::{Digest, Sha256};

pub(super) async fn start(
    request: InteractiveChatSendRequest,
    sink: ChatEventSink,
    state: &AppState,
    admission: Option<ChatAdmission>,
) -> Result<RunStarted, CommandError> {
    let turn = &request.turn;
    if request.edit_message_id.is_some()
        || request.replace_last_exchange.is_some()
        || request.continue_from.is_some()
        || turn.deep_research.is_some()
        || turn.as_of.is_some()
        || !turn.attachments.is_empty()
        || !turn.pins.is_empty()
        || turn.selected_artifact.is_some()
        || !turn.mentioned_connection_ids.is_empty()
        || !turn.run_options.is_empty()
        || turn.plan_provider.is_some()
        || !matches!(turn.thinking_level.as_str(), "" | "off")
    {
        return Err(CommandError::invalid("Google Antigravity supports text messages in Chat. Remove attachments and tools or select another model."));
    }
    let prompt = require_text(&turn.prompt, "message", MAX_PROMPT_BYTES)?;
    let model = turn
        .model_profile_id
        .strip_prefix("google-antigravity/")
        .filter(|id| !id.is_empty())
        .ok_or_else(|| CommandError::invalid("Choose an available Gemini model"))?;
    state.ensure_loupist_available(&turn.loupist_id)?;
    if crate::chat::handoff::opening_is_queued(state, &turn.loupist_id, &turn.thread_id)? {
        return Err(CommandError::conflict(
            "This research session is waiting to start",
        ));
    }
    let mut registration = match admission {
        Some(entry)
            if entry.bot_inbox.is_some()
                && entry.scheduled.is_none()
                && entry.handoff.is_none()
                && entry.run_id == turn.run_id
                && entry.thread_id == turn.thread_id
                && entry.loupist_id == turn.loupist_id =>
        {
            entry
        }
        Some(_) => {
            return Err(CommandError::invalid(
                "Google Antigravity requires an interactive Chat request.",
            ))
        }
        None => ChatAdmission::new(state, &turn.run_id, &turn.loupist_id, &turn.thread_id)?,
    };
    // The official profile accepts a single request. Return busy instructions
    // to the composer immediately so it can retain them for a later turn.
    reject_queued_chat_controls(&mut registration.controls);
    let run_id = registration.run_id.clone();
    let mut cancel = registration.cancellation();
    let expected = state
        .store
        .get_chat_in_loupist(&turn.loupist_id, &turn.thread_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("Chat thread"))?;
    if let Some(claim) = registration.bot_inbox.as_deref() {
        if turn.thread_id != crate::chat::home::home_thread_id(&turn.loupist_id) {
            return Err(CommandError::invalid("Bot inbox admission requires Home"));
        }
        claim.verify_chat(&expected)?;
    }
    // No user message is admitted until the requested account and model are live.
    let started = Instant::now();
    let mut client = provider::open(state, model, &mut cancel).await?;
    let claim = registration.bot_inbox.as_deref();
    let admitted = (|| -> Result<_, CommandError> {
        let lock = ExecutionModelLock {
            profile_id: turn.model_profile_id.clone(),
            name: client.model.name.clone(),
            provider: provider::PROVIDER.to_owned(),
            model: client.model.id.clone(),
            thinking_level: "off".into(),
            run_options: BTreeMap::new(),
        };
        lock.validate()?;
        let harness = AgentHarnessSnapshot {
            schema: crate::agent_harness::HARNESS_SCHEMA.into(),
            mode: "chat".into(),
            skill_ids: vec![],
            capability_ids: vec![],
            digest: hex::encode(Sha256::digest(include_bytes!(
                "../provider_runtimes/antigravity-agent.md"
            ))),
        };
        let mut chat = expected.clone();
        let user_id = new_id("message");
        let answer_id = new_id("message");
        let timestamp = now_ms();
        chat.messages.push(
            ChatMessage::plain_message(
                user_id.clone(),
                ChatRole::User,
                ChatMessageStatus::Complete,
                prompt,
                timestamp,
                None,
            )
            .map_err(map_internal)?,
        );
        chat.pi_session_cache = None;
        chat.updated_at_ms = timestamp;
        saves::append_after_receipts(
            state,
            &expected,
            &mut chat,
            claim.map(|claim| (claim, user_id.as_str(), answer_id.as_str())),
        )?;
        Ok((lock, harness, chat, user_id, answer_id))
    })();
    let (lock, harness, chat, user_id, answer_id) = match admitted {
        Ok(parts) => parts,
        Err(error) => {
            let _ = client.close(true).await;
            return Err(error);
        }
    };
    if let Some(claim) = claim {
        crate::chat::bot_inbox::publish_admitted(state, &turn.loupist_id, claim);
    }
    sink.set_usage_account(provider::PROVIDER, CredentialKind::Plan);
    let _ = sink.send(ChatStreamEvent::Started {
        run_id: run_id.clone(),
    });
    sink.admitted(&chat);
    let state = state.clone();
    let receipt = RunStarted {
        run_id: run_id.clone(),
    };
    tauri::async_runtime::spawn(async move {
        let bot_home = chat.id == crate::chat::home::home_thread_id(&chat.loupist_id);
        let owner = chat.loupist_id.clone();
        async {
        let reply = TerminalReply {
            state: &state,
            on_event: &sink,
            run_id: &run_id,
            loupist_id: &chat.loupist_id,
            thread_id: &chat.id,
            message_id: &answer_id,
            memory_revision: &None,
            harness: &harness,
        };
        let mut content = String::new();
        let mut performance = ChatPerformanceDto {
            setup_ms: started.elapsed().as_millis() as u64,
            ..Default::default()
        };
        let outcome = tokio::select! {
            biased;
            _ = cancel.changed() => None,
            result = tokio::time::timeout(Duration::from_secs(180),client.prompt(&chat.messages,&user_id,|text| {
                if content.len().saturating_add(text.len()) > MAX_CHAT_OUTPUT_BYTES {
                    return Err(std::io::Error::from(std::io::ErrorKind::InvalidData));
                }
                content.push_str(text);
                performance.first_text_ms.get_or_insert_with(|| started.elapsed().as_millis() as u64);
                let _ = sink.send(ChatStreamEvent::Delta {run_id:run_id.clone(),text:text.to_owned(),settles:None});
                Ok(())
            })) => Some(matches!(result,Ok(Ok(())))),
        };
        let closed = client.close(outcome != Some(true)).await;
        if outcome.is_none() {
            reply.stop_text(content, lock);
            return;
        }
        match state.claim_run_completion(&run_id, RunKind::Chat) {
            Ok(true) => {}
            Ok(false) => {
                reply.stop_text(content, lock);
                return;
            }
            Err(_) => {
                reply.failed(lock, None);
                return;
            }
        }
        if closed.is_err() || outcome != Some(true) || content.trim().is_empty() {
            reply.failed(lock, None);
            return;
        }
        performance.total_ms = started.elapsed().as_millis() as u64;
        performance.generation_ms = performance.total_ms.saturating_sub(performance.setup_ms);
        performance.answer_text_ms = performance.first_text_ms;
        let mut message = match ChatMessage::terminal_reply(
            answer_id.clone(),
            ChatMessageStatus::Complete,
            content.clone(),
            now_ms(),
            None,
        ) {
            Ok(message) => message,
            Err(_) => {
                reply.failed(lock, None);
                return;
            }
        };
        message.agent_harness = Some(harness.clone());
        message.execution_model = Some(lock.clone());
        message.performance = Some(performance.clone());
        let mut finished = chat.clone();
        finished.updated_at_ms = message.created_at_ms;
        let title = if finished.title.trim().is_empty() || finished.title_provisional {
            finished.title = fallback_request_title(&chat.messages.last().unwrap().content, None);
            finished.title_provisional = false;
            Some(finished.title.clone())
        } else {
            None
        };
        finished.messages.push(message.clone());
        match saves::append_after_receipts(&state, &chat, &mut finished, None) {
            Ok(()) => emit_completed_chat(
                &sink,
                &run_id,
                &message,
                title,
                &lock,
                &harness,
                performance,
                &Default::default(),
            ),
            Err(_) => reply.emit_unsaved_response(content, lock, None, &Default::default()),
        }
        }.await;
        drop(registration);
        if bot_home {
            crate::chat::surface::ChatSurface::Bot.after_turn(&state, &owner);
        }
    });
    Ok(receipt)
}
