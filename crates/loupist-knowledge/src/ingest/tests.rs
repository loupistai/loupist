use super::*;

#[test]
fn locale_scope_and_unit_aliases_keep_the_source() {
    let result=batch(&format!("{HEADER}005930,2024,매출액,KRW,KRW,reported,US/Canada,ko-KR,억,12\r\nGOOG,2024,Revenue,USD,USD,reported,group,en-US,million,12"));
    assert_eq!(result.figures[0].amount, "1200000000 KRW");
    assert_eq!(
        result.figures[0].observation.measurement.measurement_scope,
        "US/Canada"
    );
    assert_eq!(result.figures[1].amount, "12000000 USD");
    assert_eq!(metrics::scale("zh-TW", "億"), Some(8));
    assert_eq!(metrics::scale("zh-CN", "亿"), Some(8));
    let raw = "symbol,period,metric,unit,basis,scope,value\nGOOG,2024,roe,pct,reported,group,12";
    let f = batch(raw).figures.remove(0);
    assert_eq!(f.observation.measurement.unit, "percent");
    assert_eq!(f.raw_unit, "pct");
    assert!(batch(&raw.replace("group", "US//Canada"))
        .figures
        .is_empty());
}

#[test]
fn fab_codes_are_not_multiples() {
    assert!(!metrics::quantity_label("m15x"));
    assert!(metrics::quantity_label("15x"));
}

const HEADER: &str = "symbol,period,metric,unit,currency,basis,scope,lang,scale,value\r\n";
fn batch(s: &str) -> Batch {
    prepare(s, &Trust::custom(Some(40)).unwrap()).unwrap()
}

fn preview_only(raw: &str) -> String {
    let result = batch(raw);
    assert!(result.figures.is_empty() && result.chart.is_none(), "{raw}");
    assert!(!result.blocks.is_empty(), "{raw}");
    result.blocks.join("\n")
}

#[test]
fn explicit_instrument_identity_survives_format_changes_without_merging_namesakes() {
    let csv = "instrument,symbol,period,metric,value,unit,currency,scope,basis\ncrypto,BTC,2025,market_cap,1.010,USDT,USDT,network,reported";
    let figure = batch(csv).figures.remove(0);
    assert_eq!(figure.amount, "1.010 USDT");
    assert_eq!(figure.observation.measurement.metric, "market_cap");
    assert_eq!(
        figure.subject.assets[0].1,
        crate::AssetKind::Instrument {
            category: "crypto".into()
        }
    );
    let raw = r#"{"symbol":"BTC","period":"2025","scope":"network","basis":"reported","unit":"BTC","rows":[{"instrument":"crypto","metric":"supply","value":"1"},{"instrument":"index","metric":"supply","value":"2"},{"instrument":"crypto","terms":"wrapped","metric":"supply","value":"3"}]}"#;
    let rows = batch(raw).figures;
    assert_eq!(rows[0].subject.asset_id, figure.subject.asset_id);
    assert_ne!(rows[1].subject.asset_id, figure.subject.asset_id);
    assert_ne!(rows[2].subject.asset_id, figure.subject.asset_id);
    preview_only(&csv.replace("USDT", "usdt"));
    preview_only(
        &csv.replace("instrument,symbol", "instrument,lei,symbol")
            .replace("crypto,BTC", "crypto,1234,BTC"),
    );
}

