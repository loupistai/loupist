//! Structured figures at publication (worlds.md "Structured figures").

use super::*;
use crate::knowledge::world_figures::{Figure, FIGURE};

const SOURCE: &str = "가람정밀(990431) 2026년 3분기(2026년 9월 30일 종료) 연결 실적. 매출액 1,234억 원, 영업이익 87억 원.";
const REVENUE: &str = "가람정밀의 2026년 3분기 매출액은 1,234억 원이다.";
const PROFIT: &str = "가람정밀의 2026년 3분기 영업이익은 87억 원이다.";
const CODE: &str = "가람정밀의 종목코드는 990431이다.";

pub(super) fn structure(index: usize, metric: &str, value: f64, scale: f64) -> Value {
    json!({
        "index": index, "metric": metric, "period": "2026년 3분기", "period_kind": "quarter",
        "period_end": "2026-09-30", "basis": "actual", "scope": "consolidated",
        "value": value, "scale": scale, "unit": "amount", "currency": "KRW",
    })
}

fn published(fixture: &Fixture, proposition: &str) -> Option<Figure> {
    let body = fixture.body();
    let claim = body
        .claims
        .iter()
        .find(|claim| claim.proposition == proposition)
        .unwrap_or_else(|| panic!("{proposition} was published"));
    let stored: Vec<_> = claim
        .qualifiers
        .iter()
        .filter(|item| item.key == FIGURE)
        .collect();
    assert!(stored.len() <= 1, "{stored:?}");
    stored
        .first()
        .map(|item| Figure::from_qualifier(&item.value).expect("a readable figure"))
}

fn script(figures: Option<Value>) -> Arc<Mutex<Script>> {
    let mut script = Script::default();
    script.reply("ExtractedEntities", entities(&["가람정밀"]));
    script.reply(
        "ExtractedEdges",
        json!({"edges": [
            relation("가람정밀", "가람정밀", "REPORTS", REVENUE),
            relation("가람정밀", "가람정밀", "REPORTS", PROFIT),
            relation("가람정밀", "가람정밀", "REPORTS", CODE),
        ]}),
    );
    script.reply("CoreAttributeBatch", json!({"entities": []}));
    if let Some(figures) = figures {
        script.reply("FigureBatch", figures);
    }
    Arc::new(Mutex::new(script))
}

fn malformed_stage(stage: &str) -> (Fixture, GraphJobView, GraphJobView, u32) {
    let mut fixture = Fixture::new();
    let body = format!(
        "{SOURCE}\n\n{}\n\n{}",
        "Context from the same report. ".repeat(100),
        "Unrelated text for the following episode. ".repeat(120)
    );
    let first = fixture.queue("Two financial episodes", &body);
    let jobs = fixture.store.graph_jobs(LOUPIST).unwrap();
    assert_eq!(jobs.len(), 2);
    let follower = jobs
        .into_iter()
        .find(|job| job.job_id != first.job_id)
        .unwrap();
    assert_eq!(follower.document.extraction.max_llm_calls, 0);
    let script = script(None);
    let accounted = Arc::new(std::sync::atomic::AtomicI32::new(0));
    let counter = accounted.clone();
    let mut malformed_calls = 0;
    let finished = runtime()
        .block_on(world_extract::drive_job_with_account(
            &fixture.store,
            &mut fixture.settings,
            &first.job_id,
            "fixture",
            AT + 1_000,
            &[],
            &assets(),
            None,
            None,
            move |_, delta| {
                counter.fetch_add(delta, std::sync::atomic::Ordering::Relaxed);
                Ok(())
            },
            |request, _| {
                std::future::ready(if request["response_schema"]["title"] == stage {
                    malformed_calls += 1;
                    InferenceReply {
                        disposition: InferenceDisposition::Uncertain,
                        body: json!({"status": "uncertain", "failure_kind": "invalid_json"}),
                    }
                } else {
                    script.lock().unwrap().answer(&request)
                })
            },
        ))
        .unwrap();
    let accounted = accounted.load(std::sync::atomic::Ordering::Relaxed);
    assert_eq!(malformed_calls, 1);
    assert_eq!(accounted as usize, script.lock().unwrap().calls.len() + 1);
    let follower = fixture.store.graph_job(LOUPIST, &follower.job_id).unwrap();
    let remaining = first.document.extraction.max_llm_calls - accounted as u32;
    (fixture, finished, follower, remaining)
}

