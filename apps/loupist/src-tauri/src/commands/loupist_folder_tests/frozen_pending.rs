//! Compiled unchanged into both frozen readers by the cross-version rehearsal.
use super::*;
use crate::commands::knowledge::{memory_controls as reset, KnowledgeCatalogRequest};
use tauri::Manager;

#[tokio::test]
#[ignore = "driven by scripts/frozen-pending-save.py in isolated catalogs"]
async fn frozen_reset_remove_and_newer_reader_fence() {
    let base = std::path::PathBuf::from(std::env::var_os("LOUPIST_FENCE_FIXTURE").unwrap());
    assert!(base.join("synthetic-fixture").is_file());
    let action = std::env::var("LOUPIST_FENCE_ACTION").unwrap();
    let root = base.join("workspace");
    let state = AppState::for_folder_test(base.join("app"));
    if action == "create" {
        fs::create_dir(&root).unwrap();
        let owner = create_folder_loupist(&state, &root).await.unwrap().id;
        fs::write(base.join("owner"), owner.as_bytes()).unwrap();
        let mut chat = crate::test_fixtures::chat_session("chat-authoring", &owner);
        use crate::domain::ChatRole;
        chat.messages = vec![
            crate::test_fixtures::chat_message(
                "user-fixture",
                ChatRole::User,
                "Keep the test observation.",
            ),
            crate::test_fixtures::chat_message(
                "assistant-fixture",
                ChatRole::Assistant,
                "Recorded.",
            ),
        ];
        state.store.create_chat(&chat).unwrap();
        return;
    }
    let owner = fs::read_to_string(base.join("owner")).unwrap();
    if action == "fence" {
        assert!(matches!(
            state.store.lock_loupist(&owner),
            Err(crate::store::StoreError::NewerVersion)
        ));
        let reconnect = reconnect_loupist_inner(
            &state,
            &LoupistReconnectRequest {
                loupist_id: owner.clone(),
                workspace_path: root.to_str().unwrap().into(),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(reconnect.code, "loupist_newer_version");
        let importer = AppState::for_folder_test(base.join(format!(
            "importer-k{}",
            crate::knowledge::KNOWLEDGE_SCHEMA_VERSION
        )));
        assert_eq!(
            create_folder_loupist(&importer, &root)
                .await
                .unwrap_err()
                .code,
            "loupist_newer_version"
        );
        return;
    }
    assert!(matches!(
        action.as_str(),
        "reset" | "reset-remove" | "control"
    ));
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    app.manage(state);
    let expected = reset::knowledge_memory_reset_preview(
        app.state(),
        KnowledgeCatalogRequest {
            loupist_id: owner.clone(),
        },
    )
    .unwrap();
    assert_eq!(expected, Default::default());
    if action != "control" {
        let counts = reset::knowledge_memory_reset(
            app.state(),
            reset::ResetRequest {
                loupist_id: owner.clone(),
                confirm: true,
                expected,
            },
        )
        .unwrap();
        assert_eq!(counts, Default::default());
    }
    let state = app.state::<AppState>();
    let db = state.store.lock_loupist(&owner).unwrap();
    let events:i64=db.query_row("SELECT count(*) FROM knowledge_growth_events WHERE loupist_id=?1 AND actor='user' AND kind='lens_archived' AND record_id IS NULL AND json_extract(origin,'$.kind')='memory_reset'",[&owner],|r|r.get(0)).unwrap();
    assert_eq!(events, i64::from(action != "control"));
    let tickets: i64 = db
        .query_row(
            "SELECT count(*) FROM app_settings WHERE id GLOB 'pending-save/v1/*'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        tickets > 0,
        "the frozen reset leaves the injected KV untouched"
    );
    drop(db);
    if action == "reset-remove" {
        delete_loupist_inner(&state, &owner).await.unwrap();
        assert!(root.join(".loupist/knowledge-blobs/pending-v1").is_dir());
        assert!(state.store.get_loupist(&owner).unwrap().is_none());
    }
}
