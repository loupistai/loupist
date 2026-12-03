//! The owner and source of a parked Pi tool, captured before its card is streamed.
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, LazyLock, Mutex},
};
use tokio::sync::oneshot;

use super::{
    approvals::{ApprovalDecision, ApprovalState, ChatApproval, Response, APPROVAL_WAIT},
    questions::{ChatQuestion, QuestionAnswer, QuestionState},
};

#[derive(Clone, Default)]
pub(crate) struct Source {
    pub epoch: Option<Arc<str>>,
    pub owner: String,
    pub chat: Option<String>,
    pub message: Option<String>,
    pub run: Option<String>,
    pub opening_task: Option<String>,
}

#[derive(Clone)]
pub(crate) enum Card {
    Approval(ChatApproval),
    Question(ChatQuestion),
}

impl Card {
    pub fn id(&self) -> &str {
        match self {
            Self::Approval(card) => &card.request_id,
            Self::Question(card) => &card.request_id,
        }
    }

    pub fn expires_at(&self) -> i64 {
        let at = match self {
            Self::Approval(card) => card.requested_at_ms,
            Self::Question(card) => card.requested_at_ms,
        };
        at.saturating_add(APPROVAL_WAIT.as_millis() as i64)
    }

    fn expire(&mut self) {
        match self {
            Self::Approval(card) => card.state = ApprovalState::Expired,
            Self::Question(card) => card.state = QuestionState::Expired,
        }
    }
}

#[derive(Clone)]
pub(crate) struct Record {
    pub source: Source,
    pub card: Card,
    pub settled_at: Option<i64>,
    pub submitting: bool,
}

enum Sender {
    Approval(oneshot::Sender<SubmittedApproval>),
    Committing,
    Question(oneshot::Sender<QuestionAnswer>),
}

struct Parked {
    record: Record,
    token: Arc<()>,
    sender: Sender,
}

#[derive(Default)]
struct Registry {
    parked: HashMap<String, Parked>,
    recent: VecDeque<Record>,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);
fn registry() -> std::sync::MutexGuard<'static, Registry> {
    REGISTRY.lock().unwrap_or_else(|error| error.into_inner())
}

impl Registry {
    fn archive(&mut self, mut record: Record) {
        record.submitting = false;
        record.settled_at = Some(crate::commands::now_ms());
        self.recent.push_back(record);
        if self.recent.len() > 256 {
            self.recent.pop_front();
        }
    }

    fn expire(&mut self, id: &str) {
        if let Some(mut entry) = self.parked.remove(id) {
            entry.record.card.expire();
            self.archive(entry.record);
        }
    }
}

fn park<D>(
    source: Source,
    card: Card,
    sender: Sender,
    receiver: oneshot::Receiver<D>,
) -> Response<D> {
    let token = Arc::new(());
    let id = card.id().to_owned();
    let owner = source.owner.clone();
    let mut registry = self::registry();
    registry
        .recent
        .retain(|row| row.card.id() != id || row.source.owner != owner);
    registry.parked.insert(
        id.clone(),
        Parked {
            record: Record {
                source,
                card,
                settled_at: None,
                submitting: false,
            },
            sender,
            token: token.clone(),
        },
    );
    drop(registry);
    crate::briefings::desktop::changed(&owner);
    Response::new(receiver, move || {
        let mut registry = self::registry();
        if registry.parked.get(&id).is_some_and(|entry| {
            Arc::ptr_eq(&entry.token, &token) && !matches!(entry.sender, Sender::Committing)
        }) {
            registry.expire(&id);
            drop(registry);
            crate::briefings::desktop::changed(&owner);
        }
    })
}

pub(crate) fn approval(source: Source, card: ChatApproval) -> Response<SubmittedApproval> {
    let (send, recv) = oneshot::channel();
    park(source, Card::Approval(card), Sender::Approval(send), recv)
}

pub(crate) fn question(source: Source, card: ChatQuestion) -> Response<QuestionAnswer> {
    let (send, recv) = oneshot::channel();
    park(source, Card::Question(card), Sender::Question(send), recv)
}

/// The progress reducer maps Pi call IDs to canonical transcript step IDs.
pub(super) fn place(request: &str, item: &str) {
    let mut registry = registry();
    let Registry { parked, recent } = &mut *registry;
    let record = if let Some(entry) = parked.get_mut(request) {
        &mut entry.record
    } else if let Some(record) = recent.iter_mut().rev().find(|r| r.card.id() == request) {
        record
    } else {
        return;
    };
    let slot = match &mut record.card {
        Card::Approval(card) => &mut card.item_id,
        Card::Question(card) => &mut card.item_id,
    };
    if slot.as_deref() != Some(item) {
        *slot = Some(item.into());
        drop(registry);
        crate::briefings::desktop::attention_changed();
    }
}

pub(crate) fn records(owner: &str) -> Vec<Record> {
    let registry = registry();
    registry
        .parked
        .values()
        .map(|entry| &entry.record)
        .chain(&registry.recent)
        .filter(|row| row.source.owner == owner)
        .cloned()
        .collect()
}

/// A decision is reserved once and acknowledged only after the broker commits the
/// reviewed grant. Dropping its work (including cancellation) rejects the receipt.
pub(crate) struct SubmittedApproval {
    pub decision: ApprovalDecision,
    id: String,
    token: Arc<()>,
    ack: Option<oneshot::Sender<bool>>,
}

