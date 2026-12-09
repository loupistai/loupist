//! Offline protocol check for the verified Google client. The disposable profile
//! has no access to the user's account or Chat workspace.
use super::{
    acp,
    control::{
        stage_verified_macos_agy, unsupported_client_error, verify_live_macos_agy_pid,
        VerifiedStagedBinary,
    },
};
use crate::process_lease::{OwnedProcessGroup, ProcessKind, ProcessLeaseError};
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::process::Command;

struct StagedAgy {
    dir: tempfile::TempDir,
    binary: VerifiedStagedBinary,
}

async fn stage_binary(installed: &Path) -> io::Result<StagedAgy> {
    let installed = installed.to_owned();
    tokio::task::spawn_blocking(move || -> io::Result<StagedAgy> {
        let dir = crate::fs::artifact_trust::private_temporary_directory("loupist-agy-")
            .map_err(io::Error::other)?;
        let parent = dir.path().canonicalize()?;
        let executable = parent.join("client");
        let binary = stage_verified_macos_agy(&installed, &executable).map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidData {
                unsupported_client_error()
            } else {
                error
            }
        })?;
        Ok(StagedAgy { dir, binary })
    })
    .await
    .map_err(io::Error::other)?
}

async fn spawn_staged(
    verified: &VerifiedStagedBinary,
    run_temp: tempfile::TempDir,
    pinned: Option<std::fs::File>,
    leases: &Path,
    account_root: Option<&Path>,
    login: bool,
    mcp_socket: Option<&Path>,
) -> io::Result<super::google::Process> {
    let online = account_root.is_some();
    let account_root = account_root.map(Path::to_owned);
    let run_parent = run_temp.path().canonicalize()?;
    let (run, profile) = tokio::task::spawn_blocking(move || -> io::Result<_> {
        let run = run_parent.join("run");
        std::fs::create_dir_all(run.join("work"))?;
        let profile = if let Some(root) = &account_root {
            personal_profile(root)?
        } else {
            let profile = run.join(".gemini");
            acp::initialize_profile(&profile)?;
            profile
        };
        Ok((run, profile))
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
    if let Some(sock) = mcp_socket {
        let canonical = sock.canonicalize().unwrap_or_else(|_| sock.to_path_buf());
        command
            .arg("-D")
            .arg(format!("MCP_SOCK={}", canonical.display()));
    }
    command
        .arg("-D")
        .arg(format!("CLIENT={}", verified.path.display()))
        .arg("-D")
        .arg(format!("RUNDIR={}", run.display()))
        .args(["-p", policy.as_str()])
        .arg(&verified.path)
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

    // sandbox-exec replaces itself. Wait until the live child matches the
    // pre-verified open-file `(dev, ino, path_sha256)`, then cryptographically
    // verify the running PID's Apple Developer ID signature and exact kernel
    // CDHash via Security.framework before registering the lease or sending any
    // bytes on stdin.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        match group.register_verified_lease(
            leases,
            ProcessKind::OfficialClient,
            &verified.identity,
            |live_pid| {
                verify_live_macos_agy_pid(live_pid, &verified.cdhash)
                    .map_err(|_| ProcessLeaseError::VerificationFailed)
            },
        ) {
            Ok(()) => break,
            Err(ProcessLeaseError::IdentityMismatch) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(ProcessLeaseError::VerificationFailed | ProcessLeaseError::IdentityMismatch) => {
                let _ = group.kill();
                return Err(unsupported_client_error());
            }
            Err(error) => {
                let _ = group.kill();
                return Err(io::Error::other(error));
            }
        }
    }
    Ok(super::google::Process {
        child,
        group,
        files: run_temp,
        _pinned_executable: pinned,
        workspace: run.join("work"),
    })
}

