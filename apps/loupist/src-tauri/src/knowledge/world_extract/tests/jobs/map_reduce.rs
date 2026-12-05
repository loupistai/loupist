//! The actual phase claim, provider callback and publication paths, including
//! recovery from a killed process with three durable Maps and no publication.

use super::*;
use futures_util::{stream::FuturesUnordered, StreamExt};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

fn head(store: &KnowledgeStore, settings: &GraphProcessingSettings, id: &str) -> GraphJobView {
    match graph_jobs::claim_lane_head(store, settings, id, AT + 30, &[]).unwrap() {
        graph_jobs::GraphJobClaim::Acquired(job) => job,
        graph_jobs::GraphJobClaim::Existing(job) => panic!("head not claimed: {job:?}"),
    }
}

fn long_source(f: &Fixture) -> GraphJobView {
    f.queue(
        "Three passages",
        &"A".repeat(graph_jobs::EPISODE_CHUNK_CHARS * 3),
    )
}

fn claim_maps(f: &Fixture, head: &GraphJobView) -> Vec<GraphJobView> {
    graph_jobs::claim_speculative_maps(&f.store, &f.settings, head, AT + 31).unwrap()
}

async fn drive_empty_maps(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    jobs: Vec<GraphJobView>,
) {
    let permits = Arc::new(tokio::sync::Semaphore::new(4));
    let barrier = tokio::sync::Barrier::new(jobs.len());
    let entered = AtomicUsize::new(0);
    let mut runs = FuturesUnordered::new();
    let total = jobs.len();
    for job in jobs {
        let id = job.job_id.clone();
        let permits = permits.clone();
        let barrier = &barrier;
        let entered = &entered;
        let mut settings = settings.clone();
        runs.push(async move {
            world_extract::drive_preclaimed(
                store,
                &mut settings,
                &id,
                "fixture",
                AT + 32,
                &[],
                &assets(),
                Some(job),
                Some(permits),
                None,
                |_, _| Ok(()),
                |request, _| async move {
                    assert_eq!(request["stage"], "extract_nodes");
                    entered.fetch_add(1, Ordering::SeqCst);
                    tokio::time::timeout(Duration::from_secs(20), barrier.wait())
                        .await
                        .expect("concurrent Maps");
                    InferenceReply {
                        disposition: InferenceDisposition::Completed,
                        body: json!({"status":"ok","json_object":{"extracted_entities":[]}}),
                    }
                },
            )
            .await
            .unwrap()
        });
    }
    while let Some(job) = runs.next().await {
        assert_eq!(job.status, graph_jobs::JOB_QUEUED);
        let cache = job.document.map_cache.as_ref().unwrap();
        assert!(cache.mapped.is_empty());
        assert_eq!(cache.calls_spent, 1);
        assert!(cache.stage_ms.contains_key("extract_nodes"));
        assert_eq!(
            cache.previous_episode_key,
            job.document.previous_episode_key
        );
        assert!(!job.document.inference_attempted);
    }
    assert_eq!(entered.load(Ordering::SeqCst), total);
}

