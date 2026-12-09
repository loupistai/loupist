//! Finds a number among a piece of evidence's numbers (finance-show-the-math.md
//! §7.3). Two callers share it. The asset page's line readings (`find`) accept
//! the model's observed value only when an original result prints exactly that
//! quantity, at the evidence's printed precision, in the unit of the user's
//! line. Number chips under answers (`parse_printed`, `check`) read a link's
//! whole text as one number and compare it with the linked evidence within half
//! a unit of the answer's last printed digit.
//!
//! Each candidate keeps the unit the evidence states (a `%` or `bp` suffix, a
//! scale word such as million or 억, a currency, or a structured row's `unit`
//! field) and where it sits (a byte range in a passage, a JSON Pointer in a
//! structured result). Dates, identifiers and times (`2026-03-18`, `10-K`,
//! `Q3`) are not numbers, a `-` right after a digit or letter is never a sign,
//! and Korean compounds (`1조 2,345억`) read as one amount. For a line reading a
//! percent never matches a bare fraction and no ×/÷100 guess is made; a number
//! chip reports such a conversion as `Rounded`.
//!
//! A bare number in text also takes a unit stated apart from it, within its
//! row or table or in words after it (`배당금총액(원)`, `(단위: 백만원)`,
//! `184.6이고 단위는 십억 원`). A local direction cue (`跌幅4.81%`, `9% 줄었고`)
//! gives an unsigned number the direction a signed answer must agree with.
//!
//! Digits group with `,`, `.` or a space and take a decimal point or comma
//! ([`digits`]): `1.234,5 Mio. €`, `R$ 3,4 bilhões`, `12,34,567`. Scale words
//! include lakh and crore, `Mio.`, `Mrd.`, milhões and bilhões; pence (`1,234p`,
//! `GBX 845`) are hundredths of a pound. World figure checks
//! (`figure_check.rs`) read a statement's figures with [`stated_figures`] and
//! compare them with [`match_figure`], which never reports a difference from
//! a run the reader could not read one way.
mod currency;
mod digits;
mod direction;
pub(crate) use currency::{agrees as currencies_agree, Currency};
use direction::Direction;
pub(crate) use direction::{line_nature, says_outflow, LineNature};
use serde_json::{Map, Value};

/// Candidates read from one payload; bounds the work on large datasets.
const MAX_CANDIDATES: usize = 50_000;
pub(crate) const MAX_TEXT_BYTES: usize = 1024 * 1024;

/// What a line's unit, or a printed number, measures.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unit {
    /// A count, level or ratio with no stated unit.
    Plain,
    /// A structured row's value with no stated unit: raw base units.
    Raw,
    Percent,
    /// Percentage points (`%p`, `pp`).
    Points,
    BasisPoints,
    /// A multiple (`x`, `배`).
    Multiple,
    /// An amount in base units times this scale (`억원` = 1e8, `USD bn` = 1e9).
    Amount(f64),
}

/// A unit word the matcher cannot place without guessing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmbiguousUnit(pub String);

/// CJK scales, longest first so `천억` wins over `억`.
const CJK_SCALES: &[(&str, f64)] = &[
    ("천억", 1e11),
    ("백억", 1e10),
    ("십억", 1e9),
    ("천만", 1e7),
    ("백만", 1e6),
    ("십만", 1e5),
    ("조", 1e12),
    ("억", 1e8),
    ("만", 1e4),
    ("천", 1e3),
    ("百万", 1e6),
    ("百萬", 1e6),
    ("万", 1e4),
    ("萬", 1e4),
    ("亿", 1e8),
    ("億", 1e8),
    ("兆", 1e12),
];

/// Rate units shared by answer labels, passage tokens and structured units.
const RATE_UNITS: &[(Unit, &[&str])] = &[
    (
        Unit::Points,
        &[
            "percentage points",
            "percentage point",
            "percentagepoints",
            "percentagepoint",
            "% points",
            "% point",
            "퍼센트포인트",
            "%포인트",
            "个百分点",
            "個百分點",
            "百分點",
            "百分点",
            "パーセントポイント",
            "%pts",
            "%pt",
            "%p",
            "ppts",
            "ppt",
            "pp",
        ],
    ),
    (
        Unit::BasisPoints,
        &[
            "basis points",
            "basis point",
            "basispoints",
            "basispoint",
            "베이시스포인트",
            "ベーシスポイント",
            "基点",
            "基點",
            "bps",
            "bp",
        ],
    ),
    (
        Unit::Percent,
        &["percent", "percentage", "pct", "퍼센트", "%", "％"],
    ),
];

fn rate_unit(text: &str) -> Option<Unit> {
    RATE_UNITS
        .iter()
        .find_map(|(unit, aliases)| aliases.contains(&text).then_some(*unit))
}

fn rate_suffix(rest: &str) -> Option<(Unit, usize)> {
    let tail = rest.trim_start_matches(|c| UNIT_SPACES.contains(&c) || c == '\t');
    // Case folding and tab replacement preserve the source byte offsets.
    let lower = tail.to_ascii_lowercase().replace('\t', " ");
    for (unit, aliases) in RATE_UNITS {
        for alias in *aliases {
            let Some(after) = lower.strip_prefix(alias) else {
                continue;
            };
            if matches!(*alias, "%" | "％") || !after.starts_with(is_word_char) {
                return Some((*unit, rest.len() - tail.len() + alias.len()));
            }
        }
    }
    None
}

/// The currency a monetary unit names, including a shared sign if unresolved.
pub(crate) fn stated_currency(text: &str) -> Option<Currency> {
    let numerator = text.split('/').next().unwrap_or(text);
    let mut found = None;
    for currency in currency::markers(numerator, false) {
        if !currencies_agree(found, Some(currency)) {
            return None;
        }
        found = currency::contextual(found, Some(currency));
    }
    found
}

/// The ISO currency a unit names, with the conventional default for a sign.
pub fn currency_code(unit: &str) -> Option<String> {
    let currency = match stated_currency(unit)? {
        "$" => "USD",
        "¥" => "JPY",
        "元" => return None,
        code => code,
    };
    Some(currency.into())
}

pub(crate) fn unambiguous_currency_markers(text: &str) -> Vec<Currency> {
    currency::markers(text, true)
}

/// Whether `text` is a currency alone, as a code, a sign or a name.
pub(crate) fn names_currency(text: &str) -> bool {
    currency::exact(text).is_some()
}

fn english_scale(word: &str) -> Option<f64> {
    match word {
        "thousand" | "thousands" => Some(1e3),
        "lakh" | "lakhs" | "lac" | "lacs" => Some(1e5),
        "crore" | "crores" => Some(1e7),
        "million" | "millions" | "mn" | "mm" | "mil" => Some(1e6),
        "billion" | "billions" | "bn" => Some(1e9),
        "trillion" | "trillions" | "tn" => Some(1e12),
        _ => None,
    }
}

/// Scale words of languages that write decimals with a comma (`Mio.`,
/// `Mrd.`, `milhões`), without the abbreviation's full stop.
fn comma_scale(word: &str) -> Option<f64> {
    match word {
        "tsd" => Some(1e3),
        "mio" | "millionen" | "milhão" | "milhões" => Some(1e6),
        "mrd" | "milliarde" | "milliarden" | "bilhão" | "bilhões" => Some(1e9),
        _ => None,
    }
}

/// Pence as a scale of pounds: `1,234p`, `845 pence`, `GBX 845`.
const PENCE: f64 = 0.01;

/// `GBX` or `GBp` printed just before a number.
fn pence_before(text: &str) -> bool {
    let trimmed = text.trim_end_matches(UNIT_SPACES);
    text.len() - trimmed.len() <= 2
        && (trimmed.ends_with("GBX") || trimmed.ends_with("GBp"))
        && !trimmed[..trimmed.len() - 3].ends_with(is_word_char)
}

/// Single-letter scales are read only next to a currency or a digit.
fn letter_scale(word: &str) -> Option<f64> {
    match word {
        "k" => Some(1e3),
        "m" => Some(1e6),
        "b" => Some(1e9),
        "t" => Some(1e12),
        _ => None,
    }
}

fn cjk_amount(text: &str) -> Option<f64> {
    CJK_SCALES
        .iter()
        .find_map(|(word, scale)| {
            let rest = text.strip_prefix(word)?;
            (rest.is_empty() || currency::exact(rest).is_some()).then_some(*scale)
        })
        .or_else(|| currency::exact(text).map(|_| 1.0))
}

/// The multiplier a unit's number states (`100` in "KRW 100 million"): a
/// whole power of ten, or `None` for any other number.
fn power_of_ten(digits: &str) -> Option<f64> {
    let zeros = digits.strip_prefix('1')?;
    (zeros.len() <= 18 && zeros.bytes().all(|b| b == b'0')).then(|| 10f64.powi(zeros.len() as i32))
}

/// `text` without the `,` that groups digits (`1,000` → `1000`).
fn ungrouped(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    chars
        .iter()
        .enumerate()
        .filter(|(index, c)| {
            **c != ','
                || !(index
                    .checked_sub(1)
                    .is_some_and(|i| chars[i].is_ascii_digit())
                    && chars.get(index + 1).is_some_and(char::is_ascii_digit))
        })
        .map(|(_, c)| *c)
        .collect()
}

impl Unit {
    /// The unit of a user's line (`check.unit`). Unknown words (`stores`,
    /// `days`) are counts; a lone scale letter or a percent mixed with an
    /// amount is ambiguous and refused. A number in an amount's unit
    /// multiplies its scale ("KRW 100 million" = 1e8, `10억원` = 1e9); any
    /// number but one whole power of ten for an amount is ambiguous. What
    /// follows `per` or `/` is a denominator and never scales the amount.
    pub fn of_line(unit: Option<&str>) -> Result<Self, AmbiguousUnit> {
        let Some(raw) = unit.map(str::trim).filter(|unit| !unit.is_empty()) else {
            return Ok(Self::Plain);
        };
        let text = ungrouped(&raw.to_lowercase());
        let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        if let Some(unit) = rate_unit(&text).or_else(|| rate_unit(&compact)) {
            return Ok(unit);
        }
        if matches!(compact.as_str(), "x" | "times" | "multiple" | "배") {
            return Ok(Self::Multiple);
        }
        if matches!(compact.as_str(), "gbx" | "pence") {
            return Ok(Self::Amount(PENCE));
        }
        if let Some(scale) = cjk_amount(raw).or_else(|| {
            CJK_SCALES
                .iter()
                .any(|(word, _)| compact.starts_with(word))
                .then(|| cjk_amount(&compact))
                .flatten()
        }) {
            return Ok(Self::Amount(scale));
        }
        let ambiguous = || AmbiguousUnit(raw.to_owned());
        let currency = stated_currency(raw).is_some();
        let mut scale: Option<f64> = None;
        let mut letters: Option<f64> = None;
        let mut multiplier: Option<f64> = None;
        let mut percent = text.contains('%');
        let (amount, denominator) = text.split_once('/').unwrap_or((&text, ""));
        let mut per = false;
        let amount_words = amount
            .split(|c: char| !c.is_alphanumeric())
            .map(|word| (word, false));
        let denominator_words = denominator
            .split(|c: char| !c.is_alphanumeric())
            .map(|word| (word, true));
        for (word, after_slash) in amount_words
            .chain(denominator_words)
            .filter(|(word, _)| !word.is_empty())
        {
            per |= after_slash || word == "per";
            let digits = word.bytes().take_while(u8::is_ascii_digit).count();
            let (number, word) = word.split_at(digits);
            // "per 1,000 shares" names a denominator, not a multiplier.
            if !number.is_empty() && !per {
                let found = power_of_ten(number).ok_or_else(ambiguous)?;
                if multiplier.replace(found).is_some() {
                    return Err(ambiguous());
                }
            }
            if word.is_empty() {
                continue;
            }
            if per {
                continue;
            } else if word == "mil" {
                // A thousand in Portuguese and Spanish, a million in English.
                return Err(ambiguous());
            } else if let Some(found) = english_scale(word).or_else(|| comma_scale(word)) {
                if scale.replace(found).is_some_and(|known| known != found) {
                    return Err(ambiguous());
                }
            } else if let Some(found) = letter_scale(word) {
                letters = Some(found);
            } else if let Some(found) = cjk_amount(word) {
                if found != 1.0 && scale.replace(found).is_some_and(|known| known != found) {
                    return Err(ambiguous());
                }
            } else if matches!(word, "percent" | "pct") {
                percent = true;
            }
        }
        // "$m" and "KRW bn" read as scales; a bare "m" could be metres or minutes.
        if let Some(found) = letters {
            if !currency || scale.is_some_and(|known| known != found) {
                return Err(ambiguous());
            }
            scale = Some(found);
        }
        // A multiplier scales an amount; with a share or a count it cannot be placed.
        if let Some(factor) = multiplier {
            if percent || !(currency || scale.is_some()) {
                return Err(ambiguous());
            }
            scale = Some(scale.unwrap_or(1.0) * factor);
        }
        match (percent, currency || scale.is_some()) {
            // "% of bn" mixes a share with an amount.
            (true, true) => Err(ambiguous()),
            // "% of revenue", "% points".
            (true, false) if compact.contains("point") || compact.contains("포인트") => {
                Ok(Self::Points)
            }
            (true, false) => Ok(Self::Percent),
            (false, true) => Ok(Self::Amount(scale.unwrap_or(1.0))),
            (false, false) => Ok(Self::Plain),
        }
    }

    /// The observed value in the quantity candidates are compared in.
    fn normalized(self, value: f64) -> f64 {
        match self {
            Self::Amount(scale) => value * scale,
            Self::BasisPoints => value / 100.0,
            _ => value,
        }
    }

    /// A candidate's value in the line's quantity, when the units are compatible.
    fn compare(line: Self, candidate: Self, value: f64) -> Option<f64> {
        match (line, candidate) {
            (Self::Percent, Self::Percent) => Some(value),
            (Self::Points | Self::BasisPoints, Self::Points) => Some(value),
            (Self::Points | Self::BasisPoints, Self::BasisPoints) => Some(value / 100.0),
            (Self::Multiple, Self::Multiple | Self::Plain | Self::Raw) => Some(value),
            (Self::Plain, Self::Plain | Self::Raw | Self::Multiple) => Some(value),
            (Self::Amount(_), Self::Amount(scale)) => Some(value * scale),
            // Unscaled structured amounts are read in base units.
            (Self::Amount(_), Self::Raw) => Some(value),
            _ => None,
        }
    }
}

/// Where a candidate sits in its evidence: UTF-8 byte offsets in a passage,
/// or the JSON Pointer of a structured value (a text field's own pointer when
/// the number is printed inside it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    Span { start: usize, end: usize },
    Pointer(String),
}

/// One number printed in the evidence, with the unit printed beside it.
#[derive(Clone, Debug, PartialEq)]
pub struct Candidate {
    pub value: f64,
    pub unit: Unit,
    pub place: Place,
    pub(crate) currency: Option<Currency>,
    pub(crate) inferred_scale: bool,
    /// Direction stated by the wording governing an unsigned figure.
    pub(crate) direction: Option<Direction>,
    /// The run of numbers the candidate stands in, as a table row prints them
    /// with nothing but cell separators between, and its column in that run.
    pub(crate) cell: Option<(u32, u32)>,
}

impl Candidate {
    /// The value the printed figure is compared with. An explicit sign meets
    /// a fall the source states in words. An unsigned figure meets an outflow
    /// row's negative value unless its own clause names another line, and any
    /// negative value when its words state a loss, an outflow or a decline.
    pub(crate) fn value_for(&self, printed: &Printed) -> f64 {
        if printed.signed {
            return match self.direction {
                Some(Direction::Fall) => -self.value,
                _ => self.value,
            };
        }
        match self.direction {
            Some(Direction::Outflow) => {
                if printed.line.is_none_or(|line| line == LineNature::Outflow) {
                    self.value.abs()
                } else {
                    self.value
                }
            }
            _ if printed.falls && self.value < 0.0 => -self.value,
            _ => self.value,
        }
    }

    /// The match rests on an outflow row's sign rather than its digits alone.
    pub(crate) fn outflow_for(&self, printed: &Printed) -> bool {
        self.direction == Some(Direction::Outflow) && self.value_for(printed) != self.value
    }

    /// The answer's printed minus meets a decline the source states in words.
    pub(crate) fn stated_fall_for(&self, printed: &Printed) -> bool {
        self.direction == Some(Direction::Fall) && self.value_for(printed) != self.value
    }
}

/// A currency between figures can prefix the following figure, as in
/// "$ 94,930 $ 89,498". Keep it with that figure when digits follow.
fn currency_suffix(text: &str) -> Option<(Currency, usize)> {
    let (currency, length) = currency::leading(text)?;
    let after = text[length..].trim_start_matches(UNIT_SPACES);
    let after = after.strip_prefix(['-', '−', '+']).unwrap_or(after);
    (!after.starts_with(|c| numeric_char(c).is_ascii_digit())).then_some((currency, length))
}

/// A CJK scale and currency printed after a number, before any particle
/// (`4,523억원으로`, `3천만`, `300원`), with the bytes they take and whether
/// the scale stood alone (so `1조 2,345억` can join into one amount).
fn cjk_suffix(word: &str) -> Option<(f64, usize, bool)> {
    for (scale_word, scale) in CJK_SCALES {
        if let Some(rest) = word.strip_prefix(scale_word) {
            let after = rest.trim_start_matches(UNIT_SPACES);
            if let Some((_, length)) = currency_suffix(after) {
                return Some((
                    *scale,
                    scale_word.len() + rest.len() - after.len() + length,
                    false,
                ));
            }
            // A direction can touch a bare scale, as in ２億下落, and so can
            // the smaller part of a compound written without a space (86億5,000万円).
            if rest.is_empty()
                || rest.starts_with(|c: char| !c.is_alphanumeric())
                || rest.starts_with(|c: char| numeric_char(c).is_ascii_digit())
                || (rest.chars().count() == 1 && rest.chars().all(is_hangul))
                || direction::around("", rest).is_some()
            {
                return Some((*scale, scale_word.len(), true));
            }
        }
    }
    None
}

const UNIT_SPACES: [char; 5] = [' ', '\u{a0}', '\u{3000}', '\u{202f}', '\u{2009}'];

/// Read a scale in the same quantity. A comma, conjunction or line break
/// ends it. Short scales like “m” need an adjacent digit or a currency.
fn leading_scale(rest: &str, has_currency: bool) -> Option<(f64, usize)> {
    let tail = rest.trim_start_matches(UNIT_SPACES);
    let gap = rest.len() - tail.len();
    let ascii = tail.bytes().take_while(u8::is_ascii_alphabetic).count();
    let after = &tail[ascii..];
    if !after.starts_with(|c: char| c.is_alphanumeric() || c == '_') {
        let word = tail[..ascii].to_ascii_lowercase();
        if let Some(scale) = english_scale(&word).or_else(|| {
            (has_currency || gap == 0)
                .then(|| letter_scale(&word))
                .flatten()
        }) {
            return Some((scale, gap + ascii));
        }
    }
    // `Mio.`, `Mrd.`, `milhões`: a whole word, and an abbreviation's full stop.
    let length: usize = tail
        .chars()
        .take_while(|c| c.is_alphabetic())
        .map(char::len_utf8)
        .sum();
    if tail[length..].starts_with(|c: char| c.is_numeric() || c == '_') {
        return None;
    }
    let word = tail[..length].to_lowercase();
    let scale = comma_scale(&word)?;
    let stop = usize::from(
        matches!(word.as_str(), "tsd" | "mio" | "mrd") && tail[length..].starts_with('.'),
    );
    Some((scale, gap + length + stop))
}

/// What a printed number states right after it: its unit, the bytes of
/// `rest` the unit takes, and the scale when one stood alone.
fn suffix_unit(rest: &str, prefixed: bool) -> (Unit, usize, Option<f64>) {
    // A unit is a few short words: reading further would rescan the text
    // after every number.
    let rest = &rest[..rest.char_indices().nth(48).map_or(rest.len(), |(at, _)| at)];
    // ASCII lowercase keeps byte offsets; CJK unit tokens need no case folding.
    let lower = rest.to_ascii_lowercase();
    let trimmed = rest.trim_start_matches(UNIT_SPACES);
    let gap = lower.len() - trimmed.len();
    let word: String = lower[gap..]
        .chars()
        .take_while(|c| c.is_alphanumeric() || matches!(c, '%' | '％'))
        .collect();
    if let Some((unit, length)) = rate_suffix(rest) {
        return (unit, length, None);
    }
    let multiple = word == "배"
        || (word.starts_with('배') && word.chars().count() == 2 && !word.starts_with("배당"));
    if (gap == 0 && word == "x") || multiple || word == "times" {
        let length = if multiple { "배".len() } else { word.len() };
        return (Unit::Multiple, gap + length, None);
    }
    let pence = match word.as_str() {
        "p" => gap == 0,
        "pence" | "gbx" => gap > 0,
        "gbp" => gap > 0 && trimmed.starts_with("GBp"),
        _ => false,
    };
    if pence {
        let length = if word == "p" { 1 } else { word.len() };
        return (Unit::Amount(PENCE), gap + length, None);
    }
    if let Some((scale, length)) = leading_scale(rest, prefixed) {
        let after = &rest[length..];
        let tail = after.trim_start_matches(UNIT_SPACES);
        let currency_length =
            currency_suffix(tail).map_or(0, |(_, end)| after.len() - tail.len() + end);
        return (Unit::Amount(scale), length + currency_length, None);
    }
    if let Some((scale, length, bare)) = cjk_suffix(trimmed) {
        return (Unit::Amount(scale), gap + length, bare.then_some(scale));
    }
    if let Some((_, length)) = currency_suffix(trimmed) {
        let end = gap + length;
        let after = &rest[end..];
        let scale = leading_scale(after, true).or_else(|| {
            let trimmed = after.trim_start_matches(UNIT_SPACES);
            let (scale, length, bare) = cjk_suffix(trimmed)?;
            bare.then_some((scale, after.len() - trimmed.len() + length))
        });
        return match scale {
            Some((scale, length)) => (Unit::Amount(scale), end + length, None),
            None => (Unit::Amount(1.0), end, None),
        };
    }
    (Unit::Plain, 0, None)
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// A number found in text before Korean compounds are joined.
struct Scanned {
    currency_only: bool,
    currency: Option<Currency>,
    direction_start: usize,
    value: f64,
    unit: Unit,
    start: usize,
    end: usize,
    /// The Korean scale when it stood alone (`1조`), so a smaller one may follow.
    bare_scale: Option<f64>,
    /// A sign, triangle mark or accounting brackets came with the number.
    signed: bool,
    /// The direction the wording governing an unsigned figure states.
    direction: Option<Direction>,
    /// Digits printed after the decimal separator of the smallest component.
    decimals: u32,
}

/// Fold numeric glyphs only. The scanner still indexes the original UTF-8
/// bytes, so the receipt highlights exactly what the source printed.
fn numeric_char(c: char) -> char {
    match c {
        '０'..='９' | '＋' | '－' | '．' | '，' | '％' => {
            char::from_u32(c as u32 - 0xfee0).unwrap()
        }
        _ => c,
    }
}

/// A company-concept observation stays in base units even if the retained
/// passage begins after the series' unit key. Limit inspection to this fact.
fn is_xbrl_value(text: &str, start: usize, end: usize) -> bool {
    let before = &text[text.ceil_char_boundary(start.saturating_sub(512))..start];
    let Some(key) = before.trim_end().strip_suffix(':') else {
        return false;
    };
    if !key.trim_end().ends_with("\"val\"") {
        return false;
    }
    let Some((_, left)) = before.rsplit_once('{') else {
        return false;
    };
    let after = &text[end..text.floor_char_boundary((end + 512).min(text.len()))];
    let right = after.split(['{', '}']).next().unwrap_or("");
    let field = |name: &str| left.contains(name) || right.contains(name);
    field("\"end\"") && field("\"accn\"")
}

/// Numbers written in `text`, each with the unit printed next to it and its
/// byte range (sign, currency symbol and unit included). Digits group with
/// `,` and take one decimal point. A run joined by `-`, `/` or `:` (dates,
/// identifiers, times) or with a second `.` (`2026.03.18`) is skipped, as is a
/// number glued to letters (`Q3`, `FY2026`, `10-K`). Korean compounds
/// (`1조 2,345억원`) are one amount in the smallest scale.
/// One run of digits and separators from `start`: its end, whether `-`, `/`
/// or `:` joined it (a date, identifier or time), and its groups.
fn digit_run(chars: &[(usize, char)], start: usize) -> (usize, bool, digits::Run) {
    let digit = |at: usize| chars.get(at).is_some_and(|(_, c)| c.is_ascii_digit());
    let mut end = start;
    let mut joined = false;
    let mut run = digits::Run {
        groups: vec![String::new()],
        separators: Vec::new(),
    };
    while end < chars.len() {
        let c = chars[end].1;
        if c.is_ascii_digit() {
            run.groups.last_mut().expect("group").push(c);
            end += 1;
        } else if matches!(c, ',' | '.' | '\'' | '’') && digit(end + 1) {
            run.separators.push(c);
            run.groups.push(String::new());
            end += 1;
        } else if matches!(c, '-' | '/' | ':') && digit(end + 1) {
            joined = true;
            end += 1;
        } else {
            break;
        }
    }
    // `1 234 567,89`, or groups split by a no-break or thin space.
    if !joined && run.separators.is_empty() && run.groups[0].len() <= 3 {
        let mut at = end;
        let mut extended = digits::Run {
            groups: run.groups.clone(),
            separators: Vec::new(),
        };
        while chars
            .get(at)
            .is_some_and(|(_, c)| digits::GROUP_SPACES.contains(c))
            && (1..=3).all(|offset| digit(at + offset))
            && !digit(at + 4)
            && !chars
                .get(at + 4)
                .is_some_and(|(_, c)| matches!(c, '.' | '-' | '/' | ':') && digit(at + 5))
        {
            extended.separators.push(chars[at].1);
            extended
                .groups
                .push(chars[at + 1..at + 4].iter().map(|(_, c)| *c).collect());
            at += 4;
        }
        let mut decimal = false;
        if !extended.separators.is_empty()
            && chars.get(at).is_some_and(|(_, c)| *c == ',')
            && digit(at + 1)
        {
            let mut fraction = String::new();
            let mut cursor = at + 1;
            while digit(cursor) {
                fraction.push(chars[cursor].1);
                cursor += 1;
            }
            extended.separators.push(',');
            extended.groups.push(fraction);
            at = cursor;
            decimal = true;
        }
        let plain_space = extended.separators.contains(&' ');
        if !extended.separators.is_empty() && (decimal || !plain_space) {
            return (at, false, extended);
        }
    }
    (end, joined, run)
}

/// The convention runs whose shape settles it agree on, if they do.
fn text_convention(chars: &[(usize, char)]) -> Option<digits::Convention> {
    let (mut point, mut comma) = (false, false);
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].1.is_ascii_digit() {
            index += 1;
            continue;
        }
        let (end, joined, run) = digit_run(chars, index);
        index = end.max(index + 1);
        if joined {
            continue;
        }
        if let digits::Reading::Number {
            shows: Some(shows), ..
        } = digits::read(&run, None)
        {
            match shows {
                digits::Convention::Point => point = true,
                digits::Convention::Comma => comma = true,
            }
        }
    }
    match (point, comma) {
        (true, false) => Some(digits::Convention::Point),
        (false, true) => Some(digits::Convention::Comma),
        _ => None,
    }
}