impl SubmittedApproval {
    #[cfg(test)]
    pub fn finish(mut self, committed: bool) {
        let _ = self.apply((), || committed.then_some(()).ok_or(()));
    }

    /// A removed/replaced registration cannot install a grant. Only the short
    /// local persistence step runs under the registry lock, after network setup.
    pub fn apply<T, E>(
        &mut self,
        cancelled: E,
        action: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let Some(ack) = self.ack.take() else {
            return Err(cancelled);
        };
        let mut registry = registry();
        let current = registry.parked.get(&self.id).is_some_and(|e| {
            Arc::ptr_eq(&e.token, &self.token)
                && e.record.card.expires_at() > crate::commands::now_ms()
        });
        let result = if current { action() } else { Err(cancelled) };
        if registry
            .parked
            .get(&self.id)
            .is_some_and(|e| Arc::ptr_eq(&e.token, &self.token))
        {
            let mut entry = registry.parked.remove(&self.id).expect("checked above");
            if let Card::Approval(card) = &mut entry.record.card {
                card.state = self.state(result.is_ok());
            }
            let owner = entry.record.source.owner.clone();
            registry.archive(entry.record);
            drop(registry);
            crate::briefings::desktop::changed(&owner);
        }
        let _ = ack.send(result.is_ok());
        result
    }

    pub fn state(&self, committed: bool) -> ApprovalState {
        match (committed, self.decision) {
            (true, ApprovalDecision::Once) => ApprovalState::AllowedOnce,
            (true, ApprovalDecision::Always) => ApprovalState::AlwaysAllowed,
            (true, ApprovalDecision::Deny) => ApprovalState::Declined,
            _ => ApprovalState::Expired,
        }
    }
}

impl Drop for SubmittedApproval {
    fn drop(&mut self) {
        let _ = self.apply((), || Err::<(), _>(()));
    }
}

pub(crate) fn submit(
    owner: &str,
    id: &str,
    decision: ApprovalDecision,
) -> Result<oneshot::Receiver<bool>, super::approvals::DecideError> {
    use super::approvals::DecideError;
    let mut registry = registry();
    let entry = registry
        .parked
        .get_mut(id)
        .filter(|entry| {
            entry.record.source.owner == owner
                && matches!(entry.sender, Sender::Approval(_))
                && entry.record.card.expires_at() > crate::commands::now_ms()
        })
        .ok_or(DecideError::NotWaiting)?;
    let Sender::Approval(sender) = std::mem::replace(&mut entry.sender, Sender::Committing) else {
        unreachable!()
    };
    entry.record.submitting = true;
    let (ack, receipt) = oneshot::channel();
    let submitted = SubmittedApproval {
        decision,
        id: id.into(),
        token: entry.token.clone(),
        ack: Some(ack),
    };
    drop(registry);
    crate::briefings::desktop::changed(owner);
    sender
        .send(submitted)
        .map_err(|_| DecideError::NotWaiting)?;
    Ok(receipt)
}

#[cfg(test)]
pub(crate) fn decide(
    owner: &str,
    id: &str,
    decision: ApprovalDecision,
) -> Result<(), super::approvals::DecideError> {
    submit(owner, id, decision).map(drop)
}

pub(crate) fn answer(
    owner: &str,
    id: &str,
    answer: QuestionAnswer,
) -> Result<(), super::questions::AnswerError> {
    use super::questions::AnswerError;
    let mut registry = registry();
    let entry = registry
        .parked
        .get(id)
        .filter(|entry| {
            entry.record.source.owner == owner
                && entry.record.card.expires_at() > crate::commands::now_ms()
        })
        .ok_or(AnswerError::NotWaiting)?;
    let Card::Question(question) = &entry.record.card else {
        return Err(AnswerError::NotWaiting);
    };
    answer
        .validate(question.options.len())
        .map_err(AnswerError::Invalid)?;
    let mut entry = registry.parked.remove(id).expect("checked above");
    let Sender::Question(sender) = entry.sender else {
        unreachable!()
    };
    let result = sender.send(answer.clone());
    if let Card::Question(card) = &mut entry.record.card {
        if result.is_ok() {
            card.answer = Some(answer);
            card.state = QuestionState::Answered;
        } else {
            card.state = QuestionState::Expired;
        }
    }
    registry.archive(entry.record);
    drop(registry);
    crate::briefings::desktop::changed(owner);
    result.map_err(|_| AnswerError::NotWaiting)
}

pub(crate) fn forget_where(owner: &str, predicate: impl Fn(&Source) -> bool) {
    let mut registry = registry();
    let ids: Vec<_> = registry
        .parked
        .iter()
        .filter(|(_, e)| e.record.source.owner == owner && predicate(&e.record.source))
        .map(|(id, _)| id.clone())
        .collect();
    if ids.is_empty() {
        return;
    }
    for id in ids {
        registry.expire(&id);
    }
    drop(registry);
    crate::briefings::desktop::changed(owner);
}

#[cfg(any(test, feature = "eval-harness"))]
pub(crate) fn forget(id: &str) {
    let mut registry = registry();
    if let Some(owner) = registry
        .parked
        .get(id)
        .map(|e| e.record.source.owner.clone())
    {
        registry.expire(id);
        drop(registry);
        crate::briefings::desktop::changed(&owner);
    }
}
