//! Durable graph outbox. Job inputs live in SQLite, not in process memory.
//!
//! An inference attempt is not an exactly-once key, so a retry may be charged.
//! A Source extraction whose paid attempt published nothing runs once more;
//! after a second such attempt, or a mutation, the job becomes
//! `reconcile_required` and is not dispatched again.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::blob::BlobStore;
use super::canonical::digest_json;
use super::error::{KnowledgeError, KnowledgeResult};
use super::model::{
    mint_id, validate_knowledge_id, validate_loupist_id, validate_text, validate_time,
    PassageRange, TimePoint,
};
use super::source::{load_revision_span, SpanMaterial};
use super::world_episodes::ReferenceBasis;
use super::world_identity_log::{IdentityDecision, MergeOrigin, Resolved};
use super::world_store::{self, Tier};
use super::KnowledgeStore;
use crate::util::sha256;

mod call_transfer;
mod source_allowance;
use call_transfer::PendingCall;
pub(super) use call_transfer::{account_model_call, refund_accounted_model_call};
mod map_jobs;
pub(in crate::knowledge) use map_jobs::{
    active_phase_inputs, claim_empty_successor, claim_lane_head, claim_speculative_maps,
    finish_map, predecessor, settle_superseded_map,
};

mod chunking;
pub(crate) use chunking::Split;
use chunking::{
    chunk_episode, split_chunk, Chunk, CHUNKER_PARAGRAPHS, CHUNKER_SPLITS, CURRENT_CHUNKER,
};
mod worker_output;
use worker_output::project_artifact;
#[cfg(test)]
use worker_output::project_worker_artifact;

pub const JOB_QUEUED: &str = "queued";
pub const JOB_RUNNING: &str = "running";
pub const JOB_COMPLETED: &str = "completed";
pub const JOB_CANCELLED: &str = "cancelled_before_start";

/// Absolute budget for a local extraction or index operation and its attempt lease.
/// Provider callbacks stay on `extraction.timeout_ms`; see [`attempt_budget_ms`].
pub const LOCAL_OPERATION_BUDGET_MS: u64 = 600_000;
/// Per-request World model limit. A high-thinking extraction of a full episode
/// can take minutes; the shared provider path accepts up to five.
pub const DEFAULT_TIMEOUT_MS: u64 = 240_000;
/// A dense filing can need multiple model stages and local batches per chunk.
pub const DEFAULT_LLM_CALLS: u32 = 512;
const DEFAULT_EMBEDDING_BATCHES: u32 = 4_096;
const PREVIOUS_LLM_CALLS: u32 = 32;
const PREVIOUS_EMBEDDING_BATCHES: u32 = 64;
/// The default before 32, in rows saved before Loupists recorded their World
/// model choice.
const LEGACY_DEFAULT_LLM_CALLS: u64 = 16;
pub const MAX_TIMEOUT_MS: u64 = 300_000;
/// Sequential model waves in one episode (entities, entity resolution with
/// relations, relation resolution with attributes, summaries) plus one spare.
const EXTRACTION_WAVES: u64 = 5;
/// Typical calls needed to start one episode. Denser episodes may spend more.
const MIN_EPISODE_CALLS: u32 = 6;
/// Extra runs for a Source whose attempt the host cut short: the app quit,
/// crashed, lost power or the Mac slept mid-call.
const HOST_INTERRUPTION_RETRIES: u8 = 2;
/// Attempts that sent no paid call before the job ends without quarantine.
const UNSENT_RETRIES: u8 = 3;
const MAX_WORLD_SOURCE_TEXT_BYTES: usize = 4_000_000;

/// One attempt's wall-clock allowance: every model wave at its full limit, and
/// never less than the local operation budget.
pub fn attempt_budget_ms(timeout_ms: u64) -> u64 {
    LOCAL_OPERATION_BUDGET_MS.max(
        timeout_ms
            .saturating_add(15_000)
            .saturating_mul(EXTRACTION_WAVES),
    )
}
pub const JOB_FAILED_BEFORE: &str = "failed_before_mutation";
/// The model reply could not be read. The World is unchanged and is not quarantined.
pub const JOB_FAILED_EXTRACTION: &str = "failed_extraction";
pub const JOB_RECONCILE: &str = "reconcile_required";
pub const JOB_RECONCILED: &str = "reconciled_without_retry";
pub const JOB_PAUSED: &str = "paused_budget";
/// Final: the Source is price data, which World building does not read
/// ([`super::price_data`]). No model call ran for it under this status and none will.
pub const JOB_PRICE_DATA: &str = "price_data";

const EPISODE_SPAN: &str = "source_span";
const EPISODE_SEALED: &str = "sealed_snapshot";
const EPISODE_RECOVERY: &str = "world_recovery";
/// A running row that holds one background call for a schema or method review.
/// It is not a World job: selection, recovery and the job list skip it.
pub(crate) const EPISODE_ALLOWANCE: &str = "allowance_reservation";
const ALLOWANCE_WORLD: &str = "rec_allowance_reservation";
const ALLOWANCE_REVISION: &str = "rev_allowance_reservation";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtractionBudget {
    pub model_profile: String,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
    pub embedding_profile: String,
    pub max_llm_calls: u32,
    pub max_embedding_calls: u32,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StoredSourceBinding {
    pub source_id: String,
    pub capture_id: String,
    pub representation_id: String,
    pub span_id: String,
    pub payload_digest: String,
    pub binding_role: String,
    pub attribution: String,
    #[serde(default)]
    pub source_record_id: String,
    #[serde(default)]
    pub source_revision_id: String,
}

/// Where a World job sits in the daily allowance. Frozen when the job is queued.
/// A saved row without it is background.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum JobOrigin {
    #[default]
    Background,
    Chat,
}

/// Why a queued job is waiting on the daily allowance. Computed for the view;
/// the queue row stays `queued`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct JobHold {
    pub cause: JobHoldCause,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub provider: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum JobHoldCause {
    Allowance,
    PlanLimit,
    OutOfCredit,
}

/// Only the host dispatches these phases. Missing fields are the original serial job format.
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::knowledge) enum AttemptPhase {
    Map,
    Reduce,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SupersededMap {
    Requeue,
    Park,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum MapFunding {
    Advance,
    Independent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::knowledge) struct MapCache {
    pub input_digest: String,
    pub mapped: super::world_extract::MappedEpisode,
    pub calls_spent: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_episode_key: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub stage_ms: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct JobDocument {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(in crate::knowledge) phase: Option<AttemptPhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(in crate::knowledge) map_cache: Option<MapCache>,
    /// An advance inherits the predecessor's balance at Reduce. A separately
    /// funded legacy shard keeps its own grant, even if Map spent it all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    map_funding: Option<MapFunding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    superseded_map: Option<SupersededMap>,
    pub episode_kind: String,
    pub generation_id: String,
    /// The generation that originally queued this Source chain. Recovery changes
    /// the active generation, while historical predecessor receipts stay intact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    chain_generation_id: Option<String>,
    /// The granted Source ceiling before debits. Old daily-exhaustion rows did
    /// not record it; their positive remaining balance keeps its legacy meaning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    source_grant: Option<u32>,
    /// Source ceiling policy at admission or its one-time upgrade.
    #[serde(default, skip_serializing_if = "is_zero")]
    #[cfg_attr(test, ts(skip))]
    source_allowance_version: u8,
    pub episode_key: String,
    /// Prior chunk of the same source span. Empty for a single-episode span.
    #[serde(default)]
    pub previous_episode_key: Option<String>,
    pub name: String,
    pub body: String,
    pub source_binding: Option<StoredSourceBinding>,
    /// Chat and message that retained this Source. Absent for Map adds, imports, and recovery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub origin_chat_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub origin_message_id: Option<String>,
    /// Chat when this Source was saved in an interactive turn or by a direct
    /// user action. A user attempt is stored as chat so the allowance
    /// reservation, which reads this field, counts it with chat.
    #[serde(default)]
    pub origin: JobOrigin,
    /// Try again, Continue, or Read now. Counted as chat and never refused.
    #[serde(default, skip_serializing_if = "is_false")]
    pub user_attempt: bool,
    pub artifact_utf8: Option<String>,
    pub logical_digest: Option<String>,
    pub publication_time: Option<TimePoint>,
    pub effective_time: Option<TimePoint>,
    pub reference_time: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, type = r#""published" | "received""#))]
    pub reference_basis: Option<ReferenceBasis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub chunk_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub chunk_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub char_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub char_end: Option<u32>,
    /// Version of the cut that made this chunk. Every chunk of a Source is cut
    /// by one version, and a Source with jobs keeps it. Absent means 1.
    #[serde(
        default = "paragraph_chunker",
        skip_serializing_if = "is_paragraph_chunker"
    )]
    pub chunker: u32,
    /// Provenance shown to extraction.
    pub source_label: String,
    pub extraction: ExtractionBudget,
    /// The unspent daily reservation of a running automatic Source attempt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(super) daily_llm_calls: Option<u32>,
    /// A partial daily reservation could not finish this chunk. Require more
    /// calls before replaying it automatically, while keeping its spent calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    daily_retry_min_calls: Option<u32>,
    pub dedup_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pending_call: Option<PendingCall>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[cfg_attr(test, ts(skip))]
    metered_calls: BTreeMap<String, bool>,
    pub mutation_sent: bool,
    pub inference_attempted: bool,
    pub usage_uncertain: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    reconciliation_cause: Option<ReconciliationCause>,
    pub lease_expires_at_ms: Option<i64>,
    pub sealed_revision_id: Option<String>,
    #[serde(default)]
    pub attempt_id: Option<String>,
    /// Paid attempts that ended without publishing anything. The first runs
    /// again; the second quarantines the generation.
    #[serde(default)]
    pub interrupted_attempts: u8,
    /// Paid attempts the host cut short (quit, crash, power loss, sleep). These
    /// run again up to [`HOST_INTERRUPTION_RETRIES`] times before the rule above.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub host_interruptions: u8,
    /// Attempts that ended before any paid call went out. They cost nothing and
    /// run again up to [`UNSENT_RETRIES`] times.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub unsent_attempts: u8,
    /// Why this job stopped, when the host recorded one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<JobFailure>,
    /// Attribute and relation-resolution rows dropped from a batch, and facts
    /// left out because a figure differs from the passage.
    #[serde(default, skip_serializing_if = "ExtractionDrops::is_empty")]
    pub dropped: ExtractionDrops,
    /// The first [`MAX_DROPPED_FIGURES`] facts counted in `dropped.figureMismatch`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<DroppedFigure>>", optional))]
    pub dropped_figures: Vec<DroppedFigure>,
}

/// Examples a job keeps of the facts it left out for a figure mismatch.
pub const MAX_DROPPED_FIGURES: usize = 8;

/// A fact left out because a figure it states differs from the passage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DroppedFigure {
    /// The proposition, at most 240 characters.
    pub proposition: String,
    /// The figure as the proposition states it.
    pub stated: String,
    /// The chunk it was extracted from. Absent: unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub passage: Option<PassageRange>,
}

impl JobDocument {
    fn chain_generation(&self) -> &str {
        self.chain_generation_id
            .as_deref()
            .unwrap_or(&self.generation_id)
    }

    fn rebase(&mut self, generation: &str) {
        if self.generation_id != generation {
            self.chain_generation_id
                .get_or_insert_with(|| self.generation_id.clone());
            self.generation_id = generation.to_owned();
            self.map_cache = None;
        }
    }

    pub(super) fn reference_basis(&self) -> ReferenceBasis {
        self.reference_basis.unwrap_or_else(|| {
            if self
                .publication_time
                .as_ref()
                .and_then(publication_reference)
                .is_some()
            {
                ReferenceBasis::Published
            } else {
                ReferenceBasis::Received
            }
        })
    }
}

/// Rows a batch kept going without.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtractionDrops {
    #[serde(default)]
    pub attributes: u32,
    #[serde(default)]
    pub edges: u32,
    /// Facts not published because a figure differs from the passage.
    #[serde(default)]
    pub figure_mismatch: u32,
}

impl ExtractionDrops {
    fn is_empty(&self) -> bool {
        self.attributes == 0 && self.edges == 0 && self.figure_mismatch == 0
    }
}

/// A recorded stop. `kind` uses the recovery vocabulary and the model-output
/// and capacity stops.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct JobFailure {
    pub kind: JobFailureKind,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum JobFailureKind {
    Interrupted,
    TimedOut,
    UsageUncertain,
    InvalidJson,
    SchemaMismatch,
    IncompleteResponse,
    OutputSize,
    ContentType,
    WorldFull,
    ModelAllowance,
    EmbeddingAllowance,
}

impl From<ReconciliationCause> for JobFailureKind {
    fn from(cause: ReconciliationCause) -> Self {
        match cause {
            ReconciliationCause::Interrupted => Self::Interrupted,
            ReconciliationCause::TimedOut => Self::TimedOut,
            ReconciliationCause::UsageUncertain => Self::UsageUncertain,
        }
    }
}

impl JobFailureKind {
    pub(super) fn model_output(kind: &str) -> Option<Self> {
        Some(match kind {
            "invalid_json" => Self::InvalidJson,
            "schema_mismatch" => Self::SchemaMismatch,
            "incomplete_response" => Self::IncompleteResponse,
            "output_size" => Self::OutputSize,
            "content_type" => Self::ContentType,
            _ => return None,
        })
    }
}

fn is_zero(value: &u8) -> bool {
    *value == 0
}

fn paragraph_chunker() -> u32 {
    CHUNKER_PARAGRAPHS
}

