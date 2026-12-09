use super::*;
use crate::chat::artifacts::{
    ArtifactCommit, ChatArtifact, ChatArtifactKind, ChatArtifactPayload, ChatArtifactRevision,
};
use crate::store::pending_save as tickets;

const ARTIFACT_ID: &str = "capacity-document";

#[tokio::test(start_paused = true)]
#[ignore = "spawned by pending_save_process_death_matrix"]
async fn pending_save_crash_child() {
    let root = std::path::PathBuf::from(std::env::var_os("LOUPIST_SAVE_TEST_ROOT").unwrap());
    assert!(root.join("test-owned").exists());
    let fixture = PendingMemoryFixture::new(MATERIAL);
    assert!(fixture._root.path().starts_with(&root));
    std::fs::write(root.join("profile"), fixture._root.path().to_str().unwrap()).unwrap();
    fixture.enable_graph_capture();
    let source = fixture.stage_source().await;
    fixture.stage(ToolMethod::NoteSave, json!({
        "workingNote": {"title": "Capacity review", "markdown": "Review the capacity estimate.",
                        "changeSummary": "Recorded the estimate"},
        "sourceReads": [source]
    })).await;
    let at = now_ms();
    let artifact = ChatArtifact {
        id: ARTIFACT_ID.into(),
        chat_session_id: fixture.chat.id.clone(),
        kind: ChatArtifactKind::Markdown,
        title: "Capacity document".into(),
        current_revision: 1,
        created_at_ms: at,
        updated_at_ms: at,
    };
    let revision = ChatArtifactRevision::new(
        ARTIFACT_ID.into(),
        1,
        ChatArtifactPayload::Markdown {
            number_checks: Vec::new(),
            checks_overflow: false,
            draft: false,
            schema: "loupist-markdown/1".into(),
            markdown: "Capacity estimate from the notice.".into(),
        },
        "settled-reply".into(),
        at,
    )
    .unwrap();
    fixture
        .executor
        .capture
        .artifacts
        .lock()
        .await
        .push(ArtifactCommit {
            artifact,
            revision,
            datasets: vec![],
        });
    crate::pending_crash_probe::arm(std::env::var("LOUPIST_SAVE_TEST_POINT").unwrap());
    commit_test_reply(
        &fixture.executor.state,
        &fixture.chat,
        &fixture.executor.capture,
        "Here is the capacity estimate.",
        Some(|| {}),
    )
    .await;
    tickets::reconcile(
        &fixture.executor.state.store,
        &fixture.chat.loupist_id,
        now_ms(),
    )
    .unwrap();
    panic!("the requested crash point was never reached");
}

#[tokio::test]
async fn pending_save_process_death_matrix() {
    let sibling = format!(
        "{}::pending_save_crash_child",
        module_path!().split_once("::").unwrap().1
    );
    let before_checkpoint = [
        "before_reservation",
        "reserved",
        "temp_written",
        "file_synced",
        #[cfg(unix)]
        "published_name",
        "dir_synced",
        "ticket_inserted",
    ];
    let after_checkpoint = [
        "answer_committed",
        "before_promotion",
        "promoted",
        "group_started",
        "group_released",
        "group_started#2",
        "group_released#2",
        "consumed",
    ];
    let after_commit = [
        "memory_committed",
        "event_sent",
        "before_unlink",
        "unlinked",
    ];
    for &point in before_checkpoint
        .iter()
        .chain(&after_checkpoint)
        .chain(&after_commit)
    {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap();
        std::fs::write(path.join("test-owned"), b"").unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([sibling.as_str(), "--ignored", "--exact", "--nocapture"])
            .env("LOUPIST_SAVE_TEST_ROOT", &path)
            .env("LOUPIST_SAVE_TEST_POINT", point)
            .env("TMPDIR", &path)
            .env("TMP", &path)
            .env("TEMP", &path)
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(86),
            "{point}: {} {}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        let fixture =
            std::path::PathBuf::from(std::fs::read_to_string(path.join("profile")).unwrap());
        assert!(fixture.starts_with(&path));
        let owner = "pending-memory";
        for launch in 0..2 {
            let state = AppState::for_folder_test(fixture.join("app"));
            tickets::reconcile(&state.store, owner, now_ms()).unwrap();
            let pending = tickets::tickets(&state.store, owner).unwrap();
            let recover = after_checkpoint.contains(&point) && launch == 0;
            assert_eq!(
                pending.len(),
                usize::from(recover),
                "{point} launch {launch}"
            );
            if recover {
                super::super::super::saves::run_due(&state, owner, now_ms())
                    .await
                    .unwrap();
            }
            let chat = state
                .store
                .get_chat_in_loupist(owner, "pending-chat")
                .unwrap()
                .unwrap();
            let answered = !before_checkpoint.contains(&point);
            assert_eq!(
                chat.messages
                    .iter()
                    .filter(|m| m.id == "settled-reply")
                    .count(),
                usize::from(answered),
                "{point}"
            );
            if answered {
                let reply = chat
                    .messages
                    .iter()
                    .find(|m| m.id == "settled-reply")
                    .unwrap();
                assert_eq!(reply.artifact_refs.len(), 1, "{point}");
                assert_eq!(reply.artifact_refs[0].artifact_id, ARTIFACT_ID, "{point}");
                assert_eq!(reply.artifact_refs[0].revision, 1, "{point}");
                let changes = &reply.memory_update.as_ref().unwrap().changes;
                assert_eq!(
                    changes.iter().filter(|c| c.kind == "Source").count(),
                    1,
                    "{point}"
                );
                assert_eq!(
                    changes
                        .iter()
                        .filter(|c| c.kind == "Research" && c.title == "Capacity review")
                        .count(),
                    1,
                    "{point}"
                );
            }
            {
                let db = state.store.lock_loupist(owner).unwrap();
                let artifacts: i64 = db.query_row(
                    "SELECT count(*) FROM chat_artifacts WHERE id=?1 AND chat_session_id='pending-chat' AND current_revision=1",
                    [ARTIFACT_ID], |row| row.get(0),
                ).unwrap();
                assert_eq!(artifacts, i64::from(answered), "{point}");
                for table in [
                    "knowledge_records WHERE kind='source' AND owner_loupist_id",
                    "knowledge_graph_outbox WHERE loupist_id",
                    "knowledge_research_records WHERE loupist_id",
                ] {
                    let count: i64 = db
                        .query_row(&format!("SELECT count(*) FROM {table}=?1"), [owner], |r| {
                            r.get(0)
                        })
                        .unwrap();
                    assert_eq!(count, i64::from(answered), "{point} {table}");
                }
            }
            state.close_after_turns_for_restart_test().await;
        }
    }
}
