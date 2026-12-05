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

    #[cfg(not(target_os = "macos"))]
    {
        open::that(url)
    }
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
