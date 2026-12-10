use super::*;
mod allowance;
#[path = "../../allowance_oracle.rs"]
mod allowance_oracle;
mod chunking;
mod continue_all;
mod price_data;
mod publication;
mod recovery;
use crate::knowledge::{
    Authorship, Coverage, CreateRecord, KnowledgeStore, RecordKind, RetainMaterial, RetainSource,
    Selector, SourceClass,
};

const T: i64 = 1_700_000_000_000;

fn open() -> (tempfile::TempDir, KnowledgeStore) {
    let directory = tempfile::tempdir().expect("temp dir");
    let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).expect("open");
    (directory, store)
}

fn enabled() -> GraphProcessingSettings {
    GraphProcessingSettings {
        enrichment_enabled: true,
        helper_provider: Some("fixture".to_string()),
        helper_model: Some("fixture-local".to_string()),
        ..GraphProcessingSettings::default()
    }
}

fn source_request(loupist: &str, module: &str, bytes: &[u8]) -> RetainSource {
    RetainSource {
        origin: None,
        loupist_id: loupist.to_string(),
        record_id: module.to_string(),
        expected_revision_id: None,
        at_ms: T,
        source_id: None,
        title: "Notes".to_string(),
        source_class: SourceClass::PublisherDocument,
        origin_locator: "https://example.test/notes".to_string(),
        provider_identity: "example-publisher".to_string(),
        authorship: Authorship::Publisher,
        coverage: Coverage::IncludedFull,
        origin_chat_id: None,
        request_ref: None,
        declared_digest: None,
        publication_time: None,
        material: Some(RetainMaterial {
            media_type: "text/plain".to_string(),
            role: crate::knowledge::RepresentationRole::Original,
            document_id: "doc-notes".to_string(),
            parser_version: None,
            parent_representation_id: None,
            input_span_ids: Vec::new(),
            bytes: bytes.to_vec(),
            selector: Selector::ByteRange {
                start: 0,
                end: bytes.len() as u64,
            },
            context_note: "exact retained range".to_string(),
        }),
    }
}

fn retain(
    store: &KnowledgeStore,
    loupist: &str,
    module: &str,
    expected: Option<String>,
    bytes: &[u8],
) -> (String, String) {
    let retained = store
        .retain_source(RetainSource {
            expected_revision_id: expected,
            source_id: store
                .list_sources(loupist, module)
                .unwrap()
                .first()
                .map(|source| source.source_id.clone()),
            ..source_request(loupist, module, bytes)
        })
        .expect("retain");
    (retained.span_id.expect("span"), retained.revision_id)
}

fn world(store: &KnowledgeStore, loupist: &str) -> (String, String) {
    let module = store
        .create_record(CreateRecord {
            loupist_id: loupist.to_string(),
            kind: RecordKind::World,
            title: "World".to_string(),
            at_ms: 10,
        })
        .unwrap();
    let sealed = store
        .seal_world(crate::knowledge::SealWorld {
            loupist_id: loupist.to_string(),
            record_id: module.record_id.clone(),
            expected_revision_id: None,
            at_ms: T,
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            dependencies: Vec::new(),
        })
        .unwrap();
    (module.record_id, sealed.revision_id)
}

fn source_module(store: &KnowledgeStore, loupist: &str) -> String {
    store
        .create_record(CreateRecord {
            loupist_id: loupist.to_string(),
            kind: RecordKind::Source,
            title: "Sources".to_string(),
            at_ms: 10,
        })
        .unwrap()
        .record_id
}

// Fixture inputs keep the independent World and Source revision identities explicit.
#[allow(clippy::too_many_arguments)]
fn add(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    loupist: &str,
    world_module: &str,
    revision: &str,
    source_module: &str,
    source_revision: &str,
    span: &str,
) -> GraphJobView {
    store
        .graph_accept_episode(
            settings,
            AddToWorld {
                loupist_id: loupist.to_string(),
                world_record_id: world_module.to_string(),
                world_revision_id: revision.to_string(),
                source_record_id: source_module.to_string(),
                source_revision_id: source_revision.to_string(),
                span_id: span.to_string(),
                at_ms: T,
                binding_role: "extracted_from".to_string(),
            },
        )
        .unwrap()
}

/// One queued source job for `loupist` in a fresh World.
fn queued(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    loupist: &str,
    bytes: &[u8],
) -> GraphJobView {
    let source = source_module(store, loupist);
    let (span, source_revision) = retain(store, loupist, &source, None, bytes);
    let (world_module, revision) = world(store, loupist);
    add(
        store,
        settings,
        loupist,
        &world_module,
        &revision,
        &source,
        &source_revision,
        &span,
    )
}

fn claim(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    job_id: &str,
    at_ms: i64,
) -> GraphJobView {
    store.graph_mark_running(settings, job_id, at_ms).unwrap()
}

/// Claim, record a paid attempt, and publish through the app's completion path.
fn publish(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job: &GraphJobView,
    artifact: &str,
    at_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let running = claim(store, settings, &job.job_id, at_ms);
    assert_eq!(running.status, JOB_RUNNING);
    let attempt = running.document.attempt_id.clone().unwrap();
    store.graph_note_inference(&job.job_id, &attempt)?;
    store.graph_publish_and_complete(
        settings,
        &job.job_id,
        &attempt,
        artifact,
        &sha256(artifact.as_bytes()),
        at_ms + 100,
        false,
    )
}

fn heads(store: &KnowledgeStore) -> Vec<String> {
    store
        .read(|write| queued_loupist_heads(write.tx, &[]))
        .unwrap()
        .into_iter()
        .map(|job| job.job_id)
        .collect()
}

fn head(store: &KnowledgeStore, loupist: &str, record_id: &str) -> String {
    store
        .read(|write| write.owned_record(loupist, record_id))
        .unwrap()
        .revision_id
        .unwrap()
}

