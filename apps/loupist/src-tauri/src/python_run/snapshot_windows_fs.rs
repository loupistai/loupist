use std::{
    ffi::{c_void, OsStr, OsString},
    fs::{File, OpenOptions},
    io,
    mem::{offset_of, size_of},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr,
};

use windows_sys::Win32::{
    Foundation::{
        LocalFree, RtlNtStatusToDosError, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_MORE_FILES, FILETIME,
        GENERIC_WRITE, HANDLE,
    },
    Security::{
        Authorization::{ConvertSecurityDescriptorToStringSecurityDescriptorW, SDDL_REVISION_1},
        GetKernelObjectSecurity, DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION,
    },
    Storage::FileSystem::{
        FileBasicInfo, FileCaseSensitiveInfo, FileDispositionInfo, FileIdBothDirectoryInfo,
        FileIdBothDirectoryRestartInfo, FileStreamInfo, GetDriveTypeW, GetFileInformationByHandle,
        GetFileInformationByHandleEx, GetFileType, GetVolumeInformationByHandleW,
        SetFileInformationByHandle, SetFileTime, BY_HANDLE_FILE_INFORMATION, DELETE,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_BASIC_INFO, FILE_CASE_SENSITIVE_INFO,
        FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_ID_BOTH_DIR_INFO, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_RENAME_INFO,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STREAM_INFO, FILE_TRAVERSE, FILE_TYPE_DISK,
        FILE_WRITE_ATTRIBUTES, READ_CONTROL,
    },
};

use crate::fs::{
    windows::{
        handle_is_allowed, open_child_no_reparse, open_child_with_policy_case,
        private_directory_security,
    },
    WindowsEntryPolicy,
};

const FILE_OPEN: u32 = 1;
const FILE_CREATE: u32 = 2;
const FILE_DIRECTORY_FILE: u32 = 1;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
pub(super) const DIR_READ: u32 = FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE;
const DIR_SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Identity {
    pub(super) volume: u32,
    pub(super) index: u64,
    pub(super) created: u64,
}

pub(super) struct Info {
    pub(super) identity: Identity,
    pub(super) attrs: u32,
    pub(super) links: u32,
    pub(super) regular: bool,
}

impl Info {
    pub(super) fn directory(&self) -> bool {
        self.attrs & FILE_ATTRIBUTE_DIRECTORY != 0
    }
}

pub(super) fn info(file: &File) -> io::Result<Info> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle and info is a writable Win32 output buffer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let regular = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
        // SAFETY: file owns this handle.
        && unsafe { GetFileType(file.as_raw_handle().cast()) } == FILE_TYPE_DISK;
    Ok(Info {
        identity: Identity {
            volume: info.dwVolumeSerialNumber,
            index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            created: (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
                | u64::from(info.ftCreationTime.dwLowDateTime),
        },
        attrs: info.dwFileAttributes,
        links: info.nNumberOfLinks,
        regular,
    })
}

/// Hold the drive root and every ancestor during the operation. Name lookups
/// below the volume root are relative to the exact preceding directory.
pub(super) fn open_absolute(path: &Path) -> io::Result<Vec<File>> {
    open_absolute_with_policy(path, WindowsEntryPolicy::StrictNoReparse)
}

/// Open an authorized workspace, scratch, or attachment path: traverse
/// intermediate Cloud Files KFM folders while requiring local availability on the leaf.
pub(super) fn open_workspace_absolute(path: &Path) -> io::Result<Vec<File>> {
    open_absolute_with_policy(path, WindowsEntryPolicy::WorkspaceLocalAccess)
}

