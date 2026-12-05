//! Locate native subscription clients without launching them or accessing accounts.
use std::path::Path;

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
    tauri::async_runtime::spawn_blocking(move || installed_clients(&home, local.as_deref()))
        .await
        .map_err(super::map_internal)
}

// Only the vendors' standard native install locations. A match indicates a
// file exists, never that it is signed, authenticated or authorized to run.
fn installed_clients(home: &Path, windows_local: Option<&Path>) -> Vec<String> {
    let bin = home.join(".local").join("bin");
    let clients = match windows_local {
        Some(local) => [
            ("claude", bin.join("claude.exe")),
            ("agy", local.join("agy/bin/agy.exe")),
        ],
        None => [("claude", bin.join("claude")), ("agy", bin.join("agy"))],
    };
    clients
        .into_iter()
        .filter(|(_, file)| file.is_file())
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
        assert!(installed_clients(&home, Some(&local)).is_empty());
        std::fs::write(home.join(".local/bin/claude.exe"), []).unwrap();
        std::fs::create_dir(local.join("agy/bin/agy.exe")).unwrap();
        assert_eq!(installed_clients(&home, Some(&local)), ["claude"]);
        assert!(installed_clients(&home, None).is_empty());
        std::fs::write(home.join(".local/bin/agy"), []).unwrap();
        assert_eq!(installed_clients(&home, None), ["agy"]);
    }
}
