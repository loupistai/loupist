use serde_json::json;
use tauri::Manager;

use super::*;

const A: &str = "loupist-a";
const B: &str = "loupist-b";

#[tokio::test]
async fn a_bare_offline_alias_and_ticker_reopen_the_same_renamed_listing_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let app_dir = root.path().join("catalog");
    let open = || {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(AppState::for_persistent_test(app_dir.clone()));
        app
    };
    let request = |name: &str, reference| AssetFollowNameRequest {
        loupist_id: A.into(),
        name: name.into(),
        reference,
        stored_only: Some(true),
    };
    let initial = {
        let state = AppState::for_persistent_test(app_dir.clone());
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(A, &root.path().join(A), 1),
        );
        let old = state
            .store
            .asset_follow_name(
                A,
                "삼전",
                Some(AssetReferenceFields {
                    ticker: Some("005930".into()),
                    exchange: Some("KP".into()),
                    ..Default::default()
                }),
                AssetReferenceOrigin::User,
                2,
            )
            .unwrap();
        assert!(old.reference.as_ref().unwrap().aliases.is_empty());
        assert!(state.store.resolve_asset_name(A, &old, "삼성전자").unwrap());
        old
    };
    let app = open();
    for name in ["삼전", "삼성전자", "005930"] {
        let found = asset_follow_name(app.state(), request(name, None)).unwrap();
        assert_eq!(
            (
                found.asset_id.as_str(),
                found.followed_at_ms,
                found.name.as_str()
            ),
            (
                initial.asset_id.as_str(),
                initial.followed_at_ms,
                "삼성전자"
            )
        );
    }
    assert_eq!(
        assets_list(
            app.state(),
            AssetsListRequest {
                loupist_id: A.into()
            }
        )
        .unwrap()
        .len(),
        1
    );
}

/// A stored price for this Loupist's page of the asset, as a finished replay leaves it.
fn store_price(state: &AppState, loupist: &str, asset: &AssetRow) {
    with_assets(state, loupist, true, |tx| {
        assets::ensure_asset_page(tx, loupist, asset, now_ms())?;
        saved_read::save(
            tx,
            loupist,
            &saved_read::StagedPriceRead {
                exchange: None,
                ack_ref: None,
                expected: None,
                expected_follow: None,
                needs_follow: false,
                history_dataset: None,
                asset_id: asset.asset_id.clone(),
                read: serde_json::from_value(json!({
                    "state":"ready",
                    "current":{
                        "tool":"quote",
                        "arguments":{"symbol":"NVDA"},
                        "fields":{"value":"/value","date":"/date","currency":"/currency"}
                    }
                }))?,
                price: serde_json::from_value(json!({
                    "value":159.0,
                    "date":"2026-11-18",
                    "currency":"USD",
                    "provider":"Yahoo Finance",
                    "dataset":{"dataset_id":"fixture","revision":1,"digest":"fixture"}
                }))?,
                history: Vec::new(),
            },
        )
    })
    .unwrap();
}

