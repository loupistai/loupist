//! Personal Antigravity sessions use the official agent's ACP pipe and the
//! turn-scoped Loupist MCP bridge; the runtime owns the account and its private profile.
pub(crate) mod inference;

use super::acp::{Acp, GeminiModel, SessionModels, SessionStartConfig};
use crate::app::{AppArtifacts, AppState, CommandError};
use crate::mcp_bridge::McpBridgeHandle;
use crate::providers::support::{ProviderSupportCoordinator, ProviderSupportLease};
use futures_util::FutureExt;
use std::{
    future::Future,
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{io::BufReader, time::Instant};
#[cfg(unix)]
type Reader = tokio::process::ChildStdout;
#[cfg(unix)]
type Writer = tokio::process::ChildStdin;
#[cfg(windows)]
type Reader = tokio::fs::File;
#[cfg(windows)]
type Writer = tokio::fs::File;
type Wire = Acp<BufReader<Reader>, Writer>;

pub(crate) const PROVIDER: &str = "google-antigravity";
const MODEL_SNAPSHOT_LIMIT: u64 = 64 * 1024;

pub(in crate::commands) struct Client {
    wire: Wire,
    pub model: GeminiModel,
    pub thinking_level: String,
    process: Process,
    _account: tokio::sync::OwnedRwLockReadGuard<()>,
    support: ProviderSupportCoordinator,
}

pub(super) struct Process {
    // Rust drops fields in declaration order. Even if close is interrupted,
    // the group guard must finish signaling before the child can reap its PID.
    #[cfg(unix)]
    pub group: crate::process_lease::OwnedProcessGroup,
    #[cfg(unix)]
    pub child: tokio::process::Child,
    #[cfg(windows)]
    pub native: super::windows::Child,
    pub files: tempfile::TempDir,
    #[cfg(target_os = "macos")]
    pub _pinned_executable: Option<std::fs::File>,
    pub workspace: PathBuf,
}

pub(super) fn unconfirmed_exit(error: impl std::fmt::Display) -> io::Error {
    io::Error::new(
        io::ErrorKind::TimedOut,
        format!("Google process exit unconfirmed: {error}"),
    )
}

impl Process {
    pub(super) fn pid(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            self.child.id()
        }
        #[cfg(windows)]
        {
            None
        }
    }

    fn pipes(&mut self) -> io::Result<(Reader, Writer)> {
        #[cfg(unix)]
        {
            Ok((
                self.child
                    .stdout
                    .take()
                    .ok_or_else(super::control::invalid)?,
                self.child
                    .stdin
                    .take()
                    .ok_or_else(super::control::invalid)?,
            ))
        }
        #[cfg(windows)]
        {
            self.native.pipes()
        }
    }

    async fn close(mut self, stop: bool) -> io::Result<()> {
        #[cfg(unix)]
        {
            let pid = self
                .child
                .id()
                .ok_or_else(|| unconfirmed_exit("missing process id"))?;
            // Reserve the leader PID until all members have exited. Reaping it
            // earlier would make a later process-group signal unsafe.
            let group_id = pid as i32;
            if stop
                || !crate::process_lease::confirm_process_group_exit(
                    group_id,
                    Duration::from_secs(2),
                )
                .await
                .is_confirmed()
            {
                // Darwin can reject a signal to a group whose last member
                // has already become a zombie. Only the subsequent whole-group
                // observation can release this account for reuse.
                let signal = self.group.kill();
                if !crate::process_lease::confirm_process_group_exit(
                    group_id,
                    Duration::from_secs(3),
                )
                .await
                .is_confirmed()
                {
                    signal.map_err(unconfirmed_exit)?;
                    return Err(unconfirmed_exit("process group still active"));
                }
            }
            self.group.disarm();
            let status = tokio::time::timeout(Duration::from_secs(3), self.child.wait())
                .await
                .map_err(unconfirmed_exit)?
                .map_err(unconfirmed_exit)?;
            self.group.complete().map_err(io::Error::other)?;
            if !stop && !status.success() {
                return Err(io::Error::other("Google client exited unsuccessfully"));
            }
        }
        #[cfg(windows)]
        {
            self.native.close(stop).await?;
        }
        self.files.close()
    }
}

