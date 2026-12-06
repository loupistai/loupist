use std::{
    ffi::{c_void, OsStr, OsString},
    fs::File,
    io,
    mem::{offset_of, size_of},
    ops::ControlFlow,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle},
    },
    ptr,
};

use windows_sys::Win32::{
    Foundation::{
        RtlNtStatusToDosError, ERROR_CANT_ACCESS_FILE, INVALID_HANDLE_VALUE, STATUS_NO_MORE_FILES,
        STATUS_NO_SUCH_FILE, STATUS_REPARSE_POINT_ENCOUNTERED,
    },
    Storage::FileSystem::{
        ReOpenFile, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_ID_BOTH_DIR_INFO,
        FILE_LIST_DIRECTORY, FILE_RENAME_INFO, FILE_TRAVERSE, SYNCHRONIZE,
    },
};

use super::{
    file_information, filesystem_identity, handle_is_allowed, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
};
use crate::fs::{
    parse_file_id_both_dir_entry, verify_windows_dir_entry_allows_local, WindowsEntryPolicy,
};

const FILE_OPEN: u32 = 1;
const FILE_CREATE: u32 = 2;
const FILE_DIRECTORY_FILE: u32 = 1;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const OBJ_CASE_INSENSITIVE: u32 = 0x40;
const OBJ_DONT_REPARSE: u32 = 0x1000;

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: *mut c_void,
    object_name: *const UnicodeString,
    attributes: u32,
    security_descriptor: *const c_void,
    security_quality_of_service: *const c_void,
}

#[repr(C)]
struct IoStatusBlock {
    status_or_pointer: usize,
    information: usize,
}

#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        file: *mut *mut c_void,
        access: u32,
        attributes: *const ObjectAttributes,
        io_status: *mut IoStatusBlock,
        allocation_size: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea_buffer: *const c_void,
        ea_length: u32,
    ) -> i32;
    fn NtQueryDirectoryFile(
        file_handle: *mut c_void,
        event: *mut c_void,
        apc_routine: *mut c_void,
        apc_context: *const c_void,
        io_status_block: *mut IoStatusBlock,
        file_information: *mut c_void,
        length: u32,
        file_information_class: i32,
        return_single_entry: u8,
        file_name: *const UnicodeString,
        restart_scan: u8,
    ) -> i32;
    fn NtSetInformationFile(
        file_handle: *mut c_void,
        io_status_block: *mut IoStatusBlock,
        file_information: *const c_void,
        length: u32,
        file_information_class: i32,
    ) -> i32;
}

fn directory_entry_allows_local(
    parent: &File,
    opened_child: &File,
    object_name: &UnicodeString,
    expected_wide: &[u16],
    case_sensitive: bool,
) -> io::Result<bool> {
    const FILE_ID_BOTH_DIRECTORY_INFORMATION: i32 = 37;

    let expected_file_id = filesystem_identity(opened_child)?.inode;
    let enum_handle = reopen_directory_for_enumeration(parent)?;
    let mut storage = [0u64; 1024];
    let mut restart_scan = 1u8;

    loop {
        let mut status_block = std::mem::MaybeUninit::<IoStatusBlock>::uninit();
        // SAFETY: `enum_handle` is a separate synchronous directory cursor on
        // `parent`, `object_name` points to a valid UTF-16 slice, and `storage`
        // is 8-byte aligned writable storage.
        let status = unsafe {
            NtQueryDirectoryFile(
                enum_handle.as_raw_handle(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
                status_block.as_mut_ptr(),
                storage.as_mut_ptr().cast(),
                std::mem::size_of_val(&storage) as u32,
                FILE_ID_BOTH_DIRECTORY_INFORMATION,
                0,
                object_name,
                restart_scan,
            )
        };
        restart_scan = 0;
        if status == STATUS_NO_MORE_FILES || status == STATUS_NO_SUCH_FILE {
            return Ok(false);
        }
        if status < 0 {
            // SAFETY: `RtlNtStatusToDosError` converts any NTSTATUS code.
            let code = unsafe { RtlNtStatusToDosError(status) };
            return Err(io::Error::from_raw_os_error(code as i32));
        }
        // SAFETY: successful `NtQueryDirectoryFile` initialized `status_block`.
        let written = unsafe { status_block.assume_init().information };
        let capacity = std::mem::size_of_val(&storage);
        if written == 0 || written > capacity {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "directory query returned invalid byte count",
            ));
        }
        // SAFETY: `written <= capacity` bytes in `storage` were populated by `NtQueryDirectoryFile`.
        let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), written) };
        if let Some(allowed) = verify_windows_dir_entry_allows_local(
            bytes,
            written,
            expected_file_id,
            expected_wide,
            case_sensitive,
        )? {
            return Ok(allowed);
        }
    }
}

