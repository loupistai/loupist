use super::*;
use FigiLevel::*;

const CLASS: &str = "BBG001S6K037";
const MARKET: &str = "BBG000BCY2S8";
const VENUE: &str = "BBG000BCY388";

fn local(store: &mut Store, user: &Context, key: &str, name: &str, kind: Value) -> LocalAsset {
    let raw = json!({"version":1,"name":name,"kind":kind}).to_string();
    let source = original(store, user, "private", key, &raw);
    store.create_local_asset(user, key, &source).unwrap()
}

fn decision(
    store: &mut Store,
    user: &Context,
    key: &str,
    asset: &str,
    level: &str,
    revision: i64,
    action: Value,
) -> VerifiedOriginal {
    let raw = json!({"version":1,"assetId":asset,"level":level,"expectedRevision":revision,
        "action":action,"reason":"confirmed the exact instrument"})
    .to_string();
    original(store, user, "decisions", key, &raw)
}

fn security() -> Value {
    json!({"version":1,"kind":{"security":{"issuerId":ISSUER,"shareClass":"ordinary"}},
        "names":["Example"],"identifiers":[{"scheme":"FIGI","provider":"OpenFIGI",
        "namespace":"share_class","value":CLASS}]})
}

#[test]
fn populated_v2_upgrade_is_atomic_and_never_promotes_a_legacy_claim() {
    let (dir, mut store, user) = fixture();
    register(&mut store, &user, ISSUER, issuer());
    let share = register(&mut store, &user, SHARE, security());
    let source = original(
        &mut store,
        &user,
        "data",
        "reading",
        &record("1.0000").to_string(),
    );
    let observation = store
        .record_observation(&user, "reading", 0, &source)
        .unwrap();
    drop(store);
    let db = sql(&dir);
    let snapshot = || {
        db.query_row(
            "SELECT identity_digest,witness,original FROM asset_identity
             JOIN asset_source USING(host,asset_id) WHERE asset_id=?",
            [SHARE],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .unwrap()
    };
    crate::legacy_layout(&db, 3);
    let before = snapshot();
    db.execute_batch(
        "DROP TABLE asset_record; PRAGMA user_version=2;
         CREATE INDEX asset_lookup ON observation(stream);",
    )
    .unwrap();
    let path = dir.path().join("store.db");
    let unchanged = std::fs::read(&path).unwrap();
    assert!(matches!(Store::open(&path), Err(Error::Unsupported)));
    assert_eq!(std::fs::read(&path).unwrap(), unchanged);
    db.execute_batch("DROP INDEX asset_lookup; ANALYZE;")
        .unwrap();

    db.execute_batch("PRAGMA journal_mode=DELETE").unwrap();
    // A shared reader allows the valid migration to run but prevents commit.
    db.execute_batch("BEGIN; SELECT * FROM asset_identity;")
        .unwrap();
    let unchanged = std::fs::read(&path).unwrap();
    assert!(matches!(Store::upgrade_stage(&path), Err(Error::Storage)));
    db.execute_batch("ROLLBACK;").unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), unchanged);
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert!(db.prepare("SELECT * FROM asset_record").is_err());
    Store::upgrade_stage(&path).unwrap();
    let mut store = reopen(&dir);
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        7
    );
    assert_eq!(snapshot(), before);
    assert_eq!(
        store
            .observation_history(&user, "reading", i64::MAX)
            .unwrap(),
        [observation]
    );
    assert_eq!(
        store.asset_candidates(&user, CLASS, 100).unwrap(),
        std::slice::from_ref(&share)
    );
    assert!(store
        .figi_candidates(&user, ShareClass, CLASS, 100, i64::MAX)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .register_asset(&user, SHARE, &VerifiedOriginal(share.original.clone()))
            .unwrap(),
        share
    );
    let choice = decision(
        &mut store,
        &user,
        "choice",
        SHARE,
        "share_class",
        0,
        json!({"bind":{"figi":CLASS,"field":"shareClassFIGI"}}),
    );
    let chosen = store.review_figi(&user, "choice", &choice).unwrap();
    assert_eq!(chosen.evidence, FigiEvidence::UserSelected);
    assert_eq!(snapshot(), before);
    assert_eq!(store.asset(&user, SHARE).unwrap(), share);
    let peer = Context {
        viewer_id: "bob".into(),
        ..user.clone()
    };
    store.set_access(&peer.scope, "bob", true).unwrap();
    original(&mut store, &peer, "catalog", ISSUER, &issuer().to_string());
    original(&mut store, &peer, "catalog", SHARE, &security().to_string());
    let bytes = store.resolve(&user, &choice.0.pin).unwrap();
    original(&mut store, &peer, "decisions", "choice", &bytes);
    assert!(store
        .figi_history(&peer, SHARE, ShareClass, i64::MAX)
        .unwrap()
        .is_empty());
    assert!(store
        .figi_candidates(&peer, ShareClass, CLASS, 100, i64::MAX)
        .unwrap()
        .is_empty());
}

