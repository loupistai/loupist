use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

use fs2::FileExt;
use serde::Serialize;
#[cfg(not(windows))]
use std::fs::OpenOptions;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use tauri::{AppHandle, Manager};

#[cfg(windows)]
use crate::fs::windows::{filesystem_identity, open_regular_no_reparse};
use crate::{
    chat::control::{AcceptedChatControl, ChatControlHandle},
    finance_data::FinanceDataService,
    fs::artifact_trust::{ensure_private_directory, ensure_private_regular_file},
    fs::secure_delete::SecureDeletionRoot,
    pi::execution::PiExecutionConfig,
    pi::PiLaunchConfig,
    process_lease::recover_orphaned_processes,
    providers::catalog::{
        catalog_view, provider_credential_from_environment, ConfiguredModel, ModelCatalog,
        ModelCatalogView, ModelVisibility,
    },
    providers::connection::ProviderModelDiscoveryCache,
    providers::support::ProviderSupportCoordinator,
    runs::coordinator::{RunCoordinator, RunKind, RunRegistration, RunSpec, RunTarget},
    runs::maintenance::MaintenanceCoordinator,
    store::deletion,
    store::SqliteStore,
    updater::UpdateCoordinator,
    web::browser::BrowserManager,
};

mod error_code;
pub use error_code::CommandErrorCode;

#[cfg(any(test, feature = "eval-harness"))]
use crate::process_lease::prepare_lease_directory;

const APP_INSTANCE_CONFLICT_CODE: &str = "app_instance_conflict";
#[cfg(any(not(feature = "e2e"), test))]
use crate::PRODUCTION_APP_IDENTIFIER;
#[cfg(any(test, feature = "e2e"))]
pub(crate) const LIVE_PI_AGENT_DATA_DIR_ENV: &str = "LOUPIST_LIVE_PI_AGENT_DATA_DIR";

/// A failed command, as the renderer receives it.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CommandError {
    pub code: CommandErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub detail: Option<serde_json::Value>,
}

impl CommandError {
    pub fn new(code: impl Into<CommandErrorCode>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            detail: None,
        }
    }

    pub fn with_detail(
        code: impl Into<CommandErrorCode>,
        message: impl Into<String>,
        detail: serde_json::Value,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            detail: Some(detail),
        }
    }

    pub fn unavailable(component: &str) -> Self {
        Self::new(
            CommandErrorCode::parse(&format!("{component}_unavailable")),
            format!("{component} is not available in this Loupist build"),
        )
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(CommandErrorCode::InvalidRequest, message)
    }

    pub fn not_found(kind: &str) -> Self {
        Self::new(CommandErrorCode::NotFound, format!("{kind} was not found"))
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(CommandErrorCode::Conflict, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(CommandErrorCode::Internal, message)
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}", self.message)
    }
}

impl std::error::Error for CommandError {}

#[derive(Clone)]
pub struct PiArtifacts {
    pub executable: PathBuf,
    pub runtime_dir: PathBuf,
    pub extension: PathBuf,
    pub provider_extension: PathBuf,
    pub system_prompt: PathBuf,
    pub provider: String,
    pub model: String,
    pub thinking_level: String,
    pub run_options: std::collections::BTreeMap<String, String>,
    pub provider_credential: Option<(String, String)>,
}

impl PiArtifacts {
    pub fn launch_config(
        &self,
        app_data_dir: &Path,
        loupist_id: &str,
        run_id: &str,
        working_dir: PathBuf,
        broker_socket: PathBuf,
        broker_token: String,
    ) -> PiLaunchConfig {
        PiLaunchConfig {
            executable: self.executable.clone(),
            runtime_dir: self.runtime_dir.clone(),
            extension: self.extension.clone(),
            system_prompt: self.system_prompt.clone(),
            // Pi authentication and provider settings are app-scoped. Chat
            // supplies a stable, session-private CWD; run-private capability
            // files remain isolated below the separate private run directory.
            agent_data_dir: app_data_dir.join("pi"),
            working_dir,
            private_run_dir: app_data_dir.join("runs").join(loupist_id).join(run_id),
            lease_dir: app_data_dir.join("process-leases"),
            broker_socket,
            broker_token,
            provider: self.provider.clone(),
            model: self.model.clone(),
            thinking_level: self.thinking_level.clone(),
            run_options: self.run_options.clone(),
            provider_credential: self.provider_credential.clone(),
            pi_settings: Default::default(),
            host_context: None,
            skill_files: Vec::new(),
            session: None,
        }
    }
}

