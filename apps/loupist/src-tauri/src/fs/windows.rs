#![cfg(windows)]

use std::{
    ffi::c_void,
    fs::{File, Metadata, OpenOptions},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
};
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    Storage::FileSystem::{
        FileAttributeTagInfo, FileDispositionInfo, FindClose, FindFirstFileW,
        GetFileInformationByHandleEx, GetFileType, SetFileInformationByHandle,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_TAG_INFO, FILE_DISPOSITION_INFO,
        FILE_LIST_DIRECTORY, FILE_TRAVERSE, FILE_TYPE_DISK, WIN32_FIND_DATAW,
    },
};

use crate::{domain::RootFilesystemIdentity, fs::WindowsEntryPolicy};

mod private;
mod relative;
pub(crate) use private::{private_directory_security, security_descriptor};
#[cfg(any(test, not(debug_assertions), feature = "windows-distribution"))]
pub(crate) use relative::DirectoryWalkError;
pub(crate) use relative::{
    create_child_directory, for_each_directory_entry, open_child_directory,
    open_child_directory_for_list, open_child_directory_no_reparse, open_child_for_probe,
    open_child_for_reveal, open_child_for_search_metadata, open_child_no_reparse,
    open_child_regular, open_child_regular_for_access, open_child_regular_for_write,
    open_child_with_policy_case, rename_child_replace,
};

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
const FILE_SHARE_READ: u32 = 0x0000_0001;
const FILE_SHARE_WRITE: u32 = 0x0000_0002;
const FILE_SHARE_DELETE: u32 = 0x0000_0004;
const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

#[repr(C)]
#[derive(Clone, Copy)]
struct FileTime {
    low_date_time: u32,
    high_date_time: u32,
}

