//! Pure preparation for a World import. No model or connector access.
mod identity;
pub mod metrics;
mod registry;
pub(crate) use identity::Claim;
pub(crate) use registry::Registry;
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

fn chart(rows: &[Row]) -> Option<Value> {
    let first = rows.first()?;
    let symbol = first.get("symbol")?;
    if symbol.len() > 48
        || !symbol
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".:_-/".contains(&b))
    {
        return None;
    }
    let mut bars = vec![];
    let mut prev = None;
    let tf = if first.get("date").is_some() {
        "1D"
    } else {
        "1m"
    };
    for row in rows {
        if row.ambiguous
            || row.get("symbol") != Some(symbol)
            || row.get("currency") != first.get("currency")
            || row.get("venue") != first.get("venue")
            || row.get("metric").is_some()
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
            return None;
        }
        let time = match (row.get("date"), row.get("timestamp"), tf) {
            (Some(s), None, "1D") => date(s)?
                .and_time(chrono::NaiveTime::MIN)
                .and_utc()
                .timestamp_millis(),
            (None, Some(s), "1m") => s.parse::<i64>().ok()?,
            _ => return None,
        };
        if !(0..=8_640_000_000_000_000).contains(&time)
            || time % 60000 != 0
            || prev.is_some_and(|v| v >= time)
        {
            return None;
        }
        prev = Some(time);
        let number = |k: &str| row.get(k)?.parse::<f64>().ok().filter(|n| n.is_finite());
        let mut prices = ["close", "price", "last"]
            .into_iter()
            .filter(|k| row.cells.contains_key(*k));
        let close = number(prices.next()?)?;
        if prices.next().is_some() {
            return None;
        }
        let mut bar = json!({"timestamp":time,"close":close});
        if ["open", "high", "low"]
            .iter()
            .any(|k| row.cells.contains_key(*k))
        {
            let open = number("open")?;
            let high = number("high")?;
            let low = number("low")?;
            if low > open.min(close) || high < open.max(close) {
                return None;
            }
            bar["open"] = json!(open);
            bar["high"] = json!(high);
            bar["low"] = json!(low);
        }
        if row.cells.contains_key("volume") {
            bar["volume"] = json!(number("volume").filter(|n| *n >= 0.0)?);
        }
        bars.push(bar);
    }
    Some(json!({"symbol":symbol,"bars":bars,"tf":tf}))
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
    let rows = parse::parse(raw)?;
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
    let prices = rows.iter().any(|r| {
        ["close", "price", "last", "bid", "ask"]
            .iter()
            .any(|k| r.cells.contains_key(*k))
    });
    if prices {
        batch.chart = chart(&rows)
    }
    if batch.chart.is_some() {
        return Ok(batch);
    }
    let mut cache = std::collections::HashMap::new();
    let mut complete = 0;
    let mut reason =
        "Check the original fields. Use one value per field and separate price bars from figures.";
    'rows: for row in &rows {
        if prices
            || row.ambiguous
            || row.cells.iter().any(|(k, v)| {
                v.text.trim() != v.text
                    || (v.text.is_empty() && !identity::FIELDS.contains(&k.as_str()))
                    || matches!(v.text.as_str(), "true" | "false" | "null")
            })
        {
            break;
        }
        let mut amounts: Vec<_> = row
            .cells
            .keys()
            .map(String::as_str)
            .filter(|k| !figure_dimension(k) && !matches!(*k, "metric" | "value"))
            .map(|k| (k, k))
            .collect();
        reason="Use metric and value together without extra measure columns, or use metric names as headers.";
        match (row.get("metric"), row.get("value")) {
            (Some(label), Some(_)) if amounts.is_empty() => amounts.push((label, "value")),
            (None, None) if !amounts.is_empty() => (),
            _ => break,
        }
        if batch.figures.len() + amounts.len() > 2048 {
            return Err(Error::Invalid);
        }
        let Some((period, times)) = period(row) else {
            reason = "Provide one calendar period (YYYY, YYYY-Qn or YYYY-MM) or date (YYYY-MM-DD).";
            break;
        };
        let fields = identity::FIELDS.map(|k| row.get(k));
        let result = cache
            .entry((fields, times.0))
            .or_insert_with(|| resolve::resolve(row, times.0, session));
        let subject = match result.clone().and_then(|s| registry.bind(s)) {
            Ok(subject) => subject,
            Err(error) => {
                reason = error;
                if let Some(term) = ["entity", "symbol", "ticker", "lei", "isin", "figi"]
                    .iter()
                    .find_map(|k| row.get(k))
                {
                    batch.identity_review.push(term.into());
                }
                break;
            }
        };
        for (label, field) in amounts {
            let Some((measurement, value, power)) =
                metrics::measurement(row, raw, subject.asset_id.clone(), (label, field), times)
            else {
                reason="Check the metric, decimal value, unit, currency, scope, basis and scale. Use an explicit instrument for custom metric codes.";
                break 'rows;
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
        complete += 1;
        reason="Check the original fields. Use one value per field and separate price bars from figures.";
    }
    if complete == rows.len() {
        for f in &batch.figures {
            if let Err(error) = registry.verify(&f.subject) {
                complete = f.row - rows[0].number;
                reason = error;
                batch.identity_review.push(f.subject.name.clone());
                break;
            }
        }
    }
    if complete != rows.len() {
        batch.issues.push(Issue {
            row: rows[complete].number,
            reason,
        });
        batch.figures.clear();
        batch.blocks = JsonBlockRenderer::render(&rows);
        if batch.blocks.iter().map(String::len).sum::<usize>() > 4 * 1024 * 1024 {
            return Err(Error::Invalid);
        }
    }
    Ok(batch)
}
