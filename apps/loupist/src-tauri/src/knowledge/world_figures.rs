//! Structured figures (design 9.8). After relation resolution a chunk's new
//! facts that state a figure are described by one batched model call each 20
//! facts: metric, period, basis, scope and the amount. The host keeps a
//! structure only when its amount is one the figure check's reader
//! ([`super::numbers::stated_figures`]) reads in the proposition, with the
//! same unit kind and currency, and its period end is a date. Labels are
//! stored as stated: no metric is renamed or translated and no fiscal
//! calendar is inferred. A kept structure is the claim's host qualifier
//! [`FIGURE`], a JSON object; a claim without one is unstructured.

mod period;

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::model::{BindingRole, ClaimStatus, EvidenceFigure, GraphClaim, SUPERSEDED_BY_CLAIM};
use super::numbers::{self, Unit};
use super::{WorldSnapshotBody, WorldSourceTarget};
use crate::domain::CalcInputUnitKind;

/// The reserved host qualifier holding a claim's structured figure.
pub const FIGURE: &str = "figure";
pub(super) const FIGURE_QUALIFIER_MAX_BYTES: usize = 2_000;
/// Facts one figure call describes.
pub(crate) const MAX_FACTS_PER_CALL: usize = 20;
/// The longest metric or period label kept, in characters.
pub(crate) const MAX_LABEL_CHARS: usize = 80;

macro_rules! named_enum {
    ($(#[$meta:meta])* $name:ident as $wire:literal { $($variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[cfg_attr(test, derive(ts_rs::TS), ts(rename = $wire))]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }

        impl $name {
            pub(crate) const NAMES: &'static [&'static str] = &[$($text),+];

            /// Its name in a row key.
            #[allow(dead_code, reason = "a period kind is no part of a row key")]
            fn key(self) -> &'static str {
                match self {
                    $(Self::$variant => $text),+
                }
            }
        }
    };
}

named_enum!(
    /// How the Source frames the period a figure covers.
    PeriodKind as "FigurePeriodKind" {
        FiscalYear = "fiscal_year",
        Half = "half",
        Quarter = "quarter",
        Month = "month",
        Point = "point",
        Range = "range",
        Unknown = "unknown",
    }
);

named_enum!(
    /// Whether a figure is reported, or the company's or others' expectation.
    Basis as "FigureBasis" {
        Actual = "actual",
        Forecast = "forecast",
        Guidance = "guidance",
        Estimate = "estimate",
        Unknown = "unknown",
    }
);

named_enum!(
    /// The reporting entity a figure covers.
    Scope as "FigureScope" {
        Consolidated = "consolidated",
        Separate = "separate",
        Unknown = "unknown",
    }
);

named_enum!(
    /// What a figure measures, as the reader reads it: an amount in a
    /// currency, a count with a scale word, a percentage, points or basis
    /// points.
    FigureUnit as "FigureUnit" {
        Amount = "amount",
        Count = "count",
        Percent = "percent",
        Points = "points",
        BasisPoints = "basis_points",
    }
);

/// One row of the figure stage's reply, read but not yet checked by the host.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct FigureProposal {
    pub index: usize,
    pub metric: String,
    pub period: String,
    pub period_kind: PeriodKind,
    pub period_end: Option<String>,
    pub basis: Basis,
    pub scope: Scope,
    pub value: f64,
    pub scale: f64,
    pub unit: FigureUnit,
    pub currency: Option<String>,
}

/// A kept structure, as the [`FIGURE`] qualifier stores it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Figure {
    /// As stated, in the Source's language.
    pub metric: String,
    /// As stated, in the Source's language.
    pub period: String,
    pub period_kind: PeriodKind,
    /// `YYYY`, `YYYY-MM` or `YYYY-MM-DD` at the Source's precision.
    pub period_end: Option<String>,
    pub basis: Basis,
    pub scope: Scope,
    /// Decimal digits as the reader reads them in the proposition.
    pub value: String,
    /// The multiplier `value` is stated in, a power of ten (`1e8` for 億).
    pub scale: f64,
    pub unit: FigureUnit,
    /// An ISO 4217 code, for an amount.
    pub currency: Option<String>,
}