pub(super) fn world_artifact(spans: &[&str]) -> String {
    let claims: Vec<Value> = spans
        .iter()
        .enumerate()
        .map(|(index, span)| {
            let (letter, proposition, relation) = [
                ("c", "Ada directed the engine.", "DIRECTED"),
                ("d", "Ada left the engine.", "LEFT"),
            ][index];
            json!({
                "adapter_id": format!("clm_{}", letter.repeat(32)),
                "proposition": proposition,
                "attribution": "example-publisher",
                "relation": relation,
                "endpoints": [
                    {"node_id": "nod_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "role": "source"},
                    {"node_id": "nod_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "role": "target"}
                ],
                "qualifiers": [],
                "evidence": [{
                    "span_id": span,
                    "role": "extracted_from",
                    "attribution": "example-publisher"
                }],
                "status": "active",
                "recorded_at_ms": T,
                "publication_time": {"precision": "unknown", "value": null, "approximate": false},
                "effective_time": null,
                "valid_at": null,
                "invalid_at": null,
                "expired_at": null
            })
        })
        .collect();
    let node = |id: &str, name: &str| {
        json!({
            "adapter_id": id, "name": name, "aliases": [], "description": "",
            "kind": "Entity", "source_role": "source", "properties": {}
        })
    };
    json!({
        "format": "loupist.world_graph_snapshot",
        "nodes": [
            node("nod_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Ada"),
            node("nod_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "Engine")
        ],
        "claims": claims
    })
    .to_string()
}

#[test]
fn publication_drops_a_relationship_whose_ends_are_one_entity_and_keeps_reported_values() {
    let node = |id: &str, name: &str, kind: &str, aliases: &[&str]| {
        json!({
            "adapter_id": id, "name": name, "aliases": aliases, "description": "",
            "kind": kind, "source_role": "source", "properties": {}
        })
    };
    let (pair, bitcoin, strategy) = (
        "nod_krwbtc000000000000000000000000",
        "nod_bitcoin00000000000000000000000",
        "nod_strategy0000000000000000000000",
    );
    let farside = "Farside Investors — US spot bitcoin ETF daily net flows";
    let mut index = 0;
    let mut claim = |relation: &str, source: &str, target: &str, proposition: &str| {
        index += 1;
        json!({
            "adapter_id": format!("clm_{index:032}"), "proposition": proposition, "attribution": farside,
            "relation": relation,
            "endpoints": [{"node_id": source, "role": "source"}, {"node_id": target, "role": "target"}],
            "qualifiers": [], "evidence": [{"span_id": "spn_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "role": "extracted_from", "attribution": farside}],
            "status": "active", "recorded_at_ms": T,
            "publication_time": {"precision": "unknown", "value": null, "approximate": false},
            "effective_time": null, "valid_at": null, "invalid_at": null, "expired_at": null
        })
    };
    // One Farside table: a reported net flow per trading day on each subject, which are distinct
    // facts, and relationships the extractor drew between names that are one asset.
    let mut claims: Vec<Value> = (1..=6)
        .map(|day| claim("REPORTS", pair, pair, &format!("US spot bitcoin ETFs reported net inflows of USD {day}00 million on 2026-11-{day:02}.")))
        .collect();
    claims.push(claim(
        "REPORTS",
        bitcoin,
        bitcoin,
        "US spot bitcoin ETFs reported net inflows of USD 750 million on 2026-11-07.",
    ));
    claims.push(claim(
        "REPORTS",
        pair,
        bitcoin,
        "KRW-BTC reported a 1.2% kimchi premium over Bitcoin on 2026-11-07.",
    ));
    claims.push(claim("TRACKS", pair, bitcoin, "KRW-BTC tracks Bitcoin."));
    claims.push(claim(
        "PART_OF",
        bitcoin,
        pair,
        "Bitcoin is part of KRW-BTC.",
    ));
    claims.push(claim(
        "AFFECTS",
        bitcoin,
        bitcoin,
        "Bitcoin ETF flows affect Bitcoin.",
    ));
    claims.push(claim("OWNS", strategy, bitcoin, "Strategy owns Bitcoin."));
    let nodes = [
        node(pair, "KRW-BTC", "Asset", &[]),
        node(
            bitcoin,
            "Bitcoin (BTC:CRYPTO)",
            "Asset",
            &["BTC", "krw-btc"],
        ),
        node(
            strategy,
            "Strategy",
            "Organization",
            &["BTC Treasury Strategy"],
        ),
    ];
    let artifact =
        json!({"format": "loupist.world_graph_snapshot", "nodes": nodes, "claims": claims})
            .to_string();
    let previous: Vec<crate::knowledge::GraphNode> = nodes
        .iter()
        .map(|node| crate::knowledge::worker::adapt_worker_node(node).unwrap())
        .collect();
    let (_, published, _) = project_worker_artifact(&artifact, &previous).unwrap();
    let relations: Vec<(&str, &str, &str)> = published
        .iter()
        .map(|claim| {
            (
                claim.relation.as_str(),
                claim.endpoints[0].node_id.as_str(),
                claim.endpoints[1].node_id.as_str(),
            )
        })
        .collect();
    // Every reported value stays, on its subject; "KRW-BTC" and the Bitcoin node aliased
    // "krw-btc" are one asset, so no relationship between them, or of either with itself, is published.
    assert_eq!(
        relations
            .iter()
            .filter(|(relation, ..)| *relation == "REPORTS")
            .count(),
        8
    );
    assert_eq!(
        relations
            .iter()
            .filter(|(relation, ..)| *relation != "REPORTS")
            .collect::<Vec<_>>(),
        [&("OWNS", strategy, bitcoin)]
    );
}

#[test]
fn per_loupist_preferences_and_deletion_do_not_affect_other_loupists() {
    let store = crate::store::SqliteStore::open_in_memory().unwrap();
    let mut connection = store.lock().unwrap();
    let first = GraphProcessingSettings {
        helper_model_profile_id: Some("fixture/fixture-local".into()),
        ..enabled()
    };
    let second = GraphProcessingSettings {
        paused: true,
        ..Default::default()
    };
    store_settings(&connection, "loupist-a", &first).unwrap();
    store_settings(&connection, "loupist-b", &second).unwrap();
    assert_eq!(load_settings(&connection, "loupist-a").unwrap(), first);
    let tx = connection.transaction().unwrap();
    crate::knowledge::erase_loupist_private(&tx, "loupist-a").unwrap();
    tx.commit().unwrap();
    assert_eq!(
        load_settings(&connection, "loupist-a").unwrap(),
        GraphProcessingSettings::default()
    );
    assert_eq!(load_settings(&connection, "loupist-b").unwrap(), second);
}

#[test]
fn renderer_settings_cannot_spoof_authority_or_clear_quarantine() {
    let valid = serde_json::to_value(GraphProcessingSettings::default().public_settings()).unwrap();
    for key in [
        "helperAuthMode",
        "helperProvider",
        "authKind",
        "embeddingProfile",
    ] {
        let mut spoof = valid.clone();
        spoof[key] = json!("oauth");
        assert!(
            serde_json::from_value::<GraphPublicSettings>(spoof).is_err(),
            "{key}"
        );
    }
    let mut current = enabled();
    current.inactive_loupists = vec!["loupist-b".to_string()];
    current.quarantined_generations = vec!["gen_locked".to_string()];
    let mut tampered = current.public_settings();
    tampered.paused = true;
    current.apply_public(&tampered, None);
    assert_eq!(current.inactive_loupists, ["loupist-b"]);
    assert_eq!(current.quarantined_generations, ["gen_locked"]);
    assert!(current.paused);
    let store = crate::store::SqliteStore::open_in_memory().unwrap();
    let unbounded = GraphProcessingSettings {
        max_llm_calls: 4097,
        ..Default::default()
    };
    assert!(store_settings(&store.lock().unwrap(), "loupist-a", &unbounded).is_err());
}

#[test]
fn graph_jobs_require_the_loupists_own_world_revision() {
    let (_directory, store) = open();
    let settings = enabled();
    let (world_id, world_revision) = world(&store, "loupist-a");
    let source = source_module(&store, "loupist-a");
    let (span, source_revision) = retain(&store, "loupist-a", &source, None, b"owned note");
    let request = |loupist: &str, world_record_id: &str| AddToWorld {
        loupist_id: loupist.to_string(),
        world_record_id: world_record_id.to_string(),
        world_revision_id: world_revision.clone(),
        source_record_id: source.clone(),
        source_revision_id: source_revision.clone(),
        span_id: span.clone(),
        at_ms: T,
        binding_role: "extracted_from".to_string(),
    };
    let lens = store
        .file_method(
            "loupist-a",
            "Lens",
            "A method body.",
            &crate::knowledge::test_support::user_origin(),
            10,
        )
        .unwrap();
    let wrong_kind = store.graph_accept_episode(&settings, request("loupist-a", &lens.record_id));
    assert_eq!(wrong_kind.unwrap_err().code(), "invalid");
    let other_loupist = store.graph_accept_episode(&settings, request("loupist-b", &world_id));
    assert_eq!(other_loupist.unwrap_err().code(), "unauthorized");
    store
        .transact(|write| {
            require_world_read(write.tx, "loupist-a", &world_id, &world_revision)?;
            assert!(matches!(
                require_world_read(write.tx, "loupist-a", &world_id, &source_revision),
                Err(KnowledgeError::Unauthorized(_))
            ));
            Ok(())
        })
        .unwrap();
    assert!(store.graph_jobs("loupist-a").unwrap().is_empty());
}

#[test]
fn source_chunks_share_one_depleting_model_allowance() {
    let (_directory, store) = open();
    let mut settings = enabled();
    settings.max_llm_calls = 6;
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
    );
    let jobs = store.graph_jobs("loupist-a").unwrap();
    assert_eq!(
        jobs.iter()
            .map(|job| job.document.extraction.max_llm_calls)
            .sum::<u32>(),
        6
    );
    let second = jobs
        .iter()
        .find(|job| {
            job.document.previous_episode_key.as_deref()
                == Some(first.document.episode_key.as_str())
        })
        .unwrap();
    let third = jobs
        .iter()
        .find(|job| {
            job.document.previous_episode_key.as_deref()
                == Some(second.document.episode_key.as_str())
        })
        .unwrap();
    // Direct claims obey the same episode ordering as the scheduler.
    assert_eq!(
        claim(&store, &settings, &second.job_id, T).status,
        JOB_QUEUED
    );
    let mut running = claim(&store, &settings, &first.job_id, T + 1);
    for (job, spent, remaining) in [(&first, 2, 4), (second, 3, 1)] {
        let attempt = running.document.attempt_id.clone().unwrap();
        for _ in 0..spent {
            store
                .transact(|write| reserve_model_call(write.tx, &job.job_id, &attempt))
                .unwrap();
        }
        assert_eq!(
            store
                .graph_job("loupist-a", &job.job_id)
                .unwrap()
                .document
                .extraction
                .max_llm_calls,
            remaining
        );
        store
            .graph_finish(
                &mut settings,
                &job.job_id,
                &attempt,
                JOB_COMPLETED,
                false,
                true,
                T + 2,
            )
            .unwrap();
        let next = if job.job_id == first.job_id {
            second
        } else {
            third
        };
        running = claim(&store, &settings, &next.job_id, T + 3);
    }
    assert_eq!(
        running.status, JOB_PAUSED,
        "one remaining call cannot finish an episode"
    );
    assert!(running.document.attempt_id.is_none());
    assert!(settings.quarantined_generations.is_empty());
    assert_eq!(
        store
            .graph_jobs("loupist-a")
            .unwrap()
            .iter()
            .map(|job| job.document.extraction.max_llm_calls)
            .sum::<u32>(),
        1
    );
}

#[test]
fn refused_model_calls_are_refunded_but_a_retry_never_refills_spent_calls() {
    let (_directory, store) = open();
    let mut settings = enabled();
    settings.max_llm_calls = 3;
    let job = queued(&store, &settings, "loupist-a", b"A short Source");
    let running = claim(&store, &settings, &job.job_id, T);
    let attempt = running.document.attempt_id.as_deref().unwrap();
    store
        .transact(|write| {
            reserve_model_call(write.tx, &job.job_id, attempt)?;
            refund_model_call(write.tx, &job.job_id, attempt)?;
            reserve_model_call(write.tx, &job.job_id, attempt)
        })
        .unwrap();
    store
        .graph_finish(
            &mut settings,
            &job.job_id,
            attempt,
            JOB_FAILED_BEFORE,
            true,
            false,
            T + 1,
        )
        .unwrap();
    let retry = claim(&store, &settings, &job.job_id, T + 2);
    assert_eq!(retry.status, JOB_RUNNING);
    assert_eq!(retry.document.extraction.max_llm_calls, 2);
    let attempt = retry.document.attempt_id.as_deref().unwrap();
    for _ in 0..2 {
        store
            .transact(|write| reserve_model_call(write.tx, &job.job_id, attempt))
            .unwrap();
    }
    assert!(store
        .transact(|write| reserve_model_call(write.tx, &job.job_id, attempt))
        .is_err());
}

#[test]
fn legacy_chunk_allowances_are_not_credited_twice() {
    let (_directory, store) = open();
    let settings = enabled();
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 2).as_bytes(),
    );
    let jobs = store.graph_jobs("loupist-a").unwrap();
    let second = jobs.iter().find(|job| job.job_id != first.job_id).unwrap();
    // A previously completed document has no trustworthy unused-call count.
    store
        .transact(|write| {
            let mut document = first.document.clone();
            document.extraction.max_llm_calls = 8;
            document.inference_attempted = true;
            write_status(
                write.tx,
                &first.job_id,
                JOB_QUEUED,
                JOB_COMPLETED,
                &document,
            )?;
            let mut document = second.document.clone();
            document.extraction.max_llm_calls = 8;
            write_status(write.tx, &second.job_id, JOB_QUEUED, JOB_QUEUED, &document)?;
            Ok(())
        })
        .unwrap();
    assert_eq!(
        claim(&store, &settings, &second.job_id, T)
            .document
            .extraction
            .max_llm_calls,
        8
    );
}

#[test]
fn polling_omits_the_extraction_document_but_storage_keeps_it() {
    let (_directory, store) = open();
    let job = queued(
        &store,
        &enabled(),
        "loupist-a",
        b"Private retained Source text",
    );
    let wire = serde_json::to_value(&job).unwrap();
    assert!(wire.get("document").is_none());
    assert_eq!(wire["jobId"], job.job_id);
    assert_eq!(wire["status"], JOB_QUEUED);
    assert!(!wire.to_string().contains("Private retained"));
    assert_eq!(
        store
            .graph_job("loupist-a", &job.job_id)
            .unwrap()
            .document
            .body,
        "Private retained Source text"
    );
}

#[test]
fn a_long_source_becomes_linked_chunks_that_run_in_order() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let loupist = "loupist-a";
    let text = format!("{}\n\n{}", "A".repeat(7_000), "Tail of the note.");
    let first = queued(&store, &settings, loupist, text.as_bytes());
    let jobs = store.graph_jobs(loupist).unwrap();
    assert_eq!(jobs.len(), 2);
    let second = jobs.iter().find(|job| job.job_id != first.job_id).unwrap();
    assert_eq!(
        second.document.previous_episode_key.as_deref(),
        Some(first.document.episode_key.as_str())
    );
    assert!(second.document.body.contains("Tail"));
    assert_eq!(heads(&store), std::slice::from_ref(&first.job_id));
    let running = claim(&store, &settings, &first.job_id, T + 100);
    assert!(heads(&store).is_empty());
    let artifact = r#"{"nodes":[],"claims":[]}"#;
    store
        .graph_publish_and_complete(
            &mut settings,
            &first.job_id,
            running.document.attempt_id.as_deref().unwrap(),
            artifact,
            &sha256(artifact.as_bytes()),
            T + 200,
            false,
        )
        .unwrap();
    assert_eq!(heads(&store), std::slice::from_ref(&second.job_id));
}

#[test]
fn a_queued_job_survives_reopening_the_database() {
    let (directory, store) = open();
    let job = queued(
        &store,
        &enabled(),
        "loupist-a",
        b"Ada described the engine.",
    );
    assert_eq!(job.document.body, "Ada described the engine.");
    assert!(job.document.publication_time.is_none());
    drop(store);
    let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
    assert_eq!(store.graph_job("loupist-a", &job.job_id).unwrap(), job);
}

#[test]
fn pause_and_resume_restore_the_queue_without_resetting_the_job_budget() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let job = queued(&store, &settings, "loupist-a", b"paused note");
    let pause = |settings: &mut GraphProcessingSettings| {
        store.transact(|write| pause_processing(write.tx, settings, "loupist-a"))
    };
    let resume = |settings: &mut GraphProcessingSettings| {
        store.transact(|write| resume_processing(write.tx, settings, "loupist-a"))
    };
    assert_eq!(pause(&mut settings).unwrap(), 1);
    assert!(heads(&store).is_empty());
    let still = claim(&store, &settings, &job.job_id, T);
    assert_eq!(still.status, JOB_PAUSED);
    assert_eq!(still.document, job.document);

    settings.max_llm_calls = 12;
    settings.max_embedding_calls = 24;
    assert_eq!(resume(&mut settings).unwrap(), 1);
    assert_eq!(heads(&store), std::slice::from_ref(&job.job_id));
    assert_eq!(resume(&mut settings).unwrap(), 0);
    let running = claim(&store, &settings, &job.job_id, T + 100);
    assert_eq!(running.status, JOB_RUNNING);
    assert_eq!(running.document.extraction, job.document.extraction);
    assert_eq!(
        running.document.lease_expires_at_ms,
        Some(T + 100 + attempt_budget_ms(job.document.extraction.timeout_ms) as i64)
    );
}

