//! The fixed Yahoo daily chart route authorized by the keyless Market data grant.
use std::{collections::BTreeMap, sync::OnceLock, time::Duration};

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use chrono_tz::Tz;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    app::AppState,
    knowledge::assets::saved_read,
    marketplace::{self, MarketplaceFreeState, MarketplaceRuntimeKind},
};

use super::{
    korean_symbol, source_url, PriceReadState, ReplayedPrice, SavedReadCall, PROVIDER, SERVER,
};

const CONNECTION: &str = "openbb.platform";
const HOST: &str = "query1.finance.yahoo.com";
const RESPONSE_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_millis(2800);

fn permitted(state: &AppState, loupist: &str) -> bool {
    #[cfg(feature = "eval-harness")]
    if crate::eval_harness::replay::enabled() {
        return false;
    }
    marketplace::with_connector_lifecycle(state, || {
        let allowed = || -> Option<bool> {
            state.ensure_loupist_available(loupist).ok()?;
            let catalog = marketplace::bundled_catalog().ok()?;
            let runtime = state.artifacts.mcp_runtimes.get(SERVER)?;
            let entry = catalog
                .entries
                .iter()
                .find(|entry| entry.id == CONNECTION)?;
            let binding = marketplace::loupist_binding(state, loupist, CONNECTION).ok()??;
            Some(
                binding.enabled
                    && crate::commands::binding_grants_execute(&binding)
                    && entry.free_state == MarketplaceFreeState::Keyless
                    && entry.runtime.kind == MarketplaceRuntimeKind::BundledMcp
                    && entry.runtime.server_id.as_deref() == Some(SERVER)
                    && entry.runtime.provider_ids.iter().any(|id| id == PROVIDER)
                    && entry.runtime.credential_mapping.is_empty()
                    && entry.runtime.config_mapping.is_empty()
                    && entry
                        .permissions
                        .network_hosts
                        .iter()
                        .any(|host| host == HOST)
                    && runtime.provider_ids.contains(PROVIDER)
                    && runtime
                        .provider_network_hosts
                        .get(PROVIDER)
                        .is_some_and(|hosts| hosts.contains(HOST))
                    && runtime
                        .allowed_categories
                        .iter()
                        .any(|category| category == "equity")
                    && marketplace::execute_binding_ready(&binding, state).ok()?,
            )
        };
        Ok(allowed().unwrap_or(false))
    })
    .unwrap_or(false)
}

fn client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .https_only(true)
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .user_agent("Mozilla/5.0")
                .connect_timeout(Duration::from_millis(1400))
                .timeout(REQUEST_TIMEOUT)
                .build()
                .ok()
        })
        .as_ref()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listing {
    symbol: String,
    exchange_name: String,
    exchange_timezone_name: String,
    instrument_type: String,
    currency: String,
    short_name: Option<String>,
    long_name: Option<String>,
}

#[derive(Deserialize)]
struct ChartResult {
    meta: Listing,
    timestamp: Vec<i64>,
    indicators: Indicators,
}

#[derive(Deserialize)]
struct Indicators {
    quote: Vec<Quote>,
}

#[derive(Deserialize)]
struct Quote {
    close: Vec<Option<f64>>,
}

