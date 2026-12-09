//! Price facts projected from an acknowledged retained provider result.
use std::collections::BTreeMap;

use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Deserialize;
use serde_json::Value;

use super::{asset_error, KnowledgeResult};
use crate::commands::assets::wire::{
    AssetPricePoint, AssetQuoteKind, AssetReferenceFields, AssetStoredPrice, CurrencySource,
    PriceFields, PriceReadState, RollingDates, SavedPriceRead, SavedReadCall,
};

#[derive(Clone, Debug)]
pub(crate) struct Stored {
    pub read: SavedPriceRead,
    pub price: Option<AssetStoredPrice>,
    pub generation: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub(crate) enum PriceBasis {
    Absent,
    Generation(String),
}

pub(crate) fn basis(tx: &Transaction<'_>, owner: &str, asset: &str) -> KnowledgeResult<PriceBasis> {
    Ok(load(tx, owner, asset)?.map_or(PriceBasis::Absent, |saved| {
        PriceBasis::Generation(saved.generation)
    }))
}

#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub(crate) struct StagedPriceRead {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack_ref: Option<String>,
    #[serde(default)]
    pub expected: Option<PriceBasis>,
    #[serde(default)]
    pub expected_follow: Option<String>,
    #[serde(default)]
    pub needs_follow: bool,
    #[serde(default)]
    pub history_dataset: Option<crate::datasets::DatasetRef>,
    pub asset_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exchange: Option<String>,
    pub read: SavedPriceRead,
    pub price: AssetStoredPrice,
    pub history: Vec<AssetPricePoint>,
}

