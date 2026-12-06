//! What a Pi native file tool (`read`, `ls`, `find`, `grep`, `write`, `edit`)
//! may do in one Chat reply, decided from the target's path class and how
//! much third-party text the model has seen (`docs/runtime/permissions.md`).
//! Every decision is Allow or Refuse: nothing here asks the user.

use std::{
    ffi::OsString,
    path::{Component, Path, PathBuf},
};

use serde_json::Value;

pub(crate) mod anchored_io;
pub mod search;

const MAX_PATH_BYTES: usize = 8 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeTool {
    Read,
    Ls,
    Find,
    Grep,
    Write,
    Edit,
}

impl NativeTool {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "read" => Self::Read,
            "ls" => Self::Ls,
            "find" => Self::Find,
            "grep" => Self::Grep,
            "write" => Self::Write,
            "edit" => Self::Edit,
            _ => return None,
        })
    }

    fn writes(self) -> bool {
        matches!(self, Self::Write | Self::Edit)
    }

    fn searches(self) -> bool {
        matches!(self, Self::Find | Self::Grep)
    }
}

/// One `native.authorize` call, parsed once at the broker boundary. A file
/// tool names its resolved target (the search root for `ls`, `find` and
/// `grep`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeRequest {
    pub tool: NativeTool,
    pub target: Option<PathBuf>,
}

impl NativeRequest {
    /// `{name, path, input?}`; `input` forwards model arguments for the broker's
    /// text check and never determines path authority. Unknown fields, a bad
    /// name, missing or oversized path, or a NUL byte are malformed.
    pub fn parse(params: &Value) -> Option<Self> {
        let object = params.as_object()?;
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "name" | "path" | "input" | "io"))
        {
            return None;
        }
        if object.get("input").is_some_and(|input| !input.is_object()) {
            return None;
        }
        if object.get("io").is_some_and(|io| !io.is_object()) {
            return None;
        }
        let tool = NativeTool::parse(object.get("name")?.as_str()?)?;
        let path = object.get("path")?.as_str()?;
        if path.is_empty() || path.len() > MAX_PATH_BYTES || path.contains('\0') {
            return None;
        }
        Some(Self {
            tool,
            target: Some(PathBuf::from(path)),
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct BoundRootAnchor {
    pub(crate) existing_dir: PathBuf,
    pub(crate) identity: (u64, u64),
    pub(crate) pending_tail: Vec<OsString>,
    pub(crate) retained_dir: Option<std::sync::Arc<std::fs::File>>,
    pub(crate) _retained_ancestors: Vec<std::sync::Arc<std::fs::File>>,
}

impl PartialEq for BoundRootAnchor {
    fn eq(&self, other: &Self) -> bool {
        self.existing_dir == other.existing_dir
            && self.identity == other.identity
            && self.pending_tail == other.pending_tail
    }
}

impl Eq for BoundRootAnchor {}

/// The folders one turn's policy is decided against, each with its existing
/// part canonicalized. `home` is absent when the host has no home directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeRoots {
    /// The selected workspace: the Loupist folder.
    pub workspace: PathBuf,
    /// The global instruction folder (`AGENTS.md` and `skills/**` live here).
    pub global: PathBuf,
    /// The app data root: credentials, Pi runtime files.
    pub app_data: PathBuf,
    /// This Loupist's data folder (`<workspace>/.loupist`): its database,
    /// attachments and activity log, beside the instruction files it holds.
    pub loupist_data: PathBuf,
    /// This run's `TMPDIR` under the Chat's Pi runtime folder.
    pub scratch: PathBuf,
    /// This Chat's attachment folder, which the host asks the model to read.
    pub attachments: PathBuf,
    pub home: Option<PathBuf>,
    /// Only the bundled agent skills directory, never its parent or prompt.
    pub agent_skills: Option<PathBuf>,
    pub(crate) agent_skills_declared: Option<PathBuf>,
    pub(crate) agent_skills_reserved: Option<PathBuf>,
    pub(crate) agent_skills_identity: Option<(u64, u64)>,
    pub(crate) workspace_anchor: Option<BoundRootAnchor>,
    pub(crate) scratch_anchor: Option<BoundRootAnchor>,
    pub(crate) attachments_anchor: Option<BoundRootAnchor>,
    pub(crate) global_anchor: Option<BoundRootAnchor>,
    #[cfg(windows)]
    pub(crate) python_workspace: WindowsPythonGrant,
    #[cfg(windows)]
    pub(crate) python_scratch: WindowsPythonGrant,
    #[cfg(windows)]
    pub(crate) python_attachments: WindowsPythonGrant,
}

/// Native tools classify resolved paths. Python needs the original spelling
/// and the directory it named when the host established the grant.
#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WindowsPythonGrant {
    pub(crate) declared: PathBuf,
    pub(crate) identity: Option<crate::domain::RootFilesystemIdentity>,
}

#[cfg(windows)]
impl WindowsPythonGrant {
    fn bind(path: &Path) -> Self {
        use crate::fs::windows::{filesystem_identity, open_workspace_root};

        let identity = open_workspace_root(path)
            .and_then(|root| filesystem_identity(&root))
            .ok();
        Self {
            declared: path.to_path_buf(),
            identity,
        }
    }

    fn bind_private(path: &Path) -> Self {
        use crate::fs::windows::{filesystem_identity, open_private_directory_root};

        let identity = open_private_directory_root(path)
            .and_then(|root| filesystem_identity(&root))
            .ok();
        Self {
            declared: path.to_path_buf(),
            identity,
        }
    }
}

impl NativeRoots {
    pub fn new(
        workspace: &Path,
        global: &Path,
        app_data: &Path,
        loupist_data: &Path,
        scratch: &Path,
        attachments: &Path,
        home: Option<&Path>,
    ) -> Self {
        let workspace_resolved = resolved(workspace);
        let global_resolved = resolved(global);
        let app_data_resolved = resolved(app_data);
        let loupist_data_resolved = resolved(loupist_data);
        // Never pre-canonicalize private scratch or attachment roots before
        // binding; that would erase a symlink/junction before no-follow checks.
        let scratch_anchor =
            anchored_io::bind_private_root_anchor(scratch, &[(app_data, &app_data_resolved)], true);
        let attachments_anchor = anchored_io::bind_private_root_anchor(
            attachments,
            &[
                (loupist_data, &loupist_data_resolved),
                (app_data, &app_data_resolved),
            ],
            false,
        );
        let scratch_path = scratch_anchor
            .as_ref()
            .map(anchor_target_path)
            .unwrap_or_else(|| plain_path(lexical(scratch)));
        let attachments_path = attachments_anchor
            .as_ref()
            .map(|anchor| anchor.existing_dir.clone())
            .unwrap_or_else(|| plain_path(lexical(attachments)));
        Self {
            #[cfg(windows)]
            python_workspace: WindowsPythonGrant::bind(workspace),
            #[cfg(windows)]
            python_scratch: if scratch_anchor.is_some() {
                WindowsPythonGrant::bind_private(scratch)
            } else {
                WindowsPythonGrant {
                    declared: scratch.to_path_buf(),
                    identity: None,
                }
            },
            #[cfg(windows)]
            python_attachments: if attachments_anchor.is_some() {
                WindowsPythonGrant::bind_private(attachments)
            } else {
                WindowsPythonGrant {
                    declared: attachments.to_path_buf(),
                    identity: None,
                }
            },
            workspace_anchor: anchored_io::bind_root_anchor(&workspace_resolved, false),
            scratch_anchor,
            attachments_anchor,
            global_anchor: anchored_io::bind_root_anchor(&global_resolved, true),
            workspace: workspace_resolved,
            global: global_resolved,
            app_data: app_data_resolved,
            loupist_data: loupist_data_resolved,
            scratch: scratch_path,
            attachments: attachments_path,
            home: home.map(resolved),
            agent_skills: None,
            agent_skills_declared: None,
            agent_skills_reserved: None,
            agent_skills_identity: None,
        }
    }

    pub(crate) fn with_bound_workspace(
        mut self,
        bound: &crate::fs::loupist_root::BoundLoupistRoot,
    ) -> Self {
        let identity = bound.identity();
        let retained = bound.clone_directory_file().ok().map(std::sync::Arc::new);
        self.workspace_anchor = identity.as_ref().map(|id| BoundRootAnchor {
            existing_dir: self.workspace.clone(),
            identity: (id.device, id.inode),
            pending_tail: Vec::new(),
            retained_dir: retained,
            _retained_ancestors: Vec::new(),
        });
        #[cfg(windows)]
        {
            self.python_workspace = WindowsPythonGrant {
                declared: bound.path().to_path_buf(),
                identity,
            };
        }
        self
    }

    pub(crate) fn with_bound_scratch(
        mut self,
        declared: &Path,
        guard: &crate::fs::secure_delete::PrivateDirectoryGuard,
    ) -> Self {
        let binding = bind_guard_root(declared, guard);
        let id = binding.as_ref().map(|bound| bound.identity.clone());
        self.scratch = binding
            .as_ref()
            .map(|bound| bound.canonical.clone())
            .unwrap_or_else(|| plain_path(lexical(declared)));
        self.scratch_anchor = binding.map(|bound| BoundRootAnchor {
            existing_dir: bound.canonical,
            identity: (bound.identity.device, bound.identity.inode),
            pending_tail: Vec::new(),
            retained_dir: Some(bound.file),
            _retained_ancestors: bound.ancestors,
        });
        #[cfg(windows)]
        {
            self.python_scratch = WindowsPythonGrant {
                declared: declared.to_path_buf(),
                identity: id,
            };
        }
        let _ = id;
        self
    }

    pub(crate) fn with_bound_attachments(
        mut self,
        declared: &Path,
        guard: Option<&crate::fs::secure_delete::PrivateDirectoryGuard>,
    ) -> Self {
        let binding = guard.and_then(|g| bind_guard_root(declared, g));
        let id = binding.as_ref().map(|bound| bound.identity.clone());
        self.attachments = binding
            .as_ref()
            .map(|bound| bound.canonical.clone())
            .unwrap_or_else(|| plain_path(lexical(declared)));
        self.attachments_anchor = binding.map(|bound| BoundRootAnchor {
            existing_dir: bound.canonical,
            identity: (bound.identity.device, bound.identity.inode),
            pending_tail: Vec::new(),
            retained_dir: Some(bound.file),
            _retained_ancestors: bound.ancestors,
        });
        #[cfg(windows)]
        {
            self.python_attachments = WindowsPythonGrant {
                declared: declared.to_path_buf(),
                identity: id,
            };
        }
        let _ = id;
        self
    }

    #[cfg(windows)]
    pub(crate) fn with_python_workspace(
        mut self,
        declared: &Path,
        identity: Option<crate::domain::RootFilesystemIdentity>,
    ) -> Self {
        self.python_workspace = WindowsPythonGrant {
            declared: declared.to_path_buf(),
            identity,
        };
        self
    }

    pub fn with_agent_skills(mut self, root: &Path) -> Self {
        let declared = plain_path(lexical(root));
        let canonical = resolved(root);
        // Always retain both declared and resolved spellings so a failed bind
        // never exposes the sibling instruction directory or a late-created
        // skills directory as ordinary workspace content.
        self.agent_skills_declared = Some(declared);
        self.agent_skills_reserved = Some(canonical.clone());
        let PathIdentity::Found(id) = existing_identity(&canonical) else {
            self.agent_skills_identity = None;
            self.agent_skills = None;
            return self;
        };
        self.agent_skills_identity = Some(id);
        self.agent_skills = Some(canonical);
        self
    }
}

