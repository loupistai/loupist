//! Windows private snapshots and bounded writeback. Host operations use a held
//! directory and one literal child name. Only authorized files are copied to
//! the separate tree that the WASI worker can open.

#[path = "snapshot_windows_fs.rs"]
mod fs;

use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Foundation::ERROR_CANT_ACCESS_FILE,
    Storage::FileSystem::{
        FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NORMAL,
        FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
        FILE_ATTRIBUTE_RECALL_ON_OPEN, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_SYSTEM,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    },
};

use crate::{
    agent_harness::native_policy::{
        classify, resolve_links, NativeRoots, PathClass, WindowsPythonGrant, CREDENTIAL_HOME,
    },
    commands::export_trust,
    fs::{artifact_trust::app_executable, windows::filesystem_identity},
};

pub(super) use self::fs::Staging;
use self::fs::{Identity, Info, Security};
use super::{
    PythonError, MAX_FILE_BYTES, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_FILES, MAX_TREE_ENTRIES,
    MAX_WRITABLE_DIRS, MAX_WRITEBACK_BYTES, MAX_WRITEBACK_FILES,
};

const GUEST_OMIT_ATTRIBUTES: u32 =
    FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;
const HOST_OMIT_ATTRIBUTES: u32 = FILE_ATTRIBUTE_HIDDEN
    | FILE_ATTRIBUTE_SYSTEM
    | FILE_ATTRIBUTE_OFFLINE
    | FILE_ATTRIBUTE_RECALL_ON_OPEN
    | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;
const FILE_ATTRIBUTE_NOT_CONTENT_INDEXED: u32 = 0x0000_2000;
const FILE_ATTRIBUTE_NO_SCRUB_DATA: u32 = 0x0002_0000;
const FILE_ATTRIBUTE_PINNED: u32 = 0x0008_0000;
const PRESERVED_ATTRIBUTES: u32 = FILE_ATTRIBUTE_ARCHIVE
    | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED
    | FILE_ATTRIBUTE_NO_SCRUB_DATA
    | FILE_ATTRIBUTE_PINNED;
const BENIGN_ATTRIBUTES: u32 = FILE_ATTRIBUTE_NORMAL | PRESERVED_ATTRIBUTES;
const RESERVED_OUTPUTS: &str = "outputs";

#[derive(Debug)]
pub(crate) struct Prepared {
    staging: Staging,
    source: Option<Source>,
    writable: Vec<String>,
    pub(crate) omitted: Vec<String>,
    pub(crate) omitted_count: usize,
    pub(crate) scan_truncated: bool,
    pub(crate) untrusted_inputs: bool,
    pub(crate) has_file_inputs: bool,
}

#[derive(Debug)]
struct Source {
    roots: NativeRoots,
    root: Identity,
    protected: BTreeSet<Identity>,
    runtime: RuntimeProtection,
    private_staging: Identity,
    output_name: String,
    files: BTreeMap<String, FileStamp>,
    dirs: BTreeMap<String, Identity>,
    case_sensitive_dirs: BTreeMap<String, bool>,
}

#[derive(Clone, Debug)]
struct FileStamp {
    identity: Identity,
    digest: [u8; 32],
}

#[derive(Default)]
pub(crate) struct WriteReport {
    pub changed: Vec<String>,
    pub conflicts: Vec<Conflict>,
    pub artifacts: Vec<Artifact>,
    pub truncated: bool,
    visited: usize,
    bytes: u64,
    untrusted_inputs: bool,
}

pub(crate) struct Conflict {
    pub path: String,
    pub reason: &'static str,
}

pub(crate) struct Artifact {
    pub path: String,
    pub kind: &'static str,
    pub media_type: &'static str,
    pub bytes: u64,
    pub created: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Root {
    Workspace,
    Attachments,
    Scratch,
}

impl Root {
    fn prefix(self) -> &'static str {
        match self {
            Self::Workspace => "",
            Self::Attachments => "/attachments/",
            Self::Scratch => "/scratch/",
        }
    }

    fn admits(self, path: &Path, roots: &NativeRoots) -> bool {
        let classified = classify(path, roots);
        classified.path == path
            && match self {
                Self::Workspace => classified.class == PathClass::Workspace,
                Self::Attachments | Self::Scratch => matches!(
                    classified.class,
                    PathClass::Attachments | PathClass::Scratch | PathClass::Workspace
                ),
            }
    }
}

struct Candidate {
    root: usize,
    actual: String,
    guest: String,
    identity: Identity,
    length: u64,
    modified: i64,
}

struct ScanRoot<'a> {
    kind: Root,
    host: &'a File,
    guest: &'a File,
    logical: &'a Path,
    directories: BTreeMap<String, Identity>,
}

#[derive(Default)]
struct Scan {
    visited: usize,
    candidates: Vec<Candidate>,
    guest_case_sensitive: BTreeMap<(usize, String), bool>,
}

#[cfg(test)]
pub(crate) fn prepare_sealed() -> Result<Prepared, PythonError> {
    let prepared = Prepared::new(None)?;
    let _ = prepared.guest_roots(false, false, false)?;
    Ok(prepared)
}

pub(crate) fn prepare_sealed_with_fallback(fallback: &Path) -> Result<Prepared, PythonError> {
    let prepared = Prepared::new(Some(fallback))?;
    let _ = prepared.guest_roots(false, false, false)?;
    Ok(prepared)
}

#[cfg(test)]
pub(crate) fn prepare(
    roots: &NativeRoots,
    runtime: &Path,
    worker: &Path,
) -> Result<Prepared, PythonError> {
    prepare_inner(roots, runtime, worker, None)
}

pub(crate) fn prepare_with_fallback(
    roots: &NativeRoots,
    runtime: &Path,
    worker: &Path,
    fallback: &Path,
) -> Result<Prepared, PythonError> {
    prepare_inner(roots, runtime, worker, Some(fallback))
}

fn prepare_inner(
    roots: &NativeRoots,
    runtime: &Path,
    worker: &Path,
    fallback: Option<&Path>,
) -> Result<Prepared, PythonError> {
    let app = app_executable().map_err(snapshot_error)?;
    let (Some(install), Some(worker_directory)) = (app.parent(), worker.parent()) else {
        return Err(PythonError::failed("Python runtime is untrusted"));
    };
    let runtime = RuntimeProtection::new([install, runtime, worker_directory])?;
    let staging = staging_with_fallback(fallback).map_err(snapshot_error)?;
    prepare_snapshot(roots, runtime, staging)
}