fn scan_numbers(text: &str, limit: usize, checking_amount: bool) -> Vec<Scanned> {
    scan_numbers_noting(text, limit, checking_amount, &mut Vec::new())
}

/// As [`scan_numbers`], also noting the byte range of each run that is
/// unrecognized or read without the text settling its convention, and of
/// each amount whose scale word could mean two scales (`mil`).
fn scan_numbers_noting(
    text: &str,
    limit: usize,
    checking_amount: bool,
    unsure: &mut Vec<(usize, usize)>,
) -> Vec<Scanned> {
    let chars: Vec<(usize, char)> = text
        .char_indices()
        .map(|(at, c)| (at, numeric_char(c)))
        .collect();
    let byte = |index: usize| chars.get(index).map_or(text.len(), |(offset, _)| *offset);
    let convention = text_convention(&chars);
    let mut scanned: Vec<Scanned> = Vec::new();
    let mut index = 0;
    while index < chars.len() && scanned.len() < limit {
        let (_, c) = chars[index];
        if !c.is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        let previous = start.checked_sub(1).map(|i| chars[i].1);
        let before = start.checked_sub(2).map(|i| chars[i].1);
        // Scan the whole run, joiners included, so a date is skipped as one token.
        let (end, joined, run_groups) = digit_run(&chars, start);
        let cue = digits::scale_cue(&text[byte(end)..])
            .or_else(|| digits::prefix_cue(&text[..byte(start)]));
        let settled = match (convention, cue) {
            (Some(text), Some(cue)) if text != cue => None,
            (text, cue) => cue.or(text),
        };
        let reading = digits::read(&run_groups, settled);
        let following = chars.get(end).map(|(_, c)| *c);
        let after = chars.get(end + 1).map(|(_, c)| *c);
        index = end;
        let glued_before = previous.is_some_and(is_word_char)
            || (matches!(previous, Some('-' | '/' | '.' | ':'))
                && before.is_some_and(is_word_char));
        let identifier_after = matches!(following, Some('-' | '_'))
            && after.is_some_and(|c| c.is_alphabetic())
            || (following.is_some_and(|c| c.is_ascii_alphabetic())
                && after.is_some_and(|c| c.is_ascii_digit()));
        let prefix_end =
            if previous.is_some_and(|c| is_minus(c) || c == '+' || triangle_sign(c).is_some()) {
                byte(start - 1)
            } else {
                byte(start)
            };
        let prefix = currency::before(&text[..prefix_end]);
        let pence_prefix = prefix.is_none() && pence_before(&text[..prefix_end]);
        if joined || (glued_before && prefix.is_none()) || identifier_after {
            continue;
        }
        let (parsed, decimals, grouped, unsure_run) = match reading {
            digits::Reading::Number {
                value,
                decimals,
                grouped,
                unsure,
                ..
            } => (value, decimals, grouped, unsure),
            digits::Reading::Skip => continue,
            digits::Reading::Unrecognized => {
                unsure.push((byte(start), byte(end)));
                continue;
            }
        };
        let run: String = chars[start..end].iter().map(|(_, c)| *c).collect();
        // Codes, not quantities: a leading zero (`005930`), or a six-digit
        // ticker in brackets or with an exchange suffix (`(990221)`, `990221.KS`).
        let ticker = run.len() == 6
            && run.bytes().all(|b| b.is_ascii_digit())
            && ((previous == Some('(') && following == Some(')'))
                || (following == Some('.') && after.is_some_and(|c| c.is_ascii_uppercase())));
        if code_like(&run) || ticker {
            continue;
        }
        let mut value = parsed;
        if unsure_run {
            unsure.push((byte(start), byte(end)));
        }
        let mut span_start = byte(start);
        let mut signed = false;
        // A sign can touch a CJK label. An ASCII identifier still needs a word boundary.
        if previous.is_some_and(|c| is_minus(c) || c == '+')
            && (prefix.is_some()
                || before.is_some_and(|c| {
                    is_hangul(c) || matches!(c, 'ぁ'..='ヿ' | '㐀'..='䶿' | '一'..='鿿')
                })
                || !before.is_some_and(|c| c.is_alphanumeric() || matches!(c, ')' | ']' | '%')))
        {
            if previous != Some('+') {
                value = -value;
            }
            span_start = byte(start - 1);
            signed = true;
        } else if let Some(mark) =
            previous.and_then(|mark| statement_triangle(mark, &text[..byte(start)]))
        {
            // Korean and Japanese statements print a loss as `△1,234`.
            value *= mark;
            span_start = byte(start - 1);
            signed = true;
        }
        let rest_start = byte(end);
        let (mut unit, length, bare_scale) = suffix_unit(&text[rest_start..], prefix.is_some());
        let suffix = match unit {
            Unit::Amount(_) => stated_currency(&text[rest_start..rest_start + length]),
            _ => None,
        };
        let mut currency = currency::contextual(suffix, prefix.map(|(currency, _)| currency));
        let before_number = text[..byte(start)].trim_end_matches(' ');
        let gap = byte(start) - before_number.len();
        // XBRL observation values are in the series' own base unit. A
        // retained JSON fragment often starts after the enclosing USD key.
        if unit == Unit::Plain && is_xbrl_value(text, byte(start), rest_start) {
            unit = Unit::Raw;
        }
        // Printed column labels such as "op USDm 50368" or "YoY pct 11.72".
        if unit == Unit::Plain && gap <= 2 {
            let token = before_number
                .rsplit(|c: char| !c.is_ascii_alphabetic())
                .next()
                .unwrap_or_default();
            if let Some((code, scale)) =
                currency::scaled_prefix(token).or_else(|| currency::thousands_prefix(token))
            {
                unit = Unit::Amount(scale);
                currency = Some(code);
            } else if checking_amount {
                unit = match token.to_ascii_lowercase().as_str() {
                    "pct" | "percent" => Unit::Percent,
                    "multiple" => Unit::Multiple,
                    _ => Unit::Plain,
                };
            }
        }
        if prefix.is_some() && unit == Unit::Plain {
            unit = Unit::Amount(1.0);
        }
        if pence_prefix && unit == Unit::Plain {
            unit = Unit::Amount(PENCE);
        }
        if unit == Unit::Amount(PENCE) {
            currency = Some("GBP");
        }
        // `mil` is a thousand in Portuguese and Spanish and a million in English.
        let word_after = text[rest_start..].trim_start_matches(UNIT_SPACES);
        if word_after
            .get(..3)
            .is_some_and(|word| word.eq_ignore_ascii_case("mil"))
            && !word_after[3..].starts_with(char::is_alphabetic)
        {
            unsure.push((byte(start), byte(end)));
        }
        let mut lead = start;
        if let Some((_, offset)) = prefix {
            let marker = text[offset..prefix_end].trim_end();
            if marker.ends_with(['$', '₩', '€', '£', '¥', '￦', '￥', '₹']) {
                span_start = span_start.min(offset);
                lead = chars[..start].partition_point(|&(at, _)| at < offset);
            }
            // An explicit sign before a currency prefix belongs to the amount.
            if let Some((at, sign)) = text[..offset].char_indices().next_back() {
                if !signed
                    && (is_minus(numeric_char(sign)) || matches!(sign, '+' | '＋'))
                    && !text[..at].ends_with(is_word_char)
                {
                    if !matches!(sign, '+' | '＋') {
                        value = -value;
                    }
                    span_start = at;
                    signed = true;
                }
            }
        }
        let mut span_end = rest_start + length;
        // An accounting negative: a grouped amount wholly in brackets
        // (`(1,234)`, `(₩1,234)`, `(1,234억원)`), never a share or a multiple.
        if !signed && lead > 0 && chars[lead - 1].1 == '(' && text[span_end..].starts_with(')') {
            let opening = byte(lead - 1);
            // SEC change columns print the percent sign in a separate cell
            // after the closing parenthesis, yielding `| (4)% |`.
            let accounting_percent = unit == Unit::Plain
                && text[..opening].trim_end_matches([' ', '\t']).ends_with('|')
                && text[span_end..]
                    .strip_prefix(")%")
                    .is_some_and(|rest| rest.trim_start_matches([' ', '\t']).starts_with('|'));
            let accounting_cell = text[..opening].trim_end_matches([' ', '\t']).ends_with('|')
                && text[span_end + 1..]
                    .trim_start_matches([' ', '\t'])
                    .starts_with('|');
            if accounting_percent
                || ((grouped || accounting_cell) && matches!(unit, Unit::Plain | Unit::Amount(_)))
            {
                value = -value;
                span_start = opening;
                span_end += 1;
                if accounting_percent {
                    unit = Unit::Percent;
                    span_end += 1;
                }
                signed = true;
            }
        }
        // A trailing minus (`1,234-`, `1,234−`) after a grouped or decimal amount.
        if !signed && (grouped || decimals > 0) {
            if let Some(sign) = text[span_end..].chars().next().filter(|c| is_minus(*c)) {
                let rest = &text[span_end + sign.len_utf8()..];
                if rest
                    .chars()
                    .next()
                    .is_none_or(|c| c.is_whitespace() || matches!(c, '|' | ')' | ',' | ';'))
                {
                    value = -value;
                    span_end += sign.len_utf8();
                    signed = true;
                }
            }
        }
        scanned.push(Scanned {
            currency_only: unit == Unit::Amount(1.0) && (prefix.is_some() || suffix.is_some()),
            currency: matches!(unit, Unit::Amount(_))
                .then_some(currency)
                .flatten(),
            direction_start: prefix.map_or(span_start, |(_, start)| start.min(span_start)),
            value,
            unit,
            start: span_start,
            end: span_end,
            bare_scale,
            signed,
            direction: None,
            decimals,
        });
    }
    // Join `1조 2,345억원`: a bare larger scale followed by a smaller Korean amount.
    let mut joined: Vec<Scanned> = Vec::with_capacity(scanned.len());
    for next in scanned {
        if let Some(last) = joined.last_mut() {
            let between = text.get(last.end..next.start).unwrap_or("x");
            if let (Some(large), Unit::Amount(small)) = (last.bare_scale, next.unit) {
                if small < large
                    && small > 1.0
                    && currencies_agree(last.currency, next.currency)
                    && between.chars().all(char::is_whitespace)
                    && between.chars().count() <= 1
                    && !next.signed
                {
                    last.value = last.value * large / small + last.value.signum() * next.value;
                    last.unit = Unit::Amount(small);
                    last.currency = currency::contextual(next.currency, last.currency);
                    last.end = next.end;
                    last.bare_scale = next.bare_scale;
                    last.decimals = next.decimals;
                    continue;
                }
            }
        }
        joined.push(next);
    }
    let figures: Vec<_> = joined
        .iter()
        .map(|found| direction::Figure {
            lead: found.direction_start,
            end: found.end,
            fixed: found.signed || found.value <= 0.0,
            rate: matches!(found.unit, Unit::Percent | Unit::Points | Unit::BasisPoints),
        })
        .collect();
    for (found, governed) in joined.iter_mut().zip(direction::governing(text, &figures)) {
        found.direction = governed;
    }
    joined
}

// A price heading can end in its currency on the line above the quote.
pub(crate) fn preceding_price_unit(text: &str, start: usize) -> Option<&str> {
    let from = text.floor_char_boundary(start.saturating_sub(240));
    let (earlier, _) = text[from..start].rsplit_once('\n')?;
    let line = earlier.trim_end().lines().next_back()?;
    let code = line.split_whitespace().next_back()?;
    (line
        .split_whitespace()
        .any(|word| word.eq_ignore_ascii_case("price"))
        && crate::finance_data::fx::is_currency_marker(code))
    .then_some(code)
}

fn text_numbers(text: &str, out: &mut Vec<Candidate>, amount: Option<&Printed>) {
    text_numbers_noting(text, out, amount, &mut Vec::new());
}

fn text_numbers_noting(
    text: &str,
    out: &mut Vec<Candidate>,
    amount: Option<&Printed>,
    unsure: &mut Vec<(usize, usize)>,
) {
    let scan = TextScan::new(
        text,
        MAX_CANDIDATES.saturating_sub(out.len()),
        amount.is_some(),
    );
    unsure.extend_from_slice(&scan.unsure);
    scan.candidates(out, amount);
}

#[cfg(test)]
thread_local! {
    /// Bytes this thread's [`TextScan`]s have read: what a bound on rescans is measured by.
    pub(crate) static TEXT_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What reading a text's numbers costs, done once: the numbers, the units
/// the text states for them and their table cells. Turning them into one
/// figure's candidates ([`TextScan::candidates`]) is the cheap part.
struct TextScan<'a> {
    text: &'a str,
    joined: Vec<Scanned>,
    stated: Vec<CellUnit<'a>>,
    cells: Vec<(u32, u32)>,
    unsure: Vec<(usize, usize)>,
}

impl<'a> TextScan<'a> {
    fn new(text: &'a str, limit: usize, checking_amount: bool) -> Self {
        #[cfg(test)]
        TEXT_SCANS.with(|scans| scans.set(scans.get() + text.len()));
        let mut unsure = Vec::new();
        let joined = scan_numbers_noting(text, limit, checking_amount, &mut unsure);
        let stated = stated_units(text, &joined, checking_amount);
        let cells = table_cells(text, &joined);
        Self {
            text,
            joined,
            stated,
            cells,
            unsure,
        }
    }

    fn candidates(&self, out: &mut Vec<Candidate>, amount: Option<&Printed>) {
        let text = self.text;
        for ((found, cell), &position) in self.joined.iter().zip(&self.stated).zip(&self.cells) {
            text_candidate(text, found, *cell, position, out, amount);
        }
    }
}

fn text_candidate(
    text: &str,
    found: &Scanned,
    cell: CellUnit<'_>,
    position: (u32, u32),
    out: &mut Vec<Candidate>,
    amount: Option<&Printed>,
) {
    {
        let CellUnit {
            unit: stated,
            measure,
            heading,
            outflow,
        } = cell;
        let price_heading = (found.unit == Unit::Plain)
            .then(|| preceding_price_unit(text, found.start))
            .flatten();
        let currency = currency::contextual(
            found.currency,
            heading.or(price_heading).and_then(stated_currency),
        );
        let stated = stated.or(price_heading.map(|_| Unit::Amount(1.0)));
        // A row or table stated in pence (`(GBX)`) is in pounds' hundredths.
        let currency = match (found.unit, stated) {
            (Unit::Plain, Some(Unit::Amount(PENCE))) => Some("GBP"),
            _ => currency,
        };
        let place = Place::Span {
            start: found.start,
            end: found.end,
        };
        let direction = if outflow && found.value < 0.0 {
            Some(Direction::Outflow)
        } else {
            found.direction
        };
        // A number printed bare keeps its plain reading beside the stated unit.
        let original = if let Some(printed) = amount {
            if matches!(measure, FilingMeasure::Shares | FilingMeasure::Count)
                || (measure == FilingMeasure::PerShare && printed.unit != Unit::Amount(1.0))
            {
                return;
            }
            if stated.is_some() {
                None
            } else if found.unit == Unit::Plain {
                // A year or numbered heading labels the following cells.
                let token = &text[found.start..found.end];
                if (token.len() == 4
                    && (1900.0..=2100.0).contains(&found.value)
                    && token.bytes().all(|c| c.is_ascii_digit()))
                    || enumerator(text, found)
                    || text[found.end..]
                        .trim_start_matches([' ', '|'])
                        .starts_with('%')
                {
                    return;
                }
                Some(unstated_amount_unit(printed, found.value))
            } else {
                Some(found.unit)
            }
        } else {
            (!found.currency_only || stated.is_none()).then_some(found.unit)
        };
        for unit in original.into_iter().chain(stated) {
            if out.len() < MAX_CANDIDATES {
                out.push(Candidate {
                    value: found.value,
                    unit,
                    place: place.clone(),
                    currency: matches!(unit, Unit::Amount(_))
                        .then_some(currency)
                        .flatten(),
                    inferred_scale: stated.is_none()
                        && !matches!(
                            measure,
                            FilingMeasure::Shares
                                | FilingMeasure::Count
                                | FilingMeasure::PerShare
                                | FilingMeasure::Percent
                        )
                        && (found.unit == Unit::Amount(1.0)
                            || (found.unit == Unit::Plain && amount.is_some())),
                    direction,
                    cell: Some(position),
                });
            }
        }
    }
}

/// Each number's run and column: numbers separated only by spacing, `|` or a
/// placeholder dash (`-`, `–`, `—`, which takes a column of its own) on one
/// line are cells of one row.
fn table_cells(text: &str, numbers: &[Scanned]) -> Vec<(u32, u32)> {
    let mut out = Vec::with_capacity(numbers.len());
    let (mut run, mut column) = (0u32, 0u32);
    for (index, number) in numbers.iter().enumerate() {
        if let Some(previous) = index.checked_sub(1).map(|at| &numbers[at]) {
            let gap = text.get(previous.end..number.start).unwrap_or("x");
            let separators = gap
                .chars()
                .all(|c| matches!(c, '|' | '-' | '–' | '—') || (c.is_whitespace() && c != '\n'));
            if separators {
                let dashes = gap
                    .split(|c: char| c.is_whitespace() || c == '|')
                    .filter(|cell| !cell.is_empty())
                    .count() as u32;
                column += 1 + dashes;
            } else {
                run += 1;
                column = 0;
            }
        }
        out.push((run, column));
    }
    out
}

/// For an amount with a magnitude word and no stated source scale, align
/// the most significant digits. The signed precision check decides whether
/// the aligned value actually rounds to the figure.
fn unstated_amount_unit(printed: &Printed, value: f64) -> Unit {
    let Unit::Amount(scale) = printed.unit else {
        return Unit::Plain;
    };
    if scale == 1.0 || value == 0.0 || printed.value == 0.0 {
        return printed.unit;
    }
    let shift = (printed.value.abs().log10() - value.abs().log10()).round() as i32;
    Unit::Amount(scale * 10f64.powi(shift))
}

/// How far a unit stated ahead of its numbers reaches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reach {
    /// A row label's unit (`배당금총액(원)`): the first run of numbers after
    /// it, before a line break, a sentence end or another label.
    Row,
    /// A table's unit (`(단위: 백만원)`): until a blank line, a sentence end
    /// or the next table's unit.
    Table,
    /// A filing states a scale with explicit exceptions. Read only clearly
    /// labelled monetary rows, leaving per-share and percentage cells alone.
    Filing,
}

/// A unit stated ahead of the numbers it applies to.
struct Heading {
    start: usize,
    end: usize,
    /// `None` for a table whose unit cannot be placed (`(단위: 원, %)`): it
    /// ends the table before it and states nothing.
    unit: Option<Unit>,
    reach: Reach,
    /// The heading's unit list names `%` beside another unit (`(단위 : 백만원, %)`):
    /// the table's decimal cells are rates as well as plain numbers.
    rates: bool,
}

/// Whether a unit list names `%` beside another unit.
fn lists_rates(units: &str) -> bool {
    units.contains('%') && units.contains([',', '、', '·'])
}

/// A row whose label pairs an expense with its opposite (`법인세비용(수익)`,
/// `Income tax expense (benefit)`, `금융수익(비용)`): a negative amount is the
/// opposite item, so a figure that names that item is positive.
pub(crate) fn reversible_row(label: &str) -> bool {
    let compact: String = label
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase();
    [
        "비용(수익)",
        "수익(비용)",
        "expense(benefit)",
        "benefit(expense)",
        "(benefit)expense",
        "(expense)benefit",
    ]
    .iter()
    .any(|pair| compact.contains(pair))
}

fn is_hangul(c: char) -> bool {
    ('\u{ac00}'..='\u{d7a3}').contains(&c)
}

/// The rest of a table's unit statement after its marker (`단위: 백만원`,
/// `단위 : 원`, `Unit: KRW million`).
fn table_marker(text: &str) -> Option<&str> {
    // ASCII lowercase keeps byte offsets.
    let lower = text.to_ascii_lowercase();
    ["단위", "単位", "单位", "單位", "units", "unit"]
        .iter()
        .find_map(|marker| {
            let rest = lower.strip_prefix(marker)?.trim_start();
            let after = rest.strip_prefix([':', '：'])?;
            Some(text[text.len() - after.len()..].trim_start())
        })
}

/// The unit a bracket states (`(원)`, `(%)`, `(백만원)`, `(단위: 백만원)`,
/// `(in KRW millions)`) and how far it reaches. A row label names its unit
/// in words: a number, a lone letter (`(x)`, `(a)`) or a list (`(원, %)`)
/// is not one. A table's list of units or other words leaves it unplaced.
fn bracket_unit(content: &str) -> Option<(Option<Unit>, Reach)> {
    let content = content.trim();
    let placed = |text: &str| {
        let unit = (!ungrouped(text).contains([',', '、', '·']))
            .then(|| Unit::of_line(Some(text)).ok())
            .flatten();
        unit.filter(|unit| *unit != Unit::Plain)
    };
    let normalized = content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
        .replace("per-share", "per share");
    let dollars = normalized
        .strip_prefix("dollars in ")
        .or_else(|| normalized.strip_prefix("$ in "));
    let declaration = dollars
        .or_else(|| normalized.strip_prefix("in "))
        .unwrap_or(&normalized);
    if let Some((scale, exceptions)) = declaration
        .split_once(", except ")
        .or_else(|| declaration.split_once(" except "))
    {
        if matches!(
            exceptions,
            "percentages"
                | "share data"
                | "per share data"
                | "per share amounts"
                | "percentages and per share data"
                | "percentages and per share amounts"
                | "number of shares, which are reflected in thousands, and per share amounts"
        ) {
            return Some((english_scale(scale).map(Unit::Amount), Reach::Filing));
        }
        return Some((None, Reach::Table));
    }
    if let Some(scale) = dollars.and_then(english_scale) {
        return Some((Some(Unit::Amount(scale)), Reach::Filing));
    }
    let table = table_marker(content).map(str::to_owned).or_else(|| {
        let (marker, rest) = content.split_once(char::is_whitespace)?;
        let rest = rest.trim_start();
        // `(in KRW millions)`, `(em R$ milhões)`.
        if marker.eq_ignore_ascii_case("in") || marker.eq_ignore_ascii_case("em") {
            return Some(rest.to_owned());
        }
        // `(₹ in crore)`: a currency, then `in` and the scale.
        let (word, scale) = rest.split_once(char::is_whitespace)?;
        (word.eq_ignore_ascii_case("in") && currency::exact(marker).is_some())
            .then(|| format!("{marker} {}", scale.trim_start()))
    });
    if let Some(rest) = table {
        return Some((placed(&rest), Reach::Table));
    }
    let letter = content.len() == 1 && content.bytes().all(|b| b.is_ascii_alphabetic());
    if content.chars().count() > 16 || content.contains(|c: char| c.is_ascii_digit()) || letter {
        return None;
    }
    placed(content).map(|unit| (Some(unit), Reach::Row))
}

