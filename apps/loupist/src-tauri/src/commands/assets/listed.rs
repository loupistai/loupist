//! Initial price recipes for verified listings.
mod yahoo;

use std::future::Future;

use chrono::{Days, Utc};
use futures_util::future::join_all;
use serde_json::json;
use unicode_normalization::UnicodeNormalization;

use crate::{
    app::{AppState, CommandError},
    finance_data::openfigi::listing_currency,
    knowledge::assets::{self, saved_read},
};

use super::{now_ms, project_price, wire::*, with_assets, ReplayedPrice};

const SERVER: &str = "openbb";
const PROVIDER: &str = "yfinance";
const HISTORY: &str = "equity_price_historical";
// Use one rolling daily read for the quote date, close, and chart. The quote
// endpoint alone does not state the observation date.
const HISTORY_DAYS: u32 = 365;

pub(super) use yahoo::read;

fn korean_symbol(symbol: &str) -> Option<&str> {
    let (code, suffix) = symbol.split_once('.')?;
    (korean_code(code) && matches!(suffix, "KS" | "KQ")).then_some(suffix)
}

fn korean_code(ticker: &str) -> bool {
    ticker.len() == 6 && ticker.bytes().all(|byte| byte.is_ascii_digit())
}

fn us_symbol(symbol: &str) -> bool {
    !symbol.is_empty()
        && symbol.len() <= 12
        && symbol.as_bytes()[0].is_ascii_uppercase()
        && symbol
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'-')
}

