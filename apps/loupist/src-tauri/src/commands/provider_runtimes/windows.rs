//! Launch only the pinned official client, under an AppContainer token, with
//! three explicit handles. Rust owns the job before any vendor code runs.
use super::{
    control, google::Process, profile, windows_profile_acl::protected_parent_sddl, OfficialClient,
};
use crate::process_lease::ChildProcessJob;
use std::{
    ffi::{c_void, OsStr},
    fs::File,
    io,
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, Isolation::*, *},
    System::{Pipes::CreatePipe, Threading::*},
};

fn wide(v: impl AsRef<OsStr>) -> Vec<u16> {
    v.as_ref().encode_wide().chain([0]).collect()
}
fn ok(flag: i32) -> io::Result<()> {
    if flag == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct Package {
    sid: PSID,
    name: Vec<u16>,
    temporary: bool,
}

impl Package {
    fn open(name: &str, temporary: bool) -> io::Result<Self> {
        let name = wide(name);
        let mut sid = null_mut();
        // The deterministic personal container retains only the vendor's OS
        // credential identity. An offline check uses a new, disposable SID.
        let mut hr = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if hr == 0x800700b7u32 as i32 && !temporary {
            hr = unsafe { DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid) };
        }
        if hr < 0 {
            return Err(io::Error::from_raw_os_error(hr));
        }
        Ok(Self {
            sid,
            name,
            temporary,
        })
    }
    fn delete_temporary(&mut self) -> io::Result<()> {
        if self.temporary {
            let hr = unsafe { DeleteAppContainerProfile(self.name.as_ptr()) };
            if hr < 0 {
                return Err(io::Error::from_raw_os_error(hr));
            }
            self.temporary = false;
        }
        Ok(())
    }

    fn sid_text(&self) -> io::Result<String> {
        let mut value = null_mut();
        ok(unsafe { ConvertSidToStringSidW(self.sid, &mut value) })?;
        let len = unsafe { (0..192).find(|i| *value.add(*i) == 0) };
        let text = len
            .and_then(|n| String::from_utf16(unsafe { std::slice::from_raw_parts(value, n) }).ok());
        unsafe {
            LocalFree(value.cast());
        }
        text.ok_or_else(control::invalid)
    }
}
impl Drop for Package {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.sid);
            if self.temporary {
                DeleteAppContainerProfile(self.name.as_ptr());
            }
        }
    }
}

// The SID is allocated by userenv. Only its owner frees it, after the child.
unsafe impl Send for Package {}

fn profile_sddl(user: &str, package: &str, rights: &str) -> String {
    let integrity = if matches!(rights, "GR" | "GRGX") {
        "ME"
    } else {
        "LW"
    };
    format!(
        "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{user})(A;OICI;{rights};;;{package})S:(ML;OICI;NW;;;{integrity})"
    )
}

fn permissions(path: &Path, user: &str, package: &str, rights: &str) -> io::Result<()> {
    permissions_sddl(path, &profile_sddl(user, package, rights))
}

fn permissions_sddl(path: &Path, sddl: &str) -> io::Result<()> {
    let mut descriptor = crate::fs::windows::security_descriptor(sddl)?;
    let sd = descriptor.as_mut_ptr().cast();
    let (mut present, mut defaulted, mut acl) = (0, 0, null_mut());
    ok(unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut acl, &mut defaulted) })?;
    if present == 0 || acl.is_null() {
        return Err(control::invalid());
    }
    let mut label = null_mut();
    ok(unsafe { GetSecurityDescriptorSacl(sd, &mut present, &mut label, &mut defaulted) })?;
    if present == 0 || label.is_null() {
        return Err(control::invalid());
    }
    // AppContainer writes require both the package DACL and a Low
    // mandatory label. The policy files retain their read-only DACL.
    let code = unsafe {
        SetNamedSecurityInfoW(
            wide(path).as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION
                | PROTECTED_DACL_SECURITY_INFORMATION
                | LABEL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            acl,
            label,
        )
    };
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    Ok(())
}

