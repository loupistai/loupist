use super::*;
use crate::app::{AppState, PiArtifacts};
use crate::commands::knowledge::{source_read, world_query, KnowledgeSourceReadRequest};
use crate::knowledge::{graph_jobs, world_extract, WorldModelChoice};
use crate::providers::{
    catalog::{ConfiguredModel, ModelCatalog},
    inference::ProviderInferenceService,
};
use crate::scheduled_tasks::allowance::Admission;
use serde_json::json;
use std::{fs, process::Command, time::Duration};

const OWNER: &str = "loupist-mixed-backlog";
const PROVIDER: &str = "openai-codex";
const MODEL: &str = "backlog-fixture";
const FIRST: &str = "Ardent Observatory owns Lumen Telescope.";
const READY: &str = "Juniper Press owns Willow Catalog.";
const SLOW: &str = "Hearth Kitchen owns Copper Oven.";
const POLL: Duration = Duration::from_millis(10);

fn scripted_provider(state: &mut AppState, root: &Path) {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let executable = root.join("fixture-pi");
    let script = root.join("fixture.py");
    fs::write(&script, include_str!("mixed_backlog_pi.py")).unwrap();
    let build = Command::new("/usr/bin/cc")
        .args([
            "-std=c11",
            "-Wall",
            "-Werror",
            "-DFIXTURE_PYTHON=\"/usr/bin/python3\"",
        ])
        .arg(format!(
            "-DFIXTURE_SCRIPT={}",
            serde_json::to_string(&script).unwrap()
        ))
        .arg(manifest.join("src/commands/tests/fixtures/native_activity_launcher.c"))
        .arg("-o")
        .arg(&executable)
        .output()
        .unwrap();
    assert!(
        build.status.success(),
        "{}",
        String::from_utf8_lossy(&build.stderr)
    );
    let runtime_dir = root.join("pi-runtime");
    fs::create_dir(&runtime_dir).unwrap();
    for (name, value) in [
        (".pi-version", crate::pi::PI_VERSION.to_owned()),
        (
            ".pi-archive.sha256",
            crate::pi::PI_DARWIN_ARM64_ARCHIVE_SHA256.to_owned(),
        ),
        (
            ".pi-executable.sha256",
            crate::util::sha256(&fs::read(&executable).unwrap()),
        ),
        (
            "package.json",
            json!({"version": crate::pi::PI_VERSION}).to_string(),
        ),
    ] {
        fs::write(runtime_dir.join(name), value).unwrap();
    }
    let agent = manifest.parent().unwrap().join("agent");
    Arc::make_mut(&mut state.artifacts).pi = Some(PiArtifacts {
        executable,
        runtime_dir,
        extension: agent.join("loupist-extension.mjs"),
        provider_extension: agent.join("loupist-provider-extension.mjs"),
        system_prompt: agent.join("SYSTEM.md"),
        provider: PROVIDER.into(),
        model: MODEL.into(),
        thinking_level: "off".into(),
        run_options: Default::default(),
        provider_credential: None,
    });
    let auth = state.pi_agent_data_dir().unwrap().join("auth.json");
    crate::fs::artifact_trust::ensure_private_regular_file(&auth).unwrap();
    fs::write(
        auth,
        json!({(PROVIDER): {"type": "api_key", "key": "fixture-only"}}).to_string(),
    )
    .unwrap();
    state
        .set_model_catalog(ModelCatalog {
            models: vec![ConfiguredModel {
                id: format!("{PROVIDER}/{MODEL}"),
                name: "Backlog fixture".into(),
                provider: PROVIDER.into(),
                model: MODEL.into(),
                input: vec!["text".into()],
                reasoning: false,
                context_window: 128_000,
                max_tokens: 16_000,
                thinking_levels: vec!["off".into()],
                thinking_level_map: Default::default(),
                run_controls: Vec::new(),
            }],
        })
        .unwrap();
    state.graph = GraphSupervisor::with_inference(
        state.store.clone(),
        state.artifacts.app_data_dir.clone(),
        None,
        state.maintenance.clone(),
        Some(ProviderInferenceService::from_state(state).unwrap()),
    );
}

