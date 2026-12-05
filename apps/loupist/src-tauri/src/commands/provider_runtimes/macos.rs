//! Offline protocol check for the pinned Google client. The disposable profile
//! has no access to the user's account or Chat workspace.
use super::{acp, control::copy_verified, OfficialClient};
use crate::process_lease::{
    OwnedProcessGroup, ProcessGroupTermination, ProcessKind, ProcessLeaseError,
};
use std::{io, os::unix::fs::PermissionsExt, path::Path, process::Stdio, time::Duration};
use tokio::{io::BufReader, process::Command};

async fn spawn(
    installed: &Path,
    leases: &Path,
    account_root: Option<&Path>,
    login: bool,
) -> io::Result<super::google::Process> {
    let installed = installed.to_owned();
    let online = account_root.is_some();
    let account_root = account_root.map(Path::to_owned);
    let (temp, executable, run, profile) = tokio::task::spawn_blocking(move || -> io::Result<_> {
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
        let profile = if let Some(root) = &account_root {
            personal_profile(root)?
        } else {
            let profile = run.join(".gemini");
            acp::initialize_profile(&profile)?;
            profile
        };
        Ok((temp, executable, run, profile))
    })
    .await
    .map_err(io::Error::other)??;
    let mut command = Command::new("/usr/bin/sandbox-exec");
    let policy = if online {
        format!(
            "{}\n{}",
            include_str!("macos-offline.sb"),
            include_str!("macos-google-account.sb")
        )
    } else {
        include_str!("macos-offline.sb").to_owned()
    };
    command
        .arg("-D")
        .arg(format!("PROFILE={}", profile.display()));
    command
        .arg("-D")
        .arg(format!("CLIENT={}", executable.display()))
        .arg("-D")
        .arg(format!("RUNDIR={}", run.display()))
        .args(["-p", policy.as_str()])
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
        .arg(&profile)
        .args(["--app-data-dir", "antigravity-cli"]);
    if login {
        command.arg("--login");
    }
    command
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
    let (child, group) = OwnedProcessGroup::spawn(&mut command)?;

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
    Ok(super::google::Process {
        child,
        group,
        files: temp,
        workspace: run.join("work"),
    })
}

// Only the official client writes its account data. The host creates its policy
// in a new directory before publishing it, then checks the known policy files
// without following symlinks. It never opens a vendor credential file.
fn personal_profile(root: &Path) -> io::Result<std::path::PathBuf> {
    use std::{io::Read, os::unix::fs::OpenOptionsExt};
    crate::fs::artifact_trust::ensure_private_directory(
        root.parent().ok_or_else(super::control::invalid)?,
    )
    .map_err(io::Error::other)?;
    crate::fs::artifact_trust::ensure_private_directory(root).map_err(io::Error::other)?;
    let profile = root.join("vendor");
    if !profile.exists() {
        let staged = tempfile::tempdir_in(root)?;
        acp::initialize_profile(staged.path())?;
        std::fs::rename(staged.path(), &profile)?;
    }
    if profile.canonicalize()? != profile {
        return Err(super::control::invalid());
    }
    for (name, expected) in [
        (
            "config/agents/loupist-chat/agent.md",
            include_bytes!("antigravity-agent.md").as_slice(),
        ),
        (
            "antigravity-cli/settings.json",
            include_bytes!("antigravity-settings.json").as_slice(),
        ),
    ] {
        let path = profile.join(name);
        if path.canonicalize()? != path {
            return Err(super::control::invalid());
        }
        let f = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        if !f.metadata()?.is_file() {
            return Err(super::control::invalid());
        }
        let mut bytes = Vec::new();
        f.take(expected.len() as u64 + 1).read_to_end(&mut bytes)?;
        if bytes != expected {
            return Err(super::control::invalid());
        }
    }
    Ok(profile)
}

pub(super) async fn spawn_chat(
    installed: &Path,
    leases: &Path,
    root: &Path,
    login: bool,
) -> io::Result<super::google::Process> {
    spawn(installed, leases, Some(root), login).await
}

pub(super) async fn check(installed: &Path, leases: &Path) -> io::Result<()> {
    let super::google::Process {
        mut child,
        group,
        files: temp,
        workspace,
    } = spawn(installed, leases, None, false).await?;
    let pid = child.id().ok_or_else(super::control::invalid)? as i32;
    let result = tokio::time::timeout(Duration::from_secs(12), async {
        let reader = BufReader::new(child.stdout.take().ok_or_else(super::control::invalid)?);
        let writer = child.stdin.take().ok_or_else(super::control::invalid)?;
        let mut client = acp::Acp::new(reader, writer);
        client.initialize().await?;
        client.check_disconnected(&workspace).await?;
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