impl Client {
    pub(in crate::commands) async fn close(self, stop: bool) -> io::Result<()> {
        let Self {
            mut wire,
            process,
            _account,
            support,
            ..
        } = self;
        if !stop {
            let _ = wire.close_session().await;
        }
        drop(wire);
        let result = close_owned(process, stop, &support).await;
        drop(_account);
        result
    }

    pub(in crate::commands) async fn send_prompt_blocks(
        &mut self,
        blocks: &[super::acp::AcpPromptBlock],
    ) -> io::Result<u64> {
        self.wire.send_prompt_blocks(blocks).await
    }

    pub(in crate::commands) async fn read_next_prompt_message(
        &mut self,
        prompt_id: u64,
    ) -> io::Result<super::acp::AcpMessage> {
        self.wire.read_next_prompt_message(prompt_id).await
    }

    pub(in crate::commands) async fn cancel_session(&mut self) -> io::Result<()> {
        self.wire.cancel_session().await
    }
}

#[cfg(windows)]
pub(super) async fn check_windows(path: &Path) -> io::Result<()> {
    let process = super::windows::spawn(path.to_owned(), None, false, None)
        .await
        .map_err(|e| io::Error::new(e.kind(), format!("Windows AppContainer preparation: {e}")))?;
    check_offline(process).await
}

#[cfg(any(target_os = "macos", windows))]
pub(super) async fn check_offline(mut process: Process) -> io::Result<()> {
    let result = async {
        let (reader, writer) = process.pipes()?;
        let mut wire = Acp::new(BufReader::new(reader), writer);
        tokio::time::timeout(Duration::from_secs(15), wire.initialize())
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "ACP initialize deadline"))??;
        tokio::time::timeout(
            Duration::from_secs(15),
            wire.check_disconnected(&process.workspace),
        )
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "ACP session/new deadline"))?
        .map_err(|e| {
            #[cfg(target_os = "macos")]
            if super::acp::is_transient_loopback_bind(&e) {
                return e;
            }
            io::Error::new(e.kind(), format!("ACP signed-out response: {e}"))
        })
    }
    .await;
    process.close(result.is_err()).await?;
    result
}

pub(super) fn runtime_dir_in(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("official-clients/google-personal")
}

pub(super) fn runtime_dir(state: &AppState) -> PathBuf {
    runtime_dir_in(&state.artifacts.app_data_dir)
}

pub(crate) fn is_connected_in_app_dir(app_data_dir: &Path) -> bool {
    models(&runtime_dir_in(app_data_dir)).is_ok_and(|models| !models.is_empty())
}

pub(crate) fn is_connected(state: &AppState) -> bool {
    is_connected_in_app_dir(&state.artifacts.app_data_dir)
}

/// Current platform client presence. The sandbox launcher verifies the pinned executable at use.
pub(crate) fn runtime_available(_app_data_dir: &Path) -> bool {
    #[cfg(all(test, unix))]
    if _app_data_dir.join("fixtures/antigravity-acp").is_file() {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        std::env::home_dir().is_some_and(|home| {
            super::client_location(super::OfficialClient::Agy, &home, None).is_file()
        })
    }
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .is_some_and(|local| {
                super::client_location(super::OfficialClient::Agy, &local, Some(&local)).is_file()
            })
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        false
    }
}

pub(crate) fn include_models(
    catalog: &mut crate::providers::catalog::ModelCatalog,
    app_data_dir: &Path,
) {
    catalog.models.retain(|model| model.provider != PROVIDER);
    catalog.models.extend(configured_models(app_data_dir));
}

