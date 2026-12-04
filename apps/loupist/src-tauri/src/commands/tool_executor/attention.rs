//! A direct Bot Home turn may settle the owner's waiting cards after a clean
//! user message. The same host record and revision are used by the renderer.
use std::sync::atomic::Ordering;

use super::*;
use crate::{
    app::{CommandError, CommandErrorCode},
    chat::{cards, home},
    commands::{attention as host, triggers},
    scheduled_tasks::{
        service,
        types::{ScheduleAction, ScheduleReceipt, Task, TaskStatus, WatchPreset},
    },
};
use host::BotAttentionKind;

const CONFLICT_NEXT: &str = "That waiting item already changed. Call attention_list once to read its current state before replying, and do not create a duplicate.";
const SAME_TURN_NEXT: &str = "Leave the proposal paused for the user to review on its card; do not retry attention_resolve in this reply.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resolve {
    item_id: String,
    kind: BotAttentionKind,
    expected_revision: Option<u64>,
    version: Option<u32>,
    sha256: Option<String>,
    choice: Option<u8>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dismiss {
    item_id: String,
    kind: BotAttentionKind,
    expected_revision: Option<u64>,
}

struct DirectTurn<'a> {
    source_message_id: &'a str,
    user_at_ms: i64,
}

impl DirectTurn<'_> {
    fn require_prior(&self, origin: Option<&str>, created_at_ms: i64) -> Result<(), BrokerError> {
        if origin == Some(self.source_message_id) || created_at_ms >= self.user_at_ms {
            return Err(BrokerError::invalid(
                "item_id",
                "This proposal was created in this reply and must be shown to the user before it can be turned on.",
            ).with_next(SAME_TURN_NEXT));
        }
        Ok(())
    }
}

fn conflicted() -> BrokerError {
    BrokerError::Conflict.with_next(CONFLICT_NEXT)
}

fn settlement_error(error: CommandError) -> BrokerError {
    if matches!(
        error.code,
        CommandErrorCode::Conflict | CommandErrorCode::NotFound
    ) {
        return conflicted();
    }
    command_error(error)
}

fn require_id(id: &str) -> Result<(), BrokerError> {
    if id.trim().is_empty() || id.chars().count() > 128 {
        return Err(BrokerError::Malformed);
    }
    Ok(())
}

impl AppToolExecutor {
    fn is_owner_home(&self, policy: &ToolPolicy) -> bool {
        self.capture
            .surface
            .as_ref()
            .is_some_and(|surface| surface.is_bot())
            && self.loupist_id == policy.loupist_id
            && self.capture.bound_chat_id.as_deref() == Some(policy.session_id.as_str())
            && policy.session_id == home::home_thread_id(&self.loupist_id)
    }