fn is_paragraph_chunker(value: &u32) -> bool {
    *value == CHUNKER_PARAGRAPHS
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ReconciliationCause {
    Interrupted,
    TimedOut,
    UsageUncertain,
}

impl ReconciliationCause {
    fn status(self) -> &'static str {
        match self {
            Self::Interrupted => "interrupted",
            Self::TimedOut => "timed_out",
            Self::UsageUncertain => "usage_uncertain",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GraphJobView {
    pub job_id: String,
    pub loupist_id: String,
    pub world_record_id: String,
    pub world_revision_id: String,
    pub status: String,
    pub payload_digest: String,
    pub created_at_ms: i64,
    // Host-only extraction state; polling exposes the receipt, not Source text.
    #[serde(skip_serializing)]
    #[cfg_attr(test, ts(skip))]
    pub document: JobDocument,
    pub host_may_redrive: bool,
    /// Why the job stopped, when one was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub failure: Option<JobFailure>,
    /// Try again can run this stopped span again. Absent when it cannot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub retryable: Option<bool>,
    /// Waiting on the daily allowance. Absent when the job can start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub hold: Option<JobHold>,
    /// Facts this job left out. Absent when it left none out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub dropped: Option<JobDropped>,
    /// The first eight facts counted in `dropped.figureMismatch`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<DroppedFigure>>", optional))]
    pub dropped_figures: Vec<DroppedFigure>,
}

/// Facts a job left out of World.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct JobDropped {
    /// Facts not published because a figure differs from the passage.
    pub figure_mismatch: u32,
}

pub(crate) enum GraphJobClaim {
    Acquired(GraphJobView),
    Existing(GraphJobView),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GraphProcessingSettings {
    /// Rows saved by this release distinguish an explicit 32 from the old default.
    #[serde(default)]
    pub(crate) allowance_version: u8,
    pub enrichment_enabled: bool,
    pub save_learning: bool,
    pub paused: bool,
    pub helper_provider: Option<String>,
    pub helper_model: Option<String>,
    pub embedding_profile: String,
    pub max_llm_calls: u32,
    pub max_embedding_calls: u32,
    pub timeout_ms: u64,
    pub inactive_loupists: Vec<String>,
    pub quarantined_generations: Vec<String>,
    pub helper_model_profile_id: Option<String>,
    /// Recommended follows the bundled list and the connected accounts: the
    /// host rewrites the model fields whenever its recommendation changes, and
    /// they are empty while no account offers one. Chosen keeps them as saved.
    pub world_model_choice: WorldModelChoice,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
    /// What this Loupist researches. Empty leaves extraction unfocused.
    #[serde(default)]
    pub research_focus: String,
    #[serde(default)]
    pub relation_hints: Vec<String>,
    #[serde(default)]
    pub anchors: Vec<WorldAnchor>,
    /// Optional cheaper model for Graphiti's small calls. Empty uses the main model.
    #[serde(default)]
    pub fast_model: Option<String>,
    #[serde(skip)]
    pub extension: super::world_schema::WorldExtension,
    /// Item delivery and removal controls share the existing per-Loupist JSON row.
    #[serde(default)]
    pub memory_controls: super::memory_controls::MemoryControls,
}

/// Whether a Loupist's World model follows the bundled list
/// (`world-model-defaults.json`) or stays the one the user picked.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum WorldModelChoice {
    #[default]
    Recommended,
    Chosen,
}

/// The model World building sends to, with its effort and run options.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldModel {
    pub profile_id: String,
    pub provider: String,
    pub model: String,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldAnchor {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub identifiers: Vec<String>,
}

impl Default for GraphProcessingSettings {
    fn default() -> Self {
        Self {
            allowance_version: 1,
            enrichment_enabled: false,
            save_learning: true,
            paused: false,
            helper_provider: None,
            helper_model: None,
            embedding_profile: super::graph_inference::LOCAL_EMBEDDING_PROFILE.to_string(),
            max_llm_calls: DEFAULT_LLM_CALLS,
            max_embedding_calls: DEFAULT_EMBEDDING_BATCHES,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            inactive_loupists: Vec::new(),
            quarantined_generations: Vec::new(),
            helper_model_profile_id: None,
            world_model_choice: WorldModelChoice::Recommended,
            thinking_level: "off".to_string(),
            run_options: Default::default(),
            research_focus: String::new(),
            relation_hints: Vec::new(),
            anchors: Vec::new(),
            fast_model: None,
            extension: super::world_schema::WorldExtension::default(),
            memory_controls: super::memory_controls::MemoryControls::default(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct AddToWorld {
    pub loupist_id: String,
    pub world_record_id: String,
    pub world_revision_id: String,
    pub source_record_id: String,
    pub source_revision_id: String,
    pub span_id: String,
    pub at_ms: i64,
    pub binding_role: String,
}

#[cfg(any(test, feature = "eval-harness"))]
#[derive(Debug, Clone)]
pub struct SealedWorldIndex {
    pub loupist_id: String,
    pub world_record_id: String,
    pub world_revision_id: String,
    pub at_ms: i64,
}

pub fn load_settings(
    connection: &rusqlite::Connection,
    loupist_id: &str,
) -> KnowledgeResult<GraphProcessingSettings> {
    load_settings_in(connection, loupist_id, "main")
}

/// The saved settings, or None when this Loupist has saved none.
pub(crate) fn saved_settings(
    connection: &rusqlite::Connection,
    loupist_id: &str,
) -> KnowledgeResult<Option<GraphProcessingSettings>> {
    let saved: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM app_settings WHERE id = ?1)",
        [format!("world_processing:{loupist_id}")],
        |row| row.get(0),
    )?;
    saved
        .then(|| load_settings(connection, loupist_id))
        .transpose()
}

fn load_settings_in(
    connection: &rusqlite::Connection,
    loupist_id: &str,
    schema: &str,
) -> KnowledgeResult<GraphProcessingSettings> {
    validate_loupist_id(loupist_id)?;
    let data: Option<String> = connection
        .query_row(
            &format!("SELECT data_json FROM {schema}.app_settings WHERE id = ?1"),
            [format!("world_processing:{loupist_id}")],
            |row| row.get(0),
        )
        .optional()?;
    let mut settings = data
        .map(|value| parse_settings(&value))
        .transpose()?
        .unwrap_or_default();
    settings.extension = super::world_schema::live_extension_in(connection, loupist_id, schema)?;
    settings.validate()?;
    Ok(settings)
}

/// Settings JSON as stored. Rows written before Loupists recorded their World
/// model choice name a model without saying who picked it: one an earlier
/// bundled list could have saved counts as Recommended, any other as Chosen.
/// Unversioned rows use the shipped defaults. Each counter upgrades independently.
pub(crate) fn parse_settings(json: &str) -> KnowledgeResult<GraphProcessingSettings> {
    let mut value: Value = serde_json::from_str(json)?;
    if let Some(stored) = value.as_object_mut() {
        stored.remove("awaitingDefaultModel");
        if !stored.contains_key("allowanceVersion") {
            let calls = stored.get("maxLlmCalls").and_then(Value::as_u64);
            let previous_default = if stored.contains_key("worldModelChoice") {
                u64::from(PREVIOUS_LLM_CALLS)
            } else {
                LEGACY_DEFAULT_LLM_CALLS
            };
            if calls == Some(previous_default) {
                stored.insert("maxLlmCalls".into(), DEFAULT_LLM_CALLS.into());
            }
            if stored.get("maxEmbeddingCalls").and_then(Value::as_u64)
                == Some(u64::from(PREVIOUS_EMBEDDING_BATCHES))
            {
                stored.insert("maxEmbeddingCalls".into(), DEFAULT_EMBEDDING_BATCHES.into());
            }
            stored.insert("allowanceVersion".into(), 1.into());
        }
        if !stored.contains_key("worldModelChoice") {
            let text = |key: &str| stored.get(key).and_then(Value::as_str);
            let choice = match (text("helperProvider"), text("helperModel")) {
                (Some(provider), Some(model))
                    if !crate::providers::world_defaults::an_earlier_list_chose(
                        provider,
                        model,
                        text("thinkingLevel").unwrap_or_default(),
                    ) =>
                {
                    WorldModelChoice::Chosen
                }
                _ => WorldModelChoice::Recommended,
            };
            stored.insert("worldModelChoice".into(), serde_json::to_value(choice)?);
        }
    }
    Ok(serde_json::from_value(value)?)
}

pub fn store_settings(
    connection: &rusqlite::Connection,
    loupist_id: &str,
    settings: &GraphProcessingSettings,
) -> KnowledgeResult<()> {
    store_settings_in(connection, loupist_id, settings, "main")
}

fn store_settings_in(
    connection: &rusqlite::Connection,
    loupist_id: &str,
    settings: &GraphProcessingSettings,
    schema: &str,
) -> KnowledgeResult<()> {
    validate_loupist_id(loupist_id)?;
    settings.validate()?;
    connection.execute(
        &format!("INSERT INTO {schema}.app_settings (id, data_json) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json"),
        params![format!("world_processing:{loupist_id}"), serde_json::to_string(settings)?],
    )?;
    Ok(())
}

pub(crate) fn validate_saved_settings(connection: &rusqlite::Connection) -> KnowledgeResult<()> {
    let mut statement =
        connection.prepare("SELECT id FROM app_settings WHERE id LIKE 'world_processing:%'")?;
    for row in statement.query_map([], |row| row.get::<_, String>(0))? {
        let key = row?;
        let loupist_id = key
            .strip_prefix("world_processing:")
            .ok_or(KnowledgeError::Invalid("World settings key is invalid"))?;
        load_settings(connection, loupist_id)?;
        let present: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM loupist_profiles WHERE id = ?1)",
            [loupist_id],
            |row| row.get(0),
        )?;
        if !present {
            return Err(KnowledgeError::Invalid(
                "World settings belong to a missing Loupist",
            ));
        }
    }
    Ok(())
}

/// Decodes the World head and its evidence once while a group of Source saves
/// registers jobs in the same transaction. A clone can be staged in a savepoint
/// and carried forward once it releases successfully.
#[derive(Clone, Default)]
pub(crate) struct SourceEnqueueContext(Option<std::sync::Arc<EnqueueWorld>>);

struct EnqueueWorld {
    owner: String,
    record_id: String,
    revision_id: String,
    confirmed_spans: std::collections::BTreeSet<(String, String)>,
}

#[cfg(test)]
thread_local! {
    static ENQUEUE_READ_COUNTS: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}

#[cfg(test)]
pub(crate) fn measure_enqueue_reads<T>(operation: impl FnOnce() -> T) -> (T, (usize, usize)) {
    let (spans_before, worlds_before) = ENQUEUE_READ_COUNTS.with(std::cell::Cell::get);
    let result = operation();
    let (spans, worlds) = ENQUEUE_READ_COUNTS.with(std::cell::Cell::get);
    (result, (spans - spans_before, worlds - worlds_before))
}

impl super::KnowledgeWrite<'_> {
    /// Point a Recommended Loupist at the model the host recommends now; a
    /// Chosen one is left alone. As after a saved model change, Sources saved
    /// while it waited and work the old model could not do are offered to the
    /// new one. True when the saved model changed.
    pub fn follow_recommended_world_model(
        &self,
        loupist_id: &str,
        recommended: Option<&WorldModel>,
        at_ms: i64,
    ) -> KnowledgeResult<bool> {
        let mut settings = load_settings(self.tx, loupist_id)?;
        let current = settings.world_model();
        if settings.world_model_choice != WorldModelChoice::Recommended
            || current.as_ref() == recommended
        {
            return Ok(false);
        }
        settings.set_world_model(recommended);
        store_settings(self.tx, loupist_id, &settings)?;
        if recommended.is_some() {
            self.enqueue_existing_sources(loupist_id, &settings, at_ms)?;
        }
        Ok(true)
    }

    /// Sources whose relationships are not on the Map yet ([`sources_awaiting_world`]).
    pub fn sources_awaiting_world(&self, loupist_id: &str) -> KnowledgeResult<BTreeSet<String>> {
        sources_awaiting_world(self.tx, loupist_id)
    }

    /// Called when automatic processing is enabled or resumed. Deduplication
    /// preserves already attempted/completed sources and uncertain paid calls.
    pub fn enqueue_existing_sources(
        &self,
        loupist_id: &str,
        settings: &GraphProcessingSettings,
        at_ms: i64,
    ) -> KnowledgeResult<Vec<GraphJobView>> {
        let mut jobs = Vec::new();
        let existing = list_jobs(self.tx, loupist_id)?;
        let mut world = SourceEnqueueContext::default();
        for record in super::catalog::list_records(self.tx, loupist_id)? {
            if record.kind != super::RecordKind::Source {
                continue;
            }
            let Some(revision_id) = record.revision_id else {
                continue;
            };
            let revision = super::revision::load_revision(self.tx, &revision_id)?;
            let payload: super::SourceRecordPayload =
                serde_json::from_str(revision.payload_json()?)?;
            let source = payload.source;
            for capture in source.captures {
                for representation in capture.representations {
                    for span in representation.spans {
                        if world.0.as_ref().is_some_and(|world| {
                            world
                                .confirmed_spans
                                .contains(&(record.record_id.clone(), span.span_id.clone()))
                        }) {
                            continue;
                        }
                        let span_jobs: Vec<_> = existing
                            .iter()
                            .filter(|job| {
                                job.document
                                    .source_binding
                                    .as_ref()
                                    .is_some_and(|binding| binding.span_id == span.span_id)
                            })
                            .collect();
                        if !span_jobs.is_empty()
                            && !span_jobs.iter().any(|job| host_may_redrive(job))
                        {
                            continue;
                        }
                        let retained = super::RetainedSource {
                            record_id: record.record_id.clone(),
                            source_id: source.source_id.clone(),
                            capture_id: capture.capture_id.clone(),
                            representation_id: Some(representation.representation_id.clone()),
                            span_id: Some(span.span_id),
                            selected_digest: Some(span.selected_digest),
                            material_digest: capture.material_digest.clone(),
                            revision_id: revision_id.clone(),
                            revision_digest: revision.revision_digest.clone(),
                        };
                        if let Some(job) = self.enqueue_source_world_with_context(
                            loupist_id, &retained, settings, at_ms, &mut world,
                        )? {
                            jobs.push(job);
                        }
                    }
                }
            }
        }
        Ok(jobs)
    }

    /// Register source extraction in the same transaction that saves its bytes.
    /// A missing helper or unreadable source never rolls back a useful source save.
    pub fn enqueue_source_world(
        &self,
        loupist_id: &str,
        retained: &super::RetainedSource,
        settings: &GraphProcessingSettings,
        at_ms: i64,
    ) -> KnowledgeResult<Option<GraphJobView>> {
        self.enqueue_source_world_with_context(
            loupist_id,
            retained,
            settings,
            at_ms,
            &mut SourceEnqueueContext::default(),
        )
    }

    pub(crate) fn enqueue_source_world_with_context(
        &self,
        loupist_id: &str,
        retained: &super::RetainedSource,
        settings: &GraphProcessingSettings,
        at_ms: i64,
        world: &mut SourceEnqueueContext,
    ) -> KnowledgeResult<Option<GraphJobView>> {
        use super::RecordKind;
        validate_loupist_id(loupist_id)?;
        validate_time(at_ms)?;
        let source_revision = super::revision::load_revision(self.tx, &retained.revision_id)?;
        let source =
            super::authority::require_record(self.tx, loupist_id, &source_revision.record_id)?;
        if source.kind != RecordKind::Source {
            return Err(KnowledgeError::Invalid(
                "World extraction requires an original source",
            ));
        }
        let Some(span_id) = &retained.span_id else {
            return Ok(None);
        };
        let payload: super::SourceRecordPayload =
            serde_json::from_str(source_revision.payload_json()?)?;
        // A shared pack's reference Source enters the World only through its
        // pack's own claims; it is never sent to a model for extraction.
        let shared_pack = payload.source.provider_identity.starts_with("shared_pack:");
        // UTF-8 alone does not make a file extracted text: PDF and other file
        // formats can contain ASCII bytes that are not a readable source.
        let text_representation = payload
            .source
            .captures
            .iter()
            .flat_map(|capture| &capture.representations)
            .find(|representation| {
                representation
                    .spans
                    .iter()
                    .any(|span| span.span_id == *span_id)
            })
            .is_some_and(|representation| text_media_type(&representation.media_type));
        // Read once here to tell price data apart. A span that cannot be read
        // now is not price data; the path below reports it as before.
        let material = (text_representation && !shared_pack)
            .then(|| {
                BoundEpisodeSpan::load(
                    self.tx,
                    self.blobs,
                    loupist_id,
                    &source.record_id,
                    &retained.revision_id,
                    span_id,
                )
                .ok()
            })
            .flatten();
        // Price data is kept and citable but never read by World building:
        // its waiting work leaves the queue and a final row says why.
        if let Some(material) = &material {
            if super::price_data::stored_price_data(self.tx, loupist_id, &material.material)? {
                if retire_span_price_jobs(self.tx, loupist_id, span_id)? > 0 {
                    super::learning::world_job_settled(self.tx, loupist_id, at_ms)?;
                }
                let configured = settings.enrichment_enabled
                    && settings.save_learning
                    && !settings.inactive_loupists.iter().any(|id| id == loupist_id)
                    && settings
                        .helper_model
                        .as_deref()
                        .is_some_and(|model| !model.is_empty());
                if configured && !span_has_jobs(self.tx, loupist_id, span_id)? {
                    let world = self.source_enqueue_world(world, loupist_id, at_ms)?;
                    // World already holds what it read from this span.
                    if !world
                        .confirmed_spans
                        .contains(&(source.record_id.clone(), span_id.clone()))
                    {
                        mark_price_span(
                            self.tx,
                            loupist_id,
                            world,
                            &source.record_id,
                            &retained.revision_id,
                            &material.material,
                            at_ms,
                        )?;
                        super::learning::world_job_settled(self.tx, loupist_id, at_ms)?;
                    }
                }
                return Ok(None);
            }
        }
        let existing_ids = {
            let mut statement = self.tx.prepare(
                "SELECT job_id FROM knowledge_graph_outbox WHERE loupist_id = ?1 AND json_extract(payload_json, '$.sourceBinding.spanId') = ?2 ORDER BY created_at_ms, job_id",
            )?;
            let ids = statement
                .query_map(params![loupist_id, span_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            ids
        };
        if let Some(id) = existing_ids.first() {
            for id in &existing_ids {
                let job = get_job(self.tx, loupist_id, id)?;
                if host_may_redrive(&job)
                    && settings.enrichment_enabled
                    && settings.save_learning
                    && !settings.inactive_loupists.iter().any(|id| id == loupist_id)
                    && settings
                        .helper_model
                        .as_deref()
                        .is_some_and(|model| !model.is_empty())
                    && !settings
                        .quarantined_generations
                        .contains(&job.document.generation_id)
                    && !generation_needs_reconcile(
                        self.tx,
                        loupist_id,
                        &job.world_record_id,
                        &job.document.generation_id,
                    )?
                {
                    let mut document = job.document.clone();
                    document.rebase(&generation_for(self.tx, loupist_id, &job.world_record_id)?);
                    document.unsent_attempts = 0;
                    clear_lease(&mut document);
                    write_status(
                        self.tx,
                        id,
                        &job.status,
                        requeued(settings, &document),
                        &document,
                    )?;
                }
            }
            return get_job(self.tx, loupist_id, id).map(Some);
        }
        if !settings.enrichment_enabled
            || !settings.save_learning
            || settings.inactive_loupists.iter().any(|id| id == loupist_id)
            || settings.helper_model.as_deref().is_none_or(str::is_empty)
        {
            return Ok(None);
        }
        if shared_pack || !text_representation {
            return Ok(None);
        }
        let material = match material {
            Some(material) => material,
            None => BoundEpisodeSpan::load(
                self.tx,
                self.blobs,
                loupist_id,
                &source.record_id,
                &retained.revision_id,
                span_id,
            )?,
        };
        if !is_world_source_text(&material.material.bytes) {
            return Ok(None);
        }
        let world = self.source_enqueue_world(world, loupist_id, at_ms)?;
        if world
            .confirmed_spans
            .contains(&(source.record_id.clone(), span_id.clone()))
        {
            return Ok(None);
        }
        let generation = generation_for(self.tx, loupist_id, &world.record_id)?;
        if settings.quarantined_generations.contains(&generation)
            || generation_needs_reconcile(self.tx, loupist_id, &world.record_id, &generation)?
        {
            return Ok(None);
        }
        // Pausing suspends execution, not capture of newly saved source work.
        let mut admission = settings.clone();
        admission.paused = false;
        let (job, _) = accept_cut_for(
            self.tx,
            self.blobs,
            &admission,
            AddToWorld {
                loupist_id: loupist_id.into(),
                world_record_id: world.record_id.clone(),
                world_revision_id: world.revision_id.clone(),
                source_record_id: source.record_id.clone(),
                source_revision_id: retained.revision_id.clone(),
                span_id: span_id.clone(),
                at_ms,
                binding_role: "extracted_from".into(),
            },
            CURRENT_CHUNKER,
            EpisodeAdmission::Standard,
            Some(material),
        )?;
        if settings.paused && job.status == JOB_QUEUED {
            self.tx.execute(
                "UPDATE knowledge_graph_outbox SET status = ?1
                 WHERE loupist_id = ?2 AND status = ?3
                   AND json_extract(payload_json, '$.sourceBinding.spanId') = ?4",
                params![JOB_PAUSED, loupist_id, JOB_QUEUED, span_id],
            )?;
            return get_job(self.tx, loupist_id, &job.job_id).map(Some);
        }
        Ok(Some(job))
    }

    fn source_enqueue_world<'a>(
        &self,
        context: &'a mut SourceEnqueueContext,
        loupist_id: &str,
        at_ms: i64,
    ) -> KnowledgeResult<&'a EnqueueWorld> {
        if context.0.is_none() {
            context.0 = Some(std::sync::Arc::new(
                self.enqueue_world_context(loupist_id, at_ms)?,
            ));
        }
        let world = context.0.as_deref().expect("loaded enqueue World");
        if world.owner != loupist_id {
            return Err(KnowledgeError::Invalid(
                "World enqueue context belongs to another Loupist",
            ));
        }
        Ok(world)
    }

    fn enqueue_world_context(&self, loupist_id: &str, at_ms: i64) -> KnowledgeResult<EnqueueWorld> {
        #[cfg(feature = "eval-harness")]
        let _cost = crate::eval_harness::world::writer_cost::Stage::SourceWorldContext.start();
        #[cfg(test)]
        ENQUEUE_READ_COUNTS.with(|counter| {
            let (spans, worlds) = counter.get();
            counter.set((spans, worlds + 1));
        });
        use super::{CreateRecord, RecordKind, SealWorld};
        let record_id: Option<String> = self.tx.query_row(
            "SELECT record_id FROM knowledge_records WHERE owner_loupist_id = ?1 AND kind = 'world'",
            [loupist_id], |row| row.get(0),
        ).optional()?;
        let world = match record_id {
            Some(id) => super::catalog::owned_record(self.tx, loupist_id, &id)?,
            None => self.create_record(CreateRecord {
                loupist_id: loupist_id.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms,
            })?,
        };
        if world.revision_id.is_none() {
            self.seal_world(SealWorld {
                loupist_id: loupist_id.into(),
                record_id: world.record_id.clone(),
                expected_revision_id: None,
                at_ms,
                nodes: Vec::new(),
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })?;
        }
        let (revision, snapshot) = world_store::load_body(self.tx, &world.record_id, Tier::Live)?;
        let used: std::collections::BTreeSet<_> = snapshot
            .claims
            .iter()
            .flat_map(|claim| {
                claim
                    .evidence
                    .iter()
                    .map(|binding| binding.span_id.as_str())
            })
            .chain(
                snapshot
                    .annotations
                    .iter()
                    .flat_map(|annotation| annotation.source_span_ids.iter().map(String::as_str)),
            )
            .collect();
        let dependencies = world_store::dependencies(self.tx, &world.record_id)?;
        let mut confirmed_spans = std::collections::BTreeSet::new();
        for dependency in dependencies
            .iter()
            .filter(|dependency| dependency.role == super::DependencyRole::WorldSource)
        {
            let closed =
                super::revision::current_source(self.tx, loupist_id, &dependency.record_id)?;
            let payload: super::SourceRecordPayload = serde_json::from_str(closed.payload_json()?)?;
            for span in payload
                .source
                .captures
                .iter()
                .flat_map(|capture| &capture.representations)
                .flat_map(|representation| &representation.spans)
            {
                if used.contains(span.span_id.as_str()) {
                    confirmed_spans.insert((dependency.record_id.clone(), span.span_id.clone()));
                }
            }
        }
        Ok(EnqueueWorld {
            owner: loupist_id.into(),
            record_id: world.record_id,
            revision_id: revision.revision_id,
            confirmed_spans,
        })
    }
}

/// Chat origin lives on the capture lineage and the source-retained growth event.
/// World processing copies it onto the job so a later publication can stamp the chip.
fn source_chat_origin(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    capture_id: &str,
) -> KnowledgeResult<(Option<String>, Option<String>)> {
    let chat_id = tx
        .query_row(
            "SELECT chat_id FROM knowledge_capture_lineage
             WHERE record_id = ?1 AND capture_id = ?2",
            params![record_id, capture_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|chat_id| !chat_id.is_empty());
    let Some(chat_id) = chat_id else {
        return Ok((None, None));
    };
    let message_id = tx
        .query_row(
            "SELECT origin_message_id FROM knowledge_growth_events
             WHERE loupist_id = ?1 AND record_id = ?2 AND kind = 'source_retained'
               AND origin_chat_id = ?3
             ORDER BY at_ms DESC, event_id DESC
             LIMIT 1",
            params![loupist_id, record_id, chat_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|message_id| !message_id.is_empty());
    Ok((Some(chat_id), message_id))
}

/// The origin the save stored for the capture's turn: chat for an
/// interactive turn, background for a scheduled or unattended one. A capture
/// without a stored origin is chat only when the user saved or retained it
/// directly.
fn frozen_origin(
    tx: &Transaction<'_>,
    record_id: &str,
    revision_id: &str,
    capture_id: &str,
) -> KnowledgeResult<JobOrigin> {
    let stored: Option<String> = tx
        .query_row(
            "SELECT allowance_origin FROM knowledge_capture_lineage
             WHERE record_id = ?1 AND capture_id = ?2",
            params![record_id, capture_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    match stored.as_deref() {
        Some("chat") => Ok(JobOrigin::Chat),
        Some(_) => Ok(JobOrigin::Background),
        None if capture_authored_by_user(tx, revision_id, capture_id)? => Ok(JobOrigin::Chat),
        None => Ok(JobOrigin::Background),
    }
}

fn capture_authored_by_user(
    tx: &Transaction<'_>,
    revision_id: &str,
    capture_id: &str,
) -> KnowledgeResult<bool> {
    let stored = super::revision::load_revision(tx, revision_id)?;
    let payload: super::SourceRecordPayload = serde_json::from_str(stored.payload_json()?)?;
    Ok(payload.source.captures.iter().any(|capture| {
        capture.capture_id == capture_id && capture.authorship == super::Authorship::User
    }))
}

/// The allowance bucket a running job reserves. A user attempt counts as chat.
pub(super) fn allowance_origin(
    document: &JobDocument,
) -> crate::scheduled_tasks::allowance::WorldOrigin {
    use crate::scheduled_tasks::allowance::WorldOrigin;
    if document.user_attempt || document.origin == JobOrigin::Chat {
        WorldOrigin::Chat
    } else {
        WorldOrigin::Background
    }
}

const CLASS_USER: u8 = 0;
const CLASS_CHAT: u8 = 1;
const CLASS_BACKGROUND: u8 = 2;

fn claim_class(document: &JobDocument) -> u8 {
    if document.user_attempt {
        CLASS_USER
    } else if document.origin == JobOrigin::Chat {
        CLASS_CHAT
    } else {
        CLASS_BACKGROUND
    }
}

/// Calls this claim would spend, including a predecessor's unused calls that
/// move onto a follower when it starts. Nothing is written.
pub(super) fn dispatch_calls(tx: &Transaction<'_>, job: &GraphJobView) -> KnowledgeResult<u32> {
    if job.document.map_funding == Some(MapFunding::Independent)
        || (job.document.extraction.max_llm_calls != 0
            && job.document.map_funding != Some(MapFunding::Advance))
        || job.document.episode_kind != EPISODE_SPAN
    {
        return Ok(job.document.extraction.max_llm_calls);
    }
    let previous = predecessor(tx, job)?;
    let Some(previous) = previous else {
        return Ok(0);
    };
    if !funds_follower(&previous.status) {
        return Ok(0);
    }
    let remaining = previous.document.extraction.max_llm_calls;
    let document = &job.document;
    if can_inherit(document, remaining, 1) {
        Ok(remaining.saturating_add(document.extraction.max_llm_calls))
    } else {
        Ok(document.extraction.max_llm_calls)
    }
}

fn can_inherit(document: &JobDocument, remaining: u32, minimum: u32) -> bool {
    if document.mutation_sent || document.inference_attempted || has_unsettled_attempt(document) {
        return false;
    }
    match document.map_funding {
        // A recovered speculative attempt has not yet collected its predecessor's
        // balance. Its retry counter does not cancel that one-time transfer.
        Some(MapFunding::Advance) => true,
        Some(MapFunding::Independent) => false,
        None => {
            document.extraction.max_llm_calls == 0
                && remaining >= minimum
                && document.interrupted_attempts == 0
                && document.host_interruptions == 0
                && document.unsent_attempts == 0
        }
    }
}

pub(super) fn allowance_limits(
    store: &crate::store::SqliteStore,
) -> crate::scheduled_tasks::allowance::Limits {
    store
        .database_path()
        .and_then(|path| path.parent())
        .and_then(|dir| crate::scheduled_tasks::allowance::Limits::load(dir).ok())
        .unwrap_or_default()
}

fn daily_admission_calls(document: &JobDocument, calls: u32) -> u32 {
    let mapped = document.map_cache.as_ref().map_or(0, |m| m.calls_spent);
    calls
        .min(MIN_EPISODE_CALLS.saturating_sub(mapped))
        .max(document.daily_retry_min_calls.unwrap_or_default())
}

fn world_attempt_admission(
    state: &crate::scheduled_tasks::allowance::AllowanceState,
    job: &GraphJobView,
    calls: u32,
    settings: &GraphProcessingSettings,
) -> Result<Option<u32>, crate::scheduled_tasks::allowance::Hold> {
    use crate::scheduled_tasks::allowance::world_remaining;
    let document = &job.document;
    if document
        .map_cache
        .as_ref()
        .is_some_and(|m| m.mapped.is_empty())
    {
        return Ok(Some(0));
    }
    if document.episode_kind != EPISODE_SPAN || calls == 0 {
        return Ok(None);
    }
    let origin = allowance_origin(document);
    let remaining = world_remaining(state, origin, settings.helper_provider.as_deref())?;
    if document.user_attempt {
        return Ok(None);
    }
    if remaining < daily_admission_calls(document, calls) {
        return Err(state.allowance_hold());
    }
    Ok(Some(calls.min(remaining)))
}

/// A source span held by its provider or daily allowance. User attempts bypass the daily limit.
pub(super) fn world_attempt_hold(
    state: &crate::scheduled_tasks::allowance::AllowanceState,
    job: &GraphJobView,
    calls: u32,
    settings: &GraphProcessingSettings,
) -> Option<crate::scheduled_tasks::allowance::Hold> {
    world_attempt_admission(state, job, calls, settings).err()
}

/// User attempts, then chat, then background; oldest first inside a class.
/// After three chat-origin claims in a row, one runnable background job goes next.
/// A user attempt still goes before that background job.
pub(super) fn pick_claim(jobs: &[GraphJobView], chat_claims_in_a_row: u8) -> Option<&GraphJobView> {
    let mut ready: Vec<&GraphJobView> = jobs.iter().collect();
    ready.sort_by(|left, right| {
        claim_class(&left.document)
            .cmp(&claim_class(&right.document))
            .then(left.created_at_ms.cmp(&right.created_at_ms))
            .then(left.job_id.cmp(&right.job_id))
    });
    if chat_claims_in_a_row >= 3 {
        if let Some(user) = ready.iter().copied().find(|job| job.document.user_attempt) {
            return Some(user);
        }
        if let Some(background) = ready
            .iter()
            .copied()
            .find(|job| claim_class(&job.document) == CLASS_BACKGROUND)
        {
            return Some(background);
        }
    }
    ready.into_iter().next()
}

/// Chat-origin claims, including a user attempt, advance the streak. A background
/// claim clears it. A rebuild does not change it.
pub(super) fn note_claim_streak(streak: u8, document: &JobDocument) -> u8 {
    if document.episode_kind != EPISODE_SPAN {
        return streak;
    }
    if claim_class(document) == CLASS_BACKGROUND {
        0
    } else {
        streak.saturating_add(1)
    }
}

#[cfg(any(test, feature = "e2e"))]
pub fn accept_episode(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    settings: &GraphProcessingSettings,
    request: AddToWorld,
) -> KnowledgeResult<GraphJobView> {
    accept_cut(tx, blobs, settings, request, CURRENT_CHUNKER)
}

/// [`accept_episode`], cutting a Source span with no job by `new_chunker`.
#[cfg(any(test, feature = "e2e"))]
pub(super) fn accept_cut(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    settings: &GraphProcessingSettings,
    request: AddToWorld,
    new_chunker: u32,
) -> KnowledgeResult<GraphJobView> {
    accept_cut_for(
        tx,
        blobs,
        settings,
        request,
        new_chunker,
        EpisodeAdmission::Standard,
        None,
    )
    .map(|(job, _)| job)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EpisodeAdmission {
    Standard,
    RestoreReread,
}

struct BoundEpisodeSpan<'a> {
    owner: &'a str,
    record: &'a str,
    revision: &'a str,
    span: &'a str,
    material: SpanMaterial,
}

impl<'a> BoundEpisodeSpan<'a> {
    fn load(
        tx: &Transaction<'_>,
        blobs: &BlobStore,
        owner: &'a str,
        record: &'a str,
        revision: &'a str,
        span: &'a str,
    ) -> KnowledgeResult<Self> {
        #[cfg(feature = "eval-harness")]
        let _cost = crate::eval_harness::world::writer_cost::Stage::SourceSpanLoad.start();
        #[cfg(test)]
        ENQUEUE_READ_COUNTS.with(|counter| {
            let (spans, worlds) = counter.get();
            counter.set((spans + 1, worlds));
        });
        Ok(Self {
            owner,
            record,
            revision,
            span,
            material: load_revision_span(tx, blobs, owner, record, revision, span)?,
        })
    }

    fn into_material(self, request: &AddToWorld) -> KnowledgeResult<SpanMaterial> {
        if self.owner != request.loupist_id
            || self.record != request.source_record_id
            || self.revision != request.source_revision_id
            || self.span != request.span_id
        {
            return Err(KnowledgeError::Invalid(
                "World Source material binding changed",
            ));
        }
        Ok(self.material)
    }
}

fn accept_cut_for(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    settings: &GraphProcessingSettings,
    request: AddToWorld,
    new_chunker: u32,
    admission: EpisodeAdmission,
    material: Option<BoundEpisodeSpan<'_>>,
) -> KnowledgeResult<(GraphJobView, bool)> {
    validate_loupist_id(&request.loupist_id)?;
    validate_knowledge_id(&request.world_record_id, "rec")?;
    validate_knowledge_id(&request.world_revision_id, "rev")?;
    validate_knowledge_id(&request.source_record_id, "rec")?;
    validate_knowledge_id(&request.source_revision_id, "rev")?;
    validate_knowledge_id(&request.span_id, "spn")?;
    validate_time(request.at_ms)?;
    ensure_active(settings, &request.loupist_id)?;
    if settings.paused {
        return Err(KnowledgeError::Invalid("graph processing is paused"));
    }
    if !settings.enrichment_enabled
        || settings.helper_provider.as_deref().unwrap_or("").is_empty()
        || settings.helper_model.as_deref().unwrap_or("").is_empty()
    {
        return Err(KnowledgeError::Invalid(
            "paid graph enrichment is not configured",
        ));
    }
    require_world_write(
        tx,
        &request.loupist_id,
        &request.world_record_id,
        &request.world_revision_id,
    )?;
    let reread = admission == EpisodeAdmission::RestoreReread;
    let chunker = if reread {
        new_chunker
    } else {
        span_chunker(tx, &request)?.unwrap_or(new_chunker)
    };
    let material = match material {
        Some(material) => material.into_material(&request)?,
        None => {
            BoundEpisodeSpan::load(
                tx,
                blobs,
                &request.loupist_id,
                &request.source_record_id,
                &request.source_revision_id,
                &request.span_id,
            )?
            .material
        }
    };
    let body = String::from_utf8(material.bytes)
        .map_err(|_| KnowledgeError::Invalid("graph episode body must be UTF-8"))?;
    validate_text(
        &body,
        MAX_WORLD_SOURCE_TEXT_BYTES,
        false,
        "graph episode body is invalid",
    )?;
    let generation = generation_for(tx, &request.loupist_id, &request.world_record_id)?;
    if settings
        .quarantined_generations
        .iter()
        .any(|id| id == &generation)
        || generation_needs_reconcile(
            tx,
            &request.loupist_id,
            &request.world_record_id,
            &generation,
        )?
    {
        return Err(KnowledgeError::Invalid(
            "generation needs reconciliation before another mutation",
        ));
    }
    let extraction = budget(settings);
    let (episode_name, source_label) = episode_context(
        &material.title,
        material.source_class.as_str(),
        &material.provider_identity,
        material.publication_time.as_ref(),
    );
    let binding = StoredSourceBinding {
        source_id: material.source_id,
        capture_id: material.capture_id,
        representation_id: material.representation_id,
        span_id: material.span_id,
        payload_digest: material.selected_digest,
        binding_role: request.binding_role,
        attribution: material.provider_identity,
        source_record_id: request.source_record_id.clone(),
        source_revision_id: request.source_revision_id.clone(),
    };
    let (origin_chat_id, origin_message_id) = source_chat_origin(
        tx,
        &request.loupist_id,
        &request.source_record_id,
        &binding.capture_id,
    )?;
    let origin = frozen_origin(
        tx,
        &request.source_record_id,
        &request.source_revision_id,
        &binding.capture_id,
    )?;
    let chunks = chunk_episode(&body, chunker)?;
    let mut created = None;
    let mut queued = false;
    let mut previous_episode_key = None;
    let (reference_time, reference_basis) =
        reference_time_for(material.publication_time.as_ref(), material.received_at_ms);
    for (index, chunk) in chunks.iter().enumerate() {
        let mut chunk_binding = binding.clone();
        if chunks.len() > 1 {
            chunk_binding.payload_digest = sha256(chunk.body.as_bytes());
        }
        let mut identity = json!({
            "loupistId": request.loupist_id,
            "worldRecordId": request.world_record_id,
            "generationId": generation,
            "episodeKind": EPISODE_SPAN,
            "sourceId": chunk_binding.source_id,
            "captureId": chunk_binding.capture_id,
            "spanId": chunk_binding.span_id,
            "sourceRecordId": request.source_record_id,
            "sourceRevisionId": request.source_revision_id,
            "payloadDigest": chunk_binding.payload_digest,
            "modelProfile": extraction.model_profile,
            "embeddingProfile": extraction.embedding_profile,
        });
        if chunks.len() > 1 {
            identity["chunkIndex"] = json!(index);
        }
        if reread {
            identity["restoreRevisionId"] = json!(request.world_revision_id);
            // A reindex, model change, or Source metadata edit must not open a
            // second allowance for the same retained span and restore.
            let identity = identity.as_object_mut().expect("episode identity object");
            for key in [
                "modelProfile",
                "embeddingProfile",
                "sourceRevisionId",
                "generationId",
            ] {
                identity.remove(key);
            }
        }
        let dedup_key = dedup_digest(&identity)?;
        if let Some(existing) = find_dedup(
            tx,
            &request.loupist_id,
            &request.world_record_id,
            &dedup_key,
            reread,
        )? {
            previous_episode_key = Some(existing.document.episode_key.clone());
            if created.is_none() {
                created = Some(existing);
            }
            continue;
        }
        let episode_key = format!("ep_{}", &dedup_key[..16]);
        let mut chunk_extraction = extraction.clone();
        if chunks.len() > 1 {
            // One Source allowance, carried forward as each episode settles.
            // Later chunks own no model calls until their predecessor finishes.
            chunk_extraction.max_llm_calls = if index == 0 {
                extraction.max_llm_calls
            } else {
                0
            };
            chunk_extraction.max_embedding_calls =
                share_budget(extraction.max_embedding_calls, chunks.len(), index);
        }
        let document = JobDocument {
            chain_generation_id: None,
            source_grant: Some(extraction.max_llm_calls),
            source_allowance_version: 1,
            pending_call: None,
            metered_calls: BTreeMap::new(),
            phase: None,
            map_cache: None,
            map_funding: None,
            superseded_map: None,
            version: 1,
            episode_kind: EPISODE_SPAN.to_string(),
            generation_id: generation.clone(),
            episode_key: episode_key.clone(),
            previous_episode_key: previous_episode_key.clone(),
            name: episode_name.clone(),
            body: chunk.body.clone(),
            source_binding: Some(chunk_binding),
            origin_chat_id: origin_chat_id.clone(),
            origin_message_id: origin_message_id.clone(),
            origin: if reread { JobOrigin::Chat } else { origin },
            user_attempt: reread,
            artifact_utf8: None,
            logical_digest: None,
            publication_time: material.publication_time.clone(),
            effective_time: None,
            reference_time: reference_time.clone(),
            reference_basis: Some(reference_basis),
            chunk_index: Some(index as u32),
            chunk_count: Some(chunks.len() as u32),
            char_start: Some(chunk.chars.start),
            char_end: Some(chunk.chars.end),
            chunker,
            source_label: source_label.clone(),
            extraction: chunk_extraction,
            daily_llm_calls: None,
            daily_retry_min_calls: None,
            dedup_key: dedup_key.clone(),
            mutation_sent: false,
            inference_attempted: false,
            usage_uncertain: false,
            reconciliation_cause: None,
            lease_expires_at_ms: None,
            sealed_revision_id: Some(request.world_revision_id.clone()),
            attempt_id: None,
            interrupted_attempts: 0,
            host_interruptions: 0,
            unsent_attempts: 0,
            failure: None,
            dropped: ExtractionDrops::default(),
            dropped_figures: Vec::new(),
        };
        let job = insert_job(
            tx,
            &request.loupist_id,
            &request.world_record_id,
            &request.world_revision_id,
            &dedup_key,
            request
                .at_ms
                .saturating_add(i64::try_from(index).unwrap_or(i64::MAX)),
            &document,
        )?;
        queued = true;
        previous_episode_key = Some(episode_key);
        if created.is_none() {
            created = Some(job);
        }
    }
    created
        .map(|job| (job, queued))
        .ok_or(KnowledgeError::Invalid("graph episode was not queued"))
}

#[cfg(any(test, feature = "eval-harness"))]
pub fn accept_sealed_world(
    tx: &Transaction<'_>,
    _blobs: &BlobStore,
    settings: &GraphProcessingSettings,
    request: SealedWorldIndex,
) -> KnowledgeResult<GraphJobView> {
    validate_loupist_id(&request.loupist_id)?;
    validate_knowledge_id(&request.world_record_id, "rec")?;
    validate_knowledge_id(&request.world_revision_id, "rev")?;
    validate_time(request.at_ms)?;
    ensure_active(settings, &request.loupist_id)?;
    if settings.paused {
        return Err(KnowledgeError::Invalid("graph processing is paused"));
    }
    let module =
        super::authority::require_record(tx, &request.loupist_id, &request.world_record_id)?;
    if module.kind != super::model::RecordKind::World {
        return Err(KnowledgeError::Invalid(
            "graph index requires a sealed World",
        ));
    }
    require_world_read(
        tx,
        &request.loupist_id,
        &request.world_record_id,
        &request.world_revision_id,
    )?;
    let stored = super::revision::load_revision(tx, &request.world_revision_id)?;
    let logical_digest = stored.revision_digest;
    let generation_id = mint_id("gen");
    let dedup_key = dedup_digest(&json!({
        "episodeKind": EPISODE_SEALED,
        "loupistId": request.loupist_id,
        "logicalDigest": logical_digest,
        "origin": "sealed_world",
        "worldRecordId": request.world_record_id,
    }))?;
    if let Some(existing) = find_dedup(
        tx,
        &request.loupist_id,
        &request.world_record_id,
        &dedup_key,
        false,
    )? {
        return Ok(existing);
    }
    let document = JobDocument {
        chain_generation_id: None,
        source_grant: None,
        source_allowance_version: 0,
        pending_call: None,
        metered_calls: BTreeMap::new(),
        phase: None,
        map_cache: None,
        map_funding: None,
        superseded_map: None,
        version: 1,
        episode_kind: EPISODE_SEALED.to_string(),
        generation_id,
        episode_key: format!("imp_{}", &logical_digest[..16]),
        previous_episode_key: None,
        name: "sealed World".to_string(),
        body: String::new(),
        source_binding: None,
        origin_chat_id: None,
        origin_message_id: None,
        origin: JobOrigin::Background,
        user_attempt: false,
        artifact_utf8: None,
        logical_digest: Some(logical_digest.clone()),
        publication_time: None,
        effective_time: None,
        reference_time: reference_time(request.at_ms),
        reference_basis: None,
        chunk_index: None,
        chunk_count: None,
        char_start: None,
        char_end: None,
        chunker: CHUNKER_PARAGRAPHS,
        source_label: default_source_label(),
        extraction: ExtractionBudget {
            model_profile: "none".to_string(),
            thinking_level: "off".into(),
            run_options: Default::default(),
            embedding_profile: settings.embedding_profile.clone(),
            max_llm_calls: 0,
            max_embedding_calls: settings.max_embedding_calls,
            timeout_ms: settings.timeout_ms,
        },
        daily_llm_calls: None,
        daily_retry_min_calls: None,
        dedup_key: dedup_key.clone(),
        mutation_sent: false,
        inference_attempted: false,
        usage_uncertain: false,
        reconciliation_cause: None,
        lease_expires_at_ms: None,
        sealed_revision_id: Some(request.world_revision_id.clone()),
        attempt_id: None,
        interrupted_attempts: 0,
        host_interruptions: 0,
        unsent_attempts: 0,
        failure: None,
        dropped: ExtractionDrops::default(),
        dropped_figures: Vec::new(),
    };
    insert_job(
        tx,
        &request.loupist_id,
        &request.world_record_id,
        &request.world_revision_id,
        &dedup_key,
        request.at_ms,
        &document,
    )
}

/// Explicitly rebuild derived state from the confirmed SQLite head. The old
/// generation remains quarantined until this new generation is confirmed.
pub fn recover_world(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    at_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    validate_loupist_id(loupist_id)?;
    validate_time(at_ms)?;
    let settings = load_settings(tx, loupist_id)?;
    ensure_active(&settings, loupist_id)?;
    let world = super::catalog::world_record(tx, loupist_id)?.ok_or(KnowledgeError::NotFound)?;
    let revision = world.revision_id.ok_or(KnowledgeError::NotFound)?;
    require_world_write(tx, loupist_id, &world.record_id, &revision)?;
    let jobs = list_jobs(tx, loupist_id)?;
    if let Some(existing) = jobs.iter().find(|job| {
        job.world_record_id == world.record_id
            && job.document.episode_kind == EPISODE_RECOVERY
            && matches!(job.status.as_str(), JOB_QUEUED | JOB_RUNNING | JOB_PAUSED)
    }) {
        // A paused recovery was never dispatched; an explicit action may resume it.
        if existing.status == JOB_PAUSED {
            write_status(
                tx,
                &existing.job_id,
                JOB_PAUSED,
                JOB_QUEUED,
                &existing.document,
            )?;
        }
        return load_job(tx, &existing.job_id);
    }
    if world_processing_busy(tx, &world.record_id, "")? {
        return Err(KnowledgeError::Invalid("World processing is still running"));
    }
    if !jobs
        .iter()
        .any(|job| job.world_record_id == world.record_id && job.status == JOB_RECONCILE)
    {
        return Err(KnowledgeError::Invalid(
            "World processing does not need recovery",
        ));
    }
    insert_world_load(
        tx,
        blobs,
        &settings,
        loupist_id,
        &world.record_id,
        &revision,
        "Recover World processing",
        at_ms,
    )
}

/// Queue the rebuild a quarantined World needs without waiting for the user.
/// The rebuild calls no model and never retries the interrupted call. A
/// rebuild that failed waits for the explicit action, so it cannot loop.
pub(crate) fn recover_world_unattended(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    at_ms: i64,
) -> KnowledgeResult<Option<GraphJobView>> {
    if recovery_status(tx, loupist_id)? != Some("reconciliation_required") {
        return Ok(None);
    }
    let last_rebuild: Option<String> = tx
        .query_row(
            "SELECT status FROM knowledge_graph_outbox
             WHERE loupist_id = ?1 AND json_valid(payload_json) AND json_extract(payload_json, '$.episodeKind') = ?2
             ORDER BY created_at_ms DESC, job_id DESC LIMIT 1",
            params![loupist_id, EPISODE_RECOVERY],
            |row| row.get(0),
        )
        .optional()?;
    if matches!(
        last_rebuild.as_deref(),
        Some(JOB_FAILED_BEFORE | JOB_RECONCILE)
    ) {
        return Ok(None);
    }
    match recover_world(tx, blobs, loupist_id, at_ms) {
        Ok(job) => Ok(Some(job)),
        // Running work, an inactive Loupist or no World yet: a later pump looks again.
        Err(
            KnowledgeError::Invalid(_) | KnowledgeError::Unauthorized(_) | KnowledgeError::NotFound,
        ) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Rebuild the derived index after a shared pack's Add or Remove, ahead of
/// queued extraction. A rebuild still waiting for an older head is cancelled
/// first. No model is called; it runs while
/// processing is paused and waits while the Loupist's processing is off.
pub(crate) fn reload_world(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    at_ms: i64,
) -> KnowledgeResult<Option<GraphJobView>> {
    validate_loupist_id(loupist_id)?;
    validate_time(at_ms)?;
    let settings = load_settings(tx, loupist_id)?;
    let Some(world) = super::catalog::world_record(tx, loupist_id)? else {
        return Ok(None);
    };
    let Some(revision) = world.revision_id else {
        return Ok(None);
    };
    invalidate_world_inputs(tx, loupist_id, &world.record_id)?;
    for job in list_jobs(tx, loupist_id)? {
        if job.world_record_id == world.record_id
            && job.document.episode_kind == EPISODE_RECOVERY
            && matches!(job.status.as_str(), JOB_QUEUED | JOB_PAUSED)
            && job.document.attempt_id.is_none()
            && !job.document.mutation_sent
            && !job.document.inference_attempted
        {
            write_status(tx, &job.job_id, &job.status, JOB_CANCELLED, &job.document)?;
        }
    }
    insert_world_load(
        tx,
        blobs,
        &settings,
        loupist_id,
        &world.record_id,
        &revision,
        "Load the World",
        at_ms,
    )
    .map(Some)
}

/// Speculative work from any Source can contain the old World's vocabulary
/// or graph. Keep attempt receipts and balances while removing derived bytes.
pub(super) fn invalidate_world_inputs(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
) -> KnowledgeResult<()> {
    // A dispatched Map may have no cached bytes yet. Keep its attempt alive
    // to settle the paid call, but fence its reply even if the prompt still
    // hashes to the same inputs. A parked predecessor remains authoritative.
    tx.execute(
        "UPDATE knowledge_graph_outbox
         SET payload_json = json_set(payload_json, '$.supersededMap', 'requeue')
         WHERE loupist_id = ?1 AND world_record_id = ?2 AND status = 'running'
           AND json_valid(payload_json)
           AND json_extract(payload_json, '$.phase') = 'map'
           AND json_extract(payload_json, '$.supersededMap') IS NULL",
        params![owner, world],
    )?;
    tx.execute(
        "UPDATE knowledge_graph_outbox
         SET payload_json = json_remove(payload_json, '$.mapCache', '$.artifactUtf8')
         WHERE loupist_id = ?1 AND world_record_id = ?2 AND json_valid(payload_json)
           AND (json_extract(payload_json, '$.mapCache') IS NOT NULL
                OR json_extract(payload_json, '$.artifactUtf8') IS NOT NULL)",
        params![owner, world],
    )?;
    super::world_extract::purge_index(tx, owner, Some(world))
}

/// Queue a local rebuild from the sealed head (recovery and reload).
#[allow(clippy::too_many_arguments)]
fn insert_world_load(
    tx: &Transaction<'_>,
    _blobs: &BlobStore,
    settings: &GraphProcessingSettings,
    loupist_id: &str,
    world_record_id: &str,
    revision: &str,
    name: &str,
    at_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    // Never reuse a possibly partially mutated generation, including a failed
    // previous recovery.
    let generation_id = mint_id("gen");
    let logical_digest = super::revision::load_revision(tx, revision)?.revision_digest;
    let dedup_key = format!("{revision}:{generation_id}");
    let document = JobDocument {
        chain_generation_id: None,
        source_grant: None,
        source_allowance_version: 0,
        pending_call: None,
        metered_calls: BTreeMap::new(),
        phase: None,
        map_cache: None,
        map_funding: None,
        superseded_map: None,
        version: 1,
        episode_kind: EPISODE_RECOVERY.into(),
        generation_id,
        episode_key: format!("imp_{}", &logical_digest[..16]),
        previous_episode_key: None,
        name: name.into(),
        body: String::new(),
        source_binding: None,
        origin_chat_id: None,
        origin_message_id: None,
        origin: JobOrigin::Background,
        user_attempt: false,
        artifact_utf8: None,
        logical_digest: Some(logical_digest),
        publication_time: None,
        effective_time: None,
        reference_time: reference_time(at_ms),
        reference_basis: None,
        chunk_index: None,
        chunk_count: None,
        char_start: None,
        char_end: None,
        chunker: CHUNKER_PARAGRAPHS,
        source_label: default_source_label(),
        extraction: ExtractionBudget {
            model_profile: "none".into(),
            thinking_level: "off".into(),
            run_options: Default::default(),
            embedding_profile: super::graph_inference::LOCAL_EMBEDDING_PROFILE.into(),
            max_llm_calls: 0,
            max_embedding_calls: settings.max_embedding_calls,
            timeout_ms: settings.timeout_ms,
        },
        daily_llm_calls: None,
        daily_retry_min_calls: None,
        dedup_key: dedup_key.clone(),
        mutation_sent: false,
        inference_attempted: false,
        usage_uncertain: false,
        reconciliation_cause: None,
        lease_expires_at_ms: None,
        sealed_revision_id: Some(revision.to_owned()),
        attempt_id: None,
        interrupted_attempts: 0,
        host_interruptions: 0,
        unsent_attempts: 0,
        failure: None,
        dropped: ExtractionDrops::default(),
        dropped_figures: Vec::new(),
    };
    insert_job(
        tx,
        loupist_id,
        world_record_id,
        revision,
        &dedup_key,
        at_ms,
        &document,
    )
}

pub fn recovery_status(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<Option<&'static str>> {
    validate_loupist_id(loupist_id)?;
    // Status refreshes need only existence, not every retained source body,
    // artifact and historical attempt in the queue.
    let recovering: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND status IN ('queued', 'running')
           AND json_valid(payload_json) AND json_extract(payload_json, '$.episodeKind') = 'world_recovery')",
        [loupist_id],
        |row| row.get(0),
    )?;
    if recovering {
        return Ok(Some("recovering"));
    }
    let interrupted: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND status = ?2)",
        params![loupist_id, JOB_RECONCILE],
        |row| row.get(0),
    )?;
    Ok(interrupted.then_some("reconciliation_required"))
}

pub(super) fn fail_recovery(tx: &Transaction<'_>, job_id: &str) -> KnowledgeResult<()> {
    let job = load_job(tx, job_id)?;
    if job.document.episode_kind != EPISODE_RECOVERY
        || !matches!(job.status.as_str(), JOB_QUEUED | JOB_RUNNING)
    {
        return Ok(());
    }
    let mut document = job.document;
    let uncertain =
        document.mutation_sent || document.inference_attempted || document.usage_uncertain;
    clear_lease(&mut document);
    let status = if uncertain {
        JOB_RECONCILE
    } else {
        JOB_FAILED_BEFORE
    };
    write_status(tx, job_id, &job.status, status, &document)?;
    if uncertain {
        let mut settings = load_settings(tx, &job.loupist_id)?;
        quarantine(&mut settings, &document.generation_id);
        store_settings(tx, &job.loupist_id, &settings)?;
    }
    Ok(())
}

pub fn get_job(
    tx: &Transaction<'_>,
    loupist_id: &str,
    job_id: &str,
) -> KnowledgeResult<GraphJobView> {
    validate_loupist_id(loupist_id)?;
    let job = load_job(tx, job_id)?;
    if job.loupist_id != loupist_id {
        return Err(KnowledgeError::NotFound);
    }
    Ok(job)
}

/// Display pause and retired-attempt details without changing queue states.
pub(super) fn processing_status(
    tx: &Transaction<'_>,
    job: &GraphJobView,
) -> KnowledgeResult<String> {
    let status = match job.status.as_str() {
        JOB_PAUSED if load_settings(tx, &job.loupist_id)?.paused => "paused",
        JOB_RECONCILED => job
            .document
            .reconciliation_cause
            .map_or(JOB_RECONCILED, ReconciliationCause::status),
        status => status,
    };
    Ok(status.into())
}

pub fn get_processing_job(
    tx: &Transaction<'_>,
    loupist_id: &str,
    job_id: &str,
) -> KnowledgeResult<GraphJobView> {
    let mut job = get_job(tx, loupist_id, job_id)?;
    job.status = processing_status(tx, &job)?;
    Ok(job)
}

/// The next runnable job of each Loupist. Sources a Chat in `hot_chats` saved
/// come before an older backlog; otherwise jobs run in the order they were
/// queued. Either way a chunk still waits for the chunk before it.
#[cfg(test)]
pub(super) fn queued_loupist_heads(
    tx: &Transaction<'_>,
    hot_chats: &[String],
) -> KnowledgeResult<Vec<GraphJobView>> {
    let mut jobs = queued_runnable(tx)?;
    jobs.sort_by_key(|job| {
        !job.document
            .origin_chat_id
            .as_ref()
            .is_some_and(|id| hot_chats.contains(id))
    });
    let mut owners = BTreeSet::new();
    jobs.retain(|job| owners.insert(job.loupist_id.clone()));
    jobs.sort_by(|a, b| (a.created_at_ms, &a.job_id).cmp(&(b.created_at_ms, &b.job_id)));
    Ok(jobs)
}

/// Every queued job whose exact predecessor has settled (or has no predecessor),
/// and recovery is not blocking its World. A job the allowance cannot admit
/// is left in this list so the caller can skip it without blocking the rest.
pub(super) fn queued_runnable(tx: &Transaction<'_>) -> KnowledgeResult<Vec<GraphJobView>> {
    let mut statement = tx.prepare(
        "WITH settled AS MATERIALIZED (
           SELECT loupist_id,world_record_id,
                  json_extract(payload_json, '$.episodeKey') AS episode_key,
                  coalesce(json_extract(payload_json,'$.chainGenerationId'),json_extract(payload_json,'$.generationId')) AS generation,
                  json_extract(payload_json, '$.sourceBinding.sourceRecordId') AS source_record,
                  json_extract(payload_json, '$.sourceBinding.sourceRevisionId') AS revision,
                  json_extract(payload_json, '$.sourceBinding.spanId') AS span
           FROM knowledge_graph_outbox WHERE status IN
             ('completed','reconciled_without_retry','cancelled_before_start') AND json_valid(payload_json)
         )
         SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM knowledge_graph_outbox candidate
         WHERE status = 'queued' AND json_valid(payload_json)
           AND (json_extract(payload_json, '$.episodeKind') = 'world_recovery'
             OR NOT EXISTS (
               SELECT 1 FROM knowledge_graph_outbox blocked
               WHERE blocked.world_record_id = candidate.world_record_id
                 AND (blocked.status = 'reconcile_required'
                   OR (blocked.status IN ('queued', 'running')
                     AND json_valid(blocked.payload_json)
                     AND json_extract(blocked.payload_json, '$.episodeKind') = 'world_recovery'))
             ))
           AND (json_extract(payload_json, '$.previousEpisodeKey') IS NULL
             OR EXISTS (
               SELECT 1 FROM settled previous
               WHERE previous.loupist_id = candidate.loupist_id
                 AND previous.world_record_id = candidate.world_record_id
                 AND previous.episode_key = json_extract(candidate.payload_json, '$.previousEpisodeKey')
                 AND previous.generation = coalesce(json_extract(candidate.payload_json,'$.chainGenerationId'),json_extract(candidate.payload_json,'$.generationId'))
                 AND previous.source_record IS json_extract(candidate.payload_json, '$.sourceBinding.sourceRecordId')
                 AND previous.revision IS json_extract(candidate.payload_json, '$.sourceBinding.sourceRevisionId')
                 AND previous.span IS json_extract(candidate.payload_json, '$.sourceBinding.spanId')
             ))
         ORDER BY created_at_ms, job_id",
    )?;
    let rows = statement.query([])?;
    readable_jobs(rows, false)
}

/// Holds for queued jobs this Loupist cannot start, from the same admission
/// the claim uses. Call this without a folder lock held: it takes the claim
/// lock first, then the folder.
pub(crate) fn queued_holds(
    store: &crate::store::SqliteStore,
    loupist_id: &str,
    now_ms: i64,
) -> KnowledgeResult<BTreeMap<String, JobHold>> {
    let limits = allowance_limits(store);
    let admission = crate::scheduled_tasks::allowance::Admission::prepare(store, Some(loupist_id))
        .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
    let mut connection = store
        .lock_loupist_read(loupist_id)
        .map_err(|_| KnowledgeError::LockPoisoned)?;
    let tx = connection.transaction()?;
    let state = admission
        .state(Some(&tx), limits, now_ms)
        .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
    let settings = load_settings(&tx, loupist_id)?;
    let mut holds = BTreeMap::new();
    for job in list_jobs_with_status(&tx, loupist_id, JOB_QUEUED)? {
        let calls = dispatch_calls(&tx, &job)?;
        if let Some(hold) = world_attempt_hold(&state, &job, calls, &settings) {
            holds.insert(job.job_id, job_hold(hold));
        }
    }
    Ok(holds)
}

fn job_hold(hold: crate::scheduled_tasks::allowance::Hold) -> JobHold {
    use crate::scheduled_tasks::allowance::HoldReason;
    JobHold {
        cause: match hold.reason {
            HoldReason::Allowance => JobHoldCause::Allowance,
            HoldReason::PlanLimit => JobHoldCause::PlanLimit,
            HoldReason::OutOfCredit => JobHoldCause::OutOfCredit,
        },
        provider: hold.provider,
    }
}

/// World jobs still to run in this database: queued or running.
pub(crate) fn backlog(tx: &Transaction<'_>) -> KnowledgeResult<u64> {
    backlog_in_connection(tx)
}

pub(crate) fn backlog_in_connection(connection: &rusqlite::Connection) -> KnowledgeResult<u64> {
    Ok(connection.query_row(
        "SELECT COUNT(*) FROM knowledge_graph_outbox WHERE status IN (?1, ?2)",
        params![JOB_QUEUED, JOB_RUNNING],
        |row| row.get::<_, i64>(0),
    )? as u64)
}

/// Source records whose relationships are not on the Map yet: a job for them is
/// queued, running or paused.
fn sources_awaiting_world(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<BTreeSet<String>> {
    let mut statement = tx.prepare(
        "SELECT DISTINCT json_extract(payload_json, '$.sourceBinding.sourceRecordId')
         FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND status IN (?2, ?3, ?4)
           AND json_extract(payload_json, '$.sourceBinding.sourceRecordId') IS NOT NULL",
    )?;
    let rows = statement.query_map(
        params![loupist_id, JOB_QUEUED, JOB_RUNNING, JOB_PAUSED],
        |row| row.get::<_, String>(0),
    )?;
    rows.collect::<Result<BTreeSet<_>, _>>()
        .map_err(KnowledgeError::from)
}

/// What the user sees for a Source. A running chunk takes precedence over
/// later chunks waiting for it. A retired chunk, whose text never reached
/// World, outranks the chunks that completed after it, and a stop the user can
/// act on outranks a retired chunk. A queued tail after a parked chunk cannot
/// start on its own, even if a legacy receipt kept it marked queued. A chunk
/// World read before its Source was known as price data outranks the rest.
pub(super) fn source_status_job(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<Option<GraphJobView>> {
    let job_id = tx
        .query_row(
            "WITH RECURSIVE source_jobs AS MATERIALIZED (
               SELECT job_id, status, created_at_ms, episode_key, previous_key
               FROM (
                 SELECT o.job_id, o.status, o.created_at_ms,
                        json_extract(o.payload_json, '$.episodeKey') AS episode_key,
                        json_extract(o.payload_json, '$.previousEpisodeKey') AS previous_key,
                        ROW_NUMBER() OVER (
                          PARTITION BY COALESCE(json_extract(o.payload_json, '$.episodeKey'), o.job_id)
                          ORDER BY o.created_at_ms DESC, o.job_id DESC
                        ) AS ep_rank
                 FROM knowledge_graph_outbox o
                 LEFT JOIN knowledge_record_heads h
                   ON h.record_id = ?2
                 WHERE o.loupist_id = ?1
                   AND json_extract(o.payload_json, '$.sourceBinding.sourceRecordId') = ?2
                   AND (
                     h.revision_id IS NULL
                     OR json_extract(o.payload_json, '$.sourceBinding.sourceRevisionId') = h.revision_id
                   )
               )
               WHERE ep_rank = 1
             ), parked(episode_key) AS (
               SELECT episode_key FROM source_jobs WHERE status IN ('paused_budget', 'reconcile_required', 'failed_extraction', 'failed_before_mutation')
               UNION
               SELECT follower.episode_key FROM source_jobs follower JOIN parked
                 ON follower.previous_key = parked.episode_key
               WHERE follower.status IN ('queued', 'paused_budget')
             )
             SELECT job_id FROM source_jobs
             WHERE status NOT IN ('queued', 'paused_budget') OR NOT EXISTS (
               SELECT 1 FROM parked WHERE parked.episode_key = source_jobs.previous_key
             )
             ORDER BY (status = 'running') DESC, (status = 'queued') DESC,
                      (status = 'cancelled_before_start') ASC,
                      (status = 'price_data') ASC, (status = 'completed') ASC,
                      (status = 'reconciled_without_retry') ASC, created_at_ms DESC, job_id DESC
             LIMIT 1",
            params![loupist_id, record_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    job_id.map(|id| load_job(tx, &id)).transpose()
}

/// Whether a job's status is final. A queued, running or paused job may still
/// read its Source; every other status means the World has published what it
/// read, or cannot read more from it (failed, cancelled, quarantined, reconciled).
pub(super) fn final_status(status: &str) -> bool {
    !matches!(status, JOB_QUEUED | JOB_RUNNING | JOB_PAUSED)
}

/// The Sources among `sources` the World is through with: no job of theirs is
/// queued or running, and a job for the Source's current revision has any
/// other status. A job that failed or was quarantined counts, because the
/// World cannot reveal more from it, and so does a paused one: a chunk whose
/// frozen allowance cannot fund an extraction, or a queue the user paused,
/// is not read without the user's action, and the resume that lets it settle
/// rechecks learning then. A Source with no job at all, or whose latest
/// revision has none, is not processed. Method learning reads this before
/// judging a pending page by the claims on the Sources it cites.
pub(super) fn processed_sources(
    tx: &Transaction<'_>,
    loupist_id: &str,
    sources: &BTreeSet<String>,
) -> KnowledgeResult<BTreeSet<String>> {
    let mut statement = tx.prepare(&format!(
        "SELECT source,
                SUM(status IN ('{queued}', '{running}')) AS pending,
                COUNT(*) FILTER (WHERE status NOT IN ('{queued}', '{running}') AND revision = head) AS done
         FROM (SELECT o.status,
                      json_extract(o.payload_json, '$.sourceBinding.sourceRecordId') AS source,
                      json_extract(o.payload_json, '$.sourceBinding.sourceRevisionId') AS revision,
                      h.revision_id AS head
               FROM knowledge_graph_outbox o
               JOIN knowledge_record_heads h
                 ON h.record_id = json_extract(o.payload_json, '$.sourceBinding.sourceRecordId')
               WHERE o.loupist_id = ?1 AND json_valid(o.payload_json)
                 AND json_extract(o.payload_json, '$.sourceBinding.sourceRecordId')
                     IN (SELECT value FROM json_each(?2)))
         GROUP BY source",
        queued = JOB_QUEUED,
        running = JOB_RUNNING,
    ))?;
    let rows = statement.query_map(
        params![loupist_id, serde_json::to_string(sources)?],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        },
    )?;
    let mut processed = BTreeSet::new();
    for row in rows {
        let (source, pending, done) = row?;
        if pending == 0 && done > 0 {
            processed.insert(source);
        }
    }
    Ok(processed)
}

pub fn list_jobs(tx: &Transaction<'_>, loupist_id: &str) -> KnowledgeResult<Vec<GraphJobView>> {
    validate_loupist_id(loupist_id)?;
    let mut statement = tx.prepare(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM knowledge_graph_outbox WHERE loupist_id = ?1 AND json_valid(payload_json)
           AND json_extract(payload_json, '$.episodeKind') != ?2
         ORDER BY created_at_ms, job_id",
    )?;
    let rows = statement.query(params![loupist_id, EPISODE_ALLOWANCE])?;
    readable_jobs(rows, false)
}

pub fn pause_processing(
    tx: &Transaction<'_>,
    settings: &mut GraphProcessingSettings,
    loupist_id: &str,
) -> KnowledgeResult<u32> {
    validate_loupist_id(loupist_id)?;
    settings.paused = true;
    let mut changed = 0;
    for job in list_jobs_with_status(tx, loupist_id, JOB_QUEUED)? {
        if job.document.episode_kind == EPISODE_RECOVERY {
            continue;
        }
        let mut document = job.document;
        document.lease_expires_at_ms = None;
        if write_status(tx, &job.job_id, JOB_QUEUED, JOB_PAUSED, &document)? {
            changed += 1;
        }
    }
    Ok(changed)
}

fn has_unsettled_attempt(document: &JobDocument) -> bool {
    document.mutation_sent
        || document.usage_uncertain
        || document.attempt_id.is_some()
        || document.lease_expires_at_ms.is_some()
}

/// Older daily stops cleared the reservation and lease but left the
/// inference flag set. They did not record the failed reservation's size,
/// so use the ordinary admission minimum with the calls still available.
fn daily_recovery_minimum(job: &GraphJobView) -> Option<u32> {
    let document = &job.document;
    if document.episode_kind != EPISODE_SPAN
        || document.user_attempt
        || document.failure.is_some()
        || has_unsettled_attempt(document)
        || document.extraction.max_embedding_calls == 0
    {
        return None;
    }
    document.daily_retry_min_calls.or_else(|| {
        let remaining = document.extraction.max_llm_calls;
        (job.status == JOB_PAUSED
            && document.inference_attempted
            && remaining >= 2
            && document.source_grant.is_none_or(|grant| remaining < grant))
        .then_some(remaining.min(MIN_EPISODE_CALLS))
    })
}

fn blocks_resume(job: &GraphJobView) -> bool {
    let document = &job.document;
    if has_unsettled_attempt(document)
        || document.failure.as_ref().is_some_and(|failure| {
            matches!(
                failure.kind,
                JobFailureKind::WorldFull
                    | JobFailureKind::ModelAllowance
                    | JobFailureKind::EmbeddingAllowance
            )
        })
    {
        return true;
    }
    if let Some(minimum) = daily_recovery_minimum(job) {
        return document.extraction.max_llm_calls < minimum;
    }
    document.inference_attempted
        || (document.episode_kind == EPISODE_SPAN
            && !document
                .map_cache
                .as_ref()
                .is_some_and(|m| m.mapped.is_empty())
            && (document.extraction.max_embedding_calls == 0
                || (document.previous_episode_key.is_none()
                    && document.extraction.max_llm_calls == 0)))
}

pub fn resume_processing(
    tx: &Transaction<'_>,
    settings: &mut GraphProcessingSettings,
    loupist_id: &str,
) -> KnowledgeResult<u32> {
    validate_loupist_id(loupist_id)?;
    let mut changed = 0;
    let jobs = list_jobs_with_status(tx, loupist_id, JOB_PAUSED)?;
    let mut blocked = jobs
        .iter()
        .filter(|job| blocks_resume(job))
        .map(|job| job.job_id.clone())
        .collect::<BTreeSet<_>>();
    // A follower cannot run while its spent predecessor stays parked. Keep
    // the whole stopped tail visible as stopped until the explicit retry.
    loop {
        let blocked_keys = jobs
            .iter()
            .filter(|job| blocked.contains(&job.job_id))
            .map(|job| job.document.episode_key.as_str())
            .collect::<BTreeSet<_>>();
        let descendants = jobs
            .iter()
            .filter(|job| {
                job.document
                    .previous_episode_key
                    .as_ref()
                    .is_some_and(|key| blocked_keys.contains(key.as_str()))
            })
            .map(|job| job.job_id.clone())
            .collect::<BTreeSet<_>>();
        let before = blocked.len();
        blocked.extend(descendants);
        if blocked.len() == before {
            break;
        }
    }
    for job in jobs {
        // Resume a queue entry that can safely run on its remaining budget.
        if blocked.contains(&job.job_id)
            || settings
                .inactive_loupists
                .iter()
                .any(|loupist| loupist == loupist_id)
            || settings
                .quarantined_generations
                .contains(&job.document.generation_id)
        {
            continue;
        }
        let minimum = daily_recovery_minimum(&job);
        let mut document = job.document;
        if minimum.is_some() {
            document.daily_retry_min_calls = minimum;
            document.inference_attempted = false;
        }
        if write_status(tx, &job.job_id, JOB_PAUSED, JOB_QUEUED, &document)? {
            changed += 1;
        }
    }
    settings.paused = false;
    Ok(changed)
}

/// Explicit Source action only: fund one stopped span again. Resume and the
/// scheduler never call this, so each fresh allowance requires another action.
pub fn retry_source_processing(
    tx: &Transaction<'_>,
    settings: &GraphProcessingSettings,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<GraphJobView> {
    retry_source_with_allowance(tx, settings, loupist_id, record_id, None)
}

/// The single-Source retry the bridge runs. The admission lock is dropped as
/// soon as the folder transaction commits, before the hold lookup takes it
/// again. Holding it across that lookup blocks every later admission, so Read
/// now never returns or wakes the worker.
pub fn retry_admitted_source(
    store: &crate::store::SqliteStore,
    loupist_id: &str,
    record_id: &str,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let limits = allowance_limits(store);
    let job = {
        let admission =
            crate::scheduled_tasks::allowance::Admission::prepare(store, Some(loupist_id))
                .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
        let mut connection = store
            .lock_loupist(loupist_id)
            .map_err(|_| KnowledgeError::LockPoisoned)?;
        let tx = connection.transaction()?;
        let state = admission
            .state(Some(&tx), limits, now_ms)
            .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
        let settings = load_settings(&tx, loupist_id)?;
        let job = retry_source_with_allowance(&tx, &settings, loupist_id, record_id, Some(&state))?;
        tx.commit()?;
        drop(admission);
        job
    };
    let holds = queued_holds(store, loupist_id, now_ms);
    Ok(committed_retry(job, holds))
}

/// The retry is already saved. A hold lookup that fails leaves the hold unset
/// and still returns the job, so the caller can wake the worker.
fn committed_retry(
    mut job: GraphJobView,
    holds: KnowledgeResult<BTreeMap<String, JobHold>>,
) -> GraphJobView {
    if let Ok(holds) = holds {
        job.hold = holds.get(&job.job_id).cloned();
    }
    job
}

/// [`retry_source_processing`], and Read now for a job the daily allowance is
/// holding. That job is still queued: promote it to a user attempt in place
/// and keep the Source calls it has left. An admitted queued job is unchanged
/// and still refused as active.
pub fn retry_source_with_allowance(
    tx: &Transaction<'_>,
    settings: &GraphProcessingSettings,
    loupist_id: &str,
    record_id: &str,
    allowance: Option<&crate::scheduled_tasks::allowance::AllowanceState>,
) -> KnowledgeResult<GraphJobView> {
    validate_loupist_id(loupist_id)?;
    let source = super::authority::require_record(tx, loupist_id, record_id)?;
    if source.kind != super::RecordKind::Source {
        return Err(KnowledgeError::Invalid("retry requires a Source"));
    }
    let jobs = list_jobs(tx, loupist_id)?
        .into_iter()
        .filter(|job| {
            job.document.source_binding.as_ref().is_some_and(|binding| {
                binding.source_record_id == record_id
                    && Some(&binding.source_revision_id) == source.head_revision_id.as_ref()
            })
        })
        .collect::<Vec<_>>();
    if jobs.iter().any(|job| job.status == JOB_PRICE_DATA) {
        return Err(KnowledgeError::Invalid(
            "Source is price data, which World building does not read",
        ));
    }
    // Read now can promote a deferred attempt even after the daily hold
    // lifts. Keep the Source budget it still has.
    if let Some(job) = jobs.iter().find(|job| {
        matches!(job.status.as_str(), JOB_QUEUED | JOB_PAUSED)
            && daily_recovery_minimum(job)
                .is_some_and(|minimum| job.document.extraction.max_llm_calls >= minimum)
    }) {
        if !ready_to_run(settings, job) {
            return Err(KnowledgeError::Invalid(
                "enable World building before retrying",
            ));
        }
        let mut document = job.document.clone();
        document.daily_retry_min_calls = None;
        document.inference_attempted = false;
        document.user_attempt = true;
        document.origin = JobOrigin::Chat;
        write_status(tx, &job.job_id, &job.status, JOB_QUEUED, &document)?;
        if job.status == JOB_PAUSED {
            // Earlier versions parked the unfunded tail behind the daily
            // stop. Requeue that tail so it can inherit the head's unused calls.
            for follower in source_episode_tail(&jobs, job)?.into_iter().skip(1) {
                if follower.status != JOB_PAUSED {
                    continue;
                }
                if blocks_resume(follower) || follower.document.inference_attempted {
                    break;
                }
                write_status(
                    tx,
                    &follower.job_id,
                    JOB_PAUSED,
                    JOB_QUEUED,
                    &follower.document,
                )?;
            }
        }
        return load_job(tx, &job.job_id);
    }
    if let Some(allowance) = allowance {
        let mut held = None;
        for job in &jobs {
            if job.status != JOB_QUEUED {
                continue;
            }
            let calls = dispatch_calls(tx, job)?;
            if world_attempt_hold(allowance, job, calls, settings).is_some() {
                held = Some(job);
                break;
            }
        }
        if let Some(job) = held {
            let mut document = job.document.clone();
            document.user_attempt = true;
            document.origin = JobOrigin::Chat;
            write_status(tx, &job.job_id, JOB_QUEUED, JOB_QUEUED, &document)?;
            return load_job(tx, &job.job_id);
        }
    }
    // Never refill while this Source is active or needs reconciliation.
    if jobs.iter().any(|job| {
        matches!(job.status.as_str(), JOB_RUNNING | JOB_RECONCILE)
            || (job.status == JOB_QUEUED
                && (job.document.extraction.max_llm_calls >= 2
                    || job.document.map_cache.is_some()
                    || job.document.previous_episode_key.is_none()))
    }) {
        return Err(KnowledgeError::Invalid(
            "Source processing is active or uncertain",
        ));
    }
    // A stopped chunk can run once the one before it is settled for good:
    // completed, or retired after reconciliation. A retired chunk stays as it
    // ended; none of its calls run again.
    let head = jobs
        .iter()
        .find(|job| {
            job_retryable(job)
                && job
                    .document
                    .previous_episode_key
                    .as_ref()
                    .is_none_or(|key| {
                        jobs.iter().any(|previous| {
                            previous.document.episode_key == *key
                                && matches!(
                                    previous.status.as_str(),
                                    JOB_COMPLETED | JOB_RECONCILED
                                )
                        })
                    })
        })
        .ok_or(KnowledgeError::Invalid(
            "Source has no stopped span to retry",
        ))?;
    if !ready_to_run(settings, head)
        || settings
            .quarantined_generations
            .contains(&head.document.generation_id)
        || generation_needs_reconcile(
            tx,
            loupist_id,
            &head.world_record_id,
            &head.document.generation_id,
        )?
        || settings.max_llm_calls < 2
        || settings.max_embedding_calls == 0
    {
        return Err(KnowledgeError::Invalid(
            "enable World building with a sufficient allowance before retrying",
        ));
    }
    let world_full = head
        .document
        .failure
        .as_ref()
        .is_some_and(|failure| failure.kind == JobFailureKind::WorldFull);
    let stopped = matches!(
        head.status.as_str(),
        JOB_FAILED_EXTRACTION | JOB_FAILED_BEFORE
    );
    if !stopped
        && !world_full
        && daily_recovery_minimum(head).is_none()
        && head.document.extraction.max_llm_calls >= 2
        && head.document.extraction.max_embedding_calls > 0
    {
        return Err(KnowledgeError::Invalid("Source allowance has not run out"));
    }
    let tail = source_episode_tail(&jobs, head)?;
    // A dispatched/uncertain follower is never silently reset with the head.
    if tail.iter().any(|job| {
        !matches!(
            job.status.as_str(),
            JOB_PAUSED | JOB_QUEUED | JOB_FAILED_EXTRACTION | JOB_FAILED_BEFORE
        ) || job.document.mutation_sent
            || job.document.usage_uncertain
            || job.document.attempt_id.is_some()
            || job.document.lease_expires_at_ms.is_some()
            || (job.job_id != head.job_id && job.document.inference_attempted)
    }) {
        return Err(KnowledgeError::Invalid(
            "Source attempt cannot safely be retried",
        ));
    }
    for (index, job) in tail.iter().enumerate() {
        let mut document = job.document.clone();
        document.extraction = budget(settings);
        document.source_grant = Some(document.extraction.max_llm_calls);
        document.source_allowance_version = 1;
        document.extraction.max_embedding_calls =
            share_budget(settings.max_embedding_calls, tail.len(), index);
        document.map_funding = None;
        document.daily_retry_min_calls = None;
        if index > 0 {
            document.extraction.max_llm_calls = 0;
        }
        document.inference_attempted = false;
        document.interrupted_attempts = 0;
        document.host_interruptions = 0;
        document.unsent_attempts = 0;
        document.user_attempt = true;
        document.origin = JobOrigin::Chat;
        document.failure = None;
        document.reconciliation_cause = None;
        document.dropped = ExtractionDrops::default();
        document.dropped_figures.clear();
        write_status(tx, &job.job_id, &job.status, JOB_QUEUED, &document)?;
    }
    load_job(tx, &head.job_id)
}

fn source_episode_tail<'a>(
    jobs: &'a [GraphJobView],
    head: &'a GraphJobView,
) -> KnowledgeResult<Vec<&'a GraphJobView>> {
    let mut tail = vec![head];
    let mut episode_key = &head.document.episode_key;
    while let Some(next) = jobs.iter().find(|job| {
        map_jobs::same_chain(job, head)
            && job.document.previous_episode_key.as_ref() == Some(episode_key)
    }) {
        if tail.iter().any(|job| job.job_id == next.job_id) {
            return Err(KnowledgeError::Invalid("Source episode chain is invalid"));
        }
        tail.push(next);
        episode_key = &next.document.episode_key;
    }
    Ok(tail)
}

/// The most Sources one "Continue all" may name.
pub const MAX_CONTINUED_SOURCES: usize = 1_000;

/// How many named Sources were queued or skipped.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SourcesRetried {
    /// Sources given a fresh allowance and queued again.
    pub continued: u32,
    /// Sources left as they were.
    pub skipped: u32,
}

/// Explicit action only: [`retry_source_processing`] for each Source the user
/// confirmed, in one transaction. The confirmation named `confirmed_llm_calls`
/// requests per Source; when the saved allowance differs, nothing runs, so a
/// batch never spends more than the user agreed to. A Source the single retry
/// refuses (still queued after an earlier click, running, uncertain, retired,
/// price data or gone) is skipped and counted. A paid or uncertain call is never
/// repeated: each Source is the same retry its Try again makes.
pub fn retry_sources_processing(
    tx: &Transaction<'_>,
    settings: &GraphProcessingSettings,
    loupist_id: &str,
    record_ids: &[String],
    confirmed_llm_calls: u32,
) -> KnowledgeResult<SourcesRetried> {
    validate_source_batch(settings, loupist_id, record_ids, confirmed_llm_calls)?;
    let mut retried = SourcesRetried::default();
    let unique: BTreeSet<&str> = record_ids.iter().map(String::as_str).collect();
    for record_id in unique {
        match retry_source_processing(tx, settings, loupist_id, record_id) {
            Ok(_) => retried.continued += 1,
            // Every refusal comes before the retry writes anything.
            Err(KnowledgeError::Invalid(_) | KnowledgeError::NotFound) => retried.skipped += 1,
            Err(error) => return Err(error),
        }
    }
    Ok(retried)
}

fn validate_source_batch(
    settings: &GraphProcessingSettings,
    loupist_id: &str,
    record_ids: &[String],
    confirmed_llm_calls: u32,
) -> KnowledgeResult<()> {
    validate_loupist_id(loupist_id)?;
    if record_ids.is_empty() || record_ids.len() > MAX_CONTINUED_SOURCES {
        return Err(KnowledgeError::Invalid(
            "name between 1 and 1000 Sources to continue",
        ));
    }
    if settings.max_llm_calls != confirmed_llm_calls {
        return Err(KnowledgeError::AllowanceChanged);
    }
    Ok(())
}

impl super::KnowledgeWrite<'_> {
    /// Re-enqueue completed reads explicitly confirmed for the current restored head.
    /// The old jobs and receipts stay available, and each restored head admits a
    /// span's reread only once. Ordinary retry continues to skip completed jobs.
    pub fn reread_restored_sources(
        &self,
        settings: &GraphProcessingSettings,
        loupist_id: &str,
        restored_revision_id: &str,
        record_ids: &[String],
        confirmed_llm_calls: u32,
        at_ms: i64,
    ) -> KnowledgeResult<SourcesRetried> {
        validate_source_batch(settings, loupist_id, record_ids, confirmed_llm_calls)?;
        validate_time(at_ms)?;
        let tx = self.tx;
        let world =
            super::catalog::world_record(tx, loupist_id)?.ok_or(KnowledgeError::NotFound)?;
        require_world_write(tx, loupist_id, &world.record_id, restored_revision_id)?;
        let (from, to): (i64, i64) = tx
            .query_row(
                "SELECT json_extract(g.origin, '$.checkpointSeq'), r.seq
             FROM knowledge_growth_events g
             JOIN knowledge_world_revisions r ON r.world_record_id = g.record_id
             WHERE g.loupist_id = ?1 AND g.record_id = ?2 AND g.kind = 'world_restored'
               AND r.revision_id = ?3 AND r.origin = 'restore'
               AND json_extract(g.publication_json, '$.revisionId') = r.revision_id",
                params![loupist_id, world.record_id, restored_revision_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or(KnowledgeError::Invalid(
                "World reread requires a restored head",
            ))?;
        let mut query = tx.prepare_cached(
            "SELECT e.source_record_id, e.span_id,
                    coalesce(json_extract(j.payload_json, '$.sourceBinding.bindingRole'), 'extracted_from')
             FROM knowledge_world_episodes e
             JOIN knowledge_world_revisions r ON r.world_record_id = e.world_record_id
               AND r.revision_id = e.sealed_revision_id
             JOIN knowledge_graph_outbox j ON j.job_id = e.job_id AND j.status = 'completed'
             WHERE e.loupist_id = ?1 AND e.world_record_id = ?2 AND r.seq > ?3 AND r.seq < ?4
             ORDER BY r.seq DESC",
        )?;
        let mut completed = BTreeMap::<String, BTreeMap<String, String>>::new();
        for row in query.query_map(params![loupist_id, world.record_id, from, to], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })? {
            let (source, span, role) = row?;
            completed
                .entry(source)
                .or_default()
                .entry(span)
                .or_insert(role);
        }
        let busy: BTreeSet<_> = list_jobs(tx, loupist_id)?
            .into_iter()
            .filter(|job| {
                matches!(
                    job.status.as_str(),
                    JOB_QUEUED | JOB_RUNNING | JOB_PAUSED | JOB_RECONCILE | JOB_PRICE_DATA
                )
            })
            .filter_map(|job| {
                job.document
                    .source_binding
                    .map(|binding| binding.source_record_id)
            })
            .collect();
        let mut result = SourcesRetried::default();
        for record_id in record_ids
            .iter()
            .map(String::as_str)
            .collect::<BTreeSet<_>>()
        {
            let mut queued = false;
            if let Some(spans) = completed
                .remove(record_id)
                .filter(|_| !busy.contains(record_id))
            {
                let source = match super::revision::current_source(tx, loupist_id, record_id) {
                    Ok(source) => source,
                    Err(KnowledgeError::NotFound) => {
                        result.skipped += 1;
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                let body = serde_json::from_str(source.payload_json()?)?;
                let spans: Vec<_> = spans
                    .into_iter()
                    .filter(|(span, _)| payload_has_span(&body, span))
                    .collect();
                let count = spans.len();
                // Preserve the confirmed allowance across all selected spans of this Source.
                if count > 0
                    && count <= (confirmed_llm_calls / 2) as usize
                    && count <= settings.max_embedding_calls as usize
                {
                    for (index, (span_id, binding_role)) in spans.into_iter().enumerate() {
                        let mut allowance = settings.clone();
                        allowance.max_llm_calls = share_budget(confirmed_llm_calls, count, index);
                        allowance.max_embedding_calls =
                            share_budget(settings.max_embedding_calls, count, index);
                        let (_, added) = accept_cut_for(
                            tx,
                            self.blobs,
                            &allowance,
                            AddToWorld {
                                loupist_id: loupist_id.to_owned(),
                                world_record_id: world.record_id.clone(),
                                world_revision_id: restored_revision_id.to_owned(),
                                source_record_id: record_id.to_owned(),
                                source_revision_id: source.revision_id.clone(),
                                span_id,
                                at_ms,
                                binding_role,
                            },
                            CURRENT_CHUNKER,
                            EpisodeAdmission::RestoreReread,
                            None,
                        )?;
                        queued |= added;
                    }
                }
            }
            if queued {
                result.continued += 1;
            } else {
                result.skipped += 1;
            }
        }
        Ok(result)
    }
}

/// Called once after acquiring the app-data lock and reclaiming orphaned processes.
/// No prior process can still own these running attempts; wall-clock lease expiry
/// is irrelevant on startup. The app quit, crashed or lost power during each of
/// them, so a Source's attempt runs again within its host allowance
/// ([`host_interrupted`]), then once more (`retry_once`); any other dispatched
/// or uncertain call is never replayed.
#[cfg(test)]
pub(crate) fn recover_interrupted(tx: &Transaction<'_>) -> KnowledgeResult<u32> {
    recover_interrupted_in(tx, "main", None)
}

/// Startup recovery. A review reservation left by a crash is counted on the
/// ledger before it is released. The catalog store records that row when this
/// database is a Loupist folder.
pub(crate) fn recover_with_usage(
    store: &crate::store::SqliteStore,
    tx: &Transaction<'_>,
) -> KnowledgeResult<u32> {
    recover_interrupted_in(tx, "main", Some(store))
}

pub(crate) fn pause_copied_processing(
    tx: &Transaction<'_>,
    loupist: &str,
    schema: &str,
) -> KnowledgeResult<()> {
    let mut settings = load_settings_in(tx, loupist, schema)?;
    settings.paused = true;
    store_settings_in(tx, loupist, &settings, schema)?;
    recover_interrupted_in(tx, schema, None)?;
    Ok(())
}

fn recover_interrupted_in(
    tx: &Transaction<'_>,
    schema: &str,
    store: Option<&crate::store::SqliteStore>,
) -> KnowledgeResult<u32> {
    // A damaged outbox can lack the expression indexes that normally reject
    // malformed JSON on write. Report these rows once during startup, including
    // completed rows that learning and the scheduler must still scan.
    let mut malformed = tx.prepare(&format!(
        "SELECT job_id FROM {schema}.knowledge_graph_outbox WHERE NOT json_valid(payload_json)"
    ))?;
    let mut rows = malformed.query([])?;
    while let Some(row) = rows.next()? {
        log_skipped_job(row, "invalid_json")?;
    }
    map_jobs::recover_legacy_chains(tx, schema)?;
    let mut changed = 0;
    for mut job in list_running(tx, schema, true)? {
        call_transfer::recover(store, tx, &mut job)?;
        if job.document.episode_kind == EPISODE_ALLOWANCE {
            if account_allowance_reservation(store, tx, &job).is_ok()
                && release_allowance_job(tx, &job, schema)?
            {
                changed += 1;
            }
            continue;
        }
        let mut settings = load_settings_in(tx, &job.loupist_id, schema)?;
        let mut document = job.document.clone();
        if let Some(disposition) = document.superseded_map {
            let status = if disposition == SupersededMap::Park || settings.paused {
                JOB_PAUSED
            } else {
                JOB_QUEUED
            };
            document.inference_attempted = false;
            document.map_cache = None;
            clear_lease(&mut document);
            if write_status_in(tx, &job.job_id, JOB_RUNNING, status, &document, schema)? {
                changed += 1;
            }
            continue;
        }
        let retried = host_interrupted(&mut document) || retry_once(&mut document);
        let uncertain = !retried
            && (document.mutation_sent || document.inference_attempted || document.usage_uncertain);
        let next = if uncertain {
            quarantine(&mut settings, &document.generation_id);
            document.reconciliation_cause = Some(ReconciliationCause::Interrupted);
            JOB_RECONCILE
        } else {
            requeued(&settings, &document)
        };
        clear_lease(&mut document);
        if write_status_in(tx, &job.job_id, JOB_RUNNING, next, &document, schema)? {
            changed += 1;
        }
        if uncertain {
            store_settings_in(tx, &job.loupist_id, &settings, schema)?;
        }
    }
    source_allowance::upgrade_queued(tx, schema)?;
    Ok(changed)
}

/// Reclaim abandoned attempts during normal scheduling. A live host worker is
/// excluded even if queueing or sleep took it past its wall-clock lease.
pub(super) fn recover_expired(
    store: Option<&crate::store::SqliteStore>,
    tx: &Transaction<'_>,
    now_ms: i64,
    live_attempts: &std::collections::HashSet<String>,
) -> KnowledgeResult<Vec<String>> {
    let mut reclaimed = Vec::new();
    for mut job in list_running(tx, "main", false)? {
        if job.document.episode_kind == EPISODE_ALLOWANCE {
            continue;
        }
        if job
            .document
            .attempt_id
            .as_ref()
            .is_some_and(|id| live_attempts.contains(id))
            || job
                .document
                .lease_expires_at_ms
                .is_some_and(|expiry| expiry > now_ms)
        {
            continue;
        }
        if job.document.pending_call.is_some() {
            call_transfer::recover(store, tx, &mut job)?;
            write_status(tx, &job.job_id, JOB_RUNNING, JOB_RUNNING, &job.document)?;
        }
        let mut settings = load_settings(tx, &job.loupist_id)?;
        let mut document = job.document.clone();
        if document.attempt_id.is_none() {
            document.attempt_id = Some(mint_id("atm"));
            write_status(tx, &job.job_id, JOB_RUNNING, JOB_RUNNING, &document)?;
        }
        if map_jobs::settle_superseded_map(tx, &job, &settings)?.is_some() {
            reclaimed.push(job.job_id);
            continue;
        }
        finish_unpublished(
            tx,
            &mut settings,
            &job.job_id,
            document.attempt_id.as_deref().unwrap_or_default(),
            Unpublished {
                paid: job.document.inference_attempted,
                uncertain: job.document.usage_uncertain,
                cause: Some(ReconciliationCause::Interrupted),
                suspended: job.document.phase.is_some(),
                ..Unpublished::default()
            },
            now_ms,
        )?;
        store_settings(tx, &job.loupist_id, &settings)?;
        reclaimed.push(job.job_id);
    }
    Ok(reclaimed)
}

/// Only the caller that changes QUEUED to RUNNING owns dispatch authority.
/// Observing an existing attempt never grants permission to invoke its worker.
pub(super) fn claim_running(
    tx: &Transaction<'_>,
    settings: &GraphProcessingSettings,
    job_id: &str,
    now_ms: i64,
    allowance: Option<&crate::scheduled_tasks::allowance::AllowanceState>,
) -> KnowledgeResult<GraphJobClaim> {
    claim_running_for(tx, settings, job_id, now_ms, allowance, false)
}

fn claim_running_for(
    tx: &Transaction<'_>,
    settings: &GraphProcessingSettings,
    job_id: &str,
    now_ms: i64,
    allowance: Option<&crate::scheduled_tasks::allowance::AllowanceState>,
    phased: bool,
) -> KnowledgeResult<GraphJobClaim> {
    let mut job = load_job(tx, job_id)?;
    if job.status != JOB_QUEUED {
        return Ok(GraphJobClaim::Existing(job));
    }
    if !ready_to_run(settings, &job) {
        return Ok(GraphJobClaim::Existing(job));
    }
    let phase_claim = phased && job.document.episode_kind == EPISODE_SPAN;
    let starts_map = phase_claim && job.document.map_cache.is_none();
    if starts_map && !map_jobs::map_slot_available(tx, &job.loupist_id)? {
        return Ok(GraphJobClaim::Existing(job));
    }
    let busy = if phase_claim {
        tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox WHERE loupist_id=?1
            AND world_record_id=?2 AND job_id<>?3 AND (
              (status='running' AND coalesce(json_extract(payload_json,'$.phase'),'')<>'map')
              OR (status IN ('queued','running') AND json_extract(payload_json,'$.episodeKind') IN ('world_recovery','sealed_snapshot'))
            ))",params![job.loupist_id,job.world_record_id,job_id],|r|r.get::<_,bool>(0))?
    } else {
        world_processing_busy(tx, &job.world_record_id, &job.job_id)?
    };
    if busy {
        return Ok(GraphJobClaim::Existing(job));
    }
    if phased
        && job.document.previous_episode_key.is_some()
        && job.document.map_funding.is_none()
        && job.document.extraction.max_llm_calls > 0
    {
        job.document.map_funding = Some(MapFunding::Independent);
    }
    let mut carried_from: Option<GraphJobView> = None;
    if job.document.previous_episode_key.is_some() {
        let previous = predecessor(tx, &job)?;
        if phased && previous.as_ref().is_none_or(|p| !funds_follower(&p.status)) {
            return Ok(GraphJobClaim::Existing(job));
        }
        if let Some(mut previous) = previous {
            if !final_status(&previous.status) {
                return Ok(GraphJobClaim::Existing(job));
            }
            let remaining = previous.document.extraction.max_llm_calls;
            // A retryable stop keeps its calls. Cancelled, completed and
            // reconciled predecessors have finished, so the tail may use
            // what they did not spend.
            // Old queued documents keep their positive per-chunk allowances.
            // New followers start at zero; an old zero-funded tail can only
            // follow a shard with fewer than two calls, which cannot run.
            // The move is written only once this claim is allowed to start.
            if funds_follower(&previous.status)
                && can_inherit(&job.document, remaining, if phased { 1 } else { 2 })
            {
                job.document.extraction.max_llm_calls = job
                    .document
                    .extraction
                    .max_llm_calls
                    .saturating_add(remaining);
                job.document.map_funding = None;
                previous.document.extraction.max_llm_calls = 0;
                carried_from = Some(previous);
            }
        }
    }
    // Even the minimum extraction needs entities and relationships. Park the
    // exhausted tail together so method learning can settle its Source.
    if job.document.episode_kind == EPISODE_SPAN
        && !job
            .document
            .map_cache
            .as_ref()
            .is_some_and(|m| m.mapped.is_empty())
        && (job.document.extraction.max_llm_calls
            < if phased || job.document.map_cache.is_some() {
                1
            } else {
                2
            }
            || job.document.extraction.max_embedding_calls == 0)
    {
        if !job.document.mutation_sent
            && !job.document.inference_attempted
            && !job.document.usage_uncertain
            && job.document.attempt_id.is_none()
            && job.document.lease_expires_at_ms.is_none()
        {
            let kind = if job.document.extraction.max_embedding_calls == 0 {
                JobFailureKind::EmbeddingAllowance
            } else {
                JobFailureKind::ModelAllowance
            };
            job.document.failure = Some(JobFailure {
                kind,
                at_ms: now_ms,
            });
            if let Some(previous) = &carried_from {
                // Parking also persists the recipient's balance. Complete the transfer once.
                write_status(
                    tx,
                    &previous.job_id,
                    &previous.status,
                    &previous.status,
                    &previous.document,
                )?;
            }
            write_status(tx, job_id, JOB_QUEUED, JOB_PAUSED, &job.document)?;
            pause_unfunded_followers(tx, &job)?;
            source_job_settled(tx, &job, now_ms)?;
        }
        return load_job(tx, job_id).map(GraphJobClaim::Existing);
    }
    // Reserve only what the local day can fund. The Source keeps its own
    // ceiling, and user attempts retain their explicit ability to go ahead.
    let daily_llm_calls = if let Some(allowance) = allowance {
        let calls = job.document.extraction.max_llm_calls;
        match world_attempt_admission(allowance, &job, calls, settings) {
            // Map dispatches at most two calls. Keep its ordered admission floor
            // (including a retry minimum) and fund Reduce after the Map settles.
            Ok(Some(reserved)) if starts_map => {
                Some(reserved.min(daily_admission_calls(&job.document, calls)))
            }
            Ok(reserved) => reserved,
            Err(_) => return Ok(GraphJobClaim::Existing(load_job(tx, job_id)?)),
        }
    } else {
        None
    };
    if let Some(previous) = &carried_from {
        write_status(
            tx,
            &previous.job_id,
            &previous.status,
            &previous.status,
            &previous.document,
        )?;
        write_status(tx, job_id, JOB_QUEUED, JOB_QUEUED, &job.document)?;
    }
    if job.document.episode_kind == EPISODE_SPAN
        && (settings
            .quarantined_generations
            .contains(&job.document.generation_id)
            || generation_needs_reconcile(
                tx,
                &job.loupist_id,
                &job.world_record_id,
                &job.document.generation_id,
            )?)
    {
        return Ok(GraphJobClaim::Existing(job));
    }
    // Several sources can be committed before the first graph job finishes.
    // Bind an unattempted extraction to the latest confirmed snapshot only at
    // dispatch, preserving the accumulated graph from preceding source jobs.
    if job.document.episode_kind == EPISODE_SPAN
        && !job.document.mutation_sent
        && !job.document.inference_attempted
        && !job.document.usage_uncertain
    {
        if let Ok(world) =
            super::authority::require_record(tx, &job.loupist_id, &job.world_record_id)
        {
            if let Some(head) = world.head_revision_id.clone() {
                if head != job.world_revision_id
                    && super::authority::require_edit(&world, &job.loupist_id).is_ok()
                {
                    job.world_revision_id = head.clone();
                    job.document.sealed_revision_id = Some(head.clone());
                    tx.execute("UPDATE knowledge_graph_outbox SET world_revision_id = ?1, payload_json = ?2 WHERE job_id = ?3 AND status = ?4",
                        params![head, serde_json::to_string(&job.document)?, job_id, JOB_QUEUED])?;
                }
            }
        }
    }
    let writable = require_world_write(
        tx,
        &job.loupist_id,
        &job.world_record_id,
        &job.world_revision_id,
    )
    .is_ok();
    let readable_snapshot = job.document.episode_kind == EPISODE_SEALED
        && require_world_read(
            tx,
            &job.loupist_id,
            &job.world_record_id,
            &job.world_revision_id,
        )
        .is_ok();
    if !writable && !readable_snapshot {
        let mut document = job.document.clone();
        clear_lease(&mut document);
        if write_status(tx, job_id, JOB_QUEUED, JOB_FAILED_BEFORE, &document)? {
            source_job_settled(tx, &job, now_ms)?;
            pause_waiting_followers(tx, &job)?;
        }
        return load_job(tx, job_id).map(GraphJobClaim::Existing);
    }
    let mut document = job.document.clone();
    if document.episode_kind == EPISODE_SPAN
        && !document.inference_attempted
        && !document.mutation_sent
    {
        // The request limit is not an allowance: it follows the saved setting,
        // as the model does. The call count stays as frozen.
        let selected = budget(settings);
        document.extraction.model_profile = selected.model_profile;
        document.extraction.thinking_level = selected.thinking_level;
        document.extraction.run_options = selected.run_options;
        document.extraction.timeout_ms = selected.timeout_ms;
    }
    document.daily_llm_calls = daily_llm_calls;
    document.daily_retry_min_calls = None;
    document.attempt_id = Some(mint_id("atm"));
    document.lease_expires_at_ms =
        Some(now_ms.saturating_add(attempt_budget_ms(document.extraction.timeout_ms) as i64));
    if !write_status(tx, job_id, JOB_QUEUED, JOB_RUNNING, &document)? {
        return load_job(tx, job_id).map(GraphJobClaim::Existing);
    }
    load_job(tx, job_id).map(GraphJobClaim::Acquired)
}

#[cfg(test)]
pub fn note_inference_attempted(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
) -> KnowledgeResult<()> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document;
    document.inference_attempted = true;
    if !write_status(tx, job_id, JOB_RUNNING, JOB_RUNNING, &document)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    Ok(())
}

/// Reserve a model call durably before dispatch. Refused calls return it; a
/// crash or uncertain reply keeps it spent, so retries cannot refill the pool.
#[cfg(test)]
pub(super) fn reserve_model_call(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
) -> KnowledgeResult<()> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document;
    call_transfer::adjust_balance(&mut document, false)?;
    document.inference_attempted = true;
    write_status(tx, job_id, JOB_RUNNING, JOB_RUNNING, &document)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn refund_model_call(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
) -> KnowledgeResult<()> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document;
    call_transfer::adjust_balance(&mut document, true)?;
    write_status(tx, job_id, JOB_RUNNING, JOB_RUNNING, &document)?;
    Ok(())
}

/// A Source extraction job reached a final status: method learning may now
/// judge the pages citing its Source ([`super::learning::world_job_settled`]).
fn source_job_settled(tx: &Transaction<'_>, job: &GraphJobView, at_ms: i64) -> KnowledgeResult<()> {
    if job.document.episode_kind == EPISODE_SPAN {
        super::learning::world_job_settled(tx, &job.loupist_id, at_ms)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish_job(
    tx: &Transaction<'_>,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    outcome: &str,
    usage_uncertain: bool,
    validated: bool,
    cause: Option<ReconciliationCause>,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    if super::authority::require_record(tx, &job.loupist_id, &job.world_record_id).is_err() {
        let mut document = job.document.clone();
        clear_lease(&mut document);
        write_status(tx, job_id, JOB_RUNNING, JOB_CANCELLED, &document)?;
        return load_job(tx, job_id);
    }
    let mut document = job.document.clone();
    document.usage_uncertain = document.usage_uncertain || usage_uncertain;
    clear_lease(&mut document);
    let next =
        if document.mutation_sent && (usage_uncertain || outcome == JOB_RECONCILE || !validated) {
            quarantine(settings, &document.generation_id);
            JOB_RECONCILE
        } else if outcome == JOB_FAILED_BEFORE
            && !document.mutation_sent
            && !document.inference_attempted
        {
            JOB_FAILED_BEFORE
        } else if outcome == JOB_COMPLETED && validated && !usage_uncertain {
            JOB_COMPLETED
        } else if retry_once(&mut document) {
            requeued(settings, &document)
        } else if document.mutation_sent || document.inference_attempted || usage_uncertain {
            quarantine(settings, &document.generation_id);
            JOB_RECONCILE
        } else {
            JOB_FAILED_BEFORE
        };
    if next == JOB_RECONCILE {
        document.reconciliation_cause =
            cause.or(usage_uncertain.then_some(ReconciliationCause::UsageUncertain));
        if let Some(cause) = document.reconciliation_cause {
            document.failure = Some(JobFailure {
                kind: cause.into(),
                at_ms: now_ms,
            });
        }
    }
    if !write_status(tx, job_id, JOB_RUNNING, next, &document)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    if final_status(next) {
        source_job_settled(tx, &job, now_ms)?;
    }
    if matches!(next, JOB_FAILED_BEFORE | JOB_FAILED_EXTRACTION) {
        pause_waiting_followers(tx, &job)?;
    }
    load_job(tx, job_id)
}

/// How an attempt that published nothing ended, as the host observed it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Unpublished {
    /// A sent call's outcome or usage could not be confirmed.
    pub uncertain: bool,
    /// A paid call was sent (completed or uncertain). Refused calls do not count.
    pub paid: bool,
    /// The Mac slept while the attempt ran.
    pub suspended: bool,
    /// The saved World settings stopped matching the ones the attempt started
    /// with (main or fast model, thinking level, run options, request allowance
    /// or timeout), so the host refused its next call or it ended while they differed.
    pub settings_changed: bool,
    /// A sent call was deterministically refused before processing (e.g. 429,
    /// plan limit, reconnect) with no output generated.
    pub account_refused: bool,
    pub(super) cause: Option<ReconciliationCause>,
}

/// End an attempt that published nothing. One the World settings changed under
/// runs again on the new settings, however often they change, without touching
/// any retry rule. One that never sent a paid call costs nothing and runs again,
/// up to [`UNSENT_RETRIES`] times, without touching the retry rule; after that it
/// fails without quarantining the World. One the Mac's sleep cut short runs again
/// within its host allowance. Anything else follows [`finish_job`].
pub fn finish_unpublished(
    tx: &Transaction<'_>,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    end: Unpublished,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let purged =
        job.document.phase == Some(AttemptPhase::Reduce) && job.document.map_cache.is_none();
    if !purged && job.document.phase == Some(AttemptPhase::Reduce) && (end.paid || end.uncertain) {
        if let Ok(record) =
            super::authority::require_record(tx, &job.loupist_id, &job.world_record_id)
        {
            if record.head_revision_id.as_deref() != Some(&job.world_revision_id) {
                return settle_without_head(tx, settings, &job, None, end.uncertain, now_ms);
            }
        }
    }
    if job.document.episode_kind == EPISODE_SPAN
        && (purged || end.settings_changed || (end.account_refused && !end.uncertain))
        && !job.document.mutation_sent
    {
        // The host stopped the attempt. Its dispatched calls keep their
        // reservations; the next claim takes the saved model and controls and
        // the call count left (`claim_running`).
        let mut document = job.document.clone();
        document.inference_attempted = false;
        document.usage_uncertain = false;
        clear_lease(&mut document);
        if !write_status(
            tx,
            job_id,
            JOB_RUNNING,
            requeued(settings, &document),
            &document,
        )? {
            return Err(KnowledgeError::Invalid(
                "graph job attempt is no longer active",
            ));
        }
        return load_job(tx, job_id);
    }
    let free = !end.paid && !end.uncertain && !job.document.mutation_sent;
    if job.document.episode_kind == EPISODE_SPAN && (free || end.suspended) {
        let mut document = job.document.clone();
        let next = if free {
            document.inference_attempted = false;
            if document.unsent_attempts < UNSENT_RETRIES {
                document.unsent_attempts += 1;
                Some(requeued(settings, &document))
            } else {
                Some(JOB_FAILED_BEFORE)
            }
        } else if host_interrupted(&mut document) {
            Some(requeued(settings, &document))
        } else {
            None
        };
        if let Some(next) = next {
            clear_lease(&mut document);
            if !write_status(tx, job_id, JOB_RUNNING, next, &document)? {
                return Err(KnowledgeError::Invalid(
                    "graph job attempt is no longer active",
                ));
            }
            if final_status(next) {
                source_job_settled(tx, &job, now_ms)?;
                pause_waiting_followers(tx, &job)?;
            }
            return load_job(tx, job_id);
        }
    }
    finish_job(
        tx,
        settings,
        job_id,
        attempt_id,
        JOB_FAILED_BEFORE,
        end.uncertain,
        false,
        if end.suspended {
            Some(ReconciliationCause::Interrupted)
        } else {
            end.cause
        },
        now_ms,
    )
}

/// How a Source chunk cut by [`CHUNKER_SPLITS`] ended after one of its calls
/// timed out, with what the chunk held, for the stage log.
#[derive(Debug, Clone)]
pub(crate) struct TimedOutChunk {
    pub job: GraphJobView,
    #[cfg_attr(
        not(any(debug_assertions, feature = "eval-harness")),
        allow(
            dead_code,
            reason = "the stage log is read only in development and eval builds"
        )
    )]
    pub split: Split,
}

