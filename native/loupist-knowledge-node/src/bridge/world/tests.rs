use super::*;
use crate::bridge::{dispatch, Session};
use loupist_knowledge::{Apply, DraftPut, Original, Proposal, VerifiedOriginal};

const SESSION: &str = "12345678-1234-1234-1234-123456789012";
const ASSET: &str = "0123456789abcdef0123456789abcdef";

fn call(
    session: &mut Option<Session>,
    command: &Value,
    revoked: Option<&AtomicI32>,
) -> Result<Value> {
    let message = json!({"session":SESSION, "command":command}).to_string();
    dispatch(
        session,
        serde_json::from_str(&message).map_err(|_| Failure::Invalid)?,
        revoked,
    )
}

fn capture(store: &mut Store, ctx: &Context, id: &str, body: &str) -> Pin {
    let object = ObjectRef {
        source_id: "source".into(),
        object_id: id.into(),
        revision: "original".into(),
        representation: "text".into(),
    };
    let selection = Selection {
        start: 1,
        end: (body.len() + 1) as u32,
    };
    store
        .capture(
            ctx,
            "route",
            object,
            format!("[{body}]").as_bytes(),
            selection,
        )
        .unwrap()
}

fn fixture() -> (Option<Session>, Context, Value) {
    let identity = json!({
        "principal":{"hostId":"local","projectId":"bot","workspaceId":"folder path",
            "viewerId":"reader","callerKey":"user"},
        "ownerKind":"standaloneBot","storeWorkspaceId":"ws","sessionId":"tab",
        "epoch":"host-epoch","actor":"user"
    });
    let ctx = serde_json::from_value::<Identity>(identity.clone())
        .unwrap()
        .context();
    let mut store = Store::open(":memory:").unwrap();
    store.set_access(&ctx.scope, "reader", true).unwrap();
    let document = serde_json::from_value(json!({"settings":{"fields":{
        "version":1,"fields":[{"id":"note","kind":"text","label":"Note"}],"view":null,"operations":[]
    }},"pins":[]})).unwrap();
    store
        .put_draft(
            &ctx,
            &DraftPut {
                version: 1,
                request_id: "stage".into(),
                draft_id: "draft".into(),
                expected_revision: 0,
                base: 0,
                intent: String::new(),
                questions: vec![],
                proposal: Proposal::Edit(document),
            },
        )
        .unwrap();
    let apply = Apply {
        version: 1,
        request_id: "apply".into(),
        draft_id: "draft".into(),
        base: 0,
        preview_hash: store.preview(&ctx, "draft").unwrap().preview_hash,
    };
    store.confirm(&ctx, &apply).unwrap();
    store.apply(&ctx, &apply).unwrap();
    store
        .bind_route(&ctx.scope, "route", Some("source"))
        .unwrap();
    store
        .set_route_access(&ctx, "route", "source", true)
        .unwrap();
    let mut pin = json!(capture(&mut store, &ctx, "document", "한글"));
    pin["grantEpoch"] = json!("1");
    let head = json!({"identity":identity,"scopeEpoch":"1","configRevision":"1",
        "publication":"18446744073709551614","authority":"9007199254740993"});
    let key = json!({"id":"a","revision":"9007199254740993"});
    let citation = json!({"id":"proof","revision":"1"});
    let command = json!({
        "op":"world","version":1,"enrolled":true,"canRead":true,"canResolve":true,
        "current":head,"input":{"head":head,
            "citations":[{"key":citation,"value":{"kind":"passage","pin":pin}}],
            "nodes":[{"key":key,"value":{"label":"Now","citations":[citation]}},
                {"key":{"id":"a","revision":"9007199254740992"},"value":{"label":"Old","citations":[citation]}}],
            "edges":[{"key":{"id":"link","revision":"1"},"value":{"label":"Directed","from":key,"to":key,"citations":[citation]}}]},
        "query":{"seeds":[key],"hops":1,"maxNodes":10,"maxEdges":10}
    });
    let owner = Session {
        id: SESSION.into(),
        ledger: None,
        maintenance: false,
        store,
        pages: None,
        reviews: Default::default(),
    };
    (Some(owner), ctx, command)
}

