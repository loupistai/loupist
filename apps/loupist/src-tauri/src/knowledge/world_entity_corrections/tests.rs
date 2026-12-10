use super::*;
use crate::knowledge::{
    ClaimEndpoint, ClaimStatus, CreateRecord, GraphClaim, KnowledgeStore, RecordKind,
};

const OWNER: &str = "loupist-identity";
const AT: i64 = 1_700_000_000_000;
const DAY: i64 = 86_400_000;

fn node(id: &str, name: &str) -> GraphNode {
    GraphNode {
        id: id.into(),
        name: name.into(),
        kind: "Organization".into(),
        aliases: vec![],
        description: String::new(),
        source_role: "source".into(),
        properties: BTreeMap::new(),
    }
}
fn claim(id: &str, from: &str, to: &str) -> GraphClaim {
    GraphClaim {
        id: id.into(),
        relation: "SELLS_TO".into(),
        proposition: format!("{from} supplies {to}"),
        attribution: "filing".into(),
        endpoints: vec![
            ClaimEndpoint {
                node_id: from.into(),
                role: "source".into(),
            },
            ClaimEndpoint {
                node_id: to.into(),
                role: "target".into(),
            },
        ],
        qualifiers: vec![],
        evidence: vec![],
        status: ClaimStatus::Active,
        recorded_at_ms: None,
        publication_time: None,
        effective_time: None,
        valid_at: None,
        invalid_at: None,
        expired_at: None,
    }
}

struct Folder {
    dir: tempfile::TempDir,
    world: String,
    store: KnowledgeStore,
}
impl Folder {
    fn new(nodes: Vec<GraphNode>, claims: Vec<GraphClaim>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(dir.path().join("world.sqlite")).unwrap();
        let world = store
            .create_record(CreateRecord {
                loupist_id: OWNER.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: AT,
            })
            .unwrap()
            .record_id;
        store
            .seal_world(SealWorld {
                loupist_id: OWNER.into(),
                record_id: world.clone(),
                expected_revision_id: None,
                at_ms: AT,
                nodes,
                claims,
                annotations: vec![],
                dependencies: vec![],
            })
            .unwrap();
        Self { dir, world, store }
    }
    fn read(&self) -> (world_store::RevisionRef, WorldSnapshotBody) {
        self.store
            .read(|r| world_store::load_body(r.tx, &self.world, Tier::All))
            .unwrap()
    }
    fn node_view(&self, id: &str) -> Value {
        let head = self.read().0;
        let query = serde_json::from_value(json!({
            "loupistId": OWNER, "recordId": self.world,
            "revisionId": head.revision_id, "centerNodeId": id,
        }))
        .unwrap();
        let view = self.store.query_world(query).unwrap();
        serde_json::to_value(view.nodes.iter().find(|n| n.id == id).unwrap()).unwrap()
    }
    fn action(
        &self,
        action: Action,
        id: &str,
        arg: &str,
        at: i64,
    ) -> KnowledgeResult<Result<(), CommandError>> {
        let alias = matches!(action, Action::AddAlias | Action::RemoveAlias);
        self.store.transact(|w| {
            correct(
                w,
                &EntityCorrectRequest {
                    loupist_id: OWNER.into(),
                    node_id: id.into(),
                    action,
                    other_node_id: (!alias).then(|| arg.into()),
                    alias: alias.then(|| arg.into()),
                },
                at,
            )
        })
    }
    fn ordinary(&self, edit: impl FnOnce(&mut WorldSnapshotBody)) {
        let (head, mut body) = self.read();
        edit(&mut body);
        self.store
            .seal_world(SealWorld {
                loupist_id: OWNER.into(),
                record_id: self.world.clone(),
                expected_revision_id: Some(head.revision_id),
                at_ms: AT + 4 * DAY,
                nodes: body.nodes,
                claims: body.claims,
                annotations: body.annotations,
                dependencies: vec![],
            })
            .unwrap();
    }
    fn rotate_checkpoints(&self) {
        for i in 1..=3 {
            let (head, mut body) = self.read();
            body.nodes[0].description = format!("month {i}");
            self.store
                .seal_world(SealWorld {
                    loupist_id: OWNER.into(),
                    record_id: self.world.clone(),
                    expected_revision_id: Some(head.revision_id),
                    at_ms: AT + i * 32 * DAY,
                    nodes: body.nodes,
                    claims: body.claims,
                    annotations: vec![],
                    dependencies: vec![],
                })
                .unwrap();
        }
    }
    fn count(&self, table: &str) -> i64 {
        self.store
            .read(|r| {
                Ok(r.tx
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })?)
            })
            .unwrap()
    }
}

