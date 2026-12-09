//! Durable ownership records for app-spawned process groups.
//!
//! A lease is written after `spawn` and before a sidecar is used. If Loupist
//! itself is killed, the next instance can prove that a still-running process
//! group is the exact group it created before signaling it. The lease is not a
//! lock: the app-wide instance lock must already be held during recovery.

#[cfg(target_os = "macos")]
pub(crate) mod macos_commands;
#[cfg(unix)]
mod owned;
#[cfg(all(unix, not(test)))]
pub(crate) use owned::HOST_PROCESS_GROUPS;
#[cfg(unix)]
pub(crate) use owned::{OwnedProcessGroup, ProcessGroups};

#[cfg(unix)]
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use sha2::{Digest, Sha256};
#[cfg(any(unix, windows))]
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::{
    ffi::OsStr,
    io::{Read, Write},
    path::PathBuf,
};
use std::{fs, io, path::Path};
use thiserror::Error;
#[cfg(unix)]
use uuid::Uuid;

#[cfg(windows)]
use tokio::process::Child;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        },
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{
            GetProcessIdOfThread, OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED,
            THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
        },
    },
};

#[cfg(unix)]
use rustix::{
    fd::OwnedFd,
    fs::{
        fchmod, fstat, fsync, open, openat, renameat, unlinkat, AtFlags, Dir, FileType, Mode,
        OFlags,
    },
    io::Errno,
};
#[cfg(unix)]
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};

#[cfg(unix)]
const LEASE_SCHEMA: u32 = 1;
#[cfg(unix)]
const MAX_LEASE_BYTES: u64 = 16 * 1024;
#[cfg(unix)]
const MAX_LEASE_ENTRIES: usize = 64;
#[cfg(unix)]
const MAX_GROUP_MEMBERS: usize = 4096;
#[cfg(unix)]
const RECOVERY_TERM_GRACE: Duration = Duration::from_secs(1);
#[cfg(unix)]
const RECOVERY_KILL_GRACE: Duration = Duration::from_secs(2);
#[cfg(unix)]
const POLL_INTERVAL: Duration = Duration::from_millis(25);
#[cfg(windows)]
const WINDOWS_JOB_POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Debug, Error)]
pub enum ProcessLeaseError {
    // Keep the OS error visible: the message contains no pathname or secret,
    // and the errno is essential for distinguishing a disappearing process
    // group from a lease-filesystem failure.
    #[error("process lease I/O failed: {0}")]
    Io(#[source] io::Error),
    #[cfg(unix)]
    #[error("process lease directory or record is not private and regular")]
    UnsafeFilesystemEntry,
    #[cfg(unix)]
    #[error("process lease record is invalid")]
    InvalidRecord,
    #[cfg(unix)]
    #[error("process lease limit was exceeded")]
    LimitExceeded,
    #[error("leased process identity does not match the live process")]
    IdentityMismatch,
    #[cfg(all(unix, any(target_os = "macos", test)))]
    #[error("live process failed post-exec signature verification")]
    VerificationFailed,
    #[cfg(unix)]
    #[error("a process group exists without a verifiable leased leader")]
    UnknownProcessGroup,
    #[error("leased process group did not stop")]
    StopTimeout,
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    #[error("process identity is unsupported on this platform")]
    UnsupportedPlatform,
}

impl From<io::Error> for ProcessLeaseError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcessKind {
    OfficialClient,
    Pi,
    Mcp,
    Graph,
}

#[cfg(unix)]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct StartIdentity {
    source: String,
    primary: u64,
    secondary: u64,
}

#[cfg(unix)]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ExecutableIdentity {
    pub(crate) device: u64,
    pub(crate) inode: u64,
    pub(crate) path_sha256: String,
}

#[cfg(all(unix, any(target_os = "macos", test)))]
impl ExecutableIdentity {
    /// Captures the immutable `(device, inode, canonical path digest)` from an
    /// already-opened regular file descriptor so lease registration never has to
    /// re-stat a mutable pathname on disk.
    pub(crate) fn from_open_file(canonical_path: &Path, file: &fs::File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            path_sha256: hash_path(canonical_path),
        })
    }
}

#[cfg(unix)]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct ProcessLeaseRecord {
    schema: u32,
    nonce: String,
    kind: ProcessKind,
    leader_pid: i32,
    process_group_id: i32,
    start: StartIdentity,
    executable: ExecutableIdentity,
}

#[cfg(unix)]
#[derive(Clone, Debug, Eq, PartialEq)]
struct ProcessIdentity {
    process_group_id: i32,
    start: StartIdentity,
    executable: ExecutableIdentity,
}

#[cfg(unix)]
struct ObservedProcess {
    identity: ProcessIdentity,
    zombie: bool,
}

/// A durable record for one child-led process group.
///
/// Dropping this value leaves the lease on disk. The owner or startup
/// recovery removes it after the whole group is confirmed exited.
#[cfg(unix)]
pub struct ChildProcessLease {
    directory: PathBuf,
    file_name: String,
}

/// Owns a Windows child tree with `KILL_ON_JOB_CLOSE` semantics.
///
/// The handle is intentionally process-local. If Loupist crashes, Windows
/// closes the handle and terminates every process assigned to the job, so no
/// durable recovery record is needed on this platform.
#[cfg(windows)]
pub struct ChildProcessJob {
    handle: HANDLE,
}

#[cfg(windows)]
// Windows kernel handles can be closed or used from any thread. This value is
// the unique owner and exposes only thread-safe Job Object operations.
unsafe impl Send for ChildProcessJob {}
#[cfg(windows)]
unsafe impl Sync for ChildProcessJob {}

#[cfg(windows)]
impl ChildProcessJob {
    /// Suspends the new child before user code can create descendants. `assign`
    /// resumes its primary thread only after Job Object ownership is installed.
    pub fn configure_command(command: &mut tokio::process::Command) {
        command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
    }

    pub fn assign(child: &Child) -> Result<Self, ProcessLeaseError> {
        Self::assign_with_process_limit(child, None)
    }

    pub(crate) fn configure_single_process_command(command: &mut tokio::process::Command) {
        command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
    }

