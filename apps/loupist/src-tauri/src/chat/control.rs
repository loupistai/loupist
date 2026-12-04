use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{mpsc, watch};

const CONTROL_CHANNEL_CAPACITY: usize = 32;
pub(crate) const STEERING_ENDED: &str =
    "The active response ended before the instruction reached its context";

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedChatControl {
    pub message_id: String,
    pub created_at_ms: i64,
    pub steering: crate::domain::ChatSteer,
}

#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum ChatControlError {
    #[error("Chat control channel is closed")]
    Closed,
    #[error("Too many Chat instructions are waiting")]
    Full,
    #[error("Chat control was rejected: {0}")]
    Rejected(String),
}

pub(crate) type ControlResult = Result<AcceptedChatControl, ChatControlError>;
pub(crate) type ControlObservation = watch::Receiver<Option<ControlResult>>;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatControlRecord {
    pub run_id: String,
    pub prompt_sha256: String,
    pub outcome: ChatControlOutcome,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ChatControlOutcome {
    Pending,
    Delivered(AcceptedChatControl),
    Rejected(String),
}

/// A steering instruction queued into the active Chat run.
pub struct ChatControlRequest {
    pub client_id: String,
    pub prompt: String,
    response: watch::Sender<Option<ControlResult>>,
}

#[derive(Clone, Debug)]
pub struct ChatControlHandle {
    sender: mpsc::Sender<ChatControlRequest>,
    requests: Arc<Mutex<HashMap<String, ObservedControl>>>,
}

#[derive(Debug)]
struct ObservedControl {
    prompt_sha256: String,
    receiver: ControlObservation,
}

pub struct ChatControlReceiver {
    receiver: mpsc::Receiver<ChatControlRequest>,
}

pub fn chat_control_channel() -> (ChatControlHandle, ChatControlReceiver) {
    let (sender, receiver) = mpsc::channel(CONTROL_CHANNEL_CAPACITY);
    (
        ChatControlHandle {
            sender,
            requests: Arc::default(),
        },
        ChatControlReceiver { receiver },
    )
}

impl ChatControlHandle {
    /// Called under the run's admission lock. Retries can observe an existing
    /// request even when the run has stopped accepting new instructions.
    pub(crate) fn enqueue(
        &self,
        client_id: String,
        prompt: String,
        accepting: bool,
    ) -> Result<ControlObservation, ChatControlError> {
        let mut requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        let digest = crate::util::sha256(prompt.as_bytes());
        if let Some(previous) = requests.get(&client_id) {
            if previous.prompt_sha256 != digest {
                return Err(ChatControlError::Rejected(
                    "This client ID belongs to a different instruction".into(),
                ));
            }
            return Ok(previous.receiver.clone());
        }
        if !accepting {
            return Err(ChatControlError::Rejected(STEERING_ENDED.into()));
        }
        let (response, observed) = watch::channel(None);
        self.sender
            .try_send(ChatControlRequest {
                client_id: client_id.clone(),
                prompt,
                response,
            })
            .map_err(|err| match err {
                mpsc::error::TrySendError::Closed(_) => ChatControlError::Closed,
                mpsc::error::TrySendError::Full(_) => ChatControlError::Full,
            })?;
        requests.insert(
            client_id,
            ObservedControl {
                prompt_sha256: digest,
                receiver: observed.clone(),
            },
        );
        Ok(observed)
    }
}

impl ChatControlReceiver {
    pub(crate) fn close(&mut self) {
        self.receiver.close();
    }

    pub async fn recv(&mut self) -> Option<ChatControlRequest> {
        self.receiver.recv().await
    }

    pub fn try_recv(&mut self) -> Option<ChatControlRequest> {
        self.receiver.try_recv().ok()
    }
}

impl ChatControlRequest {
    pub(crate) fn complete(self, result: ControlResult) {
        self.response.send_replace(Some(result));
    }
}
