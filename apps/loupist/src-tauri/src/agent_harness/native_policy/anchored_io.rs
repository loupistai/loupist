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

use super::{below, classify, BoundRootAnchor, NativeRoots, NativeTool, PathClass, TargetProbe};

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
pub(crate) struct AnchoredReadResult {
    pub(crate) payload: Value,
    pub(crate) untrusted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NativeIoRequest {
    Read {
        grant_id: String,
        expected_identity: Option<(u64, u64)>,
        offset: u64,
        max_bytes: usize,
    },
    Access {
        grant_id: String,
        expected_identity: (u64, u64),
    },
    Write {
        grant_id: String,
        expected_identity: Option<(u64, u64)>,
        expected_parent: Option<DirectoryIdentity>,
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
        let grant_id = parse_grant_id(obj.get("grant_id")?)?;
        match op {
            "read" if matches!(tool, NativeTool::Read | NativeTool::Grep | NativeTool::Edit) => {
                if obj.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "op" | "grant_id" | "offset" | "max_bytes" | "expected_identity"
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
                    grant_id,
                    expected_identity,
                    offset,
                    max_bytes,
                }))
            }
            "access" if tool == NativeTool::Edit => {
                if obj
                    .keys()
                    .any(|key| !matches!(key.as_str(), "op" | "grant_id" | "expected_identity"))
                {
                    return None;
                }
                let expected_identity = parse_required_identity(obj.get("expected_identity")?)?;
                Some(Some(Self::Access {
                    grant_id,
                    expected_identity,
                }))
            }
            "write" if matches!(tool, NativeTool::Write | NativeTool::Edit) => {
                if obj.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "op" | "grant_id"
                            | "expected_identity"
                            | "expected_parent"
                            | "content_base64"
                            | "create_parents"
                    )
                }) {
                    return None;
                }
                let expected_identity = match obj.get("expected_identity")? {
                    Value::Null if tool == NativeTool::Write => None,
                    Value::Null => return None,
                    v => Some(parse_required_identity(v)?),
                };
                let expected_parent = match obj.get("expected_parent") {
                    None => None,
                    Some(Value::Null) => return None,
                    Some(v) => Some(parse_directory_identity(v)?),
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
                    grant_id,
                    expected_identity,
                    expected_parent,
                    content,
                    create_parents,
                }))
            }
            _ => None,
        }
    }
}

fn parse_grant_id(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    if text.is_empty()
        || text.len() > 128
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return None;
    }
    Some(text.to_owned())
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

fn parse_directory_identity(value: &Value) -> Option<DirectoryIdentity> {
    let obj = value.as_object()?;
    if obj
        .keys()
        .any(|key| !matches!(key.as_str(), "path" | "identity"))
    {
        return None;
    }
    let path = obj.get("path")?.as_str()?;
    if path.is_empty() || path.len() > super::MAX_PATH_BYTES || path.contains('\0') {
        return None;
    }
    let (dev, ino) = parse_required_identity(obj.get("identity")?)?;
    Some(DirectoryIdentity {
        path: PathBuf::from(path),
        dev,
        ino,
    })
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

pub(crate) fn bind_root_anchor(
    path: &Path,
    allow_ancestor_fallback: bool,
) -> Option<BoundRootAnchor> {
    match open_existing_anchor_dir(path) {
        Ok(dir) => {
            let identity = dir_identity(&dir).ok()?;
            Some(BoundRootAnchor {
                existing_dir: path.to_path_buf(),
                identity,
                pending_tail: Vec::new(),
            })
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound && allow_ancestor_fallback => {
            let mut pending_tail = Vec::new();
            let mut cur = path;
            loop {
                let name = cur.file_name()?;
                pending_tail.push(name.to_os_string());
                cur = cur.parent()?;
                match open_existing_anchor_dir(cur) {
                    Ok(dir) => {
                        let identity = dir_identity(&dir).ok()?;
                        pending_tail.reverse();
                        return Some(BoundRootAnchor {
                            existing_dir: cur.to_path_buf(),
                            identity,
                            pending_tail,
                        });
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                    Err(_) => return None,
                }
            }
        }
        Err(_) => None,
    }
}

fn strip_lexical_prefix(target: &Path, root: &Path) -> Option<Vec<OsString>> {
    let rest = target.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for component in rest.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_os_string()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(parts)
}

fn anchor_for_resolved(
    resolved: &Path,
    roots: &NativeRoots,
) -> Option<(BoundRootAnchor, Vec<OsString>)> {
    let classified = classify(resolved, roots);
    match classified.class {
        PathClass::BundledSkill => {
            let root = roots.agent_skills.as_ref()?;
            let id = roots.agent_skills_identity?;
            let parts = relative_components(resolved, root)?;
            Some((
                BoundRootAnchor {
                    existing_dir: root.clone(),
                    identity: id,
                    pending_tail: Vec::new(),
                },
                parts,
            ))
        }
        PathClass::Attachments => {
            let anchor = roots.attachments_anchor.clone()?;
            Some((anchor, relative_components(resolved, &roots.attachments)?))
        }
        PathClass::Scratch => {
            let anchor = roots.scratch_anchor.clone()?;
            Some((anchor, relative_components(resolved, &roots.scratch)?))
        }
        PathClass::Instructions => {
            if let Some(parts) = relative_components(resolved, &roots.workspace) {
                Some((roots.workspace_anchor.clone()?, parts))
            } else {
                Some((
                    roots.global_anchor.clone()?,
                    relative_components(resolved, &roots.global)?,
                ))
            }
        }
        PathClass::Workspace => {
            let anchor = roots.workspace_anchor.clone()?;
            Some((anchor, relative_components(resolved, &roots.workspace)?))
        }
        PathClass::Outside => {
            for (anchor, root) in [
                (roots.scratch_anchor.as_ref(), &roots.scratch),
                (roots.attachments_anchor.as_ref(), &roots.attachments),
                (roots.global_anchor.as_ref(), &roots.global),
                (roots.workspace_anchor.as_ref(), &roots.workspace),
            ] {
                if let (Some(anchor), Some(parts)) = (anchor, strip_lexical_prefix(resolved, root))
                {
                    return Some((anchor.clone(), parts));
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(unix)]
fn open_dir_nofollow_unix(path: &Path) -> io::Result<File> {
    use rustix::fs::{open, Mode, OFlags};

    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "anchor root must be absolute",
        ));
    }
    let root_fd = open(
        "/",
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io::Error::from)?;
    let mut current = File::from(root_fd);
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(part) => {
                current = open_child_dir_nofollow_unix(&current, part)?;
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "anchor root contains an invalid component",
                ));
            }
        }
    }
    Ok(current)
}