pub(crate) fn load(
    tx: &Transaction<'_>,
    loupist: &str,
    asset: &str,
) -> KnowledgeResult<Option<Stored>> {
    let row: Option<(String, Option<String>, String)> = tx
        .query_row(
            "SELECT read_json,price_json,generation FROM knowledge_saved_price_reads
         WHERE loupist_id=?1 AND asset_id=?2",
            params![loupist, asset],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    row.map(|(read, price, generation)| -> KnowledgeResult<Stored> {
        let price = price
            .map(|value| serde_json::from_str::<AssetStoredPrice>(&value))
            .transpose()?
            .map(|mut price| {
                // Saved before the source was recorded: a stated currency came from the result.
                if price.currency.is_some() && price.currency_source == CurrencySource::None {
                    price.currency_source = CurrencySource::Result;
                }
                price
            });
        Ok(Stored {
            read: serde_json::from_str(&read)?,
            price,
            generation,
        })
    })
    .transpose()
}

fn add_points(
    tx: &Transaction<'_>,
    loupist: &str,
    asset: &str,
    points: &[AssetPricePoint],
) -> KnowledgeResult<()> {
    let mut statement = tx.prepare_cached(
        "INSERT INTO knowledge_asset_price_points(loupist_id,asset_id,fact_date,value,close_value)
         VALUES(?1,?2,?3,?4,?5) ON CONFLICT(loupist_id,asset_id,fact_date) DO UPDATE SET
         value=excluded.value,close_value=COALESCE(excluded.close_value,knowledge_asset_price_points.close_value)",
    )?;
    for point in points {
        statement.execute(params![
            loupist,
            asset,
            point.date,
            point.value,
            point.close
        ])?;
    }
    Ok(())
}

pub(crate) fn points(
    tx: &Transaction<'_>,
    loupist: &str,
    asset: &str,
) -> KnowledgeResult<Vec<AssetPricePoint>> {
    points_through(tx, loupist, asset, None)
}

pub(crate) fn points_through(
    tx: &Transaction<'_>,
    loupist: &str,
    asset: &str,
    cutoff: Option<NaiveDate>,
) -> KnowledgeResult<Vec<AssetPricePoint>> {
    let mut statement = tx.prepare(
        "SELECT fact_date,value,close_value FROM knowledge_asset_price_points
         WHERE loupist_id=?1 AND asset_id=?2 AND (?3 IS NULL OR fact_date <= ?3)
         ORDER BY fact_date DESC LIMIT 4000",
    )?;
    let rows = statement.query_map(
        params![loupist, asset, cutoff.map(|day| day.to_string())],
        |row| {
            Ok(AssetPricePoint {
                date: row.get(0)?,
                value: row.get(1)?,
                close: row.get(2)?,
            })
        },
    )?;
    let mut points = rows.collect::<Result<Vec<_>, _>>()?;
    points.reverse();
    Ok(points)
}

fn price_date(date: &str) -> Option<NaiveDateTime> {
    let date = date.trim();
    if let Ok(time) = DateTime::parse_from_rfc3339(date) {
        return Some(time.naive_local());
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"] {
        if let Ok(time) = NaiveDateTime::parse_from_str(date, format) {
            return Some(time);
        }
    }
    let parsed = if date.len() == 8 && date.bytes().all(|byte| byte.is_ascii_digit()) {
        NaiveDate::parse_from_str(date, "%Y%m%d").ok()
    } else if date
        .split(['-', '/'])
        .next()
        .is_some_and(|field| field.len() == 4)
    {
        NaiveDate::parse_from_str(date, "%Y-%m-%d")
            .or_else(|_| NaiveDate::parse_from_str(date, "%Y/%m/%d"))
            .ok()
    } else if date
        .rsplit('/')
        .next()
        .is_some_and(|field| field.len() == 4)
    {
        let month_first = NaiveDate::parse_from_str(date, "%m/%d/%Y").ok();
        let day_first = NaiveDate::parse_from_str(date, "%d/%m/%Y").ok();
        match (month_first, day_first) {
            (Some(a), Some(b)) if a != b => None,
            (a, b) => a.or(b),
        }
    } else {
        None
    };
    parsed?.and_hms_opt(0, 0, 0)
}

fn session_date(date: &str, market: Option<&str>) -> Option<NaiveDate> {
    if let (Some(zone), Ok(instant)) = (
        market.and_then(crate::market_calendar::time_zone),
        DateTime::parse_from_rfc3339(date),
    ) {
        return Some(instant.with_timezone(&zone).date_naive());
    }
    Some(price_date(date)?.date())
}

fn confirmed_close(
    kind: Option<AssetQuoteKind>,
    value: f64,
    date: NaiveDate,
    market: Option<&str>,
) -> Option<f64> {
    (kind == Some(AssetQuoteKind::Close)
        && market.is_none_or(|m| {
            crate::market_calendar::time_zone(m).is_none()
                || crate::market_calendar::is_trading_day(m, date)
        }))
    .then_some(value)
}

pub(crate) fn point(price: &AssetStoredPrice, market: Option<&str>) -> Option<AssetPricePoint> {
    let date = session_date(&price.date, market)?;
    Some(AssetPricePoint {
        date: date.to_string(),
        close: confirmed_close(price.kind, price.value, date, market),
        value: price.value,
    })
}

/// Writes the saved read and returns whether it replaced an existing one.
pub(crate) fn save(
    tx: &Transaction<'_>,
    loupist: &str,
    staged: &StagedPriceRead,
) -> KnowledgeResult<bool> {
    let asset = &staged.asset_id;
    let previous = load(tx, loupist, asset)?;
    if previous.as_ref().is_some_and(|stored| {
        stored.read.current != staged.read.current
            || stored.read.history != staged.read.history
            || stored
                .price
                .as_ref()
                .is_some_and(|old| old.currency != staged.price.currency)
    }) {
        tx.execute(
            "DELETE FROM knowledge_asset_price_points WHERE loupist_id=?1 AND asset_id=?2",
            params![loupist, asset],
        )?;
    }
    tx.execute(
        "INSERT INTO knowledge_saved_price_reads(loupist_id,asset_id,read_json,price_json,generation)
         VALUES(?1,?2,?3,?4,?5) ON CONFLICT(loupist_id,asset_id) DO UPDATE
         SET read_json=excluded.read_json,price_json=excluded.price_json,generation=excluded.generation",
        params![loupist, asset, serde_json::to_string(&staged.read)?, serde_json::to_string(&staged.price)?, super::mint_id("apr")],
    )?;
    add_points(tx, loupist, asset, &staged.history)?;
    if let Some(point) = point(&staged.price, staged.exchange.as_deref()) {
        add_points(tx, loupist, asset, &[point])?;
    }
    super::bump(tx, loupist, asset)?;
    Ok(previous.is_some())
}

pub(crate) fn settle(
    tx: &Transaction<'_>,
    loupist: &str,
    asset: &str,
    expected: &Stored,
    result: Result<AssetStoredPrice, PriceReadState>,
    market: Option<&str>,
) -> KnowledgeResult<bool> {
    let mut read = expected.read.clone();
    let price = match result {
        Ok(price) => {
            read.state = PriceReadState::Ready;
            Some(price)
        }
        Err(state) => {
            read.state = state;
            expected.price.clone()
        }
    };
    if read == expected.read && price == expected.price {
        // A replay can confirm a previously unclassified observation from a v16 cache.
        if let Some(observation) = price
            .as_ref()
            .filter(|_| read.state == PriceReadState::Ready)
            .and_then(|price| point(price, market))
            .filter(|p| p.close.is_some())
        {
            return Ok(tx.execute(
                "UPDATE knowledge_asset_price_points SET close_value=?4 WHERE loupist_id=?1
                 AND asset_id=?2 AND fact_date=?3 AND close_value IS NULL AND EXISTS (
                    SELECT 1 FROM knowledge_saved_price_reads WHERE loupist_id=?1 AND asset_id=?2 AND generation=?5)",
                params![loupist, asset, observation.date, observation.close, expected.generation],
            )? > 0);
        }
        return Ok(false);
    }
    if tx.execute(
        "UPDATE knowledge_saved_price_reads SET read_json=?4,price_json=?5,generation=?6
         WHERE loupist_id=?1 AND asset_id=?2 AND generation=?3",
        params![
            loupist,
            asset,
            expected.generation,
            serde_json::to_string(&read)?,
            price.as_ref().map(serde_json::to_string).transpose()?,
            super::mint_id("apr")
        ],
    )? == 0
    {
        return Ok(false);
    }
    if expected
        .price
        .as_ref()
        .zip(price.as_ref())
        .is_some_and(|(old, new)| old.currency != new.currency)
    {
        tx.execute(
            "DELETE FROM knowledge_asset_price_points WHERE loupist_id=?1 AND asset_id=?2",
            params![loupist, asset],
        )?;
    }
    if let Some(point) = price
        .as_ref()
        .filter(|_| read.state == PriceReadState::Ready)
        .and_then(|price| point(price, market))
    {
        add_points(tx, loupist, asset, &[point])?;
    }
    super::bump(tx, loupist, asset)?;
    Ok(true)
}

pub(crate) fn settle_history(
    tx: &Transaction<'_>,
    loupist: &str,
    asset: &str,
    expected: &Stored,
    points: &[AssetPricePoint],
    market: Option<&str>,
) -> KnowledgeResult<()> {
    if let Some(stored) = load(tx, loupist, asset)?.filter(|stored| {
        stored.read.current == expected.read.current
            && stored.read.history == expected.read.history
            && stored.price.as_ref().and_then(|p| p.currency.as_ref())
                == expected.price.as_ref().and_then(|p| p.currency.as_ref())
    }) {
        add_points(tx, loupist, asset, points)?;
        // An overlapping current replay can settle first. Its point still wins that day.
        if let Some(point) = stored.price.as_ref().and_then(|price| point(price, market)) {
            add_points(tx, loupist, asset, &[point])?;
        }
    }
    Ok(())
}

fn field_rows<'a>(payload: &'a Value, fields: &PriceFields) -> KnowledgeResult<Vec<&'a Value>> {
    let pointer = |value: &str| value.len() <= 512 && (value.is_empty() || value.starts_with('/'));
    if ![
        Some(&fields.value),
        Some(&fields.date),
        fields.currency.as_ref(),
        fields.rows.as_ref(),
    ]
    .into_iter()
    .flatten()
    .all(|value| pointer(value))
    {
        return Err(asset_error(
            "price_fields",
            "Use JSON Pointers into the retained result.",
        ));
    }
    match &fields.rows {
        Some(rows) => payload
            .pointer(rows)
            .and_then(Value::as_array)
            .map(|rows| rows.iter().collect())
            .ok_or_else(|| asset_error("price_fields", "The rows pointer must select an array.")),
        None => Ok(vec![payload]),
    }
}

