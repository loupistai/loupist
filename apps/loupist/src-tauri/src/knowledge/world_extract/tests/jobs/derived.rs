//! Derived data freshness, per-World invalidation and local callback accounting.

use super::*;
use crate::knowledge::world_extract::pipeline::{ClaimText, Edge};
use crate::knowledge::world_extract::search::{ClaimIndex, MemoryClaimText, StoredClaimText};
use crate::knowledge::{memory_reset, shared_pack, world_restore, world_store, KnowledgeResult};
use rusqlite::{params, Transaction};
use std::collections::HashSet;

#[test]
fn extraction_bm25_uses_exactly_the_live_edge_corpus() {
    let mut fixture = Fixture::new();
    two_sources(&mut fixture);
    let body = fixture.body();
    let edges: Vec<_> = body
        .claims
        .into_iter()
        .map(|claim| Edge {
            uuid: claim.id,
            name: claim.relation,
            fact: claim.proposition,
            source: claim.endpoints[0].node_id.clone(),
            target: claim.endpoints[1].node_id.clone(),
            episodes: vec![],
            valid_at: None,
            invalid_at: None,
            expired_at: None,
            fact_embedding: None,
            assertions: Default::default(),
            ending: None,
            conflicts: vec![],
            figure: None,
        })
        .collect();
    let index = ClaimIndex {
        store: fixture.store.clone(),
        world: fixture.world.clone(),
        owner: LOUPIST.into(),
        revision: fixture.head(),
        model: index::model_stamp(&assets()).unwrap(),
    };
    let allowed: HashSet<_> = [edges[0].uuid.clone()].into();
    let check = |edges: &[Edge], expect_persistent| {
        let memory = MemoryClaimText::new(
            edges
                .iter()
                .map(|edge| (edge.uuid.as_str(), edge.name.as_str(), edge.fact.as_str())),
        )
        .unwrap();
        let stored = StoredClaimText::new(Some(&index), edges);
        for query in ["Acme", "supplies Gamma partnership"] {
            for scope in [None, Some(&allowed)] {
                assert_eq!(
                    stored.bm25(query, scope, 8).unwrap(),
                    memory.bm25(query, scope, 8).unwrap()
                );
            }
        }
        assert_eq!(stored.used_persistent_corpus(), expect_persistent);
    };
    check(&edges, true);
    // A one-endpoint claim, staged edit, or a different owner's document
    // changes BM25 frequencies even when WHERE excludes it from the result.
    check(&edges[1..], false);
    let mut staged = edges.clone();
    staged[0].fact = "Gamma partnership".into();
    check(&staged, false);
    fixture.store.transact(|w| {
        w.tx.execute("INSERT INTO world_index_claim_text VALUES ('other','other','foreign','Gamma','partnership')", [])?;
        Ok(())
    }).unwrap();
    check(&edges, false);
    fixture
        .store
        .transact(|w| {
            w.tx.execute(
                "DELETE FROM world_index_claim_text WHERE loupist_id='other'",
                [],
            )?;
            w.tx.execute(
                "UPDATE world_index_state SET model='old' WHERE loupist_id=?1",
                [LOUPIST],
            )?;
            Ok(())
        })
        .unwrap();
    check(&edges, false);
    fixture
        .store
        .transact(|w| {
            w.tx.execute_batch("DROP TABLE world_index_claim_text")?;
            Ok(())
        })
        .unwrap();
    check(&edges, false);
}

