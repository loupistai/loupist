use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::{
    app::{AppState, CommandError},
    runs::maintenance::MaintenanceBlocker,
    store::{SqliteStore, StoreError},
};

const UPDATE_SCHEDULE_SCHEMA: u32 = 1;
#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
const STABLE_UPDATE_ENDPOINT: &str =
    "https://github.com/loupistai/loupist/releases/latest/download/latest.json";
/// How long an already-open app waits after a successful check before the
/// background loop may check again.
const SUCCESS_INTERVAL_MS: i64 = 4 * 60 * 60 * 1_000;
/// Launch may recheck a successful result once this long has passed. Shorter
/// gaps stay quiet so a crash loop does not hammer the feed.
const LAUNCH_RECHECK_MIN_MS: i64 = 15 * 60 * 1_000;
const RETRY_DELAYS_MS: [i64; 4] = [
    15 * 60 * 1_000,
    60 * 60 * 1_000,
    6 * 60 * 60 * 1_000,
    24 * 60 * 60 * 1_000,
];

// The plugin leaves updater request timeouts unset by default. Keep both the
// HTTP timeout and a slightly wider operation deadline so a stalled endpoint
// cannot leave the native coordinator (or its maintenance lease) busy forever.
#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
const UPDATE_PREFLIGHT_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
const UPDATE_METADATA_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
const UPDATE_METADATA_OPERATION_DEADLINE: std::time::Duration = std::time::Duration::from_secs(35);
#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
const UPDATE_PACKAGE_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);
#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
const UPDATE_PACKAGE_OPERATION_DEADLINE: std::time::Duration =
    std::time::Duration::from_secs(31 * 60);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct PersistedUpdateSchedule {
    schema_version: u32,
    failure_count: u32,
    last_attempt_at_ms: Option<i64>,
    last_successful_check_at_ms: Option<i64>,
    last_offered_version: Option<String>,
    next_auto_check_at_ms: i64,
}

impl Default for PersistedUpdateSchedule {
    fn default() -> Self {
        Self {
            schema_version: UPDATE_SCHEDULE_SCHEMA,
            failure_count: 0,
            last_attempt_at_ms: None,
            last_successful_check_at_ms: None,
            last_offered_version: None,
            next_auto_check_at_ms: 0,
        }
    }
}

impl PersistedUpdateSchedule {
    pub(crate) fn validate(&self) -> Result<(), StoreError> {
        if self.schema_version != UPDATE_SCHEDULE_SCHEMA {
            return Err(StoreError::Invalid(
                "stored update schedule schema is unsupported".into(),
            ));
        }
        if self.failure_count > 4
            || self.next_auto_check_at_ms < 0
            || self.last_attempt_at_ms.is_some_and(|value| value < 0)
            || self
                .last_successful_check_at_ms
                .is_some_and(|value| value < 0)
        {
            return Err(StoreError::Invalid(
                "stored update schedule is invalid".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    #[default]
    Idle,
    Checking,
    Confirming,
    Downloading,
    Installing,
    Restarting,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UpdateOfferDto {
    pub offer_id: String,
    pub version: String,
    pub notes: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UpdateStateDto {
    pub supported: bool,
    pub current_version: String,
    pub phase: UpdatePhase,
    pub offer: Option<UpdateOfferDto>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub last_checked_at_ms: Option<i64>,
    pub next_auto_check_at_ms: Option<i64>,
    pub error: Option<String>,
    pub blockers: Vec<MaintenanceBlocker>,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct UpdateInstallRequest {
    pub offer_id: String,
    /// The confirmation alert's words in the interface language. Only text:
    /// the host still decides what is installed and adds the versions itself.
    pub confirmation: UpdateConfirmationText,
}

/// What the install confirmation says, worded by the renderer (like the Save
/// panel's title). Each part is bounded; anything unusable falls back to
/// the English wording.
#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct UpdateConfirmationText {
    pub title: String,
    pub message: String,
    pub install: String,
    pub cancel: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    not(all(any(target_os = "macos", windows), not(debug_assertions))),
    allow(dead_code)
)]
struct ConfirmationDialog {
    title: String,
    message: String,
    install: String,
    cancel: String,
}

/// One bounded line of dialog text, or `fallback` when nothing usable is left.
fn dialog_line(text: &str, max_chars: usize, fallback: &str) -> String {
    let line = text
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if line.is_empty() {
        return fallback.to_owned();
    }
    crate::util::shorten(&line, max_chars)
}

/// The alert the user answers before anything is downloaded. The renderer's
/// words are bounded; the versions line is always the host's own, so the
/// alert states exactly what will be installed whatever the text says.
#[cfg_attr(
    not(all(any(target_os = "macos", windows), not(debug_assertions))),
    allow(dead_code)
)]
fn confirmation_dialog(
    text: &UpdateConfirmationText,
    current_version: &str,
    offer_version: &str,
) -> ConfirmationDialog {
    let message = text
        .message
        .lines()
        .map(|line| dialog_line(line, 400, ""))
        .collect::<Vec<_>>()
        .join("\n");
    let message: String = crate::util::shorten(message.trim(), 800);
    let message = if message.is_empty() {
        "Active work has been checked. The app will download the signed update, install it, and restart immediately.".to_owned()
    } else {
        message
    };
    let mut install = dialog_line(&text.install, 40, "Install");
    let mut cancel = dialog_line(&text.cancel, 40, "Cancel");
    if install == cancel {
        install = "Install".to_owned();
        cancel = "Cancel".to_owned();
    }
    ConfirmationDialog {
        title: dialog_line(&text.title, 80, "Install Loupist update"),
        message: format!("{message}\n\n{current_version} → {offer_version}"),
        install,
        cancel,
    }
}

#[cfg(any(target_os = "macos", windows, test))]
fn confirmed_install_result(result: &rfd::MessageDialogResult, install_label: &str) -> bool {
    matches!(result, rfd::MessageDialogResult::Custom(label) if label == install_label)
        || *result == rfd::MessageDialogResult::Ok
}

/// Shows the confirmation attached to Loupist's window as a sheet, after
/// bringing the window forward, so it cannot open behind other apps.
#[cfg(any(target_os = "macos", windows))]
#[cfg_attr(debug_assertions, allow(dead_code))]
async fn confirm_install(app: &AppHandle, dialog: ConfirmationDialog) -> bool {
    use rfd::{AsyncMessageDialog, MessageButtons, MessageLevel};
    use tauri::Manager;

    let mut alert = AsyncMessageDialog::new()
        .set_level(MessageLevel::Warning)
        .set_title(&dialog.title)
        .set_description(&dialog.message)
        .set_buttons(MessageButtons::OkCancelCustom(
            dialog.install.clone(),
            dialog.cancel.clone(),
        ));
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        alert = alert.set_parent(&window);
    }
    confirmed_install_result(&alert.show().await, &dialog.install)
}

/// The release date as RFC 3339 (UTC), which the renderer parses and shows
/// as a date in the interface language. The updater's own `Display` form
/// (`2026-11-14 8:50:41.0 +00:00:00`) is not a format a browser parses.
#[cfg_attr(
    not(all(any(target_os = "macos", windows), not(debug_assertions))),
    allow(dead_code)
)]
fn published_at(unix_seconds: i64, nanoseconds: u32) -> Option<String> {
    chrono::DateTime::<chrono::Utc>::from_timestamp(unix_seconds, nanoseconds)
        .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UpdateInstallResult {
    pub outcome: UpdateInstallOutcome,
    pub blockers: Vec<MaintenanceBlocker>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum UpdateInstallOutcome {
    Blocked,
    #[cfg_attr(
        not(all(any(target_os = "macos", windows), not(debug_assertions))),
        allow(dead_code)
    )]
    Cancelled,
}

#[derive(Debug, Default)]
struct UpdateRuntimeState {
    phase: UpdatePhase,
    offer: Option<UpdateOfferDto>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    error: Option<String>,
    blockers: Vec<MaintenanceBlocker>,
    schedule: PersistedUpdateSchedule,
}

#[derive(Clone)]
pub struct UpdateCoordinator {
    inner: Arc<Mutex<UpdateRuntimeState>>,
    store: Arc<SqliteStore>,
}

const UPDATE_INSTALL_ERROR_FILE: &str = "update-install-error.txt";

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateInstallErrorCode {
    DrainFailed,
    InstallerLaunchFailed,
}

impl UpdateInstallErrorCode {
    #[cfg(any(all(windows, not(debug_assertions)), test))]
    const fn as_token(self) -> &'static str {
        match self {
            Self::DrainFailed => "drain_failed",
            Self::InstallerLaunchFailed => "installer_launch_failed",
        }
    }

    fn parse_token(raw: &str) -> Option<Self> {
        match raw.trim() {
            "drain_failed" => Some(Self::DrainFailed),
            "installer_launch_failed" => Some(Self::InstallerLaunchFailed),
            _ => None,
        }
    }

    const fn message(self) -> &'static str {
        match self {
            Self::DrainFailed => "Could not pause active work before updating. Try again.",
            Self::InstallerLaunchFailed => "Could not install the update. Try again.",
        }
    }
}