fn decimal(text: &str) -> Option<f64> {
    if text.len() > 64 {
        return None;
    }
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = unsigned
        .split_once('.')
        .map_or((unsigned, None), |(whole, fraction)| {
            (whole, Some(fraction))
        });
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole)
        || (whole.len() > 1 && whole.starts_with('0'))
        || fraction.is_some_and(|part| !digits(part))
    {
        return None;
    }
    text.parse().ok()
}

/// With rows, a currency the row does not state is read from the whole result, where list
/// providers usually state it once.
fn price_value(row: &Value, root: &Value, fields: &PriceFields) -> Option<(f64, Option<String>)> {
    let raw = row.pointer(&fields.value)?;
    let value = raw
        .as_f64()
        .or_else(|| decimal(raw.as_str()?))
        .filter(|value| value.is_finite())?;
    let currency = match &fields.currency {
        Some(field) => match row.pointer(field).or_else(|| root.pointer(field)) {
            Some(Value::Null) | None => None,
            Some(value) => {
                let text = value.as_str().filter(|text| {
                    text.chars().count() <= 24 && !text.chars().any(char::is_control)
                })?;
                (!text.trim().is_empty()).then(|| text.to_owned())
            }
        },
        None => None,
    };
    Some((value, currency))
}

struct DatedPrice<'a> {
    value: f64,
    date: &'a str,
    parsed: Option<NaiveDateTime>,
    currency: Option<String>,
}

fn dated_prices<'a>(
    payload: &'a Value,
    fields: &PriceFields,
    require_date: bool,
) -> KnowledgeResult<Vec<DatedPrice<'a>>> {
    let mut prices = Vec::new();
    for row in field_rows(payload, fields)? {
        let date = row
            .pointer(&fields.date)
            .and_then(Value::as_str)
            .filter(|date| {
                !date.trim().is_empty()
                    && date.chars().count() <= 96
                    && !date.chars().any(char::is_control)
            });
        let parsed = date.and_then(|value| {
            DateTime::parse_from_rfc3339(value)
                .ok()
                .map(|time| time.naive_utc())
                .or_else(|| price_date(value))
        });
        if require_date && parsed.is_none() {
            return Err(asset_error(
                "price_fields",
                "Use a field with ISO dates (YYYY-MM-DD) or ISO timestamps for the price rows.",
            ));
        }
        if let (Some(date), Some((value, currency))) = (date, price_value(row, payload, fields)) {
            prices.push(DatedPrice {
                value,
                date,
                parsed,
                currency,
            });
        }
    }
    Ok(prices)
}

// The selected JSON Pointer names the field the provider returned. A generic
// numeric field has no quote meaning, even on an otherwise recognizable row.
fn quote_kind(pointer: &str) -> Option<AssetQuoteKind> {
    match pointer.rsplit_once('/')?.1 {
        "open" => Some(AssetQuoteKind::Open),
        "high" => Some(AssetQuoteKind::High),
        "low" => Some(AssetQuoteKind::Low),
        "close" | "close_price" => Some(AssetQuoteKind::Close),
        "adjusted_close" | "adj_close" | "adjClose" => Some(AssetQuoteKind::AdjustedClose),
        "last" | "last_price" | "lastPrice" => Some(AssetQuoteKind::Last),
        "bid" | "bid_price" | "bidPrice" => Some(AssetQuoteKind::Bid),
        "ask" | "ask_price" | "askPrice" => Some(AssetQuoteKind::Ask),
        _ => None,
    }
}

pub(crate) fn price(
    payload: &Value,
    fields: &PriceFields,
    provider: String,
    source_url: Option<String>,
    dataset: crate::datasets::DatasetRef,
) -> KnowledgeResult<AssetStoredPrice> {
    let price = dated_prices(payload, fields, fields.rows.is_some())?
        .into_iter()
        .max_by_key(|price| price.parsed)
        .ok_or_else(|| {
            asset_error(
                "price_fields",
                "The retained result needs a finite number and a stated date.",
            )
        })?;
    Ok(AssetStoredPrice {
        kind: quote_kind(&fields.value),
        value: price.value,
        date: price.date.to_owned(),
        currency_source: if price.currency.is_some() {
            CurrencySource::Result
        } else {
            CurrencySource::None
        },
        currency: price.currency,
        provider,
        source_url,
        dataset,
    })
}

/// KIS index levels are points. These operations stay unitless on read even
/// when the saved listing names a Korean board.
const INDEX_PRICE_OPERATIONS: &[&str] = &[
    "domestic_stock.inquire_index_price",
    "domestic_stock.inquire_daily_indexchartprice",
    "domestic_stock.inquire_index_daily_price",
    "domestic_stock.inquire_time_indexchartprice",
    "overseas_stock.inquire_time_indexchartprice",
];

/// Completes a saved price in memory for every reader. An index level stays
/// unitless, and a listing-inferred currency already stored on that level is
/// cleared. A currency the result already states is kept. This edits `price`
/// only: it runs no SQL, so a `query_only` transaction can call it.
pub(crate) fn project_saved_price(
    price: &mut AssetStoredPrice,
    quoted: Option<&str>,
    symbol: Option<&str>,
    listing: Option<&AssetReferenceFields>,
    call: Option<&SavedReadCall>,
) {
    if unitless_index(listing, call) {
        if price.currency_source == CurrencySource::Listing {
            price.currency = None;
        }
        if price.currency.is_none() {
            price.currency_source = CurrencySource::None;
        }
        return;
    }
    complete_currency(price, quoted, symbol, listing);
}

fn unitless_index(listing: Option<&AssetReferenceFields>, call: Option<&SavedReadCall>) -> bool {
    listing
        .and_then(|fields| fields.security_type.as_deref())
        .is_some_and(is_index_security)
        || call.is_some_and(call_is_index_price)
}

fn is_index_security(value: &str) -> bool {
    let value = value.trim();
    value.eq_ignore_ascii_case("index") || value.eq_ignore_ascii_case("equity index")
}

