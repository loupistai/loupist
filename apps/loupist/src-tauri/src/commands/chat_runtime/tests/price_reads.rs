use super::*;
use crate::{
    agent_harness::interface::InterfaceLocale,
    broker::{ToolExecutor as _, ToolMethod, ToolPolicy},
    chat::surface::ChatSurface,
    commands::assets::{replay_current, with_assets},
    finance_data::KRX_SOURCE_ID,
    knowledge::assets::saved_read,
};
use serde_json::Value;

fn cache_krx(
    executor: &AppToolExecutor,
    policy: &ToolPolicy,
    request: &Value,
    bars: Value,
) -> crate::datasets::DatasetRef {
    let key = executor.persistent_request_key(policy, ToolMethod::KrxDailyQuote, request, None);
    executor
        .state
        .store
        .dataset_put(
            &policy.loupist_id,
            &key,
            &json!({"source_id": KRX_SOURCE_ID, "data": {"bars": bars}}),
            json!({"request": request, "fetched_at": chrono::Utc::now().to_rfc3339()}),
        )
        .unwrap()
}

async fn read_krx(executor: &AppToolExecutor, policy: &ToolPolicy, mut request: Value) -> Value {
    request["max_age"] = json!(30);
    let result = executor
        .execute(policy, ToolMethod::KrxDailyQuote, request)
        .await
        .unwrap();
    assert_eq!(result["reused"], true);
    result
}

#[tokio::test(start_paused = true)]
async fn following_and_saving_a_price_in_one_reply() {
    for with_history in [false, true] {
        assert_follow_and_price_save(with_history, false, CompetingWrite::None).await;
    }
}

#[tokio::test(start_paused = true)]
async fn pending_follow_and_price_save_survive_a_replaced_dataset_revision() {
    for with_history in [false, true] {
        assert_follow_and_price_save(with_history, true, CompetingWrite::None).await;
    }
}

#[tokio::test(start_paused = true)]
async fn pending_price_save_names_the_read_it_could_not_keep_after_a_follow_conflict() {
    assert_follow_and_price_save(true, true, CompetingWrite::Follow).await;
}

#[tokio::test(start_paused = true)]
async fn writes_revalidate_delivered_basis_for_the_price_read_generation() {
    assert_follow_and_price_save(false, true, CompetingWrite::Price).await;
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CompetingWrite {
    None,
    Follow,
    Price,
}

struct PriceReadFixture {
    _root: tempfile::TempDir,
    chat: crate::domain::ChatSession,
    executor: AppToolExecutor,
    policy: ToolPolicy,
}

fn price_read_fixture(locale: Option<InterfaceLocale>) -> PriceReadFixture {
    use crate::commands::tests::{profile, seed_profile};

    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(root.path().join("app"));
    let profile = profile("price-follow", &root.path().join("workspace"), 1);
    let loupist = profile.id.as_str();
    seed_profile(&state.store, &profile);
    let chat = crate::chat::home::ensure_home_thread(&state, loupist).unwrap();
    // The cached provider reads and replay need an executable binding.
    // Seed only its readiness projection in the test catalog.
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
            loupist_id: loupist.into(),
            entry_id: KRX_SOURCE_ID.into(),
            enabled: true,
            granted_permissions: vec!["execute".into()],
            config: Default::default(),
            updated_at_ms: now_ms(),
        })
        .unwrap();
    let mut capture = ToolCapture::default();
    capture.surface = Some(ChatSurface::Bot);
    capture.interface_locale = locale;
    let executor = AppToolExecutor {
        state: state.clone(),
        capture: Arc::new(capture),
        loupist_id: loupist.into(),
        capability_ids: crate::commands::capture_chat_connector_authority(&state, loupist)
            .unwrap()
            .capability_ids
            .into_iter()
            .collect(),
    };
    assert!(executor.capability_ids.contains(KRX_SOURCE_ID));
    let policy = ToolPolicy {
        loupist_id: loupist.into(),
        session_id: chat.id.clone(),
        use_memory: true,
        propose_memory_updates: true,
        memory_proposal_budget: 4,
        as_of: None,
        display_currency: None,
    };
    PriceReadFixture {
        _root: root,
        chat,
        executor,
        policy,
    }
}

