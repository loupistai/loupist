//! Isolated `run_python`.
//!
//! This process snapshots the files one call may see and runs a separate
//! worker. Wasmtime stays in that worker, so the desktop app does not load
//! it. The worker's compiler and the pinned CPython WASI build can use host
//! CPU until this process ends the owned worker. Guest linear
//! memory is capped at 512 MiB, which is not the process size. Cold compilation
//! also uses host memory and CPU; the private compiled-module cache reduces
//! that cost on later calls. A guest can write only inside the private snapshot.
//! Authorized workspace subfolder writes are copied back on purpose, including
//! changes made before cancellation or a timeout. A concurrent edit that
//! leaves the same bytes is not detected. WASI preview 1 has no filesystem
//! quota beyond these copy bounds and the parent's kill. Live host
//! directories are never writable preopens.

pub(crate) mod ledger;
pub(crate) mod workbook;

#[cfg(unix)]
mod snapshot;
#[cfg(windows)]
#[path = "snapshot_windows.rs"]
mod snapshot;
#[cfg(windows)]
mod windows_runtime;

#[cfg(any(unix, windows))]
mod supervise;
#[cfg(any(unix, windows))]
use supervise::supervise_worker;

#[cfg(all(test, unix))]
mod tests;

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Value};

use crate::{agent_harness::native_policy::NativeRoots, broker::BrokerError, web::SearchCancel};

pub(crate) const MAX_SNAPSHOT_FILES: usize = 2_000;
pub(crate) const MAX_SNAPSHOT_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const MAX_WRITEBACK_FILES: usize = 256;
pub(crate) const MAX_WRITEBACK_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_TREE_ENTRIES: usize = 10_000;
pub(crate) const MAX_WRITABLE_DIRS: usize = 256;

const CODE_BYTES: usize = 64 * 1024;
const OUTPUT_BYTES: usize = 64 * 1024;
const DEFAULT_TIMEOUT_SECONDS: u64 = 60;
const MAX_TIMEOUT_SECONDS: u64 = 120;
/// The first call after an install or update compiles the pinned runtime
/// before any code runs: 27 s at load 20 and 33-51 s at load 90-200 on an
/// 8-core Apple Silicon Mac, often past a 60 s call. The worker's own guest
/// clock starts only after compilation, so this bounds the compile alone.
#[cfg(any(unix, windows))]
const COLD_COMPILE_SECONDS: u64 = 180;
static WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

// Keep unrelated tests out of the worker queue, including between rounds.
#[cfg(test)]
pub(crate) static PYTHON_WORKER_TEST_LOCK: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());

#[cfg(all(test, windows))]
pub(crate) fn staged_attachment_for_test(roots: &NativeRoots, relative: &Path) -> Vec<u8> {
    let executable = crate::fs::artifact_trust::app_executable().unwrap();
    let snapshot = snapshot::prepare(roots, executable.parent().unwrap(), &executable).unwrap();
    std::fs::read(snapshot.snapshot_dir().join("attachments").join(relative)).unwrap()
}

/// One process-wide Wasmtime compiled-module cache for disposable test
/// profiles, so only the first Python call in a test binary pays the cold
/// Cranelift compilation cost. Tests that measure cold compilation create
/// their own `TempDir` and pass it directly.
#[cfg(test)]
pub(crate) fn test_shared_cache_root() -> &'static Path {
    static CACHE: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
    CACHE
        .get_or_init(|| tempfile::TempDir::new().expect("test python cache"))
        .path()
}

#[derive(Debug)]
pub(crate) struct PythonError {
    message: String,
}