    pub(crate) fn assign_single_process(child: &Child) -> Result<Self, ProcessLeaseError> {
        Self::assign_with_process_limit(child, Some(1))
    }

    fn assign_with_process_limit(
        child: &Child,
        active_process_limit: Option<u32>,
    ) -> Result<Self, ProcessLeaseError> {
        let process_id = child.id().ok_or(ProcessLeaseError::IdentityMismatch)?;
        let process = child
            .raw_handle()
            .ok_or(ProcessLeaseError::IdentityMismatch)? as HANDLE;
        let job = Self::new_unassigned(active_process_limit)?;
        // The newly spawned process is still suspended here.
        if unsafe { AssignProcessToJobObject(job.handle, process) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        resume_primary_thread(process_id)?;
        Ok(job)
    }

    /// Suitable for PROC_THREAD_ATTRIBUTE_JOB_LIST, which attaches this job
    /// atomically at creation, including if the calling app exits mid-launch.
    pub(crate) fn raw_handle(&self) -> HANDLE {
        self.handle
    }

    pub(crate) fn new_unassigned(
        active_process_limit: Option<u32>,
    ) -> Result<Self, ProcessLeaseError> {
        // SAFETY: null security attributes and name request a private,
        // unnamed job object owned solely by this process.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error().into());
        }

        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if let Some(limit) = active_process_limit {
            limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            limits.BasicLimitInformation.ActiveProcessLimit = limit;
        }
        // SAFETY: `limits` has the exact layout and size required by the
        // JobObjectExtendedLimitInformation information class.
        let configured = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            let error = io::Error::last_os_error();
            // SAFETY: `handle` is live and owned by this function.
            unsafe { CloseHandle(handle) };
            return Err(error.into());
        }

        Ok(Self { handle })
    }

    /// Terminates all live processes in the owned tree. The handle remains
    /// valid so the caller can wait for the leader before dropping ownership.
    pub fn terminate(&self) -> Result<(), ProcessLeaseError> {
        // SAFETY: the job handle is live for the lifetime of `self`.
        if unsafe { TerminateJobObject(self.handle, 1) } == 0 {
            Err(io::Error::last_os_error().into())
        } else {
            Ok(())
        }
    }

    /// Terminates the full job tree and does not return until Windows reports
    /// that no process remains active in the job.
    pub async fn terminate_and_wait(&self, deadline: Duration) -> Result<(), ProcessLeaseError> {
        self.terminate()?;
        self.wait_for_exit(deadline).await
    }

    /// Observes the owned tree without ending a helper that is still running.
    pub(crate) async fn wait_for_exit(&self, deadline: Duration) -> Result<(), ProcessLeaseError> {
        let started = Instant::now();
        loop {
            if self.active_processes()? == 0 {
                return Ok(());
            }
            if started.elapsed() >= deadline {
                return Err(ProcessLeaseError::StopTimeout);
            }
            tokio::time::sleep(WINDOWS_JOB_POLL_INTERVAL).await;
        }
    }

    fn active_processes(&self) -> Result<u32, ProcessLeaseError> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: `accounting` has the exact layout and size required by the
        // JobObjectBasicAccountingInformation information class.
        if unsafe {
            QueryInformationJobObject(
                self.handle,
                JobObjectBasicAccountingInformation,
                (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        } == 0
        {
            Err(io::Error::last_os_error().into())
        } else {
            Ok(accounting.ActiveProcesses)
        }
    }
}

#[cfg(windows)]
fn resume_primary_thread(process_id: u32) -> Result<(), ProcessLeaseError> {
    // SAFETY: this creates an owned snapshot handle with no input pointers.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error().into());
    }
    let result = (|| {
        let mut entry = THREADENTRY32 {
            dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        // SAFETY: `entry` is initialized with the required structure size.
        if unsafe { Thread32First(snapshot, &mut entry) } == 0 {
            return Err(ProcessLeaseError::Io(io::Error::last_os_error()));
        }
        let mut primary_thread_id = None;
        loop {
            if entry.th32OwnerProcessID == process_id {
                // CREATE_SUSPENDED creates exactly one initial thread. Refuse
                // ambiguous state instead of resuming an arbitrary injected or
                // instrumented thread.
                if primary_thread_id.replace(entry.th32ThreadID).is_some() {
                    return Err(ProcessLeaseError::IdentityMismatch);
                }
            }
            // SAFETY: `entry` remains valid for the next snapshot record.
            if unsafe { Thread32Next(snapshot, &mut entry) } == 0 {
                // SAFETY: this observes the error from the immediately
                // preceding Thread32Next call.
                if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
                    return Err(ProcessLeaseError::Io(io::Error::last_os_error()));
                }
                break;
            }
        }
        let primary_thread_id = primary_thread_id.ok_or(ProcessLeaseError::IdentityMismatch)?;
        // SAFETY: the id came from the snapshot and only resume/query rights are
        // requested. Ownership is rechecked on the opened handle below.
        let thread = unsafe {
            OpenThread(
                THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                0,
                primary_thread_id,
            )
        };
        if thread.is_null() {
            return Err(ProcessLeaseError::Io(io::Error::last_os_error()));
        }
        let owner_process_id = unsafe { GetProcessIdOfThread(thread) };
        if owner_process_id == 0 {
            let error = io::Error::last_os_error();
            unsafe { CloseHandle(thread) };
            return Err(ProcessLeaseError::Io(error));
        }
        if owner_process_id != process_id {
            unsafe { CloseHandle(thread) };
            return Err(ProcessLeaseError::IdentityMismatch);
        }
        let resumed = unsafe { ResumeThread(thread) };
        unsafe { CloseHandle(thread) };
        if resumed == u32::MAX {
            Err(ProcessLeaseError::Io(io::Error::last_os_error()))
        } else if resumed == 0 {
            Err(ProcessLeaseError::IdentityMismatch)
        } else {
            Ok(())
        }
    })();
    // SAFETY: `snapshot` is owned by this function.
    unsafe { CloseHandle(snapshot) };
    result
}

