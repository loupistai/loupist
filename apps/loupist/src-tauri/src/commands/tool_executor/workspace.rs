use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    time::{Duration, Instant},
};

use sha2::{Digest, Sha256};

use super::arguments::bounded_text;
use super::*;
use crate::agent_harness::native_policy::{
    self,
    anchored_io::{
        anchor_probe, anchored_access, anchored_capture_read_snapshot,
        anchored_read_tainted_oversized, anchored_write, slice_read_snapshot, AnchoredIoError,
        AnchoredReadSnapshot, DirectoryIdentity, NativeIoRequest,
    },
    Exposure, NativeDecision, NativeRefusal, NativeRequest, NativeRoots, NativeTool, TargetProbe,
};
use crate::commands::export_trust::{tagged_snapshot_bytes, MAX_HASH_BYTES};
use crate::custom_connections::taint::{instruction_write_refusal, HARD_LINK_WRITE_REFUSAL};

const MAX_PENDING_NATIVE_GRANTS: usize = 256;
const MAX_CACHED_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;
const SNAPSHOT_DEADLINE: Duration = Duration::from_millis(500);

const INACCESSIBLE_NEXT: &str = "This file or folder could not be verified or accessed, so it was not touched. Check permissions and retry with an ordinary file path.";
const SEARCH_COVERS_APP_DATA_NEXT: &str = "This search root contains the app's private data folder, so it is not searched. Search a narrower folder, such as the workspace or one of its subfolders.";
const UNRESOLVABLE_NEXT: &str = "This path goes through a symbolic link that loops or cannot be read, so it is not touched. Use the real file's path.";
const CREDENTIALS_NEXT: &str = "Credential stores, container runtime folders and shell startup files are not read or written. Do not retry this path.";
const GIT_DIR_NEXT: &str = "Git metadata is not read or written. Work with research files outside .git; do not retry this path.";
const ORDINARY_FILE_NEXT: &str = "This tool works on ordinary research files. Dot-folders and dotfiles (such as `.loupist` or `.git`) and instruction files are not reached through it; choose a visible path in the workspace.";
const HARD_LINK_NEXT: &str = "This file has another name on disk and is not touched. Ask the user for an ordinary copy; do not retry this alias.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WriteContentCommitment {
    bytes: usize,
    sha256: [u8; 32],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReadSnapshotCommitment {
    Hashed {
        identity: (u64, u64),
        sha256: [u8; 32],
        untrusted: bool,
        total_bytes: u64,
    },
    Oversized {
        identity: (u64, u64),
    },
}

enum ReadSnapshotLookup {
    Hit(AnchoredReadSnapshot),
    Miss {
        capture_lock: std::sync::Arc<tokio::sync::Mutex<()>>,
    },
}

#[derive(Clone, Debug)]
struct AdmittedNativeGrant {
    tool: NativeTool,
    resolved: PathBuf,
    expected_identity: Option<(u64, u64)>,
    expected_parent: Option<DirectoryIdentity>,
    admitted_write_commitment: Option<WriteContentCommitment>,
    grep_entries: Option<HashMap<PathBuf, (u64, u64)>>,
    read_commitments: HashMap<PathBuf, ReadSnapshotCommitment>,
    capture_locks: HashMap<PathBuf, std::sync::Arc<tokio::sync::Mutex<()>>>,
    read_snapshot: Option<AnchoredReadSnapshot>,
    grep_snapshot: Option<(PathBuf, AnchoredReadSnapshot)>,
    consumed: bool,
}

impl AdmittedNativeGrant {
    fn snapshot_bytes(&self) -> usize {
        self.read_snapshot
            .as_ref()
            .map_or(0, |snap| snap.bytes.len())
            .saturating_add(
                self.grep_snapshot
                    .as_ref()
                    .map_or(0, |(_, snap)| snap.bytes.len()),
            )
    }

    fn clear_snapshots(&mut self) {
        self.read_snapshot = None;
        self.grep_snapshot = None;
    }
}

struct NativeGrantStore {
    order: VecDeque<String>,
    entries: HashMap<String, AdmittedNativeGrant>,
    max_cached_snapshot_bytes: usize,
}

impl Default for NativeGrantStore {
    fn default() -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
            max_cached_snapshot_bytes: MAX_CACHED_SNAPSHOT_BYTES,
        }
    }
}

impl NativeGrantStore {
    fn insert(&mut self, grant_id: String, grant: AdmittedNativeGrant) {
        if !self.entries.contains_key(&grant_id) {
            while self.order.len() >= MAX_PENDING_NATIVE_GRANTS {
                if let Some(oldest) = self.order.pop_front() {
                    self.entries.remove(&oldest);
                }
            }
            self.order.push_back(grant_id.clone());
        }
        self.entries.insert(grant_id, grant);
    }

