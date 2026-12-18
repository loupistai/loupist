#![forbid(unsafe_code)]

//! In-process setup calls. The host owns storage, identity, grants and user interaction.

mod response;

use loupist_knowledge::{
    Actor, Apply, Context, Document, DraftPut, Error, Proposal, Settings, Store,
};
pub use response::{Failure, Reply, Review};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Stage input for the host's KnowledgeSetupPort adapter.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stage {
    pub version: u32,
    pub request_id: String,
    pub vault_id: String,
    pub base: i64,
    pub world_ref: String,
    pub lens_ref: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    Inspect { version: u32 },
    Stage(Stage),
    Draft { version: u32, draft_id: String },
    Preview { version: u32, draft_id: String },
    Apply(Apply),
    Receipt { version: u32, request_id: String },
}

/// The host must check the live route, membership and permission for this operation.
pub enum Access<'a> {
    Call(&'a Request),
    Confirm(&'a Apply),
}

pub trait Host {
    /// Return a fresh verified principal, including the original session and actor.
    fn authorize(&self, access: Access<'_>) -> Option<Context>;

    /// Resolve the exact permitted versions and their evidence. Never create grants here.
    fn resolve(&self, ctx: &Context, stage: &Stage) -> Option<Document>;
}

pub struct Boundary<'a> {
    store: &'a mut Store,
    host: &'a dyn Host,
}

impl<'a> Boundary<'a> {
    pub fn new(store: &'a mut Store, host: &'a dyn Host) -> Self {
        Self { store, host }
    }

    pub fn call_json(&mut self, bytes: &[u8]) -> Result<Reply, Failure> {
        if bytes.len() > 4096 {
            return Err(Failure::Invalid);
        }
        self.call(serde_json::from_slice(bytes).map_err(|_| Failure::Invalid)?)
    }

    pub fn call(&mut self, request: Request) -> Result<Reply, Failure> {
        request.validate()?;
        let ctx = self
            .host
            .authorize(Access::Call(&request))
            .ok_or(Failure::Denied)?;
        match request {
            Request::Inspect { .. } => Ok(Reply::Config(self.store.config(&ctx)?.into())),
            Request::Stage(stage) => {
                let document = self.host.resolve(&ctx, &stage).ok_or(Failure::Denied)?;
                if matches!(document.settings, Settings::Blank) {
                    return Err(Failure::Unsupported);
                }
                // Bind the original references even when two pairs resolve to identical fields.
                let key = serde_json::to_vec(&(
                    "aie.knowledge.stage.v1",
                    &ctx.scope,
                    &ctx.viewer_id,
                    &ctx.workspace_id,
                    &ctx.session_id,
                    &stage,
                ))
                .map_err(|_| Failure::Invalid)?;
                let draft = DraftPut {
                    version: 1,
                    request_id: stage.request_id,
                    draft_id: format!("{:x}", Sha256::digest(key)),
                    expected_revision: 0,
                    base: stage.base,
                    intent: String::new(),
                    questions: vec![],
                    proposal: Proposal::Edit(document),
                };
                let receipt = self.store.put_draft(&ctx, &draft)?;
                Ok(Reply::Staged {
                    draft_id: receipt.draft_id,
                })
            }
            Request::Draft { draft_id, .. } => Ok(Reply::Draft(
                self.store.draft(&ctx, &draft_id)?.map(Into::into),
            )),
            Request::Preview { draft_id, .. } => {
                let preview = self.store.preview(&ctx, &draft_id)?;
                Ok(Reply::Preview(Box::new(Review::from_preview(preview))))
            }
            Request::Apply(input) => Ok(Reply::Receipt(Some(self.store.apply(&ctx, &input)?))),
            Request::Receipt { request_id, .. } => {
                Ok(Reply::Receipt(self.store.receipt(&ctx, &request_id)?))
            }
        }
    }

    /// Trusted user channel only. Retain the issued review and verify the actual user decision
    /// against it in Host::authorize. No caller request can invoke this method.
    pub fn confirm(&mut self, review: &Review, request_id: &str) -> Result<Apply, Failure> {
        identifier(request_id)?;
        let input = review.application(request_id);
        let ctx = self
            .host
            .authorize(Access::Confirm(&input))
            .ok_or(Failure::Denied)?;
        if ctx.actor != Actor::User {
            return Err(Failure::Denied);
        }
        self.store.confirm(&ctx, &input)?;
        Ok(input)
    }
}

impl Request {
    fn validate(&self) -> Result<(), Failure> {
        let version = match self {
            Self::Inspect { version }
            | Self::Draft { version, .. }
            | Self::Preview { version, .. }
            | Self::Receipt { version, .. } => *version,
            Self::Apply(input) => input.version,
            Self::Stage(stage) => stage.version,
        };
        if version != 1 {
            return Err(Failure::Unsupported);
        }
        match self {
            Self::Stage(input) => {
                revision(input.base)?;
                for value in [
                    &input.request_id,
                    &input.vault_id,
                    &input.world_ref,
                    &input.lens_ref,
                ] {
                    identifier(value)?;
                }
            }
            Self::Apply(input) => {
                revision(input.base)?;
                identifier(&input.request_id)?;
                identifier(&input.draft_id)?;
            }
            Self::Draft { draft_id, .. } | Self::Preview { draft_id, .. } => identifier(draft_id)?,
            Self::Receipt { request_id, .. } => identifier(request_id)?,
            Self::Inspect { .. } => (),
        }
        Ok(())
    }
}

fn revision(value: i64) -> Result<(), Failure> {
    if !(0..=9_007_199_254_740_991).contains(&value) {
        return Err(Failure::Invalid);
    }
    Ok(())
}

fn identifier(value: &str) -> Result<(), Failure> {
    if !(1..=128).contains(&value.len())
        || !value.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric() || b == b'_' || i > 0 && matches!(b, b'.' | b':' | b'-')
        })
    {
        return Err(Failure::Invalid);
    }
    Ok(())
}

impl From<Error> for Failure {
    fn from(value: Error) -> Self {
        match value {
            Error::UpgradeRequired => Self::UpgradeRequired,
            Error::NewerData => Self::NewerData,
            Error::Denied => Self::Denied,
            Error::Invalid => Self::Invalid,
            Error::Unsupported => Self::Unsupported,
            Error::Missing => Self::Missing,
            Error::EntityNotFound => Self::EntityNotFound,
            Error::CommunityNotFound => Self::CommunityNotFound,
            Error::Unconfirmed => Self::Unconfirmed,
            Error::ReviewConflict => Self::Stale,
            Error::RequestConflict | Error::DraftConflict | Error::HeadConflict => Self::Conflict,
            Error::Storage | Error::Divergent | Error::Unavailable => Self::Unavailable,
        }
    }
}
