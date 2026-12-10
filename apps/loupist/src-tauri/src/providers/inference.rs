//! Host-owned isolated inference through Pi or the official Antigravity client.
//! The selected backend owns its credentials and returns only the inference result.
use crate::commands::provider_runtimes::google;
use crate::providers::support::ProviderSupportCoordinator;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use crate::{
    app::{AppArtifacts, AppState, CommandError},
    pi::provider_failure::ProviderFailure,
    pi::{support::SupportFailure, PiProcess},
    providers::catalog::{provider_credential_kind, provider_options, ConfiguredModel},
    providers::status::BackgroundHold,
    runs::maintenance::{ActivityLease, MaintenanceBlocker, MaintenanceCoordinator},
    store::SqliteStore,
};

mod pool;
pub(crate) use pool::InferencePool;

const PROTOCOL: &str = "loupist-provider/1";
const MAX_REQUEST_BYTES: usize = 512 * 1024;
pub(crate) const MAX_RESULT_BYTES: u64 = 512 * 1024;

/// Excludes concurrent probes without spending the durable back-off window on
/// preparation or a launch failure. Every service for this app shares the gate.
struct ProbePermit {
    key: (PathBuf, String),
}

fn active_probes() -> &'static Mutex<BTreeSet<(PathBuf, String)>> {
    static ACTIVE: OnceLock<Mutex<BTreeSet<(PathBuf, String)>>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

impl ProbePermit {
    fn begin(
        store: &SqliteStore,
        agent_dir: &Path,
        provider: &str,
        now: i64,
    ) -> Result<Option<Self>, ()> {
        use crate::providers::status::background_hold;
        match background_hold(store, provider, now) {
            BackgroundHold::Clear => Ok(None),
            BackgroundHold::Held => Err(()),
            BackgroundHold::ProbeDue => {
                let permit = Self::acquire(agent_dir, provider)?;
                match background_hold(store, provider, now) {
                    BackgroundHold::Clear => Ok(None),
                    BackgroundHold::Held => Err(()),
                    BackgroundHold::ProbeDue => Ok(Some(permit)),
                }
            }
        }
    }

    fn acquire(agent_dir: &Path, provider: &str) -> Result<Self, ()> {
        let key = (agent_dir.to_owned(), provider.to_owned());
        if !active_probes().lock().map_err(|_| ())?.insert(key.clone()) {
            return Err(());
        }
        Ok(Self { key })
    }

    fn record_support_failure<E>(
        &self,
        store: &SqliteStore,
        outcome: &Result<(), SupportFailure<E>>,
        shutdown_failed: bool,
        now: i64,
    ) {
        if !matches!(
            outcome,
            Err(SupportFailure::Launch(_) | SupportFailure::CancelledBeforeDispatch)
        ) && (outcome.is_err() || shutdown_failed)
        {
            crate::providers::status::claim_probe(store, &self.key.1, now);
        }
    }

    fn record_reply(
        &self,
        store: &SqliteStore,
        disposition: ProviderInferenceDisposition,
        now: i64,
    ) {
        if disposition != ProviderInferenceDisposition::NotSent {
            crate::providers::status::claim_probe(store, &self.key.1, now);
        }
    }
}

impl Drop for ProbePermit {
    fn drop(&mut self) {
        if let Ok(mut active) = active_probes().lock() {
            active.remove(&self.key);
        }
    }
}

/// Providers with a tool-free inference backend: the personal ACP client and
/// Pi providers whose adapters support the per-request fetch guard.
pub fn supports_isolated_inference(provider: &str) -> bool {
    provider == google::PROVIDER
        || crate::providers::manifest::spec(provider).is_some_and(|spec| spec.isolated_inference)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderInferenceMessage {
    pub role: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderInferenceRequest {
    pub provider: String,
    pub model: String,
    pub messages: Vec<ProviderInferenceMessage>,
    pub schema: Value,
    pub max_output_tokens: u32,
    pub timeout_ms: u64,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderInferenceDisposition {
    Completed,
    NotSent,
    AccountRefused,
    Uncertain,
}

/// Why an isolated inference reply did not complete. The same names the
/// provider helper reports.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InferenceFailureKind {
    PayloadInvalid,
    RetryRefused,
    DispatchMarkerFailed,
    IdentityMismatch,
    IncompleteResponse,
    ContentType,
    OutputSize,
    InvalidJson,
    SchemaMismatch,
    Cancelled,
    TimedOut,
    ProviderFailure,
}

impl InferenceFailureKind {
    /// A reply the model produced that extraction cannot read.
    pub fn model_output(self) -> bool {
        matches!(
            self,
            Self::InvalidJson
                | Self::SchemaMismatch
                | Self::IncompleteResponse
                | Self::OutputSize
                | Self::ContentType
        )
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::PayloadInvalid => "payload_invalid",
            Self::RetryRefused => "retry_refused",
            Self::DispatchMarkerFailed => "dispatch_marker_failed",
            Self::IdentityMismatch => "identity_mismatch",
            Self::IncompleteResponse => "incomplete_response",
            Self::ContentType => "content_type",
            Self::OutputSize => "output_size",
            Self::InvalidJson => "invalid_json",
            Self::SchemaMismatch => "schema_mismatch",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timed_out",
            Self::ProviderFailure => "provider_failure",
        }
    }
}

/// A provider account stop the daily allowance records. It is not part of the
/// isolated reply's failure_kind: the host classifies `provider_error`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountHold {
    PlanLimit,
    OutOfCredit,
}

