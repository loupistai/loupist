use super::*;
use serde_json::Value;

mod private;

const ISSUER: &str = "105b062aeb6142f2917d0824b082b094";
const PEER: &str = "20393fde26564f08a5ede332b287fa4a";
const SHARE: &str = "30009a1510684102804a98a182fb9673";
const RECEIPT: &str = "4b310a097d084723b5ff0b8ecab12bc0";
const FIRST: &str = "5b596853cdab4196ad397b3ddb6823e6";
const SECOND: &str = "6d8b27bed4aa40969f41dc261f1a685d";
const REUSED: &str = "7fadf93bce1c44b1a07544263e98a4c0";

fn original(
    store: &mut Store,
    ctx: &Context,
    route: &str,
    key: &str,
    record: &str,
) -> VerifiedOriginal {
    store
        .bind_route(&ctx.scope, route, Some("records"))
        .unwrap();
    store.set_route_access(ctx, route, "records", true).unwrap();
    let object = ObjectRef {
        source_id: "records".into(),
        object_id: key.into(),
        revision: "1".into(),
        representation: "json".into(),
    };
    let pin = store
        .capture(
            ctx,
            route,
            object,
            record.as_bytes(),
            Selection {
                start: 0,
                end: record.len() as u32,
            },
        )
        .unwrap();
    VerifiedOriginal(Original {
        pin,
        attribution: "Synthetic archive".into(),
        published_us: 300,
        observed_us: 301,
        fetched_us: 302,
    })
}

fn register(store: &mut Store, ctx: &Context, key: &str, record: Value) -> Asset {
    let source = original(store, ctx, "catalog", key, &record.to_string());
    let asset = store.register_asset(ctx, key, &source).unwrap();
    assert_eq!(store.register_asset(ctx, key, &source).unwrap(), asset);
    asset
}

fn issuer() -> Value {
    json!({"version":1,"kind":"issuer","names":["공방","工房","Atelier"],"identifiers":[]})
}

#[test]
fn reviewed_merge_and_split_preserve_ids_and_check_both_originals() {
    let (dir, mut store, user) = fixture();
    let first = register(&mut store, &user, ISSUER, issuer());
    register(&mut store, &user, PEER, issuer());
    let decision = |action: &str| {
        json!({
            "version":1,"primaryId":ISSUER,"relatedId":PEER,
            "decision":action,"reason":"user verified records"
        })
        .to_string()
    };
    let merge = original(&mut store, &user, "review", "merge", &decision("merge"));
    let agent = Context {
        actor: Actor::Agent,
        ..user.clone()
    };
    assert_eq!(store.review_identity(&agent, 0, &merge), Err(Error::Denied));
    let saved = store.review_identity(&user, 0, &merge).unwrap();
    assert_eq!(store.review_identity(&user, 0, &merge).unwrap(), saved);
    let split = original(&mut store, &user, "review", "split", &decision("split"));
    assert_eq!(
        store.review_identity(&user, 0, &split),
        Err(Error::RequestConflict)
    );
    store.review_identity(&user, 1, &split).unwrap();
    drop(store);
    let mut store = reopen(&dir);
    let history = store.identity_history(&user, PEER, ISSUER).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].review.decision, IdentityDecision::Merge);
    assert_eq!(history[1].review.decision, IdentityDecision::Split);
    assert_eq!(store.asset_candidates(&user, "공방", 100).unwrap().len(), 2);
    store
        .remove_passage("local", &first.original.pin.object)
        .unwrap();
    assert_eq!(
        store.identity_history(&user, ISSUER, PEER),
        Err(Error::Unavailable)
    );
    assert_eq!(store.asset_candidates(&user, "공방", 100).unwrap().len(), 1);
}