#[test]
fn local_ids_and_aliases_survive_retry_without_becoming_shared_assets() {
    let (dir, mut store, user) = fixture();
    let raw = r#"{"version":1,"name":"도자기","kind":{"individual":{"category":"소장품"}}}"#;
    let source = original(&mut store, &user, "private", "item", raw);
    let agent = Context {
        actor: Actor::Agent,
        ..user.clone()
    };
    assert_eq!(
        store.create_local_asset(&agent, "item", &source),
        Err(Error::Denied)
    );
    let mut second = reopen(&dir);
    let item = std::thread::scope(|scope| {
        let concurrent = scope.spawn(|| second.create_local_asset(&user, "item", &source));
        let item = store.create_local_asset(&user, "item", &source).unwrap();
        assert_eq!(concurrent.join().unwrap().unwrap(), item);
        item
    });
    drop(second);
    let key = &item.asset_id;
    assert_eq!(key.len(), 32);
    assert!(key
        .bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    assert_eq!(store.asset(&user, key), Err(Error::Missing));
    let alias = json!({"version":1,"assetId":key,"language":"ja","spelling":"陶磁器",
        "validity":{"fromUs":100,"untilUs":200}})
    .to_string();
    let hint = original(&mut store, &user, "hints", "ja", &alias);
    assert_eq!(
        store.add_asset_alias(&user, "item", &hint),
        Err(Error::RequestConflict)
    );
    let entry = store.add_asset_alias(&user, "ja", &hint).unwrap();
    assert_eq!(
        store.create_local_asset(&user, "duplicate", &source),
        Err(Error::RequestConflict)
    );
    drop(store);
    let mut store = reopen(&dir);
    let resumed = Context {
        session_id: "new".into(),
        ..user.clone()
    };
    assert_eq!(
        store.create_local_asset(&resumed, "item", &source).unwrap(),
        item
    );
    assert_eq!(store.add_asset_alias(&resumed, "ja", &hint).unwrap(), entry);
    assert_eq!(store.asset_aliases(&resumed, key).unwrap(), [entry]);
    for term in ["도자기", "陶磁器"] {
        assert_eq!(
            store.local_asset_candidates(&resumed, term, 100).unwrap(),
            [AssetSubject::Local(item.clone())]
        );
    }
    assert!(store
        .local_asset_candidates(&user, "陶磁器", 200)
        .unwrap()
        .is_empty());
    assert_eq!(store.asset_subject(&agent, key), Err(Error::Denied));
    assert_eq!(
        store.local_asset_candidates(&agent, "陶磁器", 100),
        Err(Error::Denied)
    );
    let mut twin = user.clone();
    twin.scope.owner = Owner::StandaloneBot("p".into());
    let mut remote = user.clone();
    remote.scope.host_id = "remote".into();
    let peer = Context {
        viewer_id: "bob".into(),
        ..user.clone()
    };
    for other in [peer, twin, remote] {
        store
            .set_access(&other.scope, &other.viewer_id, true)
            .unwrap();
        original(&mut store, &other, "private", "item", raw);
        original(&mut store, &other, "hints", "ja", &alias);
        assert_eq!(store.asset_subject(&other, key), Err(Error::Missing));
        assert!(store
            .local_asset_candidates(&other, "陶磁器", 100)
            .unwrap()
            .is_empty());
    }
    store
        .set_route_access(&user, "hints", "records", false)
        .unwrap();
    assert!(store
        .local_asset_candidates(&user, "陶磁器", 100)
        .unwrap()
        .is_empty());
    assert_eq!(
        store.add_asset_alias(&user, "ja", &hint),
        Err(Error::Denied)
    );
    store.remove_passage("local", &source.0.pin.object).unwrap();
    assert_eq!(store.asset_subject(&user, key), Err(Error::Unavailable));
    assert!(store
        .local_asset_candidates(&user, "도자기", 100)
        .unwrap()
        .is_empty());
}

#[test]
fn reviewed_links_select_the_known_head_before_validity_or_reverse_matching() {
    let (dir, mut store, user) = fixture();
    let asset = local(
        &mut store,
        &user,
        "private",
        "예시",
        json!({"unlistedSecurity":{"shareClass":"우선주","series":"B"}}),
    );
    let key = &asset.asset_id;
    assert!(store
        .figi_history(&user, key, ShareClass, i64::MAX)
        .unwrap()
        .is_empty());
    let first = decision(
        &mut store,
        &user,
        "first",
        key,
        "share_class",
        0,
        json!({"bind":{"figi":MARKET,"field":"figi"}}),
    );
    let old = store.review_figi(&user, "first", &first).unwrap();
    assert_eq!(old.evidence, FigiEvidence::UserSelected);
    let edit = decision(
        &mut store,
        &user,
        "edit",
        key,
        "share_class",
        1,
        json!({"correct":{"figi":CLASS,"field":"shareClassFIGI","validity":{"fromUs":10,"untilUs":20}}}),
    );
    let query = original(
        &mut store,
        &user,
        "requests",
        "query",
        r#"{"idType":"TICKER","idValue":"005930"}"#,
    );
    let response = original(
        &mut store,
        &user,
        "responses",
        "result",
        &json!({"figi":MARKET,"shareClassFIGI":CLASS,"compositeFIGI":MARKET}).to_string(),
    );
    let proof = VerifiedOpenFigi {
        decision: edit,
        evidence: OpenFigiEvidence {
            query: query.0.pin,
            response: response.0,
            verified_us: 310,
            rule_version: "row-v1".into(),
        },
    };
    let agent = Context {
        actor: Actor::Agent,
        ..user.clone()
    };
    assert_eq!(
        store.review_verified_figi(&agent, "edit", &proof),
        Err(Error::Denied)
    );
    let revised = store.review_verified_figi(&user, "edit", &proof).unwrap();
    assert_eq!(
        revised.evidence,
        FigiEvidence::ProviderVerified(Box::new(proof.evidence.clone()))
    );
    assert_eq!(
        store.review_figi(&user, "edit", &proof.decision),
        Err(Error::RequestConflict)
    );
    assert_eq!(
        store.review_figi(&user, "stale", &proof.decision),
        Err(Error::HeadConflict)
    );
    assert_eq!(
        store
            .figi_as_of(&user, key, ShareClass, 10, old.recorded_us)
            .unwrap(),
        Some(old.clone())
    );
    assert_eq!(
        store
            .figi_as_of(&user, key, ShareClass, 20, i64::MAX)
            .unwrap(),
        None
    );
    assert!(store
        .figi_candidates(&user, ShareClass, MARKET, 10, i64::MAX)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .figi_candidates(&user, ShareClass, CLASS, 10, i64::MAX)
            .unwrap(),
        std::slice::from_ref(&revised)
    );
    store
        .set_route_access(&user, "requests", "records", false)
        .unwrap();
    assert_eq!(
        store.figi_as_of(&user, key, ShareClass, 10, i64::MAX),
        Err(Error::Denied)
    );
    assert!(store
        .figi_candidates(&user, ShareClass, MARKET, 10, i64::MAX)
        .unwrap()
        .is_empty());
    assert!(store
        .figi_candidates(&user, ShareClass, CLASS, 10, i64::MAX)
        .unwrap()
        .is_empty());
    original(
        &mut store,
        &user,
        "requests",
        "query",
        r#"{"idType":"TICKER","idValue":"005930"}"#,
    );
    assert_eq!(
        store.review_verified_figi(&user, "edit", &proof),
        Err(Error::Denied)
    );
    let withdraw = decision(
        &mut store,
        &user,
        "withdraw",
        key,
        "share_class",
        2,
        json!("withdraw"),
    );
    let end = store.review_figi(&user, "withdraw", &withdraw).unwrap();
    assert_eq!(end.evidence, FigiEvidence::Withdrawn);
    drop(store);
    let mut store = reopen(&dir);
    assert_eq!(store.review_figi(&user, "first", &first).unwrap(), old);
    assert_eq!(
        store.review_figi(&user, "withdraw", &withdraw).unwrap(),
        end
    );
    let history = store
        .figi_history(&user, key, ShareClass, i64::MAX)
        .unwrap();
    assert_eq!(history.len(), 3);
    assert_eq!(history[1].review.expected_revision, 1);
    assert_eq!(history[2].revision, 3);
    store.remove_passage("local", &first.0.pin.object).unwrap();
    assert_eq!(
        store.figi_history(&user, key, ShareClass, i64::MAX),
        Err(Error::Unavailable)
    );
    assert_eq!(
        store
            .figi_as_of(&user, key, ShareClass, 10, i64::MAX)
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .figi_candidates(&user, ShareClass, CLASS, 10, revised.recorded_us)
            .unwrap()
            .len(),
        1
    );
    store
        .remove_passage("local", &withdraw.0.pin.object)
        .unwrap();
    assert!(store
        .figi_candidates(&user, ShareClass, CLASS, 10, i64::MAX)
        .unwrap()
        .is_empty());
    assert_eq!(
        store.figi_as_of(&user, key, ShareClass, 10, i64::MAX),
        Err(Error::Unavailable)
    );
    assert_eq!(
        store.asset_subject(&user, key).unwrap(),
        AssetSubject::Local(asset)
    );
}

#[test]
fn level_field_and_check_digit_must_agree_even_with_host_attestation() {
    let (_dir, mut store, user) = fixture();
    register(&mut store, &user, ISSUER, issuer());
    register(&mut store, &user, SHARE, security());
    let group = local(
        &mut store,
        &user,
        "group",
        "005930",
        json!({"composite":{"securityId":SHARE,"market":"KS"}}),
    );
    let venue = local(
        &mut store,
        &user,
        "venue",
        "005930",
        json!({"tradingVenue":{"securityId":SHARE,"compositeId":group.asset_id,"venue":"XKRX","currency":"KRW"}}),
    );
    assert_eq!(
        store
            .local_asset_candidates(&user, "005930", 100)
            .unwrap()
            .len(),
        2
    );
    assert!(store
        .local_asset_candidates(&user, "5930", 100)
        .unwrap()
        .is_empty());
    let query = original(
        &mut store,
        &user,
        "query",
        "request",
        r#"{"idValue":"005930"}"#,
    );
    let response = original(
        &mut store,
        &user,
        "provider",
        "row",
        &json!({"figi":MARKET,"compositeFIGI":MARKET,"shareClassFIGI":CLASS}).to_string(),
    );
    let evidence = OpenFigiEvidence {
        query: query.0.pin,
        response: response.0,
        verified_us: 310,
        rule_version: "v1".into(),
    };
    for (id, level, code, field) in [
        ("wrong-level", "share_class", CLASS, "shareClassFIGI"),
        ("wrong-field", "trading_venue", MARKET, "compositeFIGI"),
        ("wrong-role", "trading_venue", MARKET, "figi"),
        ("wrong-row", "trading_venue", VENUE, "figi"),
    ] {
        let input = decision(
            &mut store,
            &user,
            id,
            &venue.asset_id,
            level,
            0,
            json!({"bind":{"figi":code,"field":field}}),
        );
        assert_eq!(
            store.review_verified_figi(
                &user,
                id,
                &VerifiedOpenFigi {
                    decision: input,
                    evidence: evidence.clone()
                }
            ),
            Err(Error::Invalid)
        );
    }
    let bad = decision(
        &mut store,
        &user,
        "checksum",
        &venue.asset_id,
        "trading_venue",
        0,
        json!({"bind":{"figi":"BBG000BCY389","field":"figi"}}),
    );
    assert_eq!(
        store.review_figi(&user, "checksum", &bad),
        Err(Error::Invalid)
    );
    let forged = original(
        &mut store,
        &user,
        "decisions",
        "forged",
        &json!({"version":1,"assetId":SHARE,"level":"share_class","expectedRevision":0,
            "action":{"bind":{"figi":CLASS,"field":"figi"}},"reason":"example",
            "providerVerified":true})
        .to_string(),
    );
    assert_eq!(
        store.review_figi(&user, "forged", &forged),
        Err(Error::Invalid)
    );
    let input = decision(
        &mut store,
        &user,
        "market",
        &group.asset_id,
        "composite",
        0,
        json!({"bind":{"figi":MARKET,"field":"figi"}}),
    );
    let market = store
        .review_verified_figi(
            &user,
            "market",
            &VerifiedOpenFigi {
                decision: input,
                evidence,
            },
        )
        .unwrap();
    assert_eq!(
        store
            .figi_candidates(&user, Composite, MARKET, 1, i64::MAX)
            .unwrap(),
        [market]
    );
    assert!(store
        .figi_candidates(&user, TradingVenue, MARKET, 1, i64::MAX)
        .unwrap()
        .is_empty());
    register(&mut store, &user, FIRST, listing(SHARE, "XKRX", 100, 200));
    for (request, key) in [("listing", FIRST), ("venue-choice", &venue.asset_id)] {
        let choice = decision(
            &mut store,
            &user,
            request,
            key,
            "trading_venue",
            0,
            json!({"bind":{"figi":VENUE,"field":"figi"}}),
        );
        store.review_figi(&user, request, &choice).unwrap();
    }
    let matches = store
        .figi_candidates(&user, TradingVenue, VENUE, 100, i64::MAX)
        .unwrap();
    let mut ids = [FIRST, venue.asset_id.as_str()];
    ids.sort_unstable();
    assert_eq!(
        matches
            .iter()
            .map(|r| r.review.asset_id.as_str())
            .collect::<Vec<_>>(),
        ids
    );
    assert_eq!(
        store
            .figi_candidates(&user, TradingVenue, VENUE, 200, i64::MAX)
            .unwrap()
            .len(),
        1
    );
    store
        .set_route_access(&user, "catalog", "records", false)
        .unwrap();
    assert_eq!(
        store.asset_subject(&user, &venue.asset_id),
        Err(Error::Denied)
    );
    assert!(store
        .figi_candidates(&user, Composite, MARKET, 1, i64::MAX)
        .unwrap()
        .is_empty());
}

#[test]
fn ordered_pairs_and_venue_products_recheck_both_component_originals() {
    let (dir, mut store, user) = fixture();
    let coin = local(&mut store, &user, "coin", "BTC", json!({"cryptoAsset":{}}));
    let quote = local(
        &mut store,
        &user,
        "quote",
        "KRW",
        json!({"currency":{"code":"KRW"}}),
    );
    let pair = local(
        &mut store,
        &user,
        "pair",
        "BTC-KRW",
        json!({"cryptoPair":{"baseId":coin.asset_id,"quoteId":quote.asset_id}}),
    );
    let inverse = local(
        &mut store,
        &user,
        "inverse",
        "KRW-BTC",
        json!({"cryptoPair":{"baseId":quote.asset_id,"quoteId":coin.asset_id}}),
    );
    let product = local(
        &mut store,
        &user,
        "spot",
        "BTC-KRW",
        json!({"cryptoProduct":{"pairId":pair.asset_id,"venue":"upbt","product":"spot"}}),
    );
    let wrong = decision(
        &mut store,
        &user,
        "wrong",
        &coin.asset_id,
        "crypto_pair",
        0,
        json!({"bind":{"figi":CLASS,"field":"figi"}}),
    );
    assert_eq!(
        store.review_figi(&user, "wrong", &wrong),
        Err(Error::Invalid)
    );
    drop(store);
    let mut store = reopen(&dir);
    assert_ne!(pair.asset_id, inverse.asset_id);
    for (asset, level) in [
        (&coin, CryptoAsset),
        (&pair, CryptoPair),
        (&inverse, CryptoPair),
        (&product, CryptoProduct),
    ] {
        let subject = store.asset_subject(&user, &asset.asset_id).unwrap();
        assert_eq!(subject.figi_level(), Some(level));
        assert_eq!(subject, AssetSubject::Local(asset.clone()));
    }
    assert!(
        matches!(product.identity.kind, LocalKind::CryptoProduct{venue, ..} if venue == "upbt")
    );
    store
        .remove_passage("local", &quote.original.pin.object)
        .unwrap();
    assert!(store
        .local_asset_candidates(&user, "BTC-KRW", 0)
        .unwrap()
        .is_empty());
    assert_eq!(
        store.asset_subject(&user, &inverse.asset_id),
        Err(Error::Unavailable)
    );
    assert_eq!(
        store.asset_subject(&user, &coin.asset_id).unwrap(),
        AssetSubject::Local(coin)
    );
}
