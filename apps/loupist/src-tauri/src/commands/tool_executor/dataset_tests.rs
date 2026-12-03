use super::*;
use crate::commands::tests::{chat, profile, seed_profile};
fn policy() -> ToolPolicy {
    ToolPolicy {
        loupist_id: "loupist-a".into(),
        session_id: "chat-a".into(),
        use_memory: false,
        propose_memory_updates: false,
        memory_proposal_budget: 0,
        as_of: None,
        display_currency: None,
    }
}
fn executor(temporary: &tempfile::TempDir) -> AppToolExecutor {
    let state = AppState::for_persistent_test(temporary.path().join("app"));
    for id in ["loupist-a", "loupist-b"] {
        let workspace = temporary.path().join(id);
        std::fs::create_dir_all(&workspace).unwrap();
        seed_profile(state.store.as_ref(), &profile(id, &workspace, 1));
    }
    state
        .store
        .create_chat(&chat("chat-a", "loupist-a", 1))
        .unwrap();
    AppToolExecutor {
        state,
        capture: Arc::new(ToolCapture::for_chat("assistant-dataset-test".into())),
        loupist_id: "loupist-a".into(),
        capability_ids: BTreeSet::new(),
    }
}

#[tokio::test]
async fn dataset_export_writes_owned_pinned_full_data_without_overwriting() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let rows = (0..6000)
        .map(|index| json!({"day": index, "value": format!("{}.{:02}", index, index % 100)}))
        .collect::<Vec<_>>();
    let payload = json!({"data":{"rows":rows}});
    let reference = executor
        .state
        .store
        .dataset_put(
            "loupist-a",
            "prices",
            &payload,
            json!({"as_of":"2025-12-31"}),
        )
        .unwrap();
    let foreign = executor
        .state
        .store
        .dataset_put("loupist-b", "foreign", &payload, json!({}))
        .unwrap();
    let call = json!({"dataset_id":reference.dataset_id,"revision":reference.revision,"pointer":"/data/rows","path":"exports/prices.csv","format":"csv","columns":["day","value"]});
    let result = executor
        .execute(&policy(), ToolMethod::DatasetExport, call.clone())
        .await
        .unwrap();
    // An export is an ordinary research file: never the Loupist's private
    // folder, git metadata, a Skill folder or a file loaded as instructions.
    for protected in [
        ".loupist/config.toml",
        ".loupist/skills/planted/SKILL.md",
        ".agents/skills/planted.md",
        ".git/hooks/post-checkout",
        "notes/.hidden/prices.csv",
        "AGENTS.md",
        "agents.override.md",
        "CLAUDE.md",
    ] {
        let mut refused = call.clone();
        refused["path"] = json!(protected);
        let error = executor
            .execute(&policy(), ToolMethod::DatasetExport, refused)
            .await
            .unwrap_err();
        assert!(
            matches!(&error, BrokerError::WithNext { source, .. } if matches!(**source, BrokerError::ProtectedPath)),
            "{protected}: {error:?}"
        );
        assert!(!temporary.path().join("loupist-a").join(protected).exists());
    }
    let exported = temporary.path().join("loupist-a/exports/prices.csv");
    let bytes = std::fs::read(&exported).unwrap();
    assert_eq!(String::from_utf8_lossy(&bytes).lines().count(), 6001);
    assert_eq!(result["content_sha256"], sha256(&bytes));
    let provenance: Value = serde_json::from_slice(
        &std::fs::read(
            temporary
                .path()
                .join("loupist-a/exports/prices.csv.provenance.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(provenance["dataset_ref"], json!(reference));
    assert_eq!(provenance["source_metadata"]["as_of"], "2025-12-31");

    let mut foreign_call = call.clone();
    foreign_call["dataset_id"] = json!(foreign.dataset_id);
    foreign_call["path"] = json!("foreign.csv");
    let mut traversal = call.clone();
    traversal["path"] = json!("../escape.csv");
    for refused in [call, foreign_call, traversal] {
        assert!(executor
            .execute(&policy(), ToolMethod::DatasetExport, refused)
            .await
            .is_err());
    }
    assert_eq!(std::fs::read(&exported).unwrap(), bytes);
    assert!(!temporary.path().join("loupist-a/foreign.csv").exists());
    assert!(!temporary.path().join("escape.csv").exists());
}

#[tokio::test]
async fn dataset_tools_cannot_read_or_export_private_python_replay_records() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let record = json!({"code":"print('private')", "ledger":{"entries":[{"value":42}]}});
    let reference = executor
        .state
        .store
        .dataset_put(
            "loupist-a",
            "private-replay",
            &record,
            json!({"origin":"python_replay", "chat_id":"chat-a"}),
        )
        .unwrap();
    let read = json!({"dataset_id":reference.dataset_id,"revision":reference.revision});
    let mut export = read.clone();
    export["path"] = json!("replay.json");
    export["format"] = json!("json");
    for (method, params) in [
        (ToolMethod::DatasetDescribe, read.clone()),
        (ToolMethod::DatasetQuery, read),
        (ToolMethod::DatasetExport, export),
    ] {
        let error = executor
            .execute(&policy(), method, params)
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("dataset revision"),
            "{method:?}: {error}"
        );
    }
    let workspace = temporary.path().join("loupist-a");
    assert!(!workspace.join("replay.json").exists());
    assert!(!workspace.join("replay.json.provenance.json").exists());
    assert!(executor.capture.evidence_refs.lock().await.is_empty());
    assert_eq!(
        executor
            .state
            .store
            .python_replay("loupist-a", &reference)
            .unwrap(),
        record
    );
}

