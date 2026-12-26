use super::Error;
use serde::Serialize;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    UpgradeRequired,
    NewerData,
    UpgradeInProgress,
    RecoveryRequired,
    Invalid,
    Denied,
    Unsupported,
    Missing,
    EntityNotFound,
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

#[test]
fn serialized_failures_match_native_contract() -> serde_json::Result<()> {
    use serde::de::value::{Error, U32Deserializer};
    use serde::Deserialize;

    let expected: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../tests/native-failures.json"))?;
    // Enumerate Serde's unit variant indices so new variants cannot escape the contract.
    let replies = (0..)
        .map_while(|i| Failure::deserialize(U32Deserializer::<Error>::new(i)).ok())
        .map(|failure| serde_json::to_value(Result::<(), _>::Err(failure)))
        .collect::<serde_json::Result<Vec<_>>>()?;
    assert_eq!(replies, expected);
    Ok(())
}