impl PythonError {
    fn failed(message: &str) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl From<PythonError> for BrokerError {
    fn from(error: PythonError) -> Self {
        BrokerError::Execution(error.message)
    }
}

/// Offline host probes use the same bootstrap and worker as tool runs,
/// with a sealed empty ledger and no host reads. Production turns call
/// `execute_round`; this entry stays for helper preflight, evals and tests.
#[cfg_attr(
    not(any(test, feature = "eval-harness", target_os = "macos")),
    allow(dead_code)
)]
pub(crate) async fn execute(
    roots: &NativeRoots,
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
) -> Result<Value, BrokerError> {
    let ledger = ledger::RunLedger {
        id: uuid::Uuid::new_v4().to_string(),
        now: chrono::Utc::now().to_rfc3339(),
        args: Default::default(),
        state: serde_json::json!({}),
        inputs: Default::default(),
        entries: Vec::new(),
        final_round: true,
        max_calls: Some(ledger::MAX_CALLS),
        bar_dates: Default::default(),
        check_stale_days: None,
    };
    execute_round(
        roots,
        cache_root,
        code,
        timeout_seconds,
        cancel,
        &ledger,
        RoundWriteback::Allowed {
            untrusted_inputs: false,
        },
    )
    .await
}

#[cfg(all(test, unix))]
pub(crate) async fn execute_observed(
    roots: &NativeRoots,
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
    started: tokio::sync::oneshot::Sender<PathBuf>,
) -> Result<Value, BrokerError> {
    run_owned(
        roots,
        cache_root,
        code,
        timeout_seconds,
        cancel,
        Some(started),
        None,
    )
    .await
}

pub(crate) fn validate_code(code: &str, timeout_seconds: u64) -> Result<(), BrokerError> {
    if !(1..=MAX_TIMEOUT_SECONDS).contains(&timeout_seconds)
        || code.is_empty()
        || code.len() > CODE_BYTES
        || code.contains('\0')
    {
        return Err(BrokerError::invalid(
            "code",
            "a string of 1 to 65536 bytes and a timeout from 1 to 120 seconds",
        ));
    }
    Ok(())
}

pub(crate) enum RoundWriteback {
    Disabled,
    Allowed { untrusted_inputs: bool },
}