fn filed_lens_across_merge(anchor_only: bool) {
    use crate::knowledge::lens_page::{AnchorInput, LensOp, PageDelta, PageKind, PageTarget};
    let old = "nod_former";
    let survivor = "nod_survivor";
    let f = Folder::new(
        vec![node(old, "Former"), node(survivor, "Survivor")],
        vec![],
    );
    let original = f
        .store
        .transact(|w| {
            let filed = w.file(
                OWNER,
                &crate::knowledge::test_support::user_origin(),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: if anchor_only {
                            PageKind::Subject
                        } else {
                            PageKind::Idea
                        },
                        title: "Supply notes".into(),
                        anchors: if anchor_only {
                            vec![AnchorInput::Node {
                                node_id: old.into(),
                            }]
                        } else {
                            vec![]
                        },
                    },
                    ops: vec![LensOp::Summary {
                        text: if anchor_only {
                            "A filing about supply.".into()
                        } else {
                            format!("See [supplier](world:{old})")
                        },
                    }],
                }],
                AT + DAY,
            )?;
            w.read_page(OWNER, &filed[0].record_id)
        })
        .unwrap();
    assert!(original
        .anchors
        .iter()
        .any(|a| a.node_id.as_deref() == Some(old)));
    let merged_at = AT + 3 * DAY;
    if anchor_only {
        let aborted: KnowledgeResult<()> = f.store.transact(|w| {
            correct(
                w,
                &EntityCorrectRequest {
                    loupist_id: OWNER.into(),
                    action: Action::Merge,
                    node_id: survivor.into(),
                    other_node_id: Some(old.into()),
                    alias: None,
                },
                merged_at,
            )?
            .unwrap();
            Err(KnowledgeError::Invalid(
                "fixture rolls back the completed correction",
            ))
        });
        assert!(matches!(
            aborted,
            Err(KnowledgeError::Invalid(
                "fixture rolls back the completed correction"
            ))
        ));
        f.store
            .transact(|w| {
                let restored = w.read_page(OWNER, &original.record_id)?;
                assert_eq!(restored.revision_id, original.revision_id);
                assert_eq!(restored.anchors, original.anchors);
                Ok(())
            })
            .unwrap();
    }
    f.action(Action::Merge, survivor, old, merged_at)
        .unwrap()
        .unwrap();
    let after_merge = f
        .store
        .transact(|w| {
            let current = w.read_page(OWNER, &original.record_id)?;
            assert_ne!(
                current.revision_id, original.revision_id,
                "a changed link or anchor needs a new revision"
            );
            assert_eq!(
                w.lens_revision_at(OWNER, &original.record_id, merged_at - 1)?
                    .as_deref(),
                Some(original.revision_id.as_str()),
                "the successor is visible only from the merge"
            );
            assert_eq!(
                w.lens_revision_at(OWNER, &original.record_id, merged_at)?
                    .as_deref(),
                Some(current.revision_id.as_str())
            );
            let prior = w.read_page_revision(OWNER, &original.record_id, &original.revision_id)?;
            assert_eq!(prior.anchors, original.anchors);
            assert_eq!(prior.body, original.body);
            assert!(current
                .anchors
                .iter()
                .any(|a| a.node_id.as_deref() == Some(survivor)));
            if anchor_only {
                assert_eq!(current.body, original.body);
            }
            assert_eq!(current.updated_at_ms, merged_at);
            Ok(current)
        })
        .unwrap();
    if anchor_only {
        let split_at = merged_at + DAY;
        f.action(Action::Split, survivor, old, split_at)
            .unwrap()
            .unwrap();
        f.store
            .transact(|w| {
                let prior =
                    w.read_page_revision(OWNER, &after_merge.record_id, &after_merge.revision_id)?;
                assert_eq!(prior.anchors, after_merge.anchors);
                assert_eq!(
                    w.lens_revision_at(OWNER, &original.record_id, split_at - 1)?
                        .as_deref(),
                    Some(after_merge.revision_id.as_str())
                );
                let split = w.read_page(OWNER, &original.record_id)?;
                assert_eq!(split.anchors, original.anchors);
                assert_ne!(split.revision_id, after_merge.revision_id);
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn a_real_merge_versions_a_filed_subject_anchor_without_a_body_link() {
    filed_lens_across_merge(true);
}

#[test]
fn a_real_merge_keeps_the_old_filed_link_until_the_correction_time() {
    filed_lens_across_merge(false);
}

pub(crate) fn replay(seed: u64) -> Result<(), String> {
    let (a, b) = if seed.is_multiple_of(2) {
        ("node-a", "node-b")
    } else {
        ("node-b", "node-a")
    };
    let anchor = "anchor";
    let mut left = node(a, "Reed Holdings");
    left.aliases.push("Reed".into());
    let mut nodes = vec![left, node(b, "Birch"), node(anchor, "Maple")];
    if seed.is_multiple_of(3) {
        nodes.reverse();
    }
    let before = vec![
        claim("left", a, anchor),
        claim("right", anchor, b),
        claim("reused", b, anchor),
        claim("moved_elsewhere", b, anchor),
    ];
    let mut f = Folder::new(nodes, before.clone());
    let apply = |f: &Folder, action, id: &str, arg: &str, day| {
        f.action(action, id, arg, AT + day * DAY)
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:?}"))
    };
    apply(&f, Action::AddAlias, a, "Reed", 1)?;
    apply(&f, Action::KeepApart, b, a, 1)?;
    let snapshot = f.read().0.revision_id;
    if f.action(Action::Merge, a, b, AT + DAY).unwrap().is_ok()
        || f.read().0.revision_id != snapshot
    {
        return Err("explicit symmetric separation permitted a join".into());
    }
    apply(&f, Action::ClearKeepApart, a, b, 2)?;
    apply(&f, Action::Merge, a, b, 3)?;
    let merged_view = f.node_view(a);
    assert_eq!(
        merged_view["userMerges"],
        json!([{"nodeId": b, "name": "Birch", "atMs": AT + 3 * DAY}])
    );
    assert_eq!(merged_view["userAliases"], json!(["Reed"]));
    assert!(merged_view.get("keepApart").is_none());
    assert!(!KEYS
        .iter()
        .any(|key| merged_view["properties"].get(*key).is_some()));
    let (head, merged) = f.read();
    let cutoff = Cutoff(crate::local_time::date_at_ms(AT + 2 * DAY).unwrap());
    let mut dated = merged.clone();
    f.store
        .transact(|w| project(w.tx, OWNER, &f.world, &head.revision_id, cutoff, &mut dated))
        .map_err(|e| e.to_string())?;
    for c in &before {
        if !dated
            .claims
            .iter()
            .any(|v| v.id == c.id && v.endpoints.iter().all(|e| c.endpoints.contains(e)))
        {
            return Err(format!("dated merge stole a role on {}", c.id));
        }
    }
    if !dated.nodes.iter().any(|n| n.id == b && n.name == "Birch") {
        return Err("missing pre-merge identity".into());
    }
    f.ordinary(|body| {
        body.claims.retain(|c| c.id != "reused");
        body.claims.push(claim("later", a, anchor));
        body.claims
            .iter_mut()
            .find(|c| c.id == "moved_elsewhere")
            .unwrap()
            .endpoints[0]
            .node_id = anchor.into();
    });
    f.ordinary(|body| body.claims.push(claim("reused", a, anchor)));
    f.store = KnowledgeStore::open(f.dir.path().join("world.sqlite")).unwrap();
    apply(&f, Action::Split, a, b, 5)?;
    apply(&f, Action::RemoveAlias, a, "Reed", 6)?;
    let (_, split) = f.read();
    for (id, from, to) in [
        ("left", a, anchor),
        ("right", anchor, b),
        ("later", a, anchor),
        ("reused", a, anchor),
        ("moved_elsewhere", anchor, anchor),
    ] {
        let expected = claim(id, from, to);
        let actual = split
            .claims
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| format!("missing {id}"))?;
        if expected
            .endpoints
            .iter()
            .any(|e| !actual.endpoints.contains(e))
            || actual.endpoints.len() != 2
        {
            return Err(format!("incorrect restored partition for {id}"));
        }
    }
    let survivor = split.nodes.iter().find(|n| n.id == a).unwrap();
    let peer = split.nodes.iter().find(|n| n.id == b).unwrap();
    if !apart(survivor, peer)
        || !survivor.aliases.contains(&"Reed".into())
        || user_aliases(survivor).next().is_some()
    {
        return Err("split or separate alias ownership lost".into());
    }
    let view = f.node_view(a);
    if view.get("userMerges").is_some()
        || view.get("userAliases").is_some()
        || view["keepApart"][0]["nodeId"] != b
        || view["properties"].get(APART).is_some()
    {
        return Err(format!("view {view}"));
    }
    let done:i64=f.store.read(|r|Ok(r.tx.query_row("SELECT COUNT(*) FROM knowledge_world_identity_log WHERE origin='user' AND kind='merged' AND undone_seq>seq AND undone_at_ms IS NOT NULL",[],|r|r.get(0))?)).unwrap();
    if done != 1 || f.count("knowledge_world_identity_claims") != 3 {
        return Err("incorrect I1 role or split row count".into());
    }
    if f.action(Action::Split, a, b, AT + 7 * DAY).unwrap().is_ok() {
        return Err("repeated split accepted".into());
    }
    Ok(())
}

#[test]
fn identity_limits_are_measured_on_complete_reopenable_records() {
    let mut target = node("a", "A");
    let mut merge = Merge {
        survivor_before: target.clone(),
        absorbed: node("b", "B"),
        added_aliases: vec![],
        endpoints: BTreeSet::new(),
        dropped: BTreeMap::new(),
    };
    for i in 0..21 {
        merge.absorbed.id = format!("b{i}");
        assert!(push_record(&mut target, &merge, AT + i).unwrap());
    }
    let records = records(&target);
    assert_eq!(records.len(), 20);
    assert_eq!(records[0].node.id, "b1");
    let reread: GraphNode = serde_json::from_slice(&serde_json::to_vec(&target).unwrap()).unwrap();
    assert_eq!(target, reread);
    target = node("a", "A");
    merge.endpoints = (0..500)
        .map(|i| ledger::ClaimMove {
            claim_id: format!("{i:x}"),
            role: "target".into(),
        })
        .collect();
    assert!(push_record(&mut target, &merge, AT).unwrap());
    merge.endpoints.insert(ledger::ClaimMove {
        claim_id: "extra".into(),
        role: "target".into(),
    });
    assert!(!push_record(&mut target, &merge, AT).unwrap());
    merge.endpoints.clear();
    merge.absorbed.description = "x".repeat(4000);
    assert!(!push_record(&mut target, &merge, AT).unwrap());
}

#[test]
fn vetoes_and_post_seal_failures_roll_back_the_entire_user_operation() {
    for (left, right, expected) in [
        ("BRK.A", "BRK.B", "share_class"),
        ("ALP", "BRV", "market_split"),
    ] {
        let mut a = node("a", "A");
        let mut b = node("b", "B");
        for (node, code) in [(&mut a, left), (&mut b, right)] {
            node.properties.extend([
                ("ticker".into(), json!(code)),
                ("exchange".into(), json!("NYSE")),
                ("cik".into(), json!("1234")),
            ]);
        }
        let f = Folder::new(vec![a, b], vec![]);
        let rev = f.read().0.revision_id;
        let error = f
            .action(Action::Merge, "a", "b", AT + 1)
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code, CommandErrorCode::IdentityRule);
        assert_eq!(error.detail.unwrap()["reason"], expected);
        assert_eq!(f.read().0.revision_id, rev);
    }
    for (table, mode) in [
        ("knowledge_world_identity_claims", "ABORT"),
        ("knowledge_world_row_log", "ABORT"),
        ("knowledge_world_identity_log", "ROLLBACK"),
    ] {
        let f = Folder::new(
            vec![node("a", "A"), node("b", "B"), node("c", "C")],
            vec![claim("bc", "b", "c")],
        );
        let rev = f.read().0.revision_id;
        let counts = || {
            [
                "knowledge_growth_events",
                "knowledge_world_identity_log",
                "knowledge_world_checkpoints",
                "knowledge_search_documents",
            ]
            .map(|t| f.count(t))
        };
        let expected = counts();
        f.store.transact(|w| Ok(w.tx.execute_batch(&format!("CREATE TRIGGER fail_identity BEFORE INSERT ON {table} BEGIN SELECT RAISE({mode},'failure'); END"))?)).unwrap();
        assert!(
            f.action(Action::Merge, "a", "b", AT + 1).is_err(),
            "{table}"
        );
        assert_eq!(f.read().0.revision_id, rev);
        assert_eq!(counts(), expected);
    }
}

