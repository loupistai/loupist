use super::arguments::bounded_text;
use super::*;
use crate::agent_harness::native_policy::{
    self,
    anchored_io::{
        anchor_probe, anchored_access, anchored_read, anchored_write, AnchoredIoError,
        NativeIoRequest,
    },
    Exposure, NativeDecision, NativeRefusal, NativeRequest, NativeRoots, NativeTool, TargetProbe,
};
use crate::custom_connections::taint::{instruction_write_refusal, HARD_LINK_WRITE_REFUSAL};

const INACCESSIBLE_NEXT: &str = "This file or folder could not be verified or accessed, so it was not touched. Check permissions and retry with an ordinary file path.";
const SEARCH_COVERS_APP_DATA_NEXT: &str = "This search root contains the app's private data folder, so it is not searched. Search a narrower folder, such as the workspace or one of its subfolders.";
const UNRESOLVABLE_NEXT: &str = "This path goes through a symbolic link that loops or cannot be read, so it is not touched. Use the real file's path.";
const CREDENTIALS_NEXT: &str = "Credential stores, container runtime folders and shell startup files are not read or written. Do not retry this path.";
const GIT_DIR_NEXT: &str = "Git metadata is not read or written. Work with research files outside .git; do not retry this path.";
const ORDINARY_FILE_NEXT: &str = "This tool works on ordinary research files. Dot-folders and dotfiles (such as `.loupist` or `.git`) and instruction files are not reached through it; choose a visible path in the workspace.";
const HARD_LINK_NEXT: &str = "This file has another name on disk and is not touched. Ask the user for an ordinary copy; do not retry this alias.";

/// The native policy's roots for one turn. Each decision reads the current
/// third-party exposure from the turn's taint.
#[derive(Default)]
pub(in crate::commands) struct NativeGate {
    roots: Option<NativeRoots>,
}

impl NativeGate {
    pub(in crate::commands) fn for_turn(roots: NativeRoots) -> Self {
        Self { roots: Some(roots) }
    }

    pub(in crate::commands) fn roots(&self) -> Option<&NativeRoots> {
        self.roots.as_ref()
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
                    let io_output = match io_op {
                        NativeIoRequest::Read {
                            expected_identity,
                            offset,
                            max_bytes,
                        } => anchored_read(&resolved, roots, expected_identity, offset, max_bytes)
                            .map_err(|err| map_anchored_io_error(err, false, exposure))?,
                        NativeIoRequest::Access { expected_identity } => {
                            anchored_access(&resolved, roots, expected_identity)
                                .map_err(|err| map_anchored_io_error(err, false, exposure))?
                        }
                        NativeIoRequest::Write {
                            expected_identity,
                            content,
                            create_parents,
                        } => anchored_write(
                            &resolved,
                            roots,
                            expected_identity,
                            &content,
                            create_parents,
                        )
                        .map_err(|err| map_anchored_io_error(err, true, exposure))?,
                    };
                    result["io"] = io_output;
                    result["brokered_io"] = json!(true);
                } else {
                    if matches!(
                        request.tool,
                        NativeTool::Read | NativeTool::Write | NativeTool::Edit
                    ) {
                        let write = matches!(request.tool, NativeTool::Write | NativeTool::Edit);
                        let probe = anchor_probe(&resolved, roots);
                        result["brokered_io"] = json!(true);
                        result["require_identity"] = json!(true);
                        result["identity"] = identity_value(probe.target, write, exposure)?;
                        if write {
                            if let Some(parent) = probe.parent {
                                result["parent"] = json!({
                                    "path": parent.path,
                                    "identity": {
                                        "dev": parent.dev.to_string(),
                                        "ino": parent.ino.to_string(),
                                    },
                                });
                            }
                        }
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
                            result["brokered_io"] = json!(true);
                        }
                    }
                }
                result["resolved"] = json!(resolved);
            }
            NativeDecision::Refuse(refusal) => return Err(refusal_error(refusal)),
        }
        let paths: Vec<PathBuf> = match request.tool {
            NativeTool::Read => result["resolved"]
                .as_str()
                .map(PathBuf::from)
                .into_iter()
                .collect(),
            // Rust admits the candidates before the extension performs grep;
            // check every admitted file so any matching export is delimited.
            NativeTool::Grep if has_io => result["resolved"]
                .as_str()
                .map(PathBuf::from)
                .into_iter()
                .collect(),
            NativeTool::Grep => result
                .pointer("/search/entries")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|entry| entry["directory"] != true)
                .filter_map(|entry| entry["path"].as_str().map(PathBuf::from))
                .collect(),
            _ => Vec::new(),
        };
        if !paths.is_empty() {
            if self.capture.native.roots().is_some_and(|roots| {
                paths.iter().any(|path| {
                    native_policy::classify(path, roots).class
                        != native_policy::PathClass::BundledSkill
                })
            }) {
                self.capture.turn_taint.mark_approval_tainted();
            }
            let state = self.state.clone();
            let cancel = self.capture.search_cancel.clone();
            let untrusted = tokio::task::spawn_blocking(move || {
                crate::commands::export_trust::tagged_files(&state, &paths, &cancel)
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