fn open_absolute_with_policy(
    path: &Path,
    leaf_policy: WindowsEntryPolicy,
) -> io::Result<Vec<File>> {
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(invalid_path());
    };
    if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        || components.next() != Some(Component::RootDir)
    {
        return Err(invalid_path());
    }
    let volume = PathBuf::from(prefix.as_os_str()).join(r"\");
    let wide: Vec<_> = volume.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: the supplied root path is NUL-terminated and live.
    if unsafe { GetDriveTypeW(wide.as_ptr()) } != 3 {
        // DRIVE_FIXED
        return Err(invalid_path());
    }
    let root = OpenOptions::new()
        .access_mode(DIR_READ)
        .share_mode(DIR_SHARE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(volume)?;
    let mut filesystem = [0u16; 16];
    // SAFETY: root is live and filesystem is a writable UTF-16 output buffer.
    if unsafe {
        GetVolumeInformationByHandleW(
            root.as_raw_handle().cast(),
            ptr::null_mut(),
            0,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            filesystem.as_mut_ptr(),
            filesystem.len() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if filesystem[..5] != [b'N' as u16, b'T' as u16, b'F' as u16, b'S' as u16, 0] {
        return Err(invalid_path());
    }
    let ancestor_policy = match leaf_policy {
        WindowsEntryPolicy::StrictNoReparse => WindowsEntryPolicy::StrictNoReparse,
        WindowsEntryPolicy::WorkspaceTraverseDirectory
        | WindowsEntryPolicy::WorkspaceLocalAccess => {
            WindowsEntryPolicy::WorkspaceTraverseDirectory
        }
    };
    let rest: Vec<_> = components.collect();
    if rest.is_empty() && !handle_is_allowed(&root, leaf_policy)? {
        return Err(invalid_path());
    }
    let last_idx = rest.len().saturating_sub(1);
    let mut handles = vec![root];
    for (idx, component) in rest.into_iter().enumerate() {
        let Component::Normal(name) = component else {
            return Err(invalid_path());
        };
        let policy = if idx == last_idx {
            leaf_policy
        } else {
            ancestor_policy
        };
        // SAFETY: no security descriptor is supplied.
        let child = unsafe {
            open_child_with_policy_case(
                handles.last().expect("volume handle"),
                name,
                DIR_READ,
                DIR_SHARE,
                FILE_OPEN,
                FILE_DIRECTORY_FILE,
                None,
                policy,
                false,
            )?
        };
        handles.push(child);
    }
    Ok(handles)
}

fn invalid_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "expected a local NTFS path")
}

/// Accept one literal Win32 component that is also safe as a WASI guest name.
pub(super) fn safe_name(name: &str) -> bool {
    if name.is_empty()
        || name.starts_with('.')
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch <= '\u{1f}' || "<>:\"/\\|?*".contains(ch))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    !matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        upper.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

pub(super) fn directory_is_case_sensitive(directory: &File) -> io::Result<bool> {
    const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 0x0000_0001;
    let mut info = FILE_CASE_SENSITIVE_INFO::default();
    // SAFETY: `directory` owns a valid Windows handle and `info` is writable storage.
    if unsafe {
        GetFileInformationByHandleEx(
            directory.as_raw_handle().cast(),
            FileCaseSensitiveInfo,
            (&mut info as *mut FILE_CASE_SENSITIVE_INFO).cast(),
            size_of::<FILE_CASE_SENSITIVE_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok((info.Flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR) != 0)
}

pub(super) fn set_directory_case_sensitive(
    directory: &File,
    case_sensitive: bool,
) -> io::Result<bool> {
    const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 0x0000_0001;
    const ERROR_NOT_SUPPORTED: i32 = 50;
    const ERROR_INVALID_FUNCTION: i32 = 1;
    const ERROR_INVALID_PARAMETER: i32 = 87;
    const ERROR_DIR_NOT_EMPTY: i32 = 145;

    let is_unsupported = |err: &io::Error| {
        err.kind() == io::ErrorKind::PermissionDenied
            || matches!(
                err.raw_os_error(),
                Some(
                    ERROR_NOT_SUPPORTED
                        | ERROR_INVALID_FUNCTION
                        | ERROR_INVALID_PARAMETER
                        | ERROR_DIR_NOT_EMPTY
                )
            )
    };
    crate::python_run::apply_directory_case_sensitivity_with(
        case_sensitive,
        |enable| {
            let mut info = FILE_CASE_SENSITIVE_INFO {
                Flags: if enable {
                    FILE_CS_FLAG_CASE_SENSITIVE_DIR
                } else {
                    0
                },
            };
            // SAFETY: `directory` owns a valid Windows handle and `info` matches `FILE_CASE_SENSITIVE_INFO`.
            if unsafe {
                SetFileInformationByHandle(
                    directory.as_raw_handle().cast(),
                    FileCaseSensitiveInfo,
                    (&mut info as *mut FILE_CASE_SENSITIVE_INFO).cast(),
                    size_of::<FILE_CASE_SENSITIVE_INFO>() as u32,
                )
            } == 0
            {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        },
        || directory_is_case_sensitive(directory),
        is_unsupported,
    )
}

pub(super) fn directory(parent: &File, name: &OsStr) -> io::Result<File> {
    directory_with_case(parent, name, false)
}

pub(super) fn directory_with_case(
    parent: &File,
    name: &OsStr,
    case_sensitive: bool,
) -> io::Result<File> {
    // SAFETY: no security descriptor is supplied.
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            DIR_READ,
            DIR_SHARE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::StrictNoReparse,
            case_sensitive,
        )
    }
}

pub(super) fn open_directory_for_case_update(
    parent: &File,
    name: &OsStr,
    case_sensitive: bool,
) -> io::Result<File> {
    // SAFETY: no security descriptor is supplied.
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            DIR_READ | FILE_WRITE_ATTRIBUTES,
            DIR_SHARE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::StrictNoReparse,
            case_sensitive,
        )
    }
}

