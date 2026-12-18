use loupist_knowledge::{Actor, Apply, Context, Document, Owner, Scope, Store};
use loupist_knowledge_boundary::{Access, Boundary, Failure, Host, Reply, Request, Review, Stage};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::AtomicI32;

mod author;
mod compatibility;
mod records;
mod world;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Principal {
    host_id: String,
    project_id: String,
    workspace_id: String,
    viewer_id: String,
    caller_key: String,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Identity {
    principal: Principal,
    owner_kind: Kind,
    store_workspace_id: String,
    session_id: String,
    epoch: String,
    actor: Role,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Project,
    StandaloneBot,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Role {
    Agent,
    User,
}

impl Identity {
    fn context(&self) -> Context {
        let p = &self.principal;
        Context {
            scope: Scope {
                host_id: p.host_id.clone(),
                owner: match self.owner_kind {
                    Kind::Project => Owner::Project(p.project_id.clone()),
                    Kind::StandaloneBot => Owner::StandaloneBot(p.project_id.clone()),
                },
            },
            viewer_id: p.viewer_id.clone(),
            workspace_id: self.store_workspace_id.clone(),
            session_id: self.session_id.clone(),
            caller_key: p.caller_key.clone(),
            actor: match self.actor {
                Role::User => Actor::User,
                Role::Agent => Actor::Agent,
            },
        }
    }
}

enum Permit<'a> {
    Stage(&'a Document),
    Call,
    Preview,
    Confirm(&'a Apply),
}

struct Authorized<'a> {
    identity: &'a Identity,
    permit: Permit<'a>,
}

impl Host for Authorized<'_> {
    fn authorize(&self, access: Access<'_>) -> Option<Context> {
        let i = self.identity;
        let p = &i.principal;
        if p.workspace_id.is_empty() || i.epoch.is_empty() {
            return None;
        }
        match (&self.permit, access) {
            (Permit::Stage(_), Access::Call(Request::Stage(_)))
            | (Permit::Call, Access::Call(Request::Draft { .. })) => (),
            (
                Permit::Call,
                Access::Call(Request::Apply(_) | Request::Receipt { .. } | Request::Inspect { .. }),
            )
            | (Permit::Preview, Access::Call(Request::Preview { .. }))
                if i.actor == Role::User => {}
            (Permit::Confirm(a), Access::Confirm(b))
                if i.actor == Role::User
                    && a.version == b.version
                    && a.request_id == b.request_id
                    && a.draft_id == b.draft_id
                    && a.base == b.base
                    && a.preview_hash == b.preview_hash => {}
            _ => return None,
        }
        Some(i.context())
    }

    fn resolve(&self, _: &Context, _: &Stage) -> Option<Document> {
        match self.permit {
            Permit::Stage(doc) => Some(doc.clone()),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    session: String,
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Capabilities {},
    Upgrade {
        path: String,
    },
    Adopt {
        identity: Identity,
        destination: String,
        view: String,
        source: String,
        digest: String,
    },
    Open {
        path: String,
    },
    Stage {
        identity: Identity,
        request: String,
        document: Document,
    },
    Call {
        identity: Identity,
        request: String,
    },
    Preview {
        identity: Identity,
        request: String,
        slot: String,
    },
    Confirm {
        identity: Identity,
        approved: Apply,
        slot: String,
    },
    Release {
        slot: String,
    },
    Records {
        identity: Identity,
        request: Box<records::Request>,
    },
    Author(Box<author::Request>),
    WorldPage(Box<world::Page>),
    World(Box<world::Request>),
    Count {},
    Close {},
}

pub struct Session {
    id: String,
    ledger: Option<std::path::PathBuf>,
    maintenance: bool,
    store: Store,
    pages: Option<world::Page>,
    reviews: HashMap<String, (Identity, Box<Review>)>,
}

fn encode(value: impl serde::Serialize) -> Result<Value, Failure> {
    serde_json::to_value(value).map_err(|_| Failure::Unavailable)
}

pub fn dispatch(
    owner: &mut Option<Session>,
    msg: Message,
    revoked: Option<&AtomicI32>,
) -> Result<Value, Failure> {
    use Command::*;
    let Message { session, command } = msg;
    if matches!(
        command,
        Author(_) | World(_) | WorldPage(_) | Records { .. } | Adopt { .. }
    ) != revoked.is_some()
    {
        return Err(Failure::Denied);
    }
    if let Capabilities {} = command {
        return Ok(Store::capabilities());
    }
    let maintenance = matches!(command, Upgrade { .. });
    if let Open { path } | Upgrade { path } = command {
        if owner.is_some() || session.len() != 36 || !std::path::Path::new(&path).is_absolute() {
            return Err(Failure::Unavailable);
        }
        let ledger = compatibility::ledger(std::path::Path::new(&path));
        compatibility::verify(ledger.as_deref())?;
        *owner = Some(Session {
            id: session,
            ledger,
            maintenance,
            store: if maintenance {
                Store::upgrade_stage(path)?
            } else {
                Store::open(path)?
            },
            pages: None,
            reviews: HashMap::new(),
        });
        return Ok(json!(1));
    }
    // A lost close reply can be retried after a different generation has opened.
    if let Close {} = command {
        if owner.as_ref().is_some_and(|active| active.id == session) {
            *owner = None;
        }
        return Ok(Value::Null);
    }
    let active = owner
        .as_mut()
        .filter(|s| s.id == session)
        .ok_or(Failure::Unavailable)?;
    compatibility::verify(active.ledger.as_deref())?;
    if matches!(command, Adopt { .. }) != active.maintenance {
        return Err(Failure::Denied);
    }
    let Session { store, reviews, .. } = active;
    match command {
        Open { .. } | Close {} | Capabilities {} | Upgrade { .. } => Err(Failure::Unavailable),
        Adopt {
            identity,
            destination,
            view,
            source,
            digest,
        } => {
            use loupist_knowledge::journal::{Journal, Operation};
            let word = revoked.ok_or(Failure::Denied)?;
            let live = || word.load(std::sync::atomic::Ordering::SeqCst) == 0;
            let ctx = identity.context();
            let head = store.author_head(&ctx, live)?;
            Ok(store.journal(
                &ctx,
                head,
                Journal {
                    destination,
                    view,
                    operation: Operation::Import { source, digest },
                },
                live,
            )?)
        }
        Stage {
            identity,
            request,
            document,
        } => {
            let host = Authorized {
                identity: &identity,
                permit: Permit::Stage(&document),
            };
            encode(Boundary::new(store, &host).call_json(request.as_bytes())?)
        }
        Call { identity, request } => {
            let host = Authorized {
                identity: &identity,
                permit: Permit::Call,
            };
            encode(Boundary::new(store, &host).call_json(request.as_bytes())?)
        }
        Preview {
            identity,
            request,
            slot,
        } => {
            if slot.len() != 36 || reviews.len() >= 8 || reviews.contains_key(&slot) {
                return Err(Failure::Unavailable);
            }
            let host = Authorized {
                identity: &identity,
                permit: Permit::Preview,
            };
            let Reply::Preview(review) =
                Boundary::new(store, &host).call_json(request.as_bytes())?
            else {
                return Err(Failure::Unavailable);
            };
            let display = encode(&review)?;
            reviews.insert(slot, (identity, review));
            Ok(display)
        }
        Confirm {
            identity,
            approved,
            slot,
        } => {
            let (issued, review) = reviews.remove(&slot).ok_or(Failure::Denied)?;
            if identity != issued {
                return Err(Failure::Denied);
            }
            let host = Authorized {
                identity: &identity,
                permit: Permit::Confirm(&approved),
            };
            encode(Boundary::new(store, &host).confirm(&review, &approved.request_id)?)
        }
        Release { slot } => {
            reviews.remove(&slot);
            Ok(Value::Null)
        }
        Records { identity, request } => {
            request.run(store, identity, revoked.ok_or(Failure::Denied)?)
        }
        Author(request) => request.run(store, revoked.ok_or(Failure::Denied)?),
        WorldPage(page) => page.push(&mut active.pages, store, revoked.ok_or(Failure::Denied)?),
        World(request) => request.run(store, revoked.ok_or(Failure::Denied)?),
        Count {} => Ok(json!(reviews.len())),
    }
}