fn staging_with_fallback(fallback: Option<&Path>) -> io::Result<Staging> {
    match Staging::new() {
        Ok(staging) => Ok(staging),
        Err(primary) => {
            let Some(fallback) = fallback else {
                return Err(primary);
            };
            let staging_root = fallback.join("staging");
            std::fs::create_dir_all(&staging_root)?;
            Staging::new_in(&staging_root)
        }
    }
}

#[derive(Debug, Default)]
struct RuntimeProtection {
    paths: BTreeSet<PathBuf>,
    identities: BTreeSet<Identity>,
    _guards: Vec<Vec<File>>,
}

impl RuntimeProtection {
    fn new(paths: impl IntoIterator<Item = impl AsRef<Path>>) -> Result<Self, PythonError> {
        let mut protection = Self::default();
        for path in paths {
            let path = path.as_ref();
            let guards = fs::open_absolute(path)
                .map_err(|_| PythonError::failed("Python runtime is untrusted"))?;
            let canonical = resolve_links(path)
                .ok_or_else(|| PythonError::failed("Python runtime is untrusted"))?;
            let identity = fs::info(guards.last().expect("runtime directory handle"))
                .map_err(|_| PythonError::failed("Python runtime is untrusted"))?
                .identity;
            protection.identities.insert(identity);
            protection.paths.insert(canonical);
            protection._guards.push(guards);
        }
        Ok(protection)
    }

    fn includes_path(&self, path: &Path) -> bool {
        self.paths
            .iter()
            .any(|protected| path.starts_with(protected))
    }

    fn includes_ancestor(&self, handles: &[File], private_staging: Identity) -> bool {
        handles.iter().any(|handle| {
            fs::info(handle).map_or(true, |info| {
                self.identities.contains(&info.identity) || info.identity == private_staging
            })
        })
    }
}

fn prepare_snapshot(
    roots: &NativeRoots,
    runtime: RuntimeProtection,
    staging: Staging,
) -> Result<Prepared, PythonError> {
    let private_staging = fs::info(staging.root()).map_err(snapshot_error)?.identity;
    let workspace_handles =
        open_grant(&roots.python_workspace, &roots.workspace).ok_or_else(|| {
            PythonError::failed("workspace changed while creating the snapshot; try again")
        })?;
    if runtime.includes_path(&roots.workspace)
        || runtime.includes_ancestor(&workspace_handles, private_staging)
    {
        return Err(PythonError::failed(
            "workspace overlaps the protected Python runtime or staging",
        ));
    }
    let host = workspace_handles.last().expect("workspace handle");
    let root = fs::info(host).map_err(snapshot_error)?.identity;
    let root_case_sensitive = fs::directory_is_case_sensitive(host).map_err(snapshot_error)?;
    let attachment_handles = open_grant(&roots.python_attachments, &roots.attachments);
    let scratch_handles = open_grant(&roots.python_scratch, &roots.scratch);
    let attachments_case_sensitive = attachment_handles
        .as_ref()
        .and_then(|handles| handles.last())
        .and_then(|dir| fs::directory_is_case_sensitive(dir).ok())
        .unwrap_or(false);
    let scratch_case_sensitive = scratch_handles
        .as_ref()
        .and_then(|handles| handles.last())
        .and_then(|dir| fs::directory_is_case_sensitive(dir).ok())
        .unwrap_or(false);
    let mut prepared = Prepared::with_staging(staging);
    let (
        [workspace, attachments, scratch],
        [guest_workspace_cs, guest_attachments_cs, guest_scratch_cs],
    ) = prepared.guest_roots(
        root_case_sensitive,
        attachments_case_sensitive,
        scratch_case_sensitive,
    )?;
    let mut case_sensitive_dirs = BTreeMap::new();
    case_sensitive_dirs.insert(String::new(), root_case_sensitive);
    let mut source = Source {
        roots: roots.clone(),
        root,
        protected: protected_identities(roots),
        runtime,
        private_staging,
        output_name: RESERVED_OUTPUTS.into(),
        files: BTreeMap::new(),
        dirs: BTreeMap::new(),
        case_sensitive_dirs,
    };
    let mut trees = vec![ScanRoot {
        kind: Root::Workspace,
        host,
        guest: &workspace,
        logical: &roots.workspace,
        directories: BTreeMap::new(),
    }];
    let mut tree_root_cs = vec![guest_workspace_cs];
    for (kind, handles, guest, logical, guest_cs) in [
        (
            Root::Attachments,
            attachment_handles.as_ref(),
            &attachments,
            &roots.attachments,
            guest_attachments_cs,
        ),
        (
            Root::Scratch,
            scratch_handles.as_ref(),
            &scratch,
            &roots.scratch,
            guest_scratch_cs,
        ),
    ] {
        if let Some(handles) = handles.filter(|handles| {
            !source.runtime.includes_path(logical)
                && !source.runtime.includes_ancestor(handles, private_staging)
        }) {
            let host = handles.last().expect("optional grant handle");
            trees.push(ScanRoot {
                kind,
                host,
                guest,
                logical,
                directories: BTreeMap::new(),
            });
            tree_root_cs.push(guest_cs);
        }
    }
    let mut scan = Scan::default();
    for (index, root_guest_cs) in tree_root_cs.into_iter().enumerate() {
        scan.guest_case_sensitive
            .insert((index, String::new()), root_guest_cs);
    }
    for (index, tree) in trees.iter_mut().enumerate() {
        let (host, guest) = (tree.host, tree.guest);
        scan.tree(
            index,
            tree,
            host,
            guest,
            "",
            "",
            0,
            &mut source,
            &mut prepared,
        )?;
    }
    if !prepared
        .writable
        .iter()
        .any(|name| name == RESERVED_OUTPUTS)
    {
        fs::make_directory_with_case(
            &workspace,
            RESERVED_OUTPUTS.as_ref(),
            root_case_sensitive,
            guest_workspace_cs,
        )
        .map_err(snapshot_error)?;
        prepared.writable.push(RESERVED_OUTPUTS.into());
    }
    prepared.writable.sort_unstable();
    scan.copy_files(&trees, &mut source, &mut prepared)?;
    prepared.source = Some(source);
    Ok(prepared)
}

fn open_grant(grant: &WindowsPythonGrant, logical: &Path) -> Option<Vec<File>> {
    let expected = grant.identity.as_ref()?;
    let handles = fs::open_workspace_absolute(&grant.declared).ok()?;
    if &filesystem_identity(handles.last()?).ok()? != expected {
        return None;
    }
    let logical_handles = fs::open_workspace_absolute(logical).ok()?;
    (&filesystem_identity(logical_handles.last()?).ok()? == expected).then_some(handles)
}

