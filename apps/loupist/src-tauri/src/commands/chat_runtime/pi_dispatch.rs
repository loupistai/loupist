//! Pi RPC handling for one Chat turn. The chat loop keeps select, cancellation,
//! and the provider watchdog; this module applies one provider payload.
use super::answer::AnswerStream;
use super::controls::{ControlBinding, PiControls};
use super::progress::emit_chat_phase;
use super::*;

pub(super) enum PiRpcStep {
    Continue { arm_commentary: bool },
    RecoverLengthTool,
    Break,
}

pub(super) struct PiRpcTurn<'a> {
    pub content: &'a mut String,
    pub pending_tool_calls: &'a mut std::collections::BTreeSet<String>,
    pub successful_tool_calls: &'a mut usize,
    pub assistant_capture: &'a mut AssistantTurnCapture,
    pub completed: &'a mut bool,
    pub aborted: &'a mut bool,
    pub terminal_completion_claimed: &'a mut bool,
    pub failure: &'a mut Option<String>,
    pub controls: &'a mut PiControls,
    pub control_binding: &'a ControlBinding<'a>,
    pub instructions: &'a mut Vec<AcceptedChatControl>,
    pub first_text_ms: &'a mut Option<u64>,
    pub answer_text_ms: &'a mut Option<u64>,
    pub generation_ms: &'a mut Option<u64>,
    pub token_usage: &'a mut AssistantTokenUsage,
    pub progress: &'a mut ChatProgressProjection,
    pub commentary: &'a mut CommentaryCoalescer,
    pub announced_phase: &'a mut Option<ChatRunPhase>,
    pub envelope_compacted: &'a mut bool,
    pub on_event: &'a ChatEventSink,
    pub task_run_id: &'a str,
    pub activity_recorder: &'a mut crate::chat::activity::ActivityRecorder,
    pub capture: &'a ToolCapture,
    pub pi: &'a mut PiProcess,
    pub app_state: &'a AppState,
    pub prompt_request_id: u64,
    pub length_tool_recovery_attempted: bool,
    pub chat_started_at: Instant,
    pub setup_ms: u64,
    pub resumed: bool,
}

