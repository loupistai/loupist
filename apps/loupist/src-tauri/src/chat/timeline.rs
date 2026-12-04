//! Project a reply and the instructions that interrupted it in delivery order.
//! The reply keeps one canonical message ID for Memory, feedback and export.
use std::{borrow::Cow, ops::Range};

use serde::Serialize;

use crate::domain::{ChatMessage, ChatMessageStatus, ChatRole, STOPPED_REPLY_CONTENT};

pub(crate) struct TimelineEntry<'a> {
    pub message: &'a ChatMessage,
    range: Option<Range<usize>>,
    before: Option<&'a str>,
}

impl<'a> TimelineEntry<'a> {
    pub fn whole(message: &'a ChatMessage) -> Self {
        Self {
            message,
            before: None,
            range: None,
        }
    }

    pub fn id(&self) -> Cow<'_, str> {
        match self.before {
            Some(steer_id) => format!("{}/before/{steer_id}", self.message.id).into(),
            None => self.message.id.as_str().into(),
        }
    }

    pub fn text(&self) -> Option<&str> {
        self.range
            .as_ref()
            .map(|range| &self.message.content[range.clone()])
    }

    pub fn is_prefix(&self) -> bool {
        self.before.is_some()
    }
}

pub(crate) fn transcript(
    messages: &[ChatMessage],
    include_failed_text: bool,
) -> Vec<TimelineEntry<'_>> {
    let mut result = Vec::with_capacity(messages.len());
    let mut remaining = messages;
    while let Some(message) = remaining.first() {
        if let Some(tail) = interleave(remaining, include_failed_text, &mut result) {
            remaining = tail;
        } else {
            result.push(TimelineEntry::whole(message));
            remaining = &remaining[1..];
        }
    }
    result
}

fn interleave<'a>(
    messages: &'a [ChatMessage],
    include_failed_text: bool,
    result: &mut Vec<TimelineEntry<'a>>,
) -> Option<&'a [ChatMessage]> {
    let answer_id = &messages.first()?.steering.as_ref()?.answer_id;
    let end = messages.iter().position(|message| {
        message
            .steering
            .as_ref()
            .is_none_or(|steer| &steer.answer_id != answer_id)
    })?;
    let (steers, after) = messages.split_at(end);
    let (answer, tail) = after.split_first()?;
    // Crash recovery can reuse the answer ID for the host's stopped
    // placeholder. Old byte offsets describe the discarded answer text.
    if &answer.id != answer_id
        || answer.role != ChatRole::Assistant
        || (answer.status == ChatMessageStatus::Aborted && answer.content == STOPPED_REPLY_CONTENT)
        || (!include_failed_text && answer.status == ChatMessageStatus::Error)
    {
        return None;
    }
    let undo = result.len();
    let mut start = 0;
    for message in steers {
        let offset = message
            .steering
            .as_ref()
            .expect("selected steer")
            .answer_byte_offset as usize;
        if offset < start || !answer.content.is_char_boundary(offset) {
            result.truncate(undo);
            return None;
        }
        if offset > start {
            result.push(TimelineEntry {
                message: answer,
                before: Some(&message.id),
                range: Some(start..offset),
            });
        }
        result.push(TimelineEntry::whole(message));
        start = offset;
    }
    result.push(TimelineEntry {
        message: answer,
        before: None,
        range: (start > 0).then_some(start..answer.content.len()),
    });
    Some(tail)
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatTimelineItem {
    Message {
        message_id: String,
    },
    Answer {
        message_id: String,
        start_byte: u32,
        end_byte: u32,
    },
}

pub(crate) fn saved_timeline(messages: &[ChatMessage]) -> Option<Vec<ChatTimelineItem>> {
    if !messages.iter().any(|message| message.steering.is_some()) {
        return None;
    }
    let entries = transcript(messages, true);
    if !entries.iter().any(TimelineEntry::is_prefix) {
        return None;
    }
    Some(
        entries
            .into_iter()
            .map(|entry| {
                let message_id = entry.message.id.clone();
                match entry.range {
                    Some(range) => ChatTimelineItem::Answer {
                        message_id,
                        start_byte: u32::try_from(range.start).expect("Chat answer fits"),
                        end_byte: u32::try_from(range.end).expect("Chat answer fits"),
                    },
                    None => ChatTimelineItem::Message { message_id },
                }
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_fixtures::{chat_message, chat_session};

    #[test]
    fn legacy_steers_keep_their_plain_text_history_and_export_contract() {
        let mut chat = chat_session("thread", "loupist");
        let mut steer = chat_message("steer", ChatRole::User, "Use annual filings.");
        steer.steer = true;
        chat.messages = vec![
            chat_message("request", ChatRole::User, "Compare these results."),
            steer,
            chat_message(
                "answer",
                ChatRole::Assistant,
                "First answer.\n\nSecond answer.",
            ),
        ];
        let old = serde_json::to_value(&chat).unwrap();
        assert!(old.get("controlReceipts").is_none());
        assert!(old["messages"][1].get("steering").is_none());
        let decoded = serde_json::from_value::<crate::domain::ChatSession>(old).unwrap();
        let timeline = transcript(&decoded.messages, false);
        assert_eq!(
            timeline.iter().map(|entry| entry.id()).collect::<Vec<_>>(),
            ["request", "steer", "answer"]
        );
        assert!(timeline.iter().all(|entry| entry.text().is_none()));
        let dto = crate::commands::types::chat_dto(&decoded).unwrap();
        let wire = serde_json::to_value(dto).unwrap();
        assert!(wire.get("timeline").is_none());
        assert_eq!(wire["messages"][1]["steer"], true);
        assert_eq!(
            wire["messages"][2]["content"],
            "First answer.\n\nSecond answer."
        );
    }
}