impl Prepared {
    fn new(fallback: Option<&Path>) -> Result<Self, PythonError> {
        let staging = staging_with_fallback(fallback).map_err(snapshot_error)?;
        Ok(Self::with_staging(staging))
    }

    fn with_staging(staging: Staging) -> Self {
        Self {
            staging,
            source: None,
            writable: Vec::new(),
            omitted: Vec::new(),
            omitted_count: 0,
            scan_truncated: false,
            untrusted_inputs: false,
            has_file_inputs: false,
        }
    }

    fn guest_roots(
        &self,
        workspace_cs: bool,
        attachments_cs: bool,
        scratch_cs: bool,
    ) -> Result<([File; 3], [bool; 3]), PythonError> {
        let staging_cs = fs::directory_is_case_sensitive(self.staging.root()).unwrap_or(false);
        let (workspace, guest_workspace_cs) = fs::make_directory_with_case(
            self.staging.root(),
            "workspace".as_ref(),
            workspace_cs,
            staging_cs,
        )
        .map_err(snapshot_error)?;
        let (attachments, guest_attachments_cs) = fs::make_directory_with_case(
            self.staging.root(),
            "attachments".as_ref(),
            attachments_cs,
            staging_cs,
        )
        .map_err(snapshot_error)?;
        let (scratch, guest_scratch_cs) = fs::make_directory_with_case(
            self.staging.root(),
            "scratch".as_ref(),
            scratch_cs,
            staging_cs,
        )
        .map_err(snapshot_error)?;
        let _ = fs::make_directory_with_case(
            &scratch,
            "matplotlib".as_ref(),
            scratch_cs,
            guest_scratch_cs,
        )
        .map_err(snapshot_error)?;
        Ok((
            [workspace, attachments, scratch],
            [guest_workspace_cs, guest_attachments_cs, guest_scratch_cs],
        ))
    }

    fn omit(&mut self, path: String, subtree: bool) {
        self.omitted_count = self.omitted_count.saturating_add(1);
        self.scan_truncated |= subtree;
        self.omitted.push(path);
        self.omitted.sort_unstable();
        self.omitted.truncate(32);
    }

    pub(crate) fn snapshot_dir(&self) -> &Path {
        self.staging.path()
    }

    pub(crate) fn writable_names(&self) -> &[String] {
        &self.writable
    }

    pub(crate) fn writeback(&self) -> Result<WriteReport, PythonError> {
        let mut report = WriteReport {
            untrusted_inputs: self.untrusted_inputs,
            ..WriteReport::default()
        };
        let Some(source) = &self.source else {
            return Ok(report);
        };
        let handles = open_grant(&source.roots.python_workspace, &source.roots.workspace);
        let host = handles.as_ref().and_then(|handles| handles.last());
        let Some(host) =
            host.filter(|host| fs::info(host).is_ok_and(|info| info.identity == source.root))
        else {
            report.conflict(".", "replaced");
            return Ok(report);
        };
        let guest =
            fs::directory(self.staging.root(), "workspace".as_ref()).map_err(writeback_error)?;
        let host_root_cs = source.parent_is_case_sensitive("");
        let guest_root_cs = fs::directory_is_case_sensitive(&guest).unwrap_or(false);
        for name in &self.writable {
            if report.truncated {
                break;
            }
            let actual = if name == RESERVED_OUTPUTS {
                &source.output_name
            } else {
                name
            };
            source.sync_directory(
                name,
                "",
                &source.roots.workspace.join(actual),
                name.as_ref(),
                actual.as_ref(),
                host,
                &guest,
                host_root_cs,
                guest_root_cs,
                &mut report,
            )?;
        }
        Ok(report)
    }
}