fn take_persisted_install_error(app_data_dir: &std::path::Path) -> Option<String> {
    use std::io::Read;

    #[cfg(unix)]
    {
        use rustix::fs::{open, openat, statat, unlinkat, AtFlags, FileType, Mode, OFlags};
        use std::os::unix::fs::MetadataExt;

        let dir_fd = open(
            app_data_dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .ok()?;
        let stat = statat(
            &dir_fd,
            UPDATE_INSTALL_ERROR_FILE,
            AtFlags::SYMLINK_NOFOLLOW,
        )
        .ok()?;
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
            return None;
        }
        let fd = openat(
            &dir_fd,
            UPDATE_INSTALL_ERROR_FILE,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .ok()?;
        let file = std::fs::File::from(fd);
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return None;
        }
        if meta.len() > 64 {
            let _ = unlinkat(&dir_fd, UPDATE_INSTALL_ERROR_FILE, AtFlags::empty());
            return None;
        }
        let mut text = String::new();
        let read_ok = file.take(65).read_to_string(&mut text).is_ok();
        let _ = unlinkat(&dir_fd, UPDATE_INSTALL_ERROR_FILE, AtFlags::empty());
        if !read_ok {
            return None;
        }
        UpdateInstallErrorCode::parse_token(&text).map(|code| code.message().to_owned())
    }

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
        const FILE_GENERIC_READ: u32 = 0x8000_0000;
        const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const DELETE: u32 = 0x0001_0000;
        const FILE_OPEN: u32 = 1;
        const FILE_NON_DIRECTORY_FILE: u32 = 0x40;

        let dir = crate::fs::windows::open_directory_no_reparse(app_data_dir).ok()?;
        // SAFETY: no security descriptor is passed; StrictNoReparse refuses symlinks/reparse points.
        let file = unsafe {
            crate::fs::windows::open_child_no_reparse(
                &dir,
                OsStr::new(UPDATE_INSTALL_ERROR_FILE),
                FILE_GENERIC_READ | FILE_READ_ATTRIBUTES | DELETE,
                FILE_SHARE_READ,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE,
                None,
            )
        }
        .ok()?;
        if !crate::fs::windows::file_is_regular_disk(&file) {
            return None;
        }
        let (_, links, attrs) = crate::fs::windows::file_information(&file).ok()?;
        let len = file.metadata().ok()?.len();
        if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 || links != 1 {
            return None;
        }
        if len > 64 {
            let _ = crate::fs::windows::mark_delete_on_close(&file);
            return None;
        }
        let mut text = String::new();
        let read_ok = (&file).take(65).read_to_string(&mut text).is_ok();
        let _ = crate::fs::windows::mark_delete_on_close(&file);
        if !read_ok {
            return None;
        }
        UpdateInstallErrorCode::parse_token(&text).map(|code| code.message().to_owned())
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = app_data_dir;
        None
    }
}

#[cfg(any(all(windows, not(debug_assertions)), test))]
fn persist_install_error(app_data_dir: &std::path::Path, code: UpdateInstallErrorCode) {
    let _ = persist_install_error_with_stage(app_data_dir, code, |file, bytes| {
        use std::io::Write;
        file.write_all(bytes)?;
        file.sync_all()
    });
}

