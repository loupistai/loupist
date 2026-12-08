use std::{
    fs,
    path::{Component, Path, PathBuf},
};

#[cfg(unix)]
use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

#[cfg(unix)]
use rustix::{
    fd::OwnedFd,
    fs::{
        chmodat, fchmod, fstat, fsync, mkdirat, open, openat, renameat_with, statat, unlinkat,
        AtFlags, Dir, FileType, Mode, OFlags, RenameFlags,
    },
    io::fcntl_dupfd_cloexec,
};

use crate::{app::CommandError, domain::RootFilesystemIdentity};

/// A retained capability for destructive operations below the app-data root.
///
/// Callers pass validated relative paths only. Unix operations descend from the
/// retained root descriptor with `openat(O_NOFOLLOW)`; Windows retains the root
/// and every ancestor without delete sharing before using a pathname API. This
/// keeps deletion independent from mutable ancestors of the app-data pathname.
#[derive(Debug)]
pub struct SecureDeletionRoot {
    path: PathBuf,
    #[cfg(unix)]
    descriptor: OwnedFd,
    #[cfg(unix)]
    device: u64,
    #[cfg(windows)]
    _handle: fs::File,
}

#[derive(Debug)]
pub struct PrivateDirectoryGuard {
    file: fs::File,
    #[cfg(windows)]
    _ancestors: Vec<fs::File>,
}

impl PrivateDirectoryGuard {
    pub fn file(&self) -> &fs::File {
        &self.file
    }

    pub fn try_clone_file(&self) -> Result<fs::File, CommandError> {
        self.file.try_clone().map_err(map_io)
    }

    #[cfg(windows)]
    pub(crate) fn clone_ancestor_files(&self) -> Result<Vec<fs::File>, CommandError> {
        self._ancestors
            .iter()
            .map(|file| file.try_clone().map_err(map_io))
            .collect()
    }

    pub fn identity(&self) -> Result<RootFilesystemIdentity, CommandError> {
        #[cfg(unix)]
        {
            crate::fs::filesystem_identity::of_file(&self.file).map_err(map_io)
        }
        #[cfg(windows)]
        {
            crate::fs::windows::filesystem_identity(&self.file).map_err(map_io)
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "private directory identity is unsupported on this platform",
        ))
    }

    /// Publish one complete private file without following an existing leaf.
    /// The retained directory anchors Unix I/O and prevents Windows renames.
    pub(crate) fn write_atomic(
        &self,
        path: &Path,
        name: &str,
        bytes: &[u8],
        durable: bool,
    ) -> Result<(), CommandError> {
        use std::io::Write;

        if name.is_empty()
            || Path::new(name).components().count() != 1
            || !matches!(
                Path::new(name).components().next(),
                Some(Component::Normal(_))
            )
            || name.contains(['\\', ':', '\0'])
        {
            return Err(CommandError::internal("private file name is invalid"));
        }
        #[cfg(unix)]
        {
            let temporary = format!(".{}.tmp", uuid::Uuid::new_v4().simple());
            let fd = openat(
                self.file(),
                temporary.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(map_rustix)?;
            let result = (|| {
                let mut file = fs::File::from(fd);
                file.write_all(bytes).map_err(map_io)?;
                if durable {
                    file.sync_all().map_err(map_io)?;
                }
                rustix::fs::renameat(self.file(), temporary.as_str(), self.file(), name)
                    .map_err(map_rustix)?;
                if durable {
                    self.file().sync_all().map_err(map_io)?;
                }
                Ok(())
            })();
            if result.is_err() {
                let _ = unlinkat(self.file(), temporary.as_str(), AtFlags::empty());
            }
            let _ = path;
            result
        }
        #[cfg(windows)]
        {
            use crate::fs::windows::{
                mark_delete_on_close, open_child_no_reparse, rename_child_replace,
            };
            use std::ffi::OsStr;
            use windows_sys::Win32::Storage::FileSystem::{
                DELETE, FILE_GENERIC_WRITE, FILE_SHARE_READ,
            };
            const FILE_CREATE: u32 = 2;
            const FILE_NON_DIRECTORY_FILE: u32 = 0x40;

            let _ = path;
            let temporary = format!(".{}.tmp", uuid::Uuid::new_v4().simple());
            // SAFETY: create one new ordinary file beneath the held directory.
            // DELETE permits publication or cleanup through this exact handle.
            let mut file = unsafe {
                open_child_no_reparse(
                    self.file(),
                    OsStr::new(&temporary),
                    FILE_GENERIC_WRITE | DELETE,
                    FILE_SHARE_READ,
                    FILE_CREATE,
                    FILE_NON_DIRECTORY_FILE,
                    None,
                )
            }
            .map_err(map_io)?;
            let result = (|| {
                file.write_all(bytes)?;
                if durable {
                    file.sync_all()?;
                }
                rename_child_replace(&file, self.file(), OsStr::new(name))
            })();
            if result.is_err() {
                let _ = mark_delete_on_close(&file);
            }
            result.map_err(map_io)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let mut file = tempfile::NamedTempFile::new_in(path).map_err(map_io)?;
            file.write_all(bytes).map_err(map_io)?;
            if durable {
                file.as_file().sync_all().map_err(map_io)?;
            }
            file.into_temp_path()
                .persist(path.join(name))
                .map_err(|error| map_io(error.error))?;
            Ok(())
        }
    }
}

