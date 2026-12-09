//! Filesystem safety: pinned Loupist roots, link-refusing workspace reads, bundled
//! artifact trust and private deletion below the app-data root.

pub(crate) mod artifact_trust;
#[cfg(unix)]
pub(crate) mod filesystem_identity;
pub(crate) mod loupist_root;
#[cfg(unix)]
pub(crate) mod pinned_root;
pub(crate) mod secure_delete;
#[cfg(windows)]
pub(crate) mod windows;
pub(crate) mod workspace_document;
pub(crate) mod workspace_files;

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsEntryPolicy {
    /// App-private files, runtime bundles, and staging roots: forbid every
    /// reparse point (including Cloud Files placeholders) and offline files.
    StrictNoReparse,
    /// Traversing an already-pinned ancestor directory to reach a local child:
    /// permits non-surrogate Cloud Files folders (OneDrive KFM `Documents`/`Desktop`)
    /// when not marked offline or recall-on-data-access.
    WorkspaceTraverseDirectory,
    /// Operations promising local-only directory listing or file I/O: requires
    /// full local availability (no offline, recall-on-open, recall-on-data-access,
    /// partial/invalid Cloud Files states, or surrogate reparse points).
    WorkspaceLocalAccess,
}

#[cfg(any(windows, test))]
pub(crate) fn is_cloud_reparse_tag(reparse_tag: u32) -> bool {
    const IO_REPARSE_TAG_NAME_SURROGATE: u32 = 0x2000_0000;
    const IO_REPARSE_TAG_CLOUD_MASK: u32 = 0xFFFF_0FFF;
    const IO_REPARSE_TAG_CLOUD_BASE: u32 = 0x9000_001A;

    (reparse_tag & IO_REPARSE_TAG_NAME_SURROGATE) == 0
        && (reparse_tag & IO_REPARSE_TAG_CLOUD_MASK) == IO_REPARSE_TAG_CLOUD_BASE
}

/// Evaluates whether a Windows file or directory's attributes, optional reparse
/// tag, and optional `CfGetPlaceholderStateFrom*` state satisfy `policy`.
#[cfg(any(windows, test))]
pub(crate) fn is_allowed_windows_entry(
    policy: WindowsEntryPolicy,
    attrs: u32,
    reparse_tag: Option<u32>,
    cloud_state: Option<u32>,
) -> bool {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
    const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    const LOCAL_UNAVAILABLE: u32 = FILE_ATTRIBUTE_OFFLINE
        | FILE_ATTRIBUTE_RECALL_ON_OPEN
        | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;
    const CF_PLACEHOLDER_STATE_PARTIAL: u32 = 16;
    const CF_PLACEHOLDER_STATE_PARTIALLY_ON_DISK: u32 = 32;
    const CF_PLACEHOLDER_STATE_INVALID: u32 = 0xFFFF_FFFF;

    match policy {
        WindowsEntryPolicy::StrictNoReparse => {
            (attrs & (FILE_ATTRIBUTE_REPARSE_POINT | LOCAL_UNAVAILABLE)) == 0
                && reparse_tag.is_none()
        }
        WindowsEntryPolicy::WorkspaceTraverseDirectory => {
            if (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
                return false;
            }
            if (attrs & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)) != 0 {
                return false;
            }
            if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || reparse_tag.is_some() {
                if !reparse_tag.is_some_and(is_cloud_reparse_tag) {
                    return false;
                }
                if cloud_state == Some(CF_PLACEHOLDER_STATE_INVALID) {
                    return false;
                }
            }
            true
        }
        WindowsEntryPolicy::WorkspaceLocalAccess => {
            if (attrs & LOCAL_UNAVAILABLE) != 0 {
                return false;
            }
            if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || reparse_tag.is_some() {
                if !reparse_tag.is_some_and(is_cloud_reparse_tag) {
                    return false;
                }
                if let Some(state) = cloud_state {
                    if state == CF_PLACEHOLDER_STATE_INVALID
                        || (state
                            & (CF_PLACEHOLDER_STATE_PARTIAL
                                | CF_PLACEHOLDER_STATE_PARTIALLY_ON_DISK))
                            != 0
                    {
                        return false;
                    }
                }
            }
            true
        }
    }
}

