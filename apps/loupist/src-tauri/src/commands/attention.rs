//! What waits for the user across Loupists: refused tools that still need approval,
//! live requests for the user to answer, unread scheduled results and
//! Journal checks coming due. The sidebar's "Needs attention" group renders this
//! list; Rust decides what belongs in it.
use std::{
    collections::HashMap,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::{
    app::{AppState, CommandError},
    custom_connections::service,
    domain::{ChatRole, ChatToolRefusal, ChatToolRefusalReason, LoupistProfile},
    store::StoreError,
};

mod bot;
mod projection;
mod visits;
#[cfg(test)]
pub(crate) use projection::snapshot as current;
pub(crate) use projection::{AttentionRuntime, AttentionSnapshot};
pub(crate) use visits::{flush_closed, reset_window, visits};

pub(crate) use bot::{
    bot_pending_count, collect_bot_actionable, origin, task_matches, BotAttentionKind,
};

/// Refusals older than this stop asking for attention.
const WAITING_WINDOW_MS: i64 = 14 * 24 * 60 * 60 * 1000;
/// Checks due within this many days (or already late) are listed.
const CHECK_HORIZON_DAYS: i64 = 7;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// One OS notification per chat per minute.
const NOTIFY_INTERVAL: Duration = Duration::from_secs(60);
const PREVIEW_CHARS: usize = 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) enum AttentionKind {
    Approval,
    InteractiveApproval,
    /// A live ask_user call is waiting in this chat.
    Question,
    /// A line the user set on an asset page was crossed; shown until the page opens.
    LineCrossed,
    SavedKeyPermission,
    Proposal,
    TaskPaused,
    UnreadResults,
    /// Watcher alerts delivered but not on screen yet.
    CheckDue,
    /// A check stopped after repeated code errors.
    TriggerFailing,
    /// A newer version of a check is waiting to be turned on.
    TriggerUpdate,
    /// A forwarded scheduling or learning request waiting on the Home Thread.
    HandoffQuestion,
    /// A preset offer waiting on the Home Thread.
    Offer,
    /// A question a scheduled run left on the home Thread.
    Ask,
    /// A watch has reported nothing for a long streak.
    WatchQuiet,
    /// A watch has delivered several results in a short window.
    WatchLoud,
    /// An unhealthy or disconnected AI account is blocking active work with no fallback.
    AccountAttention,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum AccountAttentionIssue {
    NeedsReconnect,
    PlanLimit,
    PlanNotEligible,
    OutOfCredit,
    Disconnected,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttentionItem {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub submitting: bool,
    pub scope: AttentionScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub question_kind: Option<crate::scheduled_tasks::types::QuestionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub expires_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub connection_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub approval: Option<crate::chat::approvals::ChatApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub question: Option<crate::chat::questions::ChatQuestion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub ask: Option<crate::domain::HomeAsk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub offer: Option<crate::domain::HomeOffer>,

    pub kind: AttentionKind,
    pub loupist_id: String,
    pub loupist_name: String,
    /// The chat to open for an approval or a question.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub chat_id: Option<String>,
    /// Stable host record or request identifier within this kind and scope.
    pub record_id: String,
    /// Display-safe question, action or observation.
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub due_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub days_until_due: Option<i64>,
    pub at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub expected_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub account_issue: Option<AccountAttentionIssue>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) enum AttentionScope {
    Global,
    Loupist(String),
}

impl AttentionItem {
    fn new(
        kind: AttentionKind,
        owner: Option<&LoupistProfile>,
        id: &str,
        title: String,
        at_ms: i64,
    ) -> Self {
        Self {
            kind,
            submitting: false,
            question_kind: None,
            scope: owner.map_or(AttentionScope::Global, |p| {
                AttentionScope::Loupist(p.id.clone())
            }),
            loupist_id: owner.map(|p| p.id.clone()).unwrap_or_default(),
            loupist_name: owner.map(|p| p.name.clone()).unwrap_or_default(),
            record_id: id.into(),
            title,
            at_ms,
            chat_id: None,
            count: None,
            due_date: None,
            days_until_due: None,
            expected_revision: None,
            message_id: None,
            run_id: None,
            expires_at_ms: None,
            connection_id: None,
            connection_name: None,
            tool_name: None,
            approval: None,
            question: None,
            ask: None,
            offer: None,
            provider_id: None,
            account_issue: None,
        }
    }
}

fn rank(kind: AttentionKind) -> u8 {
    match kind {
        // Approvals and questions both wait on the user's reply; newest first between them.
        AttentionKind::InteractiveApproval | AttentionKind::Question => 0,
        AttentionKind::Approval
        | AttentionKind::Proposal
        | AttentionKind::TaskPaused
        | AttentionKind::Offer
        | AttentionKind::Ask
        | AttentionKind::HandoffQuestion => 1,
        AttentionKind::WatchLoud | AttentionKind::WatchQuiet => 2,
        AttentionKind::SavedKeyPermission => 1,
        AttentionKind::LineCrossed => 2,
        AttentionKind::UnreadResults => 4,
        AttentionKind::CheckDue => 5,
        AttentionKind::TriggerFailing
        | AttentionKind::TriggerUpdate
        | AttentionKind::AccountAttention => 1,
    }
}

/// Parked interactive tools first, then durable decisions and observations.
/// Within a kind, newest first except for checks, which sort by due date.
pub(crate) fn sort_items(items: &mut [AttentionItem]) {
    items.sort_by(|a, b| {
        rank(a.kind)
            .cmp(&rank(b.kind))
            .then_with(|| {
                if a.kind == AttentionKind::CheckDue {
                    a.due_date.cmp(&b.due_date)
                } else {
                    b.at_ms.cmp(&a.at_ms)
                }
            })
            .then_with(|| a.loupist_id.cmp(&b.loupist_id))
            .then_with(|| a.record_id.cmp(&b.record_id))
    });
}

/// Days from the local date `today` (YYYY-MM-DD) to `by_date`, or None if unparseable.
pub(crate) fn days_until(today: chrono::NaiveDate, by_date: &str) -> Option<i64> {
    let due = chrono::NaiveDate::parse_from_str(by_date.get(..10)?, "%Y-%m-%d").ok()?;
    Some((due - today).num_days())
}

#[tauri::command]
pub(crate) async fn attention_list(
    state: State<'_, AppState>,
) -> Result<AttentionSnapshot, CommandError> {
    crate::app::off_main_thread(&state, projection::snapshot).await
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct AttentionDismissRequest {
    loupist_id: String,
    kind: AttentionKind,
    record_id: String,
    #[cfg_attr(test, ts(optional))]
    visit: Option<i64>,
    #[cfg_attr(test, ts(optional))]
    snapshot_epoch: Option<String>,
    #[cfg_attr(test, ts(optional))]
    snapshot_revision: Option<u64>,
    #[cfg_attr(test, ts(optional))]
    occurrence_at_ms: Option<i64>,
    #[cfg_attr(test, ts(optional))]
    due_date: Option<String>,
    #[cfg_attr(test, ts(optional))]
    expected_revision: Option<u64>,
}

#[tauri::command(async, rename_all = "snake_case")]
pub(crate) fn attention_item_dismiss<R: tauri::Runtime>(
    window: tauri::Window<R>,
    request: AttentionDismissRequest,
    state: State<'_, AppState>,
) -> Result<AttentionSnapshot, CommandError> {
    use crate::scheduled_tasks::service;
    let _decision = state
        .attention
        .decisions
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let current = projection::sample_locked(&state)?;
    projection::check_version(
        &current,
        request.snapshot_epoch.as_deref(),
        request.snapshot_revision,
    )?;
    current.require_owner(&request.loupist_id)?;
    if let Some(visit) = request.visit {
        visits(&state).require(window.label(), &request.loupist_id, visit)?;
    }
    if projection::observational(request.kind) {
        projection::acknowledge(&state, &current, &request)?;
        return projection::sample_locked(&state);
    }

    service::ensure_visible(&state, &request.loupist_id)?;
    let mut kind = BotAttentionKind::from_sidebar(request.kind)
        .ok_or_else(|| CommandError::invalid("This item cannot be dismissed here"))?;
    // The sidebar has one kind for both schedule and check proposal cards.
    if kind == BotAttentionKind::Proposal {
        let task = service::get(&state, &request.loupist_id, &request.record_id)?;
        if bot::task_kind(&task, crate::commands::now_ms())
            == Some(BotAttentionKind::TriggerProposal)
        {
            kind = BotAttentionKind::TriggerProposal;
        }
    }
    dismiss_item(
        &state,
        &request.loupist_id,
        kind,
        &request.record_id,
        request.expected_revision,
        request.visit,
    )?;
    projection::sample_locked(&state)
}

pub(crate) fn waiting_task(
    state: &AppState,
    owner: &str,
    kind: BotAttentionKind,
    id: &str,
    revision: Option<u64>,
) -> Result<crate::scheduled_tasks::types::Task, CommandError> {
    let expected = revision.filter(|&rev| rev > 0).ok_or_else(|| {
        super::map_store(StoreError::InvalidField {
            field: "expected_revision",
            repair: "The revision of the waiting task",
        })
    })?;
    let task = state
        .store
        .scheduled_task_get(owner, id)
        .map_err(super::map_store)?
        .ok_or_else(item_changed)?;
    if task.revision != expected
        || !task_matches(state, &task, kind, crate::commands::now_ms()).map_err(super::map_store)?
    {
        return Err(item_changed());
    }
    Ok(task)
}

pub(crate) fn item_changed() -> CommandError {
    CommandError::conflict("That waiting item already changed.")
}

pub(crate) fn dismiss_item(
    state: &AppState,
    owner: &str,
    kind: BotAttentionKind,
    id: &str,
    revision: Option<u64>,
    visit: Option<i64>,
) -> Result<
    Option<(
        crate::scheduled_tasks::types::Task,
        crate::scheduled_tasks::types::ScheduleAction,
    )>,
    CommandError,
> {
    use crate::{
        chat::cards,
        scheduled_tasks::{
            questions, service,
            types::{NotifyPolicy, ScheduleAction, TaskStatus},
        },
    };
    use BotAttentionKind::*;

    match kind {
        HandoffQuestion => {
            questions::decline(state, owner, id)?;
            return Ok(None);
        }
        Offer => {
            cards::dismiss_offer(state, owner, id)?;
            return Ok(None);
        }
        Ask => {
            cards::dismiss_ask(state, owner, id)?;
            return Ok(None);
        }
        TaskPaused | TriggerFailing => {
            return Err(CommandError::invalid("This item cannot be dismissed here"));
        }
        _ => {}
    }
    let task = waiting_task(state, owner, kind, id, revision)?;
    let revision = task.revision;
    Ok(Some(match kind {
        Proposal | TriggerProposal => {
            if let Some(visit) = visit {
                let _activity = state
                    .maintenance
                    .admit_kind(crate::runs::maintenance::MaintenanceActivityKind::ChatMutation)?;
                state
                    .store
                    .scheduled_proposal_set_declined_at_revision(
                        owner,
                        id,
                        visit,
                        true,
                        Some(revision),
                    )
                    .map_err(super::map_store)?;
                crate::briefings::desktop::changed(owner);
                return Ok(None);
            }
            service::discard_proposal_at_revision(state, owner, id, revision)?;
            (task, ScheduleAction::Deleted)
        }
        TriggerUpdate => (
            super::triggers::dismiss_pending(state, owner, id, revision)?,
            ScheduleAction::Updated,
        ),
        WatchQuiet => (
            service::set_status(state, owner, id, revision, TaskStatus::Paused)?,
            ScheduleAction::Paused,
        ),
        WatchLoud => (
            service::set_delivery(state, owner, id, revision, None, Some(NotifyPolicy::Digest))?,
            ScheduleAction::Updated,
        ),
        _ => unreachable!("non-task attention item"),
    }))
}

/// What the window title and the Dock badge count while the window is not
/// focused: rows of the Needs attention list that arrived since the user last
/// had the window in front. Checks coming due wait for their date in the
/// sidebar and are not counted.
#[derive(Debug, Default)]
pub(crate) struct Indicator {
    /// Each row the user has seen, by key, with its count and time then.
    seen: HashMap<String, (u64, i64)>,
}

impl Indicator {
    fn key(item: &AttentionItem) -> String {
        format!(
            "{:?}\u{1f}{}\u{1f}{}\u{1f}{}",
            item.kind,
            item.loupist_id,
            item.chat_id.as_deref().unwrap_or_default(),
            if item.kind == AttentionKind::UnreadResults {
                "unread"
            } else {
                &item.record_id
            }
        )
    }

    /// With focus every row counts as seen and nothing is shown; without it,
    /// the rows and the grouped results or alerts that arrived since.
    pub(crate) fn update(&mut self, items: &[AttentionItem], focused: bool) -> u64 {
        let rows = items
            .iter()
            .filter(|item| item.kind != AttentionKind::CheckDue);
        if focused {
            self.seen = rows
                .map(|item| (Self::key(item), (item.count.unwrap_or(1), item.at_ms)))
                .collect();
            return 0;
        }
        rows.map(|item| {
            let count = item.count.unwrap_or(1);
            match self.seen.get(&Self::key(item)) {
                None => count,
                Some((seen, at_ms)) if item.at_ms > *at_ms => count.saturating_sub(*seen).max(1),
                Some(_) => 0,
            }
        })
        .fold(0, u64::saturating_add)
    }
}

static INDICATOR: std::sync::LazyLock<Mutex<Indicator>> =
    std::sync::LazyLock::new(|| Mutex::new(Indicator::default()));

/// "(3) Loupist" and a Dock badge of 3, or the plain title and no badge.
fn show_indicator(app: &tauri::AppHandle, items: &[AttentionItem]) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let focused = window.is_focused().unwrap_or(false);
    let count = INDICATOR
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .update(items, focused);
    paint_indicator(app, &window, count);
}

fn paint_indicator(app: &tauri::AppHandle, window: &tauri::WebviewWindow, count: u64) {
    let title = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .map_or("Loupist", |config| config.title.as_str());
    let _ = window.set_title(&if count == 0 {
        title.to_owned()
    } else {
        format!("({count}) {title}")
    });
    // macOS shows the Dock badge; platforms without one ignore it.
    let _ = window.set_badge_count((count > 0).then(|| i64::try_from(count).unwrap_or(i64::MAX)));
}

/// Recounts from Rust's list, for changes the renderer may not be awake to ask about.
pub(crate) fn refresh_indicator(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    state.attention.generation.fetch_add(1, Ordering::AcqRel);
    if state.attention.refreshing.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || loop {
        let started = state.attention.generation.load(Ordering::Acquire);
        match projection::snapshot(&state) {
            Ok(snapshot) => show_indicator(&app, &snapshot.items),
            Err(error) => eprintln!("Could not refresh attention: {}", error.code),
        }
        state.attention.refreshing.store(false, Ordering::Release);
        if started == state.attention.generation.load(Ordering::Acquire)
            || state.attention.refreshing.swap(true, Ordering::AcqRel)
        {
            break;
        }
    });
}

pub(crate) fn invalidate(state: &AppState) {
    state
        .attention
        .generation
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    state.attention.deadline_changed.notify_one();
    crate::briefings::desktop::attention_changed();
}

/// Expiry and local-day crossings are mutations even when no UI is open.
pub(crate) fn start_clock(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let Some(state) = app.try_state::<AppState>() else {
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            };
            let wake = state.attention.deadline_changed.notified();
            let delay = state.attention.next_delay();
            tokio::select! {
                _=wake => continue,
                _=tokio::time::sleep(delay)=>{},
            }
            match crate::app::off_main_thread(&state, projection::snapshot).await {
                Ok(snapshot) => show_indicator(&app, &snapshot.items),
                Err(_) => tokio::time::sleep(Duration::from_secs(60)).await,
            }
        }
    });
}