fn payload(bytes: &[u8], symbol: &str, from: NaiveDate, through: NaiveDate) -> Option<Value> {
    let root: Value = serde_json::from_slice(bytes).ok()?;
    let chart = root.get("chart")?;
    if !chart.get("error")?.is_null() {
        return None;
    }
    let [one] = chart.get("result")?.as_array()?.as_slice() else {
        return None;
    };
    let chart: ChartResult = serde_json::from_value(one.clone()).ok()?;
    let meta = chart.meta;
    let zone = match (
        korean_symbol(symbol),
        meta.exchange_name.as_str(),
        meta.currency.as_str(),
    ) {
        (Some("KS"), "KSC", "KRW") | (Some("KQ"), "KOE", "KRW") => "Asia/Seoul",
        (None, "NMS" | "NGM" | "NCM" | "NYQ" | "ASE" | "PCX" | "BTS" | "BZX", "USD") => {
            "America/New_York"
        }
        _ => return None,
    };
    if meta.symbol != symbol
        || meta.exchange_timezone_name != zone
        || !matches!(meta.instrument_type.as_str(), "EQUITY" | "ETF")
    {
        return None;
    }
    let zone: Tz = zone.parse().ok()?;
    let [quote] = chart.indicators.quote.as_slice() else {
        return None;
    };
    if quote.close.len() != chart.timestamp.len() {
        return None;
    }
    // Yahoo's Close series is restated for splits. Leave adjusted-for-dividends
    // values and other quote fields out of this receipt.
    let rows: BTreeMap<_, _> = chart
        .timestamp
        .into_iter()
        .zip(&quote.close)
        .filter_map(|(timestamp, close)| {
            let date = DateTime::from_timestamp(timestamp, 0)?
                .with_timezone(&zone)
                .date_naive();
            let close = close.filter(|value| value.is_finite())?;
            (from <= date && date <= through).then_some((date, close))
        })
        .collect();
    if rows.is_empty() {
        return None;
    }
    let result = rows
        .into_iter()
        .map(|(date, close)| json!({"date":date.to_string(), "close":close}));
    Some(json!({
        "listing":{"symbol":meta.symbol,"exchangeName":meta.exchange_name,"longName":meta.long_name,"shortName":meta.short_name},
        "currency":meta.currency,
        "structuredContent":{"provider":PROVIDER,"results":result.collect::<Vec<_>>()}
    }))
}

