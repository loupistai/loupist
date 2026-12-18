use super::fixture;
use loupist_knowledge::{
    journal::{Approval, Capture, Journal, Operation, StructuredInput},
    ObjectRef, Selection,
};
use serde_json::json;
use sha2::{Digest, Sha256};

#[test]
fn restricted_figures_join_only_the_authorized_relationship_graph() {
    let (_dir, mut store, input) = fixture();
    let ctx = &input.context;
    let head = store.author_head(ctx, || true).unwrap();
    let mut run = |operation| {
        let request = Journal {
            destination: "d".repeat(64),
            view: "world".into(),
            operation,
        };
        store.journal(ctx, head, request, || true).unwrap()
    };
    run(Operation::Import {
        source: String::new(),
        digest: format!("{:x}", Sha256::digest(b"")),
    });
    let object = |id: &str| ObjectRef {
        source_id: id.repeat(64),
        object_id: id.repeat(64),
        revision: id.repeat(64),
        representation: "text".into(),
    };
    let recorded = "2025-01-01T00:00:00Z";
    for (id, from, relation, to) in [
        ("1", "주성엔지니어링", "supplies", "SK하이닉스"),
        ("2", "Solana", "interoperates with", "Ethereum"),
    ] {
        let manifest = run(Operation::Manifest {});
        let source = format!("{from} {relation} {to}.");
        run(Operation::Commit {
            promote: false,
            chat: false,
            generation: manifest["generation"].as_i64().unwrap(),
            stamp: manifest["stamp"].as_str().unwrap().into(),
            fingerprint: id.repeat(64),
            restricted: false,
            capture: Some(Capture {
                object: object(id),
                selection: Selection {
                    start: 0,
                    end: source.len() as u32,
                },
            }),
            change: json!({"author":ctx.viewer_id,"recordedAt":recorded,"edit":{
                "op":"save","requestId":id,"reviewed":true,"available":true,"title":"Synthetic",
                "source":source,"from":from,"relation":relation,"to":to
            }}),
        });
    }
    let query = |desktop| Operation::Query {
        desktop,
        chat: false,
        request: serde_json::from_value(json!({"mode":"neighborhood"})).unwrap(),
    };
    let public = run(query(false));
    let raw = r#"[
        {"entity":"주성엔지니어링","symbol":"036930","venue":"XKOS","period":"2024-Q1","metric":"매출액","value":"1.250","unit":"통화","currency":"KRW","lang":"ko","scale":"억","scope":"group","basis":"reported"},
        {"entity":"SK하이닉스","symbol":"000660","venue":"XKRX","period":"2024-Q1","metric":"revenue","value":"12","unit":"KRW","currency":"KRW","scope":"group","basis":"reported"},
        {"entity":"Solana","symbol":"SOL","instrument":"crypto","period":"2024-Q1","metric":"tvl","value":"13","unit":"USD","currency":"USD","scope":"network","basis":"reported"}
    ]"#;
    let ingest = |approval| Operation::Structured {
        chat: false,
        generation: 3,
        input: StructuredInput {
            raw: raw.into(),
            connector: None,
            rank: None,
            url: None,
            publisher: None,
            title: None,
        },
        approval,
    };
    let preview = run(ingest(None));
    assert_eq!(preview["batch"]["figures"].as_array().unwrap().len(), 3);
    let change = |id: &str, from: &str, metric: &str, source: &str, to: &str| {
        json!({"author":ctx.viewer_id,"recordedAt":recorded,"object":object(id),"edit":{
            "op":"save","requestId":id,"reviewed":true,"available":true,
            "source":source,"start":0,"end":source.len(),"from":from,"to":to,
            "relation":metric,"title":format!("2024-Q1 · {metric}")
        }})
    };
    run(ingest(Some(Approval {
        review: preview["review"].as_str().unwrap().into(),
        changes: vec![
            change("3", "036930", "revenue", "1.250", "125000000 KRW"),
            change("4", "000660", "revenue", "12", "12 KRW"),
            change("5", "SOL", "tvl", "13", "13 USD"),
        ],
    })));

    let desktop = run(query(true));
    assert_eq!(desktop["entityCount"], 4);
    let hits = desktop["hits"].as_array().unwrap();
    let hit = |from| hits.iter().find(|h| h["from"] == from).unwrap();
    let supply = hit("주성엔지니어링");
    assert_eq!(hit("036930")["fromId"], supply["fromId"]);
    assert_eq!(hit("000660")["fromId"], supply["toId"]);
    assert_eq!(hit("SOL")["fromId"], hit("Solana")["fromId"]);
    assert_eq!(hit("SOL")["observation"]["measurement"]["metric"], "tvl");
    for (symbol, mic) in [("036930", "XKOS"), ("000660", "XKRX")] {
        let listing = &hit(symbol)["identifiers"]["listing"];
        assert_eq!(listing["ticker"], symbol);
        assert_eq!(listing["mic"], mic);
    }
    let revenue = hit("036930");
    assert_eq!(revenue["observation"]["value"]["value"], "125000000");
    assert_eq!(revenue["excerpt"], "1.250");
    assert_eq!(revenue["citation"]["cell"]["pointer"], "/0/value");
    assert!(revenue["rawRow"]
        .as_array()
        .unwrap()
        .contains(&json!({"name":"symbol","value":"036930"})));
    assert_eq!(revenue["authorityRank"], 10);
    assert_eq!(revenue["originTaintJson"], json!(["custom_connection"]));

    let follow_up = |ticker: &str| {
        Operation::Structured {chat:false,
        generation: 4,
        input: StructuredInput {
            raw: format!("symbol,period,metric,value,unit,currency,scope,basis\n{ticker},2024-Q1,revenue,5,KRW,KRW,group,reported"),
            connector: None,
            rank: None,
            url: None,
            publisher: None,
            title: None,
        },
        approval: None,
    }
    };
    let next = run(follow_up("036930"));
    assert_eq!(
        next["batch"]["figures"][0]["subject"]["assetId"],
        revenue["observation"]["measurement"]["assetId"]
    );
    assert_eq!(next["conflicts"], json!(["contested"]));
    let restricted = run(query(false));
    assert_eq!(restricted["restrictedRefs"].as_array().unwrap().len(), 3);
    for key in ["hits", "nodes", "edges"] {
        assert_eq!(restricted[key], public[key]);
    }
}