/// End an attempt in which a call timed out, for a chunk cut by
/// [`CHUNKER_SPLITS`]. The chunk is never sent again as it was: it becomes its
/// first half, queued again with the calls it has left, and a new job for its
/// second half follows it, funded from what the first half leaves. A chunk at
/// the floor is left out: retired with its cause, so the chunk after it runs on
/// its unused calls and the Source reports it. The timed-out calls stay spent.
/// None for any other job, which ends by [`finish_unpublished`].
pub(crate) fn settle_timed_out_chunk(
    write: &super::KnowledgeWrite<'_>,
    settings: &GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    now_ms: i64,
) -> KnowledgeResult<Option<TimedOutChunk>> {
    let tx = write.tx;
    let job = active_attempt(tx, job_id, attempt_id)?;
    let document = &job.document;
    let (Some(binding), Some(start), Some(end)) = (
        document.source_binding.as_ref(),
        document.char_start,
        document.char_end,
    ) else {
        return Ok(None);
    };
    if document.episode_kind != EPISODE_SPAN
        || document.chunker != CHUNKER_SPLITS
        || document.mutation_sent
    {
        return Ok(None);
    }
    let material = super::source::load_job_span(write, &job.loupist_id, binding)?;
    let body = std::str::from_utf8(&material.bytes)
        .map_err(|_| KnowledgeError::Invalid("graph episode body must be UTF-8"))?;
    let chunk = Chunk {
        body: document.body.clone(),
        context_chars: 0,
        chars: start..end,
    };
    let Some(split) = split_chunk(body, &chunk) else {
        return Ok(None);
    };
    let mut parent = document.clone();
    parent.map_cache = None;
    clear_lease(&mut parent);
    let Some([first, second]) = split.halves.clone() else {
        parent.reconciliation_cause = Some(ReconciliationCause::TimedOut);
        parent.failure = Some(JobFailure {
            kind: JobFailureKind::TimedOut,
            at_ms: now_ms,
        });
        if !write_status(tx, job_id, JOB_RUNNING, JOB_RECONCILED, &parent)? {
            return Err(KnowledgeError::Invalid(
                "graph job attempt is no longer active",
            ));
        }
        source_job_settled(tx, &job, now_ms)?;
        return Ok(Some(TimedOutChunk {
            job: load_job(tx, job_id)?,
            split,
        }));
    };
    let second_key = dedup_digest(&json!({
        "splitOf": document.dedup_key,
        "charStart": second.chars.start,
        "charEnd": second.chars.end,
    }))?;
    let mut follower = parent.clone();
    follower.episode_key = format!("ep_{}", &second_key[..16]);
    follower.previous_episode_key = Some(parent.episode_key.clone());
    follower.dedup_key = second_key.clone();
    follower.map_funding = None;
    follower.extraction.max_llm_calls = 0;
    let remaining_embeddings = parent.extraction.max_embedding_calls;
    parent.extraction.max_embedding_calls = share_budget(remaining_embeddings, 2, 0);
    follower.extraction.max_embedding_calls = share_budget(remaining_embeddings, 2, 1);
    follower.inference_attempted = false;
    follower.usage_uncertain = false;
    follower.interrupted_attempts = 0;
    follower.host_interruptions = 0;
    follower.unsent_attempts = 0;
    follower.user_attempt = false;
    follower.failure = None;
    follower.dropped = ExtractionDrops::default();
    follower.dropped_figures = Vec::new();
    for (half, part) in [(&mut parent, first), (&mut follower, second)] {
        if let Some(binding) = half.source_binding.as_mut() {
            binding.payload_digest = sha256(part.body.as_bytes());
        }
        half.body = part.body;
        half.char_start = Some(part.chars.start);
        half.char_end = Some(part.chars.end);
    }
    // The first half is new input: sent again, it is not the timed-out call.
    parent.inference_attempted = false;
    parent.usage_uncertain = false;
    let mut statement = tx.prepare(
        "SELECT job_id FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND world_record_id = ?2
           AND json_extract(payload_json, '$.previousEpisodeKey') = ?3",
    )?;
    let next: Vec<String> = statement
        .query_map(
            params![job.loupist_id, job.world_record_id, document.episode_key],
            |row| row.get(0),
        )?
        .collect::<Result<_, _>>()?;
    for next in next {
        let mut later = load_job(tx, &next)?;
        if !map_jobs::same_chain(&job, &later) {
            continue;
        }
        later.document.previous_episode_key = Some(follower.episode_key.clone());
        later.document.map_cache = None;
        if later.status == JOB_RUNNING && later.document.phase == Some(AttemptPhase::Map) {
            later.document.superseded_map = Some(SupersededMap::Requeue);
        }
        write_status(tx, &next, &later.status, &later.status, &later.document)?;
    }
    let current = saved_settings(tx, &job.loupist_id)?;
    let settings = current.as_ref().unwrap_or(settings);
    let status = if settings.enrichment_enabled {
        requeued(settings, &parent)
    } else {
        // Both halves are new input. Re-enabling may redrive these unsent jobs.
        JOB_CANCELLED
    };
    let inserted = insert_job(
        tx,
        &job.loupist_id,
        &job.world_record_id,
        &job.world_revision_id,
        &second_key,
        job.created_at_ms,
        &follower,
    )?;
    if status != JOB_QUEUED {
        write_status(tx, &inserted.job_id, JOB_QUEUED, status, &follower)?;
    }
    if !write_status(tx, job_id, JOB_RUNNING, status, &parent)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    Ok(Some(TimedOutChunk {
        job: load_job(tx, job_id)?,
        split,
    }))
}