pub(crate) async fn execute_round(
    roots: &NativeRoots,
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
    ledger: &ledger::RunLedger,
    writeback: RoundWriteback,
) -> Result<Value, BrokerError> {
    execute_turn_round(
        roots,
        cache_root,
        code,
        timeout_seconds,
        cancel,
        ledger,
        writeback,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_turn_round(
    roots: &NativeRoots,
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
    ledger: &ledger::RunLedger,
    writeback: RoundWriteback,
    on_file_exposure: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, BrokerError> {
    let bytes = serde_json::to_vec(ledger).map_err(|_| BrokerError::Malformed)?;
    if bytes.len() > ledger::MAX_LEDGER_BYTES {
        return Err(BrokerError::Execution(
            "Python read ledger exceeds its size limit".into(),
        ));
    }
    run_owned(
        roots,
        cache_root,
        code,
        timeout_seconds,
        cancel,
        None,
        Some(Round {
            bytes,
            writeback,
            sealed: false,
            queue_limit: None,
            on_file_exposure,
        }),
    )
    .await
}

/// One check round: empty workspace, scratch only, and a queue wait the caller caps.
pub(crate) async fn execute_sealed(
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
    ledger: &ledger::RunLedger,
    queue_limit: std::time::Duration,
) -> Result<Value, BrokerError> {
    let bytes = serde_json::to_vec(ledger).map_err(|_| BrokerError::Malformed)?;
    if bytes.len() > ledger::MAX_LEDGER_BYTES {
        return Err(BrokerError::Execution(
            "Python read ledger exceeds its size limit".into(),
        ));
    }
    let (_folder, roots) = ledger::empty_roots()?;
    run_owned(
        &roots,
        cache_root,
        code,
        timeout_seconds,
        cancel,
        None,
        Some(Round {
            bytes,
            writeback: RoundWriteback::Disabled,
            sealed: true,
            queue_limit: Some(queue_limit),
            on_file_exposure: None,
        }),
    )
    .await
}

struct Round {
    bytes: Vec<u8>,
    writeback: RoundWriteback,
    /// No workspace files and no writable workspace directory.
    sealed: bool,
    /// How long to wait for the one worker. None uses the call's own timeout.
    queue_limit: Option<std::time::Duration>,
    on_file_exposure: Option<Box<dyn FnOnce() + Send>>,
}

/// A broker disconnect may drop its request future. Keep the snapshot owned
/// until kill/reap and copy-back finish, and cancel when the caller disappears.
async fn run_owned(
    roots: &NativeRoots,
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
    started: Option<tokio::sync::oneshot::Sender<PathBuf>>,
    round: Option<Round>,
) -> Result<Value, BrokerError> {
    struct CancelOnDrop(tokio::sync::watch::Sender<bool>);
    impl Drop for CancelOnDrop {
        fn drop(&mut self) {
            self.0.send_replace(true);
        }
    }
    let (sender, receiver) = tokio::sync::watch::channel(false);
    let _caller = CancelOnDrop(sender);
    let (roots, cache_root, code) = (roots.clone(), cache_root.to_path_buf(), code.to_owned());
    tokio::spawn(async move {
        let disconnected = SearchCancel::from_watch(receiver);
        let wait = round
            .as_ref()
            .and_then(|round| round.queue_limit)
            .unwrap_or_else(|| queue_wait(&cache_root, timeout_seconds));
        // Bound total compiler/guest RSS for the app, not just each wasm
        // memory. A queued call owns no snapshot and can still be cancelled.
        let _permit = tokio::select! {
            permit = WORKERS.acquire() => permit.map_err(|_| BrokerError::Execution("Python execution is unavailable".into()))?,
            _ = cancel.cancelled() => return Err(BrokerError::Execution("Python execution was cancelled".into())),
            _ = disconnected.cancelled() => return Err(BrokerError::Execution("Python execution was cancelled".into())),
            _ = tokio::time::sleep(wait) => return Err(BrokerError::PythonWorkerBusy),
        };
        drive(
            &roots,
            &cache_root,
            &code,
            timeout_seconds,
            cancel,
            disconnected,
            started,
            round,
        )
        .await
    })
    .await
    .map_err(|_| BrokerError::Execution("Python execution failed".into()))?
}

/// How long a call may wait for the one worker slot: its own timeout, plus
/// the compile bound while this build has not compiled here, because the call
/// ahead of it may be that compile.
fn queue_wait(cache_root: &Path, timeout_seconds: u64) -> std::time::Duration {
    #[cfg(any(unix, windows))]
    {
        let identity = worker_path()
            .zip(runtime_dir())
            .and_then(|(worker, runtime)| compiled_identity(&worker, &runtime));
        PythonCache::at(cache_root).wall_clock(identity.as_deref(), timeout_seconds)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = cache_root;
        std::time::Duration::from_secs(timeout_seconds)
    }
}

#[cfg(any(unix, windows))]
#[allow(clippy::too_many_arguments)]
async fn drive(
    roots: &NativeRoots,
    cache_root: &Path,
    code: &str,
    timeout_seconds: u64,
    cancel: SearchCancel,
    disconnected: SearchCancel,
    started: Option<tokio::sync::oneshot::Sender<PathBuf>>,
    mut round: Option<Round>,
) -> Result<Value, BrokerError> {
    validate_code(code, timeout_seconds)?;
    let sealed = round.as_ref().is_some_and(|round| round.sealed);
    let mut secrets = if sealed {
        Vec::new()
    } else {
        host_secrets(roots)
    };
    let runtime = runtime_dir()
        .ok_or_else(|| BrokerError::Execution("Python runtime is unavailable".into()))?;
    let worker = worker_path()
        .ok_or_else(|| BrokerError::Execution("Python runtime is unavailable".into()))?;
    let roots = roots.clone();
    let mut prepared = if sealed {
        #[cfg(unix)]
        {
            snapshot::prepare_sealed().map_err(BrokerError::from)?
        }
        #[cfg(windows)]
        {
            let fallback = cache_root.to_path_buf();
            tokio::task::spawn_blocking(move || snapshot::prepare_sealed_with_fallback(&fallback))
                .await
                .map_err(|_| BrokerError::Execution("Python execution failed".into()))??
        }
    } else {
        #[cfg(windows)]
        let (runtime_dir, worker_path, fallback) =
            (runtime.clone(), worker.clone(), cache_root.to_path_buf());
        tokio::task::spawn_blocking(move || {
            #[cfg(unix)]
            return snapshot::prepare(&roots);
            #[cfg(windows)]
            return snapshot::prepare_with_fallback(&roots, &runtime_dir, &worker_path, &fallback);
        })
        .await
        .map_err(|_| BrokerError::Execution("Python execution failed".into()))??
    };
    let snapshot = prepared.snapshot_dir().to_path_buf();
    if let Some(started) = started {
        let _ = started.send(snapshot.clone());
    }
    let cache_root = cache_root.to_path_buf();
    let cache = tokio::task::spawn_blocking(move || PythonCache::prepare(&cache_root))
        .await
        .map_err(|_| BrokerError::Execution("Python execution failed".into()))??;
    let identity = compiled_identity(&worker, &runtime);
    let wall = cache.wall_clock(identity.as_deref(), timeout_seconds);
    secrets.extend([
        snapshot.clone(),
        cache.root.clone(),
        runtime.clone(),
        worker.clone(),
    ]);
    let launch = match &round {
        Some(round) => {
            let scratch = snapshot.join("scratch");
            let stage = |name: &str, bytes: &[u8]| -> Result<(), BrokerError> {
                use std::io::Write;
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                options
                    .open(scratch.join(name))
                    .and_then(|mut file| file.write_all(bytes))
                    .map_err(|_| BrokerError::Execution("Python inputs could not be staged".into()))
            };
            stage(".loupist-code.py", code.as_bytes())?;
            stage(".loupist-ledger.json", &round.bytes)?;
            ledger::BOOTSTRAP
        }
        None => code,
    };
    let request = WorkerRequest {
        code: launch.to_owned(),
        timeout_seconds,
        runtime,
        cache: cache.compiled.clone(),
        snapshot: snapshot.clone(),
        writable: prepared.writable_names().to_vec(),
    };
    let omitted = prepared.omitted_count;
    let omitted_paths = prepared.omitted.clone();
    let scan_truncated = prepared.scan_truncated;
    let untrusted_inputs = prepared.untrusted_inputs;
    if prepared.has_file_inputs {
        // The worker can relay any file in this snapshot through its output.
        if let Some(admit) = round
            .as_mut()
            .and_then(|round| round.on_file_exposure.take())
        {
            admit();
        }
    }
    let outcome = supervise_worker(&worker, &request, wall, cancel, disconnected).await;
    if let (Ok(outcome), Some(identity)) = (&outcome, &identity) {
        // A worker that ended on its own got past compilation and saved it.
        if outcome.exited_itself {
            cache.mark_compiled(identity);
        }
    }
    let outcome = outcome?;
    // A stopped worker may leave a partial protocol file. Its writes are
    // still eligible for copy-back, and only a completed round can replay.
    let completed = outcome.status == "completed";
    let pending = if completed && round.is_some() {
        read_requests(&snapshot.join("scratch/.loupist-requests.json"))?
    } else {
        None
    };
    let verdict = round
        .as_ref()
        .filter(|round| round.sealed && completed && pending.is_none())
        .and_then(|_| read_json_file(&snapshot.join("scratch/.loupist-verdict.json")).ok())
        .flatten();
    let failure = round
        .as_ref()
        .filter(|round| round.sealed && outcome.status == "failed" && outcome.exited_itself)
        .and_then(|_| read_json_file(&snapshot.join("scratch/.loupist-failure.json")).ok())
        .flatten();
    let writeback = round.map_or(
        RoundWriteback::Allowed {
            untrusted_inputs: false,
        },
        |round| round.writeback,
    );
    let report = match writeback {
        RoundWriteback::Allowed { untrusted_inputs } if pending.is_none() => {
            prepared.untrusted_inputs |= untrusted_inputs;
            tokio::task::spawn_blocking(move || prepared.writeback())
                .await
                .map_err(|_| BrokerError::Execution("Python execution failed".into()))??
        }
        _ => snapshot::WriteReport::default(),
    };
    let mut result = result_value(
        &outcome,
        &report,
        omitted,
        &omitted_paths,
        scan_truncated,
        &secret_text(&secrets),
    );
    result["untrusted_input"] = json!(untrusted_inputs);
    if let Some(verdict) = verdict {
        result["check_verdict"] = verdict;
    }
    if let Some(failure) = failure {
        result["check_failure"] = failure;
    }
    if let Some(pending) = pending {
        result["_python_pending"] = pending;
    }
    Ok(result)
}

#[cfg(not(any(unix, windows)))]
#[allow(clippy::too_many_arguments)]
async fn drive(
    _roots: &NativeRoots,
    _cache_root: &Path,
    _code: &str,
    _timeout_seconds: u64,
    _cancel: SearchCancel,
    _disconnected: SearchCancel,
    _started: Option<tokio::sync::oneshot::Sender<PathBuf>>,
    _round: Option<Round>,
) -> Result<Value, BrokerError> {
    Err(BrokerError::Execution(
        "Python execution is unavailable".into(),
    ))
}

#[cfg(any(unix, windows))]
fn read_json_file(path: &Path) -> Result<Option<Value>, BrokerError> {
    let invalid = || BrokerError::Execution("Python produced an invalid result".into());
    let Some(bytes) = read_worker_file(path, 64 * 1024, invalid)? else {
        return Ok(None);
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid())
}

#[cfg(any(unix, windows))]
fn read_requests(path: &Path) -> Result<Option<Value>, BrokerError> {
    let invalid = || BrokerError::Execution("Python produced an invalid read request".into());
    let Some(bytes) = read_worker_file(path, ledger::MAX_REQUEST_BYTES as u64, invalid)? else {
        return Ok(None);
    };
    let calls = serde_json::from_slice::<Vec<ledger::ReadCall>>(&bytes).map_err(|_| invalid())?;
    if calls.is_empty() || calls.len() > ledger::MAX_CALLS || calls.iter().any(|call| !call.valid())
    {
        return Err(invalid());
    }
    Ok(Some(serde_json::to_value(calls).map_err(|_| invalid())?))
}

#[cfg(any(unix, windows))]
fn read_worker_file(
    path: &Path,
    max_bytes: u64,
    invalid: impl Fn() -> BrokerError,
) -> Result<Option<Vec<u8>>, BrokerError> {
    use crate::fs::artifact_trust::read_private_regular_file_bounded;
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(invalid()),
        Ok(_) => {}
    }
    read_private_regular_file_bounded(path, max_bytes)
        .map(Some)
        .map_err(|_| invalid())
}

fn host_secrets(roots: &NativeRoots) -> Vec<PathBuf> {
    let mut secrets = vec![
        roots.workspace.clone(),
        roots.attachments.clone(),
        roots.scratch.clone(),
        roots.app_data.clone(),
        roots.loupist_data.clone(),
        roots.global.clone(),
    ];
    if let Some(home) = &roots.home {
        secrets.push(home.clone());
    }
    secrets
}

fn secret_text(paths: &[PathBuf]) -> Vec<String> {
    paths
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .filter(|path| path.len() > 3)
        .collect()
}

#[derive(Serialize)]
struct WorkerRequest {
    code: String,
    timeout_seconds: u64,
    runtime: PathBuf,
    cache: PathBuf,
    snapshot: PathBuf,
    writable: Vec<String>,
}

struct WorkerOutcome {
    status: &'static str,
    /// The worker ended by itself, so it compiled (or loaded) the runtime;
    /// the host did not kill it.
    exited_itself: bool,
    exit_code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
    stderr_truncated: bool,
}

#[cfg(any(unix, windows))]
fn result_value(
    outcome: &WorkerOutcome,
    report: &snapshot::WriteReport,
    omitted: usize,
    omitted_paths: &[String],
    scan_truncated: bool,
    secrets: &[String],
) -> Value {
    let mut stderr = redact(&outcome.stderr, secrets);
    for notice in [
        report
            .truncated
            .then_some("Some workspace changes were not copied back.\n"),
        (omitted > 0).then_some(
            "Some files or folders were left out of the snapshot because of its limits.\n",
        ),
    ]
    .into_iter()
    .flatten()
    {
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str(notice);
    }
    json!({
        "status": outcome.status,
        "exit_code": outcome.exit_code,
        "stdout": redact(&outcome.stdout, secrets),
        "stderr": stderr,
        "stdout_truncated": outcome.stdout_truncated,
        "stderr_truncated": outcome.stderr_truncated,
        "snapshot_omitted_count": omitted,
        "snapshot_omitted_paths": omitted_paths.iter().take(8).collect::<Vec<_>>(),
        "snapshot_scan_truncated": scan_truncated,
        "changed_files": report.changed,
        "conflicts": report.conflicts.iter().map(|conflict| json!({
            "path": conflict.path,
            "reason": conflict.reason,
        })).collect::<Vec<_>>(),
        "artifacts": report.artifacts.iter().map(|artifact| json!({
            "path": artifact.path,
            "kind": artifact.kind,
            "media_type": artifact.media_type,
            "bytes": artifact.bytes,
            "created": artifact.created,
        })).collect::<Vec<_>>(),
    })
}

#[cfg(any(unix, windows))]
fn redact(bytes: &[u8], secrets: &[String]) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    let mut secrets = secrets.iter().collect::<Vec<_>>();
    secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    for secret in secrets {
        text = text.replace(secret.as_str(), "[path]");
    }
    text
}

/// `python-cache/` under a cache root: Wasmtime's compiled-module cache in
/// `compiled/`, and `compiled.id`, naming the worker and runtime whose
/// compilation finished there. The guest sees neither.
#[cfg(any(unix, windows))]
struct PythonCache {
    root: PathBuf,
    compiled: PathBuf,
    marker: PathBuf,
    #[cfg(windows)]
    _directories: Vec<std::fs::File>,
}

#[cfg(any(unix, windows))]
impl PythonCache {
    fn at(cache_root: &Path) -> Self {
        let root = cache_root.join("python-cache");
        Self {
            compiled: root.join("compiled"),
            marker: root.join("compiled.id"),
            root,
            #[cfg(windows)]
            _directories: Vec::new(),
        }
    }

    fn prepare(cache_root: &Path) -> Result<Self, BrokerError> {
        let cache = Self::at(cache_root);
        let failed = |_| BrokerError::Execution("Python execution failed".into());
        #[cfg(unix)]
        for path in [&cache.root, &cache.compiled] {
            crate::fs::artifact_trust::ensure_private_directory(path).map_err(failed)?;
        }
        #[cfg(windows)]
        let cache = Self {
            _directories: windows_runtime::prepare_cache(&cache.root, &cache.compiled)
                .map_err(failed)?,
            ..cache
        };
        Ok(cache)
    }

    fn is_compiled(&self, identity: &str) -> bool {
        crate::fs::artifact_trust::read_private_regular_file_bounded(&self.marker, 256)
            .is_ok_and(|saved| saved == identity.as_bytes())
    }

    fn mark_compiled(&self, identity: &str) {
        use std::io::Write;
        if self.is_compiled(identity) {
            return;
        }
        if let Ok(mut staged) = tempfile::NamedTempFile::new_in(&self.root) {
            if staged.write_all(identity.as_bytes()).is_ok() {
                let _ = staged.persist(&self.marker);
            }
        }
    }

    /// The host's wall clock for one call: its own timeout, plus the compile
    /// bound until this worker and runtime have compiled here once.
    fn wall_clock(&self, identity: Option<&str>, timeout_seconds: u64) -> std::time::Duration {
        let compile = match identity {
            Some(identity) if self.is_compiled(identity) => 0,
            _ => COLD_COMPILE_SECONDS,
        };
        std::time::Duration::from_secs(timeout_seconds + compile)
    }
}

/// Size and modification time of the worker and the module it compiles; a
/// new build changes them and compiles again.
#[cfg(any(unix, windows))]
fn compiled_identity(worker: &Path, runtime: &Path) -> Option<String> {
    let stamp = |path: &Path| -> Option<String> {
        let metadata = std::fs::metadata(path).ok()?;
        let modified = metadata
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        Some(format!("{}:{}", metadata.len(), modified.as_nanos()))
    };
    Some(format!(
        "{}|{}",
        stamp(worker)?,
        stamp(&runtime.join("python-snapshot.wasm"))?
    ))
}

pub(crate) fn runtime_dir() -> Option<PathBuf> {
    #[cfg(all(
        debug_assertions,
        any(not(windows), all(dev, not(feature = "windows-qa")))
    ))]
    {
        if let Some(path) = env_dir("LOUPIST_PYTHON_RUNTIME") {
            return Some(path);
        }
        let staged = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/python-runtime");
        if runtime_ready(&staged) {
            return Some(staged);
        }
    }
    let exe = crate::fs::artifact_trust::app_executable().ok()?;
    let parent = exe.parent()?;
    #[cfg(windows)]
    {
        let installed = parent.join("python-runtime");
        runtime_ready(&installed).then_some(installed)
    }
    #[cfg(not(windows))]
    [
        parent.join("python-runtime"),
        parent.join("../Resources/python-runtime"),
    ]
    .into_iter()
    .find(|path| runtime_ready(path))
}

