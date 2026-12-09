use super::*;

fn manifest() -> KisManifest {
    KisManifest::parse(KIS_MANIFEST_JSON).unwrap()
}

fn complete_profile() -> KisAccountProfile {
    KisAccountProfile::from_values(BTreeMap::from([
        ("account_number".to_owned(), "12345678".to_owned()),
        ("account_product_code".to_owned(), "01".to_owned()),
        ("account_password".to_owned(), "native-password".to_owned()),
        (
            "customer_identity_number".to_owned(),
            "identity-number".to_owned(),
        ),
        ("home_net_id".to_owned(), "home-net-id".to_owned()),
        ("hts_id".to_owned(), "hts-user".to_owned()),
    ]))
    .unwrap()
}

fn account_only_profile() -> KisAccountProfile {
    KisAccountProfile::from_values(BTreeMap::from([
        ("account_number".to_owned(), "12345678".to_owned()),
        ("account_product_code".to_owned(), "01".to_owned()),
    ]))
    .unwrap()
}

fn tool_query_for(operation: &KisOperation, environment: KisEnvironment) -> KisToolQuery {
    let selected_rule = operation
        .tr_id_rules
        .iter()
        .find(|rule| rule.when.get("environment").map(String::as_str) == Some(environment.as_str()))
        .unwrap();
    let mut params = BTreeMap::new();
    for parameter in operation
        .parameters
        .iter()
        .filter(|parameter| parameter.source == KisParameterSource::Tool)
    {
        if let Some(value) = selected_rule.when.get(&parameter.id) {
            params.insert(parameter.id.clone(), value.clone());
        } else if parameter.required {
            params.insert(parameter.id.clone(), "X".to_owned());
        }
    }
    KisToolQuery {
        operation_id: operation.id.clone(),
        params,
    }
}

fn price_request(manifest: &KisManifest) -> PreparedKisRequest<'_> {
    let query = KisToolQuery {
        operation_id: "domestic_stock.inquire_price".to_owned(),
        params: BTreeMap::from([
            ("fid_cond_mrkt_div_code".to_owned(), "J".to_owned()),
            ("fid_input_iscd".to_owned(), "005930".to_owned()),
        ]),
    };
    prepare_kis_request(
        manifest,
        &query,
        KisEnvironment::Real,
        None,
        KisRequestAuthority::AgentRead,
    )
    .unwrap()
}

fn raw_response(prepared: &PreparedKisRequest<'_>, bytes: &[u8]) -> RawProviderResponse {
    RawProviderResponse {
        bytes: bytes.to_vec(),
        source_url: prepared.url.to_string(),
        retrieved_at: "2026-08-13T00:00:00.000Z".to_owned(),
        continuation: None,
    }
}

fn one_page(raw: RawProviderResponse) -> KisPages {
    KisPages {
        pages: vec![raw],
        stop: KisPageStop::Complete,
    }
}

