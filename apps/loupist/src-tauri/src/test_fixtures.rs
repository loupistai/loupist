//! Shared builders for unit tests. Tests override fields with struct update
//! syntax instead of keeping private copies of these literals.

use crate::domain::{
    memory_refs_digest, ChatMessage, ChatMessageStatus, ChatRole, ChatSession, LoupistProfile,
    MemoryPolicy, RootFilesystemIdentity,
};
use std::{fs, path::Path};

/// A portable copy keeps the permissions of private pending-save directories.
pub(crate) fn copy_folder(source: &Path, destination: &Path) {
    fs::create_dir(destination).unwrap();
    fs::set_permissions(destination, fs::metadata(source).unwrap().permissions()).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let to = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_folder(&entry.path(), &to);
        } else {
            fs::copy(entry.path(), to).unwrap();
        }
    }
}

/// A Loupist whose workspace path is not opened. Tests that need a real folder
/// bind one through the app's folder commands instead.
pub(crate) fn loupist_profile(id: &str) -> LoupistProfile {
    LoupistProfile {
        id: id.into(),
        name: id.into(),
        focus: String::new(),
        instructions: String::new(),
        avatar: "initial".into(),
        tone: Default::default(),
        template: None,
        workspace_root: format!("/tmp/{id}"),
        runtime_filesystem_identity: None,
        root_filesystem_identity: Some(RootFilesystemIdentity {
            birth_time: None,
            device: 1,
            inode: id.bytes().fold(7u64, |hash, byte| {
                hash.wrapping_mul(31).wrapping_add(u64::from(byte))
            }),
        }),
        last_model_profile_id: None,
        created_at_ms: 1,
        updated_at_ms: 1,
    }
}

pub(crate) fn chat_session(id: &str, loupist_id: &str) -> ChatSession {
    ChatSession {
        id: id.into(),
        loupist_id: loupist_id.into(),
        pi_session_id: "123e4567-e89b-42d3-a456-426614174000".into(),
        pi_session_cache: None,
        title: "Test chat".into(),
        title_provisional: false,
        memory_policy: MemoryPolicy::default(),
        set_aside_memory: Vec::new(),
        versions: Vec::new(),
        messages: Vec::new(),
        created_at_ms: 1,
        updated_at_ms: 1,
        bot_memory: Default::default(),
        control_receipts: Default::default(),
    }
}

pub(crate) fn create_folder_loupist(
    store: &crate::store::SqliteStore,
    id: &str,
    workspace: &std::path::Path,
) {
    std::fs::create_dir_all(workspace).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    let bound = crate::fs::loupist_root::BoundLoupistRoot::open_unbound(workspace.clone()).unwrap();
    store
        .create_loupist(&LoupistProfile {
            workspace_root: workspace.to_str().unwrap().into(),
            root_filesystem_identity: bound.identity(),
            ..loupist_profile(id)
        })
        .unwrap();
}

pub(crate) fn chat_message(id: &str, role: ChatRole, content: &str) -> ChatMessage {
    ChatMessage {
        deep: None,
        tool_refusals: Vec::new(),
        feedback: None,
        id: id.into(),
        role,
        status: ChatMessageStatus::Complete,
        content: content.into(),
        created_at_ms: 1,
        lens_receipts: Vec::new(),
        memory_refs: Vec::new(),
        observed_exact_count: 0,
        refs_truncated: false,
        refs_digest: memory_refs_digest(&[]).unwrap(),
        memory_update: None,
        memory_revision: None,
        execution_model: None,
        agent_harness: None,
        attachments: Vec::new(),
        artifact_refs: Vec::new(),
        evidence_refs: Vec::new(),
        retry_context: None,
        historical_selections: Vec::new(),
        continued_from: None,
        learning_question: None,
        schedule_receipts: Vec::new(),
        progress: None,
        performance: None,
        tool_trace: None,
        failure_kind: None,
        host_composed: false,
        steer: false,
        steering: None,
        delivered_instructions: None,
        steering_offsets: None,
        retry_after_seconds: None,
        delivery: None,
        replaced_model: None,
        as_of: None,
        number_checks: Vec::new(),
        checks_overflow: false,
        as_of_report: None,
        alert: None,

        vocabulary: None,
        handoff: None,
        research_session_id: None,
        research_sessions: Vec::new(),
        handoff_note: None,
        handoff_action: None,
        scheduled: None,
        link: None,
        offers: Vec::new(),
        ask: None,
    }
}