#[derive(Clone)]
pub struct AppArtifacts {
    pub app_data_dir: PathBuf,
    /// Holds `run_python`'s compiled-module cache: `app_data_dir`, except that
    /// an eval run shares one warmed cache across its disposable app profiles.
    pub python_cache_root: PathBuf,
    pub broker_dir: PathBuf,
    pub process_lease_dir: PathBuf,
    pub deletion_root: Arc<SecureDeletionRoot>,
    pub pi: Option<PiArtifacts>,
    pub(crate) inference_pool: Arc<crate::providers::inference::InferencePool>,
    pub mcp_runtimes: BTreeMap<String, crate::mcp::BundledMcpRuntime>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum QuarantineSource {
    Deletion,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum LoupistAvailability {
    Available,
    WorkspaceUnavailable,
    /// The folder is in a pre-ladder development format; it is refused, never migrated.
    EarlierVersion,
    /// A newer Loupist saved the folder; it is refused and left untouched.
    NewerVersion,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LoupistAccess {
    Visible(LoupistAvailability),
    Hidden,
}

pub(crate) struct AppInstanceLock {
    _file: File,
}

impl Drop for AppInstanceLock {
    fn drop(&mut self) {
        // A forked child can briefly retain this open description before exec.
        // Release ownership instead of waiting for every copy to close.
        let _ = FileExt::unlock(&self._file);
    }
}

impl AppInstanceLock {
    pub(crate) fn acquire(app_data_dir: &Path) -> Result<Self, CommandError> {
        let lock_path = app_data_dir.join("loupist.instance.lock");
        #[cfg(windows)]
        if matches!(std::fs::symlink_metadata(&lock_path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            ensure_private_regular_file(&lock_path)
                .map_err(|error| CommandError::internal(error.to_string()))?;
        }
        #[cfg(not(windows))]
        ensure_private_regular_file(&lock_path)
            .map_err(|error| CommandError::internal(error.to_string()))?;
        #[cfg(windows)]
        let file = {
            let file = open_regular_no_reparse(&lock_path)
                .map_err(|error| CommandError::internal(error.to_string()))?;
            let reopened = open_regular_no_reparse(&lock_path)
                .map_err(|error| CommandError::internal(error.to_string()))?;
            let identity = filesystem_identity(&file)
                .map_err(|error| CommandError::internal(error.to_string()))?;
            let reopened_identity = filesystem_identity(&reopened)
                .map_err(|error| CommandError::internal(error.to_string()))?;
            if identity != reopened_identity {
                return Err(CommandError::internal(
                    "instance lock path changed while opening",
                ));
            }
            file
        };
        #[cfg(not(windows))]
        let file = {
            let mut options = OpenOptions::new();
            options.truncate(false).read(true).write(true);
            #[cfg(unix)]
            options.custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW);
            options
                .open(lock_path)
                .map_err(|error| CommandError::internal(error.to_string()))?
        };
        file.try_lock_exclusive().map_err(|error| {
            CommandError::new(
                APP_INSTANCE_CONFLICT_CODE,
                format!("another Loupist instance already owns this app data ({error})"),
            )
        })?;
        Ok(Self { _file: file })
    }
}

pub(crate) fn is_app_instance_conflict(error: &CommandError) -> bool {
    error.code == APP_INSTANCE_CONFLICT_CODE
}

#[derive(Clone)]
pub struct AppState {
    #[cfg(feature = "eval-harness")]
    pub(crate) eval_pi_agent_dir: Option<PathBuf>,
    pub(crate) scheduled: crate::scheduled_tasks::ScheduledSupervisor,
    pub store: Arc<SqliteStore>,
    pub(crate) credential_environment: Arc<str>,
    pub(crate) credential_presence: crate::finance_credentials::PresencePass,
    pub(crate) key_permission_batch: crate::marketplace::key_permission::PermissionBatch,
    pub(crate) custom_services:
        Arc<std::sync::Mutex<Option<crate::custom_connections::service::SharedService>>>,
    pub artifacts: Arc<AppArtifacts>,
    pub(crate) mcp_pool: crate::mcp::pool::McpProcessPool,
    pub finance_data: Arc<FinanceDataService>,
    pub(crate) fx_reference: Arc<crate::finance_data::fx::FxService>,
    pub run_coordinator: RunCoordinator,
    pub(crate) pending_saves: crate::commands::chat_runtime::saves::Scheduler,
    #[cfg(test)]
    pub(crate) exit_shutdown: Arc<tokio::sync::OnceCell<Result<(), CommandError>>>,
    #[cfg(not(test))]
    exit_shutdown: Arc<tokio::sync::OnceCell<Result<(), CommandError>>>,
    pub(crate) instance_id: Arc<str>,
    pub(crate) attention: Arc<crate::commands::attention::AttentionRuntime>,
    pub(crate) bot_inbox: crate::chat::bot_inbox::Runtime,
    pub(crate) live_handoffs: crate::chat::live::LiveChats,
    pub(crate) created_handoffs: crate::chat::handoff::CreatedDispatcher,
    pub provider_support: ProviderSupportCoordinator,
    pub(crate) provider_model_cache: ProviderModelDiscoveryCache,
    pub maintenance: MaintenanceCoordinator,
    pub updates: UpdateCoordinator,
    pub browser: BrowserManager,
    pub(crate) number_replay_cache: crate::commands::ReplayCache,
    pub(crate) workbook_cache: crate::python_run::workbook::WorkbookCache,
    quarantined_loupists: Arc<RwLock<HashMap<String, HashMap<QuarantineSource, String>>>>,
    _instance_lock: Arc<AppInstanceLock>,
    model_catalog: Arc<RwLock<ModelCatalog>>,
    pub(crate) fresh_install: bool,
    pub graph: crate::knowledge::GraphSupervisor,
    /// Writes what the user follows to every Loupist once a burst of follows settles.
    pub(crate) price_setup: crate::commands::assets::setup::PriceSetup,
    pub(crate) followed: crate::commands::knowledge::FollowedSync,
    /// What sharing commands remember between calls: saved copies, sign-in, update checks.
    pub(crate) sharing: crate::sharing::commands::SharingSession,
}

/// Runs synchronous storage or keychain work on the blocking pool, leaving
/// both the main thread and the async command workers free.
pub(crate) async fn off_main_thread<T: Send + 'static>(
    state: &AppState,
    work: impl FnOnce(&AppState) -> Result<T, CommandError> + Send + 'static,
) -> Result<T, CommandError> {
    let state = state.clone();
    tauri::async_runtime::spawn_blocking(move || work(&state))
        .await
        .map_err(|_| CommandError::internal("a background task stopped unexpectedly"))?
}

#[derive(Clone)]
pub enum ResolvedExecution {
    Pi(Box<PiExecutionConfig>),
    AntigravityAcp {
        model: Box<ConfiguredModel>,
        thinking_level: String,
    },
}

impl ResolvedExecution {
    pub fn model(&self) -> &ConfiguredModel {
        match self {
            Self::Pi(config) => &config.model,
            Self::AntigravityAcp { model, .. } => model,
        }
    }

    pub fn thinking_level(&self) -> &str {
        match self {
            Self::Pi(config) => &config.thinking_level,
            Self::AntigravityAcp { thinking_level, .. } => thinking_level,
        }
    }

    pub fn run_options(&self) -> std::collections::BTreeMap<String, String> {
        match self {
            Self::Pi(config) => config.run_options.clone(),
            Self::AntigravityAcp { .. } => Default::default(),
        }
    }

    pub fn model_lock(&self) -> crate::providers::catalog::ExecutionModelLock {
        match self {
            Self::Pi(config) => config.model_lock(),
            Self::AntigravityAcp {
                model,
                thinking_level,
            } => crate::providers::catalog::ExecutionModelLock::from_model(
                model,
                thinking_level,
                &Default::default(),
            ),
        }
    }
}

impl AppState {
    #[cfg(feature = "eval-harness")]
    pub(crate) fn for_eval(app_data_dir: PathBuf) -> Self {
        Self::for_test_with_store(app_data_dir, true, true)
    }
    pub(crate) fn loupist_files_root(
        &self,
        loupist_id: &str,
    ) -> Result<Arc<SecureDeletionRoot>, CommandError> {
        if !self.store.is_folder_catalog() {
            return Ok(self.artifacts.deletion_root.clone());
        }
        let dir = self
            .store
            .loupist_data_dir(loupist_id)
            .map_err(crate::commands::map_store)?;
        Ok(Arc::new(SecureDeletionRoot::open(&dir)?))
    }

    pub(crate) fn data_directory(app: &AppHandle) -> Result<PathBuf, CommandError> {
        #[cfg(not(feature = "e2e"))]
        let user_home = app
            .path()
            .home_dir()
            .map_err(|error| CommandError::internal(error.to_string()))?;

        #[cfg(feature = "e2e")]
        let requested_app_data_dir = {
            if app.config().identifier != crate::E2E_APP_IDENTIFIER {
                return Err(CommandError::internal(
                    "the E2E build requires the isolated E2E app identifier",
                ));
            }
            e2e_app_data_dir(std::env::var_os("LOUPIST_E2E_APP_DATA_DIR").map(PathBuf::from))?
        };
        #[cfg(not(feature = "e2e"))]
        let requested_app_data_dir =
            app_data_dir_for_build(user_home, app.config().identifier.as_str());
        Ok(requested_app_data_dir)
    }

    pub(crate) fn initialize_in(app: &AppHandle, directory: &Path) -> Result<Self, CommandError> {
        let app_data_dir = pin_app_data_dir(directory)?;
        let instance_lock = Arc::new(AppInstanceLock::acquire(&app_data_dir)?);

        let process_lease_dir = app_data_dir.join("process-leases");
        ensure_private_directory(&process_lease_dir)
            .map_err(|error| CommandError::internal(error.to_string()))?;
        recover_orphaned_processes(&process_lease_dir)
            .map_err(|error| CommandError::internal(error.to_string()))?;

        for child in ["browser-profile", "loupists", "mcp-pool", "pi", "runs"] {
            ensure_private_directory(&app_data_dir.join(child))
                .map_err(|error| CommandError::internal(error.to_string()))?;
        }
        let mcp_pool = crate::mcp::pool::McpProcessPool::prepare(app_data_dir.join("mcp-pool"))
            .map_err(CommandError::internal)?;
        let deletion_root = Arc::new(SecureDeletionRoot::open(&app_data_dir)?);
        crate::runs::scratch::sweep_stale_runs(&deletion_root)?;
        let broker_dir = transient_broker_directory();
        ensure_private_directory(&broker_dir)
            .map_err(|error| CommandError::internal(error.to_string()))?;

        let database_path = app_data_dir.join("catalog.sqlite3");
        let (store, fresh_catalog) = open_app_store(&database_path)?;
        let credential_environment = store
            .initialize_host_environment()
            .map_err(crate::commands::map_store)?;
        let fresh_install = fresh_catalog;
        let deletion_recovery = deletion::recover(&store, &deletion_root)?;
        crate::store::pending_save::startup(&store).map_err(crate::commands::map_store)?;
        let model_catalog = store
            .get_model_catalog()
            .map_err(|error| CommandError::internal(error.to_string()))?
            .unwrap_or_default();
        let resource_dir = app_resource_dir(app);
        #[cfg(debug_assertions)]
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));

        let pi_executable_candidates = resource_dir
            .iter()
            .map(|directory| {
                directory
                    .join("pi-runtime")
                    .join(platform_binary("loupist-pi"))
            })
            .collect::<Vec<_>>();
        #[cfg(debug_assertions)]
        let pi_executable_candidates = {
            let mut candidates = pi_executable_candidates;
            candidates.extend([manifest_dir
                .join("resources/pi-runtime")
                .join(platform_binary("loupist-pi"))]);
            candidates
        };
        let pi_executable = resolve_file(pi_executable_candidates);

        let pi_runtime_candidates = resource_dir
            .iter()
            .map(|directory| directory.join("pi-runtime"))
            .collect::<Vec<_>>();
        #[cfg(debug_assertions)]
        let pi_runtime_candidates = {
            let mut candidates = pi_runtime_candidates;
            candidates.push(manifest_dir.join("resources/pi-runtime"));
            candidates
        };
        let pi_runtime_dir = resolve_directory(pi_runtime_candidates);
        let mcp_runtimes = pi_runtime_dir
            .as_deref()
            .map(|root| crate::mcp::discover_bundled_runtimes(root, &process_lease_dir))
            .unwrap_or_default();

        let agent_candidates = resource_dir
            .iter()
            .map(|directory| directory.join("loupist-agent"))
            .collect::<Vec<_>>();
        #[cfg(debug_assertions)]
        let agent_candidates = {
            let mut candidates = agent_candidates;
            candidates.push(manifest_dir.join("../agent"));
            candidates
        };
        let agent_resource = resolve_directory(agent_candidates);
        let pi = resolve_pi_artifacts(pi_executable, pi_runtime_dir, agent_resource);

        let finance_data = Arc::new(
            FinanceDataService::new()
                .map_err(|error| CommandError::internal(error.to_string()))?
                .with_krx_daily_cache(app_data_dir.join("cache").join("krx-daily"))
                .with_dart_directory_cache(app_data_dir.join("cache").join("opendart")),
        );
        let store = Arc::new(store);
        let maintenance = MaintenanceCoordinator::default();
        let updates = UpdateCoordinator::new_in(store.clone(), app_data_dir.clone())?;
        let quarantined_loupists = deletion_recovery
            .quarantined_loupists
            .into_iter()
            .map(|(loupist_id, reason)| {
                (
                    loupist_id,
                    HashMap::from([(QuarantineSource::Deletion, reason)]),
                )
            })
            .collect::<HashMap<_, _>>();
        let artifacts = Arc::new(AppArtifacts {
            broker_dir,
            process_lease_dir,
            deletion_root,
            app_data_dir: app_data_dir.clone(),
            python_cache_root: app_data_dir.clone(),
            pi,
            inference_pool: Default::default(),
            mcp_runtimes,
        });
        let provider_support = ProviderSupportCoordinator::new(maintenance.clone());
        let inference = crate::providers::inference::ProviderInferenceService::from_parts(
            artifacts.clone(),
            inference_agent_data_dir(&app_data_dir)?,
            maintenance.clone(),
            store.clone(),
        );
        let state = Self {
            #[cfg(feature = "eval-harness")]
            eval_pi_agent_dir: None,
            scheduled: crate::scheduled_tasks::ScheduledSupervisor::default(),
            pending_saves: Default::default(),
            store: store.clone(),
            credential_environment: credential_environment.into(),
            credential_presence: Default::default(),
            key_permission_batch: Default::default(),
            custom_services: Default::default(),
            artifacts,
            mcp_pool,
            fx_reference: Arc::new(crate::finance_data::fx::FxService::with_cache(
                app_data_dir.join("cache/fx-reference"),
            )),
            finance_data,
            run_coordinator: RunCoordinator::new(maintenance.clone()),
            exit_shutdown: Default::default(),
            attention: Default::default(),
            instance_id: uuid::Uuid::new_v4().to_string().into(),
            bot_inbox: Default::default(),
            live_handoffs: Default::default(),
            created_handoffs: Default::default(),
            provider_support,
            provider_model_cache: ProviderModelDiscoveryCache::default(),
            maintenance: maintenance.clone(),
            updates,
            browser: BrowserManager::new(browser_profile_dir(&app_data_dir)),
            quarantined_loupists: Arc::new(RwLock::new(quarantined_loupists)),
            _instance_lock: instance_lock,
            model_catalog: Arc::new(RwLock::new(model_catalog)),
            fresh_install,
            graph: crate::knowledge::GraphSupervisor::with_inference(
                store.clone(),
                app_data_dir.clone(),
                resource_dir.clone(),
                maintenance,
                Some(inference),
            ),
            followed: Default::default(),
            price_setup: Default::default(),
            number_replay_cache: Default::default(),
            workbook_cache: Default::default(),
            sharing: Default::default(),
        };
        // Invalid editable configuration must leave Settings available. Every
        // execution admission rechecks reconciliation before using credentials.
        let _ = crate::marketplace::connector_config::reconcile_connector_configs(&state);
        // A build that no longer offers a provider deletes what still names it.
        crate::providers::unknown::delete_unknown_provider_state(&state);
        Ok(state)
    }

