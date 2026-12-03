//! World storage diagnostics for the Loupist's Memory settings.

use crate::knowledge::world_evidence::{
    self, CheckResult, ConversionState, HeldReason, WorldEvidence, WorldHead,
};

use super::{
    admit, map_knowledge, map_knowledge_store, AppState, CommandError, Deserialize, Serialize,
    State,
};

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldStorageHealthRequest {
    loupist_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    check: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
enum WorldStorageStore {
    Snapshot,
    Tables,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
enum WorldStorageState {
    Matched,
    Unchecked,
    Rebuilding,
    Held,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
struct WorldStorageStatus {
    record_id: String,
    store: WorldStorageStore,
    state: WorldStorageState,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    held_reason: Option<HeldReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<f64>", optional))]
    last_checked_at_ms: Option<i64>,
    evidence: Option<WorldEvidence>,
}

impl WorldStorageStatus {
    fn new(head: WorldHead, evidence: Option<WorldEvidence>) -> Self {
        let latest = evidence.as_ref().and_then(WorldEvidence::current_check);
        let at_head =
            latest.filter(|check| Some(check.revision_id.as_str()) == head.revision_id.as_deref());
        let conversion = evidence.as_ref().map(|row| &row.conversion);
        let store = match conversion.map(|conversion| conversion.state) {
            Some(ConversionState::Tables) => WorldStorageStore::Tables,
            _ => WorldStorageStore::Snapshot,
        };
        let held_reason = conversion
            .filter(|conversion| conversion.state == ConversionState::Held)
            .map(|conversion| conversion.reason)
            .filter(|reason| !matches!(reason, HeldReason::None | HeldReason::Soak));
        let state = if held_reason.is_some() {
            WorldStorageState::Held
        } else {
            match at_head.map(|check| check.result) {
                Some(CheckResult::Equal) => WorldStorageState::Matched,
                Some(CheckResult::Mismatch) => WorldStorageState::Rebuilding,
                _ => WorldStorageState::Unchecked,
            }
        };
        Self {
            record_id: head.record_id,
            store,
            state,
            held_reason,
            last_checked_at_ms: latest.map(|check| check.at_ms),
            evidence,
        }
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldStorageHealth {
    worlds: Vec<WorldStorageStatus>,
}

#[tauri::command(async)]
pub fn knowledge_world_storage_health(
    state: State<'_, AppState>,
    request: WorldStorageHealthRequest,
) -> Result<WorldStorageHealth, CommandError> {
    health(&state, &request)
}

fn health(
    state: &AppState,
    request: &WorldStorageHealthRequest,
) -> Result<WorldStorageHealth, CommandError> {
    let owner = &request.loupist_id;
    // A check may repair derived tables. It participates in the same admission
    // boundary as a renderer Memory mutation.
    let _activity = if request.check {
        Some(super::admit_mutation(state, owner)?)
    } else {
        admit(state, owner)?;
        None
    };
    let connection = state
        .store
        .lock_loupist(owner)
        .map_err(map_knowledge_store)?;
    let worlds = world_evidence::heads(&connection, owner).map_err(map_knowledge)?;
    let worlds = worlds
        .into_iter()
        .map(|head| {
            if let Some(revision) = head.revision_id.as_deref().filter(|_| request.check) {
                world_evidence::check(&connection, &head.record_id, revision)?;
            }
            let evidence = world_evidence::read(&connection, &head.record_id)?;
            Ok(WorldStorageStatus::new(head, evidence))
        })
        .collect::<crate::knowledge::KnowledgeResult<_>>()
        .map_err(map_knowledge)?;
    Ok(WorldStorageHealth { worlds })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::tests::{profile, seed_profile};
    use crate::knowledge::{CreateRecord, KnowledgeStore, RecordKind, SealWorld};

    #[test]
    fn health_check_repairs_the_head_and_returns_matched_with_mismatch_history() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let owner = "loupist-a";
        seed_profile(state.store.as_ref(), &profile(owner, &workspace, 1));
        let blobs = super::super::knowledge_blobs(&state).unwrap();
        let store = KnowledgeStore::attach(state.store.clone(), blobs);
        let world = store
            .create_record(CreateRecord {
                loupist_id: owner.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        let revision = store
            .seal_world(SealWorld {
                loupist_id: owner.into(),
                record_id: world.record_id.clone(),
                expected_revision_id: None,
                at_ms: 2,
                nodes: Vec::new(),
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap();
        state
            .store
            .lock()
            .unwrap()
            .execute(
                "UPDATE knowledge_world_tables_state SET counts_json = '{}'
                 WHERE world_record_id = ?1",
                [&world.record_id],
            )
            .unwrap();

        let request = |check| WorldStorageHealthRequest {
            loupist_id: owner.into(),
            check,
        };
        let checked = health(&state, &request(true)).unwrap();
        let status = serde_json::to_value(&checked.worlds[0]).unwrap();
        assert_eq!(status["state"], "matched");
        assert_eq!(status["evidence"]["lastCheck"]["result"], "equal");
        assert_eq!(
            status["evidence"]["lastCheck"]["revisionId"],
            revision.revision_id
        );
        assert_eq!(status["evidence"]["checks"]["mismatch"], 1);
        assert_eq!(
            status["evidence"]["lastMismatch"]["revisionId"],
            revision.revision_id
        );
        assert_eq!(
            status["evidence"]["lastMismatch"]["tables"],
            serde_json::json!({"knowledge_world_tables_state": 1}),
        );
        assert_eq!(status["evidence"]["publications"]["rebuilt"], 2);
        let connection = state.store.lock().unwrap();
        assert_eq!(
            crate::knowledge::world_tables::verify(&connection, &world.record_id),
            crate::knowledge::world_tables::Verdict::Equal,
        );
        drop(connection);
        let stored = health(&state, &request(false)).unwrap();
        assert_eq!(serde_json::to_value(&stored.worlds[0]).unwrap(), status);
    }

    #[test]
    fn health_checks_only_owned_heads_and_keeps_evidence_across_restart() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        let state = AppState::for_folder_test(app.clone());
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let owner = "loupist-a";
        seed_profile(state.store.as_ref(), &profile(owner, &workspace, 1));
        state.close_for_restart_test();

        // Seed an older, checked head without binding the folder in AppState.
        let database = workspace.join(".loupist/loupist.sqlite3");
        let store = KnowledgeStore::open(&database).unwrap();
        let world = store
            .create_record(CreateRecord {
                loupist_id: owner.into(),
                kind: RecordKind::World,
                title: "Private World".into(),
                at_ms: 1,
            })
            .unwrap();
        let revision = store
            .seal_world(SealWorld {
                loupist_id: owner.into(),
                record_id: world.record_id.clone(),
                expected_revision_id: None,
                at_ms: 2,
                nodes: Vec::new(),
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap();
        {
            let connection = store.app_store().lock().unwrap();
            connection.execute(
                "INSERT INTO knowledge_records VALUES ('rec_other', 'world', 'loupist-other', 'Other private World', 1)", []
            ).unwrap();
            connection
                .execute(
                    "UPDATE app_settings SET data_json = json_set(data_json, '$.lastCheck.atMs', 1)
                 WHERE id = ?1",
                    [format!("world_storage_evidence:{}", world.record_id)],
                )
                .unwrap();
        }
        drop(store);

        let request = |check| WorldStorageHealthRequest {
            loupist_id: owner.into(),
            check,
        };
        let await_start = |state: &AppState, starts| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let mut status = health(state, &request(false)).unwrap();
                assert_eq!(status.worlds.len(), 1);
                assert_eq!(status.worlds[0].record_id, world.record_id);
                if status.worlds[0].evidence.as_ref().unwrap().starts.stamped == starts {
                    return status.worlds.remove(0);
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "first binding did not check the saved World"
                );
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        };

        let state = AppState::for_folder_test(app.clone());
        let before = await_start(&state, 1);
        assert_eq!(before.state, WorldStorageState::Matched);
        let before = before.evidence.unwrap();
        assert_eq!(before.publications.rebuilt, 1);
        assert_eq!(before.checks.equal, 2);
        let checked = health(&state, &request(true)).unwrap();
        assert_eq!(checked.worlds[0].state, WorldStorageState::Matched);
        let evidence = checked.worlds[0].evidence.as_ref().unwrap();
        assert_eq!(
            evidence.last_check.as_ref().unwrap().revision_id,
            revision.revision_id
        );
        assert_eq!(evidence.checks.equal, before.checks.equal + 1);
        assert!(health(
            &state,
            &WorldStorageHealthRequest {
                loupist_id: "missing".into(),
                check: false
            }
        )
        .is_err());

        state.close_for_restart_test();
        let state = AppState::for_folder_test(app);
        let same_day = await_start(&state, 2).evidence.unwrap();
        assert_eq!(same_day.publications, evidence.publications);
        assert_eq!(
            same_day.checks.equal, evidence.checks.equal,
            "one startup check per local day"
        );
    }
}
