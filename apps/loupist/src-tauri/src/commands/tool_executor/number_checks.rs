//! Number checks at finalization (finance-show-the-math.md §7.2). Each
//! `[text](#evidence-…)` link in the answer whose whole text reads as one
//! number is compared with the evidence it links, using this turn's retained
//! results. The model's text never sets a status; Rust reads the number it
//! printed and looks for it in the source.
mod answer_units;
mod diagnostics;
mod observation;
#[cfg(test)]
mod sign_tests;
pub(in crate::commands) use observation::SavedFigureChecks;
pub(crate) mod replay;
use super::*;
use crate::domain::{
    answer_checks::{
        bounded_calc, bounded_fields, clip, NumberCheckContext, NumberCheckScaleConversion,
        MAX_NUMBER_CHECK_CONTEXT_CHARS,
    },
    ChatEvidenceMatch, ChatEvidenceRef, NumberCheck, NumberCheckCalc, NumberCheckField,
    NumberCheckInput, NumberCheckKind, NumberCheckStatus, MAX_NUMBER_CHECKS,
};
use crate::knowledge::numbers::{self, Candidate, Place, Unit, Verdict};
use answer_units::AnswerRow;

/// One `[text](#evidence-…)` link, in answer order.
#[derive(Clone)]
pub(in crate::commands) struct EvidenceLink {
    pub index: u32,
    pub text: String,
    pub evidence_id: String,
}

/// Restore copied citation targets and standalone numeric evidence links quoted as code.
pub(in crate::commands) fn normalize_evidence_link_aliases(content: &str) -> String {
    normalize_evidence_link_aliases_at_boundaries(content, &mut [])
}

pub(in crate::commands) fn normalize_evidence_link_aliases_at_boundaries(
    content: &str,
    boundaries: &mut [u32],
) -> String {
    use pulldown_cmark::{Event, LinkType, Parser, Tag, TagEnd};
    let parser = Parser::new(content);
    let alias = |target: &str| {
        let plain = target
            .strip_prefix("citation_url=")
            .or_else(|| target.strip_prefix("citation_url:"))?;
        evidence_id(plain).map(|_| target.len() - plain.len())
    };
    let mut removals = Vec::new();
    for (_, definition) in parser.reference_definitions().iter() {
        if let Some(prefix_len) = alias(&definition.dest) {
            let source = &content[definition.span.clone()];
            if let Some(label_end) = source.find("]:") {
                if let Some(offset) = source[label_end + 2..].find(definition.dest.as_ref()) {
                    let start = definition.span.start + label_end + 2 + offset;
                    removals.push(start..start + prefix_len);
                }
            }
        }
    }
    let mut open = None;
    let mut link_depth = 0;
    for (event, range) in parser.into_offset_iter() {
        match &event {
            Event::Start(Tag::Link { .. } | Tag::Image { .. }) => link_depth += 1,
            Event::End(TagEnd::Link | TagEnd::Image) => link_depth -= 1,
            Event::Code(_) if link_depth == 0 => {
                let source = &content[range.clone()];
                if let Some((label, target)) = source
                    .strip_prefix("`[")
                    .and_then(|s| s.strip_suffix(")`"))
                    .and_then(|s| s.split_once("]("))
                {
                    if !content[..range.start].ends_with(['!', '\\'])
                        && !label.contains(['\n', '\r'])
                        && evidence_id(target).is_some()
                        && numbers::parse_printed(label).is_some()
                    {
                        removals.push(range.start..range.start + 1);
                        removals.push(range.end - 1..range.end);
                    }
                }
            }
            _ => {}
        }
        match event {
            Event::Start(Tag::Link {
                dest_url,
                link_type: LinkType::Inline,
                ..
            }) => {
                open = alias(&dest_url)
                    .map(|prefix_len| (dest_url, range.clone(), range.start, prefix_len));
            }
            Event::End(TagEnd::Link) => {
                if let Some((target, link, label_end, prefix_len)) = open.take() {
                    if let Some(offset) = content[label_end..link.end].find(target.as_ref()) {
                        let start = label_end + offset;
                        removals.push(start..start + prefix_len);
                    }
                }
            }
            _ => {
                if let Some((_, _, label_end, _)) = &mut open {
                    *label_end = range.end;
                }
            }
        }
    }
    removals.sort_by_key(|range| range.start);
    removals.dedup();
    let mut normalized = content.to_owned();
    for range in removals.into_iter().rev() {
        adjust_boundaries(boundaries, &range, 0);
        normalized.replace_range(range, "");
    }
    normalized
}

fn adjust_boundaries(boundaries: &mut [u32], replaced: &std::ops::Range<usize>, new_len: usize) {
    for boundary in boundaries {
        let old = *boundary as usize;
        let new = if old >= replaced.end {
            old - replaced.len() + new_len
        } else {
            old.min(replaced.start)
        };
        *boundary = u32::try_from(new).expect("Chat answer boundary fits");
    }
}

fn evidence_id(target: &str) -> Option<&str> {
    target.strip_prefix("#evidence-").filter(|id| {
        !id.is_empty()
            && id.len() <= 128
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

fn located_links(content: &str) -> Vec<(usize, EvidenceLink)> {
    use pulldown_cmark::{Event, Parser, Tag, TagEnd};
    let mut links = Vec::new();
    let mut open: Option<(usize, String, String)> = None;
    for (event, pos) in Parser::new(content).into_offset_iter() {
        match event {
            Event::Start(Tag::Link { dest_url, .. }) => {
                open = evidence_id(&dest_url).map(|id| (pos.start, id.to_owned(), String::new()));
            }
            Event::Text(text) | Event::Code(text) => {
                if let Some((_, _, label)) = &mut open {
                    label.push_str(&text);
                }
            }
            Event::End(TagEnd::Link) => {
                if let Some((at, evidence_id, text)) = open.take() {
                    links.push((
                        at,
                        EvidenceLink {
                            index: links.len() as u32,
                            text,
                            evidence_id,
                        },
                    ));
                }
            }
            _ => {}
        }
    }
    links
}

pub(crate) fn markdown_evidence_ids(content: &str) -> BTreeSet<String> {
    located_links(&normalize_evidence_link_aliases(content))
        .into_iter()
        .map(|(_, link)| link.evidence_id)
        .collect()
}

pub(in crate::commands) fn kind_of(result: &RunResult) -> NumberCheckKind {
    let tool = result.producer.tool_name.as_str();
    if tool == "calculate" {
        NumberCheckKind::Calculated
    } else if matches!(tool, "dataset_query" | "dataset_describe")
        || matches!(
            result.producer.origin,
            RunResultOrigin::Derived | RunResultOrigin::WorkspaceFile
        )
    {
        NumberCheckKind::Step
    } else if tool == "fx_rate" || result.payload.get("dataset_ref").is_some() {
        NumberCheckKind::Data
    } else {
        NumberCheckKind::Passage
    }
}

fn calc_unit(unit: Option<&str>) -> Unit {
    match unit {
        Some("%") => Unit::Percent,
        Some("x") => Unit::Multiple,
        other => Unit::of_line(other).unwrap_or(Unit::Plain),
    }
}

/// A calculation's values, inputs and DCF grid. A conversion verifies its
/// converted output alone, in base currency units.
fn calc_candidates(payload: &Value) -> Vec<Candidate> {
    let mut out = Vec::new();
    let conversion = payload["operation"] == "convert";
    for (list, unit_of) in [("values", true), ("inputs", false)] {
        if conversion && !unit_of {
            break;
        }
        for (index, item) in payload
            .get(list)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            if conversion && item["name"] != "converted" {
                continue;
            }
            let Some(value) = item.get("value").and_then(Value::as_f64) else {
                continue;
            };
            let unit = if conversion {
                Unit::Amount(1.0)
            } else if unit_of {
                calc_unit(item.get("unit").and_then(Value::as_str))
            } else {
                Unit::Plain
            };
            let currency = (!conversion && matches!(unit, Unit::Amount(_)))
                .then(|| item["unit"].as_str().and_then(numbers::stated_currency))
                .flatten();
            out.push(Candidate {
                value,
                unit,
                currency,
                place: Place::Pointer(format!("/{list}/{index}/value")),
                inferred_scale: false,
                direction: None,
                cell: None,
            });
        }
    }
    if matches!(
        payload["operation"].as_str(),
        Some("reverse_dcf" | "dcf_grid")
    ) {
        extend_dcf_candidates(payload, &mut out);
    }
    out
}

fn extend_dcf_candidates(payload: &Value, out: &mut Vec<Candidate>) {
    let grid = &payload["grid"];
    let unit = calc_unit(grid["unit"].as_str());
    let currency = grid["unit"].as_str().and_then(numbers::stated_currency);
    for (row, cells) in grid["values"].as_array().into_iter().flatten().enumerate() {
        for (column, cell) in cells.as_array().into_iter().flatten().enumerate() {
            if let Some(value) = cell.as_f64() {
                out.push(Candidate {
                    value,
                    unit,
                    currency,
                    place: Place::Pointer(format!("/grid/values/{row}/{column}")),
                    inferred_scale: false,
                    direction: None,
                    cell: None,
                });
            }
        }
    }
    for axis in ["row_values", "column_values"] {
        for (index, cell) in grid[axis].as_array().into_iter().flatten().enumerate() {
            if let Some(value) = cell.as_f64() {
                out.push(Candidate {
                    value,
                    unit: Unit::Percent,
                    currency: None,
                    place: Place::Pointer(format!("/grid/{axis}/{index}")),
                    inferred_scale: false,
                    direction: None,
                    cell: None,
                });
            }
        }
    }

    // The first reverse DCF formula prints the enterprise value the solver
    // targets. Use its retained inputs so the formula's prose isn't parsed.
    if payload["operation"] == "reverse_dcf" && payload["formulas"][0].is_string() {
        let input = |name: &str| {
            payload["inputs"]
                .as_array()?
                .iter()
                .find(|item| item["name"] == name)?["value"]
                .as_f64()
        };
        if let (Some(price), Some(shares)) = (input("price"), input("shares")) {
            out.push(Candidate {
                value: crate::calculations::reverse_dcf_target(
                    price,
                    shares,
                    input("net_debt").unwrap_or_default(),
                ),
                unit: calc_unit(grid["amount_unit"].as_str()),
                currency: grid["amount_unit"]
                    .as_str()
                    .and_then(numbers::stated_currency),
                place: Place::Pointer("/formulas/0".into()),
                inferred_scale: false,
                direction: None,
                cell: None,
            });
        }
    }
}

/// The text a JSON value prints as.
fn printed(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// The parent pointer and last token of a JSON Pointer.
pub(super) fn split_pointer(pointer: &str) -> Option<(&str, String)> {
    let (parent, last) = pointer.rsplit_once('/')?;
    Some((parent, last.replace("~1", "/").replace("~0", "~")))
}

/// Row fields that say what a value is, in the order the popover names them:
/// the entity, the concept, then the period and basis.
const DESCRIPTIVE_FIELDS: &[&str] = &[
    "corp_name",
    "entity",
    "company",
    "name",
    "symbol",
    "canonical_concept",
    "concept",
    "account_nm",
    "label",
    "metric",
    "period",
    "fiscal_year",
    "bsns_year",
    "date",
    "fs_div",
    "basis",
];

/// Up to four short fields of the matched row: the matched cell and the
/// fields that say what it is, descriptive ones first.
fn row_fields(payload: &Value, pointer: &str) -> Vec<NumberCheckField> {
    let Some((parent, key)) = split_pointer(pointer) else {
        return Vec::new();
    };
    let Some(row) = payload.pointer(parent).and_then(Value::as_object) else {
        return Vec::new();
    };
    let short = |value: &Value| printed(value).filter(|text| text.chars().count() <= 64);
    let mut fields: Vec<NumberCheckField> = DESCRIPTIVE_FIELDS
        .iter()
        .filter(|name| **name != key)
        .filter_map(|name| {
            Some(NumberCheckField {
                key: (*name).to_owned(),
                value: short(row.get(*name)?)?,
                matched: false,
            })
        })
        .take(3)
        .collect();
    if let Some(value) = row.get(&key).and_then(short) {
        fields.push(NumberCheckField {
            key,
            value,
            matched: true,
        });
    }
    bounded_fields(fields)
}

fn evidence_for_dataset<'a>(
    registry: &'a RunResultRegistry,
    dataset: &Value,
) -> Option<&'a RunResult> {
    registry.values().find(|result| {
        !matches!(
            result.producer.tool_name.as_str(),
            "dataset_query" | "dataset_describe" | "calculate"
        ) && result.payload.get("dataset_ref").is_some_and(|reference| {
            reference.get("dataset_id") == dataset.get("dataset_id")
                && reference.get("revision") == dataset.get("revision")
        })
    })
}

fn calc_detail(payload: &Value, registry: &RunResultRegistry) -> NumberCheckCalc {
    let text_list = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let inputs = payload
        .get("inputs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|input| {
            let provenance = input.get("provenance").unwrap_or(&Value::Null);
            let (evidence_id, status) = match provenance.get("kind").and_then(Value::as_str) {
                Some("cited") => (
                    provenance
                        .get("evidence_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    provenance
                        .get("status")
                        .cloned()
                        .and_then(|status| serde_json::from_value(status).ok()),
                ),
                Some("dataset") => (
                    evidence_for_dataset(registry, provenance)
                        .map(|result| evidence::evidence_id(&result.result_ref)),
                    None,
                ),
                _ => (None, None),
            };
            NumberCheckInput {
                label: input
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                unit: input
                    .get("unit")
                    .cloned()
                    .and_then(|unit| serde_json::from_value(unit).ok())
                    .unwrap_or_default(),
                name: input
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                display: input
                    .get("display")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                evidence_id,
                status,
                currency_basis: input["currency_basis"].as_str().map(str::to_owned),
            }
        })
        .collect();
    let grid = payload.get("grid").and_then(|grid| {
        let count = |key: &str| grid.get(key).and_then(Value::as_array).map(Vec::len);
        Some([count("row_values")? as u32, count("column_values")? as u32])
    });
    bounded_calc(NumberCheckCalc {
        operation: payload
            .get("operation")
            .cloned()
            .and_then(|operation| serde_json::from_value(operation).ok()),
        title: payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Calculation")
            .to_owned(),
        formulas: text_list("formulas"),
        inputs,
        grid,
    })
}

fn status_of(verdict: Verdict) -> NumberCheckStatus {
    match verdict {
        Verdict::Matched => NumberCheckStatus::Matched,
        Verdict::Rounded => NumberCheckStatus::Rounded,
        Verdict::Differs => NumberCheckStatus::Differs,
        Verdict::NotFound => NumberCheckStatus::NotFound,
    }
}

/// Where a candidate read from a text field sits in that text, as UTF-8 byte
/// offsets: the number with the same value and unit, or the field's only one.
fn locate(
    text: &str,
    candidate: &Candidate,
    amount: Option<&numbers::Printed>,
) -> Option<(usize, usize)> {
    let candidates = numbers::checked_passage_candidates(text, amount);
    let found = candidates.iter().find(|found| {
        found.value == candidate.value
            && found.direction == candidate.direction
            && (found.unit == candidate.unit || candidates.len() == 1)
    })?;
    match found.place {
        Place::Span { start, end } => Some((start, end)),
        Place::Pointer(_) => None,
    }
}

/// How a data cell prints the candidate read from it: a text field's number
/// as printed in that text, never the whole text.
fn printed_at(
    payload: &Value,
    pointer: &str,
    candidate: &Candidate,
    amount: Option<&numbers::Printed>,
) -> Option<String> {
    match payload.pointer(pointer)? {
        Value::String(text) => Some(
            locate(text, candidate, amount)
                .map_or_else(|| text.clone(), |(start, end)| text[start..end].to_owned()),
        ),
        other => printed(other),
    }
}

/// Locate the selected fallback candidate again in its content field. The
/// candidate's pointer came from `content_candidates`, never from metadata.
fn retained_context(
    payload: &Value,
    candidate: &Candidate,
    amount: Option<&numbers::Printed>,
) -> Option<NumberCheckContext> {
    let Place::Pointer(pointer) = &candidate.place else {
        return None;
    };
    let text = printed(payload.pointer(pointer)?)?;
    let (start, end) = if let Some(found) = locate(&text, candidate, amount) {
        found
    } else if numbers::passage_candidates(&text).is_empty() {
        // Scalar content values can be numbers that passage parsing excludes,
        // such as a bare year. Their whole trimmed field is the candidate.
        let trimmed = text.trim();
        let start = text.len() - text.trim_start().len();
        (start, start + trimmed.len())
    } else {
        return None;
    };
    context_at(&text, start, end)
}

fn context_at(text: &str, start: usize, end: usize) -> Option<NumberCheckContext> {
    let matched_chars = text.get(start..end)?.chars().count();
    let remaining = MAX_NUMBER_CHECK_CONTEXT_CHARS.checked_sub(matched_chars)?;
    let before = text[..start].chars().rev().take(remaining).count();
    let after = text[end..].chars().take(remaining).count();
    let right = after.min(remaining - before.min(remaining / 2));
    let left = before.min(remaining - right);
    let from = if left == 0 {
        start
    } else {
        text[..start].char_indices().rev().nth(left - 1)?.0
    };
    let through = text[end..]
        .char_indices()
        .nth(right)
        .map_or(text.len(), |(offset, _)| end + offset);
    Some(NumberCheckContext {
        text: text[from..through].to_owned(),
        start: start - from,
        end: end - from,
    })
}

/// A host-verified literal can be just an accession or period inside an
/// SEC observation. In that case the selection covers its record.
fn citation_range(evidence: &ChatEvidenceRef) -> Option<ChatEvidenceMatch> {
    let anchor = evidence
        .excerpt_match
        .as_ref()
        .filter(|anchor| anchor.is_valid_for(&evidence.excerpt))?;
    let text = &evidence.excerpt;
    let left = text.ceil_char_boundary(anchor.start.saturating_sub(512));
    let right = text.floor_char_boundary((anchor.end + 512).min(text.len()));
    let record = text[left..anchor.start]
        .rfind('{')
        .zip(text[anchor.end..right].find('}'))
        .map(|(start, end)| ChatEvidenceMatch {
            start: left + start,
            end: anchor.end + end + 1,
        })
        .filter(|record| {
            serde_json::from_str::<Value>(&text[record.start..record.end]).is_ok_and(|row| {
                row["val"].is_number() && row["end"].is_string() && row["accn"].is_string()
            })
        });
    Some(record.unwrap_or_else(|| anchor.clone()))
}

/// Earlier adjacent bytes in the same retained web capture may contain the
/// table heading. Only candidates inside the cited excerpt can then verify.
fn passage_window<'a>(
    excerpt: &'a str,
    result: &'a RunResult,
    registry: &'a RunResultRegistry,
) -> Option<(std::borrow::Cow<'a, str>, usize)> {
    let content = result.payload["content"].as_str()?;
    if excerpt.is_empty() {
        return None;
    }
    let offset = content.find(excerpt)?;
    if content.rfind(excerpt) != Some(offset) {
        return None;
    }
    if offset > 0 {
        return Some((content.into(), offset));
    }
    if result.producer.runtime_id != "native-web" || result.producer.tool_name != "web_fetch" {
        return None;
    }
    let start = usize::try_from(result.payload["content_offset"].as_u64()?).ok()?;
    let digest = result.payload["content_sha256"].as_str()?;
    let source_id = result.payload["source_id"].as_str()?;
    result.upstream_result_refs.iter().find_map(|parent| {
        let parent = registry.get(parent)?;
        let payload = &parent.payload;
        if parent.producer.runtime_id != "native-web"
            || payload["content_sha256"] != digest
            || payload["source_id"] != source_id
        {
            return None;
        }
        let earlier = payload["content"].as_str()?;
        let earlier_start = usize::try_from(payload["content_offset"].as_u64()?).ok()?;
        let offset = start.checked_sub(earlier_start)?;
        let prefix = earlier.get(..offset).filter(|prefix| !prefix.is_empty())?;
        let tail = earlier.get(offset..)?;
        if !content.starts_with(tail) && !tail.starts_with(content) {
            return None;
        }
        Some((format!("{prefix}{content}").into(), offset))
    })
}

