#![forbid(unsafe_code)]

//! Local Loupist setup store. The host supplies authenticated context, grants, the private
//! database path, verified source bindings and user decisions outside request JSON.

mod access;
mod assets;
pub mod belief;
mod config;
mod evidence;
mod failure;
mod figi;
mod identity_review;
pub mod ingest;
pub mod journal;
mod lens;
mod local_assets;
mod observations;
mod records;
mod scope;
mod store;
pub mod world;

pub use assets::*;
pub use config::*;
pub use evidence::{ObjectRef, Pin, Selection};
pub use failure::Failure;
pub use figi::*;
pub use identity_review::{IdentityDecision, IdentityReview, ReviewEntry};
pub use lens::LensProof;
pub use local_assets::*;
pub use observations::*;
pub use records::{Original, VerifiedOriginal};
pub use scope::{Actor, Context, Owner, Scope};
pub use store::Store;

use serde::Serialize;
use sha2::{Digest, Sha256};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("upgrade_required")]
    UpgradeRequired,
    #[error("newer_data")]
    NewerData,
    #[error("access denied")]
    Denied,
    #[error("unsupported version or capability")]
    Unsupported,
    #[error("invalid input")]
    Invalid,
    #[error("draft or revision not found")]
    Missing,
    #[error("entity_not_found")]
    EntityNotFound,
    #[error("community_not_found")]
    CommunityNotFound,
    #[error("draft changed")]
    DraftConflict,
    #[error("current revision changed")]
    HeadConflict,
    #[error("request ID already used")]
    RequestConflict,
    #[error("review changed")]
    ReviewConflict,
    #[error("missing user confirmation")]
    Unconfirmed,
    #[error("evidence unavailable")]
    Unavailable,
    #[error("source revision has different bytes")]
    Divergent,
    #[error("storage failure")]
    Storage,
}

// Never forward SQLite diagnostics or protected payloads to a caller.
impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

fn json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Invalid)
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn fingerprint(domain: &str, input: impl Serialize) -> Result<String> {
    Ok(digest(
        json(&("aie.knowledge.v1", domain, input))?.as_bytes(),
    ))
}

fn id(value: &str) -> Result<()> {
    if !(1..=128).contains(&value.len())
        || !value.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric() || b == b'_' || (i > 0 && matches!(b, b'.' | b':' | b'-'))
        })
    {
        return Err(Error::Invalid);
    }
    Ok(())
}