impl AccountHold {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PlanLimit => "plan_limit",
            Self::OutOfCredit => "out_of_credit",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderInferenceReply {
    pub disposition: ProviderInferenceDisposition,
    pub body: Value,
    pub usage: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_kind: Option<InferenceFailureKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_hold: Option<AccountHold>,
}

impl ProviderInferenceReply {
    fn failure(disposition: ProviderInferenceDisposition, message: &'static str) -> Self {
        Self {
            disposition,
            body: json!({"status": disposition, "message": message}),
            usage: None,
            failure_kind: None,
            account_hold: None,
        }
    }
    pub(crate) fn not_sent(message: &'static str) -> Self {
        Self::failure(ProviderInferenceDisposition::NotSent, message)
    }
    pub(crate) fn uncertain() -> Self {
        Self::failure(
            ProviderInferenceDisposition::Uncertain,
            "The model call did not return a confirmed result. Automatic retry is disabled.",
        )
    }
}

/// Why a provider cannot run World processing now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum UnreadyReason {
    IsolationUnsupported,
    RuntimeMissing,
    ChooseConnectedModel,
    NotConnected,
    AccountWaiting,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInferenceReadiness {
    pub available: bool,
    pub reason: Option<UnreadyReason>,
    pub auth_kind: Option<String>,
    pub provider_label: Option<String>,
    pub model_label: Option<String>,
}

#[derive(Clone)]
pub struct ProviderInferenceService {
    artifacts: Arc<AppArtifacts>,
    provider_support: ProviderSupportCoordinator,
    agent_data_dir: PathBuf,
    maintenance: MaintenanceCoordinator,
    store: Arc<SqliteStore>,
    #[cfg(feature = "eval-harness")]
    eval_observations: Arc<std::sync::Mutex<Vec<Value>>>,
}

impl ProviderInferenceService {
    pub fn from_parts(
        artifacts: Arc<AppArtifacts>,
        agent_data_dir: PathBuf,
        maintenance: MaintenanceCoordinator,
        store: Arc<SqliteStore>,
        provider_support: ProviderSupportCoordinator,
    ) -> Self {
        Self {
            artifacts,
            provider_support,
            agent_data_dir,
            maintenance,
            store,
            #[cfg(feature = "eval-harness")]
            eval_observations: Default::default(),
        }
    }
    pub fn from_state(state: &AppState) -> Result<Self, CommandError> {
        Ok(Self::from_parts(
            state.artifacts.clone(),
            state.pi_agent_data_dir()?,
            state.maintenance.clone(),
            state.store.clone(),
            state.provider_support.clone(),
        ))
    }
    fn admit(&self) -> Result<ActivityLease, CommandError> {
        // Inference must block updates, but it must not occupy the interactive
        // provider connection slot. Pi owns cross-process credential locking.
        self.maintenance.admit_activity(MaintenanceBlocker {
            id: "provider-inference".into(),
            kind: "provider_inference".into(),
            label: "Background model inference".into(),
        })
    }
    pub(crate) fn model(
        &self,
        provider: &str,
        model: &str,
    ) -> Result<ConfiguredModel, CommandError> {
        if provider == google::PROVIDER {
            return google::configured_models(&self.artifacts.app_data_dir)
                .into_iter()
                .find(|item| item.model == model)
                .ok_or_else(|| CommandError::invalid("The selected Google model is unavailable."));
        }
        self.store
            .get_model_catalog()
            .map_err(|_| CommandError::internal("Model catalog is unavailable"))?
            .unwrap_or_default()
            .resolve(&format!("{provider}/{model}"))
    }
    /// The same snapshot the host uses, for work that runs without it.
    pub(crate) fn world_models(
        &self,
    ) -> Result<crate::providers::world_defaults::WorldModels, CommandError> {
        let catalog = self
            .store
            .get_model_catalog()
            .map_err(|_| CommandError::internal("Model catalog is unavailable"))?
            .unwrap_or_default();
        crate::providers::world_defaults::WorldModels::from_parts(
            catalog,
            &self.agent_data_dir,
            &self.artifacts.app_data_dir,
            self.store.clone(),
        )
    }
    pub fn readiness(
        &self,
        provider: &str,
        model: &str,
    ) -> Result<ProviderInferenceReadiness, CommandError> {
        let selected = self.model(provider, model).ok();
        let (option, auth_kind, runtime) = if provider == google::PROVIDER {
            let dir = &self.artifacts.app_data_dir;
            let connected = selected.is_some() || google::is_connected_in_app_dir(dir);
            (
                Some(crate::providers::catalog::google_antigravity_provider_option(connected)),
                connected.then(|| "oauth".into()),
                google::runtime_available(dir),
            )
        } else {
            let option = provider_options()
                .into_iter()
                .find(|item| item.id == provider);
            let kind = if option.is_some() {
                provider_credential_kind(&self.agent_data_dir, provider)?
            } else {
                None
            };
            (option, kind, self.artifacts.pi.is_some())
        };
        let reason = if !supports_isolated_inference(provider) {
            Some(UnreadyReason::IsolationUnsupported)
        } else if !runtime {
            Some(UnreadyReason::RuntimeMissing)
        } else if provider == google::PROVIDER && auth_kind.is_none() {
            Some(UnreadyReason::NotConnected)
        } else if option.is_none() || selected.is_none() {
            Some(UnreadyReason::ChooseConnectedModel)
        } else if auth_kind.is_none() {
            Some(UnreadyReason::NotConnected)
        } else if crate::providers::status::background_hold(
            &self.store,
            provider,
            crate::commands::now_ms(),
        ) == BackgroundHold::Held
        {
            // Plan limit, a plan that cannot be shared, a sign-in to reconnect or
            // an empty balance: background work waits until a request goes
            // through, apart from one probe per back-off window.
            Some(UnreadyReason::AccountWaiting)
        } else {
            None
        };
        Ok(ProviderInferenceReadiness {
            available: reason.is_none(),
            reason,
            auth_kind,
            provider_label: option.map(|item| item.label.into()),
            model_label: selected.map(|item| item.name),
        })
    }
    pub async fn infer(&self, request: ProviderInferenceRequest) -> ProviderInferenceReply {
        #[cfg(feature = "eval-harness")]
        let observation = {
            let mut rows = self
                .eval_observations
                .lock()
                .expect("eval observations lock");
            let index = rows.len();
            rows.push(json!({
                "call_index": index,
                "provider": request.provider,
                "model": request.model,
                "thinking_level": request.thinking_level,
                "run_options": request.run_options,
                "max_output_tokens": request.max_output_tokens,
                "timeout_ms": request.timeout_ms,
                "prompt_bytes": request.messages.iter().map(|message| message.content.len()).sum::<usize>(),
                "schema_bytes": serde_json::to_vec(&request.schema).map(|bytes| bytes.len()).ok(),
                "started_at": chrono::Utc::now().to_rfc3339(),
                "disposition": "incomplete",
                "duration_ms": null,
                "usage": null,
                "cost_usd": null,
                "diagnostic": {"support_outcome": null, "shutdown": null, "reply_read": null, "helper": null}
            }));
            (index, std::time::Instant::now())
        };
        let reply = self
            .infer_once(
                request,
                #[cfg(feature = "eval-harness")]
                observation.0,
            )
            .await;
        #[cfg(feature = "eval-harness")]
        {
            let mut rows = self
                .eval_observations
                .lock()
                .expect("eval observations lock");
            rows[observation.0]["disposition"] = json!(reply.disposition);
            rows[observation.0]["duration_ms"] = json!(observation.1.elapsed().as_millis());
            rows[observation.0]["usage"] = json!(reply.usage);
        }
        reply
    }

