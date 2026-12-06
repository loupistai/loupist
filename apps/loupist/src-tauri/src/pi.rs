pub(crate) mod execution;
pub(crate) mod provider_failure;
pub(crate) mod response;
pub(crate) mod shell_path;
pub(crate) mod support;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
use std::fs::File;
#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::{
    collections::BTreeMap,
    fs::OpenOptions,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

#[cfg(windows)]
use crate::fs::windows::add_open_reparse_point_flag;
#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
use crate::fs::windows::{
    file_information, file_is_regular_disk, filesystem_identity, list_directory_handle,
    open_child_no_reparse, open_directory_no_reparse_with_access,
};
#[cfg(windows)]
use crate::process_lease::ChildProcessJob;
#[cfg(unix)]
use crate::process_lease::{
    process_group_has_exited, signal_process_group, wait_for_process_group_exit, OwnedProcessGroup,
    ProcessKind,
};
use crate::{
    agent_harness,
    fs::artifact_trust::{
        ensure_private_directory, read_private_regular_file_bounded, verify_executable,
        VerifiedExecutable,
    },
    process_lease::ProcessLeaseError,
    providers::{catalog::PI_THINKING_LEVELS, manifest::is_credential_environment},
};
use thiserror::Error;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, BufWriter},
    process::{Child, ChildStdin, Command},
    sync::{broadcast, Mutex},
    task::JoinHandle,
    time::timeout,
};

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
use std::sync::OnceLock;

pub const PI_VERSION: &str = "1.5.2";
pub(crate) const PI_HTTP_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const LOUPIST_SYSTEM_PROMPT: &str = include_str!("../../agent/SYSTEM.md");
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub const PI_DARWIN_ARM64_ARCHIVE_SHA256: &str =
    "56b5e194d485ced555667b8ba3276157a8272e9ecde9e001e428af80985bdd9b";
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
pub const PI_WINDOWS_X64_ARCHIVE_SHA256: &str =
    "e6adb8cb8c84eca14391ad24b363de9d2be98a89ca3ba3fdee1fa4de32b7f2e8";
const MAX_RPC_FRAME_BYTES: usize = 8 * 1024 * 1024;
const PI_EVENT_BUFFER_CAPACITY: usize = 1_024;
const MAX_HOST_CONTEXT_BYTES: usize = 64 * 1024;
const MAX_CONTINUATION_PROMPT_BYTES: usize = 512 * 1024;
const MAX_HOST_BOOTSTRAP_BYTES: usize = 1024 * 1024;
const RPC_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const PI_PROJECT_SETTINGS_MAX_BYTES: u64 = 4 * 1024;
/// Versioned identity of the app-owned Pi cache environment. Bump this when a
/// change makes an existing derived Pi JSONL unsafe to resume (for example,
/// its CWD, transport, or extension/session contract changes).
pub(crate) const PI_SESSION_CACHE_POLICY_VERSION: &str = "scoped-settings-native-tools/v2";

#[derive(Debug, Error)]
pub enum PiError {
    #[error("Pi runtime directory is missing: {0}")]
    MissingRuntime(PathBuf),
    #[error("Pi runtime metadata does not match the pinned release")]
    UntrustedRuntime,
    #[error("Loupist Pi extension is missing: {0}")]
    MissingExtension(PathBuf),
    #[error("unsupported provider credential environment name")]
    UnsupportedCredential,
    #[error("invalid Pi launch value")]
    InvalidLaunchValue,
    #[error("Pi I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("Pi RPC frame exceeded {MAX_RPC_FRAME_BYTES} bytes")]
    FrameTooLarge,
    #[error("Pi RPC returned malformed JSON")]
    MalformedFrame,
    #[error("Pi RPC write timed out")]
    WriteTimeout,
    #[error("Pi process did not stop")]
    StopTimeout,
    #[error("Pi process ownership failed: {0}")]
    Lease(#[from] ProcessLeaseError),
}

#[derive(Clone)]
pub struct PiLaunchConfig {
    pub executable: PathBuf,
    pub runtime_dir: PathBuf,
    pub extension: PathBuf,
    pub system_prompt: PathBuf,
    pub agent_data_dir: PathBuf,
    pub working_dir: PathBuf,
    pub private_run_dir: PathBuf,
    pub lease_dir: PathBuf,
    pub broker_socket: PathBuf,
    pub broker_token: String,
    pub provider: String,
    pub model: String,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
    pub pi_settings: crate::scoped_config::PiConfig,
    pub provider_credential: Option<(String, String)>,
    pub host_context: Option<String>,
    pub skill_files: Vec<PathBuf>,
    pub session: Option<PiSessionConfig>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PiSessionConfig {
    pub id: String,
    pub directory: PathBuf,
}

#[derive(Clone, Debug)]
pub struct PiImageContent {
    pub data: String,
    pub mime_type: String,
}

impl PiLaunchConfig {
    pub fn with_session(mut self, session: PiSessionConfig) -> Result<Self, PiError> {
        validate_session_config(&session)?;
        self.session = Some(session);
        Ok(self)
    }

    pub fn with_host_context(mut self, host_context: String) -> Result<Self, PiError> {
        validate_host_context(&host_context)?;
        self.host_context = Some(host_context);
        Ok(self)
    }

    pub(crate) fn with_continuation_prompt(mut self, prompt: String) -> Result<Self, PiError> {
        let mut context: Value = serde_json::from_str(
            self.host_context
                .as_deref()
                .ok_or(PiError::InvalidLaunchValue)?,
        )
        .map_err(|_| PiError::InvalidLaunchValue)?;
        context
            .as_object_mut()
            .ok_or(PiError::InvalidLaunchValue)?
            .insert("continuation_prompt".into(), Value::String(prompt));
        let context = context.to_string();
        validate_host_context(&context)?;
        self.host_context = Some(context);
        Ok(self)
    }

    pub fn with_skills(mut self, skill_files: Vec<PathBuf>) -> Result<Self, PiError> {
        let agent_root = self
            .system_prompt
            .parent()
            .ok_or(PiError::InvalidLaunchValue)?;
        for (index, path) in skill_files.iter().enumerate() {
            agent_harness::validate_skill_path(agent_root, path)
                .map_err(|_| PiError::InvalidLaunchValue)?;
            if skill_files[..index].iter().any(|seen| seen == path) {
                return Err(PiError::InvalidLaunchValue);
            }
        }
        self.skill_files = skill_files;
        Ok(self)
    }

    pub(crate) fn runtime_working_dir(&self) -> PathBuf {
        // Pi resumes CWD from the JSONL header. Keep it stable for this Chat;
        // its exclusive execution lease protects the per-turn settings swap.
        self.working_dir.clone()
    }

    fn validate(&self) -> Result<(), PiError> {
        validate_pi_settings(&self.pi_settings)?;
        if agent_harness::validate_extension_bundle(&self.extension).is_err() {
            return Err(PiError::MissingExtension(self.extension.clone()));
        }
        let system_bytes = include_bytes!("../../agent/SYSTEM.md").as_slice();
        #[cfg(feature = "eval-harness")]
        let registered = crate::eval_harness::artifacts::registered_bytes(&self.system_prompt);
        #[cfg(feature = "eval-harness")]
        let system_bytes = registered.as_deref().unwrap_or(system_bytes);
        if !is_exact_regular_file(&self.system_prompt, system_bytes) {
            return Err(PiError::MissingExtension(self.system_prompt.clone()));
        }
        let agent_root = self
            .system_prompt
            .parent()
            .ok_or(PiError::InvalidLaunchValue)?;
        for (index, path) in self.skill_files.iter().enumerate() {
            agent_harness::validate_skill_path(agent_root, path)
                .map_err(|_| PiError::InvalidLaunchValue)?;
            if self.skill_files[..index].iter().any(|seen| seen == path) {
                return Err(PiError::InvalidLaunchValue);
            }
        }
        for value in [&self.provider, &self.model, &self.broker_token] {
            if value.is_empty() || value.len() > 512 || value.contains('\0') {
                return Err(PiError::InvalidLaunchValue);
            }
        }
        if !PI_THINKING_LEVELS.contains(&self.thinking_level.as_str()) {
            return Err(PiError::InvalidLaunchValue);
        }
        let run_options =
            serde_json::to_string(&self.run_options).map_err(|_| PiError::InvalidLaunchValue)?;
        if run_options.len() > 4 * 1024 || run_options.contains('\0') {
            return Err(PiError::InvalidLaunchValue);
        }
        let host_context = self
            .host_context
            .as_deref()
            .ok_or(PiError::InvalidLaunchValue)?;
        validate_host_context(host_context)?;
        if let Some((name, secret)) = &self.provider_credential {
            if !is_credential_environment(name) || secret.is_empty() || secret.contains('\0') {
                return Err(PiError::UnsupportedCredential);
            }
        }
        if let Some(session) = &self.session {
            validate_session_config(session)?;
        }
        Ok(())
    }

    pub fn rpc_arguments(&self) -> Vec<String> {
        let system_prompt = if crate::extension_availability::user_skills() {
            LOUPIST_SYSTEM_PROMPT.replace(
                "User-owned instructions can be written only before this reply reads third-party text; Skills are read-only. This version has no way for the user to add a Skill or a connection of their own: asked for one, say so, and offer to keep the method or principle in the Lens instead.",
                "User-owned instructions and Skills can be written only before this reply reads third-party text; bundled Skills are read-only.",
            )
        } else {
            LOUPIST_SYSTEM_PROMPT.to_owned()
        };
        #[cfg(feature = "eval-harness")]
        let system_prompt = crate::eval_harness::artifacts::registered_bytes(&self.system_prompt)
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or(system_prompt);
        let system_prompt = system_prompt
            .replace("<!-- safety:locked -->", "")
            .replace("<!-- /safety:locked -->", "");
        let mut arguments = vec!["--mode".into(), "rpc".into()];
        if let Some(session) = &self.session {
            arguments.extend([
                "--session-dir".into(),
                session.directory.to_string_lossy().into_owned(),
                "--session-id".into(),
                session.id.clone(),
            ]);
        } else {
            arguments.push("--no-session".into());
        }
        arguments.extend([
            // Built-in tools, including Bash, stay off. Analysis is the broker tool run_python.
            "--no-builtin-tools".into(),
            "--no-extensions".into(),
            "--extension".into(),
            self.extension.to_string_lossy().into_owned(),
            "--system-prompt".into(),
            system_prompt,
            // A trusted run-private project must not discover an append prompt.
            "--append-system-prompt".into(),
            String::new(),
            "--no-skills".into(),
        ]);
        for skill_file in &self.skill_files {
            arguments.push("--skill".into());
            arguments.push(skill_file.to_string_lossy().into_owned());
        }
        arguments.extend([
            "--no-prompt-templates".into(),
            "--no-themes".into(),
            "--no-context-files".into(),
            // `PiProcess::spawn` writes this execution snapshot into the Chat
            // private CWD, separate from both the workspace and shared auth.
            "--approve".into(),
            "--offline".into(),
            "--provider".into(),
            self.provider.clone(),
            "--model".into(),
            self.model.clone(),
            "--thinking".into(),
            self.thinking_level.clone(),
        ]);
        arguments
    }