fn seed_derived(tx: &Transaction<'_>, owner: &str, world: &str, head: &str) -> KnowledgeResult<()> {
    index::ensure(tx)?;
    tx.execute(
        "INSERT INTO world_index_node_text VALUES (?1,?2,'n','Mapcanary','note','')",
        params![owner, world],
    )?;
    tx.execute(
        "INSERT INTO world_index_claim_text VALUES (?1,?2,'c','Mapcanary','fact')",
        params![owner, world],
    )?;
    for (table, id) in [
        ("world_index_nodes", "node_id"),
        ("world_index_claims", "claim_id"),
    ] {
        tx.execute(
            &format!("INSERT INTO {table} (loupist_id, world_record_id, {id}, vector_digest, text_digest, vector)
                      VALUES (?1, ?2, 'id', 'd', 't', x'00000000')"),
            params![owner, world],
        )?;
    }
    tx.execute(
        "INSERT INTO world_index_state VALUES (?1,?2,?3,'fixture')",
        params![owner, world, head],
    )?;
    Ok(())
}

#[test]
fn removal_and_restore_purge_all_derived_material_before_async_reindex() {
    const OTHER: &str = "unrelated";
    for operation in ["reset", "remove", "restore", "erase"] {
        let fixture = Fixture::new();
        let job = fixture.queue("Retained Source", "Acme makes steel.");
        let source = job
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .source_record_id
            .clone();
        let head = fixture.head();
        let cache =
            json!({"inputDigest":"Mapcanary","callsSpent":1,"mapped":{"nodes":[],"edges":[]}});
        fixture
            .store
            .transact(|w| {
                for (owner, world) in [
                    (LOUPIST, fixture.world.as_str()),
                    (OTHER, "unrelated-world"),
                ] {
                    seed_derived(w.tx, owner, world, &head)?;
                    for status in [
                        graph_jobs::JOB_QUEUED,
                        graph_jobs::JOB_CANCELLED,
                        graph_jobs::JOB_RECONCILE,
                        graph_jobs::JOB_FAILED_BEFORE,
                        graph_jobs::JOB_RECONCILED,
                        graph_jobs::JOB_PAUSED,
                    ] {
                        w.tx.execute(
                            "INSERT INTO knowledge_graph_outbox
                         SELECT ?1, ?2, ?3, world_revision_id, ?4,
                                json_set(payload_json, '$.mapCache', json(?5),
                                         '$.artifactUtf8', 'Mapcanary'),
                                payload_digest, created_at_ms
                         FROM knowledge_graph_outbox WHERE job_id = ?6",
                            params![
                                format!("{owner}-{status}"),
                                owner,
                                world,
                                status,
                                cache.to_string(),
                                job.job_id,
                            ],
                        )?;
                    }
                }
                Ok(())
            })
            .unwrap();
        fixture.store.transact(|w| {
            match operation {
                "erase" => {
                    crate::knowledge::erase_loupist_private(w.tx, LOUPIST)?;
                }
                "restore" => {
                    let seq = w.tx.query_row(
                        "SELECT MIN(seq) FROM knowledge_world_checkpoints WHERE world_record_id = ?1",
                        [&fixture.world], |row| row.get(0),
                    )?;
                    world_restore::restore(w.tx, w.blobs, LOUPIST, seq, &head, AT + 10)?;
                }
                "reset" => {
                    let counts = memory_reset::preview(w.tx, LOUPIST)?;
                    memory_reset::reset(w.tx, w.blobs, LOUPIST, &counts, AT + 10)?;
                }
                "remove" => {
                    let refs = shared_pack::ImportRefs {
                        sources: [source.clone()].into(),
                        ..Default::default()
                    };
                    shared_pack::remove_world(w.tx, w.blobs, LOUPIST, "fixture", "pack", &refs, AT + 10)?;
                }
                _ => unreachable!(),
            }
            Ok(())
        }).unwrap();
        fixture
            .store
            .read(|r| {
                for (owner, expected) in [(LOUPIST, 0), (OTHER, 1)] {
                    for table in [
                        "world_index_nodes",
                        "world_index_claims",
                        "world_index_state",
                        "world_index_node_text",
                        "world_index_claim_text",
                    ] {
                        let scope = format!("SELECT count(*) FROM {table} WHERE loupist_id = ?1");
                        let count: i64 = r.tx.query_row(&scope, [owner], |row| row.get(0))?;
                        assert_eq!(count, expected, "{operation} / {owner} / {table}");
                        if table.ends_with("_text") {
                            let exact = format!("{scope} AND {table} MATCH 'Mapcanary'");
                            let matches: i64 = r.tx.query_row(&exact, [owner], |row| row.get(0))?;
                            assert_eq!(matches, expected);
                        }
                    }
                    let cached: i64 = r.tx.query_row(
                        "SELECT count(*) FROM knowledge_graph_outbox
                     WHERE loupist_id = ?1 AND instr(payload_json, 'Mapcanary') > 0",
                        [owner],
                        |row| row.get(0),
                    )?;
                    assert_eq!(cached, expected * 6, "{operation} / {owner} / outbox");
                }
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn relation_hints_exclude_self_edges_and_require_a_current_owned_projection() {
    let mut fixture = Fixture::new();
    two_sources(&mut fixture);
    fixture
        .store
        .transact(|w| {
            let (head, mut body) =
                world_store::load_body(w.tx, &fixture.world, world_store::Tier::All)?;
            let mut subject_fact = body.claims[0].clone();
            subject_fact.id = "self-edge".into();
            subject_fact.relation = "REPORTS".into();
            subject_fact.endpoints[1].node_id = subject_fact.endpoints[0].node_id.clone();
            body.claims.push(subject_fact);
            w.seal_world(SealWorld {
                loupist_id: LOUPIST.into(),
                record_id: fixture.world.clone(),
                expected_revision_id: Some(head.revision_id),
                at_ms: AT + 10_000,
                nodes: body.nodes,
                claims: body.claims,
                annotations: body.annotations,
                dependencies: world_store::dependencies(w.tx, &fixture.world)?,
            })?;
            Ok(())
        })
        .unwrap();
    let expected: Vec<_> = crate::knowledge::world::relation_vocabulary(&fixture.body().claims)
        .into_iter()
        .map(|c| c.relation)
        .collect();
    assert!(!expected.iter().any(|relation| relation == "REPORTS"));
    fixture
        .store
        .transact(|w| {
            assert_eq!(
                world_store::observed_relations(w.tx, LOUPIST, &fixture.world)?,
                expected
            );
            assert!(
                world_store::observed_relations(w.tx, "loupist-other", &fixture.world).is_err()
            );
            w.tx.execute(
                "UPDATE knowledge_world_tables_state SET projection=1 WHERE world_record_id=?1",
                [&fixture.world],
            )?;
            w.tx.execute(
                "UPDATE knowledge_world_claims SET relation='stale' WHERE world_record_id=?1",
                [&fixture.world],
            )?;
            assert_eq!(
                world_store::observed_relations(w.tx, LOUPIST, &fixture.world)?,
                expected
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_failed_free_embedding_does_not_update_the_attempt_or_spend_a_paid_retry() {
    let mut fixture = Fixture::new();
    let job = fixture.queue("Retained Source", "Acme makes steel.");
    let mut running = fixture
        .store
        .graph_mark_running(&fixture.settings, &job.job_id, AT + 1)
        .unwrap();
    running.document.phase = Some(graph_jobs::AttemptPhase::Reduce);
    let digest = fixture
        .store
        .read(|r| Ok(world_extract::map_inputs(r, &fixture.settings, &running, &[])?.digest))
        .unwrap();
    running.document.map_cache = Some(
        serde_json::from_value(json!({"inputDigest":digest,"callsSpent":2,"mapped":{
        "nodes":[{"name":"Acme","labels":["Entity"],"mentions":[]}],"edges":[]}}))
        .unwrap(),
    );
    fixture
        .store
        .transact(|w| {
            w.tx.execute(
                "UPDATE knowledge_graph_outbox SET payload_json = ?1 WHERE job_id = ?2",
                params![serde_json::to_string(&running.document)?, job.job_id],
            )?;
            w.tx.execute_batch(
                "CREATE TABLE callback_updates(n INTEGER);
             CREATE TRIGGER trace_running BEFORE UPDATE ON knowledge_graph_outbox
             WHEN OLD.status='running' AND NEW.status='running'
             BEGIN INSERT INTO callback_updates VALUES (1); END;",
            )?;
            Ok(())
        })
        .unwrap();
    let store = &fixture.store;
    let mut embeddings = 0;
    let settled = runtime()
        .block_on(world_extract::drive_preclaimed(
            store,
            &mut fixture.settings,
            &job.job_id,
            "fixture",
            AT + 2,
            &[],
            &assets(),
            Some(running),
            None,
            None,
            |_, _| panic!("unexpected paid callback"),
            |request, charge| {
                assert_eq!(request["kind"], "embedding");
                assert!(charge.is_none());
                embeddings += 1;
                let attempted = store
                    .graph_job(LOUPIST, &job.job_id)
                    .unwrap()
                    .document
                    .inference_attempted;
                assert!(!attempted);
                let updates: i64 = store
                    .read(|r| {
                        Ok(r.tx
                            .query_row("SELECT count(*) FROM callback_updates", [], |row| {
                                row.get(0)
                            })?)
                    })
                    .unwrap();
                assert_eq!(updates, 0);
                std::future::ready(InferenceReply {
                    disposition: InferenceDisposition::Uncertain,
                    body: json!({"status":"local_error"}),
                })
            },
        ))
        .unwrap();
    assert_eq!(embeddings, 1);
    assert!(!settled.document.inference_attempted && !settled.document.usage_uncertain);
    assert_eq!(settled.document.interrupted_attempts, 0);
}

#[test]
fn a_paid_map_reply_after_invalidation_cannot_repopulate_an_unchanged_world() {
    let mut fixture = Fixture::new();
    fixture
        .store
        .transact(|w| graph_jobs::store_settings(w.tx, LOUPIST, &fixture.settings))
        .unwrap();
    let queued = fixture.queue("Retained Source", "A cover page.");
    let store = &fixture.store;
    let id = queued.job_id.as_str();
    let graph_jobs::GraphJobClaim::Acquired(map) =
        graph_jobs::claim_lane_head(store, &fixture.settings, id, AT + 1, &[]).unwrap()
    else {
        panic!("Map must be admitted")
    };
    assert_eq!(map.document.phase, Some(graph_jobs::AttemptPhase::Map));
    assert!(map.document.map_cache.is_none() && map.document.artifact_utf8.is_none());
    let grant = map.document.extraction.max_llm_calls;
    let head = fixture.head();
    let settled = runtime()
        .block_on(world_extract::drive_preclaimed(
            store,
            &mut fixture.settings,
            id,
            "fixture",
            AT + 2,
            &[],
            &assets(),
            Some(map),
            None,
            None,
            |_, delta| {
                assert_eq!(delta, 1);
                Ok(())
            },
            |request, charge| async move {
                assert_eq!(request["stage"], "extract_nodes");
                assert!(charge.is_some());
                // This commits the same invalidation used by reset and restore
                // after the paid request has started. No prompt inputs change.
                store
                    .transact(|w| {
                        let live = graph_jobs::get_job(w.tx, LOUPIST, id)?;
                        assert!(
                            live.document.inference_attempted && live.document.map_cache.is_none()
                        );
                        graph_jobs::reload_world(w.tx, w.blobs, LOUPIST, AT + 3)?;
                        Ok(())
                    })
                    .unwrap();
                InferenceReply {
                    disposition: InferenceDisposition::Completed,
                    body: json!({"status":"ok","json_object": {"extracted_entities":[]}}),
                }
            },
        ))
        .unwrap();
    assert_eq!(settled.status, graph_jobs::JOB_QUEUED);
    assert_eq!(settled.document.extraction.max_llm_calls, grant - 1);
    assert!(settled.document.attempt_id.is_none());
    let persisted = store.graph_job(LOUPIST, id).unwrap();
    assert!(persisted.document.map_cache.is_none() && persisted.document.artifact_utf8.is_none());
    assert_eq!(head, fixture.head());
}