#[test]
fn a_running_chunk_takes_precedence_over_its_queued_follower() {
    let (_directory, store) = open();
    let settings = enabled();
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 2).as_bytes(),
    );
    let record = &first
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id;
    let jobs = store.graph_jobs("loupist-a").unwrap();
    assert_eq!(jobs.len(), 2);
    let follower = jobs.iter().find(|job| job.job_id != first.job_id).unwrap();
    assert_eq!(follower.status, JOB_QUEUED);
    assert!(follower.created_at_ms > first.created_at_ms);
    assert_eq!(
        claim(&store, &settings, &first.job_id, T + 2).status,
        JOB_RUNNING
    );
    let view = store
        .transact(|write| write.source_processing("loupist-a", record))
        .unwrap();
    assert_eq!(view.status, JOB_RUNNING);
    assert_eq!(view.job_id.as_deref(), Some(first.job_id.as_str()));
}

#[test]
fn a_legacy_queued_tail_does_not_hide_a_stopped_source() {
    let (_directory, store) = open();
    let settings = GraphProcessingSettings {
        max_llm_calls: 1,
        ..enabled()
    };
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
    );
    let record = &first
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id;
    let jobs = store.graph_jobs("loupist-a").unwrap();
    assert_eq!(jobs.len(), 3);
    store
        .transact(|write| {
            // Older jobs could keep independent allowance in their followers.
            for job in jobs.iter().filter(|job| job.job_id != first.job_id) {
                let mut document = job.document.clone();
                document.extraction.max_llm_calls = 2;
                write_status(write.tx, &job.job_id, JOB_QUEUED, JOB_QUEUED, &document)?;
            }
            Ok(())
        })
        .unwrap();

    assert_eq!(
        claim(&store, &settings, &first.job_id, T + 3).status,
        JOB_PAUSED
    );
    assert!(heads(&store).is_empty());
    assert_eq!(
        store
            .graph_jobs("loupist-a")
            .unwrap()
            .iter()
            .filter(|job| job.status == JOB_QUEUED)
            .count(),
        2
    );
    let view = store
        .transact(|write| write.source_processing("loupist-a", record))
        .unwrap();
    assert_eq!(view.status, JOB_PAUSED);
    assert_eq!(view.job_id.as_deref(), Some(first.job_id.as_str()));
}

#[test]
fn a_source_whose_allowance_ran_out_is_not_reported_as_the_users_pause() {
    let (_directory, store) = open();
    let mut settings = enabled();
    settings.max_llm_calls = 1;
    let job = queued(&store, &settings, "loupist-a", b"short allowance");
    assert_eq!(claim(&store, &settings, &job.job_id, T).status, JOB_PAUSED);
    let source = job.document.source_binding.unwrap().source_record_id;
    let status = || {
        store
            .transact(|write| write.source_processing("loupist-a", &source))
            .unwrap()
            .status
    };
    // Map building is on: the Source stopped by itself.
    assert_eq!(status(), JOB_PAUSED);
    assert_eq!(
        store
            .transact(|write| get_processing_job(write.tx, "loupist-a", &job.job_id))
            .unwrap()
            .status,
        JOB_PAUSED
    );
    store
        .transact(|write| {
            pause_processing(write.tx, &mut settings, "loupist-a")?;
            store_settings(write.tx, "loupist-a", &settings)
        })
        .unwrap();
    assert_eq!(status(), "paused");
    assert_eq!(
        store
            .transact(|write| get_processing_job(write.tx, "loupist-a", &job.job_id))
            .unwrap()
            .status,
        "paused"
    );
    assert_eq!(
        store.graph_job("loupist-a", &job.job_id).unwrap().status,
        JOB_PAUSED
    );
}

#[test]
fn resume_does_not_redrive_attempted_terminal_or_other_loupist_jobs() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let job = queued(&store, &settings, "loupist-a", b"resume note");
    store
        .transact(|write| pause_processing(write.tx, &mut settings, "loupist-a"))
        .unwrap();
    type ResumeCase = (&'static str, &'static str, fn(&mut JobDocument));
    let cases: &[ResumeCase] = &[
        ("inference", JOB_PAUSED, |doc| {
            doc.inference_attempted = true
        }),
        ("uncertain", JOB_PAUSED, |doc| doc.usage_uncertain = true),
        ("attempt", JOB_PAUSED, |doc| {
            doc.attempt_id = Some(mint_id("atm"))
        }),
        ("lease", JOB_PAUSED, |doc| {
            doc.lease_expires_at_ms = Some(T + 100)
        }),
        ("quarantined", JOB_PAUSED, |doc| {
            doc.generation_id = "gen_locked".into()
        }),
        ("cancelled", JOB_CANCELLED, |_| {}),
        ("reconcile", JOB_RECONCILE, |_| {}),
        ("failed", JOB_FAILED_BEFORE, |_| {}),
        ("completed", JOB_COMPLETED, |_| {}),
        ("running", JOB_RUNNING, |_| {}),
    ];
    let seed =
        |loupist: &str, world: &str, revision: &str, document: &JobDocument, status: &str| {
            store
                .transact(|write| {
                    let inserted = insert_job(
                        write.tx,
                        loupist,
                        world,
                        revision,
                        &document.dedup_key,
                        job.created_at_ms,
                        document,
                    )?;
                    write_status(write.tx, &inserted.job_id, JOB_QUEUED, status, document)?;
                    load_job(write.tx, &inserted.job_id)
                })
                .unwrap()
        };
    let mut preserved = Vec::new();
    for (name, status, edit) in cases {
        let mut document = job.document.clone();
        document.dedup_key.push_str(name);
        edit(&mut document);
        preserved.push(seed(
            "loupist-a",
            &job.world_record_id,
            &job.world_revision_id,
            &document,
            status,
        ));
    }
    let (other_world, other_revision) = world(&store, "loupist-b");
    preserved.push(seed(
        "loupist-b",
        &other_world,
        &other_revision,
        &job.document,
        JOB_PAUSED,
    ));
    settings.quarantined_generations.push("gen_locked".into());
    assert_eq!(
        store
            .transact(|write| resume_processing(write.tx, &mut settings, "loupist-a"))
            .unwrap(),
        1
    );
    assert_eq!(
        store.graph_job("loupist-a", &job.job_id).unwrap().status,
        JOB_QUEUED
    );
    for expected in preserved {
        assert_eq!(
            store
                .graph_job(&expected.loupist_id, &expected.job_id)
                .unwrap(),
            expected
        );
    }
}

#[test]
fn publication_cites_one_current_revision_per_source() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let loupist = "loupist-a";
    let source = source_module(&store, loupist);
    let (span_one, source_revision) =
        retain(&store, loupist, &source, None, b"Ada directed the engine.");
    let (world_module, revision) = world(&store, loupist);
    let job = add(
        &store,
        &settings,
        loupist,
        &world_module,
        &revision,
        &source,
        &source_revision,
        &span_one,
    );
    // The source changes after the job froze its input.
    let (span_two, source_head) = retain(
        &store,
        loupist,
        &source,
        Some(source_revision),
        b"Ada left the engine.",
    );
    let published = publish(
        &store,
        &mut settings,
        &job,
        &world_artifact(&[&span_one, &span_two]),
        T + 100,
    )
    .unwrap();
    let sealed = store
        .get_revision(
            loupist,
            published.document.sealed_revision_id.as_deref().unwrap(),
        )
        .unwrap();
    let head_digest = store
        .get_revision(loupist, &source_head)
        .unwrap()
        .revision_digest;
    assert_eq!(sealed.dependencies.len(), 1);
    assert_eq!(sealed.dependencies[0].revision_digest, head_digest);
    let text = sealed.payload.to_string();
    assert!(
        text.contains(&span_one) && text.contains(&span_two),
        "{text}"
    );
}

#[test]
fn a_stale_generation_does_not_replace_a_newer_world_head() {
    let (_directory, store) = open();
    let settings = enabled();
    let loupist = "loupist-a";
    let job = queued(&store, &settings, loupist, b"stale note");
    let running = claim(&store, &settings, &job.job_id, T + 50);
    let newer = store
        .seal_world(crate::knowledge::SealWorld {
            loupist_id: loupist.to_string(),
            record_id: job.world_record_id.clone(),
            expected_revision_id: Some(job.world_revision_id.clone()),
            at_ms: T + 100,
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            dependencies: Vec::new(),
        })
        .unwrap();
    let artifact = "{}";
    let published = store.graph_publish_and_complete(
        &mut settings.clone(),
        &job.job_id,
        running.document.attempt_id.as_deref().unwrap(),
        artifact,
        &sha256(artifact.as_bytes()),
        T + 200,
        false,
    );
    assert_eq!(published.unwrap().status, JOB_RECONCILE);
    assert_eq!(
        head(&store, loupist, &job.world_record_id),
        newer.revision_id
    );
}

#[test]
fn unattempted_sources_rebase_to_the_latest_world_and_run_one_at_a_time() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let loupist = "loupist-a";
    let source = source_module(&store, loupist);
    let (span, source_revision) = retain(&store, loupist, &source, None, b"first report");
    let (world_module, revision) = world(&store, loupist);
    let first = add(
        &store,
        &settings,
        loupist,
        &world_module,
        &revision,
        &source,
        &source_revision,
        &span,
    );
    let (span_two, source_two) = retain(
        &store,
        loupist,
        &source,
        Some(source_revision),
        b"second report",
    );
    let second = add(
        &store,
        &settings,
        loupist,
        &world_module,
        &revision,
        &source,
        &source_two,
        &span_two,
    );
    let first_running = claim(&store, &settings, &first.job_id, T + 100);
    assert_eq!(first_running.status, JOB_RUNNING);
    assert_eq!(
        claim(&store, &settings, &second.job_id, T + 101).status,
        JOB_QUEUED
    );
    let artifact = r#"{"nodes":[],"claims":[]}"#;
    store
        .graph_publish_and_complete(
            &mut settings,
            &first.job_id,
            first_running.document.attempt_id.as_deref().unwrap(),
            artifact,
            &sha256(artifact.as_bytes()),
            T + 200,
            false,
        )
        .unwrap();
    let latest = head(&store, loupist, &world_module);
    assert_ne!(latest, revision);
    let second_running = claim(&store, &settings, &second.job_id, T + 300);
    assert_eq!(second_running.status, JOB_RUNNING);
    assert_eq!(second_running.world_revision_id, latest);
    assert_eq!(
        second_running.document.sealed_revision_id.as_deref(),
        Some(latest.as_str())
    );
}