fn apply_profile_permissions(profile: &Path, user: &str, package: &str) -> io::Result<()> {
    use crate::fs::windows::{
        number_of_links, open_directory_no_reparse, open_parent_directories_no_reparse,
        open_regular_no_reparse,
    };
    let app_data = profile.join("antigravity-cli");
    let settings = app_data.join("settings.json");
    let config = profile.join("config");
    // Pin every named ACL target before changing an existing profile by path.
    let _parents = open_parent_directories_no_reparse(&settings)?;
    let _config = open_directory_no_reparse(&config)?;
    let settings_file = open_regular_no_reparse(&settings)?;
    if number_of_links(&settings_file)? != 1 {
        return Err(control::invalid());
    }
    // Protect both policies first. SetNamedSecurityInfoW then updates inherited
    // ACEs on existing token files while the protected policy DACLs stop inheritance.
    permissions(&config, user, package, "GRGX")?;
    permissions(&settings, user, package, "GR")?;
    let parent_sddl = protected_parent_sddl(user, package);
    permissions_sddl(&app_data, &parent_sddl)?;
    permissions_sddl(profile, &parent_sddl)
}

fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 0,
    };
    ok(unsafe { CreatePipe(&mut read, &mut write, &sa, 0) })?;
    Ok(unsafe {
        (
            OwnedHandle::from_raw_handle(read),
            OwnedHandle::from_raw_handle(write),
        )
    })
}

struct Attributes {
    storage: Vec<usize>,
}
impl Attributes {
    fn new(count: u32) -> io::Result<Self> {
        let mut bytes = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes);
        }
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        ok(unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut bytes)
        })?;
        Ok(Self { storage })
    }
    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }
    fn set<T: ?Sized>(&mut self, key: u32, value: &T) -> io::Result<()> {
        ok(unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                key as usize,
                (std::ptr::from_ref(value) as *const c_void).cast_mut(),
                size_of_val(value),
                null_mut(),
                null(),
            )
        })
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.ptr());
        }
    }
}

pub(super) struct Child {
    job: ChildProcessJob,
    process: OwnedHandle,
    reader: Option<tokio::fs::File>,
    writer: Option<tokio::fs::File>,
    package: Package,
    _ancestor_job: ChildProcessJob,
    guards: Vec<File>,
}
impl Child {
    pub(super) fn pipes(&mut self) -> io::Result<(tokio::fs::File, tokio::fs::File)> {
        Ok((
            self.reader.take().ok_or_else(control::invalid)?,
            self.writer.take().ok_or_else(control::invalid)?,
        ))
    }
    pub(super) async fn close(&mut self, stop: bool) -> io::Result<()> {
        if stop {
            self.job
                .terminate()
                .map_err(super::google::unconfirmed_exit)?;
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        loop {
            let wait = unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) };
            if wait == WAIT_OBJECT_0 {
                break;
            }
            if wait != WAIT_TIMEOUT {
                return Err(super::google::unconfirmed_exit(io::Error::last_os_error()));
            }
            if tokio::time::Instant::now() >= deadline {
                self.job
                    .terminate()
                    .map_err(super::google::unconfirmed_exit)?;
                self.job
                    .wait_for_exit(Duration::from_secs(3))
                    .await
                    .map_err(super::google::unconfirmed_exit)?;
                return Err(io::Error::other(
                    "Windows client required forced termination after ACP stdin closed",
                ));
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        self.job
            .wait_for_exit(Duration::from_secs(3))
            .await
            .map_err(super::google::unconfirmed_exit)?;
        let mut exit = 0;
        ok(unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut exit) })?;
        if !stop && exit != 0 {
            return Err(control::invalid());
        }
        self.guards.clear();
        self.package.delete_temporary()
    }
}

pub(super) async fn spawn(
    installed: PathBuf,
    account: Option<PathBuf>,
    login: bool,
    mcp_socket: Option<PathBuf>,
) -> io::Result<Process> {
    tokio::task::spawn_blocking(move || {
        prepare(&installed, account.as_deref(), login, mcp_socket.as_deref())
    })
    .await
    .map_err(io::Error::other)?
}