/// A predecessor that will not run again may hand its unused calls to the next chunk.
/// A retryable failure is not one of these: Try again still has to read that chunk.
fn funds_follower(status: &str) -> bool {
    matches!(status, JOB_COMPLETED | JOB_RECONCILED | JOB_CANCELLED)
}

/// A retryable stop parks every queued follower that has not started.
fn pause_waiting_followers(tx: &Transaction<'_>, job: &GraphJobView) -> KnowledgeResult<()> {
    map_jobs::park_followers(tx, job, false)
}

/// Followers without their own allowance cannot run after an exhausted chunk.
fn pause_unfunded_followers(tx: &Transaction<'_>, job: &GraphJobView) -> KnowledgeResult<()> {
    map_jobs::park_followers(tx, job, true)
}

/// The daily reservation ran out during extraction. The chunk has published
/// nothing, and the attempted calls stay spent. A larger reservation can
/// replay it, or Read now can use the Source calls still available.
pub(super) fn defer_daily_exhaustion(
    tx: &Transaction<'_>,
    settings: &GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    granted_calls: u32,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document.clone();
    let remaining = document.extraction.max_llm_calls;
    if remaining < 2 {
        return pause_exhausted_attempt(tx, job_id, attempt_id, false, now_ms);
    }
    clear_lease(&mut document);
    document.inference_attempted = false;
    let minimum = granted_calls.saturating_add(1);
    document.daily_retry_min_calls = Some(minimum);
    let status = if remaining < minimum {
        // An explicit retry may fund a replay that can reach the next call.
        JOB_PAUSED
    } else {
        requeued(settings, &document)
    };
    write_status(tx, job_id, JOB_RUNNING, status, &document)?;
    if remaining < minimum {
        pause_unfunded_followers(tx, &job)?;
        source_job_settled(tx, &job, now_ms)?;
    }
    load_job(tx, job_id)
}