#[test]
fn enabling_processing_backfills_saved_sources_and_deduplicates_paused_work() {
    let (_directory, store) = open();
    let loupist = "loupist-a";
    let source = source_module(&store, loupist);
    retain(
        &store,
        loupist,
        &source,
        None,
        b"Stored before a helper existed",
    );
    let backfill = |loupist: &str, settings: &GraphProcessingSettings, at: i64| {
        store
            .transact(|write| write.enqueue_existing_sources(loupist, settings, at))
            .unwrap()
    };
    assert!(backfill(loupist, &GraphProcessingSettings::default(), 20).is_empty());
    let settings = GraphProcessingSettings {
        paused: true,
        ..enabled()
    };
    let jobs = backfill(loupist, &settings, 30);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].status, JOB_PAUSED);
    assert!(backfill(loupist, &settings, 40).is_empty());
    assert_eq!(store.graph_jobs(loupist).unwrap().len(), 1);
    assert!(backfill("loupist-b", &settings, 50).is_empty());
}

#[test]
fn automatic_world_processing_keeps_pdf_bytes_and_uses_only_its_extracted_text() {
    let (_directory, store) = open();
    let loupist = "loupist-a";
    let source = source_module(&store, loupist);
    let bytes = b"%PDF-1.7 ASCII file bytes are not extracted document text";
    let mut request = RetainSource {
        at_ms: 10,
        title: "Original PDF".into(),
        source_class: SourceClass::UserFile,
        origin_locator: "fixture:original.pdf".into(),
        provider_identity: "local-file".into(),
        authorship: Authorship::User,
        ..source_request(loupist, &source, bytes)
    };
    if let Some(material) = request.material.as_mut() {
        material.media_type = "application/pdf".into();
    }
    let original = store.retain_source(request.clone()).unwrap();
    assert!(store
        .transact(|write| write.enqueue_source_world(loupist, &original, &enabled(), 20))
        .unwrap()
        .is_none());
    assert!(store.graph_jobs(loupist).unwrap().is_empty());
    let preserved = store
        .transact(|write| {
            load_revision_span(
                write.tx,
                write.blobs,
                loupist,
                &source,
                &original.revision_id,
                original.span_id.as_deref().unwrap(),
            )
        })
        .unwrap();
    assert_eq!(preserved.bytes, bytes);

    let text = b"The report says Ada described the engine.";
    request.expected_revision_id = Some(original.revision_id);
    request.source_id = Some(original.source_id);
    request.at_ms = 30;
    request.material = Some(RetainMaterial {
        media_type: "text/plain".into(),
        role: super::super::RepresentationRole::ExtractedText,
        document_id: "pdf-extracted".into(),
        parser_version: Some("fixture-parser-1".into()),
        parent_representation_id: original.representation_id,
        input_span_ids: vec![original.span_id.unwrap()],
        bytes: text.to_vec(),
        selector: Selector::ByteRange {
            start: 0,
            end: text.len() as u64,
        },
        context_note: "Extracted text of original PDF".into(),
    });
    let extracted = store.retain_source(request).unwrap();
    let job = store
        .transact(|write| write.enqueue_source_world(loupist, &extracted, &enabled(), 40))
        .unwrap()
        .unwrap();
    assert_eq!(job.document.body.as_bytes(), text);
    assert_eq!(
        job.document.source_binding.unwrap().span_id,
        extracted.span_id.unwrap()
    );
    assert_eq!(store.graph_jobs(loupist).unwrap().len(), 1);
}

#[test]
fn sealed_evidence_without_jobs_is_not_reextracted_but_unused_capture_is_queued() {
    let (_directory, store) = open();
    let loupist = "loupist-a";
    let source = source_module(&store, loupist);
    let (used, first) = retain(&store, loupist, &source, None, b"Ada described the engine.");
    let (unused, latest) = retain(
        &store,
        loupist,
        &source,
        Some(first),
        b"Another capture has not been extracted.",
    );
    let (world_id, world_revision) = world(&store, loupist);
    let (nodes, claims, annotations) =
        project_worker_artifact(&world_artifact(&[&used]), &[]).unwrap();
    let source_revision = store
        .transact(|write| super::super::revision::load_revision(write.tx, &latest))
        .unwrap();
    store
        .seal_world(super::super::SealWorld {
            loupist_id: loupist.into(),
            record_id: world_id,
            expected_revision_id: Some(world_revision),
            at_ms: T + 10,
            nodes,
            claims,
            annotations,
            dependencies: vec![super::super::EvidenceRevision {
                record_id: source,
                revision_digest: source_revision.revision_digest,
                role: super::super::DependencyRole::WorldSource,
            }],
        })
        .unwrap();
    let other_source = source_module(&store, loupist);
    let (other_unused, _) = retain(
        &store,
        loupist,
        &other_source,
        None,
        b"A separate source also needs extraction.",
    );
    let backfill = |at: i64| {
        store
            .transact(|write| write.enqueue_existing_sources(loupist, &enabled(), at))
            .unwrap()
    };
    let spans: std::collections::BTreeSet<_> = backfill(T + 20)
        .into_iter()
        .map(|job| job.document.source_binding.unwrap().span_id)
        .collect();
    assert_eq!(
        spans,
        std::collections::BTreeSet::from([unused, other_unused])
    );
    assert!(backfill(T + 30).is_empty());
}

#[test]
fn processed_chat_source_stamps_world_growth_and_a_map_source_does_not() {
    let loupist = "loupist-origin";
    let world_growth = |store: &KnowledgeStore| -> Vec<crate::knowledge::GrowthEvent> {
        store
            .growth_events(&crate::knowledge::GrowthEventsQuery {
                loupist_id: loupist.into(),
                since_ms: None,
                until_ms: None,
                world_revision_id: None,
                limit: Some(100),
                cursor: None,
                newest_first: None,
            })
            .unwrap()
            .events
            .into_iter()
            .filter(|event| event.kind == "entity_added" || event.kind == "claim_added")
            .collect()
    };

    let (_turn_dir, turn_store) = open();
    let mut settings = enabled();
    let saved = turn_store
        .transact(|write| {
            write.retain_new_source_with_origin(
                crate::knowledge::RetainNewSource {
                    origin: None,
                    loupist_id: loupist.into(),
                    at_ms: T,
                    title: "Turn note".into(),
                    source_class: SourceClass::UserFile,
                    origin_locator: "https://example.test/turn".into(),
                    provider_identity: "user".into(),
                    authorship: Authorship::User,
                    coverage: Coverage::IncludedFull,
                    origin_chat_id: Some("chat-a".into()),
                    request_ref: None,
                    declared_digest: None,
                    publication_time: None,
                    material: source_request(loupist, "", b"Ada directed the engine.").material,
                },
                "message-a",
                crate::knowledge::JobOrigin::Chat,
                None,
            )
        })
        .unwrap();
    let (world_id, revision) = world(&turn_store, loupist);
    let span = saved.span_id.clone().expect("span");
    let job = add(
        &turn_store,
        &settings,
        loupist,
        &world_id,
        &revision,
        &saved.record_id,
        &saved.revision_id,
        &span,
    );
    assert_eq!(job.document.origin_chat_id.as_deref(), Some("chat-a"));
    assert_eq!(job.document.origin_message_id.as_deref(), Some("message-a"));
    publish(
        &turn_store,
        &mut settings,
        &job,
        &world_artifact(&[&span]),
        T + 100,
    )
    .unwrap();
    let events = world_growth(&turn_store);
    assert!(events.iter().any(|event| event.kind == "entity_added"));
    assert!(events.iter().any(|event| event.kind == "claim_added"));
    assert!(events.iter().all(|event| {
        event.actor == "processing"
            && event.origin_chat_id.as_deref() == Some("chat-a")
            && event.origin_message_id.as_deref() == Some("message-a")
    }));

    let (_map_dir, map_store) = open();
    let mut settings = enabled();
    let source = source_module(&map_store, loupist);
    let (span, source_revision) =
        retain(&map_store, loupist, &source, None, b"Ada left the engine.");
    let (world_id, revision) = world(&map_store, loupist);
    let job = add(
        &map_store,
        &settings,
        loupist,
        &world_id,
        &revision,
        &source,
        &source_revision,
        &span,
    );
    assert!(job.document.origin_chat_id.is_none());
    publish(
        &map_store,
        &mut settings,
        &job,
        &world_artifact(&[&span]),
        T + 100,
    )
    .unwrap();
    let events = world_growth(&map_store);
    assert!(!events.is_empty());
    assert!(events
        .iter()
        .all(|event| event.origin_chat_id.is_none() && event.origin_message_id.is_none()));
}

#[test]
fn a_chunk_runs_once_its_earlier_chunk_can_no_longer_finish() {
    let (_directory, store) = open();
    let settings = enabled();
    let loupist = "loupist-a";
    let text = format!("{}\n\n{}", "A".repeat(7_000), "Tail of the note.");
    let first = queued(&store, &settings, loupist, text.as_bytes());
    let second = store
        .graph_jobs(loupist)
        .unwrap()
        .into_iter()
        .find(|job| job.job_id != first.job_id)
        .unwrap();
    assert_eq!(heads(&store), std::slice::from_ref(&first.job_id));
    store
        .transact(|write| {
            assert!(write_status(
                write.tx,
                &first.job_id,
                JOB_QUEUED,
                JOB_CANCELLED,
                &first.document
            )?);
            Ok(())
        })
        .unwrap();
    // The earlier chunk is only context; without it the rest of the Source still reaches the World.
    assert_eq!(heads(&store), std::slice::from_ref(&second.job_id));
}

/// Claim and record a paid attempt; returns its attempt id.
fn paid_attempt(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    job_id: &str,
    at_ms: i64,
) -> String {
    let running = claim(store, settings, job_id, at_ms);
    let attempt = running.document.attempt_id.clone().unwrap();
    store.graph_note_inference(job_id, &attempt).unwrap();
    attempt
}

#[test]
fn sleep_through_an_attempt_runs_it_again_before_the_one_retry() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let job = queued(&store, &settings, "loupist-a", b"sleepy note");
    let cut = Unpublished {
        uncertain: true,
        paid: true,
        suspended: true,
        ..Unpublished::default()
    };
    for expected in 1..=HOST_INTERRUPTION_RETRIES {
        let attempt = paid_attempt(&store, &settings, &job.job_id, T);
        let view = store
            .graph_finish_unpublished(&mut settings, &job.job_id, &attempt, cut, T)
            .unwrap();
        assert_eq!(view.status, JOB_QUEUED);
        assert_eq!(view.document.host_interruptions, expected);
        assert_eq!(view.document.interrupted_attempts, 0);
        assert!(!view.document.inference_attempted && !view.document.usage_uncertain);
    }
    // The host allowance is spent: the one retry, then quarantine.
    let attempt = paid_attempt(&store, &settings, &job.job_id, T);
    let view = store
        .graph_finish_unpublished(&mut settings, &job.job_id, &attempt, cut, T)
        .unwrap();
    assert_eq!(
        (view.status.as_str(), view.document.interrupted_attempts),
        (JOB_QUEUED, 1)
    );
    let attempt = paid_attempt(&store, &settings, &job.job_id, T);
    let view = store
        .graph_finish_unpublished(&mut settings, &job.job_id, &attempt, cut, T)
        .unwrap();
    assert_eq!(view.status, JOB_RECONCILE);
    assert!(settings
        .quarantined_generations
        .contains(&view.document.generation_id));
}

