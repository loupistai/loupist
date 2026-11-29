//! Loop F's dry run, with no model: every Source of `figures-corpus-v1.json`
//! goes through the production World pipeline with scripted stage answers, is
//! captured as `world_eval` captures a step, and the rows go through
//! `figures-grade.mjs`, the grader the paid run uses.
use super::{snapshot, validate, Options, Suite};
use crate::eval_harness::{trial, Scenario};
use serde_json::{json, Value};
use std::{fs, path::Path};

const CORPUS: &str = "../evals/world/figures-corpus-v1.json";
const GRADER: &str = "../evals/world/figures-grade.mjs";

/// The issuer as each Source names it; a scripted entity is grounded in the text.
fn issuer(id: &str) -> &'static str {
    match id {
        "FIG-HK-1" => "岚川新材料",
        "FIG-HK-2" => "港湾恒信控股",
        _ => match &id[..6] {
            "FIG-US" => "Halvorsen Devices",
            "FIG-KR" => "가람정밀",
            "FIG-JP" => "灯台電子",
            "FIG-DE" => "Lindenhof Maschinenbau",
            "FIG-UK" => "Marlow & Finch",
            "FIG-IN" => "Saraswati Looms",
            "FIG-BR" => "Serra Azul",
            other => panic!("no issuer for {other}"),
        },
    }
}

/// The sentence of `text` that states `metric`, as the Source writes it.
fn sentence<'a>(text: &'a str, metric: &str) -> &'a str {
    let at = text
        .find(metric)
        .unwrap_or_else(|| panic!("{metric} is stated"));
    let ends = |index: usize| {
        let before = &text[..index];
        // The German Sources put the currency after the abbreviated scale.
        if before.ends_with(" Mio. ") || before.ends_with(" Mrd. ") {
            return false;
        }
        before.ends_with(". ") || before.ends_with('。') || before.ends_with(".\n")
    };
    let start = (0..=at)
        .rev()
        .find(|&index| text.is_char_boundary(index) && ends(index))
        .unwrap_or(0);
    let end = (at..=text.len())
        .find(|&index| text.is_char_boundary(index) && index > at && ends(index))
        .unwrap_or(text.len());
    text[start..end].trim()
}

/// The scenario as an agent-runner scenario whose scripted World states one
/// fact per labelled cell, so each cell becomes one active claim of the Source.
fn staged(scenario: &Value) -> Scenario {
    let source = &scenario["steps"][0]["sources"][0];
    let text = source["text"].as_str().unwrap();
    let issuer = issuer(scenario["id"].as_str().unwrap());
    let cells = scenario["cells"].as_array().unwrap();
    let entities = [json!({"name": issuer, "type": "Organization", "codes": []})];
    let facts: Vec<_> = cells.iter().enumerate().map(|(index, cell)| {
        let mut fact = json!({"id": format!("cell-{index}"), "subject": issuer, "object": issuer,
            "relation": "REPORTS", "text": format!("{issuer}, {}: {}", cell["metric"].as_str().unwrap(), sentence(text, cell["metric"].as_str().unwrap()))});
        // Leave the last fact without a proposal, as a model may.
        if index + 1 < cells.len() {
            let mut proposal = cell.clone();
            proposal["period_kind"] = json!("unknown");
            proposal["scope"] = json!("consolidated");
            fact["figure"] = proposal;
        }
        fact
    }).collect();
    serde_json::from_value(json!({
        "id": scenario["id"], "title": scenario["title"], "language": "en", "replay": null,
        "clock": "2027-02-01T00:00:00Z", "sessions": [],
        "seed": {"sources": [{"id": source["id"], "title": source["title"], "text": source["text"],
            "origin": source["origin"], "publication_time": source["publication_time"]}]},
        "world": {"mode": "scripted", "publications": [{"source": source["id"], "after": "seed",
            "script": {"entities": entities, "facts": facts}}]},
    }))
    .unwrap()
}

/// One staged Source: its scenario, the `before_chat` capture, and the claim
/// each labelled cell became.
struct Captured {
    scenario: Value,
    before_chat: Value,
    claims: Vec<String>,
}

/// Stage every Source once, as `world_eval` stages a step, with no model.
async fn capture(suite: &Value) -> Vec<Captured> {
    let mut captured = Vec::new();
    for scenario in suite["scenarios"].as_array().unwrap() {
        let agent = staged(scenario);
        crate::eval_harness::validate_seed(&agent).unwrap();
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let state = trial::trial_state(root.path().join("app"));
        let model = state.model_catalog().unwrap().resolve("fixture").unwrap();
        let _clock = crate::eval_harness::clock::install(agent.clock.as_deref()).unwrap();
        let prepared = trial::prepare(&state, &workspace, &agent, &model, "medium", 120_000)
            .await
            .unwrap();
        let staging = prepared.staging.as_ref().unwrap();
        let claims = (0..scenario["cells"].as_array().unwrap().len())
            .map(|index| {
                staging
                    .claim(&format!("cell-{index}"))
                    .expect("each cell's fact became a claim")
                    .to_owned()
            })
            .collect();
        let before_chat = snapshot(&state, &prepared.loupist_id, None).await.unwrap();
        state.shutdown().await.unwrap();
        captured.push(Captured {
            scenario: scenario.clone(),
            before_chat,
            claims,
        });
    }
    captured
}