    fn total_snapshot_bytes(&self) -> usize {
        self.entries
            .values()
            .map(AdmittedNativeGrant::snapshot_bytes)
            .fold(0_usize, usize::saturating_add)
    }

    fn evict_snapshots_for(&mut self, keep_grant_id: &str, incoming_bytes: usize) {
        let mut total = self.total_snapshot_bytes().saturating_add(incoming_bytes);
        if total <= self.max_cached_snapshot_bytes {
            return;
        }
        for id in &self.order {
            if total <= self.max_cached_snapshot_bytes {
                break;
            }
            if id == keep_grant_id {
                continue;
            }
            if let Some(entry) = self.entries.get_mut(id) {
                let freed = entry.snapshot_bytes();
                if freed > 0 {
                    entry.clear_snapshots();
                    total = total.saturating_sub(freed);
                }
            }
        }
    }
}

fn validate_read_grant(
    grant: &AdmittedNativeGrant,
    tool: NativeTool,
    resolved: &Path,
    expected_identity: Option<(u64, u64)>,
) -> Result<(), AnchoredIoError> {
    if grant.consumed || grant.tool != tool {
        return Err(AnchoredIoError::TargetChanged);
    }
    if tool == NativeTool::Grep {
        let id = expected_identity.ok_or(AnchoredIoError::TargetChanged)?;
        let valid = grant
            .grep_entries
            .as_ref()
            .and_then(|entries| entries.get(resolved))
            .is_some_and(|&pinned| pinned == id);
        if !valid {
            return Err(AnchoredIoError::TargetChanged);
        }
    } else if grant.resolved != resolved
        || grant.expected_identity != expected_identity
        || expected_identity.is_none()
    {
        return Err(AnchoredIoError::TargetChanged);
    }
    Ok(())
}

/// The native policy's roots for one turn. Each decision reads the current
/// third-party exposure from the turn's taint.
#[derive(Default)]
pub(in crate::commands) struct NativeGate {
    roots: Option<NativeRoots>,
    grants: std::sync::Mutex<NativeGrantStore>,
}

impl NativeGate {
    pub(in crate::commands) fn for_turn(roots: NativeRoots) -> Self {
        Self {
            roots: Some(roots),
            grants: std::sync::Mutex::new(NativeGrantStore::default()),
        }
    }

    #[cfg(test)]
    pub(in crate::commands) fn with_max_cached_snapshot_bytes(self, limit: usize) -> Self {
        self.grants
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .max_cached_snapshot_bytes = limit;
        self
    }

    pub(in crate::commands) fn roots(&self) -> Option<&NativeRoots> {
        self.roots.as_ref()
    }

    fn insert_grant(&self, grant: AdmittedNativeGrant) -> String {
        let grant_id = format!("ng_{}", uuid::Uuid::new_v4().simple());
        self.grants
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(grant_id.clone(), grant);
        grant_id
    }

    fn prepare_read_snapshot(
        &self,
        grant_id: &str,
        tool: NativeTool,
        resolved: &Path,
        expected_identity: Option<(u64, u64)>,
    ) -> Result<ReadSnapshotLookup, AnchoredIoError> {
        let mut store = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        let grant = store
            .entries
            .get_mut(grant_id)
            .ok_or(AnchoredIoError::TargetChanged)?;
        validate_read_grant(grant, tool, resolved, expected_identity)?;
        let id = expected_identity.ok_or(AnchoredIoError::TargetChanged)?;
        let cached = if tool == NativeTool::Grep {
            grant
                .grep_snapshot
                .as_ref()
                .filter(|(path, snap)| path == resolved && snap.identity == id)
                .map(|(_, snap)| snap.clone())
        } else {
            grant
                .read_snapshot
                .as_ref()
                .filter(|snap| snap.identity == id)
                .cloned()
        };
        if let Some(snapshot) = cached {
            return Ok(ReadSnapshotLookup::Hit(snapshot));
        }
        let capture_lock = grant
            .capture_locks
            .entry(resolved.to_path_buf())
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .clone();
        Ok(ReadSnapshotLookup::Miss { capture_lock })
    }