#[tokio::test]
async fn dataset_reads_are_citable_saved_context_with_exact_slice_and_lineage() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let payload = json!({"data":{"rows":[{"year":2024,"value":10},{"year":2025,"value":20}]}});
    let reference = executor
        .state
        .store
        .dataset_put("loupist-a", "evidence-slice", &payload, json!({}))
        .unwrap();
    let mut original = payload;
    original["dataset_ref"] = json!(reference);
    let upstream = executor
        .capture
        .stage_run_result_with_delivery(
            "original",
            RunResultProducer {
                origin: RunResultOrigin::AcquiredOriginal,
                runtime_id: "native-finance".into(),
                tool_name: "dart_financials".into(),
                provider: Some("issuer".into()),
            },
            &json!({"symbol":"TEST"}),
            original,
            vec![],
            None,
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("original").await;
    let output = executor
        .execute(
            &policy(),
            ToolMethod::DatasetQuery,
            json!({"dataset_id":reference.dataset_id,"revision":reference.revision,
                "pointer":"/data/rows","offset":1,"limit":1,"columns":["year","value"]}),
        )
        .await
        .unwrap();
    let result_ref = output["result_ref"].as_str().unwrap();
    let captured = executor.capture.run_result(result_ref).await.unwrap();
    assert_eq!(captured.producer.origin, RunResultOrigin::SavedContext);
    assert_eq!(
        captured.upstream_result_refs,
        std::slice::from_ref(&upstream)
    );
    assert_eq!(captured.payload["rows"], json!([{"year":2025,"value":20}]));
    let receipt = executor
        .capture
        .evidence_refs
        .lock()
        .await
        .iter()
        .find(|item| item.id == evidence::evidence_id(result_ref))
        .cloned()
        .unwrap();
    assert_eq!(receipt.dataset_ref.as_ref(), Some(&reference));
    assert_eq!(
        receipt.upstream_evidence_ids,
        [evidence::evidence_id(&upstream)]
    );
    // The data was read in this reply, so its figures name that read's provider.
    assert_eq!(receipt.kind, crate::domain::ChatEvidenceKind::SavedContext);
    assert_eq!(receipt.provider.as_deref(), Some("issuer"));

    // A dataset no read of this reply fetched names no provider.
    let kept = executor
        .state
        .store
        .dataset_put(
            "loupist-a",
            "kept-slice",
            &json!({"data":{"rows":[{"year":2023,"value":5}]}}),
            json!({}),
        )
        .unwrap();
    let output = executor
        .execute(
            &policy(),
            ToolMethod::DatasetQuery,
            json!({"dataset_id":kept.dataset_id,"revision":kept.revision,
                "pointer":"/data/rows","offset":0,"limit":1,"columns":["year","value"]}),
        )
        .await
        .unwrap();
    let kept_ref = output["result_ref"].as_str().unwrap();
    let receipt = executor
        .capture
        .evidence_refs
        .lock()
        .await
        .iter()
        .find(|item| item.id == evidence::evidence_id(kept_ref))
        .cloned()
        .unwrap();
    assert!(receipt.upstream_evidence_ids.is_empty());
    assert_eq!(receipt.provider, None);
}

