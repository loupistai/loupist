use std::path::{Path, PathBuf};

#[cfg(windows)]
use std::fs::File;
#[cfg(any(unix, windows))]
use std::sync::Arc;

use crate::{
    app::CommandError,
    domain::{LoupistProfile, RootFilesystemIdentity},
};

#[cfg(unix)]
use crate::fs::pinned_root::{PinnedLoupistRoot, PinnedRootError};
#[cfg(windows)]
use crate::fs::windows::{filesystem_identity, open_workspace_root};

#[cfg(windows)]
#[derive(Debug)]
struct WindowsPinnedLoupistRoot {
    handle: File,
    identity: RootFilesystemIdentity,
}

#[cfg(windows)]
impl WindowsPinnedLoupistRoot {
    fn open_unbound(path: &Path) -> Result<Self, std::io::Error> {
        let handle = open_workspace_root(path)?;
        let identity = filesystem_identity(&handle)?;
        Ok(Self { handle, identity })
    }

    fn open(path: &Path, expected: &RootFilesystemIdentity) -> Result<Self, std::io::Error> {
        let pinned = Self::open_unbound(path)?;
        if !pinned.identity.matches_binding(expected) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Loupist root filesystem identity changed",
            ));
        }
        Ok(pinned)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct BoundLoupistRoot {
    #[cfg(unix)]
    pinned: Arc<PinnedLoupistRoot>,
    #[cfg(windows)]
    pinned: Arc<WindowsPinnedLoupistRoot>,
    #[cfg(not(unix))]
    path: PathBuf,
}

#[cfg(unix)]
impl std::os::fd::AsFd for BoundLoupistRoot {
    fn as_fd(&self) -> std::os::fd::BorrowedFd<'_> {
        self.pinned.as_fd()
    }
}

impl BoundLoupistRoot {
    pub(crate) fn open_unbound(path: PathBuf) -> Result<Self, CommandError> {
        if !path.is_absolute() {
            return Err(CommandError::invalid(
                "selected Loupist root is not absolute",
            ));
        }
        #[cfg(unix)]
        {
            let pinned = PinnedLoupistRoot::open_unbound(&path).map_err(map_selected_root_error)?;
            Ok(Self {
                pinned: Arc::new(pinned),
            })
        }
        #[cfg(windows)]
        {
            let pinned = WindowsPinnedLoupistRoot::open_unbound(&path).map_err(map_internal)?;
            Ok(Self {
                pinned: Arc::new(pinned),
                path,
            })
        }
        #[cfg(all(not(unix), not(windows)))]
        {
            let metadata = std::fs::symlink_metadata(&path).map_err(map_internal)?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(CommandError::invalid(
                    "selected Loupist root is not a regular directory",
                ));
            }
            Ok(Self { path })
        }
    }

    pub(crate) fn path(&self) -> &Path {
        #[cfg(unix)]
        {
            self.pinned.opened_path()
        }
        #[cfg(not(unix))]
        {
            &self.path
        }
    }

    #[cfg(windows)]
    pub(crate) fn directory_handle(&self) -> &File {
        &self.pinned.handle
    }

    pub(crate) fn clone_directory_file(&self) -> std::io::Result<std::fs::File> {
        #[cfg(unix)]
        {
            use std::os::fd::AsFd;
            rustix::io::fcntl_dupfd_cloexec(self.as_fd(), 3)
                .map(std::fs::File::from)
                .map_err(std::io::Error::from)
        }
        #[cfg(windows)]
        {
            self.pinned.handle.try_clone()
        }
        #[cfg(not(any(unix, windows)))]
        {
            Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "directory handles are unavailable on this platform",
            ))
        }
    }

    pub(crate) fn identity(&self) -> Option<RootFilesystemIdentity> {
        #[cfg(unix)]
        {
            Some(self.pinned.identity().clone())
        }
        #[cfg(windows)]
        {
            Some(self.pinned.identity.clone())
        }
        #[cfg(all(not(unix), not(windows)))]
        {
            None
        }
    }
}

pub(crate) fn profile_workspace(
    profile: &LoupistProfile,
) -> Result<BoundLoupistRoot, CommandError> {
    profile.validate().map_err(map_internal)?;
    let path = PathBuf::from(&profile.workspace_root);
    if !path.is_absolute() {
        return Err(CommandError::internal(
            "stored Loupist root is not absolute",
        ));
    }
    #[cfg(unix)]
    {
        let expected = profile.root_filesystem_identity.as_ref().ok_or_else(|| {
            CommandError::conflict("Loupist root identity is missing; reconnect its folder")
        })?;
        let pinned = PinnedLoupistRoot::open(&path, expected).map_err(map_profile_root_error)?;
        Ok(BoundLoupistRoot {
            pinned: Arc::new(pinned),
        })
    }
    #[cfg(windows)]
    {
        let expected = profile.root_filesystem_identity.as_ref().ok_or_else(|| {
            CommandError::conflict("Loupist root identity is missing; reconnect its folder")
        })?;
        let pinned = WindowsPinnedLoupistRoot::open(&path, expected).map_err(|_| {
            CommandError::conflict("Loupist root moved or was rebound; reconnect its folder")
        })?;
        Ok(BoundLoupistRoot {
            pinned: Arc::new(pinned),
            path,
        })
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        let canonical = path
            .canonicalize()
            .map_err(|_| CommandError::conflict("Loupist root moved; reconnect its folder"))?;
        if canonical != path {
            return Err(CommandError::conflict(
                "Loupist root was rebound; reconnect its folder",
            ));
        }
        let metadata = std::fs::symlink_metadata(&path).map_err(map_internal)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(CommandError::conflict(
                "Loupist root is not the selected directory",
            ));
        }
        Ok(BoundLoupistRoot { path: canonical })
    }
}