#[cfg(unix)]
fn open_child_dir_nofollow_unix(parent: &File, name: &OsStr) -> io::Result<File> {
    use rustix::fs::{openat, statat, AtFlags, FileType, Mode, OFlags};

    match openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => Ok(File::from(fd)),
        Err(err) if err == rustix::io::Errno::NOTDIR => {
            // macOS returns ENOTDIR rather than ELOOP when O_DIRECTORY | O_NOFOLLOW
            // encounters a symlink; normalize symlinks to ELOOP for callers.
            if let Ok(stat) = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
                if FileType::from_raw_mode(stat.st_mode) == FileType::Symlink {
                    return Err(io::Error::from_raw_os_error(libc::ELOOP));
                }
            }
            Err(io::Error::from(err))
        }
        Err(err) => Err(io::Error::from(err)),
    }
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
    expected_parent: Option<&DirectoryIdentity>,
) -> Result<OpenedParent, AnchoredIoError> {
    resolve_parent_handle_inner(resolved, roots, create_parents, expected_parent, false)?
        .ok_or(AnchoredIoError::TargetChanged)
}

fn resolve_parent_handle_inner(
    resolved: &Path,
    roots: &NativeRoots,
    create_parents: bool,
    expected_parent: Option<&DirectoryIdentity>,
    missing_ok: bool,
) -> Result<Option<OpenedParent>, AnchoredIoError> {
    let Some((anchor, rel_parts)) = anchor_for_resolved(resolved, roots) else {
        return Err(AnchoredIoError::Inaccessible);
    };
    if rel_parts.is_empty() {
        return Err(AnchoredIoError::Inaccessible);
    }
    let mut all_parts = anchor.pending_tail;
    all_parts.extend(rel_parts);
    let Some((leaf_name, parent_parts)) = all_parts.split_last() else {
        return Err(AnchoredIoError::Inaccessible);
    };

    let pinned_depth = match expected_parent {
        Some(exp) => {
            let Some(exp_parts) = relative_components(&exp.path, &anchor.existing_dir) else {
                return Err(AnchoredIoError::TargetChanged);
            };
            if exp_parts.len() > parent_parts.len()
                || exp_parts
                    .iter()
                    .zip(&parent_parts[..exp_parts.len()])
                    .any(|(left, right)| left != right)
                || (!create_parents && exp_parts.len() != parent_parts.len())
            {
                return Err(AnchoredIoError::TargetChanged);
            }
            Some(exp_parts.len())
        }
        None => None,
    };

    let mut current_dir = match open_existing_anchor_dir(&anchor.existing_dir) {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(AnchoredIoError::TargetChanged);
        }
        Err(error) => return Err(map_open_error(&error, true)),
    };
    let root_id = dir_identity(&current_dir).map_err(|_| AnchoredIoError::Inaccessible)?;
    if root_id != anchor.identity {
        return Err(AnchoredIoError::TargetChanged);
    }
    if let (Some(exp), Some(0)) = (expected_parent, pinned_depth) {
        if root_id != (exp.dev, exp.ino) {
            return Err(AnchoredIoError::TargetChanged);
        }
    }

    let mut ancestors = Vec::new();
    for (idx, part) in parent_parts.iter().enumerate() {
        let must_exist = !create_parents || pinned_depth.is_some_and(|depth| idx < depth);
        let next = if must_exist {
            match open_child_dir(&current_dir, part) {
                Ok(next) => next,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    return if missing_ok {
                        Ok(None)
                    } else {
                        Err(AnchoredIoError::TargetChanged)
                    };
                }
                Err(err) => return Err(map_open_error(&err, true)),
            }
        } else {
            create_or_open_child_dir(&current_dir, part)
                .map_err(|err| map_open_error(&err, true))?
        };
        if let (Some(exp), Some(depth)) = (expected_parent, pinned_depth) {
            if idx + 1 == depth {
                let actual = dir_identity(&next).map_err(|_| AnchoredIoError::Inaccessible)?;
                if actual != (exp.dev, exp.ino) {
                    return Err(AnchoredIoError::TargetChanged);
                }
            }
        }
        ancestors.push(current_dir);
        current_dir = next;
    }

    Ok(Some(OpenedParent {
        parent_dir: current_dir,
        leaf_name: leaf_name.clone(),
        _ancestors: ancestors,
    }))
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
    let Some((anchor, rel_parts)) = anchor_for_resolved(resolved, roots) else {
        return AnchorProbe {
            target: TargetProbe::Inaccessible,
            parent: None,
        };
    };

    let mut current_dir = match open_existing_anchor_dir(&anchor.existing_dir) {
        Ok(dir) => dir,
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
    };
    let Ok(actual_id) = dir_identity(&current_dir) else {
        return AnchorProbe {
            target: TargetProbe::Inaccessible,
            parent: None,
        };
    };
    if actual_id != anchor.identity {
        return AnchorProbe {
            target: TargetProbe::Other,
            parent: None,
        };
    }

    let mut current_path = anchor.existing_dir;
    let mut all_parts = anchor.pending_tail;
    all_parts.extend(rel_parts);

    let Some((leaf_name, parent_parts)) = all_parts.split_last() else {
        return AnchorProbe {
            target: TargetProbe::Directory {
                dev: actual_id.0,
                ino: actual_id.1,
            },
            parent: None,
        };
    };

    let mut ancestors = Vec::new();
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