#[test]
fn a_failure_while_awake_keeps_the_one_retry_rule() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let job = queued(&store, &settings, "loupist-a", b"awake note");
    let failed = Unpublished {
        uncertain: true,
        paid: true,
        ..Unpublished::default()
    };
    let attempt = paid_attempt(&store, &settings, &job.job_id, T);
    let view = store
        .graph_finish_unpublished(&mut settings, &job.job_id, &attempt, failed, T)
        .unwrap();
    assert_eq!(
        (view.status.as_str(), view.document.interrupted_attempts),
        (JOB_QUEUED, 1)
    );
    assert_eq!(view.document.host_interruptions, 0);
    let attempt = paid_attempt(&store, &settings, &job.job_id, T);
    let view = store
        .graph_finish_unpublished(&mut settings, &job.job_id, &attempt, failed, T)
        .unwrap();
    assert_eq!(view.status, JOB_RECONCILE);
}

#[test]
fn a_paused_queue_keeps_an_unsent_attempt_paused() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let job = queued(&store, &settings, "loupist-a", b"unsent note");
    let attempt = paid_attempt(&store, &settings, &job.job_id, T);
    settings.paused = true;
    let view = store
        .graph_finish_unpublished(
            &mut settings,
            &job.job_id,
            &attempt,
            Unpublished::default(),
            T,
        )
        .unwrap();
    assert_eq!(view.status, JOB_PAUSED);
    assert_eq!(view.document.unsent_attempts, 1);
    assert!(!view.document.inference_attempted);
}

#[test]
fn a_row_saved_before_the_world_model_choice_reads_by_what_the_list_chose() {
    use WorldModelChoice::{Chosen, Recommended};
    let row = |model: Option<(&str, &str)>, level: &str| {
        let mut row = serde_json::to_value(enabled()).unwrap();
        let fields = row.as_object_mut().unwrap();
        fields.remove("worldModelChoice");
        fields.insert("awaitingDefaultModel".into(), json!(model.is_none()));
        fields.insert("helperProvider".into(), json!(model.map(|(p, _)| p)));
        fields.insert("helperModel".into(), json!(model.map(|(_, m)| m)));
        fields.insert(
            "helperModelProfileId".into(),
            json!(model.map(|(p, m)| format!("{p}/{m}"))),
        );
        fields.insert("thinkingLevel".into(), json!(level));
        row.to_string()
    };
    for (model, level, choice) in [
        // Waiting for its default model, or never given one.
        (None, "off", Recommended),
        // First choices of the earlier lists, and of this build's.
        (Some(("openai", "gpt-6-luna")), "high", Recommended),
        (Some(("anthropic", "claude-haiku-4-5")), "low", Recommended),
        (
            Some(("anthropic", "claude-haiku-5-5")),
            "medium",
            Recommended,
        ),
        (Some(("xai", "grok-4.3")), "medium", Recommended),
        (Some(("xai", "grok-4.7")), "medium", Recommended),
        (Some(("minimax", "MiniMax-M3")), "off", Recommended),
        // A model the lists never named, or a listed one at another effort.
        (Some(("anthropic", "claude-opus-5-5")), "low", Chosen),
        (Some(("openai", "gpt-6-luna")), "medium", Chosen),
    ] {
        let settings = parse_settings(&row(model, level)).unwrap();
        assert_eq!(settings.world_model_choice, choice, "{model:?} {level}");
        // Saved again, the row records its choice and drops the old marker.
        let saved = serde_json::to_value(&settings).unwrap();
        assert!(saved.get("awaitingDefaultModel").is_none());
        assert_eq!(saved["worldModelChoice"], json!(choice));
        assert_eq!(parse_settings(&saved.to_string()).unwrap(), settings);
    }
    // A recorded choice is read as recorded, whatever the model.
    let mut chosen = enabled();
    chosen.world_model_choice = Chosen;
    chosen.helper_provider = Some("openai".into());
    chosen.helper_model = Some("gpt-6-luna".into());
    chosen.thinking_level = "high".into();
    assert_eq!(
        parse_settings(&serde_json::to_string(&chosen).unwrap()).unwrap(),
        chosen
    );
    let mut unknown = serde_json::to_value(enabled()).unwrap();
    unknown["somethingElse"] = json!(true);
    assert!(parse_settings(&unknown.to_string()).is_err());
}

