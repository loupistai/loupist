use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use tauri::{ipc::Channel, State};
use uuid::Uuid;

use crate::{
    app::{AppState, CommandError},
    fs::artifact_trust::{
        create_private_directory, ensure_private_directory, ensure_private_regular_file,
        read_private_regular_file_bounded, ArtifactTrustError,
    },
    pi::support::{self as pi_support, SupportFailure},
    pi::PiSupportLaunchConfig,
    providers::catalog::{
        catalog_allows_authorization, provider_credential_from_environment,
        provider_credential_generation, provider_options, ConfiguredModel, ModelCatalogView,
        ModelProviderOption, ModelRunControl, ModelRunControlChoice,
    },
    providers::custom::{self, CustomProviderRequest},
    providers::status::{self, CredentialKind, Trigger},
    providers::support::{
        ManualEntry, PasteRule, ProviderSupportCoordinator, ProviderSupportLease,
    },
    web::{SearchCancel, SearchHits, SearchProviderId, WebError, WebSearchQuery, WebSource},
};

const PROVIDER_PROTOCOL: &str = "loupist-provider/1";
const MAX_RESULT_BYTES: u64 = 512 * 1024;
const MAX_API_KEY_BYTES: usize = 8 * 1024;
const SUPPORT_TIMEOUT: Duration = Duration::from_secs(30);
const OAUTH_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// The extension's paste prompt carries this title; any other UI request is refused.
const MANUAL_CODE_TITLE: &str = "loupist-provider/1:manual_code";
const MAX_USER_CODE_CHARS: usize = 32;
const PROVIDER_MODEL_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_PROVIDER_MODEL_CACHE_ENTRIES: usize = 32;

#[derive(Clone)]
pub(crate) struct ProviderModelDiscoveryCache {
    inner: Arc<Mutex<VecDeque<ProviderModelCacheEntry>>>,
    ttl: Duration,
    max_entries: usize,
}

struct ProviderModelCacheEntry {
    provider: String,
    credential_generation: String,
    refreshed_at: Instant,
}

impl Default for ProviderModelDiscoveryCache {
    fn default() -> Self {
        Self::with_limits(PROVIDER_MODEL_CACHE_TTL, MAX_PROVIDER_MODEL_CACHE_ENTRIES)
    }
}

impl ProviderModelDiscoveryCache {
    fn with_limits(ttl: Duration, max_entries: usize) -> Self {
        Self {
            inner: Arc::new(Mutex::new(VecDeque::new())),
            ttl,
            max_entries: max_entries.max(1),
        }
    }

    fn is_fresh(&self, provider: &str, credential_generation: &str) -> bool {
        self.is_fresh_at(provider, credential_generation, Instant::now())
    }

    fn is_fresh_at(&self, provider: &str, credential_generation: &str, now: Instant) -> bool {
        let mut entries = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        entries.retain(|entry| now.saturating_duration_since(entry.refreshed_at) < self.ttl);
        let Some(index) = entries.iter().position(|entry| entry.provider == provider) else {
            return false;
        };
        let entry = entries
            .remove(index)
            .expect("provider model cache index disappeared");
        if entry.credential_generation != credential_generation {
            return false;
        }
        entries.push_back(entry);
        true
    }

    fn record(&self, provider: &str, credential_generation: String) {
        self.record_at(provider, credential_generation, Instant::now());
    }

    fn record_at(&self, provider: &str, credential_generation: String, now: Instant) {
        let mut entries = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        entries.retain(|entry| {
            entry.provider != provider
                && now.saturating_duration_since(entry.refreshed_at) < self.ttl
        });
        while entries.len() >= self.max_entries {
            entries.pop_front();
        }
        entries.push_back(ProviderModelCacheEntry {
            provider: provider.to_owned(),
            credential_generation,
            refreshed_at: now,
        });
    }

    pub(crate) fn invalidate(&self, provider: &str) {
        let mut entries = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        entries.retain(|entry| entry.provider != provider);
    }
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ProviderModelsRequest {
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ProviderConnectionRequest {
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(deny_unknown_fields)]
pub struct ProviderConfigureRequest {
    pub provider: String,
    pub api_key: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub clear_saved_key: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProviderModelOption {
    pub id: String,
    pub name: String,
    pub reasoning: bool,
    pub context_window: u64,
    pub max_tokens: u64,
    pub input: Vec<String>,
    pub thinking_levels: Vec<String>,
    pub thinking_level_map: std::collections::BTreeMap<String, Option<String>>,
    #[serde(deserialize_with = "exact_run_controls")]
    pub run_controls: Vec<ModelRunControl>,
}

/// Run controls as the Pi extension reports them, checked exactly. The saved
/// model catalog (`ModelRunControl`) is read leniently, so a newer catalog
/// never stops an older Loupist from starting.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExactRunControl {
    id: String,
    label: String,
    default_choice: String,
    choices: Vec<ExactRunControlChoice>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExactRunControlChoice {
    id: String,
    label: String,
    description: String,
}

fn exact_run_controls<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<ModelRunControl>, D::Error> {
    Ok(Vec::<ExactRunControl>::deserialize(deserializer)?
        .into_iter()
        .map(|control| ModelRunControl {
            id: control.id,
            label: control.label,
            default_choice: control.default_choice,
            choices: control
                .choices
                .into_iter()
                .map(|choice| ModelRunControlChoice {
                    id: choice.id,
                    label: choice.label,
                    description: choice.description,
                })
                .collect(),
        })
        .collect())
}

/// One step of a browser or device sign-in, sent on `provider_connect`'s channel.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProviderConnectionEvent {
    /// `url` is the validated sign-in link, sent only when the browser could not open.
    OpeningBrowser {
        message: String,
        opened: bool,
        url: Option<String>,
    },
    Waiting {
        message: String,
    },
    Connected {
        message: String,
    },
    DeviceCode {
        user_code: String,
        verification_uri: String,
        expires_in_s: Option<u64>,
        browser_opened: bool,
    },
    /// Pi waits for the address the browser shows ("Browser didn't come back?").
    ManualEntry,
    Failed {
        reason: ConnectFailure,
    },
}

/// Why a sign-in ended without a credential; the renderer maps each to copy.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ConnectFailure {
    ChatgptConnectionRejected,
    PlanPermissionDeclined,
    PlanNotEligible,
    PortInUse,
    TimedOut,
    BrowserFailed,
    Offline,
    Denied,
    UnsupportedClient,
    Other,
}

impl ConnectFailure {
    fn from_extension(reason: &str) -> Self {
        serde_json::from_value(Value::String(reason.to_owned())).unwrap_or(Self::Other)
    }

    fn code(self) -> &'static str {
        match self {
            Self::ChatgptConnectionRejected => "chatgpt_connection_rejected",
            Self::PlanPermissionDeclined => "plan_permission_declined",
            Self::PlanNotEligible => "plan_not_eligible",
            Self::PortInUse => "port_in_use",
            Self::TimedOut => "timed_out",
            Self::BrowserFailed => "browser_failed",
            Self::Offline => "offline",
            Self::Denied => "denied",
            Self::UnsupportedClient => "unsupported_client",
            Self::Other => "other",
        }
    }
}

pub(crate) fn connect_failed(reason: ConnectFailure) -> CommandError {
    CommandError::new("provider_connect_failed", reason.code())
}

/// One running sign-in: its event channel, the paste channel into Pi and the
/// failure reason the extension reported.
struct OAuthSession<'a> {
    provider: &'a str,
    events: &'a Channel<ProviderConnectionEvent>,
    answers: tokio::sync::mpsc::UnboundedSender<crate::pi::support::UiAnswer>,
    failure: std::sync::Mutex<Option<ConnectFailure>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProviderResult {
    protocol: String,
    #[serde(rename = "type")]
    result_type: String,
    provider: String,
    models: Vec<Value>,
    #[serde(default)]
    dropped_endpoints: Vec<u32>,
    #[serde(default)]
    public_refresh_failed: bool,
    #[serde(default)]
    live_filtered: bool,
}

pub(crate) struct SupportFiles {
    pub(crate) directory: PathBuf,
    pub(crate) result: PathBuf,
    pub(crate) request: Option<PathBuf>,
}

