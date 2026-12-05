//! Compare an installed client with the exact vendor build exercised on this platform.
//! This entry point has no message, tool, credential, path or CLI argument input.
use super::{client_location, OfficialClient};
use crate::app::CommandError;
use serde::{Deserialize, Serialize};
use std::{
    io,
    path::{Path, PathBuf},
};
use tauri::Manager;

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct ClientCheckRequest {
    pub client: OfficialClient,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum ClientCheck {
    Missing,
    UnsupportedVersion,
    VerifiedVersion,
    VerifiedOfflineProtocol,
    Failed,
    Busy,
}

static SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[tauri::command]
pub(crate) async fn provider_check_client(
    request: ClientCheckRequest,
    webview: tauri::Webview,
) -> Result<ClientCheck, CommandError> {
    if webview.label() != "main" || webview.window().label() != "main" {
        return Err(CommandError::invalid(
            "client checks require the main window",
        ));
    }
    if !request.client.available(cfg!(debug_assertions)) {
        return Err(CommandError::invalid("client unavailable in this build"));
    }
    let home = webview
        .path()
        .home_dir()
        .map_err(crate::commands::map_internal)?;
    #[cfg(windows)]
    let local = Some(
        webview
            .path()
            .local_data_dir()
            .map_err(crate::commands::map_internal)?,
    );
    #[cfg(not(windows))]
    let local: Option<PathBuf> = None;
    let client = request.client;
    let path = client_location(client, &home, local.as_deref());
    // Admission stays with the blocking read if the WebView disappears.
    // Protocol checks hold the same slot until the child and its sandbox close.
    let Ok(permit) = SLOT.try_acquire() else {
        return Ok(ClientCheck::Busy);
    };
    #[cfg(any(target_os = "macos", windows))]
    if matches!(client, OfficialClient::Agy) {
        #[cfg(target_os = "macos")]
        let leases = webview
            .state::<crate::app::AppState>()
            .artifacts
            .process_lease_dir
            .clone();
        let checked = tauri::async_runtime::spawn(async move {
            let _permit = permit;
            #[cfg(target_os = "macos")]
            {
                super::macos::check(&path, &leases).await
            }
            #[cfg(windows)]
            {
                super::google::check_windows(&path).await
            }
        });
        // A late result may stop blocking the UI, but only the owned task
        // can release admission after it has finished process cleanup.
        let Ok(result) = tokio::time::timeout(std::time::Duration::from_secs(60), checked).await
        else {
            return Ok(ClientCheck::Failed);
        };
        return Ok(match result {
            Ok(Ok(())) => ClientCheck::VerifiedOfflineProtocol,
            Ok(Err(error))
                if error.kind() == io::ErrorKind::NotFound
                    && !client_location(client, &home, local.as_deref()).is_file() =>
            {
                ClientCheck::Missing
            }
            Ok(Err(error)) if error.kind() == io::ErrorKind::Unsupported => {
                ClientCheck::UnsupportedVersion
            }
            _ => ClientCheck::Failed,
        });
    }
    let checked = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        match copy_verified(client, &path, io::sink()) {
            Ok(()) => ClientCheck::VerifiedVersion,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                ClientCheck::UnsupportedVersion
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => ClientCheck::Missing,
            Err(_) => ClientCheck::Failed,
        }
    });
    Ok(
        match tokio::time::timeout(std::time::Duration::from_secs(15), checked).await {
            Ok(Ok(status)) => status,
            _ => ClientCheck::Failed,
        },
    )
}

pub(super) fn invalid() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

pub(super) fn copy_verified(
    client: OfficialClient,
    installed: &Path,
    target: impl io::Write,
) -> io::Result<()> {
    use sha2::{Sha256, Sha512};
    #[cfg(windows)]
    let source = crate::fs::windows::open_regular_no_reparse(installed)?;
    #[cfg(unix)]
    let source = {
        use std::os::unix::fs::OpenOptionsExt;
        // Claude's native installer links the executable to a version in
        // ~/.local/share/claude/versions. Reject other redirected locations.
        let resolved = installed.canonicalize()?;
        if resolved != installed {
            let version_dir = installed
                .parent()
                .and_then(Path::parent)
                .map(|local| local.join("share/claude/versions"));
            if !matches!(client, OfficialClient::Claude)
                || installed.file_name() != Some(std::ffi::OsStr::new("claude"))
                || resolved.parent() != version_dir.as_deref()
            {
                return Err(invalid());
            }
        }
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(resolved)?
    };
    #[cfg(not(any(unix, windows)))]
    let source = std::fs::File::open(installed)?;
    // Unknown versions remain available through the vendor's own CLI.
    match (std::env::consts::OS, std::env::consts::ARCH, client) {
        ("windows", "x86_64", OfficialClient::Agy) => copy_pinned::<Sha512>(source, target,
            "e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5")?,
        ("windows", "x86_64", OfficialClient::Claude) => copy_pinned::<Sha256>(source, target,
            "e6652f9170a07df45f1db3e0520f1df0f7b385181ff74f70f49398a67b5fd320")?,
        ("macos", "aarch64", OfficialClient::Claude) => copy_pinned::<Sha256>(source, target,
            "5b8214f8f082f3187420b27b4063b9b4f4d9412cd66ea436d6d1966ad582700f")?,
        ("macos", "aarch64", OfficialClient::Agy) => copy_pinned::<Sha256>(source, target,
            "da2e790b0ee453a3ad5f2325afacc88d9fc1ff3136e377113ab2edaf15c3edb5")?,
        _ => return Err(invalid()),
    }
    Ok(())
}

fn copy_pinned<D: sha2::Digest>(
    mut source: std::fs::File,
    mut target: impl io::Write,
    expected: &str,
) -> io::Result<()> {
    use std::io::Read;
    let metadata = source.metadata()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > 512 * 1024 * 1024 {
        return Err(invalid());
    }
    let mut hasher = D::new();
    let mut buffer = [0; 64 * 1024];
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(12);
    let mut total = 0;
    loop {
        if std::time::Instant::now() > deadline {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        let len = source.read(&mut buffer)?;
        if len == 0 {
            break;
        }
        total += len as u64;
        if total > metadata.len() {
            return Err(invalid());
        }
        hasher.update(&buffer[..len]);
        target.write_all(&buffer[..len])?;
    }
    if total != metadata.len() || hex::encode(hasher.finalize()) != expected {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_the_qualified_digest() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("client");
        std::fs::write(&binary, b"abc").unwrap();
        let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        copy_pinned::<sha2::Sha256>(std::fs::File::open(&binary).unwrap(), io::sink(), hash)
            .unwrap();
        assert!(copy_verified(OfficialClient::Claude, &binary, io::sink()).is_err());
    }
}
