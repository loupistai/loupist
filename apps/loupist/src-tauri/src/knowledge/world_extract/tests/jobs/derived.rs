//! Derived data freshness, per-World invalidation and local callback accounting.

use super::*;
use crate::knowledge::world_extract::pipeline::{ClaimText, Edge};
use crate::knowledge::world_extract::search::{ClaimIndex, MemoryClaimText, StoredClaimText};
use crate::knowledge::{memory_reset, shared_pack, world_restore, world_store, KnowledgeResult};
use rusqlite::{params, Transaction};
use std::collections::HashSet;
use std::path::Path;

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

const CODED_ACME: &str = "Acme Corp (NYSE:ACME)";

fn indexed_episode(fixture: &Fixture) -> (GraphJobView, Script) {
    fixture
        .store
        .transact(|write| graph_jobs::store_settings(write.tx, LOUPIST, &fixture.settings))
        .unwrap();
    let mut script = Script::default();
    script.reply(
        "ExtractedEntities",
        entities(&[CODED_ACME, "Beta Motors", "Gamma Labs"]),
    );
    script.reply(
        "ExtractedEdges",
        json!({"edges": [
            relation(CODED_ACME, "Beta Motors", "SUPPLIES", SUPPLY),
            relation(CODED_ACME, "Gamma Labs", "PARTNERS_WITH", PARTNER),
        ]}),
    );
    script.reply("CoreAttributeBatch", json!({"entities": []}));
    let job = fixture.queue(
        "Acme operations",
        &format!("{CODED_ACME}\n{SUPPLY}\n{PARTNER}"),
    );
    (job, script)
}

fn drive_index_phase(
    fixture: &mut Fixture,
    id: &str,
    phase: graph_jobs::AttemptPhase,
    assets: &Path,
    mut answer: impl FnMut(&Value) -> InferenceReply,
) -> GraphJobView {
    let graph_jobs::GraphJobClaim::Acquired(job) =
        graph_jobs::claim_lane_head(&fixture.store, &fixture.settings, id, AT + 10, &[]).unwrap()
    else {
        panic!("expected phase {phase:?} to be admitted");
    };
    assert_eq!(job.document.phase, Some(phase));
    runtime()
        .block_on(world_extract::drive_preclaimed(
            &fixture.store,
            &mut fixture.settings,
            id,
            "fixture",
            AT + 11,
            &[],
            assets,
            Some(job),
            None,
            None,
            |_, _| Ok(()),
            |request, charge| {
                assert_eq!(charge.is_some(), request["kind"] == "llm");
                std::future::ready(answer(&request))
            },
        ))
        .unwrap()
}

