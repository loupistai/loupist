use std::{path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Notify,
};

use crate::{broker::BrokerError, web::SearchCancel};

use super::{WorkerOutcome, WorkerRequest, OUTPUT_BYTES};

enum Stop {
    Exit,
    Cancel,
    Timeout,
    Output,
    Failed,
}

pub(super) async fn supervise_worker(
    worker: &Path,
    request: &WorkerRequest,
    wall: Duration,
    cancel: SearchCancel,
    disconnected: SearchCancel,
) -> Result<WorkerOutcome, BrokerError> {
    let bytes = serde_json::to_vec(request).map_err(|_| failed())?;
    #[cfg(windows)]
    let (_verified, private_cwd) = {
        let (worker, runtime, cache, snapshot) = (
            worker.to_path_buf(),
            request.runtime.clone(),
            request.cache.clone(),
            request.snapshot.clone(),
        );
        tokio::task::spawn_blocking(move || -> Result<_, BrokerError> {
            super::windows_runtime::verify(&worker, &runtime, &cache)
                .map_err(|_| untrusted())
                .and_then(|verified| {
                    // None of the three WASI preopens can reach this empty
                    // private directory used by the native loader.
                    super::snapshot::Staging::new_in(&snapshot)
                        .map(|cwd| (verified, cwd))
                        .map_err(|_| failed())
                })
        })
        .await
        .map_err(|_| failed())??
    };
    #[cfg(unix)]
    let working_dir = &request.snapshot;
    #[cfg(windows)]
    let working_dir = private_cwd.path();
    supervise_process(worker, working_dir, &bytes, wall, cancel, disconnected).await
}

pub(super) async fn supervise_process(
    worker: &Path,
    working_dir: &Path,
    request: &[u8],
    wall: Duration,
    cancel: SearchCancel,
    disconnected: SearchCancel,
) -> Result<WorkerOutcome, BrokerError> {
    #[cfg(unix)]
    let _verified = {
        let executable = worker.to_path_buf();
        tokio::task::spawn_blocking(move || {
            crate::fs::artifact_trust::verify_executable(&executable)
        })
        .await
        .map_err(|_| failed())?
        .map_err(|_| untrusted())?
    };

    let mut command = Command::new(worker);
    command.env_clear().current_dir(working_dir);
    supervise_command(command, request, wall, cancel, disconnected).await
}

async fn supervise_command(
    mut command: Command,
    request: &[u8],
    wall: Duration,
    cancel: SearchCancel,
    disconnected: SearchCancel,
) -> Result<WorkerOutcome, BrokerError> {
    if cancel.is_cancelled() || disconnected.is_cancelled() {
        return Ok(outcome(
            Stop::Cancel,
            1,
            (Vec::new(), false),
            (Vec::new(), false),
        ));
    }
    command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (mut child, owned) = spawn_owned(&mut command).await?;
    let mut stdin = child.stdin.take().ok_or_else(failed)?;
    let stdout = child.stdout.take().ok_or_else(failed)?;
    let stderr = child.stderr.take().ok_or_else(failed)?;
    let overflow = Arc::new(Notify::new());
    let stdout_task = tokio::spawn(read_capped(stdout, overflow.clone()));
    let stderr_task = tokio::spawn(read_capped(stderr, overflow.clone()));

    // Bound the complete process lifetime even when it stops reading stdin.
    let send = async move {
        let written = stdin.write_all(request).await;
        drop(stdin);
        match written {
            Ok(()) => std::future::pending().await,
            Err(_) => Stop::Failed,
        }
    };
    let stop = tokio::select! {
        biased;
        exited = wait_for_worker_exit(&mut child) => exited.map_or(Stop::Failed, |()| Stop::Exit),
        _ = cancel.cancelled() => Stop::Cancel,
        _ = disconnected.cancelled() => Stop::Cancel,
        _ = tokio::time::sleep(wall) => Stop::Timeout,
        _ = overflow.notified() => Stop::Output,
        stop = send => stop,
    };
    let exit_code = finish_worker(owned, &mut child, &stop).await?;
    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    if matches!(stop, Stop::Failed) {
        return Err(failed());
    }
    Ok(outcome(stop, exit_code, stdout, stderr))
}

fn failed() -> BrokerError {
    BrokerError::Execution("Python execution failed".into())
}

fn untrusted() -> BrokerError {
    BrokerError::Execution("Python runtime is untrusted".into())
}

fn outcome(
    stop: Stop,
    exit_code: i32,
    (stdout, stdout_truncated): (Vec<u8>, bool),
    (mut stderr, stderr_truncated): (Vec<u8>, bool),
) -> WorkerOutcome {
    let exited = matches!(stop, Stop::Exit);
    let (status, fallback) = match stop {
        Stop::Cancel => ("cancelled", "Python execution was cancelled"),
        Stop::Timeout => ("timed_out", "Python execution timed out"),
        Stop::Exit if exit_code == 124 => ("timed_out", "Python execution timed out"),
        Stop::Output | Stop::Exit if stdout_truncated || stderr_truncated => {
            ("failed", "Python execution exceeded an output limit")
        }
        Stop::Exit if exit_code == 0 => ("completed", ""),
        Stop::Exit if exit_code == 126 => ("failed", "Python execution exceeded a resource limit"),
        _ => ("failed", "Python execution failed"),
    };
    if stderr.is_empty() && !fallback.is_empty() {
        stderr.extend_from_slice(fallback.as_bytes());
    }
    WorkerOutcome {
        status,
        // 125 refuses the request before the runtime loads.
        exited_itself: exited && exit_code != 125,
        exit_code,
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
    }
}

