use loupist_knowledge::{
    Apply, Config, Document, Draft, ObjectRef, Preview, Receipt, Selection, Settings, State,
};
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

#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum Reply {
    Config(Snapshot),
    Staged { draft_id: String },
    Draft(Option<PrivateDraft>),
    Preview(Box<Review>),
    Receipt(Option<Receipt>),
}

#[derive(Serialize)]
pub struct Snapshot {
    revision: i64,
    state: VisibleState,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum VisibleState {
    Available(Definition),
    Restricted,
    Unsupported,
}

#[derive(Serialize)]
struct Definition {
    settings: Settings,
    pins: Vec<Citation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Citation {
    object: ObjectRef,
    route_id: String,
    digest: String,
    selection: Selection,
    selected_digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateDraft {
    draft_id: String,
    revision: i64,
    base: i64,
    intent: String,
    questions: Vec<String>,
    document: Definition,
    rollback_from: Option<i64>,
}

/// Serialize for display, but keep the issued object on the host for confirmation.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    draft: PrivateDraft,
    before: Snapshot,
    preview_hash: String,
}

impl Review {
    pub(crate) fn from_preview(value: Preview) -> Self {
        Self {
            draft: value.draft.into(),
            before: value.before.into(),
            preview_hash: value.preview_hash,
        }
    }

    pub(crate) fn application(&self, request_id: &str) -> Apply {
        Apply {
            version: 1,
            request_id: request_id.to_owned(),
            draft_id: self.draft.draft_id.clone(),
            base: self.draft.base,
            preview_hash: self.preview_hash.clone(),
        }
    }
}

impl From<Config> for Snapshot {
    fn from(config: Config) -> Self {
        Self {
            revision: config.revision,
            state: match config.state {
                State::Restricted => VisibleState::Restricted,
                State::Unsupported => VisibleState::Unsupported,
                State::Available(doc) => VisibleState::Available(doc.into()),
            },
        }
    }
}

impl From<Document> for Definition {
    fn from(doc: Document) -> Self {
        Self {
            settings: doc.settings,
            pins: doc
                .pins
                .into_iter()
                .map(|pin| Citation {
                    object: pin.object,
                    route_id: pin.route_id,
                    digest: pin.digest,
                    selection: pin.selection,
                    selected_digest: pin.selected_digest,
                })
                .collect(),
        }
    }
}

impl From<Draft> for PrivateDraft {
    fn from(draft: Draft) -> Self {
        Self {
            draft_id: draft.draft_id,
            revision: draft.revision,
            base: draft.base,
            intent: draft.intent,
            questions: draft.questions,
            document: draft.document.into(),
            rollback_from: draft.rollback_from,
        }
    }
}