#[repr(C)]
struct ByHandleFileInformation {
    file_attributes: u32,
    creation_time: FileTime,
    last_access_time: FileTime,
    last_write_time: FileTime,
    volume_serial_number: u32,
    file_size_high: u32,
    file_size_low: u32,
    number_of_links: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[repr(C)]
#[cfg(not(debug_assertions))]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
#[cfg(not(debug_assertions))]
struct WinTrustFileInfo {
    struct_size: u32,
    file_path: *const u16,
    file_handle: *mut c_void,
    known_subject: *const Guid,
}

#[repr(C)]
#[cfg(not(debug_assertions))]
struct WinTrustData {
    struct_size: u32,
    policy_callback_data: *mut c_void,
    sip_client_data: *mut c_void,
    ui_choice: u32,
    revocation_checks: u32,
    union_choice: u32,
    file_info: *mut WinTrustFileInfo,
    state_action: u32,
    state_data: *mut c_void,
    url_reference: *const u16,
    provider_flags: u32,
    ui_context: u32,
    signature_settings: *mut c_void,
}

#[repr(C)]
#[cfg(not(debug_assertions))]
struct CertContext {
    encoding_type: u32,
    encoded: *const u8,
    encoded_len: u32,
    cert_info: *mut c_void,
    cert_store: *mut c_void,
}

#[repr(C)]
#[cfg(not(debug_assertions))]
struct CryptProviderCert {
    struct_size: u32,
    cert: *mut CertContext,
}

#[repr(C)]
#[cfg(not(debug_assertions))]
struct CryptProviderSigner {
    struct_size: u32,
    verify_as_of: FileTime,
    cert_chain_count: u32,
    cert_chain: *mut CryptProviderCert,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandle(
        file: *mut c_void,
        information: *mut ByHandleFileInformation,
    ) -> i32;
    fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    fn LoadLibraryExW(lib_file_name: *const u16, file: *mut c_void, flags: u32) -> *mut c_void;
    #[cfg(not(debug_assertions))]
    fn GetModuleHandleW(module_name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, procedure_name: *const u8) -> *mut c_void;
}

#[link(name = "wintrust")]
#[cfg(not(debug_assertions))]
extern "system" {
    fn WinVerifyTrust(window: *mut c_void, action: *const Guid, data: *mut c_void) -> i32;
}

struct CldApi {
    state_from_attr_tag: Option<unsafe extern "system" fn(u32, u32) -> u32>,
    placeholder_info:
        Option<unsafe extern "system" fn(*mut c_void, i32, *mut c_void, u32, *mut u32) -> i32>,
}

fn cld_api() -> &'static CldApi {
    static CLD_API: std::sync::OnceLock<CldApi> = std::sync::OnceLock::new();
    CLD_API.get_or_init(|| {
        const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x0000_0800;
        let name: Vec<u16> = "cldapi.dll\0".encode_utf16().collect();
        // SAFETY: LOAD_LIBRARY_SEARCH_SYSTEM32 restricts module loading to System32.
        let module = unsafe {
            LoadLibraryExW(
                name.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        if module.is_null() {
            return CldApi {
                state_from_attr_tag: None,
                placeholder_info: None,
            };
        }
        // SAFETY: `module` is a loaded OS DLL; procedure names are NUL-terminated ASCII exports
        // matching Windows SDK `cfapi.h` signatures.
        unsafe {
            let p1 = GetProcAddress(
                module,
                c"CfGetPlaceholderStateFromAttributeTag".as_ptr().cast(),
            );
            let p2 = GetProcAddress(module, c"CfGetPlaceholderInfo".as_ptr().cast());
            CldApi {
                state_from_attr_tag: (!p1.is_null()).then(|| std::mem::transmute(p1)),
                placeholder_info: (!p2.is_null()).then(|| std::mem::transmute(p2)),
            }
        }
    })
}

fn cloud_state_for_handle(
    file: &File,
    attrs: u32,
    tag_info: &FILE_ATTRIBUTE_TAG_INFO,
    file_size: u64,
    policy: WindowsEntryPolicy,
) -> Option<u32> {
    const CF_PLACEHOLDER_STATE_INVALID: u32 = 0xFFFF_FFFF;
    if !crate::fs::is_cloud_reparse_tag(tag_info.ReparseTag) {
        return None;
    }
    let api = cld_api();
    let Some(state_fn) = api.state_from_attr_tag else {
        return matches!(policy, WindowsEntryPolicy::WorkspaceLocalAccess)
            .then_some(CF_PLACEHOLDER_STATE_INVALID);
    };
    // SAFETY: pure value lookup in cldapi.dll.
    let mut combined = unsafe { state_fn(attrs, tag_info.ReparseTag) };
    if combined == CF_PLACEHOLDER_STATE_INVALID {
        return Some(CF_PLACEHOLDER_STATE_INVALID);
    }
    if policy == WindowsEntryPolicy::WorkspaceLocalAccess && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0
    {
        const CF_PLACEHOLDER_INFO_STANDARD: i32 = 1;
        const CF_PLACEHOLDER_STATE_PARTIAL: u32 = 16;
        const CF_PLACEHOLDER_STATE_PARTIALLY_ON_DISK: u32 = 32;
        let Some(info_fn) = api.placeholder_info else {
            return Some(CF_PLACEHOLDER_STATE_INVALID);
        };
        let mut buffer = [0u64; 525]; // 4200 bytes covers CF_PLACEHOLDER_STANDARD_INFO + 4096-byte identity.
        let mut returned = 0u32;
        // SAFETY: `file` is a valid handle and `buffer` is aligned and writable for 4200 bytes.
        let hr = unsafe {
            info_fn(
                file.as_raw_handle().cast(),
                CF_PLACEHOLDER_INFO_STANDARD,
                buffer.as_mut_ptr().cast(),
                std::mem::size_of_val(&buffer) as u32,
                &mut returned,
            )
        };
        if hr < 0 {
            // A handle with a cloud reparse tag whose CfGetPlaceholderInfo fails
            // (including ERROR_NOT_A_CLOUD_FILE) cannot be proven fully local.
            return Some(CF_PLACEHOLDER_STATE_INVALID);
        } else if returned < std::mem::size_of::<i64>() as u32 {
            return Some(CF_PLACEHOLDER_STATE_INVALID);
        } else {
            let on_disk_data_size = buffer[0] as i64;
            if on_disk_data_size < 0 || (on_disk_data_size as u64) < file_size {
                combined |= CF_PLACEHOLDER_STATE_PARTIAL | CF_PLACEHOLDER_STATE_PARTIALLY_ON_DISK;
            }
        }
    }
    Some(combined)
}

pub(crate) fn metadata_is_reparse(metadata: &Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub(crate) fn handle_is_allowed(file: &File, policy: WindowsEntryPolicy) -> io::Result<bool> {
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: `file` owns a valid Windows handle and `info` is a writable
    // Win32 FILE_ATTRIBUTE_TAG_INFO buffer of its exact size.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle().cast(),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let by_handle = by_handle_file_information(file)?;
    let full_attrs = info.FileAttributes | by_handle.file_attributes;
    let is_reparse = (full_attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    let reparse_tag = is_reparse.then_some(info.ReparseTag);
    let file_size = ((by_handle.file_size_high as u64) << 32) | (by_handle.file_size_low as u64);
    let cloud_state = if is_reparse && !matches!(policy, WindowsEntryPolicy::StrictNoReparse) {
        cloud_state_for_handle(file, full_attrs, &info, file_size, policy)
    } else {
        None
    };
    Ok(crate::fs::is_allowed_windows_entry(
        policy,
        full_attrs,
        reparse_tag,
        cloud_state,
    ))
}

pub(crate) fn handle_has_disallowed_reparse(file: &File) -> io::Result<bool> {
    Ok(!handle_is_allowed(
        file,
        WindowsEntryPolicy::StrictNoReparse,
    )?)
}

pub(crate) fn path_enumeration_allows_local(path: &Path) -> io::Result<bool> {
    use std::os::windows::ffi::OsStrExt;
    const CF_PLACEHOLDER_STATE_INVALID: u32 = 0xFFFF_FFFF;
    let simplified = dunce::simplified(path);
    if simplified.parent().is_none() {
        return Ok(true);
    }
    let mut wide: Vec<u16> = simplified.as_os_str().encode_wide().collect();
    while wide
        .last()
        .is_some_and(|ch| *ch == b'\\' as u16 || *ch == b'/' as u16)
    {
        wide.pop();
    }
    wide.push(0);
    let mut find_data: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
    // SAFETY: `wide` is NUL-terminated and `find_data` is writable storage.
    let handle = unsafe { FindFirstFileW(wide.as_ptr(), &mut find_data) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `handle` came from `FindFirstFileW` and is closed once here.
    unsafe { FindClose(handle) };
    let attrs = find_data.dwFileAttributes;
    let reparse_tag =
        ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0).then_some(find_data.dwReserved0);
    let cloud_state = reparse_tag
        .filter(|tag| crate::fs::is_cloud_reparse_tag(*tag))
        .map(|tag| match cld_api().state_from_attr_tag {
            Some(f) => unsafe { f(attrs, tag) },
            None => CF_PLACEHOLDER_STATE_INVALID,
        });
    Ok(crate::fs::is_allowed_windows_entry(
        WindowsEntryPolicy::WorkspaceLocalAccess,
        attrs,
        reparse_tag,
        cloud_state,
    ))
}

pub(crate) fn path_has_disallowed_reparse(path: &Path, metadata: &Metadata) -> bool {
    path_has_disallowed_entry(path, metadata, WindowsEntryPolicy::StrictNoReparse)
}

pub(crate) fn path_has_disallowed_entry(
    path: &Path,
    metadata: &Metadata,
    policy: WindowsEntryPolicy,
) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    let attrs = metadata.file_attributes();
    if attrs & (0x0000_1000 | 0x0004_0000 | 0x0040_0000) != 0 && !metadata_is_reparse(metadata) {
        return true;
    }
    if !metadata_is_reparse(metadata) && policy == WindowsEntryPolicy::StrictNoReparse {
        return false;
    }
    let mut flags = FILE_FLAG_OPEN_REPARSE_POINT;
    if metadata.is_dir() {
        flags |= FILE_FLAG_BACKUP_SEMANTICS;
    }
    let Ok(file) = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(flags)
        .open(path)
    else {
        return true;
    };
    !handle_is_allowed(&file, policy).unwrap_or(false)
}

pub(crate) fn ensure_no_reparse_points(path: &Path) -> io::Result<()> {
    ensure_path_policy(path, WindowsEntryPolicy::StrictNoReparse)
}

pub(crate) fn ensure_path_policy(path: &Path, leaf_policy: WindowsEntryPolicy) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path must be absolute",
        ));
    }
    let ancestor_policy = match leaf_policy {
        WindowsEntryPolicy::StrictNoReparse => WindowsEntryPolicy::StrictNoReparse,
        WindowsEntryPolicy::WorkspaceTraverseDirectory
        | WindowsEntryPolicy::WorkspaceLocalAccess => {
            WindowsEntryPolicy::WorkspaceTraverseDirectory
        }
    };
    let components: Vec<Component<'_>> = path.components().collect();
    let last_idx = components.len().saturating_sub(1);
    let mut current = PathBuf::new();
    for (idx, component) in components.into_iter().enumerate() {
        match component {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                current.push(component.as_os_str());
            }
            Component::CurDir | Component::ParentDir => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "path contains a non-ordinary component",
                ));
            }
        }
        // A Windows prefix alone is not an openable filesystem entry.
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        let policy = if idx == last_idx {
            leaf_policy
        } else {
            ancestor_policy
        };
        let metadata = std::fs::symlink_metadata(&current)?;
        if path_has_disallowed_entry(&current, &metadata, policy) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "path contains a disallowed reparse point or placeholder",
            ));
        }
        if policy == WindowsEntryPolicy::WorkspaceLocalAccess
            && metadata.is_dir()
            && !path_enumeration_allows_local(&current).unwrap_or(false)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "directory requires cloud recall for local enumeration",
            ));
        }
    }
    Ok(())
}