fn symbols(listing: &AssetReferenceFields) -> (Vec<String>, bool) {
    let Some(ticker) = listing.ticker.as_deref().map(str::trim) else {
        return (Vec::new(), false);
    };
    let ticker = ticker.to_ascii_uppercase();
    let exchange = [
        listing.exchange.as_deref(),
        listing.exchange_name.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(|exchange| exchange.trim().to_ascii_uppercase())
    .find(|exchange| !exchange.is_empty());
    let korean = exchange.as_deref().and_then(|exchange| match exchange {
        "KP" | "KSC" | "KOSPI" | "KOREA KOSPI SE" | "코스피" | "유가증권시장" => {
            Some("KS")
        }
        "KQ" | "KOE" | "KOSDAQ" | "KOSDAQ SE" | "코스닥" => Some("KQ"),
        _ => None,
    });
    let generic_korean = exchange.as_deref().is_some_and(|exchange| {
        // OpenFIGI's KS is the South Korea composite; Yahoo's .KS is KOSPI.
        matches!(
            exchange,
            "KR" | "KRX"
                | "XKRX"
                | "KS"
                | "KOREA EXCHANGE"
                | "SOUTH KOREA"
                | "한국"
                | "한국거래소"
                | "대한민국"
        )
    });
    let unknown_venue = exchange.is_none();
    if let Some(suffix) = korean_symbol(&ticker) {
        return if korean.is_some_and(|market| market != suffix)
            || (!generic_korean && korean.is_none() && !unknown_venue)
        {
            (Vec::new(), false)
        } else {
            (vec![ticker], false)
        };
    }
    if korean_code(&ticker) && (korean.is_some() || generic_korean || unknown_venue) {
        // A KRX composite code does not specify the board. Yahoo's distinct
        // venue-qualified symbols each look up the exact six-digit code.
        return if let Some(suffix) = korean {
            (vec![format!("{ticker}.{suffix}")], false)
        } else {
            (
                vec![format!("{ticker}.KS"), format!("{ticker}.KQ")],
                unknown_venue,
            )
        };
    }
    if unknown_venue
        || exchange.as_deref().is_some_and(|exchange| {
            matches!(
                exchange,
                "NASDAQ"
                    | "NYSE"
                    | "AMEX"
                    | "ARCA"
                    | "NMS"
                    | "NGM"
                    | "NCM"
                    | "NYQ"
                    | "ASE"
                    | "PCX"
                    | "XNAS"
                    | "XNYS"
                    | "XASE"
                    | "ARCX"
                    | "UNITED STATES"
                    | "NEW YORK STOCK EXCHANGE"
                    | "미국"
                    | "나스닥"
            ) || listing_currency(exchange) == Some("USD")
        })
    {
        let symbol = if !unknown_venue
            && ticker
                .split_once(['.', '/'])
                .is_some_and(|(_, class)| matches!(class, "A" | "B" | "C"))
        {
            ticker.replace(['.', '/'], "-")
        } else {
            ticker
        };
        if us_symbol(&symbol) {
            return (vec![symbol], unknown_venue);
        }
    }
    (Vec::new(), false)
}

pub(super) fn has_route(asset: &AssetRow) -> bool {
    asset
        .reference
        .as_ref()
        .is_some_and(|listing| !symbols(&listing.fields).0.is_empty())
}

fn history_call(symbol: &str) -> SavedReadCall {
    let today = Utc::now().date_naive();
    SavedReadCall {
        tool: HISTORY.into(),
        server: Some(SERVER.into()),
        arguments: json!({
            "provider":PROVIDER,
            "symbol":symbol,
            "interval":"1d",
            "adjustment":"splits_only",
            "start_date":(today - Days::new(HISTORY_DAYS.into())).to_string(),
            "end_date":today.to_string(),
        }),
        fields: PriceFields {
            value: "/close".into(),
            date: "/date".into(),
            currency: Some("/currency".into()),
            rows: Some("/structuredContent/results".into()),
        },
        rolling: Some(RollingDates {
            from_arg: "start_date".into(),
            to_arg: "end_date".into(),
            days: HISTORY_DAYS,
        }),
    }
}

/// A quote-only saved read can acquire daily bars for an explicit, unambiguous listing.
pub(super) fn fallback_history_call(asset: &AssetRow) -> Option<SavedReadCall> {
    let (symbols, needs_name) = symbols(&asset.reference.as_ref()?.fields);
    match symbols.as_slice() {
        [symbol] if !needs_name => Some(history_call(symbol)),
        _ => None,
    }
}

/// Only the validated fixed chart response can supply a catalog display name.
pub(super) fn registered_name(
    asset: &AssetRow,
    call: &SavedReadCall,
    payload: &serde_json::Value,
) -> Option<String> {
    let symbol = fast_symbol(call)?;
    let reference = asset.reference.as_ref()?;
    let (listings, verify_name) = symbols(&reference.fields);
    if !listings.iter().any(|listing| listing == symbol)
        || (verify_name && !matches_name(&asset.name, symbol, payload))
        || payload.pointer("/listing/symbol")?.as_str()? != symbol
    {
        return None;
    }
    let english = ["/listing/longName", "/listing/shortName"]
        .into_iter()
        .filter_map(|key| payload.pointer(key).and_then(serde_json::Value::as_str))
        .find_map(|name| crate::store::user_context::text(name, 256).ok())?;
    // A selected registry name stays authoritative. Older rows may have retained
    // the shorthand or ticker alongside the verified listing.
    if reference.origin == AssetReferenceOrigin::Openfigi
        && !reference
            .fields
            .ticker
            .as_deref()
            .is_some_and(|ticker| ticker.eq_ignore_ascii_case(&asset.name))
        && !(identity_name(&english) != identity_name(&asset.name)
            && matches_name(&asset.name, symbol, payload))
    {
        return None;
    }
    for local in ["삼성전자", "SK하이닉스"] {
        if korean_symbol(symbol).is_some() && matches_name(local, symbol, payload) {
            return Some(local.into());
        }
    }
    Some(english)
}

fn yahoo_history_symbol(call: &SavedReadCall) -> Option<&str> {
    (call.tool == HISTORY
        && call.server.as_deref() == Some(SERVER)
        && call.arguments["provider"] == PROVIDER)
        .then(|| call.arguments["symbol"].as_str())
        .flatten()
}

pub(super) fn source_url(call: &SavedReadCall) -> Option<String> {
    let symbol = yahoo_history_symbol(call)?;
    (us_symbol(symbol) || korean_symbol(symbol).is_some())
        .then(|| format!("https://finance.yahoo.com/quote/{symbol}/history/"))
}

pub(super) fn korean_listing(call: &SavedReadCall) -> Option<AssetReferenceFields> {
    let suffix = korean_symbol(yahoo_history_symbol(call)?)?;
    Some(AssetReferenceFields {
        exchange: Some(if suffix == "KS" { "KP" } else { "KQ" }.into()),
        ..Default::default()
    })
}

/// The fixed daily recipe uses the same date, adjustment, and field semantics
/// as earlier host receipts. Other OpenBB recipes still use their saved tool.
pub(super) fn fast_symbol(call: &SavedReadCall) -> Option<&str> {
    let symbol = yahoo_history_symbol(call)?;
    if !(us_symbol(symbol) || korean_symbol(symbol).is_some()) {
        return None;
    }
    let recipe = history_call(symbol);
    (call.fields == recipe.fields
        && call.rolling == recipe.rolling
        && call.arguments.as_object()?.len() == recipe.arguments.as_object()?.len()
        && ["interval", "adjustment"]
            .iter()
            .all(|key| call.arguments[key] == recipe.arguments[key]))
    .then_some(symbol)
}

fn identity_name(name: &str) -> String {
    let normalized: String = name
        .nfkc()
        .flat_map(char::to_lowercase)
        .map(|ch| if ch.is_alphanumeric() { ch } else { ' ' })
        .collect();
    let mut words: Vec<_> = normalized.split_whitespace().collect();
    while words.len() > 1
        && matches!(
            words.last().copied(),
            Some(
                "inc"
                    | "incorporated"
                    | "corp"
                    | "corporation"
                    | "co"
                    | "ltd"
                    | "limited"
                    | "주식회사"
            )
        )
    {
        words.pop();
    }
    if words.len() > 1 && words[0] == "주식회사" {
        words.remove(0);
    }
    words.join(" ")
}

fn matches_name(name: &str, symbol: &str, payload: &serde_json::Value) -> bool {
    let name = identity_name(name);
    let expected = match (symbol, name.as_str()) {
        ("005930.KS", "삼성전자" | "삼전") => "samsung electronics",
        ("000660.KS", "sk하이닉스" | "sk 하이닉스" | "하이닉스") => "sk hynix",
        ("TSM", "tsmc") => "taiwan semiconductor manufacturing company",
        _ => &name,
    };
    !expected.is_empty()
        && ["/listing/longName", "/listing/shortName"]
            .into_iter()
            .filter_map(|field| payload.pointer(field).and_then(serde_json::Value::as_str))
            .any(|candidate| {
                let candidate = identity_name(candidate);
                candidate != identity_name(symbol) && (candidate == name || candidate == expected)
            })
}

/// Resolves a followed listing while setup holds its per-asset reservation.
/// An agent's concurrent save wins over this initializer.
pub(super) async fn initialize<F>(
    state: &AppState,
    loupist: &str,
    asset: &AssetRow,
    mut read: impl FnMut(SavedReadCall) -> F,
) -> Result<bool, CommandError>
where
    F: Future<Output = Result<ReplayedPrice, PriceReadState>>,
{
    let Some(reference) = &asset.reference else {
        return Ok(false);
    };
    let listing = &reference.fields;
    let (symbols, verify_name) = symbols(listing);
    let calls = symbols.into_iter().map(|symbol| {
        let call = history_call(&symbol);
        let fetch = read(call.clone());
        async move { (call, symbol, fetch.await) }
    });
    let mut matched = Vec::new();
    for (call, symbol, result) in join_all(calls).await {
        let Ok(result) = result else { continue };
        if verify_name && !matches_name(&asset.name, &symbol, &result.0) {
            continue;
        }
        let Ok(history) = saved_read::history(&result.0, &call.fields, listing.exchange.as_deref())
        else {
            continue;
        };
        let name = registered_name(asset, &call, &result.0);
        let Ok(price) = project_price(result, &call, None, Some(listing)) else {
            continue;
        };
        matched.push((
            name,
            saved_read::StagedPriceRead {
                ack_ref: None,
                expected: None,
                expected_follow: None,
                needs_follow: false,
                history_dataset: None,
                asset_id: asset.asset_id.clone(),
                exchange: listing.exchange.clone(),
                read: SavedPriceRead {
                    state: PriceReadState::Ready,
                    current: call.clone(),
                    history: Some(call),
                    quoted_currency: None,
                },
                price,
                history,
            },
        ));
    }
    if matched.len() > 1 && verify_name {
        return Ok(false);
    }
    if let Some((name, staged)) = matched
        .into_iter()
        .max_by(|(_, a), (_, b)| a.price.date.cmp(&b.price.date))
    {
        let saved = with_assets(state, loupist, true, |tx| {
            let configured = saved_read::load(tx, loupist, &asset.asset_id)?
                .is_some_and(|saved| saved.read.state != PriceReadState::None);
            if !configured {
                assets::ensure_asset_page(tx, loupist, asset, now_ms())?;
                saved_read::save(tx, loupist, &staged)?;
            }
            Ok(!configured)
        })?;
        if saved {
            apply_registered_name(state, loupist, asset, name.as_deref())?;
        }
        return Ok(true);
    }
    Ok(false)
}

pub(super) fn apply_registered_name(
    state: &AppState,
    loupist: &str,
    asset: &AssetRow,
    name: Option<&str>,
) -> Result<(), CommandError> {
    if let Some(name) = name.filter(|name| *name != asset.name) {
        if state
            .store
            .resolve_asset_name(loupist, asset, name)
            .map_err(super::map_context_error)?
        {
            super::follows_changed(state);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::datasets::DatasetRef;

    #[test]
    fn listing_symbols_respect_the_venue_and_korean_suffix() {
        for (ticker, exchange, expected) in [
            ("AAPL", Some("US"), vec!["AAPL"]),
            ("BRK/B", Some("US"), vec!["BRK-B"]),
            ("005930.KS", None, vec!["005930.KS"]),
            ("005930", Some("KRX"), vec!["005930.KS", "005930.KQ"]),
            ("035900", Some("KS"), vec!["035900.KS", "035900.KQ"]),
            ("005930", Some("KP"), vec!["005930.KS"]),
            ("005930", Some("KOSDAQ"), vec!["005930.KQ"]),
            ("005930.kq", None, vec!["005930.KQ"]),
            ("005930.KS", Some("KRX"), vec!["005930.KS"]),
            ("035900.KQ", Some("KS"), vec!["035900.KQ"]),
            ("005930.KQ", Some("KOSPI"), vec![]),
            ("VOD.L", None, vec![]),
            ("VOD.L", Some("US"), vec![]),
            ("VOD", Some("LN"), vec![]),
            ("CSL", None, vec!["CSL"]),
            ("000100", None, vec!["000100.KS", "000100.KQ"]),
        ] {
            let listing = AssetReferenceFields {
                ticker: Some(ticker.into()),
                exchange: exchange.map(str::to_owned),
                ..Default::default()
            };
            let (candidates, verify_name) = symbols(&listing);
            assert_eq!(candidates, expected, "{ticker}, {exchange:?}");
            assert_eq!(verify_name, matches!(ticker, "CSL" | "000100"));
        }
        for exchange in ["NASDAQ", "NYSE", "AMEX", "ARCA", "NMS", "NYQ", "US", "미국"] {
            let listing = AssetReferenceFields {
                ticker: Some("NVDA".into()),
                exchange: Some(exchange.into()),
                ..Default::default()
            };
            assert_eq!(
                symbols(&listing),
                (vec!["NVDA".into()], false),
                "{exchange}"
            );
        }
        for (exchange, suffix) in [("KSC", "KS"), ("KOE", "KQ"), ("코스닥", "KQ")] {
            let listing = AssetReferenceFields {
                ticker: Some("005930".into()),
                exchange: Some(exchange.into()),
                ..Default::default()
            };
            assert_eq!(symbols(&listing), (vec![format!("005930.{suffix}")], false));
        }
    }

    #[test]
    fn a_legacy_listing_name_uses_only_its_own_verified_catalog_metadata() {
        for (ticker, exchange, alias, long_name, expected) in [
            (
                "005930",
                "KP",
                "삼전",
                "Samsung Electronics Co., Ltd.",
                "삼성전자",
            ),
            ("000660", "KP", "하이닉스", "SK hynix Inc.", "SK하이닉스"),
            (
                "TSM",
                "NYSE",
                "tsmc",
                "Taiwan Semiconductor Manufacturing Company Limited",
                "Taiwan Semiconductor Manufacturing Company Limited",
            ),
        ] {
            let asset = AssetRow {
                asset_id: "persisted-id".into(),
                name: alias.into(),
                followed_at_ms: Some(1),
                created_at_ms: 1,
                reference: Some(AssetReference {
                    aliases: Vec::new(),
                    origin: AssetReferenceOrigin::Openfigi,
                    fields: AssetReferenceFields {
                        ticker: Some(ticker.into()),
                        exchange: Some(exchange.into()),
                        ..Default::default()
                    },
                }),
            };
            let call = fallback_history_call(&asset).unwrap();
            let payload =
                json!({"listing": {"symbol": call.arguments["symbol"], "longName": long_name}});
            assert_eq!(
                registered_name(&asset, &call, &payload).as_deref(),
                Some(expected)
            );
            assert!(registered_name(&asset, &history_call("AA"), &payload).is_none());
        }
    }

    #[tokio::test]
    async fn a_listed_asset_saves_dated_bars_and_replays_the_same_recipe_without_a_model() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, &root.path().join("workspace"), 1),
        );
        let apple = state
            .store
            .seed_followed_listing(loupist, "AAPL", "", Some("Apple"))
            .unwrap();
        let unnamed = state
            .store
            .asset_follow_name(
                loupist,
                "Private partnership",
                None,
                AssetReferenceOrigin::User,
                now_ms(),
            )
            .unwrap();
        let unknown_venue = state
            .store
            .seed_followed_listing(loupist, "CSL", "", Some("CSL Limited"))
            .unwrap();
        let dataset = DatasetRef {
            dataset_id: "fixture-apple-history".into(),
            revision: 1,
            digest: "fixture-digest".into(),
        };
        let response = |call: SavedReadCall| {
            let dataset = dataset.clone();
            async move {
                assert_eq!(call.server.as_deref(), Some("openbb"));
                assert_eq!(call.tool, HISTORY);
                let name = if call.arguments["symbol"] == "AAPL" {
                    "Apple Inc."
                } else {
                    "Carlisle Companies Incorporated"
                };
                let rows = json!([
                    {"date":"2026-11-24","close":202.0},
                    {"date":"2026-11-23","close":200.0}
                ]);
                Ok((
                    json!({"currency":"USD","listing":{"longName":name},"structuredContent":{"results":rows}}),
                    "yfinance".into(),
                    None,
                    dataset,
                ))
            }
        };
        assert!(!initialize(&state, loupist, &unnamed, |_| async {
            panic!("No ticker was available")
        })
        .await
        .unwrap());
        assert!(!initialize(&state, loupist, &unknown_venue, response)
            .await
            .unwrap());
        assert!(initialize(&state, loupist, &apple, response).await.unwrap());
        let (stored, points) = with_assets(&state, loupist, false, |tx| {
            Ok((
                saved_read::load(tx, loupist, &apple.asset_id)?.unwrap(),
                saved_read::points(tx, loupist, &apple.asset_id)?,
            ))
        })
        .unwrap();
        let price = stored.price.unwrap();
        assert_eq!(stored.read.state, PriceReadState::Ready);
        assert_eq!(stored.read.history.as_ref(), Some(&stored.read.current));
        assert_eq!(stored.read.current.rolling.as_ref().unwrap().days, 365);
        assert_eq!(stored.read.quoted_currency, None);
        assert_eq!(price.currency.as_deref(), Some("USD"));
        assert_eq!(price.currency_source, CurrencySource::Result);
        assert_eq!(price.date, "2026-11-24");
        assert_eq!(price.value, 202.0);
        assert_eq!(price.kind, Some(AssetQuoteKind::Close));
        assert_eq!(price.provider, "yfinance");
        assert_eq!(
            price.source_url.as_deref(),
            Some("https://finance.yahoo.com/quote/AAPL/history/")
        );
        assert_eq!(price.dataset, dataset);
        assert_eq!(
            points.iter().map(|point| point.value).collect::<Vec<_>>(),
            [200.0, 202.0]
        );

        let replayed = response(stored.read.current.clone()).await.unwrap();
        assert_eq!(
            project_price(
                replayed,
                &stored.read.current,
                stored.read.quoted_currency.as_deref(),
                None
            )
            .unwrap(),
            price
        );
    }
}
