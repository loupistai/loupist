use loupist_knowledge::{Actor, Context, Failure, Owner, Scope, Store};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::AtomicI32;

mod author;
mod compatibility;
#[cfg(windows)]
mod publish;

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
    #[cfg(windows)]
    Publish {
        path: String,
    },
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
    Existing {
        path: String,
    },
    Provision {
        identity: Box<Identity>,
        request: String,
    },
    Author(Box<author::Request>),
    Explain {
        identity: Box<Identity>,
    },
    Lens {
        proof: Box<loupist_knowledge::LensProof>,
    },
    Close {},
}

pub struct Session {
    id: String,
    ledger: compatibility::Guard,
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
    if matches!(
        command,
        Provision { .. } | Author(_) | Adopt { .. } | Explain { .. } | Lens { .. }
    ) != revoked.is_some()
    {
        return Err(Failure::Denied);
    }
    if let Capabilities {} = command {
        return Store::capabilities().map_err(Failure::from);
    }
    #[cfg(windows)]
    if let Publish { path } = command {
        if owner.is_some() || !compatibility::session_id(&session) {
            return Err(Failure::Denied);
        }
        return publish::install(&path, &session);
    }
    let maintenance = matches!(command, Upgrade { .. });
    let existing = matches!(command, Existing { .. });
    if let Open { path } | Upgrade { path } | Existing { path } = command {
        if owner.is_some() || session.len() != 36 || !std::path::Path::new(&path).is_absolute() {
            return Err(Failure::Unavailable);
        }
        let ledger = compatibility::Guard::open(std::path::Path::new(&path))?;
        *owner = Some(Session {
            id: session,
            ledger,
            maintenance,
            store: if maintenance {
                Store::upgrade_stage(path)?
            } else if existing {
                Store::open_existing(path)?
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
    active.ledger.check()?;
    if matches!(command, Adopt { .. }) != active.maintenance {
        return Err(Failure::Denied);
    }
    let Session { store, .. } = active;
    match command {
        #[cfg(windows)]
        Publish { .. } => Err(Failure::Denied),
        Existing { .. } | Open { .. } | Close {} | Capabilities {} | Upgrade { .. } => {
            Err(Failure::Unavailable)
        }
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
        Provision { identity, request } => {
            let word = revoked.ok_or(Failure::Denied)?;
            store.provision_project(&identity.context(), &request, || {
                word.load(std::sync::atomic::Ordering::SeqCst) == 0
            })?;
            Ok(Value::Null)
        }
        Explain { identity } => encode(store.explain_denial(&identity.context())?),
        Lens { proof } => {
            let word = revoked.ok_or(Failure::Denied)?;
            store.verify_lens(&proof, || {
                word.load(std::sync::atomic::Ordering::SeqCst) == 0
            })?;
            Ok(json!(true))
        }
        Author(request) => request.run(store, revoked.ok_or(Failure::Denied)?),
    }
}