#[cfg(windows)]
impl Drop for ChildProcessJob {
    fn drop(&mut self) {
        // Closing the final handle enforces JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
        // SAFETY: this value uniquely owns the handle.
        unsafe { CloseHandle(self.handle) };
    }
}

#[cfg(unix)]
impl ChildProcessLease {
    pub fn register(
        directory: &Path,
        kind: ProcessKind,
        leader_pid: i32,
        process_group_id: i32,
        expected_executable: &Path,
    ) -> Result<Self, ProcessLeaseError> {
        if leader_pid <= 1 || process_group_id != leader_pid {
            return Err(ProcessLeaseError::InvalidRecord);
        }
        prepare_lease_directory(directory)?;
        let observed = query_process(leader_pid)?
            .filter(|process| !process.zombie)
            .ok_or(ProcessLeaseError::IdentityMismatch)?;
        if observed.identity.process_group_id != process_group_id {
            return Err(ProcessLeaseError::IdentityMismatch);
        }
        require_expected_executable(expected_executable, &observed.identity.executable)?;

        let nonce = Uuid::new_v4().simple().to_string();
        let record = ProcessLeaseRecord {
            schema: LEASE_SCHEMA,
            nonce: nonce.clone(),
            kind,
            leader_pid,
            process_group_id,
            start: observed.identity.start,
            executable: observed.identity.executable,
        };
        let file_name = lease_file_name(&nonce);
        write_record_atomically(directory, &file_name, &record)?;
        Ok(Self {
            directory: directory.to_path_buf(),
            file_name,
        })
    }

    /// Registers a durable lease bound directly to a pre-verified open-file
    /// [`ExecutableIdentity`] and a caller-supplied live-PID cryptographic
    /// verifier (e.g. macOS `Security.framework` `SecCodeCheckValidity` +
    /// `CDHash` check). Never re-reads `fs::metadata` on a mutable pathname.
    #[cfg(all(unix, any(target_os = "macos", test)))]
    pub(crate) fn register_verified(
        directory: &Path,
        kind: ProcessKind,
        leader_pid: i32,
        process_group_id: i32,
        expected: &ExecutableIdentity,
        verify_live: impl FnOnce(i32) -> Result<(), ProcessLeaseError>,
    ) -> Result<Self, ProcessLeaseError> {
        if leader_pid <= 1 || process_group_id != leader_pid {
            return Err(ProcessLeaseError::InvalidRecord);
        }
        prepare_lease_directory(directory)?;
        let observed = query_process(leader_pid)?
            .filter(|process| !process.zombie)
            .ok_or(ProcessLeaseError::IdentityMismatch)?;
        if observed.identity.process_group_id != process_group_id
            || observed.identity.executable != *expected
        {
            return Err(ProcessLeaseError::IdentityMismatch);
        }
        verify_live(leader_pid)?;
        let confirmed = query_process(leader_pid)?
            .filter(|process| !process.zombie)
            .ok_or(ProcessLeaseError::IdentityMismatch)?;
        if confirmed.identity != observed.identity {
            return Err(ProcessLeaseError::IdentityMismatch);
        }

        let nonce = Uuid::new_v4().simple().to_string();
        let record = ProcessLeaseRecord {
            schema: LEASE_SCHEMA,
            nonce: nonce.clone(),
            kind,
            leader_pid,
            process_group_id,
            start: confirmed.identity.start,
            executable: confirmed.identity.executable,
        };
        let file_name = lease_file_name(&nonce);
        write_record_atomically(directory, &file_name, &record)?;
        Ok(Self {
            directory: directory.to_path_buf(),
            file_name,
        })
    }
}

/// Creates and tightens the app-owned lease directory. This must run after the
/// single-instance lock is acquired.
pub fn prepare_lease_directory(directory: &Path) -> Result<(), ProcessLeaseError> {
    fs::create_dir_all(directory)?;
    #[cfg(unix)]
    {
        let descriptor = open_lease_directory(directory)?;
        let metadata = fstat(&descriptor).map_err(errno_io)?;
        if FileType::from_raw_mode(metadata.st_mode) != FileType::Directory
            || metadata.st_uid != effective_uid()
        {
            return Err(ProcessLeaseError::UnsafeFilesystemEntry);
        }
        fchmod(&descriptor, Mode::RWXU).map_err(errno_io)?;
        fsync(&descriptor).map_err(errno_io)?;
    }
    Ok(())
}

/// Recovers groups from a previous app process. The caller must hold the
/// app-wide single-instance lock. Every record is parsed and validated before
/// any group is signaled, so an unknown record fails the whole pass closed.
pub fn recover_orphaned_processes(directory: &Path) -> Result<(), ProcessLeaseError> {
    #[cfg(unix)]
    {
        prepare_lease_directory(directory)?;
        let leases = read_all_records(directory)?;
        let mut actions = Vec::with_capacity(leases.len());
        let mut groups = std::collections::BTreeSet::new();
        for (file_name, record) in leases {
            if !groups.insert(record.process_group_id) {
                return Err(ProcessLeaseError::InvalidRecord);
            }
            actions.push(classify_recovery(file_name, record)?);
        }

        for action in actions {
            match action {
                RecoveryAction::Remove { file_name } => remove_record(directory, &file_name)?,
                RecoveryAction::Keep => {}
                RecoveryAction::Terminate { file_name, record } => {
                    // Narrow the PID-reuse window by validating the leader again
                    // immediately before signaling, using the same start-first
                    // policy as classification.
                    let record = match classify_recovery(file_name.clone(), record)? {
                        RecoveryAction::Terminate { record, .. } => record,
                        RecoveryAction::Remove { .. } => {
                            remove_record(directory, &file_name)?;
                            continue;
                        }
                        RecoveryAction::Keep => continue,
                    };

                    signal_process_group(record.process_group_id, libc::SIGTERM)?;
                    if !wait_for_group_exit_blocking(record.process_group_id, RECOVERY_TERM_GRACE)?
                    {
                        signal_process_group(record.process_group_id, libc::SIGKILL)?;
                        if !wait_for_group_exit_blocking(
                            record.process_group_id,
                            RECOVERY_KILL_GRACE,
                        )? {
                            return Err(ProcessLeaseError::StopTimeout);
                        }
                    }
                    remove_record(directory, &file_name)?;
                }
            }
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        // Windows Job Objects terminate their assigned tree when the owning
        // app handle closes, including hard crashes. Startup only needs to
        // establish the private directory used by the cross-platform layout.
        prepare_lease_directory(directory)
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = directory;
        Err(ProcessLeaseError::UnsupportedPlatform)
    }
}

/// Signals a process group already owned and held by the current app process.
#[cfg(unix)]
pub fn signal_process_group(process_group_id: i32, signal: i32) -> Result<(), ProcessLeaseError> {
    if process_group_id <= 1 {
        return Err(ProcessLeaseError::InvalidRecord);
    }
    // SAFETY: callers only pass a positive, child-created group id. Negating
    // it scopes the signal to that group.
    let result = unsafe { libc::kill(-process_group_id, signal) };
    if result == 0 {
        Ok(())
    } else {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err(error.into())
        }
    }
}