    fn environment(
        &self,
        host_context_file: &Path,
        login_path: Option<&[PathBuf]>,
    ) -> BTreeMap<String, String> {
        // Supply OS essentials for native file tools, never inherit arbitrary
        // shell startup variables or credentials. `rg` uses the login PATH
        // below; provider and broker values are not handed to that child.
        let mut env = local_tool_environment();
        // Native Pi find runs in offline mode. Resolve its pinned helper from
        // the app resources before the user's login-shell and inherited PATH.
        if let Some(path) = shell_path::file_search_path(
            &self.runtime_dir.join("workspace-tools"),
            login_path,
            env.get("PATH").map(String::as_str),
        ) {
            env.insert("PATH".into(), path);
        }
        env.extend([
            (
                "PI_CODING_AGENT_DIR".into(),
                self.agent_data_dir.to_string_lossy().into_owned(),
            ),
            (
                "PI_PACKAGE_DIR".into(),
                self.runtime_dir.to_string_lossy().into_owned(),
            ),
            ("PI_OFFLINE".into(), "1".into()),
            ("PI_TELEMETRY".into(), "0".into()),
            (
                "LOUPIST_BROKER_SOCKET".into(),
                self.broker_socket.to_string_lossy().into_owned(),
            ),
            (
                "LOUPIST_HOST_CONTEXT_FILE".into(),
                host_context_file.to_string_lossy().into_owned(),
            ),
        ]);
        if let Some((name, value)) = &self.provider_credential {
            env.insert(name.clone(), value.clone());
        }
        env.insert(
            "LOUPIST_MODEL_RUN_OPTIONS".into(),
            serde_json::to_string(&self.run_options).expect("model run options serialize"),
        );
        let temporary_directory = self.working_dir.join("temp").to_string_lossy().into_owned();
        for name in ["TMPDIR", "TMP", "TEMP"] {
            env.insert(name.into(), temporary_directory.clone());
        }
        #[cfg(feature = "e2e")]
        env.insert("LOUPIST_E2E_CHAT_DIAGNOSTICS".into(), "1".into());
        #[cfg(feature = "eval-harness")]
        env.insert("LOUPIST_EVAL_NATIVE_READ_ERRORS".into(), "1".into());
        env
    }
}

fn local_tool_environment() -> BTreeMap<String, String> {
    [
        "PATH",
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "TMPDIR",
        "TMP",
        "TEMP",
        "LANG",
        "LANGUAGE",
        "LC_ALL",
        "LC_CTYPE",
        "LC_MESSAGES",
        "TZ",
        "SYSTEMROOT",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "ComSpec",
        "PATHEXT",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "LOCALAPPDATA",
        "APPDATA",
    ]
    .into_iter()
    .filter_map(|name| {
        std::env::var(name)
            .ok()
            .map(|value| (name.to_owned(), value))
    })
    .collect()
}

// E2E diagnostics deliberately reconstruct fixed fields rather than logging
// provider errors, headers, prompts, or complete RPC payloads.
#[cfg(any(debug_assertions, test, feature = "e2e", feature = "eval-harness"))]
pub(crate) fn e2e_rpc_diagnostic(payload: &Value) -> Option<Value> {
    match payload.get("type").and_then(Value::as_str)? {
        "loupist_diagnostic" => match payload.get("phase").and_then(Value::as_str)? {
            phase @ ("before_agent_start"
            | "before_provider_headers"
            | "before_provider_request") => Some(json!({ "phase": phase })),
            "provider_response" => {
                let status = payload.get("status").and_then(Value::as_u64)?;
                (100..=599)
                    .contains(&status)
                    .then(|| json!({ "phase": "provider_response", "status": status }))
            }
            _ => None,
        },
        "extension_error" => Some(json!({ "phase": "extension", "category": "failed" })),
        "response" if payload.get("success").and_then(Value::as_bool) == Some(false) => {
            let command = payload
                .get("command")
                .and_then(Value::as_str)
                .filter(|command| {
                    matches!(
                        *command,
                        "get_state" | "get_entries" | "get_available_thinking_levels" | "prompt"
                    )
                })
                .unwrap_or("other");
            Some(json!({ "phase": "rpc_rejected", "category": command }))
        }
        "message_end"
            if payload.pointer("/message/role").and_then(Value::as_str) == Some("assistant") =>
        {
            match payload
                .pointer("/message/stopReason")
                .and_then(Value::as_str)
            {
                Some("error") => {
                    let message = payload
                        .pointer("/message/errorMessage")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let category = e2e_provider_failure_category(message);
                    let detail = e2e_provider_failure_detail(message);
                    Some(
                        json!({ "phase": "assistant_end", "category": category, "detail": detail }),
                    )
                }
                Some("aborted") => Some(json!({ "phase": "assistant_end", "category": "aborted" })),
                _ => None,
            }
        }
        _ => None,
    }
}

// Match SDK-owned error shapes without retaining their variable provider,
// path, response-body, or credential details. These describe a local setup
// stage and do not imply that a remote provider rejected authentication.
#[cfg(any(debug_assertions, test, feature = "e2e", feature = "eval-harness"))]
fn e2e_provider_failure_detail(message: &str) -> &'static str {
    let message: String = message.chars().take(8192).collect();
    let message = message.to_ascii_lowercase();
    let shapes: &[(&[&str], &str)] = &[
        (
            &["credential store read failed", "failed to read auth.json"],
            "credential_store_read",
        ),
        (
            &[
                "credential store modify failed",
                "credential store delete failed",
                "read-only credential storage",
            ],
            "credential_store_write",
        ),
        (
            &["auth storage lock", "failed to acquire auth storage lock"],
            "credential_store_lock",
        ),
        (
            &["oauth refresh failed", "openai codex token refresh error"],
            "oauth_refresh",
        ),
        (
            &["oauth refresh returned a token that expires too soon"],
            "oauth_expiry",
        ),
        (&["oauth auth derivation failed"], "oauth_derivation"),
        (
            &["api key auth failed", "api key auth check failed"],
            "api_key_resolution",
        ),
        (
            &[
                "provider is not configured",
                "no authentication method configured",
            ],
            "provider_not_configured",
        ),
        (&["unknown provider:"], "provider_missing"),
        (
            &["no api provider registered", "has no api implementation"],
            "api_implementation_missing",
        ),
        (
            &["failed to extract accountid from token"],
            "token_account_parse",
        ),
        (
            &[
                "requires json-schema constrained sampling",
                "cannot use grammar constrained sampling",
                "grammar constrained sampling requires",
            ],
            "tool_schema",
        ),
        (
            &[
                "cannot find module",
                "cannot find package",
                "module not found",
                "failed to resolve module",
                "dynamic require of",
                "cannot resolve module",
            ],
            "module_load",
        ),
        (
            &[
                "cannot read properties of",
                "cannot read property",
                "is not an object (evaluating",
            ],
            "javascript_property_access",
        ),
        (
            &["is not a function", "is not callable"],
            "javascript_function",
        ),
        (&["is not iterable"], "javascript_iterable"),
        (
            &[
                "invalid character in header",
                "invalid header name",
                "invalid header value",
                "is not a valid http header",
            ],
            "request_headers",
        ),
        (
            &[
                "circular structure",
                "bigint value can't be serialized",
                "do not know how to serialize a bigint",
            ],
            "request_serialization",
        ),
        (&["invalid timeoutms"], "request_timeout_option"),
        (&["invalid url"], "request_url"),
    ];
    shapes
        .iter()
        .find(|(patterns, _)| patterns.iter().any(|pattern| message.contains(pattern)))
        .map_or("unclassified", |(_, detail)| detail)
}

// Provider text is used only for a best-effort local classification. The
// returned static value is the complete diagnostic; none of the input leaves
// this function. Keep inspection bounded even if a provider returns a body.
#[cfg(any(debug_assertions, test, feature = "e2e", feature = "eval-harness"))]
fn e2e_provider_failure_category(message: &str) -> &'static str {
    use provider_failure::ProviderFailure;
    match ProviderFailure::classify(message) {
        ProviderFailure::PlanLimit
        | ProviderFailure::OutOfCredit
        | ProviderFailure::RateLimited => "rate_limit",
        ProviderFailure::PlanNotEligible | ProviderFailure::NeedsReconnect => "auth_rejected",
        ProviderFailure::ModelGone => "model_unsupported",
        ProviderFailure::Network | ProviderFailure::Timeout => "transport",
        ProviderFailure::Unavailable => "provider_unavailable",
        ProviderFailure::ContextTooLong => "context_too_long",
        ProviderFailure::Other => "unknown",
    }
}

#[cfg(any(debug_assertions, test, feature = "e2e", feature = "eval-harness"))]
pub(crate) fn e2e_failure_category(message: &str) -> &'static str {
    match message {
        "Pi did not confirm its model" | "Pi did not confirm the requested model" => {
            "model_mismatch"
        }
        "Pi did not confirm thinking level" | "Pi did not confirm the requested thinking level" => {
            "thinking_mismatch"
        }
        "thinking level is not supported by Pi for the selected model" => "thinking_unsupported",
        "Pi returned invalid thinking levels" => "thinking_catalog_invalid",
        "Pi session identity drifted" => "session_identity_mismatch",
        "Pi session file is invalid"
        | "Pi session file is unavailable"
        | "Pi session file escaped its app-owned directory"
        | "Pi session path is untrusted"
        | "Pi session directory is unavailable" => "session_path_invalid",
        "Pi session is not idle or compactable" => "session_state_invalid",
        "Pi returned invalid session entries"
        | "Pi returned an invalid session cursor"
        | "cold Pi session loaded unexpected prior context" => "session_entries_invalid",
        "Pi stopped during session initialization" => "process_stopped_before_prompt",
        "Pi session initialization timed out" => "startup_timeout",
        "Pi event stream closed during session initialization" => "startup_stream_closed",
        _ if message.starts_with(provider_failure::OTHER) => "provider_turn_failed",
        "Pi rejected the prompt" => "prompt_rejected",
        "Pi extension failed" => "extension_failed",
        "Pi emitted malformed JSON" => "malformed_json",
        "Pi event stream fell behind and was stopped safely" => "event_stream_lagged",
        "Pi event stream was interrupted" => "event_stream_closed",
        "Pi message_start omitted its message" => "message_start_missing",
        "Pi started an assistant message before ending the previous message" => {
            "message_start_overlap"
        }
        "Pi streamed assistant text outside a message" => "text_outside_message",
        "Pi message_end omitted its message" => "message_end_missing",
        "Pi ended an assistant message that was not started" => "message_end_unstarted",
        "Pi streamed assistant text did not match message_end" => "text_mismatch",
        "Pi assistant message omitted its stop reason" => "stop_reason_missing",
        "Pi assistant message used an unknown stop reason" => "stop_reason_unknown",
        "Pi assistant message content is malformed" => "message_content_malformed",
        "Pi assistant text block is malformed" => "text_block_malformed",
        "Pi assistant thinking block is malformed" => "thinking_block_malformed",
        "Pi assistant tool call is malformed" => "tool_call_malformed",
        "Pi assistant message contains an unknown content block" => "content_block_unknown",
        "Pi settled with an unfinished assistant message" => "message_unfinished",
        "Pi settled with an incomplete tool request" => "tool_request_incomplete",
        "Pi settled without authoritative assistant text" => "authoritative_text_missing",
        "Pi assistant response reached its length limit" => "length_limit",
        "Pi settled without an assistant message" => "missing_assistant_message",
        _ if message.starts_with("Pi rejected the ") && message.ends_with(" control") => {
            "startup_rpc_rejected"
        }
        _ => "other",
    }
}