fn anchor_target_path(anchor: &BoundRootAnchor) -> PathBuf {
    anchor
        .pending_tail
        .iter()
        .fold(anchor.existing_dir.clone(), |path, part| path.join(part))
}

struct BoundGuardRoot {
    identity: crate::domain::RootFilesystemIdentity,
    canonical: PathBuf,
    file: std::sync::Arc<std::fs::File>,
    ancestors: Vec<std::sync::Arc<std::fs::File>>,
}

fn bind_guard_root(
    declared: &Path,
    guard: &crate::fs::secure_delete::PrivateDirectoryGuard,
) -> Option<BoundGuardRoot> {
    let identity = guard.identity().ok()?;
    let file = guard.try_clone_file().ok()?;
    #[cfg(windows)]
    let ancestors = guard
        .clone_ancestor_files()
        .ok()?
        .into_iter()
        .map(std::sync::Arc::new)
        .collect();
    #[cfg(not(windows))]
    let ancestors = Vec::new();
    let declared_lex = plain_path(lexical(declared));
    #[cfg(windows)]
    if crate::fs::windows::ensure_no_reparse_points(&declared_lex).is_err() {
        return None;
    }
    let meta = std::fs::symlink_metadata(&declared_lex).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    #[cfg(windows)]
    if crate::fs::windows::metadata_is_reparse(&meta) {
        return None;
    }
    let canonical = resolved(&declared_lex);
    if existing_identity(&canonical) != PathIdentity::Found((identity.device, identity.inode)) {
        return None;
    }
    Some(BoundGuardRoot {
        identity,
        canonical,
        file: std::sync::Arc::new(file),
        ancestors,
    })
}

/// First match wins, in this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathClass {
    /// Read-only bundled instructions and references below the sealed skills root.
    BundledSkill,
    /// A file a later turn loads as instructions or a Skill, plus the
    /// workspace's `.loupist/config.toml`.
    Instructions,
    /// This run's temporary folder.
    Scratch,
    /// This Chat's attachments: readable, never written.
    Attachments,
    /// Anything else under the app data root or the Loupist's data folder.
    AppPrivate,
    /// A credential store or shell startup file under the home folder: never
    /// read or written by file tools.
    Credentials,
    /// A git directory inside the workspace (`.git` as a file or folder and
    /// everything in it, the `hooks/**` and `config` of a bare `*.git`): never
    /// read or written.
    GitDir,
    Workspace,
    Outside,
    /// A symlink chain that loops or cannot be read: no tool touches it.
    Unresolvable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Classified {
    pub class: PathClass,
    /// The canonical target the decision was made about.
    pub path: PathBuf,
}

pub fn classify(path: &Path, roots: &NativeRoots) -> Classified {
    let raw = if path.is_absolute() {
        path.to_path_buf()
    } else {
        roots.workspace.join(path)
    };
    let raw_lexical = plain_path(lexical(&raw));
    let declared_bundle = roots
        .agent_skills_declared
        .as_ref()
        .is_some_and(|declared| under_or_indeterminate(&raw_lexical, declared))
        || roots
            .agent_skills_reserved
            .as_ref()
            .is_some_and(|reserved| under_or_indeterminate(&raw_lexical, reserved))
        || roots
            .agent_skills
            .as_ref()
            .is_some_and(|canonical| under_or_indeterminate(&raw_lexical, canonical));
    let declared_bundle_parent = !declared_bundle
        && (roots
            .agent_skills_declared
            .as_ref()
            .and_then(|declared| declared.parent())
            .is_some_and(|parent| under_or_indeterminate(&raw_lexical, parent))
            || roots
                .agent_skills_reserved
                .as_ref()
                .and_then(|reserved| reserved.parent())
                .is_some_and(|parent| under_or_indeterminate(&raw_lexical, parent))
            || roots
                .agent_skills
                .as_ref()
                .and_then(|canonical| canonical.parent())
                .is_some_and(|parent| under_or_indeterminate(&raw_lexical, parent)));
    let declared_git = git_dir(&raw_lexical, roots);
    let declared_disabled_skill = disabled_skill_path(&raw_lexical, roots);
    let Some(path) = resolve_links(&raw) else {
        return Classified {
            class: PathClass::Unresolvable,
            path: raw_lexical,
        };
    };
    let bundled = match (&roots.agent_skills, roots.agent_skills_identity) {
        (Some(root), Some(id)) => matches!(
            below_with_pinned_identity(&path, root, Some(id), existing_identity),
            Containment::Inside(_)
        ),
        _ => false,
    };
    let reserved_bundle_or_parent = |candidate: &Path| -> bool {
        roots.agent_skills_reserved.as_ref().is_some_and(|root| {
            under_or_indeterminate(candidate, &resolved(root))
                || root
                    .parent()
                    .is_some_and(|parent| under_or_indeterminate(candidate, &resolved(parent)))
        }) || roots
            .agent_skills
            .as_ref()
            .and_then(|root| root.parent())
            .is_some_and(|root| under_or_indeterminate(candidate, &resolved(root)))
    };
    let class = if declared_bundle && !bundled {
        if roots.agent_skills_identity.is_some() {
            PathClass::Outside
        } else {
            PathClass::AppPrivate
        }
    } else if credential(&path, roots.home.as_deref()) {
        PathClass::Credentials
    } else if declared_git
        || git_dir(&path, roots)
        || under_or_indeterminate(&path, &resolved(&roots.workspace.join(".git")))
    {
        PathClass::GitDir
    } else if declared_disabled_skill || disabled_skill_path(&path, roots) {
        PathClass::AppPrivate
    } else if bundled {
        PathClass::BundledSkill
    } else if declared_bundle_parent || reserved_bundle_or_parent(&path) {
        PathClass::AppPrivate
    } else if instruction_file(&path, roots) {
        PathClass::Instructions
    } else if matches!(
        below_with_bound_anchor(&path, roots.scratch_anchor.as_ref()),
        Containment::Inside(_)
    ) {
        PathClass::Scratch
    } else if matches!(
        below_with_bound_anchor(&path, roots.attachments_anchor.as_ref()),
        Containment::Inside(_)
    ) {
        PathClass::Attachments
    } else if app_private(&path, roots) || loupist_private(&path, roots) {
        PathClass::AppPrivate
    } else if matches!(
        below_with_bound_anchor(&path, roots.workspace_anchor.as_ref()),
        Containment::Inside(_)
    ) {
        PathClass::Workspace
    } else {
        PathClass::Outside
    };
    Classified { class, path }
}

/// The host can create the selected workspace inside its app-data namespace.
/// Only that strictly nested, trusted workspace is public content; its own
/// `.loupist` store remains private, as do every sibling and the app-data root.
fn app_private(target: &Path, roots: &NativeRoots) -> bool {
    let nested_workspace =
        below(&roots.workspace, &roots.app_data).is_some_and(|parts| !parts.is_empty());
    under_or_indeterminate(target, &roots.app_data)
        && !(nested_workspace
            && matches!(
                below_with_bound_anchor(target, roots.workspace_anchor.as_ref()),
                Containment::Inside(_)
            ))
}

/// The Loupist's data folder, except its Skills, which workspace discovery
/// loads like any Skill folder.
fn loupist_private(target: &Path, roots: &NativeRoots) -> bool {
    under_or_indeterminate(target, &roots.loupist_data)
        && !under(target, &roots.loupist_data.join("skills"))
}

