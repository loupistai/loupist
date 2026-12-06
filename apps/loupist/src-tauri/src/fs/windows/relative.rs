use std::{
    ffi::{c_void, OsStr},
    fs::File,
    io,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle},
    },
    ptr,
};

use windows_sys::Win32::{
    Foundation::{RtlNtStatusToDosError, ERROR_CANT_ACCESS_FILE, STATUS_REPARSE_POINT_ENCOUNTERED},
    Storage::FileSystem::{FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ, FILE_TRAVERSE, SYNCHRONIZE},
};

use super::{
    handle_is_allowed, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};
use crate::fs::WindowsEntryPolicy;
use windows_sys::Win32::Storage::FileSystem::{FILE_ID_BOTH_DIR_INFO, FILE_LIST_DIRECTORY};

const FILE_OPEN: u32 = 1;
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
}

fn directory_entry_allows_local(parent: &File, object_name: &UnicodeString) -> io::Result<bool> {
    const FILE_ID_BOTH_DIRECTORY_INFORMATION: i32 = 37;
    const LOCAL_UNAVAILABLE: u32 = 0x0000_1000 | 0x0004_0000 | 0x0040_0000;
    let mut storage = [0u64; 128];
    let mut status_block = std::mem::MaybeUninit::uninit();
    // SAFETY: `parent` is a live directory handle, `object_name` points to a
    // valid UTF-16 slice, and `storage` is 1024-byte aligned writable storage.
    let status = unsafe {
        NtQueryDirectoryFile(
            parent.as_raw_handle(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null(),
            status_block.as_mut_ptr(),
            storage.as_mut_ptr().cast(),
            std::mem::size_of_val(&storage) as u32,
            FILE_ID_BOTH_DIRECTORY_INFORMATION,
            1,
            object_name,
            1,
        )
    };
    if status < 0 {
        // SAFETY: `RtlNtStatusToDosError` converts any NTSTATUS code.
        let code = unsafe { RtlNtStatusToDosError(status) };
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    // SAFETY: successful `NtQueryDirectoryFile` initialized the leading record.
    let record = unsafe {
        storage
            .as_ptr()
            .cast::<FILE_ID_BOTH_DIR_INFO>()
            .read_unaligned()
    };
    Ok((record.FileAttributes & LOCAL_UNAVAILABLE) == 0)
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
    let length = u16::try_from(wide.len() * 2).map_err(|_| invalid_name())?;
    let object_name = UnicodeString {
        length,
        maximum_length: length,
        buffer: wide.as_ptr(),
    };
    let attributes = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32,
        root_directory: parent.as_raw_handle(),
        object_name: &object_name,
        attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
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
    let file = unsafe { File::from_raw_handle(raw) };
    if !handle_is_allowed(&file, policy)? {
        return Err(io::Error::from_raw_os_error(ERROR_CANT_ACCESS_FILE as i32));
    }
    if policy == WindowsEntryPolicy::WorkspaceLocalAccess
        && disposition == FILE_OPEN
        && (options & FILE_DIRECTORY_FILE) != 0
        && !directory_entry_allows_local(parent, &object_name)?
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
