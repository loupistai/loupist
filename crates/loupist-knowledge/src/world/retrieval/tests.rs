use super::*;
use std::time::Instant;

fn assertion(n: usize, from: usize, to: usize) -> Fact {
    Fact {
        promoted: false,
        can_review: false,
        checksum: format!("{n:064x}"),
        span: format!("span{n}"),
        citation: Citation {
            revision_id: format!("{n:064x}"),
            byte_start: 0,
            byte_end: 10,
            selected_digest: digest(b"production"),
            cell: None,
        },
        recorded_at: "2026-01-01T00:00:00Z".into(),
        from: format!("Issuer{from}"),
        to: format!("Issuer{to}"),
        relation: "supplies".into(),
        title: "Semiconductors".into(),
        url: None,
        raw_row: None,
        identifiers: None,
        excerpt: "production".into(),
        rank: AuthorityTier::UnverifiedPaste,
        origins: BTreeSet::from([Origin::Source(TaintClass::ThirdPartyText)]),
        observation: None,
        aliases: vec![],
        name_only: false,
    }
}

fn entry(facts: Facts) -> Entry {
    let len = facts.len() as i64;
    let graph = Arc::new(WorldCsr::build(facts, &[]).unwrap());
    let mut index = Index::new().unwrap();
    index.update(&graph).unwrap();
    Entry {
        cut: Cut {
            grant_epoch: "fixture".into(),
            workspace_aliases: vec![],
            principal: "fixture".into(),
            scope: "local".into(),
            destination: "test".into(),
            config: (1, 1),
            reader: Reader::Desktop,
            as_of: None,
            valid_at: None,
        },
        stamp: Stamp {
            sequence: len,
            external: 1,
            local: 0,
            generation: 1,
        },
        index,
        restricted: vec![],
        graph,
    }
}
fn read(e: &Entry, q: Value) -> Value {
    e.page(&serde_json::from_value(q).unwrap()).unwrap()
}

#[test]
fn script_runs_and_bm25_are_local_to_the_cut() {
    let mut row = assertion(1, 1, 2);
    row.from = "臺灣積體電路 SK하이닉스".into();
    row.excerpt = "電機メーカー Straße société inversión".into();
    let facts = BTreeMap::from([(1, row), (2, assertion(2, 2, 3))]);
    let graph = WorldCsr::build(facts, &[]).unwrap();
    let mut index = Index::new().unwrap();
    index.update(&graph).unwrap();
    for q in [
        "台湾积体",
        "臺灣",
        "하이닉",
        "メーカー",
        "電機",
        "STRASSE",
        "societe",
        "inversion",
        "ＳＫ",
    ] {
        let result = index.search(q, 4).unwrap();
        assert_eq!(
            result.iter().map(|hit| hit.seq).collect::<Vec<_>>(),
            vec![1],
            "{q}"
        );
    }
    let scores = |index: &Index| index.search("societe", 4).unwrap()[0].bm25;
    let baseline = scores(&index);
    let mut other = Index::new().unwrap();
    let hidden = (3..256)
        .map(|n| {
            let mut row = assertion(n, 2, n);
            row.excerpt = "societe hidden".into();
            (n as i64, row)
        })
        .collect();
    other
        .update(&WorldCsr::build(hidden, &[]).unwrap())
        .unwrap();
    assert_eq!(scores(&index), baseline);
    let remaining = BTreeMap::from([(2, assertion(2, 2, 3))]);
    index
        .update(&WorldCsr::build(remaining, &[]).unwrap())
        .unwrap();
    assert!(index.search("societe", 4).unwrap().is_empty());
}

#[test]
fn collapse_precedes_paging_and_dense_drilldown_is_bounded() {
    for count in [131, 499, 500, 501] {
        let facts = (1..=count * 4)
            .map(|i| (i as i64, assertion(i, 0, 1 + i % (count - 1))))
            .collect();
        let e = entry(facts);
        let page = read(&e, json!({"mode":"neighborhood"}));
        let nodes = page["nodes"].as_array().unwrap();
        let size =
            |p: &Value| p["nodes"].as_array().unwrap().len() + p["edges"].as_array().unwrap().len();
        assert_eq!(page["entityCount"], count);
        assert_eq!(page["collapsed"], count >= 500);
        assert!(size(&page) <= 350);
        if count < 500 {
            assert_eq!(nodes.len(), 120);
            assert_eq!(size(&page), 350);
            assert_eq!(page["canvas"], json!({"cursor":120,"truncated":true}));
        } else {
            assert_eq!(nodes[0]["kind"], "supernode");
            let small = read(&e, json!({"mode":"neighborhood","limit":1}));
            assert_eq!(small["nodes"][0], nodes[0]);
            let drill = read(
                &e,
                json!({"mode":"neighborhood","communityId":nodes[0]["communityId"],"viewMode":"grouped"}),
            );
            assert_eq!(drill["collapsed"], false);
            assert_eq!(drill["nodes"][0]["kind"], "entity");
            assert!(size(&drill) <= 350);
            assert_eq!(read(&e, json!({"mode":"neighborhood"})), page);
        }
    }
}