pub(super) fn make_directory_with_case(
    parent: &File,
    name: &OsStr,
    requested_case_sensitive: bool,
    parent_case_sensitive: bool,
) -> io::Result<(File, bool)> {
    // SAFETY: no security descriptor is supplied.
    let dir = unsafe {
        open_child_with_policy_case(
            parent,
            name,
            DIR_READ | FILE_WRITE_ATTRIBUTES,
            DIR_SHARE,
            FILE_CREATE,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::StrictNoReparse,
            parent_case_sensitive,
        )?
    };
    let case_sensitive = set_directory_case_sensitive(&dir, requested_case_sensitive)?;
    Ok((dir, case_sensitive))
}

pub(super) fn open_entry(parent: &File, name: &OsStr, access: u32, share: u32) -> io::Result<File> {
    open_entry_with_case(parent, name, access, share, false)
}

pub(super) fn open_entry_with_case(
    parent: &File,
    name: &OsStr,
    access: u32,
    share: u32,
    case_sensitive: bool,
) -> io::Result<File> {
    // SAFETY: no security descriptor is supplied. Allow either object type so
    // callers can distinguish a type collision from a missing file.
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            access,
            share,
            FILE_OPEN,
            0,
            None,
            WindowsEntryPolicy::StrictNoReparse,
            case_sensitive,
        )
    }
}

pub(super) fn open_host_entry(
    parent: &File,
    name: &OsStr,
    access: u32,
    share: u32,
) -> io::Result<File> {
    open_host_entry_with_case(parent, name, access, share, false)
}

pub(super) fn open_host_entry_with_case(
    parent: &File,
    name: &OsStr,
    access: u32,
    share: u32,
    case_sensitive: bool,
) -> io::Result<File> {
    // SAFETY: no security descriptor is supplied. Require local availability
    // while admitting hydrated OneDrive items and rejecting surrogate/offline items.
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            access,
            share,
            FILE_OPEN,
            0,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
            case_sensitive,
        )
    }
}

pub(super) fn open_host_directory(parent: &File, name: &OsStr) -> io::Result<File> {
    open_host_directory_with_case(parent, name, false)
}

pub(super) fn open_host_directory_with_case(
    parent: &File,
    name: &OsStr,
    case_sensitive: bool,
) -> io::Result<File> {
    // SAFETY: no security descriptor is supplied.
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            DIR_READ,
            DIR_SHARE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
            case_sensitive,
        )
    }
}

pub(super) fn handle_allows_local(file: &File) -> io::Result<bool> {
    handle_is_allowed(file, WindowsEntryPolicy::WorkspaceLocalAccess)
}

pub(super) fn create_file(
    parent: &File,
    name: &OsStr,
    security: Option<&Security>,
) -> io::Result<File> {
    create_file_with_case(parent, name, security, false)
}

