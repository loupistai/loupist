//! Verify an installed official client before executing it.
//! On macOS, `agy` is staged into a private non-writable file and verified
//! against Google LLC's Apple Developer ID signature (`EQHXZ8M8AV`), bundle
//! identifier (`cli`), Hardened Runtime flag, and native Mach-O architecture.
//! Windows verifies the staged native PE with Authenticode and pins it through job exit.
//! This entry point has no message, tool, credential, path or CLI argument input.
use super::{client_location, OfficialClient};
use crate::app::CommandError;
use serde::{Deserialize, Serialize};
use std::{io, path::Path};
use tauri::Manager;

const MAX_CLIENT_BYTES: u64 = 512 * 1024 * 1024;

#[cfg(any(target_os = "macos", test))]
const GOOGLE_TEAM_ID: &str = "EQHXZ8M8AV";
#[cfg(any(target_os = "macos", test))]
const AGY_BUNDLE_IDENTIFIER: &str = "cli";
#[cfg(any(target_os = "macos", test))]
const CS_RUNTIME_FLAG: u32 = 0x10000;
#[cfg(target_os = "macos")]
const CS_VALID_FLAG: u32 = 0x1;
#[cfg(target_os = "macos")]
const MACOS_AGY_REQUIREMENT_EXPR: &str = r#"anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli""#;
#[cfg(target_os = "macos")]
const MACOS_AGY_REQUIREMENT: &str = r#"=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli""#;
#[cfg(target_os = "macos")]
const CODESIGN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(12);
#[cfg(target_os = "macos")]
const CODESIGN_DISPLAY_LIMIT: u64 = 128 * 1024;

#[derive(Debug)]
struct UnsupportedClientError;

impl std::fmt::Display for UnsupportedClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("official client verification failed")
    }
}

impl std::error::Error for UnsupportedClientError {}

#[cfg(any(target_os = "macos", windows, test))]
pub(super) fn unsupported_client_error() -> io::Error {
    io::Error::new(io::ErrorKind::Unsupported, UnsupportedClientError)
}

pub(super) fn is_unsupported_client_error(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|inner| inner.is::<UnsupportedClientError>())
}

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
    let local: Option<std::path::PathBuf> = None;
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

pub(super) fn open_installed_client(
    client: OfficialClient,
    installed: &Path,
) -> io::Result<std::fs::File> {
    #[cfg(windows)]
    {
        let _ = client;
        crate::fs::windows::open_regular_no_reparse(installed)
    }
    #[cfg(unix)]
    {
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
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(resolved)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = client;
        std::fs::File::open(installed)
    }
}

#[cfg(any(target_os = "macos", windows))]
pub(super) fn copy_bounded(
    mut source: std::fs::File,
    mut target: impl io::Write,
) -> io::Result<()> {
    use std::io::Read;
    let metadata = source.metadata()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CLIENT_BYTES {
        return Err(invalid());
    }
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
        target.write_all(&buffer[..len])?;
    }
    if total != metadata.len() {
        return Err(invalid());
    }
    Ok(())
}

/// Verified, pinned staged macOS `agy` binary. Holding `pinned` open prevents
/// `(device, inode)` reuse while the child runs, and `identity` + `cdhash` bind
/// post-exec live PID verification and durable lease registration to the exact
/// verified executable without re-stating mutable pathnames.
#[cfg(target_os = "macos")]
#[derive(Debug)]
pub(super) struct VerifiedStagedBinary {
    pub(super) path: std::path::PathBuf,
    pub(super) identity: crate::process_lease::ExecutableIdentity,
    pub(super) cdhash: Vec<u8>,
    pub(super) pinned: std::fs::File,
}

