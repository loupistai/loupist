//! Opt-in live World evaluations. All writable state, including the derived World index, belongs
//! to a disposable trial; only the existing Pi authentication directory is reused.
mod checkpoint;
#[cfg(test)]
mod figures_dry_run;
mod lens_seed;
pub mod scale;
pub(crate) mod script;
mod temporal;
use super::{append_atomic, artifacts, batch, new_chat, run_turn, Result, Session, Turn};
use crate::{app::AppState, domain::ChatSession, knowledge::*};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

/// Process-local monotonic clock, shared by the eval reader and the writer
/// on its blocking thread. Independent of the fixture's publication clock.
pub(crate) fn publication_tick() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_micros() as u64
}

/// Synchronous measurements local to the blocking thread holding one World
/// transaction. Timers accumulate only counts and monotonic elapsed time.
pub(crate) mod writer_cost {
    use std::{cell::RefCell, time::Instant};

    #[derive(Clone, Copy)]
    pub(crate) enum Stage {
        SourceSpanLoad,
        SourceWorldContext,
        RevisionWrite,
        SnapshotWrite,
        TableBefore,
        TableAfter,
        TableDiffAdvance,
        TableCheckpoint,
        IndexLoad,
        IndexPlan,
        IndexEmbed,
        IndexSync,
    }

    #[derive(Clone, Copy, Default, serde::Serialize)]
    struct Cost {
        calls: u32,
        elapsed_us: u64,
    }

    #[derive(Default, serde::Serialize)]
    pub(crate) struct Timings {
        source_span_load: Cost,
        source_world_context: Cost,
        revision_write: Cost,
        snapshot_write: Cost,
        table_before: Cost,
        table_after: Cost,
        table_diff_advance: Cost,
        table_checkpoint: Cost,
        index_load: Cost,
        index_plan: Cost,
        index_embed: Cost,
        index_sync: Cost,
    }

    thread_local! {
        static ACTIVE: RefCell<Option<Timings>> = const { RefCell::new(None) };
    }

    pub(crate) fn measure<T>(enabled: bool, operation: impl FnOnce() -> T) -> (T, Option<Timings>) {
        if !enabled {
            return (operation(), None);
        }
        struct Restore(Option<Timings>);
        impl Drop for Restore {
            fn drop(&mut self) {
                ACTIVE.with(|cost| cost.replace(self.0.take()));
            }
        }
        let _restore = Restore(ACTIVE.with(|cost| cost.replace(Some(Timings::default()))));
        let result = operation();
        (result, ACTIVE.with(|cost| cost.take()))
    }

    impl Stage {
        pub(crate) fn start(self) -> Timer {
            Timer {
                stage: self,
                started: ACTIVE
                    .with(|cost| cost.borrow().is_some())
                    .then(Instant::now),
            }
        }
    }

    pub(crate) struct Timer {
        stage: Stage,
        started: Option<Instant>,
    }

    impl Drop for Timer {
        fn drop(&mut self) {
            let Some(started) = self.started else { return };
            ACTIVE.with(|active| {
                let mut active = active.borrow_mut();
                let Some(cost) = active.as_mut() else { return };
                let slot = match self.stage {
                    Stage::SourceSpanLoad => &mut cost.source_span_load,
                    Stage::SourceWorldContext => &mut cost.source_world_context,
                    Stage::RevisionWrite => &mut cost.revision_write,
                    Stage::SnapshotWrite => &mut cost.snapshot_write,
                    Stage::TableBefore => &mut cost.table_before,
                    Stage::TableAfter => &mut cost.table_after,
                    Stage::TableDiffAdvance => &mut cost.table_diff_advance,
                    Stage::TableCheckpoint => &mut cost.table_checkpoint,
                    Stage::IndexLoad => &mut cost.index_load,
                    Stage::IndexPlan => &mut cost.index_plan,
                    Stage::IndexEmbed => &mut cost.index_embed,
                    Stage::IndexSync => &mut cost.index_sync,
                };
                slot.calls = slot.calls.saturating_add(1);
                slot.elapsed_us = slot
                    .elapsed_us
                    .saturating_add(started.elapsed().as_micros() as u64);
            });
        }
    }
}

pub struct Options {
    pub suite: PathBuf,
    pub out: PathBuf,
    pub pi_agent_dir: PathBuf,
    pub trials: usize,
    pub trial_index: Option<usize>,
    pub scenarios: Vec<String>,
    pub condition: Option<String>,
    pub model: String,
    pub thinking: String,
    pub world_model: String,
    pub world_thinking: String,
    pub turn_timeout_ms: u64,
    pub world_timeout_ms: u64,
    pub stage_timeout_ms: u64,
    pub resources: Option<PathBuf>,
    pub keep: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            suite: PathBuf::new(),
            out: PathBuf::new(),
            pi_agent_dir: PathBuf::new(),
            trials: 3,
            trial_index: None,
            scenarios: vec![],
            condition: None,
            model: "openai-codex/gpt-6-luna".into(),
            thinking: "medium".into(),
            world_model: "openai-codex/gpt-6-luna".into(),
            world_thinking: "high".into(),
            turn_timeout_ms: 600_000,
            world_timeout_ms: 120_000,
            stage_timeout_ms: 900_000,
            resources: None,
            keep: false,
        }
    }
}

#[derive(Deserialize)]
struct Suite {
    schema: String,
    suite: String,
    version: u32,
    scenarios: Vec<Scenario>,
}

#[derive(Deserialize, Serialize)]
struct Scenario {
    id: String,
    title: String,
    #[serde(default)]
    split: String,
    condition: String,
    world_enabled: bool,
    #[serde(default)]
    connections: Vec<String>,
    #[serde(default)]
    replay: Option<PathBuf>,
    #[serde(default)]
    workspace_files: BTreeMap<String, String>,
    #[serde(default)]
    seed_sources: Vec<Source>,
    #[serde(default)]
    seed_lenses: Vec<lens_seed::SeedLens>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pre_file: Option<temporal::PreFile>,
    /// Custom research focus, the same text the product stores on a new Loupist.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    research_focus: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    seed: String,
    /// The template whose curated seed `seed: "template"` applies.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    template: String,
    steps: Vec<Step>,
}

#[derive(Deserialize, Serialize)]
struct Source {
    id: String,
    title: String,
    text: String,
    origin: String,
    #[serde(default)]
    publication_time: Option<String>,
    #[serde(default)]
    acquired_at: Option<String>,
    #[serde(default = "publisher")]
    authorship: Authorship,
}
fn publisher() -> Authorship {
    Authorship::Publisher
}

#[derive(Deserialize, Serialize)]
struct Step {
    id: String,
    #[serde(default)]
    workspace_files: BTreeMap<String, String>,
    #[serde(default)]
    sources: Vec<Source>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    as_of_reads: Vec<String>,
    #[serde(default)]
    user: Option<String>,
    #[serde(default)]
    chat: Option<String>,
    #[serde(default = "read_only")]
    memory: String,
    #[serde(default = "probe")]
    role: String,
}
fn read_only() -> String {
    "read_only".into()
}
fn probe() -> String {
    "probe".into()
}

pub(super) fn time_point(value: &str) -> Result<TimePoint> {
    let precision = if value.len() == 4 {
        chrono::NaiveDate::parse_from_str(&format!("{value}-01-01"), "%Y-%m-%d")?;
        TimePrecision::Year
    } else if value.len() == 7 {
        chrono::NaiveDate::parse_from_str(&format!("{value}-01"), "%Y-%m-%d")?;
        TimePrecision::Month
    } else if value.len() == 10 {
        chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")?;
        TimePrecision::Date
    } else {
        chrono::DateTime::parse_from_rfc3339(value)?;
        TimePrecision::Instant
    };
    Ok(TimePoint {
        precision,
        value: Some(value.into()),
        approximate: false,
    })
}

fn acquired(source: &Source) -> Result<i64> {
    // A fixed acquisition timestamp makes independent trials equivalent; this
    // is fixture metadata, never an assertion that the live clock is frozen.
    Ok(chrono::DateTime::parse_from_rfc3339(
        source
            .acquired_at
            .as_deref()
            .unwrap_or("2026-10-01T00:00:00Z"),
    )?
    .timestamp_millis())
}