pub(crate) fn open_directory_no_reparse(path: &Path) -> io::Result<File> {
    // Attribute-only opens do not participate in NT share-access checks.
    open_directory(
        path,
        FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        WindowsEntryPolicy::StrictNoReparse,
    )
}

#[cfg(any(test, not(debug_assertions), feature = "windows-distribution"))]
pub(crate) fn open_directory_no_reparse_with_access(path: &Path, access: u32) -> io::Result<File> {
    open_directory(path, access, WindowsEntryPolicy::StrictNoReparse)
}

pub(crate) fn open_private_directory_root(path: &Path) -> io::Result<File> {
    open_directory(
        path,
        FILE_READ_ATTRIBUTES | FILE_TRAVERSE | FILE_LIST_DIRECTORY,
        WindowsEntryPolicy::StrictNoReparse,
    )
}

pub(crate) fn mark_delete_on_close(file: &File) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: `file` owns a live Windows handle opened with DELETE access.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(crate) fn open_workspace_directory_for_list(path: &Path) -> io::Result<File> {
    open_workspace_path_by_components(path, WindowsEntryPolicy::WorkspaceLocalAccess)
}

fn open_directory(path: &Path, access: u32, policy: WindowsEntryPolicy) -> io::Result<File> {
    ensure_path_policy(path, policy)?;
    let mut options = OpenOptions::new();
    options
        .access_mode(access)
        // Deliberately omit FILE_SHARE_DELETE. A retained Loupist root handle then
        // prevents rename/delete/rebind for its lifetime on Windows.
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_dir() || !handle_is_allowed(&file, policy)? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "path is not an allowed directory",
        ));
    }
    if policy == WindowsEntryPolicy::WorkspaceLocalAccess
        && !path_enumeration_allows_local(path).unwrap_or(false)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "directory requires cloud recall for local enumeration",
        ));
    }
    Ok(file)
}