pub(crate) fn configured_models(
    app_data_dir: &Path,
) -> Vec<crate::providers::catalog::ConfiguredModel> {
    let Ok(models) = models(&runtime_dir_in(app_data_dir)) else {
        return Vec::new();
    };
    models
        .into_iter()
        .map(|model| {
            let mut thinking_levels: Vec<String> =
                model.thinking_levels().map(str::to_owned).collect();
            if thinking_levels.is_empty() {
                thinking_levels.push("off".into());
            }
            let reasoning = thinking_levels.len() > 1;
            let input = if model.supports_images {
                vec!["text".into(), "image".into()]
            } else {
                vec!["text".into()]
            };
            crate::providers::catalog::ConfiguredModel {
                id: format!("{PROVIDER}/{}", model.id),
                name: model.name,
                provider: PROVIDER.to_owned(),
                model: model.id,
                input,
                reasoning,
                context_window: model.context_window.unwrap_or(1_048_576),
                max_tokens: model.max_tokens.unwrap_or(65_536),
                thinking_levels,
                thinking_level_map: model
                    .thinking_level_map
                    .into_iter()
                    .map(|(level, value)| (level, Some(value)))
                    .collect(),
                run_controls: vec![],
            }
        })
        .collect()
}

pub(in crate::commands) fn offered(state: &AppState, id: &str) -> bool {
    models(&runtime_dir(state)).is_ok_and(|models| models.iter().any(|model| model.id == id))
}

pub(crate) fn has_offered_profile(state: &AppState, model_profile_id: &str) -> bool {
    model_profile_id
        .strip_prefix(PROVIDER)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|id| offered(state, id))
}

fn unavailable() -> CommandError {
    CommandError::new(
        "provider_unavailable",
        "Connect the official Google Antigravity client and choose an available Gemini model.",
    )
}

pub(in crate::commands) fn validate_thinking_level<'a>(
    state: &AppState,
    model_id: &str,
    level: &'a str,
) -> Result<Option<&'a str>, CommandError> {
    thinking_level_in(&state.artifacts.app_data_dir, model_id, level)
}

fn thinking_level_in<'a>(
    app_data_dir: &Path,
    model_id: &str,
    level: &'a str,
) -> Result<Option<&'a str>, CommandError> {
    let model = models(&runtime_dir_in(app_data_dir))
        .ok()
        .and_then(|models| models.into_iter().find(|model| model.id == model_id))
        .ok_or_else(unavailable)?;
    if level.is_empty() || (level == "off" && model.thinking_level_map.is_empty()) {
        return Ok(None);
    }
    if model.thinking_levels().any(|known| known == level) {
        return Ok(Some(level));
    }
    Err(CommandError::invalid(
        "The selected Gemini thinking level is unavailable.",
    ))
}