    fn require_clean_direct_bot_approval(
        &self,
        policy: &ToolPolicy,
        method: ToolMethod,
        args: &Value,
    ) -> Result<DirectTurn<'_>, BrokerError> {
        let refused = || {
            BrokerError::Execution(
                "This reply read a file, attachment or shared pack, so only the user can turn this item on from its card.".into(),
            ).with_attention_next()
        };
        if !self.is_owner_home(policy)
            || self.capture.unattended_run_id.is_some()
            || self.capture.host_handoff
            || policy.as_of.is_some()
            || self.capture.as_of_turn.load(Ordering::Acquire)
        {
            return Err(refused());
        }
        let source_message_id = self
            .capture
            .source_message_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(refused)?;
        let user_id = self
            .capture
            .principle_user_message_id
            .as_deref()
            .filter(|id| *id != source_message_id)
            .ok_or_else(refused)?;
        let chat = self
            .state
            .store
            .get_chat_in_loupist(&self.loupist_id, &policy.session_id)
            .map_err(store_error)?
            .ok_or_else(refused)?;
        let user = chat
            .messages
            .iter()
            .find(|message| message.id == user_id && pasted::typed_by_user(message))
            .ok_or_else(refused)?;
        self.capture.turn_taint.enforce(method, args)?;
        Ok(DirectTurn {
            source_message_id,
            user_at_ms: user.created_at_ms,
        })
    }

    pub(super) fn attention_list(
        &self,
        policy: &ToolPolicy,
        params: Value,
    ) -> Result<Value, BrokerError> {
        if !self.is_owner_home(policy) {
            return Err(BrokerError::MethodDenied);
        }
        if !params.as_object().is_some_and(serde_json::Map::is_empty) {
            return Err(BrokerError::Malformed);
        }
        let items = host::collect_bot_actionable(
            &self.state,
            &self.loupist_id,
            self.capture.source_message_id.as_deref(),
        )
        .map_err(command_error)?;
        Ok(json!({
            "count": items.len(), "items": items,
            "local_timezone": crate::scheduled_tasks::presets::local_timezone().to_string(),
            "current_time": crate::local_time::now().to_rfc3339(),
        }))
    }

    pub(super) async fn attention_resolve(
        &self,
        policy: &ToolPolicy,
        params: Value,
    ) -> Result<Value, BrokerError> {
        use BotAttentionKind::*;

        let method = ToolMethod::AttentionResolve;
        let turn = self.require_clean_direct_bot_approval(policy, method, &params)?;
        let request: Resolve =
            serde_json::from_value(params.clone()).map_err(|_| BrokerError::Malformed)?;
        require_id(&request.item_id)?;
        let state = &self.state;
        let owner = &self.loupist_id;
        let id = &request.item_id;
        let kind = request.kind;
        let (task, action) = match kind {
            Ask | Offer => {
                let card = cards::waiting(state, owner)
                    .map_err(settlement_error)?
                    .into_iter()
                    .find(|card| {
                        card.id == *id
                            && matches!(
                                (&card.kind, kind),
                                (cards::WaitingKind::Ask(_), Ask)
                                    | (cards::WaitingKind::Offer(_), Offer)
                            )
                    })
                    .ok_or_else(conflicted)?;
                turn.require_prior(None, card.at_ms)?;
                self.capture.turn_taint.enforce(method, &params)?;
                if kind == Ask {
                    let choice = request
                        .choice
                        .filter(|&choice| choice <= 3)
                        .ok_or(BrokerError::Malformed)?;
                    cards::answer_attention(state, owner, id, choice, turn.user_at_ms)
                        .map_err(settlement_error)?;
                    return Ok(json!({"item_id": id, "kind": kind, "resolved": true}));
                }
                (
                    host::with_decision(state, || {
                        cards::accept_attention(
                            state,
                            owner,
                            id,
                            turn.user_at_ms,
                            turn.source_message_id,
                        )
                    })
                    .map_err(settlement_error)?,
                    ScheduleAction::Created,
                )
            }
            Proposal | TriggerProposal | TriggerUpdate | TaskPaused => {
                let task = host::waiting_task(state, owner, kind, id, request.expected_revision)
                    .map_err(settlement_error)?;
                let origin = host::origin(&task, kind);
                let created = if (kind == TriggerUpdate && origin.is_none()) || kind == TaskPaused {
                    task.updated_at_ms
                } else {
                    task.created_at_ms
                };
                turn.require_prior(origin, created)?;
                schedules::require_task_memory(state, policy, &task)?;
                let mut revision = task.revision;
                let saved = match kind {
                    Proposal => {
                        self.capture.turn_taint.enforce(method, &params)?;
                        service::confirm(state, owner, id, revision)
                    }
                    TaskPaused => {
                        self.capture.turn_taint.enforce(method, &params)?;
                        service::set_status(state, owner, id, revision, TaskStatus::Active)
                    }
                    _ => {
                        let version = request
                            .version
                            .filter(|&version| version > 0)
                            .ok_or(BrokerError::Malformed)?;
                        let sha256 = request
                            .sha256
                            .as_deref()
                            .filter(|pin| {
                                pin.len() == 64
                                    && pin.bytes().all(|byte| {
                                        byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
                                    })
                            })
                            .ok_or(BrokerError::Malformed)?;
                        if kind == TriggerProposal && can_review_bundled(&task, sha256) {
                            let checked = triggers::test_now_guarded(
                                state,
                                owner,
                                id,
                                revision,
                                version,
                                sha256,
                                || {
                                    self.require_clean_direct_bot_approval(policy, method, &params)
                                        .map(|_| ())
                                        .map_err(|_| host::item_changed())
                                },
                            )
                            .await;
                            self.require_clean_direct_bot_approval(policy, method, &params)?;
                            revision = checked.map_err(settlement_error)?.1;
                            let fresh = host::waiting_task(state, owner, kind, id, Some(revision))
                                .map_err(settlement_error)?;
                            turn.require_prior(host::origin(&fresh, kind), fresh.created_at_ms)?;
                        }
                        self.capture.turn_taint.enforce(method, &params)?;
                        triggers::approve(state, owner, id, revision, version, sha256)
                    }
                };
                (saved.map_err(settlement_error)?, ScheduleAction::Resumed)
            }
            HandoffQuestion | TriggerFailing | WatchQuiet | WatchLoud => {
                return Err(BrokerError::Malformed)
            }
        };
        self.publish_attention_receipt(&task, action);
        Ok(
            json!({"item_id": id, "kind": kind, "resolved": true, "task_id": task.id, "revision": task.revision, "status": task.status, "awaiting_confirmation": task.awaiting_confirmation}),
        )
    }

    pub(super) fn attention_dismiss(
        &self,
        policy: &ToolPolicy,
        params: Value,
    ) -> Result<Value, BrokerError> {
        let method = ToolMethod::AttentionDismiss;
        self.require_clean_direct_bot_approval(policy, method, &params)?;
        let request: Dismiss =
            serde_json::from_value(params.clone()).map_err(|_| BrokerError::Malformed)?;
        require_id(&request.item_id)?;
        if !request.kind.dismissible() {
            return Err(BrokerError::Malformed);
        }
        self.capture.turn_taint.enforce(method, &params)?;
        if let Some((task, action)) =
            host::guarded(&self.state, &self.loupist_id, None, None, || {
                host::dismiss_item(
                    &self.state,
                    &self.loupist_id,
                    request.kind,
                    &request.item_id,
                    request.expected_revision,
                    None,
                )
            })
            .map_err(settlement_error)?
        {
            self.publish_attention_receipt(&task, action);
        }
        Ok(json!({"item_id": request.item_id, "kind": request.kind, "dismissed": true}))
    }

    fn publish_attention_receipt(&self, task: &Task, action: ScheduleAction) {
        if let Some(sink) = &self.capture.schedule_sink {
            sink(ScheduleReceipt::from_task(task, action));
        }
    }
}

fn can_review_bundled(task: &Task, sha256: &str) -> bool {
    let template = match task.watch.preset {
        Some(WatchPreset::PriceMove) => "price-band",
        Some(WatchPreset::FactChanges) => "world-change",
        _ => return false,
    };
    task.trigger
        .as_ref()
        .is_some_and(|trigger| trigger.proposal_test.is_none() && trigger.pending.is_none())
        && triggers::template_source(template)
            .is_ok_and(|code| crate::util::sha256(code.as_bytes()) == sha256)
}