#[cfg(any(debug_assertions, feature = "e2e"))]
pub(crate) fn trace_e2e_failure(phase: &'static str, message: &str) {
    let category = e2e_failure_category(message);
    eprintln!("Loupist E2E Chat diagnostic: phase={phase} category={category}");
}

// Transport, provider retries, and timeout are host policy, never inherited
// from Pi's shared authentication-directory settings.
pub(crate) fn pi_settings_value(settings: &crate::scoped_config::PiConfig) -> Value {
    json!({
        "transport": "auto",
        "httpIdleTimeoutMs": PI_HTTP_IDLE_TIMEOUT.as_millis() as u64,
        "compaction": {
            "enabled": true,
            "reserveTokens": settings.compaction.reserve_tokens,
            "keepRecentTokens": settings.compaction.keep_recent_tokens,
            // Explicitly clear any app-private historical per-model overrides.
            "modelOverrides": null,
        },
        "retry": {
            "enabled": settings.retry.enabled,
            "maxRetries": settings.retry.max_retries,
            "baseDelayMs": settings.retry.base_delay_ms,
            "maxAgentDelayMs": settings.retry.max_agent_delay_ms,
            "provider": {
                "maxRetries": 0,
                "timeoutMs": PI_HTTP_IDLE_TIMEOUT.as_millis() as u64,
                "maxRetryDelayMs": 60_000,
            },
        },
    })
}

fn validate_pi_settings(settings: &crate::scoped_config::PiConfig) -> Result<(), PiError> {
    if settings.compaction.reserve_tokens > 9_007_199_254_740_991
        || settings.compaction.keep_recent_tokens > 9_007_199_254_740_991
        || settings.retry.max_retries > 10
        || settings.retry.base_delay_ms > 300_000
        || settings.retry.max_agent_delay_ms > 300_000
    {
        return Err(PiError::InvalidLaunchValue);
    }
    Ok(())
}

/// Materialize a frozen execution snapshot. Shared authentication and the
/// selected workspace are never destinations for project-specific settings.
fn ensure_pi_project_settings(config: &PiLaunchConfig) -> Result<(), PiError> {
    validate_pi_settings(&config.pi_settings)?;
    let runtime = config.runtime_working_dir();
    ensure_private_directory(&runtime).map_err(|_| PiError::InvalidLaunchValue)?;
    let directory = runtime.join(".pi");
    ensure_private_directory(&directory).map_err(|_| PiError::InvalidLaunchValue)?;
    let path = directory.join("settings.json");
    let mut expected = serde_json::to_vec(&pi_settings_value(&config.pi_settings))
        .map_err(|_| PiError::InvalidLaunchValue)?;
    expected.push(b'\n');
    match std::fs::symlink_metadata(&path) {
        Ok(_) => {
            let existing = read_private_regular_file_bounded(&path, PI_PROJECT_SETTINGS_MAX_BYTES)
                .map_err(|_| PiError::InvalidLaunchValue)?;
            if existing == expected {
                return Ok(());
            }
            // This is disposable app-owned state, never a user config file.
            // Replace an earlier execution snapshot atomically before launch.
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(PiError::Io(error)),
    }
    let temporary = directory.join(format!(".settings-{}.tmp", uuid::Uuid::new_v4()));
    let write = || -> Result<(), PiError> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW);
        #[cfg(windows)]
        add_open_reparse_point_flag(&mut options);
        let mut file = options.open(&temporary)?;
        std::io::Write::write_all(&mut file, &expected)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, &path)?;
        Ok(())
    };
    let result = write();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result?;
    let verified = read_private_regular_file_bounded(&path, PI_PROJECT_SETTINGS_MAX_BYTES)
        .map_err(|_| PiError::InvalidLaunchValue)?;
    (verified == expected)
        .then_some(())
        .ok_or(PiError::InvalidLaunchValue)
}

fn validate_session_config(session: &PiSessionConfig) -> Result<(), PiError> {
    if uuid::Uuid::parse_str(&session.id)
        .ok()
        .map(|id| id.to_string())
        .as_deref()
        != Some(session.id.as_str())
        || !session.directory.is_absolute()
    {
        return Err(PiError::InvalidLaunchValue);
    }
    Ok(())
}

/// The startup model of every provider support launch (sign-in, key change,
/// model list, isolated inference and native search). Pi's RPC mode needs a
/// model to start, but the bundled provider extension intercepts each support
/// command before any model request, so this model is never called. It is the
/// manifest's `support_bootstrap` (`provider-manifest.json`), checked against
/// the pinned Pi catalog by `agent/provider-manifest.test.mjs`. Its provider's
/// API-key variable gets [`SUPPORT_BOOTSTRAP_KEY`], so Pi initializes without
/// borrowing a user's credential.
static SUPPORT_BOOTSTRAP: std::sync::LazyLock<crate::providers::manifest::SupportBootstrap> =
    std::sync::LazyLock::new(crate::providers::manifest::support_bootstrap);

/// A non-secret placeholder for the bootstrap provider's API-key variable.
const SUPPORT_BOOTSTRAP_KEY: &str = "loupist-provider-bootstrap";

#[derive(Clone)]
pub struct PiSupportLaunchConfig {
    pub executable: PathBuf,
    pub runtime_dir: PathBuf,
    pub extension: PathBuf,
    pub agent_data_dir: PathBuf,
    pub private_working_dir: PathBuf,
    pub lease_dir: PathBuf,
    pub result_file: PathBuf,
    pub request_file: Option<PathBuf>,
    pub provider_credential: Option<(String, String)>,
    pub mutation_api_key: Option<String>,
}

impl PiSupportLaunchConfig {
    fn validate(&self) -> Result<(), PiError> {
        if agent_harness::validate_provider_extension_bundle(&self.extension).is_err() {
            return Err(PiError::MissingExtension(self.extension.clone()));
        }
        if self.result_file.as_os_str().is_empty()
            || self
                .request_file
                .as_ref()
                .is_some_and(|path| path.as_os_str().is_empty())
        {
            return Err(PiError::InvalidLaunchValue);
        }
        if let Some((name, secret)) = &self.provider_credential {
            if !is_credential_environment(name) || secret.is_empty() || secret.contains('\0') {
                return Err(PiError::UnsupportedCredential);
            }
        }
        if self.mutation_api_key.as_ref().is_some_and(|secret| {
            secret.is_empty() || secret.len() > 8 * 1024 || secret.contains('\0')
        }) {
            return Err(PiError::UnsupportedCredential);
        }
        Ok(())
    }

    fn rpc_arguments(&self) -> Vec<String> {
        vec![
            "--mode".into(),
            "rpc".into(),
            "--no-session".into(),
            // Built-in tools, including Bash, stay off.
            "--no-builtin-tools".into(),
            "--no-extensions".into(),
            "--extension".into(),
            self.extension.to_string_lossy().into_owned(),
            "--no-skills".into(),
            "--no-prompt-templates".into(),
            "--no-themes".into(),
            "--no-context-files".into(),
            // Personalized catalogs can still rotate saved OAuth tokens.
            // Support refreshes public catalogs explicitly during discovery.
            "--offline".into(),
            "--provider".into(),
            SUPPORT_BOOTSTRAP.provider.into(),
            "--model".into(),
            SUPPORT_BOOTSTRAP.model.into(),
        ]
    }

    fn environment(&self) -> Result<BTreeMap<String, String>, PiError> {
        let mut environment = BTreeMap::from([
            (
                "PI_CODING_AGENT_DIR".into(),
                self.agent_data_dir.to_string_lossy().into_owned(),
            ),
            (
                "PI_PACKAGE_DIR".into(),
                self.runtime_dir.to_string_lossy().into_owned(),
            ),
            ("PI_TELEMETRY".into(), "0".into()),
            (
                SUPPORT_BOOTSTRAP.environment.into(),
                SUPPORT_BOOTSTRAP_KEY.into(),
            ),
            (
                "LOUPIST_PROVIDER_RESULT_FILE".into(),
                self.result_file.to_string_lossy().into_owned(),
            ),
        ]);
        if let Some(request_file) = &self.request_file {
            environment.insert(
                "LOUPIST_PROVIDER_REQUEST_FILE".into(),
                request_file.to_string_lossy().into_owned(),
            );
        }
        if let Some((name, value)) = &self.provider_credential {
            environment.insert(name.clone(), value.clone());
        }
        // Windows' socket and TLS initialization require SystemRoot, including
        // in the offline bootstrap. Bring only the OS-provided value into the
        // cleared support environment, without the user's PATH or variables.
        #[cfg(windows)]
        environment.insert("SystemRoot".into(), crate::util::windows_system_root()?);
        Ok(environment)
    }
}

#[must_use]
struct VerifiedPiRuntime {
    _executable: VerifiedExecutable,
    #[cfg(all(not(debug_assertions), not(feature = "windows-distribution")))]
    _tree_guard: VerifiedRuntimeTreeGuard,
}

async fn verify_runtime_on_blocking_pool<T: Send + 'static>(
    verify: impl FnOnce() -> Result<T, PiError> + Send + 'static,
) -> Result<T, PiError> {
    tokio::task::spawn_blocking(verify)
        .await
        .map_err(|_| PiError::UntrustedRuntime)?
}

