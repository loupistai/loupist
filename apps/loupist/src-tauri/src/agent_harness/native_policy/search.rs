//! Search only a bounded list of individually admitted entries. Search engines
//! never walk the host tree themselves or read ambient git configuration.

use std::{
    ffi::OsStr,
    fs, io,
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde_json::{json, Value};

#[cfg(windows)]
use super::probe_target;
#[cfg(windows)]
use super::TargetProbe;
use super::{decide, Exposure, NativeDecision, NativeRequest, NativeRoots, NativeTool};

const MAX_ENTRIES: usize = 10_000;
const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_IGNORE_BYTES: u64 = 64 * 1024;
const MAX_DEPTH: usize = 64;

fn identity_json(dev: u64, ino: u64) -> Value {
    json!({"dev": dev.to_string(), "ino": ino.to_string()})
}

fn allowed(path: &Path, roots: &NativeRoots, exposure: Exposure) -> bool {
    matches!(
        decide(
            &NativeRequest {
                tool: NativeTool::Read,
                target: Some(path.to_path_buf()),
            },
            roots,
            exposure
        ),
        NativeDecision::AllowFile { .. }
    )
}

#[cfg(unix)]
fn open_dir_unix(path: &Path) -> io::Result<std::os::fd::OwnedFd> {
    use rustix::fs::{open, Mode, OFlags};

    open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io::Error::from)
}