#[test]
fn overview_pages_nodes_independently_of_evidence_and_honors_all_nodes() {
    let mut q = json!({"mode":"neighborhood","canvasLimit":500,"limit":150});
    let e = entry((1..300).map(|i| (i as i64, assertion(i, 0, i))).collect());
    let page = read(&e, q.clone());
    assert_eq!(page["collapsed"], false);
    assert_eq!(page["nodes"].as_array().unwrap().len(), 300);
    assert_eq!(page["edges"].as_array().unwrap().len(), 299);
    assert_eq!(page["canvas"], json!({"cursor":null,"truncated":false}));
    assert_eq!(page["hits"].as_array().unwrap().len(), 150);
    assert_eq!(page["cursor"], 150);

    let e = entry((1..502).map(|i| (i as i64, assertion(i, 0, i))).collect());
    q["viewMode"] = json!("all");
    let first = read(&e, q.clone());
    assert_eq!(first["collapsed"], false);
    assert_eq!(first["nodes"].as_array().unwrap().len(), 500);
    assert_eq!(first["canvas"], json!({"cursor":500,"truncated":true}));
    q["cursor"] = first["canvas"]["cursor"].clone();
    let last = read(&e, q);
    assert_eq!(last["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(last["canvas"], json!({"cursor":null,"truncated":false}));
}

#[test]
fn degree_counts_distinct_peers_without_dropping_cited_facts() {
    let mut amount = assertion(5, 1, 0);
    amount.to = "123 USD".into();
    let e = entry(BTreeMap::from([
        (1, assertion(1, 1, 2)),
        (2, assertion(2, 2, 1)),
        (3, assertion(3, 3, 1)),
        (4, assertion(4, 1, 1)),
        (5, amount),
    ]));
    let page = read(&e, json!({"mode":"neighborhood","from":"Issuer1"}));
    assert_eq!(page["nodes"][0]["degree"], 2);
    assert_eq!(page["nodes"][0]["evidenceCount"], 5);
    assert_eq!(page["edges"].as_array().unwrap().len(), 3);
}

#[test]
fn search_resumes_before_a_hit_would_lose_its_endpoints() {
    let mut facts = BTreeMap::new();
    for i in 0..76 {
        let a = 4 * i;
        let mut bridge = assertion(i, a, a + 1);
        bridge.relation = "bridge".into();
        facts.insert(i as i64, bridge);
        for j in 0..4 {
            let n = 100 + a + j;
            let endpoint = a + j % 2;
            facts.insert(n as i64, assertion(n, endpoint, endpoint + 2));
        }
    }
    let e = entry(facts);
    let mut q = json!({"mode":"search","query":"bridge","limit":150});
    let first = read(&e, q.clone());
    assert_eq!(first["canvas"], json!({"cursor":75,"truncated":true}));
    assert_eq!(first["hits"].as_array().unwrap().len(), 75);
    assert_eq!(first["nodes"].as_array().unwrap().len(), 150);
    q["cursor"] = first["cursor"].clone();
    let last = read(&e, q);
    assert_eq!(last["canvas"], json!({"cursor":null,"truncated":false}));
    assert_eq!(last["hits"].as_array().unwrap().len(), 1);
    assert_eq!(last["nodes"].as_array().unwrap().len(), 2);
}

#[test]
fn focused_pages_keep_the_origin_and_every_directed_edge_across_the_node_limit() {
    let e = entry((1..=160).map(|i| (i as i64, assertion(i, 0, i))).collect());
    let origin = read(&e, json!({"mode":"neighborhood"}))["hits"][0]["fromId"].clone();
    let mut request = json!({"mode":"neighborhood","from":origin,"limit":150});
    let first = read(&e, request.clone());
    assert_eq!(first["nodes"].as_array().unwrap().len(), 150);
    assert_eq!(first["nodes"][0]["id"], origin);
    assert_eq!(first["edges"].as_array().unwrap().len(), 149);
    assert_eq!(first["cursor"], 149);
    request["cursor"] = first["cursor"].clone();
    request["generation"] = first["generation"].clone();
    let next = read(&e, request);
    assert_eq!(next["nodes"][0]["id"], origin);
    assert_eq!(next["edges"].as_array().unwrap().len(), 11);
    assert!(next["cursor"].is_null());
    let path = read(&e, json!({"mode":"paths","from":origin,"to":"Issuer160"}));
    assert_eq!(path["edges"][0]["from"], origin);
    assert_eq!(path["nodes"][1]["label"], "Issuer160");

    let compare = read(
        &e,
        json!({"mode":"compare","from":origin,"to":"Issuer160","limit":150}),
    );
    assert_eq!(compare["nodes"].as_array().unwrap().len(), 150);
    assert_eq!(compare["edges"].as_array().unwrap().len(), 148);
    assert_eq!(compare["cursor"], 148);
}

#[test]
fn directed_evidence_and_two_hop_recall() {
    let e = entry(BTreeMap::from([
        (1, assertion(1, 1, 2)),
        (2, assertion(2, 2, 3)),
        (3, assertion(3, 4, 2)),
    ]));
    let hits = |q| read(&e, q)["hits"].as_array().unwrap().clone();
    let path = hits(json!({"mode":"paths","from":"Issuer1","to":"Issuer3"}));
    assert_eq!(path.len(), 2);
    assert_eq!(path[1]["citation"]["revisionId"], format!("{:064x}", 2));
    assert!(hits(json!({"mode":"paths","from":"Issuer3","to":"Issuer1"})).is_empty());
    let ppr = hits(json!({"mode":"ppr","query":"Issuer1"}));
    assert!(ppr
        .iter()
        .any(|h| h["to"] == "Issuer3" && h["score"].as_f64().unwrap() > 0.));
    let comparison = read(
        &e,
        json!({"mode":"compare","from":"Issuer1","to":"Issuer4"}),
    );
    assert_eq!(comparison["sharedNeighbors"], json!([path[0]["toId"]]));
    assert_eq!(comparison["sharedRelations"], json!(["supplies"]));
}

#[test]
#[ignore = "release benchmark, 50k entities / 100k assertions"]
fn warm_world_pages() {
    let n = 50_000;
    let facts = (0..n)
        .flat_map(|i| {
            [(i + 1) % n, (i * 4051 + 137) % n]
                .into_iter()
                .enumerate()
                .map(move |(j, to)| {
                    let id = 2 * i + j + 1;
                    (id as i64, assertion(id, i, to))
                })
        })
        .collect();
    let start = Instant::now();
    let e = entry(facts);
    eprintln!("cold FTS + CSR {:?}", start.elapsed());
    assert_eq!(e.graph.entities.len(), n);
    assert_eq!(e.graph.assertions.len(), 2 * n);
    for mode in ["neighborhood", "ppr"] {
        let mut samples = vec![];
        for i in 0..101 {
            let query = if mode == "ppr" {
                json!({"mode":mode,"query":format!("Issuer{}",i*397)})
            } else {
                json!({"mode":mode})
            };
            let start = Instant::now();
            let page = read(&e, query);
            std::hint::black_box(serde_json::to_vec(&page).unwrap());
            if i > 0 {
                samples.push(start.elapsed());
            }
            assert!(!page["hits"].as_array().unwrap().is_empty());
        }
        samples.sort();
        eprintln!("{mode}: median {:?}, p95 {:?}", samples[49], samples[94]);
    }
}

#[test]
fn comparison_keeps_periods_currency_and_metric_definitions_separate() {
    let observation = |n, asset, metric: &str, year, currency: &str| {
        let mut f = assertion(n, asset, 0);
        f.relation = metric.into();
        f.observation=Some(serde_json::from_value(json!({
            "version":1,"complete":true,"value":{"value":n.to_string(),"scale":0},
            "measurement":{"assetId":format!("asset{asset}"),"metric":metric,"startUs":year,"endUs":year+1,
            "basis":"GAAP","measurementScope":"group","unit":"money","denomination":{"currency":currency}}
        })).unwrap());
        f
    };
    let e = entry(BTreeMap::from([
        (1, observation(1, 1, "revenue", 2024, "USD")),
        (2, observation(2, 2, "revenue", 2024, "USD")),
        (3, observation(3, 1, "revenue", 2023, "USD")),
        (4, observation(4, 2, "revenue", 2023, "EUR")),
        (5, observation(5, 2, "non-gaap:revenue", 2023, "USD")),
    ]));
    let page = read(
        &e,
        json!({"mode":"compare","from":"Issuer1","to":"Issuer2"}),
    );
    assert_eq!(
        page["alignedMetrics"],
        json!([{"left":format!("{:064x}",1),"right":format!("{:064x}",2)}])
    );
    assert_eq!(page["entityCount"], 2);
    let overview = read(&e, json!({"mode":"neighborhood","limit":2}));
    assert_eq!(overview["canvas"], json!({"cursor":null,"truncated":false}));
    assert_eq!(overview["cursor"], 2);
    let first = read(
        &e,
        json!({"mode":"neighborhood","from":"Issuer1","limit":1}),
    );
    assert_eq!(first["nodes"][0]["degree"], 0);
    assert_eq!(first["nodes"][0]["evidenceCount"], 2);
    assert_eq!(first["canvas"], json!({"cursor":1,"truncated":true}));
    let history = read(&e, json!({"mode":"neighborhood","from":"Issuer1"}));
    assert_eq!(history["hits"][0]["historical"], false);
    assert_eq!(history["hits"][1]["historical"], true);
    assert_eq!(
        read(&e, json!({"mode":"search","query":"매출액"}))["hits"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
}

#[test]
fn starter_aliases_merge_text_nodes_and_multi_word_search_prefers_all_terms() {
    let mut ko = assertion(1, 1, 2);
    ko.from = "삼성전자".into();
    ko.to = "HBM4".into();
    ko.relation = "develops".into();
    ko.excerpt = "삼성전자 HBM4 양산 계획".into();
    let mut en = assertion(2, 3, 4);
    en.from = "Samsung Electronics".into();
    en.to = "Foundry".into();
    en.relation = "data_center_revenue".into();
    en.excerpt = "Foundry roadmap update".into();
    let mut other = assertion(3, 5, 6);
    other.from = "OtherCorp".into();
    other.to = "Roadmap".into();
    other.relation = "updates".into();
    other.excerpt = "general roadmap note".into();
    let e = entry(BTreeMap::from([(1, ko), (2, en), (3, other)]));
    let ko_lookup = read(
        &e,
        json!({"mode":"neighborhood","from":"Samsung Electronics"}),
    );
    assert_eq!(ko_lookup["hits"].as_array().unwrap().len(), 2);
    let multi = read(&e, json!({"mode":"search","query":"Samsung roadmap"}));
    assert_eq!(multi["hits"][0]["revisionId"], format!("{:064x}", 2));
    let underscore = read(&e, json!({"mode":"search","query":"data center revenue"}));
    assert_eq!(underscore["hits"][0]["revisionId"], format!("{:064x}", 2));
}

#[test]
fn starter_issuer_id_redirects_only_when_bound_listing_is_unambiguous() {
    let edge = || {
        let mut f = assertion(1, 1, 2);
        f.from = "Samsung Electronics".into();
        f.to = "Beryl".into();
        f.relation = "supplies".into();
        f
    };
    let initial = entry(BTreeMap::from([(1, edge())]));
    let starter_from_id = read(&initial, json!({"mode":"neighborhood"}))["hits"][0]["fromId"]
        .as_str()
        .unwrap()
        .to_owned();

    let figure = |n: usize, ticker: &str, asset_id: &str| {
        let mut f = assertion(n, 3, 0);
        f.from = ticker.into();
        f.to = "10 USD".into();
        f.relation = "revenue".into();
        f.aliases = vec!["Samsung Electronics".into(), asset_id.into()];
        f.observation = Some(
            serde_json::from_value(json!({
                "version": 1,
                "complete": true,
                "value": { "value": "10", "scale": 0 },
                "measurement": {
                    "assetId": asset_id,
                    "metric": "revenue",
                    "startUs": 1,
                    "endUs": 2,
                    "basis": "reported",
                    "measurementScope": "group",
                    "unit": "money",
                    "denomination": { "currency": "USD" }
                }
            }))
            .unwrap(),
        );
        f
    };

    let bound = entry(BTreeMap::from([
        (1, edge()),
        (2, figure(2, "005930", "listing-005930")),
    ]));
    let hits = read(
        &bound,
        json!({"mode":"neighborhood","from":starter_from_id}),
    );
    assert_eq!(hits["hits"].as_array().unwrap().len(), 2);

    let ambiguous = entry(BTreeMap::from([
        (1, edge()),
        (2, figure(2, "005930", "listing-005930")),
        (3, figure(3, "005935", "listing-005935")),
    ]));
    for ticker in ["005930", "005935"] {
        let result = read(&ambiguous, json!({"mode":"neighborhood", "from":ticker}));
        assert_eq!(result["hits"].as_array().unwrap().len(), 1);
        assert_eq!(result["hits"][0]["from"], ticker);
    }
    let err = ambiguous
        .page(
            &serde_json::from_value(json!({"mode":"neighborhood","from":starter_from_id})).unwrap(),
        )
        .unwrap_err();
    assert_eq!(err, Error::EntityNotFound);

    // A listing redirect must never overwrite or hide a real issuer-level primary node.
    let issuer_node = || {
        let mut f = figure(4, "Samsung Electronics", "issuer-direct");
        f.aliases = vec!["Samsung Electronics".into()];
        f
    };
    let issuer_id = crate::ingest::starter_issuer_id("Samsung Electronics").unwrap();
    let real_issuer_node_id = digest(format!("asset:{issuer_id}").as_bytes());
    let mut issuer_primary = issuer_node();
    issuer_primary
        .observation
        .as_mut()
        .unwrap()
        .measurement
        .asset_id = issuer_id.clone();
    issuer_primary.aliases = vec!["Samsung Electronics".into(), issuer_id];
    let with_issuer_first = entry(BTreeMap::from([
        (1, issuer_primary),
        (2, figure(2, "005930", "listing-005930")),
    ]));
    let issuer_lookup = read(
        &with_issuer_first,
        json!({"mode":"neighborhood","from":real_issuer_node_id}),
    );
    assert_eq!(issuer_lookup["hits"].as_array().unwrap().len(), 1);
    assert_eq!(issuer_lookup["hits"][0]["fromId"], real_issuer_node_id);
}

#[test]
fn multilingual_claims_and_listing_figures_fold_before_edges_are_indexed() {
    let watches = vec![vec!["Glacier".into(), "GCR".into(), "氷河".into()]];
    for (ticker, name, alternate) in [
        ("005930", "삼성전자", "Samsung"),
        ("000660", "SK하이닉스", "SK hynix"),
        ("035420", "NAVER", "네이버"),
        ("NVDA", "NVIDIA", "엔비디아"),
        ("AMZN", "Amazon", "アマゾン"),
        ("GCR", "Glacier", "氷河"),
        ("VOW.DE", "Volkswagen Group", "VOW"),
    ] {
        let mut claim = assertion(1, 1, 2);
        claim.from = alternate.into();
        claim.to = ticker.into();
        let mut figure = assertion(2, 3, 4);
        figure.from = name.into();
        figure.aliases.push(ticker.into());
        figure.observation = Some(serde_json::from_value(json!({
            "version":1, "complete":true,"value":{"value":"10","scale":0},
            "measurement":{"assetId":"listing","metric":"revenue","startUs":1,"endUs":2,
                "basis":"reported","measurementScope":"group","unit":"money","denomination":{"currency":"USD"}}
        })).unwrap());
        let graph = WorldCsr::build(BTreeMap::from([(1, claim), (2, figure)]), &watches).unwrap();
        assert_eq!(graph.entities.len(), 1, "{name}");
        assert_eq!(graph.entities[0].facts.len(), 2);
        assert_eq!(graph.entities[0].degree, 0);
    }
    assert_eq!(
        crate::ingest::starter_issuer_id("005930"),
        crate::ingest::starter_issuer_id("삼성전자")
    );
    assert_eq!(
        crate::ingest::starter_issuer_id("VOW.DE"),
        crate::ingest::starter_issuer_id("VOW")
    );
}

#[test]
fn a_shared_group_prefix_cannot_choose_between_members() {
    let mut claim = assertion(1, 1, 2);
    claim.from = "Samsung".into();
    claim.to = "삼성전자".into();
    let mut other = assertion(2, 1, 2);
    other.from = "Samsung Life".into();
    other.to = "Samsung".into();
    let graph = WorldCsr::build(BTreeMap::from([(1, claim), (2, other)]), &[]).unwrap();
    assert_eq!(graph.entities.len(), 3);
}