#[cfg(all(
    debug_assertions,
    any(not(windows), all(dev, not(feature = "windows-qa")))
))]
fn env_dir(name: &str) -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os(name)?);
    runtime_ready(&path).then_some(path)
}

fn runtime_ready(path: &Path) -> bool {
    path.join("python-snapshot.wasm").is_file()
        && path.join("lib").is_dir()
        && path.join("mpl-data").is_dir()
}

pub(crate) fn worker_path() -> Option<PathBuf> {
    #[cfg(windows)]
    const NAME: &str = windows_runtime::WORKER_NAME;
    #[cfg(not(windows))]
    const NAME: &str = "loupist-python-worker";
    #[cfg(all(
        debug_assertions,
        any(not(windows), all(dev, not(feature = "windows-qa")))
    ))]
    {
        if let Some(path) = std::env::var_os("LOUPIST_PYTHON_WORKER") {
            let path = PathBuf::from(path);
            if path.is_file() {
                return Some(path);
            }
        }
        let built = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../python-worker/target/release")
            .join(NAME);
        if built.is_file() {
            return Some(built);
        }
    }
    runtime_dir().and_then(|dir| {
        let staged = dir.join(NAME);
        staged.is_file().then_some(staged)
    })
}

/// Returns the set of distinct entry names that share a case-folded form with
/// another distinct name in the same directory.
#[cfg(any(windows, test))]
pub(in crate::python_run) fn detect_case_collisions<'a, I>(
    names: I,
) -> std::collections::BTreeSet<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut by_folded: std::collections::BTreeMap<String, Vec<&'a str>> =
        std::collections::BTreeMap::new();
    for name in names {
        by_folded.entry(name.to_lowercase()).or_default().push(name);
    }
    let mut collisions = std::collections::BTreeSet::new();
    for group in by_folded.into_values() {
        let unique: std::collections::BTreeSet<&str> = group.into_iter().collect();
        if unique.len() > 1 {
            collisions.extend(unique.into_iter().map(str::to_owned));
        }
    }
    collisions
}