impl Scan {
    #[allow(clippy::too_many_arguments)] // Each tree has separate physical and guest paths.
    fn tree(
        &mut self,
        index: usize,
        tree: &mut ScanRoot<'_>,
        host: &File,
        guest: &File,
        actual_parent: &str,
        guest_parent: &str,
        depth: usize,
        source: &mut Source,
        prepared: &mut Prepared,
    ) -> Result<(), PythonError> {
        let workspace_top = tree.kind == Root::Workspace && depth == 0;
        let root_case_sensitive = source.case_sensitive_dirs.get("").copied().unwrap_or(true);
        let remaining = MAX_TREE_ENTRIES.saturating_sub(self.visited);
        let mut selected = BTreeMap::new();
        let mut outputs_file = false;
        fs::read_dir(host, |entry| {
            let Some(name) = entry.name.to_str().filter(|name| fs::safe_name(name)) else {
                return true;
            };
            let outputs = workspace_top
                && if root_case_sensitive {
                    name == RESERVED_OUTPUTS
                } else {
                    name.eq_ignore_ascii_case(RESERVED_OUTPUTS)
                };
            if outputs
                && !entry.directory()
                && entry.attrs & (HOST_OMIT_ATTRIBUTES | FILE_ATTRIBUTE_REPARSE_POINT) == 0
            {
                outputs_file = true;
                return false;
            }
            if entry.attrs & HOST_OMIT_ATTRIBUTES != 0 {
                return true;
            }
            let logical = tree.logical.join(join(actual_parent, name));
            if source.runtime.includes_path(&logical) || !tree.kind.admits(&logical, &source.roots)
            {
                return true;
            }
            selected.insert((!outputs, Reverse(entry.modified), name.to_owned()), entry);
            if selected.len() > remaining {
                let ((_, _, name), entry) = selected.pop_last().expect("selected entry");
                prepared.omit(
                    omission(tree.kind, &join(guest_parent, &name), entry.directory()),
                    entry.directory(),
                );
            }
            true
        })
        .map_err(snapshot_error)?;
        if outputs_file {
            return Err(PythonError::failed("workspace outputs must be a directory; rename the outputs file before running Python"));
        }
        let host_dir_cs = fs::directory_is_case_sensitive(host).unwrap_or(false);
        let guest_dir_cs = *self
            .guest_case_sensitive
            .get(&(index, guest_parent.to_owned()))
            .unwrap_or(&false);
        if host_dir_cs && !guest_dir_cs {
            let collisions = super::detect_case_collisions(selected.iter().map(
                |((outputs_key, _, name), _)| {
                    if workspace_top && !*outputs_key {
                        RESERVED_OUTPUTS
                    } else {
                        name.as_str()
                    }
                },
            ));
            if !collisions.is_empty() {
                return Err(PythonError::failed(
                    "workspace contains filenames differing only by case, which the staging directory cannot represent",
                ));
            }
        }
        for ((_, _, name), entry) in selected {
            let outputs = workspace_top
                && if root_case_sensitive {
                    name == RESERVED_OUTPUTS
                } else {
                    name.eq_ignore_ascii_case(RESERVED_OUTPUTS)
                };
            let guest_name = if outputs { RESERVED_OUTPUTS } else { &name };
            let actual = join(actual_parent, &name);
            let guest_path = join(guest_parent, guest_name);
            if self.visited >= MAX_TREE_ENTRIES || (entry.directory() && depth >= 32) {
                prepared.omit(
                    omission(tree.kind, &guest_path, entry.directory()),
                    entry.directory(),
                );
                continue;
            }
            self.visited += 1;
            let share = if entry.directory() {
                FILE_SHARE_READ | FILE_SHARE_WRITE
            } else {
                FILE_SHARE_READ
            };
            let (opened, info) =
                match checked_entry_with_case(host, &name, fs::HOST_READ, share, host_dir_cs) {
                    Ok(pair)
                        if pair.1.identity.index == entry.index
                            && pair.1.directory() == entry.directory() =>
                    {
                        pair
                    }
                    _ => {
                        prepared.omit(
                            omission(tree.kind, &guest_path, entry.directory()),
                            entry.directory(),
                        );
                        continue;
                    }
                };
            if outputs && !info.directory() {
                return Err(PythonError::failed("workspace outputs must be a directory; rename the outputs file before running Python"));
            }
            if info.identity == source.private_staging
                || source.runtime.identities.contains(&info.identity)
                || (tree.kind == Root::Workspace && source.protected.contains(&info.identity))
            {
                continue;
            }
            if entry.directory() {
                if workspace_top
                    && !outputs
                    && prepared.writable.len()
                        >= MAX_WRITABLE_DIRS
                            - usize::from(
                                !prepared
                                    .writable
                                    .iter()
                                    .any(|name| name == RESERVED_OUTPUTS),
                            )
                {
                    prepared.omit(omission(tree.kind, &guest_path, true), true);
                    continue;
                }
                if outputs {
                    source.output_name.clone_from(&name);
                }
                let child_host_cs = fs::directory_is_case_sensitive(&opened).unwrap_or(false);
                let (guest_child, child_guest_cs) = match fs::make_directory_with_case(
                    guest,
                    guest_name.as_ref(),
                    child_host_cs,
                    guest_dir_cs,
                ) {
                    Ok(pair) => pair,
                    Err(error)
                        if tree.kind == Root::Scratch
                            && actual == "matplotlib"
                            && error.kind() == io::ErrorKind::AlreadyExists =>
                    {
                        let dir = fs::directory_with_case(guest, guest_name.as_ref(), guest_dir_cs)
                            .map_err(snapshot_error)?;
                        let current_cs = fs::directory_is_case_sensitive(&dir).unwrap_or(false);
                        let cs = if current_cs != child_host_cs {
                            let writable = fs::open_directory_for_case_update(
                                guest,
                                guest_name.as_ref(),
                                guest_dir_cs,
                            )
                            .map_err(snapshot_error)?;
                            fs::set_directory_case_sensitive(&writable, child_host_cs)
                                .map_err(snapshot_error)?
                        } else {
                            current_cs
                        };
                        (dir, cs)
                    }
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                        prepared.omit(omission(tree.kind, &guest_path, true), true);
                        continue;
                    }
                    Err(error) => return Err(snapshot_error(error)),
                };
                self.guest_case_sensitive
                    .insert((index, guest_path.clone()), child_guest_cs);
                if workspace_top {
                    prepared.writable.push(guest_name.to_owned());
                }
                if tree.kind == Root::Workspace {
                    source.dirs.insert(guest_path.clone(), info.identity);
                    source
                        .case_sensitive_dirs
                        .insert(guest_path.clone(), child_host_cs);
                }
                tree.directories.insert(actual.clone(), info.identity);
                self.tree(
                    index,
                    tree,
                    &opened,
                    &guest_child,
                    &actual,
                    &guest_path,
                    depth + 1,
                    source,
                    prepared,
                )?;
            } else if info.regular && info.links == 1 {
                if entry.length > MAX_FILE_BYTES {
                    prepared.omit(omission(tree.kind, &guest_path, false), false);
                    continue;
                }
                self.candidates.push(Candidate {
                    root: index,
                    actual,
                    guest: guest_path,
                    identity: info.identity,
                    length: entry.length,
                    modified: entry.modified,
                });
            }
        }
        Ok(())
    }

    fn copy_files(
        &mut self,
        trees: &[ScanRoot<'_>],
        source: &mut Source,
        prepared: &mut Prepared,
    ) -> Result<(), PythonError> {
        self.candidates.sort_by_key(|candidate| {
            let tree = &trees[candidate.root];
            (
                !(tree.kind == Root::Workspace && candidate.guest.starts_with("outputs/")),
                Reverse(candidate.modified),
                omission(tree.kind, &candidate.guest, false),
            )
        });
        let mut bytes = 0;
        let mut files = 0;
        for item in &self.candidates {
            let tree = &trees[item.root];
            let max = MAX_FILE_BYTES.min(MAX_SNAPSHOT_BYTES.saturating_sub(bytes));
            let path = omission(tree.kind, &item.guest, false);
            if files >= MAX_SNAPSHOT_FILES || item.length > max {
                prepared.omit(path, false);
                continue;
            }
            let (parents, name) = parent_and_name(&item.actual);
            let mut held = Vec::new();
            let content = (|| {
                let host = checked_parent(
                    tree.host,
                    parents,
                    &tree.directories,
                    (tree.kind == Root::Workspace).then_some(source),
                    &mut held,
                )?;
                if !tree
                    .kind
                    .admits(&tree.logical.join(&item.actual), &source.roots)
                {
                    return None;
                }
                let host_parent_cs = fs::directory_is_case_sensitive(host).unwrap_or(false);
                let (file, info) = checked_entry_with_case(
                    host,
                    name,
                    fs::HOST_READ,
                    FILE_SHARE_READ,
                    host_parent_cs,
                )
                .ok()?;
                if !info.regular || info.links != 1 || info.identity != item.identity {
                    return None;
                }
                let bytes = read_limited(&file, max).ok()?;
                let after = fs::info(&file).ok()?;
                (after.links == 1
                    && after.attrs & HOST_OMIT_ATTRIBUTES == 0
                    && fs::handle_allows_local(&file).unwrap_or(false))
                .then_some(bytes)
            })();
            let Some(content) = content else {
                prepared.omit(path, false);
                continue;
            };
            let (parents, name) = parent_and_name(&item.guest);
            let mut held = Vec::new();
            let mut parent = tree.guest;
            let mut guest_rel = String::new();
            for component in parents.split('/').filter(|name| !name.is_empty()) {
                let parent_cs = *self
                    .guest_case_sensitive
                    .get(&(item.root, guest_rel.clone()))
                    .unwrap_or(&false);
                guest_rel = join(&guest_rel, component);
                held.push(
                    fs::directory_with_case(parent, component.as_ref(), parent_cs)
                        .map_err(snapshot_error)?,
                );
                parent = held.last().expect("guest directory");
            }
            let leaf_guest_cs = *self
                .guest_case_sensitive
                .get(&(item.root, guest_rel))
                .unwrap_or(&false);
            let mut output = fs::create_file_with_case(parent, name.as_ref(), None, leaf_guest_cs)
                .map_err(snapshot_error)?;
            output.write_all(&content).map_err(snapshot_error)?;
            let digest = hash(&content);
            prepared.untrusted_inputs |=
                export_trust::contains_at(&source.roots.app_data, &hex::encode(digest)).map_err(
                    |_| PythonError::failed("workspace input trust could not be checked"),
                )?;
            prepared.has_file_inputs = true;
            bytes += content.len() as u64;
            files += 1;
            if tree.kind == Root::Workspace && item.guest.contains('/') {
                source.files.insert(
                    item.guest.clone(),
                    FileStamp {
                        identity: item.identity,
                        digest,
                    },
                );
            }
        }
        Ok(())
    }
}

