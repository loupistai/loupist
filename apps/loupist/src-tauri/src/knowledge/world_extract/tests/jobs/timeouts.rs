//! A World call that exceeds its time limit (worlds.md "Time limits").
//!
//! The scripted model answers relation extraction in time only while the
//! passage it reads holds at most [`CELL_LIMIT`] table cells, as a provider whose
//! reply time grows with the cells it reads would.

use super::*;
use crate::knowledge::graph_jobs::{load_settings, recover_world_unattended};

/// Cells a relation-extraction call reads within its time limit, unless a
/// test sets another.
const CELL_LIMIT: usize = 240;
const COLUMNS: usize = 12;
const ROWS: usize = 24;
const REVENUE: &str = "Lotus Retail reported revenue of USD 123 million.";

/// Prose that names one company, about `chars` characters long.
fn prose(company: &str, chars: usize) -> String {
    let sentence =
        format!("{company} described its outlook and its segment plan for the coming year. ");
    let mut text = String::new();
    while text.chars().count() + sentence.chars().count() < chars {
        text.push_str(&sentence);
    }
    text.push('\n');
    text.push('\n');
    text
}

const ROW_COMPANIES: [&str; 3] = ["솔숲식품", "Nordwind AG", "Ipê Têxtil"];
const CELLS: [&str; 5] = ["1.234,5", "67,500", "(87)", "▲120", "4,08"];

/// A table of `rows` data rows of [`COLUMNS`] columns under a unit line.
fn wide_table(rows: usize) -> String {
    let mut table = String::from("(単位：百万円)\n| Segment |");
    for year in 0..COLUMNS - 1 {
        table.push_str(&format!(" FY{} |", 2017 + year));
    }
    table.push('\n');
    table.push_str(&"|---".repeat(COLUMNS));
    table.push_str("|\n");
    for row in 0..rows {
        let company = ROW_COMPANIES[row % ROW_COMPANIES.len()];
        table.push_str(&format!("| {row:03} {company} |"));
        for column in 0..COLUMNS - 1 {
            table.push_str(&format!(" {} |", CELLS[(row + column) % CELLS.len()]));
        }
        table.push('\n');
    }
    table.push('\n');
    table
}

/// Three shipping-size chunks: prose, a 24-row table wider than 240 cells, prose.
fn source() -> String {
    format!(
        "{}{}{}",
        prose("Lotus Retail", 6_500),
        wide_table(ROWS),
        prose("青葉精工", 6_500)
    )
}

/// The passage a model call reads: the text between `open` and `close`.
fn current<'a>(content: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = content.find(open)? + open.len();
    Some(&content[start..start + content[start..].find(close)?])
}

fn passage(request: &Value) -> String {
    request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|message| message["content"].as_str())
        .find_map(|content| {
            current(content, "<TEXT>", "</TEXT>")
                .or_else(|| current(content, "<CURRENT_MESSAGE>", "</CURRENT_MESSAGE>"))
        })
        .unwrap_or_default()
        .to_string()
}

/// Data rows of the wide table in `text`: a numbered first cell.
fn data_rows(text: &str) -> Vec<&str> {
    text.lines()
        .filter(|line| {
            line.strip_prefix("| ")
                .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
        })
        .collect()
}

fn cells(text: &str) -> usize {
    data_rows(text)
        .iter()
        .map(|row| row.matches('|').count().saturating_sub(1))
        .sum()
}

/// The companies a passage names, in a fixed order.
fn companies(text: &str) -> Vec<&'static str> {
    ["Lotus Retail", "青葉精工"]
        .into_iter()
        .chain(ROW_COMPANIES)
        .filter(|company| text.contains(company))
        .collect()
}

/// One relation-extraction call the scripted model received.
#[derive(Debug, Clone)]
struct EdgeCall {
    passage: String,
    timed_out: bool,
}

struct Model {
    cell_limit: usize,
    edge_calls: Vec<EdgeCall>,
    llm_calls: u32,
    embedding_calls: u32,
    figure_calls: u32,
}

impl Default for Model {
    fn default() -> Self {
        Self::reading(CELL_LIMIT)
    }
}

impl Model {
    fn reading(cell_limit: usize) -> Self {
        Self {
            cell_limit,
            edge_calls: Vec::new(),
            llm_calls: 0,
            embedding_calls: 0,
            figure_calls: 0,
        }
    }

