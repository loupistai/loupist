use super::*;
use crate::{Apply, DraftPut, Owner, Proposal, Scope};
use rusqlite::Connection;
use std::cell::Cell;
use tempfile::TempDir;

const TEXT: &str = "A한글🙂Z";
const RANGE: Selection = Selection { start: 1, end: 11 };

fn object() -> ObjectRef {
    ObjectRef {
        source_id: "a".repeat(64),
        object_id: "b".repeat(64),
        revision: "c".repeat(64),
        representation: "text".into(),
    }
}

fn setup(store: &mut Store, ctx: &Context, base: i64, settings: Settings) {
    let draft = format!("draft{base}");
    store
        .put_draft(
            ctx,
            &DraftPut {
                version: 1,
                request_id: format!("stage{base}"),
                draft_id: draft.clone(),
                expected_revision: 0,
                base,
                intent: String::new(),
                questions: vec![],
                proposal: Proposal::Edit(Document {
                    settings,
                    pins: vec![],
                }),
            },
        )
        .unwrap();
    let apply = Apply {
        version: 1,
        request_id: format!("apply{base}"),
        base,
        preview_hash: store.preview(ctx, &draft).unwrap().preview_hash,
        draft_id: draft,
    };
    store.confirm(ctx, &apply).unwrap();
    store.apply(ctx, &apply).unwrap();
}

fn fixture() -> (TempDir, Store, Context) {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("author.db")).unwrap();
    let ctx = Context {
        scope: Scope {
            host_id: "local".into(),
            owner: Owner::Project("project".into()),
        },
        viewer_id: "user".into(),
        workspace_id: "ws".into(),
        session_id: "tab".into(),
        caller_key: "actor".into(),
        actor: Actor::User,
    };
    store.set_access(&ctx.scope, &ctx.viewer_id, true).unwrap();
    assert_eq!(store.author_head(&ctx, || true), Err(Error::Denied));
    let settings = serde_json::from_str(r#"{"fields":{"version":1,"fields":[{"id":"note","label":"Note","kind":"text"}],"view":null,"operations":[]}}"#).unwrap();
    setup(&mut store, &ctx, 0, settings);
    (dir, store, ctx)
}

fn counts(dir: &TempDir) -> [i64; 4] {
    let conn = Connection::open(dir.path().join("author.db")).unwrap();
    ["binding", "route_access", "passage", "acquisition"].map(|table| {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    })
}

fn capture(store: &mut Store, ctx: &Context) -> Result<Pin> {
    store.capture_author(ctx, (1, 1), object(), TEXT, RANGE, || true)
}

#[test]
fn revoked_at_commit_rolls_back_the_entire_capture() {
    let (dir, mut store, ctx) = fixture();
    let remaining = Cell::new(2u8);
    let result = store.capture_author(&ctx, (1, 1), object(), TEXT, RANGE, || {
        let n = remaining.get();
        remaining.set(n.saturating_sub(1));
        n != 0
    });
    assert_eq!(result, Err(Error::Denied));
    assert_eq!(counts(&dir), [0; 4]);
    store.remove_passage("local", &object()).unwrap();
    assert_eq!(capture(&mut store, &ctx), Err(Error::Unavailable));
    assert_eq!(counts(&dir), [0, 0, 1, 0]);
}

#[test]
fn only_the_original_acquisition_survives_reopen_and_retry() {
    let (dir, mut store, ctx) = fixture();
    let pin = capture(&mut store, &ctx).unwrap();
    assert_eq!(store.resolve(&ctx, &pin).unwrap(), "한글🙂");
    drop(store);
    let mut store = Store::open(dir.path().join("author.db")).unwrap();
    assert_eq!(capture(&mut store, &ctx).unwrap(), pin);
    assert!(store
        .capture_author(&ctx, (1, 1), object(), "B한글🙂Z", RANGE, || true)
        .is_err());
    assert!(store
        .capture_author(
            &ctx,
            (1, 1),
            object(),
            TEXT,
            Selection { start: 1, end: 7 },
            || true
        )
        .is_err());
    let changed = ObjectRef {
        revision: "d".repeat(64),
        ..object()
    };
    assert!(store
        .capture_author(&ctx, (1, 1), changed, TEXT, RANGE, || true)
        .is_err());
    let second = Context {
        viewer_id: "second".into(),
        ..ctx.clone()
    };
    store.set_access(&ctx.scope, "second", true).unwrap();
    assert!(capture(&mut store, &second).is_err());
    assert_eq!(counts(&dir), [1; 4]);
    store
        .set_route_access(&ctx, &pin.route_id, &pin.object.source_id, false)
        .unwrap();
    assert_eq!(capture(&mut store, &ctx), Err(Error::Denied));
    assert_eq!(store.resolve(&ctx, &pin), Err(Error::Denied));
    store
        .set_route_access(&ctx, &pin.route_id, &pin.object.source_id, true)
        .unwrap();
    assert_eq!(capture(&mut store, &ctx), Err(Error::Denied));
    assert_eq!(counts(&dir), [1; 4]);
}