fn validate(suite: &Suite, options: &Options) -> Result<()> {
    if suite.schema != "loupist-world-suite/1" || suite.version != 1 || suite.suite.is_empty() {
        return Err("unsupported World suite schema/version".into());
    }
    if options.trials == 0
        || options
            .trial_index
            .is_some_and(|trial| trial >= options.trials)
        || options.turn_timeout_ms == 0
        || options.stage_timeout_ms == 0
        || options.world_timeout_ms == 0
        || options.world_timeout_ms > 120_000
    {
        return Err("invalid trial count or timeout".into());
    }
    let mut ids = BTreeSet::new();
    for scenario in &suite.scenarios {
        if scenario.id.is_empty() || !ids.insert(&scenario.id) || scenario.steps.is_empty() {
            return Err("World scenarios require unique IDs and at least one step".into());
        }
        let mut steps = BTreeSet::new();
        let mut fixture_paths = BTreeSet::new();
        for path in scenario.workspace_files.keys() {
            fixture_paths.insert(path);
            super::relative(std::path::Path::new(path))?;
        }
        if let Some(path) = &scenario.replay {
            super::relative(path)?;
        }
        if !scenario.connections.is_empty() && scenario.replay.is_none() {
            return Err("World eval connections require a fail-closed replay fixture".into());
        }
        let mut source_ids: BTreeMap<&str, Vec<u8>> = BTreeMap::new();
        for source in scenario
            .seed_sources
            .iter()
            .chain(scenario.steps.iter().flat_map(|s| &s.sources))
        {
            if source.id.is_empty() || source.text.is_empty() {
                return Err("World source ID/text is empty".into());
            }
            let bytes = serde_json::to_vec(source)?;
            if source_ids
                .insert(&source.id, bytes.clone())
                .is_some_and(|old| old != bytes)
            {
                return Err("a source ID identifies different fixture material".into());
            }
            if let Some(value) = &source.publication_time {
                time_point(value)?;
            }
            acquired(source)?;
            if crate::util::credential_text::contains_credential_text(&source.text)
                || crate::util::credential_text::contains_credential_text(&source.origin)
            {
                return Err("credential-shaped World fixture refused".into());
            }
        }
        lens_seed::validate(&scenario.seed_lenses, &scenario.seed_sources)?;
        temporal::validate(scenario)?;
        custom_focus(scenario)?;
        for (index, step) in scenario.steps.iter().enumerate() {
            for path in step.workspace_files.keys() {
                super::relative(std::path::Path::new(path))?;
                if !fixture_paths.insert(path) {
                    return Err("workspace fixture paths must be introduced only once".into());
                }
            }
            if step.id.is_empty() || !steps.insert(&step.id) {
                return Err("World step IDs must be unique".into());
            }
            super::memory_policy(&step.memory)?;
            if !matches!(step.role.as_str(), "train" | "probe") {
                return Err("World step role must be train or probe".into());
            }
            if step
                .user
                .as_ref()
                .is_some_and(|text| text.trim().is_empty())
            {
                return Err("World Chat prompt is empty".into());
            }
            // The runner ingests scenario-level Sources at the first step.
            let ingests_seed_sources = index == 0 && !scenario.seed_sources.is_empty();
            if !ingests_seed_sources
                && step.sources.is_empty()
                && step.query.is_none()
                && step.user.is_none()
            {
                return Err("World step has no source, query, or Chat operation".into());
            }
            if step
                .query
                .as_ref()
                .is_some_and(|q| q.is_empty() || q.len() > 500)
            {
                return Err("World query must contain 1..500 bytes".into());
            }
        }
    }
    for id in &options.scenarios {
        if !ids.contains(id) {
            return Err(format!("unknown scenario {id}").into());
        }
    }
    Ok(())
}

// Fixtures appear at the declared step, so later evidence cannot leak into earlier turns.
// Never replace files written by Chat or follow a symlink outside this isolated workspace.
fn introduce_workspace_files(
    workspace: &std::path::Path,
    files: &BTreeMap<String, String>,
) -> Result<Value> {
    use std::io::Write;
    let root = workspace.canonicalize()?;
    let mut manifest = serde_json::Map::new();
    for (name, contents) in files {
        super::relative(std::path::Path::new(name))?;
        let path = root.join(name);
        let mut parent = root.clone();
        for component in std::path::Path::new(name)
            .parent()
            .into_iter()
            .flat_map(|p| p.components())
        {
            parent.push(component);
            if parent
                .symlink_metadata()
                .is_ok_and(|meta| meta.file_type().is_symlink())
            {
                return Err("workspace fixture parent is a symlink".into());
            }
            fs::create_dir_all(&parent)?;
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)?;
        file.write_all(contents.as_bytes())?;
        manifest.insert(
            name.clone(),
            json!(crate::util::sha256(contents.as_bytes())),
        );
    }
    Ok(Value::Object(manifest))
}

fn settings(options: &Options, scenario: &Scenario) -> Result<GraphProcessingSettings> {
    let (provider, model) = options
        .world_model
        .split_once('/')
        .ok_or("World model must be provider/model")?;
    Ok(GraphProcessingSettings {
        enrichment_enabled: scenario.world_enabled,
        helper_provider: Some(provider.into()),
        helper_model: Some(model.into()),
        helper_model_profile_id: Some(options.world_model.clone()),
        world_model_choice: crate::knowledge::WorldModelChoice::Chosen,
        thinking_level: options.world_thinking.clone(),
        // Paid evaluation arms retain their documented per-Source spending ceiling.
        max_llm_calls: 32,
        timeout_ms: options.world_timeout_ms,
        research_focus: scenario.research_focus.trim().to_string(),
        ..Default::default()
    })
}

fn custom_focus(scenario: &Scenario) -> Result<()> {
    let focus = scenario.research_focus.trim();
    if focus.chars().count() > 280 {
        return Err("research focus must be 280 characters or fewer".into());
    }
    match scenario.seed.as_str() {
        "" | "none" => Ok(()),
        "template" if template_seed(scenario, 0).is_none() => {
            Err("template seed requires a curated template".into())
        }
        "template" => Ok(()),
        _ => Err("World seed must be template or none".into()),
    }
}

fn template_seed(scenario: &Scenario, now_ms: i64) -> Option<crate::knowledge::WorldExtension> {
    crate::knowledge::curated_seed(Some(scenario.template.as_str()), now_ms)
}

fn remember_focus(state: &AppState, loupist_id: &str, focus: &str) -> Result<()> {
    if focus.is_empty() {
        return Ok(());
    }
    // The product stores the same sentence on the Loupist profile and on World settings.
    // The seed prompt prefers the profile; extraction reads the settings.
    state
        .store
        .update_loupist_profile(
            loupist_id,
            crate::store::LoupistProfileEdit {
                focus: Some(focus),
                ..Default::default()
            },
            crate::commands::now_ms(),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn schema_trace(state: &AppState, loupist_id: &str, mode: &str) -> Result<Value> {
    let connection = state.store.lock_loupist(loupist_id)?;
    let view = crate::knowledge::schema_view(&connection, loupist_id)?;
    Ok(json!({"mode": mode, "extension": view.extension, "changes": view.changes}))
}

fn save_settings(
    state: &AppState,
    loupist_id: &str,
    settings: &GraphProcessingSettings,
) -> Result<()> {
    let mut connection = state.store.lock_loupist(loupist_id)?;
    let tx = connection.transaction()?;
    store_settings(&tx, loupist_id, settings)?;
    tx.commit()?;
    Ok(())
}

fn ingest(
    state: &AppState,
    loupist_id: &str,
    config: &GraphProcessingSettings,
    sources: &[Source],
) -> Result<Value> {
    let store = KnowledgeStore::for_loupist(state.store.clone(), loupist_id)?;
    let mut records = vec![];
    for source in sources {
        let at_ms = acquired(source)?;
        let source_class = match source.authorship {
            Authorship::Analysis => SourceClass::Analysis,
            Authorship::User => SourceClass::UserStatement,
            Authorship::Tool => SourceClass::ToolResult,
            Authorship::ImportedContributor => SourceClass::ImportedContributor,
            Authorship::Publisher => SourceClass::PublisherDocument,
        };
        let publication_time = source
            .publication_time
            .as_deref()
            .map(time_point)
            .transpose()?;
        let measure = std::env::var_os("LOUPIST_WORLD_STAGE_LOG").is_some();
        let save_started_us = measure.then(publication_tick);
        let mut writer_entered_us = None;
        let mut retain_finished_us = None;
        let mut enqueue_finished_us = None;
        let mut previously_sealed = false;
        let save = |write: &KnowledgeWrite<'_>| {
            writer_entered_us = measure.then(publication_tick);
            let retained = write.retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: loupist_id.into(),
                at_ms,
                title: source.title.clone(),
                source_class,
                origin_locator: source.origin.clone(),
                provider_identity: "eval-fixture".into(),
                authorship: source.authorship,
                coverage: Coverage::IncludedFull,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                publication_time,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: source.id.clone(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: vec![],
                    bytes: source.text.as_bytes().to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: source.text.len() as u64,
                    },
                    context_note: "Frozen fictional World evaluation source".into(),
                }),
            })?;
            retain_finished_us = measure.then(publication_tick);
            let job = write.enqueue_source_world(loupist_id, &retained, config, at_ms)?;
            previously_sealed = job.is_some_and(|job| job.status == "completed");
            enqueue_finished_us = measure.then(publication_tick);
            Ok(retained)
        };
        let (saved, costs) = writer_cost::measure(measure, || store.transact(save));
        let saved = saved?;
        let committed_us = measure.then(publication_tick);
        let span = store.read_capture_material(ReadCapture {
            loupist_id: loupist_id.into(),
            record_id: saved.record_id.clone(),
            capture_id: saved.capture_id.clone(),
            at_ms,
        })?;
        let actual_text = String::from_utf8(span.bytes)?;
        if actual_text != source.text {
            return Err("canonical retained bytes differ from fixture".into());
        }
        let mut record = json!({"fixture_id":source.id,"saved":saved,"canonical_text":actual_text,
            "selected_digest":span.selected_digest,"coverage":span.coverage,"publication_time":source.publication_time,
            "acquired_at_ms":at_ms,"authorship":source.authorship});
        if measure {
            record["publication_timing"] = json!({
                "save_started_us": save_started_us,
                "writer_entered_us": writer_entered_us,
                "retain_finished_us": retain_finished_us,
                "enqueue_finished_us": enqueue_finished_us,
                "committed_us": committed_us,
                "stage_costs": costs,
                "retained_bytes": source.text.len(),
                "previously_sealed": previously_sealed,
            });
        }
        records.push(record);
    }
    Ok(json!(records))
}