    pub fn chat_execution(
        &self,
        model_profile_id: &str,
        thinking_level: &str,
        run_options: &std::collections::BTreeMap<String, String>,
    ) -> Result<ResolvedExecution, CommandError> {
        if model_profile_id.starts_with(&format!(
            "{}/",
            crate::commands::provider_runtimes::google::PROVIDER
        )) && !crate::commands::provider_runtimes::google::has_offered_profile(
            self,
            model_profile_id,
        ) {
            return Err(CommandError::new(
                "provider_unavailable",
                "Sign in to Google Antigravity before chatting.",
            ));
        }
        // An empty choice is Auto; a choice that left the catalog falls back to
        // Auto at this use (W17.5). Both resolve here, in Rust.
        let choice =
            crate::providers::auto::admit(self, model_profile_id, thinking_level, run_options)?;
        if !self.model_visibility()?.is_visible(&choice.model.id) {
            return Err(CommandError::invalid(
                "the selected model is hidden from Chat",
            ));
        }
        if choice.model.backend() == crate::providers::catalog::ModelBackendKind::AntigravityAcp {
            let resolved_thinking = if thinking_level.is_empty()
                && !crate::providers::auto::uses_default(model_profile_id)
            {
                String::new()
            } else {
                choice.thinking_level
            };
            return Ok(ResolvedExecution::AntigravityAcp {
                model: Box::new(choice.model),
                thinking_level: resolved_thinking,
            });
        }
        let mut pi = self
            .artifacts
            .pi
            .clone()
            .ok_or_else(|| CommandError::unavailable("pi"))?;
        pi.provider_credential = provider_credential_from_environment(&choice.model.provider);
        let config = PiExecutionConfig::new(
            pi,
            choice.model,
            &choice.thinking_level,
            &choice.run_options,
        )?;
        Ok(ResolvedExecution::Pi(Box::new(config)))
    }