#[cfg(any(windows, test))]
pub(crate) const WINDOWS_DIR_INFO_HEADER_LEN: usize = 104;
#[cfg(any(windows, test))]
pub(crate) const WINDOWS_DIR_LOCAL_UNAVAILABLE_ATTRS: u32 = 0x0000_1000 | 0x0004_0000 | 0x0040_0000;

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ParsedWindowsDirEntry<'a> {
    pub(crate) next_entry_offset: u32,
    pub(crate) file_attributes: u32,
    pub(crate) ea_size: u32,
    pub(crate) file_id: u64,
    pub(crate) name_utf16_bytes: &'a [u8],
}

#[cfg(any(windows, test))]
fn read_le_u32(slice: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(slice[offset..offset + 4].try_into().unwrap())
}

#[cfg(any(windows, test))]
fn read_le_i64(slice: &[u8], offset: usize) -> i64 {
    i64::from_le_bytes(slice[offset..offset + 8].try_into().unwrap())
}

#[cfg(any(windows, test))]
pub(crate) fn parse_file_id_both_dir_entry(
    bytes: &[u8],
    offset: usize,
    written: usize,
) -> std::io::Result<ParsedWindowsDirEntry<'_>> {
    use std::io;

    if written > bytes.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "directory entry length exceeds backing buffer",
        ));
    }
    let Some(record_end) = offset.checked_add(WINDOWS_DIR_INFO_HEADER_LEN) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "directory entry header overflows buffer",
        ));
    };
    if record_end > written {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "truncated directory entry header",
        ));
    }
    let header = &bytes[offset..record_end];
    let next_entry_offset = read_le_u32(header, 0);
    let file_attributes = read_le_u32(header, 56);
    let name_bytes = read_le_u32(header, 60) as usize;
    let ea_size = read_le_u32(header, 64);
    let file_id = read_le_i64(header, 96) as u64;
    if !name_bytes.is_multiple_of(2) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "directory entry name has odd byte length",
        ));
    }
    let Some(name_end) = record_end.checked_add(name_bytes) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "directory entry name overflows buffer",
        ));
    };
    if name_end > written {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "truncated directory entry name",
        ));
    }
    if next_entry_offset != 0 {
        let step = next_entry_offset as usize;
        let Some(next) = offset.checked_add(step) else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "directory entry next offset overflows buffer",
            ));
        };
        if step < WINDOWS_DIR_INFO_HEADER_LEN || next > written {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "directory entry next offset out of bounds",
            ));
        }
    }
    Ok(ParsedWindowsDirEntry {
        next_entry_offset,
        file_attributes,
        ea_size,
        file_id,
        name_utf16_bytes: &bytes[record_end..name_end],
    })
}

#[cfg(any(windows, test))]
fn utf16_name_matches(raw_le_bytes: &[u8], expected: &[u16], case_sensitive: bool) -> bool {
    let units = raw_le_bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]));
    if case_sensitive {
        return units.eq(expected.iter().copied());
    }
    let fold = |iter: Box<dyn Iterator<Item = u16> + '_>| -> Vec<Result<char, u16>> {
        std::char::decode_utf16(iter)
            .flat_map(|res| match res {
                Ok(ch) => ch.to_lowercase().map(Ok).collect::<Vec<_>>(),
                Err(err) => vec![Err(err.unpaired_surrogate())],
            })
            .collect()
    };
    fold(Box::new(units)) == fold(Box::new(expected.iter().copied()))
}