/// Uses the parent handle and a single name, enforcing `WindowsEntryPolicy::StrictNoReparse`.
///
/// # Safety
/// A supplied descriptor must be a complete self-relative Windows security
/// descriptor with every referenced field contained in the aligned slice.
pub(crate) unsafe fn open_child_no_reparse(
    parent: &File,
    name: &OsStr,
    access: u32,
    share: u32,
    disposition: u32,
    options: u32,
    security_descriptor: Option<&[usize]>,
) -> io::Result<File> {
    unsafe {
        open_child_with_policy(
            parent,
            name,
            access,
            share,
            disposition,
            options,
            security_descriptor,
            WindowsEntryPolicy::StrictNoReparse,
        )
    }
}

#[allow(clippy::too_many_arguments)]
unsafe fn open_child_raw_unicode(
    parent: &File,
    object_name: &UnicodeString,
    access: u32,
    share: u32,
    disposition: u32,
    options: u32,
    security_descriptor: Option<&[usize]>,
    case_sensitive: bool,
) -> io::Result<File> {
    let attributes = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32,
        root_directory: parent.as_raw_handle(),
        object_name,
        attributes: if case_sensitive {
            OBJ_DONT_REPARSE
        } else {
            OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE
        },
        security_descriptor: security_descriptor.map_or(ptr::null(), |sd| sd.as_ptr().cast()),
        security_quality_of_service: ptr::null(),
    };
    let mut raw = ptr::null_mut();
    let mut status_block = std::mem::MaybeUninit::uninit();
    // SAFETY: the output slots and native ABI structs are valid and their
    // buffers and handles are alive for this synchronous call.
    let status = unsafe {
        NtCreateFile(
            &mut raw,
            access | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            &attributes,
            status_block.as_mut_ptr(),
            ptr::null(),
            FILE_ATTRIBUTE_NORMAL,
            share,
            disposition,
            options | FILE_FLAG_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            ptr::null(),
            0,
        )
    };
    if status == STATUS_REPARSE_POINT_ENCOUNTERED {
        return Err(io::Error::from_raw_os_error(ERROR_CANT_ACCESS_FILE as i32));
    }
    if status < 0 {
        // SAFETY: conversion accepts any NTSTATUS returned by NtCreateFile.
        let code = unsafe { RtlNtStatusToDosError(status) };
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    if raw.is_null() {
        return Err(io::Error::other("relative open returned no handle"));
    }
    // SAFETY: NtCreateFile succeeded and transferred ownership of the handle.
    Ok(unsafe { File::from_raw_handle(raw) })
}

fn encode_validated_child_name(name: &OsStr) -> io::Result<Vec<u16>> {
    let invalid_name = || io::Error::new(io::ErrorKind::InvalidInput, "invalid relative name");
    let wide = name.encode_wide().collect::<Vec<_>>();
    if wide.is_empty()
        || name == "."
        || name == ".."
        || wide
            .iter()
            .any(|&unit| matches!(unit, 0 | 0x2f | 0x3a | 0x5c))
    {
        return Err(invalid_name());
    }
    u16::try_from(wide.len() * 2).map_err(|_| invalid_name())?;
    Ok(wide)
}

/// Uses the parent handle and a single name, enforcing `policy` on the opened handle.
///
/// # Safety
/// A supplied descriptor must be a complete self-relative Windows security
/// descriptor with every referenced field contained in the aligned slice.
#[allow(clippy::too_many_arguments)]
pub(crate) unsafe fn open_child_with_policy(
    parent: &File,
    name: &OsStr,
    access: u32,
    share: u32,
    disposition: u32,
    options: u32,
    security_descriptor: Option<&[usize]>,
    policy: WindowsEntryPolicy,
) -> io::Result<File> {
    unsafe {
        open_child_with_policy_case(
            parent,
            name,
            access,
            share,
            disposition,
            options,
            security_descriptor,
            policy,
            false,
        )
    }
}