    pub fn pi_execution(
        &self,
        model_profile_id: &str,
        thinking_level: &str,
        run_options: &std::collections::BTreeMap<String, String>,
    ) -> Result<PiExecutionConfig, CommandError> {
        match self.chat_execution(model_profile_id, thinking_level, run_options)? {
            ResolvedExecution::Pi(config) => Ok(*config),
            ResolvedExecution::AntigravityAcp { .. } => Err(CommandError::invalid(
                "Google Antigravity models cannot run on the Pi backend",
            )),
        }
    }

    pub fn pi_agent_data_dir(&self) -> Result<PathBuf, CommandError> {
        #[cfg(feature = "eval-harness")]
        if let Some(path) = &self.eval_pi_agent_dir {
            return Ok(path.clone());
        }
        #[cfg(any(test, feature = "e2e"))]
        if let Some(path) = live_pi_agent_data_dir_override()? {
            return Ok(path);
        }
        Ok(self.artifacts.app_data_dir.join("pi"))
    }

    pub fn model_catalog(&self) -> Result<ModelCatalog, CommandError> {
        self.model_catalog
            .read()
            .map_err(|_| CommandError::internal("model settings lock was poisoned"))
            .map(|catalog| catalog.clone())
    }

    pub fn full_model_catalog(&self) -> Result<ModelCatalog, CommandError> {
        let mut catalog = self.model_catalog()?;
        for model in crate::commands::provider_runtimes::google::configured_models(self) {
            if !catalog
                .models
                .iter()
                .any(|existing| existing.id == model.id)
            {
                catalog.models.push(model);
            }
        }
        Ok(catalog)
    }

    pub fn model_visibility(&self) -> Result<ModelVisibility, CommandError> {
        Ok(ModelVisibility {
            hidden_model_profile_ids: crate::scoped_config::read_hidden_model_profile_ids(
                &self.artifacts.app_data_dir,
            )?
            .into_iter()
            .collect(),
        })
    }

    pub fn model_catalog_view(&self) -> Result<ModelCatalogView, CommandError> {
        let mut snapshot = self.selection_catalog()?;
        snapshot.view.default_selection = Some(snapshot.selection("", "", &Default::default()));
        Ok(snapshot.view)
    }

    pub(crate) fn selection_catalog(
        &self,
    ) -> Result<crate::providers::selection::SelectionCatalog, CommandError> {
        self.selection_catalog_for(self.full_model_catalog()?)
    }

    pub(crate) fn selection_catalog_for(
        &self,
        catalog: ModelCatalog,
    ) -> Result<crate::providers::selection::SelectionCatalog, CommandError> {
        let mut view = catalog_view(
            &catalog,
            &self.pi_agent_data_dir()?,
            &self.model_visibility()?,
        )?;
        let google_connected = crate::commands::provider_runtimes::google::is_connected(self);
        for model in &mut view.models {
            if model.provider == crate::commands::provider_runtimes::google::PROVIDER {
                model.credential_source = if google_connected {
                    crate::providers::catalog::CredentialSource::Saved
                } else {
                    crate::providers::catalog::CredentialSource::Missing
                };
            }
        }
        if google_connected
            && !view
                .providers
                .iter()
                .any(|p| p.id == crate::commands::provider_runtimes::google::PROVIDER)
        {
            view.providers
                .push(crate::providers::catalog::google_antigravity_provider_option(true));
        }
        let statuses = crate::providers::status::decorate(self, &mut view)?;
        let default = crate::providers::auto::resolve(&view, &catalog, &statuses);
        Ok(crate::providers::selection::SelectionCatalog {
            catalog,
            view,
            default,
        })
    }

    pub fn set_model_visible(
        &self,
        model_profile_id: &str,
        visible: bool,
    ) -> Result<(), CommandError> {
        if !crate::commands::provider_runtimes::google::has_offered_profile(self, model_profile_id)
        {
            self.model_catalog()?.resolve(model_profile_id)?;
        }
        crate::scoped_config::set_model_visible(
            &self.artifacts.app_data_dir,
            model_profile_id,
            visible,
        )?;
        Ok(())
    }

    pub fn set_model_catalog(&self, catalog: ModelCatalog) -> Result<(), CommandError> {
        catalog.validate()?;
        self.store
            .save_model_catalog(&catalog)
            .map_err(|error| CommandError::internal(error.to_string()))?;
        *self
            .model_catalog
            .write()
            .map_err(|_| CommandError::internal("model settings lock was poisoned"))? = catalog;
        Ok(())
    }