fn call_is_index_price(call: &SavedReadCall) -> bool {
    let arguments = &call.arguments;
    std::iter::once(call.tool.as_str())
        .chain(
            [
                arguments.get("operation_id"),
                arguments.pointer("/query/operation_id"),
                arguments.pointer("/operation/id"),
            ]
            .into_iter()
            .flatten()
            .filter_map(Value::as_str),
        )
        .any(is_index_operation)
}

fn is_index_operation(id: &str) -> bool {
    let id = id.trim();
    INDEX_PRICE_OPERATIONS
        .iter()
        .any(|operation| id.eq_ignore_ascii_case(operation))
}

/// Completes the currency of a price whose own result states none: first the
/// currency a quote for the same symbol stated when the read was saved, then a
/// single `BASE-QUOTE` or `BASE/QUOTE` symbol whose quote suffix is a canonical
/// ISO 4217 code, then the listing the asset is bound to. Otherwise the
/// currency stays unknown. Readers use [`project_saved_price`], which also
/// leaves index levels unitless.
pub(crate) fn complete_currency(
    price: &mut AssetStoredPrice,
    quoted: Option<&str>,
    symbol: Option<&str>,
    listing: Option<&AssetReferenceFields>,
) {
    if price.currency.is_some() {
        return;
    }
    if let Some(quoted) = quoted {
        price.currency = Some(quoted.to_owned());
        price.currency_source = CurrencySource::Result;
    } else if let Some(currency) = symbol.and_then(pair_quote_currency) {
        price.currency = Some(currency);
        price.currency_source = CurrencySource::Result;
    } else if let Some(currency) = listing.and_then(listing_currency) {
        price.currency = Some(currency.to_owned());
        price.currency_source = CurrencySource::Listing;
    } else {
        price.currency_source = CurrencySource::None;
    }
}

/// The single symbol a price call asked for. A list, or a symbol that contains
/// whitespace, does not lend a currency.
pub(crate) fn requested_symbol<'a>(arguments: &'a Value, payload: &'a Value) -> Option<&'a str> {
    for slot in [
        arguments.get("symbol").and_then(Value::as_str),
        payload.get("symbol").and_then(Value::as_str),
        payload
            .pointer("/structuredContent/symbol")
            .and_then(Value::as_str),
    ] {
        let Some(value) = slot.map(str::trim).filter(|value| !value.is_empty()) else {
            continue;
        };
        if value.contains(',') || value.contains(char::is_whitespace) {
            return None;
        }
        return Some(value);
    }
    None
}

/// Quote currency of one `BASE-QUOTE` or `BASE/QUOTE` pair. The suffix must be
/// the canonical uppercase ISO code. A minor-unit spelling, a non-code, and a
/// glued symbol stay unknown. The base is not interpreted.
pub(crate) fn pair_quote_currency(symbol: &str) -> Option<String> {
    let symbol = symbol.trim();
    if symbol.is_empty() || symbol.contains(',') || symbol.contains(char::is_whitespace) {
        return None;
    }
    let (base, quote) = symbol
        .rsplit_once('-')
        .or_else(|| symbol.rsplit_once('/'))?;
    if base.is_empty()
        || quote.len() != 3
        || !quote.bytes().all(|byte| byte.is_ascii_uppercase())
        || !super::iso4217::is_iso4217(quote)
    {
        return None;
    }
    Some(quote.to_owned())
}

/// The quote currency of the listing an asset is bound to, when its exchange says it.
pub(crate) fn listing_currency(listing: &AssetReferenceFields) -> Option<&'static str> {
    [
        listing.exchange.as_deref(),
        listing.exchange_name.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find_map(crate::finance_data::openfigi::listing_currency)
}

/// The three-letter currencies that quote rows for exactly `symbol` state in a
/// retained result. Each row names its own symbol, so a read of several symbols
/// never lends one symbol's currency to another.
pub(crate) fn quoted_currencies<'a>(payload: &'a Value, symbol: &str) -> Vec<&'a str> {
    let rows = ["/structuredContent/results", "/results", "/data"]
        .into_iter()
        .filter_map(|pointer| payload.pointer(pointer).and_then(Value::as_array))
        .flatten()
        .chain(std::iter::once(payload));
    rows.filter(|row| {
        row.get("symbol")
            .and_then(Value::as_str)
            .is_some_and(|stated| stated.trim().eq_ignore_ascii_case(symbol))
    })
    .filter_map(|row| row.get("currency").and_then(Value::as_str))
    .filter(|code| code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_alphabetic()))
    .collect()
}

pub(crate) fn history(
    payload: &Value,
    fields: &PriceFields,
    market: Option<&str>,
) -> KnowledgeResult<Vec<AssetPricePoint>> {
    let mut prices = dated_prices(payload, fields, true)?;
    prices.sort_by_key(|price| price.parsed);
    let points: BTreeMap<_, _> = prices
        .into_iter()
        .filter_map(|price| Some((session_date(price.date, market)?, price.value)))
        .collect();
    if points.is_empty() {
        return Err(asset_error("price_fields", "No dated numbers were found."));
    }
    let mut points: Vec<_> = points
        .into_iter()
        .rev()
        .take(4000)
        .map(|(date, value)| AssetPricePoint {
            date: date.to_string(),
            close: confirmed_close(quote_kind(&fields.value), value, date, market),
            value,
        })
        .collect();
    points.reverse();
    Ok(points)
}