fn map_internal(error: impl std::fmt::Display) -> CommandError {
    CommandError::internal(error.to_string())
}

#[cfg(unix)]
fn map_selected_root_error(error: PinnedRootError) -> CommandError {
    match error {
        PinnedRootError::InvalidPath | PinnedRootError::NotDirectory => {
            CommandError::invalid("selected Loupist root is not a regular directory")
        }
        PinnedRootError::IdentityMismatch => {
            CommandError::conflict("Loupist root identity changed; reconnect its folder")
        }
        PinnedRootError::Io(_) => CommandError::invalid(
            "Could not open this folder. Check that it still exists and is readable.",
        ),
    }
}

#[cfg(unix)]
fn map_profile_root_error(error: PinnedRootError) -> CommandError {
    match error {
        PinnedRootError::IdentityMismatch => {
            CommandError::conflict("Loupist root identity changed; reconnect its folder")
        }
        PinnedRootError::InvalidPath | PinnedRootError::NotDirectory | PinnedRootError::Io(_) => {
            CommandError::conflict("Loupist root moved or was rebound; reconnect its folder")
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use crate::fs::workspace_files;

    #[test]
    fn exact_bytes_stays_with_the_bound_root_if_its_path_points_elsewhere() {
        let temporary = tempfile::tempdir().unwrap();
        let admitted = temporary.path().join("admitted");
        let alternate = temporary.path().join("alternate");
        for (directory, bytes) in [(&admitted, b"trusted"), (&alternate, b"outside")] {
            std::fs::create_dir_all(directory.join("reports")).unwrap();
            std::fs::write(directory.join("reports/comparison.xlsx"), bytes).unwrap();
        }
        let mut root = BoundLoupistRoot::open_unbound(admitted.canonicalize().unwrap()).unwrap();
        root.path = alternate.canonicalize().unwrap();
        assert_eq!(
            workspace_files::exact_bytes(&root, "reports/comparison.xlsx", 20).unwrap(),
            b"trusted"
        );
        assert!(workspace_files::list(&root, "reports").is_err());
    }

    #[test]
    fn exact_bytes_rejects_hard_link_aliases_and_alternate_streams() {
        let temporary = tempfile::tempdir().unwrap();
        let admitted = temporary.path().join("admitted");
        std::fs::create_dir(&admitted).unwrap();
        let outside = temporary.path().join("outside.xlsx");
        std::fs::write(&outside, b"outside").unwrap();
        std::fs::hard_link(&outside, admitted.join("aliased.xlsx")).unwrap();
        std::fs::write(admitted.join("comparison.xlsx"), b"ordinary").unwrap();
        std::fs::write(admitted.join("comparison.xlsx:outside.xlsx"), b"stream").unwrap();
        let root = BoundLoupistRoot::open_unbound(admitted.canonicalize().unwrap()).unwrap();
        assert_eq!(
            workspace_files::exact_bytes(&root, "comparison.xlsx", 20).unwrap(),
            b"ordinary"
        );
        assert!(workspace_files::exact_bytes(&root, "aliased.xlsx", 20).is_err());
        assert!(workspace_files::exact_bytes(&root, "comparison.xlsx:outside.xlsx", 20).is_err());
    }

    #[test]
    fn exact_bytes_and_root_binding_reject_windows_reparse_points() {
        use std::os::windows::fs::{symlink_dir, symlink_file};

        let temporary = tempfile::tempdir().unwrap();
        let admitted = temporary.path().join("admitted");
        let outside = temporary.path().join("outside");
        std::fs::create_dir(&admitted).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let report = outside.join("comparison.xlsx");
        std::fs::write(&report, b"outside").unwrap();
        if let Err(error) = symlink_file(&report, admitted.join("comparison.xlsx")) {
            if error.kind() == std::io::ErrorKind::PermissionDenied {
                eprintln!("Windows test host lacks symlink creation privileges");
                return;
            }
            panic!("failed to create a workbook symlink: {error}");
        }
        let directory_link = admitted.join("reports");
        symlink_dir(&outside, &directory_link).unwrap();
        let root = BoundLoupistRoot::open_unbound(admitted.canonicalize().unwrap()).unwrap();
        assert!(workspace_files::exact_bytes(&root, "comparison.xlsx", 20).is_err());
        assert!(workspace_files::exact_bytes(&root, "reports/comparison.xlsx", 20).is_err());
        assert!(BoundLoupistRoot::open_unbound(directory_link).is_err());
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn selected_folder_io_errors_are_actionable_without_raw_os_details() {
        for kind in [
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::InvalidData,
        ] {
            let error = map_selected_root_error(PinnedRootError::Io(std::io::Error::new(
                kind,
                "/Users/private/token=secret",
            )));
            assert_eq!(error.code, "invalid_request");
            assert!(!error.message.contains("private"));
            assert!(error.message.contains("folder"));
        }
        assert_eq!(
            map_selected_root_error(PinnedRootError::IdentityMismatch).code,
            "conflict"
        );
        assert_eq!(
            map_selected_root_error(PinnedRootError::NotDirectory).code,
            "invalid_request"
        );
    }
}
