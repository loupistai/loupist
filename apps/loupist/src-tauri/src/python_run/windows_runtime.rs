//! The installed Windows worker is bound to the manifest staged at app build
//! time. QA packages use this check even though the installer is unsigned.

use std::{
    collections::BTreeMap,
    ffi::c_void,
    fs::File,
    io::{self, Read},
    os::windows::io::AsRawHandle,
    path::Path,
    ptr,
};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Foundation::{LocalFree, ERROR_SUCCESS},
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
        EqualSid, GetAce, GetSecurityDescriptorControl, GetSecurityDescriptorDacl, IsWellKnownSid,
        WinBuiltinAdministratorsSid, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
        DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSID, SE_DACL_PROTECTED,
    },
    Storage::FileSystem::{
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, READ_CONTROL,
    },
};

use crate::fs::{
    artifact_trust::{verify_executable, ArtifactTrustError, VerifiedExecutable},
    windows::{
        open_child_no_reparse, open_directory_no_reparse, open_parent_directories_no_reparse,
        open_regular_no_reparse, open_workspace_root, private_directory_security,
    },
};

pub(super) const WORKER_NAME: &str = "loupist-python-worker.exe";
const MANIFEST: &str = ".runtime.json";
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_RUNTIME_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ENTRIES: usize = 10_000;
const MAX_DEPTH: usize = 32;

// Wasmtime loads native compiled code from this cache. Never change the ACL
// of an existing directory to make previously writable content look trusted.
pub(super) fn prepare_cache(root: &Path, compiled: &Path) -> io::Result<Vec<File>> {
    const FILE_OPEN_IF: u32 = 3;
    const FILE_DIRECTORY_FILE: u32 = 1;
    let mut directories = open_parent_directories_no_reparse(root)?;
    let parent = root.parent().ok_or_else(cache_untrusted)?;
    directories.push(open_workspace_root(parent)?);
    let mut descriptor = private_directory_security()?;
    let (mut present, mut defaulted, mut dacl) = (0, 0, ptr::null_mut());
    // SAFETY: descriptor contains a complete aligned self-relative ACL, and
    // each output pointer addresses writable storage.
    if unsafe {
        GetSecurityDescriptorDacl(
            descriptor.as_mut_ptr().cast(),
            &mut present,
            &mut dacl,
            &mut defaulted,
        )
    } == 0
        || present == 0
        || dacl.is_null()
    {
        return Err(cache_untrusted());
    }
    let allowed = [allow_ace_sid(dacl, 0)?, allow_ace_sid(dacl, 1)?];
    for path in [root, compiled] {
        let parent = directories.last().ok_or_else(cache_untrusted)?;
        let name = path.file_name().ok_or_else(cache_untrusted)?;
        // SAFETY: The descriptor is complete and live. FILE_OPEN_IF uses it
        // only for new directories. Validation below also covers existing ones.
        let opened = unsafe {
            open_child_no_reparse(
                parent,
                name,
                FILE_TRAVERSE | READ_CONTROL,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                FILE_OPEN_IF,
                FILE_DIRECTORY_FILE,
                Some(&descriptor),
            )
        }?;
        check_cache_acl(&opened, &allowed, true)?;
        directories.push(opened);
    }
    let mut remaining = MAX_ENTRIES;
    check_cache_entries(
        root,
        &directories[directories.len() - 2],
        &allowed,
        &mut remaining,
        0,
    )?;
    Ok(directories)
}

