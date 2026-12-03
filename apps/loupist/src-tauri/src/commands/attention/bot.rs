//! The owner-scoped records shared by Needs attention and the Bot tools.
use serde::{Deserialize, Serialize};

use super::{watch_health, AttentionItem, AttentionKind};
use crate::{
    app::{AppState, CommandError},
    domain::HomeAskOption,
    scheduled_tasks::types::{
        NotifyPolicy, QuestionKind, ReportPolicy, Schedule, Task, TaskKind, TaskStatus,
        TriggerPhase, WatchPreset,
    },
    store::{StoreError, StoreResult},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BotAttentionKind {
    Proposal,
    TriggerProposal,
    TriggerUpdate,
    HandoffQuestion,
    Offer,
    Ask,
    TaskPaused,
    TriggerFailing,
    WatchQuiet,
    WatchLoud,
}

impl BotAttentionKind {
    pub(super) fn sidebar(self) -> AttentionKind {
        use BotAttentionKind::*;
        match self {
            Proposal | TriggerProposal => AttentionKind::Proposal,
            TriggerUpdate => AttentionKind::TriggerUpdate,
            HandoffQuestion => AttentionKind::HandoffQuestion,
            Offer => AttentionKind::Offer,
            Ask => AttentionKind::Ask,
            TaskPaused => AttentionKind::TaskPaused,
            TriggerFailing => AttentionKind::TriggerFailing,
            WatchQuiet => AttentionKind::WatchQuiet,
            WatchLoud => AttentionKind::WatchLoud,
        }
    }

    pub(super) fn from_sidebar(kind: AttentionKind) -> Option<Self> {
        Some(match kind {
            AttentionKind::Proposal => Self::Proposal,
            AttentionKind::TriggerUpdate => Self::TriggerUpdate,
            AttentionKind::HandoffQuestion => Self::HandoffQuestion,
            AttentionKind::Offer => Self::Offer,
            AttentionKind::Ask => Self::Ask,
            AttentionKind::WatchQuiet => Self::WatchQuiet,
            AttentionKind::WatchLoud => Self::WatchLoud,
            _ => return None,
        })
    }

    pub(crate) fn dismissible(self) -> bool {
        !matches!(self, Self::TaskPaused | Self::TriggerFailing)
    }
}

#[derive(Serialize)]
pub(crate) struct BotAttentionItem {
    pub item_id: String,
    pub kind: BotAttentionKind,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_kind: Option<TaskKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    schedule: Option<Schedule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replaces_task_id: Option<String>,
    proposed_in_this_turn: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    trigger: Option<BotAttentionTrigger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    handoff: Option<BotAttentionHandoff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offer: Option<BotAttentionOffer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ask: Option<BotAttentionAsk>,
    updated_at_ms: i64,
}

#[derive(Serialize)]
struct BotAttentionTrigger {
    version: u32,
    sha256: String,
    dry_run_ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    approved_version: Option<u32>,
}

#[derive(Serialize)]
struct BotAttentionHandoff {
    #[serde(skip_serializing_if = "Option::is_none")]
    question_kind: Option<QuestionKind>,
    expires_at_ms: i64,
}

#[derive(Serialize)]
struct BotAttentionOffer {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    dismissal_pending: bool,
    preset: WatchPreset,
    asset_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    results_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_at_ms: Option<i64>,
    expires_at_ms: i64,
}

#[derive(Serialize)]
struct BotAttentionAsk {
    options: Vec<HomeAskOption>,
    recommended: u8,
    expires_at_ms: i64,
}

impl BotAttentionItem {
    fn new(item_id: String, kind: BotAttentionKind, title: String, updated_at_ms: i64) -> Self {
        Self {
            item_id,
            kind,
            title,
            updated_at_ms,
            expected_revision: None,
            task_kind: None,
            schedule: None,
            replaces_task_id: None,
            proposed_in_this_turn: false,
            trigger: None,
            handoff: None,
            offer: None,
            ask: None,
        }
    }

    pub(super) fn from_task(task: &Task, kind: BotAttentionKind, reply_id: Option<&str>) -> Self {
        let mut item = Self::new(
            task.id.clone(),
            kind,
            task.title.clone(),
            task.updated_at_ms,
        );
        item.expected_revision = Some(task.revision);
        item.task_kind = Some(task.kind.clone());
        item.schedule = Some(task.schedule.clone());
        item.replaces_task_id = task.replaces.as_ref().map(|target| target.id.clone());
        item.proposed_in_this_turn = reply_id.is_some_and(|id| origin(task, kind) == Some(id));
        item.trigger = task.trigger.as_ref().map(|trigger| {
            use crate::scheduled_tasks::trigger::tested;
            let (version, sha256, dry_run_ready) = trigger.pending.as_ref().map_or(
                (
                    trigger.script.version,
                    &trigger.script.sha256,
                    trigger.proposal_test.as_ref().is_some_and(tested),
                ),
                |pending| {
                    (
                        pending.version,
                        &pending.sha256,
                        pending.test.as_ref().is_some_and(tested),
                    )
                },
            );
            BotAttentionTrigger {
                version,
                sha256: sha256.clone(),
                dry_run_ready,
                approved_version: trigger.approved.as_ref().map(|approved| approved.version),
            }
        });
        item
    }
}

pub(crate) fn origin(task: &Task, kind: BotAttentionKind) -> Option<&str> {
    if kind == BotAttentionKind::TriggerUpdate {
        task.trigger
            .as_ref()?
            .pending
            .as_ref()?
            .proposed_in_message_id
            .as_deref()
    } else {
        task.proposed_in_message_id.as_deref()
    }
}

pub(crate) fn task_kind(task: &Task, now: i64) -> Option<BotAttentionKind> {
    if task.awaiting_confirmation {
        if task.declined_in_visit.is_some()
            || matches!(task.schedule, Schedule::Once { at_ms } if at_ms <= now)
        {
            return None;
        }
        return Some(match task.trigger.as_ref() {
            Some(trigger) if trigger.state == TriggerPhase::Proposed => {
                BotAttentionKind::TriggerProposal
            }
            _ => BotAttentionKind::Proposal,
        });
    }
    match task.trigger.as_ref() {
        Some(trigger) if trigger.state == TriggerPhase::Failing => {
            Some(BotAttentionKind::TriggerFailing)
        }
        Some(trigger)
            if trigger.state == TriggerPhase::UpdateProposed && trigger.pending.is_some() =>
        {
            Some(BotAttentionKind::TriggerUpdate)
        }
        _ if task.status == TaskStatus::Paused && task.last_error.is_some() => {
            Some(BotAttentionKind::TaskPaused)
        }
        _ => None,
    }
}

pub(super) fn watch_kind(
    state: &AppState,
    task: &Task,
    now: i64,
) -> StoreResult<Option<(BotAttentionKind, Option<i64>)>> {
    if task.kind != TaskKind::Custom
        || task.status != TaskStatus::Active
        || task.awaiting_confirmation
    {
        return Ok(None);
    }
    let notify = crate::briefings::desktop::attention_notify_policy(state, task)
        .map_err(|_| StoreError::Invalid("Unreadable notification settings".into()))?;
    if task.watch.report != Some(ReportPolicy::WhenMet) && notify != NotifyPolicy::Now {
        return Ok(None);
    }
    let runs = match state
        .store
        .scheduled_task_history(&task.loupist_id, &task.id)
    {
        Ok(runs) => runs.into_iter().collect::<StoreResult<Vec<_>>>()?,
        Err(StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows)) => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(watch_health(task.watch.report, notify, &runs, now))
}

/// The same predicates also fence mutations. The mutation uses the revision
/// from this exact snapshot, so an edit after classification loses the CAS.
pub(crate) fn task_matches(
    state: &AppState,
    task: &Task,
    kind: BotAttentionKind,
    now: i64,
) -> StoreResult<bool> {
    match kind {
        BotAttentionKind::WatchQuiet | BotAttentionKind::WatchLoud => {
            Ok(watch_kind(state, task, now)?.is_some_and(|(k, _)| k == kind))
        }
        _ => Ok(task_kind(task, now) == Some(kind)),
    }
}

/// The model sees the subset it can help with, in the same revision as the UI.
/// Never reduce an unavailable owner to an empty actionable list.
pub(crate) fn collect_bot_actionable(
    state: &AppState,
    owner: &str,
    reply_id: Option<&str>,
) -> Result<Vec<BotAttentionItem>, CommandError> {
    let snapshot = super::projection::snapshot(state)?;
    snapshot.require_owner(owner)?;
    let tasks = snapshot
        .tasks
        .iter()
        .filter(|t| t.task.loupist_id == owner)
        .map(|t| (t.task.id.as_str(), &t.task))
        .collect::<std::collections::HashMap<_, _>>();
    Ok(snapshot
        .items
        .into_iter()
        .filter(|i| i.loupist_id == owner)
        .filter_map(|item| bot_item(item, &tasks, reply_id))
        .collect())
}

fn bot_item(
    item: AttentionItem,
    tasks: &std::collections::HashMap<&str, &Task>,
    reply_id: Option<&str>,
) -> Option<BotAttentionItem> {
    let id = item.record_id;
    let kind = match item.kind {
        AttentionKind::TaskPaused => BotAttentionKind::TaskPaused,
        AttentionKind::TriggerFailing => BotAttentionKind::TriggerFailing,
        _ => BotAttentionKind::from_sidebar(item.kind)?,
    };
    match kind {
        BotAttentionKind::Offer | BotAttentionKind::Ask | BotAttentionKind::HandoffQuestion => {
            let mut row = BotAttentionItem::new(id, kind, item.title, item.at_ms);
            row.offer = item.offer.map(|o| BotAttentionOffer {
                dismissal_pending: o.dismissal_pending,
                preset: o.preset,
                asset_id: o.asset_id,
                results_date: o.results_date,
                run_at_ms: o.run_at_ms,
                expires_at_ms: o.expires_at_ms,
            });
            row.ask = item.ask.map(|a| BotAttentionAsk {
                options: a.options,
                recommended: a.recommended,
                expires_at_ms: a.expires_at_ms,
            });
            if kind == BotAttentionKind::HandoffQuestion {
                row.handoff = Some(BotAttentionHandoff {
                    question_kind: item.question_kind,
                    expires_at_ms: item.expires_at_ms?,
                });
            }
            Some(row)
        }
        _ => {
            let task = tasks.get(id.as_str())?;
            let kind = if kind == BotAttentionKind::Proposal
                && task
                    .trigger
                    .as_ref()
                    .is_some_and(|t| t.state == TriggerPhase::Proposed)
            {
                BotAttentionKind::TriggerProposal
            } else {
                kind
            };
            Some(BotAttentionItem::from_task(task, kind, reply_id))
        }
    }
}

pub(crate) fn bot_pending_count(state: &AppState, owner: &str) -> Result<usize, CommandError> {
    Ok(collect_bot_actionable(state, owner, None)?.len())
}