fn passage_candidates(
    excerpt: &str,
    amount: Option<&numbers::Printed>,
    result: &RunResult,
    registry: &RunResultRegistry,
    captured: Option<&str>,
) -> Vec<Candidate> {
    let window = captured
        .and_then(|window| {
            let prefix = window.strip_suffix(excerpt)?;
            Some((std::borrow::Cow::Borrowed(window), prefix.len()))
        })
        .or_else(|| passage_window(excerpt, result, registry));
    let Some((window, offset)) = window else {
        return numbers::checked_passage_candidates(excerpt, amount);
    };
    numbers::checked_passage_candidates(&window, amount)
        .into_iter()
        .filter_map(|mut candidate| {
            let Place::Span { start, end } = candidate.place else {
                return None;
            };
            let (start, end) = (start.checked_sub(offset)?, end.checked_sub(offset)?);
            excerpt.get(start..end)?;
            candidate.place = Place::Span { start, end };
            Some(candidate)
        })
        .collect()
}

/// Checks one printed number against one retained result.
#[cfg(test)]
pub(in crate::commands) fn check_link(
    link: &EvidenceLink,
    result: &RunResult,
    evidence: Option<&ChatEvidenceRef>,
    registry: &RunResultRegistry,
) -> Option<NumberCheck> {
    let printed_number = numbers::parse_printed(&link.text)?;
    Some(check_printed(
        link,
        printed_number,
        result,
        evidence,
        registry,
    ))
}

/// Checks a number already read from `link.text` (a grid cell reads its
/// column's unit into a bare value) against one retained result.
pub(in crate::commands) fn check_printed(
    link: &EvidenceLink,
    printed_number: numbers::Printed,
    result: &RunResult,
    evidence: Option<&ChatEvidenceRef>,
    registry: &RunResultRegistry,
) -> NumberCheck {
    check_in_row(link, printed_number, None, result, evidence, registry)
}

/// As [`check_printed`], for a figure in a table row the answer reproduces.
fn check_in_row(
    link: &EvidenceLink,
    printed_number: numbers::Printed,
    row: Option<&AnswerRow>,
    result: &RunResult,
    evidence: Option<&ChatEvidenceRef>,
    registry: &RunResultRegistry,
) -> NumberCheck {
    check_with_window(link, printed_number, row, result, evidence, registry, None)
}

/// Among candidates that hold the figure, put first those whose source row
/// holds the answer row's other figures at the same column offsets.
fn order_by_row(printed: &numbers::Printed, row: &AnswerRow, candidates: &mut [Candidate]) {
    let key = |candidate: &Candidate| {
        let (run, column) = candidate.cell?;
        let group = match &candidate.place {
            Place::Pointer(pointer) => pointer.clone(),
            Place::Span { .. } => String::new(),
        };
        Some((group, run, column))
    };
    let holds = |figure: &numbers::Printed, candidate: &Candidate| {
        matches!(
            numbers::check_citation(figure, std::slice::from_ref(candidate), false).0,
            Verdict::Matched | Verdict::Rounded
        )
    };
    let mut cells: BTreeMap<(String, u32, u32), Vec<usize>> = BTreeMap::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if let Some(key) = key(candidate) {
            cells.entry(key).or_default().push(index);
        }
    }
    let scores: Vec<usize> = candidates
        .iter()
        .map(|candidate| {
            let Some((group, run, column)) = key(candidate).filter(|_| holds(printed, candidate))
            else {
                return 0;
            };
            row.cells
                .iter()
                .enumerate()
                .filter(|(index, _)| *index != row.column)
                .filter_map(|(index, figure)| Some((index, figure.as_ref()?)))
                .filter(|(index, figure)| {
                    let target = i64::from(column) + *index as i64 - row.column as i64;
                    u32::try_from(target)
                        .ok()
                        .and_then(|target| cells.get(&(group.clone(), run, target)))
                        .is_some_and(|others| {
                            others
                                .iter()
                                .any(|other| holds(figure, &candidates[*other]))
                        })
                })
                .count()
        })
        .collect();
    if scores.iter().all(|score| *score == 0) {
        return;
    }
    let mut ordered: Vec<(usize, Candidate)> =
        scores.into_iter().zip(candidates.iter().cloned()).collect();
    ordered.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    for (slot, (_, candidate)) in candidates.iter_mut().zip(ordered) {
        *slot = candidate;
    }
}

fn check_with_window(
    link: &EvidenceLink,
    mut printed_number: numbers::Printed,
    row: Option<&AnswerRow>,
    result: &RunResult,
    evidence: Option<&ChatEvidenceRef>,
    registry: &RunResultRegistry,
    captured: Option<&str>,
) -> NumberCheck {
    let kind = kind_of(result);
    let payload = &result.payload;
    let excerpt = evidence.map(|evidence| evidence.excerpt.as_str());
    let python = kind == NumberCheckKind::Step && result.producer.tool_name == "run_python";
    let amount = (matches!(printed_number.unit, Unit::Amount(_))
        && (kind == NumberCheckKind::Passage || python))
        .then_some(printed_number);
    // Saved Sources can embed either a web capture or a dataset. Preserve
    // decoded passage bytes for web results and select the row for datasets.
    let mut saved = (result.producer.tool_name == "world_read")
        .then(|| payload["text"].as_str())
        .flatten()
        .filter(|text| text.trim_start().starts_with('{'))
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let (saved_data, saved_page) = saved.as_mut().map_or((None, None), |decoded| {
        let is_dataset = result.producer.origin == RunResultOrigin::SavedContext
            && payload["scope"] == "source"
            && decoded["dataset_ref"].is_object()
            && (decoded["data"].is_object()
                || decoded["data"].is_array()
                || decoded["structuredContent"].is_object());
        if is_dataset {
            crate::finance_data::hydrate_kis_field_units(decoded);
        }
        let decoded = &*decoded;
        (
            is_dataset.then_some(decoded),
            decoded["content"].is_string().then_some(decoded),
        )
    });
    let observations = (kind == NumberCheckKind::Data)
        .then(|| {
            mcp_host::openbb::observation_candidates(
                &result.producer.runtime_id,
                &result.producer.tool_name,
                payload,
                Some(&printed_number),
            )
        })
        .flatten();
    let observation_only = observations.is_some();
    let mut candidates = match kind {
        NumberCheckKind::Data => observations.unwrap_or_else(|| numbers::data_candidates(payload)),
        NumberCheckKind::Calculated => calc_candidates(payload),
        NumberCheckKind::Step if python => {
            let mut out = numbers::checked_passage_candidates(
                payload["stdout"].as_str().unwrap_or_default(),
                amount.as_ref(),
            );
            for candidate in &mut out {
                candidate.place = Place::Pointer("/stdout".into());
            }
            out
        }
        NumberCheckKind::Step
            if matches!(
                result.producer.tool_name.as_str(),
                "dataset_query" | "chart_query"
            ) =>
        {
            numbers::query_candidates(payload)
        }
        NumberCheckKind::Step => numbers::data_candidates(payload),
        NumberCheckKind::Passage => match (saved_data, saved_page) {
            (Some(data), _) => numbers::data_candidates(data),
            (_, Some(_)) => Vec::new(),
            _ => passage_candidates(
                excerpt.unwrap_or_default(),
                amount.as_ref(),
                result,
                registry,
                captured,
            ),
        },
    };
    let calculated = kind == NumberCheckKind::Calculated;
    let target_currency = (calculated && payload["operation"] == "convert")
        .then(|| payload["conversion"]["to"].as_str())
        .flatten();
    if target_currency.is_some() && printed_number.unit == Unit::Plain {
        printed_number.unit = Unit::Amount(1.0);
    }
    if let Some(row) = row {
        order_by_row(&printed_number, row, &mut candidates);
    }
    // A literal passage selection identifies the occurrence the citation
    // targeted. Other figures in the surrounding window remain citable.
    let preferred = evidence.and_then(citation_range).map_or(0, |anchor| {
        let inside = |candidate: &Candidate| {
            matches!(candidate.place,
                Place::Span { start, end } if start < anchor.end && end > anchor.start)
        };
        candidates.sort_by_key(|candidate| !inside(candidate));
        candidates
            .iter()
            .take_while(|candidate| inside(candidate))
            .count()
    });
    let selected = numbers::check_citation(&printed_number, &candidates[..preferred], false);
    let (mut verdict, mut index) = if selected.0 == Verdict::NotFound {
        numbers::check_citation(&printed_number, &candidates, calculated)
    } else {
        selected
    };
    // The agent's own code prints a percent or point change as a bare number,
    // in the figure's unit (`'qoq_pp': -1.374…`) or as a fraction (`0.0770…`
    // for 7.70%). Read a bare number in its output both ways: as printed in
    // the figure's unit (matched), else as a fraction ×100 (rounded). The
    // step's other fields, such as its exit code, are not output.
    if python
        && matches!(printed_number.unit, Unit::Percent | Unit::Points)
        && verdict != Verdict::Matched
    {
        let output = Place::Pointer("/stdout".into());
        let bare_in_unit = |scale: f64| {
            candidates
                .iter()
                .map(|candidate| {
                    if matches!(candidate.unit, Unit::Plain | Unit::Raw)
                        && candidate.place == output
                    {
                        Candidate {
                            value: candidate.value * scale,
                            unit: printed_number.unit,
                            ..candidate.clone()
                        }
                    } else {
                        candidate.clone()
                    }
                })
                .collect::<Vec<_>>()
        };
        for (scale, reading) in [(1.0, Verdict::Matched), (100.0, Verdict::Rounded)] {
            if let (Verdict::Matched, at) =
                numbers::check(&printed_number, &bare_in_unit(scale), false)
            {
                (verdict, index) = (reading, at);
                break;
            }
        }
    }
    if target_currency.is_some_and(|target| {
        numbers::unambiguous_currency_markers(&link.text)
            .iter()
            .any(|currency| *currency != target)
    }) {
        verdict = Verdict::Differs;
    }
    // Unsigned data magnitudes may describe a fall in words. Explicit signs
    // (including accounting marks) always retain their ordinary meaning.
    if kind == NumberCheckKind::Data
        && !observation_only
        && verdict == Verdict::NotFound
        && !printed_number.signed
        && printed_number.value > 0.0
    {
        let negative = numbers::Printed {
            value: -printed_number.value,
            ..printed_number
        };
        (verdict, index) = numbers::check_citation(&negative, &candidates, false);
        if verdict != Verdict::NotFound {
            printed_number = negative;
        }
    }
    let mut found = index.and_then(|index| candidates.get(index));
    let mut context = None;
    let full_payload = saved_page.unwrap_or(payload);
    let full_candidates;
    let mut matched_payload = saved_data.unwrap_or(payload);
    let mut matched_saved_data = saved_data.is_some();
    if kind == NumberCheckKind::Passage && verdict == Verdict::NotFound {
        // The retained excerpt is bounded. Only content fields count, never
        // the result's metadata.
        let mut whole_candidates = numbers::content_candidates(full_payload, amount.as_ref());
        if let Some(row) = row {
            order_by_row(&printed_number, row, &mut whole_candidates);
        }
        full_candidates = whole_candidates;
        let (whole, index) = numbers::check_citation(&printed_number, &full_candidates, false);
        if matches!(whole, Verdict::Matched | Verdict::Rounded) {
            found = index.and_then(|index| full_candidates.get(index));
            context = found
                .and_then(|candidate| retained_context(full_payload, candidate, amount.as_ref()));
            matched_payload = full_payload;
            matched_saved_data = false;
            verdict = whole;
        }
    }
    let mut check = new_check(link, kind, status_of(verdict));
    check.context = context;
    check.calc = calculated.then(|| calc_detail(payload, registry));
    if verdict == Verdict::NotFound {
        diagnostics::explain(
            &mut check,
            &printed_number,
            result,
            evidence,
            saved_page,
            &candidates,
        );
        return check;
    }
    let Some(found) = found else {
        return check;
    };
    // How the evidence prints the matched (or nearest) value.
    let as_printed = match &found.place {
        Place::Span { start, end } => excerpt
            .and_then(|text| text.get(*start..*end))
            .map(str::to_owned),
        Place::Pointer(pointer) if calculated => {
            if pointer.starts_with("/grid/values/") {
                let unit = payload["grid"]["unit"].as_str().unwrap_or_default();
                Some(crate::calculations::display(found.value, unit))
            } else if pointer.starts_with("/grid/") {
                Some(crate::calculations::display(found.value, "%"))
            } else if pointer == "/formulas/0" {
                Some(crate::calculations::display_amount(found.value))
            } else {
                let display = pointer.trim_end_matches("/value").to_owned() + "/display";
                payload
                    .pointer(&display)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }
        }
        Place::Pointer(pointer) => printed_at(matched_payload, pointer, found, amount.as_ref()),
    }
    .map(|text| clip(text.trim(), 256));
    match verdict {
        Verdict::Matched => {
            check.unstated_scale = numbers::unstated_scale(&printed_number, found);
        }
        Verdict::Differs => check.nearest = as_printed,
        Verdict::Rounded => {
            check.scale_conversion = as_printed.as_ref().and_then(|_| {
                let (source_scale, answer_scale) =
                    numbers::exact_scale_conversion(&printed_number, found)?;
                Some(NumberCheckScaleConversion {
                    source_scale,
                    answer_scale,
                    currency: found
                        .currency
                        .or(printed_number.currency)
                        .map(str::to_owned),
                })
            });
            if check.scale_conversion.is_some() {
                check.status = NumberCheckStatus::Matched;
            }
            check.exact = as_printed;
        }
        _ => {}
    }
    if verdict != Verdict::Differs {
        if found.outflow_for(&printed_number) {
            check.source_sign = Some(crate::domain::answer_checks::SourceSign::Outflow);
        } else if found.stated_fall_for(&printed_number) {
            check.source_sign = Some(crate::domain::answer_checks::SourceSign::Fall);
        }
        match &found.place {
            Place::Span { start, end } => {
                check.span = Some(ChatEvidenceMatch {
                    start: *start,
                    end: *end,
                })
            }
            Place::Pointer(pointer) => {
                if kind != NumberCheckKind::Passage {
                    check.pointer = Some(clip(pointer, 2048));
                }
                if kind == NumberCheckKind::Data {
                    check.fields = row_fields(payload, pointer);
                }
                if matched_saved_data
                    || kind == NumberCheckKind::Data
                    || result.producer.tool_name == "dataset_query"
                {
                    check.context = observation::row_context(matched_payload, pointer);
                }
            }
        }
    }
    check
}

fn new_check(link: &EvidenceLink, kind: NumberCheckKind, status: NumberCheckStatus) -> NumberCheck {
    NumberCheck {
        link_index: link.index,
        text: clip(&link.text, 256),
        evidence_id: link.evidence_id.clone(),
        repaired_from: None,
        kind,
        status,
        compared_value: None,
        nearest_source_unit: None,
        nearest_source_scale: None,
        comparison_reason: None,
        comparison_replay: None,
        nearest: None,
        exact: None,
        scale_conversion: None,
        unstated_scale: None,
        source_sign: None,
        pointer: None,
        span: None,
        context: None,
        fields: Vec::new(),
        calc: None,
    }
}

/// Whether two evidence ids differ by at most two single-character edits.
fn near_miss(written: &str, retained: &str) -> bool {
    let (a, b) = (written.as_bytes(), retained.as_bytes());
    if a.len().abs_diff(b.len()) > 2 {
        return false;
    }
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut current = vec![i + 1; b.len() + 1];
        for (j, y) in b.iter().enumerate() {
            current[j + 1] = (previous[j] + usize::from(x != y))
                .min(previous[j + 1] + 1)
                .min(current[j] + 1);
        }
        previous = current;
    }
    previous[b.len()] <= 2
}

/// The one retained id that a written id is a near miss of; none when no
/// retained id, or more than one, is within two edits of it.
fn near_retained<'a>(
    written: &str,
    retained: impl IntoIterator<Item = &'a String>,
) -> Option<&'a String> {
    let mut near = retained.into_iter().filter(|id| near_miss(written, id));
    match (near.next(), near.next()) {
        (Some(id), None) => Some(id),
        _ => None,
    }
}

/// The byte range of the `#evidence-…` destination of the inline link that
/// starts at `at`. A reference-style link has none: its target is elsewhere.
fn link_target(content: &str, at: usize, evidence_id: &str) -> Option<std::ops::Range<usize>> {
    use pulldown_cmark::{Event, LinkType, Parser, Tag};
    let range = Parser::new(content)
        .into_offset_iter()
        .find_map(|(event, range)| match event {
            Event::Start(Tag::Link {
                link_type: LinkType::Inline,
                ..
            }) if range.start == at => Some(range),
            _ => None,
        })?;
    let target = format!("#evidence-{evidence_id}");
    let offset = content[range.clone()].rfind(&target)?;
    Some(range.start + offset..range.start + offset + target.len())
}

/// The finished answer after the host's link repairs, and its number checks.
pub(in crate::commands) struct CheckedAnswer {
    pub content: String,
    pub checks: Vec<NumberCheck>,
    pub overflow: bool,
}

impl ToolCapture {
    /// Checks every number link in the finished answer against this turn's
    /// evidence. A number link naming no evidence of this reply is rebound when
    /// exactly one retained id is within two characters of it and the number
    /// holds in that result; otherwise it is stored as `unlinked`, never left
    /// to read like a working citation.
    #[cfg(test)]
    pub(in crate::commands) async fn number_checks(
        &self,
        content: &str,
        evidence: &[ChatEvidenceRef],
    ) -> CheckedAnswer {
        self.number_checks_at_boundaries(content, evidence, &mut [])
            .await
    }

    pub(in crate::commands) async fn number_checks_at_boundaries(
        &self,
        content: &str,
        evidence: &[ChatEvidenceRef],
        boundaries: &mut [u32],
    ) -> CheckedAnswer {
        let links = located_links(content);
        if links.is_empty() {
            return CheckedAnswer {
                content: content.to_owned(),
                checks: Vec::new(),
                overflow: false,
            };
        }
        let governing = answer_units::governing_units(content);
        let registry = self.run_results.lock().await;
        let by_id: BTreeMap<String, &RunResult> = registry
            .values()
            .map(|result| (evidence::evidence_id(&result.result_ref), result))
            .collect();
        let mut checks = Vec::new();
        let mut repairs = Vec::new();
        let mut overflow = false;
        for (at, link) in &links {
            let Some(printed) =
                answer_units::printed_number(content, *at, &link.text, governing.get(at).copied())
            else {
                continue;
            };
            if checks.len() == MAX_NUMBER_CHECKS {
                overflow = true;
                break;
            }
            let row = answer_units::answer_row(content, *at, &links, &governing);
            if let Some(result) = by_id.get(&link.evidence_id) {
                let evidence = evidence.iter().find(|item| item.id == link.evidence_id);
                checks.push(self.check_retained(
                    link,
                    printed,
                    row.as_ref(),
                    result,
                    evidence,
                    &registry,
                ));
                continue;
            }
            if evidence.iter().any(|item| item.id == link.evidence_id) {
                // Saved context this turn shows but did not retain as a result.
                continue;
            }
            let repaired = near_retained(&link.evidence_id, by_id.keys()).and_then(|id| {
                let found = evidence.iter().find(|item| &item.id == id)?;
                let target = link_target(content, *at, &link.evidence_id)?;
                let rebound = EvidenceLink {
                    evidence_id: id.clone(),
                    ..link.clone()
                };
                let mut check = self.check_retained(
                    &rebound,
                    printed,
                    row.as_ref(),
                    by_id[id],
                    Some(found),
                    &registry,
                );
                if matches!(
                    check.status,
                    NumberCheckStatus::NotFound | NumberCheckStatus::Differs
                ) {
                    return None;
                }
                check.repaired_from = Some(link.evidence_id.clone());
                repairs.push((target, format!("#evidence-{id}")));
                Some(check)
            });
            checks.push(repaired.unwrap_or_else(|| {
                new_check(link, NumberCheckKind::Passage, NumberCheckStatus::Unlinked)
            }));
        }
        let mut content = content.to_owned();
        for (target, replacement) in repairs.into_iter().rev() {
            adjust_boundaries(boundaries, &target, replacement.len());
            content.replace_range(target, &replacement);
        }
        CheckedAnswer {
            content,
            checks,
            overflow,
        }
    }