#[test]
fn the_request_allowance_defaults_to_new_limits_and_an_old_default_moves_while_frozen_spans_stay() {
    assert_eq!(
        GraphProcessingSettings::default().max_llm_calls,
        DEFAULT_LLM_CALLS
    );
    let legacy = |calls: u32| {
        let mut row = serde_json::to_value(enabled()).unwrap();
        let fields = row.as_object_mut().unwrap();
        fields.remove("worldModelChoice");
        fields.remove("allowanceVersion");
        fields.insert("awaitingDefaultModel".into(), json!(false));
        fields.insert("maxLlmCalls".into(), json!(calls));
        row.to_string()
    };
    // A row from before this version that still holds the old default moves.
    assert_eq!(
        parse_settings(&legacy(16)).unwrap().max_llm_calls,
        DEFAULT_LLM_CALLS
    );
    // Any other value was set by the user and stays.
    for calls in [1, 6, 24, 32, 64] {
        assert_eq!(parse_settings(&legacy(calls)).unwrap().max_llm_calls, calls);
    }
    // A row saved by this version keeps what it holds, 16 included.
    let mut saved = enabled();
    saved.max_llm_calls = 16;
    assert_eq!(
        parse_settings(&serde_json::to_string(&saved).unwrap())
            .unwrap()
            .max_llm_calls,
        16
    );

    // A span queued under the old allowance keeps what it froze.
    let (_directory, store) = open();
    let job = queued(&store, &saved, "loupist-a", b"Acme builds chips.");
    assert_eq!(job.document.extraction.max_llm_calls, 16);
    let raw = |store: &KnowledgeStore| -> Value {
        let json: String = store
            .read(|read| {
                Ok(read.tx.query_row(
                    "SELECT data_json FROM app_settings WHERE id = 'world_processing:loupist-a'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        serde_json::from_str(&json).unwrap()
    };
    store
        .transact(|write| {
            write.tx.execute(
                "INSERT INTO app_settings (id, data_json) VALUES ('world_processing:loupist-a', ?1)
                 ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json",
                [legacy(16)],
            )?;
            Ok(())
        })
        .unwrap();
    let loaded = store
        .read(|read| load_settings(read.tx, "loupist-a"))
        .unwrap();
    assert_eq!(loaded.max_llm_calls, DEFAULT_LLM_CALLS);
    assert_eq!(
        claim(&store, &loaded, &job.job_id, T + 1)
            .document
            .extraction
            .max_llm_calls,
        16
    );
    // The next save records it.
    assert_eq!(raw(&store)["maxLlmCalls"], json!(16));
    store
        .transact(|write| store_settings(write.tx, "loupist-a", &loaded))
        .unwrap();
    let recorded = raw(&store);
    assert_eq!(recorded["maxLlmCalls"], json!(DEFAULT_LLM_CALLS));
    assert!(recorded.get("worldModelChoice").is_some());
}

#[test]
fn following_the_recommendation_never_changes_a_chosen_model() {
    let (_directory, store) = open();
    let model = |profile: &str| WorldModel {
        profile_id: profile.into(),
        provider: profile.split_once('/').unwrap().0.into(),
        model: profile.split_once('/').unwrap().1.into(),
        thinking_level: "high".into(),
        run_options: Default::default(),
    };
    let mut settings = enabled();
    settings.set_world_model(None);
    store
        .transact(|write| store_settings(write.tx, "loupist-a", &settings))
        .unwrap();
    let follow = |recommended: Option<WorldModel>| {
        store
            .transact(|write| {
                write.follow_recommended_world_model("loupist-a", recommended.as_ref(), T)
            })
            .unwrap()
    };
    let saved = || {
        store
            .read(|read| load_settings(read.tx, "loupist-a"))
            .unwrap()
    };
    assert!(follow(Some(model("openai/gpt-6-luna"))));
    assert_eq!(saved().world_model(), Some(model("openai/gpt-6-luna")));
    assert!(!follow(Some(model("openai/gpt-6-luna"))), "unchanged");
    assert!(follow(None));
    assert_eq!(saved().world_model(), None);
    let mut chosen = saved();
    chosen.world_model_choice = WorldModelChoice::Chosen;
    chosen.set_world_model(Some(&model("anthropic/claude-haiku-5-5")));
    store
        .transact(|write| store_settings(write.tx, "loupist-a", &chosen))
        .unwrap();
    assert!(!follow(Some(model("openai/gpt-6-luna"))));
    assert!(!follow(None));
    assert_eq!(saved(), chosen);
}

#[test]
fn a_saved_sixty_second_request_limit_is_preserved_and_the_cap_is_five_minutes() {
    let (_directory, store) = open();
    let mut settings = enabled();
    settings.timeout_ms = 60_000;
    store
        .transact(|write| {
            write.tx.execute(
                "INSERT INTO app_settings (id, data_json) VALUES ('world_processing:loupist-a', ?1)",
                [serde_json::to_string(&settings).unwrap()],
            )?;
            Ok(())
        })
        .unwrap();
    let loaded = store
        .read(|read| load_settings(read.tx, "loupist-a"))
        .unwrap();
    assert_eq!(loaded.timeout_ms, 60_000);
    settings.timeout_ms = MAX_TIMEOUT_MS;
    assert!(settings.validate().is_ok());
    settings.timeout_ms = MAX_TIMEOUT_MS + 1;
    assert!(settings.validate().is_err());
    // An attempt allows every model wave its full limit.
    assert!(attempt_budget_ms(MAX_TIMEOUT_MS) >= 5 * MAX_TIMEOUT_MS);
    assert_eq!(attempt_budget_ms(1_000), LOCAL_OPERATION_BUDGET_MS);
}

#[test]
fn a_queued_job_runs_under_the_saved_request_limit() {
    let (_directory, store) = open();
    let mut settings = enabled();
    settings.timeout_ms = 30_000;
    let job = queued(&store, &settings, "loupist-a", b"limit note");
    assert_eq!(job.document.extraction.timeout_ms, 30_000);
    settings.timeout_ms = 200_000;
    let running = claim(&store, &settings, &job.job_id, T);
    assert_eq!(running.document.extraction.timeout_ms, 200_000);
    assert_eq!(
        running.document.extraction.max_llm_calls,
        job.document.extraction.max_llm_calls
    );
}

#[test]
fn sources_the_current_chat_saved_come_before_an_older_backlog() {
    let (_directory, store) = open();
    let settings = enabled();
    let loupist = "loupist-a";
    let source = source_module(&store, loupist);
    let (world_module, revision) = world(&store, loupist);
    let mut jobs = Vec::new();
    let mut previous = None;
    for body in [b"backlog one".as_slice(), b"backlog two", b"chat source"] {
        let (span, source_revision) = retain(&store, loupist, &source, previous.clone(), body);
        jobs.push(add(
            &store,
            &settings,
            loupist,
            &world_module,
            &revision,
            &source,
            &source_revision,
            &span,
        ));
        previous = Some(source_revision);
    }
    store
        .transact(|write| {
            for (index, job) in jobs.iter().enumerate() {
                write.tx.execute(
                    "UPDATE knowledge_graph_outbox SET created_at_ms = ?1 WHERE job_id = ?2",
                    params![T + index as i64, job.job_id],
                )?;
            }
            Ok(())
        })
        .unwrap();
    // The newest Source came from the Chat the user is in.
    let mut chat = jobs[2].clone();
    chat.document.origin_chat_id = Some("chat-now".into());
    store
        .transact(|write| {
            assert!(write_status(
                write.tx,
                &chat.job_id,
                JOB_QUEUED,
                JOB_QUEUED,
                &chat.document
            )?);
            Ok(())
        })
        .unwrap();
    let head_with = |hot: &[String]| {
        store
            .read(|read| queued_loupist_heads(read.tx, hot))
            .unwrap()
            .into_iter()
            .map(|job| job.job_id)
            .collect::<Vec<_>>()
    };
    assert_eq!(head_with(&[]), [jobs[0].job_id.clone()]);
    assert_eq!(head_with(&["chat-now".to_string()]), [chat.job_id.clone()]);
    assert_eq!(
        head_with(&["chat-other".to_string()]),
        [jobs[0].job_id.clone()]
    );
}

#[test]
fn queued_sources_count_as_awaiting_the_world_until_their_job_settles() {
    let (_directory, store) = open();
    let mut settings = enabled();
    let job = queued(&store, &settings, "loupist-a", b"pending note");
    let source = job
        .document
        .source_binding
        .clone()
        .unwrap()
        .source_record_id;
    let awaiting = || {
        store
            .read(|read| sources_awaiting_world(read.tx, "loupist-a"))
            .unwrap()
    };
    assert!(awaiting().contains(&source));
    assert_eq!(store.read(|read| backlog(read.tx)).unwrap(), 1);
    let attempt = paid_attempt(&store, &settings, &job.job_id, T);
    assert!(awaiting().contains(&source), "a running job still awaits");
    store
        .graph_finish(
            &mut settings,
            &job.job_id,
            &attempt,
            JOB_FAILED_BEFORE,
            false,
            false,
            T,
        )
        .unwrap();
    // Its one retry, then quarantine: settled either way.
    let again = paid_attempt(&store, &settings, &job.job_id, T);
    store
        .graph_finish(
            &mut settings,
            &job.job_id,
            &again,
            JOB_FAILED_BEFORE,
            false,
            false,
            T,
        )
        .unwrap();
    assert!(
        !awaiting().contains(&source),
        "a settled job no longer awaits"
    );
    assert_eq!(store.read(|read| backlog(read.tx)).unwrap(), 0);
}

#[test]
fn source_enqueue_and_backfill_redrive_only_safe_terminal_chunks() {
    for backfill in [false, true] {
        for terminal in [JOB_FAILED_BEFORE, JOB_CANCELLED] {
            let (_directory, store) = open();
            let settings = enabled();
            let source = source_module(&store, "loupist-a");
            let retained = store
                .retain_source(source_request(
                    "loupist-a",
                    &source,
                    "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
                ))
                .unwrap();
            let first = store
                .transact(|write| write.enqueue_source_world("loupist-a", &retained, &settings, T))
                .unwrap()
                .unwrap();
            let original = store.graph_jobs("loupist-a").unwrap();
            assert_eq!(original.len(), 3);
            store
                .transact(|write| {
                    for (index, job) in original.iter().enumerate() {
                        let mut document = job.document.clone();
                        document.unsent_attempts = UNSENT_RETRIES;
                        // The last chunk has a paid/uncertain outcome; never replay it.
                        document.usage_uncertain = index == 2;
                        write_status(write.tx, &job.job_id, JOB_QUEUED, terminal, &document)?;
                    }
                    Ok(())
                })
                .unwrap();
            let rebuilt_generation = store
                .transact(|write| {
                    let rebuilt = reload_world(write.tx, write.blobs, "loupist-a", T + 50)?
                        .expect("World reload");
                    write_status(
                        write.tx,
                        &rebuilt.job_id,
                        JOB_QUEUED,
                        JOB_COMPLETED,
                        &rebuilt.document,
                    )?;
                    Ok(rebuilt.document.generation_id)
                })
                .unwrap();
            assert_ne!(rebuilt_generation, original[0].document.generation_id);
            let retried = store
                .transact(|write| {
                    if backfill {
                        write.enqueue_existing_sources("loupist-a", &settings, T + 100)
                    } else {
                        Ok(write
                            .enqueue_source_world("loupist-a", &retained, &settings, T + 100)?
                            .into_iter()
                            .collect())
                    }
                })
                .unwrap();
            assert_eq!(retried.len(), 1);
            assert_eq!(retried[0].job_id, first.job_id);
            assert_eq!(retried[0].status, JOB_QUEUED);
            assert_eq!(retried[0].document.generation_id, rebuilt_generation);
            let current: Vec<_> = store
                .graph_jobs("loupist-a")
                .unwrap()
                .into_iter()
                .filter(|job| job.document.episode_kind == EPISODE_SPAN)
                .collect();
            assert_eq!(current.len(), 3, "reuse the deduplication receipts");
            for (index, job) in current.iter().enumerate() {
                assert_eq!(job.status, if index == 2 { terminal } else { JOB_QUEUED });
                if index != 2 {
                    assert_eq!(job.document.unsent_attempts, 0);
                    assert_eq!(job.document.extraction, original[index].document.extraction);
                    assert_eq!(job.document.generation_id, rebuilt_generation);
                } else {
                    assert_eq!(
                        job.document.generation_id,
                        original[index].document.generation_id
                    );
                }
            }
            assert_eq!(
                claim(&store, &settings, &first.job_id, T + 200).status,
                JOB_RUNNING
            );
        }
    }
}

#[test]
fn saving_a_long_source_while_paused_pauses_every_chunk() {
    let (_directory, store) = open();
    let settings = GraphProcessingSettings {
        paused: true,
        ..enabled()
    };
    let source = source_module(&store, "loupist-a");
    let retained = store
        .retain_source(source_request(
            "loupist-a",
            &source,
            "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
        ))
        .unwrap();
    store
        .transact(|write| write.enqueue_source_world("loupist-a", &retained, &settings, T))
        .unwrap();
    let jobs = store.graph_jobs("loupist-a").unwrap();
    assert_eq!(jobs.len(), 3);
    assert!(jobs.iter().all(|job| job.status == JOB_PAUSED));
    let processed = store
        .read(|read| processed_sources(read.tx, "loupist-a", &BTreeSet::from([source.clone()])))
        .unwrap();
    assert_eq!(processed, BTreeSet::from([source]));
}

#[test]
fn an_underfunded_source_parks_every_chunk_without_blocking_another_source() {
    let (_dir, store) = open();
    let mut settings = enabled();
    settings.max_llm_calls = 1;
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
    );
    assert_eq!(
        claim(&store, &settings, &first.job_id, T).status,
        JOB_PAUSED
    );
    assert!(store
        .graph_jobs("loupist-a")
        .unwrap()
        .iter()
        .all(|job| job.status == JOB_PAUSED && !job.document.inference_attempted));
    settings.max_llm_calls = 16;
    let short_source = source_module(&store, "loupist-a");
    let (span, revision) = retain(&store, "loupist-a", &short_source, None, b"Other Source");
    let short = add(
        &store,
        &settings,
        "loupist-a",
        &first.world_record_id,
        &first.world_revision_id,
        &short_source,
        &revision,
        &span,
    );
    assert_eq!(heads(&store), std::slice::from_ref(&short.job_id));
    assert_eq!(
        claim(&store, &settings, &short.job_id, T + 1).status,
        JOB_RUNNING
    );
}

#[test]
fn parking_an_unfunded_queue_preserves_legacy_attempt_and_uncertainty_markers() {
    type Case = (&'static str, fn(&mut JobDocument));
    let cases: &[Case] = &[
        ("mutation", |doc| doc.mutation_sent = true),
        ("inference", |doc| doc.inference_attempted = true),
        ("uncertain", |doc| doc.usage_uncertain = true),
        ("attempt", |doc| doc.attempt_id = Some(mint_id("atm"))),
        ("lease", |doc| doc.lease_expires_at_ms = Some(T + 100)),
    ];
    for (name, mark) in cases {
        for previous_status in [None, Some(JOB_QUEUED), Some(JOB_COMPLETED)] {
            let (_dir, store) = open();
            let settings = GraphProcessingSettings {
                max_llm_calls: if previous_status == Some(JOB_COMPLETED) {
                    4
                } else {
                    1
                },
                ..enabled()
            };
            let body = if previous_status.is_some() {
                "A".repeat(EPISODE_CHUNK_CHARS * 2)
            } else {
                name.to_string()
            };
            let first = queued(&store, &settings, "loupist-a", body.as_bytes());
            let target = if previous_status.is_some() {
                store
                    .graph_jobs("loupist-a")
                    .unwrap()
                    .into_iter()
                    .find(|job| job.job_id != first.job_id)
                    .unwrap()
            } else {
                first.clone()
            };
            let mut document = target.document.clone();
            mark(&mut document);
            store
                .transact(|write| {
                    write_status(write.tx, &target.job_id, JOB_QUEUED, JOB_QUEUED, &document)?;
                    if previous_status == Some(JOB_COMPLETED) {
                        write_status(
                            write.tx,
                            &first.job_id,
                            JOB_QUEUED,
                            JOB_COMPLETED,
                            &first.document,
                        )?;
                    }
                    Ok(())
                })
                .unwrap();
            let claim_id = if previous_status == Some(JOB_COMPLETED) {
                &target.job_id
            } else {
                &first.job_id
            };
            claim(&store, &settings, claim_id, T + 1);
            let observed = store.graph_job("loupist-a", &target.job_id).unwrap();
            assert_eq!(
                observed.status, JOB_QUEUED,
                "{name}, previous={previous_status:?}"
            );
            assert_eq!(
                observed.document, document,
                "{name}, previous={previous_status:?}"
            );
        }
    }
}

#[test]
fn a_spent_legacy_slice_cannot_borrow_a_completed_slices_unknown_allowance() {
    type Case = (&'static str, fn(&mut JobDocument));
    let cases: &[Case] = &[
        ("retry", |doc| doc.interrupted_attempts = 1),
        ("host interruption", |doc| doc.host_interruptions = 1),
        ("unsent attempt", |doc| doc.unsent_attempts = 1),
    ];
    for (name, mark) in cases {
        let (_dir, store) = open();
        let settings = GraphProcessingSettings {
            max_llm_calls: 17,
            ..enabled()
        };
        let first = queued(
            &store,
            &settings,
            "loupist-a",
            "A".repeat(EPISODE_CHUNK_CHARS * 2).as_bytes(),
        );
        let second = store
            .graph_jobs("loupist-a")
            .unwrap()
            .into_iter()
            .find(|job| job.job_id != first.job_id)
            .unwrap();
        // Old slices were [9, 8]. A completed receipt's 9 may already have
        // been spent, and the second slice has used its 8 in an earlier attempt.
        store
            .transact(|write| {
                let mut document = first.document.clone();
                document.extraction.max_llm_calls = 9;
                document.inference_attempted = true;
                write_status(
                    write.tx,
                    &first.job_id,
                    JOB_QUEUED,
                    JOB_COMPLETED,
                    &document,
                )?;
                let mut document = second.document.clone();
                mark(&mut document);
                write_status(write.tx, &second.job_id, JOB_QUEUED, JOB_QUEUED, &document)?;
                Ok(())
            })
            .unwrap();
        let observed = claim(&store, &settings, &second.job_id, T + 1);
        assert_eq!(observed.status, JOB_PAUSED, "{name}");
        assert_eq!(observed.document.extraction.max_llm_calls, 0, "{name}");
        assert_eq!(
            store
                .graph_job("loupist-a", &first.job_id)
                .unwrap()
                .document
                .extraction
                .max_llm_calls,
            9,
            "old paid credit must stay untouched"
        );
    }
}

#[test]
fn explicit_source_retry_funds_one_span_and_its_tail_once_per_action() {
    let (directory, store) = open();
    let mut settings = enabled();
    settings.max_llm_calls = 2;
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
    );
    let source = first
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let running = claim(&store, &settings, &first.job_id, T);
    let old_attempt = running.document.attempt_id.as_deref().unwrap();
    store
        .transact(|write| {
            reserve_model_call(write.tx, &first.job_id, old_attempt)?;
            reserve_model_call(write.tx, &first.job_id, old_attempt)?;
            pause_exhausted_attempt(write.tx, &first.job_id, old_attempt, false, T + 1)
        })
        .unwrap();
    settings.max_llm_calls = 8;
    let resumed = store
        .transact(|write| resume_processing(write.tx, &mut settings, "loupist-a"))
        .unwrap();
    // Global resume neither funds the head nor requeues a blocked tail.
    assert_eq!(resumed, 0);
    assert!(store
        .graph_jobs("loupist-a")
        .unwrap()
        .iter()
        .all(|job| job.status == JOB_PAUSED));
    assert_eq!(
        store.graph_job("loupist-a", &first.job_id).unwrap().status,
        JOB_PAUSED
    );
    let retried = store
        .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
        .unwrap();
    assert_eq!(retried.status, JOB_QUEUED);
    assert!(retried.document.user_attempt);
    assert_eq!(retried.document.origin, JobOrigin::Chat);
    assert_eq!(retried.document.extraction.max_llm_calls, 8);
    let jobs = store.graph_jobs("loupist-a").unwrap();
    assert_eq!(
        jobs.iter()
            .map(|job| job.document.extraction.max_llm_calls)
            .sum::<u32>(),
        8
    );
    assert!(store
        .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
        .is_err());
    assert!(store
        .transact(|write| reserve_model_call(write.tx, &first.job_id, old_attempt))
        .is_err());
    let running = claim(&store, &settings, &first.job_id, T + 2);
    let attempt = running.document.attempt_id.as_deref().unwrap();
    assert_ne!(attempt, old_attempt);
    store
        .transact(|write| {
            for _ in 0..8 {
                reserve_model_call(write.tx, &first.job_id, attempt)?;
            }
            pause_exhausted_attempt(write.tx, &first.job_id, attempt, false, T + 3)
        })
        .unwrap();
    drop(store);
    let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
    assert_eq!(
        store
            .graph_job("loupist-a", &first.job_id)
            .unwrap()
            .document
            .extraction
            .max_llm_calls,
        0
    );
    assert_eq!(
        store.graph_job("loupist-a", &first.job_id).unwrap().status,
        JOB_PAUSED
    );
}

/// The tester's Amazon Q3 2026 release in Loupist 0.1.5: its first chunk was
/// retired after two World setting changes, the second ran out of the calls it
/// inherited, and the third was left unfunded. Try again was shown and refused.
#[test]
fn try_again_funds_the_tail_behind_a_retired_chunk_and_leaves_that_chunk_as_it_ended() {
    let (_directory, store) = open();
    let settings = enabled();
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
    );
    let source = first
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let chain = |jobs: &[GraphJobView]| {
        let mut ordered = vec![jobs
            .iter()
            .find(|job| job.document.previous_episode_key.is_none())
            .unwrap()
            .clone()];
        while let Some(next) = jobs.iter().find(|job| {
            job.document.previous_episode_key.as_ref()
                == Some(&ordered.last().unwrap().document.episode_key)
        }) {
            ordered.push(next.clone());
        }
        ordered
    };
    let chunks = chain(&store.graph_jobs("loupist-a").unwrap());
    assert_eq!(chunks.len(), 3);
    // As stored: recovery moved the tail to a new generation.
    let shape: [(&str, bool, u8, Option<&str>); 3] = [
        (JOB_RECONCILED, true, 1, None),
        (JOB_PAUSED, true, 0, Some("gen_recovered")),
        (JOB_PAUSED, false, 0, Some("gen_recovered")),
    ];
    store
        .transact(|write| {
            for (job, (status, attempted, interrupted, generation)) in chunks.iter().zip(shape) {
                let mut document = job.document.clone();
                document.extraction.max_llm_calls = 0;
                document.inference_attempted = attempted;
                document.interrupted_attempts = interrupted;
                if let Some(generation) = generation {
                    document.generation_id = generation.into();
                }
                write_status(write.tx, &job.job_id, JOB_QUEUED, status, &document)?;
            }
            Ok(())
        })
        .unwrap();
    let retired = store.graph_job("loupist-a", &chunks[0].job_id).unwrap();

    let retried = store
        .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
        .unwrap();
    assert_eq!(retried.job_id, chunks[1].job_id);
    assert_eq!(retried.status, JOB_QUEUED);
    assert_eq!(
        retried.document.extraction.max_llm_calls,
        settings.max_llm_calls
    );
    assert!(!retried.document.inference_attempted);
    let tail = store.graph_job("loupist-a", &chunks[2].job_id).unwrap();
    assert_eq!(
        (tail.status.as_str(), tail.document.extraction.max_llm_calls),
        (JOB_QUEUED, 0)
    );
    // The retired chunk keeps its spent calls and never runs again.
    assert_eq!(
        store.graph_job("loupist-a", &chunks[0].job_id).unwrap(),
        retired
    );
    // Repeating the action while the tail waits funds nothing more.
    let after = store.graph_jobs("loupist-a").unwrap();
    assert!(store
        .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
        .is_err());
    assert_eq!(store.graph_jobs("loupist-a").unwrap(), after);
    // Its own claim takes the fresh allowance; the retired chunk gives it nothing.
    let running = claim(&store, &settings, &chunks[1].job_id, T);
    assert_eq!(running.status, JOB_RUNNING);
    assert_eq!(
        running.document.extraction.max_llm_calls,
        settings.max_llm_calls
    );
}

#[test]
fn source_retry_refuses_unsafe_and_unrelated_work() {
    type Edit = fn(&mut JobDocument, &mut GraphProcessingSettings);
    let cases: &[(&str, &str, Edit)] = &[
        ("running", JOB_RUNNING, |_, _| {}),
        ("queued", JOB_QUEUED, |_, _| {}),
        ("uncertain", JOB_PAUSED, |doc, _| doc.usage_uncertain = true),
        ("mutation", JOB_PAUSED, |doc, _| doc.mutation_sent = true),
        ("lease", JOB_PAUSED, |doc, _| {
            doc.lease_expires_at_ms = Some(T)
        }),
        ("attempt", JOB_PAUSED, |doc, _| {
            doc.attempt_id = Some("old".into())
        }),
        ("funded", JOB_PAUSED, |doc, _| {
            doc.extraction.max_llm_calls = 8
        }),
        ("stale source", JOB_PAUSED, |doc, _| {
            doc.source_binding.as_mut().unwrap().source_revision_id = "stale".into()
        }),
        ("quarantined", JOB_PAUSED, |doc, settings| {
            settings
                .quarantined_generations
                .push(doc.generation_id.clone())
        }),
        ("user pause", JOB_PAUSED, |_, settings| {
            settings.paused = true
        }),
        ("off", JOB_PAUSED, |_, settings| {
            settings.enrichment_enabled = false
        }),
        ("too small", JOB_PAUSED, |_, settings| {
            settings.max_llm_calls = 1
        }),
        ("reconcile", JOB_RECONCILE, |_, _| {}),
        ("completed", JOB_COMPLETED, |_, _| {}),
        ("cancelled", JOB_CANCELLED, |_, _| {}),
    ];
    for (name, status, edit) in cases {
        let (_directory, store) = open();
        let mut settings = enabled();
        let job = queued(&store, &settings, "loupist-a", b"Stopped source");
        let source = job
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .source_record_id
            .clone();
        let mut document = job.document.clone();
        document.extraction.max_llm_calls = 0;
        edit(&mut document, &mut settings);
        store
            .transact(|write| write_status(write.tx, &job.job_id, JOB_QUEUED, status, &document))
            .unwrap();
        let before = store.graph_job("loupist-a", &job.job_id).unwrap();
        assert!(
            store
                .transact(|write| retry_source_processing(
                    write.tx,
                    &settings,
                    "loupist-a",
                    &source
                ))
                .is_err(),
            "{name}"
        );
        assert!(
            store
                .transact(|write| retry_source_processing(
                    write.tx,
                    &settings,
                    "loupist-b",
                    &source
                ))
                .is_err(),
            "{name}"
        );
        assert_eq!(
            store.graph_job("loupist-a", &job.job_id).unwrap(),
            before,
            "{name}"
        );
    }
}

#[test]
fn a_user_pause_resumes_the_funded_span_and_its_unfunded_followers_without_refilling() {
    let (_directory, store) = open();
    let mut settings = enabled();
    settings.max_llm_calls = 6;
    queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 3).as_bytes(),
    );
    let count = store.graph_jobs("loupist-a").unwrap().len() as u32;
    assert_eq!(
        store
            .transact(|write| pause_processing(write.tx, &mut settings, "loupist-a"))
            .unwrap(),
        count
    );
    settings.max_llm_calls = 16;
    assert_eq!(
        store
            .transact(|write| resume_processing(write.tx, &mut settings, "loupist-a"))
            .unwrap(),
        count
    );
    let jobs = store.graph_jobs("loupist-a").unwrap();
    assert!(jobs.iter().all(|job| job.status == JOB_QUEUED));
    assert_eq!(
        jobs.iter()
            .map(|job| job.document.extraction.max_llm_calls)
            .sum::<u32>(),
        6
    );
}

#[test]
fn a_malformed_reply_parks_the_next_chunk_and_keeps_its_calls() {
    let (_directory, store) = open();
    let settings = enabled();
    let first = queued(
        &store,
        &settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 2).as_bytes(),
    );
    let second = store
        .graph_jobs("loupist-a")
        .unwrap()
        .into_iter()
        .find(|job| job.job_id != first.job_id)
        .unwrap();
    assert_eq!(second.document.extraction.max_llm_calls, 0);
    let running = claim(&store, &settings, &first.job_id, T);
    let attempt = running.document.attempt_id.clone().unwrap();
    let kept = running.document.extraction.max_llm_calls;
    assert!(kept >= 2);
    store
        .transact(|write| {
            fail_model_output(write.tx, &first.job_id, &attempt, "invalid_json", T + 1)
        })
        .unwrap();
    let failed = store.graph_job("loupist-a", &first.job_id).unwrap();
    assert_eq!(failed.status, JOB_FAILED_EXTRACTION);
    assert_eq!(failed.document.extraction.max_llm_calls, kept);
    let parked = store.graph_job("loupist-a", &second.job_id).unwrap();
    assert_eq!(parked.status, JOB_PAUSED);
    assert_eq!(parked.document.extraction.max_llm_calls, 0);
    store
        .transact(|write| {
            write_status(
                write.tx,
                &second.job_id,
                JOB_PAUSED,
                JOB_QUEUED,
                &parked.document,
            )
        })
        .unwrap();
    assert!(!heads(&store).iter().any(|id| id == &second.job_id));
    let claimed = claim(&store, &settings, &second.job_id, T + 2);
    assert_ne!(claimed.status, JOB_RUNNING);
    assert_eq!(claimed.document.extraction.max_llm_calls, 0);
    assert_eq!(
        store
            .graph_job("loupist-a", &first.job_id)
            .unwrap()
            .document
            .extraction
            .max_llm_calls,
        kept
    );
    let source = failed
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let retried = store
        .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
        .unwrap();
    assert_eq!(retried.job_id, first.job_id);
    assert_eq!(retried.status, JOB_QUEUED);
}