pub(crate) fn with_decision<T>(state: &AppState, action: impl FnOnce() -> T) -> T {
    let _decision = state
        .attention
        .decisions
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    action()
}

pub(crate) fn guarded<T>(
    state: &AppState,
    owner: &str,
    epoch: Option<&str>,
    revision: Option<u64>,
    action: impl FnOnce() -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    with_decision(state, || {
        if epoch.is_some() || revision.is_some() {
            let snapshot = projection::sample_locked(state)?;
            projection::check_version(&snapshot, epoch, revision)?;
            snapshot.require_owner(owner)?;
        }
        action()
    })
}

/// Focus clears the title count and the badge at once; the recount then marks
/// what is on the list as seen.
pub(crate) fn window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if matches!(event, tauri::WindowEvent::Destroyed) {
        reset_window(window.app_handle(), window.label());
    }
    if window.label() != "main" {
        return;
    }
    if let tauri::WindowEvent::Focused(focused) = event {
        if *focused {
            if let Some(main) = window.app_handle().get_webview_window("main") {
                paint_indicator(window.app_handle(), &main, 0);
            }
        }
        refresh_indicator(window.app_handle());
    }
}

#[cfg(test)]
pub(crate) async fn collect(state: &AppState) -> Result<Vec<AttentionItem>, CommandError> {
    crate::app::off_main_thread(state, |s| Ok(projection::snapshot(s)?.items)).await
}