async fn read_capped(mut pipe: impl AsyncRead + Unpin, overflow: Arc<Notify>) -> (Vec<u8>, bool) {
    let mut output = Vec::new();
    let mut buffer = [0u8; 8 * 1024];
    loop {
        let count = match pipe.read(&mut buffer).await {
            Ok(0) | Err(_) => return (output, false),
            Ok(count) => count,
        };
        let room = OUTPUT_BYTES.saturating_sub(output.len());
        if count > room {
            output.extend_from_slice(&buffer[..room]);
            overflow.notify_one();
            return (output, true);
        }
        output.extend_from_slice(&buffer[..count]);
    }
}

#[cfg(windows)]
use crate::process_lease::ChildProcessJob as Owned;
#[cfg(unix)]
use crate::process_lease::OwnedProcessGroup as Owned;
use tokio::process::Child;

#[cfg(unix)]
async fn spawn_owned(command: &mut Command) -> Result<(Child, Owned), BrokerError> {
    command.process_group(0);
    Owned::spawn(command).map_err(|_| failed())
}

#[cfg(windows)]
async fn spawn_owned(command: &mut Command) -> Result<(Child, Owned), BrokerError> {
    Owned::configure_single_process_command(command);
    let mut child = command.spawn().map_err(|_| failed())?;
    match Owned::assign_single_process(&child) {
        Ok(job) => Ok((child, job)),
        Err(_) => {
            let _ = child.kill().await;
            Err(failed())
        }
    }
}

#[cfg(unix)]
async fn wait_for_worker_exit(child: &mut Child) -> Result<(), BrokerError> {
    let pid = child.id().ok_or_else(failed)? as i32;
    crate::process_lease::wait_for_process_group_exit(pid)
        .await
        .map_err(|_| failed())
}

#[cfg(unix)]
async fn finish_worker(owned: Owned, child: &mut Child, stop: &Stop) -> Result<i32, BrokerError> {
    use std::os::unix::process::ExitStatusExt;

    let status = if matches!(stop, Stop::Exit) {
        owned.disarm();
        owned.complete().map_err(|_| failed())?;
        child.wait().await.map_err(|_| failed())?
    } else {
        let _ = owned.kill();
        match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(Ok(status)) => status,
            _ => {
                let _ = owned.kill();
                child.wait().await.map_err(|_| failed())?
            }
        }
    };
    Ok(status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))
        .unwrap_or(1)
        .clamp(0, 255))
}

#[cfg(windows)]
async fn wait_for_worker_exit(child: &mut Child) -> Result<(), BrokerError> {
    child.wait().await.map(|_| ()).map_err(|_| failed())
}

#[cfg(windows)]
async fn finish_worker(owned: Owned, child: &mut Child, stop: &Stop) -> Result<i32, BrokerError> {
    // Windows permits a second wait on the leader after its status was observed.
    // Confirm the job is empty before releasing the snapshot to copy-back.
    let grace = Duration::from_secs(2);
    if matches!(stop, Stop::Exit) {
        owned.wait_for_exit(grace).await.map_err(|_| failed())?;
    } else {
        // The process may have exited between selection and termination.
        let _ = owned.terminate();
        owned.wait_for_exit(grace).await.map_err(|_| failed())?;
    }
    let status = child.wait().await.map_err(|_| failed())?;
    // Windows exception statuses are DWORDs, not guest exit codes.
    Ok(status
        .code()
        .filter(|code| (0..=255).contains(code))
        .unwrap_or(1))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
        Storage::FileSystem::SYNCHRONIZE,
        System::Threading::{OpenProcess, WaitForSingleObject},
    };

    const FIXTURE_ENV: &str = "LOUPIST_TEST_PYTHON_JOB_FIXTURE";

    #[test]
    #[ignore = "child process for the cancellation test"]
    fn job_fixture() {
        if std::env::var_os(FIXTURE_ENV).is_some() {
            std::fs::write("ready", format!("{}\n", std::process::id())).unwrap();
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    #[tokio::test]
    async fn cancelling_an_active_worker_terminates_and_reaps_the_windows_job() {
        let temporary = tempfile::tempdir().unwrap();
        let ready = temporary.path().join("ready");
        let (cancel, receiver) = tokio::sync::watch::channel(false);
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .current_dir(temporary.path())
            .env_clear()
            .env(FIXTURE_ENV, "1")
            .args([
                "--ignored",
                "--exact",
                "python_run::supervise::tests::job_fixture",
            ]);
        let task = tokio::spawn(supervise_command(
            command,
            b"",
            Duration::from_secs(60),
            SearchCancel::from_watch(receiver),
            SearchCancel::never(),
        ));

        let pid = tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                if let Ok(marker) = std::fs::read_to_string(&ready) {
                    if let Some(pid) = marker.strip_suffix('\n') {
                        break pid.parse::<u32>().unwrap();
                    }
                }
                assert!(
                    !task.is_finished(),
                    "worker ended before the fixture started"
                );
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        // SAFETY: synchronize access is only used to observe the test child
        // by the PID it published after resuming inside the Job Object.
        let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
        assert!(!handle.is_null());
        // SAFETY: OpenProcess returned an independently owned valid handle.
        let process = unsafe { OwnedHandle::from_raw_handle(handle) };
        // SAFETY: process owns the handle for both observations.
        assert_eq!(
            unsafe { WaitForSingleObject(process.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
        cancel.send_replace(true);
        let outcome = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(outcome.status, "cancelled");
        assert!(!outcome.exited_itself);
        assert_eq!(
            unsafe { WaitForSingleObject(process.as_raw_handle(), 0) },
            WAIT_OBJECT_0
        );
    }
}