    pub fn replace_provider_models(
        &self,
        provider: &str,
        models: Vec<ConfiguredModel>,
    ) -> Result<(), CommandError> {
        let mut catalog = self.model_catalog()?;
        let removed = catalog
            .models
            .iter()
            .filter(|model| {
                model.provider == provider && !models.iter().any(|next| next.id == model.id)
            })
            .cloned()
            .collect::<Vec<_>>();
        let listed = models
            .iter()
            .map(|model| model.id.clone())
            .collect::<Vec<_>>();
        catalog.models.retain(|model| model.provider != provider);
        catalog.models.extend(models);
        catalog.models.sort_by(|left, right| {
            left.provider
                .cmp(&right.provider)
                .then_with(|| left.name.cmp(&right.name))
                .then_with(|| left.model.cmp(&right.model))
        });
        self.set_model_catalog(catalog)?;
        // Chat defaults keep naming a stored model while it is unlisted.
        let unlisted = removed
            .iter()
            .map(|model| crate::store::provider_status::UnlistedModelRecord {
                model_id: model.id.clone(),
                provider: model.provider.clone(),
                model: model.model.clone(),
                name: model.name.clone(),
            })
            .collect::<Vec<_>>();
        let listed = listed.iter().map(String::as_str).collect::<Vec<_>>();
        if self
            .store
            .unlisted_models_update(provider, &unlisted, &listed, crate::commands::now_ms())
            .is_err()
        {
            eprintln!("Loupist could not remember the names of models its catalog no longer lists");
        }
        // A pruned Chat default falls back to Auto at its next use; say so once.
        crate::providers::auto::note_removed_default(self, &removed);
        Ok(())
    }

    pub fn quarantine_loupist(
        &self,
        loupist_id: &str,
        source: QuarantineSource,
        reason: impl Into<String>,
    ) {
        self.quarantined_loupists
            .write()
            .expect("Loupist quarantine lock was poisoned")
            .entry(loupist_id.to_owned())
            .or_default()
            .insert(source, reason.into());
    }

    pub fn clear_loupist_quarantine(&self, loupist_id: &str, source: QuarantineSource) {
        let mut quarantines = self
            .quarantined_loupists
            .write()
            .expect("Loupist quarantine lock was poisoned");
        if let Some(sources) = quarantines.get_mut(loupist_id) {
            sources.remove(&source);
            if sources.is_empty() {
                quarantines.remove(loupist_id);
            }
        }
    }

    pub(crate) fn loupist_access(&self, loupist_id: &str) -> LoupistAccess {
        let quarantines = self
            .quarantined_loupists
            .read()
            .expect("Loupist quarantine lock was poisoned");
        let Some(sources) = quarantines.get(loupist_id) else {
            return LoupistAccess::Visible(LoupistAvailability::Available);
        };
        if sources.contains_key(&QuarantineSource::Deletion) {
            return LoupistAccess::Hidden;
        }
        LoupistAccess::Hidden
    }

    pub fn ensure_loupist_available(&self, loupist_id: &str) -> Result<(), CommandError> {
        match self.loupist_access(loupist_id) {
            // Storage binding refuses a missing, earlier- or newer-build folder itself.
            LoupistAccess::Visible(
                LoupistAvailability::Available
                | LoupistAvailability::WorkspaceUnavailable
                | LoupistAvailability::EarlierVersion
                | LoupistAvailability::NewerVersion,
            ) => {}
            LoupistAccess::Hidden => {
                return Err(CommandError::new(
                    "loupist_storage_unavailable",
                    "Loupist storage is unavailable",
                ));
            }
        }
        // Registration metadata remains visible when a Loupist folder is missing.
        // Canonical storage and execution bind the folder before accessing it.
        Ok(())
    }

    pub fn register_run(
        &self,
        run_id: String,
        loupist_id: String,
        kind: RunKind,
        target: RunTarget,
    ) -> Result<RunRegistration, CommandError> {
        self.ensure_loupist_available(&loupist_id)?;
        self.run_coordinator.register(
            RunSpec {
                run_id,
                loupist_id: loupist_id.clone(),
                kind,
                target,
            },
            || self.ensure_loupist_available(&loupist_id),
        )
    }

    #[cfg(test)]
    pub fn register_chat_run(
        &self,
        run_id: String,
        loupist_id: String,
        thread_id: String,
        control: ChatControlHandle,
    ) -> Result<RunRegistration, CommandError> {
        self.register_chat_workload(run_id, loupist_id, thread_id, control, false)
    }

    pub(crate) fn register_chat_workload(
        &self,
        run_id: String,
        loupist_id: String,
        thread_id: String,
        control: ChatControlHandle,
        scheduled: bool,
    ) -> Result<RunRegistration, CommandError> {
        self.ensure_loupist_available(&loupist_id)?;
        self.run_coordinator.register_chat(
            RunSpec {
                run_id,
                loupist_id: loupist_id.clone(),
                kind: RunKind::Chat,
                target: RunTarget::ChatThread(thread_id),
            },
            control,
            scheduled,
            || self.ensure_loupist_available(&loupist_id),
        )
    }

    pub async fn cancel_run(
        &self,
        run_id: &str,
        expected_kind: RunKind,
    ) -> Result<(), CommandError> {
        self.run_coordinator.cancel(run_id, expected_kind).await
    }

    pub(crate) async fn shutdown(&self) -> Result<(), CommandError> {
        let drain_result = self
            .exit_shutdown
            .get_or_init(|| async {
                self.shutdown_with_budget(
                    #[cfg(all(unix, not(test)))]
                    &crate::process_lease::HOST_PROCESS_GROUPS,
                    #[cfg(all(unix, test))]
                    &crate::process_lease::ProcessGroups::default(),
                    std::time::Duration::from_secs(26),
                    std::time::Duration::from_secs(30),
                )
                .await
            })
            .await
            .clone();
        if let Err(error) = drain_result {
            // Drained workers stay stopped; still close folder stores best-effort
            // so locks are released before restart or exit.
            let _ = self.store.close_folders();
            return Err(error);
        }
        // Drained workers stay stopped. A subsequent shutdown call can retry
        // a failed checkpoint or mode switch after an external reader closes.
        self.store.close_folders().map_err(|error| {
            CommandError::internal(format!("Could not close Loupist folders: {error}"))
        })
    }

    async fn shutdown_with_budget(
        &self,
        #[cfg(unix)] groups: &crate::process_lease::ProcessGroups,
        polite_budget: std::time::Duration,
        total_budget: std::time::Duration,
    ) -> Result<(), CommandError> {
        #[cfg(unix)]
        use std::time::Duration;
        use std::time::Instant;

        let started = Instant::now();
        let deadline = started + total_budget;
        let polite_deadline = (started + polite_budget).into();
        self.scheduled.stop();
        let cancellation = self.run_coordinator.request_shutdown(polite_deadline);
        self.provider_support.cancel_oauth_for_shutdown();
        self.mcp_pool.close_admission();
        self.artifacts.inference_pool.close();
        let drain = async {
            let custom_services = self
                .custom_services
                .lock()
                .ok()
                .and_then(|mut guard| guard.take());
            let ((), runs, graph, inference, ()) = tokio::join!(
                self.scheduled.drain(),
                self.run_coordinator.drain(),
                self.graph.shutdown(),
                self.artifacts.inference_pool.drain(),
                async {
                    if let Some(services) = custom_services {
                        services.shutdown().await;
                    }
                },
            );
            self.mcp_pool.shutdown().await;
            cancellation?;
            runs?;
            inference.map_err(|error| CommandError::internal(error.to_string()))?;
            graph.map_err(|error| CommandError::internal(error.to_string()))
        };
        tokio::pin!(drain);
        let settled = tokio::time::timeout_at(polite_deadline, &mut drain).await;

        // This runs even if a supervisor fails or the drain times out. Keep
        // the final part of the original quit budget for group confirmation
        // and for cancelled runs to finish committing after a forced stop.
        #[cfg(unix)]
        groups.finish_shutdown(
            deadline.min(Instant::now() + Duration::from_secs(2)),
            matches!(settled, Ok(Ok(()))),
        );

        match settled {
            Ok(result) => result,
            Err(_) => {
                eprintln!("Loupist shutdown reached the graceful drain deadline");
                tokio::time::timeout_at(deadline.into(), drain)
                    .await
                    .map_err(|_| CommandError::internal("Loupist shutdown drain timed out"))?
            }
        }
    }

