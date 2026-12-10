//! Provider state (providers spec §3.1): Connected / Needs reconnect /
//! Disconnected, at most one notice, and what still uses an account. Rust
//! applies every transition and emits `provider-status`; the renderer never
//! sees provider text.
use std::{collections::BTreeMap, sync::OnceLock};

use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::{
    app::{AppState, CommandError},
    domain::ChatFailureKind,
    store::provider_status::ProviderStatusRecord,
};

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ProviderState {
    Connected,
    NeedsReconnect,
    Disconnected,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CredentialKind {
    Plan,
    ApiKey,
    Local,
    Custom,
    Environment,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BillingClass {
    IncludedPlan,
    Metered,
}

impl CredentialKind {
    /// Distinguishes included subscription/local plans from metered API/custom endpoints.
    pub const fn billing_class(self) -> BillingClass {
        match self {
            Self::Plan | Self::Local => BillingClass::IncludedPlan,
            Self::ApiKey | Self::Custom | Self::Environment | Self::None => BillingClass::Metered,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum NoticeKind {
    PlanLimit,
    PlanNotEligible,
    OutOfCredit,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ProviderNotice {
    pub kind: NoticeKind,
    pub at_ms: i64,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UsedBy {
    pub schedules: u32,
    pub chat_default: bool,
    pub world_models: u32,
}

impl UsedBy {
    pub fn is_empty(&self) -> bool {
        self.schedules == 0 && !self.chat_default && self.world_models == 0
    }
}

/// Rust-owned provider state: in the model catalog and the `provider-status` event.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ProviderStatusView {
    pub state: ProviderState,
    pub credential_kind: CredentialKind,
    pub notice: Option<ProviderNotice>,
    pub last_limit_at_ms: Option<i64>,
    pub connected_at_ms: Option<i64>,
    pub used_by: UsedBy,
}

impl ProviderStatusView {
    pub const DISCONNECTED: Self = Self {
        state: ProviderState::Disconnected,
        credential_kind: CredentialKind::None,
        notice: None,
        last_limit_at_ms: None,
        connected_at_ms: None,
        used_by: UsedBy {
            schedules: 0,
            chat_default: false,
            world_models: 0,
        },
    };

    /// The view before any stored state: a saved credential reads as connected.
    pub const fn from_credential(kind: CredentialKind) -> Self {
        match kind {
            CredentialKind::None => Self::DISCONNECTED,
            kind => Self {
                state: ProviderState::Connected,
                credential_kind: kind,
                notice: None,
                last_limit_at_ms: None,
                connected_at_ms: None,
                used_by: UsedBy {
                    schedules: 0,
                    chat_default: false,
                    world_models: 0,
                },
            },
        }
    }
}

/// One provider's stored state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderStatusRow {
    pub provider: String,
    pub credential_kind: CredentialKind,
    pub state: ProviderState,
    pub notice: Option<ProviderNotice>,
    pub last_limit_at_ms: Option<i64>,
    pub connected_at_ms: Option<i64>,
    pub updated_at_ms: i64,
    pub used_by: UsedBy,
    /// The model Auto last resolved to for this provider (W17.5).
    pub last_auto_model: Option<String>,
}

impl ProviderStatusRow {
    /// Whether a missing live credential or local model snapshot still holds
    /// this plan for reconnect instead of dropping it as disconnected.
    pub(super) fn reconnecting_plan(&self) -> bool {
        (self.state == ProviderState::NeedsReconnect
            && self.credential_kind == CredentialKind::Plan)
            || (self.provider == crate::commands::provider_runtimes::google::PROVIDER
                && matches!(
                    self.state,
                    ProviderState::Connected | ProviderState::NeedsReconnect
                ))
    }

    /// A connected account with no stored history yet.
    pub fn fresh(provider: &str, kind: CredentialKind, now: i64) -> Self {
        Self::new(provider, kind, now)
    }

    fn new(provider: &str, kind: CredentialKind, now: i64) -> Self {
        Self {
            provider: provider.to_owned(),
            credential_kind: kind,
            state: ProviderState::Connected,
            notice: None,
            last_limit_at_ms: None,
            connected_at_ms: None,
            updated_at_ms: now,
            used_by: UsedBy::default(),
            last_auto_model: None,
        }
    }

    /// Background work (World processing, method learning) waits on this account.
    pub fn holds_background_work(&self) -> bool {
        self.state == ProviderState::NeedsReconnect || self.notice.is_some()
    }

    fn same_state(&self, other: &Self) -> bool {
        self.credential_kind == other.credential_kind
            && self.state == other.state
            && self.notice == other.notice
            && self.last_limit_at_ms == other.last_limit_at_ms
            && self.connected_at_ms == other.connected_at_ms
            && self.used_by == other.used_by
    }
}

/// What happened on a provider's credential.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trigger {
    /// An OAuth or key connect succeeded.
    Connected(CredentialKind),
    /// A request on this credential failed with this kind.
    Failure(ChatFailureKind),
    /// A request on this credential went through.
    Success,
    /// The credential was removed; `used_by` is what still points at it.
    Disconnected(UsedBy),
}

/// The §3.1 table. Pure: `None` means no row (deleted or never stored).
pub fn transition(
    row: Option<ProviderStatusRow>,
    provider: &str,
    trigger: Trigger,
    now: i64,
) -> Option<ProviderStatusRow> {
    let with_notice = |row: Option<ProviderStatusRow>, kind: NoticeKind| {
        let mut next =
            row.unwrap_or_else(|| ProviderStatusRow::new(provider, CredentialKind::None, now));
        next.state = ProviderState::Connected;
        next.notice = Some(ProviderNotice { kind, at_ms: now });
        if kind == NoticeKind::PlanLimit {
            next.last_limit_at_ms = Some(now);
        }
        next.updated_at_ms = now;
        Some(next)
    };
    match trigger {
        Trigger::Connected(kind) => {
            let mut next = row.unwrap_or_else(|| ProviderStatusRow::new(provider, kind, now));
            next.credential_kind = kind;
            next.state = ProviderState::Connected;
            next.notice = None;
            next.connected_at_ms = Some(now);
            next.used_by = UsedBy::default();
            next.updated_at_ms = now;
            Some(next)
        }
        Trigger::Failure(ChatFailureKind::PlanLimit) => with_notice(row, NoticeKind::PlanLimit),
        Trigger::Failure(ChatFailureKind::PlanNotEligible) => {
            with_notice(row, NoticeKind::PlanNotEligible)
        }
        Trigger::Failure(ChatFailureKind::OutOfCredit) => with_notice(row, NoticeKind::OutOfCredit),
        Trigger::Failure(ChatFailureKind::NeedsReconnect) => {
            let default_kind = if provider == crate::commands::provider_runtimes::google::PROVIDER {
                CredentialKind::Plan
            } else {
                CredentialKind::None
            };
            let mut next =
                row.unwrap_or_else(|| ProviderStatusRow::new(provider, default_kind, now));
            if provider == crate::commands::provider_runtimes::google::PROVIDER
                && next.credential_kind == CredentialKind::None
            {
                next.credential_kind = CredentialKind::Plan;
            }
            next.state = ProviderState::NeedsReconnect;
            next.notice = None;
            next.updated_at_ms = now;
            Some(next)
        }
        // Rate limits, outages, a gone model and everything else leave the account as it is.
        Trigger::Failure(_) => row,
        Trigger::Success => row.map(|mut next| {
            if next.state != ProviderState::Connected || next.notice.is_some() {
                next.state = ProviderState::Connected;
                next.notice = None;
                next.updated_at_ms = now;
            }
            next
        }),
        Trigger::Disconnected(used_by) => {
            if used_by.is_empty() {
                return None;
            }
            let mut next =
                row.unwrap_or_else(|| ProviderStatusRow::new(provider, CredentialKind::None, now));
            next.credential_kind = CredentialKind::None;
            next.state = ProviderState::Disconnected;
            next.notice = None;
            next.connected_at_ms = None;
            next.used_by = used_by;
            next.updated_at_ms = now;
            Some(next)
        }
    }
}

/// The view from a stored row and the credential Pi holds right now.
pub fn view(row: Option<&ProviderStatusRow>, live: CredentialKind) -> ProviderStatusView {
    match (row, live) {
        (Some(row), CredentialKind::None) if row.state == ProviderState::Disconnected => {
            ProviderStatusView {
                state: ProviderState::Disconnected,
                credential_kind: CredentialKind::None,
                notice: None,
                last_limit_at_ms: row.last_limit_at_ms,
                connected_at_ms: None,
                used_by: row.used_by,
            }
        }
        (Some(row), CredentialKind::None) if row.reconnecting_plan() => ProviderStatusView {
            state: ProviderState::NeedsReconnect,
            credential_kind: CredentialKind::Plan,
            notice: None,
            last_limit_at_ms: row.last_limit_at_ms,
            connected_at_ms: row.connected_at_ms,
            used_by: row.used_by,
        },
        (_, CredentialKind::None) => ProviderStatusView::DISCONNECTED,
        (None, kind) => ProviderStatusView::from_credential(kind),
        (Some(row), kind) => ProviderStatusView {
            state: if row.state == ProviderState::Disconnected {
                ProviderState::Connected
            } else {
                row.state
            },
            credential_kind: kind,
            notice: row.notice,
            last_limit_at_ms: row.last_limit_at_ms,
            connected_at_ms: row.connected_at_ms,
            used_by: UsedBy::default(),
        },
    }
}

fn enum_text<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn enum_from<T: for<'de> Deserialize<'de>>(value: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(value.to_owned())).ok()
}

impl From<&ProviderStatusRow> for ProviderStatusRecord {
    fn from(row: &ProviderStatusRow) -> Self {
        Self {
            provider: row.provider.clone(),
            credential_kind: enum_text(&row.credential_kind),
            state: enum_text(&row.state),
            notice_kind: row.notice.map(|notice| enum_text(&notice.kind)),
            notice_at_ms: row.notice.map(|notice| notice.at_ms),
            last_limit_at_ms: row.last_limit_at_ms,
            connected_at_ms: row.connected_at_ms,
            updated_at_ms: row.updated_at_ms,
            used_by_json: serde_json::to_string(&row.used_by).unwrap_or_else(|_| "{}".into()),
            last_auto_model: row.last_auto_model.clone(),
        }
    }
}

impl ProviderStatusRow {
    /// A row that no longer parses reads as absent; the next transition replaces it.
    fn from_record(record: ProviderStatusRecord) -> Option<Self> {
        let notice = match (record.notice_kind.as_deref(), record.notice_at_ms) {
            (Some(kind), Some(at_ms)) => Some(ProviderNotice {
                kind: enum_from(kind)?,
                at_ms,
            }),
            _ => None,
        };
        Some(Self {
            credential_kind: enum_from(&record.credential_kind)?,
            state: enum_from(&record.state)?,
            notice,
            last_limit_at_ms: record.last_limit_at_ms,
            connected_at_ms: record.connected_at_ms,
            updated_at_ms: record.updated_at_ms,
            used_by: serde_json::from_str(&record.used_by_json).unwrap_or_default(),
            last_auto_model: record.last_auto_model,
            provider: record.provider,
        })
    }
}

fn map_store(error: crate::store::StoreError) -> CommandError {
    CommandError::internal(error.to_string())
}

pub fn load_all(state: &AppState) -> Result<BTreeMap<String, ProviderStatusRow>, CommandError> {
    Ok(state
        .store
        .provider_status_all()
        .map_err(map_store)?
        .into_iter()
        .filter_map(ProviderStatusRow::from_record)
        .map(|row| (row.provider.clone(), row))
        .collect())
}

/// The stored rows, read only; an unreadable table reads as none.
pub fn rows(store: &crate::store::SqliteStore) -> BTreeMap<String, ProviderStatusRow> {
    store
        .provider_status_all()
        .unwrap_or_default()
        .into_iter()
        .filter_map(ProviderStatusRow::from_record)
        .map(|row| (row.provider.clone(), row))
        .collect()
}

pub fn load(state: &AppState, provider: &str) -> Result<Option<ProviderStatusRow>, CommandError> {
    Ok(state
        .store
        .provider_status_get(provider)
        .map_err(map_store)?
        .and_then(ProviderStatusRow::from_record))
}

/// One transition of a provider's stored status, read and written in one
/// transaction that never touches Auto's remembered model.
fn update_row(
    store: &crate::store::SqliteStore,
    provider: &str,
    change: impl FnOnce(Option<ProviderStatusRow>) -> Option<ProviderStatusRow>,
) -> Result<(Option<ProviderStatusRow>, Option<ProviderStatusRow>), CommandError> {
    let mut before = None;
    let mut after = None;
    store
        .provider_status_transition(provider, |record| {
            before = record.and_then(ProviderStatusRow::from_record);
            after = change(before.clone());
            after.as_ref().map(ProviderStatusRecord::from)
        })
        .map_err(map_store)?;
    Ok((before, after))
}

/// The credential Pi holds for a built-in or custom provider, read without secrets.
pub fn live_credential_kind(state: &AppState, provider: &str) -> CredentialKind {
    match state.pi_agent_data_dir() {
        Ok(agent_dir) => credential_kind_in(&agent_dir, &state.artifacts.app_data_dir, provider),
        Err(_) => CredentialKind::None,
    }
}

fn credential_kind_in(
    agent_dir: &std::path::Path,
    app_data_dir: &std::path::Path,
    provider: &str,
) -> CredentialKind {
    if provider == crate::commands::provider_runtimes::google::PROVIDER {
        let connected =
            crate::commands::provider_runtimes::google::is_connected_in_app_dir(app_data_dir);
        return if connected {
            CredentialKind::Plan
        } else {
            CredentialKind::None
        };
    }
    if crate::providers::custom::is_custom_id(provider) {
        let saved = crate::providers::catalog::provider_credential_kind(agent_dir, provider)
            .ok()
            .flatten()
            .is_some();
        return match crate::providers::custom::find(agent_dir, provider) {
            Ok(Some(custom)) if saved => custom_kind(&custom.base_url),
            _ => CredentialKind::None,
        };
    }
    match crate::providers::catalog::provider_credential_kind(agent_dir, provider)
        .ok()
        .flatten()
        .as_deref()
    {
        Some("oauth") => CredentialKind::Plan,
        Some("api_key") => CredentialKind::ApiKey,
        Some("environment") => CredentialKind::Environment,
        _ => CredentialKind::None,
    }
}

/// A custom endpoint on this Mac reads as local; anything else as custom.
pub fn custom_kind(base_url: &str) -> CredentialKind {
    let local = reqwest::Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1"));
    if local {
        CredentialKind::Local
    } else {
        CredentialKind::Custom
    }
}

struct RecordOutcome {
    changed: bool,
    released: bool,
}

/// Applies one trigger, persists it and emits `provider-status` when the view changed.
pub fn record(state: &AppState, provider: &str, trigger: Trigger) -> Result<(), CommandError> {
    let outcome = record_in_detailed(
        &state.store,
        &state.pi_agent_data_dir()?,
        &state.artifacts.app_data_dir,
        provider,
        trigger,
    )?;
    if outcome.released {
        // Held World processing and method learning resume.
        state.graph.wake();
        state.scheduled.changed();
    } else if outcome.changed {
        state.scheduled.changed();
    }
    if outcome.changed {
        crate::commands::knowledge::follow_recommended_world_models_quietly(state);
        crate::commands::attention::invalidate(state);
    }
    Ok(())
}

/// `record` for host work that holds only the store and Pi's directory
/// (background inference). Returns whether held background work may resume.
pub fn record_in(
    store: &crate::store::SqliteStore,
    agent_dir: &std::path::Path,
    app_data_dir: &std::path::Path,
    provider: &str,
    trigger: Trigger,
) -> Result<bool, CommandError> {
    let outcome = record_in_detailed(store, agent_dir, app_data_dir, provider, trigger)?;
    if outcome.changed {
        crate::briefings::desktop::attention_changed();
    }
    Ok(outcome.released)
}

fn record_in_detailed(
    store: &crate::store::SqliteStore,
    agent_dir: &std::path::Path,
    app_data_dir: &std::path::Path,
    provider: &str,
    trigger: Trigger,
) -> Result<RecordOutcome, CommandError> {
    let now = crate::commands::now_ms();
    if matches!(trigger, Trigger::Connected(_)) {
        // A new credential may offer models the old one had lost.
        store.gone_models_clear(provider).map_err(map_store)?;
    }
    let had_cooldown = if matches!(
        trigger,
        Trigger::Success | Trigger::Connected(_) | Trigger::Disconnected(_)
    ) {
        let prev = rate_limit_until(store, provider, now).is_some();
        let _ = store.provider_cooldown_clear(provider);
        prev
    } else {
        false
    };
    match trigger {
        Trigger::Success | Trigger::Connected(_) => {
            let _ = store.provider_recovery_mark(provider, now);
        }
        Trigger::Failure(
            ChatFailureKind::PlanLimit
            | ChatFailureKind::OutOfCredit
            | ChatFailureKind::PlanNotEligible
            | ChatFailureKind::NeedsReconnect,
        ) => {
            let _ = store.provider_recovery_clear(provider);
        }
        Trigger::Failure(_) | Trigger::Disconnected(_) => {}
    }
    let (current, next) = update_row(store, provider, |current| {
        transition(current, provider, trigger, now)
    })?;
    let changed = match (&current, &next) {
        (None, None) => false,
        (Some(old), Some(new)) => !old.same_state(new),
        _ => true,
    };
    if changed {
        emit(
            provider,
            view(
                next.as_ref(),
                credential_kind_in(agent_dir, app_data_dir, provider),
            ),
        );
    }
    let was_held = current
        .as_ref()
        .is_some_and(ProviderStatusRow::holds_background_work)
        || had_cooldown;
    let now_held = next
        .as_ref()
        .is_some_and(ProviderStatusRow::holds_background_work);
    Ok(RecordOutcome {
        changed,
        released: was_held && !now_held,
    })
}

/// Chat and scheduled outcomes on one credential (`ChatEventSink` hook). The
/// turn already retried a gone model once; a second one is pruned too.
pub fn record_chat_outcome(
    state: &AppState,
    model: &crate::providers::catalog::ExecutionModelLock,
    failure: Option<ChatFailureKind>,
) {
    let provider = model.provider.as_str();
    let result = match failure {
        None => record(state, provider, Trigger::Success),
        Some(ChatFailureKind::ModelGone) => {
            crate::providers::auto::prune_gone(state, &model.profile_id);
            Ok(())
        }
        Some(kind) => record(state, provider, Trigger::Failure(kind)),
    };
    if result.is_err() {
        eprintln!("Loupist could not record a provider status change");
    }
}

fn live_used_by(state: &AppState) -> BTreeMap<String, UsedBy> {
    let mut map: BTreeMap<String, UsedBy> = BTreeMap::new();
    if let Ok(config) = crate::scoped_config::resolve(&state.artifacts.app_data_dir, None) {
        if let Some(id) = config
            .chat
            .model_profile_id
            .as_deref()
            .filter(|id| !crate::providers::auto::uses_default(id))
        {
            if let Some((provider, _)) = id.split_once('/') {
                map.entry(provider.to_owned()).or_default().chat_default = true;
            }
        }
    }
    let Ok(loupists) = state.store.list_loupists() else {
        return map;
    };
    for loupist in loupists {
        if let Ok(tasks) = state.store.scheduled_tasks_list_with_latest(&loupist.id) {
            for item in tasks {
                if item.task.status == crate::scheduled_tasks::types::TaskStatus::Completed {
                    continue;
                }
                if let Some((provider, _)) = item.task.model_profile_id.split_once('/') {
                    map.entry(provider.to_owned()).or_default().schedules += 1;
                }
            }
        }
        if let Ok(connection) = state.store.lock_loupist(&loupist.id) {
            if crate::knowledge::load_settings(&connection, &loupist.id)
                .is_ok_and(|settings| settings.enrichment_enabled && !settings.paused)
            {
                if let Ok(settings) = crate::knowledge::load_settings(&connection, &loupist.id) {
                    if let Some(provider) = settings
                        .helper_provider
                        .as_deref()
                        .filter(|p| !p.is_empty())
                    {
                        map.entry(provider.to_owned()).or_default().world_models += 1;
                    }
                }
            }
        }
    }
    map
}

/// Puts stored state on a catalog view: each provider's status and the
/// pending model notice. A credential saved before its row existed gets one
/// now, so every connected card has a "since" date.
pub fn decorate(
    state: &AppState,
    catalog: &mut crate::providers::catalog::ModelCatalogView,
) -> Result<BTreeMap<String, ProviderStatusRow>, CommandError> {
    let mut rows = load_all(state)?;
    // Personal-client models disappear on disconnect and when a reconnect attempt
    // invalidates `connected-models.json` before login finishes. Keep the account
    // card while the stored status is Disconnected or a reconnecting plan so
    // Settings and Needs you can still recover or remove it.
    let google = crate::commands::provider_runtimes::google::PROVIDER;
    if rows
        .get(google)
        .is_some_and(|row| row.state == ProviderState::Disconnected || row.reconnecting_plan())
        && !catalog
            .providers
            .iter()
            .any(|provider| provider.id == google)
    {
        catalog
            .providers
            .push(crate::providers::catalog::google_antigravity_provider_option(false));
    }
    let now = crate::commands::now_ms();
    let live_used = live_used_by(state);
    let fallback_info = crate::providers::world_defaults::WorldModels::load(state)
        .ok()
        .map(|models| models.resolve_recommended(None))
        .and_then(|res| {
            let from = res.fallback_from_label.or(res.fallback_from_provider)?;
            let to = res.model?.provider;
            Some((to, from))
        });
    let unsettled = |row: Option<&ProviderStatusRow>| {
        row.is_none_or(|row| {
            row.connected_at_ms.is_none() || row.state == ProviderState::Disconnected
        })
    };
    let mut settle = |id: &str, live: CredentialKind| {
        if !matches!(live, CredentialKind::None | CredentialKind::Environment)
            && unsettled(rows.get(id))
        {
            // Settle against the stored row, not this view's snapshot.
            let settled = update_row(&state.store, id, |current| {
                if !unsettled(current.as_ref()) {
                    return current;
                }
                let mut row = current.unwrap_or_else(|| ProviderStatusRow::new(id, live, now));
                row.credential_kind = live;
                if row.state == ProviderState::Disconnected {
                    row.state = ProviderState::Connected;
                    row.used_by = UsedBy::default();
                }
                row.connected_at_ms.get_or_insert(now);
                Some(row)
            });
            if let Ok((_, Some(row))) = settled {
                rows.insert(id.to_owned(), row);
            }
        }
        let mut status = view(rows.get(id), live);
        if status.state != ProviderState::Disconnected {
            status.used_by = live_used.get(id).copied().unwrap_or_default();
        }
        status
    };
    for option in &mut catalog.providers {
        option.status = settle(option.id, option.status.credential_kind);
        option.world_fallback_for = fallback_info
            .as_ref()
            .filter(|(to, _)| to == option.id)
            .map(|(_, from)| from.clone());
    }
    for custom in &mut catalog.custom_providers {
        custom.status = settle(&custom.id, custom.status.credential_kind);
    }
    catalog.model_notice = state
        .store
        .model_notice_get()
        .map_err(map_store)?
        .map(|notice| crate::providers::catalog::ModelNoticeView {
            id: notice.id,
            kind: notice.kind,
            model: notice.model,
        });
    Ok(rows)
}

/// One background attempt per this window while an account is held, so a plan
/// that recovered on its own clears its hold (providers spec §3.1).
pub const PROBE_WINDOW_MS: i64 = 30 * 60 * 1000;

/// Whether background work (World processing, method learning) may use a provider.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackgroundHold {
    Clear,
    /// Waits for the user (reconnect, or a plan that cannot be shared) or for
    /// the next back-off window.
    Held,
    /// Held, but this window's one probe attempt is still unclaimed.
    ProbeDue,
}

impl ProviderStatusRow {
    /// Notices that can clear without the user: a plan limit resets or credit
    /// is added.
    fn probe_may_clear(&self) -> bool {
        self.state == ProviderState::Connected
            && self.notice.is_some_and(|notice| {
                matches!(notice.kind, NoticeKind::PlanLimit | NoticeKind::OutOfCredit)
            })
    }
}

pub fn record_rate_limit(
    store: &crate::store::SqliteStore,
    provider: &str,
    retry_after_secs: Option<u32>,
    now: i64,
) -> Result<i64, CommandError> {
    let delay_override = retry_after_secs.map(|secs| i64::from(secs).saturating_mul(1000));
    store
        .provider_cooldown_record(provider, delay_override, now)
        .map_err(map_store)
}

pub fn rate_limit_until(
    store: &crate::store::SqliteStore,
    provider: &str,
    now: i64,
) -> Option<i64> {
    store
        .provider_cooldown_until(provider)
        .ok()
        .flatten()
        .filter(|until| *until > now)
}

pub fn background_hold(
    store: &crate::store::SqliteStore,
    provider: &str,
    now: i64,
) -> BackgroundHold {
    let cooling_down = rate_limit_until(store, provider, now).is_some();
    let Some(row) = store
        .provider_status_get(provider)
        .ok()
        .flatten()
        .and_then(ProviderStatusRow::from_record)
    else {
        return if cooling_down {
            BackgroundHold::Held
        } else {
            BackgroundHold::Clear
        };
    };
    if cooling_down {
        return BackgroundHold::Held;
    }
    if !row.holds_background_work() {
        return BackgroundHold::Clear;
    }
    if row.probe_may_clear() && probe_due_at(store, &row).is_ok_and(|due| due <= now) {
        BackgroundHold::ProbeDue
    } else {
        BackgroundHold::Held
    }
}

/// Claims this window's single probe; false when another caller already did.
pub fn claim_probe(store: &crate::store::SqliteStore, provider: &str, now: i64) -> bool {
    store
        .provider_probe_claim(provider, now, PROBE_WINDOW_MS)
        .unwrap_or(false)
}

/// A window starts when the notice was recorded or when the last probe ran.
fn probe_due_at(
    store: &crate::store::SqliteStore,
    row: &ProviderStatusRow,
) -> crate::store::StoreResult<i64> {
    let notice_at = row.notice.map_or(0, |notice| notice.at_ms);
    let probed_at = store.provider_probe_at(&row.provider)?.unwrap_or(notice_at);
    Ok(notice_at.max(probed_at).saturating_add(PROBE_WINDOW_MS))
}

/// The earliest time a background job may probe each limited account.
pub(crate) fn probe_windows(
    store: &crate::store::SqliteStore,
) -> crate::store::StoreResult<BTreeMap<String, (NoticeKind, i64)>> {
    let mut windows = BTreeMap::new();
    for row in store
        .provider_status_all()?
        .into_iter()
        .filter_map(ProviderStatusRow::from_record)
    {
        if let Some(notice) = row.notice.filter(|_| row.probe_may_clear()) {
            let due = probe_due_at(store, &row)?;
            let due = store
                .provider_cooldown_until(&row.provider)?
                .map_or(due, |until| until.max(due));
            windows.insert(row.provider, (notice.kind, due));
        }
    }
    Ok(windows)
}

/// Ready work was offered at the last admission check. Select each future
/// deadline before taking the minimum so overdue work cannot mask another wake.
pub fn next_background_wake_at(store: &crate::store::SqliteStore, checked_at: i64) -> Option<i64> {
    let windows = probe_windows(store).unwrap_or_default();
    windows
        .values()
        .map(|&(_, at)| at)
        .filter(|&at| at > checked_at)
        .chain(store.provider_cooldown_next_wake(checked_at).ok().flatten())
        .min()
}

/// What still points at a provider: schedules, the Chat default and the World
/// models users chose. A Recommended World model moves to another account.
pub fn used_by(state: &AppState, provider: &str) -> UsedBy {
    let prefix = format!("{provider}/");
    let mut used = UsedBy {
        chat_default: crate::scoped_config::resolve(&state.artifacts.app_data_dir, None)
            .ok()
            .and_then(|config| config.chat.model_profile_id)
            .is_some_and(|id| id.starts_with(&prefix)),
        ..UsedBy::default()
    };
    let Ok(loupists) = state.store.list_loupists() else {
        return used;
    };
    for loupist in loupists {
        if let Ok(tasks) = state.store.scheduled_tasks_list_with_latest(&loupist.id) {
            used.schedules += tasks
                .iter()
                .filter(|item| item.task.model_profile_id.starts_with(&prefix))
                .count() as u32;
        }
        if let Ok(connection) = state.store.lock_loupist(&loupist.id) {
            if crate::knowledge::load_settings(&connection, &loupist.id).is_ok_and(|settings| {
                settings.world_model_choice == crate::knowledge::WorldModelChoice::Chosen
                    && settings.helper_provider.as_deref() == Some(provider)
            }) {
                used.world_models += 1;
            }
        }
    }
    used
}

pub fn install(app: &tauri::AppHandle) {
    let _ = APP.set(app.clone());
}

/// A provider's new state (`crate::events::PROVIDER_STATUS`).
#[derive(Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "ProviderStatusEvent"))]
pub(crate) struct StatusEvent<'a> {
    pub provider: &'a str,
    pub status: ProviderStatusView,
}

fn emit(provider: &str, status: ProviderStatusView) {
    if let Some(app) = APP.get() {
        let _ = app.emit(
            crate::events::PROVIDER_STATUS,
            StatusEvent { provider, status },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connected(now: i64) -> Option<ProviderStatusRow> {
        transition(
            None,
            "openai",
            Trigger::Connected(CredentialKind::Plan),
            now,
        )
    }

    #[test]
    fn connect_sets_the_date_and_clears_any_notice() {
        let row = connected(10).unwrap();
        assert_eq!(row.state, ProviderState::Connected);
        assert_eq!(row.connected_at_ms, Some(10));
        let limited = transition(
            Some(row),
            "openai",
            Trigger::Failure(ChatFailureKind::PlanLimit),
            20,
        );
        let reconnected = transition(
            limited,
            "openai",
            Trigger::Connected(CredentialKind::ApiKey),
            30,
        )
        .unwrap();
        assert_eq!(reconnected.notice, None);
        assert_eq!(reconnected.credential_kind, CredentialKind::ApiKey);
        assert_eq!(reconnected.connected_at_ms, Some(30));
        // The dated "last reached its limit" note survives the reconnect.
        assert_eq!(reconnected.last_limit_at_ms, Some(20));
    }

    #[test]
    fn plan_limit_holds_background_work_until_a_request_goes_through() {
        let limited = transition(
            connected(1),
            "openai",
            Trigger::Failure(ChatFailureKind::PlanLimit),
            5,
        )
        .unwrap();
        assert_eq!(limited.state, ProviderState::Connected);
        assert_eq!(
            limited.notice,
            Some(ProviderNotice {
                kind: NoticeKind::PlanLimit,
                at_ms: 5
            })
        );
        assert_eq!(limited.last_limit_at_ms, Some(5));
        assert!(limited.holds_background_work());
        let cleared = transition(Some(limited), "openai", Trigger::Success, 9).unwrap();
        assert_eq!(cleared.notice, None);
        assert_eq!(cleared.last_limit_at_ms, Some(5));
        assert!(!cleared.holds_background_work());
    }

    #[test]
    fn each_failure_kind_follows_the_state_table() {
        for (kind, state, notice) in [
            (
                ChatFailureKind::PlanNotEligible,
                ProviderState::Connected,
                Some(NoticeKind::PlanNotEligible),
            ),
            (
                ChatFailureKind::OutOfCredit,
                ProviderState::Connected,
                Some(NoticeKind::OutOfCredit),
            ),
            (
                ChatFailureKind::NeedsReconnect,
                ProviderState::NeedsReconnect,
                None,
            ),
        ] {
            let next = transition(connected(1), "anthropic", Trigger::Failure(kind), 4).unwrap();
            assert_eq!(next.state, state, "{kind:?}");
            assert_eq!(next.notice.map(|notice| notice.kind), notice, "{kind:?}");
            assert!(next.holds_background_work(), "{kind:?}");
        }
        // Outages, short rate limits and a gone model leave the account unchanged.
        for kind in [
            ChatFailureKind::ProviderUnavailable,
            ChatFailureKind::RateLimited,
            ChatFailureKind::ModelGone,
            ChatFailureKind::Offline,
        ] {
            assert_eq!(
                transition(connected(1), "openai", Trigger::Failure(kind), 4),
                connected(1),
                "{kind:?}"
            );
            assert_eq!(transition(None, "openai", Trigger::Failure(kind), 4), None);
        }
        // A success on a credential that needed reconnecting means it works again.
        let reconnect = transition(
            connected(1),
            "openai",
            Trigger::Failure(ChatFailureKind::NeedsReconnect),
            2,
        );
        assert_eq!(
            transition(reconnect, "openai", Trigger::Success, 3)
                .unwrap()
                .state,
            ProviderState::Connected
        );
        assert_eq!(transition(None, "openai", Trigger::Success, 3), None);
    }

    #[test]
    fn disconnect_deletes_the_row_unless_something_still_uses_the_account() {
        assert_eq!(
            transition(
                connected(1),
                "openai",
                Trigger::Disconnected(UsedBy::default()),
                2
            ),
            None
        );
        let used = UsedBy {
            schedules: 2,
            chat_default: false,
            world_models: 1,
        };
        let kept = transition(connected(1), "openai", Trigger::Disconnected(used), 2).unwrap();
        assert_eq!(kept.state, ProviderState::Disconnected);
        assert_eq!(kept.credential_kind, CredentialKind::None);
        assert_eq!(kept.used_by, used);
        let shown = view(Some(&kept), CredentialKind::None);
        assert_eq!(shown.state, ProviderState::Disconnected);
        assert_eq!(shown.used_by.schedules, 2);
        // Connecting again turns it back into an ordinary connected account.
        let again = transition(
            Some(kept),
            "openai",
            Trigger::Connected(CredentialKind::Plan),
            3,
        );
        assert_eq!(again.unwrap().used_by, UsedBy::default());
    }

    #[test]
    fn the_view_follows_the_live_credential() {
        assert_eq!(
            view(None, CredentialKind::None),
            ProviderStatusView::DISCONNECTED
        );
        let fresh = view(None, CredentialKind::ApiKey);
        assert_eq!(fresh.state, ProviderState::Connected);
        assert_eq!(fresh.credential_kind, CredentialKind::ApiKey);
        let limited = transition(
            connected(1),
            "openai",
            Trigger::Failure(ChatFailureKind::PlanLimit),
            5,
        )
        .unwrap();
        let shown = view(Some(&limited), CredentialKind::Plan);
        assert_eq!(shown.notice.unwrap().kind, NoticeKind::PlanLimit);
        assert_eq!(shown.connected_at_ms, Some(1));
        // A stored row for a credential that is gone reads as disconnected.
        assert_eq!(
            view(Some(&limited), CredentialKind::None),
            ProviderStatusView::DISCONNECTED
        );
        let json = serde_json::to_value(shown).unwrap();
        assert_eq!(json["state"], "connected");
        assert_eq!(json["credential_kind"], "plan");
        assert_eq!(json["notice"]["kind"], "plan_limit");
        assert_eq!(json["notice"]["at_ms"], 5);
        assert_eq!(json["used_by"]["chat_default"], false);
    }

    #[test]
    fn chat_outcomes_hold_background_work_on_a_plan_limit_until_a_success() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        let lock = crate::providers::catalog::ExecutionModelLock {
            profile_id: "openai/gpt-6.1-sol".into(),
            name: "GPT-6.1 Sol".into(),
            provider: "openai".into(),
            model: "gpt-6.1-sol".into(),
            thinking_level: "medium".into(),
            run_options: BTreeMap::new(),
        };
        let held = |state: &AppState| {
            background_hold(&state.store, "openai", crate::commands::now_ms())
                != BackgroundHold::Clear
        };
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        record_chat_outcome(&state, &lock, Some(ChatFailureKind::PlanLimit));
        assert!(held(&state));
        let row = load(&state, "openai").unwrap().unwrap();
        assert_eq!(row.notice.unwrap().kind, NoticeKind::PlanLimit);
        // A rate limit or an outage neither holds nor releases anything.
        record_chat_outcome(&state, &lock, Some(ChatFailureKind::ProviderUnavailable));
        assert!(held(&state));
        record_chat_outcome(&state, &lock, None);
        assert!(!held(&state));
        assert_eq!(
            load(&state, "openai").unwrap().unwrap().last_limit_at_ms,
            row.last_limit_at_ms
        );
        // Nothing uses the account after a disconnect: the row goes away.
        record(
            &state,
            "openai",
            Trigger::Disconnected(used_by(&state, "openai")),
        )
        .unwrap();
        assert!(load(&state, "openai").unwrap().is_none());
    }

    #[test]
    fn a_held_plan_gets_one_background_probe_per_window_and_a_sign_in_to_fix_none() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        let store = &state.store;
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        record(
            &state,
            "openai",
            Trigger::Failure(ChatFailureKind::PlanLimit),
        )
        .unwrap();
        let limited_at = load(&state, "openai")
            .unwrap()
            .unwrap()
            .notice
            .unwrap()
            .at_ms;
        // The first window starts at the limit itself.
        assert_eq!(
            background_hold(store, "openai", limited_at),
            BackgroundHold::Held
        );
        assert_eq!(
            next_background_wake_at(store, limited_at),
            Some(limited_at + PROBE_WINDOW_MS)
        );
        let now = limited_at + PROBE_WINDOW_MS;
        assert_eq!(
            background_hold(store, "openai", now),
            BackgroundHold::ProbeDue
        );
        assert!(claim_probe(store, "openai", now));
        // The window's one attempt is spent, also for a concurrent caller.
        assert!(!claim_probe(store, "openai", now + 1));
        assert_eq!(
            background_hold(store, "openai", now + 1),
            BackgroundHold::Held
        );
        assert_eq!(
            next_background_wake_at(store, now),
            Some(now + PROBE_WINDOW_MS)
        );
        assert_eq!(
            background_hold(store, "openai", now + PROBE_WINDOW_MS),
            BackgroundHold::ProbeDue
        );
        // A sign-in to reconnect waits for the user; no probe can fix it.
        record(
            &state,
            "openai",
            Trigger::Failure(ChatFailureKind::NeedsReconnect),
        )
        .unwrap();
        assert_eq!(
            background_hold(store, "openai", now + 10 * PROBE_WINDOW_MS),
            BackgroundHold::Held
        );
        assert_eq!(next_background_wake_at(store, now), None);
    }

    #[test]
    fn rows_round_trip_through_the_store_record() {
        let mut row = transition(
            connected(1),
            "openai",
            Trigger::Failure(ChatFailureKind::OutOfCredit),
            4,
        )
        .unwrap();
        row.last_auto_model = Some("openai/gpt-6.1-sol".into());
        let record = ProviderStatusRecord::from(&row);
        assert_eq!(record.notice_kind.as_deref(), Some("out_of_credit"));
        assert_eq!(ProviderStatusRow::from_record(record), Some(row));
        assert_eq!(
            custom_kind("http://localhost:11434/v1"),
            CredentialKind::Local
        );
        assert_eq!(
            custom_kind("https://api.upstage.ai/v1"),
            CredentialKind::Custom
        );
    }

    #[tokio::test]
    async fn decorate_populates_isolated_inference_live_used_by_and_fallback_metadata() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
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
                        thinking_level_map: BTreeMap::new(),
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
                        thinking_level_map: BTreeMap::new(),
                        run_controls: vec![],
                    },
                ],
            })
            .unwrap();
        let workspace = root.path().join("alpha");
        std::fs::create_dir_all(&workspace).unwrap();
        let loupist = crate::commands::loupist::create_folder_loupist(&state, &workspace)
            .await
            .unwrap();
        let snap = crate::scoped_config::read_scope(
            &state.artifacts.app_data_dir,
            None,
            crate::scoped_config::ConfigScope::Global,
        )
        .unwrap();
        crate::scoped_config::update_scope(
            &state.artifacts.app_data_dir,
            None,
            &crate::scoped_config::ConfigUpdateRequest {
                scope: crate::scoped_config::ConfigScope::Global,
                expected_revision: snap.revision,
                set: crate::scoped_config::ConfigDocument {
                    chat: Some(crate::scoped_config::ChatConfig {
                        model_profile_id: Some("openai/gpt-6-luna".into()),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                unset: vec![],
            },
        )
        .unwrap();
        state
            .store
            .scheduled_task_create(
                &loupist.id,
                crate::scheduled_tasks::types::TaskDraft {
                    title: "Daily scan".into(),
                    prompt: "Scan".into(),
                    schedule: crate::scheduled_tasks::types::Schedule::Interval {
                        every_minutes: 10,
                    },
                    target: crate::scheduled_tasks::types::TaskTarget::NewChat,
                    model_profile_id: "anthropic/claude-haiku-5-5".into(),
                    thinking_level: "medium".into(),
                    run_options: BTreeMap::new(),
                    use_memory: false,
                    update_memory: false,
                    status: crate::scheduled_tasks::types::TaskStatus::Active,
                },
                10,
            )
            .unwrap();

        let catalog = state.model_catalog_view().unwrap();
        let openai = catalog.providers.iter().find(|p| p.id == "openai").unwrap();
        let anthropic = catalog
            .providers
            .iter()
            .find(|p| p.id == "anthropic")
            .unwrap();
        assert!(openai.supports_isolated_inference);
        assert!(openai.status.used_by.chat_default);
        assert_eq!(openai.status.used_by.world_models, 1);
        assert_eq!(anthropic.status.used_by.schedules, 1);
        assert_eq!(anthropic.world_fallback_for, None);

        crate::scoped_config::write_world_config(&state.artifacts.app_data_dir, |config| {
            config.fallback_providers = vec!["anthropic".into()]
        })
        .unwrap();
        record(
            &state,
            "openai",
            Trigger::Failure(ChatFailureKind::PlanLimit),
        )
        .unwrap();
        let after = state.model_catalog_view().unwrap();
        let anthropic_after = after
            .providers
            .iter()
            .find(|p| p.id == "anthropic")
            .unwrap();
        assert!(anthropic_after.world_fallback_for.is_some());
        state.graph.shutdown().await.unwrap();
    }

    #[test]
    fn reconnecting_google_antigravity_preserves_plan_status_after_model_snapshot_is_cleared() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        record(&state, google, Trigger::Connected(CredentialKind::Plan)).unwrap();
        record(
            &state,
            google,
            Trigger::Failure(ChatFailureKind::NeedsReconnect),
        )
        .unwrap();

        // No connected-models.json exists (as after `google::connect` calls `invalidate_models`).
        let row = load(&state, google).unwrap().unwrap();
        assert!(row.reconnecting_plan());
        let status_view = view(Some(&row), CredentialKind::None);
        assert_eq!(status_view.state, ProviderState::NeedsReconnect);
        assert_eq!(status_view.credential_kind, CredentialKind::Plan);
        assert_eq!(status_view.connected_at_ms, row.connected_at_ms);

        let catalog = state.model_catalog_view().unwrap();
        let option = catalog
            .providers
            .iter()
            .find(|option| option.id == google)
            .expect("Google Antigravity stays in catalog.providers while NeedsReconnect");
        assert_eq!(option.label, "Google Antigravity");
        assert_eq!(
            option.credential_source,
            crate::providers::catalog::CredentialSource::Missing
        );
        assert_eq!(option.status.state, ProviderState::NeedsReconnect);
        assert_eq!(option.status.credential_kind, CredentialKind::Plan);
    }

    #[test]
    fn connected_or_plan_limit_google_without_snapshot_holds_as_needs_reconnect() {
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        for with_plan_limit in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let state = AppState::for_test(root.path().join("app"));
            record(&state, google, Trigger::Connected(CredentialKind::Plan)).unwrap();
            if with_plan_limit {
                record(&state, google, Trigger::Failure(ChatFailureKind::PlanLimit)).unwrap();
            }

            let row = load(&state, google).unwrap().unwrap();
            assert_eq!(row.state, ProviderState::Connected);
            assert!(row.reconnecting_plan());
            let status_view = view(Some(&row), CredentialKind::None);
            assert_eq!(status_view.state, ProviderState::NeedsReconnect);
            assert_eq!(status_view.credential_kind, CredentialKind::Plan);
            assert_eq!(status_view.notice, None);
            assert_eq!(status_view.connected_at_ms, row.connected_at_ms);
            assert_eq!(status_view.last_limit_at_ms, row.last_limit_at_ms);

            let catalog = state.model_catalog_view().unwrap();
            let option = catalog
                .providers
                .iter()
                .find(|option| option.id == google)
                .expect("Google Antigravity stays in catalog.providers when snapshot is missing");
            assert_eq!(
                option.credential_source,
                crate::providers::catalog::CredentialSource::Missing
            );
            assert_eq!(option.status.state, ProviderState::NeedsReconnect);
            assert_eq!(option.status.credential_kind, CredentialKind::Plan);
        }

        // Explicitly disconnected Google row does not hold as a reconnecting plan.
        let disconnected = transition(
            transition(None, google, Trigger::Connected(CredentialKind::Plan), 1),
            google,
            Trigger::Disconnected(UsedBy {
                schedules: 1,
                chat_default: false,
                world_models: 0,
            }),
            2,
        )
        .unwrap();
        assert!(!disconnected.reconnecting_plan());
        assert_eq!(
            view(Some(&disconnected), CredentialKind::None).state,
            ProviderState::Disconnected
        );
    }
}
