//! Brokered, handle-anchored file I/O and probing for admitted native targets.
//! Once `native_policy::decide` admits a resolved target path, all directory
//! traversal, probing, reads, access checks, and writes stay anchored to an
//! opened root handle without re-resolving pathnames or crossing symlinks.

use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine};
use serde_json::{json, Value};

use super::{below, classify, NativeRoots, NativeTool, PathClass, TargetProbe};

pub(crate) const MAX_BROKERED_READ_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_BROKERED_WRITE_BYTES: usize = 3 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DirectoryIdentity {
    pub(crate) path: PathBuf,
    pub(crate) dev: u64,
    pub(crate) ino: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AnchorProbe {
    pub(crate) target: TargetProbe,
    pub(crate) parent: Option<DirectoryIdentity>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NativeIoRequest {
    Read {
        expected_identity: Option<(u64, u64)>,
        offset: u64,
        max_bytes: usize,
    },
    Access {
        expected_identity: (u64, u64),
    },
    Write {
        expected_identity: Option<(u64, u64)>,
        content: Vec<u8>,
        create_parents: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AnchoredIoError {
    TargetChanged,
    HardLink,
    Inaccessible,
}

impl NativeIoRequest {
    pub(crate) fn parse(params: &Value, tool: NativeTool) -> Option<Option<Self>> {
        let Some(raw_io) = params.get("io") else {
            return Some(None);
        };
        let obj = raw_io.as_object()?;
        let op = obj.get("op")?.as_str()?;
        match op {
            "read" if matches!(tool, NativeTool::Read | NativeTool::Grep | NativeTool::Edit) => {
                if obj.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "op" | "offset" | "max_bytes" | "expected_identity"
                    )
                }) {
                    return None;
                }
                let offset = match obj.get("offset") {
                    None => 0,
                    Some(v) => v.as_u64()?,
                };
                let max_bytes = match obj.get("max_bytes") {
                    None => MAX_BROKERED_READ_BYTES,
                    Some(v) => usize::try_from(v.as_u64()?).ok()?,
                };
                if max_bytes == 0 || max_bytes > MAX_BROKERED_READ_BYTES {
                    return None;
                }
                let expected_identity = match obj.get("expected_identity") {
                    None => None,
                    Some(Value::Null) => return None,
                    Some(v) => Some(parse_required_identity(v)?),
                };
                Some(Some(Self::Read {
                    expected_identity,
                    offset,
                    max_bytes,
                }))
            }
            "access" if tool == NativeTool::Edit => {
                if obj
                    .keys()
                    .any(|key| !matches!(key.as_str(), "op" | "expected_identity"))
                {
                    return None;
                }
                let expected_identity = parse_required_identity(obj.get("expected_identity")?)?;
                Some(Some(Self::Access { expected_identity }))
            }
            "write" if matches!(tool, NativeTool::Write | NativeTool::Edit) => {
                if obj.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "op" | "expected_identity" | "content_base64" | "create_parents"
                    )
                }) {
                    return None;
                }
                let expected_identity = match obj.get("expected_identity")? {
                    Value::Null if tool == NativeTool::Write => None,
                    Value::Null => return None,
                    v => Some(parse_required_identity(v)?),
                };
                let create_parents = match obj.get("create_parents") {
                    None => tool == NativeTool::Write,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => return None,
                };
                if tool == NativeTool::Edit && create_parents {
                    return None;
                }
                let content_b64 = obj.get("content_base64")?.as_str()?;
                if content_b64.len() > ((MAX_BROKERED_WRITE_BYTES / 3) + 2) * 4 {
                    return None;
                }
                let content = BASE64_STANDARD.decode(content_b64).ok()?;
                if content.len() > MAX_BROKERED_WRITE_BYTES {
                    return None;
                }
                Some(Some(Self::Write {
                    expected_identity,
                    content,
                    create_parents,
                }))
            }
            _ => None,
        }
    }
}

fn parse_required_identity(value: &Value) -> Option<(u64, u64)> {
    let obj = value.as_object()?;
    if obj.keys().any(|key| !matches!(key.as_str(), "dev" | "ino")) {
        return None;
    }
    let dev = obj.get("dev")?.as_str()?.parse::<u64>().ok()?;
    let ino = obj.get("ino")?.as_str()?.parse::<u64>().ok()?;
    Some((dev, ino))
}