    pub async fn submit_chat_control(
        &self,
        loupist_id: &str,
        thread_id: &str,
        run_id: &str,
        client_id: String,
        prompt: String,
    ) -> Result<AcceptedChatControl, CommandError> {
        self.ensure_loupist_available(loupist_id)?;
        let replay = || {
            crate::commands::chat_runtime::replay_chat_control(
                self.store.as_ref(),
                loupist_id,
                thread_id,
                run_id,
                &client_id,
                &prompt,
            )
        };
        if let Some(delivered) = replay()? {
            return Ok(delivered);
        }
        let result = self
            .run_coordinator
            .submit_chat_control(
                loupist_id,
                thread_id,
                run_id,
                client_id.clone(),
                prompt.clone(),
            )
            .await;
        match result {
            Ok(delivered) => Ok(delivered),
            // The first call may have persisted delivery and closed admission
            // between our lookup and the coordinator check.
            Err(error) => replay()?.ok_or(error),
        }
    }

    pub fn claim_run_completion(
        &self,
        run_id: &str,
        expected_kind: RunKind,
    ) -> Result<bool, CommandError> {
        self.run_coordinator.claim_completion(run_id, expected_kind)
    }

    pub fn begin_loupist_deletion(&self, loupist_id: &str) -> Result<(), CommandError> {
        self.run_coordinator.begin_loupist_mutation(loupist_id, || {
            self.quarantine_loupist(
                loupist_id,
                QuarantineSource::Deletion,
                "Loupist deletion is in progress",
            )
        })
    }

    pub async fn forget_loupist(&self, loupist_id: &str) {
        self.clear_loupist_quarantine(loupist_id, QuarantineSource::Deletion);
    }

    #[cfg(test)]
    pub(crate) fn for_test(app_data_dir: PathBuf) -> Self {
        Self::for_test_with_store(app_data_dir, false, false)
    }

    #[cfg(test)]
    pub(crate) fn for_persistent_test(app_data_dir: PathBuf) -> Self {
        Self::for_test_with_store(app_data_dir, true, false)
    }

    #[cfg(test)]
    pub(crate) fn for_folder_test(app_data_dir: PathBuf) -> Self {
        Self::for_test_with_store(app_data_dir, true, true)
    }

    #[cfg(test)]
    pub(crate) async fn close_after_turns_for_restart_test(self) {
        // A completed turn can still retain AppState while delivering Bot
        // follow-ups after its run lease has gone. Observe those owners leaving
        // before the synchronous restart boundary asserts exclusive ownership.
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while Arc::strong_count(&self._instance_lock) != 1 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("restart fixture retained an AppState instance-lock owner");
        self.close_for_restart_test();
    }

    #[cfg(test)]
    pub(crate) fn close_for_restart_test(self) {
        // Restart tests intentionally reacquire the same app-data lock in one
        // process. Transfer the final lock reference out of AppState, prove no
        // hidden state clone can still own it, then establish an explicit
        // unlock boundary before constructing the replacement instance.
        self.store
            .close_folders()
            .expect("restart requires portable folders");
        let instance_lock = Arc::clone(&self._instance_lock);
        drop(self);
        assert_eq!(
            Arc::strong_count(&instance_lock),
            1,
            "restart fixture retained an AppState instance-lock owner"
        );
        FileExt::unlock(&instance_lock._file).unwrap();
    }

    #[cfg(any(test, feature = "eval-harness"))]
    fn for_test_with_store(app_data_dir: PathBuf, persistent: bool, folder_catalog: bool) -> Self {
        let app_data_dir = pin_app_data_dir(&app_data_dir).unwrap();
        for child in ["brokers", "loupists", "mcp-pool", "pi", "runs"] {
            ensure_private_directory(&app_data_dir.join(child)).unwrap();
        }
        let mcp_pool = crate::mcp::pool::McpProcessPool::prepare(app_data_dir.join("mcp-pool"))
            .expect("test MCP pool");
        let instance_lock = Arc::new(AppInstanceLock::acquire(&app_data_dir).unwrap_or_else(
            |error| {
                panic!(
                    "test AppState initialization could not acquire the test app-instance lock: {error:?}"
                )
            },
        ));
        let process_lease_dir = app_data_dir.join("process-leases");
        ensure_private_directory(&process_lease_dir).unwrap();
        if persistent {
            recover_orphaned_processes(&process_lease_dir).unwrap();
        } else {
            prepare_lease_directory(&process_lease_dir).unwrap();
        }
        let finance_data = Arc::new(FinanceDataService::new().unwrap());
        let deletion_root =
            Arc::new(SecureDeletionRoot::open(&app_data_dir.canonicalize().unwrap()).unwrap());
        crate::runs::scratch::sweep_stale_runs(&deletion_root).unwrap();
        let store = if folder_catalog {
            SqliteStore::open_catalog(app_data_dir.join("catalog.sqlite3")).unwrap()
        } else {
            SqliteStore::open(app_data_dir.join("loupist.sqlite3")).unwrap()
        };
        let deletion_recovery = deletion::recover(&store, &deletion_root).unwrap();
        crate::store::pending_save::startup(&store).unwrap();
        let model_catalog = store.get_model_catalog().unwrap().unwrap_or(ModelCatalog {
            models: vec![ConfiguredModel {
                id: "fixture".into(),
                name: "Fixture".into(),
                provider: "openai".into(),
                model: "fixture-model".into(),
                input: vec!["text".into()],
                reasoning: true,
                context_window: 128_000,
                max_tokens: 32_000,
                thinking_levels: vec!["off".into(), "low".into(), "medium".into(), "high".into()],
                thinking_level_map: std::collections::BTreeMap::new(),
                run_controls: vec![],
            }],
        });
        let credential_environment = store.initialize_host_environment().unwrap();
        let store = Arc::new(store);
        let maintenance = MaintenanceCoordinator::default();
        let updates = UpdateCoordinator::new_in(store.clone(), app_data_dir.clone()).unwrap();
        let quarantined_loupists = deletion_recovery
            .quarantined_loupists
            .into_iter()
            .map(|(loupist_id, reason)| {
                (
                    loupist_id,
                    HashMap::from([(QuarantineSource::Deletion, reason)]),
                )
            })
            .collect::<HashMap<_, _>>();
        #[cfg(test)]
        let python_cache_root = crate::python_run::test_shared_cache_root().to_path_buf();
        #[cfg(not(test))]
        let python_cache_root = app_data_dir.clone();
        let artifacts = Arc::new(AppArtifacts {
            broker_dir: app_data_dir.join("brokers"),
            process_lease_dir,
            deletion_root,
            app_data_dir: app_data_dir.clone(),
            python_cache_root,
            pi: None,
            inference_pool: Default::default(),
            mcp_runtimes: BTreeMap::new(),
        });
        let provider_support = ProviderSupportCoordinator::new(maintenance.clone());
        let inference = crate::providers::inference::ProviderInferenceService::from_parts(
            artifacts.clone(),
            inference_agent_data_dir(&app_data_dir).expect("provider app data"),
            maintenance.clone(),
            store.clone(),
        );
        let state = Self {
            #[cfg(feature = "eval-harness")]
            eval_pi_agent_dir: None,
            scheduled: crate::scheduled_tasks::ScheduledSupervisor::default(),
            pending_saves: Default::default(),
            store: store.clone(),
            credential_environment: credential_environment.into(),
            credential_presence: Default::default(),
            key_permission_batch: Default::default(),
            custom_services: Default::default(),
            artifacts,
            mcp_pool,
            fx_reference: Arc::new(crate::finance_data::fx::FxService::with_cache(
                app_data_dir.join("cache/fx-reference"),
            )),
            finance_data,
            run_coordinator: RunCoordinator::new(maintenance.clone()),
            exit_shutdown: Default::default(),
            attention: Default::default(),
            instance_id: uuid::Uuid::new_v4().to_string().into(),
            bot_inbox: Default::default(),
            live_handoffs: Default::default(),
            created_handoffs: Default::default(),
            provider_support,
            provider_model_cache: ProviderModelDiscoveryCache::default(),
            maintenance: maintenance.clone(),
            updates,
            browser: BrowserManager::new(browser_profile_dir(&app_data_dir)),
            quarantined_loupists: Arc::new(RwLock::new(quarantined_loupists)),
            _instance_lock: instance_lock,
            model_catalog: Arc::new(RwLock::new(model_catalog)),
            fresh_install: false,
            graph: crate::knowledge::GraphSupervisor::with_inference(
                store.clone(),
                app_data_dir.clone(),
                None,
                maintenance,
                Some(inference),
            ),
            followed: Default::default(),
            price_setup: Default::default(),
            number_replay_cache: Default::default(),
            workbook_cache: Default::default(),
            sharing: Default::default(),
        };
        // Tests rank with the embedding model from their first search; the
        // app never waits for it (`prewarm_semantic_model`).
        state.graph.wait_for_semantic_model();
        let _ = crate::marketplace::connector_config::reconcile_connector_configs(&state);
        state
    }
}