#[test]
fn parent_amounts_are_shown_once_and_never_assigned_to_children() {
    let periods = r#"{"symbol":"GOOG","unit":"USD","currency":"USD","scope":"group","basis":"GAAP","Revenue":42,"rows":[{"period":"2023"},{"period":"2024"}]}"#;
    let prices = r#"{"symbol":"GOOG","last":42,"rows":[{"timestamp":0},{"timestamp":60000}]}"#;
    for (raw, field) in [(periods, "Revenue"), (prices, "last")] {
        let block = preview_only(raw);
        assert_eq!(block.matches(&format!("| {field} | 42 |")).count(), 1);
        assert!(block.contains("/rows/1"));
    }
    preview_only(r#"{"symbol":"GOOG","last":42,"rows":[{"timestamp":0,"close":1}]}"#);
}

#[test]
fn chart_detection_checks_supplied_fields_without_inventing_prices() {
    for fields in [
        r#""low":3"#,
        r#""high":1"#,
        r#""open":1,"low":2,"high":3"#,
        r#""open":3,"low":1,"high":2"#,
        r#""open":3,"low":3,"high":4"#,
        r#""open":1,"low":1,"high":1"#,
        r#""volume":-1"#,
    ] {
        preview_only(&format!(
            r#"{{"symbol":"TM","timestamp":0,"close":2,{fields}}}"#
        ));
    }
    let partial = batch("symbol,date,close,open\nA,2025-01-01,7,6");
    assert_eq!(
        partial.chart.unwrap()["bars"][0],
        json!({"timestamp":1735689600000i64,"open":6.0,"close":7.0})
    );
    preview_only("symbol,timestamp,last\nTM,8640000000060000,2");
    let valid = batch("symbol,timestamp,open,low,high,price,volume\nTM,8640000000000000,1,1,2,2,0");
    assert_eq!(valid.chart.unwrap()["bars"][0]["close"], 2.0);
}

#[test]
fn scale_language_and_calendar_month_must_be_unambiguous() {
    let raw = "symbol,period,metric,unit,currency,basis,scope,scale,value\nGOOG,2024-01,Revenue,USD,USD,GAAP,group,trillion,1";
    preview_only(raw);
    let english = raw.replace("scale,value", "scale,value,lang") + ",en";
    assert_eq!(
        batch(&english).figures[0].observation.value.value,
        "1000000000000"
    );
    preview_only(&english.replace("2024-01", "2024-+1"));
}

#[test]
fn exact_across_formats() {
    let mut csv = HEADER.to_string();
    let mut json = String::from(
        r#"{"entity":"삼성전자","date":"2024-02-29","currency":"KRW","unit":"통화","scope":"group","basis":"reported","scale":"억","lang":"ko","a~/b":["#,
    );
    for i in 0..200 {
        csv.push_str(&format!(
            "005930,2024-Q1,매출액,통화,KRW,reported,group,ko,억,\"{i}.010\"\r\n"
        ));
        if i != 0 {
            json.push(',')
        }
        json.push_str(&format!(r#"{{"metric":"매출액","value":{i}.010}}"#));
    }
    json.push_str("]}");
    for raw in [csv, json] {
        let start = std::time::Instant::now();
        let result = batch(&raw);
        eprintln!("200 rows ({}) {:?}", &raw[..1], start.elapsed());
        assert_eq!(result.figures.len(), 200);
        for (i, f) in result.figures.iter().enumerate() {
            assert_eq!(&raw[f.start..f.end], format!("{i}.010"));
            assert_eq!(f.observation.measurement.metric, "revenue");
            if raw.starts_with('{') {
                assert_eq!(f.pointer, format!("/a~0~1b/{i}/value"))
            } else {
                assert_eq!(f.row, i + 2)
            }
        }
        assert_eq!(result.figures[199].observation.value.value, "19901000000");
    }
}
#[test]
fn ambiguous_inputs_never_publish() {
    for s in [
        r#"{"x":[{"a":1,"\u0061":2}]}"#,
        "x,y;y\n1,2",
        "x,x\n1,2",
        "x,y\n1,\"2",
    ] {
        assert!(prepare(s, &Trust::paste()).is_err(), "{s}")
    }
    let data = format!(
        r#"{{"symbol":"GOOG","currency":"USD","results":[{}]}}"#,
        vec![r#"{"nested":{"unclassified":3}}"#; 25].join(",")
    );
    let result = batch(&data);
    assert_eq!(result.blocks.len(), 2);
    for item in ["GOOG", "USD", "/results/24/nested"] {
        assert!(result.blocks[1].contains(item))
    }
    assert!(
        batch("symbol,date,open,high,low,close,volume\nTM,2024-01-02,1,3,1,2,50")
            .chart
            .is_some()
    );
    for v in ["1e6", "1.3%", "3.4.5", "-", "0x10"] {
        assert!(batch(&format!(
            "{HEADER}GOOG,2024,revenue,USD,USD,GAAP,group,en,1,{v}"
        ))
        .figures
        .is_empty())
    }
}
#[test]
fn incompatible_scales_and_definitions() {
    use metrics::{metric, scale};
    for (lang, label, token, power) in [
        ("en", "Revenue", "billion", 9),
        ("de", "Umsatz", "Billion", 12),
        ("es", "Ingresos", "billón", 12),
        ("fr", "Chiffre d’affaires", "milliard", 9),
        ("fr", "Chiffre d'affaires", "milliard", 9),
        ("ko", "매출액", "억", 8),
        ("ja", "売上高", "万", 4),
        ("zh-Hant", "營業收入", "億", 8),
        ("zh-Hans", "营业收入", "仟", 3),
    ] {
        assert_eq!(metric(lang, label).as_deref(), Some("revenue"));
        assert_eq!(scale(lang, token), Some(power));
    }
    assert_eq!(
        metric("ko", "조정 영업이익").unwrap(),
        "adjusted:operating_income"
    );
    assert_eq!(metric("en", "Adjusted EBITDA").unwrap(), "adjusted:ebitda");
    assert_eq!(metric("en", "Non-GAAP EPS").unwrap(), "non-gaap:eps");
}
#[test]
fn never_coalesce_siblings() {
    for (a, b) in [
        ("005930", "005935"),
        ("GOOG", "GOOGL"),
        ("BRK.A", "BRK.B"),
        ("VOW.DE", "VOW3.DE"),
        ("7203.T", "TM"),
        ("2330.TW", "TSM"),
        ("9988.HK", "BABA"),
    ] {
        let find = |symbol: &str| {
            batch(&format!(
                "{HEADER}{symbol},2024,revenue,USD,USD,GAAP,group,en,1,42"
            ))
            .figures
            .remove(0)
            .subject
        };
        let (x, y) = (find(a), find(b));
        assert_eq!(x.assets[0], y.assets[0]);
        assert_ne!(x.asset_id, y.asset_id);
        assert_ne!(x.assets[x.assets.len() - 2], y.assets[y.assets.len() - 2]);
        if b == "TM" {
            assert!(
                matches!(&y.assets[2].1,crate::AssetKind::Security{underlying:Some(link),..} if link.security_id==x.assets[1].0)
            )
        }
    }
    for name in [
        "Samsung",
        "삼성",
        "Mitsubishi",
        "Alibaba",
        "Tata",
        "Siemens",
        "SK",
        "BYD",
        "Reliance",
        "Ping An",
    ] {
        let result=batch(&format!("entity,period,metric,unit,currency,basis,scope,value\n{name},2024,revenue,USD,USD,GAAP,group,1"));
        assert_eq!(result.identity_review, [name]);
        assert!(result.figures.is_empty())
    }
}

#[test]
fn wide_rows_are_atomic_and_retain_the_raw_cell() {
    let raw="entity,period,unit,currency,scope,basis,Revenue,Adjusted EBITDA\nToyota,2024,USD,USD,group,reported,1.00,-3";
    let result = batch(raw);
    assert_eq!(result.figures.len(), 2);
    let f = &result.figures[0];
    assert_eq!(f.label, "Adjusted EBITDA");
    assert_eq!(&raw[f.start..f.end], "-3");
    for bad in [
        raw.replace("Revenue", "unknown"),
        raw.replace("2024", "2024-Q5"),
        raw.replace("1.00", "10e2"),
        raw.replace("group", "unknown"),
    ] {
        assert!(batch(&bad).figures.is_empty())
    }
}

fn figures_for(fields: &str, rows: &[&str]) -> Batch {
    let mut raw = format!("{fields},period,metric,value,unit,currency,scope,basis");
    for row in rows {
        raw.push_str(&format!(
            "\n{row},2025,revenue,42.010,USD,USD,group,reported"
        ));
    }
    batch(&raw)
}

#[test]
fn market_notation_and_mixed_issuer_rows_keep_source_precision() {
    let rows = figures_for(
        "entity,ticker,venue",
        &[
            "주성엔지니어링,036930,KOSDAQ",
            ",036930.KQ,",
            ",KOSDAQ:036930,",
            ",036930,XKOS",
            "SK하이닉스,000660,KRX",
            ",000660.KS,",
            ",AAPL,XNAS",
            ",6758.T,",
            ",6758,XTKS",
            ",VOD.L,",
            ",VOD,XLON",
            "Example Private,,",
            "example private,,",
            ",005930.KS,",
            ",005930,Q495372",
            ",005930,XKRX",
        ],
    );
    assert_eq!(rows.figures.len(), 16);
    let id = |i: usize| &rows.figures[i].subject.asset_id;
    for (a, b) in [
        (0, 1),
        (0, 2),
        (0, 3),
        (4, 5),
        (7, 8),
        (9, 10),
        (11, 12),
        (13, 14),
        (13, 15),
    ] {
        assert_eq!(id(a), id(b));
    }
    assert_eq!(
        rows.figures
            .iter()
            .map(|r| &r.subject.asset_id)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        7
    );
    assert!(rows
        .figures
        .iter()
        .all(|r| r.observation.value.value == "42.010"));
    assert_eq!(rows.figures[0].subject.name, "주성엔지니어링");
    assert_eq!(rows.figures[4].subject.symbol.as_deref(), Some("000660"));
    assert_eq!(rows.figures[11].subject.reference, "source");
    assert_eq!(rows.figures[13].subject.assets.len(), 3);
}

#[test]
fn disambiguation_is_atomic_and_never_discards_a_conflicting_qualifier() {
    for (fields, wrong) in [
        ("entity", "unknown"),
        ("entity", "12 USD"),
        ("symbol", "--"),
        ("symbol,venue", "036930.KQ,XKRX"),
        ("symbol,venue", "005930,XNAS"),
        ("entity,symbol", "삼성전자,AAPL"),
        ("symbol,quoteCurrency", "005930,USD"),
        ("symbol,ticker", "BTC,ETH"),
        ("symbol,terms", "GOOG,A"),
        ("symbol,isin", "AAPL,US0378331004"),
        ("symbol,figi", "AAPL,BBG000B9XRY5"),
        ("symbol,lei", "AAPL,HWUPKR0MPOU8FGXBT300"),
    ] {
        let bad = figures_for(fields, &[wrong]);
        assert!(bad.figures.is_empty(), "{wrong}");
        assert_eq!(bad.issues[0].row, 2);
        assert_eq!(bad.identity_review.len(), 1);
    }
    for (data, row) in [
        (["ABC,XNAS", "ABC,XLON", "ABC,"], 4),
        (["ABC,", "ABC,XNAS", "ABC,XLON"], 2),
        (["ABC,XNAS", "ABC,XLON", "036930.KQ,XKRX"], 4),
    ] {
        let bad = figures_for("symbol,venue", &data);
        assert!(bad.figures.is_empty());
        assert_eq!(bad.issues[0].row, row);
    }
    let same = figures_for(
        "symbol,venue,entity",
        &["000660,XKRX,SK하이닉스", "000660,XKRX,에스케이하이닉스"],
    );
    assert_eq!(same.figures.len(), 2);
    assert_eq!(
        same.figures[0].subject.asset_id,
        same.figures[1].subject.asset_id
    );
    let affiliate = figures_for(
        "symbol,venue,entity",
        &[
            "000660,XKRX,SK hynix",
            "000660,XKRX,SK hynix Semiconductor (China) Ltd.",
        ],
    );
    assert!(affiliate.figures.is_empty());
    let wrong = figures_for("symbol,venue,entity", &["ABC,XNAS,Alpha", "ABC,XNAS,Beta"]);
    assert!(wrong.figures.is_empty());
    assert_eq!(wrong.issues[0].row, 3);
}

#[test]
fn security_identifiers_must_agree_and_remain_source_claims() {
    let data = figures_for(
        "ticker,venue,isin,figi,lei",
        &[
            "AAPL,XNAS,US0378331005,BBG000B9XRY4,HWUPKR0MPOU8FGXBT394",
            ",,US0378331005,,",
            ",,,BBG000B9XRY4,",
            ",,,,HWUPKR0MPOU8FGXBT394",
        ],
    );
    assert_eq!(data.figures.len(), 4);
    let first = &data.figures[0].subject;
    assert!(data
        .figures
        .iter()
        .all(|r| r.subject.asset_id == first.asset_id && r.subject.assets.is_empty()));
    let bad = figures_for("symbol,isin", &["AAPL,US0378331005", "AAPL,US5949181045"]);
    assert!(bad.figures.is_empty());
    assert_eq!(bad.issues[0].row, 3);
}

#[test]
fn instruments_keep_categories_networks_and_original_metric_units() {
    let raw = r#"{"period":"2025","scope":"network","basis":"reported","rows":[
        {"instrument":"crypto","symbol":"SOL","entity":"Solana","metric":"tvl","unit":"USD","currency":"USD","value":"1"},
        {"instrument":"crypto","symbol":"BTC","metric":"market_cap","unit":"USDT","currency":"USDT","value":"2"},
        {"symbol":"BTC-USD","metric":"funding_rate","unit":"%","value":"0.015"},
        {"symbol":"ETH-KRW","metric":"net_flow","unit":"ETH","value":"4"},
        {"instrument":"etf","ticker":"SPY","metric":"aum","unit":"USD","currency":"USD","value":"5"},
        {"instrument":"fx","symbol":"USD/KRW","metric":"spot","unit":"KRW","currency":"KRW","value":"6"},
        {"instrument":"commodity","entity":"Gold","metric":"stockpile","unit":"oz","value":"7"},
        {"instrument":"crypto","symbol":"USDC","network":"Solana","contract":"token","metric":"supply","unit":"USDC","value":"8"},
        {"instrument":"crypto","symbol":"USDC","network":"Ethereum","contract":"token","metric":"supply","unit":"USDC","value":"9"}
    ]}"#;
    let parsed = batch(raw);
    assert!(parsed.issues.is_empty(), "{}", json!(parsed.issues));
    let rows = parsed.figures;
    assert_eq!(rows.len(), 9);
    assert_ne!(rows[7].subject.asset_id, rows[8].subject.asset_id);
    assert_eq!(rows[2].observation.measurement.unit, "percent");
    assert_eq!(rows[3].observation.measurement.unit, "ETH");
    assert_eq!(rows[6].subject.name, "Gold");
    preview_only(&raw.replace("\"network\":\"Solana\",", ""));
}

#[test]
fn qualified_listings_cannot_fork_or_reuse_a_trading_venue_figi() {
    let conflicting = figures_for(
        "instrument,ticker,venue,figi",
        &["etf,ONE,XNAS,BBG000B9XRY4", "etf,TWO,XLON,BBG000B9XRY4"],
    );
    assert!(conflicting.figures.is_empty());
    assert_eq!(conflicting.issues[0].row, 3);
    let mixed = figures_for(
        "instrument,ticker,venue",
        &["equity,AAPL,XNAS", ",AAPL,XNAS"],
    );
    assert_eq!(
        mixed.figures[0].subject.asset_id,
        mixed.figures[1].subject.asset_id
    );
    let siblings = figures_for(
        "symbol,isin",
        &["005930,KR7005930003", "005935,KR7005930003"],
    );
    assert!(siblings.figures.is_empty());
    assert_eq!(siblings.issues[0].row, 3);
    let samsung = figures_for("ticker,lei", &["005930,9884007ER46L6N7EI764"]);
    let claim = samsung.figures[0].subject.claim.as_ref().unwrap();
    assert_eq!(
        claim.identifiers("삼성전자").unwrap()["lei"],
        "9884007ER46L6N7EI764"
    );
}

#[test]
fn price_rows_report_their_own_errors_without_publishing_a_partial_chart() {
    let rejected = batch("symbol,date,close,volume\nGOOG,2025-01-01,5,2\nGOOG,2025-01-02,6,-1\nGOOG,2025-01-03,wrong,8");
    assert!(rejected.chart.is_none() && rejected.figures.is_empty());
    assert_eq!(
        rejected
            .issues
            .iter()
            .map(|i| (i.row, i.field))
            .collect::<Vec<_>>(),
        vec![(3, "volume"), (4, "close")]
    );
    let accepted =
        batch(r#"[{"symbol":"GOOG","date":"2025-01-01","close":5,"open":null,"volume":null}]"#);
    assert_eq!(
        accepted.chart.unwrap()["bars"][0],
        json!({"timestamp":1735689600000i64,"close":5.0})
    );
}

#[test]
fn structured_names_use_the_same_utf8_limit_as_world_labels() {
    let name = format!("{}A", "가".repeat(85));
    let accepted = figures_for("entity", &[&name]);
    assert_eq!(accepted.figures[0].subject.name, name);
    let rejected = figures_for("entity", &[&format!("{name}B")]);
    assert!(rejected.figures.is_empty());
    assert_eq!(rejected.issues[0].field, "subject");
}

#[test]
fn custom_metrics_work_without_instrument_and_cross_script_listings_merge() {
    let custom = batch(
        "entity,ticker,venue,period,metric,value,unit,scope,basis\n\
         SK hynix,000660,XKRX,2025-Q1,hbm_revenue_share,42,percent,group,reported\n\
         SK하이닉스,000660,XKRX,2025-Q2,hbm_revenue_share,46,percent,group,reported",
    );
    assert!(custom.issues.is_empty(), "{}", json!(custom.issues));
    assert_eq!(custom.figures.len(), 2);
    assert_eq!(
        custom.figures[0].subject.asset_id,
        custom.figures[1].subject.asset_id
    );
    let localized = batch(
        "entity,period,metric,value,unit,scope,basis\nAcme,2025,throughput,1,台/日,group,reported",
    );
    assert_eq!(localized.figures[0].observation.measurement.unit, "台/日");
    let placeholder = batch(
        "entity,period,metric,value,unit,scope,basis\nAcme,2025,unknown,1,percent,group,reported",
    );
    assert!(placeholder.figures.is_empty());
}

#[test]
fn cross_script_listing_rejects_conflicting_third_name_in_both_orders() {
    let forward = batch(
        "entity,ticker,venue,period,metric,value,unit,currency,scope,basis\n\
         SK hynix,000660,XKRX,2021-Q1,operating_income,11,USD,USD,group,reported\n\
         SK하이닉스,000660,XKRX,2021-Q2,operating_income,22,USD,USD,group,reported\n\
         엘지화학,000660,XKRX,2021-Q3,operating_income,33,USD,USD,group,reported",
    );
    assert!(forward.figures.is_empty());
    assert_eq!(forward.issues[0].row, 4);
    assert_eq!(forward.issues[0].field, "subject");

    let reverse = batch(
        "entity,ticker,venue,period,metric,value,unit,currency,scope,basis\n\
         SK하이닉스,000660,XKRX,2021-Q1,operating_income,11,USD,USD,group,reported\n\
         SK hynix,000660,XKRX,2021-Q2,operating_income,22,USD,USD,group,reported\n\
         LG Chem,000660,XKRX,2021-Q3,operating_income,33,USD,USD,group,reported",
    );
    assert!(reverse.figures.is_empty());
    assert_eq!(reverse.issues[0].row, 4);
    assert_eq!(reverse.issues[0].field, "subject");

    let repeat_valid = batch(
        "entity,ticker,venue,period,metric,value,unit,currency,scope,basis\n\
         SK hynix,000660,XKRX,2021-Q1,operating_income,11,USD,USD,group,reported\n\
         SK하이닉스,000660,XKRX,2021-Q2,operating_income,22,USD,USD,group,reported\n\
         SK하이닉스,000660,XKRX,2021-Q3,operating_income,33,USD,USD,group,reported",
    );
    assert!(repeat_valid.issues.is_empty());
    assert_eq!(repeat_valid.figures.len(), 3);
    assert_eq!(
        repeat_valid.figures[0].subject.asset_id,
        repeat_valid.figures[2].subject.asset_id
    );
}