    /// Evaluation-only accounting: no prompts, completions or credential data.
    #[cfg(feature = "eval-harness")]
    pub(crate) fn eval_observations(&self) -> Vec<Value> {
        self.eval_observations
            .lock()
            .expect("eval observations lock")
            .clone()
    }

    #[cfg(feature = "eval-harness")]
    fn record_diagnostic(&self, index: usize, field: &str, value: Value) {
        // A diagnostic must not make an otherwise valid provider call fail.
        if let Ok(mut rows) = self.eval_observations.lock() {
            if let Some(row) = rows.get_mut(index) {
                row["diagnostic"][field] = value;
            }
        }
    }

    async fn infer_once(
        &self,
        request: ProviderInferenceRequest,
        #[cfg(feature = "eval-harness")] observation: usize,
    ) -> ProviderInferenceReply {
        let model = match self.model(&request.provider, &request.model) {
            Ok(model) => model,
            Err(_) => {
                return ProviderInferenceReply::not_sent("The selected model is unavailable.")
            }
        };
        if validate_request(&request, &model).is_err() {
            return ProviderInferenceReply::not_sent(
                "The inference request or model controls are invalid.",
            );
        }
        if !self
            .readiness(&request.provider, &request.model)
            .is_ok_and(|value| value.available)
        {
            return ProviderInferenceReply::not_sent("The model provider is not connected.");
        }
        let _admission = match self.admit() {
            Ok(lease) => lease,
            Err(_) => {
                return ProviderInferenceReply::not_sent(
                    "Model inference is unavailable during maintenance.",
                )
            }
        };
        let probe = match ProbePermit::begin(
            &self.store,
            &self.agent_data_dir,
            &request.provider,
            crate::commands::now_ms(),
        ) {
            Ok(permit) => permit,
            Err(()) => {
                return ProviderInferenceReply::not_sent(
                    "This account is waiting until a request goes through.",
                )
            }
        };
        if request.provider == google::PROVIDER {
            let service = self.clone();
            let (_cancel_on_drop, cancelled) = tokio::sync::oneshot::channel();
            // Keep account and maintenance ownership through child cleanup even if the
            // graph stops waiting while the platform is spawning the official client.
            return tokio::spawn(async move {
                let _lease = _admission;
                let support = &service.provider_support;
                let Ok(_account) = support.google_account.clone().try_read_owned() else {
                    return ProviderInferenceReply::not_sent("The Google connection is changing.");
                };
                if support.ensure_google_process_stopped().is_err() {
                    return ProviderInferenceReply::not_sent("The Google runtime is unavailable.");
                }
                let (reply, failure) =
                    google::inference::run(&service.artifacts, support, &request, cancelled).await;
                let (provider_failure, retry_after_secs) = failure.unzip();
                service.finish_reply(
                    &request.provider,
                    probe.as_ref(),
                    Ok(ParsedReply {
                        reply,
                        provider_failure,
                        retry_after_secs: retry_after_secs.flatten(),
                        diagnostic: None,
                    }),
                )
            })
            .await
            .unwrap_or_else(|_| ProviderInferenceReply::uncertain());
        }
        // Recheck under the gate. Only a dispatch (confirmed or uncertain)
        // consumes a due probe; local setup and spawn failures leave it due.
        // The bundled support command consumes this flag; it is never part of
        // the inference request, model context or provider payload.
        #[cfg(feature = "eval-harness")]
        let command = "/loupist-provider-inference eval-diagnostics";
        #[cfg(not(feature = "eval-harness"))]
        let command = "/loupist-provider-inference";
        let (outcome, reply_file) = match self
            .artifacts
            .inference_pool
            .run(
                &self.artifacts,
                &self.agent_data_dir,
                &request,
                command,
                Duration::from_millis(request.timeout_ms.saturating_add(15_000)),
                PiProcess::spawn_support,
            )
            .await
        {
            Ok(reply) => reply,
            Err(_) => {
                return ProviderInferenceReply::not_sent(
                    "The isolated request could not be prepared.",
                )
            }
        };
        if let Some(probe) = &probe {
            probe.record_support_failure(
                &self.store,
                &outcome.result,
                outcome.shutdown.is_err(),
                crate::commands::now_ms(),
            );
        }
        #[cfg(feature = "eval-harness")]
        {
            self.record_diagnostic(
                observation,
                "support_outcome",
                json!(support_outcome_kind(&outcome.result)),
            );
            self.record_diagnostic(
                observation,
                "shutdown",
                json!(if outcome.shutdown.is_ok() {
                    "completed"
                } else {
                    "failed"
                }),
            );
        }
        match outcome.result {
            Err(SupportFailure::Launch(_)) => {
                return ProviderInferenceReply::not_sent(
                    "The isolated model runtime could not start.",
                )
            }
            Err(SupportFailure::CancelledBeforeDispatch) => {
                return ProviderInferenceReply::not_sent(
                    "The model call was cancelled before dispatch.",
                )
            }
            Err(SupportFailure::Timeout) => {
                let mut reply = ProviderInferenceReply::uncertain();
                if matches!(&reply_file, Ok(parsed) if parsed.reply.body["status"] == "in_flight") {
                    reply.failure_kind = Some(InferenceFailureKind::TimedOut);
                }
                return reply;
            }
            Err(_) => return ProviderInferenceReply::uncertain(),
            Ok(()) if outcome.shutdown.is_err() => return ProviderInferenceReply::uncertain(),
            Ok(()) => {}
        }
        #[cfg(feature = "eval-harness")]
        {
            self.record_diagnostic(
                observation,
                "reply_read",
                json!(if reply_file.is_ok() {
                    "validated"
                } else {
                    "invalid_or_unreadable"
                }),
            );
            if let Ok(ParsedReply {
                diagnostic: Some(diagnostic),
                ..
            }) = &reply_file
            {
                self.record_diagnostic(observation, "helper", diagnostic.clone());
            }
        }
        self.finish_reply(&request.provider, probe.as_ref(), reply_file)
    }

