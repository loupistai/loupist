//! Locate native subscription clients without launching them or accessing accounts.
use std::path::{Path, PathBuf};

pub(in crate::commands) mod acp;
pub(crate) mod control;
pub(crate) mod google;
#[cfg(test)]
mod isolated_test;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(target_os = "macos", windows, test))]
mod profile;
#[cfg(windows)]
mod windows;
#[cfg(any(windows, test))]
mod windows_agy;
#[cfg(any(windows, test))]
mod windows_profile_acl;

#[derive(Clone, Copy, serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum OfficialClient {
    Claude,
    Agy,
}

impl OfficialClient {
    fn available(self, development: bool) -> bool {
        match self {
            Self::Claude => development,
            Self::Agy => true,
        }
    }
}

fn client_location(client: OfficialClient, home: &Path, windows_local: Option<&Path>) -> PathBuf {
    let bin = home.join(".local/bin");
    match (client, windows_local) {
        (OfficialClient::Claude, Some(_)) => bin.join("claude.exe"),
        (OfficialClient::Claude, None) => bin.join("claude"),
        (OfficialClient::Agy, Some(local)) => local.join("agy/bin/agy.exe"),
        (OfficialClient::Agy, None) => bin.join("agy"),
    }
}

use crate::app::CommandError;
use tauri::Manager;

#[tauri::command]
pub(crate) async fn provider_runtime_files(
    webview: tauri::Webview,
) -> Result<Vec<String>, CommandError> {
    if webview.label() != "main" || webview.window().label() != "main" {
        return Err(CommandError::invalid(
            "runtime discovery requires the main window",
        ));
    }
    let home = webview.path().home_dir().map_err(super::map_internal)?;
    #[cfg(windows)]
    let local = Some(
        webview
            .path()
            .local_data_dir()
            .map_err(super::map_internal)?,
    );
    #[cfg(not(windows))]
    let local: Option<std::path::PathBuf> = None;
    tauri::async_runtime::spawn_blocking(move || {
        installed_clients(&home, local.as_deref(), cfg!(debug_assertions))
    })
    .await
    .map_err(super::map_internal)
}

// Only the vendors' standard native install locations. A match indicates a
// file exists, never that it is signed, authenticated or authorized to run.
fn installed_clients(home: &Path, windows_local: Option<&Path>, development: bool) -> Vec<String> {
    [
        ("claude", OfficialClient::Claude),
        ("agy", OfficialClient::Agy),
    ]
    .into_iter()
    .filter(|(_, client)| client.available(development))
    .filter(|(_, client)| client_location(*client, home, windows_local).is_file())
    .map(|(name, _)| name.to_owned())
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finds_only_files_in_expected_native_installer_locations() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("user");
        let local = dir.path().join("local");
        std::fs::create_dir_all(home.join(".local/bin")).unwrap();
        std::fs::create_dir_all(local.join("agy/bin")).unwrap();
        assert!(installed_clients(&home, Some(&local), true).is_empty());
        std::fs::write(home.join(".local/bin/claude.exe"), []).unwrap();
        std::fs::create_dir(local.join("agy/bin/agy.exe")).unwrap();
        assert_eq!(installed_clients(&home, Some(&local), true), ["claude"]);
        assert!(installed_clients(&home, None, true).is_empty());
        std::fs::write(home.join(".local/bin/agy"), []).unwrap();
        assert_eq!(installed_clients(&home, None, true), ["agy"]);
        std::fs::write(home.join(".local/bin/claude"), []).unwrap();
        std::fs::remove_dir(local.join("agy/bin/agy.exe")).unwrap();
        std::fs::write(local.join("agy/bin/agy.exe"), []).unwrap();
        for location in [None, Some(local.as_path())] {
            assert_eq!(installed_clients(&home, location, false), ["agy"]);
            assert_eq!(installed_clients(&home, location, true), ["claude", "agy"]);
        }
    }
}