    fn commit_and_cache_read_snapshot(
        &self,
        grant_id: &str,
        tool: NativeTool,
        resolved: &Path,
        expected_identity: Option<(u64, u64)>,
        captured: Option<(AnchoredReadSnapshot, [u8; 32])>,
    ) -> Result<Option<AnchoredReadSnapshot>, AnchoredIoError> {
        let mut store = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        let expected_id = expected_identity.ok_or(AnchoredIoError::TargetChanged)?;
        let snapshot = {
            let grant = store
                .entries
                .get_mut(grant_id)
                .ok_or(AnchoredIoError::TargetChanged)?;
            validate_read_grant(grant, tool, resolved, expected_identity)?;
            let prior = grant.read_commitments.get(resolved).copied();
            match (captured, prior) {
                (
                    Some((mut snapshot, actual_sha)),
                    Some(ReadSnapshotCommitment::Hashed {
                        identity,
                        sha256,
                        untrusted,
                        total_bytes,
                    }),
                ) => {
                    if snapshot.identity != identity
                        || snapshot.bytes.len() as u64 != total_bytes
                        || actual_sha != sha256
                    {
                        return Err(AnchoredIoError::TargetChanged);
                    }
                    // Preserve tainted provenance across cache eviction and re-capture.
                    snapshot.untrusted |= untrusted;
                    Some(snapshot)
                }
                (Some(_), Some(ReadSnapshotCommitment::Oversized { .. }))
                | (None, Some(ReadSnapshotCommitment::Hashed { .. })) => {
                    return Err(AnchoredIoError::TargetChanged);
                }
                (Some((snapshot, actual_sha)), None) => {
                    if snapshot.identity != expected_id {
                        return Err(AnchoredIoError::TargetChanged);
                    }
                    grant.read_commitments.insert(
                        resolved.to_path_buf(),
                        ReadSnapshotCommitment::Hashed {
                            identity: snapshot.identity,
                            sha256: actual_sha,
                            untrusted: snapshot.untrusted,
                            total_bytes: snapshot.bytes.len() as u64,
                        },
                    );
                    Some(snapshot)
                }
                (None, Some(ReadSnapshotCommitment::Oversized { identity })) => {
                    if identity != expected_id {
                        return Err(AnchoredIoError::TargetChanged);
                    }
                    return Ok(None);
                }
                (None, None) => {
                    grant.read_commitments.insert(
                        resolved.to_path_buf(),
                        ReadSnapshotCommitment::Oversized {
                            identity: expected_id,
                        },
                    );
                    return Ok(None);
                }
            }
        };
        let Some(snapshot) = snapshot else {
            return Ok(None);
        };
        store.evict_snapshots_for(grant_id, snapshot.bytes.len());
        if let Some(grant) = store.entries.get_mut(grant_id) {
            if !grant.consumed && grant.tool == tool {
                if tool == NativeTool::Grep {
                    grant.grep_snapshot = Some((resolved.to_path_buf(), snapshot.clone()));
                } else if grant.resolved == resolved {
                    grant.read_snapshot = Some(snapshot.clone());
                }
            }
        }
        Ok(Some(snapshot))
    }

    fn check_access_grant(
        &self,
        grant_id: &str,
        resolved: &Path,
        expected_identity: (u64, u64),
    ) -> Result<(), AnchoredIoError> {
        let store = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        let grant = store
            .entries
            .get(grant_id)
            .ok_or(AnchoredIoError::TargetChanged)?;
        if grant.consumed
            || grant.tool != NativeTool::Edit
            || grant.resolved != resolved
            || grant.expected_identity != Some(expected_identity)
        {
            return Err(AnchoredIoError::TargetChanged);
        }
        Ok(())
    }

    fn consume_write_grant(
        &self,
        grant_id: &str,
        tool: NativeTool,
        resolved: &Path,
        expected_identity: Option<(u64, u64)>,
        expected_parent: Option<&DirectoryIdentity>,
        content: &[u8],
    ) -> Result<Option<DirectoryIdentity>, AnchoredIoError> {
        let mut store = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        let grant = store
            .entries
            .get_mut(grant_id)
            .ok_or(AnchoredIoError::TargetChanged)?;
        if grant.consumed
            || grant.tool != tool
            || grant.resolved != resolved
            || grant.expected_identity != expected_identity
        {
            return Err(AnchoredIoError::TargetChanged);
        }
        if tool == NativeTool::Write {
            let expected = grant
                .admitted_write_commitment
                .ok_or(AnchoredIoError::TargetChanged)?;
            if content.len() != expected.bytes
                || Sha256::digest(content).as_slice() != expected.sha256.as_slice()
            {
                return Err(AnchoredIoError::TargetChanged);
            }
        }
        if let Some(client_parent) = expected_parent {
            if grant.expected_parent.as_ref() != Some(client_parent) {
                return Err(AnchoredIoError::TargetChanged);
            }
        }
        if expected_identity.is_none() && grant.expected_parent.is_none() {
            return Err(AnchoredIoError::TargetChanged);
        }
        grant.consumed = true;
        grant.clear_snapshots();
        Ok(grant.expected_parent.clone())
    }

