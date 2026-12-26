//! Pure preparation for a World import. No model or connector access.
mod identity;
pub mod metrics;
mod registry;
pub(crate) use identity::Claim;
pub(crate) use registry::Registry;
pub(crate) use resolve::{issuer_names, starter_aliases, starter_issuer_id, starter_listing};
mod parse;
mod resolve;
#[cfg(test)]
mod tests;

use crate::{belief::Trust, digest, scope::Session, Error, ObservationRecord, Result};
use caseless::Caseless;
use chrono::{Months, NaiveDate};
use parse::{JsonBlockRenderer, Row};
use resolve::Subject;
use serde::Serialize;
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

fn key(s: &str) -> String {
    s.nfkc()
        .default_case_fold()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Figure {
    pub subject: Subject,
    pub label: String,
    pub period: String,
    pub observation: ObservationRecord,
    pub power: u8,
    pub raw_value: String,
    pub raw_unit: String,
    pub title: String,
    pub amount: String,
    pub start: usize,
    pub end: usize,
    pub row: usize,
    pub pointer: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub row: usize,
    pub field: &'static str,
    pub reason: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    pub digest: String,
    pub authority_rank: u8,
    pub origin_taint_json: String,
    pub figures: Vec<Figure>,
    pub blocks: Vec<String>,
    pub identity_review: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<Issue>,
    pub chart: Option<Value>,
}

fn date(s: &str) -> Option<NaiveDate> {
    let day = NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()?;
    (day.to_string() == s && s.len() == 10).then_some(day)
}
fn period(row: &Row) -> Option<(&str, (i64, i64))> {
    let (label, start, end) = match (row.get("date"), row.get("period")) {
        (Some(s), None) => {
            let d = date(s)?;
            (s, d, d.succ_opt()?)
        }
        (None, Some(s)) => {
            let year = s.get(..4)?;
            if !year.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let y = year.parse::<i32>().ok()?;
            let (month, len) = match s.get(4..)? {
                "" => (1, 12),
                "-Q1" => (1, 3),
                "-Q2" => (4, 3),
                "-Q3" => (7, 3),
                "-Q4" => (10, 3),
                v if matches!(v.as_bytes(), [b'-', b'0'..=b'9', b'0'..=b'9']) => {
                    (v[1..].parse().ok()?, 1)
                }
                _ => return None,
            };
            let d = NaiveDate::from_ymd_opt(y, month, 1)?;
            (s, d, d.checked_add_months(Months::new(len))?)
        }
        _ => return None,
    };
    let us = |d: NaiveDate| {
        d.and_time(chrono::NaiveTime::MIN)
            .and_utc()
            .timestamp_micros()
    };
    let times = (us(start), us(end));
    (times.0 >= -9007199254740991 && times.1 <= 9007199254740991).then_some((label, times))
}

fn figure_dimension(key: &str) -> bool {
    identity::FIELDS.contains(&key)
        || matches!(
            key,
            "currency" | "date" | "period" | "lang" | "scope" | "basis" | "scale" | "unit"
        )
}

pub(crate) fn check_resources() -> Result<()> {
    identity::check_venues()?;
    resolve::check_issuers()?;
    crate::identity_review::check_group_names()?;
    metrics::check_dictionary()
}

pub(crate) struct SourceRows(Vec<Row>);

impl SourceRows {
    pub(crate) fn read(raw: &str) -> Option<Self> {
        parse::parse(raw).ok().map(Self)
    }

    pub(crate) fn witness(&self, record: &Value) -> Option<Value> {
        let number = record["row"].as_u64()? as usize;
        let row = self.0.get(number.checked_sub(self.0.first()?.number)?)?;
        let start = record["start"].as_u64()? as usize;
        let end = record["end"].as_u64()? as usize;
        let mut ordered: Vec<_> = row.cells.iter().collect();
        ordered.sort_unstable_by_key(|(_, c)| c.start);
        let mut found = false;
        let mut budget = 4096usize;
        let mut fields = vec![];
        for (name, cell) in ordered {
            // Other measures on the same row may have been withdrawn independently.
            if cell.start == start && cell.end == end {
                found = true;
            } else if !figure_dimension(name) && name != "metric" {
                continue;
            }
            budget = budget.checked_sub(name.len() + cell.text.len())?;
            fields.push(json!({"name":name, "value":cell.text}));
        }
        found.then_some(Value::Array(fields))
    }
}

const MAX_ISSUES: usize = 10;

fn price_key(key: &str) -> bool {
    matches!(
        key.trim().to_ascii_lowercase().as_str(),
        "close" | "price" | "last" | "bid" | "ask"
    )
}

fn chart(rows: &mut [Row], issues: &mut Vec<Issue>) -> Option<Value> {
    for row in rows.iter_mut() {
        for (name, mut cell) in std::mem::take(&mut row.cells) {
            cell.text = cell.text.trim().to_owned();
            if row
                .cells
                .insert(name.trim().to_ascii_lowercase(), cell)
                .is_some()
            {
                row.ambiguous = true;
            }
        }
    }
    let first = rows.first()?;
    let symbol = first.get("symbol");
    let mut bars = vec![];
    let mut prev = None;
    let tf = if first.cells.contains_key("date") {
        "1D"
    } else {
        "1m"
    };
    for row in rows.iter() {
        match price_bar(row, first, tf, prev) {
            Ok((bar, time)) => {
                prev = Some(time);
                bars.push(bar);
            }
            Err(issue) => {
                issues.push(issue);
                if issues.len() == MAX_ISSUES {
                    break;
                }
            }
        }
    }
    issues
        .is_empty()
        .then(|| json!({"symbol":symbol,"bars":bars,"tf":tf}))
}

fn price_bar(
    row: &Row,
    first: &Row,
    tf: &str,
    prev: Option<i64>,
) -> std::result::Result<(Value, i64), Issue> {
    let issue = |field, reason| Issue {
        row: row.number,
        field,
        reason,
    };
    if row.ambiguous
        || row.cells.keys().any(|k| {
            !matches!(
                k.as_str(),
                "date"
                    | "timestamp"
                    | "symbol"
                    | "venue"
                    | "currency"
                    | "open"
                    | "high"
                    | "low"
                    | "close"
                    | "price"
                    | "last"
                    | "volume"
            )
        })
    {
        return Err(issue(
            "row",
            "Use one value per field and separate price bars from figures.",
        ));
    }
    if !row.get("symbol").is_some_and(|symbol| {
        symbol.len() <= 48
            && symbol
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".:_-/".contains(&b))
    }) {
        return Err(issue(
            "symbol",
            "Provide a symbol of up to 48 letters, digits or . : _ - /.",
        ));
    }
    for key in ["symbol", "currency", "venue"] {
        if row.get(key) != first.get(key) {
            return Err(issue(
                key,
                "Use the same symbol, currency and venue for all bars.",
            ));
        }
    }
    let time = match (row.cells.get("date"), row.cells.get("timestamp"), tf) {
        (Some(day), None, "1D") => date(&day.text)
            .ok_or_else(|| issue("date", "Provide a valid calendar date (YYYY-MM-DD)."))?
            .and_time(chrono::NaiveTime::MIN)
            .and_utc()
            .timestamp_millis(),
        (None, Some(time), "1m") => time
            .text
            .parse::<i64>()
            .map_err(|_| issue("timestamp", "Provide a whole timestamp in milliseconds."))?,
        _ => {
            return Err(issue(
                "timestamp",
                "Use either date or timestamp consistently across all rows.",
            ))
        }
    };
    if !(0..=8_640_000_000_000_000).contains(&time)
        || time % 60000 != 0
        || prev.is_some_and(|v| v >= time)
    {
        return Err(issue(
            if tf == "1D" { "date" } else { "timestamp" },
            "Use strictly increasing UTC times on minute boundaries.",
        ));
    }
    let number = |key| {
        row.get(key)
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .ok_or_else(|| issue(key, "Provide a finite number."))
    };
    let mut prices = ["close", "price", "last"]
        .into_iter()
        .filter(|k| row.cells.contains_key(*k));
    let price = prices
        .next()
        .filter(|_| prices.next().is_none())
        .ok_or_else(|| issue("close", "Provide exactly one of close, price or last."))?;
    let close = number(price)?;
    let mut bar = json!({"timestamp":time,"close":close});
    let mut open = close;
    if row.get("open").is_some() {
        open = number("open")?;
        bar["open"] = json!(open);
    }
    if row.get("high").is_some() {
        let high = number("high")?;
        if high < open.max(close) {
            return Err(issue("high", "High must cover open and close."));
        }
        bar["high"] = json!(high);
    }
    if row.get("low").is_some() {
        let low = number("low")?;
        if low > open.min(close) {
            return Err(issue("low", "Low must not exceed open or close."));
        }
        bar["low"] = json!(low);
    }
    if row.get("volume").is_some() {
        let volume = number("volume")?;
        if volume < 0.0 {
            return Err(issue("volume", "Supply a nonnegative volume."));
        }
        bar["volume"] = json!(volume);
    }
    Ok((bar, time))
}