pub(super) fn create_file_with_case(
    parent: &File,
    name: &OsStr,
    security: Option<&Security>,
    case_sensitive: bool,
) -> io::Result<File> {
    // SAFETY: Security owns a valid aligned, self-relative descriptor.
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL | DELETE,
            FILE_SHARE_READ,
            FILE_CREATE,
            FILE_NON_DIRECTORY_FILE,
            security.map(|security| security.0.as_slice()),
            WindowsEntryPolicy::StrictNoReparse,
            case_sensitive,
        )
    }
}

const SECURITY_FIELDS: u32 =
    OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;

pub(super) struct Security(Vec<usize>);

impl Security {
    /// Replacement files receive the original owner, group and DACL at creation.
    pub(super) fn of_file(file: &File) -> io::Result<Self> {
        let mut needed = 0;
        // SAFETY: the first query requests the size with a NULL buffer.
        unsafe {
            GetKernelObjectSecurity(
                file.as_raw_handle().cast(),
                SECURITY_FIELDS,
                ptr::null_mut(),
                0,
                &mut needed,
            )
        };
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || needed == 0 {
            return Err(error);
        }
        let mut storage = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
        // SAFETY: the storage is aligned and large enough for the returned descriptor.
        if unsafe {
            GetKernelObjectSecurity(
                file.as_raw_handle().cast(),
                SECURITY_FIELDS,
                storage.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(storage))
    }

    pub(super) fn sddl(&self) -> io::Result<Vec<u16>> {
        let mut text = ptr::null_mut();
        let mut length = 0;
        // SAFETY: Windows supplied this aligned, self-relative descriptor and
        // the conversion has writable output slots for its allocation.
        if unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                self.0.as_ptr().cast_mut().cast(),
                SDDL_REVISION_1,
                SECURITY_FIELDS,
                &mut text,
                &mut length,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: conversion allocated length UTF-16 characters; copy and free them.
        let result = unsafe { std::slice::from_raw_parts(text, length as usize).to_vec() };
        unsafe { LocalFree(text.cast()) };
        Ok(result)
    }
}

pub(super) const HOST_READ: u32 = FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY;
pub(super) const FILE_MUTATE: u32 = HOST_READ | READ_CONTROL | DELETE;

#[derive(Debug)]
pub(in crate::python_run) struct Staging {
    path: PathBuf,
    root: Option<File>,
    parents: Vec<File>,
}

impl Staging {
    pub(super) fn new() -> io::Result<Self> {
        Self::new_in(&std::env::temp_dir())
    }

    pub(in crate::python_run) fn new_in(base: &Path) -> io::Result<Self> {
        let parents = open_absolute(base)?;
        let parent = parents.last().expect("temporary parent");
        let name = format!(".loupist-python-{}", uuid::Uuid::new_v4().simple());
        let security = private_directory_security()?;
        // SAFETY: security owns a valid self-relative descriptor. FILE_CREATE
        // installs the ACL atomically. Do not request DELETE here: Windows
        // reopens the directory for the worker's current directory.
        let root = unsafe {
            open_child_no_reparse(
                parent,
                OsStr::new(&name),
                DIR_READ,
                DIR_SHARE,
                FILE_CREATE,
                FILE_DIRECTORY_FILE,
                Some(&security),
            )?
        };
        Ok(Self {
            path: base.join(name),
            root: Some(root),
            parents,
        })
    }

    pub(in crate::python_run) fn path(&self) -> &Path {
        &self.path
    }

