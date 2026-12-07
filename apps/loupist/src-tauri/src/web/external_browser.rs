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
/// OAuth and ordinary external links behave identically.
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

    #[cfg(windows)]
    {
        open_windows_url(url)
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        open::that(url)
    }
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

#[cfg(target_os = "macos")]
fn macos_open_command(url: &str) -> Command {
    let mut command = Command::new("/usr/bin/open");
    command.arg("--").arg(url);
    command
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn macos_links_use_the_default_application_for_the_url() {
        let command = macos_open_command("https://example.com/path?value=one");
        assert_eq!(command.get_program(), OsStr::new("/usr/bin/open"));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            vec![
                OsStr::new("--"),
                OsStr::new("https://example.com/path?value=one"),
            ]
        );
    }
}