impl Figure {
    /// The qualifier value.
    pub(crate) fn to_qualifier(&self) -> String {
        serde_json::to_string(self).expect("a figure serializes")
    }

    /// A stored qualifier value; `None` when it does not read.
    pub(crate) fn from_qualifier(value: &str) -> Option<Self> {
        serde_json::from_str(value).ok()
    }

    /// The power of ten [`Self::scale`] is.
    pub(crate) fn scale_exponent(&self) -> i32 {
        exponent(self.scale).unwrap_or(0)
    }
}

/// A proposition the figure stage describes: it states a material amount as
/// the figure check reads one.
pub(crate) fn states_figure(proposition: &str) -> bool {
    !numbers::stated_figures(proposition).0.is_empty()
}

fn exponent(scale: f64) -> Option<i32> {
    if !(scale.is_finite() && scale > 0.0) {
        return None;
    }
    let exponent = scale.log10().round();
    ((-6.0..=15.0).contains(&exponent) && same(10f64.powi(exponent as i32), scale))
        .then_some(exponent as i32)
}

fn same(left: f64, right: f64) -> bool {
    (left - right).abs() <= 1e-9 * left.abs().max(right.abs()).max(1e-12)
}

fn fold(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// A trimmed label of at most [`MAX_LABEL_CHARS`] characters.
fn label(text: &str) -> Option<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty() && text.chars().count() <= MAX_LABEL_CHARS).then_some(text)
}

/// A date at year, month or day precision.
pub(crate) fn period_end_parses(value: &str) -> bool {
    let digits =
        |part: &str, len: usize| part.len() == len && part.bytes().all(|b| b.is_ascii_digit());
    let parts: Vec<&str> = value.split('-').collect();
    match parts.as_slice() {
        [year] => digits(year, 4),
        [year, month] => {
            digits(year, 4) && digits(month, 2) && (1..=12).contains(&month.parse().unwrap_or(0))
        }
        [year, month, day] => {
            digits(year, 4)
                && digits(month, 2)
                && digits(day, 2)
                && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
        }
        _ => false,
    }
}

/// The unit kind the reader gives a figure.
fn unit_of(printed: &numbers::Printed) -> Option<(FigureUnit, f64)> {
    Some(match printed.unit {
        Unit::Amount(scale) if printed.currency.is_some() => (FigureUnit::Amount, scale),
        Unit::Amount(scale) => (FigureUnit::Count, scale),
        Unit::Percent => (FigureUnit::Percent, 1.0),
        Unit::Points => (FigureUnit::Points, 1.0),
        Unit::BasisPoints => (FigureUnit::BasisPoints, 1.0),
        Unit::Plain | Unit::Raw | Unit::Multiple => return None,
    })
}

/// The currency a structure stores for a figure the reader read in
/// `read`: an ISO code equal to the reader's, or one a symbol the reader read
/// admits (`$` and USD). Pence are pounds at a scale of 10^-2, so the model's
/// `GBX` is GBP at a hundredth. `None` when they disagree.
fn currency_of(
    read: Option<numbers::Currency>,
    stated: Option<&str>,
) -> Option<(Option<String>, f64)> {
    let stated = stated
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .map(str::to_ascii_uppercase);
    let (code, minor) = match stated.as_deref() {
        Some("GBX" | "GBP PENCE") => (Some("GBP".to_owned()), 0.01),
        _ => (stated, 1.0),
    };
    match (read, code) {
        (None, None) => Some((None, 1.0)),
        (Some(read), Some(code)) => {
            let code = crate::finance_data::fx::CURRENCY_CODES
                .iter()
                .copied()
                .find(|known| *known == code)?;
            let agrees = read == code
                || (!is_code(read) && numbers::currencies_agree(Some(read), Some(code)));
            agrees.then(|| (Some(code.to_owned()), minor))
        }
        _ => None,
    }
}

