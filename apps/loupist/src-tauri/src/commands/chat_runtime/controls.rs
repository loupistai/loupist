//! Pi 1.5.2 acknowledges queueing separately from consuming user input.
use super::*;
use crate::{
    chat::control::{ChatControlOutcome, ChatControlRecord, ControlResult, STEERING_ENDED},
    domain::{ChatSteer, ChatSteerDeliveryState},
    store::SqliteStore,
};
use std::collections::VecDeque;

fn rejected(reason: &str) -> ChatControlError {
    ChatControlError::Rejected(reason.into())
}

fn check_record(
    record: &ChatControlRecord,
    run_id: &str,
    prompt: &str,
) -> Result<(), CommandError> {
    if record.run_id != run_id || record.prompt_sha256 != crate::util::sha256(prompt.as_bytes()) {
        return Err(CommandError::conflict(
            "This client ID belongs to a different instruction",
        ));
    }
    Ok(())
}

pub(crate) fn replay_chat_control(
    store: &SqliteStore,
    loupist_id: &str,
    thread_id: &str,
    run_id: &str,
    client_id: &str,
    prompt: &str,
) -> Result<Option<AcceptedChatControl>, CommandError> {
    let Some(chat) = store
        .get_chat_in_loupist(loupist_id, thread_id)
        .map_err(map_store)?
    else {
        return Ok(None);
    };
    let Some(record) = chat.control_receipts.get(client_id) else {
        return Ok(None);
    };
    check_record(record, run_id, prompt)?;
    match &record.outcome {
        ChatControlOutcome::Delivered(receipt) => Ok(Some(receipt.clone())),
        ChatControlOutcome::Rejected(reason) => {
            Err(CommandError::conflict(rejected(reason).to_string()))
        }
        ChatControlOutcome::Pending => Ok(None),
    }
}

/// Store the identity before writing the RPC. A crash can leave Pending;
/// such an instruction is never sent again under the same identity.
pub(super) struct ControlBinding<'a> {
    pub store: &'a SqliteStore,
    pub loupist_id: &'a str,
    pub thread_id: &'a str,
    pub run_id: &'a str,
    pub answer_id: &'a str,
    pub on_event: &'a ChatEventSink,
}

impl ControlBinding<'_> {
    fn update<T>(
        &self,
        apply: impl Fn(&mut crate::domain::ChatSession) -> Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        crate::store::bounded_chat_save(|| {
            super::saves::retry_chat_cas(|| {
                let expected = self
                    .store
                    .get_chat_in_loupist(self.loupist_id, self.thread_id)
                    .map_err(map_store)?
                    .ok_or_else(|| CommandError::not_found("chat thread"))?;
                let mut chat = expected.clone();
                let output = apply(&mut chat)?;
                self.store
                    .replace_chat(&expected, &chat)
                    .map_err(map_store)?;
                Ok(output)
            })
        })
    }

    pub(super) fn reserve(&self, control: &ChatControlRequest) -> Result<(), CommandError> {
        self.update(|chat| {
            if let Some(record) = chat.control_receipts.get(&control.client_id) {
                check_record(record, self.run_id, &control.prompt)?;
                return Err(CommandError::conflict(STEERING_ENDED));
            }
            chat.control_receipts.insert(
                control.client_id.clone(),
                ChatControlRecord {
                    run_id: self.run_id.into(),
                    prompt_sha256: crate::util::sha256(control.prompt.as_bytes()),
                    outcome: ChatControlOutcome::Pending,
                },
            );
            Ok(())
        })
    }

    pub(super) fn reject(&self, control: ChatControlRequest, reason: &str) {
        self.reject_all(vec![control], reason);
    }

    fn reject_all(&self, controls: Vec<ChatControlRequest>, reason: &str) {
        if controls.is_empty() {
            return;
        }
        // Pending also fences a retry if storage is unavailable at rejection.
        let _ = self.update(|chat| {
            for control in &controls {
                let record = chat
                    .control_receipts
                    .get_mut(&control.client_id)
                    .ok_or_else(|| CommandError::internal("Chat instruction has no reservation"))?;
                if matches!(record.outcome, ChatControlOutcome::Pending) {
                    record.outcome = ChatControlOutcome::Rejected(reason.into());
                }
            }
            Ok(())
        });
        for control in controls {
            control.complete(Err(rejected(reason)));
        }
    }

    pub(super) fn deliver(
        &self,
        control: ChatControlRequest,
        answer_byte_offset: u32,
    ) -> Result<AcceptedChatControl, CommandError> {
        let message_id = new_id("message");
        let saved = self.update(|chat| {
            let created_at_ms = now_ms().max(chat.updated_at_ms + 1);
            let accepted = AcceptedChatControl {
                message_id: message_id.clone(),
                created_at_ms,
                steering: ChatSteer {
                    client_id: control.client_id.clone(),
                    run_id: self.run_id.into(),
                    answer_id: self.answer_id.into(),
                    answer_byte_offset,
                    delivery_state: ChatSteerDeliveryState::Delivered,
                },
            };
            chat.control_receipts
                .get_mut(&control.client_id)
                .ok_or_else(|| CommandError::internal("Chat instruction has no reservation"))?
                .outcome = ChatControlOutcome::Delivered(accepted.clone());
            chat.messages.push(
                ChatMessage::delivered_steer(
                    message_id.clone(),
                    control.prompt.clone(),
                    created_at_ms,
                    accepted.steering.clone(),
                )
                .map_err(map_internal)?,
            );
            chat.updated_at_ms = created_at_ms;
            Ok(accepted)
        });
        let result: ControlResult = match &saved {
            Ok(receipt) => {
                self.on_event
                    .send(ChatStreamEvent::Instruction {
                        run_id: self.run_id.into(),
                        receipt: chat_control_receipt(receipt.clone(), control.prompt.clone())?,
                    })
                    .ok();
                Ok(receipt.clone())
            }
            Err(_) => Err(rejected("Could not save the delivered instruction")),
        };
        control.complete(result);
        saved
    }
}