#[test]
fn v1_upgrade_keeps_the_existing_scope_draft_and_confirmation() {
    let (dir, mut store, user) = fixture();
    publish(&mut store, &user, &put("setup", 0, edit("個", vec![])));
    store
        .put_draft(&user, &put("next", 1, edit("数量", vec![])))
        .unwrap();
    let pending = review(&mut store, &user, "next");
    store.confirm(&user, &pending).unwrap();
    drop(store);
    legacy_layout(&sql(&dir), 3);
    // Keep the original v1 tables and data, excluding the additive migration.
    sql(&dir)
        .execute_batch(
            "DROP TABLE asset_record; DROP TABLE identity_review; DROP TABLE observation;
         DROP TABLE asset_source; DROP TABLE asset_identity; PRAGMA user_version=1;",
        )
        .unwrap();
    Store::upgrade_stage(dir.path().join("store.db")).unwrap();
    let mut store = reopen(&dir);
    assert!(store
        .asset_candidates(&user, "공방", 100)
        .unwrap()
        .is_empty());
    assert_eq!(store.apply(&user, &pending).unwrap().revision, 2);
    register(&mut store, &user, ISSUER, issuer());
    assert_eq!(store.config(&user).unwrap().revision, 2);
}

fn listing(security: &str, venue: &str, start: i64, end: i64) -> Value {
    json!({"version":1,"kind":{"listing":{"securityId":security,"venue":venue,"currency":"EUR",
        "validity":{"fromUs":start,"untilUs":end}}},"names":[],
        "identifiers":[{"scheme":"ticker","namespace":venue,"provider":"fixture","value":"0007"}]})
}

fn record(value: &str) -> Value {
    json!({"version":1,"measurement":{"assetId":ISSUER,"metric":"area",
        "startUs":100,"endUs":200,"basis":"survey","measurementScope":"main site",
        "unit":"m²","denomination":"nonMonetary"},"value":{"value":value,"scale":4},"complete":true})
}

#[test]
fn issuerless_instrument_round_trips_with_its_own_evidence_and_quote_unit() {
    let (dir, mut store, user) = fixture();
    let coin = register(
        &mut store,
        &user,
        FIRST,
        json!({
            "version":1,"kind":{"instrument":{"category":"crypto"}},
            "names":["Bitcoin","BTC"],"identifiers":[]
        }),
    );
    let mut data = record("3.5000");
    data["measurement"] = json!({"assetId":FIRST,"metric":"price","startUs":100,"endUs":200,
        "basis":"spot","measurementScope":"venue","unit":"money","denomination":{"currency":"USDC"}});
    let source = original(&mut store, &user, "prices", "tick", &data.to_string());
    let observation = store.record_observation(&user, "spot", 0, &source).unwrap();
    drop(store);
    let mut store = reopen(&dir);
    assert_eq!(
        store.asset_candidates(&user, "BTC", 100).unwrap(),
        std::slice::from_ref(&coin)
    );
    assert_eq!(
        store.observation_history(&user, "spot", i64::MAX).unwrap(),
        [observation]
    );
    store
        .remove_passage("local", &coin.original.pin.object)
        .unwrap();
    assert_eq!(
        store.observation_history(&user, "spot", i64::MAX),
        Err(Error::Unavailable)
    );
}