fn relative_components(target: &Path, root: &Path) -> Option<Vec<OsString>> {
    if let Ok(rest) = target.strip_prefix(root) {
        let mut parts = Vec::new();
        for component in rest.components() {
            match component {
                Component::Normal(part) => parts.push(part.to_os_string()),
                Component::CurDir => {}
                _ => return None,
            }
        }
        return Some(parts);
    }
    below(target, root).map(|parts| parts.into_iter().map(OsString::from).collect())
}

type AnchoredRootWalk = (PathBuf, Option<(u64, u64)>, Vec<OsString>);

fn anchor_for_resolved(resolved: &Path, roots: &NativeRoots) -> Option<AnchoredRootWalk> {
    let classified = classify(resolved, roots);
    match classified.class {
        PathClass::BundledSkill => {
            let root = roots.agent_skills.as_ref()?;
            let parts = relative_components(resolved, root)?;
            Some((root.clone(), roots.agent_skills_identity, parts))
        }
        PathClass::Attachments => Some((
            roots.attachments.clone(),
            None,
            relative_components(resolved, &roots.attachments)?,
        )),
        PathClass::Scratch => Some((
            roots.scratch.clone(),
            None,
            relative_components(resolved, &roots.scratch)?,
        )),
        PathClass::Instructions => {
            if let Some(parts) = relative_components(resolved, &roots.workspace) {
                Some((roots.workspace.clone(), None, parts))
            } else {
                Some((
                    roots.global.clone(),
                    None,
                    relative_components(resolved, &roots.global)?,
                ))
            }
        }
        PathClass::Workspace => Some((
            roots.workspace.clone(),
            None,
            relative_components(resolved, &roots.workspace)?,
        )),
        _ => None,
    }
}

#[cfg(unix)]
fn open_dir_nofollow_unix(path: &Path) -> io::Result<File> {
    use rustix::fs::{open, Mode, OFlags};

    let fd = open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io::Error::from)?;
    Ok(File::from(fd))
}

#[cfg(unix)]
fn open_child_dir_nofollow_unix(parent: &File, name: &OsStr) -> io::Result<File> {
    use rustix::fs::{openat, Mode, OFlags};

    let fd = openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io::Error::from)?;
    Ok(File::from(fd))
}

#[cfg(unix)]
fn dir_identity(dir: &File) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = dir.metadata()?;
    if !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "anchored handle is not a directory",
        ));
    }
    Ok((meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn dir_identity(dir: &File) -> io::Result<(u64, u64)> {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    let (id, _, attrs) = crate::fs::windows::file_information(dir)?;
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "anchored handle is not a directory",
        ));
    }
    Ok((id.device, id.inode))
}

#[cfg(not(any(unix, windows)))]
fn dir_identity(_dir: &File) -> io::Result<(u64, u64)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "directory handles are unavailable on this platform",
    ))
}

#[cfg(unix)]
fn open_existing_anchor_dir(path: &Path) -> io::Result<File> {
    open_dir_nofollow_unix(path)
}

#[cfg(windows)]
fn open_existing_anchor_dir(path: &Path) -> io::Result<File> {
    crate::fs::windows::open_workspace_root(path)
}

#[cfg(not(any(unix, windows)))]
fn open_existing_anchor_dir(_path: &Path) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "directory handles are unavailable on this platform",
    ))
}

#[cfg(unix)]
fn open_child_dir(parent: &File, name: &OsStr) -> io::Result<File> {
    open_child_dir_nofollow_unix(parent, name)
}

#[cfg(windows)]
fn open_child_dir(parent: &File, name: &OsStr) -> io::Result<File> {
    crate::fs::windows::open_child_directory(parent, name)
}

#[cfg(not(any(unix, windows)))]
fn open_child_dir(_parent: &File, _name: &OsStr) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "directory handles are unavailable on this platform",
    ))
}

#[cfg(unix)]
fn create_or_open_child_dir(parent: &File, name: &OsStr) -> io::Result<File> {
    use rustix::fs::{mkdirat, Mode};

    match open_child_dir_nofollow_unix(parent, name) {
        Ok(dir) => Ok(dir),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            match mkdirat(parent, name, Mode::from_bits_truncate(0o755)) {
                Ok(()) => {}
                Err(err) if err == rustix::io::Errno::EXIST => {}
                Err(err) => return Err(io::Error::from(err)),
            }
            open_child_dir_nofollow_unix(parent, name)
        }
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn create_or_open_child_dir(parent: &File, name: &OsStr) -> io::Result<File> {
    match crate::fs::windows::open_child_directory(parent, name) {
        Ok(dir) => Ok(dir),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            match crate::fs::windows::create_child_directory(parent, name) {
                Ok(dir) => Ok(dir),
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                    crate::fs::windows::open_child_directory(parent, name)
                }
                Err(err) => Err(err),
            }
        }
        Err(error) => Err(error),
    }
}