    fn finish_reply(
        &self,
        provider: &str,
        probe: Option<&ProbePermit>,
        reply_file: Result<ParsedReply, ()>,
    ) -> ProviderInferenceReply {
        let (mut reply, provider_failure, retry_after_secs) = match reply_file {
            Ok(parsed) => (
                parsed.reply,
                parsed.provider_failure,
                parsed.retry_after_secs,
            ),
            Err(()) => (ProviderInferenceReply::uncertain(), None, None),
        };
        reply.account_hold = match provider_failure {
            Some(ProviderFailure::PlanLimit) => Some(AccountHold::PlanLimit),
            Some(ProviderFailure::OutOfCredit) => Some(AccountHold::OutOfCredit),
            _ => None,
        };
        if let Some(probe) = probe {
            probe.record_reply(&self.store, reply.disposition, crate::commands::now_ms());
        }
        self.record_outcome(provider, &reply, provider_failure, retry_after_secs);
        reply
    }

    /// The account's status follows background calls as it follows Chat: a
    /// plan limit holds, a completed call clears the hold, and a 429 rate
    /// limit records a bounded cooldown.
    fn record_outcome(
        &self,
        provider: &str,
        reply: &ProviderInferenceReply,
        failure: Option<ProviderFailure>,
        retry_after_secs: Option<u32>,
    ) {
        use crate::{domain::ChatFailureKind, providers::status::Trigger};
        if failure == Some(ProviderFailure::RateLimited)
            || (reply.disposition == ProviderInferenceDisposition::AccountRefused
                && retry_after_secs.is_some()
                && !matches!(
                    failure,
                    Some(
                        ProviderFailure::PlanLimit
                            | ProviderFailure::OutOfCredit
                            | ProviderFailure::PlanNotEligible
                            | ProviderFailure::NeedsReconnect
                    )
                ))
        {
            if crate::providers::status::record_rate_limit(
                &self.store,
                provider,
                retry_after_secs,
                crate::commands::now_ms(),
            )
            .is_err()
            {
                eprintln!("Loupist could not record a provider rate-limit cooldown");
            }
            return;
        }
        let trigger = if reply.disposition == ProviderInferenceDisposition::Completed {
            Some(Trigger::Success)
        } else {
            failure.and_then(|failure| {
                Some(Trigger::Failure(match failure {
                    ProviderFailure::PlanLimit => ChatFailureKind::PlanLimit,
                    ProviderFailure::PlanNotEligible => ChatFailureKind::PlanNotEligible,
                    ProviderFailure::OutOfCredit => ChatFailureKind::OutOfCredit,
                    ProviderFailure::NeedsReconnect => ChatFailureKind::NeedsReconnect,
                    _ => return None,
                }))
            })
        };
        let Some(trigger) = trigger else {
            return;
        };
        if crate::providers::status::record_in(
            &self.store,
            &self.agent_data_dir,
            &self.artifacts.app_data_dir,
            provider,
            trigger,
        )
        .is_err()
        {
            eprintln!("Loupist could not record a provider status change");
        }
    }
}

#[cfg(feature = "eval-harness")]
fn support_outcome_kind<E>(result: &Result<(), SupportFailure<E>>) -> &'static str {
    match result {
        Ok(()) => "completed",
        Err(SupportFailure::Launch(_)) => "launch_failed",
        Err(SupportFailure::Dispatch(_)) => "dispatch_failed",
        Err(SupportFailure::CancelledBeforeDispatch) => "cancelled_before_dispatch",
        Err(SupportFailure::Cancelled) => "cancelled",
        Err(SupportFailure::Timeout) => "timeout",
        Err(SupportFailure::Stopped) => "stopped",
        Err(SupportFailure::Rejected) => "rejected",
        Err(SupportFailure::ExtensionFailed) => "extension_failed",
        Err(SupportFailure::Operation(_)) => "operation_failed",
    }
}

/// Reconstruct a bounded fixed-field diagnostic. Never retain provider errors,
/// headers, URLs, prompt/schema text, or arbitrary extension payload fields.
#[cfg(feature = "eval-harness")]
fn inference_diagnostic(diagnostic: &Value) -> Option<Value> {
    if serde_json::to_vec(diagnostic).ok()?.len() > 1024 {
        return None;
    }
    let fields = diagnostic.as_object()?;
    if fields.len() != 7
        || fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "type"
                    | "phase"
                    | "failure_kind"
                    | "dispatched"
                    | "cancelled"
                    | "http_status"
                    | "stop_reason"
            )
        })
        || fields.get("type")?.as_str()? != "inference_diagnostic"
    {
        return None;
    }
    let phase = fields.get("phase")?.as_str()?;
    if !matches!(
        phase,
        "provider" | "response" | "json" | "schema" | "complete"
    ) {
        return None;
    }
    let failure_kind = fields.get("failure_kind")?;
    if !failure_kind.is_null()
        && !failure_kind.as_str().is_some_and(|kind| {
            matches!(
                kind,
                "payload_invalid"
                    | "retry_refused"
                    | "dispatch_marker_failed"
                    | "identity_mismatch"
                    | "incomplete_response"
                    | "content_type"
                    | "output_size"
                    | "invalid_json"
                    | "schema_mismatch"
                    | "cancelled"
                    | "timed_out"
                    | "provider_failure"
            )
        })
    {
        return None;
    }
    let http_status = fields.get("http_status")?;
    if !http_status.is_null()
        && !http_status
            .as_u64()
            .is_some_and(|status| (100..=599).contains(&status))
    {
        return None;
    }
    let stop_reason = fields.get("stop_reason")?;
    if !stop_reason.is_null()
        && !stop_reason.as_str().is_some_and(|reason| {
            matches!(
                reason,
                "stop" | "length" | "toolUse" | "error" | "aborted" | "other"
            )
        })
    {
        return None;
    }
    Some(json!({
        "phase": phase,
        "failure_kind": failure_kind,
        "dispatched": fields.get("dispatched")?.as_bool()?,
        "cancelled": fields.get("cancelled")?.as_bool()?,
        "http_status": http_status,
        "stop_reason": stop_reason,
    }))
}