/// Opens an absolute workspace path from its volume or share, one directory
/// at a time. No component below the volume or share is resolved by pathname.
fn open_workspace_path_by_components(
    path: &Path,
    leaf_policy: WindowsEntryPolicy,
) -> io::Result<File> {
    let invalid_path = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "workspace root must be an absolute filesystem directory",
        )
    };
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(invalid_path());
    };
    if !matches!(
        prefix.kind(),
        Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::UNC(_, _) | Prefix::VerbatimUNC(_, _)
    ) || !matches!(components.next(), Some(Component::RootDir))
    {
        return Err(invalid_path());
    }
    let mut anchor = PathBuf::from(prefix.as_os_str());
    anchor.push(std::path::MAIN_SEPARATOR_STR);
    let tail: Vec<_> = components.collect();
    if tail.is_empty() {
        return open_directory(
            &anchor,
            FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE,
            leaf_policy,
        );
    }
    let mut guards = vec![open_directory(
        &anchor,
        FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE,
        WindowsEntryPolicy::WorkspaceTraverseDirectory,
    )?];
    let last_idx = tail.len() - 1;
    for (idx, component) in tail.into_iter().enumerate() {
        let Component::Normal(name) = component else {
            return Err(invalid_path());
        };
        let parent = guards.last().unwrap();
        let next = if idx == last_idx && leaf_policy == WindowsEntryPolicy::WorkspaceLocalAccess {
            open_child_directory_for_list(parent, name)?
        } else {
            open_child_directory(parent, name)?
        };
        guards.push(next);
    }
    Ok(guards.pop().unwrap())
}

/// Opens an absolute workspace root from its volume or share, one directory
/// at a time. No component below the volume or share is resolved by pathname.
pub(crate) fn open_workspace_root(path: &Path) -> io::Result<File> {
    open_workspace_path_by_components(path, WindowsEntryPolicy::WorkspaceTraverseDirectory)
}