#[cfg(any(all(windows, not(debug_assertions)), test))]
fn persist_install_error_with_stage(
    app_data_dir: &std::path::Path,
    code: UpdateInstallErrorCode,
    mut stage: impl FnMut(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use rustix::fs::{
            open, openat, renameat, statat, unlinkat, AtFlags, FileType, Mode, OFlags,
        };

        let dir_fd = open(
            app_data_dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        let tmp_name = format!(
            ".{UPDATE_INSTALL_ERROR_FILE}.{}.tmp",
            uuid::Uuid::new_v4().simple()
        );
        let fd = openat(
            &dir_fd,
            &tmp_name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        )?;
        let mut file = std::fs::File::from(fd);
        if let Err(err) = stage(&mut file, code.as_token().as_bytes()) {
            drop(file);
            let _ = unlinkat(&dir_fd, &tmp_name, AtFlags::empty());
            return Err(err);
        }
        drop(file);
        match statat(
            &dir_fd,
            UPDATE_INSTALL_ERROR_FILE,
            AtFlags::SYMLINK_NOFOLLOW,
        ) {
            Ok(stat) if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile => {
                let _ = unlinkat(&dir_fd, &tmp_name, AtFlags::empty());
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "existing update marker is not a regular file",
                ));
            }
            Ok(_) => {}
            Err(err) if err == rustix::io::Errno::NOENT => {}
            Err(err) => {
                let _ = unlinkat(&dir_fd, &tmp_name, AtFlags::empty());
                return Err(err.into());
            }
        }
        if let Err(err) = renameat(&dir_fd, &tmp_name, &dir_fd, UPDATE_INSTALL_ERROR_FILE) {
            let _ = unlinkat(&dir_fd, &tmp_name, AtFlags::empty());
            return Err(err.into());
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
        const FILE_GENERIC_WRITE: u32 = 0x4000_0000;
        const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_WRITE: u32 = 0x0000_0002;
        const FILE_SHARE_DELETE: u32 = 0x0000_0004;
        const DELETE: u32 = 0x0001_0000;
        const FILE_OPEN: u32 = 1;
        const FILE_CREATE: u32 = 2;
        const FILE_NON_DIRECTORY_FILE: u32 = 0x40;

        let dir = crate::fs::windows::open_directory_no_reparse(app_data_dir)?;
        let tmp_name = format!(
            ".{UPDATE_INSTALL_ERROR_FILE}.{}.tmp",
            uuid::Uuid::new_v4().simple()
        );
        let mut tmp_file = unsafe {
            crate::fs::windows::open_child_no_reparse(
                &dir,
                OsStr::new(&tmp_name),
                FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE,
                FILE_SHARE_READ,
                FILE_CREATE,
                FILE_NON_DIRECTORY_FILE,
                None,
            )
        }?;
        if let Err(err) = stage(&mut tmp_file, code.as_token().as_bytes()) {
            let _ = crate::fs::windows::mark_delete_on_close(&tmp_file);
            return Err(err);
        }
        match unsafe {
            crate::fs::windows::open_child_no_reparse(
                &dir,
                OsStr::new(UPDATE_INSTALL_ERROR_FILE),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                FILE_OPEN,
                0,
                None,
            )
        } {
            Ok(existing) => {
                let valid_target = crate::fs::windows::file_is_regular_disk(&existing)
                    && crate::fs::windows::file_information(&existing).is_ok_and(
                        |(_, links, attrs)| (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 && links == 1,
                    );
                drop(existing);
                if !valid_target {
                    let _ = crate::fs::windows::mark_delete_on_close(&tmp_file);
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "existing update marker is not an unlinked regular file",
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                let _ = crate::fs::windows::mark_delete_on_close(&tmp_file);
                return Err(err);
            }
        }
        if let Err(err) = crate::fs::windows::rename_child_replace(
            &tmp_file,
            &dir,
            OsStr::new(UPDATE_INSTALL_ERROR_FILE),
        ) {
            let _ = crate::fs::windows::mark_delete_on_close(&tmp_file);
            return Err(err);
        }
        Ok(())
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = (app_data_dir, code, &mut stage);
        Ok(())
    }
}

#[cfg(any(all(windows, not(debug_assertions)), test))]
fn validate_windows_installer_package(bytes: &[u8]) -> Result<(), &'static str> {
    const MIN_PE_BYTES: usize = 1024;
    if bytes.len() < MIN_PE_BYTES || !bytes.starts_with(b"MZ") {
        return Err("Downloaded installer package is incomplete or invalid. Try again.");
    }
    let pe_offset =
        u32::from_le_bytes([bytes[0x3c], bytes[0x3d], bytes[0x3e], bytes[0x3f]]) as usize;
    if pe_offset < 0x40
        || pe_offset
            .checked_add(4)
            .is_none_or(|end| end > bytes.len() || &bytes[pe_offset..end] != b"PE\0\0")
    {
        return Err("Downloaded installer package is incomplete or invalid. Try again.");
    }
    Ok(())
}

#[cfg(any(all(windows, not(debug_assertions)), test))]
async fn finish_windows_install<S, SFut, I, R>(
    updates: &UpdateCoordinator,
    maintenance: crate::runs::maintenance::MaintenanceLease,
    app_data_dir: Option<&std::path::Path>,
    package: &[u8],
    shutdown: S,
    install: I,
    restart: R,
) -> Result<(), CommandError>
where
    S: FnOnce() -> SFut,
    SFut: std::future::Future<Output = Result<(), CommandError>>,
    I: FnOnce(&[u8]) -> Result<(), CommandError>,
    R: FnOnce(),
{
    if let Err(reason) = validate_windows_installer_package(package) {
        drop(maintenance);
        updates.install_failed(reason, false);
        return Err(CommandError::new("update_install_failed", reason));
    }
    if let Err(error) = shutdown().await {
        // shutdown() latches exit_shutdown and may have stopped workers and
        // database folders before failing: persist a closed error code, release
        // maintenance, and restart rather than leaving a half-drained live app.
        let code = UpdateInstallErrorCode::DrainFailed;
        if let Some(dir) = app_data_dir {
            persist_install_error(dir, code);
        }
        updates.install_failed(code.message(), false);
        drop(maintenance);
        restart();
        return Err(error);
    }
    updates.restarting();
    if install(package).is_err() {
        let code = UpdateInstallErrorCode::InstallerLaunchFailed;
        if let Some(dir) = app_data_dir {
            persist_install_error(dir, code);
        }
        updates.install_failed(code.message(), false);
        // Release the lease and relaunch cleanly because shutdown() has already
        // closed workers and database folders; the relaunched app surfaces the error.
        drop(maintenance);
        restart();
        return Err(CommandError::new(
            "update_install_failed",
            "update installation failed",
        ));
    }
    drop(maintenance);
    restart();
    Ok(())
}

enum CheckTrigger<'a> {
    Launch(&'a tauri::PackageInfo),
    Automatic,
    Manual,
}

impl UpdateCoordinator {
    #[cfg(test)]
    pub fn new(store: Arc<SqliteStore>) -> Result<Self, CommandError> {
        Self::new_optional(store, None)
    }

    pub fn new_in(
        store: Arc<SqliteStore>,
        app_data_dir: std::path::PathBuf,
    ) -> Result<Self, CommandError> {
        Self::new_optional(store, Some(app_data_dir))
    }

    fn new_optional(
        store: Arc<SqliteStore>,
        app_data_dir: Option<std::path::PathBuf>,
    ) -> Result<Self, CommandError> {
        let schedule = store
            .get_update_schedule()
            .map_err(|error| CommandError::internal(error.to_string()))?
            .unwrap_or_default();
        let error = app_data_dir
            .as_deref()
            .and_then(take_persisted_install_error);
        Ok(Self {
            inner: Arc::new(Mutex::new(UpdateRuntimeState {
                schedule,
                error,
                ..UpdateRuntimeState::default()
            })),
            store,
        })
    }

    fn save_schedule(&self, schedule: &PersistedUpdateSchedule) -> Result<(), StoreError> {
        self.store.save_update_schedule(schedule)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, UpdateRuntimeState>, CommandError> {
        self.inner
            .lock()
            .map_err(|_| CommandError::internal("update coordinator lock was poisoned"))
    }

    fn snapshot(
        &self,
        supported: bool,
        current_version: String,
    ) -> Result<UpdateStateDto, CommandError> {
        let state = self.lock()?;
        Ok(UpdateStateDto {
            supported,
            current_version,
            phase: state.phase,
            offer: state.offer.clone(),
            downloaded_bytes: state.downloaded_bytes,
            total_bytes: state.total_bytes,
            last_checked_at_ms: state.schedule.last_successful_check_at_ms,
            next_auto_check_at_ms: supported.then_some(state.schedule.next_auto_check_at_ms),
            error: state.error.clone(),
            blockers: state.blockers.clone(),
        })
    }

    fn begin_check(&self, trigger: CheckTrigger<'_>, now_ms: i64) -> Result<bool, CommandError> {
        let mut state = self.lock()?;
        let automatic = !matches!(trigger, CheckTrigger::Manual);
        let launch = matches!(trigger, CheckTrigger::Launch(_));
        if state.phase != UpdatePhase::Idle {
            if automatic {
                return Ok(false);
            }
            return Err(CommandError::new(
                "update_busy",
                "another update operation is already active",
            ));
        }
        let mut next_schedule = state.schedule.clone();
        let mut refresh_offer = false;
        if let (CheckTrigger::Launch(package), Some(version)) =
            (trigger, next_schedule.last_offered_version.as_ref())
        {
            refresh_offer = version
                .parse()
                .is_ok_and(|offered| package.version < offered);
            if !refresh_offer {
                next_schedule.last_offered_version = None;
                // A check that offered a release cannot establish a no-update result.
                next_schedule.last_successful_check_at_ms = None;
            }
        }
        // A same-day release should show up on reopen. Failure backoff and a
        // check that started inside the last 15 minutes still hold.
        let launch_recheck = launch
            && next_schedule.failure_count == 0
            && next_schedule
                .last_successful_check_at_ms
                .is_some_and(|checked_at| {
                    now_ms.saturating_sub(checked_at) >= LAUNCH_RECHECK_MIN_MS
                })
            && next_schedule.last_attempt_at_ms.is_none_or(|attempted_at| {
                now_ms.saturating_sub(attempted_at) >= LAUNCH_RECHECK_MIN_MS
            });
        let should_check = !automatic
            || refresh_offer
            || launch_recheck
            || now_ms >= next_schedule.next_auto_check_at_ms;
        if should_check {
            next_schedule.last_attempt_at_ms = Some(now_ms);
            // Keep a retry boundary if the app exits mid-check. Relaunches with
            // an outstanding offer recheck independently of this boundary.
            next_schedule.next_auto_check_at_ms = now_ms + retry_delay_ms(0, now_ms);
        }
        if next_schedule != state.schedule {
            if let Err(error) = self.save_schedule(&next_schedule) {
                state.error = Some("Could not save update scheduling state.".into());
                return Err(CommandError::internal(error.to_string()));
            }
            state.schedule = next_schedule;
        }
        if !should_check {
            return Ok(false);
        }
        state.phase = UpdatePhase::Checking;
        state.error = None;
        state.blockers.clear();
        state.downloaded_bytes = 0;
        state.total_bytes = None;
        Ok(true)
    }

    fn finish_check(&self, offer: Option<UpdateOfferDto>, now_ms: i64) -> Result<(), CommandError> {
        let mut state = self.lock()?;
        let mut next_schedule = state.schedule.clone();
        next_schedule.failure_count = 0;
        next_schedule.last_successful_check_at_ms = Some(now_ms);
        next_schedule.last_offered_version = offer.as_ref().map(|offer| offer.version.clone());
        next_schedule.next_auto_check_at_ms = now_ms + SUCCESS_INTERVAL_MS;
        if let Err(error) = self.save_schedule(&next_schedule) {
            state.phase = UpdatePhase::Idle;
            state.error = Some("Could not save update scheduling state.".into());
            return Err(CommandError::internal(error.to_string()));
        }
        state.phase = UpdatePhase::Idle;
        state.offer = offer;
        state.error = None;
        state.schedule = next_schedule;
        Ok(())
    }

    fn fail_check(&self, now_ms: i64) -> Result<(), CommandError> {
        let mut state = self.lock()?;
        let mut next_schedule = state.schedule.clone();
        next_schedule.failure_count = next_schedule.failure_count.saturating_add(1).min(4);
        next_schedule.next_auto_check_at_ms =
            now_ms + retry_delay_ms(next_schedule.failure_count - 1, now_ms);
        if let Err(error) = self.save_schedule(&next_schedule) {
            state.phase = UpdatePhase::Idle;
            state.error = Some("Could not save update scheduling state.".into());
            return Err(CommandError::internal(error.to_string()));
        }
        state.phase = UpdatePhase::Idle;
        state.error = Some("Could not check for updates. Loupist will retry.".into());
        state.schedule = next_schedule;
        Ok(())
    }

    fn begin_install(&self, offer_id: &str) -> Result<UpdateOfferDto, CommandError> {
        let mut state = self.lock()?;
        if state.phase != UpdatePhase::Idle {
            return Err(CommandError::new(
                "update_busy",
                "another update operation is already active",
            ));
        }
        let offer = state
            .offer
            .as_ref()
            .filter(|offer| offer.offer_id == offer_id)
            .cloned()
            .ok_or_else(|| {
                CommandError::conflict(
                    "the update offer expired or changed; check again before installing",
                )
            })?;
        state.phase = UpdatePhase::Confirming;
        state.error = None;
        state.blockers.clear();
        Ok(offer)
    }

    fn install_blocked(&self, blockers: Vec<MaintenanceBlocker>) {
        if let Ok(mut state) = self.lock() {
            state.phase = UpdatePhase::Idle;
            state.blockers = blockers;
            state.error = None;
        }
    }

    #[cfg_attr(
        not(all(any(target_os = "macos", windows), not(debug_assertions))),
        allow(dead_code)
    )]
    fn install_cancelled(&self) {
        if let Ok(mut state) = self.lock() {
            state.phase = UpdatePhase::Idle;
            state.blockers.clear();
            state.error = None;
        }
    }

    fn install_failed(&self, message: impl Into<String>, invalidate_offer: bool) {
        if let Ok(mut state) = self.lock() {
            state.phase = UpdatePhase::Idle;
            state.downloaded_bytes = 0;
            state.total_bytes = None;
            state.blockers.clear();
            state.error = Some(message.into());
            if invalidate_offer {
                state.offer = None;
            }
        }
    }

    #[cfg_attr(
        not(all(any(target_os = "macos", windows), not(debug_assertions))),
        allow(dead_code)
    )]
    fn start_download(&self) {
        if let Ok(mut state) = self.lock() {
            state.phase = UpdatePhase::Downloading;
            state.downloaded_bytes = 0;
            state.total_bytes = None;
        }
    }

    #[cfg_attr(
        not(all(any(target_os = "macos", windows), not(debug_assertions))),
        allow(dead_code)
    )]
    fn record_download(&self, downloaded_bytes: u64, total_bytes: Option<u64>) {
        if let Ok(mut state) = self.lock() {
            state.downloaded_bytes = downloaded_bytes;
            state.total_bytes = total_bytes;
        }
    }

    #[cfg_attr(
        not(all(any(target_os = "macos", windows), not(debug_assertions))),
        allow(dead_code)
    )]
    fn download_finished(&self) {
        if let Ok(mut state) = self.lock() {
            state.phase = UpdatePhase::Installing;
        }
    }

    #[cfg_attr(
        not(all(any(target_os = "macos", windows), not(debug_assertions))),
        allow(dead_code)
    )]
    fn restarting(&self) {
        if let Ok(mut state) = self.lock() {
            state.phase = UpdatePhase::Restarting;
        }
    }
}

