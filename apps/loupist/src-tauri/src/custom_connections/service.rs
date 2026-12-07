use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    auth,
    config::{self, ParsedConnection, TransportConfig},
    credentials::{self, contains_protected_value, Secrets},
    http::{self, HttpTransport, Reply},
    policy::{self, ApprovalChoice, Approvals, ToolEligibility},
    ConnectionError,
};
use crate::{
    app::AppState,
    fs::artifact_trust::{ensure_private_directory, ensure_private_regular_file},
    mcp::{McpCallResult, McpError, McpLaunchConfig, McpSession, McpTool},
    runs::maintenance::MaintenanceCoordinator,
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum AuthState {
    NotRequired,
    SignedIn,
    SignInNeeded,
    InProgress,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ConnectionRecord {
    pub id: String,
    pub name: String,
    pub transport: TransportConfig,
    pub dont_save_to_memory: bool,
    pub pending: bool,
    pub enabled_loupists: BTreeSet<String>,
    pub tools: Vec<McpTool>,
    pub env_keys: Vec<String>,
    pub header_names: Vec<String>,
    pub last_error: Option<String>,
    #[serde(default)]
    pub verified_at_ms: Option<i64>,
    pub needs_review: bool,
    pub auth_state: AuthState,
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ToolCard {
    pub definition_changed: bool,
    pub name: String,
    /// The UI must label this as the server's own text, never host guidance.
    pub server_description: Option<String>,
    pub input_schema: Value,
    pub annotations: Option<Value>,
    pub definition_hash: String,
    pub eligibility: ToolEligibility,
    pub approval: Option<ApprovalChoice>,
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "CustomConnection"))]
pub struct ConnectionView {
    pub id: String,
    pub kind: &'static str,
    pub name: String,
    pub transport: TransportConfig,
    pub command_line: Option<String>,
    pub dont_save_to_memory: bool,
    pub pending: bool,
    pub enabled: bool,
    pub tools: Vec<ToolCard>,
    pub env_keys: Vec<String>,
    pub header_names: Vec<String>,
    pub last_error: Option<String>,
    pub needs_review: bool,
    pub auth_state: AuthState,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct StoredConnections {
    connections: BTreeMap<String, ConnectionRecord>,
    approvals: Approvals,
}

enum Session {
    Http(HttpTransport),
    Stdio(McpSession),
}

pub struct Service {
    root: PathBuf,
    credential_environment: String,
    stored: StoredConnections,
    sessions: BTreeMap<String, Session>,
    partition: Option<String>,
    maintenance: MaintenanceCoordinator,
}

pub type SharedService = Arc<ConnectionServices>;

type ScopedService = Arc<tokio::sync::Mutex<Service>>;

pub struct ConnectionServices {
    root: PathBuf,
    environment: String,
    maintenance: MaintenanceCoordinator,
    services: Mutex<BTreeMap<String, ScopedService>>,
}

impl ConnectionServices {
    pub fn for_connection(
        &self,
        id: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<Service>, ConnectionError> {
        if !valid_id(id) {
            return Err(ConnectionError::Configuration);
        }
        let stored = load_stored(&self.root)?;
        if !stored.connections.contains_key(id) {
            return Err(ConnectionError::Configuration);
        }
        self.open_partition(id, false)
    }

    pub fn for_new_connection(
        &self,
    ) -> Result<tokio::sync::OwnedMutexGuard<Service>, ConnectionError> {
        let stored = load_stored(&self.root)?;
        if stored.connections.len() >= 32 {
            return Err(ConnectionError::Configuration);
        }
        self.open_partition(&format!("custom-{}", uuid::Uuid::new_v4().simple()), true)
    }

    fn open_partition(
        &self,
        id: &str,
        new: bool,
    ) -> Result<tokio::sync::OwnedMutexGuard<Service>, ConnectionError> {
        let mut services = self
            .services
            .lock()
            .map_err(|_| ConnectionError::Configuration)?;
        let scoped = match services.get(id) {
            Some(scoped) => scoped.clone(),
            None => {
                let scoped = Arc::new(tokio::sync::Mutex::new(Service {
                    root: self.root.clone(),
                    credential_environment: self.environment.clone(),
                    stored: StoredConnections::default(),
                    sessions: BTreeMap::new(),
                    partition: Some(id.to_owned()),
                    maintenance: self.maintenance.clone(),
                }));
                services.insert(id.to_owned(), scoped.clone());
                scoped
            }
        };
        drop(services);
        // Another request or Settings action holds this connection; its key
        // is not involved.
        let mut service = scoped
            .try_lock_owned()
            .map_err(|_| ConnectionError::InUse)?;
        if credentials::is_pending(&self.environment, id)? {
            return Err(ConnectionError::KeychainBusy);
        }
        let stored = load_stored(&self.root)?;
        if !new && !stored.connections.contains_key(id) {
            return Err(ConnectionError::Configuration);
        }
        service.stored.connections = stored
            .connections
            .get(id)
            .cloned()
            .map(|record| (id.to_owned(), record))
            .into_iter()
            .collect();
        service
            .stored
            .approvals
            .replace_connection(id, &stored.approvals);
        Ok(service)
    }

    pub fn add(&self, parsed: ParsedConnection) -> Result<ConnectionView, ConnectionError> {
        let mut service = self.for_new_connection()?;
        let id = service
            .partition
            .clone()
            .ok_or(ConnectionError::Configuration)?;
        let result = service.add_pending(parsed);
        drop(service);
        if result.is_err()
            && load_stored(&self.root).is_ok_and(|stored| !stored.connections.contains_key(&id))
        {
            self.forget(&id);
        }
        result
    }

    pub fn forget(&self, id: &str) {
        if let Ok(mut services) = self.services.lock() {
            services.remove(id);
        }
    }

    pub async fn shutdown(&self) {
        let scoped = {
            let Ok(mut services) = self.services.lock() else {
                return;
            };
            std::mem::take(&mut *services)
        };
        for (_, entry) in scoped {
            let mut service = entry.lock().await;
            let sessions = std::mem::take(&mut service.sessions);
            for (_, session) in sessions {
                if let Session::Stdio(stdio) = session {
                    let _ = stdio.shutdown(Duration::from_secs(1)).await;
                }
            }
        }
    }
}

pub fn for_state(state: &AppState) -> Result<SharedService, ConnectionError> {
    if !crate::extension_availability::custom_connections() {
        return Err(ConnectionError::Unavailable);
    }
    let mut holder = state
        .custom_services
        .lock()
        .map_err(|_| ConnectionError::Configuration)?;
    if let Some(service) = holder.as_ref() {
        return Ok(service.clone());
    }
    let root = state.artifacts.app_data_dir.join("custom-connections");
    Service::open(root.clone(), state.credential_environment.to_string())?;
    let service = Arc::new(ConnectionServices {
        root,
        environment: state.credential_environment.to_string(),
        maintenance: state.maintenance.clone(),
        services: Mutex::new(BTreeMap::new()),
    });
    *holder = Some(service.clone());
    Ok(service)
}

fn persistence_lock() -> &'static Mutex<()> {
    static PERSIST: OnceLock<Mutex<()>> = OnceLock::new();
    PERSIST.get_or_init(Default::default)
}

fn load_stored(root: &Path) -> Result<StoredConnections, ConnectionError> {
    let file = root.join("connections.json");
    if !file
        .try_exists()
        .map_err(|_| ConnectionError::Configuration)?
    {
        return Ok(StoredConnections::default());
    }
    ensure_private_regular_file(&file).map_err(|_| ConnectionError::Configuration)?;
    let metadata = std::fs::metadata(&file).map_err(|_| ConnectionError::Configuration)?;
    if metadata.len() > 16 * 1024 * 1024 {
        return Err(ConnectionError::Configuration);
    }
    let encoded = std::fs::read(file).map_err(|_| ConnectionError::Configuration)?;
    let stored: StoredConnections =
        serde_json::from_slice(&encoded).map_err(|_| ConnectionError::Configuration)?;
    if stored.connections.len() > 32 {
        return Err(ConnectionError::Configuration);
    }
    for (id, connection) in &stored.connections {
        if !valid_id(id) || &connection.id != id {
            return Err(ConnectionError::Configuration);
        }
        config::validate_name(&connection.name)?;
        match &connection.transport {
            TransportConfig::Http { url } => {
                http::canonical_resource(url)?;
            }
            TransportConfig::Stdio { command, args } => config::validate_command(command, args)?,
        }
    }
    Ok(stored)
}

pub fn records_for_state(state: &AppState) -> Result<Vec<ConnectionRecord>, ConnectionError> {
    if !crate::extension_availability::custom_connections() {
        return Ok(Vec::new());
    }
    Ok(
        load_stored(&state.artifacts.app_data_dir.join("custom-connections"))?
            .connections
            .into_values()
            .collect(),
    )
}

pub fn views_for_state(
    state: &AppState,
    loupist: Option<&str>,
) -> Result<Vec<ConnectionView>, ConnectionError> {
    if !crate::extension_availability::custom_connections() {
        return Ok(Vec::new());
    }
    let root = state.artifacts.app_data_dir.join("custom-connections");
    let service = Service {
        stored: load_stored(&root)?,
        root,
        credential_environment: state.credential_environment.to_string(),
        sessions: BTreeMap::new(),
        partition: None,
        maintenance: state.maintenance.clone(),
    };
    Ok(service.list(loupist))
}

/// Sample the grants once for all retained message occurrences in an owner.
pub(crate) fn reviewable_tools(
    state: &AppState,
    owner: &str,
) -> Result<BTreeMap<String, BTreeSet<String>>, ConnectionError> {
    let mut pending = BTreeMap::new();
    if !crate::extension_availability::custom_connections() {
        return Ok(pending);
    }
    let stored = load_stored(&state.artifacts.app_data_dir.join("custom-connections"))?;
    for (id, record) in stored.connections {
        if record.pending || !record.enabled_loupists.contains(owner) {
            continue;
        }
        let tools = record
            .tools
            .iter()
            .filter(|tool| {
                policy::eligibility(tool) == ToolEligibility::ReadOnly
                    && stored.approvals.choice(owner, &id, tool).is_none()
            })
            .map(|tool| tool.name.clone())
            .collect();
        pending.insert(id, tools);
    }
    Ok(pending)
}

/// Every stored secret of every custom connection (headers, environment,
/// client secrets and tokens), for the sharing private-string scan. Values
/// stay in Rust.
pub(crate) fn protected_values_for_state(state: &AppState) -> Result<Vec<String>, ConnectionError> {
    protected_values_with_loader(state, credentials::load)
}

fn protected_values_with_loader(
    state: &AppState,
    mut load: impl FnMut(&str, &str) -> Result<Secrets, ConnectionError>,
) -> Result<Vec<String>, ConnectionError> {
    let mut values = Vec::new();
    for record in records_for_state(state)? {
        values.extend(load(&state.credential_environment, &record.id)?.protected_values());
    }
    Ok(values)
}

pub fn valid_id(id: &str) -> bool {
    id.strip_prefix("custom-")
        .is_some_and(|suffix| suffix.len() == 32 && suffix.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[derive(Clone)]
struct CredentialAccess {
    root: PathBuf,
    environment: String,
    maintenance: MaintenanceCoordinator,
}

impl CredentialAccess {
    fn save(
        &self,
        id: &str,
        secrets: &Secrets,
        auth_state: AuthState,
    ) -> Result<(), ConnectionError> {
        let root = self.root.clone();
        let entry = id.to_owned();
        credentials::save(
            &self.environment,
            id,
            secrets,
            &self.maintenance,
            move |saved| update_saved_credential_state(&root, &entry, saved, Some(auth_state)),
        )
    }

    async fn save_async(
        &self,
        id: &str,
        secrets: &Secrets,
        auth_state: AuthState,
    ) -> Result<(), ConnectionError> {
        let access = self.clone();
        let secrets = secrets.clone();
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || access.save(&id, &secrets, auth_state))
            .await
            .map_err(|_| ConnectionError::KeychainUnavailable)?
    }

    fn remove(&self, id: &str) -> Result<(), ConnectionError> {
        let root = self.root.clone();
        let entry = id.to_owned();
        credentials::remove(&self.environment, id, &self.maintenance, move |removed| {
            if removed {
                match std::fs::remove_dir_all(root.join(&entry)) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => {
                        update_saved_credential_state(&root, &entry, false, None)?;
                        return Err(ConnectionError::Configuration);
                    }
                }
            }
            update_saved_credential_state(&root, &entry, removed, None)
        })
    }
}

fn update_saved_credential_state(
    root: &Path,
    id: &str,
    succeeded: bool,
    auth_state: Option<AuthState>,
) -> Result<(), ConnectionError> {
    let _guard = persistence_lock()
        .lock()
        .map_err(|_| ConnectionError::Configuration)?;
    let mut stored = load_stored(root)?;
    let Some(record) = stored.connections.get_mut(id) else {
        return Ok(());
    };
    match (succeeded, auth_state) {
        (true, Some(auth_state)) => {
            record.auth_state = auth_state;
            record.last_error = None;
            if auth_state == AuthState::SignedIn {
                record.verified_at_ms = Some(chrono::Utc::now().timestamp_millis());
            }
        }
        (true, None) => {
            stored.connections.remove(id);
            stored.approvals.remove_connection(id);
        }
        (false, _) => {
            record.last_error = Some("credential_store_unavailable".into());
        }
    }
    write_stored(root, &stored)
}

impl Service {
    pub fn open(root: PathBuf, credential_environment: String) -> Result<Self, ConnectionError> {
        ensure_private_directory(&root).map_err(|_| ConnectionError::Configuration)?;
        let mut stored = load_stored(&root)?;
        let mut interrupted = false;
        for connection in stored.connections.values_mut() {
            if connection.auth_state == AuthState::InProgress {
                connection.auth_state = AuthState::SignInNeeded;
                interrupted = true;
            }
        }
        let mut service = Self {
            root,
            credential_environment,
            stored,
            sessions: BTreeMap::new(),
            partition: None,
            maintenance: MaintenanceCoordinator::default(),
        };
        if interrupted {
            service.persist()?;
        }
        Ok(service)
    }

    fn persist(&mut self) -> Result<(), ConnectionError> {
        let result = self
            .persist_inner()
            .inspect(|_| crate::briefings::desktop::attention_changed());
        if result.is_err() {
            // A failed persistence operation cannot leave a widened in-memory grant.
            for connection in self.stored.connections.values_mut() {
                connection.pending = true;
            }
            self.sessions.clear();
        }
        result
    }

    fn persist_inner(&self) -> Result<(), ConnectionError> {
        let _guard = persistence_lock()
            .lock()
            .map_err(|_| ConnectionError::Configuration)?;
        let merged;
        let stored = match &self.partition {
            Some(id) => {
                let mut latest = load_stored(&self.root)?;
                match self.stored.connections.get(id) {
                    Some(record) => {
                        latest.connections.insert(id.clone(), record.clone());
                    }
                    None => {
                        latest.connections.remove(id);
                    }
                }
                if latest.connections.len() > 32 {
                    return Err(ConnectionError::Configuration);
                }
                latest
                    .approvals
                    .replace_connection(id, &self.stored.approvals);
                merged = latest;
                &merged
            }
            None => &self.stored,
        };
        write_stored(&self.root, stored)
    }

    fn credential_access(&self) -> CredentialAccess {
        CredentialAccess {
            root: self.root.clone(),
            environment: self.credential_environment.clone(),
            maintenance: self.maintenance.clone(),
        }
    }
}

fn write_stored(root: &Path, stored: &StoredConnections) -> Result<(), ConnectionError> {
    let encoded = serde_json::to_vec(stored).map_err(|_| ConnectionError::Configuration)?;
    if encoded.len() > 16 * 1024 * 1024 {
        return Err(ConnectionError::Configuration);
    }
    let mut file =
        tempfile::NamedTempFile::new_in(root).map_err(|_| ConnectionError::Configuration)?;
    file.write_all(&encoded)
        .map_err(|_| ConnectionError::Configuration)?;
    file.as_file()
        .sync_all()
        .map_err(|_| ConnectionError::Configuration)?;
    file.persist(root.join("connections.json"))
        .map_err(|_| ConnectionError::Configuration)?;
    Ok(())
}

impl Service {
    pub fn list(&self, loupist: Option<&str>) -> Vec<ConnectionView> {
        self.stored
            .connections
            .values()
            .map(|record| self.view(record, loupist))
            .collect()
    }

    pub fn get(&self, id: &str, loupist: Option<&str>) -> Result<ConnectionView, ConnectionError> {
        Ok(self.view(self.record(id)?, loupist))
    }

    fn record(&self, id: &str) -> Result<&ConnectionRecord, ConnectionError> {
        self.stored
            .connections
            .get(id)
            .ok_or(ConnectionError::Configuration)
    }

    fn view(&self, record: &ConnectionRecord, loupist: Option<&str>) -> ConnectionView {
        ConnectionView {
            id: record.id.clone(),
            kind: "custom",
            name: record.name.clone(),
            transport: record.transport.clone(),
            command_line: record.transport.command_line(),
            dont_save_to_memory: record.dont_save_to_memory,
            pending: record.pending,
            enabled: loupist.is_some_and(|g| record.enabled_loupists.contains(g)),
            tools: record
                .tools
                .iter()
                .map(|tool| ToolCard {
                    name: tool.name.clone(),
                    server_description: tool.description.clone(),
                    input_schema: tool.input_schema.clone(),
                    annotations: tool.annotations.clone(),
                    definition_hash: policy::definition_hash(tool),
                    eligibility: policy::eligibility(tool),
                    approval: loupist.and_then(|loupist| {
                        self.stored.approvals.choice(loupist, &record.id, tool)
                    }),
                    definition_changed: loupist.is_some_and(|loupist| {
                        self.stored
                            .approvals
                            .definition_changed(loupist, &record.id, tool)
                    }),
                })
                .collect(),
            env_keys: record.env_keys.clone(),
            header_names: record.header_names.clone(),
            last_error: if credentials::read_blocked(&self.credential_environment, &record.id) {
                Some("credential_access_unavailable".into())
            } else {
                record.last_error.clone()
            },
            needs_review: record.needs_review
                || loupist.is_some_and(|loupist| {
                    record.tools.iter().any(|tool| {
                        policy::eligibility(tool) == ToolEligibility::ReadOnly
                            && self
                                .stored
                                .approvals
                                .choice(loupist, &record.id, tool)
                                .is_none()
                    })
                }),
            auth_state: record.auth_state,
        }
    }

    pub fn add_pending(
        &mut self,
        parsed: ParsedConnection,
    ) -> Result<ConnectionView, ConnectionError> {
        if self.stored.connections.len() >= 32 {
            return Err(ConnectionError::Configuration);
        }
        config::validate_name(&parsed.name)?;
        config::validate_secrets(&parsed.secrets)?;
        match &parsed.transport {
            TransportConfig::Http { url } => {
                http::canonical_resource(url)?;
            }
            TransportConfig::Stdio { command, args } => config::validate_command(command, args)?,
        }
        if contains_protected_value(
            &json!({"name":parsed.name,"transport":parsed.transport}),
            &parsed.secrets.protected_values(),
        ) {
            return Err(ConnectionError::Configuration);
        }
        let id = self
            .partition
            .clone()
            .unwrap_or_else(|| format!("custom-{}", uuid::Uuid::new_v4().simple()));
        let record = ConnectionRecord {
            id: id.clone(),
            name: parsed.name,
            transport: parsed.transport,
            dont_save_to_memory: true,
            pending: true,
            enabled_loupists: BTreeSet::new(),
            tools: Vec::new(),
            env_keys: parsed.secrets.env.keys().cloned().collect(),
            header_names: parsed.secrets.headers.keys().cloned().collect(),
            last_error: None,
            verified_at_ms: None,
            needs_review: true,
            auth_state: AuthState::NotRequired,
        };
        self.stored.connections.insert(id.clone(), record);
        self.persist()?;
        self.credential_access()
            .save(&id, &parsed.secrets, AuthState::NotRequired)?;
        self.get(&id, None)
    }

    #[cfg(test)]
    pub async fn confirm(&mut self, id: &str) -> Result<ConnectionView, ConnectionError> {
        self.confirm_for_loupist(id, None).await
    }

    /// Confirming from the Add dialog enables the Loupist that opened it, before tool review.
    /// Another Loupist stays disabled until its own switch is turned on.
    pub async fn confirm_for_loupist(
        &mut self,
        id: &str,
        loupist_id: Option<&str>,
    ) -> Result<ConnectionView, ConnectionError> {
        if loupist_id.is_none() && credentials::read_blocked(&self.credential_environment, id) {
            self.load_credentials(id, true).await?;
            return self.get(id, None);
        }
        let view = self.inspect(id, false, true, None).await?;
        match loupist_id
            .map(str::trim)
            .filter(|loupist| !loupist.is_empty())
        {
            Some(loupist) if !view.pending && view.last_error.is_none() => {
                self.set_enabled(id, loupist, true)
            }
            _ => Ok(view),
        }
    }

    pub async fn probe(&mut self, id: &str) -> Result<ConnectionView, ConnectionError> {
        self.inspect(id, false, false, None).await
    }

    pub fn begin_sign_in(&mut self, id: &str) -> Result<(), ConnectionError> {
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        if !matches!(record.transport, TransportConfig::Http { .. }) {
            return Err(ConnectionError::Configuration);
        }
        record.auth_state = AuthState::InProgress;
        self.persist()
    }

    pub fn cancel_sign_in(&mut self, id: &str) -> Result<ConnectionView, ConnectionError> {
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        record.auth_state = AuthState::SignInNeeded;
        record.last_error = None;
        self.persist()?;
        self.get(id, None)
    }

    pub async fn sign_in(&mut self, id: &str) -> Result<ConnectionView, ConnectionError> {
        self.inspect(id, true, true, None).await
    }

    async fn inspect(
        &mut self,
        id: &str,
        interactive: bool,
        confirm: bool,
        secrets: Option<Secrets>,
    ) -> Result<ConnectionView, ConnectionError> {
        let result = match secrets {
            Some(secrets) => self.open_with_credentials(id, interactive, secrets).await,
            None => match self.load_credentials(id, confirm).await {
                Ok(secrets) => self.open_with_credentials(id, interactive, secrets).await,
                Err(error) => Err(error),
            },
        };
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        match result {
            Ok(secrets) => {
                if confirm {
                    record.pending = false;
                }
                record.last_error = None;
                record.verified_at_ms = Some(chrono::Utc::now().timestamp_millis());
                record.auth_state = if secrets.tokens.is_some() {
                    AuthState::SignedIn
                } else {
                    AuthState::NotRequired
                };
            }
            Err(ConnectionError::KeychainMutationPending) => {
                // The native completion publishes this record. Do not apply
                // stale local state after the caller's wait expires.
                return Err(ConnectionError::KeychainMutationPending);
            }
            Err(error @ (ConnectionError::KeychainBusy | ConnectionError::KeychainUnavailable)) => {
                // The read itself owns its current Keychain status. A caller
                // timeout must leave the saved setup and grants intact.
                if record.auth_state == AuthState::InProgress {
                    record.auth_state = AuthState::SignInNeeded;
                    self.persist()?;
                }
                return Err(error);
            }
            Err(error) => {
                if matches!(
                    error,
                    ConnectionError::Authorization
                        | ConnectionError::ClientIdRequired
                        | ConnectionError::InvalidAuthorization
                ) || record.auth_state == AuthState::InProgress
                {
                    record.auth_state = AuthState::SignInNeeded;
                }
                record.pending = true;
                record.last_error = Some(error.to_string());
                if matches!(error, ConnectionError::Transport) {
                    self.sessions.remove(id);
                }
            }
        }
        self.persist()?;
        self.get(id, None)
    }

    pub fn set_memory(
        &mut self,
        id: &str,
        dont_save: bool,
    ) -> Result<ConnectionView, ConnectionError> {
        self.stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?
            .dont_save_to_memory = dont_save;
        self.persist()?;
        self.get(id, None)
    }

    pub fn set_enabled(
        &mut self,
        id: &str,
        loupist: &str,
        enabled: bool,
    ) -> Result<ConnectionView, ConnectionError> {
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        if enabled && record.pending {
            return Err(ConnectionError::Configuration);
        }
        if enabled {
            record.enabled_loupists.insert(loupist.into());
        } else {
            record.enabled_loupists.remove(loupist);
        }
        self.persist()?;
        self.get(id, Some(loupist))
    }

    pub async fn remove(&mut self, id: &str) -> Result<(), ConnectionError> {
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        record.pending = true;
        record.enabled_loupists.clear();
        self.stored.approvals.remove_connection(id);
        self.persist()?;
        if let Some(Session::Stdio(session)) = self.sessions.remove(id) {
            let _ = session.shutdown(Duration::from_secs(1)).await;
        }
        let access = self.credential_access();
        let entry = id.to_owned();
        tokio::task::spawn_blocking(move || access.remove(&entry))
            .await
            .map_err(|_| ConnectionError::KeychainUnavailable)??;
        self.stored.connections.remove(id);
        Ok(())
    }

    pub async fn set_client(
        &mut self,
        id: &str,
        issuer: &str,
        client_id: String,
        client_secret: Option<String>,
    ) -> Result<ConnectionView, ConnectionError> {
        self.record(id)?;
        http::checked_url(issuer)?;
        if client_id.is_empty()
            || client_id.len() > 2048
            || client_secret
                .as_ref()
                .is_some_and(|s| s.is_empty() || s.len() > 16 * 1024)
        {
            return Err(ConnectionError::Configuration);
        }
        let mut secrets = self.load_credentials(id, true).await?;
        secrets.replace_registration(auth::Registration {
            issuer: issuer.into(),
            client_id,
            token_endpoint_auth_method: if client_secret.is_some() {
                "client_secret_post"
            } else {
                "none"
            }
            .into(),
            client_secret,
            dynamically_registered: false,
        });
        self.credential_access()
            .save_async(id, &secrets, AuthState::SignInNeeded)
            .await?;
        self.begin_sign_in(id)?;
        self.inspect(id, true, true, Some(secrets)).await
    }

    async fn load_credentials(
        &mut self,
        id: &str,
        recheck: bool,
    ) -> Result<Secrets, ConnectionError> {
        let result = credentials::load_async(&self.credential_environment, id, recheck).await?;
        if let Some(secrets) = result {
            return Ok(secrets);
        }
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        if !record.header_names.is_empty()
            || !record.env_keys.is_empty()
            || record.auth_state == AuthState::SignedIn
        {
            record.pending = true;
            record.last_error = Some("credential_missing".into());
            if record.auth_state == AuthState::SignedIn {
                record.auth_state = AuthState::SignInNeeded;
            }
            self.sessions.remove(id);
            self.persist()?;
            return Err(ConnectionError::CredentialStore);
        }
        Ok(Secrets::default())
    }

    async fn open_session(
        &mut self,
        id: &str,
        interactive: bool,
    ) -> Result<Secrets, ConnectionError> {
        let secrets = self.load_credentials(id, false).await?;
        self.open_with_credentials(id, interactive, secrets).await
    }

    async fn open_with_credentials(
        &mut self,
        id: &str,
        interactive: bool,
        mut secrets: Secrets,
    ) -> Result<Secrets, ConnectionError> {
        if self.sessions.contains_key(id) {
            self.refresh_inventory(id, interactive, &mut secrets)
                .await?;
            return Ok(secrets);
        }
        let record = self.record(id)?.clone();
        let access = self.credential_access();
        let (session, tools) = match record.transport {
            TransportConfig::Http { url } => {
                let mut transport = HttpTransport::new(&url)?;
                transport.set_headers(&secrets.headers)?;
                authorized_request(&mut transport, "initialize", json!({"protocolVersion":crate::mcp::MCP_PROTOCOL_VERSION,"capabilities":{},"clientInfo":{"name":"Loupist","version":env!("CARGO_PKG_VERSION")}}), &mut secrets, &access, id, interactive).await?;
                authorized_request(
                    &mut transport,
                    "notifications/initialized",
                    json!({}),
                    &mut secrets,
                    &access,
                    id,
                    interactive,
                )
                .await?;
                let mut session = Session::Http(transport);
                let tools =
                    list_tools(&mut session, &mut secrets, &access, id, interactive).await?;
                (session, tools)
            }
            TransportConfig::Stdio { command, args } => {
                let (executable, arguments) = config::launch_command(&command, &args)?;
                let lease_dir = self
                    .root
                    .parent()
                    .ok_or(ConnectionError::Configuration)?
                    .join("process-leases");
                ensure_private_directory(&lease_dir).map_err(|_| ConnectionError::Configuration)?;
                let private_working_dir = self.root.join(id);
                ensure_private_directory(&private_working_dir)
                    .map_err(|_| ConnectionError::Configuration)?;
                let (session, tools) = McpSession::spawn_custom(McpLaunchConfig {
                    server_id: id.into(),
                    executable,
                    arguments,
                    private_working_dir,
                    lease_dir,
                    environment: config::runtime_environment(&secrets)?,
                    bootstrap: Value::Null,
                })
                .await
                .map_err(|_| ConnectionError::Protocol)?;
                (Session::Stdio(session), tools)
            }
        };
        self.accept_inventory(id, tools, &secrets)?;
        self.sessions.insert(id.into(), session);
        Ok(secrets)
    }

    fn accept_inventory(
        &mut self,
        id: &str,
        tools: Vec<McpTool>,
        secrets: &Secrets,
    ) -> Result<(), ConnectionError> {
        let value = serde_json::to_value(&tools).map_err(|_| ConnectionError::Protocol)?;
        if contains_protected_value(&value, &secrets.protected_values()) {
            return Err(ConnectionError::Protocol);
        }
        if self.record(id)?.tools == tools {
            return Ok(());
        }
        self.stored.approvals.recheck(id, &tools);
        let record = self
            .stored
            .connections
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        if record
            .tools
            .iter()
            .map(policy::definition_hash)
            .collect::<BTreeSet<_>>()
            != tools.iter().map(policy::definition_hash).collect()
        {
            record.needs_review = true;
        }
        record.tools = tools;
        self.persist()
    }

    async fn refresh_inventory(
        &mut self,
        id: &str,
        interactive: bool,
        secrets: &mut Secrets,
    ) -> Result<(), ConnectionError> {
        let access = self.credential_access();
        let session = self
            .sessions
            .get_mut(id)
            .ok_or(ConnectionError::Configuration)?;
        // Re-list before every invocation, including notifications/list_changed.
        // Approvals never outlive a changed descriptor even if a server omits notifications.
        let tools = list_tools(session, secrets, &access, id, interactive).await;
        let tools = match tools {
            Ok(tools) => tools,
            Err(error) => {
                if matches!(error, ConnectionError::Transport) {
                    self.sessions.remove(id);
                }
                return Err(error);
            }
        };
        self.accept_inventory(id, tools, secrets)
    }

    pub async fn connect(
        &mut self,
        loupist: &str,
        id: &str,
        interactive: bool,
    ) -> Result<Vec<Value>, ConnectionError> {
        self.ensure_enabled(loupist, id)?;
        self.open_session(id, interactive).await?;
        let record = self.record(id)?;
        record
            .tools
            .iter()
            .filter(|tool| {
                matches!(
                    self.stored.approvals.choice(loupist, id, tool),
                    Some(ApprovalChoice::Always | ApprovalChoice::AllowOnce)
                )
            })
            .map(|tool| {
                crate::mcp::tool_to_agent_schema(id, &policy::model_tool(&record.name, tool))
                    .map_err(|_| ConnectionError::Protocol)
            })
            .collect()
    }

    fn ensure_enabled(&self, loupist: &str, id: &str) -> Result<(), ConnectionError> {
        let record = self.record(id)?;
        if record.pending || !record.enabled_loupists.contains(loupist) {
            return Err(ConnectionError::ApprovalRequired);
        }
        Ok(())
    }

    #[cfg(test)]
    pub async fn approve(
        &mut self,
        loupist: &str,
        id: &str,
        name: &str,
        expected_hash: &str,
        choice: ApprovalChoice,
    ) -> Result<ConnectionView, ConnectionError> {
        self.prepare_approval(loupist, id).await?;
        self.commit_approval(loupist, id, name, expected_hash, choice)
    }

    pub(crate) async fn prepare_approval(
        &mut self,
        loupist: &str,
        id: &str,
    ) -> Result<(), ConnectionError> {
        self.ensure_enabled(loupist, id)?;
        self.open_session(id, false).await?;
        Ok(())
    }

    pub(crate) fn commit_approval(
        &mut self,
        loupist: &str,
        id: &str,
        name: &str,
        expected_hash: &str,
        choice: ApprovalChoice,
    ) -> Result<ConnectionView, ConnectionError> {
        self.ensure_enabled(loupist, id)?;
        let tool = self
            .record(id)?
            .tools
            .iter()
            .find(|t| t.name == name)
            .cloned()
            .ok_or(ConnectionError::ApprovalRequired)?;
        if policy::definition_hash(&tool) != expected_hash
            || !self.stored.approvals.approve(loupist, id, &tool, choice)
        {
            return Err(ConnectionError::ApprovalRequired);
        }
        let reviewed = self
            .record(id)?
            .tools
            .iter()
            .filter(|tool| policy::eligibility(tool) == ToolEligibility::ReadOnly)
            .all(|tool| self.stored.approvals.choice(loupist, id, tool).is_some());
        self.stored.connections.get_mut(id).unwrap().needs_review = !reviewed;
        self.persist()?;
        self.get(id, Some(loupist))
    }

    pub async fn call(
        &mut self,
        loupist: &str,
        id: &str,
        name: &str,
        arguments: Value,
        unattended: bool,
    ) -> Result<Value, ConnectionError> {
        self.ensure_enabled(loupist, id)?;
        if !arguments.is_object()
            || serde_json::to_vec(&arguments)
                .map_err(|_| ConnectionError::Configuration)?
                .len()
                > 1024 * 1024
        {
            return Err(ConnectionError::Configuration);
        }
        let mut secrets = self.open_session(id, !unattended).await?;
        let tool = self
            .record(id)?
            .tools
            .iter()
            .find(|t| t.name == name)
            .cloned()
            .ok_or(ConnectionError::ApprovalRequired)?;
        if unattended && !self.stored.approvals.unattended_allowed(loupist, id, &tool) {
            return Err(ConnectionError::ApprovalRequired);
        }
        let allow_once =
            self.stored.approvals.choice(loupist, id, &tool) == Some(ApprovalChoice::AllowOnce);
        if !self.stored.approvals.consume(loupist, id, &tool) {
            return Err(ConnectionError::ApprovalRequired);
        }
        // Consume Allow once durably before any network/process write.
        if allow_once {
            self.persist()?;
        }
        let access = self.credential_access();
        let exchange = async {
            match self
                .sessions
                .get_mut(id)
                .ok_or(ConnectionError::Configuration)?
            {
                Session::Http(transport) => {
                    let result = authorized_request(
                        transport,
                        "tools/call",
                        json!({"name":name,"arguments":arguments}),
                        &mut secrets,
                        &access,
                        id,
                        !unattended,
                    )
                    .await?;
                    // Use the same bounded result shape as stdio. Unknown top-level
                    // fields must not bypass the model-facing untrusted delimiters.
                    let result: McpCallResult =
                        serde_json::from_value(result).map_err(|_| ConnectionError::Protocol)?;
                    let result =
                        serde_json::to_value(result).map_err(|_| ConnectionError::Protocol)?;
                    Ok((result, transport.tools_changed))
                }
                Session::Stdio(session) => {
                    let result = match session
                        .call_tool(name, arguments, Duration::from_secs(45))
                        .await
                    {
                        Ok(result) => result,
                        Err(McpError::InvalidParams) => {
                            return Err(ConnectionError::InvalidArguments)
                        }
                        Err(error) => return Err(stdio_error(session, error).await),
                    };
                    let result =
                        serde_json::to_value(result).map_err(|_| ConnectionError::Protocol)?;
                    Ok((result, session.take_tools_changed()))
                }
            }
        }
        .await;
        let (result, changed) = match exchange {
            Ok(reply) => reply,
            Err(error) => {
                if matches!(error, ConnectionError::Transport) {
                    self.sessions.remove(id);
                }
                return Err(error);
            }
        };
        if contains_protected_value(&result, &secrets.protected_values()) {
            return Err(ConnectionError::Protocol);
        }
        if changed {
            self.refresh_inventory(id, false, &mut secrets).await?;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;

async fn stdio_error(session: &McpSession, error: McpError) -> ConnectionError {
    if matches!(
        error,
        McpError::Io(_) | McpError::Timeout | McpError::Stopped
    ) || !session.is_running().await.unwrap_or(false)
    {
        ConnectionError::Transport
    } else {
        // A JSON-RPC rejection, invalid result or oversized reply from a live
        // child leaves its negotiated session usable. Never expose the
        // server's error prose.
        match error {
            McpError::FrameTooLarge => ConnectionError::ResultTooLarge {
                limit_bytes: crate::mcp::MAX_FRAME_BYTES as u64,
            },
            _ => ConnectionError::Protocol,
        }
    }
}

async fn list_tools(
    session: &mut Session,
    secrets: &mut Secrets,
    access: &CredentialAccess,
    id: &str,
    interactive: bool,
) -> Result<Vec<McpTool>, ConnectionError> {
    match session {
        Session::Stdio(session) => match session.list_tools().await {
            Ok(tools) => Ok(tools),
            Err(error) => Err(stdio_error(session, error).await),
        },
        Session::Http(transport) => {
            let mut tools = Vec::new();
            let mut cursors = BTreeSet::new();
            let mut cursor = None;
            let mut bytes = 0usize;
            for _ in 0..64 {
                let params = cursor
                    .as_ref()
                    .map(|c| json!({"cursor":c}))
                    .unwrap_or_else(|| json!({}));
                let page = authorized_request(
                    transport,
                    "tools/list",
                    params,
                    secrets,
                    access,
                    id,
                    interactive,
                )
                .await?;
                bytes += serde_json::to_vec(&page)
                    .map_err(|_| ConnectionError::Protocol)?
                    .len();
                if bytes > 8 * 1024 * 1024 {
                    return Err(ConnectionError::Protocol);
                }
                cursor = http::parse_inventory_page(&page, &mut tools, &mut cursors)?;
                if cursor.is_none() {
                    transport.tools_changed = false;
                    return Ok(tools);
                }
            }
            Err(ConnectionError::Protocol)
        }
    }
}

async fn authorized_request(
    transport: &mut HttpTransport,
    method: &str,
    params: Value,
    secrets: &mut Secrets,
    access: &CredentialAccess,
    id: &str,
    interactive: bool,
) -> Result<Value, ConnectionError> {
    let mut scope_attempts = 0;
    let mut refresh_attempted = false;
    let mut authorization_attempts = 0;
    loop {
        let bearer = secrets
            .tokens
            .as_ref()
            .map(|t| (t.resource.as_str(), t.access_token.as_str()));
        let challenge = match transport.request(method, params.clone(), bearer).await? {
            Reply::Result(value) => return Ok(value),
            Reply::Challenge(challenge) => challenge,
        };
        let parsed = auth::parse_challenge(&challenge.headers)?;
        let found = auth::discover(transport.resource(), &parsed).await?;
        if secrets
            .tokens
            .as_ref()
            .is_some_and(|t| t.issuer != found.metadata.issuer)
        {
            // Never transfer a token, refresh token or DCR client secret to a new issuer.
            if let Some(tokens) = secrets.tokens.take() {
                secrets.retire_values(
                    std::iter::once(tokens.access_token).chain(tokens.refresh_token),
                );
            }
            if let Some(registration) = secrets.registration.take() {
                if !registration.dynamically_registered {
                    return Err(ConnectionError::InvalidAuthorization);
                }
                secrets.retire_values(registration.client_secret);
            }
        }
        if challenge.status == reqwest::StatusCode::UNAUTHORIZED && !refresh_attempted {
            refresh_attempted = true;
            if let (Some(registration), Some(tokens)) = (&secrets.registration, &secrets.tokens) {
                if tokens.refresh_token.is_some() {
                    if let Ok(tokens) = auth::refresh(&found.metadata, registration, tokens).await {
                        secrets.replace_tokens(tokens);
                        secrets.metadata = Some(found.metadata);
                        access.save_async(id, secrets, AuthState::SignedIn).await?;
                        continue;
                    }
                }
            }
        }
        if !interactive {
            return Err(ConnectionError::Authorization);
        }
        let scopes = if challenge.status == reqwest::StatusCode::FORBIDDEN {
            auth::scope_upgrade(
                secrets
                    .tokens
                    .as_ref()
                    .ok_or(ConnectionError::Authorization)?,
                &challenge,
                &mut scope_attempts,
            )?
        } else {
            if authorization_attempts >= 1 {
                return Err(ConnectionError::Authorization);
            }
            authorization_attempts += 1;
            found.scopes
        };
        let (registration, tokens) = auth::authorize(
            &found.metadata,
            transport.resource(),
            &scopes,
            secrets.registration.as_ref(),
        )
        .await?;
        secrets.replace_registration(registration);
        secrets.metadata = Some(found.metadata);
        secrets.replace_tokens(tokens);
        access.save_async(id, secrets, AuthState::SignedIn).await?;
    }
}
