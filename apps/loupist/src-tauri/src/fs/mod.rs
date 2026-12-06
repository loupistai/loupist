//! Filesystem safety: pinned Loupist roots, link-refusing workspace reads, bundled
//! artifact trust and private deletion below the app-data root.

pub(crate) mod artifact_trust;
#[cfg(unix)]
pub(crate) mod filesystem_identity;
pub(crate) mod loupist_root;
pub(crate) mod pinned_root;
pub(crate) mod secure_delete;
#[cfg(windows)]
pub(crate) mod windows;
pub(crate) mod workspace_document;
pub(crate) mod workspace_files;

/// Returns whether a Windows reparse tag and attributes denote a safe Windows
/// Cloud Files placeholder (such as OneDrive Known Folder Move directories or
/// hydrated files), rather than a symlink, junction, mount point, AppExecLink,
/// or dehydrated stub requiring network recall on read.
#[cfg(any(windows, test))]
pub(crate) fn is_allowed_cloud_reparse(attrs: u32, reparse_tag: u32) -> bool {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
    const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    const IO_REPARSE_TAG_NAME_SURROGATE: u32 = 0x2000_0000;
    const IO_REPARSE_TAG_CLOUD_MASK: u32 = 0xFFFF_0FFF;
    const IO_REPARSE_TAG_CLOUD_BASE: u32 = 0x9000_001A;

    if (reparse_tag & IO_REPARSE_TAG_NAME_SURROGATE) != 0 {
        return false;
    }
    if (reparse_tag & IO_REPARSE_TAG_CLOUD_MASK) != IO_REPARSE_TAG_CLOUD_BASE {
        return false;
    }
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        // Hydrated or partially enumerated OneDrive folders (`Documents`, `Desktop`)
        // carry cloud reparse tags without traversing to foreign locations.
        return true;
    }
    // Reject dehydrated cloud file placeholders so opens never trigger silent recalls.
    attrs
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
        == 0
}

#[cfg(test)]
mod tests {
    use super::is_allowed_cloud_reparse;

    #[test]
    fn cloud_reparse_policy_allows_onedrive_folders_and_hydrated_files_only() {
        const DIR: u32 = 0x0000_0010;
        const REPARSE: u32 = 0x0000_0400;
        const PINNED: u32 = 0x0008_0000;
        const OFFLINE: u32 = 0x0000_1000;
        const RECALL_OPEN: u32 = 0x0004_0000;
        const RECALL_DATA: u32 = 0x0040_0000;

        // OneDrive Known Folder Move directories (including IO_REPARSE_TAG_CLOUD_F)
        assert!(is_allowed_cloud_reparse(DIR | REPARSE, 0x9000_001A));
        assert!(is_allowed_cloud_reparse(
            DIR | REPARSE | RECALL_DATA,
            0x9000_F01A
        ));
        // Hydrated file inside OneDrive
        assert!(is_allowed_cloud_reparse(REPARSE | PINNED, 0x9000_101A));
        // Dehydrated cloud-only stubs must be rejected
        assert!(!is_allowed_cloud_reparse(REPARSE | OFFLINE, 0x9000_101A));
        assert!(!is_allowed_cloud_reparse(
            REPARSE | RECALL_OPEN,
            0x9000_101A
        ));
        assert!(!is_allowed_cloud_reparse(
            REPARSE | RECALL_DATA,
            0x9000_101A
        ));
        // Symlinks, junctions, mount points, AppExecLinks must ALWAYS be rejected
        assert!(!is_allowed_cloud_reparse(DIR | REPARSE, 0xA000_000C)); // IO_REPARSE_TAG_SYMLINK
        assert!(!is_allowed_cloud_reparse(DIR | REPARSE, 0xA000_0003)); // IO_REPARSE_TAG_MOUNT_POINT
        assert!(!is_allowed_cloud_reparse(REPARSE, 0x8000_001B)); // IO_REPARSE_TAG_APPEXECLINK
        assert!(!is_allowed_cloud_reparse(REPARSE, 0x0000_0000));
    }
}