/// TOCTOU-safe staging and verification for macOS `agy`: copies the regular
/// source file into the private `staged` path first, removes write permission
/// (`0o500`), opens and pins the staged descriptor, then verifies the staged
/// file's Mach-O executable header, Apple Developer ID signature (`EQHXZ8M8AV`,
/// identifier `cli`), Hardened Runtime flag, and `CDHash` before returning.
/// Re-checks `(dev, ino)` after `codesign` and deletes `staged` on any error.
#[cfg(target_os = "macos")]
pub(super) fn stage_verified_macos_agy(
    installed: &Path,
    staged: &Path,
) -> io::Result<VerifiedStagedBinary> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    let source = open_installed_client(OfficialClient::Agy, installed)?;
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(staged)?;
    let write_result = (|| -> io::Result<()> {
        copy_bounded(source, &mut output)?;
        output.sync_all()?;
        Ok(())
    })();
    drop(output);
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(staged);
        return Err(error);
    }
    let verify_result = (|| -> io::Result<VerifiedStagedBinary> {
        std::fs::set_permissions(staged, std::fs::Permissions::from_mode(0o500))?;
        let canonical = staged.canonicalize()?;
        if canonical != staged {
            return Err(invalid());
        }
        let mut pinned = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(&canonical)?;
        let identity =
            crate::process_lease::ExecutableIdentity::from_open_file(&canonical, &pinned)?;
        let cdhash = verify_macos_agy_binary(&canonical, &mut pinned)?;
        let post_meta = std::fs::symlink_metadata(&canonical)?;
        if !post_meta.is_file()
            || post_meta.dev() != identity.device
            || post_meta.ino() != identity.inode
        {
            return Err(invalid());
        }
        Ok(VerifiedStagedBinary {
            path: canonical,
            identity,
            cdhash,
            pinned,
        })
    })();
    if verify_result.is_err() {
        let _ = std::fs::remove_file(staged);
    }
    verify_result
}

#[cfg(target_os = "macos")]
fn verify_macos_agy_binary(staged: &Path, pinned: &mut std::fs::File) -> io::Result<Vec<u8>> {
    use std::process::{Command, Stdio};

    verify_native_macho_executable(pinned, native_macho_cpu_type()?)?;

    let status = crate::process_lease::macos_commands::status_with_timeout(
        Command::new("/usr/bin/codesign")
            .env_clear()
            .args(["--verify", "--strict", "-R", MACOS_AGY_REQUIREMENT])
            .arg(staged)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
        CODESIGN_TIMEOUT,
    )?;
    if !status.success() {
        return Err(invalid());
    }

    let output = crate::process_lease::macos_commands::output_with_timeout(
        Command::new("/usr/bin/codesign")
            .env_clear()
            .args(["--display", "--verbose=4"])
            .arg(staged),
        CODESIGN_TIMEOUT,
        CODESIGN_DISPLAY_LIMIT,
    )?;
    if !output.status.success() {
        return Err(invalid());
    }
    parse_macos_agy_display(
        &String::from_utf8_lossy(&output.stderr),
        native_macho_arch()?,
    )
}