/// The result of a bounded app-owned process-group exit observation.
///
/// Only [`ProcessGroupTermination::Confirmed`] establishes that no group
/// member can still execute or mutate child-owned artifacts. Callers must
/// treat every other result as unsafe to reuse those artifacts.
#[cfg(unix)]
#[derive(Debug)]
#[must_use = "only Confirmed makes child-owned artifacts safe to reuse"]
pub(crate) enum ProcessGroupTermination {
    Confirmed,
    Unconfirmed,
}

#[cfg(unix)]
impl ProcessGroupTermination {
    pub(crate) const fn is_confirmed(&self) -> bool {
        matches!(self, Self::Confirmed)
    }
}

/// Waits until a group has no live members. Zombies count as exited because
/// they cannot execute and may await an external init process to reap them.
#[cfg(unix)]
pub async fn wait_for_process_group_exit(process_group_id: i32) -> Result<(), ProcessLeaseError> {
    loop {
        if process_group_state(process_group_id)? != GroupState::Live {
            return Ok(());
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

/// Non-destructive liveness observation before a caller reaps its owned
/// leader. This does not authorize signaling an unowned process group.
#[cfg(unix)]
pub(crate) fn process_group_has_exited(process_group_id: i32) -> Result<bool, ProcessLeaseError> {
    Ok(process_group_state(process_group_id)? != GroupState::Live)
}

/// Observes an owned process group for a bounded interval.
///
/// A timeout or an inability to prove the group state is deliberately
/// reported as `Unconfirmed`: callers must not reuse files the group could
/// still write until a later confirmed observation or next-start recovery.
#[cfg(unix)]
pub(crate) async fn confirm_process_group_exit(
    process_group_id: i32,
    deadline: Duration,
) -> ProcessGroupTermination {
    match tokio::time::timeout(deadline, wait_for_process_group_exit(process_group_id)).await {
        Ok(Ok(())) => ProcessGroupTermination::Confirmed,
        Ok(Err(_)) | Err(_) => ProcessGroupTermination::Unconfirmed,
    }
}

#[cfg(unix)]
#[derive(Debug)]
enum RecoveryAction {
    Keep,
    Remove {
        file_name: String,
    },
    Terminate {
        file_name: String,
        record: ProcessLeaseRecord,
    },
}

#[cfg(unix)]
fn classify_recovery(
    file_name: String,
    record: ProcessLeaseRecord,
) -> Result<RecoveryAction, ProcessLeaseError> {
    let Some(start) = query_start_identity(record.leader_pid)? else {
        return classify_absent_leader(file_name, record.process_group_id);
    };
    if start != record.start {
        // PID reuse (including a reboot) proves the former leader/group is
        // gone. Do not inspect the new holder's possibly unreadable image.
        return Ok(RecoveryAction::Remove { file_name });
    }
    match query_process(record.leader_pid) {
        Ok(Some(observed)) => {
            if observed.identity.start != record.start {
                return Ok(RecoveryAction::Remove { file_name });
            }
            if !record_matches(&record, &observed.identity) {
                // The same process may have re-execed or its bundle may
                // have moved. Keep tracking it, but do not signal it while
                // its full identity cannot be proved.
                return Ok(RecoveryAction::Keep);
            }
            if observed.zombie && process_group_state(record.process_group_id)? != GroupState::Live
            {
                Ok(RecoveryAction::Remove { file_name })
            } else {
                Ok(RecoveryAction::Terminate { file_name, record })
            }
        }
        Ok(None) => classify_absent_leader(file_name, record.process_group_id),
        Err(_) => match query_start_identity(record.leader_pid)? {
            Some(start) if start != record.start => Ok(RecoveryAction::Remove { file_name }),
            Some(_) => Ok(RecoveryAction::Keep),
            None => classify_absent_leader(file_name, record.process_group_id),
        },
    }
}

#[cfg(unix)]
fn classify_absent_leader(
    file_name: String,
    process_group_id: i32,
) -> Result<RecoveryAction, ProcessLeaseError> {
    match process_group_state(process_group_id)? {
        GroupState::Gone | GroupState::ZombiesOnly => Ok(RecoveryAction::Remove { file_name }),
        GroupState::Live => Err(ProcessLeaseError::UnknownProcessGroup),
    }
}

#[cfg(unix)]
fn record_matches(record: &ProcessLeaseRecord, identity: &ProcessIdentity) -> bool {
    record.process_group_id == identity.process_group_id
        && record.start == identity.start
        && record.executable == identity.executable
}

#[cfg(unix)]
fn require_expected_executable(
    expected: &Path,
    observed: &ExecutableIdentity,
) -> Result<(), ProcessLeaseError> {
    let metadata = fs::metadata(expected)?;
    if !metadata.is_file() || metadata.dev() != observed.device || metadata.ino() != observed.inode
    {
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    Ok(())
}

#[cfg(unix)]
fn write_record_atomically(
    directory: &Path,
    file_name: &str,
    record: &ProcessLeaseRecord,
) -> Result<(), ProcessLeaseError> {
    let bytes = serde_json::to_vec(record).map_err(|_| ProcessLeaseError::InvalidRecord)?;
    if bytes.len() as u64 > MAX_LEASE_BYTES {
        return Err(ProcessLeaseError::LimitExceeded);
    }
    let directory_fd = open_lease_directory(directory)?;
    ensure_entry_budget(&directory_fd)?;
    let temporary_name = format!(".{file_name}.tmp");
    let descriptor = openat(
        &directory_fd,
        temporary_name.as_str(),
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )
    .map_err(errno_io)?;

    let result = (|| -> Result<(), ProcessLeaseError> {
        let mut file = fs::File::from(descriptor);
        file.write_all(&bytes)?;
        file.sync_all()?;
        let metadata = fstat(&file).map_err(errno_io)?;
        require_private_regular_file(&metadata)?;
        drop(file);
        renameat(
            &directory_fd,
            temporary_name.as_str(),
            &directory_fd,
            file_name,
        )
        .map_err(errno_io)?;
        fsync(&directory_fd).map_err(errno_io)?;
        Ok(())
    })();

    if result.is_err() {
        let _ = unlinkat(&directory_fd, temporary_name.as_str(), AtFlags::empty());
        let _ = fsync(&directory_fd);
    }
    result
}

#[cfg(unix)]
fn read_all_records(
    directory: &Path,
) -> Result<Vec<(String, ProcessLeaseRecord)>, ProcessLeaseError> {
    let directory_fd = open_lease_directory(directory)?;
    let scan_fd = open_lease_directory(directory)?;
    let mut entries = Dir::read_from(scan_fd).map_err(errno_io)?;
    let mut records = Vec::new();
    for entry in &mut entries {
        let entry = entry.map_err(errno_io)?;
        let name_bytes = entry.file_name().to_bytes();
        if name_bytes == b"." || name_bytes == b".." {
            continue;
        }
        if records.len() >= MAX_LEASE_ENTRIES {
            return Err(ProcessLeaseError::LimitExceeded);
        }
        let name = std::str::from_utf8(name_bytes)
            .map_err(|_| ProcessLeaseError::UnsafeFilesystemEntry)?;
        let nonce = nonce_from_file_name(name).ok_or(ProcessLeaseError::UnsafeFilesystemEntry)?;
        let descriptor = openat(
            &directory_fd,
            OsStr::from_bytes(name_bytes),
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(safe_open_error)?;
        let record = read_record(descriptor)?;
        validate_record(&record, nonce)?;
        records.push((name.to_owned(), record));
    }
    records.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(records)
}

#[cfg(unix)]
fn read_record(descriptor: OwnedFd) -> Result<ProcessLeaseRecord, ProcessLeaseError> {
    let before = fstat(&descriptor).map_err(errno_io)?;
    require_private_regular_file(&before)?;
    if before.st_size < 0 || before.st_size as u64 > MAX_LEASE_BYTES {
        return Err(ProcessLeaseError::LimitExceeded);
    }
    let advertised_size = before.st_size as usize;
    let mut file = fs::File::from(descriptor);
    let mut bytes = Vec::with_capacity(advertised_size);
    (&mut file)
        .take(MAX_LEASE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    let after = fstat(&file).map_err(errno_io)?;
    if bytes.len() > MAX_LEASE_BYTES as usize
        || bytes.len() != advertised_size
        || after.st_size != before.st_size
        || after.st_ino != before.st_ino
        || after.st_dev != before.st_dev
    {
        return Err(ProcessLeaseError::UnsafeFilesystemEntry);
    }
    serde_json::from_slice(&bytes).map_err(|_| ProcessLeaseError::InvalidRecord)
}

#[cfg(unix)]
fn validate_record(record: &ProcessLeaseRecord, file_nonce: &str) -> Result<(), ProcessLeaseError> {
    #[cfg(target_os = "macos")]
    let valid_source = record.start.source == "macos_proc_bsdinfo_v1";
    #[cfg(target_os = "linux")]
    let valid_source = record
        .start
        .source
        .strip_prefix("linux_proc_stat_v1:")
        .is_some_and(|boot| Uuid::parse_str(boot).is_ok_and(|id| id.to_string() == boot));
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let valid_source = return Err(ProcessLeaseError::UnsupportedPlatform);
    if record.schema != LEASE_SCHEMA
        || record.nonce != file_nonce
        || !is_nonce(file_nonce)
        || record.leader_pid <= 1
        || record.process_group_id != record.leader_pid
        || !valid_source
        || record.executable.device == 0
        || record.executable.inode == 0
        || !is_sha256(&record.executable.path_sha256)
    {
        return Err(ProcessLeaseError::InvalidRecord);
    }
    Ok(())
}

#[cfg(unix)]
fn remove_record(directory: &Path, file_name: &str) -> Result<(), ProcessLeaseError> {
    if nonce_from_file_name(file_name).is_none() {
        return Err(ProcessLeaseError::InvalidRecord);
    }
    let directory_fd = open_lease_directory(directory)?;
    // Shutdown recovery and a cancelled owner's cleanup may confirm the same exit.
    // An already removed record needs no further cleanup; other failures stay visible.
    match unlinkat(&directory_fd, file_name, AtFlags::empty()) {
        Ok(()) | Err(Errno::NOENT) => {}
        Err(error) => return Err(errno_io(error)),
    }
    fsync(&directory_fd).map_err(errno_io)?;
    Ok(())
}

#[cfg(unix)]
fn ensure_entry_budget(directory: &OwnedFd) -> Result<(), ProcessLeaseError> {
    let mut entries = Dir::read_from(directory).map_err(errno_io)?;
    let mut count = 0_usize;
    for entry in &mut entries {
        let entry = entry.map_err(errno_io)?;
        let name = entry.file_name().to_bytes();
        if name == b"." || name == b".." {
            continue;
        }
        count += 1;
        if count >= MAX_LEASE_ENTRIES {
            return Err(ProcessLeaseError::LimitExceeded);
        }
    }
    Ok(())
}

#[cfg(unix)]
fn require_private_regular_file(metadata: &rustix::fs::Stat) -> Result<(), ProcessLeaseError> {
    if FileType::from_raw_mode(metadata.st_mode) != FileType::RegularFile
        || metadata.st_uid != effective_uid()
        || metadata.st_nlink != 1
        || metadata.st_mode & 0o077 != 0
    {
        return Err(ProcessLeaseError::UnsafeFilesystemEntry);
    }
    Ok(())
}

#[cfg(unix)]
fn open_lease_directory(directory: &Path) -> Result<OwnedFd, ProcessLeaseError> {
    open(
        directory,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(safe_open_error)
}

#[cfg(unix)]
fn safe_open_error(error: Errno) -> ProcessLeaseError {
    match error {
        Errno::LOOP | Errno::NOTDIR => ProcessLeaseError::UnsafeFilesystemEntry,
        _ => errno_io(error),
    }
}

#[cfg(unix)]
fn errno_io(error: Errno) -> ProcessLeaseError {
    ProcessLeaseError::Io(io::Error::from(error))
}

#[cfg(unix)]
fn effective_uid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

#[cfg(unix)]
fn lease_file_name(nonce: &str) -> String {
    format!("lease-{nonce}.json")
}

#[cfg(unix)]
fn nonce_from_file_name(name: &str) -> Option<&str> {
    name.strip_prefix("lease-")
        .and_then(|value| value.strip_suffix(".json"))
        .filter(|value| is_nonce(value))
}

#[cfg(unix)]
fn is_nonce(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(unix)]
fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum GroupState {
    Gone,
    ZombiesOnly,
    Live,
}

#[cfg(unix)]
fn wait_for_group_exit_blocking(
    process_group_id: i32,
    grace: Duration,
) -> Result<bool, ProcessLeaseError> {
    let deadline = Instant::now() + grace;
    loop {
        if process_group_state(process_group_id)? != GroupState::Live {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(unix)]
fn process_group_state(process_group_id: i32) -> Result<GroupState, ProcessLeaseError> {
    if process_group_id <= 1 {
        return Err(ProcessLeaseError::InvalidRecord);
    }
    // Kernel group visibility and platform process enumeration can briefly
    // disagree while a leader exits or becomes a zombie. Retry only that
    // explicit unknown state; a persistent unverifiable group still fails
    // closed and is never signalled.
    for attempt in 0..4 {
        if !kernel_process_group_exists(process_group_id)? {
            return Ok(GroupState::Gone);
        }
        let state = platform_process_group_state(process_group_id);
        match state {
            Err(ProcessLeaseError::UnknownProcessGroup) if attempt < 3 => {
                std::thread::sleep(POLL_INTERVAL);
            }
            result => return result,
        }
    }
    unreachable!("bounded process-group state retry always returns")
}

#[cfg(target_os = "macos")]
fn platform_process_group_state(process_group_id: i32) -> Result<GroupState, ProcessLeaseError> {
    macos_process_group_state(process_group_id)
}

#[cfg(target_os = "linux")]
fn platform_process_group_state(process_group_id: i32) -> Result<GroupState, ProcessLeaseError> {
    // A filtered procfs could hide a live descendant while exposing only its
    // zombie parent. Such a mount cannot establish that a group has exited.
    require_visible_linux_procfs()?;
    let mut members = 0_usize;
    let mut live = false;
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<i32>().ok())
        else {
            continue;
        };
        let Some(info) = linux_basic_process(pid)? else {
            continue;
        };
        if info.process_group_id != process_group_id {
            continue;
        }
        members += 1;
        if members >= MAX_GROUP_MEMBERS {
            return Err(ProcessLeaseError::LimitExceeded);
        }
        live |= !info.zombie;
    }
    match (members, live) {
        (_, true) => Ok(GroupState::Live),
        (0, false) if !kernel_process_group_exists(process_group_id)? => Ok(GroupState::Gone),
        (0, false) => Err(ProcessLeaseError::UnknownProcessGroup),
        (_, false) => Ok(GroupState::ZombiesOnly),
    }
}

#[cfg(target_os = "linux")]
fn require_visible_linux_procfs() -> Result<(), ProcessLeaseError> {
    // A procfs inherited from an ancestor PID namespace describes different
    // PIDs than kill(2); it cannot authorize this process's group signals.
    if fs::read_link("/proc/self")? != std::process::id().to_string() {
        return Err(ProcessLeaseError::UnknownProcessGroup);
    }
    let mounts = fs::read_to_string("/proc/self/mountinfo")?;
    if linux_procfs_mount_visible(&mounts) {
        Ok(())
    } else {
        Err(ProcessLeaseError::UnknownProcessGroup)
    }
}

#[cfg(target_os = "linux")]
fn linux_procfs_mount_visible(mounts: &str) -> bool {
    mounts.lines().any(|line| {
        let Some((mount, filesystem)) = line.split_once(" - ") else {
            return false;
        };
        let mut fields = filesystem.split_whitespace();
        mount.split_whitespace().nth(4) == Some("/proc")
            && fields.next() == Some("proc")
            && fields.nth(1).is_some_and(|options| {
                options.split(',').all(|option| {
                    !option.starts_with("hidepid=")
                        || option == "hidepid=0"
                        || option == "hidepid=off"
                })
            })
    })
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn platform_process_group_state(_process_group_id: i32) -> Result<GroupState, ProcessLeaseError> {
    Err(ProcessLeaseError::UnsupportedPlatform)
}

#[cfg(unix)]
fn kernel_process_group_exists(process_group_id: i32) -> Result<bool, ProcessLeaseError> {
    // SAFETY: signal 0 does not mutate the target group.
    let result = unsafe { libc::kill(-process_group_id, 0) };
    if result == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ESRCH) => Ok(false),
        Some(libc::EPERM) => Ok(true),
        _ => Err(error.into()),
    }
}

#[cfg(target_os = "macos")]
fn macos_process_group_state(process_group_id: i32) -> Result<GroupState, ProcessLeaseError> {
    let mut pids = vec![0 as libc::pid_t; MAX_GROUP_MEMBERS];
    // SAFETY: the buffer is writable for exactly the byte length passed.
    let bytes = unsafe {
        libc::proc_listpgrppids(
            process_group_id,
            pids.as_mut_ptr().cast(),
            (pids.len() * std::mem::size_of::<libc::pid_t>()) as i32,
        )
    };
    if bytes < 0 {
        return Err(io::Error::last_os_error().into());
    }
    // Unlike proc_listpids, proc_listpgrppids returns a PID count.
    if bytes as usize >= pids.len() {
        return Err(ProcessLeaseError::LimitExceeded);
    }
    let count = bytes as usize;
    if count == 0 {
        return Err(ProcessLeaseError::UnknownProcessGroup);
    }
    let mut members = 0_usize;
    let mut live = false;
    for pid in pids.into_iter().take(count).filter(|pid| *pid > 0) {
        if let Some(info) = macos_group_member(pid)? {
            if info.process_group_id == process_group_id {
                members += 1;
                live |= !info.zombie;
            }
        }
    }
    match (members, live) {
        (_, true) => Ok(GroupState::Live),
        (0, false) if !kernel_process_group_exists(process_group_id)? => Ok(GroupState::Gone),
        (0, false) => Err(ProcessLeaseError::UnknownProcessGroup),
        (_, false) => Ok(GroupState::ZombiesOnly),
    }
}

#[cfg(target_os = "macos")]
struct MacosBasicProcess {
    process_group_id: i32,
    start_seconds: u64,
    start_microseconds: u64,
    zombie: bool,
}

#[cfg(target_os = "macos")]
fn macos_basic_process(pid: i32) -> Result<Option<MacosBasicProcess>, ProcessLeaseError> {
    macos_bsd_info(pid, false)
}

#[cfg(target_os = "macos")]
fn macos_group_member(pid: i32) -> Result<Option<MacosBasicProcess>, ProcessLeaseError> {
    // XNU only includes unreaped zombies in PROC_PIDTBSDINFO when arg != 0.
    // This is liveness evidence, not executable/start-identity authorization.
    // Registration and recovery identity checks keep the live-only query.
    macos_bsd_info(pid, true)
}

#[cfg(target_os = "macos")]
fn macos_bsd_info(
    pid: i32,
    include_zombies: bool,
) -> Result<Option<MacosBasicProcess>, ProcessLeaseError> {
    // SAFETY: proc_bsdinfo is plain data and proc_pidinfo receives its exact
    // writable size.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let expected = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let bytes = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            u64::from(include_zombies),
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            expected,
        )
    };
    if bytes == 0 {
        // proc_pidinfo is allowed to return zero without preserving errno.
        // SAFETY: signal 0 only checks existence and permission.
        let exists = unsafe { libc::kill(pid, 0) };
        if exists != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return Ok(None);
        }
        return Err(ProcessLeaseError::UnknownProcessGroup);
    }
    if bytes != expected || info.pbi_pid != pid as u32 {
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    Ok(Some(MacosBasicProcess {
        process_group_id: info.pbi_pgid as i32,
        start_seconds: info.pbi_start_tvsec,
        start_microseconds: info.pbi_start_tvusec,
        zombie: info.pbi_status == libc::SZOMB,
    }))
}

#[cfg(target_os = "macos")]
fn macos_start_identity(info: &MacosBasicProcess) -> StartIdentity {
    StartIdentity {
        source: "macos_proc_bsdinfo_v1".into(),
        primary: info.start_seconds,
        secondary: info.start_microseconds,
    }
}

#[cfg(target_os = "macos")]
fn query_start_identity(pid: i32) -> Result<Option<StartIdentity>, ProcessLeaseError> {
    Ok(macos_basic_process(pid)?.as_ref().map(macos_start_identity))
}

#[cfg(all(test, target_os = "macos"))]
thread_local! {
    static TEST_UNAVAILABLE_IMAGE: std::cell::Cell<Option<i32>> = const { std::cell::Cell::new(None) };
}

#[cfg(target_os = "macos")]
fn query_process(pid: i32) -> Result<Option<ObservedProcess>, ProcessLeaseError> {
    let Some(before) = macos_basic_process(pid)? else {
        return Ok(None);
    };
    #[cfg(test)]
    if TEST_UNAVAILABLE_IMAGE.with(|image| image.get() == Some(pid)) {
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    let mut path_buffer = vec![0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: path_buffer is writable for the reported capacity.
    let path_length = unsafe {
        libc::proc_pidpath(
            pid,
            path_buffer.as_mut_ptr().cast(),
            path_buffer.len() as u32,
        )
    };
    if path_length <= 0 {
        if macos_basic_process(pid)?.is_none() {
            return Ok(None);
        }
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    path_buffer.truncate(path_length as usize);
    let executable_path = PathBuf::from(OsStr::from_bytes(&path_buffer));
    let metadata = match fs::metadata(&executable_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(ProcessLeaseError::IdentityMismatch)
        }
        Err(error) => return Err(error.into()),
    };
    let Some(after) = macos_basic_process(pid)? else {
        return Ok(None);
    };
    if before.process_group_id != after.process_group_id
        || before.start_seconds != after.start_seconds
        || before.start_microseconds != after.start_microseconds
    {
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    Ok(Some(ObservedProcess {
        identity: ProcessIdentity {
            process_group_id: before.process_group_id,
            start: macos_start_identity(&before),
            executable: ExecutableIdentity {
                device: metadata.dev(),
                inode: metadata.ino(),
                path_sha256: hash_path(&executable_path),
            },
        },
        zombie: before.zombie,
    }))
}

#[cfg(target_os = "linux")]
#[derive(Debug, Eq, PartialEq)]
struct LinuxBasicProcess {
    process_group_id: i32,
    start_ticks: u64,
    zombie: bool,
}

#[cfg(target_os = "linux")]
fn linux_basic_process(pid: i32) -> Result<Option<LinuxBasicProcess>, ProcessLeaseError> {
    let file = match fs::File::open(format!("/proc/{pid}/stat")) {
        Ok(file) => file,
        Err(error) if linux_process_disappeared(&error) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    read_linux_process_stat(pid, file)
}

#[cfg(target_os = "linux")]
fn read_linux_process_stat(
    pid: i32,
    mut file: fs::File,
) -> Result<Option<LinuxBasicProcess>, ProcessLeaseError> {
    let mut bytes = Vec::new();
    match (&mut file)
        .take(MAX_LEASE_BYTES + 1)
        .read_to_end(&mut bytes)
    {
        Ok(_) => {}
        // procfs can return ESRCH after a successful open when another owner
        // reaps the process. An unrelated exit must not abort a group scan.
        Err(error) if linux_process_disappeared(&error) => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    if bytes.len() > MAX_LEASE_BYTES as usize {
        return Err(ProcessLeaseError::LimitExceeded);
    }
    parse_linux_process_stat(pid, &bytes).map(Some)
}

#[cfg(target_os = "linux")]
fn linux_process_disappeared(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH))
}

#[cfg(target_os = "linux")]
fn parse_linux_process_stat(
    pid: i32,
    bytes: &[u8],
) -> Result<LinuxBasicProcess, ProcessLeaseError> {
    // comm (field 2) may contain whitespace, newlines, ')' and non-UTF-8 bytes.
    // Only the numeric/status fields after its final ')' are ASCII.
    let end = bytes
        .iter()
        .rposition(|byte| *byte == b')')
        .ok_or(ProcessLeaseError::IdentityMismatch)?;
    let start = bytes
        .iter()
        .position(|byte| *byte == b'(')
        .ok_or(ProcessLeaseError::IdentityMismatch)?;
    let found_pid = std::str::from_utf8(&bytes[..start])
        .ok()
        .and_then(|value| value.trim().parse::<i32>().ok());
    let fields =
        std::str::from_utf8(&bytes[end + 1..]).map_err(|_| ProcessLeaseError::IdentityMismatch)?;
    let fields: Vec<_> = fields.split_ascii_whitespace().collect();
    if found_pid != Some(pid) || end < start || fields.len() < 20 || fields[0].len() != 1 {
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    let process_group_id = fields[2]
        .parse()
        .map_err(|_| ProcessLeaseError::IdentityMismatch)?;
    let start_ticks = fields[19]
        .parse()
        .map_err(|_| ProcessLeaseError::IdentityMismatch)?;
    Ok(LinuxBasicProcess {
        process_group_id,
        start_ticks,
        zombie: matches!(fields[0], "Z" | "X" | "x"),
    })
}

#[cfg(target_os = "linux")]
fn linux_start_identity(start_ticks: u64) -> Result<StartIdentity, ProcessLeaseError> {
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let boot_id =
        Uuid::parse_str(boot_id.trim()).map_err(|_| ProcessLeaseError::IdentityMismatch)?;
    Ok(StartIdentity {
        // Boot identity prevents a PID/start-tick match after reboot.
        source: format!("linux_proc_stat_v1:{boot_id}"),
        primary: start_ticks,
        secondary: 0,
    })
}

#[cfg(target_os = "linux")]
fn query_start_identity(pid: i32) -> Result<Option<StartIdentity>, ProcessLeaseError> {
    require_visible_linux_procfs()?;
    linux_basic_process(pid)?
        .map(|info| linux_start_identity(info.start_ticks))
        .transpose()
}

#[cfg(target_os = "linux")]
fn query_process(pid: i32) -> Result<Option<ObservedProcess>, ProcessLeaseError> {
    require_visible_linux_procfs()?;
    let Some(before) = linux_basic_process(pid)? else {
        return Ok(None);
    };
    // Zombies have no executable image. Their stat entry is liveness evidence
    // only; it must never authorize signaling a group with live descendants.
    if before.zombie {
        return Ok(None);
    }
    let executable = PathBuf::from(format!("/proc/{pid}/exe"));
    let path = match fs::read_link(&executable) {
        Ok(path) => path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return if linux_basic_process(pid)?.is_none() {
                Ok(None)
            } else {
                Err(ProcessLeaseError::IdentityMismatch)
            };
        }
        Err(error) => return Err(error.into()),
    };
    let metadata = fs::metadata(&executable)?;
    let start = linux_start_identity(before.start_ticks)?;
    let Some(after) = linux_basic_process(pid)? else {
        return Ok(None);
    };
    let after_metadata = fs::metadata(&executable)?;
    if before != after
        || !path.is_absolute()
        || path != fs::read_link(&executable)?
        || metadata.dev() != after_metadata.dev()
        || metadata.ino() != after_metadata.ino()
    {
        return Err(ProcessLeaseError::IdentityMismatch);
    }
    Ok(Some(ObservedProcess {
        identity: ProcessIdentity {
            process_group_id: before.process_group_id,
            start,
            executable: ExecutableIdentity {
                device: metadata.dev(),
                inode: metadata.ino(),
                path_sha256: hash_path(&path),
            },
        },
        zombie: false,
    }))
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn query_start_identity(_pid: i32) -> Result<Option<StartIdentity>, ProcessLeaseError> {
    Err(ProcessLeaseError::UnsupportedPlatform)
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn query_process(_pid: i32) -> Result<Option<ObservedProcess>, ProcessLeaseError> {
    Err(ProcessLeaseError::UnsupportedPlatform)
}

#[cfg(unix)]
fn hash_path(path: &Path) -> String {
    hex::encode(Sha256::digest(path.as_os_str().as_bytes()))
}

/// Test fixtures must lease the image that keeps running, not a launcher shim.
#[cfg(all(test, unix))]
pub(crate) fn test_python_executable() -> PathBuf {
    let python = fs::canonicalize(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../openbb/.venv/bin/python"),
    )
    .expect("locked OpenBB Python environment");
    #[cfg(target_os = "macos")]
    if let Some(prefix) = python.parent().and_then(Path::parent) {
        // CPython framework launchers re-exec this native image. Symlink
        // canonicalization alone still leaves the launcher device/inode.
        // https://github.com/python/cpython/blob/3.12/Mac/Tools/pythonw.c
        let framework_python = prefix.join("Resources/Python.app/Contents/MacOS/Python");
        if framework_python.is_file() {
            return fs::canonicalize(framework_python).expect("framework Python executable");
        }
    }
    python
}

#[cfg(test)]
mod tests;