#[cfg(any(windows, test))]
pub(crate) fn verify_windows_dir_entry_allows_local(
    bytes: &[u8],
    written: usize,
    expected_file_id: u64,
    expected_name_utf16: &[u16],
    case_sensitive: bool,
) -> std::io::Result<Option<bool>> {
    let mut offset = 0usize;
    loop {
        let entry = parse_file_id_both_dir_entry(bytes, offset, written)?;
        if entry.file_id == expected_file_id
            && utf16_name_matches(entry.name_utf16_bytes, expected_name_utf16, case_sensitive)
        {
            return Ok(Some(
                (entry.file_attributes & WINDOWS_DIR_LOCAL_UNAVAILABLE_ATTRS) == 0,
            ));
        }
        if entry.next_entry_offset == 0 {
            return Ok(None);
        }
        offset += entry.next_entry_offset as usize;
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_allowed_windows_entry, is_cloud_reparse_tag, verify_windows_dir_entry_allows_local,
        WindowsEntryPolicy, WINDOWS_DIR_INFO_HEADER_LEN,
    };

    #[test]
    fn cloud_reparse_policy_separates_traversal_local_access_and_strict_no_reparse() {
        const DIR: u32 = 0x0000_0010;
        const REPARSE: u32 = 0x0000_0400;
        const OFFLINE: u32 = 0x0000_1000;
        const RECALL_OPEN: u32 = 0x0004_0000;
        const PINNED: u32 = 0x0008_0000;
        const RECALL_DATA: u32 = 0x0040_0000;
        const IN_SYNC: u32 = 9; // PLACEHOLDER | IN_SYNC
        const PARTIAL: u32 = 17; // PLACEHOLDER | PARTIAL
        const PARTIALLY_ON_DISK: u32 = 49; // PLACEHOLDER | PARTIAL | PARTIALLY_ON_DISK
        const INVALID: u32 = 0xFFFF_FFFF;

        assert!(is_cloud_reparse_tag(0x9000_001A));
        assert!(is_cloud_reparse_tag(0x9000_F01A));
        assert!(!is_cloud_reparse_tag(0xA000_000C)); // symlink
        assert!(!is_cloud_reparse_tag(0xA000_0003)); // mount point / junction
        assert!(!is_cloud_reparse_tag(0x8000_001B)); // AppExecLink

        // StrictNoReparse rejects every reparse tag and every offline/recall bit.
        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::StrictNoReparse,
            0x80,
            None,
            None,
        ));
        assert!(!is_allowed_windows_entry(
            WindowsEntryPolicy::StrictNoReparse,
            DIR | REPARSE,
            Some(0x9000_001A),
            Some(IN_SYNC),
        ));
        assert!(!is_allowed_windows_entry(
            WindowsEntryPolicy::StrictNoReparse,
            OFFLINE,
            None,
            None,
        ));

        // WorkspaceTraverseDirectory admits hydrated or recall-on-open OneDrive KFM folders,
        // while rejecting offline/recall-on-data-access directories and surrogate links.
        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            DIR | REPARSE,
            Some(0x9000_001A),
            Some(IN_SYNC),
        ));
        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            DIR | REPARSE | RECALL_OPEN,
            Some(0x9000_F01A),
            Some(IN_SYNC),
        ));
        assert!(!is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            DIR | REPARSE | OFFLINE,
            Some(0x9000_101A),
            None,
        ));
        assert!(!is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            DIR | REPARSE | RECALL_DATA,
            Some(0x9000_F01A),
            None,
        ));
        assert!(!is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            DIR | REPARSE,
            Some(0x9000_001A),
            Some(INVALID),
        ));
        assert!(!is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            DIR | REPARSE,
            Some(0xA000_000C),
            None,
        ));

        // WorkspaceLocalAccess rejects offline/recall/partial states across BOTH reparse
        // and non-reparse files/directories, allowing only fully locally available items.
        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceLocalAccess,
            REPARSE | PINNED,
            Some(0x9000_101A),
            Some(IN_SYNC),
        ));
        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceLocalAccess,
            DIR | REPARSE | PINNED,
            Some(0x9000_001A),
            Some(IN_SYNC),
        ));
        for blocked in [
            OFFLINE,
            RECALL_OPEN,
            RECALL_DATA,
            REPARSE | OFFLINE,
            REPARSE | RECALL_OPEN,
            REPARSE | RECALL_DATA,
            DIR | OFFLINE,
            DIR | REPARSE | RECALL_OPEN,
            DIR | REPARSE | RECALL_DATA,
        ] {
            let tag = (blocked & REPARSE != 0).then_some(0x9000_101A);
            assert!(
                !is_allowed_windows_entry(
                    WindowsEntryPolicy::WorkspaceLocalAccess,
                    blocked,
                    tag,
                    Some(IN_SYNC),
                ),
                "expected blocked attrs {blocked:#x}"
            );
        }
        for bad_state in [PARTIAL, PARTIALLY_ON_DISK, INVALID] {
            assert!(!is_allowed_windows_entry(
                WindowsEntryPolicy::WorkspaceLocalAccess,
                REPARSE | PINNED,
                Some(0x9000_101A),
                Some(bad_state),
            ));
            assert!(!is_allowed_windows_entry(
                WindowsEntryPolicy::WorkspaceLocalAccess,
                DIR | REPARSE | PINNED,
                Some(0x9000_001A),
                Some(bad_state),
            ));
        }
    }

    #[test]
    fn windows_dir_entry_verifier_validates_bounds_identity_utf16_name_and_siblings() {
        fn build_record(next_entry_offset: u32, attrs: u32, file_id: u64, name: &[u16]) -> Vec<u8> {
            let name_bytes = (name.len() * 2) as u32;
            let raw_len = WINDOWS_DIR_INFO_HEADER_LEN + name_bytes as usize;
            let total_len = if next_entry_offset == 0 {
                raw_len
            } else {
                next_entry_offset as usize
            };
            let mut buf = vec![0u8; total_len];
            buf[0..4].copy_from_slice(&next_entry_offset.to_le_bytes());
            buf[56..60].copy_from_slice(&attrs.to_le_bytes());
            buf[60..64].copy_from_slice(&name_bytes.to_le_bytes());
            buf[96..104].copy_from_slice(&(file_id as i64).to_le_bytes());
            for (i, unit) in name.iter().enumerate() {
                buf[WINDOWS_DIR_INFO_HEADER_LEN + i * 2..WINDOWS_DIR_INFO_HEADER_LEN + i * 2 + 2]
                    .copy_from_slice(&unit.to_le_bytes());
            }
            buf
        }

        let name: Vec<u16> = "Reports".encode_utf16().collect();
        let lower: Vec<u16> = "reports".encode_utf16().collect();
        let other: Vec<u16> = "Other".encode_utf16().collect();
        let rec = build_record(0, 0x10, 42, &name);

        // Truncated header or truncated name must fail closed with InvalidData.
        assert!(verify_windows_dir_entry_allows_local(&rec, 64, 42, &name, false).is_err());
        assert!(verify_windows_dir_entry_allows_local(
            &rec,
            WINDOWS_DIR_INFO_HEADER_LEN + 4,
            42,
            &name,
            false
        )
        .is_err());

        // Mismatched FileId or mismatched UTF-16 name must not accept the entry.
        assert_eq!(
            verify_windows_dir_entry_allows_local(&rec, rec.len(), 99, &name, false).unwrap(),
            None
        );
        assert_eq!(
            verify_windows_dir_entry_allows_local(&rec, rec.len(), 42, &other, false).unwrap(),
            None
        );

        // Case-insensitive matches `reports` while case-sensitive rejects it.
        assert_eq!(
            verify_windows_dir_entry_allows_local(&rec, rec.len(), 42, &lower, false).unwrap(),
            Some(true)
        );
        assert_eq!(
            verify_windows_dir_entry_allows_local(&rec, rec.len(), 42, &lower, true).unwrap(),
            None
        );

        // Bidirectional consecutive sibling records: `[blocked, allowed]` and `[allowed, blocked]`.
        const OFFLINE: u32 = 0x0000_1000;
        let stride = 128u32;
        let mut seq1 = build_record(stride, 0x10 | OFFLINE, 10, &other);
        seq1.extend(build_record(0, 0x10, 42, &name));
        assert_eq!(
            verify_windows_dir_entry_allows_local(&seq1, seq1.len(), 42, &name, false).unwrap(),
            Some(true)
        );
        assert_eq!(
            verify_windows_dir_entry_allows_local(&seq1, seq1.len(), 10, &other, false).unwrap(),
            Some(false)
        );

        let mut seq2 = build_record(stride, 0x10, 42, &name);
        seq2.extend(build_record(0, 0x10 | OFFLINE, 10, &other));
        assert_eq!(
            verify_windows_dir_entry_allows_local(&seq2, seq2.len(), 42, &name, false).unwrap(),
            Some(true)
        );
        assert_eq!(
            verify_windows_dir_entry_allows_local(&seq2, seq2.len(), 10, &other, false).unwrap(),
            Some(false)
        );
    }

    #[test]
    fn private_attachment_pinning_rejects_cloud_tagged_intermediate_with_ordinary_leaf() {
        const DIR: u32 = 0x0000_0010;
        const REPARSE: u32 = 0x0000_0400;
        const IN_SYNC: u32 = 0x0000_0008;

        // Intermediate directory under app-data uses a non-surrogate Cloud Files tag;
        // leaf chat directory is an ordinary directory. Workspace traverse permits the
        // intermediate folder, whereas private pinning (StrictNoReparse on every component)
        // must reject the path.
        let chain = [
            (DIR, None, None),
            (DIR | REPARSE, Some(0x9000_001A), Some(IN_SYNC)),
            (DIR, None, None),
        ];

        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::WorkspaceTraverseDirectory,
            chain[1].0,
            chain[1].1,
            chain[1].2,
        ));
        assert!(is_allowed_windows_entry(
            WindowsEntryPolicy::StrictNoReparse,
            chain[2].0,
            chain[2].1,
            chain[2].2,
        ));
        assert!(!chain.iter().all(|&(attrs, tag, state)| {
            is_allowed_windows_entry(WindowsEntryPolicy::StrictNoReparse, attrs, tag, state)
        }));
    }
}