#[cfg(all(test, target_os = "macos", target_arch = "aarch64", debug_assertions))]
pub(in crate::commands) async fn open(
    state: &AppState,
    model_id: &str,
    thinking_level: &str,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Client, CommandError> {
    open_inner(state, model_id, thinking_level, None, cancel).await
}

pub(in crate::commands) async fn open_for_turn(
    state: &AppState,
    model_id: &str,
    thinking_level: &str,
    system_prompt_append: String,
    bridge: &crate::mcp_bridge::McpBridgeHandle,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Client, CommandError> {
    open_inner(
        state,
        model_id,
        thinking_level,
        Some((system_prompt_append, bridge)),
        cancel,
    )
    .await
}

async fn open_inner(
    state: &AppState,
    model_id: &str,
    thinking_level: &str,
    mcp: Option<(String, &crate::mcp_bridge::McpBridgeHandle)>,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Client, CommandError> {
    let account = state
        .provider_support
        .google_account
        .clone()
        .try_read_owned()
        .map_err(|_| CommandError::conflict("The Google connection is changing."))?;
    state.provider_support.ensure_google_process_stopped()?;
    if *cancel.borrow() {
        return Err(CommandError::conflict("The response was stopped"));
    }
    let level = validate_thinking_level(state, model_id, thinking_level)?;
    let stop = session_stop(
        async {
            let _ = cancel.wait_for(|value| *value).await;
        },
        Instant::now() + Duration::from_secs(30),
    );
    tokio::pin!(stop);
    let (prompt, bridge) = mcp
        .as_ref()
        .map(|(prompt, bridge)| (prompt.as_str(), *bridge))
        .unzip();
    let (process, mut wire, choices) = start_session(
        &state.artifacts,
        &state.provider_support,
        prompt,
        bridge,
        &mut stop,
    )
    .await
    .map_err(|error| match error.kind() {
        io::ErrorKind::Interrupted => CommandError::conflict("The response was stopped"),
        _ => unavailable(),
    })?;
    let result = tokio::select! {
        biased;
        kind = &mut stop => Err(io::Error::from(kind)),
        result = wire.configure(choices, model_id, level) => result,
    };
    match result {
        Ok((model, thinking_level)) => Ok(Client {
            wire,
            model,
            thinking_level,
            process,
            _account: account,
            support: state.provider_support.clone(),
        }),
        Err(error) => {
            drop(wire);
            close_owned(process, true, &state.provider_support)
                .await
                .map_err(|_| unavailable())?;
            Err(open_error(error))
        }
    }
}

fn open_error(error: io::Error) -> CommandError {
    match error.kind() {
        io::ErrorKind::Interrupted => CommandError::conflict("The response was stopped"),
        io::ErrorKind::InvalidInput => CommandError::invalid(error.to_string()),
        _ => unavailable(),
    }
}

async fn session_stop(cancel: impl Future, deadline: Instant) -> io::ErrorKind {
    match tokio::time::timeout_at(deadline, cancel).await {
        Ok(_) => io::ErrorKind::Interrupted,
        Err(_) => io::ErrorKind::TimedOut,
    }
}

// Never cancel a spawn in progress: Windows can still produce a child after Stop.
// Reap a failed child under the account lease before granting its replacement the bridge.
async fn start_session(
    artifacts: &AppArtifacts,
    support: &ProviderSupportCoordinator,
    prompt: Option<&str>,
    bridge: Option<&McpBridgeHandle>,
    stop: impl Future<Output = io::ErrorKind>,
) -> io::Result<(Process, Wire, SessionModels)> {
    tokio::pin!(stop);
    let mut retried = false;
    loop {
        if let Some(kind) = stop.as_mut().now_or_never() {
            return Err(kind.into());
        }
        let socket = bridge.and_then(McpBridgeHandle::socket_path_opt);
        let mut process = spawn_with_mcp(artifacts, false, socket).await?;
        if let (Some(bridge), Some(pid)) = (bridge, process.pid()) {
            bridge.set_peer_pid(pid);
        }
        let handshake = async {
            let (reader, writer) = process.pipes()?;
            let mut wire = Acp::new(BufReader::new(reader), writer);
            wire.initialize().await?;
            let choices = if let Some(prompt) = prompt {
                let mcp_servers = bridge
                    .map(|bridge| super::acp::McpServerSpec {
                        transport_type: "http".into(),
                        name: "loupist".into(),
                        url: bridge.mcp_url.clone(),
                        headers: vec![super::acp::McpHeader {
                            name: "Authorization".into(),
                            value: format!("Bearer {}", bridge.token),
                        }],
                    })
                    .into_iter()
                    .collect();
                wire.start_with_config(&SessionStartConfig {
                    cwd: process.workspace.clone(),
                    disable_built_in_tools: true,
                    mcp_servers,
                    system_prompt_append: prompt.to_owned(),
                })
                .await?
            } else {
                wire.start(&process.workspace).await?
            };
            Ok((wire, choices))
        };
        let result = tokio::select! {
            biased;
            kind = &mut stop => Err(io::Error::from(kind)),
            result = handshake => result,
        };
        match result {
            Ok((wire, choices)) => return Ok((process, wire, choices)),
            Err(error) => {
                if let Some(bridge) = bridge {
                    bridge.clear_peer_pid();
                }
                if let Err(cleanup) = close_owned(process, true, support).await {
                    // Keep the ACP failure for account/quota classification. An
                    // unconfirmed close blocks account reuse and always ends this attempt.
                    eprintln!(
                        "Loupist could not close the Google session ({})",
                        cleanup.kind()
                    );
                    return Err(error);
                }
                if retried || !super::acp::is_transient_loopback_bind(&error) {
                    return Err(error);
                }
                retried = true;
            }
        }
    }
}

async fn close_owned(
    process: Process,
    stop: bool,
    support: &ProviderSupportCoordinator,
) -> io::Result<()> {
    let result = process.close(stop).await;
    if result
        .as_ref()
        .is_err_and(|error| error.kind() == io::ErrorKind::TimedOut)
    {
        support.mark_google_shutdown_unconfirmed();
    }
    result
}

async fn spawn(state: &AppState, login: bool) -> io::Result<Process> {
    spawn_with_mcp(&state.artifacts, login, None).await
}

async fn spawn_with_mcp(
    artifacts: &AppArtifacts,
    login: bool,
    mcp_socket: Option<&Path>,
) -> io::Result<Process> {
    #[cfg(all(test, unix))]
    {
        let binary = artifacts.app_data_dir.join("fixtures/antigravity-acp");
        if binary.is_file() {
            let files = tempfile::tempdir()?;
            let workspace = files.path().to_owned();
            let mut command = tokio::process::Command::new(binary);
            if login {
                command.arg("--login");
            }
            use std::process::Stdio;
            command
                .env_clear()
                .current_dir(&workspace)
                .process_group(0)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let (child, group) = crate::process_lease::OwnedProcessGroup::spawn(&mut command)?;
            return Ok(Process {
                child,
                group,
                files,
                #[cfg(target_os = "macos")]
                _pinned_executable: None,
                workspace,
            });
        }
    }
    #[cfg(target_os = "macos")]
    {
        let installed = super::client_location(
            super::OfficialClient::Agy,
            &std::env::home_dir().ok_or_else(super::control::invalid)?,
            None,
        );
        super::macos::spawn_chat(
            &installed,
            &artifacts.process_lease_dir,
            &runtime_dir_in(&artifacts.app_data_dir),
            login,
            mcp_socket,
        )
        .await
    }
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(super::control::invalid)?;
        let installed = super::client_location(super::OfficialClient::Agy, &local, Some(&local));
        super::windows::spawn(
            installed,
            Some(runtime_dir_in(&artifacts.app_data_dir)),
            login,
            mcp_socket.map(Path::to_path_buf),
        )
        .await
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (artifacts, login, mcp_socket);
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}

pub(super) fn models(root: &Path) -> io::Result<Vec<GeminiModel>> {
    let bytes = crate::fs::artifact_trust::read_private_regular_file_bounded(
        &root.join("connected-models.json"),
        MODEL_SNAPSHOT_LIMIT,
    )
    .map_err(io::Error::other)?;
    Ok(serde_json::from_slice(&bytes)?)
}

// Keep the admission lease until the blocking Windows spawn returns and every
// owned process has exited. A cancelled handshake cannot become a later login.
async fn connection_stage<T>(
    state: &AppState,
    lease: &ProviderSupportLease,
    login: bool,
    timeout: Duration,
    work: impl for<'a> AsyncFnOnce(&'a mut Process) -> io::Result<T>,
) -> io::Result<T> {
    if lease.is_cancelled() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    let mut process = spawn(state, login).await?;
    let result = tokio::select! {
        biased;
        _ = lease.cancelled() => Err(io::ErrorKind::Interrupted.into()),
        response = tokio::time::timeout(timeout, work(&mut process)) =>
            response.map_err(|_|io::Error::from(io::ErrorKind::TimedOut)).and_then(|v|v),
    };
    close_owned(process, result.is_err(), &state.provider_support).await?;
    result
}

pub(crate) fn login_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let single = |key: &str, expected: &str| {
        let mut values = parsed.query_pairs().filter(|(name, _)| name == key);
        values.next().is_some_and(|(_, v)| v == expected) && values.next().is_none()
    };
    parsed.scheme() == "https"
        && parsed.host_str() == Some("accounts.google.com")
        && parsed.path() == "/o/oauth2/auth"
        && parsed.port().is_none()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.fragment().is_none()
        && url.len() <= 4096
        && parsed
            .query_pairs()
            .filter(|(name, _)| name == "code_challenge")
            .count()
            == 1
        && parsed.query_pairs().any(|(name, value)| {
            name == "code_challenge"
                && value.len() == 43
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        })
        && single(
            "client_id",
            "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
        )
        && single("response_type", "code")
        && single("code_challenge_method", "S256")
        && single("redirect_uri", "https://antigravity.google/oauth-callback")
}

async fn terminal_login(
    process: &mut Process,
    lease: &crate::providers::support::ProviderSupportLease,
    events: &tauri::ipc::Channel<crate::providers::connection::ProviderConnectionEvent>,
) -> io::Result<()> {
    use crate::providers::{
        connection::ProviderConnectionEvent,
        support::{ManualEntry, PasteRule},
    };
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    let (reader, mut writer) = process.pipes()?;
    let mut output = BufReader::new(reader).take(16 * 1024);
    let url = tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            let mut line = String::new();
            if output.read_line(&mut line).await? == 0 {
                return Err(super::control::invalid());
            }
            if let Some(url) = line.split_ascii_whitespace().find(|token| login_url(token)) {
                return Ok::<_, io::Error>(url.to_owned());
            }
        }
    })
    .await
    .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
    lease
        .set_oauth_authorization_url(url.clone())
        .map_err(|_| super::control::invalid())?;
    let (sender, mut answers) = tokio::sync::mpsc::unbounded_channel();
    lease
        .set_manual_entry(ManualEntry {
            request_id: "google-personal".into(),
            rule: PasteRule::GoogleOfficialCode,
            responder: sender,
        })
        .map_err(|_| super::control::invalid())?;
    let opened = if cfg!(test) {
        true
    } else {
        let link = url.clone();
        tokio::task::spawn_blocking(move || crate::web::external_browser::open(&link).is_ok())
            .await
            .map_err(io::Error::other)?
    };
    events
        .send(ProviderConnectionEvent::OpeningBrowser {
            message: "Google Antigravity sign-in".into(),
            opened,
            url: (!opened).then_some(url),
        })
        .map_err(io::Error::other)?;
    events
        .send(ProviderConnectionEvent::ManualEntry)
        .map_err(io::Error::other)?;
    let (_, code) = answers.recv().await.ok_or_else(super::control::invalid)?;
    writer.write_all(code.as_bytes()).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await?;
    drop(writer);
    // Consume bounded terminal output to EOF without exposing provider output
    // or the code. The next authenticated ACP session validates the result.
    tokio::time::timeout(
        Duration::from_secs(30),
        tokio::io::copy(&mut output, &mut tokio::io::sink()),
    )
    .await
    .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
    Ok(())
}

