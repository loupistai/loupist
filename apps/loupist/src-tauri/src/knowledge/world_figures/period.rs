//! Source wording that establishes a period end without a fiscal assumption.

use std::sync::LazyLock;

use chrono::{Datelike, NaiveDate};
use regex::{Captures, Regex};

use super::PeriodKind;

const MONTH: &str = r"january|januar|february|februar|march|märz|april|may|mai|june|juni|july|juli|august|september|october|oktober|november|december|dezember";
const LINK: &str = r"\s*(?:bis|to|through|until|[–—])\s*";

static DAY_FIRST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)\b(?P<d1>[0-9]{{1,2}})\.?\s+(?P<m1>{MONTH})(?:\s+(?P<y1>[0-9]{{4}}))?{LINK}(?P<d2>[0-9]{{1,2}})\.?\s+(?P<m2>{MONTH})\s+(?P<y2>[0-9]{{4}})\b"
    ))
    .expect("named day-first period range")
});
static MONTH_FIRST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)\b(?P<m1>{MONTH})\s+(?P<d1>[0-9]{{1,2}})(?:,?\s+(?P<y1>[0-9]{{4}}))?{LINK}(?P<m2>{MONTH})\s+(?P<d2>[0-9]{{1,2}}),?\s+(?P<y2>[0-9]{{4}})\b"
    ))
    .expect("named month-first period range")
});
static ISO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b([0-9]{4}-[0-9]{2}-[0-9]{2})\s*(?:bis|to|through|until|[–—])\s*([0-9]{4}-[0-9]{2}-[0-9]{2})\b")
        .expect("ISO period range")
});
static JAPANESE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([0-9]{4})年\s*([0-9]{1,2})月\s*([0-9]{1,2})日\s*から\s*([0-9]{4})年\s*([0-9]{1,2})月\s*([0-9]{1,2})日(?:まで)?")
        .expect("Japanese period range")
});
static HALF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(first|second|erst(?:e|en|es)|zweit(?:e|en|es))\s+(?:half(?:\s+of(?:\s+(?:the\s+)?calendar\s+year)?)?|halbjahr)\s+([0-9]{4})\b")
        .expect("ordinary calendar half")
});
static QUARTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:calendar\s+q([1-4])\s+([0-9]{4})|(first|second|third|fourth)\s+quarter\s+of\s+(?:the\s+)?calendar\s+year\s+([0-9]{4}))\b")
        .expect("explicit calendar quarter")
});
static YEAR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:calendar\s+year|kalenderjahr)\s+([0-9]{4})\b")
        .expect("explicit calendar year")
});
// These labels can be fiscal. They flag mixed period kinds in proposals
// without supplying calendar end dates on their own.
static QUARTER_LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bq[1-4]\s+[0-9]{4}\b").expect("quarter label"));
static FULL_YEAR_LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bfull\s+year\s+[0-9]{4}\b").expect("full year label"));
static YEARS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[0-9]{4}").expect("four-digit calendar year"));

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Witness<'a> {
    pub(super) label: &'a str,
    pub(super) end: NaiveDate,
    start: Option<NaiveDate>,
}

fn month(word: &str) -> Option<u32> {
    match word.to_lowercase().as_str() {
        "january" | "januar" => Some(1),
        "february" | "februar" => Some(2),
        "march" | "märz" => Some(3),
        "april" => Some(4),
        "may" | "mai" => Some(5),
        "june" | "juni" => Some(6),
        "july" | "juli" => Some(7),
        "august" => Some(8),
        "september" => Some(9),
        "october" | "oktober" => Some(10),
        "november" => Some(11),
        "december" | "dezember" => Some(12),
        _ => None,
    }
}

fn named_range(c: &Captures<'_>) -> Option<(NaiveDate, NaiveDate)> {
    let year: i32 = c.name("y2")?.as_str().parse().ok()?;
    let first_year = c
        .name("y1")
        .map_or(Some(year), |m| m.as_str().parse().ok())?;
    Some((
        NaiveDate::from_ymd_opt(
            first_year,
            month(c.name("m1")?.as_str())?,
            c.name("d1")?.as_str().parse().ok()?,
        )?,
        NaiveDate::from_ymd_opt(
            year,
            month(c.name("m2")?.as_str())?,
            c.name("d2")?.as_str().parse().ok()?,
        )?,
    ))
}