/// Applies `requested_case_sensitive` to an empty directory and verifies the
/// resulting state from `query_flag`. Unsupported-OS errors fall back to `false`
/// unless an explicitly case-insensitive request leaves the directory
/// case-sensitive, in which case the failure is returned so inheritance cannot
/// silently override an explicit `false`.
#[cfg(any(windows, test))]
pub(in crate::python_run) fn apply_directory_case_sensitivity_with<Set, Query, IsUnsupported>(
    requested_case_sensitive: bool,
    set_flag: Set,
    query_flag: Query,
    is_unsupported: IsUnsupported,
) -> std::io::Result<bool>
where
    Set: FnOnce(bool) -> std::io::Result<()>,
    Query: FnOnce() -> std::io::Result<bool>,
    IsUnsupported: Fn(&std::io::Error) -> bool,
{
    let set_err = set_flag(requested_case_sensitive).err();
    if let Some(ref err) = set_err {
        if !is_unsupported(err) {
            return Err(std::io::Error::new(err.kind(), err.to_string()));
        }
    }
    let actual = match query_flag() {
        Ok(actual) => actual,
        Err(err) if is_unsupported(&err) && (!requested_case_sensitive || set_err.is_some()) => {
            return Ok(false);
        }
        Err(err) => return Err(err),
    };
    if !requested_case_sensitive && actual {
        return Err(set_err.unwrap_or_else(|| {
            std::io::Error::other(
                "directory remained case-sensitive after clearing case sensitivity",
            )
        }));
    }
    Ok(actual)
}