    fn decide(
        &self,
        request: &NativeRequest,
        taint: &crate::custom_connections::taint::TurnTaint,
    ) -> Result<NativeDecision, BrokerError> {
        let exposure = taint.exposure();
        let roots = self.roots.as_ref().ok_or_else(|| {
            BrokerError::Execution("native file tools are unavailable in this run".into())
        })?;
        Ok(native_policy::decide(request, roots, exposure))
    }
}

fn refusal_error(refusal: NativeRefusal) -> BrokerError {
    match refusal {
        NativeRefusal::BundledSkill => {
            let message = if crate::extension_availability::user_skills() {
                "Bundled Skills are read-only. Write a Skill under this Loupist's skills folder."
            } else {
                "Bundled Skills are read-only."
            };
            BrokerError::Execution(message.into())
        }
        NativeRefusal::AppPrivate => BrokerError::ProtectedPath,
        NativeRefusal::Credentials => BrokerError::ProtectedPath.with_next(CREDENTIALS_NEXT),
        NativeRefusal::GitDir => BrokerError::ProtectedPath.with_next(GIT_DIR_NEXT),
        NativeRefusal::HardLink => BrokerError::ProtectedPath.with_next(HARD_LINK_NEXT),
        NativeRefusal::SearchCoversAppData => {
            BrokerError::ProtectedPath.with_next(SEARCH_COVERS_APP_DATA_NEXT)
        }
        NativeRefusal::Inaccessible => BrokerError::ProtectedPath.with_next(INACCESSIBLE_NEXT),
        NativeRefusal::Unresolvable => BrokerError::ProtectedPath.with_next(UNRESOLVABLE_NEXT),
        NativeRefusal::Outside => BrokerError::OutsideWorkspace,
        NativeRefusal::InstructionsAfterUntrustedText => {
            BrokerError::UntrustedTextPaused.with_next(instruction_write_refusal())
        }
        NativeRefusal::HardLinkAfterUntrustedText => {
            BrokerError::UntrustedTextPaused.with_next(HARD_LINK_WRITE_REFUSAL)
        }
    }
}

fn map_anchored_io_error(error: AnchoredIoError, write: bool, exposure: Exposure) -> BrokerError {
    match error {
        AnchoredIoError::TargetChanged => {
            BrokerError::Execution("Native file target changed after authorization".into())
        }
        AnchoredIoError::HardLink => {
            if write && exposure != Exposure::Clean {
                refusal_error(NativeRefusal::HardLinkAfterUntrustedText)
            } else {
                refusal_error(NativeRefusal::HardLink)
            }
        }
        AnchoredIoError::Inaccessible => BrokerError::ProtectedPath.with_next(INACCESSIBLE_NEXT),
    }
}

fn identity_value(
    probe: TargetProbe,
    write: bool,
    exposure: Exposure,
) -> Result<Value, BrokerError> {
    match probe {
        TargetProbe::RegularFile { dev, ino, nlink } => {
            if nlink != 1 {
                return Err(map_anchored_io_error(
                    AnchoredIoError::HardLink,
                    write,
                    exposure,
                ));
            }
            Ok(json!({
                "dev": dev.to_string(),
                "ino": ino.to_string(),
            }))
        }
        TargetProbe::Directory { dev, ino } => Ok(json!({
            "dev": dev.to_string(),
            "ino": ino.to_string(),
        })),
        TargetProbe::Missing => Ok(Value::Null),
        TargetProbe::NotADirectory | TargetProbe::Inaccessible | TargetProbe::Other => {
            Err(BrokerError::ProtectedPath.with_next(INACCESSIBLE_NEXT))
        }
    }
}

fn parse_write_commitment(params: &Value) -> Option<WriteContentCommitment> {
    let input = params.get("input")?.as_object()?;
    if input.contains_key("content") {
        return None;
    }
    let bytes = usize::try_from(input.get("content_bytes")?.as_u64()?).ok()?;
    if bytes > crate::agent_harness::native_policy::anchored_io::MAX_BROKERED_WRITE_BYTES {
        return None;
    }
    let sha_hex = input.get("content_sha256")?.as_str()?;
    if sha_hex.len() != 64 || !sha_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let decoded = hex::decode(sha_hex).ok()?;
    let sha256: [u8; 32] = decoded.try_into().ok()?;
    Some(WriteContentCommitment { bytes, sha256 })
}