impl SecureDeletionRoot {
    pub fn open(path: &Path) -> Result<Self, CommandError> {
        validate_absolute_path(path)?;
        #[cfg(unix)]
        {
            let descriptor = open_absolute_directory_unix(path)?;
            let metadata = fstat(&descriptor).map_err(map_rustix)?;
            if FileType::from_raw_mode(metadata.st_mode) != FileType::Directory {
                return Err(CommandError::internal(
                    "app data deletion root is not a directory",
                ));
            }
            Ok(Self {
                path: path.to_path_buf(),
                descriptor,
                device: metadata.st_dev as u64,
            })
        }
        #[cfg(windows)]
        {
            let handle = crate::fs::windows::open_private_directory_root(path).map_err(map_io)?;
            Ok(Self {
                path: path.to_path_buf(),
                _handle: handle,
            })
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "secure deletion is unsupported on this platform",
        ))
    }

    pub fn absolute_path(&self, relative: &Path) -> Result<PathBuf, CommandError> {
        validate_relative_path(relative)?;
        Ok(self.path.join(relative))
    }

    pub fn ensure_private_subdirectory(
        &self,
        relative: &Path,
    ) -> Result<PrivateDirectoryGuard, CommandError> {
        self.open_private_subdirectory_inner(relative, true)
    }

    pub fn open_private_subdirectory(
        &self,
        relative: &Path,
    ) -> Result<PrivateDirectoryGuard, CommandError> {
        self.open_private_subdirectory_inner(relative, false)
    }

    fn open_private_subdirectory_inner(
        &self,
        relative: &Path,
        create: bool,
    ) -> Result<PrivateDirectoryGuard, CommandError> {
        validate_relative_path(relative)?;
        #[cfg(unix)]
        {
            use rustix::io::Errno;

            let mut directory = fcntl_dupfd_cloexec(&self.descriptor, 3).map_err(map_rustix)?;
            for component in relative.components() {
                let Component::Normal(name) = component else {
                    return Err(CommandError::internal(
                        "private directory contains a non-ordinary component",
                    ));
                };
                directory = match openat(&directory, name, directory_flags_unix(), Mode::empty()) {
                    Ok(next) => next,
                    Err(Errno::NOENT) if create => {
                        match mkdirat(&directory, name, Mode::from_raw_mode(0o700)) {
                            Ok(()) | Err(Errno::EXIST) => {}
                            Err(error) => return Err(map_rustix(error)),
                        }
                        openat(&directory, name, directory_flags_unix(), Mode::empty())
                            .map_err(map_rustix)?
                    }
                    Err(error) => return Err(map_rustix(error)),
                };
                let metadata = fstat(&directory).map_err(map_rustix)?;
                if FileType::from_raw_mode(metadata.st_mode) != FileType::Directory
                    || metadata.st_dev as u64 != self.device
                {
                    return Err(CommandError::internal(
                        "private directory crosses an untrusted filesystem boundary",
                    ));
                }
                fchmod(&directory, Mode::from_raw_mode(0o700)).map_err(map_rustix)?;
            }
            Ok(PrivateDirectoryGuard {
                file: fs::File::from(directory),
            })
        }
        #[cfg(windows)]
        {
            let mut ancestors = Vec::new();
            let mut path = self.path.clone();
            for component in relative.components() {
                path.push(component.as_os_str());
                match crate::fs::windows::open_directory_no_reparse(&path) {
                    Ok(handle) => ancestors.push(handle),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound && create => {
                        fs::create_dir(&path).map_err(map_io)?;
                        ancestors.push(
                            crate::fs::windows::open_directory_no_reparse(&path).map_err(map_io)?,
                        );
                    }
                    Err(error) => return Err(map_io(error)),
                }
            }
            let file = ancestors
                .last()
                .ok_or_else(|| CommandError::internal("private directory is empty"))?
                .try_clone()
                .map_err(map_io)?;
            Ok(PrivateDirectoryGuard {
                file,
                _ancestors: ancestors,
            })
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "private directory pinning is unsupported on this platform",
        ))
    }

    pub fn rename_sibling_expected(
        &self,
        source: &Path,
        destination: &Path,
        expected: Option<&RootFilesystemIdentity>,
    ) -> Result<bool, CommandError> {
        validate_relative_path(source)?;
        validate_relative_path(destination)?;
        if source.parent() != destination.parent() {
            return Err(CommandError::internal(
                "deletion rename must stay in one pinned parent",
            ));
        }
        #[cfg(unix)]
        let source_name = source
            .file_name()
            .ok_or_else(|| CommandError::internal("deletion source has no name"))?;
        #[cfg(unix)]
        let destination_name = destination
            .file_name()
            .ok_or_else(|| CommandError::internal("deletion destination has no name"))?;

        #[cfg(unix)]
        {
            use rustix::io::Errno;

            let Some(parent) = self.open_parent_unix(source)? else {
                return Ok(false);
            };
            let _source_guard = match expected {
                Some(expected) => {
                    match open_expected_directory_unix(&parent, source_name, self.device, expected)?
                    {
                        Some(guard) => Some(guard),
                        None => return Ok(false),
                    }
                }
                None => None,
            };
            match renameat_with(
                &parent,
                source_name,
                &parent,
                destination_name,
                RenameFlags::NOREPLACE,
            ) {
                Ok(()) => {
                    if let Some(expected) = expected {
                        verify_identity_unix(&parent, destination_name, expected)?;
                    }
                    fsync(&parent).map_err(map_rustix)?;
                    Ok(true)
                }
                Err(Errno::NOENT) => Ok(false),
                Err(error) => Err(map_rustix(error)),
            }
        }
        #[cfg(windows)]
        {
            let source = self.absolute_path(source)?;
            let destination = self.absolute_path(destination)?;
            let _ancestors = match crate::fs::windows::open_parent_directories_no_reparse(&source) {
                Ok(ancestors) => ancestors,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(error) => return Err(map_io(error)),
            };
            if let Some(expected) = expected {
                verify_directory_identity_windows(&source, expected)?;
            }
            match crate::fs::windows::move_file_no_replace(&source, &destination) {
                Ok(()) => {
                    if let Some(expected) = expected {
                        verify_directory_identity_windows(&destination, expected)?;
                    }
                    Ok(true)
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(map_io(error)),
            }
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "secure deletion rename is unsupported on this platform",
        ))
    }

    pub fn remove_tree(&self, relative: &Path) -> Result<(), CommandError> {
        self.remove_tree_expected(relative, None)
    }

    pub fn remove_tree_expected(
        &self,
        relative: &Path,
        expected: Option<&RootFilesystemIdentity>,
    ) -> Result<(), CommandError> {
        validate_relative_path(relative)?;
        #[cfg(unix)]
        let name = relative
            .file_name()
            .ok_or_else(|| CommandError::internal("deletion path has no name"))?;
        #[cfg(unix)]
        {
            let Some(parent) = self.open_parent_unix(relative)? else {
                return Ok(());
            };
            remove_entry_unix(&parent, name, self.device, expected)?;
            fsync(&parent).map_err(map_rustix)?;
            Ok(())
        }
        #[cfg(windows)]
        {
            let path = self.absolute_path(relative)?;
            let _ancestors = match crate::fs::windows::open_parent_directories_no_reparse(&path) {
                Ok(ancestors) => ancestors,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(map_io(error)),
            };
            if let Some(expected) = expected {
                verify_directory_identity_windows(&path, expected)?;
            }
            remove_entry_windows(&path)
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "secure tree deletion is unsupported on this platform",
        ))
    }

    pub fn entry_exists(&self, relative: &Path) -> Result<bool, CommandError> {
        validate_relative_path(relative)?;
        #[cfg(unix)]
        let name = relative
            .file_name()
            .ok_or_else(|| CommandError::internal("deletion path has no name"))?;
        #[cfg(unix)]
        {
            use rustix::io::Errno;

            let Some(parent) = self.open_parent_unix(relative)? else {
                return Ok(false);
            };
            match statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(_) => Ok(true),
                Err(Errno::NOENT) => Ok(false),
                Err(error) => Err(map_rustix(error)),
            }
        }
        #[cfg(windows)]
        {
            let path = self.absolute_path(relative)?;
            let _ancestors = match crate::fs::windows::open_parent_directories_no_reparse(&path) {
                Ok(ancestors) => ancestors,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(error) => return Err(map_io(error)),
            };
            match fs::symlink_metadata(path) {
                Ok(_) => Ok(true),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(map_io(error)),
            }
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "secure deletion lookup is unsupported on this platform",
        ))
    }

    /// Retain a read-only runtime directory capability without creating it or
    /// changing its permissions. Recovery keeps this generation alive to commit.
    pub(crate) fn pin_existing_directory(
        &self,
        relative: &Path,
    ) -> Result<Option<PrivateDirectoryGuard>, CommandError> {
        validate_relative_path(relative)?;
        #[cfg(unix)]
        {
            let name = relative
                .file_name()
                .ok_or_else(|| CommandError::internal("private directory has no name"))?;
            let Some(parent) = self.open_parent_unix(relative)? else {
                return Ok(None);
            };
            Ok(
                open_directory_unix(&parent, name, self.device)?.map(|directory| {
                    PrivateDirectoryGuard {
                        file: fs::File::from(directory),
                    }
                }),
            )
        }
        #[cfg(windows)]
        {
            let mut current = self._handle.try_clone().map_err(map_io)?;
            let mut ancestors = Vec::new();
            for component in relative.components() {
                let Component::Normal(name) = component else {
                    return Err(CommandError::internal(
                        "private directory contains a non-ordinary component",
                    ));
                };
                match crate::fs::windows::open_child_directory_no_reparse(&current, name) {
                    Ok(next) => {
                        ancestors.push(current);
                        current = next;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Ok(None);
                    }
                    Err(error) => return Err(map_io(error)),
                }
            }
            Ok(Some(PrivateDirectoryGuard {
                file: current,
                _ancestors: ancestors,
            }))
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "private directory pinning is unsupported on this platform",
        ))
    }

    pub fn directory_identity(
        &self,
        relative: &Path,
    ) -> Result<Option<RootFilesystemIdentity>, CommandError> {
        validate_relative_path(relative)?;
        #[cfg(unix)]
        {
            let Some(directory) = self.pin_existing_directory(relative)? else {
                return Ok(None);
            };
            Ok(Some(
                crate::fs::filesystem_identity::of_file(directory.file()).map_err(map_io)?,
            ))
        }
        #[cfg(windows)]
        {
            let path = self.absolute_path(relative)?;
            let _ancestors = match crate::fs::windows::open_parent_directories_no_reparse(&path) {
                Ok(ancestors) => ancestors,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(map_io(error)),
            };
            let handle = match crate::fs::windows::open_directory_no_reparse(&path) {
                Ok(handle) => handle,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(map_io(error)),
            };
            crate::fs::windows::filesystem_identity(&handle)
                .map(Some)
                .map_err(map_io)
        }
        #[cfg(not(any(unix, windows)))]
        Err(CommandError::internal(
            "private directory identity is unsupported on this platform",
        ))
    }

    #[cfg(unix)]
    fn open_parent_unix(&self, relative: &Path) -> Result<Option<OwnedFd>, CommandError> {
        use rustix::io::Errno;

        let parent = relative.parent().unwrap_or_else(|| Path::new(""));
        let mut directory = fcntl_dupfd_cloexec(&self.descriptor, 3).map_err(map_rustix)?;
        for component in parent.components() {
            let Component::Normal(name) = component else {
                return Err(CommandError::internal(
                    "deletion path contains a non-ordinary component",
                ));
            };
            directory = match openat(&directory, name, directory_flags_unix(), Mode::empty()) {
                Ok(directory) => directory,
                Err(Errno::NOENT) => return Ok(None),
                Err(error) => return Err(map_rustix(error)),
            };
            let metadata = fstat(&directory).map_err(map_rustix)?;
            if FileType::from_raw_mode(metadata.st_mode) != FileType::Directory
                || metadata.st_dev as u64 != self.device
            {
                return Err(CommandError::internal(
                    "deletion path crosses an untrusted filesystem boundary",
                ));
            }
        }
        Ok(Some(directory))
    }
}

