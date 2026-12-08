use std::io;

#[cfg(target_os = "macos")]
use std::process::Command;

#[cfg(test)]
type TestLaunch = (&'static str, fn());

#[cfg(test)]
pub(crate) static TEST_LAUNCH: std::sync::Mutex<Option<TestLaunch>> = std::sync::Mutex::new(None);

/// Opens an already-authorized HTTP(S) URL in the system browser.
///
/// Callers own URL policy. Keeping the OS launch in one native boundary makes
/// OAuth and ordinary external links behave identically. A known Chromium
/// default browser is started directly with `--new-window` so the page is a
/// new window instead of a background tab. Anything else, and a failed direct
/// launch, uses the system open.
pub(crate) fn open(url: &str) -> io::Result<()> {
    #[cfg(test)]
    {
        let hook = *TEST_LAUNCH.lock().unwrap();
        if let Some((expected, launch)) = hook {
            if url == expected {
                launch();
                return Ok(());
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let target = chromium_target();
        open_with_chromium_or_fallback(
            target.is_some(),
            || {
                let target = target
                    .as_ref()
                    .ok_or_else(|| io::Error::other("no Chromium browser"))?;
                spawn_detached(&target.executable, &new_window_args(url))?;
                activate_bundle(target.bundle_id);
                Ok(())
            },
            || open_macos_default(url),
        )
    }

    #[cfg(windows)]
    {
        let program = chromium_from_user_choice();
        open_with_chromium_or_fallback(
            program.is_some(),
            || {
                let program = program
                    .as_deref()
                    .ok_or_else(|| io::Error::other("no Chromium browser"))?;
                spawn_windows_detached(std::path::Path::new(program), url)
            },
            || open_windows_url(url),
        )
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        open::that(url)
    }
}

/// Direct `--new-window` when that launch succeeds. A missing or failed
/// Chromium launch uses the system opener instead of reporting the first error.
#[cfg(any(test, target_os = "macos", windows))]
fn open_with_chromium_or_fallback(
    chromium: bool,
    spawn: impl FnOnce() -> io::Result<()>,
    fallback: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    if chromium && spawn().is_ok() {
        Ok(())
    } else {
        fallback()
    }
}

/// `--new-window` is a switch. `--` ends switches, so a flag-shaped address
/// stays one positional argument and cannot become another switch.
#[cfg(any(test, target_os = "macos", windows))]
fn new_window_args(url: &str) -> [&str; 3] {
    ["--new-window", "--", url]
}

#[cfg(any(test, target_os = "macos"))]
struct ChromiumBundle {
    bundle_id: &'static str,
    executable: &'static str,
}

#[cfg(any(test, target_os = "macos"))]
const CHROMIUM_BUNDLES: &[ChromiumBundle] = &[
    ChromiumBundle {
        bundle_id: "com.google.Chrome",
        executable: "Google Chrome",
    },
    ChromiumBundle {
        bundle_id: "com.google.Chrome.canary",
        executable: "Google Chrome Canary",
    },
    ChromiumBundle {
        bundle_id: "org.chromium.Chromium",
        executable: "Chromium",
    },
    ChromiumBundle {
        bundle_id: "com.brave.Browser",
        executable: "Brave Browser",
    },
    ChromiumBundle {
        bundle_id: "com.microsoft.edgemac",
        executable: "Microsoft Edge",
    },
    ChromiumBundle {
        bundle_id: "com.vivaldi.Vivaldi",
        executable: "Vivaldi",
    },
];

#[cfg(any(test, target_os = "macos"))]
fn chromium_bundle(bundle_id: &str) -> Option<&'static ChromiumBundle> {
    CHROMIUM_BUNDLES
        .iter()
        .find(|bundle| bundle.bundle_id == bundle_id)
}

#[cfg(any(test, target_os = "macos"))]
fn bundle_executable(app: &std::path::Path, executable: &str) -> std::path::PathBuf {
    app.join("Contents").join("MacOS").join(executable)
}

#[cfg(any(test, windows))]
const CHROMIUM_EXES: &[&str] = &["chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe"];

/// The registered command's executable, only when it is a fully qualified path
/// whose file name is one of the known Chromium programs. Drive-relative
/// `C:foo` and a UNC path that has no file under the share fall back to
/// `ShellExecuteW`. The command tail is ignored.
#[cfg(any(test, windows))]
fn chromium_windows_program(path: &str) -> Option<&str> {
    let path = path.trim();
    if path.is_empty()
        || path.len() > 1024
        || path.contains(['\n', '\r', '"'])
        || path.contains('%')
    {
        return None;
    }
    let name = path.rsplit(['\\', '/']).next().unwrap_or("");
    let known = CHROMIUM_EXES
        .iter()
        .any(|executable| executable.eq_ignore_ascii_case(name));
    (known && windows_fully_qualified(path)).then_some(path)
}

/// `C:\...`, `C:/...`, `\\server\share\file`, and the `\\?\` forms of those.
/// A drive letter alone (`C:foo`) has a prefix and no root, so it is not absolute.
#[cfg(any(test, windows))]
fn windows_fully_qualified(path: &str) -> bool {
    if let Some(rest) = path
        .strip_prefix(r"\\?\")
        .or_else(|| path.strip_prefix("//?/"))
    {
        if let Some(unc) = rest
            .strip_prefix(r"UNC\")
            .or_else(|| rest.strip_prefix("UNC/"))
        {
            return unc_has_file(unc);
        }
        return drive_has_root(rest);
    }
    if drive_has_root(path) {
        return true;
    }
    let rest = if let Some(rest) = path.strip_prefix(r"\\") {
        if rest.starts_with(r"?\") || rest.starts_with(r".\") {
            return false;
        }
        rest
    } else if let Some(rest) = path.strip_prefix("//") {
        if rest.starts_with("?/") || rest.starts_with("./") {
            return false;
        }
        rest
    } else {
        return false;
    };
    unc_has_file(rest)
}

#[cfg(any(test, windows))]
fn drive_has_root(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// `server\share\file` with no empty segment. The server is not `.` or `?`.
#[cfg(any(test, windows))]
fn unc_has_file(rest: &str) -> bool {
    let parts: Vec<&str> = rest.split(['\\', '/']).collect();
    parts.len() >= 3
        && parts.iter().all(|part| !part.is_empty())
        && parts[0] != "."
        && parts[0] != "?"
}

/// Reads only the executable token. A quoted path stops at the closing quote,
/// so `--single-argument`, `%1`, and anything after the path are not arguments
/// Loupist will run.
#[cfg(any(test, windows))]
fn executable_from_open_command(command: &str) -> Option<&str> {
    let command = command.trim();
    if command.is_empty() || command.len() > 32 * 1024 {
        return None;
    }
    if let Some(rest) = command.strip_prefix('"') {
        let end = rest.find('"')?;
        let path = &rest[..end];
        return (!path.is_empty()).then_some(path);
    }
    command.split_whitespace().next()
}

#[cfg(any(test, windows))]
fn chromium_program_from_open_command(command: &str) -> Option<&str> {
    chromium_windows_program(executable_from_open_command(command)?)
}

#[cfg(any(test, windows))]
fn safe_progid(value: &str) -> Option<&str> {
    let value = value.trim();
    let characters_ok = value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_'));
    // A dot is a normal ProgId character (`IE.HTTP`). An empty segment (`.`, `..`)
    // would walk out of `Software\Classes\<ProgId>`.
    let segments_ok = !value.split('.').any(str::is_empty);
    if (1..=128).contains(&value.len()) && characters_ok && segments_ok {
        Some(value)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn open_macos_default(url: &str) -> io::Result<()> {
    let status = crate::process_lease::macos_commands::status_with_timeout(
        &mut macos_open_command(url),
        std::time::Duration::from_secs(10),
    )?;
    if !status.success() {
        return Err(io::Error::other(format!(
            "macOS open exited with status {status}"
        )));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_open_command(url: &str) -> Command {
    let mut command = Command::new("/usr/bin/open");
    command.arg("--").arg(url);
    command
}

#[cfg(target_os = "macos")]
struct ChromiumTarget {
    bundle_id: &'static str,
    executable: std::path::PathBuf,
}

#[cfg(target_os = "macos")]
fn chromium_target() -> Option<ChromiumTarget> {
    let bundle_id = default_https_bundle_id()?;
    let known = chromium_bundle(&bundle_id)?;
    let app = application_path(known.bundle_id)?;
    let executable = bundle_executable(&app, known.executable);
    executable.is_file().then_some(ChromiumTarget {
        bundle_id: known.bundle_id,
        executable,
    })
}

#[cfg(target_os = "macos")]
fn spawn_detached(program: &std::path::Path, args: &[&str]) -> io::Result<()> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // SAFETY: runs in the forked child before exec. `setsid` is async-signal-safe
    // and detaches the browser from Loupist's process group so a later teardown
    // does not signal it. The closure captures nothing.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    // An exec failure shows up immediately. A live browser, or Chrome's handoff
    // to the already-running instance, must not be waited out or killed.
    std::thread::sleep(std::time::Duration::from_millis(50));
    match child.try_wait()? {
        Some(status) if status.success() => Ok(()),
        Some(status) => Err(io::Error::other(format!(
            "browser exited with status {status}"
        ))),
        None => {
            let _ = std::thread::Builder::new()
                .name("browser-reap".to_owned())
                .spawn(move || {
                    let _ = child.wait();
                });
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
fn activate_bundle(bundle_id: &str) {
    for _ in 0..5 {
        if activate_bundle_once(bundle_id) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
}

#[cfg(target_os = "macos")]
fn activate_bundle_once(bundle_id: &str) -> bool {
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    use objc2_foundation::NSString;

    let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(
        &NSString::from_str(bundle_id),
    );
    let Some(application) = running.firstObject() else {
        return false;
    };
    application.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows)
}

#[cfg(target_os = "macos")]
mod launch_services {
    use std::{
        ffi::{c_char, c_void, CStr, CString},
        path::PathBuf,
        ptr,
    };

    type CFRef = *const c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            allocator: CFRef,
            bytes: *const c_char,
            encoding: u32,
        ) -> CFRef;
        fn CFStringGetCString(value: CFRef, buffer: *mut c_char, size: isize, encoding: u32) -> u8;
        fn CFURLGetFileSystemRepresentation(
            url: CFRef,
            resolve: u8,
            buffer: *mut u8,
            max: isize,
        ) -> u8;
        fn CFArrayGetCount(array: CFRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFRef, index: isize) -> CFRef;
        fn CFRelease(value: CFRef);
    }

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyDefaultHandlerForURLScheme(scheme: CFRef) -> CFRef;
        fn LSCopyApplicationURLsForBundleIdentifier(bundle: CFRef, error: *mut CFRef) -> CFRef;
    }

    const UTF8: u32 = 0x0800_0100;

    struct Owned(CFRef);

    impl Owned {
        fn from_copy(value: CFRef) -> Option<Self> {
            if value.is_null() {
                None
            } else {
                Some(Self(value))
            }
        }
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: Owned stores one non-null Create/Copy reference.
            unsafe { CFRelease(self.0) }
        }
    }

    fn cf_string(value: &str) -> Option<Owned> {
        let bytes = CString::new(value).ok()?;
        // SAFETY: the CString outlives the call. Create returns an owned string or null.
        unsafe { Owned::from_copy(CFStringCreateWithCString(ptr::null(), bytes.as_ptr(), UTF8)) }
    }

    fn cf_to_string(value: CFRef) -> Option<String> {
        let mut buffer = [0u8; 512];
        // SAFETY: value is a live CFString. The buffer is writable and large enough
        // for a bundle id; a truncated string makes the call return zero.
        let ok = unsafe {
            CFStringGetCString(
                value,
                buffer.as_mut_ptr().cast(),
                isize::try_from(buffer.len()).ok()?,
                UTF8,
            )
        };
        if ok == 0 {
            return None;
        }
        // SAFETY: a successful GetCString writes a trailing NUL inside the buffer.
        let text = unsafe { CStr::from_ptr(buffer.as_ptr().cast()) }
            .to_str()
            .ok()?
            .trim()
            .to_owned();
        (!text.is_empty()).then_some(text)
    }

    pub(super) fn default_https_bundle_id() -> Option<String> {
        let scheme = cf_string("https")?;
        // SAFETY: scheme is a live owned CFString. Copy returns an owned string or null.
        let handler = unsafe { Owned::from_copy(LSCopyDefaultHandlerForURLScheme(scheme.0))? };
        let bundle_id = cf_to_string(handler.0)?;
        if bundle_id.len() > 256
            || bundle_id
                .chars()
                .any(|character| character.is_control() || character == '/' || character == '\\')
        {
            return None;
        }
        Some(bundle_id)
    }

    pub(super) fn application_path(bundle_id: &str) -> Option<PathBuf> {
        let identifier = cf_string(bundle_id)?;
        // SAFETY: identifier is a live owned CFString. The returned array is owned.
        // The URL at index 0 is borrowed from that array for this call.
        unsafe {
            let urls = Owned::from_copy(LSCopyApplicationURLsForBundleIdentifier(
                identifier.0,
                ptr::null_mut(),
            ))?;
            if CFArrayGetCount(urls.0) < 1 {
                return None;
            }
            let url = CFArrayGetValueAtIndex(urls.0, 0);
            if url.is_null() {
                return None;
            }
            let mut buffer = [0u8; 1024];
            if CFURLGetFileSystemRepresentation(
                url,
                1,
                buffer.as_mut_ptr(),
                isize::try_from(buffer.len()).ok()?,
            ) == 0
            {
                return None;
            }
            let path = CStr::from_ptr(buffer.as_ptr().cast()).to_str().ok()?;
            Some(PathBuf::from(path))
        }
    }
}

#[cfg(target_os = "macos")]
use launch_services::{application_path, default_https_bundle_id};

#[cfg(windows)]
fn spawn_windows_detached(program: &std::path::Path, url: &str) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    let mut child = Command::new(program)
        .args(new_window_args(url))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        .spawn()?;
    let _ = std::thread::Builder::new()
        .name("browser-reap".to_owned())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(())
}

#[cfg(windows)]
fn chromium_from_user_choice() -> Option<String> {
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    let progid = safe_progid(&registry_sz(
        HKEY_CURRENT_USER,
        r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
        Some("ProgId"),
    )?)?
    .to_owned();
    let key = format!(r"Software\Classes\{progid}\shell\open\command");
    let command = registry_sz(HKEY_CURRENT_USER, &key, None)
        .or_else(|| registry_sz(HKEY_LOCAL_MACHINE, &key, None))?;
    chromium_program_from_open_command(&command).map(str::to_owned)
}

#[cfg(windows)]
fn registry_sz(
    root: windows::Win32::System::Registry::HKEY,
    subkey: &str,
    value: Option<&str>,
) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ};

    let subkey = wide_nul(subkey)?;
    // `wide_nul` is already `Option`. `Option::transpose` only exists for `Result`.
    let value_buf = match value {
        Some(name) => Some(wide_nul(name)?),
        None => None,
    };
    let value_ptr = value_buf
        .as_ref()
        .map(|buf| PCWSTR(buf.as_ptr()))
        .unwrap_or(PCWSTR::null());
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let mut size = 0u32;
    // SAFETY: subkey and value are NUL-terminated and live for both calls.
    // A null data pointer asks for the byte count, including the terminator.
    let status = unsafe {
        RegGetValueW(
            root,
            PCWSTR(subkey.as_ptr()),
            value_ptr,
            flags,
            None,
            None,
            Some(&mut size),
        )
    };
    if status != ERROR_SUCCESS || !(2..=32 * 1024).contains(&size) || !size.is_multiple_of(2) {
        return None;
    }
    let mut buffer = vec![0u16; (size / 2) as usize];
    // SAFETY: the buffer holds `size` bytes. RegGetValueW writes at most that many.
    let status = unsafe {
        RegGetValueW(
            root,
            PCWSTR(subkey.as_ptr()),
            value_ptr,
            flags,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if status != ERROR_SUCCESS || size < 2 || !size.is_multiple_of(2) {
        return None;
    }
    let units = ((size / 2) as usize).min(buffer.len());
    let end = buffer[..units]
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(units);
    let text = String::from_utf16(&buffer[..end]).ok()?;
    (!text.is_empty()).then_some(text)
}

#[cfg(windows)]
fn wide_nul(value: &str) -> Option<Vec<u16>> {
    if value.contains('\0') {
        return None;
    }
    let mut wide: Vec<u16> = value.encode_utf16().collect();
    wide.push(0);
    Some(wide)
}

#[cfg(windows)]
struct ComApartment(bool);

#[cfg(windows)]
impl Drop for ComApartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

#[cfg(windows)]
fn open_windows_url(url: &str) -> io::Result<()> {
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::RPC_E_CHANGED_MODE,
            System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE},
            UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        },
    };

    // Callers validate HTTP(S) URLs before reaching here. Keep wide encoding NUL-terminated.
    let mut verb: Vec<u16> = "open".encode_utf16().collect();
    verb.push(0);
    let mut target: Vec<u16> = url.encode_utf16().collect();
    if target.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "URL contains a NUL byte",
        ));
    }
    target.push(0);

    let init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    if init != RPC_E_CHANGED_MODE {
        init.ok().map_err(io::Error::other)?;
    }
    let _guard = ComApartment(init.is_ok());

    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(target.as_ptr()),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    let code = result.0 as usize;
    if code <= 32 {
        return Err(io::Error::other(format!(
            "ShellExecuteW failed with code {code}: {}",
            io::Error::last_os_error()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chromium_launch_skips_the_system_open_and_other_handlers_use_it() {
        let mut fallback = 0;
        open_with_chromium_or_fallback(
            true,
            || Ok(()),
            || {
                fallback += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(fallback, 0);

        open_with_chromium_or_fallback(
            true,
            || Err(io::Error::other("missing executable")),
            || {
                fallback += 1;
                Ok(())
            },
        )
        .unwrap();
        open_with_chromium_or_fallback(
            false,
            || panic!("unknown browsers are not spawned"),
            || {
                fallback += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(fallback, 2);
    }

    #[test]
    fn new_window_args_keep_a_flag_shaped_url_behind_end_of_options() {
        assert_eq!(
            new_window_args("https://example.com/path?value=one"),
            ["--new-window", "--", "https://example.com/path?value=one"]
        );
        assert_eq!(
            new_window_args("--disable-web-security"),
            ["--new-window", "--", "--disable-web-security"]
        );
        let flagged = new_window_args("https://example.com/?q=--new-window");
        assert_eq!(flagged[0], "--new-window");
        assert_eq!(flagged[1], "--");
        assert_eq!(flagged[2], "https://example.com/?q=--new-window");
        assert!(!flagged[2].starts_with("--new-window "));
    }

    #[test]
    fn only_known_chromium_bundles_get_a_direct_executable() {
        assert_eq!(
            chromium_bundle("com.google.Chrome").unwrap().executable,
            "Google Chrome"
        );
        assert_eq!(
            chromium_bundle("com.google.Chrome.canary")
                .unwrap()
                .executable,
            "Google Chrome Canary"
        );
        assert_eq!(
            chromium_bundle("org.chromium.Chromium").unwrap().executable,
            "Chromium"
        );
        assert_eq!(
            chromium_bundle("com.brave.Browser").unwrap().executable,
            "Brave Browser"
        );
        assert_eq!(
            chromium_bundle("com.microsoft.edgemac").unwrap().executable,
            "Microsoft Edge"
        );
        assert_eq!(
            chromium_bundle("com.vivaldi.Vivaldi").unwrap().executable,
            "Vivaldi"
        );
        for unknown in [
            "com.apple.Safari",
            "org.mozilla.firefox",
            "company.thebrowser.Browser",
            "com.google.Chrome.beta",
            "",
        ] {
            assert!(chromium_bundle(unknown).is_none(), "{unknown}");
        }
        assert_eq!(
            bundle_executable(
                std::path::Path::new("/Applications/Google Chrome.app"),
                "Google Chrome"
            ),
            std::path::Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        );
    }

    #[test]
    fn windows_open_command_uses_only_the_chromium_executable() {
        let chrome = r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --single-argument %1 & calc.exe"#;
        assert_eq!(
            chromium_program_from_open_command(chrome),
            Some(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
        );
        assert_eq!(
            chromium_program_from_open_command(
                r#""C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --single-argument %1"#
            ),
            Some(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
        );
        assert_eq!(
            chromium_program_from_open_command(r"D:\Apps\Brave\brave.exe --single-argument %1"),
            Some(r"D:\Apps\Brave\brave.exe")
        );
        assert_eq!(
            chromium_program_from_open_command(
                r"C:\Users\a\AppData\Local\Vivaldi\Application\VIVALDI.EXE"
            ),
            Some(r"C:\Users\a\AppData\Local\Vivaldi\Application\VIVALDI.EXE")
        );
        for refused in [
            r#""C:\Program Files\Mozilla Firefox\firefox.exe" -osint -url %1"#,
            r#""C:\Windows\System32\calc.exe" --new-window %1"#,
            "chrome.exe --new-window %1",
            r"C:\temp\chrome.exe.bat",
            r#""C:\no-close"#,
            "",
            r#"C:\temp\chrome.exe" --new-window"#,
        ] {
            assert!(
                chromium_program_from_open_command(refused).is_none(),
                "{refused}"
            );
        }
        assert_eq!(safe_progid("ChromeHTML"), Some("ChromeHTML"));
        assert_eq!(safe_progid("MSEdgeHTM"), Some("MSEdgeHTM"));
        assert_eq!(safe_progid("IE.HTTP"), Some("IE.HTTP"));
        assert!(safe_progid(r"ChromeHTML\shell").is_none());
        assert!(safe_progid("..").is_none());
        assert!(safe_progid(".").is_none());
        assert!(safe_progid("Chrome..HTML").is_none());
        assert!(safe_progid("").is_none());
    }

    #[test]
    fn windows_chromium_paths_must_be_fully_qualified() {
        let chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe";
        assert_eq!(chromium_windows_program(chrome), Some(chrome));
        assert_eq!(
            chromium_windows_program(r"C:/Program Files/Google/Chrome/Application/chrome.exe"),
            Some(r"C:/Program Files/Google/Chrome/Application/chrome.exe")
        );
        assert_eq!(
            chromium_windows_program(r"\\server\share\chrome.exe"),
            Some(r"\\server\share\chrome.exe")
        );
        assert_eq!(
            chromium_windows_program(r"\\?\C:\Program Files\Google\Chrome\Application\chrome.exe"),
            Some(r"\\?\C:\Program Files\Google\Chrome\Application\chrome.exe")
        );
        assert_eq!(
            chromium_windows_program(r"\\?\UNC\server\share\chrome.exe"),
            Some(r"\\?\UNC\server\share\chrome.exe")
        );
        for refused in [
            r"C:Browser\chrome.exe",
            r"C:chrome.exe",
            r"\Program Files\Google\Chrome\Application\chrome.exe",
            r"\\server\chrome.exe",
            r"\\.\C:\chrome.exe",
            "chrome.exe",
        ] {
            assert!(chromium_windows_program(refused).is_none(), "{refused}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_links_use_the_default_application_for_the_url() {
        use std::ffi::OsStr;

        let command = macos_open_command("https://example.com/path?value=one");
        assert_eq!(command.get_program(), OsStr::new("/usr/bin/open"));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            vec![
                OsStr::new("--"),
                OsStr::new("https://example.com/path?value=one"),
            ]
        );
        let flagged = macos_open_command("--new-window");
        assert_eq!(
            flagged.get_args().collect::<Vec<_>>(),
            vec![OsStr::new("--"), OsStr::new("--new-window")]
        );
    }
}