#[cfg(any(test, feature = "e2e"))]
pub(crate) fn with_live_pi_agent_data_dir_override(
    mut config: PiLaunchConfig,
) -> Result<PiLaunchConfig, CommandError> {
    let Some(path) = live_pi_agent_data_dir_override()? else {
        return Ok(config);
    };
    config.agent_data_dir = path;
    Ok(config)
}

#[cfg(any(test, feature = "e2e"))]
fn live_pi_agent_data_dir_override() -> Result<Option<PathBuf>, CommandError> {
    let Some(value) = std::env::var_os(LIVE_PI_AGENT_DATA_DIR_ENV) else {
        return Ok(None);
    };
    if value.is_empty() {
        return Err(CommandError::new(
            "pi_unavailable",
            "live Pi agent data directory is invalid",
        ));
    }
    let path = PathBuf::from(value);
    let metadata = std::fs::symlink_metadata(&path).map_err(|_| {
        CommandError::new(
            "pi_unavailable",
            "live Pi agent data directory is unavailable",
        )
    })?;
    if !path.is_absolute() || metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(CommandError::new(
            "pi_unavailable",
            "live Pi agent data directory is invalid",
        ));
    }
    // Test code validates the directory entry only; it never enumerates, reads,
    // copies, serializes, or prints credentials. The real Pi process may still
    // refresh OAuth state in this connected directory during a successful run.
    Ok(Some(path))
}

fn resolve_pi_artifacts(
    executable: Option<PathBuf>,
    runtime_dir: Option<PathBuf>,
    agent_resource: Option<PathBuf>,
) -> Option<PiArtifacts> {
    let executable = executable?;
    let runtime_dir = runtime_dir?;
    let agent_resource = agent_resource?;
    let extension = agent_resource.join("loupist-extension.mjs");
    let provider_extension = agent_resource.join("loupist-provider-extension.mjs");
    let system_prompt = agent_resource.join("SYSTEM.md");
    if crate::agent_harness::validate_extension_bundle(&extension).is_err()
        || crate::agent_harness::validate_provider_extension_bundle(&provider_extension).is_err()
        || !system_prompt.is_file()
    {
        return None;
    }
    let bundled_skills =
        crate::agent_harness::run_skill_ids(&crate::agent_harness::default_skill_ids()).ok()?;
    crate::agent_harness::resolve_skill_paths(&agent_resource, &bundled_skills).ok()?;
    Some(PiArtifacts {
        executable,
        runtime_dir,
        extension,
        provider_extension,
        system_prompt,
        provider: String::new(),
        model: String::new(),
        thinking_level: String::new(),
        run_options: std::collections::BTreeMap::new(),
        provider_credential: None,
    })
}

/// The bundled resources. In a macOS app bundle they come from the app's own
/// executable after resolving symlinks (`artifact_trust::app_executable`), the
/// same path the helper signature check uses: Tauri's `resource_dir` refuses an
/// app opened through a symlinked folder such as `/tmp`, which left every helper
/// missing. Elsewhere (development, Linux, Windows) Tauri's answer stands.
fn app_resource_dir(app: &AppHandle) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let bundled = crate::fs::artifact_trust::app_executable()
            .and_then(|executable| crate::fs::artifact_trust::bundle_resources(&executable));
        if let Ok(Some(resources)) = bundled {
            return Some(resources);
        }
    }
    app.path().resource_dir().ok()
}

fn resolve_file(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|path| path.is_file())
}

fn resolve_directory(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|path| path.is_dir())
}

/// The catalog was written by a newer Loupist; it is left untouched.
pub(crate) const CATALOG_NEWER_VERSION: &str = "catalog_newer_version";
/// A catalog upgrade step failed and rolled back after the backup was written.
pub(crate) const CATALOG_UPGRADE_FAILED: &str = "catalog_upgrade_failed";

fn browser_profile_dir(app_data_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        // WebView2 fails to create its user data directory with extended `\\?\` paths.
        dunce::simplified(app_data_dir).join("browser-profile")
    }
    #[cfg(not(windows))]
    {
        app_data_dir.join("browser-profile")
    }
}

