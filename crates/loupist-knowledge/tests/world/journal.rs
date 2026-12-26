use loupist_knowledge::{
    journal::{Approval, Capture, Journal, Operation, StructuredInput},
    ObjectRef, Selection,
};
use serde_json::json;
use sha2::{Digest, Sha256};

fn fixture() -> (
    tempfile::TempDir,
    loupist_knowledge::Store,
    loupist_knowledge::world::Publication,
) {
    super::fixture_for(loupist_knowledge::Owner::Project("fixture".into()))
}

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
            desktop: true,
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
        desktop: true,
        chat: false,
        request_id: None,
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
        Operation::Structured {desktop:true,chat:false,
        request_id: None,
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
fn project_saves_are_shared_but_historical_workspace_saves_require_review() {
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
            desktop: false,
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
    let manifest = run(Operation::Manifest {}).unwrap();
    run(commit(&manifest, "c", None)).unwrap();
    let mut forged = read(2);
    forged["promoted"] = json!(true);
    replace(2, &forged);
    let mut legacy = read(1);
    legacy["chatScope"] = json!("a".repeat(64));
    replace(1, &legacy);
    assert_eq!(
        run(query(true, cutoff)),
        Err(loupist_knowledge::Error::Storage)
    );
    let path = dir.path().join("world.db");
    drop(store);
    db.execute_batch(
        "DROP INDEX world_predecessor; DROP TABLE revision_access; PRAGMA user_version=5",
    )
    .unwrap();
    assert!(matches!(
        loupist_knowledge::Store::open(&path),
        Err(loupist_knowledge::Error::UpgradeRequired)
    ));
    let mut store = loupist_knowledge::Store::upgrade_stage(&path).unwrap();
    assert_eq!(read(1), legacy);
    assert_eq!(read(2), forged);
    let normalized: bool = db.query_row(
        "SELECT audience='desktop' AND NOT reviewable AND json_type(payload,'$.promoted') IS NULL
        FROM revision_access WHERE seq=2", [], |row| row.get(0)
    ).unwrap();
    assert!(normalized);
    let mut sibling = ctx.clone();
    sibling.workspace_id = "sibling".to_string();
    sibling.session_id = "another-session".to_string();
    let mut run = |operation| {
        store.journal(
            &sibling,
            head,
            Journal {
                destination: "d".repeat(64),
                view: "world".into(),
                operation,
            },
            || true,
        )
    };
    for time in [None, cutoff] {
        let result = run(query(true, time)).unwrap();
        assert_eq!(result["hits"], json!([]));
        assert_eq!(result["entityCount"], 0);
        assert_eq!(result["restrictedRefs"], json!([]));
    }
    let page = run(Operation::Page {
        after: 0,
        generation: None,
    })
    .unwrap();
    assert_eq!(page["changes"][0]["audience"], "desktop");
    assert_eq!(page["changes"][0]["canReview"], true);
    assert!(page["changes"][0].get("chatScope").is_none());
    let manifest = run(Operation::Manifest {}).unwrap();
    assert_eq!(
        run(commit(&manifest, "2", Some("1"))),
        Err(loupist_knowledge::Error::Denied)
    );
    run(commit(&manifest, "2", None)).unwrap();
    assert_eq!(
        run(query(true, None)).unwrap()["hits"][0]["revisionId"],
        "2".repeat(64)
    );
    let manifest = run(Operation::Manifest {}).unwrap();
    run(Operation::Commit {
        desktop: false,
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
    db.execute(
        "UPDATE revision_access SET audience='project', reviewable=0 WHERE seq=1",
        [],
    )
    .unwrap();
    assert_eq!(
        run(query(true, None)),
        Err(loupist_knowledge::Error::Storage)
    );
}

#[test]
fn journal_enforces_urlless_identity_third_name_conflict_and_durable_receipts() {
    let (_dir, mut store, input) = fixture();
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
    let object = |id: &str| ObjectRef {
        source_id: id.repeat(64),
        object_id: id.repeat(64),
        revision: id.repeat(64),
        representation: "text".into(),
    };
    let recorded = "2025-01-01T00:00:00Z";
    let figure_change = |id: &str,
                         from: &str,
                         metric: &str,
                         source: &str,
                         to: &str,
                         title: &str,
                         url: Option<&str>,
                         publisher: Option<&str>| {
        let mut edit = json!({
            "op":"save","requestId":id,"reviewed":true,"available":true,
            "source":source,"start":0,"end":source.len(),"from":from,"to":to,
            "relation":metric,"title":title
        });
        if let Some(doc_url) = url {
            edit["url"] = json!(doc_url);
        }
        if let Some(pub_name) = publisher {
            edit["publisher"] = json!(pub_name);
        }
        json!({"author":ctx.viewer_id,"recordedAt":recorded,"object":object(id),"edit":edit})
    };
    let commit_fig =
        |run: &mut dyn FnMut(Operation) -> loupist_knowledge::Result<serde_json::Value>,
         req_id: Option<&str>,
         raw: &str,
         title: Option<&str>,
         url: Option<&str>,
         publisher: Option<&str>,
         ids: &[&str]| {
            let manifest = run(Operation::Manifest {}).unwrap();
            let generation = manifest["generation"].as_i64().unwrap();
            let input = StructuredInput {
                raw: raw.into(),
                connector: None,
                rank: None,
                url: url.map(str::to_owned),
                publisher: publisher.map(str::to_owned),
                title: title.map(str::to_owned),
            };
            let preview = run(Operation::Structured {
                desktop: false,
                chat: true,
                request_id: req_id.map(str::to_owned),
                generation,
                input: StructuredInput {
                    raw: input.raw.clone(),
                    connector: None,
                    rank: None,
                    url: input.url.clone(),
                    publisher: input.publisher.clone(),
                    title: input.title.clone(),
                },
                approval: None,
            })
            .unwrap();
            let figures = preview["batch"]["figures"].as_array().unwrap();
            let mut changes = vec![];
            let mut next = 0;
            for (i, fig) in figures.iter().enumerate() {
                if preview["existingRevisions"]
                    .as_array()
                    .and_then(|arr| arr.get(i))
                    .is_some_and(|v| !v.is_null())
                {
                    continue;
                }
                let src = &raw[fig["start"].as_u64().unwrap() as usize
                    ..fig["end"].as_u64().unwrap() as usize];
                let from = fig["subject"]["symbol"]
                    .as_str()
                    .unwrap_or_else(|| fig["subject"]["name"].as_str().unwrap());
                let base_title = fig["title"].as_str().unwrap();
                let full_title = match title {
                    Some(extra) => {
                        let combined = format!("{base_title} · {extra}");
                        let mut end = 0;
                        for (idx, ch) in combined.char_indices() {
                            if idx + ch.len_utf8() > 512 {
                                break;
                            }
                            end = idx + ch.len_utf8();
                        }
                        combined[..end].trim_end().to_owned()
                    }
                    None => base_title.to_owned(),
                };
                changes.push(figure_change(
                    ids[next],
                    from,
                    fig["observation"]["measurement"]["metric"]
                        .as_str()
                        .unwrap(),
                    src,
                    fig["amount"].as_str().unwrap(),
                    &full_title,
                    url,
                    publisher,
                ));
                next += 1;
            }
            let result = run(Operation::Structured {
                desktop: false,
                chat: true,
                request_id: req_id.map(str::to_owned),
                generation,
                input,
                approval: Some(Approval {
                    review: preview["review"].as_str().unwrap().into(),
                    changes,
                }),
            })
            .unwrap();
            (preview, result)
        };

    // 1. URL-less figures with different documents must not collapse; identical doc identity deduplicates.
    let q3_raw = r#"[{"entity":"Aster","period":"2025-Q3","metric":"operating_income","value":"42.5","unit":"USD","currency":"USD","scope":"group","basis":"reported","lang":"en","scale":"million"}]"#;
    let (_, _) = commit_fig(
        &mut run,
        Some("batch-1"),
        q3_raw,
        Some("First"),
        None,
        Some("First"),
        &["1"],
    );
    let (another_preview, _) = commit_fig(
        &mut run,
        Some("batch-2"),
        q3_raw,
        Some("Another"),
        None,
        Some("Another"),
        &["2"],
    );
    assert!(another_preview.get("existingRevisions").is_none());
    let (no_pub_preview, _) = commit_fig(
        &mut run,
        Some("batch-3"),
        q3_raw,
        Some("First"),
        None,
        None,
        &["3"],
    );
    assert!(no_pub_preview.get("existingRevisions").is_none());
    let (dup_preview, _) = commit_fig(
        &mut run,
        Some("batch-4"),
        q3_raw,
        Some("First"),
        None,
        Some("First"),
        &[],
    );
    assert_eq!(dup_preview["existingRevisions"], json!(["1".repeat(64)]));

    // 2. Withdraw rev 1 and verify batch-4 (0-new-row dedup batch) still replays without reviving.
    let manifest = run(Operation::Manifest {}).unwrap();
    run(Operation::Commit {
        desktop: false,
        chat: true,
        promote: false,
        restricted: true,
        capture: None,
        generation: manifest["generation"].as_i64().unwrap(),
        stamp: manifest["stamp"].as_str().unwrap().into(),
        fingerprint: "9".repeat(64),
        change: json!({"author":ctx.viewer_id,"recordedAt":recorded,"edit":{
            "op":"remove","requestId":"rm-1","revisionId":"1".repeat(64)
        }}),
    })
    .unwrap();
    let manifest = run(Operation::Manifest {}).unwrap();
    let replayed = run(Operation::Structured {
        desktop: false,
        chat: true,
        request_id: Some("batch-4".into()),
        generation: manifest["generation"].as_i64().unwrap(),
        input: StructuredInput {
            raw: q3_raw.into(),
            connector: None,
            rank: None,
            url: None,
            publisher: Some("First".into()),
            title: Some("First".into()),
        },
        approval: None,
    })
    .unwrap();
    assert_eq!(replayed["replayed"], true);
    assert_eq!(replayed["revisionIds"], json!(["1".repeat(64)]));
    assert_eq!(replayed["existingRevisions"], json!(["1".repeat(64)]));
    assert_eq!(
        run(Operation::Structured {
            desktop: false,
            chat: true,
            request_id: Some("batch-4".into()),
            generation: manifest["generation"].as_i64().unwrap(),
            input: StructuredInput {
                raw: q3_raw.into(),
                connector: None,
                rank: None,
                url: None,
                publisher: Some("First".into()),
                title: Some("Changed".into()),
            },
            approval: None,
        }),
        Err(loupist_knowledge::Error::RequestConflict)
    );

    // 3. Duplicate edge receipt survives withdrawal and is readable via Operation::Receipt.
    let manifest = run(Operation::Manifest {}).unwrap();
    let edge_source = "Samsung Electronics supplies Beryl";
    run(Operation::Commit {
        desktop: false,
        chat: true,
        promote: false,
        restricted: true,
        generation: manifest["generation"].as_i64().unwrap(),
        stamp: manifest["stamp"].as_str().unwrap().into(),
        fingerprint: "e".repeat(64),
        capture: Some(Capture {
            object: object("4"),
            selection: Selection {
                start: 0,
                end: edge_source.len() as u32,
            },
        }),
        change: json!({"author":ctx.viewer_id,"recordedAt":recorded,"edit":{
            "op":"save","requestId":"edge-a","reviewed":true,"available":true,"title":"Edge",
            "source":edge_source,"from":"Samsung Electronics","relation":"supplies","to":"Beryl"
        }}),
    })
    .unwrap();
    let manifest = run(Operation::Manifest {}).unwrap();
    run(Operation::Deduplicate {
        generation: manifest["generation"].as_i64().unwrap(),
        stamp: manifest["stamp"].as_str().unwrap().into(),
        request: "edge-b".into(),
        fingerprint: "f".repeat(64),
        revision_id: "4".repeat(64),
    })
    .unwrap();
    let manifest = run(Operation::Manifest {}).unwrap();
    run(Operation::Commit {
        desktop: false,
        chat: true,
        promote: false,
        restricted: true,
        capture: None,
        generation: manifest["generation"].as_i64().unwrap(),
        stamp: manifest["stamp"].as_str().unwrap().into(),
        fingerprint: "d".repeat(64),
        change: json!({"author":ctx.viewer_id,"recordedAt":recorded,"edit":{
            "op":"remove","requestId":"rm-edge","revisionId":"4".repeat(64)
        }}),
    })
    .unwrap();
    let receipt = run(Operation::Receipt {
        request: "edge-b".into(),
    })
    .unwrap();
    assert_eq!(
        receipt,
        json!({"fingerprint": "f".repeat(64), "revisionId": "4".repeat(64)})
    );

    // 4. Cross-commit 3rd name conflict after journal rebuild.
    let sk_en = r#"[{"entity":"SK hynix","ticker":"000660","venue":"XKRX","period":"2021-Q1","metric":"operating_income","value":"11","unit":"USD","currency":"USD","scope":"group","basis":"reported"}]"#;
    let sk_ko = r#"[{"entity":"SK하이닉스","ticker":"000660","venue":"XKRX","period":"2021-Q2","metric":"operating_income","value":"22","unit":"USD","currency":"USD","scope":"group","basis":"reported"}]"#;
    let lg_ko = r#"[{"entity":"엘지화학","ticker":"000660","venue":"XKRX","period":"2021-Q3","metric":"operating_income","value":"33","unit":"USD","currency":"USD","scope":"group","basis":"reported"}]"#;
    commit_fig(
        &mut run,
        Some("sk-en"),
        sk_en,
        Some("SK1"),
        None,
        Some("SK"),
        &["5"],
    );
    commit_fig(
        &mut run,
        Some("sk-ko"),
        sk_ko,
        Some("SK2"),
        None,
        Some("SK"),
        &["6"],
    );
    let manifest = run(Operation::Manifest {}).unwrap();
    let conflict = run(Operation::Structured {
        desktop: false,
        chat: true,
        request_id: Some("lg-ko".into()),
        generation: manifest["generation"].as_i64().unwrap(),
        input: StructuredInput {
            raw: lg_ko.into(),
            connector: None,
            rank: None,
            url: None,
            publisher: Some("LG".into()),
            title: Some("LG3".into()),
        },
        approval: None,
    })
    .unwrap();
    assert_eq!(conflict["batch"]["figures"], json!([]));
    assert_eq!(conflict["batch"]["issues"][0]["field"], "subject");

    // 5. Same-URL dedup must retain a new issuer alias so a 3rd name still conflicts.
    let sk_url_en = r#"[{"entity":"SK hynix","ticker":"000660","venue":"XKRX","period":"2025-Q1","metric":"operating_income","value":"42.5","unit":"USD","currency":"USD","scope":"group","basis":"reported","lang":"en","scale":"million"}]"#;
    let sk_url_ko = r#"[{"entity":"SK하이닉스","ticker":"000660","venue":"XKRX","period":"2025-Q1","metric":"operating_income","value":"42.5","unit":"USD","currency":"USD","scope":"group","basis":"reported","lang":"en","scale":"million"}]"#;
    let lg_url_ko = r#"[{"entity":"엘지화학","ticker":"000660","venue":"XKRX","period":"2025-Q3","metric":"operating_income","value":"33","unit":"USD","currency":"USD","scope":"group","basis":"reported"}]"#;
    let (sk_url_p1, _) = commit_fig(
        &mut run,
        Some("sk-url-en"),
        sk_url_en,
        Some("First"),
        Some("https://example.org/doc"),
        None,
        &["7"],
    );
    assert!(sk_url_p1.get("existingRevisions").is_none());
    let (sk_url_p2, _) = commit_fig(
        &mut run,
        Some("sk-url-ko"),
        sk_url_ko,
        Some("First"),
        Some("https://example.org/doc"),
        None,
        &["8"],
    );
    assert!(sk_url_p2.get("existingRevisions").is_none());
    let (sk_url_dup, _) = commit_fig(
        &mut run,
        Some("sk-url-ko-dup"),
        sk_url_ko,
        Some("First"),
        Some("https://example.org/doc"),
        None,
        &[],
    );
    assert_eq!(sk_url_dup["existingRevisions"], json!(["8".repeat(64)]));
    let manifest = run(Operation::Manifest {}).unwrap();
    let url_conflict = run(Operation::Structured {
        desktop: false,
        chat: true,
        request_id: Some("lg-url-ko".into()),
        generation: manifest["generation"].as_i64().unwrap(),
        input: StructuredInput {
            raw: lg_url_ko.into(),
            connector: None,
            rank: None,
            url: Some("https://example.org/doc".into()),
            publisher: None,
            title: Some("First".into()),
        },
        approval: None,
    })
    .unwrap();
    assert_eq!(url_conflict["batch"]["figures"], json!([]));
    assert_eq!(url_conflict["batch"]["issues"][0]["field"], "subject");

    // 6. Distinct URL-less 241-byte Korean titles that truncate identically must not collapse.
    let prefix = "2025년 1분기 연결 재무제표 및 영업실적 공시 자료 한국채택국제회계기준에 따른 사업 부문별 손익과 부문 간 거래 및 주요 회계처리에 대한 상세 설명 자료 및 주석 첨부 문서";
    let title_prelim = format!("{prefix} (잠정)");
    let title_final = format!("{prefix} (확정)");
    let long_raw = r#"[{"entity":"Aster","period":"2025-Q1","metric":"operating_income","value":"42.5","unit":"USD","currency":"USD","scope":"group","basis":"reported","lang":"en","scale":"million"}]"#;
    let (prelim_p, _) = commit_fig(
        &mut run,
        Some("long-prelim"),
        long_raw,
        Some(&title_prelim),
        None,
        Some("Aster"),
        &["a"],
    );
    assert!(prelim_p.get("existingRevisions").is_none());
    let (final_p, _) = commit_fig(
        &mut run,
        Some("long-final"),
        long_raw,
        Some(&title_final),
        None,
        Some("Aster"),
        &["b"],
    );
    assert!(final_p.get("existingRevisions").is_none());
    let (final_dup, _) = commit_fig(
        &mut run,
        Some("long-final-dup"),
        long_raw,
        Some(&title_final),
        None,
        Some("Aster"),
        &[],
    );
    assert_eq!(final_dup["existingRevisions"], json!(["b".repeat(64)]));
}

#[test]
fn chat_paths_and_ppr_keep_four_project_hops_without_desktop_shortcuts() {
    let (_dir, mut store, input) = fixture();
    let ctx = &input.context;
    let head = store.author_head(ctx, || true).unwrap();
    let mut run = |operation| {
        store
            .journal(
                ctx,
                head,
                Journal {
                    destination: "d".repeat(64),
                    view: "world".into(),
                    operation,
                },
                || true,
            )
            .unwrap()
    };
    run(Operation::Import {
        source: String::new(),
        digest: format!("{:x}", Sha256::digest(b"")),
    });
    for (id, from, to, chat) in [
        ("1", "Aster", "Beryl", true),
        ("2", "Beryl", "Cobalt", true),
        ("3", "Cobalt", "Delta", true),
        ("4", "Delta", "Ember", true),
        ("5", "Aster", "Ember", false),
    ] {
        let manifest = run(Operation::Manifest {});
        let source = format!("{from} supplies {to}.");
        run(Operation::Commit {
            desktop: !chat,
            promote: false,
            chat,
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
            change: json!({"author":ctx.viewer_id,"recordedAt":"2025-01-01T00:00:00Z","edit":{
                "op":"save","requestId":id,"reviewed":true,"available":true,"title":"Supply",
                "source":source,"from":from,"relation":"supplies","to":to
            }}),
        });
    }
    let paths = |desktop, hops| Operation::Query {
        desktop,
        chat: !desktop,
        request: serde_json::from_value(
            json!({"mode":"paths","from":"Aster","to":"Ember","hops":hops}),
        )
        .unwrap(),
    };
    assert_eq!(run(paths(true, 1))["hits"][0]["revisionId"], "5".repeat(64));
    assert_eq!(run(paths(false, 3))["hits"], json!([]));
    let path = run(paths(false, 4));
    assert_eq!(path["hits"].as_array().unwrap().len(), 4);
    for (i, row) in path["hits"].as_array().unwrap().iter().enumerate() {
        assert_eq!(
            row["citation"]["revisionId"],
            (i + 1).to_string().repeat(64)
        );
        assert_eq!(row["originTaintJson"], json!(["chat_authored"]));
    }
    let recall = |chat| Operation::Query {
        desktop: false,
        chat,
        request: serde_json::from_value(json!({"mode":"ppr","query":"Aster","hops":4})).unwrap(),
    };
    let ranked = run(recall(true));
    let hits = ranked["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 4);
    assert!(hits
        .iter()
        .any(|row| row["revisionId"] == "4".repeat(64) && row["score"].as_f64().unwrap() > 0.));
    assert_eq!(run(recall(false))["hits"], json!([]));
}