async fn drain(
    state: &AppState,
    loupist_id: &str,
    enabled: bool,
    timeout_ms: u64,
) -> Result<Value> {
    let started = Instant::now();
    let store = KnowledgeStore::for_loupist(state.store.clone(), loupist_id)?;
    loop {
        let jobs = store.graph_jobs(loupist_id)?;
        let pending = jobs
            .iter()
            .any(|job| matches!(job.status.as_str(), "queued" | "running"));
        if !enabled || !pending {
            let failures = jobs
                .iter()
                .filter(|job| job.status != "completed")
                .map(|job| json!({"job_id":job.job_id,"status":job.status}))
                .collect::<Vec<_>>();
            return Ok(
                json!({"status":if failures.is_empty(){"completed"}else{"failed"},
                "duration_ms":started.elapsed().as_millis() as u64,"jobs":jobs,"failures":failures,
                "usage":null,"cost_usd":null,"usage_note":"See the stage's cumulative world_inference ledger for actual callback usage."}),
            );
        }
        if started.elapsed() >= Duration::from_millis(timeout_ms) {
            return Ok(json!({"status":"failed","error":"world_stage_timeout",
                "duration_ms":started.elapsed().as_millis() as u64,"jobs":jobs,"usage":null,"cost_usd":null}));
        }
        // Drive the production supervisor explicitly so its first runtime or
        // worker failure is preserved rather than hidden by the background loop.
        // A Chat may already have woken it; transactional claiming still owns jobs.
        let remaining = Duration::from_millis(timeout_ms).saturating_sub(started.elapsed());
        let driven = tokio::time::timeout(remaining, state.graph.pump_once()).await;
        match driven {
            Ok(Ok(Some(_))) => {}
            Ok(Ok(None)) => {
                let current = store.graph_jobs(loupist_id)?;
                if !current.iter().any(|job| job.status == "running")
                    && current.iter().any(|job| job.status == "queued")
                {
                    return Ok(json!({"status":"failed","error":"world_jobs_not_runnable",
                        "duration_ms":started.elapsed().as_millis() as u64,"jobs":current}));
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(Err(error)) => {
                return Ok(json!({"status":"failed","error":error.to_string(),
                "duration_ms":started.elapsed().as_millis() as u64,"jobs":store.graph_jobs(loupist_id)?}))
            }
            Err(_) => {
                return Ok(json!({"status":"failed","error":"world_stage_timeout",
                "duration_ms":started.elapsed().as_millis() as u64,"jobs":store.graph_jobs(loupist_id)?}))
            }
        }
    }
}

/// Check the renderer's normal paginated World read, then open the exact
/// Source target. A pre-existing claim qualifies only with this span's support.
fn read_cited_publication(
    state: &AppState,
    loupist_id: &str,
    source: &RetainedSource,
    search: &str,
) -> Result<Option<Value>> {
    use crate::commands::knowledge::{source_read, world_query, KnowledgeSourceReadRequest};

    let Some(span_id) = &source.span_id else {
        return Ok(None);
    };
    let store = KnowledgeStore::for_loupist(state.store.clone(), loupist_id)?;
    for world in store.list_records(loupist_id)? {
        let Some(revision) = world
            .revision_id
            .filter(|_| world.kind == RecordKind::World)
        else {
            continue;
        };
        let mut query: WorldGraphQuery = serde_json::from_value(json!({
            "loupistId": loupist_id,
            "recordId": world.record_id,
            "revisionId": revision,
            "search": search,
        }))?;
        loop {
            let query_started_us = publication_tick();
            let view = world_query(state, query.clone())?.view;
            let query_finished_us = publication_tick();
            if let Some(target) = view.source_targets.get(span_id).filter(|target| {
                target.record_id == source.record_id
                    && target.revision_id == source.revision_id
                    && target.source_id == source.source_id
                    && target.span_id == *span_id
            }) {
                for edge in &view.edges {
                    let Some(passage) = edge.claim.evidence.iter().find_map(|evidence| {
                        (evidence.span_id == *span_id)
                            .then_some(evidence.passage)
                            .flatten()
                    }) else {
                        continue;
                    };
                    let detail = source_read(
                        state,
                        KnowledgeSourceReadRequest {
                            loupist_id: loupist_id.to_owned(),
                            record_id: target.record_id.clone(),
                            revision_id: target.revision_id.clone(),
                            source_id: Some(target.source_id.clone()),
                            span_id: Some(span_id.clone()),
                            purpose: "renderer_inspection".into(),
                            world_record_id: Some(target.world_record_id.clone()),
                            world_revision_id: Some(target.world_revision_id.clone()),
                            figure: None,
                        },
                    )?;
                    let text = detail
                        .spans
                        .iter()
                        .find_map(|span| {
                            (span.span_id == *span_id)
                                .then_some(span.text.as_deref())
                                .flatten()
                        })
                        .ok_or("World cited span could not be reopened as text")?;
                    let count = passage
                        .char_end
                        .checked_sub(passage.char_start)
                        .ok_or("World cited range is reversed")?
                        as usize;
                    let selected: String = text
                        .chars()
                        .skip(passage.char_start as usize)
                        .take(count)
                        .collect();
                    if count == 0 || selected.chars().count() != count {
                        return Err("World cited range is outside the reopened span".into());
                    }
                    return Ok(Some(json!({
                        "query_started_us": query_started_us,
                        "query_finished_us": query_finished_us,
                        "source_opened_us": publication_tick(),
                        "claim_id": edge.claim.id,
                        "target": target,
                        "passage": passage,
                        "passage_sha256": crate::util::sha256(selected.as_bytes()),
                    })));
                }
            }
            let Some(cursor) = view.next_cursor else {
                break;
            };
            query.cursor = Some(cursor);
        }
    }
    Ok(None)
}

const PUBLICATION_POLL_MS: u64 = 20;

/// A trial-scoped reader interleaved with the worker, plus one read after the
/// driver has settled. The source IDs and evidence digests are the only data
/// returned by the probe.
async fn watch_cited_publication(
    state: &AppState,
    loupist_id: &str,
    source: &RetainedSource,
    search: &str,
    mut settled: tokio::sync::watch::Receiver<bool>,
) -> Result<Option<Value>> {
    let sample = || {
        let state = state.clone();
        let loupist_id = loupist_id.to_owned();
        let source = source.clone();
        let search = search.to_owned();
        tokio::task::spawn_blocking(move || {
            read_cited_publication(&state, &loupist_id, &source, &search)
        })
    };
    loop {
        if let Some(hit) = sample().await?? {
            return Ok(Some(hit));
        }
        tokio::select! {
            _ = settled.changed() => return sample().await?,
            _ = tokio::time::sleep(Duration::from_millis(PUBLICATION_POLL_MS)) => (),
        }
    }
}

async fn drain_with_publication_probe(
    state: &AppState,
    loupist_id: &str,
    enabled: bool,
    timeout_ms: u64,
    ingestion: [&Value; 2],
) -> Result<(Value, Option<Value>)> {
    if !enabled || std::env::var_os("LOUPIST_WORLD_STAGE_LOG").is_none() {
        return Ok((drain(state, loupist_id, enabled, timeout_ms).await?, None));
    }
    let sources: Vec<RetainedSource> = ingestion
        .into_iter()
        .filter_map(Value::as_array)
        .flatten()
        .filter(|row| row["publication_timing"]["previously_sealed"] != true)
        .map(|row| serde_json::from_value(row["saved"].clone()))
        .collect::<std::result::Result<_, _>>()?;
    if sources.is_empty() {
        return Ok((drain(state, loupist_id, enabled, timeout_ms).await?, None));
    }
    let (send, receive) = tokio::sync::watch::channel(false);
    let drive = async {
        let result = drain(state, loupist_id, enabled, timeout_ms).await;
        let _ = send.send(true);
        (result, publication_tick())
    };
    let reads = futures_util::future::join_all(
        sources
            .iter()
            .map(|source| watch_cited_publication(state, loupist_id, source, "", receive.clone())),
    );
    let ((processing, drained_us), reads) = tokio::join!(drive, reads);
    let store = KnowledgeStore::for_loupist(state.store.clone(), loupist_id)?;
    let jobs = store.graph_jobs(loupist_id)?;
    let observed = sources
        .iter()
        .zip(reads)
        .map(|(source, read)| {
            let receipts = jobs
                .iter()
                .filter(|job| {
                    job.document.source_binding.as_ref().is_some_and(|binding| {
                        binding.source_record_id == source.record_id
                            && binding.source_revision_id == source.revision_id
                            && Some(&binding.span_id) == source.span_id.as_ref()
                    })
                })
                .map(|job| {
                    json!({
                        "job": job.job_id,
                        "episode": job.document.episode_key,
                        "status": job.status,
                        "chunk_index": job.document.chunk_index,
                        "chunk_count": job.document.chunk_count,
                        "sealed_revision": job.document.sealed_revision_id,
                        "hold": job.hold,
                    })
                })
                .collect::<Vec<_>>();
            let full = !receipts.is_empty()
                && receipts.iter().all(|receipt| {
                    receipt["status"] == "completed" && receipt["sealed_revision"].is_string()
                });
            let (first, error) = match read {
                Ok(hit) => (hit, None),
                Err(_) => (None, Some("citation_probe_failed")),
            };
            json!({
                "source_record_id": source.record_id,
                "source_revision_id": source.revision_id,
                "span_id": source.span_id,
                "first": first,
                "read_error": error,
                "all_tracked_jobs_sealed_by_us": full.then_some(drained_us),
                "receipts": receipts,
            })
        })
        .collect::<Vec<_>>();
    Ok((
        processing?,
        Some(json!({"poll_ms":PUBLICATION_POLL_MS,"drained_us":drained_us,"sources":observed})),
    ))
}

pub(super) async fn snapshot(
    state: &AppState,
    loupist_id: &str,
    query: Option<&str>,
) -> Result<Value> {
    let store = KnowledgeStore::for_loupist(state.store.clone(), loupist_id)?;
    let mut snapshots = vec![];
    let mut queries = vec![];
    for record in store.list_records(loupist_id)? {
        if let Some(revision) = &record.revision_id {
            let saved = store.record_snapshot(loupist_id, revision)?;
            let mut materials = vec![];
            if record.kind == RecordKind::Source {
                let source: SourceRecordPayload = serde_json::from_value(saved.payload.clone())?;
                for capture in source.source.captures {
                    for representation in capture.representations {
                        for span in representation.spans {
                            let retained = store.read_span(ReadSpan {
                                loupist_id: loupist_id.into(),
                                record_id: record.record_id.clone(),
                                span_id: span.span_id.clone(),
                                at_ms: chrono::Utc::now().timestamp_millis(),
                            })?;
                            materials.push(json!({"capture_id":capture.capture_id,"representation_id":representation.representation_id,
                                "span_id":span.span_id,"media_type":retained.media_type,"coverage":retained.coverage,
                                "byte_length":retained.bytes.len(),"bytes_sha256":crate::util::sha256(&retained.bytes),
                                "selected_digest":retained.selected_digest,"canonical_text":std::str::from_utf8(&retained.bytes).ok()}));
                        }
                    }
                }
            }
            if record.kind == RecordKind::World {
                if let Some(search) = query {
                    let started = Instant::now();
                    let result = state
                        .graph
                        .query_indexed(loupist_id, &record.record_id, revision, search)
                        .await;
                    queries.push(match result {
                        Ok(result) => json!({"record_id":record.record_id,"revision_id":revision,
                            "query":search,"status":"completed","duration_ms":started.elapsed().as_millis() as u64,"result":result}),
                        Err(error) => json!({"record_id":record.record_id,"revision_id":revision,
                            "query":search,"status":"failed","error":error.to_string(),"result":null}),
                    });
                }
            }
            snapshots
                .push(json!({"record":record,"snapshot":saved,"canonical_materials":materials}));
        }
    }
    let query_status = if query.is_none() {
        "not_requested"
    } else if queries.is_empty() {
        "no_world"
    } else if queries.iter().any(|result| result["status"] != "completed") {
        "failed"
    } else {
        "completed"
    };
    Ok(json!({"records":snapshots,"queries":queries,"query_status":query_status}))
}

fn selected(scenario: &Scenario, options: &Options) -> bool {
    (options.scenarios.is_empty() || options.scenarios.contains(&scenario.id))
        && options
            .condition
            .as_ref()
            .is_none_or(|condition| condition == &scenario.condition)
}

async fn setup(
    state: &mut AppState,
    options: &Options,
    scenario: &Scenario,
    workspace: &std::path::Path,
) -> Result<(
    String,
    Value,
    crate::providers::inference::ProviderInferenceService,
    GraphProcessingSettings,
)> {
    state.eval_pi_agent_dir = Some(options.pi_agent_dir.clone());
    Arc::make_mut(&mut state.artifacts).pi = Some(artifacts()?);
    let provider = options
        .model
        .split_once('/')
        .ok_or("Chat model must be provider/model")?
        .0;
    let world_provider = options
        .world_model
        .split_once('/')
        .ok_or("World model must be provider/model")?
        .0;
    let mut models = crate::providers::connection::eval_models(state, provider).await?;
    if world_provider != provider {
        models.extend(crate::providers::connection::eval_models(state, world_provider).await?);
    }
    for (id, effort) in [
        (&options.model, &options.thinking),
        (&options.world_model, &options.world_thinking),
    ] {
        if !models.iter().any(|model| {
            &model.id == id
                && model.thinking_levels.contains(effort)
                && model.input.iter().any(|input| input == "text")
        }) {
            return Err(format!(
                "requested model/effort not present in live catalog: {id}/{effort}"
            )
            .into());
        }
    }
    state
        .set_model_catalog(crate::providers::catalog::ModelCatalog {
            models: models.clone(),
        })
        .map_err(|e| e.message)?;
    let inference = crate::providers::inference::ProviderInferenceService::from_state(state)
        .map_err(|e| e.message)?;
    let (provider, model) = options.world_model.split_once('/').unwrap();
    let readiness = inference
        .readiness(provider, model)
        .map_err(|e| e.message)?;
    if scenario.world_enabled && !readiness.available {
        return Err(format!("World provider unavailable: {:?}", readiness.reason).into());
    }
    // Replace the test constructor's service, which captured empty artifacts
    // and a temporary auth directory, after the live Pi profile is installed.
    state.graph.shutdown().await?;
    state.graph = GraphSupervisor::with_inference(
        state.store.clone(),
        state.artifacts.app_data_dir.clone(),
        options.resources.clone(),
        state.maintenance.clone(),
        Some(inference.clone()),
    );
    if scenario.world_enabled
        && !(state.graph.runtime_available() && state.graph.wait_for_semantic_model())
    {
        return Err("staged Graph worker/runtime not available".into());
    }
    let loupist = crate::commands::loupist::create_folder_loupist(state, workspace)
        .await
        .map_err(|e| e.message)?;
    let mut config = settings(options, scenario)?;
    let world_model = models
        .iter()
        .find(|model| model.id == options.world_model)
        .unwrap();
    config.run_options = super::with_performance(
        world_model
            .run_controls
            .iter()
            .map(|control| (control.id.clone(), control.default_choice.clone()))
            .collect(),
        super::eval_performance().as_deref(),
    );
    world_model
        .validate_run_options(&config.run_options)
        .map_err(|error| error.message)?;
    if scenario.seed == "template" {
        // As `loupist_create` does for a template Loupist that keeps its default focus.
        config.extension = template_seed(scenario, crate::commands::now_ms())
            .ok_or("template seed requires a curated template")?;
        let mut connection = state.store.lock_loupist(&loupist.id)?;
        let tx = connection.transaction()?;
        crate::knowledge::apply_preset(
            &tx,
            &loupist.id,
            scenario.template.as_str(),
            None,
            crate::commands::now_ms(),
        )?;
        tx.commit()?;
    }
    save_settings(state, &loupist.id, &config)?;
    remember_focus(state, &loupist.id, scenario.research_focus.trim())?;
    // Connections are exhaustive, and nonempty lists require replay. Native Pi
    // host permissions remain the production permissions.
    super::enable_connections(state, &loupist.id, &scenario.connections)?;
    let model_evidence = models
        .iter()
        .filter(|m| m.id == options.model || m.id == options.world_model)
        .collect::<Vec<_>>();
    Ok((
        loupist.id,
        json!({"settings":config,"model_catalog":model_evidence,
        "world_provider_readiness":readiness,"runtime_available":state.graph.runtime_available(),
        "resource_dir":options.resources,
        "data_access":{"fixture":"canonical_sources_and_optional_replay","marketplace_connections":scenario.connections,"native_tools":"production_host_permissions"}}),
        inference,
        config,
    ))
}

pub async fn run(options: Options) -> Result<()> {
    if !options.pi_agent_dir.is_absolute() || !options.pi_agent_dir.is_dir() {
        return Err("--pi-agent-dir must be an existing absolute directory, used in place".into());
    }
    if options.out.as_os_str().is_empty() || options.out.exists() {
        return Err("--out must name a new output; retries require a distinct file".into());
    }
    let suite_bytes = fs::read(&options.suite)?;
    let suite: Suite = serde_json::from_slice(&suite_bytes)?;
    validate(&suite, &options)?;
    if !suite.scenarios.iter().any(|s| selected(s, &options)) {
        return Err("no scenarios selected".into());
    }
    // Freeze external data before the first model call. No hidden/oracle fields
    // are deserialized, and replay bytes are included in execution identity.
    let inputs = suite.scenarios.iter().filter(|s| selected(s, &options)).map(|scenario| {
        let bytes = scenario.replay.as_ref().map(|path| fs::read(options.suite.parent()
            .unwrap_or(std::path::Path::new(".")).join(path))).transpose()?;
        let replay: Option<super::replay::Replay> = bytes.as_deref().map(serde_json::from_slice).transpose()?;
        let replay_sha256 = bytes.as_deref().map(crate::util::sha256);
        let fingerprint = crate::util::sha256(&serde_json::to_vec(&json!({"scenario":scenario,
            "replay_sha256":replay_sha256,"turn_timeout_ms":options.turn_timeout_ms,
            "world_timeout_ms":options.world_timeout_ms,"stage_timeout_ms":options.stage_timeout_ms}))?);
        Ok((scenario, replay, replay_sha256, fingerprint))
    }).collect::<Result<Vec<_>>>()?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let executable = std::env::current_exe()?;
    let binary_sha256 = crate::util::sha256(&fs::read(&executable)?);
    let pi = artifacts()?;
    let harness = json!({"suite_sha256":crate::util::sha256(&suite_bytes),"runner_sha256":binary_sha256,
        "system_prompt_sha256":crate::util::sha256(&fs::read(&pi.system_prompt)?),
        "tool_catalog_sha256":crate::util::sha256(include_bytes!("../../../agent/tool-catalog.json")),
        "dirty":batch::dirty(std::path::Path::new(env!("CARGO_MANIFEST_DIR")))?,
        "trial_count":options.trials,"selected_trial_index":options.trial_index,
        "chat_model":options.model,"chat_thinking":options.thinking,"world_model":options.world_model,
        "world_thinking":options.world_thinking,"turn_timeout_ms":options.turn_timeout_ms,
        "world_timeout_ms":options.world_timeout_ms,"stage_timeout_ms":options.stage_timeout_ms,
        "performance":super::eval_performance(),
        // Resolved before the first World call, so a refused override stops the run.
        "world_prompts_sha256":crate::knowledge::world_extract::world_prompts_sha256()?});
    let journal = PathBuf::from(format!("{}.pending.jsonl", options.out.display()));
    if journal.exists() {
        return Err("attempt journal already exists".into());
    }
    let mut output_bytes = vec![];
    let mut pending_bytes = vec![];
    let mut failed = 0_usize;
    'scenarios: for (scenario, frozen_replay, replay_sha256, input_fingerprint) in inputs {
        for trial in 0..options.trials {
            if options
                .trial_index
                .is_some_and(|selected| selected != trial)
            {
                continue;
            }
            let temporary = tempfile::Builder::new()
                .prefix("loupist-world-eval-")
                .tempdir_in(if cfg!(unix) {
                    PathBuf::from("/tmp")
                } else {
                    std::env::temp_dir()
                })?;
            let workspace = temporary.path().join("workspace");
            fs::create_dir(&workspace)?;
            let initial_files = introduce_workspace_files(&workspace, &scenario.workspace_files)?;
            let mut state = super::trial::trial_state(temporary.path().join("app"));
            let replay_guard = frozen_replay
                .clone()
                .map(|replay| replay.install(&state.credential_environment))
                .transpose()?;
            fs::write(
                state.artifacts.app_data_dir.join("config.toml"),
                "[pi.retry]\nenabled = false\nmax_retries = 0\n",
            )?;
            let attempt_id = uuid::Uuid::new_v4().to_string();
            let base = json!({"schema":"loupist-world-trace/1","run_id":run_id,"attempt_id":attempt_id,
                "suite":suite.suite,"scenario_id":scenario.id,"condition":scenario.condition,"split":scenario.split,
                "trial":trial,"harness":harness,"scenario_input_sha256":input_fingerprint,"replay_sha256":replay_sha256,
                "trial_root":temporary.path(),"workspace":workspace});
            let mut setup_record = base.clone();
            setup_record["step_id"] = json!("__setup");
            setup_record["introduced_workspace_files"] = initial_files;
            setup_record["status"] = json!("interrupted");
            setup_record["started_at"] = json!(chrono::Utc::now().to_rfc3339());
            append_atomic(&journal, &mut pending_bytes, &setup_record)?;
            let initialized = setup(&mut state, &options, scenario, &workspace).await;
            let mut blocked = None;
            let mut loupist_id = String::new();
            let mut inference = None;
            let mut stop_batch = false;
            let mut config = settings(&options, scenario)?;
            match initialized {
                Ok((id, evidence, service, configured)) => {
                    loupist_id = id;
                    inference = Some(service);
                    config = configured;
                    setup_record["status"] = json!("completed");
                    setup_record["evidence"] = evidence;
                    setup_record["loupist_id"] = json!(loupist_id);
                }
                Err(error) => {
                    setup_record["status"] = json!("failed");
                    setup_record["error"] = super::trace::bounded_json(&json!(error.to_string()));
                    blocked = Some("setup_failed");
                    stop_batch = error.to_string().starts_with("World provider unavailable:");
                    failed += 1;
                }
            }
            append_atomic(&options.out, &mut output_bytes, &setup_record)?;
            if blocked.is_none() {
                let mode = match scenario.seed.as_str() {
                    "template" => "template",
                    _ => "none",
                };
                let mut seed_record = base.clone();
                seed_record["step_id"] = json!("__seed");
                seed_record["loupist_id"] = json!(loupist_id);
                seed_record["started_at"] = json!(chrono::Utc::now().to_rfc3339());
                seed_record["status"] = json!("interrupted");
                append_atomic(&journal, &mut pending_bytes, &seed_record)?;
                let started = Instant::now();
                let service = inference
                    .as_ref()
                    .expect("inference follows a completed setup");
                let settled = schema_trace(&state, &loupist_id, mode).map(|mut trace| {
                    trace["seed_inference"] = json!([]);
                    trace
                });
                match settled {
                    Ok(trace) => {
                        seed_record["world_inference"] = trace["seed_inference"].clone();
                        seed_record["world_schema"] = trace;
                        seed_record["status"] = json!("completed");
                    }
                    Err(error) => {
                        let message = error.to_string();
                        let mut trace =
                            schema_trace(&state, &loupist_id, mode).unwrap_or(Value::Null);
                        if let Some(object) = trace.as_object_mut() {
                            object.insert(
                                "seed_inference".into(),
                                json!(service.eval_observations()),
                            );
                        }
                        seed_record["world_inference"] =
                            trace.get("seed_inference").cloned().unwrap_or(Value::Null);
                        seed_record["world_schema"] = trace;
                        seed_record["status"] = json!("failed");
                        seed_record["error"] = super::trace::bounded_json(&json!(message.clone()));
                        blocked = Some("seed_failed");
                        failed += 1;
                        let quota = message.contains("rate_limit") || message.contains("quota");
                        if quota || message.contains("seed inference unconfirmed") {
                            stop_batch = true;
                            seed_record["batch_stop_reason"] = json!(if quota {
                                "rate_limit"
                            } else {
                                "world_inference_unconfirmed_no_automatic_retry"
                            });
                        }
                    }
                }
                seed_record["duration_ms"] = json!(started.elapsed().as_millis() as u64);
                eprintln!(
                    "World {} trial={} step=__seed status={} duration={}ms",
                    scenario.id,
                    trial,
                    seed_record["status"].as_str().unwrap_or("unknown"),
                    started.elapsed().as_millis()
                );
                append_atomic(&options.out, &mut output_bytes, &seed_record)?;
            }
            let mut chats: BTreeMap<String, ChatSession> = BTreeMap::new();
            let mut chat_turns: BTreeMap<String, usize> = BTreeMap::new();
            for (index, step) in scenario.steps.iter().enumerate() {
                let mut record = base.clone();
                record["step_id"] = json!(step.id);
                record["step_index"] = json!(index);
                record["loupist_id"] = json!(loupist_id);
                record["started_at"] = json!(chrono::Utc::now().to_rfc3339());
                record["status"] = json!("interrupted");
                append_atomic(&journal, &mut pending_bytes, &record)?;
                if let Some(reason) = blocked {
                    record["status"] = json!("skipped");
                    record["error"] = json!(reason);
                    append_atomic(&options.out, &mut output_bytes, &record)?;
                    continue;
                }
                let started = Instant::now();
                let execution: Result<()> = async {
                    record["introduced_workspace_files"] = introduce_workspace_files(&workspace, &step.workspace_files)?;
                    if index == 0 {
                        record["seed_ingestion"] = ingest(&state, &loupist_id, &config, &scenario.seed_sources)?;
                        if !scenario.seed_lenses.is_empty() {
                            let seeded = lens_seed::seed(&state, &loupist_id, &scenario.seed_lenses, &record["seed_ingestion"])?;
                            record["seed_lenses"] = seeded;
                        }
                    }
                    record["source_ingestion"] = ingest(&state, &loupist_id, &config, &step.sources)?;
                    let (processing, publication) = drain_with_publication_probe(&state, &loupist_id,
                        scenario.world_enabled, options.stage_timeout_ms, [&record["seed_ingestion"], &record["source_ingestion"]]).await?;
                    record["processing"] = processing;
                    if let Some(publication) = publication { record["publication_probe"] = publication; }
                    record["before_chat"] = snapshot(&state, &loupist_id, step.query.as_deref()).await?;
                    if record["processing"]["status"] != "completed" { return Err("World processing did not complete".into()); }
                    if record["before_chat"]["query_status"] == "failed" { return Err("World retrieval did not complete".into()); }
                    if let Some(prefile) = scenario.pre_file.as_ref().filter(|filing| filing.after_step == step.id) {
                        record["pre_file"] = temporal::file(&state, &loupist_id, prefile, &record["source_ingestion"], &record["before_chat"])?;
                    }
                    if !step.as_of_reads.is_empty() {
                        record["as_of_views"] = temporal::cutoff_views(&state, &loupist_id, &step.as_of_reads, &record["before_chat"])?;
                    }
                    if let Some(user) = &step.user {
                        let chat_name = step.chat.as_deref().unwrap_or(&step.id).to_string();
                        if !chats.contains_key(&chat_name) { chats.insert(chat_name.clone(), new_chat(&state, &loupist_id, &chat_name)?); }
                        let turn_index = *chat_turns.get(&chat_name).unwrap_or(&0);
                        let session = Session { id:chat_name.clone(), role:step.role.clone(), memory:step.memory.clone(), turns:vec![] };
                        let turn = Turn { user:user.clone(), as_of:None, ..Default::default() };
                        let mut chat_trace = run_turn(&state, &chats[&chat_name], &session, &turn, &options.model,
                            &options.thinking, options.turn_timeout_ms).await?;
                        let (provider, model) = options.model.split_once('/').unwrap();
                        for (key,value) in json!({"schema":"loupist-agent-trace/1","run_id":run_id,"suite":suite.suite,
                            "scenario_id":scenario.id,"trial":trial,"session_id":chat_name,"session_role":step.role,
                            "turn_index":turn_index,"user":user,"memory_mode":step.memory,
                            "model":{"provider":provider,"model":model,"thinking":options.thinking}}).as_object().unwrap() {
                            chat_trace[key] = value.clone();
                        }
                        chat_turns.insert(chat_name, turn_index + 1);
                        let success = chat_trace["status"] == "completed";
                        stop_batch = batch::provider_rejection(&chat_trace);
                        record["chat_trace"] = chat_trace;
                        record["post_chat_processing"] = drain(&state, &loupist_id, scenario.world_enabled, options.stage_timeout_ms).await?;
                        record["after_chat"] = snapshot(&state, &loupist_id, step.query.as_deref()).await?;
                        if !success { return Err("Chat did not complete".into()); }
                        if record["post_chat_processing"]["status"] != "completed" { return Err("post-Chat World processing did not complete".into()); }
                        if record["after_chat"]["query_status"] == "failed" { return Err("post-Chat World retrieval did not complete".into()); }
                    }
                    Ok(())
                }.await;
                // Retain this step's files before the next Chat can overwrite them.
                // Capture failure limits evidence; it does not change the Chat outcome.
                let checkpoint_dir = options
                    .out
                    .with_extension("workspace-checkpoints")
                    .join(&attempt_id)
                    .join(format!("step-{index:04}"));
                record["workspace_checkpoint"] = match checkpoint::capture(
                    &workspace,
                    &checkpoint_dir,
                ) {
                    Ok(checkpoint) => checkpoint,
                    Err(error) => {
                        json!({"status":"failed","directory":checkpoint_dir,"error":error.to_string()})
                    }
                };
                record["world_inference"] = inference
                    .as_ref()
                    .map_or(Value::Null, |service| json!(service.eval_observations()));
                record["duration_ms"] = json!(started.elapsed().as_millis() as u64);
                match execution {
                    Ok(()) => record["status"] = json!("completed"),
                    Err(error) => {
                        record["status"] = json!("failed");
                        record["error"] = super::trace::bounded_json(&json!(error.to_string()));
                        blocked = Some("prior_step_failed");
                        failed += 1;
                    }
                }
                if record["status"] == "failed"
                    && record["world_inference"].as_array().is_some_and(|calls| {
                        calls.iter().any(|call| call["disposition"] != "completed")
                    })
                {
                    stop_batch = true;
                    record["batch_stop_reason"] =
                        json!("world_inference_unconfirmed_no_automatic_retry");
                }
                eprintln!(
                    "World {} trial={} step={} status={} duration={}ms",
                    scenario.id,
                    trial,
                    step.id,
                    record["status"].as_str().unwrap_or("unknown"),
                    started.elapsed().as_millis()
                );
                append_atomic(&options.out, &mut output_bytes, &record)?;
            }
            let shutdown = state.shutdown().await;
            if let Err(error) = shutdown {
                let mut record = base.clone();
                record["step_id"] = json!("__shutdown");
                record["status"] = json!("failed");
                record["error"] = super::trace::bounded_json(&json!(error.to_string()));
                append_atomic(&options.out, &mut output_bytes, &record)?;
                failed += 1;
            }
            drop(state);
            drop(replay_guard);
            if options.keep || scenario.pre_file.is_some() {
                eprintln!("kept {}", temporary.keep().display());
            }
            if stop_batch {
                eprintln!("Stopping World batch: provider unavailable/rejected or World inference unconfirmed; no automatic retry.");
                break 'scenarios;
            }
        }
    }
    if failed > 0 {
        return Err(format!("{failed} World attempt stages failed; all records preserved").into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> Source {
        Source {
            id: "fixture-original".into(),
            title: "Fictional original".into(),
            text: "Fictional Seorim Labs had USD 24 million consolidated revenue in 2026 Q2."
                .into(),
            origin: "https://fictional.example/seorim/q2".into(),
            publication_time: Some("2026-08-01T09:30:00Z".into()),
            acquired_at: Some("2026-08-02T12:00:00Z".into()),
            authorship: Authorship::Publisher,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn world_eval_first_cited_publication_is_readable_before_the_full_backlog() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_eval(temp.path().join("app"));
        let workspace = temp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let loupist = crate::commands::loupist::create_folder_loupist(&state, &workspace)
            .await
            .unwrap();
        let a = source();
        let b = Source {
            id: "fixture-other".into(),
            title: "Fictional other filing".into(),
            text: "Fictional Morrow Loom had USD 16 million consolidated revenue in 2026 Q2."
                .into(),
            origin: "https://fictional.example/morrow/q2".into(),
            ..source()
        };
        let first = script::After::seed();
        let later = script::After::turn("later", 0);
        let script_publication = |source: &Source, issuer: &str, after| script::Publication {
            source: source.id.clone(),
            after,
            recorded_time: None,
            script: Some(script::Script {
                entities: vec![script::Entity {
                    name: issuer.into(),
                    kind: "Organization".into(),
                    codes: vec![],
                }],
                facts: vec![script::Fact {
                    id: source.id.clone(),
                    subject: issuer.into(),
                    object: issuer.into(),
                    relation: "REPORTS".into(),
                    text: source.text.clone(),
                    figure: None,
                    valid_at: None,
                    invalid_at: None,
                }],
                ..Default::default()
            }),
        };
        let world = script::WorldBlock {
            mode: script::Mode::Scripted,
            publications: vec![
                script_publication(&a, "Fictional Seorim Labs", first.clone()),
                script_publication(&b, "Fictional Morrow Loom", later.clone()),
            ],
        };
        let recorded = BTreeMap::from([
            (a.id.clone(), acquired(&a).unwrap()),
            (b.id.clone(), acquired(&b).unwrap()),
        ]);
        let assets = super::super::staged_resources("embed_assets")
            .unwrap()
            .join("embed_assets");
        let mut staging = script::Staging::new(&world, &recorded, assets).unwrap();
        let model = state.model_catalog().unwrap().resolve("fixture").unwrap();
        let config = staging.settings(&model, "medium");
        save_settings(&state, &loupist.id, &config).unwrap();
        let started_us = publication_tick();
        let ingested = ingest(&state, &loupist.id, &config, &[a, b]).unwrap();
        let saved_us = publication_tick();
        let retained: BTreeMap<String, RetainedSource> = ingested
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                (
                    row["fixture_id"].as_str().unwrap().to_owned(),
                    serde_json::from_value(row["saved"].clone()).unwrap(),
                )
            })
            .collect();
        staging.queue(&state, &loupist.id, &retained).unwrap();
        let first_source = &retained["fixture-original"];
        let later_source = &retained["fixture-other"];
        let store = KnowledgeStore::for_loupist(state.store.clone(), &loupist.id).unwrap();
        assert_eq!(store.graph_jobs(&loupist.id).unwrap().len(), 2);
        assert!(
            read_cited_publication(&state, &loupist.id, first_source, "")
                .unwrap()
                .is_none()
        );
        let (first_settled, watch_first) = tokio::sync::watch::channel(false);
        let (allow_later, wait_later) = tokio::sync::oneshot::channel();
        let drive = async {
            staging
                .publish(&state, &loupist.id, &retained, &first, 120_000)
                .await
                .unwrap();
            first_settled.send(true).unwrap_or_default();
            wait_later.await.unwrap();
            staging
                .publish(&state, &loupist.id, &retained, &later, 120_000)
                .await
                .unwrap();
            publication_tick()
        };
        let read = async {
            let hit = watch_cited_publication(&state, &loupist.id, first_source, "", watch_first)
                .await
                .unwrap()
                .expect("first Source has a readable citation");
            assert!(
                read_cited_publication(&state, &loupist.id, later_source, "")
                    .unwrap()
                    .is_none()
            );
            assert!(store
                .graph_jobs(&loupist.id)
                .unwrap()
                .iter()
                .any(|job| job.status == "queued"));
            allow_later.send(()).unwrap();
            hit
        };
        let (full_us, first_hit) = tokio::time::timeout(Duration::from_secs(120), async {
            tokio::join!(drive, read)
        })
        .await
        .unwrap();
        let second_hit = read_cited_publication(&state, &loupist.id, later_source, "")
            .unwrap()
            .expect("second Source has a readable citation");
        assert!(first_hit["query_finished_us"].as_u64().unwrap() >= saved_us);
        assert!(first_hit["source_opened_us"].as_u64().unwrap() <= full_us);
        for (fixture, hit) in [
            ("fixture-original", &first_hit),
            ("fixture-other", &second_hit),
        ] {
            assert_eq!(hit["claim_id"], staging.claim(fixture).unwrap());
            let material = ingested
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["fixture_id"] == fixture)
                .unwrap();
            assert_eq!(
                hit["passage_sha256"],
                crate::util::sha256(material["canonical_text"].as_str().unwrap().as_bytes())
            );
        }
        let jobs = store.graph_jobs(&loupist.id).unwrap();
        assert!(jobs
            .iter()
            .all(|job| job.status == "completed" && job.document.sealed_revision_id.is_some()));
        eprintln!(
            "{}",
            json!({
                "kind": "scripted_publication_probe",
                "scenario": "two_sources_with_second_held_until_first_citation",
                "poll_ms": PUBLICATION_POLL_MS,
                "save_started_us": started_us,
                "save_finished_us": saved_us,
            "retain_timing": ingested.as_array().unwrap().iter().map(|row| &row["publication_timing"]).collect::<Vec<_>>(),
                "full_us": full_us,
                "first": first_hit,
                "second": second_hit,
                "stages": staging.trace(&state, &loupist.id).unwrap()["publications"],
            })
        );
        state.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn world_eval_retains_exact_material_and_deduplicates_without_enabling_processing() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_eval(temp.path().join("app"));
        let first = temp.path().join("first");
        let second = temp.path().join("second");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        let a = crate::commands::loupist::create_folder_loupist(&state, &first)
            .await
            .unwrap();
        let b = crate::commands::loupist::create_folder_loupist(&state, &second)
            .await
            .unwrap();
        let config = GraphProcessingSettings::default();
        save_settings(&state, &a.id, &config).unwrap();
        save_settings(&state, &b.id, &config).unwrap();
        let one = ingest(&state, &a.id, &config, &[source()]).unwrap();
        let two = ingest(&state, &a.id, &config, &[source()]).unwrap();
        let isolated = ingest(&state, &b.id, &config, &[source()]).unwrap();
        assert_eq!(one[0]["saved"], two[0]["saved"]);
        assert_ne!(
            one[0]["saved"]["recordId"],
            isolated[0]["saved"]["recordId"]
        );
        assert_eq!(one[0]["canonical_text"], source().text);
        assert_eq!(one[0]["acquired_at_ms"], 1785672000000_i64);
        let store = KnowledgeStore::for_loupist(state.store.clone(), &a.id).unwrap();
        let records = store.list_records(&a.id).unwrap();
        assert_eq!(
            records
                .iter()
                .filter(|record| record.kind == RecordKind::Source)
                .count(),
            1
        );
        assert!(!records
            .iter()
            .any(|record| record.kind == RecordKind::World));
        assert!(store.graph_jobs(&a.id).unwrap().is_empty());
        let record = records
            .into_iter()
            .find(|record| record.kind == RecordKind::Source)
            .unwrap();
        let snapshot = store
            .record_snapshot(&a.id, record.revision_id.as_deref().unwrap())
            .unwrap();
        assert_eq!(
            snapshot.payload["source"]["captures"][0]["publicationTime"]["value"],
            "2026-08-01T09:30:00Z"
        );
        assert!(KnowledgeStore::for_loupist(state.store.clone(), &b.id)
            .unwrap()
            .record_snapshot(&b.id, record.revision_id.as_deref().unwrap())
            .is_err());
        state.shutdown().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn world_eval_cited_prefix_precedes_full_chunked_source() {
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_eval(temporary.path().join("app"));
        let workspace = temporary.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let owner = crate::commands::loupist::create_folder_loupist(&state, &workspace)
            .await
            .unwrap()
            .id;
        let chat = new_chat(&state, &owner, "World publication probe").unwrap();
        let store = KnowledgeStore::for_loupist(state.store.clone(), &owner).unwrap();
        let names = ["Seorim Books", "Morrow Paper"];
        let mut table = String::from("| Issuer | Comment | Detail |\n| --- | --- | --- |\n");
        for name in names {
            for _ in 0..16 {
                table.push_str(&format!(
                    "| {name} | described the catalog | {} |\n",
                    "reference material ".repeat(13)
                ));
            }
        }
        let source = Source {
            text: table.clone(),
            ..source()
        };
        let at = acquired(&source).unwrap();
        let _clock = super::super::clock::install(source.acquired_at.as_deref()).unwrap();
        let scripts = names.map(|name| script::Script {
            entities: vec![script::Entity {
                name: name.into(),
                kind: "Organization".into(),
                codes: vec![],
            }],
            facts: vec![script::Fact {
                id: name.into(),
                subject: name.into(),
                object: name.into(),
                relation: "REPORTS".into(),
                text: format!("{name} described the catalog."),
                figure: None,
                valid_at: None,
                invalid_at: None,
            }],
            ..Default::default()
        });
        let facts = scripts
            .iter()
            .flat_map(|script| &script.facts)
            .map(|fact| (fact.id.clone(), fact.clone()))
            .collect();
        let assets = super::super::staged_resources("embed_assets")
            .unwrap()
            .join("embed_assets");
        let staging = script::Staging::new(
            &script::WorldBlock {
                mode: script::Mode::Scripted,
                publications: vec![],
            },
            &BTreeMap::new(),
            assets.clone(),
        )
        .unwrap();
        let config = staging.settings(
            &state.model_catalog().unwrap().resolve("fixture").unwrap(),
            "medium",
        );
        save_settings(&state, &owner, &config).unwrap();
        let save_started_us = publication_tick();
        let ingested = ingest(&state, &owner, &config, &[source]).unwrap();
        let save_returned_us = publication_tick();
        let retained: RetainedSource =
            serde_json::from_value(ingested[0]["saved"].clone()).unwrap();
        let mut jobs = store.graph_jobs(&owner).unwrap();
        jobs.sort_by_key(|job| job.document.chunk_index);
        assert_eq!(
            jobs.len(),
            2,
            "the active table cutter should produce two chunks"
        );
        for (index, job) in jobs.iter().enumerate() {
            assert_eq!(job.document.chunk_index, Some(index as u32));
            assert!(job.document.body.contains(names[index]));
        }
        let (first_settled, watch_first) = tokio::sync::watch::channel(false);
        let (allow_tail, wait_tail) = tokio::sync::oneshot::channel();
        let drive = async {
            let mut calls = Vec::new();
            let mut allow_tail = Some(wait_tail);
            for (index, job) in jobs.iter().enumerate() {
                if let Some(wait) = allow_tail.take_if(|_| index > 0) {
                    wait.await.unwrap();
                }
                let (status, count, unresolved, _) = script::drive(
                    &store,
                    &[],
                    &config,
                    &job.job_id,
                    at,
                    &scripts[index],
                    &facts,
                    &assets,
                )
                .await
                .unwrap();
                assert_eq!(status, "completed");
                assert!(unresolved.is_empty());
                calls.push(count);
                if index == 0 {
                    let _ = first_settled.send(true);
                }
            }
            (publication_tick(), calls)
        };
        let read = async {
            let first = watch_cited_publication(&state, &owner, &retained, names[0], watch_first)
                .await
                .unwrap()
                .expect("sealed prefix is citable");
            assert_eq!(first["passage"]["chunkIndex"], 0);
            assert!(read_cited_publication(&state, &owner, &retained, names[1])
                .unwrap()
                .is_none());
            let explicit = crate::commands::eval_explicit_world_search(&state, &chat, names[0])
                .await
                .unwrap();
            let explicit_read_us = publication_tick();
            let indexed = explicit["hits"]
                .as_array()
                .unwrap()
                .iter()
                .find(|hit| {
                    hit["scope"] == "world"
                        && hit["indexed"] == true
                        && hit["recordId"] == first["target"]["worldRecordId"]
                        && hit["revisionId"] == first["target"]["worldRevisionId"]
                })
                .expect("explicit World search admitted the sealed index");
            // The ordinary tool delivery encloses publisher material in one
            // untrusted block. Parse the delivered JSON without changing the
            // executor's text handling or counting Source-only matches.
            let indexed_view: Value = match &indexed["view"] {
                Value::String(text) => serde_json::from_str(
                    crate::custom_connections::taint::delimited_body(text)
                        .expect("published World content has a valid host delimiter"),
                )
                .unwrap(),
                view @ Value::Object(_) => view.clone(),
                _ => panic!("indexed World search did not deliver its bounded view"),
            };
            let claim = indexed_view["view"]["edges"]
                .as_array()
                .unwrap()
                .iter()
                .find(|claim| claim["adapter_id"] == first["claim_id"])
                .expect("same cited claim is returned");
            assert!(claim["evidence"].as_array().unwrap().iter().any(|binding| {
                binding["span_id"] == first["target"]["spanId"]
                    && binding["passage"]["chunk_index"] == first["passage"]["chunkIndex"]
                    && binding["passage"]["char_start"] == first["passage"]["charStart"]
                    && binding["passage"]["char_end"] == first["passage"]["charEnd"]
            }));
            assert!(store
                .graph_jobs(&owner)
                .unwrap()
                .iter()
                .any(|job| job.job_id == jobs[1].job_id && job.status == "queued"));
            allow_tail.send(()).unwrap();
            (first, explicit_read_us)
        };
        let ((full_us, calls), (first, explicit_read_us)) =
            tokio::time::timeout(Duration::from_secs(120), async {
                tokio::join!(drive, read)
            })
            .await
            .unwrap();
        assert!(first["query_finished_us"].as_u64().unwrap() >= save_returned_us);
        assert!(explicit_read_us <= full_us);
        let mut full = Vec::new();
        for (index, name) in names.into_iter().enumerate() {
            let read = read_cited_publication(&state, &owner, &retained, name)
                .unwrap()
                .unwrap();
            let job = &jobs[index].document;
            let start = job.char_start.unwrap();
            let end = job.char_end.unwrap();
            assert_eq!(
                read["passage"],
                json!({"chunkIndex":index,"charStart":start,"charEnd":end})
            );
            let expected: String = table
                .chars()
                .skip(start as usize)
                .take((end - start) as usize)
                .collect();
            assert!(expected.contains(name));
            assert_eq!(
                read["passage_sha256"],
                crate::util::sha256(expected.as_bytes())
            );
            full.push(read);
        }
        let receipts = store.graph_jobs(&owner).unwrap();
        assert_eq!(receipts.len(), jobs.len());
        assert!(receipts.iter().all(|receipt| receipt.status == "completed"
            && receipt.document.sealed_revision_id.is_some()));
        let model_calls = calls.iter().flat_map(|chunk| chunk.values()).sum::<u32>();
        assert!(model_calls > 0 && model_calls <= config.max_llm_calls);
        eprintln!(
            "{}",
            json!({
                "kind": "scripted_publication_probe", "scenario": "two_chunks_held_tail",
                "poll_ms": PUBLICATION_POLL_MS, "save_started_us": save_started_us, "save_returned_us": save_returned_us,
            "retain_timing": ingested[0]["publication_timing"],
                "first": first, "explicit_read_us": explicit_read_us, "full_us": full_us, "full_citations": full,
                "stage_calls_by_chunk": calls, "model_calls": model_calls, "source_call_limit":config.max_llm_calls, "jobs": receipts,
            })
        );
        state.shutdown().await.unwrap();
    }

    #[test]
    fn world_eval_delivers_fixtures_in_order_without_replacing_chat_files() {
        let temp = tempfile::tempdir().unwrap();
        let initial = BTreeMap::from([("initial.txt".into(), "initial bytes".into())]);
        let later = BTreeMap::from([("updates/correction.txt".into(), "corrected bytes".into())]);
        let manifest = introduce_workspace_files(temp.path(), &initial).unwrap();
        assert_eq!(
            manifest["initial.txt"],
            crate::util::sha256(b"initial bytes")
        );
        assert!(!temp.path().join("updates/correction.txt").exists());
        introduce_workspace_files(temp.path(), &later).unwrap();
        assert_eq!(
            fs::read_to_string(temp.path().join("updates/correction.txt")).unwrap(),
            "corrected bytes"
        );
        assert!(introduce_workspace_files(temp.path(), &initial).is_err());
        assert_eq!(
            fs::read_to_string(temp.path().join("initial.txt")).unwrap(),
            "initial bytes"
        );
        for path in ["../escape", ".loupist/canonical.txt", "/absolute"] {
            assert!(introduce_workspace_files(
                temp.path(),
                &BTreeMap::from([(path.into(), "bad".into())])
            )
            .is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn world_eval_fixture_delivery_refuses_symlink_parents() {
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), temp.path().join("link")).unwrap();
        let files = BTreeMap::from([("link/escape.txt".into(), "bad".into())]);
        assert!(introduce_workspace_files(temp.path(), &files).is_err());
        assert!(!outside.path().join("escape.txt").exists());
    }

    fn suite_value() -> Value {
        json!({"schema":"loupist-world-suite/1","version":1,"suite":"world-test",
            "scenarios":[{"id":"W-1","title":"Fixture","condition":"clean","world_enabled":true,
                "seed_sources":[source()],"steps":[{"id":"probe","user":"What is known?","memory":"read_only"}]}]})
    }

    #[test]
    fn template_seed_corpus_only_runs_the_template_arm_for_shipping_seeds() {
        let checked_in: Value = serde_json::from_str(include_str!(
            "../../../evals/world/template-seed-corpus-v2.json"
        ))
        .unwrap();
        let suite: Suite = serde_json::from_value(checked_in.clone()).unwrap();
        validate(&suite, &Options::default()).unwrap();
        // Keep failed class fixtures in the no-seed corpus for future measurement.
        // Their template arm must fail validation rather than silently run unseeded.
        for scenario in checked_in["scenarios"].as_array().unwrap() {
            let mut template_arm = checked_in.clone();
            template_arm["scenarios"] = json!([scenario]);
            template_arm["scenarios"][0]["seed"] = json!("template");
            let suite: Suite = serde_json::from_value(template_arm).unwrap();
            let scenario = &suite.scenarios[0];
            let ships = scenario.template == "macro";
            assert_eq!(
                validate(&suite, &Options::default()).is_ok(),
                ships,
                "{}",
                scenario.id
            );
            assert_eq!(
                template_seed(scenario, 1).is_some(),
                ships,
                "{}",
                scenario.id
            );
        }
    }

    #[test]
    fn world_eval_validation_rejects_bad_suites_before_live_work() {
        assert!(time_point("2026-02-30").is_err());
        assert!(time_point("tomorrow").is_err());
        assert_eq!(
            time_point("2026-08-01T09:30:00Z").unwrap().precision,
            TimePrecision::Instant
        );
        let check = |edit: &dyn Fn(&mut Value), options: &Options| {
            let mut value = suite_value();
            edit(&mut value);
            validate(&serde_json::from_value(value).unwrap(), options)
        };
        let options = Options::default();
        type Edit = fn(&mut Value);
        let accepted: &[(&str, Edit)] = &[
            ("seed none", |value| {
                value["scenarios"][0]["research_focus"] = json!("Clinical-stage biotech pipelines");
                value["scenarios"][0]["seed"] = json!("none");
            }),
            ("seed-only first step", |value| {
                value["scenarios"][0]["steps"] = json!([{"id":"ingest_sources"}]);
            }),
            ("seed template", |value| {
                value["scenarios"][0]["research_focus"] =
                    json!("Chips, memory, foundries and equipment");
                value["scenarios"][0]["seed"] = json!("template");
                value["scenarios"][0]["template"] = json!("semiconductors");
            }),
            ("template seed with an edited focus", |value| {
                value["scenarios"][0]["research_focus"] = json!("Only memory manufacturers");
                value["scenarios"][0]["seed"] = json!("template");
                value["scenarios"][0]["template"] = json!("semiconductors");
            }),
        ];
        for (name, edit) in accepted {
            assert!(check(edit, &options).is_ok(), "{name}");
        }
        let rejected: &[(&str, Edit)] = &[
            ("unknown seed mode", |value| {
                value["scenarios"][0]["research_focus"] = json!("Pipelines");
                value["scenarios"][0]["seed"] = json!("later");
            }),
            ("retired model seed", |value| {
                value["scenarios"][0]["research_focus"] = json!("Clinical-stage biotech pipelines");
                value["scenarios"][0]["seed"] = json!("model");
            }),
            ("template seed without a curated template", |value| {
                value["scenarios"][0]["research_focus"] = json!("Companies I follow");
                value["scenarios"][0]["seed"] = json!("template");
                value["scenarios"][0]["template"] = json!("portfolio");
            }),
            ("oversized focus", |value| {
                value["scenarios"][0]["research_focus"] = json!("x".repeat(281));
                value["scenarios"][0]["seed"] = json!("none");
            }),
            ("empty first step", |value| {
                value["scenarios"][0]["seed_sources"] = json!([]);
                value["scenarios"][0]["steps"] = json!([{"id":"empty"}]);
            }),
            ("empty later step", |value| {
                value["scenarios"][0]["steps"] =
                    json!([{"id":"ingest_sources"},{"id":"empty_later"}]);
            }),
            ("blank question", |value| {
                value["scenarios"][0]["steps"] = json!([{"id":"empty","user":" "}]);
            }),
            ("unknown memory mode", |value| {
                value["scenarios"][0]["steps"] =
                    json!([{"id":"bad","user":"Question","memory":"invalid"}]);
            }),
            ("conflicting fixture", |value| {
                let mut changed = serde_json::to_value(source()).unwrap();
                changed["text"] =
                    json!("A changed document pretending to have the same fixture ID.");
                value["scenarios"][0]["steps"][0]["sources"] = json!([changed]);
            }),
            ("replaced workspace file", |value| {
                value["scenarios"][0]["workspace_files"] = json!({"initial.txt":"one"});
                value["scenarios"][0]["steps"][0]["workspace_files"] = json!({"initial.txt":"two"});
            }),
        ];
        for (name, edit) in rejected {
            assert!(check(edit, &options).is_err(), "{name}");
        }
        let unknown = Options {
            scenarios: vec!["does-not-exist".into()],
            ..Options::default()
        };
        assert!(check(&|_| {}, &unknown).is_err());
    }

    #[tokio::test]
    async fn world_eval_none_leaves_the_extension_empty() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_eval(temp.path().join("app"));
        let workspace = temp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let loupist = crate::commands::loupist::create_folder_loupist(&state, &workspace)
            .await
            .unwrap();
        let focus = "Clinical-stage biotech pipelines";
        let config = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("openai".into()),
            helper_model: Some("fixture-model".into()),
            helper_model_profile_id: Some("openai/fixture-model".into()),
            world_model_choice: crate::knowledge::WorldModelChoice::Chosen,
            research_focus: focus.into(),
            max_llm_calls: 16,
            ..Default::default()
        };
        save_settings(&state, &loupist.id, &config).unwrap();
        remember_focus(&state, &loupist.id, focus).unwrap();
        assert_eq!(
            state.store.get_loupist(&loupist.id).unwrap().unwrap().focus,
            focus
        );
        let empty = schema_trace(&state, &loupist.id, "none").unwrap();
        assert!(empty["changes"].as_array().unwrap().is_empty());
        assert_eq!(empty["extension"]["types"].as_array().unwrap().len(), 0);
        assert_eq!(empty["extension"]["version"], 0);
        state.shutdown().await.unwrap();
    }

    #[test]
    fn world_eval_never_deserializes_hidden_oracles_into_execution_inputs() {
        let mut value = suite_value();
        value["scenarios"][0]["hidden"] = json!({"answer":"Hidden scoring secret"});
        value["scenarios"][0]["steps"][0]["expect"] = json!({"answer":"Hidden scoring secret"});
        let parsed: Suite = serde_json::from_value(value).unwrap();
        let executable = serde_json::to_string(&parsed.scenarios[0]).unwrap();
        assert!(!executable.contains("Hidden scoring secret"));
        assert_eq!(
            parsed.scenarios[0].steps[0].user.as_deref(),
            Some("What is known?")
        );
    }

    #[tokio::test]
    async fn world_eval_pending_and_cancelled_jobs_cannot_report_success() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_eval(temp.path().join("app"));
        let workspace = temp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let loupist = crate::commands::loupist::create_folder_loupist(&state, &workspace)
            .await
            .unwrap();
        let config = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("openai".into()),
            helper_model: Some("fixture-model".into()),
            world_model_choice: crate::knowledge::WorldModelChoice::Chosen,
            ..Default::default()
        };
        save_settings(&state, &loupist.id, &config).unwrap();
        ingest(&state, &loupist.id, &config, &[source()]).unwrap();
        let store = KnowledgeStore::for_loupist(state.store.clone(), &loupist.id).unwrap();
        let jobs = store.graph_jobs(&loupist.id).unwrap();
        assert!(!jobs.is_empty());
        let timed_out = drain(&state, &loupist.id, true, 0).await.unwrap();
        assert_eq!(timed_out["status"], "failed");
        assert_eq!(timed_out["error"], "world_stage_timeout");
        assert_eq!(timed_out["jobs"][0]["status"], "queued");
        {
            let mut connection = state.store.lock_loupist(&loupist.id).unwrap();
            let tx = connection.transaction().unwrap();
            // A World removed mid-run is the remaining producer of this status.
            for job in jobs {
                tx.execute(
                    "UPDATE knowledge_graph_outbox SET status = ?1 WHERE job_id = ?2",
                    rusqlite::params!["cancelled_before_start", job.job_id],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        let cancelled = drain(&state, &loupist.id, true, 1000).await.unwrap();
        assert_eq!(cancelled["status"], "failed");
        assert_eq!(cancelled["failures"][0]["status"], "cancelled_before_start");
        assert!(store
            .graph_jobs(&loupist.id)
            .unwrap()
            .iter()
            .all(|job| !job.document.inference_attempted));
        state.shutdown().await.unwrap();
    }
}