#[test]
fn an_oversized_merge_cannot_publish_and_an_evicted_record_cannot_split() {
    let mut large = node("large", "Large Entity");
    large.description = "수".repeat(1300);
    large
        .properties
        .insert("profile".into(), json!("a".repeat(200)));
    let f = Folder::new(
        vec![node("s", "Survivor"), large],
        vec![claim("test", "s", "large")],
    );
    let before = f.read();
    assert_eq!(
        f.action(Action::Merge, "s", "large", AT + 1)
            .unwrap()
            .unwrap_err()
            .code,
        CommandErrorCode::CorrectionNotOffered
    );
    assert_eq!(f.read().0.revision_id, before.0.revision_id);
    assert_eq!(f.read().1, before.1);
    assert_eq!(f.count("knowledge_world_identity_log"), 0);
    let mut nodes = vec![node("s", "S")];
    nodes.extend((0..21).map(|i| node(&format!("n{i}"), &format!("N{i}"))));
    let mut f = Folder::new(nodes, vec![]);
    for i in 0..21 {
        f.action(Action::Merge, "s", &format!("n{i}"), AT + i + 1)
            .unwrap()
            .unwrap();
    }
    f.store = KnowledgeStore::open(f.dir.path().join("world.sqlite")).unwrap();
    let merged = f.read().1;
    let offers = GraphNodeView::from(&merged.nodes[0]).user_merges.unwrap();
    assert_eq!(offers.len(), 20);
    assert_eq!(offers[0].node_id, "n1");
    assert_eq!(
        f.action(Action::Split, "s", "n0", AT + 25)
            .unwrap()
            .unwrap_err()
            .code,
        CommandErrorCode::CorrectionNotOffered
    );
    assert_eq!(f.count("knowledge_world_identity_log"), 21);
    f.action(Action::Split, "s", "n1", AT + 26)
        .unwrap()
        .unwrap();
    assert_eq!(f.read().1.nodes.len(), 2);
}

