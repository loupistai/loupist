//! The figure stage (design 9.8): one call each 20 new facts that state a
//! figure, counted in the Source's allowance and skipped once it is spent.

use std::cell::RefCell;

use serde_json::{json, Value};

use crate::knowledge::graph_inference::{InferenceDisposition, InferenceReply};
use crate::knowledge::world_extract::bridge::{Answered, Bridge, BridgeConfig, Stop};
use crate::knowledge::world_extract::ontology::merged_schema;
use crate::knowledge::world_extract::pipeline::{Edge, Episode, Graph, Harness, Node};
use crate::knowledge::world_extract::search::MemoryClaimText;
use crate::knowledge::world_extract::text;
use crate::knowledge::world_figures::{Basis, FigureUnit, PeriodKind};

const CONTENT: &str = "Kestrel Shipping ASA, results for the quarter ended 30 September 2026.";

fn config(max_llm_calls: u32) -> BridgeConfig {
    BridgeConfig {
        scope: json!({}),
        operation_id: "job".into(),
        profile: "p".into(),
        fast_profile: "fast".into(),
        timeout_ms: 1_000,
        max_llm_calls,
        max_embedding_calls: 8,
    }
}

fn node() -> Node {
    Node {
        uuid: "nod-kestrel".into(),
        name: "Kestrel Shipping".into(),
        labels: vec!["Entity".into(), "Organization".into()],
        summary: String::new(),
        attributes: Vec::new(),
        name_embedding: None,
        spellings: Vec::new(),
    }
}

fn edge(index: usize, fact: String) -> Edge {
    Edge {
        uuid: format!("edge-{index}"),
        source: "nod-kestrel".into(),
        target: "nod-kestrel".into(),
        name: "REPORTS".into(),
        fact,
        episodes: vec!["ep".into()],
        valid_at: None,
        invalid_at: None,
        expired_at: None,
        fact_embedding: None,
        assertions: Default::default(),
        ending: None,
        conflicts: Vec::new(),
        figure: None,
    }
}

/// A fact with a figure: freight revenue of NOK `n`.5 million.
fn revenue(n: usize) -> String {
    format!("Kestrel Shipping reported freight revenue of NOK {n}.5 million.")
}

/// Replies to a figure call with a structure for each fact it lists, read
/// from the fact's own text; every other call answers nothing.
fn structures(request: &Value, scale: f64) -> Value {
    let user = request["messages"][1]["content"].as_str().unwrap();
    let start = user.find("<FACTS>").unwrap() + "<FACTS>".len();
    let end = user.find("</FACTS>").unwrap();
    let facts: Vec<Value> = serde_json::from_str(user[start..end].trim()).unwrap();
    let rows: Vec<Value> = facts
        .iter()
        .map(|fact| {
            let text = fact["fact"].as_str().unwrap();
            let value: f64 = text
                .split("NOK ")
                .nth(1)
                .and_then(|rest| rest.split(' ').next())
                .unwrap()
                .parse()
                .unwrap();
            json!({
                "index": fact["index"], "metric": "freight revenue", "period": "quarter ended 30 September 2026",
                "period_kind": "quarter", "period_end": "2026-09-30", "basis": "actual", "scope": "consolidated",
                "value": value, "scale": scale, "unit": "amount", "currency": "NOK",
            })
        })
        .collect();
    json!({ "figures": rows })
}

fn completed(value: Value) -> InferenceReply {
    InferenceReply {
        disposition: InferenceDisposition::Completed,
        body: json!({"status": "ok", "json_object": value, "usage": {"certainty": "accounted"}}),
    }
}

struct Stage {
    figures: Vec<Option<crate::knowledge::world_figures::Figure>>,
    calls: Vec<usize>,
    result: Result<(), Stop>,
}