/// The bytes of a Korean scale and currency at the start of `word`
/// (`십억원이다` → `십억원`), and whether a particle follows them.
fn korean_unit(word: &str) -> Option<(usize, bool)> {
    let scale = CJK_SCALES
        .iter()
        .find(|(scale, _)| word.starts_with(scale))
        .map_or(0, |(scale, _)| scale.len());
    let length = scale + currency::leading(&word[scale..]).map_or(0, |(_, length)| length);
    let particle = &word[length..];
    (length > 0 && particle.chars().all(is_hangul)).then_some((length, !particle.is_empty()))
}

/// The bytes of `word` that are a unit word (`million`, `KRW`, `%`, `십억`,
/// `1,000원`, `원` in `원이라고`), and whether the unit words end after it (a
/// particle or punctuation follows).
fn unit_word(word: &str) -> Option<(usize, bool)> {
    let body = word.trim_end_matches(|c: char| {
        !c.is_alphanumeric() && !matches!(c, '%' | '％' | '$' | '₩' | '€' | '£' | '¥' | '￦' | '￥')
    });
    let ends = body.len() < word.len();
    // A multiplier, alone or glued to a Korean unit (`1,000원`).
    let digits = body
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b',')
        .count();
    if digits > 0 {
        power_of_ten(&ungrouped(&body[..digits]))?;
        if digits == body.len() {
            return Some((digits, ends));
        }
        let (length, particle) = korean_unit(&body[digits..])?;
        return Some((digits + length, ends || particle));
    }
    let core = body.trim_end_matches(is_hangul);
    if core.is_empty() {
        return korean_unit(body).map(|(length, particle)| (length, ends || particle));
    }
    let lower = core.to_lowercase();
    let unit = english_scale(&lower).is_some()
        || currency::exact(core).is_some()
        || matches!(
            lower.as_str(),
            "%" | "％" | "percent" | "pct" | "%p" | "pp" | "bp" | "bps" | "of"
        );
    unit.then_some((core.len(), ends || core.len() < body.len()))
}

/// A unit written in words at the start of `text` (`십억 원이라고 알렸다`,
/// `백만원 과 목`): the unit, the bytes through its last unit word, and
/// whether a comma follows it, as in a list of units (`원, 주, %`).
fn unit_words(text: &str) -> Option<(Unit, usize, bool)> {
    // A unit is a few short words; never read further.
    let text = &text[..text.char_indices().nth(40).map_or(text.len(), |(at, _)| at)];
    let mut phrase = String::new();
    let (mut offset, mut consumed, mut list) = (0, 0, false);
    for _ in 0..5 {
        let rest = &text[offset..];
        let start = offset + rest.len() - rest.trim_start().len();
        let tail = &text[start..];
        if let Some((_, length)) =
            currency::leading(tail).filter(|&(_, length)| tail[..length].contains(' '))
        {
            phrase.push(' ');
            phrase.push_str(&tail[..length]);
            consumed = start + length;
            offset = consumed;
            continue;
        }
        let word = tail.split(char::is_whitespace).next().unwrap_or("");
        let Some((length, ends)) = unit_word(word).filter(|_| !word.is_empty()) else {
            break;
        };
        phrase.push(' ');
        phrase.push_str(&word[..length]);
        consumed = start + length;
        offset = start + word.len();
        if ends {
            list = word[length..].starts_with([',', '、']);
            break;
        }
    }
    match Unit::of_line(Some(&phrase)) {
        Ok(Unit::Plain) | Err(_) => None,
        Ok(unit) => Some((unit, consumed, list)),
    }
}

/// Whether nothing but spacing or a cell separator follows a number: a
/// number glued to a word (`18기`, `1,820명`) has a counter of its own.
fn bare(text: &str, end: usize) -> bool {
    let mut after = text[end..].chars();
    match after.next() {
        None => true,
        Some('.') => after.next().is_none_or(char::is_whitespace),
        Some(c) => c.is_whitespace() || matches!(c, ',' | ';' | '|'),
    }
}

/// An item's number (`4. 시가배당율`, `2) 배당종류`): one or two digits after
/// a space, then `.` or `)` and a space.
fn enumerator(text: &str, number: &Scanned) -> bool {
    let run = &text[number.start..number.end];
    let mut after = text[number.end..].chars();
    run.len() <= 2
        && run.bytes().all(|b| b.is_ascii_digit())
        && text[..number.start]
            .chars()
            .next_back()
            .is_none_or(char::is_whitespace)
        && matches!(after.next(), Some('.' | ')'))
        && after.next().is_some_and(char::is_whitespace)
}

/// Whether `gap` ends a sentence: a full stop before a space or the end
/// (`입니다.`, `67,500.`), never a decimal point or an item's number (`4.`).
fn ends_sentence(text: &str, gap: std::ops::Range<usize>) -> bool {
    text[gap.clone()].char_indices().any(|(offset, c)| {
        let at = gap.start + offset;
        if !matches!(c, '.' | '!' | '?' | '。')
            || !text[at + c.len_utf8()..]
                .chars()
                .next()
                .is_none_or(char::is_whitespace)
        {
            return false;
        }
        let before = &text[..at];
        // An abbreviation or PDF dot leader can end a filing row label.
        if c == '.'
            && (before.ends_with("U.S") || before.ends_with("..."))
            && text[at + 1..].trim_start().starts_with(['|', '$'])
        {
            return false;
        }
        let digits = before.len() - before.trim_end_matches(|c: char| c.is_ascii_digit()).len();
        let item = (1..=2).contains(&digits)
            && before[..at - digits]
                .chars()
                .next_back()
                .is_none_or(char::is_whitespace);
        !item
            && before
                .chars()
                .next_back()
                .is_some_and(|c| !c.is_whitespace())
    })
}

/// Only unambiguous aggregate lines inherit a mixed filing heading. Row labels
/// such as "Basic" under earnings per share and unlabeled columns stay unscaled.
fn filing_amount_label(label: &str) -> bool {
    let lower = label.to_ascii_lowercase();
    let words = || lower.split(|c: char| !c.is_ascii_alphabetic());
    if lower.contains('%')
        || words().any(|word| {
            matches!(
                word,
                "per" | "margin" | "ratio" | "percent" | "growth" | "rate" | "yield"
            )
        })
    {
        return false;
    }
    words().any(|word| {
        matches!(
            word,
            "revenue"
                | "revenues"
                | "sales"
                | "income"
                | "profit"
                | "expense"
                | "expenses"
                | "cost"
                | "costs"
                | "loss"
                | "losses"
                | "fees"
                | "assets"
                | "liabilities"
                | "incentives"
        )
    })
}

#[derive(Clone, Copy, PartialEq)]
enum FilingMeasure {
    Unspecified,
    Money,
    Outflow,
    Shares,
    Count,
    PerShare,
    Percent,
}

fn filing_measure(label: &str, currency: Option<Currency>) -> FilingMeasure {
    let lower = label.to_ascii_lowercase();
    if lower.contains(['%', '％'])
        || lower
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|word| matches!(word, "percent" | "percentage" | "percentages" | "pct"))
    {
        FilingMeasure::Percent
    } else if lower.contains("shares used")
        || lower.contains("shares outstanding")
        || lower.contains("number of shares")
        || lower.contains("shares issued")
        || lower.contains("weighted-average shares")
        || lower.contains("weighted average shares")
        || lower.contains("share count")
        || ["주식수", "주식 수", "株式数"]
            .iter()
            .any(|label| lower.contains(label))
    {
        FilingMeasure::Shares
    } else if lower.contains("headcount")
        || lower.contains("number of employees")
        || lower.trim_matches(|c: char| !c.is_ascii_alphabetic()) == "employees"
        || matches!(label.trim(), "직원" | "직원은" | "임직원" | "임직원은")
        || ["직원 수", "従業員数"]
            .iter()
            .any(|label| lower.contains(label))
    {
        FilingMeasure::Count
    } else if per_share_label(label) {
        FilingMeasure::PerShare
    } else if lower.trim_matches(|c: char| !c.is_ascii_alphabetic()) == "shares"
        || (currency.is_none()
            && lower
                .split(|c: char| !c.is_ascii_alphabetic())
                .any(|word| word == "shares"))
    {
        FilingMeasure::Shares
    } else if line_nature(last_sentence(label)) == Some(LineNature::Outflow) {
        FilingMeasure::Outflow
    } else if filing_amount_label(label) {
        FilingMeasure::Money
    } else {
        FilingMeasure::Unspecified
    }
}

/// The words of a label run after its last sentence end: a PDF row label can
/// follow a footnote (`… have been adjusted. Capital expenditures – TTM`).
fn last_sentence(label: &str) -> &str {
    label
        .char_indices()
        .rev()
        .find(|&(at, c)| {
            matches!(c, '.' | '!' | '?' | ';' | '。')
                && label[at + c.len_utf8()..].starts_with(char::is_whitespace)
        })
        .map_or(label, |(at, c)| &label[at + c.len_utf8()..])
}

/// Wording touching a figure that states a decline or a loss (`loss of`,
/// `감소`, `下跌`), read the same way as in a source.
pub(crate) fn states_fall(before: &str, after: &str) -> bool {
    direction::around(before, after) == Some(Direction::Fall)
}

/// A label naming a per-share figure (`EPS`, `per share`, `주당`, `每股`),
/// which a table's monetary scale never reaches.
pub(crate) fn per_share_label(label: &str) -> bool {
    let lower = label.to_lowercase();
    lower.contains("per share")
        || lower.contains("per-share")
        || ["주당", "株当たり", "株あたり", "每股"]
            .iter()
            .any(|label| lower.contains(label))
        || lower
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|word| word == "eps")
}

fn table_edge(c: char) -> bool {
    c == '|' || c.is_whitespace()
}

/// A PDF can separate "Net sales:" from "(1) Net sales by category:".
fn filing_section_continues(label: &str, next: &str, number_onward: &str) -> bool {
    let Some(label) = label.trim().strip_suffix(':') else {
        return false;
    };
    if next.trim_start_matches(table_edge) != "(" || !filing_amount_label(label) {
        return false;
    }
    let digits = number_onward
        .bytes()
        .take(2)
        .take_while(u8::is_ascii_digit)
        .count();
    let Some(heading) = number_onward[digits..]
        .strip_prefix(')')
        .filter(|_| digits > 0)
    else {
        return false;
    };
    let heading = heading
        .lines()
        .next()
        .unwrap_or_default()
        .trim_matches(table_edge);
    heading.ends_with(':')
        && heading
            .get(..label.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(label))
}

#[derive(Clone, Copy)]
struct CellUnit<'a> {
    unit: Option<Unit>,
    measure: FilingMeasure,
    heading: Option<&'a str>,
    /// The number's row label names an outflow, whatever the figure's unit.
    outflow: bool,
}

/// Units the text states apart from its plain numbers, one per number:
/// a row label's (`5. 배당금총액(원) 6,000,000,000`), a table's (`(단위:
/// 백만원)`) or words after one number (`184.6이고 단위는 십억 원`, `300
/// (원)`). Words describe only the number before them; a heading reaches
/// only bare numbers within its row or table, never an item's number.
fn stated_units<'a>(
    text: &'a str,
    numbers: &[Scanned],
    checking_amount: bool,
) -> Vec<CellUnit<'a>> {
    let mut stated = vec![
        CellUnit {
            unit: None,
            measure: FilingMeasure::Unspecified,
            heading: None,
            outflow: false,
        };
        numbers.len()
    ];
    if numbers.is_empty() {
        return stated;
    }
    let ends: Vec<usize> = numbers.iter().map(|number| number.end).collect();
    // The number whose end precedes `at` with only a short `gap` between,
    // and whether it is plain: a number with its own unit keeps it.
    let described = |at: usize, gap: &dyn Fn(&str) -> bool| {
        let index = ends.partition_point(|end| *end <= at).checked_sub(1)?;
        (at - ends[index] <= 16 && gap(&text[ends[index]..at]))
            .then_some((index, numbers[index].unit == Unit::Plain))
    };
    let spacing = |gap: &str| gap.chars().all(|c| matches!(c, ' ' | '\u{a0}'));
    // A glued particle, a comma or full stop, then spacing (`184.6이고 `).
    let particle = |gap: &str| {
        let rest = gap.trim_start_matches(is_hangul);
        gap.chars().count() - rest.chars().count() <= 3
            && spacing(rest.strip_prefix([',', '.']).unwrap_or(rest))
    };
    let mut headings: Vec<Heading> = Vec::new();
    for (at, open) in text.char_indices() {
        let close = match open {
            '(' => ')',
            '（' => '）',
            '[' => ']',
            _ => continue,
        };
        let inside = at + open.len_utf8();
        let Some(length) = text[inside..]
            .char_indices()
            .take_while(|(offset, _)| *offset <= 128)
            .find(|(_, c)| *c == close || matches!(c, '(' | '（' | '[' | '\n'))
            .filter(|(_, c)| *c == close)
            .map(|(offset, _)| offset)
        else {
            continue;
        };
        let content = &text[inside..inside + length];
        let Some((unit, mut reach)) = bracket_unit(content) else {
            continue;
        };
        if reach == Reach::Row && english_scale(&content.trim().to_ascii_lowercase()).is_some() {
            // "(Millions) | 2024 | 2023" is a table heading; "Revenue (millions)"
            // gives the unit only to that row.
            let before = text[..at].trim_end_matches([' ', '\t', '\u{a0}', '|']);
            if before.is_empty() || before.ends_with('\n') {
                reach = Reach::Table;
            }
        }
        let mut end = inside + length + close.len_utf8();
        // HTML extraction can put a paragraph break between a filing caption
        // and the Markdown table it introduces.
        let after_caption = text[end..].trim_start_matches([' ', '\t']);
        let after_caption = after_caption.strip_prefix(':').unwrap_or(after_caption);
        let next_line = after_caption.trim_start();
        let introduces_grid = after_caption[..after_caption.len() - next_line.len()].contains('\n')
            && next_line.starts_with('|');
        let table_scale = reach != Reach::Row
            || content
                .trim()
                .to_ascii_lowercase()
                .starts_with("dollars in ");
        if introduces_grid && table_scale && matches!(unit, Some(Unit::Amount(_))) {
            if reach == Reach::Row {
                reach = Reach::Table;
            }
            end = text.len() - next_line.len();
        } else if reach == Reach::Filing {
            let table = text[end..].trim_start();
            end = text.len() - table.len();
        }
        match described(at, &spacing) {
            // `300 (원)` states the unit of the number it follows.
            Some((index, plain)) if reach == Reach::Row => {
                if plain {
                    stated[index].unit = unit;
                    stated[index].heading = Some(content);
                }
            }
            _ => headings.push(Heading {
                start: at,
                end,
                unit,
                reach,
                rates: unit.is_none() && lists_rates(content),
            }),
        }
    }
    let mut line_at = 0;
    for line in text.split_inclusive('\n') {
        let head = line.trim_start_matches(table_edge);
        let caption = head
            .split('|')
            .next()
            .unwrap_or_default()
            .trim_end_matches([' ', '\r', '\n', ':']);
        if caption
            .get(..3)
            .is_some_and(|start| start.eq_ignore_ascii_case("in "))
        {
            if let Some((unit @ Some(Unit::Amount(_)), reach)) = bracket_unit(caption) {
                // A PDF can put its monetary caption in the first table cell
                // without parentheses or a separate unit marker.
                if reach == Reach::Filing || line.trim_start().starts_with('|') {
                    let start = line_at + line.len() - head.len();
                    headings.push(Heading {
                        start,
                        end: start + caption.len(),
                        unit,
                        reach,
                        rates: false,
                    });
                }
            }
        }
        line_at += line.len();
    }
    headings.sort_by_key(|heading| heading.start);
    let lower = text.to_ascii_lowercase();
    let markers = ["단위", "単位", "单位", "單位"]
        .into_iter()
        .flat_map(|marker| {
            text.match_indices(marker)
                .map(|(at, marker)| (at, marker.len()))
        })
        .chain(lower.match_indices("unit").filter_map(|(at, _)| {
            let length = if lower[at..].starts_with("units") {
                5
            } else {
                4
            };
            let boundary = |c: Option<char>| c.is_none_or(|c| !c.is_alphanumeric());
            (boundary(lower[..at].chars().next_back())
                && boundary(lower[at + length..].chars().next()))
            .then_some((at, length))
        }))
        .collect::<Vec<_>>();
    // Bracket headings never overlap and are in text order.
    let brackets = headings.len();
    for (at, length) in markers {
        let inside = headings[..brackets].partition_point(|heading| heading.start < at);
        if inside > 0 && at < headings[inside - 1].end {
            continue;
        }
        let after = &text[at + length..];
        let rest = after.trim_start_matches([' ', '\u{a0}']);
        if let Some(phrase) = rest.strip_prefix([':', '：']) {
            // `단위: 백만원` heads a table.
            let phrase_at = text.len() - phrase.len();
            let (unit, end) = match unit_words(phrase) {
                Some((unit, consumed, list)) => ((!list).then_some(unit), phrase_at + consumed),
                None => (None, phrase_at),
            };
            let listed = &phrase[..phrase
                .char_indices()
                .nth(40)
                .map_or(phrase.len(), |(at, _)| at)];
            headings.push(Heading {
                start: at,
                end,
                unit,
                reach: Reach::Table,
                rates: unit.is_none()
                    && lists_rates(listed.split([')', '\n']).next().unwrap_or_default()),
            });
            continue;
        }
        // `184.6이고 단위는 십억 원`, `184.6, units are KRW billion`.
        let phrase = ["는", "가"]
            .iter()
            .find_map(|word| after.strip_prefix(word))
            .or_else(|| {
                ["is ", "are "]
                    .iter()
                    .find(|word| {
                        rest.as_bytes()
                            .get(..word.len())
                            .is_some_and(|head| head.eq_ignore_ascii_case(word.as_bytes()))
                    })
                    .map(|word| &rest[word.len()..])
            });
        if let (Some(phrase), Some((index, true))) = (phrase, described(at, &particle)) {
            if let Some((unit, length, _)) = unit_words(phrase) {
                stated[index].unit = Some(unit);
                stated[index].heading = Some(&phrase[..length]);
            }
        }
    }
    headings.sort_by_key(|heading| heading.start);
    // The row's unit, with its numbers and the words before its first one.
    let mut row: Option<(Unit, usize, usize)> = None;
    let mut table: Option<Unit> = None;
    // The table's unit list names `%`: its decimal cells read as rates too.
    let mut rate_table = false;
    let mut mixed_filing = false;
    let mut columns = Vec::new();
    let mut table_label = None;
    let mut row_label = None;
    let mut section = FilingMeasure::Unspecified;
    let mut row_measure = FilingMeasure::Unspecified;
    let mut row_outflow = false;
    let mut headings = headings.into_iter().peekable();
    let mut cursor = 0;
    let mut previous_number = 0;
    let mut column = 0;
    let close_scopes = |gap: std::ops::Range<usize>,
                        row: &mut Option<(Unit, usize, usize)>,
                        table: &mut Option<Unit>,
                        rate_table: &mut bool,
                        mixed_filing: bool| {
        let between = &text[gap.clone()];
        let lines: Vec<&str> = between.split('\n').collect();
        let blank = lines.windows(3).any(|lines| {
            lines[1].trim().is_empty()
                && !(mixed_filing && filing_section_continues(lines[0], lines[2], &text[gap.end..]))
        });
        if blank || ends_sentence(text, gap) {
            *row = None;
            *table = None;
            *rate_table = false;
        } else if between.contains(['\n', ';']) {
            *row = None;
        } else if let Some((_, count, words)) = row {
            let found = between
                .split_whitespace()
                .filter(|word| word.contains(char::is_alphanumeric))
                .count();
            *words += found;
            if (*count > 0 && found > 0) || *words > 3 {
                *row = None;
            }
        }
    };
    for (index, number) in numbers.iter().enumerate() {
        let cell_gap = &text[previous_number..number.start];
        let cell_prefix = cell_gap.rsplit_once('\n').map_or(cell_gap, |(_, line)| {
            column = 0;
            line
        });
        column += cell_prefix.bytes().filter(|byte| *byte == b'|').count();
        previous_number = number.start;
        while let Some(heading) = headings.next_if(|heading| heading.start < number.start) {
            close_scopes(
                cursor.min(heading.start)..heading.start,
                &mut row,
                &mut table,
                &mut rate_table,
                mixed_filing,
            );
            let label = Some(text[heading.start..heading.end].trim());
            match heading.reach {
                Reach::Table | Reach::Filing => {
                    mixed_filing = heading.reach == Reach::Filing;
                    section = FilingMeasure::Unspecified;
                    row_measure = FilingMeasure::Unspecified;
                    table = heading.unit;
                    rate_table = heading.rates;
                    table_label = label;
                    let first = text[..heading.start].rfind('\n').map_or(0, |at| at + 1);
                    let caption_line = text[first..].lines().next().unwrap_or_default();
                    let line = if caption_line.trim_start().starts_with('|') {
                        caption_line
                    } else {
                        text[heading.end..]
                            .trim_start()
                            .lines()
                            .next()
                            .unwrap_or_default()
                    };
                    columns.clear();
                    if line.trim_start().starts_with('|') {
                        columns.extend(line.split('|').map(|cell| {
                            // The caption describes the table itself.
                            if cell.contains(", except ") {
                                FilingMeasure::Unspecified
                            } else {
                                filing_measure(cell, None)
                            }
                        }));
                    }
                    row = None;
                }
                Reach::Row => {
                    row = heading.unit.map(|unit| (unit, 0, 0));
                    row_label = label;
                }
            }
            cursor = cursor.max(heading.end);
        }
        let gap = cursor.min(number.start)..number.start;
        // In "Revenue (USD millions): 2024 245,122; 2023 211,915", the
        // years label successive values of the same metric. The separator
        // continues the row only when another year and amount follow it.
        if row.is_some()
            && matches!(
                text[gap.clone()].trim_matches([' ', '\t', '\u{a0}']),
                ":" | ";"
            )
            && text[number.start..number.end].len() == 4
            && number.unit == Unit::Plain
            && (1900.0..=2100.0).contains(&number.value)
            && numbers.get(index + 1).is_some_and(|next| {
                number.end < next.start && spacing(&text[number.end..next.start])
            })
        {
            cursor = number.end;
            continue;
        }
        let between = &text[gap.clone()];
        close_scopes(gap, &mut row, &mut table, &mut rate_table, mixed_filing);
        if table.is_none() && (section == FilingMeasure::Money || between.contains("\n\n")) {
            section = FilingMeasure::Unspecified;
        }
        if between.contains('\n') {
            row_measure = section;
        }
        // The nearest label before a number names its row, in any table or text.
        for line in between.split_inclusive('\n') {
            let label = line
                .trim_matches(table_edge)
                .split('|')
                .next()
                .unwrap_or_default()
                .trim();
            if label.chars().any(char::is_alphabetic) {
                let label = last_sentence(label);
                row_outflow =
                    line_nature(label) == Some(LineNature::Outflow) || reversible_row(label);
            }
        }
        stated[index].outflow = row_outflow;
        let governing_currency = number.currency.or_else(|| {
            row.and(row_label)
                .or(table.and(table_label))
                .and_then(stated_currency)
        });
        for line in between
            .split_inclusive('\n')
            .filter(|_| mixed_filing || checking_amount || table.is_some())
        {
            let mut cells = line.trim_matches(table_edge).split('|');
            let label = cells.next().unwrap_or_default().trim();
            let section_row = line.ends_with('\n')
                && line.trim_start().starts_with('|')
                && cells.all(|cell| cell.trim().is_empty());
            if label.chars().any(char::is_alphabetic) {
                let measure = filing_measure(label, governing_currency);
                if label.ends_with(':') || section_row {
                    section = if measure == FilingMeasure::Outflow {
                        FilingMeasure::Money
                    } else {
                        measure
                    };
                } else if measure != FilingMeasure::Unspecified {
                    section = FilingMeasure::Unspecified;
                }
                row_measure = if measure == FilingMeasure::Unspecified {
                    section
                } else {
                    measure
                };
            }
        }
        if mixed_filing && row_measure == FilingMeasure::Unspecified && number.currency.is_some() {
            row_measure = FilingMeasure::Money;
        }
        let column_measure = if table.is_some() && !columns.is_empty() {
            columns
                .get(column)
                .copied()
                .unwrap_or(FilingMeasure::Unspecified)
        } else {
            FilingMeasure::Unspecified
        };
        let excluded = |measure| {
            matches!(
                measure,
                FilingMeasure::Shares
                    | FilingMeasure::Count
                    | FilingMeasure::PerShare
                    | FilingMeasure::Percent
            )
        };
        let measure = if excluded(column_measure) {
            column_measure
        } else {
            row_measure
        };
        stated[index].measure = measure;
        if mixed_filing && table.is_some() && row_measure == FilingMeasure::Shares {
            stated[index].heading = table_label;
        }
        cursor = cursor.max(number.end);
        if enumerator(text, number) {
            row = None;
            continue;
        }
        let heading = row.map(|(unit, _, _)| unit).or_else(|| {
            let next_cell = text[number.end..].trim_start_matches([' ', '\t', '\u{a0}', '|']);
            table.filter(|unit| {
                !matches!(unit, Unit::Amount(_))
                    || (!excluded(measure)
                        && !next_cell.starts_with('%')
                        && (!mixed_filing
                            || matches!(measure, FilingMeasure::Money | FilingMeasure::Outflow)
                            || number.currency.is_some()))
            })
        });
        if stated[index].unit.is_none()
            && number.unit == Unit::Plain
            && column_measure == FilingMeasure::Percent
        {
            stated[index].unit = Some(Unit::Percent);
        }
        // `(단위 : 백만원, %)`: amounts are whole millions, rates have a decimal.
        if rate_table
            && stated[index].unit.is_none()
            && number.unit == Unit::Plain
            && text[number.start..number.end].contains('.')
        {
            stated[index].unit = Some(Unit::Percent);
        }
        if stated[index].unit.is_none()
            && bare(text, number.end)
            && (number.unit == Unit::Plain
                || (number.currency_only && matches!(heading, Some(Unit::Amount(_)))))
        {
            stated[index].unit = heading;
            if heading.is_some() {
                stated[index].heading = if row.is_some() {
                    row_label
                } else {
                    table_label
                };
            }
        }
        if stated[index].heading.is_none()
            && matches!(heading, Some(Unit::Amount(_)))
            && matches!(number.currency, Some("$" | "¥" | "元"))
        {
            stated[index].heading = if row.is_some() {
                row_label
            } else {
                table_label
            };
        }
        if let Some((_, count, _)) = &mut row {
            *count += 1;
        }
    }
    stated
}