#[cfg(not(any(unix, windows)))]
fn create_or_open_child_dir(_parent: &File, _name: &OsStr) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "directory handles are unavailable on this platform",
    ))
}

fn is_reparse_or_link_error(error: &io::Error) -> bool {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ELOOP) {
        return true;
    }
    #[cfg(windows)]
    if error.raw_os_error() == Some(1920) {
        return true;
    }
    let _ = error;
    false
}

fn map_open_error(error: &io::Error, target_changed_on_reparse: bool) -> AnchoredIoError {
    if is_reparse_or_link_error(error) {
        return if target_changed_on_reparse {
            AnchoredIoError::TargetChanged
        } else {
            AnchoredIoError::Inaccessible
        };
    }
    AnchoredIoError::Inaccessible
}

struct OpenedParent {
    parent_dir: File,
    leaf_name: OsString,
    _ancestors: Vec<File>,
}

fn resolve_parent_handle(
    resolved: &Path,
    roots: &NativeRoots,
    create_parents: bool,
) -> Result<OpenedParent, AnchoredIoError> {
    let Some((anchor_root, pinned_id, rel_parts)) = anchor_for_resolved(resolved, roots) else {
        return Err(AnchoredIoError::Inaccessible);
    };
    let Some((leaf_name, parent_parts)) = rel_parts.split_last() else {
        return Err(AnchoredIoError::Inaccessible);
    };

    let mut ancestors = Vec::new();
    let (mut current_dir, pre_parts): (File, Vec<OsString>) =
        match open_existing_anchor_dir(&anchor_root) {
            Ok(dir) => {
                if let Some(expected_id) = pinned_id {
                    let actual_id =
                        dir_identity(&dir).map_err(|_| AnchoredIoError::Inaccessible)?;
                    if actual_id != expected_id {
                        return Err(AnchoredIoError::TargetChanged);
                    }
                }
                (dir, Vec::new())
            }
            Err(error)
                if error.kind() == io::ErrorKind::NotFound
                    && create_parents
                    && pinned_id.is_none() =>
            {
                let mut missing = Vec::new();
                let mut cur = anchor_root.as_path();
                loop {
                    if let Some(name) = cur.file_name() {
                        missing.push(name.to_os_string());
                    } else {
                        return Err(AnchoredIoError::Inaccessible);
                    }
                    let Some(parent) = cur.parent() else {
                        return Err(AnchoredIoError::Inaccessible);
                    };
                    cur = parent;
                    match open_existing_anchor_dir(cur) {
                        Ok(dir) => {
                            missing.reverse();
                            break (dir, missing);
                        }
                        Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                        Err(err) => return Err(map_open_error(&err, true)),
                    }
                }
            }
            Err(error) => return Err(map_open_error(&error, true)),
        };

    for part in pre_parts.iter().chain(parent_parts.iter()) {
        let next = if create_parents {
            create_or_open_child_dir(&current_dir, part)
                .map_err(|err| map_open_error(&err, true))?
        } else {
            open_child_dir(&current_dir, part).map_err(|err| {
                if err.kind() == io::ErrorKind::NotFound {
                    AnchoredIoError::TargetChanged
                } else {
                    map_open_error(&err, true)
                }
            })?
        };
        ancestors.push(current_dir);
        current_dir = next;
    }

    Ok(OpenedParent {
        parent_dir: current_dir,
        leaf_name: leaf_name.clone(),
        _ancestors: ancestors,
    })
}

#[cfg(unix)]
fn probe_child_handle(parent: &File, leaf: &OsStr) -> TargetProbe {
    use rustix::fs::{statat, AtFlags, FileType};

    match statat(parent, leaf, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => match FileType::from_raw_mode(stat.st_mode) {
            FileType::RegularFile => TargetProbe::RegularFile {
                dev: stat.st_dev as u64,
                ino: stat.st_ino,
                nlink: stat.st_nlink as u64,
            },
            FileType::Directory => TargetProbe::Directory {
                dev: stat.st_dev as u64,
                ino: stat.st_ino,
            },
            _ => TargetProbe::Other,
        },
        Err(err) if err == rustix::io::Errno::NOENT => TargetProbe::Missing,
        Err(err) if err == rustix::io::Errno::LOOP => TargetProbe::Other,
        Err(_) => TargetProbe::Inaccessible,
    }
}

