//! The reply's answer text. Pi streams every assistant message as live
//! commentary; when the message ends, this module decides what it was. A
//! message that ends the model's run (it stopped and called no tool) is answer:
//! its text joins `content` and settles the live copy. A message that calls a
//! tool is working text, whatever stop reason its provider gave: it stays a
//! progress note and never enters the stored, exported or copied answer.
//!
//! The legacy plain-text answer joins its settled messages for Copy and export.
//! Instruction events mark boundaries in that text for the ordered timeline.
use super::progress::{emit_chat_phase, publish_progress, publish_settled_answer};
use super::*;

pub(super) fn instruction_boundary(answer: &str) -> u32 {
    u32::try_from(answer.len()).expect("streamed Chat answer fits in a u32")
}

/// The parts of the turn that one assistant message's text reaches.
pub(super) struct AnswerStream<'a> {
    pub content: &'a mut String,
    pub capture: &'a mut AssistantTurnCapture,
    pub progress: &'a mut ChatProgressProjection,
    pub commentary: &'a mut CommentaryCoalescer,
    pub announced_phase: &'a mut Option<ChatRunPhase>,
    pub on_event: &'a ChatEventSink,
    pub run_id: &'a str,
}

impl AnswerStream<'_> {
    /// Opens a new live commentary for an assistant message. Returns whether it was one.
    pub(super) fn message_started(&mut self, payload: &Value) -> Result<bool, &'static str> {
        self.capture.observe_message_start(payload)?;
        let assistant =
            payload.pointer("/message/role").and_then(Value::as_str) == Some("assistant");
        if assistant {
            self.progress.start_assistant_turn();
        }
        Ok(assistant)
    }

    /// Streams one delta as live commentary. Returns whether it armed a flush window.
    pub(super) fn text_delta(&mut self, delta: &str) -> Result<bool, &'static str> {
        emit_chat_phase(
            self.on_event,
            self.run_id,
            self.announced_phase,
            ChatRunPhase::Writing,
        );
        self.capture
            .observe_text_delta(delta, MAX_CHAT_OUTPUT_BYTES)?;
        self.progress.append_commentary(delta);
        Ok(self.commentary.note_delta(Instant::now()))
    }

    /// Classifies one ended message and moves its text where it belongs.
    pub(super) fn message_ended(
        &mut self,
        payload: &Value,
    ) -> Result<Option<AssistantTurnEnd>, &'static str> {
        let ended = self
            .capture
            .observe_message_end(payload, MAX_CHAT_OUTPUT_BYTES);
        // A busy answer counts down from the provider's own hint; any later
        // message replaces it.
        self.on_event
            .set_retry_after_seconds(self.capture.retry_after_seconds());
        let ended = ended?;
        match &ended {
            Some(AssistantTurnEnd::Stop(authoritative)) => {
                let settled = if self.content.is_empty() {
                    authoritative.clone()
                } else {
                    format!("\n\n{authoritative}")
                };
                self.content.push_str(&settled);
                emit_chat_phase(
                    self.on_event,
                    self.run_id,
                    self.announced_phase,
                    ChatRunPhase::Writing,
                );
                // Show the settled answer before removing its live copy,
                // so the paragraph does not disappear between events.
                publish_settled_answer(
                    self.on_event,
                    self.run_id,
                    self.progress,
                    self.commentary,
                    &settled,
                );
            }
            Some(AssistantTurnEnd::Length | AssistantTurnEnd::Error)
                if self.capture.has_interrupted_draft() =>
            {
                publish_progress(self.on_event, self.run_id, self.progress, self.commentary);
            }
            Some(_) => {
                // Working text, or a message that did not finish: its text
                // stays where the product shows progress.
                self.progress.finish_assistant_turn(false);
                publish_progress(self.on_event, self.run_id, self.progress, self.commentary);
            }
            None => {}
        }
        Ok(ended)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::progress::ChatProgressItem;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    /// One step of a scripted model, replayed as the Pi events it produces.
    enum Step<'a> {
        /// An assistant message: its text, the tools it calls and its stop reason.
        Say(&'a str, &'a [&'a str], &'a str),
        /// A message that streams `text` and is stopped before it ends.
        Cut(&'a str),
        /// An accepted steer, which Pi delivers as a user message.
        Steer(&'a str),
    }
    use Step::*;

    struct Replayed {
        content: String,
        /// The text of every settled-answer delta, in order.
        deltas: Vec<String>,
        /// The commentary left in the stored progress: the notes.
        notes: Vec<String>,
        steer_boundaries: Vec<u32>,
    }

    fn replay(script: &[Step<'_>]) -> Replayed {
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&events);
        let on_event = ChatEventSink::new(move |event| {
            seen.lock().unwrap().push(event);
            Ok(())
        });
        let mut content = String::new();
        let mut capture = AssistantTurnCapture::default();
        let mut progress = ChatProgressProjection::new(1);
        let mut commentary = CommentaryCoalescer::new();
        let mut announced_phase = None;
        let mut calls = 0;
        let mut stopped = false;
        let mut steer_boundaries = Vec::new();
        for step in script {
            let mut answer = AnswerStream {
                content: &mut content,
                capture: &mut capture,
                progress: &mut progress,
                commentary: &mut commentary,
                announced_phase: &mut announced_phase,
                on_event: &on_event,
                run_id: "run",
            };
            match step {
                Say(text, tools, reason) => {
                    answer
                        .message_started(&json!({"message": {"role": "assistant"}}))
                        .unwrap();
                    // Two deltas, as a provider streams words.
                    let half = text
                        .char_indices()
                        .nth(text.chars().count() / 2)
                        .map_or(0, |(at, _)| at);
                    for delta in [&text[..half], &text[half..]] {
                        answer.text_delta(delta).unwrap();
                    }
                    let mut blocks = vec![json!({"type": "text", "text": text})];
                    let ids: Vec<String> = tools
                        .iter()
                        .map(|_| {
                            calls += 1;
                            format!("call-{calls}")
                        })
                        .collect();
                    for (id, tool) in ids.iter().zip(tools.iter()) {
                        blocks.push(
                            json!({"type": "toolCall", "id": id, "name": tool, "arguments": {}}),
                        );
                    }
                    answer
                        .message_ended(&json!({"message": {
                            "role": "assistant", "content": blocks, "stopReason": reason
                        }}))
                        .unwrap();
                    // Pi runs a message's tool calls whatever its stop reason.
                    for (id, tool) in ids.iter().zip(tools.iter()) {
                        progress.start_tool(id, tool, &json!({}), None, 2);
                        progress.finish_tool(id, false, 3, None);
                    }
                }
                Cut(text) => {
                    answer
                        .message_started(&json!({"message": {"role": "assistant"}}))
                        .unwrap();
                    answer.text_delta(text).unwrap();
                    stopped = true;
                }
                Steer(text) => {
                    let message = json!({"message": {"role": "user", "content": [{"type": "text", "text": text}]}});
                    assert!(!answer.message_started(&message).unwrap());
                    assert!(answer.message_ended(&message).unwrap().is_none());
                    steer_boundaries.push(instruction_boundary(answer.content));
                }
            }
        }
        let snapshot = super::super::progress::finish_chat_progress(
            &on_event,
            "run",
            &mut progress,
            4,
            stopped,
        );
        let deltas = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                ChatStreamEvent::Delta { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        let notes = snapshot
            .iter()
            .flat_map(|snapshot| &snapshot.items)
            .filter_map(|item| match item {
                ChatProgressItem::Commentary { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        Replayed {
            content,
            deltas,
            notes,
            steer_boundaries,
        }
    }

    const FRAGMENT: &str = "English names likely.";
    const ANSWER: &str = "매출은 전년 대비 12% 늘었습니다. 영업이익률은 18%입니다.";

    #[test]
    fn a_reply_without_a_tool_call_is_all_answer() {
        let replayed = replay(&[Say(ANSWER, &[], "stop")]);
        assert_eq!(replayed.content, ANSWER);
        assert_eq!(replayed.deltas, [ANSWER]);
        assert!(replayed.notes.is_empty());
    }

    /// The owner's reply: working text, tool calls, then the answer. Wherever
    /// the fragment stands, it is a note and the answer is the final message.
    #[test]
    fn working_text_between_tool_calls_never_enters_the_answer() {
        let scripts: [(&str, Vec<Step<'_>>); 5] = [
            (
                "before the first tool call",
                vec![
                    Say(FRAGMENT, &["web_fetch"], "toolUse"),
                    Say("", &["run_python"], "toolUse"),
                    Say(ANSWER, &[], "stop"),
                ],
            ),
            (
                "between two tool calls",
                vec![
                    Say("", &["web_fetch"], "toolUse"),
                    Say(FRAGMENT, &["calculate"], "toolUse"),
                    Say("", &["calculate"], "toolUse"),
                    Say(ANSWER, &[], "stop"),
                ],
            ),
            // A provider that reports `stop` for a message that calls tools
            // (an OpenAI-compatible `finish_reason: "stop"` beside tool calls):
            // Pi still runs the calls and the model answers after them.
            (
                "in the message of the last tool call, reported as stop",
                vec![
                    Say("", &["web_fetch"], "toolUse"),
                    Say(FRAGMENT, &["calculate", "calculate"], "stop"),
                    Say("", &["lens_file"], "toolUse"),
                    Say(ANSWER, &[], "stop"),
                ],
            ),
            (
                "with a progress note beside it",
                vec![
                    Say("이전 분기 자료를 확인합니다.", &["web_fetch"], "toolUse"),
                    Say(FRAGMENT, &["calculate"], "stop"),
                    Say(ANSWER, &[], "stop"),
                ],
            ),
            // Pi retries a failed provider request; the failed attempt's text
            // was never the answer.
            (
                "before a retried request",
                vec![
                    Say("", &["web_fetch"], "toolUse"),
                    Say(FRAGMENT, &[], "error"),
                    Say(ANSWER, &[], "stop"),
                ],
            ),
        ];
        for (case, script) in scripts {
            let replayed = replay(&script);
            assert_eq!(replayed.content, ANSWER, "{case}");
            assert_eq!(replayed.deltas, [ANSWER], "{case}");
            assert!(
                replayed.notes.iter().any(|note| note == FRAGMENT),
                "{case}: {:?}",
                replayed.notes
            );
        }
    }

    /// A message that calls a tool and is the last one Pi sends (its tools end
    /// the run) leaves no answer text, so the host's settle rule applies.
    #[test]
    fn a_run_that_ends_on_a_tool_call_reported_as_stop_has_no_answer_text() {
        let replayed = replay(&[Say(FRAGMENT, &["lens_file"], "stop")]);
        assert_eq!(replayed.content, "");
        assert!(replayed.deltas.is_empty());
        assert_eq!(replayed.notes, [FRAGMENT]);
    }

    /// A model that writes part of its answer, calls a tool and continues: the
    /// stream cannot tell that part from working text (both are text in a
    /// message that calls a tool), so it stays a note, on the page and in the
    /// progress, and is never dropped. Only the final message is stored as answer.
    #[test]
    fn answer_text_written_before_a_tool_call_is_kept_as_a_note() {
        let first =
            "Revenue rose 12% on the year, led by the services segment, while hardware was flat. \
            Margins widened by two points. I will check the cash flow statement before concluding.";
        let replayed = replay(&[
            Say(first, &["financial_statements"], "toolUse"),
            Say("Operating cash flow confirms the margin gain.", &[], "stop"),
        ]);
        assert_eq!(
            replayed.content,
            "Operating cash flow confirms the margin gain."
        );
        assert_eq!(replayed.notes, [first]);
    }

    /// A steer after a finished answer runs the model again. The first answer
    /// was shown as settled answer text, so it stays; the new one follows it.
    #[test]
    fn under_steering_each_shown_answer_is_kept_in_order() {
        let replayed = replay(&[
            Say("Les ventes ont progressé de 4 %.", &[], "stop"),
            Steer("Compare with the prior quarter."),
            Say("", &["financial_statements"], "toolUse"),
            Say("Le trimestre précédent affichait 3 %.", &[], "stop"),
        ]);
        assert_eq!(
            replayed.content,
            "Les ventes ont progressé de 4 %.\n\nLe trimestre précédent affichait 3 %."
        );
        assert_eq!(
            replayed.deltas,
            [
                "Les ventes ont progressé de 4 %.",
                "\n\nLe trimestre précédent affichait 3 %."
            ]
        );
        let [seam] = replayed.steer_boundaries.as_slice() else {
            panic!("expected one steer boundary")
        };
        let (before, after) = replayed.content.split_at(*seam as usize);
        assert_eq!(before, "Les ventes ont progressé de 4 %.");
        assert_eq!(after.trim_start(), "Le trimestre précédent affichait 3 %.");
    }

    /// A stopped reply keeps what was written of its answer: the text it was
    /// streaming stays in the stored progress, beside the working notes.
    #[test]
    fn a_stopped_reply_keeps_the_answer_it_was_writing() {
        let replayed = replay(&[
            Say(FRAGMENT, &["web_fetch"], "toolUse"),
            Cut("Die Umsätze stiegen um"),
        ]);
        assert_eq!(replayed.content, "");
        assert_eq!(replayed.notes, [FRAGMENT, "Die Umsätze stiegen um"]);
    }
}