fn verification_error(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::InvalidData {
        control::unsupported_client_error()
    } else {
        error
    }
}

fn stage_agy(installed: &Path, executable: &Path) -> io::Result<()> {
    let _source_parents = crate::fs::windows::open_parent_directories_no_reparse(installed)
        .map_err(verification_error)?;
    let source = control::open_installed_client(OfficialClient::Agy, installed)
        .map_err(verification_error)?;
    let mut output = File::create_new(executable)?;
    control::copy_bounded(source, &mut output).map_err(verification_error)?;
    output.sync_all()
}

fn pin_verified_agy(executable: &Path) -> io::Result<File> {
    // FILE_SHARE_READ excludes writes, renames and deletion. Launch retains this handle
    // and the parent directory guards until the job has exited.
    let mut pinned =
        crate::fs::windows::open_regular_no_reparse(executable).map_err(verification_error)?;
    super::windows_agy::verify(executable, &mut pinned).map_err(verification_error)?;
    Ok(pinned)
}

pub(super) fn copy_verified_agy(installed: &Path, target: impl io::Write) -> io::Result<()> {
    use io::Seek;
    let files = tempfile::tempdir()?;
    let base = files.path().join("runtime");
    let _guards = create_runtime(&base)?;
    let executable = base.join("client.exe");
    stage_agy(installed, &executable)?;
    let mut pinned = pin_verified_agy(&executable)?;
    pinned.rewind()?;
    control::copy_bounded(pinned, target)
}

fn create_runtime(base: &Path) -> io::Result<Vec<File>> {
    // Start the private staging tree with a protected DACL at creation. Keep
    // every ancestor pinned until the process stops so path-based Windows
    // process creation observes the same verified files.
    use crate::fs::windows::{
        open_child_no_reparse, open_parent_directories_no_reparse, private_directory_security,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
    };
    let mut guards = open_parent_directories_no_reparse(base)?;
    let descriptor = private_directory_security()?;
    // SAFETY: the descriptor owns all referenced fields. FILE_CREATE never
    // opens an existing object; FILE_DIRECTORY_FILE rejects other object types.
    let root = unsafe {
        open_child_no_reparse(
            guards.last().ok_or_else(control::invalid)?,
            base.file_name().ok_or_else(control::invalid)?,
            FILE_TRAVERSE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            2,
            1,
            Some(&descriptor),
        )
    }?;
    guards.push(root);
    Ok(guards)
}

fn prepare_profile(profile: &Path, persistent: bool, user: &str, sid: &str) -> io::Result<()> {
    if profile.try_exists()? {
        return apply_profile_permissions(profile, user, sid);
    }
    let parent = profile.parent().ok_or_else(control::invalid)?;
    if persistent {
        crate::fs::artifact_trust::ensure_private_directory(
            parent.parent().ok_or_else(control::invalid)?,
        )
        .map_err(io::Error::other)?;
        crate::fs::artifact_trust::ensure_private_directory(parent).map_err(io::Error::other)?;
    }
    let staged = tempfile::tempdir_in(parent)?;
    profile::initialize_profile(staged.path())?;
    apply_profile_permissions(staged.path(), user, sid)?;
    for dir in ["log", "cache"] {
        let path = staged.path().join("antigravity-cli").join(dir);
        std::fs::create_dir(&path)?;
        permissions(&path, user, sid, "0x1301bf")?;
    }
    std::fs::rename(staged.path(), profile)
}