pub(crate) fn rolling_arguments(
    arguments: &Value,
    rolling: &RollingDates,
    today: NaiveDate,
) -> KnowledgeResult<Value> {
    let mut arguments = arguments.clone();
    let object = arguments
        .as_object_mut()
        .ok_or_else(|| asset_error("price_rolling", "Use two ISO date arguments."))?;
    let keys = [&rolling.from_arg, &rolling.to_arg];
    if keys[0] == keys[1]
        || !(1..=3650).contains(&rolling.days)
        || !keys.iter().all(|key| {
            object
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok())
        })
    {
        return Err(asset_error(
            "price_rolling",
            "Use two existing ISO date arguments and 1–3650 days.",
        ));
    }
    let from = today
        .checked_sub_signed(Duration::days(i64::from(rolling.days)))
        .ok_or_else(|| asset_error("price_rolling", "Invalid rolling date."))?;
    object.insert(rolling.from_arg.clone(), Value::String(from.to_string()));
    object.insert(rolling.to_arg.clone(), Value::String(today.to_string()));
    Ok(arguments)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SaveRequest {
    #[serde(rename = "assetId")]
    pub asset_id: String,
    pub citation_url: String,
    pub fields: PriceFields,
    pub rolling: Option<RollingDates>,
    pub history: Option<HistoryRequest>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HistoryRequest {
    pub citation_url: String,
    pub fields: PriceFields,
    pub rolling: RollingDates,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::assets::wire::SavedReadCall;
    use serde_json::json;

    #[test]
    fn pair_quote_currency_uses_iso4217_and_a_nonempty_base() {
        assert_eq!(pair_quote_currency("BTC-USD").as_deref(), Some("USD"));
        assert_eq!(pair_quote_currency("BTC-AED").as_deref(), Some("AED"));
        assert_eq!(pair_quote_currency("BTC-SAR").as_deref(), Some("SAR"));
        assert_eq!(pair_quote_currency("BTC-KRW").as_deref(), Some("KRW"));
        assert_eq!(pair_quote_currency("BTC-EUR").as_deref(), Some("EUR"));
        assert_eq!(pair_quote_currency("BTC-JPY").as_deref(), Some("JPY"));
        assert_eq!(pair_quote_currency("BTC-GBP").as_deref(), Some("GBP"));
        assert_eq!(pair_quote_currency("BTC-CNH"), None);
        assert_eq!(pair_quote_currency("-USD"), None);
        assert_eq!(pair_quote_currency("BRK-B"), None);
        assert!(super::super::iso4217::is_iso4217("AED"));
        assert!(!super::super::iso4217::is_iso4217("CNH"));
    }

    fn fields() -> PriceFields {
        PriceFields {
            value: "/close".into(),
            date: "/date".into(),
            currency: Some("/currency".into()),
            rows: Some("/bars".into()),
        }
    }

    fn fixture_dataset() -> crate::datasets::DatasetRef {
        crate::datasets::DatasetRef {
            dataset_id: "test-prices".into(),
            revision: 1,
            digest: "test-digest".into(),
        }
    }

    #[test]
    fn a_row_read_takes_a_currency_the_row_lacks_from_the_whole_result() {
        let payload = json!({"instrument":{"currency":"KRW"},"bars":[
            {"close":"72500","date":"2026-02-27"},
            {"close":"73400","date":"2026-03-03"},
        ]});
        let fields = PriceFields {
            value: "/close".into(),
            date: "/date".into(),
            currency: Some("/instrument/currency".into()),
            rows: Some("/bars".into()),
        };
        let price = price(&payload, &fields, "KRX".into(), None, fixture_dataset()).unwrap();
        assert_eq!(
            (price.value, price.date.as_str(), price.currency.as_deref()),
            (73400.0, "2026-03-03", Some("KRW"))
        );
    }

    #[test]
    fn saved_price_uses_provider_date_and_a_strict_finite_value() {
        let payload = json!({"bars":[
            {"close":"73400","date":"2026-03-03","currency":"KRW"},
            {"close":73100,"date":"2026-03-02"},
            {"close":"1e12","date":"2026-03-04"},
            {"close":"01.2","date":"2026-03-05"},
            {"close":"NaN","date":"2026-03-06"},
        ]});
        let price = price(&payload, &fields(), "KRX".into(), None, fixture_dataset()).unwrap();
        assert_eq!(
            (price.value, price.date.as_str(), price.currency.as_deref()),
            (73400.0, "2026-03-03", Some("KRW"))
        );
        assert_eq!(serde_json::to_value(&price).unwrap()["kind"], "close");
        assert_eq!(payload["bars"][0]["close"], "73400");
        let points = history(&payload, &fields(), None).unwrap();
        assert_eq!(
            points.iter().map(|point| point.value).collect::<Vec<_>>(),
            vec![73100.0, 73400.0]
        );
    }

    #[test]
    fn observation_kind_comes_from_the_selected_provider_field() {
        for (field, expected) in [
            ("bid", Some(AssetQuoteKind::Bid)),
            ("ask_price", Some(AssetQuoteKind::Ask)),
            ("last_price", Some(AssetQuoteKind::Last)),
            ("adjusted_close", Some(AssetQuoteKind::AdjustedClose)),
            ("price", None),
            ("bid_size", None),
        ] {
            let payload = json!({"quote":{field: 12.0}, "date":"2026-03-03"});
            let fields = PriceFields {
                value: format!("/quote/{field}"),
                rows: None,
                ..fields()
            };
            let observation = price(
                &payload,
                &fields,
                "provider".into(),
                None,
                fixture_dataset(),
            )
            .unwrap();
            assert_eq!(observation.kind, expected);
            let mut legacy = serde_json::to_value(observation).unwrap();
            assert_eq!(legacy.get("kind").unwrap().is_null(), expected.is_none());
            legacy.as_object_mut().unwrap().remove("kind");
            assert_eq!(
                serde_json::from_value::<AssetStoredPrice>(legacy)
                    .unwrap()
                    .kind,
                None
            );
        }
    }

    #[test]
    fn only_a_session_close_can_replace_the_comparison_for_intraday_observations() {
        let payload = json!({"bars":[
            {"date":"2026-11-26","close":650, "bid":645},
            {"date":"2026-11-27T17:00:00-05:00","close":700, "bid":698},
            {"date":"2026-11-27T23:00:00+02:00","close":690, "bid":689},
            {"date":"2026-12-01T00:10:00Z","close":719.51, "bid":718},
        ]});
        let fields = fields();
        let points = history(&payload, &fields, Some("NASDAQ")).unwrap();
        assert_eq!(
            points
                .iter()
                .map(|p| (p.date.as_str(), p.close))
                .collect::<Vec<_>>(),
            [
                ("2026-11-26", None),
                ("2026-11-27", Some(700.0)),
                ("2026-11-30", Some(719.51))
            ]
        );
        let bid = history(
            &payload,
            &PriceFields {
                value: "/bid".into(),
                ..fields
            },
            Some("NASDAQ"),
        )
        .unwrap();
        assert!(bid.iter().all(|p| p.close.is_none()));
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(super::super::READ_DDL).unwrap();
        db.execute_batch(super::super::CLOSE_DDL).unwrap();
        let tx = db.transaction().unwrap();
        for _ in 0..2 {
            add_points(&tx, "owner", "mu", &points).unwrap();
            add_points(&tx, "owner", "mu", &bid).unwrap();
        }
        let saved = super::points(&tx, "owner", "mu").unwrap();
        assert_eq!((saved[1].value, saved[1].close), (698.0, Some(700.0)));
    }

    #[test]
    fn price_rows_use_calendar_order_and_reject_ambiguous_dates() {
        let mut payload = json!({"bars":[
            {"close":100,"date":"2026-01-13T15:30:00+09:00"},
            {"close":90,"date":"12/31/2025"},
            {"close":95,"date":"13/01/2026"},
            {"close":92,"date":"20260102"},
        ]});
        let latest = price(&payload, &fields(), "KRX".into(), None, fixture_dataset()).unwrap();
        assert_eq!(latest.value, 100.0);
        assert_eq!(latest.date, "2026-01-13T15:30:00+09:00");
        let chart = history(&payload, &fields(), None).unwrap();
        assert_eq!(
            chart
                .iter()
                .map(|p| (p.date.as_str(), p.value))
                .collect::<Vec<_>>(),
            vec![
                ("2025-12-31", 90.0),
                ("2026-01-02", 92.0),
                ("2026-01-13", 100.0)
            ]
        );
        payload["bars"][1]["date"] = json!("01/02/2026");
        for error in [
            price(&payload, &fields(), "KRX".into(), None, fixture_dataset()).unwrap_err(),
            history(&payload, &fields(), None).unwrap_err(),
        ] {
            assert!(
                matches!(error, crate::knowledge::KnowledgeError::AssetField { expected, .. } if expected.contains("ISO dates"))
            );
        }
    }

    #[test]
    fn failed_and_revoked_replays_keep_last_price_and_stale_results_lose() {
        let store = crate::store::SqliteStore::open_in_memory().unwrap();
        store
            .create_loupist(&crate::test_fixtures::loupist_profile("l"))
            .unwrap();
        let asset = store
            .seed_followed_listing("l", "005930", "KRX", Some("Samsung"))
            .unwrap();
        let mut db = store.lock().unwrap();
        let tx = db.transaction().unwrap();
        super::super::ensure_asset_page(&tx, "l", &asset, 1).unwrap();
        let price = AssetStoredPrice {
            kind: Some(AssetQuoteKind::Close),
            value: 73400.0,
            date: "2026-03-03".into(),
            currency: Some("KRW".into()),
            currency_source: CurrencySource::Result,
            provider: "KRX".into(),
            source_url: None,
            dataset: fixture_dataset(),
        };
        let call = SavedReadCall {
            tool: "krx_daily_quote".into(),
            server: None,
            arguments: json!({"symbol":"005930"}),
            fields: fields(),
            rolling: None,
        };
        save(
            &tx,
            "l",
            &StagedPriceRead {
                ack_ref: None,
                expected: None,
                expected_follow: None,
                needs_follow: false,
                history_dataset: None,
                asset_id: asset.asset_id.clone(),
                exchange: Some("KRX".into()),
                read: SavedPriceRead {
                    state: PriceReadState::Ready,
                    current: call.clone(),
                    history: Some(call),
                    quoted_currency: None,
                },
                price: price.clone(),
                history: Vec::new(),
            },
        )
        .unwrap();
        let id = &asset.asset_id;
        let original = load(&tx, "l", id).unwrap().unwrap();
        assert!(settle(&tx, "l", id, &original, Err(PriceReadState::Failed), None).unwrap());
        assert!(!settle(&tx, "l", id, &original, Ok(price.clone()), None).unwrap());
        let failed = load(&tx, "l", id).unwrap().unwrap();
        assert!(settle(
            &tx,
            "l",
            id,
            &failed,
            Err(PriceReadState::NeedsConnection),
            None
        )
        .unwrap());
        let revoked = load(&tx, "l", id).unwrap().unwrap();
        assert_eq!(revoked.read.state, PriceReadState::NeedsConnection);
        assert_eq!(revoked.price, Some(price.clone()));
        assert_eq!(points(&tx, "l", id).unwrap().len(), 1);

        let newer = AssetStoredPrice {
            value: 74_100.0,
            ..price
        };
        assert!(settle(&tx, "l", id, &revoked, Ok(newer), None).unwrap());
        settle_history(
            &tx,
            "l",
            id,
            &revoked,
            &[
                AssetPricePoint {
                    date: "2026-03-02".into(),
                    value: 73_100.0,
                    close: Some(73_100.0),
                },
                AssetPricePoint {
                    date: "2026-03-03".into(),
                    value: 73_400.0,
                    close: Some(73_400.0),
                },
            ],
            None,
        )
        .unwrap();
        assert_eq!(
            points(&tx, "l", id)
                .unwrap()
                .iter()
                .map(|point| point.value)
                .collect::<Vec<_>>(),
            vec![73_100.0, 74_100.0],
        );
    }

    fn listing(exchange: Option<&str>, name: Option<&str>) -> AssetReferenceFields {
        AssetReferenceFields {
            figi: None,
            ticker: Some("TSLA".into()),
            exchange: exchange.map(Into::into),
            exchange_name: name.map(Into::into),
            security_type: None,
        }
    }

    #[test]
    fn a_price_without_a_currency_takes_the_quote_then_the_listing_or_stays_unknown() {
        // yfinance history rows state no currency, as the saved Tesla close did.
        let payload = json!({"structuredContent":{"results":[
            {"date":"2026-11-19","close":341.1},{"date":"2026-11-20","close":345.82}
        ]}});
        let history_fields = PriceFields {
            value: "/close".into(),
            date: "/date".into(),
            currency: None,
            rows: Some("/structuredContent/results".into()),
        };
        let bare = price(
            &payload,
            &history_fields,
            "yfinance".into(),
            None,
            fixture_dataset(),
        )
        .unwrap();
        assert_eq!(
            (bare.currency.as_deref(), bare.currency_source),
            (None, CurrencySource::None)
        );
        let completed = |quoted: Option<&str>,
                         symbol: Option<&str>,
                         reference: Option<AssetReferenceFields>| {
            let mut price = bare.clone();
            complete_currency(&mut price, quoted, symbol, reference.as_ref());
            (price.currency, price.currency_source)
        };
        assert_eq!(
            completed(
                Some("USD"),
                Some("AAA-KRW"),
                Some(listing(Some("KS"), None))
            ),
            (Some("USD".into()), CurrencySource::Result)
        );
        for (exchange, name, currency) in [
            (Some("US"), None, "USD"),
            (Some("UW"), Some("NASDAQ Global Select Market"), "USD"),
            (Some("NYSE"), Some("New York Stock Exchange"), "USD"),
            (Some("NASDAQ"), None, "USD"),
            (None, Some("New York Stock Exchange"), "USD"),
            (Some("KS"), None, "KRW"),
            (Some("KQ"), None, "KRW"),
            (Some("JT"), None, "JPY"),
            (Some("kosdaq"), None, "KRW"),
            (Some("KOSDAQ"), None, "KRW"),
            (Some("kospi"), None, "KRW"),
            (Some("konex"), None, "KRW"),
            (Some("코스닥"), None, "KRW"),
            (None, Some("South Korea"), "KRW"),
            (None, Some("대한민국"), "KRW"),
            (None, Some("코스닥"), "KRW"),
            (Some("KOSDAQ SE"), None, "KRW"),
        ] {
            assert_eq!(
                completed(None, None, Some(listing(exchange, name))),
                (Some(currency.into()), CurrencySource::Listing),
                "{exchange:?} {name:?}"
            );
        }
        // No exchange, or a venue quoting several currencies or minor units.
        for (exchange, name) in [
            (None, None),
            (Some("LN"), Some("London Stock Exchange")),
            (Some("HK"), None),
            (Some("SW"), None),
            (Some("NA"), None),
            (Some("SJ"), None),
            (Some("IT"), None),
            (Some("CN"), None),
            (Some("nyse"), None),
            (Some("005290"), None),
            (Some("Japan"), None),
            (Some("Tokyo"), None),
            (Some("London"), None),
        ] {
            assert_eq!(
                completed(None, None, Some(listing(exchange, name))),
                (None, CurrencySource::None),
                "{exchange:?} {name:?}"
            );
        }
        assert_eq!(completed(None, None, None), (None, CurrencySource::None));
        // A pair suffix is the result's quote currency. The base is not a coin list.
        assert_eq!(
            completed(None, Some("AAA-USD"), Some(listing(Some("KS"), None))),
            (Some("USD".into()), CurrencySource::Result)
        );
        assert_eq!(
            completed(None, Some("BBB/KRW"), None),
            (Some("KRW".into()), CurrencySource::Result)
        );
        assert_eq!(
            completed(None, Some("BRK-B-USD"), None),
            (Some("USD".into()), CurrencySource::Result)
        );
        assert_eq!(
            requested_symbol(&json!({"symbol": "CCC-JPY"}), &json!({})),
            Some("CCC-JPY")
        );
        assert_eq!(
            requested_symbol(
                &json!({}),
                &json!({"structuredContent": {"symbol": "DDD-EUR"}})
            ),
            Some("DDD-EUR")
        );
        for symbol in [
            "BASE-ETH",
            "BRK-B",
            "NOT-A-CODE",
            "AAA-USD,BBB-KRW",
            "AAA USD",
            "BASE-USDT",
            "GLUEDUSD",
            "EEE-usd",
            "FFF-GBp",
        ] {
            assert_eq!(
                completed(None, Some(symbol), None),
                (None, CurrencySource::None),
                "{symbol}"
            );
        }
        assert_eq!(
            requested_symbol(
                &json!({"symbol": "AAA-USD,BBB-KRW"}),
                &json!({"symbol": "AAA-USD"})
            ),
            None
        );
        // A currency the result states is never replaced.
        let mut stated = price(
            &json!({"bars":[{"close":"73400","date":"2026-03-03","currency":"KRW"}]}),
            &fields(),
            "KRX".into(),
            None,
            fixture_dataset(),
        )
        .unwrap();
        complete_currency(
            &mut stated,
            Some("USD"),
            Some("GGG-USD"),
            Some(&listing(Some("US"), None)),
        );
        assert_eq!(
            (stated.currency.as_deref(), stated.currency_source),
            (Some("KRW"), CurrencySource::Result)
        );
    }

    #[test]
    fn an_index_level_stays_unitless_and_a_kosdaq_equity_still_gains_krw() {
        let unknown = |value: f64| AssetStoredPrice {
            kind: None,
            value,
            date: "2026-12-09".into(),
            currency: None,
            currency_source: CurrencySource::None,
            provider: "kis".into(),
            source_url: None,
            dataset: fixture_dataset(),
        };
        let call = |arguments: Value| SavedReadCall {
            tool: "kis_read".into(),
            server: None,
            arguments,
            fields: PriceFields {
                value: "/value".into(),
                date: "/date".into(),
                currency: None,
                rows: None,
            },
            rolling: None,
        };
        let project =
            |price: &mut AssetStoredPrice, listing: AssetReferenceFields, arguments: Value| {
                project_saved_price(price, None, None, Some(&listing), Some(&call(arguments)));
            };
        let kosdaq = listing(Some("kosdaq"), None);
        let mut equity = unknown(35_700.0);
        project(
            &mut equity,
            AssetReferenceFields {
                security_type: Some("Common Stock".into()),
                ..kosdaq.clone()
            },
            json!({"operation_id": "domestic_stock.inquire_price", "symbol": "005290"}),
        );
        assert_eq!(
            (equity.currency.as_deref(), equity.currency_source),
            (Some("KRW"), CurrencySource::Listing)
        );

        for (security_type, operation) in [
            (Some("Index"), "domestic_stock.inquire_price"),
            (Some("equity index"), "domestic_stock.inquire_price"),
            (Some("Common Stock"), "domestic_stock.inquire_index_price"),
            (None, "domestic_stock.inquire_daily_indexchartprice"),
            (None, "domestic_stock.inquire_index_daily_price"),
            (None, "domestic_stock.inquire_time_indexchartprice"),
            (None, "overseas_stock.inquire_time_indexchartprice"),
        ] {
            let mut level = unknown(850.0);
            project(
                &mut level,
                AssetReferenceFields {
                    security_type: security_type.map(str::to_owned),
                    ..kosdaq.clone()
                },
                json!({"operation_id": operation}),
            );
            assert_eq!(
                (level.currency.as_deref(), level.currency_source),
                (None, CurrencySource::None),
                "{security_type:?} {operation}"
            );
        }
        let mut nested = unknown(850.0);
        project_saved_price(
            &mut nested,
            None,
            None,
            Some(&AssetReferenceFields {
                security_type: Some("Common Stock".into()),
                ..kosdaq.clone()
            }),
            Some(&call(
                json!({"query": {"operation_id": "domestic_stock.inquire_index_price"}}),
            )),
        );
        assert_eq!(
            (nested.currency.as_deref(), nested.currency_source),
            (None, CurrencySource::None)
        );

        let mut stated = unknown(850.0);
        stated.currency = Some("USD".into());
        stated.currency_source = CurrencySource::Result;
        project(
            &mut stated,
            AssetReferenceFields {
                security_type: Some("Index".into()),
                ..kosdaq.clone()
            },
            json!({"query": {"operation_id": "domestic_stock.inquire_index_price"}}),
        );
        assert_eq!(
            (stated.currency.as_deref(), stated.currency_source),
            (Some("USD"), CurrencySource::Result)
        );

        // An old save that already stored listing-inferred KRW on an index is
        // cleared in memory. A result currency, and an equity's listing
        // currency, stay.
        for exchange in ["kosdaq", "KQ"] {
            let mut stale = unknown(850.0);
            stale.currency = Some("KRW".into());
            stale.currency_source = CurrencySource::Listing;
            project(
                &mut stale,
                AssetReferenceFields {
                    exchange: Some(exchange.into()),
                    security_type: Some("Index".into()),
                    ..kosdaq.clone()
                },
                json!({"operation_id": "domestic_stock.inquire_index_price"}),
            );
            assert_eq!(
                (stale.currency.as_deref(), stale.currency_source),
                (None, CurrencySource::None),
                "{exchange}"
            );
        }
        let mut stated_krw = unknown(850.0);
        stated_krw.currency = Some("KRW".into());
        stated_krw.currency_source = CurrencySource::Result;
        project(
            &mut stated_krw,
            AssetReferenceFields {
                security_type: Some("Index".into()),
                ..kosdaq.clone()
            },
            json!({"operation_id": "domestic_stock.inquire_index_price"}),
        );
        assert_eq!(
            (stated_krw.currency.as_deref(), stated_krw.currency_source),
            (Some("KRW"), CurrencySource::Result)
        );
        let mut equity_listing = unknown(35_700.0);
        equity_listing.currency = Some("KRW".into());
        equity_listing.currency_source = CurrencySource::Listing;
        project(
            &mut equity_listing,
            AssetReferenceFields {
                security_type: Some("Common Stock".into()),
                ..kosdaq
            },
            json!({"operation_id": "domestic_stock.inquire_price", "symbol": "005290"}),
        );
        assert_eq!(
            (
                equity_listing.currency.as_deref(),
                equity_listing.currency_source
            ),
            (Some("KRW"), CurrencySource::Listing)
        );
    }

    #[test]
    fn quote_rows_lend_a_currency_only_to_their_own_symbol() {
        let quote = json!({"structuredContent":{"results":[
            {"symbol":"TSLA","last_price":345.8,"currency":"USD","exchange":"NMS"},
            {"symbol":"7203.T","last_price":2810,"currency":"JPY"},
            {"symbol":"VOD.L","last_price":71.2,"currency":"GBp"},
            {"symbol":"GM","last_price":55.1,"currency":"US Dollar"}
        ]}});
        assert_eq!(quoted_currencies(&quote, "TSLA"), ["USD"]);
        assert_eq!(quoted_currencies(&quote, "tsla"), ["USD"]);
        assert_eq!(quoted_currencies(&quote, "VOD.L"), ["GBp"]);
        assert!(quoted_currencies(&quote, "GM").is_empty());
        assert!(quoted_currencies(&quote, "F").is_empty());
        assert_eq!(
            quoted_currencies(&json!({"symbol":"TSLA","currency":"USD"}), "TSLA"),
            ["USD"]
        );
    }

    #[test]
    fn a_stored_currency_saved_before_its_source_reads_as_the_results() {
        let store = crate::store::SqliteStore::open_in_memory().unwrap();
        store
            .create_loupist(&crate::test_fixtures::loupist_profile("l"))
            .unwrap();
        let mut db = store.lock().unwrap();
        let tx = db.transaction().unwrap();
        let read = json!({"state":"ready","current":{"tool":"krx_daily_quote","server":null,
            "arguments":{},"fields":{"value":"/close","date":"/date","currency":null,"rows":null},"rolling":null},
            "history":null});
        for (id, currency, source) in [
            ("a", json!("KRW"), CurrencySource::Result),
            ("b", json!(null), CurrencySource::None),
        ] {
            let price = json!({"kind":"close","value":1.0,"date":"2026-03-03","currency":currency,
                "provider":"KRX","sourceUrl":null,"dataset":fixture_dataset()});
            tx.execute(
                "INSERT INTO knowledge_saved_price_reads(loupist_id,asset_id,read_json,price_json,generation)
                 VALUES('l',?1,?2,?3,'g')",
                rusqlite::params![id, read.to_string(), price.to_string()],
            )
            .unwrap();
            let stored = load(&tx, "l", id).unwrap().unwrap();
            assert_eq!(stored.price.unwrap().currency_source, source);
            assert_eq!(stored.read.quoted_currency, None);
        }
    }
}
