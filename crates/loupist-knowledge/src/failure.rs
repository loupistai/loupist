use super::Error;
use serde::Serialize;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
    #[serde(rename = "upgrade_required")]
    UpgradeRequired,
    #[serde(rename = "newer_data")]
    NewerData,
    #[serde(rename = "upgrade_in_progress")]
    UpgradeInProgress,
    #[serde(rename = "recovery_required")]
    RecoveryRequired,
    Invalid,
    Denied,
    Unsupported,
    Missing,
    #[serde(rename = "entity_not_found")]
    EntityNotFound,
    #[serde(rename = "community_not_found")]
    CommunityNotFound,
    Unconfirmed,
    Stale,
    Conflict,
    Unavailable,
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
