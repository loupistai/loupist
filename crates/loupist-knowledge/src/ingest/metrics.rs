use super::{key, parse::Row};
use crate::{
    records::{currency, text},
    Decimal, Denomination, Error, Measurement, Result,
};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

#[derive(Deserialize)]
struct Dictionary {
    languages: [String; 8],
    scales: HashMap<String, HashMap<String, u8>>,
    units: HashMap<String, Vec<String>>,
}
struct Catalog {
    dictionary: Dictionary,
    labels: HashMap<String, [String; 8]>,
    index: HashMap<(String, String), String>,
    terms: HashSet<String>,
}

static CATALOG: LazyLock<Result<Catalog>> = LazyLock::new(|| {
    let dictionary: Dictionary =
        serde_json::from_str(include_str!("../../data/number_scales_units.v1.json"))
            .map_err(|_| Error::Unavailable)?;
    let labels: HashMap<String, [String; 8]> =
        serde_json::from_str(include_str!("../../data/financial_metrics.v1.json"))
            .map_err(|_| Error::Unavailable)?;
    let extra: HashMap<&str, &str> =
        serde_json::from_str(include_str!("../../data/world_literals.v1.json"))
            .map_err(|_| Error::Unavailable)?;
    let mut index = HashMap::new();
    for (metric, names) in &labels {
        for (lang, label) in dictionary.languages.iter().zip(names) {
            for alias in [metric_key(label), metric.clone()] {
                if index
                    .insert((lang.clone(), alias), metric.clone())
                    .is_some_and(|old| &old != metric)
                {
                    return Err(Error::Unavailable);
                }
            }
        }
    }
    let terms = extra
        .into_values()
        .chain(
            dictionary
                .scales
                .values()
                .flat_map(|scales| scales.keys().map(String::as_str)),
        )
        .chain(dictionary.units.values().flatten().map(String::as_str))
        .flat_map(|s| s.split(|c: char| !c.is_alphabetic()))
        .map(str::to_owned)
        .collect();
    Ok(Catalog {
        dictionary,
        labels,
        index,
        terms,
    })
});

pub(super) fn check_dictionary() -> Result<()> {
    CATALOG.as_ref().map(|_| ()).map_err(|_| Error::Unavailable)
}