#[cfg(unix)]
fn open_verified_ignore_file_unix(
    dir_fd: std::os::fd::BorrowedFd<'_>,
    name: &str,
) -> Option<fs::File> {
    use rustix::fs::{openat, Mode, OFlags};
    use std::os::unix::fs::MetadataExt;

    let fd = openat(
        dir_fd,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .ok()?;
    let file = fs::File::from(fd);
    let after = file.metadata().ok()?;
    if !after.is_file() || after.nlink() != 1 || after.len() > MAX_IGNORE_BYTES {
        return None;
    }
    Some(file)
}

#[cfg(windows)]
fn open_verified_ignore_file_windows(dir_handle: &fs::File, name: &str) -> Option<fs::File> {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    let file = crate::fs::windows::open_child_regular(dir_handle, OsStr::new(name)).ok()?;
    if !crate::fs::windows::file_is_regular_disk(&file) {
        return None;
    }
    let (_after_id, links, attrs) = crate::fs::windows::file_information(&file).ok()?;
    let len = file.metadata().ok()?.len();
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 || links != 1 || len > MAX_IGNORE_BYTES {
        return None;
    }
    Some(file)
}

fn add_ignore_lines(builder: &mut GitignoreBuilder, path: &Path, file: fs::File) {
    let mut text = String::new();
    if file
        .take(MAX_IGNORE_BYTES + 1)
        .read_to_string(&mut text)
        .is_err()
        || text.len() > MAX_IGNORE_BYTES as usize
    {
        return;
    }
    for line in text.lines() {
        let _ = builder.add_line(Some(path.to_path_buf()), line);
    }
}

#[cfg(unix)]
fn ignore_rules_unix(
    dir_fd: std::os::fd::BorrowedFd<'_>,
    directory: &Path,
    roots: &NativeRoots,
    exposure: Exposure,
) -> Gitignore {
    let mut builder = GitignoreBuilder::new(directory);
    // No global config, parent directories, .git/info/exclude, or symlinked
    // ignore files: those could otherwise read a protected path during a search.
    for name in [".gitignore", ".ignore"] {
        let path = directory.join(name);
        if !allowed(&path, roots, exposure) {
            continue;
        }
        let Some(file) = open_verified_ignore_file_unix(dir_fd, name) else {
            continue;
        };
        add_ignore_lines(&mut builder, &path, file);
    }
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

#[cfg(windows)]
fn ignore_rules_windows(
    dir_handle: &fs::File,
    directory: &Path,
    roots: &NativeRoots,
    exposure: Exposure,
) -> Gitignore {
    let mut builder = GitignoreBuilder::new(directory);
    for name in [".gitignore", ".ignore"] {
        let path = directory.join(name);
        if !allowed(&path, roots, exposure) {
            continue;
        }
        let Some(file) = open_verified_ignore_file_windows(dir_handle, name) else {
            continue;
        };
        add_ignore_lines(&mut builder, &path, file);
    }
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

#[cfg(not(any(unix, windows)))]
fn ignore_rules_unsupported(directory: &Path) -> Gitignore {
    GitignoreBuilder::new(directory)
        .build()
        .unwrap_or_else(|_| Gitignore::empty())
}

struct Scan<'a> {
    roots: &'a NativeRoots,
    exposure: Exposure,
    entries: Vec<Value>,
    scanned: usize,
    bytes: usize,
    started: Instant,
    truncated: bool,
}

impl Scan<'_> {
    fn budget(&mut self, depth: usize) -> bool {
        if self.scanned >= MAX_ENTRIES
            || self.bytes >= MAX_MANIFEST_BYTES
            || depth > MAX_DEPTH
            || self.started.elapsed() > Duration::from_secs(5)
        {
            self.truncated = true;
            return false;
        }
        true
    }

    fn add(&mut self, path: &Path, is_dir: bool, identity: Value) {
        let entry = json!({"path": path, "directory": is_dir, "identity": identity});
        self.bytes += entry.to_string().len();
        self.entries.push(entry);
    }

    fn is_ignored(rules: &[Gitignore], path: &Path, name: &OsStr, is_dir: bool) -> bool {
        let ignored = rules
            .iter()
            .rev()
            .find_map(|rule| {
                let found = rule.matched(path, is_dir);
                (!found.is_none()).then(|| found.is_ignore())
            })
            .unwrap_or(false);
        ignored || name == OsStr::new("node_modules")
    }

    #[cfg(unix)]
    fn walk_unix(
        &mut self,
        directory: &Path,
        dir_fd: std::os::fd::BorrowedFd<'_>,
        recursive: bool,
        parents: &[Gitignore],
        depth: usize,
    ) -> io::Result<()> {
        use rustix::fs::{openat, statat, AtFlags, Dir, FileType, Mode, OFlags};
        use std::os::unix::ffi::OsStrExt;

        if !self.budget(depth) || !allowed(directory, self.roots, self.exposure) {
            return Ok(());
        }
        let mut rules = parents.to_vec();
        if recursive {
            rules.push(ignore_rules_unix(
                dir_fd,
                directory,
                self.roots,
                self.exposure,
            ));
        }
        let Ok(dir) = Dir::read_from(dir_fd) else {
            self.truncated = true;
            return Ok(());
        };
        for entry in dir {
            if !self.budget(depth) {
                break;
            }
            let Ok(entry) = entry else {
                self.truncated = true;
                continue;
            };
            let name_bytes = entry.file_name().to_bytes();
            if name_bytes == b"." || name_bytes == b".." {
                continue;
            }
            self.scanned += 1;
            let name = OsStr::from_bytes(name_bytes);
            let path = directory.join(name);
            if !allowed(&path, self.roots, self.exposure) {
                continue;
            }
            let Ok(stat) = statat(dir_fd, entry.file_name(), AtFlags::SYMLINK_NOFOLLOW) else {
                self.truncated = true;
                continue;
            };
            let is_dir = match FileType::from_raw_mode(stat.st_mode) {
                FileType::Directory => true,
                FileType::RegularFile => {
                    if stat.st_nlink != 1 {
                        continue;
                    }
                    false
                }
                _ => continue,
            };
            if recursive && Self::is_ignored(&rules, &path, name, is_dir) {
                continue;
            }
            self.add(
                &path,
                is_dir,
                identity_json(stat.st_dev as u64, stat.st_ino),
            );
            if recursive && is_dir {
                match openat(
                    dir_fd,
                    entry.file_name(),
                    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                ) {
                    Ok(child_fd) => {
                        use std::os::fd::AsFd;
                        self.walk_unix(&path, child_fd.as_fd(), true, &rules, depth + 1)?;
                    }
                    Err(_) => {
                        self.truncated = true;
                    }
                }
            }
        }
        Ok(())
    }

    #[cfg(windows)]
    fn walk_windows(
        &mut self,
        directory: &Path,
        dir_handle: &fs::File,
        recursive: bool,
        parents: &[Gitignore],
        depth: usize,
    ) -> io::Result<()> {
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

        if !self.budget(depth) || !allowed(directory, self.roots, self.exposure) {
            return Ok(());
        }
        let mut rules = parents.to_vec();
        if recursive {
            rules.push(ignore_rules_windows(
                dir_handle,
                directory,
                self.roots,
                self.exposure,
            ));
        }
        let walk_result = crate::fs::windows::for_each_directory_entry(
            dir_handle,
            |entry| -> Result<std::ops::ControlFlow<()>, io::Error> {
                if !self.budget(depth) {
                    return Ok(std::ops::ControlFlow::Break(()));
                }
                self.scanned += 1;
                let path = directory.join(&entry.name);
                if !allowed(&path, self.roots, self.exposure) {
                    return Ok(std::ops::ControlFlow::Continue(()));
                }
                if (entry.attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                    && !entry
                        .reparse_tag
                        .is_some_and(crate::fs::is_cloud_reparse_tag)
                {
                    // Skip non-cloud reparse points (symlinks, junctions) without truncating.
                    return Ok(std::ops::ControlFlow::Continue(()));
                }
                let is_dir = (entry.attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                if recursive && Self::is_ignored(&rules, &path, &entry.name, is_dir) {
                    return Ok(std::ops::ControlFlow::Continue(()));
                }
                if is_dir {
                    match crate::fs::windows::open_child_directory_for_list(dir_handle, &entry.name)
                    {
                        Ok(child_handle) => {
                            let Ok(identity) =
                                crate::fs::windows::filesystem_identity(&child_handle)
                            else {
                                self.truncated = true;
                                return Ok(std::ops::ControlFlow::Continue(()));
                            };
                            self.add(&path, true, identity_json(identity.device, identity.inode));
                            if recursive {
                                self.walk_windows(&path, &child_handle, true, &rules, depth + 1)?;
                            }
                        }
                        Err(_) => {
                            self.truncated = true;
                        }
                    }
                } else {
                    match crate::fs::windows::open_child_for_search_metadata(
                        dir_handle,
                        &entry.name,
                    ) {
                        Ok(child_handle) => {
                            if !crate::fs::windows::file_is_regular_disk(&child_handle) {
                                return Ok(std::ops::ControlFlow::Continue(()));
                            }
                            let Ok((identity, links, attrs)) =
                                crate::fs::windows::file_information(&child_handle)
                            else {
                                self.truncated = true;
                                return Ok(std::ops::ControlFlow::Continue(()));
                            };
                            if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 || links != 1 {
                                return Ok(std::ops::ControlFlow::Continue(()));
                            }
                            self.add(&path, false, identity_json(identity.device, identity.inode));
                        }
                        Err(_) => {
                            self.truncated = true;
                        }
                    }
                }
                Ok(std::ops::ControlFlow::Continue(()))
            },
        );
        if walk_result.is_err() {
            self.truncated = true;
        }
        Ok(())
    }
}

#[cfg(unix)]
fn snapshot_root(
    root: &Path,
    roots: &NativeRoots,
    exposure: Exposure,
    recursive: bool,
    scan: &mut Scan<'_>,
) -> io::Result<bool> {
    use rustix::fs::{statat, AtFlags, FileType, CWD};
    use std::os::fd::AsFd;

    let stat = match statat(CWD, root, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(error) if error == rustix::io::Errno::NOENT => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Workspace file or directory not found",
            ));
        }
        Err(_) => {
            return Err(io::Error::other(
                "Search target is not a regular file or directory",
            ));
        }
    };
    match FileType::from_raw_mode(stat.st_mode) {
        FileType::Directory => {
            if !allowed(root, roots, exposure) {
                scan.truncated = true;
                return Ok(true);
            }
            match open_dir_unix(root) {
                Ok(dir_fd) => {
                    scan.walk_unix(root, dir_fd.as_fd(), recursive, &[], 0)?;
                    Ok(true)
                }
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                    scan.truncated = true;
                    Ok(true)
                }
                Err(_) => Err(io::Error::other(
                    "Search target is not a regular file or directory",
                )),
            }
        }
        FileType::RegularFile if stat.st_nlink == 1 && allowed(root, roots, exposure) => {
            scan.add(root, false, identity_json(stat.st_dev as u64, stat.st_ino));
            Ok(false)
        }
        _ => Err(io::Error::other(
            "Search target is not a regular file or directory",
        )),
    }
}