fn verify_pi_runtime(executable: &Path, runtime_dir: &Path) -> Result<VerifiedPiRuntime, PiError> {
    let verified_executable =
        verify_executable(executable).map_err(|_| PiError::UntrustedRuntime)?;
    if !runtime_dir.is_dir() {
        return Err(PiError::MissingRuntime(runtime_dir.to_path_buf()));
    }
    let version = std::fs::read_to_string(runtime_dir.join(".pi-version"))
        .map_err(|_| PiError::UntrustedRuntime)?;
    let archive_digest = std::fs::read_to_string(runtime_dir.join(".pi-archive.sha256"))
        .map_err(|_| PiError::UntrustedRuntime)?;
    #[cfg(debug_assertions)]
    let executable_matches_development_metadata = {
        let executable_digest = std::fs::read_to_string(runtime_dir.join(".pi-executable.sha256"))
            .map_err(|_| PiError::UntrustedRuntime)?;
        file_sha256(executable)? == executable_digest.trim()
    };
    #[cfg(not(debug_assertions))]
    let executable_matches_development_metadata = true;
    let package: Value = serde_json::from_slice(
        &std::fs::read(runtime_dir.join("package.json")).map_err(|_| PiError::UntrustedRuntime)?,
    )
    .map_err(|_| PiError::UntrustedRuntime)?;
    let expected_archive_digest = pinned_pi_archive_sha256().ok_or(PiError::UntrustedRuntime)?;
    if version.trim() != PI_VERSION
        || archive_digest.trim() != expected_archive_digest
        || package.get("version").and_then(Value::as_str) != Some(PI_VERSION)
        || !executable_matches_development_metadata
    {
        return Err(PiError::UntrustedRuntime);
    }
    #[cfg(all(not(debug_assertions), not(feature = "windows-distribution")))]
    let _tree_guard = verify_pi_runtime_tree(runtime_dir)?;
    Ok(VerifiedPiRuntime {
        _executable: verified_executable,
        #[cfg(all(not(debug_assertions), not(feature = "windows-distribution")))]
        _tree_guard,
    })
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
#[derive(Default)]
pub(crate) struct PinnedRuntimeTreeCache {
    files: std::sync::Mutex<std::collections::HashMap<PathBuf, CachedRuntimeFile>>,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
struct CachedRuntimeFile {
    len: u64,
    identity: RuntimeFileStamp,
    digest: [u8; 32],
    #[cfg(windows)]
    handle: Arc<File>,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
#[derive(Clone, Copy, PartialEq, Eq)]
struct RuntimeFileStamp {
    dev: u64,
    ino: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    ctime_sec: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
fn runtime_file_stamp(
    metadata: &std::fs::Metadata,
    _file: Option<&File>,
) -> Option<RuntimeFileStamp> {
    let modified = metadata.modified().ok();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(RuntimeFileStamp {
            dev: metadata.dev(),
            ino: metadata.ino(),
            modified,
            ctime_sec: metadata.ctime(),
            ctime_nsec: metadata.ctime_nsec(),
        })
    }
    #[cfg(windows)]
    {
        let file = _file?;
        let identity = filesystem_identity(file).ok()?;
        Some(RuntimeFileStamp {
            dev: identity.device,
            ino: identity.inode,
            modified,
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct DirectoryLeaseKey {
    dev: u64,
    ino: u64,
}

#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
struct OwnedLocalSecurityDescriptor(usize);

#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
impl Drop for OwnedLocalSecurityDescriptor {
    fn drop(&mut self) {
        if self.0 != 0 {
            // SAFETY: `self.0` came from Win32 `LocalAlloc` via GetSecurityInfo/SDDL.
            unsafe {
                windows_sys::Win32::Foundation::LocalFree(self.0 as *mut std::ffi::c_void);
            }
        }
    }
}

#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
struct WindowsDaclRestore {
    old_sd: OwnedLocalSecurityDescriptor,
    was_protected: bool,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
struct FrozenDirectoryState {
    refcount: usize,
    dir_handle: File,
    #[cfg(unix)]
    original_mode: Option<u32>,
    #[cfg(windows)]
    original_dacl: Option<WindowsDaclRestore>,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
static FROZEN_DIR_LEASES: OnceLock<
    std::sync::Mutex<std::collections::HashMap<DirectoryLeaseKey, FrozenDirectoryState>>,
> = OnceLock::new();

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
fn frozen_dir_leases(
) -> &'static std::sync::Mutex<std::collections::HashMap<DirectoryLeaseKey, FrozenDirectoryState>> {
    FROZEN_DIR_LEASES.get_or_init(Default::default)
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
struct FrozenDirectoryLease {
    key: DirectoryLeaseKey,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
impl Drop for FrozenDirectoryLease {
    fn drop(&mut self) {
        let mut table = frozen_dir_leases()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(state) = table.get_mut(&self.key) else {
            return;
        };
        if state.refcount > 1 {
            state.refcount -= 1;
            return;
        }
        let Some(state) = table.remove(&self.key) else {
            return;
        };
        #[cfg(unix)]
        if let Some(mode) = state.original_mode {
            use std::os::fd::AsRawFd;
            // SAFETY: `state.dir_handle` is a valid directory fd owned here.
            let _ = unsafe { libc::fchmod(state.dir_handle.as_raw_fd(), mode as libc::mode_t) };
        }
        #[cfg(windows)]
        if let Some(ref restore) = state.original_dacl {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Security::{
                Authorization::{SetSecurityInfo, SE_FILE_OBJECT},
                GetSecurityDescriptorDacl, ACL, DACL_SECURITY_INFORMATION,
                PROTECTED_DACL_SECURITY_INFORMATION, UNPROTECTED_DACL_SECURITY_INFORMATION,
            };
            let mut present = 0;
            let mut dacl: *mut ACL = std::ptr::null_mut();
            let mut defaulted = 0;
            // SAFETY: `restore.old_sd.0` points to a valid Win32 security descriptor.
            let ok = unsafe {
                GetSecurityDescriptorDacl(
                    restore.old_sd.0 as *mut std::ffi::c_void,
                    &mut present,
                    &mut dacl,
                    &mut defaulted,
                )
            };
            if ok != 0 {
                let flags = DACL_SECURITY_INFORMATION
                    | if restore.was_protected {
                        PROTECTED_DACL_SECURITY_INFORMATION
                    } else {
                        UNPROTECTED_DACL_SECURITY_INFORMATION
                    };
                // SAFETY: `state.dir_handle` is open with WRITE_DAC and `dacl` is valid while `old_sd` lives.
                let _ = unsafe {
                    SetSecurityInfo(
                        state.dir_handle.as_raw_handle(),
                        SE_FILE_OBJECT,
                        flags,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        if present != 0 { dacl } else { std::ptr::null() },
                        std::ptr::null(),
                    )
                };
            }
        }
        drop(state);
    }
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
#[must_use]
pub struct VerifiedRuntimeTreeGuard {
    _leases: Vec<FrozenDirectoryLease>,
    #[cfg(windows)]
    _handles: Vec<Arc<File>>,
}

#[cfg(all(unix, any(test, not(debug_assertions))))]
fn acquire_freeze_lease(dir: &File) -> Result<FrozenDirectoryLease, PiError> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::MetadataExt;

    let meta = dir.metadata()?;
    if !meta.is_dir() {
        return Err(PiError::UntrustedRuntime);
    }
    let key = DirectoryLeaseKey {
        dev: meta.dev(),
        ino: meta.ino(),
    };
    let mut table = frozen_dir_leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = table.get_mut(&key) {
        existing.refcount += 1;
        return Ok(FrozenDirectoryLease { key });
    }

    let mode = meta.mode();
    let original_mode = if (mode & 0o222) != 0 {
        let frozen = mode & !0o222;
        // SAFETY: `dir` owns a live directory descriptor.
        let rc = unsafe { libc::fchmod(dir.as_raw_fd(), frozen as libc::mode_t) };
        if rc == 0 {
            Some(mode)
        } else {
            let err = io::Error::last_os_error();
            // SAFETY: `geteuid` is thread-safe and takes no arguments.
            let euid = unsafe { libc::geteuid() };
            let read_only_fs = err.raw_os_error() == Some(libc::EROFS);
            let non_writable_other_owner = (err.raw_os_error() == Some(libc::EPERM)
                || err.kind() == io::ErrorKind::PermissionDenied)
                && meta.uid() != euid
                && (mode & 0o022) == 0;
            if read_only_fs || non_writable_other_owner {
                None
            } else {
                return Err(PiError::UntrustedRuntime);
            }
        }
    } else {
        None
    };

    let dir_handle = dir.try_clone()?;
    table.insert(
        key,
        FrozenDirectoryState {
            refcount: 1,
            dir_handle,
            original_mode,
        },
    );
    Ok(FrozenDirectoryLease { key })
}

#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
fn acquire_freeze_lease(dir: &File) -> Result<FrozenDirectoryLease, PiError> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
                SetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            GetSecurityDescriptorControl, GetSecurityDescriptorDacl, ACL,
            DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
            SE_DACL_PROTECTED,
        },
        Storage::FileSystem::{
            ReOpenFile, FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
        },
    };

    let identity = filesystem_identity(dir).map_err(|_| PiError::UntrustedRuntime)?;
    let key = DirectoryLeaseKey {
        dev: identity.device,
        ino: identity.inode,
    };
    let mut table = frozen_dir_leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = table.get_mut(&key) {
        existing.refcount += 1;
        return Ok(FrozenDirectoryLease { key });
    }

    // Check whether the current process can add files/subdirectories here. If not
    // (e.g. a read-only admin install under Program Files), leave the ACL untouched.
    // SAFETY: `dir` owns a live Windows directory handle.
    let probe_raw = unsafe {
        ReOpenFile(
            dir.as_raw_handle(),
            FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    let original_dacl = if probe_raw.is_null() || probe_raw == INVALID_HANDLE_VALUE {
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::PermissionDenied {
            None
        } else {
            return Err(PiError::UntrustedRuntime);
        }
    } else {
        // SAFETY: `probe_raw` succeeded and is closed immediately before changing DACL.
        drop(unsafe { File::from_raw_handle(probe_raw) });

        let mut old_dacl: *mut ACL = std::ptr::null_mut();
        let mut old_sd_raw: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: `dir` is open with READ_CONTROL | WRITE_DAC.
        let status = unsafe {
            GetSecurityInfo(
                dir.as_raw_handle(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut old_dacl,
                std::ptr::null_mut(),
                &mut old_sd_raw,
            )
        };
        if status != 0 || old_sd_raw.is_null() {
            return Err(PiError::UntrustedRuntime);
        }
        let old_sd = OwnedLocalSecurityDescriptor(old_sd_raw as usize);
        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        // SAFETY: `old_sd_raw` is a valid security descriptor owned by `old_sd`.
        if unsafe { GetSecurityDescriptorControl(old_sd_raw, &mut control, &mut revision) } == 0 {
            return Err(PiError::UntrustedRuntime);
        }
        let was_protected = (control & SE_DACL_PROTECTED) != 0;

        let sid =
            crate::broker::current_user_sid_string().map_err(|_| PiError::UntrustedRuntime)?;
        let sddl: Vec<u16> = format!("D:P(A;;GA;;;SY)(A;;GRGXWD;;;{sid})")
            .encode_utf16()
            .chain([0])
            .collect();
        let mut new_sd_raw: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: `sddl` is NUL-terminated.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut new_sd_raw,
                std::ptr::null_mut(),
            )
        } == 0
            || new_sd_raw.is_null()
        {
            return Err(PiError::UntrustedRuntime);
        }
        let new_sd = OwnedLocalSecurityDescriptor(new_sd_raw as usize);
        let mut present = 0;
        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let mut defaulted = 0;
        // SAFETY: `new_sd_raw` is owned by `new_sd`.
        if unsafe {
            GetSecurityDescriptorDacl(new_sd_raw, &mut present, &mut new_dacl, &mut defaulted)
        } == 0
            || present == 0
            || new_dacl.is_null()
        {
            return Err(PiError::UntrustedRuntime);
        }
        // SAFETY: `dir` is open with WRITE_DAC and `new_dacl` lives inside `new_sd`.
        let set_status = unsafe {
            SetSecurityInfo(
                dir.as_raw_handle(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                new_dacl.cast_const(),
                std::ptr::null(),
            )
        };
        drop(new_sd);
        if set_status != 0 {
            return Err(PiError::UntrustedRuntime);
        }
        Some(WindowsDaclRestore {
            old_sd,
            was_protected,
        })
    };

    let dir_handle = dir.try_clone()?;
    table.insert(
        key,
        FrozenDirectoryState {
            refcount: 1,
            dir_handle,
            original_dacl,
        },
    );
    Ok(FrozenDirectoryLease { key })
}

#[cfg(all(not(any(unix, windows)), any(test, not(debug_assertions))))]
fn acquire_freeze_lease(_dir: &File) -> Result<FrozenDirectoryLease, PiError> {
    Err(PiError::UntrustedRuntime)
}

#[cfg(all(not(debug_assertions), not(feature = "windows-distribution")))]
fn verify_pi_runtime_tree(runtime_dir: &Path) -> Result<VerifiedRuntimeTreeGuard, PiError> {
    verify_pinned_runtime_tree(runtime_dir, env!("LOUPIST_PI_RUNTIME_TREE_SHA256"))
}

#[cfg(any(not(debug_assertions), all(windows, feature = "windows-distribution")))]
pub(crate) fn verify_pinned_runtime_tree(
    runtime_dir: &Path,
    expected: &str,
) -> Result<VerifiedRuntimeTreeGuard, PiError> {
    static SHARED_CACHE: OnceLock<PinnedRuntimeTreeCache> = OnceLock::new();
    let cache = SHARED_CACHE.get_or_init(PinnedRuntimeTreeCache::default);
    verify_pinned_runtime_tree_with_cache(cache, runtime_dir, expected)
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
pub(crate) fn verify_pinned_runtime_tree_with_cache(
    cache: &PinnedRuntimeTreeCache,
    runtime_dir: &Path,
    expected: &str,
) -> Result<VerifiedRuntimeTreeGuard, PiError> {
    let verified = pi_runtime_tree_digest(cache, runtime_dir)?;
    if verified.digest != expected {
        return Err(PiError::UntrustedRuntime);
    }
    if !verified.pending_inserts.is_empty() {
        const MAX_CACHED_ENTRIES: usize = 20_000;
        let mut guard = cache.files.lock().unwrap_or_else(|e| e.into_inner());
        for (path, entry) in verified.pending_inserts {
            if guard.len() >= MAX_CACHED_ENTRIES && !guard.contains_key(&path) {
                break;
            }
            guard.insert(path, entry);
        }
    }
    Ok(verified.guard)
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
struct VerifiedRuntimeTree {
    digest: String,
    guard: VerifiedRuntimeTreeGuard,
    pending_inserts: Vec<(PathBuf, CachedRuntimeFile)>,
}

#[cfg(any(
    test,
    not(debug_assertions),
    all(windows, feature = "windows-distribution")
))]
fn pi_runtime_tree_digest(
    cache: &PinnedRuntimeTreeCache,
    runtime_dir: &Path,
) -> Result<VerifiedRuntimeTree, PiError> {
    let mut records = Vec::new();
    let mut leases = Vec::new();
    #[cfg(windows)]
    let mut handles = Vec::new();
    let mut pending_inserts = Vec::new();
    let mut entries = 0_usize;
    let mut bytes = 0_u64;
    collect_pi_runtime_tree(
        cache,
        runtime_dir,
        &mut entries,
        &mut bytes,
        &mut records,
        &mut leases,
        #[cfg(windows)]
        &mut handles,
        &mut pending_inserts,
    )?;
    records.sort_by(|left, right| left.0.cmp(&right.0));
    let mut tree = Sha256::new();
    for (relative, kind, size, digest) in records {
        tree.update([kind]);
        tree.update((relative.len() as u64).to_be_bytes());
        tree.update(relative.as_bytes());
        tree.update(size.to_be_bytes());
        tree.update(digest);
    }
    Ok(VerifiedRuntimeTree {
        digest: hex::encode(tree.finalize()),
        guard: VerifiedRuntimeTreeGuard {
            _leases: leases,
            #[cfg(windows)]
            _handles: handles,
        },
        pending_inserts,
    })
}

#[cfg(all(unix, any(test, not(debug_assertions))))]
#[allow(clippy::too_many_arguments)]
fn collect_pi_runtime_tree(
    cache: &PinnedRuntimeTreeCache,
    runtime_dir: &Path,
    entries: &mut usize,
    bytes: &mut u64,
    records: &mut Vec<(String, u8, u64, [u8; 32])>,
    leases: &mut Vec<FrozenDirectoryLease>,
    pending_inserts: &mut Vec<(PathBuf, CachedRuntimeFile)>,
) -> Result<(), PiError> {
    use rustix::fs::{open, Mode, OFlags};

    let root_fd = open(
        runtime_dir,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| PiError::UntrustedRuntime)?;
    let root_dir = File::from(root_fd);
    collect_pi_runtime_dir_unix(
        cache,
        &root_dir,
        runtime_dir,
        "",
        0,
        entries,
        bytes,
        records,
        leases,
        pending_inserts,
    )
}

#[cfg(all(unix, any(test, not(debug_assertions))))]
#[allow(clippy::too_many_arguments)]
fn collect_pi_runtime_dir_unix(
    cache: &PinnedRuntimeTreeCache,
    dir: &File,
    dir_path: &Path,
    rel_prefix: &str,
    depth: usize,
    entries: &mut usize,
    bytes: &mut u64,
    records: &mut Vec<(String, u8, u64, [u8; 32])>,
    leases: &mut Vec<FrozenDirectoryLease>,
    pending_inserts: &mut Vec<(PathBuf, CachedRuntimeFile)>,
) -> Result<(), PiError> {
    use rustix::fs::{openat, statat, AtFlags, Dir, FileType, Mode, OFlags};
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    const MAX_ENTRIES: usize = 20_000;
    const MAX_DEPTH: usize = 64;
    const MAX_BYTES: u64 = 512 * 1024 * 1024;
    if depth > MAX_DEPTH {
        return Err(PiError::UntrustedRuntime);
    }

    // Acquire write-freeze lease BEFORE enumerating children or opening files.
    leases.push(acquire_freeze_lease(dir)?);
    let stream = Dir::read_from(dir).map_err(io::Error::from)?;
    for entry in stream {
        let entry = entry.map_err(io::Error::from)?;
        let name_bytes = entry.file_name().to_bytes();
        if name_bytes == b"." || name_bytes == b".." {
            continue;
        }
        *entries += 1;
        if *entries > MAX_ENTRIES {
            return Err(PiError::UntrustedRuntime);
        }
        let name_str = std::str::from_utf8(name_bytes).map_err(|_| PiError::UntrustedRuntime)?;
        let relative = if rel_prefix.is_empty() {
            name_str.to_owned()
        } else {
            format!("{rel_prefix}/{name_str}")
        };
        let path = dir_path.join(OsStr::from_bytes(name_bytes));
        let stat =
            statat(dir, entry.file_name(), AtFlags::SYMLINK_NOFOLLOW).map_err(io::Error::from)?;
        match FileType::from_raw_mode(stat.st_mode) {
            FileType::Directory => {
                records.push((relative.clone(), b'd', 0, [0; 32]));
                let child_fd = openat(
                    dir,
                    entry.file_name(),
                    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .map_err(|_| PiError::UntrustedRuntime)?;
                let child_dir = File::from(child_fd);
                collect_pi_runtime_dir_unix(
                    cache,
                    &child_dir,
                    &path,
                    &relative,
                    depth + 1,
                    entries,
                    bytes,
                    records,
                    leases,
                    pending_inserts,
                )?;
            }
            FileType::RegularFile => {
                let fd = openat(
                    dir,
                    entry.file_name(),
                    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .map_err(|_| PiError::UntrustedRuntime)?;
                let mut file = File::from(fd);
                let opened_meta = file.metadata()?;
                if !opened_meta.is_file() {
                    return Err(PiError::UntrustedRuntime);
                }
                let len = opened_meta.len();
                *bytes = bytes.saturating_add(len);
                if *bytes > MAX_BYTES {
                    return Err(PiError::UntrustedRuntime);
                }
                let stamp = runtime_file_stamp(&opened_meta, Some(&file));
                let cached_digest = stamp.and_then(|stamp| {
                    let guard = cache.files.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .get(&path)
                        .filter(|cached| cached.len == len && cached.identity == stamp)
                        .map(|cached| cached.digest)
                });
                let digest_bytes = if let Some(digest_bytes) = cached_digest {
                    digest_bytes
                } else {
                    let mut digest = Sha256::new();
                    let mut total = 0_u64;
                    let mut buffer = [0_u8; 64 * 1024];
                    loop {
                        let read = file.read(&mut buffer)?;
                        if read == 0 {
                            break;
                        }
                        total += read as u64;
                        digest.update(&buffer[..read]);
                    }
                    if total != len {
                        return Err(PiError::UntrustedRuntime);
                    }
                    let digest_bytes: [u8; 32] = digest.finalize().into();
                    if let Some(stamp) = stamp {
                        pending_inserts.push((
                            path,
                            CachedRuntimeFile {
                                len,
                                identity: stamp,
                                digest: digest_bytes,
                            },
                        ));
                    }
                    digest_bytes
                };
                records.push((relative, b'f', len, digest_bytes));
            }
            _ => return Err(PiError::UntrustedRuntime),
        }
    }
    Ok(())
}

#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
#[allow(clippy::too_many_arguments)]
fn collect_pi_runtime_tree(
    cache: &PinnedRuntimeTreeCache,
    runtime_dir: &Path,
    entries: &mut usize,
    bytes: &mut u64,
    records: &mut Vec<(String, u8, u64, [u8; 32])>,
    leases: &mut Vec<FrozenDirectoryLease>,
    handles: &mut Vec<Arc<File>>,
    pending_inserts: &mut Vec<(PathBuf, CachedRuntimeFile)>,
) -> Result<(), PiError> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_LIST_DIRECTORY, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC,
    };
    const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;

    let full_access =
        FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE | READ_CONTROL | WRITE_DAC;
    let read_access = FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE;
    let root_dir = match open_directory_no_reparse_with_access(runtime_dir, full_access) {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            open_directory_no_reparse_with_access(runtime_dir, read_access)
                .map_err(|_| PiError::UntrustedRuntime)?
        }
        Err(_) => return Err(PiError::UntrustedRuntime),
    };
    collect_pi_runtime_dir_windows(
        cache,
        Arc::new(root_dir),
        runtime_dir,
        "",
        0,
        entries,
        bytes,
        records,
        leases,
        handles,
        pending_inserts,
    )
}

#[cfg(all(
    windows,
    any(test, not(debug_assertions), feature = "windows-distribution")
))]
#[allow(clippy::too_many_arguments)]
fn collect_pi_runtime_dir_windows(
    cache: &PinnedRuntimeTreeCache,
    dir: Arc<File>,
    dir_path: &Path,
    rel_prefix: &str,
    depth: usize,
    entries: &mut usize,
    bytes: &mut u64,
    records: &mut Vec<(String, u8, u64, [u8; 32])>,
    leases: &mut Vec<FrozenDirectoryLease>,
    handles: &mut Vec<Arc<File>>,
    pending_inserts: &mut Vec<(PathBuf, CachedRuntimeFile)>,
) -> Result<(), PiError> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_GENERIC_READ,
        FILE_LIST_DIRECTORY, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, READ_CONTROL,
        WRITE_DAC,
    };
    const MAX_ENTRIES: usize = 20_000;
    const MAX_DEPTH: usize = 64;
    const MAX_BYTES: u64 = 512 * 1024 * 1024;
    const FILE_OPEN: u32 = 1;
    const FILE_DIRECTORY_FILE: u32 = 1;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x40;

    if depth > MAX_DEPTH {
        return Err(PiError::UntrustedRuntime);
    }
    // Acquire freeze lease and retain directory handle BEFORE enumerating entries.
    leases.push(acquire_freeze_lease(&dir)?);
    handles.push(dir.clone());
    let dir_entries = list_directory_handle(&dir).map_err(|_| PiError::UntrustedRuntime)?;
    for entry in dir_entries {
        *entries += 1;
        if *entries > MAX_ENTRIES {
            return Err(PiError::UntrustedRuntime);
        }
        if (entry.attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(PiError::UntrustedRuntime);
        }
        let name_str = entry.name.to_str().ok_or(PiError::UntrustedRuntime)?;
        let relative = if rel_prefix.is_empty() {
            name_str.to_owned()
        } else {
            format!("{rel_prefix}/{name_str}")
        };
        let path = dir_path.join(&entry.name);
        if (entry.attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            records.push((relative.clone(), b'd', 0, [0; 32]));
            let child_dir = unsafe {
                match open_child_no_reparse(
                    &dir,
                    &entry.name,
                    FILE_LIST_DIRECTORY | FILE_TRAVERSE | READ_CONTROL | WRITE_DAC,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    FILE_OPEN,
                    FILE_DIRECTORY_FILE,
                    None,
                ) {
                    Ok(child) => child,
                    Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                        open_child_no_reparse(
                            &dir,
                            &entry.name,
                            FILE_LIST_DIRECTORY | FILE_TRAVERSE,
                            FILE_SHARE_READ | FILE_SHARE_WRITE,
                            FILE_OPEN,
                            FILE_DIRECTORY_FILE,
                            None,
                        )
                        .map_err(|_| PiError::UntrustedRuntime)?
                    }
                    Err(_) => return Err(PiError::UntrustedRuntime),
                }
            };
            collect_pi_runtime_dir_windows(
                cache,
                Arc::new(child_dir),
                &path,
                &relative,
                depth + 1,
                entries,
                bytes,
                records,
                leases,
                handles,
                pending_inserts,
            )?;
        } else {
            // SAFETY: no security descriptor is passed.
            let mut file = unsafe {
                open_child_no_reparse(
                    &dir,
                    &entry.name,
                    FILE_GENERIC_READ,
                    FILE_SHARE_READ,
                    FILE_OPEN,
                    FILE_NON_DIRECTORY_FILE,
                    None,
                )
            }
            .map_err(|_| PiError::UntrustedRuntime)?;
            if !file_is_regular_disk(&file) {
                return Err(PiError::UntrustedRuntime);
            }
            let (_, _, attrs) = file_information(&file).map_err(|_| PiError::UntrustedRuntime)?;
            if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                return Err(PiError::UntrustedRuntime);
            }
            let opened_meta = file.metadata()?;
            let len = opened_meta.len();
            *bytes = bytes.saturating_add(len);
            if *bytes > MAX_BYTES {
                return Err(PiError::UntrustedRuntime);
            }
            let stamp = runtime_file_stamp(&opened_meta, Some(&file));
            let cached_digest = stamp.and_then(|stamp| {
                let guard = cache.files.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .get(&path)
                    .filter(|cached| cached.len == len && cached.identity == stamp)
                    .map(|cached| (cached.digest, cached.handle.clone()))
            });
            let (digest_bytes, retained_handle) =
                if let Some((digest_bytes, handle)) = cached_digest {
                    (digest_bytes, handle)
                } else {
                    let mut digest = Sha256::new();
                    let mut total = 0_u64;
                    let mut buffer = [0_u8; 64 * 1024];
                    loop {
                        let read = file.read(&mut buffer)?;
                        if read == 0 {
                            break;
                        }
                        total += read as u64;
                        digest.update(&buffer[..read]);
                    }
                    if total != len {
                        return Err(PiError::UntrustedRuntime);
                    }
                    let digest_bytes: [u8; 32] = digest.finalize().into();
                    let handle = Arc::new(file);
                    if let Some(stamp) = stamp {
                        pending_inserts.push((
                            path,
                            CachedRuntimeFile {
                                len,
                                identity: stamp,
                                digest: digest_bytes,
                                handle: handle.clone(),
                            },
                        ));
                    }
                    (digest_bytes, handle)
                };
            handles.push(retained_handle);
            records.push((relative, b'f', len, digest_bytes));
        }
    }
    Ok(())
}