fn checked_parent<'a>(
    root: &'a File,
    relative: &str,
    expected: &BTreeMap<String, Identity>,
    source: Option<&Source>,
    handles: &'a mut Vec<File>,
) -> Option<&'a File> {
    let mut name = String::new();
    for child in relative.split('/').filter(|name| !name.is_empty()) {
        let parent_cs = source
            .map(|s| s.parent_is_case_sensitive(&name))
            .unwrap_or_else(|| {
                fs::directory_is_case_sensitive(handles.last().unwrap_or(root)).unwrap_or(false)
            });
        name = join(&name, child);
        let opened = fs::open_host_directory_with_case(
            handles.last().unwrap_or(root),
            child.as_ref(),
            parent_cs,
        )
        .ok()?;
        let info = fs::info(&opened).ok()?;
        if expected.get(&name) != Some(&info.identity)
            || info.attrs & HOST_OMIT_ATTRIBUTES != 0
            || !fs::handle_allows_local(&opened).unwrap_or(false)
        {
            return None;
        }
        handles.push(opened);
    }
    Some(handles.last().unwrap_or(root))
}

fn checked_entry_with_case(
    parent: &File,
    name: &str,
    access: u32,
    share: u32,
    case_sensitive: bool,
) -> io::Result<(File, Info)> {
    let file = fs::open_host_entry_with_case(parent, name.as_ref(), access, share, case_sensitive)?;
    let info = fs::info(&file)?;
    if info.attrs & HOST_OMIT_ATTRIBUTES != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    if !fs::handle_allows_local(&file)? {
        return Err(io::Error::from_raw_os_error(ERROR_CANT_ACCESS_FILE as i32));
    }
    Ok((file, info))
}

impl Source {
    fn parent_is_case_sensitive(&self, parent_source_path: &str) -> bool {
        // Fail closed: treat any unknown parent directory as case-sensitive.
        self.case_sensitive_dirs
            .get(parent_source_path)
            .copied()
            .unwrap_or(true)
    }

