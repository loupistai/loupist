//! The in-process World job, the derived index and World search, end to end
//! against a scripted model and the real local embedding model.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::knowledge::graph_inference::{InferenceDisposition, InferenceReply};
use crate::knowledge::graph_jobs::{self, GraphJobView, GraphProcessingSettings};
use crate::knowledge::lens_page::{
    AnchorInput, Basis, BasisRef, FilingOrigin, LensOp, PageDelta, PageKind, PageTarget, SectionKey,
};
use crate::knowledge::world_extract::{self, index};
use crate::knowledge::{
    Authorship, Coverage, CreateRecord, KnowledgeStore, RecordKind, RepresentationRole,
    RetainMaterial, RetainSource, SealWorld, Selector, SourceClass, WorldSnapshotBody,
};

mod coalesced;
mod derived;
mod figures;
mod map_reduce;
mod settings_changes;
mod structured_figures;
mod timeouts;

const LOUPIST: &str = "loupist-extract";
const AT: i64 = 1_760_000_000_000;

fn assets() -> PathBuf {
    crate::knowledge::staged_embed_assets()
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

struct Fixture {
    store: KnowledgeStore,
    settings: GraphProcessingSettings,
    world: String,
    _directory: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        Self::with_store(directory, store)
    }

    fn with_store(directory: tempfile::TempDir, store: KnowledgeStore) -> Self {
        let world = store
            .create_record(CreateRecord {
                loupist_id: LOUPIST.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: AT,
            })
            .unwrap();
        store
            .seal_world(SealWorld {
                loupist_id: LOUPIST.into(),
                record_id: world.record_id.clone(),
                expected_revision_id: None,
                at_ms: AT,
                nodes: vec![],
                claims: vec![],
                annotations: vec![],
                dependencies: vec![],
            })
            .unwrap();
        Self {
            store,
            settings: GraphProcessingSettings {
                enrichment_enabled: true,
                helper_provider: Some("fixture".into()),
                helper_model: Some("fixture-local".into()),
                ..GraphProcessingSettings::default()
            },
            world: world.record_id,
            _directory: directory,
        }
    }

    fn head(&self) -> String {
        self.store
            .read(|read| read.owned_record(LOUPIST, &self.world))
            .unwrap()
            .revision_id
            .unwrap()
    }

    fn body(&self) -> WorldSnapshotBody {
        let revision = self.store.get_revision(LOUPIST, &self.head()).unwrap();
        serde_json::from_value(revision.payload).unwrap()
    }

    /// Retain one Source and queue its World job against the current head.
    fn queue(&self, title: &str, body: &str) -> GraphJobView {
        self.store
            .graph_accept_episode(&self.settings, self.source_request(title, body))
            .unwrap()
    }

    fn source_request(&self, title: &str, body: &str) -> graph_jobs::AddToWorld {
        self.authored_request(title, body, Authorship::Publisher)
    }

    fn authored_request(
        &self,
        title: &str,
        body: &str,
        authorship: Authorship,
    ) -> graph_jobs::AddToWorld {
        let record = self
            .store
            .create_record(CreateRecord {
                loupist_id: LOUPIST.into(),
                kind: RecordKind::Source,
                title: title.into(),
                at_ms: AT,
            })
            .unwrap();
        let retained = self
            .store
            .retain_source(RetainSource {
                origin: None,
                loupist_id: LOUPIST.into(),
                record_id: record.record_id.clone(),
                expected_revision_id: None,
                at_ms: AT,
                source_id: None,
                title: title.into(),
                source_class: if authorship == Authorship::User {
                    SourceClass::UserStatement
                } else {
                    SourceClass::PublisherDocument
                },
                origin_locator: "https://example.test/note".into(),
                provider_identity: "example-publisher".into(),
                authorship,
                coverage: Coverage::IncludedFull,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                publication_time: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: "doc".into(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: body.as_bytes().to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: body.len() as u64,
                    },
                    context_note: "exact retained range".into(),
                }),
            })
            .unwrap();
        graph_jobs::AddToWorld {
            loupist_id: LOUPIST.into(),
            world_record_id: self.world.clone(),
            world_revision_id: self.head(),
            source_record_id: record.record_id,
            source_revision_id: retained.revision_id,
            span_id: retained.span_id.unwrap(),
            at_ms: AT,
            binding_role: "extracted_from".into(),
        }
    }

    fn stamp(&self) -> Option<String> {
        self.store
            .read(|read| index::stamp(read.tx, LOUPIST, &self.world))
            .unwrap()
            .map(|(revision, _)| revision)
    }

    fn index_rows(&self) -> (i64, i64, i64) {
        self.store
            .read(|read| {
                let count = |table: &str| -> i64 {
                    read.tx
                        .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                            row.get(0)
                        })
                        .unwrap_or(-1)
                };
                Ok((
                    count("world_index_nodes"),
                    count("world_index_claims"),
                    count("world_index_claim_text"),
                ))
            })
            .unwrap()
    }
}

/// A scripted World model: replies by response schema, failures by stage.
#[derive(Default)]
struct Script {
    replies: HashMap<String, VecDeque<Value>>,
    fail: HashMap<String, InferenceDisposition>,
    calls: Vec<String>,
    /// Extracted spellings the model resolves to an existing node's name.
    same_as: HashMap<String, String>,
    /// Required evidence and policy text on a scripted relation extraction.
    required_edge_text: Vec<String>,
    /// The messages of each relation resolution call, in order.
    resolution_messages: Vec<String>,
}

impl Script {
    fn reply(&mut self, title: &str, value: Value) {
        self.replies
            .entry(title.to_string())
            .or_default()
            .push_back(value);
    }

