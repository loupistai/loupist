use super::*;
use crate::{
    commands::assets::wire::{
        AssetPricePoint, AssetRow, CurrencySource, PriceReadState, SavedPriceRead, SavedReadCall,
    },
    datasets::DatasetRef,
    domain::{MemoryUpdateChange, PRICE_READ_CHANGE_KIND},
    knowledge::assets::saved_read::{self, SaveRequest, StagedPriceRead},
};

fn native_price_method(tool: &str) -> Option<ToolMethod> {
    ToolMethod::from_tool_name(tool).filter(|method| {
        method.producer().is_some_and(|producer| {
            producer.origin == RunResultOrigin::AcquiredOriginal
                && producer.retention.keeps_dataset()
        }) && crate::briefings::policy::allowed_method(*method)
            && method.safety().write == crate::broker::tool_class::PersistentWrite::NoWrite
    })
}

fn saved_read_error() -> BrokerError {
    BrokerError::invalid(
        "citation_url",
        "Use a retained native or bundled data read from this turn.",
    )
}

fn identity(payload: &Value, fallback: Option<&str>) -> (String, Option<String>) {
    let provider = payload
        .pointer("/provenance/provider")
        .or_else(|| payload.get("provider"))
        .or_else(|| payload.get("source_id"))
        .and_then(Value::as_str)
        .or(fallback)
        .unwrap_or_default();
    let provider = evidence::bounded(provider, 128);
    let source = [
        "/provenance/source_url",
        "/source_url",
        "/receipt/source_url",
        "/url",
    ]
    .into_iter()
    .filter_map(|field| payload.pointer(field).and_then(Value::as_str))
    .find_map(evidence::safe_url);
    (provider, source)
}

fn history_from_current(
    current: &SavedReadCall,
    payload: &Value,
    market: Option<&str>,
) -> (Option<SavedReadCall>, Vec<AssetPricePoint>) {
    let points = if current.fields.rows.is_some() {
        saved_read::history(payload, &current.fields, market).unwrap_or_default()
    } else {
        Vec::new()
    };
    let history = (!points.is_empty() && current.rolling.is_some()).then(|| current.clone());
    (history, points)
}

impl AppToolExecutor {
    /// The one currency that quotes delivered in this reply state for the read's
    /// symbol; none when no quote states one or quotes disagree.
    async fn quoted_currency(&self, arguments: &Value) -> Option<String> {
        let symbol = arguments.get("symbol")?.as_str()?.trim();
        if symbol.is_empty() || symbol.contains(',') {
            return None;
        }
        let quotes: Vec<Value> = {
            let results = self.capture.run_results.lock().await;
            results
                .values()
                .filter(|result| {
                    result.producer.origin == RunResultOrigin::AcquiredOriginal
                        && result.producer.tool_name.ends_with("quote")
                })
                .map(|result| result.payload.clone())
                .collect()
        };
        let mut stated = BTreeSet::new();
        for quote in quotes {
            let Ok((payload, _, _)) = self.retained_price_payload(&quote) else {
                continue;
            };
            stated.extend(
                saved_read::quoted_currencies(&payload, symbol)
                    .into_iter()
                    .map(str::to_owned),
            );
        }
        let mut stated = stated.into_iter();
        match (stated.next(), stated.next()) {
            (Some(currency), None) => Some(currency),
            _ => None,
        }
    }

    fn retained_price_payload(
        &self,
        result: &Value,
    ) -> Result<(Value, Value, DatasetRef), BrokerError> {
        let reference: DatasetRef = serde_json::from_value(result["dataset_ref"].clone())
            .map_err(|_| saved_read_error())?;
        let (loaded, payload, metadata) = self
            .state
            .store
            .dataset(&self.loupist_id, &reference.dataset_id, reference.revision)
            .map_err(command_error)?;
        if loaded != reference {
            return Err(saved_read_error());
        }
        Ok((payload, metadata, loaded))
    }

    async fn cited_price_call(
        &self,
        url: &str,
    ) -> Result<(SavedReadCall, Value, String, Option<String>, DatasetRef), BrokerError> {
        let entry = {
            let results = self.capture.run_results.lock().await;
            evidence::cited_result(&results, url)
                .map_err(|_| saved_read_error())?
                .clone()
        };
        let (payload, metadata, dataset) = self.retained_price_payload(&entry.payload)?;
        // A Call receipt is the only authority for the replay. Host-supplied
        // dataset slices never inherit the provider's replay authority.

        let request = metadata.get("request").ok_or_else(saved_read_error)?;
        if sha256(request.to_string().as_bytes()) != entry.request_digest
            || request.get("as_of").is_some()
            || metadata.get("as_of").is_some_and(|as_of| !as_of.is_null())
            || crate::privacy::account_fields::is_account_result(&payload)
        {
            return Err(saved_read_error());
        }
        let (server, arguments) = if native_price_method(&entry.producer.tool_name)
            .and_then(ToolMethod::producer)
            .is_some_and(|producer| producer.runtime == entry.producer.runtime_id)
        {
            let method = native_price_method(&entry.producer.tool_name).expect("native producer");
            if let Some(vendor) = crate::finance_data::serving_vendor(method) {
                self.require_capability(vendor.source_id)?;
            }
            (None, request.clone())
        } else {
            let server = &entry.producer.runtime_id;
            if !self.state.artifacts.mcp_runtimes.contains_key(server)
                || request["server_id"] != server.as_str()
                || request["tool_name"] != entry.producer.tool_name
                || entry.producer.origin != RunResultOrigin::AcquiredOriginal
                || !request["arguments"].is_object()
            {
                return Err(saved_read_error());
            }
            (Some(server.clone()), request["arguments"].clone())
        };
        let (provider, source_url) = identity(&payload, entry.producer.provider.as_deref());
        let call = SavedReadCall {
            tool: entry.producer.tool_name,
            server,
            arguments,
            fields: super::super::assets::wire::PriceFields {
                value: String::new(),
                date: String::new(),
                currency: None,
                rows: None,
            },
            rolling: None,
        };
        Ok((call, payload, provider, source_url, dataset))
    }