/// Persist the bridge's completed and uncertain local batches once per attempt.
pub(super) fn settle_embedding_batches(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt: &str,
    batches: u32,
) -> KnowledgeResult<()> {
    let mut doc = active_attempt(tx, job_id, attempt)?.document;
    doc.extraction.max_embedding_calls = doc
        .extraction
        .max_embedding_calls
        .checked_sub(batches)
        .ok_or(KnowledgeError::Invalid(
            "invalid local embedding batch balance",
        ))?;
    write_status(tx, job_id, JOB_RUNNING, JOB_RUNNING, &doc)?;
    Ok(())
}

/// The frozen allowance cannot finish this episode. Repeating the paid calls
/// cannot increase it, and no publication took place, so leave the episode
/// paused without quarantining the rest of the World.
pub(super) fn pause_exhausted_attempt(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
    embedding_exhausted: bool,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document.clone();
    let kind = if embedding_exhausted {
        document.extraction.max_embedding_calls = 0;
        JobFailureKind::EmbeddingAllowance
    } else {
        JobFailureKind::ModelAllowance
    };
    document.failure = Some(JobFailure {
        kind,
        at_ms: now_ms,
    });
    clear_lease(&mut document);
    write_status(tx, job_id, JOB_RUNNING, JOB_PAUSED, &document)?;
    pause_unfunded_followers(tx, &job)?;
    source_job_settled(tx, &job, now_ms)?;
    load_job(tx, job_id)
}

/// The model reply could not be read. Stop without a retry and without
/// quarantining the World.
pub(super) fn fail_model_output(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
    kind: &str,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let kind = JobFailureKind::model_output(kind)
        .ok_or(KnowledgeError::Invalid("model output failure is unknown"))?;
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document.clone();
    document.failure = Some(JobFailure {
        kind,
        at_ms: now_ms,
    });
    document.reconciliation_cause = None;
    document.usage_uncertain = false;
    clear_lease(&mut document);
    if !write_status(tx, job_id, JOB_RUNNING, JOB_FAILED_EXTRACTION, &document)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    source_job_settled(tx, &job, now_ms)?;
    pause_waiting_followers(tx, &job)?;
    load_job(tx, job_id)
}

/// The sealed World is already near its node or claim limit. Pause before any
/// paid call. Resume does not clear this; only Try again looks again.
pub(super) fn pause_world_full(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document.clone();
    document.failure = Some(JobFailure {
        kind: JobFailureKind::WorldFull,
        at_ms: now_ms,
    });
    clear_lease(&mut document);
    write_status(tx, job_id, JOB_RUNNING, JOB_PAUSED, &document)?;
    pause_unfunded_followers(tx, &job)?;
    source_job_settled(tx, &job, now_ms)?;
    load_job(tx, job_id)
}

/// Record how many batch rows this attempt dropped.
pub(super) fn note_dropped(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
    attributes: u32,
    edges: u32,
    figure_mismatch: u32,
    figures: Vec<DroppedFigure>,
) -> KnowledgeResult<()> {
    let job = active_attempt(tx, job_id, attempt_id)?;
    let mut document = job.document;
    document.dropped.attributes = document.dropped.attributes.saturating_add(attributes);
    document.dropped.edges = document.dropped.edges.saturating_add(edges);
    document.dropped.figure_mismatch = document
        .dropped
        .figure_mismatch
        .saturating_add(figure_mismatch);
    let room = MAX_DROPPED_FIGURES.saturating_sub(document.dropped_figures.len());
    document
        .dropped_figures
        .extend(figures.into_iter().take(room));
    write_status(tx, job_id, JOB_RUNNING, JOB_RUNNING, &document)?;
    Ok(())
}