    fn answer(&mut self, request: &Value) -> InferenceReply {
        let mut script = Script::default();
        if request["kind"] == "embedding" {
            self.embedding_calls += 1;
            return script.answer(request);
        }
        self.llm_calls += 1;
        let title = request["response_schema"]["title"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let text = passage(request);
        let named = companies(&text);
        let value = match title.as_str() {
            "ExtractedEntities" => entities(&named),
            "ExtractedEdges" => {
                let timed_out = cells(&text) > self.cell_limit;
                self.edge_calls.push(EdgeCall {
                    passage: text.clone(),
                    timed_out,
                });
                if timed_out {
                    return InferenceReply {
                        disposition: InferenceDisposition::Uncertain,
                        body: json!({"status": "timed_out"}),
                    };
                }
                json!({"edges": named
                    .iter()
                    .map(|company| {
                        let fact = if *company == "Lotus Retail" && text.contains(REVENUE) {
                            REVENUE.to_string()
                        } else {
                            format!("{company} reported a segment plan.")
                        };
                        relation(company, company, "REPORTS", &fact)
                    })
                    .collect::<Vec<_>>()})
            }
            "CoreAttributeBatch" => json!({"entities": []}),
            "FigureBatch" => {
                self.figure_calls += 1;
                json!({"figures": []})
            }
            "EdgeDuplicate" => json!({"duplicate_facts": [], "contradicted_facts": []}),
            _ => return script.answer(request),
        };
        InferenceReply {
            disposition: InferenceDisposition::Completed,
            body: json!({
                "status": "ok",
                "json_object": value,
                "usage": crate::knowledge::graph_inference::graph_usage(Some(&json!({"input": 500, "output": 120}))),
            }),
        }
    }
}

fn drive_model(fixture: &mut Fixture, job_id: &str, model: &Arc<Mutex<Model>>) -> GraphJobView {
    let model = model.clone();
    runtime()
        .block_on(world_extract::drive_job(
            &fixture.store,
            &mut fixture.settings,
            job_id,
            "fixture",
            AT + 1_000,
            &[],
            &assets(),
            move |request: Value| {
                let reply = model.lock().unwrap().answer(&request);
                std::future::ready(reply)
            },
        ))
        .unwrap()
}

/// The Source's chunk jobs in Source order.
fn chunks(fixture: &Fixture) -> Vec<GraphJobView> {
    let mut jobs: Vec<GraphJobView> = fixture
        .store
        .graph_jobs(LOUPIST)
        .unwrap()
        .into_iter()
        .filter(|job| job.document.episode_kind == "source_span")
        .collect();
    jobs.sort_by_key(|job| job.document.char_start);
    jobs
}

/// Run every chunk that can run until none can.
fn settle(fixture: &mut Fixture, model: &Arc<Mutex<Model>>) {
    for _ in 0..200 {
        if step(fixture, model).is_none() {
            return;
        }
    }
    panic!("the Source never settles");
}

/// Run the first queued chunk whose predecessor is settled; None when no
/// chunk ran.
fn step(fixture: &mut Fixture, model: &Arc<Mutex<Model>>) -> Option<GraphJobView> {
    for job in chunks(fixture) {
        if job.status != graph_jobs::JOB_QUEUED {
            continue;
        }
        let ran = drive_model(fixture, &job.job_id, model);
        if ran.status != job.status || ran.document != job.document {
            return Some(ran);
        }
    }
    None
}

/// Rebuild a quarantined World as the graph worker does unattended.
fn recover(fixture: &mut Fixture, model: &Arc<Mutex<Model>>) -> bool {
    let Some(rebuild) = fixture
        .store
        .transact(|write| recover_world_unattended(write.tx, write.blobs, LOUPIST, AT + 2_000))
        .unwrap()
    else {
        return false;
    };
    let rebuilt = drive_model(fixture, &rebuild.job_id, model);
    assert_eq!(rebuilt.status, graph_jobs::JOB_COMPLETED);
    // The rebuild clears the quarantine in the saved settings.
    fixture.settings.quarantined_generations = fixture
        .store
        .read(|read| load_settings(read.tx, LOUPIST))
        .unwrap()
        .quarantined_generations;
    true
}

fn node_names(fixture: &Fixture) -> Vec<String> {
    let mut names: Vec<String> = fixture
        .body()
        .nodes
        .into_iter()
        .map(|node| node.name)
        .collect();
    names.sort();
    names
}

fn source_status(fixture: &Fixture, job: &GraphJobView) -> String {
    let record = &job
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id;
    fixture
        .store
        .transact(|write| write.source_processing(LOUPIST, record))
        .unwrap()
        .status
}

/// Chunker 2, as shipped: the chunk is sent again unchanged and charged again,
/// the second timeout quarantines the World, the chunk after it parks as if
/// its allowance were spent, the unattended rebuild retires the chunk and the
/// rest of the Source publishes. The Source reports the retired chunk.
#[test]
fn a_chunk_cut_by_version_two_is_sent_again_unchanged_then_retired() {
    let mut fixture = Fixture::new();
    let model = Arc::new(Mutex::new(Model::default()));
    let request = fixture.source_request("Segment report", &source());
    let first = fixture
        .store
        .transact(|write| {
            graph_jobs::accept_cut(write.tx, write.blobs, &fixture.settings, request, 2)
        })
        .unwrap();
    let jobs = chunks(&fixture);
    assert_eq!(jobs.len(), 3, "prose, the table, prose");
    assert!(jobs.iter().all(|job| job.document.chunker == 2));
    assert!(cells(&jobs[1].document.body) > CELL_LIMIT);
    let allowance = first.document.extraction.max_llm_calls;

    assert_eq!(
        step(&mut fixture, &model).unwrap().status,
        graph_jobs::JOB_COMPLETED
    );
    // The table chunk times out, and its whole attempt runs once more.
    let retried = step(&mut fixture, &model).unwrap();
    assert_eq!(retried.status, graph_jobs::JOB_QUEUED);
    assert_eq!(retried.document.interrupted_attempts, 1);
    let after_first = retried.document.extraction.max_llm_calls;
    let quarantined = step(&mut fixture, &model).unwrap();
    assert_eq!(quarantined.status, graph_jobs::JOB_RECONCILE);
    let after_second = quarantined.document.extraction.max_llm_calls;
    {
        let model = model.lock().unwrap();
        let table: Vec<&EdgeCall> = model
            .edge_calls
            .iter()
            .filter(|call| call.timed_out)
            .collect();
        assert_eq!(table.len(), 2, "sent twice");
        assert_eq!(table[0].passage, table[1].passage, "with the same input");
    }
    // Each timed-out attempt stays charged to the Source's allowance.
    assert!(after_first < allowance && after_second < after_first);
    assert!(fixture
        .settings
        .quarantined_generations
        .contains(&quarantined.document.generation_id));
    // The last chunk is claimed behind it, finds no calls handed on, and
    // parks as if the Source had used its allowance.
    let parked = step(&mut fixture, &model).unwrap();
    assert_eq!(parked.status, graph_jobs::JOB_PAUSED);
    assert_eq!(parked.document.extraction.max_llm_calls, 0);

    assert!(recover(&mut fixture, &model));
    let jobs = chunks(&fixture);
    let retired = &jobs[1];
    assert_eq!(retired.status, graph_jobs::JOB_RECONCILED);
    let read = fixture
        .store
        .read(|read| graph_jobs::get_processing_job(read.tx, LOUPIST, &retired.job_id))
        .unwrap();
    assert_eq!(read.status, "timed_out");
    // The rebuild requeues it; it runs on the calls the retired chunk left.
    assert_eq!(jobs[2].status, graph_jobs::JOB_QUEUED);
    assert_ne!(
        jobs[2].document.generation_id,
        retired.document.generation_id
    );
    fixture.store.transact(|write| {
        let budget = retired.document.extraction.max_llm_calls;
        assert_eq!(graph_jobs::dispatch_calls(write.tx, &jobs[2])?, budget);
        // A Pass 1 folder can already contain this rebased tail on upgrade.
        write.tx.execute(
            "UPDATE knowledge_graph_outbox SET payload_json = json_remove(payload_json, '$.chainGenerationId')
             WHERE job_id = ?1",
            [&jobs[2].job_id],
        )?;
        graph_jobs::recover_interrupted(write.tx)?;
        let waiting = graph_jobs::get_job(write.tx, LOUPIST, &jobs[2].job_id)?;
        assert_eq!(graph_jobs::dispatch_calls(write.tx, &waiting)?, budget);
        assert!(graph_jobs::queued_runnable(write.tx)?.iter().any(|job| job.job_id == waiting.job_id));
        Ok(())
    }).unwrap();
    let tail = step(&mut fixture, &model).unwrap();
    assert_eq!(tail.status, graph_jobs::JOB_COMPLETED);
    assert!(tail.document.extraction.max_llm_calls > 0);
    assert!(step(&mut fixture, &model).is_none(), "nothing is stuck");
    // The prose chunks published; no row of the table did.
    let names = node_names(&fixture);
    assert!(names.contains(&"Lotus Retail".to_string()));
    assert!(names.contains(&"青葉精工".to_string()));
    assert!(ROW_COMPANIES
        .iter()
        .all(|row| !names.contains(&row.to_string())));
    // The retired chunk outranks the chunk that completed after it.
    assert_eq!(source_status(&fixture, &first), "timed_out");
}

/// Every row of `rows` data rows appears in exactly one published passage.
fn rows_published_once(model: &Model, rows: usize) {
    let mut seen = vec![0; rows];
    for call in model.edge_calls.iter().filter(|call| !call.timed_out) {
        for row in data_rows(&call.passage) {
            let index: usize = row[2..5].parse().unwrap();
            seen[index] += 1;
        }
    }
    assert!(seen.iter().all(|count| *count == 1), "{seen:?}");
}

/// No timed-out passage is ever sent again.
fn never_resent(model: &Model) {
    for (at, call) in model.edge_calls.iter().enumerate() {
        if call.timed_out {
            assert!(
                model.edge_calls[at + 1..]
                    .iter()
                    .all(|later| later.passage != call.passage),
                "a timed-out passage was sent again"
            );
        }
    }
}

#[test]
fn a_timed_out_table_chunk_is_split_in_half_and_every_row_is_read_once() {
    let mut fixture = Fixture::new();
    let model = Arc::new(Mutex::new(Model::default()));
    let first = fixture.queue("Segment report", &source());
    let allowance = first.document.extraction.max_llm_calls;
    let initial = chunks(&fixture);
    assert!(initial.iter().all(|job| job.document.chunker == 3));
    assert_eq!(initial.len(), 3);
    let table = &initial[1].document;
    let original = source();
    let true_text: String = original
        .chars()
        .skip(table.char_start.unwrap() as usize)
        .take((table.char_end.unwrap() - table.char_start.unwrap()) as usize)
        .collect();
    assert!(true_text.starts_with("| Segment |"));
    assert!(table.body.ends_with(&true_text));
    assert!(table.body.contains("(単位：百万円)"));
    assert_eq!(table.body.matches("| Segment |").count(), 1);
    settle(&mut fixture, &model);
    let jobs = chunks(&fixture);
    assert_eq!(jobs.len(), 4, "the table chunk became two halves");
    assert!(jobs
        .iter()
        .all(|job| job.status == graph_jobs::JOB_COMPLETED));
    for pair in jobs.windows(2) {
        assert_eq!(pair[0].document.char_end, pair[1].document.char_start);
    }
    assert_eq!(jobs[1].document.chunk_index, jobs[2].document.chunk_index);
    assert!(
        jobs.iter()
            .map(|job| job.document.extraction.max_embedding_calls)
            .sum::<u32>()
            <= initial
                .iter()
                .map(|job| job.document.extraction.max_embedding_calls)
                .sum::<u32>(),
    );
    let model = model.lock().unwrap();
    rows_published_once(&model, ROWS);
    never_resent(&model);
    // The unit fell in the prior prose chunk. Both halves still read it.
    let halves: Vec<&EdgeCall> = model
        .edge_calls
        .iter()
        .filter(|call| !call.timed_out && !data_rows(&call.passage).is_empty())
        .collect();
    assert_eq!(halves.len(), 2);
    for half in &halves {
        assert!(half.passage.contains("| Segment |"));
        assert_eq!(cells(&half.passage), ROWS * COLUMNS / 2);
        assert!(half.passage.contains("(単位：百万円)"));
    }
    assert!(model.llm_calls <= allowance);
    assert!(fixture.settings.quarantined_generations.is_empty());
    let names = node_names(&fixture);
    assert!(ROW_COMPANIES
        .iter()
        .all(|row| names.contains(&row.to_string())));
    assert_eq!(source_status(&fixture, &first), "completed");
}

#[test]
fn a_split_obeys_settings_saved_during_the_timed_out_attempt() {
    for pause in [true, false] {
        let mut fixture = Fixture::new();
        let first = fixture.queue("Segment table", &wide_table(12));
        let mut changed = fixture.settings.clone();
        changed.paused = pause;
        changed.enrichment_enabled = pause;
        let mut model = Model::reading(15);
        runtime()
            .block_on(world_extract::drive_job(
                &fixture.store,
                &mut fixture.settings,
                &first.job_id,
                "fixture",
                AT + 1_000,
                &[],
                &assets(),
                |request: Value| {
                    let answer = model.answer(&request);
                    if answer.body["status"] == "timed_out" {
                        fixture
                            .store
                            .transact(|write| {
                                graph_jobs::store_settings(write.tx, LOUPIST, &changed)
                            })
                            .unwrap();
                    }
                    std::future::ready(answer)
                },
            ))
            .unwrap();
        let halves = chunks(&fixture);
        assert_eq!(halves.len(), 2);
        let expected = if pause {
            graph_jobs::JOB_PAUSED
        } else {
            graph_jobs::JOB_CANCELLED
        };
        assert!(halves.iter().all(|half| half.status == expected));
        assert_eq!(
            halves
                .iter()
                .map(|half| half.document.extraction.max_embedding_calls)
                .sum::<u32>()
                + model.embedding_calls,
            first.document.extraction.max_embedding_calls,
        );
    }
}

#[test]
fn a_part_at_the_floor_that_times_out_is_left_out_and_reported() {
    let mut fixture = Fixture::new();
    // The unit line and twelve rows are thirteen pieces: they halve to six and
    // seven, then to parts of three or four, the floor. Two rows read 20 cells.
    let model = Arc::new(Mutex::new(Model::reading(15)));
    let first = fixture.queue("Segment table", &wide_table(12));
    settle(&mut fixture, &model);
    let jobs = chunks(&fixture);
    assert_eq!(jobs.len(), 4);
    let rows: usize = jobs
        .iter()
        .map(|job| data_rows(&job.document.body).len())
        .sum();
    assert_eq!(rows, 12, "the parts hold the table's rows once");
    for job in &jobs {
        assert_eq!(job.status, graph_jobs::JOB_RECONCILED);
        let read = fixture
            .store
            .read(|read| graph_jobs::get_processing_job(read.tx, LOUPIST, &job.job_id))
            .unwrap();
        assert_eq!(read.status, "timed_out");
    }
    let model = model.lock().unwrap();
    never_resent(&model);
    assert_eq!(model.edge_calls.len(), 1 + 2 + 4);
    assert!(model.edge_calls.iter().all(|call| call.timed_out));
    assert!(fixture.settings.quarantined_generations.is_empty());
    assert_eq!(source_status(&fixture, &first), "timed_out");
    assert!(node_names(&fixture).is_empty());
}

#[test]
fn splitting_never_spends_more_than_the_sources_allowance() {
    let mut fixture = Fixture::new();
    fixture.settings.max_llm_calls = 32;
    // Every part down to the floor times out: the allowance ends the halving.
    let model = Arc::new(Mutex::new(Model::reading(10)));
    let first = fixture.queue("Segment report", &source());
    let allowance = first.document.extraction.max_llm_calls;
    settle(&mut fixture, &model);
    let model = model.lock().unwrap();
    never_resent(&model);
    assert!(model.llm_calls <= allowance, "{} calls", model.llm_calls);
    let jobs = chunks(&fixture);
    assert!(jobs.iter().any(|job| job.status == graph_jobs::JOB_PAUSED));
    assert!(jobs
        .iter()
        .all(|job| job.status != graph_jobs::JOB_QUEUED && job.status != graph_jobs::JOB_RUNNING));
    assert_eq!(source_status(&fixture, &first), "paused_budget");
}

#[test]
fn an_explicit_source_retry_reads_only_the_unpublished_tail_after_a_figure_call() {
    let mut fixture = Fixture::new();
    fixture.settings.max_llm_calls = 4;
    let first = fixture.queue("Segment report", &format!("{REVENUE}\n\n{}", source()));
    let model = Arc::new(Mutex::new(Model::default()));
    settle(&mut fixture, &model);
    let published = chunks(&fixture)[0].clone();
    assert_eq!(published.status, graph_jobs::JOB_COMPLETED);
    assert_eq!(source_status(&fixture, &first), "paused_budget");
    assert!(fixture
        .body()
        .claims
        .iter()
        .any(|claim| claim.proposition == REVENUE));
    {
        let model = model.lock().unwrap();
        assert_eq!(model.figure_calls, 1);
        assert_eq!(model.llm_calls, 4, "the Figures call spent the fourth call");
    }
    fixture.store =
        KnowledgeStore::open(fixture._directory.path().join("knowledge.sqlite")).unwrap();
    fixture.settings.max_llm_calls = graph_jobs::DEFAULT_LLM_CALLS;
    fixture
        .store
        .transact(|write| graph_jobs::resume_processing(write.tx, &mut fixture.settings, LOUPIST))
        .unwrap();
    settle(&mut fixture, &model);
    assert_eq!(
        model.lock().unwrap().llm_calls,
        4,
        "no automatic recharge after restart"
    );
    let source_id = &first
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id;
    let tail = fixture
        .store
        .transact(|write| {
            graph_jobs::retry_source_processing(write.tx, &fixture.settings, LOUPIST, source_id)
        })
        .unwrap();
    assert_ne!(tail.job_id, published.job_id);
    assert_eq!(
        tail.document.extraction.max_llm_calls,
        graph_jobs::DEFAULT_LLM_CALLS
    );
    settle(&mut fixture, &model);
    assert_eq!(source_status(&fixture, &first), "completed");
    let current = chunks(&fixture);
    assert_eq!(current[0].job_id, published.job_id);
    assert_eq!(current[0].document, published.document);
    let model = model.lock().unwrap();
    assert!(model.llm_calls <= 4 + graph_jobs::DEFAULT_LLM_CALLS);
    assert_eq!(model.figure_calls, 1);
    assert_eq!(
        model
            .edge_calls
            .iter()
            .filter(|call| call.passage.contains(REVENUE))
            .count(),
        1
    );
    rows_published_once(&model, ROWS);
    never_resent(&model);
}

/// The stage log records of `jobs`, read from `path`. Other tests running at
/// the same time may log there too.
fn logged(path: &std::path::Path, jobs: &[GraphJobView]) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|record| jobs.iter().any(|job| record["job"] == job.job_id.as_str()))
        .collect()
}