/// Uses the parent handle and a single name, enforcing `policy` and explicit
/// case sensitivity on the opened handle.
///
/// # Safety
/// A supplied descriptor must be a complete self-relative Windows security
/// descriptor with every referenced field contained in the aligned slice.
#[allow(clippy::too_many_arguments)]
pub(crate) unsafe fn open_child_with_policy_case(
    parent: &File,
    name: &OsStr,
    access: u32,
    share: u32,
    disposition: u32,
    options: u32,
    security_descriptor: Option<&[usize]>,
    policy: WindowsEntryPolicy,
    case_sensitive: bool,
) -> io::Result<File> {
    let wide = encode_validated_child_name(name)?;
    let length = (wide.len() * 2) as u16;
    let object_name = UnicodeString {
        length,
        maximum_length: length,
        buffer: wide.as_ptr(),
    };
    let file = unsafe {
        open_child_raw_unicode(
            parent,
            &object_name,
            access,
            share,
            disposition,
            options,
            security_descriptor,
            case_sensitive,
        )
    }?;
    if !handle_is_allowed(&file, policy)? {
        return Err(io::Error::from_raw_os_error(ERROR_CANT_ACCESS_FILE as i32));
    }
    if policy == WindowsEntryPolicy::WorkspaceLocalAccess
        && disposition == FILE_OPEN
        && (options & FILE_DIRECTORY_FILE) != 0
        && !directory_entry_allows_local(parent, &file, &object_name, &wide, case_sensitive)?
    {
        return Err(io::Error::from_raw_os_error(ERROR_CANT_ACCESS_FILE as i32));
    }
    Ok(file)
}

pub(crate) fn open_child_directory(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Omit delete sharing so this
    // directory cannot be moved out of its parent during its use.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_TRAVERSE | FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
        )
    }
}

pub(crate) fn open_child_directory_no_reparse(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Omit delete sharing so each
    // private directory component stays pinned and forbid every reparse point
    // (including Cloud Files placeholders).
    unsafe {
        open_child_no_reparse(
            parent,
            name,
            FILE_TRAVERSE | FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
        )
    }
}

pub(crate) fn open_child_directory_for_list(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Requires full local availability.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_TRAVERSE | FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
        )
    }
}

pub(crate) fn open_child_regular(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Deny in-place writes and
    // pathname replacement while the read handle is alive, and require local availability.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_GENERIC_READ,
            FILE_SHARE_READ,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
        )
    }
}

const _: () = {
    assert!(std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, NextEntryOffset) == 0);
    assert!(std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileAttributes) == 56);
    assert!(std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileNameLength) == 60);
    assert!(std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, EaSize) == 64);
    assert!(std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileId) == 96);
    assert!(std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileName) == 104);
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WindowsDirEntry {
    pub(crate) name: OsString,
    pub(crate) attributes: u32,
    pub(crate) reparse_tag: Option<u32>,
    pub(crate) file_id: u64,
}