/// The unit a structured row states for its numeric fields.
fn row_unit(row: &Map<String, Value>) -> Option<(Unit, Option<Currency>)> {
    let scale = row
        .get("scale")
        .and_then(|value| match value {
            Value::Number(number) => number.as_f64(),
            Value::String(text) => text.trim().parse().ok(),
            _ => None,
        })
        .filter(|scale| scale.is_finite() && *scale > 0.0)
        .unwrap_or(1.0);
    let currency = row
        .get("currency")
        .and_then(Value::as_str)
        .and_then(currency::structured);
    if let Some(unit) = row.get("unit").and_then(Value::as_str) {
        // "KRW/share" is a per-share amount in base units.
        let unit = unit.split('/').next().unwrap_or(unit);
        return Some(match Unit::of_line(Some(unit)) {
            Ok(Unit::Amount(found)) => (
                Unit::Amount(found * scale),
                currency::contextual(stated_currency(unit), currency),
            ),
            Ok(Unit::Plain) if currency.is_some() && matches!(unit.trim(), "" | "amount") => {
                (Unit::Amount(scale), currency)
            }
            Ok(Unit::Plain) | Err(_) => return None,
            Ok(other) => (other, None),
        });
    }
    currency.map(|code| (Unit::Amount(scale), Some(code)))
}

/// A code written with digits: a leading zero (`005930`, `00126380`).
fn code_like(text: &str) -> bool {
    text.len() >= 2 && text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit())
}

/// The sign a triangle mark gives the number after it: `△`, `▽` and `▼` mark
/// a negative (Korean statements print a loss as `△1,234`), `▲` a rise.
fn triangle_sign(mark: char) -> Option<f64> {
    match mark {
        '△' | '▽' | '▼' => Some(-1.0),
        '▲' => Some(1.0),
        _ => None,
    }
}

/// Minus signs printed before or after an amount: `-` (with its full-width
/// form, which [`numeric_char`] folds), `−`, `–`, `‒` and `﹣`.
fn is_minus(c: char) -> bool {
    matches!(c, '-' | '−' | '–' | '‒' | '﹣')
}

/// A triangle before a number in text. Japanese statements print a negative
/// as `▲1,234` as well as `△1,234`; elsewhere `▲` marks a rise.
fn statement_triangle(mark: char, before: &str) -> Option<f64> {
    let window = &before[before.floor_char_boundary(before.len().saturating_sub(512))..];
    if mark == '▲' && window.chars().any(|c| matches!(c, '\u{3041}'..='\u{30ff}')) {
        Some(-1.0)
    } else {
        triangle_sign(mark)
    }
}

/// A field whose whole value is one number (`"41,200"`, `"-3.1"`, `"−3.1"`,
/// the accounting negatives `"(1,234)"` and `"△1,234"`); dates, identifiers
/// with inner hyphens and codes with a leading zero are not.
fn field_number(text: &str) -> Option<f64> {
    let folded;
    let text = if text.chars().any(|c| numeric_char(c) != c) {
        folded = text.chars().map(numeric_char).collect::<String>();
        folded.as_str()
    } else {
        text
    }
    .trim();
    // A bracketed or marked number carries its sign in the mark, never a `-`.
    let (body, sign) = if let Some(inner) = text.strip_prefix('(').and_then(|t| t.strip_suffix(')'))
    {
        (inner.trim(), -1.0)
    } else if let Some(sign) = text.chars().next().and_then(triangle_sign) {
        let mark = text.chars().next().map_or(0, char::len_utf8);
        (text[mark..].trim_start(), sign)
    } else if let Some(unsigned) = text.strip_prefix(is_minus) {
        (unsigned, -1.0)
    } else if let Some(unsigned) = text.strip_suffix(is_minus) {
        (unsigned.trim_end(), -1.0)
    } else {
        (text, 1.0)
    };
    if body.is_empty()
        || code_like(body)
        || !body.starts_with(|c: char| c.is_ascii_digit())
        || !body
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, ',' | '.'))
        || body.matches('.').count() > 1
    {
        return None;
    }
    body.replace(',', "")
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
        .map(|value| value * sign)
}

