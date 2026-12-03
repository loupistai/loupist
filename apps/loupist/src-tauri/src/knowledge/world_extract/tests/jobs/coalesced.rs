//! Production phase claims, input validation and per-chunk publication receipts.

use super::*;
use crate::knowledge::graph_jobs::{AttemptPhase, GraphJobClaim};
use crate::knowledge::{world_episodes, world_store};

fn claim(fixture: &Fixture, job: &str) -> GraphJobView {
    match graph_jobs::claim_lane_head(&fixture.store, &fixture.settings, job, AT + 10, &[]).unwrap()
    {
        GraphJobClaim::Acquired(running) => running,
        GraphJobClaim::Existing(view) => panic!(
            "expected phase claim: {} {:?}",
            view.status, view.document.phase
        ),
    }
}

fn run_claim(fixture: &mut Fixture, job: GraphJobView, script: &mut Script) -> GraphJobView {
    let id = job.job_id.clone();
    runtime()
        .block_on(world_extract::drive_preclaimed(
            &fixture.store,
            &mut fixture.settings,
            &id,
            "fixture",
            AT + 11,
            &[],
            &assets(),
            Some(job),
            None,
            None,
            |_, _| Ok(()),
            |request, _| std::future::ready(script.answer(&request)),
        ))
        .unwrap()
}

fn mapped_source(stable_hints: bool) -> (Fixture, Vec<GraphJobView>) {
    let mut fixture = Fixture::new();
    if stable_hints {
        // Introducing SUPPLIES leaves the followers' actual prompts unchanged.
        fixture.settings.relation_hints = vec!["SUPPLIES".into()];
    }
    fixture
        .store
        .transact(|w| graph_jobs::store_settings(w.tx, LOUPIST, &fixture.settings))
        .unwrap();
    let text = format!(
        "{SUPPLY}{}\n\n{}\n\n{}",
        " filler".repeat(780),
        "beta ".repeat(900),
        "gamma ".repeat(800)
    );
    let first = fixture.queue("Three passages", &text);
    let head = claim(&fixture, &first.job_id);
    assert_eq!(head.document.phase, Some(AttemptPhase::Map));
    let mut tails =
        graph_jobs::claim_speculative_maps(&fixture.store, &fixture.settings, &head, AT + 10)
            .unwrap();
    assert_eq!(tails.len(), 2);
    tails.sort_by_key(|job| std::cmp::Reverse(job.document.char_start));
    // Deliberately finish the third Map first.
    let mut maps = Vec::new();
    for child in tails {
        let mut model = Script::default();
        model.reply("ExtractedEntities", entities(&[]));
        maps.push(run_claim(&mut fixture, child, &mut model));
        assert_eq!(model.calls, ["ExtractedEntities"]);
    }
    let mut model = Script::default();
    model.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
    model.reply(
        "ExtractedEdges",
        json!({"edges":[relation("Acme Corp","Beta Motors","SUPPLIES",SUPPLY)]}),
    );
    maps.push(run_claim(&mut fixture, head, &mut model));
    assert_eq!(model.calls, ["ExtractedEntities", "ExtractedEdges"]);
    assert!(maps
        .iter()
        .all(|job| job.status == graph_jobs::JOB_QUEUED && job.document.map_cache.is_some()));
    maps.sort_by_key(|job| job.document.char_start);
    (fixture, maps)
}