#[cfg(windows)]
fn snapshot_root(
    root: &Path,
    roots: &NativeRoots,
    exposure: Exposure,
    recursive: bool,
    scan: &mut Scan<'_>,
) -> io::Result<bool> {
    const ERROR_CANT_ACCESS_FILE: i32 = 1920;

    let metadata = match fs::symlink_metadata(root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // Win32 reports PATH_NOT_FOUND for both absent ancestors and a
            // child of a regular file. Classify the failure without admitting
            // any entry into the search manifest.
            for ancestor in root.ancestors().skip(1) {
                match fs::symlink_metadata(ancestor) {
                    Ok(meta) if !meta.is_dir() => return Err(io::ErrorKind::NotADirectory.into()),
                    Ok(_) => break,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                    Err(err) => return Err(err),
                }
            }
            return Err(error);
        }
        Err(_) => {
            return Err(io::Error::other(
                "Search target is not a regular file or directory",
            ));
        }
    };
    if metadata.is_dir() {
        if crate::fs::windows::path_has_disallowed_entry(
            root,
            &metadata,
            crate::fs::WindowsEntryPolicy::WorkspaceTraverseDirectory,
        ) {
            return Err(io::Error::other(
                "Search target is not a regular file or directory",
            ));
        }
        if !allowed(root, roots, exposure) {
            scan.truncated = true;
            return Ok(true);
        }
        match crate::fs::windows::open_workspace_directory_for_list(root) {
            Ok(dir_handle) => {
                scan.walk_windows(root, &dir_handle, recursive, &[], 0)?;
                Ok(true)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Workspace file or directory not found",
            )),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::InvalidData | io::ErrorKind::PermissionDenied
                ) || error.raw_os_error() == Some(ERROR_CANT_ACCESS_FILE) =>
            {
                scan.truncated = true;
                Ok(true)
            }
            Err(_) => Err(io::Error::other(
                "Search target is not a regular file or directory",
            )),
        }
    } else if metadata.is_file() {
        match probe_target(root) {
            TargetProbe::RegularFile { dev, ino, nlink: 1 } if allowed(root, roots, exposure) => {
                scan.add(root, false, identity_json(dev, ino));
                Ok(false)
            }
            _ => Err(io::Error::other(
                "Search target is not a regular file or directory",
            )),
        }
    } else {
        Err(io::Error::other(
            "Search target is not a regular file or directory",
        ))
    }
}