/// Fields that name, date, order or locate a row rather than measure it:
/// codes (`ISU_SRT_CD`, `mksc_shrn_iscd`, `pdno`), filing and receipt numbers
/// (`rcept_no`), dates and times (`BAS_DD`, `filed_at`, `stck_cntg_hour`),
/// ids, offsets and revisions (`dataset_id`, `match_offset`, `revision`).
/// Their values are never numbers to match.
fn identifier_key(key: &str) -> bool {
    const EXACT: &[&str] = &[
        "id",
        "ids",
        "code",
        "symbol",
        "symb",
        "ticker",
        "isin",
        "cusip",
        "cik",
        "figi",
        "lei",
        "pdno",
        "date",
        "year",
        "quarter",
        "period",
        "time",
        "timestamp",
        "revision",
        "offset",
        "ord",
        // A statement fact's row and order and its scale multiplier
        // (`source_locator.row` 177 once matched "177억원").
        "row",
        "ordinal",
        "scale",
        "seq",
        "page",
        "index",
        "rank",
        "version",
        "digest",
        "hash",
        "url",
        "uri",
        "status",
    ];
    const SUFFIXES: &[&str] = &[
        "_cd",
        "_no",
        "_dd",
        "_dt",
        "_at",
        "_id",
        "_ids",
        "_code",
        "iscd",
        "pdno",
        "_date",
        "_time",
        "_hour",
        "_tm",
        "ymd",
        "yymm",
        "_ym",
        "_year",
        "_yr",
        "_offset",
        "_seq",
        "_ord",
        "_rank",
        "_index",
        "_idx",
        "_page",
        "_version",
        "_ver",
        "_revision",
        "_digest",
        "_hash",
        "_ref",
        "_url",
        "_ms",
    ];
    // camelCase names (`createdAtMs`, `matchOffset`, `datasetId`).
    const CAMEL: &[&str] = &[
        "Id", "Ids", "At", "Ms", "Date", "Time", "Offset", "Code", "No", "Ref", "Url", "Digest",
        "Revision",
    ];
    let lower = key.to_ascii_lowercase();
    EXACT.contains(&lower.as_str())
        || lower.starts_with("isu_")
        || SUFFIXES.iter().any(|suffix| lower.ends_with(suffix))
        || CAMEL.iter().any(|suffix| {
            key.strip_suffix(suffix)
                .and_then(|head| head.chars().next_back())
                .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

fn pointer_token(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

/// A declared field unit uses the same vocabulary as a stated unit in prose.
pub(crate) fn declared_field_unit(text: &str) -> Option<(Unit, Option<Currency>)> {
    let unit = Unit::of_line(Some(text)).ok()?;
    (unit != Unit::Plain).then(|| (unit, stated_currency(text)))
}

#[derive(Clone, Copy, Default)]
struct FieldUnits<'a> {
    unit: Option<(Unit, Option<Currency>)>,
    declared: Option<&'a Map<String, Value>>,
}

impl<'a> FieldUnits<'a> {
    fn in_object(self, object: &'a Map<String, Value>) -> Self {
        Self {
            unit: row_unit(object),
            declared: object
                .get("field_units")
                .and_then(Value::as_object)
                .or(self.declared),
        }
    }

    fn for_key(self, key: &str) -> Option<(Unit, Option<Currency>)> {
        let declared = self
            .declared
            .and_then(|units| units.get(key))
            .and_then(Value::as_str)
            .and_then(declared_field_unit);
        declared.or(self.unit)
    }
}

fn collect(
    value: &Value,
    units: FieldUnits<'_>,
    pointer: &mut String,
    out: &mut Vec<Candidate>,
    text_budget: &mut usize,
    amount: Option<&Printed>,
) {
    if out.len() >= MAX_CANDIDATES {
        return;
    }
    match value {
        Value::Number(number) => {
            let unit = units.unit;
            if let Some(value) = number.as_f64().filter(|value| value.is_finite()) {
                out.push(Candidate {
                    value,
                    currency: unit.and_then(|(_, currency)| currency),
                    unit: unit
                        .map(|(unit, _)| unit)
                        .or_else(|| amount.map(|printed| unstated_amount_unit(printed, value)))
                        .unwrap_or(Unit::Raw),
                    place: Place::Pointer(pointer.clone()),
                    inferred_scale: unit.is_none() && amount.is_some(),
                    direction: None,
                    cell: None,
                });
            }
        }
        Value::String(text) => {
            let bytes = text.len().min(*text_budget);
            if bytes == 0 {
                return;
            }
            *text_budget -= bytes;
            let mut end = bytes;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            let first = out.len();
            text_numbers(&text[..end], out, amount);
            for candidate in &mut out[first..] {
                candidate.place = Place::Pointer(pointer.clone());
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                let length = pointer.len();
                pointer.push('/');
                pointer.push_str(&index.to_string());
                collect(
                    item,
                    FieldUnits {
                        unit: None,
                        ..units
                    },
                    pointer,
                    out,
                    text_budget,
                    amount,
                );
                pointer.truncate(length);
            }
        }
        Value::Object(map) => {
            let row = units.in_object(map);
            let label = row_label(map);
            for (key, item) in map {
                if matches!(key.as_str(), "unit" | "scale" | "currency" | "field_units")
                    || identifier_key(key)
                {
                    continue;
                }
                let length = pointer.len();
                pointer.push('/');
                pointer.push_str(&pointer_token(key));
                let start = out.len();
                collect_field(key, item, row, pointer, out, text_budget, amount);
                mark_outflows(key, label, item, &mut out[start..]);
                pointer.truncate(length);
            }
        }
        _ => {}
    }
}

/// The line a structured row names for its generic value fields.
fn row_label(row: &Map<String, Value>) -> Option<&str> {
    [
        "label",
        "line_item",
        "metric",
        "concept",
        "account_nm",
        "item",
        "name",
    ]
    .iter()
    .find_map(|key| row.get(*key)?.as_str())
}

/// A field named for an outflow (`capital_expenditure`,
/// `investments_in_property_plant_and_equipment`), or a generic value whose
/// row label names one, gives its negative number the outflow direction.
fn mark_outflows(key: &str, label: Option<&str>, item: &Value, found: &mut [Candidate]) {
    if item.is_object()
        || item.is_array()
        || (item.is_string() && field_number_text(item).is_none())
    {
        return;
    }
    let named = match key {
        "value" | "val" | "amount" => label,
        _ => Some(key),
    };
    if named.and_then(line_nature) == Some(LineNature::Outflow) || named.is_some_and(reversible_row)
    {
        for candidate in found.iter_mut().filter(|candidate| candidate.value < 0.0) {
            candidate.direction = Some(Direction::Outflow);
        }
    }
}

fn field_number_text(item: &Value) -> Option<f64> {
    item.as_str().and_then(field_number)
}

/// One field of a row (`pointer` already names it), in the unit its key or
/// row states.
fn collect_field(
    key: &str,
    item: &Value,
    row: FieldUnits<'_>,
    pointer: &mut String,
    out: &mut Vec<Candidate>,
    text_budget: &mut usize,
    amount: Option<&Printed>,
) {
    let unit = row.for_key(key);
    // Providers often send row values as strings ("41,200").
    if let Some(value) = item.as_str().and_then(field_number) {
        if out.len() < MAX_CANDIDATES {
            out.push(Candidate {
                value,
                currency: unit.and_then(|(_, currency)| currency),
                unit: unit
                    .map(|(unit, _)| unit)
                    .or_else(|| amount.map(|printed| unstated_amount_unit(printed, value)))
                    .unwrap_or(Unit::Raw),
                place: Place::Pointer(pointer.clone()),
                inferred_scale: unit.is_none() && amount.is_some(),
                direction: None,
                cell: None,
            });
        }
    } else {
        let numeric = item.is_number().then_some(unit).flatten();
        let start = out.len();
        collect(
            item,
            FieldUnits {
                unit: numeric,
                ..row
            },
            pointer,
            out,
            text_budget,
            amount,
        );
        if item.is_string() {
            let row_currency = unit.and_then(|(_, currency)| currency);
            for candidate in &mut out[start..] {
                if matches!(candidate.unit, Unit::Amount(_)) {
                    candidate.currency = currency::contextual(candidate.currency, row_currency);
                }
            }
        }
    }
}

/// Units for one column, read from its own metadata and display labels.
fn column_unit(column: &Value) -> Option<(Unit, Option<Currency>)> {
    let declared = column.as_object().and_then(row_unit);
    let labels = ["unit", "label", "axis_title", "semantic_type", "id"]
        .into_iter()
        .filter_map(|key| column[key].as_str());
    let mut unit = declared;
    for label in labels {
        let label = label.replace('_', " ");
        let Ok(named) = Unit::of_line(Some(&label)) else {
            continue;
        };
        if named == Unit::Plain {
            continue;
        }
        let code = stated_currency(&label);
        unit = Some(match unit {
            None => (named, code),
            Some((Unit::Amount(current), currency)) if matches!(named, Unit::Amount(_)) => {
                let next = if current == 1.0
                    && column.get("scale").is_none()
                    && currencies_agree(currency, code)
                {
                    named
                } else {
                    Unit::Amount(current)
                };
                (next, currency::contextual(currency, code))
            }
            Some(known) => known,
        });
    }
    unit
}

fn column_descriptors(payload: &Value) -> Option<&Value> {
    [
        "/columns",
        "/metadata/columns",
        "/column_metadata",
        "/metadata/column_metadata",
    ]
    .into_iter()
    .find_map(|path| {
        payload
            .pointer(path)
            .filter(|value| value.is_array() || value.is_object())
    })
}

/// A query window supplies only its row values as evidence. Each numeric cell
/// takes its own column's unit, independently of the other series in the row.
pub(crate) fn query_candidates(payload: &Value) -> Vec<Candidate> {
    let Some(rows) = payload["rows"].as_array() else {
        return Vec::new();
    };
    let declared = payload.get("field_units").and_then(Value::as_object);
    let columns = column_descriptors(payload);
    let named_units: std::collections::BTreeMap<_, _> = match columns {
        Some(Value::Object(columns)) => columns
            .iter()
            .map(|(key, column)| (key.as_str(), column_unit(column)))
            .collect(),
        Some(Value::Array(columns)) => columns
            .iter()
            .filter_map(|column| {
                let key = column["id"].as_str().or_else(|| column["name"].as_str())?;
                Some((key, column_unit(column)))
            })
            .collect(),
        _ => std::collections::BTreeMap::new(),
    };
    let indexed = columns.and_then(Value::as_array).map(|columns| {
        columns
            .iter()
            .map(|column| {
                let key = column["id"]
                    .as_str()
                    .or_else(|| column["name"].as_str())
                    .unwrap_or_default();
                let dimension = identifier_key(key)
                    || matches!(
                        column["kind"].as_str(),
                        Some("date" | "datetime" | "boolean" | "string")
                    );
                (key, dimension, column_unit(column))
            })
            .collect::<Vec<_>>()
    });
    let mut out = Vec::new();
    let mut budget = MAX_TEXT_BYTES;
    for (index, row) in rows.iter().take(MAX_CANDIDATES).enumerate() {
        if out.len() == MAX_CANDIDATES {
            break;
        }
        if let Some(row) = row.as_object() {
            let stated = FieldUnits {
                unit: None,
                declared,
            }
            .in_object(row);
            let label = row_label(row);
            for (key, item) in row {
                if identifier_key(key)
                    || matches!(key.as_str(), "unit" | "currency" | "scale" | "field_units")
                {
                    continue;
                }
                let unit = named_units
                    .get(key.as_str())
                    .copied()
                    .flatten()
                    .or(stated.unit);
                let start = out.len();
                collect_field(
                    key,
                    item,
                    FieldUnits { unit, ..stated },
                    &mut format!("/rows/{index}/{}", pointer_token(key)),
                    &mut out,
                    &mut budget,
                    None,
                );
                mark_outflows(key, label, item, &mut out[start..]);
            }
        } else if let (Some(cells), Some(columns)) = (row.as_array(), &indexed) {
            for (column, (item, &(key, dimension, unit))) in cells.iter().zip(columns).enumerate() {
                if !dimension {
                    let start = out.len();
                    collect_field(
                        key,
                        item,
                        FieldUnits { unit, declared },
                        &mut format!("/rows/{index}/{column}"),
                        &mut out,
                        &mut budget,
                        None,
                    );
                    mark_outflows(key, None, item, &mut out[start..]);
                }
            }
        } else {
            collect(
                row,
                FieldUnits {
                    unit: None,
                    declared,
                },
                &mut format!("/rows/{index}"),
                &mut out,
                &mut budget,
                None,
            );
        }
    }
    out
}

/// Every number in a structured payload (bounded), each with its JSON Pointer.
/// Identifier, date and position fields are skipped.
pub fn data_candidates(payload: &Value) -> Vec<Candidate> {
    let mut out = Vec::new();
    let mut budget = MAX_TEXT_BYTES;
    collect(
        payload,
        FieldUnits::default(),
        &mut String::new(),
        &mut out,
        &mut budget,
        None,
    );
    out
}

/// A dated series contributes only its observation cells. Missing units
/// allow an exact digit match, while stated units govern conversion.
pub(crate) fn dated_observations(
    rows: &[Value],
    path: &str,
    field_units: &Map<String, Value>,
    printed: Option<&Printed>,
) -> Vec<Candidate> {
    let mut candidates = Vec::new();
    let mut remaining = MAX_CANDIDATES;
    for (index, row) in rows.iter().take(MAX_CANDIDATES).enumerate() {
        let Some(row) = row.as_object().filter(|row| row.contains_key("date")) else {
            continue;
        };
        for (series, observation) in row {
            if series == "date" {
                continue;
            }
            if remaining == 0 {
                return candidates;
            }
            remaining -= 1;
            let Some(value) = observation
                .as_f64()
                .or_else(|| observation.as_str().and_then(field_number))
            else {
                continue;
            };
            let stated = field_units
                .get(series)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|unit| !unit.is_empty());
            let unit = match stated {
                Some(unit) => match Unit::of_line(Some(unit)) {
                    Ok(Unit::Plain) if printed.is_some_and(|p| p.unit != Unit::Plain) => continue,
                    Ok(unit) => unit,
                    Err(_) => continue,
                },
                None => match printed {
                    None => Unit::Plain,
                    Some(p) if value == p.value => p.unit,
                    Some(_) => continue,
                },
            };
            candidates.push(Candidate {
                value,
                unit,
                currency: stated.and_then(stated_currency),
                place: Place::Pointer(format!("{path}/{index}/{}", pointer_token(series))),
                inferred_scale: stated.is_none(),
                direction: None,
                cell: None,
            });
        }
    }
    candidates
}

/// Fields that carry a result's content (a page's text, a passage, a row's
/// value) rather than describe it (status, sizes, offsets, retrieval times).
const CONTENT_KEYS: &[&str] = &[
    "content", "text", "passage", "passages", "body", "markdown", "excerpt", "value", "values",
];

fn collect_content(
    value: &Value,
    units: FieldUnits<'_>,
    pointer: &mut String,
    out: &mut Vec<Candidate>,
    text_budget: &mut usize,
    amount: Option<&Printed>,
) {
    if out.len() >= MAX_CANDIDATES {
        return;
    }
    match value {
        Value::Object(map) => {
            let row = units.in_object(map);
            for (key, item) in map {
                if key == "field_units" || identifier_key(key) {
                    continue;
                }
                let length = pointer.len();
                pointer.push('/');
                pointer.push_str(&pointer_token(key));
                if CONTENT_KEYS.contains(&key.to_ascii_lowercase().as_str()) {
                    collect_field(key, item, row, pointer, out, text_budget, amount);
                } else if item.is_object() || item.is_array() {
                    collect_content(item, row, pointer, out, text_budget, amount);
                }
                pointer.truncate(length);
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                let length = pointer.len();
                pointer.push('/');
                pointer.push_str(&index.to_string());
                collect_content(item, units, pointer, out, text_budget, amount);
                pointer.truncate(length);
            }
        }
        // A result that is only text is all content.
        Value::String(_) if pointer.is_empty() => {
            collect(
                value,
                FieldUnits::default(),
                pointer,
                out,
                text_budget,
                amount,
            );
        }
        _ => {}
    }
}

/// Numbers in a result's content fields only (bounded), never its metadata:
/// a page's `content`, a passage's `text`, a row's `value`.
pub fn content_candidates(payload: &Value, amount: Option<&Printed>) -> Vec<Candidate> {
    let mut out = Vec::new();
    let mut budget = MAX_TEXT_BYTES;
    collect_content(
        payload,
        FieldUnits::default(),
        &mut String::new(),
        &mut out,
        &mut budget,
        amount,
    );
    out
}

/// Every number printed in a passage, each with its byte range.
pub fn passage_candidates(text: &str) -> Vec<Candidate> {
    checked_passage_candidates(text, None)
}

pub fn checked_passage_candidates(text: &str, amount: Option<&Printed>) -> Vec<Candidate> {
    let mut end = text.len().min(MAX_TEXT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = Vec::new();
    text_numbers(&text[..end], &mut out, amount);
    out
}

/// Visit the original numeric tokens, including labelled share counts which a
/// currency check correctly excluded. Never describe an inferred scale as stated.
pub(crate) fn diagnostic_tokens(
    text: &str,
    mut visit: impl FnMut(Candidate, Option<&str>, Option<&str>),
) {
    let mut end = text.len().min(MAX_TEXT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let text = &text[..end];
    let scanned = scan_numbers(text, MAX_CANDIDATES, true);
    let cells = stated_units(text, &scanned, true);
    for (found, cell) in scanned.into_iter().zip(cells) {
        let token = &text[found.start..found.end];
        if enumerator(text, &found)
            || (found.unit == Unit::Plain
                && token.len() == 4
                && token.bytes().all(|b| b.is_ascii_digit())
                && (1900.0..=2100.0).contains(&found.value))
        {
            continue;
        }
        let measure = match cell.measure {
            FilingMeasure::Shares => Some("shares"),
            FilingMeasure::Count => Some("count"),
            FilingMeasure::PerShare => Some("per_share"),
            _ => None,
        };
        let candidate = Candidate {
            value: found.value,
            unit: cell.unit.unwrap_or(found.unit),
            currency: currency::contextual(found.currency, cell.heading.and_then(stated_currency)),
            inferred_scale: cell.unit.is_none() && found.unit == Unit::Amount(1.0),
            direction: if cell.outflow && found.value < 0.0 {
                Some(Direction::Outflow)
            } else {
                found.direction
            },
            cell: None,
            place: Place::Span {
                start: found.start,
                end: found.end,
            },
        };
        visit(candidate, measure, cell.heading);
    }
}

/// Candidates read as printed: an amount's number in its own scale (`52`
/// for `52억원`, `21000` for a row in KRW millions), for an input whose unit
/// nothing states.
pub fn as_printed(candidates: &[Candidate]) -> Vec<Candidate> {
    candidates
        .iter()
        .map(|candidate| Candidate {
            unit: match candidate.unit {
                Unit::Amount(_) => Unit::Plain,
                other => other,
            },
            ..candidate.clone()
        })
        .collect()
}

fn same(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-9 * a.abs().max(b.abs()).max(1.0)
}

/// The evidence value (as printed) that equals `observed`, read in the line's
/// `unit`, or `None`. The match is exact: the evidence's printed precision.
pub fn find(observed: f64, unit: Unit, payload: &Value) -> Option<f64> {
    if !observed.is_finite() {
        return None;
    }
    let target = unit.normalized(observed);
    data_candidates(payload).into_iter().find_map(|candidate| {
        let value = Unit::compare(unit, candidate.unit, candidate.value)?;
        same(value, target).then_some(candidate.value)
    })
}

/// A number as an answer prints it: the value in its printed unit and half a
/// unit of its last printed digit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Printed {
    pub value: f64,
    pub unit: Unit,
    pub precision: f64,
    pub(crate) currency: Option<Currency>,
    /// The figure carries its own sign (`+`, `-`, `−`, a triangle mark or
    /// accounting brackets), which a fall stated in words must agree with.
    pub signed: bool,
    /// The line the answer's own clause or table row names for the figure.
    pub(crate) line: Option<LineNature>,
    /// The answer's words state the unsigned figure as a loss, an outflow or
    /// a decline.
    pub(crate) falls: bool,
}

/// Leading digits with `,` grouping and one decimal point: the value, the
/// number of decimals, whether it was grouped, and the bytes it takes. A run
/// that continues as a date or identifier (`2026-03-18`, `2026.03.18`) is not
/// a number.
fn leading_number(text: &str) -> Option<(f64, usize, bool, usize)> {
    let bytes = text.as_bytes();
    if !bytes.first().is_some_and(u8::is_ascii_digit) {
        return None;
    }
    let mut end = 0;
    let mut decimals: Option<usize> = None;
    let mut grouped = false;
    while end < bytes.len() {
        let byte = bytes[end];
        let next_digit = bytes.get(end + 1).is_some_and(u8::is_ascii_digit);
        if byte.is_ascii_digit() {
            if let Some(count) = &mut decimals {
                *count += 1;
            }
            end += 1;
        } else if byte == b',' && next_digit && decimals.is_none() {
            grouped = true;
            end += 1;
        } else if byte == b'.' && next_digit && decimals.is_none() {
            decimals = Some(0);
            end += 1;
        } else if matches!(byte, b'.' | b'-' | b'/' | b':') && next_digit {
            return None;
        } else {
            break;
        }
    }
    let value = text[..end].replace(',', "").parse::<f64>().ok()?;
    Some((value, decimals.unwrap_or(0), grouped, end))
}

/// The text after a leading sign, whether the sign is a minus (`-`, `−`,
/// `–`), and whether there was one.
fn strip_sign(text: &str) -> (&str, bool, bool) {
    if let Some(rest) = text.strip_prefix(is_minus) {
        (rest, true, true)
    } else if let Some(rest) = text.strip_prefix('+') {
        (rest, false, true)
    } else {
        (text, false, false)
    }
}

/// What may follow an amount: nothing, a currency token, or "per share".
fn amount_tail(text: &str) -> Option<Option<Currency>> {
    let raw = text.trim();
    let lower = raw.to_ascii_lowercase();
    let text = lower
        .strip_suffix("per share")
        .or_else(|| lower.strip_suffix("a share"))
        .or_else(|| lower.strip_suffix("/share"))
        .unwrap_or(&lower)
        .trim();
    if text.is_empty() {
        Some(None)
    } else {
        currency::exact(&raw[..text.len()]).map(Some)
    }
}

/// Reads an answer's link text as one number with its unit (`8.4%`,
/// `₩452.3bn`, `4,523억 원`, `1조 2,300억원`, `-1.2pp`, `31.2x`, `$1.5 billion`,
/// `34,560,000`). Anything else is not a number: words, dates, tickers, a
/// year (`2026`) or a bare one-to-three-digit integer such as a numbered
/// citation (`1`).
pub fn parse_printed(text: &str) -> Option<Printed> {
    parse_with_unit(text, None)
}

/// A labelled cell or sentence states what a bare number measures, including
/// small integers that elsewhere could be numbered citation links.
pub(crate) fn parse_with_unit(
    text: &str,
    governing: Option<(Unit, Option<Currency>)>,
) -> Option<Printed> {
    let context = governing.and_then(|(_, currency)| currency);
    let governing = governing.map(|(unit, _)| unit);
    let normalized: String = text
        .chars()
        .map(|c| {
            if matches!(c, '\u{a0}' | '\u{202f}' | '\u{2009}') {
                ' '
            } else {
                numeric_char(c)
            }
        })
        .collect();
    let text = normalized.trim();
    if text.is_empty() || text.len() > 64 {
        return None;
    }
    // Accounting negatives: a grouped amount in brackets (`(1,234)`) or after
    // `△`; `▲` marks a rise.
    let (text, bracketed) = match text.strip_prefix('(').and_then(|t| t.strip_suffix(')')) {
        Some(inner) => (inner.trim(), inner.contains(',')),
        None => (text, false),
    };
    let (text, marked) = match text.chars().next().and_then(triangle_sign) {
        Some(sign) => (
            text[text.chars().next().map_or(0, char::len_utf8)..].trim_start(),
            Some(sign < 0.0),
        ),
        None => (text, None),
    };
    let (mut rest, mut negative, mut signed) = strip_sign(text);
    negative |= bracketed || marked == Some(true);
    signed |= bracketed || marked.is_some();
    let prefix = currency::leading(rest).map(|(code, length)| {
        let (after, minus, sign) = strip_sign(rest[length..].trim_start());
        negative |= minus;
        signed |= sign;
        rest = after.trim_start();
        code
    });
    let (first, mut decimals, grouped, length) = leading_number(rest)?;
    rest = &rest[length..];
    let prefix =
        if let Some((marker, length)) = currency_suffix(rest.trim_start_matches(UNIT_SPACES)) {
            let after = &rest.trim_start_matches(UNIT_SPACES)[length..];
            if leading_scale(after, true).is_some()
                || cjk_suffix(after.trim_start_matches(UNIT_SPACES)).is_some()
            {
                rest = after;
                currency::contextual(Some(marker), prefix)
            } else {
                prefix
            }
        } else {
            prefix
        };
    let mut currency = prefix;
    // Korean scales add up in strictly decreasing order (`1조 2,300억원`).
    let mut total = 0.0;
    let mut scale: Option<f64> = None;
    let mut component = first;
    loop {
        let after = rest.trim_start();
        let Some((word, found)) = CJK_SCALES.iter().find(|(word, _)| after.starts_with(word))
        else {
            break;
        };
        if scale.is_some_and(|previous| *found >= previous) {
            return None;
        }
        total += component * found;
        scale = Some(*found);
        rest = &after[word.len()..];
        let next = rest.trim_start();
        let Some((value, places, _, length)) = leading_number(next) else {
            break;
        };
        // The next component must carry its own, smaller scale.
        let tail = next[length..].trim_start();
        if !CJK_SCALES.iter().any(|(word, _)| tail.starts_with(word)) {
            return None;
        }
        component = value;
        decimals = places;
        rest = &next[length..];
    }
    let precision = 0.5 * 10f64.powi(-(decimals as i32));
    let sign = if negative { -1.0 } else { 1.0 };
    if let Some(scale) = scale {
        currency = currency::contextual(amount_tail(rest)?, prefix);
        return Some(Printed {
            value: sign * total / scale,
            unit: Unit::Amount(scale),
            currency: currency::contextual(currency, context),
            precision,
            signed,
            line: None,
            falls: false,
        });
    }
    let value = sign * first;
    let gap = rest.len() != rest.trim_start().len();
    let tail = rest.trim();
    let lower = tail.to_ascii_lowercase();
    let unit = match lower.as_str() {
        "" if currency.is_some() => Unit::Amount(1.0),
        "" => {
            // Years and small counts are labels or numbered citations.
            let digits = text.trim_start_matches(['-', '−', '–', '+']);
            if governing.is_none()
                && decimals == 0
                && !grouped
                && (digits.len() <= 3 || (digits.len() == 4 && (1900.0..=2100.0).contains(&first)))
            {
                return None;
            }
            Unit::Plain
        }
        "person" | "persons" | "people" | "명" if currency.is_none() => Unit::Plain,
        rate if currency.is_none() && rate_unit(rate).is_some() => rate_unit(rate)?,
        "x" if !gap && currency.is_none() => Unit::Multiple,
        "×" | "times" | "배" if currency.is_none() => Unit::Multiple,
        _ => {
            if let Some((found, length)) = leading_scale(rest, prefix.is_some()) {
                currency = currency::contextual(amount_tail(&rest[length..])?, prefix);
                Unit::Amount(found)
            } else {
                currency = currency::contextual(amount_tail(tail)?, prefix);
                Unit::Amount(1.0)
            }
        }
    };
    let unit = match unit {
        Unit::Plain => governing.unwrap_or(unit),
        Unit::Amount(1.0) => governing
            .filter(|u| matches!(u, Unit::Amount(_)))
            .unwrap_or(unit),
        _ => unit,
    };
    Some(Printed {
        value,
        unit,
        currency: matches!(unit, Unit::Amount(_))
            .then(|| currency::contextual(currency, context))
            .flatten(),
        precision,
        signed,
        line: None,
        falls: false,
    })
}

/// How a printed number stands against its evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Within half a unit of the printed last digit, at the same scale.
    Matched,
    /// Within precision after a scale or percent↔fraction conversion.
    Rounded,
    /// A calculation produced no value within precision.
    Differs,
    NotFound,
}

/// A candidate's value read in the printed unit, and whether reading it took a
/// scale or percent↔fraction conversion. A calculation's plain value may be
/// in the printed scale or in base units, so both are tried.
fn readings(printed: Unit, candidate: Unit, value: f64, calculated: bool) -> Vec<(f64, bool)> {
    use Unit::*;
    match (printed, candidate) {
        (Percent, Percent) | (Points, Points) | (BasisPoints, BasisPoints) => vec![(value, false)],
        (Percent, Plain | Raw) => vec![(value * 100.0, true)],
        (Points, BasisPoints) => vec![(value / 100.0, true)],
        (BasisPoints, Points) => vec![(value * 100.0, true)],
        (Multiple | Plain, Multiple | Plain | Raw) => vec![(value, false)],
        (Amount(a), Amount(b)) if same(a, b) => vec![(value, false)],
        (Amount(a), Amount(b)) => vec![(value * b / a, true)],
        (Amount(a), Raw) if same(a, 1.0) => vec![(value, false)],
        (Amount(a), Raw) => vec![(value / a, true)],
        (Amount(a), Plain) if calculated => vec![(value, false), (value / a, true)],
        _ => Vec::new(),
    }
}

/// The power of ten of a stated monetary scale.
fn decimal_scale(scale: f64) -> Option<i16> {
    let power = scale.log10().round();
    (scale.is_finite() && (0.0..=18.0).contains(&power) && same(10f64.powi(power as i32), scale))
        .then_some(power as i16)
}

/// An exact change of stated monetary scale, excluding the digit-alignment
/// fallback used for passage amounts whose scale is absent.
pub(crate) fn exact_scale_conversion(printed: &Printed, source: &Candidate) -> Option<(i16, i16)> {
    if source.inferred_scale && !(source.unit == Unit::Amount(1.0) && source.currency.is_some()) {
        return None;
    }
    let Unit::Amount(answer) = printed.unit else {
        return None;
    };
    let from = match source.unit {
        Unit::Amount(scale) => scale,
        Unit::Raw => 1.0,
        _ => return None,
    };
    let value = source.value_for(printed) * (from / answer);
    let slack = 4.0 * f64::EPSILON * value.abs().max(printed.value.abs()).max(1.0);
    if !value.is_finite() || (value - printed.value).abs() > slack {
        return None;
    }
    let (from, answer) = (decimal_scale(from)?, decimal_scale(answer)?);
    (from != answer).then_some((from, answer))
}

/// The same printed digits and currency agree even when only one side says
/// how they were scaled. Raw observations can be read in base units for
/// exact conversions, but their digits alone do not state a scale.
pub(crate) fn unstated_scale(
    printed: &Printed,
    source: &Candidate,
) -> Option<crate::domain::answer_checks::UnstatedScale> {
    use crate::domain::answer_checks::UnstatedScale;
    if printed.value != source.value_for(printed)
        || !printed.value.is_finite()
        || !currencies_agree(printed.currency, source.currency)
    {
        return None;
    }
    match (printed.unit, source.unit) {
        (Unit::Amount(a), _)
            if a != 1.0
                && (source.inferred_scale || matches!(source.unit, Unit::Plain | Unit::Raw)) =>
        {
            Some(UnstatedScale::Source)
        }
        (Unit::Plain | Unit::Amount(1.0), Unit::Amount(b))
            if b != 1.0 && !source.inferred_scale =>
        {
            Some(UnstatedScale::Answer)
        }
        _ => None,
    }
}

/// Checks a printed number against evidence candidates. Returns the verdict
/// and the index of the candidate it rests on: the match, or for `Differs` the
/// nearest compatible value. `calculated` candidates come from a `calculate`
/// result (values first, then inputs).
pub fn check(
    printed: &Printed,
    candidates: &[Candidate],
    calculated: bool,
) -> (Verdict, Option<usize>) {
    check_with_scale_policy(printed, candidates, calculated, false)
}

/// A citation can report equal digits with an unknown scale, including when
/// citing a calculation. Calculation inputs still use the strict checker.
pub(crate) fn check_citation(
    printed: &Printed,
    candidates: &[Candidate],
    calculated: bool,
) -> (Verdict, Option<usize>) {
    check_with_scale_policy(printed, candidates, calculated, true)
}

fn check_with_scale_policy(
    printed: &Printed,
    candidates: &[Candidate],
    calculated: bool,
    allow_unstated_scale: bool,
) -> (Verdict, Option<usize>) {
    // The first candidate of the best tier wins. The figure in the source's
    // own sign and stated scale, exact or rounded, outranks one read through
    // a sign the source states apart from its digits (an outflow row, a fall
    // in words). Both outrank a scale inferred from the digits alone, where
    // a sign the source states still comes first.
    const EXACT_CONVERSION: usize = 0;
    const SAME_DIGITS: usize = 1;
    const ROUNDED: usize = 2;
    const FLIPPED_MATCH: usize = 3;
    const FLIPPED_CONVERSION: usize = 4;
    const FLIPPED_ROUNDED: usize = 5;
    const FLIPPED_INFERRED: usize = 6;
    const INFERRED: usize = 7;
    let mut tiers: [Option<(Verdict, usize)>; 8] = [None; 8];
    let mut nearest: Option<(f64, usize)> = None;
    for (index, candidate) in candidates.iter().enumerate() {
        if !currencies_agree(printed.currency, candidate.currency) {
            continue;
        }
        // A figure's own sign meets a fall the evidence states in words; an
        // unsigned figure compares the magnitude, its own words stating the fall.
        let stated = candidate.value_for(printed);
        let flipped = stated != candidate.value;
        if allow_unstated_scale && unstated_scale(printed, candidate).is_some() {
            tiers[if flipped { FLIPPED_MATCH } else { SAME_DIGITS }]
                .get_or_insert((Verdict::Matched, index));
            continue;
        }
        if allow_unstated_scale
            && candidate.unit == Unit::Plain
            && candidates.get(index + 1).is_some_and(|next| {
                next.place == candidate.place && unstated_scale(printed, next).is_some()
            })
        {
            continue;
        }
        let candidate_unit = if printed.unit == Unit::Plain
            && candidate.unit == Unit::Amount(1.0)
            && candidate.currency.is_some_and(currency::can_support_bare)
        {
            Unit::Plain
        } else {
            candidate.unit
        };
        for (value, converted) in readings(printed.unit, candidate_unit, stated, calculated) {
            if !value.is_finite() {
                continue;
            }
            let gap = (value - printed.value).abs();
            let epsilon = if matches!(printed.unit, Unit::Amount(_)) {
                4.0 * f64::EPSILON
            } else {
                1e-9
            };
            let slack = epsilon * value.abs().max(printed.value.abs()).max(1.0);
            // At an exact monetary midpoint only the digit rounded away from
            // zero is correct. Preserve the earlier interval rule for ratios.
            let midpoint = matches!(printed.unit, Unit::Amount(_))
                && gap > slack
                && (gap - printed.precision).abs() <= slack;
            if gap <= printed.precision + slack && (!midpoint || printed.value.abs() > value.abs())
            {
                let tier = match (converted, flipped) {
                    (false, false) => return (Verdict::Matched, Some(index)),
                    (false, true) => (FLIPPED_MATCH, Verdict::Matched),
                    (true, _) if exact_scale_conversion(printed, candidate).is_some() => (
                        if flipped {
                            FLIPPED_CONVERSION
                        } else {
                            EXACT_CONVERSION
                        },
                        Verdict::Rounded,
                    ),
                    (true, _) => (
                        match (candidate.inferred_scale, flipped) {
                            (false, false) => ROUNDED,
                            (false, true) => FLIPPED_ROUNDED,
                            (true, false) => INFERRED,
                            (true, true) => FLIPPED_INFERRED,
                        },
                        Verdict::Rounded,
                    ),
                };
                tiers[tier.0].get_or_insert((tier.1, index));
            }
            let relative = gap / printed.value.abs().max(1e-12);
            if nearest.is_none_or(|(best, _)| relative < best) {
                nearest = Some((relative, index));
            }
        }
    }
    if let Some((verdict, index)) = tiers.into_iter().flatten().next() {
        return (verdict, Some(index));
    }
    if calculated {
        let fallback = (!candidates.is_empty()).then_some(0);
        return (
            Verdict::Differs,
            nearest.map(|(_, index)| index).or(fallback),
        );
    }
    (Verdict::NotFound, None)
}

/// A material figure a statement prints (an amount, a rate), read as an
/// answer prints a number, with its byte range in the statement.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Stated {
    /// Signed by the statement's own sign or direction word, when it has one.
    pub printed: Printed,
    pub start: usize,
    pub end: usize,
    /// A sign, accounting brackets or a direction word came with it.
    pub explicit: bool,
    /// Its digits and scale word read only one way.
    pub sure: bool,
}

/// The material figures `text` states: currency amounts, counts with a scale
/// word, percentages, points and basis points. Bare numbers (years, ordinals,
/// counts) and codes are not figures. `unrecognized` says whether a run of
/// digits had no shape the scanner reads.
pub(crate) fn stated_figures(text: &str) -> (Vec<Stated>, bool) {
    let mut unsure = Vec::new();
    let end = text.floor_char_boundary(text.len().min(MAX_TEXT_BYTES));
    let text = &text[..end];
    let scanned = scan_numbers_noting(text, MAX_CANDIDATES, false, &mut unsure);
    let mut figures = Vec::new();
    for found in &scanned {
        let material = match found.unit {
            Unit::Amount(scale) => scale != 1.0 || found.currency.is_some(),
            Unit::Percent | Unit::Points | Unit::BasisPoints => true,
            Unit::Plain | Unit::Raw | Unit::Multiple => false,
        };
        if !material {
            continue;
        }
        let explicit = found.signed || found.direction.is_some();
        let value = match found.direction {
            Some(Direction::Fall) if !found.signed => -found.value.abs(),
            _ => found.value,
        };
        let sure = !unsure
            .iter()
            .any(|&(start, end)| start < found.end && found.start < end);
        figures.push(Stated {
            printed: Printed {
                value,
                unit: found.unit,
                precision: 0.5 * 10f64.powi(-(found.decimals as i32)),
                currency: found.currency,
                signed: explicit,
                line: None,
                falls: false,
            },
            start: found.start,
            end: found.end,
            explicit,
            sure,
        });
    }
    let unrecognized = unsure.iter().any(|&(start, end)| {
        !scanned
            .iter()
            .any(|found| found.start < end && start < found.end)
    });
    (figures, unrecognized)
}

/// A passage a figure is checked against, read as the answer path reads
/// one. Its numbers are scanned once, however many figures are checked.
pub(crate) struct FigurePassage<'a> {
    text: &'a str,
    /// Scans for a stated amount and for any other figure, each made once.
    amount: std::cell::OnceCell<TextScan<'a>>,
    other: std::cell::OnceCell<TextScan<'a>>,
}

impl<'a> FigurePassage<'a> {
    pub(crate) fn new(text: &'a str) -> Self {
        let end = text.floor_char_boundary(text.len().min(MAX_TEXT_BYTES));
        Self {
            text: &text[..end],
            amount: std::cell::OnceCell::new(),
            other: std::cell::OnceCell::new(),
        }
    }

    pub(crate) fn text(&self) -> &'a str {
        self.text
    }

    /// The passage's candidates for one figure, and the ranges it could not
    /// read one way. The text is scanned at most once per kind of figure.
    pub(crate) fn candidates(
        &self,
        amount: Option<&Printed>,
    ) -> (Vec<Candidate>, &[(usize, usize)]) {
        let cell = if amount.is_some() {
            &self.amount
        } else {
            &self.other
        };
        let scan = cell.get_or_init(|| TextScan::new(self.text, MAX_CANDIDATES, amount.is_some()));
        let mut out = Vec::new();
        scan.candidates(&mut out, amount);
        (out, &scan.unsure)
    }
}

/// How a stated figure stands against a passage's numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FigureMatch {
    /// Equal, after a scale or unit conversion.
    Matched,
    /// Within half a unit of the stated last digit (the answer rule).
    Rounded,
    /// No number matches, and one of the same kind and currency equals the
    /// figure times a power of ten from 10^-6 to 10^6 other than one, or its
    /// negation where both carry a sign or direction word.
    Differs,
    NotFound,
}

/// The largest power of ten a wrong magnitude is read across.
const MAGNITUDE_REACH: i32 = 6;