fn reopen_directory_for_enumeration(directory: &File) -> io::Result<File> {
    // ReOpenFile allocates a separate file object / enumeration cursor for the
    // same opened directory without relaxing its share mode (omitting DELETE).
    // SAFETY: `directory` owns a valid Windows directory handle.
    let raw = unsafe {
        ReOpenFile(
            directory.as_raw_handle(),
            FILE_LIST_DIRECTORY | SYNCHRONIZE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `ReOpenFile` succeeded and transferred handle ownership.
    Ok(unsafe { File::from_raw_handle(raw) })
}

pub(crate) enum DirectoryWalkError<E> {
    Io(io::Error),
    Visitor(E),
}

pub(crate) fn for_each_directory_entry<E>(
    directory: &File,
    mut visit: impl FnMut(WindowsDirEntry) -> Result<ControlFlow<()>, E>,
) -> Result<bool, DirectoryWalkError<E>> {
    const FILE_ID_BOTH_DIRECTORY_INFORMATION: i32 = 37;

    let enum_handle =
        reopen_directory_for_enumeration(directory).map_err(DirectoryWalkError::Io)?;
    let mut storage = [0u64; 1024];
    let mut restart_scan = 1u8;

    loop {
        let mut status_block = std::mem::MaybeUninit::<IoStatusBlock>::uninit();
        // SAFETY: `enum_handle` is a synchronous directory handle and `storage`
        // is 8-byte aligned writable storage.
        let status = unsafe {
            NtQueryDirectoryFile(
                enum_handle.as_raw_handle(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
                status_block.as_mut_ptr(),
                storage.as_mut_ptr().cast(),
                std::mem::size_of_val(&storage) as u32,
                FILE_ID_BOTH_DIRECTORY_INFORMATION,
                0,
                ptr::null(),
                restart_scan,
            )
        };
        restart_scan = 0;
        if status == STATUS_NO_MORE_FILES || status == STATUS_NO_SUCH_FILE {
            return Ok(true);
        }
        if status < 0 {
            // SAFETY: `RtlNtStatusToDosError` converts any NTSTATUS code.
            let code = unsafe { RtlNtStatusToDosError(status) };
            return Err(DirectoryWalkError::Io(io::Error::from_raw_os_error(
                code as i32,
            )));
        }
        // SAFETY: successful `NtQueryDirectoryFile` initialized `status_block`.
        let written = unsafe { status_block.assume_init().information };
        let capacity = std::mem::size_of_val(&storage);
        if written == 0 {
            return Ok(true);
        }
        if written > capacity {
            return Err(DirectoryWalkError::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                "directory query returned invalid byte count",
            )));
        }
        // SAFETY: `written <= capacity` bytes in `storage` were populated by `NtQueryDirectoryFile`.
        let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), written) };
        let mut offset = 0usize;
        loop {
            let parsed = parse_file_id_both_dir_entry(bytes, offset, written)
                .map_err(DirectoryWalkError::Io)?;
            let mut wide = Vec::with_capacity(parsed.name_utf16_bytes.len() / 2);
            for chunk in parsed.name_utf16_bytes.chunks_exact(2) {
                wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
            }
            let name = OsString::from_wide(&wide);
            if name != OsStr::new(".") && name != OsStr::new("..") {
                let reparse_tag = ((parsed.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                    .then_some(parsed.ea_size);
                match visit(WindowsDirEntry {
                    name,
                    attributes: parsed.file_attributes,
                    reparse_tag,
                    file_id: parsed.file_id,
                }) {
                    Ok(ControlFlow::Continue(())) => {}
                    Ok(ControlFlow::Break(())) => return Ok(false),
                    Err(err) => return Err(DirectoryWalkError::Visitor(err)),
                }
            }
            if parsed.next_entry_offset == 0 {
                break;
            }
            offset += parsed.next_entry_offset as usize;
        }
    }
}