#[cfg(windows)]
fn probe_child_handle(parent: &File, leaf: &OsStr) -> TargetProbe {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const ERROR_CANT_ACCESS_FILE: i32 = 1920;

    let file = match crate::fs::windows::open_child_for_probe(parent, leaf) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return TargetProbe::Missing,
        Err(err) if err.raw_os_error() == Some(ERROR_CANT_ACCESS_FILE) => {
            return TargetProbe::Other;
        }
        Err(_) => return TargetProbe::Inaccessible,
    };
    let Ok((identity, links, attrs)) = crate::fs::windows::file_information(&file) else {
        return TargetProbe::Inaccessible;
    };
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        TargetProbe::Directory {
            dev: identity.device,
            ino: identity.inode,
        }
    } else if crate::fs::windows::file_is_regular_disk(&file) {
        TargetProbe::RegularFile {
            dev: identity.device,
            ino: identity.inode,
            nlink: links as u64,
        }
    } else {
        TargetProbe::Other
    }
}

#[cfg(not(any(unix, windows)))]
fn probe_child_handle(_parent: &File, _leaf: &OsStr) -> TargetProbe {
    TargetProbe::Inaccessible
}

pub(crate) fn anchor_probe(resolved: &Path, roots: &NativeRoots) -> AnchorProbe {
    let Some((anchor_root, pinned_id, rel_parts)) = anchor_for_resolved(resolved, roots) else {
        return AnchorProbe {
            target: TargetProbe::Inaccessible,
            parent: None,
        };
    };

    let mut ancestors = Vec::new();
    let (mut current_dir, mut current_path, pending_to_root): (File, PathBuf, Vec<OsString>) =
        match open_existing_anchor_dir(&anchor_root) {
            Ok(dir) => {
                if let Some(expected_id) = pinned_id {
                    let Ok(actual_id) = dir_identity(&dir) else {
                        return AnchorProbe {
                            target: TargetProbe::Inaccessible,
                            parent: None,
                        };
                    };
                    if actual_id != expected_id {
                        return AnchorProbe {
                            target: TargetProbe::Other,
                            parent: None,
                        };
                    }
                }
                (dir, anchor_root.clone(), Vec::new())
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound && pinned_id.is_none() => {
                let mut missing = Vec::new();
                let mut cur = anchor_root.as_path();
                loop {
                    let Some(name) = cur.file_name() else {
                        return AnchorProbe {
                            target: TargetProbe::Inaccessible,
                            parent: None,
                        };
                    };
                    missing.push(name.to_os_string());
                    let Some(parent) = cur.parent() else {
                        return AnchorProbe {
                            target: TargetProbe::Inaccessible,
                            parent: None,
                        };
                    };
                    cur = parent;
                    match open_existing_anchor_dir(cur) {
                        Ok(dir) => {
                            missing.reverse();
                            break (dir, cur.to_path_buf(), missing);
                        }
                        Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                        Err(_) => {
                            return AnchorProbe {
                                target: TargetProbe::Inaccessible,
                                parent: None,
                            };
                        }
                    }
                }
            }
            Err(_) => {
                return AnchorProbe {
                    target: TargetProbe::Inaccessible,
                    parent: None,
                };
            }
        };

    if !pending_to_root.is_empty() {
        let Ok((dev, ino)) = dir_identity(&current_dir) else {
            return AnchorProbe {
                target: TargetProbe::Inaccessible,
                parent: None,
            };
        };
        return AnchorProbe {
            target: TargetProbe::Missing,
            parent: Some(DirectoryIdentity {
                path: current_path,
                dev,
                ino,
            }),
        };
    }

    let Some((leaf_name, parent_parts)) = rel_parts.split_last() else {
        let Ok((dev, ino)) = dir_identity(&current_dir) else {
            return AnchorProbe {
                target: TargetProbe::Inaccessible,
                parent: None,
            };
        };
        return AnchorProbe {
            target: TargetProbe::Directory { dev, ino },
            parent: None,
        };
    };

    for part in parent_parts {
        match open_child_dir(&current_dir, part) {
            Ok(next_dir) => {
                current_path = current_path.join(part);
                ancestors.push(current_dir);
                current_dir = next_dir;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let Ok((dev, ino)) = dir_identity(&current_dir) else {
                    return AnchorProbe {
                        target: TargetProbe::Inaccessible,
                        parent: None,
                    };
                };
                return AnchorProbe {
                    target: TargetProbe::Missing,
                    parent: Some(DirectoryIdentity {
                        path: current_path,
                        dev,
                        ino,
                    }),
                };
            }
            Err(error) => {
                let target = if is_reparse_or_link_error(&error) {
                    TargetProbe::Other
                } else {
                    TargetProbe::Inaccessible
                };
                return AnchorProbe {
                    target,
                    parent: None,
                };
            }
        }
    }

    let Ok((dev, ino)) = dir_identity(&current_dir) else {
        return AnchorProbe {
            target: TargetProbe::Inaccessible,
            parent: None,
        };
    };
    let target = probe_child_handle(&current_dir, leaf_name);
    let _ = ancestors;
    AnchorProbe {
        target,
        parent: Some(DirectoryIdentity {
            path: current_path,
            dev,
            ino,
        }),
    }
}

#[cfg(unix)]
fn verify_open_regular_file(
    file: &File,
    expected_identity: Option<(u64, u64)>,
) -> Result<(u64, u64, u64), AnchoredIoError> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().map_err(|_| AnchoredIoError::Inaccessible)?;
    if !meta.is_file() {
        return Err(AnchoredIoError::TargetChanged);
    }
    if meta.nlink() != 1 {
        return Err(AnchoredIoError::HardLink);
    }
    let dev = meta.dev();
    let ino = meta.ino();
    if let Some(expected) = expected_identity {
        if (dev, ino) != expected {
            return Err(AnchoredIoError::TargetChanged);
        }
    }
    Ok((dev, ino, meta.len()))
}