fn japanese_range(c: &Captures<'_>) -> Option<(NaiveDate, NaiveDate)> {
    let date = |index| {
        NaiveDate::from_ymd_opt(
            c.get(index)?.as_str().parse().ok()?,
            c.get(index + 1)?.as_str().parse().ok()?,
            c.get(index + 2)?.as_str().parse().ok()?,
        )
    };
    Some((date(1)?, date(4)?))
}

fn named_end(c: &Captures<'_>, kind: PeriodKind) -> Option<NaiveDate> {
    let num = |idx| c.get(idx)?.as_str().parse::<i32>().ok();
    match kind {
        PeriodKind::Half => {
            let first = matches!(
                c.get(1)?.as_str().to_lowercase().as_str(),
                "first" | "erste" | "ersten" | "erstes"
            );
            let (month, day) = if first { (6, 30) } else { (12, 31) };
            NaiveDate::from_ymd_opt(num(2)?, month, day)
        }
        PeriodKind::Quarter => {
            let (quarter, year) = if let (Some(quarter), Some(year)) = (num(1), num(2)) {
                (quarter, year)
            } else {
                let quarter = match c.get(3)?.as_str().to_lowercase().as_str() {
                    "first" => 1,
                    "second" => 2,
                    "third" => 3,
                    "fourth" => 4,
                    _ => return None,
                };
                (quarter, num(4)?)
            };
            let day = match quarter {
                1 | 4 => 31,
                2 | 3 => 30,
                _ => return None,
            };
            NaiveDate::from_ymd_opt(year, (quarter * 3) as u32, day)
        }
        PeriodKind::FiscalYear => NaiveDate::from_ymd_opt(num(1)?, 12, 31),
        _ => None,
    }
}

fn applies_to_length(kind: PeriodKind, days: i64) -> bool {
    match kind {
        PeriodKind::FiscalYear => (330..=370).contains(&days),
        PeriodKind::Half => (160..=200).contains(&days),
        PeriodKind::Quarter => (80..=105).contains(&days),
        PeriodKind::Range => days > 0,
        _ => false,
    }
}

fn calendar_periods(text: &str) -> impl Iterator<Item = (regex::Match<'_>, PeriodKind, NaiveDate)> {
    let fiscal = text.to_ascii_lowercase().contains("fiscal");
    let mut periods: Vec<(regex::Match<'_>, PeriodKind, NaiveDate)> = Vec::new();
    for (pattern, kind) in [(&*QUARTER, PeriodKind::Quarter), (&*HALF, PeriodKind::Half)] {
        if kind == PeriodKind::Half && fiscal {
            continue;
        }
        periods.extend(
            pattern
                .captures_iter(text)
                .filter_map(|c| Some((c.get(0)?, kind, named_end(&c, kind)?))),
        );
    }
    // A quarter or half can include the words "calendar year" in its own
    // name. Only a year stated outside that span is independent evidence.
    let mut shorter: Vec<_> = periods
        .iter()
        .map(|(matched, _, _)| matched.range())
        .collect();
    shorter.sort_unstable_by_key(|span| span.start);
    let mut shorter = shorter.into_iter().peekable();
    periods.extend(YEAR.captures_iter(text).filter_map(|c| {
        let year = c.get(0)?;
        while shorter.peek().is_some_and(|span| span.end <= year.start()) {
            shorter.next();
        }
        if shorter
            .peek()
            .is_some_and(|span| span.start <= year.start() && span.end >= year.end())
        {
            return None;
        }
        let kind = PeriodKind::FiscalYear;
        Some((year, kind, named_end(&c, kind)?))
    }));
    periods.into_iter()
}

fn unambiguous<'a>(witnesses: impl Iterator<Item = Witness<'a>>) -> Option<Witness<'a>> {
    let mut witnesses = witnesses;
    let first = witnesses.next()?;
    witnesses.try_fold(first, |first, item| {
        if !agree(first, item) {
            return None;
        }
        // A matching range carries the Source's start and its wording.
        Some(if item.start.is_some() { item } else { first })
    })
}

fn agree(first: Witness<'_>, second: Witness<'_>) -> bool {
    first.end == second.end
        && match (first.start, second.start) {
            (Some(first), Some(second)) => first == second,
            _ => true,
        }
}

