mod bridge;

use bridge::Session;
use loupist_knowledge::Failure;
use std::ffi::{c_char, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::atomic::{AtomicI32, Ordering};

type Owner = Option<Session>;

#[no_mangle]
extern "C" fn knowledge_new() -> *mut Owner {
    Box::into_raw(Box::new(None))
}

// The Node environment owns one handle. The synchronous shim never reenters JS while borrowed.
#[no_mangle]
unsafe extern "C" fn knowledge_dispatch(
    owner: *mut Owner,
    bytes: *const u8,
    len: usize,
    revoked: *mut i32,
    binary: bool,
) -> *mut c_char {
    let owner = unsafe { &mut *owner };
    let input = unsafe { std::slice::from_raw_parts(bytes, len) };
    // The shim roots the aligned shared word for this call. Host writes are atomic only.
    let revoked = (!revoked.is_null()).then(|| unsafe { AtomicI32::from_ptr(revoked) });
    let reply = catch_unwind(AssertUnwindSafe(|| {
        let frame;
        let payload = if binary {
            frame = unpack(input);
            frame.as_deref().map_err(|_| Failure::Invalid)
        } else {
            Ok(input)
        };
        let result = payload
            .and_then(|bytes| serde_json::from_slice(bytes).map_err(|_| Failure::Invalid))
            .and_then(|msg| bridge::dispatch(owner, msg, revoked));
        let mut encoded = serde_json::to_vec(&result).ok()?;
        if encoded.len() > 128 * 1024 * 1024 {
            return None;
        }
        if revoked.is_some_and(|word| word.load(Ordering::SeqCst) != 0) {
            encoded = serde_json::to_vec(&Result::<(), _>::Err(Failure::Denied)).ok()?;
        }
        Some(CString::new(encoded).ok()?.into_raw())
    }));
    if let Ok(Some(output)) = reply {
        return output;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| *owner = None));
    ptr::null_mut()
}

#[no_mangle]
unsafe extern "C" fn knowledge_free(output: *mut c_char) {
    drop(unsafe { CString::from_raw(output) });
}

#[no_mangle]
unsafe extern "C" fn knowledge_destroy(owner: *mut Owner) {
    let _ = catch_unwind(AssertUnwindSafe(|| drop(unsafe { Box::from_raw(owner) })));
}

fn unpack(input: &[u8]) -> Result<Vec<u8>, Failure> {
    use sha2::{Digest, Sha256};
    const CHUNK: usize = 65536;
    let (size, frame) = input
        .strip_prefix(b"LOU1")
        .and_then(<[u8]>::split_first_chunk::<4>)
        .ok_or(Failure::Invalid)?;
    let (checksum, body) = frame.split_first_chunk::<32>().ok_or(Failure::Invalid)?;
    let size = u32::from_be_bytes(*size) as usize;
    if size == 0 || size > 128 * 1024 * 1024 || body.len() != size + 4 * size.div_ceil(CHUNK) {
        return Err(Failure::Invalid);
    }
    let mut output = Vec::with_capacity(size);
    for (seq, chunk) in body.chunks(CHUNK + 4).enumerate() {
        let data = chunk
            .strip_prefix(&(seq as u32).to_be_bytes())
            .ok_or(Failure::Invalid)?;
        output.extend_from_slice(data);
    }
    if Sha256::digest(&output)[..] != checksum[..] {
        return Err(Failure::Invalid);
    }
    Ok(output)
}

#[cfg(windows)]
#[no_mangle]
unsafe extern "C" fn knowledge_install_io(open: rusqlite::ffi::sqlite3_syscall_ptr) -> bool {
    use rusqlite::ffi;
    static INSTALLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *INSTALLED.get_or_init(|| unsafe {
        let vfs = ffi::sqlite3_vfs_find(std::ptr::null());
        !vfs.is_null()
            && (*vfs).iVersion >= 3
            && (*vfs)
                .xSetSystemCall
                .is_some_and(|set| set(vfs, c"CreateFileW".as_ptr(), open) == ffi::SQLITE_OK)
    })
}