    pub(super) async fn stage_price_read(
        &self,
        policy: &ToolPolicy,
        params: Value,
        delivery_id: &str,
    ) -> Result<Value, BrokerError> {
        if !policy.use_memory {
            return Err(BrokerError::MemoryDisabled);
        }
        if !policy.propose_memory_updates {
            return Err(BrokerError::ProposalDisabled);
        }
        if self.capture.as_of_turn() {
            return Err(BrokerError::MethodDenied);
        }
        let input: SaveRequest =
            serde_json::from_value(params).map_err(|_| BrokerError::Malformed)?;
        let (asset, expected_follow) = {
            let mut db = self.state.store.lock().map_err(store_error)?;
            let tx = db.transaction().map_err(|e| store_error(e.into()))?;
            let asset = crate::store::user_context::by_id(&tx, &self.loupist_id, &input.asset_id)
                .map_err(store_error)?
                .filter(|a| a.followed_at_ms.is_some());
            let basis = crate::store::user_context::follow_basis(
                &tx,
                "main",
                &self.loupist_id,
                &input.asset_id,
            )
            .map_err(store_error)?;
            (asset, basis)
        };
        let needs_follow = asset.is_none();
        let expected = {
            let mut db = self
                .state
                .store
                .lock_loupist(&self.loupist_id)
                .map_err(store_error)?;
            let tx = db.transaction().map_err(|e| store_error(e.into()))?;
            saved_read::basis(&tx, &self.loupist_id, &input.asset_id).map_err(knowledge_error)?
        };
        let asset = match asset {
            Some(asset) => asset,
            None => self
                .capture
                .staged_setup
                .lock()
                .await
                .as_ref()
                .and_then(|setup| {
                    setup
                        .follow
                        .iter()
                        .find(|asset| asset.asset_id == input.asset_id)
                })
                .cloned()
                .ok_or_else(|| BrokerError::invalid("assetId", "Use a followed asset ID."))?,
        };
        let (mut current, payload, provider, source_url, dataset) =
            self.cited_price_call(&input.citation_url).await?;
        current.fields = input.fields;
        if let Some(rolling) = input.rolling {
            saved_read::rolling_arguments(&current.arguments, &rolling, Utc::now().date_naive())
                .map_err(knowledge_error)?;
            current.rolling = Some(rolling);
        }
        let mut price = saved_read::price(&payload, &current.fields, provider, source_url, dataset)
            .map_err(knowledge_error)?;
        let quoted_currency = if price.currency.is_none() {
            self.quoted_currency(&current.arguments).await
        } else {
            None
        };
        saved_read::project_saved_price(
            &mut price,
            quoted_currency.as_deref(),
            saved_read::requested_symbol(&current.arguments, &payload),
            asset.reference.as_ref().map(|reference| &reference.fields),
            Some(&current),
        );
        let market = asset
            .reference
            .as_ref()
            .and_then(|r| r.fields.exchange.as_deref());
        let (history, points, history_dataset) = if let Some(input) = input.history {
            let (mut history, payload, _, _, history_dataset) =
                self.cited_price_call(&input.citation_url).await?;
            history.fields = input.fields;
            saved_read::rolling_arguments(
                &history.arguments,
                &input.rolling,
                Utc::now().date_naive(),
            )
            .map_err(knowledge_error)?;
            history.rolling = Some(input.rolling);
            let points =
                saved_read::history(&payload, &history.fields, market).map_err(knowledge_error)?;
            (Some(history), points, Some(history_dataset))
        } else {
            // These points share the retained revision already pinned by the current price.
            let (history, points) = history_from_current(&current, &payload, market);
            (history, points, None)
        };
        let saved = StagedPriceRead {
            exchange: market.map(str::to_owned),
            ack_ref: Some(delivery_id.to_owned()),
            expected: Some(expected),
            expected_follow: Some(expected_follow),
            needs_follow,
            history_dataset,
            asset_id: asset.asset_id.clone(),
            read: SavedPriceRead {
                state: PriceReadState::Ready,
                current,
                history,
                quoted_currency,
            },
            price,
            history: points,
        };
        // Staged: stored with this reply's save. The tool card says so, and the
        // receipt names the read as kept or discarded.
        let mut result =
            json!({"assetId":saved.asset_id,"price":saved.price,"savedRead":saved.read});
        result["currencyNote"] = json!(match saved.price.currency_source {
            CurrencySource::Result => "The provider's result states this currency; write the price with it.",
            CurrencySource::Listing => "The saved read states no currency, so the app took this one from the exchange of the asset's listing; write the price with it and do not add a symbol of your own.",
            CurrencySource::None => "Neither the saved read nor the asset's listing states a currency, so the page shows the currency as unknown: say so and write no currency symbol. A quote read that states its currency, saved in place of this one, or a follow that records the listing's exchange, gives the page a currency.",
        });
        self.capture
            .stage(delivery_id, |pending| {
                pending.price_reads.push((asset, saved))
            })
            .await;
        Ok(result)
    }