fn prepare(
    installed: &Path,
    account: Option<&Path>,
    login: bool,
    mcp_socket: Option<&Path>,
) -> io::Result<Process> {
    use crate::fs::windows::{open_directory_no_reparse, open_parent_directories_no_reparse};
    let files = tempfile::tempdir()?;
    let base = files.path().join("runtime");
    let mut guards = create_runtime(&base)?;
    let executable = base.join("client.exe");
    let workspace = base.join("work");
    let home = base.join("home");
    let profile = match account {
        Some(root) => root.join("vendor"),
        None => base.join("vendor"),
    };
    let name = match account {
        Some(root) => format!(
            "Loupist.Google.{}",
            &crate::util::sha256(root.as_os_str().as_encoded_bytes())[..32]
        ),
        None => format!("Loupist.Check.{}", uuid::Uuid::new_v4().simple()),
    };
    stage_agy(installed, &executable)?;
    let package = Package::open(&name, account.is_none())?;
    let user = crate::broker::current_user_sid_string()?;
    let sid = package.sid_text()?;
    std::fs::create_dir(&home)?;
    std::fs::create_dir(&workspace)?;
    for path in [&home, &workspace] {
        permissions(path, &user, &sid, "0x1301bf")?;
    }
    for name in ["roaming", "local", "tmp"] {
        std::fs::create_dir(home.join(name))?;
    }
    permissions(&executable, &user, &sid, "GRGX")?;
    guards.push(pin_verified_agy(&executable)?);
    prepare_profile(&profile, account.is_some(), &user, &sid)?;
    guards.extend(open_parent_directories_no_reparse(&profile)?);
    guards.push(open_directory_no_reparse(&profile)?);
    pin_profile_policies(&profile, &user, &sid, &mut guards)?;
    if let Some(socket) = mcp_socket {
        crate::mcp_bridge::windows_unix_socket::grant(socket, &user, &sid)?;
    }
    let mut native = launch(
        package,
        &executable,
        &workspace,
        &home,
        &profile,
        account.is_some(),
        login,
        #[cfg(test)]
        None,
    )?;
    native.guards = guards;
    Ok(Process {
        native,
        files,
        workspace,
    })
}

fn pin_profile_policies(
    profile: &Path,
    user: &str,
    sid: &str,
    guards: &mut Vec<File>,
) -> io::Result<()> {
    use crate::fs::windows::{open_parent_directories_no_reparse, open_regular_no_reparse};
    use std::io::Read;
    for policy in profile::PROFILE_POLICIES {
        let expected = policy.current;
        let path = profile.join(policy.path);
        guards.extend(open_parent_directories_no_reparse(&path)?);
        let file = open_regular_no_reparse(&path)?;
        if policy.needs_upgrade(&file)? {
            drop(file);
            replace_policy(&path, expected, user, sid)?;
            let verified = open_regular_no_reparse(&path)?;
            let mut reread = Vec::new();
            (&verified)
                .take(expected.len() as u64 + 1)
                .read_to_end(&mut reread)?;
            if reread != expected {
                return Err(control::invalid());
            }
            guards.push(verified);
        } else {
            guards.push(file);
        }
    }
    Ok(())
}

fn replace_policy(path: &Path, bytes: &[u8], user: &str, package: &str) -> io::Result<()> {
    use crate::fs::windows::{
        mark_delete_on_close, open_child_no_reparse, open_directory_no_reparse,
        rename_child_replace, security_descriptor,
    };
    use std::io::Write;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_WRITE, FILE_SHARE_READ};

    let parent = path.parent().ok_or_else(control::invalid)?;
    let directory = open_directory_no_reparse(parent)?;
    let temporary = format!(".{}.tmp", uuid::Uuid::new_v4().simple());
    let descriptor = security_descriptor(&profile_sddl(user, package, "GR"))?;
    // SAFETY: create an ordinary sibling under the pinned parent with the final read-only package DACL.
    let mut staged = unsafe {
        open_child_no_reparse(
            &directory,
            OsStr::new(&temporary),
            FILE_GENERIC_WRITE | DELETE,
            FILE_SHARE_READ,
            2,
            0x40,
            Some(&descriptor),
        )
    }?;
    let publish = (|| {
        staged.write_all(bytes)?;
        staged.sync_all()?;
        rename_child_replace(
            &staged,
            &directory,
            path.file_name().ok_or_else(control::invalid)?,
        )
    })();
    if publish.is_err() {
        let _ = mark_delete_on_close(&staged);
    }
    publish
}

