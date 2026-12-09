//! Verify an installed official client before staging or executing it.
//! On macOS, `agy` is staged into a private non-writable file and verified
//! against Google LLC's Apple Developer ID signature (`EQHXZ8M8AV`), bundle
//! identifier (`cli`), Hardened Runtime flag, and native Mach-O architecture.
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
const MACOS_AGY_REQUIREMENT: &str = r#"=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli""#;
#[cfg(target_os = "macos")]
const CODESIGN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(12);
#[cfg(target_os = "macos")]
const CODESIGN_DISPLAY_LIMIT: u64 = 128 * 1024;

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

fn open_installed_client(client: OfficialClient, installed: &Path) -> io::Result<std::fs::File> {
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

#[cfg(target_os = "macos")]
fn copy_bounded(mut source: std::fs::File, mut target: impl io::Write) -> io::Result<()> {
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

/// TOCTOU-safe staging and verification for macOS `agy`: copies the regular
/// source file into the private `staged` path first, removes write permission
/// (`0o500`), then verifies the staged file's Mach-O executable header, Apple
/// Developer ID signature (`EQHXZ8M8AV`, identifier `cli`), and Hardened
/// Runtime flag before returning. On any verification error, deletes `staged`.
#[cfg(target_os = "macos")]
pub(super) fn stage_verified_macos_agy(installed: &Path, staged: &Path) -> io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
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
    let verify_result = (|| -> io::Result<()> {
        std::fs::set_permissions(staged, std::fs::Permissions::from_mode(0o500))?;
        if staged.canonicalize()? != staged {
            return Err(invalid());
        }
        verify_macos_agy_binary(staged)
    })();
    if let Err(error) = verify_result {
        let _ = std::fs::remove_file(staged);
        return Err(error);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn verify_macos_agy_binary(staged: &Path) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::process::{Command, Stdio};

    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(staged)?;
    verify_native_macho_executable(&mut file, native_macho_cpu_type()?)?;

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
fn parse_macos_agy_display(details: &str, expected_arch: &str) -> io::Result<()> {
    let mut team_matches = 0usize;
    let mut id_matches = 0usize;
    let mut format_matches = 0usize;
    let mut cd_matches = 0usize;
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
        && runtime_enabled
    {
        Ok(())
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
        use std::os::unix::fs::OpenOptionsExt;
        let temp = crate::fs::artifact_trust::private_temporary_directory("loupist-agy-verify-")
            .map_err(io::Error::other)?;
        let staged = temp.path().join("client");
        stage_verified_macos_agy(installed, &staged)?;
        let verified = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(&staged)?;
        return copy_bounded(verified, target);
    }

    use sha2::{Sha256, Sha512};
    let source = open_installed_client(client, installed)?;
    // Unknown versions remain available through the vendor's own CLI.
    match (std::env::consts::OS, std::env::consts::ARCH, client) {
        ("windows", "x86_64", OfficialClient::Agy) => copy_pinned::<Sha512>(source, target,
            "e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5")?,
        ("windows", "x86_64", OfficialClient::Claude) => copy_pinned::<Sha256>(source, target,
            "e6652f9170a07df45f1db3e0520f1df0f7b385181ff74f70f49398a67b5fd320")?,
        ("macos", "aarch64", OfficialClient::Claude) => copy_pinned::<Sha256>(source, target,
            "5b8214f8f082f3187420b27b4063b9b4f4d9412cd66ea436d6d1966ad582700f")?,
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
TeamIdentifier=EQHXZ8M8AV\n";
        parse_macos_agy_display(valid, "arm64").unwrap();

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
        stage_verified_macos_agy(&installed, &staged).unwrap();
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
}
