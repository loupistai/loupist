use super::*;
use std::{fs, io::Write, os::windows::fs::OpenOptionsExt};
use windows_sys::Win32::Storage::FileSystem::{
    DeleteFileW, MoveFileExW, FILE_EXECUTE, FILE_WRITE_DATA, MOVEFILE_REPLACE_EXISTING,
};

fn appcontainer_token(package: &Package) -> io::Result<OwnedHandle> {
    let capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: package.sid,
        ..Default::default()
    };
    let mut attributes = Attributes::new(1)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.lpAttributeList = attributes.ptr();
    let system32 = PathBuf::from(crate::util::windows_system_root()?).join("System32");
    let mut child = PROCESS_INFORMATION::default();
    // The system image never runs. The test thread uses the child's primary token
    // to exercise the actual NTFS operations without requiring a vendor binary.
    ok(unsafe {
        CreateProcessW(
            wide(system32.join("cmd.exe")).as_ptr(),
            null_mut(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW,
            null(),
            wide(&system32).as_ptr(),
            &startup.StartupInfo,
            &mut child,
        )
    })?;
    let process = unsafe { OwnedHandle::from_raw_handle(child.hProcess) };
    let _thread = unsafe { OwnedHandle::from_raw_handle(child.hThread) };
    let mut token = null_mut();
    let token = ok(unsafe {
        OpenProcessToken(
            process.as_raw_handle(),
            TOKEN_QUERY | TOKEN_DUPLICATE,
            &mut token,
        )
    })
    .map(|()| unsafe { OwnedHandle::from_raw_handle(token) });
    ok(unsafe { TerminateProcess(process.as_raw_handle(), 0) })?;
    assert_eq!(
        unsafe { WaitForSingleObject(process.as_raw_handle(), 5000) },
        WAIT_OBJECT_0
    );
    token
}

fn as_package(token: &OwnedHandle, run: impl FnOnce() -> io::Result<()> + Send) -> io::Result<()> {
    // Windows releases impersonation when this dedicated synchronous thread exits,
    // including when a test assertion unwinds.
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                ok(unsafe { ImpersonateLoggedOnUser(token.as_raw_handle()) })?;
                run()
            })
            .join()
            .unwrap()
    })
}

fn check_parent_aces(path: &Path, sid: PSID) -> io::Result<()> {
    let (mut acl, mut sd) = (null_mut(), null_mut());
    let result = unsafe {
        GetNamedSecurityInfoW(
            wide(path).as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut acl,
            null_mut(),
            &mut sd,
        )
    };
    if result != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(result as i32));
    }
    // GetNamedSecurityInfoW owns the returned DACL and inline ACEs through sd.
    let mut package_aces = Vec::new();
    let (mut flags, mut revision) = (0, 0);
    ok(unsafe { GetSecurityDescriptorControl(sd, &mut flags, &mut revision) })?;
    assert_ne!(flags & SE_DACL_PROTECTED, 0);
    assert!(!acl.is_null());
    for i in 0..unsafe { (*acl).AceCount } {
        let mut raw = null_mut();
        ok(unsafe { GetAce(acl, i.into(), &mut raw) })?;
        let ace = raw.cast::<ACCESS_ALLOWED_ACE>();
        assert_eq!(unsafe { (*ace).Header.AceType }, 0);
        if unsafe { EqualSid(std::ptr::addr_of_mut!((*ace).SidStart).cast(), sid) } != 0 {
            package_aces.push(unsafe { (u32::from((*ace).Header.AceFlags), (*ace).Mask) });
        }
    }
    unsafe { LocalFree(sd) };
    package_aces.sort_unstable();
    assert_eq!(
        package_aces,
        [
            (0, 0x1200af),
            (OBJECT_INHERIT_ACE | INHERIT_ONLY_ACE, 0x13019f),
            (CONTAINER_INHERIT_ACE | INHERIT_ONLY_ACE, 0x1301bf),
        ]
    );
    Ok(())
}

fn move_file(source: &Path, destination: &Path, flags: u32) -> io::Result<()> {
    ok(unsafe { MoveFileExW(wide(source).as_ptr(), wide(destination).as_ptr(), flags) })
}

fn denied<T>(operation: &str, path: &Path, result: io::Result<T>) {
    let error = result
        .err()
        .unwrap_or_else(|| panic!("{operation} unexpectedly succeeded on {path:?}"));
    assert_eq!(
        error.raw_os_error(),
        Some(ERROR_ACCESS_DENIED as i32),
        "{operation} on {path:?}: {error}"
    );
}