/// A when-met watch that has been quiet for six finished runs in a row.
pub(crate) const QUIET_STREAK: usize = 6;
/// Delivered results inside a week that make a Now watch too loud.
pub(crate) const LOUD_COUNT: usize = 4;
pub(crate) const LOUD_WINDOW_MS: i64 = 7 * DAY_MS;

pub(crate) fn watch_health(
    report: Option<crate::scheduled_tasks::types::ReportPolicy>,
    notify: crate::scheduled_tasks::types::NotifyPolicy,
    runs: &[crate::scheduled_tasks::types::Run],
    now: i64,
) -> Option<(BotAttentionKind, Option<i64>)> {
    use crate::scheduled_tasks::types::{NotifyPolicy, ReportPolicy, RunStatus};
    let finished: Vec<_> = runs
        .iter()
        .filter(|run| run.status != RunStatus::Running)
        .collect();
    let quiet = report == Some(ReportPolicy::WhenMet)
        && finished.len() >= QUIET_STREAK
        && finished
            .iter()
            .take(QUIET_STREAK)
            .all(|run| run.quiet && run.status == RunStatus::Succeeded);
    if quiet {
        return Some((BotAttentionKind::WatchQuiet, None));
    }
    if notify != NotifyPolicy::Now {
        return None;
    }
    let mut loud_deliveries: Vec<i64> = finished
        .into_iter()
        .filter(|run| run.status == RunStatus::Succeeded && !run.quiet)
        .filter_map(|run| run.finished_at_ms)
        .filter(|at| now.saturating_sub(*at) <= LOUD_WINDOW_MS)
        .collect();
    loud_deliveries.sort_unstable_by(|a, b| b.cmp(a));
    let deadline = loud_deliveries
        .get(LOUD_COUNT - 1)?
        .saturating_add(LOUD_WINDOW_MS)
        .saturating_add(1);
    Some((BotAttentionKind::WatchLoud, Some(deadline)))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NotifyRequest {
    loupist_id: String,
    chat_id: String,
    /// The localized title the renderer chose ("Quality Compounder finished").
    title: String,
}

static LAST_NOTIFIED: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

/// Whether a chat may notify now; records the time when it may.
pub(crate) fn admit_notification(chat_id: &str, now: Instant) -> bool {
    let Ok(mut guard) = LAST_NOTIFIED.lock() else {
        return false;
    };
    let seen = guard.get_or_insert_with(HashMap::new);
    if seen
        .get(chat_id)
        .is_some_and(|last| now.duration_since(*last) < NOTIFY_INTERVAL)
    {
        return false;
    }
    seen.insert(chat_id.to_owned(), now);
    true
}

/// The first `PREVIEW_CHARS` characters of an answer on one line.
pub(crate) fn preview(text: &str) -> String {
    let line = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace(['*', '_', '`', '#'], "");
    crate::util::shorten(&line, PREVIEW_CHARS)
}

/// Body for a chat notification. A missing settings file keeps the default, which
/// shows a preview. Details off, or a file that cannot be read, send an empty body.
fn notification_body(app_data_dir: &Path, answer: &str) -> String {
    if crate::briefings::desktop::notification_shows_details(app_data_dir) {
        preview(answer)
    } else {
        String::new()
    }
}

/// An OS notification for a chat that finished or needs the user while it is not
/// visible. The body comes from the stored chat, never from the renderer, and is
/// empty when desktop notification details are off or that setting cannot be read.
/// Nothing is sent unless the user granted notification permission.
#[tauri::command(async)]
pub(crate) fn attention_notify(
    request: NotifyRequest,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    state.ensure_loupist_available(&request.loupist_id)?;
    let chat = state
        .store
        .get_chat(&request.chat_id)
        .map_err(|error| CommandError::internal(error.to_string()))?
        .ok_or_else(|| CommandError::not_found("Chat"))?;
    if chat.loupist_id != request.loupist_id {
        return Err(CommandError::not_found("Chat"));
    }
    let title: String = crate::util::shorten(request.title.trim(), 120);
    if title.is_empty() {
        return Err(CommandError::invalid("A notification needs a title"));
    }
    let Some(answer) = chat
        .messages
        .iter()
        .rev()
        .find(|message| message.role == ChatRole::Assistant)
    else {
        return Ok(false);
    };
    let notifications = app.notification();
    if !matches!(
        notifications.permission_state(),
        Ok(tauri_plugin_notification::PermissionState::Granted)
    ) || !admit_notification(&chat.id, Instant::now())
    {
        return Ok(false);
    }
    Ok(notifications
        .builder()
        .title(title)
        .body(notification_body(
            &state.artifacts.app_data_dir,
            &answer.content,
        ))
        .show()
        .is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduled_tasks::types::{NotifyPolicy, ReportPolicy, Run, RunStatus, TaskKind};

    fn run(id: &str, finished: i64, quiet: bool) -> Run {
        Run {
            usage: None,
            budget: None,
            failure_streak: None,
            first_run: false,
            memory_save_skip: None,
            discarded_memory_items: None,
            briefing_context: None,
            kind: TaskKind::Custom,
            read_at_ms: None,
            summary: String::new(),
            quiet,
            message_id: None,
            skipped_tools: Vec::new(),
            id: id.into(),
            task_id: "task".into(),
            loupist_id: "loupist-a".into(),
            task_revision: 1,
            task_title: "Filings".into(),
            thread_id: None,
            run_id: id.into(),
            scheduled_for_ms: finished,
            started_at_ms: finished,
            finished_at_ms: Some(finished),
            status: RunStatus::Succeeded,
            error: None,
            trigger: None,
            undo: None,
            provider: None,
        }
    }

    #[test]
    fn a_long_quiet_streak_and_a_loud_week_are_host_cards() {
        let now = 10_000_000_000;
        let quiet: Vec<_> = (0..QUIET_STREAK)
            .map(|index| run(&index.to_string(), now - index as i64, true))
            .collect();
        assert_eq!(
            watch_health(
                Some(ReportPolicy::WhenMet),
                NotifyPolicy::Digest,
                &quiet,
                now
            ),
            Some((BotAttentionKind::WatchQuiet, None))
        );
        let loud: Vec<_> = (0..LOUD_COUNT)
            .map(|index| run(&format!("l{index}"), now - index as i64 * 1_000, false))
            .collect();
        assert_eq!(
            watch_health(Some(ReportPolicy::WhenMet), NotifyPolicy::Now, &loud, now),
            Some((
                BotAttentionKind::WatchLoud,
                Some(now - 3_000 + LOUD_WINDOW_MS + 1)
            ))
        );
        assert_eq!(
            watch_health(
                Some(ReportPolicy::WhenMet),
                NotifyPolicy::Digest,
                &loud,
                now
            ),
            None
        );
    }

    #[test]
    fn attention_same_tick_unread_and_declined_visits_recover_across_host_epochs() {
        use crate::scheduled_tasks::types::{
            Schedule, TaskDefinition, TaskDraft, TaskStatus, TaskTarget,
        };
        let temp = tempfile::tempdir().unwrap();
        let owner = "attention-restart-owner";
        let workspace = temp.path().join("workspace");
        let app_dir = temp.path().join("app");
        std::fs::create_dir_all(&workspace).unwrap();
        let state = AppState::for_persistent_test(app_dir.clone());
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(owner, &workspace, 1),
        );
        let draft = TaskDraft {
            title: "Filings".into(),
            prompt: "Check filings.".into(),
            schedule: Schedule::Interval { every_minutes: 5 },
            target: TaskTarget::NewChat,
            model_profile_id: "fixture/model".into(),
            thinking_level: "off".into(),
            run_options: Default::default(),
            use_memory: false,
            update_memory: false,
            status: TaskStatus::Active,
        };
        let task = state
            .store
            .scheduled_task_create(owner, draft.clone(), 100)
            .unwrap();
        let finish_run = |state: &AppState| {
            let run = state
                .store
                .scheduled_task_claim_with(owner, &task.id, 200, true, |_| Ok(()))
                .unwrap()
                .unwrap()
                .0
                .run;
            state
                .store
                .scheduled_run_result(owner, &run.run_id, "Results", "message", None)
                .unwrap();
            state
                .store
                .scheduled_task_finish(owner, &run.run_id, RunStatus::Succeeded, None, 300)
                .unwrap();
            run.run_id
        };
        let first = finish_run(&state);
        let before = projection::snapshot(&state).unwrap();
        let acknowledge = |state: &AppState, snap: &AttentionSnapshot, run: &str| {
            let request = serde_json::from_value(serde_json::json!({
                "loupist_id":owner, "kind":"unreadResults", "record_id":run, "occurrence_at_ms":300
            }))
            .unwrap();
            projection::acknowledge(state, snap, &request).unwrap()
        };
        acknowledge(&state, &before, &first);
        let mut proposed = draft;
        proposed.status = TaskStatus::Paused;
        let proposal = state
            .store
            .scheduled_task_create_definition(
                owner,
                "visit-proposal",
                proposed,
                TaskKind::Custom,
                TaskDefinition {
                    proposed_in_message_id: Some("reply".into()),
                    ..Default::default()
                },
                100,
            )
            .unwrap();
        state
            .store
            .scheduled_proposal_set_declined(owner, &proposal.id, 60_003, true)
            .unwrap();
        state
            .store
            .scheduled_proposal_visit_end(owner, 77_034)
            .unwrap();
        let declined = projection::snapshot(&state).unwrap();
        assert!(declined
            .resolved
            .iter()
            .any(|r| r.item.record_id == proposal.id
                && r.disposition == projection::Disposition::DeclinedThisVisit));
        state.close_for_restart_test();
        let state = AppState::for_persistent_test(app_dir);
        let reboot = projection::snapshot(&state).unwrap();
        assert_ne!(before.epoch, reboot.epoch);
        assert!(reboot.unavailable_scopes.is_empty());
        assert!(reboot
            .items
            .iter()
            .all(|i| i.kind != AttentionKind::UnreadResults));
        assert!(state
            .store
            .scheduled_task_get(owner, &proposal.id)
            .unwrap()
            .is_none());
        let second = finish_run(&state);
        let current = projection::snapshot(&state).unwrap();
        let unread = current
            .items
            .iter()
            .find(|i| i.kind == AttentionKind::UnreadResults)
            .unwrap();
        assert_ne!(first, second);
        assert_eq!(unread.record_id, second);
        assert_eq!(unread.run_id.as_deref(), Some(second.as_str()));
        assert_eq!(unread.at_ms, 300);
    }

    #[tokio::test]
    async fn an_attention_profile_read_failure_preserves_last_known_rows_and_marks_scope() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let owner = "attention-unreadable";
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(owner, &workspace, 1),
        );
        use crate::chat::cards;
        let ask = cards::prepare_ask(cards::AskInput {
            question: "Which period?".into(),
            options: vec!["Week".into(), "Month".into()],
            recommended: 0,
        })
        .unwrap();
        cards::place(&state, owner, Vec::new(), Some(ask.clone())).unwrap();
        let _wait = crate::chat::questions::register("kept-question", owner, Some("chat"), None, 2);
        let before = projection::snapshot(&state).unwrap();
        assert!(before.items.iter().any(|i| i.record_id == "kept-question"));
        assert!(before.items.iter().any(|i| i.record_id == ask.id));
        state
            .store
            .lock()
            .unwrap()
            .execute_batch("ALTER TABLE chat_sessions RENAME TO hidden_chats")
            .unwrap();
        let partial = projection::snapshot(&state).unwrap();
        assert_eq!(partial.items, before.items);
        assert_eq!(
            partial.unavailable_scopes,
            [AttentionScope::Loupist(owner.into())]
        );
        assert!(partial.revision > before.revision);
        assert!(
            projection::check_version(&partial, Some(&before.epoch), Some(before.revision))
                .is_err()
        );
        assert!(
            projection::check_version(&partial, Some("old-host"), Some(partial.revision)).is_err()
        );
        state
            .store
            .lock()
            .unwrap()
            .execute_batch("ALTER TABLE hidden_chats RENAME TO chat_sessions")
            .unwrap();
        let recovered = projection::snapshot(&state).unwrap();
        assert!(recovered.unavailable_scopes.is_empty());
        assert_eq!(recovered.items, before.items);
        assert!(recovered.revision > partial.revision);
        assert_eq!(recovered, projection::snapshot(&state).unwrap());
    }

    #[tokio::test]
    async fn attention_can_refresh_when_a_registered_folder_has_moved() {
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temporary.path().join("app"));
        let workspace = temporary.path().join("workspace");
        crate::test_fixtures::create_folder_loupist(&state.store, "missing", &workspace);
        std::fs::rename(&workspace, temporary.path().join("moved")).unwrap();
        assert!(collect(&state).await.unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn attention_keeps_live_questions_when_another_folder_fails_private_storage() {
        use crate::{
            chat::questions,
            test_fixtures::{chat_session, create_folder_loupist},
        };
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temporary.path().join("app"));
        let unavailable = temporary.path().join("unsafe");
        create_folder_loupist(&state.store, "unsafe-folder", &unavailable);
        let outside = temporary.path().join("outside");
        std::fs::write(&outside, "leave untouched").unwrap();
        std::os::unix::fs::symlink(&outside, unavailable.join(".loupist/loupist.sqlite3-wal"))
            .unwrap();
        assert!(matches!(
            state.store.lock_loupist("unsafe-folder"),
            Err(StoreError::PrivateStorage(_))
        ));

        let healthy = "healthy-folder";
        let thread = "healthy-chat";
        create_folder_loupist(&state.store, healthy, &temporary.path().join("healthy"));
        state
            .store
            .create_chat(&chat_session(thread, healthy))
            .unwrap();
        let _pending = questions::register("healthy-question", healthy, Some(thread), None, 2);
        assert!(collect(&state).await.unwrap().iter().any(|item| {
            item.kind == AttentionKind::Question && item.chat_id.as_deref() == Some(thread)
        }));
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "leave untouched");
    }

    fn item(kind: AttentionKind, at_ms: i64, due: Option<&str>) -> AttentionItem {
        let mut row = AttentionItem::new(kind, None, "test", String::new(), at_ms);
        row.due_date = due.map(Into::into);
        row
    }

    #[test]
    fn approvals_lead_and_checks_follow_their_due_dates() {
        let mut items = vec![
            item(AttentionKind::CheckDue, 0, Some("2026-11-05")),
            item(AttentionKind::UnreadResults, 5, None),
            item(AttentionKind::CheckDue, 0, Some("2026-11-01")),
            item(AttentionKind::Approval, 1, None),
            item(AttentionKind::Approval, 9, None),
        ];
        sort_items(&mut items);
        let order: Vec<_> = items
            .iter()
            .map(|item| (item.kind, item.at_ms, item.due_date.clone()))
            .collect();
        assert_eq!(order[0], (AttentionKind::Approval, 9, None));
        assert_eq!(order[1].0, AttentionKind::Approval);
        assert_eq!(order[2].0, AttentionKind::UnreadResults);
        assert_eq!(order[3].2.as_deref(), Some("2026-11-01"));
        assert_eq!(order[4].2.as_deref(), Some("2026-11-05"));
    }

    /// The window title and Dock badge count what arrived while the window was
    /// not in front, from Rust's own list, and clear once it is (B80).
    #[test]
    fn the_indicator_counts_what_arrived_since_the_window_was_in_front() {
        let approval = |chat: &str, at_ms| AttentionItem {
            chat_id: Some(chat.into()),
            ..item(AttentionKind::Approval, at_ms, None)
        };
        let results = |count, at_ms| AttentionItem {
            count: Some(count),
            ..item(AttentionKind::UnreadResults, at_ms, None)
        };
        let check = item(AttentionKind::CheckDue, 0, Some("2026-11-03"));
        let mut indicator = Indicator::default();
        // Launched in the background: what waits counts, except checks coming due.
        assert_eq!(
            indicator.update(&[approval("c1", 1), results(2, 5), check.clone()], false),
            3
        );
        // In front: everything is seen and nothing shows.
        assert_eq!(
            indicator.update(&[approval("c1", 1), results(2, 5), check.clone()], true),
            0
        );
        assert_eq!(
            indicator.update(&[approval("c1", 1), results(2, 5), check.clone()], false),
            0
        );
        // Behind other windows: a new approval and one more finished run.
        let later = [
            approval("c1", 1),
            approval("c2", 7),
            results(3, 9),
            check.clone(),
        ];
        assert_eq!(indicator.update(&later, false), 2);
        // The same chat asking again later counts again.
        assert_eq!(
            indicator.update(&[approval("c1", 11), results(3, 9)], false),
            2
        );
        // Seen rows that left the list do not come back as new.
        assert_eq!(indicator.update(&later, true), 0);
        assert_eq!(indicator.update(&[results(3, 9)], false), 0);
    }

    #[test]
    fn due_dates_count_whole_days_and_late_checks_are_negative() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 10, 31).unwrap();
        assert_eq!(days_until(today, "2026-11-07"), Some(7));
        assert_eq!(days_until(today, "2026-10-29T00:00:00Z"), Some(-2));
        assert_eq!(days_until(today, "soon"), None);
    }

    #[test]
    fn a_chat_notifies_at_most_once_a_minute() {
        let start = Instant::now();
        assert!(admit_notification("chat-rate", start));
        assert!(!admit_notification(
            "chat-rate",
            start + Duration::from_secs(30)
        ));
        assert!(admit_notification(
            "chat-rate",
            start + Duration::from_secs(61)
        ));
        assert!(admit_notification("chat-other", start));
    }

    #[test]
    fn retained_refusals_keep_their_attention_identity_after_a_later_message() {
        use crate::commands::tests::{chat, profile, seed_profile};
        use crate::test_fixtures::chat_message;
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        seed_profile(state.store.as_ref(), &profile("loupist-a", &workspace, 1));
        let refusal = ChatToolRefusal {
            connection_id: "custom-filings".into(),
            connection_name: "Filings".into(),
            tool_name: "read_filing".into(),
            reason: ChatToolRefusalReason::NeedsApproval,
        };
        let mut refused = chat("chat-refused", "loupist-a", 10);
        let mut answer = chat_message("a1", ChatRole::Assistant, "I need your OK for Filings.");
        answer.tool_refusals = vec![refusal.clone()];
        answer.created_at_ms = 10;
        refused.messages = vec![
            chat_message("u1", ChatRole::User, "Read the filing"),
            answer.clone(),
        ];
        state.store.create_chat(&refused).unwrap();
        let mut answered = chat("chat-answered", "loupist-a", 90);
        let mut later = chat_message("u2", ChatRole::User, "A different question");
        later.created_at_ms = 90;
        answered.messages = vec![answer, later];
        state.store.create_chat(&answered).unwrap();
        let rows = state.store.recent_tool_refusals("loupist-a", 0).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].0, "chat-answered");
        assert_eq!(rows[1].0, "chat-refused");
        assert!(rows
            .iter()
            .all(|(_, message, at, _)| message == "a1" && *at == 10));
        let parsed: Vec<ChatToolRefusal> = serde_json::from_str(&rows[0].3).unwrap();
        assert_eq!(parsed, vec![refusal]);
        // Older than the window: not read.
        assert!(state
            .store
            .recent_tool_refusals("loupist-a", 11)
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn completed_research_questions_do_not_need_attention() {
        use crate::commands::tests::{chat, profile, seed_profile};
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let owner = "briefing-owner";
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        seed_profile(&state.store, &profile(owner, &workspace, 1));
        let mut briefing = chat("finished-briefing", owner, crate::commands::now_ms());
        briefing.messages.push(crate::test_fixtures::chat_message(
            "a1",
            ChatRole::Assistant,
            "Follow-up research\n1. What will inventory show?",
        ));
        state.store.create_chat(&briefing).unwrap();
        assert!(!collect(&state)
            .await
            .unwrap()
            .iter()
            .any(|row| row.kind == AttentionKind::Question));
    }

    #[tokio::test]
    async fn only_live_questions_in_existing_chats_need_an_answer() {
        use crate::chat::questions::{self, QuestionAnswer};
        use crate::commands::tests::{chat, profile, seed_profile};
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let owner = "live-question-owner";
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        seed_profile(&state.store, &profile(owner, &workspace, 1));
        let thread = "live-question-chat";
        state.store.create_chat(&chat(thread, owner, 1)).unwrap();
        let register = || questions::register("live-question", owner, Some(thread), None, 2);
        let listed = || async {
            collect(&state).await.unwrap().into_iter().any(|item| {
                item.kind == AttentionKind::Question && item.chat_id.as_deref() == Some(thread)
            })
        };
        let pending = register();
        assert!(listed().await);
        questions::answer(owner, "live-question", QuestionAnswer::Choice(0)).unwrap();
        assert!(!listed().await);
        drop(pending);
        let pending = register();
        drop(pending); // The run stopped or the wait timed out.
        assert!(!listed().await);
        let pending = register();
        crate::commands::records::delete_chat_session(&state, owner, thread, |_| Ok(())).unwrap();
        assert!(!listed().await);
        assert!(pending.await.is_err());
    }

    #[test]
    fn attention_identical_live_labels_keep_their_owner_request_target_and_outcome() {
        use crate::chat::{approvals::*, questions::*, waiting};
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let owners = ["attention-alpha", "attention-beta"];
        let mut approvals = Vec::new();
        let mut questions = Vec::new();
        for owner in owners {
            let workspace = temp.path().join(owner);
            std::fs::create_dir_all(&workspace).unwrap();
            crate::commands::tests::seed_profile(
                &state.store,
                &crate::commands::tests::profile(owner, &workspace, 1),
            );
            let thread = format!("chat-{owner}");
            state
                .store
                .create_chat(&crate::commands::tests::chat(&thread, owner, 1))
                .unwrap();
            let source = waiting::Source {
                epoch: Some(state.instance_id.clone()),
                owner: owner.into(),
                chat: Some(thread),
                run: Some(format!("run-{owner}")),
                message: Some(format!("answer-{owner}")),
                opening_task: None,
            };
            let requested_at_ms = crate::commands::now_ms();
            approvals.push(waiting::approval(
                source.clone(),
                ChatApproval {
                    request_id: format!("permit-{owner}"),
                    item_id: Some("step-1".into()),
                    connection_id: "custom-a".into(),
                    connection_name: "Filings".into(),
                    tool_name: "read".into(),
                    target: Some("Q3".into()),
                    state: ApprovalState::Waiting,
                    requested_at_ms,
                },
            ));
            questions.push(waiting::question(
                source,
                ChatQuestion {
                    request_id: format!("ask-{owner}"),
                    item_id: Some("step-2".into()),
                    question: "Which period?".into(),
                    options: vec![
                        ChatQuestionOption {
                            label: "Q3".into(),
                            description: None,
                        },
                        ChatQuestionOption {
                            label: "Q4".into(),
                            description: None,
                        },
                    ],
                    recommended: Some(0),
                    state: QuestionState::Waiting,
                    answer: None,
                    requested_at_ms,
                },
            ));
        }
        let before = projection::snapshot(&state).unwrap();
        assert_eq!(before.items.len(), 4);
        for owner in owners {
            let rows: Vec<_> = before
                .items
                .iter()
                .filter(|r| r.loupist_id == owner)
                .collect();
            assert_eq!(rows.len(), 2);
            assert!(rows.iter().all(
                |r| r.message_id.as_ref() == Some(&format!("answer-{owner}"))
                    && r.run_id.as_ref() == Some(&format!("run-{owner}"))
                    && r.expires_at_ms.is_some()
            ));
            let permit = rows.iter().find_map(|r| r.approval.as_ref()).unwrap();
            assert_eq!(permit.target.as_deref(), Some("Q3"));
            assert!(rows
                .iter()
                .any(|r| r.record_id == format!("ask-{owner}") && r.title == "Which period?"));
        }
        assert!(decide(owners[1], "permit-attention-alpha", ApprovalDecision::Deny).is_err());
        decide(owners[0], "permit-attention-alpha", ApprovalDecision::Deny).unwrap();
        answer(owners[1], "ask-attention-beta", QuestionAnswer::Choice(1)).unwrap();
        let submitted = approvals[0].try_recv().unwrap();
        assert_eq!(submitted.decision, ApprovalDecision::Deny);
        submitted.finish(true);
        assert_eq!(questions[1].try_recv().unwrap(), QuestionAnswer::Choice(1));
        let after = projection::snapshot(&state).unwrap();
        assert!(after.revision > before.revision);
        assert_eq!(after.items.len(), 2);
        assert!(after.resolved.iter().any(|r| r
            .item
            .approval
            .as_ref()
            .is_some_and(|q| q.state == ApprovalState::Declined)));
        assert!(after.resolved.iter().any(|r| r
            .item
            .question
            .as_ref()
            .is_some_and(|q| q.answer == Some(QuestionAnswer::Choice(1)))));
        assert!(decide(owners[0], "permit-attention-alpha", ApprovalDecision::Once).is_err());
        drop(approvals);
        drop(questions);
        let last = projection::snapshot(&state).unwrap();
        assert!(last.items.is_empty());
        assert_eq!(
            last.resolved
                .iter()
                .filter(|r| r.disposition == projection::Disposition::Expired)
                .count(),
            2
        );
    }

    #[test]
    fn attention_mutations_are_one_decision_at_the_displayed_revision() {
        use crate::chat::cards;
        use tauri::Manager;
        let temp = tempfile::tempdir().unwrap();
        let owner = "guarded-owner";
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(owner, &workspace, 1),
        );
        let ask = cards::prepare_ask(cards::AskInput {
            question: "Which period?".into(),
            options: vec!["Week".into(), "Month".into()],
            recommended: 0,
        })
        .unwrap();
        cards::place(&state, owner, Vec::new(), Some(ask.clone())).unwrap();
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(state);
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let app = app.handle().clone();
        let before = tauri::async_runtime::block_on(attention_list(app.state())).unwrap();
        let dismiss = || {
            attention_item_dismiss(
                webview.as_ref().window(),
                serde_json::from_value(serde_json::json!({
                    "kind":"ask","loupist_id":owner,"record_id":ask.id,
                    "snapshot_epoch":before.epoch,"snapshot_revision":before.revision
                }))
                .unwrap(),
                app.state(),
            )
        };
        let results = std::thread::scope(|scope| {
            let first = scope.spawn(dismiss);
            let second = scope.spawn(dismiss);
            [first.join().unwrap(), second.join().unwrap()]
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert!(results
            .iter()
            .any(|r| r.as_ref().is_err_and(|e| e.code == "conflict")));
        let after = results.into_iter().find_map(Result::ok).unwrap();
        assert!(after.revision > before.revision);
        assert!(!after.items.iter().any(|i| i.record_id == ask.id));
        assert!(after
            .resolved
            .iter()
            .any(|r| r.item.record_id == ask.id
                && r.disposition == projection::Disposition::Declined));
    }

    #[test]
    fn questions_rank_with_approvals() {
        let mut items = vec![
            item(AttentionKind::UnreadResults, 30, None),
            item(AttentionKind::Question, 20, None),
            item(AttentionKind::Approval, 10, None),
        ];
        sort_items(&mut items);
        let kinds: Vec<_> = items.iter().map(|item| item.kind).collect();
        assert_eq!(
            kinds,
            vec![
                AttentionKind::Question,
                AttentionKind::Approval,
                AttentionKind::UnreadResults
            ]
        );
    }

    #[test]
    fn previews_are_one_short_plain_line() {
        assert_eq!(preview("**Hanul**  margin\nfell"), "Hanul margin fell");
        let long = "a".repeat(80);
        assert_eq!(preview(&long).chars().count(), PREVIEW_CHARS);
    }

    /// A stored desktop setting with details off hides the reply. The same answer
    /// is previewed when details are on, and hidden again when the file cannot be read.
    #[test]
    fn hidden_details_omit_the_answer_even_when_the_reply_has_text() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path();
        let answer = "Hanul margin fell after the filing";
        assert!(!preview(answer).is_empty());
        assert_eq!(notification_body(root, answer), preview(answer));

        let mut settings = crate::briefings::desktop::ResidentSettings::default();
        settings.notifications.show_details = false;
        std::fs::write(
            root.join("briefings-settings.json"),
            serde_json::to_vec(&settings).unwrap(),
        )
        .unwrap();
        assert_eq!(notification_body(root, answer), "");

        settings.notifications.show_details = true;
        std::fs::write(
            root.join("briefings-settings.json"),
            serde_json::to_vec(&settings).unwrap(),
        )
        .unwrap();
        assert_eq!(notification_body(root, answer), preview(answer));

        std::fs::write(root.join("briefings-settings.json"), b"{").unwrap();
        assert_eq!(notification_body(root, answer), "");
    }

    #[tokio::test]
    async fn stalled_accounts_emit_single_deduplicated_attention_item_only_when_work_is_blocked() {
        use crate::knowledge::{
            Authorship, Coverage, CreateRecord, KnowledgeStore, RecordKind, RetainMaterial,
            RetainSource, Selector, SourceClass,
        };
        use crate::providers::status::{record, CredentialKind, Trigger};
        use crate::scheduled_tasks::types::{Schedule, TaskDraft, TaskStatus, TaskTarget};

        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temp.path().join("app"));
        // Projection observes a fixed backlog while the account changes.
        state.graph.shutdown().await.unwrap();
        crate::scoped_config::write_world_config(&state.artifacts.app_data_dir, |world| {
            world.model_profile_id = Some("openai/gpt-6-luna".into());
        })
        .unwrap();
        let auth_path = state.pi_agent_data_dir().unwrap().join("auth.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&auth_path).unwrap();
        std::fs::write(
            &auth_path,
            serde_json::to_vec(&serde_json::json!({
                "openai": {
                    "type": "oauth",
                    "access": "fixture-token",
                    "refresh": "fixture-refresh",
                    "expires": 1_900_000_000_000_u64
                },
                "anthropic": {"type": "api_key", "key": "fixture-key"}
            }))
            .unwrap(),
        )
        .unwrap();
        state
            .set_model_catalog(crate::providers::catalog::ModelCatalog {
                models: vec![
                    crate::providers::catalog::ConfiguredModel {
                        id: "openai/gpt-6-luna".into(),
                        name: "GPT-6 Luna".into(),
                        provider: "openai".into(),
                        model: "gpt-6-luna".into(),
                        input: vec!["text".into()],
                        reasoning: true,
                        context_window: 128_000,
                        max_tokens: 16_000,
                        thinking_levels: vec!["low".into(), "medium".into(), "high".into()],
                        thinking_level_map: Default::default(),
                        run_controls: vec![],
                    },
                    crate::providers::catalog::ConfiguredModel {
                        id: "anthropic/claude-haiku-5-5".into(),
                        name: "Claude Haiku 5.5".into(),
                        provider: "anthropic".into(),
                        model: "claude-haiku-5-5".into(),
                        input: vec!["text".into()],
                        reasoning: true,
                        context_window: 128_000,
                        max_tokens: 16_000,
                        thinking_levels: vec!["low".into(), "medium".into(), "high".into()],
                        thinking_level_map: Default::default(),
                        run_controls: vec![],
                    },
                ],
            })
            .unwrap();
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        record(
            &state,
            "anthropic",
            Trigger::Connected(CredentialKind::ApiKey),
        )
        .unwrap();

        for (provider, failure) in [
            ("openai", crate::domain::ChatFailureKind::NeedsReconnect),
            ("anthropic", crate::domain::ChatFailureKind::OutOfCredit),
        ] {
            record(&state, provider, Trigger::Failure(failure)).unwrap();
            assert!(current(&state)
                .unwrap()
                .items
                .iter()
                .all(|i| i.kind != AttentionKind::AccountAttention));
        }
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        record(
            &state,
            "anthropic",
            Trigger::Connected(CredentialKind::ApiKey),
        )
        .unwrap();

        let mut loupists = Vec::new();
        for name in ["alpha", "beta"] {
            let folder = temp.path().join(name);
            std::fs::create_dir_all(&folder).unwrap();
            let summary = crate::commands::loupist::create_folder_loupist(&state, &folder)
                .await
                .unwrap();
            let kstore = KnowledgeStore::for_loupist(state.store.clone(), &summary.id).unwrap();
            let settings = crate::knowledge::load_settings(
                &state.store.lock_loupist(&summary.id).unwrap(),
                &summary.id,
            )
            .unwrap();
            let source = kstore
                .create_record(CreateRecord {
                    loupist_id: summary.id.clone(),
                    kind: RecordKind::Source,
                    title: "Queued filing".into(),
                    at_ms: 100,
                })
                .unwrap();
            let retained = kstore
                .retain_source(RetainSource {
                    origin: None,
                    loupist_id: summary.id.clone(),
                    record_id: source.record_id,
                    expected_revision_id: None,
                    at_ms: 101,
                    source_id: None,
                    title: "Queued filing".into(),
                    source_class: SourceClass::PublisherDocument,
                    origin_locator: "https://example.test/filing".into(),
                    provider_identity: "fixture".into(),
                    authorship: Authorship::Publisher,
                    coverage: Coverage::IncludedFull,
                    origin_chat_id: None,
                    request_ref: None,
                    declared_digest: None,
                    publication_time: None,
                    material: Some(RetainMaterial {
                        media_type: "text/plain".into(),
                        role: crate::knowledge::RepresentationRole::Original,
                        document_id: "doc-1".into(),
                        parser_version: None,
                        parent_representation_id: None,
                        input_span_ids: Vec::new(),
                        bytes: b"Filing body".to_vec(),
                        selector: Selector::ByteRange { start: 0, end: 11 },
                        context_note: String::new(),
                    }),
                })
                .unwrap();
            let queued_job = kstore
                .transact(|write| {
                    write.enqueue_source_world(&summary.id, &retained, &settings, 102)
                })
                .unwrap();
            assert!(queued_job.is_some());
            loupists.push(summary.id);
        }

        let task = state
            .store
            .scheduled_task_create(
                &loupists[0],
                TaskDraft {
                    title: "Morning filings".into(),
                    prompt: "Check".into(),
                    schedule: Schedule::Interval { every_minutes: 15 },
                    target: TaskTarget::NewChat,
                    model_profile_id: "openai/gpt-6-luna".into(),
                    thinking_level: "high".into(),
                    run_options: Default::default(),
                    use_memory: false,
                    update_memory: false,
                    status: TaskStatus::Active,
                },
                105,
            )
            .unwrap();

        for ignored in [
            Trigger::Failure(crate::domain::ChatFailureKind::PlanNotEligible),
            Trigger::Disconnected(crate::providers::status::UsedBy {
                schedules: 1,
                ..Default::default()
            }),
        ] {
            record(&state, "openai", ignored).unwrap();
            assert!(current(&state)
                .unwrap()
                .items
                .iter()
                .all(|i| i.kind != AttentionKind::AccountAttention));
            record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        }
        // Fail openai (IncludedPlan) -> does not auto-failover to metered anthropic,
        // and both World queues + schedule produce ONE deduplicated global AccountAttention item.
        record(
            &state,
            "openai",
            Trigger::Failure(crate::domain::ChatFailureKind::NeedsReconnect),
        )
        .unwrap();
        let snap = current(&state).unwrap();
        let account_items: Vec<_> = snap
            .items
            .iter()
            .filter(|i| i.kind == AttentionKind::AccountAttention)
            .collect();
        assert_eq!(account_items.len(), 1);
        assert_eq!(account_items[0].scope, AttentionScope::Global);
        assert_eq!(account_items[0].record_id, "openai");
        assert_eq!(account_items[0].provider_id.as_deref(), Some("openai"));
        assert_eq!(
            account_items[0].account_issue,
            Some(AccountAttentionIssue::NeedsReconnect)
        );
        assert_eq!(account_items[0].count, Some(3));

        // Opting into fallback_providers AND pausing the openai schedule clears Needs you
        // (even while openai remains NeedsReconnect, because no work is stalled on it).
        state
            .store
            .scheduled_task_set_status(
                &loupists[0],
                &task.id,
                task.revision,
                TaskStatus::Paused,
                120,
            )
            .unwrap();
        crate::commands::knowledge::world_setup::set_world_defaults(
            &state,
            crate::commands::knowledge::world_setup::GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec!["anthropic".into()]),
            },
        )
        .unwrap();
        let fallback_snap = current(&state).unwrap();
        assert!(fallback_snap
            .items
            .iter()
            .all(|i| i.kind != AttentionKind::AccountAttention));

        // Removing fallback leaves work stalled again; reconnecting openai clears it.
        crate::commands::knowledge::world_setup::set_world_defaults(
            &state,
            crate::commands::knowledge::world_setup::GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec![]),
            },
        )
        .unwrap();
        assert_eq!(
            current(&state)
                .unwrap()
                .items
                .iter()
                .filter(|i| i.kind == AttentionKind::AccountAttention)
                .count(),
            1
        );
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        assert!(current(&state)
            .unwrap()
            .items
            .iter()
            .all(|i| i.kind != AttentionKind::AccountAttention));
    }

    #[tokio::test]
    async fn stalled_auto_schedule_on_google_antigravity_surfaces_in_needs_you() {
        use crate::providers::status::{record, CredentialKind, Trigger};
        use crate::scheduled_tasks::types::{Schedule, TaskDraft, TaskStatus, TaskTarget};

        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temp.path().join("app"));
        state.graph.shutdown().await.unwrap();
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        let runtime = state
            .artifacts
            .app_data_dir
            .join("official-clients/google-personal");
        std::fs::create_dir_all(&runtime).unwrap();
        let snapshot = runtime.join("connected-models.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&snapshot).unwrap();
        std::fs::write(
            &snapshot,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen","thinking_level_map":{"low":"low","medium":"medium","high":"high"}}]"#,
        )
        .unwrap();
        record(&state, google, Trigger::Connected(CredentialKind::Plan)).unwrap();

        let folder = temp.path().join("alpha");
        std::fs::create_dir_all(&folder).unwrap();
        let summary = crate::commands::loupist::create_folder_loupist(&state, &folder)
            .await
            .unwrap();
        state
            .store
            .scheduled_task_create(
                &summary.id,
                TaskDraft {
                    title: "Daily Antigravity scan".into(),
                    prompt: "Check".into(),
                    schedule: Schedule::Interval { every_minutes: 15 },
                    target: TaskTarget::NewChat,
                    model_profile_id: String::new(),
                    thinking_level: String::new(),
                    run_options: Default::default(),
                    use_memory: false,
                    update_memory: false,
                    status: TaskStatus::Active,
                },
                105,
            )
            .unwrap();

        // PlanLimit while connected-models.json is present surfaces the stalled Auto schedule.
        record(
            &state,
            google,
            Trigger::Failure(crate::domain::ChatFailureKind::PlanLimit),
        )
        .unwrap();
        let limit_snap = current(&state).unwrap();
        let limit_items: Vec<_> = limit_snap
            .items
            .iter()
            .filter(|i| i.kind == AttentionKind::AccountAttention)
            .collect();
        assert_eq!(limit_items.len(), 1);
        assert_eq!(limit_items[0].provider_id.as_deref(), Some(google));
        assert_eq!(limit_items[0].title, "Google Antigravity");
        assert_eq!(
            limit_items[0].account_issue,
            Some(AccountAttentionIssue::PlanLimit)
        );
        assert_eq!(limit_items[0].count, Some(1));

        // Removing `connected-models.json` while stored state is still Connected/PlanLimit
        // also surfaces NeedsReconnect in Needs you.
        std::fs::remove_file(&snapshot).unwrap();
        let invalidated_snap = current(&state).unwrap();
        let invalidated_items: Vec<_> = invalidated_snap
            .items
            .iter()
            .filter(|i| i.kind == AttentionKind::AccountAttention)
            .collect();
        assert_eq!(invalidated_items.len(), 1);
        assert_eq!(invalidated_items[0].provider_id.as_deref(), Some(google));
        assert_eq!(invalidated_items[0].title, "Google Antigravity");
        assert_eq!(
            invalidated_items[0].account_issue,
            Some(AccountAttentionIssue::NeedsReconnect)
        );
        assert_eq!(invalidated_items[0].count, Some(1));

        // NeedsReconnect stays surfaced after `invalidate_models` removes
        // `connected-models.json`.
        record(
            &state,
            google,
            Trigger::Failure(crate::domain::ChatFailureKind::NeedsReconnect),
        )
        .unwrap();
        let reconnect_snap = current(&state).unwrap();
        let reconnect_items: Vec<_> = reconnect_snap
            .items
            .iter()
            .filter(|i| i.kind == AttentionKind::AccountAttention)
            .collect();
        assert_eq!(reconnect_items.len(), 1);
        assert_eq!(reconnect_items[0].provider_id.as_deref(), Some(google));
        assert_eq!(reconnect_items[0].title, "Google Antigravity");
        assert_eq!(
            reconnect_items[0].account_issue,
            Some(AccountAttentionIssue::NeedsReconnect)
        );
        assert_eq!(reconnect_items[0].count, Some(1));

        // Reconnecting restores `connected-models.json` and clears Needs you.
        crate::fs::artifact_trust::ensure_private_regular_file(&snapshot).unwrap();
        std::fs::write(
            &snapshot,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen","thinking_level_map":{"low":"low","medium":"medium","high":"high"}}]"#,
        )
        .unwrap();
        record(&state, google, Trigger::Connected(CredentialKind::Plan)).unwrap();
        assert!(current(&state)
            .unwrap()
            .items
            .iter()
            .all(|i| i.kind != AttentionKind::AccountAttention));
    }
}