pub(crate) fn open_workspace_parent_directories(path: &Path) -> io::Result<Vec<File>> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no parent"))?;
    let mut ancestors = parent
        .ancestors()
        .filter(|ancestor| ancestor.is_absolute())
        .collect::<Vec<_>>();
    ancestors.reverse();
    ancestors
        .into_iter()
        .map(|dir| {
            open_directory(
                dir,
                FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE,
                WindowsEntryPolicy::WorkspaceTraverseDirectory,
            )
        })
        .collect()
}

pub(crate) fn open_for_attributes_no_reparse(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

pub(crate) fn open_for_attributes_deny_write(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if !handle_is_allowed(&file, WindowsEntryPolicy::WorkspaceLocalAccess)? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "path is not a locally available file",
        ));
    }
    Ok(file)
}

pub(crate) fn file_is_regular_disk(file: &File) -> bool {
    // SAFETY: `file` owns a valid Windows handle.
    unsafe { GetFileType(file.as_raw_handle().cast()) == FILE_TYPE_DISK }
}

pub(crate) fn file_information(file: &File) -> io::Result<(RootFilesystemIdentity, u32, u32)> {
    let info = by_handle_file_information(file)?;
    let identity = RootFilesystemIdentity {
        birth_time: None,
        device: info.volume_serial_number as u64,
        inode: ((info.file_index_high as u64) << 32) | info.file_index_low as u64,
    };
    Ok((identity, info.number_of_links, info.file_attributes))
}

pub(crate) fn add_open_reparse_point_flag(options: &mut OpenOptions) {
    options
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
}

/// Configures a short-lived mutable state-file handle. Read/write sharing lets
/// SQLite retain its own read/write handle while the app revalidates a path.
/// Deliberately omit `FILE_SHARE_DELETE`: the validation handle still blocks
/// rename, deletion, and path rebinding for its lifetime.
pub(crate) fn add_open_reparse_point_flag_with_read_write_share(options: &mut OpenOptions) {
    options
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
}

pub(crate) fn open_regular_no_reparse(path: &Path) -> io::Result<File> {
    ensure_no_reparse_points(path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    add_open_reparse_point_flag(&mut options);
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || handle_has_disallowed_reparse(&file)? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "path is not a non-reparse regular file",
        ));
    }
    Ok(file)
}

/// Reads one immutable activity-record snapshot while its publisher can
/// atomically replace the filename. The caller retains the private parent
/// directory guard. Writers cannot modify this opened file in place.
pub(crate) fn open_atomic_snapshot_no_reparse(path: &Path) -> io::Result<File> {
    ensure_no_reparse_points(path)?;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || handle_has_disallowed_reparse(&file)? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "path is not a non-reparse regular file",
        ));
    }
    Ok(file)
}

/// Reopens a regular file only long enough to compare its filesystem identity
/// with an already-trusted handle.
pub(crate) fn reopen_regular_no_reparse_for_identity(path: &Path) -> io::Result<File> {
    ensure_no_reparse_points(path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    add_open_reparse_point_flag_with_read_write_share(&mut options);
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || handle_has_disallowed_reparse(&file)? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "path is not a non-reparse regular file",
        ));
    }
    Ok(file)
}

pub(crate) fn open_parent_directories_no_reparse(path: &Path) -> io::Result<Vec<File>> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no parent"))?;
    let mut ancestors = parent
        .ancestors()
        .filter(|ancestor| ancestor.is_absolute())
        .collect::<Vec<_>>();
    ancestors.reverse();
    ancestors
        .into_iter()
        .map(open_directory_no_reparse)
        .collect()
}

pub(crate) fn filesystem_identity(file: &File) -> io::Result<RootFilesystemIdentity> {
    let information = by_handle_file_information(file)?;
    Ok(RootFilesystemIdentity {
        birth_time: None,
        // On Windows these cross-platform fields carry the volume serial and
        // the 64-bit file index respectively.
        device: information.volume_serial_number as u64,
        inode: ((information.file_index_high as u64) << 32) | information.file_index_low as u64,
    })
}

pub(crate) fn number_of_links(file: &File) -> io::Result<u32> {
    Ok(by_handle_file_information(file)?.number_of_links)
}