#[tokio::test]
async fn following_commands_and_bot_tiles_act_on_the_requesting_loupist_alone() {
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_test(root.path().join("app"));
    for id in [A, B] {
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(id, &root.path().join(id), 1),
        );
    }
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    app.manage(state.clone());
    let request = |loupist: &str| AssetsListRequest {
        loupist_id: loupist.into(),
    };
    let names = |loupist: &str| {
        assets_list(app.state(), request(loupist))
            .unwrap()
            .into_iter()
            .map(|row| row.name)
            .collect::<Vec<_>>()
    };
    let by_id = |loupist: &str, asset: &AssetRow| AssetIdRequest {
        loupist_id: loupist.into(),
        asset_id: asset.asset_id.clone(),
        stored_only: Some(true),
    };
    let page = |loupist: &str, asset: &AssetRow| {
        page_for(
            &state,
            AssetOpenRequest {
                loupist_id: loupist.into(),
                asset_id: Some(asset.asset_id.clone()),
                ticker: None,
                entity_id: None,
                stored_only: Some(true),
                as_of: None,
            },
        )
        .unwrap()
    };

    let nvidia = asset_follow_name(
        app.state(),
        AssetFollowNameRequest {
            loupist_id: A.into(),
            name: "Nvidia".into(),
            reference: None,
            stored_only: Some(true),
        },
    )
    .unwrap();
    assert_eq!(names(A), ["Nvidia"]);
    assert!(names(B).is_empty());
    // B opens the same asset's page unfollowed; its Follow follows it for B.
    assert_eq!(page(B, &nvidia).asset.followed_at_ms, None);
    assert!(page(A, &nvidia).asset.followed_at_ms.is_some());
    asset_follow(app.state(), by_id(B, &nvidia)).unwrap();
    assert_eq!(names(B), ["Nvidia"]);
    store_price(&state, A, &nvidia);
    store_price(&state, B, &nvidia);

    // A stops following: B's follow, page and Bot tiles stay.
    asset_unfollow(app.state(), by_id(A, &nvidia)).unwrap();
    assert!(names(A).is_empty());
    assert_eq!(names(B), ["Nvidia"]);
    assert_eq!(page(A, &nvidia).asset.followed_at_ms, None);
    assert!(watchlist_quotes(app.state(), request(A))
        .unwrap()
        .is_empty());
    let tiles = watchlist_quotes(app.state(), request(B)).unwrap();
    assert_eq!(tiles.len(), 1);
    assert_eq!(tiles[0].asset_id, nvidia.asset_id);
}

#[tokio::test]
async fn watchlist_quotes_recover_krw_for_a_saved_kosdaq_price_without_rewriting_it() {
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_test(root.path().join("app"));
    crate::commands::tests::seed_profile(
        &state.store,
        &crate::commands::tests::profile(A, &root.path().join(A), 1),
    );
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    app.manage(state.clone());
    let asset = asset_follow_name(
        app.state(),
        AssetFollowNameRequest {
            loupist_id: A.into(),
            name: "동진쎄미켐".into(),
            reference: Some(AssetReferenceFields {
                ticker: Some("005290".into()),
                exchange: Some("kosdaq".into()),
                ..Default::default()
            }),
            stored_only: Some(true),
        },
    )
    .unwrap();
    assert_eq!(
        asset.reference.as_ref().unwrap().fields.exchange.as_deref(),
        Some("kosdaq")
    );
    with_assets(&state, A, true, |tx| {
        assets::ensure_asset_page(tx, A, &asset, now_ms())?;
        saved_read::save(
            tx,
            A,
            &saved_read::StagedPriceRead {
                exchange: None,
                ack_ref: None,
                expected: None,
                expected_follow: None,
                needs_follow: false,
                history_dataset: None,
                asset_id: asset.asset_id.clone(),
                read: serde_json::from_value(json!({
                    "state": "ready",
                    "current": {
                        "tool": "kis_read",
                        "arguments": {"symbol": "005290"},
                        "fields": {"value": "/value", "date": "/date", "currency": null}
                    }
                }))?,
                price: serde_json::from_value(json!({
                    "value": 35700.0,
                    "date": "2026-12-09",
                    "currency": null,
                    "currencySource": "none",
                    "provider": "kis",
                    "dataset": {"dataset_id": "fixture", "revision": 1, "digest": "fixture"}
                }))?,
                history: Vec::new(),
            },
        )
    })
    .unwrap();

    let quotes = watchlist_quotes(
        app.state(),
        AssetsListRequest {
            loupist_id: A.into(),
        },
    )
    .unwrap();
    assert_eq!(quotes.len(), 1);
    assert_eq!(quotes[0].asset_id, asset.asset_id);
    assert_eq!(quotes[0].price.currency.as_deref(), Some("KRW"));
    assert_eq!(quotes[0].price.currency_source, CurrencySource::Listing);
    assert_eq!(quotes[0].price.value, 35700.0);

    let page = asset_page_get(
        app.state(),
        AssetOpenRequest {
            loupist_id: A.into(),
            asset_id: Some(asset.asset_id.clone()),
            ticker: None,
            entity_id: None,
            stored_only: Some(true),
            as_of: None,
        },
    )
    .unwrap();
    let page_price = page.current_price.unwrap();
    assert_eq!(page_price.currency.as_deref(), Some("KRW"));
    assert_eq!(page_price.currency_source, CurrencySource::Listing);
    assert_eq!(page_price.value, 35700.0);

    let read = with_assets(&state, A, false, |tx| {
        assets::model_read(tx, A, asset.clone(), None)
    })
    .unwrap();
    assert_eq!(read["currentPrice"]["currency"], json!("KRW"));
    assert_eq!(read["currentPrice"]["currencySource"], json!("listing"));
    assert_eq!(read["currentPrice"]["value"], json!(35700.0));

    let stored = with_assets(&state, A, false, |tx| {
        saved_read::load(tx, A, &asset.asset_id)
    })
    .unwrap()
    .unwrap();
    let saved = stored.price.unwrap();
    assert_eq!(saved.currency, None);
    assert_eq!(saved.currency_source, CurrencySource::None);
}