#[cfg(test)]
pub(in crate::commands) fn deliver_fixture_chat_control(
    store: &SqliteStore,
    loupist_id: &str,
    thread_id: &str,
    control: ChatControlRequest,
) -> Result<AcceptedChatControl, CommandError> {
    let sink = ChatEventSink::new(|_| Ok(()));
    let binding = ControlBinding {
        store,
        loupist_id,
        thread_id,
        run_id: "active",
        answer_id: "answer",
        on_event: &sink,
    };
    binding.reserve(&control)?;
    binding.deliver(control, 0)
}

pub(super) enum Input {
    User(ChatControlRequest),
    BudgetNote,
}

#[derive(Default)]
pub(super) struct PiControls {
    sent: VecDeque<(u64, Input)>,
    awaiting_ack: Option<u64>,
    seen_initial_prompt: bool,
    at_input_boundary: bool,
}

impl PiControls {
    // Pi runs RPC handlers concurrently. Allow only one unknown disposition
    // so a handled RPC cannot leapfrog an identical delivered instruction.
    pub(super) fn can_send(&self) -> bool {
        self.seen_initial_prompt && self.awaiting_ack.is_none()
    }

    pub(super) fn sent(&mut self, id: u64, input: Input) {
        self.awaiting_ack = Some(id);
        self.sent.push_back((id, input));
    }

    pub(super) fn has_user_input(&self) -> bool {
        self.sent
            .iter()
            .any(|(_, input)| matches!(input, Input::User(_)))
    }

    pub(super) fn response(&mut self, payload: &Value) -> Option<ChatControlRequest> {
        let id = payload.get("id").and_then(Value::as_u64)?;
        if self.awaiting_ack != Some(id) || payload["command"] != "steer" {
            return None;
        }
        let handled = match (
            payload["success"].as_bool(),
            payload["data"]["disposition"].as_str(),
        ) {
            (Some(true), Some("queued")) => false,
            (Some(true), Some("handled")) | (Some(false), _) => true,
            // A delivery can still prove consumption if the disposition is absent.
            _ => return None,
        };
        self.awaiting_ack = None;
        if handled {
            let (rejected_id, input) = self.sent.pop_back().expect("RPC has a tracked input");
            debug_assert_eq!(rejected_id, id);
            if let Input::User(control) = input {
                return Some(control);
            }
        }
        None
    }

    pub(super) fn observe_boundary(&mut self, payload: &Value) -> Option<ChatControlRequest> {
        match payload["type"].as_str() {
            Some("turn_start") => self.at_input_boundary = true,
            Some("turn_end") => self.at_input_boundary = false,
            Some("message_start") => match payload["message"]["role"].as_str() {
                Some("assistant") => {
                    self.seen_initial_prompt = true;
                    self.at_input_boundary = false;
                }
                Some("user") if !self.seen_initial_prompt => self.seen_initial_prompt = true,
                Some("user") if self.at_input_boundary => {
                    // In Loupist's RPC session the initial prompt and the
                    // ordered host steering queue are the sources of user
                    // messages. Pi can expand Skills, so text is not an ID.
                    let (id, input) = self.sent.pop_front()?;
                    if self.awaiting_ack == Some(id) {
                        self.awaiting_ack = None;
                    }
                    if let Input::User(control) = input {
                        return Some(control);
                    }
                }
                _ => {}
            },
            _ => {}
        }
        None
    }