#[test]
fn the_stage_log_records_each_timed_out_call_and_what_became_of_its_chunk() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("stages.jsonl");
    std::env::set_var("LOUPIST_WORLD_STAGE_LOG", &path);
    let mut split = Fixture::new();
    let model = Arc::new(Mutex::new(Model::default()));
    split.queue("Segment report", &source());
    settle(&mut split, &model);
    let mut floor = Fixture::new();
    let model = Arc::new(Mutex::new(Model::reading(15)));
    floor.queue("Segment table", &wide_table(12));
    settle(&mut floor, &model);
    std::env::remove_var("LOUPIST_WORLD_STAGE_LOG");

    let records = logged(&path, &chunks(&split));
    let calls: Vec<&Value> = records
        .iter()
        .filter(|record| record["kind"] == "llm" && record["outcome"] == "timed_out")
        .collect();
    assert_eq!(calls.len(), 1, "{records:?}");
    assert_eq!(calls[0]["stage"], "extract_edges");
    assert!(calls[0]["ms"].is_u64());
    let table = &chunks(&split)[1];
    let outcomes: Vec<&Value> = records
        .iter()
        .filter(|record| record["kind"] == "chunk")
        .collect();
    assert_eq!(outcomes.len(), 1, "{records:?}");
    let outcome = outcomes[0];
    assert_eq!(outcome["job"], table.job_id.as_str());
    assert_eq!(outcome["outcome"], "split");
    assert_eq!(outcome["chunk"], 1);
    assert_eq!(outcome["rows"], ROWS);
    assert_eq!(outcome["columns"], COLUMNS);
    assert!(outcome["ms"].is_u64());
    let start = table.document.char_start.unwrap();
    let end = chunks(&split)[2].document.char_end.unwrap();
    assert_eq!(outcome["chars"], json!([start, end]));
    assert_eq!(
        outcome["halves"],
        json!([
            [start, table.document.char_end],
            [table.document.char_end, end]
        ])
    );

    let records = logged(&path, &chunks(&floor));
    let outcomes: Vec<&str> = records
        .iter()
        .filter(|record| record["kind"] == "chunk")
        .map(|record| record["outcome"].as_str().unwrap())
        .collect();
    assert_eq!(outcomes.iter().filter(|o| **o == "split").count(), 3);
    assert_eq!(outcomes.iter().filter(|o| **o == "left_out").count(), 4);
    assert!(records
        .iter()
        .filter(|record| record["outcome"] == "left_out")
        .all(|record| record["halves"].is_null() && record["columns"] == COLUMNS));
}