fn retry_delay_ms(failure_index: u32, now_ms: i64) -> i64 {
    let base = RETRY_DELAYS_MS[failure_index.min(3) as usize];
    let jitter_window = (base / 10).max(1);
    base + now_ms.rem_euclid(jitter_window)
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WindowsPackageIdentity {
    Standalone,
    Packaged,
    Unknown,
}

#[cfg(windows)]
impl WindowsPackageIdentity {
    fn from_query(status: u32) -> Self {
        use windows_sys::Win32::Foundation::{
            APPMODEL_ERROR_NO_PACKAGE, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS,
        };

        match status {
            APPMODEL_ERROR_NO_PACKAGE => Self::Standalone,
            ERROR_INSUFFICIENT_BUFFER | ERROR_SUCCESS => Self::Packaged,
            _ => Self::Unknown,
        }
    }

    fn current() -> Self {
        use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;

        static IDENTITY: std::sync::OnceLock<WindowsPackageIdentity> = std::sync::OnceLock::new();
        *IDENTITY.get_or_init(|| {
            let mut length = 0;
            // SAFETY: passing a null output buffer with zero length is the documented
            // size query. A package reports the required capacity and needs no second call.
            Self::from_query(unsafe {
                GetCurrentPackageFullName(&mut length, std::ptr::null_mut())
            })
        })
    }

    #[cfg(any(test, not(debug_assertions)))]
    fn allows_external_updater(self) -> bool {
        self == Self::Standalone
    }
}

#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
pub(crate) fn enabled(plugins: &tauri::utils::config::PluginConfig, version: &str) -> bool {
    #[cfg(windows)]
    if !WindowsPackageIdentity::current().allows_external_updater() {
        return false;
    }
    configured(plugins, version)
}

fn updater_supported(app: &AppHandle) -> bool {
    #[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
    {
        enabled(&tauri::Manager::config(app).plugins, &current_version(app))
    }
    #[cfg(not(all(any(target_os = "macos", windows), not(debug_assertions))))]
    {
        let _ = app;
        false
    }
}

fn update_status_snapshot(
    app: &AppHandle,
    coordinator: &UpdateCoordinator,
    supported: bool,
) -> Result<UpdateStateDto, CommandError> {
    #[cfg(windows)]
    if WindowsPackageIdentity::current() == WindowsPackageIdentity::Packaged {
        // This notice uses the existing status diagnostic field. The renderer
        // localizes it in the heading instead of displaying an error alert.
        return Ok(UpdateStateDto {
            supported: false,
            current_version: current_version(app),
            phase: UpdatePhase::Idle,
            offer: None,
            downloaded_bytes: 0,
            total_bytes: None,
            last_checked_at_ms: None,
            next_auto_check_at_ms: None,
            error: Some("microsoft_store_managed".into()),
            blockers: Vec::new(),
        });
    }
    coordinator.snapshot(supported, current_version(app))
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
fn expected_rc_endpoints(version: &str) -> Option<Vec<String>> {
    let (base, rc) = version.split_once("-rc.")?;
    let mut base_parts = base.split('.');
    let valid_number = |part: &str| {
        !part.is_empty()
            && part.bytes().all(|byte| byte.is_ascii_digit())
            && (part == "0" || !part.starts_with('0'))
    };
    if !valid_number(base_parts.next()?)
        || !valid_number(base_parts.next()?)
        || !valid_number(base_parts.next()?)
        || base_parts.next().is_some()
        || !valid_number(rc)
        || rc == "0"
    {
        return None;
    }
    let next = rc.parse::<u64>().ok()?.checked_add(1)?;
    Some(vec![
        format!(
            "https://github.com/loupistai/loupist/releases/download/v{base}-rc.{next}/latest.json"
        ),
        STABLE_UPDATE_ENDPOINT.into(),
    ])
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
fn expected_update_endpoints(version: &str) -> Option<Vec<String>> {
    if let Some(endpoints) = expected_rc_endpoints(version) {
        return Some(endpoints);
    }
    let mut parts = version.split('.');
    let valid_number = |part: &str| {
        !part.is_empty()
            && part.bytes().all(|byte| byte.is_ascii_digit())
            && (part == "0" || !part.starts_with('0'))
    };
    (valid_number(parts.next()?)
        && valid_number(parts.next()?)
        && valid_number(parts.next()?)
        && parts.next().is_none())
    .then(|| vec![STABLE_UPDATE_ENDPOINT.into()])
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FeedStatus {
    Absent,
    Available,
    Fail,
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
fn classify_feed_status(status: u16) -> FeedStatus {
    match status {
        404 => FeedStatus::Absent,
        200..=299 => FeedStatus::Available,
        _ => FeedStatus::Fail,
    }
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
fn combine_feed_status(statuses: impl IntoIterator<Item = FeedStatus>) -> FeedStatus {
    let mut combined = FeedStatus::Absent;
    for status in statuses {
        match status {
            FeedStatus::Fail => return FeedStatus::Fail,
            FeedStatus::Available => combined = FeedStatus::Available,
            FeedStatus::Absent => {}
        }
    }
    combined
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
fn trusted_github_update_url(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.port(), None | Some(443))
        && url
            .host_str()
            .is_some_and(|host| host == "github.com" || host.ends_with(".githubusercontent.com"))
}

#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
async fn finish_before_deadline<T>(
    deadline: std::time::Duration,
    operation: impl std::future::Future<Output = T>,
) -> Result<T, tokio::time::error::Elapsed> {
    tokio::time::timeout(deadline, operation).await
}

#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
async fn bounded_update_check(
    app: &AppHandle,
) -> Result<Option<tauri_plugin_updater::Update>, CommandError> {
    use tauri_plugin_updater::UpdaterExt;

    let updater = app
        .updater_builder()
        .timeout(UPDATE_METADATA_REQUEST_TIMEOUT)
        .build()
        .map_err(|_| CommandError::unavailable("updater"))?;
    finish_before_deadline(UPDATE_METADATA_OPERATION_DEADLINE, updater.check())
        .await
        .map_err(|_| CommandError::new("update_check_failed", "update check timed out"))?
        .map_err(|_| CommandError::new("update_check_failed", "update check failed"))
}

#[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
async fn configured_feed_is_absent(app: &AppHandle) -> Result<bool, CommandError> {
    let version = current_version(app);
    let Some(expected_endpoints) = expected_rc_endpoints(&version) else {
        return Ok(false);
    };
    let configured_endpoints = tauri::Manager::config(app)
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("endpoints"))
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| CommandError::new("update_check_failed", "update check failed"))?;
    if configured_endpoints.len() != expected_endpoints.len()
        || configured_endpoints
            .iter()
            .zip(&expected_endpoints)
            .any(|(actual, expected)| actual.as_str() != Some(expected.as_str()))
    {
        return Err(CommandError::new(
            "update_check_failed",
            "update check failed",
        ));
    }

    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                attempt.error("too many updater feed redirects")
            } else if trusted_github_update_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .timeout(UPDATE_PREFLIGHT_REQUEST_TIMEOUT)
        .build()
        .map_err(|_| CommandError::new("update_check_failed", "update check failed"))?;

    let mut statuses = Vec::with_capacity(expected_endpoints.len());
    for endpoint in expected_endpoints {
        let response = client
            .get(endpoint)
            .header(reqwest::header::RANGE, "bytes=0-0")
            .send()
            .await
            .map_err(|_| CommandError::new("update_check_failed", "update check failed"))?;
        statuses.push(classify_feed_status(response.status().as_u16()));
    }
    match combine_feed_status(statuses) {
        FeedStatus::Absent => Ok(true),
        FeedStatus::Available => Ok(false),
        FeedStatus::Fail => Err(CommandError::new(
            "update_check_failed",
            "update check failed",
        )),
    }
}

#[cfg(any(test, all(any(target_os = "macos", windows), not(debug_assertions))))]
pub(crate) fn configured(
    plugins: &tauri::utils::config::PluginConfig,
    current_version: &str,
) -> bool {
    let Some(config) = plugins
        .0
        .get("updater")
        .and_then(serde_json::Value::as_object)
    else {
        return false;
    };
    if !config
        .get("pubkey")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|key| !key.trim().is_empty())
    {
        return false;
    }
    if config
        .get("requireSignedVersion")
        .and_then(serde_json::Value::as_bool)
        != Some(true)
    {
        return false;
    }
    let Some(endpoints) = config
        .get("endpoints")
        .and_then(serde_json::Value::as_array)
    else {
        return false;
    };
    let Some(expected) = expected_update_endpoints(current_version) else {
        return false;
    };
    endpoints.len() == expected.len()
        && endpoints
            .iter()
            .zip(expected)
            .all(|(actual, expected)| actual.as_str() == Some(expected.as_str()))
}

#[tauri::command(rename_all = "snake_case")]
pub fn update_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateStateDto, CommandError> {
    update_status_snapshot(&app, &state.updates, updater_supported(&app))
}

async fn check_for_updates(
    app: &AppHandle,
    coordinator: &UpdateCoordinator,
) -> Result<UpdateStateDto, CommandError> {
    #[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
    let checked = async {
        if configured_feed_is_absent(app).await? {
            return Ok(None);
        }
        let update = bounded_update_check(app).await?;
        Ok::<_, CommandError>(update.map(|update| {
            UpdateOfferDto {
                offer_id: uuid::Uuid::new_v4().to_string(),
                version: update.version,
                notes: update.body,
                published_at: update
                    .date
                    .and_then(|date| published_at(date.unix_timestamp(), date.nanosecond())),
            }
        }))
    }
    .await;

    #[cfg(not(all(any(target_os = "macos", windows), not(debug_assertions))))]
    let checked: Result<Option<UpdateOfferDto>, CommandError> = Ok(None);

    match checked {
        Ok(offer) => {
            coordinator.finish_check(offer, chrono::Utc::now().timestamp_millis())?;
            coordinator.snapshot(true, current_version(app))
        }
        Err(error) => match coordinator.fail_check(chrono::Utc::now().timestamp_millis()) {
            Ok(()) => Err(error),
            Err(persistence_error) => Err(persistence_error),
        },
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateStateDto, CommandError> {
    if !updater_supported(&app) {
        return update_status_snapshot(&app, &state.updates, false);
    }
    state
        .updates
        .begin_check(CheckTrigger::Manual, chrono::Utc::now().timestamp_millis())?;
    check_for_updates(&app, &state.updates).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_install(
    app: AppHandle,
    state: State<'_, AppState>,
    request: UpdateInstallRequest,
) -> Result<UpdateInstallResult, CommandError> {
    if uuid::Uuid::parse_str(&request.offer_id).is_err() {
        return Err(CommandError::invalid("update offer is invalid"));
    }
    if !updater_supported(&app) {
        return Err(CommandError::unavailable("updater"));
    }

    let offer = state.updates.begin_install(&request.offer_id)?;
    let maintenance = match state.maintenance.begin_update() {
        Ok(maintenance) => maintenance,
        Err(blockers) => {
            state.updates.install_blocked(blockers.clone());
            return Ok(UpdateInstallResult {
                outcome: UpdateInstallOutcome::Blocked,
                blockers,
            });
        }
    };
    #[cfg(all(any(target_os = "macos", windows), not(debug_assertions)))]
    {
        let confirmed = confirm_install(
            &app,
            confirmation_dialog(
                &request.confirmation,
                &current_version(&app),
                &offer.version,
            ),
        )
        .await;
        if !confirmed {
            drop(maintenance);
            state.updates.install_cancelled();
            return Ok(UpdateInstallResult {
                outcome: UpdateInstallOutcome::Cancelled,
                blockers: Vec::new(),
            });
        }

        let update = match async {
            if configured_feed_is_absent(&app).await? {
                return Err(CommandError::not_found("update"));
            }
            bounded_update_check(&app)
                .await?
                .ok_or_else(|| CommandError::not_found("update"))
        }
        .await
        {
            Ok(update) if update.version == offer.version => update,
            Ok(_) => {
                drop(maintenance);
                state.updates.install_failed(
                    "The available update changed. Check again before installing.",
                    true,
                );
                return Err(CommandError::conflict(
                    "the available update changed; check again before installing",
                ));
            }
            Err(error) => {
                drop(maintenance);
                state
                    .updates
                    .install_failed("Could not verify the update. Try again.", false);
                return Err(error);
            }
        };

        state.updates.start_download();
        let progress = state.updates.clone();
        let mut downloaded_bytes = 0_u64;
        let mut update = update;
        update.timeout = Some(UPDATE_PACKAGE_REQUEST_TIMEOUT);
        let package = match finish_before_deadline(
            UPDATE_PACKAGE_OPERATION_DEADLINE,
            update.download(
                move |chunk_bytes, total_bytes| {
                    downloaded_bytes = downloaded_bytes.saturating_add(chunk_bytes as u64);
                    progress.record_download(downloaded_bytes, total_bytes);
                },
                || {},
            ),
        )
        .await
        {
            Ok(Ok(package)) => package,
            Ok(Err(_)) => {
                drop(maintenance);
                state
                    .updates
                    .install_failed("Could not download the update. Try again.", false);
                return Err(CommandError::new(
                    "update_download_failed",
                    "update download failed",
                ));
            }
            Err(_) => {
                drop(maintenance);
                state
                    .updates
                    .install_failed("The update download timed out. Try again.", false);
                return Err(CommandError::new(
                    "update_download_failed",
                    "update download timed out",
                ));
            }
        };
        state.updates.download_finished();
        #[cfg(windows)]
        {
            match finish_windows_install(
                &state.updates,
                maintenance,
                Some(&state.artifacts.app_data_dir),
                &package,
                || state.shutdown(),
                |bytes| {
                    update.install(bytes).map_err(|_| {
                        CommandError::new("update_install_failed", "update installation failed")
                    })
                },
                || app.restart(),
            )
            .await
            {
                Ok(()) => unreachable!("app.restart exits before returning"),
                Err(error) => Err(error),
            }
        }
        #[cfg(not(windows))]
        {
            if update.install(package).is_err() {
                drop(maintenance);
                state
                    .updates
                    .install_failed("Could not install the update. Try again.", false);
                return Err(CommandError::new(
                    "update_install_failed",
                    "update installation failed",
                ));
            }
            state.updates.restarting();
            // Tauri can bypass the exit callback if it cannot request a restart
            // through the event loop. Settle workers before asking it to restart.
            if state.shutdown().await.is_err() {
                eprintln!("Loupist shutdown did not finish draining work");
            }
            drop(maintenance);
            app.restart();
        }
    }

    #[cfg(not(all(any(target_os = "macos", windows), not(debug_assertions))))]
    {
        let _ = (app, offer, maintenance, request.confirmation);
        state
            .updates
            .install_failed("Automatic updates are unavailable in this build.", false);
        Err(CommandError::unavailable("updater"))
    }
}

pub fn start_auto_update_loop(app: AppHandle, coordinator: UpdateCoordinator) {
    if !updater_supported(&app) {
        return;
    }
    let launch_check = coordinator
        .begin_check(
            CheckTrigger::Launch(app.package_info()),
            chrono::Utc::now().timestamp_millis(),
        )
        .unwrap_or(false);
    tauri::async_runtime::spawn(async move {
        if launch_check {
            let _ = check_for_updates(&app, &coordinator).await;
        }
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(15 * 60)).await;
            let now_ms = chrono::Utc::now().timestamp_millis();
            if coordinator
                .begin_check(CheckTrigger::Automatic, now_ms)
                .unwrap_or(false)
            {
                let _ = check_for_updates(&app, &coordinator).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use super::*;
    use tauri::utils::config::PluginConfig;

    const CHECKED_AT: i64 = 1_800_000_000_000;

    #[cfg(windows)]
    #[test]
    fn only_an_unpackaged_windows_process_can_use_the_external_updater() {
        use windows_sys::Win32::Foundation::{
            APPMODEL_ERROR_NO_PACKAGE, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER,
            ERROR_SUCCESS,
        };

        for (status, expected, allowed) in [
            (
                APPMODEL_ERROR_NO_PACKAGE,
                WindowsPackageIdentity::Standalone,
                true,
            ),
            (
                ERROR_INSUFFICIENT_BUFFER,
                WindowsPackageIdentity::Packaged,
                false,
            ),
            (ERROR_SUCCESS, WindowsPackageIdentity::Packaged, false),
            (ERROR_ACCESS_DENIED, WindowsPackageIdentity::Unknown, false),
        ] {
            let identity = WindowsPackageIdentity::from_query(status);
            assert_eq!(identity, expected);
            assert_eq!(identity.allows_external_updater(), allowed);
        }
    }

    fn package(version: &str) -> tauri::PackageInfo {
        tauri::PackageInfo {
            name: "Loupist".into(),
            version: version.parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "loupist",
        }
    }

    fn offer(version: &str) -> UpdateOfferDto {
        UpdateOfferDto {
            offer_id: uuid::Uuid::new_v4().to_string(),
            version: version.into(),
            notes: None,
            published_at: None,
        }
    }

    fn store_with_offer() -> Arc<SqliteStore> {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        let coordinator = UpdateCoordinator::new(store.clone()).unwrap();
        assert!(coordinator
            .begin_check(CheckTrigger::Manual, CHECKED_AT - 1)
            .unwrap());
        coordinator
            .finish_check(Some(offer("0.1.10")), CHECKED_AT)
            .unwrap();
        store
    }

    fn words() -> serde_json::Value {
        serde_json::json!({
            "title": "Loupist 업데이트 설치",
            "message": "Loupist를 업데이트하시겠습니까?",
            "install": "설치 후 다시 시작",
            "cancel": "취소"
        })
    }

    #[test]
    fn install_request_accepts_only_an_opaque_offer_id() {
        assert!(
            serde_json::from_value::<UpdateInstallRequest>(serde_json::json!({
                "offer_id": uuid::Uuid::new_v4().to_string(),
                "confirmation": words()
            }))
            .is_ok()
        );
        assert!(
            serde_json::from_value::<UpdateInstallRequest>(serde_json::json!({
                "offer_id": uuid::Uuid::new_v4().to_string(),
                "confirmation": words(),
                "url": "https://attacker.invalid/update"
            }))
            .is_err()
        );
    }

    #[test]
    fn the_install_confirmation_speaks_the_interface_language_and_states_the_versions() {
        let text: UpdateConfirmationText = serde_json::from_value(words()).unwrap();
        let dialog = confirmation_dialog(&text, "0.1.0-rc.2", "0.1.0-rc.3");
        assert_eq!(dialog.title, "Loupist 업데이트 설치");
        assert_eq!(dialog.install, "설치 후 다시 시작");
        assert_eq!(dialog.cancel, "취소");
        assert!(dialog
            .message
            .starts_with("Loupist를 업데이트하시겠습니까?"));
        assert!(dialog.message.ends_with("0.1.0-rc.2 → 0.1.0-rc.3"));

        // Unusable words fall back to English; equal buttons cannot be told apart.
        let blank = UpdateConfirmationText {
            title: "\n\t".into(),
            message: String::new(),
            install: "Same".into(),
            cancel: "Same".into(),
        };
        let dialog = confirmation_dialog(&blank, "1", "2");
        assert_eq!(dialog.title, "Install Loupist update");
        assert_eq!(
            (dialog.install.as_str(), dialog.cancel.as_str()),
            ("Install", "Cancel")
        );
        assert!(dialog.message.ends_with("1 → 2"));
        let long = UpdateConfirmationText {
            title: "t".repeat(500),
            message: "m".repeat(5000),
            install: "i".repeat(500),
            cancel: "c".repeat(500),
        };
        let dialog = confirmation_dialog(&long, "1", "2");
        assert_eq!(dialog.title.chars().count(), 80);
        assert_eq!(dialog.install.chars().count(), 40);
        assert!(dialog.message.chars().count() <= 800 + 10);
    }

    #[test]
    fn the_release_date_reaches_the_renderer_in_a_parseable_form() {
        // 2026-11-14 08:50:41 UTC, as the feed published rc.3.
        assert_eq!(
            published_at(1_794_646_241, 0).as_deref(),
            Some("2026-11-14T08:50:41Z")
        );
    }

    #[test]
    fn updater_requires_the_exact_signed_feed_config_for_the_current_version() {
        let config = |updater: serde_json::Value| {
            PluginConfig(HashMap::from([("updater".to_owned(), updater)]))
        };
        assert!(!configured(&PluginConfig::default(), "0.0.1"));
        assert!(!configured(
            &config(serde_json::json!({"windows": {"installMode": "passive"}})),
            "0.0.1"
        ));
        let signed = config(serde_json::json!({
            "pubkey": "test-public-key",
            "endpoints": [STABLE_UPDATE_ENDPOINT]
        }));
        assert!(
            !configured(&signed, "0.0.1"),
            "updater config must require the signed release version"
        );
        let bound = config(serde_json::json!({
            "pubkey": "test-public-key",
            "requireSignedVersion": true,
            "endpoints": [STABLE_UPDATE_ENDPOINT]
        }));
        assert!(configured(&bound, "0.0.1"));
        assert!(!configured(&bound, "0.0.1-rc.1"));
    }

    #[test]
    fn rc_endpoints_include_the_exact_next_rc_then_stable() {
        assert_eq!(
            expected_rc_endpoints("1.0.0-rc.1").unwrap(),
            vec![
                "https://github.com/loupistai/loupist/releases/download/v1.0.0-rc.2/latest.json",
                "https://github.com/loupistai/loupist/releases/latest/download/latest.json",
            ]
        );
        for version in [
            "1.0.0",
            "1.0.0-beta.1",
            "1.0.0-rc.0",
            "1.0.0-rc.01",
            "1.0.0-rc.1+build",
        ] {
            assert!(expected_rc_endpoints(version).is_none(), "{version}");
        }
    }

    #[test]
    fn only_404_is_absent_and_other_failures_are_closed() {
        assert_eq!(classify_feed_status(404), FeedStatus::Absent);
        assert_eq!(classify_feed_status(200), FeedStatus::Available);
        assert_eq!(classify_feed_status(403), FeedStatus::Fail);
        assert_eq!(
            combine_feed_status([FeedStatus::Absent, FeedStatus::Available]),
            FeedStatus::Available
        );
        assert_eq!(
            combine_feed_status([FeedStatus::Available, FeedStatus::Fail]),
            FeedStatus::Fail
        );
    }

    #[test]
    fn updater_feed_redirects_stay_on_trusted_https_github_hosts() {
        for (url, trusted) in [
            (
                "https://github.com/loupistai/loupist/releases/download/v1.0.0-rc.2/latest.json",
                true,
            ),
            (
                "https://release-assets.githubusercontent.com/path?token=opaque",
                true,
            ),
            ("https://githubusercontent.com.evil.test/path", false),
            ("http://github.com/path", false),
            ("https://user@github.com/path", false),
        ] {
            assert_eq!(
                trusted_github_update_url(&url.parse().unwrap()),
                trusted,
                "{url}"
            );
        }
    }

    #[test]
    fn native_schedule_persists_success_and_failure_backoff() {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        let coordinator = UpdateCoordinator::new(store.clone()).unwrap();
        let now = 1_800_000_000_000_i64;

        assert!(coordinator
            .begin_check(CheckTrigger::Automatic, now)
            .unwrap());
        coordinator.fail_check(now + 1).unwrap();
        let retry_at = store
            .get_update_schedule()
            .unwrap()
            .unwrap()
            .next_auto_check_at_ms;
        assert!(retry_at >= now + RETRY_DELAYS_MS[0]);

        let reloaded = UpdateCoordinator::new(store.clone()).unwrap();
        assert!(!reloaded
            .begin_check(CheckTrigger::Automatic, now + 2)
            .unwrap());
        assert!(reloaded.begin_check(CheckTrigger::Manual, now + 2).unwrap());
        reloaded.finish_check(None, now + 3).unwrap();

        let schedule = store.get_update_schedule().unwrap().unwrap();
        assert_eq!(schedule.failure_count, 0);
        assert_eq!(
            schedule.next_auto_check_at_ms,
            now + 3 + SUCCESS_INTERVAL_MS
        );
    }

    #[test]
    fn launch_rechecks_a_remembered_offer_and_exposes_only_the_fresh_offer() {
        let store = store_with_offer();
        let reloaded = UpdateCoordinator::new(store).unwrap();
        let current = package("0.1.9");
        assert!(reloaded
            .begin_check(CheckTrigger::Launch(&current), CHECKED_AT + 1)
            .unwrap());
        let checking = reloaded
            .snapshot(true, current.version.to_string())
            .unwrap();
        assert_eq!(checking.phase, UpdatePhase::Checking);
        assert_eq!(checking.offer, None);
        assert_eq!(checking.error, None);
        assert!(!reloaded
            .begin_check(CheckTrigger::Automatic, CHECKED_AT + 2)
            .unwrap());
        assert_eq!(
            reloaded
                .begin_check(CheckTrigger::Manual, CHECKED_AT + 2)
                .unwrap_err()
                .code,
            "update_busy"
        );

        let fresh = offer("0.1.10");
        reloaded
            .finish_check(Some(fresh.clone()), CHECKED_AT + 3)
            .unwrap();
        let checked = reloaded
            .snapshot(true, current.version.to_string())
            .unwrap();
        assert_eq!(checked.phase, UpdatePhase::Idle);
        assert_eq!(checked.offer, Some(fresh));
        assert_eq!(
            checked.next_auto_check_at_ms,
            Some(CHECKED_AT + 3 + SUCCESS_INTERVAL_MS)
        );
    }

    #[test]
    fn offline_launch_keeps_the_remembered_offer_and_the_failure_backoff() {
        let store = store_with_offer();
        let current = package("0.1.9");
        let reloaded = UpdateCoordinator::new(store.clone()).unwrap();
        assert!(reloaded
            .begin_check(CheckTrigger::Launch(&current), CHECKED_AT + 1)
            .unwrap());
        reloaded.fail_check(CHECKED_AT + 2).unwrap();
        let failed = reloaded
            .snapshot(true, current.version.to_string())
            .unwrap();
        assert_eq!(failed.phase, UpdatePhase::Idle);
        assert_eq!(failed.offer, None);
        assert_eq!(
            failed.error.as_deref(),
            Some("Could not check for updates. Loupist will retry.")
        );
        let retry_at = CHECKED_AT + 2 + retry_delay_ms(0, CHECKED_AT + 2);
        assert_eq!(failed.next_auto_check_at_ms, Some(retry_at));
        let schedule = store.get_update_schedule().unwrap().unwrap();
        assert_eq!(schedule.last_offered_version.as_deref(), Some("0.1.10"));
        assert!(!reloaded
            .begin_check(CheckTrigger::Automatic, retry_at - 1)
            .unwrap());
        drop(reloaded);

        let relaunched_offline = UpdateCoordinator::new(store.clone()).unwrap();
        assert!(relaunched_offline
            .begin_check(CheckTrigger::Launch(&current), CHECKED_AT + 3)
            .unwrap());
        relaunched_offline.fail_check(CHECKED_AT + 4).unwrap();

        let retry_at = CHECKED_AT + 4 + retry_delay_ms(1, CHECKED_AT + 4);
        assert!(relaunched_offline
            .begin_check(CheckTrigger::Automatic, retry_at)
            .unwrap());
        relaunched_offline.finish_check(None, retry_at + 1).unwrap();
        let no_offer = relaunched_offline
            .snapshot(true, current.version.to_string())
            .unwrap();
        assert_eq!(no_offer.last_checked_at_ms, Some(retry_at + 1));
        assert_eq!(no_offer.offer, None);
        assert_eq!(no_offer.error, None);
        let schedule = store.get_update_schedule().unwrap().unwrap();
        assert_eq!(schedule.last_offered_version, None);
    }

    #[test]
    fn launch_clears_an_installed_or_superseded_offer_without_an_extra_check() {
        for version in ["0.1.10", "0.2.0"] {
            let store = store_with_offer();
            let reloaded = UpdateCoordinator::new(store.clone()).unwrap();
            assert!(!reloaded
                .begin_check(CheckTrigger::Launch(&package(version)), CHECKED_AT + 1)
                .unwrap());
            let status = reloaded.snapshot(true, version.into()).unwrap();
            assert_eq!(status.phase, UpdatePhase::Idle);
            assert_eq!(status.offer, None);
            assert_eq!(status.last_checked_at_ms, None);
            assert_eq!(
                status.next_auto_check_at_ms,
                Some(CHECKED_AT + SUCCESS_INTERVAL_MS)
            );
            let schedule = store.get_update_schedule().unwrap().unwrap();
            assert_eq!(schedule.last_offered_version, None);
        }
    }

    #[test]
    fn background_checks_wait_four_hours_after_a_successful_check() {
        assert_eq!(SUCCESS_INTERVAL_MS, 4 * 60 * 60 * 1_000);
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        let coordinator = UpdateCoordinator::new(store).unwrap();
        assert!(coordinator
            .begin_check(CheckTrigger::Manual, CHECKED_AT - 1)
            .unwrap());
        coordinator.finish_check(None, CHECKED_AT).unwrap();

        let due_at = CHECKED_AT + SUCCESS_INTERVAL_MS;
        assert!(!coordinator
            .begin_check(CheckTrigger::Automatic, due_at - 1)
            .unwrap());
        let waiting = coordinator.snapshot(true, "0.1.9".into()).unwrap();
        assert_eq!(waiting.phase, UpdatePhase::Idle);
        assert_eq!(waiting.next_auto_check_at_ms, Some(due_at));
        assert!(coordinator
            .begin_check(CheckTrigger::Automatic, due_at)
            .unwrap());
    }

    #[test]
    fn launch_rechecks_once_fifteen_minutes_have_passed_since_a_successful_check() {
        assert_eq!(LAUNCH_RECHECK_MIN_MS, 15 * 60 * 1_000);
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        let coordinator = UpdateCoordinator::new(store.clone()).unwrap();
        assert!(coordinator
            .begin_check(CheckTrigger::Manual, CHECKED_AT - 1)
            .unwrap());
        coordinator.finish_check(None, CHECKED_AT).unwrap();
        let current = package("0.1.9");

        let quiet = UpdateCoordinator::new(store.clone()).unwrap();
        let too_soon = CHECKED_AT + LAUNCH_RECHECK_MIN_MS - 1;
        assert!(!quiet
            .begin_check(CheckTrigger::Launch(&current), too_soon)
            .unwrap());
        assert_eq!(
            quiet
                .snapshot(true, current.version.to_string())
                .unwrap()
                .phase,
            UpdatePhase::Idle
        );

        let ready = UpdateCoordinator::new(store).unwrap();
        assert!(ready
            .begin_check(
                CheckTrigger::Launch(&current),
                CHECKED_AT + LAUNCH_RECHECK_MIN_MS
            )
            .unwrap());
        assert_eq!(
            ready
                .snapshot(true, current.version.to_string())
                .unwrap()
                .phase,
            UpdatePhase::Checking
        );
    }

    #[test]
    fn launch_keeps_failure_backoff_and_a_recent_attempt() {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        let coordinator = UpdateCoordinator::new(store.clone()).unwrap();
        assert!(coordinator
            .begin_check(CheckTrigger::Manual, CHECKED_AT - 1)
            .unwrap());
        coordinator.finish_check(None, CHECKED_AT).unwrap();
        let failed_at = CHECKED_AT + LAUNCH_RECHECK_MIN_MS;
        assert!(coordinator
            .begin_check(CheckTrigger::Manual, failed_at)
            .unwrap());
        coordinator.fail_check(failed_at + 1).unwrap();
        let current = package("0.1.9");
        let retry_at = failed_at + 1 + retry_delay_ms(0, failed_at + 1);
        assert!(!coordinator
            .begin_check(CheckTrigger::Launch(&current), retry_at - 1)
            .unwrap());
        assert!(!coordinator
            .begin_check(CheckTrigger::Automatic, retry_at - 1)
            .unwrap());
        assert!(coordinator
            .begin_check(CheckTrigger::Launch(&current), retry_at)
            .unwrap());

        let crashed = Arc::new(SqliteStore::open_in_memory().unwrap());
        let started = UpdateCoordinator::new(crashed.clone()).unwrap();
        assert!(started
            .begin_check(CheckTrigger::Manual, CHECKED_AT - 1)
            .unwrap());
        started.finish_check(None, CHECKED_AT).unwrap();
        let attempt_at = CHECKED_AT + LAUNCH_RECHECK_MIN_MS;
        assert!(started
            .begin_check(CheckTrigger::Launch(&current), attempt_at)
            .unwrap());
        drop(started);
        let relaunched = UpdateCoordinator::new(crashed).unwrap();
        assert!(!relaunched
            .begin_check(CheckTrigger::Launch(&current), attempt_at + 1)
            .unwrap());
        assert!(relaunched
            .begin_check(
                CheckTrigger::Launch(&current),
                attempt_at + LAUNCH_RECHECK_MIN_MS
            )
            .unwrap());
    }

    #[test]
    fn a_stored_schedule_without_an_offer_version_loads_as_no_offer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("loupist.sqlite3");
        let store = SqliteStore::open(&path).unwrap();
        let due_at = CHECKED_AT + SUCCESS_INTERVAL_MS;
        let old_schedule = serde_json::json!({
            "schema_version": 1,
            "failure_count": 0,
            "last_attempt_at_ms": CHECKED_AT - 1,
            "last_successful_check_at_ms": CHECKED_AT,
            "next_auto_check_at_ms": due_at,
        });
        store
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO app_settings (id, data_json) VALUES ('update', ?1)",
                [old_schedule.to_string()],
            )
            .unwrap();
        drop(store);

        let reloaded = UpdateCoordinator::new(Arc::new(SqliteStore::open(&path).unwrap())).unwrap();
        let current = package("0.1.9");
        assert!(!reloaded
            .begin_check(CheckTrigger::Launch(&current), CHECKED_AT + 1)
            .unwrap());
        let status = reloaded
            .snapshot(true, current.version.to_string())
            .unwrap();
        assert_eq!(status.phase, UpdatePhase::Idle);
        assert_eq!(status.offer, None);
        assert_eq!(status.last_checked_at_ms, Some(CHECKED_AT));
        assert_eq!(status.next_auto_check_at_ms, Some(due_at));
    }

    #[test]
    fn schedule_commit_failures_leave_the_committed_state_and_no_offer() {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        let coordinator = UpdateCoordinator::new(store.clone()).unwrap();
        let assert_unchanged = |committed: &PersistedUpdateSchedule| {
            let state = coordinator.lock().unwrap();
            assert_eq!(state.phase, UpdatePhase::Idle);
            assert_eq!(state.offer, None);
            assert_eq!(&state.schedule, committed);
            assert!(state.error.is_some());
        };

        // Negative clocks fail schedule validation, a real store-commit failure.
        assert_eq!(
            coordinator
                .begin_check(CheckTrigger::Manual, -1)
                .unwrap_err()
                .code,
            "internal"
        );
        assert_unchanged(&PersistedUpdateSchedule::default());

        let now = 1_800_000_000_000_i64;
        coordinator.begin_check(CheckTrigger::Manual, now).unwrap();
        let committed = store.get_update_schedule().unwrap().unwrap();
        assert!(coordinator.finish_check(Some(offer("1.0.1")), -1).is_err());
        assert_unchanged(&committed);

        coordinator.begin_check(CheckTrigger::Manual, now).unwrap();
        let committed = store.get_update_schedule().unwrap().unwrap();
        assert!(coordinator.fail_check(-1_000_000_000_000_000).is_err());
        assert_unchanged(&committed);
        assert_eq!(store.get_update_schedule().unwrap().unwrap(), committed);
    }

    #[test]
    fn install_confirmation_accepts_custom_label_or_windows_ok_fallback() {
        assert!(confirmed_install_result(
            &rfd::MessageDialogResult::Custom("Install and restart".into()),
            "Install and restart"
        ));
        assert!(confirmed_install_result(
            &rfd::MessageDialogResult::Ok,
            "Install and restart"
        ));
        assert!(!confirmed_install_result(
            &rfd::MessageDialogResult::Custom("Cancel".into()),
            "Install and restart"
        ));
        assert!(!confirmed_install_result(
            &rfd::MessageDialogResult::Cancel,
            "Install and restart"
        ));
    }

    fn minimal_pe_bytes() -> Vec<u8> {
        let mut bytes = vec![0u8; 2048];
        bytes[0] = b'M';
        bytes[1] = b'Z';
        bytes[0x3c..0x40].copy_from_slice(&(0x80u32).to_le_bytes());
        bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
        bytes
    }

    #[tokio::test]
    async fn windows_install_failure_releases_maintenance_persists_error_and_recovers() {
        use crate::runs::maintenance::{
            MaintenanceActivityKind, MaintenanceBlocker, MaintenanceCoordinator,
        };
        use std::sync::atomic::{AtomicBool, Ordering};

        let store = store_with_offer();
        let data_dir = tempfile::tempdir().unwrap();
        let updates =
            UpdateCoordinator::new_in(store.clone(), data_dir.path().to_path_buf()).unwrap();
        updates
            .begin_check(CheckTrigger::Manual, CHECKED_AT)
            .unwrap();
        updates
            .finish_check(Some(offer("0.1.10")), CHECKED_AT + 1)
            .unwrap();
        let maintenance = MaintenanceCoordinator::default();

        // 1. Invalid installer bytes fail BEFORE shutdown without consuming maintenance.
        let offer_id = updates
            .snapshot(true, "0.1.9".into())
            .unwrap()
            .offer
            .unwrap()
            .offer_id;
        updates.begin_install(&offer_id).unwrap();
        let lease = maintenance.begin_update().unwrap();
        let shutdown_called = Arc::new(AtomicBool::new(false));
        let restart_called = Arc::new(AtomicBool::new(false));
        let sc = shutdown_called.clone();
        let rc = restart_called.clone();
        let err = finish_windows_install(
            &updates,
            lease,
            Some(data_dir.path()),
            b"not-a-pe",
            move || async move {
                sc.store(true, Ordering::SeqCst);
                Ok(())
            },
            |_| Ok(()),
            move || {
                rc.store(true, Ordering::SeqCst);
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "update_install_failed");
        assert!(!shutdown_called.load(Ordering::SeqCst));
        assert!(!restart_called.load(Ordering::SeqCst));
        assert!(maintenance
            .admit_activity(MaintenanceBlocker {
                id: "job-after-invalid".into(),
                kind: "chat".into(),
                label: "job".into(),
            })
            .is_ok());

        // 2. Failed shutdown drain triggers irreversible recovery: persists DrainFailed,
        // skips installer launch, releases maintenance, and calls restart().
        updates
            .begin_check(CheckTrigger::Manual, CHECKED_AT + 2)
            .unwrap();
        updates
            .finish_check(Some(offer("0.1.10")), CHECKED_AT + 3)
            .unwrap();
        let offer_id = updates
            .snapshot(true, "0.1.9".into())
            .unwrap()
            .offer
            .unwrap()
            .offer_id;
        updates.begin_install(&offer_id).unwrap();
        let lease = maintenance.begin_update().unwrap();
        let install_called = Arc::new(AtomicBool::new(false));
        let ic = install_called.clone();
        let rc = restart_called.clone();
        let drain_err = finish_windows_install(
            &updates,
            lease,
            Some(data_dir.path()),
            &minimal_pe_bytes(),
            || async { Err(CommandError::internal("drain timed out")) },
            move |_| {
                ic.store(true, Ordering::SeqCst);
                Ok(())
            },
            move || {
                rc.store(true, Ordering::SeqCst);
            },
        )
        .await
        .unwrap_err();
        assert_eq!(drain_err.code, "internal");
        assert!(!install_called.load(Ordering::SeqCst));
        assert!(restart_called.load(Ordering::SeqCst));
        assert!(maintenance.begin_update().is_ok());
        let recovered_drain =
            UpdateCoordinator::new_in(store.clone(), data_dir.path().to_path_buf()).unwrap();
        let drain_state = recovered_drain.snapshot(true, "0.1.9".into()).unwrap();
        assert!(drain_state
            .error
            .as_deref()
            .is_some_and(|e| e.contains("pause active work")));
        assert!(!data_dir.path().join(UPDATE_INSTALL_ERROR_FILE).exists());
        restart_called.store(false, Ordering::SeqCst);

        // 3. Post-drain installer launch failure persists error, clears Restarting,
        // releases maintenance, requests restart, and next launch recovers & surfaces error.
        updates
            .begin_check(CheckTrigger::Manual, CHECKED_AT + 4)
            .unwrap();
        updates
            .finish_check(Some(offer("0.1.10")), CHECKED_AT + 5)
            .unwrap();
        let offer_id = updates
            .snapshot(true, "0.1.9".into())
            .unwrap()
            .offer
            .unwrap()
            .offer_id;
        updates.begin_install(&offer_id).unwrap();
        let lease = maintenance.begin_update().unwrap();
        let rc = restart_called.clone();
        let launch_err = finish_windows_install(
            &updates,
            lease,
            Some(data_dir.path()),
            &minimal_pe_bytes(),
            || async { Ok(()) },
            |_| {
                Err(CommandError::new(
                    "update_install_failed",
                    "ShellExecuteW failed",
                ))
            },
            move || {
                rc.store(true, Ordering::SeqCst);
            },
        )
        .await
        .unwrap_err();
        assert_eq!(launch_err.code, "update_install_failed");
        assert!(restart_called.load(Ordering::SeqCst));
        assert!(maintenance
            .admit_kind(MaintenanceActivityKind::KeychainMutation)
            .is_ok());
        assert_eq!(
            updates.snapshot(true, "0.1.9".into()).unwrap().phase,
            UpdatePhase::Idle
        );

        // Relaunch reads and clears persisted error so user can retry or run jobs.
        let reloaded =
            UpdateCoordinator::new_in(store.clone(), data_dir.path().to_path_buf()).unwrap();
        let state = reloaded.snapshot(true, "0.1.9".into()).unwrap();
        assert_eq!(state.phase, UpdatePhase::Idle);
        assert!(state
            .error
            .as_deref()
            .is_some_and(|e| e.contains("Could not install")));
        assert!(!data_dir.path().join(UPDATE_INSTALL_ERROR_FILE).exists());

        // 4. Real partially-drained AppState recovery: failed shutdown closes stores,
        // persists DrainFailed, triggers restart, and relaunch recovers + runs a new job.
        let recovery_dir = tempfile::tempdir().unwrap();
        let app_state = AppState::for_folder_test(recovery_dir.path().to_path_buf());
        assert!(!app_state.store.folders_closed());
        let _ = app_state
            .exit_shutdown
            .set(Err(CommandError::internal("simulated drain failure")));
        app_state
            .updates
            .begin_check(CheckTrigger::Manual, CHECKED_AT + 6)
            .unwrap();
        app_state
            .updates
            .finish_check(Some(offer("0.1.10")), CHECKED_AT + 7)
            .unwrap();
        let offer_id = app_state
            .updates
            .snapshot(true, "0.1.9".into())
            .unwrap()
            .offer
            .unwrap()
            .offer_id;
        app_state.updates.begin_install(&offer_id).unwrap();
        let lease = app_state.maintenance.begin_update().unwrap();
        let state_restart = Arc::new(AtomicBool::new(false));
        let sr = state_restart.clone();
        let err = finish_windows_install(
            &app_state.updates,
            lease,
            Some(&app_state.artifacts.app_data_dir),
            &minimal_pe_bytes(),
            || app_state.shutdown(),
            |_| Ok(()),
            move || {
                sr.store(true, Ordering::SeqCst);
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "internal");
        assert!(state_restart.load(Ordering::SeqCst));
        assert!(app_state.store.folders_closed());
        assert!(app_state.maintenance.begin_update().is_ok());

        app_state.close_for_restart_test();
        let recovered = AppState::for_folder_test(recovery_dir.path().to_path_buf());
        let recovered_snapshot = recovered.updates.snapshot(true, "0.1.9".into()).unwrap();
        assert_eq!(recovered_snapshot.phase, UpdatePhase::Idle);
        assert_eq!(
            recovered_snapshot.error.as_deref(),
            Some("Could not pause active work before updating. Try again.")
        );
        assert!(!recovery_dir.path().join(UPDATE_INSTALL_ERROR_FILE).exists());
        assert!(recovered.maintenance.begin_update().is_ok());
        let post_recovery_job = recovered
            .register_run(
                "post-recovery-job".into(),
                "loupist".into(),
                crate::runs::coordinator::RunKind::Chat,
                crate::runs::coordinator::RunTarget::ChatThread("thread".into()),
            )
            .unwrap();
        drop(post_recovery_job);
    }

    #[test]
    fn persisted_install_error_rejects_symlinks_and_arbitrary_contents() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join(UPDATE_INSTALL_ERROR_FILE);

        // Arbitrary or oversized contents are ignored rather than surfaced verbatim.
        std::fs::write(&marker, "arbitrary attacker message").unwrap();
        assert_eq!(take_persisted_install_error(dir.path()), None);
        assert!(!marker.exists());

        std::fs::write(&marker, "x".repeat(256)).unwrap();
        assert_eq!(take_persisted_install_error(dir.path()), None);
        assert!(!marker.exists());

        #[cfg(unix)]
        {
            let outside_secret = dir.path().join("outside-target.txt");
            std::fs::write(&outside_secret, "drain_failed").unwrap();
            std::os::unix::fs::symlink(&outside_secret, &marker).unwrap();

            assert_eq!(take_persisted_install_error(dir.path()), None);
            assert_eq!(
                std::fs::read_to_string(&outside_secret).unwrap(),
                "drain_failed"
            );
            assert!(std::fs::symlink_metadata(&marker)
                .unwrap()
                .file_type()
                .is_symlink());

            persist_install_error(dir.path(), UpdateInstallErrorCode::InstallerLaunchFailed);
            assert_eq!(
                std::fs::read_to_string(&outside_secret).unwrap(),
                "drain_failed"
            );
        }
    }

    #[test]
    fn persisted_install_error_failure_preserves_previous_marker_and_cleans_temp() {
        let dir = tempfile::tempdir().unwrap();
        persist_install_error(dir.path(), UpdateInstallErrorCode::DrainFailed);

        let err = persist_install_error_with_stage(
            dir.path(),
            UpdateInstallErrorCode::InstallerLaunchFailed,
            |_, _| Err(std::io::Error::other("simulated disk full")),
        )
        .unwrap_err();
        assert!(err.to_string().contains("simulated disk full"));

        // Temporary staging file must be cleaned up and no `.tmp` left behind.
        let leftover_tmp = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"));
        assert!(!leftover_tmp);

        // Previous valid marker must remain intact after failed replacement.
        assert_eq!(
            take_persisted_install_error(dir.path()),
            Some(UpdateInstallErrorCode::DrainFailed.message().to_owned())
        );

        // Subsequent successful atomic replacement overwrites cleanly.
        persist_install_error(dir.path(), UpdateInstallErrorCode::DrainFailed);
        persist_install_error(dir.path(), UpdateInstallErrorCode::InstallerLaunchFailed);
        assert_eq!(
            take_persisted_install_error(dir.path()),
            Some(
                UpdateInstallErrorCode::InstallerLaunchFailed
                    .message()
                    .to_owned()
            )
        );
    }
}