#[tokio::test(start_paused = true)]
async fn completion_summarizes_an_empty_price_only_reply_in_both_locales() {
    assert_price_completion(
        false,
        InterfaceLocale::English,
        "Updated price tracking for Birch.",
    )
    .await;
    assert_price_completion(
        false,
        InterfaceLocale::Korean,
        "Birch 시세 조회 설정을 저장했습니다.",
    )
    .await;
}

#[tokio::test(start_paused = true)]
async fn completion_summarizes_following_alder_and_saving_birch_price() {
    assert_price_completion(
        true,
        InterfaceLocale::English,
        "Following Alder. Updated price tracking for Birch.",
    )
    .await;
}

async fn assert_price_completion(follow_alder: bool, locale: InterfaceLocale, summary: &str) {
    let PriceReadFixture {
        _root,
        chat,
        executor,
        policy,
    } = price_read_fixture(Some(locale));
    let state = &executor.state;
    let owner = &policy.loupist_id;
    let birch = state
        .store
        .asset_follow_name(
            owner,
            "Birch",
            Some(serde_json::from_value(json!({"ticker": "990184"})).unwrap()),
            crate::commands::assets::wire::AssetReferenceOrigin::User,
            now_ms(),
        )
        .unwrap();
    let alder = if follow_alder {
        let staged = executor
            .execute(
                &policy,
                ToolMethod::LoupistSetup,
                json!({"follow": [{"name": "Alder"}]}),
            )
            .await
            .unwrap();
        Some(staged["follow"][0]["assetId"].as_str().unwrap().to_owned())
    } else {
        None
    };
    let request =
        json!({"symbol":"990184","market":"kospi","start":"2026-03-03","end":"2026-03-04"});
    cache_krx(
        &executor,
        &policy,
        &request,
        json!([{"close":"73400","date":"2026-03-03","currency":"KRW"}]),
    );
    let quote = read_krx(&executor, &policy, request).await;
    executor
        .execute(
            &policy,
            ToolMethod::PriceReadSave,
            json!({
                "assetId": birch.asset_id,
                "citation_url": quote["citation_url"],
                "fields": {"rows":"/data/bars","value":"/close","date":"/date","currency":"/currency"},
            }),
        )
        .await
        .unwrap();

    let message =
        super::pending_memory::commit_test_reply(state, &chat, &executor.capture, "", None::<fn()>)
            .await;
    assert!(message.host_composed);
    assert_eq!(message.content, summary);
    let update = message.memory_update.unwrap();
    assert_eq!(update.status, crate::domain::MemoryUpdateStatus::Applied);
    assert_eq!(update.setup.len(), usize::from(follow_alder));
    assert_eq!(update.changes.len(), 1);
    assert_eq!(update.changes[0].record_id, birch.asset_id);
    if let Some(alder) = alder {
        let followed = state.store.asset_by_id(owner, &alder).unwrap().unwrap();
        assert!(followed.followed_at_ms.is_some());
    }
    with_assets(state, owner, false, |tx| {
        let price = saved_read::load(tx, owner, &birch.asset_id)?
            .unwrap()
            .price
            .unwrap();
        assert_eq!(price.value, 73_400.0);
        Ok(())
    })
    .unwrap();
}