#[cfg(windows)]
fn verify_open_regular_file(
    file: &File,
    expected_identity: Option<(u64, u64)>,
) -> Result<(u64, u64, u64), AnchoredIoError> {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    if !crate::fs::windows::file_is_regular_disk(file) {
        return Err(AnchoredIoError::TargetChanged);
    }
    let (id, links, attrs) =
        crate::fs::windows::file_information(file).map_err(|_| AnchoredIoError::Inaccessible)?;
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return Err(AnchoredIoError::TargetChanged);
    }
    if links != 1 {
        return Err(AnchoredIoError::HardLink);
    }
    if let Some(expected) = expected_identity {
        if (id.device, id.inode) != expected {
            return Err(AnchoredIoError::TargetChanged);
        }
    }
    let len = file
        .metadata()
        .map_err(|_| AnchoredIoError::Inaccessible)?
        .len();
    Ok((id.device, id.inode, len))
}

#[cfg(not(any(unix, windows)))]
fn verify_open_regular_file(
    _file: &File,
    _expected_identity: Option<(u64, u64)>,
) -> Result<(u64, u64, u64), AnchoredIoError> {
    Err(AnchoredIoError::Inaccessible)
}

#[cfg(unix)]
fn open_leaf_read(parent: &File, leaf: &OsStr) -> io::Result<File> {
    use rustix::fs::{openat, Mode, OFlags};

    let fd = openat(
        parent,
        leaf,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io::Error::from)?;
    Ok(File::from(fd))
}

#[cfg(windows)]
fn open_leaf_read(parent: &File, leaf: &OsStr) -> io::Result<File> {
    crate::fs::windows::open_child_regular(parent, leaf)
}

#[cfg(not(any(unix, windows)))]
fn open_leaf_read(_parent: &File, _leaf: &OsStr) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "anchored reads are unavailable on this platform",
    ))
}

pub(crate) fn anchored_read(
    resolved: &Path,
    roots: &NativeRoots,
    expected_identity: Option<(u64, u64)>,
    offset: u64,
    max_bytes: usize,
) -> Result<Value, AnchoredIoError> {
    let opened = resolve_parent_handle(resolved, roots, false)?;
    let mut file = open_leaf_read(&opened.parent_dir, &opened.leaf_name).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound || is_reparse_or_link_error(&err) {
            AnchoredIoError::TargetChanged
        } else {
            AnchoredIoError::Inaccessible
        }
    })?;
    let (dev, ino, total_bytes) = verify_open_regular_file(&file, expected_identity)?;
    let clamped_offset = offset.min(total_bytes);
    file.seek(SeekFrom::Start(clamped_offset))
        .map_err(|_| AnchoredIoError::Inaccessible)?;
    let mut buf = Vec::new();
    (&file)
        .take(max_bytes as u64)
        .read_to_end(&mut buf)
        .map_err(|_| AnchoredIoError::Inaccessible)?;
    let bytes_read = buf.len() as u64;
    let eof = clamped_offset.saturating_add(bytes_read) >= total_bytes;
    Ok(json!({
        "content_base64": BASE64_STANDARD.encode(&buf),
        "bytes_read": bytes_read,
        "total_bytes": total_bytes,
        "eof": eof,
        "identity": {
            "dev": dev.to_string(),
            "ino": ino.to_string(),
        },
    }))
}