pub fn prepare(raw: &str, trust: &Trust) -> Result<Batch> {
    build(raw, trust, None, Registry::default())
}

pub(crate) fn build(
    raw: &str,
    trust: &Trust,
    session: Option<&Session<'_>>,
    mut registry: Registry,
) -> Result<Batch> {
    let mut rows = parse::parse(raw)?;
    let mut batch = Batch {
        digest: digest(raw.as_bytes()),
        authority_rank: trust.rank as u8,
        origin_taint_json: crate::json(&trust.origins)?,
        figures: vec![],
        blocks: vec![],
        identity_review: vec![],
        issues: vec![],
        chart: None,
    };
    if rows.iter().any(|r| r.cells.keys().any(|k| price_key(k))) {
        batch.chart = chart(&mut rows, &mut batch.issues);
    } else {
        figures(raw, &rows, session, &mut registry, &mut batch)?;
        check_resources()?;
    }
    if !batch.issues.is_empty() {
        batch.figures.clear();
        batch.blocks = JsonBlockRenderer::render(&rows);
        if batch.blocks.iter().map(String::len).sum::<usize>() > 64 * 1024 * 1024 {
            return Err(Error::Invalid);
        }
    }
    Ok(batch)
}

fn figures(
    raw: &str,
    rows: &[Row],
    session: Option<&Session<'_>>,
    registry: &mut Registry,
    batch: &mut Batch,
) -> Result<()> {
    let mut cache = std::collections::HashMap::new();
    'rows: for row in rows {
        if batch.issues.len() == MAX_ISSUES {
            break;
        }
        let mut issue = |field, reason| {
            batch.issues.push(Issue {
                row: row.number,
                field,
                reason,
            })
        };
        if row.ambiguous
            || row.cells.iter().any(|(k, v)| {
                v.text.trim() != v.text
                    || (v.text.is_empty() && !identity::FIELDS.contains(&k.as_str()))
                    || matches!(v.text.as_str(), "true" | "false" | "null")
            })
        {
            issue("row", "Use one trimmed, nonempty value per field.");
            continue;
        }
        let mut amounts: Vec<_> = row
            .cells
            .keys()
            .map(String::as_str)
            .filter(|k| !figure_dimension(k) && !matches!(*k, "metric" | "value"))
            .map(|k| (k, k))
            .collect();
        match (row.get("metric"), row.get("value")) {
            (Some(label), Some(_)) if amounts.is_empty() => amounts.push((label, "value")),
            (None, None) if !amounts.is_empty() => (),
            _ => {
                issue("metric","Use metric and value together without extra measure columns, or use metric names as headers.");
                continue;
            }
        }
        if batch.figures.len() + amounts.len() > 100_000 {
            return Err(Error::Invalid);
        }
        let Some((period, times)) = period(row) else {
            issue(
                "period",
                "Provide one calendar period (YYYY, YYYY-Qn or YYYY-MM) or date (YYYY-MM-DD).",
            );
            continue;
        };
        let fields = identity::FIELDS.map(|k| row.get(k));
        let result = cache
            .entry((fields, times.0))
            .or_insert_with(|| resolve::resolve(row, times.0, session));
        let subject = match result.clone().and_then(|s| registry.bind(s)) {
            Ok(subject) => subject,
            Err(error) => {
                issue("subject", error);
                if let Some(term) = ["entity", "symbol", "ticker", "lei", "isin", "figi"]
                    .iter()
                    .find_map(|k| row.get(k))
                {
                    batch.identity_review.push(term.into());
                }
                continue;
            }
        };
        for (label, field) in amounts {
            let Some((measurement, value, power)) =
                metrics::measurement(row, raw, subject.asset_id.clone(), (label, field), times)
            else {
                issue("value","Check the metric, decimal value, unit, currency and scale. Use a single scope and basis. Slashes may separate scope components. Use snake_case for custom metrics.");
                continue 'rows;
            };
            let cell = &row.cells[field];
            let unit = match &measurement.denomination {
                crate::Denomination::Currency(code) if measurement.unit == "per_share" => {
                    format!("{code}/share")
                }
                crate::Denomination::Currency(code) => code.clone(),
                crate::Denomination::NonMonetary => measurement.unit.clone(),
            };
            let mut amount = format!("{} {unit}", value.value);
            if amount.len() > 96 {
                amount = format!("{}… {unit}", &value.value[..72])
            }
            batch.figures.push(Figure {
                title: format!("{period} · {}", measurement.metric),
                amount,
                subject: subject.clone(),
                label: label.into(),
                raw_value: cell.text.clone(),
                raw_unit: row.get("unit").unwrap_or_default().into(),
                period: period.into(),
                observation: ObservationRecord {
                    version: 1,
                    measurement,
                    value,
                    complete: true,
                },
                power,
                start: cell.start,
                end: cell.end,
                row: row.number,
                pointer: cell.pointer.clone(),
            });
        }
    }
    if batch.issues.is_empty() {
        for f in &batch.figures {
            if let Err(reason) = registry.verify(&f.subject) {
                batch.issues.push(Issue {
                    row: f.row,
                    field: "subject",
                    reason,
                });
                batch.identity_review.push(f.subject.name.clone());
                if batch.issues.len() == MAX_ISSUES {
                    break;
                }
            }
        }
    }
    Ok(())
}