pub(crate) fn open_anchored_regular_for_trust_check(
    resolved: &Path,
    roots: &NativeRoots,
) -> Result<Option<File>, AnchoredIoError> {
    let Some(opened) = resolve_parent_handle_inner(resolved, roots, false, None, true)? else {
        return Ok(None);
    };
    let file = match open_leaf_read(&opened.parent_dir, &opened.leaf_name) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) if is_reparse_or_link_error(&err) => return Err(AnchoredIoError::TargetChanged),
        Err(_) => return Err(AnchoredIoError::Inaccessible),
    };
    verify_open_regular_file(&file, None)?;
    Ok(Some(file))
}

pub(crate) fn anchored_read(
    resolved: &Path,
    roots: &NativeRoots,
    expected_identity: Option<(u64, u64)>,
    offset: u64,
    max_bytes: usize,
    check_opened: impl FnOnce(&mut File, u64, &[u8], u64) -> Result<bool, AnchoredIoError>,
) -> Result<AnchoredReadResult, AnchoredIoError> {
    let opened = resolve_parent_handle(resolved, roots, false, None)?;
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
    let untrusted = check_opened(&mut file, clamped_offset, &buf, total_bytes)?;
    let bytes_read = buf.len() as u64;
    let eof = clamped_offset.saturating_add(bytes_read) >= total_bytes;
    Ok(AnchoredReadResult {
        payload: json!({
            "content_base64": BASE64_STANDARD.encode(&buf),
            "bytes_read": bytes_read,
            "total_bytes": total_bytes,
            "eof": eof,
            "identity": {
                "dev": dev.to_string(),
                "ino": ino.to_string(),
            },
        }),
        untrusted,
    })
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
    let opened = resolve_parent_handle(resolved, roots, false, None)?;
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
    expected_parent: Option<&DirectoryIdentity>,
    content: &[u8],
    create_parents: bool,
) -> Result<Value, AnchoredIoError> {
    let create_new = expected_identity.is_none();
    if create_new && expected_parent.is_none() {
        return Err(AnchoredIoError::TargetChanged);
    }
    let opened = resolve_parent_handle(
        resolved,
        roots,
        create_new && create_parents,
        expected_parent,
    )?;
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
