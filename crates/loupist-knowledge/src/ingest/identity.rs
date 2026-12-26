use super::{key, parse::Row};
use crate::{
    figi::validate_figi,
    records::{currency, text},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::LazyLock};

pub(super) type Resolution<T> = Result<T, &'static str>;
pub(super) const FIELDS: [&str; 13] = [
    "entity",
    "symbol",
    "ticker",
    "venue",
    "terms",
    "quoteCurrency",
    "lei",
    "isin",
    "figi",
    "figiLevel",
    "instrument",
    "network",
    "contract",
];

#[derive(Deserialize)]
struct Venues {
    venues: HashMap<String, String>,
    suffixes: HashMap<String, String>,
}
fn venues() -> Resolution<&'static Venues> {
    static REGISTRY: LazyLock<serde_json::Result<Venues>> =
        LazyLock::new(|| serde_json::from_str(include_str!("../../data/venues.json")));
    REGISTRY
        .as_ref()
        .map_err(|_| "The exchange registry is unavailable.")
}

pub(super) fn check_venues() -> crate::Result<()> {
    venues().map(|_| ()).map_err(|_| crate::Error::Unavailable)
}

pub(super) fn mic(venue: &str) -> Resolution<&str> {
    if let Some(id) = venues()?.venues.get(venue) {
        Ok(id)
    } else if venue.len() == 4 && venue.bytes().all(|c| c.is_ascii_alphanumeric()) {
        Ok(venue)
    } else {
        Err("Use a four-character MIC or a recognized exchange name for venue.")
    }
}

fn market_symbol(input: &str, venue: &mut String) -> Resolution<String> {
    let mut qualify = |market: &str| {
        let id = mic(market)?;
        if !venue.is_empty() && venue != id {
            return Err("The symbol prefix or suffix conflicts with the supplied venue.");
        }
        *venue = id.into();
        Ok(())
    };
    let mut ticker = input;
    if let Some((market, code)) = input.split_once(':') {
        qualify(market)?;
        ticker = code;
    }
    if let Some((code, market)) = ticker.rsplit_once('.') {
        if let Some(mic) = venues()?.suffixes.get(market) {
            qualify(mic)?;
            ticker = code;
        }
    }
    if ticker.is_empty() || ticker.contains(':') || ticker.trim() != ticker {
        return Err("Provide a ticker after the venue prefix and before the market suffix.");
    }
    Ok(ticker.into())
}

fn digits(value: &str) -> Option<Vec<u32>> {
    let mut result = vec![];
    for c in value.chars() {
        let n = c.to_digit(36)?;
        if n >= 10 {
            result.push(n / 10);
        }
        result.push(n % 10);
    }
    Some(result)
}

fn valid_isin(value: &str) -> bool {
    value.len() == 12
        && value.bytes().all(|b| b.is_ascii_alphanumeric())
        && value[..2].bytes().all(|b| b.is_ascii_uppercase())
        && value.as_bytes()[11].is_ascii_digit()
        && digits(value).is_some_and(|digits| {
            digits
                .iter()
                .rev()
                .enumerate()
                .map(|(i, d)| {
                    let v = d * (1 + i as u32 % 2);
                    v / 10 + v % 10
                })
                .sum::<u32>()
                .is_multiple_of(10)
        })
}

fn valid_lei(value: &str) -> bool {
    value.len() == 20
        && value.bytes().all(|b| b.is_ascii_alphanumeric())
        && value[18..].bytes().all(|b| b.is_ascii_digit())
        && digits(value).is_some_and(|digits| digits.iter().fold(0, |v, d| (v * 10 + d) % 97) == 1)
}

// Source claims live with the reviewed figure. They never register an asset or verify a provider.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Claim {
    pub entity: String,
    pub ticker: String,
    pub venue: String,
    pub terms: String,
    pub quote_currency: String,
    pub lei: String,
    pub isin: String,
    pub figi: String,
    pub figi_level: String,
    pub instrument: String,
    pub network: String,
    pub contract: String,
}

impl Claim {
    pub(super) fn listed(&self) -> bool {
        !self.venue.is_empty()
            && !self.ticker.is_empty()
            && matches!(
                self.instrument.as_str(),
                "" | "equity" | "etf" | "fund" | "bond"
            )
    }