fn validate_absolute_path(path: &Path) -> Result<(), CommandError> {
    if !path.is_absolute()
        || path.components().any(|component| {
            !matches!(
                component,
                Component::Prefix(_) | Component::RootDir | Component::Normal(_)
            )
        })
    {
        return Err(CommandError::internal(
            "app data deletion root is not an absolute ordinary path",
        ));
    }
    Ok(())
}

fn validate_relative_path(path: &Path) -> Result<(), CommandError> {
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(CommandError::internal(
            "deletion path contains a non-ordinary component",
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn directory_flags_unix() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

#[cfg(unix)]
fn open_absolute_directory_unix(path: &Path) -> Result<OwnedFd, CommandError> {
    let mut directory = open("/", directory_flags_unix(), Mode::empty()).map_err(map_rustix)?;
    for component in path.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(name) => {
                directory = openat(&directory, name, directory_flags_unix(), Mode::empty())
                    .map_err(map_rustix)?;
                let metadata = fstat(&directory).map_err(map_rustix)?;
                if FileType::from_raw_mode(metadata.st_mode) != FileType::Directory {
                    return Err(CommandError::internal(
                        "app data deletion root contains a non-directory component",
                    ));
                }
            }
            _ => {
                return Err(CommandError::internal(
                    "app data deletion root contains a non-ordinary component",
                ));
            }
        }
    }
    Ok(directory)
}

#[cfg(unix)]
fn open_directory_unix(
    parent: &OwnedFd,
    name: &OsStr,
    root_device: u64,
) -> Result<Option<OwnedFd>, CommandError> {
    use rustix::io::Errno;

    let before = match statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(metadata) => metadata,
        Err(Errno::NOENT) => return Ok(None),
        Err(error) => return Err(map_rustix(error)),
    };
    if FileType::from_raw_mode(before.st_mode) != FileType::Directory
        || before.st_dev as u64 != root_device
    {
        return Err(CommandError::internal(
            "private directory crosses an untrusted filesystem boundary",
        ));
    }
    let descriptor = match openat(parent, name, directory_flags_unix(), Mode::empty()) {
        Ok(descriptor) => descriptor,
        Err(Errno::NOENT) => return Ok(None),
        Err(error) => return Err(map_rustix(error)),
    };
    let opened = fstat(&descriptor).map_err(map_rustix)?;
    if FileType::from_raw_mode(opened.st_mode) != FileType::Directory
        || opened.st_dev != before.st_dev
        || opened.st_ino != before.st_ino
        || opened.st_dev as u64 != root_device
    {
        return Err(CommandError::internal(
            "private directory changed across its pinned boundary",
        ));
    }
    Ok(Some(descriptor))
}