#[test]
fn exact_heads_and_selected_bytes_do_not_fall_back_after_withdrawal() {
    let (mut owner, _, mut msg) = fixture();
    let live = AtomicI32::new(0);
    let result = call(&mut owner, &msg, Some(&live)).unwrap();
    assert_eq!(result["publication"], "18446744073709551614");
    assert_eq!(result["authority"], "9007199254740993");
    assert_eq!(result["nodes"][0]["label"], "Now");
    assert_eq!(result["edges"][0]["from"]["revision"], "9007199254740993");
    assert_eq!(result["citations"][0]["selected"], "한글");
    let pin = &result["citations"][0]["pin"];
    assert_eq!(pin["selection"], json!({"start":1,"end":7}));
    assert!(pin.get("binding").is_none() && pin.get("grantEpoch").is_none());
    advance(&mut msg);
    msg["input"]["citations"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":{"id":"proof","revision":"2"},"value":null}));
    let withdrawn = call(&mut owner, &msg, Some(&live)).unwrap();
    for field in ["nodes", "edges", "citations"] {
        assert_eq!(withdrawn[field], json!([]));
    }
}

#[test]
fn no_world_without_current_authority_exact_scope_and_live_session() {
    let (mut owner, ctx, msg) = fixture();
    let live = AtomicI32::new(0);
    assert_eq!(call(&mut owner, &msg, None), Err(Failure::Denied));
    let revoked = AtomicI32::new(1);
    assert_eq!(call(&mut owner, &msg, Some(&revoked)), Err(Failure::Denied));
    for (path, wrong) in [
        ("/enrolled", json!(false)),
        ("/canResolve", json!(false)),
        ("/canRead", json!(false)),
        ("/current/authority", json!("9007199254740992")),
        ("/current/identity/principal/workspaceId", json!("other")),
        ("/current/identity/ownerKind", json!("project")),
        ("/current/identity/epoch", json!("new")),
        ("/current/identity/actor", json!("agent")),
    ] {
        let mut altered = msg.clone();
        *altered.pointer_mut(path).unwrap() = wrong;
        assert_eq!(
            call(&mut owner, &altered, Some(&live)),
            Err(Failure::Denied)
        );
    }
    let store = &mut owner.as_mut().unwrap().store;
    store.set_access(&ctx.scope, "reader", false).unwrap();
    store.set_access(&ctx.scope, "reader", true).unwrap();
    assert_eq!(call(&mut owner, &msg, Some(&live)), Err(Failure::Denied));
}

#[test]
fn ambiguous_and_unsupported_requests_cannot_publish() {
    let (mut owner, _, msg) = fixture();
    let live = AtomicI32::new(0);
    for bad in [
        json!(1),
        json!("01"),
        json!("18446744073709551616"),
        json!("0"),
    ] {
        let mut altered = msg.clone();
        altered["query"]["seeds"][0]["revision"] = bad;
        assert_eq!(
            call(&mut owner, &altered, Some(&live)),
            Err(Failure::Invalid)
        );
    }
    let mut altered = msg.clone();
    altered["query"]["authority"] = json!("1");
    assert_eq!(
        call(&mut owner, &altered, Some(&live)),
        Err(Failure::Invalid)
    );
    let mut altered = msg;
    altered["version"] = json!(2);
    assert_eq!(
        call(&mut owner, &altered, Some(&live)),
        Err(Failure::Unsupported)
    );
}

fn advance(msg: &mut Value) {
    msg["current"]["publication"] = json!("18446744073709551615");
    msg["input"]["head"]["publication"] = json!("18446744073709551615");
}

fn original(pin: Pin) -> VerifiedOriginal {
    VerifiedOriginal(Original {
        pin,
        attribution: "fixture".into(),
        published_us: 1,
        observed_us: 1,
        fetched_us: 2,
    })
}

fn observe(store: &mut Store, ctx: &Context, base: i64) {
    let body = json!({"version":1,"measurement":{"assetId":ASSET,"metric":"size",
        "startUs":1,"endUs":2,"basis":"survey","measurementScope":"site","unit":"m2",
        "denomination":"nonMonetary"},"value":{"value":base.to_string(),"scale":0},"complete":true});
    let pin = capture(store, ctx, &format!("value{base}"), &body.to_string());
    store
        .record_observation(ctx, "stream", base, &original(pin))
        .unwrap();
}

#[test]
fn typed_evidence_requires_current_observation_and_its_asset() {
    let (mut owner, ctx, mut msg) = fixture();
    let live = AtomicI32::new(0);
    let store = &mut owner.as_mut().unwrap().store;
    let issuer = capture(
        store,
        &ctx,
        "issuer",
        r#"{"version":1,"kind":"issuer","names":["Example"],"identifiers":[]}"#,
    );
    store
        .register_asset(&ctx, ASSET, &original(issuer.clone()))
        .unwrap();
    observe(store, &ctx, 0);
    let asset = json!({"id":"asset","revision":"1"});
    let proof = json!({"id":"proof","revision":"1"});
    msg["input"]["citations"] = json!([
        {"key":asset,"value":{"kind":"asset","assetId":ASSET}},
        {"key":proof,"value":{"kind":"observation","stream":"stream","revision":"1"}}
    ]);
    msg["input"]["nodes"][0]["value"]["citations"] = json!([asset, proof]);
    let before = call(&mut owner, &msg, Some(&live)).unwrap();
    assert_eq!(
        before["citations"][0]["pin"]["object"]["objectId"],
        "issuer"
    );
    assert_eq!(
        before["citations"][1]["pin"]["object"]["objectId"],
        "value0"
    );
    observe(&mut owner.as_mut().unwrap().store, &ctx, 1);
    assert_eq!(
        call(&mut owner, &msg, Some(&live)).unwrap()["nodes"],
        json!([])
    );
    advance(&mut msg);
    let revised = json!({"id":"a","revision":"9007199254740994"});
    let current = json!({"id":"proof","revision":"2"});
    msg["query"]["seeds"][0] = revised.clone();
    msg["input"]["citations"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "key":current,"value":{"kind":"observation","stream":"stream","revision":"2"}
        }));
    msg["input"]["nodes"].as_array_mut().unwrap().push(json!({
        "key":revised,"value":{"label":"Corrected","citations":[asset,current]}
    }));
    let after = call(&mut owner, &msg, Some(&live)).unwrap();
    assert_eq!(after["citations"][1]["pin"]["object"]["objectId"], "value1");
    assert_eq!(after["edges"], json!([]));
    owner
        .as_mut()
        .unwrap()
        .store
        .remove_passage("local", &issuer.object)
        .unwrap();
    assert_eq!(
        call(&mut owner, &msg, Some(&live)).unwrap()["citations"],
        json!([])
    );
}