fn ranges(passage: &str) -> impl Iterator<Item = (regex::Match<'_>, (NaiveDate, NaiveDate))> {
    let named = (&*DAY_FIRST, &*MONTH_FIRST);
    named
        .0
        .captures_iter(passage)
        .chain(named.1.captures_iter(passage))
        .filter_map(|c| Some((c.get(0)?, named_range(&c)?)))
        .chain(ISO.captures_iter(passage).filter_map(|c| {
            let date = |index| NaiveDate::parse_from_str(c.get(index)?.as_str(), "%Y-%m-%d").ok();
            Some((c.get(0)?, (date(1)?, date(2)?)))
        }))
        .chain(
            JAPANESE
                .captures_iter(passage)
                .filter_map(|c| Some((c.get(0)?, japanese_range(&c)?))),
        )
}

/// A witness in the fact can disambiguate the Source's dates. The date still
/// has to be supported by the Source.
pub(super) fn find<'a>(
    passage: &'a str,
    fact: &str,
    metric: &str,
    label: &str,
    kind: PeriodKind,
    period_end: Option<&str>,
) -> Option<Witness<'a>> {
    let local = candidates(fact, metric, label, kind, period_end);
    let preferred = if local.is_empty() {
        None
    } else {
        Some(unambiguous(local.into_iter())?)
    };
    unambiguous(
        candidates(passage, metric, label, kind, period_end)
            .into_iter()
            .filter(|item| preferred.is_none_or(|local| agree(local, *item))),
    )
}

fn candidates<'a>(
    passage: &'a str,
    metric: &str,
    label: &str,
    kind: PeriodKind,
    period_end: Option<&str>,
) -> Vec<Witness<'a>> {
    let proposal_years = YEARS
        .find_iter(label)
        .filter(|m| {
            let bytes = label.as_bytes();
            !m.start()
                .checked_sub(1)
                .and_then(|index| bytes.get(index))
                .is_some_and(u8::is_ascii_digit)
                && !bytes.get(m.end()).is_some_and(u8::is_ascii_digit)
        })
        .filter_map(|m| m.as_str().parse::<i32>().ok())
        .collect::<Vec<_>>();
    // A Japanese interim dividend can use the interim reporting range from its
    // own heading. A standalone interim dividend has no computable end.
    let reported_interim = kind == PeriodKind::Unknown
        && metric.contains("中間配当")
        && passage.contains("第2四半期")
        && passage.contains("中間期");
    let range_kind = if reported_interim {
        PeriodKind::Half
    } else {
        kind
    };
    let mut stated_periods = calendar_periods(label).map(|(_, kind, end)| (kind, end));
    let stated_in_label = stated_periods.next();
    if stated_periods.any(|period| Some(period) != stated_in_label)
        || ((QUARTER_LABEL.is_match(label)
            || stated_in_label.is_some_and(|(kind, _)| kind == PeriodKind::Quarter))
            && (FULL_YEAR_LABEL.is_match(label)
                || stated_in_label.is_some_and(|(kind, _)| kind == PeriodKind::FiscalYear)))
    {
        return Vec::new();
    }
    let matches_end = |end: NaiveDate| {
        stated_in_label.is_none_or(|(_, stated)| stated == end)
            && period_end.is_none_or(|date| end.format("%Y-%m-%d").to_string().starts_with(date))
    };
    let matches_year = |date: NaiveDate| {
        proposal_years.contains(&date.year()) || (proposal_years.is_empty() && period_end.is_some())
    };
    let proposed_range = ranges(label).next().map(|(_, dates)| dates);
    let explicit_range = |matched: regex::Match<'a>, (start, end): (NaiveDate, NaiveDate)| {
        let supported = match proposed_range {
            Some(dates) => dates == (start, end),
            None => {
                (matches_year(start) || matches_year(end) || reported_interim)
                    && applies_to_length(range_kind, (end - start).num_days() + 1)
            }
        };
        (supported && start <= end && matches_end(end)).then_some(Witness {
            label: matched.as_str(),
            end,
            start: Some(start),
        })
    };
    let mut witnesses: Vec<_> = ranges(passage)
        .filter_map(|(matched, dates)| explicit_range(matched, dates))
        .collect();
    if proposed_range.is_none()
        && matches!(
            kind,
            PeriodKind::Half | PeriodKind::Quarter | PeriodKind::FiscalYear
        )
    {
        witnesses.extend(
            calendar_periods(passage).filter_map(|(matched, found_kind, end)| {
                (found_kind == kind && matches_year(end) && matches_end(end)).then_some(Witness {
                    label: matched.as_str(),
                    end,
                    start: None,
                })
            }),
        );
    }
    witnesses
}