#[cfg(unix)]
fn open_expected_directory_unix(
    parent: &OwnedFd,
    name: &OsStr,
    root_device: u64,
    expected: &RootFilesystemIdentity,
) -> Result<Option<OwnedFd>, CommandError> {
    let Some(descriptor) = open_directory_unix(parent, name, root_device)? else {
        return Ok(None);
    };
    let actual = crate::fs::filesystem_identity::of_file(&descriptor).map_err(map_io)?;
    if !actual.matches_binding(expected) {
        return Err(CommandError::conflict(
            "private storage identity changed before deletion",
        ));
    }
    Ok(Some(descriptor))
}

#[cfg(unix)]
fn verify_identity_unix(
    parent: &OwnedFd,
    name: &OsStr,
    expected: &RootFilesystemIdentity,
) -> Result<(), CommandError> {
    let Some(descriptor) = open_directory_unix(parent, name, expected.device)? else {
        return Err(CommandError::conflict(
            "private storage directory disappeared during deletion",
        ));
    };
    let actual = crate::fs::filesystem_identity::of_file(&descriptor).map_err(map_io)?;
    if !actual.matches_binding(expected) {
        return Err(CommandError::conflict(
            "private storage identity changed during deletion",
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn pin_deletion_directory_linux(
    parent: &OwnedFd,
    name: &OsStr,
) -> Result<Option<OwnedFd>, CommandError> {
    // O_PATH can retain a mode-000 directory without granting traversal, and
    // DIRECTORY | NOFOLLOW refuses a replacement symlink before any chmod.
    match openat(
        parent,
        name,
        OFlags::PATH | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(descriptor) => Ok(Some(descriptor)),
        Err(rustix::io::Errno::NOENT) => Ok(None),
        Err(error) => Err(map_rustix(error)),
    }
}

#[cfg(target_os = "linux")]
fn readable_deletion_directory_linux(pinned: &OwnedFd) -> Result<OwnedFd, CommandError> {
    use rustix::fs::{fstatfs, readlinkat, PROC_SUPER_MAGIC};
    use std::os::fd::AsRawFd;

    // Linux fchmod rejects O_PATH descriptors and rustix's chmodat does not
    // support SYMLINK_NOFOLLOW. A verified procfs magic link addresses the
    // retained inode even if its original name has been renamed or replaced.
    let proc = open("/proc", directory_flags_unix(), Mode::empty()).map_err(map_rustix)?;
    let pid = std::process::id().to_string();
    if fstatfs(&proc).map_err(map_rustix)?.f_type != PROC_SUPER_MAGIC
        || readlinkat(&proc, "self", Vec::new())
            .map_err(map_rustix)?
            .to_bytes()
            != pid.as_bytes()
    {
        return Err(CommandError::internal(
            "secure deletion requires the current process's procfs",
        ));
    }
    let process =
        openat(&proc, pid.as_str(), directory_flags_unix(), Mode::empty()).map_err(map_rustix)?;
    let descriptors =
        openat(&process, "fd", directory_flags_unix(), Mode::empty()).map_err(map_rustix)?;
    let name = pinned.as_raw_fd().to_string();
    let expected = fstat(pinned).map_err(map_rustix)?;
    let observed = statat(&descriptors, name.as_str(), AtFlags::empty()).map_err(map_rustix)?;
    if observed.st_dev != expected.st_dev || observed.st_ino != expected.st_ino {
        return Err(CommandError::internal(
            "secure deletion procfs descriptor identity changed",
        ));
    }
    chmodat(
        &descriptors,
        name.as_str(),
        Mode::from_raw_mode(0o700),
        AtFlags::empty(),
    )
    .map_err(map_rustix)?;
    // Descend from the pinned inode rather than looking up its old name again.
    openat(pinned, ".", directory_flags_unix(), Mode::empty()).map_err(map_rustix)
}

#[cfg(unix)]
fn remove_entry_unix(
    parent: &OwnedFd,
    name: &OsStr,
    root_device: u64,
    expected: Option<&RootFilesystemIdentity>,
) -> Result<(), CommandError> {
    use rustix::io::Errno;

    let metadata = match statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(metadata) => metadata,
        Err(Errno::NOENT) => return Ok(()),
        Err(error) => return Err(map_rustix(error)),
    };
    if metadata.st_dev as u64 != root_device {
        return Err(CommandError::internal(
            "deletion target crosses an untrusted filesystem boundary",
        ));
    }
    if let Some(expected) = expected {
        if metadata.st_dev as u64 != expected.device || metadata.st_ino as u64 != expected.inode {
            return Err(CommandError::conflict(
                "private storage identity changed before cleanup",
            ));
        }
    }
    let file_type = FileType::from_raw_mode(metadata.st_mode);
    if expected.is_some() && file_type != FileType::Directory {
        return Err(CommandError::conflict(
            "private storage directory was replaced before cleanup",
        ));
    }
    if file_type == FileType::Directory {
        // An app-owned cache may have crashed after changing its mode. Restore
        // only directory traversal bits, without following a replacement link.
        #[cfg(not(target_os = "linux"))]
        chmodat(
            parent,
            name,
            Mode::from_raw_mode(0o700),
            AtFlags::SYMLINK_NOFOLLOW,
        )
        .map_err(map_rustix)?;
        #[cfg(not(target_os = "linux"))]
        let Some(descriptor) = open_directory_unix(parent, name, root_device)?
        else {
            return Ok(());
        };
        #[cfg(target_os = "linux")]
        let Some(descriptor) = pin_deletion_directory_linux(parent, name)?
        else {
            return Ok(());
        };
        let opened = fstat(&descriptor).map_err(map_rustix)?;
        if let Some(saved) = expected {
            let actual = crate::fs::filesystem_identity::of_file(&descriptor).map_err(map_io)?;
            if !actual.matches_binding(saved) {
                return Err(CommandError::conflict(
                    "private storage creation time changed before cleanup",
                ));
            }
        }
        if FileType::from_raw_mode(opened.st_mode) != FileType::Directory
            || opened.st_dev != metadata.st_dev
            || opened.st_ino != metadata.st_ino
            || opened.st_dev as u64 != root_device
        {
            return Err(CommandError::internal(
                "deletion target changed across its pinned boundary",
            ));
        }
        #[cfg(target_os = "linux")]
        let descriptor = {
            let readable = readable_deletion_directory_linux(&descriptor)?;
            drop(descriptor);
            readable
        };
        let mut entries = Dir::read_from(&descriptor).map_err(map_rustix)?;
        for entry in &mut entries {
            let entry = entry.map_err(map_rustix)?;
            let bytes = entry.file_name().to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            remove_entry_unix(&descriptor, OsStr::from_bytes(bytes), root_device, None)?;
        }
        drop(entries);
        fsync(&descriptor).map_err(map_rustix)?;
        drop(descriptor);
        match unlinkat(parent, name, AtFlags::REMOVEDIR) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(error) => Err(map_rustix(error)),
        }
    } else {
        match unlinkat(parent, name, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(error) => Err(map_rustix(error)),
        }
    }
}

#[cfg(windows)]
fn verify_directory_identity_windows(
    path: &Path,
    expected: &RootFilesystemIdentity,
) -> Result<(), CommandError> {
    let handle = crate::fs::windows::open_directory_no_reparse(path).map_err(map_io)?;
    let observed = crate::fs::windows::filesystem_identity(&handle).map_err(map_io)?;
    if !observed.matches_binding(expected) {
        return Err(CommandError::conflict(
            "private storage identity changed during deletion",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn remove_entry_windows(path: &Path) -> Result<(), CommandError> {
    let mut metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(map_io(error)),
    };
    if metadata.file_type().is_symlink() || crate::fs::windows::metadata_is_reparse(&metadata) {
        return if metadata.is_dir() {
            fs::remove_dir(path).map_err(map_io)
        } else {
            fs::remove_file(path).map_err(map_io)
        };
    }
    if metadata.permissions().readonly() {
        let mut permissions = metadata.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(path, permissions).map_err(map_io)?;
        metadata = fs::symlink_metadata(path).map_err(map_io)?;
        if metadata.file_type().is_symlink() || crate::fs::windows::metadata_is_reparse(&metadata) {
            return Err(CommandError::internal(
                "private storage changed while clearing read-only state",
            ));
        }
    }
    if metadata.is_dir() {
        let guard = crate::fs::windows::open_directory_no_reparse(path).map_err(map_io)?;
        let mut entries = fs::read_dir(path)
            .map_err(map_io)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_io)?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            remove_entry_windows(&entry.path())?;
        }
        drop(guard);
        fs::remove_dir(path).map_err(map_io)
    } else {
        let guard = crate::fs::windows::open_regular_no_reparse(path).map_err(map_io)?;
        drop(guard);
        fs::remove_file(path).map_err(map_io)
    }
}

#[cfg(unix)]
fn map_rustix(error: rustix::io::Errno) -> CommandError {
    map_io(std::io::Error::from(error))
}

fn map_io(error: std::io::Error) -> CommandError {
    CommandError::internal(format!("secure deletion boundary failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[cfg(unix)]
    #[test]
    fn refuses_a_saved_creation_time_mismatch_before_deleting_content() {
        let temporary = tempfile::tempdir().unwrap();
        let root = SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap();
        fs::create_dir(temporary.path().join("runtime")).unwrap();
        fs::write(temporary.path().join("runtime/keep"), "foreign generation").unwrap();
        let mut saved = root
            .directory_identity(Path::new("runtime"))
            .unwrap()
            .unwrap();
        saved.birth_time.as_mut().unwrap().seconds -= 1;
        assert!(root
            .remove_tree_expected(Path::new("runtime"), Some(&saved))
            .is_err());
        assert_eq!(
            fs::read_to_string(temporary.path().join("runtime/keep")).unwrap(),
            "foreign generation"
        );
    }

    #[test]
    fn removes_large_and_deep_trees_from_the_pinned_root() {
        let temporary = tempfile::tempdir().unwrap();
        let root = SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap();
        let target = temporary.path().join("large");
        fs::create_dir(&target).unwrap();
        for index in 0..300 {
            fs::write(target.join(format!("{index}.txt")), b"cache").unwrap();
        }
        let mut deep = target.join("deep");
        for _ in 0..80 {
            fs::create_dir_all(&deep).unwrap();
            deep = deep.join("d");
        }
        #[cfg(unix)]
        {
            use std::os::unix::{fs::PermissionsExt, net::UnixListener};

            let socket = target.join("socket");
            let _listener = UnixListener::bind(&socket).unwrap();
            fs::set_permissions(target.join("deep"), fs::Permissions::from_mode(0o000)).unwrap();
        }

        root.remove_tree(Path::new("large")).unwrap();
        assert!(!target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn removes_a_link_without_following_it() {
        use std::os::unix::fs::symlink;

        let temporary = tempfile::tempdir().unwrap();
        let root = SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("sentinel"), b"keep").unwrap();
        symlink(outside.path(), temporary.path().join("linked")).unwrap();

        root.remove_tree(Path::new("linked")).unwrap();
        assert_eq!(fs::read(outside.path().join("sentinel")).unwrap(), b"keep");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn restoring_permissions_uses_the_pinned_inode_after_name_replacement() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let temporary = tempfile::tempdir().unwrap();
        let root = SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap();
        let original = temporary.path().join("original");
        let moved = temporary.path().join("moved");
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(&original).unwrap();
        fs::write(original.join("inside"), b"owned").unwrap();
        fs::write(outside.path().join("sentinel"), b"keep").unwrap();
        fs::set_permissions(&original, fs::Permissions::from_mode(0o000)).unwrap();
        fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o750)).unwrap();
        let pinned = pin_deletion_directory_linux(&root.descriptor, OsStr::new("original"))
            .unwrap()
            .unwrap();
        let expected = fstat(&pinned).unwrap();

        fs::rename(&original, &moved).unwrap();
        symlink(outside.path(), &original).unwrap();
        let readable = readable_deletion_directory_linux(&pinned).unwrap();

        let observed = fstat(&readable).unwrap();
        assert_eq!(
            (observed.st_dev, observed.st_ino),
            (expected.st_dev, expected.st_ino)
        );
        assert_eq!(fs::read(moved.join("inside")).unwrap(), b"owned");
        assert_eq!(
            fs::metadata(&moved).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(outside.path()).unwrap().permissions().mode() & 0o777,
            0o750
        );
        assert_eq!(fs::read(outside.path().join("sentinel")).unwrap(), b"keep");
        assert!(pin_deletion_directory_linux(&root.descriptor, OsStr::new("original")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn an_identity_mismatch_preserves_the_replacement_directory_and_its_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let temporary = tempfile::tempdir().unwrap();
        let root = SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap();
        let target = temporary.path().join("target");
        fs::create_dir(&target).unwrap();
        let expected = root
            .directory_identity(Path::new("target"))
            .unwrap()
            .unwrap();
        fs::rename(&target, temporary.path().join("old-target")).unwrap();
        fs::create_dir(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o000)).unwrap();

        let result = root.remove_tree_expected(Path::new("target"), Some(&expected));

        assert_eq!(result.unwrap_err().code, "conflict");
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o000
        );
        fs::set_permissions(&target, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(temporary.path().join("old-target").exists());
    }

    #[cfg(unix)]
    #[test]
    fn pinned_root_ignores_an_ancestor_path_replacement() {
        use std::os::unix::fs::symlink;

        let temporary = tempfile::tempdir().unwrap();
        let original = temporary.path().join("app-data");
        let moved = temporary.path().join("app-data-original");
        let outside = temporary.path().join("outside");
        fs::create_dir(&original).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(original.join("inside"), b"delete").unwrap();
        fs::write(outside.join("inside"), b"keep").unwrap();
        let root = SecureDeletionRoot::open(&original.canonicalize().unwrap()).unwrap();
        fs::rename(&original, &moved).unwrap();
        symlink(&outside, &original).unwrap();

        root.remove_tree(Path::new("inside")).unwrap();
        assert!(!moved.join("inside").exists());
        assert_eq!(fs::read(outside.join("inside")).unwrap(), b"keep");
    }

    #[test]
    fn write_atomic_overwrites_existing_destination_and_clears_temporary_attributes() {
        let temporary = tempfile::tempdir().unwrap();
        let root_path = temporary.path().canonicalize().unwrap();
        let root = SecureDeletionRoot::open(&root_path).unwrap();
        let sub = root.ensure_private_subdirectory(Path::new("cfg")).unwrap();
        let dir_path = root_path.join("cfg");
        sub.write_atomic(&dir_path, "state.json", b"{\"v\":1}", true)
            .unwrap();
        sub.write_atomic(&dir_path, "state.json", b"{\"v\":2}", true)
            .unwrap();
        let dest = dir_path.join("state.json");
        assert_eq!(fs::read(&dest).unwrap(), b"{\"v\":2}");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_TEMPORARY: u32 = 0x0000_0100;
            assert_eq!(
                fs::metadata(&dest).unwrap().file_attributes() & FILE_ATTRIBUTE_TEMPORARY,
                0
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn pin_existing_directory_returns_none_when_missing_and_rejects_symlinks() {
        use std::os::unix::fs::symlink;

        let temporary = tempfile::tempdir().unwrap();
        let root_path = temporary
            .path()
            .join("app")
            .canonicalize()
            .unwrap_or_else(|_| {
                fs::create_dir_all(temporary.path().join("app")).unwrap();
                temporary.path().join("app").canonicalize().unwrap()
            });
        let root = SecureDeletionRoot::open(&root_path).unwrap();

        let rel_absent = Path::new("loupists/l1/attachments/chat-absent");
        assert!(root.pin_existing_directory(rel_absent).unwrap().is_none());

        let rel_present = Path::new("loupists/l1/attachments/chat-present");
        let created = root.ensure_private_subdirectory(rel_present).unwrap();
        let pinned = root
            .pin_existing_directory(rel_present)
            .unwrap()
            .expect("existing directory must pin");
        assert_eq!(
            pinned.identity().unwrap(),
            created.identity().unwrap(),
            "pinned identity must match the real directory"
        );
        drop((created, pinned));

        let outside = temporary.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"outside").unwrap();
        let sym_path = root_path.join("loupists/l1/attachments/chat-sym");
        symlink(&outside, &sym_path).unwrap();
        assert!(root
            .pin_existing_directory(Path::new("loupists/l1/attachments/chat-sym"))
            .is_err());

        // Intermediate symlink along the private attachment path also fails closed.
        let sym_parent_rel = Path::new("loupists/l2");
        fs::create_dir_all(root_path.join("loupists")).unwrap();
        symlink(&outside, root_path.join(sym_parent_rel)).unwrap();
        assert!(root
            .pin_existing_directory(Path::new("loupists/l2/attachments/chat-1"))
            .is_err());
    }
}