fn validate_request(request: &ProviderInferenceRequest, model: &ConfiguredModel) -> Result<(), ()> {
    model.validate().map_err(|_| ())?;
    model
        .validate_thinking_level(&request.thinking_level)
        .map_err(|_| ())?;
    model
        .validate_run_options(&request.run_options)
        .map_err(|_| ())?;
    if request.provider != model.provider
        || request.model != model.model
        || request.messages.is_empty()
        || request.messages.len() > 32
        || request.messages.iter().any(|message| {
            !matches!(message.role.as_str(), "system" | "user" | "assistant")
                || message.content.is_empty()
        })
        || !request
            .messages
            .iter()
            .any(|message| message.role == "user")
        || serde_json::to_vec(&request.messages).map_err(|_| ())?.len() > 256 * 1024
        || !request.schema.is_object()
        || serde_json::to_vec(&request.schema).map_err(|_| ())?.len() > 64 * 1024
        || !(1..=32768).contains(&request.max_output_tokens)
        || u64::from(request.max_output_tokens) > model.max_tokens
        || !(1000..=300_000).contains(&request.timeout_ms)
    {
        return Err(());
    }
    Ok(())
}

fn write_request(path: &Path, request: &ProviderInferenceRequest) -> Result<(), ()> {
    let mut body = serde_json::to_value(request).map_err(|_| ())?;
    body["protocol"] = json!(PROTOCOL);
    body["type"] = json!("inference");
    let bytes = serde_json::to_vec(&body).map_err(|_| ())?;
    if bytes.len() > MAX_REQUEST_BYTES {
        return Err(());
    }
    let mut file = open_private_file_for_write(path)?;
    file.write_all(&bytes).map_err(|_| ())?;
    file.sync_all().map_err(|_| ())
}