    fn dir_entry<'a>(
        &'a self,
        parent_source_path: &str,
        name: &str,
    ) -> Option<(&'a str, &'a Identity)> {
        let exact = join(parent_source_path, name);
        if let Some((key, identity)) = self.dirs.get_key_value(&exact) {
            return Some((key.as_str(), identity));
        }
        if self.parent_is_case_sensitive(parent_source_path) {
            return None;
        }
        let prefix = if parent_source_path.is_empty() {
            String::new()
        } else {
            format!("{parent_source_path}/")
        };
        let lower = name.to_lowercase();
        self.dirs
            .range(prefix.clone()..)
            .take_while(|(key, _)| key.starts_with(&prefix))
            .find(|(key, _)| {
                let rest = &key[prefix.len()..];
                !rest.contains('/') && rest.to_lowercase() == lower
            })
            .map(|(key, identity)| (key.as_str(), identity))
    }

    fn file_entry(&self, parent_source_path: &str, name: &str) -> Option<(&str, &FileStamp)> {
        let exact = join(parent_source_path, name);
        if let Some((key, stamp)) = self.files.get_key_value(&exact) {
            return Some((key, stamp));
        }
        if self.parent_is_case_sensitive(parent_source_path) {
            return None;
        }
        let prefix = if parent_source_path.is_empty() {
            String::new()
        } else {
            format!("{parent_source_path}/")
        };
        let lower = name.to_lowercase();
        self.files
            .range(prefix.clone()..)
            .take_while(|(key, _)| key.starts_with(&prefix))
            .find(|(key, _)| {
                let rest = &key[prefix.len()..];
                !rest.contains('/') && rest.to_lowercase() == lower
            })
            .map(|(key, stamp)| (key.as_str(), stamp))
    }

    fn writable_path(&self, target: &Path, snapshot_leaf: Option<&OsStr>) -> bool {
        let classified = classify(target, &self.roots);
        classified.class == PathClass::Workspace
            && !self.runtime.includes_path(target)
            && !self.runtime.includes_path(&classified.path)
            && (classified.path == target
                || snapshot_leaf.is_some_and(|leaf| {
                    classified.path.parent() == target.parent()
                        && classified.path.file_name() == Some(leaf)
                }))
    }

    #[allow(clippy::too_many_arguments)] // Guest and host output names may differ in case.
    fn sync_directory(
        &self,
        path: &str,
        source_parent: &str,
        target: &Path,
        guest_name: &OsStr,
        host_name: &OsStr,
        host_parent: &File,
        guest_parent: &File,
        host_parent_cs: bool,
        guest_parent_cs: bool,
        report: &mut WriteReport,
    ) -> Result<(), PythonError> {
        if path.split('/').count() > 32 {
            report.truncated = true;
            return Ok(());
        }
        let guest = match fs::directory_with_case(guest_parent, guest_name, guest_parent_cs) {
            Ok(dir) => dir,
            Err(error) => {
                report.conflict(
                    path,
                    if is_reparse(&error) {
                        "symlink"
                    } else {
                        "directory_removed"
                    },
                );
                return Ok(());
            }
        };
        let guest_cs = fs::directory_is_case_sensitive(&guest).unwrap_or(false);
        let expected_entry =
            name_from_os(guest_name).and_then(|name| self.dir_entry(source_parent, name));
        let expected = expected_entry.map(|(_, identity)| identity);
        let source_path = expected_entry.map(|(key, _)| key).unwrap_or(path);
        let host = match fs::open_host_entry_with_case(
            host_parent,
            host_name,
            fs::DIR_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            host_parent_cs,
        ) {
            Ok(host) => {
                let info = fs::info(&host).map_err(writeback_error)?;
                let reason = if !fs::handle_allows_local(&host).unwrap_or(false) {
                    Some("symlink")
                } else if !info.directory() {
                    Some("type")
                } else if info.attrs & HOST_OMIT_ATTRIBUTES != 0
                    || self.protected.contains(&info.identity)
                    || self.runtime.identities.contains(&info.identity)
                    || info.identity == self.private_staging
                    || !self.writable_path(target, None)
                {
                    Some("protected")
                } else if expected != Some(&info.identity) {
                    Some("replaced")
                } else {
                    None
                };
                if let Some(reason) = reason {
                    report.conflict(path, reason);
                    return Ok(());
                }
                host
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound && expected.is_none() => {
                if !self.writable_path(target, None) {
                    report.conflict(path, "protected");
                    return Ok(());
                }
                match fs::make_directory_with_case(host_parent, host_name, guest_cs, host_parent_cs)
                {
                    Ok((host, _)) => host,
                    Err(error) => {
                        report.conflict(path, conflict_for(&error));
                        return Ok(());
                    }
                }
            }
            Err(error) => {
                report.conflict(path, conflict_for(&error));
                return Ok(());
            }
        };
        let host_cs = fs::directory_is_case_sensitive(&host).unwrap_or(false);
        let mut entries = BTreeMap::new();
        let complete = fs::read_dir(&guest, |entry| {
            if report.visited == MAX_TREE_ENTRIES {
                return false;
            }
            report.visited += 1;
            if let Some(name) = entry.name.to_str().filter(|name| fs::safe_name(name)) {
                entries.insert(name.to_owned(), entry);
            }
            true
        })
        .map_err(writeback_error)?;
        if !complete {
            report.truncated = true;
            return Ok(());
        }
        let collisions = if host_cs {
            BTreeSet::new()
        } else {
            super::detect_case_collisions(entries.keys().map(String::as_str))
        };
        for name in &collisions {
            report.conflict(&join(path, name), "case_collision");
        }
        let collision_folded: BTreeSet<String> =
            collisions.iter().map(|n| n.to_lowercase()).collect();
        for (name, entry) in &entries {
            if report.truncated {
                return Ok(());
            }
            if collisions.contains(name) {
                continue;
            }
            let child_path = join(path, name);
            if entry.attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                report.conflict(&child_path, "symlink");
                continue;
            }
            if entry.attrs & GUEST_OMIT_ATTRIBUTES != 0 {
                report.conflict(&child_path, "protected");
                continue;
            }
            let target = target.join(name);
            if entry.directory() {
                self.sync_directory(
                    &child_path,
                    source_path,
                    &target,
                    name.as_ref(),
                    name.as_ref(),
                    &host,
                    &guest,
                    host_cs,
                    guest_cs,
                    report,
                )?;
            } else {
                self.sync_file(
                    &child_path,
                    source_path,
                    name,
                    &target,
                    &host,
                    &guest,
                    host_cs,
                    guest_cs,
                    entry,
                    report,
                )?;
            }
        }
        let dir_case_sensitive = self.parent_is_case_sensitive(source_path);
        let prefix = format!("{source_path}/");
        for (child, _) in self
            .dirs
            .range(prefix.clone()..)
            .take_while(|(child, _)| child.starts_with(&prefix))
        {
            let rest = &child[prefix.len()..];
            let still_present = if dir_case_sensitive {
                entries.contains_key(rest)
            } else {
                entries
                    .keys()
                    .any(|entry_name| entry_name.to_lowercase() == rest.to_lowercase())
            };
            if !rest.contains('/') && !still_present {
                report.conflict(child, "directory_removed");
            }
        }
        for (child, stamp) in self
            .files
            .range(prefix.clone()..)
            .take_while(|(child, _)| child.starts_with(&prefix))
        {
            if report.truncated {
                break;
            }
            let rest = &child[prefix.len()..];
            if rest.contains('/')
                || entries.contains_key(rest)
                || collision_folded.contains(&rest.to_lowercase())
            {
                continue;
            }
            if !dir_case_sensitive
                // A case-only rename or short-name alias in a case-insensitive folder
                // must never appear to be a deletion. Only confirmed absence permits one.
                && !fs::open_entry_with_case(
                    &guest,
                    rest.as_ref(),
                    fs::HOST_READ,
                    FILE_SHARE_READ,
                    guest_cs,
                )
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
            {
                continue;
            }
            self.delete_file(
                child,
                rest,
                &target.join(rest),
                &host,
                host_cs,
                stamp,
                report,
            )?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)] // Snapshot and destination handles have different grants.
    fn sync_file(
        &self,
        path: &str,
        source_parent: &str,
        name: &str,
        target: &Path,
        host: &File,
        guest: &File,
        host_cs: bool,
        guest_cs: bool,
        entry: &fs::Entry,
        report: &mut WriteReport,
    ) -> Result<(), PythonError> {
        let (guest_file, info) =
            match checked_entry_with_case(guest, name, fs::HOST_READ, FILE_SHARE_READ, guest_cs) {
                Ok(pair) => pair,
                Err(error) => {
                    report.conflict(path, conflict_for(&error));
                    return Ok(());
                }
            };
        if !info.regular || info.identity.index != entry.index {
            report.conflict(path, "replaced");
            return Ok(());
        }
        if info.links != 1 {
            report.conflict(path, "hard_link");
            return Ok(());
        }
        let source_entry = self.file_entry(source_parent, name);
        // NTFS canonicalizes an existing leaf to its on-disk spelling. Allow a
        // guest case-only edit to resolve to the exact name admitted at snapshot
        // time, in the same parent. validate_host still checks its ID and bytes.
        let snapshot_leaf = source_entry
            .filter(|_| !host_cs)
            .and_then(|(key, _)| Path::new(key).file_name());
        if !self.writable_path(target, snapshot_leaf) {
            let reparse = fs::open_host_entry_with_case(
                host,
                name.as_ref(),
                fs::HOST_READ,
                FILE_SHARE_READ,
                host_cs,
            )
            .is_err_and(|error| is_reparse(&error));
            report.conflict(path, if reparse { "symlink" } else { "protected" });
            return Ok(());
        }
        let bytes = match read_limited(&guest_file, MAX_FILE_BYTES) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                report.conflict(path, "too_large");
                return Ok(());
            }
            Err(error) => return Err(writeback_error(error)),
        };
        if !fs::info(&guest_file)
            .is_ok_and(|info| info.links == 1 && info.attrs & GUEST_OMIT_ATTRIBUTES == 0)
        {
            report.conflict(path, "hard_link");
            return Ok(());
        }
        let digest = hash(&bytes);
        let stamp = source_entry.map(|(_, stamp)| stamp);
        if stamp.is_some_and(|stamp| stamp.digest == digest) {
            return Ok(());
        }
        let existing =
            match checked_entry_with_case(host, name, fs::HOST_READ, FILE_SHARE_READ, host_cs) {
                Ok((file, info)) => {
                    if let Err(reason) = validate_host(&file, &info, stamp, false) {
                        report.conflict(path, reason);
                        return Ok(());
                    }
                    // Acquire a DELETE-capable guard and verify identity and bytes
                    // again after the sharing-mode transition.
                    drop(file);
                    let (file, info) = match checked_entry_with_case(
                        host,
                        name,
                        fs::FILE_MUTATE,
                        FILE_SHARE_READ,
                        host_cs,
                    ) {
                        Ok(pair) => pair,
                        Err(error) => {
                            report.conflict(path, conflict_for(&error));
                            return Ok(());
                        }
                    };
                    if let Err(reason) = validate_host(&file, &info, stamp, true) {
                        report.conflict(path, reason);
                        return Ok(());
                    }
                    Some(file)
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound && stamp.is_none() => None,
                Err(error) => {
                    report.conflict(path, conflict_for(&error));
                    return Ok(());
                }
            };
        if !report.fits(bytes.len() as u64) {
            return Ok(());
        }
        if report.untrusted_inputs {
            export_trust::record_digest(&self.roots.app_data, &hex::encode(digest))
                .map_err(|_| PythonError::failed("workspace output trust could not be retained"))?;
        }
        let created = existing.is_none();
        match publish(host, name, existing, &bytes, host_cs)? {
            Published::Written => report.record(path, bytes.len() as u64, created),
            Published::BackupRetained => {
                report.record(path, bytes.len() as u64, created);
                report.conflict(path, "backup_retained");
            }
            Published::Conflict(reason) => report.conflict(path, reason),
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn delete_file(
        &self,
        path: &str,
        name: &str,
        target: &Path,
        host: &File,
        host_cs: bool,
        stamp: &FileStamp,
        report: &mut WriteReport,
    ) -> Result<(), PythonError> {
        if !self.writable_path(target, None) {
            report.conflict(
                path,
                if fs::open_host_entry_with_case(
                    host,
                    name.as_ref(),
                    fs::HOST_READ,
                    FILE_SHARE_READ,
                    host_cs,
                )
                .is_err_and(|error| is_reparse(&error))
                {
                    "symlink"
                } else {
                    "protected"
                },
            );
            return Ok(());
        }
        let (file, info) =
            match checked_entry_with_case(host, name, fs::FILE_MUTATE, FILE_SHARE_READ, host_cs) {
                Ok(pair) => pair,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(error) => {
                    report.conflict(path, conflict_for(&error));
                    return Ok(());
                }
            };
        if let Err(reason) = validate_host(&file, &info, Some(stamp), true) {
            report.conflict(path, reason);
        } else if report.fits(0) {
            match fs::delete(&file) {
                Ok(()) => report.changed.push(path.into()),
                Err(error) => report.conflict(path, conflict_for(&error)),
            }
        }
        Ok(())
    }
}

fn validate_host(
    file: &File,
    info: &Info,
    stamp: Option<&FileStamp>,
    mutate: bool,
) -> Result<(), &'static str> {
    if !info.regular {
        return Err("type");
    }
    if info.links != 1 {
        return Err("hard_link");
    }
    let Some(stamp) = stamp else {
        return Err("host_changed");
    };
    if info.identity != stamp.identity {
        return Err("replaced");
    }
    if mutate && !ordinary_metadata(file, info) {
        return Err("protected");
    }
    if read_limited(file, MAX_FILE_BYTES).ok().as_deref().map(hash) != Some(stamp.digest) {
        return Err("host_changed");
    }
    if !fs::info(file).is_ok_and(|current| {
        current.links == 1
            && current.attrs & HOST_OMIT_ATTRIBUTES == 0
            && fs::handle_allows_local(file).unwrap_or(false)
    }) {
        return Err("hard_link");
    }
    Ok(())
}