#[tokio::test]
async fn imported_local_results_are_revisioned_and_charts_keep_their_frozen_rows() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let workspace = temporary.path().join("loupist-a");
    let source = executor
        .state
        .store
        .dataset_put(
            "loupist-a",
            "source",
            &json!([{"year":2024,"value":10}]),
            json!({"as_of":"2025-12-31"}),
        )
        .unwrap();
    std::fs::write(
        workspace.join("output.json"),
        r#"[{"year":2024,"value":20},{"year":2025,"value":40}]"#,
    )
    .unwrap();
    let import = json!({"path":"output.json","input_refs":[{"name":"source","dataset_id":source.dataset_id,"revision":1}]});
    let result = executor
        .execute(&policy(), ToolMethod::DatasetImport, import.clone())
        .await
        .unwrap();
    let reference: crate::datasets::DatasetRef =
        serde_json::from_value(result["dataset_ref"].clone()).unwrap();
    let (_, _, metadata) = executor
        .state
        .store
        .dataset("loupist-a", &reference.dataset_id, 1)
        .unwrap();
    assert!(
        metadata.get("as_of").is_none(),
        "derived data does not inherit as_of"
    );
    assert_eq!(
        executor
            .capture
            .run_result(result["result_ref"].as_str().unwrap())
            .await
            .unwrap()
            .producer
            .origin,
        RunResultOrigin::Derived
    );
    executor.execute(&policy(), ToolMethod::ChartPublish, json!({
        "mode":"create", "title":"Local result", "dataset":{"from_dataset":{
            "dataset_id":reference.dataset_id,"revision":1,"rows_pointer":"",
            "columns":[{"id":"year","label":"Year","kind":"number","pointer":"/year"},{"id":"value","label":"Value","kind":"number","pointer":"/value"}]
        }},"view":{"kind":"bar","x":"year","y":["value"]}
    })).await.unwrap();
    let frozen = executor.capture.artifacts.lock().await[0].datasets[0]
        .rows
        .clone();
    assert_eq!(
        frozen,
        vec![vec![json!(2024), json!(20)], vec![json!(2025), json!(40)]]
    );

    std::fs::write(
        workspace.join("output.json"),
        "[{\"year\":2025,\"value\":99}]",
    )
    .unwrap();
    let updated = executor.dataset_import(import).unwrap();
    assert_eq!(updated["dataset_ref"]["dataset_id"], reference.dataset_id);
    assert_eq!(updated["dataset_ref"]["revision"], 2);
    assert_eq!(
        executor.capture.artifacts.lock().await[0].datasets[0].rows,
        frozen
    );
    let state = executor.state.clone();
    drop(executor);
    state.close_for_restart_test();
    let reopened = AppState::for_persistent_test(temporary.path().join("app"));
    assert_eq!(
        reopened
            .store
            .dataset("loupist-a", &reference.dataset_id, 2)
            .unwrap()
            .1,
        json!([{"year":2025,"value":99}])
    );
}