    fn answer(&mut self, request: &Value) -> InferenceReply {
        if request["kind"] == "embedding" {
            let inputs: Vec<String> = request["inputs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item.as_str().unwrap().to_string())
                .collect();
            let vectors =
                crate::knowledge::graph_inference::embed_local_batch(&assets(), &inputs).unwrap();
            return InferenceReply {
                disposition: InferenceDisposition::Completed,
                body: json!({"status": "ok", "json_object": null, "vectors": vectors}),
            };
        }
        let title = request["response_schema"]["title"]
            .as_str()
            .unwrap_or("")
            .to_string();
        self.calls.push(title.clone());
        if title == "EdgeDuplicate" || title == "EdgeResolutionBatch" {
            self.resolution_messages
                .push(request["messages"].to_string());
        }
        if title == "ExtractedEdges" {
            let messages = request["messages"].to_string();
            for text in &self.required_edge_text {
                assert!(messages.contains(text), "missing extraction text: {text}");
            }
        }
        if let Some(disposition) = self.fail.get(&title) {
            return InferenceReply {
                disposition: disposition.clone(),
                body: json!({"status": "uncertain"}),
            };
        }
        let value = match title.as_str() {
            "NodeResolutions" => resolve_by_name(request, &self.same_as),
            // A batch of relation resolutions finds nothing to merge or end unless scripted.
            "EdgeResolutionBatch" if !self.replies.contains_key(&title) => request
                ["response_schema"]["required"]
                .as_array()
                .unwrap()
                .iter()
                .map(|case| {
                    (
                        case.as_str().unwrap().to_string(),
                        json!({"duplicate_facts": [], "contradicted_facts": []}),
                    )
                })
                .collect::<serde_json::Map<_, _>>()
                .into(),
            // The figure stage structures nothing unless scripted.
            "FigureBatch" if !self.replies.contains_key(&title) => json!({"figures": []}),
            _ => self
                .replies
                .get_mut(&title)
                .and_then(VecDeque::pop_front)
                .unwrap_or_else(|| panic!("no scripted reply for {title}")),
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

/// Answer `dedupe_nodes` by name: a candidate with the same name, or the name
/// `same_as` maps the extracted one to, is the duplicate.
fn resolve_by_name(request: &Value, same_as: &HashMap<String, String>) -> Value {
    let user = request["messages"][1]["content"].as_str().unwrap();
    let between = |open: &str, close: &str| -> Value {
        let start = user.find(open).unwrap() + open.len();
        let end = start + user[start..].find(close).unwrap();
        serde_json::from_str(user[start..end].trim()).unwrap()
    };
    let entities = between("<ENTITIES>", "</ENTITIES>");
    let existing = between("<EXISTING ENTITIES>", "</EXISTING ENTITIES>");
    let resolutions: Vec<Value> = entities
        .as_array()
        .unwrap()
        .iter()
        .map(|entity| {
            let name = entity["name"].as_str().unwrap();
            let name = same_as.get(name).map_or(name, String::as_str);
            let duplicate = existing
                .as_array()
                .unwrap()
                .iter()
                .find(|candidate| candidate["name"] == name)
                .map_or(-1, |candidate| candidate["candidate_id"].as_i64().unwrap());
            json!({"id": entity["id"], "name": entity["name"], "duplicate_candidate_id": duplicate})
        })
        .collect();
    json!({"entity_resolutions": resolutions})
}

fn drive(
    fixture: &mut Fixture,
    job: &GraphJobView,
    script: &Arc<Mutex<Script>>,
    auth_mode: &str,
) -> GraphJobView {
    let script = script.clone();
    runtime()
        .block_on(world_extract::drive_job(
            &fixture.store,
            &mut fixture.settings,
            &job.job_id,
            auth_mode,
            AT + 1_000,
            &[],
            &assets(),
            move |request: Value| {
                let reply = script.lock().unwrap().answer(&request);
                std::future::ready(reply)
            },
        ))
        .unwrap()
}

fn entities(names: &[&str]) -> Value {
    json!({"extracted_entities": names
        .iter()
        .map(|name| json!({"name": name, "entity_type_id": 1}))
        .collect::<Vec<_>>()})
}

fn relation(source: &str, target: &str, kind: &str, fact: &str) -> Value {
    json!({"source_entity_name": source, "target_entity_name": target, "relation_type": kind, "fact": fact})
}

/// An ordinary extraction on an existing World, with a fixed local reply.
pub(crate) fn repeat_filed_fact(
    store: &KnowledgeStore,
    request: graph_jobs::AddToWorld,
    from: &str,
    to: &str,
    kind: &str,
    fact: &str,
) -> GraphJobView {
    let mut script = Script::default();
    script.reply("ExtractedEntities", entities(&[from, to]));
    script.reply(
        "ExtractedEdges",
        json!({"edges": [relation(from, to, kind, fact)]}),
    );
    script.reply("CoreAttributeBatch", json!({"entities":[]}));
    script.reply("SummarizedEntities", json!({"summaries":[]}));
    let mut settings = GraphProcessingSettings {
        enrichment_enabled: true,
        helper_provider: Some("fixture".into()),
        helper_model: Some("fixture-local".into()),
        ..Default::default()
    };
    let at = request.at_ms;
    store
        .transact(|w| graph_jobs::store_settings(w.tx, &request.loupist_id, &settings))
        .unwrap();
    let job = store.graph_accept_episode(&settings, request).unwrap();
    let script = Mutex::new(script);
    let finished = runtime()
        .block_on(world_extract::drive_job(
            store,
            &mut settings,
            &job.job_id,
            "fixture",
            at + 1,
            &[],
            &assets(),
            |request| std::future::ready(script.lock().unwrap().answer(&request)),
        ))
        .unwrap();
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED, "{finished:?}");
    assert!(finished.document.artifact_utf8.is_none());
    assert_eq!(finished.document.logical_digest.as_ref().unwrap().len(), 64);
    finished
}

const SUPPLY: &str = "Acme Corp supplies lithium cells to Beta Motors.";
const PARTNER: &str = "Acme Corp partners with Gamma Labs on solid-state cells.";

fn reading_rows(store: &KnowledgeStore) -> Vec<Value> {
    store.read(|w| {
        let mut statement = w.tx.prepare("SELECT json_object(
            'episode',e.episode_id,'job',e.job_id,'seal',e.sealed_revision_id,'previous',e.previous_revision_id,
            'source',e.source_record_id,'revision',e.source_revision_id,'span',e.span_id,
            'chunk',json_array(e.chunk_index,e.chunk_count,e.char_start,e.char_end),
            'projected',e.projection_at_ms,'completed',e.created_at_ms,'fact',hex(f.fact))
            FROM knowledge_world_episodes e LEFT JOIN knowledge_world_reading_facts f USING(episode_id)
            ORDER BY e.episode_id,f.fact")?;
        let mut saved = Vec::new();
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            saved.push(serde_json::from_str(&row.get::<_,String>(0)?)?);
        }
        Ok(saved)
    }).unwrap()
}

#[test]
fn a_completed_empty_reading_and_full_reading_survive_database_backup() {
    let mut fixture = Fixture::new();
    let (full, _, _) = two_sources(&mut fixture);
    let mut script = Script::default();
    script.reply("ExtractedEntities", entities(&[]));
    script.reply("ExtractedEdges", json!({"edges": []}));
    let job = fixture.queue("No relationships", "A blank cover page.");
    let script = Arc::new(Mutex::new(script));
    let result = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(result.status, graph_jobs::JOB_COMPLETED);
    // Pre-13 live episodes have the same chunk metadata and bounded changes,
    // but no host assertion set. Preserve a representative row in the same backup.
    fixture
        .store
        .transact(|w| {
            let source = &result
                .document
                .source_binding
                .as_ref()
                .unwrap()
                .source_record_id;
            let mut historical =
                crate::knowledge::world_episodes::by_source(w.tx, LOUPIST, source)?.remove(0);
            historical.episode_id = "historical-episode".into();
            historical.job_id = "historical-job".into();
            historical.sealed_revision_id = "historical-seal".into();
            w.insert_world_episode(&historical)
        })
        .unwrap();
    let sealed = reading_rows(&fixture.store);
    for original in [&full, &result] {
        let repeated = drive(&mut fixture, original, &script, "fixture");
        assert_eq!(
            repeated.document.sealed_revision_id,
            original.document.sealed_revision_id
        );
        assert_eq!(reading_rows(&fixture.store), sealed);
    }
    let source = fixture._directory.path().join("knowledge.sqlite");
    let backup = fixture._directory.path().join("restored.sqlite");
    let db = rusqlite::Connection::open(source).unwrap();
    db.execute("VACUUM INTO ?1", [backup.to_str().unwrap()])
        .unwrap();
    let restored = KnowledgeStore::open(backup).unwrap();
    let rows = reading_rows(&restored);
    assert_eq!(rows, reading_rows(&fixture.store));
    let complete_empty: Vec<_> = rows.iter().filter(|r| r["job"] == job.job_id).collect();
    assert_eq!(complete_empty.len(), 1);
    assert_eq!(complete_empty[0]["fact"], "");
    assert!(complete_empty[0]["projected"].as_i64().is_some());
    let historical = rows.iter().find(|r| r["job"] == "historical-job").unwrap();
    for field in ["source", "span", "chunk", "fact", "completed"] {
        assert_eq!(historical[field], complete_empty[0][field]);
    }
    assert!(historical["projected"].is_null());
    assert!(rows.iter().any(|r| r["fact"].as_str().unwrap().len() == 64));
    restored
        .transact(|w| {
            let rejected = w.tx.execute(
                "INSERT INTO knowledge_world_reading_facts
            SELECT episode_id,zeroblob(32) FROM knowledge_world_episodes WHERE job_id=?1",
                [&job.job_id],
            );
            assert!(
                rejected.is_err(),
                "a later writer cannot add to a completed empty reading"
            );
            Ok(())
        })
        .unwrap();
    assert_eq!(rows, reading_rows(&restored));
}

#[test]
fn a_dense_ordinary_publication_keeps_its_digest_and_bounds_its_episode() {
    let mut fixture = Fixture::new();
    let products: Vec<_> = (0..257)
        .map(|i| {
            format!(
                "Type {}{}",
                char::from(b'A' + (i / 26) as u8),
                char::from(b'A' + (i % 26) as u8)
            )
        })
        .collect();
    let text = format!(
        "Acme supplies Beta the following products: {}.",
        products.join(", ")
    );
    let edges: Vec<_> = products
        .iter()
        .map(|name| relation("Acme", "Beta", "SUPPLIES", name))
        .collect();
    for (round, change) in ["created", "supported"].into_iter().enumerate() {
        let mut script = Script::default();
        script.reply("ExtractedEntities", entities(&["Acme", "Beta"]));
        script.reply("ExtractedEdges", json!({"edges":edges}));
        script.reply("CoreAttributeBatch", json!({"entities":[]}));
        script.reply("SummarizedEntities", json!({"summaries":[]}));
        let job = fixture.queue(&format!("Dispatch list {round}"), &text);
        let completed = drive(&mut fixture, &job, &Arc::new(Mutex::new(script)), "fixture");
        assert_eq!(completed.status, graph_jobs::JOB_COMPLETED);
        let binding = completed.document.source_binding.as_ref().unwrap();
        let body = fixture.body();
        assert_eq!(body.claims.len(), 257);
        let ep = fixture
            .store
            .read(|w| {
                crate::knowledge::world_episodes::by_source(
                    w.tx,
                    LOUPIST,
                    &binding.source_record_id,
                )
            })
            .unwrap()
            .remove(0);
        assert_eq!(ep.job_id, completed.job_id);
        assert_eq!(ep.sealed_revision_id, fixture.head());
        let named = if round == 0 {
            &ep.changes.created
        } else {
            &ep.changes.supported
        };
        assert_eq!(named.len(), 256);
        assert_eq!(ep.changes.truncated.get(change), Some(&1));
        let omitted = body.claims.iter().find(|c| !named.contains(&c.id)).unwrap();
        assert!(omitted.evidence.iter().any(|b| b.span_id == ep.span_id));
        fixture
            .store
            .read(|w| {
                let (tick, count, accepted): (i64, i64, bool) = w.tx.query_row(
                    "SELECT projection_at_ms, COUNT(*), MAX(f.fact=?2)
                 FROM knowledge_world_episodes e
                 JOIN knowledge_world_reading_facts f USING(episode_id) WHERE e.episode_id=?1",
                    rusqlite::params![
                        ep.episode_id,
                        crate::knowledge::world_episodes::fact_key(omitted)?
                    ],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                assert_eq!(count, 257);
                assert!(accepted);
                let history =
                    crate::knowledge::world_changes::claim_lineage(w.tx, LOUPIST, &omitted.id)?;
                if round == 0 {
                    assert_eq!(omitted.recorded_at_ms, Some(tick));
                    assert_eq!(history["created"]["episodeId"], ep.episode_id);
                } else {
                    assert!(history["supported"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|line| line["episodeId"] == ep.episode_id));
                }
                Ok(())
            })
            .unwrap();
        assert!(completed.document.artifact_utf8.is_none());
        assert_eq!(completed.document.logical_digest.unwrap().len(), 64);
    }
}

#[test]
fn source_metric_labels_survive_publication_with_english_renderings() {
    let mut fixture = Fixture::new();
    let observations = [
        ("operating profit", "Acme Corp reported Q2 FY2026 operating profit of USD 11 million."),
        ("operating income", "Acme Corp reported Q2 FY2026 operating income of USD 10 million."),
        ("EBIT", "Acme Corp reported Q2 FY2026 EBIT of USD 9 million."),
        ("adjusted operating profit", "Acme Corp reported Q2 FY2026 adjusted operating profit of USD 8 million."),
        ("영업이익", "Acme Corp reported Q2 FY2026 영업이익 (operating profit) of KRW 13 billion."),
        ("조정 영업이익", "Acme Corp reported Q2 FY2026 조정 영업이익 (adjusted operating profit) of KRW 14 billion."),
        ("매출 비중", "Acme Corp reported Beta Motors' Q2 FY2026 매출 비중 (share of revenue) of 37%."),
    ];
    let source = "Acme Corp reported Q2 FY2026 operating profit USD 11 million, operating income USD 10 million, EBIT USD 9 million, and adjusted operating profit USD 8 million. Acme Corp의 2026 회계연도 2분기 영업이익은 130억 원, 조정 영업이익은 140억 원이며 Beta Motors의 매출 비중은 37%였다.";
    let mut script = Script {
        required_edge_text: vec![
            "Keep a measurement's metric name exactly as written in the Source".into(),
            "original wording and language".into(),
            "English rendering beside it".into(),
            "Never substitute a synonym, different accounting term or acronym".into(),
            source.into(),
        ],
        ..Script::default()
    };
    script.reply("ExtractedEntities", entities(&["Acme Corp"]));
    script.reply(
        "ExtractedEdges",
        json!({"edges": observations.iter().map(|(_, fact)| {
        relation("Acme Corp", "Acme Corp", "REPORTS", fact)
    }).collect::<Vec<_>>()}),
    );
    script.reply("CoreAttributeBatch", json!({"entities": []}));
    let script = Arc::new(Mutex::new(script));
    let job = fixture.queue("Bilingual metric labels", source);
    assert_eq!(
        drive(&mut fixture, &job, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    let body = fixture.body();
    assert_eq!(body.claims.len(), observations.len());
    for (label, fact) in observations {
        let published = body
            .claims
            .iter()
            .find(|claim| claim.proposition == fact)
            .unwrap();
        assert!(published.proposition.contains(label));
        assert_eq!(
            published.endpoints[0].node_id,
            published.endpoints[1].node_id
        );
        assert_eq!(published.evidence.len(), 1);
    }
}

#[test]
fn subject_measurement_claim_survives_publication_reingestion_and_reopen() {
    let mut fixture = Fixture::new();
    let script = Arc::new(Mutex::new(Script::default()));
    let fact = "Acme Corp reported Q4 FY2026 GAAP net income USD 42,960 million.";
    for _ in 0..2 {
        {
            let mut script = script.lock().unwrap();
            // A mistaken value node in extraction cannot reach the Map.
            script.reply("ExtractedEntities", json!({"extracted_entities": [
                {"name": "Acme Corp", "entity_type_id": 1},
                {"name": "Acme Corp Q4 FY2026 GAAP net income USD 42,960 million", "entity_type_id": 8}
            ]}));
            script.reply(
                "ExtractedEdges",
                json!({"edges": [relation("Acme Corp", "Acme Corp", "REPORTS", fact)]}),
            );
            script.reply("CoreAttributeBatch", json!({"entities": []}));
        }
        let job = fixture.queue("Reported earnings", fact);
        assert_eq!(
            drive(&mut fixture, &job, &script, "fixture").status,
            graph_jobs::JOB_COMPLETED
        );
        let body = fixture.body();
        assert_eq!(body.nodes.len(), 1);
        assert_eq!(body.claims.len(), 1);
        assert_eq!(body.claims[0].proposition, fact);
        assert_eq!(
            body.claims[0].endpoints[0].node_id,
            body.claims[0].endpoints[1].node_id
        );
        assert_eq!(fixture.index_rows(), (1, 1, 1));
    }
    assert_eq!(fixture.body().claims[0].evidence.len(), 2);
    let revision = fixture.head();
    let database = fixture._directory.path().join("knowledge.sqlite");
    drop(fixture.store);
    let reopened = KnowledgeStore::open(database).unwrap();
    let result = world_extract::query_world(
        &reopened,
        LOUPIST,
        &fixture.world,
        &revision,
        "Acme Corp net income Q4 FY2026",
        &assets(),
    )
    .unwrap()
    .unwrap();
    assert!(result.to_string().contains("42,960 million"));
    let stored: WorldSnapshotBody =
        serde_json::from_value(reopened.get_revision(LOUPIST, &revision).unwrap().payload).unwrap();
    assert_eq!(stored.nodes.len(), 1);
    assert_eq!(stored.claims.len(), 1);
}

#[test]
fn real_extraction_supports_the_same_disputed_claim_and_clear_keeps_both_witnesses() {
    use crate::commands::knowledge::world_corrections::{
        correct_claim, ClaimCorrectRequest, ClaimCorrection,
    };
    let directory = tempfile::tempdir().unwrap();
    let state = crate::app::AppState::for_test(directory.path().join("app"));
    crate::test_fixtures::create_folder_loupist(
        &state.store,
        LOUPIST,
        &directory.path().join("workspace"),
    );
    let store = KnowledgeStore::attach(
        state.store.clone(),
        crate::commands::knowledge::knowledge_blobs(&state).unwrap(),
    );
    let mut fixture = Fixture::with_store(directory, store);
    let script = Arc::new(Mutex::new(Script::default()));
    let submit = |id: &str, action, at| {
        correct_claim(
            &state,
            ClaimCorrectRequest {
                loupist_id: LOUPIST.into(),
                claim_id: id.into(),
                action,
            },
            at,
        )
        .unwrap()
    };
    let mut id = None;
    for index in 0..2 {
        {
            let mut model = script.lock().unwrap();
            model.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
            model.reply(
                "ExtractedEdges",
                json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
            );
            model.reply("CoreAttributeBatch", json!({"entities": []}));
        }
        let job = fixture.queue(&format!("Independent supply note {index}"), SUPPLY);
        assert_eq!(
            drive(&mut fixture, &job, &script, "fixture").status,
            graph_jobs::JOB_COMPLETED
        );
        let body = fixture.body();
        assert_eq!(body.claims.len(), 1);
        let claim = &body.claims[0];
        assert_eq!(claim.proposition, SUPPLY);
        if let Some(first) = &id {
            assert_eq!(&claim.id, first);
            assert!(claim.qualifier(crate::knowledge::USER_DISPUTE).is_some());
            assert_eq!(claim.evidence.len(), 2);
            submit(&claim.id, ClaimCorrection::Clear, AT + 3_000);
        } else {
            id = Some(claim.id.clone());
            assert_eq!(claim.evidence.len(), 1);
            submit(&claim.id, ClaimCorrection::Dispute, AT + 2_000);
        }
    }
    let cleared = &fixture.body().claims[0];
    assert_eq!(cleared.status, crate::knowledge::ClaimStatus::Active);
    assert_eq!(cleared.evidence.len(), 2);
    assert!(cleared.qualifier(crate::knowledge::USER_DISPUTE).is_none());
}

/// The first two Sources: a new World, then a repeated fact and a new partner.
fn two_sources(fixture: &mut Fixture) -> (GraphJobView, GraphJobView, Arc<Mutex<Script>>) {
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
        script.reply(
            "CoreAttributeBatch",
            json!({"entities": [{"index": 0, "attributes": {"ticker": "ACME"}}]}),
        );
    }
    let first = fixture.queue("Supply note", SUPPLY);
    let first = drive(fixture, &first, &script, "fixture");
    {
        let mut script = script.lock().unwrap();
        script.reply(
            "ExtractedEntities",
            entities(&["Acme Corp", "Beta Motors", "Gamma Labs"]),
        );
        script.reply(
            "ExtractedEdges",
            json!({"edges": [
                relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY),
                relation("Acme Corp", "Gamma Labs", "PARTNERS_WITH", PARTNER),
            ]}),
        );
        script.reply(
            "EdgeDuplicate",
            json!({"duplicate_facts": [], "contradicted_facts": []}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let second = fixture.queue("Partner note", &format!("{SUPPLY} {PARTNER}"));
    let second = drive(fixture, &second, &script, "fixture");
    (first, second, script)
}

impl Fixture {
    /// File an idea page whose subject anchor names `company`, as a Chat turn does.
    fn file_about(&self, company: &str) -> String {
        let origin = FilingOrigin::Turn {
            chat_id: "chat-1".into(),
            message_id: "assistant-1".into(),
            user_message_id: Some("user-1".into()),
            unattended: false,
        };
        let filed = self
            .store
            .transact(|write| {
                write.file(
                    LOUPIST,
                    &origin,
                    vec![PageDelta {
                        target: PageTarget::Create {
                            kind: PageKind::Idea,
                            title: format!("{company} supply thesis"),
                            anchors: vec![AnchorInput::Name {
                                name: company.into(),
                            }],
                        },
                        ops: vec![LensOp::Put {
                            key: SectionKey::new("thesis").unwrap(),
                            heading: "Thesis".into(),
                            markdown: "Supply contracts anchor the margin.".into(),
                            basis: Basis {
                                refs: vec![BasisRef::UserSaid {
                                    message_id: "user-1".into(),
                                }],
                                uncertainty: None,
                            },
                            expected: None,
                        }],
                    }],
                    AT + 500,
                )
            })
            .unwrap();
        filed[0].record_id.clone()
    }

    /// The subject anchor of `record_id`: its filed name and the node it resolved to.
    fn subject_anchor(&self, record_id: &str) -> (String, Option<String>) {
        self.store
            .read(|read| {
                Ok(read.tx.query_row(
                    "SELECT name_fold, node_id FROM knowledge_lens_anchors WHERE record_id = ?1 AND role = 'subject'",
                    [record_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .unwrap()
    }
}

#[test]
fn a_relationship_whose_ends_resolve_to_one_asset_is_dropped_and_its_reported_values_stay() {
    let mut fixture = Fixture::new();
    let script = Arc::new(Mutex::new(Script::default()));
    let first = "Bitcoin reported net ETF inflows of USD 750 million on 2026-11-07.";
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Bitcoin"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Bitcoin", "Bitcoin", "REPORTS", first)]}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let job = fixture.queue("ETF flows", first);
    assert_eq!(
        drive(&mut fixture, &job, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    // A Farside table names the asset by its Upbit market; the resolver says it is Bitcoin.
    let flows = [
        "KRW-BTC reported US spot ETF net inflows of USD 120 million on 2026-11-10.",
        "KRW-BTC reported US spot ETF net outflows of USD 80 million on 2026-11-11.",
    ];
    let tracks = "KRW-BTC tracks Bitcoin.";
    {
        let mut script = script.lock().unwrap();
        script.same_as.insert("KRW-BTC".into(), "Bitcoin".into());
        script.reply("ExtractedEntities", entities(&["KRW-BTC", "Bitcoin"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [
                relation("KRW-BTC", "KRW-BTC", "REPORTS", flows[0]),
                relation("KRW-BTC", "KRW-BTC", "REPORTS", flows[1]),
                relation("KRW-BTC", "Bitcoin", "TRACKS", tracks),
            ]}),
        );
        for _ in 0..3 {
            script.reply(
                "EdgeDuplicate",
                json!({"duplicate_facts": [], "contradicted_facts": []}),
            );
        }
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let job = fixture.queue("Farside flows", &flows.join(" "));
    assert_eq!(
        drive(&mut fixture, &job, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    let body = fixture.body();
    assert_eq!(body.nodes.len(), 1);
    let bitcoin = &body.nodes[0].id;
    let mut published: Vec<&str> = body
        .claims
        .iter()
        .map(|claim| claim.proposition.as_str())
        .collect();
    published.sort();
    assert_eq!(published, [first, flows[0], flows[1]]);
    assert!(body.claims.iter().all(|claim| claim.relation == "REPORTS"
        && claim
            .endpoints
            .iter()
            .all(|endpoint| &endpoint.node_id == bitcoin)));
    // Dropped before relation resolution, so no call is spent on it.
    assert!(script
        .lock()
        .unwrap()
        .resolution_messages
        .iter()
        .all(|messages| !messages.contains(tracks)));
}

#[test]
fn a_spelling_the_resolver_confirms_becomes_an_alias_that_resolves_pending_anchors() {
    let mut fixture = Fixture::new();
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let first = fixture.queue("Supply note", SUPPLY);
    assert_eq!(
        drive(&mut fixture, &first, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    // A Chat files about the company under a spelling the World does not hold.
    // A shared entity key does not bind the anchor; the stored alias does.
    let page = fixture.file_about("Acme Corporation");
    assert_eq!(
        fixture.subject_anchor(&page),
        ("acme corporation".into(), None)
    );
    // The next Source spells it that way, and the resolver says it is Acme Corp.
    let partner = "Acme Corporation partners with Gamma Labs on solid-state cells.";
    {
        let mut script = script.lock().unwrap();
        script
            .same_as
            .insert("Acme Corporation".into(), "Acme Corp".into());
        script.reply(
            "ExtractedEntities",
            entities(&["Acme Corporation", "Gamma Labs"]),
        );
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corporation", "Gamma Labs", "PARTNERS_WITH", partner)]}),
        );
        script.reply(
            "EdgeDuplicate",
            json!({"duplicate_facts": [], "contradicted_facts": []}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let second = fixture.queue("Partner note", partner);
    assert_eq!(
        drive(&mut fixture, &second, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    let body = fixture.body();
    let mut names: Vec<&str> = body.nodes.iter().map(|node| node.name.as_str()).collect();
    names.sort();
    assert_eq!(names, ["Acme Corp", "Beta Motors", "Gamma Labs"]);
    let acme = body
        .nodes
        .iter()
        .find(|node| node.name == "Acme Corp")
        .unwrap();
    assert_eq!(acme.aliases, ["Acme Corporation"]);
    assert_eq!(
        fixture.subject_anchor(&page),
        ("acme corporation".into(), Some(acme.id.clone()))
    );
    // A spelling that folds to a known alias adds nothing.
    let shouted = "ACME Corporation hires at Gamma Labs.";
    {
        let mut script = script.lock().unwrap();
        script
            .same_as
            .insert("ACME Corporation".into(), "Acme Corp".into());
        script.reply(
            "ExtractedEntities",
            entities(&["ACME Corporation", "Gamma Labs"]),
        );
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("ACME Corporation", "Gamma Labs", "HIRES_FROM", shouted)]}),
        );
        script.reply(
            "EdgeDuplicate",
            json!({"duplicate_facts": [], "contradicted_facts": []}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let third = fixture.queue("Hiring note", shouted);
    assert_eq!(
        drive(&mut fixture, &third, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    let body = fixture.body();
    let acme = body
        .nodes
        .iter()
        .find(|node| node.name == "Acme Corp")
        .unwrap();
    assert_eq!(acme.aliases, ["Acme Corporation"]);
}

#[test]
fn jobs_seal_the_world_and_its_index_together_and_reuse_stored_entities() {
    let mut fixture = Fixture::new();
    let (first, second, script) = two_sources(&mut fixture);
    assert_eq!(first.status, graph_jobs::JOB_COMPLETED);
    assert_eq!(second.status, graph_jobs::JOB_COMPLETED);
    for job in [&first, &second] {
        let source = job.document.source_binding.as_ref().unwrap();
        let processing = fixture
            .store
            .read(|read| read.source_processing(LOUPIST, &source.source_record_id))
            .unwrap();
        assert_eq!(processing.status, graph_jobs::JOB_COMPLETED);
        assert!(processing.error.is_none());
    }
    let body = fixture.body();
    let mut names: Vec<&str> = body.nodes.iter().map(|node| node.name.as_str()).collect();
    names.sort();
    assert_eq!(names, ["Acme Corp", "Beta Motors", "Gamma Labs"]);
    assert_eq!(body.claims.len(), 2);
    let supply = body
        .claims
        .iter()
        .find(|claim| claim.proposition == SUPPLY)
        .unwrap();
    // The repeated fact gained the second Source's support instead of a duplicate claim.
    assert_eq!(supply.evidence.len(), 2);
    assert_eq!(supply.evidence[1].role.as_str(), "supports");
    let acme = body
        .nodes
        .iter()
        .find(|node| node.name == "Acme Corp")
        .unwrap();
    assert_eq!(acme.properties.get("ticker"), Some(&json!("ACME")));
    assert!(acme.description.contains(PARTNER));
    // Stored entities were found by name vector and resolved by the model.
    let calls = script.lock().unwrap().calls.clone();
    assert!(calls.contains(&"NodeResolutions".to_string()));
    // The index is stamped with the sealed head and holds every row.
    assert_eq!(fixture.stamp(), Some(fixture.head()));
    assert_eq!(fixture.index_rows(), (3, 2, 2));
    assert_eq!(
        second.document.sealed_revision_id.as_deref(),
        Some(fixture.head().as_str())
    );
}

#[test]
fn an_incomplete_stream_with_zero_reported_tokens_keeps_its_reserved_call() {
    use crate::providers::inference::{
        InferenceFailureKind, ProviderInferenceDisposition, ProviderInferenceReply,
    };
    let mut fixture = Fixture::new();
    let job = fixture.queue("Interrupted filing", SUPPLY);
    let mut requests = 0;
    let finished = runtime()
        .block_on(world_extract::drive_job(
            &fixture.store,
            &mut fixture.settings,
            &job.job_id,
            "fixture",
            AT + 1_000,
            &[],
            &assets(),
            |request: Value| {
                assert_eq!(request["kind"], "llm");
                requests += 1;
                std::future::ready(crate::knowledge::graph_inference::provider_reply(
                    ProviderInferenceReply {
                        disposition: ProviderInferenceDisposition::Uncertain,
                        body: json!({"status": "uncertain"}),
                        usage: Some(json!({"input": 0, "output": 0})),
                        failure_kind: Some(InferenceFailureKind::IncompleteResponse),
                        account_hold: None,
                    },
                ))
            },
        ))
        .unwrap();
    assert_eq!(requests, 1);
    assert_eq!(
        finished.document.extraction.max_llm_calls,
        job.document.extraction.max_llm_calls - 1
    );
}

#[test]
fn an_uncertain_paid_call_runs_once_more_then_quarantines_without_touching_the_world_or_index() {
    let mut fixture = Fixture::new();
    let (_, _, script) = two_sources(&mut fixture);
    let head = fixture.head();
    let rows = fixture.index_rows();
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Delta Inc"]));
        script
            .fail
            .insert("ExtractedEdges".into(), InferenceDisposition::Uncertain);
    }
    let job = fixture.queue("Deal note", "Acme Corp acquired Delta Inc.");
    let retried = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(
        retried.status,
        graph_jobs::JOB_QUEUED,
        "the first cut runs again"
    );
    assert!(fixture.settings.quarantined_generations.is_empty());
    assert_eq!(fixture.head(), head);
    script
        .lock()
        .unwrap()
        .reply("ExtractedEntities", entities(&["Acme Corp", "Delta Inc"]));
    let finished = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(finished.status, graph_jobs::JOB_RECONCILE);
    assert_eq!(finished.document.interrupted_attempts, 1);
    assert!(finished.document.usage_uncertain);
    assert!(finished.document.inference_attempted);
    assert!(!finished.document.mutation_sent);
    assert!(fixture
        .settings
        .quarantined_generations
        .contains(&finished.document.generation_id));
    assert_eq!(fixture.head(), head);
    assert_eq!(fixture.stamp(), Some(head));
    assert_eq!(fixture.index_rows(), rows);
    // A provider that went away before any paid attempt costs nothing: the job
    // queues again a few times, then fails without quarantine and may run again.
    let mut fresh = Fixture::new();
    let job = fresh.queue("Note", SUPPLY);
    for attempt in 1..=3 {
        let queued = drive(&mut fresh, &job, &script, "missing");
        assert_eq!(queued.status, graph_jobs::JOB_QUEUED);
        assert_eq!(queued.document.unsent_attempts, attempt);
        assert!(!queued.document.inference_attempted);
        assert_eq!(queued.document.interrupted_attempts, 0);
    }
    let failed = drive(&mut fresh, &job, &script, "missing");
    assert_eq!(failed.status, graph_jobs::JOB_FAILED_BEFORE);
    assert!(failed.host_may_redrive);
    assert!(fresh.settings.quarantined_generations.is_empty());
}

#[test]
fn a_failed_commit_rolls_back_the_seal_and_leaves_no_partial_index() {
    let mut fixture = Fixture::new();
    // A claim-text table that cannot take rows makes the index write fail at commit.
    fixture
        .store
        .transact(|write| {
            write.tx.execute_batch(
                "CREATE TABLE world_index_claim_text (loupist_id TEXT, world_record_id TEXT, claim_id TEXT);",
            )?;
            Ok(())
        })
        .unwrap();
    let initial = fixture.head();
    let script = Arc::new(Mutex::new(Script::default()));
    let replies = || {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    };
    replies();
    let job = fixture.queue("Supply note", SUPPLY);
    let retried = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(
        retried.status,
        graph_jobs::JOB_QUEUED,
        "the first cut runs again"
    );
    assert_eq!(fixture.head(), initial);
    replies();
    let finished = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(finished.status, graph_jobs::JOB_RECONCILE);
    assert_eq!(fixture.head(), initial, "the World seal rolled back");
    assert_eq!(fixture.stamp(), Some(initial));
    let (nodes, claims, _) = fixture.index_rows();
    assert_eq!((nodes, claims), (0, 0));
    fixture
        .store
        .read(|w| {
            let counts: (i64, i64) = w.tx.query_row(
                "SELECT (SELECT COUNT(*) FROM knowledge_world_episodes),
                    (SELECT COUNT(*) FROM knowledge_world_reading_facts)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(counts, (0, 0));
            Ok(())
        })
        .unwrap();
}

#[test]
fn recovery_reindexes_from_the_confirmed_world_and_clears_quarantine() {
    let mut fixture = Fixture::new();
    let (_, _, script) = two_sources(&mut fixture);
    let readings = reading_rows(&fixture.store);
    assert!(readings
        .iter()
        .any(|r| r["fact"].as_str().unwrap().len() == 64));
    let bad_reply = || {
        script.lock().unwrap().reply(
            "ExtractedEntities",
            json!({"extracted_entities": "not a list"}),
        )
    };
    bad_reply();
    let job = fixture.queue("Bad reply", "Acme Corp is mentioned.");
    assert_eq!(
        drive(&mut fixture, &job, &script, "fixture").status,
        graph_jobs::JOB_QUEUED
    );
    bad_reply();
    let failed = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(failed.status, graph_jobs::JOB_RECONCILE);
    // Drop the derived rows: recovery must rebuild them from the sealed World alone.
    fixture
        .store
        .transact(|write| {
            write.tx.execute_batch(
                "DELETE FROM world_index_nodes; DELETE FROM world_index_claims;
                 DELETE FROM world_index_claim_text; DELETE FROM world_index_state;",
            )?;
            Ok(())
        })
        .unwrap();
    let recovery = fixture
        .store
        .transact(|write| graph_jobs::recover_world(write.tx, write.blobs, LOUPIST, AT + 2_000))
        .unwrap();
    let recovered = drive(&mut fixture, &recovery, &script, "missing");
    assert_eq!(recovered.status, graph_jobs::JOB_COMPLETED);
    assert_eq!(reading_rows(&fixture.store), readings);
    assert_eq!(fixture.stamp(), Some(fixture.head()));
    assert_eq!(fixture.index_rows(), (3, 2, 2));
    let settings = fixture
        .store
        .read(|read| graph_jobs::load_settings(read.tx, LOUPIST))
        .unwrap();
    assert!(!settings
        .quarantined_generations
        .contains(&failed.document.generation_id));
}

#[test]
fn world_search_ranks_claims_and_entity_neighborhoods_without_a_worker() {
    let mut fixture = Fixture::new();
    let (first, _, _) = two_sources(&mut fixture);
    let head = fixture.head();
    let search = |query: &str| {
        world_extract::query_world(
            &fixture.store,
            LOUPIST,
            &fixture.world,
            &head,
            query,
            &assets(),
        )
        .unwrap()
        .unwrap()
    };
    let found = search("solid-state partnership with Gamma");
    assert_eq!(found["mode"], "hybrid");
    assert_eq!(found["indexed"], true);
    let edges = found["view"]["view"]["edges"].as_array().unwrap();
    assert_eq!(edges[0]["proposition"], PARTNER);
    // An entity hit brings its whole neighborhood.
    let neighborhood = search("Acme Corp");
    let propositions: Vec<&str> = neighborhood["view"]["view"]["edges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|edge| edge["proposition"].as_str().unwrap())
        .collect();
    assert!(propositions.contains(&SUPPLY) && propositions.contains(&PARTNER));
    let nodes = neighborhood["view"]["view"]["nodes"].as_array().unwrap();
    assert!(nodes
        .iter()
        .all(|node| node.get("name_embedding").is_none()));
    // A replaced revision is gone; only the head can be searched.
    let earlier = first.document.sealed_revision_id.unwrap();
    assert_ne!(earlier, head);
    assert!(world_extract::query_world(
        &fixture.store,
        LOUPIST,
        &fixture.world,
        &earlier,
        "Acme",
        &assets(),
    )
    .is_err());
    // A World sealed outside a job (here: the index dropped) is indexed on first search.
    fixture
        .store
        .transact(|write| {
            write
                .tx
                .execute_batch("DELETE FROM world_index_state; DELETE FROM world_index_nodes;")?;
            Ok(())
        })
        .unwrap();
    let rebuilt = search("Gamma Labs");
    assert!(!rebuilt["view"]["view"]["edges"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(fixture.stamp(), Some(head));
    assert_eq!(fixture.index_rows(), (3, 2, 2));
}

/// A folder indexed by an earlier model (another fingerprint and vector
/// width) is rebuilt on its first search; no earlier vector is compared.
#[test]
fn an_index_from_an_earlier_model_is_rebuilt_at_the_current_width() {
    let mut fixture = Fixture::new();
    two_sources(&mut fixture);
    let head = fixture.head();
    let search = |query: &str| {
        world_extract::query_world(
            &fixture.store,
            LOUPIST,
            &fixture.world,
            &head,
            query,
            &assets(),
        )
        .unwrap()
        .unwrap()
    };
    search("Acme Corp");
    let earlier: Vec<u8> = [0.5_f32; 128]
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect();
    fixture
        .store
        .transact(|write| {
            write.tx.execute(
                "UPDATE world_index_state SET model = 'world-index/v1/trigram-fb1/earlier'",
                [],
            )?;
            write
                .tx
                .execute("UPDATE world_index_nodes SET vector = ?1", [&earlier])?;
            write
                .tx
                .execute("UPDATE world_index_claims SET vector = ?1", [&earlier])?;
            Ok(())
        })
        .unwrap();
    let found = search("solid-state partnership with Gamma");
    assert_eq!(found["view"]["view"]["edges"][0]["proposition"], PARTNER);
    let width = crate::knowledge::local_model(&assets())
        .unwrap()
        .dimension();
    let (stamp, vectors) = fixture
        .store
        .read(|read| {
            Ok((
                index::stamp(read.tx, LOUPIST, &fixture.world)?,
                index::load_vectors(read.tx, LOUPIST, &fixture.world)?,
            ))
        })
        .unwrap();
    assert_eq!(stamp, Some((head, index::model_stamp(&assets()).unwrap())));
    assert!(vectors
        .nodes
        .values()
        .chain(vectors.claims.values())
        .all(|vector| vector.len() == width));
    assert_eq!(fixture.index_rows(), (3, 2, 2));
}

/// Map finishes relations before Reduce resolves identities. Reduce overlaps
/// relation resolution with attributes and publishes both claims.
#[test]
fn an_episode_finishes_map_before_the_independent_reduce_calls_overlap() {
    let mut fixture = Fixture::new();
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
        script.reply(
            "CoreAttributeBatch",
            json!({"entities": [{"index": 0, "attributes": {"ticker": "ACME"}}]}),
        );
    }
    let first = fixture.queue("Supply note", SUPPLY);
    assert_eq!(
        drive(&mut fixture, &first, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    {
        let mut script = script.lock().unwrap();
        script.reply(
            "ExtractedEntities",
            entities(&["Acme Corp", "Beta Motors", "Gamma Labs"]),
        );
        script.reply(
            "ExtractedEdges",
            json!({"edges": [
                relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY),
                relation("Acme Corp", "Gamma Labs", "PARTNERS_WITH", PARTNER),
            ]}),
        );
        script.reply(
            "EdgeDuplicate",
            json!({"duplicate_facts": [], "contradicted_facts": []}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let second = fixture.queue("Partner note", &format!("{SUPPLY} {PARTNER}"));
    // Each model reply takes a moment; record which calls were out at once.
    let flying = Arc::new(Mutex::new((
        Vec::<String>::new(),
        Vec::<Vec<String>>::new(),
    )));
    let (shared, observed) = (script.clone(), flying.clone());
    let finished = runtime()
        .block_on(world_extract::drive_job(
            &fixture.store,
            &mut fixture.settings,
            &second.job_id,
            "fixture",
            AT + 2_000,
            &[],
            &assets(),
            move |request: Value| {
                let reply = shared.lock().unwrap().answer(&request);
                let title = request["response_schema"]["title"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();
                let llm = request["kind"] == "llm";
                let observed = observed.clone();
                async move {
                    if llm {
                        {
                            let mut state = observed.lock().unwrap();
                            state.0.push(title.clone());
                            let now = state.0.clone();
                            state.1.push(now);
                        }
                        // Long enough that a loaded CI runner still starts the
                        // sibling call while this one is in flight (100 ms was not).
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        observed.lock().unwrap().0.retain(|flying| *flying != title);
                    }
                    reply
                }
            },
        ))
        .unwrap();
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED);
    let snapshots = flying.lock().unwrap().1.clone();
    let together = |a: &str, b: &str| {
        snapshots
            .iter()
            .any(|seen| seen.iter().any(|t| t == a) && seen.iter().any(|t| t == b))
    };
    assert!(
        !together("NodeResolutions", "ExtractedEdges"),
        "{snapshots:?}"
    );
    assert!(
        together("EdgeDuplicate", "CoreAttributeBatch"),
        "{snapshots:?}"
    );
    assert!(
        !snapshots
            .iter()
            .any(|seen| seen.len() > 1 && seen.iter().any(|t| t == "ExtractedEntities")),
        "entities come first, alone: {snapshots:?}"
    );
    // The same calls, in the same order, as one after another.
    let calls = script.lock().unwrap().calls.clone();
    assert_eq!(
        &calls[calls.len() - 5..],
        [
            "ExtractedEntities",
            "ExtractedEdges",
            "NodeResolutions",
            "EdgeDuplicate",
            "CoreAttributeBatch"
        ]
    );
    let body = fixture.body();
    assert_eq!(body.claims.len(), 2);
    assert_eq!(body.nodes.len(), 3);
}

#[test]
fn an_exhausted_frozen_budget_does_not_repeat_paid_calls_or_quarantine_other_sources() {
    let mut fixture = Fixture::new();
    fixture.settings.max_llm_calls = 2;
    let job = fixture.queue("Underfunded note", SUPPLY);
    let initial = fixture.head();
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
    }
    let stopped = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(stopped.status, graph_jobs::JOB_PAUSED);
    assert_eq!(
        stopped.failure.as_ref().unwrap().kind,
        graph_jobs::JobFailureKind::ModelAllowance
    );
    assert_eq!(script.lock().unwrap().calls.len(), 2);
    assert!(stopped.document.inference_attempted);
    assert_eq!(stopped.document.interrupted_attempts, 0);
    assert!(stopped.document.attempt_id.is_none());
    assert!(fixture.settings.quarantined_generations.is_empty());
    assert_eq!(fixture.head(), initial);
    fixture
        .store
        .transact(|write| graph_jobs::resume_processing(write.tx, &mut fixture.settings, LOUPIST))
        .unwrap();
    assert_eq!(
        drive(&mut fixture, &job, &script, "fixture").status,
        graph_jobs::JOB_PAUSED
    );
    assert_eq!(script.lock().unwrap().calls.len(), 2);

    fixture.settings.max_llm_calls = 16;
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let next = fixture.queue("Funded note", SUPPLY);
    assert_eq!(
        drive(&mut fixture, &next, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
    // A fresh allowance is available only through the explicit Source action.
    let source = job
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let retried = fixture
        .store
        .transact(|write| {
            graph_jobs::retry_source_processing(write.tx, &fixture.settings, LOUPIST, &source)
        })
        .unwrap();
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply("ExtractedEdges", json!({"edges": []}));
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    assert_eq!(
        drive(&mut fixture, &retried, &script, "fixture").status,
        graph_jobs::JOB_COMPLETED
    );
}

#[test]
fn publication_uses_the_completion_time_after_inference() {
    let mut fixture = Fixture::new();
    let job = fixture.queue("Supply note", SUPPLY);
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)]}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let start_ms = AT + 1_000;
    let completed = runtime()
        .block_on(world_extract::drive_job(
            &fixture.store,
            &mut fixture.settings,
            &job.job_id,
            "fixture",
            start_ms,
            &[],
            &assets(),
            move |request| {
                let script = script.clone();
                async move {
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    script.lock().unwrap().answer(&request)
                }
            },
        ))
        .unwrap();
    assert_eq!(completed.status, graph_jobs::JOB_COMPLETED);
    let head = fixture.head();
    let (revision_at, growth_at): (i64, i64) = fixture
        .store
        .read(|read| {
            Ok((
                read.tx.query_row(
                    "SELECT created_at_ms FROM knowledge_record_revisions WHERE revision_id = ?1",
                    [&head],
                    |row| row.get(0),
                )?,
                read.tx.query_row(
                    "SELECT MAX(at_ms) FROM knowledge_growth_events WHERE record_id = ?1",
                    [&fixture.world],
                    |row| row.get(0),
                )?,
            ))
        })
        .unwrap();
    assert!(
        revision_at >= start_ms + 25,
        "publication must follow the delayed call"
    );
    assert_eq!(growth_at, revision_at);
}

#[test]
fn a_driver_error_settles_the_claim_instead_of_leaving_the_world_running() {
    let mut fixture = Fixture::new();
    fixture.settings.max_llm_calls = 2;
    let job = fixture.queue("Underfunded note", SUPPLY);
    fixture
        .store
        .transact(|write| {
            write.tx.execute_batch(
            "CREATE TRIGGER refuse_budget_pause BEFORE UPDATE OF status ON knowledge_graph_outbox
             WHEN OLD.status = 'running' AND NEW.status = 'paused_budget'
             BEGIN SELECT RAISE(FAIL, 'test storage failure'); END;",
        )?;
            Ok(())
        })
        .unwrap();
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script.reply("ExtractedEntities", entities(&["Acme Corp", "Beta Motors"]));
        script.reply(
            "ExtractedEdges",
            json!({"edges": [
                relation("Acme Corp", "Beta Motors", "SUPPLIES", SUPPLY)
            ]}),
        );
    }
    let settled = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(settled.status, graph_jobs::JOB_QUEUED);
    assert!(settled.document.attempt_id.is_none());
    assert!(settled.document.lease_expires_at_ms.is_none());
    assert_eq!(settled.document.extraction.max_llm_calls, 0);
    assert_eq!(settled.document.interrupted_attempts, 1);
    assert_eq!(
        fixture.store.graph_job(LOUPIST, &job.job_id).unwrap(),
        settled
    );
}

const DONGFENG: &str = "nod_19a6f236445d44088da76e89d4b5b536";
const DONGFENG_AGAIN: &str = "nod_8e8d35da6c8c36e8dd485304b9760881";
const STELLANTIS: &str = "nod_1a6c4793e29dacf6841f3257e2ba11f9";
const DONGFENG_ROW: &str = "Dongfeng Motor 0489.HK ranks 29 with market cap $10.05 B.";
const STELLANTIS_ROW: &str = "Stellantis STLA ranks 30 with market cap $9.84 B.";

#[test]
fn a_ranking_resolved_a_row_late_keeps_one_node_per_code_and_repairs_the_stored_world() {
    use crate::knowledge::model::GraphNode;
    let mut fixture = Fixture::new();
    // The World as a tester's ranking pages left it: Dongfeng Motor twice, the
    // first carrying Stellantis as an alias.
    let organization = |id: &str, name: &str, ticker: &str, aliases: &[&str]| GraphNode {
        id: id.into(),
        name: name.into(),
        aliases: aliases.iter().map(|alias| alias.to_string()).collect(),
        description: String::new(),
        kind: "Organization".into(),
        source_role: "source".into(),
        properties: [("ticker".to_string(), json!(ticker))].into(),
    };
    fixture
        .store
        .seal_world(SealWorld {
            loupist_id: LOUPIST.into(),
            record_id: fixture.world.clone(),
            expected_revision_id: Some(fixture.head()),
            at_ms: AT + 100,
            nodes: vec![
                organization(
                    DONGFENG,
                    "Dongfeng Motor 0489.HK",
                    "0489.HK",
                    &["Stellantis STLA"],
                ),
                organization(DONGFENG_AGAIN, "Dongfeng Motor 0489.HK", "0489.HK", &[]),
                organization(STELLANTIS, "Stellantis STLA", "STLA", &[]),
            ],
            claims: vec![],
            annotations: vec![],
            dependencies: vec![],
        })
        .unwrap();
    // A Lens page about the company points at the second node.
    let page = fixture.file_about("Dongfeng Motor 0489.HK");
    fixture
        .store
        .transact(|write| {
            write.tx.execute(
                "UPDATE knowledge_lens_anchors SET node_id = ?1 WHERE record_id = ?2 AND role = 'subject'",
                rusqlite::params![DONGFENG_AGAIN, page],
            )?;
            Ok(())
        })
        .unwrap();
    // The next ranking names both, and the model resolves each to the other.
    let script = Arc::new(Mutex::new(Script::default()));
    {
        let mut script = script.lock().unwrap();
        script
            .same_as
            .insert("Dongfeng Motor 0489.HK".into(), "Stellantis STLA".into());
        script
            .same_as
            .insert("Stellantis STLA".into(), "Dongfeng Motor 0489.HK".into());
        script.reply(
            "ExtractedEntities",
            entities(&["Dongfeng Motor 0489.HK", "Stellantis STLA"]),
        );
        script.reply(
            "ExtractedEdges",
            json!({"edges": [
                relation("Dongfeng Motor 0489.HK", "Dongfeng Motor 0489.HK", "REPORTS", DONGFENG_ROW),
                relation("Stellantis STLA", "Stellantis STLA", "REPORTS", STELLANTIS_ROW),
            ]}),
        );
        script.reply("CoreAttributeBatch", json!({"entities": []}));
    }
    let job = fixture.queue(
        "CompaniesMarketCap largest automakers by market cap",
        &format!("{DONGFENG_ROW}\n{STELLANTIS_ROW}"),
    );
    let slot = world_extract::ResolutionSlot::default();
    let answering = script.clone();
    let finished = runtime()
        .block_on(world_extract::drive_job_with_slots(
            &fixture.store,
            &mut fixture.settings,
            &job.job_id,
            "fixture",
            AT + 1_000,
            &[],
            &assets(),
            None,
            Some(slot.clone()),
            move |request: Value| {
                let reply = answering.lock().unwrap().answer(&request);
                std::future::ready(reply)
            },
        ))
        .unwrap();
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED);
    // Both swaps were refused and each name joined its own code's node.
    assert_eq!(
        *slot.lock().unwrap(),
        Some(crate::knowledge::world_extract::pipeline::ResolutionTally {
            proposed: 2,
            refused: 2,
            by_code: 2,
        })
    );
    let body = fixture.body();
    let nodes: Vec<(&str, &str, &[String])> = body
        .nodes
        .iter()
        .map(|node| {
            (
                node.id.as_str(),
                node.name.as_str(),
                node.aliases.as_slice(),
            )
        })
        .collect();
    assert_eq!(
        nodes,
        [
            (DONGFENG, "Dongfeng Motor 0489.HK", &[][..]),
            (STELLANTIS, "Stellantis STLA", &[][..]),
        ]
    );
    for (row, subject) in [(DONGFENG_ROW, DONGFENG), (STELLANTIS_ROW, STELLANTIS)] {
        let claim = body
            .claims
            .iter()
            .find(|claim| claim.proposition == row)
            .unwrap();
        assert!(claim
            .endpoints
            .iter()
            .all(|endpoint| endpoint.node_id == subject));
    }
    // The page now names the node that survived.
    assert_eq!(
        fixture.subject_anchor(&page),
        ("dongfeng motor 0489.hk".into(), Some(DONGFENG.to_string()))
    );
}

#[test]
fn a_full_world_pauses_before_any_inference_call() {
    use crate::knowledge::graph_jobs::JobFailureKind;
    use crate::knowledge::model::{MAX_WORLD_CLAIMS, MAX_WORLD_NODES, MAX_WORLD_SNAPSHOT_BYTES};
    use crate::knowledge::world_extract::job::world_is_full;
    let count = MAX_WORLD_NODES - MAX_WORLD_NODES / 20;
    assert!(world_is_full(count, 0, 0));
    assert!(!world_is_full(count - 1, 0, 0));
    let claim_count = MAX_WORLD_CLAIMS - MAX_WORLD_CLAIMS / 20;
    assert!(world_is_full(0, claim_count, 0));
    assert!(!world_is_full(0, claim_count - 1, 0));
    let snapshot_bytes = MAX_WORLD_SNAPSHOT_BYTES - MAX_WORLD_SNAPSHOT_BYTES / 20;
    assert!(world_is_full(0, 0, snapshot_bytes));
    assert!(!world_is_full(0, 0, snapshot_bytes - 1));
    let mut fixture = Fixture::new();
    // The size gate counts projection rows. Pad those rows instead of sealing
    // one node per slot: the 95% line is tens of thousands of nodes.
    let world = fixture.world.clone();
    fixture
        .store
        .transact(|write| {
            let mut insert = write.tx.prepare(
                "INSERT INTO knowledge_world_nodes
                 (world_record_id, node_id, loupist_id, name, kind, body_json)
                 VALUES (?1, ?2, ?3, 'Firm', 'Organization', '{}')",
            )?;
            for index in 0..count {
                insert.execute(rusqlite::params![world, format!("n{index}"), LOUPIST])?;
            }
            Ok(())
        })
        .unwrap();
    let (nodes, claims, snapshot_bytes) = fixture
        .store
        .read(|read| crate::knowledge::world_store::live_size(read.tx, LOUPIST, &fixture.world))
        .unwrap();
    assert!(world_is_full(nodes, claims, snapshot_bytes));
    let script = Arc::new(Mutex::new(Script::default()));
    let job = fixture.queue("Full world", "Acme reported revenue.");
    let finished = drive(&mut fixture, &job, &script, "fixture");
    assert!(script.lock().unwrap().calls.is_empty());
    assert_eq!(finished.status, graph_jobs::JOB_PAUSED);
    assert_eq!(
        finished.failure.as_ref().map(|failure| failure.kind),
        Some(JobFailureKind::WorldFull)
    );
    assert_eq!(finished.retryable, Some(true));
    let resumed = fixture
        .store
        .transact(|write| graph_jobs::resume_processing(write.tx, &mut fixture.settings, LOUPIST))
        .unwrap();
    assert_eq!(resumed, 0);
    assert_eq!(
        fixture
            .store
            .graph_job(LOUPIST, &job.job_id)
            .unwrap()
            .status,
        graph_jobs::JOB_PAUSED
    );
}

fn daily_budget_recovery(read_now: bool) {
    use crate::knowledge::graph_service::WorldAccount;
    use crate::runs::log::{RunLog, UsageSurface};
    use crate::scheduled_tasks::allowance::{Limits, WorldOrigin};
    use crate::store::model_usage::fixture_row;

    let mut fixture = Fixture::new();
    let job = fixture.queue("Named entities", "This report lists the companies covered.");
    let now = crate::local_time::now().timestamp_millis();
    let tomorrow = crate::knowledge::graph_service::next_local_midnight_ms(now).unwrap() + 60_000;
    let mut prior = fixture_row(now);
    prior.data.surface = UsageSurface::World;
    prior.data.world_origin = Some(WorldOrigin::Background);
    prior.data.measures.requests = Some(u64::from(Limits::default().background / 2 - 6));
    fixture
        .store
        .connection
        .put_model_usage("earlier", &prior)
        .unwrap();
    graph_jobs::store_settings(
        &fixture.store.connection.lock_loupist(LOUPIST).unwrap(),
        LOUPIST,
        &fixture.settings,
    )
    .unwrap();

    let script = || {
        let mut script = Script::default();
        let names: Vec<_> = (0..121)
            .map(|index| {
                json!({
                    "name": format!("Research Company {index}"),
                    "entity_type_id": 0,
                })
            })
            .collect();
        script.reply("ExtractedEntities", json!({"extracted_entities": names}));
        script.reply("ExtractedEdges", json!({"edges": []}));
        for _ in 0..5 {
            script.reply("SummarizedEntities", json!({"summaries": []}));
        }
        script
    };
    let run = |fixture: &mut Fixture, at_ms: i64| {
        let mut script = script();
        let mut log = RunLog::new("world", LOUPIST, &job.job_id, at_ms);
        log.world_origin = Some(if read_now && at_ms != now {
            WorldOrigin::Chat
        } else {
            WorldOrigin::Background
        });
        let account = WorldAccount::new(fixture.store.connection.clone(), log);
        let view = runtime()
            .block_on(world_extract::drive_job_with_account(
                &fixture.store,
                &mut fixture.settings,
                &job.job_id,
                "fixture",
                at_ms,
                &[],
                &assets(),
                None,
                None,
                move |charge, delta| account.account(charge, delta),
                |request, _| std::future::ready(script.answer(&request)),
            ))
            .unwrap();
        (view, script.calls.len())
    };
    let (deferred, calls) = run(&mut fixture, now);
    assert_eq!(calls, 6);
    assert_eq!(deferred.status, graph_jobs::JOB_QUEUED);
    assert_eq!(
        deferred.document.extraction.max_llm_calls,
        fixture.settings.max_llm_calls - 6
    );
    assert!(!deferred.document.inference_attempted);
    assert!(
        graph_jobs::queued_holds(&fixture.store.connection, LOUPIST, now)
            .unwrap()
            .contains_key(&job.job_id)
    );

    let available_at = if read_now {
        let source = &deferred
            .document
            .source_binding
            .as_ref()
            .unwrap()
            .source_record_id;
        let promoted =
            graph_jobs::retry_admitted_source(&fixture.store.connection, LOUPIST, source, now)
                .unwrap();
        assert_eq!(promoted.job_id, job.job_id);
        assert!(promoted.document.user_attempt);
        assert_eq!(
            promoted.document.extraction.max_llm_calls,
            fixture.settings.max_llm_calls - 6
        );
        now + 1_000
    } else {
        fixture
            .store
            .transact(|write| {
                assert_eq!(
                    graph_jobs::pause_processing(write.tx, &mut fixture.settings, LOUPIST)?,
                    1
                );
                assert_eq!(
                    graph_jobs::resume_processing(write.tx, &mut fixture.settings, LOUPIST)?,
                    1
                );
                Ok(())
            })
            .unwrap();
        assert!(
            graph_jobs::queued_holds(&fixture.store.connection, LOUPIST, now)
                .unwrap()
                .contains_key(&job.job_id)
        );
        tomorrow
    };
    let (completed, calls) = run(&mut fixture, available_at);
    assert_eq!(completed.status, graph_jobs::JOB_COMPLETED);
    assert_eq!(calls, 7);
    assert_eq!(
        completed.document.extraction.max_llm_calls,
        fixture.settings.max_llm_calls - 13
    );
}

#[test]
fn resume_requeues_a_daily_limited_source_with_its_unspent_calls() {
    daily_budget_recovery(false);
}

#[test]
fn try_again_promotes_a_daily_limited_source_without_refilling_it() {
    daily_budget_recovery(true);
}