#[tokio::test]
async fn waiting_for_a_worker_cannot_charge_or_split_an_unsent_chunk() {
    use std::sync::atomic::{AtomicI32, Ordering};
    use std::time::Duration;

    let mut fixture = Fixture::new();
    fixture.settings.timeout_ms = 1_000;
    let job = fixture.queue("Segment results", &wide_table(18));
    let account = Arc::new(AtomicI32::new(0));
    let counter = account.clone();
    let view = world_extract::drive_job_with_account(
        &fixture.store,
        &mut fixture.settings,
        &job.job_id,
        "fixture",
        AT + 1_000,
        &[],
        &assets(),
        None,
        None,
        move |_, delta| {
            counter.fetch_add(delta, Ordering::SeqCst);
            Ok(())
        },
        |request, _| async move {
            // The pool can return without dispatch after the execution
            // deadline would have fired at the caller.
            tokio::time::sleep(Duration::from_millis(
                request["timeout_ms"].as_u64().unwrap() + 250,
            ))
            .await;
            InferenceReply {
                disposition: InferenceDisposition::NotSent,
                body: json!({"status": "not_sent"}),
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(account.load(Ordering::SeqCst), 0);
    assert_eq!(view.status, graph_jobs::JOB_QUEUED);
    assert_eq!(
        view.document.extraction.max_llm_calls,
        job.document.extraction.max_llm_calls
    );
    assert_eq!(view.document.unsent_attempts, 1);
    assert_eq!(view.document.char_start, job.document.char_start);
    assert_eq!(view.document.char_end, job.document.char_end);
    assert_eq!(fixture.store.graph_jobs(LOUPIST).unwrap().len(), 1);
}

/// Use the scheduler's ordered claim, durable Map cache, Reduce and publication.
fn drive_lane(f: &mut Fixture, model: &mut Model) {
    let runtime = runtime();
    for _ in 0..160 {
        let Some(job) = f
            .store
            .read(|r| graph_jobs::queued_runnable(r.tx))
            .unwrap()
            .into_iter()
            .next()
        else {
            return;
        };
        let claimed =
            match graph_jobs::claim_lane_head(&f.store, &f.settings, &job.job_id, AT + 500, &[])
                .unwrap()
            {
                graph_jobs::GraphJobClaim::Acquired(job) => job,
                graph_jobs::GraphJobClaim::Existing(job)
                    if job.status == graph_jobs::JOB_PAUSED =>
                {
                    continue
                }
                graph_jobs::GraphJobClaim::Existing(job) => {
                    panic!("unexpected queue hold {}", job.status)
                }
            };
        runtime
            .block_on(world_extract::drive_preclaimed(
                &f.store,
                &mut f.settings,
                &job.job_id,
                "fixture",
                AT + 501,
                &[],
                &assets(),
                Some(claimed),
                None,
                None,
                |_, _| Ok(()),
                |request, _| std::future::ready(model.answer(&request)),
            ))
            .unwrap();
    }
    panic!("queue made no bounded progress");
}

#[test]
fn dense_statement_restarts_from_legacy_allowances_and_opens_last_citation() {
    let mut f = Fixture::new();
    let defaults = f.settings.clone();
    f.settings.max_llm_calls = 32;
    f.settings.max_embedding_calls = 64;
    f.store
        .transact(|w| graph_jobs::store_settings(w.tx, LOUPIST, &f.settings))
        .unwrap();
    let original = format!(
        "{}{}{}{}",
        prose("Introduction", 6999),
        wide_table(24 * 64),
        prose("Lotus Retail", 6500),
        REVENUE
    );
    let first = f.queue("Dense segment statements", &original);
    let binding = first.document.source_binding.as_ref().unwrap();
    let count = chunks(&f).len();
    assert!(
        count > 64,
        "the legacy embedding split leaves just one batch per early chunk"
    );
    let mut model = Model::reading(usize::MAX);
    drive_lane(&mut f, &mut model);
    let before = chunks(&f);
    let published: Vec<_> = before
        .iter()
        .filter(|j| j.status == graph_jobs::JOB_COMPLETED)
        .collect();
    assert!(!published.is_empty());
    let stop = before
        .iter()
        .find(|j| j.status == graph_jobs::JOB_PAUSED && j.document.map_cache.is_some())
        .unwrap();
    let reason = f
        .store
        .transact(|w| w.source_processing(LOUPIST, &binding.source_record_id))
        .unwrap();
    assert_eq!(reason.job_id.as_deref(), Some(stop.job_id.as_str()));
    assert_eq!(
        reason.failure.unwrap().kind,
        graph_jobs::JobFailureKind::EmbeddingAllowance
    );
    // Encode the exact old row shape. A stopped Reduce had its local share at zero,
    // a valid Map, no recorded failure kind, and parked its unstarted followers.
    f.store.transact(|w| {
        w.tx.execute("UPDATE app_settings SET data_json=json_remove(data_json,'$.allowanceVersion') WHERE id=?1",
            [format!("world_processing:{LOUPIST}")])?;
        w.tx.execute("UPDATE knowledge_graph_outbox SET payload_json=json_remove(payload_json,'$.sourceAllowanceVersion','$.failure')
                      WHERE status IN ('queued','paused_budget')", [])?;
        Ok(())
    }).unwrap();
    f.store = KnowledgeStore::open(f._directory.path().join("knowledge.sqlite")).unwrap();
    f.store
        .transact(|w| graph_jobs::recover_interrupted(w.tx))
        .unwrap();
    f.settings = f
        .store
        .read(|r| graph_jobs::load_settings(r.tx, LOUPIST))
        .unwrap();
    assert_eq!(f.settings, defaults);
    let funded = chunks(&f);
    let resumed = funded.iter().find(|j| j.job_id == stop.job_id).unwrap();
    assert_eq!(resumed.status, graph_jobs::JOB_QUEUED);
    assert!(!resumed.document.user_attempt);
    assert_eq!(resumed.document.map_cache, stop.document.map_cache);
    for job in published {
        assert_eq!(f.store.graph_job(LOUPIST, &job.job_id).unwrap(), *job);
    }
    f.store
        .transact(|w| graph_jobs::recover_interrupted(w.tx))
        .unwrap();
    assert_eq!(chunks(&f), funded, "restart cannot grant twice");
    drive_lane(&mut f, &mut model);
    let done = chunks(&f);
    assert!(done.iter().all(|j| j.status == graph_jobs::JOB_COMPLETED));
    assert!(
        model.llm_calls > 32 && model.embedding_calls > 64,
        "{} model, {} embedding",
        model.llm_calls,
        model.embedding_calls
    );
    assert_eq!(
        done.iter()
            .map(|j| j.document.extraction.max_llm_calls)
            .sum::<u32>()
            + model.llm_calls,
        defaults.max_llm_calls
    );
    assert_eq!(
        done.iter()
            .map(|j| j.document.extraction.max_embedding_calls)
            .sum::<u32>()
            + model.embedding_calls,
        defaults.max_embedding_calls
    );
    let body = f.body();
    let citation = &body
        .claims
        .iter()
        .find(|claim| claim.proposition == REVENUE)
        .unwrap()
        .evidence[0];
    let passage = citation.passage.as_ref().unwrap();
    assert_eq!(passage.chunk_index as usize, count - 1);
    let head = f.head();
    f.store
        .read(|r| {
            let (target, _) =
                r.world_source_revision(LOUPIST, &f.world, &head, &citation.span_id)?;
            assert_eq!(target.revision_id, binding.source_revision_id);
            let (bytes, _) = r.read_revision_span_bytes(
                &target.record_id,
                &target.span_id,
                &crate::util::sha256(original.as_bytes()),
            )?;
            let opened: String = std::str::from_utf8(&bytes)
                .unwrap()
                .chars()
                .skip(passage.char_start as usize)
                .take((passage.char_end - passage.char_start) as usize)
                .collect();
            assert!(opened.contains(REVENUE));
            Ok(())
        })
        .unwrap();
    eprintln!(
        "{count} chunks, {} model requests, {} local embedding batches",
        model.llm_calls, model.embedding_calls
    );
}

#[test]
fn an_explicit_32_model_ceiling_still_parks_a_dense_statement_after_restart() {
    let mut f = Fixture::new();
    f.settings.max_llm_calls = 32;
    f.store
        .transact(|w| graph_jobs::store_settings(w.tx, LOUPIST, &f.settings))
        .unwrap();
    let job = f.queue("Financial statements", &wide_table(24 * 25));
    let source = &job.document.source_binding.unwrap().source_record_id;
    let mut model = Model::reading(usize::MAX);
    drive_lane(&mut f, &mut model);
    let stop = f
        .store
        .read(|r| r.source_processing(LOUPIST, source))
        .unwrap();
    assert_eq!(stop.status, graph_jobs::JOB_PAUSED);
    assert_eq!(
        stop.failure.unwrap().kind,
        graph_jobs::JobFailureKind::ModelAllowance
    );
    assert_eq!(model.llm_calls, 32);
    f.store = KnowledgeStore::open(f._directory.path().join("knowledge.sqlite")).unwrap();
    f.store
        .transact(|w| graph_jobs::recover_interrupted(w.tx))
        .unwrap();
    drive_lane(&mut f, &mut model);
    assert_eq!(model.llm_calls, 32);
}