/// Which host tool names a workspace-relative file (`host_file_gate`).
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum HostFile {
    Capture,
    Import,
    Export,
}

impl AppToolExecutor {
    /// Applies the native policy to one call. The canonical
    /// target comes back so the extension can pin a read, write or edit to
    /// it, with the file's identity for a read; a search runs on it.
    pub(super) async fn native_authorize(&self, params: &Value) -> Result<Value, BrokerError> {
        let request = NativeRequest::parse(params).ok_or(BrokerError::Malformed)?;
        let io_request =
            NativeIoRequest::parse(params, request.tool).ok_or(BrokerError::Malformed)?;
        let has_io = io_request.is_some();
        if matches!(request.tool, NativeTool::Write | NativeTool::Edit)
            && self.capture.native.roots().is_some_and(|roots| {
                request.target.as_ref().is_some_and(|path| {
                    native_policy::classify(path, roots).class
                        == native_policy::PathClass::Attachments
                })
            })
        {
            return Err(BrokerError::ProtectedPath
                .with_next("Attachments are read-only; write a copy under outputs/."));
        }
        let exposure = self.capture.turn_taint.exposure();
        let mut result = json!({"allowed": true});
        match self
            .capture
            .native
            .decide(&request, &self.capture.turn_taint)?
        {
            NativeDecision::AllowFile { resolved } => {
                let roots = self
                    .capture
                    .native
                    .roots
                    .as_ref()
                    .ok_or(BrokerError::ProtectedPath)?;
                if let Some(io_op) = io_request {
                    match io_op {
                        NativeIoRequest::Read {
                            grant_id,
                            expected_identity,
                            offset,
                            max_bytes,
                        } => {
                            let lookup = self
                                .capture
                                .native
                                .prepare_read_snapshot(
                                    &grant_id,
                                    request.tool,
                                    &resolved,
                                    expected_identity,
                                )
                                .map_err(|err| map_anchored_io_error(err, false, exposure))?;
                            if matches!(request.tool, NativeTool::Read | NativeTool::Grep)
                                && native_policy::classify(&resolved, roots).class
                                    != native_policy::PathClass::BundledSkill
                            {
                                self.capture.turn_taint.mark_approval_tainted();
                            }
                            let read_out = match lookup {
                                ReadSnapshotLookup::Hit(snapshot) => {
                                    slice_read_snapshot(&snapshot, offset, max_bytes)
                                }
                                ReadSnapshotLookup::Miss { capture_lock } => {
                                    let _capture_guard = capture_lock.lock().await;
                                    match self
                                        .capture
                                        .native
                                        .prepare_read_snapshot(
                                            &grant_id,
                                            request.tool,
                                            &resolved,
                                            expected_identity,
                                        )
                                        .map_err(|err| {
                                            map_anchored_io_error(err, false, exposure)
                                        })? {
                                        ReadSnapshotLookup::Hit(snapshot) => {
                                            slice_read_snapshot(&snapshot, offset, max_bytes)
                                        }
                                        ReadSnapshotLookup::Miss { .. } => {
                                            let state = self.state.clone();
                                            let cancel = self.capture.search_cancel.clone();
                                            let snapshot_cancel = cancel.clone();
                                            let resolved_owned = resolved.clone();
                                            let roots_owned = roots.clone();
                                            let captured = tokio::task::spawn_blocking(move || {
                                                anchored_capture_read_snapshot(
                                                    &resolved_owned,
                                                    &roots_owned,
                                                    expected_identity,
                                                    MAX_HASH_BYTES,
                                                    Instant::now() + SNAPSHOT_DEADLINE,
                                                    &cancel,
                                                    move |bytes| {
                                                        tagged_snapshot_bytes(
                                                            &state,
                                                            bytes,
                                                            &snapshot_cancel,
                                                        )
                                                        .map_err(|_| AnchoredIoError::Inaccessible)
                                                    },
                                                )
                                                .map(|opt| {
                                                    opt.map(|snapshot| {
                                                        let sha256: [u8; 32] = Sha256::digest(
                                                            snapshot.bytes.as_slice(),
                                                        )
                                                        .into();
                                                        (snapshot, sha256)
                                                    })
                                                })
                                            })
                                            .await
                                            .map_err(|_| {
                                                BrokerError::Execution(
                                                    "File read could not be checked.".into(),
                                                )
                                            })?
                                            .map_err(|err| {
                                                map_anchored_io_error(err, false, exposure)
                                            })?;
                                            let verified = self
                                                .capture
                                                .native
                                                .commit_and_cache_read_snapshot(
                                                    &grant_id,
                                                    request.tool,
                                                    &resolved,
                                                    expected_identity,
                                                    captured,
                                                )
                                                .map_err(|err| {
                                                    map_anchored_io_error(err, false, exposure)
                                                })?;
                                            match verified {
                                                Some(snapshot) => slice_read_snapshot(
                                                    &snapshot, offset, max_bytes,
                                                ),
                                                None => {
                                                    let resolved_owned = resolved.clone();
                                                    let roots_owned = roots.clone();
                                                    tokio::task::spawn_blocking(move || {
                                                        anchored_read_tainted_oversized(
                                                            &resolved_owned,
                                                            &roots_owned,
                                                            expected_identity,
                                                            offset,
                                                            max_bytes,
                                                        )
                                                    })
                                                    .await
                                                    .map_err(|_| {
                                                        BrokerError::Execution(
                                                            "File read could not be checked."
                                                                .into(),
                                                        )
                                                    })?
                                                    .map_err(|err| {
                                                        map_anchored_io_error(err, false, exposure)
                                                    })?
                                                }
                                            }
                                        }
                                    }
                                }
                            };
                            result["io"] = read_out.payload;
                            result["brokered_io"] = json!(true);
                            if read_out.untrusted {
                                self.capture.turn_taint.mark_untrusted_text();
                                result["untrusted_text"] =
                                    crate::custom_connections::taint::native_read_delimiters();
                            }
                        }
                        NativeIoRequest::Access {
                            grant_id,
                            expected_identity,
                        } => {
                            self.capture
                                .native
                                .check_access_grant(&grant_id, &resolved, expected_identity)
                                .map_err(|err| map_anchored_io_error(err, false, exposure))?;
                            let io_output = anchored_access(&resolved, roots, expected_identity)
                                .map_err(|err| map_anchored_io_error(err, false, exposure))?;
                            result["io"] = io_output;
                            result["brokered_io"] = json!(true);
                        }
                        NativeIoRequest::Write {
                            grant_id,
                            expected_identity,
                            expected_parent,
                            content,
                            create_parents,
                        } => {
                            crate::broker::validate_plain_text_bytes(
                                "io.content_base64",
                                &content,
                            )?;
                            let grant_parent = self
                                .capture
                                .native
                                .consume_write_grant(
                                    &grant_id,
                                    request.tool,
                                    &resolved,
                                    expected_identity,
                                    expected_parent.as_ref(),
                                    &content,
                                )
                                .map_err(|err| map_anchored_io_error(err, true, exposure))?;
                            let io_output = anchored_write(
                                &resolved,
                                roots,
                                expected_identity,
                                grant_parent.as_ref(),
                                &content,
                                create_parents,
                            )
                            .map_err(|err| map_anchored_io_error(err, true, exposure))?;
                            result["io"] = io_output;
                            result["brokered_io"] = json!(true);
                        }
                    }
                } else {
                    if matches!(
                        request.tool,
                        NativeTool::Read | NativeTool::Write | NativeTool::Edit
                    ) {
                        let write = matches!(request.tool, NativeTool::Write | NativeTool::Edit);
                        let admitted_write_commitment = if request.tool == NativeTool::Write {
                            Some(parse_write_commitment(params).ok_or(BrokerError::Malformed)?)
                        } else {
                            None
                        };
                        let probe = anchor_probe(&resolved, roots);
                        let expected_identity = match probe.target {
                            TargetProbe::RegularFile { dev, ino, .. }
                            | TargetProbe::Directory { dev, ino } => Some((dev, ino)),
                            _ => None,
                        };
                        result["brokered_io"] = json!(true);
                        result["require_identity"] = json!(true);
                        result["identity"] = identity_value(probe.target, write, exposure)?;
                        if write {
                            if let Some(parent) = &probe.parent {
                                result["parent"] = json!({
                                    "path": parent.path,
                                    "identity": {
                                        "dev": parent.dev.to_string(),
                                        "ino": parent.ino.to_string(),
                                    },
                                });
                            }
                        }
                        let grant_id = self.capture.native.insert_grant(AdmittedNativeGrant {
                            tool: request.tool,
                            resolved: resolved.clone(),
                            expected_identity,
                            expected_parent: probe.parent,
                            admitted_write_commitment,
                            grep_entries: None,
                            read_commitments: HashMap::new(),
                            capture_locks: HashMap::new(),
                            read_snapshot: None,
                            grep_snapshot: None,
                            consumed: false,
                        });
                        result["grant_id"] = json!(grant_id);
                    }
                    if matches!(
                        request.tool,
                        NativeTool::Ls | NativeTool::Find | NativeTool::Grep
                    ) {
                        result["search"] = native_policy::search::snapshot(
                            &resolved,
                            roots,
                            exposure,
                            request.tool != NativeTool::Ls,
                        )
                        .map_err(|error| {
                            let message = if error.kind() == std::io::ErrorKind::NotFound {
                                "Workspace file or directory not found."
                            } else {
                                "Workspace search is unavailable. Check the selected file or directory."
                            };
                            BrokerError::Execution(message.into())
                        })?;
                        if request.tool == NativeTool::Grep {
                            let mut grep_entries = HashMap::new();
                            for entry in result
                                .pointer("/search/entries")
                                .and_then(Value::as_array)
                                .into_iter()
                                .flatten()
                                .filter(|entry| entry["directory"] != true)
                            {
                                if let (Some(path), Some(dev), Some(ino)) = (
                                    entry.get("path").and_then(Value::as_str),
                                    entry
                                        .pointer("/identity/dev")
                                        .and_then(Value::as_str)
                                        .and_then(|s| s.parse::<u64>().ok()),
                                    entry
                                        .pointer("/identity/ino")
                                        .and_then(Value::as_str)
                                        .and_then(|s| s.parse::<u64>().ok()),
                                ) {
                                    grep_entries.insert(PathBuf::from(path), (dev, ino));
                                }
                            }
                            let grant_id = self.capture.native.insert_grant(AdmittedNativeGrant {
                                tool: NativeTool::Grep,
                                resolved: resolved.clone(),
                                expected_identity: None,
                                expected_parent: None,
                                admitted_write_commitment: None,
                                grep_entries: Some(grep_entries),
                                read_commitments: HashMap::new(),
                                capture_locks: HashMap::new(),
                                read_snapshot: None,
                                grep_snapshot: None,
                                consumed: false,
                            });
                            result["grant_id"] = json!(grant_id);
                            result["brokered_io"] = json!(true);
                        }
                    }
                }
                result["resolved"] = json!(resolved);
            }
            NativeDecision::Refuse(refusal) => return Err(refusal_error(refusal)),
        }
        let paths: Vec<PathBuf> = if has_io {
            Vec::new()
        } else {
            match request.tool {
                NativeTool::Read => result["resolved"]
                    .as_str()
                    .map(PathBuf::from)
                    .into_iter()
                    .collect(),
                // Rust admits the candidates before the extension performs grep;
                // check every admitted file so any matching export is delimited.
                NativeTool::Grep => result
                    .pointer("/search/entries")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|entry| entry["directory"] != true)
                    .filter_map(|entry| entry["path"].as_str().map(PathBuf::from))
                    .collect(),
                _ => Vec::new(),
            }
        };
        if !paths.is_empty() {
            let roots = self
                .capture
                .native
                .roots()
                .ok_or(BrokerError::ProtectedPath)?
                .clone();
            if paths.iter().any(|path| {
                native_policy::classify(path, &roots).class
                    != native_policy::PathClass::BundledSkill
            }) {
                self.capture.turn_taint.mark_approval_tainted();
            }
            let state = self.state.clone();
            let cancel = self.capture.search_cancel.clone();
            let untrusted = tokio::task::spawn_blocking(move || {
                crate::commands::export_trust::tagged_anchored_files(
                    &state, &roots, &paths, &cancel,
                )
            })
            .await
            .map_err(|_| BrokerError::Execution("File trust could not be checked.".into()))?
            .map_err(command_error)?;
            if untrusted {
                self.capture.turn_taint.mark_untrusted_text();
                result["untrusted_text"] =
                    crate::custom_connections::taint::native_read_delimiters();
            }
        }
        #[cfg(feature = "eval-harness")]
        if request.tool == NativeTool::Read && !has_io {
            if let (Some(capture), Some(call_id), Some(roots), Some(path)) = (
                &self.capture.eval_native_read,
                current_tool_call_id(),
                self.capture.native.roots(),
                result["resolved"].as_str(),
            ) {
                let admitted = native_policy::classify(std::path::Path::new(path), roots);
                let skill_id = (admitted.class == native_policy::PathClass::BundledSkill)
                    .then(|| {
                        let root =
                            native_policy::classify(roots.agent_skills.as_ref()?, roots).path;
                        let relative = admitted.path.strip_prefix(root).ok()?;
                        let parts = relative.iter().collect::<Vec<_>>();
                        (parts.len() == 2 && parts[1] == "SKILL.md")
                            .then(|| parts[0].to_str().map(str::to_owned))
                            .flatten()
                    })
                    .flatten();
                // This host-only sink is separate from Pi events and never
                // changes the native authorization response sent to the agent.
                capture(
                    &call_id,
                    json!({"class":format!("{:?}", admitted.class), "skill_id":skill_id}),
                );
            }
        }
        Ok(result)
    }

    /// Pi sends the final text parts after accepting the native tool result
    /// into its transcript. Authorization sees the path before the read limits.
    pub(super) async fn native_delivered_text(
        &self,
        params: &Value,
        delivery_id: &str,
    ) -> Result<Value, BrokerError> {
        if self.capture.native.roots().is_none() || !self.capture.turn_taint.untrusted_text() {
            return Err(BrokerError::MethodDenied);
        }
        let parts = exact_object(params, &["parts"], &[])?["parts"]
            .as_array()
            .ok_or(BrokerError::Malformed)?;
        let mut links = crate::custom_connections::taint::DeliveredLinks::default();
        for part in parts {
            links.scan(part.as_str().ok_or(BrokerError::Malformed)?, None);
        }
        if !links.is_empty() {
            self.capture
                .stage(delivery_id, |pending| pending.web_links = links)
                .await;
        }
        Ok(json!({}))
    }

    /// The path gate for host tools that take a workspace-relative file
    /// (`workspace_capture`, `dataset_import`, `dataset_export`). Each takes
    /// the native decision for a read or write of the same path, so a model
    /// cannot use them to reach what a file tool is refused: the Loupist's
    /// private folder, git metadata, credentials or a hard-linked alias. A
    /// capture reads what a native read may, this Chat's attachments
    /// included. An import or export also stays out of every dot-folder, and
    /// an export never creates a file a later reply loads as instructions.
    pub(super) fn host_file_gate(&self, path: &str, access: HostFile) -> Result<(), BrokerError> {
        let write = access == HostFile::Export;
        let ordinary = native_policy::ordinary_workspace_path(path, write);
        let refused = || BrokerError::ProtectedPath.with_next(ORDINARY_FILE_NEXT);
        let Some(roots) = self.capture.native.roots() else {
            // A run without native roots has no attachment folder to admit.
            return if ordinary { Ok(()) } else { Err(refused()) };
        };
        if access != HostFile::Capture && !ordinary {
            return Err(refused());
        }
        if write
            && native_policy::classify(std::path::Path::new(path), roots).class
                == native_policy::PathClass::Instructions
        {
            return Err(refused());
        }
        let request = NativeRequest {
            tool: if write {
                NativeTool::Write
            } else {
                NativeTool::Read
            },
            target: Some(std::path::PathBuf::from(path)),
        };
        match self
            .capture
            .native
            .decide(&request, &self.capture.turn_taint)?
        {
            NativeDecision::AllowFile { .. } => Ok(()),
            NativeDecision::Refuse(refusal) => Err(refusal_error(refusal)),
        }
    }

    pub(super) fn captured_attachment_snapshot_title(&self, path: &str) -> Option<String> {
        self.capture
            .file_labels
            .attachment_snapshot_title(path, self.capture.native.roots()?)
    }

    pub(super) fn workspace_capture(&self, params: Value) -> Result<Value, BrokerError> {
        let object = exact_object(&params, &["path"], &["expected_sha256"])?;
        let path = bounded_text(object.get("path"), 1, 8 * 1024)?;
        let expected = object
            .get("expected_sha256")
            .map(|value| bounded_text(Some(value), 64, 64))
            .transpose()?;
        if expected
            .as_ref()
            .is_some_and(|hash| !hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        {
            return Err(BrokerError::Malformed);
        }
        let profile = self
            .state
            .store
            .get_loupist(&self.loupist_id)
            .map_err(store_error)?
            .ok_or_else(|| BrokerError::Execution("Loupist does not exist".into()))?;
        let root = crate::fs::loupist_root::profile_workspace(&profile).map_err(command_error)?;
        let relative = crate::fs::workspace_files::relative_path(&path).map_err(command_error)?;
        self.host_file_gate(&relative, HostFile::Capture)?;
        let file = crate::fs::workspace_files::exact_text(&root, &path, expected.as_deref())
            .map_err(command_error)?;
        let untrusted = crate::commands::export_trust::contains(
            &self.state,
            file.content_sha256
                .as_deref()
                .ok_or(BrokerError::Malformed)?,
        )
        .map_err(command_error)?;
        Ok(json!({
            "path": file.path,
            "content": file.content,
            "content_sha256": file.content_sha256,
            "media_type": file.media_type,
            "size_bytes": file.size_bytes,
            "source_class": "user_file",
            "trust": if untrusted { "third_party_text" } else { "user_file" },
            "warnings": ["Local file snapshot. Authorship and external origin are unverified; this does not establish independent corroboration."],
        }))
    }
}