    pub(super) fn parse(row: &Row) -> Resolution<Self> {
        for v in FIELDS.iter().filter_map(|k| row.get(k)) {
            if text(v).is_err() || v.contains(['\u{2028}', '\u{2029}']) {
                return Err("Use trimmed, single-line identity fields up to 256 UTF-8 bytes.");
            }
        }
        let get = |k| row.get(k).unwrap_or_default();
        let upper = |k| get(k).to_ascii_uppercase();
        let instrument = get("instrument").to_owned();
        let listed = matches!(instrument.as_str(), "" | "equity" | "etf" | "fund" | "bond");
        let mut venue = upper("venue");
        if listed && !venue.is_empty() {
            venue = mic(&venue)?.into();
        }
        let mut ticker = String::new();
        for input in ["symbol", "ticker"].iter().filter_map(|k| row.get(k)) {
            let code = if listed {
                market_symbol(&input.to_ascii_uppercase(), &mut venue)?
            } else {
                input.to_owned()
            };
            if !ticker.is_empty() && code != ticker {
                return Err(
                    "The symbol and ticker identify different assets. Check both source columns.",
                );
            }
            ticker = code;
        }
        let entity = key(get("entity"));
        for value in [&entity, &key(&ticker)]
            .into_iter()
            .filter(|v| !v.is_empty())
        {
            if !value.chars().any(char::is_alphanumeric)
                || matches!(
                    value.as_str(),
                    "n/a" | "unknown" | "null" | "undefined" | "mixed"
                )
                || (!value.bytes().all(|b| b.is_ascii_digit())
                    && super::metrics::quantity_label(value))
            {
                return Err("Replace missing or numeric value placeholders with the original subject name or ticker.");
            }
        }
        let lei = upper("lei");
        let isin = upper("isin");
        let figi = upper("figi");
        let figi_level = if figi.is_empty() {
            if row.get("figiLevel").is_some() {
                return Err("Specify figi when supplying figiLevel.");
            }
            String::new()
        } else {
            validate_figi(&figi).map_err(|_| "Check the FIGI format and check digit.")?;
            let level = row.get("figiLevel").unwrap_or("trading_venue");
            if !matches!(
                level,
                "trading_venue"
                    | "composite"
                    | "share_class"
                    | "crypto_asset"
                    | "crypto_pair"
                    | "crypto_product"
            ) {
                return Err("Check figiLevel against the source's FIGI type.");
            }
            level.into()
        };
        if !lei.is_empty() && (!valid_lei(&lei) || !instrument.is_empty()) {
            return Err("Check the LEI format and check digits. Use lei on an issuer row without instrument.");
        }
        if !isin.is_empty() && !valid_isin(&isin) {
            return Err("Check the ISIN format and check digit.");
        }
        if row.get("quoteCurrency").is_some_and(|c| {
            currency(c).is_err()
                || (listed && (c.len() != 3 || !c.bytes().all(|b| b.is_ascii_uppercase())))
        }) {
            return Err(
                "Use an uppercase quoteCurrency code, three letters for a listed security.",
            );
        }
        if (row.get("network").is_some() || row.get("contract").is_some())
            && (instrument != "crypto" || get("network").is_empty())
        {
            return Err("Use network and optional contract with instrument=crypto.");
        }
        if instrument.is_empty()
            && ticker.is_empty()
            && ["venue", "terms", "quoteCurrency"]
                .iter()
                .any(|k| row.get(k).is_some())
        {
            return Err("Supply a symbol or ticker with listing qualifiers.");
        }
        if get("entity").is_empty()
            && ticker.is_empty()
            && (!instrument.is_empty() || (lei.is_empty() && isin.is_empty() && figi.is_empty()))
        {
            return Err("Supply an entity, symbol, ticker, LEI, ISIN or FIGI. Instruments require an entity or symbol.");
        }
        Ok(Self {
            entity,
            ticker,
            venue,
            terms: get("terms").into(),
            quote_currency: get("quoteCurrency").into(),
            lei,
            isin,
            figi,
            figi_level,
            instrument,
            network: get("network").into(),
            contract: get("contract").into(),
        })
    }

    pub(crate) fn identifiers(&self, name: &str) -> Option<Value> {
        let mut ids = json!({});
        for (k, v) in [("lei", &self.lei), ("isin", &self.isin)] {
            if !v.is_empty() {
                ids[k] = json!(v);
            }
        }
        if !self.figi.is_empty() {
            ids["figi"] = json!({"value":self.figi,"level":self.figi_level});
        }
        if self.listed() {
            let mut listing = json!({"mic":self.venue,"ticker":self.ticker});
            if !self.terms.is_empty() {
                listing["shareClass"] = json!(self.terms);
            }
            if !self.quote_currency.is_empty() {
                listing["currency"] = json!(self.quote_currency);
            }
            ids["listing"] = listing;
        }
        if matches!(
            self.instrument.as_str(),
            "equity"
                | "bond"
                | "etf"
                | "fund"
                | "crypto"
                | "fx"
                | "commodity"
                | "index"
                | "private"
                | "macro"
                | "other"
        ) {
            let symbol = if self.ticker.is_empty() {
                name
            } else {
                &self.ticker
            };
            let mut instrument = json!({"category":self.instrument,"symbol":symbol});
            if !self.network.is_empty() {
                instrument["network"] = json!(self.network);
            }
            if !self.contract.is_empty() {
                instrument["contract"] = json!(self.contract);
            }
            ids["instrument"] = instrument;
        }
        (ids != json!({})).then_some(ids)
    }
}