#[cfg(windows)]
fn windows_system_theme_is_light() -> Option<bool> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
        .encode_utf16()
        .collect();
    let value: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
    let mut data: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            PCWSTR(value.as_ptr()),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut data as *mut u32).cast()),
            Some(&mut size),
        )
    };
    (status == ERROR_SUCCESS).then_some(data != 0)
}

pub(crate) fn tauri_theme_for_preference(theme: &str) -> Option<tauri::Theme> {
    match theme {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    }
}

/// Seed only the main app document, including on an upgrade with no renderer cache.
pub(crate) fn apply_launch_appearance(
    window: &mut tauri::utils::config::WindowConfig,
    directory: Option<&Path>,
) {
    if window.url != tauri::WebviewUrl::default() {
        return;
    }
    let appearance = directory
        .and_then(|path| crate::scoped_config::resolve(path, None).ok())
        .map(|config| config.appearance);
    let (theme, language) = appearance
        .as_ref()
        .map(|a| (a.theme.as_str(), a.language.as_str()))
        .unwrap_or(("system", "system"));
    window.theme = tauri_theme_for_preference(theme);
    #[cfg(windows)]
    let effective_theme = if theme == "system" {
        match windows_system_theme_is_light() {
            Some(true) => "light",
            Some(false) => "dark",
            None => theme,
        }
    } else {
        theme
    };
    #[cfg(not(windows))]
    let effective_theme = theme;
    // Match the window backing surface to the document while the webview starts.
    use tauri::window::Color;
    window.background_color = match effective_theme {
        "light" => Some(Color(245, 245, 248, 255)),
        "dark" => Some(Color(17, 17, 22, 255)),
        _ => window.background_color,
    };
    // Scoped config validates these two preferences. The first document consumes
    // the fragment locally so reloads can follow later changes in Settings.
    window.url = tauri::WebviewUrl::App(format!("#launch={theme},{language}").into());
}

/// Explain startup failures before the renderer can offer recovery.
pub(crate) fn startup_notice(error: &CommandError) -> (&'static str, String) {
    match error.code.as_str() {
        CATALOG_NEWER_VERSION => (
            "Loupist can't open your data",
            "Your Loupist data was saved by a newer version of Loupist. This version can't read it and has left it unchanged.\n\nInstall the latest Loupist to continue.".into(),
        ),
        CATALOG_UPGRADE_FAILED => (
            "Loupist couldn't upgrade your data",
            format!(
                "Loupist stopped before finishing the upgrade of its data. The step that failed changed nothing, and a copy was saved before the upgrade began.\n\n{}",
                error.message
            ),
        ),
        _ => (
            "Loupist couldn't start",
            format!("{}\n\nReopen Loupist to try again.", error.message),
        ),
    }
}

fn catalog_error(error: crate::store::StoreError) -> CommandError {
    use crate::store::StoreError;
    match error {
        StoreError::NewerVersion => CommandError::new(CATALOG_NEWER_VERSION, error.to_string()),
        StoreError::Upgrade(_) => CommandError::new(CATALOG_UPGRADE_FAILED, error.to_string()),
        other => CommandError::internal(other.to_string()),
    }
}

fn open_app_store(database_path: &Path) -> Result<(SqliteStore, bool), CommandError> {
    let existed = database_path.exists();
    match SqliteStore::open_catalog(database_path) {
        Ok(store) => Ok((store, !existed)),
        // A catalog in a pre-ladder development format is set aside, never
        // migrated: the app starts with a fresh catalog under the same
        // environment identity (so Keychain items stay reachable), and the old
        // file stays next to the new one.
        Err(crate::store::StoreError::EarlierVersion) => {
            let environment = crate::store::recorded_environment_id(database_path);
            set_aside_earlier_catalog(database_path)?;
            let store = SqliteStore::open_catalog(database_path).map_err(catalog_error)?;
            if let Some(id) = environment {
                store.adopt_host_environment(&id).map_err(catalog_error)?;
            }
            Ok((store, true))
        }
        Err(error) => Err(catalog_error(error)),
    }
}

fn set_aside_earlier_catalog(database_path: &Path) -> Result<(), CommandError> {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    for suffix in ["", "-wal", "-shm"] {
        let mut from = database_path.as_os_str().to_os_string();
        from.push(suffix);
        let from = PathBuf::from(from);
        if !from.exists() {
            continue;
        }
        let mut to = database_path.as_os_str().to_os_string();
        to.push(format!(".earlier-{stamp}{suffix}"));
        std::fs::rename(&from, PathBuf::from(to)).map_err(|error| {
            CommandError::internal(format!("earlier catalog could not be set aside: {error}"))
        })?;
    }
    eprintln!("Loupist set aside a catalog from an earlier build and started fresh.");
    Ok(())
}

fn pin_app_data_dir(path: &Path) -> Result<PathBuf, CommandError> {
    ensure_private_directory(path).map_err(|error| CommandError::internal(error.to_string()))?;
    // macOS exposes `/tmp` as a lexical alias of `/private/tmp`. Pin the
    // app-data root once and derive every persisted path from that exact
    // identity so profiles created through an alias remain app-owned.
    path.canonicalize()
        .map_err(|error| CommandError::internal(format!("app data path cannot be pinned: {error}")))
}

#[cfg(any(not(feature = "e2e"), test))]
fn app_data_dir_for_build(path: PathBuf, identifier: &str) -> PathBuf {
    let path = path.join(".loupist");
    if cfg!(debug_assertions) && identifier == PRODUCTION_APP_IDENTIFIER {
        path.join("development")
    } else if identifier != PRODUCTION_APP_IDENTIFIER {
        // Manual profiles use distinct identifiers and must not share either
        // the installed library or the default development environment.
        path.join("profiles").join(identifier)
    } else {
        path
    }
}

#[cfg(feature = "e2e")]
fn e2e_app_data_dir(path: Option<PathBuf>) -> Result<PathBuf, CommandError> {
    let path = path.ok_or_else(|| {
        CommandError::internal("the E2E launcher must provide LOUPIST_E2E_APP_DATA_DIR")
    })?;
    if !path.is_absolute() {
        return Err(CommandError::internal(
            "LOUPIST_E2E_APP_DATA_DIR must be absolute",
        ));
    }
    Ok(path)
}

fn transient_broker_directory() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        // macOS commonly resolves `env::temp_dir()` below a long
        // `/var/folders/...` path, while Unix-domain sockets allow only 103
        // path bytes. Use the stable short alias and isolate the private
        // broker directory by effective user ID.
        PathBuf::from("/tmp").join(format!("loupist-{}", unsafe { libc::geteuid() }))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::env::temp_dir().join(format!("loupist-{}", unsafe { libc::geteuid() }))
    }
    #[cfg(not(unix))]
    {
        std::env::temp_dir().join("loupist")
    }
}

fn platform_binary(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    }
}

#[cfg(test)]
mod tests;

fn inference_agent_data_dir(app_data: &std::path::Path) -> Result<PathBuf, CommandError> {
    #[cfg(any(test, feature = "e2e"))]
    if let Some(path) = live_pi_agent_data_dir_override()? {
        return Ok(path);
    }
    Ok(app_data.join("pi"))
}