    pub(in crate::commands) async fn replay_price_call(
        &self,
        policy: &ToolPolicy,
        call: &SavedReadCall,
        max_age: Option<u64>,
    ) -> Result<(Value, String, Option<String>, DatasetRef), PriceReadState> {
        // An eval replays a frozen market, so its window ends on the scenario's day.
        #[cfg(feature = "eval-harness")]
        let today = crate::eval_harness::clock::now().date_naive();
        #[cfg(not(feature = "eval-harness"))]
        let today = Utc::now().date_naive();
        let mut arguments = match &call.rolling {
            Some(rolling) => saved_read::rolling_arguments(&call.arguments, rolling, today)
                .map_err(|_| PriceReadState::Failed)?,
            None => call.arguments.clone(),
        };
        let error = |error| match error {
            BrokerError::MethodDenied | BrokerError::ProviderApprovalRequired { .. } => {
                PriceReadState::NeedsConnection
            }
            _ => PriceReadState::Failed,
        };
        let (result, fallback) = if let Some(server) = &call.server {
            let catalog =
                crate::marketplace::bundled_catalog().map_err(|_| PriceReadState::Failed)?;
            let provider = arguments
                .get("provider")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if !self.state.artifacts.mcp_runtimes.contains_key(server)
                || !catalog.entries.iter().any(|entry| {
                    self.capability_ids.contains(&entry.id)
                        && entry.runtime.server_id.as_deref() == Some(server)
                        && provider
                            .as_ref()
                            .is_none_or(|provider| entry.runtime.provider_ids.contains(provider))
                })
            {
                return Err(PriceReadState::NeedsConnection);
            }
            self.host_connect(policy, server, &[&call.tool])
                .await
                .map_err(error)?;
            if let Some(max_age) = max_age {
                arguments["max_age"] = json!(max_age);
            }
            let result = self
                .host_call(
                    policy,
                    ToolMethod::McpCall,
                    json!({
                        "server_id":server,"tool_name":call.tool,"arguments":arguments,
                    }),
                )
                .await
                .map_err(error)?;
            (result["result"].clone(), provider)
        } else {
            let method = native_price_method(&call.tool).ok_or(PriceReadState::Failed)?;
            if let Some(vendor) = crate::finance_data::serving_vendor(method) {
                self.require_capability(vendor.source_id).map_err(error)?;
            }
            if let Some(max_age) = max_age.filter(|_| {
                method
                    .producer()
                    .is_some_and(|producer| producer.retention == Retention::DatasetMaxAge)
            }) {
                arguments["max_age"] = json!(max_age);
            }
            (
                self.host_call(policy, method, arguments)
                    .await
                    .map_err(error)?,
                None,
            )
        };
        result["citation_url"]
            .as_str()
            .ok_or(PriceReadState::Failed)?;
        let (payload, _, dataset) = self
            .retained_price_payload(&result)
            .map_err(|_| PriceReadState::Failed)?;
        let (provider, source_url) = identity(&payload, fallback.as_deref());
        Ok((payload, provider, source_url, dataset))
    }
}