pub(super) fn ready_to_run(settings: &GraphProcessingSettings, job: &GraphJobView) -> bool {
    if settings.paused && job.document.episode_kind != EPISODE_RECOVERY {
        return false;
    }
    if settings
        .inactive_loupists
        .iter()
        .any(|loupist| loupist == &job.loupist_id)
    {
        return false;
    }
    if matches!(
        job.document.episode_kind.as_str(),
        EPISODE_SEALED | EPISODE_RECOVERY
    ) {
        return true;
    }
    if !settings.enrichment_enabled {
        return false;
    }
    let provider = settings.helper_provider.as_deref().unwrap_or("");
    let model = settings.helper_model.as_deref().unwrap_or("");
    !provider.is_empty() && !model.is_empty()
}

fn active_attempt(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt_id: &str,
) -> KnowledgeResult<GraphJobView> {
    let job = load_job(tx, job_id)?;
    if job.status != JOB_RUNNING || job.document.attempt_id.as_deref() != Some(attempt_id) {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    Ok(job)
}

fn require_world_read(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    revision_id: &str,
) -> KnowledgeResult<()> {
    let module = super::authority::require_record(tx, loupist_id, record_id)?;
    if module.kind != super::model::RecordKind::World {
        return Err(KnowledgeError::Invalid("graph jobs require a World record"));
    }
    let revision = super::revision::load_revision(tx, revision_id)?;
    super::authority::revision_in_record(&revision.record_id, &module.record_id)
}

fn require_world_write(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    expected_revision_id: &str,
) -> KnowledgeResult<()> {
    let module = super::authority::require_record(tx, loupist_id, record_id)?;
    if module.kind != super::model::RecordKind::World {
        return Err(KnowledgeError::Invalid("graph jobs require a World record"));
    }
    super::authority::require_edit(&module, loupist_id)?;
    if module.head_revision_id.as_deref() != Some(expected_revision_id) {
        return Err(KnowledgeError::RevisionConflict {
            expected: Some(expected_revision_id.to_string()),
            actual: module.head_revision_id,
        });
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GraphPublicSettings {
    pub enrichment_enabled: bool,
    pub paused: bool,
    pub helper_model_profile_id: Option<String>,
    /// Recommended ignores the model, thinking level and run options sent with
    /// it: the host saves what it recommends.
    pub world_model_choice: WorldModelChoice,
    pub max_llm_calls: u32,
    pub timeout_ms: u64,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub research_focus: String,
    #[serde(default)]
    pub relation_hints: Vec<String>,
    #[serde(default)]
    pub anchors: Vec<WorldAnchor>,
    #[serde(default)]
    pub fast_model: Option<String>,
}

/// The sentence under the World processing status, by code: the interface
/// renders it in its own language.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ReadinessNote {
    RecoveryRequired,
    Recovering,
    RuntimeUnavailable,
    AwaitingProvider,
    /// No AI account is connected at all.
    NoAccount,
    ChooseModel,
    ModelUnavailable,
    ConnectProvider,
    #[serde(untagged)]
    Provider(crate::providers::inference::UnreadyReason),
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GraphReadiness {
    pub status: String,
    pub note: Option<ReadinessNote>,
    pub provider_name: Option<String>,
    pub model_name: Option<String>,
    pub auth_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fallback_from_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fallback_from_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fast_model_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fast_model_note: Option<ReadinessNote>,
}

/// What the bundled list recommends for this Loupist with the accounts
/// connected now, whichever choice the Loupist has.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RecommendedWorldModel {
    pub model_profile_id: String,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GraphProcessingView {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub helper_provider: Option<String>,
    pub settings: GraphPublicSettings,
    pub readiness: GraphReadiness,
    /// Empty while no connected account offers a listed model.
    pub recommended: Option<RecommendedWorldModel>,
}

impl GraphProcessingSettings {
    pub(crate) fn fast_model_route(&self) -> Option<(&str, &str)> {
        self.fast_model
            .as_deref()?
            .split_once('/')
            .filter(|(provider, model)| !provider.is_empty() && !model.is_empty())
    }

    pub fn public_settings(&self) -> GraphPublicSettings {
        GraphPublicSettings {
            enrichment_enabled: self.enrichment_enabled,
            paused: self.paused,
            helper_model_profile_id: self.helper_model_profile_id.clone(),
            world_model_choice: self.world_model_choice,
            max_llm_calls: self.max_llm_calls,
            timeout_ms: self.timeout_ms,
            thinking_level: self.thinking_level.clone(),
            run_options: self.run_options.clone(),
            research_focus: self.research_focus.clone(),
            relation_hints: self.relation_hints.clone(),
            anchors: self.anchors.clone(),
            fast_model: self.fast_model.clone(),
        }
    }

    pub fn validate(&self) -> KnowledgeResult<()> {
        if self.max_llm_calls == 0
            || self.max_llm_calls > 4_096
            || self.max_embedding_calls == 0
            || self.max_embedding_calls > DEFAULT_EMBEDDING_BATCHES
            || self.timeout_ms < 1_000
            || self.timeout_ms > MAX_TIMEOUT_MS
            || self.embedding_profile != super::graph_inference::LOCAL_EMBEDDING_PROFILE
        {
            return Err(KnowledgeError::Invalid(
                "World processing bounds are invalid",
            ));
        }
        if self.helper_provider.is_some() != self.helper_model.is_some() {
            return Err(KnowledgeError::Invalid("World model is incomplete"));
        }
        if self.thinking_level.len() > 32
            || self.run_options.len() > 32
            || self
                .run_options
                .iter()
                .any(|(key, value)| key.len() > 128 || value.len() > 256)
        {
            return Err(KnowledgeError::Invalid("World model controls are invalid"));
        }
        validate_text(
            &self.research_focus,
            1_000,
            true,
            "research focus is invalid",
        )?;
        if self.relation_hints.len() > 32
            || self
                .relation_hints
                .iter()
                .any(|hint| hint.is_empty() || hint.len() > 64)
            || self.anchors.len() > 200
            || self.anchors.iter().any(|anchor| {
                anchor.name.is_empty()
                    || anchor.name.len() > 200
                    || anchor.aliases.len() > 16
                    || anchor.identifiers.len() > 16
                    || anchor
                        .aliases
                        .iter()
                        .chain(anchor.identifiers.iter())
                        .any(|item| item.is_empty() || item.len() > 200)
            })
        {
            return Err(KnowledgeError::Invalid("World seed is invalid"));
        }
        if self
            .fast_model
            .as_deref()
            .is_some_and(|model| model.is_empty() || model.len() > 200)
        {
            return Err(KnowledgeError::Invalid("fast model is invalid"));
        }
        super::world_schema::validate_extension(&self.extension)?;
        Ok(())
    }

    /// The saved World model, if any.
    pub fn world_model(&self) -> Option<WorldModel> {
        Some(WorldModel {
            profile_id: self.helper_model_profile_id.clone()?,
            provider: self.helper_provider.clone()?,
            model: self.helper_model.clone()?,
            thinking_level: self.thinking_level.clone(),
            run_options: self.run_options.clone(),
        })
    }

    /// Save `model` as the World model; None leaves World waiting for one.
    pub fn set_world_model(&mut self, model: Option<&WorldModel>) {
        self.helper_model_profile_id = model.map(|model| model.profile_id.clone());
        self.helper_provider = model.map(|model| model.provider.clone());
        self.helper_model = model.map(|model| model.model.clone());
        if let Some(model) = model {
            self.thinking_level = model.thinking_level.clone();
            self.run_options = model.run_options.clone();
        }
    }

    /// `model` is the one the host resolved for `incoming`: the user's pick
    /// for Chosen, its current recommendation for Recommended.
    pub fn apply_public(&mut self, incoming: &GraphPublicSettings, model: Option<&WorldModel>) {
        self.world_model_choice = incoming.world_model_choice;
        self.set_world_model(model);
        self.enrichment_enabled = incoming.enrichment_enabled;
        self.paused = incoming.paused;
        self.max_llm_calls = incoming.max_llm_calls;
        self.timeout_ms = incoming.timeout_ms;
        self.research_focus = incoming.research_focus.clone();
        self.relation_hints = incoming.relation_hints.clone();
        self.anchors = incoming.anchors.clone();
        self.fast_model = incoming.fast_model.clone();
    }
}

fn budget(settings: &GraphProcessingSettings) -> ExtractionBudget {
    ExtractionBudget {
        model_profile: format!(
            "{}/{}",
            settings.helper_provider.as_deref().unwrap_or("none"),
            settings.helper_model.as_deref().unwrap_or("none")
        ),
        thinking_level: settings.thinking_level.clone(),
        run_options: settings.run_options.clone(),
        embedding_profile: settings.embedding_profile.clone(),
        max_llm_calls: settings.max_llm_calls,
        max_embedding_calls: settings.max_embedding_calls,
        timeout_ms: settings.timeout_ms,
    }
}

fn ensure_active(settings: &GraphProcessingSettings, loupist_id: &str) -> KnowledgeResult<()> {
    if settings.inactive_loupists.iter().any(|id| id == loupist_id) {
        Err(KnowledgeError::Unauthorized("loupist is not active"))
    } else {
        Ok(())
    }
}

/// A Source's paid attempt that published nothing runs once more: the World is
/// unchanged, and the Source's cost stays at two calls at most. Returns false,
/// leaving the document as it was, for any other attempt.
fn retry_once(document: &mut JobDocument) -> bool {
    let paid = document.inference_attempted || document.usage_uncertain;
    if document.episode_kind != EPISODE_SPAN
        || document.mutation_sent
        || !paid
        || document.interrupted_attempts > 0
    {
        return false;
    }
    document.interrupted_attempts += 1;
    document.inference_attempted = false;
    document.usage_uncertain = false;
    true
}

/// A Source's paid attempt the host cut short runs again without spending its
/// one retry, at most [`HOST_INTERRUPTION_RETRIES`] times. Returns false,
/// leaving the document as it was, for any other attempt.
fn host_interrupted(document: &mut JobDocument) -> bool {
    let paid = document.inference_attempted || document.usage_uncertain;
    if document.episode_kind != EPISODE_SPAN
        || document.mutation_sent
        || !paid
        || document.host_interruptions >= HOST_INTERRUPTION_RETRIES
    {
        return false;
    }
    document.host_interruptions += 1;
    document.inference_attempted = false;
    document.usage_uncertain = false;
    true
}

fn requeued(settings: &GraphProcessingSettings, document: &JobDocument) -> &'static str {
    if settings.paused && document.episode_kind != EPISODE_RECOVERY {
        JOB_PAUSED
    } else {
        JOB_QUEUED
    }
}

fn quarantine(settings: &mut GraphProcessingSettings, generation_id: &str) {
    if !settings
        .quarantined_generations
        .iter()
        .any(|id| id == generation_id)
    {
        settings
            .quarantined_generations
            .push(generation_id.to_string());
    }
}

fn clear_lease(document: &mut JobDocument) {
    document.metered_calls.clear();
    document.phase = None;
    document.superseded_map = None;
    document.daily_llm_calls = None;
    document.lease_expires_at_ms = None;
    document.attempt_id = None;
}

pub(super) const EPISODE_CHUNK_CHARS: usize = 7_000;

/// The chunker that cut this Source span's existing jobs, so a half-read
/// Source is cut the same way again and its chunks deduplicate.
fn span_chunker(tx: &Transaction<'_>, request: &AddToWorld) -> KnowledgeResult<Option<u32>> {
    Ok(tx
        .query_row(
            "SELECT COALESCE(json_extract(payload_json, '$.chunker'), ?4)
             FROM knowledge_graph_outbox
             WHERE loupist_id = ?1
               AND json_extract(payload_json, '$.sourceBinding.sourceRevisionId') = ?2
               AND json_extract(payload_json, '$.sourceBinding.spanId') = ?3
             ORDER BY created_at_ms, job_id LIMIT 1",
            params![
                request.loupist_id,
                request.source_revision_id,
                request.span_id,
                CHUNKER_PARAGRAPHS,
            ],
            |row| row.get(0),
        )
        .optional()?)
}

fn default_source_label() -> String {
    "retained source".to_string()
}

fn reference_time(at_ms: i64) -> String {
    let seconds = at_ms.div_euclid(1000);
    let millis = at_ms.rem_euclid(1000) as u32;
    format!(
        "{}",
        chrono::DateTime::from_timestamp(seconds, millis * 1_000_000)
            .unwrap_or(chrono::DateTime::UNIX_EPOCH)
            .format("%Y-%m-%dT%H:%M:%S+00:00")
    )
}

/// Graphiti interprets relative dates from `reference_time`. Prefer the source
/// publication instant. A year or month starts on its first day; the original
/// precision stays on `publication_time`.
fn reference_time_for(publication: Option<&TimePoint>, at_ms: i64) -> (String, ReferenceBasis) {
    match publication.and_then(publication_reference) {
        Some(reference) => (reference, ReferenceBasis::Published),
        None => (reference_time(at_ms), ReferenceBasis::Received),
    }
}

fn publication_reference(time: &TimePoint) -> Option<String> {
    let value = time
        .value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let stamped = match time.precision {
        super::model::TimePrecision::Instant => value.to_string(),
        super::model::TimePrecision::Date => format!("{value}T00:00:00+00:00"),
        super::model::TimePrecision::Month => format!("{value}-01T00:00:00+00:00"),
        super::model::TimePrecision::Year => format!("{value}-01-01T00:00:00+00:00"),
        super::model::TimePrecision::Unknown => return None,
    };
    Some(stamped)
}

/// Episode name and source description from the retained Source, not the span id.
pub(super) fn episode_context(
    title: &str,
    source_class: &str,
    attribution: &str,
    publication: Option<&TimePoint>,
) -> (String, String) {
    let title = title.trim();
    let class = source_class.replace('_', " ");
    let attribution = attribution.trim();
    let when = publication
        .and_then(|time| time.value.as_deref())
        .unwrap_or("")
        .trim();
    let mut parts = Vec::new();
    if !title.is_empty() {
        parts.push(title.to_string());
    }
    if !class.is_empty() {
        parts.push(class);
    }
    if !attribution.is_empty() && attribution != title {
        parts.push(attribution.to_string());
    }
    if !when.is_empty() {
        parts.push(when.to_string());
    }
    let label = clip(&parts.join(" · "), 200);
    let label = if label.is_empty() {
        default_source_label()
    } else {
        label
    };
    let name = clip(if title.is_empty() { attribution } else { title }, 180);
    let name = if name.is_empty() { label.clone() } else { name };
    (name, label)
}

fn dedup_digest(value: &Value) -> KnowledgeResult<String> {
    digest_json(value)
}

fn generation_for(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
) -> KnowledgeResult<String> {
    let recovered: Option<String> = tx.query_row(
        "SELECT json_extract(payload_json, '$.generationId') FROM knowledge_graph_outbox WHERE loupist_id = ?1 AND world_record_id = ?2 AND status = 'completed' AND json_extract(payload_json, '$.episodeKind') = 'world_recovery' ORDER BY rowid DESC LIMIT 1",
        params![loupist_id, world_record_id], |row| row.get(0),
    ).optional()?;
    if let Some(generation) = recovered {
        return Ok(generation);
    }
    let generation: Option<String> = tx.query_row(
        "SELECT json_extract(payload_json, '$.generationId') FROM knowledge_graph_outbox WHERE loupist_id = ?1 AND world_record_id = ?2 ORDER BY created_at_ms, job_id LIMIT 1",
        params![loupist_id, world_record_id], |row| row.get(0),
    ).optional()?;
    Ok(generation.unwrap_or_else(|| mint_id("gen")))
}

fn find_dedup(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
    dedup_key: &str,
    include_stopped: bool,
) -> KnowledgeResult<Option<GraphJobView>> {
    let mut statement = tx.prepare(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND world_record_id = ?2 AND payload_digest = ?3
         ORDER BY created_at_ms DESC LIMIT 1",
    )?;
    let job = statement
        .query_row(params![loupist_id, world_record_id, dedup_key], row_to_job)
        .optional()?;
    Ok(job.filter(|job| {
        include_stopped
            || matches!(
                job.status.as_str(),
                JOB_QUEUED
                    | JOB_RUNNING
                    | JOB_PAUSED
                    | JOB_COMPLETED
                    | JOB_RECONCILE
                    | JOB_RECONCILED
            )
    }))
}

fn generation_needs_reconcile(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
    _generation_id: &str,
) -> KnowledgeResult<bool> {
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox WHERE loupist_id = ?1 AND world_record_id = ?2 AND status = ?3)", params![loupist_id, world_record_id, JOB_RECONCILE], |row| row.get(0))?)
}

fn world_processing_busy(
    tx: &Transaction<'_>,
    world_record_id: &str,
    except_job: &str,
) -> KnowledgeResult<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox WHERE world_record_id = ?1 AND job_id != ?2 AND status = ?3)",
        params![world_record_id, except_job, JOB_RUNNING], |row| row.get(0),
    )?)
}

/// Hold `calls` of the background allowance until [`release_background_call`].
/// The row is running, so the next admission in this process sees it. A crash
/// drops it in [`recover_interrupted`]; an expired-lease pass leaves it alone
/// while the review is still in flight.
pub(super) fn reserve_background_call(
    tx: &Transaction<'_>,
    loupist_id: &str,
    review_id: &str,
    calls: u32,
    at_ms: i64,
) -> KnowledgeResult<()> {
    if calls == 0 {
        return Ok(());
    }
    let document = JobDocument {
        chain_generation_id: None,
        source_grant: None,
        source_allowance_version: 0,
        pending_call: None,
        metered_calls: BTreeMap::new(),
        phase: None,
        map_cache: None,
        map_funding: None,
        superseded_map: None,
        version: 1,
        episode_kind: EPISODE_ALLOWANCE.into(),
        generation_id: mint_id("gen"),
        episode_key: review_id.into(),
        previous_episode_key: None,
        name: String::new(),
        body: String::new(),
        source_binding: None,
        origin_chat_id: None,
        origin_message_id: None,
        origin: JobOrigin::Background,
        user_attempt: false,
        artifact_utf8: None,
        logical_digest: None,
        publication_time: None,
        effective_time: None,
        reference_time: String::new(),
        reference_basis: None,
        chunk_index: None,
        chunk_count: None,
        char_start: None,
        char_end: None,
        chunker: CHUNKER_PARAGRAPHS,
        source_label: String::new(),
        extraction: ExtractionBudget {
            model_profile: String::new(),
            thinking_level: String::new(),
            run_options: BTreeMap::new(),
            embedding_profile: String::new(),
            max_llm_calls: calls,
            max_embedding_calls: 0,
            timeout_ms: 0,
        },
        daily_llm_calls: None,
        daily_retry_min_calls: None,
        dedup_key: review_id.into(),
        mutation_sent: false,
        inference_attempted: false,
        usage_uncertain: false,
        reconciliation_cause: None,
        lease_expires_at_ms: None,
        sealed_revision_id: None,
        attempt_id: None,
        interrupted_attempts: 0,
        host_interruptions: 0,
        unsent_attempts: 0,
        failure: None,
        dropped: ExtractionDrops::default(),
        dropped_figures: Vec::new(),
    };
    let job = insert_job(
        tx,
        loupist_id,
        ALLOWANCE_WORLD,
        ALLOWANCE_REVISION,
        review_id,
        at_ms,
        &document,
    )?;
    if !write_status(tx, &job.job_id, JOB_QUEUED, JOB_RUNNING, &document)? {
        return Err(KnowledgeError::Invalid(
            "could not reserve the review allowance",
        ));
    }
    Ok(())
}

pub(super) fn release_background_call(
    tx: &Transaction<'_>,
    review_id: &str,
) -> KnowledgeResult<()> {
    let job_id: Option<String> = tx
        .query_row(
            "SELECT job_id FROM knowledge_graph_outbox
             WHERE status = ?1 AND json_valid(payload_json)
               AND json_extract(payload_json, '$.episodeKind') = ?2
               AND json_extract(payload_json, '$.episodeKey') = ?3",
            params![JOB_RUNNING, EPISODE_ALLOWANCE, review_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(job_id) = job_id else {
        return Ok(());
    };
    let job = load_job(tx, &job_id)?;
    release_allowance_job(tx, &job, "main")?;
    Ok(())
}

/// Count a review reservation that never reached the ledger, then the caller
/// may release it. A write that fails leaves the reservation in place.
fn account_allowance_reservation(
    store: Option<&crate::store::SqliteStore>,
    tx: &Transaction<'_>,
    job: &GraphJobView,
) -> KnowledgeResult<()> {
    let review_id = job.document.episode_key.as_str();
    let on_catalog = store.is_some_and(|store| store.is_folder_catalog());
    let counted = if on_catalog {
        let connection = store
            .expect("catalog")
            .lock()
            .map_err(|_| KnowledgeError::LockPoisoned)?;
        crate::store::model_usage::model_usage_has_run(&connection, review_id)
    } else {
        crate::store::model_usage::model_usage_has_run(tx, review_id)
    }
    .map_err(|_| KnowledgeError::Invalid("could not read review usage"))?;
    if counted {
        return Ok(());
    }
    let now = crate::local_time::now().timestamp_millis();
    let calls = u64::from(job.document.extraction.max_llm_calls.max(1));
    let row = crate::store::model_usage::ModelUsageRow {
        finished_at_ms: now,
        loupist_id: Some(job.loupist_id.clone()),
        task_id: None,
        data: crate::store::model_usage::ModelUsageData {
            kind: crate::store::model_usage::ModelUsageKind::World,
            surface: crate::runs::log::UsageSurface::World,
            world_origin: Some(crate::scheduled_tasks::allowance::WorldOrigin::Background),
            provider: "unknown".into(),
            credential_kind: None,
            model: "unknown".into(),
            effort: None,
            chat_id: None,
            run_id: review_id.to_owned(),
            started_at_ms: now,
            duration_ms: 0,
            status: crate::store::model_usage::ModelUsageStatus::Ok,
            failure_kind: None,
            measures: crate::store::model_usage::ModelUsageMeasures {
                requests: Some(calls),
                ..Default::default()
            },
            accounts: Vec::new(),
        },
    };
    let id = format!("review-reservation:{review_id}");
    if on_catalog {
        store
            .expect("catalog")
            .put_model_usage(&id, &row)
            .map_err(|_| KnowledgeError::Invalid("could not record the review"))?;
    } else {
        crate::store::model_usage::write_model_usage(tx, &id, &row)
            .map_err(|_| KnowledgeError::Invalid("could not record the review"))?;
    }
    Ok(())
}

fn release_allowance_job(
    tx: &Transaction<'_>,
    job: &GraphJobView,
    schema: &str,
) -> KnowledgeResult<bool> {
    let mut document = job.document.clone();
    document.extraction.max_llm_calls = 0;
    write_status_in(
        tx,
        &job.job_id,
        JOB_RUNNING,
        JOB_CANCELLED,
        &document,
        schema,
    )
}

fn insert_job(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
    world_revision_id: &str,
    dedup_key: &str,
    at_ms: i64,
    document: &JobDocument,
) -> KnowledgeResult<GraphJobView> {
    let job_id = mint_id("job");
    let payload = serde_json::to_string(document)?;
    tx.execute(
        "INSERT INTO knowledge_graph_outbox (
            job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
            payload_digest, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, 'queued', ?5, ?6, ?7)",
        params![
            job_id,
            loupist_id,
            world_record_id,
            world_revision_id,
            payload,
            dedup_key,
            at_ms
        ],
    )?;
    load_job(tx, &job_id)
}

fn write_status(
    tx: &Transaction<'_>,
    job_id: &str,
    expected: &str,
    status: &str,
    document: &JobDocument,
) -> KnowledgeResult<bool> {
    write_status_in(tx, job_id, expected, status, document, "main")
}

fn write_status_in(
    tx: &Transaction<'_>,
    job_id: &str,
    expected: &str,
    status: &str,
    document: &JobDocument,
    schema: &str,
) -> KnowledgeResult<bool> {
    if expected == JOB_RUNNING && status != JOB_RUNNING && document.pending_call.is_some() {
        return Err(KnowledgeError::Invalid(
            "World call accounting has not settled",
        ));
    }
    let payload = serde_json::to_string(document)?;
    let changed = tx.execute(
        &format!(
            "UPDATE {schema}.knowledge_graph_outbox SET status = ?1, payload_json = ?2
         WHERE job_id = ?3 AND status = ?4"
        ),
        params![status, payload, job_id, expected],
    )?;
    Ok(changed == 1)
}

fn list_jobs_with_status(
    tx: &Transaction<'_>,
    loupist_id: &str,
    status: &str,
) -> KnowledgeResult<Vec<GraphJobView>> {
    let mut statement = tx.prepare(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM knowledge_graph_outbox WHERE loupist_id = ?1 AND status = ?2
         ORDER BY created_at_ms, job_id",
    )?;
    let rows = statement.query_map(params![loupist_id, status], row_to_job)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(KnowledgeError::from)
}

fn log_skipped_job(row: &rusqlite::Row<'_>, kind: &str) -> rusqlite::Result<()> {
    // Keep payloads and arbitrary text from damaged rows out of the log.
    let id = row
        .get_ref(0)?
        .as_str()
        .ok()
        .filter(|id| super::model::validate_external_id(id, "invalid job id").is_ok())
        .unwrap_or("<invalid id>");
    eprintln!("Loupist skipped World job {id} during recovery (kind={kind})");
    Ok(())
}

fn list_running(
    tx: &Transaction<'_>,
    schema: &str,
    report_unreadable: bool,
) -> KnowledgeResult<Vec<GraphJobView>> {
    let mut statement = tx.prepare(&format!(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM {schema}.knowledge_graph_outbox WHERE status = ?1 AND json_valid(payload_json)
         ORDER BY created_at_ms, job_id"
    ))?;
    let rows = statement.query([JOB_RUNNING])?;
    readable_jobs(rows, report_unreadable)
}

fn readable_jobs(
    mut rows: rusqlite::Rows<'_>,
    report_unreadable: bool,
) -> KnowledgeResult<Vec<GraphJobView>> {
    let mut jobs = Vec::new();
    while let Some(row) = rows.next()? {
        match row_to_job(row) {
            Ok(job) if validate_loupist_id(&job.loupist_id).is_ok() => jobs.push(job),
            Ok(_)
            | Err(
                rusqlite::Error::FromSqlConversionFailure(..)
                | rusqlite::Error::InvalidColumnType(..),
            ) => {
                if report_unreadable {
                    log_skipped_job(row, "invalid_running_job")?;
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(jobs)
}

fn load_job(tx: &Transaction<'_>, job_id: &str) -> KnowledgeResult<GraphJobView> {
    tx.query_row(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM knowledge_graph_outbox WHERE job_id = ?1",
        params![job_id],
        row_to_job,
    )
    .optional()?
    .ok_or(KnowledgeError::NotFound)
}

fn row_to_job(row: &rusqlite::Row<'_>) -> rusqlite::Result<GraphJobView> {
    let payload: String = row.get(5)?;
    let document: JobDocument = serde_json::from_str(&payload).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(error))
    })?;
    let mut job = GraphJobView {
        job_id: row.get(0)?,
        loupist_id: row.get(1)?,
        world_record_id: row.get(2)?,
        world_revision_id: row.get(3)?,
        status: row.get(4)?,
        payload_digest: row.get(6)?,
        created_at_ms: row.get(7)?,
        host_may_redrive: false,
        document,
        failure: None,
        retryable: None,
        hold: None,
        dropped: None,
        dropped_figures: Vec::new(),
    };
    job.failure = job.document.failure.clone();
    let figure_mismatch = job.document.dropped.figure_mismatch;
    job.dropped = (figure_mismatch > 0).then_some(JobDropped { figure_mismatch });
    job.dropped_figures = job.document.dropped_figures.clone();
    job.host_may_redrive = host_may_redrive(&job);
    job.retryable = job_retryable(&job).then_some(true);
    Ok(job)
}

/// A stopped Source span Try again can fund again. A retired recovery settles
/// the chunk before this one; it is not itself run again.
pub(crate) fn job_retryable(job: &GraphJobView) -> bool {
    if job.document.episode_kind != EPISODE_SPAN || has_unsettled_attempt(&job.document) {
        return false;
    }
    match job.status.as_str() {
        JOB_PAUSED => {
            daily_recovery_minimum(job).is_some()
                || job.document.extraction.max_llm_calls < 2
                || job.document.extraction.max_embedding_calls == 0
                || job
                    .document
                    .failure
                    .as_ref()
                    .is_some_and(|failure| failure.kind == JobFailureKind::WorldFull)
        }
        // A paid call already went out under this status: it is not the
        // unsent failure Try again funds.
        JOB_FAILED_BEFORE => !job.document.inference_attempted,
        JOB_FAILED_EXTRACTION => true,
        _ => false,
    }
}

/// A representation World building can read as text.
pub(super) fn text_media_type(media_type: &str) -> bool {
    media_type.starts_with("text/")
        || media_type == "application/json"
        || media_type.ends_with("+json")
}

pub(super) fn is_world_source_text(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok_and(|body| {
        validate_text(
            body,
            MAX_WORLD_SOURCE_TEXT_BYTES,
            false,
            "graph source text",
        )
        .is_ok()
    })
}

/// Waiting work that leaves the queue when its Source is price data: queued,
/// paused or stopped on its allowance, or ended before any paid call. Running
/// work, and work that may have published, keep their status.
fn price_retirable(job: &GraphJobView) -> bool {
    job.document.episode_kind == EPISODE_SPAN
        && (matches!(job.status.as_str(), JOB_QUEUED | JOB_PAUSED) || host_may_redrive(job))
        && !job.document.mutation_sent
        && job.document.lease_expires_at_ms.is_none()
}

const PRICE_RETIRABLE_STATUSES: &str =
    "'queued', 'paused_budget', 'failed_before_mutation', 'cancelled_before_start'";

/// Move a span's waiting work out of the queue as price data. Its calls already
/// spent stay recorded on the row; none is refunded or sent again.
fn retire_span_price_jobs(
    tx: &Transaction<'_>,
    loupist_id: &str,
    span_id: &str,
) -> KnowledgeResult<u32> {
    let mut statement = tx.prepare(&format!(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms
         FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND status IN ({PRICE_RETIRABLE_STATUSES})
           AND json_extract(payload_json, '$.sourceBinding.spanId') = ?2"
    ))?;
    let jobs = statement
        .query_map(params![loupist_id, span_id], row_to_job)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut retired = 0;
    for mut job in jobs.into_iter().filter(price_retirable) {
        job.document.map_cache = None;
        if write_status(tx, &job.job_id, &job.status, JOB_PRICE_DATA, &job.document)? {
            retired += 1;
        }
    }
    Ok(retired)
}

fn span_has_jobs(tx: &Transaction<'_>, loupist_id: &str, span_id: &str) -> KnowledgeResult<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND json_extract(payload_json, '$.sourceBinding.spanId') = ?2)",
        params![loupist_id, span_id],
        |row| row.get(0),
    )?)
}

