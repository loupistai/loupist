use super::*;
use crate::commands::{
    chat_runtime::{pending_save, saves},
    types::{chat_dto_with_memory, ChatSaveRequest, PendingSaveReason},
};

#[tokio::test]
#[ignore = "driven by scripts/frozen-pending-save.py in isolated catalogs"]
async fn candidate_reset_control_and_relaunch() {
    let base = std::path::PathBuf::from(std::env::var_os("LOUPIST_FENCE_FIXTURE").unwrap());
    assert!(base.join("synthetic-fixture").is_file());
    let owner = fs::read_to_string(base.join("owner")).unwrap();
    let action = std::env::var("LOUPIST_FENCE_ACTION").unwrap();
    let state = AppState::for_folder_test(base.join("app"));
    if state.store.get_loupist(&owner).unwrap().is_none() {
        assert_eq!(
            create_folder_loupist(&state, &base.join("workspace"))
                .await
                .unwrap()
                .id,
            owner
        );
    }
    if action == "stage" {
        pending_save::seed_frozen_pending_save(&state, &owner).unwrap();
        return;
    }
    let request = ChatSaveRequest {
        loupist_id: owner.clone(),
        thread_id: "chat-pending-save".into(),
        message_id: "assistant-pending-save".into(),
    };
    let reset = action == "after-reset";
    assert!(reset || action == "after-control");
    crate::store::pending_save::reconcile(&state.store, &owner, crate::commands::now_ms()).unwrap();
    let chat = || {
        state
            .store
            .get_chat_in_loupist(&owner, &request.thread_id)
            .unwrap()
            .unwrap()
    };
    let receipt = || {
        chat_dto_with_memory(&state, &chat())
            .unwrap()
            .messages
            .into_iter()
            .find(|m| m.id == request.message_id)
            .unwrap()
    };
    if reset {
        assert_eq!(
            saves::save_again(&state, &request).unwrap_err().code,
            "pending_save_reset"
        );
        assert_eq!(
            receipt().pending_save_reason,
            Some(PendingSaveReason::Reset)
        );
    } else if receipt().pending_save.is_some() {
        saves::save_again(&state, &request).unwrap();
        saves::run_due(&state, &owner, crate::commands::now_ms())
            .await
            .unwrap();
    }
    let stored = receipt();
    let learned = stored.memory_update.unwrap().changes;
    assert_eq!(
        learned.iter().filter(|c| c.kind == "principle").count(),
        usize::from(!reset)
    );
    let db = state.store.lock_loupist(&owner).unwrap();
    let effects: i64 = db
        .query_row(
            "SELECT count(*) FROM knowledge_lens_metadata WHERE loupist_id=?1 AND kind='principle'",
            [&owner],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(effects, i64::from(!reset));
}
