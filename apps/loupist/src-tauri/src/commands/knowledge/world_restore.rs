//! Renderer-only World checkpoints, restore and native export.

use std::{
    io::Write,
    path::{Path, PathBuf},
};

use crate::knowledge::{
    load_settings,
    world_restore::{self, WorldCheckpoints, WorldRestorePreview, BUSY, UNAVAILABLE},
    KnowledgeError, KnowledgeWrite, SourcesRetried,
};

use super::{
    admit, admit_mutation, with_loupist_knowledge, world_worker_unavailable, AppState,
    CommandError, Deserialize, KnowledgeCatalogRequest, State,
};

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRestoreRequest {
    loupist_id: String,
    #[cfg_attr(test, ts(type = "number"))]
    checkpoint_seq: i64,
    preview: bool,
    revision: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRereadSourcesRequest {
    loupist_id: String,
    restored_revision_id: String,
    record_ids: Vec<String>,
    max_llm_calls: u32,
}

#[tauri::command(async)]
pub fn knowledge_world_checkpoints(
    state: State<'_, AppState>,
    request: KnowledgeCatalogRequest,
) -> Result<WorldCheckpoints, CommandError> {
    admit(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id, |tx, _| {
        world_restore::checkpoints(tx, &request.loupist_id)
    })
}

#[tauri::command(async)]
pub fn knowledge_world_restore(
    state: State<'_, AppState>,
    request: WorldRestoreRequest,
) -> Result<WorldRestorePreview, CommandError> {
    apply(&state, &request)
}

fn apply(
    state: &AppState,
    request: &WorldRestoreRequest,
) -> Result<WorldRestorePreview, CommandError> {
    let owner = &request.loupist_id;
    let _activity = if request.preview {
        admit(state, owner)?;
        None
    } else {
        Some(admit_mutation(state, owner)?)
    };
    let result = with_loupist_knowledge(state, owner, |tx, blobs| {
        if request.preview {
            world_restore::preview(tx, owner, request.checkpoint_seq, &request.revision)
        } else {
            world_restore::restore(
                tx,
                blobs,
                owner,
                request.checkpoint_seq,
                &request.revision,
                crate::commands::now_ms(),
            )
        }
    })?;
    if !request.preview {
        state.graph.wake();
    }
    Ok(result)
}

#[tauri::command(async)]
pub fn knowledge_world_reread_sources(
    state: State<'_, AppState>,
    request: WorldRereadSourcesRequest,
) -> Result<SourcesRetried, CommandError> {
    let owner = &request.loupist_id;
    let _activity = admit_mutation(&state, owner)?;
    if !state.graph.runtime_available() {
        return Err(world_worker_unavailable());
    }
    let result = with_loupist_knowledge(&state, owner, |tx, blobs| {
        let settings = load_settings(tx, owner)?;
        KnowledgeWrite::bind(tx, blobs).reread_restored_sources(
            &settings,
            owner,
            &request.restored_revision_id,
            &request.record_ids,
            request.max_llm_calls,
            crate::commands::now_ms(),
        )
    })?;
    if result.continued > 0 {
        state.graph.wake();
    }
    Ok(result)
}

pub(super) fn refusal(error: &KnowledgeError) -> Option<CommandError> {
    match error {
        KnowledgeError::Invalid(UNAVAILABLE) => Some(CommandError::new(
            "world_restore_unavailable",
            "This World checkpoint is unavailable.",
        )),
        KnowledgeError::Invalid(BUSY) => Some(CommandError::new(
            "world_restore_busy",
            "A World job is running. Pause World processing and try again.",
        )),
        _ => None,
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn knowledge_world_export(
    state: State<'_, AppState>,
    request: KnowledgeCatalogRequest,
) -> Result<Option<String>, CommandError> {
    let state = state.inner().clone();
    let owner = request.loupist_id;
    let admission_state = state.clone();
    let admission_owner = owner.clone();
    tokio::task::spawn_blocking(move || admit(&admission_state, &admission_owner))
        .await
        .map_err(|error| CommandError::internal(error.to_string()))??;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Export World")
        .set_file_name("world.json")
        .add_filter("World JSON", &["json"])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    export_selected(state, owner, file.path().to_owned())
        .await
        .map(Some)
}

async fn export_selected(
    state: AppState,
    owner: String,
    path: PathBuf,
) -> Result<String, CommandError> {
    tokio::task::spawn_blocking(move || {
        // Recheck admission after the dialog. Hold the activity through the save.
        let _activity = admit_mutation(&state, &owner)?;
        let snapshot =
            with_loupist_knowledge(&state, &owner, |tx, _| world_restore::export(tx, &owner))?;
        save_export(&state, &path, &snapshot)?;
        Ok(path.display().to_string())
    })
    .await
    .map_err(|error| CommandError::internal(error.to_string()))?
}

fn save_export(state: &AppState, path: &Path, snapshot: &str) -> Result<(), CommandError> {
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
    {
        return Err(CommandError::invalid(
            "Choose a .json file for the World export.",
        ));
    }
    let invalid = |error: std::io::Error| CommandError::invalid(error.to_string());
    let io_error = |error: std::io::Error| CommandError::internal(error.to_string());
    let parent = path
        .parent()
        .ok_or_else(|| CommandError::invalid("Missing export directory"))?
        .canonicalize()
        .map_err(invalid)?;
    let name = path
        .file_name()
        .ok_or_else(|| CommandError::invalid("Missing export filename"))?;
    let path = parent.join(name);
    let app_dir = &state.artifacts.app_data_dir;
    let app_dir = app_dir.canonicalize().unwrap_or_else(|_| app_dir.clone());
    if parent.starts_with(app_dir)
        || parent
            .components()
            .any(|part| part.as_os_str() == ".loupist")
    {
        return Err(CommandError::invalid(
            "Choose a location outside Loupist's private storage.",
        ));
    }
    if state.store.is_folder_catalog() {
        for profile in state
            .store
            .list_loupists()
            .map_err(crate::commands::map_store)?
        {
            let private = Path::new(&profile.workspace_root).join(".loupist");
            if private
                .canonicalize()
                .is_ok_and(|path| parent.starts_with(path))
            {
                return Err(CommandError::invalid(
                    "Choose a location outside Loupist's private storage.",
                ));
            }
        }
    }
    if std::fs::symlink_metadata(&path).is_ok_and(|metadata| !metadata.is_file()) {
        return Err(CommandError::invalid("Choose a regular export file."));
    }
    // Publish the completed JSON in one rename. The temporary file is private
    // and replacing the destination never follows a link at the final path.
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(io_error)?;
    temp.write_all(snapshot.as_bytes()).map_err(io_error)?;
    temp.as_file().sync_all().map_err(io_error)?;
    // A World can include third-party prose without per-field authorship.
    crate::commands::export_trust::record(state, snapshot.as_bytes())?;
    temp.persist(path).map_err(|error| io_error(error.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        broker::ToolMethod,
        commands::knowledge::as_of_oracle::{self as oracle, Built, Spec, LOUPIST},
        knowledge::{
            world_episodes,
            world_store::{self, checkpoint, Tier},
            Authorship, SealWorld, WorldSnapshotBody,
        },
    };
    use rusqlite::params;
    use serde_json::{json, Value};

    #[test]
    fn no_agent_catalog_route_reaches_world_restore_commands() {
        let catalog = include_str!("../../../../agent/tool-catalog.json");
        for name in [
            "world_checkpoints",
            "world_restore",
            "world_reread_sources",
            "world_export",
        ] {
            let command = format!("knowledge_{name}");
            assert!(!catalog.contains(name));
            for route in [name.to_owned(), command, name.replace('_', ".")] {
                assert!(
                    serde_json::from_value::<ToolMethod>(json!(route)).is_err(),
                    "{route}"
                );
            }
        }
    }

    pub(super) fn head(built: &Built) -> (String, String) {
        with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
            let (revision, _) = world_store::load_body(tx, &built.world, Tier::All)?;
            Ok((revision.revision_id, world_restore::export(tx, LOUPIST)?))
        })
        .unwrap()
    }

    fn first_read(built: &Built) -> (i64, String) {
        with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
            let seq = world_restore::checkpoints(tx, LOUPIST)?.checkpoints[0].seq;
            Ok((
                seq,
                checkpoint::export_body(tx, &built.world, seq)?.snapshot_json,
            ))
        })
        .unwrap()
    }

    pub(super) fn request(seq: i64, revision: &str, preview: bool) -> WorldRestoreRequest {
        WorldRestoreRequest {
            loupist_id: LOUPIST.into(),
            checkpoint_seq: seq,
            preview,
            revision: revision.into(),
        }
    }

    #[test]
    fn world_restore_reread_command_requeues_a_completed_source() {
        use crate::commands::knowledge::{
            knowledge_graph_retry_sources, KnowledgeGraphRetrySourcesRequest,
        };
        use crate::knowledge::{store_settings, GraphProcessingSettings};
        use tauri::Manager;

        let spec = Spec::manual(Vec::new(), Vec::new());
        let built = oracle::build(&spec, &spec.plan());
        let (checkpoint, _) = first_read(&built);
        let store = oracle::knowledge(&built.state);
        let later = oracle::source(
            "later",
            Authorship::Publisher,
            Some("2026-03-05"),
            "2026-03-05",
        );
        let source = store
            .retain_new_source(oracle::filing_request(&later))
            .unwrap();
        let at_ms = later.ingest_at_ms;
        let mut settings = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("fixture".into()),
            helper_model: Some("fixture".into()),
            ..Default::default()
        };
        let job = store
            .transact(|write| {
                store_settings(write.transaction(), LOUPIST, &settings)?;
                write.enqueue_source_world(LOUPIST, &source, &settings, at_ms)
            })
            .unwrap()
            .unwrap();
        let running = store
            .graph_mark_running(&settings, &job.job_id, at_ms + 1)
            .unwrap();
        let attempt = running.document.attempt_id.as_deref().unwrap();
        store.graph_note_inference(&job.job_id, attempt).unwrap();
        let artifact = r#"{"nodes":[],"claims":[]}"#;
        let completed = store
            .graph_publish_and_complete(
                &mut settings,
                &job.job_id,
                attempt,
                artifact,
                &crate::util::sha256(artifact.as_bytes()),
                at_ms + 2,
                false,
            )
            .unwrap();
        assert_eq!(completed.status, "completed");
        let previous = completed.document.sealed_revision_id.as_deref().unwrap();

        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(built.state.clone());
        let restored =
            knowledge_world_restore(app.state(), request(checkpoint, previous, false)).unwrap();
        assert_eq!(
            restored.sources_read_since,
            std::slice::from_ref(&source.record_id)
        );
        let revision = restored.revision_id.unwrap();
        let allowance = settings.max_llm_calls;
        let retry = knowledge_graph_retry_sources(
            KnowledgeGraphRetrySourcesRequest {
                loupist_id: LOUPIST.into(),
                record_ids: restored.sources_read_since.clone(),
                max_llm_calls: allowance,
            },
            app.state(),
        )
        .unwrap();
        assert_eq!(
            retry,
            SourcesRetried {
                continued: 0,
                skipped: 1
            }
        );

        let reread = |owner: &str, restored_revision_id: &str, max_llm_calls| {
            knowledge_world_reread_sources(
                app.state(),
                WorldRereadSourcesRequest {
                    loupist_id: owner.into(),
                    restored_revision_id: restored_revision_id.into(),
                    record_ids: restored.sources_read_since.clone(),
                    max_llm_calls,
                },
            )
        };
        assert_eq!(
            reread("loupist-missing", &revision, allowance)
                .unwrap_err()
                .code
                .as_str(),
            "not_found"
        );
        assert_eq!(
            reread(LOUPIST, previous, allowance)
                .unwrap_err()
                .code
                .as_str(),
            "conflict"
        );
        assert_eq!(
            reread(LOUPIST, &revision, allowance + 1)
                .unwrap_err()
                .code
                .as_str(),
            "allowance_changed"
        );
        assert_eq!(
            reread(LOUPIST, &revision, allowance).unwrap(),
            SourcesRetried {
                continued: 1,
                skipped: 0
            }
        );
        assert_eq!(
            reread(LOUPIST, &revision, allowance).unwrap(),
            SourcesRetried {
                continued: 0,
                skipped: 1
            }
        );
        let jobs: Vec<_> = store
            .graph_jobs(LOUPIST)
            .unwrap()
            .into_iter()
            .filter(|job| job.document.source_binding.is_some())
            .collect();
        assert_eq!(jobs.len(), 2);
        assert_eq!(store.graph_job(LOUPIST, &job.job_id).unwrap(), completed);
        let queued = jobs
            .iter()
            .find(|candidate| candidate.job_id != job.job_id)
            .unwrap();
        assert_eq!(queued.status, "queued");
        assert_eq!(queued.world_revision_id, revision);
        assert_eq!(
            queued
                .document
                .source_binding
                .as_ref()
                .unwrap()
                .source_record_id,
            source.record_id
        );
    }

    #[test]
    fn world_restore_round_trip_and_cutoff_after_reading_again() {
        oracle::for_each_seed("world_restore", |seed| {
            let mut rng = oracle::Rng::new(seed);
            let cutoff = chrono::NaiveDate::from_ymd_opt(2026, 3, 3).unwrap();
            let sources = vec![
                oracle::source(
                    "first",
                    Authorship::Publisher,
                    Some("2026-03-02"),
                    "2026-03-02",
                ),
                oracle::source(
                    "later",
                    Authorship::Publisher,
                    Some("2026-03-05"),
                    "2026-03-05",
                ),
            ];
            let mut claims = vec![oracle::claim("claim-first", [0, 1], &[0])];
            let later_count = 1 + rng.below(4);
            for index in 0..later_count {
                claims.push(oracle::claim(
                    &format!("claim-later-{index}"),
                    [0, 2 + rng.below(2)],
                    &[1],
                ));
            }
            let mut spec = Spec::manual(sources, claims);
            spec.lens = Some(oracle::LensSpec {
                at_ms: spec.sources[1].ingest_at_ms + 1,
                sections: vec![("logic".into(), vec![1])],
                quote: None,
                by_turn: false,
                spans: Vec::new(),
            });
            let mut full = oracle::build(&spec, &spec.plan());
            let mut prefix_plan = spec.prefix_plan(cutoff);
            prefix_plan.lens_at = None;
            let prefix = oracle::build(&spec, &prefix_plan);
            let (seq, expected) = first_read(&full);
            let (original, original_body) = head(&full);
            assert_ne!(original_body, expected);
            let preview = apply(&full.state, &request(seq, &original, true)).unwrap();
            let later = &full.sources[&1];
            assert_eq!(
                preview.sources_read_since,
                std::slice::from_ref(&later.record_id)
            );
            assert_eq!(preview.claims_removed, later_count);
            assert_eq!(preview.claims_returned, 0);
            assert_eq!(preview.lens_sections_affected, 1);
            assert!(preview.revision_id.is_none());
            assert_eq!(head(&full).0, original);

            let restored = apply(&full.state, &request(seq, &original, false))
                .unwrap()
                .revision_id
                .unwrap();
            assert_eq!(head(&full), (restored.clone(), expected.clone()));
            let restored_view = with_loupist_knowledge(&full.state, LOUPIST, |tx, blobs| {
                KnowledgeWrite::bind(tx, blobs)
                    .read_lens_page_for_cutoff(LOUPIST, full.lens.as_deref().unwrap())
            })
            .unwrap();
            assert!(restored_view
                .body
                .sections()
                .iter()
                .any(|section| section.contested));
            let (undo, restored_at, events) = with_loupist_knowledge(&full.state, LOUPIST, |tx, _| {
                let checkpoints = world_restore::checkpoints(tx, LOUPIST)?.checkpoints;
                assert_eq!(checkpoints.len(), 2);
                assert_eq!(checkpoints[0].reason, "before_restore");
                assert_eq!(checkpoints[1].seq, seq);
                let (head_seq, at_ms): (i64, i64) = tx.query_row(
                    "SELECT seq, at_ms FROM knowledge_world_revisions WHERE revision_id = ?1 AND origin = 'restore'",
                    [&restored], |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert!(head_seq > checkpoints[0].seq);
                let mut stmt = tx.prepare("SELECT kind FROM knowledge_growth_events WHERE loupist_id = ?1 AND record_id = ?2 AND at_ms >= ?3")?;
                let events = stmt.query_map(params![LOUPIST, full.world, at_ms], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok((checkpoints[0].seq, at_ms, events))
            }).unwrap();
            assert_eq!(events, ["world_restored"]);
            assert_eq!(
                apply(&full.state, &request(seq, &original, true))
                    .unwrap_err()
                    .code
                    .as_str(),
                "conflict"
            );
            assert_eq!(
                apply(&full.state, &request(400, &restored, true))
                    .unwrap_err()
                    .code
                    .as_str(),
                "world_restore_unavailable"
            );

            let undone = apply(&full.state, &request(undo, &restored, false))
                .unwrap()
                .revision_id
                .unwrap();
            assert_eq!(head(&full), (undone.clone(), original_body.clone()));

            // The undo replaces the retained pair. Restore its before_restore
            // again, then publish the later Source through the extraction seal.
            let (before_undo, _) = first_read(&full);
            let restored_again = apply(&full.state, &request(before_undo, &undone, false))
                .unwrap()
                .revision_id
                .unwrap();
            assert_eq!(head(&full).1, expected);
            let mut body: WorldSnapshotBody = serde_json::from_str(&original_body).unwrap();
            let reingested = with_loupist_knowledge(&full.state, LOUPIST, |tx, blobs| {
                let mut episode =
                    world_episodes::by_source(tx, LOUPIST, &later.record_id)?.remove(0);
                let at_ms = restored_at + 1_000;
                episode.episode_id.push_str("_again");
                episode.job_id.push_str("-again");
                episode.previous_revision_id = Some(restored_again.clone());
                episode.created_at_ms = at_ms;
                for claim in &mut body.claims {
                    if claim.id.starts_with("claim-later-") {
                        claim.recorded_at_ms = Some(at_ms);
                    }
                }
                let dependencies = full
                    .sources
                    .values()
                    .map(|source| crate::knowledge::EvidenceRevision {
                        record_id: source.record_id.clone(),
                        revision_digest: source.revision_digest.clone(),
                        role: crate::knowledge::DependencyRole::WorldSource,
                    })
                    .collect();
                KnowledgeWrite::bind(tx, blobs).publish_world_from_source(
                    SealWorld {
                        loupist_id: LOUPIST.into(),
                        record_id: full.world.clone(),
                        expected_revision_id: Some(restored_again),
                        at_ms,
                        nodes: body.nodes,
                        claims: body.claims,
                        annotations: body.annotations,
                        dependencies,
                    },
                    later,
                    "Later Source",
                    episode,
                    body.temporal,
                    None,
                )
            })
            .unwrap();
            full.names.push((reingested.revision_id, "W@head".into()));
            let world_view = |built: &Built| {
                let answer = oracle::run_tool(
                    built,
                    Some(cutoff),
                    ToolMethod::WorldRead,
                    json!({"scope":"world", "recordId":built.world}),
                );
                assert!(answer.result.get("error").is_none(), "{}", answer.result);
                oracle::normalize(
                    &json!({ "result": answer.result, "receipts": answer.receipts }),
                    &built.names,
                )
            };
            let lhs = world_view(&full);
            let rhs = world_view(&prefix);
            if let Some(mismatch) = oracle::first_difference(&lhs, &rhs, "world_read") {
                return Err(mismatch);
            }
            Ok(())
        });
    }

    #[test]
    fn rebuild_from_log_repairs_link_order_and_refuses_damaged_images() {
        let source = |name, day| oracle::source(name, Authorship::Publisher, Some(day), day);
        let mut spec = Spec::manual(
            vec![source("first", "2026-03-02"), source("later", "2026-03-05")],
            vec![
                oracle::claim("claim-one", [0, 1], &[0]),
                oracle::claim("claim-two", [0, 1], &[1]),
                oracle::claim("claim-three", [0, 2], &[1]),
            ],
        );
        for right in [1, 2, 1] {
            spec.links.push(oracle::LinkSpec {
                left: 0,
                right,
                selected_by: 1,
                same_by: None,
                also_same_by: vec![],
            });
        }
        let built = oracle::build(&spec, &spec.plan());
        let (revision, before) = head(&built);
        let mut connection = built.state.store.lock().unwrap();
        let mut tx = connection.transaction().unwrap();
        let world = &built.world;
        let logged: i64 = tx.query_row(
            "SELECT count(*) FROM knowledge_world_row_log WHERE world_record_id = ?1 AND kind = 'link_order' AND after_json IS NOT NULL",
            [world], |row| row.get(0),
        ).unwrap();
        assert!(logged >= 2);
        tx.execute(
            "DELETE FROM knowledge_world_links WHERE world_record_id = ?1",
            [world],
        )
        .unwrap();
        tx.execute(
            "UPDATE knowledge_world_nodes SET body_json = '{}' WHERE world_record_id = ?1",
            [world],
        )
        .unwrap();
        world_restore::rebuild_from_log(&mut tx, world).unwrap();
        assert_eq!(
            crate::knowledge::world_tables::verify(&tx, world),
            crate::knowledge::world_tables::Verdict::Equal
        );
        assert_eq!(world_restore::export(&tx, LOUPIST).unwrap(), before);
        assert_eq!(
            world_store::load_body(&tx, world, Tier::All)
                .unwrap()
                .0
                .revision_id,
            revision
        );

        tx.execute("UPDATE knowledge_world_row_log SET after_json = '\"wrong-pair\"' WHERE world_record_id = ?1 AND kind = 'link_order' AND object_id = '0'", [world]).unwrap();
        tx.execute(
            "UPDATE knowledge_world_nodes SET body_json = '{}' WHERE world_record_id = ?1",
            [world],
        )
        .unwrap();
        assert_eq!(
            world_restore::rebuild_from_log(&mut tx, world)
                .unwrap_err()
                .to_string(),
            KnowledgeError::Invalid(UNAVAILABLE).to_string()
        );
        let damaged: String = tx
            .query_row(
                "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id = ?1 LIMIT 1",
                [world],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(damaged, "{}");
    }

    #[test]
    fn world_restore_evicts_cutoff_memos_and_keeps_the_undo_checkpoint_across_folder_reopen() {
        use crate::commands::knowledge::as_of::{world_claims_as_of, Cutoff};
        use crate::commands::tests::{profile, seed_profile};
        use crate::knowledge::world_store::known::{memo_entry_count, test_memo};
        use crate::knowledge::{CreateRecord, KnowledgeStore, RecordKind};

        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let state = AppState::for_folder_test(app.clone());
        seed_profile(state.store.as_ref(), &profile(LOUPIST, &workspace, 1));
        let store = KnowledgeStore::for_loupist(state.store.clone(), LOUPIST).unwrap();
        let world = store
            .create_record(CreateRecord {
                loupist_id: LOUPIST.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        let mut publication = SealWorld {
            loupist_id: LOUPIST.into(),
            record_id: world.record_id,
            expected_revision_id: None,
            at_ms: 2,
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            dependencies: Vec::new(),
        };
        let first = store.seal_world(publication.clone()).unwrap();
        publication.expected_revision_id = Some(first.revision_id);
        publication.at_ms = 3;
        publication.nodes = oracle::fixed_nodes();
        let original = store.seal_world(publication).unwrap();
        let _memo = test_memo();
        let cutoff = Cutoff(chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap());
        let warm = |state: &AppState, revision: &str| {
            with_loupist_knowledge(state, LOUPIST, |tx, blobs| {
                world_claims_as_of(&KnowledgeWrite::bind(tx, blobs), LOUPIST, revision, cutoff)
            })
            .unwrap();
            assert_eq!(memo_entry_count(), 1);
        };
        warm(&state, &original.revision_id);
        apply(&state, &request(1, &original.revision_id, true)).unwrap();
        assert_eq!(memo_entry_count(), 1);
        let restored = apply(&state, &request(1, &original.revision_id, false))
            .unwrap()
            .revision_id
            .unwrap();
        assert_eq!(memo_entry_count(), 0);
        drop(store);
        state.close_for_restart_test();

        let state = AppState::for_folder_test(app);
        let list = with_loupist_knowledge(&state, LOUPIST, |tx, _| {
            world_restore::checkpoints(tx, LOUPIST)
        })
        .unwrap();
        assert_eq!(list.checkpoints[0].reason, "before_restore");
        assert_eq!(
            list.checkpoints[0].counts.nodes,
            oracle::fixed_nodes().len()
        );
        assert_eq!(list.checkpoints[1].seq, 1);
        warm(&state, &restored);
        let undo = apply(&state, &request(list.checkpoints[0].seq, &restored, false)).unwrap();
        assert_eq!(undo.nodes_returned, oracle::fixed_nodes().len());
        assert_eq!(memo_entry_count(), 0);
    }

    #[test]
    fn world_restore_rolls_back_a_failed_mirror_publication() {
        let spec = Spec::manual(
            vec![
                oracle::source(
                    "first",
                    Authorship::Publisher,
                    Some("2026-03-02"),
                    "2026-03-02",
                ),
                oracle::source(
                    "later",
                    Authorship::Publisher,
                    Some("2026-03-05"),
                    "2026-03-05",
                ),
            ],
            vec![
                oracle::claim("claim-first", [0, 1], &[0]),
                oracle::claim("claim-later", [0, 2], &[1]),
            ],
        );
        let built = oracle::build(&spec, &spec.plan());
        let (target, _) = first_read(&built);
        let before = head(&built);
        let checkpoints = || {
            with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
                Ok(serde_json::to_value(world_restore::checkpoints(
                    tx, LOUPIST,
                )?)?)
            })
            .unwrap()
        };
        let before_checkpoints = checkpoints();
        built.state.store.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER refuse_restore_stamp BEFORE INSERT ON main.knowledge_world_revisions
             WHEN NEW.origin = 'restore'
             BEGIN SELECT RAISE(ABORT, 'restore mirror failure'); END;",
        ).unwrap();

        let error = apply(&built.state, &request(target, &before.0, false)).unwrap_err();
        assert_eq!(error.code.as_str(), "world_restore_unavailable");
        assert_eq!(head(&built), before);
        assert_eq!(checkpoints(), before_checkpoints);
        let events: i64 = built
            .state
            .store
            .lock()
            .unwrap()
            .query_row(
                "SELECT count(*) FROM knowledge_growth_events WHERE kind = 'world_restored'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(events, 0);

        built
            .state
            .store
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER refuse_restore_stamp")
            .unwrap();
        assert!(apply(&built.state, &request(target, &before.0, false)).is_ok());
    }

    #[test]
    fn world_export_tags_the_current_json_outside_private_storage() {
        use sha2::{Digest, Sha256};

        let spec = Spec::manual(
            vec![oracle::source(
                "published",
                Authorship::Publisher,
                Some("2026-03-02"),
                "2026-03-02",
            )],
            vec![oracle::claim("claim-one", [0, 1], &[0])],
        );
        let built = oracle::build(&spec, &spec.plan());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("world.json");
        let (_, body) = head(&built);
        save_export(&built.state, &path, &body).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes, body.as_bytes());
        let digest = hex::encode(Sha256::digest(&bytes));
        assert!(crate::commands::export_trust::contains(&built.state, &digest).unwrap());
        assert!(crate::commands::export_trust::tagged_files(
            &built.state,
            &[path],
            &crate::web::SearchCancel::never(),
        )
        .unwrap());
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["claims"][0]["id"], "claim-one");
        let private = dir.path().join(".loupist");
        std::fs::create_dir(&private).unwrap();
        assert!(save_export(&built.state, &private.join("world.json"), &body).is_err());
    }

    #[test]
    fn world_export_refuses_instruction_files_and_keeps_the_destination_on_tag_failure() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::for_test(dir.path().join("app"));
        let instructions = dir.path().join("AGENTS.md");
        std::fs::write(&instructions, "Keep these instructions.").unwrap();
        let error = save_export(&state, &instructions, "{}").unwrap_err();
        assert!(error.message.contains(".json"));
        assert_eq!(
            std::fs::read_to_string(instructions).unwrap(),
            "Keep these instructions."
        );

        let existing = dir.path().join("world.json");
        std::fs::write(&existing, "existing document").unwrap();
        std::fs::write(
            state.artifacts.app_data_dir.join("export-trust"),
            "unavailable",
        )
        .unwrap();
        assert!(save_export(&state, &existing, "{}").is_err());
        assert_eq!(
            std::fs::read_to_string(existing).unwrap(),
            "existing document"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn world_export_waiting_for_sqlite_leaves_the_runtime_responsive() {
        let spec = Spec::manual(
            vec![oracle::source(
                "published",
                Authorship::Publisher,
                Some("2026-03-02"),
                "2026-03-02",
            )],
            vec![oracle::claim("claim-one", [0, 1], &[0])],
        );
        let built = oracle::build(&spec, &spec.plan());
        let (_, expected) = head(&built);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("world.json");

        let store = built.state.store.clone();
        let (locked, waiting) = tokio::sync::oneshot::channel();
        let (release, held) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _connection = store.lock().unwrap();
            locked.send(()).unwrap();
            held.recv_timeout(std::time::Duration::from_secs(5)).is_ok()
        });
        waiting.await.unwrap();
        // Poll export first. If it blocks the runtime thread on SQLite, the
        // second branch cannot release the lock until the holder times out.
        let (saved, released) = tokio::join!(
            biased;
            export_selected(built.state.clone(), LOUPIST.into(), path.clone()),
            async move { release.send(()) },
        );
        assert!(holder.join().unwrap(), "export blocked the async runtime");
        released.unwrap();
        assert_eq!(saved.unwrap(), path.display().to_string());
        assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
    }
}