#[test]
fn model_output_stops_are_failed_extraction_and_only_retryable_stops_run_again() {
    let settings = enabled();
    for kind in [
        "invalid_json",
        "schema_mismatch",
        "incomplete_response",
        "output_size",
        "content_type",
    ] {
        let (_directory, store) = open();
        let job = queued(&store, &settings, "loupist-a", b"Notes about Acme");
        let running = claim(&store, &settings, &job.job_id, T);
        let attempt = running.document.attempt_id.clone().unwrap();
        let span = running
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .span_id
            .clone();
        let attempts_before = running.document.interrupted_attempts;
        store
            .transact(|write| {
                reserve_model_call(write.tx, &job.job_id, &attempt)?;
                fail_model_output(write.tx, &job.job_id, &attempt, kind, T + 1)
            })
            .unwrap();
        let failed = store.graph_job("loupist-a", &job.job_id).unwrap();
        assert_eq!(failed.status, JOB_FAILED_EXTRACTION, "{kind}");
        assert_ne!(failed.status, JOB_RECONCILE, "{kind}");
        assert_ne!(failed.status, JOB_RECONCILED, "{kind}");
        assert_eq!(
            failed.failure.as_ref().map(|failure| failure.kind),
            JobFailureKind::model_output(kind),
            "{kind}"
        );
        assert_eq!(failed.retryable, Some(true), "{kind}");
        assert!(
            failed.document.interrupted_attempts >= attempts_before,
            "{kind}"
        );
        assert_eq!(
            failed.document.source_binding.as_ref().unwrap().span_id,
            span,
            "{kind}"
        );
        assert!(store
            .read(|read| load_settings(read.tx, "loupist-a"))
            .unwrap()
            .quarantined_generations
            .is_empty());
        let source = failed
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .source_record_id
            .clone();
        let sealed = failed.document.sealed_revision_id.clone();
        let retried = store
            .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
            .unwrap();
        assert_eq!(retried.status, JOB_QUEUED, "{kind}");
        assert!(retried.document.failure.is_none(), "{kind}");
        assert_eq!(retried.document.sealed_revision_id, sealed, "{kind}");
        assert_eq!(
            retried.document.source_binding.as_ref().unwrap().span_id,
            span,
            "{kind}"
        );
        assert!(store
            .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
            .is_err());
        let parked = store.graph_job("loupist-a", &job.job_id).unwrap();
        assert_eq!(parked.status, JOB_QUEUED, "{kind}");
        assert_eq!(parked.document.sealed_revision_id, sealed, "{kind}");
    }

    // Statuses Try again accepts, and statuses it leaves untouched.
    let accepted = [
        (JOB_PAUSED, true),
        (JOB_FAILED_EXTRACTION, false),
        (JOB_FAILED_BEFORE, false),
    ];
    for (status, exhaust) in accepted {
        let (_directory, store) = open();
        let settings = enabled();
        let job = queued(&store, &settings, "loupist-a", b"Stopped source");
        let source = job
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .source_record_id
            .clone();
        let span = job
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .span_id
            .clone();
        let mut document = job.document.clone();
        if exhaust {
            document.extraction.max_llm_calls = 0;
        }
        if status == JOB_FAILED_EXTRACTION {
            document.failure = Some(JobFailure {
                kind: JobFailureKind::InvalidJson,
                at_ms: T,
            });
            document.inference_attempted = true;
        }
        store
            .transact(|write| write_status(write.tx, &job.job_id, JOB_QUEUED, status, &document))
            .unwrap();
        let view = store.graph_job("loupist-a", &job.job_id).unwrap();
        assert_eq!(view.retryable, Some(true), "{status}");
        let retried = store
            .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
            .unwrap();
        assert_eq!(retried.status, JOB_QUEUED, "{status}");
        assert_eq!(
            retried.document.source_binding.as_ref().unwrap().span_id,
            span,
            "{status}"
        );
        assert_eq!(
            retried.document.extraction.max_llm_calls, settings.max_llm_calls,
            "{status}"
        );
    }
    for status in [
        JOB_RUNNING,
        JOB_QUEUED,
        JOB_COMPLETED,
        JOB_RECONCILE,
        JOB_RECONCILED,
        JOB_CANCELLED,
        JOB_PRICE_DATA,
    ] {
        let (_directory, store) = open();
        let settings = enabled();
        let job = queued(&store, &settings, "loupist-a", b"Stopped source");
        let source = job
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .source_record_id
            .clone();
        let mut document = job.document.clone();
        document.extraction.max_llm_calls = 0;
        store
            .transact(|write| write_status(write.tx, &job.job_id, JOB_QUEUED, status, &document))
            .unwrap();
        let before = store.graph_job("loupist-a", &job.job_id).unwrap();
        assert_eq!(before.retryable, None, "{status}");
        assert!(store
            .transact(|write| retry_source_processing(write.tx, &settings, "loupist-a", &source))
            .is_err());
        assert_eq!(store.graph_job("loupist-a", &job.job_id).unwrap(), before);
    }
}