/// The user explicitly links the account owned by the official client. Store
/// its offered text models only after personal OAuth and session/new succeed.
pub(crate) async fn connect(
    state: &AppState,
    channel: &tauri::ipc::Channel<crate::providers::connection::ProviderConnectionEvent>,
    attempt: Option<&str>,
) -> Result<crate::providers::catalog::ModelCatalogView, CommandError> {
    let _account = state
        .provider_support
        .google_account
        .try_write()
        .map_err(|_| {
            CommandError::conflict("Stop the active Google turn before changing accounts.")
        })?;
    state.provider_support.ensure_google_process_stopped()?;
    let id = attempt
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
        .ok_or_else(|| CommandError::invalid("Missing sign-in attempt"))?;
    let lease = state.provider_support.acquire_personal_oauth(id).await?;
    let result = async {
        connection_stage(state, &lease, false, Duration::from_secs(30), async |p| {
            let (reader, writer) = p.pipes()?;
            Acp::new(BufReader::new(reader), writer)
                .initialize_mode(true)
                .await
        })
        .await?;
        // Connect is an explicit account choice, even if another installed
        // Google client left an authenticated session in the system keyring.
        invalidate_models(state)?;
        connection_stage(state, &lease, true, Duration::from_secs(600), async |p| {
            terminal_login(p, &lease, channel).await
        })
        .await?;
        let stop = session_stop(lease.cancelled(), Instant::now() + Duration::from_secs(30));
        tokio::pin!(stop);
        let (process, mut wire, choices) = start_session(
            &state.artifacts,
            &state.provider_support,
            None,
            None,
            &mut stop,
        )
        .await?;
        let offered = tokio::select! {
            biased;
            kind = &mut stop => Err(io::Error::from(kind)),
            result = wire.discover_models(choices) => result,
        };
        drop(wire);
        close_owned(process, offered.is_err(), &state.provider_support).await?;
        let offered = offered?;
        if lease.is_cancelled() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let root = runtime_dir(state);
        std::fs::create_dir_all(&root)?;
        let mut file = tempfile::NamedTempFile::new_in(&root)?;
        serde_json::to_writer(&mut file, &offered)?;
        if file.as_file().metadata()?.len() > MODEL_SNAPSHOT_LIMIT {
            return Err(super::control::invalid());
        }
        file.as_file().sync_all()?;
        file.persist(root.join("connected-models.json"))
            .map_err(|error| error.error)?;
        Ok::<_, io::Error>(())
    }
    .await;
    if let Err(error) = result {
        if super::control::is_unsupported_client_error(&error) {
            let _ = channel.send(
                crate::providers::connection::ProviderConnectionEvent::Failed {
                    reason: crate::providers::connection::ConnectFailure::UnsupportedClient,
                },
            );
        }
        return Err(map_connect_error(&error));
    }
    let _ = crate::providers::status::record(
        state,
        PROVIDER,
        crate::providers::status::Trigger::Connected(
            crate::providers::status::CredentialKind::Plan,
        ),
    );
    state.model_catalog_view()
}