#[cfg(test)]
mod mcp_turn_test;
#[cfg(test)]
mod profile_tests;

#[cfg(test)]
#[test]
fn antigravity_migrates_both_sealed_profiles_and_rejects_unknown_policy() {
    use std::io::Read;
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    profile::initialize_profile(root).unwrap();
    let path = root.join("antigravity-cli/settings.json");
    let user = crate::broker::current_user_sid_string().unwrap();
    let sid = "S-1-15-2-1-2-3-4-5-6-7";
    for legacy in [
        profile::LEGACY_V1_SETTINGS_JSON,
        profile::LEGACY_V2_SETTINGS_JSON,
    ] {
        std::fs::write(&path, legacy).unwrap();
        let mut old = crate::fs::windows::open_atomic_snapshot_no_reparse(&path).unwrap();
        pin_profile_policies(root, &user, sid, &mut Vec::new()).unwrap();
        let mut retained = Vec::new();
        old.read_to_end(&mut retained).unwrap();
        assert_eq!(retained, legacy);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            include_bytes!("antigravity-settings.json").as_slice()
        );
    }
    std::fs::write(&path, b"{}").unwrap();
    assert!(pin_profile_policies(root, &user, sid, &mut Vec::new()).is_err());
    assert_eq!(std::fs::read(path).unwrap(), b"{}");
}

/// Real-parent handle inheritance would expose pipes to concurrent app
/// spawns. Only this suspended, job-owned process receives inheritable copies.
/// Its entry point is never resumed.
struct HandleParent {
    process: OwnedHandle,
}
impl HandleParent {
    fn new(job: &ChildProcessJob) -> io::Result<Self> {
        let raw_job = job.raw_handle();
        let mut attrs = Attributes::new(1)?;
        attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &raw_job)?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.lpAttributeList = attrs.ptr();
        let mut process = PROCESS_INFORMATION::default();
        let binary = wide(std::env::current_exe()?);
        let env = [0u16, 0];
        ok(unsafe {
            CreateProcessW(
                binary.as_ptr(),
                null_mut(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_SUSPENDED
                    | CREATE_NO_WINDOW
                    | CREATE_UNICODE_ENVIRONMENT,
                env.as_ptr().cast(),
                null(),
                &startup.StartupInfo,
                &mut process,
            )
        })?;
        let handle = unsafe { OwnedHandle::from_raw_handle(process.hProcess) };
        drop(unsafe { OwnedHandle::from_raw_handle(process.hThread) });
        Ok(Self { process: handle })
    }
    fn duplicate(&self, handle: HANDLE) -> io::Result<HANDLE> {
        let mut remote = null_mut();
        ok(unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                handle,
                self.process.as_raw_handle(),
                &mut remote,
                0,
                1,
                DUPLICATE_SAME_ACCESS,
            )
        })?;
        Ok(remote)
    }
}
impl Drop for HandleParent {
    fn drop(&mut self) {
        unsafe {
            TerminateProcess(self.process.as_raw_handle(), 0);
        }
    }
}