pub(in crate::commands) fn commit_price_reads<'a>(
    tx: &rusqlite::Transaction<'_>,
    loupist: &str,
    at_ms: i64,
    reads: impl IntoIterator<Item = (&'a AssetRow, &'a StagedPriceRead)>,
) -> crate::knowledge::KnowledgeResult<Vec<MemoryUpdateChange>> {
    let mut reported = BTreeSet::new();
    let mut changes = Vec::new();
    for (asset, read) in reads {
        crate::knowledge::assets::ensure_asset_page(tx, loupist, asset, at_ms)?;
        let revised = saved_read::save(tx, loupist, read)?;
        if reported.insert(&asset.asset_id) {
            changes.push(MemoryUpdateChange {
                record_id: asset.asset_id.clone(),
                kind: PRICE_READ_CHANGE_KIND.into(),
                operation: if revised { "revise" } else { "create" }.into(),
                title: asset.name.clone(),
                lesson: "Saved the asset's price read.".into(),
                basis: "Acknowledged provider result".into(),
                future_use: "Repeat the saved read to update the asset's price.".into(),
                knowledge: None,
                world_job_id: None,
                world_status: None,
                outcomes: Vec::new(),
                user_provided: false,
            });
        }
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::assets::{wire::AssetReferenceOrigin, with_assets};
    use crate::finance_data::KRX_SOURCE_ID;

    fn name_only_follow() -> (tempfile::TempDir, AppState, AssetRow, ToolPolicy) {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, &root.path().join("workspace"), 1),
        );
        let chat = crate::chat::home::ensure_home_thread(&state, loupist).unwrap();
        let asset = state
            .store
            .asset_follow_name(loupist, "Noeul Paper", None, AssetReferenceOrigin::User, 1)
            .unwrap();
        let policy = ToolPolicy {
            loupist_id: loupist.into(),
            session_id: chat.id,
            use_memory: true,
            propose_memory_updates: true,
            memory_proposal_budget: 1,
            as_of: None,
            display_currency: None,
        };
        (root, state, asset, policy)
    }

    async fn retain_krx_prices(
        executor: &AppToolExecutor,
        delivery: &str,
        request: &Value,
        mut payload: Value,
    ) -> (String, DatasetRef) {
        let (dataset, _) = executor
            .retain_dataset(delivery, &payload, json!({"request":request}))
            .unwrap();
        payload["dataset_ref"] = json!(dataset);
        let reference = executor
            .capture
            .stage_run_result_with_delivery(
                delivery,
                run_result_producer(ToolMethod::KrxDailyQuote, request, &payload).unwrap(),
                request,
                payload,
                Vec::new(),
                None,
            )
            .await
            .unwrap();
        executor.capture.commit_delivery(delivery).await;
        (evidence::citation_url(&reference), dataset)
    }

    #[test]
    fn implicit_history_ignores_malformed_and_empty_rows_and_keeps_a_single_valid_point() {
        let call = serde_json::from_value(json!({
            "tool":"krx_daily_quote",
            "arguments":{"symbol":"990184","start":"2026-03-02","end":"2026-03-03"},
            "fields":{"rows":"/data/bars","value":"/close","date":"/date"},
            "rolling":{"fromArg":"start","toArg":"end","days":1}
        }))
        .unwrap();
        for payload in [
            json!({"data":{"bars":[]}}),
            json!({"data":{"bars":{"date":"2026-03-03","close":73400}}}),
            json!({"data":{"bars":[{"date":"invalid","close":73400}]}}),
            json!({"data":{"bars":[{"date":"2026-03-03","close":"NaN"}]}}),
        ] {
            assert_eq!(
                history_from_current(&call, &payload, None),
                (None, Vec::new())
            );
        }
        let (history, points) = history_from_current(
            &call,
            &json!({"data":{"bars":[{"date":"2026-03-03","close":73400}]}}),
            None,
        );
        assert_eq!(history.as_ref(), Some(&call));
        assert_eq!(points.len(), 1);
        assert_eq!(
            (points[0].date.as_str(), points[0].value),
            ("2026-03-03", 73400.0)
        );
    }

    #[tokio::test]
    async fn explicit_history_keeps_its_own_recipe_and_points() {
        let (_root, state, asset, policy) = name_only_follow();
        let loupist = &policy.loupist_id;
        let executor =
            AppToolExecutor::for_host(&state, loupist, [KRX_SOURCE_ID.to_owned()].into());
        let current_request =
            json!({"symbol":"990184","market":"kospi","start":"2026-03-02","end":"2026-03-03"});
        let (current_url, current_dataset) = retain_krx_prices(
            &executor,
            "current",
            &current_request,
            json!({"data":{"bars":[
                {"date":"2026-03-02","close":73100},
                {"date":"2026-03-03","close":73400}
            ]}}),
        )
        .await;
        let history_request =
            json!({"symbol":"990184","market":"kospi","start":"2026-02-25","end":"2026-03-03"});
        let (history_url, history_dataset) = retain_krx_prices(
            &executor,
            "history",
            &history_request,
            json!({"data":{"bars":[
                {"date":"2026-02-25","close":72100},
                {"date":"2026-03-03","close":73300}
            ]}}),
        )
        .await;
        let fields = json!({"rows":"/data/bars","value":"/close","date":"/date","currency":null});
        let rolling = json!({"fromArg":"start","toArg":"end","days":1});
        let history_rolling = json!({"fromArg":"start","toArg":"end","days":6});
        let result = executor
            .execute(
                &policy,
                ToolMethod::PriceReadSave,
                json!({
                    "assetId":asset.asset_id,"citation_url":current_url,"fields":fields,"rolling":rolling,
                    "history":{"citation_url":history_url,"fields":fields,"rolling":history_rolling}
                }),
            )
            .await
            .unwrap();
        assert_eq!(result["savedRead"]["current"]["arguments"], current_request);
        assert_eq!(result["savedRead"]["history"]["arguments"], history_request);
        assert_eq!(result["savedRead"]["history"]["fields"], fields);
        assert_eq!(result["savedRead"]["history"]["rolling"], history_rolling);

        let reads = executor.capture.staged_price_reads.lock().await.clone();
        let (_, read) = &reads[0];
        assert_eq!(read.price.dataset, current_dataset);
        assert_eq!(read.history_dataset, Some(history_dataset));
        let chart = with_assets(&state, loupist, true, |tx| {
            commit_price_reads(
                tx,
                loupist,
                2,
                reads.iter().map(|(asset, read)| (asset, read)),
            )?;
            saved_read::points(tx, loupist, &asset.asset_id)
        })
        .unwrap();
        assert_eq!(
            serde_json::to_value(chart).unwrap(),
            json!([
                {"date":"2026-02-25","value":72100.0,"close":72100.0},
                {"date":"2026-03-03","value":73400.0,"close":73400.0}
            ])
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_name_only_follow_saves_and_replays_current_rows_as_rolling_history() {
        use crate::commands::assets::replay_current;

        let (_root, state, asset, policy) = name_only_follow();
        let loupist = &policy.loupist_id;
        state
            .store
            .set_connector_credential_status(
                KRX_SOURCE_ID,
                &json!({"Known": {
                    "status": crate::finance_credentials::CredentialStatus {
                        stored: true,
                        active: true,
                        active_fields: ["api_key".into()].into(),
                        verification: crate::finance_credentials::CredentialVerification::Verified,
                        ..Default::default()
                    },
                    "active_revision": "fixture-readiness",
                }})
                .to_string(),
            )
            .unwrap();
        state
            .store
            .save_loupist_capability(&crate::domain::LoupistCapabilityBinding {
                loupist_id: loupist.to_owned(),
                entry_id: KRX_SOURCE_ID.to_owned(),
                enabled: true,
                granted_permissions: vec!["execute".into()],
                config: Default::default(),
                updated_at_ms: crate::commands::now_ms(),
            })
            .unwrap();
        let authority = crate::commands::capture_chat_connector_authority(&state, loupist).unwrap();
        let executor = AppToolExecutor::for_host(
            &state,
            loupist,
            authority.capability_ids.into_iter().collect(),
        );
        let today = Utc::now().date_naive();
        let yesterday = today.pred_opt().unwrap();
        let previous = yesterday.pred_opt().unwrap();
        let request = json!({
            "symbol":"990184","market":"kospi",
            "start":previous.to_string(),"end":yesterday.to_string()
        });
        let (citation_url, current_dataset) = retain_krx_prices(
            &executor,
            "initial-history",
            &request,
            json!({"data":{"bars":[
                {"date":format!("{yesterday}T15:30:00+09:00"),"close":73300},
                {"date":yesterday.to_string(),"close":73200},
                {"date":previous.to_string(),"close":73100}
            ]}}),
        )
        .await;
        let result = executor
            .execute(
                &policy,
                ToolMethod::PriceReadSave,
                json!({
                    "assetId":asset.asset_id,"citation_url":citation_url,
                    "fields":{"rows":"/data/bars","value":"/close","date":"/date"},
                    "rolling":{"fromArg":"start","toArg":"end","days":1}
                }),
            )
            .await
            .unwrap();
        assert_eq!(
            result["savedRead"]["history"],
            result["savedRead"]["current"]
        );
        let reads = executor.capture.staged_price_reads.lock().await.clone();
        let (_, read) = &reads[0];
        assert_eq!(read.price.dataset, current_dataset);
        assert!(read.history_dataset.is_none());
        with_assets(&state, loupist, true, |tx| {
            commit_price_reads(
                tx,
                loupist,
                2,
                reads.iter().map(|(asset, read)| (asset, read)),
            )
        })
        .unwrap();
        let chart = || {
            let points = with_assets(&state, loupist, false, |tx| {
                saved_read::points(tx, loupist, &asset.asset_id)
            })
            .unwrap();
            points
                .into_iter()
                .map(|p| json!({"date":p.date, "value":p.value}))
                .collect::<Value>()
        };
        assert_eq!(
            chart(),
            json!([
                {"date":previous.to_string(),"value":73100.0},
                {"date":yesterday.to_string(),"value":73300.0}
            ])
        );

        let replay_request = json!({
            "symbol":"990184","market":"kospi",
            "start":yesterday.to_string(),"end":today.to_string()
        });
        let key = executor.persistent_request_key(
            &policy,
            ToolMethod::KrxDailyQuote,
            &replay_request,
            None,
        );
        state
            .store
            .dataset_put(
                loupist,
                &key,
                &json!({"source_id":KRX_SOURCE_ID,"data":{"bars":[
                    {"date":yesterday.to_string(),"close":73400},
                    {"date":today.to_string(),"close":73900}
                ]}}),
                json!({"request":replay_request,"fetched_at":Utc::now().to_rfc3339()}),
            )
            .unwrap();
        replay_current(&state, loupist, &asset.asset_id, Some(30))
            .await
            .unwrap();
        assert_eq!(
            chart(),
            json!([
                {"date":previous.to_string(),"value":73100.0},
                {"date":yesterday.to_string(),"value":73400.0},
                {"date":today.to_string(),"value":73900.0}
            ])
        );
    }

    #[tokio::test]
    async fn only_an_acknowledged_retained_provider_call_can_be_saved() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, &root.path().join("workspace"), 1),
        );
        let chat = crate::chat::home::ensure_home_thread(&state, loupist).unwrap();
        let executor =
            AppToolExecutor::for_host(&state, loupist, [KRX_SOURCE_ID.to_owned()].into());
        let policy = ToolPolicy {
            loupist_id: loupist.into(),
            session_id: chat.id,
            use_memory: true,
            propose_memory_updates: true,
            memory_proposal_budget: 1,
            as_of: None,
            display_currency: None,
        };
        let asset = state
            .store
            .seed_followed_listing(loupist, "005930", "KRX", Some("Samsung"))
            .unwrap();
        let request =
            json!({"symbol":"005930","market":"kospi","start":"2026-03-02","end":"2026-03-04"});
        let data = json!({"source_id":KRX_SOURCE_ID, "provenance":{"provider":"KRX","source_url":"https://data.krx.co.kr/"}, "data":{"bars":[
            {"close":"73100","date":"2026-03-02","currency":"KRW"},
            {"close":"73400","date":"2026-03-03","currency":"KRW"}
        ]}});
        let (dataset, _) = executor
            .retain_dataset("sample-price", &data, json!({"request":request}))
            .unwrap();
        let delivered = {
            let mut data = data;
            data["dataset_ref"] = json!(dataset);
            data
        };
        let read_ref = executor
            .capture
            .stage_run_result_with_delivery(
                "read",
                run_result_producer(ToolMethod::KrxDailyQuote, &request, &delivered).unwrap(),
                &request,
                delivered.clone(),
                Vec::new(),
                None,
            )
            .await
            .unwrap();
        let args = |url| {
            json!({"assetId":asset.asset_id,"citation_url":url,
            "fields":{"rows":"/data/bars","value":"/close","date":"/date","currency":"/currency"}})
        };
        assert!(executor
            .execute(
                &policy,
                ToolMethod::PriceReadSave,
                args(evidence::citation_url(&read_ref))
            )
            .await
            .is_err());

        let unrelated = executor
            .capture
            .stage_run_result_with_delivery(
                "unrelated",
                run_result_producer(ToolMethod::DatasetQuery, &request, &delivered).unwrap(),
                &request,
                delivered,
                Vec::new(),
                None,
            )
            .await
            .unwrap();
        executor.capture.commit_delivery("unrelated").await;
        assert!(executor
            .execute(
                &policy,
                ToolMethod::PriceReadSave,
                args(evidence::citation_url(&unrelated))
            )
            .await
            .is_err());
        executor.capture.commit_delivery("read").await;
        // A rolling window must name two of the call's own ISO date arguments.
        let rolling = |from: &str| {
            let mut args = args(evidence::citation_url(&read_ref));
            args["rolling"] = json!({"fromArg":from,"toArg":"end","days":10});
            args
        };
        assert!(executor
            .execute(&policy, ToolMethod::PriceReadSave, rolling("date"))
            .await
            .is_err());
        let result = executor
            .execute(&policy, ToolMethod::PriceReadSave, rolling("start"))
            .await
            .unwrap();
        assert_eq!(result["price"]["value"], 73400.0);
        assert_eq!(result["price"]["date"], "2026-03-03");
        assert_eq!(result["price"]["provider"], "KRX");
        assert_eq!(result["savedRead"]["current"]["arguments"], request);
        assert_eq!(
            result["savedRead"]["current"]["rolling"],
            json!({"fromArg":"start","toArg":"end","days":10})
        );

        let reads = executor.capture.staged_price_reads.lock().await.clone();
        crate::commands::assets::with_assets(&state, loupist, true, |tx| {
            commit_price_reads(
                tx,
                loupist,
                2,
                reads.iter().map(|(asset, read)| (asset, read)),
            )
        })
        .unwrap();
        let no_grant = AppToolExecutor::for_host(&state, loupist, BTreeSet::new());
        let call = &reads[0].1.read.current;
        assert_eq!(
            no_grant
                .replay_price_call(&policy, call, Some(900))
                .await
                .unwrap_err(),
            PriceReadState::NeedsConnection
        );
    }

    #[tokio::test]
    async fn a_price_without_a_currency_takes_a_same_reply_quote_then_the_listing_or_none() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, &root.path().join("workspace"), 1),
        );
        let chat = crate::chat::home::ensure_home_thread(&state, loupist).unwrap();
        let executor =
            AppToolExecutor::for_host(&state, loupist, [KRX_SOURCE_ID.to_owned()].into());
        let policy = ToolPolicy {
            loupist_id: loupist.into(),
            session_id: chat.id,
            use_memory: true,
            propose_memory_updates: true,
            memory_proposal_budget: 4,
            as_of: None,
            display_currency: None,
        };
        // Tesla as Bot followed it: a ticker and no exchange. Nvidia names its exchange.
        let tesla = state
            .store
            .seed_followed_listing(loupist, "TSLA", "", Some("Tesla"))
            .unwrap();
        let nvidia = state
            .store
            .seed_followed_listing(loupist, "NVDA", "NASDAQ", Some("Nvidia"))
            .unwrap();
        let stage = |delivery: &'static str, symbol: &str, data: Value| {
            let executor = &executor;
            let request =
                json!({"symbol":symbol,"market":"kospi","start":"2026-11-10","end":"2026-11-22"});
            async move {
                let (dataset, _) = executor
                    .retain_dataset(delivery, &data, json!({"request":request}))
                    .unwrap();
                let mut delivered = data;
                delivered["dataset_ref"] = json!(dataset);
                let reference = executor
                    .capture
                    .stage_run_result_with_delivery(
                        delivery,
                        run_result_producer(ToolMethod::KrxDailyQuote, &request, &delivered)
                            .unwrap(),
                        &request,
                        delivered,
                        Vec::new(),
                        None,
                    )
                    .await
                    .unwrap();
                executor.capture.commit_delivery(delivery).await;
                evidence::citation_url(&reference)
            }
        };
        // A history read states no currency, as yfinance's does.
        let bars = json!({"data":{"bars":[{"close":"341.10","date":"2026-11-19"},{"close":"345.82","date":"2026-11-20"}]}});
        let save = |asset: &AssetRow, url: String| {
            executor.execute(
                &policy,
                ToolMethod::PriceReadSave,
                json!({"assetId":asset.asset_id,"citation_url":url,
                    "fields":{"rows":"/data/bars","value":"/close","date":"/date"}}),
            )
        };
        let history = stage("tesla-history", "TSLA", bars.clone()).await;
        let unknown = save(&tesla, history.clone()).await.unwrap();
        assert_eq!(unknown["price"]["currency"], Value::Null);
        assert_eq!(unknown["price"]["currencySource"], "none");
        assert!(unknown["currencyNote"].is_string());
        assert!(unknown["savedRead"].get("quotedCurrency").is_none());

        // A quote for the same symbol in this reply states the currency; another symbol's does not count.
        stage("other-quote", "GM", json!({"structuredContent":{"results":[{"symbol":"GM","currency":"CAD","last_price":55.1}]}})).await;
        stage("tesla-quote", "TSLA", json!({"structuredContent":{"results":[{"symbol":"TSLA","currency":"USD","last_price":345.8}]}})).await;
        let quoted = save(&tesla, history).await.unwrap();
        assert_eq!(quoted["price"]["currency"], "USD");
        assert_eq!(quoted["price"]["currencySource"], "result");
        assert_eq!(quoted["savedRead"]["quotedCurrency"], "USD");

        // Without a quote, the listing's exchange gives it.
        let listed = stage("nvidia-history", "NVDA", bars).await;
        let listing = save(&nvidia, listed).await.unwrap();
        assert_eq!(listing["price"]["currency"], "USD");
        assert_eq!(listing["price"]["currencySource"], "listing");
        assert_ne!(listing["currencyNote"], quoted["currencyNote"]);
        assert_ne!(listing["currencyNote"], unknown["currencyNote"]);

        // The page and Bot read the same stored price.
        let reads = executor.capture.staged_price_reads.lock().await.clone();
        crate::commands::assets::with_assets(&state, loupist, true, |tx| {
            commit_price_reads(
                tx,
                loupist,
                2,
                reads.iter().map(|(asset, read)| (asset, read)),
            )?;
            for (asset, currency, source) in [
                (&tesla, "USD", CurrencySource::Result),
                (&nvidia, "USD", CurrencySource::Listing),
            ] {
                let stored = saved_read::load(tx, loupist, &asset.asset_id)?.unwrap();
                assert!(stored.read.history.is_none());
                let price = stored.price.unwrap();
                assert_eq!(price.currency.as_deref(), Some(currency));
                assert_eq!(price.currency_source, source);
                assert_eq!(saved_read::points(tx, loupist, &asset.asset_id)?.len(), 2);
            }
            Ok(())
        })
        .unwrap();
    }

    #[cfg(feature = "eval-harness")]
    #[tokio::test]
    async fn native_retained_price_replays_to_the_page_through_the_host() {
        use crate::commands::assets::{
            page_for, replay_current, wire::AssetOpenRequest, with_assets,
        };
        use crate::eval_harness::replay::Replay;

        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, &root.path().join("workspace"), 1),
        );
        let chat = crate::chat::home::ensure_home_thread(&state, loupist).unwrap();
        let asset = state
            .store
            .seed_followed_listing(loupist, "990184", "KRX", Some("Noeul Paper"))
            .unwrap();
        let policy = ToolPolicy {
            loupist_id: loupist.into(),
            session_id: chat.id,
            use_memory: true,
            propose_memory_updates: true,
            memory_proposal_budget: 1,
            as_of: None,
            display_currency: None,
        };
        let mut binding = crate::domain::LoupistCapabilityBinding {
            loupist_id: loupist.to_owned(),
            entry_id: KRX_SOURCE_ID.to_owned(),
            enabled: true,
            granted_permissions: vec!["execute".into()],
            config: Default::default(),
            updated_at_ms: crate::commands::now_ms(),
        };
        state.store.save_loupist_capability(&binding).unwrap();
        let mut fixture: Value = serde_json::from_str(include_str!(
            "../../../../evals/agent/suites/replay/krx-noeul-2026-03-03.json"
        ))
        .unwrap();
        let executor =
            AppToolExecutor::for_host(&state, loupist, [KRX_SOURCE_ID.to_owned()].into());
        {
            let _transport = serde_json::from_value::<Replay>(fixture.clone())
                .unwrap()
                .install(&state.credential_environment)
                .unwrap();
            let read = executor
                .host_call(
                    &policy,
                    ToolMethod::KrxDailyQuote,
                    json!({"symbol":"990184","date":"2026-03-03","market":"kospi"}),
                )
                .await
                .unwrap();
            let result = executor.execute(&policy, ToolMethod::PriceReadSave, json!({
                "assetId":asset.asset_id,"citation_url":read["citation_url"],
                "fields":{"value":"/data/bars/0/close","date":"/data/bars/0/date","currency":"/data/instrument/currency"}
            })).await.unwrap();
            assert_eq!(result["price"]["value"], 73400.0);
            let staged = executor.capture.staged_price_reads.lock().await.clone();
            with_assets(&state, loupist, true, |tx| {
                commit_price_reads(
                    tx,
                    loupist,
                    2,
                    staged.iter().map(|(asset, read)| (asset, read)),
                )
            })
            .unwrap();
        }

        fixture["requests"][0]["response"]["body"]["OutBlock_1"][0]["TDD_CLSPRC"] = json!("73900");
        let _transport = serde_json::from_value::<Replay>(fixture)
            .unwrap()
            .install(&state.credential_environment)
            .unwrap();
        let page = || {
            page_for(
                &state,
                AssetOpenRequest {
                    loupist_id: loupist.into(),
                    asset_id: Some(asset.asset_id.clone()),
                    ticker: None,
                    entity_id: None,
                    stored_only: None,
                    as_of: None,
                },
            )
            .unwrap()
        };
        replay_current(&state, loupist, &asset.asset_id, None)
            .await
            .unwrap();
        let price = page().current_price.unwrap();
        assert_eq!(price.value, 73900.0);
        assert_eq!(price.date, "2026-03-03");
        assert_eq!(price.currency.as_deref(), Some("KRW"));
        let (reference, retained, _) = state
            .store
            .dataset(loupist, &price.dataset.dataset_id, price.dataset.revision)
            .unwrap();
        assert_eq!(reference, price.dataset);
        assert_eq!(retained["data"]["bars"][0]["close"], "73900");
        let chart = with_assets(&state, loupist, false, |tx| {
            saved_read::points(tx, loupist, &asset.asset_id)
        })
        .unwrap();
        assert_eq!(chart.len(), 1);
        assert_eq!((&chart[0].date, chart[0].value), (&price.date, price.value));

        drop(_transport);
        // The saved recipe still points at March 3. A background check must
        // request the current sessions and return their own dated bars.
        let mut check_fixture: Value = serde_json::from_str(include_str!(
            "../../../../evals/agent/suites/replay/krx-noeul-2026-03-03.json"
        ))
        .unwrap();
        let first = check_fixture["requests"][0].clone();
        for (date, close) in [("20260304", "73000"), ("20260305", "82500")] {
            let mut entry = first.clone();
            entry["request"]["url"] = json!(format!(
                "https://data-dbg.krx.co.kr/svc/apis/sto/stk_bydd_trd?basDd={date}"
            ));
            let row = &mut entry["response"]["body"]["OutBlock_1"][0];
            row["BAS_DD"] = json!(date);
            row["TDD_CLSPRC"] = json!(close);
            row["TDD_HGPRC"] = json!("83000");
            check_fixture["requests"]
                .as_array_mut()
                .unwrap()
                .push(entry);
        }
        let _check_transport = serde_json::from_value::<Replay>(check_fixture)
            .unwrap()
            .install(&state.credential_environment)
            .unwrap();
        let _worker = crate::python_run::PYTHON_WORKER_TEST_LOCK.lock().await;
        let code = crate::commands::triggers::template_source("price-band").unwrap();
        let allowed = [
            crate::scheduled_tasks::types::TriggerToolGrant {
                name: "followed".into(),
                provider: None,
            },
            crate::scheduled_tasks::types::TriggerToolGrant {
                name: "price".into(),
                provider: Some(price.provider.clone()),
            },
        ];
        let check_executor =
            AppToolExecutor::for_host(&state, loupist, [KRX_SOURCE_ID.to_owned()].into());
        let run = |allowed| {
            check_executor.run_check(super::super::python_reads::CheckRun {
                code: &code,
                after_outside_text: false,
                use_memory: true,
                args: Default::default(),
                state: json!({}),
                now: "2026-03-05T18:00:00+09:00".into(),
                as_of: None,
                stale_after_days: crate::scheduled_tasks::trigger::DEFAULT_STALE_AFTER_DAYS,
                allowed,
                discover_providers: false,
                replay: None,
                max_rounds: 3,
                max_calls: 3,
            })
        };
        let result = run(&allowed).await.unwrap();
        assert_eq!(
            result.outcome,
            crate::scheduled_tasks::types::TriggerOutcome::Met,
            "{result:?}"
        );
        assert_eq!(result.as_of.as_deref(), Some("2026-03-05"));
        assert_eq!(result.evidence["moved"][0]["from"]["date"], "2026-03-04");
        assert_eq!(result.evidence["moved"][0]["to"]["value"], 82500.0);
        assert_eq!(result.reads, 2);
        let mut wrong_provider = allowed.clone();
        wrong_provider[1].provider = Some("different".into());
        let refused = run(&wrong_provider).await.unwrap();
        assert_eq!(refused.ledger[1]["response"]["code"], "not_approved");
        assert_eq!(page().current_price.as_ref(), Some(&price));

        binding.enabled = false;
        binding.granted_permissions.clear();
        binding.updated_at_ms += 1;
        state.store.save_loupist_capability(&binding).unwrap();
        replay_current(&state, loupist, &asset.asset_id, Some(900))
            .await
            .unwrap();
        let page = page();
        assert_eq!(
            page.saved_read.unwrap().state,
            PriceReadState::NeedsConnection
        );
        assert_eq!(page.current_price.unwrap(), price);
    }
}