#[test]
fn optional_malformed_figure_reply_publishes_unstructured_facts_and_releases_the_next_chunk() {
    let (fixture, finished, follower, remaining) = malformed_stage("FigureBatch");
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED);
    assert!(finished.failure.is_none());
    assert_eq!(published(&fixture, REVENUE), None);
    assert_eq!(published(&fixture, PROFIT), None);
    assert_eq!(follower.status, graph_jobs::JOB_QUEUED);
    let graph_jobs::GraphJobClaim::Acquired(next) = fixture
        .store
        .graph_claim_running(&fixture.settings, &follower.job_id, AT + 2_000)
        .unwrap()
    else {
        panic!("the queued follower can start after the first chunk publishes");
    };
    assert_eq!(next.document.extraction.max_llm_calls, remaining);
}

#[test]
fn mandatory_malformed_reply_fails_extraction_and_parks_the_next_chunk() {
    let (fixture, finished, follower, remaining) = malformed_stage("ExtractedEntities");
    assert_eq!(finished.status, graph_jobs::JOB_FAILED_EXTRACTION);
    assert_eq!(
        finished.failure.unwrap().kind,
        graph_jobs::JobFailureKind::InvalidJson
    );
    assert_eq!(finished.document.extraction.max_llm_calls, remaining);
    assert!(fixture.body().claims.is_empty());
    assert_eq!(follower.status, graph_jobs::JOB_PAUSED);
    assert_eq!(follower.document.extraction.max_llm_calls, 0);
}

#[test]
fn a_kept_structure_is_the_claims_figure_qualifier_and_a_wrong_one_is_not() {
    let mut fixture = Fixture::new();
    // The revenue structure agrees with the reader; the profit one is ten times off.
    let script = script(Some(json!({"figures": [
        structure(0, "매출액", 1234.0, 1e8),
        structure(1, "영업이익", 87.0, 1e9),
    ]})));
    let job = fixture.queue("가람정밀 2026년 3분기 실적", SOURCE);
    let finished = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED);
    let calls = script.lock().unwrap().calls.clone();
    assert_eq!(
        calls.iter().filter(|title| *title == "FigureBatch").count(),
        1,
        "{calls:?}"
    );
    let revenue = published(&fixture, REVENUE).expect("the revenue structure is kept");
    assert_eq!(
        (
            revenue.metric.as_str(),
            revenue.period.as_str(),
            revenue.period_end.as_deref()
        ),
        ("매출액", "2026년 3분기", Some("2026-09-30"))
    );
    assert_eq!(
        (
            revenue.value.as_str(),
            revenue.scale,
            revenue.currency.as_deref()
        ),
        ("1234", 1e8, Some("KRW"))
    );
    // Discarded structure, kept fact; a fact with no figure is not described.
    assert_eq!(published(&fixture, PROFIT), None);
    assert_eq!(published(&fixture, CODE), None);

    // The same Source again: resolution reuses the claims, which keep their figure once.
    let again = fixture.queue("가람정밀 2026년 3분기 실적 (재게시)", SOURCE);
    // A word-for-word restatement resolves to the stored claim: no new fact to describe.
    let script = self::script(None);
    let finished = drive(&mut fixture, &again, &script, "fixture");
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED);
    assert_eq!(published(&fixture, REVENUE), Some(revenue));
}