#[cfg(test)]
mod case_collision_tests {
    use std::io;

    use super::{apply_directory_case_sensitivity_with, detect_case_collisions};

    #[test]
    fn case_collision_detector_flags_only_distinct_case_siblings() {
        assert!(detect_case_collisions(["report.csv", "summary.md", "report.csv"]).is_empty());
        let collisions =
            detect_case_collisions(["report.csv", "Report.csv", "SUMMARY.md", "notes.txt"]);
        assert_eq!(collisions.len(), 2);
        assert!(collisions.contains("report.csv"));
        assert!(collisions.contains("Report.csv"));
        assert!(!collisions.contains("SUMMARY.md"));
    }

    #[test]
    fn apply_directory_case_sensitivity_handles_both_inheritance_directions() {
        use std::cell::Cell;

        let is_unsupported = |err: &io::Error| {
            matches!(
                err.kind(),
                io::ErrorKind::Unsupported | io::ErrorKind::PermissionDenied
            )
        };

        // Case-insensitive parent -> explicitly case-sensitive child.
        let inherited = Cell::new(false);
        let actual = apply_directory_case_sensitivity_with(
            true,
            |enable| {
                inherited.set(enable);
                Ok(())
            },
            || Ok(inherited.get()),
            is_unsupported,
        )
        .unwrap();
        assert!(actual);

        // Case-sensitive parent -> explicitly case-insensitive child clears flag.
        let inherited = Cell::new(true);
        let actual = apply_directory_case_sensitivity_with(
            false,
            |enable| {
                inherited.set(enable);
                Ok(())
            },
            || Ok(inherited.get()),
            is_unsupported,
        )
        .unwrap();
        assert!(!actual);

        // Case-sensitive parent -> clearing to false fails closed when still CS.
        let err = apply_directory_case_sensitivity_with(
            false,
            |_| Err(io::Error::from(io::ErrorKind::Unsupported)),
            || Ok(true),
            is_unsupported,
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Unsupported);

        let err =
            apply_directory_case_sensitivity_with(false, |_| Ok(()), || Ok(true), is_unsupported)
                .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Other);

        // Unsupported host volume falls back to false for both true and false requests.
        assert!(!apply_directory_case_sensitivity_with(
            true,
            |_| Err(io::Error::from(io::ErrorKind::Unsupported)),
            || Err(io::Error::from(io::ErrorKind::Unsupported)),
            is_unsupported,
        )
        .unwrap());
        assert!(!apply_directory_case_sensitivity_with(
            false,
            |_| Err(io::Error::from(io::ErrorKind::Unsupported)),
            || Err(io::Error::from(io::ErrorKind::Unsupported)),
            is_unsupported,
        )
        .unwrap());

        // Unexpected I/O errors propagate instead of falling back.
        let err = apply_directory_case_sensitivity_with(
            false,
            |_| Err(io::Error::new(io::ErrorKind::BrokenPipe, "boom")),
            || Ok(false),
            is_unsupported,
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
    }
}
