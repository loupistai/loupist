//! Frozen turn budgets share the Chat lease. An unattended run's budget counts
//! the usage ledger's rounds; a deep research reply's budget counts time
//! (docs/runtime/chat-turns.md#deep-research-time-budget).
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, LazyLock, Mutex, Weak},
    time::Duration,
};

use tokio::{sync::Notify, time::Instant};

use crate::scheduled_tasks::types::{BudgetOutcome, RunBudget};

pub(crate) const GRACE_ROUNDS: u32 = 8;
const GRACE_TIME: Duration = Duration::from_secs(5 * 60);
const WALL_TIME: Duration = Duration::from_secs(30 * 60);
type ChatKey = (String, String);
static TURNS: LazyLock<Mutex<BTreeMap<ChatKey, Weak<TurnBudget>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

#[derive(Debug)]
pub(crate) struct BudgetLease {
    key: ChatKey,
    budget: Arc<TurnBudget>,
}

impl Drop for BudgetLease {
    fn drop(&mut self) {
        let mut turns = TURNS.lock().unwrap_or_else(|error| error.into_inner());
        if turns
            .get(&self.key)
            .is_some_and(|saved| saved.ptr_eq(&Arc::downgrade(&self.budget)))
        {
            turns.remove(&self.key);
        }
    }
}

#[derive(Debug)]
pub(crate) struct TurnBudget {
    form: Form,
    progress: Mutex<Progress>,
    observed: Notify,
}

#[derive(Debug)]
enum Form {
    Requests {
        frozen: RunBudget,
        wall_deadline: Instant,
        learning: Option<crate::scheduled_tasks::learning::TurnContext>,
    },
    Time(TimeLimit),
}

/// The limits a deep research reply may choose, in minutes.
pub(crate) const DEEP_RESEARCH_MINUTES: [u32; 3] = [15, 30, 60];
/// Chat defaults `deep_research_minutes` when the file does not set it.
pub(crate) const DEFAULT_DEEP_RESEARCH_MINUTES: u32 = 30;

pub(crate) fn valid_deep_research_minutes(minutes: u32) -> bool {
    DEEP_RESEARCH_MINUTES.contains(&minutes)
}

/// A deep research reply's frozen time: a host note at `limit`, a cancel at
/// `limit` plus the grace time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct TimeLimit {
    pub started_at: Instant,
    pub started_at_ms: i64,
    pub limit: Duration,
}

impl TimeLimit {
    /// The request's minutes when it names a limit, else Chat defaults.
    pub(crate) fn freeze(
        requested_minutes: Option<u32>,
        default_minutes: u32,
        started_at: Instant,
        started_at_ms: i64,
    ) -> Self {
        let minutes = requested_minutes
            .filter(|minutes| valid_deep_research_minutes(*minutes))
            .or(Some(default_minutes).filter(|minutes| valid_deep_research_minutes(*minutes)))
            .unwrap_or(DEFAULT_DEEP_RESEARCH_MINUTES);
        Self {
            started_at,
            started_at_ms,
            limit: Duration::from_secs(u64::from(minutes) * 60),
        }
    }

    pub(crate) fn limit_ms(&self) -> u64 {
        u64::try_from(self.limit.as_millis()).unwrap_or(u64::MAX)
    }

    /// What the stream sends at the reply's start.
    pub(crate) fn turn_budget(&self) -> crate::commands::types::TurnBudget {
        crate::commands::types::TurnBudget {
            started_at_ms: self.started_at_ms,
            limit_ms: self.limit_ms(),
        }
    }

    fn note_at(&self) -> Instant {
        self.started_at + self.limit
    }

    fn cancel_at(&self) -> Instant {
        self.note_at() + GRACE_TIME
    }
}