#[test]
fn a_reopened_mapped_prefix_keeps_three_real_publications_and_one_final_index_sync() {
    let (mut fixture, jobs) = mapped_source(true);
    let database = fixture._directory.path().join("knowledge.sqlite");
    drop(fixture.store);
    fixture.store = KnowledgeStore::open(database).unwrap();
    let previous = fixture.head();
    fixture
        .store
        .transact(|write| {
            index::ensure(write.tx)?;
            write.tx.execute_batch(
                "CREATE TABLE published_index_stamps(revision TEXT);
                 CREATE TRIGGER observe_sync BEFORE INSERT ON world_index_state
                 BEGIN INSERT INTO published_index_stamps VALUES (new.revision_id); END;",
            )?;
            Ok(())
        })
        .unwrap();
    let reduce = claim(&fixture, &jobs[0].job_id);
    assert_eq!(reduce.document.phase, Some(AttemptPhase::Reduce));
    let mut model = Script::default();
    model.reply("CoreAttributeBatch", json!({"entities":[]}));
    let first = run_claim(&mut fixture, reduce, &mut model);
    assert_eq!(first.status, graph_jobs::JOB_COMPLETED);
    assert!(model
        .calls
        .iter()
        .all(|stage| !stage.starts_with("Extracted")));
    let final_head = fixture.head();
    let binding = jobs[0].document.source_binding.as_ref().unwrap();
    fixture
        .store
        .read(|read| {
            let tx = read.tx;
            let episodes = world_episodes::by_source(tx, LOUPIST, &binding.source_record_id)?;
            assert_eq!(episodes.len(), 3);
            let mut previous_revision = previous.clone();
            let mut seq: i64 = tx.query_row(
                "SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?1",
                [&previous],
                |row| row.get(0),
            )?;
            let (_, body) = world_store::load_body(tx, &fixture.world, world_store::Tier::All)?;
            assert_eq!(body.nodes.len(), 2);
            assert_eq!(body.claims.len(), 1);
            let claim = &body.claims[0];
            assert_eq!(claim.proposition, SUPPLY);
            assert_eq!(
                body.temporal.assertions[&claim.id].source_ids,
                [binding.source_record_id.clone()].into()
            );
            let accepted = world_episodes::claim_readings(tx, LOUPIST, &fixture.world, &body, &claim.id)?;
            assert_eq!(accepted.len(), 1);
            assert_eq!(accepted.get(&episodes[0].episode_id), Some(&true));
            for (i, (episode, job)) in episodes.iter().zip(&jobs).enumerate() {
                let settled = graph_jobs::get_job(tx, LOUPIST, &job.job_id)?;
                assert_eq!(settled.status, graph_jobs::JOB_COMPLETED);
                assert_eq!(
                    settled.document.sealed_revision_id.as_ref(),
                    Some(&episode.sealed_revision_id)
                );
                assert!(settled.document.map_cache.is_none());
                assert_eq!(episode.job_id, job.job_id);
                assert_eq!(episode.previous_revision_id.as_ref(), Some(&previous_revision));
                assert_eq!(episode.source_revision_id, binding.source_revision_id);
                assert_eq!(episode.span_id, binding.span_id);
                assert_eq!(episode.char_start, job.document.char_start);
                assert_eq!(episode.char_end, job.document.char_end);
                assert_eq!(episode.chunk_index, Some(i as u32));
                assert_eq!(episode.chunk_count, Some(3));
                assert_eq!(episode.changes.created.contains(&claim.id), i == 0);
                assert!(episode.changes.supported.is_empty());
                let actual: i64 = tx.query_row(
                    "SELECT seq FROM knowledge_world_revisions WHERE world_record_id = ?1 AND revision_id = ?2",
                    rusqlite::params![fixture.world, episode.sealed_revision_id],
                    |row| row.get(0),
                )?;
                assert_eq!(actual, seq + 1);
                seq = actual;
                previous_revision = episode.sealed_revision_id.clone();
            }
            assert_eq!(previous_revision, final_head);
            let mut stmt = tx.prepare(
                "SELECT revision FROM published_index_stamps WHERE revision <> ?1",
            )?;
            let synced = stmt
                .query_map([&previous], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(synced.as_slice(), std::slice::from_ref(&final_head));
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_new_observed_relation_stops_the_prefix_and_remaps_the_next_chunk() {
    let (mut fixture, jobs) = mapped_source(false);
    let reduce = claim(&fixture, &jobs[0].job_id);
    let mut model = Script::default();
    model.reply("CoreAttributeBatch", json!({"entities":[]}));
    assert_eq!(
        run_claim(&mut fixture, reduce, &mut model).status,
        graph_jobs::JOB_COMPLETED
    );
    for job in &jobs[1..] {
        let row = fixture.store.graph_job(LOUPIST, &job.job_id).unwrap();
        assert_eq!(row.status, graph_jobs::JOB_QUEUED);
        assert_eq!(
            row.document.sealed_revision_id,
            job.document.sealed_revision_id
        );
    }
    let next = claim(&fixture, &jobs[1].job_id);
    assert_eq!(next.document.phase, Some(AttemptPhase::Map));
    assert!(next.document.map_cache.is_none());
    model.reply("ExtractedEntities", entities(&[]));
    let next = run_claim(&mut fixture, next, &mut model);
    assert!(next.document.map_cache.unwrap().mapped.is_empty());
}

#[test]
fn restoring_after_the_first_reduce_retires_speculative_successors() {
    let (mut fixture, jobs) = mapped_source(false);
    let reduce = claim(&fixture, &jobs[0].job_id);
    let mut script = Script::default();
    script.reply("CoreAttributeBatch", json!({"entities":[]}));
    let first = run_claim(&mut fixture, reduce, &mut script);
    assert_eq!(first.status, graph_jobs::JOB_COMPLETED);
    let first_seal = first.document.sealed_revision_id.unwrap();
    assert!(fixture
        .store
        .graph_job(LOUPIST, &jobs[1].job_id)
        .unwrap()
        .document
        .map_cache
        .is_some());
    fixture
        .store
        .transact(|w| {
            let checkpoint = w.tx.query_row(
                "SELECT MIN(seq) FROM knowledge_world_checkpoints WHERE world_record_id=?1",
                [&fixture.world],
                |r| r.get(0),
            )?;
            crate::knowledge::world_restore::restore(
                w.tx,
                w.blobs,
                LOUPIST,
                checkpoint,
                &first_seal,
                AT + 1_000,
            )?;
            Ok(())
        })
        .unwrap();
    assert!(fixture.body().claims.is_empty());
    assert!(fixture.stamp().is_none());
    let source = &jobs[0]
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id;
    fixture
        .store
        .read(|r| {
            let episodes = world_episodes::by_source(r.tx, LOUPIST, source)?;
            assert_eq!(episodes.len(), 1);
            assert_eq!(episodes[0].sealed_revision_id, first_seal);
            for job in &jobs[1..] {
                let retired = graph_jobs::get_job(r.tx, LOUPIST, &job.job_id)?;
                assert!(retired.document.map_cache.is_none());
                assert_eq!(
                    retired.document.sealed_revision_id,
                    job.document.sealed_revision_id
                );
            }
            Ok(())
        })
        .unwrap();
}

const COMPANY: &str = "가람정밀";
const LEGAL_NAME: &str = "가람정밀 주식회사";
const REVENUE: &str = "가람정밀의 매출액은 1,234억 원이다.";

fn revenue_script(chunk: usize) -> Script {
    let mut script = Script::default();
    if chunk == 2 {
        script.reply("ExtractedEntities", entities(&[]));
        return script;
    }
    let company = if chunk == 0 { COMPANY } else { LEGAL_NAME };
    script.reply("ExtractedEntities", entities(&[company]));
    script.reply(
        "ExtractedEdges",
        json!({"edges": [relation(company, company, "REPORTS", REVENUE)]}),
    );
    script.same_as.insert(LEGAL_NAME.into(), COMPANY.into());
    script.reply("CoreAttributeBatch", json!({"entities":[]}));
    script.reply("SummarizedEntities", json!({"summaries":[]}));
    script.reply(
        "FigureBatch",
        json!({"figures":[super::structured_figures::structure(0, "매출액", 1234.0, 1e8)]}),
    );
    script
}

fn repeated_revenue_readings(speculative: bool) -> Value {
    let mut fixture = Fixture::new();
    fixture
        .store
        .transact(|w| graph_jobs::store_settings(w.tx, LOUPIST, &fixture.settings))
        .unwrap();
    let source = format!(
        "가람정밀 2026년 3분기 (2026-09-30 종료). {REVENUE} {}\n\n\
         가람정밀 주식회사 2026년 4분기 (2026-12-31 종료). {REVENUE} {}\n\n{}",
        "자료 ".repeat(1500),
        "공시 ".repeat(1500),
        "appendix ".repeat(500)
    );
    let first = fixture.queue("분기 실적", &source);
    let mut jobs = fixture.store.graph_jobs(LOUPIST).unwrap();
    jobs.sort_by_key(|job| job.document.char_start);
    assert_eq!(jobs.len(), 3);
    if speculative {
        let head = claim(&fixture, &first.job_id);
        let mut maps =
            graph_jobs::claim_speculative_maps(&fixture.store, &fixture.settings, &head, AT + 10)
                .unwrap();
        assert_eq!(maps.len(), 2);
        maps.push(head);
        maps.sort_by_key(|job| std::cmp::Reverse(job.document.char_start));
        for job in maps {
            let chunk = job.document.chunk_index.unwrap() as usize;
            let mapped = run_claim(&mut fixture, job, &mut revenue_script(chunk));
            assert!(mapped.document.map_cache.is_some(), "{mapped:?}");
        }
        for (chunk, job) in jobs[..2].iter().enumerate() {
            let reduce = claim(&fixture, &job.job_id);
            assert_eq!(reduce.document.phase, Some(AttemptPhase::Reduce));
            let published = run_claim(&mut fixture, reduce, &mut revenue_script(chunk));
            assert_eq!(published.status, graph_jobs::JOB_COMPLETED, "{published:?}");
        }
    } else {
        for (chunk, job) in jobs.iter().enumerate() {
            let script = Arc::new(Mutex::new(revenue_script(chunk)));
            let published = drive(&mut fixture, job, &script, "fixture");
            assert_eq!(published.status, graph_jobs::JOB_COMPLETED, "{published:?}");
        }
    }
    fixture
        .store
        .read(|read| {
            let binding = first.document.source_binding.as_ref().unwrap();
            let episodes = world_episodes::by_source(read.tx, LOUPIST, &binding.source_record_id)?;
            assert_eq!(episodes.len(), 3);
            let (_, body) = world_store::load_body(read.tx, &fixture.world, world_store::Tier::All)?;
            assert_eq!(body.nodes.len(), 1);
            assert_eq!(body.claims.len(), 1);
            let node = &body.nodes[0];
            let claim = &body.claims[0];
            assert!(claim.endpoints.iter().all(|e| e.node_id == node.id));
            assert_eq!(claim.proposition, REVENUE);
            let figure = crate::knowledge::world_figures::Figure::from_qualifier(
                claim.qualifier(crate::knowledge::world_figures::FIGURE).unwrap(),
            ).unwrap();
            assert_eq!(figure.period, "2026년 3분기");
            let key = world_episodes::fact_key(claim)?;
            let mut receipts = Vec::new();
            for (chunk, episode) in episodes.iter().enumerate() {
                let mut query = read.tx.prepare(
                    "SELECT fact FROM knowledge_world_reading_facts WHERE episode_id = ?1",
                )?;
                let exact: Vec<_> = query
                    .query_map([&episode.episode_id], |r| r.get::<_, Vec<u8>>(0))?
                    .map(|fact| fact.map(|fact| fact.as_slice() == key))
                    .collect::<rusqlite::Result<_>>()?;
                // The second chunk accepted the same proposition under a different quarter.
                // It did not supply the origin's structured figure.
                let expected = match chunk {
                    0 => vec![true],
                    1 => vec![false],
                    _ => vec![],
                };
                assert_eq!(exact, expected, "chunk {chunk}");
                receipts.push(json!({
                    "chunk": episode.chunk_index, "from": episode.char_start, "to": episode.char_end,
                    "exact": exact, "created": episode.changes.created.contains(&claim.id),
                    "supported": episode.changes.supported.contains(&claim.id),
                }));
            }
            Ok(json!({
                "name": node.name, "aliases": node.aliases, "period": figure.period,
                "metric": figure.metric, "value": figure.value, "receipts": receipts,
            }))
        })
        .unwrap()
}

#[test]
fn phased_revenue_readings_match_sequential_publications_after_resolving_a_new_spelling() {
    let sequential = repeated_revenue_readings(false);
    assert_eq!(repeated_revenue_readings(true), sequential);
}

/// Hold the actual publication at SQLite's commit hook. The parent kills the
/// process so the connection, statement and store destructors never run.
fn park_publication(path: &std::path::Path) -> ! {
    std::fs::write(path, b"publication").unwrap();
    loop {
        std::thread::park();
    }
}

#[test]
fn killing_the_coalesced_publication_settles_all_receipts_or_none() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    const FOLDER: &str = "LOUPIST_TEST_PUBLICATION_KILL_FOLDER";
    const BOUNDARY: &str = "LOUPIST_TEST_PUBLICATION_KILL_BOUNDARY";

    if let Some(dir) = std::env::var_os(FOLDER) {
        let dir = PathBuf::from(dir);
        let store = KnowledgeStore::open(dir.join("knowledge.sqlite")).unwrap();
        let settings = store
            .read(|r| graph_jobs::load_settings(r.tx, LOUPIST))
            .unwrap();
        let first = store
            .graph_jobs(LOUPIST)
            .unwrap()
            .into_iter()
            .find(|job| job.document.chunk_index == Some(0))
            .unwrap();
        let mut fixture = Fixture {
            settings,
            store,
            world: first.world_record_id.clone(),
            _directory: tempfile::tempdir_in(&dir).unwrap(),
        };
        let reduce = claim(&fixture, &first.job_id);
        let marker = dir.join("boundary");
        if std::env::var(BOUNDARY).unwrap() == "before" {
            let publishing = Arc::new(AtomicBool::new(false));
            let finishes = publishing.clone();
            let ready = marker.clone();
            let mut db = fixture.store.connection.lock().unwrap();
            db.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(
                    ctx.action,
                    AuthAction::Insert {
                        table_name: "knowledge_world_episodes"
                    }
                ) {
                    publishing.store(true, Ordering::Release);
                }
                Authorization::Allow
            }))
            .unwrap();
            db.commit_hook(Some(move || {
                if finishes.load(Ordering::Acquire) {
                    park_publication(&ready);
                }
                false
            }))
            .unwrap();
        }
        let mut script = Script::default();
        script.reply("CoreAttributeBatch", json!({"entities":[]}));
        let published = run_claim(&mut fixture, reduce, &mut script);
        assert_eq!(published.status, graph_jobs::JOB_COMPLETED);
        assert_eq!(std::env::var(BOUNDARY).unwrap(), "after");
        park_publication(&marker);
    }

    let name = std::thread::current().name().unwrap().to_owned();
    for (boundary, committed) in [("before", false), ("after", true)] {
        let (fixture, jobs) = mapped_source(true);
        let world = &fixture.world;
        let dir = fixture._directory.path();
        let old_head = fixture.head();
        let old_seq: i64 = fixture
            .store
            .read(|r| {
                Ok(r.tx.query_row(
                    "SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?1",
                    [&old_head],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        drop(fixture.store);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"])
            .env(FOLDER, dir)
            .env(BOUNDARY, boundary)
            .spawn()
            .unwrap();
        let start = Instant::now();
        while !dir.join("boundary").is_file() {
            assert!(
                child.try_wait().unwrap().is_none(),
                "{boundary} child exited before publication"
            );
            if start.elapsed() >= Duration::from_secs(60) {
                let _ = child.kill();
                let _ = child.wait();
                panic!("{boundary} publication timed out");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        child.kill().unwrap();
        assert!(!child.wait().unwrap().success());
        let reopened = KnowledgeStore::open(dir.join("knowledge.sqlite")).unwrap();
        reopened
            .read(|r| {
                let owner_jobs = graph_jobs::list_jobs(r.tx, LOUPIST)?;
                let episodes = world_episodes::by_source(
                    r.tx,
                    LOUPIST,
                    &jobs[0]
                        .document
                        .source_binding
                        .as_ref()
                        .unwrap()
                        .source_record_id,
                )?;
                let (head, body) = world_store::load_body(r.tx, world, world_store::Tier::All)?;
                let seq: i64 = r.tx.query_row(
                    "SELECT max(seq) FROM knowledge_world_revisions WHERE world_record_id=?1",
                    [world],
                    |row| row.get(0),
                )?;
                let facts: i64 = r.tx.query_row(
                    "SELECT count(*) FROM knowledge_world_reading_facts",
                    [],
                    |row| row.get(0),
                )?;
                if committed {
                    assert_eq!(seq, old_seq + 3);
                    assert_eq!(episodes.len(), 3);
                    assert_eq!(
                        index::stamp(r.tx, LOUPIST, world)?.unwrap().0,
                        head.revision_id
                    );
                    assert!(facts > 0);
                    let readings = world_episodes::claim_readings(
                        r.tx,
                        LOUPIST,
                        world,
                        &body,
                        &body.claims[0].id,
                    )?;
                    assert_eq!(readings.len(), 1);
                    assert_eq!(readings.get(&episodes[0].episode_id), Some(&true));
                    for (job, episode) in jobs.iter().zip(&episodes) {
                        let row = owner_jobs
                            .iter()
                            .find(|row| row.job_id == job.job_id)
                            .unwrap();
                        assert_eq!(row.status, graph_jobs::JOB_COMPLETED);
                        assert_eq!(
                            row.document.sealed_revision_id.as_ref(),
                            Some(&episode.sealed_revision_id)
                        );
                        assert!(row.document.map_cache.is_none());
                    }
                } else {
                    assert_eq!(head.revision_id, old_head);
                    assert_eq!(seq, old_seq);
                    assert!(episodes.is_empty());
                    assert_eq!(facts, 0);
                    assert!(body.claims.is_empty());
                    for (i, job) in jobs.iter().enumerate() {
                        let row = owner_jobs
                            .iter()
                            .find(|row| row.job_id == job.job_id)
                            .unwrap();
                        assert_eq!(
                            row.status,
                            if i == 0 {
                                graph_jobs::JOB_RUNNING
                            } else {
                                graph_jobs::JOB_QUEUED
                            }
                        );
                        assert_eq!(row.document.map_cache, job.document.map_cache);
                        assert_eq!(
                            row.document.sealed_revision_id,
                            job.document.sealed_revision_id
                        );
                    }
                }
                Ok(())
            })
            .unwrap();
    }
}