#[cfg_attr(test, allow(clippy::too_many_arguments))]
fn launch(
    package: Package,
    executable: &Path,
    workspace: &Path,
    home: &Path,
    profile: &Path,
    online: bool,
    login: bool,
    #[cfg(test)] fixture_port: Option<u16>,
) -> io::Result<Child> {
    let (input, writer) = pipe()?;
    let (reader, output) = pipe()?;
    let errors = std::fs::OpenOptions::new().write(true).open("NUL")?;
    let ancestor_job = ChildProcessJob::new_unassigned(Some(2)).map_err(io::Error::other)?;
    let parent = HandleParent::new(&ancestor_job)?;
    let parent_handle = parent.process.as_raw_handle();
    let handles = [
        parent.duplicate(input.as_raw_handle())?,
        parent.duplicate(output.as_raw_handle())?,
        parent.duplicate(errors.as_raw_handle())?,
    ];
    let mut capability_storage = [0usize; 16];
    let mut length = size_of_val(&capability_storage) as u32;
    let mut internet = SID_AND_ATTRIBUTES::default();
    if online {
        ok(unsafe {
            CreateWellKnownSid(
                WinCapabilityInternetClientSid,
                null_mut(),
                capability_storage.as_mut_ptr().cast(),
                &mut length,
            )
        })?;
        internet.Sid = capability_storage.as_mut_ptr().cast();
        internet.Attributes = windows_sys::Win32::System::SystemServices::SE_GROUP_ENABLED as u32;
    }
    let capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: package.sid,
        Capabilities: if online { &mut internet } else { null_mut() },
        CapabilityCount: u32::from(online),
        Reserved: 0,
    };
    let job = ChildProcessJob::new_unassigned(Some(1)).map_err(io::Error::other)?;
    let job_handle = job.raw_handle();
    let mut attributes = Attributes::new(4)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_PARENT_PROCESS, &parent_handle)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job_handle)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)?;
    let mut info = STARTUPINFOEXW::default();
    info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    info.StartupInfo.hStdInput = handles[0];
    info.StartupInfo.hStdOutput = handles[1];
    info.StartupInfo.hStdError = handles[2];
    info.lpAttributeList = attributes.ptr();
    let os = crate::util::windows_system_root()?;
    let vars = [
        ("AGY_DISABLE_UPDATES", "1".into()),
        ("APPDATA", home.join("roaming")),
        ("HOME", home.to_owned()),
        ("LOCALAPPDATA", home.join("local")),
        ("SYSTEMROOT", PathBuf::from(&os)),
        ("TEMP", home.join("tmp")),
        ("TMP", home.join("tmp")),
        ("USERPROFILE", home.to_owned()),
        ("WINDIR", PathBuf::from(os)),
    ];
    #[cfg(test)]
    let vars = vars
        .into_iter()
        .chain(fixture_port.into_iter().flat_map(|port| {
            [
                ("GEMINI_API_KEY", PathBuf::from("synthetic-fixture")),
                (
                    "GOOGLE_GEMINI_BASE_URL",
                    PathBuf::from(format!("http://127.0.0.1:{port}")),
                ),
            ]
        }));
    let mut environment = Vec::new();
    for (key, value) in vars {
        environment.extend(key.encode_utf16());
        environment.push('=' as u16);
        environment.extend(wide(value));
    }
    environment.push(0);
    // All switches and leaf names are fixed by the host; Windows file names
    // cannot contain double quotes and neither path ends in a separator.
    let mut command = std::ffi::OsString::from("\"");
    command.push(executable);
    command.push("\" acp --disable-telemetry --include-default-customizations=false --sandbox --agent loupist-chat --app-data-dir antigravity-cli --gemini-dir \"");
    command.push(profile);
    command.push("\"");
    if login {
        command.push(" --login");
    }
    let mut command = wide(command);
    let mut process = PROCESS_INFORMATION::default();
    ok(unsafe {
        CreateProcessW(
            wide(executable).as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_SUSPENDED
                | CREATE_NO_WINDOW,
            environment.as_ptr().cast(),
            wide(workspace).as_ptr(),
            &info.StartupInfo,
            &mut process,
        )
    })?;
    let handle = unsafe { OwnedHandle::from_raw_handle(process.hProcess) };
    let _thread = unsafe { OwnedHandle::from_raw_handle(process.hThread) };
    if unsafe { ResumeThread(_thread.as_raw_handle()) } == u32::MAX {
        return Err(io::Error::last_os_error());
    }
    drop(parent);
    Ok(Child {
        job,
        process: handle,
        reader: Some(tokio::fs::File::from_std(File::from(reader))),
        writer: Some(tokio::fs::File::from_std(File::from(writer))),
        package,
        _ancestor_job: ancestor_job,
        guards: Vec::new(),
    })
}