fn exercise_profile(profile: &Path) -> io::Result<()> {
    let app_data = profile.join("antigravity-cli");
    let token = app_data.join("oauth_creds.json");
    let temporary = app_data.join("token.tmp");
    for contents in [b"first".as_slice(), b"refreshed"] {
        fs::write(&temporary, contents)?;
        move_file(&temporary, &token, MOVEFILE_REPLACE_EXISTING)?;
        assert_eq!(fs::read(&token)?, contents);
    }
    denied(
        "execute",
        &token,
        fs::OpenOptions::new()
            .access_mode(FILE_EXECUTE)
            .open(&token),
    );
    fs::write(&temporary, b"replacement")?;
    for (name, expected) in [
        (
            "antigravity-cli/settings.json",
            include_bytes!("../antigravity-settings.json").as_slice(),
        ),
        (
            "config/agents/loupist-chat/agent.md",
            include_bytes!("../antigravity-agent.md").as_slice(),
        ),
    ] {
        let policy = profile.join(name);
        denied(
            "write",
            &policy,
            fs::OpenOptions::new()
                .access_mode(FILE_WRITE_DATA)
                .open(&policy)
                .and_then(|mut file| file.write_all(b"changed")),
        );
        denied(
            "delete",
            &policy,
            ok(unsafe { DeleteFileW(wide(&policy).as_ptr()) }),
        );
        denied(
            "rename",
            &policy,
            move_file(&policy, &app_data.join("moved"), 0),
        );
        denied(
            "replace",
            &policy,
            move_file(&temporary, &policy, MOVEFILE_REPLACE_EXISTING),
        );
        assert_eq!(fs::read(&policy)?, expected);
    }
    Ok(())
}

#[test]
fn appcontainer_can_refresh_tokens_and_cannot_change_policy_on_install_or_upgrade() -> io::Result<()>
{
    let temporary = tempfile::tempdir()?;
    let package = Package::open(
        &format!("Loupist.Check.{}", uuid::Uuid::new_v4().simple()),
        true,
    )?;
    let user = crate::broker::current_user_sid_string()?;
    let sid = package.sid_text()?;
    let token = appcontainer_token(&package)?;

    for legacy in [
        None,
        Some(profile::LEGACY_V1_SETTINGS_JSON),
        Some(profile::LEGACY_V2_SETTINGS_JSON),
    ] {
        let account = tempfile::tempdir_in(temporary.path())?;
        let profile = account.path().join("vendor");
        let app_data = profile.join("antigravity-cli");
        let creds = app_data.join("oauth_creds.json");
        let stale = app_data.join("token.tmp");
        if let Some(settings) = legacy {
            profile::initialize_profile(&profile)?;
            fs::write(app_data.join("settings.json"), settings)?;
            permissions(&profile, &user, &sid, "0x1200af")?;
            permissions(&app_data, &user, &sid, "0x1200af")?;
            permissions(&profile.join("config"), &user, &sid, "GRGX")?;
            permissions(&app_data.join("settings.json"), &user, &sid, "GR")?;
            as_package(&token, || {
                fs::write(&creds, b"existing")?;
                fs::write(&stale, b"unfinished")
            })?;
        }
        prepare_profile(&profile, true, &user, &sid)?;
        pin_profile_policies(&profile, &user, &sid, &mut Vec::new())?;
        check_parent_aces(&profile, package.sid)?;
        check_parent_aces(&app_data, package.sid)?;
        if legacy.is_some() {
            assert_eq!(fs::read(creds)?, b"existing");
            assert_eq!(fs::read(stale)?, b"unfinished");
        }
        as_package(&token, || exercise_profile(&profile))?;
    }
    Ok(())
}

#[tokio::test]
async fn socket_grant_admits_only_designated_package() -> io::Result<()> {
    use crate::mcp_bridge::windows_unix_socket::{connect, grant, Listener};
    let socket = Listener::bind()?;
    let new_package = || {
        Package::open(
            &format!("Loupist.Check.{}", uuid::Uuid::new_v4().simple()),
            true,
        )
    };
    let package = new_package()?;
    let other = new_package()?;
    let token = appcontainer_token(&package)?;
    let other_token = appcontainer_token(&other)?;
    let attempt = || connect(&socket.path).map(drop);
    assert_eq!(
        as_package(&token, attempt).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    grant(
        &socket.path,
        &crate::broker::current_user_sid_string()?,
        &package.sid_text()?,
    )?;
    as_package(&token, attempt)?;
    assert_eq!(
        as_package(&other_token, attempt).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    Ok(())
}