fn subject_words(name: &str, terms: &HashSet<String>) -> String {
    name.split(|c: char| !c.is_alphabetic())
        .map(|part| part.trim_start_matches(|c: char| "백천만억조佰仟百千万萬亿億兆".contains(c)))
        .filter(|word| {
            !word.is_empty()
                && !terms.contains(*word)
                && !(name.contains('$') && name.contains(&format!("{word}$")))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn quantity_label(name: &str) -> bool {
    static METRIC_NAMES: std::sync::OnceLock<HashSet<String>> = std::sync::OnceLock::new();
    if !name.chars().any(char::is_numeric) {
        return false;
    }
    if name == "3m"
        || name.strip_prefix(['b', 'k', 'm']).is_some_and(|code| {
            let digits = code.strip_suffix('x').unwrap_or(code);
            !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
        })
        || (name.bytes().all(|b| b.is_ascii_digit())
            && ((name.starts_with('0') && (4..=6).contains(&name.len()))
                || super::resolve::known_ticker(name)))
    {
        return false;
    }
    let Ok(catalog) = CATALOG.as_ref() else {
        return true;
    };
    let names = METRIC_NAMES.get_or_init(|| {
        catalog
            .labels
            .values()
            .flatten()
            .map(|s| subject_words(&key(s), &catalog.terms))
            .collect()
    });
    let words = subject_words(name, &catalog.terms);
    words.is_empty() || names.contains(&words)
}

pub(crate) fn labels(metric: &str) -> Option<&'static [String; 8]> {
    CATALOG.as_ref().ok()?.labels.get(metric)
}

fn metric_key(label: &str) -> String {
    key(label).replace('’', "'")
}

fn language<'a>(tag: &'a str, dictionary: &'a Dictionary) -> &'a str {
    let lower = tag.trim().to_ascii_lowercase();
    let (base, region) = lower.split_once('-').unwrap_or((&lower, ""));
    if base == "zh" {
        return match region.split_once('-') {
            Some(("hans", r)) if r.len() == 2 && r.bytes().all(|c| c.is_ascii_alphabetic()) => {
                "zh-Hans"
            }
            Some(("hant", r)) if r.len() == 2 && r.bytes().all(|c| c.is_ascii_alphabetic()) => {
                "zh-Hant"
            }
            None if matches!(region, "cn" | "sg" | "hans") => "zh-Hans",
            None if matches!(region, "tw" | "hk" | "mo" | "hant") => "zh-Hant",
            _ => tag,
        };
    }
    if !lower.contains('-')
        || (region.len() == 2 && region.bytes().all(|c| c.is_ascii_alphabetic()))
        || (region.len() == 3 && region.bytes().all(|c| c.is_ascii_digit()))
    {
        if let Some(found) = dictionary.languages.iter().find(|v| v.as_str() == base) {
            return found;
        }
    }
    tag
}

pub fn metric(lang: &str, label: &str) -> Option<String> {
    let normalized = metric_key(label);
    let (prefix, base) = [
        "adjusted ",
        "non-gaap ",
        "조정 ",
        "調整後",
        "调整后",
        "ajustado ",
        "bereinigt ",
        "ajusté ",
    ]
    .iter()
    .find_map(|p| normalized.strip_prefix(p).map(|s| (p.trim(), s.trim())))
    .unwrap_or(("", &normalized));
    let base = match base {
        "매출" => "revenue",
        "순이익" => "net_income",
        "operating profit" => "operating_income",
        "earnings per share" => "eps",
        v => v,
    };
    let catalog = CATALOG.as_ref().ok()?;
    let name = catalog
        .index
        .get(&(language(lang, &catalog.dictionary).into(), base.into()))?;
    Some(if prefix.is_empty() {
        name.clone()
    } else {
        format!(
            "{}:{name}",
            if prefix == "non-gaap" {
                "non-gaap"
            } else {
                "adjusted"
            }
        )
    })
}

pub fn scale(lang: &str, token: &str) -> Option<u8> {
    let token = key(token);
    if token == "1" {
        return Some(0);
    }
    let dictionary = &CATALOG.as_ref().ok()?.dictionary;
    dictionary
        .scales
        .get(language(lang, dictionary))?
        .get(&token)
        .copied()
}
fn unit(label: &str, code: Option<&str>, custom: bool) -> Option<(String, Denomination)> {
    let token = key(label);
    let name = if Some(label) == code {
        "money"
    } else {
        let named = CATALOG
            .as_ref()
            .ok()?
            .dictionary
            .units
            .iter()
            .find(|(k, v)| **k == token || v.contains(&token));
        match named {
            Some((name, _)) => name.as_str(),
            None if custom
                && label.len() <= 16
                && label.chars().next()?.is_alphabetic()
                && label
                    .chars()
                    .all(|c| c.is_alphanumeric() || "._-/".contains(c)) =>
            {
                label
            }
            None => return None,
        }
    };
    let denom = match name {
        "money" | "per_share" => {
            currency(code?).ok()?;
            Denomination::Currency(code?.into())
        }
        _ if code.is_none() => Denomination::NonMonetary,
        _ => return None,
    };
    Some((name.into(), denom))
}

pub fn scaled(digits: &str, power: u8) -> Option<Decimal> {
    let scale = digits.split_once('.').map_or(0, |(_, v)| v.len());
    let mut d = Decimal {
        value: digits.to_string(),
        scale: scale.try_into().ok()?,
    };
    d.validate().ok()?;
    if power > 0 {
        let mut v = digits.replace('.', "");
        d.scale = d.scale.saturating_sub(power);
        if d.scale > 0 {
            v.insert(v.len() - usize::from(d.scale), '.')
        } else {
            v.push_str(&"0".repeat(usize::from(power) - scale))
        }
        let unsigned = v.trim_start_matches('-');
        let integer = unsigned.split('.').next()?;
        let drop = integer.len() - integer.trim_start_matches('0').len();
        let skip = drop.min(integer.len() - 1);
        d.value = format!(
            "{}{}",
            if v.starts_with('-') { "-" } else { "" },
            &unsigned[skip..]
        );
        d.validate().ok()?;
    }
    Some(d)
}

fn figure_check(
    raw: &str,
    row: &Row,
    lang: &str,
    field: &str,
    custom_metric: bool,
) -> Option<(Decimal, u8, String, Denomination)> {
    let exact = |k: &str| {
        let c = row.cells.get(k)?;
        let s = raw.get(c.start..c.end)?;
        (s == c.text).then_some(s)
    };
    let power = if row.cells.contains_key("scale") {
        let multiplier = exact("scale")?;
        if row.get("lang").is_none() && matches!(key(multiplier).as_str(), "billion" | "trillion") {
            return None;
        }
        scale(lang, multiplier)?
    } else {
        0
    };
    let code = if row.cells.contains_key("currency") {
        Some(exact("currency")?)
    } else {
        None
    };
    let (unit, denom) = unit(exact("unit")?, code, custom_metric)?;
    Some((scaled(exact(field)?, power)?, power, unit, denom))
}

pub(super) fn measurement(
    row: &Row,
    raw: &str,
    asset_id: String,
    (label, field): (&str, &str),
    (start_us, end_us): (i64, i64),
) -> Option<(Measurement, Decimal, u8)> {
    let lang = row.get("lang").unwrap_or("en");
    let known = metric(lang, label);
    let custom = known.is_none();
    let metric = known.or_else(|| {
        // Explicit metric+value rows accept snake_case domain measures without requiring an instrument wrapper.
        (field == "value"
            && !matches!(
                label,
                "unknown" | "null" | "n/a" | "mixed" | "true" | "false"
            )
            && label.len() <= 64
            && label.as_bytes().first()?.is_ascii_lowercase()
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
        .then(|| label.to_owned())
    })?;
    let (value, power, unit, denomination) = figure_check(raw, row, lang, field, custom)?;
    let expected = match metric.rsplit(':').next()? {
        "eps" | "basic_eps" | "diluted_eps" | "dps" => "per_share",
        "shares" => "shares",
        "roe" | "roa" | "tax_rate" | "gross_margin" | "operating_margin" | "net_margin"
        | "ebitda_margin" => "percent",
        _ => "money",
    };
    if !custom && expected != unit {
        return None;
    }
    let basis = row.get("basis")?;
    let scope = row.get("scope")?;
    if key(scope) == "n/a" {
        return None;
    }
    for s in std::iter::once(basis).chain(scope.split('/').map(str::trim)) {
        text(s).ok()?;
        if matches!(
            key(s).as_str(),
            "" | "." | ".." | "unknown" | "null" | "n/a" | "?" | "mixed" | "true" | "false"
        ) || s.contains(['|', '/', ';', ','])
        {
            return None;
        }
    }
    Some((
        Measurement {
            asset_id,
            metric,
            start_us,
            end_us,
            basis: basis.into(),
            measurement_scope: scope.into(),
            unit,
            denomination,
        },
        value,
        power,
    ))
}