/// Runs the stage over `facts` with `allowance` calls left, the model
/// answering each figure call with `reply`.
fn run(facts: &[String], allowance: u32, reply: impl Fn(&Value) -> InferenceReply) -> Stage {
    let calls = RefCell::new(Vec::new());
    let mut infer = |request: Value| {
        assert_eq!(request["response_schema"]["title"], "FigureBatch");
        assert_eq!(request["stage"], "figures");
        assert_eq!(request["model_profile"], "fast");
        assert_eq!(request["small"], true);
        let user = request["messages"][1]["content"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(user.contains(CONTENT), "{user}");
        assert!(!user.contains("{{"), "{user}");
        calls.borrow_mut().push(user.matches("\"fact\"").count());
        reply(&request)
    };
    let mut bridge = Bridge::new(config(allowance), &mut infer);
    let schema = merged_schema(&Default::default());
    let text = MemoryClaimText::new(std::iter::empty()).unwrap();
    let episode = Episode {
        key: "ep".into(),
        content: CONTENT.into(),
        valid_at: text::from_isoformat("2026-11-01T00:00:00+00:00").unwrap(),
        source: None,
    };
    let mut harness = Harness::new(
        &mut bridge,
        &schema,
        episode,
        Vec::new(),
        String::new(),
        Graph::default(),
        &text,
    );
    harness.add_node(node());
    let indices: Vec<usize> = facts
        .iter()
        .enumerate()
        .map(|(index, fact)| harness.add_edge(edge(index, fact.clone())))
        .collect();
    let result = harness.structure_figures(&indices);
    let figures = indices
        .iter()
        .map(|index| harness.edge(*index).figure.clone())
        .collect();
    drop(harness);
    Stage {
        figures,
        calls: calls.into_inner(),
        result,
    }
}

#[test]
fn canonical_summary_batches_and_figures_share_one_dispatch() {
    let mut waves = Vec::new();
    let mut canonical_requests = 0;
    let mut infer = |requests: Vec<Value>| {
        waves.push(
            requests
                .iter()
                .map(|request| request["stage"].as_str().unwrap_or("embed").to_owned())
                .collect::<Vec<_>>(),
        );
        requests.into_iter().map(|request| {
            let reply = match request["stage"].as_str() {
                Some("summaries") => {
                    assert_eq!(request["small"], true);
                    let text = request["messages"][1]["content"].as_str().unwrap();
                    if text.contains(r#""name": "Kestrel Shipping""#) {
                        canonical_requests += 1;
                        let summary = if canonical_requests == 1 {
                            "Freight revenue rose."
                        } else {
                            "An update prepared from stale input."
                        };
                        completed(json!({"summaries": [{"name": "Kestrel Shipping", "summary": summary}]}))
                    } else {
                        completed(json!({"summaries": []}))
                    }
                }
                Some("dedupe_nodes") => completed(json!({"entity_resolutions": [
                    {"id": 0, "name": "Kestrel", "duplicate_candidate_id": 0},
                    {"id": 1, "name": "Kestrel Shipping ASA", "duplicate_candidate_id": 0},
                ]})),
                Some("figures") => completed(structures(&request, 1e6)),
                _ => InferenceReply {
                    disposition: InferenceDisposition::Completed,
                    body: json!({"vectors": vec![vec![1.0]; request["inputs"].as_array().unwrap().len()]}),
                },
            };
            Answered { reply, elapsed: std::time::Duration::ZERO }
        }).collect()
    };
    let mut bridge = Bridge::concurrent(config(8), &mut infer);
    let schema = merged_schema(&Default::default());
    let text = MemoryClaimText::new(std::iter::empty()).unwrap();
    let episode = Episode {
        key: "ep".into(),
        content: CONTENT.into(),
        valid_at: text::from_isoformat("2026-11-01T00:00:00+00:00").unwrap(),
        source: None,
    };
    let mut harness = Harness::new(
        &mut bridge,
        &schema,
        episode,
        Vec::new(),
        String::new(),
        Graph::default(),
        &text,
    );
    let mut first = node();
    first.summary = "Prior fact. ".repeat(220);
    let mut alias = node();
    alias.uuid = "alias-1".into();
    alias.name = "Kestrel".into();
    let mut nodes = vec![harness.add_node(alias)];
    let mut candidates = vec![vec![first.clone()]];
    for index in 1..31 {
        let mut extra = node();
        extra.uuid = format!("node-{index}");
        extra.name = format!("Entity {index}");
        nodes.push(harness.add_node(extra));
        candidates.push(Vec::new());
    }
    let mut alias = node();
    alias.uuid = "alias-2".into();
    alias.name = "Kestrel Shipping ASA".into();
    nodes.push(harness.add_node(alias));
    candidates.push(vec![first]);
    let (nodes, _) = harness.resolve_with_candidates(&nodes, candidates).unwrap();
    assert_eq!(nodes[0], nodes[31]);
    let fact = harness.add_edge(edge(1, revenue(12)));
    harness.summarize_and_structure(&nodes, &[fact]).unwrap();
    assert_eq!(harness.node(nodes[0]).summary, "Freight revenue rose.");
    assert!(harness.edge(fact).figure.is_some());
    assert_eq!(canonical_requests, 1);
    assert_eq!(
        waves,
        [
            vec!["dedupe_nodes"],
            vec!["summaries", "summaries", "figures"],
            vec!["embed"]
        ]
    );
}

struct SummaryStage {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    calls: Vec<String>,
}

fn summarize_edges(nodes: Vec<Node>, edges: Vec<Edge>, allowance: u32) -> SummaryStage {
    let content = edges.iter().fold(CONTENT.to_string(), |mut content, edge| {
        content.push('\n');
        content.push_str(&edge.fact);
        content
    });
    let mut calls = Vec::new();
    let mut infer = |request: Value| {
        if request["kind"] == "embedding" {
            return InferenceReply {
                disposition: InferenceDisposition::Completed,
                body: json!({"status": "ok", "vectors": vec![vec![1.0]; request["inputs"].as_array().unwrap().len()]}),
            };
        }
        let stage = request["stage"].as_str().unwrap();
        calls.push(stage.to_string());
        match stage {
            "summaries" => completed(json!({
                "summaries": [{"name": "Kestrel Shipping", "summary": "Prior freight results."}]
            })),
            "figures" => completed(structures(&request, 1e6)),
            _ => panic!("unexpected stage {stage}"),
        }
    };
    let schema = merged_schema(&Default::default());
    let text = MemoryClaimText::new(std::iter::empty()).unwrap();
    let mut bridge = Bridge::new(config(allowance), &mut infer);
    let mut harness = Harness::new(
        &mut bridge,
        &schema,
        Episode {
            key: "ep".into(),
            content,
            valid_at: text::from_isoformat("2026-11-01T00:00:00+00:00").unwrap(),
            source: None,
        },
        Vec::new(),
        String::new(),
        Graph::default(),
        &text,
    );
    let node_indices: Vec<_> = nodes
        .into_iter()
        .map(|node| harness.add_node(node))
        .collect();
    let edge_indices: Vec<_> = edges
        .into_iter()
        .map(|edge| harness.add_edge(edge))
        .collect();
    harness
        .summarize_and_structure(&node_indices, &edge_indices)
        .unwrap();
    let nodes = node_indices
        .iter()
        .map(|index| harness.node(*index).clone())
        .collect();
    let edges = edge_indices
        .iter()
        .map(|index| harness.edge(*index).clone())
        .collect();
    drop(harness);
    drop(bridge);
    SummaryStage {
        nodes,
        edges,
        calls,
    }
}

#[test]
fn reports_summary_keeps_incident_fact_order_and_feeds_the_next_alias_resolution() {
    let first = revenue(12);
    let relationship = "Kestrel Shipping charters vessels to Fjord Lines.";
    let second = format!(
        "{} {}",
        revenue(28),
        "Cargo carried by the fleet contributed to consolidated results. "
            .repeat(16)
            .trim_end()
    );
    let summary = [first.as_str(), relationship, second.as_str()].join("\n");
    assert!(summary.chars().count() <= 2_000);
    assert!(
        [
            first.as_str(),
            first.as_str(),
            relationship,
            second.as_str(),
            second.as_str()
        ]
        .join("\n")
        .chars()
        .count()
            > 2_000
    );

    let mut peer = node();
    peer.name = "Fjord Lines".into();
    peer.uuid = "nod-fjord".into();
    let pair = Edge {
        target: peer.uuid.clone(),
        name: "SUPPLIES".into(),
        ..edge(1, relationship.into())
    };
    let stage = summarize_edges(
        vec![node(), peer],
        vec![edge(0, first), pair, edge(2, second)],
        8,
    );
    assert_eq!(stage.calls, ["figures"]);
    assert_eq!(stage.nodes[0].summary, summary);
    assert_eq!(stage.nodes[1].summary, relationship);
    assert_eq!(
        stage
            .edges
            .iter()
            .map(|edge| (
                edge.name.as_str(),
                edge.source.as_str(),
                edge.target.as_str()
            ))
            .collect::<Vec<_>>(),
        [
            ("REPORTS", "nod-kestrel", "nod-kestrel"),
            ("SUPPLIES", "nod-kestrel", "nod-fjord"),
            ("REPORTS", "nod-kestrel", "nod-kestrel"),
        ],
    );
    assert_eq!(
        stage
            .edges
            .iter()
            .map(|edge| edge.figure.as_ref().map(|figure| figure.value.as_str()))
            .collect::<Vec<_>>(),
        [Some("12.5"), None, Some("28.5")],
    );

    let mut infer = |request: Value| {
        assert_eq!(request["stage"], "dedupe_nodes");
        let prompt = request["messages"][1]["content"].as_str().unwrap();
        let (_, existing) = prompt.split_once("<EXISTING ENTITIES>").unwrap();
        let (existing, _) = existing.split_once("</EXISTING ENTITIES>").unwrap();
        let candidates: Value = serde_json::from_str(existing.trim()).unwrap();
        assert_eq!(candidates[0]["summary"], text::prefix_chars(&summary, 120));
        completed(json!({"entity_resolutions": [
            {"id": 0, "name": "Kestrel Shipping ASA", "duplicate_candidate_id": 0}
        ]}))
    };
    let schema = merged_schema(&Default::default());
    let text = MemoryClaimText::new(std::iter::empty()).unwrap();
    let mut bridge = Bridge::new(config(1), &mut infer);
    let mut next = Harness::new(
        &mut bridge,
        &schema,
        Episode {
            key: "next-episode".into(),
            content: "Kestrel Shipping ASA announced a new freight service.".into(),
            valid_at: text::from_isoformat("2026-11-02T00:00:00+00:00").unwrap(),
            source: None,
        },
        Vec::new(),
        String::new(),
        Graph::default(),
        &text,
    );
    let alias = next.add_node(Node {
        uuid: "alias".into(),
        name: "Kestrel Shipping ASA".into(),
        ..node()
    });
    let (resolved, _) = next
        .resolve_with_candidates(&[alias], vec![vec![stage.nodes[0].clone()]])
        .unwrap();
    assert_eq!(next.node(resolved[0]).uuid, "nod-kestrel");
    assert_eq!(next.node(resolved[0]).summary, summary);
    assert_eq!(next.node(resolved[0]).spellings, ["Kestrel Shipping ASA"]);
}

#[test]
fn reports_summary_frees_a_figure_batch_only_when_the_allowance_binds() {
    let facts: Vec<_> = (0..21).map(revenue).collect();
    let inline = facts.join("\n");
    assert!(inline.chars().count() <= 2_000 && inline.chars().count() * 2 > 2_000);
    let edges: Vec<_> = facts
        .into_iter()
        .enumerate()
        .map(|(index, fact)| edge(index, fact))
        .collect();
    let subject = node();
    let long_prior = Node {
        summary: "Prior fact. ".repeat(220),
        ..subject.clone()
    };

    let ample = summarize_edges(vec![subject.clone()], edges.clone(), 3);
    let ample_with_summary = summarize_edges(vec![long_prior.clone()], edges.clone(), 3);
    assert_eq!(ample.calls, ["figures", "figures"]);
    assert_eq!(
        ample_with_summary.calls,
        ["summaries", "figures", "figures"]
    );
    assert_eq!(ample.edges, ample_with_summary.edges);
    assert!(ample.edges.iter().all(|edge| edge.figure.is_some()));

    let constrained = summarize_edges(vec![subject], edges.clone(), 2);
    let constrained_with_summary = summarize_edges(vec![long_prior], edges, 2);
    assert_eq!(constrained.calls, ["figures", "figures"]);
    assert_eq!(constrained_with_summary.calls, ["summaries", "figures"]);
    assert_eq!(constrained.nodes[0].summary, inline);
    assert_eq!(constrained.edges, ample.edges);
    let mut without_final_figure = constrained.edges.clone();
    without_final_figure.last_mut().unwrap().figure = None;
    assert_eq!(constrained_with_summary.edges, without_final_figure);
}

#[test]
fn new_facts_with_figures_are_described_twenty_a_call() {
    let mut facts: Vec<String> = (0..25).map(revenue).collect();
    facts.insert(
        3,
        "Kestrel Shipping charters vessels to Fjord Lines.".into(),
    );
    let stage = run(&facts, 8, |request| completed(structures(request, 1e6)));
    stage.result.unwrap();
    // The fact with no figure is not sent; 25 facts are two calls.
    assert_eq!(stage.calls, vec![20, 5]);
    assert!(stage.figures[3].is_none());
    let kept: Vec<_> = stage.figures.iter().flatten().collect();
    assert_eq!(kept.len(), 25);
    let first = stage.figures[0].as_ref().unwrap();
    assert_eq!(
        (
            first.metric.as_str(),
            first.period_kind,
            first.basis,
            first.unit
        ),
        (
            "freight revenue",
            PeriodKind::Quarter,
            Basis::Actual,
            FigureUnit::Amount
        )
    );
    assert_eq!(
        (first.value.as_str(), first.scale, first.currency.as_deref()),
        ("0.5", 1e6, Some("NOK"))
    );
    assert_eq!(stage.figures[26 - 1].as_ref().unwrap().value, "24.5");
}

#[test]
fn a_structure_whose_amount_the_host_does_not_read_is_discarded_and_the_fact_kept() {
    let facts: Vec<String> = (0..3).map(revenue).collect();
    let stage = run(&facts, 8, |request| completed(structures(request, 1e9)));
    stage.result.unwrap();
    assert_eq!(stage.calls, vec![3]);
    assert!(stage.figures.iter().all(Option::is_none));
}

#[test]
fn the_stage_is_skipped_once_the_allowance_is_spent() {
    let facts: Vec<String> = (0..25).map(revenue).collect();
    let spent = run(&facts, 0, |_| unreachable!("no call past the allowance"));
    spent.result.unwrap();
    assert!(spent.calls.is_empty());
    assert!(spent.figures.iter().all(Option::is_none));
    // One call left: the first twenty facts are described, the rest stay as they are.
    let one = run(&facts, 1, |request| completed(structures(request, 1e6)));
    one.result.unwrap();
    assert_eq!(one.calls, vec![20]);
    assert_eq!(one.figures.iter().flatten().count(), 20);
    assert!(one.figures[20..].iter().all(Option::is_none));
}

#[test]
fn an_unreadable_reply_keeps_its_facts_unstructured() {
    let facts: Vec<String> = (0..2).map(revenue).collect();
    for reply in [
        json!({"figures": "none"}),
        json!({}),
        // A row naming a fact another row names is left out with it.
        json!({"figures": [
            {"index": 0, "metric": "freight revenue", "period": "Q3", "period_kind": "quarter", "period_end": null, "basis": "actual", "scope": "unknown", "value": 0.5, "scale": 1e6, "unit": "amount", "currency": "NOK"},
            {"index": 0, "metric": "freight revenue", "period": "Q3", "period_kind": "quarter", "period_end": null, "basis": "actual", "scope": "unknown", "value": 0.5, "scale": 1e6, "unit": "amount", "currency": "NOK"},
            {"index": 1, "metric": "freight revenue", "period": "Q3", "period_kind": "season", "period_end": null, "basis": "actual", "scope": "unknown", "value": 1.5, "scale": 1e6, "unit": "amount", "currency": "NOK"},
        ]}),
    ] {
        let stage = run(&facts, 8, |_| completed(reply.clone()));
        stage.result.unwrap();
        assert!(stage.figures.iter().all(Option::is_none), "{reply}");
    }
    // An unconfirmed paid call stops the episode as every other stage's does.
    let uncertain = run(&facts, 8, |_| InferenceReply {
        disposition: InferenceDisposition::Uncertain,
        body: json!({"status": "uncertain"}),
    });
    assert_eq!(uncertain.result, Err(Stop::Uncertain));
}
