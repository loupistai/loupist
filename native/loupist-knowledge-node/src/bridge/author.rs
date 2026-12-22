use super::{Identity, Role, Store};
use loupist_knowledge::Failure;
use loupist_knowledge::{ObjectRef, Pin, Selection};
use serde::{de::Error, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::str::FromStr;
use std::sync::atomic::{AtomicI32, Ordering};

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Request {
    Inspect {
        version: u32,
        identity: Identity,
    },
    Journal {
        version: u32,
        identity: Identity,
        #[serde(deserialize_with = "decimal")]
        scope_epoch: i64,
        #[serde(deserialize_with = "decimal")]
        config_revision: i64,
        request: loupist_knowledge::journal::Journal,
    },
    Capture {
        version: u32,
        identity: Identity,
        #[serde(deserialize_with = "decimal")]
        scope_epoch: i64,
        #[serde(deserialize_with = "decimal")]
        config_revision: i64,
        route_id: String,
        restricted: Option<bool>,
        object: ObjectRef,
        source: String,
        selection: Selection,
    },
    Verify {
        version: u32,
        identity: Identity,
        #[serde(deserialize_with = "decimal")]
        scope_epoch: i64,
        #[serde(deserialize_with = "decimal")]
        config_revision: i64,
        pins: Vec<Passage>,
    },
}

impl Request {
    pub(super) fn run(self, store: &mut Store, revoked: &AtomicI32) -> Result<Value, Failure> {
        let (version, identity) = match &self {
            Self::Inspect { version, identity }
            | Self::Journal {
                version, identity, ..
            }
            | Self::Capture {
                version, identity, ..
            }
            | Self::Verify {
                version, identity, ..
            } => (*version, identity),
        };
        if version != 1 {
            return Err(Failure::Unsupported);
        }
        let live = || revoked.load(Ordering::SeqCst) == 0;
        if !live()
            || identity.actor != Role::User
            || identity.principal.workspace_id.trim().is_empty()
            || identity.epoch.trim().is_empty()
        {
            return Err(Failure::Denied);
        }
        let ctx = identity.context();
        let ((epoch, revision), pin) = match self {
            Self::Journal {
                scope_epoch,
                config_revision,
                mut request,
                identity,
                ..
            } => {
                if let loupist_knowledge::journal::Operation::Query { request: query, .. } =
                    &mut request.operation
                {
                    query.grant_epoch = identity.epoch;
                }
                return Ok(store.journal(&ctx, (scope_epoch, config_revision), request, live)?);
            }
            Self::Inspect { .. } => (store.author_head(&ctx, live)?, None),
            Self::Capture {
                scope_epoch,
                config_revision,
                route_id,
                restricted,
                object,
                source,
                selection,
                ..
            } => {
                if object.author_route(selection)? != route_id {
                    return Err(Failure::Invalid);
                }
                let head = (scope_epoch, config_revision);
                let pin = store.capture_author_source(
                    &ctx,
                    head,
                    object,
                    (&source, restricted.unwrap_or(true)),
                    selection,
                    live,
                )?;
                (head, Some(pin))
            }
            Self::Verify {
                scope_epoch,
                config_revision,
                pins,
                ..
            } => {
                let head = (scope_epoch, config_revision);
                let pins: Vec<_> = pins.into_iter().map(Pin::from).collect();
                store.verify_author_pins(&ctx, head, &pins, live)?;
                (head, None)
            }
        };
        if !live() {
            return Err(Failure::Denied);
        }
        let mut reply =
            json!({"scopeEpoch":epoch.to_string(),"configRevision":revision.to_string()});
        if let Some(pin) = pin {
            let mut value = super::encode(&pin)?;
            value["grantEpoch"] = json!(pin.grant_epoch.to_string());
            reply["pin"] = value;
        }
        Ok(reply)
    }
}

fn decimal<'de, D: Deserializer<'de>, T: FromStr>(d: D) -> std::result::Result<T, D::Error> {
    let digits = String::deserialize(d)?;
    if digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(D::Error::custom("invalid revision"));
    }
    digits
        .parse()
        .map_err(|_| D::Error::custom("invalid revision"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Passage {
    object: ObjectRef,
    route_id: String,
    binding: String,
    #[serde(deserialize_with = "decimal")]
    grant_epoch: i64,
    digest: String,
    selection: Selection,
    selected_digest: String,
}

impl From<Passage> for Pin {
    fn from(pin: Passage) -> Self {
        Self {
            object: pin.object,
            route_id: pin.route_id,
            binding: pin.binding,
            grant_epoch: pin.grant_epoch,
            digest: pin.digest,
            selection: pin.selection,
            selected_digest: pin.selected_digest,
        }
    }
}