    pub(in crate::python_run) fn root(&self) -> &File {
        self.root.as_ref().expect("snapshot root")
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        // The retained root cannot be moved or rebound while cleaning the
        // WASI roots and any child working directory (such as private_cwd).
        if let Ok(entries) = std::fs::read_dir(&self.path) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let _ = std::fs::remove_dir_all(path);
                } else {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        if let (Some(parent), Some(name), Some(root)) =
            (self.parents.last(), self.path.file_name(), self.root.take())
        {
            let _ = remove_owned_directory(parent, name, root);
        }
    }
}

/// Remove a temporary directory only after its original object is reopened
/// by identity with DELETE access. The parent remains held throughout.
pub(super) fn remove_owned_directory(
    parent: &File,
    name: &OsStr,
    directory: File,
) -> io::Result<()> {
    let expected = info(&directory)?.identity;
    drop(directory);
    // SAFETY: no security descriptor is provided.
    let reopened = unsafe {
        open_child_no_reparse(
            parent,
            name,
            DIR_READ | DELETE,
            DIR_SHARE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
        )
    }?;
    if info(&reopened)?.identity != expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "directory was replaced",
        ));
    }
    delete(&reopened)
}

/// A replaced NTFS object would lose its alternate data streams. Refuse the
/// edit if the handle exposes anything beyond the default data stream.
pub(super) fn only_primary_stream(file: &File) -> bool {
    const PRIMARY: [u16; 7] = [58, 58, 36, 68, 65, 84, 65]; // ::$DATA
    let mut storage = [0u64; 64];
    let base = storage.as_mut_ptr().cast::<u8>();
    // SAFETY: file is live and the output buffer is aligned and writable.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle().cast(),
            FileStreamInfo,
            base.cast(),
            size_of::<[u64; 64]>() as u32,
        )
    } == 0
    {
        return false;
    }
    // SAFETY: the initialized buffer holds the stream info prefix and enough
    // storage for the expected UTF-16 bytes at its flexible-array offset.
    unsafe {
        let info = &*base.cast::<FILE_STREAM_INFO>();
        info.NextEntryOffset == 0
            && info.StreamNameLength as usize == size_of::<[u16; 7]>()
            && std::slice::from_raw_parts(
                base.add(offset_of!(FILE_STREAM_INFO, StreamName))
                    .cast::<u16>(),
                PRIMARY.len(),
            ) == PRIMARY
    }
}