/// One final row for a price-data span, so the Source reads as price data and
/// method learning counts it as read: World will add nothing from it. It holds
/// no text and no allowance.
fn mark_price_span(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world: &EnqueueWorld,
    source_record_id: &str,
    source_revision_id: &str,
    material: &super::source::SpanMaterial,
    at_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let generation = generation_for(tx, loupist_id, &world.record_id)?;
    let dedup_key = dedup_digest(&json!({
        "loupistId": loupist_id,
        "worldRecordId": world.record_id,
        "episodeKind": EPISODE_SPAN,
        "outcome": JOB_PRICE_DATA,
        "spanId": material.span_id,
        "sourceRecordId": source_record_id,
        "sourceRevisionId": source_revision_id,
        "payloadDigest": material.selected_digest,
    }))?;
    let (origin_chat_id, origin_message_id) =
        source_chat_origin(tx, loupist_id, source_record_id, &material.capture_id)?;
    let (name, source_label) = episode_context(
        &material.title,
        material.source_class.as_str(),
        &material.provider_identity,
        material.publication_time.as_ref(),
    );
    let (reference_time, reference_basis) =
        reference_time_for(material.publication_time.as_ref(), material.received_at_ms);
    let document = JobDocument {
        chain_generation_id: None,
        source_grant: None,
        source_allowance_version: 0,
        pending_call: None,
        metered_calls: BTreeMap::new(),
        phase: None,
        map_cache: None,
        map_funding: None,
        superseded_map: None,
        version: 1,
        episode_kind: EPISODE_SPAN.into(),
        generation_id: generation,
        episode_key: format!("px_{}", &dedup_key[..16]),
        previous_episode_key: None,
        name,
        body: String::new(),
        source_binding: Some(StoredSourceBinding {
            source_id: material.source_id.clone(),
            capture_id: material.capture_id.clone(),
            representation_id: material.representation_id.clone(),
            span_id: material.span_id.clone(),
            payload_digest: material.selected_digest.clone(),
            binding_role: "extracted_from".into(),
            attribution: material.provider_identity.clone(),
            source_record_id: source_record_id.into(),
            source_revision_id: source_revision_id.into(),
        }),
        origin: frozen_origin(
            tx,
            source_record_id,
            source_revision_id,
            &material.capture_id,
        )?,
        origin_chat_id,
        origin_message_id,
        user_attempt: false,
        artifact_utf8: None,
        logical_digest: None,
        publication_time: material.publication_time.clone(),
        effective_time: None,
        reference_time,
        reference_basis: Some(reference_basis),
        chunk_index: None,
        chunk_count: None,
        char_start: None,
        char_end: None,
        chunker: CHUNKER_PARAGRAPHS,
        source_label,
        extraction: ExtractionBudget {
            model_profile: "none".into(),
            thinking_level: "off".into(),
            run_options: Default::default(),
            embedding_profile: super::graph_inference::LOCAL_EMBEDDING_PROFILE.into(),
            max_llm_calls: 0,
            max_embedding_calls: 0,
            timeout_ms: DEFAULT_TIMEOUT_MS,
        },
        daily_llm_calls: None,
        daily_retry_min_calls: None,
        dedup_key: dedup_key.clone(),
        mutation_sent: false,
        inference_attempted: false,
        usage_uncertain: false,
        reconciliation_cause: None,
        lease_expires_at_ms: None,
        sealed_revision_id: Some(world.revision_id.clone()),
        attempt_id: None,
        interrupted_attempts: 0,
        host_interruptions: 0,
        unsent_attempts: 0,
        failure: None,
        dropped: ExtractionDrops::default(),
        dropped_figures: Vec::new(),
    };
    let job = insert_job(
        tx,
        loupist_id,
        &world.record_id,
        &world.revision_id,
        &dedup_key,
        at_ms,
        &document,
    )?;
    write_status(tx, &job.job_id, JOB_QUEUED, JOB_PRICE_DATA, &document)?;
    load_job(tx, &job.job_id)
}

/// What one queue pass found among a Loupist's waiting Source work.
#[derive(Debug, Default)]
pub(crate) struct PriceRetirement {
    /// Jobs that left the queue as price data.
    pub retired: u32,
    /// Every span this pass read (`revision:span`), price data or not.
    pub classified: Vec<String>,
}

