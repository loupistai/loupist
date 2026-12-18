use loupist_knowledge::{world::*, *};
use tempfile::TempDir;

mod journal;
mod performance;

fn key(id: &str, revision: u64) -> Reference {
    Reference {
        id: id.into(),
        revision,
    }
}

fn fact<T>(id: &str, value: T) -> Change<T> {
    Change {
        key: key(id, 1),
        value: Some(value),
    }
}

fn node(id: &str, citation: &str) -> Change<Node> {
    fact(
        id,
        Node {
            label: id.into(),
            citations: vec![key(citation, 1)],
        },
    )
}

fn edge(id: &str, from: &str, to: &str, citation: &str) -> Change<Relation> {
    fact(
        id,
        Relation {
            from: key(from, 1),
            to: key(to, 1),
            label: format!("cites {id}"),
            citations: vec![key(citation, 1)],
        },
    )
}

fn capture(store: &mut Store, ctx: &Context, route: &str, name: &str, body: &str) -> Pin {
    store.bind_route(&ctx.scope, route, Some("source")).unwrap();
    store.set_route_access(ctx, route, "source", true).unwrap();
    store
        .capture(
            ctx,
            route,
            ObjectRef {
                source_id: "source".into(),
                object_id: name.into(),
                revision: "v1".into(),
                representation: "text".into(),
            },
            body.as_bytes(),
            Selection {
                start: 0,
                end: body.len() as u32,
            },
        )
        .unwrap()
}

fn configure(store: &mut Store, ctx: &Context, base: i64, settings: Settings) {
    let draft_id = format!("d{base}");
    store
        .put_draft(
            ctx,
            &DraftPut {
                version: 1,
                request_id: format!("put{base}"),
                draft_id: draft_id.clone(),
                expected_revision: 0,
                base,
                intent: "Synthetic graph".into(),
                questions: vec![],
                proposal: Proposal::Edit(Document {
                    settings,
                    pins: vec![],
                }),
            },
        )
        .unwrap();
    let preview_hash = store.preview(ctx, &draft_id).unwrap().preview_hash;
    let apply = Apply {
        version: 1,
        request_id: format!("apply{base}"),
        draft_id,
        base,
        preview_hash,
    };
    store.confirm(ctx, &apply).unwrap();
    store.apply(ctx, &apply).unwrap();
}

fn fixture() -> (TempDir, Store, Publication) {
    fixture_for(Owner::StandaloneBot("bot".into()))
}

fn fixture_for(owner: Owner) -> (TempDir, Store, Publication) {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("world.db")).unwrap();
    let context = Context {
        scope: Scope {
            host_id: "remote".into(),
            owner,
        },
        viewer_id: "reader".into(),
        workspace_id: "workspace".into(),
        session_id: "session".into(),
        caller_key: "editor".into(),
        actor: Actor::User,
    };
    store
        .set_access(&context.scope, &context.viewer_id, true)
        .unwrap();
    configure(
        &mut store,
        &context,
        0,
        Settings::Fields(Definition {
            version: 1,
            fields: vec![Field {
                id: "note".into(),
                label: "Note".into(),
                kind: FieldKind::Text,
            }],
            view: None,
            operations: vec![],
        }),
    );
    let pin = capture(&mut store, &context, "shared", "note", "Synthetic");
    (
        dir,
        store,
        Publication {
            context,
            version: Version {
                config_revision: 1,
                publication: 5,
                authority: 9,
            },
            citations: vec![fact("source", Evidence::Passage(pin))],
            nodes: vec![
                node("a", "source"),
                node("b", "source"),
                node("c", "source"),
            ],
            edges: vec![
                edge("ab", "a", "b", "source"),
                edge("ac", "a", "c", "source"),
                edge("ba", "b", "a", "source"),
                edge("ca", "c", "a", "source"),
            ],
        },
    )
}

fn current(ctx: &Context, version: Version) -> bool {
    ctx.session_id == "session" && version.authority == 9
}