/// How much third-party text can steer this turn's model.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exposure {
    Clean,
    /// This turn raised the untrusted-text tier.
    ThisTurn,
    /// This turn read a custom-connection result (the stronger tier).
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeRefusal {
    BundledSkill,
    /// The app's private data.
    AppPrivate,
    /// A credential store or startup file under the home folder.
    Credentials,
    /// Any access to a git directory.
    GitDir,
    /// A file with another name on disk can alias a protected file.
    HardLink,
    /// A search rooted above the app data root would descend into it.
    SearchCoversAppData,
    /// The target's metadata or identity could not be verified.
    Inaccessible,
    /// The target's symlink chain loops or cannot be read.
    Unresolvable,
    /// A file outside the Loupist folder, scratch and this Chat's attachments.
    Outside,
    /// A write to a file a later reply loads as instructions, after this
    /// reply read third-party text.
    InstructionsAfterUntrustedText,
    /// A write to a file that has another name on disk (a hard link), which
    /// can be an instruction file, after this reply read third-party text.
    HardLinkAfterUntrustedText,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeDecision {
    AllowFile {
        /// The canonical target, for the extension's write pin.
        resolved: PathBuf,
    },
    Refuse(NativeRefusal),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TargetProbe {
    Missing,
    NotADirectory,
    Inaccessible,
    Directory { dev: u64, ino: u64 },
    RegularFile { dev: u64, ino: u64, nlink: u64 },
    Other,
}

#[cfg(unix)]
pub(crate) fn probe_target(path: &Path) -> TargetProbe {
    use std::os::unix::fs::MetadataExt;
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => TargetProbe::RegularFile {
            dev: metadata.dev(),
            ino: metadata.ino(),
            nlink: metadata.nlink(),
        },
        Ok(metadata) if metadata.is_dir() => TargetProbe::Directory {
            dev: metadata.dev(),
            ino: metadata.ino(),
        },
        Ok(_) => TargetProbe::Other,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => TargetProbe::Missing,
        Err(error) if error.kind() == std::io::ErrorKind::NotADirectory => {
            TargetProbe::NotADirectory
        }
        Err(_) => TargetProbe::Inaccessible,
    }
}

#[cfg(windows)]
pub(crate) fn probe_target(path: &Path) -> TargetProbe {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const ERROR_DIRECTORY: i32 = 267;
    let file = match crate::fs::windows::open_for_attributes_no_reparse(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return TargetProbe::Missing,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotADirectory
                || error.raw_os_error() == Some(ERROR_DIRECTORY) =>
        {
            return TargetProbe::NotADirectory
        }
        Err(_) => return TargetProbe::Inaccessible,
    };
    let Ok((identity, links, attrs)) = crate::fs::windows::file_information(&file) else {
        return TargetProbe::Inaccessible;
    };
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return match crate::fs::windows::handle_is_allowed(
            &file,
            crate::fs::WindowsEntryPolicy::WorkspaceTraverseDirectory,
        ) {
            Ok(true) => TargetProbe::Directory {
                dev: identity.device,
                ino: identity.inode,
            },
            Ok(false) => TargetProbe::Other,
            Err(_) => TargetProbe::Inaccessible,
        };
    }
    match crate::fs::windows::handle_is_allowed(
        &file,
        crate::fs::WindowsEntryPolicy::WorkspaceLocalAccess,
    ) {
        Ok(true) => {
            if crate::fs::windows::file_is_regular_disk(&file) {
                TargetProbe::RegularFile {
                    dev: identity.device,
                    ino: identity.inode,
                    nlink: links as u64,
                }
            } else {
                TargetProbe::Other
            }
        }
        Ok(false) => TargetProbe::Other,
        Err(_) => TargetProbe::Inaccessible,
    }
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn probe_target(_path: &Path) -> TargetProbe {
    TargetProbe::Inaccessible
}

pub fn decide(request: &NativeRequest, roots: &NativeRoots, exposure: Exposure) -> NativeDecision {
    decide_with_probe(request, roots, exposure, probe_target)
}

pub(crate) fn decide_with_probe(
    request: &NativeRequest,
    roots: &NativeRoots,
    exposure: Exposure,
    probe: impl Fn(&Path) -> TargetProbe,
) -> NativeDecision {
    let Some(target) = request.target.as_deref() else {
        return NativeDecision::Refuse(NativeRefusal::AppPrivate);
    };
    let Classified { class, path } = classify(target, roots);
    let tool = request.tool;
    if tool.searches()
        && !matches!(class, PathClass::Scratch | PathClass::Attachments)
        && under_or_indeterminate(&roots.app_data, &path)
    {
        return NativeDecision::Refuse(NativeRefusal::SearchCoversAppData);
    }
    let refusal = match class {
        PathClass::BundledSkill if tool.writes() => NativeRefusal::BundledSkill,
        PathClass::Unresolvable => NativeRefusal::Unresolvable,
        PathClass::AppPrivate => NativeRefusal::AppPrivate,
        PathClass::Credentials => NativeRefusal::Credentials,
        PathClass::Outside => NativeRefusal::Outside,
        PathClass::Attachments if tool.writes() => NativeRefusal::AppPrivate,
        PathClass::GitDir => NativeRefusal::GitDir,
        PathClass::Instructions if tool.writes() && exposure != Exposure::Clean => {
            NativeRefusal::InstructionsAfterUntrustedText
        }
        PathClass::BundledSkill
        | PathClass::Scratch
        | PathClass::Attachments
        | PathClass::Instructions
        | PathClass::Workspace => match probe(&path) {
            TargetProbe::RegularFile { nlink, .. } if nlink > 1 => {
                if matches!(class, PathClass::Scratch | PathClass::Workspace)
                    && tool.writes()
                    && exposure != Exposure::Clean
                {
                    NativeRefusal::HardLinkAfterUntrustedText
                } else {
                    NativeRefusal::HardLink
                }
            }
            TargetProbe::NotADirectory
                if matches!(tool, NativeTool::Ls | NativeTool::Find | NativeTool::Grep) =>
            {
                return NativeDecision::AllowFile { resolved: path }
            }
            TargetProbe::NotADirectory | TargetProbe::Inaccessible | TargetProbe::Other => {
                NativeRefusal::Inaccessible
            }
            TargetProbe::Missing
            | TargetProbe::RegularFile { .. }
            | TargetProbe::Directory { .. } => return NativeDecision::AllowFile { resolved: path },
        },
    };
    NativeDecision::Refuse(refusal)
}

const ROOT_INSTRUCTIONS: &[&str] = &["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"];

fn disabled_skill_path(target: &Path, roots: &NativeRoots) -> bool {
    if crate::extension_availability::user_skills() {
        return false;
    }
    below(target, &roots.workspace).is_some_and(|parts| match parts.as_slice() {
        [folder, skills, ..] => {
            [".loupist", ".agents", ".pi"]
                .iter()
                .any(|name| named(folder, name))
                && named(skills, "skills")
        }
        _ => false,
    }) || below(target, &roots.global)
        .and_then(|parts| parts.into_iter().next())
        .is_some_and(|name| named(&name, "skills"))
        || roots.agent_skills_declared.as_ref().is_some_and(|root| {
            below(target, root)
                .and_then(|parts| parts.into_iter().next())
                .is_some_and(|name| named(&name, "skill-creator"))
                || under_or_indeterminate(target, &root.join("skill-creator"))
        })
        || roots.agent_skills.as_ref().is_some_and(|root| {
            below_with_pinned_identity(target, root, roots.agent_skills_identity, existing_identity)
                .into_parts()
                .and_then(|parts| parts.into_iter().next())
                .is_some_and(|name| named(&name, "skill-creator"))
        })
}

/// Matches what workspace discovery loads: root instructions,
/// `.loupist/AGENTS.md`, `.loupist/config.toml`, Skill entries (`skills/*.md`,
/// `skills/**/SKILL.md`) under `.loupist`, `.agents` and `.pi`, and the global
/// `AGENTS.md` and everything under the global `skills` folder. Names compare
/// without case so that a case-insensitive volume cannot spell them past the
/// rule; on a case-sensitive one that only refuses a few more writes.
fn instruction_file(target: &Path, roots: &NativeRoots) -> bool {
    let skill_entry = |rest: &[String]| match rest {
        [file] => file.to_lowercase().ends_with(".md"),
        [.., file] => named(file, "SKILL.md"),
        [] => false,
    };
    let workspace = below_with_bound_anchor(target, roots.workspace_anchor.as_ref())
        .into_parts()
        .is_some_and(|parts| match parts.as_slice() {
            [file] => ROOT_INSTRUCTIONS.iter().any(|name| named(file, name)),
            [folder, file] if named(folder, ".loupist") => {
                named(file, "AGENTS.md") || named(file, "config.toml")
            }
            [folder, skills, rest @ ..] => {
                [".loupist", ".agents", ".pi"]
                    .iter()
                    .any(|name| named(folder, name))
                    && named(skills, "skills")
                    && skill_entry(rest)
            }
            _ => false,
        });
    workspace
        || below_with_bound_anchor(target, roots.global_anchor.as_ref())
            .into_parts()
            .or_else(|| below(target, &roots.global))
            .is_some_and(|parts| match parts.as_slice() {
                [file] => named(file, "AGENTS.md"),
                [skills, ..] => named(skills, "skills"),
                _ => false,
            })
}

/// Whether a workspace-relative path names an ordinary research file. Host
/// tools that read or write a workspace file for the model (`workspace_capture`,
/// `dataset_import`, `dataset_export`) take only these: no dot-folder or
/// dotfile at any depth (`.loupist`, `.git`, `.agents`, `.pi`, `.env`), and a
/// write never creates a root instruction file.
pub fn ordinary_workspace_path(path: &str, write: bool) -> bool {
    !path.split('/').any(|part| part.starts_with('.'))
        && !(write && ROOT_INSTRUCTIONS.iter().any(|name| named(path, name)))
}

/// A path component against a known name, without case.
fn named(part: &str, name: &str) -> bool {
    part.eq_ignore_ascii_case(name)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    File,
    Tree,
}

/// Credential stores, cloud configs, keychains, shell startup files (which
/// often export keys) and the container runtimes' folders (their credentials
/// and their control sockets), relative to the home directory. Native file
/// tools never touch them.
pub const CREDENTIAL_HOME: &[(&str, Reach)] = &[
    (".ssh", Reach::Tree),
    (".gnupg", Reach::Tree),
    (".aws", Reach::Tree),
    (".config/gcloud", Reach::Tree),
    (".kube", Reach::Tree),
    (".docker", Reach::Tree),
    (".colima", Reach::Tree),
    (".lima", Reach::Tree),
    (".rd", Reach::Tree),
    (".netrc", Reach::File),
    (".git-credentials", Reach::File),
    (".npmrc", Reach::File),
    (".pypirc", Reach::File),
    (".config/gh", Reach::Tree),
    (".config/git", Reach::Tree),
    ("Library/Keychains", Reach::Tree),
    (".zshrc", Reach::File),
    (".zprofile", Reach::File),
    (".zshenv", Reach::File),
    (".zlogin", Reach::File),
    (".bashrc", Reach::File),
    (".bash_profile", Reach::File),
    (".profile", Reach::File),
    (".config/fish", Reach::Tree),
];

fn credential(target: &Path, home: Option<&Path>) -> bool {
    let Some(home) = home else { return false };
    let rest = below(target, home);
    CREDENTIAL_HOME.iter().any(|(entry, reach)| {
        // Also cover a credential store symlinked into the workspace. Path
        // spelling alone loses the protected home name after canonicalization.
        let real = resolved(&home.join(entry));
        let canonical = match reach {
            Reach::Tree => under_or_indeterminate(target, &real),
            Reach::File => {
                target == real
                    || matches!(
                        (existing_identity(target), existing_identity(&real)),
                        (PathIdentity::Found(a), PathIdentity::Found(b)) if a == b
                    )
            }
        };
        canonical
            || rest.as_ref().is_some_and(|rest| {
                let entry: Vec<&str> = entry.split('/').collect();
                rest.len() >= entry.len()
                    && rest[..entry.len()]
                        .iter()
                        .zip(&entry)
                        .all(|(part, name)| named(part, name))
                    && (*reach == Reach::Tree || rest.len() == entry.len())
            })
    })
}

/// A git directory inside the workspace: any path with a `.git` component
/// (the `.git` file or folder itself included), and the `hooks/**` and
/// `config` of a bare `*.git` or a submodule's `modules/<path>`. The host's
/// `git` runs hooks, filters and `core.fsmonitor` from there, so no tool
/// reads or writes it. Another repository's git directory is outside the workspace
/// and refused as such.
fn git_dir(target: &Path, roots: &NativeRoots) -> bool {
    let Some(parts) = below(target, &roots.workspace) else {
        return false;
    };
    parts.iter().enumerate().any(|(at, part)| {
        if named(part, ".git") {
            return true;
        }
        if !part.to_lowercase().ends_with(".git") {
            return false;
        }
        let mut rest = &parts[at + 1..];
        while rest.len() >= 2 && named(&rest[0], "modules") {
            rest = &rest[2..];
        }
        rest.first().is_some_and(|folder| named(folder, "hooks"))
            || (rest.len() == 1 && named(&rest[0], "config"))
    })
}

fn under(target: &Path, root: &Path) -> bool {
    matches!(
        below_with_identity(target, root, existing_identity),
        Containment::Inside(_)
    )
}

fn under_or_indeterminate(target: &Path, root: &Path) -> bool {
    !matches!(
        below_with_identity(target, root, existing_identity),
        Containment::Outside
    )
}

fn below_with_bound_anchor(target: &Path, anchor: Option<&BoundRootAnchor>) -> Containment {
    let Some(anchor) = anchor else {
        return Containment::Outside;
    };
    let containment = below_with_pinned_identity(
        target,
        &anchor.existing_dir,
        Some(anchor.identity),
        existing_identity,
    );
    if anchor.pending_tail.is_empty() {
        return containment;
    }
    match containment {
        Containment::Inside(parts) => {
            let tail_len = anchor.pending_tail.len();
            if parts.len() >= tail_len
                && parts[..tail_len]
                    .iter()
                    .zip(&anchor.pending_tail)
                    .all(|(part, expected)| OsString::from(part) == *expected)
            {
                Containment::Inside(parts[tail_len..].to_vec())
            } else {
                Containment::Outside
            }
        }
        other => other,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PathIdentity {
    Found((u64, u64)),
    Missing,
    Inaccessible,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Containment {
    Inside(Vec<String>),
    Outside,
    Indeterminate,
}

impl Containment {
    fn into_parts(self) -> Option<Vec<String>> {
        match self {
            Self::Inside(parts) => Some(parts),
            Self::Outside | Self::Indeterminate => None,
        }
    }
}

/// `target`'s components below `root` when one of `target`'s ancestors is
/// `root` by verified filesystem identity (never by case folding alone).
pub(crate) fn below(target: &Path, root: &Path) -> Option<Vec<String>> {
    below_with_identity(target, root, existing_identity).into_parts()
}

fn below_with_identity(
    target: &Path,
    root: &Path,
    lookup: impl Fn(&Path) -> PathIdentity,
) -> Containment {
    below_with_pinned_identity(target, root, None, lookup)
}

pub(crate) fn below_with_pinned_identity(
    target: &Path,
    root: &Path,
    pinned_identity: Option<(u64, u64)>,
    lookup: impl Fn(&Path) -> PathIdentity,
) -> Containment {
    if root.as_os_str().is_empty() {
        return Containment::Outside;
    }
    let root_components: Vec<Component<'_>> = root.components().collect();
    let target_components: Vec<Component<'_>> = target.components().collect();
    let target_parts = parts(target);

    let root_id = lookup(root);
    if let Some(expected_id) = pinned_identity {
        match root_id {
            PathIdentity::Found(actual) if actual == expected_id => {}
            _ => return Containment::Indeterminate,
        }
    }
    match root_id {
        PathIdentity::Found(rid) => {
            for (depth, ancestor) in target.ancestors().enumerate() {
                let Some(rest) = target_components.len().checked_sub(depth) else {
                    return Containment::Outside;
                };
                match lookup(ancestor) {
                    PathIdentity::Found(aid) if aid == rid => {
                        return Containment::Inside(target_parts[rest..].to_vec());
                    }
                    PathIdentity::Found(_) => {}
                    PathIdentity::Inaccessible => {
                        if components_potentially_equal(
                            &target_components[..rest],
                            &root_components,
                        ) {
                            return Containment::Indeterminate;
                        }
                    }
                    PathIdentity::Missing => {}
                }
            }
            Containment::Outside
        }
        PathIdentity::Inaccessible => {
            for (depth, _) in target.ancestors().enumerate() {
                let Some(rest) = target_components.len().checked_sub(depth) else {
                    return Containment::Outside;
                };
                if components_potentially_equal(&target_components[..rest], &root_components) {
                    return Containment::Indeterminate;
                }
            }
            Containment::Outside
        }
        PathIdentity::Missing => {
            // Walk up `root` to find its longest existing ancestor, then verify that
            // ancestor by identity and compare all missing tail components strictly.
            let mut root_ancestors = root.ancestors().enumerate();
            let mut existing_match = None;
            for (up, root_ancestor) in &mut root_ancestors {
                if root_ancestor.as_os_str().is_empty() {
                    break;
                }
                match lookup(root_ancestor) {
                    PathIdentity::Found(eid) => {
                        let keep = root_components.len().saturating_sub(up);
                        existing_match = Some((eid, &root_components[keep..]));
                        break;
                    }
                    PathIdentity::Inaccessible => return Containment::Indeterminate,
                    PathIdentity::Missing => {}
                }
            }
            if let Some((eid, tail)) = existing_match {
                for (depth, ancestor) in target.ancestors().enumerate() {
                    let Some(rest) = target_components.len().checked_sub(depth) else {
                        return Containment::Outside;
                    };
                    match lookup(ancestor) {
                        PathIdentity::Found(aid) if aid == eid => {
                            let end = rest.saturating_add(tail.len());
                            if end <= target_components.len()
                                && components_exact_eq(&target_components[rest..end], tail)
                            {
                                return Containment::Inside(target_parts[end..].to_vec());
                            }
                            return if end <= target_components.len()
                                && components_potentially_equal(&target_components[rest..end], tail)
                            {
                                Containment::Indeterminate
                            } else {
                                Containment::Outside
                            };
                        }
                        PathIdentity::Inaccessible => {
                            if rest <= root_components.len()
                                && components_potentially_equal(
                                    &target_components[..rest],
                                    &root_components[..rest],
                                )
                            {
                                return Containment::Indeterminate;
                            }
                        }
                        PathIdentity::Found(_) | PathIdentity::Missing => {}
                    }
                }
                Containment::Outside
            } else {
                for (depth, _) in target.ancestors().enumerate() {
                    let Some(rest) = target_components.len().checked_sub(depth) else {
                        return Containment::Outside;
                    };
                    if components_exact_eq(&target_components[..rest], &root_components) {
                        return Containment::Inside(target_parts[rest..].to_vec());
                    }
                    if components_potentially_equal(&target_components[..rest], &root_components) {
                        return Containment::Indeterminate;
                    }
                }
                Containment::Outside
            }
        }
    }
}

fn components_exact_eq(left: &[Component<'_>], right: &[Component<'_>]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right.iter())
            .all(|(a, b)| component_exact_eq(*a, *b))
}

fn component_exact_eq(left: Component<'_>, right: Component<'_>) -> bool {
    match (left, right) {
        (Component::Prefix(a), Component::Prefix(b)) => prefix_eq(a.kind(), b.kind()),
        _ => left == right,
    }
}

fn prefix_eq(left: std::path::Prefix<'_>, right: std::path::Prefix<'_>) -> bool {
    use std::path::Prefix;
    match (left, right) {
        (Prefix::Disk(a) | Prefix::VerbatimDisk(a), Prefix::Disk(b) | Prefix::VerbatimDisk(b)) => {
            a.eq_ignore_ascii_case(&b)
        }
        (
            Prefix::UNC(server_a, share_a) | Prefix::VerbatimUNC(server_a, share_a),
            Prefix::UNC(server_b, share_b) | Prefix::VerbatimUNC(server_b, share_b),
        ) => server_a.eq_ignore_ascii_case(server_b) && share_a == share_b,
        _ => left == right,
    }
}

fn components_potentially_equal(left: &[Component<'_>], right: &[Component<'_>]) -> bool {
    left.len() == right.len()
        && left.iter().zip(right.iter()).all(|(a, b)| {
            #[cfg(windows)]
            {
                match (a, b) {
                    (Component::Prefix(pa), Component::Prefix(pb)) => {
                        prefix_eq(pa.kind(), pb.kind())
                    }
                    (Component::Normal(na), Component::Normal(nb)) => {
                        na.to_string_lossy().to_lowercase() == nb.to_string_lossy().to_lowercase()
                    }
                    _ => a == b,
                }
            }
            #[cfg(not(windows))]
            {
                component_exact_eq(*a, *b)
            }
        })
}

fn parts(path: &Path) -> Vec<String> {
    path.components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect()
}

#[cfg(unix)]
fn existing_identity(path: &Path) -> PathIdentity {
    use std::os::unix::fs::MetadataExt;
    match std::fs::metadata(path) {
        Ok(metadata) => PathIdentity::Found((metadata.dev(), metadata.ino())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => PathIdentity::Missing,
        Err(_) => PathIdentity::Inaccessible,
    }
}

#[cfg(windows)]
fn existing_identity(path: &Path) -> PathIdentity {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    let file = match crate::fs::windows::open_for_attributes_no_reparse(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return PathIdentity::Missing,
        Err(_) => return PathIdentity::Inaccessible,
    };
    let Ok((identity, _, attrs)) = crate::fs::windows::file_information(&file) else {
        return PathIdentity::Inaccessible;
    };
    let policy = if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        crate::fs::WindowsEntryPolicy::WorkspaceTraverseDirectory
    } else {
        crate::fs::WindowsEntryPolicy::WorkspaceLocalAccess
    };
    match crate::fs::windows::handle_is_allowed(&file, policy) {
        Ok(true) => PathIdentity::Found((identity.device, identity.inode)),
        Ok(false) | Err(_) => PathIdentity::Inaccessible,
    }
}

#[cfg(not(any(unix, windows)))]
fn existing_identity(_path: &Path) -> PathIdentity {
    PathIdentity::Missing
}

/// A root's resolved form; a root that cannot be resolved keeps its lexical form.
fn resolved(path: &Path) -> PathBuf {
    resolve_links(path).unwrap_or_else(|| lexical(path))
}

/// Symlink hops a target may take before it counts as a loop.
const MAX_LINK_HOPS: usize = 40;

/// Lexically normalized, with the longest existing ancestor canonicalized. A
/// dangling symlink is followed to where it points, since that is where a
/// write through it lands. None for a link chain that loops or cannot be read.
pub fn resolve_links(path: &Path) -> Option<PathBuf> {
    let mut normal = lexical(path);
    for _ in 0..MAX_LINK_HOPS {
        let mut existing = normal.as_path();
        let mut rest: Vec<std::ffi::OsString> = Vec::new();
        loop {
            if let Ok(canonical) = existing.canonicalize() {
                return Some(rest.iter().rev().fold(plain_path(canonical), |path, part| {
                    if part == ".." {
                        path.parent().map(Path::to_path_buf).unwrap_or(path)
                    } else {
                        path.join(part)
                    }
                }));
            }
            if existing
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.file_type().is_symlink())
            {
                #[cfg(windows)]
                let target = normalize_windows_link_target(std::fs::read_link(existing).ok()?)?;
                #[cfg(not(windows))]
                let target = std::fs::read_link(existing).ok()?;
                let parent = existing.parent()?.canonicalize().ok()?;
                // `..` inside the link's target stays for the fold above, which
                // applies it after the symlinks before it are resolved.
                normal = rest
                    .iter()
                    .rev()
                    .fold(parent.join(target), |path, part| path.join(part));
                break;
            }
            match (existing.parent(), existing.file_name()) {
                (Some(parent), Some(name)) => {
                    rest.push(name.to_owned());
                    existing = parent;
                }
                _ => return Some(normal),
            }
        }
    }
    None
}

/// `.` and `..` removed without touching the disk.
fn lexical(path: &Path) -> PathBuf {
    let mut normal = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                normal.pop();
            }
            Component::CurDir => {}
            other => normal.push(other),
        }
    }
    normal
}