#[test]
fn author_private_pin_round_trips_to_the_exact_world_selection() {
    let (mut owner, _, mut world) = fixture();
    let live = AtomicI32::new(0);
    let identity = &world["current"]["identity"];
    let inspect = json!({"op":"author","version":1,"action":"inspect","identity":identity});
    let head = json!({"scopeEpoch":"1","configRevision":"1"});
    assert_eq!(call(&mut owner, &inspect, Some(&live)).unwrap(), head);
    let route = format!("world.{}.1.11", "a".repeat(64));
    let capture = json!({
        "op":"author","version":1,"identity":identity,"action":"capture",
        "scopeEpoch":"1","configRevision":"1","routeId":route,
        "object":{"sourceId":"a".repeat(64),"objectId":"b".repeat(64),
            "revision":"c".repeat(64),"representation":"text"},
        "source":"A한글🙂Z","selection":{"start":1,"end":11}
    });
    assert_eq!(call(&mut owner, &capture, None), Err(Failure::Denied));
    let mut agent = capture.clone();
    agent["identity"]["actor"] = json!("agent");
    assert_eq!(call(&mut owner, &agent, Some(&live)), Err(Failure::Denied));
    let mut stale = capture.clone();
    stale["selection"]["end"] = json!(7);
    assert_eq!(call(&mut owner, &stale, Some(&live)), Err(Failure::Invalid));
    let captured = call(&mut owner, &capture, Some(&live)).unwrap();
    assert_eq!(call(&mut owner, &capture, Some(&live)).unwrap(), captured);
    let pin = &captured["pin"];
    assert_eq!(pin["grantEpoch"], "1");
    assert_eq!(
        pin["digest"],
        "0d52c73ed8b4b378543fd1170df739397d1adfce4c29377546ee5afe19efa115"
    );
    assert_eq!(
        pin["selectedDigest"],
        "dfe2c239b4dd154b386d368f1a32320bf4d637035d973e943c9b7b3b790aa047"
    );
    let mut verify = json!({"op":"author","version":1,"action":"verify","identity":identity,
        "scopeEpoch":"1","configRevision":"1","pins":[pin]});
    assert_eq!(call(&mut owner, &verify, Some(&live)).unwrap(), head);
    verify["pins"] = json!(vec![pin; 17]);
    assert_eq!(
        call(&mut owner, &verify, Some(&live)),
        Err(Failure::Invalid)
    );
    world["input"]["citations"][0]["value"]["pin"] = pin.clone();
    let view = call(&mut owner, &world, Some(&live)).unwrap();
    assert_eq!(view["citations"][0]["selected"], "한글🙂");
    live.store(1, Ordering::SeqCst);
    assert_eq!(
        call(&mut owner, &capture, Some(&live)),
        Err(Failure::Denied)
    );
}