#[test]
fn stale_pin_scope_config_and_non_scalar_offsets_are_rejected() {
    let (dir, mut store, ctx) = fixture();
    for (start, end) in [(0, 0), (2, 7), (1, 10), (1, 13), (7, 1)] {
        assert_eq!(
            store.capture_author(
                &ctx,
                (1, 1),
                object(),
                TEXT,
                Selection { start, end },
                || true
            ),
            Err(Error::Invalid)
        );
    }
    for expected in [(1, 2), (2, 1)] {
        assert_eq!(
            store.capture_author(&ctx, expected, object(), TEXT, RANGE, || true),
            Err(Error::HeadConflict)
        );
    }
    assert_eq!(counts(&dir), [0; 4]);
    let pin = capture(&mut store, &ctx).unwrap();
    let verify = |store: &mut Store, pin: &Pin| {
        store.verify_author_pins(&ctx, (1, 1), std::slice::from_ref(pin), || true)
    };
    verify(&mut store, &pin).unwrap();
    let mut stale = pin.clone();
    stale.selection.end = 7;
    stale.selected_digest = digest("한글".as_bytes());
    assert_eq!(verify(&mut store, &stale), Err(Error::Denied));
    store.remove_passage("local", &pin.object).unwrap();
    assert_eq!(verify(&mut store, &pin), Err(Error::Unavailable));
    setup(&mut store, &ctx, 1, Settings::Off);
    assert_eq!(store.author_head(&ctx, || true), Err(Error::Denied));
    assert_eq!(capture(&mut store, &ctx), Err(Error::Denied));
}

