use super::compatibility;
use loupist_knowledge::Failure;
use serde_json::Value;
use std::path::Path;
use windows_sys::Win32::{
    Foundation::{
        GetLastError, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS,
        ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
    },
    Storage::FileSystem::MoveFileExW,
};

pub(super) fn install(path: &str, session: &str) -> Result<Value, Failure> {
    let target = Path::new(path);
    if !target.is_absolute()
        || !path.ends_with(r"\loupist\knowledge-v1.sqlite")
        || path.contains('\0')
    {
        return Err(Failure::Denied);
    }
    compatibility::Guard::open(target)?;
    let stage: Vec<u16> = format!("{path}.{session}")
        .encode_utf16()
        .chain([0])
        .collect();
    let dest: Vec<u16> = path.encode_utf16().chain([0]).collect();
    // Same directory, no replacement or copy fallback. Both buffers are NUL-terminated.
    if unsafe { MoveFileExW(stage.as_ptr(), dest.as_ptr(), 0) } != 0 {
        return Ok(Value::Null);
    }
    let code = match unsafe { GetLastError() } {
        ERROR_ALREADY_EXISTS | ERROR_FILE_EXISTS => "EEXIST",
        ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION => "EBUSY",
        ERROR_ACCESS_DENIED => "EACCES",
        _ => return Err(Failure::Unavailable),
    };
    Ok(Value::String(code.into()))
}