/// Compares `stated` with a passage's `candidates`. Returns the verdict and
/// the candidate it rests on. A candidate in an `unsure` range, or whose
/// scale only its digits suggest, can match but never makes a `Differs`.
pub(crate) fn match_figure(
    stated: &Stated,
    candidates: &[Candidate],
    unsure: &[(usize, usize)],
) -> (FigureMatch, Option<usize>) {
    let printed = &stated.printed;
    let mut rounded = None;
    let mut differs = None;
    for (index, candidate) in candidates.iter().enumerate() {
        if !currencies_agree(printed.currency, candidate.currency) {
            continue;
        }
        let explicit = candidate.value < 0.0 || candidate.direction.is_some();
        let signed = match candidate.direction {
            Some(Direction::Fall) if candidate.value > 0.0 => -candidate.value,
            _ => candidate.value,
        };
        let both = stated.explicit && explicit;
        let (target, value) = if both {
            (printed.value, signed)
        } else {
            (printed.value.abs(), signed.abs())
        };
        let same_kind = match (printed.unit, candidate.unit) {
            (Unit::Amount(_), Unit::Amount(_)) => {
                printed.currency.is_some() == candidate.currency.is_some()
            }
            (stated, found) => stated == found,
        };
        // A currency printed with no scale word states its scale, as for
        // `exact_scale_conversion`; only digits alone infer one.
        let inferred = candidate.inferred_scale
            && !(candidate.unit == Unit::Amount(1.0) && candidate.currency.is_some());
        let sure_candidate = !inferred
            && match candidate.place {
                Place::Span { start, end } => {
                    !unsure.iter().any(|&(from, to)| from < end && start < to)
                }
                Place::Pointer(_) => true,
            };
        for (reading, _) in readings(printed.unit, candidate.unit, value, false) {
            if !reading.is_finite() {
                continue;
            }
            let slack = 4.0 * f64::EPSILON * reading.abs().max(target.abs()).max(1.0);
            if (reading - target).abs() <= printed.precision + slack {
                if same(reading, target) && !inferred {
                    return (FigureMatch::Matched, Some(index));
                }
                rounded.get_or_insert(index);
                continue;
            }
            if differs.is_some() || !same_kind || !sure_candidate || !stated.sure {
                continue;
            }
            let magnitude = (-MAGNITUDE_REACH..=MAGNITUDE_REACH)
                .filter(|power| *power != 0)
                .any(|power| same(reading, target * 10f64.powi(power)));
            if magnitude || (both && same(reading, -target)) {
                differs = Some(index);
            }
        }
    }
    if let Some(index) = rounded {
        return (FigureMatch::Rounded, Some(index));
    }
    match differs {
        Some(index) => (FigureMatch::Differs, Some(index)),
        None => (FigureMatch::NotFound, None),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn line_natures_read_statement_rows_fields_and_clauses() {
        use LineNature::*;
        for (label, nature) in [
            ("Capital expenditures", Some(Outflow)),
            ("Capital\texpenditures\t–\tTTM\t(", Some(Outflow)),
            ("capital_expenditure", Some(Outflow)),
            ("investments_in_property_plant_and_equipment", Some(Outflow)),
            ("Purchases of property and equipment", Some(Outflow)),
            ("Repayments of debt", Some(Outflow)),
            ("repurchase_of_capital_stock", Some(Outflow)),
            ("common_stock_dividend_paid", Some(Outflow)),
            ("Net cash used in investing activities", Some(Outflow)),
            ("Income taxes paid", Some(Outflow)),
            ("Cost of revenues", Some(Outflow)),
            ("최근 12개월 설비투자는 ", Some(Outflow)),
            ("유형자산 투자 항목은 ", Some(Outflow)),
            ("배당금의 지급", Some(Outflow)),
            (
                "购建固定资产、无形资产和其他长期资产支付的现金",
                Some(Outflow),
            ),
            ("有形固定資産の取得による支出", Some(Outflow)),
            (
                "Net cash provided by (used in) investing activities",
                Some(Signed),
            ),
            ("Change in capital expenditures", Some(Signed)),
            ("Capex increased by", Some(Signed)),
            ("Other (expense) income, net", Some(Signed)),
            ("Net income (loss)", Some(Signed)),
            ("Free cash flow", Some(Signed)),
            ("Net cash provided by operating activities", Some(Signed)),
            ("영업이익률", Some(Signed)),
            ("희석 EPS", Some(Signed)),
            ("Net loss", Some(Loss)),
            ("순손실", Some(Loss)),
            ("Revenue", Some(Other)),
            ("매출", Some(Other)),
            ("Additional paid-in capital", None),
            ("Exchange rate", None),
            ("1년 전 ", None),
        ] {
            assert_eq!(line_nature(label), nature, "{label}");
        }
    }

    #[test]
    fn outflow_fields_and_rows_give_their_negative_values_the_outflow_direction() {
        let payload = json!({"rows": [
            {"capital_expenditure": -5796000000.0, "free_cash_flow": -1099000000.0,
             "investments_in_property_plant_and_equipment": "-5,789,000,000"},
            {"label": "Purchases of property and equipment", "value": -4732},
            {"label": "Net income (loss)", "value": -4732},
        ]});
        let outflows = |candidates: Vec<Candidate>| {
            candidates
                .into_iter()
                .map(|candidate| {
                    let Place::Pointer(pointer) = candidate.place else {
                        unreachable!()
                    };
                    (pointer, candidate.direction == Some(Direction::Outflow))
                })
                .collect::<Vec<_>>()
        };
        let expected = [
            ("/rows/0/capital_expenditure".to_owned(), true),
            ("/rows/0/free_cash_flow".to_owned(), false),
            (
                "/rows/0/investments_in_property_plant_and_equipment".to_owned(),
                true,
            ),
            ("/rows/1/value".to_owned(), true),
            ("/rows/2/value".to_owned(), false),
        ];
        assert_eq!(outflows(data_candidates(&payload)), expected);
        assert_eq!(outflows(query_candidates(&payload)), expected);
    }

    #[test]
    fn exact_same_sign_candidates_outrank_signs_and_signs_outrank_digit_alignment() {
        let candidate = |value: f64, unit: Unit, inferred_scale: bool, outflow: bool| Candidate {
            value,
            unit,
            place: Place::Pointer(format!("/{value}")),
            currency: None,
            inferred_scale,
            direction: outflow.then_some(Direction::Outflow),
            cell: None,
        };
        let printed = parse_printed("$4.73bn").unwrap();
        let flipped = candidate(-4732.0, Unit::Amount(1e6), false, true);
        let same = candidate(4728.0, Unit::Amount(1e6), false, false);
        let aligned = candidate(473.0, Unit::Amount(1e7), true, false);
        let flipped_aligned = candidate(-473.0, Unit::Amount(1e7), true, true);
        for (candidates, expected) in [
            (vec![flipped.clone(), same.clone()], 1),
            (vec![aligned.clone(), flipped.clone()], 1),
            (vec![aligned.clone(), flipped_aligned.clone()], 1),
            (vec![flipped.clone(), aligned.clone()], 0),
        ] {
            assert_eq!(
                check(&printed, &candidates, false),
                (Verdict::Rounded, Some(expected)),
                "{candidates:?}"
            );
        }
        let mut revenue = printed;
        revenue.line = Some(LineNature::Other);
        assert_eq!(
            check(&revenue, std::slice::from_ref(&flipped), false).0,
            Verdict::NotFound
        );
        let mut loss = printed;
        loss.falls = true;
        let signed = candidate(-4732.0, Unit::Amount(1e6), false, false);
        assert_eq!(
            check(&loss, std::slice::from_ref(&signed), false).0,
            Verdict::Rounded
        );
        assert_eq!(check(&printed, &[signed], false).0, Verdict::NotFound);
    }

    #[test]
    fn every_negative_notation_reads_as_one_negative() {
        let values = |text: &str| {
            let mut values: Vec<f64> = passage_candidates(text)
                .into_iter()
                .map(|candidate| candidate.value)
                .collect();
            values.dedup();
            values
        };
        // Japanese statements print a negative with either triangle.
        assert_eq!(
            values("有形固定資産の取得による支出 △348,680 ▲510,803"),
            [-348680.0, -510803.0]
        );
        // Korean and Chinese market tables use `▲` for a rise.
        assert_eq!(values("전일 대비 ▲1,200원"), [1200.0]);
        for text in [
            "Capex (1,234)",
            "Capex -1,234",
            "Capex −1,234",
            "Capex –1,234",
            "Capex ‒1,234",
            "Capex ﹣1,234",
            "Capex －1,234",
            "Capex 1,234-",
            "Capex 1,234− | next",
            "유형자산의취득(1,234)",
            "유형자산의 취득 △1,234",
        ] {
            assert_eq!(values(text), [-1234.0], "{text}");
        }
        for text in ["2024–2025 range", "pages 12–13", "Q3-2025", "1,234-5,678"] {
            assert!(values(text).iter().all(|value| *value >= 0.0), "{text}");
        }
        assert_eq!(field_number("1,234-"), Some(-1234.0));
        assert_eq!(field_number("–1,234"), Some(-1234.0));
    }

    #[test]
    fn table_cells_number_runs_and_columns() {
        let text = "A\t1\t2\t-\t3\tB\t4\n| 5 | 6 |\n| 7 |";
        let scanned = scan_numbers(text, 100, true);
        assert_eq!(
            table_cells(text, &scanned),
            [(0, 0), (0, 1), (0, 3), (1, 0), (2, 0), (2, 1), (3, 0)]
        );
    }

    #[test]
    fn field_units_verify_scaled_values_with_original_pointers() {
        use serde_json::json;

        let payload = json!({
            "field_units": {"flow": "KRW million", "revenue": "USD million", "rate": "%", "bad": "unknown 99"},
            "rows": [
                {"flow": "-201100", "revenue": 4500, "rate": "3.2", "bad": 125},
                {"field_units": {"flow": "JPY thousand"}, "flow": 120000, "revenue": 4500},
                {"unit": "EUR", "flow": "-201100", "other": 99}
            ],
            "quote": {"field_units": {"price": "KRW"}, "price": "186200"},
            "unrelated": {"field_units": {}, "flow": "-201100"}
        });
        let candidates = data_candidates(&payload);
        for (text, pointer) in [
            ("-2,011억 원", "/rows/0/flow"),
            ("1.2億円", "/rows/1/flow"),
            ("$4.5B", "/rows/0/revenue"),
            ("3.2%", "/rows/0/rate"),
            ("186,200원", "/quote/price"),
        ] {
            let (verdict, index) = check(&parse_printed(text).unwrap(), &candidates, false);
            assert!(
                matches!(verdict, Verdict::Matched | Verdict::Rounded),
                "{text}: {verdict:?}"
            );
            assert_eq!(
                candidates[index.unwrap()].place,
                Place::Pointer(pointer.into())
            );
        }
        for (pointer, expected) in [
            ("/rows/0/bad", (Unit::Raw, None)),
            ("/rows/1/revenue", (Unit::Raw, None)),
            ("/rows/2/flow", (Unit::Amount(1e6), Some("KRW"))),
            ("/rows/2/other", (Unit::Amount(1.0), Some("EUR"))),
            ("/unrelated/flow", (Unit::Raw, None)),
        ] {
            let candidate = candidates
                .iter()
                .find(|item| item.place == Place::Pointer(pointer.into()))
                .unwrap();
            assert_eq!((candidate.unit, candidate.currency), expected);
        }
        assert_eq!(candidates.len(), 10);
        assert_eq!(
            check(&parse_printed("-9,999억 원").unwrap(), &candidates, false).0,
            Verdict::NotFound
        );
    }

    #[test]
    fn query_field_units_apply_to_named_and_indexed_cells() {
        let payload = serde_json::json!({
            "field_units": {"revenue": "USD million"},
            "columns": [{"name": "revenue"}, {"name": "date"}],
            "rows": [{"revenue": "4500", "field_units": {"revenue": "JPY thousand"}}, [4500, 20261030]]
        });
        let candidates = query_candidates(&payload);
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].currency, Some("JPY"));
        assert_eq!(candidates[0].unit, Unit::Amount(1e3));
        assert_eq!(candidates[1].currency, Some("USD"));
        assert_eq!(candidates[1].unit, Unit::Amount(1e6));
        assert_eq!(candidates[1].place, Place::Pointer("/rows/1/0".into()));
    }

    #[test]
    fn v008_currency_and_scale_orders_work_in_passages_and_answers() {
        for (text, base, currency) in [
            ("USD 20 million", 20e6, "USD"),
            ("20 million USD", 20e6, "USD"),
            ("20 USD million", 20e6, "USD"),
            ("$20 million", 20e6, "$"),
            ("$20m", 20e6, "$"),
            ("US$ 20 mn", 20e6, "USD"),
            ("20 million dollars", 20e6, "USD"),
            ("20 dollars million", 20e6, "USD"),
            ("EUR 3.2bn", 3.2e9, "EUR"),
            ("KRW 4.5 trillion", 4.5e12, "KRW"),
            ("4.5조 원", 4.5e12, "KRW"),
            ("4조 5천억 원", 4.5e12, "KRW"),
            ("20百万ドル", 20e6, "USD"),
            ("2,000万円", 20e6, "JPY"),
            ("20亿元", 2e9, "元"),
        ] {
            let mut candidates = passage_candidates(text);
            assert_eq!(candidates.len(), 1, "{text}: {candidates:?}");
            let source = candidates.pop().unwrap();
            let answer = parse_printed(text).unwrap_or_else(|| panic!("did not read {text}"));
            for (value, unit, code) in [
                (source.value, source.unit, source.currency),
                (answer.value, answer.unit, answer.currency),
            ] {
                let Unit::Amount(scale) = unit else {
                    panic!("{text}: {unit:?}")
                };
                assert_eq!(value * scale, base, "{text}");
                assert_eq!(code, Some(currency), "{text}");
            }
        }
    }

    #[test]
    fn v008_scale_words_stop_at_the_amount_boundary() {
        for gap in [", ", " and ", "\n"] {
            let text = format!("20 USD{gap}25 million");
            let candidates = passage_candidates(&text);
            let units: Vec<_> = candidates
                .iter()
                .map(|number| (number.value, number.unit))
                .collect();
            assert_eq!(
                units,
                [(20.0, Unit::Amount(1.0)), (25.0, Unit::Amount(1e6))],
                "{text}"
            );
            assert!(parse_printed(&text).is_none());
        }
    }

    use super::*;
    use crate::finance_data::fx::CURRENCY_CODES;
    use serde_json::json;

    fn percent(observed: f64, payload: &Value) -> Option<f64> {
        find(observed, Unit::Percent, payload)
    }

    #[test]
    fn reference_currency_prose_preserves_plain_passage_checks() {
        for (passage, number) in [
            ("Please try 12,000 combinations.", "12,000"),
            ("Please Try 12,000 combinations.", "12,000"),
            ("The budget is 12,000 ron.", "12,000"),
            ("The budget is 12,000 Ron.", "12,000"),
            ("php 8.2 is the current version.", "8.2"),
            ("Php 8.2 is the current version.", "8.2"),
        ] {
            assert_eq!(
                verdict(number, &passage_candidates(passage), false),
                Verdict::Matched,
                "{passage}"
            );
        }
    }

    #[test]
    fn reference_currency_markers_require_case_in_all_number_text() {
        for code in [
            "CZK", "HUF", "PLN", "RON", "ISK", "TRY", "IDR", "ILS", "MYR", "PHP", "THB",
        ] {
            for marker in [
                code.to_ascii_lowercase(),
                format!("{}{}", &code[..1], code[1..].to_ascii_lowercase()),
            ] {
                for passage in [format!("{marker} 12,000"), format!("12,000 {marker}")] {
                    assert_eq!(
                        verdict("12,000", &passage_candidates(&passage), false),
                        Verdict::Matched,
                        "{passage}"
                    );
                    assert!(parse_printed(&passage).is_none(), "{passage}");
                }
                assert_eq!(Unit::of_line(Some(&marker)).unwrap(), Unit::Plain);
                assert_eq!(currency_code(&marker), None);
            }
            for passage in [
                format!("{code} 12,000"),
                format!("12,000 {code}"),
                format!("12,000 million {code}"),
                format!("12,000 {code} per share"),
            ] {
                assert_eq!(
                    verdict(&passage, &passage_candidates(&passage), false),
                    Verdict::Matched,
                    "{passage}"
                );
                assert!(
                    matches!(printed(&passage).unit, Unit::Amount(_)),
                    "{passage}"
                );
            }
            assert_eq!(Unit::of_line(Some(code)).unwrap(), Unit::Amount(1.0));
            assert_eq!(currency_code(code), Some(code.into()));
        }
    }

    #[test]
    fn legacy_currency_codes_and_words_keep_their_case_behavior() {
        for code in &CURRENCY_CODES[..21] {
            for marker in [code.to_string(), code.to_ascii_lowercase()] {
                for passage in [format!("{marker} 12,000"), format!("12,000 {marker}")] {
                    assert_eq!(
                        verdict(&passage, &passage_candidates(&passage), false),
                        Verdict::Matched,
                        "{passage}"
                    );
                    assert_eq!(printed(&passage).unit, Unit::Amount(1.0));
                }
            }
        }
        for word in [
            "won", "dollar", "dollars", "euro", "euros", "yen", "yuan", "pound", "pounds",
        ] {
            for marker in [word.to_string(), word.to_ascii_uppercase()] {
                let suffix = format!("12,000 {marker}");
                assert_eq!(
                    verdict(&suffix, &passage_candidates(&suffix), false),
                    Verdict::Matched
                );
                assert_eq!(printed(&suffix).unit, Unit::Amount(1.0));
                let prefix = format!("{marker} 12,000");
                assert_eq!(
                    verdict(&prefix, &passage_candidates(&prefix), false),
                    Verdict::Matched
                );
            }
        }
    }

    #[test]
    fn uppercase_php_version_remains_an_ambiguous_amount() {
        let passage = passage_candidates("PHP 8.2 is the current version.");
        assert_eq!(verdict("8.2", &passage, false), Verdict::NotFound);
        assert_eq!(verdict("PHP 8.2", &passage, false), Verdict::Matched);
        for passage in [
            "Please TRY 12,000 combinations.",
            "The budget is 12,000 RON.",
        ] {
            assert_eq!(
                verdict("12,000", &passage_candidates(passage), false),
                Verdict::NotFound
            );
        }
    }

    #[test]
    fn reference_rate_fields_are_raw_numbers() {
        let payload = json!({"from":"USD","to":"KRW","to_per_from":1334.87,"date":"2026-11-16","revision":"ecb:2026-11-16","source":{"id":"ecb","name":"European Central Bank euro foreign exchange reference rates"},"legs":{"KRW_per_EUR":1470.23,"USD_per_EUR":1.1014},"computed":"cross rate through EUR"});
        let found = data_candidates(&payload);
        assert_eq!(found.len(), 3, "{found:?}");
        assert!(found.iter().all(|candidate| candidate.unit == Unit::Raw));
        for number in [1334.87, 1470.23, 1.1014] {
            assert!(found.iter().any(|candidate| candidate.value == number));
        }
    }

    #[test]
    fn reference_currency_codes_are_amounts() {
        for code in [
            "CZK", "HUF", "PLN", "RON", "ISK", "TRY", "IDR", "ILS", "MYR", "PHP", "THB",
        ] {
            assert!(
                matches!(printed(&format!("{code} 12")).unit, Unit::Amount(1.0)),
                "{code}"
            );
            assert_eq!(currency_code(code), Some(code.into()));
        }
    }

    #[test]
    fn dates_identifiers_and_hyphens_are_never_numbers_or_signs() {
        let filing = json!({"filings": [{"filed_at": "2026-03-18", "rcept_no": "20260318000123",
            "title": "Form 10-K for FY2026 Q3, filed 2026.03.18 at 09:30 (ref ev_31-18)"}]});
        for observed in [-3.0, 3.0, -18.0, 18.0, 10.0, 2026.0, 31.0, 9.0, 30.0] {
            assert_eq!(find(observed, Unit::Plain, &filing), None, "{observed}");
        }
        // A real sign after a space or bracket still counts.
        assert_eq!(
            percent(-3.1, &json!("shares fell -3.1% (−2.0%) on the day")),
            Some(-3.1)
        );
        assert_eq!(percent(-2.0, &json!("(−2.0%)")), Some(-2.0));
        assert_eq!(percent(3.1, &json!("shares fell -3.1%")), None);
    }

    #[test]
    fn currency_prefixes_require_a_word_boundary() {
        for text in [
            "fraud 12",
            "fraud  12",
            "entrepreneur 5",
            "éAUD 12",
            "_EUR 5",
            "USDKRW   12",
            "USD\n12",
            "USD \n12",
            "USD\t12",
        ] {
            let value = if text.contains("12") { 12.0 } else { 5.0 };
            assert_eq!(find(value, Unit::Amount(1.0), &json!(text)), None, "{text}");
            assert_eq!(
                find(value, Unit::Plain, &json!(text)),
                Some(value),
                "{text}"
            );
        }
        for text in ["AUD 12", "aud 12", "Revenue: EUR 12", "(USD 12)", "AUD  12"] {
            assert_eq!(
                find(12.0, Unit::Amount(1.0), &json!(text)),
                Some(12.0),
                "{text}"
            );
        }
        for (text, value) in [("USDKRW 1,350", 1350.0), ("EURUSD 1.08", 1.08)] {
            assert_eq!(
                find(value, Unit::Amount(1.0), &json!(text)),
                Some(value),
                "{text}"
            );
            assert_eq!(find(value, Unit::Plain, &json!(text)), None, "{text}");
        }
    }

    #[test]
    fn units_are_normalized_to_the_line_and_never_guessed() {
        let text = json!(
            "Largest customer 27.4% of revenue; margin fell 1.2%p; spread 35bp; \
            revenue ₩4,523억원, cash $1.5 billion; P/E 31.2x; ratio 0.274"
        );
        assert_eq!(percent(27.4, &text), Some(27.4));
        // A fraction is not a percent, and no ×/÷100 match is made.
        assert_eq!(percent(0.274, &text), None);
        assert_eq!(find(27.4, Unit::Plain, &text), None);
        assert_eq!(find(1.2, Unit::Points, &text), Some(1.2));
        assert_eq!(find(120.0, Unit::BasisPoints, &text), Some(1.2));
        assert_eq!(find(0.35, Unit::Points, &text), Some(35.0));
        let eok = Unit::of_line(Some("억원")).unwrap();
        assert_eq!(find(4523.0, eok, &text), Some(4523.0));
        let trillions = Unit::of_line(Some("조원")).unwrap();
        assert_eq!(find(0.4523, trillions, &text), Some(4523.0));
        assert_eq!(find(4523.0, Unit::Amount(1.0), &text), None);
        let usd_m = Unit::of_line(Some("USD m")).unwrap();
        assert_eq!(find(1500.0, usd_m, &text), Some(1.5));
        assert_eq!(
            find(31.2, Unit::of_line(Some("x")).unwrap(), &text),
            Some(31.2)
        );
        // A structured row's own unit and scale decide.
        let rows = json!({"field_units": {"share_pct": "%"}, "facts": [
            {"canonical_concept": "revenue", "value": 452_300_000_000_i64, "unit": "KRW", "scale": "1"},
            {"label": "customer share", "value": 0.274},
            {"share_pct": 27.4}
        ]});
        assert_eq!(find(4523.0, eok, &rows), Some(452_300_000_000.0));
        assert_eq!(percent(27.4, &rows), Some(27.4));
        assert_eq!(percent(0.274, &rows), None);
        assert_eq!(find(0.274, Unit::Plain, &rows), Some(0.274));
        let won = Unit::of_line(Some("원")).unwrap();
        let bars = json!({"bars": [{"date": "2026-10-28", "close": "41,200"}]});
        assert_eq!(find(41_200.0, won, &bars), Some(41_200.0));
        assert_eq!(find(28.0, Unit::Plain, &bars), None);
        let korean = json!("3분기 매출은 4,523억원으로 늘었고 영업이익률은 14.8%였다.");
        assert_eq!(find(4523.0, eok, &korean), Some(4523.0));
        assert_eq!(percent(14.8, &korean), Some(14.8));
        assert_eq!(Unit::of_line(Some("% of revenue")).unwrap(), Unit::Percent);
    }

    #[test]
    fn matches_are_exact_at_the_printed_precision() {
        let text = json!("Operating margin was 14.8% on revenue of ₩1,234,500 million.");
        assert_eq!(percent(14.8, &text), Some(14.8));
        assert_eq!(percent(14.80, &text), Some(14.8));
        assert_eq!(percent(14.83, &text), None);
        assert_eq!(percent(15.0, &text), None);
        assert_eq!(
            find(
                1_234_500.0,
                Unit::of_line(Some("KRW million")).unwrap(),
                &text
            ),
            Some(1_234_500.0)
        );
        assert_eq!(find(1_234_500.0, Unit::Plain, &text), None);
    }

    #[test]
    fn ambiguous_line_units_are_refused() {
        for unit in ["m", "b", "% of bn", "percent of KRW"] {
            assert!(Unit::of_line(Some(unit)).is_err(), "{unit}");
        }
        assert_eq!(Unit::of_line(Some("stores")), Ok(Unit::Plain));
        assert_eq!(Unit::of_line(None), Ok(Unit::Plain));
        assert_eq!(Unit::of_line(Some("$m")), Ok(Unit::Amount(1e6)));
        assert_eq!(Unit::of_line(Some("KRW bn")), Ok(Unit::Amount(1e9)));
        assert_eq!(Unit::of_line(Some("백만원")), Ok(Unit::Amount(1e6)));
        assert_eq!(Unit::of_line(Some("%")), Ok(Unit::Percent));
    }

    /// rc1 T-045: `calculate` summed flows with `"unit": "KRW 100 million"`;
    /// reading that as millions marked correct 억 figures as differing.
    #[test]
    fn a_number_in_an_amount_unit_multiplies_its_scale() {
        for (unit, scale) in [
            ("KRW 100 million", 1e8),
            ("100 million won", 1e8),
            ("KRW 100 millions", 1e8),
            ("억 원", 1e8),
            ("억원", 1e8),
            ("십억 원", 1e9),
            ("조 원", 1e12),
            ("thousand", 1e3),
            ("10억원", 1e9),
            ("100억 원", 1e10),
            ("KRW 1,000", 1e3),
            ("$100m", 1e8),
            ("KRW 억", 1e8),
            ("KRW millions", 1e6),
            ("KRW bn", 1e9),
            ("$m", 1e6),
            ("백만원", 1e6),
        ] {
            assert_eq!(Unit::of_line(Some(unit)), Ok(Unit::Amount(scale)), "{unit}");
        }
        assert_eq!(currency_code("KRW 100 million").as_deref(), Some("KRW"));
        assert_eq!(currency_code("100 million won").as_deref(), Some("KRW"));
        // Only one whole power of ten multiplies an amount.
        for unit in [
            "KRW 5 million",
            "1.5 billion",
            "KRW 100 10 million",
            "100%",
            "100 shares",
            "% of 2025 revenue",
            "2.5x",
            "KRW 0 million",
        ] {
            assert_eq!(
                Unit::of_line(Some(unit)),
                Err(AmbiguousUnit(unit.into())),
                "{unit}"
            );
        }
        // A denominator never scales the amount.
        for (unit, read) in [
            ("KRW per 1,000 shares", Unit::Amount(1.0)),
            ("won per thousand shares", Unit::Amount(1.0)),
            ("KRW/100 shares", Unit::Amount(1.0)),
            ("per 1,000 people", Unit::Plain),
            ("tonnes per unit", Unit::Plain),
        ] {
            assert_eq!(Unit::of_line(Some(unit)), Ok(read), "{unit}");
        }
        let flows = json!("외국인 누적 123.4억원, 기관 -41.2억원");
        let eok = Unit::of_line(Some("KRW 100 million")).unwrap();
        assert_eq!(find(123.4, eok, &flows), Some(123.4));
        assert_eq!(find(-41.2, eok, &flows), Some(-41.2));
        assert_eq!(find(1.234, eok, &flows), None);
    }

    /// rc1 T-047: an OpenDART dividend notice states each row's unit in its
    /// label (`5. 배당금총액(원) 6,000,000,000`).
    const DIVIDEND_NOTICE: &str =
        "현금ㆍ현물배당결정 가상의 솔숲식품 2025년 결산 현금배당 결정입니다. \
        1. 배당구분 결산배당 2. 배당종류 현금배당 3. 1주당 배당금(원) 보통주식 300 \
        4. 시가배당율(%) 보통주식 1.4 5. 배당금총액(원) 6,000,000,000 6. 배당기준일 2025-12-31 \
        7. 배당금지급 예정일자 2026-04-10 8. 이사회결의일(결정일) 2026-02-05";

    #[test]
    fn a_row_labels_unit_reaches_the_numbers_in_its_row() {
        let notice = passage_candidates(DIVIDEND_NOTICE);
        for (text, expected) in [
            ("₩6 billion", Verdict::Rounded),
            ("6,000,000,000원", Verdict::Matched),
            ("₩6,000,000,000", Verdict::Matched),
            // The number as printed still matches without a unit.
            ("6,000,000,000", Verdict::Matched),
            ("1.4%", Verdict::Matched),
            ("1.4", Verdict::Matched),
            ("₩300 per share", Verdict::Matched),
            ("300원", Verdict::Matched),
            // A different figure, and items' numbers, never take a row's unit.
            ("₩6.5 billion", Verdict::NotFound),
            ("1.5%", Verdict::NotFound),
            ("5%", Verdict::NotFound),
            ("₩4", Verdict::NotFound),
            ("₩6", Verdict::NotFound),
            ("₩2,025", Verdict::NotFound),
        ] {
            assert_eq!(verdict(text, &notice, false), expected, "{text}");
        }
        let (_, index) = check(&printed("₩6 billion"), &notice, false);
        let Place::Span { start, end } = notice[index.unwrap()].place else {
            panic!("passage candidates carry spans");
        };
        assert_eq!(&DIVIDEND_NOTICE[start..end], "6,000,000,000");
        // A data payload's text reads the same way.
        let filing = json!({"data": {"document": {"text": DIVIDEND_NOTICE}}});
        assert_eq!(find(6e9, Unit::Amount(1.0), &filing), Some(6e9));
        assert_eq!(find(1.4, Unit::Percent, &filing), Some(1.4));
        assert_eq!(find(5.0, Unit::Percent, &filing), None);
        for (text, figure, expected) in [
            // A row ends at the next label after its numbers.
            (
                "배당금(원) 300 주식수 1,000,000",
                "₩1,000,000",
                Verdict::NotFound,
            ),
            ("배당금(원) 300 주식수 1,000,000", "₩300", Verdict::Matched),
            ("배당금(원) 300 | 250", "₩250", Verdict::Matched),
            // Sub-labels may sit between a label and its numbers, but not many.
            (
                "배당금(원) 보통주식 우선주 기타 종류 300",
                "₩300",
                Verdict::NotFound,
            ),
            ("배당금(원)\n300", "₩300", Verdict::NotFound),
            ("배당금(원); 300", "₩300", Verdict::NotFound),
            (
                "Revenue (USD millions): 2024 245,122; headcount 211,915",
                "$211,915m",
                Verdict::NotFound,
            ),
            (
                "Revenue (USD millions): 2024 245,122;\n2023 211,915",
                "$211,915m",
                Verdict::NotFound,
            ),
            (
                "Revenue: 2024 245,122; 2023 211,915",
                "$211,915m",
                Verdict::NotFound,
            ),
            // A number glued to a word has a counter of its own.
            ("임직원(원) 1,820명", "₩1,820", Verdict::NotFound),
            // A unit right after a number states that number's unit.
            ("보통주식 300 (원) 200", "₩300", Verdict::Matched),
            ("보통주식 300 (원) 200", "₩200", Verdict::NotFound),
            ("배당률 1.4(%)", "1.4%", Verdict::Matched),
            // Brackets that name no unit are not labels.
            ("(주)솔숲식품 300", "₩300", Verdict::NotFound),
            ("(연결) 매출 300", "₩300", Verdict::NotFound),
            ("(USD 10) 25", "$250", Verdict::NotFound),
            ("(원, %) 300", "₩300", Verdict::NotFound),
            (
                "Revenue (KRW million) 452,312",
                "₩452.3bn",
                Verdict::Rounded,
            ),
        ] {
            assert_eq!(
                verdict(figure, &passage_candidates(text), false),
                expected,
                "{figure} in {text}"
            );
        }
        let units = |text: &str| {
            passage_candidates(text)
                .into_iter()
                .map(|candidate| (candidate.value, candidate.unit))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            units("PER(배) 12.3"),
            [(12.3, Unit::Plain), (12.3, Unit::Multiple)]
        );
        // A lone letter in brackets is an item, not a unit.
        assert_eq!(units("옵션 (x) 30"), [(30.0, Unit::Plain)]);
        assert_eq!(
            units("(m) 30 (b) 40"),
            [(30.0, Unit::Plain), (40.0, Unit::Plain)]
        );
    }

    #[test]
    fn filing_table_revenues_match_only_at_the_stated_scale_and_precision() {
        for (passage, printed) in [
            ("(in millions)\nNet revenue $ 35,926", "$35.926bn"),
            ("(in\u{a0}millions)\nNet revenue $ 35,926", "$35.926bn"),
            ("| (Millions) | 2024 | 2023\nNet revenue | 65,949 | 60,515", "$65.949bn"),
            ("(in millions, except percentages)\nU.S. | $ | 14,780 | 5 | %\nNet revenue | $ | 35,926", "USD 35.926bn"),
            ("(in\u{a0}millions, except percentages and per share data)\nNet revenue | $ | 28,167 | 12%", "$28.167bn"),
            ("(Millions, except per share amounts) | 2024 | 2023\nTotal revenues net of interest expense | 65,949 | 60,515", "$65.949bn"),
        ] {
            assert_eq!(verdict(printed, &passage_candidates(passage), false), Verdict::Rounded, "{passage}");
        }
        let table = "(in millions, except percentages and per share data)\nNet revenue $ 35,926 | 10 | %\nEarnings per share | $ 14.04";
        for wrong in ["$35.926m", "$35.927bn", "-$35.926bn", "$14.04m", "$10m"] {
            assert_eq!(
                verdict(wrong, &passage_candidates(table), false),
                Verdict::NotFound,
                "{wrong}"
            );
        }
        let printed = printed("$35,926");
        let candidates = passage_candidates(table);
        let (status, at) = check_citation(&printed, &candidates, false);
        assert_eq!(status, Verdict::Matched);
        assert_eq!(
            unstated_scale(&printed, &candidates[at.unwrap()]),
            Some(crate::domain::answer_checks::UnstatedScale::Answer)
        );
        assert_eq!(
            verdict(
                "$35.926bn",
                &passage_candidates("Net revenue | $ | 35,926"),
                false
            ),
            Verdict::NotFound
        );
    }

    #[test]
    fn a_tables_unit_reaches_its_bare_numbers_until_the_table_ends() {
        let table = "(단위: 백만원) 과목 당기 전기 매출액 67,500 72,300 \
            주당순이익(원) 1,050 975 영업이익 5,200 8,000\n\n임직원 1,820 명";
        let candidates = passage_candidates(table);
        for (text, expected) in [
            ("₩67.5 billion", Verdict::Rounded),
            ("675억원", Verdict::Rounded),
            ("67,500백만원", Verdict::Matched),
            ("₩72.3 billion", Verdict::Rounded),
            // A row's own label overrides the table for its row only.
            ("₩1,050", Verdict::Matched),
            ("₩975", Verdict::Matched),
            ("₩1,050 million", Verdict::NotFound),
            ("₩5.2 billion", Verdict::Rounded),
            ("₩8 billion", Verdict::Rounded),
            ("₩67.6 billion", Verdict::NotFound),
            // A blank line ends the table.
            ("₩1,820 million", Verdict::NotFound),
            ("1,820", Verdict::Matched),
        ] {
            assert_eq!(verdict(text, &candidates, false), expected, "{text}");
        }
        for (text, figure, expected) in [
            (
                "단위 : 백만원 과 목 매출액 67,500",
                "₩67.5 billion",
                Verdict::Rounded,
            ),
            ("[단위: 억원] 매출액 675", "675억원", Verdict::Matched),
            (
                "(Unit: KRW million) Revenue 67,500",
                "₩67.5 billion",
                Verdict::Rounded,
            ),
            (
                "(in KRW millions) Revenue 67,500",
                "₩67.5 billion",
                Verdict::Rounded,
            ),
            (
                "(단위: 1,000원) 매출액 67,500",
                "₩67.5 million",
                Verdict::Rounded,
            ),
            // A sentence end closes the table, so prose after it keeps its numbers.
            (
                "(단위: 백만원) 매출액 67,500. 직원은 1,820 명이다",
                "₩1,820 million",
                Verdict::NotFound,
            ),
            (
                "(단위: 백만원) 매출액 67,500입니다. 직원 1,820",
                "₩1,820 million",
                Verdict::NotFound,
            ),
            // A list of units, or other words, places no unit for the table.
            (
                "(단위: 원, %) 배당금 300 배당률 1.4",
                "₩300",
                Verdict::NotFound,
            ),
            // A unit list naming % makes the table's decimal cells rates too
            // (v0.1.6: DART's provisional-results tables print rates bare).
            (
                "(단위: 원, %) 배당금 300 배당률 1.4",
                "1.4%",
                Verdict::Matched,
            ),
            (
                "(단위: 원, %) 배당금 300 배당률 1.4",
                "1.5%",
                Verdict::NotFound,
            ),
            // A whole number in such a table is not read as a rate.
            (
                "(단위: 원, %) 배당금 300 배당률 1.4",
                "300%",
                Verdict::NotFound,
            ),
            // Without % in the list, a decimal stays plain.
            (
                "(단위: 원, 주) 배당금 300 비율 1.4",
                "1.4%",
                Verdict::NotFound,
            ),
            ("단위: 원, 주 배당금 300", "₩300", Verdict::NotFound),
            (
                "(In millions, except per share data) Revenue 67,500",
                "$67.5 billion",
                Verdict::Rounded,
            ),
            // The next table's unit replaces the last one's.
            (
                "(단위: 백만원) 매출 67,500 (단위: 원) 주가 41,200",
                "₩41,200",
                Verdict::Matched,
            ),
            (
                "(단위: 백만원) 매출 67,500 (단위: 원) 주가 41,200",
                "₩41.2 billion",
                Verdict::NotFound,
            ),
            (
                "(단위: 백만원) 매출 67,500 (단위: 주) 주식수 1,000",
                "₩1 billion",
                Verdict::NotFound,
            ),
        ] {
            assert_eq!(
                verdict(figure, &passage_candidates(text), false),
                expected,
                "{figure} in {text}"
            );
        }
    }

    /// rc1 L-032: a saved source states a backlog's unit in words after it.
    #[test]
    fn a_unit_stated_in_words_describes_only_the_number_before_it() {
        let source = "https://fictional.example/solsup/backlog-2025\n\n솔숲식품은 2025-03-12 \
            현재 수주잔고 수치가 184.6이고 단위는 십억 원이라고 알렸다.\n";
        let candidates = passage_candidates(source);
        for (text, expected) in [
            ("₩184.6 billion", Verdict::Matched),
            ("1,846억원", Verdict::Rounded),
            ("184.6", Verdict::Matched),
            ("₩184.6 million", Verdict::NotFound),
            ("₩185.6 billion", Verdict::NotFound),
            ("₩2,025 billion", Verdict::NotFound),
        ] {
            assert_eq!(verdict(text, &candidates, false), expected, "{text}");
        }
        for (text, figure, expected) in [
            (
                "매출 675이고 수주잔고는 184.6이고 단위는 십억 원이다",
                "₩675 billion",
                Verdict::NotFound,
            ),
            (
                "수주잔고는 184.6이다. 단위는 십억 원이다",
                "₩184.6 billion",
                Verdict::Matched,
            ),
            ("수주잔고 184.6, 단위는 %", "184.6%", Verdict::Matched),
            (
                "Backlog was 184.6, units are KRW billion.",
                "₩184.6 billion",
                Verdict::Matched,
            ),
            // Another word between them, or a unit of the number's own, wins.
            (
                "수주잔고 184.6이고 그 단위는 십억 원",
                "₩184.6 billion",
                Verdict::NotFound,
            ),
            (
                "수주잔고 184.6%이고 단위는 십억 원",
                "₩184.6 billion",
                Verdict::NotFound,
            ),
            (
                "수주잔고 184.6이고 단위는 바뀌었다",
                "₩184.6 billion",
                Verdict::NotFound,
            ),
        ] {
            assert_eq!(
                verdict(figure, &passage_candidates(text), false),
                expected,
                "{figure} in {text}"
            );
        }
    }

    #[test]
    fn stated_units_read_long_text_in_one_pass() {
        // Each shape repeats near the 1 MiB text bound; none rescans the text.
        for (repeated, count) in [
            ("배당금(원) 300 ", 70_000),
            ("1 단위는단위는", 40_000),
            ("(단위: 백만원) 1,000 ", 50_000),
            ("1이고 단위는 ", 60_000),
            ("1, units are ", 70_000),
        ] {
            let text = repeated.repeat(count);
            let found = passage_candidates(&text);
            assert!(found.len() <= 2 * count, "{repeated}");
        }
        let digits = format!("a{}. 1", "1".repeat(900_000));
        assert_eq!(passage_candidates(&digits).len(), 1);
    }

    #[test]
    fn as_printed_reads_an_amount_in_its_own_scale() {
        let filing =
            passage_candidates("매출액은 675억원(전년동기 723억원), 영업이익 52억원, 12.3%");
        let plain = |value: f64| Printed {
            value,
            currency: None,
            unit: Unit::Plain,
            precision: 0.5,
            signed: false,
            line: None,
            falls: false,
        };
        assert_eq!(check(&plain(52.0), &filing, false).0, Verdict::NotFound);
        let printed = as_printed(&filing);
        assert_eq!(check(&plain(52.0), &printed, false).0, Verdict::Matched);
        assert_eq!(check(&plain(675.0), &printed, false).0, Verdict::Matched);
        assert_eq!(check(&plain(53.0), &printed, false).0, Verdict::NotFound);
        // A share is not an amount.
        assert_eq!(check(&plain(12.3), &printed, false).0, Verdict::NotFound);
    }

    fn printed(text: &str) -> Printed {
        parse_printed(text).unwrap_or_else(|| panic!("{text} should parse"))
    }

    fn verdict(text: &str, candidates: &[Candidate], calculated: bool) -> Verdict {
        check(&printed(text), candidates, calculated).0
    }

    #[test]
    fn link_text_parses_as_one_number_with_its_unit() {
        let cases: &[(&str, f64, Unit, f64)] = &[
            ("8.4%", 8.4, Unit::Percent, 0.05),
            ("₩452.3bn", 452.3, Unit::Amount(1e9), 0.05),
            ("KRW 452.3 billion", 452.3, Unit::Amount(1e9), 0.05),
            ("$1.5 billion", 1.5, Unit::Amount(1e9), 0.05),
            ("US$12.30", 12.3, Unit::Amount(1.0), 0.005),
            ("-$3.1bn", -3.1, Unit::Amount(1e9), 0.05),
            ("−1.2pp", -1.2, Unit::Points, 0.05),
            ("1.2%p", 1.2, Unit::Points, 0.05),
            ("35bp", 35.0, Unit::BasisPoints, 0.5),
            ("31.2x", 31.2, Unit::Multiple, 0.05),
            ("1.8배", 1.8, Unit::Multiple, 0.05),
            ("34,560,000", 34_560_000.0, Unit::Plain, 0.5),
            ("0.274", 0.274, Unit::Plain, 0.0005),
            ("4,523억 원", 4523.0, Unit::Amount(1e8), 0.5),
            ("381억원", 381.0, Unit::Amount(1e8), 0.5),
            ("41,200원", 41_200.0, Unit::Amount(1.0), 0.5),
            ("₩1,250 per share", 1250.0, Unit::Amount(1.0), 0.5),
            ("$4.5m", 4.5, Unit::Amount(1e6), 0.05),
        ];
        for (text, value, unit, precision) in cases {
            let found = printed(text);
            assert!(same(found.value, *value), "{text}: {}", found.value);
            assert_eq!(found.unit, *unit, "{text}");
            assert!(
                same(found.precision, *precision),
                "{text}: {}",
                found.precision
            );
        }
        // Korean compounds read as one amount in the smallest scale.
        let compound = printed("1조 2,300억원");
        assert_eq!(compound.unit, Unit::Amount(1e8));
        assert!(same(compound.value, 12_300.0));
        assert!(same(compound.precision, 0.5));
        // Years, dates, numbered citations, identifiers and words are not numbers.
        for text in [
            "1",
            "12",
            "2026",
            "FY2025",
            "Q3",
            "2026-03-18",
            "2026.03.18",
            "10-K",
            "three",
            "8.4% margin",
            "1조 2300",
            "",
            "4.5 m",
        ] {
            assert_eq!(parse_printed(text), None, "{text}");
        }
    }

    #[test]
    fn checks_compare_within_half_the_printed_digit() {
        let passage = passage_candidates(
            "Operating margin was 8.42% on revenue of ₩452.3bn; the year before, 9.1%.",
        );
        assert_eq!(verdict("8.4%", &passage, false), Verdict::Matched);
        assert_eq!(verdict("8.42%", &passage, false), Verdict::Matched);
        assert_eq!(verdict("₩452.3bn", &passage, false), Verdict::Matched);
        assert_eq!(verdict("₩452bn", &passage, false), Verdict::Matched);
        assert_eq!(verdict("8.5%", &passage, false), Verdict::NotFound);
        // Strict comparisons require compatible units.
        assert_eq!(verdict("452.3", &passage, false), Verdict::NotFound);
        // The rounding edge is half a unit of the last printed digit.
        let edge = passage_candidates("margin 8.45%");
        assert_eq!(verdict("8.4%", &edge, false), Verdict::Matched);
        let past = passage_candidates("margin 8.4501%");
        assert_eq!(verdict("8.4%", &past, false), Verdict::NotFound);
        // The span marks the printed number with its unit.
        let text = "Revenue was ₩452.3bn.";
        let (found, index) = check(&printed("₩452.3bn"), &passage_candidates(text), false);
        assert_eq!(found, Verdict::Matched);
        let Place::Span { start, end } = passage_candidates(text)[index.unwrap()].place.clone()
        else {
            panic!("passage candidates carry spans");
        };
        assert_eq!(&text[start..end], "₩452.3bn");
    }

    #[test]
    fn data_rows_match_after_scale_with_their_pointer() {
        let rows = json!({"facts": [
            {"canonical_concept": "operating_income", "value": "38100000000", "unit": "KRW", "scale": "1"},
            {"canonical_concept": "revenue", "value": 452_312_000_000_i64, "unit": "KRW", "scale": "1"},
        ]});
        let candidates = data_candidates(&rows);
        let (found, index) = check(&printed("₩452.3bn"), &candidates, false);
        assert_eq!(found, Verdict::Rounded);
        assert_eq!(
            candidates[index.unwrap()].place,
            Place::Pointer("/facts/1/value".into())
        );
        assert_eq!(verdict("4,523억 원", &candidates, false), Verdict::Rounded);
        assert_eq!(verdict("381억 원", &candidates, false), Verdict::Rounded);
        assert_eq!(verdict("4,600억 원", &candidates, false), Verdict::NotFound);
        // A Korean passage compound and grouping.
        let korean = passage_candidates("연결 매출액은 1조 2,345억원, 영업이익은 381억원이었다.");
        assert_eq!(verdict("1조 2,345억 원", &korean, false), Verdict::Matched);
        assert_eq!(verdict("381억원", &korean, false), Verdict::Matched);
        assert_eq!(verdict("₩1.2345tn", &korean, false), Verdict::Rounded);
    }

    #[test]
    fn calculations_report_rounding_and_the_nearest_value_when_they_differ() {
        let calc = vec![
            Candidate {
                value: 8.417_329,
                unit: Unit::Percent,
                place: Place::Pointer("/values/0".into()),
                inferred_scale: false,
                direction: None,
                cell: None,
                currency: None,
            },
            Candidate {
                value: 38_100_000_000.0,
                unit: Unit::Plain,
                place: Place::Pointer("/inputs/0".into()),
                inferred_scale: false,
                direction: None,
                cell: None,
                currency: None,
            },
            Candidate {
                value: 0.084_173,
                unit: Unit::Plain,
                place: Place::Pointer("/inputs/9".into()),
                inferred_scale: false,
                direction: None,
                cell: None,
                currency: None,
            },
        ];
        assert_eq!(
            check(&printed("8.4%"), &calc, true),
            (Verdict::Matched, Some(0))
        );
        assert_eq!(
            check(&printed("8.42%"), &calc, true),
            (Verdict::Matched, Some(0))
        );
        // A plain input in base units reads in the printed scale.
        assert_eq!(
            check(&printed("₩38.1bn"), &calc, true),
            (Verdict::Rounded, Some(1))
        );
        // A fraction becomes a percent only as a rounded reading.
        let fraction = [calc[2].clone()];
        assert_eq!(check(&printed("8.4%"), &fraction, true).0, Verdict::Rounded);
        // Nothing within precision: the calculation differs and names its nearest value.
        assert_eq!(
            check(&printed("9.1%"), &calc, true),
            (Verdict::Differs, Some(0))
        );
        assert_eq!(
            check(&printed("9.1%"), &calc[..1], false).0,
            Verdict::NotFound
        );
        // Negative numbers keep their sign.
        let change = passage_candidates("shares fell -3.1% on the day");
        assert_eq!(verdict("-3.1%", &change, false), Verdict::Matched);
        assert_eq!(verdict("3.1%", &change, false), Verdict::NotFound);
    }
    #[test]
    fn identifiers_dates_offsets_and_codes_are_never_candidates() {
        let rows = json!({
            "dataset_ref": {"dataset_id": "ds_1", "revision": 3},
            "match_offset": 1234,
            "revision": 7,
            "OutBlock_1": [{"BAS_DD": "20260318", "ISU_CD": "KR7990221002", "ISU_SRT_CD": "990221",
                "TDD_CLSPRC": "41,200", "FLUC_RT": "-1.20"}],
            "output": {"mksc_shrn_iscd": "990221", "stck_cntg_hour": "153000", "stck_prpr": "41200",
                "pdno": "005930"},
            "facts": [{"rcept_no": "20260318000123", "corp_code": "00990221", "account_id": "ifrs_Revenue",
                "createdAtMs": 1_773_000_000_000_i64, "ord": 12, "thstrm_amount": "452312000000"}],
            "code": "005930"
        });
        let values: Vec<f64> = data_candidates(&rows)
            .into_iter()
            .map(|candidate| candidate.value)
            .collect();
        for identifier in [
            3.0,
            1234.0,
            7.0,
            20_260_318.0,
            990_221.0,
            153_000.0,
            5930.0,
            20_260_318_000_123.0,
            990_221.0,
            1_773_000_000_000.0,
            12.0,
        ] {
            assert!(!values.contains(&identifier), "{identifier} in {values:?}");
        }
        assert!(values.contains(&41_200.0));
        assert!(values.contains(&452_312_000_000.0));
        // A value field that is a code is not a number either.
        assert_eq!(field_number("005930"), None);
        // In text, a bracketed or suffixed six-digit ticker is a code.
        let text = passage_candidates("Solsup Foods (990221) and 990221.KS closed at ₩41,200");
        let values: Vec<f64> = text.iter().map(|candidate| candidate.value).collect();
        assert_eq!(values, [41_200.0]);
    }

    #[test]
    fn accounting_negatives_read_with_their_sign() {
        assert_eq!(field_number("(1,234)"), Some(-1234.0));
        assert_eq!(field_number("△1,234"), Some(-1234.0));
        assert_eq!(field_number("▲1,234"), Some(1234.0));
        assert_eq!(field_number("(-1,234)"), None);
        let text = "영업이익 △1,234억원, 순이익 (5,678)백만원 vs (12.5%) and (2026)";
        let found = passage_candidates(text);
        let read: Vec<(f64, &str)> = found
            .iter()
            .map(|candidate| {
                let Place::Span { start, end } = candidate.place else {
                    unreachable!()
                };
                (candidate.value, &text[start..end])
            })
            .collect();
        assert_eq!(
            read,
            [
                (-1234.0, "△1,234억원"),
                (-5678.0, "(5,678)"),
                (12.5, "12.5%"),
                (2026.0, "2026"),
            ]
        );
        // A bracketed share or an ungrouped year is not an accounting negative.
        assert_eq!(verdict("-1,234억원", &found, false), Verdict::Matched);
        assert_eq!(
            verdict("(1,234)", &passage_candidates("loss of (1,234)"), false),
            Verdict::Matched
        );
        assert_eq!(
            verdict("△1,234", &passage_candidates("(1,234)"), false),
            Verdict::Matched
        );
        assert_eq!(
            verdict("1,234", &passage_candidates("▲1,234"), false),
            Verdict::Matched
        );
        let rows = json!({"facts": [{"thstrm_amount": "(5,678)"}]});
        assert_eq!(find(-5678.0, Unit::Plain, &rows), Some(-5678.0));
    }

    /// `−` (U+2212) is a minus wherever a number is read: an answer's figure,
    /// evidence text and a provider's text field.
    #[test]
    fn the_minus_sign_is_a_minus_in_figures_text_and_fields() {
        for text in ["−3.1%", "-3.1%"] {
            let found = printed(text);
            assert_eq!((found.value, found.signed), (-3.1, true), "{text}");
        }
        assert_eq!(printed("KRW−5,000").value, -5000.0);
        assert_eq!(printed("₩−5,000").value, -5000.0);
        assert_eq!(printed("−₩5,000").value, -5000.0);
        for evidence in [
            "shares fell −3.1% on the day",
            "shares fell -3.1% on the day",
        ] {
            let found = passage_candidates(evidence);
            assert_eq!(
                verdict("−3.1%", &found, false),
                Verdict::Matched,
                "{evidence}"
            );
            assert_eq!(
                verdict("-3.1%", &found, false),
                Verdict::Matched,
                "{evidence}"
            );
            assert_eq!(
                verdict("3.1%", &found, false),
                Verdict::NotFound,
                "{evidence}"
            );
        }
        assert_eq!(field_number("−1.20"), Some(-1.2));
        assert_eq!(field_number("(−1,234)"), None);
    }

    fn check_direction(passage: &str, magnitude: &str, direction: Direction) {
        let candidates = passage_candidates(passage);
        assert!(
            candidates.iter().any(|c| c.direction == Some(direction)),
            "{passage}"
        );
        for (sign, expected) in [
            ("", Verdict::Matched),
            (
                "−",
                if direction == Direction::Fall {
                    Verdict::Matched
                } else {
                    Verdict::NotFound
                },
            ),
            (
                "+",
                if direction == Direction::Rise {
                    Verdict::Matched
                } else {
                    Verdict::NotFound
                },
            ),
        ] {
            assert_eq!(
                check(
                    &parse_printed(&format!("{sign}{magnitude}")).unwrap(),
                    &candidates,
                    false
                )
                .0,
                expected,
                "{sign}{magnitude} in {passage}"
            );
        }
    }

    #[test]
    fn english_direction() {
        for fall in [
            "shares fell by 4.81%",
            "not down 4.81%",
            "a 4.81% decline",
            "4.81% down.",
        ] {
            check_direction(fall, "4.81%", Direction::Fall);
        }
        check_direction("a loss of $70", "$70", Direction::Fall);
        check_direction("shares rose by 4.81%", "4.81%", Direction::Rise);
    }

    #[test]
    fn korean_direction() {
        check_direction("전년보다 4.81% 줄었고", "4.81%", Direction::Fall);
        check_direction("매출은 4.81% 증가했다", "4.81%", Direction::Rise);
    }

    #[test]
    fn chinese_direction() {
        for cue in [
            "下跌",
            "跌幅",
            "跌",
            "下降",
            "减少",
            "減少",
            "亏损",
            "虧損",
            "跌幅收窄至",
        ] {
            check_direction(&format!("盈利{cue}70元"), "70元", Direction::Fall);
        }
        for cue in ["上涨", "上漲", "涨幅", "漲幅", "增长", "增長"] {
            check_direction(&format!("盈利{cue}4.81%"), "4.81%", Direction::Rise);
        }
    }

    #[test]
    fn japanese_direction() {
        for cue in ["下落", "減少", "安", "赤字"] {
            check_direction(&format!("前日比70円{cue}"), "70円", Direction::Fall);
        }
        for cue in ["上昇", "増加", "高"] {
            check_direction(&format!("前日比70円{cue}"), "70円", Direction::Rise);
        }
        check_direction("株価は４．８１％下落", "4.81%", Direction::Fall);
    }

    #[test]
    fn german_direction() {
        check_direction("Die Aktie fiel um 4.81 %.", "4.81%", Direction::Fall);
        check_direction("Ein Anstieg von 4.81 %.", "4.81%", Direction::Rise);
    }

    #[test]
    fn french_direction() {
        check_direction("Une baisse de 4.81 %.", "4.81%", Direction::Fall);
        check_direction("En hausse de 4.81 %.", "4.81%", Direction::Rise);
    }

    #[test]
    fn spanish_direction() {
        check_direction("La cotización cayó un 4.81%.", "4.81%", Direction::Fall);
        check_direction("El precio subió un 4.81%.", "4.81%", Direction::Rise);
    }

    /// Each figure's direction in a passage, by value.
    fn directions(passage: &str) -> Vec<(f64, Option<Direction>)> {
        passage_candidates(passage)
            .iter()
            .map(|candidate| (candidate.value, candidate.direction))
            .collect()
    }

    #[test]
    fn market_report_verbs_state_falls_and_rises_in_every_language() {
        use Direction::{Fall, Rise};
        for (passage, magnitude, direction) in [
            // Korean: 내리다 and the other falls of a market report.
            ("코스닥은 1.58% 내린 635.45로", "1.58%", Fall),
            ("지수가 1.58% 내려 635.45를", "1.58%", Fall),
            ("지수가 1.58% 내렸다", "1.58%", Fall),
            ("지수가 1.58% 내리며", "1.58%", Fall),
            ("지수가 1.58% 내림세", "1.58%", Fall),
            ("주가가 1.58% 급락했다", "1.58%", Fall),
            ("주가가 1.58% 폭락했다", "1.58%", Fall),
            ("1.58% 약세를 보였다", "1.58%", Fall),
            ("1.58% 빠진 635.45", "1.58%", Fall),
            ("1.58% 빠졌다", "1.58%", Fall),
            ("1.58% 밀린 635.45", "1.58%", Fall),
            ("1.58% 밀려 635.45", "1.58%", Fall),
            ("1.58% 뒷걸음질했다", "1.58%", Fall),
            ("하락률 1.58%", "1.58%", Fall),
            ("코스닥은 1.58% 오른 645.45로", "1.58%", Rise),
            ("1.58% 올라 645.45", "1.58%", Rise),
            ("1.58% 올랐다", "1.58%", Rise),
            ("1.58% 오르며", "1.58%", Rise),
            ("1.58% 뛰었다", "1.58%", Rise),
            ("1.58% 급등", "1.58%", Rise),
            ("1.58% 강세", "1.58%", Rise),
            ("1.58% 반등했다", "1.58%", Rise),
            ("상승률 1.58%", "1.58%", Rise),
            // English
            ("The index slid 4.11% to 4,669.82", "4.11%", Fall),
            ("Shares tumbled 4.11%", "4.11%", Fall),
            ("Kospi lost 4.11%", "4.11%", Fall),
            ("closed 4.11% lower at 4,669.82", "4.11%", Fall),
            ("a 4.11% slump", "4.11%", Fall),
            ("down 200.14 points to 4,669.82", "200.14", Fall),
            ("200.14 points lower", "200.14", Fall),
            ("The index climbed 4.11%", "4.11%", Rise),
            ("Shares jumped 4.11%", "4.11%", Rise),
            ("closed 4.11% higher at 4,669.82", "4.11%", Rise),
            ("a 4.11% rally", "4.11%", Rise),
            // Japanese
            ("日経平均は3.31%下落した", "3.31%", Fall),
            ("株価は3.31%値下がりした", "3.31%", Fall),
            ("売上高は3%減の", "3%", Fall),
            ("利回りは3%低下", "3%", Fall),
            ("200.14ポイント安", "200.14", Fall),
            ("株価は3.31%値上がりした", "3.31%", Rise),
            ("売上高は3%増の", "3%", Rise),
            ("株価は3.31%反発", "3.31%", Rise),
            ("200.14ポイント高", "200.14", Rise),
            // Chinese
            ("指数跌幅4.11%", "4.11%", Fall),
            ("指数下滑4.11%", "4.11%", Fall),
            ("指数回落4.11%", "4.11%", Fall),
            ("指数下挫4.11%", "4.11%", Fall),
            ("同比降4.11%", "4.11%", Fall),
            ("指数下跌200.14点", "200.14", Fall),
            ("指数大涨4.11%", "4.11%", Rise),
            ("指数上升4.11%", "4.11%", Rise),
            ("指数攀升4.11%", "4.11%", Rise),
            ("指数反弹4.11%", "4.11%", Rise),
            ("指数升幅4.11%", "4.11%", Rise),
        ] {
            check_direction(passage, magnitude, direction);
        }
    }

    #[test]
    fn a_figure_restated_in_brackets_takes_the_word_of_its_change() {
        use Direction::{Fall, Rise};
        for (passage, expected) in [
            (
                "코스피 지수는 전장보다 200.14포인트(4.11%) 내린 4,669.82다.",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            (
                "코스닥 지수는 17.30포인트(2.68%) 오른 628.38이다.",
                vec![(17.3, Some(Rise)), (2.68, Some(Rise)), (628.38, None)],
            ),
            (
                "200.14포인트 하락(4.11%)",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall))],
            ),
            (
                "4.11%(200.14포인트) 하락한 4,669.82",
                vec![(4.11, Some(Fall)), (200.14, Some(Fall)), (4669.82, None)],
            ),
            (
                "The Kospi was down 200.14 points (4.11%) at 4,669.82.",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            (
                "The Kospi closed 200.14 points, or 4.11%, lower at 4,669.82.",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            (
                "The Kospi fell 200.14 points, or 4.11%, to 4,669.82.",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            (
                "The Kospi rose 200.14 points (4.11%) to 5,069.82.",
                vec![(200.14, Some(Rise)), (4.11, Some(Rise)), (5069.82, None)],
            ),
            (
                "日経平均は200.14ポイント(4.11%)安の4669.82",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            (
                "日経平均は200.14ポイント（4.11%）高の5069.82",
                vec![(200.14, Some(Rise)), (4.11, Some(Rise)), (5069.82, None)],
            ),
            (
                "沪指下跌200.14点(4.11%)，报4669.82点",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            (
                "沪指上涨200.14点（4.11%），报5069.82点",
                vec![(200.14, Some(Rise)), (4.11, Some(Rise)), (5069.82, None)],
            ),
        ] {
            assert_eq!(directions(passage), expected, "{passage}");
        }
        let found = passage_candidates("전장보다 200.14포인트(4.11%) 내린 4,669.82다.");
        assert_eq!(verdict("−4.11%", &found, false), Verdict::Matched);
        assert_eq!(verdict("4.11%", &found, false), Verdict::Matched);
        assert_eq!(verdict("+4.11%", &found, false), Verdict::NotFound);
        assert_eq!(verdict("−200.14", &found, false), Verdict::Matched);
        assert_eq!(verdict("4,669.82", &found, false), Verdict::Matched);
        assert_eq!(verdict("−4,669.82", &found, false), Verdict::NotFound);
    }

    #[test]
    fn a_word_after_a_list_of_rates_governs_each_of_them() {
        use Direction::{Fall, Rise};
        for (passage, expected) in [
            (
                "삼성전자 3.06%·SK하이닉스 2.52% 하락",
                vec![(3.06, Some(Fall)), (2.52, Some(Fall))],
            ),
            (
                "삼성전자는 3.06%, SK하이닉스는 2.52% 올랐다",
                vec![(3.06, Some(Rise)), (2.52, Some(Rise))],
            ),
            (
                "각각 3.06%, 2.52%, 1.10% 내렸다",
                vec![(3.06, Some(Fall)), (2.52, Some(Fall)), (1.1, Some(Fall))],
            ),
            (
                "Samsung 3.06% and SK Hynix 2.52% lower",
                vec![(3.06, Some(Fall)), (2.52, Some(Fall))],
            ),
            (
                "サムスン電子3.06%・SKハイニックス2.52%下落",
                vec![(3.06, Some(Fall)), (2.52, Some(Fall))],
            ),
            (
                "三星电子3.06%、SK海力士2.52%走高",
                vec![(3.06, Some(Rise)), (2.52, Some(Rise))],
            ),
            // Each figure with its own word keeps it.
            (
                "코스피 1.2% 상승·코스닥 0.5% 하락",
                vec![(1.2, Some(Rise)), (0.5, Some(Fall))],
            ),
        ] {
            assert_eq!(directions(passage), expected, "{passage}");
        }
        let headline = passage_candidates("삼성전자 3.06%·SK하이닉스 2.52% 하락");
        assert_eq!(verdict("−3.06%", &headline, false), Verdict::Matched);
        assert_eq!(verdict("+3.06%", &headline, false), Verdict::NotFound);
    }

    #[test]
    fn a_direction_word_binds_only_the_figure_it_governs() {
        use Direction::{Fall, Rise};
        for (passage, expected) in [
            // Each figure takes its own word; the levels after them none.
            (
                "코스피는 3.31% 내린 4,708.54에, 코스닥은 1.58% 오른 645.45에 마감했다.",
                vec![
                    (3.31, Some(Fall)),
                    (4708.54, None),
                    (1.58, Some(Rise)),
                    (645.45, None),
                ],
            ),
            (
                "3.31% 하락해 4708.54에 마감했다.",
                vec![(3.31, Some(Fall)), (4708.54, None)],
            ),
            (
                "코스피 3.31% 하락 4708.54 마감",
                vec![(3.31, Some(Fall)), (4708.54, None)],
            ),
            (
                "200.14포인트(4.11%) 하락 4,669.82",
                vec![(200.14, Some(Fall)), (4.11, Some(Fall)), (4669.82, None)],
            ),
            // Another word between them leaves the second figure its own.
            (
                "매출 3% 증가 손실 50억원",
                vec![(3.0, Some(Rise)), (50.0, Some(Fall))],
            ),
            // A word in another sentence, line or clause does not reach back.
            (
                "삼성전자 3.06%. SK하이닉스 2.52% 하락",
                vec![(3.06, None), (2.52, Some(Fall))],
            ),
            (
                "삼성전자 3.06%\nSK하이닉스 2.52% 하락",
                vec![(3.06, None), (2.52, Some(Fall))],
            ),
            (
                "삼성전자 3.06%였고, SK하이닉스는 2.52% 하락",
                vec![(3.06, None), (2.52, Some(Fall))],
            ),
            (
                "작년 3.06%와 비교해 2.52% 하락",
                vec![(3.06, None), (2.52, Some(Fall))],
            ),
            (
                "Rates held at 3.5%, Kosdaq 2.52% lower",
                vec![(3.5, None), (2.52, Some(Fall))],
            ),
            (
                "inflation 3%, with stocks 2.52% lower",
                vec![(3.0, None), (2.52, Some(Fall))],
            ),
            (
                "Samsung 3.06% and SK Hynix down 2.52%",
                vec![(3.06, None), (2.52, Some(Fall))],
            ),
            // A bracketed rate after a name is a level, not a restatement.
            ("점유율(25%) 하락", vec![(25.0, None)]),
            ("market share (25%) fell", vec![(25.0, None)]),
            // A word that introduces the next number belongs to it.
            ("4.81%下跌2%", vec![(4.81, None), (2.0, Some(Fall))]),
            (
                "4.81% declined by 2%",
                vec![(4.81, None), (2.0, Some(Fall))],
            ),
            // A bound word between keeps the figure bare.
            (
                "코스피가 23일 3% 넘게 하락해",
                vec![(23.0, None), (3.0, None)],
            ),
        ] {
            assert_eq!(directions(passage), expected, "{passage}");
        }
        let close = passage_candidates(
            "코스피는 3.31% 내린 4,708.54에, 코스닥은 1.58% 오른 645.45에 마감했다.",
        );
        assert_eq!(verdict("−3.31%", &close, false), Verdict::Matched);
        assert_eq!(verdict("+3.31%", &close, false), Verdict::NotFound);
        assert_eq!(verdict("+1.58%", &close, false), Verdict::Matched);
        assert_eq!(verdict("−1.58%", &close, false), Verdict::NotFound);
        assert_eq!(verdict("−4,708.54", &close, false), Verdict::NotFound);
        let bound = passage_candidates("코스피가 23일 3% 넘게 하락해");
        assert_eq!(verdict("3%", &bound, false), Verdict::Matched);
        let signed = passage_candidates("건설(-7.41%), 보험(-5.49%)");
        assert_eq!(verdict("−7.41%", &signed, false), Verdict::Matched);
        assert_eq!(verdict("−5.49%", &signed, false), Verdict::Matched);
        assert_eq!(verdict("7.41%", &signed, false), Verdict::NotFound);
    }

    #[test]
    fn direction_belongs_to_its_figure_and_never_overrides_a_printed_sign() {
        for passage in [
            "fell to 4.81%",
            "shutdown 4.81%",
            "down, 4.81%",
            "下跌。收在4.81%",
            "跌幅收窄至2%，收在4.81%",
            "up 4.81%, down 2%",
            "4.81% declined by 2%",
            "4.81% declined to 2%",
            "4.81%下跌至2%",
            "4.81%下跌2%",
            "4.81%安定",
            "收在4.81% 高値",
            "跌幅＋４．８１％",
            "涨幅+4.81%下落",
            "down +4.81%",
            "4.81%",
        ] {
            assert_eq!(
                verdict("−4.81%", &passage_candidates(passage), false),
                Verdict::NotFound,
                "{passage}"
            );
            assert_eq!(
                verdict("+4.81%", &passage_candidates(passage), false),
                Verdict::Matched,
                "{passage}"
            );
        }
    }

    #[test]
    fn cjk_figures_keep_their_stated_units_scales_and_original_byte_offsets() {
        for (source, token, answer) in [
            ("騰落率－４．８１％", "－４．８１％", "−４．８１％"),
            ("４．８１bp下落", "４．８１bp", "−4.81bp"),
            ("２億下落", "２億", "−20000万"),
            ("変動 △７０円", "△７０円", "−70円"),
            ("변동 ▲７０원", "▲７０원", "+70원"),
            ("營收下降２，５００萬元", "２，５００萬元", "−0.25億元"),
            ("營收上涨２亿元", "２亿元", "+20000万元"),
            ("이익 ２조원 감소", "２조원", "−20000억원"),
        ] {
            let printed = parse_printed(answer).unwrap();
            let candidates = passage_candidates(source);
            let (status, matched) = check(&printed, &candidates, false);
            assert!(
                matches!(status, Verdict::Matched | Verdict::Rounded),
                "{answer} in {source}: {candidates:?}"
            );
            let Place::Span { start, end } = candidates[matched.unwrap()].place else {
                panic!()
            };
            assert_eq!(&source[start..end], token);
        }
        assert_eq!(field_number("－２，５００．５"), Some(-2500.5));
        assert_eq!(
            verdict("−25億元", &passage_candidates("下降２，５００萬元"), false),
            Verdict::NotFound
        );
    }

    #[test]
    fn a_following_cue_must_govern_the_unsigned_number() {
        let falls = |text: &str| {
            passage_candidates(text)
                .iter()
                .map(|candidate| {
                    (
                        candidate.value,
                        candidate.direction == Some(Direction::Fall),
                    )
                })
                .collect::<Vec<_>>()
        };
        for text in [
            "판매량이 약 9% 줄었고",
            "판매량 9%감소",
            "가격이 9%  하락했다",
            "주가가 9% 떨어졌다",
            "마진이 9%p 낮아졌다",
            "9% lower than Q2",
            "a 9% decline",
            "a 9% drop in volume",
        ] {
            assert!(falls(text)[0].1, "{text}");
        }
        assert_eq!(falls("이익 1조 2,345억원 감소"), [(12_345.0, true)]);
        for text in [
            // Words of increase, particles and other words between.
            "판매량이 9% 늘었고",
            "52억원으로 줄었다",
            "248달러보다 낮아졌다",
            "9% 이상 줄었다",
            "9%가량 줄었다",
            "9%   하락",
            "9%\n감소",
            "9% higher",
            "9% down payment",
            "9% lowered",
            // A number with its own sign keeps it.
            "−9% 감소",
            "△9 감소",
            "(1,234) 감소",
        ] {
            assert!(falls(text).iter().all(|(_, fall)| !fall), "{text}");
        }
        // A signed figure reads the fall; an unsigned one the magnitude.
        let found = passage_candidates("판매량이 약 9% 줄었고");
        assert_eq!(verdict("−9%", &found, false), Verdict::Matched);
        assert_eq!(verdict("9%", &found, false), Verdict::Matched);
        assert_eq!(verdict("+9%", &found, false), Verdict::NotFound);
        assert_eq!(verdict("−9.0%", &found, false), Verdict::Matched);
        let rise = passage_candidates("판매량이 약 9% 늘었고");
        assert_eq!(verdict("−9%", &rise, false), Verdict::NotFound);
        assert_eq!(verdict("+9%", &rise, false), Verdict::Matched);
        // `−9% 감소` prints its sign: the figure must carry it.
        let printed_sign = passage_candidates("판매량 −9% 감소");
        assert_eq!(verdict("−9%", &printed_sign, false), Verdict::Matched);
        assert_eq!(verdict("9%", &printed_sign, false), Verdict::NotFound);
    }

    #[test]
    fn content_candidates_skip_a_results_metadata() {
        let page = json!({"status": 200, "content_bytes": 45231, "page_count": 12,
            "retrieved_at": "2026-03-18T00:00:00Z", "content": "Revenue rose to 4,523 units.",
            "rows": [{"value": "17", "page": 9}]});
        let values: Vec<f64> = content_candidates(&page, None)
            .into_iter()
            .map(|candidate| candidate.value)
            .collect();
        assert_eq!(values, [4523.0, 17.0]);
        assert!(data_candidates(&page)
            .iter()
            .any(|candidate| candidate.value == 45231.0));
    }

    #[test]
    fn only_declared_rates_are_percents() {
        let payload = json!({
            "field_units": {"growth": "%"},
            "rows": [{"growth": "−1.20", "unlabelled_pct": "5.20"}]
        });
        let found = data_candidates(&payload);
        assert_eq!(verdict("−1.20%", &found, false), Verdict::Matched);
        assert_eq!(verdict("−120%", &found, false), Verdict::NotFound);
        assert_eq!(verdict("5.20%", &found, false), Verdict::NotFound);
    }

    #[test]
    fn content_candidates_inherit_units_through_nested_wrappers() {
        let payload = json!({
            "field_units": {"value": "USD million"},
            "sections": {"rows": [
                {"value": 4500},
                {"field_units": {"value": "JPY thousand"}, "wrapper": {"value": "120000"}},
                {"field_units": {}, "wrapper": {"value": 6}}
            ]}
        });
        let candidates = content_candidates(&payload, None);
        assert_eq!(candidates.len(), 3);
        for (candidate, (path, unit, currency)) in candidates.iter().zip([
            ("/sections/rows/0/value", Unit::Amount(1e6), Some("USD")),
            (
                "/sections/rows/1/wrapper/value",
                Unit::Amount(1e3),
                Some("JPY"),
            ),
            ("/sections/rows/2/wrapper/value", Unit::Raw, None),
        ]) {
            assert_eq!(candidate.place, Place::Pointer(path.into()));
            assert_eq!((candidate.unit, candidate.currency), (unit, currency));
        }
    }
}