#[tokio::test]
async fn readers_leave_a_kosdaq_index_level_unitless() {
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_test(root.path().join("app"));
    crate::commands::tests::seed_profile(
        &state.store,
        &crate::commands::tests::profile(A, &root.path().join(A), 1),
    );
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    app.manage(state.clone());
    let asset = asset_follow_name(
        app.state(),
        AssetFollowNameRequest {
            loupist_id: A.into(),
            name: "KOSDAQ".into(),
            reference: Some(AssetReferenceFields {
                ticker: Some("KOSDAQ".into()),
                exchange: Some("kosdaq".into()),
                security_type: Some("Index".into()),
                ..Default::default()
            }),
            stored_only: Some(true),
        },
    )
    .unwrap();
    with_assets(&state, A, true, |tx| {
        assets::ensure_asset_page(tx, A, &asset, now_ms())?;
        saved_read::save(
            tx,
            A,
            &saved_read::StagedPriceRead {
                exchange: None,
                ack_ref: None,
                expected: None,
                expected_follow: None,
                needs_follow: false,
                history_dataset: None,
                asset_id: asset.asset_id.clone(),
                read: serde_json::from_value(json!({
                    "state": "ready",
                    "current": {
                        "tool": "kis_read",
                        "arguments": {"operation_id": "domestic_stock.inquire_index_price"},
                        "fields": {"value": "/value", "date": "/date", "currency": null}
                    }
                }))?,
                price: serde_json::from_value(json!({
                    "value": 850.0,
                    "date": "2026-12-09",
                    "currency": null,
                    "currencySource": "none",
                    "provider": "kis",
                    "dataset": {"dataset_id": "fixture", "revision": 1, "digest": "fixture"}
                }))?,
                history: Vec::new(),
            },
        )
    })
    .unwrap();

    let quotes = watchlist_quotes(
        app.state(),
        AssetsListRequest {
            loupist_id: A.into(),
        },
    )
    .unwrap();
    assert_eq!(quotes.len(), 1);
    assert_eq!(quotes[0].price.value, 850.0);
    assert_eq!(quotes[0].price.currency, None);
    assert_eq!(quotes[0].price.currency_source, CurrencySource::None);

    let page = asset_page_get(
        app.state(),
        AssetOpenRequest {
            loupist_id: A.into(),
            asset_id: Some(asset.asset_id.clone()),
            ticker: None,
            entity_id: None,
            stored_only: Some(true),
            as_of: None,
        },
    )
    .unwrap();
    let page_price = page.current_price.unwrap();
    assert_eq!(page_price.currency, None);
    assert_eq!(page_price.currency_source, CurrencySource::None);

    let read = with_assets(&state, A, false, |tx| {
        assets::model_read(tx, A, asset.clone(), None)
    })
    .unwrap();
    assert!(read["currentPrice"]["currency"].is_null());
    assert_eq!(read["currentPrice"]["currencySource"], json!("none"));
    assert_eq!(read["currentPrice"]["value"], json!(850.0));

    let stored = with_assets(&state, A, false, |tx| {
        saved_read::load(tx, A, &asset.asset_id)
    })
    .unwrap()
    .unwrap();
    let saved = stored.price.unwrap();
    assert_eq!(saved.currency, None);
    assert_eq!(saved.currency_source, CurrencySource::None);
}

