use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{
    domain::MemorySaveSkipReason,
    store::{StoreError, StoreResult},
};

pub const MAX_TASKS_PER_LOUPIST: usize = 100;
pub const MAX_RUN_HISTORY: usize = 50;
pub const MAX_PROMPT_BYTES: usize = 128 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ReportPolicy {
    WhenMet,
    EveryRun,
    WhenNew,
    OnCondition,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DeliveryTarget {
    #[default]
    Bot,
    None,
    /// Legacy destination retained for saved tasks and run snapshots.
    Briefing,
}

impl DeliveryTarget {
    pub(crate) fn effective(self) -> Self {
        match self {
            Self::Briefing => Self::Bot,
            other => other,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum NotifyPolicy {
    Now,
    #[default]
    Digest,
    Off,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TaskDelivery {
    pub to: DeliveryTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub notify: Option<NotifyPolicy>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(untagged, deny_unknown_fields)]
pub enum TaskSubject {
    Asset { asset: String },
    World { world: String },
    Lens { lens: String },
    Name { name: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "kebab-case")]
pub enum WatchPreset {
    FilingsAndResults,
    ThesisLines,
    ResultsFollowUp,
    PriceMove,
    WeekInReview,
    FactChanges,
    AssetDaily,
    MorningSummary,
}

/// A bundled learning preset, by the name of its file in `agent/learning-presets/`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "kebab-case")]
pub enum LearningPresetId {
    AssetDaily,
    Theme,
    CompanyFilings,
    MacroSeries,
    Question,
    Market,
}

impl LearningPresetId {
    #[cfg(test)]
    pub(crate) const ALL: [Self; 6] = [
        Self::AssetDaily,
        Self::Theme,
        Self::CompanyFilings,
        Self::MacroSeries,
        Self::Question,
        Self::Market,
    ];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::AssetDaily => "asset-daily",
            Self::Theme => "theme",
            Self::CompanyFilings => "company-filings",
            Self::MacroSeries => "macro-series",
            Self::Question => "question",
            Self::Market => "market",
        }
    }
}

/// What `scheduled_task_from_preset` opens: a watch preset or a learning
/// preset. `asset-daily` reads as the watch id it has always been.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(untagged)]
pub enum PresetId {
    Watch(WatchPreset),
    Learning(LearningPresetId),
}

impl PresetId {
    /// The same preset with Track daily's watch id read as the learning preset it is.
    pub(crate) fn normalized(self) -> Self {
        match self {
            Self::Watch(WatchPreset::AssetDaily) => Self::Learning(LearningPresetId::AssetDaily),
            other => other,
        }
    }
}

impl WatchPreset {
    /// A preset whose run is a check. Offering or editing one must keep that
    /// check; it is never an unconditional model task.
    pub(crate) fn runs_on_check(self) -> bool {
        matches!(self, Self::PriceMove | Self::FactChanges)
    }
}

/// Which edition a legacy briefing used. Missing on a briefing written before
/// editions means the morning one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BriefingEdition {
    #[default]
    Morning,
    Evening,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TaskWatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub report: Option<ReportPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub delivery: Option<TaskDelivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub subjects: Option<Vec<TaskSubject>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub preset: Option<WatchPreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub terms: Option<String>,
    /// The dated event a results follow-up is about. Absent on older tasks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub event: Option<TaskEvent>,
}

/// A dated event, such as a results release, that a task follows up.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct TaskEvent {
    /// The event's day, `YYYY-MM-DD`.
    pub date: String,
    pub precision: EventPrecision,
}

/// Whether the event's day is announced or only expected.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EventPrecision {
    /// The day was announced.
    Exact,
    /// The day is expected but not announced.
    Estimated,
}

impl TaskEvent {
    pub(crate) fn validate(&self) -> StoreResult<()> {
        let canonical = chrono::NaiveDate::parse_from_str(&self.date, "%Y-%m-%d")
            .is_ok_and(|day| day.format("%Y-%m-%d").to_string() == self.date);
        if !canonical {
            return Err(invalid("an event date must be a calendar day, YYYY-MM-DD"));
        }
        Ok(())
    }
}

impl TaskWatch {
    pub(crate) fn validate(&self) -> StoreResult<()> {
        if let Some(terms) = &self.terms {
            one_line_160(
                terms,
                "watch terms must be one line of at most 160 characters",
            )?;
        }
        if let Some(event) = &self.event {
            event.validate()?;
        }
        if let Some(subjects) = &self.subjects {
            if subjects.len() > 8 {
                return Err(invalid("a task may have at most eight subjects"));
            }
            for subject in subjects {
                match subject {
                    TaskSubject::Asset { asset } => identifier(asset)?,
                    TaskSubject::World { world } => identifier(world)?,
                    TaskSubject::Lens { lens } => identifier(lens)?,
                    TaskSubject::Name { name } => bounded_text(name, 200, false)?,
                }
            }
        }
        Ok(())
    }
}