#[test]
fn publication_reuses_exact_reduce_embeddings_only_with_the_current_fingerprint() {
    let assets = assets();
    let model = crate::knowledge::local_model(&assets).unwrap();
    let stamp = index::model_stamp(&assets).unwrap();
    let compound = format!("{CODED_ACME} ACME");
    for (case, fingerprint) in [
        ("current", Some(model.fingerprint())),
        ("stale", Some("a-different-model")),
        ("missing", None),
    ] {
        let mut fixture = Fixture::new();
        let (job, mut script) = indexed_episode(&fixture);
        let mapped = drive_index_phase(
            &mut fixture,
            &job.job_id,
            graph_jobs::AttemptPhase::Map,
            &assets,
            |request| script.answer(request),
        );
        assert!(mapped.document.map_cache.is_some());

        let mut callback_vectors = HashMap::new();
        let completed = drive_index_phase(
            &mut fixture,
            &job.job_id,
            graph_jobs::AttemptPhase::Reduce,
            &assets,
            |request| {
                let mut reply = script.answer(request);
                if request["kind"] == "embedding" {
                    let vectors: Vec<Vec<f32>> =
                        serde_json::from_value(reply.body["vectors"].take()).unwrap();
                    let scaled: Vec<Vec<f32>> = vectors
                        .into_iter()
                        // This changes the stored bytes while preserving cosine order.
                        .map(|vector| vector.into_iter().map(|value| value * 2.0).collect())
                        .collect();
                    for (input, vector) in request["inputs"].as_array().unwrap().iter().zip(&scaled)
                    {
                        callback_vectors.insert(input.as_str().unwrap().to_owned(), vector.clone());
                    }
                    reply.body["vectors"] = json!(scaled);
                    if let Some(fingerprint) = fingerprint {
                        reply.body["embedding_fingerprint"] = json!(fingerprint);
                    }
                }
                reply
            },
        );
        assert_eq!(completed.status, graph_jobs::JOB_COMPLETED, "{case}");
        assert!(completed.document.artifact_utf8.is_none());
        let head = fixture.head();
        assert_eq!(completed.document.sealed_revision_id.as_ref(), Some(&head));
        let body = fixture.body();
        assert_eq!((body.nodes.len(), body.claims.len()), (3, 2));
        assert!(callback_vectors.contains_key(&compound));
        assert_ne!(callback_vectors[&compound], callback_vectors[CODED_ACME]);
        let (index_stamp, stored) = fixture
            .store
            .read(|read| {
                Ok((
                    index::stamp(read.tx, LOUPIST, &fixture.world)?,
                    index::load_vectors(read.tx, LOUPIST, &fixture.world)?,
                ))
            })
            .unwrap();
        assert_eq!(index_stamp, Some((head.clone(), stamp.clone())), "{case}");
        let rows = body
            .nodes
            .iter()
            .map(|node| {
                let text = if node.name == CODED_ACME {
                    compound.as_str()
                } else {
                    node.name.as_str()
                };
                (text, &stored.nodes[&node.id])
            })
            .chain(
                body.claims
                    .iter()
                    .map(|claim| (claim.proposition.as_str(), &stored.claims[&claim.id])),
            );
        for (text, vector) in rows {
            if case == "current" {
                assert_eq!(vector, &callback_vectors[text], "{text}");
            } else {
                assert_eq!(vector, &model.embed(text).unwrap(), "{case}: {text}");
                assert_ne!(vector, &callback_vectors[text], "{case}: {text}");
            }
        }

        let reading = reading_rows(&fixture.store);
        assert_eq!(reading.len(), 2, "{case}");
        let binding = completed.document.source_binding.as_ref().unwrap();
        for fact in reading {
            assert_eq!(fact["job"], job.job_id);
            assert_eq!(fact["seal"], head);
            assert_eq!(fact["span"], binding.span_id);
            assert_eq!(fact["fact"].as_str().unwrap().len(), 64);
        }
        if case == "current" {
            let search = || {
                world_extract::query_world(
                    &fixture.store,
                    LOUPIST,
                    &fixture.world,
                    &head,
                    "solid-state partnership with Gamma",
                    &assets,
                )
                .unwrap()
                .unwrap()
            };
            let reused = search();
            assert_eq!(reused["view"]["view"]["edges"][0]["proposition"], PARTNER);
            fixture
                .store
                .transact(|write| {
                    write.tx.execute(
                        "DELETE FROM world_index_state WHERE loupist_id=?1 AND world_record_id=?2",
                        params![LOUPIST, fixture.world],
                    )?;
                    Ok(())
                })
                .unwrap();
            assert_eq!(
                search(),
                reused,
                "live ranks match a canonical-vector rebuild at the same head"
            );
            assert_eq!(fixture.stamp(), Some(head));
        }
    }
}

#[test]
fn a_reduce_embedding_failure_after_a_paid_call_keeps_the_map_and_reading_unpublished() {
    let mut fixture = Fixture::new();
    let (job, mut script) = indexed_episode(&fixture);
    let head = fixture.head();
    let assets = assets();
    let mapped = drive_index_phase(
        &mut fixture,
        &job.job_id,
        graph_jobs::AttemptPhase::Map,
        &assets,
        |request| script.answer(request),
    );
    let first_map = mapped.document.map_cache.as_ref().unwrap();
    let failed = drive_index_phase(
        &mut fixture,
        &job.job_id,
        graph_jobs::AttemptPhase::Reduce,
        &assets,
        |request| {
            if request["kind"] == "embedding"
                && request["inputs"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(CODED_ACME))
            {
                assert_eq!(script.calls.last().unwrap(), "CoreAttributeBatch");
                return InferenceReply {
                    disposition: InferenceDisposition::Uncertain,
                    body: json!({"status": "local_error"}),
                };
            }
            script.answer(request)
        },
    );
    assert_eq!(failed.status, graph_jobs::JOB_QUEUED);
    assert_eq!(failed.document.interrupted_attempts, 1);
    assert_eq!(failed.document.unsent_attempts, 0);
    assert!(!failed.document.usage_uncertain);
    assert_eq!(
        failed.document.extraction.max_llm_calls,
        mapped.document.extraction.max_llm_calls - 1
    );
    assert_eq!(
        failed.document.map_cache.as_ref().unwrap().input_digest,
        first_map.input_digest
    );
    // A queued Source job carries its last confirmed World revision.
    assert_eq!(
        failed.document.sealed_revision_id.as_deref(),
        Some(head.as_str())
    );
    assert!(failed.document.logical_digest.is_none());
    assert!(failed.document.artifact_utf8.is_none());
    assert!(reading_rows(&fixture.store).is_empty());
    assert_eq!(fixture.head(), head);
    assert_eq!(fixture.stamp(), Some(head.clone()));
    assert_eq!(fixture.index_rows(), (0, 0, 0));

    script.reply("CoreAttributeBatch", json!({"entities": []}));
    let retried = drive_index_phase(
        &mut fixture,
        &job.job_id,
        graph_jobs::AttemptPhase::Reduce,
        &assets,
        |request| script.answer(request),
    );
    assert_eq!(retried.status, graph_jobs::JOB_COMPLETED);
    assert_eq!(
        script.calls,
        [
            "ExtractedEntities",
            "ExtractedEdges",
            "CoreAttributeBatch",
            "CoreAttributeBatch"
        ]
    );
    assert_eq!(reading_rows(&fixture.store).len(), 2);
    let published = fixture.head();
    assert_ne!(published, head);
    assert_eq!(
        retried.document.sealed_revision_id.as_ref(),
        Some(&published)
    );
    assert_eq!(fixture.stamp(), Some(published));
    assert_eq!(fixture.index_rows(), (3, 2, 2));
}

