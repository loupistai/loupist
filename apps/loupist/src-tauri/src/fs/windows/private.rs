use std::{io, mem::size_of, ptr};

use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    },
};

/// An aligned, self-relative security descriptor owned by the current user.
/// It grants the user and SYSTEM access to a new private directory and to
/// descendants that inherit its ACL from creation.
pub(crate) fn private_directory_security() -> io::Result<Vec<usize>> {
    let sid = crate::broker::current_user_sid_string()?;
    security_descriptor(&format!("O:{sid}D:P(A;OICI;GA;;;SY)(A;OICI;GA;;;{sid})"))
}

pub(crate) fn security_descriptor(sddl: &str) -> io::Result<Vec<usize>> {
    let acl: Vec<_> = sddl.encode_utf16().chain([0]).collect();
    let mut descriptor = ptr::null_mut();
    let mut bytes = 0;
    // SAFETY: acl is NUL-terminated and both outputs point to writable storage.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            acl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            &mut bytes,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut storage = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
    // SAFETY: the successful conversion returned exactly `bytes` descriptor
    // bytes in LocalAlloc storage. A self-relative descriptor can be copied.
    unsafe {
        ptr::copy_nonoverlapping(
            descriptor.cast::<u8>(),
            storage.as_mut_ptr().cast::<u8>(),
            bytes as usize,
        );
        LocalFree(descriptor);
    }
    Ok(storage)
}