#[tokio::test]
async fn dataset_import_rejects_invalid_files_and_foreign_lineage_before_persistence() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let workspace = temporary.path().join("loupist-a");
    std::fs::write(workspace.join("good.json"), "[1,2]").unwrap();
    std::fs::write(workspace.join("bad.json"), "{broken").unwrap();
    std::fs::write(workspace.join("binary.json"), [0xff, 0xfe]).unwrap();
    let foreign = executor
        .state
        .store
        .dataset_put("loupist-b", "foreign", &json!([1]), json!({}))
        .unwrap();
    for request in [
        json!({"path":"../escape.json"}),
        json!({"path":"binary.json"}),
        json!({"path":".loupist/data.json"}),
        json!({"path":"bad.json"}),
        json!({"path":"good.json","expected_sha256":"0".repeat(64)}),
        json!({"path":"good.json","input_refs":[{"name":"foreign","dataset_id":foreign.dataset_id,"revision":1}]}),
        json!({"path":"good.json","loupist_id":"loupist-b"}),
    ] {
        assert!(executor
            .execute(&policy(), ToolMethod::DatasetImport, request)
            .await
            .is_err());
    }
    let oversized = std::fs::File::create(workspace.join("large.json")).unwrap();
    oversized
        .set_len(crate::datasets::MAX_DATASET_BYTES as u64 + 1)
        .unwrap();
    assert!(executor
        .dataset_import(json!({"path":"large.json"}))
        .is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(workspace.join("good.json"), workspace.join("link.json"))
            .unwrap();
        std::os::unix::fs::symlink(&workspace, workspace.join("linked-dir")).unwrap();
        for linked in ["link.json", "linked-dir/good.json"] {
            assert!(executor.dataset_import(json!({"path": linked})).is_err());
        }
    }
    let db = executor.state.store.lock_loupist("loupist-a").unwrap();
    let count: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM datasets WHERE loupist_id='loupist-a'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn exports_clean_widened_floats_without_changing_the_pinned_dataset() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let payload = json!([{"price":f64::from(225.3_f32),"precise":0.1 + 0.2,"integer":18446744073709551615_u64}]);
    let reference = executor
        .state
        .store
        .dataset_put("loupist-a", "float-export", &payload, json!({}))
        .unwrap();
    for format in ["json", "csv"] {
        executor.execute(&policy(), ToolMethod::DatasetExport, json!({"dataset_id":reference.dataset_id,"revision":reference.revision,"path":format!("exports/clean.{format}"),"format":format})).await.unwrap();
        let bytes = std::fs::read_to_string(
            temporary
                .path()
                .join(format!("loupist-a/exports/clean.{format}")),
        )
        .unwrap();
        assert!(bytes.contains("225.3"), "{bytes}");
        assert!(!bytes.contains("225.300003"), "{bytes}");
        assert!(bytes.contains("0.30000000000000004"), "{bytes}");
        assert!(bytes.contains("18446744073709551615"), "{bytes}");
    }
    let (saved, rows, _) = executor
        .state
        .store
        .dataset("loupist-a", &reference.dataset_id, reference.revision)
        .unwrap();
    assert_eq!(saved, reference);
    assert_eq!(rows, payload);
}

#[tokio::test]
async fn harness_contract_wide_dataset_turn_persists_late_citations() {
    exercise_wide_dataset_turn(None).await;
}