    pub(super) fn reject_remaining(self, binding: &ControlBinding<'_>) {
        let users = self
            .sent
            .into_iter()
            .filter_map(|(_, input)| match input {
                Input::User(control) => Some(control),
                Input::BudgetNote => None,
            })
            .collect();
        binding.reject_all(users, STEERING_ENDED);
    }
}

pub(super) fn reject_queued_chat_controls(chat_controls: &mut ChatControlReceiver) {
    chat_controls.close();
    while let Some(control) = chat_controls.try_recv() {
        control.complete(Err(rejected(STEERING_ENDED)));
    }
}

/// Citation repairs can change the text before a delivery boundary. The
/// stored timeline and the reply must use the same version of the answer.
pub(super) fn remap_steering_offsets(
    chat: &mut crate::domain::ChatSession,
    offsets: &BTreeMap<String, u32>,
) {
    if offsets.is_empty() {
        return;
    }
    for message in &mut chat.messages {
        if let (Some(steering), Some(offset)) = (&mut message.steering, offsets.get(&message.id)) {
            steering.answer_byte_offset = *offset;
        }
    }
    for record in chat.control_receipts.values_mut() {
        if let ChatControlOutcome::Delivered(receipt) = &mut record.outcome {
            if let Some(offset) = offsets.get(&receipt.message_id) {
                receipt.steering.answer_byte_offset = *offset;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ack(id: u64, disposition: &str) -> Value {
        json!({"type":"response","id":id,"command":"steer","success":true,
               "data":{"disposition":disposition}})
    }

    #[tokio::test]
    async fn identical_inputs_are_consumed_once_in_queue_order_and_budget_notes_are_private() {
        let store = SqliteStore::open_in_memory().unwrap();
        let profile = crate::test_fixtures::loupist_profile("steering");
        store.create_loupist(&profile).unwrap();
        let chat = crate::test_fixtures::chat_session("thread", &profile.id);
        store.create_chat(&chat).unwrap();
        let sink = ChatEventSink::new(|_| Ok(()));
        let binding = ControlBinding {
            store: &store,
            loupist_id: &profile.id,
            thread_id: &chat.id,
            run_id: "run",
            answer_id: "answer",
            on_event: &sink,
        };
        let note = crate::runs::budget::time_limit_note();
        let event = json!({"type":"message_start","message":{"role":"user","content":note}});
        let mut pi = PiControls::default();
        assert!(
            !pi.can_send(),
            "the initial user message still belongs to the prompt"
        );
        pi.observe_boundary(&json!({"type":"turn_start"}));
        assert!(pi.observe_boundary(&event).is_none());
        pi.observe_boundary(&json!({"type":"message_start","message":{"role":"assistant"}}));
        pi.sent(1, Input::BudgetNote);
        assert!(pi.response(&ack(1, "queued")).is_none());
        let (handle, mut receiver) = chat_control_channel();
        let mut replies = Vec::new();
        for (id, client_id) in [(2, "first"), (3, "second")] {
            replies.push(
                handle
                    .enqueue(client_id.into(), note.clone(), true)
                    .unwrap(),
            );
            let control = receiver.recv().await.unwrap();
            binding.reserve(&control).unwrap();
            assert!(pi.can_send());
            pi.sent(id, Input::User(control));
            assert!(!pi.can_send());
            assert!(pi.response(&ack(id, "queued")).is_none());
        }
        assert!(
            pi.observe_boundary(&event).is_none(),
            "delivery requires a turn boundary"
        );
        pi.observe_boundary(&json!({"type":"turn_start"}));
        assert!(
            pi.observe_boundary(&event).is_none(),
            "the budget note is not user guidance"
        );
        for (client_id, mut reply) in ["first", "second"].into_iter().zip(replies) {
            let consumed = pi.observe_boundary(&event).unwrap();
            assert_eq!(consumed.client_id, client_id);
            binding.deliver(consumed, 0).unwrap();
            assert!(reply
                .wait_for(Option::is_some)
                .await
                .unwrap()
                .as_ref()
                .unwrap()
                .is_ok());
        }
        assert!(pi.observe_boundary(&event).is_none());
        pi.reject_remaining(&binding);
        let saved = store.get_chat(&chat.id).unwrap().unwrap();
        assert_eq!(saved.messages.len(), 2);
        assert_ne!(saved.messages[0].id, saved.messages[1].id);
        assert_eq!(saved.messages[0].content, saved.messages[1].content);
        assert_eq!(saved.control_receipts.len(), 2);
    }
}