fn query(seeds: &[Reference]) -> Query<'_> {
    Query {
        seeds,
        hops: 3,
        max_nodes: 128,
        max_edges: 256,
    }
}

fn read(store: &mut Store, input: &Publication) -> Projection {
    World::build(store, input, current)
        .unwrap()
        .read(&query(&[key("a", 1)]), current)
        .unwrap()
}

#[test]
fn forbidden_routes_cannot_perturb_scores_budgets_or_bridge_to_public_nodes() {
    let (dir, mut store, mut input) = fixture();
    let clean = read(&mut store, &input);
    assert_eq!(
        clean
            .nodes
            .iter()
            .map(|n| n.key.id.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c"]
    );
    assert_eq!(clean.nodes[1].score, clean.nodes[2].score);
    assert!((clean.nodes[0].score - 5.0 / 9.0_f64).abs() < 0.000011);
    let secret = capture(&mut store, &input.context, "other", "private", "Private");
    input
        .citations
        .push(fact("private", Evidence::Passage(secret)));
    input
        .nodes
        .extend([node("aa", "private"), node("reachable", "source")]);
    input.edges.extend([
        edge("private-edge", "a", "reachable", "private"),
        edge("via", "a", "aa", "source"),
        edge("bridge", "aa", "reachable", "source"),
    ]);
    input.edges.reverse();
    input.nodes.reverse();
    let mut world = World::build(&mut store, &input, current).unwrap();
    let seeds = [key("a", 1), key("aa", 1)];
    assert_eq!(world.read(&query(&seeds), current).unwrap().nodes.len(), 5);
    let mut writer = Store::open(dir.path().join("world.db")).unwrap();
    writer
        .set_route_access(&input.context, "other", "source", false)
        .unwrap();
    assert!(matches!(
        world.read(&query(&seeds), current),
        Err(Error::Denied)
    ));
    let mut world = World::build(&mut store, &input, current).unwrap();
    let result = world
        .read(
            &Query {
                max_nodes: 3,
                max_edges: 4,
                ..query(&seeds)
            },
            current,
        )
        .unwrap();
    assert!(!result.truncated);
    assert_eq!(clean.nodes, result.nodes);
    assert_eq!(clean.edges, result.edges);
    assert_eq!(clean.citations, result.citations);
    let hidden = world.read(&query(&seeds[1..]), current).unwrap();
    assert!(hidden.nodes.is_empty() && hidden.edges.is_empty() && hidden.citations.is_empty());
    writer
        .set_access(&input.context.scope, "reader", false)
        .unwrap();
    writer
        .set_access(&input.context.scope, "reader", true)
        .unwrap();
    assert!(matches!(
        world.read(&query(&seeds), current),
        Err(Error::Denied)
    ));
    assert!(read(&mut store, &input).nodes.is_empty());
}

#[test]
fn corrections_do_not_retarget_references_or_resurrect_retracted_edges() {
    let (_dir, mut store, mut input) = fixture();
    let old = read(&mut store, &input);
    input.version.publication += 1;
    input.nodes.push(Change {
        key: key("b", 2),
        value: Some(Node {
            label: "Edited".into(),
            citations: vec![key("source", 1)],
        }),
    });
    input.nodes.reverse();
    input.edges.push(Change {
        key: key("ca", 2),
        value: None,
    });
    input.edges.reverse();
    let result = read(&mut store, &input);
    assert_eq!(old.nodes.len(), 3);
    assert_eq!(old.nodes[1].key, key("b", 1));
    assert_eq!(result.nodes.len(), 2);
    assert_eq!(result.edges.len(), 1);
    assert_eq!(result.edges[0].key, key("ac", 1));
    assert_eq!(result.citations, old.citations);
    input.citations.push(Change {
        key: key("source", 2),
        value: None,
    });
    assert!(read(&mut store, &input).nodes.is_empty());
}

#[test]
fn bounded_cycles_and_delivery_checks_fail_closed() {
    let (_dir, mut store, mut input) = fixture();
    let mut world = World::build(&mut store, &input, current).unwrap();
    let seeds = [key("a", 1)];
    let q = Query {
        max_edges: 1,
        ..query(&seeds)
    };
    let limited = world.read(&q, current).unwrap();
    assert_eq!(limited.edges.len(), 1);
    assert_eq!(limited.nodes.len(), 2);
    assert!(limited.truncated);
    let aborted = std::cell::Cell::new(false);
    assert!(matches!(
        world.read(&q, |_, _| !aborted.replace(true)),
        Err(Error::Denied)
    ));
    assert!(matches!(
        world.read(&q, |_, v| v.authority == 10),
        Err(Error::Denied)
    ));
    configure(&mut store, &input.context, 1, Settings::Off);
    input.version.config_revision = 2;
    assert!(matches!(
        World::build(&mut store, &input, current),
        Err(Error::Denied)
    ));
}

#[test]
fn observation_head_and_all_its_dependencies_must_still_resolve() {
    let (dir, mut store, mut input) = fixture();
    let ctx = &input.context;
    let asset = "0123456789abcdef0123456789abcdef";
    let original = |pin| {
        VerifiedOriginal(Original {
            pin,
            attribution: "Fixture".into(),
            published_us: 1,
            observed_us: 1,
            fetched_us: 2,
        })
    };
    let pin = capture(
        &mut store,
        ctx,
        "records",
        "issuer",
        r#"{"version":1,"kind":"issuer","names":["Example"],"identifiers":[]}"#,
    );
    store.register_asset(ctx, asset, &original(pin)).unwrap();
    let record = |store: &mut Store, revision: i64| {
        let body = serde_json::json!({"version":1,"measurement":{"assetId":asset,"metric":"space","startUs":1,"endUs":2,"basis":"survey","measurementScope":"site","unit":"m2","denomination":"nonMonetary"},"value":{"value":format!("{revision}"),"scale":0},"complete":true}).to_string();
        let pin = capture(store, ctx, "records", &format!("v{revision}"), &body);
        store
            .record_observation(ctx, "stream", revision - 1, &original(pin))
            .unwrap()
    };
    record(&mut store, 1);
    let observation = |revision| Evidence::Observation {
        stream: "stream".into(),
        revision,
    };
    input.citations.extend([
        fact("measurement", observation(1)),
        fact("issuer", Evidence::Asset(asset.into())),
    ]);
    input.nodes.push(node("d", "issuer"));
    input.edges.push(edge("ad", "a", "d", "measurement"));
    let seeds = [key("a", 1)];
    let q = query(&seeds);
    let mut world = World::build(&mut store, &input, current).unwrap();
    assert_eq!(world.read(&q, current).unwrap().nodes.len(), 4);
    let mut writer = Store::open(dir.path().join("world.db")).unwrap();
    let correction = record(&mut writer, 2);
    assert_eq!(
        world.resolve(&q, &key("measurement", 1), current),
        Err(Error::Denied)
    );
    assert_eq!(read(&mut store, &input).nodes.len(), 3);
    input.version.publication += 1;
    input.citations.push(Change {
        key: key("measurement", 2),
        value: Some(observation(2)),
    });
    let mut revised = edge("ad", "a", "d", "measurement");
    revised.key.revision = 2;
    revised.value.as_mut().unwrap().citations[0].revision = 2;
    input.edges.push(revised);
    let mut world = World::build(&mut store, &input, current).unwrap();
    assert_eq!(
        world.resolve(&q, &key("measurement", 1), current),
        Err(Error::Unavailable)
    );
    let selected = world.resolve(&q, &key("measurement", 2), current).unwrap();
    assert_eq!(
        serde_json::from_str::<ObservationRecord>(&selected).unwrap(),
        correction.record
    );
    store
        .remove_passage("remote", &correction.original.pin.object)
        .unwrap();
    assert_eq!(read(&mut store, &input).nodes.len(), 3);
}
