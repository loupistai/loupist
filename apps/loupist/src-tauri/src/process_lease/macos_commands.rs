//! One-shot macOS utilities are owned until they exit. Applications opened
//! through LaunchServices belong to the system and are outside these groups.

use super::{process_group_has_exited, OwnedProcessGroup};
use std::{
    io::{self, Read},
    os::unix::process::CommandExt,
    process::{Child, Command, ExitStatus, Output, Stdio},
    time::Duration,
};

#[cfg(any(not(debug_assertions), test))]
pub(crate) fn status(command: &mut Command) -> io::Result<ExitStatus> {
    let (child, group) = OwnedProcessGroup::spawn_std(command.process_group(0))?;
    reap(child, group)
}

/// Bound the LaunchServices helper even when the browser is unresponsive.
pub(crate) fn status_with_timeout(
    command: &mut Command,
    timeout: Duration,
) -> io::Result<ExitStatus> {
    let (mut child, group) = OwnedProcessGroup::spawn_std(command.process_group(0))?;
    let deadline = std::time::Instant::now() + timeout;
    while !process_group_has_exited(child.id() as i32).map_err(io::Error::other)? {
        if std::time::Instant::now() >= deadline {
            group.kill().map_err(io::Error::other)?;
            child.wait()?;
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    group.disarm();
    child.wait()
}

pub(crate) fn output(command: &mut Command) -> io::Result<Output> {
    let (mut child, group) = OwnedProcessGroup::spawn_std(
        command
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let (stdout, stderr) = std::thread::scope(|scope| {
        let stderr = scope.spawn(move || {
            let mut bytes = Vec::new();
            stderr.read_to_end(&mut bytes).map(|_| bytes)
        });
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes)?;
        Ok::<_, io::Error>((bytes, stderr.join().expect("stderr reader")?))
    })?;
    Ok(Output {
        status: reap(child, group)?,
        stdout,
        stderr,
    })
}

/// Captures bounded stdout/stderr of a one-shot macOS utility with a hard timeout.
pub(crate) fn output_with_timeout(
    command: &mut Command,
    timeout: Duration,
    max_bytes: u64,
) -> io::Result<Output> {
    let (mut child, group) = OwnedProcessGroup::spawn_std(
        command
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )?;
    let stdout_pipe = child.stdout.take().expect("piped stdout");
    let stderr_pipe = child.stderr.take().expect("piped stderr");
    let read_capped = |pipe: std::process::ChildStdout| {
        let mut bytes = Vec::new();
        pipe.take(max_bytes).read_to_end(&mut bytes).map(|_| bytes)
    };
    let read_capped_err = |pipe: std::process::ChildStderr| {
        let mut bytes = Vec::new();
        pipe.take(max_bytes).read_to_end(&mut bytes).map(|_| bytes)
    };
    let (status, stdout, stderr) = std::thread::scope(|scope| {
        let out_handle = scope.spawn(move || read_capped(stdout_pipe));
        let err_handle = scope.spawn(move || read_capped_err(stderr_pipe));
        let deadline = std::time::Instant::now() + timeout;
        let mut timed_out = false;
        while !process_group_has_exited(child.id() as i32).map_err(io::Error::other)? {
            if std::time::Instant::now() >= deadline {
                group.kill().map_err(io::Error::other)?;
                timed_out = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        if !timed_out {
            group.disarm();
        }
        let status = child.wait()?;
        let stdout = out_handle.join().expect("stdout reader")?;
        let stderr = err_handle.join().expect("stderr reader")?;
        if timed_out {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok::<_, io::Error>((status, stdout, stderr))
    })?;
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

pub(crate) fn spawn(command: &mut Command) -> io::Result<()> {
    let (child, group) = OwnedProcessGroup::spawn_std(command.process_group(0))?;
    std::thread::Builder::new().spawn(move || {
        let _ = reap(child, group);
    })?;
    Ok(())
}

fn reap(mut child: Child, group: OwnedProcessGroup) -> io::Result<ExitStatus> {
    while !process_group_has_exited(child.id() as i32).map_err(io::Error::other)? {
        std::thread::sleep(Duration::from_millis(5));
    }
    group.disarm();
    child.wait()
}