pub(crate) async fn refresh_models(state: &AppState) -> Result<(), CommandError> {
    let _account = state
        .provider_support
        .google_account
        .try_read()
        .map_err(|_| {
            CommandError::conflict("Stop the active Google turn before refreshing models.")
        })?;
    state.provider_support.ensure_google_process_stopped()?;
    if !is_connected(state) {
        return Err(unavailable());
    }
    let offered = async {
        let stop = session_stop(
            std::future::pending::<()>(),
            Instant::now() + Duration::from_secs(30),
        );
        let (process, mut wire, choices) =
            start_session(&state.artifacts, &state.provider_support, None, None, stop).await?;
        let discovered =
            tokio::time::timeout(Duration::from_secs(30), wire.discover_models(choices))
                .await
                .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))
                .and_then(|result| result);
        drop(wire);
        close_owned(process, discovered.is_err(), &state.provider_support).await?;
        discovered
    }
    .await
    .map_err(|error| {
        if error.kind() == io::ErrorKind::PermissionDenied {
            CommandError::new(
                "provider_unavailable",
                "Sign in to Google Antigravity before refreshing models.",
            )
        } else {
            unavailable()
        }
    })?;
    let root = runtime_dir(state);
    std::fs::create_dir_all(&root).map_err(crate::commands::map_internal)?;
    let mut file = tempfile::NamedTempFile::new_in(&root).map_err(crate::commands::map_internal)?;
    serde_json::to_writer(&mut file, &offered).map_err(crate::commands::map_internal)?;
    if file
        .as_file()
        .metadata()
        .map_err(crate::commands::map_internal)?
        .len()
        > MODEL_SNAPSHOT_LIMIT
    {
        return Err(crate::commands::map_internal(super::control::invalid()));
    }
    file.as_file()
        .sync_all()
        .map_err(crate::commands::map_internal)?;
    file.persist(root.join("connected-models.json"))
        .map_err(|error| crate::commands::map_internal(error.error))?;
    Ok(())
}