#[cfg(unix)]
fn open_leaf_access(parent: &File, leaf: &OsStr) -> io::Result<File> {
    use rustix::fs::{openat, Mode, OFlags};

    let fd = openat(
        parent,
        leaf,
        OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io::Error::from)?;
    Ok(File::from(fd))
}

#[cfg(windows)]
fn open_leaf_access(parent: &File, leaf: &OsStr) -> io::Result<File> {
    crate::fs::windows::open_child_regular_for_access(parent, leaf)
}

#[cfg(not(any(unix, windows)))]
fn open_leaf_access(_parent: &File, _leaf: &OsStr) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "anchored access checks are unavailable on this platform",
    ))
}

pub(crate) fn anchored_access(
    resolved: &Path,
    roots: &NativeRoots,
    expected_identity: (u64, u64),
) -> Result<Value, AnchoredIoError> {
    let opened = resolve_parent_handle(resolved, roots, false)?;
    let file = open_leaf_access(&opened.parent_dir, &opened.leaf_name).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound || is_reparse_or_link_error(&err) {
            AnchoredIoError::TargetChanged
        } else {
            AnchoredIoError::Inaccessible
        }
    })?;
    let (dev, ino, _) = verify_open_regular_file(&file, Some(expected_identity))?;
    Ok(json!({
        "ok": true,
        "identity": {
            "dev": dev.to_string(),
            "ino": ino.to_string(),
        },
    }))
}

#[cfg(unix)]
fn open_leaf_write(parent: &File, leaf: &OsStr, create_new: bool) -> io::Result<File> {
    use rustix::fs::{openat, Mode, OFlags};

    let flags = if create_new {
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC
    } else {
        OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC
    };
    let fd =
        openat(parent, leaf, flags, Mode::from_bits_truncate(0o666)).map_err(io::Error::from)?;
    Ok(File::from(fd))
}

#[cfg(windows)]
fn open_leaf_write(parent: &File, leaf: &OsStr, create_new: bool) -> io::Result<File> {
    crate::fs::windows::open_child_regular_for_write(parent, leaf, create_new)
}

#[cfg(not(any(unix, windows)))]
fn open_leaf_write(_parent: &File, _leaf: &OsStr, _create_new: bool) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "anchored writes are unavailable on this platform",
    ))
}

pub(crate) fn anchored_write(
    resolved: &Path,
    roots: &NativeRoots,
    expected_identity: Option<(u64, u64)>,
    content: &[u8],
    create_parents: bool,
) -> Result<Value, AnchoredIoError> {
    let create_new = expected_identity.is_none();
    let opened = resolve_parent_handle(resolved, roots, create_new && create_parents)?;
    let mut file =
        open_leaf_write(&opened.parent_dir, &opened.leaf_name, create_new).map_err(|err| {
            if err.kind() == io::ErrorKind::AlreadyExists
                || err.kind() == io::ErrorKind::NotFound
                || is_reparse_or_link_error(&err)
            {
                AnchoredIoError::TargetChanged
            } else {
                AnchoredIoError::Inaccessible
            }
        })?;
    // Verify regular file, single link, and exact identity BEFORE truncating or
    // writing so a swapped inode is never truncated.
    let (dev, ino, _) = verify_open_regular_file(&file, expected_identity)?;
    if !create_new {
        file.set_len(0).map_err(|_| AnchoredIoError::Inaccessible)?;
    }
    file.write_all(content)
        .map_err(|_| AnchoredIoError::Inaccessible)?;
    file.flush().map_err(|_| AnchoredIoError::Inaccessible)?;
    Ok(json!({
        "bytes_written": content.len(),
        "identity": {
            "dev": dev.to_string(),
            "ino": ino.to_string(),
        },
    }))
}