pub(super) fn set_creation_time(file: &File, original: &File) -> io::Result<()> {
    let created = info(original)?.identity.created;
    let time = FILETIME {
        dwLowDateTime: created as u32,
        dwHighDateTime: (created >> 32) as u32,
    };
    // SAFETY: file is live and time contains one initialized Windows FILETIME.
    if unsafe { SetFileTime(file.as_raw_handle().cast(), &time, ptr::null(), ptr::null()) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(super) fn set_preserved_attributes(file: &File, preserved_attrs: u32) -> io::Result<()> {
    let basic = FILE_BASIC_INFO {
        FileAttributes: if preserved_attrs == 0 {
            FILE_ATTRIBUTE_NORMAL
        } else {
            preserved_attrs
        },
        ..FILE_BASIC_INFO::default()
    };
    // SAFETY: `file` is live and `basic` is a writable FILE_BASIC_INFO struct;
    // zeroed timestamps instruct Windows to leave existing timestamps unchanged.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileBasicInfo,
            (&basic as *const FILE_BASIC_INFO).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(super) struct Entry {
    pub(super) name: OsString,
    pub(super) attrs: u32,
    pub(super) index: u64,
    pub(super) length: u64,
    pub(super) modified: i64,
}

impl Entry {
    pub(super) fn directory(&self) -> bool {
        self.attrs & FILE_ATTRIBUTE_DIRECTORY != 0
    }
}

/// Enumerate the opened directory. Report false when the caller stops early.
pub(super) fn read_dir(directory: &File, mut visit: impl FnMut(Entry) -> bool) -> io::Result<bool> {
    const NAME_OFFSET: usize = offset_of!(FILE_ID_BOTH_DIR_INFO, FileName);
    // Win32 requires an aligned buffer; the zero tail also makes defensive
    // bounds checks valid even if the filesystem returns a short final record.
    let mut storage = vec![0u64; 8192];
    let bytes = storage.len() * size_of::<u64>();
    let base = storage.as_mut_ptr().cast::<u8>();
    let mut class = FileIdBothDirectoryRestartInfo;
    loop {
        storage.fill(0);
        // SAFETY: base points at the aligned writable output buffer.
        if unsafe {
            GetFileInformationByHandleEx(
                directory.as_raw_handle().cast(),
                class,
                base.cast(),
                bytes as u32,
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                Ok(true)
            } else {
                Err(error)
            };
        }
        class = FileIdBothDirectoryInfo;
        let mut offset = 0;
        loop {
            if bytes - offset < size_of::<FILE_ID_BOTH_DIR_INFO>() {
                return Err(invalid_directory_data());
            }
            // SAFETY: the complete initialized record prefix lies in storage.
            let record = unsafe {
                base.add(offset)
                    .cast::<FILE_ID_BOTH_DIR_INFO>()
                    .read_unaligned()
            };
            let next = record.NextEntryOffset as usize;
            let room = if next == 0 { bytes - offset } else { next };
            let len = record.FileNameLength as usize;
            if room > bytes - offset || len == 0 || len % 2 != 0 || NAME_OFFSET + len > room {
                return Err(invalid_directory_data());
            }
            // SAFETY: the byte bounds above cover all name units. Windows emits
            // aligned directory records, but use an alignment-independent copy.
            let name: Vec<_> = (0..len / 2)
                .map(|at| unsafe {
                    base.add(offset + NAME_OFFSET + at * 2)
                        .cast::<u16>()
                        .read_unaligned()
                })
                .collect();
            if !visit(Entry {
                name: OsString::from_wide(&name),
                attrs: record.FileAttributes,
                index: record.FileId as u64,
                length: u64::try_from(record.EndOfFile).unwrap_or(u64::MAX),
                modified: record.LastWriteTime,
            }) {
                return Ok(false);
            }
            if next == 0 {
                break;
            }
            offset += next;
        }
    }
}

fn invalid_directory_data() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid directory information")
}

#[repr(C)]
struct IoStatusBlock {
    status_or_pointer: usize,
    information: usize,
}

#[link(name = "ntdll")]
extern "system" {
    fn NtSetInformationFile(
        file: HANDLE,
        status: *mut IoStatusBlock,
        information: *const c_void,
        length: u32,
        class: i32,
    ) -> i32;
}

/// Rename the exact opened file without clobbering. A supplied directory is
/// a retained target handle for a cross-directory move. Otherwise the kernel
/// renames within the file's current parent, without a pathname lookup for it.
pub(super) fn rename(file: &File, parent: Option<&File>, name: &OsStr) -> io::Result<()> {
    const FILE_RENAME_INFORMATION: i32 = 10;
    if !name.to_str().is_some_and(safe_name) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid rename destination",
        ));
    }
    let name: Vec<_> = name.encode_wide().collect();
    let name_bytes = u32::try_from(std::mem::size_of_val(name.as_slice()))
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let offset = offset_of!(FILE_RENAME_INFO, FileName);
    let bytes = (size_of::<FILE_RENAME_INFO>() as u32)
        .checked_add(name_bytes)
        .ok_or(io::ErrorKind::InvalidInput)?;
    let mut storage = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
    let rename = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    let mut status = std::mem::MaybeUninit::uninit();
    // SAFETY: FILE_RENAME_INFO has the same layout as native
    // FILE_RENAME_INFORMATION. The buffer is aligned and zeroed (no
    // replacement), covers the header and UTF-16 name, and all handles
    // remain live for this synchronous native call.
    let result = unsafe {
        (*rename).RootDirectory = parent.map_or(ptr::null_mut(), AsRawHandle::as_raw_handle);
        (*rename).FileNameLength = name_bytes;
        ptr::copy_nonoverlapping(
            name.as_ptr(),
            storage.as_mut_ptr().cast::<u8>().add(offset).cast::<u16>(),
            name.len(),
        );
        NtSetInformationFile(
            file.as_raw_handle(),
            status.as_mut_ptr(),
            rename.cast(),
            bytes,
            FILE_RENAME_INFORMATION,
        )
    };
    if result < 0 {
        // SAFETY: the conversion accepts any NTSTATUS.
        let code = unsafe { RtlNtStatusToDosError(result) };
        Err(io::Error::from_raw_os_error(code as i32))
    } else {
        Ok(())
    }
}

pub(super) fn delete(file: &File) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: file is live and points at the exact entry to unlink on close.
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