#[test]
fn three_maps_are_simultaneous_and_killed_process_does_not_replay_them() {
    const ROOT: &str = "LOUPIST_TEST_WORLD_MAP_CRASH_FOLDER";
    if let Ok(dir) = std::env::var(ROOT) {
        let dir = PathBuf::from(dir);
        let store = KnowledgeStore::open(dir.join("knowledge.sqlite")).unwrap();
        let settings = store
            .read(|r| graph_jobs::load_settings(r.tx, LOUPIST))
            .unwrap();
        let first = store
            .graph_jobs(LOUPIST)
            .unwrap()
            .into_iter()
            .find(|j| j.document.previous_episode_key.is_none())
            .unwrap();
        let primary = head(&store, &settings, &first.job_id);
        let mut jobs =
            graph_jobs::claim_speculative_maps(&store, &settings, &primary, AT + 31).unwrap();
        assert_eq!(jobs.len(), 2);
        jobs.push(primary);
        runtime().block_on(drive_empty_maps(&store, &settings, jobs));
        std::fs::write(dir.join("mapped"), b"committed").unwrap();
        loop {
            std::thread::park();
        }
    }
    let mut fixture = Fixture::new();
    fixture
        .store
        .transact(|w| graph_jobs::store_settings(w.tx, LOUPIST, &fixture.settings))
        .unwrap();
    let queued = long_source(&fixture);
    let dir = fixture._directory.path();
    let name = std::thread::current().name().unwrap().to_owned();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &name, "--nocapture"])
        .env(ROOT, dir)
        .spawn()
        .unwrap();
    let start = std::time::Instant::now();
    while !dir.join("mapped").exists() {
        assert!(
            child.try_wait().unwrap().is_none(),
            "Map child exited before commit"
        );
        if start.elapsed() > Duration::from_secs(60) {
            let _ = child.kill();
            let _ = child.wait();
            panic!("Map child timed out");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child.kill().unwrap();
    child.wait().unwrap();
    let recovered = KnowledgeStore::open(dir.join("knowledge.sqlite")).unwrap();
    recovered
        .transact(|w| {
            assert_eq!(graph_jobs::recover_interrupted(w.tx)?, 0);
            graph_jobs::pause_processing(w.tx, &mut fixture.settings, LOUPIST)?;
            graph_jobs::resume_processing(w.tx, &mut fixture.settings, LOUPIST)?;
            Ok(())
        })
        .unwrap();
    let primary = head(&recovered, &fixture.settings, &queued.job_id);
    assert_eq!(
        primary.document.phase,
        Some(graph_jobs::AttemptPhase::Reduce)
    );
    let sealed = runtime()
        .block_on(world_extract::drive_preclaimed(
            &recovered,
            &mut fixture.settings,
            &queued.job_id,
            "fixture",
            AT + 40,
            &[],
            &assets(),
            Some(primary),
            None,
            None,
            |_, _| Ok(()),
            |_, _| async { panic!("empty Reduce dispatched a call") },
        ))
        .unwrap();
    assert_eq!(sealed.status, graph_jobs::JOB_COMPLETED);
    let jobs = recovered.graph_jobs(LOUPIST).unwrap();
    assert!(jobs
        .iter()
        .all(|j| j.status == graph_jobs::JOB_COMPLETED && j.document.map_cache.is_none()));
    assert_eq!(
        jobs.iter()
            .map(|j| j.document.extraction.max_llm_calls)
            .sum::<u32>(),
        fixture.settings.max_llm_calls - 3
    );
    let chain = recovered
        .read(|read| {
            let mut statement = read.tx.prepare(
            "SELECT e.previous_revision_id, e.sealed_revision_id FROM knowledge_world_episodes e
             JOIN knowledge_world_revisions r ON e.sealed_revision_id = r.revision_id
             WHERE e.world_record_id = ?1 ORDER BY r.seq",
        )?;
            let rows = statement.query_map([&fixture.world], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .unwrap();
    assert_eq!(chain.len(), 3);
    assert!(chain.windows(2).all(|pair| pair[0].1 == pair[1].0));
    assert_eq!(
        Some(chain.last().unwrap().1.as_str()),
        fixture.stamp().as_deref()
    );
}

#[test]
fn speculative_grants_keep_head_floor_and_fence_failed_or_recut_predecessors() {
    for (limit, expected) in [(6, 0), (8, 1), (10, 2)] {
        let mut f = Fixture::new();
        f.settings.max_llm_calls = limit;
        let first = long_source(&f);
        let primary = head(&f.store, &f.settings, &first.job_id);
        let maps = claim_maps(&f, &primary);
        assert_eq!(maps.len(), expected, "limit {limit}");
        let jobs = f.store.graph_jobs(LOUPIST).unwrap();
        assert_eq!(
            jobs.iter()
                .map(|j| j.document.extraction.max_llm_calls)
                .sum::<u32>(),
            limit
        );
        assert!(
            jobs.iter()
                .find(|j| j.job_id == primary.job_id)
                .unwrap()
                .document
                .extraction
                .max_llm_calls
                >= 6
        );
        if let Some(map) = maps.first() {
            let inputs = f
                .store
                .read(|r| world_extract::map_inputs(r, &f.settings, map, &[]))
                .unwrap();
            f.store
                .transact(|w| {
                    graph_jobs::fail_model_output(
                        w.tx,
                        &first.job_id,
                        primary.document.attempt_id.as_deref().unwrap(),
                        "invalid_json",
                        AT + 33,
                    )
                })
                .unwrap();
            assert!(!f
                .store
                .read(|r| graph_jobs::active_phase_inputs(
                    r,
                    map,
                    &f.settings,
                    &[],
                    &inputs.digest,
                    None
                ))
                .unwrap());
            let parked = f
                .store
                .transact(|w| graph_jobs::settle_superseded_map(w.tx, map, &f.settings))
                .unwrap()
                .unwrap();
            assert_eq!(parked.status, graph_jobs::JOB_PAUSED);
            assert!(parked.document.map_cache.is_none());
        }
    }
}

#[test]
fn speculative_claims_resolve_duplicate_keys_in_order_and_validate_only_matching_rows() {
    let mut f = Fixture::new();
    f.settings.max_llm_calls = 10;
    let first = long_source(&f);
    let primary = head(&f.store, &f.settings, &first.job_id);
    f.store
        .transact(|w| {
            w.tx.execute(
                "UPDATE knowledge_graph_outbox SET created_at_ms=created_at_ms+json_extract(payload_json,'$.chunkIndex')
                 WHERE status='queued'",
                [],
            )?;
            let copy = |id: &str, status: &str, order: i64, edit: &str| {
                w.tx.execute(
                    &format!(
                        "INSERT INTO knowledge_graph_outbox
                         SELECT ?2,loupist_id,world_record_id,world_revision_id,?3,
                         {edit},payload_digest,created_at_ms+?4
                         FROM knowledge_graph_outbox WHERE job_id=?1"
                    ),
                    rusqlite::params![primary.job_id, id, status, order],
                )
            };
            copy("zz-equal-time", graph_jobs::JOB_PAUSED, 0, "payload_json")?;
            copy(
                "wrong-binding",
                graph_jobs::JOB_PAUSED,
                1,
                "json_set(payload_json,'$.sourceBinding.sourceRevisionId','other-revision')",
            )?;
            copy(
                "wrong-generation",
                graph_jobs::JOB_PAUSED,
                2,
                "json_set(payload_json,'$.chainGenerationId','other-generation')",
            )?;
            copy(
                "unrelated-damaged-row",
                graph_jobs::JOB_COMPLETED,
                3,
                "json_object('episodeKey','unrelated')",
            )?;
            copy("newest", graph_jobs::JOB_PAUSED, 4, "payload_json")?;
            Ok(())
        })
        .unwrap();
    assert!(claim_maps(&f, &primary).is_empty());

    f.store
        .transact(|w| {
            w.tx.execute(
                "UPDATE knowledge_graph_outbox SET payload_json=json_remove(payload_json,'$.sourceLabel')
                 WHERE job_id='newest'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(graph_jobs::claim_speculative_maps(&f.store, &f.settings, &primary, AT + 31).is_err());

    f.store
        .transact(|w| {
            w.tx.execute(
                "DELETE FROM knowledge_graph_outbox WHERE job_id='newest'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let maps = claim_maps(&f, &primary);
    assert_eq!(maps.len(), 2);
    assert_eq!(maps[0].document.chunk_index, Some(1));
    assert_eq!(maps[1].document.chunk_index, Some(2));
    let remaining = f
        .store
        .read(|r| graph_jobs::get_job(r.tx, LOUPIST, &primary.job_id))
        .unwrap();
    assert_eq!(remaining.document.extraction.max_llm_calls, 6);
}

#[test]
fn speculative_claims_fence_a_cycle_even_with_independent_funding() {
    let mut f = Fixture::new();
    f.settings.max_llm_calls = 10;
    let first = long_source(&f);
    let primary = head(&f.store, &f.settings, &first.job_id);
    f.store
        .transact(|w| {
            w.tx.execute(
                "UPDATE knowledge_graph_outbox
                 SET payload_json=json_set(payload_json,
                     '$.previousEpisodeKey',json_extract(payload_json,'$.episodeKey'),
                     '$.extraction.maxLlmCalls',2)
                 WHERE status='queued' AND json_extract(payload_json,'$.chunkIndex')=1",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(claim_maps(&f, &primary).is_empty());
    f.store
        .transact(|w| {
            w.tx.execute(
                "UPDATE knowledge_graph_outbox
                 SET payload_json=json_set(payload_json,'$.previousEpisodeKey',?1)
                 WHERE status='queued' AND json_extract(payload_json,'$.chunkIndex')=1",
                [&primary.document.episode_key],
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(claim_maps(&f, &primary).len(), 2);
}

#[test]
fn timeout_split_invalidates_both_halves_and_fences_the_running_follower() {
    let f = Fixture::new();
    // Multiple short blocks in the first chunk leave a legal midpoint for the splitter.
    let queued = f.queue(
        "Many blocks",
        &format!("{}\n\n", "Acme delivers parts. ".repeat(12)).repeat(100),
    );
    let primary = head(&f.store, &f.settings, &queued.job_id);
    let maps = claim_maps(&f, &primary);
    let next = maps
        .iter()
        .find(|j| j.document.previous_episode_key.as_deref() == Some(&primary.document.episode_key))
        .unwrap();
    let before = f
        .store
        .read(|w| world_extract::map_inputs(w, &f.settings, next, &[]))
        .unwrap()
        .digest;
    f.store
        .transact(|w| {
            graph_jobs::reserve_model_call(
                w.tx,
                &primary.job_id,
                primary.document.attempt_id.as_deref().unwrap(),
            )?;
            let split = graph_jobs::settle_timed_out_chunk(
                w,
                &f.settings,
                &primary.job_id,
                primary.document.attempt_id.as_deref().unwrap(),
                AT + 100,
            )?
            .unwrap();
            assert!(split.split.halves.is_some());
            assert!(split.job.document.map_cache.is_none());
            assert_ne!(split.job.document.body, primary.document.body);
            assert!(!graph_jobs::active_phase_inputs(
                w,
                next,
                &f.settings,
                &[],
                &before,
                None
            )?);
            let fenced = graph_jobs::settle_superseded_map(w.tx, next, &f.settings)?.unwrap();
            assert_eq!(fenced.status, graph_jobs::JOB_QUEUED);
            assert_ne!(
                fenced.document.previous_episode_key,
                next.document.previous_episode_key
            );
            assert_ne!(
                world_extract::map_inputs(w, &f.settings, &fenced, &[])?.digest,
                before
            );
            assert!(fenced.document.map_cache.is_none());
            Ok(())
        })
        .unwrap();
    assert_eq!(
        f.store
            .graph_jobs(LOUPIST)
            .unwrap()
            .iter()
            .map(|j| j.document.extraction.max_llm_calls)
            .sum::<u32>(),
        f.settings.max_llm_calls - 1
    );
}

#[test]
fn expired_orphan_is_recovered_while_its_sibling_is_still_live() {
    let f = Fixture::new();
    let queued = long_source(&f);
    let primary = head(&f.store, &f.settings, &queued.job_id);
    let maps = claim_maps(&f, &primary);
    let orphan = &maps[0];
    let live = [&primary, &maps[1]]
        .into_iter()
        .map(|j| j.document.attempt_id.clone().unwrap())
        .collect();
    let orphan_attempt = orphan.document.attempt_id.as_deref().unwrap();
    f.store
        .transact(|w| {
            graph_jobs::reserve_model_call(w.tx, &orphan.job_id, orphan_attempt)?;
            let reclaimed = graph_jobs::recover_expired(
                None,
                w.tx,
                orphan.document.lease_expires_at_ms.unwrap() + 1,
                &live,
            )?;
            assert_eq!(reclaimed.as_slice(), std::slice::from_ref(&orphan.job_id));
            let recovered = graph_jobs::get_job(w.tx, LOUPIST, &orphan.job_id)?;
            assert_eq!(recovered.status, graph_jobs::JOB_QUEUED);
            assert_eq!(recovered.document.host_interruptions, 1);
            assert_eq!(recovered.document.extraction.max_llm_calls, 1);
            assert!(graph_jobs::reserve_model_call(w.tx, &orphan.job_id, orphan_attempt).is_err());
            for sibling in [&primary, &maps[1]] {
                assert_eq!(
                    graph_jobs::get_job(w.tx, LOUPIST, &sibling.job_id)?
                        .document
                        .attempt_id,
                    sibling.document.attempt_id
                );
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn six_daily_calls_fund_the_head_before_speculation_and_empty_reduce_needs_zero() {
    use crate::scheduled_tasks::allowance::WorldOrigin;
    use crate::store::model_usage::{
        fixture_row, write_model_usage, ModelUsageKind, ModelUsageStatus,
    };
    for empty in [false, true] {
        let f = Fixture::new();
        let queued = long_source(&f);
        let available = if empty { 1 } else { 6 };
        let limit = graph_jobs::allowance_limits(&f.store.connection).background / 2;
        if empty {
            f.store
                .transact(|w| {
                    w.tx.execute(
                        "UPDATE knowledge_graph_outbox
                     SET payload_json = json_set(payload_json, '$.extraction.maxLlmCalls', 1)
                     WHERE job_id = ?1",
                        [&queued.job_id],
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        let used = |n: u32| {
            let mut usage = fixture_row(AT);
            usage.data.kind = ModelUsageKind::World;
            usage.data.status = ModelUsageStatus::Ok;
            usage.data.surface = crate::runs::log::UsageSurface::World;
            usage.data.world_origin = Some(WorldOrigin::Background);
            usage.data.measures.requests = Some(u64::from(n));
            // Seed the ledger as it stood at AT, before wall-clock retention.
            write_model_usage(
                &f.store.connection.lock().unwrap(),
                "existing-usage",
                &usage,
            )
            .unwrap();
        };
        used(limit - available);
        let first = head(&f.store, &f.settings, &queued.job_id);
        assert_eq!(first.document.daily_llm_calls, Some(available));
        assert!(claim_maps(&f, &first).is_empty());
        let mut settings = f.settings.clone();
        let mapped = runtime()
            .block_on(world_extract::drive_preclaimed(
                &f.store,
                &mut settings,
                &first.job_id,
                "fixture",
                AT + 33,
                &[],
                &assets(),
                Some(first.clone()),
                None,
                None,
                |_, _| Ok(()),
                |req, _| {
                    let data = match req["stage"].as_str().unwrap() {
                        "extract_nodes" if empty => entities(&[]),
                        "extract_nodes" => entities(&["Acme"]),
                        "extract_edges" => json!({"edges":[]}),
                        other => panic!("unexpected Map stage: {other}"),
                    };
                    std::future::ready(InferenceReply {
                        disposition: InferenceDisposition::Completed,
                        body: json!({"status":"ok","json_object":data}),
                    })
                },
            ))
            .unwrap();
        let spent = if empty { 1 } else { 2 };
        assert_eq!(mapped.document.map_cache.unwrap().calls_spent, spent);
        used(limit - available + spent);
        let reduce = head(&f.store, &settings, &queued.job_id);
        assert_eq!(reduce.document.daily_llm_calls, Some(available - spent));
        if empty {
            let published = runtime()
                .block_on(world_extract::drive_preclaimed(
                    &f.store,
                    &mut settings,
                    &queued.job_id,
                    "fixture",
                    AT + 35,
                    &[],
                    &assets(),
                    Some(reduce),
                    None,
                    None,
                    |_, _| Ok(()),
                    |_, _| async { panic!("empty Reduce charged inference") },
                ))
                .unwrap();
            assert_eq!(published.status, graph_jobs::JOB_COMPLETED);
        }
    }
}

#[test]
fn retained_span_survives_a_new_source_catalog_with_its_original_attribution() {
    let f = Fixture::new();
    let queued = long_source(&f);
    let bound = queued.document.source_binding.as_ref().unwrap();
    let inputs = |job: &GraphJobView| {
        f.store
            .read(|w| {
                world_extract::map_inputs(w, &f.settings, job, &[]).map(|inputs| inputs.digest)
            })
            .unwrap()
    };
    let original = inputs(&queued);
    let catalog = f
        .store
        .retain_source(RetainSource {
            origin: None,
            loupist_id: LOUPIST.into(),
            record_id: bound.source_record_id.clone(),
            expected_revision_id: Some(bound.source_revision_id.clone()),
            at_ms: AT + 9,
            source_id: Some(bound.source_id.clone()),
            title: "Updated catalog".into(),
            source_class: SourceClass::PublisherDocument,
            origin_locator: "https://example.test/note".into(),
            provider_identity: "example-publisher".into(),
            authorship: Authorship::Publisher,
            coverage: Coverage::MetadataOnly,
            origin_chat_id: None,
            request_ref: None,
            declared_digest: None,
            publication_time: None,
            material: None,
        })
        .unwrap();
    assert_ne!(catalog.revision_id, bound.source_revision_id);
    assert_eq!(inputs(&queued), original);
    f.store
        .read(|w| {
            let retained = crate::knowledge::source::load_job_span(w, LOUPIST, bound)?;
            assert_eq!(retained.span_id, bound.span_id);
            assert!(crate::knowledge::source::load_job_span(w, "loupist-another", bound).is_err());
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_nonworker_publication_during_a_paid_reduce_requires_reconciliation() {
    let mut f = Fixture::new();
    let queued = f.queue("Publication race", SUPPLY);
    let map = head(&f.store, &f.settings, &queued.job_id);
    let mut model = Script::default();
    model.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
    model.reply(
        "ExtractedEdges",
        json!({"edges":[relation("Acme Corp","Beta Motors","SUPPLIES",SUPPLY)]}),
    );
    runtime()
        .block_on(world_extract::drive_preclaimed(
            &f.store,
            &mut f.settings,
            &queued.job_id,
            "fixture",
            AT + 32,
            &[],
            &assets(),
            Some(map),
            None,
            None,
            |_, _| Ok(()),
            |request, _| std::future::ready(model.answer(&request)),
        ))
        .unwrap();
    let reduce = head(&f.store, &f.settings, &queued.job_id);
    let attempt = reduce.document.attempt_id.as_deref().unwrap();
    f.store
        .transact(|w| graph_jobs::reserve_model_call(w.tx, &queued.job_id, attempt))
        .unwrap();
    let other = f
        .store
        .seal_world(SealWorld {
            loupist_id: LOUPIST.into(),
            record_id: f.world.clone(),
            expected_revision_id: Some(reduce.world_revision_id.clone()),
            at_ms: AT + 33,
            nodes: vec![],
            claims: vec![],
            annotations: vec![],
            dependencies: vec![],
        })
        .unwrap();
    let result = f
        .store
        .graph_finish_unpublished(
            &mut f.settings,
            &queued.job_id,
            attempt,
            graph_jobs::Unpublished {
                paid: true,
                settings_changed: true,
                ..Default::default()
            },
            AT + 34,
        )
        .unwrap();
    assert_eq!(result.status, graph_jobs::JOB_RECONCILE);
    assert!(f
        .settings
        .quarantined_generations
        .contains(&reduce.document.generation_id));
    assert_eq!(f.head(), other.revision_id);
    assert!(result.document.artifact_utf8.is_none());
}