pub(super) async fn apply_pi_rpc(turn: PiRpcTurn<'_>, payload: &Value) -> PiRpcStep {
    let PiRpcTurn {
        content,
        pending_tool_calls,
        successful_tool_calls,
        assistant_capture,
        completed,
        aborted,
        terminal_completion_claimed,
        failure,
        controls,
        control_binding,
        instructions,
        first_text_ms,
        answer_text_ms,
        generation_ms,
        token_usage,
        progress,
        commentary,
        announced_phase,
        envelope_compacted,
        on_event,
        task_run_id,
        activity_recorder,
        capture,
        pi,
        app_state,
        prompt_request_id,
        length_tool_recovery_attempted,
        chat_started_at,
        setup_ms,
        resumed,
    } = turn;
    let mut arm_commentary = false;
    if let Some(control) = controls.observe_boundary(payload) {
        let offset = super::answer::instruction_boundary(content);
        match control_binding.deliver(control, offset) {
            Ok(receipt) => instructions.push(receipt),
            Err(error) => {
                *failure = Some(error.message);
                let _ = pi.abort().await;
                return PiRpcStep::Break;
            }
        }
    }
    match payload.get("type").and_then(Value::as_str) {
        Some("message_start") => {
            let mut answer = AnswerStream {
                content,
                capture: assistant_capture,
                progress,
                commentary,
                announced_phase,
                on_event,
                run_id: task_run_id,
            };
            match answer.message_started(payload) {
                // This marker belongs to this assistant message. Narration in
                // earlier tool-use rounds cannot time the eventual answer.
                Ok(true) => *answer_text_ms = None,
                Ok(false) => {}
                Err(message) => {
                    *failure = Some(message.into());
                    let _ = pi.abort().await;
                    return PiRpcStep::Break;
                }
            }
        }
        Some("loupist_retry_hints") => {
            // The extension's allowlisted timing headers of the latest provider response.
            assistant_capture.observe_retry_headers(payload.get("headers").unwrap_or(&Value::Null));
        }
        Some("tool_execution_start") => {
            emit_chat_phase(on_event, task_run_id, announced_phase, ChatRunPhase::Tool);
            if let (Some(tool_call_id), Some(tool_name)) = (
                payload.get("toolCallId").and_then(Value::as_str),
                payload.get("toolName").and_then(Value::as_str),
            ) {
                let args = payload.get("args").unwrap_or(&Value::Null);
                on_event
                    .tool_trace
                    .observe_start(tool_call_id, tool_name, args);
                let web_source = if tool_name == "web_fetch" {
                    if let Some(source_id) = args.get("source_id").and_then(Value::as_str) {
                        capture.web_sources.lock().await.get(source_id).cloned()
                    } else if let Some(url) = args.get("url").and_then(Value::as_str) {
                        crate::web::source_from_url(url).ok()
                    } else {
                        None
                    }
                } else {
                    None
                };
                let file_tool = crate::chat::local_files::path_tool(tool_name);
                let input_path = file_tool
                    .then(|| crate::chat::local_files::named_path(args))
                    .flatten();
                let file = input_path
                    .and_then(|path| capture.file_labels.display(path, capture.native.roots()?));
                let title = file.as_ref().map(|file| file.title.as_str());
                let display =
                    file_tool.then(|| crate::chat::local_files::displayed_args(args, title));
                let shown = display.as_ref().unwrap_or(args);
                let started_at = now_ms();
                progress.start_tool(
                    tool_call_id,
                    tool_name,
                    args,
                    web_source.as_ref(),
                    started_at,
                );
                if input_path.is_some() {
                    progress.show_file_target(tool_call_id, title);
                }
                match activity_recorder.start(
                    tool_call_id,
                    tool_name,
                    shown,
                    started_at,
                    file.as_ref(),
                ) {
                    Ok(Some(reference)) => progress.attach_activity(tool_call_id, reference),
                    Ok(None) => {}
                    Err(error) => {
                        *failure = Some(error.message);
                        let _ = pi.abort().await;
                        return PiRpcStep::Break;
                    }
                }
                publish_progress(on_event, task_run_id, progress, commentary);
            }
        }
        Some("tool_execution_update") => {
            if let Some(tool_call_id) = payload.get("toolCallId").and_then(Value::as_str) {
                match activity_recorder.update(
                    tool_call_id,
                    payload.get("partialResult").unwrap_or(&Value::Null),
                    now_ms(),
                ) {
                    Ok(flushed) => {
                        if flushed {
                            progress.note_output(tool_call_id);
                            publish_progress(on_event, task_run_id, progress, commentary);
                        }
                    }
                    Err(error) => {
                        *failure = Some(error.message);
                        let _ = pi.abort().await;
                        return PiRpcStep::Break;
                    }
                }
            }
        }
        Some("tool_execution_end") => {
            if let Some(tool_call_id) = payload.get("toolCallId").and_then(Value::as_str) {
                let result = payload.get("result").unwrap_or(&Value::Null);
                let failed = payload
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || crate::chat::progress::host_tool_failed(result)
                    || progress.attach_python_result(tool_call_id, result);
                pending_tool_calls.remove(tool_call_id);
                if !failed {
                    *successful_tool_calls += 1;
                }
                on_event.tool_trace.observe_end(
                    tool_call_id,
                    failed,
                    payload.get("result").unwrap_or(&Value::Null),
                );
                match activity_recorder.finish(
                    tool_call_id,
                    payload.get("result").unwrap_or(&Value::Null),
                    failed,
                    now_ms(),
                ) {
                    Ok(flushed) => {
                        if flushed {
                            progress.note_output(tool_call_id);
                        }
                    }
                    Err(error) => {
                        *failure = Some(error.message);
                        let _ = pi.abort().await;
                        return PiRpcStep::Break;
                    }
                }
                let trace = on_event.tool_trace.snapshot();
                let error = trace
                    .entries
                    .iter()
                    .rev()
                    .find(|entry| entry.call_id.as_deref() == Some(tool_call_id))
                    .and_then(|entry| entry.error.as_ref());
                progress.finish_tool_result(tool_call_id, failed, now_ms(), result, error);
                if failed && crate::chat::progress::as_of_refusal(result) {
                    progress.skip_tool(tool_call_id);
                }
                // The broker's own record says which rule refused the call; the
                // model-facing text is never parsed for it.
                if failed {
                    use crate::chat::progress::ChatStepRefusal;
                    let refusal = [
                        (
                            "untrusted_text_paused",
                            ChatStepRefusal::UntrustedTextPaused,
                        ),
                        ("protected_path", ChatStepRefusal::ProtectedPath),
                        ("outside_workspace", ChatStepRefusal::OutsideWorkspace),
                    ]
                    .into_iter()
                    .find(|(code, _)| on_event.tool_trace.refused(tool_call_id, code));
                    if let Some((_, refusal)) = refusal {
                        progress.refuse_tool(tool_call_id, refusal);
                    }
                }
                publish_progress(on_event, task_run_id, progress, commentary);
            }
        }
        Some("compaction_start") => {
            *envelope_compacted = true;
            progress.start_system(
                "compaction",
                ChatProgressOperation::Compact,
                "Summarized earlier messages",
                None,
                now_ms(),
            );
            publish_progress(on_event, task_run_id, progress, commentary);
        }
        Some("compaction_end") => {
            *token_usage =
                on_event.observe_assistant_usage(|usage| usage.observe_compaction_end(payload));
            match compaction_outcome(payload) {
                CompactionOutcome::Cancelled => progress.discard_system("compaction"),
                CompactionOutcome::Succeeded => {
                    progress.finish_system("compaction", false, now_ms())
                }
                CompactionOutcome::Failed => progress.finish_system("compaction", true, now_ms()),
            }
            publish_progress(on_event, task_run_id, progress, commentary);
        }
        Some("auto_retry_start") => {
            let target = match (
                payload.get("attempt").and_then(Value::as_u64),
                payload.get("maxAttempts").and_then(Value::as_u64),
            ) {
                (Some(attempt), Some(max)) => Some(format!("attempt {attempt} of {max}")),
                (Some(attempt), None) => Some(format!("attempt {attempt}")),
                _ => None,
            };
            progress.start_system(
                "retry",
                ChatProgressOperation::Retry,
                "Retrying model request",
                target,
                now_ms(),
            );
            publish_progress(on_event, task_run_id, progress, commentary);
        }
        Some("auto_retry_end") => {
            progress.finish_system(
                "retry",
                payload.get("success").and_then(Value::as_bool) == Some(false),
                now_ms(),
            );
            publish_progress(on_event, task_run_id, progress, commentary);
        }
        Some("message_update") => {
            let assistant_event = payload.get("assistantMessageEvent");
            match assistant_event
                .and_then(|event| event.get("type"))
                .and_then(Value::as_str)
            {
                Some("thinking_delta") => {
                    emit_chat_phase(
                        on_event,
                        task_run_id,
                        announced_phase,
                        ChatRunPhase::Thinking,
                    );
                }
                Some("thinking_end") => {}
                Some("toolcall_start" | "toolcall_delta" | "toolcall_end") => {
                    assistant_capture.observe_tool_call();
                }
                Some("text_delta") => {
                    if let Some(delta) = assistant_event
                        .and_then(|event| event.get("delta"))
                        .and_then(Value::as_str)
                    {
                        let elapsed = elapsed_millis(chat_started_at);
                        first_text_ms.get_or_insert(elapsed);
                        if !delta.is_empty() {
                            answer_text_ms.get_or_insert(elapsed);
                        }
                        let mut answer = AnswerStream {
                            content,
                            capture: assistant_capture,
                            progress,
                            commentary,
                            announced_phase,
                            on_event,
                            run_id: task_run_id,
                        };
                        match answer.text_delta(delta) {
                            Ok(armed) => arm_commentary |= armed,
                            Err(message) => {
                                *failure = Some(message.into());
                                let _ = pi.abort().await;
                                return PiRpcStep::Break;
                            }
                        }
                    } else {
                        emit_chat_phase(
                            on_event,
                            task_run_id,
                            announced_phase,
                            ChatRunPhase::Writing,
                        );
                    }
                }
                _ => {}
            }
        }
        Some("message_end") => {
            if let Some(blocks) = payload
                .pointer("/message/content")
                .and_then(Value::as_array)
            {
                for block in blocks {
                    if block["type"] == "toolCall" {
                        if let Some(id) = block["id"].as_str() {
                            pending_tool_calls.insert(id.to_owned());
                        }
                    }
                }
            }
            *token_usage =
                on_event.observe_assistant_usage(|usage| usage.observe_message_end(payload));
            let mut answer = AnswerStream {
                content,
                capture: assistant_capture,
                progress,
                commentary,
                announced_phase,
                on_event,
                run_id: task_run_id,
            };
            match answer.message_ended(payload) {
                Ok(Some(AssistantTurnEnd::Stop(_)) | None) => {}
                Ok(Some(AssistantTurnEnd::Length | AssistantTurnEnd::Error))
                    if answer.capture.has_interrupted_draft() => {}
                // This message's text was not the answer; it cannot time it.
                Ok(Some(_)) => *answer_text_ms = None,
                Err(message) => {
                    *failure = Some(message.into());
                    let _ = pi.abort().await;
                    return PiRpcStep::Break;
                }
            }
        }
        Some("agent_settled") => {
            // Pi can settle after the tool result without a final text message.
            // Only finished tool calls qualify; provider/protocol failures do not.
            let settled = assistant_capture.finish_settled().or_else(|reason| {
                if reason == "Pi settled with an incomplete tool request"
                    && pending_tool_calls.is_empty()
                    && *successful_tool_calls > 0
                {
                    Ok("")
                } else {
                    Err(reason)
                }
            });
            match settled {
                Ok(authoritative) => {
                    match app_state.claim_run_completion(task_run_id, RunKind::Chat) {
                        Ok(true) => {
                            *terminal_completion_claimed = true;
                            if content.is_empty() {
                                *content = authoritative.to_owned();
                            }
                            *completed = true;
                            let elapsed = elapsed_millis(chat_started_at);
                            let generation_elapsed = elapsed.saturating_sub(setup_ms);
                            *generation_ms = Some(generation_elapsed);
                            let _ = on_event.send(ChatStreamEvent::GenerationFinished {
                                run_id: task_run_id.to_owned(),
                                performance: ChatPerformanceDto {
                                    setup_ms,
                                    first_text_ms: *first_text_ms,
                                    answer_text_ms: *answer_text_ms,
                                    generation_ms: generation_elapsed,
                                    total_ms: elapsed,
                                    session_cache: if resumed {
                                        ChatSessionCacheStatusDto::Warm
                                    } else {
                                        ChatSessionCacheStatusDto::Cold
                                    },
                                    input_tokens: token_usage.input,
                                    output_tokens: token_usage.output,
                                    cache_read_tokens: token_usage.cache_read,
                                    cache_write_tokens: token_usage.cache_write,
                                    model_requests: token_usage.model_requests(),
                                    cost_estimate: token_usage.cost_estimate(),
                                },
                            });
                        }
                        Ok(false) => *aborted = true,
                        Err(error) => *failure = Some(error.message),
                    }
                }
                Err(crate::pi::response::LENGTH_LIMIT)
                    if !length_tool_recovery_attempted
                        && assistant_capture.saw_truncated_tool
                        && content.trim().is_empty()
                        && finalize::interrupted_answer_text(
                            assistant_capture.has_interrupted_draft(),
                            progress,
                        )
                        .is_none() =>
                {
                    // Settlement ends delivery for the old prompt. The new
                    // host prompt must never acknowledge a pending user steer.
                    std::mem::take(controls).reject_remaining(control_binding);
                    return PiRpcStep::RecoverLengthTool;
                }
                Err(message) => *failure = Some(message.into()),
            }
            return PiRpcStep::Break;
        }
        Some("response") => {
            if let Some(request_id) = payload.get("id").and_then(Value::as_u64) {
                if let Some(control) = controls.response(payload) {
                    control_binding.reject(
                        control,
                        "Pi did not queue the instruction for model context",
                    );
                } else if request_id == prompt_request_id
                    && payload.get("success").and_then(Value::as_bool) == Some(false)
                {
                    // A provider-controlled error may echo request or
                    // authentication material. Keep it out of renderer
                    // events and durable Chat state.
                    *failure = Some("Pi rejected the prompt".into());
                    return PiRpcStep::Break;
                }
            }
        }
        Some("extension_error") => {
            *failure = Some("Pi extension failed".into());
            return PiRpcStep::Break;
        }
        _ => {}
    }

    PiRpcStep::Continue { arm_commentary }
}
