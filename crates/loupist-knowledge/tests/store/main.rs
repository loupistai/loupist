use loupist_knowledge::*;
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;

mod assets;
mod evidence;
mod recovery;

fn owner() -> Context {
    Context {
        scope: Scope {
            host_id: "local".into(),
            owner: Owner::Project("p".into()),
        },
        viewer_id: "alice".into(),
        workspace_id: "w".into(),
        session_id: "s".into(),
        caller_key: "ui".into(),
        actor: Actor::User,
    }
}

fn fixture() -> (TempDir, Store, Context) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = owner();
    let mut store = reopen(&dir);
    store.set_access(&ctx.scope, &ctx.viewer_id, true).unwrap();
    (dir, store, ctx)
}

fn reopen(dir: &TempDir) -> Store {
    Store::open(dir.path().join("store.db")).unwrap()
}

fn sql(dir: &TempDir) -> Connection {
    Connection::open(dir.path().join("store.db")).unwrap()
}

fn definition(label: &str) -> Definition {
    Definition {
        version: 1,
        fields: vec![Field {
            id: "tiles".into(),
            label: label.into(),
            kind: FieldKind::Integer,
        }],
        view: Some(View {
            kind: "field".into(),
            field_id: "tiles".into(),
        }),
        operations: vec![],
    }
}

fn edit(label: &str, pins: Vec<Pin>) -> Proposal {
    Proposal::Edit(Document {
        settings: Settings::Fields(definition(label)),
        pins,
    })
}

fn put(draft_id: &str, base: i64, proposal: Proposal) -> DraftPut {
    DraftPut {
        version: 1,
        request_id: format!("put-{draft_id}"),
        draft_id: draft_id.into(),
        expected_revision: 0,
        base,
        intent: "e\u{301}\r\n가".into(),
        questions: vec![],
        proposal,
    }
}

fn review(store: &mut Store, ctx: &Context, draft_id: &str) -> Apply {
    let preview = store.preview(ctx, draft_id).unwrap();
    Apply {
        version: 1,
        request_id: format!("approve-{draft_id}"),
        draft_id: draft_id.into(),
        base: preview.draft.base,
        preview_hash: preview.preview_hash,
    }
}

fn publish(store: &mut Store, ctx: &Context, request: &DraftPut) -> Apply {
    store.put_draft(ctx, request).unwrap();
    let decision = review(store, ctx, &request.draft_id);
    store.confirm(ctx, &decision).unwrap();
    assert_eq!(
        store.apply(ctx, &decision).unwrap().revision,
        request.base + 1
    );
    decision
}

#[test]
fn blank_scopes_and_private_drafts_do_not_alias_shared_workspaces_or_bot_twins() {
    let (dir, mut store, user) = fixture();
    let blank = Config {
        revision: 0,
        state: State::Available(Document {
            settings: Settings::Blank,
            pins: vec![],
        }),
    };
    assert_eq!(store.config(&user).unwrap(), blank);
    let count:i64=sql(&dir).query_row(
        "SELECT (SELECT count(*) FROM config)+(SELECT count(*) FROM draft)+
        (SELECT count(*) FROM binding)+(SELECT count(*) FROM passage)+(SELECT count(*) FROM receipt)",
        [], |r|r.get(0)).unwrap();
    assert_eq!(count, 0);
    let input = put("same", 0, edit("公房", vec![]));
    store.put_draft(&user, &input).unwrap();
    let mut bot = user.clone();
    bot.scope.owner = Owner::StandaloneBot("p".into());
    let mut remote = user.clone();
    remote.scope.host_id = "remote".into();
    let mut peer = user.clone();
    peer.viewer_id = "bob".into();
    for c in [&bot, &remote, &peer] {
        assert_eq!(store.config(c), Err(Error::Denied));
        assert_eq!(store.draft(c, "same"), Err(Error::Denied));
        store.set_access(&c.scope, &c.viewer_id, true).unwrap();
    }
    let mut sibling = user.clone();
    sibling.workspace_id = "tree".into();
    let mut session = user.clone();
    session.session_id = "other".into();
    for c in [&bot, &remote, &peer, &sibling, &session] {
        assert_eq!(store.draft(c, "same").unwrap(), None);
        assert_eq!(store.receipt(c, "put-same").unwrap(), None);
        assert_eq!(store.config(c).unwrap(), blank);
    }
    let mut incomplete = user.clone();
    incomplete.session_id.clear();
    assert_eq!(store.config(&incomplete), Err(Error::Denied));
    let decision = review(&mut store, &user, "same");
    store.confirm(&user, &decision).unwrap();
    store.apply(&user, &decision).unwrap();
    assert_eq!(store.config(&sibling).unwrap().revision, 1);
    assert_eq!(store.config(&peer).unwrap().revision, 1);
    assert_eq!(store.config(&bot).unwrap(), blank);
    assert_eq!(store.config(&remote).unwrap(), blank);
    publish(&mut store, &bot, &put("same", 0, edit("独立", vec![])));
    assert_ne!(store.config(&bot).unwrap(), store.config(&user).unwrap());
}