#[cfg(test)]
mod reset_oracle {
    use std::collections::BTreeSet;

    use super::tests::{head, request};
    use super::*;
    use crate::{
        commands::knowledge::as_of_oracle::{self as oracle, Spec, LOUPIST},
        knowledge::{
            memory_reset, shared_pack,
            world_store::{self, Tier},
            Authorship, SealWorld, TopicAnnotation,
        },
    };
    use rusqlite::{params, Transaction};

    #[derive(Debug, PartialEq, Eq)]
    enum Removal {
        Reset,
        Pack,
        ResetAfterRestore,
    }

    const CANARY_CHECKS: &[(&str, &str)] = &[
        ("checkpoint", "SELECT count(*) FROM knowledge_world_checkpoints
          WHERE world_record_id = ?1 AND (instr(snapshot_json, ?2)>0 OR instr(dependency_json, ?2)>0)"),
        ("row log", "SELECT count(*) FROM knowledge_world_row_log
          WHERE world_record_id = ?1 AND (instr(before_json, ?2)>0 OR instr(after_json, ?2)>0)"),
        ("identity log", "SELECT count(*) FROM knowledge_world_identity_log
          WHERE world_record_id = ?1 AND (instr(absorbed_json, ?2)>0 OR instr(survivor_before_json, ?2)>0 OR instr(added_aliases_json, ?2)>0)"),
        ("identity claims", "SELECT count(*) FROM knowledge_world_identity_claims
          WHERE world_record_id = ?1 AND instr(dropped_json, ?2)>0"),
        ("World search", "SELECT count(*) FROM knowledge_search_documents
          WHERE record_id = ?1 AND (instr(search_text, ?2)>0 OR instr(body, ?2)>0 OR
              instr(title, ?2)>0 OR instr(aliases, ?2)>0 OR instr(object_id, ?2)>0)"),
    ];

    #[test]
    fn memory_reset_and_pack_removal_purge_world_history() {
        oracle::for_each_seed("world_reset_x2", |seed| {
            let mode = match seed % 3 {
                0 => Removal::Reset,
                1 => Removal::Pack,
                _ => Removal::ResetAfterRestore,
            };
            let mut spec = Spec::generate(seed);
            spec.reset = None;
            spec.recaptures.clear();
            let plan = spec.plan();
            let kept = plan.ingest[0].0;
            let (removed, at_ms) = *plan.ingest.last().unwrap();
            // Corrections can take a checkpoint and protect a claim's sole
            // Source. Read the removable Source a checkpoint interval after
            // the seeded actions, while keeping their original order.
            let last_action = spec
                .corrections
                .iter()
                .map(|c| c.at_ms)
                .chain(plan.lens_at)
                .fold(at_ms, i64::max);
            let final_read = last_action + 31 * 86_400_000;
            let removed_source = &mut spec.sources[removed];
            removed_source.ingest_at_ms = final_read;
            removed_source.authorship = Authorship::Publisher;
            let canary = removed_source.canary.clone();
            spec.claims
                .push(oracle::claim("kept-for-x2", [0, 1], &[kept]));
            spec.claims.push(oracle::claim(&canary, [0, 2], &[removed]));
            let claims: BTreeSet<_> = spec
                .claims
                .iter_mut()
                .filter(|claim| claim.asserted_by == [removed])
                .map(|claim| {
                    claim.proposition.push(' ');
                    claim.proposition.push_str(&canary);
                    claim.id.clone()
                })
                .collect();

            let built = oracle::build(&spec, &spec.plan());
            let world = &built.world;
            let source = &built.sources[&removed];
            let span = source.span_id.as_ref().unwrap();
            if mode == Removal::ResetAfterRestore {
                let (older, annotated) = with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
                    let older = world_restore::checkpoints(tx, LOUPIST)?.checkpoints[1].seq;
                    let (head, mut body) = world_store::load_body(tx, world, Tier::All)?;
                    body.annotations.push(TopicAnnotation {
                        topic_id: "canary-note".into(),
                        markdown: canary.clone(),
                        source_span_ids: vec![span.clone()],
                    });
                    Ok((
                        older,
                        SealWorld {
                            loupist_id: LOUPIST.into(),
                            record_id: world.clone(),
                            expected_revision_id: Some(head.revision_id),
                            at_ms: final_read + 1,
                            nodes: body.nodes,
                            claims: body.claims,
                            annotations: body.annotations,
                            dependencies: world_store::dependencies(tx, world)?,
                        },
                    ))
                })
                .unwrap();
                let annotated = oracle::knowledge(&built.state)
                    .seal_world(annotated)
                    .unwrap();
                apply(&built.state, &request(older, &annotated.revision_id, false)).unwrap();
                assert!(!head(&built).1.contains(&canary));
            }
            with_loupist_knowledge(&built.state, LOUPIST, |tx, blobs| {
                let count = |sql| tx.query_row(sql, params![world, canary], |r| r.get::<_, i64>(0));
                let checkpoint_dependencies = || tx.query_row(
                    "SELECT count(*) FROM knowledge_world_checkpoints
                     WHERE world_record_id = ?1 AND instr(dependency_json, ?2)>0",
                    params![world, source.record_id], |r| r.get::<_, i64>(0),
                );
                tx.execute(
                    "INSERT INTO knowledge_world_identity_log (world_record_id, decision_id, seq, at_ms, origin, kind, survivor_node_id, absorbed_json, survivor_before_json, added_aliases_json)
                     VALUES (?1, 'idd_canary', 1, 1, 'repair', 'merged', 'node_survivor', json_quote(?2), json_quote(?2), json_quote(?2))",
                    params![world, canary],
                )?;
                tx.execute(
                    "INSERT INTO knowledge_world_identity_claims VALUES (?1, 'idd_canary', 'claim-history', 'subject', json_quote(?2))",
                    params![world, canary],
                )?;
                for &(surface, sql) in CANARY_CHECKS {
                    let present = count(sql)? > 0;
                    assert_eq!(
                        present,
                        surface != "World search" || mode != Removal::ResetAfterRestore,
                        "{mode:?} setup for {surface}",
                    );
                }
                assert!(checkpoint_dependencies()? > 0);

                let at_ms = (final_read + 2).max(crate::commands::now_ms());
                if mode == Removal::Pack {
                    let refs = shared_pack::ImportRefs {
                        claims,
                        spans: [span.clone()].into(),
                        sources: [source.record_id.clone()].into(),
                        ..Default::default()
                    };
                    shared_pack::remove_world(tx, blobs, LOUPIST, "pack", "Pack", &refs, at_ms)?;
                } else {
                    mark_reset_owned(tx, world, &source.record_id, &claims)?;
                    let counts = memory_reset::preview(tx, LOUPIST)?;
                    assert_eq!(counts.sources, 1, "{mode:?}");
                    memory_reset::reset(tx, blobs, LOUPIST, &counts, at_ms)?;
                }

                for &(surface, sql) in CANARY_CHECKS {
                    assert_eq!(count(sql)?, 0, "{mode:?} leaked into {surface}");
                }
                assert_eq!(checkpoint_dependencies()?, 0, "{mode:?} retained the removed Source");
                let checkpoints = world_restore::checkpoints(tx, LOUPIST)?.checkpoints;
                assert_eq!(checkpoints.len(), 1, "{mode:?}");
                assert_eq!(checkpoints[0].reason, "after_reset");
                let saved = world_restore::export(tx, LOUPIST)?;
                assert!(saved.contains("kept-for-x2"), "{mode:?}");
                assert!(!saved.contains(&canary), "{mode:?}");
                Ok(())
            }).unwrap();
            Ok(())
        });
    }

    fn mark_reset_owned(
        tx: &Transaction<'_>,
        world: &str,
        source: &str,
        claims: &BTreeSet<String>,
    ) -> crate::knowledge::KnowledgeResult<()> {
        // The cutoff fixture retains Sources on the user's behalf. Give the
        // removed Source and its own claims the Loupist authorship Reset checks.
        tx.execute("UPDATE knowledge_erasure SET armed=1 WHERE id=1", [])?;
        tx.execute(
            "DELETE FROM knowledge_growth_events WHERE record_id = ?1 AND kind = 'source_retained'",
            [source],
        )?;
        tx.execute("UPDATE knowledge_erasure SET armed=0 WHERE id=1", [])?;
        tx.execute(
            "INSERT INTO knowledge_growth_events (event_id, loupist_id, record_id, kind, actor, at_ms, summary)
             VALUES ('fixture_source', ?1, ?2, 'source_retained', 'loupist', 1, '')",
            params![LOUPIST, source],
        )?;
        for claim in claims {
            tx.execute(
                "INSERT INTO knowledge_growth_events (event_id, loupist_id, record_id, kind, actor, subject_id, at_ms, summary)
                 VALUES (?1, ?2, ?3, 'claim_added', 'loupist', ?4, 1, '')",
                params![format!("fixture_x2_{claim}"), LOUPIST, world, claim],
            )?;
        }
        Ok(())
    }
}
