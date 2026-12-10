//! Frozen turn budgets share the Chat lease. An unattended run's budget counts
//! the usage ledger's rounds; a deep research reply's budget counts time
//! (docs/runtime/chat-turns.md#deep-research-time-budget).
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, LazyLock, Mutex, Weak},
    time::Duration,
};

use tokio::time::Instant;

use tokio::sync::{watch, Notify};

use crate::scheduled_tasks::types::{BudgetOutcome, RunBudget};

pub(crate) const GRACE_MINUTES: u32 = 5;
const GRACE_TIME: Duration = Duration::from_secs(GRACE_MINUTES as u64 * 60);
const WALL_TIME: Duration = Duration::from_secs(30 * 60);

fn current_ms() -> i64 {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(0)
}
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

pub(crate) const GRACE_ROUNDS: u32 = 8;

#[derive(Debug)]
pub(crate) struct TurnBudget {
    form: Form,
    progress: Mutex<Progress>,
    observed: Notify,
    changes: watch::Sender<u64>,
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

    pub(crate) fn limit_minutes(&self) -> u32 {
        u32::try_from(self.limit.as_secs() / 60).unwrap_or(DEFAULT_DEEP_RESEARCH_MINUTES)
    }

    pub(crate) fn grace_minutes(&self) -> u32 {
        GRACE_MINUTES
    }

    /// What the stream sends at the reply's start.
    #[cfg(test)]
    pub(crate) fn turn_budget(&self) -> crate::commands::types::TurnBudget {
        self.turn_budget_with_pause(None, None, 0)
    }

    pub(crate) fn turn_budget_with_pause(
        &self,
        paused_ms: Option<u64>,
        paused_at_ms: Option<i64>,
        elapsed_ms: u64,
    ) -> crate::commands::types::TurnBudget {
        crate::commands::types::TurnBudget {
            started_at_ms: self.started_at_ms,
            limit_ms: self.limit_ms(),
            paused_ms,
            paused_at_ms,
            elapsed_ms: Some(elapsed_ms),
        }
    }

    fn soft_note_at(&self, paused_total: Duration) -> Instant {
        self.started_at + (self.limit * 3) / 4 + paused_total
    }

    fn note_at(&self, paused_total: Duration) -> Instant {
        self.started_at + self.limit + paused_total
    }

    fn cancel_at(&self, paused_total: Duration) -> Instant {
        self.note_at(paused_total) + GRACE_TIME
    }
}

/// The host-tagged pacing note a deep research reply receives at 75% of its
/// time budget.
pub(crate) fn soft_time_limit_note(remaining_minutes: u32) -> String {
    serde_json::json!({
        "schema": "loupist-host-note/1",
        "note": format!(
            "About {remaining_minutes} minutes remain in this reply's research time budget (plus a {GRACE_MINUTES}-minute publish grace window). Finish gathering primary evidence soon, reconcile any conflicting figures, and reserve time to publish the report and summary."
        ),
    })
    .to_string()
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

/// The host-tagged note a scheduled run receives once it crosses its soft request threshold.
pub(crate) fn scheduled_soft_limit_note() -> String {
    serde_json::json!({
        "schema": "loupist-host-note/1",
        "note": "This scheduled run has reached its soft request threshold. Prioritize synthesizing the evidence already gathered, make the supported saves now, and write the final deliverable.",
    })
    .to_string()
}

/// One wake of the run loop, decided by [`TurnBudget::step`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BudgetStep {
    pub soft_note: bool,
    pub note: bool,
    pub cancel: bool,
}

#[derive(Debug, Default)]
struct Progress {
    rounds: u32,
    hard_at: Option<Instant>,
    scheduled_soft_noted: bool,
    soft_noted: bool,
    noted: bool,
    refused: bool,
    cancelled: bool,
    calls: BTreeSet<String>,
    paused_total: Duration,
    paused_since: Option<(Instant, i64)>,
    pause_depth: usize,
}

#[derive(Debug)]
pub(crate) struct BudgetPauseGuard {
    budget: Arc<TurnBudget>,
}