/// A Loupist's learning settings when its config states none.
pub(crate) const DEFAULT_LEARNING_DAILY_REQUESTS: u32 = 1_000;
pub(crate) const DEFAULT_LEARNING_PROGRAM_CAP: u32 = 80;
pub(crate) const MAX_LEARNING_PROGRAM_CAP: u32 = 150;
const MAX_LEARNING_BRIEF_BYTES: usize = 8 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LearningDepth {
    Light,
    Standard,
    Deep,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum AllLearningConnections {
    AllEnabled,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(untagged)]
pub enum LearningConnections {
    All(AllLearningConnections),
    Selected(Vec<String>),
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct LearningScope {
    pub connections: LearningConnections,
    pub web: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct LearningKeeps {
    pub sources: bool,
    pub lens: bool,
    pub asset_reads: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct LearningProgram {
    pub depth: LearningDepth,
    pub scope: LearningScope,
    pub keeps: LearningKeeps,
    /// The learning preset the program was created from, for display. After
    /// creation the program is ordinary data. Absent on older programs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub preset: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LearningBudget {
    pub soft: u32,
    pub hard: u32,
}

impl LearningProgram {
    pub(crate) fn budget(&self, subjects: &[TaskSubject], first_run: bool) -> LearningBudget {
        let assets = subjects
            .iter()
            .filter(|subject| matches!(subject, TaskSubject::Asset { .. }))
            .count();
        let (soft, hard) = match (assets, self.depth, first_run) {
            (0, _, true) => (38, 50),
            (0, _, false) => (12, 16),
            (1, LearningDepth::Light, true) => (11, 15),
            (1, LearningDepth::Light, false) => (15, 20),
            (1, _, true) => (20, 26),
            (1, _, false) => (21, 28),
            (_, _, true) => (18, 24),
            (_, _, false) => (20, 26),
        };
        LearningBudget { soft, hard }
    }

    /// The hard budget of the largest light update: the smallest nonzero
    /// daily learning allowance, so every light update can finish.
    pub(crate) fn light_update_hard_budget() -> u32 {
        let light = |assets: usize| {
            Self {
                depth: LearningDepth::Light,
                scope: LearningScope {
                    connections: LearningConnections::Selected(Vec::new()),
                    web: false,
                },
                keeps: LearningKeeps {
                    sources: false,
                    lens: false,
                    asset_reads: false,
                },
                preset: None,
            }
            .budget(
                &vec![
                    TaskSubject::Asset {
                        asset: String::new()
                    };
                    assets
                ],
                false,
            )
            .hard
        };
        (0..=2).map(light).max().unwrap_or_default()
    }

    fn validate(&self, watch: &TaskWatch) -> StoreResult<()> {
        if let Some(preset) = &self.preset {
            if preset.is_empty() || preset.len() > 64 || preset.chars().any(char::is_control) {
                return Err(invalid("preset id is invalid"));
            }
        }
        if let LearningConnections::Selected(connections) = &self.scope.connections {
            for id in connections {
                validate_connection_reference(id)?;
            }
        }
        if self.keeps.asset_reads
            && !watch
                .subjects
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|subject| matches!(subject, TaskSubject::Asset { .. }))
        {
            return Err(invalid("keeping asset reads requires an asset subject"));
        }
        Ok(())
    }
}

/// One line of at most 160 characters, the same rule as watch `terms`.
pub(crate) fn one_line_160(value: &str, message: &str) -> StoreResult<()> {
    bounded_text(value, 640, false)?;
    if value.chars().count() > 160 || value.chars().any(char::is_control) {
        return Err(invalid(message));
    }
    Ok(())
}

pub(crate) fn validate_when_met_summary(value: &str) -> StoreResult<()> {
    one_line_160(
        value,
        "when_met_summary must be one line of at most 160 characters",
    )
}

pub const MAX_ACTIVE_TRIGGERS: usize = 24;
pub const MIN_TRIGGER_INTERVAL_MINUTES: u32 = 5;
pub const MAX_TRIGGER_READS_PER_EVALUATION: usize = 64;
pub const MAX_TRIGGER_ROUNDS: u32 = 3;
pub const MAX_TRIGGER_READS_PER_DAY: u32 = 8_000;
pub const MAX_TRIGGER_AGENT_RUNS_PER_DAY: u32 = 12;
pub const MAX_TRIGGERED_RUNS_PER_LOUPIST_DAY: u32 = 36;
pub const MAX_STORED_EVALUATIONS: usize = 20;
pub const MAX_TRIGGER_ARGS_BYTES: usize = 2 * 1024;
pub const MAX_TRIGGER_STATE_BYTES: usize = 8 * 1024;
pub const MAX_TRIGGER_READING_CHARS: usize = 160;
pub const MAX_TRIGGER_EVIDENCE_BYTES: usize = 4 * 1024;
pub const TRIGGER_TIMEOUT_SECONDS: u64 = 20;
pub const TRIGGER_QUEUE_WAIT: std::time::Duration = std::time::Duration::from_secs(60);
pub const TRIGGER_DRY_RUN_DAYS: usize = 20;
pub const TRIGGER_DRY_RUN_READS: usize = 320;
pub const TRIGGER_STALE_AFTER_DAYS: u32 = 5;
pub const TRIGGER_FAILURE_STREAK: u32 = 3;

/// `proposed` waits for Turn on. `on` is the approved check. `update_proposed`
/// keeps running the approved hash while a newer one waits. `failing` has
/// stopped after three code errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriggerPhase {
    Proposed,
    On,
    UpdateProposed,
    Failing,
}

impl TriggerPhase {
    pub(crate) fn evaluates(self) -> bool {
        matches!(self, Self::On | Self::UpdateProposed)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriggerOutcome {
    Met,
    NotMet,
    Error,
    NoData,
    RateLimited,
    Stale,
    SkippedBusy,
}

impl TriggerOutcome {
    pub(crate) fn updates_state(self) -> bool {
        matches!(self, Self::Met | Self::NotMet)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerScriptRef {
    pub name: String,
    pub version: u32,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerActiveHours {
    pub days: Vec<u8>,
    pub start: String,
    pub end: String,
    pub timezone: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerApproval {
    pub version: u32,
    pub sha256: String,
    pub at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub configuration: Option<TriggerConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub test: Option<TriggerDryRun>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerToolGrant {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub provider: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerConfiguration {
    #[serde(default)]
    pub fire_once: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub expires_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub arg_schema:
        Option<std::collections::BTreeMap<String, crate::store::scripts::ScriptArgDisplay>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub summary: Option<String>,
    /// What the user is told when the check is met. A preset stores a locale key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub when_met_summary: Option<String>,
    #[cfg_attr(test, ts(type = "Record<string, unknown>"))]
    pub args: serde_json::Map<String, serde_json::Value>,
    pub tools: Vec<TriggerToolGrant>,
    pub reads_per_check: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub active_hours: Option<TriggerActiveHours>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub price_subjects: Option<Vec<TaskSubject>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(
    tag = "reading_key",
    content = "reading_params",
    rename_all = "camelCase"
)]
pub enum TriggerReading {
    NoAssetBeyondBand,
    NoLevelCrossed,
    NoVolumeSpike,
    NoNewItem,
    NoNewFact,
    RecordedStartingPoint,
    RecordedListedItems { count: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerDryDay {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub display: Option<TriggerReading>,
    pub date: String,
    pub outcome: TriggerOutcome,
    pub reading: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerScoreDay {
    pub date: String,
    pub previous: TriggerOutcome,
    pub next: TriggerOutcome,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerScores {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) baseline: Option<TriggerScriptRef>,
    pub previous_met: u32,
    pub next_met: u32,
    pub compared: u32,
    pub days: Vec<TriggerScoreDay>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TriggerErrorCode {
    RefusedTool { tool: String },
    Timeout,
    EvaluationTimeout,
    OutputTooLarge,
    Incomplete,
    NoResult,
    InvalidResult,
    StateTooLarge,
    UnsourcedFigure,
    RateLimited,
    Unavailable,
    Stale,
    ScriptError,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriggerReplayMode {
    #[default]
    Replayed,
    LiveOnly,
    SingleDay,
    Skipped,
}

/// What `trigger_save` shows on the proposal or update card.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerDryRun {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) custom_trust: Option<Box<crate::chat::handoff::HandoffTrust>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub today_display: Option<TriggerReading>,
    #[serde(default)]
    pub replay_mode: TriggerReplayMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error_code: Option<TriggerErrorCode>,
    pub today_met: bool,
    pub today_reading: String,
    pub today_outcome: TriggerOutcome,
    pub fired_on: Vec<String>,
    pub replayed: u32,
    pub unreplayed: u32,
    pub days: Vec<TriggerDryDay>,
    pub reads: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub scores: Option<TriggerScores>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerPending {
    pub version: u32,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub proposed_in_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub test: Option<TriggerDryRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub configuration: Option<TriggerConfiguration>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReplayBoundaryKind {
    Reset,
    MissingLedger,
}

/// A position in the state sequence that began at a host reset or a lost ledger.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct ReplayBoundary {
    pub(crate) generation: u64,
    pub(crate) kind: ReplayBoundaryKind,
    pub(crate) offset: u64,
}

impl ReplayBoundary {
    pub(crate) const INITIAL: Self = Self {
        generation: 0,
        kind: ReplayBoundaryKind::Reset,
        offset: 0,
    };

    pub(crate) fn starts_reset(self) -> bool {
        self.kind == ReplayBoundaryKind::Reset && self.generation < u64::MAX && self.offset == 0
    }

    pub(crate) fn follows(self, previous: Self) -> bool {
        self.kind == ReplayBoundaryKind::Reset
            && self.generation < u64::MAX
            && self.generation == previous.generation
            && self.kind == previous.kind
            && previous.offset.checked_add(1) == Some(self.offset)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct ReplayFreshness {
    pub(crate) latest: Option<String>,
    pub(crate) unchanged_since_ms: Option<i64>,
    pub(crate) stale_after_days: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerEvaluation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) custom_trust: Option<Box<crate::chat::handoff::HandoffTrust>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error_code: Option<TriggerErrorCode>,
    pub at_ms: i64,
    pub scheduled_for_ms: i64,
    pub outcome: TriggerOutcome,
    pub reading: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of: Option<String>,
    #[cfg_attr(test, ts(type = "unknown"))]
    pub evidence: serde_json::Value,
    pub version: u32,
    pub sha256: String,
    pub reads: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error: Option<String>,
    #[serde(default)]
    pub coalesced: bool,
    #[cfg_attr(test, ts(type = "unknown[]"))]
    pub ledger: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub card_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub retry_after_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) replay_boundary: Option<ReplayBoundary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) replay_freshness: Option<ReplayFreshness>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerDayCount {
    pub day: String,
    pub evaluations: u32,
    pub reads: u32,
    pub met: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TriggerCounters {
    pub today: TriggerDayCount,
    pub recent: Vec<TriggerDayCount>,
    pub agent_runs_today: u32,
    pub error_streak: u32,
    pub no_data_streak: u32,
    pub backoff_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of_since_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of_value: Option<String>,
    #[serde(default)]
    pub reads_blocked: bool,
}

impl Default for TriggerCounters {
    fn default() -> Self {
        Self {
            today: TriggerDayCount {
                day: String::new(),
                evaluations: 0,
                reads: 0,
                met: 0,
            },
            recent: Vec::new(),
            agent_runs_today: 0,
            error_streak: 0,
            no_data_streak: 0,
            backoff_ms: 0,
            as_of_since_ms: None,
            as_of_value: None,
            reads_blocked: false,
        }
    }
}

/// The check on a custom task. Code lives in `scripts`; this is the pin,
/// the approval, and the last evaluations.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TaskTrigger {
    #[serde(default)]
    pub fire_once: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub expires_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub arg_schema:
        Option<std::collections::BTreeMap<String, crate::store::scripts::ScriptArgDisplay>>,
    pub script: TriggerScriptRef,
    pub summary: String,
    /// One line the card shows for "When it is met". Missing on a trigger saved
    /// before this field; the view then uses the preset's locale line, or one
    /// generic line when the task has no preset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub when_met_summary: Option<String>,
    pub tools: Vec<TriggerToolGrant>,
    #[cfg_attr(test, ts(type = "Record<string, unknown>"))]
    pub args: serde_json::Map<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub active_hours: Option<TriggerActiveHours>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub approved: Option<TriggerApproval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub pending: Option<TriggerPending>,
    pub state: TriggerPhase,
    /// The script's `loupist.state`, kept between evaluations. Not the phase.
    #[cfg_attr(test, ts(type = "Record<string, unknown>"))]
    pub script_state: serde_json::Value,
    // The next position is persisted even if all evaluations at this boundary
    // are pruned, or if another reset occurs before the next evaluation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) replay_boundary: Option<ReplayBoundary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub last: Option<TriggerEvaluation>,
    #[serde(default)]
    pub evaluations: Vec<TriggerEvaluation>,
    #[serde(default)]
    pub counters: TriggerCounters,
    /// Versions the user has turned on, so Go back can re-pin only those.
    #[serde(default)]
    pub approved_versions: Vec<TriggerApproval>,
    #[serde(default = "default_stale_after")]
    pub stale_after_days: u32,
    #[serde(default)]
    pub reads_per_check: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub proposal_test: Option<TriggerDryRun>,
}

fn default_stale_after() -> u32 {
    TRIGGER_STALE_AFTER_DAYS
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RunTrigger {
    pub version: u32,
    pub reading: String,
    pub as_of: String,
}

/// A saved action snapshot, displayed even if the rest of the Chat stops.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TaskReceipt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub program: Option<LearningProgram>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub budget: Option<LearningBudget>,
    #[serde(flatten)]
    pub watch: TaskWatch,
    pub task_id: String,
    pub title: String,
    pub revision: u64,
    pub action: ScheduleAction,
    pub status: TaskStatus,
    pub schedule: Schedule,
    pub target: TaskTarget,
    pub next_run_at_ms: Option<i64>,
    pub use_memory: bool,
    pub update_memory: bool,
    /// Created from a conversation and waiting for the user's one-tap OK in its card.
    #[serde(default)]
    pub awaiting_confirmation: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub trigger: Option<TaskTrigger>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ScheduleAction {
    Created,
    Updated,
    Paused,
    Resumed,
    Deleted,
    Started,
    Stopped,
    Viewed,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(untagged)]
// A task receipt carries the optional check, which is larger than a question.
#[allow(clippy::large_enum_variant)]
pub enum ScheduleReceipt {
    Task(TaskReceipt),
    Question(QuestionReceipt),
}

pub(crate) const MAX_LEARNING_REQUEST_BYTES: usize = 8 * 1024;
pub(crate) const LEARNING_HANDOFF_PREFIX: &str = "bot-learning-";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum QuestionKind {
    Learning,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LearningQuestion {
    pub kind: QuestionKind,
    pub request: String,
    pub subjects: Vec<TaskSubject>,
    pub source_chat_id: String,
    pub source_message_id: String,
    pub handoff_id: String,
}

impl LearningQuestion {
    pub(crate) fn validate(&self) -> StoreResult<()> {
        identifier(&self.source_chat_id)?;
        identifier(&self.source_message_id)?;
        identifier(&self.handoff_id)?;
        if !self.handoff_id.starts_with(LEARNING_HANDOFF_PREFIX)
            || self.request.trim().is_empty()
            || self.request.len() > MAX_LEARNING_REQUEST_BYTES
            || self.request.contains('\0')
        {
            return Err(invalid("learning question is invalid"));
        }
        TaskWatch {
            subjects: Some(self.subjects.clone()),
            ..TaskWatch::default()
        }
        .validate()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum HandoffOutcome {
    Unknown,
    Pending,
    Proposed,
    Active,
    Paused,
    Completed,
    Declined,
    Deleted,
    Expired,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HandoffResolution {
    pub handoff_id: String,
    pub outcome: HandoffOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub task_id: Option<String>,
    pub post_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub expires_at_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct QuestionReceipt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub question_kind: Option<QuestionKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub resolution: Option<HandoffResolution>,
    pub task_id: String,
    pub title: String,
    pub question: String,
}

impl ScheduleReceipt {
    pub fn id(&self) -> &str {
        match self {
            Self::Task(task) => &task.task_id,
            Self::Question(item) => &item.task_id,
        }
    }
    pub fn validate(&self) -> StoreResult<()> {
        match self {
            Self::Task(task) => task.validate(),
            Self::Question(item) => {
                identifier(&item.task_id)?;
                bounded_text(&item.title, 200, false)?;
                bounded_text(&item.question, 1000, false)
            }
        }
    }
    pub fn from_task(task: &Task, action: ScheduleAction) -> Self {
        Self::Task(TaskReceipt {
            program: task.program.clone(),
            budget: task.budget,
            watch: task.watch.clone(),
            task_id: task.id.clone(),
            title: task.title.clone(),
            revision: task.revision,
            action,
            status: task.status,
            schedule: task.schedule.clone(),
            target: task.target.clone(),
            next_run_at_ms: task.next_run_at_ms,
            use_memory: task.use_memory,
            update_memory: task.update_memory,
            awaiting_confirmation: task.awaiting_confirmation,
            // The Bot card loads the current check by task ID.
            trigger: None,
        })
    }
}
impl TaskReceipt {
    pub fn validate(&self) -> StoreResult<()> {
        self.watch.validate()?;
        if let Some(program) = &self.program {
            program.validate(&self.watch)?;
        }
        identifier(&self.task_id)?;
        bounded_text(&self.title, 200, false)?;
        super::schedule::validate_schedule(&self.schedule)?;
        if let TaskTarget::ExistingChat { thread_id } = &self.target {
            identifier(thread_id)?;
        }
        if let Some(trigger) = &self.trigger {
            trigger.validate()?;
        }
        if self.revision == 0 || self.next_run_at_ms.is_some_and(|at| at < 0) {
            return Err(invalid("invalid scheduled action receipt"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Schedule {
    Once {
        at_ms: i64,
    },
    Interval {
        every_minutes: u32,
    },
    Daily {
        hour: u8,
        minute: u8,
        timezone: String,
    },
    Weekly {
        days: Vec<u8>,
        hour: u8,
        minute: u8,
        timezone: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TaskTarget {
    NewChat,
    /// Host creates and binds a Chat owned by this task on its first run.
    #[serde(rename = "dedicated_chat")]
    Dedicated,
    ExistingChat {
        thread_id: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Active,
    Paused,
    Completed,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Completed => "completed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Running,
    Succeeded,
    Failed,
    Interrupted,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
}

/// A kind another Loupist version wrote and this one does not know reads as
/// `Unknown` with its stored name, so every rewrite of its task or run (a
/// finish, a pause after a failure, a deleted target Chat) writes the name back
/// unchanged. Such a task is listed but never run, and its definition and
/// status are not changed here (`TaskKind::is_known`); it can still be deleted.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    test,
    derive(ts_rs::TS),
    ts(type = "\"custom\" | \"briefing\" | \"learning\" | string")
)]
pub enum TaskKind {
    Custom,
    Briefing,
    Learning,
    Unknown(String),
}

impl TaskKind {
    /// The kinds this build runs, by their stored names.
    pub const KNOWN: [Self; 3] = [Self::Custom, Self::Briefing, Self::Learning];

    pub fn as_str(&self) -> &str {
        match self {
            Self::Custom => "custom",
            Self::Briefing => "briefing",
            Self::Learning => "learning",
            Self::Unknown(name) => name,
        }
    }

    pub fn is_known(&self) -> bool {
        !matches!(self, Self::Unknown(_))
    }
}

impl Serialize for TaskKind {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for TaskKind {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let name = String::deserialize(deserializer)?;
        Ok(Self::KNOWN
            .into_iter()
            .find(|kind| kind.as_str() == name)
            .unwrap_or(Self::Unknown(name)))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SkippedTool {
    pub name: String,
    pub reason: String,
}

pub(crate) const SAVED_KEY_PERMISSION_SKIP: &str = "keychain_permission_required";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaskDraft {
    pub title: String,
    pub prompt: String,
    pub schedule: Schedule,
    pub target: TaskTarget,
    pub model_profile_id: String,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
    pub use_memory: bool,
    pub update_memory: bool,
    pub status: TaskStatus,
}

impl TaskDraft {
    pub fn validate(&self) -> StoreResult<()> {
        if self.status == TaskStatus::Completed {
            return Err(invalid("new or edited task must be active or paused"));
        }
        self.validate_definition()
    }

    fn validate_definition(&self) -> StoreResult<()> {
        bounded_text(&self.title, 200, false)?;
        if self.prompt.trim().is_empty()
            || self.prompt.len() > MAX_PROMPT_BYTES
            || self.prompt.contains('\0')
        {
            return Err(invalid("scheduled prompt is empty or exceeds its limit"));
        }
        super::schedule::validate_schedule(&self.schedule)?;
        if let TaskTarget::ExistingChat { thread_id } = &self.target {
            identifier(thread_id)?;
        }
        // An empty model means Auto: Rust resolves it at each run (W17.5).
        let auto = crate::providers::auto::uses_default(&self.model_profile_id);
        if !auto && !crate::providers::catalog::valid_model_profile_id(&self.model_profile_id) {
            return Err(invalid("scheduled model profile is invalid"));
        }
        bounded_text(&self.thinking_level, 64, auto)?;
        if self.run_options.len() > 16 {
            return Err(invalid("too many scheduled model options"));
        }
        for (key, value) in &self.run_options {
            bounded_text(key, 64, false)?;
            bounded_text(value, 256, false)?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Task {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub program: Option<LearningProgram>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub budget: Option<LearningBudget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub hold: Option<super::allowance::Hold>,
    #[serde(flatten)]
    pub watch: TaskWatch,
    pub kind: TaskKind,
    pub id: String,
    pub loupist_id: String,
    pub revision: u64,
    pub title: String,
    pub prompt: String,
    pub schedule: Schedule,
    pub target: TaskTarget,
    #[serde(default)]
    pub session_thread_id: Option<String>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub model_selection: Option<crate::providers::selection::ResolvedModelSelection>,
    pub model_profile_id: String,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
    pub use_memory: bool,
    pub update_memory: bool,
    pub status: TaskStatus,
    pub next_run_at_ms: Option<i64>,
    pub last_run_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_error: Option<String>,
    /// A task the agent created from a conversation stays paused until the user confirms it
    /// in the Chat card; any later status decision clears this.
    #[serde(default)]
    pub awaiting_confirmation: bool,
    /// Persisted host approval, including after a later pause.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) run_approved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub declined_in_visit: Option<i64>,
    /// Commit time of a decline; visit IDs are opaque window identities.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub declined_at_ms: Option<i64>,
    /// The reply that proposed it; that reply cannot turn it on in the user's place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub proposed_in_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub trigger: Option<TaskTrigger>,
    /// Set on a briefing. Absent means morning, including tasks saved before editions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub edition: Option<BriefingEdition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub(crate) replaces: Option<ProposalTarget>,
    /// Lets the most recent approved edit card continue to open this task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub confirmed_proposal_id: Option<String>,
    /// Revision displayed on the proposal when it was turned on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub confirmed_proposal_revision: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct ProposalTarget {
    pub id: String,
    pub revision: u64,
}

#[derive(Clone, Default)]
pub(crate) struct TaskDefinition {
    pub handoff: Option<super::questions::PendingHandoff>,
    pub program: Option<LearningProgram>,
    pub watch: TaskWatch,
    pub proposed_in_message_id: Option<String>,
    pub trigger: Option<TaskTrigger>,
    pub edition: Option<BriefingEdition>,
    pub replaces: Option<ProposalTarget>,
}

impl Task {
    /// The dedicated asset-page preset is stamped by the host and runs on weekdays.
    pub(crate) fn track_daily_asset(&self) -> Option<&str> {
        match self.watch.subjects.as_deref() {
            Some([TaskSubject::Asset { asset }])
                if self.kind == TaskKind::Learning
                    && self.watch.preset == Some(WatchPreset::AssetDaily) =>
            {
                Some(asset)
            }
            _ => None,
        }
    }

    pub(crate) fn is_unreadable_list_item(&self) -> bool {
        // A valid saved task always has a non-empty prompt. The reserved
        // diagnostic alone could also occur in a worker's failure message.
        self.prompt.is_empty() && self.last_error.as_deref() == Some(super::UNREADABLE_TASK)
    }

    pub(crate) fn edition(&self) -> BriefingEdition {
        self.edition.unwrap_or_default()
    }

    pub(crate) fn is_trigger_task(&self) -> bool {
        self.trigger.is_some() || self.watch.preset.is_some_and(WatchPreset::runs_on_check)
    }

    pub(crate) fn delivery(&self) -> TaskDelivery {
        self.watch.delivery.unwrap_or_default()
    }

    pub(crate) fn resolve_selection(
        &mut self,
        catalog: Option<&crate::providers::selection::SelectionCatalog>,
        preferred_level: Option<&str>,
    ) {
        let level = if self.thinking_level.is_empty() {
            preferred_level.unwrap_or_default()
        } else {
            &self.thinking_level
        };
        self.model_selection = Some(match catalog {
            Some(catalog) => catalog.selection(&self.model_profile_id, level, &self.run_options),
            None => crate::providers::selection::ResolvedModelSelection::catalog_unavailable(
                &self.model_profile_id,
            ),
        });
    }

    pub fn draft(&self) -> TaskDraft {
        TaskDraft {
            title: self.title.clone(),
            prompt: self.prompt.clone(),
            schedule: self.schedule.clone(),
            target: self.target.clone(),
            model_profile_id: self.model_profile_id.clone(),
            thinking_level: self.thinking_level.clone(),
            run_options: self.run_options.clone(),
            use_memory: self.use_memory,
            update_memory: self.update_memory,
            status: self.status,
        }
    }

    pub fn validate(&self) -> StoreResult<()> {
        self.watch.validate()?;
        identifier(&self.id)?;
        identifier(&self.loupist_id)?;
        valid_kind(&self.kind)?;
        if let Some(id) = &self.session_thread_id {
            identifier(id)?;
            if self.target != TaskTarget::Dedicated {
                return Err(invalid("only a dedicated task may retain its session"));
            }
        }
        if let Some(target) = &self.replaces {
            identifier(&target.id)?;
            if !self.awaiting_confirmation
                || self.status != TaskStatus::Paused
                || self.id == target.id
            {
                return Err(invalid("a replacement must be awaiting confirmation"));
            }
        }
        self.draft().validate_definition()?;
        if self.kind == TaskKind::Learning {
            let program = self
                .program
                .as_ref()
                .ok_or_else(|| invalid("learning tasks require a program"))?;
            if self.target != TaskTarget::NewChat || !self.use_memory || !self.update_memory {
                return Err(invalid(
                    "learning programs require a fresh Memory-enabled Chat",
                ));
            }
            if self.prompt.len() > MAX_LEARNING_BRIEF_BYTES {
                return Err(invalid("learning briefs may be at most 8 KiB"));
            }
            program.validate(&self.watch)?;
        } else if self.kind.is_known() && self.program.is_some() {
            return Err(invalid("only learning tasks carry a learning program"));
        }
        if let Some(trigger) = &self.trigger {
            trigger.validate()?;
            if let Some(subjects) = trigger
                .approved
                .as_ref()
                .and_then(|approval| approval.configuration.as_ref())
                .and_then(|plan| plan.price_subjects.as_deref())
            {
                if self.watch.preset != Some(WatchPreset::PriceMove)
                    || self.watch.subjects.as_deref().unwrap_or_default() != subjects
                {
                    return Err(invalid("a price check uses its reviewed subjects"));
                }
            }
            if let Schedule::Interval { every_minutes } = self.schedule {
                if every_minutes < MIN_TRIGGER_INTERVAL_MINUTES {
                    return Err(invalid("a check repeats at least every 5 minutes"));
                }
            }
            if matches!(self.schedule, Schedule::Once { .. }) {
                return Err(invalid("a check repeats on an interval, daily or weekly"));
            }
        }
        if self.revision == 0
            || self.revision > i64::MAX as u64
            || self.created_at_ms < 0
            || self.updated_at_ms < self.created_at_ms
            || self.next_run_at_ms.is_some_and(|at| at < 0)
            || self.last_run_at_ms.is_some_and(|at| at < 0)
            || (self.status == TaskStatus::Active) != self.next_run_at_ms.is_some()
            || (self.status == TaskStatus::Completed
                && !matches!(self.schedule, Schedule::Once { .. })
                && !self.trigger.as_ref().is_some_and(|t| {
                    t.fire_once
                        && t.last
                            .as_ref()
                            .is_some_and(|e| e.outcome == TriggerOutcome::Met)
                        || t.expires_at_ms
                            .is_some_and(|expiry| expiry <= self.updated_at_ms)
                }))
        {
            return Err(invalid("stored scheduled task state is invalid"));
        }
        if let Some(error) = &self.last_error {
            bounded_error(error)?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct FailureStreak {
    pub id: String,
    pub count: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Run {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub usage: Option<RunUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub budget: Option<RunBudget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub failure_streak: Option<FailureStreak>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub first_run: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub memory_save_skip: Option<MemorySaveSkipReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub discarded_memory_items: Option<Vec<crate::domain::DiscardedMemoryItem>>,
    pub briefing_context: Option<crate::briefings::BriefingContext>,
    pub kind: TaskKind,
    pub read_at_ms: Option<i64>,
    pub summary: String,
    #[serde(default)]
    pub quiet: bool,
    pub message_id: Option<String>,
    pub skipped_tools: Vec<SkippedTool>,
    pub id: String,
    pub task_id: String,
    pub loupist_id: String,
    pub task_revision: u64,
    pub task_title: String,
    pub thread_id: Option<String>,
    pub run_id: String,
    pub scheduled_for_ms: i64,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub status: RunStatus,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub trigger: Option<RunTrigger>,
    /// Sections this run's message restored and kept, when that undo is already stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub undo: Option<crate::knowledge::MessageUndo>,
    /// The provider the run was admitted for, so a plan-limit or
    /// out-of-credit failure holds it even when the run's ledger row was
    /// lost. Host-only; a row saved without it holds nothing by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub provider: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RunUsage {
    pub requests: Option<u64>,
    pub input_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub world_requests: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub cost_estimate: Option<crate::domain::ChatCostEstimate>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RunBudget {
    pub requests: u32,
    #[serde(default)]
    pub soft: u32,
    #[serde(default)]
    pub hard: u32,
    pub left_at_start: u32,
    pub outcome: BudgetOutcome,
}

impl RunBudget {
    pub(crate) fn freeze(levels: LearningBudget, remaining: u32, requests: u32) -> Self {
        let hard = levels.hard.min(
            requests
                .saturating_sub(crate::runs::budget::GRACE_ROUNDS)
                .max(2),
        );
        Self {
            requests,
            soft: levels.soft.min(hard.saturating_sub(1)),
            hard,
            left_at_start: remaining,
            outcome: BudgetOutcome::None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BudgetOutcome {
    #[default]
    None,
    Soft,
    Refused,
    Cancelled,
}

/// What a custom run is given about its task's earlier runs (`previous_run`):
/// how the last finished one ended, and the last one whose answer reached the
/// user when that is a different run. Host facts from the run records; the
/// earlier answers stay in their own Chats.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PreviousRun {
    pub finished_at: String,
    pub status: RunStatus,
    pub quiet: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_save_skip: Option<MemorySaveSkipReason>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_delivered: Option<DeliveredRun>,
    /// Not sent: a summary here came from an answer that read third-party
    /// text, so it is delimited and the run starts with that tier raised.
    #[serde(skip)]
    pub untrusted: bool,
}

/// The last run whose answer was delivered to the user.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DeliveredRun {
    pub finished_at: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_save_skip: Option<MemorySaveSkipReason>,
}

/// The longest summary a run passes on, as the Bot preview keeps it.
pub const PREVIOUS_RUN_SUMMARY_CHARS: usize = 280;

impl PreviousRun {
    /// From the task's finished runs under its current prompt, newest first;
    /// none for a first run. `tainted` says whether a run's answer read
    /// third-party text, as its Chat recorded it.
    pub fn from_runs(runs: &[Run], tainted: impl Fn(&Run) -> bool) -> Option<Self> {
        let previous = runs.first()?;
        let previous_finished = finished_at(previous)?;
        // An answer reached the user when the run succeeded and did not stay quiet.
        let delivered = |run: &&Run| run.status == RunStatus::Succeeded && !run.quiet;
        let id = crate::custom_connections::taint::fresh_id();
        let mut untrusted = false;
        let mut summary = |run: &Run| {
            let text: String = run
                .summary
                .chars()
                .take(PREVIOUS_RUN_SUMMARY_CHARS)
                .collect();
            if text.is_empty() || !tainted(run) {
                return text;
            }
            untrusted = true;
            // Labelled as `chat_history` labels a tainted reply it returns.
            let source = match &run.message_id {
                Some(message) => format!("earlier reply {message}"),
                None => "earlier reply".into(),
            };
            crate::custom_connections::taint::delimited(&text, &source, &id)
        };
        let last_delivered = if delivered(&previous) {
            None
        } else {
            runs[1..].iter().find(delivered).and_then(|run| {
                Some(DeliveredRun {
                    finished_at: finished_at(run)?,
                    summary: summary(run),
                    memory_save_skip: run.memory_save_skip,
                })
            })
        };
        let summary = summary(previous);
        Some(Self {
            finished_at: previous_finished,
            status: previous.status,
            // Quiet is a successful check that posted nothing, as the inbox reads it.
            quiet: previous.quiet && previous.status == RunStatus::Succeeded,
            memory_save_skip: previous.memory_save_skip,
            summary,
            last_delivered,
            untrusted,
        })
    }
}

/// When a run finished, at the user's offset then, as `live_time.current_local`
/// gives the present: RFC 3339 with the numeric offset, which still names the
/// instant.
fn finished_at(run: &Run) -> Option<String> {
    if run.status == RunStatus::Running {
        return None;
    }
    let finished = crate::local_time::at_ms(run.finished_at_ms?)?;
    Some(finished.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
}

/// Read-only list projection; the latest occurrence is not stored in Task JSON.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TaskListItem {
    /// Distinguishes an undecodable occurrence from a task with no runs when
    /// constructing the revisioned attention snapshot.
    #[serde(skip)]
    #[cfg_attr(test, ts(skip))]
    pub(crate) unreadable_latest_run: bool,
    #[serde(flatten)]
    pub task: Task,
    pub latest_run: Option<Run>,
}

impl Run {
    pub fn validate(&self) -> StoreResult<()> {
        crate::domain::validate_discarded_memory_items(
            self.discarded_memory_items.as_deref(),
            self.memory_save_skip.is_some(),
        )
        .map_err(|error| invalid(&error.to_string()))?;
        for id in [&self.id, &self.task_id, &self.loupist_id, &self.run_id] {
            identifier(id)?;
        }
        valid_kind(&self.kind)?;
        if let Some(thread_id) = &self.thread_id {
            identifier(thread_id)?;
        }
        bounded_text(&self.task_title, 200, false)?;
        if let Some(id) = &self.message_id {
            identifier(id)?;
        }
        if self.summary.chars().count() > 280
            || self.summary.contains('\0')
            || self.read_at_ms.is_some_and(|at| at < 0)
            || (self.status == RunStatus::Running && self.read_at_ms.is_some())
            || self.skipped_tools.len() > 100
        {
            return Err(invalid("stored inbox fields exceed their limits"));
        }
        for skipped in &self.skipped_tools {
            if skipped.name.chars().count() > 128 || skipped.reason.chars().count() > 256 {
                return Err(invalid("stored skipped tool exceeds its limit"));
            }
        }
        if self.task_revision == 0
            || self.task_revision > i64::MAX as u64
            || self.scheduled_for_ms < 0
            || self.started_at_ms < 0
            || self
                .finished_at_ms
                .is_some_and(|at| at < self.started_at_ms)
            || (self.status == RunStatus::Running) == self.finished_at_ms.is_some()
            || (self.status == RunStatus::Running && self.thread_id.is_none())
        {
            return Err(invalid("stored scheduled run state is invalid"));
        }
        if let Some(error) = &self.error {
            bounded_error(error)?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct Claim {
    pub task: Task,
    pub run: Run,
    /// The sessions of runs this claim pushed out of the history.
    pub released: Vec<String>,
}

/// An unknown kind is still a short stored name, never free text.
fn valid_kind(kind: &TaskKind) -> StoreResult<()> {
    if let TaskKind::Unknown(name) = kind {
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        {
            return Err(invalid("scheduled task kind is invalid"));
        }
    }
    Ok(())
}

/// Saved references can outlive the connector. Check their syntax without
/// consulting the installed catalog or granting any authority.
fn validate_connection_reference(value: &str) -> StoreResult<()> {
    if value.is_empty()
        || value.len() > 256
        || value.starts_with('.')
        || value.ends_with('.')
        || value.contains("..")
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(StoreError::InvalidField {
            field: "scope.connections",
            repair: "Use connection IDs of 1–256 ASCII letters, digits, underscores, hyphens, or single interior dots.",
        });
    }
    Ok(())
}

pub(crate) fn identifier(value: &str) -> StoreResult<()> {
    if value.is_empty()
        || value.len() > 256
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(invalid("scheduled record identifier is invalid"));
    }
    Ok(())
}

pub(crate) fn bounded_error(value: &str) -> StoreResult<()> {
    if value.len() > 2000 || value.contains('\0') {
        return Err(invalid("scheduled error exceeds its limit"));
    }
    Ok(())
}

fn bounded_text(value: &str, maximum: usize, empty: bool) -> StoreResult<()> {
    if value.len() > maximum
        || (!empty && value.trim().is_empty())
        || value.chars().any(char::is_control)
    {
        return Err(invalid("scheduled text is empty or exceeds its limit"));
    }
    Ok(())
}

pub(crate) fn invalid(message: &str) -> StoreError {
    StoreError::Invalid(message.into())
}