pub(crate) fn rename_child_replace(
    file: &File,
    target_dir: &File,
    target_name: &OsStr,
) -> io::Result<()> {
    const FILE_RENAME_INFORMATION: i32 = 10;
    const FILE_RENAME_INFORMATION_EX: i32 = 65;
    const FILE_RENAME_FLAG_REPLACE_IF_EXISTS: u32 = 0x0000_0001;
    const FILE_RENAME_FLAG_POSIX_SEMANTICS: u32 = 0x0000_0002;
    const STATUS_INVALID_INFO_CLASS: i32 = 0xC000_0003u32 as i32;
    const STATUS_INVALID_PARAMETER: i32 = 0xC000_000Du32 as i32;
    const STATUS_NOT_SUPPORTED: i32 = 0xC000_00BBu32 as i32;

    let wide = encode_validated_child_name(target_name)?;
    let name_bytes = u32::try_from(std::mem::size_of_val(wide.as_slice()))
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid rename target"))?;
    let name_offset = offset_of!(FILE_RENAME_INFO, FileName);
    let total_bytes = (size_of::<FILE_RENAME_INFO>() as u32)
        .checked_add(name_bytes)
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "rename target name too long")
        })?;
    let mut storage = vec![0usize; (total_bytes as usize).div_ceil(size_of::<usize>())];
    let rename = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    let mut status_block = std::mem::MaybeUninit::<IoStatusBlock>::uninit();
    // SAFETY: `storage` is pointer-aligned, zero-initialized, and covers
    // `FILE_RENAME_INFO` plus `wide` UTF-16 code units; `file` and `target_dir`
    // remain live across both synchronous calls.
    let status = unsafe {
        (*rename).Anonymous.Flags =
            FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
        (*rename).RootDirectory = target_dir.as_raw_handle();
        (*rename).FileNameLength = name_bytes;
        ptr::copy_nonoverlapping(
            wide.as_ptr(),
            storage
                .as_mut_ptr()
                .cast::<u8>()
                .add(name_offset)
                .cast::<u16>(),
            wide.len(),
        );
        let ex_status = NtSetInformationFile(
            file.as_raw_handle(),
            status_block.as_mut_ptr(),
            rename.cast(),
            total_bytes,
            FILE_RENAME_INFORMATION_EX,
        );
        if matches!(
            ex_status,
            STATUS_INVALID_INFO_CLASS | STATUS_INVALID_PARAMETER | STATUS_NOT_SUPPORTED
        ) {
            (*rename).Anonymous.Flags = 0;
            (*rename).Anonymous.ReplaceIfExists = true;
            NtSetInformationFile(
                file.as_raw_handle(),
                status_block.as_mut_ptr(),
                rename.cast(),
                total_bytes,
                FILE_RENAME_INFORMATION,
            )
        } else {
            ex_status
        }
    };
    if status < 0 {
        // SAFETY: `RtlNtStatusToDosError` converts any NTSTATUS code.
        let code = unsafe { RtlNtStatusToDosError(status) };
        Err(io::Error::from_raw_os_error(code as i32))
    } else {
        Ok(())
    }
}

pub(crate) fn create_child_directory(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Omit delete sharing so the newly
    // created directory stays pinned while anchored operations walk through it.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_LIST_DIRECTORY | FILE_TRAVERSE | SYNCHRONIZE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_CREATE,
            FILE_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
        )
    }
}

pub(crate) fn open_child_for_probe(parent: &File, name: &OsStr) -> io::Result<File> {
    let wide = encode_validated_child_name(name)?;
    let length = (wide.len() * 2) as u16;
    let object_name = UnicodeString {
        length,
        maximum_length: length,
        buffer: wide.as_ptr(),
    };
    let file = unsafe {
        open_child_raw_unicode(
            parent,
            &object_name,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            0,
            None,
            false,
        )
    }?;
    let (_, _, attrs) = file_information(&file)?;
    let policy = if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        WindowsEntryPolicy::WorkspaceTraverseDirectory
    } else {
        WindowsEntryPolicy::WorkspaceLocalAccess
    };
    if !handle_is_allowed(&file, policy)? {
        return Err(io::Error::from_raw_os_error(ERROR_CANT_ACCESS_FILE as i32));
    }
    Ok(file)
}

pub(crate) fn open_child_regular_for_write(
    parent: &File,
    name: &OsStr,
    create_new: bool,
) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Caller checks filesystem
    // identity and nlink == 1 on the returned handle before truncating or writing.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ,
            if create_new { FILE_CREATE } else { FILE_OPEN },
            FILE_NON_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
        )
    }
}

pub(crate) fn open_child_regular_for_access(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: no security descriptor is passed. Verifies read+write local file
    // availability and regular-file identity without truncating or deleting.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
        )
    }
}

pub(crate) fn open_child_for_search_metadata(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: inspects attributes/identity without opening file contents or
    // recalling cloud placeholders.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
        )
    }
}

/// Inspect an entry for Explorer without opening its contents or excluding its writer.
pub(crate) fn open_child_for_reveal(parent: &File, name: &OsStr) -> io::Result<File> {
    // SAFETY: the parent is pinned and non-cloud reparse targets are refused.
    unsafe {
        open_child_with_policy(
            parent,
            name,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            0,
            None,
            WindowsEntryPolicy::WorkspaceLocalAccess,
        )
    }
}