fn check_cache_entries(
    path: &Path,
    directory: &File,
    allowed: &[PSID; 2],
    remaining: &mut usize,
    depth: usize,
) -> io::Result<()> {
    const FILE_OPEN: u32 = 1;
    const FILE_DIRECTORY_FILE: u32 = 1;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
    if depth > MAX_DEPTH {
        return Err(cache_untrusted());
    }
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        *remaining = remaining.checked_sub(1).ok_or_else(cache_untrusted)?;
        let is_directory = entry.file_type()?.is_dir();
        let (access, options) = if is_directory {
            (READ_CONTROL | FILE_TRAVERSE, FILE_DIRECTORY_FILE)
        } else {
            (READ_CONTROL, FILE_NON_DIRECTORY_FILE)
        };
        // SAFETY: The operation opens one enumerated name at an already
        // checked directory. No descriptor is supplied. Cache writers in this
        // app can still replace files that were admitted by the private ACL.
        let child = match unsafe {
            open_child_no_reparse(
                directory,
                &entry.file_name(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                FILE_OPEN,
                options,
                None,
            )
        } {
            Ok(child) => child,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        check_cache_acl(&child, allowed, false)?;
        if is_directory {
            check_cache_entries(&entry.path(), &child, allowed, remaining, depth + 1)?;
        }
    }
    Ok(())
}

struct ReturnedSecurity(*mut c_void);

impl Drop for ReturnedSecurity {
    fn drop(&mut self) {
        // SAFETY: A non-null pointer was allocated by GetSecurityInfo.
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

fn check_cache_acl(file: &File, allowed: &[PSID; 2], protected: bool) -> io::Result<()> {
    let (mut owner, mut dacl) = (ptr::null_mut(), ptr::null_mut());
    let mut descriptor = ReturnedSecurity(ptr::null_mut());
    // SAFETY: The live file handle has READ_CONTROL. The descriptor owns
    // the returned owner and ACL data until it is freed.
    let result = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor.0,
        )
    };
    if result != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(result as i32));
    }
    // An elevated worker can create descendants with Administrators as the
    // token's default owner. Administrators can already take ownership of a
    // file, but cannot appear as a granted principal in the cache DACL.
    let elevated_owner = !protected && !owner.is_null()
        // SAFETY: GetSecurityInfo initialized this SID in the live descriptor.
        && unsafe { IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != 0 };
    if !(trusted_sid(owner, allowed) || elevated_owner) || dacl.is_null() {
        return Err(cache_untrusted());
    }
    if protected {
        let (mut flags, mut revision) = (0, 0);
        // SAFETY: The description is initialized and its backing storage lives
        // for this call. Flags and revision are writable output fields.
        if unsafe { GetSecurityDescriptorControl(descriptor.0, &mut flags, &mut revision) } == 0
            || flags & SE_DACL_PROTECTED == 0
        {
            return Err(cache_untrusted());
        }
    }
    // SAFETY: GetSecurityInfo returned an initialized, non-null ACL.
    let count = unsafe { (*dacl).AceCount };
    for index in 0..u32::from(count) {
        if !trusted_sid(allow_ace_sid(dacl, index)?, allowed) {
            return Err(cache_untrusted());
        }
    }
    Ok(())
}

fn allow_ace_sid(dacl: *const ACL, index: u32) -> io::Result<PSID> {
    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    let mut ace: *mut c_void = ptr::null_mut();
    // SAFETY: Callers retain the security descriptor owning this ACL. GetAce
    // bounds-checks the index and returns a pointer inside the descriptor.
    if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() {
        return Err(cache_untrusted());
    }
    // SAFETY: An ACE header is present for every successful GetAce result.
    let header = unsafe { &*ace.cast::<ACE_HEADER>() };
    if header.AceType != ACCESS_ALLOWED_ACE_TYPE {
        return Err(cache_untrusted());
    }
    // SAFETY: The ACE type determines the layout. SidStart is the first word
    // of its inline SID, not a pointer field.
    Ok(unsafe { ptr::addr_of_mut!((*ace.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast() })
}

fn trusted_sid(sid: PSID, allowed: &[PSID; 2]) -> bool {
    !sid.is_null()
        && allowed.iter().any(|&expected| {
            // SAFETY: The ACL or security descriptor owning each SID is still live.
            unsafe { EqualSid(sid, expected) != 0 }
        })
}

fn cache_untrusted() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "Python cache is untrusted")
}

#[derive(Deserialize)]
struct Manifest {
    files: BTreeMap<String, String>,
}

#[must_use]
pub(super) struct VerifiedRuntime {
    _executable: VerifiedExecutable,
    _runtime_handles: Vec<File>,
    _cache_handles: Vec<File>,
}

pub(super) fn verify(
    worker: &Path,
    runtime: &Path,
    cache: &Path,
) -> Result<VerifiedRuntime, ArtifactTrustError> {
    let executable = verify_executable(worker)?;
    let cache_handles = open_parent_directories_no_reparse(&cache.join("unused"))?;
    let runtime_handles = if cfg!(all(dev, debug_assertions, not(feature = "windows-qa"))) {
        // Development may explicitly override the worker or runtime. Still
        // refuse reparse points on the locations opened by the worker.
        vec![
            open_directory_no_reparse(&runtime.join("lib"))?,
            open_directory_no_reparse(&runtime.join("mpl-data"))?,
            open_regular_no_reparse(&runtime.join("python-snapshot.wasm"))?,
        ]
    } else {
        if worker != runtime.join(WORKER_NAME)
            || crate::python_run::runtime_dir().as_deref() != Some(runtime)
        {
            return Err(ArtifactTrustError::Untrusted);
        }
        verify_manifest(runtime, env!("LOUPIST_WINDOWS_PYTHON_MANIFEST_SHA256"))?
    };
    Ok(VerifiedRuntime {
        _executable: executable,
        _runtime_handles: runtime_handles,
        _cache_handles: cache_handles,
    })
}