pub(in crate::commands::assets) async fn read(
    state: &AppState,
    loupist: &str,
    call: &SavedReadCall,
    max_age: Option<u64>,
) -> Result<ReplayedPrice, PriceReadState> {
    let failed = PriceReadState::Failed;
    let symbol = super::fast_symbol(call).ok_or(failed)?;
    if !permitted(state, loupist) {
        return Err(PriceReadState::NeedsConnection);
    }
    let today = Utc::now().date_naive();
    let arguments =
        saved_read::rolling_arguments(&call.arguments, call.rolling.as_ref().ok_or(failed)?, today)
            .map_err(|_| failed)?;
    let from = arguments["start_date"]
        .as_str()
        .and_then(|date| date.parse::<NaiveDate>().ok())
        .ok_or(failed)?;
    let epoch = |date: NaiveDate| {
        date.and_hms_opt(0, 0, 0)
            .expect("midnight")
            .and_utc()
            .timestamp()
    };
    let request = json!({"transport":"yahoo_chart","arguments":arguments});
    let key = crate::util::sha256(request.to_string().as_bytes());
    let source = source_url(call);
    if let Some(max_age) = max_age {
        if let Some((receipt, data, _)) = state
            .store
            .dataset_fresh(loupist, &key, max_age)
            .map_err(|_| failed)?
        {
            return Ok((data, PROVIDER.into(), source, receipt));
        }
    }
    let url = format!("https://{HOST}/v8/finance/chart/{symbol}");
    let mut response = client()
        .ok_or(failed)?
        .get(&url)
        .query(&[
            ("interval", "1d".to_owned()),
            ("period1", epoch(from).to_string()),
            (
                "period2",
                epoch(today.succ_opt().ok_or(failed)?).to_string(),
            ),
        ])
        .send()
        .await
        .map_err(|_| failed)?
        .error_for_status()
        .map_err(|_| failed)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| failed)? {
        if bytes.len() + chunk.len() > RESPONSE_BYTES {
            return Err(failed);
        }
        bytes.extend_from_slice(&chunk);
    }
    let data = payload(&bytes, symbol, from, today).ok_or(failed)?;
    if !permitted(state, loupist) {
        return Err(PriceReadState::NeedsConnection);
    }
    let metadata = json!({"request":request,"source_url":url,"fetched_at":Utc::now().to_rfc3339_opts(SecondsFormat::Millis,true)});
    let receipt = state
        .store
        .dataset_put(loupist, &key, &data, metadata)
        .map_err(|_| failed)?;
    Ok((data, PROVIDER.into(), source, receipt))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_single_result_carries_listing_currency_and_local_dated_closes() {
        let day = NaiveDate::from_ymd_opt(2026, 11, 24).unwrap();
        let at = day.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp();
        let mut chart = json!({"chart":{"error":null,"result":[{
            "meta":{"symbol":"005930.KS","exchangeName":"KSC","exchangeTimezoneName":"Asia/Seoul",
            "instrumentType":"EQUITY","currency":"KRW","longName":"Samsung Electronics Co., Ltd."},
            "timestamp":[at - 86_400 + 900, at + 900, at + 86_400 + 900],
            "indicators":{"quote":[{"close":[71000,72000,73000]}]}
        }]}});
        let encode = |chart: &Value| serde_json::to_vec(chart).unwrap();
        let data = payload(&encode(&chart), "005930.KS", day, day).unwrap();
        assert_eq!(data["currency"], "KRW");
        assert!(super::super::matches_name("삼성전자", "005930.KS", &data));
        assert!(!super::super::matches_name(
            "TCL Technology",
            "005930.KS",
            &data
        ));
        assert_eq!(
            data["structuredContent"]["results"],
            json!([{"date":"2026-11-24","close":72000.0}])
        );
        assert!(payload(&encode(&chart), "005930.KQ", day, day).is_none());
        chart["chart"]["result"][0]["meta"]["exchangeName"] = json!("SHZ");
        assert!(payload(&encode(&chart), "005930.KS", day, day).is_none());
    }

    #[tokio::test]
    async fn a_missing_runtime_refuses_the_chart_before_transport() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, root.path(), 1),
        );
        let result = read(
            &state,
            loupist,
            &super::super::history_call("AAPL"),
            Some(900),
        )
        .await;
        assert_eq!(result.unwrap_err(), PriceReadState::NeedsConnection);
    }

    #[test]
    fn the_fixed_route_needs_its_host_and_an_enabled_execute_grant() {
        use std::{collections::BTreeSet, sync::Arc};

        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, root.path(), 1),
        );
        Arc::make_mut(&mut state.artifacts).mcp_runtimes.insert(
            SERVER.into(),
            crate::mcp::BundledMcpRuntime {
                executable: root.path().join("synthetic-runtime"),
                lease_dir: root.path().join("leases"),
                allowed_categories: vec!["equity".into()],
                provider_ids: BTreeSet::from([PROVIDER.into()]),
                provider_network_hosts: BTreeMap::from([(
                    PROVIDER.into(),
                    BTreeSet::from([HOST.into()]),
                )]),
                provider_config_fields: BTreeMap::new(),
                providerless_tool_policy: Default::default(),
                provider_receipt_pointer: "/structuredContent/provider".into(),
                tool_activation: None,
                control_tool_names: BTreeSet::new(),
            },
        );
        assert!(permitted(&state, loupist));
        let mut binding = marketplace::loupist_binding(&state, loupist, CONNECTION)
            .unwrap()
            .unwrap();
        binding.granted_permissions.clear();
        state.store.save_loupist_capability(&binding).unwrap();
        assert!(!permitted(&state, loupist));
        binding.granted_permissions.push("execute".into());
        binding.enabled = false;
        state.store.save_loupist_capability(&binding).unwrap();
        assert!(!permitted(&state, loupist));
        binding.enabled = true;
        state.store.save_loupist_capability(&binding).unwrap();
        Arc::make_mut(&mut state.artifacts)
            .mcp_runtimes
            .get_mut(SERVER)
            .unwrap()
            .provider_network_hosts
            .clear();
        assert!(!permitted(&state, loupist));
    }
}