fn open_private_file_for_write(path: &Path) -> Result<File, ()> {
    crate::fs::artifact_trust::ensure_private_regular_file(path).map_err(|_| ())?;
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = options.open(path).map_err(|_| ())?;
    if !file.metadata().map_err(|_| ())?.is_file() {
        return Err(());
    }
    file.set_len(0).map_err(|_| ())?;
    Ok(file)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileReply {
    protocol: String,
    #[serde(rename = "type")]
    result_type: String,
    disposition: ProviderInferenceDisposition,
    body: Value,
    usage: Option<Value>,
    /// The provider's own error text, only to classify it here. It never
    /// reaches the reply body, a log or the graph worker.
    #[serde(default)]
    provider_error: Option<String>,
    #[serde(default)]
    failure_kind: Option<crate::providers::inference::InferenceFailureKind>,
    #[serde(default)]
    retry_headers: Option<Value>,
    #[cfg(feature = "eval-harness")]
    #[serde(default)]
    diagnostic: Option<Value>,
}

pub(super) struct ParsedReply {
    pub reply: ProviderInferenceReply,
    #[cfg_attr(not(feature = "eval-harness"), allow(dead_code))]
    pub diagnostic: Option<Value>,
    pub provider_failure: Option<ProviderFailure>,
    pub retry_after_secs: Option<u32>,
}

fn valid_retry_headers(headers: &Value) -> bool {
    headers.as_object().is_some_and(|map| {
        map.len() <= 16
            && map.iter().all(|(key, value)| {
                crate::pi::provider_failure::RETRY_HEADERS.contains(&key.as_str())
                    && value.as_str().is_some_and(|text| text.len() <= 128)
            })
    })
}

fn valid_reply_usage(usage: &Value) -> bool {
    usage.as_object().is_some_and(|fields| {
        fields.iter().all(|(key, value)| match key.as_str() {
            "input" | "output" | "totalTokens" => value.is_u64(),
            "cacheRead" | "cacheWrite" => value.is_null() || value.is_u64(),
            "cost" => value.as_object().is_some_and(|cost| {
                cost.len() == 2
                    && value["total"]
                        .as_f64()
                        .is_some_and(|total| total.is_finite() && total >= 0.0)
                    && value["totalFromProvider"].is_boolean()
            }),
            _ => false,
        })
    })
}

fn read_reply(path: &Path) -> Result<ParsedReply, ()> {
    crate::fs::artifact_trust::ensure_private_regular_file(path).map_err(|_| ())?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW);
    let file = options.open(path).map_err(|_| ())?;
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_file() || metadata.len() > MAX_RESULT_BYTES {
        return Err(());
    }
    let mut bytes = Vec::new();
    file.take(MAX_RESULT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > MAX_RESULT_BYTES {
        return Err(());
    }
    let result: FileReply = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if result.protocol != PROTOCOL
        || result.result_type != "inference"
        || !result.body.is_object()
        || result
            .usage
            .as_ref()
            .is_some_and(|usage| !valid_reply_usage(usage))
        || result
            .retry_headers
            .as_ref()
            .is_some_and(|headers| !valid_retry_headers(headers))
    {
        return Err(());
    }
    #[cfg(feature = "eval-harness")]
    let diagnostic = result.diagnostic.as_ref().and_then(inference_diagnostic);
    #[cfg(not(feature = "eval-harness"))]
    let diagnostic = None;
    let retry_after_secs = crate::pi::provider_failure::retry_after_seconds(
        result.retry_headers.as_ref().unwrap_or(&Value::Null),
        result.provider_error.as_deref().unwrap_or(""),
        crate::commands::now_ms(),
    );
    let provider_failure = result
        .provider_error
        .as_deref()
        .map(ProviderFailure::classify);
    // The HTTP adapter owns dispatch certainty. Even a partial stream can
    // report zero output tokens and a recognizable account error.
    Ok(ParsedReply {
        reply: ProviderInferenceReply {
            disposition: result.disposition,
            body: result.body,
            usage: result.usage,
            failure_kind: result.failure_kind,
            account_hold: None,
        },
        diagnostic,
        provider_failure,
        retry_after_secs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_only_world_uses_the_offered_model_and_isolated_acp_account() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let app_dir = &state.artifacts.app_data_dir;
        let fixtures = app_dir.join("fixtures");
        fs::create_dir_all(&fixtures).unwrap();
        let peer = fixtures.join("antigravity-acp");
        fs::write(
            &peer,
            include_bytes!("../commands/tests/fixtures/google_world.py"),
        )
        .unwrap();
        fs::set_permissions(&peer, fs::Permissions::from_mode(0o700)).unwrap();
        let service = ProviderInferenceService::from_state(&state).unwrap();
        assert!(state.artifacts.pi.is_none());
        let hydrogen = "gemini-4-hydrogen";
        let neon = "gemini-4-neon";
        let readiness = || service.readiness(google::PROVIDER, hydrogen).unwrap();
        assert_eq!(readiness().reason, Some(UnreadyReason::NotConnected));
        let root = app_dir.join("official-clients/google-personal");
        fs::create_dir_all(&root).unwrap();
        let model = |id: &str| {
            json!({"id": id, "name": "Gemini fixture",
            "thinking_level_map": {"low":"LOW","high":"HIGH"}})
        };
        let snapshot = root.join("connected-models.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&snapshot).unwrap();
        fs::write(&snapshot, json!([model(neon)]).to_string()).unwrap();
        assert_eq!(
            readiness().reason,
            Some(UnreadyReason::ChooseConnectedModel)
        );
        assert_eq!(
            service
                .world_models()
                .unwrap()
                .recommend(None)
                .unwrap()
                .model,
            neon
        );
        fs::write(&snapshot, json!([model(neon), model(hydrogen)]).to_string()).unwrap();
        assert!(readiness().available);
        assert_eq!(
            service
                .world_models()
                .unwrap()
                .recommend(None)
                .unwrap()
                .model,
            hydrogen
        );
        assert_eq!(
            crate::providers::world_defaults::WorldModels::load(&state)
                .unwrap()
                .recommend(None)
                .unwrap()
                .thinking_level,
            "low"
        );
        let auth = app_dir.join("pi/auth.json");
        assert_eq!(auth.parent().unwrap(), service.agent_data_dir);
        fs::create_dir_all(auth.parent().unwrap()).unwrap();
        fs::write(&auth, b"unreadable as a Pi credential").unwrap();
        let request = |mode: &str| ProviderInferenceRequest {
            provider: google::PROVIDER.into(),
            model: hydrogen.into(),
            thinking_level: "low".into(),
            run_options: Default::default(),
            max_output_tokens: 128,
            timeout_ms: if mode == "timeout" { 1000 } else { 10000 },
            messages: vec![ProviderInferenceMessage {
                role: "user".into(),
                content: mode.into(),
            }],
            schema: json!({"type":"object", "properties":{"claims":{"type":"array","items":{"type":"string"}}},
                "required":["claims"], "additionalProperties": false}),
        };
        let reply = service.infer(request("valid")).await;
        assert_eq!(
            reply.disposition,
            ProviderInferenceDisposition::Completed,
            "{reply:?}"
        );
        assert_eq!(reply.body, json!({"claims":["ok"]}));
        assert_eq!(reply.usage.unwrap()["output"], 8);
        for (mode, kind) in [
            ("invalid", InferenceFailureKind::InvalidJson),
            ("schema", InferenceFailureKind::SchemaMismatch),
            ("oversized", InferenceFailureKind::OutputSize),
            ("tool", InferenceFailureKind::ProviderFailure),
            ("timeout", InferenceFailureKind::TimedOut),
        ] {
            let reply = service.infer(request(mode)).await;
            assert_eq!(reply.failure_kind, Some(kind), "{reply:?}");
            assert_eq!(reply.disposition, ProviderInferenceDisposition::Uncertain);
        }
        let lock = state.provider_support.google_account.write().await;
        assert_eq!(
            service.infer(request("valid")).await.disposition,
            ProviderInferenceDisposition::NotSent
        );
        drop(lock);
        let before_throttle = crate::commands::now_ms();
        let throttled = service.infer(request("throttled")).await;
        assert_eq!(throttled.account_hold, None);
        assert_eq!(
            throttled.disposition,
            ProviderInferenceDisposition::Uncertain
        );
        let retry_at = crate::providers::status::rate_limit_until(
            &state.store,
            google::PROVIDER,
            before_throttle,
        )
        .unwrap();
        assert!(retry_at >= before_throttle + 25_000);
        state
            .store
            .provider_cooldown_clear(google::PROVIDER)
            .unwrap();
        let reply = service.infer(request("limited")).await;
        assert_eq!(reply.account_hold, Some(AccountHold::PlanLimit));
        assert_eq!(readiness().reason, Some(UnreadyReason::AccountWaiting));
        assert_eq!(
            service.infer(request("valid")).await.disposition,
            ProviderInferenceDisposition::NotSent
        );
        assert_eq!(fs::read(auth).unwrap(), b"unreadable as a Pi credential");
    }

    #[test]
    fn probe_preparation_and_launch_failures_leave_the_window_due_and_dispatch_spends_it() {
        use crate::providers::status::{self, CredentialKind, Trigger};
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let agent = state.pi_agent_data_dir().unwrap();
        status::record(&state, "xai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        status::record(
            &state,
            "xai",
            Trigger::Failure(crate::domain::ChatFailureKind::PlanLimit),
        )
        .unwrap();
        let now = status::load(&state, "xai")
            .unwrap()
            .unwrap()
            .notice
            .unwrap()
            .at_ms
            + status::PROBE_WINDOW_MS;
        let permit = ProbePermit::begin(&state.store, &agent, "xai", now)
            .unwrap()
            .unwrap();
        assert!(ProbePermit::begin(&state.store, &agent, "xai", now).is_err());
        assert_eq!(state.store.provider_probe_at("xai").unwrap(), None);
        drop(permit); // Local preparation was cancelled.
        let permit = ProbePermit::begin(&state.store, &agent, "xai", now)
            .unwrap()
            .unwrap();
        for outcome in [
            Err(SupportFailure::<()>::Launch(
                crate::pi::PiError::UntrustedRuntime,
            )),
            Err(SupportFailure::CancelledBeforeDispatch),
        ] {
            permit.record_support_failure(&state.store, &outcome, false, now);
            assert_eq!(state.store.provider_probe_at("xai").unwrap(), None);
        }
        // A support result can still report that the provider call was not sent.
        permit.record_support_failure(&state.store, &Ok::<_, SupportFailure<()>>(()), false, now);
        permit.record_reply(&state.store, ProviderInferenceDisposition::NotSent, now);
        assert_eq!(state.store.provider_probe_at("xai").unwrap(), None);
        // A partially written command is uncertain and must count as an attempt.
        permit.record_support_failure(
            &state.store,
            &Err(SupportFailure::<()>::Dispatch(
                crate::pi::PiError::WriteTimeout,
            )),
            false,
            now,
        );
        assert_eq!(state.store.provider_probe_at("xai").unwrap(), Some(now));
        drop(permit);
        assert!(ProbePermit::begin(&state.store, &agent, "xai", now).is_err());
        let permit = ProbePermit::begin(&state.store, &agent, "xai", now + status::PROBE_WINDOW_MS)
            .unwrap()
            .unwrap();
        permit.record_reply(
            &state.store,
            ProviderInferenceDisposition::Completed,
            now + status::PROBE_WINDOW_MS,
        );
        assert_eq!(
            state.store.provider_probe_at("xai").unwrap(),
            Some(now + status::PROBE_WINDOW_MS)
        );
        // Healthy accounts do not serialize their inference behind this gate.
        assert!(ProbePermit::begin(&state.store, &agent, "openai", now)
            .unwrap()
            .is_none());
        assert!(ProbePermit::begin(&state.store, &agent, "openai", now)
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn background_inference_and_provider_controls_coexist_but_both_block_updates() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let service = ProviderInferenceService::from_state(&state).unwrap();

        for inference_first in [true, false] {
            let (inference, support) = if inference_first {
                let inference = service.admit().unwrap();
                (
                    inference,
                    state.provider_support.acquire_oauth().await.unwrap(),
                )
            } else {
                let support = state.provider_support.acquire_oauth().await.unwrap();
                (service.admit().unwrap(), support)
            };
            assert_eq!(
                state
                    .provider_support
                    .try_acquire_search()
                    .unwrap_err()
                    .code,
                "conflict"
            );
            let blockers = state.maintenance.begin_update().unwrap_err();
            assert!(blockers
                .iter()
                .any(|item| item.kind == "provider_inference"));
            assert!(blockers.iter().any(|item| item.kind == "provider_support"));
            drop(support);
            drop(inference);

            let update = state.maintenance.begin_update().unwrap();
            assert_eq!(service.admit().unwrap_err().code, "maintenance_active");
            drop(update);
        }
    }

    #[test]
    fn background_calls_hold_on_a_plan_limit_and_clear_it_when_one_goes_through() {
        use crate::providers::status::{background_hold, record, CredentialKind, Trigger};
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let service = ProviderInferenceService::from_state(&state).unwrap();
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        let now = crate::commands::now_ms;
        // World processing hit the plan limit while Chat used another account.
        service.record_outcome(
            "openai",
            &ProviderInferenceReply::uncertain(),
            Some(ProviderFailure::PlanLimit),
            None,
        );
        assert_ne!(
            background_hold(&state.store, "openai", now()),
            BackgroundHold::Clear
        );
        // An outage or a call that never left neither holds nor releases.
        service.record_outcome(
            "openai",
            &ProviderInferenceReply::uncertain(),
            Some(ProviderFailure::Unavailable),
            None,
        );
        service.record_outcome("openai", &ProviderInferenceReply::not_sent("x"), None, None);
        assert_ne!(
            background_hold(&state.store, "openai", now()),
            BackgroundHold::Clear
        );
        // The window's probe went through: the plan recovered.
        let completed = ProviderInferenceReply {
            disposition: ProviderInferenceDisposition::Completed,
            body: json!({}),
            usage: None,
            failure_kind: None,
            account_hold: None,
        };
        service.record_outcome("openai", &completed, None, None);
        assert_eq!(
            background_hold(&state.store, "openai", now()),
            BackgroundHold::Clear
        );
    }

    #[test]
    fn reply_reader_rejects_truncation_wrong_contract_and_unbounded_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reply");
        crate::fs::artifact_trust::ensure_private_regular_file(&path).unwrap();
        let ordinary = json!({"protocol":PROTOCOL,"type":"inference","disposition":"completed","body":{"entities":[]},"usage":{"input":500,"output":120,"cost":{"total":0,"totalFromProvider":false}}});
        let mut unknown_field = ordinary.clone();
        unknown_field["unexpected"] = json!("private value");
        let mut unbounded_cost = ordinary.clone();
        unbounded_cost["usage"]["cost"]["extra"] = json!("private value");
        for value in [
            json!({"protocol":PROTOCOL,"type":"inference","disposition":"completed","body":{},"usage":{"headers":"secret"}}),
            json!({"protocol":"wrong","type":"inference","disposition":"completed","body":{},"usage":null}),
            unknown_field,
            unbounded_cost,
        ] {
            std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
            assert!(read_reply(&path).is_err());
        }
        std::fs::write(&path, b"{\"protocol\":").unwrap();
        assert!(read_reply(&path).is_err());
        std::fs::write(&path, serde_json::to_vec(&ordinary).unwrap()).unwrap();
        let parsed = read_reply(&path).unwrap();
        let reply = parsed.reply;
        assert_eq!(parsed.provider_failure, None);
        let mut null_cache = ordinary.clone();
        null_cache["usage"]["cacheRead"] = Value::Null;
        std::fs::write(&path, serde_json::to_vec(&null_cache).unwrap()).unwrap();
        assert!(read_reply(&path).is_ok());
        let mut limited = json!({"protocol":PROTOCOL,"type":"inference","disposition":"uncertain","body":{"status":"uncertain","message":"host copy"},"usage":null});
        limited["provider_error"] =
            json!("429 {\"error\":{\"code\":\"subscription_sharing_usage_limit_exceeded\"}}");
        std::fs::write(&path, serde_json::to_vec(&limited).unwrap()).unwrap();
        let parsed_limited = read_reply(&path).unwrap();
        assert_eq!(
            parsed_limited.provider_failure,
            Some(ProviderFailure::PlanLimit)
        );
        assert!(!parsed_limited
            .reply
            .body
            .to_string()
            .contains("subscription_sharing"));
        assert_eq!(reply.disposition, ProviderInferenceDisposition::Completed);
        assert_eq!(reply.usage.as_ref(), Some(&ordinary["usage"]));
    }

    #[test]
    fn a_partial_stream_rate_limit_keeps_the_adapter_disposition_despite_zero_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reply");
        crate::fs::artifact_trust::ensure_private_regular_file(&path).unwrap();
        let partial = json!({"protocol": PROTOCOL, "type": "inference", "disposition": "uncertain",
            "body": {"status": "uncertain"}, "usage": {"output": 0}, "failure_kind": "incomplete_response",
            "provider_error": "rate_limit_exceeded"});
        std::fs::write(&path, serde_json::to_vec(&partial).unwrap()).unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let service = ProviderInferenceService::from_state(&state).unwrap();
        let reply = service.finish_reply("openai", None, read_reply(&path));
        assert!(crate::providers::status::rate_limit_until(
            &state.store,
            "openai",
            crate::commands::now_ms()
        )
        .is_some());
        assert_eq!(reply.disposition, ProviderInferenceDisposition::Uncertain);
    }

    #[test]
    fn rate_limit_refusal_parses_retry_after_records_cooldown_and_keeps_account_connected() {
        use crate::providers::status::{
            background_hold, load, rate_limit_until, record, CredentialKind, ProviderState,
            Trigger, PROBE_WINDOW_MS,
        };
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let service = ProviderInferenceService::from_state(&state).unwrap();
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();

        let path = dir.path().join("reply_429");
        crate::fs::artifact_trust::ensure_private_regular_file(&path).unwrap();
        let valid_429 = json!({
            "protocol": PROTOCOL,
            "type": "inference",
            "disposition": "account_refused",
            "body": {"status": "account_refused", "message": "Refused"},
            "usage": null,
            "failure_kind": "provider_failure",
            "provider_error": "429 Too Many Requests",
            "retry_headers": {"retry-after": "25"}
        });
        std::fs::write(&path, serde_json::to_vec(&valid_429).unwrap()).unwrap();
        let parsed = read_reply(&path).unwrap();
        assert_eq!(
            parsed.reply.disposition,
            ProviderInferenceDisposition::AccountRefused
        );
        assert_eq!(parsed.provider_failure, Some(ProviderFailure::RateLimited));
        assert_eq!(parsed.retry_after_secs, Some(25));

        let mut evil_headers = valid_429.clone();
        evil_headers["retry_headers"] = json!({"x-evil-header": "secret"});
        std::fs::write(&path, serde_json::to_vec(&evil_headers).unwrap()).unwrap();
        assert!(read_reply(&path).is_err());

        service.record_outcome(
            "openai",
            &parsed.reply,
            parsed.provider_failure,
            parsed.retry_after_secs,
        );
        let row = load(&state, "openai").unwrap().unwrap();
        assert_eq!(row.state, ProviderState::Connected);
        assert_eq!(row.notice, None);
        let now = crate::commands::now_ms();
        let until = rate_limit_until(&state.store, "openai", now).unwrap();
        assert!(until >= now + 20_000 && until <= now + 30_000);
        assert_eq!(
            background_hold(&state.store, "openai", now),
            BackgroundHold::Held
        );

        let completed = ProviderInferenceReply {
            disposition: ProviderInferenceDisposition::Completed,
            body: json!({}),
            usage: None,
            failure_kind: None,
            account_hold: None,
        };
        service.record_outcome("openai", &completed, None, None);
        assert!(rate_limit_until(&state.store, "openai", now).is_none());
        assert_eq!(
            background_hold(&state.store, "openai", now),
            BackgroundHold::Clear
        );

        // A 30-minute PlanLimit probe returning AccountRefused re-claims the probe window without unholding.
        service.record_outcome(
            "openai",
            &ProviderInferenceReply::uncertain(),
            Some(ProviderFailure::PlanLimit),
            None,
        );
        let limited_at = load(&state, "openai")
            .unwrap()
            .unwrap()
            .notice
            .unwrap()
            .at_ms;
        let probe_at = limited_at + PROBE_WINDOW_MS;
        let agent = state.pi_agent_data_dir().unwrap();
        let permit = ProbePermit::begin(&state.store, &agent, "openai", probe_at)
            .unwrap()
            .unwrap();
        permit.record_reply(
            &state.store,
            ProviderInferenceDisposition::AccountRefused,
            probe_at,
        );
        assert_eq!(
            state.store.provider_probe_at("openai").unwrap(),
            Some(probe_at)
        );
        assert_eq!(
            background_hold(&state.store, "openai", probe_at + 1),
            BackgroundHold::Held
        );
    }
}