async fn assert_follow_and_price_save(with_history: bool, wait: bool, conflict: CompetingWrite) {
    let PriceReadFixture {
        _root,
        chat,
        executor,
        policy,
    } = price_read_fixture(None);
    let state = &executor.state;
    let loupist = policy.loupist_id.as_str();
    let asset_id = if conflict == CompetingWrite::Price {
        state
            .store
            .asset_follow_name(
                loupist,
                "Noeul Paper",
                Some(serde_json::from_value(json!({"ticker":"990184"})).unwrap()),
                crate::commands::assets::wire::AssetReferenceOrigin::Agent,
                now_ms(),
            )
            .unwrap()
            .asset_id
    } else {
        let followed = executor
            .execute(
                &policy,
                ToolMethod::LoupistSetup,
                json!({"follow":[{"name":"Noeul Paper","reference":{"ticker":"990184"}}]}),
            )
            .await
            .unwrap();
        let id = followed["follow"][0]["assetId"].as_str().unwrap();
        assert!(state.store.asset_by_id(loupist, id).unwrap().is_none());
        id.to_owned()
    };
    let asset_id = asset_id.as_str();

    let quote_request =
        json!({"symbol":"990184","market":"kospi","start":"2026-03-03","end":"2026-03-04"});
    let history_request =
        json!({"symbol":"990184","market":"kospi","start":"2026-02-03","end":"2026-03-03"});
    let quote_ref = cache_krx(
        &executor,
        &policy,
        &quote_request,
        json!([{"close":"73400","date":"2026-03-03","currency":"KRW"}]),
    );
    let history_ref = cache_krx(
        &executor,
        &policy,
        &history_request,
        json!([{"close":"73100","date":"2026-03-02","currency":"KRW"}]),
    );
    let quote = read_krx(&executor, &policy, quote_request.clone()).await;
    let history = read_krx(&executor, &policy, history_request.clone()).await;
    let fields =
        json!({"rows":"/data/bars","value":"/close","date":"/date","currency":"/currency"});
    let mut params =
        json!({"assetId":asset_id,"citation_url":quote["citation_url"],"fields":fields});
    if with_history {
        params["history"] = json!({
            "citation_url":history["citation_url"],"fields":fields,
            "rolling":{"fromArg":"start","toArg":"end","days":28},
        });
    }
    let staged = executor
        .execute(&policy, ToolMethod::PriceReadSave, params)
        .await
        .unwrap();
    assert_eq!(staged["price"]["value"], 73400.0);
    if conflict == CompetingWrite::Follow {
        executor.execute(&policy, ToolMethod::NoteSave, json!({
            "workingNote": {"title":"Price context","markdown":"The close came from a daily quote.","changeSummary":"Kept the price context"}
        })).await.unwrap();
    }

    let message = super::pending_memory::commit_test_reply(
        state,
        &chat,
        &executor.capture,
        "I followed Noeul Paper and saved its price read.",
        wait.then_some(|| {
            if conflict == CompetingWrite::Follow {
                let competing = state
                    .store
                    .asset_follow_name(
                        loupist,
                        "Noeul Paper",
                        Some(serde_json::from_value(json!({"ticker":"990184"})).unwrap()),
                        crate::commands::assets::wire::AssetReferenceOrigin::Agent,
                        now_ms(),
                    )
                    .unwrap();
                assert_ne!(competing.asset_id, asset_id);
                let context =
                    crate::agent_harness::followed_context_for(state, loupist, None).unwrap();
                assert_eq!(context["assets"][0]["price_read"], "none");
            }
            if conflict == CompetingWrite::Price {
                let (asset, mut other) =
                    executor.capture.staged_price_reads.try_lock().unwrap()[0].clone();
                other.price.value = 75_600.0;
                with_assets(state, loupist, true, |tx| {
                    crate::knowledge::assets::ensure_asset_page(tx, loupist, &asset, now_ms())?;
                    saved_read::save(tx, loupist, &other)?;
                    Ok(())
                })
                .unwrap();
            }
            // Replacing the retained revisions is stronger than aging their cache entries.
            for (request, old) in [
                (&quote_request, &quote_ref),
                (&history_request, &history_ref),
            ] {
                cache_krx(&executor, &policy, request, json!([]));
                assert!(state
                    .store
                    .dataset(loupist, &old.dataset_id, old.revision)
                    .is_err());
            }
        }),
    )
    .await;
    let update = message.memory_update.as_ref().unwrap();
    assert_eq!(update.skip_reason, None);
    if conflict == CompetingWrite::Follow {
        let discarded = update.discarded_memory_items.as_ref().unwrap();
        assert_eq!(discarded.len(), 2);
        assert!(discarded.iter().any(|item| item.kind
            == crate::domain::DiscardedMemoryKind::Watchlist
            && item.reason == Some(crate::domain::MemorySaveSkipReason::Conflict)));
        assert!(discarded.iter().any(|item| item.kind
            == crate::domain::DiscardedMemoryKind::PriceRead
            && item.title == "Noeul Paper"));
        assert_eq!(update.status, crate::domain::MemoryUpdateStatus::Applied);
        assert_eq!(update.changes.len(), 1);
        assert_eq!(update.changes[0].title, "Price context");
        assert!(state
            .store
            .asset_by_id(loupist, asset_id)
            .unwrap()
            .is_none());
        with_assets(state, loupist, false, |tx| {
            assert!(saved_read::load(tx, loupist, asset_id)?.is_none());
            assert!(crate::knowledge::assets::list_pages(tx, loupist)?.is_empty());
            Ok(())
        })
        .unwrap();
        return;
    }

    if conflict == CompetingWrite::Price {
        let refused = update.discarded_memory_items.as_ref().unwrap();
        assert_eq!(refused.len(), 1);
        assert_eq!(
            refused[0].kind,
            crate::domain::DiscardedMemoryKind::PriceRead
        );
        assert_eq!(
            refused[0].reason,
            Some(crate::domain::MemorySaveSkipReason::Conflict)
        );
        assert!(update.changes.is_empty());
        with_assets(state, loupist, false, |tx| {
            assert_eq!(
                saved_read::load(tx, loupist, asset_id)?
                    .unwrap()
                    .price
                    .unwrap()
                    .value,
                75_600.0
            );
            Ok(())
        })
        .unwrap();
        return;
    }
    let asset = state.store.asset_by_id(loupist, asset_id).unwrap().unwrap();
    assert_eq!(asset.name, "Noeul Paper");
    assert_eq!(
        asset.reference.unwrap().fields.ticker.as_deref(),
        Some("990184")
    );
    assert!(asset.followed_at_ms.is_some());
    assert_eq!(update.setup.len(), 1);
    with_assets(state, loupist, false, |tx| {
        let stored =
            saved_read::load(tx, loupist, asset_id)?.expect("the acknowledged read must commit");
        let price = stored.price.unwrap();
        assert_eq!(price.value, 73400.0);
        assert_eq!(price.date, "2026-03-03");
        assert_eq!(price.currency.as_deref(), Some("KRW"));
        assert_eq!(stored.read.history.is_some(), with_history);
        let points = saved_read::points(tx, loupist, asset_id)?;
        assert_eq!(points.len(), if with_history { 2 } else { 1 });
        assert_eq!(points.last().unwrap().value, 73400.0);
        Ok(())
    })
    .unwrap();
    assert_eq!(update.status, crate::domain::MemoryUpdateStatus::Applied);
    assert!(update.discarded_memory_items.is_none());
    assert_eq!(update.changes.len(), 1);
    assert_eq!(update.changes[0].kind, "PriceRead");
    assert_eq!(update.changes[0].operation, "create");
    assert_eq!(update.changes[0].record_id, asset_id);
    assert_eq!(update.changes[0].title, "Noeul Paper");

    let context = crate::agent_harness::followed_context_for(state, loupist, None).unwrap();
    assert!(context["assets"][0].get("price_read").is_none());
    cache_krx(
        &executor,
        &policy,
        &quote_request,
        json!([{"close":"73900","date":"2026-03-04","currency":"KRW"}]),
    );
    replay_current(state, loupist, asset_id, Some(30))
        .await
        .unwrap();
    with_assets(state, loupist, false, |tx| {
        let points = saved_read::points(tx, loupist, asset_id)?;
        let latest = points.last().unwrap();
        assert_eq!(latest.date, "2026-03-04");
        assert_eq!(latest.value, 73900.0);
        Ok(())
    })
    .unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_saved_read_without_a_currency_takes_its_listings_on_the_next_repeat() {
    use crate::commands::assets::wire::{
        AssetQuoteKind, AssetStoredPrice, CurrencySource, PriceFields, PriceReadState,
        SavedPriceRead, SavedReadCall,
    };
    use crate::commands::tests::{profile, seed_profile};

    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(root.path().join("app"));
    let profile = profile("price-currency", &root.path().join("workspace"), 1);
    let loupist = profile.id.as_str();
    seed_profile(&state.store, &profile);
    let chat = crate::chat::home::ensure_home_thread(&state, loupist).unwrap();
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
            loupist_id: loupist.into(),
            entry_id: KRX_SOURCE_ID.into(),
            enabled: true,
            granted_permissions: vec!["execute".into()],
            config: Default::default(),
            updated_at_ms: now_ms(),
        })
        .unwrap();
    let executor = AppToolExecutor {
        state: state.clone(),
        capture: Arc::new(ToolCapture::default()),
        loupist_id: loupist.into(),
        capability_ids: crate::commands::capture_chat_connector_authority(&state, loupist)
            .unwrap()
            .capability_ids
            .into_iter()
            .collect(),
    };
    let policy = ToolPolicy {
        loupist_id: loupist.into(),
        session_id: chat.id.clone(),
        use_memory: true,
        propose_memory_updates: true,
        memory_proposal_budget: 1,
        as_of: None,
        display_currency: None,
    };
    // A Korean listing, and a saved read whose rows state no currency.
    let asset = state
        .store
        .seed_followed_listing(loupist, "005930", "KS", Some("Samsung Electronics"))
        .unwrap();
    let request =
        json!({"symbol":"005930","market":"kospi","start":"2026-03-03","end":"2026-03-04"});
    let dataset = cache_krx(
        &executor,
        &policy,
        &request,
        json!([{"close":"73400","date":"2026-03-03"}]),
    );
    let read = saved_read::StagedPriceRead {
        exchange: None,
        ack_ref: None,
        expected: None,
        expected_follow: None,
        needs_follow: false,
        history_dataset: None,
        asset_id: asset.asset_id.clone(),
        read: SavedPriceRead {
            state: PriceReadState::Ready,
            current: SavedReadCall {
                tool: "krx_daily_quote".into(),
                server: None,
                arguments: request.clone(),
                fields: PriceFields {
                    value: "/close".into(),
                    date: "/date".into(),
                    currency: None,
                    rows: Some("/data/bars".into()),
                },
                rolling: None,
            },
            history: None,
            quoted_currency: None,
        },
        // Saved before the host completed currencies: none, and no source.
        price: AssetStoredPrice {
            kind: Some(AssetQuoteKind::Close),
            value: 73400.0,
            date: "2026-03-03".into(),
            currency: None,
            currency_source: CurrencySource::None,
            provider: "KRX".into(),
            source_url: None,
            dataset,
        },
        history: Vec::new(),
    };
    with_assets(&state, loupist, true, |tx| {
        crate::knowledge::assets::ensure_asset_page(tx, loupist, &asset, 1)?;
        saved_read::save(tx, loupist, &read)
    })
    .unwrap();
    cache_krx(
        &executor,
        &policy,
        &request,
        json!([{"close":"73900","date":"2026-03-04"}]),
    );
    replay_current(&state, loupist, &asset.asset_id, Some(30))
        .await
        .unwrap();
    with_assets(&state, loupist, false, |tx| {
        let price = saved_read::load(tx, loupist, &asset.asset_id)?
            .unwrap()
            .price
            .unwrap();
        assert_eq!(price.value, 73900.0);
        assert_eq!(price.currency.as_deref(), Some("KRW"));
        assert_eq!(price.currency_source, CurrencySource::Listing);
        Ok(())
    })
    .unwrap();
}
