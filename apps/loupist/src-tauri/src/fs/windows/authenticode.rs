use std::{fs::File, io, mem::size_of, os::windows::io::AsRawHandle, path::Path, ptr};
use windows_sys::Win32::Security::{Cryptography::CERT_CONTEXT, WinTrust::*};

struct TrustState<'a>(&'a mut WINTRUST_DATA);

impl TrustState<'_> {
    fn apply(&mut self, action: WINTRUST_DATA_STATE_ACTION) -> i32 {
        self.0.dwStateAction = action;
        let mut policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        // SAFETY: the caller keeps the path, file-info and pinned file alive until CLOSE.
        unsafe { WinVerifyTrust(ptr::null_mut(), &mut policy, ptr::from_mut(self.0).cast()) }
    }
}

impl Drop for TrustState<'_> {
    fn drop(&mut self) {
        self.apply(WTD_STATEACTION_CLOSE);
    }
}

/// Inspect the leaf of the primary signer vetted by the Windows file policy.
/// The callback finishes while the provider still owns the chain.
pub(crate) fn with_verified_signer<T>(
    path: &Path,
    pinned: &File,
    flags: WINTRUST_DATA_PROVIDER_FLAGS,
    inspect: impl FnOnce(&CERT_CONTEXT) -> io::Result<T>,
) -> io::Result<T> {
    let path = super::wide_path(path);
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: pinned.as_raw_handle(),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        // Offline client diagnostics and sidecar startup must work with local trust data.
        dwProvFlags: flags | WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut state = TrustState(&mut data);
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    if state.apply(WTD_STATEACTION_VERIFY) != 0 || state.0.hWVTStateData.is_null() {
        return Err(invalid());
    }
    // SAFETY: the successful policy call populated this state. Each helper returns a
    // provider-owned object or NULL. Index zero selects the primary signer and leaf.
    unsafe {
        let provider = WTHelperProvDataFromStateData(state.0.hWVTStateData);
        if provider.is_null() {
            return Err(invalid());
        }
        let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
        if signer.is_null() {
            return Err(invalid());
        }
        let leaf = WTHelperGetProvCertFromChain(signer, 0)
            .as_ref()
            .ok_or_else(invalid)?;
        inspect(leaf.pCert.as_ref().ok_or_else(invalid)?)
    }
}

#[cfg(not(debug_assertions))]
pub(crate) fn authenticode_signer_certificate(path: &Path, opened: &File) -> Option<Vec<u8>> {
    with_verified_signer(path, opened, WTD_SAFER_FLAG, |leaf| {
        if leaf.pbCertEncoded.is_null() || !(1..=1024 * 1024).contains(&leaf.cbCertEncoded) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        // SAFETY: the leaf's encoded DER remains live throughout the callback.
        Ok(
            unsafe { std::slice::from_raw_parts(leaf.pbCertEncoded, leaf.cbCertEncoded as usize) }
                .to_vec(),
        )
    })
    .ok()
}