fn queue(
    knowledge: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    at: i64,
    text: &str,
) -> graph_jobs::GraphJobView {
    let (record, _, span) = retained_source(knowledge, OWNER, text.as_bytes(), at);
    let world = knowledge
        .list_records(OWNER)
        .unwrap()
        .into_iter()
        .find(|item| item.kind == RecordKind::World)
        .unwrap();
    let source_revision = knowledge
        .read(|read| read.owned_record(OWNER, &record))
        .unwrap()
        .revision_id
        .unwrap();
    knowledge
        .graph_accept_episode(
            settings,
            AddToWorld {
                loupist_id: OWNER.into(),
                world_record_id: world.record_id,
                world_revision_id: world.revision_id.unwrap(),
                source_record_id: record,
                source_revision_id: source_revision,
                span_id: span,
                at_ms: at,
                binding_role: "extracted_from".into(),
            },
        )
        .unwrap()
}

fn read_claim(state: &AppState, job: &graph_jobs::GraphJobView, expected: &str) -> bool {
    let binding = job.document.source_binding.as_ref().unwrap();
    let view = world_query(state, serde_json::from_value(json!({
        "loupistId": OWNER, "recordId": job.world_record_id, "revisionId": job.world_revision_id,
    })).unwrap()).unwrap().view;
    let Some(support) = view.edges.iter().find_map(|edge| {
        (edge.claim.proposition.trim_end_matches('.') == expected.trim_end_matches('.'))
            .then(|| {
                edge.claim
                    .evidence
                    .iter()
                    .find(|support| support.span_id == binding.span_id)
            })
            .flatten()
    }) else {
        return false;
    };
    let range = support
        .passage
        .as_ref()
        .expect("published claim carries its Source range");
    assert_eq!(range.char_start, 0);
    assert_eq!(range.char_end as usize, expected.chars().count());
    let target = &view.source_targets[&binding.span_id];
    assert_eq!(target.record_id, binding.source_record_id);
    assert_eq!(target.revision_id, binding.source_revision_id);
    let source = source_read(
        state,
        KnowledgeSourceReadRequest {
            loupist_id: OWNER.into(),
            record_id: target.record_id.clone(),
            revision_id: target.revision_id.clone(),
            source_id: Some(target.source_id.clone()),
            span_id: Some(binding.span_id.clone()),
            purpose: "renderer_inspection".into(),
            world_record_id: Some(view.record_id),
            world_revision_id: Some(view.revision_id),
            figure: None,
        },
    )
    .unwrap();
    assert_eq!(
        source
            .spans
            .iter()
            .find(|span| span.span_id == binding.span_id)
            .unwrap()
            .text
            .as_deref(),
        Some(expected)
    );
    true
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "opt-in timing diagnostic for a controlled backlog on the current scheduler"]
async fn a_ready_unrelated_world_source_waits_for_the_held_map_in_its_lane() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let mut state = AppState::for_folder_test(root.join("app"));
    scripted_provider(&mut state, &root);
    crate::test_fixtures::create_folder_loupist(&state.store, OWNER, &root.join("workspace"));
    let knowledge =
        loupist_knowledge(state.store.clone(), OWNER, &state.artifacts.app_data_dir).unwrap();
    let at = now_ms();
    let world = knowledge
        .create_record(CreateRecord {
            loupist_id: OWNER.into(),
            kind: RecordKind::World,
            title: "World".into(),
            at_ms: at,
        })
        .unwrap();
    knowledge
        .seal_world(crate::knowledge::SealWorld {
            loupist_id: OWNER.into(),
            record_id: world.record_id,
            expected_revision_id: None,
            at_ms: at,
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            dependencies: Vec::new(),
        })
        .unwrap();
    let settings = GraphProcessingSettings {
        enrichment_enabled: true,
        world_model_choice: WorldModelChoice::Chosen,
        helper_provider: Some(PROVIDER.into()),
        helper_model: Some(MODEL.into()),
        helper_model_profile_id: Some(format!("{PROVIDER}/{MODEL}")),
        // A's publication would otherwise introduce OWNS into B's prompt
        // through observed relations and invalidate B's otherwise ready Map.
        relation_hints: vec!["OWNS".into()],
        ..Default::default()
    };
    knowledge
        .transact(|write| store_settings(write.tx, OWNER, &settings))
        .unwrap();
    let first = queue(&knowledge, &settings, at, FIRST);
    let ready = queue(&knowledge, &settings, at + 1, READY);
    let slow = queue(&knowledge, &settings, at + 2, SLOW);
    let started = Instant::now();
    state.graph.start().unwrap();

    let pending = tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            let first = knowledge.graph_job(OWNER, &first.job_id).unwrap();
            let queued = knowledge.graph_job(OWNER, &ready.job_id).unwrap();
            if root.join("slow-map-entered").exists()
                && first.status == graph_jobs::JOB_COMPLETED
                && queued.status == graph_jobs::JOB_QUEUED
                && queued.document.map_cache.is_some()
            {
                break queued;
            }
            tokio::time::sleep(POLL).await;
        }
    })
    .await
    .expect("A seals and B's Map becomes ready while C remains gated");
    let observed = Instant::now();
    assert!(read_claim(&state, &first, FIRST));
    assert!(!read_claim(&state, &ready, READY));
    assert!(!read_claim(&state, &slow, SLOW));
    let held = knowledge.graph_job(OWNER, &slow.job_id).unwrap();
    assert_eq!(held.status, graph_jobs::JOB_RUNNING);
    assert_eq!(held.document.phase, Some(graph_jobs::AttemptPhase::Map));
    assert!(pending.document.previous_episode_key.is_none());
    assert_ne!(
        first.document.source_binding.as_ref().unwrap().span_id,
        pending.document.source_binding.as_ref().unwrap().span_id
    );
    assert!(graph_jobs::ready_to_run(&settings, &pending));
    assert!(crate::knowledge::graph_inference::admit_helper(
        PROVIDER,
        &inference_auth_mode(state.graph.inner.inference.as_ref(), &settings),
    )
    .is_ok());
    let followed = world_extract::current_followed(&knowledge, &pending).unwrap();
    let cache = pending.document.map_cache.as_ref().unwrap();
    assert!(!cache.mapped.is_empty());
    let admission = Admission::prepare(&state.store, Some(OWNER)).unwrap();
    let (current_digest, ranked) = knowledge
        .read(|read| {
            let current = load_settings(read.tx, OWNER)?;
            let digest = world_extract::map_inputs(read, &current, &pending, &followed)?.digest;
            let state_now = admission
                .state(
                    Some(read.tx),
                    graph_jobs::allowance_limits(&state.store),
                    now_ms(),
                )
                .unwrap();
            let mut eligible = Vec::new();
            for job in graph_jobs::queued_runnable(read.tx)? {
                let calls = graph_jobs::dispatch_calls(read.tx, &job)?;
                if graph_jobs::ready_to_run(&current, &job)
                    && graph_jobs::world_attempt_hold(&state_now, &job, calls, &current).is_none()
                {
                    eligible.push(job);
                }
            }
            let streak = *state.graph.inner.chat_claims.lock().unwrap();
            Ok((
                digest,
                graph_jobs::pick_claim(&eligible, streak).map(|job| job.job_id.clone()),
            ))
        })
        .unwrap();
    drop(admission);
    assert_eq!(
        current_digest, cache.input_digest,
        "B's Map remains valid after A publishes"
    );
    assert_eq!(ranked.as_deref(), Some(ready.job_id.as_str()));
    assert_eq!(state.graph.inner.running_count(), 1);
    assert!(state.graph.inner.select_world_job().unwrap().is_none());
    eprintln!("controlled backlog: B ranked eligible at {} ms and had no queryable support while C was held", observed.duration_since(started).as_millis());

    let released = Instant::now();
    fs::write(root.join("release-slow-map"), "release").unwrap();
    tokio::time::timeout(Duration::from_secs(25), async {
        while !read_claim(&state, &ready, READY) {
            tokio::time::sleep(POLL).await;
        }
    })
    .await
    .expect("B's exact support arrives after the gate opens");
    eprintln!(
        "controlled backlog: B visibly supported at {} ms ({} ms held after observing eligibility; {} ms after release)",
        started.elapsed().as_millis(),
        released.duration_since(observed).as_millis(),
        released.elapsed().as_millis(),
    );
    state.graph.shutdown().await.unwrap();
    state.artifacts.inference_pool.close();
}