#[test]
fn structured_preview_keeps_source_ids_untrusted_and_rejects_forged_resolution() {
    let (mut owner, _, world) = fixture();
    let live = AtomicI32::new(0);
    let mut command = json!({
        "op":"author","version":1,"action":"journal","identity":world["current"]["identity"],
        "scopeEpoch":"1","configRevision":"1","request":{
            "destination":"a".repeat(64),"view":"world","operation":{"kind":"import","source":"",
            "digest":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}
        }
    });
    assert_eq!(
        call(&mut owner, &command, Some(&live)),
        Err(Failure::Invalid)
    );
    command["request"]["operation"] = json!({"kind":"create"});
    call(&mut owner, &command, Some(&live)).unwrap();
    let raw="ticker,venue,period,metric,value,unit,currency,scope,basis\n036930.KQ,XKOS,2024,revenue,1,KRW,KRW,group,reported";
    command["request"]["operation"] =
        json!({"kind":"structured","desktop":true,"chat":true,"generation":1,"input":{"raw":raw}});
    assert_eq!(
        call(&mut owner, &command, Some(&live)),
        Err(Failure::Invalid)
    );
    command["request"]["operation"]["chat"] = json!(false);
    let preview = call(&mut owner, &command, Some(&live)).unwrap();
    assert_eq!(preview["batch"]["authorityRank"], 10);
    assert_eq!(
        preview["batch"]["originTaintJson"],
        r#"["custom_connection"]"#
    );
    assert_eq!(
        preview["batch"]["figures"][0]["subject"]["symbol"],
        "036930.KQ"
    );
    let input = &mut command["request"]["operation"]["input"];
    input["raw"] = json!(raw.replace("XKOS", "XKRX"));
    let rejected = call(&mut owner, &command, Some(&live)).unwrap();
    assert_eq!(rejected["batch"]["figures"], json!([]));
    assert_eq!(rejected["batch"]["issues"][0]["row"], 2);
    command["request"]["operation"]["input"]["assetId"] = json!(ASSET);
    assert_eq!(
        call(&mut owner, &command, Some(&live)),
        Err(Failure::Invalid)
    );
}

#[test]
fn only_desktop_structured_previews_resolve_private_assets() {
    let (mut owner, ctx, world) = fixture();
    let store = &mut owner.as_mut().unwrap().store;
    let pin = capture(
        store,
        &ctx,
        "private",
        r#"{"version":1,"name":"Aster","kind":{"individual":{"category":"collection"}}}"#,
    );
    let asset = store
        .create_local_asset(&ctx, "local", &original(pin))
        .unwrap();
    let live = AtomicI32::new(0);
    let mut command = json!({
        "op":"author","version":1,"action":"journal","identity":world["current"]["identity"],
        "scopeEpoch":"1","configRevision":"1","request":{
            "destination":"a".repeat(64),"view":"world","operation":{"kind":"create"}
        }
    });
    call(&mut owner, &command, Some(&live)).unwrap();
    let raw = "entity,period,metric,value,unit,currency,scope,basis\nAster,2024,revenue,1,USD,USD,group,reported";
    for (desktop, chat) in [(true, false), (false, false), (false, true)] {
        command["request"]["operation"] = json!({
            "kind":"structured","desktop":desktop,"chat":chat,"generation":1,"input":{"raw":raw}
        });
        let preview = call(&mut owner, &command, Some(&live)).unwrap();
        let subject = &preview["batch"]["figures"][0]["subject"];
        if desktop {
            assert_eq!(subject["reference"], "local");
            assert_eq!(subject["assetId"], asset.asset_id);
        } else {
            assert_eq!(subject["reference"], "source");
            assert_ne!(subject["assetId"], asset.asset_id);
        }
    }
}