/// The host-tagged note a deep research reply receives at its time limit,
/// sent through Pi's steering queue. It is not user guidance and is not
/// stored in the transcript.
pub(crate) fn time_limit_note() -> String {
    serde_json::json!({
        "schema": "loupist-host-note/1",
        "note": "The time limit for this reply has been reached; the host stops it in five minutes. Open no new question: record in plan.md where each step stands and what it found, then publish the report with what is established, say in it what is not, and give the answer.",
    })
    .to_string()
}

/// One wake of the run loop, decided by [`TurnBudget::step`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BudgetStep {
    pub note: bool,
    pub cancel: bool,
}

#[derive(Debug, Default)]
struct Progress {
    rounds: u32,
    hard_at: Option<Instant>,
    noted: bool,
    refused: bool,
    cancelled: bool,
    calls: BTreeSet<String>,
}

impl BudgetLease {
    pub(crate) fn bind(
        loupist_id: &str,
        thread_id: &str,
        frozen: RunBudget,
        elapsed: Duration,
        learning: Option<crate::scheduled_tasks::learning::TurnContext>,
    ) -> Self {
        Self::register(
            loupist_id,
            thread_id,
            Form::Requests {
                frozen,
                wall_deadline: Instant::now() + WALL_TIME.saturating_sub(elapsed),
                learning,
            },
        )
    }

    pub(crate) fn bind_time(loupist_id: &str, thread_id: &str, limit: TimeLimit) -> Self {
        Self::register(loupist_id, thread_id, Form::Time(limit))
    }

    fn register(loupist_id: &str, thread_id: &str, form: Form) -> Self {
        let key = (loupist_id.to_owned(), thread_id.to_owned());
        let budget = Arc::new(TurnBudget {
            form,
            progress: Mutex::default(),
            observed: Notify::new(),
        });
        TURNS
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key.clone(), Arc::downgrade(&budget));
        Self { key, budget }
    }

    #[cfg(test)]
    pub(crate) fn budget(&self) -> &TurnBudget {
        &self.budget
    }
}

pub(crate) fn for_chat(loupist_id: &str, thread_id: &str) -> Option<Arc<TurnBudget>> {
    TURNS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&(loupist_id.to_owned(), thread_id.to_owned()))
        .and_then(Weak::upgrade)
}

