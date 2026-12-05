//! Personal Antigravity sessions use the official agent's ACP pipe. Chat supplies
//! text only; the runtime owns the account and its private profile.
use super::acp::{Acp, GeminiModel};
use crate::{
    app::{AppState, CommandError},
    domain::ChatMessage,
};
use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::BufReader;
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

pub(in crate::commands) struct Client {
    wire: Wire,
    pub model: GeminiModel,
    process: Process,
    _account: tokio::sync::OwnedRwLockReadGuard<()>,
}

pub(super) struct Process {
    #[cfg(unix)]
    pub child: tokio::process::Child,
    #[cfg(unix)]
    pub group: crate::process_lease::OwnedProcessGroup,
    #[cfg(windows)]
    pub native: super::windows::Child,
    pub files: tempfile::TempDir,
    pub workspace: PathBuf,
}

impl Process {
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
            let pid = self.child.id().ok_or_else(super::control::invalid)?;
            if stop
                || tokio::time::timeout(Duration::from_secs(2), self.child.wait())
                    .await
                    .is_err()
            {
                self.group.kill().map_err(io::Error::other)?;
            }
            let status = tokio::time::timeout(Duration::from_secs(3), self.child.wait())
                .await
                .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
            if !crate::process_lease::confirm_process_group_exit(pid as i32, Duration::from_secs(2))
                .await
                .is_confirmed()
            {
                self.group.kill().map_err(io::Error::other)?;
                if !crate::process_lease::confirm_process_group_exit(
                    pid as i32,
                    Duration::from_secs(2),
                )
                .await
                .is_confirmed()
                {
                    return Err(io::Error::other("Google client did not exit"));
                }
            }
            self.group.disarm();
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
            wire,
            process,
            _account,
            ..
        } = self;
        drop(wire);
        let result = process.close(stop).await;
        drop(_account);
        result
    }
    pub(in crate::commands) async fn prompt(
        &mut self,
        messages: &[ChatMessage],
        current: &str,
        delta: impl FnMut(&str) -> io::Result<()>,
    ) -> io::Result<()> {
        self.wire.prompt(messages, current, delta).await
    }
}

async fn connect_pipe(mut process: Process, connect: bool) -> io::Result<(Wire, Process)> {
    let (reader, writer) = process.pipes()?;
    let mut wire = Acp::new(BufReader::new(reader), writer);
    wire.initialize_mode(connect).await?;
    Ok((wire, process))
}

#[cfg(windows)]
pub(super) async fn check_windows(path: &Path) -> io::Result<()> {
    let process = super::windows::spawn(path.to_owned(), None, false)
        .await
        .map_err(|e| io::Error::new(e.kind(), format!("Windows AppContainer preparation: {e}")))?;
    let (mut wire, process) =
        tokio::time::timeout(Duration::from_secs(15), connect_pipe(process, false))
            .await
            .map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "Windows ACP initialize deadline")
            })??;
    let result = tokio::time::timeout(
        Duration::from_secs(15),
        wire.check_disconnected(&process.workspace),
    )
    .await;
    drop(wire);
    let result = result
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Windows ACP session/new deadline"))
        .and_then(|v| {
            v.map_err(|e| io::Error::new(e.kind(), format!("Windows ACP signed-out response: {e}")))
        });
    process.close(result.is_err()).await?;
    result
}

pub(super) fn runtime_dir(state: &AppState) -> PathBuf {
    state
        .artifacts
        .app_data_dir
        .join("official-clients/google-personal")
}

pub(in crate::commands) fn offered(state: &AppState, id: &str) -> bool {
    models(&runtime_dir(state)).is_ok_and(|models| models.iter().any(|model| model.id == id))
}

pub(in crate::commands) async fn open(
    state: &AppState,
    model_id: &str,
) -> Result<Client, CommandError> {
    let account = state
        .provider_support
        .google_account
        .clone()
        .try_read_owned()
        .map_err(|_| CommandError::conflict("The Google connection is changing."))?;
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        if !offered(state, model_id) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let (mut wire, process) = connect_pipe(spawn(state, false).await?, false).await?;
        let choices = wire.start(&process.workspace).await?;
        let model = choices
            .offered
            .iter()
            .find(|model| model.id == model_id)
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?
            .clone();
        wire.select_model(&choices, &model).await?;
        Ok::<_, io::Error>(Client {
            wire,
            model,
            _account: account,
            process,
        })
    })
    .await;
    match result {
        Ok(Ok(client)) => Ok(client),
        _ => Err(CommandError::new(
            "provider_unavailable",
            "Connect the official Google Antigravity client and choose an available Gemini model.",
        )),
    }
}

async fn spawn(state: &AppState, login: bool) -> io::Result<Process> {
    #[cfg(all(test, unix))]
    {
        let binary = state
            .artifacts
            .app_data_dir
            .join("fixtures/antigravity-acp");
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
            &state.artifacts.process_lease_dir,
            &runtime_dir(state),
            login,
        )
        .await
    }
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(super::control::invalid)?;
        let installed = super::client_location(super::OfficialClient::Agy, &local, Some(&local));
        super::windows::spawn(installed, Some(runtime_dir(state)), login).await
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (state, login);
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}