#[cfg(all(not(any(unix, windows)), any(test, not(debug_assertions))))]
#[allow(clippy::too_many_arguments)]
fn collect_pi_runtime_tree(
    _cache: &PinnedRuntimeTreeCache,
    _runtime_dir: &Path,
    _entries: &mut usize,
    _bytes: &mut u64,
    _records: &mut Vec<(String, u8, u64, [u8; 32])>,
    _leases: &mut Vec<FrozenDirectoryLease>,
    _pending_inserts: &mut Vec<(PathBuf, CachedRuntimeFile)>,
) -> Result<(), PiError> {
    Err(PiError::UntrustedRuntime)
}

fn pinned_pi_archive_sha256() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Some(PI_DARWIN_ARM64_ARCHIVE_SHA256);
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Some(PI_WINDOWS_X64_ARCHIVE_SHA256);
    #[allow(unreachable_code)]
    None
}

/// A one-shot private file the extension reads and deletes at load. Rust
/// removes it if Pi exits or fails before then.
struct BootstrapFile(PathBuf);

impl BootstrapFile {
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for BootstrapFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Descriptor on which Pi inherits the tool-broker token.
#[cfg(unix)]
pub(crate) const BROKER_TOKEN_FD: i32 = 3;
#[cfg(unix)]
pub(crate) const BROKER_TOKEN_FD_ENV: &str = "LOUPIST_BROKER_TOKEN_FD";

/// Hands the per-turn broker token to the extension without placing it in
/// Pi's environment or argv, which same-user processes can read (`ps -E`).
/// Unix: a pipe whose read end Pi inherits at fd 3; the token is followed by a
/// newline, and the extension reads only up to it (never waiting for EOF,
/// which a child that briefly inherited the write end could delay) and closes
/// it at load, before any native tool can start, so no child process inherits
/// it. Other platforms: a one-shot private file.
pub(crate) struct BrokerTokenHandoff {
    #[cfg(unix)]
    reader: std::os::fd::OwnedFd,
    #[cfg(not(unix))]
    _file: BootstrapFile,
}

#[cfg(unix)]
impl BrokerTokenHandoff {
    pub(crate) fn pipe(token: &str) -> io::Result<Self> {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        let mut descriptors = [0; 2];
        // SAFETY: pipe(2) writes two new descriptors into the array.
        if unsafe { libc::pipe(descriptors.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: both descriptors were just created and are owned only here.
        let (reader, writer) = unsafe {
            (
                OwnedFd::from_raw_fd(descriptors[0]),
                OwnedFd::from_raw_fd(descriptors[1]),
            )
        };
        for descriptor in [&reader, &writer] {
            // SAFETY: sets close-on-exec on an owned descriptor so no other
            // child the app spawns inherits either end.
            if unsafe { libc::fcntl(descriptor.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } == -1
            {
                return Err(io::Error::last_os_error());
            }
        }
        // A token (at most 512 bytes) and its newline fit the pipe buffer, so
        // this completes before Pi starts. The reader stops at the newline.
        let mut line = Vec::with_capacity(token.len() + 1);
        line.extend_from_slice(token.as_bytes());
        line.push(b'\n');
        std::io::Write::write_all(&mut std::fs::File::from(writer), &line)?;
        Ok(Self { reader })
    }

    fn prepare(
        config: &PiLaunchConfig,
        environment: &mut BTreeMap<String, String>,
    ) -> Result<Self, PiError> {
        environment.insert(BROKER_TOKEN_FD_ENV.into(), BROKER_TOKEN_FD.to_string());
        Ok(Self::pipe(&config.broker_token)?)
    }

    pub(crate) fn attach(&self, command: &mut Command) {
        use std::os::fd::AsRawFd;
        let source = self.reader.as_raw_fd();
        // SAFETY: runs in the forked child before exec and calls only the
        // async-signal-safe fcntl/dup2. dup2 onto the same number would keep
        // close-on-exec set, so that case clears the flag instead.
        unsafe {
            command.pre_exec(move || {
                let result = if source == BROKER_TOKEN_FD {
                    libc::fcntl(source, libc::F_SETFD, 0)
                } else {
                    libc::dup2(source, BROKER_TOKEN_FD)
                };
                if result == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
    }
}

#[cfg(not(unix))]
impl BrokerTokenHandoff {
    fn prepare(
        config: &PiLaunchConfig,
        environment: &mut BTreeMap<String, String>,
    ) -> Result<Self, PiError> {
        let file = write_bootstrap_file(
            &config.private_run_dir,
            "broker-token",
            config.broker_token.as_bytes(),
        )?;
        environment.insert(
            "LOUPIST_BROKER_TOKEN_FILE".into(),
            file.path().to_string_lossy().into_owned(),
        );
        Ok(Self { _file: file })
    }

    fn attach(&self, _command: &mut Command) {}
}

impl BrokerTokenHandoff {
    /// Pi holds its own copy of the pipe once started, so Unix keeps nothing;
    /// a file stays until Pi exits as the cleanup fallback.
    fn after_spawn(self) -> Option<Self> {
        if cfg!(unix) {
            None
        } else {
            Some(self)
        }
    }
}

fn validate_host_context(encoded: &str) -> Result<(), PiError> {
    if encoded.is_empty() || encoded.len() > MAX_HOST_BOOTSTRAP_BYTES || encoded.contains('\0') {
        return Err(PiError::InvalidLaunchValue);
    }
    let mut context: Value =
        serde_json::from_str(encoded).map_err(|_| PiError::InvalidLaunchValue)?;
    let fields = context.as_object_mut().ok_or(PiError::InvalidLaunchValue)?;
    if let Some(prompt) = fields.remove("continuation_prompt") {
        let prompt = prompt.as_str().ok_or(PiError::InvalidLaunchValue)?;
        if prompt.trim().is_empty()
            || prompt.len() > MAX_CONTINUATION_PROMPT_BYTES
            || prompt.contains('\0')
        {
            return Err(PiError::InvalidLaunchValue);
        }
    }
    if context.to_string().len() > MAX_HOST_CONTEXT_BYTES {
        return Err(PiError::InvalidLaunchValue);
    }
    Ok(())
}

fn write_host_context_file(config: &PiLaunchConfig) -> Result<BootstrapFile, PiError> {
    let metadata = std::fs::symlink_metadata(&config.private_run_dir)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(PiError::InvalidLaunchValue);
    }
    #[cfg(unix)]
    std::fs::set_permissions(
        &config.private_run_dir,
        std::fs::Permissions::from_mode(0o700),
    )?;

    let host_context = config
        .host_context
        .as_deref()
        .ok_or(PiError::InvalidLaunchValue)?;
    write_bootstrap_file(
        &config.private_run_dir,
        "host-context",
        host_context.as_bytes(),
    )
}

fn write_bootstrap_file(
    directory: &Path,
    kind: &str,
    bytes: &[u8],
) -> Result<BootstrapFile, PiError> {
    let path = directory.join(format!(
        ".loupist-{kind}-{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&path)?;
    let bootstrap = BootstrapFile(path);
    std::io::Write::write_all(&mut file, bytes)?;
    file.sync_all()?;
    #[cfg(unix)]
    std::fs::set_permissions(bootstrap.path(), std::fs::Permissions::from_mode(0o600))?;
    Ok(bootstrap)
}

/// Pi's stderr. A headless evaluation keeps it in the runner's log, where a Pi
/// that stops before its turn settles says why; the app discards it.
fn pi_stderr() -> Stdio {
    if cfg!(feature = "eval-harness") {
        Stdio::inherit()
    } else {
        Stdio::null()
    }
}

fn pi_command(
    executable: &Path,
    arguments: Vec<String>,
    working_dir: &Path,
    environment: BTreeMap<String, String>,
    broker_token: Option<&BrokerTokenHandoff>,
) -> Command {
    let mut command = Command::new(executable);
    command
        .args(arguments)
        .current_dir(working_dir)
        .env_clear()
        .envs(environment)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(pi_stderr())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    ChildProcessJob::configure_command(&mut command);
    if let Some(broker_token) = broker_token {
        broker_token.attach(&mut command);
    }
    command
}

fn file_sha256(path: &Path) -> Result<String, PiError> {
    let metadata = std::fs::symlink_metadata(path).map_err(PiError::Io)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(PiError::UntrustedRuntime);
    }
    Ok(hex::encode(Sha256::digest(std::fs::read(path)?)))
}

fn is_exact_regular_file(path: &Path, expected: &[u8]) -> bool {
    file_sha256(path).is_ok_and(|digest| digest == hex::encode(Sha256::digest(expected)))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PiEvent {
    Rpc { payload: Value },
    ProtocolError { message: String },
    Exited,
}

// Constructed immediately after spawn, before any fallible pipe setup or await.
// This value drops before Child, keeping the Unix leader's PID reserved until
// the last possible group signal has been sent.
struct PiProcessGroup {
    #[cfg(unix)]
    process_group_id: i32,
    #[cfg(unix)]
    owned: OwnedProcessGroup,
    #[cfg(windows)]
    job: Option<ChildProcessJob>,
    armed: bool,
}

impl PiProcessGroup {
    fn own(child: &Child, #[cfg(unix)] owned: OwnedProcessGroup) -> Result<Self, PiError> {
        let mut group = Self {
            #[cfg(unix)]
            process_group_id: child.id().ok_or(PiError::InvalidLaunchValue)? as i32,
            #[cfg(unix)]
            owned,
            #[cfg(windows)]
            job: None,
            armed: true,
        };
        #[cfg(windows)]
        {
            group.job = Some(ChildProcessJob::assign(child)?);
        }
        let _ = &mut group;
        #[cfg(not(any(unix, windows)))]
        let _ = child;
        Ok(group)
    }

    #[cfg(unix)]
    async fn signal_and_confirm(&mut self, signal: i32) -> Result<(), PiError> {
        if !self.armed {
            return Ok(());
        }
        if !process_group_has_exited(self.process_group_id)? {
            if let Err(error) = signal_process_group(self.process_group_id, signal) {
                // macOS can reject a signal to a group that just became all
                // zombies. Only a confirmed observation can make that safe.
                if !process_group_has_exited(self.process_group_id)? {
                    return Err(error.into());
                }
            }
            timeout(
                Duration::from_secs(2),
                wait_for_process_group_exit(self.process_group_id),
            )
            .await
            .map_err(|_| PiError::StopTimeout)??;
        }
        self.armed = false;
        self.owned.disarm();
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for PiProcessGroup {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Some(job) = &self.job {
            let _ = job.terminate();
        }
    }
}

pub struct PiProcess {
    group: PiProcessGroup,
    child: Child,
    stdin: Arc<Mutex<BufWriter<ChildStdin>>>,
    events: broadcast::Sender<PiEvent>,
    reader: JoinHandle<()>,
    next_id: AtomicU64,
    host_context_file: Option<BootstrapFile>,
    broker_token: Option<BrokerTokenHandoff>,
    _runtime: Option<VerifiedPiRuntime>,
}

impl Drop for PiProcess {
    fn drop(&mut self) {
        self.reader.abort();
        self.host_context_file.take();
        self.broker_token.take();
    }
}

impl PiProcess {
    /// Identifies the Unix process group that owns Pi's derived session files.
    /// A caller must quarantine those files if shutdown cannot confirm this
    /// group has exited.
    #[cfg(unix)]
    pub(crate) const fn process_group_id(&self) -> i32 {
        self.group.process_group_id
    }

    pub async fn spawn(config: PiLaunchConfig) -> Result<Self, PiError> {
        config.validate()?;
        for directory in [
            &config.agent_data_dir,
            &config.working_dir,
            &config.private_run_dir,
        ] {
            ensure_private_directory(directory).map_err(|_| PiError::InvalidLaunchValue)?;
        }
        // Native Pi may spill a truncated shell result. Keep it for this Chat's
        // lifetime rather than placing it in disposable per-turn scratch.
        ensure_private_directory(&config.working_dir.join("temp"))
            .map_err(|_| PiError::InvalidLaunchValue)?;
        if let Some(session) = &config.session {
            ensure_private_directory(&session.directory)
                .map_err(|_| PiError::InvalidLaunchValue)?;
        }
        ensure_pi_project_settings(&config)?;
        let host_context_file = write_host_context_file(&config)?;
        let login_path = shell_path::login_shell_path_for_launch().await;
        let mut environment = config.environment(host_context_file.path(), login_path);
        let broker_token = BrokerTokenHandoff::prepare(&config, &mut environment)?;

        Self::spawn_command(
            &config.executable,
            &config.runtime_dir,
            config.rpc_arguments(),
            &config.runtime_working_dir(),
            environment,
            &config.lease_dir,
            Some(host_context_file),
            Some(broker_token),
        )
        .await
    }

    pub async fn spawn_support(config: PiSupportLaunchConfig) -> Result<Self, PiError> {
        config.validate()?;
        // The agent data folder holds `auth.json`; a first sign-in creates it
        // here, before any Chat launch, so it is private from the start.
        for directory in [&config.agent_data_dir, &config.private_working_dir] {
            ensure_private_directory(directory).map_err(|_| PiError::InvalidLaunchValue)?;
        }
        Self::spawn_command(
            &config.executable,
            &config.runtime_dir,
            config.rpc_arguments(),
            &config.private_working_dir,
            config.environment()?,
            &config.lease_dir,
            None,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_command(
        executable: &Path,
        runtime_dir: &Path,
        arguments: Vec<String>,
        working_dir: &Path,
        environment: BTreeMap<String, String>,
        lease_dir: &Path,
        host_context_file: Option<BootstrapFile>,
        broker_token: Option<BrokerTokenHandoff>,
    ) -> Result<Self, PiError> {
        let verified_runtime = {
            let executable = executable.to_path_buf();
            let runtime_dir = runtime_dir.to_path_buf();
            verify_runtime_on_blocking_pool(move || verify_pi_runtime(&executable, &runtime_dir))
                .await?
        };
        let command = pi_command(
            executable,
            arguments,
            working_dir,
            environment,
            broker_token.as_ref(),
        );
        let mut process = Self::spawn_rpc(
            command,
            executable,
            lease_dir,
            host_context_file,
            broker_token,
        )?;
        process._runtime = Some(verified_runtime);
        Ok(process)
    }

    fn spawn_rpc(
        mut command: Command,
        executable: &Path,
        lease_dir: &Path,
        host_context_file: Option<BootstrapFile>,
        broker_token: Option<BrokerTokenHandoff>,
    ) -> Result<Self, PiError> {
        #[cfg(not(unix))]
        let _ = (executable, lease_dir);
        #[cfg(unix)]
        let (mut child, owned) = OwnedProcessGroup::spawn(&mut command)?;
        #[cfg(not(unix))]
        let mut child = command.spawn()?;
        let broker_token = broker_token.and_then(BrokerTokenHandoff::after_spawn);
        let group = PiProcessGroup::own(
            &child,
            #[cfg(unix)]
            owned,
        )?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "Pi stdin was not created"))?;
        let stdout = child.stdout.take().ok_or_else(|| {
            io::Error::new(io::ErrorKind::BrokenPipe, "Pi stdout was not created")
        })?;
        #[cfg(unix)]
        group
            .owned
            .register_lease(lease_dir, ProcessKind::Pi, executable)?;
        let (events, _) = broadcast::channel(PI_EVENT_BUFFER_CAPACITY);
        let event_writer = events.clone();
        let reader = tokio::spawn(async move {
            let mut stdout = BufReader::new(stdout);
            loop {
                match read_rpc_frame(&mut stdout).await {
                    Ok(Some(frame)) => match serde_json::from_slice(&frame) {
                        Ok(payload) => {
                            #[cfg(any(debug_assertions, feature = "e2e"))]
                            if let Some(diagnostic) = e2e_rpc_diagnostic(&payload) {
                                eprintln!("Loupist E2E Chat diagnostic: {diagnostic}");
                            }
                            let _ = event_writer.send(PiEvent::Rpc { payload });
                        }
                        Err(_) => {
                            let _ = event_writer.send(PiEvent::ProtocolError {
                                message: "Pi emitted malformed JSON".into(),
                            });
                            break;
                        }
                    },
                    Ok(None) => {
                        let _ = event_writer.send(PiEvent::Exited);
                        break;
                    }
                    Err(error) => {
                        let _ = event_writer.send(PiEvent::ProtocolError {
                            message: error.to_string(),
                        });
                        break;
                    }
                }
            }
        });

        Ok(Self {
            group,
            child,
            stdin: Arc::new(Mutex::new(BufWriter::new(stdin))),
            events,
            reader,
            next_id: AtomicU64::new(1),
            host_context_file,
            broker_token,
            _runtime: None,
        })
    }

    #[cfg(all(test, unix))]
    pub(crate) fn spawn_support_fixture(
        config: PiSupportLaunchConfig,
        script: &str,
    ) -> Result<Self, PiError> {
        let executable = Path::new("/bin/bash");
        let command = pi_command(
            executable,
            vec!["-c".into(), script.into()],
            &config.private_working_dir,
            config.environment()?,
            None,
        );
        Self::spawn_rpc(command, executable, &config.lease_dir, None, None)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<PiEvent> {
        self.events.subscribe()
    }

    pub(crate) fn rpc_closed(&self) -> bool {
        self.reader.is_finished()
    }

    pub fn try_exit_code(&mut self) -> Option<i32> {
        #[cfg(unix)]
        if self.group.armed {
            // Reaping a leader while descendants still execute would release
            // the numeric PID before the final group signal.
            if !process_group_has_exited(self.group.process_group_id).ok()? {
                return None;
            }
            self.group.armed = false;
            self.group.owned.disarm();
        }
        self.child
            .try_wait()
            .ok()
            .flatten()
            .and_then(|status| status.code())
    }

    pub async fn prompt(&self, message: &str) -> Result<u64, PiError> {
        self.prompt_with_images(message, &[]).await
    }

    pub async fn prompt_with_images(
        &self,
        message: &str,
        images: &[PiImageContent],
    ) -> Result<u64, PiError> {
        self.send(prompt_request(message, images)?).await
    }

    /// Write an instruction for Pi's next steering boundary. Return the RPC
    /// ID even if an I/O error leaves the write indeterminate, so a later
    /// delivery can still be attributed to this input.
    pub async fn steer(&self, message: &str) -> Option<u64> {
        let request = text_request("steer", message).ok()?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        match self.send_with_id(request, id).await {
            Ok(()) | Err(PiError::Io(_) | PiError::WriteTimeout) => Some(id),
            Err(_) => None,
        }
    }

    pub async fn get_state(&self) -> Result<u64, PiError> {
        self.send(json!({ "type": "get_state" })).await
    }

    pub async fn get_entries(&self, since: Option<&str>) -> Result<u64, PiError> {
        let mut request = json!({ "type": "get_entries" });
        if let Some(since) = since {
            bounded_rpc_value(since)?;
            request
                .as_object_mut()
                .ok_or(PiError::InvalidLaunchValue)?
                .insert("since".into(), Value::String(since.to_owned()));
        }
        self.send(request).await
    }

    pub async fn get_available_thinking_levels(&self) -> Result<u64, PiError> {
        self.send(json!({ "type": "get_available_thinking_levels" }))
            .await
    }

    pub async fn abort(&self) -> Result<u64, PiError> {
        self.send(json!({ "type": "abort" })).await
    }

    /// Answers one extension UI request (`ctx.ui.input`) by its string id. Used
    /// for a sign-in's pasted address/code or the one expected API-key prompt.
    pub async fn respond_extension_ui(&self, request_id: &str, value: &str) -> Result<(), PiError> {
        bounded_rpc_value(request_id)?;
        if value.is_empty() || value.len() > 8 * 1024 || value.contains('\0') {
            return Err(PiError::InvalidLaunchValue);
        }
        let mut encoded = serde_json::to_vec(&json!({
            "type": "extension_ui_response",
            "id": request_id,
            "value": value,
        }))
        .map_err(|_| PiError::MalformedFrame)?;
        encoded.push(b'\n');
        write_rpc_bytes(&self.stdin, &encoded, RPC_WRITE_TIMEOUT).await
    }

    async fn send(&self, request: Value) -> Result<u64, PiError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.send_with_id(request, id).await?;
        Ok(id)
    }

    async fn send_with_id(&self, mut request: Value, id: u64) -> Result<(), PiError> {
        request
            .as_object_mut()
            .ok_or(PiError::InvalidLaunchValue)?
            .insert("id".into(), Value::from(id));
        let mut encoded = serde_json::to_vec(&request).map_err(|_| PiError::MalformedFrame)?;
        if encoded.len() > MAX_RPC_FRAME_BYTES {
            return Err(PiError::FrameTooLarge);
        }
        encoded.push(b'\n');
        write_rpc_bytes(&self.stdin, &encoded, RPC_WRITE_TIMEOUT).await
    }

    async fn stop_owned_process(&mut self) -> Result<(), PiError> {
        if self.group.armed {
            #[cfg(unix)]
            {
                self.group.signal_and_confirm(libc::SIGTERM).await?;
            }
            #[cfg(windows)]
            if let Some(job) = &self.group.job {
                job.terminate_and_wait(Duration::from_secs(2)).await?;
            }
            #[cfg(not(any(unix, windows)))]
            {
                self.child.start_kill()?;
            }
            // The unreaped leader still reserves the Unix numeric identity.
            // After group confirmation neither shutdown nor Drop may signal it.
            self.group.armed = false;
        }
        self.reap_leader().await
    }

    async fn force_stop_owned_process(&mut self) -> Result<(), PiError> {
        if self.group.armed {
            #[cfg(unix)]
            {
                self.group.signal_and_confirm(libc::SIGKILL).await?;
            }
            #[cfg(windows)]
            if let Some(job) = &self.group.job {
                job.terminate_and_wait(Duration::from_secs(2)).await?;
            }
            #[cfg(not(any(unix, windows)))]
            {
                self.child.start_kill()?;
            }
            self.group.armed = false;
        }
        self.reap_leader().await
    }

    async fn reap_leader(&mut self) -> Result<(), PiError> {
        timeout(Duration::from_secs(2), self.child.wait())
            .await
            .map_err(|_| PiError::StopTimeout)??;
        Ok(())
    }

    pub async fn shutdown(self, grace: Duration) -> Result<(), PiError> {
        let mut events = self.subscribe();
        let _ = self.abort().await;
        let _ = timeout(grace, async {
            loop {
                match events.recv().await {
                    Ok(PiEvent::Rpc { payload }) if is_agent_settled(&payload) => break,
                    Ok(PiEvent::Exited) | Err(broadcast::error::RecvError::Closed) => break,
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                }
            }
        })
        .await;

        self.finish_shutdown().await
    }

    /// Stops a process without an abort. Chat callers use this after
    /// `agent_settled` to avoid a second terminal mutation. Support commands
    /// can use it directly because they start no agent turn.
    pub async fn shutdown_settled(self) -> Result<(), PiError> {
        self.finish_shutdown().await
    }

    async fn finish_shutdown(mut self) -> Result<(), PiError> {
        let stop_result = match self.stop_owned_process().await {
            Ok(()) => Ok(()),
            Err(_) => self.force_stop_owned_process().await,
        };
        self.reader.abort();
        let _ = timeout(Duration::from_secs(2), &mut self.reader).await;
        self.host_context_file.take();
        self.broker_token.take();
        stop_result?;
        #[cfg(windows)]
        self.group.job.take();
        #[cfg(unix)]
        self.group.owned.complete()?;
        Ok(())
    }
}

fn text_request(command: &'static str, message: &str) -> Result<Value, PiError> {
    if !matches!(command, "prompt" | "steer")
        || message.trim().is_empty()
        || message.len() > 512 * 1024
        || message.contains('\0')
    {
        return Err(PiError::InvalidLaunchValue);
    }
    Ok(json!({ "type": command, "message": message }))
}

fn prompt_request(message: &str, images: &[PiImageContent]) -> Result<Value, PiError> {
    if images.len() > 4
        || images.iter().any(|image| {
            image.data.is_empty()
                || image.data.len() > 7 * 1024 * 1024
                || !matches!(
                    image.mime_type.as_str(),
                    "image/jpeg" | "image/png" | "image/gif" | "image/webp"
                )
        })
    {
        return Err(PiError::InvalidLaunchValue);
    }
    let mut request = text_request("prompt", message)?;
    if !images.is_empty() {
        request
            .as_object_mut()
            .ok_or(PiError::InvalidLaunchValue)?
            .insert(
                "images".into(),
                Value::Array(
                    images
                        .iter()
                        .map(|image| {
                            json!({
                                "type": "image",
                                "data": image.data,
                                "mimeType": image.mime_type,
                            })
                        })
                        .collect(),
                ),
            );
    }
    Ok(request)
}

fn bounded_rpc_value(value: &str) -> Result<(), PiError> {
    if value.is_empty() || value.len() > 512 || value.contains('\0') {
        Err(PiError::InvalidLaunchValue)
    } else {
        Ok(())
    }
}

async fn write_rpc_bytes<W>(
    writer: &Mutex<W>,
    bytes: &[u8],
    deadline: Duration,
) -> Result<(), PiError>
where
    W: AsyncWrite + Unpin,
{
    timeout(deadline, async {
        let mut writer = writer.lock().await;
        writer.write_all(bytes).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| PiError::WriteTimeout)??;
    Ok(())
}

fn is_agent_settled(payload: &Value) -> bool {
    payload.get("type").and_then(Value::as_str) == Some("agent_settled")
}

async fn read_rpc_frame<R>(reader: &mut R) -> Result<Option<Vec<u8>>, PiError>
where
    R: AsyncBufRead + Unpin,
{
    let mut frame = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err(PiError::MalformedFrame)
            };
        }
        let (take, complete) = match available.iter().position(|byte| *byte == b'\n') {
            Some(position) => (position, true),
            None => (available.len(), false),
        };
        if frame.len() + take > MAX_RPC_FRAME_BYTES {
            return Err(PiError::FrameTooLarge);
        }
        frame.extend_from_slice(&available[..take]);
        reader.consume(take + usize::from(complete));
        if complete {
            if frame.last() == Some(&b'\r') {
                frame.pop();
            }
            if frame.is_empty() {
                return Err(PiError::MalformedFrame);
            }
            return Ok(Some(frame));
        }
    }
}

#[cfg(test)]
mod tests;

#[cfg(all(test, not(feature = "eval-harness")))]
mod production_asset_isolation_tests {
    use super::*;

    #[test]
    fn production_ignores_unregistered_agent_assets_and_uses_compiled_prompt() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../agent");
        // The production extension's exact bytes are valid; only SYSTEM is changed.
        let config = PiLaunchConfig {
            extension: source.join("loupist-extension.mjs"),
            system_prompt: root.join("SYSTEM.md"),
            agent_data_dir: root.join("agent"),
            working_dir: root.join("cwd"),
            private_run_dir: root.join("run"),
            ..tests::launch_config()
        };
        std::fs::write(&config.system_prompt, "An attempted override").unwrap();
        assert!(matches!(
            config.validate(),
            Err(PiError::MissingExtension(_))
        ));
        // A shipped build has both user-extension switches off.
        let args =
            crate::extension_availability::with_test_flags(false, false, || config.rpc_arguments());
        let index = args
            .iter()
            .position(|arg| arg == "--system-prompt")
            .unwrap();
        assert_eq!(
            args[index + 1],
            LOUPIST_SYSTEM_PROMPT
                .replace("<!-- safety:locked -->", "")
                .replace("<!-- /safety:locked -->", "")
        );
    }
}