impl Drop for BudgetPauseGuard {
    fn drop(&mut self) {
        self.budget.resume_at(Instant::now());
    }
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
        let (changes, _) = watch::channel(0);
        let budget = Arc::new(TurnBudget {
            form,
            progress: Mutex::default(),
            observed: Notify::new(),
            changes,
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

    pub(crate) fn subscribe_changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    pub(crate) fn turn_budget(&self) -> Option<crate::commands::types::TurnBudget> {
        self.turn_budget_at(Instant::now())
    }

    fn turn_budget_at(&self, now: Instant) -> Option<crate::commands::types::TurnBudget> {
        let Form::Time(limit) = &self.form else {
            return None;
        };
        let progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let paused_total_ms = u64::try_from(progress.paused_total.as_millis()).unwrap_or(u64::MAX);
        let paused_at_ms = progress.paused_since.map(|(_, at_ms)| at_ms);
        let paused_ms = (paused_total_ms > 0 || paused_at_ms.is_some()).then_some(paused_total_ms);
        let sample = progress.paused_since.map_or(now, |(at, _)| at);
        let elapsed = sample
            .saturating_duration_since(limit.started_at)
            .saturating_sub(progress.paused_total);
        Some(limit.turn_budget_with_pause(paused_ms, paused_at_ms, elapsed.as_millis() as u64))
    }

    pub(crate) fn pause_at(&self, now: Instant, now_ms: i64) {
        if !matches!(self.form, Form::Time(_)) {
            return;
        }
        let changed = {
            let mut progress = self
                .progress
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            progress.pause_depth = progress.pause_depth.saturating_add(1);
            if progress.pause_depth == 1 {
                progress.paused_since = Some((now, now_ms));
                true
            } else {
                false
            }
        };
        if changed {
            self.changes.send_modify(|rev| *rev = rev.saturating_add(1));
        }
    }

    pub(crate) fn resume_at(&self, now: Instant) {
        if !matches!(self.form, Form::Time(_)) {
            return;
        }
        let changed = {
            let mut progress = self
                .progress
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if progress.pause_depth == 0 {
                return;
            }
            progress.pause_depth -= 1;
            if progress.pause_depth == 0 {
                if let Some((since_instant, _)) = progress.paused_since.take() {
                    progress.paused_total = progress
                        .paused_total
                        .saturating_add(now.saturating_duration_since(since_instant));
                }
                true
            } else {
                false
            }
        };
        if changed {
            self.changes.send_modify(|rev| *rev = rev.saturating_add(1));
        }
    }

    pub(crate) fn pause_guard(self: &Arc<Self>) -> Option<BudgetPauseGuard> {
        if !matches!(self.form, Form::Time(_)) {
            return None;
        }
        self.pause_at(Instant::now(), current_ms());
        Some(BudgetPauseGuard {
            budget: Arc::clone(self),
        })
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
            Form::Time(_) if progress.paused_since.is_some() => {
                progress.paused_since.expect("checked is_some").0
                    + Duration::from_secs(24 * 60 * 60)
            }
            Form::Time(limit) if progress.noted => limit.cancel_at(progress.paused_total),
            Form::Time(limit) if progress.soft_noted => limit.note_at(progress.paused_total),
            Form::Time(limit) => limit.soft_note_at(progress.paused_total),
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
            Form::Time(limit) => {
                progress.paused_since.is_none() && now >= limit.cancel_at(progress.paused_total)
            }
        }
    }

    /// What the run loop does with this budget when it wakes at `now`: send
    /// [`soft_time_limit_note`] (once, at 75% of a time budget),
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
        let soft_note = self.take_soft_time_note(now) && !note;
        let cancel = !user_cancelled
            && self.exhausted(now)
            && (answer_unsettled() || now >= self.deadline());
        if cancel {
            self.mark_cancelled();
        }
        BudgetStep {
            soft_note,
            note,
            cancel,
        }
    }

    /// True once, the first time `now` reaches 75% of a time budget.
    fn take_soft_time_note(&self, now: Instant) -> bool {
        let Form::Time(limit) = &self.form else {
            return false;
        };
        let mut progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if progress.paused_since.is_some()
            || progress.soft_noted
            || progress.noted
            || now < limit.soft_note_at(progress.paused_total)
        {
            return false;
        }
        progress.soft_noted = true;
        true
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
        if progress.paused_since.is_some()
            || progress.noted
            || now < limit.note_at(progress.paused_total)
        {
            return false;
        }
        progress.soft_noted = true;
        progress.noted = true;
        true
    }