fn by_handle_file_information(file: &File) -> io::Result<ByHandleFileInformation> {
    let mut information = std::mem::MaybeUninit::<ByHandleFileInformation>::uninit();
    // SAFETY: `file` owns a valid Windows handle and the output pointer refers
    // to writable storage of the exact structure required by kernel32.
    let succeeded = unsafe {
        GetFileInformationByHandle(file.as_raw_handle().cast(), information.as_mut_ptr())
    };
    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a successful call initialized the complete structure.
    Ok(unsafe { information.assume_init() })
}

pub(crate) fn move_file_no_replace(source: &Path, destination: &Path) -> io::Result<()> {
    let source = wide_path(source);
    let destination = wide_path(destination);
    // SAFETY: both buffers are NUL-terminated and live for the duration of the call.
    if unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Uses the native Authenticode policy provider. Callers intentionally enable
/// this only in release builds so unpackaged development sidecars remain usable.
#[cfg(not(debug_assertions))]
pub(crate) fn authenticode_signer_certificate(path: &Path, opened: &File) -> Option<Vec<u8>> {
    const ACTION_GENERIC_VERIFY_V2: Guid = Guid {
        data1: 0x00aa_c56b,
        data2: 0xcd44,
        data3: 0x11d0,
        data4: [0x8c, 0xc2, 0x00, 0xc0, 0x4f, 0xc2, 0x95, 0xee],
    };
    const WTD_UI_NONE: u32 = 2;
    const WTD_REVOKE_NONE: u32 = 0;
    const WTD_CHOICE_FILE: u32 = 1;
    const WTD_STATEACTION_VERIFY: u32 = 1;
    const WTD_STATEACTION_CLOSE: u32 = 2;
    const WTD_SAFER_FLAG: u32 = 0x0000_0100;
    const WTD_CACHE_ONLY_URL_RETRIEVAL: u32 = 0x0000_1000;

    let path = wide_path(path);
    let mut file_info = WinTrustFileInfo {
        struct_size: std::mem::size_of::<WinTrustFileInfo>() as u32,
        file_path: path.as_ptr(),
        file_handle: opened.as_raw_handle().cast(),
        known_subject: std::ptr::null(),
    };
    let mut trust_data = WinTrustData {
        struct_size: std::mem::size_of::<WinTrustData>() as u32,
        policy_callback_data: std::ptr::null_mut(),
        sip_client_data: std::ptr::null_mut(),
        ui_choice: WTD_UI_NONE,
        revocation_checks: WTD_REVOKE_NONE,
        union_choice: WTD_CHOICE_FILE,
        file_info: &mut file_info,
        state_action: WTD_STATEACTION_VERIFY,
        state_data: std::ptr::null_mut(),
        url_reference: std::ptr::null(),
        provider_flags: WTD_SAFER_FLAG | WTD_CACHE_ONLY_URL_RETRIEVAL,
        ui_context: 0,
        signature_settings: std::ptr::null_mut(),
    };
    // SAFETY: both structures follow the WinTrust ABI and retain their backing
    // path buffer until the policy provider state is explicitly closed.
    let status = unsafe {
        WinVerifyTrust(
            std::ptr::null_mut(),
            &ACTION_GENERIC_VERIFY_V2,
            (&mut trust_data as *mut WinTrustData).cast(),
        )
    };
    let signer_certificate = if status == 0 {
        // SAFETY: the provider owns these structures until CLOSE below. We only
        // copy the bounded leaf certificate DER while that state is live.
        unsafe { signer_certificate_from_state(trust_data.state_data) }
    } else {
        None
    };
    trust_data.state_action = WTD_STATEACTION_CLOSE;
    // SAFETY: closes only state returned in `trust_data` by the preceding call.
    unsafe {
        WinVerifyTrust(
            std::ptr::null_mut(),
            &ACTION_GENERIC_VERIFY_V2,
            (&mut trust_data as *mut WinTrustData).cast(),
        );
    }
    signer_certificate
}

#[cfg(not(debug_assertions))]
unsafe fn signer_certificate_from_state(state_data: *mut c_void) -> Option<Vec<u8>> {
    type ProviderFromState = unsafe extern "system" fn(*mut c_void) -> *mut c_void;
    type SignerFromChain =
        unsafe extern "system" fn(*mut c_void, u32, i32, u32) -> *mut CryptProviderSigner;

    let module_name = "wintrust.dll\0".encode_utf16().collect::<Vec<_>>();
    // SAFETY: WinVerifyTrust is statically imported, so its module is loaded;
    // the names below are fixed NUL-terminated ASCII exports from that module.
    let module = unsafe { GetModuleHandleW(module_name.as_ptr()) };
    if module.is_null() {
        return None;
    }
    let provider_proc =
        unsafe { GetProcAddress(module, c"WTHelperProvDataFromStateData".as_ptr().cast()) };
    let signer_proc =
        unsafe { GetProcAddress(module, c"WTHelperGetProvSignerFromChain".as_ptr().cast()) };
    if provider_proc.is_null() || signer_proc.is_null() {
        return None;
    }
    // SAFETY: the resolved symbols have the signatures documented by wintrust.h.
    let provider_from_state: ProviderFromState = unsafe { std::mem::transmute(provider_proc) };
    let signer_from_chain: SignerFromChain = unsafe { std::mem::transmute(signer_proc) };
    let provider = unsafe { provider_from_state(state_data) };
    if provider.is_null() {
        return None;
    }
    let signer = unsafe { signer_from_chain(provider, 0, 0, 0) };
    if signer.is_null()
        || unsafe { (*signer).cert_chain_count == 0 }
        || unsafe { (*signer).cert_chain.is_null() }
        || unsafe { (*(*signer).cert_chain).cert.is_null() }
    {
        return None;
    }
    let certificate = unsafe { &*(*(*signer).cert_chain).cert };
    let length = certificate.encoded_len as usize;
    if certificate.encoded.is_null() || length == 0 || length > 1024 * 1024 {
        None
    } else {
        // SAFETY: the provider owns this DER buffer until WTD_STATEACTION_CLOSE;
        // the caller invokes us before that close and we copy it immediately.
        Some(unsafe { std::slice::from_raw_parts(certificate.encoded, length) }.to_vec())
    }
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_snapshot_allows_atomic_publish_without_changing_open_bytes() {
        use crate::fs::secure_delete::SecureDeletionRoot;
        use std::io::Read;

        let temporary = tempfile::tempdir().unwrap();
        let root = SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap();
        let relative = Path::new("activities");
        let directory = root.ensure_private_subdirectory(relative).unwrap();
        let parent = root.absolute_path(relative).unwrap();
        let path = parent.join("activity.json");
        directory
            .write_atomic(&parent, "activity.json", b"old", false)
            .unwrap();
        let mut snapshot = open_atomic_snapshot_no_reparse(&path).unwrap();
        assert!(OpenOptions::new().write(true).open(&path).is_err());

        directory
            .write_atomic(&parent, "activity.json", b"new", true)
            .unwrap();
        let mut retained = String::new();
        snapshot.read_to_string(&mut retained).unwrap();
        assert_eq!(retained, "old");
        let mut reopened = String::new();
        open_atomic_snapshot_no_reparse(&path)
            .unwrap()
            .read_to_string(&mut reopened)
            .unwrap();
        assert_eq!(reopened, "new");
    }

    #[test]
    fn activity_snapshot_rejects_file_and_ancestor_reparse_points() {
        use std::os::windows::fs::{symlink_dir, symlink_file};

        let temporary = tempfile::tempdir().unwrap();
        let target = temporary.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let file = target.join("activity.json");
        std::fs::write(&file, b"state").unwrap();
        let file_link = temporary.path().join("file-link");
        if let Err(error) = symlink_file(&file, &file_link) {
            if error.kind() == io::ErrorKind::PermissionDenied {
                return;
            }
            panic!("failed to create test reparse point: {error}");
        }
        let directory_link = temporary.path().join("directory-link");
        symlink_dir(&target, &directory_link).unwrap();
        assert!(open_atomic_snapshot_no_reparse(&file_link).is_err());
        assert!(open_atomic_snapshot_no_reparse(&directory_link.join("activity.json")).is_err());
        assert!(open_atomic_snapshot_no_reparse(&target).is_err());
    }

    #[test]
    fn write_through_move_never_clobbers_an_existing_target() {
        let temporary = tempfile::tempdir().unwrap();
        let source = temporary.path().join("source");
        let target = temporary.path().join("target");
        std::fs::write(&source, b"new").unwrap();
        std::fs::write(&target, b"old").unwrap();

        assert!(move_file_no_replace(&source, &target).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"new");
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
    }

    #[test]
    fn held_directory_handle_blocks_path_rename() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("loupist");
        let moved = temporary.path().join("loupist-moved");
        std::fs::create_dir(&root).unwrap();
        let handle = open_directory_no_reparse(&root).unwrap();
        let identity = filesystem_identity(&handle).unwrap();
        assert_eq!(
            std::fs::rename(&root, &moved).unwrap_err().raw_os_error(),
            Some(32)
        );
        assert_eq!(filesystem_identity(&handle).unwrap(), identity);
        assert_eq!(
            filesystem_identity(&open_directory_no_reparse(&root).unwrap()).unwrap(),
            identity
        );
        drop(handle);
        std::fs::rename(&root, &moved).unwrap();
    }

    #[test]
    fn directory_symlink_reparse_points_fail_closed() {
        use std::os::windows::fs::symlink_dir;

        let temporary = tempfile::tempdir().unwrap();
        let outside = temporary.path().join("outside");
        let link = temporary.path().join("linked");
        std::fs::create_dir(&outside).unwrap();
        if let Err(error) = symlink_dir(&outside, &link) {
            if error.kind() == io::ErrorKind::PermissionDenied {
                return;
            }
            panic!("failed to create test reparse point: {error}");
        }
        assert!(ensure_no_reparse_points(&link).is_err());
        assert!(open_directory_no_reparse(&link).is_err());
    }

    #[test]
    fn identity_reopen_allows_a_restrictive_writer_without_weakening_it() {
        let temporary = tempfile::tempdir().unwrap();
        let path = temporary.path().join("state");
        std::fs::write(&path, b"state").unwrap();

        let mut options = OpenOptions::new();
        options.read(true).write(true);
        add_open_reparse_point_flag(&mut options);
        let retained = options.open(&path).unwrap();

        let reopened = reopen_regular_no_reparse_for_identity(&path).unwrap();
        assert_eq!(
            filesystem_identity(&retained).unwrap(),
            filesystem_identity(&reopened).unwrap()
        );

        let error = OpenOptions::new().write(true).open(&path).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(32));
    }

    #[test]
    fn identity_reopen_rejects_reparse_points() {
        use std::os::windows::fs::symlink_file;

        let temporary = tempfile::tempdir().unwrap();
        let target = temporary.path().join("target");
        let link = temporary.path().join("link");
        std::fs::write(&target, b"state").unwrap();
        if let Err(error) = symlink_file(&target, &link) {
            if error.kind() == io::ErrorKind::PermissionDenied {
                return;
            }
            panic!("failed to create test reparse point: {error}");
        }

        assert!(ensure_no_reparse_points(&link).is_err());
        assert!(reopen_regular_no_reparse_for_identity(&link).is_err());
    }

    #[test]
    fn for_each_directory_entry_streams_boundedly_without_clobbering_cursors() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path();
        std::fs::create_dir(root.join("alpha")).unwrap();
        std::fs::create_dir(root.join("beta")).unwrap();
        std::fs::write(root.join("note.txt"), b"hello").unwrap();

        // Fill more than one NT directory-query buffer so that a nested name
        // lookup must preserve the outer cursor across subsequent queries.
        let mut expected = vec!["alpha".to_owned(), "beta".to_owned(), "note.txt".to_owned()];
        for number in 0..100 {
            let name = format!("entry-{number:03}.txt");
            std::fs::write(root.join(&name), b"").unwrap();
            expected.push(name);
        }
        let dir = open_workspace_directory_for_list(root).unwrap();
        let mut listed = Vec::new();
        let completed = for_each_directory_entry(&dir, |entry| -> Result<_, ()> {
            if listed.is_empty() {
                open_child_directory_for_list(&dir, std::ffi::OsStr::new("alpha")).unwrap();
            }
            listed.push(entry.name.to_string_lossy().into_owned());
            Ok(std::ops::ControlFlow::Continue(()))
        })
        .unwrap_or_else(|_| panic!("streaming enumeration failed"));
        assert!(completed);
        listed.sort();
        expected.sort();
        assert_eq!(listed, expected);

        let mut bounded = Vec::new();
        let early = for_each_directory_entry(&dir, |entry| -> Result<_, ()> {
            bounded.push(entry.name.to_string_lossy().into_owned());
            Ok(std::ops::ControlFlow::Break(()))
        })
        .unwrap_or_else(|_| panic!("bounded enumeration failed"));
        assert!(!early);
        assert_eq!(bounded.len(), 1);

        let beta = open_child_directory_for_list(&dir, std::ffi::OsStr::new("beta")).unwrap();
        assert!(filesystem_identity(&beta).is_ok());
    }
}