impl TurnBudget {
    pub(crate) fn observe<'a>(
        &self,
        rounds: u32,
        now: Instant,
        calls: impl Iterator<Item = &'a str>,
    ) {
        let mut progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        progress.rounds = progress.rounds.max(rounds);
        if let Form::Requests { frozen, .. } = &self.form {
            if progress.rounds >= frozen.hard {
                progress.hard_at.get_or_insert(now);
            }
        }
        progress.calls.extend(calls.map(str::to_owned));
        drop(progress);
        self.observed.notify_waiters();
    }

    /// The Pi event stream and broker socket are separate transports. A
    /// tagged request waits until Rust has counted the assistant round that
    /// emitted it, even if the broker's socket became readable first.
    pub(crate) async fn wait_for_call(&self, call_id: &str) -> bool {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let notified = self.observed.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self
                    .progress
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .calls
                    .remove(call_id)
                {
                    break;
                }
                notified.await;
            }
        })
        .await
        .is_ok()
    }

    /// The next instant the run loop must wake for this budget.
    pub(crate) fn deadline(&self) -> Instant {
        let progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match &self.form {
            Form::Requests { wall_deadline, .. } => progress
                .hard_at
                .map_or(*wall_deadline, |at| (at + GRACE_TIME).min(*wall_deadline)),
            Form::Time(limit) if progress.noted => limit.cancel_at(),
            Form::Time(limit) => limit.note_at(),
        }
    }

    pub(crate) fn exhausted(&self, now: Instant) -> bool {
        let progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match &self.form {
            Form::Requests {
                frozen,
                wall_deadline,
                ..
            } => {
                progress.rounds >= frozen.requests
                    || now >= *wall_deadline
                    || progress.hard_at.is_some_and(|at| now >= at + GRACE_TIME)
            }
            Form::Time(limit) => now >= limit.cancel_at(),
        }
    }

    /// What the run loop does with this budget when it wakes at `now`: send
    /// [`time_limit_note`] (once, at a time budget's limit), and whether to
    /// cancel the reply. A cancel is recorded here, so [`Self::outcome`]
    /// reads `cancelled` from then on. `answer_unsettled` is asked only once
    /// the budget is spent: a settled answer may still finish before the
    /// deadline.
    pub(crate) fn step(
        &self,
        now: Instant,
        user_cancelled: bool,
        answer_unsettled: impl FnOnce() -> bool,
    ) -> BudgetStep {
        let note = self.take_time_note(now);
        let cancel = !user_cancelled
            && self.exhausted(now)
            && (answer_unsettled() || now >= self.deadline());
        if cancel {
            self.mark_cancelled();
        }
        BudgetStep { note, cancel }
    }

    /// True once, the first time `now` reaches a time budget's limit: the
    /// caller then delivers [`time_limit_note`].
    fn take_time_note(&self, now: Instant) -> bool {
        let Form::Time(limit) = &self.form else {
            return false;
        };
        let mut progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if progress.noted || now < limit.note_at() {
            return false;
        }
        progress.noted = true;
        true
    }

    pub(crate) fn time_limit(&self) -> Option<TimeLimit> {
        match &self.form {
            Form::Time(limit) => Some(*limit),
            Form::Requests { .. } => None,
        }
    }

    /// Whether the reply received its time-limit note.
    pub(crate) fn reached_time_limit(&self) -> bool {
        self.progress
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .noted
    }

    /// Only an unattended run's budget has a scheduled run row to record.
    pub(crate) fn scheduled(&self) -> bool {
        matches!(self.form, Form::Requests { .. })
    }

    pub(crate) fn refusal(&self) -> bool {
        let mut progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if progress.hard_at.is_some() {
            progress.refused = true;
        }
        progress.refused
    }

    pub(crate) fn learning(&self) -> Option<&crate::scheduled_tasks::learning::TurnContext> {
        match &self.form {
            Form::Requests { learning, .. } => learning.as_ref(),
            Form::Time(_) => None,
        }
    }

    pub(crate) fn mark_cancelled(&self) {
        self.progress
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .cancelled = true;
    }

    pub(crate) fn outcome(&self) -> BudgetOutcome {
        let progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if progress.cancelled {
            BudgetOutcome::Cancelled
        } else if progress.refused {
            BudgetOutcome::Refused
        } else if matches!(&self.form, Form::Requests { frozen, .. }
            if progress.rounds > 0 && progress.rounds >= frozen.soft)
        {
            BudgetOutcome::Soft
        } else {
            BudgetOutcome::None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn time_budget(minutes: u32) -> (BudgetLease, Instant) {
        let started = Instant::now();
        let limit = TimeLimit::freeze(Some(minutes), DEFAULT_DEEP_RESEARCH_MINUTES, started, 1_000);
        (
            BudgetLease::bind_time("loupist-time", &format!("chat-{minutes}"), limit),
            started,
        )
    }

    #[test]
    fn a_time_budget_notes_once_at_its_limit_and_cancels_after_the_grace() {
        let (lease, started) = time_budget(15);
        let budget = lease.budget();
        let limit = started + Duration::from_secs(15 * 60);
        assert_eq!(budget.deadline(), limit);
        assert!(!budget.take_time_note(limit - Duration::from_millis(1)));
        assert!(!budget.reached_time_limit());
        assert!(budget.take_time_note(limit));
        assert!(!budget.take_time_note(limit + Duration::from_secs(1)));
        assert!(budget.reached_time_limit());
        assert_eq!(budget.deadline(), limit + GRACE_TIME);
        assert!(!budget.exhausted(limit + GRACE_TIME - Duration::from_millis(1)));
        assert!(budget.exhausted(limit + GRACE_TIME));
        // Interactive turns are never refused by the host.
        assert!(!budget.refusal());
        assert_eq!(budget.outcome(), BudgetOutcome::None);
        budget.mark_cancelled();
        assert_eq!(budget.outcome(), BudgetOutcome::Cancelled);
        assert!(!budget.scheduled());
        assert!(budget.learning().is_none());
        assert_eq!(
            budget.time_limit().map(|limit| limit.limit_ms()),
            Some(900_000)
        );
    }

    /// The run loop's wakes, minute by minute on a test clock: the note goes
    /// once at the limit, the cancel at the limit plus the grace time, even
    /// while the answer is settled, and the budget then reads `cancelled`.
    #[test]
    fn the_run_loop_gets_one_note_at_the_limit_and_a_cancel_after_the_grace() {
        for minutes in DEEP_RESEARCH_MINUTES {
            let (lease, started) = time_budget(minutes);
            let budget = lease.budget();
            let limit = started + Duration::from_secs(u64::from(minutes) * 60);
            let mut notes = Vec::new();
            let mut cancelled_at = None;
            let mut now = started;
            while cancelled_at.is_none() && now <= limit + GRACE_TIME * 2 {
                let step = budget.step(now, false, || false);
                if step.note {
                    notes.push(now);
                }
                if step.cancel {
                    cancelled_at = Some(now);
                }
                now += Duration::from_secs(60);
            }
            assert_eq!(notes, vec![limit], "{minutes} minutes");
            assert_eq!(cancelled_at, Some(limit + GRACE_TIME), "{minutes} minutes");
            assert_eq!(budget.outcome(), BudgetOutcome::Cancelled);
            assert!(budget.reached_time_limit());
        }
    }

    #[test]
    fn a_reply_the_user_stopped_or_that_ends_before_the_limit_is_not_cancelled() {
        let (lease, started) = time_budget(30);
        let budget = lease.budget();
        let past = started + Duration::from_secs(30 * 60) + GRACE_TIME;
        assert_eq!(
            budget.step(started + Duration::from_secs(29 * 60), false, || true),
            BudgetStep {
                note: false,
                cancel: false
            }
        );
        assert!(!budget.reached_time_limit());
        assert!(!budget.step(past, true, || true).cancel);
        assert_eq!(budget.outcome(), BudgetOutcome::None);
    }

    #[test]
    fn the_request_names_the_limit_else_chat_defaults() {
        let now = Instant::now();
        let limit = |requested, default| TimeLimit::freeze(requested, default, now, 0).limit_ms();
        assert_eq!(limit(Some(60), 15), 3_600_000);
        assert_eq!(limit(None, 15), 900_000);
        assert_eq!(limit(None, DEFAULT_DEEP_RESEARCH_MINUTES), 1_800_000);
        assert_eq!(limit(Some(7), 60), 3_600_000);
    }

    #[test]
    fn a_request_budget_has_no_time_form() {
        let frozen = RunBudget {
            requests: 20,
            soft: 8,
            hard: 12,
            left_at_start: 20,
            outcome: BudgetOutcome::None,
        };
        let lease = BudgetLease::bind("loupist-requests", "chat", frozen, Duration::ZERO, None);
        let budget = lease.budget();
        let far = Instant::now() + Duration::from_secs(24 * 60 * 60);
        assert!(!budget.take_time_note(far));
        assert!(budget.time_limit().is_none());
        assert!(budget.scheduled());
        assert!(budget.exhausted(far));
    }

    #[test]
    fn the_time_note_is_a_host_tagged_block() {
        let note: serde_json::Value = serde_json::from_str(&time_limit_note()).unwrap();
        assert_eq!(note["schema"], "loupist-host-note/1");
        assert!(note["note"].as_str().is_some_and(|text| !text.is_empty()));
    }
}