pub(super) fn models(root: &Path) -> io::Result<Vec<GeminiModel>> {
    let path = root.join("connected-models.json");
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > 64 * 1024 {
        return Err(super::control::invalid());
    }
    Ok(serde_json::from_reader(file)?)
}

async fn account_models(state: &AppState, connecting: bool) -> io::Result<Vec<GeminiModel>> {
    let (mut wire, process) = connect_pipe(spawn(state, false).await?, connecting).await?;
    let result = wire.start(&process.workspace).await;
    drop(wire);
    process.close(false).await?;
    Ok(result?.offered)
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
        && single("response_type", "code")
        && single("code_challenge_method", "S256")
        && single("redirect_uri", "https://antigravity.google/oauth-callback")
}

async fn terminal_login(
    state: &AppState,
    lease: &crate::providers::support::ProviderSupportLease,
    events: &tauri::ipc::Channel<crate::providers::connection::ProviderConnectionEvent>,
) -> io::Result<()> {
    use crate::providers::{
        connection::ProviderConnectionEvent,
        support::{ManualEntry, PasteRule},
    };
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    let mut process = spawn(state, true).await?;
    let (reader, mut writer) = process.pipes()?;
    let mut output = BufReader::new(reader).take(16 * 1024);
    let url = loop {
        let mut line = String::new();
        if output.read_line(&mut line).await? == 0 {
            return Err(super::control::invalid());
        }
        if let Some(url) = line.split_ascii_whitespace().find(|token| login_url(token)) {
            break url.to_owned();
        }
    };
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
    let opened = crate::web::external_browser::open(&url).is_ok();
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
    tokio::io::copy(&mut output, &mut tokio::io::sink()).await?;
    drop(output);
    process.close(false).await
}

/// The user explicitly links the account owned by the official client. Store
/// its offered text models only after personal OAuth and session/new succeed.
pub(crate) async fn connect(
    state: &AppState,
    events: Option<&tauri::ipc::Channel<crate::providers::connection::ProviderConnectionEvent>>,
) -> Result<crate::providers::catalog::ModelCatalogView, CommandError> {
    let _account = state
        .provider_support
        .google_account
        .try_write()
        .map_err(|_| {
            CommandError::conflict("Stop the active Google turn before changing accounts.")
        })?;
    let lease = state.provider_support.acquire_oauth().await?;
    let result = tokio::select! {
        _ = lease.cancelled() => return Err(CommandError::new("cancelled", "Google connection was cancelled.")),
        result = tokio::time::timeout(Duration::from_secs(600),async {
            let offered = match account_models(state, true).await {
                Ok(models) => models,
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                    let channel = events.ok_or(error)?;
                    terminal_login(state, &lease, channel).await?;
                    account_models(state, false).await?
                }
                Err(error) => return Err(error),
            };
            let root = runtime_dir(state);
            std::fs::create_dir_all(&root)?;
            let mut file = tempfile::NamedTempFile::new_in(&root)?;
            serde_json::to_writer(&mut file,&offered)?;
            file.as_file().sync_all()?;
            file.persist(root.join("connected-models.json")).map_err(|error|error.error)?;
            Ok::<_,io::Error>(())
        }) => result,
    };
    if !matches!(result, Ok(Ok(()))) {
        return Err(CommandError::new(
            "provider_unavailable",
            "Sign in using the official Google Antigravity client, then reconnect.",
        ));
    }
    state.model_catalog_view()
}

pub(crate) fn forget(
    state: &AppState,
) -> Result<crate::providers::catalog::ModelCatalogView, CommandError> {
    let _account = state
        .provider_support
        .google_account
        .try_write()
        .map_err(|_| CommandError::conflict("Stop the active Google turn before disconnecting."))?;
    match std::fs::remove_file(runtime_dir(state).join("connected-models.json")) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(crate::commands::map_internal(e)),
    }
    state.model_catalog_view()
}

pub(crate) fn append_models(
    state: &AppState,
    view: &mut crate::providers::catalog::ModelCatalogView,
) {
    use crate::providers::catalog::{ConfiguredModelView, CredentialSource};
    if let Ok(models) = models(&runtime_dir(state)) {
        for model in models {
            view.models.push(ConfiguredModelView {
                id: format!("{PROVIDER}/{}", model.id),
                name: model.name,
                provider: PROVIDER.to_owned(),
                model: model.id,
                input: vec!["text".into()],
                reasoning: false,
                context_window: 0,
                max_tokens: 0,
                thinking_levels: vec!["off".into()],
                thinking_level_map: Default::default(),
                run_controls: vec![],
                credential_source: CredentialSource::Saved,
            });
        }
    }
}

#[cfg(all(test, target_os = "macos", target_arch = "aarch64"))]
mod personal_acceptance {
    use super::*;

    /// Must be intentionally invoked by the single authorized account operator.
    /// Both operations stop before session/prompt. Output contains no identity.
    #[tokio::test]
    #[ignore = "requires explicit permission to verify the official personal client"]
    async fn personal_mac_account_lists_models_without_inference() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let view = connect(&state, None).await.unwrap();
        let model = view
            .models
            .iter()
            .find(|m| m.provider == PROVIDER)
            .expect("vendor offered no Gemini model");
        let client = open(&state, &model.model)
            .await
            .expect("fresh account session");
        client.close(false).await.unwrap();
        forget(&state).unwrap();
        assert!(!offered(&state, &model.model));
    }
}