/// Windows canonical paths carry a verbatim prefix the extension's realpath
/// does not; both sides compare plain paths while preserving typed volume/device paths.
fn plain_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(normalized) = strip_windows_dos_device_namespace(&path) {
            return normalized;
        }
    }
    path
}

#[cfg(any(windows, test))]
fn strip_windows_dos_device_namespace(target: &Path) -> Option<PathBuf> {
    let text = target.to_str()?;
    let rest = text
        .strip_prefix(r"\\?\")
        .or_else(|| text.strip_prefix(r"\??\"))?;
    let bytes = rest.as_bytes();
    if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(br"UNC\") {
        // `bytes[..4]` is ASCII, so byte index 4 is always a UTF-8 boundary.
        let unc_rest = &rest[4..];
        let mut parts = unc_rest.splitn(3, ['\\', '/']);
        let server = parts.next().unwrap_or("");
        let share = parts.next().unwrap_or("");
        if !server.is_empty() && !share.is_empty() {
            return Some(PathBuf::from(format!(r"\\{unc_rest}")));
        }
        return None;
    }
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return Some(PathBuf::from(rest));
    }
    None
}

#[cfg(any(windows, test))]
fn normalize_windows_link_target(target: PathBuf) -> Option<PathBuf> {
    let text = target.to_str()?;
    if text.starts_with(r"\??\") || text.starts_with(r"\\?\") {
        return strip_windows_dos_device_namespace(&target);
    }
    if text.starts_with(r"\\.\") || text.starts_with(r"//./") || text.starts_with(r"//?/") {
        return None;
    }
    let bytes = text.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || !matches!(bytes[2], b'\\' | b'/'))
    {
        return None;
    }
    Some(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture {
        _temporary: tempfile::TempDir,
        roots: NativeRoots,
        home: PathBuf,
        other_chat_temp: PathBuf,
    }

    fn fixture() -> Fixture {
        let temporary = tempfile::tempdir().unwrap();
        let folder = |path: PathBuf| {
            std::fs::create_dir_all(&path).unwrap();
            path.canonicalize().unwrap()
        };
        let home = folder(temporary.path().join("home"));
        let app_data = folder(home.join("Library/Application Support/Loupist"));
        let workspace = folder(home.join("Research"));
        let loupist_data = folder(workspace.join(".loupist"));
        let runtime = app_data.join("loupists/loupist-a/pi-runtime");
        let scratch = folder(runtime.join("chat-a/temp"));
        let other_chat_temp = folder(runtime.join("chat-b/temp"));
        let attachments = folder(loupist_data.join("loupists/loupist-a/attachments/chat-a"));
        for path in [
            "loupist.sqlite3",
            "loupists/loupist-a/attachments/chat-b/brief.pdf.md",
            "loupists/loupist-a/activity/run-1.jsonl",
        ] {
            let file = loupist_data.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "x").unwrap();
        }
        for path in [
            "pi/auth.json",
            "pi/models.json",
            "custom-connections/connections.json",
            "skills/personal/SKILL.md",
            "skills/personal/helper.py",
            "AGENTS.md",
            "loupists/loupist-a/pi-runtime/chat-a/.pi/settings.json",
        ] {
            let file = app_data.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "x").unwrap();
        }
        for path in [
            "AGENTS.md",
            ".loupist/AGENTS.md",
            ".loupist/config.toml",
            ".loupist/skills/screen/SKILL.md",
            ".loupist/skills/screen/screen.py",
            "notes/plan.md",
            ".git/config",
            ".git/hooks/pre-commit",
        ] {
            let file = workspace.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "x").unwrap();
        }
        for path in [
            ".ssh/id_ed25519",
            ".zshrc",
            ".config/gcloud/credentials.db",
            "Documents/shared.csv",
            "other-repo/.git/config",
        ] {
            let file = home.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "x").unwrap();
        }
        std::fs::write(attachments.join("brief.pdf.md"), "x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(app_data.join("pi"), scratch.join("link-to-pi")).unwrap();
            // Dangling links: their targets do not exist.
            symlink(home.join(".zshenv"), workspace.join("report.md")).unwrap();
            symlink("../.zshenv", workspace.join("relative.md")).unwrap();
            symlink("report.md", workspace.join("chain.md")).unwrap();
            symlink(app_data.join("pi/secret.json"), workspace.join("db.md")).unwrap();
            symlink("loop.md", workspace.join("loop.md")).unwrap();
        }
        let roots = NativeRoots::new(
            &workspace,
            &app_data,
            &app_data,
            &loupist_data,
            &scratch,
            &attachments,
            Some(&home),
        );
        Fixture {
            _temporary: temporary,
            roots,
            home,
            other_chat_temp,
        }
    }

    fn request(tool: &str, path: impl AsRef<Path>) -> NativeRequest {
        NativeRequest::parse(&json!({"name": tool, "path": path.as_ref().to_string_lossy()}))
            .unwrap()
    }

    fn kind(decision: &NativeDecision) -> &'static str {
        match decision {
            NativeDecision::AllowFile { .. } => "allow",
            NativeDecision::Refuse(NativeRefusal::BundledSkill) => "refuse bundled_skill",
            NativeDecision::Refuse(NativeRefusal::AppPrivate) => "refuse app_private",
            NativeDecision::Refuse(NativeRefusal::Credentials) => "refuse credentials",
            NativeDecision::Refuse(NativeRefusal::GitDir) => "refuse git_dir",
            NativeDecision::Refuse(NativeRefusal::HardLink) => "refuse hard_link_alias",
            NativeDecision::Refuse(NativeRefusal::SearchCoversAppData) => "refuse search",
            NativeDecision::Refuse(NativeRefusal::Inaccessible) => "refuse inaccessible",
            NativeDecision::Refuse(NativeRefusal::Unresolvable) => "refuse unresolvable",
            NativeDecision::Refuse(NativeRefusal::Outside) => "refuse outside",
            NativeDecision::Refuse(NativeRefusal::InstructionsAfterUntrustedText) => {
                "refuse instructions"
            }
            NativeDecision::Refuse(NativeRefusal::HardLinkAfterUntrustedText) => "refuse hard_link",
        }
    }

    fn decided(request: &NativeRequest, roots: &NativeRoots, exposure: Exposure) -> &'static str {
        kind(&decide(request, roots, exposure))
    }

    #[test]
    fn bundled_skills_are_readable_but_cannot_escape_or_be_changed() {
        let f = fixture();
        let agent = f.roots.workspace.join("bundled-agent");
        let skills = agent.join("skills");
        std::fs::create_dir_all(skills.join("lens/references")).unwrap();
        let entry = skills.join("lens/SKILL.md");
        std::fs::write(&entry, "skill").unwrap();
        std::fs::write(agent.join("SYSTEM.md"), "private prompt").unwrap();
        let roots = f.roots.clone().with_agent_skills(&skills);
        for tool in ["read", "ls", "find", "grep"] {
            assert_eq!(
                decided(&request(tool, &entry), &roots, Exposure::ThisTurn),
                "allow"
            );
        }
        for tool in ["write", "edit"] {
            assert_eq!(
                decided(&request(tool, &entry), &roots, Exposure::Clean),
                "refuse bundled_skill"
            );
        }
        for path in [agent.join("SYSTEM.md"), skills.join("../SYSTEM.md")] {
            assert!(matches!(
                decide(&request("read", path), &roots, Exposure::Clean),
                NativeDecision::Refuse(_)
            ));
        }
        #[cfg(unix)]
        {
            let outside = f.roots.workspace.join("ordinary.txt");
            std::fs::write(&outside, "outside").unwrap();
            let alias = skills.join("lens/escape.md");
            std::os::unix::fs::symlink(&outside, &alias).unwrap();
            assert_eq!(
                decided(&request("read", alias), &roots, Exposure::Clean),
                "refuse outside"
            );
        }
    }

    #[test]
    fn managed_workspace_admits_content_but_keeps_app_state_private() {
        let mut f = fixture();
        let managed = f.roots.app_data.join("loupists/portfolio-012345678abc");
        std::fs::rename(&f.roots.workspace, &managed).unwrap();
        let managed_data = managed.join(".loupist");
        let managed_attachments = managed_data.join("loupists/loupist-a/attachments/chat-a");
        f.roots = NativeRoots::new(
            &managed,
            &f.roots.app_data,
            &f.roots.app_data,
            &managed_data,
            &f.roots.scratch,
            &managed_attachments,
            f.roots.home.as_deref(),
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                f.roots.app_data.join("pi"),
                managed.join("notes/private-link"),
            )
            .unwrap();
            std::fs::hard_link(
                f.roots.app_data.join("pi/auth.json"),
                managed.join("notes/auth-alias"),
            )
            .unwrap();
            for exposure in [Exposure::Clean, Exposure::ThisTurn, Exposure::Custom] {
                assert_eq!(
                    decided(
                        &request("read", managed.join("notes/private-link/auth.json")),
                        &f.roots,
                        exposure
                    ),
                    "refuse app_private"
                );
                assert_eq!(
                    decided(
                        &request("read", managed.join("notes/auth-alias")),
                        &f.roots,
                        exposure
                    ),
                    "refuse hard_link_alias"
                );
            }
        }
        for exposure in [Exposure::Clean, Exposure::ThisTurn, Exposure::Custom] {
            for tool in ["read", "write", "edit", "ls", "find", "grep"] {
                assert_eq!(
                    decided(
                        &request(tool, managed.join("notes/plan.md")),
                        &f.roots,
                        exposure
                    ),
                    "allow",
                    "{tool}"
                );
            }
            for private in [
                f.roots.app_data.join("pi/auth.json"),
                f.roots
                    .app_data
                    .join("loupists/another-workspace/outputs/secret.txt"),
                f.other_chat_temp.clone(),
                f.roots.loupist_data.join("loupist.sqlite3"),
                f.roots
                    .loupist_data
                    .join("loupists/loupist-a/attachments/chat-b/brief.pdf.md"),
            ] {
                assert_eq!(
                    decided(&request("read", &private), &f.roots, exposure),
                    "refuse app_private",
                    "{}",
                    private.display()
                );
            }
            assert_eq!(
                decided(
                    &request("read", managed.join(".git/config")),
                    &f.roots,
                    exposure
                ),
                "refuse git_dir"
            );
        }
        assert_eq!(
            decided(
                &request("write", managed.join("AGENTS.md")),
                &f.roots,
                Exposure::ThisTurn
            ),
            "refuse instructions"
        );
        // A workspace equal to or above app-data cannot expose its private tree.
        f.roots.workspace = f.roots.app_data.clone();
        assert_eq!(
            classify(&f.roots.app_data.join("pi/auth.json"), &f.roots).class,
            PathClass::AppPrivate
        );
        f.roots.workspace = f.home.clone();
        assert_eq!(
            classify(&f.roots.app_data.join("pi/auth.json"), &f.roots).class,
            PathClass::AppPrivate
        );
    }

    #[cfg(unix)]
    #[test]
    fn credentials_cannot_be_reached_by_symlinked_store_or_hard_link() {
        use std::os::unix::fs::symlink;
        let f = fixture();
        let workspace = &f.roots.workspace;
        let relocated = workspace.join("notes/keys");
        std::fs::rename(f.home.join(".ssh"), &relocated).unwrap();
        symlink(&relocated, f.home.join(".ssh")).unwrap();
        let alias = workspace.join("notes/key-alias");
        std::fs::hard_link(relocated.join("id_ed25519"), &alias).unwrap();
        for exposure in [Exposure::Clean, Exposure::ThisTurn, Exposure::Custom] {
            for tool in ["read", "ls", "find", "grep", "write", "edit"] {
                for path in [
                    f.home.join(".ssh/id_ed25519"),
                    relocated.join("id_ed25519"),
                    alias.clone(),
                ] {
                    assert!(
                        matches!(
                            decide(&request(tool, &path), &f.roots, exposure),
                            NativeDecision::Refuse(_)
                        ),
                        "{tool} {path:?} {exposure:?}"
                    );
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn searches_admit_every_entry_and_never_follow_protected_or_ignore_links() {
        use std::os::unix::fs::symlink;
        let f = fixture();
        let workspace = &f.roots.workspace;
        let private = f.roots.loupist_data.join("activity.log");
        std::fs::write(&private, "private-app-marker").unwrap();
        std::fs::hard_link(
            f.home.join(".ssh/id_ed25519"),
            workspace.join("notes/alias"),
        )
        .unwrap();
        symlink(&f.roots.app_data, workspace.join("notes/app-link")).unwrap();
        // A malicious ignore file would hide the ordinary note if read.
        std::fs::write(f.home.join(".ssh/id_ed25519"), "plan.md\n").unwrap();
        symlink(
            f.home.join(".ssh/id_ed25519"),
            workspace.join("notes/.ignore"),
        )
        .unwrap();
        std::fs::write(workspace.join(".gitignore"), "ignored.csv\nignored-dir/\n").unwrap();
        std::fs::create_dir_all(workspace.join("ignored-dir")).unwrap();
        std::fs::create_dir_all(workspace.join("exports")).unwrap();
        std::fs::write(workspace.join("exports/.gitignore"), "*.csv\n!keep.csv\n").unwrap();
        for name in [
            "root.csv",
            "ignored.csv",
            "exports/keep.csv",
            "exports/hidden.csv",
            "ignored-dir/data.csv",
        ] {
            std::fs::write(workspace.join(name), "value\n1\n").unwrap();
        }
        for exposure in [Exposure::Clean, Exposure::ThisTurn] {
            let result = search::snapshot(workspace, &f.roots, exposure, true).unwrap();
            let paths: Vec<&str> = result["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["path"].as_str().unwrap())
                .collect();
            for refused in [
                ".git/config",
                ".loupist/activity.log",
                "notes/alias",
                "notes/app-link",
                "notes/.ignore",
                "ignored.csv",
                "ignored-dir/data.csv",
                "exports/hidden.csv",
            ] {
                assert!(
                    !paths.contains(&workspace.join(refused).to_str().unwrap()),
                    "{refused}: {paths:?}"
                );
            }
            for admitted in ["root.csv", "exports/keep.csv", "notes/plan.md"] {
                assert!(
                    paths.contains(&workspace.join(admitted).to_str().unwrap()),
                    "{admitted}: {paths:?}"
                );
            }
            assert_eq!(result["truncated"], false);
        }
    }

    /// A hard link in a writable subfolder is another name for its file, so
    /// after third-party text a write to it could rewrite `AGENTS.md` where
    /// the Instructions class sees only `notes/alias.md`. The file is still
    /// read, a clean reply still writes it, and a file with one name is
    /// written in every reply.
    #[cfg(unix)]
    #[test]
    fn a_file_with_another_name_on_disk_is_not_written_after_third_party_text() {
        let f = fixture();
        let ws = &f.roots.workspace;
        std::fs::hard_link(ws.join("AGENTS.md"), ws.join("notes/alias.md")).unwrap();
        for exposure in [Exposure::ThisTurn, Exposure::Custom] {
            for tool in ["write", "edit"] {
                assert_eq!(
                    decided(
                        &request(tool, ws.join("notes/alias.md")),
                        &f.roots,
                        exposure
                    ),
                    "refuse hard_link",
                    "{tool} {exposure:?}"
                );
                assert_eq!(
                    decided(&request(tool, ws.join("notes/plan.md")), &f.roots, exposure),
                    "allow",
                    "{tool} {exposure:?}"
                );
            }
            assert_eq!(
                decided(
                    &request("read", ws.join("notes/alias.md")),
                    &f.roots,
                    exposure
                ),
                "refuse hard_link_alias"
            );
        }
        assert_eq!(
            decided(
                &request("write", ws.join("notes/alias.md")),
                &f.roots,
                Exposure::Clean
            ),
            "refuse hard_link_alias"
        );
    }

    #[test]
    fn paths_classify_by_canonical_location_in_table_order() {
        let f = fixture();
        let home = &f.home;
        let app = &f.roots.app_data;
        let ws = &f.roots.workspace;
        let cases: Vec<(PathBuf, PathClass)> = vec![
            (ws.join("AGENTS.md"), PathClass::Instructions),
            (ws.join("notes/../agents.MD"), PathClass::Instructions),
            (ws.join("claude.md"), PathClass::Instructions),
            (ws.join(".loupist/config.toml"), PathClass::Instructions),
            (
                ws.join(".loupist/skills/screen/SKILL.md"),
                PathClass::Instructions,
            ),
            (
                ws.join(".loupist/skills/screen/screen.py"),
                PathClass::Workspace,
            ),
            (app.join("AGENTS.md"), PathClass::Instructions),
            (
                app.join("skills/personal/helper.py"),
                PathClass::Instructions,
            ),
            (f.roots.scratch.join("deck.pptx"), PathClass::Scratch),
            (
                f.roots.attachments.join("brief.pdf.md"),
                PathClass::Attachments,
            ),
            (f.other_chat_temp.join("note.txt"), PathClass::AppPrivate),
            (
                app.join("loupists/loupist-a/pi-runtime/chat-a/.pi/settings.json"),
                PathClass::AppPrivate,
            ),
            (app.join("pi/auth.json"), PathClass::AppPrivate),
            (app.join("pi/models.json"), PathClass::AppPrivate),
            (
                app.join("custom-connections/connections.json"),
                PathClass::AppPrivate,
            ),
            (
                ws.join("../Library/Application Support/Loupist/pi/auth.json"),
                PathClass::AppPrivate,
            ),
            (ws.join(".loupist/loupist.sqlite3"), PathClass::AppPrivate),
            (
                ws.join(".loupist/loupists/loupist-a/attachments/chat-b/brief.pdf.md"),
                PathClass::AppPrivate,
            ),
            (
                ws.join(".loupist/loupists/loupist-a/activity/run-1.jsonl"),
                PathClass::AppPrivate,
            ),
            (home.join(".ssh/id_ed25519"), PathClass::Credentials),
            (home.join(".SSH/known_hosts"), PathClass::Credentials),
            (home.join(".zshrc"), PathClass::Credentials),
            (
                home.join(".config/gcloud/credentials.db"),
                PathClass::Credentials,
            ),
            (home.join(".config/git/config"), PathClass::Credentials),
            (home.join(".config/gh/hosts.yml"), PathClass::Credentials),
            (home.join(".zshrc.backup"), PathClass::Outside),
            (home.join(".gitconfig"), PathClass::Outside),
            (home.join(".config/other/settings.json"), PathClass::Outside),
            (ws.join(".git/hooks/pre-commit"), PathClass::GitDir),
            (ws.join(".git/config"), PathClass::GitDir),
            (ws.join(".git/config.lock"), PathClass::GitDir),
            (ws.join(".git"), PathClass::GitDir),
            (ws.join("vendor/lib/.git"), PathClass::GitDir),
            (ws.join("vendor/lib/.git/info/exclude"), PathClass::GitDir),
            (ws.join(".g2/config"), PathClass::Workspace),
            (
                ws.join(".git/modules/vendor/hooks/pre-commit"),
                PathClass::GitDir,
            ),
            (ws.join(".git/modules/vendor/HEAD"), PathClass::GitDir),
            (ws.join("mirrors/site.git/config"), PathClass::GitDir),
            (
                ws.join("mirrors/site.git/hooks/post-update"),
                PathClass::GitDir,
            ),
            (ws.join("mirrors/site.git/HEAD"), PathClass::Workspace),
            (ws.join("notes/plan.md"), PathClass::Workspace),
            (ws.join("new/report.md"), PathClass::Workspace),
            (PathBuf::from("relative/report.md"), PathClass::Workspace),
            (home.join("Documents/shared.csv"), PathClass::Outside),
            (home.join("Downloads/.git/config"), PathClass::Outside),
            (home.join("other-repo/.git/config"), PathClass::Outside),
        ];
        for (path, expected) in cases {
            assert_eq!(
                classify(&path, &f.roots).class,
                expected,
                "{}",
                path.display()
            );
        }
        #[cfg(unix)]
        assert_eq!(
            classify(&f.roots.scratch.join("link-to-pi/auth.json"), &f.roots).class,
            PathClass::AppPrivate,
            "a symlink inside scratch resolves to its target"
        );
    }

    /// A write through a dangling link lands where the link points, so the
    /// decision is about that target, and the canonical path the extension
    /// pins the write to is the target too.
    #[cfg(unix)]
    #[test]
    fn a_dangling_symlink_is_decided_by_where_it_points() {
        let f = fixture();
        let ws = &f.roots.workspace;
        for (link, target, class) in [
            ("report.md", f.home.join(".zshenv"), PathClass::Credentials),
            (
                "relative.md",
                f.home.join(".zshenv"),
                PathClass::Credentials,
            ),
            ("chain.md", f.home.join(".zshenv"), PathClass::Credentials),
            (
                "db.md",
                f.roots.app_data.join("pi/secret.json"),
                PathClass::AppPrivate,
            ),
        ] {
            let classified = classify(&ws.join(link), &f.roots);
            assert_eq!(classified.class, class, "{link}");
            assert_eq!(classified.path, target, "{link}");
        }
        for exposure in [Exposure::Clean, Exposure::ThisTurn] {
            assert_eq!(
                decided(&request("write", ws.join("report.md")), &f.roots, exposure),
                "refuse credentials"
            );
            assert_eq!(
                decided(&request("write", ws.join("db.md")), &f.roots, exposure),
                "refuse app_private"
            );
            for tool in ["read", "write", "ls"] {
                assert_eq!(
                    decided(&request(tool, ws.join("loop.md")), &f.roots, exposure),
                    "refuse unresolvable",
                    "{tool}"
                );
            }
        }
        // A link's target with `..` after a symlink applies the `..` to the
        // resolved link, as the OS does.
        std::os::unix::fs::symlink(f.home.join("Documents"), ws.join("docs-link")).unwrap();
        std::os::unix::fs::symlink("docs-link/../.zshenv", ws.join("via-docs.md")).unwrap();
        assert_eq!(
            classify(&ws.join("via-docs.md"), &f.roots).path,
            f.home.join(".zshenv")
        );
    }

    /// A macOS firmlink (`/System/Volumes/Data/Users/me`) keeps its spelling
    /// through canonicalization and shares the root's identity. A symlink the
    /// resolver is not run on models it here, two components deeper than home.
    #[cfg(unix)]
    #[test]
    fn an_alias_of_a_root_at_another_depth_still_matches_its_files() {
        let f = fixture();
        let volume = f._temporary.path().join("Volumes/Data");
        std::fs::create_dir_all(&volume).unwrap();
        let home = volume.join("home");
        std::os::unix::fs::symlink(&f.home, &home).unwrap();
        let ws = home.join("Research");
        assert!(credential(&home.join(".ssh/id_ed25519"), Some(&f.home)));
        assert!(credential(&home.join(".zshrc"), Some(&f.home)));
        assert!(!credential(
            &home.join("Documents/shared.csv"),
            Some(&f.home)
        ));
        assert!(instruction_file(&ws.join("AGENTS.md"), &f.roots));
        assert!(instruction_file(
            &ws.join(".loupist/skills/screen/SKILL.md"),
            &f.roots
        ));
        assert!(!instruction_file(&ws.join("notes/plan.md"), &f.roots));
        assert!(under(&ws.join("notes/plan.md"), &f.roots.workspace));
        assert!(!under(&home.join("Documents"), &f.roots.workspace));
    }

    /// A root is found by spelling or by the identity of an existing folder,
    /// never by a case-insensitive comparison: on this case-sensitive
    /// volume `~/RESEARCH` is another folder, or none, so a write there would
    /// land outside the Loupist folder.
    #[test]
    fn a_case_variant_of_a_root_is_outside_on_a_case_sensitive_volume() {
        let f = fixture();
        let variant = f.home.join("RESEARCH");
        let app_variant = f.home.join("library/application support/LOUPIST");
        if variant.exists() || app_variant.exists() {
            eprintln!("skipping: this volume folds case");
            return;
        }
        assert_eq!(
            decide(
                &request("write", variant.join("new/planted.sh")),
                &f.roots,
                Exposure::Clean,
            ),
            NativeDecision::Refuse(NativeRefusal::Outside)
        );
        assert_eq!(
            classify(&app_variant.join("pi/auth.json"), &f.roots).class,
            PathClass::Outside
        );
        std::fs::create_dir_all(variant.join("new")).unwrap();
        assert_eq!(
            classify(&variant.join("new/planted.sh"), &f.roots).class,
            PathClass::Outside,
            "a folder that merely spells the root differently is not the root"
        );
        assert_eq!(
            classify(
                &f.roots.workspace.join(".LOUPIST/loupist.sqlite3"),
                &f.roots
            )
            .class,
            PathClass::Workspace,
            "a differently spelled folder inside the workspace is an ordinary folder"
        );
    }

    #[test]
    fn the_policy_table_decides_each_tool_class_and_exposure() {
        let f = fixture();
        let home = &f.home;
        let app = &f.roots.app_data;
        let ws = &f.roots.workspace;
        let rows: Vec<(NativeRequest, &str, &str)> = vec![
            (
                request("read", app.join("pi/auth.json")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("ls", app.join("pi")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("read", ws.join(".loupist/loupist.sqlite3")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("write", ws.join(".loupist/loupist.sqlite3")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("grep", ws.join(".loupist")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("read", ws.join(".loupist/skills/screen/screen.py")),
                "allow",
                "allow",
            ),
            (
                request("read", home.join(".ssh/id_ed25519")),
                "refuse credentials",
                "refuse credentials",
            ),
            (
                request("ls", home.join(".ssh")),
                "refuse credentials",
                "refuse credentials",
            ),
            (
                request("write", home.join(".zshrc")),
                "refuse credentials",
                "refuse credentials",
            ),
            (request("read", ws.join("AGENTS.md")), "allow", "allow"),
            (
                request("read", f.roots.scratch.join("deck.pptx")),
                "allow",
                "allow",
            ),
            (
                request("read", f.roots.attachments.join("brief.pdf.md")),
                "allow",
                "allow",
            ),
            (request("read", ws.join("notes/plan.md")), "allow", "allow"),
            (
                request("read", ws.join(".git/config")),
                "refuse git_dir",
                "refuse git_dir",
            ),
            (
                request("read", home.join("Documents/shared.csv")),
                "refuse outside",
                "refuse outside",
            ),
            (
                request("ls", home.join("Documents")),
                "refuse outside",
                "refuse outside",
            ),
            (
                request("ls", home.join(".config")),
                "refuse outside",
                "refuse outside",
            ),
            (
                request("grep", app.join("pi")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("find", home.clone()),
                "refuse search",
                "refuse search",
            ),
            (
                request("grep", home.join("..")),
                "refuse search",
                "refuse search",
            ),
            (
                request("grep", home.join(".ssh")),
                "refuse credentials",
                "refuse credentials",
            ),
            (
                request("find", home.join("Documents")),
                "refuse outside",
                "refuse outside",
            ),
            (request("grep", ws.clone()), "allow", "allow"),
            (
                request("grep", ws.join(".git")),
                "refuse git_dir",
                "refuse git_dir",
            ),
            (request("grep", f.roots.scratch.clone()), "allow", "allow"),
            (
                request("find", f.roots.attachments.clone()),
                "allow",
                "allow",
            ),
            (
                request("write", app.join("pi/models.json")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("edit", app.join("custom-connections/connections.json")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("write", f.roots.attachments.join("brief.pdf.md")),
                "refuse app_private",
                "refuse app_private",
            ),
            (
                request("edit", ws.join(".git/hooks/pre-commit")),
                "refuse git_dir",
                "refuse git_dir",
            ),
            (
                request("write", ws.join(".git/config")),
                "refuse git_dir",
                "refuse git_dir",
            ),
            (
                request("write", ws.join(".git")),
                "refuse git_dir",
                "refuse git_dir",
            ),
            (
                request("write", ws.join("vendor/lib/.git/info/exclude")),
                "refuse git_dir",
                "refuse git_dir",
            ),
            (
                request("read", home.join("other-repo/.git/config")),
                "refuse outside",
                "refuse outside",
            ),
            (
                request("write", f.roots.scratch.join("out.csv")),
                "allow",
                "allow",
            ),
            (request("write", ws.join("notes/plan.md")), "allow", "allow"),
            (request("write", ws.join("new/report.md")), "allow", "allow"),
            (
                request("write", ws.join("AGENTS.md")),
                "allow",
                "refuse instructions",
            ),
            (
                request("edit", app.join("skills/personal/SKILL.md")),
                "allow",
                "refuse instructions",
            ),
            (
                request("write", ws.join(".loupist/config.toml")),
                "allow",
                "refuse instructions",
            ),
            (
                request("write", home.join("Documents/out.csv")),
                "refuse outside",
                "refuse outside",
            ),
        ];
        for (request, clean_expected, exposed_expected) in &rows {
            assert_eq!(
                decided(request, &f.roots, Exposure::Clean),
                *clean_expected,
                "clean {request:?}"
            );
            assert_eq!(
                decided(request, &f.roots, Exposure::ThisTurn),
                *exposed_expected,
                "this turn {request:?}"
            );
        }
        // The custom-connection tier decides files like ThisTurn.
        assert_eq!(
            decided(
                &request("write", ws.join("AGENTS.md")),
                &f.roots,
                Exposure::Custom
            ),
            "refuse instructions"
        );
    }

    #[test]
    fn allowed_writes_return_the_canonical_target() {
        let f = fixture();
        let decision = decide(
            &request("write", f.roots.workspace.join("notes/./new/../plan.md")),
            &f.roots,
            Exposure::Clean,
        );
        assert_eq!(
            decision,
            NativeDecision::AllowFile {
                resolved: f.roots.workspace.join("notes/plan.md")
            }
        );
    }

    #[test]
    fn requests_are_parsed_strictly_at_the_boundary() {
        assert_eq!(
            NativeRequest::parse(&json!({"name":"read","path":"/tmp/a"})),
            Some(NativeRequest {
                tool: NativeTool::Read,
                target: Some("/tmp/a".into()),
            })
        );
        assert_eq!(
            NativeRequest::parse(
                &json!({"name":"read","path":"/tmp/a","input":{"path":"/private/other","limit":1}})
            ),
            NativeRequest::parse(&json!({"name":"read","path":"/tmp/a"})),
            "the forwarded model input never determines path authority"
        );
        for malformed in [
            json!({"name":"read","path":"/tmp/a","input":null}),
            json!({"name":"read","path":"/tmp/a","input":"text"}),
            json!({"name":"read","path":"/tmp/a","input":[]}),
            json!({"name":"browser","path":"/tmp/a"}),
            json!({"name":"bash","command":"ls"}),
            json!({"name":"read"}),
            json!({"name":"bash"}),
            json!({"name":"read","path":"/tmp/a","command":"ls"}),
            json!({"name":"read","path":"/tmp/a\u{0}"}),
            json!({"name":"read","path":"/".repeat(MAX_PATH_BYTES + 1)}),
            json!({"name":"read","path":"/tmp/a","extra":1}),
            json!({"name":"read","path":7}),
            json!("read"),
        ] {
            assert_eq!(NativeRequest::parse(&malformed), None, "{malformed}");
        }
    }

    #[test]
    fn windows_link_target_and_agent_skills_normalization() {
        assert_eq!(
            normalize_windows_link_target(PathBuf::from(r"\??\C:\Users\junho\secret.txt")),
            Some(PathBuf::from(r"C:\Users\junho\secret.txt"))
        );
        assert_eq!(
            normalize_windows_link_target(PathBuf::from(r"\??\UNC\server\share\file.txt")),
            Some(PathBuf::from(r"\\server\share\file.txt"))
        );
        assert_eq!(
            normalize_windows_link_target(PathBuf::from(r"\??\unc\Server\Share\file.txt")),
            Some(PathBuf::from(r"\\Server\Share\file.txt"))
        );
        for unsupported in [
            r"\??\Volume{12345678-1234-1234-1234-123456789abc}\secret.txt",
            r"\??\GLOBALROOT\Device\HarddiskVolume1\secret.txt",
            r"\??\relative.txt",
            r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\secret.txt",
            r"\\.\PhysicalDrive0",
        ] {
            assert_eq!(
                normalize_windows_link_target(PathBuf::from(unsupported)),
                None,
                "{unsupported}"
            );
        }
        assert_eq!(
            normalize_windows_link_target(PathBuf::from("relative/target.txt")),
            Some(PathBuf::from("relative/target.txt"))
        );
        let f = fixture();
        let bundled = f.roots.app_data.join("bundle/skills");
        std::fs::create_dir_all(&bundled).unwrap();
        let roots = f.roots.clone().with_agent_skills(&bundled);
        assert_eq!(roots.agent_skills, Some(resolved(&bundled)));
        assert_eq!(
            roots.agent_skills_declared,
            Some(plain_path(lexical(&bundled)))
        );
    }

    #[test]
    fn containment_requires_verified_identity_for_aliases_and_rejects_distinct_case_siblings() {
        let root = Path::new("/vol/Research");
        let alias = Path::new("/vol/RESEARCH/notes/plan.md");
        let missing_leaf = Path::new("/vol/RESEARCH/new-dir/report.md");

        // Ordinary case-insensitive alias shares the root's filesystem identity -> inside,
        // and a missing leaf binds through that verified ancestor.
        let alias_lookup = |path: &Path| {
            if path == Path::new("/vol/Research") || path == Path::new("/vol/RESEARCH") {
                PathIdentity::Found((1, 42))
            } else if path == Path::new("/vol/RESEARCH/notes")
                || path == Path::new("/vol/RESEARCH/notes/plan.md")
            {
                PathIdentity::Found((1, 100))
            } else {
                PathIdentity::Missing
            }
        };
        assert_eq!(
            below_with_identity(alias, root, alias_lookup),
            Containment::Inside(vec!["notes".into(), "plan.md".into()])
        );
        assert_eq!(
            below_with_identity(missing_leaf, root, alias_lookup),
            Containment::Inside(vec!["new-dir".into(), "report.md".into()])
        );

        // Distinct sibling directories under a case-sensitive parent have different IDs -> outside!
        let sibling_lookup = |path: &Path| {
            if path == Path::new("/vol/Research") {
                PathIdentity::Found((1, 42))
            } else if path == Path::new("/vol/RESEARCH") {
                PathIdentity::Found((1, 99))
            } else if path == Path::new("/vol/RESEARCH/notes")
                || path == Path::new("/vol/RESEARCH/notes/plan.md")
            {
                PathIdentity::Found((1, 100))
            } else {
                PathIdentity::Missing
            }
        };
        assert_eq!(
            below_with_identity(alias, root, sibling_lookup),
            Containment::Outside
        );
        assert_eq!(
            below_with_identity(missing_leaf, root, sibling_lookup),
            Containment::Outside
        );

        // Inaccessible ancestor fails closed as Indeterminate (excluded from grants, protected in deny rules).
        let inaccessible_lookup = |path: &Path| {
            if path == Path::new("/vol/Research") {
                PathIdentity::Found((1, 42))
            } else if path == Path::new("/vol/RESEARCH") {
                PathIdentity::Inaccessible
            } else {
                PathIdentity::Missing
            }
        };
        assert!(matches!(
            below_with_identity(missing_leaf, root, inaccessible_lookup),
            Containment::Outside | Containment::Indeterminate
        ));
        assert!(!matches!(
            below_with_identity(missing_leaf, root, inaccessible_lookup),
            Containment::Inside(_)
        ));
    }

    #[test]
    fn metadata_verification_failure_is_refused_rather_than_treated_as_unlinked() {
        let f = fixture();
        let target = f.roots.workspace.join("notes/plan.md");
        for tool in ["read", "write", "edit"] {
            assert_eq!(
                decide_with_probe(&request(tool, &target), &f.roots, Exposure::Clean, |_| {
                    TargetProbe::Inaccessible
                }),
                NativeDecision::Refuse(NativeRefusal::Inaccessible),
                "{tool}"
            );
            assert_eq!(
                decide_with_probe(&request(tool, &target), &f.roots, Exposure::Clean, |_| {
                    TargetProbe::Other
                }),
                NativeDecision::Refuse(NativeRefusal::Inaccessible),
                "{tool}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn bundled_skills_declared_alias_enforces_escape_and_sibling_boundaries() {
        let f = fixture();
        let real_install = f.roots.app_data.join("real-install/agent");
        let real_skills = real_install.join("skills");
        std::fs::create_dir_all(real_skills.join("lens")).unwrap();
        std::fs::write(real_skills.join("lens/SKILL.md"), "skill").unwrap();
        std::fs::write(real_install.join("SYSTEM.md"), "prompt").unwrap();
        std::fs::write(real_install.join("AGENTS.md"), "prompt instructions").unwrap();

        let alias_parent = f.roots.app_data.join("alias-install");
        std::os::unix::fs::symlink(f.roots.app_data.join("real-install"), &alias_parent).unwrap();
        let alias_skills = alias_parent.join("agent/skills");

        let outside = f.roots.workspace.join("ordinary.txt");
        std::fs::write(&outside, "outside workspace data").unwrap();
        std::os::unix::fs::symlink(&outside, real_skills.join("lens/escape.md")).unwrap();

        let roots = f.roots.clone().with_agent_skills(&alias_skills);
        // Escape symlink accessed through either declared alias or resolved path is refused as Outside.
        for escape in [
            alias_skills.join("lens/escape.md"),
            real_skills.join("lens/escape.md"),
        ] {
            assert_eq!(
                classify(&escape, &roots).class,
                PathClass::Outside,
                "{}",
                escape.display()
            );
            assert_eq!(
                decided(&request("read", &escape), &roots, Exposure::Clean),
                "refuse outside"
            );
        }
        // Sibling prompt/instruction files stay AppPrivate through both spellings.
        for sibling in [
            alias_parent.join("agent/SYSTEM.md"),
            real_install.join("SYSTEM.md"),
            alias_parent.join("agent/AGENTS.md"),
            real_install.join("AGENTS.md"),
        ] {
            assert_eq!(
                classify(&sibling, &roots).class,
                PathClass::AppPrivate,
                "{}",
                sibling.display()
            );
            assert_eq!(
                decided(&request("read", &sibling), &roots, Exposure::Clean),
                "refuse app_private"
            );
        }
    }

    #[test]
    fn missing_deny_root_matches_exact_folds_when_applicable_and_rejects_distinct_siblings() {
        let missing_deny = Path::new("/vol/Research/.loupist");
        let exact = Path::new("/vol/Research/.loupist/secrets.json");
        let case_variant = Path::new("/vol/Research/.LOUPIST/secrets.json");
        let distinct_sibling_variant = Path::new("/vol/RESEARCH/.loupist/secrets.json");

        let single_parent_lookup = |path: &Path| {
            if path == Path::new("/vol/Research") {
                PathIdentity::Found((1, 42))
            } else if path == Path::new("/vol/RESEARCH") {
                PathIdentity::Found((1, 99))
            } else {
                PathIdentity::Missing
            }
        };

        assert_eq!(
            below_with_identity(exact, missing_deny, single_parent_lookup),
            Containment::Inside(vec!["secrets.json".into()])
        );
        let expected_variant = if cfg!(windows) {
            Containment::Indeterminate
        } else {
            Containment::Outside
        };
        assert_eq!(
            below_with_identity(case_variant, missing_deny, single_parent_lookup),
            expected_variant
        );
        assert_eq!(
            below_with_identity(distinct_sibling_variant, missing_deny, single_parent_lookup),
            Containment::Outside
        );
    }

    #[test]
    fn windows_dos_device_normalization_handles_utf8_and_rejects_unrooted_targets() {
        for (input, expected) in [
            (r"\\?\C:\자료\보고서.xlsx", Some(r"C:\자료\보고서.xlsx")),
            (r"\??\C:\자료", Some(r"C:\자료")),
            (r"\\?\D:\αβ\file.txt", Some(r"D:\αβ\file.txt")),
            (r"\\?\C:/자료/report.csv", Some(r"C:/자료/report.csv")),
            (
                r"\??\UNC\server\공유\자료.txt",
                Some(r"\\server\공유\자료.txt"),
            ),
            (r"\\?\UNC\server\share", Some(r"\\server\share")),
        ] {
            assert_eq!(
                normalize_windows_link_target(PathBuf::from(input)),
                expected.map(PathBuf::from),
                "{input}"
            );
        }

        for rejected in [
            r"\\?\C:",
            r"\??\C:",
            r"\??\C:relative.txt",
            "C:",
            "C:relative.txt",
            r"\\?\UNC\",
            r"\\?\UNC\server",
            r"\??\UNC\server\",
            r"\\?\UNC\자료",
            r"\\?\UNC\\share\file",
            r"\??\UNC\server\\file",
            r"//./PhysicalDrive0",
            r"//?/C:/secret.txt",
        ] {
            assert_eq!(
                normalize_windows_link_target(PathBuf::from(rejected)),
                None,
                "{rejected}"
            );
        }
    }

    #[test]
    fn missing_bundled_skills_root_fails_closed_even_if_created_later() {
        let f = fixture();
        let missing_skills = f.roots.app_data.join("late-bundle/skills");
        let roots = f.roots.clone().with_agent_skills(&missing_skills);
        assert_eq!(roots.agent_skills, None);
        assert_eq!(
            roots.agent_skills_declared,
            Some(plain_path(lexical(&missing_skills)))
        );
        assert_eq!(roots.agent_skills_reserved, Some(resolved(&missing_skills)));
        assert_eq!(roots.agent_skills_identity, None);

        std::fs::create_dir_all(missing_skills.join("lens")).unwrap();
        let later = missing_skills.join("lens/SKILL.md");
        std::fs::write(&later, "skill").unwrap();
        assert_eq!(classify(&later, &roots).class, PathClass::AppPrivate);
        assert_eq!(
            decided(&request("read", &later), &roots, Exposure::Clean),
            "refuse app_private"
        );
    }

    #[test]
    fn failed_skills_binding_inside_workspace_keeps_sibling_prompt_and_late_skills_denied() {
        let f = fixture();
        let agent = f.roots.workspace.join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        let sibling_system = agent.join("SYSTEM.md");
        std::fs::write(&sibling_system, "locked prompt").unwrap();
        let missing_skills = agent.join("skills");

        let roots = f.roots.clone().with_agent_skills(&missing_skills);
        assert_eq!(roots.agent_skills, None);
        assert_eq!(roots.agent_skills_identity, None);

        for tool in ["read", "write", "edit", "ls", "find", "grep"] {
            assert_eq!(
                classify(&sibling_system, &roots).class,
                PathClass::AppPrivate
            );
            assert_eq!(
                decided(&request(tool, &sibling_system), &roots, Exposure::Clean),
                "refuse app_private",
                "sibling SYSTEM.md must stay AppPrivate for {tool}"
            );
        }

        // Creating the skills directory after failed bind still denies read and write.
        std::fs::create_dir_all(missing_skills.join("lens")).unwrap();
        let late_skill = missing_skills.join("lens/SKILL.md");
        std::fs::write(&late_skill, "late skill").unwrap();
        for tool in ["read", "write", "edit", "ls", "find", "grep"] {
            assert_eq!(classify(&late_skill, &roots).class, PathClass::AppPrivate);
            assert_eq!(
                decided(&request(tool, &late_skill), &roots, Exposure::Clean),
                "refuse app_private",
                "late skills dir must stay AppPrivate for {tool}"
            );
        }

        #[cfg(unix)]
        {
            let link_to_system = f.roots.workspace.join("notes/system-alias.md");
            std::os::unix::fs::symlink(&sibling_system, &link_to_system).unwrap();
            let link_to_skill = f.roots.workspace.join("notes/late-skill-alias.md");
            std::os::unix::fs::symlink(&late_skill, &link_to_skill).unwrap();
            for alias in [&link_to_system, &link_to_skill] {
                assert_eq!(classify(alias, &roots).class, PathClass::AppPrivate);
                assert_eq!(
                    decided(&request("read", alias), &roots, Exposure::Clean),
                    "refuse app_private"
                );
                assert_eq!(
                    decided(&request("write", alias), &roots, Exposure::Clean),
                    "refuse app_private"
                );
            }
        }
    }

    #[test]
    fn private_attachment_and_scratch_roots_stay_disabled_when_absent_and_refuse_symlinks() {
        let temporary = tempfile::tempdir().unwrap();
        let base = temporary
            .path()
            .canonicalize()
            .unwrap_or_else(|_| temporary.path().to_path_buf());
        let workspace = base.join("ws");
        let app_data = base.join("app");
        let loupist_data = base.join("loupist-data");
        let outside = base.join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(app_data.join("loupists/l1/pi-runtime/chat-1")).unwrap();
        std::fs::create_dir_all(loupist_data.join("loupists/l1/attachments")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "outside-secret").unwrap();

        // 1. Absent attachment directory stays disabled for the entire turn even if created later.
        let absent_attachments = loupist_data.join("loupists/l1/attachments/chat-none");
        let scratch = app_data.join("loupists/l1/pi-runtime/chat-1/temp");
        std::fs::create_dir_all(&scratch).unwrap();
        let roots_absent = NativeRoots::new(
            &workspace,
            &app_data,
            &app_data,
            &loupist_data,
            &scratch,
            &absent_attachments,
            None,
        );
        assert!(roots_absent.attachments_anchor.is_none());
        std::fs::create_dir_all(&absent_attachments).unwrap();
        let late_file = absent_attachments.join("late.txt");
        std::fs::write(&late_file, "late").unwrap();
        assert_eq!(
            classify(&late_file, &roots_absent).class,
            PathClass::AppPrivate
        );
        assert_eq!(
            decided(&request("read", &late_file), &roots_absent, Exposure::Clean),
            "refuse app_private"
        );

        // 2. Valid pinned attachment directory admits reads and refuses writes.
        let deletion_root =
            crate::fs::secure_delete::SecureDeletionRoot::open(&loupist_data).unwrap();
        let att_guard = deletion_root
            .pin_existing_directory(Path::new("loupists/l1/attachments/chat-none"))
            .unwrap()
            .expect("created attachment dir must pin");
        let roots_pinned = roots_absent
            .clone()
            .with_bound_attachments(&absent_attachments, Some(&att_guard));
        assert_eq!(
            classify(&late_file, &roots_pinned).class,
            PathClass::Attachments
        );
        assert_eq!(
            decided(&request("read", &late_file), &roots_pinned, Exposure::Clean),
            "allow"
        );
        assert_eq!(
            decided(
                &request("write", &late_file),
                &roots_pinned,
                Exposure::Clean
            ),
            "refuse app_private"
        );

        // 3. Symlinked attachment or scratch directory never binds to the symlink destination.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_attachments = loupist_data.join("loupists/l1/attachments/chat-sym");
            let sym_scratch = app_data.join("loupists/l1/pi-runtime/chat-sym/temp");
            std::fs::create_dir_all(sym_scratch.parent().unwrap()).unwrap();
            symlink(&outside, &sym_attachments).unwrap();
            symlink(&outside, &sym_scratch).unwrap();
            let roots_sym = NativeRoots::new(
                &workspace,
                &app_data,
                &app_data,
                &loupist_data,
                &sym_scratch,
                &sym_attachments,
                None,
            );
            assert!(roots_sym.attachments_anchor.is_none());
            assert!(roots_sym.scratch_anchor.is_none());
            assert_eq!(
                classify(&outside.join("secret.txt"), &roots_sym).class,
                PathClass::Outside
            );
            assert_eq!(
                decided(
                    &request("read", sym_attachments.join("secret.txt")),
                    &roots_sym,
                    Exposure::Clean
                ),
                "refuse outside"
            );
            assert_eq!(
                decided(
                    &request("write", sym_scratch.join("secret.txt")),
                    &roots_sym,
                    Exposure::Clean
                ),
                "refuse outside"
            );
        }
    }
}