#[test]
fn legacy_source_limits_upgrade_independently_without_unpausing_or_refunding_spent_calls() {
    for (llm, embeddings, pause) in [
        (32, 9, false),
        (7, 64, false),
        (32, 64, true),
        (7, 9, false),
    ] {
        let (_dir, store) = open();
        let mut settings = enabled();
        settings.max_llm_calls = llm;
        settings.max_embedding_calls = embeddings;
        let job = queued(&store, &settings, "loupist-a", b"Retained filing.");
        settings.paused = pause;
        store.transact(|w| {
            store_settings(w.tx, "loupist-a", &settings)?;
            w.tx.execute("UPDATE app_settings SET data_json=json_remove(data_json,'$.allowanceVersion') WHERE id='world_processing:loupist-a'", [])?;
            // The old head spent its model calls. Its local share remains available.
            w.tx.execute("UPDATE knowledge_graph_outbox SET status='paused_budget', payload_json=json_set(
                json_remove(payload_json,'$.sourceAllowanceVersion'), '$.extraction.maxLlmCalls',0,
                '$.inferenceAttempted',json('true')) WHERE job_id=?1", [&job.job_id])?;
            recover_interrupted(w.tx)?;
            let saved = load_settings(w.tx, "loupist-a")?;
            let after = get_job(w.tx, "loupist-a", &job.job_id)?;
            let upgraded = llm == PREVIOUS_LLM_CALLS;
            assert_eq!(saved.paused, pause);
            assert_eq!(after.status, if upgraded && !pause { JOB_QUEUED } else { JOB_PAUSED });
            assert_eq!(after.document.extraction.max_llm_calls, if upgraded { DEFAULT_LLM_CALLS - llm } else { 0 });
            assert_eq!(after.document.extraction.max_embedding_calls, if embeddings == PREVIOUS_EMBEDDING_BATCHES { DEFAULT_EMBEDDING_BATCHES } else { embeddings });
            assert_eq!(saved.max_llm_calls, if upgraded { DEFAULT_LLM_CALLS } else { llm });
            assert_eq!(saved.max_embedding_calls, after.document.extraction.max_embedding_calls);
            recover_interrupted(w.tx)?;
            assert_eq!(after, get_job(w.tx, "loupist-a", &job.job_id)?);
            Ok(())
        }).unwrap();
    }
    // A post-upgrade save at the exact former defaults is an explicit limit.
    let mut current = enabled();
    current.max_llm_calls = PREVIOUS_LLM_CALLS;
    current.max_embedding_calls = PREVIOUS_EMBEDDING_BATCHES;
    assert_eq!(
        parse_settings(&serde_json::to_string(&current).unwrap()).unwrap(),
        current
    );
}

#[test]
fn source_status_job_ignores_superseded_cancellations_and_stale_revisions() {
    let (_dir, store) = open();
    let settings = enabled();
    let head = queued(&store, &settings, "loupist-a", b"Head revision.");
    let record_id = head
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    store
        .transact(|w| {
            // Complete the head job; `queued()` already populated `knowledge_record_heads`.
            w.tx.execute(
                "UPDATE knowledge_graph_outbox SET status = 'completed', created_at_ms = 200 WHERE job_id = ?1",
                params![&head.job_id],
            )?;
            // Older superseded cancellation for the same episode must not mask completion.
            let mut old_ep = head.document.clone();
            old_ep.episode_key = head.document.episode_key.clone();
            w.tx.execute(
                "INSERT INTO knowledge_graph_outbox (job_id, loupist_id, world_record_id, world_revision_id, status, payload_json, payload_digest, created_at_ms)
                 VALUES ('job-old-cancel', 'loupist-a', ?1, ?2, 'cancelled_before_start', ?3, 'd1', 100)",
                params![&head.world_record_id, &head.world_revision_id, serde_json::to_string(&old_ep).unwrap()],
            )?;
            // Failed job from a stale revision must be excluded by knowledge_record_heads.
            let mut stale_rev = head.document.clone();
            stale_rev.episode_key = "ep-stale-rev".into();
            stale_rev.source_binding.as_mut().unwrap().source_revision_id = "rev-stale".into();
            w.tx.execute(
                "INSERT INTO knowledge_graph_outbox (job_id, loupist_id, world_record_id, world_revision_id, status, payload_json, payload_digest, created_at_ms)
                 VALUES ('job-stale-fail', 'loupist-a', ?1, ?2, 'failed_before_mutation', ?3, 'd2', 300)",
                params![&head.world_record_id, &head.world_revision_id, serde_json::to_string(&stale_rev).unwrap()],
            )?;
            let selected = source_status_job(w.tx, "loupist-a", &record_id)?.unwrap();
            assert_eq!(selected.job_id, head.job_id);
            assert_eq!(selected.status, "completed");
            Ok(())
        })
        .unwrap();
}

#[test]
fn source_processing_requires_current_revision_digest_when_falling_back_to_world_dependencies() {
    let (_dir, store) = open();
    let loupist = "loupist-a";
    let settings = enabled();
    store
        .transact(|write| {
            write.tx.execute(
                "INSERT OR REPLACE INTO app_settings (id, data_json) VALUES ('world_processing:loupist-a', ?1)",
                params![serde_json::to_string(&settings).unwrap()],
            )?;
            Ok(())
        })
        .unwrap();

    let source = source_module(&store, loupist);
    let (_span1, rev1) = retain(
        &store,
        loupist,
        &source,
        None,
        b"First source revision captured for the world.",
    );
    let (world_id, world_rev) = world(&store, loupist);
    let source_rev1 = store
        .transact(|write| super::super::revision::load_revision(write.tx, &rev1))
        .unwrap();
    store
        .seal_world(super::super::SealWorld {
            loupist_id: loupist.into(),
            record_id: world_id,
            expected_revision_id: Some(world_rev),
            at_ms: T + 10,
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            dependencies: vec![super::super::EvidenceRevision {
                record_id: source.clone(),
                revision_digest: source_rev1.revision_digest,
                role: super::super::DependencyRole::WorldSource,
            }],
        })
        .unwrap();

    let reflected = store
        .transact(|write| write.source_processing(loupist, &source))
        .unwrap();
    assert_eq!(reflected.status, "completed");

    // Advance the source head to a new revision without creating a new graph job.
    let (_span2, _rev2) = retain(
        &store,
        loupist,
        &source,
        Some(rev1),
        b"Second source revision with unextracted content.",
    );
    let stale = store
        .transact(|write| write.source_processing(loupist, &source))
        .unwrap();
    assert_eq!(stale.status, "saved");
}