fn ordinary_metadata(file: &File, info: &Info) -> bool {
    // Allow benign NTFS flags inherited on non-indexed drives and pinned files
    // while rejecting readonly, hidden, system, reparse (including cloud
    // placeholders so edits do not destroy OneDrive reparse state),
    // compressed, encrypted, sparse, or dehydrated stubs.
    info.attrs & !BENIGN_ATTRIBUTES == 0 && fs::only_primary_stream(file)
}

#[derive(Debug, PartialEq, Eq)]
enum Published {
    Written,
    BackupRetained,
    Conflict(&'static str),
}

/// Ship a synced, complete file by handle without replacing any existing
/// directory entry. For an edit, hold a DELETE-capable guard on the validated
/// old object and put it in a backup folder under its original basename first.
/// Restore only if the original name is vacant. Even if interrupted, the old
/// name and bytes remain identifiable in that folder.
fn publish(
    parent: &File,
    name: &str,
    old: Option<File>,
    bytes: &[u8],
    host_case_sensitive: bool,
) -> Result<Published, PythonError> {
    let security = match old.as_ref().map(Security::of_file).transpose() {
        Ok(security) => security,
        Err(_) => return Ok(Published::Conflict("protected")),
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let temp = format!(".loupist-pywrite-{id}");
    let backup = format!(".loupist-pybackup-{id}");
    let mut staged = match fs::create_file_with_case(
        parent,
        temp.as_ref(),
        security.as_ref(),
        host_case_sensitive,
    ) {
        Ok(file) => file,
        Err(error) => return Ok(publish_failure("staging file creation", &error)),
    };
    let name = OsStr::new(name);
    let mut backup_dir = None;
    let result = (|| {
        if let Some(security) = &security {
            let Ok(expected) = security.sddl() else {
                return Ok(Published::Conflict("protected"));
            };
            if !Security::of_file(&staged)
                .and_then(|actual| actual.sddl())
                .is_ok_and(|actual| actual == expected)
            {
                return Ok(Published::Conflict("protected"));
            }
        }
        staged
            .write_all(bytes)
            .and_then(|_| staged.sync_all())
            .map_err(writeback_error)?;
        if let Some(old) = &old {
            let Ok(info) = fs::info(old) else {
                return Ok(Published::Conflict("host_changed"));
            };
            if info.links != 1 {
                return Ok(Published::Conflict("hard_link"));
            }
            if !ordinary_metadata(old, &info) {
                return Ok(Published::Conflict("protected"));
            }
            let preserved = info.attrs & PRESERVED_ATTRIBUTES;
            fs::set_creation_time(&staged, old).map_err(writeback_error)?;
            fs::set_preserved_attributes(&staged, preserved).map_err(writeback_error)?;
            let Ok(staged_info) = fs::info(&staged) else {
                return Ok(Published::Conflict("protected"));
            };
            if (staged_info.attrs & PRESERVED_ATTRIBUTES) != preserved {
                return Ok(Published::Conflict("protected"));
            }
            let (dir, _) = fs::make_directory_with_case(
                parent,
                backup.as_ref(),
                host_case_sensitive,
                host_case_sensitive,
            )
            .map_err(writeback_error)?;
            let move_result = fs::rename(old, Some(&dir), name);
            backup_dir = Some(dir);
            if let Err(error) = move_result {
                return Ok(publish_failure("move original into backup", &error));
            }
        }
        if let Err(error) = fs::rename(&staged, None, name) {
            let failure = publish_failure("publish staged file", &error);
            if let Some(old) = &old {
                if let Err(error) = fs::rename(old, Some(parent), name) {
                    publish_failure("restore guarded backup", &error);
                    return Ok(Published::Conflict("host_changed_backup_retained"));
                }
            }
            return Ok(failure);
        }
        if old.as_ref().is_some_and(|old| fs::delete(old).is_err()) {
            return Ok(Published::BackupRetained);
        }
        Ok(Published::Written)
    })();
    drop(old);
    if !matches!(result, Ok(Published::Written | Published::BackupRetained)) {
        let _ = fs::delete(&staged);
    }
    if let Some(dir) = backup_dir {
        // A nonempty backup is intentionally retained if rollback or old-file
        // deletion failed. Directory disposition cannot erase its contents.
        let _ = fs::remove_owned_directory(parent, backup.as_ref(), dir);
    }
    result
}

fn publish_failure(_operation: &str, error: &io::Error) -> Published {
    #[cfg(test)]
    eprintln!(
        "Windows Python writeback {_operation}: error {:?}",
        error.raw_os_error()
    );
    Published::Conflict(conflict_for(error))
}

impl WriteReport {
    fn conflict(&mut self, path: &str, reason: &'static str) {
        self.conflicts.push(Conflict {
            path: path.into(),
            reason,
        });
    }

    fn fits(&mut self, bytes: u64) -> bool {
        if self.changed.len() >= MAX_WRITEBACK_FILES
            || self.bytes.saturating_add(bytes) > MAX_WRITEBACK_BYTES
        {
            self.truncated = true;
        }
        !self.truncated
    }

    fn record(&mut self, path: &str, bytes: u64, created: bool) {
        self.changed.push(path.into());
        self.bytes += bytes;
        let (kind, media_type) = match path.rsplit('.').next() {
            Some("png") => ("chart", "image/png"),
            Some("json") => ("file", "application/json"),
            Some("csv") => ("file", "text/csv"),
            Some("svg") => ("file", "image/svg+xml"),
            Some("txt" | "md") => ("file", "text/plain"),
            _ => ("file", "application/octet-stream"),
        };
        self.artifacts.push(Artifact {
            path: path.into(),
            kind,
            media_type,
            bytes,
            created,
        });
    }
}

fn protected_identities(roots: &NativeRoots) -> BTreeSet<Identity> {
    let mut paths = vec![
        roots.app_data.clone(),
        roots.loupist_data.clone(),
        roots.scratch.clone(),
        roots.attachments.clone(),
        roots.global.clone(),
        roots.global.join("skills"),
        roots.workspace.join(".git"),
    ];
    if let Some(skills) = &roots.agent_skills {
        paths.push(skills.clone());
    }
    if let Some(reserved) = &roots.agent_skills_reserved {
        paths.push(reserved.clone());
        if let Some(parent) = reserved.parent() {
            if parent != roots.workspace {
                paths.push(parent.to_path_buf());
            }
        }
    }
    if let Some(home) = &roots.home {
        paths.push(home.clone());
        paths.extend(CREDENTIAL_HOME.iter().map(|(name, _)| home.join(name)));
    }
    paths
        .into_iter()
        .filter_map(|path| {
            let canonical = crate::agent_harness::native_policy::resolve_links(&path)?;
            if let Ok(handles) = fs::open_absolute(&canonical) {
                fs::info(handles.last()?).ok().map(|info| info.identity)
            } else {
                let handles = fs::open_absolute(canonical.parent()?).ok()?;
                let entry = fs::open_entry(
                    handles.last()?,
                    canonical.file_name()?,
                    fs::HOST_READ,
                    FILE_SHARE_READ,
                )
                .ok()?;
                fs::info(&entry).ok().map(|info| info.identity)
            }
        })
        .collect()
}

fn is_reparse(error: &io::Error) -> bool {
    error.raw_os_error() == Some(ERROR_CANT_ACCESS_FILE as i32)
}

fn conflict_for(error: &io::Error) -> &'static str {
    if is_reparse(error) {
        "symlink"
    } else if error.kind() == io::ErrorKind::NotFound {
        "replaced"
    } else {
        "host_changed"
    }
}

fn read_limited(file: &File, max: u64) -> io::Result<Vec<u8>> {
    if file.metadata()?.len() > max {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut content = Vec::new();
    file.take(max + 1).read_to_end(&mut content)?;
    if content.len() as u64 > max {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(content)
}

fn hash(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

fn omission(root: Root, path: &str, directory: bool) -> String {
    format!(
        "{}{path}{}",
        root.prefix(),
        if directory { "/" } else { "" }
    )
}

fn name_from_os(name: &OsStr) -> Option<&str> {
    name.to_str()
}

fn parent_and_name(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

fn snapshot_error(_: io::Error) -> PythonError {
    PythonError::failed("workspace snapshot failed")
}

fn writeback_error(_: io::Error) -> PythonError {
    PythonError::failed("workspace writeback failed")
}

#[cfg(test)]
#[path = "snapshot_windows_tests.rs"]
mod tests;