fn is_code(text: &str) -> bool {
    text.len() == 3 && text.bytes().all(|byte| byte.is_ascii_uppercase())
}

fn digits(value: f64, precision: f64) -> String {
    let decimals = if precision > 0.0 {
        (0.5 / precision).log10().round().clamp(0.0, 12.0) as usize
    } else {
        0
    };
    format!("{value:.decimals$}")
}

/// What the host keeps of a proposed structure for the fact `proposition`
/// extracted from `passage`: the structure with the amount as the reader
/// reads it, or `None` when any part does not agree.
pub(crate) fn keep(proposition: &str, passage: &str, proposal: &FigureProposal) -> Option<Figure> {
    let metric = label(&proposal.metric)?;
    let period = label(&proposal.period)?;
    // As stated: the label is printed in the fact or in its passage.
    let folded = fold(&metric);
    if !fold(proposition).contains(&folded) && !fold(passage).contains(&folded) {
        return None;
    }
    let period_end = match proposal.period_end.as_deref().map(str::trim) {
        None => None,
        Some(value) if period_end_parses(value) => Some(value.to_owned()),
        Some(_) => return None,
    };
    let witness = period::find(
        passage,
        proposition,
        &metric,
        &period,
        proposal.period_kind,
        period_end.as_deref(),
    );
    let (period, period_end) = match witness {
        Some(witness) => (
            label(witness.label).unwrap_or(period),
            Some(witness.end.format("%Y-%m-%d").to_string()),
        ),
        None => (period, period_end),
    };
    let (stated, _) = numbers::stated_figures(proposition);
    stated
        .iter()
        .filter(|figure| figure.sure)
        .find_map(|figure| {
            let (unit, scale) = unit_of(&figure.printed)?;
            if unit != proposal.unit {
                return None;
            }
            let (currency, minor) =
                currency_of(figure.printed.currency, proposal.currency.as_deref())?;
            if !same(
                proposal.value * proposal.scale * minor,
                figure.printed.value * scale,
            ) {
                return None;
            }
            exponent(scale)?;
            let kept = Figure {
                metric: metric.clone(),
                period: period.clone(),
                period_kind: proposal.period_kind,
                period_end: period_end.clone(),
                basis: proposal.basis,
                scope: proposal.scope,
                value: digits(figure.printed.value, figure.printed.precision),
                scale,
                unit,
                currency,
            };
            (kept.to_qualifier().len() <= FIGURE_QUALIFIER_MAX_BYTES).then_some(kept)
        })
}

// --- Reads ----------------------------------------------------------------------

/// `knowledge_entity_figures`: one entity's figures, by its World node or by
/// an asset page, as World stood at the end of `asOf` (the World query's
/// date) or now.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityFiguresRequest {
    pub loupist_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub node_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub asset_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub as_of: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EntityFigures {
    /// The cutoff the projection read at, or null for the current World.
    pub as_of: Option<String>,
    pub rows: Vec<FigureRow>,
}

/// One metric: every cell shares its folded label, unit kind, currency,
/// scope and basis. Two spellings of one metric are two rows.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FigureRow {
    pub key: String,
    /// The label as stated by the row's first cell.
    pub metric: String,
    pub unit_kind: CalcInputUnitKind,
    /// A unit the host cannot place; the host places every unit it keeps.
    pub unit: Option<String>,
    pub currency: Option<String>,
    pub scope: Scope,
    pub basis: Basis,
    /// In `periodEnd` order; a cell with no period end comes last.
    pub cells: Vec<FigureCell>,
}