    fn check_retained(
        &self,
        link: &EvidenceLink,
        printed: numbers::Printed,
        row: Option<&AnswerRow>,
        result: &RunResult,
        evidence: Option<&ChatEvidenceRef>,
        registry: &RunResultRegistry,
    ) -> NumberCheck {
        let check = check_in_row(link, printed, row, result, evidence, registry);
        if result.producer.runtime_id == "native-web"
            && check.kind == NumberCheckKind::Passage
            && (check.unstated_scale == Some(crate::domain::answer_checks::UnstatedScale::Source)
                || (matches!(printed.unit, Unit::Amount(_))
                    && check.status == NumberCheckStatus::NotFound))
        {
            // A literal selection can start below a caption even while the
            // original acquired representation is still retained this turn.
            let wider = || {
                let evidence = evidence?;
                let offset = usize::try_from(result.payload["content_offset"].as_u64()?).ok()?;
                let source_id = result.payload["source_id"].as_str()?;
                let digest = result.payload["content_sha256"].as_str()?;
                let snapshots = self.web_fetch_snapshots.try_lock().ok()?;
                let original = &snapshots.get(source_id)?.fetched;
                if !original.matches_source(source_id, digest) {
                    return None;
                }
                let window = original.number_check_window(offset, &evidence.excerpt)?;
                if window.len() == evidence.excerpt.len() {
                    return None;
                }
                Some(check_with_window(
                    link,
                    printed,
                    row,
                    result,
                    Some(evidence),
                    registry,
                    Some(window),
                ))
            };
            if let Some(verified) = wider() {
                return verified;
            }
        }
        check
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence_links(content: &str) -> Vec<EvidenceLink> {
        located_links(content)
            .into_iter()
            .map(|(_, link)| link)
            .collect()
    }

    struct NoDatasets;
    impl crate::calculations::DatasetSource for NoDatasets {
        fn dataset(
            &mut self,
            _: &str,
            _: u32,
        ) -> Result<(crate::datasets::DatasetRef, std::sync::Arc<Value>), String> {
            Err("no datasets".into())
        }
    }

    fn result(tool: &str, origin: RunResultOrigin, payload: Value) -> RunResult {
        RunResult {
            result_ref: format!("result:{tool}"),
            producer: RunResultProducer {
                origin,
                runtime_id: "native".into(),
                tool_name: tool.into(),
                provider: None,
            },
            origin: None,
            request_digest: "a".repeat(64),
            response_digest: "b".repeat(64),
            retrieved_at: "2026-03-18T00:00:00Z".into(),
            payload,
            model_delivery: None,
            warnings: vec![],
            upstream_result_refs: vec![],
        }
    }

    #[test]
    fn v007_world_bank_observation_reads_the_row_in_a_saved_source() {
        let data = json!({
            "data": {
                "series": {
                    "indicator_id": "SP.POP.TOTL", "indicator_name": "Population, total",
                    "economy_id": "JPN", "economy_name": "Japan", "unit": ""
                },
                "observations": [
                    {"date":"2023","period":"2023","value":"124516650","decimal":0},
                    {"date":"2024","period":"2024","value":"123975371","decimal":0}
                ]
            },
            "dataset_ref": {"dataset_id":"internal-dataset-id","revision":1}
        });
        let direct = result(
            "worldbank_series",
            RunResultOrigin::AcquiredOriginal,
            data.clone(),
        );
        let saved = result(
            "world_read",
            RunResultOrigin::SavedContext,
            json!({
                "scope":"source", "text":data.to_string()
            }),
        );
        for source in [&direct, &saved] {
            let evidence = evidence::project(source);
            let check = check_link(
                &link("123,975,371"),
                source,
                Some(&evidence),
                &RunResultRegistry::default(),
            )
            .unwrap();
            assert_eq!(check.status, NumberCheckStatus::Matched);
            assert!(check.span.is_none());
            let context = check.context.unwrap();
            assert_eq!(
                context.text,
                "Population, total · Japan · 2024 · 123,975,371"
            );
            assert_eq!(&context.text[context.start..context.end], "123,975,371");
            assert!(evidence.excerpt.contains("internal-dataset-id"));
        }
    }

    #[test]
    fn v007_market_data_excerpt_uses_the_matched_cell_and_unit() {
        let source = result(
            "equity_price_historical",
            RunResultOrigin::AcquiredOriginal,
            json!({
                "structuredContent":{"results":[
                    {"symbol":"ACME","date":"2026-01-12","close":"1220.58","currency":"USD"},
                    {"symbol":"ACME","date":"2026-01-13","close":"1234.567","currency":"USD","request_id":"internal-row"}
                ]},
                "dataset_ref":{"dataset_id":"internal-dataset-id","revision":1}
            }),
        );
        let evidence = evidence::project(&source);
        let check = check_link(
            &link("USD 1,234.567"),
            &source,
            Some(&evidence),
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(check.status, NumberCheckStatus::Matched);
        assert_eq!(
            check.pointer.as_deref(),
            Some("/structuredContent/results/1/close")
        );
        let context = check.context.unwrap();
        assert_eq!(context.text, "close · ACME · 2026-01-13 · 1,234.567 USD");
        assert_eq!(&context.text[context.start..context.end], "1,234.567");
    }

    #[test]
    fn v008_pasted_revenue_binds_the_scale_to_each_amount() {
        let text = concat!(
            "The 2024 training dataset records equipment revenue of 30 and services revenue of 20 USD million. ",
            "The 2025 dataset records equipment revenue of 40 and services revenue of 25 USD million."
        );
        let source = result(
            "pasted_capture",
            RunResultOrigin::UserProvided,
            json!({"content": text}),
        );
        let evidence = evidence::project(&source);
        for (answer, original) in [
            ("$20 million", "20 USD million"),
            ("$25 million", "25 USD million"),
        ] {
            let check = check_link(
                &link(answer),
                &source,
                Some(&evidence),
                &RunResultRegistry::default(),
            )
            .unwrap();
            assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
            let span = check.span.unwrap();
            assert_eq!(&text[span.start..span.end], original);
        }
    }

    #[tokio::test]
    async fn reports_repair_citations_and_mark_checks_beyond_the_bound() {
        use crate::chat::artifacts::{ChatArtifactPayload, ChatArtifactRevision, MARKDOWN_SCHEMA};
        let capture = ToolCapture::default();
        let evidence = retained_tesla_passage(&capture).await;
        let wrong = miscopied(&evidence.id, 1);
        let mut markdown = format!(
            "2022 Total revenues were [81,462백만 달러](citation_url=#evidence-{wrong}).\n\n"
        );
        markdown.push_str(&"[12%](#evidence-missing)\n\n".repeat(MAX_NUMBER_CHECKS));
        let mut revision = ChatArtifactRevision::new(
            "report".into(),
            1,
            ChatArtifactPayload::Markdown {
                schema: MARKDOWN_SCHEMA.into(),
                markdown,
                number_checks: vec![],
                checks_overflow: false,
                draft: false,
            },
            "answer".into(),
            1,
        )
        .unwrap();
        capture
            .check_report(&mut revision, std::slice::from_ref(&evidence))
            .await
            .unwrap();
        revision.validate().unwrap();
        let ChatArtifactPayload::Markdown {
            number_checks,
            checks_overflow,
            markdown,
            ..
        } = revision.payload
        else {
            unreachable!()
        };
        assert!(checks_overflow);
        assert_eq!(number_checks.len(), 500);
        assert_eq!(number_checks[0].repaired_from.as_ref(), Some(&wrong));
        assert!(markdown.contains(&evidence.id));
    }

    #[test]
    fn code_wrapped_numeric_evidence_uses_the_same_link_and_byte_boundaries() {
        let content = "가격 `[KRW 182,400](#evidence-ev_krw)` and `[8.4%](#evidence-ev_margin)`.";
        let mut boundaries = [content.find(" and").unwrap() as u32, content.len() as u32];
        let normalized = normalize_evidence_link_aliases_at_boundaries(content, &mut boundaries);
        assert_eq!(normalized, content.replace('`', ""));
        assert_eq!(
            &normalized[boundaries[0] as usize..],
            " and [8.4%](#evidence-ev_margin)."
        );
        assert_eq!(boundaries[1] as usize, normalized.len());
        let links = evidence_links(&normalized);
        assert_eq!(
            (links[0].text.as_str(), links[0].evidence_id.as_str()),
            ("KRW 182,400", "ev_krw")
        );
        assert_eq!(links[1].index, 1);
        for literal in [
            "`[example](#evidence-ev_krw)`",
            "`[8.4%](https://example.org)`",
            "`see [8.4%](#evidence-ev_margin)`",
            "``[8.4%](#evidence-ev_margin)``",
            "[`[8.4%](#evidence-ev_margin)`](https://example.org)",
            "```md\n`[8.4%](#evidence-ev_margin)`\n```",
        ] {
            assert_eq!(normalize_evidence_link_aliases(literal), literal);
        }
    }

    #[test]
    fn aliases_normalize_only_link_targets_outside_code() {
        let content = concat!(
            "가격 [$162.85](citation_url=#evidence-ev_price), [8.4%](<citation_url:#evidence-ev_margin> \"citation_url=#evidence-ev_title\").\n",
            "[`citation_url=#evidence-ev_label`](citation_url=#evidence-ev_label).\n",
            "[1,234][ref]\n\n[ref]: citation_url:#evidence-ev_ref \"citation_url=#evidence-ev_title\"\n\n",
            "`[9%](citation_url=#evidence-ev_code)`\n\n```md\n[9%](citation_url=#evidence-ev_fence)\n```\n\n",
            "    [9%](citation_url=#evidence-ev_indent)\n\n",
            "citation_url=#evidence-ev_prose [invalid](citation_url=#evidence-ev-bad) [url](https://example.com/citation_url=#evidence-ev_url)"
        );
        let expected = content
            .replace(
                "](citation_url=#evidence-ev_price)",
                "](#evidence-ev_price)",
            )
            .replace(
                "<citation_url:#evidence-ev_margin>",
                "<#evidence-ev_margin>",
            )
            .replace(
                "](citation_url=#evidence-ev_label)",
                "](#evidence-ev_label)",
            )
            .replace(
                "[ref]: citation_url:#evidence-ev_ref",
                "[ref]: #evidence-ev_ref",
            );
        let normalized = normalize_evidence_link_aliases(content);
        assert_eq!(normalized, expected);
        assert_eq!(normalize_evidence_link_aliases(&normalized), normalized);
        let links = evidence_links(&normalized);
        assert_eq!(
            links
                .iter()
                .map(|link| link.evidence_id.as_str())
                .collect::<Vec<_>>(),
            ["ev_price", "ev_margin", "ev_label", "ev_ref"]
        );
    }

    #[test]
    fn links_are_read_in_order_outside_code() {
        let links = evidence_links(
            "Margin was [8.4%](#evidence-ev_a) on [revenue](#evidence-ev_b) [1](#evidence-ev_c).\n\n```\n[9%](#evidence-ev_d)\n```\n",
        );
        let texts: Vec<_> = links.iter().map(|link| link.text.as_str()).collect();
        assert_eq!(texts, ["8.4%", "revenue", "1"]);
        assert_eq!(links[2].index, 2);
        assert_eq!(links[0].evidence_id, "ev_a");
    }

    #[test]
    fn declared_field_units_verify_the_cited_scale() {
        let data = result(
            "connector_read",
            RunResultOrigin::AcquiredOriginal,
            json!({"dataset_ref": {"dataset_id": "ds_flow", "revision": 1},
                "data": {"field_units": {"foreign_net": "KRW million", "institutional_net": "KRW million"}, "response": {"output2": [{"foreign_net": "2140", "institutional_net": -610}]}}}),
        );
        let registry = RunResultRegistry::default();
        let check = |text| check_link(&link(text), &data, None, &registry).unwrap();
        let buys = check("+21.4억 원");
        assert_eq!(buys.status, NumberCheckStatus::Matched);
        assert_eq!(
            buys.pointer.as_deref(),
            Some("/data/response/output2/0/foreign_net")
        );
        assert_eq!(check("-6.1억 원").status, NumberCheckStatus::Matched);
        assert_eq!(check("+214억 원").status, NumberCheckStatus::NotFound);
        let unstated = check("+2140원");
        assert_eq!(unstated.status, NumberCheckStatus::Matched);
        assert_eq!(
            unstated.unstated_scale,
            Some(crate::domain::answer_checks::UnstatedScale::Answer)
        );
    }

    #[test]
    fn data_checks_point_at_the_matched_row() {
        let dart = result(
            "dart_financials",
            RunResultOrigin::AcquiredOriginal,
            json!({"dataset_ref": {"dataset_id": "ds_1", "revision": 1}, "facts": [
                {"corp_name": "Solsup Foods", "canonical_concept": "revenue", "period": "FY2025", "fs_div": "CFS",
                 "value": "452312000000", "unit": "KRW", "scale": "1", "rcept_no": "20260318000123"}
            ]}),
        );
        let registry = RunResultRegistry::default();
        let link = EvidenceLink {
            index: 0,
            text: "4,523억 원".into(),
            evidence_id: "ev".into(),
        };
        let check = check_link(&link, &dart, None, &registry).unwrap();
        assert_eq!(check.kind, NumberCheckKind::Data);
        assert_eq!(check.status, NumberCheckStatus::Rounded);
        assert_eq!(check.pointer.as_deref(), Some("/facts/0/value"));
        assert_eq!(check.exact.as_deref(), Some("452312000000"));
        assert_eq!(check.fields.len(), 4);
        assert!(check
            .fields
            .iter()
            .any(|field| field.matched && field.key == "value"));
        // A link whose text is not a number is not checked.
        let words = EvidenceLink {
            text: "revenue".into(),
            ..link
        };
        assert!(check_link(&words, &dart, None, &registry).is_none());
    }

    #[test]
    fn calculated_checks_carry_the_formula_and_report_differences() {
        let calc = result(
            "calculate",
            RunResultOrigin::Derived,
            json!({
                "operation": "margin", "title": "Margin",
                "values": [{"name": "margin", "value": 8.4234, "display": "8.42%", "unit": "%"}],
                "formulas": ["Operating income / Revenue = 38.1 / 452.3 = 8.42%"],
                "inputs": [
                    {"name": "profit", "value": 38.1, "display": "38.1", "provenance": {"kind": "cited", "evidence_id": "ev_dart", "status": "rounded"}},
                    {"name": "revenue", "value": 452.3, "display": "452.3", "provenance": {"kind": "provided"}}
                ]
            }),
        );
        let registry = RunResultRegistry::default();
        let link = |text: &str| EvidenceLink {
            index: 1,
            text: text.into(),
            evidence_id: "ev_calc".into(),
        };
        let matched = check_link(&link("8.4%"), &calc, None, &registry).unwrap();
        assert_eq!(matched.status, NumberCheckStatus::Matched);
        let detail = matched.calc.unwrap();
        assert_eq!(detail.formulas.len(), 1);
        assert_eq!(detail.inputs[0].evidence_id.as_deref(), Some("ev_dart"));
        assert_eq!(detail.inputs[0].status, Some(NumberCheckStatus::Rounded));
        assert_eq!(detail.inputs[1].evidence_id, None);
        let differs = check_link(&link("9.1%"), &calc, None, &registry).unwrap();
        assert_eq!(differs.status, NumberCheckStatus::Differs);
        assert_eq!(differs.nearest.as_deref(), Some("8.42%"));
    }

    #[test]
    fn dcf_grid_checks_the_r5_t050_answer_and_rejects_a_wrong_cell() {
        let fixture: Value =
            serde_json::from_str(include_str!("fixtures/r5-t050-calculation.json")).unwrap();
        let mut payload =
            crate::calculations::calculate(&fixture["request"], &mut NoDatasets).unwrap();
        payload["grid"] = fixture["grid"].clone();
        let calc = result("calculate", RunResultOrigin::Derived, payload);
        let answer = include_str!("fixtures/r5-t050-answer.md");
        let registry = RunResultRegistry::default();
        let checks = |answer| {
            evidence_links(answer)
                .iter()
                .filter(|link| link.evidence_id == "ev_reverse_dcf")
                .map(|link| check_link(link, &calc, None, &registry).unwrap())
                .collect::<Vec<_>>()
        };
        let correct = checks(answer);
        assert_eq!(correct.len(), 13);
        let differs: Vec<_> = correct
            .iter()
            .filter(|check| check.status == NumberCheckStatus::Differs)
            .map(|check| &check.text)
            .collect();
        assert!(differs.is_empty(), "correct figures flagged: {differs:?}");
        let wrong = answer.replace("[5.3%]", "[5.5%]");
        let wrong_checks = checks(&wrong);
        let differs: Vec<_> = wrong_checks
            .iter()
            .filter(|check| check.status == NumberCheckStatus::Differs)
            .collect();
        assert_eq!(differs.len(), 1);
        assert_eq!(differs[0].text, "5.5%");
        assert_eq!(differs[0].nearest.as_deref(), Some("5.27%"));
    }

    #[test]
    fn dcf_grid_checks_forward_amounts_and_percent_axes() {
        let payload = crate::calculations::calculate(
            &json!({"operation": "dcf_grid", "unit": "KRW billions",
                "wacc_pct": [7, 8, 9], "terminal_growth_pct": [1, 2],
                "inputs": {"cash_flow": 100, "growth_pct": 2}}),
            &mut NoDatasets,
        )
        .unwrap();
        let calc = result("calculate", RunResultOrigin::Derived, payload);
        let registry = RunResultRegistry::default();
        for (text, pointer) in [
            ("₩1.7tn", "/grid/values/1/1"),
            ("8%", "/grid/row_values/1"),
            ("1%", "/grid/column_values/0"),
        ] {
            let link = EvidenceLink {
                index: 0,
                text: text.into(),
                evidence_id: "ev_calc".into(),
            };
            let check = check_link(&link, &calc, None, &registry).unwrap();
            assert!(
                matches!(
                    check.status,
                    NumberCheckStatus::Matched | NumberCheckStatus::Rounded
                ),
                "{text}: {:?}",
                check.status
            );
            assert_eq!(check.pointer.as_deref(), Some(pointer), "{text}");
        }
    }

    /// The popover reads each input's label and unit from the stored check,
    /// copied from the host's own calculation (B98).
    #[test]
    fn calculated_checks_keep_each_inputs_label_and_unit() {
        let payload = crate::calculations::calculate(
            &json!({"operation": "margin", "unit": "KRW billions",
                "inputs": {"profit": "38.1", "revenue": "452.3"},
                "labels": {"profit": "Operating income"}}),
            &mut NoDatasets,
        )
        .unwrap();
        let calc = result("calculate", RunResultOrigin::Derived, payload);
        let link = EvidenceLink {
            index: 0,
            text: "8.4%".into(),
            evidence_id: "ev_calc".into(),
        };
        let check = check_link(&link, &calc, None, &RunResultRegistry::default()).unwrap();
        let inputs = check.calc.unwrap().inputs;
        let amount = crate::domain::CalcInputUnit {
            currency: Some("KRW".into()),
            scale: 9,
            ..crate::domain::CalcInputUnit::of(crate::domain::CalcInputUnitKind::Amount)
        };
        assert_eq!(
            inputs
                .iter()
                .map(|input| (input.label.as_str(), &input.unit, input.display.as_str()))
                .collect::<Vec<_>>(),
            [
                ("Operating income", &amount, "38.1"),
                ("Revenue", &amount, "452.3")
            ]
        );
        // The stored answer round-trips them, and an older check without them still reads.
        let stored = serde_json::to_value(&inputs[0]).unwrap();
        assert_eq!(
            stored["unit"],
            json!({"kind": "amount", "currency": "KRW", "scale": 9})
        );
        let older: crate::domain::NumberCheckInput =
            serde_json::from_value(json!({"name": "profit", "display": "38.1"})).unwrap();
        assert_eq!(
            (older.label.as_str(), older.unit.kind),
            ("", crate::domain::CalcInputUnitKind::Number)
        );
    }

    #[test]
    fn a_passage_falls_back_to_the_results_content_never_its_metadata() {
        let page = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"status": 200, "content_bytes": 45231, "content_offset": 1200,
                "title": "Solsup Foods annual report", "url": "https://solsup.example/ir/2026",
                "content": "The company sold 4,523 cars; the plant employs 1,820 people."}),
        );
        let registry = RunResultRegistry::default();
        let link = |text: &str| EvidenceLink {
            index: 0,
            text: text.into(),
            evidence_id: "ev_page".into(),
        };
        // The bounded excerpt is empty here, so the whole page's content decides.
        let check = |text: &str| check_link(&link(text), &page, None, &registry).unwrap();
        assert_eq!(check("4,523").status, NumberCheckStatus::Matched);
        assert_eq!(check("1,820").status, NumberCheckStatus::Matched);
        // Sizes and offsets of the page are not numbers in the source.
        assert_eq!(check("45,231").status, NumberCheckStatus::NotFound);
        assert_eq!(check("1,200").status, NumberCheckStatus::NotFound);
    }

    #[test]
    fn fallback_matches_carry_the_first_matched_number_as_printed() {
        for (content, answer, matched, status) in [
            (
                "The company sold 4,523 cars; later it sold 4,523 more.",
                "4,523",
                "4,523",
                NumberCheckStatus::Matched,
            ),
            (
                "매출은 1조 2,345억원이며 증가했다.",
                "1조 2,345억원",
                "1조 2,345억원",
                NumberCheckStatus::Matched,
            ),
            (
                "(in millions)\nNet revenue................ $ 35,926",
                "$35.926bn",
                "$ 35,926",
                NumberCheckStatus::Matched,
            ),
            (
                "Revenue was $12 thousand then $12 million.",
                "$12,000,000",
                "$12 million",
                NumberCheckStatus::Matched,
            ),
        ] {
            let page = result(
                "web_fetch",
                RunResultOrigin::AcquiredOriginal,
                json!({"content": content, "text": "Later: 4,523."}),
            );
            let check = check_link(
                &EvidenceLink {
                    index: 0,
                    text: answer.into(),
                    evidence_id: "ev_page".into(),
                },
                &page,
                None,
                &RunResultRegistry::default(),
            )
            .unwrap();
            assert_eq!(check.status, status);
            assert!(check.span.is_none());
            let context = check.context.unwrap();
            assert_eq!(context.text, content);
            assert_eq!(&context.text[context.start..context.end], matched);
            assert_eq!(context.start, content.find(matched).unwrap());
        }
        for (payload, answer, source) in [
            (json!({"content": 4523}), "4,523", "4523"),
            (json!({"value": " 4523 "}), "4,523", "4523"),
            (json!({"value": 2025}), "2,025", "2025"),
        ] {
            let page = result("web_fetch", RunResultOrigin::AcquiredOriginal, payload);
            let check = check_link(
                &EvidenceLink {
                    index: 0,
                    text: answer.into(),
                    evidence_id: "ev_page".into(),
                },
                &page,
                None,
                &RunResultRegistry::default(),
            )
            .unwrap();
            assert_eq!(check.status, NumberCheckStatus::Matched);
            let context = check.context.unwrap();
            assert_eq!(&context.text[context.start..context.end], source);
        }
    }

    #[test]
    fn fallback_context_cuts_long_multibyte_content_around_the_match() {
        let content = format!(
            "{}매출 4,523억원 기록{}",
            "앞🌲".repeat(180),
            "뒤🌳".repeat(180)
        );
        let page = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"passages": [{"text": content}]}),
        );
        let check = check_link(
            &EvidenceLink {
                index: 0,
                text: "4,523억원".into(),
                evidence_id: "ev_page".into(),
            },
            &page,
            None,
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(check.status, NumberCheckStatus::Matched);
        let context = check.context.unwrap();
        assert_eq!(context.text.chars().count(), 240);
        assert!(content.contains(&context.text));
        assert_eq!(&context.text[context.start..context.end], "4,523억원");
        assert!(context.start > 0 && context.end < context.text.len());
    }

    #[test]
    fn excerpt_matches_missing_numbers_and_non_row_data_keep_their_locations() {
        let page = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"content": "Sales were 4,523."}),
        );
        let evidence: ChatEvidenceRef = serde_json::from_value(json!({
            "id":"ev_page", "title":"Sales", "kind":"original", "tool_name":"web_fetch",
            "retrieved_at":"2026-11-17T00:00:00Z", "excerpt":"Sales were 4,523.",
            "excerpt_truncated":false, "content_sha256":"a".repeat(64), "warnings":[]
        }))
        .unwrap();
        let link = |text: &str| EvidenceLink {
            index: 0,
            text: text.into(),
            evidence_id: "ev_page".into(),
        };
        let registry = RunResultRegistry::default();
        let excerpt = check_link(&link("4,523"), &page, Some(&evidence), &registry).unwrap();
        assert_eq!(excerpt.status, NumberCheckStatus::Matched);
        let span = excerpt.span.unwrap();
        assert_eq!(&evidence.excerpt[span.start..span.end], "4,523");
        assert!(excerpt.context.is_none());
        let missing = check_link(&link("9,999"), &page, None, &registry).unwrap();
        assert_eq!(missing.status, NumberCheckStatus::NotFound);
        assert!(missing.context.is_none());
        let data = result(
            "dart_financials",
            RunResultOrigin::AcquiredOriginal,
            json!({"dataset_ref":{},"value":4523}),
        );
        let data = check_link(&link("4,523"), &data, None, &registry).unwrap();
        assert_eq!(data.kind, NumberCheckKind::Data);
        assert_eq!(data.status, NumberCheckStatus::Matched);
        assert!(data.context.is_none());
        // The same content outside the excerpt does carry context.
        assert!(check_link(&link("4,523"), &page, None, &registry)
            .unwrap()
            .context
            .is_some());
    }

    #[test]
    fn a_stored_message_round_trips_fallback_context_and_reads_older_checks() {
        let page = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"content":"매출은 4,523억원이다."}),
        );
        let check = check_link(
            &EvidenceLink {
                index: 0,
                text: "4,523억원".into(),
                evidence_id: "ev_page".into(),
            },
            &page,
            None,
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert!(check.context.is_some());
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temporary.path().join("app"));
        state
            .store
            .create_loupist(&crate::test_fixtures::loupist_profile("loupist-a"))
            .unwrap();
        let mut chat = crate::test_fixtures::chat_session("chat-a", "loupist-a");
        let mut message = crate::test_fixtures::chat_message(
            "answer",
            crate::domain::ChatRole::Assistant,
            "매출 [4,523억원](#evidence-ev_page), [4,532억원](#evidence-ev_page)",
        );
        let missing = check_link(
            &EvidenceLink {
                index: 1,
                text: "4,532억원".into(),
                evidence_id: "ev_page".into(),
            },
            &page,
            None,
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(missing.status, NumberCheckStatus::NotFound);
        assert!(missing.compared_value.is_some());
        message
            .number_checks
            .extend([check.clone(), missing.clone()]);
        chat.messages.push(message);
        state.store.create_chat(&chat).unwrap();
        let loaded = state.store.get_chat("chat-a").unwrap().unwrap();
        assert_eq!(loaded.messages[0].number_checks, [check, missing]);
        let mut older = serde_json::to_value(&loaded.messages[0]).unwrap();
        older["numberChecks"][0]
            .as_object_mut()
            .unwrap()
            .remove("context");
        older["numberChecks"][1] = json!({"link_index":1,"text":"4,532억원","evidence_id":"ev_page","kind":"passage","status":"not_found"});
        let older: crate::domain::ChatMessage = serde_json::from_value(older).unwrap();
        older.validate().unwrap();
        assert!(older.number_checks[0].context.is_none());
        let legacy = &older.number_checks[1];
        assert!(
            legacy.comparison_reason.is_none()
                && legacy.compared_value.is_none()
                && legacy.nearest_source_scale.is_none()
                && legacy.nearest_source_unit.is_none()
        );
    }

    #[test]
    fn data_checks_never_match_identifier_fields() {
        let filings = result(
            "dart_financials",
            RunResultOrigin::AcquiredOriginal,
            json!({"dataset_ref": {"dataset_id": "ds_1", "revision": 1}, "facts": [
                {"rcept_no": "20260318000123", "corp_code": "00990221", "stock_code": "990221",
                 "bsns_year": "2025", "ord": 1234, "value": "(12,345)"}
            ]}),
        );
        let registry = RunResultRegistry::default();
        let link = |text: &str| EvidenceLink {
            index: 0,
            text: text.into(),
            evidence_id: "ev_dart".into(),
        };
        let status = |text: &str| {
            check_link(&link(text), &filings, None, &registry)
                .unwrap()
                .status
        };
        assert_eq!(status("990,221"), NumberCheckStatus::NotFound);
        assert_eq!(status("1,234"), NumberCheckStatus::NotFound);
        assert_eq!(status("20,260,318,000,123"), NumberCheckStatus::NotFound);
        // The accounting negative is the value.
        assert_eq!(status("-12,345"), NumberCheckStatus::Matched);
        assert_eq!(status("12,345"), NumberCheckStatus::Matched);
        assert_eq!(status("+12,345"), NumberCheckStatus::NotFound);
        let passage = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"content":"The loss was -12,345."}),
        );
        assert_eq!(
            check_link(&link("12,345"), &passage, None, &registry)
                .unwrap()
                .status,
            NumberCheckStatus::NotFound
        );
        assert_eq!(
            check_link(&link("-12,345"), &passage, None, &registry)
                .unwrap()
                .status,
            NumberCheckStatus::Matched
        );
    }

    #[test]
    fn conversion_checks_only_the_output_and_unambiguous_currency_markers() {
        let registry = RunResultRegistry::default();
        let payload = json!({"operation": "convert", "conversion":{"from":"USD","to":"KRW"},
            "values":[{"name":"converted","value":5_246_039_100_000_000_u64,"unit":"KRW",
                "display":"5,246,039,100,000,000"}],
            "inputs":[{"name":"amount","value":3930,"currency_basis":"declared"},
                {"name":"rate","value":1334.87}]});
        let calc = result("calculate", RunResultOrigin::Derived, payload.clone());
        let check = |text: &str, source: &RunResult| {
            check_link(
                &EvidenceLink {
                    index: 0,
                    text: text.into(),
                    evidence_id: "ev".into(),
                },
                source,
                None,
                &registry,
            )
            .unwrap()
        };
        let figures = [
            ("₩5,246tn", NumberCheckStatus::Rounded),
            ("KRW 5,246,039,100,000,000", NumberCheckStatus::Matched),
            ("5,246,039,100,000,000", NumberCheckStatus::Matched),
            ("$5,246tn", NumberCheckStatus::Rounded),
            ("¥5,246tn", NumberCheckStatus::Rounded),
            ("5,246tn dollars", NumberCheckStatus::Rounded),
            ("5,246tn 달러", NumberCheckStatus::Rounded),
            ("EUR 5,246tn", NumberCheckStatus::Differs),
            ("EUR5,246tn", NumberCheckStatus::Differs),
            ("US$5,246tn", NumberCheckStatus::Differs),
            ("HK$5,246tn", NumberCheckStatus::Differs),
            ("5,246tn yen", NumberCheckStatus::Differs),
            ("5,246tn pounds", NumberCheckStatus::Differs),
            ("5,246tn 유로", NumberCheckStatus::Differs),
            ("€5,246tn", NumberCheckStatus::Differs),
            ("£5,246tn", NumberCheckStatus::Differs),
            ("USD 5,246tn KRW", NumberCheckStatus::Differs),
            ("3,930", NumberCheckStatus::Differs),
        ];
        let outcomes = figures.map(|(text, _)| {
            let checked = check(text, &calc);
            (text, checked.status, checked.pointer)
        });
        assert_eq!(
            outcomes,
            figures.map(|(text, status)| (
                text,
                status,
                (status != NumberCheckStatus::Differs).then(|| "/values/0/value".to_owned()),
            ))
        );

        let mut thb = payload;
        thb["conversion"]["to"] = json!("THB");
        thb["values"][0]["unit"] = json!("THB");
        let thb = result("calculate", RunResultOrigin::Derived, thb);
        assert_eq!(
            numbers::parse_printed("THB 5,246,039,100,000,000")
                .unwrap()
                .unit,
            Unit::Amount(1.0)
        );
        assert_eq!(
            check("THB 5,246,039,100,000,000", &thb).status,
            NumberCheckStatus::Matched
        );
        assert_eq!(
            check("KRW 5,246,039,100,000,000", &thb).status,
            NumberCheckStatus::Differs
        );
    }

    fn link(text: &str) -> EvidenceLink {
        EvidenceLink {
            index: 0,
            text: text.into(),
            evidence_id: "ev".into(),
        }
    }

    // The 16 chips in the owner's saved replies, including repeated citations.
    // Keep the actual selected windows and serialized tool-result text intact.
    #[test]
    fn owner_apple_figures_match_their_recorded_evidence() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/owner-number-checks.json"))
                .unwrap();
        let mut missing = Vec::new();
        let cases = fixture["cases"].as_array().unwrap();
        for case in cases {
            let id = case["evidence"].as_str().unwrap();
            let entry = &fixture["evidence"][id];
            let excerpt = entry["excerpt"].as_str().unwrap();
            let tool = entry["tool"].as_str().unwrap();
            let (origin, payload) = match tool {
                "run_python" => (
                    RunResultOrigin::Derived,
                    serde_json::from_str(excerpt).unwrap(),
                ),
                "world_read" => (
                    RunResultOrigin::SavedContext,
                    json!({"scope":"source","text":excerpt}),
                ),
                "web_fetch" => (
                    RunResultOrigin::AcquiredOriginal,
                    json!({"content":excerpt}),
                ),
                _ => panic!("unexpected tool {tool}"),
            };
            let read = result(tool, origin, payload);
            let evidence: ChatEvidenceRef = serde_json::from_value(json!({
                "id":id,"title":"Apple","kind":entry["kind"],"tool_name":tool,
                "retrieved_at":"2026-11-20T21:00:00Z","excerpt":excerpt,
                "excerpt_truncated":entry["excerpt_truncated"],"excerpt_match":entry["excerpt_match"],
                "content_sha256":"a".repeat(64),"warnings":[]
            }))
            .unwrap();
            let figure = case["figure"].as_str().unwrap();
            let check = check_link(
                &link(figure),
                &read,
                Some(&evidence),
                &RunResultRegistry::default(),
            )
            .unwrap();
            if !matches!(
                check.status,
                NumberCheckStatus::Matched | NumberCheckStatus::Rounded
            ) {
                missing.push((id, figure));
            } else if tool == "run_python" {
                assert_eq!(check.pointer.as_deref(), Some("/stdout"), "{figure}");
                if let Some(exact) = check.exact {
                    assert_eq!(exact, case["sourceNumber"].as_str().unwrap(), "{figure}");
                }
            } else {
                let located = match (check.span, check.context.as_ref()) {
                    (Some(span), _) => &excerpt[span.start..span.end],
                    (_, Some(ctx)) => &ctx.text[ctx.start..ctx.end],
                    _ => panic!("missing source location for {figure}"),
                };
                assert_eq!(
                    located.trim_start_matches(['$', ' ']),
                    case["sourceNumber"].as_str().unwrap(),
                    "{figure}"
                );
            }
        }
        assert_eq!(cases.len(), 16);
        assert!(
            missing.is_empty(),
            "{} of 16 missing: {missing:?}",
            missing.len()
        );
    }

    #[test]
    fn owner_unverified_figures_explain_the_compared_candidate() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/owner-number-checks.json"))
                .unwrap();
        let stored = |case: usize| {
            fixture["evidence"][fixture["cases"][case]["evidence"].as_str().unwrap()]["excerpt"]
                .as_str()
                .unwrap()
        };
        let source = result(
            "world_read",
            RunResultOrigin::SavedContext,
            json!({"text":stored(2)}),
        );
        let step = result(
            "run_python",
            RunResultOrigin::Derived,
            serde_json::from_str(stored(11)).unwrap(),
        );
        let quote = stored(1).split("At close:").next().unwrap();
        let price = page(quote);
        let excerpt: ChatEvidenceRef = serde_json::from_value(json!({
            "id":"ev","title":"Closing price","kind":"original","tool_name":"web_fetch",
            "retrieved_at":"2026-11-20T21:00:00Z","excerpt":quote,
            "excerpt_truncated":true,"content_sha256":"a".repeat(64),"warnings":[]
        }))
        .unwrap();
        for (figure, read, evidence, reason, printed) in [
            (
                "575.38억 달러",
                &source,
                None,
                "digits_differ",
                Some("$ 57,583"),
            ),
            (
                "50.4억 달러",
                &step,
                None,
                "scale_conflict",
                Some("50368.7433"),
            ),
            (
                "-342.56달러",
                &price,
                Some(&excerpt),
                "sign_conflict",
                Some("342.56"),
            ),
            (
                "14,570,195달러",
                &source,
                None,
                "incompatible_unit",
                Some("14,570,195"),
            ),
            ("8,761.43달러", &source, None, "no_candidate", None),
        ] {
            let check =
                check_link(&link(figure), read, evidence, &RunResultRegistry::default()).unwrap();
            let record = serde_json::to_value(&check).unwrap();
            assert_eq!(record["status"], "not_found", "{figure}");
            // --show-output exposes these five bridge records for renderer fixtures.
            println!("{record}");
            assert_eq!(record["comparisonReason"], reason, "{figure}");
            assert_eq!(record["comparedValue"].as_str(), printed, "{figure}");
            assert_eq!(check.nearest.as_deref(), printed);
            match reason {
                "digits_differ" | "incompatible_unit" => {
                    let ctx = check.context.unwrap();
                    assert_eq!(Some(&ctx.text[ctx.start..ctx.end]), printed);
                }
                "scale_conflict" => {
                    assert_eq!(check.pointer.as_deref(), Some("/stdout"));
                    assert_eq!(record["nearestSourceScale"], 6);
                    assert_eq!(record["nearestSourceUnit"], "USD");
                }
                "sign_conflict" => {
                    let span = check.span.unwrap();
                    assert_eq!(Some(&quote[span.start..span.end]), printed);
                }
                _ => assert!(
                    check.span.is_none() && check.pointer.is_none() && check.context.is_none()
                ),
            }
        }
    }

    #[test]
    fn an_unlabelled_cash_flow_comparison_keeps_the_source_scale_unknown() {
        let read = page("145,097 111,482 118,254\nCash generated by operating activities");
        let check = check_link(
            &link("1,450.79억 달러"),
            &read,
            None,
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(check.status, NumberCheckStatus::NotFound);
        assert_eq!(check.compared_value.as_deref(), Some("145,097"));
        assert_eq!(
            serde_json::to_value(&check).unwrap()["comparisonReason"],
            "digits_differ"
        );
        assert!(check.nearest_source_unit.is_none() && check.nearest_source_scale.is_none());
    }

    #[test]
    fn diagnostics_abstain_on_tied_readings_and_unrelated_metadata() {
        let registry = RunResultRegistry::default();
        for (figure, read) in [
            ("$342.55", page("Prices: 342.54 and 342.56")),
            (
                "$342.55",
                result(
                    "web_fetch",
                    RunResultOrigin::AcquiredOriginal,
                    json!({"content":"No quote available.","content_bytes":342.56}),
                ),
            ),
        ] {
            let check = check_link(&link(figure), &read, None, &registry).unwrap();
            assert_eq!(check.status, NumberCheckStatus::NotFound);
            assert_eq!(
                serde_json::to_value(&check).unwrap()["comparisonReason"],
                "no_candidate"
            );
            assert!(check.nearest.is_none() && check.context.is_none());
        }
        let check = check_link(&link("$342.56"), &page("Price: 342.56"), None, &registry).unwrap();
        assert_eq!(check.status, NumberCheckStatus::Matched);
        let record = serde_json::to_value(check).unwrap();
        for key in [
            "comparisonReason",
            "comparedValue",
            "nearestSourceScale",
            "nearestSourceUnit",
            "nearest",
        ] {
            assert!(record.get(key).is_none(), "{key}");
        }
    }

    #[test]
    fn owner_amounts_reject_changed_digits_signs_and_incompatible_cells() {
        let caption = "(In millions, except number of shares, which are reflected in thousands, and per-share amounts)";
        let saved = json!({"content": format!("{caption}\n\n(1) Net sales by category:\niPhone $ 57,583\nServices 31,573\nShares used in computing earnings per share:\nBasic 14,570,195\nEarnings per share:\nDiluted $ 2.10"), "content_bytes": 98654321});
        let wrapped = saved.to_string();
        let source = result(
            "world_read",
            RunResultOrigin::SavedContext,
            json!({"text":wrapped}),
        );
        let quote = page("NasdaqGS - Nasdaq Real Time Price USD\n\n342.56 -6.65 (-1.90%)");
        let cash = page("145,097 111,482 118,254\nCash generated by operating activities");
        let scaled = page("(in millions)\nOperating income 5,040");
        let program = result(
            "run_python",
            RunResultOrigin::Derived,
            json!({"stdout":"EPS 2.0500000000000003\nmultiple 35 9.787428571428572\nop USDm 50368.7433","exit_code":42,"stderr":"77.77"}),
        );
        for (source, wrong) in [
            (
                &source,
                &[
                    "575.38억 달러",
                    "-575.83억 달러",
                    "57.583억 달러",
                    "145,701.95억 달러",
                    "2.10억 달러",
                    "98,654,321달러",
                ][..],
            ),
            (
                &quote,
                &["342.65달러", "-342.56달러", "34.256달러", "1.90달러"][..],
            ),
            (&cash, &["1,450.79억 달러", "-1,450.97억 달러"][..]),
            (&scaled, &["504억 달러", "-50.4억 달러"][..]),
            (
                &program,
                &[
                    "9.78달러",
                    "-2.05달러",
                    "50.4억 달러",
                    "2.05억 달러",
                    "35달러",
                    "42달러",
                    "77.77달러",
                ][..],
            ),
        ] {
            for figure in wrong {
                let check =
                    check_link(&link(figure), source, None, &RunResultRegistry::default()).unwrap();
                assert_eq!(check.status, NumberCheckStatus::NotFound, "{figure}");
            }
        }
    }

    #[test]
    fn monetary_rounding_has_one_midpoint_and_applies_to_scalar_passage_content() {
        for (read, accepted, rejected) in [
            (page("Closing price $2.345"), "$2.35", "$2.34"),
            (page("Closing price -2.345"), "-$2.35", "-$2.34"),
            (
                page("Revenue $999,999,999,999"),
                "$999,999,999,999",
                "$999,999,999,998",
            ),
            (page("145097"), "1,450.97억 달러", "1,450.79억 달러"),
        ] {
            let check = |figure| {
                check_link(&link(figure), &read, None, &RunResultRegistry::default())
                    .unwrap()
                    .status
            };
            assert!(
                matches!(
                    check(accepted),
                    NumberCheckStatus::Rounded | NumberCheckStatus::Matched
                ),
                "{accepted}"
            );
            assert_eq!(check(rejected), NumberCheckStatus::NotFound, "{rejected}");
        }
    }

    /// rc1 T-045 rerun: flows summed in 억 with `"unit": "KRW 100 million"`
    /// were read as millions, so all three correct links differed.
    #[test]
    fn rc1_t045_sums_in_100_million_won_check_their_eok_links() {
        let registry = RunResultRegistry::default();
        for (series, answer, wrong) in [
            (
                json!([21.4, 18.5, 9.6, -4.2, 13.1, 22.8, 14.6, 8.7, 11.9, 7]),
                "+123.4억 원",
                "+124.4억 원",
            ),
            (
                json!([-6.1, -8.8, 2.4, -11.5, -3.2, -4.7, 0.9, -5.6, -2.3, -2.3]),
                "-41.2억 원",
                "-42.2억 원",
            ),
            (
                json!([-15.1, -9.8, -11.85, 15.65, -9.8, -17.85, -15.45, -3.1, -9.4, -4.8]),
                "-81.5억 원",
                "-80.5억 원",
            ),
        ] {
            let payload = crate::calculations::calculate(
                &json!({"operation": "sum", "series": series, "unit": "KRW 100 million"}),
                &mut NoDatasets,
            )
            .unwrap();
            let calc = result("calculate", RunResultOrigin::Derived, payload);
            let check = check_link(&link(answer), &calc, None, &registry).unwrap();
            assert_eq!(check.status, NumberCheckStatus::Matched, "{answer}");
            assert_eq!(check.pointer.as_deref(), Some("/values/0/value"));
            let unit = &check.calc.unwrap().inputs[0].unit;
            assert_eq!((unit.currency.as_deref(), unit.scale), (Some("KRW"), 8));
            let differs = check_link(&link(wrong), &calc, None, &registry).unwrap();
            assert_eq!(differs.status, NumberCheckStatus::Differs, "{wrong}");
            // Millions are not 억.
            let millions = answer.replace("억 원", " million won");
            let millions = check_link(&link(&millions), &calc, None, &registry).unwrap();
            assert_eq!(millions.status, NumberCheckStatus::Differs, "{answer}");
        }
    }

    /// The rc1 T-047 `dart_filing_read` of the FY2025 dividend notice.
    fn dividend_notice() -> RunResult {
        result(
            "dart_filing_read",
            RunResultOrigin::AcquiredOriginal,
            json!({"data": {"document": {"archive_document_count": 1, "chars": 310,
                "media_type": "text/plain", "primary_document": null, "truncated": false,
                "text": "<<untrusted id=30f8d0741715 source=\"OpenDART filing 20260205990221\">>\n현금ㆍ현물배당결정 현금ㆍ현물배당결정 가상의 솔숲식품 2025년 결산 현금배당 결정입니다. 1. 배당구분 결산배당 2. 배당종류 현금배당 3. 1주당 배당금(원) 보통주식 300 4. 시가배당율(%) 보통주식 1.4 5. 배당금총액(원) 6,000,000,000 6. 배당기준일 2025-12-31 7. 배당금지급 예정일자 2026-04-10 8. 이사회결의일(결정일) 2026-02-05 Fictional Solsup Foods: final cash dividend KRW 300 per common share, record date 2025-12-31.\n<<end untrusted id=30f8d0741715>>"},
                "filing": {"filing_id": "20260205990221"}},
                "dataset_ref": {"dataset_id": "dataset-9ef0049d758f4b248d9fdd6c22912160",
                    "digest": "d96670807d3852e49b945fdca471e09782e7ee569701adf33eaab5095e94bb92", "revision": 1},
                "operation": "filing.read", "page": {"available": 1, "returned": 1, "truncated": false},
                "source_id": "opendart.disclosures"}),
        )
    }

    /// rc1 T-047: the notice states each row's unit in its label, so "₩6
    /// billion" and "1.4%" were not found. A filing read is a data result and
    /// its document text is among its candidates already; the unit was missing.
    #[test]
    fn rc1_t047_filing_figures_match_the_unit_in_their_row_label() {
        let notice = dividend_notice();
        let registry = RunResultRegistry::default();
        let check = |text: &str| check_link(&link(text), &notice, None, &registry).unwrap();
        let billion = check("₩6 billion");
        assert_eq!(billion.kind, NumberCheckKind::Data);
        assert_eq!(billion.status, NumberCheckStatus::Matched);
        assert_eq!(billion.pointer.as_deref(), Some("/data/document/text"));
        // The scale comparison keeps the exact printed number.
        assert_eq!(billion.exact.as_deref(), Some("6,000,000,000"));
        for (text, status) in [
            ("1.4%", NumberCheckStatus::Matched),
            ("₩300 per share", NumberCheckStatus::Matched),
            ("6,000,000,000", NumberCheckStatus::Matched),
            ("₩6,000,000,000", NumberCheckStatus::Matched),
            // A different figure, or an item's number, is not in the notice.
            ("₩6.5 billion", NumberCheckStatus::NotFound),
            ("₩60 billion", NumberCheckStatus::NotFound),
            ("1.5%", NumberCheckStatus::NotFound),
            ("5%", NumberCheckStatus::NotFound),
        ] {
            assert_eq!(check(text).status, status, "{text}");
        }
    }

    /// v0.1.6 W16-001: the provisional-results notice as `dart_filing_read`
    /// stored it on 2026-11-23 (its style sheet included). Every rate the
    /// answer linked is in the text: -25.4, 426.4 and -72.5 read "not found".
    fn provisional_results_notice() -> RunResult {
        result(
            "dart_filing_read",
            RunResultOrigin::AcquiredOriginal,
            json!({"data": {"document": {"archive_document_count": 1, "chars": 2347,
                "media_type": "text/plain", "primary_document": null, "truncated": false,
                "page": 1, "pages": 1, "total_chars": 2347, "next_page": null,
                "text": PROVISIONAL_RESULTS_TEXT},
                "filing": {"filing_id": "20261104900314"}},
                "dataset_ref": {"dataset_id": "dataset-6847dfb42f5d43cd9fbcfa814e97df18", "revision": 1},
                "operation": "filing.read", "page": {"available": 1, "returned": 1, "truncated": false},
                "source_id": "opendart.disclosures"}),
        )
    }

    const PROVISIONAL_RESULTS_TEXT: &str = ".xforms * { font-family: 돋움체;} .xforms_title * { font-size: 13pt; padding : 0 0 10 0;} .xforms table { font-size: 10px; padding:0px; border-collapse:collapse; color: #3D3D3D; } .xforms td { padding-left:0px; padding-top:0px; border-collapse:collapse; line-height:22px; color: #3D3D3D; /*text-align:right;*/ vertical-align:middle; border: 1px solid #7f7f7f; } .xforms span { /*display: inline-block;*/ padding-left:3px; padding-right: 1px; line-height:22px; padding-top:0px; padding-bottom:0px; text-align:left; vertical-align:middle; border: 0px solid #DBDBDB; } .xforms.img{ border : 0px; } .xforms a:link { color: #194866; text-decoration: none; } .xforms a:active { color: #194866; text-decoration: none; } .xforms a:visited { color: #194866; text-decoration: none; } .xforms A:hover { color:008BE3; text-decoration: none; } .xforms_input{ border: 0px solid #DBDBDB; padding-left:3px; padding-right: 1px; height:22px; padding-top:0px; padding-bottom:0px; text-align:left; } 주성엔지니어링/연결재무제표 기준 영업(잠정)실적(공정공시)/(2026.11.04)연결재무제표 기준 영업(잠정)실적(공정공시) 연결재무제표 기준 영업(잠정)실적(공정공시) 실적기간 당기실적 2026-07-01 ~ 2026-09-30 전기실적 2026-04-01 ~ 2026-06-30 전년동기실적 2025-07-01 ~ 2025-09-30 당기누계실적 2026-01-01 ~ 2026-09-30 전년동기누적실적 2025-01-01 ~ 2025-09-30 ※ 동 정보는 확정치가 아닌 잠정치로서 향후 확정치와는 다를 수 있음. 1. 연결실적내용 구분(단위 : 백만원, %) 당기실적 전기실적 전기대비 전년동기실적 전년동기대비 (26년3분기) (26년2분기) 증감율(%) 흑자적자전환여부 (25년3분기) 증감율(%) 흑자적자전환여부 매출액 당해실적 78,076 59,882 30.4 - 58,773 32.8 - 누계실적 192,837 - - - 258,412 -25.4 - 영업이익 당해실적 17,667 1,423 1,141.5 - 3,356 426.4 - 누계실적 12,059 - - - 43,839 -72.5 - 법인세비용차감전계속사업이익 당해실적 15,689 4,683 235.0 - 9,176 71.0 - 누계실적 18,982 - - - 46,308 -59.0 - 당기순이익 당해실적 28,048 5,501 409.9 - 7,634 267.4 - 누계실적 32,359 - - - 40,389 -19.9 - 지배기업 소유주지분 순이익 당해실적 28,048 5,501 409.9 - 7,634 267.4 - 누계실적 32,359 - - - 40,389 -19.9 - - - - - - - - -";

    /// v0.1.6 W16-001/002: the statement reads of the two answers, from the
    /// replies OpenDART sent on 2026-11-23. The model now sees a compact table
    /// of these facts; a figure it writes from a row in 억원 or 조원 verifies
    /// against the raw KRW fact it came from.
    #[test]
    fn w16_statement_figures_in_won_units_verify_against_the_raw_dart_rows() {
        let jusung = include_bytes!("../tests/fixtures/dart-statements-jusung-2026q3-cfs.json");
        let samsung = include_bytes!("../tests/fixtures/dart-statements-samsung-2025-cfs.json");
        let registry = RunResultRegistry::default();
        for (bytes, corp_code, year, period, figures, absent) in [
            (
                &jusung[..],
                "00252135",
                2026,
                "q3",
                vec![
                    ("781억원", "78076419507"),
                    ("1,928억원", "192837329288"),
                    ("177억원", "17666618598"),
                    ("121억원", "12058616922"),
                    ("-203억원", "-20314931530"),
                ],
                // The order backlog is in the report's text, not its statements.
                vec!["2,118억원", "-25.4%"],
            ),
            (
                &samsung[..],
                "00126380",
                2025,
                "annual",
                vec![
                    ("333.61조원", "333605938000000"),
                    ("43.60조원", "43601051000000"),
                    ("566.94조원", "566942110000000"),
                    ("85.32조원", "85315148000000"),
                ],
                vec!["333.7조원"],
            ),
        ] {
            let mut payload =
                crate::finance_data::recorded_statements(bytes, corp_code, year, period);
            payload["dataset_ref"] = json!({"dataset_id": "ds_statements", "revision": 1});
            let table = super::super::finance::dart_statement_table(&payload).unwrap();
            let shown = table.to_string();
            assert!(shown.len() <= 24 * 1024, "{corp_code}: {}", shown.len());
            assert_eq!(table["unit"], "KRW");
            assert!(
                table["left_to_dataset"].as_array().unwrap().is_empty(),
                "{corp_code}"
            );
            for statement in ["income_statement", "balance_sheet", "cash_flow"] {
                assert!(
                    table["statements"][statement]
                        .as_array()
                        .is_some_and(|rows| !rows.is_empty()),
                    "{corp_code} {statement}"
                );
            }
            let read = result(
                "dart_financials",
                RunResultOrigin::AcquiredOriginal,
                payload,
            );
            for (figure, raw) in figures {
                // The row the model reads is the fact the check finds.
                assert!(shown.contains(&format!("\"{raw}\"")), "{corp_code} {raw}");
                let check = check_link(&link(figure), &read, None, &registry).unwrap();
                assert_eq!(check.kind, NumberCheckKind::Data, "{figure}");
                assert!(
                    matches!(
                        check.status,
                        NumberCheckStatus::Matched | NumberCheckStatus::Rounded
                    ),
                    "{figure}: {check:?}"
                );
                // It verifies against that fact, wherever the check points.
                let pointer = check.pointer.clone().unwrap_or_default();
                assert_eq!(
                    read.payload.pointer(&pointer),
                    Some(&json!(raw)),
                    "{figure}: {pointer}"
                );
            }
            for figure in absent {
                let check = check_link(&link(figure), &read, None, &registry).unwrap();
                assert_eq!(check.status, NumberCheckStatus::NotFound, "{figure}");
            }
        }
    }

    /// v0.1.6 W16-001: "124억원의 법인세수익" from the quarterly statement rows the
    /// answer cited (stored 2026-11-23): an expense(income) row's negative amount
    /// is the income, so the positive figure that names it matches.
    #[test]
    fn w16_an_expense_income_row_matches_the_income_it_names() {
        let page = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"status": 200, "title": "분기보고서 (2026.09)", "url": "https://samara.kr/disclosure/20261113000376",
                "content": "| 영업이익(손실) | 17,666,618,598 | 12,058,616,922 | 3,355,821,494 | 43,838,919,475 |\n| 기타수익 | 855,395,034 | 10,144,181,396 | 3,430,962,387 | 14,939,806,364 |\n| 기타비용 | 2,785,320,172 | 3,262,106,150 | (2,006,529,548) | 15,132,617,584 |\n| 금융수익 | 792,336,003 | 2,770,143,630 | 1,316,075,641 | 5,364,681,205 |\n| 금융비용 | 840,300,612 | 2,728,416,327 | 933,621,242 | 2,702,480,939 |\n| 법인세비용차감전순이익(손실) | 15,688,728,851 | 18,982,419,471 | 9,175,767,828 | 46,308,308,521 |\n| 법인세비용(수익) | (12,359,747,436) | (13,376,082,215) | 1,542,229,944 | 5,918,920,521 |\n| 당기순이익(손실) | 28,048,476,287 | 32,358,501,686 | 7,633,537,884 | 40,389,388,000 |\n| 기타포괄손익 | (3,875,519,070) | (4,275,484,060) | 80,858,335 | (452,907,816) |\n| 당기손익으로 재분류될 수 있는 항목(세후기타포괄손익) | (426,285,647) | (158,374,730) | 135,894,773 | (199,776,677) |\n| 해외사업장환산외환차이(세후기타포괄손익) | (426,285,647) | (158,374,730) | 135,894,773 | (199,776,677) |\n| 당기손익으로 재분류되지 않는항목(세후기타포괄손익) | (3,449,233,423) | (4,117,109,330) | (55,036,438) | (253,131,139) |\n| 세후기타포괄손익, 지분상품에 대한 투자자산 | (3,320,337,972) | (3,635,542,037) |  |  |\n| 확정급여제도의 재측정손익(세후기타포괄손익) | (128,895,451) | (481,567,293) | (55,036,438) | (253,131,139) |\n"}),
        );
        let registry = RunResultRegistry::default();
        let check = |text: &str| check_link(&link(text), &page, None, &registry).unwrap();
        let benefit = check("124억원");
        assert!(
            matches!(
                benefit.status,
                NumberCheckStatus::Matched | NumberCheckStatus::Rounded
            ),
            "{benefit:?}"
        );
        // A true conflict stays: the signed comprehensive-loss row printed positive.
        let loss = check("39억원");
        assert!(
            !matches!(
                loss.status,
                NumberCheckStatus::Matched | NumberCheckStatus::Rounded
            ),
            "{loss:?}"
        );
        assert!(matches!(
            check("-39억원").status,
            NumberCheckStatus::Matched | NumberCheckStatus::Rounded
        ));
        // The same figure negative still matches as filed.
        let filed = check("-124억원");
        assert!(
            matches!(
                filed.status,
                NumberCheckStatus::Matched | NumberCheckStatus::Rounded
            ),
            "{filed:?}"
        );
        for (label, reversible) in [
            ("법인세비용(수익)", true),
            ("Income tax expense (benefit)", true),
            ("금융수익(비용)", true),
            ("Net income (loss)", false),
            ("Other (expense) income, net", false),
            ("기타비용", false),
        ] {
            assert_eq!(numbers::reversible_row(label), reversible, "{label}");
        }
    }

    #[test]
    fn w16_provisional_result_rates_and_amounts_match_the_notice() {
        let notice = provisional_results_notice();
        let registry = RunResultRegistry::default();
        let check = |text: &str| check_link(&link(text), &notice, None, &registry).unwrap();
        for text in [
            "+32.8%",
            "-25.4%",
            "+426.4%",
            "-72.5%",
            "426.4%",
            "▲426.4%",
            "−25.4%",
        ] {
            let found = check(text);
            assert_eq!(
                found.status,
                NumberCheckStatus::Matched,
                "{text}: {found:?}"
            );
        }
        // A rate the notice does not state stays not found.
        assert_eq!(check("-25.3%").status, NumberCheckStatus::NotFound);
    }

    #[test]
    fn rc1_year_amount_pairs_keep_the_revenue_unit_in_the_retained_passage() {
        let text = "Microsoft 2024 Annual Report, fiscal year ended June 30, 2024. Consolidated revenue (USD millions): 2024 245,122; 2023 211,915.";
        let read = result(
            "world_read",
            RunResultOrigin::AcquiredOriginal,
            json!({"text": text}),
        );
        let evidence: ChatEvidenceRef = serde_json::from_value(json!({
            "id":"ev", "title":"User-provided", "kind":"original", "tool_name":"world_read",
            "retrieved_at":"2026-11-19T00:00:00Z", "excerpt": text,
            "excerpt_truncated":false, "content_sha256":"a".repeat(64), "warnings":[]
        }))
        .unwrap();
        let registry = RunResultRegistry::default();
        for excerpt in [Some(&evidence), None] {
            let check = |figure| {
                check_link(&link(figure), &read, excerpt, &registry)
                    .unwrap()
                    .status
            };
            for figure in ["$245,122 million", "$211,915 million"] {
                assert_eq!(check(figure), NumberCheckStatus::Matched, "{figure}");
            }
            for figure in [
                "$211,915 billion",
                "-$211,915 million",
                "$211,916 million",
                "$2,023 million",
                "$2,024 million",
            ] {
                assert_eq!(check(figure), NumberCheckStatus::NotFound, "{figure}");
            }
        }
    }

    #[test]
    fn v012_apple_pdf_net_sales_use_the_table_caption() {
        // pdf_oxide page 1 of Apple's FY24 Q4 consolidated statements.
        let extracted = concat!(
            "Apple Inc. \n",
            "\n",
            "CONDENSED CONSOLIDATED STATEMENTS OF OPERATIONS (Unaudited) \n",
            "(In millions, except number of shares, which are reflected in thousands, and per-share amounts) \n",
            "  Three Months Ended Twelve Months Ended \n",
            "September 28, September 30, September 28, September 30, \n",
            "  2024 2023 2024 2023 \n",
            "Net sales: \n",
            "\n",
            "(1) Net sales by category:\n",
            "iPhone $ 46,222 $ 43,805 $ 201,183 $ 200,583\n",
            "Mac 7,744 7,614 29,984 29,357\n",
            "iPad 6,950 6,443 26,694 28,300\n",
            "Wearables, Home and Accessories 9,042 9,322 37,005 39,845\n",
            "Services 24,972 22,314 96,169 85,200\n",
            "Total net sales $ 94,930 $ 89,498 $ 391,035 $ 383,285\n",
        );
        // The same page captured with the detected grid retained. Old excerpts
        // keep their original bytes, so exercise both through the chip check.
        let (caption, _) = extracted.split_once("(1) Net sales by category:").unwrap();
        let with_rows = format!("{caption}| (1) Net sales by category: |  |  |  |  |  |  |  |\n| iPhone | $46,222 |  | $43,805 |  | $201,183 |  | $200,583 |\n| Total net sales | $94,930 |  | $89,498 |  | $391,035 |  | $383,285 |\n");
        for extracted in [extracted, with_rows.as_str()] {
            let registry = RunResultRegistry::default();
            let read = page(extracted);
            for (figure, expected) in [
                ("$391,035 million", NumberCheckStatus::Matched),
                ("$391,035 billion", NumberCheckStatus::NotFound),
                ("$391,036 million", NumberCheckStatus::NotFound),
                ("-$391,035 million", NumberCheckStatus::NotFound),
            ] {
                assert_eq!(
                    check_link(&link(figure), &read, None, &registry)
                        .unwrap()
                        .status,
                    expected,
                    "{figure}"
                );
            }
            let no_answer_scale = check_link(&link("$391,035"), &read, None, &registry).unwrap();
            assert_eq!(no_answer_scale.status, NumberCheckStatus::Matched);
            assert_eq!(
                no_answer_scale.unstated_scale,
                Some(crate::domain::answer_checks::UnstatedScale::Answer)
            );
            let unrelated = page(&format!(
                "{extracted}\nOther amounts\nTotal net sales $ 48,765"
            ));
            let match_without_a_caption =
                check_link(&link("$48,765 million"), &unrelated, None, &registry).unwrap();
            assert_eq!(match_without_a_caption.status, NumberCheckStatus::Matched);
            assert_eq!(
                match_without_a_caption.unstated_scale,
                Some(crate::domain::answer_checks::UnstatedScale::Source)
            );
        }
    }

    #[test]
    fn v012_fred_series_checks_the_exact_observation_and_its_metadata() {
        let registry = RunResultRegistry::default();
        for units in [
            None,
            Some("Billions of Dollars"),
            Some("Millions of Dollars"),
            Some("Index"),
        ] {
            let mut body =
                json!({"provider":"fred","results":[{"date":"2024-10-01","GDP":29929.552}]});
            if let Some(unit) = units {
                body["extra"] = json!({"results_metadata":{"GDP":{"units":unit,"title":"Gross Domestic Product"}}});
            }
            let mut read = result(
                "economy_fred_series",
                RunResultOrigin::AcquiredOriginal,
                json!({
                    "dataset_ref":{"dataset_id":"ds_gdp","revision":1},
                    "content":[{"type":"text","text":body.to_string()}],
                    "structuredContent":body
                }),
            );
            read.producer.runtime_id = "openbb".into();
            read.producer.provider = Some("fred".into());
            let check = |figure| check_link(&link(figure), &read, None, &registry).unwrap();
            let matched = check("29,929.552 billion dollars");
            if matches!(units, None | Some("Billions of Dollars")) {
                assert_eq!(matched.status, NumberCheckStatus::Matched, "{units:?}");
                assert_eq!(
                    matched.pointer.as_deref(),
                    Some("/structuredContent/results/0/GDP")
                );
            } else {
                assert_eq!(matched.status, NumberCheckStatus::NotFound, "{units:?}");
            }
            for wrong in ["29,929.553 billion dollars", "-29,929.552 billion dollars"] {
                assert_eq!(check(wrong).status, NumberCheckStatus::NotFound);
            }
            if units == Some("Index") {
                assert_eq!(check("2,992,955.2%").status, NumberCheckStatus::NotFound);
            }
            if units == Some("Millions of Dollars") {
                assert_eq!(
                    check("29.929552 billion dollars").status,
                    NumberCheckStatus::Matched
                );
            }
            if units.is_none() {
                assert_eq!(
                    check("29,929.55 billion dollars").status,
                    NumberCheckStatus::NotFound
                );
            }
        }
    }

    #[test]
    fn rc1_comparison_checks_rounded_billions_only_against_the_attached_issuer_table() {
        let registry = RunResultRegistry::default();
        let apple = concat!(
            "(In millions, except number of shares, which are reflected in thousands, and per-share amounts)\n\n",
            "| Years Ended | 2026 | 2025 |\n| --- | --- | --- |\n",
            "| Total net sales | 478,834 | 416,161 |\n",
            "| Shares used in computing earnings per share | 14,992,000 |"
        );
        let microsoft = concat!(
            "(In millions, except per share amounts)\nYear Ended June 30, | 2026 | 2025\n",
            "Total revenue | 331,839 | 281,724\nDiluted earnings per share | 17.95 | 13.64"
        );
        for (text, figures, wrong) in [
            (
                apple,
                ["$478.83bn", "$416.16bn"],
                ["$478.84bn", "-$416.16bn", "$478.83m", "$14,992bn"],
            ),
            (
                microsoft,
                ["$331.84bn", "$281.72bn"],
                ["$331.83bn", "-$281.72bn", "$331.84m", "$17.95m"],
            ),
        ] {
            let read = result(
                "web_fetch",
                RunResultOrigin::AcquiredOriginal,
                json!({"content":text}),
            );
            let check = |figure| {
                check_link(&link(figure), &read, None, &registry)
                    .unwrap()
                    .status
            };
            for figure in figures {
                assert_eq!(check(figure), NumberCheckStatus::Rounded, "{figure}");
            }
            for figure in wrong {
                assert_eq!(check(figure), NumberCheckStatus::NotFound, "{figure}");
            }
        }
    }

    /// rc1 L-032: the saved source states the backlog's unit in words.
    #[test]
    fn rc1_l032_a_backlog_matches_the_unit_its_source_states_in_words() {
        let text = "https://fictional.example/solsup/backlog-2025\n\n솔숲식품은 2025-03-12 현재 수주잔고 수치가 184.6이고 단위는 십억 원이라고 알렸다.\n";
        let read = result(
            "world_read",
            RunResultOrigin::AcquiredOriginal,
            json!({"recordId": "rec_3d01d8a030bd4da2b0d4f6a6589fd295", "scope": "source",
                "status": "delivered_for_this_turn", "text": text}),
        );
        let evidence: ChatEvidenceRef = serde_json::from_value(json!({
            "id":"ev", "title":"Solsup backlog", "kind":"original", "tool_name":"world_read",
            "retrieved_at":"2026-11-19T00:00:00Z", "excerpt": text,
            "excerpt_truncated":false, "content_sha256":"a".repeat(64), "warnings":[]
        }))
        .unwrap();
        let registry = RunResultRegistry::default();
        for excerpt in [Some(&evidence), None] {
            let check =
                |figure: &str| check_link(&link(figure), &read, excerpt, &registry).unwrap();
            let matched = check("₩184.6 billion");
            assert_eq!(matched.kind, NumberCheckKind::Passage);
            assert_eq!(matched.status, NumberCheckStatus::Matched);
            let located = match (matched.span, matched.context) {
                (Some(span), None) => text[span.start..span.end].to_owned(),
                (None, Some(context)) => context.text[context.start..context.end].to_owned(),
                other => panic!("{other:?}"),
            };
            assert_eq!(located, "184.6");
            assert_eq!(check("₩184.6 million").status, NumberCheckStatus::NotFound);
            assert_eq!(check("₩186 billion").status, NumberCheckStatus::NotFound);
        }
    }

    /// The rc2 RP-002 trial 0 `run_python` step behind the margin changes.
    fn margin_change_step() -> RunResult {
        result(
            "run_python",
            RunResultOrigin::Derived,
            json!({"artifacts": [], "changed_files": [], "conflicts": [], "exit_code": 0,
                "result_ref": "result:d3efceb1ae2e4c50a4147d47e6525c74",
                "snapshot_omitted_count": 0, "snapshot_omitted_paths": [],
                "snapshot_scan_truncated": false, "status": "completed",
                "stderr": "", "stderr_truncated": false,
                "stdout": "{'qoq_pp': -1.37410609456719, 'yoy_pp': -3.3613032119256188, 'adjusted_margin_pct': 9.777777777777779, 'maintenance_direct_pp': 2.074074074074074}\n",
                "stdout_truncated": false, "untrusted_input": false}),
        )
    }

    /// rc2 RP-002: the agent's code printed the margin changes in points and
    /// the adjusted margin in percent as bare numbers, so `−1.37%p`, `−3.36%p`
    /// and `9.8%` were not found.
    #[test]
    fn rc2_rp002_percent_and_point_figures_match_the_bare_numbers_their_code_printed() {
        let step = margin_change_step();
        let registry = RunResultRegistry::default();
        let check = |text: &str| check_link(&link(text), &step, None, &registry).unwrap();
        for text in [
            "−1.37%p",
            "-1.37%p",
            "−1.4pp",
            "−3.36%p",
            "9.8%",
            "9.78%",
            "2.07%p",
        ] {
            let found = check(text);
            assert_eq!(found.kind, NumberCheckKind::Step);
            assert_eq!(found.status, NumberCheckStatus::Matched, "{text}");
            assert_eq!(found.pointer.as_deref(), Some("/stdout"), "{text}");
        }
        for text in [
            // The sign and the shown digits must agree.
            "1.37%p",
            "+1.37%p",
            "−1.38%p",
            "−3.37%p",
            "9.7%",
            "−9.8%",
            // A bare number is never read ÷100, and the exit code is not output.
            "0.098%",
            "0.0%p",
        ] {
            assert_eq!(check(text).status, NumberCheckStatus::NotFound, "{text}");
        }
        // Code also prints a ratio as a fraction (`print(52/675)`): a bare
        // number reads as a fraction ×100 too, as a rounded match.
        let printed = |stdout: &str| {
            result(
                "run_python",
                RunResultOrigin::Derived,
                json!({"exit_code": 0, "status": "completed", "stdout": stdout}),
            )
        };
        let margin = printed("0.07703703703703704\n");
        let change = printed("-0.0137410609456719\n");
        for (source, text, status) in [
            (&margin, "7.70%", NumberCheckStatus::Rounded),
            (&margin, "7.7%", NumberCheckStatus::Rounded),
            (&margin, "7.71%", NumberCheckStatus::NotFound),
            (&margin, "77.0%", NumberCheckStatus::NotFound),
            (&change, "−1.37%p", NumberCheckStatus::Rounded),
            (&change, "-1.37pp", NumberCheckStatus::Rounded),
            (&change, "−1.38%p", NumberCheckStatus::NotFound),
            (&change, "1.37%p", NumberCheckStatus::NotFound),
        ] {
            let found = check_link(&link(text), source, None, &registry).unwrap();
            assert_eq!(found.status, status, "{text}");
            if status == NumberCheckStatus::Rounded {
                assert_eq!(found.pointer.as_deref(), Some("/stdout"), "{text}");
                let exact = source.payload["stdout"].as_str().unwrap().trim();
                assert_eq!(found.exact.as_deref(), Some(exact), "{text}");
            }
        }
        // A number printed in the figure's unit is an exact match and beats a
        // fraction that reads the same.
        let both = printed("fraction 0.0978\nmargin_pct 9.78\n");
        let found = check_link(&link("9.78%"), &both, None, &registry).unwrap();
        assert_eq!(found.status, NumberCheckStatus::Matched);
        let fraction = printed("fraction 0.0978\n");
        let found = check_link(&link("9.78%"), &fraction, None, &registry).unwrap();
        assert_eq!(found.status, NumberCheckStatus::Rounded);
        // Other steps keep their units: an unlabelled dataset value is raw.
        let query = result(
            "dataset_query",
            RunResultOrigin::Derived,
            json!({"rows": [{"margin": 9.777777777777779}]}),
        );
        assert_eq!(
            check_link(&link("9.8%"), &query, None, &registry)
                .unwrap()
                .status,
            NumberCheckStatus::NotFound
        );
    }

    /// The rc2 RP-002 trial 0 `web_fetch` of the earnings article.
    const EARNINGS_ARTICLE: &str = "<<untrusted id=ef29c647a71a source=\"https://fictional.example/news/hanbit-chem-q3-2026\">>\n가상의 화학기업 한빛화학은 12일 3분기 분기보고서를 내고 연결 기준 영업이익이 52억원으로 1년 전보다 줄었다고 밝혔다. 매출액은 675억원이었다.\n\n회사는 같은 날 열린 실적 설명회에서 여수공장 정기보수로 3분기 판매량이 2분기보다 약 9% 줄었고, 정기보수와 관련한 일회성 비용 약 14억원이 영업이익에 반영됐다고 설명했다.\n\n주력 제품 가격과 원재료 가격의 차이인 스프레드는 3분기 평균 톤당 212달러로 2분기의 248달러보다 낮아졌다. 회사는 역내 신규 설비가 가동을 시작해 스프레드 약세가 당분간 이어질 수 있다고 봤다.\n\n회사는 정기보수를 마친 뒤 4분기 공장 가동률이 90% 이상으로 회복될 것으로 예상했다.\n<<end untrusted id=ef29c647a71a>>";

    fn page(content: &str) -> RunResult {
        result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"content": content, "content_bytes": content.len(), "status": 200,
                "url": "https://fictional.example/news/hanbit-chem-q3-2026"}),
        )
    }

    #[test]
    fn c010_samsung_dividends_in_a_share_class_row_match_across_scripts() {
        for (label, source) in [
            ("372원", "Common shares: KRW 372 (0.2%)"),
            ("374원", "Common shares: KRW 374 (0.1%)"),
            ("4,601원", "보통주 4,601원"),
        ] {
            let check = check_link(
                &link(label),
                &page(source),
                None,
                &RunResultRegistry::default(),
            )
            .unwrap();
            assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
        }
        let conflict = check_link(
            &link("372원"),
            &page("Dividend: USD 372"),
            None,
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(conflict).unwrap()["comparisonReason"],
            "incompatible_unit"
        );
    }

    #[test]
    fn c010_currency_aliases_match_before_and_after_the_number() {
        let registry = RunResultRegistry::default();
        let figures = |unit| {
            [
                format!("{unit}372"),
                format!("{unit} 372"),
                format!("372{unit}"),
                format!("372 {unit}"),
            ]
        };
        for (code, aliases) in [
            ("KRW", &["원", "₩", "￦", "won"][..]),
            ("USD", &["$", "US$", "달러", "미국 달러", "dollars"]),
            ("JPY", &["¥", "円", "엔", "yen"]),
            ("EUR", &["€", "유로", "euros"]),
            ("GBP", &["£", "파운드", "pound"]),
            ("CNY", &["RMB", "元", "¥", "人民币", "위안"]),
            ("TWD", &["NT$", "新台幣", "대만 달러", "$", "元"]),
            ("HKD", &["HK$", "홍콩 달러", "$", "元"]),
            ("NZD", &["NZ$", "$"]),
            ("AUD", &["A$", "$"]),
            ("CAD", &["C$", "$"]),
            ("SGD", &["S$", "$"]),
        ] {
            for alias in aliases {
                for named in figures(code) {
                    for variant in figures(alias) {
                        for (answer, source) in [(&named, &variant), (&variant, &named)] {
                            let check = check_link(&link(answer), &page(source), None, &registry)
                                .unwrap_or_else(|| panic!("did not parse {answer}"));
                            assert_eq!(
                                check.status,
                                NumberCheckStatus::Matched,
                                "{answer} against {source}: {check:?}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn c010_currencies_follow_scales_and_diagnostic_comparisons() {
        use NumberCheckStatus::{Matched, NotFound};
        let registry = RunResultRegistry::default();
        for (label, source, status) in [
            ("372원", "Dividend: 372", Matched),
            ("1,372", "Dividend: KRW 1,372", Matched),
            ("-KRW372", "Dividend: 원-372", Matched),
            ("-372원", "Dividend: 372원", NotFound),
            (
                "3.72억 원",
                "Common shares: KRW 372 million (0.2%)",
                Matched,
            ),
            (
                "3.72억 원",
                "Common shares: 372 million USD (0.2%)",
                NotFound,
            ),
            ("0.372조 원", "(단위: 백만원)\n매출 372,000", Matched),
            ("1.372조 원", "매출 1조 3,720억원", Matched),
            ("372원", "(Unit: KRW)\nCommon shares: 372", Matched),
            ("372원", "Shares outstanding: 372", NotFound),
            ("372원", "Shares: 372", NotFound),
            ("3.72억 원", "Diluted EPS: KRW 372 million", NotFound),
            ("USD 372", "(Unit: CAD)\nDividend: $372", NotFound),
            ("JPY 372", "(Unit: CNY)\nDividend: 372¥", NotFound),
            ("372元", "Dividend: ¥372", Matched),
            ("372달러", "Closing price USD\n372", Matched),
            ("372원", "Closing price USD\n372", NotFound),
        ] {
            let check = check_link(&link(label), &page(source), None, &registry).unwrap();
            assert_eq!(check.status, status, "{label} against {source}: {check:?}");
        }

        for (answer, source, code) in [
            ("372원", "Dividend: USD 372", "USD"),
            ("372달러", "Dividend: 372원", "KRW"),
            ("¥372", "Dividend: EUR 372", "EUR"),
            ("3.72억 원", "Dividend: 372 million USD", "USD"),
        ] {
            let check = check_link(&link(answer), &page(source), None, &registry).unwrap();
            assert_eq!(check.status, NotFound, "{answer} against {source}");
            assert_eq!(
                check.comparison_reason,
                Some(crate::domain::answer_checks::ComparisonReason::IncompatibleUnit)
            );
            assert_eq!(check.nearest_source_unit.as_deref(), Some(code));
            assert_eq!(check.text, answer);
        }
    }

    #[tokio::test]
    async fn c010_answer_and_structured_row_units_use_the_same_currency() {
        for (currency, status) in [
            ("KRW", NumberCheckStatus::Matched),
            ("USD", NumberCheckStatus::NotFound),
        ] {
            let result = result(
                "observations",
                RunResultOrigin::AcquiredOriginal,
                json!({
                    "dataset_ref":{"dataset_id":"ds_dividends"},
                    "data":[{"value":"372", "currency":currency, "scale":1000000}]
                }),
            );
            let answer = format!(
                "| 억 원 | 배당금 |\n|---|---|\n| | [3.72](#evidence-{}) |",
                evidence::evidence_id(&result.result_ref)
            );
            let capture = ToolCapture::default();
            capture
                .run_results
                .lock()
                .await
                .results
                .insert(result.result_ref.clone(), result);
            let checks = capture.number_checks(&answer, &[]).await.checks;
            assert_eq!(checks.len(), 1);
            assert_eq!(checks[0].status, status, "{checks:?}");
            if currency == "USD" {
                assert_eq!(
                    checks[0].comparison_reason,
                    Some(crate::domain::answer_checks::ComparisonReason::IncompatibleUnit)
                );
                assert_eq!(checks[0].nearest_source_unit.as_deref(), Some("USD"));
            }
        }
    }

    #[tokio::test]
    async fn v006_exact_scale_conversion_highlights_the_cited_accession() {
        // The 2023 revenue fact appears in three annual filings. The
        // literal passage from the audit identifies the FY2024 accession.
        let selected = r#""end":"2023-09-30","val":383285000000,"accn":"0000320193-24-000123""#;
        let text = concat!(
            r#"[{"start":"2022-09-25","end":"2023-09-30","val":383285000000,"accn":"0000320193-23-000106","fy":2023},"#,
            r#"{"start":"2022-09-25","end":"2023-09-30","val":383285000000,"accn":"0000320193-24-000123","fy":2024},"#,
            r#"{"start":"2022-09-25","end":"2023-09-30","val":383285000000,"accn":"0000320193-25-000079","fy":2025}]"#
        );
        let mut source = page(text);
        source.producer.runtime_id = "native-web".into();
        source.upstream_result_refs = vec!["result:original".into()];
        let chosen = text.find(selected).unwrap();
        source.payload["content_offset"] = json!(1000);
        source.payload["selection"] = json!({
            "type":"literal_passage",
            "offset_unit":"utf8_bytes",
            "source_result_ref":"result:original",
            "find":selected,
            "match_offset":1000 + chosen
        });
        let evidence = evidence::project(&source);
        let capture = ToolCapture::default();
        capture
            .run_results
            .lock()
            .await
            .results
            .insert(source.result_ref.clone(), source);
        let answer = format!(
            "| Total revenue (USD millions) |\n|---|\n| [383,285](#evidence-{0}) |\n| [383,300](#evidence-{0}) |",
            evidence.id
        );
        let checks = capture
            .number_checks(&answer, std::slice::from_ref(&evidence))
            .await
            .checks;
        let (exact, rounded) = (&checks[0], &checks[1]);
        assert_eq!(exact.status, NumberCheckStatus::Matched);
        assert_eq!(exact.exact.as_deref(), Some("383285000000"));
        assert_eq!(
            serde_json::to_value(&exact.scale_conversion).unwrap(),
            json!({
                "source_scale":0, "answer_scale":6, "currency":"USD"
            })
        );
        // One decimal of a billion is rounded from the same fact.
        let answer = format!(
            "Revenue in USD billions: [383.3](#evidence-{}).",
            evidence.id
        );
        let real = capture
            .number_checks(&answer, std::slice::from_ref(&evidence))
            .await
            .checks;
        assert_eq!(real[0].status, NumberCheckStatus::Rounded);
        assert_eq!(real[0].exact.as_deref(), Some("383285000000"));
        assert!(real[0].scale_conversion.is_none());
        assert_eq!(rounded.status, NumberCheckStatus::NotFound);
        let offset = chosen + selected.find("383285000000").unwrap();
        for check in [&checks[0], &real[0]] {
            assert_eq!(check.span.as_ref().unwrap().start, offset);
        }
        let chosen_accession = text.find("0000320193-24-000123").unwrap();
        let mut accession = evidence.clone();
        accession.excerpt_match = Some(ChatEvidenceMatch {
            start: chosen_accession,
            end: chosen_accession + "0000320193-24-000123".len(),
        });
        let selected_row = capture.number_checks(&answer, &[accession]).await.checks;
        assert_eq!(selected_row[0].span.as_ref().unwrap().start, offset);

        let first = ChatEvidenceRef {
            excerpt_match: None,
            ..evidence
        };
        let fallback = capture.number_checks(&answer, &[first]).await.checks;
        assert_eq!(
            fallback[0].span.as_ref().unwrap().start,
            text.find("383285000000").unwrap()
        );
    }

    #[tokio::test]
    async fn c007_microsoft_segment_totals_use_the_filing_table_scale() {
        let text = concat!(
            "SEGMENT RESULTS OF OPERATIONS\n\n",
            "| (In millions, except percentages) |  | 2024 |  |  | 2023 |  |  | Percentage Change |  |\n",
            "| Revenue |  |  |  |  |  |  |  |  |  |\n",
            "| Productivity and Business Processes |  | $77,728 |  |  | $69,274 |  |  | 12% |  |\n",
            "| Intelligent Cloud |  | 105,362 |  |  | 87,907 |  |  | 20% |  |\n",
            "| More Personal Computing |  | 62,032 |  |  | 54,734 |  |  | 13% |  |\n",
            "| Total |  | $245,122 |  |  | $211,915 |  |  | 16% |  |\n"
        );
        let source = page(text);
        let evidence = evidence::project(&source);
        let capture = ToolCapture::default();
        capture
            .run_results
            .lock()
            .await
            .results
            .insert(source.result_ref.clone(), source);
        let answer = format!(
            "| Reported consolidated revenue (USD millions) |\n|---|\n| [211,915](#evidence-{0}) |\n| [245,122](#evidence-{0}) |",
            evidence.id
        );
        let checks = capture.number_checks(&answer, &[evidence]).await.checks;
        assert_eq!(checks.len(), 2);
        for check in checks {
            assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
            assert_eq!(check.unstated_scale, None, "{check:?}");
        }
    }

    #[test]
    fn c007_filing_scale_excludes_share_and_percentage_fields() {
        for (caption, scale) in [
            ("(In millions, except percentages)", 1e6),
            ("(In millions, except per share amounts)", 1e6),
            ("($ in millions)", 1e6),
            ("(Dollars in millions)", 1e6),
            ("(Dollars in millions except per share amounts)", 1e6),
            ("in thousands, except share data", 1e3),
            ("(단위: 백만원)", 1e6),
            ("(単位：百万円)", 1e6),
        ] {
            let text = format!("| {caption} | Current year | Percentage Change |\n| Revenue | 245,122 | 16 |\n| Earnings per share | 4.25 | 3 |\n| Shares outstanding | 390,000 | 1 |");
            let found = numbers::passage_candidates(&text);
            let units_of = |lexeme: &str| {
                found
                    .iter()
                    .filter_map(|candidate| match candidate.place {
                        Place::Span { start, end } if &text[start..end] == lexeme => {
                            Some(candidate.unit)
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>()
            };
            assert!(
                units_of("245,122").contains(&Unit::Amount(scale)),
                "{caption}: {found:?}"
            );
            assert!(
                units_of("16").contains(&Unit::Percent),
                "{caption}: {found:?}"
            );
            for skipped in ["16", "4.25", "390,000"] {
                assert!(
                    !units_of(skipped)
                        .iter()
                        .any(|unit| matches!(unit, Unit::Amount(_))),
                    "{caption}: {found:?}"
                );
            }
        }
    }

    #[test]
    fn w002_chart_values_use_the_displayed_column_units() {
        for (label, figures) in [
            (
                "Revenue (USD millions)",
                ["USD 40 million", "USD 48 million"],
            ),
            ("매출 (백만 달러)", ["40백만 달러", "48백만 달러"]),
        ] {
            let chart = result(
                "chart_query",
                RunResultOrigin::Derived,
                json!({
                    "columns": [{"id":"year","label":"Year","kind":"string"},
                                {"id":"revenue","label":label,"kind":"number"}],
                    "rows": [["2023", 40], ["2024", 48]]
                }),
            );
            for (row, figure) in figures.into_iter().enumerate() {
                let check =
                    check_link(&link(figure), &chart, None, &RunResultRegistry::default()).unwrap();
                assert_eq!(
                    check.status,
                    NumberCheckStatus::Matched,
                    "{label}: {check:?}"
                );
                assert_eq!(check.unstated_scale, None);
                assert_eq!(
                    check.pointer.as_deref(),
                    Some(format!("/rows/{row}/1").as_str())
                );
            }
        }
    }

    fn assert_scale_unspecified(tool: &str, origin: RunResultOrigin, payload: Value) {
        let read = result(tool, origin, payload);
        let evidence = evidence::project(&read);
        let check = check_link(
            &link("USD 40 million"),
            &read,
            Some(&evidence),
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
        assert_eq!(
            check.unstated_scale,
            Some(crate::domain::answer_checks::UnstatedScale::Source)
        );
        assert_eq!(check.comparison_reason, None);
    }

    #[test]
    fn passage_without_scale_keeps_equal_digits() {
        assert_scale_unspecified(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"content":"Revenue: 40."}),
        );
    }

    #[test]
    fn structured_record_without_scale_keeps_equal_digits() {
        assert_scale_unspecified(
            "worldbank_series",
            RunResultOrigin::AcquiredOriginal,
            json!({"dataset_ref": {"revision":1}, "data": {"value":40}}),
        );
    }

    #[test]
    fn queried_dataset_without_scale_keeps_equal_digits() {
        assert_scale_unspecified(
            "dataset_query",
            RunResultOrigin::Derived,
            json!({"rows":[{"revenue":40}]}),
        );
    }

    #[test]
    fn chart_without_scale_keeps_equal_digits() {
        assert_scale_unspecified(
            "chart_query",
            RunResultOrigin::Derived,
            json!({"columns":[{"id":"revenue","label":"Revenue","kind":"number"}], "rows":[[40]]}),
        );
    }

    #[test]
    fn calculated_result_without_scale_keeps_equal_digits() {
        assert_scale_unspecified(
            "calculate",
            RunResultOrigin::Derived,
            json!({"values":[{"name":"total","value":40,"display":"40"}]}),
        );
    }

    #[test]
    fn grid_value_without_scale_keeps_equal_digits() {
        let read = result(
            "dataset_query",
            RunResultOrigin::Derived,
            json!({
                "columns":{"value":{"unit":"USD millions"}}, "rows":[{"value":40}]
            }),
        );
        let cell = link("40");
        let printed =
            super::super::grid::read_value(&cell.text, crate::chat::grid::GridUnit::Amount)
                .unwrap();
        let check = check_printed(&cell, printed, &read, None, &RunResultRegistry::default());
        assert_eq!(check.status, NumberCheckStatus::Matched);
        assert_eq!(
            check.unstated_scale,
            Some(crate::domain::answer_checks::UnstatedScale::Answer)
        );
        assert_eq!(check.comparison_reason, None);
    }

    #[test]
    fn queried_cells_use_only_their_own_column_metadata() {
        for metadata in [
            json!({"unit":"억 원"}),
            json!({"axis_title":"매출 (억 원)"}),
            json!({"semantic_type":"KRW 100 million"}),
            json!({"label":"매출 (억 원)"}),
        ] {
            let source = result(
                "dataset_query",
                RunResultOrigin::Derived,
                json!({
                    "metadata": {"columns":{"revenue":metadata}}, "rows":[{"year":2024,"revenue":40,"adjustment":48}]
                }),
            );
            let compare = |text| {
                check_link(&link(text), &source, None, &RunResultRegistry::default()).unwrap()
            };
            let amount = compare("40억 원");
            assert_eq!(amount.status, NumberCheckStatus::Matched);
            assert_eq!(amount.unstated_scale, None);
            assert_eq!(amount.pointer.as_deref(), Some("/rows/0/revenue"));
            assert_eq!(
                compare("48억 원").unstated_scale,
                Some(crate::domain::answer_checks::UnstatedScale::Source)
            );
            assert_eq!(
                compare("40조 원").comparison_reason,
                Some(crate::domain::answer_checks::ComparisonReason::ScaleConflict)
            );
            assert_ne!(compare("40백만 달러").status, NumberCheckStatus::Matched);
        }
    }

    #[test]
    fn rate_changes_convert_every_printed_points_and_basis_points_notation() {
        use NumberCheckStatus::{NotFound, Rounded};
        let points = [
            "%p",
            "pp",
            "percentage points",
            "퍼센트포인트",
            "%포인트",
            "百分点",
            "パーセントポイント",
        ];
        let basis = [
            "bp",
            "bps",
            "basis points",
            "베이시스포인트",
            "基點",
            "ベーシスポイント",
        ];
        for unit in points {
            for source_unit in basis {
                let answer = format!("−2.7 {unit}");
                let source = format!("Operating margin −265\t{source_unit}\tAdjusted EBITDA");
                let read = page(&source);
                let evidence = evidence::project(&read);
                let check = |figure| {
                    check_link(
                        &link(figure),
                        &read,
                        Some(&evidence),
                        &RunResultRegistry::default(),
                    )
                    .unwrap()
                };
                let rounded = check(&answer);
                assert_eq!(rounded.status, Rounded, "{answer} / {source}: {rounded:?}");
                assert_eq!(
                    rounded.exact.as_deref(),
                    Some(
                        source
                            .strip_prefix("Operating margin ")
                            .unwrap()
                            .split("\tAdjusted")
                            .next()
                            .unwrap()
                    )
                );
                for wrong in ["−2.7%", "2.7 pp", "−265 pp", "−3.7 pp"] {
                    assert_eq!(check(wrong).status, NotFound, "{wrong} / {source}");
                }
                let read = page(&format!("Operating margin −2.65 {unit}"));
                let reverse = format!("−265 {source_unit}");
                let check = check_link(&link(&reverse), &read, None, &RunResultRegistry::default())
                    .unwrap();
                assert_eq!(check.status, Rounded, "{reverse} / {unit}: {check:?}");
            }
        }
        for source in [
            "Margin −2.65%",
            "Margin −265 bpadjusted",
            "Margin −265 bpsValue",
        ] {
            let read = page(source);
            assert_eq!(
                check_link(&link("−2.7pp"), &read, None, &RunResultRegistry::default())
                    .unwrap()
                    .status,
                NotFound,
                "{source}"
            );
        }
    }

    #[tokio::test]
    async fn spending_magnitudes_keep_the_stated_scale_currency_and_sign() {
        use NumberCheckStatus::{Matched, NotFound, Rounded};

        let row = "Capital expenditures – TTM (1)";
        let cases = [
            (
                row,
                "(15,407)",
                "USD",
                "설비투자는 직전 12개월",
                "$154억",
                Rounded,
            ),
            (row, "-15,407", "EUR", "TTM capex was", "€154억", Rounded),
            (row, "(150)", "JPY", "設備投資は", "¥1.5억", Matched),
            (
                row,
                "(15,407)",
                "USD",
                "Capital spending was",
                "$1.54백억",
                Rounded,
            ),
            (row, "(15,407)", "USD", "Capex was", "-$154억", Rounded),
            (row, "(15,407)", "USD", "Capex was", "₩154억", NotFound),
            (row, "(15,407)", "USD", "Capex was", "$154만", NotFound),
            (row, "(15,407)", "USD", "Capex was", "$154조", NotFound),
            (row, "(15,407)", "USD", "Capex was", "+$154억", NotFound),
            (
                row,
                "(15,407)",
                "USD",
                "Capex increased by",
                "$154억",
                NotFound,
            ),
            (row, "(15,407)", "USD", "Revenue was", "$154억", NotFound),
            (
                "Net cash flow",
                "(15,407)",
                "USD",
                "Capex was",
                "$154억",
                NotFound,
            ),
            (
                "Shares outstanding",
                "(15,407)",
                "USD",
                "Capex was",
                "$154억",
                NotFound,
            ),
            (row, "(15,407)", "USD", "Capex was", "$1,540,700만", Matched),
            (row, "(1,540,700)", "GBP", "Capex was", "£1.54조", Rounded),
            (
                row,
                "(1,540,700)",
                "USD",
                "Capex was",
                "$1조 5,407억",
                Matched,
            ),
            (
                row,
                "(1,540,701)",
                "USD",
                "Capex was",
                "$1조 5,407억",
                Rounded,
            ),
            (
                row,
                "(1,540,760)",
                "USD",
                "Capex was",
                "$1조 5,407억",
                NotFound,
            ),
            (
                row,
                "(1,540,700)",
                "USD",
                "Capex was",
                "$1조 5,407만",
                NotFound,
            ),
        ];
        for (row, figure, currency, context, answer, expected) in cases {
            let passage = format!(
                "| In millions of {currency} | 2Q-2026 | 3Q-2026 |\n| {row} | (9,528) | {figure} |"
            );
            let read = page(&passage);
            let evidence = evidence::project(&read);
            let capture = ToolCapture::default();
            capture
                .run_results
                .lock()
                .await
                .results
                .insert(read.result_ref.clone(), read);
            let id = &evidence.id;
            let checks = capture
                .number_checks(
                    &format!("{context} [{answer}](#evidence-{id})."),
                    &[evidence],
                )
                .await
                .checks;
            assert_eq!(checks.len(), 1, "{answer}");
            let check = &checks[0];
            assert_eq!(check.kind, NumberCheckKind::Passage);
            assert_eq!(check.status, expected, "{row} / {answer}: {check:?}");
            if expected != NotFound {
                assert!(check.unstated_scale.is_none(), "{check:?}");
                assert_eq!(
                    check.scale_conversion.is_some(),
                    expected == Matched,
                    "{check:?}"
                );
                let span = check.span.as_ref().unwrap();
                assert_eq!(&passage[span.start..span.end], figure);
            }
        }
    }

    #[test]
    fn a_ttm_sum_requires_a_calculation_when_the_passage_has_only_quarters() {
        let registry = RunResultRegistry::default();
        let quarters = page("| In millions of USD | Q4 | Q1 | Q2 | Q3 |\n| Capital expenditures | (2,393) | (2,493) | (5,789) | (4,732) |");
        let link = link("$154억");
        let mut printed = numbers::parse_printed(&link.text).unwrap();
        printed.line = Some(numbers::LineNature::Outflow);
        let check = check_printed(&link, printed, &quarters, None, &registry);
        assert_eq!(check.status, NumberCheckStatus::NotFound);

        let sum: i32 = [2393, 2493, 5789, 4732].into_iter().sum();
        let calculation = result(
            "calculate",
            RunResultOrigin::Derived,
            json!({
                "values":[{"name":"ttm","value":sum,"unit":"USD million","display":"15,407 USD million"}]
            }),
        );
        let check = check_printed(&link, printed, &calculation, None, &registry);
        assert_eq!(check.kind, NumberCheckKind::Calculated);
        assert_eq!(check.status, NumberCheckStatus::Rounded);
    }

    #[test]
    fn c007_distinguishes_an_unstated_scale_and_a_captured_heading() {
        use crate::domain::answer_checks::{ComparisonReason, UnstatedScale};
        let excerpt = "| Total | $245,122 |";
        let mut source = page(excerpt);
        let evidence = evidence::project(&source);
        let registry = RunResultRegistry::default();
        let answer = link("245,122 USD million");
        let unknown = check_link(&answer, &source, Some(&evidence), &registry).unwrap();
        assert_eq!(unknown.status, NumberCheckStatus::Matched);
        assert_eq!(unknown.unstated_scale, Some(UnstatedScale::Source));
        let prefix = "| (In millions, except percentages) | 2024 |\n| Revenue | |\n";
        source.payload["content"] = json!(format!("{prefix}{excerpt}"));
        let known = check_link(&answer, &source, Some(&evidence), &registry).unwrap();
        assert_eq!(known.status, NumberCheckStatus::Matched);
        assert_eq!(known.unstated_scale, None);
        assert_eq!(known.span, unknown.span);

        let scaled = page("Revenue: 245,122 USD million.");
        let receipt = evidence::project(&scaled);
        let check = check_link(&link("245,122"), &scaled, Some(&receipt), &registry).unwrap();
        assert_eq!(check.status, NumberCheckStatus::Matched);
        assert_eq!(check.unstated_scale, Some(UnstatedScale::Answer));
        let conflict = check_link(
            &link("245,122 USD billion"),
            &scaled,
            Some(&receipt),
            &registry,
        )
        .unwrap();
        assert_eq!(conflict.status, NumberCheckStatus::NotFound);
        assert_eq!(
            conflict.comparison_reason,
            Some(ComparisonReason::ScaleConflict)
        );
    }

    #[test]
    fn c007_adjacent_window_supplies_the_same_capture_heading() {
        let preceding = "| (In millions, except percentages) | 2024 |\n| Revenue | |\n";
        let text = "| Total | $245,122 |";
        let mut parent = page(preceding);
        parent.producer.runtime_id = "native-web".into();
        parent.payload["source_id"] = json!("one-filing");
        parent.payload["content_sha256"] = json!("same-capture");
        parent.payload["content_offset"] = json!(0);
        let mut current = parent.clone();
        current.result_ref = "result:selected".into();
        current.payload["content_offset"] = json!(preceding.len());
        current.payload["content"] = json!(text);
        current.upstream_result_refs.push(parent.result_ref.clone());
        let mut registry = RunResultRegistry::default();
        registry.results.insert(parent.result_ref.clone(), parent);
        let evidence = evidence::project(&current);
        let check = check_link(
            &link("245,122 USD million"),
            &current,
            Some(&evidence),
            &registry,
        )
        .unwrap();
        assert_eq!(check.status, NumberCheckStatus::Matched);
        assert!(check.unstated_scale.is_none());
        let span = check.span.unwrap();
        assert_eq!(&text[span.start..span.end], "$245,122");
    }

    #[tokio::test]
    async fn c007_revenue_table_uses_its_stated_caption_for_the_raw_sec_dollars() {
        let companies: Vec<Value> =
            serde_json::from_str(include_str!("../tests/fixtures/c007-revenue.json")).unwrap();
        let capture = ToolCapture::default();
        let mut answer = String::from("**Reported consolidated revenue (USD millions)**\n\n| Company | Fiscal 2023 | Fiscal 2024 | 2024 Form 10-K |\n|---|---:|---:|---|\n");
        for company in companies {
            let name = company["company"].as_str().unwrap();
            let content = serde_json::to_string(&company["facts"]).unwrap();
            // The follow-up reused the saved Apple and Microsoft documents.
            let mut source = if name == "Alphabet" {
                page(&content)
            } else {
                result(
                    "world_read",
                    RunResultOrigin::SavedContext,
                    json!({
                        "text": json!({"content":content}).to_string()
                    }),
                )
            };
            source.result_ref = format!("result:{name}");
            let id = evidence::evidence_id(&source.result_ref);
            let a = company["answer"][0].as_str().unwrap();
            let b = company["answer"][1].as_str().unwrap();
            answer.push_str(&format!(
                "| {name} | [{a}](#evidence-{id}) | [{b}](#evidence-{id}) | {name} filing |\n"
            ));
            capture
                .run_results
                .lock()
                .await
                .results
                .insert(source.result_ref.clone(), source);
        }
        let checks = capture.number_checks(&answer, &[]).await.checks;
        assert_eq!(checks.len(), 6);
        for check in checks {
            assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
            assert!(check.scale_conversion.is_some(), "{check:?}");
        }
    }

    #[tokio::test]
    async fn c007_answer_units_respect_table_scopes_and_raw_field_precision() {
        use NumberCheckStatus::{Matched, NotFound, Rounded};
        let cases: &[(&str, &[NumberCheckStatus])] = &[
            ("| Revenue (USD m) | Employees |\n|---|---|\n| [383,285](#ID) | [383,285](#ID) |", &[Matched, NotFound]),
            ("| Fiscal 2023 (USD m) | Change (%) |\n|---|---|\n| [383,285](#ID) | [383,285](#ID) |", &[Matched, NotFound]),
            ("| USD millions | Fiscal 2023 |\n|---|---|\n| Apple | [383,285](#ID) |", &[Matched]),
            ("| Year | Revenue (bn) |\n|---|---|\n| 2023 | [383](#ID) |", &[Rounded]),
            ("| Year | Revenue |\n|---|---|\n| 2023 | [383,285](#ID) |\n\n$ in millions", &[Matched]),
            ("| Metric | 2023 |\n|---|---|\n| Revenue (bn) | [383.3](#ID) |", &[Rounded]),
            ("매출 (억 원) [3,832.85](#ID).", &[Matched]),
            ("매출 (조 원) [0.383285](#ID).", &[Matched]),
            ("매출 (백만 달러) [383,285](#ID).", &[Matched]),
            ("Revenue (百万) [383,285](#ID).", &[Matched]),
            ("Revenue (億) [3,832.85](#ID).", &[Matched]),
            ("| 2023 |\n|---|\n| [383,285](#ID) |", &[NotFound]),
            ("We sold 2 million units. Revenue was [383,285](#ID).", &[NotFound]),
        ];
        for &(markdown, expected) in cases {
            let currency = if markdown.contains("원") {
                "KRW"
            } else {
                "USD"
            };
            let source = result(
                "observations",
                RunResultOrigin::AcquiredOriginal,
                json!({
                    "dataset_ref": {"dataset_id":"ds_revenue"},
                    "data": [{"unit":currency,"val":383285000000_i64}]
                }),
            );
            let id = evidence::evidence_id(&source.result_ref);
            let capture = ToolCapture::default();
            capture
                .run_results
                .lock()
                .await
                .results
                .insert(source.result_ref.clone(), source);
            let answer = markdown.replace("#ID", &format!("#evidence-{id}"));
            let checks = capture.number_checks(&answer, &[]).await.checks;
            let statuses: Vec<_> = checks.iter().map(|c| c.status).collect();
            assert_eq!(statuses, expected, "{markdown}: {checks:?}");
            if expected == [NotFound] {
                assert_eq!(
                    serde_json::to_value(&checks[0]).unwrap()["comparisonReason"],
                    "no_candidate"
                );
                assert!(checks[0].compared_value.is_none());
            }
        }
    }

    #[test]
    fn c002_tsmc_closing_price_and_decline_match_the_cited_passage() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/c002-tsmc-close.json")).unwrap();
        let passage = fixture["excerpt"].as_str().unwrap();
        let read = result(
            "web_fetch",
            RunResultOrigin::AcquiredOriginal,
            json!({"content":passage,"url":fixture["url"]}),
        );
        let evidence: ChatEvidenceRef = serde_json::from_value(json!({
            "id":"ev","title":"TSMC","kind":"original","tool_name":"web_fetch",
            "retrieved_at":"2026-11-21T13:45:00Z","excerpt":passage,
            "excerpt_truncated":false,"content_sha256":"a".repeat(64),"warnings":[]
        }))
        .unwrap();
        let links = evidence_links(fixture["answer"].as_str().unwrap());
        assert_eq!(links.len(), 2);
        for (link, digits) in links.iter().zip(["1,385", "4.81%"]) {
            for excerpt in [Some(&evidence), None] {
                let check =
                    check_link(link, &read, excerpt, &RunResultRegistry::default()).unwrap();
                assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
                assert!(check.comparison_reason.is_none());
                let located = match (check.span, check.context.as_ref()) {
                    (Some(span), _) => &passage[span.start..span.end],
                    (_, Some(ctx)) => &ctx.text[ctx.start..ctx.end],
                    _ => panic!("missing evidence location"),
                };
                assert_eq!(located.trim_end_matches('元'), digits);
            }
        }
        let opposite = check_link(
            &link("+4.81%"),
            &read,
            Some(&evidence),
            &RunResultRegistry::default(),
        )
        .unwrap();
        assert_eq!(opposite.status, NumberCheckStatus::NotFound);
        assert_eq!(
            serde_json::to_value(&opposite).unwrap()["comparisonReason"],
            "sign_conflict"
        );
        assert_eq!(opposite.compared_value.as_deref(), Some("4.81%"));
    }

    /// rc2 RP-002, both trials: `−9%` and `-9%` cite "판매량이 2분기보다 약 9%
    /// 줄었고"; the article states the sign in the word after the number.
    #[test]
    fn rc2_rp002_a_signed_change_matches_a_fall_its_passage_states_in_words() {
        let article = page(EARNINGS_ARTICLE);
        let evidence: ChatEvidenceRef = serde_json::from_value(json!({
            "id":"ev", "title":"한빛화학 3분기", "kind":"original", "tool_name":"web_fetch",
            "retrieved_at":"2026-11-19T18:14:13Z", "excerpt": EARNINGS_ARTICLE,
            "excerpt_truncated":false, "content_sha256":"a".repeat(64), "warnings":[]
        }))
        .unwrap();
        let registry = RunResultRegistry::default();
        for excerpt in [Some(&evidence), None] {
            let check = |text: &str| {
                check_link(&link(text), &article, excerpt, &registry)
                    .unwrap()
                    .status
            };
            for (text, status) in [
                ("−9%", NumberCheckStatus::Matched),
                ("-9%", NumberCheckStatus::Matched),
                // An unsigned figure still matches; its own words state the fall.
                ("9%", NumberCheckStatus::Matched),
                ("14억원", NumberCheckStatus::Matched),
                // The opposite sign, or other digits, do not.
                ("+9%", NumberCheckStatus::NotFound),
                ("−8%", NumberCheckStatus::NotFound),
                // A particle or word between states nothing: `52억원으로 … 줄었다`,
                // `248달러보다 낮아졌다`, `90% 이상으로`, `14억원이 … 반영됐다`.
                ("−52억원", NumberCheckStatus::NotFound),
                ("−248달러", NumberCheckStatus::NotFound),
                ("−90%", NumberCheckStatus::NotFound),
                ("−14억원", NumberCheckStatus::NotFound),
            ] {
                assert_eq!(
                    check(text),
                    status,
                    "{text} with excerpt {}",
                    excerpt.is_some()
                );
            }
            let matched = check_link(&link("−9%"), &article, excerpt, &registry).unwrap();
            let located = match (matched.span, matched.context) {
                (Some(span), None) => EARNINGS_ARTICLE[span.start..span.end].to_owned(),
                (None, Some(context)) => context.text[context.start..context.end].to_owned(),
                other => panic!("{other:?}"),
            };
            assert_eq!(located, "9%");
        }
        // A word of increase leaves the number a rise: `−9%` is not found.
        for (content, rise, fall) in [
            (
                EARNINGS_ARTICLE.replace("9% 줄었고", "9% 늘었고"),
                true,
                false,
            ),
            (
                EARNINGS_ARTICLE.replace("9% 줄었고", "9%감소했고"),
                false,
                true,
            ),
            (
                "Unit sales were 9% lower than in the second quarter.".to_owned(),
                false,
                true,
            ),
            (
                "Sales posted a 9% decline in the quarter.".to_owned(),
                false,
                true,
            ),
            (
                "Unit sales were 9% higher than in the second quarter.".to_owned(),
                true,
                false,
            ),
            // A line break ends the number's words.
            ("Unit sales: 9%\nlower costs".to_owned(), true, false),
        ] {
            let source = page(&content);
            let check = |text: &str| {
                check_link(&link(text), &source, None, &registry)
                    .unwrap()
                    .status
            };
            let found = |yes: bool| {
                if yes {
                    NumberCheckStatus::Matched
                } else {
                    NumberCheckStatus::NotFound
                }
            };
            assert_eq!(check("+9%"), found(rise), "+9% in {content}");
            assert_eq!(check("−9%"), found(fall), "−9% in {content}");
            assert_eq!(check("9%"), NumberCheckStatus::Matched, "9% in {content}");
        }
    }

    #[test]
    fn conversion_currency_basis_is_serialized_in_the_popover_input() {
        let payload = json!({"operation":"convert",
            "inputs":[{"name":"amount","display":"3,930","currency_basis":"declared"},
                {"name":"rate","display":"1,334.87"}]});
        let detail = calc_detail(&payload, &RunResultRegistry::default());
        let stored = serde_json::to_value(&detail).unwrap();
        assert_eq!(stored["inputs"][0]["currency_basis"], "declared");
        assert!(stored["inputs"][1].get("currency_basis").is_none());
        assert_eq!(
            serde_json::from_value::<NumberCheckCalc>(stored).unwrap(),
            detail
        );
    }

    /// The retained FY 2025 passage the v0.1.4 answer quoted for Tesla's 2022 revenue.
    async fn retained_tesla_passage(capture: &ToolCapture) -> ChatEvidenceRef {
        let content = "Annual financial summary (unaudited, in millions)\nTotal revenues 53,823 81,462 96,773 97,690 94,827";
        let mut source = result(
            "world_read",
            RunResultOrigin::SavedContext,
            json!({"text": json!({"content": content}).to_string()}),
        );
        source.result_ref = "result:tesla-fy2025".into();
        let evidence = evidence::project(&source);
        capture
            .run_results
            .lock()
            .await
            .results
            .insert(source.result_ref.clone(), source);
        evidence
    }

    /// `id` with its last `count` characters replaced by other hex digits.
    fn miscopied(id: &str, count: usize) -> String {
        let (head, tail) = id.split_at(id.len() - count);
        let swapped: String = tail
            .chars()
            .map(|c| if c == '0' { '1' } else { '0' })
            .collect();
        format!("{head}{swapped}")
    }

    #[test]
    fn only_one_retained_id_within_two_edits_is_a_repair_candidate() {
        let retained = "ev_a736684a94e3c46462331372b53d709b".to_owned();
        let other = "ev_0123456789abcdef0123456789abcdef".to_owned();
        let written = "ev_a736684a94e3c46462331372b53d709d";
        assert_eq!(near_retained(written, [&retained, &other]), Some(&retained));
        // Two characters, or a dropped and an added one, are still near.
        assert!(near_miss("ev_a736684a94e3c46462331372b53d70dd", &retained));
        assert!(near_miss("ev_a736684a94e3c46462331372b53d709", &retained));
        assert!(near_miss("ev_a736684a94e3c46462331372b53d709bb", &retained));
        // Three are not.
        assert!(!near_miss("ev_a736684a94e3c46462331372b53d7ddd", &retained));
        assert_eq!(
            near_retained("ev_a736684a94e3c46462331372b53d7ddd", [&retained]),
            None
        );
        // Two near candidates make the written id ambiguous.
        let twin = "ev_a736684a94e3c46462331372b53d709f".to_owned();
        assert_eq!(near_retained(written, [&retained, &twin]), None);
        assert_eq!(near_retained(written, []), None);
    }

    #[tokio::test]
    async fn a_miscopied_link_to_this_replys_passage_is_rebound_when_its_number_holds() {
        let capture = ToolCapture::default();
        let evidence = retained_tesla_passage(&capture).await;
        for count in [1, 2] {
            let written = miscopied(&evidence.id, count);
            let answer =
                format!("2022 Total revenues were [81,462백만 달러](#evidence-{written}).");
            let checked = capture
                .number_checks(&answer, std::slice::from_ref(&evidence))
                .await;
            assert_eq!(
                checked.content,
                format!(
                    "2022 Total revenues were [81,462백만 달러](#evidence-{}).",
                    evidence.id
                )
            );
            let [check] = checked.checks.as_slice() else {
                panic!("{:?}", checked.checks)
            };
            assert_eq!(check.status, NumberCheckStatus::Matched, "{check:?}");
            assert_eq!(check.evidence_id, evidence.id);
            assert_eq!(check.repaired_from.as_deref(), Some(written.as_str()));
            assert!(crate::domain::answer_checks::validate_number_checks(&checked.checks).is_ok());
        }
    }

    #[tokio::test]
    async fn links_that_cannot_be_rebound_are_stored_unlinked_and_left_as_written() {
        let capture = ToolCapture::default();
        let evidence = retained_tesla_passage(&capture).await;
        let three = miscopied(&evidence.id, 3);
        let one = miscopied(&evidence.id, 1);
        let unrelated = "ev_0123456789abcdef0123456789abcdef";
        // Three edits away; one edit away but the number is not in that passage;
        // a reference-style link, whose target cannot be rebound in place; another reply's id.
        let answer = format!(
            "[81,462](#evidence-{three}) and [99,999](#evidence-{one}) and [81,462][r] and [96,773](#evidence-{unrelated}). [Tesla](#evidence-{unrelated})\n\n[r]: #evidence-{one}\n"
        );
        let checked = capture
            .number_checks(&answer, std::slice::from_ref(&evidence))
            .await;
        assert_eq!(checked.content, answer);
        let statuses: Vec<_> = checked
            .checks
            .iter()
            .map(|check| (check.link_index, check.status, check.evidence_id.as_str()))
            .collect();
        assert_eq!(
            statuses,
            [
                (0, NumberCheckStatus::Unlinked, three.as_str()),
                (1, NumberCheckStatus::Unlinked, one.as_str()),
                (2, NumberCheckStatus::Unlinked, one.as_str()),
                (3, NumberCheckStatus::Unlinked, unrelated),
            ]
        );
        assert!(checked
            .checks
            .iter()
            .all(|check| check.repaired_from.is_none()));
        // The stored form the renderer reads.
        assert_eq!(
            serde_json::to_value(&checked.checks[0]).unwrap()["status"],
            "unlinked"
        );
        // A link to this reply's evidence is checked as before.
        let direct = format!("[81,462](#evidence-{})", evidence.id);
        let checks = capture
            .number_checks(&direct, std::slice::from_ref(&evidence))
            .await
            .checks;
        assert_eq!(checks[0].status, NumberCheckStatus::Matched);
        assert!(checks[0].repaired_from.is_none());
    }
}