pub(crate) async fn exercise_wide_dataset_turn(python_cache: Option<&std::path::Path>) {
    let with_python = python_cache.is_some();
    let temporary = tempfile::tempdir().unwrap();
    let mut executor = executor(&temporary);
    #[cfg(unix)]
    if let Some(cache) = python_cache {
        executor =
            super::tests::python_executor_at(&executor.state, temporary.path(), "loupist-a", cache);
    }
    let assistant_id = "wide-reply";
    let mut capture = ToolCapture::for_chat(assistant_id.into());
    if with_python {
        capture.native = std::mem::take(&mut Arc::get_mut(&mut executor.capture).unwrap().native);
    }
    let delivered = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = Arc::clone(&delivered);
    capture.evidence_sink = Some(Arc::new(move |evidence, _| {
        observed.lock().unwrap().push(evidence.snapshot.id);
    }));
    executor.capture = Arc::new(capture);

    let rows = (0..74)
        .map(|offset| json!({"offset":offset,"value":1000 + offset}))
        .collect::<Vec<_>>();
    let dataset = executor
        .state
        .store
        .dataset_put(
            "loupist-a",
            "wide-fixture",
            &json!({"rows":rows}),
            json!({"trust":"numeric"}),
        )
        .unwrap();
    let upstream = executor
        .capture
        .stage_run_result_with_delivery(
            "original",
            RunResultProducer {
                origin: RunResultOrigin::AcquiredOriginal,
                runtime_id: "fixture".into(),
                tool_name: "fixture_acquire".into(),
                provider: Some("fixture".into()),
            },
            &json!({"symbol":"FIXTURE"}),
            json!({"dataset_ref":dataset,"rows":rows}),
            vec![],
            None,
        )
        .await
        .unwrap();
    executor.capture.commit_delivery("original").await;

    let socket = crate::broker::tool_broker_endpoint(temporary.path().join("wide.sock"));
    let mut broker_policy = policy();
    broker_policy.use_memory = with_python;
    let broker =
        crate::broker::start_tool_broker(socket.clone(), broker_policy, Arc::new(executor.clone()))
            .await
            .unwrap();
    let mut result_refs = BTreeSet::from([upstream.clone()]);
    let mut slices = Vec::new();
    for offset in 0..72 {
        let call_id = format!("slice-{offset}");
        let delivery = super::tests::broker_request_attributed(
            &socket, broker.token(), "dataset.query",
            json!({"dataset_id":dataset.dataset_id, "revision":dataset.revision, "pointer":"/rows", "offset":offset, "limit":1}),
            Some(&call_id),
        ).await;
        assert_eq!(delivery["ok"], true, "Slice {offset}: {delivery}");
        let output = &delivery["result"];
        let id = output["result_ref"].as_str().unwrap().to_owned();
        assert!(
            executor.capture.run_result(&id).await.is_some(),
            "Acknowledged slice must be retained"
        );
        assert!(result_refs.insert(id.clone()));
        assert_eq!(output["citation_url"], evidence::citation_url(&id));
        slices.push(id);
    }

    #[cfg(unix)]
    if with_python {
        let call_id = "python-slices";
        let delivery = super::tests::broker_request_attributed(
            &socket,
            broker.token(),
            "python.run",
            json!({"args":{"dataset_id":dataset.dataset_id,"revision":dataset.revision}, "code":r#"
import loupist
dataset = loupist.args
first, second = loupist.gather([("dataset", {**dataset, "pointer": "/rows/72"}),
                                ("dataset", {**dataset, "pointer": "/rows/73"})])
assert first == {"offset": 72, "value": 1072}
assert second == {"offset": 73, "value": 1073}
print(first["value"] + second["value"])
"#}),
            Some(call_id),
        )
        .await;
        assert_eq!(delivery["ok"], true, "{delivery}");
        let output = &delivery["result"];
        assert_eq!(output["status"], "completed", "{output}");
        assert_eq!(output["stdout"].as_str().unwrap().trim(), "2145");
        let parent = output["result_ref"].as_str().unwrap();
        assert!(result_refs.insert(parent.to_owned()));
        assert_eq!(output["citation_url"], evidence::citation_url(parent));
        let captured = executor.capture.run_result(parent).await.unwrap();
        assert_eq!(captured.producer.tool_name, "run_python");
        assert_eq!(captured.upstream_result_refs.len(), 2);
        let reads = output["reads"].as_array().unwrap();
        assert_eq!(reads.len(), 2);
        // The read ledger reports execution order. The parent retains a set of upstream receipts.
        let delivered_citations = reads
            .iter()
            .map(|read| read["citation_url"].as_str().unwrap().to_owned())
            .collect::<BTreeSet<_>>();
        let retained_citations = captured
            .upstream_result_refs
            .iter()
            .map(|id| evidence::citation_url(id))
            .collect::<BTreeSet<_>>();
        assert_eq!(delivered_citations, retained_citations);
        for id in captured.upstream_result_refs {
            assert!(result_refs.insert(id.clone()));
            let nested = executor.capture.run_result(&id).await.unwrap();
            assert_eq!(nested.producer.tool_name, "dataset_describe");
            assert_eq!(nested.payload["dataset_ref"], json!(dataset));
            assert_eq!(
                nested.upstream_result_refs.as_slice(),
                std::slice::from_ref(&upstream)
            );
        }
        let trace = executor.capture.tool_trace.snapshot();
        let python = trace
            .entries
            .iter()
            .find_map(|entry| entry.python.as_ref())
            .unwrap();
        assert_eq!(python.reads, 2);
        let replay = python
            .replay
            .as_ref()
            .expect("successful offline Python records a replay");
        let stored = executor
            .state
            .store
            .python_replay("loupist-a", replay)
            .unwrap();
        assert_eq!(stored["ledger"]["entries"].as_array().unwrap().len(), 2);
        let refused = super::tests::broker_request_attributed(
            &socket,
            broker.token(),
            "dataset.query",
            json!({"dataset_id":replay.dataset_id,"revision":replay.revision}),
            Some("private-replay-read"),
        )
        .await;
        assert_eq!(refused["ok"], false, "{refused}");
        assert!(!refused.to_string().contains("2145"));
    }

    broker.shutdown().await.unwrap();
    let expected = result_refs
        .iter()
        .map(|reference| evidence::evidence_id(reference))
        .collect::<BTreeSet<_>>();
    {
        let registry = executor.capture.run_results.lock().await;
        assert_eq!(
            registry
                .values()
                .map(|result| &result.result_ref)
                .collect::<BTreeSet<_>>(),
            result_refs.iter().collect()
        );
        assert!(executor.capture.pending_deliveries.lock().await.is_empty());
        assert!(
            registry.bytes > 0 && registry.bytes < 1024 * 1024,
            "Accounted registry size: {}",
            registry.bytes
        );
        for result in registry.values() {
            assert!(result
                .upstream_result_refs
                .iter()
                .all(|id| result_refs.contains(id)));
        }
        for offset in [62, 63, 64, 71] {
            let result = registry.get(&slices[offset]).unwrap();
            assert_eq!(result.producer.tool_name, "dataset_query");
            assert_eq!(result.producer.origin, RunResultOrigin::SavedContext);
            assert_eq!(result.payload["dataset_ref"], json!(dataset));
            assert_eq!(
                result.payload["rows"],
                json!([{"offset":offset,"value":1000 + offset}])
            );
            assert_eq!(
                result.upstream_result_refs.as_slice(),
                std::slice::from_ref(&upstream)
            );
        }
    }
    let assert_ids = |ids: Vec<String>| {
        assert_eq!(ids.len(), expected.len());
        assert_eq!(ids.into_iter().collect::<BTreeSet<_>>(), expected);
    };
    assert_ids(delivered.lock().unwrap().clone());
    let links = slices
        .iter()
        .map(|id| format!("[Slice]({})", evidence::citation_url(id)))
        .collect::<Vec<_>>()
        .join(" ");
    let projection = crate::commands::chat_runtime::commit_wide_evidence_reply(
        &executor.state,
        &executor.capture,
        assistant_id,
        links,
    )
    .await;
    assert_ids(projection);
    executor.state.close_for_restart_test();
    let reopened = AppState::for_persistent_test(temporary.path().join("app"));
    let thread = reopened.store.get_chat("chat-a").unwrap().unwrap();
    let message = thread
        .messages
        .iter()
        .find(|item| item.id == assistant_id)
        .unwrap();
    assert_eq!(message.status, crate::domain::ChatMessageStatus::Complete);
    assert_ids(
        message
            .evidence_refs
            .iter()
            .map(|reference| reference.id.clone())
            .collect(),
    );
    for offset in [62, 63, 64, 71] {
        let id = &slices[offset];
        assert!(message.content.contains(&evidence::citation_url(id)));
        let receipt = message
            .evidence_refs
            .iter()
            .find(|receipt| receipt.id == evidence::evidence_id(id))
            .unwrap();
        assert_eq!(receipt.dataset_ref.as_ref(), Some(&dataset));
        assert_eq!(receipt.tool_name, "dataset_query");
        assert_eq!(
            receipt.upstream_evidence_ids,
            [evidence::evidence_id(&upstream)]
        );
    }
}

#[tokio::test]
async fn dated_dataset_slice_keeps_its_acked_revision_after_same_bytes_change_provenance() {
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor(&temporary);
    let early = ToolPolicy {
        as_of: Some("2026-04-01".into()),
        ..policy()
    };
    let payload = json!([{"figure":10}, {"figure":20}]);
    let put = |payload: &Value, date: &str, label: &str| {
        executor
            .state
            .store
            .dataset_put(
                "loupist-a",
                "same-report",
                payload,
                json!({"as_of":date,"provider":label,"trust":"numeric"}),
            )
            .unwrap()
    };
    let first = put(&payload, "2026-03-31", "original filing");
    let args =
        |revision| json!({"dataset_id":first.dataset_id,"revision":revision,"offset":1,"limit":1});
    let recorded = executor
        .execute(&early, ToolMethod::DatasetQuery, args(first.revision))
        .await
        .unwrap();
    let result_ref = recorded["result_ref"].as_str().unwrap();
    let second = put(&payload, "2026-05-01", "late provenance");
    assert_eq!(first.digest, second.digest);
    assert_ne!(first.revision, second.revision);
    for revision in [first.revision, second.revision] {
        assert!(executor
            .execute(&early, ToolMethod::DatasetQuery, args(revision))
            .await
            .is_err());
    }
    let latest = put(
        &json!([{"figure":30}, {"figure":40}]),
        "2026-05-02",
        "late provenance",
    );
    let fresh = executor
        .execute(&policy(), ToolMethod::DatasetQuery, args(latest.revision))
        .await
        .unwrap();
    assert_eq!(fresh["rows"], json!([{"figure":40}]));
    let captured = executor.capture.run_result(result_ref).await.unwrap();
    assert_eq!(captured.payload["dataset_ref"], json!(first));
    assert_eq!(captured.payload["rows"], json!([{"figure":20}]));
    assert!(!captured.payload.to_string().contains("late provenance"));
    let receipts = executor.capture.evidence_refs.lock().await;
    let receipt = receipts
        .iter()
        .find(|item| item.id == evidence::evidence_id(result_ref))
        .unwrap();
    assert_eq!(receipt.dataset_ref.as_ref(), Some(&first));
}