pub(crate) fn forget(
    state: &AppState,
) -> Result<crate::providers::catalog::ModelCatalogView, CommandError> {
    let _account = state
        .provider_support
        .google_account
        .try_write()
        .map_err(|_| CommandError::conflict("Stop the active Google turn before disconnecting."))?;
    if !is_connected(state)
        && crate::providers::status::load(state, PROVIDER)?
            .is_some_and(|row| row.state == crate::providers::status::ProviderState::Disconnected)
    {
        state
            .store
            .provider_status_delete(PROVIDER)
            .map_err(crate::commands::map_internal)?;
        return state.model_catalog_view();
    }
    invalidate_models(state).map_err(crate::commands::map_internal)?;
    let _ = crate::providers::status::record(
        state,
        PROVIDER,
        crate::providers::status::Trigger::Disconnected(crate::providers::status::used_by(
            state, PROVIDER,
        )),
    );
    state.model_catalog_view()
}

fn map_connect_error(error: &io::Error) -> CommandError {
    if error.kind() == io::ErrorKind::Interrupted {
        return CommandError::new("cancelled", "Google connection was cancelled.");
    }
    if super::control::is_unsupported_client_error(error) {
        return crate::providers::connection::connect_failed(
            crate::providers::connection::ConnectFailure::UnsupportedClient,
        );
    }
    CommandError::new(
        "provider_unavailable",
        "The official Google Antigravity client could not finish connecting.",
    )
}