#[tokio::test]
async fn stored_only_asset_commands_never_attempt_live_reads() {
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_test(root.path().join("app"));
    crate::commands::tests::seed_profile(
        &state.store,
        &crate::commands::tests::profile(A, &root.path().join(A), 1),
    );
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    app.manage(state.clone());
    let asset = state
        .store
        .seed_followed_listing(A, "AAPL", "US", Some("Apple"))
        .unwrap();
    let page = asset_price_check(
        app.state(),
        serde_json::from_value(json!({
            "loupistId":A,"assetId":asset.asset_id,"storedOnly":true
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert!(page.saved_read.is_none());
    assert!(!page.price_setup_running);

    store_price(&state, A, &asset);
    let request = json!({"loupistId":A,"assetId":asset.asset_id,"storedOnly":true});
    let page = asset_page_get(
        app.state(),
        serde_json::from_value(request.clone()).unwrap(),
    )
    .unwrap();
    assert_eq!(page.saved_read.unwrap().state, PriceReadState::Ready);
    let points = asset_price_series(app.state(), serde_json::from_value(request).unwrap())
        .await
        .unwrap();
    assert_eq!(points.len(), 1);
    assert_eq!(points[0].value, 159.0);
}

#[test]
fn wave0b_unfollow_checks_track_daily_identity_revision_and_partial_outcome() {
    use crate::scheduled_tasks::types::*;
    let root = tempfile::tempdir().unwrap();
    let state = AppState::for_test(root.path().join("app"));
    crate::commands::tests::seed_profile(
        &state.store,
        &crate::commands::tests::profile(A, &root.path().join(A), 1),
    );
    let asset = state
        .store
        .seed_followed_listing(A, "LAMP", "US", Some("Lamppost"))
        .unwrap();
    let other = state
        .store
        .seed_followed_listing(A, "LITE", "US", Some("Lightworks"))
        .unwrap();
    let create = |id, preset, ids: &[&str]| {
        state
            .store
            .scheduled_task_create_definition(
                A,
                id,
                TaskDraft {
                    title: id.into(),
                    prompt: "Update recorded facts".into(),
                    schedule: Schedule::Weekly {
                        days: vec![1, 2, 3, 4, 5],
                        hour: 6,
                        minute: 30,
                        timezone: "UTC".into(),
                    },
                    target: TaskTarget::NewChat,
                    model_profile_id: String::new(),
                    thinking_level: String::new(),
                    run_options: Default::default(),
                    use_memory: true,
                    update_memory: true,
                    status: TaskStatus::Active,
                },
                TaskKind::Learning,
                TaskDefinition {
                    program: Some(LearningProgram {
                        depth: LearningDepth::Light,
                        scope: LearningScope {
                            connections: LearningConnections::All(
                                AllLearningConnections::AllEnabled,
                            ),
                            web: true,
                        },
                        keeps: LearningKeeps {
                            sources: true,
                            lens: true,
                            asset_reads: false,
                        },
                        preset: None,
                    }),
                    watch: TaskWatch {
                        preset,
                        subjects: Some(
                            ids.iter()
                                .map(|id| TaskSubject::Asset {
                                    asset: (*id).into(),
                                })
                                .collect(),
                        ),
                        report: Some(ReportPolicy::EveryRun),
                        ..Default::default()
                    },
                    ..Default::default()
                },
                1_000,
            )
            .unwrap()
    };
    let daily = create("daily", Some(WatchPreset::AssetDaily), &[&asset.asset_id]);
    let weekly = create("weekly", None, &[&asset.asset_id]);
    let multi = create("multi", None, &[&asset.asset_id, &other.asset_id]);
    assert_eq!(
        serde_json::to_value(&daily).unwrap()["preset"],
        "asset-daily"
    );
    let request = |pause| AssetUnfollowRequest {
        loupist_id: A.into(),
        asset_id: asset.asset_id.clone(),
        pause,
    };
    let persist = || {
        state
            .store
            .set_asset_followed(A, &asset.asset_id, None)
            .map(|a| a.is_some())
            .map_err(map_context_error)
    };
    let load = |id| state.store.scheduled_task_get(A, id).unwrap().unwrap();
    let is_followed = || {
        state
            .store
            .asset_by_id(A, &asset.asset_id)
            .unwrap()
            .unwrap()
            .followed_at_ms
            .is_some()
    };
    let pause = |task: &Task, expected_revision| {
        Some(TrackDailyPause {
            task_id: task.id.clone(),
            expected_revision,
        })
    };
    for (task, revision, issue) in [
        (&daily, daily.revision + 1, AssetUnfollowIssue::TaskChanged),
        (&weekly, weekly.revision, AssetUnfollowIssue::NotTrackDaily),
        (&multi, multi.revision, AssetUnfollowIssue::NotTrackDaily),
    ] {
        let outcome = coordinated_unfollow(&state, &request(pause(task, revision)), || {
            panic!("refused write")
        })
        .unwrap();
        assert_eq!(
            outcome,
            AssetUnfollowOutcome {
                unfollowed: false,
                task_paused: false,
                issue: Some(issue)
            }
        );
        assert!(is_followed());
        assert_eq!(load(&task.id).revision, task.revision);
    }
    let outcome = coordinated_unfollow(&state, &request(None), persist).unwrap();
    assert_eq!(
        outcome,
        AssetUnfollowOutcome {
            unfollowed: true,
            task_paused: false,
            issue: None
        }
    );
    assert!(!is_followed());
    assert_eq!(load(&daily.id).revision, daily.revision);
    state
        .store
        .set_asset_followed(A, &asset.asset_id, Some(2_000))
        .unwrap();
    let outcome = coordinated_unfollow(&state, &request(pause(&daily, daily.revision)), || {
        Err(CommandError::internal("injected catalog write failure"))
    })
    .unwrap();
    assert_eq!(
        outcome,
        AssetUnfollowOutcome {
            unfollowed: false,
            task_paused: true,
            issue: Some(AssetUnfollowIssue::UnfollowFailed)
        }
    );
    assert!(is_followed());
    assert_eq!(load(&daily.id).status, TaskStatus::Paused);
    // Resume through the store and retry the checked intent with its new revision.
    let current = load(&daily.id);
    let resumed = state
        .store
        .scheduled_task_set_status(A, &daily.id, current.revision, TaskStatus::Active, 3_000)
        .unwrap();
    let outcome =
        coordinated_unfollow(&state, &request(pause(&resumed, resumed.revision)), persist).unwrap();
    assert_eq!(
        outcome,
        AssetUnfollowOutcome {
            unfollowed: true,
            task_paused: true,
            issue: None
        }
    );
    assert_eq!(load(&daily.id).status, TaskStatus::Paused);
    assert_eq!(load(&weekly.id).revision, weekly.revision);
    assert_eq!(load(&multi.id).revision, multi.revision);
}
