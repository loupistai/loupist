use loupist_knowledge::{Actor, Context, Failure, Owner, Scope, Store};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::AtomicI32;

mod author;
mod compatibility;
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
        identity: Box<Identity>,
        destination: String,
        view: String,
        source: String,
        digest: String,
    },
    Open {
        path: String,
    },
    Author(Box<author::Request>),
    Close {},
}

pub struct Session {
    id: String,
    ledger: Option<std::path::PathBuf>,
    maintenance: bool,
    store: Store,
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
    if matches!(command, Author(_) | Adopt { .. }) != revoked.is_some() {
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
    let Session { store, .. } = active;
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
        Author(request) => request.run(store, revoked.ok_or(Failure::Denied)?),
    }
}