/// The measured trace uses the stored snapshot as captured. Negative grader
/// controls below may change or remove a structure already kept by the host.
fn rows(
    suite: &Value,
    captured: &[Captured],
    control: impl Fn(&str, usize, &mut Vec<Value>),
) -> Vec<Value> {
    let mut rows = Vec::new();
    for Captured {
        scenario,
        before_chat,
        claims,
    } in captured
    {
        let id = scenario["id"].as_str().unwrap();
        let mut before_chat = before_chat.clone();
        for record in before_chat["records"].as_array_mut().unwrap() {
            if record["snapshot"]["kind"] != "world" {
                continue;
            }
            for claim in record["snapshot"]["payload"]["claims"]
                .as_array_mut()
                .unwrap()
            {
                if let Some(index) = claims.iter().position(|id| claim["id"] == json!(id)) {
                    control(id, index, claim["qualifiers"].as_array_mut().unwrap());
                }
            }
        }
        let base = json!({"schema": "loupist-world-trace/1", "suite": suite["suite"], "scenario_id": id,
            "condition": scenario["condition"], "split": scenario["split"], "trial": 0, "status": "completed"});
        for step in ["__setup", "__seed"] {
            let mut row = base.clone();
            row["step_id"] = json!(step);
            rows.push(row);
        }
        let mut row = base;
        row["step_id"] = json!("s1");
        row["step_index"] = json!(0);
        row["world_inference"] = json!([]);
        row["before_chat"] = before_chat;
        rows.push(row);
    }
    rows
}

/// Grade `rows` with the paid run's grader command; its exit status and report.
fn grade(dir: &Path, name: &str, rows: &[Value]) -> (bool, Value) {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let trace = dir.join(format!("{name}.jsonl"));
    let report = dir.join(format!("{name}-report.json"));
    let lines: Vec<String> = rows.iter().map(Value::to_string).collect();
    fs::write(&trace, lines.join("\n") + "\n").unwrap();
    let output = std::process::Command::new("node")
        .arg(manifest.join(GRADER))
        .arg(manifest.join(CORPUS))
        .arg(&trace)
        .arg(&report)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.is_empty(), "{stderr}");
    (
        output.status.success(),
        serde_json::from_slice(&fs::read(report).unwrap()).unwrap(),
    )
}

#[tokio::test]
async fn loop_f_dry_run_grades_the_kept_structures_of_a_scripted_world() {
    let bytes = fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join(CORPUS)).unwrap();
    // The corpus loads as the runner the paid run uses loads it.
    let typed: Suite = serde_json::from_slice(&bytes).unwrap();
    validate(&typed, &Options::default()).unwrap();
    let suite: Value = serde_json::from_slice(&bytes).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let captured = capture(&suite).await;
    let kept = rows(&suite, &captured, |_, _, _| {});
    let (passed, report) = grade(dir.path(), "kept", &kept);
    assert_eq!(
        [
            &report["complete"],
            &report["labelled"],
            &report["kept"],
            &report["right"]
        ],
        [&json!(true), &json!(58), &json!(42), &json!(42)],
        "{report:#}"
    );
    assert_eq!(report["precision"].as_f64(), Some(1.0));
    assert!((report["recall"].as_f64().unwrap() - 42.0 / 58.0).abs() < 1e-12);
    assert!(passed, "{report:#}");
    // Three of the 42 kept structures carry a value ten times too large: 92.9% < 95%.
    let wrong = ["FIG-US-1", "FIG-JP-1", "FIG-BR-1"];
    let planted = rows(&suite, &captured, |id, index, qualifiers| {
        if index == 0 && wrong.contains(&id) {
            let qualifier = qualifiers
                .iter_mut()
                .find(|q| q["key"] == "figure")
                .unwrap();
            let mut kept: Value =
                serde_json::from_str(qualifier["value"].as_str().unwrap()).unwrap();
            let value: f64 = kept["value"].as_str().unwrap().parse().unwrap();
            kept["value"] = json!((value * 10.0).to_string());
            qualifier["value"] = json!(kept.to_string());
        }
    });
    let (passed, report) = grade(dir.path(), "planted", &planted);
    assert!(!passed, "{report:#}");
    assert_eq!(
        [&report["kept"], &report["right"]],
        [&json!(42), &json!(39)]
    );
    let not_right: Vec<_> = report["scenarios"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|scenario| {
            scenario["not_right"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["outcome"].clone())
        })
        .collect();
    assert_eq!(not_right, [json!("value"), json!("value"), json!("value")]);
    // A World with no figure qualifiers keeps nothing and fails.
    let none = rows(&suite, &captured, |_, _, qualifiers| {
        qualifiers.retain(|q| q["key"] != "figure")
    });
    let (passed, report) = grade(dir.path(), "none", &none);
    assert!(!passed && report["kept"] == json!(0), "{report:#}");
}