/// Move the waiting work of price-data Sources out of the queue, without a
/// model call ([`super::price_data`]). Completed, running and uncertain work
/// keeps its status. Spans in `known` were read by an earlier pass. Running it
/// again changes nothing.
pub(crate) fn retire_price_jobs(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    known: &BTreeSet<String>,
    at_ms: i64,
) -> KnowledgeResult<PriceRetirement> {
    validate_loupist_id(loupist_id)?;
    let mut statement = tx.prepare(&format!(
        "SELECT DISTINCT json_extract(payload_json, '$.sourceBinding.sourceRecordId'),
                json_extract(payload_json, '$.sourceBinding.sourceRevisionId'),
                json_extract(payload_json, '$.sourceBinding.spanId')
         FROM knowledge_graph_outbox
         WHERE loupist_id = ?1 AND status IN ({PRICE_RETIRABLE_STATUSES})
           AND json_valid(payload_json) AND json_extract(payload_json, '$.episodeKind') = '{EPISODE_SPAN}'
           AND json_extract(payload_json, '$.sourceBinding.spanId') IS NOT NULL"
    ))?;
    let spans = statement
        .query_map([loupist_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut found = PriceRetirement::default();
    for (record_id, revision_id, span_id) in spans {
        let key = format!("{revision_id}:{span_id}");
        if known.contains(&key) {
            continue;
        }
        found.classified.push(key);
        // A Source erased or unreadable since keeps its work as it is.
        let Ok(material) =
            load_revision_span(tx, blobs, loupist_id, &record_id, &revision_id, &span_id)
        else {
            continue;
        };
        if super::price_data::stored_price_data(tx, loupist_id, &material)? {
            found.retired += retire_span_price_jobs(tx, loupist_id, &span_id)?;
        }
    }
    if found.retired > 0 {
        super::learning::world_job_settled(tx, loupist_id, at_ms)?;
    }
    Ok(found)
}

pub fn host_may_redrive(job: &GraphJobView) -> bool {
    matches!(job.status.as_str(), JOB_FAILED_BEFORE | JOB_CANCELLED)
        && !job.document.mutation_sent
        && !job.document.inference_attempted
        && !job.document.usage_uncertain
}

fn world_episode(
    write: &super::KnowledgeWrite<'_>,
    job: &GraphJobView,
    at_ms: i64,
) -> KnowledgeResult<super::world_episodes::WorldEpisode> {
    use super::world_episodes::{EpisodeModel, WorldEpisode};
    let document = &job.document;
    let binding = document
        .source_binding
        .as_ref()
        .ok_or(KnowledgeError::Invalid(
            "graph episode has no source binding",
        ))?;
    let (index, count, start, end) = match (
        document.chunk_index,
        document.chunk_count,
        document.char_start,
        document.char_end,
    ) {
        (Some(index), Some(count), Some(start), Some(end)) => (index, count, start, end),
        _ => legacy_chunk_range(write, job, binding)?,
    };
    Ok(WorldEpisode {
        episode_id: mint_id("eps"),
        loupist_id: job.loupist_id.clone(),
        world_record_id: job.world_record_id.clone(),
        job_id: job.job_id.clone(),
        sealed_revision_id: String::new(),
        previous_revision_id: Some(job.world_revision_id.clone()),
        source_record_id: binding.source_record_id.clone(),
        source_revision_id: binding.source_revision_id.clone(),
        span_id: binding.span_id.clone(),
        chunk_index: Some(index),
        chunk_count: Some(count),
        char_start: Some(start),
        char_end: Some(end),
        reference_time: Some(document.reference_time.clone()),
        reference_basis: Some(document.reference_basis()),
        publication_time: document.publication_time.clone(),
        model: Some(EpisodeModel {
            model_profile: document.extraction.model_profile.clone(),
            thinking_level: document.extraction.thinking_level.clone(),
        }),
        changes: Default::default(),
        backfilled: false,
        created_at_ms: at_ms,
    })
}

fn legacy_chunk_range(
    write: &super::KnowledgeWrite<'_>,
    job: &GraphJobView,
    binding: &StoredSourceBinding,
) -> KnowledgeResult<(u32, u32, u32, u32)> {
    let material = super::source::load_job_span(write, &job.loupist_id, binding)?;
    let body = std::str::from_utf8(&material.bytes)
        .map_err(|_| KnowledgeError::Invalid("graph episode body must be UTF-8"))?;
    let chunks = chunk_episode(body, job.document.chunker)?;
    let mut index = 0usize;
    let mut cursor = job.clone();
    while cursor.document.previous_episode_key.is_some() {
        index += 1;
        if index >= chunks.len() {
            return Err(KnowledgeError::Invalid(
                "graph episode chunk chain is invalid",
            ));
        }
        cursor = predecessor(write.tx, &cursor)?
            .ok_or(KnowledgeError::Invalid("graph predecessor is missing"))?;
    }
    let chunk = &chunks[index];
    if chunk.body != job.document.body {
        return Err(KnowledgeError::Invalid(
            "graph episode chunk differs from the Source span",
        ));
    }
    Ok((
        index as u32,
        chunks.len() as u32,
        chunk.chars.start,
        chunk.chars.end,
    ))
}

// Publication binds attempt identity, exact artifact bytes and completion in one transaction.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn publish_and_complete(
    write: &super::KnowledgeWrite<'_>,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    artifact_utf8: &str,
    logical_digest: &str,
    at_ms: i64,
    usage_uncertain: bool,
    followed: &[crate::store::user_context::MapContextItem],
) -> KnowledgeResult<GraphJobView> {
    publish_extraction(
        write,
        settings,
        job_id,
        attempt_id,
        artifact_utf8,
        logical_digest,
        at_ms,
        usage_uncertain,
        followed,
        None,
        Vec::new(),
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn publish_host_extraction(
    write: &super::KnowledgeWrite<'_>,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    artifact_utf8: &str,
    logical_digest: &str,
    at_ms: i64,
    usage_uncertain: bool,
    followed: &[crate::store::user_context::MapContextItem],
    reading: super::world_episodes::AcceptedReading,
) -> KnowledgeResult<GraphJobView> {
    publish_host_extraction_with_resolutions(
        write,
        settings,
        job_id,
        attempt_id,
        artifact_utf8,
        logical_digest,
        at_ms,
        usage_uncertain,
        followed,
        reading,
        Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn publish_host_extraction_with_resolutions(
    write: &super::KnowledgeWrite<'_>,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    artifact_utf8: &str,
    logical_digest: &str,
    at_ms: i64,
    usage_uncertain: bool,
    followed: &[crate::store::user_context::MapContextItem],
    reading: super::world_episodes::AcceptedReading,
    resolutions: Vec<Resolved>,
) -> KnowledgeResult<GraphJobView> {
    publish_extraction(
        write,
        settings,
        job_id,
        attempt_id,
        artifact_utf8,
        logical_digest,
        at_ms,
        usage_uncertain,
        followed,
        Some(reading),
        resolutions,
    )
}

#[allow(clippy::too_many_arguments)]
fn publish_extraction(
    write: &super::KnowledgeWrite<'_>,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    attempt_id: &str,
    artifact_utf8: &str,
    logical_digest: &str,
    at_ms: i64,
    usage_uncertain: bool,
    followed: &[crate::store::user_context::MapContextItem],
    reading: Option<super::world_episodes::AcceptedReading>,
    resolutions: Vec<Resolved>,
) -> KnowledgeResult<GraphJobView> {
    let host = reading.is_some();
    if sha256(artifact_utf8.as_bytes()) != logical_digest {
        return Err(KnowledgeError::DigestMismatch);
    }
    let job = active_attempt(write.tx, job_id, attempt_id)?;
    if job.document.episode_kind != EPISODE_SPAN || job.document.phase == Some(AttemptPhase::Map) {
        return Err(KnowledgeError::Invalid(
            "publication requires source extraction",
        ));
    }
    // Reset/pack removal can erase the Map while this Reduce has paid work
    // in flight. Its artifact may contain removed data even if the head also
    // moved. Retain the debit and abandon the obsolete projection.
    if job.document.phase == Some(AttemptPhase::Reduce) && job.document.map_cache.is_none() {
        return finish_unpublished(
            write.tx,
            settings,
            job_id,
            attempt_id,
            Unpublished {
                uncertain: usage_uncertain,
                ..Default::default()
            },
            at_ms,
        );
    }
    let admitted = require_world_write(
        write.tx,
        &job.loupist_id,
        &job.world_record_id,
        &job.world_revision_id,
    );
    if admitted.is_err() {
        return settle_without_head(
            write.tx,
            settings,
            &job,
            Some((artifact_utf8, logical_digest)),
            usage_uncertain,
            at_ms,
        );
    }
    if usage_uncertain {
        return settle_without_head(
            write.tx,
            settings,
            &job,
            Some((artifact_utf8, logical_digest)),
            true,
            at_ms,
        );
    }
    let publication = prepare_extraction(write, &job, artifact_utf8, host, resolutions, at_ms)?;
    finish_extraction(write, &job, publication, reading, followed, logical_digest)
}

struct SourcePublication {
    request: super::SealWorld,
    episode: super::world_episodes::WorldEpisode,
    source: Option<super::growth::WorldGrowthSource>,
    temporal: Option<super::model::WorldTemporal>,
    decisions: Vec<IdentityDecision>,
}

fn prepare_extraction(
    write: &super::KnowledgeWrite<'_>,
    job: &GraphJobView,
    artifact_utf8: &str,
    host: bool,
    mut resolutions: Vec<Resolved>,
    at_ms: i64,
) -> KnowledgeResult<SourcePublication> {
    let (_, mut previous) = world_store::load_body(write.tx, &job.world_record_id, Tier::Live)?;
    super::world_corrections::authenticate(write.tx, &job.loupist_id, &mut previous.claims)?;
    // Every entry protects the qualifier budget. A disputed entry also gives
    // the adapter the status to restore if an artifact echoes the user's mark.
    let mut protected = BTreeMap::new();
    for claim in &previous.claims {
        if super::world_corrections::dispute(claim).is_some() {
            protected.insert(
                claim.id.clone(),
                super::world_corrections::reading_status(write.tx, &job.loupist_id, claim)?,
            );
        }
        if let Some(mark) = super::world_corrections::keep_current(claim) {
            protected.entry(claim.id.clone()).or_default();
            protected.entry(mark.pair).or_default();
        }
    }
    let ((mut nodes, mut claims, mut annotations), mut temporal) =
        project_artifact(artifact_utf8, &previous.nodes, host, &protected)?;
    admit_resolutions(&mut resolutions, &nodes, &claims, &previous.claims);
    if !host {
        let by_id: std::collections::HashMap<_, _> = previous
            .claims
            .iter()
            .map(|claim| (&claim.id, claim))
            .collect();
        for claim in &mut claims {
            if let Some(prior) = by_id.get(&claim.id) {
                claim.qualifiers.extend(
                    prior
                        .qualifiers
                        .iter()
                        .filter(|item| super::model::is_temporal_qualifier(&item.key))
                        .cloned(),
                );
            }
        }
    }
    // Resolution from before identifying codes were held left wrong aliases
    // and duplicate nodes; each publication repairs what it finds.
    let merged = super::entity_codes::repair::repair_world_protected(
        write.tx,
        &job.loupist_id,
        &previous,
        &mut nodes,
        &mut claims,
        temporal.as_mut(),
        at_ms,
    )?;
    if let Some(temporal) = &mut temporal {
        super::world_episodes::remap_readings(&previous, &claims, temporal, &merged.nodes)?;
    }
    if let Some(binding) = job.document.source_binding.as_ref().filter(|_| host) {
        super::world_episodes::keep_unreceipted_support(
            write.tx,
            &job.loupist_id,
            &job.world_record_id,
            &binding.span_id,
            &previous,
            &mut claims,
        )?;
    }
    carry_forward_annotations(&previous, &mut annotations);
    let mut spans = evidence_spans(&claims, &annotations);
    spans.extend(
        temporal
            .iter()
            .flat_map(|temporal| temporal.witness_spans().map(str::to_owned)),
    );
    spans.sort_unstable();
    spans.dedup();
    if let Some(binding) = &job.document.source_binding {
        spans.push(binding.span_id.clone());
    }
    let (dependencies, source) = source_closure(write.tx, &job.loupist_id, job, &spans)?;
    let episode = world_episode(write, job, at_ms)?;
    let decisions = resolutions
        .into_iter()
        .map(|resolution| IdentityDecision::Resolved {
            episode_id: episode.episode_id.clone(),
            resolution,
        })
        .chain(
            merged
                .merges
                .into_iter()
                .map(|merge| IdentityDecision::Merged {
                    origin: MergeOrigin::Repair,
                    merge: Box::new(merge),
                }),
        )
        .collect();
    Ok(SourcePublication {
        request: super::SealWorld {
            loupist_id: job.loupist_id.clone(),
            record_id: job.world_record_id.clone(),
            expected_revision_id: Some(job.world_revision_id.clone()),
            at_ms,
            nodes,
            claims,
            annotations,
            dependencies,
        },
        episode,
        source,
        temporal,
        decisions,
    })
}

fn admit_resolutions(
    resolutions: &mut Vec<Resolved>,
    nodes: &[super::GraphNode],
    claims: &[super::GraphClaim],
    prior_claims: &[super::GraphClaim],
) {
    if resolutions.is_empty() {
        return;
    }
    let nodes: BTreeMap<_, _> = nodes.iter().map(|node| (node.id.as_str(), node)).collect();
    let prior: BTreeSet<_> = prior_claims.iter().map(|claim| claim.id.as_str()).collect();
    let new_claims: BTreeMap<_, _> = claims
        .iter()
        .filter(|claim| !prior.contains(claim.id.as_str()))
        .map(|claim| (claim.id.as_str(), &claim.endpoints))
        .collect();
    resolutions.retain_mut(|resolution| {
        let Some(node) = nodes.get(resolution.survivor_node_id.as_str()) else {
            return false;
        };
        resolution
            .added_aliases
            .retain(|alias| node.aliases.contains(alias));
        resolution.endpoints.retain(|moved| {
            new_claims
                .get(moved.claim_id.as_str())
                .is_some_and(|endpoints| {
                    endpoints
                        .iter()
                        .any(|endpoint| endpoint.node_id == node.id && endpoint.role == moved.role)
                })
        });
        true
    });
}

fn finish_extraction(
    write: &super::KnowledgeWrite<'_>,
    job: &GraphJobView,
    publication: SourcePublication,
    reading: Option<super::world_episodes::AcceptedReading>,
    followed: &[crate::store::user_context::MapContextItem],
    logical_digest: &str,
) -> KnowledgeResult<GraphJobView> {
    let SourcePublication {
        request,
        episode,
        source,
        temporal,
        decisions,
    } = publication;
    let at_ms = request.at_ms;
    let chat_id = job.document.origin_chat_id.as_deref();
    let message_id = job.document.origin_message_id.as_deref();
    let sealed = if decisions.is_empty() {
        super::world::seal_world_from_source(
            write.tx, request, chat_id, message_id, source, followed, episode, reading, temporal,
        )
    } else {
        super::world::seal_world_with_origin(
            write.tx,
            request,
            "processing",
            super::world::PublicationOrigin {
                chat_id,
                message_id,
                source,
                episode: Some(episode),
                reading,
                temporal,
                identity_decisions: &decisions,
                ..Default::default()
            },
            followed,
        )
    }?;
    let mut document = job.document.clone();
    finish_artifact(&mut document, logical_digest);
    document.sealed_revision_id = Some(sealed.revision_id);
    document.usage_uncertain = false;
    clear_lease(&mut document);
    if !write_status(write.tx, &job.job_id, JOB_RUNNING, JOB_COMPLETED, &document)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    // The seal rechecked learning while this job still ran; now its own
    // Source is processed.
    source_job_settled(write.tx, job, at_ms)?;
    load_job(write.tx, &job.job_id)
}

pub(super) fn complete_reindex(
    write: &super::KnowledgeWrite<'_>,
    settings: &mut GraphProcessingSettings,
    job: &GraphJobView,
    attempt_id: &str,
    at_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let job = active_attempt(write.tx, &job.job_id, attempt_id)?;
    if job.document.episode_kind == EPISODE_SEALED {
        require_world_read(
            write.tx,
            &job.loupist_id,
            &job.world_record_id,
            &job.world_revision_id,
        )?;
    } else if job.document.episode_kind == EPISODE_RECOVERY {
        require_world_write(
            write.tx,
            &job.loupist_id,
            &job.world_record_id,
            &job.world_revision_id,
        )?;
    } else {
        return Err(KnowledgeError::Invalid(
            "local reindex requires a sealed World",
        ));
    }
    let digest = super::revision::load_revision(write.tx, &job.world_revision_id)?.revision_digest;
    let completed = finish_indexed_head(write, &job, &digest)?;
    if job.document.episode_kind == EPISODE_SEALED {
        return Ok(completed);
    }
    let mut current = load_settings(write.tx, &job.loupist_id)?;
    let mut retired_generations = Vec::new();
    for previous in list_jobs(write.tx, &job.loupist_id)? {
        if previous.world_record_id != job.world_record_id || previous.job_id == job.job_id {
            continue;
        }
        if previous.status == JOB_RECONCILE {
            // Keep the original usage/mutation uncertainty visible in history.
            // This terminal state means the derived graph was replaced, not
            // that the interrupted provider call was refunded or retried.
            let mut document = previous.document.clone();
            clear_lease(&mut document);
            write_status(
                write.tx,
                &previous.job_id,
                JOB_RECONCILE,
                JOB_RECONCILED,
                &document,
            )?;
            retired_generations.push(document.generation_id);
        } else if previous.document.episode_kind == EPISODE_SPAN
            && matches!(previous.status.as_str(), JOB_QUEUED | JOB_PAUSED)
            && !previous.document.mutation_sent
            && !previous.document.inference_attempted
            && !previous.document.usage_uncertain
        {
            let mut document = previous.document.clone();
            document.map_cache = None;
            document.rebase(&job.document.generation_id);
            document.sealed_revision_id = Some(job.world_revision_id.clone());
            clear_lease(&mut document);
            let status = if current.paused {
                JOB_PAUSED
            } else {
                JOB_QUEUED
            };
            write_status(
                write.tx,
                &previous.job_id,
                &previous.status,
                status,
                &document,
            )?;
            write.tx.execute(
                "UPDATE knowledge_graph_outbox SET world_revision_id = ?1 WHERE job_id = ?2",
                params![job.world_revision_id, previous.job_id],
            )?;
        }
    }
    current
        .quarantined_generations
        .retain(|generation| !retired_generations.contains(generation));
    store_settings(write.tx, &job.loupist_id, &current)?;
    settings.quarantined_generations = current.quarantined_generations.clone();
    // Sources saved while quarantined can now enter the queue. Original
    // attempted spans still deduplicate against their preserved history.
    write.enqueue_existing_sources(&job.loupist_id, &current, at_ms)?;
    Ok(completed)
}

fn finish_indexed_head(
    write: &super::KnowledgeWrite<'_>,
    job: &GraphJobView,
    logical_digest: &str,
) -> KnowledgeResult<GraphJobView> {
    let mut document = job.document.clone();
    finish_artifact(&mut document, logical_digest);
    document.sealed_revision_id = Some(job.world_revision_id.clone());
    document.usage_uncertain = false;
    clear_lease(&mut document);
    if !write_status(write.tx, &job.job_id, JOB_RUNNING, JOB_COMPLETED, &document)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    load_job(write.tx, &job.job_id)
}

fn finish_artifact(document: &mut JobDocument, logical_digest: &str) {
    // The canonical World and retained Source spans rebuild the derived index.
    // A settled job needs only its digest and usage receipt, not another graph copy.
    document.map_cache = None;
    document.artifact_utf8 = None;
    document.logical_digest = Some(logical_digest.to_string());
}

fn settle_without_head(
    tx: &Transaction<'_>,
    settings: &mut GraphProcessingSettings,
    job: &GraphJobView,
    artifact: Option<(&str, &str)>,
    usage_uncertain: bool,
    at_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let mut document = job.document.clone();
    if let Some((body, digest)) = artifact {
        document.artifact_utf8 = Some(body.to_owned());
        document.logical_digest = Some(digest.to_owned());
    }
    document.usage_uncertain = document.usage_uncertain || usage_uncertain;
    document.reconciliation_cause = usage_uncertain.then_some(ReconciliationCause::UsageUncertain);
    clear_lease(&mut document);
    quarantine(settings, &document.generation_id);
    if !write_status(tx, &job.job_id, JOB_RUNNING, JOB_RECONCILE, &document)? {
        return Err(KnowledgeError::Invalid(
            "graph job attempt is no longer active",
        ));
    }
    source_job_settled(tx, job, at_ms)?;
    load_job(tx, &job.job_id)
}

/// Topic notes are written by the host, not the derived index; keep the ones
/// a new projection does not restate.
fn carry_forward_annotations(
    previous: &super::model::WorldSnapshotBody,
    annotations: &mut Vec<super::model::TopicAnnotation>,
) {
    for annotation in &previous.annotations {
        if !annotations
            .iter()
            .any(|item| item.topic_id == annotation.topic_id)
        {
            annotations.push(annotation.clone());
        }
    }
}

fn evidence_spans(
    claims: &[super::model::GraphClaim],
    annotations: &[super::model::TopicAnnotation],
) -> Vec<String> {
    let mut spans = Vec::new();
    for claim in claims {
        spans.extend(claim.evidence.iter().map(|item| item.span_id.clone()));
        spans.extend(
            claim
                .qualifier(super::model::SUPERSEDED_BY_SPAN)
                .map(str::to_owned),
        );
    }
    for annotation in annotations {
        spans.extend(annotation.source_span_ids.clone());
    }
    spans.sort();
    spans.dedup();
    spans
}

fn share_budget(total: u32, count: usize, index: usize) -> u32 {
    let count = u32::try_from(count).unwrap_or(u32::MAX).max(1);
    let index = u32::try_from(index).unwrap_or(u32::MAX);
    let base = total / count;
    let extra = total % count;
    base + u32::from(index < extra)
}

fn bound_source_catalog(
    tx: &Transaction<'_>,
    loupist_id: &str,
    binding: &StoredSourceBinding,
) -> KnowledgeResult<(String, String, super::model::SourceRecordPayload)> {
    use super::model::{RecordKind, SourceRecordPayload};
    let stored = super::revision::current_source(tx, loupist_id, &binding.source_record_id)?;
    super::authority::revision_in_record(&stored.record_id, &binding.source_record_id)?;
    if stored.kind != RecordKind::Source {
        return Err(KnowledgeError::Invalid("record is not a Source"));
    }
    super::authority::require_record(tx, loupist_id, &binding.source_record_id)?;
    let payload: SourceRecordPayload = serde_json::from_str(stored.payload_json()?)?;
    Ok((
        binding.source_record_id.clone(),
        stored.revision_digest,
        payload,
    ))
}

pub(super) fn source_head_for_span(
    tx: &Transaction<'_>,
    loupist_id: &str,
    span_id: &str,
) -> KnowledgeResult<(String, String)> {
    use super::model::{RecordKind, SourceRecordPayload};
    let span = super::source::require_any_visible_span(tx, loupist_id, span_id)
        .map_err(|_| KnowledgeError::Invalid("source span has no sealed revision"))?;
    let module = super::authority::require_record(tx, loupist_id, &span.record_id)?;
    if module.kind != RecordKind::Source {
        return Err(KnowledgeError::Invalid("record is not a Source"));
    }
    let Some(head) = module.head_revision_id else {
        return Err(KnowledgeError::Invalid(
            "source span has no sealed revision",
        ));
    };
    let stored = super::revision::load_revision(tx, &head)?;
    let payload: SourceRecordPayload = serde_json::from_str(stored.payload_json()?)?;
    if !payload_has_span(&payload, span_id) {
        return Err(KnowledgeError::Invalid(
            "source span has no sealed revision",
        ));
    }
    Ok((span.record_id, stored.revision_digest))
}

fn source_closure(
    tx: &Transaction<'_>,
    loupist_id: &str,
    job: &GraphJobView,
    span_ids: &[String],
) -> KnowledgeResult<(
    Vec<super::model::EvidenceRevision>,
    Option<super::growth::WorldGrowthSource>,
)> {
    use std::collections::{BTreeMap, BTreeSet};

    use super::model::{DependencyRole, EvidenceRevision, SourceRecordPayload};
    let binding = job.document.source_binding.as_ref();
    if job.document.episode_kind == EPISODE_SPAN
        && binding.is_none_or(|item| {
            item.source_record_id.is_empty() || item.source_revision_id.is_empty()
        })
    {
        return Err(KnowledgeError::Invalid(
            "graph episode source revision is required",
        ));
    }
    // A later source revision still carries earlier spans. Cite that revision
    // for every span it contains, instead of also keeping the previous digest.
    let bound = match binding {
        Some(binding) if !binding.source_revision_id.is_empty() => {
            Some(bound_source_catalog(tx, loupist_id, binding)?)
        }
        _ => None,
    };
    let mut previous_spans: Option<BTreeMap<String, BTreeSet<(String, String)>>> = None;
    let mut dependencies = Vec::new();
    for span_id in span_ids {
        let carried = bound.as_ref().and_then(|(record_id, digest, payload)| {
            payload_has_span(payload, span_id).then(|| (record_id.clone(), digest.clone()))
        });
        let (record_id, revision_digest) = if let Some(pair) = carried {
            pair
        } else if binding.is_some_and(|item| item.span_id == *span_id) {
            return Err(KnowledgeError::NotFound);
        } else {
            // Resolve each sealed Source once. Re-reading every Source for
            // every evidence span holds the publication transaction for minutes
            // in an established World, blocking all other workspace operations.
            if previous_spans.is_none() {
                let mut index: BTreeMap<String, BTreeSet<(String, String)>> = BTreeMap::new();
                let mut loaded = BTreeSet::new();
                for dependency in world_store::dependencies(tx, &job.world_record_id)?
                    .into_iter()
                    .filter(|dependency| dependency.role == DependencyRole::WorldSource)
                {
                    let key = (
                        dependency.record_id.clone(),
                        dependency.revision_digest.clone(),
                    );
                    if !loaded.insert(key.clone()) {
                        continue;
                    }
                    let stored = super::revision::current_source(tx, loupist_id, &key.0)?;
                    let key = (stored.record_id.clone(), stored.revision_digest.clone());
                    let payload: SourceRecordPayload =
                        serde_json::from_str(stored.payload_json()?)?;
                    for capture in payload.source.captures {
                        for representation in capture.representations {
                            for span in representation.spans {
                                index.entry(span.span_id).or_default().insert(key.clone());
                            }
                        }
                    }
                }
                previous_spans = Some(index);
            }
            let found = previous_spans.as_ref().and_then(|index| index.get(span_id));
            let count = found.map_or(0, BTreeSet::len);
            if count == 0
                && matches!(
                    job.document.episode_kind.as_str(),
                    EPISODE_SEALED | EPISODE_RECOVERY
                )
            {
                source_head_for_span(tx, loupist_id, span_id)?
            } else if count == 0 {
                return Err(KnowledgeError::Invalid(
                    "source span has no sealed revision",
                ));
            } else if count != 1 {
                return Err(KnowledgeError::ConflictingDependencyRevision);
            } else {
                found
                    .and_then(|matches| matches.first())
                    .cloned()
                    .ok_or(KnowledgeError::NotFound)?
            }
        };
        if let Some(existing) = dependencies
            .iter()
            .find(|dependency: &&EvidenceRevision| dependency.record_id == record_id)
        {
            if existing.revision_digest != revision_digest {
                return Err(KnowledgeError::ConflictingDependencyRevision);
            }
            continue;
        }
        dependencies.push(EvidenceRevision {
            record_id,
            revision_digest,
            role: DependencyRole::WorldSource,
        });
    }
    let source =
        binding.zip(bound).map(
            |(binding, (_, _, payload))| super::growth::WorldGrowthSource {
                record_id: binding.source_record_id.clone(),
                revision_id: binding.source_revision_id.clone(),
                source_id: binding.source_id.clone(),
                title: payload.source.title,
            },
        );
    Ok((dependencies, source))
}

fn payload_has_span(payload: &super::model::SourceRecordPayload, span_id: &str) -> bool {
    payload.source.captures.iter().any(|capture| {
        capture.representations.iter().any(|representation| {
            representation
                .spans
                .iter()
                .any(|span| span.span_id == span_id)
        })
    })
}

fn clip(value: &str, max: usize) -> String {
    let mut end = max.min(value.len());
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

pub fn binding_matches(document: &JobDocument, delivered_span_ids: &[String]) -> bool {
    let Some(binding) = &document.source_binding else {
        return matches!(
            document.episode_kind.as_str(),
            EPISODE_SEALED | EPISODE_RECOVERY
        );
    };
    delivered_span_ids
        .iter()
        .any(|span| span == &binding.span_id)
}

/// Test conveniences over the app's job transactions, shared by graph tests
/// across the crate.
#[cfg(test)]
impl super::KnowledgeStore {
    pub fn graph_accept_episode(
        &self,
        settings: &GraphProcessingSettings,
        request: AddToWorld,
    ) -> KnowledgeResult<GraphJobView> {
        self.transact(|write| accept_episode(write.tx, write.blobs, settings, request))
    }

    pub fn graph_job(&self, loupist_id: &str, job_id: &str) -> KnowledgeResult<GraphJobView> {
        self.read(|write| get_job(write.tx, loupist_id, job_id))
    }

    /// The jobs the worker loop would dispatch next, one per Loupist.
    pub fn graph_queue_heads(&self) -> KnowledgeResult<Vec<String>> {
        self.read(|write| {
            Ok(queued_loupist_heads(write.tx, &[])?
                .into_iter()
                .map(|job| job.job_id)
                .collect())
        })
    }

    /// The app's claim; a job that cannot start comes back unchanged.
    pub fn graph_mark_running(
        &self,
        settings: &GraphProcessingSettings,
        job_id: &str,
        now_ms: i64,
    ) -> KnowledgeResult<GraphJobView> {
        match self.graph_claim_running(settings, job_id, now_ms)? {
            GraphJobClaim::Acquired(job) | GraphJobClaim::Existing(job) => Ok(job),
        }
    }
}

/// e2e builds only: a Source's World job that finished and left `figures` out because
/// their figures did not match the passage, recorded as [`note_dropped`] and
/// [`finish_job`] record an extraction's, without a model call. It is queued and
/// finished in one transaction, so no worker claims it in between.
#[cfg(feature = "e2e")]
pub(crate) fn e2e_finished_with_dropped_figures(
    tx: &Transaction<'_>,
    blobs: &BlobStore,
    request: AddToWorld,
    figures: Vec<DroppedFigure>,
) -> KnowledgeResult<GraphJobView> {
    let mut settings = load_settings(tx, &request.loupist_id)?;
    settings.enrichment_enabled = true;
    settings.paused = false;
    for field in [&mut settings.helper_provider, &mut settings.helper_model] {
        if field.as_deref().unwrap_or("").is_empty() {
            *field = Some("fixture".into());
        }
    }
    let at_ms = request.at_ms;
    let job = accept_episode(tx, blobs, &settings, request)?;
    let mut document = job.document.clone();
    document.dropped.figure_mismatch = u32::try_from(figures.len()).unwrap_or(u32::MAX);
    document.dropped_figures = figures.into_iter().take(MAX_DROPPED_FIGURES).collect();
    if !write_status(tx, &job.job_id, JOB_QUEUED, JOB_COMPLETED, &document)? {
        return Err(KnowledgeError::Invalid(
            "the fixture World job was not queued",
        ));
    }
    let job = load_job(tx, &job.job_id)?;
    source_job_settled(tx, &job, at_ms)?;
    Ok(job)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(in crate::knowledge) mod storage_publication_tests {
    use super::*;
    use crate::knowledge::{
        Authorship, Coverage, CreateRecord, KnowledgeStore, RecordKind, RepresentationRole,
        RetainMaterial, RetainSource, RetainedSource, Selector, SourceClass,
    };

    const OWNER: &str = "loupist-storage-publication";
    const AT: i64 = 1_700_000_000_000;

    pub(in crate::knowledge) fn retain(
        store: &KnowledgeStore,
        owner: &str,
        label: &str,
    ) -> RetainedSource {
        let source = store
            .create_record(CreateRecord {
                loupist_id: owner.into(),
                kind: RecordKind::Source,
                title: label.into(),
                at_ms: AT,
            })
            .unwrap();
        store
            .retain_source(RetainSource {
                origin: None,
                loupist_id: owner.into(),
                record_id: source.record_id,
                expected_revision_id: None,
                at_ms: AT,
                source_id: None,
                title: label.into(),
                source_class: SourceClass::PublisherDocument,
                origin_locator: "https://example.test/notes".into(),
                provider_identity: "fixture".into(),
                authorship: Authorship::Publisher,
                coverage: Coverage::IncludedFull,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                publication_time: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: "doc-notes".into(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: label.as_bytes().to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: label.len() as u64,
                    },
                    context_note: String::new(),
                }),
            })
            .unwrap()
    }

    #[test]
    fn second_source_uses_tables_and_filters_unadmitted_resolutions() {
        use crate::knowledge::world_identity_log::{ClaimMove, Mention, ResolutionOrigin};

        let temp = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(temp.path().join("knowledge.sqlite")).unwrap();
        let mut settings = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("fixture".into()),
            helper_model: Some("fixture-local".into()),
            ..GraphProcessingSettings::default()
        };
        let source = retain(&store, OWNER, "Ada directed the engine.");
        let first_span = source.span_id.as_deref().unwrap();
        let first = store
            .transact(|write| write.enqueue_source_world(OWNER, &source, &settings, AT))
            .unwrap()
            .unwrap();
        let world = &first.world_record_id;
        let running = store
            .graph_mark_running(&settings, &first.job_id, AT + 1)
            .unwrap();
        let attempt = running.document.attempt_id.as_deref().unwrap();
        store.graph_note_inference(&first.job_id, attempt).unwrap();
        let artifact = tests::world_artifact(&[first_span]);
        let first = store
            .graph_publish_and_complete(
                &mut settings,
                &first.job_id,
                attempt,
                &artifact,
                &sha256(artifact.as_bytes()),
                AT + 2,
                false,
            )
            .unwrap();
        let first_revision = first.document.sealed_revision_id.as_deref().unwrap();
        let prior = store.transact(|write| {
            let prior = crate::knowledge::world_store::archived_world_columns(write.tx, first_revision)?;
            write.tx.execute_batch(
                "UPDATE knowledge_erasure SET armed = 1;
                 DROP TRIGGER knowledge_record_revisions_no_update;",
            )?;
            assert_eq!(write.tx.execute("DELETE FROM knowledge_world_snapshots WHERE record_id = ?1", [world])?, 1);
            write.tx.execute_batch("UPDATE knowledge_erasure SET armed = 0;")?;
            write.tx.execute(
                "UPDATE knowledge_record_revisions SET payload_json = '{}', dependency_json = '[]'
                 WHERE revision_id = ?1",
                [first_revision],
            )?;
            assert_eq!(write.tx.execute(
                "UPDATE knowledge_world_tables_state SET store = 'tables' WHERE world_record_id = ?1",
                [world],
            )?, 1);
            let context = write.enqueue_world_context(OWNER, AT + 3)?;
            assert_eq!(context.revision_id, first_revision);
            assert_eq!(context.confirmed_spans, [(source.record_id.clone(), first_span.into())].into());
            Ok(prior)
        }).unwrap();
        let next_source = retain(&store, OWNER, "Ada left the engine.");
        let second_span = next_source.span_id.as_deref().unwrap();
        let second = store
            .transact(|write| write.enqueue_source_world(OWNER, &next_source, &settings, AT + 4))
            .unwrap()
            .unwrap();

        let running = store
            .graph_mark_running(&settings, &second.job_id, AT + 5)
            .unwrap();
        let attempt = running.document.attempt_id.as_deref().unwrap();
        store.graph_note_inference(&second.job_id, attempt).unwrap();
        let mut artifact: Value =
            serde_json::from_str(&tests::world_artifact(&[first_span, second_span])).unwrap();
        artifact["nodes"][0]["aliases"] = json!(["Ada Lovelace"]);
        let survivor = format!("nod_{}", "c".repeat(32));
        let duplicate = format!("nod_{}", "d".repeat(32));
        let unadmitted_node = format!("nod_{}", "e".repeat(32));
        let unadmitted_claim = format!("clm_{}", "e".repeat(32));
        let nodes = artifact["nodes"].as_array_mut().unwrap();
        for (id, name) in [
            (&survivor, "Subaru 7270.T"),
            (&duplicate, "Subaru Corporation 7270.T"),
        ] {
            nodes.push(json!({
                "adapter_id": id, "name": name, "kind": "Organization",
                "aliases": [], "description": "", "source_role": "source", "properties": {}
            }));
        }
        nodes.push(json!({
            "adapter_id": unadmitted_node, "name": "$42 million", "kind": "Metric",
            "aliases": [], "description": "", "source_role": "source", "properties": {}
        }));
        artifact["claims"][1]["endpoints"][1]["node_id"] = json!(duplicate);
        let mut rejected = artifact["claims"][1].clone();
        rejected["adapter_id"] = json!(unadmitted_claim);
        rejected["endpoints"][1]["node_id"] = json!(unadmitted_node);
        artifact["claims"].as_array_mut().unwrap().push(rejected);
        let artifact = artifact.to_string();
        let second = store.transact(|write| {
            let job = active_attempt(write.tx, &second.job_id, attempt)?;
            let surviving = Resolved {
                origin: ResolutionOrigin::Resolver,
                mention: Mention { name: "Ada Lovelace".into(), kind: "Entity".into(), aliases: Vec::new() },
                survivor_node_id: format!("nod_{}", "a".repeat(32)),
                added_aliases: vec!["Ada Lovelace".into()],
                endpoints: [
                    ClaimMove { claim_id: format!("clm_{}", "d".repeat(32)), role: "source".into() },
                    ClaimMove { claim_id: format!("clm_{}", "d".repeat(32)), role: "target".into() },
                    ClaimMove { claim_id: unadmitted_claim.clone(), role: "source".into() },
                ].into(),
            };
            let rejected = Resolved {
                origin: ResolutionOrigin::SameChunk,
                mention: surviving.mention.clone(),
                survivor_node_id: unadmitted_node.clone(),
                added_aliases: Vec::new(),
                endpoints: BTreeSet::new(),
            };
            let resolutions = vec![surviving, rejected];
            let publication = prepare_extraction(write, &job, &artifact, false, resolutions, AT + 6)?;
            assert_eq!(publication.request.dependencies.len(), 2);
            let resolved: Vec<_> = publication.decisions.iter().filter_map(|decision| match decision {
                IdentityDecision::Resolved { resolution, .. } => Some(resolution),
                IdentityDecision::Merged { .. } => None,
            }).collect();
            assert_eq!(resolved.len(), 1);
            assert_eq!(resolved[0].endpoints.len(), 1);
            assert_eq!(resolved[0].endpoints.iter().next().unwrap().role, "source");
            // Release A writes with the snapshot seal after exercising table-only reads.
            write.tx.execute(
                "UPDATE knowledge_record_revisions SET payload_json = ?2, dependency_json = ?3
                 WHERE revision_id = ?1",
                params![first_revision, prior.0, prior.1],
            )?;
            write.tx.execute_batch(
                "CREATE TRIGGER knowledge_record_revisions_no_update BEFORE UPDATE ON knowledge_record_revisions
                 BEGIN SELECT RAISE(ABORT, 'immutable'); END;",
            )?;
            write.tx.execute(
                "UPDATE knowledge_world_tables_state SET store = 'snapshot' WHERE world_record_id = ?1",
                [world],
            )?;
            finish_extraction(write, &job, publication, None, &[], &sha256(artifact.as_bytes()))
        }).unwrap();
        assert_eq!(second.status, JOB_COMPLETED);
        let revision_id = second.document.sealed_revision_id.as_deref().unwrap();
        drop(store);
        let store = KnowledgeStore::open(temp.path().join("knowledge.sqlite")).unwrap();
        assert_eq!(
            store
                .get_revision(OWNER, revision_id)
                .unwrap()
                .dependencies
                .len(),
            2
        );
        store
            .read(|read| {
                let row: (String, String, String, i64) = read.tx.query_row(
                    "SELECT i.origin, i.episode_id, c.role, i.at_ms
                 FROM knowledge_world_identity_log i
                 JOIN knowledge_world_identity_claims c USING (world_record_id, decision_id)
                 JOIN knowledge_world_episodes e USING (episode_id)
                 WHERE e.job_id = ?1 AND e.sealed_revision_id = ?2",
                    params![second.job_id, revision_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(row.0, "resolver");
                assert!(row.1.starts_with("eps_"));
                assert_eq!(row.2, "source");
                assert_eq!(row.3, AT + 6);
                let repair: (String, String) = read.tx.query_row(
                    "SELECT i.survivor_node_id, c.role
                     FROM knowledge_world_identity_log i
                     JOIN knowledge_world_identity_claims c USING (world_record_id, decision_id)
                     WHERE i.world_record_id = ?1 AND i.origin = 'repair' AND i.absorbed_node_id = ?2
                       AND i.seq = (SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?3)",
                    params![world, duplicate, revision_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert_eq!(repair, (survivor.clone(), "target".to_owned()));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn confirmed_reread_queues_a_fresh_episode_and_preserves_completed_jobs() {
        use crate::knowledge::world::seal_world_with_provenance;

        let temp = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(temp.path().join("knowledge.sqlite")).unwrap();
        let mut settings = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("fixture".into()),
            helper_model: Some("fixture".into()),
            ..Default::default()
        };
        let source = retain(&store, OWNER, "Ada directed the engine.");
        let first = store
            .transact(|write| write.enqueue_source_world(OWNER, &source, &settings, AT))
            .unwrap()
            .unwrap();
        let running = store
            .graph_mark_running(&settings, &first.job_id, AT + 1)
            .unwrap();
        let attempt = running.document.attempt_id.as_deref().unwrap();
        store.graph_note_inference(&first.job_id, attempt).unwrap();
        let artifact = tests::world_artifact(&[source.span_id.as_deref().unwrap()]);
        let finished = store
            .graph_publish_and_complete(
                &mut settings,
                &first.job_id,
                attempt,
                &artifact,
                &sha256(artifact.as_bytes()),
                AT + 2,
                false,
            )
            .unwrap();
        assert_eq!(finished.status, JOB_COMPLETED);
        let source_ids = [source.record_id];
        let restored = store.transact(|write| {
            let checkpoint_seq: i64 = write.tx.query_row(
                "SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?1",
                [&first.world_revision_id], |row| row.get(0),
            )?;
            let restored = seal_world_with_provenance(write.tx, super::super::SealWorld {
                record_id: first.world_record_id.clone(),
                loupist_id: OWNER.into(),
                expected_revision_id: finished.document.sealed_revision_id.clone(),
                at_ms: AT + 3,
                nodes: Vec::new(), claims: Vec::new(), annotations: Vec::new(),
                dependencies: Vec::new(),
            }, "user", Some(json!({"kind":"world_restore", "checkpointSeq":checkpoint_seq})), None)?;
            // The K1 command writes this receipt beside the restore seal.
            write.tx.execute(
                "INSERT INTO knowledge_growth_events
                 (event_id, loupist_id, at_ms, kind, record_id, actor, summary, origin, publication_json)
                 VALUES (?1, ?2, ?3, 'world_restored', ?4, 'user', 'World restored', ?5, ?6)",
                params![mint_id("evt"), OWNER, AT + 3, first.world_record_id,
                    json!({"checkpointSeq":checkpoint_seq}).to_string(),
                    json!({"revisionId":restored.revision_id}).to_string()],
            )?;
            Ok(restored.revision_id)
        }).unwrap();
        store
            .transact(|write| {
                let max = settings.max_llm_calls;
                assert_eq!(
                    retry_sources_processing(write.tx, &settings, OWNER, &source_ids, max)?,
                    SourcesRetried {
                        continued: 0,
                        skipped: 1
                    },
                );
                assert!(matches!(
                    write.reread_restored_sources(
                        &settings,
                        OWNER,
                        &restored,
                        &source_ids,
                        max + 1,
                        AT + 4
                    ),
                    Err(KnowledgeError::AllowanceChanged),
                ));
                assert_eq!(
                    write.reread_restored_sources(
                        &settings,
                        OWNER,
                        &restored,
                        &source_ids,
                        max,
                        AT + 4
                    )?,
                    SourcesRetried {
                        continued: 1,
                        skipped: 0
                    },
                );
                assert_eq!(
                    write.reread_restored_sources(
                        &settings,
                        OWNER,
                        &restored,
                        &source_ids,
                        max,
                        AT + 5
                    )?,
                    SourcesRetried {
                        continued: 0,
                        skipped: 1
                    },
                );
                Ok(())
            })
            .unwrap();
        let reread = store
            .read(|read| {
                let jobs = list_jobs(read.tx, OWNER)?;
                assert_eq!(jobs.len(), 2);
                Ok(jobs
                    .into_iter()
                    .find(|job| job.status == JOB_QUEUED)
                    .unwrap())
            })
            .unwrap();
        assert!(reread.document.user_attempt);
        assert_eq!(reread.world_revision_id, restored);
        assert_ne!(reread.document.episode_key, first.document.episode_key);
        let running = store
            .graph_mark_running(&settings, &reread.job_id, AT + 6)
            .unwrap();
        let attempt = running.document.attempt_id.as_deref().unwrap();
        store.graph_note_inference(&reread.job_id, attempt).unwrap();
        let finished = store
            .graph_publish_and_complete(
                &mut settings,
                &reread.job_id,
                attempt,
                &artifact,
                &sha256(artifact.as_bytes()),
                AT + 7,
                false,
            )
            .unwrap();
        assert_eq!(finished.status, JOB_COMPLETED);
        assert_eq!(
            store.graph_job(OWNER, &first.job_id).unwrap().status,
            JOB_COMPLETED
        );
    }

    #[test]
    fn account_refused_requeues_without_quarantine_or_retry_burn() {
        let temp = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(temp.path().join("knowledge.sqlite")).unwrap();
        let mut settings = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("openai".into()),
            helper_model: Some("gpt-6-luna".into()),
            ..Default::default()
        };
        let source = retain(&store, OWNER, "Rate limited filing.");
        let first = store
            .transact(|write| write.enqueue_source_world(OWNER, &source, &settings, AT))
            .unwrap()
            .unwrap();

        // Repeated deterministic refusals (> UNSENT_RETRIES) never burn retries or quarantine.
        for step in 0..(UNSENT_RETRIES + 3) {
            let now = AT + 1 + i64::from(step) * 2;
            let running = store
                .graph_mark_running(&settings, &first.job_id, now)
                .unwrap();
            let attempt = running.document.attempt_id.as_deref().unwrap();
            let ended = store
                .graph_finish_unpublished(
                    &mut settings,
                    &first.job_id,
                    attempt,
                    Unpublished {
                        account_refused: true,
                        ..Default::default()
                    },
                    now + 1,
                )
                .unwrap();
            assert_eq!(ended.status, JOB_QUEUED);
            assert!(!ended.document.inference_attempted);
            assert!(!ended.document.usage_uncertain);
            assert!(ended.document.attempt_id.is_none());
            assert_eq!(ended.document.unsent_attempts, 0);
            assert_eq!(ended.document.interrupted_attempts, 0);
            assert_eq!(ended.document.host_interruptions, 0);
        }
        assert!(settings.quarantined_generations.is_empty());
        let persisted = store.read(|read| load_settings(read.tx, OWNER)).unwrap();
        assert!(persisted.quarantined_generations.is_empty());
    }
}