#[test]
fn conflicting_currency_witnesses_stay_separate_and_require_the_readers_own_sources() {
    let (_dir, mut store, user) = fixture();
    let issuer_json = issuer().to_string();
    register(&mut store, &user, ISSUER, issuer());
    let cost = |code: &str| {
        let mut row = record("10.5000");
        row["measurement"]["metric"] = json!("cost");
        row["measurement"]["unit"] = json!("per box");
        row["measurement"]["denomination"] = json!({"currency":code});
        row.to_string()
    };
    let euro = original(&mut store, &user, "data", "one", &cost("EUR"));
    let yen = original(&mut store, &user, "data", "two", &cost("JPY"));
    store.record_observation(&user, "first", 0, &euro).unwrap();
    assert_eq!(
        store.record_observation(&user, "first", 1, &yen),
        Err(Error::Invalid)
    );
    store.record_observation(&user, "second", 0, &yen).unwrap();
    let peer = Context {
        viewer_id: "bob".into(),
        ..user.clone()
    };
    store.set_access(&peer.scope, "bob", true).unwrap();
    store
        .set_route_access(&peer, "data", "records", false)
        .unwrap();
    let acquired = original(&mut store, &peer, "data", "one", &cost("EUR"));
    assert_eq!(
        store.observation_history(&peer, "first", i64::MAX),
        Err(Error::Denied)
    );
    original(&mut store, &peer, "catalog", ISSUER, &issuer_json);
    let row = store
        .observation_as_of(&peer, "first", 100, i64::MAX)
        .unwrap()
        .unwrap();
    assert_eq!(row.original.pin, acquired.0.pin);
    assert_eq!(
        row.record.measurement.denomination,
        Denomination::Currency("EUR".into())
    );
    assert_eq!(
        store.observation_history(&peer, "second", i64::MAX),
        Err(Error::Unavailable)
    );
    store.set_access(&peer.scope, "bob", false).unwrap();
    assert_eq!(
        store.observation_history(&peer, "first", i64::MAX),
        Err(Error::Denied)
    );
    assert_eq!(
        store
            .observation_history(&user, "second", i64::MAX)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn opaque_ids_keep_names_share_classes_and_reused_listings_distinct() {
    let (dir, mut store, user) = fixture();
    register(&mut store, &user, ISSUER, issuer());
    register(&mut store, &user, PEER, issuer());
    let common = json!({"version":1,"kind":{"security":{"issuerId":ISSUER,"shareClass":"普通"}},"names":["ordinary"],"identifiers":[]});
    register(&mut store, &user, SHARE, common);
    let linked = json!({"version":1,"kind":{"security":{"issuerId":PEER,"underlying":{"relation":"receipt for","securityId":SHARE}}},"names":["receipt"],"identifiers":[]});
    register(&mut store, &user, RECEIPT, linked);
    register(&mut store, &user, FIRST, listing(SHARE, "XONE", 100, 200));
    register(&mut store, &user, SECOND, listing(SHARE, "XTWO", 110, 250));
    register(
        &mut store,
        &user,
        REUSED,
        listing(RECEIPT, "XONE", 200, 300),
    );
    let wrong = original(
        &mut store,
        &user,
        "catalog",
        "bad",
        &listing(ISSUER, "XONE", 100, 200).to_string(),
    );
    assert_eq!(
        store.register_asset(&user, "82e9f22081854bdb941e297c0bdb30f0", &wrong),
        Err(Error::Invalid)
    );
    drop(store);
    let mut store = reopen(&dir);
    let mut ids = |term: &str, t: i64| {
        store
            .asset_candidates(&user, term, t)
            .unwrap()
            .into_iter()
            .map(|r| r.asset_id)
            .collect::<Vec<_>>()
    };
    for name in ["工房", "공방", "Atelier"] {
        assert_eq!(ids(name, 150), [ISSUER, PEER]);
    }
    assert!(ids("7", 150).is_empty());
    assert_eq!(ids("0007", 150), [FIRST, SECOND]);
    assert_eq!(ids("0007", 200), [SECOND, REUSED]);
    assert!(ids("0007", 300).is_empty());
    let security = store.asset(&user, RECEIPT).unwrap();
    let AssetKind::Security {
        underlying: Some(link),
        ..
    } = security.identity.kind
    else {
        panic!()
    };
    assert_eq!(link.security_id, SHARE);
    assert_eq!(
        store.asset(&user, SECOND).unwrap().identity.identifiers[0].value,
        "0007"
    );
    assert_eq!(store.config(&user).unwrap().revision, 0);
}

#[test]
fn same_global_key_requires_independent_scoped_registration_and_evidence() {
    let (_dir, mut store, user) = fixture();
    let asset = register(&mut store, &user, ISSUER, issuer());
    let mut twin = user.clone();
    twin.scope.owner = Owner::StandaloneBot("p".into());
    store.set_access(&twin.scope, "alice", true).unwrap();
    assert_eq!(store.asset(&twin, ISSUER), Err(Error::Missing));
    assert_eq!(
        store.register_asset(&twin, ISSUER, &VerifiedOriginal(asset.original.clone())),
        Err(Error::Denied)
    );
    let mut unrelated = issuer();
    unrelated["names"] = json!(["Different"]);
    let conflict = original(
        &mut store,
        &twin,
        "catalog",
        "unrelated",
        &unrelated.to_string(),
    );
    assert_eq!(
        store.register_asset(&twin, ISSUER, &conflict),
        Err(Error::RequestConflict)
    );
    register(&mut store, &twin, ISSUER, issuer());
    store
        .set_route_access(&user, "catalog", "records", false)
        .unwrap();
    assert!(store
        .asset_candidates(&user, "공방", 100)
        .unwrap()
        .is_empty());
    assert_eq!(store.asset(&user, ISSUER), Err(Error::Denied));
    assert_eq!(store.asset(&twin, ISSUER).unwrap().asset_id, ISSUER);
    store
        .remove_passage("local", &asset.original.pin.object)
        .unwrap();
    assert_eq!(store.asset(&twin, ISSUER), Err(Error::Unavailable));
    assert!(store
        .asset_candidates(&twin, "工房", 100)
        .unwrap()
        .is_empty());
}

#[test]
fn correction_history_is_exact_idempotent_and_bitemporal_after_restart() {
    let (dir, mut store, user) = fixture();
    register(&mut store, &user, ISSUER, issuer());
    let raw = record("9007199254740993.0200").to_string();
    let first = original(&mut store, &user, "data", "one", &raw);
    let initial = store
        .record_observation(&user, "series", 0, &first)
        .unwrap();
    let other_route = original(&mut store, &user, "mirror", "one", &raw);
    assert_eq!(
        store.record_observation(&user, "duplicate", 0, &other_route),
        Err(Error::RequestConflict)
    );
    let mut revised = original(
        &mut store,
        &user,
        "data",
        "two",
        &record("-0.0010").to_string(),
    );
    revised.0.published_us = 301;
    assert_eq!(
        store.record_observation(&user, "series", 0, &revised),
        Err(Error::RequestConflict)
    );
    assert_eq!(
        store.record_observation(&user, "series", 2, &revised),
        Err(Error::HeadConflict)
    );
    let correction = store
        .record_observation(&user, "series", 1, &revised)
        .unwrap();
    assert!(initial.recorded_us < correction.recorded_us);
    drop(store);
    let mut store = reopen(&dir);
    assert_eq!(
        store
            .record_observation(&user, "series", 0, &first)
            .unwrap(),
        initial
    );
    assert_eq!(
        store
            .record_observation(&user, "series", 1, &revised)
            .unwrap(),
        correction
    );
    assert_eq!(
        store
            .observation_as_of(&user, "series", 100, initial.recorded_us - 1)
            .unwrap(),
        None
    );
    let previous = store
        .observation_as_of(&user, "series", 100, initial.recorded_us)
        .unwrap()
        .unwrap();
    assert_eq!(
        previous.record.value,
        Decimal {
            value: "9007199254740993.0200".into(),
            scale: 4
        }
    );
    assert_eq!(store.resolve(&user, &previous.original.pin).unwrap(), raw);
    let updated = store
        .observation_as_of(&user, "series", 199, correction.recorded_us)
        .unwrap()
        .unwrap();
    assert_eq!(updated.record.value.value, "-0.0010");
    assert_eq!(updated.revision, 2);
    assert_eq!(
        store
            .observation_as_of(&user, "series", 200, i64::MAX)
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .observation_history(&user, "series", i64::MAX)
            .unwrap(),
        [initial, correction]
    );
}

#[test]
fn inaccessible_correction_never_falls_back_to_an_old_value() {
    let (dir, mut store, user) = fixture();
    register(&mut store, &user, ISSUER, issuer());
    let first = original(
        &mut store,
        &user,
        "first",
        "v1",
        &record("3.0000").to_string(),
    );
    let second = original(
        &mut store,
        &user,
        "second",
        "v2",
        &record("4.0000").to_string(),
    );
    let old = store
        .record_observation(&user, "series", 0, &first)
        .unwrap();
    store
        .record_observation(&user, "series", 1, &second)
        .unwrap();
    let mut other = user.clone();
    other.scope.owner = Owner::Project("other".into());
    store.set_access(&other.scope, "alice", true).unwrap();
    assert!(store
        .observation_history(&other, "series", i64::MAX)
        .unwrap()
        .is_empty());
    store
        .set_route_access(&user, "second", "records", false)
        .unwrap();
    assert_eq!(
        store.observation_as_of(&user, "series", 150, i64::MAX),
        Err(Error::Denied)
    );
    assert_eq!(
        store
            .observation_as_of(&user, "series", 150, old.recorded_us)
            .unwrap(),
        Some(old)
    );
    store
        .set_route_access(&user, "second", "records", true)
        .unwrap();
    assert_eq!(
        store.observation_as_of(&user, "series", 150, i64::MAX),
        Err(Error::Unavailable)
    );
    original(
        &mut store,
        &user,
        "second",
        "v2",
        &record("4.0000").to_string(),
    );
    assert_eq!(
        store.record_observation(&user, "series", 1, &second),
        Err(Error::Denied)
    );
    assert_eq!(
        store
            .observation_history(&user, "series", i64::MAX)
            .unwrap()
            .len(),
        2
    );
    store.remove_passage("local", &second.0.pin.object).unwrap();
    drop(store);
    let mut store = reopen(&dir);
    assert_eq!(
        store.observation_as_of(&user, "series", 150, i64::MAX),
        Err(Error::Unavailable)
    );
    store.remove_passage("local", &first.0.pin.object).unwrap();
    assert_eq!(
        store.observation_history(&user, "series", i64::MAX),
        Err(Error::Unavailable)
    );
}

#[test]
fn invalid_or_conflicting_records_do_not_change_the_witness() {
    let (_dir, mut store, user) = fixture();
    register(&mut store, &user, ISSUER, issuer());
    let initial = original(
        &mut store,
        &user,
        "data",
        "one",
        &record("0.0000").to_string(),
    );
    store
        .record_observation(&user, "series", 0, &initial)
        .unwrap();
    let good = record("2.0000").to_string();
    for (i, raw) in [
        good.replace("\"2.0000\"", "2.0000"),
        good.replace("2.0000", "2e-4"),
        good.replace("2.0000", "2.00"),
        good.replace("\"m²\"", "\"km²\""),
        good.replace("\"area\"", "\"cost\""),
        good.replace("true", "false"),
        good.replace("200", "100"),
        good.replace("\"scale\":4", "\"scale\":3,\"scale\":4"),
        good.replace("\"nonMonetary\"", r#"{"currency":"USD"}"#),
        good[..good.len() - 1].to_owned(),
    ]
    .into_iter()
    .enumerate()
    {
        let bad = original(&mut store, &user, "data", &format!("bad{i}"), &raw);
        assert_eq!(
            store.record_observation(&user, "series", 1, &bad),
            Err(Error::Invalid)
        );
    }
    assert_eq!(
        store
            .observation_history(&user, "series", i64::MAX)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn selecting_the_same_record_with_different_whitespace_cannot_create_another_witness() {
    let (_dir, mut store, user) = fixture();
    let asset = register(&mut store, &user, ISSUER, issuer());
    let raw = format!(" {}\n", record("1.0000"));
    let full = original(&mut store, &user, "data", "padded", &raw);
    store.record_observation(&user, "first", 0, &full).unwrap();
    let mut inner = VerifiedOriginal(full.0.clone());
    inner.0.pin = store
        .capture(
            &user,
            "data",
            full.0.pin.object.clone(),
            raw.as_bytes(),
            Selection {
                start: 1,
                end: raw.len() as u32 - 1,
            },
        )
        .unwrap();
    assert_eq!(
        store.record_observation(&user, "second", 0, &inner),
        Err(Error::RequestConflict)
    );
    assert_eq!(
        store.record_observation(&user, "first", 1, &inner),
        Err(Error::RequestConflict)
    );
    assert_eq!(
        store.register_asset(&user, PEER, &VerifiedOriginal(asset.original)),
        Err(Error::RequestConflict)
    );
    assert_eq!(store.asset(&user, PEER), Err(Error::Missing));
}