#[cfg(not(any(unix, windows)))]
fn snapshot_root(
    _root: &Path,
    _roots: &NativeRoots,
    _exposure: Exposure,
    _recursive: bool,
    _scan: &mut Scan<'_>,
) -> io::Result<bool> {
    let _ = ignore_rules_unsupported;
    Err(io::Error::other(
        "Workspace search is unavailable on this platform",
    ))
}

pub fn snapshot(
    root: &Path,
    roots: &NativeRoots,
    exposure: Exposure,
    recursive: bool,
) -> io::Result<Value> {
    let mut scan = Scan {
        roots,
        exposure,
        entries: Vec::new(),
        scanned: 0,
        bytes: 0,
        started: Instant::now(),
        truncated: false,
    };
    let directory = snapshot_root(root, roots, exposure, recursive, &mut scan)?;
    scan.entries
        .sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(json!({
        "directory": directory,
        "entries": scan.entries,
        "truncated": scan.truncated,
        "require_identity": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn test_roots(temporary: &tempfile::TempDir) -> NativeRoots {
        let workspace = temporary.path().join("workspace");
        let app_data = temporary.path().join("app");
        let loupist_data = workspace.join(".loupist");
        let scratch = app_data.join("scratch");
        let attachments = loupist_data.join("attachments");
        for dir in [&workspace, &app_data, &loupist_data, &scratch, &attachments] {
            fs::create_dir_all(dir).unwrap();
        }
        NativeRoots::new(
            &workspace.canonicalize().unwrap(),
            &app_data.canonicalize().unwrap(),
            &app_data.canonicalize().unwrap(),
            &loupist_data.canonicalize().unwrap(),
            &scratch.canonicalize().unwrap(),
            &attachments.canonicalize().unwrap(),
            None,
        )
    }

    #[cfg(unix)]
    #[test]
    fn refused_directory_handle_never_reads_ignore_or_children_and_marks_partial() {
        use std::os::unix::fs::PermissionsExt;

        let temporary = tempfile::tempdir().unwrap();
        let roots = test_roots(&temporary);
        let workspace = &roots.workspace;
        let allowed_file = workspace.join("allowed.csv");
        let blocked_dir = workspace.join("blocked");
        fs::write(&allowed_file, "value\n1\n").unwrap();
        fs::create_dir(&blocked_dir).unwrap();
        fs::write(blocked_dir.join(".gitignore"), "*.csv\n").unwrap();
        fs::write(blocked_dir.join("hidden.csv"), "secret\n").unwrap();
        fs::set_permissions(&blocked_dir, fs::Permissions::from_mode(0o000)).unwrap();

        let partial = snapshot(workspace, &roots, Exposure::Clean, true).unwrap();
        assert_eq!(partial["directory"], true);
        assert_eq!(partial["truncated"], true);
        let paths: Vec<&str> = partial["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["path"].as_str())
            .collect();
        assert!(paths.contains(&allowed_file.to_str().unwrap()), "{paths:?}");
        assert!(
            !paths.contains(&blocked_dir.join("hidden.csv").to_str().unwrap()),
            "{paths:?}"
        );

        let root_refused = snapshot(&blocked_dir, &roots, Exposure::Clean, true).unwrap();
        assert_eq!(root_refused["directory"], true);
        assert_eq!(root_refused["entries"], json!([]));
        assert_eq!(root_refused["truncated"], true);

        fs::set_permissions(&blocked_dir, fs::Permissions::from_mode(0o755)).unwrap();
    }
}
