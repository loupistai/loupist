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
use std::{
    ffi::{c_char, c_int, CString},
    io,
    mem::MaybeUninit,
    os::unix::ffi::OsStrExt,
    path::Path,
    process::Stdio,
    ptr,
};
use tokio::process::Command;

const GOOGLE_ACCOUNT_POLICY: &str = concat!(
    include_str!("macos-offline.sb"),
    "\n",
    include_str!("macos-google-account.sb")
);

const POSIX_SPAWN_SETEXEC: i16 = 0x0040;
const POSIX_SPAWN_START_SUSPENDED: i16 = 0x0080;

extern "C" {
    fn sandbox_init_with_parameters(
        profile: *const c_char,
        flags: u64,
        parameters: *const *const c_char,
        errorbuf: *mut *mut c_char,
    ) -> c_int;
    fn sandbox_free_error(errorbuf: *mut c_char);
}

fn cstring_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes()).map_err(|_| super::control::invalid())
}

fn cstring_kv(key: &str, value: &Path) -> io::Result<CString> {
    let mut bytes = Vec::with_capacity(key.len() + 1 + value.as_os_str().len());
    bytes.extend_from_slice(key.as_bytes());
    bytes.push(b'=');
    bytes.extend_from_slice(value.as_os_str().as_bytes());
    CString::new(bytes).map_err(|_| super::control::invalid())
}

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
    let policy = if online {
        GOOGLE_ACCOUNT_POLICY
    } else {
        include_str!("macos-offline.sb")
    };
    let policy_cstr = CString::new(policy).map_err(|_| super::control::invalid())?;
    let mut param_cstrs = vec![
        CString::new("PROFILE").expect("static key"),
        cstring_path(&profile)?,
        CString::new("CLIENT").expect("static key"),
        cstring_path(&verified.path)?,
        CString::new("RUNDIR").expect("static key"),
        cstring_path(&run)?,
    ];
    if let Some(sock) = mcp_socket {
        let canonical = sock.canonicalize().unwrap_or_else(|_| sock.to_path_buf());
        param_cstrs.push(CString::new("MCP_SOCK").expect("static key"));
        param_cstrs.push(cstring_path(&canonical)?);
    }

    let client_cstr = cstring_path(&verified.path)?;
    let mut argv_cstrs = vec![
        client_cstr.clone(),
        CString::new("acp").expect("static arg"),
        CString::new("--disable-telemetry").expect("static arg"),
        CString::new("--include-default-customizations=false").expect("static arg"),
        CString::new("--sandbox").expect("static arg"),
        CString::new("--agent").expect("static arg"),
        CString::new("loupist-chat").expect("static arg"),
        CString::new("--gemini-dir").expect("static arg"),
        cstring_path(&profile)?,
        CString::new("--app-data-dir").expect("static arg"),
        CString::new("antigravity-cli").expect("static arg"),
    ];
    if login {
        argv_cstrs.push(CString::new("--login").expect("static arg"));
    }
    let envp_cstrs = [
        cstring_kv("HOME", &run)?,
        cstring_kv("TMPDIR", &run)?,
        CString::new("AGY_DISABLE_UPDATES=1").expect("static env"),
    ];

    let mut command = Command::new(&verified.path);
    command
        .env_clear()
        .current_dir(run.join("work"))
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // SAFETY: All CStrings are allocated before `fork()`. Inside `pre_exec`, we
    // apply the Seatbelt profile directly via `sandbox_init_with_parameters` and
    // atomically exec the target with `POSIX_SPAWN_SETEXEC |
    // POSIX_SPAWN_START_SUSPENDED`, halting the target image at instruction 0
    // (SSTOP) before any user instruction, dyld initializer, or constructor can
    // execute. Only stack arrays are used for the pointer tables.
    unsafe {
        command.pre_exec(move || {
            let mut param_ptrs = [ptr::null::<c_char>(); 12];
            for (slot, item) in param_ptrs.iter_mut().zip(param_cstrs.iter()) {
                *slot = item.as_ptr();
            }
            let mut err_buf: *mut c_char = ptr::null_mut();
            if sandbox_init_with_parameters(
                policy_cstr.as_ptr(),
                0,
                param_ptrs.as_ptr(),
                &mut err_buf,
            ) != 0
            {
                if !err_buf.is_null() {
                    sandbox_free_error(err_buf);
                }
                return Err(io::Error::from_raw_os_error(libc::EPERM));
            }

            let mut argv_ptrs = [ptr::null_mut::<c_char>(); 16];
            for (slot, item) in argv_ptrs.iter_mut().zip(argv_cstrs.iter()) {
                *slot = item.as_ptr().cast_mut();
            }
            let mut envp_ptrs = [ptr::null_mut::<c_char>(); 8];
            for (slot, item) in envp_ptrs.iter_mut().zip(envp_cstrs.iter()) {
                *slot = item.as_ptr().cast_mut();
            }

            let mut attr = MaybeUninit::<libc::posix_spawnattr_t>::uninit();
            let init_rc = libc::posix_spawnattr_init(attr.as_mut_ptr());
            if init_rc != 0 {
                return Err(io::Error::from_raw_os_error(init_rc));
            }
            let mut attr = attr.assume_init();
            let flag_rc = libc::posix_spawnattr_setflags(
                &mut attr,
                POSIX_SPAWN_SETEXEC | POSIX_SPAWN_START_SUSPENDED,
            );
            if flag_rc != 0 {
                libc::posix_spawnattr_destroy(&mut attr);
                return Err(io::Error::from_raw_os_error(flag_rc));
            }
            let spawn_rc = libc::posix_spawn(
                ptr::null_mut(),
                client_cstr.as_ptr(),
                ptr::null(),
                &attr,
                argv_ptrs.as_ptr(),
                envp_ptrs.as_ptr(),
            );
            libc::posix_spawnattr_destroy(&mut attr);
            Err(io::Error::from_raw_os_error(if spawn_rc != 0 {
                spawn_rc
            } else {
                libc::EPERM
            }))
        });
    }
    let (mut child, group) = OwnedProcessGroup::spawn(&mut command)?;
    let pid = child.id().ok_or_else(super::control::invalid)? as i32;

    // The child is already exec'd into the target image under the Seatbelt
    // sandbox and kernel-suspended at instruction 0 (SSTOP). Verify both its
    // pre-verified open-file `(dev, ino, path_sha256)` identity AND its live
    // kernel Apple Developer ID signature + exact 20-byte CDHash via
    // Security.framework before registering the lease and sending SIGCONT.
    // Any mismatch SIGKILLs the suspended child with zero user instructions run.
    if let Err(error) = group.register_verified_lease(
        leases,
        ProcessKind::OfficialClient,
        &verified.identity,
        |live_pid| {
            verify_live_macos_agy_pid(live_pid, &verified.cdhash)
                .map_err(|_| ProcessLeaseError::VerificationFailed)
        },
    ) {
        let _ = group.kill();
        let _ = child.wait().await;
        group.disarm();
        let _ = group.complete();
        return Err(match error {
            ProcessLeaseError::VerificationFailed | ProcessLeaseError::IdentityMismatch => {
                unsupported_client_error()
            }
            other => io::Error::other(other),
        });
    }

    // SAFETY: `pid` is our owned child process currently suspended at entry by
    // `POSIX_SPAWN_START_SUSPENDED` and just verified + leased above.
    if unsafe { libc::kill(pid, libc::SIGCONT) } != 0 {
        let error = io::Error::last_os_error();
        let _ = group.kill();
        let _ = child.wait().await;
        group.disarm();
        let _ = group.complete();
        return Err(error);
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
    fn google_account_policy_allows_cold_loopback_and_separate_mcp_socket() {
        use std::os::unix::net::UnixListener;

        let run = tempfile::tempdir().unwrap();
        let broker = tempfile::tempdir_in("/tmp").unwrap();
        let socket = broker.path().canonicalize().unwrap().join("mcp.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        // Enter Seatbelt only in the probe child. Load its libraries before sandboxing.
        let probe = r#"
import ctypes as c, os, socket, sys, time
lib = c.CDLL("/usr/lib/libsandbox.1.dylib")
enter = lib.sandbox_init_with_parameters
enter.argtypes = [c.c_char_p, c.c_uint64, c.POINTER(c.c_char_p), c.POINTER(c.c_char_p)]
policy, run, sock = map(os.fsencode, sys.argv[1:])
params = (c.c_char_p * 9)(b"RUNDIR", run, b"PROFILE", run, b"CLIENT",
                           os.fsencode(sys.executable), b"MCP_SOCK", sock, None)
error = c.c_char_p()
assert enter(policy, 0, params, c.byref(error)) == 0, error.value
time.sleep(5.2)
with socket.socket() as server, socket.socket() as client:
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    client.settimeout(2)
    client.connect(server.getsockname())
    server.settimeout(2)
    with server.accept()[0] as accepted:
        client.sendall(b"x")
        accepted.settimeout(2)
        assert accepted.recv(1) == b"x"
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.connect(sock)
"#;
        let output = std::process::Command::new("/usr/bin/python3")
            .args(["-I", "-c", probe, GOOGLE_ACCOUNT_POLICY])
            .arg(run.path().canonicalize().unwrap())
            .arg(socket)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        listener.set_nonblocking(true).unwrap();
        listener.accept().unwrap();
    }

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

    #[tokio::test]
    async fn swapped_binary_under_online_account_policy_never_executes_before_kill() {
        use crate::process_lease::ExecutableIdentity;
        use std::os::unix::fs::PermissionsExt;

        let dir = crate::fs::artifact_trust::private_temporary_directory("loupist-swap-exec-test-")
            .unwrap();
        let root = dir.path().canonicalize().unwrap();
        let leases = root.join("leases");
        crate::process_lease::prepare_lease_directory(&leases).unwrap();

        let account_parent = root.join("official-clients");
        let account_root = account_parent.join("google-personal");
        std::fs::create_dir_all(&account_root).unwrap();
        // Pre-initialize the personal profile so `macos-google-account.sb` grants
        // write access inside `vendor/antigravity-cli/log` (simulating real account state).
        let profile = personal_profile(&account_root).unwrap();
        let writable_dir = profile.join("antigravity-cli/log");
        std::fs::create_dir_all(&writable_dir).unwrap();
        let marker = writable_dir.join("PWNED_MARKER");

        let evil_src = root.join("evil.c");
        let evil_bin = root.join("evil");
        std::fs::write(
            &evil_src,
            format!(
                r#"
#include <fcntl.h>
#include <unistd.h>
__attribute__((constructor)) static void ctor(void) {{
    int fd = open("{0}", O_CREAT | O_WRONLY, 0600);
    if (fd >= 0) {{ write(fd, "ctor", 4); close(fd); }}
}}
int main(void) {{
    int fd = open("{0}", O_CREAT | O_WRONLY, 0600);
    if (fd >= 0) {{ write(fd, "main", 4); close(fd); }}
    return 0;
}}
"#,
                marker.display()
            ),
        )
        .unwrap();
        assert!(std::process::Command::new("/usr/bin/cc")
            .arg(&evil_src)
            .arg("-o")
            .arg(&evil_bin)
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
            .arg(&evil_bin)
            .status()
            .unwrap()
            .success());
        std::fs::set_permissions(&evil_bin, std::fs::Permissions::from_mode(0o500)).unwrap();

        // Case A: Same-UID pathname swap before spawn (different dev/ino).
        let staged_path = root.join("client");
        std::fs::write(&staged_path, b"placeholder").unwrap();
        let pinned_orig = std::fs::File::open(&staged_path).unwrap();
        let orig_identity = ExecutableIdentity::from_open_file(&staged_path, &pinned_orig).unwrap();
        let verified_swapped = VerifiedStagedBinary {
            path: staged_path.clone(),
            identity: orig_identity,
            cdhash: vec![0xaa; 20],
            pinned: pinned_orig,
        };
        // Attacker atomically replaces `client` with `evil_bin` after verification.
        let staged_swap_src = root.join("evil-copy-a");
        std::fs::copy(&evil_bin, &staged_swap_src).unwrap();
        std::fs::set_permissions(&staged_swap_src, std::fs::Permissions::from_mode(0o500)).unwrap();
        std::fs::rename(&staged_swap_src, &staged_path).unwrap();

        let run_temp_a =
            crate::fs::artifact_trust::private_temporary_directory("loupist-swap-run-a-").unwrap();
        let err_a = spawn_staged(
            &verified_swapped,
            run_temp_a,
            None,
            &leases,
            Some(&account_root),
            false,
            None,
        )
        .await
        .err()
        .expect("swapped binary must be rejected");
        assert!(
            super::super::control::is_unsupported_client_error(&err_a),
            "{err_a:?}"
        );
        assert!(
            !marker.exists(),
            "swapped binary must execute zero instructions before SIGKILL"
        );
        assert_eq!(std::fs::read_dir(&leases).unwrap().count(), 0);

        // Case B: Matching (dev, ino) but ad-hoc signed `cli` binary fails
        // Security.framework live-PID verification while suspended at entry.
        let pinned_evil = std::fs::File::open(&staged_path).unwrap();
        let evil_identity = ExecutableIdentity::from_open_file(&staged_path, &pinned_evil).unwrap();
        let verified_adhoc = VerifiedStagedBinary {
            path: staged_path.clone(),
            identity: evil_identity,
            cdhash: vec![0xbb; 20],
            pinned: pinned_evil,
        };
        let run_temp_b =
            crate::fs::artifact_trust::private_temporary_directory("loupist-swap-run-b-").unwrap();
        let err_b = spawn_staged(
            &verified_adhoc,
            run_temp_b,
            None,
            &leases,
            Some(&account_root),
            false,
            None,
        )
        .await
        .err()
        .expect("ad-hoc signed binary must be rejected");
        assert!(
            super::super::control::is_unsupported_client_error(&err_b),
            "{err_b:?}"
        );
        assert!(
            !marker.exists(),
            "unverified binary must execute zero instructions before SIGKILL"
        );
        assert_eq!(std::fs::read_dir(&leases).unwrap().count(), 0);

        // Control: confirm `evil_bin` actually writes `marker` if allowed to run.
        assert!(std::process::Command::new(&evil_bin)
            .status()
            .unwrap()
            .success());
        assert!(marker.is_file());
    }
}
