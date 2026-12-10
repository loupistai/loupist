use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedChatControl {
    pub message_id: String,
    pub created_at_ms: i64,
    pub steering: crate::domain::ChatSteer,
}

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
