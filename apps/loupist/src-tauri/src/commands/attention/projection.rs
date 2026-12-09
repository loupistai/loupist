//! A single commit point for the registries, owner databases and workspace settings.
//! Re-read a sample crossed by an invalidation before giving it a revision.
use super::*;
use crate::{
    chat::{approvals::ApprovalState, cards, home, questions::QuestionState, waiting},
    scheduled_tasks::{
        questions,
        types::{HandoffResolution, TaskListItem},
    },
};
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
};

#[derive(Clone, Debug, PartialEq, Serialize, Default)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttentionSnapshot {
    pub epoch: String,
    pub revision: u64,
    pub items: Vec<AttentionItem>,
    pub unavailable_scopes: Vec<AttentionScope>,
    pub resolved: Vec<AttentionResolution>,
    pub tasks: Vec<TaskListItem>,
    pub handoffs: BTreeMap<String, Vec<HandoffResolution>>,
}

impl AttentionSnapshot {
    pub(super) fn require_owner(&self, owner: &str) -> Result<(), CommandError> {
        if self
            .unavailable_scopes
            .contains(&AttentionScope::Loupist(owner.into()))
        {
            return Err(CommandError::new(
                "loupist_storage_unavailable",
                "Could not read the waiting requests.",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttentionResolution {
    pub(crate) item: AttentionItem,
    pub(super) disposition: Disposition,
    at_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) enum Disposition {
    Answered,
    Declined,
    Expired,
    Settled,
    Replaced,
    DeclinedThisVisit,
    Unknown,
}

#[derive(Default)]
pub(crate) struct AttentionRuntime {
    committed: Mutex<AttentionSnapshot>,
    pub(super) visits: Mutex<super::visits::Visits>,
    pub(super) decisions: Mutex<()>,
    pub(super) generation: AtomicU64,
    pub(super) refreshing: AtomicBool,
    pub(super) deadline_changed: tokio::sync::Notify,
}

impl AttentionRuntime {
    pub(super) fn next_delay(&self) -> Duration {
        let snapshot = self.committed.lock().unwrap_or_else(|e| e.into_inner());
        let now = crate::commands::now_ms();
        let ms = snapshot
            .items
            .iter()
            .filter(|item| !snapshot.unavailable_scopes.contains(&item.scope))
            .filter_map(|i| i.expires_at_ms)
            .map(|at| at.saturating_sub(now))
            .min()
            .unwrap_or(60_000);
        let midnight =
            crate::local_time::end_of_local_day_ms(crate::local_time::today()).saturating_add(1);
        Duration::from_millis(ms.min(midnight.saturating_sub(now)).clamp(1, 60_000) as u64)
    }
}

pub(super) fn check_version(
    snapshot: &AttentionSnapshot,
    epoch: Option<&str>,
    revision: Option<u64>,
) -> Result<(), CommandError> {
    match (epoch, revision) {
        (None, None) => Ok(()),
        (Some(epoch), Some(rev)) if epoch == snapshot.epoch && rev == snapshot.revision => Ok(()),
        _ => Err(item_changed()),
    }
}

fn is_live(item: &AttentionItem) -> bool {
    matches!(
        item.kind,
        AttentionKind::Question | AttentionKind::InteractiveApproval
    )
}

fn same_item(a: &AttentionItem, b: &AttentionItem) -> bool {
    a.kind == b.kind
        && a.scope == b.scope
        && a.record_id == b.record_id
        && a.chat_id == b.chat_id
        && a.expected_revision == b.expected_revision
        && a.at_ms == b.at_ms
        && a.due_date == b.due_date
}

fn removed_disposition(next: &AttentionSnapshot, old: &AttentionItem, now: i64) -> Disposition {
    use crate::scheduled_tasks::types::HandoffOutcome;
    if old.kind == AttentionKind::HandoffQuestion {
        let outcome = next
            .handoffs
            .get(&old.loupist_id)
            .and_then(|rows| rows.iter().find(|r| r.handoff_id == old.record_id))
            .map(|r| &r.outcome);
        return match outcome {
            Some(HandoffOutcome::Declined) => Disposition::Declined,
            Some(HandoffOutcome::Expired) => Disposition::Expired,
            None | Some(HandoffOutcome::Unknown | HandoffOutcome::Pending) => Disposition::Unknown,
            _ => Disposition::Settled,
        };
    }
    if old.expires_at_ms.is_some_and(|at| now >= at) {
        return Disposition::Expired;
    }
    if is_live(old) {
        return Disposition::Unknown;
    }
    let task = next.tasks.iter().map(|r| &r.task).find(|t| {
        t.loupist_id == old.loupist_id
            && (t.id == old.record_id || t.confirmed_proposal_id.as_ref() == Some(&old.record_id))
    });
    if task.is_some_and(|t| t.declined_in_visit.is_some()) {
        Disposition::DeclinedThisVisit
    } else if task
        .is_some_and(|t| t.awaiting_confirmation && Some(t.revision) != old.expected_revision)
    {
        Disposition::Replaced
    } else {
        Disposition::Settled
    }
}

pub(crate) fn snapshot(state: &AppState) -> Result<AttentionSnapshot, CommandError> {
    let _decision = state
        .attention
        .decisions
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    sample_locked(state)
}

pub(super) fn sample_locked(state: &AppState) -> Result<AttentionSnapshot, CommandError> {
    let mut last = state
        .attention
        .committed
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    loop {
        let generation = state.attention.generation.load(Ordering::Acquire);
        let mut next = AttentionSnapshot {
            epoch: state.instance_id.to_string(),
            revision: last.revision,
            ..Default::default()
        };
        match crate::marketplace::reconcile_credential_presence(state)
            .and_then(|()| crate::marketplace::key_permission::entries_needing_permission(state))
        {
            Ok(entries) if !entries.is_empty() => {
                let mut item = AttentionItem::new(
                    AttentionKind::SavedKeyPermission,
                    None,
                    "saved-keys",
                    String::new(),
                    0,
                );
                item.count = Some(entries.len() as u64);
                next.items.push(item);
            }
            Ok(_) => {}
            Err(_) => next.unavailable_scopes.push(AttentionScope::Global),
        }
        let profiles = state
            .store
            .list_loupists()
            .map_err(super::super::map_store)?;
        for owner in &profiles {
            collect_live(state, owner, &mut next);
            let mut data = AttentionSnapshot::default();
            match state
                .ensure_loupist_available(&owner.id)
                .and_then(|_| collect_owner(state, owner, &mut data))
            {
                Ok(()) => {
                    next.items.extend(data.items);
                    next.resolved.extend(data.resolved);
                    next.tasks.extend(data.tasks);
                    next.handoffs.extend(data.handoffs);
                }
                Err(error) => {
                    eprintln!("Attention scope unavailable: {}", error.code);
                    next.unavailable_scopes
                        .push(AttentionScope::Loupist(owner.id.clone()));
                    next.tasks.extend(
                        last.tasks
                            .iter()
                            .filter(|t| t.task.loupist_id == owner.id)
                            .cloned(),
                    );
                    if let Some(handoffs) = last.handoffs.get(&owner.id) {
                        next.handoffs.insert(owner.id.clone(), handoffs.clone());
                    }
                }
            }
        }
        collect_stalled_accounts(state, &profiles, &mut next);
        next.items.extend(
            last.items
                .iter()
                .filter(|i| !is_live(i) && next.unavailable_scopes.contains(&i.scope))
                .cloned(),
        );
        next.resolved.extend(
            last.resolved
                .iter()
                .filter(|r| !is_live(&r.item) && next.unavailable_scopes.contains(&r.item.scope))
                .cloned(),
        );
        // A removed profile's private information must leave the process projection as well.
        let known = |i: &AttentionItem| {
            i.scope == AttentionScope::Global || profiles.iter().any(|p| p.id == i.loupist_id)
        };
        let now = crate::commands::now_ms();
        for old in &last.items {
            if known(old)
                && !next.items.iter().any(|i| same_item(i, old))
                && !next.resolved.iter().any(|r| same_item(&r.item, old))
            {
                let disposition = removed_disposition(&next, old, now);
                next.resolved.push(AttentionResolution {
                    item: old.clone(),
                    disposition,
                    at_ms: now,
                });
            }
        }
        for old in last.resolved.iter().rev().take(256) {
            if known(&old.item)
                && !next.items.iter().any(|i| same_item(i, &old.item))
                && !next.resolved.iter().any(|r| same_item(&r.item, &old.item))
            {
                next.resolved.push(old.clone());
            }
        }
        sort_items(&mut next.items);
        next.resolved.sort_by(|a, b| {
            a.at_ms
                .cmp(&b.at_ms)
                .then_with(|| a.item.loupist_id.cmp(&b.item.loupist_id))
                .then_with(|| a.item.record_id.cmp(&b.item.record_id))
        });
        if state.attention.generation.load(Ordering::Acquire) != generation {
            continue;
        }
        if next != *last {
            next.revision += 1;
            *last = next.clone();
            state.attention.deadline_changed.notify_one();
            crate::briefings::desktop::emit(crate::events::ATTENTION_CHANGED, next.clone());
        }
        return Ok(next);
    }
}

pub(super) fn observational(kind: AttentionKind) -> bool {
    matches!(
        kind,
        AttentionKind::TaskPaused
            | AttentionKind::TriggerFailing
            | AttentionKind::LineCrossed
            | AttentionKind::CheckDue
            | AttentionKind::UnreadResults
    )
}
const ACK_TABLE: &str = "CREATE TABLE IF NOT EXISTS attention_observations (
    owner TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, record TEXT NOT NULL, occurrence INTEGER NOT NULL, due TEXT NOT NULL, revision INTEGER,
    PRIMARY KEY(owner,kind,record)
) STRICT";
fn kind_name(kind: AttentionKind) -> String {
    serde_json::to_string(&kind).expect("unit enum")
}

pub(super) fn acknowledge(
    state: &AppState,
    snap: &AttentionSnapshot,
    request: &AttentionDismissRequest,
) -> Result<(), CommandError> {
    let item = snap
        .items
        .iter()
        .find(|i| {
            i.kind == request.kind
                && i.loupist_id == request.loupist_id
                && i.record_id == request.record_id
                && !snap.unavailable_scopes.contains(&i.scope)
                && request.occurrence_at_ms == Some(i.at_ms)
                && request
                    .expected_revision
                    .is_none_or(|r| i.expected_revision == Some(r))
                && i.due_date == request.due_date
        })
        .ok_or_else(item_changed)?;
    let db = state
        .store
        .lock_loupist(&item.loupist_id)
        .map_err(crate::commands::map_store)?;
    db.execute_batch(ACK_TABLE)
        .map_err(crate::commands::map_sqlite)?;
    db.execute(
        "INSERT INTO attention_observations (owner,kind,record,occurrence,due,revision)
         VALUES (?1,?2,?3,?4,?5,?6)
         ON CONFLICT(owner,kind,record) DO UPDATE SET occurrence=excluded.occurrence,
             due=excluded.due, revision=excluded.revision",
        rusqlite::params![
            item.loupist_id,
            kind_name(item.kind),
            item.record_id,
            item.at_ms,
            item.due_date.as_deref().unwrap_or_default(),
            item.expected_revision.map(|r| r as i64)
        ],
    )
    .map_err(crate::commands::map_sqlite)?;
    drop(db);
    crate::briefings::desktop::changed(&item.loupist_id);
    Ok(())
}

fn filter_observations(
    state: &AppState,
    owner: &str,
    items: &mut Vec<AttentionItem>,
) -> Result<(), CommandError> {
    if !items.iter().any(|i| observational(i.kind)) {
        return Ok(());
    }
    let db = state
        .store
        .lock_loupist(owner)
        .map_err(crate::commands::map_store)?;
    db.execute_batch(ACK_TABLE)
        .map_err(crate::commands::map_sqlite)?;
    let mut stmt = db
        .prepare(
            "SELECT kind,record,occurrence,due,revision FROM attention_observations WHERE owner=?1",
        )
        .map_err(crate::commands::map_sqlite)?;
    let acks = stmt
        .query_map([owner], |r| {
            Ok((
                (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                (
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                ),
            ))
        })
        .map_err(crate::commands::map_sqlite)?
        .collect::<Result<HashMap<_, _>, _>>()
        .map_err(crate::commands::map_sqlite)?;
    items.retain(|i| {
        !observational(i.kind)
            || acks
                .get(&(kind_name(i.kind), i.record_id.clone()))
                .is_none_or(|(at, due, revision)| {
                    *revision != i.expected_revision.map(|r| r as i64)
                        || *at != i.at_ms
                        || due != i.due_date.as_deref().unwrap_or_default()
                })
    });
    Ok(())
}

fn collect_stalled_accounts(
    state: &AppState,
    profiles: &[LoupistProfile],
    data: &mut AttentionSnapshot,
) {
    use crate::providers::status::{NoticeKind, ProviderState};
    if data.unavailable_scopes.contains(&AttentionScope::Global) {
        return;
    }
    let rows = crate::providers::status::rows(&state.store);
    let world_models = crate::providers::world_defaults::WorldModels::load(state).ok();
    let global_config = crate::scoped_config::resolve(&state.artifacts.app_data_dir, None).ok();

    let mut unhealthy: BTreeMap<String, (AccountAttentionIssue, i64)> = BTreeMap::new();
    for (id, row) in &rows {
        let issue = if row.state == ProviderState::NeedsReconnect {
            Some((AccountAttentionIssue::NeedsReconnect, row.updated_at_ms))
        } else if row.state == ProviderState::Disconnected {
            Some((AccountAttentionIssue::Disconnected, row.updated_at_ms))
        } else {
            row.notice.map(|notice| {
                let kind = match notice.kind {
                    NoticeKind::PlanLimit => AccountAttentionIssue::PlanLimit,
                    NoticeKind::PlanNotEligible => AccountAttentionIssue::PlanNotEligible,
                    NoticeKind::OutOfCredit => AccountAttentionIssue::OutOfCredit,
                };
                (kind, notice.at_ms)
            })
        };
        if let Some(entry) = issue {
            unhealthy.insert(id.clone(), entry);
        }
    }
    if let Some(models) = world_models.as_ref() {
        for p in &models.view().providers {
            if p.credential_source == crate::providers::catalog::CredentialSource::Missing
                && !unhealthy.contains_key(p.id)
            {
                let at = rows.get(p.id).map_or(0, |r| r.updated_at_ms);
                unhealthy.insert(p.id.to_owned(), (AccountAttentionIssue::Disconnected, at));
            }
        }
        for c in &models.view().custom_providers {
            if c.credential_source == crate::providers::catalog::CredentialSource::Missing
                && !unhealthy.contains_key(&c.id)
            {
                let at = rows.get(&c.id).map_or(0, |r| r.updated_at_ms);
                unhealthy.insert(c.id.clone(), (AccountAttentionIssue::Disconnected, at));
            }
        }
    }
    if unhealthy.is_empty() {
        return;
    }

    let mut stalled_counts: BTreeMap<String, u64> = BTreeMap::new();
    let catalog = state.model_catalog().ok();
    let chat_auto = world_models
        .as_ref()
        .zip(catalog.as_ref())
        .and_then(|(models, catalog)| {
            crate::providers::auto::resolve(models.view(), catalog, &rows)
        });

    // 1. Active or held schedules blocked on an unhealthy account.
    for item in &data.tasks {
        let task = &item.task;
        let is_active = task.status == crate::scheduled_tasks::types::TaskStatus::Active;
        let is_account_held = task.hold.as_ref().is_some_and(|hold| {
            matches!(
                hold.reason,
                crate::scheduled_tasks::allowance::HoldReason::PlanLimit
                    | crate::scheduled_tasks::allowance::HoldReason::OutOfCredit
            )
        });
        if !is_active && !is_account_held {
            continue;
        }
        if crate::providers::auto::uses_default(&task.model_profile_id) {
            if let Some(choice) = chat_auto.as_ref() {
                if unhealthy.contains_key(&choice.model.provider) {
                    *stalled_counts
                        .entry(choice.model.provider.clone())
                        .or_default() += 1;
                }
            }
        } else if let Some((provider, _)) = task.model_profile_id.split_once('/') {
            if unhealthy.contains_key(provider) {
                *stalled_counts.entry(provider.to_owned()).or_default() += 1;
            }
        }
    }

    // 2. Queued World sources stalled on an unhealthy account with no fallback.
    for owner in profiles {
        if data
            .unavailable_scopes
            .contains(&AttentionScope::Loupist(owner.id.clone()))
        {
            continue;
        }
        let Ok(connection) = state.store.lock_loupist(&owner.id) else {
            continue;
        };
        let Ok(settings) = crate::knowledge::load_settings(&connection, &owner.id) else {
            continue;
        };
        if !settings.enrichment_enabled || settings.paused {
            continue;
        }
        let Ok(backlog) = crate::knowledge::backlog_in_connection(&connection) else {
            continue;
        };
        if backlog == 0 {
            continue;
        }
        drop(connection);
        let stalled_provider: Option<String> =
            if settings.world_model_choice == crate::knowledge::WorldModelChoice::Recommended {
                if let Some(models) = world_models.as_ref() {
                    let res = models.resolve_recommended(Some(&owner.id));
                    if res.fallback_from_provider.is_some() {
                        None
                    } else {
                        res.model
                            .map(|m| m.provider)
                            .or(res.primary_provider)
                            .or_else(|| settings.helper_provider.clone())
                    }
                } else {
                    settings.helper_provider.clone()
                }
            } else {
                settings.helper_provider.clone()
            };
        if let Some(provider) = stalled_provider {
            if unhealthy.contains_key(&provider) {
                *stalled_counts.entry(provider).or_default() += 1;
            }
        }
    }

    // 3. Broken global Chat default with no fallback.
    if let Some(config) = global_config.as_ref() {
        let configured = config
            .chat
            .model_profile_id
            .as_deref()
            .filter(|id| !crate::providers::auto::uses_default(id));
        if let Some((provider, _)) = configured.and_then(|id| id.split_once('/')) {
            if unhealthy.contains_key(provider) {
                *stalled_counts.entry(provider.to_owned()).or_default() += 1;
            }
        } else if let Some(choice) = chat_auto.as_ref() {
            if unhealthy.contains_key(&choice.model.provider) {
                *stalled_counts
                    .entry(choice.model.provider.clone())
                    .or_default() += 1;
            }
        } else {
            // Auto resolved to None: only flag connected-but-broken accounts (NeedsReconnect / Limit / PlanNotEligible).
            for (provider, (issue, _)) in &unhealthy {
                if *issue != AccountAttentionIssue::Disconnected {
                    *stalled_counts.entry(provider.clone()).or_default() += 1;
                }
            }
        }
    }

    for (provider, count) in stalled_counts {
        if count == 0 {
            continue;
        }
        let Some((issue, at_ms)) = unhealthy.get(&provider).copied() else {
            continue;
        };
        let label = world_models
            .as_ref()
            .and_then(|models| models.provider_label(&provider))
            .or_else(|| crate::providers::manifest::spec(&provider).map(|spec| spec.label.clone()))
            .unwrap_or_else(|| provider.clone());
        let mut item = AttentionItem::new(
            AttentionKind::AccountAttention,
            None,
            &provider,
            label,
            at_ms,
        );
        item.provider_id = Some(provider);
        item.account_issue = Some(issue);
        item.count = Some(count);
        data.items.push(item);
    }
}

fn collect_live(state: &AppState, p: &LoupistProfile, data: &mut AttentionSnapshot) {
    let now = crate::commands::now_ms();
    for row in waiting::records(&p.id) {
        if row
            .source
            .epoch
            .as_deref()
            .is_some_and(|epoch| epoch != state.instance_id.as_ref())
        {
            continue;
        }
        let Some(chat_id) = row.source.chat else {
            continue;
        };
        let deadline = row.card.expires_at();
        let (mut item, disposition) = match row.card {
            waiting::Card::Approval(card) => {
                let disposition = match card.state {
                    ApprovalState::Waiting => None,
                    ApprovalState::Expired => Some(Disposition::Expired),
                    ApprovalState::Declined => Some(Disposition::Declined),
                    _ => Some(Disposition::Answered),
                };
                let mut item = AttentionItem::new(
                    AttentionKind::InteractiveApproval,
                    Some(p),
                    &card.request_id,
                    format!("{} · {}", card.connection_name, card.tool_name),
                    card.requested_at_ms,
                );
                item.connection_id = Some(card.connection_id.clone());
                item.connection_name = Some(card.connection_name.clone());
                item.tool_name = Some(card.tool_name.clone());
                item.approval = Some(card);
                (item, disposition)
            }
            waiting::Card::Question(card) => {
                let disposition = match card.state {
                    QuestionState::Waiting => None,
                    QuestionState::Answered => Some(Disposition::Answered),
                    QuestionState::Expired => Some(Disposition::Expired),
                };
                let mut item = AttentionItem::new(
                    AttentionKind::Question,
                    Some(p),
                    &card.request_id,
                    card.question.clone(),
                    card.requested_at_ms,
                );
                item.question = Some(card);
                (item, disposition)
            }
        };
        item.submitting = row.submitting;
        item.chat_id = Some(chat_id);
        item.message_id = row.source.message;
        item.run_id = row.source.run;
        item.expires_at_ms = Some(deadline);
        if let Some(disposition) =
            disposition.or_else(|| (now >= deadline).then_some(Disposition::Expired))
        {
            item.submitting = false;
            if disposition == Disposition::Expired {
                if let Some(card) = item.approval.as_mut() {
                    card.state = ApprovalState::Expired;
                }
                if let Some(card) = item.question.as_mut() {
                    card.state = QuestionState::Expired;
                }
            }
            data.resolved.push(AttentionResolution {
                item,
                disposition,
                at_ms: row.settled_at.unwrap_or(deadline),
            });
        } else {
            data.items.push(item);
        }
    }
}

fn collect_owner(
    state: &AppState,
    p: &LoupistProfile,
    data: &mut AttentionSnapshot,
) -> Result<(), CommandError> {
    use crate::commands::map_store;
    let now = crate::commands::now_ms();
    let messages = state
        .store
        .recent_tool_refusals(&p.id, now - WAITING_WINDOW_MS)
        .map_err(map_store)?;
    let pending_permissions = if messages.is_empty() {
        Default::default()
    } else {
        service::reviewable_tools(state, &p.id)
            .map_err(|_| CommandError::internal("Could not read connection permissions"))?
    };
    for (chat, message, at, raw) in messages {
        let refusals: Vec<ChatToolRefusal> =
            serde_json::from_str(&raw).map_err(crate::commands::map_internal)?;
        for refusal in refusals
            .into_iter()
            .filter(|r| r.reason == ChatToolRefusalReason::NeedsApproval)
        {
            if !pending_permissions
                .get(&refusal.connection_id)
                .is_some_and(|tools| tools.contains(&refusal.tool_name))
            {
                continue;
            }
            let id = serde_json::to_string(&(
                &chat,
                &message,
                &refusal.connection_id,
                &refusal.tool_name,
            ))
            .expect("string tuple");
            let mut item = AttentionItem::new(
                AttentionKind::Approval,
                Some(p),
                &id,
                format!("{} · {}", refusal.connection_name, refusal.tool_name),
                at,
            );
            item.chat_id = Some(chat.clone());
            item.message_id = Some(message.clone());
            item.connection_id = Some(refusal.connection_id);
            item.connection_name = Some(refusal.connection_name);
            item.tool_name = Some(refusal.tool_name);
            item.expires_at_ms = Some(at.saturating_add(WAITING_WINDOW_MS));
            if !data.items.contains(&item) {
                data.items.push(item);
            }
        }
    }
    state
        .store
        .recover_proposal_visits(&p.id)
        .map_err(map_store)?;
    super::flush_closed(state, &p.id)?;
    data.tasks = crate::scheduled_tasks::service::list(state, &p.id)?;
    for t in &data.tasks {
        if t.task.is_unreadable_list_item() || t.unreadable_latest_run {
            return Err(CommandError::internal("Could not read a scheduled task"));
        }
        let task = &t.task;
        let deadline = match task.schedule {
            crate::scheduled_tasks::types::Schedule::Once { at_ms }
                if task.awaiting_confirmation =>
            {
                Some(at_ms)
            }
            _ => None,
        };
        let proposal = || {
            let mut item = AttentionItem::new(
                AttentionKind::Proposal,
                Some(p),
                &task.id,
                task.title.clone(),
                task.updated_at_ms,
            );
            item.expected_revision = Some(task.revision);
            item.message_id = task.proposed_in_message_id.clone();
            item.expires_at_ms = deadline;
            item
        };
        if task.awaiting_confirmation {
            if task.declined_in_visit.is_some() {
                data.resolved.push(AttentionResolution {
                    item: proposal(),
                    disposition: Disposition::DeclinedThisVisit,
                    at_ms: task.declined_at_ms.unwrap_or(task.updated_at_ms),
                });
                continue;
            }
            if let Some(expires) = deadline.filter(|at| *at <= now) {
                data.resolved.push(AttentionResolution {
                    item: proposal(),
                    disposition: Disposition::Expired,
                    at_ms: expires,
                });
                continue;
            }
        }
        for (kind, expires) in [
            bot::task_kind(task, now).map(|kind| (kind, deadline)),
            bot::watch_kind(state, task, now).map_err(map_store)?,
        ]
        .into_iter()
        .flatten()
        {
            let mut item = proposal();
            item.kind = kind.sidebar();
            item.expires_at_ms = expires;
            item.message_id = origin(task, kind).map(Into::into);
            data.items.push(item);
        }
    }
    if let Some((count, at, run)) = state.store.unread_runs_summary(&p.id).map_err(map_store)? {
        let mut item = AttentionItem::new(
            AttentionKind::UnreadResults,
            Some(p),
            &run,
            String::new(),
            at,
        );
        item.count = Some(count);
        item.run_id = Some(run);
        data.items.push(item);
    }
    for (asset, name, at) in crate::commands::assets::with_assets(state, &p.id, false, |tx| {
        crate::knowledge::assets::unseen_crossings(tx, &p.id)
    })? {
        data.items.push(AttentionItem::new(
            AttentionKind::LineCrossed,
            Some(p),
            &asset,
            name,
            at,
        ));
    }
    let today = crate::local_time::today();
    for record in crate::commands::knowledge::journal::open_checks(state, &p.id)? {
        let Some(check) = record.check else { continue };
        let Some(due) = check.by_date else { continue };
        let Some(days) = days_until(today, &due) else {
            continue;
        };
        if days > CHECK_HORIZON_DAYS {
            continue;
        }
        let title = if check.claim.trim().is_empty() {
            record.judgment
        } else {
            check.claim
        };
        let day = &due[..10];
        let date = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").expect("validated date");
        let at = crate::local_time::start_of_local_day_ms(date);
        let mut item = AttentionItem::new(
            AttentionKind::CheckDue,
            Some(p),
            &record.journal_id,
            title,
            at,
        );
        item.due_date = Some(day.into());
        item.days_until_due = Some(days);
        data.items.push(item);
    }
    for card in cards::attention_cards(state, &p.id)? {
        let (mut item, disposition) = match card.kind {
            cards::WaitingKind::Offer(offer) => {
                let mut i = AttentionItem::new(
                    AttentionKind::Offer,
                    Some(p),
                    &offer.id,
                    card.title,
                    offer.created_at_ms,
                );
                let d = if offer.open(now) || offer.dismissal_pending {
                    None
                } else if offer.dismissed {
                    Some(Disposition::Declined)
                } else if offer.task_id.is_some() {
                    Some(Disposition::Answered)
                } else {
                    Some(Disposition::Expired)
                };
                i.due_date = offer.results_date.clone();
                i.expires_at_ms = (!offer.dismissal_pending).then(|| {
                    offer
                        .run_at_ms
                        .map_or(offer.expires_at_ms, |at| at.min(offer.expires_at_ms))
                });
                i.offer = Some(offer);
                (i, d)
            }
            cards::WaitingKind::Ask(ask) => {
                let mut i = AttentionItem::new(
                    AttentionKind::Ask,
                    Some(p),
                    &ask.id,
                    card.title,
                    ask.created_at_ms,
                );
                let d = if ask.open(now) {
                    None
                } else if ask.dismissed {
                    Some(Disposition::Declined)
                } else if ask.choice.is_some() {
                    Some(Disposition::Answered)
                } else {
                    Some(Disposition::Expired)
                };
                i.expires_at_ms = Some(ask.expires_at_ms);
                i.ask = Some(ask);
                (i, d)
            }
        };
        item.message_id = Some(card.message_id);
        item.chat_id = Some(home::home_thread_id(&p.id));
        if let Some(disposition) = disposition {
            data.resolved.push(AttentionResolution {
                at_ms: if disposition == Disposition::Expired {
                    item.expires_at_ms.unwrap_or(card.at_ms)
                } else {
                    item.offer
                        .as_ref()
                        .and_then(|o| o.resolved_at_ms)
                        .or_else(|| item.ask.as_ref().and_then(|a| a.resolved_at_ms))
                        .unwrap_or(card.at_ms)
                },
                item,
                disposition,
            })
        } else {
            data.items.push(item);
        }
    }
    let pending = questions::pending(state, &p.id)?;
    let mut resolutions = questions::all_resolutions(state, &p.id).map_err(map_store)?;
    for q in pending {
        if !questions::is_tracked_handoff(&q.receipt.task_id) {
            continue;
        }
        let mut item = AttentionItem::new(
            AttentionKind::HandoffQuestion,
            Some(p),
            &q.receipt.task_id,
            q.receipt.question,
            q.created_at_ms,
        );
        item.question_kind = q.receipt.question_kind;
        item.expires_at_ms = Some(q.created_at_ms.saturating_add(cards::CARD_TTL_MS));
        item.chat_id = Some(home::home_thread_id(&p.id));
        item.message_id = Some(q.receipt.task_id.clone());
        if let Some(res) = resolutions
            .iter_mut()
            .find(|r| r.handoff_id == q.receipt.task_id)
        {
            res.expires_at_ms = item.expires_at_ms;
        }
        data.items.push(item);
    }
    data.handoffs.insert(p.id.clone(), resolutions);
    filter_observations(state, &p.id, &mut data.items)
}