#[test]
fn interrupted_lens_cutover_rolls_back_then_replays_exactly_once() {
    use crate::journal::{Journal, Operation};
    use serde_json::json;
    let (dir, mut store, ctx) = fixture();
    let path = dir.path().join("author.db");
    let db = Connection::open(&path).unwrap();
    let first = capture(&mut store, &ctx).unwrap();
    let second = store
        .capture_author(
            &ctx,
            (1, 1),
            ObjectRef {
                source_id: "d".repeat(64),
                revision: "e".repeat(64),
                ..object()
            },
            TEXT,
            RANGE,
            || true,
        )
        .unwrap();
    let save = |id: &str, pin: &Pin, requires: Vec<String>| {
        let mut value = json!(pin);
        value["grantEpoch"] = json!("1");
        json!({"author":"user","edit":{"requestId":id,"op":"save","reviewed":true,"available":true,"source":TEXT,"from":"a","to":"b","relation":"c","lens":{"requires":requires}},"pin":value})
    };
    let d = "f".repeat(64);
    let request = |operation| Journal {
        destination: d.clone(),
        view: "lens".into(),
        operation,
    };
    let changes = json!([save("first",&first,vec![]),save("second",&second,vec![first.object.revision.clone()]),{"author":"user","edit":{"op":"remove","requestId":"withdraw","revisionId":first.object.revision}}]);
    let source=json!({"schema":1,"destination":d,"config":{"scopeEpoch":"1","configRevision":"1"},"pending":[{"requestId":"next","fingerprint":"a".repeat(64)}],"changes":changes}).to_string();
    let import = || {
        request(Operation::Import {
            digest: digest(source.as_bytes()),
            source: source.clone(),
        })
    };
    let calls = Cell::new(0);
    assert_eq!(
        store.journal(&ctx, (1, 1), import(), || {
            calls.set(calls.get() + 1);
            calls.get() < 5
        }),
        Err(Error::Denied)
    );
    drop(store);
    for table in [
        "world_head",
        "world_revision",
        "world_pin",
        "world_event",
        "world_receipt",
        "journal_import",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    let mut store = Store::open(&path).unwrap();
    for _ in 0..2 {
        assert_eq!(store.journal(&ctx, (1, 1), import(), || true).unwrap(), 1);
    }
    let read = || {
        request(Operation::Page {
            generation: None,
            after: 0,
        })
    };
    let page = store.journal(&ctx, (1, 1), read(), || true).unwrap();
    let mut projected = changes.clone();
    for change in projected.as_array_mut().unwrap() {
        change["audience"] = json!("desktop");
    }
    assert_eq!(page["changes"], projected);
    assert_eq!(page["pending"][0]["requestId"], "next");
    assert_eq!(
        page["origins"][1],
        json!(["third_party_text", "custom_connection"])
    );
    assert_eq!(
        db.query_row("SELECT parent FROM lens_parent", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "c".repeat(64)
    );
    assert_eq!(
        db.query_row("SELECT source_body FROM journal_import", [], |r| r
            .get::<_, Vec<u8>>(0))
            .unwrap(),
        source.as_bytes()
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM world_event", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        3
    );
    let conflict = request(Operation::Import {
        source: String::new(),
        digest: digest(b""),
    });
    assert_eq!(
        store.journal(&ctx, (1, 1), conflict, || true),
        Err(Error::RequestConflict)
    );
    let settings = serde_json::from_str(r#"{"fields":{"version":1,"fields":[{"id":"note","label":"New note","kind":"text"}],"view":null,"operations":[]}}"#).unwrap();
    setup(&mut store, &ctx, 1, settings);
    let manifest = || request(Operation::Manifest {});
    let transition = |preview: &serde_json::Value| {
        request(Operation::Transition {
            review: preview["review"].as_str().unwrap().into(),
        })
    };
    let preview = store.journal(&ctx, (1, 2), manifest(), || true).unwrap();
    assert!(store.journal(&ctx, (1, 2), read(), || true).is_err());
    store
        .journal(&ctx, (1, 2), transition(&preview), || true)
        .unwrap();
    assert_eq!(
        store.journal(&ctx, (1, 2), read(), || true).unwrap()["changes"],
        projected
    );
    store.set_access(&ctx.scope, &ctx.viewer_id, false).unwrap();
    assert!(store.journal(&ctx, (2, 2), manifest(), || true).is_err());
    store.set_access(&ctx.scope, &ctx.viewer_id, true).unwrap();
    assert!(store
        .journal(&ctx, (3, 2), transition(&preview), || true)
        .is_err());
    let preview = store.journal(&ctx, (3, 2), manifest(), || true).unwrap();
    calls.set(0);
    assert!(store
        .journal(&ctx, (3, 2), transition(&preview), || {
            calls.set(calls.get() + 1);
            calls.get() < 5
        })
        .is_err());
    assert_eq!(
        db.query_row("SELECT max(scope_epoch) FROM route_access", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    store
        .journal(&ctx, (3, 2), transition(&preview), || true)
        .unwrap();
    assert_eq!(
        store.journal(&ctx, (3, 2), read(), || true).unwrap()["changes"],
        projected
    );
    store.remove_passage("local", &first.object).unwrap();
    assert!(store.journal(&ctx, (3, 2), read(), || true).is_err());
}

#[test]
fn structured_approval_binds_input_rank_and_generation_and_rolls_back_every_pin() {
    use crate::journal::{Approval, Journal, Operation, StructuredInput};
    use serde_json::json;
    let (dir, mut store, ctx) = fixture();
    let request = |operation| Journal {
        view: "world".into(),
        destination: "e".repeat(64),
        operation,
    };
    let run = |store: &mut Store, op| store.journal(&ctx, (1, 1), request(op), || true);
    run(
        &mut store,
        Operation::Import {
            source: String::new(),
            digest: digest(b""),
        },
    )
    .unwrap();
    let prepare = |rank, approval| {
        Operation::Structured{desktop:true,chat:false,request_id:None,generation:1,input:StructuredInput{raw:"symbol,period,metric,value,unit,currency,scope,basis\nGOOG,2024,revenue,1,USD,USD,group,GAAP\nGOOG,2024,revenue,2,USD,USD,group,GAAP".into(),connector:Some("mcp:fixture".into()),rank:Some(rank),url:None,publisher:None,title:None},approval}
    };
    let preview = run(&mut store, prepare(40, None)).unwrap();
    assert_eq!(preview["conflicts"], json!(["contested", "contested"]));
    let approve = |rank, last: &str| {
        let change = |n: &str, value: &str| json!({"object":{"sourceId":n.repeat(64),"objectId":n.repeat(64),"revision":n.repeat(64),"representation":"text"},"author":"user","recordedAt":"2025-01-01T00:00:00Z","edit":{"requestId":n,"op":"save","reviewed":true,"available":true,"source":value,"start":0,"end":1,"from":"GOOG","title":"2024 · revenue","to":format!("{value} USD"),"relation":"revenue"}});
        prepare(
            rank,
            Some(Approval {
                review: preview["review"].as_str().unwrap().into(),
                changes: vec![change("1", "1"), change("2", last)],
            }),
        )
    };
    assert_eq!(
        run(&mut store, approve(30, "2")),
        Err(Error::ReviewConflict)
    );
    assert_eq!(run(&mut store, approve(40, "3")), Err(Error::Divergent));
    assert_eq!(counts(&dir), [0; 4]);
    assert_eq!(run(&mut store, approve(40, "2")).unwrap(), 2);
    assert_eq!(run(&mut store, approve(40, "2")), Err(Error::HeadConflict));
    let page = run(
        &mut store,
        Operation::Page {
            after: 0,
            generation: Some(2),
        },
    )
    .unwrap();
    for change in page["changes"].as_array().unwrap() {
        assert_eq!(change["importDigest"], preview["batch"]["digest"]);
        assert!(change.get("importSource").is_none() && change.get("figure").is_none());
    }
    let manifest = run(&mut store, Operation::Manifest {}).unwrap();
    let remove = Operation::Commit {
        desktop: true,
        promote: false,
        chat: false,
        generation: 2,
        stamp: manifest["stamp"].as_str().unwrap().into(),
        change: json!({"author":"user","edit":{"op":"remove","requestId":"erase","revisionId":"1".repeat(64)}}),
        restricted: true,
        fingerprint: "a".repeat(64),
        capture: None,
    };
    assert_eq!(run(&mut store, remove), Err(Error::Denied));
    let query = |desktop, request| Operation::Query {
        desktop,
        chat: false,
        request: serde_json::from_value(request).unwrap(),
    };
    let graph = json!({"mode":"neighborhood"});
    let page = run(&mut store, query(true, graph.clone())).unwrap();
    assert_eq!(page["entityCount"], 1);
    assert_eq!(page["nodes"][0]["contestedCount"], 2);
    assert_eq!(page["nodes"][0]["authorityRanks"], json!([40]));
    assert_eq!(
        page["nodes"][0]["originTaintJson"],
        json!(["custom_connection"])
    );
    let early = run(
        &mut store,
        query(
            true,
            json!({"mode":"neighborhood","validAt":"2024-12-30T00:00:00Z"}),
        ),
    )
    .unwrap();
    assert_eq!(early["entityCount"], 0);
    let shell = run(&mut store, query(false, graph)).unwrap();
    assert_eq!(shell["restrictedRefs"].as_array().unwrap().len(), 2);
    assert_eq!(shell["entityCount"], 0);
    assert!(!shell.to_string().contains("GOOG"));
    assert_eq!(
        run(
            &mut store,
            query(false, json!({"mode":"search","query":"GOOG"}))
        )
        .unwrap()["hits"],
        json!([])
    );
    let db = Connection::open(dir.path().join("author.db")).unwrap();
    for table in ["passage", "world_revision", "world_edge"] {
        let count:i64=db.query_row(&format!("SELECT count(*) FROM {table} WHERE authority_rank=40 AND origin_taint_json='[\"custom_connection\"]'"),[],|r|r.get(0)).unwrap();
        assert_eq!(count, 2);
    }
}

#[test]
fn restricted_edits_cannot_replace_or_withdraw_desktop_pastes() {
    use crate::journal::{Capture, Journal, Operation};
    use serde_json::json;
    for view in ["world", "lens"] {
        let (dir, mut store, ctx) = fixture();
        let mut run = |operation| {
            store.journal(
                &ctx,
                (1, 1),
                Journal {
                    destination: "d".repeat(64),
                    view: view.into(),
                    operation,
                },
                || true,
            )
        };
        run(Operation::Import {
            source: String::new(),
            digest: digest(b""),
        })
        .unwrap();
        let mut commit = |mut edit: serde_json::Value, capture: Option<Capture>, restricted| {
            let head = run(Operation::Manifest {}).unwrap();
            if view == "lens" && capture.is_some() {
                edit["lens"] = json!({"requires":[]});
            }
            run(Operation::Commit {
                desktop: true,
                promote: false,
                chat: false,
                generation: head["generation"].as_i64().unwrap(),
                stamp: head["stamp"].as_str().unwrap().into(),
                restricted,
                fingerprint: digest(edit.to_string().as_bytes()),
                change: json!({"author":"user","edit":edit}),
                capture,
            })
        };
        let paste = object();
        let save = |object: ObjectRef, previous: Option<&str>| {
            (
                json!({"op":"save","requestId":object.revision,"reviewed":true,"source":TEXT,
                    "from":"a","to":"b","relation":"c","previousRevisionId":previous}),
                Some(Capture {
                    object,
                    selection: RANGE,
                }),
            )
        };
        let (edit, capture) = save(paste.clone(), None);
        commit(edit, capture, false).unwrap();
        let next = ObjectRef {
            source_id: "e".repeat(64),
            revision: "f".repeat(64),
            ..object()
        };
        let (edit, capture) = save(next.clone(), Some(&paste.revision));
        assert_eq!(commit(edit, capture, true), Err(Error::Denied));
        let remove = |id: &str| json!({"op":"remove","requestId":"erase","revisionId":id});
        assert_eq!(
            commit(remove(&paste.revision), None, true),
            Err(Error::Denied)
        );
        assert_eq!(counts(&dir), [1; 4]);
        Connection::open(dir.path().join("author.db"))
            .unwrap()
            .execute("UPDATE world_revision SET origin_taint_json='null'", [])
            .unwrap();
        assert_eq!(
            commit(remove(&paste.revision), None, true),
            Err(Error::Denied)
        );
        let (edit, capture) = save(next.clone(), None);
        commit(edit, capture, true).unwrap();
        commit(remove(&next.revision), None, true).unwrap();
    }
}

#[test]
fn hidden_hubs_revocation_and_recorded_cuts_are_isolated_on_a_warm_handle() {
    use crate::journal::{Journal, Operation};
    use serde_json::json;
    let (dir, mut store, ctx) = fixture();
    let run = |store: &mut Store, operation| {
        store.journal(
            &ctx,
            (1, 1),
            Journal {
                view: "world".into(),
                destination: "a".repeat(64),
                operation,
            },
            || true,
        )
    };
    run(
        &mut store,
        Operation::Import {
            source: String::new(),
            digest: digest(b""),
        },
    )
    .unwrap();
    let append = |store: &mut Store,
                  n: u32,
                  restricted: bool,
                  from: &str,
                  to: &str,
                  prev: Option<String>| {
        let id = format!("{n:064x}");
        let object = ObjectRef {
            source_id: id.clone(),
            object_id: id.clone(),
            revision: id.clone(),
            representation: "text".into(),
        };
        let source = "Café 증권";
        let selection = Selection {
            start: 0,
            end: source.len() as u32,
        };
        let route = object.author_route(selection).unwrap();
        let change = json!({"recordedAt":format!("2026-01-{n:02}T00:00:00Z"),"author":"user","edit":{"op":"save","requestId":id,"reviewed":true,"available":true,"source":source,"title":"bank","from":from,"to":to,"relation":"funds","previousRevisionId":prev}});
        let manifest = run(store, Operation::Manifest {}).unwrap();
        run(
            store,
            Operation::Commit {
                desktop: true,
                promote: false,
                chat: false,
                generation: i64::from(n),
                restricted,
                stamp: manifest["stamp"].as_str().unwrap().into(),
                change,
                fingerprint: id.clone(),
                capture: Some(crate::journal::Capture { object, selection }),
            },
        )
        .unwrap();
        (route, id)
    };
    let query = |store: &mut Store, desktop, request| {
        run(
            store,
            Operation::Query {
                desktop,
                chat: false,
                request: serde_json::from_value(request).unwrap(),
            },
        )
        .unwrap()
    };
    let search = json!({"mode":"search","query":"cafe"});
    append(&mut store, 1, false, "a", "b", None);
    let baseline = query(&mut store, false, search.clone());
    for n in 2..=6 {
        append(&mut store, n, true, "a", &format!("hidden{n}"), None);
    }
    let hidden = query(&mut store, false, search.clone());
    for field in ["hits", "nodes", "edges", "entityCount"] {
        assert_eq!(baseline[field], hidden[field]);
    }
    assert_eq!(query(&mut store, true, search.clone())["entityCount"], 7);
    let pin = append(&mut store, 7, false, "a", "c", Some(format!("{:064x}", 1)));
    assert_eq!(
        query(&mut store, false, search.clone())["hits"][0]["to"],
        "c"
    );
    let past = json!({"mode":"search","query":"cafe","asOf":"2026-01-06T23:59:59Z"});
    assert_eq!(query(&mut store, false, past.clone())["hits"][0]["to"], "b");
    store.set_route_access(&ctx, &pin.0, &pin.1, false).unwrap();
    assert_eq!(query(&mut store, false, search)["entityCount"], 0);
    assert_eq!(query(&mut store, false, past.clone())["hits"][0]["to"], "b");
    let db = Connection::open(dir.path().join("author.db")).unwrap();
    db.execute("UPDATE route_access SET enabled=0", []).unwrap();
    append(&mut store, 8, true, "a", "hidden8", None);
    assert_eq!(query(&mut store, false, past)["entityCount"], 0);
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM main.sqlite_schema WHERE name LIKE 'recall%'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn atomic_commit_preserves_captured_intent_across_failed_retries() {
    use crate::journal::{Capture, Journal, Operation};
    use serde_json::json;
    let (dir, mut store, ctx) = fixture();
    let db = Connection::open(dir.path().join("author.db")).unwrap();
    let destination = "d".repeat(64);
    let request = |operation| Journal {
        destination: destination.clone(),
        view: "world".into(),
        operation,
    };
    let run = |store: &mut Store, op| store.journal(&ctx, (1, 1), request(op), || true);
    run(
        &mut store,
        Operation::Import {
            source: String::new(),
            digest: digest(b""),
        },
    )
    .unwrap();
    let commit = |store: &mut Store, fingerprint: &str| {
        let head = run(store, Operation::Manifest {}).unwrap();
        Operation::Commit {
            desktop: true,
            promote: false,
            chat: false,
            generation: 1,
            restricted: false,
            stamp: head["stamp"].as_str().unwrap().into(),
            change: json!({"author":"user","edit":{"requestId":"retry","op":"save","reviewed":true,"source":TEXT,"from":"a","to":"b","relation":"c"}}),
            fingerprint: fingerprint.repeat(64),
            capture: Some(Capture {
                object: object(),
                selection: RANGE,
            }),
        }
    };
    let interrupted = request(commit(&mut store, "a"));
    let calls = Cell::new(0);
    assert_eq!(
        store.journal(&ctx, (1, 1), interrupted, || {
            calls.set(calls.get() + 1);
            calls.get() < 3
        }),
        Err(Error::Denied)
    );
    assert_eq!(counts(&dir), [0; 4]);
    assert_eq!(
        db.query_row("SELECT count(*) FROM world_receipt", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );

    // Simulate an older client that captured a passage before it crashed.
    db.execute(
        "INSERT INTO world_receipt VALUES(?,'retry',?,NULL)",
        params![destination, "a".repeat(64)],
    )
    .unwrap();
    store
        .capture_author(&ctx, (1, 1), object(), TEXT, RANGE, || true)
        .unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    let wrong = commit(&mut store, "b");
    db.execute_batch("ROLLBACK").unwrap();
    assert_eq!(run(&mut store, wrong), Err(Error::RequestConflict));
    let retry = commit(&mut store, "a");
    assert_eq!(run(&mut store, retry).unwrap()["seq"], 1);
    assert_eq!(counts(&dir), [1; 4]);
    assert_eq!(
        db.query_row(
            "SELECT seq FROM world_receipt WHERE request='retry'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}