fn invalidate_models(state: &AppState) -> io::Result<()> {
    match std::fs::remove_file(runtime_dir(state).join("connected-models.json")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn map_connect_error_preserves_unsupported_client_and_cancellation() {
        let unsupported_client =
            map_connect_error(&super::super::control::unsupported_client_error());
        assert_eq!(unsupported_client.code, "provider_connect_failed");
        assert_eq!(unsupported_client.message, "unsupported_client");

        // An unsupported platform (e.g. Linux) must not ask the user to reinstall the CLI.
        let unsupported_platform = map_connect_error(&io::Error::from(io::ErrorKind::Unsupported));
        assert_eq!(unsupported_platform.code, "provider_unavailable");

        let cancelled = map_connect_error(&io::Error::from(io::ErrorKind::Interrupted));
        assert_eq!(cancelled.code, "cancelled");

        let generic = map_connect_error(&io::Error::from(io::ErrorKind::BrokenPipe));
        assert_eq!(generic.code, "provider_unavailable");
    }

    #[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
    #[tokio::test]
    async fn discovery_reaps_and_retries_one_cold_bind_then_stops() {
        use crate::commands::tests::chat_behavior::{install_google_fixture, link_google_fixture};

        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_persistent_test(temp.path().join("app"));
        let fixture = install_google_fixture(&state);
        let failures = fixture.join("bind-failures");
        std::fs::write(&failures, "1").unwrap();
        link_google_fixture(&state).await.unwrap();
        assert!(is_connected(&state));
        assert_eq!(std::fs::read_to_string(&failures).unwrap(), "0");

        std::fs::write(&failures, "3").unwrap();
        let error = link_google_fixture(&state).await.err().unwrap();
        assert_eq!(error.code, "provider_unavailable");
        assert_eq!(std::fs::read_to_string(&failures).unwrap(), "1");
        assert!(!is_connected(&state));
        let pid: i32 = std::fs::read_to_string(fixture.join("failed-pid"))
            .unwrap()
            .parse()
            .unwrap();
        // SAFETY: signal zero only queries whether the fixture child still exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }

    #[test]
    fn v021_connected_models_still_open_the_catalog_without_a_thinking_picker() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_persistent_test(temp.path().join("profile"));
        let root = runtime_dir(&state);
        std::fs::create_dir_all(&root).unwrap();
        let mut snapshot = tempfile::NamedTempFile::new_in(&root).unwrap();
        snapshot
            .write_all(br#"[{"id":"gemini-fixture-high","name":"Gemini Fixture (High)"}]"#)
            .unwrap();
        snapshot
            .persist(root.join("connected-models.json"))
            .unwrap();
        let catalog = state.model_catalog_view().unwrap();
        let model = catalog
            .models
            .iter()
            .find(|model| model.provider == PROVIDER)
            .unwrap();
        assert_eq!(model.id, "google-antigravity/gemini-fixture-high");
        assert_eq!(model.thinking_levels, ["off"]);
        assert!(!model.reasoning);
        assert!(model.thinking_level_map.is_empty());
        assert_eq!(
            validate_thinking_level(&state, &model.model, "off").unwrap(),
            None
        );
        assert!(validate_thinking_level(&state, &model.model, "high").is_err());
    }
}