/// Whether the support the cell cites printed its figures in its passage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FigureCellCheck {
    Found,
    NotFound,
    /// No support stored a check: a figure of the fact did not read one way.
    Unchecked,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FigureCell {
    pub claim_id: String,
    /// Decimal digits as the Source states them.
    pub value: String,
    /// The power of ten `value` is stated in.
    pub scale: i32,
    pub period: String,
    pub period_kind: PeriodKind,
    pub period_end: Option<String>,
    pub passage: Option<WorldSourceTarget>,
    /// Present when the claim has ended as World knows it.
    pub ended: Option<FigureEnded>,
    pub figure_check: FigureCellCheck,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FigureEnded {
    /// The claim that ended it, when World names one.
    pub replaced_by: Option<FigureReplacement>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FigureReplacement {
    pub claim_id: String,
    /// Its structured figure, or the one figure with a known unit in its proposition.
    pub value: Option<String>,
    pub scale: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub unit_kind: Option<CalcInputUnitKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub currency: Option<String>,
}

fn unit_kind(unit: FigureUnit) -> CalcInputUnitKind {
    match unit {
        FigureUnit::Amount => CalcInputUnitKind::Amount,
        FigureUnit::Count => CalcInputUnitKind::Number,
        FigureUnit::Percent => CalcInputUnitKind::Percent,
        FigureUnit::Points => CalcInputUnitKind::Points,
        FigureUnit::BasisPoints => CalcInputUnitKind::BasisPoints,
    }
}

fn structured(claim: &GraphClaim) -> Option<Figure> {
    claim.qualifier(FIGURE).and_then(Figure::from_qualifier)
}

/// Structure is extracted with a new fact. Subsequent witnesses support the
/// claim, but did not supply its metric or period wording.
pub(super) fn figure_origin(claim: &GraphClaim) -> Option<&super::model::EvidenceBinding> {
    let mut origins = claim
        .evidence
        .iter()
        .filter(|binding| binding.role == BindingRole::ExtractedFrom);
    let first = origins.next()?;
    origins
        .all(|binding| binding.span_id == first.span_id)
        .then_some(first)
}

/// Never transfer a checked label to a different passage when evidence is cut.
pub(crate) fn retain_figure_origin(claim: &mut GraphClaim, keep: impl Fn(&str) -> bool) -> bool {
    if claim.qualifier(FIGURE).is_some()
        && !figure_origin(claim).is_some_and(|origin| keep(&origin.span_id))
    {
        claim.qualifiers.retain(|item| item.key != FIGURE);
        return false;
    }
    true
}

/// The structured claims about `node_id` World holds, withdrawn ones aside.
fn about<'a>(
    body: &'a WorldSnapshotBody,
    node_id: &'a str,
) -> impl Iterator<Item = (&'a GraphClaim, Figure)> {
    body.claims.iter().filter_map(move |claim| {
        (claim.status != ClaimStatus::Withdrawn
            && claim.endpoints.iter().any(|end| end.node_id == node_id))
        .then(|| structured(claim).map(|figure| (claim, figure)))
        .flatten()
    })
}

fn supports(claim: &GraphClaim) -> impl Iterator<Item = &super::model::EvidenceBinding> {
    claim.evidence.iter().filter(|binding| {
        matches!(
            binding.role,
            BindingRole::ExtractedFrom | BindingRole::Supports
        )
    })
}

/// The spans [`entity_figures`] can cite, for the caller to resolve to Sources.
pub(crate) fn cited_spans(body: &WorldSnapshotBody, node_id: &str) -> Vec<String> {
    about(body, node_id)
        .flat_map(|(claim, _)| supports(claim).map(|binding| binding.span_id.clone()))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn replacement(body: &WorldSnapshotBody, claim: &GraphClaim) -> Option<FigureReplacement> {
    let id = claim.qualifier(SUPERSEDED_BY_CLAIM)?;
    let by = body
        .claims
        .iter()
        .find(|other| other.id == id && other.status != ClaimStatus::Withdrawn)?;
    let mut replacement = FigureReplacement {
        claim_id: by.id.clone(),
        value: None,
        scale: None,
        unit_kind: None,
        currency: None,
    };
    if let Some(figure) = structured(by) {
        replacement.scale = Some(figure.scale_exponent());
        replacement.value = Some(figure.value);
        replacement.unit_kind = Some(unit_kind(figure.unit));
        replacement.currency = figure.currency;
    } else if let Some((printed, unit, scale)) = replacement_printed(&by.proposition) {
        replacement.scale = Some(scale);
        replacement.value = Some(digits(printed.value, printed.precision));
        replacement.unit_kind = Some(unit_kind(unit));
        replacement.currency = printed.currency.map(str::to_owned);
    }
    Some(replacement)
}

fn replacement_printed(proposition: &str) -> Option<(numbers::Printed, FigureUnit, i32)> {
    let (figures, mixed) = numbers::stated_figures(proposition);
    let ([figure], false) = (figures.as_slice(), mixed) else {
        return None;
    };
    let printed = &figure.printed;
    let (unit, scale) = unit_of(printed)?;
    // A bare multiplier could be a count or an amount. Shared symbols
    // such as "$" do not establish a reporting currency.
    if !figure.sure
        || unit == FigureUnit::Count
        || (unit == FigureUnit::Amount && !printed.currency.is_some_and(is_code))
    {
        return None;
    }
    Some((*printed, unit, exponent(scale)?))
}

fn cell_check(check: Option<EvidenceFigure>) -> FigureCellCheck {
    match check {
        Some(EvidenceFigure::Matched | EvidenceFigure::Rounded) => FigureCellCheck::Found,
        Some(EvidenceFigure::NotFound) => FigureCellCheck::NotFound,
        None => FigureCellCheck::Unchecked,
    }
}

/// The figures World holds about `node_id`, grouped as design 9.8 says.
/// `body` is the World a read sees, already through the cutoff projection
/// for a read as of a date; `sources` resolves cited spans.
pub(crate) fn entity_figures(
    body: &WorldSnapshotBody,
    node_id: &str,
    sources: &BTreeMap<String, WorldSourceTarget>,
    as_of: Option<String>,
) -> EntityFigures {
    let mut rows: BTreeMap<String, FigureRow> = BTreeMap::new();
    for (claim, figure) in about(body, node_id) {
        let key = [
            fold(&figure.metric),
            figure.unit.key().to_owned(),
            figure.currency.clone().unwrap_or_default(),
            figure.scope.key().to_owned(),
            figure.basis.key().to_owned(),
        ]
        .join("|");
        // Prefer the passage that supplied the wording. A legacy figure
        // can still cite a live supporting passage when its origin is unknown.
        let origin = figure_origin(claim);
        let binding = origin
            .filter(|binding| sources.contains_key(&binding.span_id))
            .or_else(|| supports(claim).find(|binding| sources.contains_key(&binding.span_id)));
        let cell = FigureCell {
            claim_id: claim.id.clone(),
            value: figure.value.clone(),
            scale: figure.scale_exponent(),
            period: figure.period.clone(),
            period_kind: figure.period_kind,
            period_end: figure.period_end.clone(),
            passage: binding
                .and_then(|binding| sources.get(&binding.span_id))
                .cloned(),
            ended: claim.invalid_at.is_some().then(|| FigureEnded {
                replaced_by: replacement(body, claim),
            }),
            figure_check: cell_check(binding.or(origin).and_then(|binding| binding.figure_check)),
        };
        rows.entry(key.clone())
            .or_insert_with(|| FigureRow {
                key,
                metric: figure.metric.clone(),
                unit_kind: unit_kind(figure.unit),
                unit: None,
                currency: figure.currency.clone(),
                scope: figure.scope,
                basis: figure.basis,
                cells: Vec::new(),
            })
            .cells
            .push(cell);
    }
    let mut rows: Vec<FigureRow> = rows.into_values().collect();
    for row in &mut rows {
        row.cells.sort_by(|left, right| {
            (
                left.period_end.is_none(),
                &left.period_end,
                &left.period,
                &left.claim_id,
            )
                .cmp(&(
                    right.period_end.is_none(),
                    &right.period_end,
                    &right.period,
                    &right.claim_id,
                ))
        });
        row.metric = row.cells.first().map_or(row.metric.clone(), |cell| {
            about(body, node_id)
                .find(|(claim, _)| claim.id == cell.claim_id)
                .map_or(row.metric.clone(), |(_, figure)| figure.metric)
        });
    }
    EntityFigures { as_of, rows }
}

#[cfg(test)]
mod tests;
