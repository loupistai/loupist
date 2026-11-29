use super::*;

fn proposal(
    metric: &str,
    value: f64,
    scale: f64,
    unit: FigureUnit,
    currency: Option<&str>,
) -> FigureProposal {
    FigureProposal {
        index: 0,
        metric: metric.into(),
        period: "the period".into(),
        period_kind: PeriodKind::Quarter,
        period_end: Some("2026-09-30".into()),
        basis: Basis::Actual,
        scope: Scope::Consolidated,
        value,
        scale,
        unit,
        currency: currency.map(str::to_owned),
    }
}

use FigureUnit::{Amount, Count, Percent};

/// One row of the validation table: a fact, the structure the model proposed
/// and what the host keeps (value as read, scale, currency), or nothing.
struct Row {
    profile: &'static str,
    fact: &'static str,
    proposed: FigureProposal,
    kept: Option<(&'static str, f64, Option<&'static str>)>,
}

fn row(
    profile: &'static str,
    fact: &'static str,
    proposed: FigureProposal,
    kept: Option<(&'static str, f64, Option<&'static str>)>,
) -> Row {
    Row {
        profile,
        fact,
        proposed,
        kept,
    }
}

#[test]
fn the_host_keeps_a_structure_only_when_the_reader_reads_its_amount() {
    let table = [
        // United States: a dollar sign admits USD; another split of one amount is that amount.
        row(
            "us",
            "Net revenue was $1,482.6 million.",
            proposal("Net revenue", 1482.6, 1e6, Amount, Some("USD")),
            Some(("1482.6", 1e6, Some("USD"))),
        ),
        row(
            "us",
            "Net revenue was $1,482.6 million.",
            proposal("Net revenue", 1.4826, 1e9, Amount, Some("USD")),
            Some(("1482.6", 1e6, Some("USD"))),
        ),
        row(
            "us",
            "Net revenue was $1,482.6 million.",
            proposal("Net revenue", 1482.6, 1e9, Amount, Some("USD")),
            None,
        ),
        row(
            "us",
            "Net revenue was $1,482.6 million.",
            proposal("Net revenue", 1482.6, 1e6, Amount, Some("EUR")),
            None,
        ),
        row(
            "us",
            "Net revenue was $1,482.6 million.",
            proposal("Revenue", 1482.6, 1e6, Amount, Some("USD")),
            Some(("1482.6", 1e6, Some("USD"))),
        ),
        // Korea: 억 is 10^8; a power of ten off is not kept.
        row(
            "korea",
            "가람정밀의 매출액은 1,234억 원이다.",
            proposal("매출액", 1234.0, 1e8, Amount, Some("KRW")),
            Some(("1234", 1e8, Some("KRW"))),
        ),
        row(
            "korea",
            "가람정밀의 매출액은 1,234억 원이다.",
            proposal("매출액", 1234.0, 1e9, Amount, Some("KRW")),
            None,
        ),
        // Japan: 億円, and a per-share yen amount with no scale word.
        row(
            "japan",
            "灯台電子の連結売上高は4,218億円だった。",
            proposal("連結売上高", 4218.0, 1e8, Amount, Some("JPY")),
            Some(("4218", 1e8, Some("JPY"))),
        ),
        row(
            "japan",
            "灯台電子の中間配当は1株当たり24円とする。",
            proposal("中間配当", 24.0, 1.0, Amount, Some("JPY")),
            Some(("24", 1.0, Some("JPY"))),
        ),
        row(
            "japan",
            "灯台電子の連結売上高は4,218億円だった。",
            proposal("連結売上高", 4218.0, 1e8, Amount, Some("CNY")),
            None,
        ),
        // Germany: decimal comma and Mio.; a percentage carries no currency.
        row(
            "germany",
            "Die Umsatzerlöse betrugen 1.482,6 Mio. EUR.",
            proposal("Umsatzerlöse", 1482.6, 1e6, Amount, Some("EUR")),
            Some(("1482.6", 1e6, Some("EUR"))),
        ),
        row(
            "germany",
            "Die EBIT-Marge betrug 8,0 %.",
            proposal("EBIT-Marge", 8.0, 1.0, Percent, None),
            Some(("8.0", 1.0, None)),
        ),
        row(
            "germany",
            "Die EBIT-Marge betrug 8,0 %.",
            proposal("EBIT-Marge", 8.0, 1.0, Percent, Some("EUR")),
            None,
        ),
        row(
            "germany",
            "Die EBIT-Marge betrug 8,0 %.",
            proposal("EBIT-Marge", 8.0, 1.0, Amount, Some("EUR")),
            None,
        ),
        // United Kingdom: pence are pounds at a hundredth, as GBX or as GBP.
        row(
            "united_kingdom",
            "Basic earnings per share were 18.6p.",
            proposal("Basic earnings per share", 18.6, 1.0, Amount, Some("GBX")),
            Some(("18.6", 0.01, Some("GBP"))),
        ),
        row(
            "united_kingdom",
            "Basic earnings per share were 18.6p.",
            proposal("Basic earnings per share", 0.186, 1.0, Amount, Some("GBP")),
            Some(("18.6", 0.01, Some("GBP"))),
        ),
        row(
            "united_kingdom",
            "Basic earnings per share were 18.6p.",
            proposal("Basic earnings per share", 18.6, 1.0, Amount, Some("GBP")),
            None,
        ),
        row(
            "united_kingdom",
            "Revenue was £318.4m.",
            proposal("Revenue", 318.4, 1e6, Amount, Some("GBP")),
            Some(("318.4", 1e6, Some("GBP"))),
        ),
        // India: crore is 10^7 and lakh 10^5.
        row(
            "india",
            "Revenue from operations was ₹642.80 crore.",
            proposal("Revenue from operations", 642.8, 1e7, Amount, Some("INR")),
            Some(("642.80", 1e7, Some("INR"))),
        ),
        row(
            "india",
            "Employee benefit expense was ₹9,875.40 lakh.",
            proposal("Employee benefit expense", 9875.4, 1e5, Amount, Some("INR")),
            Some(("9875.40", 1e5, Some("INR"))),
        ),
        row(
            "india",
            "Revenue from operations was ₹642.80 crore.",
            proposal("Revenue from operations", 642.8, 1e6, Amount, Some("INR")),
            None,
        ),
        // Brazil: R$ and bilhão; a count with a scale word has no currency.
        row(
            "brazil",
            "A receita líquida foi de R$ 1,84 bilhão.",
            proposal("receita líquida", 1.84, 1e9, Amount, Some("BRL")),
            Some(("1.84", 1e9, Some("BRL"))),
        ),
        row(
            "brazil",
            "A produção de celulose deve chegar a 4,1 milhões de toneladas.",
            proposal("produção de celulose", 4.1, 1e6, Count, None),
            Some(("4.1", 1e6, None)),
        ),
        row(
            "brazil",
            "A produção de celulose deve chegar a 4,1 milhões de toneladas.",
            proposal("produção de celulose", 4.1, 1e6, Count, Some("BRL")),
            None,
        ),
        // Hong Kong and mainland China: 亿元 and 港元.
        row(
            "hong_kong_china",
            "岚川新材料营业收入21.3亿元。",
            proposal("营业收入", 21.3, 1e8, Amount, Some("CNY")),
            Some(("21.3", 1e8, Some("CNY"))),
        ),
        row(
            "hong_kong_china",
            "岚川新材料营业收入21.3亿元。",
            proposal("营业收入", 21.3, 1e8, Amount, Some("USD")),
            None,
        ),
        row(
            "hong_kong_china",
            "港岸物流收益为12.5亿港元。",
            proposal("收益", 12.5, 1e8, Amount, Some("HKD")),
            Some(("12.5", 1e8, Some("HKD"))),
        ),
    ];
    let profiles: std::collections::BTreeSet<_> = table.iter().map(|row| row.profile).collect();
    assert_eq!(profiles.len(), 8, "{profiles:?}");
    let mut failures = Vec::new();
    for Row {
        profile,
        fact,
        proposed,
        kept,
    } in &table
    {
        let got =
            keep(fact, "", proposed).map(|figure| (figure.value, figure.scale, figure.currency));
        let want = kept
            .map(|(value, scale, currency)| (value.to_owned(), scale, currency.map(str::to_owned)));
        if got != want {
            failures.push(format!(
                "{profile}: {fact} {proposed:?}: kept {got:?}, expected {want:?}"
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn labels_are_kept_as_stated_and_the_period_end_must_be_a_date() {
    let fact = "Lindenhof Maschinenbau AG: EBIT im ersten Halbjahr 2026: 118,3 Mio. EUR.";
    let base = proposal("EBIT", 118.3, 1e6, Amount, Some("EUR"));
    let kept = keep(fact, "", &base).unwrap();
    assert_eq!(
        (kept.metric.as_str(), kept.period_kind, kept.basis),
        ("EBIT", PeriodKind::Quarter, Basis::Actual)
    );
    // A label the fact and its passage do not print is renamed or translated.
    assert!(keep(
        fact,
        "",
        &FigureProposal {
            metric: "Operating income".into(),
            ..base.clone()
        }
    )
    .is_none());
    // Printed in the passage, not the fact: kept.
    let passage = "Ergebnis vor Zinsen und Steuern (EBIT) im ersten Halbjahr 2026: 118,3 Mio. EUR.";
    let spelled = FigureProposal {
        metric: "Ergebnis vor  Zinsen und Steuern".into(),
        ..base.clone()
    };
    assert_eq!(
        keep(fact, passage, &spelled).unwrap().metric,
        "Ergebnis vor Zinsen und Steuern"
    );
    assert!(keep(
        fact,
        "",
        &FigureProposal {
            metric: "x".repeat(MAX_LABEL_CHARS + 1),
            ..base.clone()
        }
    )
    .is_none());
    assert!(keep(
        fact,
        "",
        &FigureProposal {
            period: " ".into(),
            ..base.clone()
        }
    )
    .is_none());
    for (end, parses) in [
        (Some("2026"), true),
        (Some("2027-03"), true),
        (Some("2026-06-30"), true),
        (None, true),
        (Some("2026-02-30"), false),
        (Some("30/06/2026"), false),
        (Some("2026-13"), false),
        (Some("FY2026-27"), false),
        (Some("2026-06-30T00:00:00Z"), false),
    ] {
        let proposed = FigureProposal {
            period_end: end.map(str::to_owned),
            ..base.clone()
        };
        assert_eq!(keep(fact, "", &proposed).is_some(), parses, "{end:?}");
    }
}

#[test]
fn a_stored_figure_reads_back_and_carries_what_the_grader_reads() {
    let figure = keep(
        "Marlow & Finch plc revenue was £318.4m.",
        "",
        &proposal("revenue", 318.4, 1e6, Amount, Some("GBP")),
    )
    .unwrap();
    let stored: serde_json::Value = serde_json::from_str(&figure.to_qualifier()).unwrap();
    for key in [
        "metric",
        "period",
        "period_end",
        "basis",
        "value",
        "scale",
        "currency",
    ] {
        assert!(stored.get(key).is_some(), "{key}: {stored}");
    }
    assert_eq!(stored["scale"], 1e6);
    assert_eq!(
        Figure::from_qualifier(&figure.to_qualifier()),
        Some(figure.clone())
    );
    assert_eq!(figure.scale_exponent(), 6);
    assert_eq!(Figure::from_qualifier("{\"metric\":1}"), None);
}

#[test]
fn a_fact_with_no_material_amount_is_not_described() {
    assert!(states_figure("Revenue was $1,482.6 million."));
    assert!(!states_figure(
        "Halvorsen Devices supplies Kestrel Shipping since 2019."
    ));
    assert!(!states_figure("The company has 1,200 employees."));
}

mod reads {
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::super::*;
    use crate::knowledge::{GraphClaim, WorldSnapshotBody};

    fn figure(metric: &str, period: &str, end: Option<&str>, value: &str, scale: f64) -> Figure {
        Figure {
            metric: metric.into(),
            period: period.into(),
            period_kind: PeriodKind::Quarter,
            period_end: end.map(str::to_owned),
            basis: Basis::Actual,
            scope: Scope::Consolidated,
            value: value.into(),
            scale,
            unit: FigureUnit::Amount,
            currency: Some("BRL".into()),
        }
    }

    fn claim(id: &str, node: &str, figure: Option<&Figure>, check: Option<&str>) -> GraphClaim {
        let mut qualifiers = Vec::new();
        if let Some(figure) = figure {
            qualifiers.push(json!({"key": FIGURE, "value": figure.to_qualifier()}));
        }
        let mut evidence = json!({"spanId": format!("span-{id}"), "role": "extracted_from", "attribution": "publisher"});
        if let Some(check) = check {
            evidence["figureCheck"] = json!(check);
        }
        serde_json::from_value(json!({
            "id": id, "proposition": format!("Serra Azul fact {id}"), "attribution": "publisher",
            "relation": "REPORTS", "endpoints": [{"nodeId": node, "role": "source"}, {"nodeId": node, "role": "target"}],
            "qualifiers": qualifiers, "evidence": [evidence], "status": "active",
            "recordedAtMs": null, "publicationTime": null, "effectiveTime": null, "validAt": null,
            "invalidAt": null, "expiredAt": null,
        }))
        .unwrap()
    }

    fn ended(mut claim: GraphClaim, by: &str) -> GraphClaim {
        claim.invalid_at = Some(crate::knowledge::TimePoint {
            precision: crate::knowledge::TimePrecision::Date,
            value: Some("2025-08-01".into()),
            approximate: false,
        });
        claim.qualifiers.push(crate::knowledge::Qualifier {
            key: crate::knowledge::SUPERSEDED_BY_CLAIM.into(),
            value: by.into(),
        });
        claim
    }

    fn body(claims: Vec<GraphClaim>) -> WorldSnapshotBody {
        WorldSnapshotBody {
            nodes: Vec::new(),
            claims,
            annotations: Vec::new(),
            relation_vocabulary: Vec::new(),
            temporal: Default::default(),
        }
    }

    fn target(span: &str) -> crate::knowledge::WorldSourceTarget {
        crate::knowledge::WorldSourceTarget {
            record_id: format!("rec-{span}"),
            revision_id: "rev".into(),
            source_id: "src".into(),
            span_id: span.into(),
            world_record_id: "world".into(),
            world_revision_id: "world-rev".into(),
        }
    }

    #[test]
    fn rows_group_by_folded_metric_unit_currency_scope_and_basis_and_cells_by_period_end() {
        let q2 = figure("Receita líquida", "2T25", Some("2025-06-30"), "1910.6", 1e6);
        let q1 = figure(
            "receita   Líquida",
            "1T25",
            Some("2025-03-31"),
            "1843.2",
            1e6,
        );
        let undated = figure("Receita líquida", "acumulado", None, "3.75", 1e9);
        let other_spelling = figure(
            "Receita operacional líquida",
            "2T25",
            Some("2025-06-30"),
            "1.9",
            1e9,
        );
        let guidance = Figure {
            basis: Basis::Guidance,
            ..figure("Receita líquida", "2026", Some("2026"), "8.1", 1e9)
        };
        let separate = Figure {
            scope: Scope::Separate,
            ..q2.clone()
        };
        let in_usd = Figure {
            currency: Some("USD".into()),
            ..q2.clone()
        };
        let mut withdrawn = claim("withdrawn", "n1", Some(&q2), None);
        withdrawn.status = crate::knowledge::ClaimStatus::Withdrawn;
        let world = body(vec![
            claim("q2", "n1", Some(&q2), Some("matched")),
            claim("q1", "n1", Some(&q1), Some("not_found")),
            claim("undated", "n1", Some(&undated), None),
            claim("spelling", "n1", Some(&other_spelling), Some("rounded")),
            claim("guidance", "n1", Some(&guidance), None),
            claim("separate", "n1", Some(&separate), None),
            claim("usd", "n1", Some(&in_usd), None),
            claim("plain", "n1", None, None),
            withdrawn,
            claim("elsewhere", "n2", Some(&q2), None),
        ]);
        assert_eq!(cited_spans(&world, "n1").len(), 7);
        let sources: BTreeMap<_, _> = [("span-q2".to_owned(), target("span-q2"))].into();
        let figures = entity_figures(&world, "n1", &sources, Some("2025-09-30".into()));
        assert_eq!(figures.as_of.as_deref(), Some("2025-09-30"));
        let rows: Vec<(&str, Vec<&str>)> = figures
            .rows
            .iter()
            .map(|row| {
                (
                    row.metric.as_str(),
                    row.cells
                        .iter()
                        .map(|cell| cell.claim_id.as_str())
                        .collect(),
                )
            })
            .collect();
        assert_eq!(rows.len(), 5, "{rows:?}");
        let revenue = figures
            .rows
            .iter()
            .find(|row| row.cells.len() == 3)
            .unwrap();
        // Case and spacing fold; the row takes the label of its first period.
        assert_eq!(revenue.metric, "receita   Líquida");
        assert_eq!(
            revenue
                .cells
                .iter()
                .map(|cell| cell.claim_id.as_str())
                .collect::<Vec<_>>(),
            ["q1", "q2", "undated"]
        );
        assert_eq!(
            (revenue.unit_kind, revenue.currency.as_deref()),
            (crate::domain::CalcInputUnitKind::Amount, Some("BRL"))
        );
        let [q1, q2, undated] = [&revenue.cells[0], &revenue.cells[1], &revenue.cells[2]];
        assert_eq!(
            (q2.value.as_str(), q2.scale, q2.period_kind),
            ("1910.6", 6, PeriodKind::Quarter)
        );
        assert_eq!(undated.scale, 9);
        assert_eq!(q2.passage, Some(target("span-q2")));
        assert_eq!(q1.passage, None);
        assert_eq!(
            [q1.figure_check, q2.figure_check, undated.figure_check],
            [
                FigureCellCheck::NotFound,
                FigureCellCheck::Found,
                FigureCellCheck::Unchecked
            ]
        );
        assert!(revenue.cells.iter().all(|cell| cell.ended.is_none()));
        // Another spelling, basis, scope or currency is another row.
        for id in ["spelling", "guidance", "separate", "usd"] {
            assert!(
                rows.iter().any(|(_, cells)| cells == &vec![id]),
                "{id}: {rows:?}"
            );
        }
        assert!(entity_figures(&world, "n3", &sources, None).rows.is_empty());
    }

    #[test]
    fn an_ended_cell_names_the_claim_that_replaced_it_and_its_value() {
        let first = figure("EBITDA ajustado", "2T25", Some("2025-06-30"), "402.5", 1e6);
        let first = Figure {
            currency: Some("KRW".into()),
            ..first
        };
        let restated = Figure {
            value: "1".into(),
            scale: 1e9,
            currency: Some("USD".into()),
            ..first.clone()
        };
        let mut plain = claim("plain", "n1", None, None);
        plain.proposition = "O EBITDA ajustado do 2T25 foi revisado para R$ 0,41 bilhão.".into();
        let mut unknown = claim("unknown", "n1", None, None);
        unknown.proposition = "EBITDA guidance was revised to $1 billion.".into();
        let world = body(vec![
            ended(claim("first", "n1", Some(&first), None), "restated"),
            claim("restated", "n1", Some(&restated), None),
            ended(claim("by-plain", "n1", Some(&first), None), "plain"),
            plain,
            ended(claim("by-unknown", "n1", Some(&first), None), "unknown"),
            unknown,
            ended(
                claim("by-hidden", "n1", Some(&first), None),
                "not-in-this-world",
            ),
        ]);
        let figures = entity_figures(&world, "n1", &BTreeMap::new(), None);
        let cell = |id: &str| {
            figures
                .rows
                .iter()
                .flat_map(|row| &row.cells)
                .find(|cell| cell.claim_id == id)
                .unwrap()
                .clone()
        };
        assert_eq!(
            cell("first").ended,
            Some(FigureEnded {
                replaced_by: Some(FigureReplacement {
                    claim_id: "restated".into(),
                    value: Some("1".into()),
                    scale: Some(9),
                    unit_kind: Some(crate::domain::CalcInputUnitKind::Amount),
                    currency: Some("USD".into()),
                })
            })
        );
        assert_eq!(cell("restated").ended, None);
        // A replacing claim with no structure gives the one figure its proposition states.
        assert_eq!(
            cell("by-plain").ended.unwrap().replaced_by,
            Some(FigureReplacement {
                claim_id: "plain".into(),
                value: Some("0.41".into()),
                scale: Some(9),
                unit_kind: Some(crate::domain::CalcInputUnitKind::Amount),
                currency: Some("BRL".into()),
            })
        );
        let unknown = cell("by-unknown").ended.unwrap().replaced_by.unwrap();
        assert_eq!(
            serde_json::to_value(unknown).unwrap(),
            serde_json::json!({
                "claimId": "unknown", "value": null, "scale": null,
            })
        );
        // A replacing claim this World does not show is not named.
        assert_eq!(
            cell("by-hidden").ended,
            Some(FigureEnded { replaced_by: None })
        );
        let wire = serde_json::to_value(&figures).unwrap();
        let first = wire["rows"][0]["cells"]
            .as_array()
            .unwrap()
            .iter()
            .find(|cell| cell["claimId"] == "first")
            .unwrap();
        assert_eq!(
            first["ended"]["replacedBy"],
            serde_json::json!({
                "claimId": "restated", "value": "1", "scale": 9, "unitKind": "amount", "currency": "USD",
            }),
            "{wire}"
        );
        assert_eq!(first["figureCheck"], "unchecked");
        assert_eq!(first["periodKind"], "quarter");
        assert_eq!(wire["rows"][0]["unitKind"], "amount");
    }
}

#[test]
fn figure_period_keeps_the_source_language_and_derives_a_calendar_half() {
    let mut proposed = proposal("EBIT", 118.3, 1e6, Amount, Some("EUR"));
    proposed.period = "first half of 2026".into();
    proposed.period_kind = PeriodKind::Half;
    proposed.period_end = None;
    let fact = "EBIT was EUR 118.3 million for the first half of 2026.";
    let kept = keep(
        fact,
        "EBIT im ersten Halbjahr 2026: 118,3 Mio. EUR.",
        &proposed,
    )
    .unwrap();
    assert_eq!(kept.period, "ersten Halbjahr 2026");
    assert_eq!(kept.period_end.as_deref(), Some("2026-06-30"));
    let other_half = keep(
        fact,
        "EBIT im zweiten Halbjahr 2026: 118,3 Mio. EUR.",
        &proposed,
    )
    .unwrap();
    assert_eq!(other_half.period_end, None);
}

#[test]
fn figure_period_keeps_the_stated_range_for_the_matching_fiscal_year() {
    let mut proposed = proposal("EBIT", 210.0, 1e6, Amount, Some("EUR"));
    proposed.period = "FY2026".into();
    proposed.period_kind = PeriodKind::FiscalYear;
    proposed.period_end = Some("2026".into());
    let fact = "The board expects EBIT of EUR 210 million for FY2026.";
    let passage = "Geschäftsjahr 2026 (1. Januar bis 31. Dezember 2026): EBIT 210 Mio. EUR. Geschäftsjahr 2025 (1. Januar bis 31. Dezember 2025): 208 Mio. EUR.";
    let kept = keep(fact, passage, &proposed).unwrap();
    assert_eq!(kept.period, "1. Januar bis 31. Dezember 2026");
    assert_eq!(kept.period_end.as_deref(), Some("2026-12-31"));
    let unknown = keep(fact, "EBIT of EUR 210 million for FY2026.", &proposed).unwrap();
    assert_eq!(unknown.period_end.as_deref(), Some("2026"));
}

#[test]
fn figure_period_uses_an_explicit_calendar_quarter_and_full_english_range() {
    let mut proposed = proposal("Revenue", 5.0, 1e6, Amount, Some("USD"));
    proposed.period = "Q2 2026".into();
    proposed.period_end = None;
    let fact = "Revenue was $5 million.";
    let calendar = keep(
        fact,
        "Revenue was $5 million in calendar Q2 2026.",
        &proposed,
    )
    .unwrap();
    assert_eq!(calendar.period_end.as_deref(), Some("2026-06-30"));
    let fiscal = keep(fact, "Revenue was $5 million in fiscal Q2 2026.", &proposed).unwrap();
    assert_eq!(fiscal.period_end, None);
    proposed.period = "FY2026".into();
    proposed.period_kind = PeriodKind::FiscalYear;
    let range = keep(
        fact,
        "Revenue was $5 million from January 1 through December 31, 2026.",
        &proposed,
    )
    .unwrap();
    assert_eq!(range.period, "January 1 through December 31, 2026");
    assert_eq!(range.period_end.as_deref(), Some("2026-12-31"));
}

#[test]
fn consecutive_quarters_cannot_move_a_figure_into_the_next_period() {
    let mut proposed = proposal("revenue", 10.0, 1e6, Amount, Some("USD"));
    let q1_fact =
        "Calendar Q1 2025 revenue, for the quarter ending March 2025, was USD 10 million.";
    let q2 = "For April 1, 2025 to June 30, 2025, revenue was USD 12 million.";
    let passage = format!("{q1_fact} {q2}");
    proposed.period = "Calendar Q1 2025".into();
    proposed.period_end = Some("2025-03".into());
    let kept = keep(q1_fact, &passage, &proposed).unwrap();
    assert_eq!(kept.period_end.as_deref(), Some("2025-03-31"));
    assert_eq!(kept.period, "Calendar Q1 2025");
    // Either a stated calendar quarter or the supplied month excludes June.
    proposed.period_end = Some("2025".into());
    let kept = keep("Revenue was USD 10 million.", q2, &proposed).unwrap();
    assert_eq!(kept.period_end.as_deref(), Some("2025"));
    proposed.period = "Q1 2025".into();
    proposed.period_end = Some("2025-03".into());
    let kept = keep("Revenue was USD 10 million.", q2, &proposed).unwrap();
    assert_eq!(kept.period_end.as_deref(), Some("2025-03"));
    proposed.period_end = Some("2025-03-30".into());
    let kept = keep(q1_fact, &passage, &proposed).unwrap();
    assert_eq!(kept.period_end.as_deref(), Some("2025-03-30"));

    // When the proposal supplies only a year, the fact can disambiguate that year.
    proposed.period = "2025 quarter".into();
    proposed.period_end = Some("2025".into());
    let kept = keep(q1_fact, &passage, &proposed).unwrap();
    assert_eq!(kept.period_end.as_deref(), Some("2025-03-31"));
    let kept = keep("Revenue was USD 10 million.", &passage, &proposed).unwrap();
    assert_eq!(kept.period_end.as_deref(), Some("2025"));
    assert_eq!(kept.period, proposed.period);
}

#[test]
fn a_calendar_year_inside_a_quarter_or_half_names_only_that_period() {
    let fact = "Revenue was USD 10 million.";
    for (kind, label, end) in [
        (
            PeriodKind::Quarter,
            "first quarter of calendar year 2025",
            "2025-03-31",
        ),
        (
            PeriodKind::Quarter,
            "second quarter of the calendar year 2025",
            "2025-06-30",
        ),
        (
            PeriodKind::Quarter,
            "third quarter of calendar year 2025",
            "2025-09-30",
        ),
        (
            PeriodKind::Half,
            "first half of the calendar year 2025",
            "2025-06-30",
        ),
    ] {
        let mut proposed = proposal("revenue", 10.0, 1e6, Amount, Some("USD"));
        proposed.period = label.into();
        proposed.period_kind = kind;
        proposed.period_end = Some("2025".into());
        let passage = format!("For the {label}, revenue was USD 10 million.");
        assert_eq!(
            keep(fact, &passage, &proposed)
                .unwrap()
                .period_end
                .as_deref(),
            Some(end),
            "{label}"
        );
    }
}

#[test]
fn independent_periods_in_one_proposed_label_keep_the_supplied_precision() {
    let fact = "Revenue was USD 10 million.";
    let passage = "Calendar Q1 2025 revenue was USD 10 million.";
    for label in [
        "first quarter of calendar year 2025 and calendar year 2025",
        "Q1 2025 and full year 2025",
    ] {
        let mut proposed = proposal("revenue", 10.0, 1e6, Amount, Some("USD"));
        proposed.period = label.into();
        proposed.period_end = Some("2025".into());
        let kept = keep(fact, passage, &proposed).unwrap();
        assert_eq!(kept.period_end.as_deref(), Some("2025"));
        assert_eq!(kept.period, label);
    }
}

#[test]
fn figure_period_uses_the_interim_reporting_range_only_when_stated() {
    let mut proposed = proposal("中間配当", 24.0, 1.0, Amount, Some("JPY"));
    proposed.period = "unknown".into();
    proposed.period_kind = PeriodKind::Unknown;
    proposed.period_end = None;
    let fact = "中間配当は1株当たり24円とする。";
    let alone = keep(fact, fact, &proposed).unwrap();
    assert_eq!(alone.period_end, None);
    let reporting = "2027年3月期 第2四半期(中間期)決算短信。2026年4月1日から2026年9月30日までの業績。中間配当は1株当たり24円とする。";
    let kept = keep(fact, reporting, &proposed).unwrap();
    assert_eq!(kept.period, "2026年4月1日から2026年9月30日まで");
    assert_eq!(kept.period_end.as_deref(), Some("2026-09-30"));
}