    pub(crate) fn soft_remaining_minutes(&self, now: Instant) -> u32 {
        let Form::Time(limit) = &self.form else {
            return 0;
        };
        let paused_total = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .paused_total;
        let remaining = limit.note_at(paused_total).saturating_duration_since(now);
        u32::try_from(remaining.as_secs().saturating_add(59) / 60)
            .unwrap_or(1)
            .max(1)
    }

    pub(crate) fn take_scheduled_soft_note(&self) -> bool {
        let Form::Requests { frozen, .. } = &self.form else {
            return false;
        };
        let mut progress = self
            .progress
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if progress.scheduled_soft_noted
            || progress.rounds < frozen.soft
            || progress.rounds >= frozen.hard
        {
            return false;
        }
        progress.scheduled_soft_noted = true;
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
        let soft_limit = started + Duration::from_secs(15 * 60) * 3 / 4;
        let limit = started + Duration::from_secs(15 * 60);
        assert_eq!(budget.deadline(), soft_limit);
        assert!(!budget.take_soft_time_note(soft_limit - Duration::from_millis(1)));
        assert!(budget.take_soft_time_note(soft_limit));
        assert!(!budget.take_soft_time_note(soft_limit + Duration::from_secs(1)));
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
            let mut soft_notes = Vec::new();
            let mut notes = Vec::new();
            let mut cancelled_at = None;
            let mut now = started;
            while cancelled_at.is_none() && now <= limit + GRACE_TIME * 2 {
                let step = budget.step(now, false, || false);
                if step.soft_note {
                    soft_notes.push(now);
                }
                if step.note {
                    notes.push(now);
                }
                if step.cancel {
                    cancelled_at = Some(now);
                }
                now += Duration::from_secs(60);
            }
            assert_eq!(soft_notes.len(), 1, "{minutes} minutes");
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
            budget.step(started + Duration::from_secs(20 * 60), false, || true),
            BudgetStep {
                soft_note: false,
                note: false,
                cancel: false
            }
        );
        assert_eq!(
            budget.step(started + Duration::from_secs(29 * 60), false, || true),
            BudgetStep {
                soft_note: true,
                note: false,
                cancel: false
            }
        );
        assert!(!budget.reached_time_limit());
        assert!(!budget.step(past, true, || true).cancel);
        assert_eq!(budget.outcome(), BudgetOutcome::None);
    }

    #[test]
    fn pausing_a_time_budget_defers_deadlines_and_emits_paused_state() {
        let (lease, started) = time_budget(15);
        let budget = lease.budget();
        let mut rev = budget.subscribe_changes();
        let soft_limit = started + Duration::from_secs(15 * 60) * 3 / 4;
        let limit = started + Duration::from_secs(15 * 60);

        budget.pause_at(started + Duration::from_secs(60), 61_000);
        assert!(rev.has_changed().unwrap());
        let _ = *rev.borrow_and_update();
        assert_eq!(
            budget.turn_budget(),
            Some(crate::commands::types::TurnBudget {
                started_at_ms: 1_000,
                limit_ms: 900_000,
                paused_ms: Some(0),
                paused_at_ms: Some(61_000),
                elapsed_ms: Some(60_000),
            })
        );
        // While paused, passing the raw limit does not fire notes or exhaust.
        assert_eq!(
            budget.step(limit + GRACE_TIME, false, || true),
            BudgetStep {
                soft_note: false,
                note: false,
                cancel: false
            }
        );
        assert!(!budget.exhausted(limit + GRACE_TIME));

        // Resume after 120s paused.
        budget.resume_at(started + Duration::from_secs(180));
        assert!(rev.has_changed().unwrap());
        let pause = Duration::from_secs(120);
        assert_eq!(budget.deadline(), soft_limit + pause);
        assert_eq!(
            budget.turn_budget_at(started + Duration::from_secs(190)),
            Some(crate::commands::types::TurnBudget {
                started_at_ms: 1_000,
                limit_ms: 900_000,
                paused_ms: Some(120_000),
                paused_at_ms: None,
                elapsed_ms: Some(70_000),
            })
        );
        assert!(!budget.take_time_note(limit + pause - Duration::from_millis(1)));
        assert!(budget.take_time_note(limit + pause));
        assert!(budget.exhausted(limit + pause + GRACE_TIME));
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