async fn spawn(
    installed: &Path,
    leases: &Path,
    account_root: Option<&Path>,
    login: bool,
    mcp_socket: Option<&Path>,
) -> io::Result<super::google::Process> {
    let staged = stage_binary(installed).await?;
    let pinned = staged.binary.pinned.try_clone()?;
    spawn_staged(
        &staged.binary,
        staged.dir,
        Some(pinned),
        leases,
        account_root,
        login,
        mcp_socket,
    )
    .await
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
    for (name, expected, legacy_v1) in [
        (
            "config/agents/loupist-chat/agent.md",
            include_bytes!("antigravity-agent.md").as_slice(),
            super::acp::LEGACY_V1_AGENT_MD,
        ),
        (
            "antigravity-cli/settings.json",
            include_bytes!("antigravity-settings.json").as_slice(),
            super::acp::LEGACY_V1_SETTINGS_JSON,
        ),
    ] {
        use std::os::unix::fs::MetadataExt;
        let path = profile.join(name);
        if path.canonicalize()? != path {
            return Err(super::control::invalid());
        }
        let f = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)?;
        let meta = f.metadata()?;
        if !meta.is_file() {
            return Err(super::control::invalid());
        }
        let max_len = expected.len().max(legacy_v1.len()) as u64 + 1;
        let mut bytes = Vec::new();
        (&f).take(max_len).read_to_end(&mut bytes)?;
        if bytes == legacy_v1 {
            use std::io::Write;
            let parent = path.parent().ok_or_else(super::control::invalid)?;
            let mut staged = tempfile::NamedTempFile::new_in(parent)?;
            staged.write_all(expected)?;
            staged.as_file().sync_all()?;
            let current = std::fs::symlink_metadata(&path)?;
            if current.dev() != meta.dev()
                || current.ino() != meta.ino()
                || path.canonicalize()? != path
            {
                return Err(super::control::invalid());
            }
            staged.persist(&path)?;
            std::fs::File::open(parent)?.sync_all()?;
            let verified = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)?;
            let vmeta = verified.metadata()?;
            if !vmeta.is_file() || path.canonicalize()? != path {
                return Err(super::control::invalid());
            }
            let mut reread = Vec::new();
            verified
                .take(expected.len() as u64 + 1)
                .read_to_end(&mut reread)?;
            if reread != expected {
                return Err(super::control::invalid());
            }
        } else if bytes != expected {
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
    mcp_socket: Option<&Path>,
) -> io::Result<super::google::Process> {
    spawn(installed, leases, Some(root), login, mcp_socket).await
}

pub(super) async fn check(installed: &Path, leases: &Path) -> io::Result<()> {
    // Stage and verify once, keeping the verified FD pinned across a single
    // retry if macOS Seatbelt hits its transient first-vnode `network-bind
    // local:*:0` denial on `(local ip "localhost:*")`.
    let staged = stage_binary(installed).await?;
    for attempt in 0..3 {
        let run_temp = crate::fs::artifact_trust::private_temporary_directory("loupist-agy-run-")
            .map_err(io::Error::other)?;
        let process =
            spawn_staged(&staged.binary, run_temp, None, leases, None, false, None).await?;
        match super::google::check_offline(process).await {
            Ok(()) => return Ok(()),
            Err(error) if attempt < 2 && acp::is_transient_loopback_bind(&error) => continue,
            Err(error) => return Err(error),
        }
    }
    unreachable!("bounded macOS offline check always returns")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personal_profile_migrates_v1_policy_to_v2_and_rejects_tampered_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = tmp.path().canonicalize().unwrap();
        let root = canonical.join("google-profile");
        std::fs::create_dir_all(&root).unwrap();
        let vendor = root.join("vendor");
        std::fs::create_dir_all(vendor.join("config/agents/loupist-chat")).unwrap();
        std::fs::create_dir_all(vendor.join("antigravity-cli")).unwrap();
        let agent_path = vendor.join("config/agents/loupist-chat/agent.md");
        let settings_path = vendor.join("antigravity-cli/settings.json");

        std::fs::write(&agent_path, super::super::acp::LEGACY_V1_AGENT_MD).unwrap();
        std::fs::write(&settings_path, super::super::acp::LEGACY_V1_SETTINGS_JSON).unwrap();

        use std::io::Read;
        let mut old_settings = std::fs::File::open(&settings_path).unwrap();
        let opened = personal_profile(&root).unwrap();
        assert_eq!(opened, vendor);
        let mut retained = Vec::new();
        old_settings.read_to_end(&mut retained).unwrap();
        assert_eq!(retained, super::super::acp::LEGACY_V1_SETTINGS_JSON);
        assert_eq!(
            std::fs::read(&agent_path).unwrap(),
            include_bytes!("antigravity-agent.md").as_slice()
        );
        assert_eq!(
            std::fs::read(&settings_path).unwrap(),
            include_bytes!("antigravity-settings.json").as_slice()
        );

        // Tampered settings bytes must fail closed and never be overwritten.
        let tampered = b"{\"permissions\":{\"allow\":[\"command(*)\"]}}\n";
        std::fs::write(&settings_path, tampered).unwrap();
        assert!(personal_profile(&root).is_err());
        assert_eq!(std::fs::read(&settings_path).unwrap(), tampered);
    }
}
