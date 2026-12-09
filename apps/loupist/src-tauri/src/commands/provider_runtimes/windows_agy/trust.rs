use super::{invalid, matches_google_signer, verify_pe, RelativeName};
use crate::fs::windows::authenticode::with_verified_signer;
use std::{
    ffi::{c_void, CStr},
    fs::File,
    io,
    mem::size_of,
    path::Path,
    ptr, slice,
};
use windows_sys::Win32::Security::{
    Cryptography::*,
    WinTrust::{WTD_DISABLE_MD2_MD4, WTD_REVOCATION_CHECK_NONE},
};

pub(in crate::commands::provider_runtimes) fn verify(
    path: &Path,
    pinned: &mut File,
) -> io::Result<()> {
    verify_pe(pinned, std::env::consts::ARCH)?;
    std::io::Seek::rewind(pinned)?;
    let canonical = path.canonicalize()?;
    with_verified_signer(
        &canonical,
        pinned,
        WTD_DISABLE_MD2_MD4 | WTD_REVOCATION_CHECK_NONE,
        |leaf| {
            if matches_google_signer(&subject_rdns(leaf)?, &enhanced_usages(leaf)?) {
                Ok(())
            } else {
                Err(invalid())
            }
        },
    )
}

/// Crypt32's two-call APIs write a header and its pointed-to data into the same
/// caller-owned, pointer-aligned buffer. Keep it alive until decoding finishes.
fn crypto_buffer(
    mut fill: impl FnMut(*mut c_void, &mut u32) -> i32,
    header: usize,
) -> io::Result<Vec<usize>> {
    let mut size = 0;
    if fill(ptr::null_mut(), &mut size) == 0 || !(header..=1024 * 1024).contains(&(size as usize)) {
        return Err(invalid());
    }
    let mut storage = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    if fill(storage.as_mut_ptr().cast(), &mut size) == 0 || (size as usize) < header {
        return Err(invalid());
    }
    Ok(storage)
}

fn subject_rdns(leaf: &CERT_CONTEXT) -> io::Result<Vec<RelativeName>> {
    // SAFETY: WinTrust retains this certificate and its information for the callback.
    let info = unsafe { leaf.pCertInfo.as_ref() }.ok_or_else(invalid)?;
    let storage = crypto_buffer(
        |buffer, size| unsafe {
            CryptDecodeObjectEx(
                X509_ASN_ENCODING,
                X509_UNICODE_NAME,
                info.Subject.pbData,
                info.Subject.cbData,
                0,
                ptr::null(),
                buffer,
                size,
            )
        },
        size_of::<CERT_NAME_INFO>(),
    )?;
    // SAFETY: successful X509_UNICODE_NAME decoding populated the counted RDN/attribute
    // arrays, OID strings, and values in storage. cbData excludes the UTF-16 terminator.
    unsafe {
        let name = &*storage.as_ptr().cast::<CERT_NAME_INFO>();
        if name.cRDN == 0 || name.rgRDN.is_null() {
            return Err(invalid());
        }
        let mut subject = Vec::new();
        for rdn in slice::from_raw_parts(name.rgRDN, name.cRDN as usize) {
            if rdn.cRDNAttr != 1 || rdn.rgRDNAttr.is_null() {
                return Err(invalid());
            }
            let attr = &*rdn.rgRDNAttr;
            if attr.pszObjId.is_null() {
                return Err(invalid());
            }
            let oid = CStr::from_ptr(attr.pszObjId.cast())
                .to_str()
                .map_err(|_| invalid())?;
            if !super::PUBLISHER
                .iter()
                .any(|(required, _)| *required == oid)
            {
                continue;
            }
            // CertFindRDNAttr returns the first occurrence. Every required attribute
            // must resolve back to this exact entry, including on repeated OIDs.
            if CertFindRDNAttr(attr.pszObjId, name) != rdn.rgRDNAttr {
                return Err(invalid());
            }
            if matches!(
                attr.dwValueType as CERT_RDN_ATTR_VALUE_TYPE,
                CERT_RDN_OCTET_STRING | CERT_RDN_ENCODED_BLOB
            ) || attr.Value.pbData.is_null()
                || !attr.Value.cbData.is_multiple_of(2)
            {
                return Err(invalid());
            }
            let units = slice::from_raw_parts(
                attr.Value.pbData.cast::<u16>(),
                attr.Value.cbData as usize / 2,
            );
            let value = String::from_utf16(units).map_err(|_| invalid())?;
            subject.push(vec![(oid.to_owned(), value)]);
        }
        Ok(subject)
    }
}

fn enhanced_usages(leaf: &CERT_CONTEXT) -> io::Result<Vec<String>> {
    // Read only the signed leaf extension. A certificate-store property cannot add this usage.
    let storage = crypto_buffer(
        |buffer, size| unsafe {
            CertGetEnhancedKeyUsage(
                leaf,
                CERT_FIND_EXT_ONLY_ENHKEY_USAGE_FLAG,
                buffer.cast(),
                size,
            )
        },
        size_of::<CTL_USAGE>(),
    )?;
    // SAFETY: Crypt32 populated the counted array and its NUL-terminated OIDs in storage.
    unsafe {
        let usage = &*storage.as_ptr().cast::<CTL_USAGE>();
        if usage.cUsageIdentifier == 0 || usage.rgpszUsageIdentifier.is_null() {
            return Err(invalid());
        }
        slice::from_raw_parts(usage.rgpszUsageIdentifier, usage.cUsageIdentifier as usize)
            .iter()
            .map(|oid| {
                if oid.is_null() {
                    return Err(invalid());
                }
                CStr::from_ptr((*oid).cast())
                    .to_str()
                    .map(str::to_owned)
                    .map_err(|_| invalid())
            })
            .collect()
    }
}