#[test]
fn ordinary_publications_cannot_add_edit_or_remove_user_identity() {
    let mut forged = node("a", "A");
    forged.properties.insert(ALIASES.into(), json!(["forged"]));
    forged
        .properties
        .insert(APART.into(), json!([{"nodeId":"b","name":"B"}]));
    forged.properties.insert(
        MERGES.into(),
        json!([{"node":node("z","private"),"atMs":1,"claimIds":[]}]),
    );
    let f = Folder::new(vec![forged, node("b", "B")], vec![]);
    assert!(!f.read().1.nodes.iter().any(has_private));
    f.action(Action::AddAlias, "a", "real spelling", AT + DAY)
        .unwrap()
        .unwrap();
    f.ordinary(|body| {
        body.nodes[0]
            .properties
            .insert(ALIASES.into(), json!(["forged"]));
        body.nodes[1]
            .properties
            .insert(ALIASES.into(), json!(["real spelling"]));
    });
    let (_, b) = f.read();
    assert_eq!(
        user_aliases(&b.nodes[0]).collect::<Vec<_>>(),
        ["real spelling"]
    );
    assert!(!has_private(&b.nodes[1]));
    f.ordinary(|body| body.nodes.retain(|n| n.id != "a"));
    f.ordinary(|body| {
        let mut a = node("a", "Reused");
        a.properties
            .insert(ALIASES.into(), json!(["real spelling"]));
        body.nodes.push(a)
    });
    assert!(!f.read().1.nodes.iter().any(has_private));
}

#[test]
fn a_reserved_spelling_requires_its_owner_subject_action_and_publication() {
    let f = Folder::new(vec![node("a", "A"), node("b", "B")], vec![]);
    f.action(Action::AddAlias, "a", "My spelling", AT + 1)
        .unwrap()
        .unwrap();
    let page = f
        .store
        .transact(|write| {
            write.growth_events(&crate::knowledge::GrowthEventsQuery {
                loupist_id: OWNER.into(),
                since_ms: Some(AT + 1),
                until_ms: None,
                world_revision_id: None,
                limit: None,
                cursor: None,
                newest_first: None,
            })
        })
        .unwrap();
    let event = page
        .events
        .iter()
        .find(|event| event.kind == "entity_corrected")
        .unwrap();
    assert_eq!(
        event.origin,
        Some(json!({"kind":"entity_correction","action":"add_alias","otherNodeId":null}))
    );
    for edit in [
        "actor='import'",
        "subject_id='b'",
        "origin='{}'",
        "origin='broken legacy text'",
        "origin=json_set(origin,'$.action','remove_alias')",
        "origin=json_set(origin,'$.otherNodeId','b')",
        "publication_json='broken legacy text'",
        "publication_json=json_object('revisionId','missing')",
        "publication_json=json_object('revisionId',(SELECT revision_id FROM knowledge_world_revisions ORDER BY seq LIMIT 1))",
    ] {
        f.store.transact(|w| {
            w.tx.execute_batch("SAVEPOINT invalid_receipt; DROP TRIGGER knowledge_growth_events_no_update")?;
            w.tx.execute(&format!("UPDATE knowledge_growth_events SET {edit} WHERE kind='entity_corrected'"), [])?;
            let (_, body) = world_store::load_body(w.tx, &f.world, Tier::All)?;
            assert!(!body.nodes.iter().any(has_private), "{edit}");
            w.tx.execute_batch("ROLLBACK TO invalid_receipt; RELEASE invalid_receipt")?;
            Ok(())
        }).unwrap();
    }
    assert_eq!(f.node_view("a")["userAliases"], json!(["My spelling"]));
}