#[test]
fn draft_edits_invalidate_exact_user_review_and_resume_without_replay() {
    let (dir, mut store, user) = fixture();
    let agent = Context {
        actor: Actor::Agent,
        caller_key: "agent".into(),
        ..user.clone()
    };
    let original = put("d", 0, edit("個", vec![]));
    let first = store.put_draft(&agent, &original).unwrap();
    assert_eq!(store.put_draft(&agent, &original).unwrap(), first);
    let old = review(&mut store, &user, "d");
    assert_eq!(
        old.preview_hash,
        "6cb3abf678ee35c438314f8a463f2f87ed9a908157fc2757084a42d32f642462"
    );
    assert_eq!(store.confirm(&agent, &old), Err(Error::Denied));
    assert_eq!(store.apply(&user, &old), Err(Error::Unconfirmed));
    store.confirm(&user, &old).unwrap();
    let mut edited = original.clone();
    edited.intent = "é\r\n가".into();
    assert_eq!(
        store.put_draft(&agent, &edited),
        Err(Error::RequestConflict)
    );
    edited.request_id = "change".into();
    assert_eq!(store.put_draft(&agent, &edited), Err(Error::DraftConflict));
    edited.expected_revision = 1;
    edited.questions.push("단위?".into());
    assert_eq!(store.put_draft(&agent, &edited).unwrap().draft_revision, 2);
    let current = review(&mut store, &user, "d");
    assert_ne!(current.preview_hash, old.preview_hash);
    drop(store);
    let mut store = reopen(&dir);
    assert_eq!(
        store.draft(&agent, "d").unwrap().unwrap().questions,
        ["단위?"]
    );
    assert_eq!(
        review(&mut store, &user, "d").preview_hash,
        current.preview_hash
    );
    assert_eq!(store.apply(&user, &old), Err(Error::ReviewConflict));
    assert_eq!(store.apply(&user, &current), Err(Error::Unconfirmed));
    store.confirm(&user, &current).unwrap();
    assert_eq!(store.apply(&agent, &current), Err(Error::Denied));
    let mut other_request = current.clone();
    other_request.request_id = "other".into();
    assert_eq!(store.apply(&user, &other_request), Err(Error::Unconfirmed));
    let receipt = store.apply(&user, &current).unwrap();
    assert_eq!(receipt.revision, 1);
    assert_eq!(store.apply(&user, &old), Err(Error::RequestConflict));
    assert_eq!(store.receipt(&agent, &current.request_id).unwrap(), None);
    assert_eq!(store.put_draft(&agent, &original).unwrap(), first);
    assert_eq!(store.draft(&user, "d").unwrap(), None);
}

#[test]
fn unsupported_and_malformed_proposals_cannot_be_activated() {
    let (_dir, mut store, user) = fixture();
    for (index, reason) in [
        Error::Unsupported,
        Error::Unsupported,
        Error::Unsupported,
        Error::Invalid,
        Error::Invalid,
        Error::Invalid,
    ]
    .into_iter()
    .enumerate()
    {
        let mut def = definition("個");
        match index {
            0 => def.operations.push("enrich".into()),
            1 => def.version = 99,
            2 => def.view.as_mut().unwrap().kind = "execute".into(),
            3 => def.fields.push(def.fields[0].clone()),
            4 => def.view.as_mut().unwrap().field_id = "missing".into(),
            _ => def.fields[0].label.clear(),
        };
        let id = format!("bad{index}");
        let input = put(
            &id,
            0,
            Proposal::Edit(Document {
                settings: Settings::Fields(def),
                pins: vec![],
            }),
        );
        store.put_draft(&user, &input).unwrap();
        assert_eq!(store.preview(&user, &id).unwrap_err(), reason);
        let apply = Apply {
            version: 1,
            request_id: "op".into(),
            draft_id: id,
            base: 0,
            preview_hash: "0".repeat(64),
        };
        assert_eq!(store.apply(&user, &apply), Err(reason));
    }
    assert!(
        serde_json::from_value::<Apply>(json!({"version":1,"draftId":"d","requestId":"x",
        "previewHash":"0".repeat(64),"base":0,"approved":true}))
        .is_err()
    );
    assert_eq!(store.config(&user).unwrap().revision, 0);
    assert_eq!(store.receipt(&user, "op").unwrap(), None);
}

fn legacy_layout(db: &Connection, version: u8) {
    db.execute_batch("DROP TABLE revision_access; DROP TABLE world_event; DROP TABLE world_receipt; DROP TABLE lens_parent;
 DROP TABLE world_pin; DROP TABLE world_edge; DROP TABLE world_node; DROP TABLE world_revision;
 DROP TABLE journal_import; DROP TABLE world_head;
 ALTER TABLE passage DROP COLUMN authority_rank; ALTER TABLE passage DROP COLUMN origin_taint_json;
 ALTER TABLE observation DROP COLUMN authority_rank; ALTER TABLE observation DROP COLUMN origin_taint_json;").unwrap();
    if version < 4 {
        db.execute_batch("ALTER TABLE config DROP COLUMN annotation;")
            .unwrap();
    }
    db.pragma_update(None, "user_version", version).unwrap();
}