#[test]
fn a_later_filing_with_the_same_fact_keeps_the_reused_claims_period() {
    const FACT: &str = "가람정밀의 매출액은 1,234억 원이다.";
    let mut fixture = Fixture::new();
    let mut claim_ids = Vec::new();
    let mut removed = crate::knowledge::shared_pack::ImportRefs {
        preserve_other_claims: true,
        ..Default::default()
    };
    let mut remaining_episode = String::new();
    for (title, quarter, end) in [
        ("original", "3분기", "2026-09-30"),
        ("later", "4분기", "2026-12-31"),
        ("reprinted", "3분기", "2026-09-30"),
    ] {
        let text = format!("가람정밀 2026년 {quarter} ({end} 종료). {FACT}");
        let job = fixture.queue(title, &text);
        let mut replies = Script::default();
        replies.reply("ExtractedEntities", entities(&["가람정밀"]));
        replies.reply(
            "ExtractedEdges",
            json!({"edges":[relation("가람정밀", "가람정밀", "REPORTS", FACT)]}),
        );
        replies.reply("CoreAttributeBatch", json!({"entities":[]}));
        let mut proposed = structure(0, "매출액", 1234.0, 1e8);
        proposed["period"] = json!(format!("2026년 {quarter}"));
        proposed["period_end"] = json!(end);
        replies.reply("FigureBatch", json!({"figures":[proposed]}));
        let replies = Arc::new(Mutex::new(replies));
        assert_eq!(
            drive(&mut fixture, &job, &replies, "fixture").status,
            graph_jobs::JOB_COMPLETED
        );
        let body = fixture.body();
        assert_eq!(body.claims.len(), 1);
        let claim = &body.claims[0];
        claim_ids.push(claim.id.clone());
        assert_eq!(claim.evidence.len(), claim_ids.len());
        assert_eq!(published(&fixture, FACT).unwrap().period, "2026년 3분기");
        let key = hex::encode_upper(crate::knowledge::world_episodes::fact_key(claim).unwrap());
        let rows: Vec<_> = reading_rows(&fixture.store)
            .into_iter()
            .filter(|r| r["job"] == job.job_id)
            .collect();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["fact"].as_str().unwrap().len(), 64);
        assert_eq!(rows[0]["fact"] == key, end == "2026-09-30");
        if end == "2026-09-30" {
            let binding = job.document.source_binding.as_ref().unwrap();
            removed.spans.insert(binding.span_id.clone());
            removed.sources.insert(binding.source_record_id.clone());
        } else {
            remaining_episode = rows[0]["episode"].as_str().unwrap().to_owned();
        }
        assert_eq!(claim.id, claim_ids[0]);
        assert_eq!(
            replies
                .lock()
                .unwrap()
                .calls
                .iter()
                .any(|c| c == "FigureBatch"),
            claim_ids.len() == 1
        );
    }
    assert_eq!(claim_ids[0], claim_ids[1]);
    fixture
        .store
        .transact(|w| {
            crate::knowledge::shared_pack::remove_world_additions(
                w.tx,
                w.blobs,
                LOUPIST,
                &removed,
                AT + 100,
                "user",
                None,
            )
        })
        .unwrap();
    let body = fixture.body();
    let claim = &body.claims[0];
    assert_eq!(claim.id, claim_ids[0]);
    assert_eq!(claim.proposition, FACT);
    assert!(claim.qualifier(FIGURE).is_none());
    let accepted = fixture
        .store
        .read(|w| {
            crate::knowledge::world_episodes::claim_readings(
                w.tx,
                LOUPIST,
                &fixture.world,
                &body,
                &claim.id,
            )
        })
        .unwrap();
    assert_eq!(accepted.keys().collect::<Vec<_>>(), [&remaining_episode]);
}

#[test]
fn a_duplicate_from_another_author_keeps_the_metric_and_passage_of_the_structuring_job() {
    for (first, second) in [
        (Authorship::User, Authorship::Publisher),
        (Authorship::Publisher, Authorship::User),
    ] {
        let mut fixture = Fixture::new();
        let mut spans = Vec::new();
        let label = |author| {
            if author == Authorship::User {
                "매출액"
            } else {
                "수익액"
            }
        };
        for (i, author) in [first, second].into_iter().enumerate() {
            let metric = label(author);
            let request =
                fixture.authored_request(metric, &SOURCE.replace("매출액", metric), author);
            spans.push(request.span_id.clone());
            let job = fixture
                .store
                .graph_accept_episode(&fixture.settings, request)
                .unwrap();
            let scripted =
                script((i == 0).then(|| json!({"figures":[structure(0,metric,1234.0,1e8)]})));
            assert_eq!(
                drive(&mut fixture, &job, &scripted, "fixture").status,
                graph_jobs::JOB_COMPLETED
            );
        }
        let world = fixture.body();
        let claim = world
            .claims
            .iter()
            .find(|c| c.proposition == REVENUE)
            .unwrap();
        assert_eq!(claim.evidence.len(), 2);
        assert_eq!(published(&fixture, REVENUE).unwrap().metric, label(first));
        for (span, role) in spans.iter().zip([
            crate::knowledge::BindingRole::ExtractedFrom,
            crate::knowledge::BindingRole::Supports,
        ]) {
            assert_eq!(
                claim
                    .evidence
                    .iter()
                    .find(|b| &b.span_id == span)
                    .unwrap()
                    .role,
                role
            );
        }
    }
}

#[test]
fn with_the_allowance_spent_the_facts_publish_unstructured() {
    let mut fixture = Fixture::new();
    // Entity extraction, relation extraction and attributes spend the allowance.
    fixture.settings.max_llm_calls = 3;
    let script = script(Some(
        json!({"figures": [structure(0, "매출액", 1234.0, 1e8)]}),
    ));
    let job = fixture.queue("가람정밀 2026년 3분기 실적", SOURCE);
    let finished = drive(&mut fixture, &job, &script, "fixture");
    assert_eq!(finished.status, graph_jobs::JOB_COMPLETED, "{finished:?}");
    let calls = script.lock().unwrap().calls.clone();
    assert!(!calls.contains(&"FigureBatch".to_owned()), "{calls:?}");
    assert_eq!(published(&fixture, REVENUE), None);
    assert_eq!(published(&fixture, PROFIT), None);
}
