//! Asking the user from inside a running tool call (composer spec D3): a
//! custom connection's unapproved read-only tool.
use std::sync::atomic::Ordering;

use super::*;
use crate::chat::approvals::{self, ApprovalDecision, ApprovalState, ChatApproval};

/// How a card ended, as the caller must tell them apart: a decline pauses a
/// kind for the reply, an unasked card refuses only this call.
pub(in crate::commands::tool_executor) enum AskOutcome {
    Answered(Box<ApprovalReview>),
    NoAnswer,
    Unasked,
}

/// Keep both the transcript and the command receipt attached to the broker's
/// actual permission write, including early returns and cancelled futures.
pub(in crate::commands::tool_executor) struct ApprovalReview {
    submitted: Option<crate::chat::waiting::SubmittedApproval>,
    card: ChatApproval,
    call_id: Option<String>,
    sink: ApprovalSink,
}

impl ApprovalReview {
    pub fn decision(&self) -> ApprovalDecision {
        self.submitted.as_ref().expect("answered review").decision
    }

    pub fn commit<T, E>(
        mut self,
        cancelled: E,
        action: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let mut submitted = self.submitted.take().expect("answered review");
        let result = submitted.apply(cancelled, action);
        self.card.state = submitted.state(result.is_ok());
        result
    }
}

impl Drop for ApprovalReview {
    fn drop(&mut self) {
        if self.card.state == ApprovalState::Waiting {
            self.card.state = ApprovalState::Expired;
        }
        (self.sink)(self.call_id.take(), self.card.clone());
    }
}

impl AppToolExecutor {
    pub(super) fn waiting_source(&self) -> crate::chat::waiting::Source {
        crate::chat::waiting::Source {
            epoch: Some(self.state.instance_id.clone()),
            owner: self.loupist_id.clone(),
            chat: self.capture.bound_chat_id.clone(),
            run: self.capture.chat_run_id.clone(),
            message: self.capture.source_message_id.clone(),
            opening_task: self.capture.opening_task_id.clone(),
        }
    }

    /// Shows `approval` as a waiting card at the calling step and waits for the
    /// user, the wait limit or the run stopping; the card then shows the
    /// outcome.
    pub(super) async fn ask_user(&self, approval: ChatApproval) -> AskOutcome {
        if self.capture.unattended_run_id.is_some() {
            return AskOutcome::Unasked;
        }
        let Some(sink) = self.capture.approval_sink.as_ref() else {
            return AskOutcome::Unasked;
        };
        // The stream loop drops a card past the limit, so the call would wait
        // on a card nobody sees; count here instead.
        let shown = self.capture.approvals_shown.fetch_update(
            Ordering::AcqRel,
            Ordering::Acquire,
            |count| (count < crate::chat::progress::MAX_PROGRESS_APPROVALS).then_some(count + 1),
        );
        if shown.is_err() {
            return AskOutcome::Unasked;
        }
        let call_id = current_tool_call_id();
        let receiver = crate::chat::waiting::approval(self.waiting_source(), approval.clone());
        let admission = park_tool_for_user();
        sink(call_id.clone(), approval.clone());
        let mut review = ApprovalReview {
            card: approval,
            submitted: None,
            call_id,
            sink: sink.clone(),
        };
        review.submitted = {
            let _budget_pause = self.pause_turn_budget();
            tokio::select! {
                decision = receiver => decision.ok(),
                _ = tokio::time::sleep(approvals::APPROVAL_WAIT) => None,
                _ = self.capture.search_cancel.cancelled() => None,
            }
        };
        if resume_tool_after_user(admission).await.is_err() || review.submitted.is_none() {
            return AskOutcome::NoAnswer;
        }
        AskOutcome::Answered(Box::new(review))
    }
}
