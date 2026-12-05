//! Offline protocol check for the pinned Google client. The disposable profile
//! has no access to the user's account or Chat workspace.
use super::{acp, control::copy_verified, OfficialClient};
use crate::process_lease::{
    OwnedProcessGroup, ProcessGroupTermination, ProcessKind, ProcessLeaseError,
};
use std::{io, os::unix::fs::PermissionsExt, path::Path, process::Stdio, time::Duration};
use tokio::{io::BufReader, process::Command};

pub(super) async fn check(installed: &Path, leases: &Path) -> io::Result<()> {
    let installed = installed.to_owned();
    let (temp, executable, run) = tokio::task::spawn_blocking(move || -> io::Result<_> {
        let temp = tempfile::tempdir()?;
        let parent = temp.path().canonicalize()?;
        let executable = parent.join("client");
        let run = parent.join("run");
        let output = std::fs::File::create_new(&executable)?;
        copy_verified(OfficialClient::Agy, &installed, output).map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidData {
                io::Error::from(io::ErrorKind::Unsupported)
            } else {
                error
            }
        })?;
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o500))?;
        std::fs::create_dir_all(run.join("work"))?;
        acp::initialize_profile(&run.join(".gemini"))?;
        Ok((temp, executable, run))
    })
    .await
    .map_err(io::Error::other)??;
    let mut command = Command::new("/usr/bin/sandbox-exec");
    command
        .arg("-D")
        .arg(format!("CLIENT={}", executable.display()))
        .arg("-D")
        .arg(format!("RUNDIR={}", run.display()))
        .args(["-p", include_str!("macos-offline.sb")])
        .arg(&executable)
        .args([
            "acp",
            "--disable-telemetry",
            "--include-default-customizations=false",
            "--sandbox",
            "--agent",
            "loupist-chat",
            "--gemini-dir",
        ])
        .arg(run.join(".gemini"))
        .env_clear()
        .env("HOME", &run)
        .env("TMPDIR", &run)
        .env("AGY_DISABLE_UPDATES", "1")
        .current_dir(run.join("work"))
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let (mut child, group) = OwnedProcessGroup::spawn(&mut command)?;
    let pid = child.id().ok_or_else(super::control::invalid)? as i32;
    // sandbox-exec replaces itself. Verify the final process, in the group
    // owned since spawn, before giving it either of the two control requests.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        match group.register_lease(leases, ProcessKind::OfficialClient, &executable) {
            Ok(()) => break,
            Err(ProcessLeaseError::IdentityMismatch) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(error) => return Err(io::Error::other(error)),
        }
    }
    let result = tokio::time::timeout(Duration::from_secs(12), async {
        let reader = BufReader::new(child.stdout.take().ok_or_else(super::control::invalid)?);
        let writer = child.stdin.take().ok_or_else(super::control::invalid)?;
        let mut client = acp::Acp::new(reader, writer);
        client.initialize().await?;
        client.check_disconnected(&run.join("work")).await?;
        drop(client);
        if !child.wait().await?.success() {
            return Err(super::control::invalid());
        }
        Ok(())
    })
    .await
    .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))
    .and_then(|result| result);
    if result.is_err() {
        group.kill().map_err(io::Error::other)?;
        child.wait().await?;
    }
    if !matches!(
        crate::process_lease::confirm_process_group_exit(pid, Duration::from_secs(3)).await,
        ProcessGroupTermination::Confirmed
    ) {
        return Err(io::Error::other("Google client did not stop"));
    }
    group.disarm();
    group.complete().map_err(io::Error::other)?;
    temp.close()?;
    result
}