/// Cryptographically verifies a live running macOS child PID via Apple's
/// `Security.framework` (`SecCodeCopyGuestWithAttributes`, `SecCodeCheckValidity`,
/// and `SecCodeCopySigningInformation`), binding execution to the XNU kernel's
/// live `cs_blob` (`CS_VALID | CS_RUNTIME`, Google LLC `EQHXZ8M8AV`, identifier
/// `cli`, and exact 20-byte `CDHash` match against the pre-verified binary).
#[cfg(target_os = "macos")]
pub(super) fn verify_live_macos_agy_pid(pid: i32, expected_cdhash: &[u8]) -> io::Result<()> {
    use std::{
        ffi::{c_char, c_void, CStr, CString},
        ptr,
    };

    if pid <= 1 || expected_cdhash.len() != 20 {
        return Err(invalid());
    }

    type CFRef = *const c_void;
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_SEC_CS_DEFAULT_FLAGS: u32 = 0;
    const K_SEC_CS_STRICT_VALIDATE: u32 = 0x10;
    const K_SEC_CS_SIGNING_INFORMATION: u32 = 0x2;
    const K_SEC_CS_DYNAMIC_INFORMATION: u32 = 0x8;
    const ERR_SEC_SUCCESS: i32 = 0;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFNumberCreate(allocator: CFRef, the_type: isize, value_ptr: *const c_void) -> CFRef;
        fn CFNumberGetValue(number: CFRef, the_type: isize, value_ptr: *mut c_void) -> u8;
        fn CFDictionaryCreate(
            allocator: CFRef,
            keys: *const CFRef,
            values: *const CFRef,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFRef;
        fn CFDictionaryGetValue(dict: CFRef, key: CFRef) -> CFRef;
        fn CFStringCreateWithCString(
            allocator: CFRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFRef;
        fn CFStringGetCString(
            the_string: CFRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;
        fn CFDataGetLength(the_data: CFRef) -> isize;
        fn CFDataGetBytePtr(the_data: CFRef) -> *const u8;
        fn CFRelease(cf: CFRef);
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecGuestAttributePid: CFRef;
        static kSecCodeInfoTeamIdentifier: CFRef;
        static kSecCodeInfoIdentifier: CFRef;
        static kSecCodeInfoFlags: CFRef;
        static kSecCodeInfoStatus: CFRef;
        static kSecCodeInfoUnique: CFRef;
        fn SecCodeCopyGuestWithAttributes(
            host: CFRef,
            attributes: CFRef,
            flags: u32,
            guest: *mut CFRef,
        ) -> i32;
        fn SecRequirementCreateWithString(text: CFRef, flags: u32, requirement: *mut CFRef) -> i32;
        fn SecCodeCheckValidity(code: CFRef, flags: u32, requirement: CFRef) -> i32;
        fn SecCodeCopySigningInformation(code: CFRef, flags: u32, information: *mut CFRef) -> i32;
    }

    struct OwnedCf(CFRef);
    impl OwnedCf {
        fn new(ptr: CFRef) -> io::Result<Self> {
            if ptr.is_null() {
                Err(invalid())
            } else {
                Ok(Self(ptr))
            }
        }
    }
    impl Drop for OwnedCf {
        fn drop(&mut self) {
            // SAFETY: OwnedCf exclusively owns one non-null Create/Copy CFRef.
            unsafe { CFRelease(self.0) };
        }
    }

    let read_cf_string = |value: CFRef| -> io::Result<String> {
        if value.is_null() {
            return Err(invalid());
        }
        let mut buf = [0_i8; 256];
        // SAFETY: `value` is a non-null CFStringRef borrowed from `info`, and `buf`
        // has writable capacity `buf.len()`.
        let ok = unsafe {
            CFStringGetCString(
                value,
                buf.as_mut_ptr(),
                buf.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
            )
        };
        if ok == 0 {
            return Err(invalid());
        }
        // SAFETY: CFStringGetCString writes a NUL-terminated UTF-8 C string on success.
        unsafe { CStr::from_ptr(buf.as_ptr()) }
            .to_str()
            .map(str::to_owned)
            .map_err(|_| invalid())
    };

    let read_cf_u32 = |value: CFRef| -> io::Result<u32> {
        if value.is_null() {
            return Err(invalid());
        }
        let mut out: i32 = 0;
        // SAFETY: `value` is a non-null CFNumberRef and `out` is a writable i32.
        let ok = unsafe {
            CFNumberGetValue(
                value,
                K_CF_NUMBER_SINT32_TYPE,
                (&mut out as *mut i32).cast::<c_void>(),
            )
        };
        if ok == 0 {
            return Err(invalid());
        }
        Ok(out as u32)
    };

    // SAFETY: All pointers passed to CoreFoundation/Security are valid for the
    // duration of each call, and every returned Create/Copy handle is wrapped in
    // OwnedCf for deterministic CFRelease on drop.
    unsafe {
        let pid_num = OwnedCf::new(CFNumberCreate(
            ptr::null(),
            K_CF_NUMBER_SINT32_TYPE,
            (&pid as *const i32).cast::<c_void>(),
        ))?;
        let keys = [kSecGuestAttributePid];
        let vals = [pid_num.0];
        let attrs = OwnedCf::new(CFDictionaryCreate(
            ptr::null(),
            keys.as_ptr(),
            vals.as_ptr(),
            1,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        ))?;

        let mut guest_raw: CFRef = ptr::null();
        if SecCodeCopyGuestWithAttributes(
            ptr::null(),
            attrs.0,
            K_SEC_CS_DEFAULT_FLAGS,
            &mut guest_raw,
        ) != ERR_SEC_SUCCESS
        {
            return Err(invalid());
        }
        let guest = OwnedCf::new(guest_raw)?;

        let req_c = CString::new(MACOS_AGY_REQUIREMENT_EXPR).map_err(|_| invalid())?;
        let req_cf = OwnedCf::new(CFStringCreateWithCString(
            ptr::null(),
            req_c.as_ptr(),
            K_CF_STRING_ENCODING_UTF8,
        ))?;
        let mut req_raw: CFRef = ptr::null();
        if SecRequirementCreateWithString(req_cf.0, K_SEC_CS_DEFAULT_FLAGS, &mut req_raw)
            != ERR_SEC_SUCCESS
        {
            return Err(invalid());
        }
        let req = OwnedCf::new(req_raw)?;

        if SecCodeCheckValidity(guest.0, K_SEC_CS_STRICT_VALIDATE, req.0) != ERR_SEC_SUCCESS {
            return Err(invalid());
        }

        let mut info_raw: CFRef = ptr::null();
        if SecCodeCopySigningInformation(
            guest.0,
            K_SEC_CS_SIGNING_INFORMATION | K_SEC_CS_DYNAMIC_INFORMATION,
            &mut info_raw,
        ) != ERR_SEC_SUCCESS
        {
            return Err(invalid());
        }
        let info = OwnedCf::new(info_raw)?;

        let team = read_cf_string(CFDictionaryGetValue(info.0, kSecCodeInfoTeamIdentifier))?;
        let ident = read_cf_string(CFDictionaryGetValue(info.0, kSecCodeInfoIdentifier))?;
        let flags = read_cf_u32(CFDictionaryGetValue(info.0, kSecCodeInfoFlags))?;
        let dynamic_status = read_cf_u32(CFDictionaryGetValue(info.0, kSecCodeInfoStatus))?;

        let unique_ref = CFDictionaryGetValue(info.0, kSecCodeInfoUnique);
        if unique_ref.is_null() {
            return Err(invalid());
        }
        let len = CFDataGetLength(unique_ref);
        let ptr = CFDataGetBytePtr(unique_ref);
        if len != expected_cdhash.len() as isize || ptr.is_null() {
            return Err(invalid());
        }
        let live_cdhash = std::slice::from_raw_parts(ptr, len as usize);

        let required_dynamic = CS_VALID_FLAG | CS_RUNTIME_FLAG;
        if team != GOOGLE_TEAM_ID
            || ident != AGY_BUNDLE_IDENTIFIER
            || (flags & CS_RUNTIME_FLAG) == 0
            || (dynamic_status & required_dynamic) != required_dynamic
            || live_cdhash != expected_cdhash
        {
            return Err(invalid());
        }
    }

    Ok(())
}

#[cfg(any(target_os = "macos", test))]
const CPU_TYPE_X86_64: u32 = 0x0100_0007;
#[cfg(any(target_os = "macos", test))]
const CPU_TYPE_ARM64: u32 = 0x0100_000c;
#[cfg(any(target_os = "macos", test))]
const MH_MAGIC_64: u32 = 0xfeed_facf;
#[cfg(any(target_os = "macos", test))]
const FAT_MAGIC: u32 = 0xca_fe_ba_be;
#[cfg(any(target_os = "macos", test))]
const FAT_MAGIC_64: u32 = 0xca_fe_ba_bf;
#[cfg(any(target_os = "macos", test))]
const MH_EXECUTE: u32 = 2;

#[cfg(target_os = "macos")]
fn native_macho_cpu_type() -> io::Result<u32> {
    match std::env::consts::ARCH {
        "aarch64" => Ok(CPU_TYPE_ARM64),
        "x86_64" => Ok(CPU_TYPE_X86_64),
        _ => Err(invalid()),
    }
}

#[cfg(target_os = "macos")]
fn native_macho_arch() -> io::Result<&'static str> {
    match std::env::consts::ARCH {
        "aarch64" => Ok("arm64"),
        "x86_64" => Ok("x86_64"),
        _ => Err(invalid()),
    }
}

#[cfg(any(target_os = "macos", test))]
fn verify_native_macho_executable<R: io::Read + io::Seek>(
    reader: &mut R,
    expected_cpu: u32,
) -> io::Result<()> {
    reader.seek(io::SeekFrom::Start(0))?;
    let mut head = [0u8; 16];
    reader.read_exact(&mut head).map_err(|_| invalid())?;
    let le_magic = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
    if le_magic == MH_MAGIC_64 {
        let cpu = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
        let filetype = u32::from_le_bytes([head[12], head[13], head[14], head[15]]);
        return if cpu == expected_cpu && filetype == MH_EXECUTE {
            Ok(())
        } else {
            Err(invalid())
        };
    }
    let be_magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    if be_magic != FAT_MAGIC && be_magic != FAT_MAGIC_64 {
        return Err(invalid());
    }
    let nfat = u32::from_be_bytes([head[4], head[5], head[6], head[7]]);
    if nfat == 0 || nfat > 16 {
        return Err(invalid());
    }
    reader.seek(io::SeekFrom::Start(8))?;
    let mut slice_offset = None;
    for _ in 0..nfat {
        if be_magic == FAT_MAGIC {
            let mut entry = [0u8; 20];
            reader.read_exact(&mut entry).map_err(|_| invalid())?;
            let cpu = u32::from_be_bytes([entry[0], entry[1], entry[2], entry[3]]);
            let offset = u32::from_be_bytes([entry[8], entry[9], entry[10], entry[11]]) as u64;
            if cpu == expected_cpu {
                slice_offset = Some(offset);
                break;
            }
        } else {
            let mut entry = [0u8; 32];
            reader.read_exact(&mut entry).map_err(|_| invalid())?;
            let cpu = u32::from_be_bytes([entry[0], entry[1], entry[2], entry[3]]);
            let offset = u64::from_be_bytes([
                entry[8], entry[9], entry[10], entry[11], entry[12], entry[13], entry[14],
                entry[15],
            ]);
            if cpu == expected_cpu {
                slice_offset = Some(offset);
                break;
            }
        }
    }
    let offset = slice_offset.ok_or_else(invalid)?;
    reader.seek(io::SeekFrom::Start(offset))?;
    let mut slice_head = [0u8; 16];
    reader.read_exact(&mut slice_head).map_err(|_| invalid())?;
    let magic = u32::from_le_bytes([slice_head[0], slice_head[1], slice_head[2], slice_head[3]]);
    let cpu = u32::from_le_bytes([slice_head[4], slice_head[5], slice_head[6], slice_head[7]]);
    let filetype = u32::from_le_bytes([
        slice_head[12],
        slice_head[13],
        slice_head[14],
        slice_head[15],
    ]);
    if magic == MH_MAGIC_64 && cpu == expected_cpu && filetype == MH_EXECUTE {
        Ok(())
    } else {
        Err(invalid())
    }
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_agy_display(details: &str, expected_arch: &str) -> io::Result<Vec<u8>> {
    let mut team_matches = 0usize;
    let mut id_matches = 0usize;
    let mut format_matches = 0usize;
    let mut cd_matches = 0usize;
    let mut cdhash_matches = 0usize;
    let mut cdhash = Vec::new();
    let mut runtime_enabled = false;

    for line in details.lines() {
        if let Some(team) = line.strip_prefix("TeamIdentifier=") {
            if team != GOOGLE_TEAM_ID {
                return Err(invalid());
            }
            team_matches += 1;
        } else if let Some(id) = line.strip_prefix("Identifier=") {
            if id != AGY_BUNDLE_IDENTIFIER {
                return Err(invalid());
            }
            id_matches += 1;
        } else if let Some(format) = line.strip_prefix("Format=") {
            let has_arch = format
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|token| token == expected_arch);
            if !format.starts_with("Mach-O ") || !has_arch {
                return Err(invalid());
            }
            format_matches += 1;
        } else if let Some(raw_hash) = line.strip_prefix("CDHash=") {
            if raw_hash.len() != 40 || !raw_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            cdhash = hex::decode(raw_hash).map_err(|_| invalid())?;
            cdhash_matches += 1;
        } else if line.starts_with("CodeDirectory ") {
            cd_matches += 1;
            let flags = line
                .split_ascii_whitespace()
                .find_map(|token| token.strip_prefix("flags=0x"))
                .and_then(|rest| rest.split('(').next())
                .filter(|hex_digits| !hex_digits.is_empty() && hex_digits.len() <= 8)
                .and_then(|hex_digits| u32::from_str_radix(hex_digits, 16).ok())
                .ok_or_else(invalid)?;
            runtime_enabled = (flags & CS_RUNTIME_FLAG) != 0;
        }
    }

    if team_matches == 1
        && id_matches == 1
        && format_matches == 1
        && cd_matches == 1
        && cdhash_matches == 1
        && cdhash.len() == 20
        && runtime_enabled
    {
        Ok(cdhash)
    } else {
        Err(invalid())
    }
}

pub(super) fn copy_verified(
    client: OfficialClient,
    installed: &Path,
    target: impl io::Write,
) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    if matches!(client, OfficialClient::Agy) {
        use std::io::Seek;
        let temp = crate::fs::artifact_trust::private_temporary_directory("loupist-agy-verify-")
            .map_err(io::Error::other)?;
        let staged = temp.path().join("client");
        let mut verified = stage_verified_macos_agy(installed, &staged)?;
        verified.pinned.seek(io::SeekFrom::Start(0))?;
        return copy_bounded(verified.pinned, target);
    }

    #[cfg(windows)]
    if matches!(client, OfficialClient::Agy) {
        return super::windows::copy_verified_agy(installed, target);
    }

    use sha2::Sha256;
    let source = open_installed_client(client, installed)?;
    // Unknown versions remain available through the vendor's own CLI.
    match (std::env::consts::OS, std::env::consts::ARCH, client) {
        ("windows", "x86_64", OfficialClient::Claude) => copy_pinned::<Sha256>(
            source,
            target,
            "e6652f9170a07df45f1db3e0520f1df0f7b385181ff74f70f49398a67b5fd320",
        )?,
        ("macos", "aarch64", OfficialClient::Claude) => copy_pinned::<Sha256>(
            source,
            target,
            "5b8214f8f082f3187420b27b4063b9b4f4d9412cd66ea436d6d1966ad582700f",
        )?,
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
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CLIENT_BYTES {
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

    #[test]
    fn parse_macos_agy_display_requires_google_team_cli_id_and_hardened_runtime() {
        let valid = "\
Executable=/tmp/client\n\
Identifier=cli\n\
Format=Mach-O thin (arm64)\n\
CodeDirectory v=20500 size=513519 flags=0x10000(runtime) hashes=16042+2 location=embedded\n\
CDHash=d9684bcf954aed0269e3085303f41fbcd5e43642\n\
TeamIdentifier=EQHXZ8M8AV\n";
        let cdhash = parse_macos_agy_display(valid, "arm64").unwrap();
        assert_eq!(cdhash.len(), 20);
        assert_eq!(
            hex::encode(&cdhash),
            "d9684bcf954aed0269e3085303f41fbcd5e43642"
        );

        let valid_combined_flags = valid
            .replace("flags=0x10000(runtime)", "flags=0x10200(kill,runtime)")
            .replace("Mach-O thin (arm64)", "Mach-O universal (x86_64 arm64)");
        parse_macos_agy_display(&valid_combined_flags, "arm64").unwrap();

        for bad in [
            valid.replace("flags=0x10000(runtime)", "flags=0x0(none)"),
            valid.replace("flags=0x10000(runtime)", "flags=0x2(adhoc)"),
            valid.replace("TeamIdentifier=EQHXZ8M8AV", "TeamIdentifier=not set"),
            valid.replace("TeamIdentifier=EQHXZ8M8AV", "TeamIdentifier=ABCDE12345"),
            valid.replace("Identifier=cli", "Identifier=other"),
            valid.replace("Format=Mach-O thin (arm64)", "Format=Mach-O thin (x86_64)"),
            valid.replace("Format=Mach-O thin (arm64)", "Format=bundle"),
            valid.replace("CDHash=d9684bcf954aed0269e3085303f41fbcd5e43642\n", ""),
            valid.replace(
                "CDHash=d9684bcf954aed0269e3085303f41fbcd5e43642",
                "CDHash=short",
            ),
            format!("{valid}CDHash=d9684bcf954aed0269e3085303f41fbcd5e43642\n"),
            format!("{valid}TeamIdentifier=EQHXZ8M8AV\n"),
            format!("{valid}Identifier=cli\n"),
            valid.replace("TeamIdentifier=EQHXZ8M8AV\n", ""),
        ] {
            assert!(
                parse_macos_agy_display(&bad, "arm64").is_err(),
                "unexpectedly accepted:\n{bad}"
            );
        }
    }

    #[test]
    fn verify_native_macho_executable_accepts_thin_and_fat_native_exec_only() {
        let mut thin = Vec::new();
        thin.extend_from_slice(&MH_MAGIC_64.to_le_bytes());
        thin.extend_from_slice(&CPU_TYPE_ARM64.to_le_bytes());
        thin.extend_from_slice(&0u32.to_le_bytes());
        thin.extend_from_slice(&MH_EXECUTE.to_le_bytes());
        verify_native_macho_executable(&mut io::Cursor::new(&thin), CPU_TYPE_ARM64).unwrap();
        assert!(
            verify_native_macho_executable(&mut io::Cursor::new(&thin), CPU_TYPE_X86_64).is_err()
        );

        // Reject Mach-O dylib (filetype = 6).
        let mut dylib = thin.clone();
        dylib[12..16].copy_from_slice(&6u32.to_le_bytes());
        assert!(
            verify_native_macho_executable(&mut io::Cursor::new(&dylib), CPU_TYPE_ARM64).is_err()
        );

        // Reject plain script / non-Mach-O bytes.
        assert!(verify_native_macho_executable(
            &mut io::Cursor::new(b"#!/bin/sh\necho hi\n"),
            CPU_TYPE_ARM64
        )
        .is_err());

        // Accept universal Mach-O containing native slice.
        let mut fat = Vec::new();
        fat.extend_from_slice(&FAT_MAGIC.to_be_bytes());
        fat.extend_from_slice(&1u32.to_be_bytes());
        fat.extend_from_slice(&CPU_TYPE_ARM64.to_be_bytes());
        fat.extend_from_slice(&0u32.to_be_bytes()); // cpusubtype
        fat.extend_from_slice(&64u32.to_be_bytes()); // offset
        fat.extend_from_slice(&(thin.len() as u32).to_be_bytes()); // size
        fat.extend_from_slice(&0u32.to_be_bytes()); // align
        fat.resize(64, 0);
        fat.extend_from_slice(&thin);
        verify_native_macho_executable(&mut io::Cursor::new(&fat), CPU_TYPE_ARM64).unwrap();
        assert!(
            verify_native_macho_executable(&mut io::Cursor::new(&fat), CPU_TYPE_X86_64).is_err()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_agy_verification_rejects_unsigned_adhoc_wrong_team_and_symlink() {
        let dir = crate::fs::artifact_trust::private_temporary_directory("loupist-agy-neg-test-")
            .unwrap();
        let root = dir.path().canonicalize().unwrap();
        let src = root.join("fake.c");
        let adhoc = root.join("adhoc");
        std::fs::write(&src, b"int main(void){return 0;}\n").unwrap();
        let compiled = std::process::Command::new("/usr/bin/cc")
            .arg(&src)
            .arg("-o")
            .arg(&adhoc)
            .status()
            .unwrap();
        assert!(compiled.success());
        let signed = std::process::Command::new("/usr/bin/codesign")
            .args([
                "--force",
                "--sign",
                "-",
                "--identifier",
                "cli",
                "--options",
                "runtime",
            ])
            .arg(&adhoc)
            .status()
            .unwrap();
        assert!(signed.success());

        let unsigned = root.join("unsigned");
        std::fs::copy(&adhoc, &unsigned).unwrap();
        let stripped = std::process::Command::new("/usr/bin/codesign")
            .args(["--remove-signature"])
            .arg(&unsigned)
            .status()
            .unwrap();
        assert!(stripped.success());

        let script = root.join("script");
        std::fs::write(&script, b"#!/bin/sh\necho fake\n").unwrap();

        let link = root.join("agy-link");
        std::os::unix::fs::symlink(&adhoc, &link).unwrap();

        for (index, candidate) in [
            adhoc.as_path(),
            unsigned.as_path(),
            script.as_path(),
            link.as_path(),
            Path::new("/usr/bin/true"),
        ]
        .into_iter()
        .enumerate()
        {
            let staged = root.join(format!("staged-{index}"));
            let error = stage_verified_macos_agy(candidate, &staged).unwrap_err();
            assert_eq!(
                error.kind(),
                io::ErrorKind::InvalidData,
                "expected InvalidData for {}",
                candidate.display()
            );
            assert!(
                !staged.exists(),
                "failed verification must delete staged binary for {}",
                candidate.display()
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_agy_verification_accepts_official_agy_and_rejects_tampered_copy() {
        use std::os::unix::fs::PermissionsExt;
        let Some(home) = std::env::home_dir() else {
            return;
        };
        let installed = client_location(OfficialClient::Agy, &home, None);
        if !installed.is_file() {
            return;
        }
        let dir = crate::fs::artifact_trust::private_temporary_directory("loupist-agy-pos-test-")
            .unwrap();
        let root = dir.path().canonicalize().unwrap();
        let staged = root.join("client");
        let verified = stage_verified_macos_agy(&installed, &staged).unwrap();
        assert_eq!(verified.cdhash.len(), 20);
        assert_eq!(
            std::fs::metadata(&staged).unwrap().permissions().mode() & 0o777,
            0o500
        );

        // Tamper 1 byte of the staged copy and verify a tampered binary is rejected.
        let tampered = root.join("tampered-source");
        std::fs::copy(&staged, &tampered).unwrap();
        std::fs::set_permissions(&tampered, std::fs::Permissions::from_mode(0o600)).unwrap();
        {
            use std::io::{Read, Seek, Write};
            let mut f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&tampered)
                .unwrap();
            f.seek(io::SeekFrom::Start(4096)).unwrap();
            let mut b = [0u8; 1];
            f.read_exact(&mut b).unwrap();
            b[0] ^= 0xff;
            f.seek(io::SeekFrom::Start(4096)).unwrap();
            f.write_all(&b).unwrap();
        }
        let tampered_staged = root.join("tampered-staged");
        let error = stage_verified_macos_agy(&tampered, &tampered_staged).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(!tampered_staged.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn live_pid_verification_and_verified_lease_reject_swapped_or_unverified_binary() {
        use crate::process_lease::{
            ExecutableIdentity, OwnedProcessGroup, ProcessKind, ProcessLeaseError,
        };
        use std::os::unix::process::CommandExt;

        let dir = crate::fs::artifact_trust::private_temporary_directory("loupist-live-pid-test-")
            .unwrap();
        let root = dir.path().canonicalize().unwrap();
        let leases = root.join("leases");
        crate::process_lease::prepare_lease_directory(&leases).unwrap();

        // Build two distinct ad-hoc binaries with identifier="cli" + Hardened Runtime
        // to simulate a same-UID pathname swap between staging and execve.
        let src = root.join("sleeper.c");
        std::fs::write(
            &src,
            b"#include <unistd.h>\nint main(void){sleep(10);return 0;}\n",
        )
        .unwrap();
        let original = root.join("client");
        assert!(std::process::Command::new("/usr/bin/cc")
            .arg(&src)
            .arg("-o")
            .arg(&original)
            .status()
            .unwrap()
            .success());
        assert!(std::process::Command::new("/usr/bin/codesign")
            .args([
                "--force",
                "--sign",
                "-",
                "--identifier",
                "cli",
                "--options",
                "runtime",
            ])
            .arg(&original)
            .status()
            .unwrap()
            .success());

        // Capture the pre-swap open-file identity (keeps original inode pinned).
        let pinned_original = std::fs::File::open(&original).unwrap();
        let expected_original =
            ExecutableIdentity::from_open_file(&original, &pinned_original).unwrap();

        // Simulate same-UID attacker replacing `client` with a freshly created binary.
        let replacement = root.join("replacement");
        std::fs::copy(&original, &replacement).unwrap();
        std::fs::rename(&replacement, &original).unwrap();

        let mut cmd = std::process::Command::new(&original);
        cmd.process_group(0);
        let (mut child, group) = OwnedProcessGroup::spawn_std(&mut cmd).unwrap();
        let pid = child.id() as i32;

        // 1. Live Security.framework verification must reject the ad-hoc `cli` process.
        assert_eq!(
            verify_live_macos_agy_pid(pid, &[0xaa; 20])
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );

        // 2. Verified lease registration against the pre-swap open-file identity
        //    must reject the swapped binary with IdentityMismatch without calling
        //    fs::metadata on the now-swapped path (and must write zero lease files).
        let err = group
            .register_verified_lease(
                &leases,
                ProcessKind::OfficialClient,
                &expected_original,
                |_| Ok(()),
            )
            .unwrap_err();
        assert!(
            matches!(err, ProcessLeaseError::IdentityMismatch),
            "{err:?}"
        );

        // 3. Even if the (dev, ino) matches the running ad-hoc binary, failing
        //    live Security.framework verification must abort with VerificationFailed
        //    and write zero lease files.
        let running_file = std::fs::File::open(&original).unwrap();
        let running_identity =
            ExecutableIdentity::from_open_file(&original, &running_file).unwrap();
        let err = group
            .register_verified_lease(
                &leases,
                ProcessKind::OfficialClient,
                &running_identity,
                |live_pid| {
                    verify_live_macos_agy_pid(live_pid, &[0xaa; 20])
                        .map_err(|_| ProcessLeaseError::VerificationFailed)
                },
            )
            .unwrap_err();
        assert!(
            matches!(err, ProcessLeaseError::VerificationFailed),
            "{err:?}"
        );

        assert_eq!(std::fs::read_dir(&leases).unwrap().count(), 0);
        group.kill().unwrap();
        let _ = child.wait();
        group.disarm();
    }
}