#[test]
fn investor_trade_replay_carries_million_won_units_into_number_checks() {
    use crate::knowledge::numbers::{
        check_citation, data_candidates, parse_printed, Place, Verdict,
    };

    let manifest = manifest();
    let prepared = prepare_kis_request(
        &manifest,
        &KisToolQuery {
            operation_id: "domestic_stock.investor_trade_by_stock_daily".to_owned(),
            params: BTreeMap::from([
                ("fid_cond_mrkt_div_code".to_owned(), "J".to_owned()),
                ("fid_input_iscd".to_owned(), "990417".to_owned()),
                ("fid_input_date_1".to_owned(), "20261030".to_owned()),
            ]),
        },
        KisEnvironment::Real,
        None,
        KisRequestAuthority::AgentRead,
    )
    .unwrap();
    assert_eq!(prepared.tr_id, "FHPTJ04160001");
    let replay: Value = serde_json::from_str(include_str!(
        "../../../../evals/agent/suites/replay/kis-bada-flows.json"
    ))
    .unwrap();
    let entry = replay["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["request"]["tr_id"] == prepared.tr_id)
        .unwrap();
    let mut body = entry["response"]["body"].clone();
    let normalize = |body: &Value| {
        let raw = raw_response(&prepared, &serde_json::to_vec(body).unwrap());
        normalize_kis_market_response(&prepared, &one_page(raw), None).unwrap()
    };
    let recorded = normalize(&body);
    assert_eq!(
        recorded["data"]["response"]["output2"][0]["frgn_ntby_tr_pbmn"],
        "2140"
    );
    assert_eq!(
        check_citation(
            &parse_printed("+21.4억 원").unwrap(),
            &data_candidates(&recorded),
            false
        )
        .0,
        Verdict::Rounded
    );

    // The checked-in replay is fictional. Exercise the reported amounts in the
    // same provider envelope without changing the eval's ten-session sums.
    body["output2"][0] = json!({
        "stck_bsop_date": "20261030",
        "frgn_ntby_tr_pbmn": "-201100",
        "orgn_ntby_tr_pbmn": "-11395",
        "prsn_ntby_tr_pbmn": "-515000",
        "etc_corp_ntby_tr_pbmn": "-97000",
        "stck_clpr": "186200",
        "prdy_vrss": "700"
    });
    let result = normalize(&body);
    let candidates = data_candidates(&result);
    for (text, field) in [
        ("-2,011억 원", "frgn_ntby_tr_pbmn"),
        ("-114억 원", "orgn_ntby_tr_pbmn"),
        ("-5,150억 원", "prsn_ntby_tr_pbmn"),
        ("-970억 원", "etc_corp_ntby_tr_pbmn"),
        ("186,200원", "stck_clpr"),
        ("+700원", "prdy_vrss"),
    ] {
        let (verdict, index) = check_citation(&parse_printed(text).unwrap(), &candidates, false);
        assert!(
            matches!(verdict, Verdict::Matched | Verdict::Rounded),
            "{text}: {verdict:?}"
        );
        assert_eq!(
            candidates[index.unwrap()].place,
            Place::Pointer(format!("/data/response/output2/0/{field}"))
        );
    }
    assert_eq!(
        check_citation(&parse_printed("-9,999억 원").unwrap(), &candidates, false).0,
        Verdict::NotFound
    );
}

#[test]
fn amount_units_are_scoped_to_reviewed_kis_operations() {
    let manifest = manifest();
    let flows = manifest
        .operation("domestic_stock.investor_trade_by_stock_daily")
        .unwrap();
    assert_eq!(flows.response.field_units["acml_tr_pbmn"], "KRW million");
    assert!(!flows.response.field_units.contains_key("stck_clpr"));
    assert!(!flows.response.field_units.contains_key("prdy_vrss"));
    let shares = manifest
        .operation("domestic_stock.foreign_institution_total")
        .unwrap();
    assert_eq!(
        shares.response.field_units["frgn_ntby_tr_pbmn"],
        "KRW million"
    );
    let price = manifest.operation("domestic_stock.inquire_price").unwrap();
    assert!(price
        .response
        .allowed_fields
        .iter()
        .any(|field| field == "acml_tr_pbmn"));
    assert!(price.response.field_units.is_empty());
}

#[test]
fn manifest_excludes_writes_and_every_read_prepares_on_its_fixed_host() {
    let manifest = manifest();
    assert!(manifest
        .operations
        .iter()
        .all(|operation| operation.http_method == "GET"));
    for excluded in &manifest.excluded_write_operation_ids {
        assert!(manifest.operation(excluded).is_none(), "{excluded}");
    }
    let order = KisToolQuery {
        operation_id: "domestic_stock.order_cash".to_owned(),
        params: BTreeMap::new(),
    };
    assert!(prepare_kis_request(
        &manifest,
        &order,
        KisEnvironment::Real,
        None,
        KisRequestAuthority::AgentRead,
    )
    .is_err());

    let profile = complete_profile();
    for operation in &manifest.operations {
        for (environment, host) in [
            (KisEnvironment::Real, "openapi.koreainvestment.com"),
            (KisEnvironment::Demo, "openapivts.koreainvestment.com"),
        ] {
            if !operation.available_in(environment) {
                let query = tool_query_for(operation, KisEnvironment::Real);
                assert!(matches!(
                    prepare_kis_request(
                        &manifest,
                        &query,
                        environment,
                        Some(&profile),
                        KisRequestAuthority::AgentRead
                    ),
                    Err(FinanceDataError::InvalidQuery(message))
                        if message == manifest::ENVIRONMENT_UNSUPPORTED
                ));
                continue;
            }
            let query = tool_query_for(operation, environment);
            let prepared = prepare_kis_request(
                &manifest,
                &query,
                environment,
                Some(&profile),
                KisRequestAuthority::AgentRead,
            )
            .unwrap_or_else(|error| panic!("{} {}: {error}", operation.id, environment.as_str()));
            assert_eq!(prepared.url.host_str(), Some(host));
        }
        if operation.requires_account_profile() {
            let query = tool_query_for(operation, KisEnvironment::Real);
            assert!(prepare_kis_request(
                &manifest,
                &query,
                KisEnvironment::Real,
                None,
                KisRequestAuthority::AgentRead,
            )
            .is_err());
        }
    }

    let encoded = price_request(&manifest).url.to_string();
    for secret in ["appkey", "appsecret", "token"] {
        assert!(!encoded.contains(secret));
    }
}

#[test]
fn account_profile_values_cannot_be_supplied_as_tool_parameters() {
    let manifest = manifest();
    for (operation_id, parameter, value) in [
        ("domestic_stock.inquire_account_balance", "cano", "87654321"),
        ("domestic_stock.psearch_result", "user_id", "model-user"),
    ] {
        let operation = manifest.operation(operation_id).unwrap();
        let mut query = tool_query_for(operation, KisEnvironment::Real);
        query.params.insert(parameter.to_owned(), value.to_owned());
        assert!(prepare_kis_request(
            &manifest,
            &query,
            KisEnvironment::Real,
            Some(&complete_profile()),
            KisRequestAuthority::AgentRead,
        )
        .is_err());
    }
}

#[test]
fn operation_search_exposes_account_reads_only_with_a_native_profile() {
    let service = FinanceDataService::new().unwrap();
    let public = service
        .kis_operation_search(json!({"query": "", "limit": "20"}), "real", None)
        .unwrap();
    let operations = public["operations"].as_array().unwrap();
    assert!(!operations.is_empty());
    for operation in operations {
        assert_ne!(operation["scope"], "account");
        for parameter in operation["parameters"].as_array().unwrap() {
            assert!(!matches!(
                parameter["id"].as_str(),
                Some("cano" | "acnt_prdt_cd" | "user_id" | "acnt_pwd")
            ));
        }
    }

    let profiled = service
        .kis_operation_search(
            json!({"query": "inquire_balance", "limit": "20"}),
            "real",
            Some(&complete_profile()),
        )
        .unwrap();
    assert!(profiled["operations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|operation| operation["scope"] == "account"));
}

#[test]
fn demo_discovery_excludes_the_71_real_only_market_routes() {
    let service = FinanceDataService::new().unwrap();
    for (environment, count) in [("demo", 20), ("real", 88)] {
        let result = service
            .kis_operation_search(json!({"query": "volume_rank"}), environment, None)
            .unwrap();
        assert_eq!(result["policy"]["public_reads_available_v1"], count);
        assert_eq!(
            result["operations"].as_array().unwrap().is_empty(),
            environment == "demo"
        );
    }
}

#[test]
fn market_normalization_rejects_sensitive_fields_and_drops_unreviewed_ones() {
    let manifest = manifest();
    let prepared = price_request(&manifest);
    let sensitive = raw_response(
        &prepared,
        br#"{"rt_cd":"0","msg_cd":"MCA00000","msg1":"ok","output":{"stck_shrn_iscd":"005930","CANO":"12345678"}}"#,
    );
    assert!(matches!(
        normalize_kis_market_response(&prepared, &one_page(sensitive), None),
        Err(FinanceDataError::KisResponseContract { .. })
    ));

    let additive = raw_response(
        &prepared,
        br#"{"rt_cd":"0","msg_cd":"MCA00000","msg1":"ok","provider_meta":"ignored","output":{"stck_shrn_iscd":"005930","prdy_ctrt":"5.20","future_field":"ignored"}}"#,
    );
    let result = normalize_kis_market_response(&prepared, &one_page(additive), None).unwrap();
    let response = &result["data"]["response"];
    assert_eq!(response["output"]["stck_shrn_iscd"], "005930");
    assert!(response.get("provider_meta").is_none());
    assert!(response["output"].get("future_field").is_none());
    assert_eq!(result["data"]["field_units"]["prdy_ctrt"], "%");
    assert_eq!(
        crate::knowledge::numbers::find(5.2, crate::knowledge::numbers::Unit::Percent, &result),
        Some(5.2)
    );
    assert_eq!(result["provenance"]["raw_persisted"], false);
}

#[test]
fn account_normalization_redacts_identity_and_rejects_hidden_profile_values() {
    let manifest = manifest();
    let profile = complete_profile();
    let operation = manifest
        .operation("domestic_futureoption.inquire_balance")
        .unwrap();
    let query = tool_query_for(operation, KisEnvironment::Real);
    let prepared = prepare_kis_request(
        &manifest,
        &query,
        KisEnvironment::Real,
        Some(&profile),
        KisRequestAuthority::AgentRead,
    )
    .unwrap();
    let balance = raw_response(
        &prepared,
        br#"{"rt_cd":"0","msg_cd":"MCA00000","msg1":"ok","ctx_area_fk200":"","ctx_area_nk200":"","output1":[{"cano":"12345678","evlu_amt":"1000000"}],"output2":[]}"#,
    );
    let result =
        normalize_kis_account_response(&prepared, &one_page(balance), Some(&profile)).unwrap();
    assert_eq!(
        result["data"]["response"]["output1"][0]["evlu_amt"],
        "1000000"
    );
    assert!(!serde_json::to_string(&result).unwrap().contains("12345678"));

    let hidden = raw_response(
        &prepared,
        br#"{"rt_cd":"0","msg_cd":"MCA00000","msg1":"ok","ctx_area_fk200":"","ctx_area_nk200":"","output1":[{"evlu_amt":"prefix-hts-user-suffix"}],"output2":[]}"#,
    );
    assert!(matches!(
        normalize_kis_account_response(&prepared, &one_page(hidden), Some(&profile)),
        Err(FinanceDataError::InvalidResponse)
    ));
}

#[test]
fn credential_echo_is_rejected_before_a_provider_result_is_admitted() {
    let app_key = "test-kis-application-key";
    let app_secret = "test-kis-application-secret";
    let access_token = "test-kis-access-token-value";

    for body in [
        format!(r#"{{"rt_cd":"0","output":{{"app_key":"{app_key}","price":"1"}}}}"#),
        format!(r#"{{"rt_cd":"0","output":{{"provider_value":"prefix-{app_secret}-suffix"}}}}"#),
        format!(r#"{{"rt_cd":"0","output":{{"Authorization":"Bearer {access_token}"}}}}"#),
    ] {
        assert!(matches!(
            reject_kis_credential_echo(body.as_bytes(), app_key, app_secret, access_token,),
            Err(FinanceDataError::InvalidResponse)
        ));
    }
    assert!(reject_kis_credential_echo(
        br#"{"rt_cd":"0","output":{"stck_prpr":"70000"}}"#,
        app_key,
        app_secret,
        access_token,
    )
    .is_ok());
}

#[tokio::test]
async fn deleting_kis_credentials_can_clear_every_ephemeral_access_token() {
    let service = FinanceDataService::new().unwrap();
    service.kis_tokens.lock().await.tokens.insert(
        "test-fingerprint".to_owned(),
        KisAccessToken {
            value: "test-kis-access-token-value".to_owned(),
            environment: KisEnvironment::Real,
            expires_at: Utc::now() + ChronoDuration::hours(1),
        },
    );
    service.clear_kis_token_cache().await;
    assert!(service.kis_tokens.lock().await.tokens.is_empty());
}

// Hold an inert local proxy open so a token request terminates through its
// short HTTP timeout without contacting KIS or any external network service.
fn service_with_unresponsive_local_proxy() -> (FinanceDataService, std::net::TcpListener) {
    let proxy = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut service = FinanceDataService::new().unwrap();
    service.client = Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://{}", proxy.local_addr().unwrap())).unwrap())
        .connect_timeout(Duration::from_millis(100))
        .timeout(Duration::from_millis(100))
        .build()
        .unwrap();
    (service, proxy)
}

#[tokio::test]
async fn synchronous_scope_invalidation_clears_tokens_and_retains_cooldowns() {
    let service = FinanceDataService::new().unwrap();
    let app_key = "test-kis-application-key";
    let app_secret = "test-kis-application-secret";
    let fingerprint = kis_credential_fingerprint(KisEnvironment::Real, app_key, app_secret);
    let mut cache = service.kis_tokens.lock().await;
    cache.tokens.insert(
        fingerprint.clone(),
        KisAccessToken {
            value: "old-scope-test-token".into(),
            environment: KisEnvironment::Real,
            expires_at: Utc::now() + ChronoDuration::hours(1),
        },
    );
    cache.issuance_blocked_until.insert(
        fingerprint,
        tokio::time::Instant::now() + KIS_TOKEN_ISSUANCE_COOLDOWN,
    );
    // A synchronous reconciliation must invalidate even while async work
    // holds the mutex. The next (cold) access must not deadlock on the cache.
    service.invalidate_kis_token_cache();
    drop(cache);
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        service.kis_access_token(KisEnvironment::Real, app_key, app_secret),
    )
    .await
    .expect("invalidated token access must finish its bounded request");
    assert!(matches!(result, Err(FinanceDataError::KisRateLimited(_))));
    let cache = service.kis_token_cache().await;
    assert!(cache.tokens.is_empty());
    assert_eq!(cache.issuance_blocked_until.len(), 1);
}

#[tokio::test]
async fn kis_verification_probes_the_provider_even_with_a_cached_token() {
    let (service, _proxy) = service_with_unresponsive_local_proxy();
    let app_key = "test-kis-application-key";
    let app_secret = "test-kis-application-secret";
    let remembered = KisAccessToken {
        value: "cached-after-verify-access-token".to_owned(),
        environment: KisEnvironment::Demo,
        expires_at: Utc::now() + ChronoDuration::hours(1),
    };
    let fingerprint = kis_credential_fingerprint(KisEnvironment::Demo, app_key, app_secret);
    service
        .kis_tokens
        .lock()
        .await
        .tokens
        .insert(fingerprint, remembered.clone());
    let credentials = BTreeMap::from([
        ("app_key".into(), app_key.into()),
        ("app_secret".into(), app_secret.into()),
    ]);
    assert!(matches!(
        service
            .verify_credential(KIS_SOURCE_ID, &credentials, Some("demo"))
            .await,
        Err(FinanceDataError::Timeout(KIS_SOURCE_ID))
    ));
    assert!(service.kis_read_pace.demo.lock().await.is_some());
    let reused = service
        .kis_access_token(KisEnvironment::Demo, app_key, app_secret)
        .await
        .expect("cached KIS token should be reusable");
    assert_eq!(reused.value, remembered.value);
}

#[tokio::test]
async fn kis_token_reissue_waits_out_the_cooldown() {
    let (service, _proxy) = service_with_unresponsive_local_proxy();
    let app_key = "test-kis-application-key";
    let app_secret = "test-kis-application-secret";
    assert!(matches!(
        service
            .kis_access_token(KisEnvironment::Real, app_key, app_secret)
            .await,
        Err(FinanceDataError::Timeout(KIS_SOURCE_ID))
    ));
    assert!(matches!(
        service
            .kis_access_token(KisEnvironment::Real, app_key, app_secret)
            .await,
        Err(FinanceDataError::KisRateLimited(_))
    ));
}

#[test]
fn kis_token_lifetime_is_bounded_by_the_absolute_seoul_expiry() {
    let expiry = Utc::now() + ChronoDuration::minutes(10);
    let format_expiry = |time: DateTime<Utc>| {
        time.with_timezone(&chrono_tz::Asia::Seoul)
            .format("%Y-%m-%d %H:%M:%S")
            .to_string()
    };
    let mut body = json!({
        "access_token": "test-kis-access-token-value", "token_type": "Bearer",
        "expires_in": 86400, "access_token_token_expired": format_expiry(expiry),
    });
    let parse = |body: &Value| {
        parse_kis_token_response(
            &serde_json::to_vec(body).unwrap(),
            KisEnvironment::Real,
            "test-app-key",
            "test-app-secret",
        )
    };
    assert_eq!(
        parse(&body).unwrap().expires_at.timestamp(),
        expiry.timestamp()
    );
    body["access_token_token_expired"] =
        json!(format_expiry(Utc::now() - ChronoDuration::minutes(1)));
    assert!(matches!(
        parse(&body),
        Err(FinanceDataError::InvalidResponse)
    ));
}

#[test]
fn kis_read_rate_limit_is_typed_even_on_http_500() {
    let manifest = manifest();
    let prepared = price_request(&manifest);
    let rate_limit = br#"{"rt_cd":"1","msg_cd":"EGW00201"}"#;
    assert!(matches!(
        interpret_kis_read_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            raw_response(&prepared, rate_limit),
        ),
        Err(FinanceDataError::RateLimited(KIS_SOURCE_ID))
    ));
    assert!(matches!(
        validate_kis_response(rate_limit, prepared.operation),
        Err(FinanceDataError::RateLimited(KIS_SOURCE_ID))
    ));
    assert!(matches!(
        interpret_kis_read_status(StatusCode::OK, raw_response(&prepared, rate_limit)),
        Err(FinanceDataError::RateLimited(KIS_SOURCE_ID))
    ));
    assert!(matches!(
        interpret_kis_read_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            raw_response(&prepared, br#"{"rt_cd":"1","msg_cd":"OTHER"}"#),
        ),
        Err(FinanceDataError::Provider(_))
    ));
}

#[test]
fn kis_read_codes_take_priority_over_status_and_provider_text() {
    use KisReadError as E;
    let manifest = manifest();
    let prepared = price_request(&manifest);
    for (code, expected) in [
        ("EGW00121", E::TokenRejected),
        ("EGW00122", E::TokenRejected),
        ("EGW00123", E::TokenRejected),
        ("EGW00103", E::CredentialRejected),
        ("EGW00105", E::CredentialRejected),
        ("EGW00206", E::PermissionRequired),
        ("OPSQ2001", E::MarketCode),
        ("OPSQ2002", E::FieldLength),
    ] {
        for (status, key) in [
            (StatusCode::OK, "msg_cd"),
            (StatusCode::FORBIDDEN, "error_code"),
        ] {
            let mut body = json!({"rt_cd":"1", "msg1":"token rate error"});
            body[key] = json!(code);
            let raw = raw_response(&prepared, &serde_json::to_vec(&body).unwrap());
            assert!(
                matches!(interpret_kis_read_status(status, raw), Err(FinanceDataError::KisRead(error)) if error == expected),
                "{code}"
            );
        }
    }
}

#[tokio::test]
async fn a_rejected_kis_token_retries_once_and_evicts_only_the_token_used() {
    use KisReadError as E;
    let service = FinanceDataService::new().unwrap();
    let environment = KisEnvironment::Demo;
    let key = "test-kis-application-key";
    let secret = "test-kis-application-secret";
    let fingerprint = kis_credential_fingerprint(environment, key, secret);
    let mut first = KisAccessToken {
        value: "first-test-kis-access-token".into(),
        environment,
        expires_at: Utc::now() + ChronoDuration::hours(1),
    };
    service
        .kis_tokens
        .lock()
        .await
        .tokens
        .insert(fingerprint.clone(), first.clone());
    first.value = "renewed-test-kis-access-token".into();
    let mut used = Vec::new();
    let result = service
        .fetch_kis_with_token(environment, key, secret, |token| {
            used.push(token.value);
            let replacement = (used.len() == 1).then(|| first.clone());
            let fingerprint = &fingerprint;
            let service = &service;
            async move {
                if let Some(replacement) = replacement {
                    service
                        .kis_tokens
                        .lock()
                        .await
                        .tokens
                        .insert(fingerprint.clone(), replacement);
                }
                Err(FinanceDataError::KisRead(E::TokenRejected))
            }
        })
        .await;
    assert!(matches!(
        result,
        Err(FinanceDataError::KisRead(E::TokenRejected))
    ));
    assert_eq!(
        used,
        [
            "first-test-kis-access-token",
            "renewed-test-kis-access-token"
        ]
    );
    assert!(service.kis_tokens.lock().await.tokens.is_empty());
}

#[test]
fn token_error_bodies_are_typed_and_never_echo_the_secret() {
    let rejected = match parse_kis_token_response(
        br#"{"error_code":"EGW00123","error_description":"The app key and secret do not match."}"#,
        KisEnvironment::Real,
        "test-app-key",
        "test-app-secret",
    ) {
        Err(error) => error,
        Ok(_) => panic!("KIS error response unexpectedly produced a token"),
    };
    assert!(matches!(
        rejected,
        FinanceDataError::KisCredentialRejected(_)
    ));
    assert!(matches!(
        classify_kis_token_error(
            StatusCode::FORBIDDEN,
            r#"{"error_code":"EGW00133","error_description":"1분당 1회만 발급 가능합니다."}"#
                .as_bytes(),
            "test-app-key",
            "test-app-secret",
        ),
        FinanceDataError::KisRateLimited(_)
    ));
    let redacted = classify_kis_token_error(
        StatusCode::BAD_REQUEST,
        br#"{"error_code":"EGW00123","error_description":"test-app-secret was rejected"}"#,
        "test-app-key",
        "test-app-secret",
    );
    assert!(!redacted.to_string().contains("test-app-secret"));
    assert!(matches!(
        redacted,
        FinanceDataError::KisCredentialRejected(diagnostic)
            if diagnostic.summary() == "EGW00123"
    ));
}

fn prepared_for<'a>(
    manifest: &'a KisManifest,
    operation_id: &str,
    params: &[(&str, &str)],
    profile: Option<&KisAccountProfile>,
) -> PreparedKisRequest<'a> {
    let query = match params {
        [] => tool_query_for(
            manifest.operation(operation_id).unwrap(),
            KisEnvironment::Real,
        ),
        params => KisToolQuery {
            operation_id: operation_id.to_owned(),
            params: params
                .iter()
                .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                .collect(),
        },
    };
    prepare_kis_request(
        manifest,
        &query,
        KisEnvironment::Real,
        profile,
        KisRequestAuthority::AgentRead,
    )
    .unwrap()
}

fn page(body: Value, tr_cont: &str, retrieved_at: &str) -> RawProviderResponse {
    RawProviderResponse {
        bytes: serde_json::to_vec(&body).unwrap(),
        source_url: "https://openapi.koreainvestment.com:9443/uapi/fixture".into(),
        retrieved_at: retrieved_at.into(),
        continuation: Some(tr_cont.into()),
    }
}

type FixtureResult = Result<RawProviderResponse, FinanceDataError>;

/// Serves fixture pages in order and records each request URL and whether
/// it carried `tr_cont: N`.
struct FixturePages {
    pages: std::sync::Mutex<std::collections::VecDeque<FixtureResult>>,
    requests: std::sync::Mutex<Vec<(Url, bool)>>,
}

impl FixturePages {
    fn new(pages: Vec<FixtureResult>) -> Self {
        Self {
            pages: std::sync::Mutex::new(pages.into()),
            requests: std::sync::Mutex::new(Vec::new()),
        }
    }

    async fn collect(
        &self,
        prepared: &PreparedKisRequest<'_>,
    ) -> Result<KisPages, FinanceDataError> {
        collect_kis_pages(prepared, |url, continuing| {
            self.requests.lock().unwrap().push((url, continuing));
            let next = self
                .pages
                .lock()
                .unwrap()
                .pop_front()
                .expect("the loop requested more pages than the fixture has");
            async move { next }
        })
        .await
    }

    fn query(&self, index: usize, wire_name: &str) -> Option<String> {
        self.requests.lock().unwrap()[index]
            .0
            .query_pairs()
            .find(|(key, _)| key == wire_name)
            .map(|(_, value)| value.into_owned())
    }

    fn continuing(&self) -> Vec<bool> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .map(|(_, continuing)| *continuing)
            .collect()
    }
}

fn holiday_page(days: &[&str], fk: &str, tr_cont: &str) -> RawProviderResponse {
    page(
        json!({
            "rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok",
            "ctx_area_fk": fk, "ctx_area_nk": format!("{fk}-nk"),
            "output": days.iter().map(|day| json!({"bass_dt": day, "opnd_yn": "Y"})).collect::<Vec<_>>()
        }),
        tr_cont,
        "2026-11-02T01:15:00.000Z",
    )
}

#[tokio::test(start_paused = true)]
async fn kis_connections_share_separate_demo_and_real_request_clocks() {
    let service = FinanceDataService::new().unwrap();
    let another_turn = service.clone();
    let start = tokio::time::Instant::now();
    service.kis_read_pace.wait(KisEnvironment::Demo).await;
    another_turn.kis_read_pace.wait(KisEnvironment::Real).await;
    assert_eq!(start.elapsed(), Duration::ZERO);
    service.kis_read_pace.wait(KisEnvironment::Real).await;
    assert_eq!(start.elapsed(), Duration::from_millis(500));
    another_turn.kis_read_pace.wait(KisEnvironment::Demo).await;
    assert_eq!(start.elapsed(), Duration::from_secs(1));
    service.kis_read_pace.wait(KisEnvironment::Demo).await;
    assert_eq!(start.elapsed(), Duration::from_secs(2));
}

#[tokio::test]
async fn continuation_follows_cursor_keys_and_merges_rows_in_page_order() {
    let manifest = manifest();
    let prepared = prepared_for(
        &manifest,
        "domestic_stock.chk_holiday",
        &[("bass_dt", "20261102")],
        None,
    );
    let provider = FixturePages::new(vec![
        Ok(holiday_page(&["20261102", "20261103"], "cursor one  ", "M")),
        Ok(holiday_page(&["20261104"], "", "D")),
    ]);
    let pages = provider.collect(&prepared).await.unwrap();
    assert_eq!(pages.stop, KisPageStop::Complete);
    assert_eq!(provider.continuing(), vec![false, true]);
    assert_eq!(provider.query(0, "CTX_AREA_FK").as_deref(), Some(""));
    assert_eq!(
        provider.query(1, "CTX_AREA_FK").as_deref(),
        Some("cursor one  ")
    );
    assert_eq!(
        provider.query(1, "CTX_AREA_NK").as_deref(),
        Some("cursor one  -nk")
    );
    assert_eq!(provider.query(1, "BASS_DT").as_deref(), Some("20261102"));

    let result = normalize_kis_market_response(&prepared, &pages, None).unwrap();
    let days = result["data"]["response"]["output"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["bass_dt"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(days, ["20261102", "20261103", "20261104"]);
    // Cursors are transport state, not data.
    assert!(result["data"]["response"].get("ctx_area_fk").is_none());
    assert_eq!(
        result["page"],
        json!({"returned": 3, "available": 3, "truncated": false, "provider_pages": 2,
               "page_limit": MAX_KIS_PAGES, "stop_reason": "complete"})
    );
    assert_eq!(
        result["provenance"]["retrieved_at"],
        "2026-11-02T01:15:00.000Z"
    );
    assert_eq!(result["provenance"]["timezone"], "Asia/Seoul");
    assert_eq!(result["provenance"]["session_at_retrieval"], "regular");
    assert_eq!(
        result["provenance"]["retrieved_at_local"],
        "2026-11-02T10:15:00.000+09:00"
    );
}

#[tokio::test]
async fn continuation_stops_at_the_page_cap_and_reports_truncation() {
    let manifest = manifest();
    let prepared = prepared_for(
        &manifest,
        "domestic_stock.chk_holiday",
        &[("bass_dt", "20261102")],
        None,
    );
    let days = (0..MAX_KIS_PAGES + 2)
        .map(|index| format!("202611{:02}", index + 1))
        .collect::<Vec<_>>();
    let provider = FixturePages::new(
        days.iter()
            .map(|day| Ok(holiday_page(&[day.as_str()], day, "M")))
            .collect(),
    );
    let pages = provider.collect(&prepared).await.unwrap();
    assert_eq!(pages.stop, KisPageStop::PageCap);
    assert_eq!(pages.pages.len(), MAX_KIS_PAGES);
    assert_eq!(provider.continuing().len(), MAX_KIS_PAGES);
    let result = normalize_kis_market_response(&prepared, &pages, None).unwrap();
    assert_eq!(result["page"]["truncated"], true);
    assert_eq!(result["page"]["returned"], MAX_KIS_PAGES);
    assert_eq!(result["page"]["stop_reason"], "page_cap");
    assert_eq!(result["warnings"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn continuation_stops_honestly_without_a_cursor_on_a_repeat_or_a_failed_page() {
    let manifest = manifest();

    // CTS is not echoed in the response: no next request is possible.
    let loans = prepared_for(
        &manifest,
        "domestic_stock.daily_loan_trans",
        &[("mrkt_div_cls_code", "1"), ("mksc_shrn_iscd", "005930")],
        None,
    );
    let provider = FixturePages::new(vec![Ok(page(
        json!({"rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok",
               "output1": [{"bsop_date": "20261030", "rmnd_stcn": "100"}]}),
        "M",
        "2026-11-02T01:15:00.000Z",
    ))]);
    let pages = provider.collect(&loans).await.unwrap();
    assert_eq!(pages.stop, KisPageStop::MissingCursor);
    assert_eq!(provider.continuing(), vec![false]);
    let result = normalize_kis_market_response(&loans, &pages, None).unwrap();
    assert_eq!(result["page"]["truncated"], true);

    // Header-only continuation repeats the query with tr_cont N; an
    // identical page stops the loop instead of duplicating rows.
    let ranking = prepared_for(&manifest, "domestic_stock.volume_rank", &[], None);
    let ranked = page(
        json!({"rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok",
               "output": [{"mksc_shrn_iscd": "005930", "data_rank": "1"}]}),
        "M",
        "2026-11-02T01:15:00.000Z",
    );
    let provider = FixturePages::new(vec![Ok(ranked.clone()), Ok(ranked)]);
    let pages = provider.collect(&ranking).await.unwrap();
    assert_eq!(pages.stop, KisPageStop::RepeatedPage);
    assert_eq!(pages.pages.len(), 1);
    assert_eq!(provider.continuing(), vec![false, true]);
    let requests = provider.requests.lock().unwrap().clone();
    assert_eq!(requests[0].0, requests[1].0);

    // A rate-limited later page keeps the earlier rows; a credential echo
    // (rejected inside fetch) still fails the whole read.
    let holidays = prepared_for(
        &manifest,
        "domestic_stock.chk_holiday",
        &[("bass_dt", "20261102")],
        None,
    );
    let provider = FixturePages::new(vec![
        Ok(holiday_page(&["20261102"], "next", "M")),
        Ok(page(
            json!({"rt_cd": "1", "msg_cd": "EGW00201", "msg1": "초당 거래건수를 초과하였습니다."}),
            "D",
            "2026-11-02T01:15:01.000Z",
        )),
    ]);
    let pages = provider.collect(&holidays).await.unwrap();
    assert_eq!(pages.stop, KisPageStop::LaterPageFailed);
    assert_eq!(pages.pages.len(), 1);
    let provider = FixturePages::new(vec![
        Ok(holiday_page(&["20261102"], "next", "M")),
        Err(FinanceDataError::InvalidResponse),
    ]);
    assert!(matches!(
        provider.collect(&holidays).await,
        Err(FinanceDataError::InvalidResponse)
    ));
}

#[tokio::test]
async fn multi_page_account_reads_keep_every_result_row() {
    let manifest = manifest();
    let profile = account_only_profile();
    let prepared = prepared_for(
        &manifest,
        "domestic_stock.inquire_balance",
        &[],
        Some(&profile),
    );
    let balance = |symbol: &str, cursor: &str| {
        json!({"rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok",
               // Real cursors can embed the account number; they never reach the result.
               "ctx_area_fk100": cursor, "ctx_area_nk100": cursor,
               "output1": [{"pdno": symbol, "prdt_name": "종목", "hldg_qty": "1",
                            "pchs_avg_pric": "100", "evlu_amt": "100"}],
               "output2": [{"tot_evlu_amt": "200"}]})
    };
    let provider = FixturePages::new(vec![
        Ok(page(
            balance("005930", "12345678^01^005930"),
            "M",
            "2026-11-02T01:15:00.000Z",
        )),
        Ok(page(balance("000660", ""), "E", "2026-11-02T01:15:01.000Z")),
    ]);
    let pages = provider.collect(&prepared).await.unwrap();
    assert_eq!(
        provider.query(1, "CTX_AREA_FK100").as_deref(),
        Some("12345678^01^005930")
    );
    let result = normalize_kis_account_response(&prepared, &pages, Some(&profile)).unwrap();
    assert!(!serde_json::to_string(&result).unwrap().contains("12345678"));
    assert_eq!(
        result["provenance"]["last_page_retrieved_at"],
        "2026-11-02T01:15:01.000Z"
    );
    assert_eq!(
        result["data"]["response"]["output1"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["pdno"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["005930", "000660"]
    );
    // The account summary repeats on every page; it is one summary, not two.
    assert_eq!(
        result["data"]["response"]["output2"],
        json!([{"tot_evlu_amt": "200"}])
    );
}

#[tokio::test]
async fn continuation_keeps_a_per_request_summary_object_once() {
    let manifest = manifest();
    let prepared = prepared_for(
        &manifest,
        "domestic_stock.inquire_daily_indexchartprice",
        &[
            ("fid_cond_mrkt_div_code", "U"),
            ("fid_input_iscd", "0001"),
            ("fid_input_date_1", "20261001"),
            ("fid_input_date_2", "20261030"),
            ("fid_period_div_code", "D"),
        ],
        None,
    );
    let chart = |days: &[&str], index_close: &str| {
        json!({"rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok",
               "output1": {"hts_kor_isnm": "종합", "bstp_nmix_prpr": index_close},
               "output2": days.iter().map(|day| json!({"stck_bsop_date": day, "bstp_nmix_prpr": "2500.00"})).collect::<Vec<_>>()})
    };
    let provider = FixturePages::new(vec![
        Ok(page(
            chart(&["20261030", "20261029"], "2510.00"),
            "M",
            "2026-11-02T01:15:00.000Z",
        )),
        // A later page may restate the summary; the first page's stays.
        Ok(page(
            chart(&["20261028"], "2511.00"),
            "D",
            "2026-11-02T01:15:01.000Z",
        )),
    ]);
    let pages = provider.collect(&prepared).await.unwrap();
    assert_eq!(pages.pages.len(), 2);
    let result = normalize_kis_market_response(&prepared, &pages, None).unwrap();
    let response = &result["data"]["response"];
    assert_eq!(
        response["output1"],
        json!({"hts_kor_isnm": "종합", "bstp_nmix_prpr": "2510.00"})
    );
    assert_eq!(
        response["output2"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["stck_bsop_date"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["20261030", "20261029", "20261028"]
    );
}

#[test]
fn domestic_equity_prices_state_krw_and_other_kis_results_do_not() {
    let manifest = manifest();
    let normalize = |operation: &str, params: &[(&str, &str)], body: Value| {
        let prepared = prepared_for(&manifest, operation, params, None);
        let raw = raw_response(&prepared, &serde_json::to_vec(&body).unwrap());
        normalize_kis_market_response(&prepared, &one_page(raw), None).unwrap()
    };
    let ok =
        |output: Value| json!({"rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok", "output": output});

    let price = normalize(
        "domestic_stock.inquire_price",
        &[
            ("fid_cond_mrkt_div_code", "J"),
            ("fid_input_iscd", "005290"),
        ],
        ok(json!({"stck_prpr": "35700"})),
    );
    assert_eq!(price["data"]["currency"], "KRW");
    assert_eq!(price["data"]["response"]["output"]["stck_prpr"], "35700");
    assert!(price["data"]["response"].get("currency").is_none());

    let chart = normalize(
        "domestic_stock.inquire_daily_itemchartprice",
        &[
            ("fid_cond_mrkt_div_code", "J"),
            ("fid_input_iscd", "005290"),
            ("fid_input_date_1", "20261201"),
            ("fid_input_date_2", "20261209"),
            ("fid_period_div_code", "D"),
            ("fid_org_adj_prc", "0"),
        ],
        json!({
            "rt_cd": "0", "msg_cd": "MCA00000", "msg1": "ok",
            "output1": {"stck_prpr": "35700"},
            "output2": [{"stck_bsop_date": "20261209", "stck_clpr": "35700"}]
        }),
    );
    assert_eq!(chart["data"]["currency"], "KRW");
    assert_eq!(
        chart["data"]["response"]["output2"][0]["stck_clpr"],
        "35700"
    );
    assert!(chart["data"]["response"].get("currency").is_none());

    let daily = normalize(
        "domestic_stock.inquire_daily_price",
        &[
            ("fid_cond_mrkt_div_code", "J"),
            ("fid_input_iscd", "005290"),
            ("fid_period_div_code", "D"),
            ("fid_org_adj_prc", "0"),
        ],
        ok(json!([{"stck_bsop_date": "20261209", "stck_clpr": "35700"}])),
    );
    assert_eq!(daily["data"]["currency"], "KRW");
    assert!(daily["data"]["response"].get("currency").is_none());

    let overseas = normalize(
        "overseas_stock.price_detail",
        &[("auth", "X"), ("excd", "NAS"), ("symb", "AAPL")],
        ok(json!({"last": "180.5", "curr": "USD"})),
    );
    assert!(overseas["data"].get("currency").is_none());
    assert_eq!(overseas["data"]["response"]["output"]["curr"], "USD");

    let index = normalize(
        "domestic_stock.inquire_index_price",
        &[("fid_cond_mrkt_div_code", "U"), ("fid_input_iscd", "1001")],
        ok(json!({"bstp_nmix_prpr": "2500.00"})),
    );
    assert!(index["data"].get("currency").is_none());
    assert_eq!(
        index["data"]["response"]["output"]["bstp_nmix_prpr"],
        "2500.00"
    );
}

#[test]
fn krx_sessions_follow_seoul_trading_day_hours() {
    let at = |text: &str| chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap();
    // 2026-11-02 is a Monday; 2026-11-07 a Saturday; 2026-10-09 a KRX holiday (Hangeul Day).
    for (time, session) in [
        ("2026-11-02 07:59", "closed"),
        ("2026-11-02 08:00", "pre_market"),
        ("2026-11-02 08:59", "pre_market"),
        ("2026-11-02 09:00", "regular"),
        ("2026-11-02 15:29", "regular"),
        ("2026-11-02 15:30", "after_hours"),
        ("2026-11-02 17:59", "after_hours"),
        ("2026-11-02 18:00", "closed"),
        ("2026-11-07 10:00", "closed"),
        ("2026-10-09 10:00", "closed"),
    ] {
        assert_eq!(krx_equity_session(at(time)), session, "{time}");
    }
    // UTC retrieval converts to Seoul before labeling.
    let domestic = kis_market_time("domestic_stock", "2026-11-02T06:45:00Z");
    assert_eq!(domestic["session_at_retrieval"], "after_hours");
    assert_eq!(domestic["timezone"], "Asia/Seoul");
    let overseas = kis_market_time("overseas_stock", "2026-11-02T06:45:00Z");
    assert!(overseas["session_at_retrieval"].is_null());
    assert_eq!(overseas["timezone"], "Asia/Seoul");
}