#[test]
fn chat_cut_reads_both_authenticated_markers_but_never_private_or_withdrawn_roots() {
    let (dir, mut store, input) = fixture();
    let ctx = &input.context;
    let head = store.author_head(ctx, || true).unwrap();
    let mut run = |operation| {
        let request = Journal {
            destination: "d".repeat(64),
            view: "world".into(),
            operation,
        };
        store.journal(ctx, head, request, || true)
    };
    run(Operation::Import {
        source: String::new(),
        digest: format!("{:x}", Sha256::digest(b"")),
    })
    .unwrap();
    let commit = |manifest: &serde_json::Value, id: &str, previous: Option<&str>| {
        let source = "Aster supplies Beryl";
        let mut change = json!({"author":ctx.viewer_id,"recordedAt":"2025-01-01T00:00:00Z",
        "edit":{
            "op":"save","requestId":id,"reviewed":true,"available":true,"title":"Supply",
            "source":source,"from":"Aster","relation":"supplies","to":"Beryl"
        }});
        if let Some(prior) = previous {
            change["edit"]["previousRevisionId"] = json!(prior.repeat(64));
        }
        Operation::Commit {
            promote: false,
            chat: true,
            generation: manifest["generation"].as_i64().unwrap(),
            stamp: manifest["stamp"].as_str().unwrap().into(),
            fingerprint: id.repeat(64),
            restricted: true,
            capture: Some(Capture {
                object: ObjectRef {
                    source_id: id.repeat(64),
                    object_id: id.repeat(64),
                    revision: id.repeat(64),
                    representation: "text".into(),
                },
                selection: Selection {
                    start: 0,
                    end: source.len() as u32,
                },
            }),
            change,
        }
    };
    let manifest = run(Operation::Manifest {}).unwrap();
    run(commit(&manifest, "1", None)).unwrap();
    let query = |chat, as_of: Option<&str>| Operation::Query {
        desktop: false,
        chat,
        request: serde_json::from_value(json!({"mode":"neighborhood","asOf":as_of})).unwrap(),
    };
    let cutoff = Some("2025-01-01T00:00:00Z");
    let chat = run(query(true, cutoff)).unwrap();
    assert_eq!(chat["hits"][0]["originTaintJson"], json!(["chat_authored"]));
    assert_eq!(chat["timeBasis"], "recorded_at");
    assert_eq!(run(query(false, None)).unwrap()["hits"], json!([]));
    assert_eq!(
        run(query(true, Some("2024-12-31T23:59:59Z"))).unwrap()["hits"],
        json!([])
    );
    let db = rusqlite::Connection::open(dir.path().join("world.db")).unwrap();
    let read = |seq| -> serde_json::Value {
        let body: String = db
            .query_row(
                "SELECT body FROM world_revision WHERE seq=?",
                [seq],
                |row| row.get(0),
            )
            .unwrap();
        serde_json::from_str(&body).unwrap()
    };
    let replace = |seq: i64, body: &serde_json::Value| {
        let body = body.to_string();
        let checksum = format!("{:x}", Sha256::digest(body.as_bytes()));
        db.execute(
            "UPDATE world_revision SET body=?,checksum=? WHERE seq=?",
            rusqlite::params![body, checksum, seq],
        )
        .unwrap();
    };
    let mut legacy = read(1);
    assert_eq!(legacy["chatAuthored"], true);
    assert!(legacy.get("chatScope").is_none());
    legacy.as_object_mut().unwrap().remove("chatAuthored");
    legacy["chatScope"] = json!("a".repeat(64));
    replace(1, &legacy);
    assert_eq!(run(query(true, cutoff)).unwrap()["hits"], chat["hits"]);
    let manifest = run(Operation::Manifest {}).unwrap();
    run(commit(&manifest, "2", Some("1"))).unwrap();
    let original = read(2);
    for key in [
        "chatAuthored",
        "chatScope",
        "trace",
        "figure",
        "importDigest",
        "importSource",
        "lens",
    ] {
        let mut body = original.clone();
        match key {
            "chatAuthored" => {
                body.as_object_mut().unwrap().remove(key);
            }
            "lens" => body["edit"][key] = json!({}),
            _ => body[key] = json!({}),
        }
        replace(2, &body);
        let page = run(Operation::Page {
            after: 0,
            generation: None,
        })
        .unwrap();
        assert_eq!(page["changes"][0]["chatAuthored"], true);
        assert!(page["changes"][1].get("chatAuthored").is_none(), "{key}");
        assert_eq!(
            page["changes"][1].get("legacyPrivate").is_some(),
            key == "chatAuthored"
        );
        let result = run(query(true, None)).unwrap();
        assert_eq!(result["hits"], json!([]));
        assert_eq!(result["restrictedRefs"], json!([]));
        let manifest = run(Operation::Manifest {}).unwrap();
        assert!(
            matches!(
                run(commit(&manifest, "3", Some("2"))),
                Err(loupist_knowledge::Error::Denied)
            ),
            "{key}"
        );
    }
    let mut successor = original;
    successor["recordedAt"] = json!("2025-02-01T00:00:00Z");
    replace(2, &successor);
    assert_eq!(
        run(query(true, cutoff)).unwrap()["hits"][0]["revisionId"],
        "1".repeat(64)
    );
    assert_eq!(
        run(query(true, None)).unwrap()["hits"][0]["revisionId"],
        "2".repeat(64)
    );
    let manifest = run(Operation::Manifest {}).unwrap();
    run(Operation::Commit {
        chat: true,
        promote: false,
        restricted: true,
        capture: None,
        generation: manifest["generation"].as_i64().unwrap(),
        stamp: manifest["stamp"].as_str().unwrap().into(),
        fingerprint: "3".repeat(64),
        change: json!({"author":ctx.viewer_id,"recordedAt":"2025-03-01T00:00:00Z","edit":{
            "op":"remove","requestId":"3","revisionId":"2".repeat(64)
        }}),
    })
    .unwrap();
    assert_eq!(run(query(true, cutoff)).unwrap()["hits"], json!([]));
    assert_eq!(run(query(true, None)).unwrap()["hits"], json!([]));
}
