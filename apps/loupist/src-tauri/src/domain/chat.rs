use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::chat::artifacts::{ChatArtifactRef, MAX_CHAT_TURN_ARTIFACTS};
use crate::chat::progress::ChatProgress;
use crate::providers::catalog::ExecutionModelLock;

use super::{
    memory_refs_digest, require_bounded_text, require_identifier, required_option,
    validate_sha256_digest, DomainError, KnowledgeReference, MemoryAccess, MemoryRefSnapshot,
    MAX_MEMORY_REFS,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPolicy {
    pub use_memory: bool,
    pub update_memory: bool,
}

impl Default for MemoryPolicy {
    fn default() -> Self {
        Self {
            use_memory: true,
            update_memory: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatRole {
    User,
    Assistant,
    System,
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatMessageStatus {
    Complete,
    Aborted,
    Error,
}

pub(crate) const STOPPED_REPLY_CONTENT: &str = "Response stopped.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum MemoryUpdateStatus {
    Applied,
    NoChange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum MemorySaveSkipReason {
    User,
    Deadline,
    Interrupted,
    /// The save failed without a recorded cause, as every save before causes
    /// were recorded did.
    Failed,
    PolicyChanged,
    /// A staged item or the receipt was refused as invalid.
    Invalid,
    /// The store stayed busy past the save budget.
    StoreBusy,
    /// Loupist could not read or write this Loupist's data.
    Storage,
    /// The conversation or Memory changed while the save ran.
    Conflict,
}

impl MemorySaveSkipReason {
    /// A save that ran and failed, rather than one skipped, cut short or reset.
    pub fn is_failure(self) -> bool {
        matches!(
            self,
            Self::Failed | Self::Invalid | Self::StoreBusy | Self::Storage | Self::Conflict
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DiscardedMemoryKind {
    Note,
    JournalEntry,
    Source,
    LensSection,
    LensPage,
    LensApplication,
    Principle,
    Method,
    WorldVocabulary,
    Thesis,
    PriceRead,
    BotMemory,
    Watchlist,
    ResearchFocus,
    ResearchHandoff,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct DiscardedMemoryItem {
    pub kind: DiscardedMemoryKind,
    pub title: String,
    /// Why a save that kept the rest of its turn left this item out. Absent
    /// when the whole save was skipped, whose receipt gives the reason.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub reason: Option<MemorySaveSkipReason>,
}

/// A reply's receipt lists each non-price change its turn could stage: 16
/// Sources, a note's two entries, 8 principles and 8 filed Lens pages. A
/// smaller bound refuses the receipt and so loses the turn's whole save.
pub(crate) const MAX_MEMORY_UPDATE_CHANGES: usize = 106;
pub(crate) const MAX_DISCARDED_MEMORY_ITEMS: usize = 32;
pub(crate) const MAX_DISCARDED_MEMORY_TITLE_CHARS: usize = 160;

pub(crate) fn validate_discarded_memory_items(
    items: Option<&[DiscardedMemoryItem]>,
    skipped: bool,
) -> Result<(), DomainError> {
    if items.is_some_and(|items| {
        items.len() > MAX_DISCARDED_MEMORY_ITEMS
            || (!items.is_empty() && !skipped)
            || items.iter().any(|item| {
                item.title.trim().is_empty()
                    || item.title.chars().count() > MAX_DISCARDED_MEMORY_TITLE_CHARS
                    || item.title.chars().any(char::is_control)
            })
    }) {
        return Err(DomainError::Invalid("discarded Memory items are invalid"));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase")]
pub struct MemoryUpdateChange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub world_job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub world_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knowledge: Option<KnowledgeReference>,
    pub record_id: String,
    pub kind: String,
    pub operation: String,
    pub title: String,
    pub lesson: String,
    pub basis: String,
    pub future_use: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub outcomes: Vec<FiledOutcome>,
    /// A Source the user pasted into the Chat (`SourceClass::UserProvided`).
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub user_provided: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FiledOutcome {
    pub op_id: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub key: Option<String>,
}

impl Serialize for MemoryUpdateChange {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("recordId", &self.record_id)?;
        map.serialize_entry("kind", &self.kind)?;
        map.serialize_entry("operation", &self.operation)?;
        map.serialize_entry("title", &self.title)?;
        map.serialize_entry("lesson", &self.lesson)?;
        map.serialize_entry("basis", &self.basis)?;
        map.serialize_entry("futureUse", &self.future_use)?;
        if let Some(value) = &self.knowledge {
            map.serialize_entry("knowledge", value)?;
        }
        if let Some(value) = &self.world_job_id {
            map.serialize_entry("worldJobId", value)?;
        }
        if let Some(value) = &self.world_status {
            map.serialize_entry("worldStatus", value)?;
        }
        if self.kind == "principle" {
            map.serialize_entry("statement", &self.lesson)?;
        }
        if !self.outcomes.is_empty() {
            map.serialize_entry("outcomes", &self.outcomes)?;
        }
        if self.user_provided {
            map.serialize_entry("userProvided", &true)?;
        }
        map.end()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct MemoryUpdateResult {
    pub status: MemoryUpdateStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub skip_reason: Option<MemorySaveSkipReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub discarded_memory_items: Option<Vec<DiscardedMemoryItem>>,
    #[serde(deserialize_with = "required_option")]
    pub commit_id: Option<String>,
    pub changes: Vec<MemoryUpdateChange>,
    /// Kinds the answer asked the map to track that its commit could not add:
    /// the map gained a kind of that name first, or has no room left.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_kinds: Vec<MapKind>,
    /// How `loupist_setup` changed what this Loupist follows and researches.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub setup: Vec<SetupChange>,
}

/// The skipped receipt key for a Journal entry whose staged asset was absent.
pub(crate) const SKIPPED_JOURNAL_SAVE: &str = "journal_save";
pub(crate) const PRICE_READ_CHANGE_KIND: &str = "PriceRead";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct MapKind {
    pub name: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub label_ko: Option<String>,
}

/// One applied `loupist_setup` change. A market the user did not give is `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(
    tag = "change",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SetupChange {
    Followed {
        symbol: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(test, ts(optional))]
        market: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(test, ts(optional))]
        name: Option<String>,
    },
    Unfollowed {
        symbol: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(test, ts(optional))]
        market: Option<String>,
    },
    Focus {
        focus: String,
    },
    Tracks {
        kinds: Vec<MapKind>,
    },
}

impl MapKind {
    fn validate(&self) -> Result<(), DomainError> {
        require_bounded_text(&self.name, 64, "World kind is invalid")?;
        require_bounded_text(&self.label, 512, "World kind is invalid")?;
        if let Some(label) = &self.label_ko {
            require_bounded_text(label, 512, "World kind is invalid")?;
        }
        Ok(())
    }
}

impl SetupChange {
    fn validate(&self) -> Result<(), DomainError> {
        let invalid = "setup change is invalid";
        match self {
            Self::Followed {
                symbol,
                market,
                name,
            } => {
                require_bounded_text(symbol, 64, invalid)?;
                if let Some(market) = market {
                    require_bounded_text(market, 64, invalid)?;
                }
                if let Some(name) = name {
                    require_bounded_text(name, 256, invalid)?;
                }
            }
            Self::Unfollowed { symbol, market } => {
                require_bounded_text(symbol, 64, invalid)?;
                if let Some(market) = market {
                    require_bounded_text(market, 64, invalid)?;
                }
            }
            Self::Focus { focus } => require_bounded_text(focus, 1_120, invalid)?,
            Self::Tracks { kinds } => {
                if kinds.is_empty() || kinds.len() > 18 {
                    return Err(DomainError::Invalid(invalid));
                }
                for kind in kinds {
                    kind.validate()?;
                }
            }
        }
        Ok(())
    }
}

impl MemoryUpdateResult {
    pub fn validate(&self) -> Result<(), DomainError> {
        // A saved reply lists only what its own commit could not keep: a price
        // read for an asset no longer followed, a Bot memory change whose
        // entry an earlier reply's save resolved or forgot, or an item a
        // failed attempt refused, left out so the rest of the turn saved.
        validate_discarded_memory_items(
            self.discarded_memory_items.as_deref(),
            self.skip_reason.is_some()
                || self.discarded_memory_items.as_ref().is_some_and(|items| {
                    items.iter().all(|item| {
                        matches!(
                            item.kind,
                            DiscardedMemoryKind::PriceRead | DiscardedMemoryKind::BotMemory
                        ) || item.reason.is_some_and(|reason| {
                            reason.is_failure() || reason == MemorySaveSkipReason::PolicyChanged
                        })
                    })
                }),
        )?;
        // Price reads have their own staging path and do not use the Memory
        // proposal budget. Their receipts must not crowd out other changes.
        if self
            .changes
            .iter()
            .filter(|change| change.kind != PRICE_READ_CHANGE_KIND)
            .count()
            > MAX_MEMORY_UPDATE_CHANGES
        {
            return Err(DomainError::Invalid("memory update has too many changes"));
        }
        let mut ids = BTreeSet::new();
        for change in &self.changes {
            require_bounded_text(&change.record_id, 512, "memory change reference is invalid")?;
            if !matches!(
                change.kind.as_str(),
                "Source"
                    | "World"
                    | "Lens"
                    | "Journal"
                    | "Research"
                    | "principle"
                    | PRICE_READ_CHANGE_KIND
            ) || !matches!(
                change.operation.as_str(),
                "create" | "revise" | "rename" | "proposed"
            ) || !ids.insert(change.record_id.as_str())
            {
                return Err(DomainError::Invalid("memory update change is invalid"));
            }
            require_bounded_text(
                &change.title,
                if change.kind == "principle" {
                    1120
                } else if change.kind == "Journal" {
                    1000
                } else {
                    512
                },
                "memory update title is invalid",
            )?;
            require_bounded_text(&change.lesson, 2_048, "memory update lesson is invalid")?;
            require_bounded_text(&change.basis, 2_048, "memory update basis is invalid")?;
            require_bounded_text(
                &change.future_use,
                2_048,
                "memory update future use is invalid",
            )?;
        }
        let journal_skips = self
            .skipped_kinds
            .iter()
            .filter(|kind| kind.name == SKIPPED_JOURNAL_SAVE)
            .count();
        if journal_skips > 1 || self.skipped_kinds.len() - journal_skips > 18 {
            return Err(DomainError::Invalid("memory update skipped too many kinds"));
        }
        for kind in &self.skipped_kinds {
            kind.validate()?;
        }
        if self.setup.len() > 32 {
            return Err(DomainError::Invalid(
                "memory update has too many setup changes",
            ));
        }
        for change in &self.setup {
            change.validate()?;
        }
        let changed = !self.changes.is_empty() || !self.setup.is_empty();
        if self.skip_reason.is_some()
            && (self.status != MemoryUpdateStatus::NoChange || !self.skipped_kinds.is_empty())
        {
            return Err(DomainError::Invalid("skipped memory update is invalid"));
        }
        match self.status {
            MemoryUpdateStatus::Applied => {
                if self.commit_id.as_deref().is_none_or(str::is_empty) || !changed {
                    return Err(DomainError::Invalid("applied memory update is invalid"));
                }
            }
            MemoryUpdateStatus::NoChange => {
                if self.commit_id.is_some() || changed {
                    return Err(DomainError::Invalid("unchanged memory update is invalid"));
                }
            }
        }
        Ok(())
    }
}

/// Content-free measurements captured before the completed message is sealed.
/// These remain attached to that response after Chat reload or app restart.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ChatPerformance {
    pub setup_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub first_text_ms: Option<u64>,
    /// First text delta of the final stopping assistant message, from turn start.
    /// Absent when that message did not stream text.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub answer_text_ms: Option<u64>,
    pub generation_ms: u64,
    /// Elapsed time through preparation of the canonical completion snapshot.
    pub total_ms: u64,
    pub session_cache: ChatSessionCacheStatus,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub model_requests: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub cost_estimate: Option<ChatCostEstimate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ChatCostEstimate {
    pub microusd: u64,
    pub from_provider: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatSessionCacheStatus {
    #[default]
    Cold,
    Warm,
}

/// One attached file at most; images have their own, smaller vision limit.
pub const MAX_CHAT_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
/// The longest provider retry hint a busy answer counts down from.
pub const MAX_RETRY_AFTER_SECONDS: u32 = 120;
pub const MAX_CHAT_EVIDENCE_REFS: usize = 512;
pub const MAX_CHAT_EVIDENCE_EXCERPT_BYTES: usize = 8 * 1024;
// Reserve one retained excerpt and one delivered-sample excerpt per admitted
// reference. An acknowledged late passage must never lose its matching text.
pub const MAX_CHAT_EVIDENCE_TOTAL_EXCERPT_BYTES: usize =
    MAX_CHAT_EVIDENCE_REFS * 2 * MAX_CHAT_EVIDENCE_EXCERPT_BYTES;
const MAX_UPSTREAM_EVIDENCE_REFS: usize = 256;

/// A bounded, host-created excerpt of the retained tool result. When the agent
/// received a compacted sample, `model_delivery` records that distinct payload.
/// Neither snapshot verifies a claim or source. Works with Memory off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatEvidenceRef {
    pub id: String,
    pub title: String,
    pub kind: ChatEvidenceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub provider: Option<String>,
    pub tool_name: String,
    /// The read returned a user-provided Source (`SourceClass::UserProvided`):
    /// material the user pasted earlier, kept as given and never verified.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub user_provided: bool,
    /// For a `calculate` result: its operation, the stable id it is worded by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub calc_operation: Option<crate::calculations::Operation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub read_ref: Option<String>,
    pub retrieved_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub coverage: Option<String>,
    pub excerpt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub excerpt_match: Option<ChatEvidenceMatch>,
    pub excerpt_truncated: bool,
    pub content_sha256: String,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub dataset_ref: Option<crate::datasets::DatasetRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub model_delivery: Option<ChatEvidenceDelivery>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub upstream_evidence_ids: Vec<String>,
}

/// End-exclusive UTF-8 byte offsets into the retained excerpt, supplied only
/// after the host verifies a literal passage selected from its cached source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatEvidenceMatch {
    pub start: usize,
    pub end: usize,
}

impl ChatEvidenceMatch {
    pub(crate) fn is_valid_for(&self, excerpt: &str) -> bool {
        self.start < self.end && excerpt.get(self.start..self.end).is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatEvidenceDelivery {
    pub coverage: ChatEvidenceDeliveryCoverage,
    pub excerpt: String,
    pub excerpt_truncated: bool,
    pub content_sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatEvidenceDeliveryCoverage {
    BoundedSample,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatEvidenceKind {
    Original,
    Discovery,
    Derived,
    LocalFile,
    /// Text the user pasted into this Chat (`pasted_capture`).
    UserProvided,
    SavedContext,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ResearchSessionRef {
    pub handoff_id: String,
    pub chat_id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_refusals: Vec<ChatToolRefusal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<ChatFeedback>,
    pub id: String,
    pub role: ChatRole,
    pub status: ChatMessageStatus,
    pub content: String,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lens_receipts: Vec<super::LensReceipt>,
    pub memory_refs: Vec<MemoryRefSnapshot>,
    pub observed_exact_count: u64,
    pub refs_truncated: bool,
    pub refs_digest: String,
    #[serde(deserialize_with = "required_option")]
    pub memory_update: Option<MemoryUpdateResult>,
    #[serde(deserialize_with = "required_option")]
    pub memory_revision: Option<String>,
    #[serde(deserialize_with = "required_option")]
    pub execution_model: Option<ExecutionModelLock>,
    #[serde(deserialize_with = "required_option")]
    pub agent_harness: Option<crate::agent_harness::AgentHarnessSnapshot>,
    pub attachments: Vec<ChatAttachment>,
    pub artifact_refs: Vec<ChatArtifactRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence_refs: Vec<ChatEvidenceRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub schedule_receipts: Vec<crate::scheduled_tasks::types::ScheduleReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learning_question: Option<crate::scheduled_tasks::types::LearningQuestion>,
    /// The unfinished reply targeted by the typed Continue command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) continued_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_context: Option<crate::commands::types::ChatRetryContext>,
    /// Display snapshots of selections admitted for this user message.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub historical_selections: Vec<HistoricalSelection>,
    #[serde(default)]
    pub progress: Option<ChatProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub performance: Option<ChatPerformance>,
    /// Host diagnostics only; excluded from renderer DTOs and model history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_trace: Option<ChatToolTrace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_kind: Option<ChatFailureKind>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_composed: bool,
    /// Live user guidance, including legacy messages with no delivery receipt.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub steer: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steering: Option<ChatSteer>,
    #[serde(
        default,
        rename = "delivered_instructions",
        alias = "deliveredInstructions",
        skip_serializing_if = "Option::is_none"
    )]
    pub delivered_instructions: Option<Vec<crate::commands::types::ChatControlReceiptDto>>,
    #[serde(
        default,
        rename = "steering_offsets",
        alias = "steeringOffsets",
        skip_serializing_if = "Option::is_none"
    )]
    pub steering_offsets: Option<BTreeMap<String, u32>>,
    /// For a busy (`rate_limited`) answer: how long the provider asked to
    /// wait, read from its retry hints and bounded by Rust.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u32>,
    /// A scheduled result the host posted into the Loupist's home Thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<HomeDelivery>,
    /// The chosen model's name when its provider no longer offered it and
    /// Rust answered this turn on Auto instead (W17.5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced_model: Option<String>,
    /// A crossed red line the host announced in the home Thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert: Option<HomeAlert>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<HomeHandoff>,
    /// Legacy replies only carried a child chat ID.
    #[serde(
        default,
        alias = "research_session_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub research_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub research_sessions: Vec<ResearchSessionRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) handoff_note: Option<HandoffNote>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_action: Option<HandoffAction>,
    /// The request a scheduled run sent: its task's prompt, not words the
    /// user wrote at that time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled: Option<ScheduledTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vocabulary: Option<HomeVocabulary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<HomeLink>,
    /// Preset offers on this message. Empty when the reply made none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub offers: Vec<HomeOffer>,
    /// One question a scheduled run left for later.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<HomeAsk>,
    /// The as-of date the user set for this request (`YYYY-MM-DD`), kept on
    /// the request and on its answer (finance-point-in-time.md).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of: Option<String>,
    /// Number links Rust checked against their evidence when the answer
    /// finished (finance-show-the-math.md §7.2).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub number_checks: Vec<crate::domain::NumberCheck>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub checks_overflow: bool,
    /// What an as-of answer could not use, written when it finished.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of_report: Option<crate::domain::AsOfReport>,
    /// A deep research reply's frozen limit and how it ended. Absent on an
    /// ordinary reply, including every reply stored before this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deep: Option<ChatDeepResearch>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ChatSteer {
    pub client_id: String,
    pub run_id: String,
    pub answer_id: String,
    /// UTF-8 byte boundary in the settled answer text at this instruction.
    pub answer_byte_offset: u32,
    pub delivery_state: ChatSteerDeliveryState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatSteerDeliveryState {
    Delivered,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum HistoricalSelectionKind {
    BundledSkill,
    CustomSkill,
    Connector,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HistoricalSelection {
    pub kind: HistoricalSelectionKind,
    pub id: String,
    pub name: String,
}

/// How a deep research reply ended (docs/runtime/chat-turns.md#deep-research-time-budget).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DeepResearchOutcome {
    /// Completed before its time limit.
    Finished,
    /// Completed after the host's time-limit note.
    Limit,
    /// Stopped by the user, the hard stop at the limit plus grace, or a quit.
    Stopped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatDeepResearch {
    pub limit_ms: u64,
    pub outcome: DeepResearchOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub primary_report_ref: Option<ChatArtifactRef>,
}

/// A deep research turn while it runs: its limit, and whether the reply was
/// told it reached that limit. The reply's stored status settles the outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeepResearchTurn {
    pub limit_ms: u64,
    pub reached_limit: bool,
}

impl DeepResearchTurn {
    /// The one place a deep research reply's outcome is decided.
    pub fn settle(self, status: ChatMessageStatus) -> ChatDeepResearch {
        ChatDeepResearch {
            limit_ms: self.limit_ms,
            primary_report_ref: None,
            outcome: match status {
                ChatMessageStatus::Complete if self.reached_limit => DeepResearchOutcome::Limit,
                ChatMessageStatus::Complete => DeepResearchOutcome::Finished,
                ChatMessageStatus::Aborted => DeepResearchOutcome::Stopped,
                ChatMessageStatus::Error => DeepResearchOutcome::Failed,
            },
        }
    }
}

/// One crossed line on an asset page, posted once into the home Thread. Built
/// only from the page and its move: names, the user's claim and the observed
/// value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HomeAlert {
    pub asset_id: String,
    pub move_id: String,
    pub name: String,
    pub symbol: String,
    pub market: String,
    pub claim: String,
    /// The observed value as written, with its unit ("27%").
    pub value: String,
    /// When the user wrote the line.
    pub set_at_ms: i64,
    pub fact_date: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source_url: Option<String>,
    pub source_title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeVocabulary {
    pub change_id: String,
    pub producer: String,
    pub labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels_ko: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeLinkHop {
    pub name: String,
    pub relation: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reversed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeLink {
    pub connection_id: String,
    pub seed_name: String,
    pub far_name: String,
    pub path: Vec<HomeLinkHop>,
    pub node_ids: Vec<String>,
}

/// A preset the user can turn on with a tap. Nothing is scheduled until they do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeOffer {
    pub id: String,
    pub preset: crate::scheduled_tasks::types::WatchPreset,
    pub asset_id: String,
    pub asset_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub results_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub run_at_ms: Option<i64>,
    pub reason: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub resolved_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub dismissed: bool,
    /// The Home decision is durable. Retry its configuration write before retiring the request.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub dismissal_pending: bool,
}

impl HomeOffer {
    pub(crate) fn open(&self, now: i64) -> bool {
        !self.dismissed
            && self.task_id.is_none()
            && now < self.expires_at_ms
            && self.run_at_ms.is_none_or(|at| now < at)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeAskOption {
    pub label: String,
}

/// One question a scheduled run left. The run does not wait.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeAsk {
    pub id: String,
    pub question: String,
    pub options: Vec<HomeAskOption>,
    pub recommended: u8,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub resolved_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub choice: Option<u8>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub dismissed: bool,
}

impl HomeAsk {
    pub(crate) fn open(&self, now: i64) -> bool {
        self.choice.is_none() && !self.dismissed && now < self.expires_at_ms
    }
}

impl From<&crate::knowledge::ConnectionView> for HomeLink {
    fn from(view: &crate::knowledge::ConnectionView) -> Self {
        let mut node_ids = vec![view.seed_node_id.clone()];
        node_ids.extend(view.path.iter().map(|hop| hop.node_id.clone()));
        Self {
            connection_id: view.connection_id.clone(),
            seed_name: view.seed_name.clone(),
            far_name: view.far_name.clone(),
            path: view
                .path
                .iter()
                .map(|hop| HomeLinkHop {
                    name: hop.name.clone(),
                    relation: hop.relation.clone(),
                    reversed: hop.reversed,
                })
                .collect(),
            node_ids,
        }
    }
}

/// Bot's post for a research session it handed off, once that session finished,
/// failed or stopped. A session at work posts nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeHandoff {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub digest_unavailable: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub answer_unavailable: bool,
    pub handoff_id: String,
    pub chat_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub connection_id: Option<String>,
    pub status: crate::chat::handoff::HandoffStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub memory_save_skip: Option<MemorySaveSkipReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub discarded_memory_items: Option<Vec<DiscardedMemoryItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub stop_reason: Option<crate::chat::handoff::HandoffStopReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub learned: Option<crate::knowledge::LearnedDigest>,
}

/// The hand-off's bounded context, kept separately from the user's request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffNote {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub untrusted_id: Option<String>,
}

impl<'de> Deserialize<'de> for HandoffNote {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct StoredNote {
            title: String,
            question: Option<String>,
            brief: Option<String>,
            untrusted_id: Option<String>,
            // Older notes may still contain this retired display count.
            #[serde(rename = "omittedPins")]
            _legacy_count: Option<u32>,
        }
        let StoredNote {
            title,
            question,
            brief,
            untrusted_id,
            ..
        } = StoredNote::deserialize(deserializer)?;
        Ok(Self {
            title,
            question,
            brief,
            untrusted_id,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HandoffAction {
    Link {
        #[serde(rename = "connectionId")]
        connection_id: String,
    },
}

/// Which run of which scheduled task sent a request into its Chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ScheduledTurn {
    pub task_id: String,
    pub run_id: String,
    pub task_title: String,
    pub task_kind: crate::scheduled_tasks::types::TaskKind,
}

impl ScheduledTurn {
    fn validate(&self) -> Result<(), DomainError> {
        require_identifier(&self.task_id, "scheduled turn task id is invalid")?;
        require_identifier(&self.run_id, "scheduled turn run id is invalid")?;
        require_bounded_text(&self.task_title, 200, "scheduled turn title is invalid")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HomeResultEvidence {
    #[serde(rename = "figuresChecked")]
    pub figures_checked: u32,
    #[serde(rename = "figuresUnmatched")]
    pub figures_unmatched: u32,
    pub sources: u32,
}

/// Where a host-posted Thread message came from: one finished scheduled run.
/// The text is the run's first paragraph; the run's own Chat keeps the answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HomeDelivery {
    #[serde(
        default,
        skip_serializing_if = "std::ops::Not::not",
        rename = "firstRun"
    )]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub first_run: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub evidence: Option<HomeResultEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub failure_streak: Option<crate::scheduled_tasks::types::FailureStreak>,
    pub run_id: String,
    pub task_id: String,
    pub task_title: String,
    pub task_kind: crate::scheduled_tasks::types::TaskKind,
    /// None once the task was deleted.
    pub schedule: Option<crate::scheduled_tasks::types::Schedule>,
    pub run_thread_id: Option<String>,
    pub status: crate::scheduled_tasks::types::RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub memory_save_skip: Option<MemorySaveSkipReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub discarded_memory_items: Option<Vec<DiscardedMemoryItem>>,
    pub finished_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub skipped_saved_keys: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub learned: Option<crate::knowledge::LearnedDigest>,
    /// Set when a check was met. The same card is filled when its run ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub trigger: Option<HomeTrigger>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriggerDeliveryState {
    Running,
    Succeeded,
    Failed,
    NoExplanation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriggerDeliveryReason {
    DailyCap,
    CheckStopped,
    EmptyScope,
    BackgroundHeld,
    Busy,
    StartFailed,
    Unfinished,
    Quiet,
}

/// The reading a check posted, labelled as from the user's check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HomeTrigger {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub state: Option<TriggerDeliveryState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub reason_code: Option<TriggerDeliveryReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub has_explanation_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub scheduled_for_ms: Option<i64>,
    pub reading: String,
    pub as_of: String,
    pub sources: Vec<String>,
    pub checked_at_ms: i64,
    pub explained: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub reason: Option<String>,
    #[serde(default)]
    pub coalesced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatToolRefusal {
    pub connection_id: String,
    pub connection_name: String,
    pub tool_name: String,
    pub reason: ChatToolRefusalReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatToolRefusalReason {
    NeedsApproval,
    BlockedUnattended,
    SavedKeyPermission,
    Taint,
    /// The host refused a Memory write that looked like a credential or secret.
    SensitiveMemory,
    /// The user chose Not now on an approval card, or the wait ran out.
    Declined,
    /// A reason this build does not name (another version wrote it): shown as
    /// a refusal with no settings shortcut. Chat writes compare the stored JSON,
    /// so this value never replaces the stored reason.
    #[serde(other)]
    Other,
}

/// Stable allowlist: never store provider error bodies or internal error strings.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatFailureKind {
    EmptyReply,
    ProviderError,
    /// A short-term rate limit on a key or local account (X11: countdown and retry).
    RateLimited,
    /// The provider sign-in or key was rejected, revoked or expired (Reconnect).
    NeedsReconnect,
    /// A subscription plan reached its shared limit; never retried automatically.
    PlanLimit,
    /// The plan cannot be used in other apps.
    PlanNotEligible,
    /// A key account is out of credit.
    OutOfCredit,
    /// The chosen model is no longer offered; Rust pruned it and Auto answers the retry.
    ModelGone,
    /// The provider could not be reached (X11: offline).
    Offline,
    /// The provider reported a server error or overload.
    ProviderUnavailable,
    /// The conversation no longer fits the model's context window.
    ContextTooLong,
    ProviderTimeout,
    PiExited,
    ProtocolError,
    OutputLimit,
    MemoryCommitFailed,
    StoreFailed,
    CancelledByConflict,
    /// Also every kind this build no longer knows (for example a renamed one in
    /// an older stored message), so one old message never hides its Chat.
    #[default]
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ChatFeedback {
    pub rating: Option<ChatFeedbackRating>,
    pub correction: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChatFeedbackRating {
    Up,
    Down,
}

pub const MAX_TOOL_TRACE_ENTRIES: usize = 256;
pub const MAX_TOOL_TRACE_BYTES: usize = 64 * 1024;
pub const MAX_TOOL_TRACE_VALUE_BYTES: usize = 2048;

/// Portable per-turn diagnostics. `truncated` also covers omitted calls.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatToolTrace {
    pub entries: Vec<ChatToolTraceEntry>,
    pub truncated: bool,
    /// Host trust receipt, persisted in the existing message JSON. It remains
    /// meaningful when diagnostic entries are bounded or omitted.
    #[serde(default)]
    pub untrusted_text: bool,
}

impl ChatMessage {
    pub(crate) fn terminal_reply(
        id: String,
        status: ChatMessageStatus,
        content: String,
        created_at_ms: i64,
        as_of: Option<String>,
    ) -> Result<Self, DomainError> {
        Self::plain_message(
            id,
            ChatRole::Assistant,
            status,
            content,
            created_at_ms,
            as_of,
        )
    }

    #[cfg(test)]
    pub(crate) fn delivered_steer(
        id: String,
        content: String,
        created_at_ms: i64,
        steering: ChatSteer,
    ) -> Result<Self, DomainError> {
        let mut message = Self::plain_message(
            id,
            ChatRole::User,
            ChatMessageStatus::Complete,
            content,
            created_at_ms,
            None,
        )?;
        message.steer = true;
        message.steering = Some(steering);
        Ok(message)
    }

    pub(crate) fn plain_message(
        id: String,
        role: ChatRole,
        status: ChatMessageStatus,
        content: String,
        created_at_ms: i64,
        as_of: Option<String>,
    ) -> Result<Self, DomainError> {
        Ok(Self {
            id,
            role,
            status,
            content,
            created_at_ms,
            as_of,
            refs_digest: memory_refs_digest(&[])?,
            lens_receipts: Vec::new(),
            memory_refs: Vec::new(),
            observed_exact_count: 0,
            refs_truncated: false,
            memory_update: None,
            memory_revision: None,
            execution_model: None,
            agent_harness: None,
            attachments: Vec::new(),
            artifact_refs: Vec::new(),
            evidence_refs: Vec::new(),
            progress: None,
            tool_refusals: Vec::new(),
            feedback: None,
            retry_context: None,
            historical_selections: Vec::new(),
            continued_from: None,
            learning_question: None,
            schedule_receipts: Vec::new(),
            performance: None,
            tool_trace: None,
            failure_kind: None,
            host_composed: false,
            steer: false,
            steering: None,
            delivered_instructions: None,
            steering_offsets: None,
            retry_after_seconds: None,
            delivery: None,
            replaced_model: None,
            alert: None,
            handoff: None,
            research_session_id: None,
            research_sessions: Vec::new(),
            handoff_note: None,
            handoff_action: None,
            scheduled: None,
            vocabulary: None,
            link: None,
            offers: Vec::new(),
            ask: None,
            number_checks: Vec::new(),
            checks_overflow: false,
            as_of_report: None,
            deep: None,
        })
    }

    pub(crate) fn is_bot_post(&self) -> bool {
        self.delivery.is_some()
            || self.alert.is_some()
            || self.vocabulary.is_some()
            || self.handoff.is_some()
            || self.link.is_some()
            || (self.host_composed && self.execution_model.is_none())
            // The price setup answer was generated in its own session, then posted to Bot.
            || self.id.starts_with("price-setup-reply-")
    }

    pub(crate) fn has_untrusted_text(&self) -> bool {
        self.role == ChatRole::Assistant
            && (self.has_trigger_card()
                || self
                    .tool_trace
                    .as_ref()
                    .is_some_and(|trace| trace.untrusted_text))
    }

    pub(crate) fn has_trigger_card(&self) -> bool {
        self.delivery
            .as_ref()
            .is_some_and(|delivery| delivery.trigger.is_some())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ChatToolTraceEntry {
    pub call_id: Option<String>,
    pub name: String,
    pub component: Option<String>,
    pub args: Option<serde_json::Value>,
    pub start_offset_ms: u64,
    pub duration_ms: u64,
    pub outcome: ToolTraceOutcome,
    /// The broker's model-facing envelope, with bounded/redacted text.
    pub error: Option<serde_json::Value>,
    pub result_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub origin: Option<ToolTraceOrigin>,
    #[serde(
        default,
        rename = "parentStep",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(test, ts(optional))]
    pub parent_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub python: Option<PythonRunTrace>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ToolTraceOrigin {
    Python,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct PythonRunTrace {
    pub reads: u32,
    pub rounds: u32,
    #[cfg_attr(test, ts(skip))]
    pub replay: Option<crate::datasets::DatasetRef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ToolTraceOutcome {
    Ok,
    Error,
}

/// The run-log component of a thesis update the reply's commit could not save.
pub const THESIS_COMMIT_COMPONENT: &str = "asset-commit";

/// A thesis update the tool accepted but the reply's commit did not save,
/// because the page changed first. The receipt says it was not saved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct UnsavedThesis {
    pub asset_id: String,
    pub name: String,
    /// The refusal code (`thesis_after_undo`, `thesis_none`, `thesis_twice`, …).
    pub reason: String,
}

impl ChatToolTrace {
    /// Thesis updates this turn's commit recorded as not saved.
    pub fn unsaved_theses(&self) -> Vec<UnsavedThesis> {
        self.entries
            .iter()
            .filter(|entry| entry.component.as_deref() == Some(THESIS_COMMIT_COMPONENT))
            .filter_map(|entry| {
                let error = entry.error.as_ref()?;
                let text = |key: &str| error.get(key)?.as_str().map(str::to_owned);
                Some(UnsavedThesis {
                    asset_id: text("assetId")?,
                    name: text("name")?,
                    reason: text("reason").unwrap_or_default(),
                })
            })
            .collect()
    }

    /// Whether a network read in this turn failed before reaching its server
    /// (the network or that provider was unreachable).
    pub fn has_offline_read(&self) -> bool {
        self.entries.iter().any(|entry| {
            entry
                .error
                .as_ref()
                .and_then(|error| error.get("code"))
                .and_then(serde_json::Value::as_str)
                == Some("offline")
        })
    }

    pub fn push(&mut self, entry: ChatToolTraceEntry) {
        let thesis_note = actionable_thesis_note(&entry);
        // The cutoff still drops ordinary diagnostics. A thesis receipt is
        // written after those calls, so it may evict one instead of vanishing.
        if self.truncated && !thesis_note {
            return;
        }
        self.entries.push(entry);
        if !self.exceeds_bounds() {
            return;
        }
        if thesis_note {
            while self.exceeds_bounds() {
                let end = self.entries.len() - 1;
                let Some(index) = self.entries[..end]
                    .iter()
                    .position(|entry| !pinned_trace_evidence(entry))
                else {
                    self.entries.pop();
                    self.truncated = true;
                    return;
                };
                self.entries.remove(index);
            }
        } else {
            self.entries.pop();
        }
        self.truncated = true;
    }

    fn exceeds_bounds(&self) -> bool {
        self.entries.len() > MAX_TOOL_TRACE_ENTRIES
            || serde_json::to_vec(self).map_or(true, |json| json.len() > MAX_TOOL_TRACE_BYTES)
    }
}

/// A thesis update the commit recorded as not saved, with the asset and name
/// the receipt can show.
fn actionable_thesis_note(entry: &ChatToolTraceEntry) -> bool {
    if entry.component.as_deref() != Some(THESIS_COMMIT_COMPONENT) {
        return false;
    }
    let Some(error) = entry.error.as_ref() else {
        return false;
    };
    let text = |key: &str| {
        error
            .get(key)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|value| !value.is_empty())
    };
    text("assetId") && text("name")
}

/// Evidence already in the trace that overflow must not discard: an unsaved
/// thesis, an offline read, a host refusal, or an as-of cutoff mark.
fn pinned_trace_evidence(entry: &ChatToolTraceEntry) -> bool {
    if actionable_thesis_note(entry) {
        return true;
    }
    matches!(
        entry
            .error
            .as_ref()
            .and_then(|error| error.get("code"))
            .and_then(serde_json::Value::as_str),
        Some(
            "offline"
                | "protected_path"
                | "outside_workspace"
                | "untrusted_text_paused"
                | "as_of_unsupported"
                | "as_of_empty"
        )
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub id: String,
    pub filename: String,
    pub media_type: String,
    pub size_bytes: u64,
    pub content_sha256: String,
}

impl ChatAttachment {
    pub fn validate(&self) -> Result<(), DomainError> {
        require_identifier(&self.id, "chat attachment id is empty or unsafe")?;
        require_bounded_text(&self.filename, 255, "chat attachment filename is invalid")?;
        if self.filename.contains(['/', '\\', '\n', '\r'])
            || self.filename.chars().any(char::is_control)
        {
            return Err(DomainError::Invalid("chat attachment filename is invalid"));
        }
        require_bounded_text(
            &self.media_type,
            127,
            "chat attachment media type is invalid",
        )?;
        if !self
            .media_type
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'+' | b'-' | b'.'))
            || !self.media_type.contains('/')
        {
            return Err(DomainError::Invalid(
                "chat attachment media type is invalid",
            ));
        }
        if self.size_bytes == 0 || self.size_bytes > MAX_CHAT_ATTACHMENT_BYTES as u64 {
            return Err(DomainError::Invalid("chat attachment size is invalid"));
        }
        validate_sha256_digest(&self.content_sha256, "chat attachment digest is invalid")
    }
}

impl ChatMessage {
    pub fn validate(&self) -> Result<(), DomainError> {
        if let Some(delivery) = &self.delivery {
            validate_discarded_memory_items(
                delivery.discarded_memory_items.as_deref(),
                delivery.memory_save_skip.is_some(),
            )?;
        }
        if let Some(handoff) = &self.handoff {
            validate_discarded_memory_items(
                handoff.discarded_memory_items.as_deref(),
                handoff.memory_save_skip.is_some(),
            )?;
        }
        if let Some(id) = &self.research_session_id {
            require_identifier(id, "invalid research session id")?;
        }
        if (self.research_session_id.is_some() || !self.research_sessions.is_empty())
            && (self.role != ChatRole::Assistant || self.status != ChatMessageStatus::Complete)
        {
            return Err(DomainError::Invalid(
                "a research session link requires a completed reply",
            ));
        }
        let mut handoffs = BTreeSet::new();
        let mut chats = BTreeSet::new();
        for session in &self.research_sessions {
            require_identifier(&session.handoff_id, "invalid research handoff id")?;
            require_identifier(&session.chat_id, "invalid research session id")?;
            if session.title.trim().is_empty()
                || session.title.chars().count() > crate::chat::handoff::MAX_TITLE_CHARS
                || session.title.contains('\0')
                || !handoffs.insert(&session.handoff_id)
                || !chats.insert(&session.chat_id)
            {
                return Err(DomainError::Invalid("invalid research session link"));
            }
        }
        if self.historical_selections.len() > 128
            || (self.role != ChatRole::User && !self.historical_selections.is_empty())
            || self.historical_selections.iter().any(|s| {
                s.id.is_empty()
                    || s.id.len() > 256
                    || s.id.chars().any(char::is_control)
                    || s.name.trim().is_empty()
                    || s.name.len() > 512
                    || s.name.chars().any(char::is_control)
            })
        {
            return Err(DomainError::Invalid("invalid historical selections"));
        }
        if let Some(source) = &self.continued_from {
            require_identifier(source, "invalid continued reply id")?;
            if self.role != ChatRole::User || self.steer {
                return Err(DomainError::Invalid(
                    "only a user turn can continue a reply",
                ));
            }
        }
        if self.steer && self.role != ChatRole::User {
            return Err(DomainError::Invalid("only user messages can be steers"));
        }
        if let Some(steering) = &self.steering {
            if !self.steer
                || self.status != ChatMessageStatus::Complete
                || steering.client_id.is_empty()
                || steering.run_id.is_empty()
                || steering.answer_id.is_empty()
            {
                return Err(DomainError::Invalid("invalid steering delivery"));
            }
        }
        if self.retry_after_seconds.is_some_and(|seconds| {
            self.role != ChatRole::Assistant || !(1..=MAX_RETRY_AFTER_SECONDS).contains(&seconds)
        }) {
            return Err(DomainError::Invalid("retry hint is out of bounds"));
        }
        if self
            .as_of
            .as_deref()
            .is_some_and(|date| !crate::domain::valid_as_of(date))
            || (self.role != ChatRole::Assistant
                && (!self.number_checks.is_empty()
                    || self.checks_overflow
                    || self.as_of_report.is_some()))
        {
            return Err(DomainError::Invalid("invalid as-of date or answer checks"));
        }
        crate::domain::answer_checks::validate_number_checks(&self.number_checks)?;
        if let Some(report) = &self.as_of_report {
            crate::domain::answer_checks::validate_as_of_report(report)?;
        }
        if self.tool_refusals.len() > 64
            || (self.role == ChatRole::User && !self.tool_refusals.is_empty())
            || self.tool_refusals.iter().any(|r| {
                r.connection_id.is_empty()
                    || r.connection_id.len() > 256
                    || r.connection_name.len() > 512
                    || r.tool_name.len() > 256
            })
        {
            return Err(DomainError::Invalid("invalid custom tool refusals"));
        }
        if self.retry_context.as_ref().is_some_and(|context| {
            self.role != ChatRole::User
                || context.pins.len() > 8
                || serde_json::to_vec(context).map_or(true, |bytes| bytes.len() > 80 * 1024)
                || context.selected_artifact.as_ref().is_some_and(|artifact| {
                    artifact.revision == 0
                        || require_identifier(&artifact.artifact_id, "invalid retry artifact id")
                            .is_err()
                })
        }) {
            return Err(DomainError::Invalid("invalid admitted retry context"));
        }
        if self.learning_question.as_ref().is_some_and(|question| {
            !self.is_bot_post()
                || self.role != ChatRole::Assistant
                || self.id != question.handoff_id
                || self.content != question.request
                || question.validate().is_err()
        }) {
            return Err(DomainError::Invalid("invalid learning question post"));
        }
        if self.schedule_receipts.len() > crate::scheduled_tasks::types::MAX_TASKS_PER_LOUPIST
            || (self.role == ChatRole::User && !self.schedule_receipts.is_empty())
            || self
                .schedule_receipts
                .iter()
                .any(|receipt| receipt.validate().is_err())
        {
            return Err(DomainError::Invalid("invalid scheduled action receipts"));
        }
        if self.feedback.as_ref().is_some_and(|feedback| {
            self.role != ChatRole::Assistant
                || self.status != ChatMessageStatus::Complete
                || feedback.updated_at < 0
                || feedback.correction.as_ref().is_some_and(|text| {
                    text.is_empty() || text.trim() != text || text.chars().count() > 4000
                })
        }) {
            return Err(DomainError::Invalid("invalid assistant feedback"));
        }
        if self.tool_trace.as_ref().is_some_and(|trace| {
            self.role != ChatRole::Assistant
                || trace.entries.len() > MAX_TOOL_TRACE_ENTRIES
                || serde_json::to_vec(trace)
                    .map_or(true, |bytes| bytes.len() > MAX_TOOL_TRACE_BYTES)
                || trace.entries.iter().any(|entry| {
                    entry.name.len() > 256
                        || entry.call_id.as_ref().is_some_and(|id| id.len() > 256)
                        || entry.component.as_ref().is_some_and(|id| id.len() > 256)
                        || entry.args.as_ref().is_some_and(|args| {
                            serde_json::to_vec(args)
                                .map_or(true, |bytes| bytes.len() > MAX_TOOL_TRACE_VALUE_BYTES)
                        })
                        || entry.error.as_ref().is_some_and(|error| {
                            serde_json::to_vec(error)
                                .map_or(true, |bytes| bytes.len() > MAX_TOOL_TRACE_VALUE_BYTES)
                        })
                })
        }) {
            return Err(DomainError::Invalid("chat tool trace exceeds its bounds"));
        }
        if self.evidence_refs.len() > MAX_CHAT_EVIDENCE_REFS
            || self
                .evidence_refs
                .iter()
                .map(|item| {
                    item.excerpt.len()
                        + item
                            .model_delivery
                            .as_ref()
                            .map_or(0, |delivery| delivery.excerpt.len())
                })
                .sum::<usize>()
                > MAX_CHAT_EVIDENCE_TOTAL_EXCERPT_BYTES
            || (self.role == ChatRole::User && !self.evidence_refs.is_empty())
        {
            return Err(DomainError::Invalid("chat evidence exceeds its bounds"));
        }
        let mut evidence_ids = std::collections::BTreeSet::new();
        for evidence in &self.evidence_refs {
            if !evidence.id.starts_with("ev_")
                || evidence.id.len() != 35
                || !evidence.id[3..]
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit())
                || !evidence_ids.insert(&evidence.id)
                || evidence.title.len() > 512
                || evidence.excerpt.len() > MAX_CHAT_EVIDENCE_EXCERPT_BYTES
                || evidence
                    .excerpt_match
                    .as_ref()
                    .is_some_and(|matched| !matched.is_valid_for(&evidence.excerpt))
                || evidence.model_delivery.as_ref().is_some_and(|delivery| {
                    delivery.excerpt.len() > MAX_CHAT_EVIDENCE_EXCERPT_BYTES
                })
                || evidence.upstream_evidence_ids.len() > MAX_UPSTREAM_EVIDENCE_REFS
                || evidence.upstream_evidence_ids.iter().any(|id| {
                    !id.starts_with("ev_")
                        || id.len() != 35
                        || !id[3..].bytes().all(|byte| byte.is_ascii_hexdigit())
                })
                || evidence.read_ref.as_deref().is_some_and(|read_ref| {
                    evidence.kind != ChatEvidenceKind::SavedContext
                        || read_ref.trim().is_empty()
                        || read_ref.len() > 256
                        || read_ref.contains('\0')
                })
                || evidence.warnings.len() > 16
                || evidence.warnings.iter().any(|warning| warning.len() > 2048)
                || evidence.url.as_ref().is_some_and(|url| {
                    url.len() > 2048
                        || reqwest::Url::parse(url).map_or(true, |value| {
                            !matches!(value.scheme(), "https" | "http")
                                || !value.username().is_empty()
                                || value.password().is_some()
                        })
                })
            {
                return Err(DomainError::Invalid("chat evidence is invalid"));
            }
            validate_sha256_digest(&evidence.content_sha256, "chat evidence digest is invalid")?;
            if let Some(delivery) = &evidence.model_delivery {
                validate_sha256_digest(
                    &delivery.content_sha256,
                    "chat evidence delivery digest is invalid",
                )?;
            }
        }

        require_identifier(&self.id, "chat message id is empty or unsafe")?;
        if self.content.trim().is_empty()
            && self.attachments.is_empty()
            && !(self.host_composed && self.delivery.is_some())
        {
            return Err(DomainError::Invalid("chat message content is empty"));
        }
        if self.failure_kind.is_some()
            && (self.role != ChatRole::Assistant || self.status != ChatMessageStatus::Error)
        {
            return Err(DomainError::Invalid(
                "failure category requires a failed assistant message",
            ));
        }
        if self.host_composed
            && (self.role != ChatRole::Assistant || self.status != ChatMessageStatus::Complete)
        {
            return Err(DomainError::Invalid(
                "host composition requires a completed assistant message",
            ));
        }
        if self.created_at_ms < 0 {
            return Err(DomainError::Invalid("chat message timestamp is invalid"));
        }
        if self.memory_refs.len() > MAX_MEMORY_REFS {
            return Err(DomainError::Invalid(
                "chat message has too many memory references",
            ));
        }
        if self.lens_receipts.len() > 256
            || (!self.lens_receipts.is_empty() && self.role != ChatRole::Assistant)
        {
            return Err(DomainError::Invalid(
                "Lens receipts require a bounded assistant message",
            ));
        }
        for receipt in &self.lens_receipts {
            receipt.validate()?;
        }
        let mut record_ids = BTreeSet::new();
        for memory in &self.memory_refs {
            memory.validate()?;
            if memory.access != MemoryAccess::ExactRead {
                return Err(DomainError::Invalid(
                    "durable chat memory references must be exact reads",
                ));
            }
            if !record_ids.insert(memory.read_ref.as_str()) {
                return Err(DomainError::Invalid(
                    "chat message contains duplicate memory references",
                ));
            }
        }
        let retained_count = u64::try_from(self.memory_refs.len())
            .map_err(|_| DomainError::Invalid("chat memory reference count is invalid"))?;
        if self.observed_exact_count < retained_count
            || self.refs_truncated != (self.observed_exact_count > retained_count)
        {
            return Err(DomainError::Invalid(
                "chat memory reference summary is inconsistent",
            ));
        }
        validate_sha256_digest(&self.refs_digest, "chat memory reference digest is invalid")?;
        if !self.refs_truncated && self.refs_digest != memory_refs_digest(&self.memory_refs)? {
            return Err(DomainError::Invalid(
                "chat memory reference digest does not match retained references",
            ));
        }
        if let Some(update) = &self.memory_update {
            update.validate()?;
            if self.role != ChatRole::Assistant {
                return Err(DomainError::Invalid(
                    "only assistant chat messages may contain a memory update",
                ));
            }
        }
        if self.memory_revision.as_deref().is_some_and(|value| {
            value.is_empty() || value.len() > 256 || value.contains(['\0', '\n', '\r'])
        }) {
            return Err(DomainError::Invalid(
                "chat message memory revision is invalid",
            ));
        }
        if self
            .execution_model
            .as_ref()
            .is_some_and(|model| model.validate().is_err())
        {
            return Err(DomainError::Invalid("chat message model lock is invalid"));
        }
        if self
            .agent_harness
            .as_ref()
            .is_some_and(|harness| harness.validate().is_err())
        {
            return Err(DomainError::Invalid("chat message harness lock is invalid"));
        }
        if self.replaced_model.as_deref().is_some_and(|name| {
            name.trim().is_empty() || name.len() > 80 || name.chars().any(char::is_control)
        }) {
            return Err(DomainError::Invalid(
                "chat message replaced model name is invalid",
            ));
        }
        if self.execution_model.is_some() != self.agent_harness.is_some() {
            return Err(DomainError::Invalid(
                "chat message model and harness locks must be paired",
            ));
        }
        if self.role == ChatRole::User && self.execution_model.is_some() {
            return Err(DomainError::Invalid(
                "user chat message cannot have a model lock",
            ));
        }
        if let Some(turn) = &self.scheduled {
            if self.role != ChatRole::User || self.steer {
                return Err(DomainError::Invalid(
                    "only a scheduled run's request names its run",
                ));
            }
            turn.validate()?;
        }
        if matches!(
            self.status,
            ChatMessageStatus::Aborted | ChatMessageStatus::Error
        ) {
            if self.role != ChatRole::Assistant {
                return Err(DomainError::Invalid(
                    "only assistant chat messages may be terminal failures",
                ));
            }
            if self.memory_update.is_some()
                || (!self.artifact_refs.is_empty()
                    && (self.deep.is_none()
                        || self
                            .artifact_refs
                            .iter()
                            .any(|r| r.kind != crate::chat::artifacts::ChatArtifactKind::Markdown)))
            {
                return Err(DomainError::Invalid(
                    "terminally failed chat messages cannot publish durable outputs",
                ));
            }
        }
        if self.attachments.len() > 4 {
            return Err(DomainError::Invalid(
                "chat message contains too many attachments",
            ));
        }
        let mut attachment_ids = BTreeSet::new();
        for attachment in &self.attachments {
            attachment.validate()?;
            if !attachment_ids.insert(attachment.id.as_str()) {
                return Err(DomainError::Invalid(
                    "chat message contains duplicate attachments",
                ));
            }
        }
        if self.role != ChatRole::User && !self.attachments.is_empty() {
            return Err(DomainError::Invalid(
                "only user chat messages may contain attachments",
            ));
        }
        if self.artifact_refs.len() > MAX_CHAT_TURN_ARTIFACTS {
            return Err(DomainError::Invalid(
                "chat message contains too many artifact references",
            ));
        }
        let mut artifact_ids = BTreeSet::new();
        for artifact in &self.artifact_refs {
            artifact
                .validate()
                .map_err(|_| DomainError::Invalid("chat artifact reference is invalid"))?;
            if !artifact_ids.insert(artifact.artifact_id.as_str()) {
                return Err(DomainError::Invalid(
                    "chat message contains duplicate artifact references",
                ));
            }
        }
        if self.role == ChatRole::User && !self.artifact_refs.is_empty() {
            return Err(DomainError::Invalid(
                "user chat message cannot publish an artifact",
            ));
        }
        if let Some(progress) = &self.progress {
            if self.role != ChatRole::Assistant {
                return Err(DomainError::Invalid(
                    "only assistant chat messages may contain progress",
                ));
            }
            progress.validate(true)?;
        }
        if self.performance.is_some()
            && (self.role != ChatRole::Assistant || self.status != ChatMessageStatus::Complete)
        {
            return Err(DomainError::Invalid(
                "only completed assistant messages may contain performance",
            ));
        }
        Ok(())
    }
}

/// Removes the latest failed or stopped assistant reply and the user request
/// that produced it, and drops the derived Pi cache. The next send rebuilds
/// that request from SQLite. A valid failed reply cannot carry Memory or a
/// saved document; this checks again so a retry cannot hide one.
pub fn prepare_chat_retry(
    chat: &ChatSession,
    now_ms: i64,
) -> Result<(String, ChatSession), DomainError> {
    prepare_chat_retry_matching(chat, now_ms, None)
        .map(|(user, session)| (user.content.clone(), session))
}

/// The exact exchange the renderer selected before queueing the retry.
#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ChatRetryIntent {
    pub user_message_id: String,
    pub assistant_message_id: String,
}

pub(crate) fn prepare_chat_retry_matching<'a>(
    chat: &'a ChatSession,
    now_ms: i64,
    expected: Option<&ChatRetryIntent>,
) -> Result<(&'a ChatMessage, ChatSession), DomainError> {
    if now_ms < 0 {
        return Err(DomainError::Invalid("chat retry time is invalid"));
    }
    let assistant_index = chat
        .messages
        .iter()
        .rposition(|message| !message.steer && !message.is_bot_post())
        .ok_or(DomainError::Invalid(
            "only the latest failed or stopped reply can be tried again",
        ))?;
    let assistant = &chat.messages[assistant_index];
    if assistant.role != ChatRole::Assistant
        || !matches!(
            assistant.status,
            ChatMessageStatus::Error | ChatMessageStatus::Aborted
        )
    {
        return Err(DomainError::Invalid(
            "only the latest failed or stopped reply can be tried again",
        ));
    }
    if assistant.memory_update.is_some() || !assistant.artifact_refs.is_empty() {
        return Err(DomainError::Invalid(
            "a failed reply cannot be removed after it saved Memory or a document",
        ));
    }
    let request_index = chat.messages[..assistant_index]
        .iter()
        .rposition(|message| !message.steer && !message.is_bot_post())
        .ok_or(DomainError::Invalid(
            "only the latest failed or stopped reply can be tried again",
        ))?;
    let user = &chat.messages[request_index];
    if expected.is_some_and(|expected| {
        expected.user_message_id != user.id || expected.assistant_message_id != assistant.id
    }) {
        return Err(DomainError::Invalid(
            "only the latest failed or stopped reply can be tried again",
        ));
    }
    if user.handoff_note.is_some() || user.handoff_action.is_some() {
        return Err(DomainError::Invalid(
            "Ask again to start a new turn after a stopped hand-off",
        ));
    }
    // Sent again here it would run as the user's own turn; Run now runs the task.
    if user.scheduled.is_some() {
        return Err(DomainError::Invalid(
            "Run the scheduled task again with Run now",
        ));
    }
    if user.role != ChatRole::User
        || (user.content.trim().is_empty() && user.attachments.is_empty())
    {
        return Err(DomainError::Invalid(
            "only the latest failed or stopped reply can be tried again",
        ));
    }
    let mut session = chat.clone();
    session.messages.remove(assistant_index);
    session.messages.remove(request_index);
    session.pi_session_cache = None;
    session.updated_at_ms = now_ms.max(chat.updated_at_ms);
    session.validate()?;
    Ok((user, session))
}

/// Digest-bound derived Pi JSONL cache for one Chat thread.
/// SQLite remains the transcript authority; a mismatch forces cold rebuild.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PiSessionCache {
    pub entries_sha256: String,
    #[serde(deserialize_with = "required_option")]
    pub leaf_id: Option<String>,
    pub harness_digest: String,
    /// The stable app-owned Pi execution policy. This includes transport,
    /// CWD, extension, and session-format compatibility.
    pub runtime_policy_sha256: String,
    /// Hash of the static runtime/component surface. This makes capability
    /// routing, component descriptions, and tool mappings exact across a
    /// resumed Pi JSONL, independent of per-turn Memory flags.
    pub runtime_surface_sha256: String,
    /// Digest of the non-secret connector authority snapshot: every binding,
    /// global connector config revision, and active credential revision. Pi
    /// JSONL can retain tool results, so a connector authority change always
    /// forces a cold rebuild even when the component IDs remain unchanged.
    pub connector_authority_sha256: String,
    /// Authority carried by the cached JSONL. A fresh Pi launch reinstalls a
    /// runtime profile with these flags, so all Memory controls must match
    /// exactly before we restore its prior tool-result context. Any change
    /// rebuilds from the canonical SQLite transcript.
    pub memory_access_enabled: bool,
    pub memory_update_enabled: bool,
    /// The effective Pi/provider session ID for this derived JSONL cache.
    /// It rotates whenever the cache is rebuilt cold, so a reconstructed
    /// SQLite transcript is not sent under a stale provider cache identity.
    pub derived_session_id: String,
    /// Digest of the last full turn envelope, excluding live time.
    #[serde(default)]
    pub context_envelope_sha256: String,
    /// Compaction dropped earlier envelope text, so the next turn resends it.
    #[serde(default)]
    pub context_envelope_stale: bool,
    pub execution_model: ExecutionModelLock,
}

/// The non-secret execution inputs that must match before Pi JSONL tool
/// results can be resumed for another Chat turn.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PiSessionCacheScope<'a> {
    pub harness_digest: &'a str,
    pub runtime_policy_sha256: &'a str,
    pub runtime_surface_sha256: &'a str,
    pub connector_authority_sha256: &'a str,
    pub memory_access_enabled: bool,
    pub memory_update_enabled: bool,
    pub execution_model: &'a ExecutionModelLock,
}

impl PiSessionCache {
    pub fn validate(&self) -> Result<(), DomainError> {
        validate_sha256_digest(
            &self.entries_sha256,
            "chat Pi session cache digest is invalid",
        )?;
        if let Some(leaf_id) = &self.leaf_id {
            if leaf_id.is_empty() || leaf_id.len() > 512 || leaf_id.contains('\0') {
                return Err(DomainError::Invalid(
                    "chat Pi session cache leaf is invalid",
                ));
            }
        }
        validate_sha256_digest(
            &self.harness_digest,
            "chat Pi session cache harness digest is invalid",
        )?;
        validate_sha256_digest(
            &self.runtime_policy_sha256,
            "chat Pi session cache runtime policy digest is invalid",
        )?;
        validate_sha256_digest(
            &self.runtime_surface_sha256,
            "chat Pi session cache runtime surface digest is invalid",
        )?;
        validate_sha256_digest(
            &self.connector_authority_sha256,
            "chat Pi session cache connector authority digest is invalid",
        )?;
        if Uuid::parse_str(&self.derived_session_id)
            .ok()
            .map(|id| id.to_string())
            .as_deref()
            != Some(self.derived_session_id.as_str())
        {
            return Err(DomainError::Invalid(
                "chat Pi session cache derived session id is invalid",
            ));
        }
        if !self.context_envelope_sha256.is_empty() {
            validate_sha256_digest(
                &self.context_envelope_sha256,
                "chat Pi session cache context digest is invalid",
            )?;
        }
        if self.execution_model.validate().is_err() {
            return Err(DomainError::Invalid(
                "chat Pi session cache model lock is invalid",
            ));
        }
        Ok(())
    }

    pub(crate) fn matches(&self, scope: &PiSessionCacheScope<'_>) -> bool {
        self.harness_digest == scope.harness_digest
            && self.runtime_policy_sha256 == scope.runtime_policy_sha256
            && self.runtime_surface_sha256 == scope.runtime_surface_sha256
            && self.connector_authority_sha256 == scope.connector_authority_sha256
            && self.memory_access_enabled == scope.memory_access_enabled
            && self.memory_update_enabled == scope.memory_update_enabled
            && &self.execution_model == scope.execution_model
    }
}

pub const MAX_SET_ASIDE_MEMORY: usize = 64;

/// Edit forks (X18): another version of this chat's tail. Every version shares
/// the messages up to `after_message_id` (none: from the first message) and
/// differs from the user message after it. Versions stay inside the chat, so
/// their attachments and artifacts keep resolving under the same chat id.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatVersion {
    pub id: String,
    pub after_message_id: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub archived_at_ms: i64,
}

pub const MAX_CHAT_VERSIONS: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSession {
    pub id: String,
    pub loupist_id: String,
    /// Stable identity of the derived Pi execution session for this Chat.
    /// SQLite remains canonical; Pi's JSONL is a digest-bound derived cache.
    pub pi_session_id: String,
    #[serde(default, deserialize_with = "cache_or_cold")]
    pub pi_session_cache: Option<PiSessionCache>,
    pub title: String,
    /// The title came from a reply that did not finish (stopped, failed, or cut
    /// short by a crash): its request's first line, after leading bundled Skill
    /// mentions, or its first file. The next
    /// finished reply titles the session as it would an untitled one; a rename
    /// keeps the user's title.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub title_provisional: bool,
    pub memory_policy: MemoryPolicy,
    /// Principles and methods the user set aside for this chat ("Not this
    /// time"). The host leaves them out of this chat's context.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub set_aside_memory: Vec<String>,
    /// Edit forks (X18): versions of the tail the user is not looking at.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub versions: Vec<ChatVersion>,
    /// What the Bot keeps from this conversation; only the home Thread has any.
    #[serde(
        default,
        skip_serializing_if = "crate::chat::bot_memory::BotMemory::is_empty"
    )]
    pub bot_memory: crate::chat::bot_memory::BotMemory,
    /// Thread-local idempotency survives retries, history edits, and restart.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) control_receipts: BTreeMap<String, crate::chat::control::ChatControlRecord>,
    pub messages: Vec<ChatMessage>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// The Pi cache binds resumed tool results to the authority they ran under,
/// so it is decoded exactly (`deny_unknown_fields`). A cache this build cannot
/// read exactly is dropped and the Chat rebuilds cold; it never hides the Chat.
fn cache_or_cold<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PiSessionCache>, D::Error> {
    Ok(Option::<serde_json::Value>::deserialize(deserializer)?
        .and_then(|value| serde_json::from_value(value).ok()))
}

impl ChatSession {
    /// Whether a finished reply titles this session: it has no title yet, or
    /// only one a reply that did not finish gave it.
    pub(crate) fn takes_reply_title(&self) -> bool {
        self.title.is_empty() || self.title_provisional
    }

    /// Title the session from a finished reply when it takes one.
    pub(crate) fn apply_reply_title(&mut self, title: &str) -> bool {
        if !self.takes_reply_title() {
            return false;
        }
        title.clone_into(&mut self.title);
        self.title_provisional = false;
        true
    }

    /// An untitled session whose reply did not finish (stopped, failed, or cut
    /// short) takes the title that reply would have given it on completion:
    /// its request's first line, after leading bundled Skill mentions, or its
    /// first file's name. A `$` in a file name is kept. No model is asked.
    /// The next finished reply may still replace it.
    pub(crate) fn title_unfinished_reply(&mut self) -> Option<String> {
        if !self.title.is_empty() {
            return None;
        }
        let request = self.messages.iter().rfind(|message| {
            message.role == ChatRole::User && !message.steer && message.continued_from.is_none()
        })?;
        let filename = request
            .attachments
            .first()
            .map(|file| file.filename.as_str());
        let title = crate::commands::fallback_request_title(&request.content, filename);
        if title.is_empty() {
            return None;
        }
        self.title.clone_from(&title);
        self.title_provisional = true;
        Some(title)
    }

    pub(crate) fn opening_scheduled_turn(&self) -> Option<&ScheduledTurn> {
        if !self
            .id
            .starts_with(crate::scheduled_tasks::store::RUN_CHAT_PREFIX)
        {
            return None;
        }
        self.messages
            .iter()
            .find(|message| message.role == ChatRole::User)?
            .scheduled
            .as_ref()
    }

    pub fn validate(&self) -> Result<(), DomainError> {
        require_identifier(&self.id, "chat session id is empty or unsafe")?;
        require_identifier(&self.loupist_id, "chat loupist id is empty or unsafe")?;
        if Uuid::parse_str(&self.pi_session_id)
            .ok()
            .map(|value| value.to_string())
            .as_deref()
            != Some(self.pi_session_id.as_str())
        {
            return Err(DomainError::Invalid("chat Pi session id is invalid"));
        }
        if let Some(cache) = &self.pi_session_cache {
            cache.validate()?;
        }
        if self.versions.len() > MAX_CHAT_VERSIONS {
            return Err(DomainError::Invalid("too many chat versions"));
        }
        for version in &self.versions {
            require_identifier(&version.id, "chat version id is empty or unsafe")?;
            if let Some(after) = &version.after_message_id {
                require_identifier(after, "chat version anchor is empty or unsafe")?;
            }
            if version.messages.first().map(|message| &message.role) != Some(&ChatRole::User) {
                return Err(DomainError::Invalid(
                    "a chat version starts with a message the user sent",
                ));
            }
            validate_messages(&version.messages)?;
        }
        if !crate::chat::home::is_home(self)
            && self
                .messages
                .iter()
                .chain(self.versions.iter().flat_map(|v| &v.messages))
                .any(|m| m.research_session_id.is_some() || !m.research_sessions.is_empty())
        {
            return Err(DomainError::Invalid(
                "only Bot replies can link a research session",
            ));
        }
        if !self.bot_memory.is_empty() && !crate::chat::home::is_home(self) {
            return Err(DomainError::Invalid("only the Bot keeps Bot memory"));
        }
        self.bot_memory.validate().map_err(DomainError::Invalid)?;
        if self.set_aside_memory.len() > MAX_SET_ASIDE_MEMORY {
            return Err(DomainError::Invalid("too many set-aside memory records"));
        }
        for record_id in &self.set_aside_memory {
            require_identifier(record_id, "set-aside memory record id is empty or unsafe")?;
        }
        // An empty title represents an untitled chat; rename validation lives in commands.
        if self.created_at_ms < 0 || self.updated_at_ms < self.created_at_ms {
            return Err(DomainError::Invalid("chat timestamps are invalid"));
        }

        validate_messages(&self.messages)
    }
}

fn validate_messages(messages: &[ChatMessage]) -> Result<(), DomainError> {
    let mut ids = BTreeSet::new();
    for message in messages {
        message.validate()?;
        if !ids.insert(message.id.as_str()) {
            return Err(DomainError::Invalid("duplicate chat message id"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::catalog::ExecutionModelLock;
    use std::collections::BTreeMap;

    const DIGEST_A: &str = concat!(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );

    /// A receipt stored before save failures named a cause, or an item a reason,
    /// still reads as written and stays valid; a saved receipt still may not list
    /// a non-price item it did not keep without saying why.
    #[test]
    fn a_receipt_stored_before_save_causes_still_reads() {
        let stored = r#"{"status":"no_change","skipReason":"failed","discardedMemoryItems":[{"kind":"source","title":"Annual report"}],"commitId":null,"changes":[]}"#;
        let receipt: MemoryUpdateResult = serde_json::from_str(stored).unwrap();
        assert_eq!(receipt.skip_reason, Some(MemorySaveSkipReason::Failed));
        let items = receipt.discarded_memory_items.as_deref().unwrap();
        assert_eq!(items[0].reason, None);
        receipt.validate().unwrap();
        assert_eq!(
            serde_json::to_value(&receipt).unwrap(),
            serde_json::from_str::<serde_json::Value>(stored).unwrap()
        );

        let saved = MemoryUpdateResult {
            status: MemoryUpdateStatus::NoChange,
            skip_reason: None,
            ..receipt.clone()
        };
        assert!(saved.validate().is_err());
        let partly = MemoryUpdateResult {
            discarded_memory_items: Some(vec![DiscardedMemoryItem {
                reason: Some(MemorySaveSkipReason::Invalid),
                ..items[0].clone()
            }]),
            ..saved
        };
        partly.validate().unwrap();
    }

    #[test]
    fn an_unfinished_reply_titles_only_an_untitled_session_and_a_finished_one_replaces_it() {
        use crate::test_fixtures::{chat_message, chat_session};
        let mut chat = chat_session("chat-title", "loupist-title");
        chat.title.clear();
        let mut steer = chat_message("steer", ChatRole::User, "Also check margins");
        steer.steer = true;
        chat.messages = vec![
            chat_message(
                "request",
                ChatRole::User,
                "Compare the two filings line by line",
            ),
            steer,
        ];
        assert_eq!(
            chat.title_unfinished_reply().as_deref(),
            Some("Compare the two filings line by line")
        );
        assert!(chat.title_provisional);
        // A titled session keeps its title, provisional or not.
        assert_eq!(chat.title_unfinished_reply(), None);
        assert!(chat.apply_reply_title("Segment margins"));
        assert_eq!(
            (chat.title.as_str(), chat.title_provisional),
            ("Segment margins", false)
        );
        assert!(!chat.apply_reply_title("A later request"));

        // A rename to a Skill mention is the user's title. The opening request
        // does not replace it, on this path or the next finished reply.
        let mut renamed = chat_session("chat-renamed", "loupist-title");
        renamed.title = "$world".into();
        renamed.messages = vec![chat_message("request", ChatRole::User, "Compare margins")];
        assert_eq!(renamed.title_unfinished_reply(), None);
        assert!(!renamed.apply_reply_title("Compare margins"));
        assert_eq!(renamed.title, "$world");

        // A request with only a file takes its name.
        let mut file_only = chat_session("chat-file", "loupist-title");
        file_only.title.clear();
        let mut request = chat_message("request", ChatRole::User, "");
        request.attachments.push(ChatAttachment {
            id: "attachment".into(),
            filename: "annual-report.pdf".into(),
            media_type: "application/pdf".into(),
            size_bytes: 4,
            content_sha256: "a".repeat(64),
        });
        file_only.messages = vec![request];
        assert_eq!(
            file_only.title_unfinished_reply().as_deref(),
            Some("annual-report.pdf")
        );

        // A `$skill` mention in a file name is the name. Message text still skips it,
        // including a host-only Skill, a supplementary-plane letter, and U+0085.
        let mut mentioned_file = chat_session("chat-file-mention", "loupist-title");
        mentioned_file.title.clear();
        let mut mentioned = chat_message("request", ChatRole::User, "");
        mentioned.attachments.push(ChatAttachment {
            id: "attachment".into(),
            filename: "$world outlook.pdf".into(),
            media_type: "application/pdf".into(),
            size_bytes: 4,
            content_sha256: "a".repeat(64),
        });
        mentioned_file.messages = vec![mentioned];
        assert_eq!(
            mentioned_file.title_unfinished_reply().as_deref(),
            Some("$world outlook.pdf")
        );
        for (content, title) in [
            ("$triggers\n삼성전자 분석해줘", "삼성전자 분석해줘"),
            ("$learning $world\nOpen the book", "Open the book"),
            ("$world𠮷田", "$world𠮷田"),
            ("$world\u{0085}\n질문", "질문"),
        ] {
            let mut session = chat_session("chat-unicode", "loupist-title");
            session.title.clear();
            session.messages = vec![chat_message("request", ChatRole::User, content)];
            assert_eq!(session.title_unfinished_reply().as_deref(), Some(title));
        }

        // Bot and named sessions keep theirs.
        for title in [crate::chat::home::HOME_TITLE, "Test chat"] {
            let mut named = chat_session("chat-named", "loupist-title");
            named.title = title.into();
            named.messages = vec![chat_message("request", ChatRole::User, "Question")];
            assert_eq!(named.title_unfinished_reply(), None);
            assert!(!named.apply_reply_title("Question"));
            assert_eq!(named.title, title);
        }
    }

    #[test]
    fn edit_forks_validate_messages_and_reject_duplicate_ids_within_each_tail() {
        let mut chat = crate::test_fixtures::chat_session("chat-fork", "loupist-fork");
        let user = crate::test_fixtures::chat_message("user-fork", ChatRole::User, "Question");
        let assistant =
            crate::test_fixtures::chat_message("assistant-fork", ChatRole::Assistant, "Answer");
        chat.messages = vec![user.clone(), assistant.clone()];
        chat.versions.push(ChatVersion {
            id: "version-fork".into(),
            after_message_id: None,
            messages: vec![user, assistant],
            archived_at_ms: 3,
        });
        // Message IDs may be shared by separate histories, but each tail
        // must be independently valid when the user switches back to it.
        chat.validate().unwrap();
        let mut invalid = chat.clone();
        invalid.versions[0].messages[1].id.clear();
        assert!(invalid.validate().is_err());
        let mut duplicate = chat.clone();
        duplicate.versions[0].messages[1].id = "user-fork".into();
        assert!(matches!(
            duplicate.validate(),
            Err(DomainError::Invalid("duplicate chat message id"))
        ));
        let mut malformed = chat;
        malformed.versions[0].messages[1].created_at_ms = -1;
        assert!(malformed.validate().is_err());
    }
    const DIGEST_B: &str = concat!(
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    );
    const DIGEST_C: &str = concat!(
        "cccccccccccccccccccccccccccccccc",
        "cccccccccccccccccccccccccccccccc"
    );
    const DIGEST_D: &str = concat!(
        "dddddddddddddddddddddddddddddddd",
        "dddddddddddddddddddddddddddddddd"
    );
    const DIGEST_E: &str = concat!(
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    );
    const DIGEST_F: &str = concat!(
        "ffffffffffffffffffffffffffffffff",
        "ffffffffffffffffffffffffffffffff"
    );

    #[test]
    fn evidence_limits_preserve_all_full_references_and_reject_excess() {
        let evidence_refs = (0..MAX_CHAT_EVIDENCE_REFS)
            .map(|index| ChatEvidenceRef {
                id: format!("ev_{index:032x}"),
                title: "Pinned result".into(),
                kind: ChatEvidenceKind::Original,
                url: None,
                provider: None,
                tool_name: "web_fetch".into(),
                user_provided: false,
                calc_operation: None,
                read_ref: None,
                retrieved_at: "2026-10-11T00:00:00Z".into(),
                published_at: None,
                as_of: None,
                coverage: None,
                excerpt: "x".repeat(MAX_CHAT_EVIDENCE_EXCERPT_BYTES),
                excerpt_match: None,
                excerpt_truncated: false,
                content_sha256: DIGEST_A.into(),
                warnings: vec![],
                dataset_ref: None,
                model_delivery: Some(ChatEvidenceDelivery {
                    coverage: ChatEvidenceDeliveryCoverage::BoundedSample,
                    excerpt: "y".repeat(MAX_CHAT_EVIDENCE_EXCERPT_BYTES),
                    excerpt_truncated: false,
                    content_sha256: DIGEST_B.into(),
                }),
                upstream_evidence_ids: vec![],
            })
            .collect();
        let mut message = ChatMessage {
            evidence_refs,
            ..crate::test_fixtures::chat_message(
                "assistant-evidence-limit",
                ChatRole::Assistant,
                "Sourced answer",
            )
        };
        message.validate().unwrap();
        let reloaded: ChatMessage =
            serde_json::from_value(serde_json::to_value(&message).unwrap()).unwrap();
        reloaded.validate().unwrap();
        assert_eq!(reloaded.evidence_refs, message.evidence_refs);
        let mut extra = message.evidence_refs[0].clone();
        extra.id = format!("ev_{:032x}", MAX_CHAT_EVIDENCE_REFS);
        message.evidence_refs.push(extra);
        assert!(message.validate().is_err());
        message.evidence_refs.pop();
        message.evidence_refs[0].excerpt.push('!');
        assert!(message.validate().is_err());
        // Per-excerpt bounds still reject oversize text below the aggregate cap.
        message.evidence_refs[1].excerpt.clear();
        assert!(message.validate().is_err());
        message.evidence_refs[0].excerpt.pop();
        message.evidence_refs[0]
            .model_delivery
            .as_mut()
            .unwrap()
            .excerpt
            .push('!');
        assert!(message.validate().is_err());
    }

    #[test]
    fn evidence_match_requires_nonempty_utf8_byte_boundaries_inside_excerpt() {
        let excerpt = "앞🙂영업이익: 12.166조 원";
        let start = "앞🙂".len();
        let end = start + "영업이익:".len();
        let matched = ChatEvidenceMatch { start, end };
        assert!(matched.is_valid_for(excerpt));
        assert_eq!(&excerpt[matched.start..matched.end], "영업이익:");
        for invalid in [
            ChatEvidenceMatch { start: 0, end: 0 },
            ChatEvidenceMatch {
                start: end,
                end: start,
            },
            ChatEvidenceMatch { start: 1, end },
            ChatEvidenceMatch {
                start,
                end: end - 2,
            },
            ChatEvidenceMatch {
                start,
                end: excerpt.len() + 1,
            },
            ChatEvidenceMatch {
                start: usize::MAX,
                end: usize::MAX,
            },
        ] {
            assert!(!invalid.is_valid_for(excerpt));
        }
    }

    fn model_lock() -> ExecutionModelLock {
        ExecutionModelLock {
            profile_id: "openai-codex/gpt-5.6-luna".into(),
            name: "GPT 5.6 Luna".into(),
            provider: "openai-codex".into(),
            model: "gpt-5.6-luna".into(),
            thinking_level: "max".into(),
            run_options: BTreeMap::new(),
        }
    }

    fn cache_scope<'a>(execution_model: &'a ExecutionModelLock) -> PiSessionCacheScope<'a> {
        PiSessionCacheScope {
            harness_digest: DIGEST_B,
            runtime_policy_sha256: DIGEST_C,
            runtime_surface_sha256: DIGEST_D,
            connector_authority_sha256: DIGEST_F,
            memory_access_enabled: false,
            memory_update_enabled: false,
            execution_model,
        }
    }

    fn cache(model: &ExecutionModelLock, access: bool, update: bool) -> PiSessionCache {
        PiSessionCache {
            entries_sha256: DIGEST_A.into(),
            leaf_id: Some("leaf-1".into()),
            harness_digest: DIGEST_B.into(),
            runtime_policy_sha256: DIGEST_C.into(),
            runtime_surface_sha256: DIGEST_D.into(),
            connector_authority_sha256: DIGEST_F.into(),
            memory_access_enabled: access,
            memory_update_enabled: update,
            derived_session_id: "123e4567-e89b-42d3-a456-426614174000".into(),
            context_envelope_sha256: String::new(),
            context_envelope_stale: false,
            execution_model: model.clone(),
        }
    }

    #[test]
    fn session_cache_matches_only_the_sealed_surface_authority_and_model() {
        let model = model_lock();
        let scope = cache_scope(&model);
        let cache = cache(&model, false, false);
        cache.validate().unwrap();
        assert!(cache.matches(&scope));
        let mut other = model_lock();
        other.thinking_level = "high".into();
        for changed in [
            PiSessionCacheScope {
                harness_digest: DIGEST_E,
                ..scope
            },
            PiSessionCacheScope {
                runtime_policy_sha256: DIGEST_E,
                ..scope
            },
            PiSessionCacheScope {
                runtime_surface_sha256: DIGEST_E,
                ..scope
            },
            PiSessionCacheScope {
                connector_authority_sha256: DIGEST_E,
                ..scope
            },
            PiSessionCacheScope {
                execution_model: &other,
                ..scope
            },
        ] {
            assert!(!cache.matches(&changed));
        }
        let mut invalid = cache.clone();
        invalid.connector_authority_sha256.clear();
        assert!(invalid.validate().is_err());
        assert!(!invalid.matches(&scope));

        let profiles = [(false, false), (false, true), (true, false), (true, true)];
        for cached in profiles {
            let cache = self::cache(&model, cached.0, cached.1);
            for current in profiles {
                let scope = PiSessionCacheScope {
                    memory_access_enabled: current.0,
                    memory_update_enabled: current.1,
                    ..scope
                };
                assert_eq!(cache.matches(&scope), cached == current);
            }
        }

        // A stored cache missing an authority field is never decoded.
        let encoded = serde_json::to_value(&cache).unwrap();
        for field in [
            "runtimePolicySha256",
            "connectorAuthoritySha256",
            "memoryAccessEnabled",
            "memoryUpdateEnabled",
        ] {
            let mut missing = encoded.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<PiSessionCache>(missing).is_err(),
                "{field}"
            );
        }
    }

    fn retry_message(
        id: &str,
        role: ChatRole,
        status: ChatMessageStatus,
        content: &str,
    ) -> ChatMessage {
        ChatMessage {
            status,
            created_at_ms: 2,
            ..crate::test_fixtures::chat_message(id, role, content)
        }
    }

    #[test]
    fn retry_drops_only_a_failed_reply_and_clears_the_pi_cache() {
        let user = retry_message(
            "user-retry",
            ChatRole::User,
            ChatMessageStatus::Complete,
            "Compare margins",
        );
        let failed = retry_message(
            "assistant-retry",
            ChatRole::Assistant,
            ChatMessageStatus::Error,
            "The reply stopped.",
        );
        let chat = ChatSession {
            set_aside_memory: Vec::new(),
            messages: vec![user, failed],
            updated_at_ms: 3,
            ..crate::test_fixtures::chat_session("chat-retry", "loupist-retry")
        };
        chat.validate().unwrap();
        let (prompt, next) = prepare_chat_retry(&chat, 4).unwrap();
        assert_eq!(prompt, "Compare margins");
        assert!(next.messages.is_empty());
        assert!(next.pi_session_cache.is_none());
        assert_eq!(next.updated_at_ms, 4);
        let mut completed = chat.clone();
        completed.messages[1].status = ChatMessageStatus::Complete;
        assert!(prepare_chat_retry(&completed, 4).is_err());
        let mut saved = chat;
        saved.messages[1].memory_update = Some(MemoryUpdateResult {
            discarded_memory_items: None,
            skip_reason: None,
            status: MemoryUpdateStatus::NoChange,
            commit_id: None,
            changes: vec![],
            skipped_kinds: Vec::new(),
            setup: Vec::new(),
        });
        assert!(prepare_chat_retry(&saved, 4).is_err());
    }

    #[test]
    fn retry_resends_the_question_and_keeps_accepted_steers() {
        for status in [ChatMessageStatus::Error, ChatMessageStatus::Aborted] {
            let question = retry_message(
                "question",
                ChatRole::User,
                ChatMessageStatus::Complete,
                "Compare margins",
            );
            let steer = ChatMessage {
                steer: true,
                ..retry_message(
                    "steer",
                    ChatRole::User,
                    ChatMessageStatus::Complete,
                    "Use annual filings",
                )
            };
            let failed = retry_message("failed", ChatRole::Assistant, status, "Stopped.");
            let chat = ChatSession {
                messages: vec![question, steer.clone(), failed],
                ..crate::test_fixtures::chat_session("chat-retry", "loupist-retry")
            };
            let (prompt, next) = prepare_chat_retry(&chat, 4).unwrap();
            assert_eq!(prompt, "Compare margins");
            assert_eq!(next.messages, [steer]);
            assert_eq!(chat.messages.len(), 3);
        }
    }

    #[test]
    fn a_scheduled_runs_request_is_run_again_by_its_task_not_resent() {
        for status in [ChatMessageStatus::Error, ChatMessageStatus::Aborted] {
            let request = ChatMessage {
                scheduled: Some(ScheduledTurn {
                    task_id: "scheduled-task".into(),
                    run_id: "scheduled-run".into(),
                    task_title: "Daily chip check".into(),
                    task_kind: crate::scheduled_tasks::types::TaskKind::Custom,
                }),
                ..retry_message(
                    "request",
                    ChatRole::User,
                    ChatMessageStatus::Complete,
                    "Check the chip makers.",
                )
            };
            let failed = retry_message("failed", ChatRole::Assistant, status, "Stopped.");
            let chat = ChatSession {
                messages: vec![request, failed],
                ..crate::test_fixtures::chat_session("scheduled-chat-a", "loupist-retry")
            };
            chat.validate().unwrap();
            assert_eq!(
                prepare_chat_retry(&chat, 4).unwrap_err(),
                DomainError::Invalid("Run the scheduled task again with Run now")
            );
        }
    }
}