impl Drop for SupportFiles {
    fn drop(&mut self) {
        if let Some(request) = &self.request {
            let _ = std::fs::remove_file(request);
        }
        let _ = std::fs::remove_file(&self.result);
        let _ = std::fs::remove_dir(&self.directory);
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn provider_models(
    request: ProviderModelsRequest,
    state: State<'_, AppState>,
) -> Result<ModelCatalogView, CommandError> {
    if request.provider == crate::commands::provider_runtimes::google::PROVIDER {
        crate::commands::provider_runtimes::google::refresh_models(&state).await?;
        update_google_world_models(&state);
        return state.model_catalog_view();
    }
    load_provider_models(&state, &request.provider).await
}

fn update_google_world_models(state: &AppState) {
    crate::commands::knowledge::follow_recommended_world_models_quietly(state);
    state.graph.wake();
}

/// App setup starts this once, alongside reads of the saved catalog.
pub(crate) async fn refresh_upgraded_models(state: &AppState, changed: impl Fn()) {
    if state.artifacts.pi.is_none() {
        return;
    }
    refresh_upgraded_models_through(state, changed, |provider, admission| async move {
        discover_provider_models(state, provider, &admission).await
    })
    .await;
}

async fn refresh_upgraded_models_through<F>(
    state: &AppState,
    changed: impl Fn(),
    discover: impl Fn(&'static str, ProviderSupportLease) -> F,
) where
    F: std::future::Future<Output = Result<ModelCatalogView, CommandError>>,
{
    for provider in provider_options()
        .into_iter()
        .filter(|option| option.oauth.is_some())
    {
        let result = async {
            if !needs_upgrade_rediscovery(state, provider.id)? {
                return Ok(false);
            }
            let admission = state.provider_support.acquire_upgrade_discovery().await?;
            // Settings or a credential change may have won admission first.
            if !needs_upgrade_rediscovery(state, provider.id)? {
                return Ok(false);
            }
            let result = discover(provider.id, admission).await;
            state.graph.wake();
            result.map(|_| true)
        }
        .await;
        match result {
            Ok(true) => changed(),
            Ok(false) => {}
            Err(error) if error.code == "plan_models_unavailable" => {
                eprintln!(
                    "Loupist could not read the {} plan model list after upgrading Pi",
                    provider.id
                );
            }
            Err(_) => eprintln!(
                "Loupist could not rediscover {} models after upgrading Pi",
                provider.id
            ),
        }
    }
}

fn needs_upgrade_rediscovery(state: &AppState, provider: &str) -> Result<bool, CommandError> {
    let agent_dir = state.pi_agent_data_dir()?;
    let kind = crate::providers::catalog::provider_credential_kind(&agent_dir, provider)?;
    Ok(kind.as_deref() == Some("oauth") && model_discovery_version_is_stale(state, provider)?)
}

fn model_discovery_version_is_stale(
    state: &AppState,
    provider: &str,
) -> Result<bool, CommandError> {
    let versions = state
        .store
        .model_discovery_versions()
        .map_err(crate::commands::map_store)?;
    Ok(versions.get(provider).map(String::as_str) != Some(crate::pi::PI_VERSION))
}

async fn load_provider_models(
    state: &AppState,
    provider: &str,
) -> Result<ModelCatalogView, CommandError> {
    loop {
        validate_connectable(state, provider)?;
        if let Some(catalog) = cached_provider_models(state, provider)? {
            return Ok(catalog);
        }
        let admission = state.provider_support.acquire_discovery().await?;
        // Another caller may have populated the cache while this one waited.
        // Recheck credentials too: disconnects and key changes have priority.
        validate_connectable(state, provider)?;
        if let Some(catalog) = cached_provider_models(state, provider)? {
            return Ok(catalog);
        }
        let result = discover_provider_models(state, provider, &admission).await;
        let preempted = admission.is_cancelled();
        drop(admission);
        state.graph.wake();
        if !preempted {
            return result;
        }
        // A sign-in cancelled this helper; retry against the new durable account.
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn provider_configure(
    request: ProviderConfigureRequest,
    state: State<'_, AppState>,
) -> Result<ModelCatalogView, CommandError> {
    let provider = provider_option(&request.provider)?;
    if !provider.api_key {
        return Err(CommandError::invalid(
            "this provider must be connected through its browser sign-in",
        ));
    }
    let api_key = request
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(api_key) = api_key {
        validate_api_key(api_key)?;
    }
    let mutates_credentials = api_key.is_some() || request.clear_saved_key;
    let _funding = if mutates_credentials {
        state.provider_support.changing_funding(&request.provider)?
    } else {
        None
    };
    let admission = if mutates_credentials {
        state.provider_support.acquire_mutation().await?
    } else {
        state.provider_support.acquire_discovery().await?
    };
    if mutates_credentials {
        // Invalidate before mutation: a support command can change its durable
        // credential authority even when its response or shutdown later fails.
        state.provider_model_cache.invalidate(&request.provider);
        let operation = if api_key.is_some() { "set" } else { "clear" };
        let result = run_support_command(
            &state,
            format!("/loupist-provider-api-key {} {operation}", request.provider),
            None,
            None,
            api_key.map(str::to_owned),
            &admission,
            None,
        )
        .await;
        state
            .artifacts
            .inference_pool
            .invalidate(&request.provider)
            .await;
        let result = result?;
        if result.result_type != "credential_updated" || result.provider != request.provider {
            return Err(CommandError::internal(
                "Pi returned the wrong credential update result",
            ));
        }
        record_status(
            &state,
            &request.provider,
            if api_key.is_some() {
                Trigger::Connected(CredentialKind::ApiKey)
            } else {
                Trigger::Disconnected(status::used_by(&state, &request.provider))
            },
        );
    }
    if request.clear_saved_key && api_key.is_none() {
        state.replace_provider_models(&request.provider, Vec::new())?;
        drop(admission);
        state.graph.wake();
        return state.model_catalog_view();
    }
    let result = discover_provider_models(&state, &request.provider, &admission).await;
    drop(admission);
    state.graph.wake();
    result
}

#[tauri::command(rename_all = "snake_case")]
pub async fn provider_connect(
    request: ProviderConnectionRequest,
    attempt_id: Option<String>,
    on_event: Channel<ProviderConnectionEvent>,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<ModelCatalogView, CommandError> {
    if request.provider == crate::commands::provider_runtimes::google::PROVIDER {
        let result = crate::commands::provider_runtimes::google::connect(
            &state,
            &on_event,
            attempt_id.as_deref(),
        )
        .await;
        // Google sign-in invalidates or replaces `connected-models.json` before
        // handshaking, so listeners must refresh even if a later stage fails.
        let _ = tauri::Emitter::emit(&app, crate::events::MODEL_CATALOG_CHANGED, ());
        update_google_world_models(&state);
        return result;
    }
    let provider = sign_in_option(&request.provider)?;
    let _funding = state.provider_support.changing_funding(&request.provider)?;
    let admission = state.provider_support.acquire_oauth().await?;

    // OAuth may replace durable authority before the support command reports
    // completion, so stale model discovery must become unreachable first.
    state.provider_model_cache.invalidate(&request.provider);

    let (answers, pasted) = tokio::sync::mpsc::unbounded_channel();
    let session = OAuthSession {
        provider: &request.provider,
        events: &on_event,
        answers,
        failure: std::sync::Mutex::new(None),
    };
    let mut language = crate::scoped_config::resolve(&state.artifacts.app_data_dir, None)
        .unwrap_or_default()
        .appearance
        .language;
    crate::agent_harness::interface::resolve_language(&mut language);
    let language = if language == "ko" { "ko" } else { "en" };
    let result = run_support_command(
        &state,
        format!("/loupist-provider-login {} {language}", request.provider),
        Some(&session),
        None,
        None,
        &admission,
        Some(pasted),
    )
    .await;
    // Only take focus back after a browser handoff. Escape/Cancel stays quiet.
    if state
        .provider_support
        .oauth_authorization_url(None)
        .is_some()
        && !matches!(&result, Err(error) if error.code == "cancelled")
    {
        crate::briefings::desktop::open(&app, None);
    }
    let reported = *session
        .failure
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = match result {
        Ok(result) => result,
        // Cancel and Escape end quietly: no error row.
        Err(error) if error.code == "cancelled" => return Err(error),
        Err(error) => {
            let reason = reported.or_else(|| {
                (error.message == "Pi provider setup timed out").then_some(ConnectFailure::TimedOut)
            });
            return match reason {
                Some(reason) => {
                    let _ = send_event(&on_event, ProviderConnectionEvent::Failed { reason });
                    Err(connect_failed(reason))
                }
                None => Err(error),
            };
        }
    };
    state
        .artifacts
        .inference_pool
        .invalidate(&request.provider)
        .await;
    if result.result_type != "credential_updated" || result.provider != request.provider {
        return Err(CommandError::internal("Pi returned the wrong OAuth result"));
    }
    record_status(
        &state,
        &request.provider,
        Trigger::Connected(CredentialKind::Plan),
    );
    notify_connected(&on_event, provider.label);
    let result = discover_provider_models(&state, &request.provider, &admission).await;
    drop(admission);
    state.graph.wake();
    result
}

#[tauri::command(rename_all = "snake_case")]
pub fn provider_connect_cancel(state: State<'_, AppState>, attempt_id: Option<String>) {
    state.provider_support.cancel_oauth(attempt_id.as_deref());
}

#[tauri::command(rename_all = "snake_case")]
pub async fn provider_connect_open_browser(
    state: State<'_, AppState>,
    attempt_id: Option<String>,
) -> Result<(), CommandError> {
    let coordinator = state.provider_support.clone();
    tokio::task::spawn_blocking(move || {
        reopen_sign_in_page(
            &coordinator,
            attempt_id.as_deref(),
            crate::web::external_browser::open,
        )
    })
    .await
    .map_err(|_| CommandError::internal("Opening the sign-in page failed"))?
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ProviderSubmitCodeRequest {
    pub value: String,
}

/// The paste fallback: Rust validates the address or code, then answers Pi's
/// waiting prompt. The value is never logged or stored.
#[tauri::command(rename_all = "snake_case")]
pub fn provider_connect_submit_code(
    request: ProviderSubmitCodeRequest,
    attempt_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    state
        .provider_support
        .submit_oauth_code(&request.value, attempt_id.as_deref())
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ProviderPageRequest {
    pub provider: String,
}

/// The provider's key page; the renderer sends a provider ID, never a URL.
pub(crate) fn console_url(provider: &str) -> Option<&'static str> {
    if let Some(preset) = crate::providers::manifest::preset(provider) {
        return Some(&preset.console_url);
    }
    crate::providers::manifest::offered()
        .find(|spec| spec.id == provider)
        .and_then(|spec| spec.console_url.as_deref())
}

/// Where a plan's usage is managed (the manifest's sign-in `usage_url`).
pub(crate) fn usage_url(provider: &str) -> Option<&'static str> {
    crate::providers::manifest::spec(provider)?
        .sign_in
        .as_ref()?
        .usage_url
        .as_deref()
}

fn open_fixed_page(url: Option<&'static str>) -> Result<(), CommandError> {
    let url = url.ok_or_else(|| CommandError::invalid("this provider has no page to open"))?;
    crate::web::external_browser::open(url)
        .map_err(|error| CommandError::internal(format!("The page could not open: {error}")))
}

#[tauri::command(rename_all = "snake_case")]
pub fn provider_open_console(request: ProviderPageRequest) -> Result<(), CommandError> {
    open_fixed_page(console_url(&request.provider))
}

#[tauri::command(rename_all = "snake_case")]
pub fn provider_open_usage(request: ProviderPageRequest) -> Result<(), CommandError> {
    open_fixed_page(usage_url(&request.provider))
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ModelNoticeAckRequest {
    pub id: String,
}

/// The "Now using …" line was shown (sent or dismissed); it does not return.
#[tauri::command(async, rename_all = "snake_case")]
pub fn model_notice_ack(
    request: ModelNoticeAckRequest,
    state: State<'_, AppState>,
) -> Result<ModelCatalogView, CommandError> {
    if request.id.is_empty() || request.id.len() > 64 {
        return Err(CommandError::invalid("model notice ID is invalid"));
    }
    state
        .store
        .model_notice_ack(&request.id)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    state.model_catalog_view()
}

/// Status writes never fail the connection change that caused them.
fn record_status(state: &AppState, provider: &str, trigger: Trigger) {
    if status::record(state, provider, trigger).is_err() {
        eprintln!("Loupist could not record a provider status change");
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn provider_disconnect<R: tauri::Runtime>(
    request: ProviderConnectionRequest,
    state: State<'_, AppState>,
    app: tauri::AppHandle<R>,
) -> Result<ModelCatalogView, CommandError> {
    if request.provider == crate::commands::provider_runtimes::google::PROVIDER {
        let catalog = crate::commands::provider_runtimes::google::forget(&state)?;
        update_google_world_models(&state);
        let _ = tauri::Emitter::emit(&app, crate::events::MODEL_CATALOG_CHANGED, ());
        return Ok(catalog);
    }
    validate_connectable(&state, &request.provider)?;
    let agent_dir = state.pi_agent_data_dir()?;
    // A Disconnected card's Remove: nothing is signed in, only the record stays.
    if provider_credential_generation(&agent_dir, &request.provider)?.is_none()
        && status::load(&state, &request.provider)?.is_some()
    {
        state
            .store
            .provider_status_delete(&request.provider)
            .map_err(|error| CommandError::internal(error.to_string()))?;
        return state.model_catalog_view();
    }
    let _funding = state.provider_support.changing_funding(&request.provider)?;
    let admission = state.provider_support.acquire_mutation().await?;
    state.provider_model_cache.invalidate(&request.provider);
    let result = run_support_command(
        &state,
        format!("/loupist-provider-logout {}", request.provider),
        None,
        None,
        None,
        &admission,
        None,
    )
    .await;
    state
        .artifacts
        .inference_pool
        .invalidate(&request.provider)
        .await;
    let result = result?;
    if result.result_type != "credential_updated" || result.provider != request.provider {
        return Err(CommandError::internal(
            "Pi returned the wrong logout result",
        ));
    }
    record_status(
        &state,
        &request.provider,
        Trigger::Disconnected(status::used_by(&state, &request.provider)),
    );
    state.replace_provider_models(&request.provider, Vec::new())?;
    drop(admission);
    // Recommended World models move to an account still connected.
    crate::commands::knowledge::follow_recommended_world_models_quietly(&state);
    crate::commands::attention::invalidate(&state);
    state.graph.wake();
    state.model_catalog_view()
}

/// Adds or edits a custom OpenAI- or Anthropic-compatible provider. A new
/// provider always stores a credential (a placeholder for a keyless local
/// server); an edit keeps the saved key unless a new one is given or the
/// address changed.
#[tauri::command(rename_all = "snake_case")]
pub async fn provider_custom_save(
    request: CustomProviderRequest,
    state: State<'_, AppState>,
) -> Result<ModelCatalogView, CommandError> {
    save_custom_provider(&state, request).await
}

/// The one save path for custom endpoints, local engines and the Upstage preset.
pub(crate) async fn save_custom_provider(
    state: &AppState,
    request: CustomProviderRequest,
) -> Result<ModelCatalogView, CommandError> {
    let agent_dir = state.pi_agent_data_dir()?;
    let provider = custom::prepare(&agent_dir, &request)?;
    let api_key = request
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(api_key) = api_key {
        validate_api_key(api_key)?;
    }
    let admission = state.provider_support.acquire_mutation().await?;
    state.provider_model_cache.invalidate(&provider.id);
    let previous = custom::find(&agent_dir, &provider.id)?;
    let key = custom_key_to_store(
        api_key,
        previous.as_ref().map(|previous| previous.base_url.as_str()),
        &provider.base_url,
        provider_credential_generation(&agent_dir, &provider.id)?.is_some(),
    );
    custom::write(&agent_dir, &provider)?;
    let needs_key = key.is_some();
    if let Some(key) = key {
        let stored = run_support_command(
            state,
            format!("/loupist-provider-api-key {} set", provider.id),
            None,
            None,
            Some(key.to_owned()),
            &admission,
            None,
        )
        .await
        .and_then(|result| {
            if result.result_type == "credential_updated" && result.provider == provider.id {
                Ok(())
            } else {
                Err(CommandError::internal(
                    "Pi returned the wrong credential update result",
                ))
            }
        });
        if let Err(error) = stored {
            // Leave no half-added provider behind.
            match previous {
                Some(previous) => custom::write(&agent_dir, &previous)?,
                None => custom::remove(&agent_dir, &provider.id)?,
            }
            return Err(error);
        }
    }
    if needs_key || previous.is_none() {
        record_status(
            state,
            &provider.id,
            Trigger::Connected(status::custom_kind(&provider.base_url)),
        );
    }
    let result = discover_provider_models(state, &provider.id, &admission).await;
    drop(admission);
    state.graph.wake();
    result
}

/// The key a custom endpoint save stores, or `None` to keep the saved one. A
/// key never follows the endpoint to a new address: a changed address without
/// a new key stores the keyless placeholder, so the user enters it again.
fn custom_key_to_store<'a>(
    api_key: Option<&'a str>,
    previous_base_url: Option<&str>,
    base_url: &str,
    has_saved_key: bool,
) -> Option<&'a str> {
    let moved = previous_base_url.is_some_and(|previous| previous != base_url);
    match api_key {
        Some(key) => Some(key),
        None if moved || !has_saved_key => Some(custom::NO_KEY),
        None => None,
    }
}

/// Signs a custom provider out of Pi, then deletes its entry and models.
#[tauri::command(rename_all = "snake_case")]
pub async fn provider_custom_remove(
    request: ProviderConnectionRequest,
    state: State<'_, AppState>,
) -> Result<ModelCatalogView, CommandError> {
    let agent_dir = state.pi_agent_data_dir()?;
    if custom::find(&agent_dir, &request.provider)?.is_none() {
        return Err(CommandError::not_found("Custom provider"));
    }
    let admission = state.provider_support.acquire_mutation().await?;
    state.provider_model_cache.invalidate(&request.provider);
    if provider_credential_generation(&agent_dir, &request.provider)?.is_some() {
        let result = run_support_command(
            &state,
            format!("/loupist-provider-logout {}", request.provider),
            None,
            None,
            None,
            &admission,
            None,
        )
        .await?;
        if result.result_type != "credential_updated" || result.provider != request.provider {
            return Err(CommandError::internal(
                "Pi returned the wrong logout result",
            ));
        }
    }
    remove_custom_provider_state(&state, &request.provider)?;
    drop(admission);
    crate::commands::knowledge::follow_recommended_world_models_quietly(&state);
    crate::commands::attention::invalidate(&state);
    state.graph.wake();
    state.model_catalog_view()
}

fn remove_custom_provider_state(state: &AppState, provider: &str) -> Result<(), CommandError> {
    custom::remove(&state.pi_agent_data_dir()?, provider)?;
    // A removed endpoint has no card, even when a saved model choice still
    // names it. Retaining a Disconnected row would resurrect a removed account.
    state
        .store
        .provider_status_delete(provider)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    state.replace_provider_models(provider, Vec::new())
}

fn provider_option(provider: &str) -> Result<ModelProviderOption, CommandError> {
    provider_options()
        .into_iter()
        .find(|option| option.id == provider)
        .ok_or_else(|| CommandError::invalid("unsupported Pi model provider"))
}

/// A provider the catalog offers a sign-in for; API-key providers have none.
fn sign_in_option(provider: &str) -> Result<ModelProviderOption, CommandError> {
    let option = provider_option(provider)?;
    if option.oauth.is_none() {
        return Err(CommandError::invalid(
            "provider does not support OAuth connection",
        ));
    }
    Ok(option)
}

async fn discover_provider_models(
    state: &AppState,
    provider: &str,
    admission: &ProviderSupportLease,
) -> Result<ModelCatalogView, CommandError> {
    discover_provider_models_through(state, provider, admission, |command| {
        run_support_command(
            state,
            command,
            None,
            provider_credential_from_environment(provider),
            None,
            admission,
            None,
        )
    })
    .await
}

async fn discover_provider_models_through<F>(
    state: &AppState,
    provider: &str,
    admission: &ProviderSupportLease,
    discover: impl FnOnce(String) -> F,
) -> Result<ModelCatalogView, CommandError>
where
    F: std::future::Future<Output = Result<ProviderResult, CommandError>>,
{
    let agent_data_dir = state.pi_agent_data_dir()?;
    let credential_generation = provider_credential_generation(&agent_data_dir, provider)?
        .ok_or_else(|| {
            CommandError::invalid("connect the provider before loading its Pi models")
        })?;
    // A queued load can reuse a preceding discovery. The upgrade pass uses
    // the durable version marker and only signals a reload after publishing.
    let read_only_auth = admission.is_upgrade_discovery();
    if !read_only_auth
        && state
            .provider_model_cache
            .is_fresh(provider, &credential_generation)
    {
        return state.model_catalog_view();
    }
    // A ChatGPT sign-in can list what the plan offers (`GET /v1/models`).
    let was_oauth = crate::providers::catalog::provider_credential_kind(&agent_data_dir, provider)?
        .as_deref()
        == Some("oauth");
    let live = crate::providers::manifest::spec(provider)
        .and_then(|spec| spec.sign_in.as_ref())
        .is_some_and(|sign_in| sign_in.live_models)
        && was_oauth;
    let refresh_public = was_oauth && model_discovery_version_is_stale(state, provider)?;
    if admission.is_cancelled() {
        return Err(provider_operation_cancelled());
    }
    let result = discover(format!(
        "/loupist-provider-models {provider}{}{}{}",
        if live { " --live" } else { "" },
        if refresh_public {
            " --refresh-public"
        } else {
            ""
        },
        if read_only_auth {
            " --read-only-auth"
        } else {
            ""
        },
    ))
    .await
    .and_then(|result| {
        if result.result_type != "models" || result.provider != provider {
            return Err(CommandError::internal(
                "Pi returned the wrong provider catalog",
            ));
        }
        if result.public_refresh_failed {
            eprintln!("Loupist could not refresh the public catalog for {provider}");
        }
        Ok(result)
    });
    if read_only_auth && live && !result.as_ref().is_ok_and(|result| result.live_filtered) {
        if admission.is_cancelled() {
            return Err(provider_operation_cancelled());
        }
        return Err(CommandError::new(
            "plan_models_unavailable",
            "The plan model list was unavailable. The saved model list was kept.",
        ));
    }
    // A completed failed attempt (including an unreachable pi.dev) should
    // cost one launch only. Leave it pending if a credential change preempted us.
    if refresh_public && !admission.is_cancelled() {
        state
            .store
            .record_model_discovery_version(provider, crate::pi::PI_VERSION)
            .map_err(crate::commands::map_store)?;
    }
    let models = discovered_models(result?);
    publish_discovered_provider_models(
        state,
        provider,
        models,
        &credential_generation,
        was_oauth,
        admission,
    )?;
    state.model_catalog_view()
}

fn publish_discovered_provider_models(
    state: &AppState,
    provider: &str,
    models: Vec<ConfiguredModel>,
    initial_generation: &str,
    was_oauth: bool,
    admission: &ProviderSupportLease,
) -> Result<(), CommandError> {
    let agent_data_dir = state.pi_agent_data_dir()?;
    let current_generation = provider_credential_generation(&agent_data_dir, provider)?;
    // The support lease excludes host credential mutations. Pi persists OAuth
    // refresh (including a rotated refresh token) before returning auth. Adopt
    // that durable generation so a successful discovery is usable immediately.
    let remains_oauth =
        crate::providers::catalog::provider_credential_kind(&agent_data_dir, provider)?.as_deref()
            == Some("oauth");
    let expected = if was_oauth && remains_oauth {
        current_generation.as_deref().unwrap_or(initial_generation)
    } else {
        initial_generation
    };
    publish_provider_models(
        state,
        provider,
        models,
        expected,
        current_generation.as_deref(),
        admission,
    )
}

fn publish_provider_models(
    state: &AppState,
    provider: &str,
    models: Vec<ConfiguredModel>,
    expected_generation: &str,
    current_generation: Option<&str>,
    admission: &ProviderSupportLease,
) -> Result<(), CommandError> {
    if admission.is_cancelled() {
        return Err(provider_operation_cancelled());
    }
    if current_generation != Some(expected_generation) {
        return Err(CommandError::conflict(
            "Provider credentials changed while loading models. Reload the provider's models.",
        ));
    }
    // A model the provider answered 404 for stays out, even when Pi's bundled
    // catalog still lists it, until the provider is connected again.
    let gone = state
        .store
        .gone_models(provider)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    let models: Vec<_> = models
        .into_iter()
        .filter(|model| !gone.contains(&model.id))
        .collect();
    if models.is_empty() {
        return Err(CommandError::internal(
            "Pi returned no usable provider models. The saved model list was kept.",
        ));
    }
    state.replace_provider_models(provider, models)?;
    crate::commands::knowledge::follow_recommended_world_models(state)?;
    state
        .provider_model_cache
        .record(provider, expected_generation.to_owned());
    Ok(())
}

fn cached_provider_models(
    state: &AppState,
    provider: &str,
) -> Result<Option<ModelCatalogView>, CommandError> {
    let agent_data_dir = state.pi_agent_data_dir()?;
    let Some(credential_generation) = provider_credential_generation(&agent_data_dir, provider)?
    else {
        state.provider_model_cache.invalidate(provider);
        return Ok(None);
    };
    if state
        .provider_model_cache
        .is_fresh(provider, &credential_generation)
    {
        return state.model_catalog_view().map(Some);
    }
    Ok(None)
}

fn discovered_models(result: ProviderResult) -> Vec<ConfiguredModel> {
    let provider = result.provider.as_str();
    for index in result.dropped_endpoints {
        eprintln!("Loupist skipped Pi model row {index} for {provider}: untrusted endpoint");
    }
    let mut ids = HashSet::new();
    result
        .models
        .into_iter()
        .enumerate()
        .filter_map(|(index, row)| {
            // Never log raw catalog fields, even when a row contains an unexpected field.
            let parsed = serde_json::from_value(row)
                .map_err(|_| CommandError::invalid("invalid model row"))
                .and_then(|row| configured_model(provider, row));
            match parsed {
                Ok(model) if ids.insert(model.id.clone()) => Some(model),
                _ => {
                    eprintln!(
                        "Loupist skipped invalid Pi model row {} for {provider}",
                        index + 1
                    );
                    None
                }
            }
        })
        .collect()
}

fn configured_model(
    provider: &str,
    model: ProviderModelOption,
) -> Result<ConfiguredModel, CommandError> {
    let configured = ConfiguredModel {
        id: format!("{provider}/{}", model.id),
        name: model.name,
        provider: provider.to_owned(),
        model: model.id,
        input: model.input,
        reasoning: model.reasoning,
        context_window: model.context_window,
        max_tokens: model.max_tokens,
        thinking_levels: model.thinking_levels,
        thinking_level_map: model.thinking_level_map,
        run_controls: model.run_controls,
    };
    configured.validate()?;
    Ok(configured)
}

fn validate_provider(provider: &str) -> Result<(), CommandError> {
    if provider_options()
        .iter()
        .any(|option| option.id == provider)
    {
        Ok(())
    } else {
        Err(CommandError::invalid("unsupported Pi model provider"))
    }
}

/// A built-in provider, or a custom provider the user has added.
fn validate_connectable(state: &AppState, provider: &str) -> Result<(), CommandError> {
    if validate_provider(provider).is_ok()
        || (custom::is_custom_id(provider)
            && custom::find(&state.pi_agent_data_dir()?, provider)?.is_some())
    {
        Ok(())
    } else {
        Err(CommandError::invalid("unsupported Pi model provider"))
    }
}

fn validate_api_key(api_key: &str) -> Result<(), CommandError> {
    if api_key.is_empty()
        || api_key.len() > MAX_API_KEY_BYTES
        || api_key.chars().any(char::is_control)
    {
        return Err(CommandError::invalid("API key is invalid"));
    }
    Ok(())
}

async fn run_support_command(
    state: &AppState,
    command: String,
    oauth: Option<&OAuthSession<'_>>,
    provider_credential: Option<(String, String)>,
    mutation_api_key: Option<String>,
    admission: &ProviderSupportLease,
    answers: Option<tokio::sync::mpsc::UnboundedReceiver<crate::pi::support::UiAnswer>>,
) -> Result<ProviderResult, CommandError> {
    if admission.is_cancelled() {
        return Err(provider_operation_cancelled());
    }
    let pi = state
        .artifacts
        .pi
        .as_ref()
        .ok_or_else(|| CommandError::unavailable("pi"))?;
    let files = create_support_files(&state.artifacts.app_data_dir)?;
    let launch = PiSupportLaunchConfig {
        executable: pi.executable.clone(),
        runtime_dir: pi.runtime_dir.clone(),
        extension: pi.provider_extension.clone(),
        agent_data_dir: state.pi_agent_data_dir()?,
        private_working_dir: files.directory.clone(),
        lease_dir: state.artifacts.process_lease_dir.clone(),
        result_file: files.result.clone(),
        request_file: None,
        provider_credential,
        mutation_api_key,
    };
    let outcome = pi_support::run(
        launch,
        &command,
        if oauth.is_some() {
            OAUTH_TIMEOUT
        } else {
            SUPPORT_TIMEOUT
        },
        admission.cancelled(),
        |payload| {
            if let Some(request) = manual_code_request(payload) {
                let session = oauth.ok_or_else(|| {
                    CommandError::internal("unexpected sign-in prompt outside a sign-in")
                })?;
                return accept_manual_code_request(session, admission, request);
            }
            if let Some(event) = provider_event(payload)? {
                handle_provider_event(event, oauth, admission)?;
            }
            Ok(())
        },
        || {
            pi_support::result_ready(&files.result, None)
                .map_err(|_| CommandError::internal("Pi provider result is invalid"))
        },
        answers,
    )
    .await;
    if outcome.shutdown.is_err() {
        admission.mark_shutdown_failed();
    }
    outcome.result.map_err(|error| match error {
        SupportFailure::Operation(error) => error,
        SupportFailure::Launch(error) | SupportFailure::Dispatch(error) => {
            CommandError::internal(error.to_string())
        }
        SupportFailure::CancelledBeforeDispatch | SupportFailure::Cancelled => {
            provider_operation_cancelled()
        }
        SupportFailure::Timeout => CommandError::internal("Pi provider setup timed out"),
        SupportFailure::ExtensionFailed | SupportFailure::Rejected | SupportFailure::Stopped
            if oauth.is_some() =>
        {
            let boundary = match error {
                SupportFailure::ExtensionFailed => "extension_failed",
                SupportFailure::Rejected => "rpc_rejected",
                _ => "worker_stopped",
            };
            eprintln!("Loupist sign-in helper ended: {boundary}");
            connect_failed(ConnectFailure::Other)
        }
        _ => CommandError::internal("Pi provider setup failed"),
    })?;
    outcome
        .shutdown
        .map_err(|error| CommandError::internal(error.to_string()))?;
    if admission.is_cancelled() {
        return Err(provider_operation_cancelled());
    }
    read_support_result(&files.result)
}

/// Pi's `manual_code` prompt, raised by the extension as `ctx.ui.input`.
fn manual_code_request(payload: &Value) -> Option<String> {
    (payload.get("type").and_then(Value::as_str) == Some("extension_ui_request")
        && payload.get("method").and_then(Value::as_str) == Some("input")
        && payload.get("title").and_then(Value::as_str) == Some(MANUAL_CODE_TITLE))
    .then(|| payload.get("id").and_then(Value::as_str).map(str::to_owned))
    .flatten()
    .filter(|id| !id.is_empty() && id.len() <= 128 && !id.chars().any(char::is_control))
}

fn accept_manual_code_request(
    session: &OAuthSession<'_>,
    admission: &ProviderSupportLease,
    request_id: String,
) -> Result<(), CommandError> {
    // A flow without a paste rule (a device code) waits for its own completion.
    let Some(rule) = PasteRule::for_provider(session.provider) else {
        return Ok(());
    };
    admission.set_manual_entry(ManualEntry {
        request_id,
        rule,
        responder: session.answers.clone(),
    })?;
    send_event(session.events, ProviderConnectionEvent::ManualEntry)
}

fn provider_operation_cancelled() -> CommandError {
    CommandError::new("cancelled", "Provider operation was cancelled.")
}

fn create_support_files(app_data_dir: &Path) -> Result<SupportFiles, CommandError> {
    let root = app_data_dir.join("provider-support");
    ensure_private_directory(&root).map_err(|error| CommandError::internal(error.to_string()))?;
    let directory = root.join(Uuid::new_v4().simple().to_string());
    create_private_directory(&directory)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    let files = SupportFiles {
        result: directory.join("result.json"),
        directory,
        request: None,
    };
    ensure_private_regular_file(&files.result)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    Ok(files)
}

/// Startup recovery, before any support operation can own one of these files.
/// Unlink only our two known files in UUID directories; never follow a symlink.
pub(crate) fn cleanup_support_files(app_data_dir: &Path) -> std::io::Result<()> {
    let root = app_data_dir.join("provider-support");
    let entries = match std::fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    // A forged root cannot redirect cleanup outside the private app directory.
    if !std::fs::symlink_metadata(&root)?.file_type().is_dir() {
        return Err(std::io::Error::other("invalid provider support directory"));
    }
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.len() != 32
            || !name.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !entry.file_type()?.is_dir()
        {
            continue;
        }
        for file in ["request.json", "result.json"] {
            match std::fs::remove_file(entry.path().join(file)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        // Preserve unexpected contents, rather than recursively deleting them.
        match std::fs::remove_dir(entry.path()) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::DirectoryNotEmpty => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub(crate) fn create_search_support_files(
    app_data_dir: &Path,
) -> Result<SupportFiles, CommandError> {
    let mut files = create_support_files(app_data_dir)?;
    let request = files.directory.join("request.json");
    files.request = Some(request);
    ensure_private_regular_file(files.request.as_ref().unwrap())
        .map_err(|error| CommandError::internal(error.to_string()))?;
    Ok(files)
}

fn read_support_result(path: &Path) -> Result<ProviderResult, CommandError> {
    ensure_private_regular_file(path).map_err(|error| CommandError::internal(error.to_string()))?;
    let encoded =
        read_private_regular_file_bounded(path, MAX_RESULT_BYTES).map_err(|error| match error {
            ArtifactTrustError::Oversized => {
                CommandError::internal("Pi provider result is too large")
            }
            ArtifactTrustError::Untrusted => {
                CommandError::internal("Pi provider result is invalid")
            }
            ArtifactTrustError::Io(error) => CommandError::internal(error.to_string()),
        })?;
    let result: ProviderResult = serde_json::from_slice(&encoded)
        .map_err(|_| CommandError::internal("Pi provider result is invalid"))?;
    if result.protocol != PROVIDER_PROTOCOL {
        return Err(CommandError::internal("Pi provider protocol is invalid"));
    }
    Ok(result)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NativeSearchFileResult {
    protocol: String,
    #[serde(rename = "type")]
    result_type: String,
    provider: String,
    status: String,
    #[serde(default)]
    sources: Vec<NativeSearchSource>,
    model: Option<String>,
    #[serde(rename = "requestId")]
    _request_id: Option<String>,
    usage: Option<NativeSearchUsage>,
    #[serde(rename = "searchRequestCount")]
    search_request_count: Option<u32>,
    error_kind: Option<String>,
    retry_after_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NativeSearchSource {
    title: String,
    url: String,
    snippet: Option<String>,
    #[serde(rename = "publishedAt")]
    published_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NativeSearchUsage {
    #[serde(rename = "inputTokens")]
    _input_tokens: Option<u32>,
    #[serde(rename = "outputTokens")]
    _output_tokens: Option<u32>,
    #[serde(rename = "totalTokens")]
    _total_tokens: Option<u32>,
    #[serde(rename = "searchRequests")]
    search_requests: Option<u32>,
}

fn write_search_request(
    path: &Path,
    provider: SearchProviderId,
    query: &WebSearchQuery,
) -> Result<(), WebError> {
    let mut body = serde_json::json!({
        "protocol": PROVIDER_PROTOCOL,
        "type": "search",
        "provider": provider.as_str(),
        "query": query.query,
        "limit": query.limit,
        "include_domains": query.include_domains,
        "exclude_domains": query.exclude_domains,
    });
    if let Some(recency) = query.recency {
        body["recency"] = Value::String(
            match recency {
                crate::web::WebRecency::Day => "day",
                crate::web::WebRecency::Week => "week",
                crate::web::WebRecency::Month => "month",
                crate::web::WebRecency::Year => "year",
            }
            .into(),
        );
    }
    let encoded = serde_json::to_vec(&body).map_err(|_| WebError::InvalidProviderResponse)?;
    if encoded.len() as u64 > MAX_RESULT_BYTES {
        return Err(WebError::InvalidProviderResponse);
    }
    std::fs::write(path, encoded).map_err(|_| WebError::Provider)?;
    Ok(())
}

fn read_native_search_result(path: &Path) -> Result<NativeSearchFileResult, WebError> {
    let encoded = read_native_search_result_bytes(path)?;
    let result: NativeSearchFileResult = serde_json::from_slice(&encoded).map_err(|error| {
        WebError::ProviderMessage(format!(
            "web provider result {}",
            native_search_schema_failure(&encoded, &error)
        ))
    })?;
    if result.protocol != PROVIDER_PROTOCOL || result.result_type != "search" {
        return Err(WebError::ProviderMessage(
            "web provider result used an unsupported protocol".into(),
        ));
    }
    Ok(result)
}

fn read_native_search_result_bytes(path: &Path) -> Result<Vec<u8>, WebError> {
    read_private_regular_file_bounded(path, MAX_RESULT_BYTES).map_err(|error| {
        WebError::ProviderMessage(
            match error {
                ArtifactTrustError::Oversized => {
                    "web provider result exceeded its protocol size limit"
                }
                ArtifactTrustError::Untrusted => "web provider result file was invalid",
                ArtifactTrustError::Io(_) => "web provider result file was unavailable",
            }
            .into(),
        )
    })
}

fn native_search_result_to_hits(
    provider: SearchProviderId,
    result: NativeSearchFileResult,
) -> Result<SearchHits, WebError> {
    if result.protocol != PROVIDER_PROTOCOL || result.result_type != "search" {
        return Err(WebError::InvalidProviderResponse);
    }
    if result.provider != provider.as_str() {
        return Err(WebError::ProviderMessage(
            "web provider result named a different provider".into(),
        ));
    }
    if result.status != "ok" {
        return Err(native_search_error(&result));
    }
    let search_request_count = result.search_request_count.or(result
        .usage
        .as_ref()
        .and_then(|usage| usage.search_requests));
    let sources = result
        .sources
        .into_iter()
        .map(|source| {
            crate::web::web_source(
                crate::web::source_title(Some(&source.title), &source.url),
                source.url,
                source.snippet.unwrap_or_default(),
                source.published_at,
            )
        })
        .collect::<Vec<WebSource>>();
    Ok(SearchHits {
        sources,
        model: result.model,
        search_request_count,
    })
}

fn native_search_schema_failure(encoded: &[u8], error: &serde_json::Error) -> &'static str {
    if encoded.is_empty() {
        return "file was empty";
    }
    if error.is_eof() {
        return "JSON ended before the result was complete";
    }
    if std::str::from_utf8(encoded).is_err() {
        return "was not UTF-8 protocol JSON";
    }
    let Ok(Value::Object(root)) = serde_json::from_slice::<Value>(encoded) else {
        return "was not valid protocol JSON";
    };
    let root_fields = [
        "protocol",
        "type",
        "provider",
        "status",
        "sources",
        "model",
        "requestId",
        "usage",
        "searchRequestCount",
        "error_kind",
        "retry_after_ms",
    ];
    if root.keys().any(|key| !root_fields.contains(&key.as_str())) {
        return "contained an unexpected top-level field";
    }
    if root
        .get("sources")
        .and_then(Value::as_array)
        .is_some_and(|sources| {
            sources.iter().any(|source| {
                source.as_object().is_some_and(|source| {
                    source.keys().any(|key| {
                        !["title", "url", "snippet", "publishedAt"].contains(&key.as_str())
                    })
                })
            })
        })
    {
        return "contained an unexpected source field";
    }
    if root
        .get("usage")
        .and_then(Value::as_object)
        .is_some_and(|usage| {
            usage.keys().any(|key| {
                ![
                    "inputTokens",
                    "outputTokens",
                    "totalTokens",
                    "searchRequests",
                ]
                .contains(&key.as_str())
            })
        })
    {
        return "contained an unexpected usage field";
    }
    let detail = error.to_string();
    if detail.contains("missing field") {
        "was missing a required protocol field"
    } else if detail.contains("invalid type") {
        "contained an invalid protocol field type"
    } else if detail.contains("invalid value") {
        "contained an invalid protocol field value"
    } else {
        "did not match its protocol schema"
    }
}

fn native_search_error(result: &NativeSearchFileResult) -> WebError {
    match result.error_kind.as_deref() {
        Some("unavailable") => WebError::ProviderUnavailable,
        Some("rate_limited") => WebError::RateLimited {
            retry_after: result.retry_after_ms.map(Duration::from_millis),
        },
        Some("timeout") => WebError::Timeout,
        Some("cancelled") => WebError::Cancelled,
        Some("malformed") => {
            WebError::ProviderMessage("web provider returned malformed search data".into())
        }
        Some("no_search_tool") => {
            WebError::ProviderMessage("web provider completed without running hosted search".into())
        }
        Some("transport") => WebError::Transport,
        _ => WebError::Provider,
    }
}

fn search_support_result_ready(result: &Path) -> Result<bool, WebError> {
    let encoded = read_native_search_result_bytes(result)?;
    if encoded.is_empty() {
        return Ok(false);
    }
    let Ok(result) = serde_json::from_slice::<NativeSearchFileResult>(&encoded) else {
        return Ok(false);
    };
    Ok(result.protocol == PROVIDER_PROTOCOL && result.result_type == "search")
}

pub async fn run_native_web_search(
    state: &AppState,
    provider: SearchProviderId,
    query: &WebSearchQuery,
    remaining: Duration,
    cancel: &SearchCancel,
) -> Result<SearchHits, WebError> {
    if !provider.is_native() {
        return Err(WebError::ProviderUnavailable);
    }
    if cancel.is_cancelled() {
        return Err(WebError::Cancelled);
    }
    let _admission = state
        .provider_support
        .try_acquire_search()
        .map_err(|_| WebError::ProviderUnavailable)?;
    let pi = state
        .artifacts
        .pi
        .as_ref()
        .ok_or(WebError::ProviderUnavailable)?;
    let files = create_search_support_files(&state.artifacts.app_data_dir)
        .map_err(|_| WebError::Provider)?;
    let request = files.request.as_ref().ok_or(WebError::Provider)?;
    write_search_request(request, provider, query)?;
    let launch = PiSupportLaunchConfig {
        executable: pi.executable.clone(),
        runtime_dir: pi.runtime_dir.clone(),
        extension: pi.provider_extension.clone(),
        agent_data_dir: state.pi_agent_data_dir().map_err(|_| WebError::Provider)?,
        private_working_dir: files.directory.clone(),
        lease_dir: state.artifacts.process_lease_dir.clone(),
        result_file: files.result.clone(),
        request_file: files.request.clone(),
        provider_credential: None,
        mutation_api_key: None,
    };
    let outcome = pi_support::run(
        launch,
        "/loupist-provider-search",
        remaining,
        cancel.cancelled(),
        |_| Ok::<_, WebError>(()),
        || search_support_result_ready(&files.result),
        None,
    )
    .await;
    if outcome.shutdown.is_err() {
        _admission.mark_shutdown_failed();
    }
    outcome.result.map_err(|error| match error {
        SupportFailure::CancelledBeforeDispatch | SupportFailure::Cancelled => WebError::Cancelled,
        SupportFailure::Timeout => WebError::Timeout,
        SupportFailure::ExtensionFailed => WebError::ProviderMessage(
            "web search extension failed before producing a result".into(),
        ),
        SupportFailure::Operation(error) => error,
        _ => WebError::Provider,
    })?;
    outcome.shutdown.map_err(|_| WebError::Provider)?;
    native_search_result_to_hits(provider, read_native_search_result(&files.result)?)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ExtensionProviderEvent {
    AuthorizationUrl {
        url: String,
        #[serde(default)]
        instructions: Option<String>,
    },
    DeviceCode {
        user_code: String,
        verification_uri: String,
        #[serde(default)]
        expires_in_s: Option<u64>,
    },
    Connected {
        message: String,
    },
    Progress {
        message: String,
    },
    Failed {
        reason: String,
        token_error: Option<String>,
        http_status: Option<u16>,
        socket_error: Option<String>,
        device_stage: Option<String>,
    },
}

fn provider_event(payload: &Value) -> Result<Option<ExtensionProviderEvent>, CommandError> {
    if payload.get("type").and_then(Value::as_str) != Some("extension_ui_request")
        || payload.get("method").and_then(Value::as_str) != Some("notify")
    {
        return Ok(None);
    }
    let Some(message) = payload.get("message").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(encoded) = message.strip_prefix(&format!("{PROVIDER_PROTOCOL}:")) else {
        return Ok(None);
    };
    serde_json::from_str(encoded)
        .map(Some)
        .map_err(|_| CommandError::internal("Pi provider event is invalid"))
}

// Stop the real packaged support command at the first authorization event.
// It has no credential, token exchange, browser launch, or production profile.
#[cfg(all(windows, feature = "windows-distribution"))]
pub(crate) async fn check_bundled_chatgpt_callback(
    launch: PiSupportLaunchConfig,
) -> Result<(), String> {
    enum Probe {
        AuthorizationReady,
        InvalidEvent,
        CallbackUnavailable,
        ProviderFailed,
    }

    let coordinator = crate::providers::support::ProviderSupportCoordinator::default();
    let admission = coordinator
        .acquire_oauth()
        .await
        .map_err(|_| "ChatGPT support admission failed")?;
    if !matches!(coordinator.acquire_oauth().await, Err(error) if error.code == "conflict") {
        return Err("ChatGPT support admitted a second login".into());
    }
    let outcome = pi_support::run(
        launch,
        "/loupist-provider-login openai en",
        Duration::from_secs(45),
        admission.cancelled(),
        |payload| match provider_event(payload).map_err(|_| Probe::InvalidEvent)? {
            Some(ExtensionProviderEvent::AuthorizationUrl { url, .. }) => {
                present_sign_in_page(&admission, &url, |_| false)
                    .map_err(|_| Probe::InvalidEvent)?;
                coordinator.cancel_oauth(None);
                Err(Probe::AuthorizationReady)
            }
            Some(ExtensionProviderEvent::Failed { reason, .. }) => {
                Err(if reason == "port_in_use" {
                    Probe::CallbackUnavailable
                } else {
                    Probe::ProviderFailed
                })
            }
            _ => Ok(()),
        },
        || Ok(false),
        None,
    )
    .await;
    outcome
        .shutdown
        .map_err(|_| "ChatGPT support shutdown failed")?;
    let failure = match outcome.result {
        Err(SupportFailure::Operation(Probe::AuthorizationReady)) => {
            if !admission.is_cancelled() {
                return Err("ChatGPT support did not cancel the active login".into());
            }
            drop(admission);
            coordinator
                .acquire_oauth()
                .await
                .map_err(|_| "ChatGPT support did not release the login")?;
            println!("Installed ChatGPT support passed: authorization, duplicate rejection and cancellation");
            return Ok(());
        }
        Err(SupportFailure::Operation(Probe::InvalidEvent)) => "invalid_event",
        Err(SupportFailure::Operation(Probe::CallbackUnavailable)) => "callback_unavailable",
        Err(SupportFailure::Operation(Probe::ProviderFailed)) => "provider_failed",
        Err(SupportFailure::Launch(_)) => "launch_failed",
        Err(SupportFailure::Dispatch(_)) => "rpc_dispatch_failed",
        Err(SupportFailure::ExtensionFailed) => "extension_failed",
        Err(SupportFailure::Rejected) => "rpc_rejected",
        Err(SupportFailure::Stopped) => "worker_stopped",
        Err(SupportFailure::Timeout) => "timed_out",
        _ => "unexpected_completion",
    };
    Err(format!("Installed ChatGPT support failed: {failure}"))
}

// The extension protocol is untrusted. Never interpolate its raw strings into logs.
fn token_error_for_log(code: &str) -> &str {
    match code {
        "invalid_grant"
        | "invalid_client"
        | "invalid_request"
        | "invalid_scope"
        | "access_denied"
        | "unauthorized_client"
        | "unsupported_grant_type"
        | "invalid_target"
        | "server_error"
        | "temporarily_unavailable"
        | "subscription_sharing_user_not_eligible"
        | "not_eligible" => code,
        _ => "unknown",
    }
}

fn valid_user_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= MAX_USER_CODE_CHARS
        && code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Records the sign-in page on the lease and opens it, exactly as Pi wrote it
/// (Pi names Loupist on OpenAI's page from `agentName`). A browser that cannot
/// open does not end the sign-in: the renderer offers the link to copy.
fn present_sign_in_page(
    admission: &ProviderSupportLease,
    url: &str,
    open_browser: impl FnOnce(&str) -> bool,
) -> Result<bool, CommandError> {
    validate_authorization_url(url)?;
    admission.set_oauth_authorization_url(url.to_owned())?;
    Ok(open_browser(url))
}

fn handle_provider_event(
    event: ExtensionProviderEvent,
    oauth: Option<&OAuthSession<'_>>,
    admission: &ProviderSupportLease,
) -> Result<(), CommandError> {
    handle_provider_event_with_browser(event, oauth, admission, |url| {
        cfg!(test) || crate::web::external_browser::open(url).is_ok()
    })
}

fn handle_provider_event_with_browser(
    event: ExtensionProviderEvent,
    oauth: Option<&OAuthSession<'_>>,
    admission: &ProviderSupportLease,
    open_browser: impl FnOnce(&str) -> bool,
) -> Result<(), CommandError> {
    match event {
        ExtensionProviderEvent::AuthorizationUrl { url, instructions } => {
            let _ = instructions;
            let session = oauth
                .ok_or_else(|| CommandError::internal("unexpected OAuth authorization event"))?;
            let opened = present_sign_in_page(admission, &url, open_browser)?;
            send_event(
                session.events,
                ProviderConnectionEvent::OpeningBrowser {
                    message: "Continue in your browser to finish signing in.".into(),
                    opened,
                    url: (!opened).then_some(url),
                },
            )
        }
        ExtensionProviderEvent::DeviceCode {
            user_code,
            verification_uri,
            expires_in_s,
        } => {
            let session =
                oauth.ok_or_else(|| CommandError::internal("unexpected device sign-in event"))?;
            if !valid_user_code(&user_code) {
                return Err(CommandError::internal("Pi returned an invalid device code"));
            }
            let browser_opened = present_sign_in_page(admission, &verification_uri, open_browser)?;
            send_event(
                session.events,
                ProviderConnectionEvent::DeviceCode {
                    user_code,
                    verification_uri,
                    browser_opened,
                    expires_in_s: expires_in_s.filter(|seconds| *seconds <= 24 * 60 * 60),
                },
            )
        }
        ExtensionProviderEvent::Failed {
            reason,
            token_error,
            http_status,
            socket_error,
            device_stage,
        } => {
            if let (Some(code), Some(status @ 100..=599)) = (token_error, http_status) {
                eprintln!(
                    "Loupist ChatGPT token exchange failed: HTTP {status}, error={}",
                    token_error_for_log(&code)
                );
            }
            if let (Some(stage @ ("authorization" | "token_polling")), Some(status @ 100..=599)) =
                (device_stage.as_deref(), http_status)
            {
                eprintln!("Loupist SuperGrok sign-in failed: stage={stage}, HTTP {status}");
            }
            let reason = ConnectFailure::from_extension(&reason);
            if reason == ConnectFailure::PortInUse {
                let code = match socket_error.as_deref() {
                    Some("EADDRINUSE") => "EADDRINUSE",
                    Some("EADDRNOTAVAIL") => "EADDRNOTAVAIL",
                    Some("EACCES") => "EACCES",
                    Some("EPERM") => "EPERM",
                    _ => "unknown",
                };
                eprintln!("Loupist sign-in callback could not listen: {code}");
            }
            if let Some(session) = oauth {
                *session
                    .failure
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(reason);
            }
            // Pi may acknowledge the slash command before its async login fails.
            // No completed credential file will follow: end support and reap Pi now.
            Err(connect_failed(reason))
        }
        ExtensionProviderEvent::Progress { message } => {
            let _ = message;
            if let Some(session) = oauth {
                send_event(
                    session.events,
                    ProviderConnectionEvent::Waiting {
                        message: "Waiting for the provider to finish signing in.".into(),
                    },
                )?;
            }
            Ok(())
        }
        ExtensionProviderEvent::Connected { message } => {
            let _ = message;
            if let Some(session) = oauth {
                notify_connected(session.events, provider_option(session.provider)?.label);
            }
            Ok(())
        }
    }
}

fn reopen_sign_in_page(
    coordinator: &ProviderSupportCoordinator,
    attempt: Option<&str>,
    open_browser: impl FnOnce(&str) -> std::io::Result<()>,
) -> Result<(), CommandError> {
    let url = coordinator
        .oauth_authorization_url(attempt)
        .ok_or_else(|| CommandError::conflict("no active sign-in page is ready"))?;
    // Only the explicit official-client Connect command can store this URL.
    if !crate::commands::provider_runtimes::google::login_url(&url) {
        validate_authorization_url(&url)?;
    }
    open_browser(&url).map_err(|_| {
        CommandError::with_detail(
            "internal",
            "Provider sign-in could not open the trusted authorization page",
            serde_json::json!({ "url": url }),
        )
    })
}

fn untrusted_authorization_url() -> CommandError {
    CommandError::internal("Pi returned an untrusted authorization URL")
}

fn validate_authorization_url(url: &str) -> Result<(), CommandError> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| CommandError::internal("Pi returned an invalid authorization URL"))?;
    let host = parsed.host_str().ok_or_else(untrusted_authorization_url)?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
        || parsed.fragment().is_some()
        || !catalog_allows_authorization(host, parsed.path())
    {
        return Err(untrusted_authorization_url());
    }
    Ok(())
}

fn send_event(
    channel: &Channel<ProviderConnectionEvent>,
    event: ProviderConnectionEvent,
) -> Result<(), CommandError> {
    channel
        .send(event)
        .map_err(|_| CommandError::internal("provider setup event delivery failed"))
}

fn notify_connected(channel: &Channel<ProviderConnectionEvent>, label: &str) {
    // The credential is already durable. A closed renderer cannot undo sign-in.
    let _ = send_event(
        channel,
        ProviderConnectionEvent::Connected {
            message: format!(
                "{label} is connected. Pi's available models are ready for Loupist runs."
            ),
        },
    );
}

/// Discover through Pi's existing provider extension; the harness never opens auth files.
#[cfg(feature = "eval-harness")]
pub(crate) async fn eval_models(
    state: &AppState,
    provider: &str,
) -> Result<Vec<ConfiguredModel>, CommandError> {
    validate_provider(provider)?;
    let admission = state.provider_support.try_acquire_discovery()?;
    let result = run_support_command(
        state,
        format!("/loupist-provider-models {provider}"),
        None,
        None,
        None,
        &admission,
        None,
    )
    .await?;
    if result.result_type != "models" || result.provider != provider {
        return Err(CommandError::internal(
            "Pi returned the wrong provider catalog",
        ));
    }
    Ok(discovered_models(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_sign_in_does_not_fail_when_its_renderer_channel_is_closed() {
        let channel = Channel::new(|_| Err(std::io::Error::other("renderer closed").into()));
        notify_connected(&channel, "Fixture");
    }

    #[tokio::test]
    async fn oauth_status_prose_cannot_leak_a_token_and_stored_sign_in_ignores_delivery_failure() {
        let coordinator = crate::providers::support::ProviderSupportCoordinator::default();
        let admission = coordinator.acquire_oauth().await.unwrap();
        let (channel, events) = capture_channel();
        let (answers, _pasted) = tokio::sync::mpsc::unbounded_channel();
        let mut session = OAuthSession {
            provider: "openai",
            events: &channel,
            answers,
            failure: Mutex::new(None),
        };
        for kind in ["progress", "connected"] {
            let event = provider_event(&notify(serde_json::json!({"type":kind,"message":"Authorization: Bearer private-fixture-token"}))).unwrap().unwrap();
            handle_provider_event(event, Some(&session), &admission).unwrap();
        }
        let observed = serde_json::to_string(&*events.lock().unwrap()).unwrap();
        assert!(!observed.contains("private-fixture-token"));
        assert!(observed.contains("waiting"));
        assert!(observed.contains("connected"));
        let closed = Channel::new(|_| Err(std::io::Error::other("renderer closed").into()));
        session.events = &closed;
        handle_provider_event(
            ExtensionProviderEvent::Connected {
                message: "stored".into(),
            },
            Some(&session),
            &admission,
        )
        .unwrap();
    }

    #[test]
    fn support_requests_are_removed_on_drop_and_recovered_after_a_crash() {
        let root = tempfile::tempdir().unwrap();
        let files = create_search_support_files(root.path()).unwrap();
        let directory = files.directory.clone();
        std::fs::write(files.request.as_ref().unwrap(), b"private request").unwrap();
        drop(files);
        assert!(!directory.exists());
        let files = create_search_support_files(root.path()).unwrap();
        let directory = files.directory.clone();
        std::fs::write(files.request.as_ref().unwrap(), b"interrupted request").unwrap();
        std::mem::forget(files); // Simulate a process exit that skipped destructors.
        cleanup_support_files(root.path()).unwrap();
        assert!(!directory.exists());
        cleanup_support_files(root.path()).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn request_recovery_does_not_follow_directory_symlinks_or_remove_unrelated_files() {
        let root = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let support = root.path().join("provider-support");
        std::fs::create_dir(&support).unwrap();
        let request = external.path().join("request.json");
        std::fs::write(&request, b"keep").unwrap();
        std::os::unix::fs::symlink(external.path(), support.join("a".repeat(32))).unwrap();
        let unrelated = support.join("not-a-support-run");
        std::fs::create_dir(&unrelated).unwrap();
        std::fs::write(unrelated.join("request.json"), b"keep").unwrap();
        cleanup_support_files(root.path()).unwrap();
        assert_eq!(std::fs::read(&request).unwrap(), b"keep");
        assert!(unrelated.join("request.json").exists());
    }

    #[test]
    fn authorization_urls_are_locked_to_cataloged_oauth_hosts() {
        for allowed in [
            "https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client",
            "https://accounts.x.ai/oauth2/device?user_code=ABCD",
        ] {
            assert!(validate_authorization_url(allowed).is_ok(), "{allowed}");
        }
        for denied in [
            "https://example.com/oauth/authorize",
            "http://auth.openai.com/api/accounts/authorize",
            "https://openrouter.ai/auth?callback_url=http://127.0.0.1/cb",
            "https://claude.ai/oauth/authorize?client_id=test",
            "https://auth.openai.com/other",
            "https://user@auth.openai.com/oauth/authorize",
            "https://auth.openai.com:444/oauth/authorize",
            "https://accounts.x.ai.evil.example/oauth2/device",
        ] {
            assert!(validate_authorization_url(denied).is_err(), "{denied}");
        }
    }

    #[test]
    fn token_exchange_log_accepts_only_known_provider_codes() {
        assert_eq!(token_error_for_log("invalid_grant"), "invalid_grant");
        assert_eq!(
            token_error_for_log("private detail\ninvalid_grant"),
            "unknown"
        );
    }

    #[test]
    fn only_providers_with_a_cataloged_sign_in_can_start_one() {
        for provider in ["openai", "xai"] {
            assert!(sign_in_option(provider).is_ok(), "{provider}");
        }
        // Anthropic does not permit third-party apps to offer Claude.ai sign-in.
        for provider in ["anthropic", "google", "openrouter"] {
            assert_eq!(
                sign_in_option(provider).unwrap_err().code,
                "invalid_request",
                "{provider}"
            );
        }
        assert_eq!(
            sign_in_option("unknown").unwrap_err().code,
            "invalid_request"
        );
    }

    #[tokio::test]
    async fn wave0b_device_code_retains_validated_url_even_when_opening_fails() {
        let coordinator = crate::providers::support::ProviderSupportCoordinator::default();
        let admission = coordinator.acquire_oauth().await.unwrap();
        let (channel, events) = capture_channel();
        let (answers, _) = tokio::sync::mpsc::unbounded_channel();
        let session = OAuthSession {
            provider: "xai",
            events: &channel,
            answers,
            failure: Mutex::new(None),
        };
        let url = "https://accounts.x.ai/oauth2/device?user_code=ABCD";
        let device = |uri: &str| ExtensionProviderEvent::DeviceCode {
            user_code: "ABCD".into(),
            verification_uri: uri.into(),
            expires_in_s: Some(600),
        };
        assert!(handle_provider_event_with_browser(
            device("https://example.invalid"),
            Some(&session),
            &admission,
            |_| panic!("unvalidated URL")
        )
        .is_err());
        for opened in [false, true] {
            handle_provider_event_with_browser(
                device(url),
                Some(&session),
                &admission,
                |validated| {
                    assert_eq!(validated, url);
                    opened
                },
            )
            .unwrap();
        }
        let wire = serde_json::to_value(&*events.lock().unwrap()).unwrap();
        assert_eq!(wire[0]["browser_opened"], false);
        assert_eq!(wire[1]["browser_opened"], true);
        assert_eq!(wire[0]["verification_uri"], url);
        assert_eq!(
            coordinator.oauth_authorization_url(None).as_deref(),
            Some(url)
        );
    }

    #[tokio::test]
    async fn failed_browser_reopen_exposes_the_live_sign_in_page() {
        let coordinator = ProviderSupportCoordinator::default();
        let admission = coordinator.acquire_oauth().await.unwrap();
        let (channel, events) = capture_channel();
        let (answers, _pasted) = tokio::sync::mpsc::unbounded_channel();
        let session = OAuthSession {
            provider: "openai",
            events: &channel,
            answers,
            failure: Mutex::new(None),
        };
        let url = "https://auth.openai.com/api/accounts/authorize?state=fixture-state";
        handle_provider_event_with_browser(
            ExtensionProviderEvent::AuthorizationUrl {
                url: url.into(),
                instructions: None,
            },
            Some(&session),
            &admission,
            |opened_url| {
                assert_eq!(opened_url, url);
                true
            },
        )
        .unwrap();
        let wire = serde_json::to_value(&*events.lock().unwrap()).unwrap();
        assert_eq!(wire[0]["opened"], true);
        assert!(wire[0]["url"].is_null());

        let error = reopen_sign_in_page(&coordinator, None, |reopened_url| {
            assert_eq!(reopened_url, url);
            Err(std::io::Error::other("browser unavailable"))
        })
        .unwrap_err();
        let wire = serde_json::to_value(error).unwrap();
        assert_eq!(wire["detail"]["url"], url);
        assert!(!wire["message"].as_str().unwrap().contains(url));

        coordinator.cancel_oauth(None);
        let error =
            reopen_sign_in_page(&coordinator, None, |_| panic!("cancelled sign-in")).unwrap_err();
        assert!(error.detail.is_none());
    }

    #[tokio::test]
    async fn chatgpt_sign_in_page_is_stored_exactly_as_pi_wrote_it() {
        let coordinator = crate::providers::support::ProviderSupportCoordinator::default();
        let admission = coordinator.acquire_oauth().await.unwrap();
        let (channel, _events) = capture_channel();
        let (answers, _pasted) = tokio::sync::mpsc::unbounded_channel();
        let session = OAuthSession {
            provider: "openai",
            events: &channel,
            answers,
            failure: std::sync::Mutex::new(None),
        };
        let original = "https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&agent_name_hint=Loupist&ext_agent_host_id=urn%3Auuid%3Aabc&state=state-value";
        let event = provider_event(&notify(serde_json::json!({
            "type": "authorization_url",
            "url": original,
            "instructions": "Complete sign-in in your browser.",
        })))
        .unwrap()
        .unwrap();
        handle_provider_event(event, Some(&session), &admission).unwrap();
        let stored = coordinator.oauth_authorization_url(None).unwrap();
        assert_eq!(stored, original);
        assert!(validate_authorization_url(&stored).is_ok(), "{stored}");
    }

    fn capture_channel() -> (
        Channel<ProviderConnectionEvent>,
        std::sync::Arc<std::sync::Mutex<Vec<Value>>>,
    ) {
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let channel = Channel::new(move |body| {
            sink.lock()
                .unwrap()
                .push(body.deserialize::<Value>().unwrap());
            Ok(())
        });
        (channel, events)
    }

    fn notify(event: Value) -> Value {
        serde_json::json!({
            "type": "extension_ui_request",
            "id": "notice",
            "method": "notify",
            "message": format!("{PROVIDER_PROTOCOL}:{event}"),
        })
    }

    #[tokio::test]
    async fn sign_in_events_reach_the_renderer_typed_and_the_paste_prompt_reaches_the_lease() {
        let coordinator = crate::providers::support::ProviderSupportCoordinator::default();
        let admission = coordinator.acquire_oauth().await.unwrap();
        let (channel, events) = capture_channel();
        let (answers, mut pasted) = tokio::sync::mpsc::unbounded_channel();
        let session = OAuthSession {
            provider: "openai-codex",
            events: &channel,
            answers,
            failure: std::sync::Mutex::new(None),
        };

        // Pi's paste prompt: only the extension's titled input request is accepted.
        let prompt = serde_json::json!({
            "type": "extension_ui_request", "id": "prompt-1", "method": "input",
            "title": MANUAL_CODE_TITLE, "placeholder": "",
        });
        let request = manual_code_request(&prompt).unwrap();
        accept_manual_code_request(&session, &admission, request).unwrap();
        let mut other = prompt.clone();
        other["title"] = Value::String("Anything else".into());
        assert_eq!(manual_code_request(&other), None);
        // The Codex client's browser shows its own callback address; Pi gets code#state.
        coordinator
            .submit_oauth_code(
                "http://localhost:1455/auth/callback?code=code&state=state",
                None,
            )
            .unwrap();
        assert_eq!(
            pasted.recv().await,
            Some(("prompt-1".to_owned(), "code#state".to_owned()))
        );

        // A device code is shown with its page; a malformed code is refused.
        let device = provider_event(&notify(serde_json::json!({
            "type": "device_code", "user_code": "WDJB-MJHT",
            "verification_uri": "https://accounts.x.ai/oauth2/device?user_code=WDJB-MJHT",
            "expires_in_s": 900,
        })))
        .unwrap()
        .unwrap();
        handle_provider_event(device, Some(&session), &admission).unwrap();
        assert_eq!(
            coordinator.oauth_authorization_url(None).as_deref(),
            Some("https://accounts.x.ai/oauth2/device?user_code=WDJB-MJHT")
        );
        let forged = provider_event(&notify(serde_json::json!({
            "type": "device_code", "user_code": "<script>",
            "verification_uri": "https://accounts.x.ai/oauth2/device",
        })))
        .unwrap()
        .unwrap();
        assert!(handle_provider_event(forged, Some(&session), &admission).is_err());
        let elsewhere = provider_event(&notify(serde_json::json!({
            "type": "device_code", "user_code": "ABCD",
            "verification_uri": "https://evil.example/device",
        })))
        .unwrap()
        .unwrap();
        assert!(handle_provider_event(elsewhere, Some(&session), &admission).is_err());

        // A failure terminates support immediately, even if Pi never finishes its command.
        // Unknown provider text becomes the fixed Other reason.
        for (reason, expected) in [
            (
                "plan_permission_declined",
                ConnectFailure::PlanPermissionDeclined,
            ),
            (
                "chatgpt_connection_rejected",
                ConnectFailure::ChatgptConnectionRejected,
            ),
            ("some provider text", ConnectFailure::Other),
        ] {
            let mut payload = serde_json::json!({"type": "failed", "reason": reason});
            if expected == ConnectFailure::ChatgptConnectionRejected {
                payload["token_error"] = "invalid_grant".into();
                payload["http_status"] = 400.into();
            }
            let failed = provider_event(&notify(payload)).unwrap().unwrap();
            let error = handle_provider_event(failed, Some(&session), &admission).unwrap_err();
            assert_eq!(error.code, "provider_connect_failed");
            assert_eq!(error.message, expected.code());
            assert_eq!(*session.failure.lock().unwrap(), Some(expected));
        }
        assert_eq!(
            connect_failed(ConnectFailure::PortInUse).code,
            "provider_connect_failed"
        );
        assert_eq!(
            connect_failed(ConnectFailure::PortInUse).message,
            "port_in_use"
        );

        let seen = events.lock().unwrap().clone();
        assert_eq!(seen[0], serde_json::json!({"type": "manual_entry"}));
        assert_eq!(
            seen[1],
            serde_json::json!({
                "type": "device_code", "user_code": "WDJB-MJHT",
                "verification_uri": "https://accounts.x.ai/oauth2/device?user_code=WDJB-MJHT",
                "browser_opened": true,
                "expires_in_s": 900,
            })
        );
        assert_eq!(seen.len(), 2);
    }

    #[test]
    fn a_saved_endpoint_key_never_follows_the_endpoint_to_a_new_address() {
        let old = "https://models.example.com/v1";
        let new = "https://other.example.net/v1";
        // Same address, no new key: the saved key stays.
        assert_eq!(custom_key_to_store(None, Some(old), old, true), None);
        // A new address without a key drops the saved one.
        assert_eq!(
            custom_key_to_store(None, Some(old), new, true),
            Some(custom::NO_KEY)
        );
        // A key typed with the new address is stored for it.
        assert_eq!(
            custom_key_to_store(Some("typed"), Some(old), new, true),
            Some("typed")
        );
        // A new endpoint or one with nothing saved gets the keyless placeholder.
        assert_eq!(
            custom_key_to_store(None, None, new, false),
            Some(custom::NO_KEY)
        );
        assert_eq!(
            custom_key_to_store(None, Some(old), old, false),
            Some(custom::NO_KEY)
        );
    }

    #[test]
    fn removing_an_endpoint_deletes_its_status_even_when_a_saved_model_still_uses_it() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let agent = state.pi_agent_data_dir().unwrap();
        let provider = custom::CustomProvider {
            id: "custom-removal-fixture".into(),
            name: "Fixture".into(),
            base_url: "https://models.example/v1".into(),
            api: "openai-completions".into(),
            model_ids: vec!["fixture-model".into()],
        };
        custom::write(&agent, &provider).unwrap();
        let scope = crate::scoped_config::ConfigScope::Global;
        let snapshot =
            crate::scoped_config::read_scope(&state.artifacts.app_data_dir, None, scope.clone())
                .unwrap();
        crate::scoped_config::update_scope(&state.artifacts.app_data_dir, None,
            &crate::scoped_config::ConfigUpdateRequest {
                scope, expected_revision: snapshot.revision,
                set: serde_json::from_value(serde_json::json!({"chat":{"model_profile_id":format!("{}/fixture-model", provider.id)}})).unwrap(),
                unset: vec![],
            }).unwrap();
        assert!(status::used_by(&state, &provider.id).chat_default);
        status::record(
            &state,
            &provider.id,
            Trigger::Connected(CredentialKind::Custom),
        )
        .unwrap();
        status::record(
            &state,
            &provider.id,
            Trigger::Disconnected(status::used_by(&state, &provider.id)),
        )
        .unwrap();
        assert!(status::load(&state, &provider.id).unwrap().is_some());
        remove_custom_provider_state(&state, &provider.id).unwrap();
        assert!(status::load(&state, &provider.id).unwrap().is_none());
        assert!(custom::find(&agent, &provider.id).unwrap().is_none());
        assert!(!state
            .model_catalog_view()
            .unwrap()
            .custom_providers
            .iter()
            .any(|card| card.id == provider.id));
    }

    #[tokio::test]
    async fn upgrade_rediscovery_retries_preempted_sign_ins_and_signals_only_after_publish() {
        let root = tempfile::tempdir().unwrap();
        let state = &AppState::for_test(root.path().join("app"));
        let agent = state.pi_agent_data_dir().unwrap();
        let auth = agent.join("auth.json");
        ensure_private_regular_file(&auth).unwrap();
        let sign_in = serde_json::json!({
            "type": "oauth", "access": "fixture-access", "refresh": "fixture-refresh", "expires": 1,
        });
        std::fs::write(
            auth,
            serde_json::to_vec(&serde_json::json!({
                "xai": sign_in,
                "openai": {"type": "api_key", "key": "fixture-key"},
                "anthropic": sign_in,
            }))
            .unwrap(),
        )
        .unwrap();
        state
            .replace_provider_models("xai", vec![discovery_model("Saved")])
            .unwrap();
        let generation = provider_credential_generation(&agent, "xai")
            .unwrap()
            .unwrap();
        state.provider_model_cache.record("xai", generation);
        let model_name = || {
            state
                .model_catalog()
                .unwrap()
                .resolve("xai/test-model")
                .unwrap()
                .name
        };
        let attempts = &std::cell::Cell::new(0);
        let reloads = std::cell::Cell::new(0);
        for interrupted in [true, false] {
            refresh_upgraded_models_through(
                state,
                || {
                    assert_eq!(model_name(), "Rediscovered");
                    reloads.set(reloads.get() + 1);
                },
                |provider, admission| async move {
                    assert_eq!(provider, "xai");
                    discover_provider_models_through(state, provider, &admission, |command| {
                        assert_eq!(
                            command,
                            "/loupist-provider-models xai --refresh-public --read-only-auth"
                        );
                        attempts.set(attempts.get() + 1);
                        async {
                            if interrupted {
                                let reconnect = state.provider_support.acquire_oauth();
                                tokio::pin!(reconnect);
                                tokio::select! {
                                    _ = admission.cancelled() => {}
                                    result = &mut reconnect => panic!("credential change admitted early: {result:?}"),
                                }
                            }
                            Ok(serde_json::from_value(serde_json::json!({
                                "protocol": PROVIDER_PROTOCOL, "type": "models", "provider": "xai",
                                "models": [{
                                    "id": "test-model", "name": "Rediscovered", "reasoning": false,
                                    "context_window": 128_000, "max_tokens": 4096, "input": ["text"],
                                    "thinking_levels": ["off"], "thinking_level_map": {}, "run_controls": [],
                                }],
                            }))
                            .unwrap())
                        }
                    })
                    .await
                },
            )
            .await;
            assert_eq!(
                needs_upgrade_rediscovery(state, "xai").unwrap(),
                interrupted
            );
            assert_eq!(reloads.get(), u32::from(!interrupted));
            assert_eq!(
                model_name(),
                if interrupted { "Saved" } else { "Rediscovered" }
            );
        }
        assert_eq!(attempts.get(), 2);
        let recorded = state.store.model_discovery_versions().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded["xai"], crate::pi::PI_VERSION);
    }

    #[tokio::test]
    async fn an_upgrade_attempt_is_recorded_per_provider_even_when_the_network_fails() {
        for fallback_catalog in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let app_dir = root.path().join("app");
            let state = AppState::for_persistent_test(app_dir.clone());
            let auth = state.pi_agent_data_dir().unwrap().join("auth.json");
            ensure_private_regular_file(&auth).unwrap();
            let saved = serde_json::json!({
                "type": "oauth", "access": "fixture-access", "refresh": "fixture-refresh", "expires": 1900000000000_u64
            });
            std::fs::write(
                &auth,
                serde_json::to_vec(&serde_json::json!({
                    "xai": saved, "openai": saved,
                }))
                .unwrap(),
            )
            .unwrap();
            state
                .replace_provider_models("xai", vec![discovery_model("Saved catalog")])
                .unwrap();
            state
                .store
                .record_model_discovery_version("xai", "1.5.0")
                .unwrap();
            assert!(needs_upgrade_rediscovery(&state, "xai").unwrap());

            let admission = state
                .provider_support
                .acquire_upgrade_discovery()
                .await
                .unwrap();
            let result =
                discover_provider_models_through(&state, "xai", &admission, |command| async move {
                    assert_eq!(
                        command,
                        "/loupist-provider-models xai --refresh-public --read-only-auth"
                    );
                    if !fallback_catalog {
                        return Err(CommandError::internal("fixture timeout"));
                    }
                    Ok(serde_json::from_value(serde_json::json!({
                    "protocol": PROVIDER_PROTOCOL, "type": "models", "provider": "xai",
                    "public_refresh_failed": true,
                    "models": [{
                        "id": "test-model", "name": "Fallback catalog", "reasoning": false,
                        "context_window": 128_000, "max_tokens": 4096, "input": ["text"],
                        "thinking_levels": ["off"], "thinking_level_map": {}, "run_controls": [],
                    }]
                })).unwrap())
                })
                .await;
            assert_eq!(result.is_ok(), fallback_catalog);
            drop(admission);
            state.close_for_restart_test();

            let restarted = AppState::for_persistent_test(app_dir);
            assert!(!needs_upgrade_rediscovery(&restarted, "xai").unwrap());
            assert!(needs_upgrade_rediscovery(&restarted, "openai").unwrap());
            assert_eq!(
                restarted
                    .model_catalog()
                    .unwrap()
                    .resolve("xai/test-model")
                    .unwrap()
                    .name,
                if fallback_catalog {
                    "Fallback catalog"
                } else {
                    "Saved catalog"
                },
            );
            let admission = restarted
                .provider_support
                .acquire_discovery()
                .await
                .unwrap();
            discover_provider_models_through(&restarted, "xai", &admission, |command| async move {
                assert_eq!(command, "/loupist-provider-models xai");
                Err(CommandError::internal("fixture timeout"))
            })
            .await
            .unwrap_err();
        }
    }

    #[tokio::test]
    async fn read_only_plan_discovery_keeps_saved_models_until_it_gets_a_filtered_list() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let agent = state.pi_agent_data_dir().unwrap();
        let auth = agent.join("auth.json");
        ensure_private_regular_file(&auth).unwrap();
        std::fs::write(
            auth,
            br#"{"openai":{"type":"oauth","access":"fixture-access","refresh":"fixture-refresh","expires":1}}"#,
        )
        .unwrap();
        let saved = ConfiguredModel {
            provider: "openai".into(),
            id: "openai/test-model".into(),
            ..discovery_model("Saved plan model")
        };
        state
            .replace_provider_models("openai", vec![saved.clone()])
            .unwrap();
        let original = state.model_catalog().unwrap();
        let generation = provider_credential_generation(&agent, "openai")
            .unwrap()
            .unwrap();
        for (id, filtered) in [("outside-the-plan", false), ("test-model", true)] {
            let admission = state
                .provider_support
                .acquire_upgrade_discovery()
                .await
                .unwrap();
            let result =
                discover_provider_models_through(&state, "openai", &admission, |command| async move {
                    assert_eq!(
                        command,
                        "/loupist-provider-models openai --live --refresh-public --read-only-auth"
                    );
                    let mut response = serde_json::json!({
                        "protocol": PROVIDER_PROTOCOL, "type": "models", "provider": "openai",
                        "models": [{
                            "id": id, "name": "Rediscovered model", "reasoning": false,
                            "context_window": 128_000, "max_tokens": 4096, "input": ["text"],
                            "thinking_levels": ["off"], "thinking_level_map": {}, "run_controls": [],
                        }],
                    });
                    if filtered {
                        response["live_filtered"] = Value::Bool(true);
                    }
                    Ok(serde_json::from_value(response).unwrap())
                })
                .await;
            assert_eq!(
                needs_upgrade_rediscovery(&state, "openai").unwrap(),
                !filtered
            );
            assert_eq!(
                state.provider_model_cache.is_fresh("openai", &generation),
                filtered
            );
            if filtered {
                result.unwrap();
                assert_eq!(
                    state
                        .model_catalog()
                        .unwrap()
                        .resolve(&saved.id)
                        .unwrap()
                        .name,
                    "Rediscovered model"
                );
            } else {
                assert_eq!(result.unwrap_err().code, "plan_models_unavailable");
                assert_eq!(state.model_catalog().unwrap(), original);
            }
        }
    }

    #[tokio::test]
    async fn a_queued_catalog_read_reuses_the_models_discovered_while_it_waited() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let provider = custom::CustomProvider {
            id: "custom-queued-fixture".into(),
            name: "Fixture".into(),
            base_url: "https://models.example/v1".into(),
            api: "openai-completions".into(),
            model_ids: vec!["test-model".into()],
        };
        let agent = state.pi_agent_data_dir().unwrap();
        custom::write(&agent, &provider).unwrap();
        let auth = agent.join("auth.json");
        ensure_private_regular_file(&auth).unwrap();
        std::fs::write(
            &auth,
            serde_json::to_vec(&serde_json::json!({
                provider.id.clone(): {"type": "api_key", "key": "fixture-only"}
            }))
            .unwrap(),
        )
        .unwrap();
        let active = state.provider_support.try_acquire_discovery().unwrap();
        let queued = load_provider_models(&state, &provider.id);
        tokio::pin!(queued);
        tokio::select! {
            result = &mut queued => panic!("Catalog read should wait, not fail: {result:?}"),
            _ = tokio::task::yield_now() => {},
        }
        let mut model = discovery_model("Discovered while waiting");
        model.provider = provider.id.clone();
        model.id = format!("{}/test-model", provider.id);
        state
            .replace_provider_models(&provider.id, vec![model])
            .unwrap();
        let generation = provider_credential_generation(&agent, &provider.id)
            .unwrap()
            .unwrap();
        state.provider_model_cache.record(&provider.id, generation);
        drop(active);
        let catalog = queued.await.unwrap();
        assert!(catalog
            .models
            .iter()
            .any(|model| model.name == "Discovered while waiting"));
    }

    #[tokio::test]
    async fn discovery_accepts_a_durably_rotated_oauth_token_and_caches_the_new_generation() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        // A fixture provider has no ambient credential environment variable.
        let provider = "custom-rotation-fixture";
        let mut model = discovery_model("Fresh");
        model.provider = provider.into();
        model.id = format!("{provider}/{}", model.model);
        let agent_dir = state.pi_agent_data_dir().unwrap();
        let auth = agent_dir.join("auth.json");
        ensure_private_regular_file(&auth).unwrap();
        let save = |credential: Value| {
            let mut saved = serde_json::json!({});
            saved[provider] = credential;
            std::fs::write(&auth, serde_json::to_vec(&saved).unwrap()).unwrap();
        };
        let oauth = |refresh: &str| serde_json::json!({"type":"oauth","access":"fixture-access","refresh":refresh,"expires":1900000000000_u64});
        save(oauth("initial-refresh"));
        let generation = provider_credential_generation(&agent_dir, provider)
            .unwrap()
            .unwrap();
        let admission = state.provider_support.try_acquire_discovery().unwrap();
        save(oauth("rotated-refresh")); // Pi persisted the refresh before returning its catalog.
        publish_discovered_provider_models(
            &state,
            provider,
            vec![model.clone()],
            &generation,
            true,
            &admission,
        )
        .unwrap();
        let rotated = provider_credential_generation(&agent_dir, provider)
            .unwrap()
            .unwrap();
        assert_ne!(generation, rotated);
        assert!(state.provider_model_cache.is_fresh(provider, &rotated));
        let published: Vec<_> = state
            .model_catalog()
            .unwrap()
            .models
            .into_iter()
            .filter(|entry| entry.provider == provider)
            .collect();
        assert_eq!(published, vec![model]);
        // A credential type change remains a conflict.
        save(serde_json::json!({"type":"api_key","key":"replacement-key"}));
        assert_eq!(
            publish_discovered_provider_models(
                &state,
                provider,
                vec![],
                &generation,
                true,
                &admission
            )
            .unwrap_err()
            .code,
            "conflict"
        );
    }

    #[test]
    fn fixed_pages_are_chosen_by_provider_never_by_the_renderer() {
        assert_eq!(
            usage_url("openai"),
            Some("https://chatgpt.com/settings/usage")
        );
        assert_eq!(usage_url("anthropic"), None);
        assert_eq!(usage_url("groq"), None);
        assert_eq!(usage_url("google-antigravity"), None);
        assert_eq!(usage_url("google"), None);
        assert_eq!(usage_url("openrouter"), None);
        assert_eq!(
            console_url("openai"),
            Some("https://platform.openai.com/api-keys")
        );
        assert_eq!(
            console_url("upstage"),
            Some("https://console.upstage.ai/api-keys")
        );
        assert_eq!(console_url("https://evil.example"), None);
    }

    #[test]
    fn a_malformed_discovery_row_does_not_discard_its_siblings() {
        let root = tempfile::tempdir().unwrap();
        let files = create_support_files(root.path()).unwrap();
        let valid = serde_json::json!({
            "id": "kept", "name": "Kept model", "reasoning": false,
            "context_window": 128_000, "max_tokens": 4096, "input": ["text"],
            "thinking_levels": ["off"], "thinking_level_map": {}, "run_controls": [],
        });
        let mut unsupported = valid.clone();
        unsupported["input"] = serde_json::json!(["audio"]);
        std::fs::write(
            &files.result,
            serde_json::to_vec(&serde_json::json!({
                "protocol": PROVIDER_PROTOCOL, "type": "models", "provider": "xai",
                "models": [unsupported, {"id": "incomplete"}, valid],
            }))
            .unwrap(),
        )
        .unwrap();

        let result = read_support_result(&files.result).unwrap();
        let models = discovered_models(result);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "xai/kept");
    }

    #[test]
    fn a_discovery_with_no_usable_rows_keeps_the_saved_provider_models() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        state
            .replace_provider_models("xai", vec![discovery_model("Saved model")])
            .unwrap();
        let saved = state.model_catalog().unwrap();
        let admission = state.provider_support.try_acquire_discovery().unwrap();
        let result = serde_json::from_value(serde_json::json!({
            "protocol": PROVIDER_PROTOCOL, "type": "models", "provider": "xai",
            "models": [{"id": "incomplete"}], "dropped_endpoints": [2],
        }))
        .unwrap();

        let error = publish_provider_models(
            &state,
            "xai",
            discovered_models(result),
            "original",
            Some("original"),
            &admission,
        )
        .unwrap_err();
        assert!(error.message.contains("no usable provider models"));
        assert_eq!(state.model_catalog().unwrap(), saved);
        assert_eq!(state.store.get_model_catalog().unwrap(), Some(saved));
        assert!(!state.provider_model_cache.is_fresh("xai", "original"));
    }

    #[test]
    fn provider_mutation_inputs_and_results_never_accept_secret_payloads() {
        assert!(validate_api_key("valid-api-key").is_ok());
        assert!(validate_api_key("").is_err());
        assert!(validate_api_key("line\nbreak").is_err());
        assert!(validate_api_key(&"x".repeat(MAX_API_KEY_BYTES + 1)).is_err());

        let leaked_result = serde_json::json!({
            "protocol": PROVIDER_PROTOCOL,
            "type": "credential_updated",
            "provider": "anthropic",
            "models": [],
            "credential": { "type": "api_key", "key": "must-not-cross-result-boundary" }
        });
        assert!(serde_json::from_value::<ProviderResult>(leaked_result).is_err());
    }

    #[test]
    fn provider_model_cache_is_lru_bounded_expiring_and_authority_scoped() {
        let cache = ProviderModelDiscoveryCache::with_limits(Duration::from_secs(60), 2);
        let now = Instant::now();
        cache.record_at("anthropic", "authority-a".into(), now);
        cache.record_at("openai", "authority-b".into(), now);
        assert!(cache.is_fresh_at("anthropic", "authority-a", now));

        cache.record_at("google", "authority-c".into(), now);
        assert!(cache.is_fresh_at("anthropic", "authority-a", now));
        assert!(!cache.is_fresh_at("openai", "authority-b", now));
        assert!(!cache.is_fresh_at("google", "authority-c", now + Duration::from_secs(60)));

        // A rotated credential is a miss and evicts the old authority.
        assert!(!cache.is_fresh_at("anthropic", "rotated", now));
        assert!(!cache.is_fresh_at("anthropic", "authority-a", now));
    }

    fn discovery_model(name: &str) -> ConfiguredModel {
        ConfiguredModel {
            id: "xai/test-model".into(),
            name: name.into(),
            provider: "xai".into(),
            model: "test-model".into(),
            input: vec!["text".into()],
            reasoning: false,
            context_window: 128_000,
            max_tokens: 4_096,
            thinking_levels: vec!["off".into()],
            thinking_level_map: Default::default(),
            run_controls: Vec::new(),
        }
    }

    #[test]
    fn model_discovery_does_not_publish_after_credentials_change_or_disconnect() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        state
            .replace_provider_models("xai", vec![discovery_model("Existing")])
            .unwrap();
        let existing = state.model_catalog().unwrap();
        let admission = state.provider_support.try_acquire_discovery().unwrap();
        for generation in [Some("changed"), None] {
            let error = publish_provider_models(
                &state,
                "xai",
                vec![discovery_model("Stale")],
                "original",
                generation,
                &admission,
            )
            .unwrap_err();
            assert_eq!(error.code, "conflict");
            assert_eq!(state.model_catalog().unwrap(), existing);
            assert!(!state.provider_model_cache.is_fresh("xai", "original"));
        }
        publish_provider_models(
            &state,
            "xai",
            vec![discovery_model("Fresh")],
            "original",
            Some("original"),
            &admission,
        )
        .unwrap();
        assert_eq!(
            state
                .model_catalog()
                .unwrap()
                .resolve("xai/test-model")
                .unwrap(),
            discovery_model("Fresh")
        );
        assert!(state.provider_model_cache.is_fresh("xai", "original"));
    }

    #[test]
    fn a_gone_model_stays_out_of_model_refreshes_until_the_provider_reconnects() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        let gone = ConfiguredModel {
            id: "xai/retired".into(),
            model: "retired".into(),
            ..discovery_model("Retired")
        };
        state
            .replace_provider_models("xai", vec![discovery_model("Kept"), gone.clone()])
            .unwrap();
        crate::providers::auto::prune_gone(&state, "xai/retired");
        let admission = state.provider_support.try_acquire_discovery().unwrap();
        let refresh = || {
            publish_provider_models(
                &state,
                "xai",
                vec![discovery_model("Kept"), gone.clone()],
                "original",
                Some("original"),
                &admission,
            )
            .unwrap();
            state
                .model_catalog()
                .unwrap()
                .resolve("xai/retired")
                .is_ok()
        };
        // Pi's bundled catalog still lists it; the refresh leaves it out.
        assert!(!refresh());
        assert!(state
            .model_catalog()
            .unwrap()
            .resolve("xai/test-model")
            .is_ok());
        record_status(&state, "xai", Trigger::Connected(CredentialKind::ApiKey));
        assert!(refresh());
    }

    #[test]
    fn discovery_keeps_the_saved_catalog_when_every_returned_model_is_gone() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        let gone = ConfiguredModel {
            id: "xai/retired".into(),
            model: "retired".into(),
            ..discovery_model("Retired")
        };
        state
            .replace_provider_models("xai", vec![discovery_model("Kept"), gone.clone()])
            .unwrap();
        crate::providers::auto::prune_gone(&state, &gone.id);
        let saved = state.model_catalog().unwrap();
        let admission = state.provider_support.try_acquire_discovery().unwrap();
        let result = publish_provider_models(
            &state,
            "xai",
            vec![gone],
            "original",
            Some("original"),
            &admission,
        );
        assert!(result
            .unwrap_err()
            .message
            .contains("no usable provider models"));
        assert_eq!(state.model_catalog().unwrap(), saved);
        assert!(!state.provider_model_cache.is_fresh("xai", "original"));
    }

    #[tokio::test]
    async fn preempted_model_discovery_cannot_publish_or_populate_the_cache() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        state
            .replace_provider_models("xai", vec![discovery_model("Existing")])
            .unwrap();
        let existing = state.model_catalog().unwrap();
        let admission = state.provider_support.try_acquire_discovery().unwrap();
        let reconnect = state.provider_support.acquire_oauth();
        tokio::pin!(reconnect);
        tokio::select! {
            _ = admission.cancelled() => {},
            result = &mut reconnect => panic!("reconnect admitted before discovery stopped: {result:?}"),
        }
        let error = publish_provider_models(
            &state,
            "xai",
            vec![discovery_model("Stale")],
            "original",
            Some("original"),
            &admission,
        )
        .unwrap_err();
        assert_eq!(error.code, "cancelled");
        assert_eq!(state.model_catalog().unwrap(), existing);
        assert!(!state.provider_model_cache.is_fresh("xai", "original"));
        drop(admission);
        reconnect.await.unwrap();
    }

    #[test]
    fn native_web_search_results_reject_credentials_answers_and_headers() {
        let result = |extra: Value| {
            let mut body = serde_json::json!({
                "protocol": PROVIDER_PROTOCOL,
                "type": "search",
                "provider": "xai",
                "status": "ok",
                "sources": [{"title": "Report", "url": "https://example.com/report", "snippet": "A public snippet"}],
            });
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<NativeSearchFileResult>(body)
        };
        assert!(result(serde_json::json!({})).is_ok());
        for leaked in [
            serde_json::json!({"credential": {"key": "secret"}}),
            serde_json::json!({"answer": "provider synthesized answer"}),
            serde_json::json!({"authorization": "Bearer secret"}),
        ] {
            assert!(result(leaked).is_err());
        }
    }

    #[test]
    fn native_search_requires_a_complete_json_result_within_the_size_limit() {
        let root = tempfile::tempdir().unwrap();
        let result = root.path().join("result.json");
        for incomplete in [&b""[..], br#"{"protocol":"loupist-provider/1""#, b"{}"] {
            std::fs::write(&result, incomplete).unwrap();
            assert!(!search_support_result_ready(&result).unwrap());
        }

        let mut at_limit = serde_json::to_vec(&serde_json::json!({
            "protocol": PROVIDER_PROTOCOL, "type": "search", "provider": "openai-codex", "status": "ok", "sources": []
        }))
        .unwrap();
        at_limit.resize(MAX_RESULT_BYTES as usize, b' ');
        std::fs::write(&result, at_limit).unwrap();
        assert!(search_support_result_ready(&result).unwrap());
        assert_eq!(
            read_native_search_result(&result).unwrap().provider,
            "openai-codex"
        );

        std::fs::File::create(&result)
            .unwrap()
            .set_len(MAX_RESULT_BYTES + 1)
            .unwrap();
        assert!(search_support_result_ready(&result).is_err());
        assert!(read_native_search_result(&result).is_err());
        assert!(read_support_result(&result).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn provider_result_readers_reject_symlinked_files() {
        let root = tempfile::tempdir().unwrap();
        let result = root.path().join("result.json");
        let linked = root.path().join("linked.json");
        std::fs::write(&result, b"{}").unwrap();
        std::os::unix::fs::symlink(&result, &linked).unwrap();
        assert!(read_native_search_result_bytes(&linked).is_err());
        assert!(read_support_result(&linked).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn provider_result_readers_reject_a_fifo_without_blocking() {
        use std::os::unix::ffi::OsStrExt;

        let root = tempfile::tempdir().unwrap();
        let result = root.path().join("result.json");
        let name = std::ffi::CString::new(result.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);

        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let native_rejected = read_native_search_result(&result).is_err();
            let support_rejected = read_support_result(&result).is_err();
            let _ = sender.send((native_rejected, support_rejected));
        });
        let (native_rejected, support_rejected) = receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("provider result readers must not wait for a FIFO writer");
        assert!(native_rejected && support_rejected);
    }
}