fn verify_manifest(root: &Path, expected: &str) -> Result<Vec<File>, ArtifactTrustError> {
    let marker = root.join(MANIFEST);
    let mut handles = open_parent_directories_no_reparse(&marker)?;
    let mut file = open_regular_no_reparse(&marker)?;
    let mut bytes = Vec::new();
    file.by_ref()
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES || hex::encode(Sha256::digest(&bytes)) != expected {
        return Err(ArtifactTrustError::Untrusted);
    }
    handles.push(file);
    let manifest: Manifest =
        serde_json::from_slice(&bytes).map_err(|_| ArtifactTrustError::Untrusted)?;
    if ![
        WORKER_NAME,
        "python-snapshot.wasm",
        "lib/python315.zip",
        "mpl-data/matplotlibrc",
    ]
    .iter()
    .all(|name| manifest.files.contains_key(*name))
    {
        return Err(ArtifactTrustError::Untrusted);
    }

    let mut verification = TreeVerification {
        root,
        remaining: manifest.files,
        handles,
        bytes_left: MAX_RUNTIME_BYTES,
        entries_left: MAX_ENTRIES,
    };
    verification.visit(root, 0)?;
    if !verification.remaining.is_empty() {
        return Err(ArtifactTrustError::Untrusted);
    }
    Ok(verification.handles)
}

struct TreeVerification<'a> {
    root: &'a Path,
    remaining: BTreeMap<String, String>,
    handles: Vec<File>,
    bytes_left: u64,
    entries_left: usize,
}

impl TreeVerification<'_> {
    fn visit(&mut self, directory: &Path, depth: usize) -> Result<(), ArtifactTrustError> {
        if depth > MAX_DEPTH {
            return Err(ArtifactTrustError::Oversized);
        }
        for entry in std::fs::read_dir(directory)? {
            let entry = entry?;
            self.entries_left = self
                .entries_left
                .checked_sub(1)
                .ok_or(ArtifactTrustError::Oversized)?;
            let path = entry.path();
            let relative = path
                .strip_prefix(self.root)
                .ok()
                .and_then(Path::to_str)
                .ok_or(ArtifactTrustError::Untrusted)?
                .replace('\\', "/");
            if relative == MANIFEST {
                continue;
            }
            if entry.file_type()?.is_dir() {
                self.handles.push(open_directory_no_reparse(&path)?);
                self.visit(&path, depth + 1)?;
                continue;
            }
            let expected = self
                .remaining
                .remove(&relative)
                .ok_or(ArtifactTrustError::Untrusted)?;
            let mut file = open_regular_no_reparse(&path)?;
            let mut digest = Sha256::new();
            let mut buffer = [0; 64 * 1024];
            loop {
                let read = file.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                self.bytes_left = self
                    .bytes_left
                    .checked_sub(read as u64)
                    .ok_or(ArtifactTrustError::Oversized)?;
                digest.update(&buffer[..read]);
            }
            if hex::encode(digest.finalize()) != expected {
                return Err(ArtifactTrustError::Untrusted);
            }
            self.handles.push(file);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_reuses_private_content_without_adopting_an_existing_unprotected_directory() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().canonicalize().unwrap();
        let private = parent.join("private");
        let compiled = private.join("compiled");
        drop(prepare_cache(&private, &compiled).unwrap());
        std::fs::write(compiled.join("cache-entry"), b"existing private data").unwrap();
        drop(prepare_cache(&private, &compiled).unwrap());

        let unprotected = parent.join("unprotected");
        std::fs::create_dir(&unprotected).unwrap();
        std::fs::write(unprotected.join("unknown-entry"), b"existing unknown data").unwrap();
        assert!(prepare_cache(&unprotected, &unprotected.join("compiled")).is_err());
        assert!(unprotected.join("unknown-entry").is_file());
    }

    #[test]
    fn manifest_binds_contents_and_refuses_unlisted_guest_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("lib")).unwrap();
        std::fs::create_dir(root.join("mpl-data")).unwrap();
        let mut files = BTreeMap::new();
        for name in [
            WORKER_NAME,
            "python-snapshot.wasm",
            "lib/python315.zip",
            "mpl-data/matplotlibrc",
        ] {
            std::fs::write(root.join(name), name).unwrap();
            files.insert(name, hex::encode(Sha256::digest(name)));
        }
        let manifest = serde_json::to_vec(&serde_json::json!({"files": files})).unwrap();
        let expected = hex::encode(Sha256::digest(&manifest));
        std::fs::write(root.join(MANIFEST), manifest).unwrap();
        let trusted = verify_manifest(&root, &expected).unwrap();
        assert!(std::fs::write(root.join("lib/python315.zip"), b"changed").is_err());
        drop(trusted);

        let injected = root.join("lib/injected.py");
        std::fs::write(&injected, b"changed").unwrap();
        assert!(verify_manifest(&root, &expected).is_err());
        std::fs::remove_file(injected).unwrap();
        std::fs::write(root.join("lib/python315.zip"), b"changed").unwrap();
        assert!(verify_manifest(&root, &expected).is_err());
        assert!(verify_manifest(&root, "different build").is_err());
    }
}