#[test]
fn a_missing_model_during_index_publication_rolls_back_the_seal_and_exhausts_one_paid_retry() {
    let mut fixture = Fixture::new();
    let assets = tempfile::tempdir().unwrap();
    crate::knowledge::fixture_model(assets.path());
    let model = crate::knowledge::local_model(assets.path()).unwrap();
    let stamp = index::model_stamp(assets.path()).unwrap();
    let config = assets.path().join("config.json");
    let withheld_config = assets.path().join("withheld.json");
    let revisions = |fixture: &Fixture| {
        fixture
            .store
            .read(|read| {
                Ok(read.tx.query_row(
                    "SELECT count(*) FROM knowledge_record_revisions WHERE record_id=?1",
                    [&fixture.world],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .unwrap()
    };
    let initial_revisions = revisions(&fixture);
    let head = fixture.head();
    let (job, mut script) = indexed_episode(&fixture);
    script.reply("CoreAttributeBatch", json!({"entities": []}));
    let mapped = drive_index_phase(
        &mut fixture,
        &job.job_id,
        graph_jobs::AttemptPhase::Map,
        assets.path(),
        |request| script.answer(request),
    );
    let map = mapped.document.map_cache.as_ref().unwrap();

    for (attempt, status) in [(1, graph_jobs::JOB_QUEUED), (2, graph_jobs::JOB_RECONCILE)] {
        let mut embedded_facts = false;
        let failed = drive_index_phase(
            &mut fixture,
            &job.job_id,
            graph_jobs::AttemptPhase::Reduce,
            assets.path(),
            |request| {
                assert!(config.is_file(), "the final callback already succeeded");
                if request["kind"] != "embedding" {
                    return script.answer(request);
                }
                let inputs: Vec<String> =
                    serde_json::from_value(request["inputs"].clone()).unwrap();
                let vectors = model.embed_batch(&inputs).unwrap();
                embedded_facts |= inputs.iter().any(|input| input == SUPPLY);
                // The compound name was embedded for candidates. Embedding the bare
                // name is the final Reduce callback, after the paid attributes and facts.
                if inputs.iter().any(|input| input == CODED_ACME) {
                    assert!(embedded_facts);
                    assert_eq!(script.calls.last().unwrap(), "CoreAttributeBatch");
                    std::fs::rename(&config, &withheld_config).unwrap();
                }
                InferenceReply {
                    disposition: InferenceDisposition::Completed,
                    body: json!({"status": "ok", "vectors": vectors, "embedding_fingerprint": model.fingerprint()}),
                }
            },
        );
        assert!(withheld_config.is_file());
        assert!(crate::knowledge::local_model(assets.path()).is_err());
        std::fs::rename(&withheld_config, &config).unwrap();

        assert_eq!(failed.status, status);
        assert_eq!(failed.document.interrupted_attempts, 1);
        assert_eq!(failed.document.unsent_attempts, 0);
        assert!(!failed.document.usage_uncertain && !failed.document.mutation_sent);
        assert_eq!(
            failed.document.extraction.max_llm_calls,
            mapped.document.extraction.max_llm_calls - attempt
        );
        assert_eq!(
            failed.document.map_cache.as_ref().unwrap().input_digest,
            map.input_digest
        );
        assert_eq!(
            failed.document.sealed_revision_id.as_deref(),
            Some(head.as_str())
        );
        assert!(failed.document.logical_digest.is_none());
        assert!(failed.document.artifact_utf8.is_none());
        assert_eq!(
            fixture
                .settings
                .quarantined_generations
                .contains(&failed.document.generation_id),
            attempt == 2
        );
        assert_eq!(fixture.head(), head);
        assert_eq!(revisions(&fixture), initial_revisions);
        assert!(reading_rows(&fixture.store).is_empty());
        assert_eq!(fixture.index_rows(), (0, 0, 0));
        assert_eq!(
            fixture
                .store
                .read(|read| index::stamp(read.tx, LOUPIST, &fixture.world))
                .unwrap(),
            Some((head.clone(), stamp.clone()))
        );
    }
    assert_eq!(
        script.calls,
        [
            "ExtractedEntities",
            "ExtractedEdges",
            "CoreAttributeBatch",
            "CoreAttributeBatch"
        ]
    );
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
