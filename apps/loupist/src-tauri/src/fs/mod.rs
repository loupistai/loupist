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

#[cfg(test)]
mod tests {
    use super::{is_allowed_windows_entry, is_cloud_reparse_tag, WindowsEntryPolicy};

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
}