#[test]
fn restoring_a_checkpoint_preserves_only_the_same_node_lifetimes() {
    let f = Folder::new(
        vec![
            node("a", "Original A"),
            node("p", "Continuous"),
            node("m", "Restored occupant"),
        ],
        vec![],
    );
    let checkpoint = f
        .store
        .read(|r| {
            Ok(r.tx.query_row(
                "SELECT seq FROM knowledge_world_checkpoints WHERE world_record_id=?1",
                [&f.world],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    f.ordinary(|body| body.nodes.retain(|n| n.id != "a"));
    f.ordinary(|body| body.nodes.push(node("a", "Replacement B")));
    for (action, id, arg) in [
        (Action::AddAlias, "a", "belongs to B"),
        (Action::AddAlias, "p", "standing"),
        (Action::KeepApart, "p", "a"),
        (Action::Merge, "p", "m"),
    ] {
        f.action(action, id, arg, AT + 5 * DAY).unwrap().unwrap();
    }
    let head = f.read().0;
    f.store
        .transact(|w| {
            super::super::world_restore::restore(
                w.tx,
                w.blobs,
                OWNER,
                checkpoint,
                &head.revision_id,
                AT + 6 * DAY,
            )
        })
        .unwrap();
    let (_, restored) = f.read();
    let a = restored.nodes.iter().find(|n| n.id == "a").unwrap();
    let p = restored.nodes.iter().find(|n| n.id == "p").unwrap();
    assert_eq!(a.name, "Original A");
    assert!(!has_private(a));
    assert_eq!(user_aliases(p).collect::<Vec<_>>(), ["standing"]);
    assert!(!apart(a, p));
    assert!(records(p).is_empty());
}

#[test]
fn removal_erases_the_absorbed_sources_names_and_private_image_through_a_join_chain() {
    let mut private = node("p", "CANARY-absorbed");
    private.description = "CANARY-description".into();
    private
        .properties
        .insert("original_name".into(), json!("CANARY-property"));
    let mut survivor = node("s", "Survivor");
    survivor.aliases.push("Independent".into());
    let f = Folder::new(vec![survivor, node("m", "Middle"), private], vec![]);
    for (action, id, arg) in [
        (Action::AddAlias, "p", "CANARY-local"),
        (Action::AddAlias, "p", "Independently authored"),
        (Action::Merge, "m", "p"),
        (Action::Merge, "s", "m"),
        (Action::RemoveAlias, "s", "Independently authored"),
        (Action::AddAlias, "s", "Independently authored"),
    ] {
        f.action(action, id, arg, AT + 1).unwrap().unwrap();
    }
    let refs = super::super::shared_pack::ImportRefs {
        nodes: BTreeSet::from(["p".into()]),
        ..Default::default()
    };
    f.store
        .transact(|w| {
            super::super::world_extract::ensure_index_fixture(w.tx)?;
            w.tx.execute("INSERT INTO world_index_node_text(loupist_id,world_record_id,node_id,name,summary,aliases)
                VALUES (?1,?2,'s','Survivor','','CANARY-absorbed')",params![OWNER,&f.world])?;
            super::super::shared_pack::remove_world(
                w.tx,
                w.blobs,
                OWNER,
                "fixture",
                "Fixture",
                &refs,
                AT + DAY,
            )
        })
        .unwrap();
    let (_, after) = f.read();
    let raw = serde_json::to_string(&after).unwrap();
    assert!(!raw.contains("CANARY"), "{raw}");
    assert_eq!(after.nodes[0].aliases, ["Independent", "Middle"]);
    assert_eq!(
        user_aliases(&after.nodes[0]).collect::<Vec<_>>(),
        ["Independently authored"]
    );
    f.store.read(|w| {
        let found: bool = w.tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_search_documents
        WHERE record_id=?1 AND (title||body||aliases||search_text) LIKE '%CANARY%')
        OR EXISTS(SELECT 1 FROM world_index_node_text WHERE world_record_id=?1 AND aliases LIKE '%CANARY%')
        OR EXISTS(SELECT 1 FROM knowledge_world_checkpoints WHERE world_record_id=?1 AND snapshot_json LIKE '%CANARY%')
        OR EXISTS(SELECT 1 FROM knowledge_world_identity_log WHERE world_record_id=?1 AND absorbed_json IS NOT NULL)",
            [&f.world], |r| r.get(0))?;
        assert!(!found);
        Ok(())
    }).unwrap();
}

#[test]
fn each_local_day_selects_its_authored_spellings_separations_and_endpoint_partition() {
    let f = Folder::new(
        vec![node("a", "A"), node("b", "B"), node("c", "C")],
        vec![claim("bc", "b", "c")],
    );
    for (day, action, value) in [
        (1, Action::AddAlias, "A local name"),
        (1, Action::KeepApart, "b"),
        (2, Action::ClearKeepApart, "b"),
        (3, Action::Merge, "b"),
        (4, Action::Split, "b"),
        (5, Action::RemoveAlias, "A local name"),
    ] {
        f.action(action, "a", value, AT + day * DAY)
            .unwrap()
            .unwrap();
    }
    for day in 0..=6 {
        let (rev, mut body) = f.read();
        let cutoff = Cutoff(crate::local_time::date_at_ms(AT + day * DAY).unwrap());
        f.store
            .transact(|w| project(w.tx, OWNER, &f.world, &rev.revision_id, cutoff, &mut body))
            .unwrap();
        let a = body.nodes.iter().find(|n| n.id == "a").unwrap();
        let b = body.nodes.iter().find(|n| n.id == "b");
        assert_eq!(
            user_aliases(a).any(|name| name == "A local name"),
            (1..5).contains(&day),
            "day {day}"
        );
        assert_eq!(
            a.aliases.iter().any(|name| name == "B"),
            day == 3,
            "day {day}"
        );
        assert_eq!(b.is_none(), day == 3, "day {day}");
        assert_eq!(
            b.is_some_and(|b| apart(a, b)),
            day == 1 || day >= 4,
            "day {day}"
        );
        let expected = if day == 3 { "a" } else { "b" };
        assert!(
            body.claims[0]
                .endpoints
                .iter()
                .any(|e| e.role == "source" && e.node_id == expected),
            "day {day}"
        );
    }
}

#[test]
fn split_unavailable_after_history_rotation_or_identity_erasure() {
    for purge in [false, true] {
        let f = Folder::new(vec![node("a", "A"), node("b", "Private")], vec![]);
        f.action(Action::Merge, "a", "b", AT + DAY)
            .unwrap()
            .unwrap();
        if purge {
            let (rev, body) = f.read();
            f.store
                .transact(|w| {
                    super::super::world::seal_world_with_provenance(
                        w.tx,
                        SealWorld {
                            loupist_id: OWNER.into(),
                            record_id: f.world.clone(),
                            expected_revision_id: Some(rev.revision_id),
                            at_ms: AT + 2 * DAY,
                            nodes: body.nodes,
                            claims: body.claims,
                            annotations: vec![],
                            dependencies: vec![],
                        },
                        "user",
                        Some(json!({"kind":"memory_reset"})),
                        None,
                    )
                })
                .unwrap();
            assert!(f
                .read()
                .1
                .nodes
                .iter()
                .all(|n| !n.properties.contains_key(MERGES)));
        } else {
            for i in 1..=3 {
                let (rev, mut body) = f.read();
                body.nodes[0].description = format!("month {i}");
                f.store
                    .seal_world(SealWorld {
                        loupist_id: OWNER.into(),
                        record_id: f.world.clone(),
                        expected_revision_id: Some(rev.revision_id),
                        at_ms: AT + i * 32 * DAY,
                        nodes: body.nodes,
                        claims: body.claims,
                        annotations: vec![],
                        dependencies: vec![],
                    })
                    .unwrap();
            }
        }
        let (head, mut body) = f.read();
        f.store
            .read(|r| prepare_view(r.tx, &f.world, &head.revision_id, &mut body.nodes))
            .unwrap();
        assert!(GraphNodeView::from(&body.nodes[0]).user_merges.is_none());
        assert_eq!(
            f.action(Action::Split, "a", "b", AT + 110 * DAY)
                .unwrap()
                .unwrap_err()
                .code,
            CommandErrorCode::CorrectionNotOffered
        );
        assert_eq!(f.read().0.revision_id, head.revision_id);
    }
}

#[test]
fn pruned_user_joins_restore_witnessed_roles_and_withhold_reused_attribution() {
    let f = Folder::new(
        vec![node("a", "A"), node("b", "B"), node("c", "C")],
        vec![claim("old", "b", "c"), claim("reused", "b", "c")],
    );
    f.action(Action::Merge, "a", "b", AT + DAY)
        .unwrap()
        .unwrap();
    f.ordinary(|body| body.claims.retain(|c| c.id != "reused"));
    f.ordinary(|body| body.claims.push(claim("reused", "a", "c")));
    f.rotate_checkpoints();
    let (head, mut dated) = f.read();
    f.store
        .transact(|w| {
            project(
                w.tx,
                OWNER,
                &f.world,
                &head.revision_id,
                Cutoff(crate::local_time::date_at_ms(AT).unwrap()),
                &mut dated,
            )
        })
        .unwrap();
    assert!(dated.nodes.iter().any(|n| n.id == "b" && n.name == "B"));
    assert!(dated
        .claims
        .iter()
        .find(|c| c.id == "old")
        .unwrap()
        .endpoints
        .iter()
        .any(|e| e.node_id == "b" && e.role == "source"));
    assert!(dated.claims.iter().filter(|c| c.id == "reused").all(|c| c
        .endpoints
        .iter()
        .all(|e| e.node_id != "a" && e.node_id != "b")));
}

#[test]
fn pruned_user_joins_restore_both_sides_of_a_completed_split() {
    let f = Folder::new(
        vec![node("a", "A"), node("b", "B"), node("c", "C")],
        vec![claim("bc", "b", "c")],
    );
    f.action(Action::AddAlias, "b", "local B", AT)
        .unwrap()
        .unwrap();
    f.action(Action::Merge, "a", "b", AT + DAY)
        .unwrap()
        .unwrap();
    f.action(Action::Split, "a", "b", AT + 2 * DAY)
        .unwrap()
        .unwrap();
    f.rotate_checkpoints();
    for (day, holder) in [(0, "b"), (1, "a"), (2, "b")] {
        let (rev, mut body) = f.read();
        f.store
            .transact(|w| {
                project(
                    w.tx,
                    OWNER,
                    &f.world,
                    &rev.revision_id,
                    Cutoff(crate::local_time::date_at_ms(AT + day * DAY).unwrap()),
                    &mut body,
                )
            })
            .unwrap();
        assert_eq!(
            body.nodes.iter().any(|n| n.id == "b"),
            day != 1,
            "day {day}"
        );
        assert!(
            body.nodes
                .iter()
                .any(|n| n.id == holder && user_aliases(n).any(|a| a == "local B")),
            "day {day}"
        );
        assert!(
            body.claims[0]
                .endpoints
                .iter()
                .any(|e| e.node_id == holder && e.role == "source"),
            "day {day}"
        );
    }
}

#[test]
fn losing_one_of_two_roles_on_the_same_claim_withholds_the_entire_undo() {
    let mut row = claim("bc", "b", "c");
    row.endpoints.push(ClaimEndpoint {
        node_id: "b".into(),
        role: "author".into(),
    });
    let f = Folder::new(
        vec![node("a", "A"), node("b", "B"), node("c", "C")],
        vec![row],
    );
    f.action(Action::Merge, "a", "b", AT + 1).unwrap().unwrap();
    assert_eq!(f.node_view("a")["userMerges"].as_array().unwrap().len(), 1);
    f.store.transact(|w| {
        assert_eq!(w.tx.execute(
            "DELETE FROM knowledge_world_identity_claims WHERE world_record_id=?1 AND claim_id='bc' AND role='author'", [&f.world])?, 1);
        Ok(())
    }).unwrap();
    let head = f.read().0.revision_id;
    assert!(f.node_view("a").get("userMerges").is_none());
    assert_eq!(
        f.action(Action::Split, "a", "b", AT + 2)
            .unwrap()
            .unwrap_err()
            .code,
        CommandErrorCode::CorrectionNotOffered
    );
    assert_eq!(head, f.read().0.revision_id);
}
/// Three names for the same issuer are deliberately ambiguous in this fixture. Only the
/// user's independent distinction separates the two named listings.
pub(crate) fn authored_partition(seed: u64) -> (Vec<GraphNode>, Vec<GraphNode>) {
    let mut left = node("north", "Northwind");
    let mut right = node("south", "Northwind Inc.");
    let mut bridge = node("bridge", "Northwind Ltd.");
    for n in [&mut left, &mut right, &mut bridge] {
        n.properties.insert("cik".into(), json!("7723"));
    }
    let mut nodes = vec![left, right, bridge];
    nodes.rotate_left(seed as usize % 3);
    let f = Folder::new(nodes, vec![]);
    let (a, b) = if seed.is_multiple_of(2) {
        ("north", "south")
    } else {
        ("south", "north")
    };
    f.action(Action::KeepApart, a, b, AT + 1).unwrap().unwrap();
    let (_, before) = f.read();
    f.store
        .transact(|w| {
            let mut nodes = before.nodes.clone();
            let mut claims = vec![];
            repair::repair_world_protected(
                w.tx,
                OWNER,
                &before,
                &mut nodes,
                &mut claims,
                None,
                AT + 2,
            )?;
            assert!(
                nodes.iter().any(|n| n.id == "north") && nodes.iter().any(|n| n.id == "south"),
                "seed {seed}"
            );
            Ok(())
        })
        .unwrap();
    f.action(Action::ClearKeepApart, b, a, AT + 2)
        .unwrap()
        .unwrap();
    let (_, after) = f.read();
    f.store
        .transact(|w| {
            let mut nodes = after.nodes.clone();
            let mut claims = vec![];
            repair::repair_world_protected(
                w.tx,
                OWNER,
                &after,
                &mut nodes,
                &mut claims,
                None,
                AT + 3,
            )?;
            assert_eq!(nodes.len(), 1, "seed {seed}");
            Ok(())
        })
        .unwrap();
    (before.nodes, after.nodes)
}

#[test]
fn a_user_spelling_colliding_with_a_stored_name_is_ambiguous_and_searchable() {
    let mut nodes = vec![node("a", "First"), node("b", "Second")];
    for n in &mut nodes {
        n.properties.insert("ticker".into(), json!("REV"));
    }
    let f = Folder::new(nodes, vec![]);
    f.action(Action::AddAlias, "a", "Second", AT + 1)
        .unwrap()
        .unwrap();
    let (_, body) = f.read();
    let seps = Separations::from_nodes(&body.nodes);
    assert!(seps.veto("Second", "First", Some("a")));
    assert!(seps.veto("Second", "Second", Some("b")));
    let keys: Vec<_> = body
        .nodes
        .iter()
        .filter(|n| super::super::identity::spellings(n).any(|s| s == "Second"))
        .collect();
    assert_eq!(keys.len(), 2);
    f.store
        .transact(|w| {
            let mut live = body.nodes.clone();
            let joined = repair::repair_world_protected(
                w.tx,
                OWNER,
                &body,
                &mut live,
                &mut Vec::new(),
                None,
                AT + 2,
            )?;
            assert!(
                joined.merges.is_empty(),
                "a colliding alias cannot turn a bare ticker into an identity"
            );
            Ok(())
        })
        .unwrap();
    let wire = serde_json::to_value(GraphNodeView::from(keys[0])).unwrap();
    assert_eq!(wire["userAliases"], json!(["Second"]));
    assert!(wire["properties"].get("userAliases").is_none());
    f.action(Action::RemoveAlias, "a", "Second", AT + 2)
        .unwrap()
        .unwrap();
    assert!(!Separations::from_nodes(&f.read().1.nodes).veto("Second", "Second", Some("b")));
}
#[test]
fn splitting_two_nested_user_merges_unwinds_the_complete_witnessed_path_only() {
    let original = vec![
        claim("a-x", "a", "x"),
        claim("b-x", "b", "x"),
        claim("c-x", "c", "x"),
    ];
    let f = Folder::new(
        vec![
            node("a", "A"),
            node("b", "B"),
            node("c", "C"),
            node("x", "X"),
        ],
        original.clone(),
    );
    f.action(Action::Merge, "b", "a", AT + 1).unwrap().unwrap();
    f.action(Action::Merge, "c", "b", AT + 2).unwrap().unwrap();
    f.ordinary(|body| body.claims.push(claim("late", "c", "x")));
    f.action(Action::Split, "c", "b", AT + 3).unwrap().unwrap();
    f.action(Action::Split, "b", "a", AT + 4).unwrap().unwrap();
    let (_, body) = f.read();
    for expected in original.into_iter().chain([claim("late", "c", "x")]) {
        let actual = body.claims.iter().find(|c| c.id == expected.id).unwrap();
        assert!(
            actual.endpoints.len() == 2
                && expected
                    .endpoints
                    .iter()
                    .all(|e| actual.endpoints.contains(e)),
            "{}",
            actual.id
        );
    }
}
#[test]
fn five_hundred_short_ids_reopen_and_five_hundred_one_refuses_before_a_write() {
    for n in [500, 501] {
        let f = Folder::new(
            vec![node("a", "One"), node("b", "Two"), node("c", "Other")],
            (0..n).map(|i| claim(&format!("{i:x}"), "b", "c")).collect(),
        );
        let first = f.read().0.revision_id;
        let outcome = f.action(Action::Merge, "a", "b", AT + 1).unwrap();
        if n == 501 {
            assert_eq!(
                outcome.unwrap_err().code,
                CommandErrorCode::CorrectionNotOffered
            );
            assert_eq!(f.read().0.revision_id, first);
            assert_eq!(f.count("knowledge_world_identity_log"), 0);
        } else {
            outcome.unwrap();
            let reopened = KnowledgeStore::open(f.dir.path().join("world.sqlite")).unwrap();
            let (_, body) = reopened
                .read(|r| world_store::load_body(r.tx, &f.world, Tier::All))
                .unwrap();
            let keep = records(body.nodes.iter().find(|node| node.id == "a").unwrap());
            assert_eq!(keep.len(), 1);
            assert_eq!(keep[0].claim_ids.len(), n);
            assert_eq!(f.count("knowledge_world_identity_claims"), n as i64);
            f.action(Action::Split, "a", "b", AT + 2).unwrap().unwrap();
            for claim in &f.read().1.claims {
                assert!(claim
                    .endpoints
                    .iter()
                    .any(|e| e.role == "source" && e.node_id == "b"));
            }
        }
    }
}

#[test]
fn identity_authority_is_scoped_to_both_node_ids_in_the_admitted_world() {
    let f = Folder::new(vec![node("a", "A"), node("b", "B")], vec![]);
    let other = "loupist-other";
    let foreign = f
        .store
        .create_record(CreateRecord {
            loupist_id: other.into(),
            kind: RecordKind::World,
            title: "Other".into(),
            at_ms: AT,
        })
        .unwrap()
        .record_id;
    f.store
        .seal_world(SealWorld {
            loupist_id: other.into(),
            record_id: foreign.clone(),
            expected_revision_id: None,
            at_ms: AT,
            nodes: vec![node("a", "Someone else"), node("foreign", "Private")],
            claims: vec![],
            annotations: vec![],
            dependencies: vec![],
        })
        .unwrap();
    let head = f.read().0.revision_id;
    for action in [Action::Merge, Action::KeepApart, Action::ClearKeepApart] {
        assert!(matches!(
            f.action(action, "a", "foreign", AT + 1),
            Err(KnowledgeError::NotFound)
        ));
    }
    assert_eq!(f.read().0.revision_id, head);
    f.action(Action::AddAlias, "a", "My spelling", AT + 2)
        .unwrap()
        .unwrap();
    let (_, body) = f
        .store
        .read(|r| world_store::load_body(r.tx, &foreign, Tier::All))
        .unwrap();
    assert!(!body.nodes.iter().any(has_private));
    for extra in ["actor", "atMs", "properties", "correction", "decisionId"] {
        let mut input = json!({"loupistId":OWNER,"nodeId":"a","action":"split","otherNodeId":"b"});
        input[extra] = json!("forged");
        assert!(
            serde_json::from_value::<EntityCorrectRequest>(input).is_err(),
            "{extra}"
        );
    }
}

#[test]
fn an_alias_cannot_override_a_listing_rule() {
    let mut a = node("a", "Acme");
    let mut b = node("b", "Acme");
    for (n, ticker) in [(&mut a, "BRK.A"), (&mut b, "BRK.B")] {
        n.properties.insert("ticker".into(), json!(ticker));
        n.properties.insert("cik".into(), json!("12"));
    }
    let f = Folder::new(vec![a, b], vec![]);
    f.action(Action::AddAlias, "a", "NYSE:BRK.B", AT + 1)
        .unwrap()
        .unwrap();
    let denied = f
        .action(Action::Merge, "a", "b", AT + 2)
        .unwrap()
        .unwrap_err();
    assert_eq!(denied.detail.unwrap()["reason"], "share_class");
}
