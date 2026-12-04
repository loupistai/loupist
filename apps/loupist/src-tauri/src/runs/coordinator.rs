use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use serde::Serialize;
use tokio::{sync::watch, time::Instant};

use crate::{
    app::CommandError,
    chat::control::{AcceptedChatControl, ChatControlError, ChatControlHandle},
    domain::MemorySaveSkipReason,
    runs::maintenance::{ActivityLease, MaintenanceBlocker, MaintenanceCoordinator},
};

pub const MAX_MODEL_WORKERS: usize = 60;
pub(crate) const MAX_BACKGROUND_MODEL_WORKERS: usize = MAX_MODEL_WORKERS - 1;
const MODEL_POOL_FULL: &str = "the model execution pool is full";
const BACKGROUND_POOL_FULL: &str = "the background model execution pool is full";
const TARGET_BUSY: &str = "this Loupist target already has an active run";
const CLOSING: &str = "Loupist is closing";
const CHAT_SAVE_WAIT: Duration = Duration::from_secs(10 * 60);
const CHAT_READER_RESUME_WAIT: Duration = Duration::from_secs(30);
/// Activity kind of a released save waiting its turn. It is not a Chat run:
/// its conversation accepts a new message.
pub const CHAT_SAVE_ACTIVITY: &str = "chat_save";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunKind {
    Chat,
    MemoryWrite,
    ChatMutation,
}

impl RunKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::MemoryWrite => "memory_write",
            Self::ChatMutation => "chat_mutation",
        }
    }

    const fn activity_label(self) -> &'static str {
        match self {
            Self::Chat => "Chat session",
            Self::MemoryWrite => "Memory write",
            Self::ChatMutation => "Chat change",
        }
    }

    fn consumes_model_slot(self) -> bool {
        matches!(self, Self::Chat)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub enum RunTarget {
    ChatThread(String),
    MemoryWriteSession(String),
}

impl RunTarget {
    fn value(&self) -> &str {
        match self {
            Self::ChatThread(value) | Self::MemoryWriteSession(value) => value,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RunActivity {
    pub run_id: String,
    pub loupist_id: String,
    pub kind: String,
    pub target: String,
    pub started_at_ms: i64,
}

#[derive(Clone, Debug)]
pub struct RunSpec {
    pub run_id: String,
    pub loupist_id: String,
    pub kind: RunKind,
    pub target: RunTarget,
}

#[derive(Debug)]
struct ActiveRun {
    spec: RunSpec,
    background: bool,
    started_at_ms: i64,
    cancel: watch::Sender<bool>,
    chat_control: Option<ChatControlHandle>,
    terminal: TerminalState,
    chat_access: ChatAccess,
    tools_running: usize,
    tools_parked: usize,
    /// The turn has begun a broker call: its setup reads are behind it.
    called: bool,
    skip_save: bool,
    /// An interactive reply whose answer is stored and whose save waits on its
    /// own: its conversation is free for the next turn.
    released: Option<SavingMessage>,
    /// The released save's last reported wait.
    save_wait: SaveWait,
    /// The released save's receipt is on its message. Until then the save
    /// counts as pending, also after its skip, deadline or failure settled it.
    receipt_written: bool,
}

/// What a released save last reported while it waits.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct SaveWait {
    pub generation: Option<u64>,
    pub waiting_for_other_chat: bool,
    pub activity: Option<crate::chat::progress::ChatSaveActivity>,
}

/// The stored reply a released save belongs to, and the Bot review it was offered.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SavingMessage {
    pub thread_id: String,
    pub message_id: String,
    pub reviewed: Vec<String>,
    /// Bot memory entries the save resolves or forgets; a newer turn of the
    /// conversation does not see them.
    pub leaving: crate::chat::bot_memory::Leaving,
}

/// A released save that has not resolved yet.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PendingSave {
    pub run_id: String,
    pub message: SavingMessage,
    pub wait: SaveWait,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum ChatAccess {
    #[default]
    Reading,
    PreparingSave,
    PendingSave,
    Saving,
    Settled,
}

impl ActiveRun {
    fn new(
        spec: RunSpec,
        cancel: watch::Sender<bool>,
        chat_control: Option<ChatControlHandle>,
        background: bool,
    ) -> Self {
        Self {
            spec,
            cancel,
            chat_control,
            background,
            started_at_ms: chrono::Utc::now().timestamp_millis(),
            terminal: TerminalState::Running,
            chat_access: ChatAccess::Reading,
            tools_running: 0,
            tools_parked: 0,
            called: false,
            skip_save: false,
            released: None,
            save_wait: SaveWait::default(),
            receipt_written: false,
        }
    }

    /// Whether a `MemoryWrite` (a reconnect) is refused: a Chat turn counts
    /// for its whole run, except at a parked call or a pending cancel.
    fn reads_memory(&self) -> bool {
        match self.spec.kind {
            RunKind::Chat => {
                self.chat_access == ChatAccess::Reading
                    && (self.tools_running != 0
                        || (self.tools_parked == 0
                            && self.terminal != TerminalState::CancelRequested))
            }
            RunKind::ChatMutation => true,
            RunKind::MemoryWrite => false,
        }
    }

    /// Whether a Chat save waits for this run. A turn holds Memory from its
    /// registration until its first broker call ends (setup and launch read
    /// with no call open), then only inside a call: between calls it waits on
    /// the model, and another conversation's save commits
    /// (design-notes/memory-save-concurrency.md, step (a)).
    fn holds_memory_section(&self) -> bool {
        match self.spec.kind {
            RunKind::Chat => {
                self.chat_access == ChatAccess::Reading
                    && (self.tools_running != 0
                        || (!self.called
                            && self.tools_parked == 0
                            && self.terminal != TerminalState::CancelRequested))
            }
            RunKind::ChatMutation => true,
            RunKind::MemoryWrite => false,
        }
    }

    fn writes_memory(&self) -> bool {
        self.spec.kind == RunKind::MemoryWrite || self.chat_access == ChatAccess::Saving
    }

    /// Whether this run holds its target. A released save leaves the thread
    /// to the next turn while it keeps its place in the writer queue.
    fn holds_target(&self) -> bool {
        self.released.is_none()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TerminalState {
    Running,
    CancelRequested,
    CompletionClaimed,
}

#[derive(Debug, Default)]
struct RunTable {
    runs: HashMap<String, ActiveRun>,
    writer_queues: HashMap<String, VecDeque<String>>,
    shutdown_deadline: Option<Instant>,
}

#[derive(Clone, Debug)]
pub struct RunCoordinator {
    inner: Arc<Mutex<RunTable>>,
    maintenance: MaintenanceCoordinator,
    changes: watch::Sender<u64>,
    idle: watch::Sender<u64>,
    admission_releases: watch::Sender<()>,
}

#[derive(Debug)]
pub struct RunRegistration {
    pub cancel: watch::Receiver<bool>,
    pub lease: RunLease,
}

#[derive(Debug)]
pub struct RunLease {
    pub(crate) budget: Option<super::budget::BudgetLease>,
    run_id: String,
    coordinator: Weak<Mutex<RunTable>>,
    changes: watch::Sender<u64>,
    idle: watch::Sender<u64>,
    admission_releases: watch::Sender<()>,
    _activity: ActivityLease,
}

impl Drop for RunLease {
    fn drop(&mut self) {
        let Some(coordinator) = self.coordinator.upgrade() else {
            return;
        };
        let mut became_idle = false;
        if let Ok(mut table) = coordinator.lock() {
            if let Some(run) = table.runs.remove(&self.run_id) {
                table.remove_writer(&run.spec.loupist_id, &self.run_id);
                became_idle = !table
                    .runs
                    .values()
                    .any(|other| other.spec.loupist_id == run.spec.loupist_id);
            }
        };
        if became_idle {
            self.idle.send_modify(|next| *next = next.wrapping_add(1));
        }
        self.changes
            .send_modify(|next| *next = next.wrapping_add(1));
        self.admission_releases.send_replace(());
    }
}

impl RunTable {
    fn remove_writer(&mut self, loupist_id: &str, run_id: &str) {
        if let Some(queue) = self.writer_queues.get_mut(loupist_id) {
            queue.retain(|queued| queued != run_id);
            if queue.is_empty() {
                self.writer_queues.remove(loupist_id);
            }
        }
    }
}

#[cfg(test)]
thread_local! {
    static SAVES_IGNORE_READERS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A deliberately wrong coordinator for the save-order oracle: on this thread,
/// a save takes the writer at once, ignoring readers and the writer queue.
#[cfg(test)]
pub(crate) fn with_saves_ignoring_readers<T>(body: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            SAVES_IGNORE_READERS.set(self.0);
        }
    }
    let _restore = Restore(SAVES_IGNORE_READERS.replace(true));
    body()
}

enum SaveAdmission {
    Waiting {
        blocker: Option<String>,
        deadline: Instant,
    },
    Acquired,
    Skipped(MemorySaveSkipReason),
}

/// A broker call belongs to its Chat reader while it is doing work. A user
/// card parks just this call, so parallel tools must finish or park as well
/// before the Chat stops excluding a writer.
pub(crate) struct ChatToolAdmission {
    coordinator: RunCoordinator,
    run_id: String,
    parked: bool,
}

impl ChatToolAdmission {
    pub(crate) fn park(&mut self) {
        self.coordinator.change_tool_state(&self.run_id, |run| {
            run.tools_running -= 1;
            run.tools_parked += 1;
        });
        self.parked = true;
    }

    pub(crate) async fn resume(&mut self) -> Result<(), CommandError> {
        self.coordinator.admit_chat_tool(&self.run_id, true).await?;
        self.parked = false;
        Ok(())
    }
}

impl Drop for ChatToolAdmission {
    fn drop(&mut self) {
        self.coordinator.change_tool_state(&self.run_id, |run| {
            if self.parked {
                run.tools_parked -= 1;
            } else {
                run.tools_running -= 1;
            }
        });
    }
}

impl Default for RunCoordinator {
    fn default() -> Self {
        Self::new(MaintenanceCoordinator::default())
    }
}

impl RunCoordinator {
    pub fn new(maintenance: MaintenanceCoordinator) -> Self {
        let (changes, _) = watch::channel(0);
        Self {
            inner: Arc::new(Mutex::new(RunTable::default())),
            maintenance,
            changes,
            idle: watch::channel(0).0,
            admission_releases: watch::channel(()).0,
        }
    }

    fn notify_change(&self) {
        self.changes
            .send_modify(|next| *next = next.wrapping_add(1));
    }

    fn table(&self) -> Result<std::sync::MutexGuard<'_, RunTable>, CommandError> {
        self.inner
            .lock()
            .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))
    }

    fn change_tool_state(&self, run_id: &str, change: impl FnOnce(&mut ActiveRun)) {
        if let Ok(mut table) = self.table() {
            if let Some(run) = table.runs.get_mut(run_id) {
                change(run);
            }
        }
        self.notify_change();
    }

    pub(crate) async fn begin_chat_tool(
        &self,
        run_id: &str,
    ) -> Result<ChatToolAdmission, CommandError> {
        self.admit_chat_tool(run_id, false).await?;
        Ok(ChatToolAdmission {
            coordinator: self.clone(),
            run_id: run_id.to_owned(),
            parked: false,
        })
    }

    async fn admit_chat_tool(&self, run_id: &str, resuming: bool) -> Result<(), CommandError> {
        let mut changes = self.changes.subscribe();
        let admitted = tokio::time::timeout(CHAT_READER_RESUME_WAIT, async {
            loop {
                {
                    let mut table = self.table()?;
                    let run = table
                        .runs
                        .get(run_id)
                        .ok_or_else(|| CommandError::not_found("Chat run"))?;
                    if run.spec.kind != RunKind::Chat
                        || run.chat_access != ChatAccess::Reading
                        || run.terminal != TerminalState::Running
                    {
                        return Err(CommandError::conflict("Chat is no longer reading"));
                    }
                    if !table.runs.values().any(|other| {
                        other.spec.loupist_id == run.spec.loupist_id && other.writes_memory()
                    }) {
                        let run = table.runs.get_mut(run_id).expect("same registry lock");
                        if resuming {
                            run.tools_parked -= 1;
                        }
                        run.tools_running += 1;
                        run.called = true;
                        return Ok(());
                    }
                }
                changes
                    .changed()
                    .await
                    .map_err(|_| CommandError::internal("Chat reader observation stopped"))?;
            }
        })
        .await;
        match admitted {
            Ok(result) => result,
            Err(_) => {
                let _ = self.cancel(run_id, RunKind::Chat).await;
                Err(CommandError::conflict("Chat reader could not resume"))
            }
        }
    }

    /// Frees a settled Chat for its next turn while its reply prepares Memory.
    /// Only prepared work takes a position in the owner’s writer queue.
    pub(crate) fn prepare_chat_save(
        &self,
        run_id: &str,
        release: Option<SavingMessage>,
    ) -> Result<(), CommandError> {
        let mut table = self.table()?;
        let run = table
            .runs
            .get_mut(run_id)
            .ok_or_else(|| CommandError::not_found("Chat run"))?;
        if run.spec.kind != RunKind::Chat
            || run.terminal != TerminalState::CompletionClaimed
            || run.chat_access != ChatAccess::Reading
            || run.tools_running != 0
            || run.tools_parked != 0
        {
            return Err(CommandError::conflict("Chat is not ready to save"));
        }
        if release.as_ref().is_some_and(|message| {
            !matches!(&run.spec.target, RunTarget::ChatThread(id) if *id == message.thread_id)
        }) {
            return Err(CommandError::internal("released save names another thread"));
        }
        run.chat_access = ChatAccess::PreparingSave;
        run.released = release;
        drop(table);
        self.notify_change();
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn queue_chat_save(
        &self,
        run_id: &str,
        release: Option<SavingMessage>,
    ) -> Result<(), CommandError> {
        self.prepare_chat_save(run_id, release)?;
        self.queue_prepared_save(run_id)
    }

    /// Claims a durable reply without taking a model slot, the Chat thread
    /// or a Memory writer. Hashing and preparing its bytes can take time.
    pub(crate) fn prepare_stored_save(
        &self,
        owner: &str,
        attempt: &str,
        message: SavingMessage,
        manual: bool,
        available: impl FnOnce() -> Result<(), CommandError>,
    ) -> Result<Option<RunLease>, CommandError> {
        let activity = self.maintenance.admit_activity(MaintenanceBlocker {
            id: attempt.to_owned(),
            kind: CHAT_SAVE_ACTIVITY.into(),
            label: "Memory save".into(),
        })?;
        let mut table = self.table()?;
        Self::admit_during_shutdown(&table)?;
        if table.runs.values().any(|run| {
            run.spec.loupist_id == owner
                && (!manual
                    || run.spec.kind == RunKind::MemoryWrite
                    || run.released.as_ref().is_some_and(|other| {
                        other.thread_id == message.thread_id
                            && other.message_id == message.message_id
                    }))
        }) {
            return Ok(None);
        }
        let (cancel, _) = watch::channel(false);
        let mut run = ActiveRun::new(
            RunSpec {
                run_id: attempt.to_owned(),
                loupist_id: owner.to_owned(),
                kind: RunKind::Chat,
                target: RunTarget::ChatThread(message.thread_id.clone()),
            },
            cancel,
            None,
            false,
        );
        run.released = Some(message);
        run.terminal = TerminalState::CompletionClaimed;
        run.chat_access = ChatAccess::PreparingSave;
        table.runs.insert(attempt.to_owned(), run);
        drop(table);
        self.notify_change();
        let lease = RunLease {
            budget: None,
            run_id: attempt.to_owned(),
            coordinator: Arc::downgrade(&self.inner),
            changes: self.changes.clone(),
            idle: self.idle.clone(),
            admission_releases: self.admission_releases.clone(),
            _activity: activity,
        };
        // Registration excludes rebind before the availability check touches the store.
        available()?;
        Ok(Some(lease))
    }

    pub(crate) fn queue_prepared_save(&self, attempt: &str) -> Result<(), CommandError> {
        let mut table = self.table()?;
        let run = table
            .runs
            .get_mut(attempt)
            .filter(|run| run.chat_access == ChatAccess::PreparingSave)
            .ok_or_else(|| CommandError::conflict("Memory save is no longer preparing"))?;
        run.chat_access = ChatAccess::PendingSave;
        let owner = run.spec.loupist_id.clone();
        table
            .writer_queues
            .entry(owner)
            .or_default()
            .push_back(attempt.to_owned());
        drop(table);
        self.notify_change();
        Ok(())
    }

    pub(crate) fn release_save_writer(&self, attempt: &str) -> Result<(), CommandError> {
        let mut table = self.table()?;
        let run = table
            .runs
            .get_mut(attempt)
            .filter(|run| run.chat_access == ChatAccess::Saving)
            .ok_or_else(|| CommandError::conflict("Memory writer grant changed"))?;
        run.chat_access = ChatAccess::PreparingSave;
        drop(table);
        self.notify_change();
        self.admission_releases.send_replace(());
        Ok(())
    }

    /// Only the transition to an active exclusive save closes reader admission.
    /// The deadline and a requested skip are checked under the same registry lock.
    pub(crate) async fn wait_for_chat_save(
        &self,
        run_id: &str,
        mut waiting: impl FnMut(Option<String>),
    ) -> Result<Option<MemorySaveSkipReason>, CommandError> {
        let deadline = Instant::now() + CHAT_SAVE_WAIT;
        let mut changes = self.changes.subscribe();
        let mut reported = None;
        loop {
            let wake_at = match self.poll_chat_save(run_id, deadline)? {
                SaveAdmission::Acquired => return Ok(None),
                SaveAdmission::Skipped(reason) => return Ok(Some(reason)),
                SaveAdmission::Waiting { blocker, deadline } => {
                    if Some(&blocker) != reported.as_ref() {
                        waiting(blocker.clone());
                        reported = Some(blocker);
                    }
                    deadline
                }
            };
            tokio::select! {
                _ = tokio::time::sleep_until(wake_at) => {}
                updated = changes.changed() => {
                    updated.map_err(|_| CommandError::internal("Chat save observation stopped"))?;
                }
            }
        }
    }

    fn poll_chat_save(
        &self,
        run_id: &str,
        deadline: Instant,
    ) -> Result<SaveAdmission, CommandError> {
        let mut table = self.table()?;
        let run = table
            .runs
            .get(run_id)
            .ok_or_else(|| CommandError::not_found("Chat run"))?;
        if run.chat_access != ChatAccess::PendingSave {
            return Err(CommandError::conflict("Chat save is not pending"));
        }
        let loupist_id = run.spec.loupist_id.clone();
        let quit = table.shutdown_deadline.filter(|quit| *quit <= deadline);
        let deadline = quit.unwrap_or(deadline);
        let skip = if run.skip_save {
            Some(MemorySaveSkipReason::User)
        } else if Instant::now() >= deadline {
            Some(if quit.is_some() {
                MemorySaveSkipReason::Interrupted
            } else {
                MemorySaveSkipReason::Deadline
            })
        } else {
            None
        };
        if let Some(reason) = skip {
            table
                .runs
                .get_mut(run_id)
                .expect("same registry lock")
                .chat_access = ChatAccess::Settled;
            table.remove_writer(&loupist_id, run_id);
            drop(table);
            self.notify_change();
            return Ok(SaveAdmission::Skipped(reason));
        }
        #[cfg(test)]
        if SAVES_IGNORE_READERS.get() {
            table
                .runs
                .get_mut(run_id)
                .expect("same registry lock")
                .chat_access = ChatAccess::Saving;
            table.remove_writer(&loupist_id, run_id);
            return Ok(SaveAdmission::Acquired);
        }
        let at_front = table
            .writer_queues
            .get(&loupist_id)
            .and_then(|queue| queue.front())
            .is_some_and(|id| id == run_id);
        let mut blockers = table.runs.values().filter(|other| {
            other.spec.loupist_id == loupist_id
                && (other.holds_memory_section() || other.writes_memory())
        });
        let first = blockers.next();
        if at_front && first.is_none() {
            table
                .runs
                .get_mut(run_id)
                .expect("same registry lock")
                .chat_access = ChatAccess::Saving;
            table.remove_writer(&loupist_id, run_id);
            return Ok(SaveAdmission::Acquired);
        }
        let blocker = first
            .filter(|_| blockers.next().is_none())
            .and_then(|only| match &only.spec.target {
                RunTarget::ChatThread(id) => Some(id.clone()),
                RunTarget::MemoryWriteSession(_) => None,
            });
        Ok(SaveAdmission::Waiting { blocker, deadline })
    }

    /// Released saves of a Loupist (optionally one thread) whose receipt is not
    /// on their message yet: waiting, saving, or settled with the receipt still
    /// to write.
    pub(crate) fn pending_saves(
        &self,
        loupist_id: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<PendingSave>, CommandError> {
        let table = self.table()?;
        let mut saves = table
            .runs
            .values()
            .filter(|run| {
                run.spec.loupist_id == loupist_id
                    && !run.receipt_written
                    && matches!(
                        run.chat_access,
                        ChatAccess::PreparingSave
                            | ChatAccess::PendingSave
                            | ChatAccess::Saving
                            | ChatAccess::Settled
                    )
            })
            .filter_map(|run| {
                let message = run.released.clone()?;
                thread_id
                    .is_none_or(|thread| message.thread_id == thread)
                    .then(|| {
                        (
                            run.started_at_ms,
                            PendingSave {
                                run_id: run.spec.run_id.clone(),
                                message,
                                wait: run.save_wait.clone(),
                            },
                        )
                    })
            })
            .collect::<Vec<_>>();
        saves.sort_by(|left, right| {
            left.0
                .cmp(&right.0)
                .then_with(|| left.1.run_id.cmp(&right.1.run_id))
        });
        Ok(saves.into_iter().map(|(_, save)| save).collect())
    }

    /// Records the wait a released save reports, for a renderer that asks later.
    pub(crate) fn note_save_wait(&self, run_id: &str, wait: SaveWait) {
        if let Ok(mut table) = self.table() {
            if let Some(run) = table.runs.get_mut(run_id) {
                run.save_wait = wait;
            }
        }
    }

    /// The released save's receipt is on its message: it is no longer pending.
    pub(crate) fn note_receipt_written(&self, run_id: &str) {
        if let Ok(mut table) = self.table() {
            if let Some(run) = table.runs.get_mut(run_id) {
                run.receipt_written = true;
            }
        }
    }

    pub(crate) fn finish_chat_save(&self, run_id: &str) {
        self.change_tool_state(run_id, |run| {
            run.chat_access = ChatAccess::Settled;
        });
        self.admission_releases.send_replace(());
    }

    pub fn register(
        &self,
        spec: RunSpec,
        availability_check: impl FnOnce() -> Result<(), CommandError>,
    ) -> Result<RunRegistration, CommandError> {
        self.register_with_controls(spec, None, false, availability_check)
    }

    pub fn register_chat(
        &self,
        spec: RunSpec,
        chat_control: ChatControlHandle,
        background: bool,
        availability_check: impl FnOnce() -> Result<(), CommandError>,
    ) -> Result<RunRegistration, CommandError> {
        if spec.kind != RunKind::Chat {
            return Err(CommandError::internal(
                "Chat controls may only be attached to Chat runs",
            ));
        }
        self.register_with_controls(spec, Some(chat_control), background, availability_check)
    }

    fn register_with_controls(
        &self,
        spec: RunSpec,
        chat_control: Option<ChatControlHandle>,
        background: bool,
        availability_check: impl FnOnce() -> Result<(), CommandError>,
    ) -> Result<RunRegistration, CommandError> {
        let activity = self.maintenance.admit_activity(MaintenanceBlocker {
            id: spec.run_id.clone(),
            kind: spec.kind.as_str().into(),
            label: format!("Active {}", spec.kind.activity_label()),
        })?;
        let mut table = self
            .inner
            .lock()
            .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?;
        // The availability check executes under the same short registry lock as
        // admission. Loupist deletion quarantines under this lock too, closing the
        // check/register race without holding a lock across async work.
        availability_check()?;
        Self::admit(&table, &spec, background)?;

        let (cancel, receiver) = watch::channel(false);
        let run_id = spec.run_id.clone();
        table.runs.insert(
            run_id.clone(),
            ActiveRun::new(spec, cancel, chat_control, background),
        );
        drop(table);
        self.notify_change();
        Ok(RunRegistration {
            cancel: receiver,
            lease: RunLease {
                budget: None,
                run_id,
                coordinator: Arc::downgrade(&self.inner),
                changes: self.changes.clone(),
                idle: self.idle.clone(),
                admission_releases: self.admission_releases.clone(),
                _activity: activity,
            },
        })
    }

    pub async fn submit_chat_control(
        &self,
        loupist_id: &str,
        thread_id: &str,
        expected_run_id: &str,
        client_id: String,
        prompt: String,
    ) -> Result<AcceptedChatControl, CommandError> {
        let map_control = |error: ChatControlError| CommandError::conflict(error.to_string());
        let mut observed = {
            let table = self
                .inner
                .lock()
                .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?;
            let run = table
                .runs
                .get(expected_run_id)
                .filter(|run| {
                    run.spec.kind == RunKind::Chat
                        && run.spec.loupist_id == loupist_id
                        && matches!(
                            &run.spec.target,
                            RunTarget::ChatThread(value) if value == thread_id
                        )
                })
                .ok_or_else(|| {
                    CommandError::conflict("The expected Chat run is no longer active")
                })?;
            run.chat_control
                .as_ref()
                .ok_or_else(|| CommandError::internal("Chat control is missing"))?
                .enqueue(
                    client_id,
                    prompt,
                    run.holds_target() && run.terminal == TerminalState::Running,
                )
                .map_err(map_control)?
        };
        let result = observed
            .wait_for(Option::is_some)
            .await
            .map_err(|_| map_control(ChatControlError::Closed))?;
        result
            .clone()
            .expect("waited for a result")
            .map_err(map_control)
    }

    fn admit(table: &RunTable, incoming: &RunSpec, background: bool) -> Result<(), CommandError> {
        Self::admit_during_shutdown(table)?;
        if table.runs.contains_key(&incoming.run_id) {
            return Err(CommandError::conflict("run id is already active"));
        }
        if background
            && table
                .runs
                .values()
                .filter(|run| run.background && run.chat_access == ChatAccess::Reading)
                .count()
                >= MAX_BACKGROUND_MODEL_WORKERS
        {
            return Err(CommandError::conflict(BACKGROUND_POOL_FULL));
        }
        if incoming.kind.consumes_model_slot()
            && table
                .runs
                .values()
                .filter(|run| {
                    run.spec.kind.consumes_model_slot() && run.chat_access == ChatAccess::Reading
                })
                .count()
                >= MAX_MODEL_WORKERS
        {
            return Err(CommandError::conflict(MODEL_POOL_FULL));
        }
        let mut local = table
            .runs
            .values()
            .filter(|active| active.spec.loupist_id == incoming.loupist_id);
        if local
            .clone()
            .any(|active| active.holds_target() && active.spec.target == incoming.target)
        {
            return Err(CommandError::conflict(TARGET_BUSY));
        }
        if local.any(|active| {
            active.writes_memory()
                || (incoming.kind == RunKind::MemoryWrite
                    && (active.reads_memory()
                        || matches!(
                            active.chat_access,
                            ChatAccess::PreparingSave | ChatAccess::PendingSave
                        )))
        }) {
            if incoming.kind == RunKind::Chat {
                return Err(CommandError::new(
                    crate::app::CommandErrorCode::MemoryBusy,
                    "Waiting for Memory",
                ));
            }
            return Err(CommandError::conflict(
                "this Loupist has an active Memory reader or writer",
            ));
        }
        Ok(())
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    pub(crate) fn idle_changes(&self) -> watch::Receiver<u64> {
        self.idle.subscribe()
    }

    /// Wake work waiting for an ordinary Chat admission when a model slot,
    /// Memory writer or target is released.
    pub(crate) fn subscribe_admission_releases(&self) -> watch::Receiver<()> {
        self.admission_releases.subscribe()
    }

    pub(crate) fn chat_admission_waits(error: &CommandError) -> bool {
        use crate::app::CommandErrorCode::{Conflict, MemoryBusy};
        error.code == MemoryBusy
            || (error.code == Conflict
                && matches!(
                    error.message.as_str(),
                    MODEL_POOL_FULL | BACKGROUND_POOL_FULL | TARGET_BUSY | CLOSING
                ))
    }

    pub(crate) fn active_home_owner(&self, run_id: &str) -> Result<Option<String>, CommandError> {
        let table = self.table()?;
        Ok(table
            .runs
            .get(run_id)
            .filter(|run| {
                run.spec.kind == RunKind::Chat
                    && run.holds_target()
                    && run.spec.target
                        == RunTarget::ChatThread(crate::chat::home::home_thread_id(
                            &run.spec.loupist_id,
                        ))
            })
            .map(|run| run.spec.loupist_id.clone()))
    }

    pub async fn cancel(&self, run_id: &str, expected_kind: RunKind) -> Result<(), CommandError> {
        {
            let mut table = self
                .inner
                .lock()
                .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?;
            let run = table
                .runs
                .get_mut(run_id)
                .ok_or_else(|| CommandError::not_found("active run"))?;
            if run.spec.kind != expected_kind {
                return Err(CommandError::conflict(
                    "run kind does not match the command",
                ));
            }
            match run.terminal {
                TerminalState::Running => run.terminal = TerminalState::CancelRequested,
                TerminalState::CancelRequested => {}
                TerminalState::CompletionClaimed
                    if matches!(
                        run.chat_access,
                        ChatAccess::PreparingSave | ChatAccess::PendingSave
                    ) =>
                {
                    run.skip_save = true;
                    self.notify_change();
                    return Ok(());
                }
                TerminalState::CompletionClaimed => {
                    return Err(CommandError::conflict(
                        "run completion already owns the terminal boundary",
                    ));
                }
            }
            let _ = run.cancel.send(true);
        }
        self.notify_change();
        Ok(())
    }

    fn admit_during_shutdown(table: &RunTable) -> Result<(), CommandError> {
        if table.shutdown_deadline.is_some() {
            return Err(CommandError::conflict(CLOSING));
        }
        Ok(())
    }

    pub(crate) fn request_shutdown(&self, polite_deadline: Instant) -> Result<(), CommandError> {
        let mut table = self.table()?;
        table.shutdown_deadline.get_or_insert(polite_deadline);
        for run in table.runs.values_mut() {
            if run.spec.kind == RunKind::Chat && run.terminal == TerminalState::Running {
                run.terminal = TerminalState::CancelRequested;
                let _ = run.cancel.send(true);
            }
        }
        drop(table);
        self.notify_change();
        self.idle.send_modify(|next| *next = next.wrapping_add(1));
        self.admission_releases.send_replace(());
        Ok(())
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .shutdown_deadline
            .is_some()
    }

    pub(crate) async fn drain(&self) -> Result<(), CommandError> {
        let mut changes = self.changes.subscribe();
        loop {
            let empty = self
                .inner
                .lock()
                .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?
                .runs
                .is_empty();
            if empty {
                return Ok(());
            }
            changes
                .changed()
                .await
                .map_err(|_| CommandError::internal("run shutdown observation stopped"))?;
        }
    }

    /// Linearizes durable completion against cancellation. Once completion
    /// wins, a later Stop cannot acknowledge cancellation for work that is
    /// already being committed. If Stop won first, the caller must not commit.
    pub fn claim_completion(
        &self,
        run_id: &str,
        expected_kind: RunKind,
    ) -> Result<bool, CommandError> {
        let mut table = self
            .inner
            .lock()
            .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?;
        let run = table
            .runs
            .get_mut(run_id)
            .ok_or_else(|| CommandError::not_found("active run"))?;
        if run.spec.kind != expected_kind {
            return Err(CommandError::conflict(
                "run kind does not match the command",
            ));
        }
        match run.terminal {
            TerminalState::Running => {
                run.terminal = TerminalState::CompletionClaimed;
                Ok(true)
            }
            TerminalState::CancelRequested => Ok(false),
            TerminalState::CompletionClaimed => {
                Err(CommandError::conflict("run completion was already claimed"))
            }
        }
    }

    pub fn begin_loupist_mutation(
        &self,
        loupist_id: &str,
        mutation: impl FnOnce(),
    ) -> Result<(), CommandError> {
        let table = self
            .inner
            .lock()
            .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?;
        if table
            .runs
            .values()
            .any(|run| run.spec.loupist_id == loupist_id)
        {
            return Err(CommandError::conflict(
                "stop this Loupist's active runs before deleting it",
            ));
        }
        mutation();
        Ok(())
    }

    #[cfg(any(test, feature = "eval-harness"))]
    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .map(|table| table.runs.len())
            .unwrap_or_default()
    }

    pub fn activities(&self) -> Result<Vec<RunActivity>, CommandError> {
        let table = self
            .inner
            .lock()
            .map_err(|_| CommandError::internal("run coordinator lock was poisoned"))?;
        let mut activities = table
            .runs
            .values()
            .map(|run| RunActivity {
                run_id: run.spec.run_id.clone(),
                loupist_id: run.spec.loupist_id.clone(),
                kind: if run.chat_access == ChatAccess::Saving {
                    RunKind::MemoryWrite.as_str()
                } else if run.released.is_some() {
                    CHAT_SAVE_ACTIVITY
                } else {
                    run.spec.kind.as_str()
                }
                .into(),
                target: run.spec.target.value().into(),
                started_at_ms: run.started_at_ms,
            })
            .collect::<Vec<_>>();
        activities.sort_by(|left, right| {
            left.started_at_ms
                .cmp(&right.started_at_ms)
                .then_with(|| left.run_id.cmp(&right.run_id))
        });
        Ok(activities)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sixty_model_runs_across_profiles_make_progress_and_release_capacity() {
        tokio::time::timeout(Duration::from_secs(10), async {
            use tokio::{
                sync::{mpsc, Barrier},
                task::JoinSet,
            };

            let coordinator = RunCoordinator::default();
            let together = Arc::new(Barrier::new(61));
            let (ready, mut ready_rx) = mpsc::channel(60);
            let (progress, mut progress_rx) = mpsc::channel(60);
            let mut workers = JoinSet::new();
            let spawn_worker = |workers: &mut JoinSet<usize>, index: usize, background| {
                let coordinator = coordinator.clone();
                let together = together.clone();
                let ready = ready.clone();
                let progress = progress.clone();
                workers.spawn(async move {
                    let run_id = format!("run-{index}");
                    // Other profiles may use the same target name independently.
                    let mut run = spec(&run_id, RunKind::Chat, &format!("chat-{}", index / 3));
                    run.loupist_id = format!("profile-{}", index % 3);
                    let (control, _) = crate::chat::control::chat_control_channel();
                    let mut registration = coordinator
                        .register_chat(run, control, background, || Ok(()))
                        .unwrap();
                    let first_tool = coordinator.begin_chat_tool(&run_id).await.unwrap();
                    ready.send(index).await.unwrap();
                    together.wait().await;
                    drop(first_tool);
                    let _next_tool = coordinator.begin_chat_tool(&run_id).await.unwrap();
                    progress.send(index).await.unwrap();
                    registration
                        .cancel
                        .wait_for(|stopped| *stopped)
                        .await
                        .unwrap();
                    index
                });
            };
            let register = |id, owner: &str, target, background| {
                let mut run = spec(id, RunKind::Chat, target);
                run.loupist_id = owner.into();
                let (control, _) = crate::chat::control::chat_control_channel();
                coordinator.register_chat(run, control, background, || Ok(()))
            };

            for index in 0..59 {
                spawn_worker(&mut workers, index, true);
            }
            for _ in 0..59 {
                ready_rx.recv().await.unwrap();
            }
            let background_overflow =
                register("background-overflow", "fourth-profile", "new", true).unwrap_err();
            assert_eq!(background_overflow.message, BACKGROUND_POOL_FULL);
            assert!(RunCoordinator::chat_admission_waits(&background_overflow));

            spawn_worker(&mut workers, 59, false);
            assert_eq!(ready_rx.recv().await, Some(59));
            let activities = coordinator.activities().unwrap();
            assert_eq!(activities.len(), 60);
            for profile in 0..3 {
                assert_eq!(
                    activities
                        .iter()
                        .filter(|run| { run.loupist_id == format!("profile-{profile}") })
                        .count(),
                    20
                );
            }
            let overflow = register("overflow", "fourth-profile", "new", false).unwrap_err();
            assert_eq!(overflow.message, MODEL_POOL_FULL);

            together.wait().await;
            let mut progressed = std::collections::BTreeSet::new();
            for _ in 0..60 {
                progressed.insert(progress_rx.recv().await.unwrap());
            }
            assert_eq!(progressed.len(), 60);
            assert_eq!(coordinator.active_count(), 60);

            let mut releases = coordinator.subscribe_admission_releases();
            coordinator.cancel("run-1", RunKind::Chat).await.unwrap();
            assert_eq!(workers.join_next().await.unwrap().unwrap(), 1);
            releases.changed().await.unwrap();
            assert_eq!(coordinator.active_count(), 59);
            let duplicate = register("duplicate", "profile-0", "chat-0", false).unwrap_err();
            assert_eq!(duplicate.message, TARGET_BUSY);
            let replacement = register("replacement", "fourth-profile", "new", true).unwrap();
            assert_eq!(coordinator.active_count(), 60);
            drop(replacement);

            for index in (0..60).filter(|index| *index != 1) {
                coordinator
                    .cancel(&format!("run-{index}"), RunKind::Chat)
                    .await
                    .unwrap();
            }
            while let Some(result) = workers.join_next().await {
                result.unwrap();
            }
            coordinator.drain().await.unwrap();
            assert_eq!(coordinator.active_count(), 0);
        })
        .await
        .expect("the 60 fixture workers must progress and settle");
    }

    fn spec(run_id: &str, kind: RunKind, target: &str) -> RunSpec {
        RunSpec {
            run_id: run_id.into(),
            loupist_id: "loupist-a".into(),
            kind,
            target: match kind {
                RunKind::Chat | RunKind::ChatMutation => RunTarget::ChatThread(target.into()),
                RunKind::MemoryWrite => RunTarget::MemoryWriteSession(target.into()),
            },
        }
    }

    fn saved_message(thread: &str, id: &str) -> SavingMessage {
        SavingMessage {
            thread_id: thread.into(),
            message_id: id.into(),
            reviewed: Vec::new(),
            leaving: Default::default(),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn pending_save_retry_respects_calls_and_the_thirty_second_reader_deadline() {
        for expire in [false, true] {
            let coordinator = RunCoordinator::default();
            let reader = coordinator
                .register(spec("deep", RunKind::Chat, "a"), || Ok(()))
                .unwrap();
            let peer = coordinator
                .register(spec("peer", RunKind::Chat, "b"), || Ok(()))
                .unwrap();
            let mut parked = coordinator.begin_chat_tool("deep").await.unwrap();
            parked.park();
            assert!(coordinator
                .prepare_stored_save(
                    "loupist-a",
                    "auto",
                    saved_message("a", "reply"),
                    false,
                    || Ok(())
                )
                .unwrap()
                .is_none());
            let _retry = coordinator
                .prepare_stored_save(
                    "loupist-a",
                    "again",
                    saved_message("a", "reply"),
                    true,
                    || Ok(()),
                )
                .unwrap()
                .unwrap();
            assert!(coordinator
                .prepare_stored_save(
                    "loupist-a",
                    "duplicate",
                    saved_message("a", "reply"),
                    true,
                    || Ok(())
                )
                .unwrap()
                .is_none());
            // An arbitrarily slow preparation does not prevent a broker call.
            tokio::time::advance(Duration::from_secs(31)).await;
            let parallel = coordinator.begin_chat_tool("peer").await.unwrap();
            coordinator.queue_prepared_save("again").unwrap();
            assert!(tokio::time::timeout(
                Duration::from_millis(1),
                coordinator.wait_for_chat_save("again", |_| {})
            )
            .await
            .is_err());
            drop(parallel);
            assert_eq!(
                coordinator
                    .wait_for_chat_save("again", |_| {})
                    .await
                    .unwrap(),
                None
            );
            let resume = tokio::spawn(async move { parked.resume().await });
            tokio::task::yield_now().await;
            if expire {
                tokio::time::advance(Duration::from_secs(30)).await;
                assert_eq!(resume.await.unwrap().unwrap_err().code, "conflict");
                assert!(*reader.cancel.borrow());
                assert!(!*peer.cancel.borrow());
            } else {
                tokio::time::advance(Duration::from_millis(29_999)).await;
                coordinator.finish_chat_save("again");
                resume.await.unwrap().unwrap();
                assert!(!*reader.cancel.borrow());
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn pending_save_retry_wait_uses_the_ten_minute_save_deadline() {
        let coordinator = RunCoordinator::default();
        let _reader = coordinator
            .register(spec("deep", RunKind::Chat, "a"), || Ok(()))
            .unwrap();
        let _retry = coordinator
            .prepare_stored_save(
                "loupist-a",
                "again",
                saved_message("a", "reply"),
                true,
                || Ok(()),
            )
            .unwrap()
            .unwrap();
        coordinator.queue_prepared_save("again").unwrap();
        let start = Instant::now();
        assert_eq!(
            coordinator
                .wait_for_chat_save("again", |_| {})
                .await
                .unwrap(),
            Some(MemorySaveSkipReason::Deadline)
        );
        assert_eq!(start.elapsed(), CHAT_SAVE_WAIT);
    }

    #[tokio::test]
    async fn concurrent_chats_enforce_capacity_target_uniqueness_and_individual_stop() {
        let coordinator = RunCoordinator::default();
        let mut registrations = Vec::new();
        for i in 0..MAX_MODEL_WORKERS {
            registrations.push(
                coordinator
                    .register(
                        spec(&format!("run-{i}"), RunKind::Chat, &format!("chat-{i}")),
                        || Ok(()),
                    )
                    .unwrap(),
            );
        }
        assert_eq!(coordinator.active_count(), MAX_MODEL_WORKERS);
        assert!(coordinator
            .register(spec("overflow", RunKind::Chat, "new-target"), || Ok(()))
            .is_err());
        coordinator.cancel("run-1", RunKind::Chat).await.unwrap();
        for (i, registration) in registrations.iter().enumerate() {
            assert_eq!(*registration.cancel.borrow(), i == 1);
        }
        drop(registrations.pop());
        assert!(coordinator
            .register(spec("same-target", RunKind::Chat, "chat-0"), || Ok(()))
            .is_err());
        let replacement = coordinator
            .register(
                spec(
                    "replacement",
                    RunKind::Chat,
                    &format!("chat-{}", MAX_MODEL_WORKERS - 1),
                ),
                || Ok(()),
            )
            .unwrap();
        assert_eq!(coordinator.active_count(), MAX_MODEL_WORKERS);
        drop(registrations);
        drop(replacement);
        assert_eq!(coordinator.active_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_stops_chat_admission_and_waits_for_owned_cleanup() {
        let coordinator = RunCoordinator::default();
        let registration = coordinator
            .register(spec("chat-a", RunKind::Chat, "thread-a"), || Ok(()))
            .unwrap();
        coordinator
            .request_shutdown(Instant::now() + Duration::from_secs(1))
            .unwrap();
        assert!(*registration.cancel.borrow());
        assert!(!coordinator
            .claim_completion("chat-a", RunKind::Chat)
            .unwrap());
        assert!(coordinator
            .register(spec("chat-b", RunKind::Chat, "thread-b"), || Ok(()))
            .is_err());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), coordinator.drain())
                .await
                .is_err()
        );
        drop(registration);
        tokio::time::timeout(std::time::Duration::from_secs(1), coordinator.drain())
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn pending_saves_keep_fifo_without_excluding_new_readers() {
        let coordinator = RunCoordinator::default();
        let add = |id| coordinator.register(spec(id, RunKind::Chat, id), || Ok(()));
        let older = add("older").unwrap();
        let first = add("first").unwrap();
        let second = add("second").unwrap();
        for id in ["first", "second"] {
            assert!(coordinator.claim_completion(id, RunKind::Chat).unwrap());
            coordinator.queue_chat_save(id, None).unwrap();
        }
        let later = add("later").unwrap();
        assert!(coordinator
            .register(spec("retry", RunKind::Chat, "first"), || Ok(()))
            .is_err());
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("first", |_| {})
        )
        .await
        .is_err());
        drop((older, later));
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("second", |_| {})
        )
        .await
        .is_err());
        assert_eq!(
            coordinator
                .wait_for_chat_save("first", |_| {})
                .await
                .unwrap(),
            None
        );
        assert_eq!(add("late").unwrap_err().code, "memory_busy");
        coordinator.finish_chat_save("first");
        assert_eq!(
            coordinator
                .wait_for_chat_save("second", |_| {})
                .await
                .unwrap(),
            None
        );
        coordinator.finish_chat_save("second");
        let admitted = add("late").unwrap();
        drop((first, second, admitted));
        assert_eq!(coordinator.active_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_human_wait_parks_only_after_parallel_calls_drain_and_rejoins_after_save() {
        let coordinator = RunCoordinator::default();
        let (controls, mut instructions) = crate::chat::control::chat_control_channel();
        let _reader = coordinator
            .register_chat(
                spec("reader", RunKind::Chat, "question"),
                controls,
                false,
                || Ok(()),
            )
            .unwrap();
        let _saver = coordinator
            .register(spec("saver", RunKind::Chat, "answer"), || Ok(()))
            .unwrap();
        let mut question = coordinator.begin_chat_tool("reader").await.unwrap();
        let parallel = coordinator.begin_chat_tool("reader").await.unwrap();
        question.park();
        assert!(coordinator
            .claim_completion("saver", RunKind::Chat)
            .unwrap());
        coordinator.queue_chat_save("saver", None).unwrap();
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("saver", |_| {})
        )
        .await
        .is_err());
        drop(parallel);
        assert_eq!(
            coordinator
                .wait_for_chat_save("saver", |_| {})
                .await
                .unwrap(),
            None
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(1), question.resume())
                .await
                .is_err()
        );
        let stale = coordinator
            .submit_chat_control(
                "loupist-a",
                "question",
                "saver",
                "client".into(),
                "Use the updated figure".into(),
            )
            .await
            .unwrap_err();
        assert_eq!(stale.code, "conflict");
        assert!(instructions.try_recv().is_none());
        let submit = || {
            coordinator.submit_chat_control(
                "loupist-a",
                "question",
                "reader",
                "client".into(),
                "Use the updated figure".into(),
            )
        };
        let first = submit();
        let retry = submit();
        tokio::pin!(first, retry);
        let request = tokio::select! {
            biased;
            _ = &mut first => panic!("original instruction settled while parked"),
            _ = &mut retry => panic!("retry settled while parked"),
            instruction = instructions.recv() => instruction.unwrap(),
        };
        assert!(
            instructions.try_recv().is_none(),
            "retry enqueued another instruction"
        );
        assert_eq!(request.client_id, "client");
        let mismatch = coordinator
            .submit_chat_control(
                "loupist-a",
                "question",
                "reader",
                "client".into(),
                "Different guidance".into(),
            )
            .await
            .unwrap_err();
        assert_eq!(mismatch.code, "conflict");
        coordinator.finish_chat_save("saver");
        question.resume().await.unwrap();
        request.complete(Err(ChatControlError::Rejected(
            "test terminal result".into(),
        )));
        assert_eq!(
            first.await.unwrap_err().message,
            retry.await.unwrap_err().message
        );
        question.park();
        coordinator.cancel("reader", RunKind::Chat).await.unwrap();
        assert!(question.resume().await.is_err());
        drop(question);
        let writer = coordinator
            .register(spec("writer", RunKind::MemoryWrite, "memory"), || Ok(()))
            .unwrap();
        drop(writer);
    }

    #[tokio::test]
    async fn a_retry_after_stop_waits_for_an_instruction_already_sent() {
        let coordinator = RunCoordinator::default();
        let (controls, mut instructions) = crate::chat::control::chat_control_channel();
        let _run = coordinator
            .register_chat(
                spec("run", RunKind::Chat, "thread"),
                controls,
                false,
                || Ok(()),
            )
            .unwrap();
        let submit = |client: &str| {
            coordinator.submit_chat_control(
                "loupist-a",
                "thread",
                "run",
                client.into(),
                "Use the new figure.".into(),
            )
        };
        let original = submit("client");
        tokio::pin!(original);
        let sent = tokio::select! {
            _ = &mut original => panic!("instruction settled before delivery"),
            request = instructions.recv() => request.unwrap(),
        };
        coordinator.cancel("run", RunKind::Chat).await.unwrap();
        instructions.close();
        assert_eq!(submit("new").await.unwrap_err().code, "conflict");

        let retry = submit("client");
        tokio::pin!(retry);
        tokio::select! {
            biased;
            result = &mut retry => panic!("retry settled before the Stop drain: {result:?}"),
            () = std::future::ready(()) => {}
        }
        assert!(instructions.try_recv().is_none());
        let receipt = AcceptedChatControl {
            message_id: "instruction".into(),
            created_at_ms: 2,
            steering: crate::domain::ChatSteer {
                client_id: "client".into(),
                run_id: "run".into(),
                answer_id: "answer".into(),
                answer_byte_offset: 4,
                delivery_state: crate::domain::ChatSteerDeliveryState::Delivered,
            },
        };
        sent.complete(Ok(receipt.clone()));
        assert_eq!(original.await.unwrap(), receipt);
        assert_eq!(retry.await.unwrap(), receipt);
    }

    #[tokio::test(start_paused = true)]
    async fn a_released_save_frees_its_thread_and_keeps_its_place_and_reader_wait() {
        let coordinator = RunCoordinator::default();
        let message = |id: &str| SavingMessage {
            thread_id: "bot".into(),
            message_id: format!("reply-{id}"),
            reviewed: vec![format!("ask-{id}")],
            leaving: Default::default(),
        };
        let reader = coordinator
            .register(spec("reader", RunKind::Chat, "other"), || Ok(()))
            .unwrap();
        let (control, _receiver) = crate::chat::control::chat_control_channel();
        let first = coordinator
            .register_chat(spec("first", RunKind::Chat, "bot"), control, false, || {
                Ok(())
            })
            .unwrap();
        assert!(coordinator
            .claim_completion("first", RunKind::Chat)
            .unwrap());
        assert!(coordinator
            .queue_chat_save(
                "first",
                Some(SavingMessage {
                    thread_id: "other".into(),
                    ..message("first")
                })
            )
            .is_err());
        coordinator
            .queue_chat_save("first", Some(message("first")))
            .unwrap();
        // The conversation takes its next turn; steering reaches only that turn.
        let (control, _receiver) = crate::chat::control::chat_control_channel();
        let second = coordinator
            .register_chat(spec("second", RunKind::Chat, "bot"), control, false, || {
                Ok(())
            })
            .unwrap();
        assert!(coordinator
            .register(spec("third", RunKind::Chat, "bot"), || Ok(()))
            .is_err());
        let kinds = coordinator
            .activities()
            .unwrap()
            .into_iter()
            .map(|activity| (activity.run_id, activity.kind))
            .collect::<HashMap<_, _>>();
        assert_eq!(kinds["first"], CHAT_SAVE_ACTIVITY);
        assert_eq!(kinds["second"], "chat");
        assert_eq!(
            coordinator.pending_saves("loupist-a", Some("bot")).unwrap(),
            [PendingSave {
                run_id: "first".into(),
                message: message("first"),
                wait: SaveWait::default(),
            }]
        );
        // The new turn of its own conversation is a reader the save waits for.
        drop(reader);
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("first", |_| {})
        )
        .await
        .is_err());
        assert!(coordinator
            .claim_completion("second", RunKind::Chat)
            .unwrap());
        coordinator
            .queue_chat_save("second", Some(message("second")))
            .unwrap();
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("second", |_| {})
        )
        .await
        .is_err());
        assert_eq!(
            coordinator
                .wait_for_chat_save("first", |_| {})
                .await
                .unwrap(),
            None
        );
        coordinator.finish_chat_save("first");
        // Settled, a save stays pending until its receipt is on its message.
        assert_eq!(
            coordinator.pending_saves("loupist-a", None).unwrap().len(),
            2
        );
        coordinator.note_receipt_written("first");
        assert_eq!(
            coordinator.pending_saves("loupist-a", None).unwrap().len(),
            1
        );
        coordinator.cancel("second", RunKind::Chat).await.unwrap();
        assert_eq!(
            coordinator
                .wait_for_chat_save("second", |_| {})
                .await
                .unwrap(),
            Some(MemorySaveSkipReason::User)
        );
        assert_eq!(
            coordinator.pending_saves("loupist-a", None).unwrap().len(),
            1
        );
        coordinator.note_receipt_written("second");
        assert!(coordinator
            .pending_saves("loupist-a", None)
            .unwrap()
            .is_empty());
        drop((first, second));
        assert_eq!(coordinator.active_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_save_waits_for_setup_and_calls_but_not_for_a_turn_waiting_on_the_model() {
        let coordinator = RunCoordinator::default();
        let pending = |id| {
            tokio::time::timeout(
                Duration::from_millis(1),
                coordinator.wait_for_chat_save(id, |_| {}),
            )
        };
        let deep = coordinator
            .register(spec("deep", RunKind::Chat, "deep"), || Ok(()))
            .unwrap();
        let saver = coordinator
            .register(spec("saver", RunKind::Chat, "answer"), || Ok(()))
            .unwrap();
        assert!(coordinator
            .claim_completion("saver", RunKind::Chat)
            .unwrap());
        coordinator.queue_chat_save("saver", None).unwrap();
        // Setup: the turn has not begun a call yet.
        let mut blocker = None;
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("saver", |id| blocker = id)
        )
        .await
        .is_err());
        assert_eq!(blocker.as_deref(), Some("deep"));
        // Inside its first call.
        let call = coordinator.begin_chat_tool("deep").await.unwrap();
        assert!(pending("saver").await.is_err());
        // Waiting on the model between calls: the save commits.
        drop(call);
        assert_eq!(pending("saver").await.unwrap().unwrap(), None);
        // The turn's next call waits for the save that is writing.
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.begin_chat_tool("deep")
        )
        .await
        .is_err());
        // A reconnect is still refused while the turn runs.
        coordinator.finish_chat_save("saver");
        drop(saver);
        assert!(coordinator
            .register(spec("reconnect", RunKind::MemoryWrite, "memory"), || Ok(()))
            .is_err());
        // A later save waits again while the turn is inside a call.
        let next = coordinator
            .register(spec("next", RunKind::Chat, "next"), || Ok(()))
            .unwrap();
        let call = coordinator.begin_chat_tool("deep").await.unwrap();
        let next_call = coordinator.begin_chat_tool("next").await.unwrap();
        drop(next_call);
        assert!(coordinator.claim_completion("next", RunKind::Chat).unwrap());
        coordinator.queue_chat_save("next", None).unwrap();
        let mut blocker = None;
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            coordinator.wait_for_chat_save("next", |id| blocker = id)
        )
        .await
        .is_err());
        assert_eq!(blocker.as_deref(), Some("deep"));
        drop(call);
        assert_eq!(pending("next").await.unwrap().unwrap(), None);
        coordinator.finish_chat_save("next");
        drop((deep, next));
        assert_eq!(coordinator.active_count(), 0);
    }

    #[tokio::test]
    async fn stop_keeps_its_skip_reason_during_quit_even_when_the_writer_is_free() {
        let coordinator = RunCoordinator::default();
        let _saver = coordinator
            .register(spec("saver", RunKind::Chat, "answer"), || Ok(()))
            .unwrap();
        assert!(coordinator
            .claim_completion("saver", RunKind::Chat)
            .unwrap());
        coordinator.queue_chat_save("saver", None).unwrap();
        coordinator.cancel("saver", RunKind::Chat).await.unwrap();
        coordinator
            .request_shutdown(Instant::now() + Duration::from_secs(1))
            .unwrap();
        assert_eq!(
            coordinator
                .wait_for_chat_save("saver", |_| {})
                .await
                .unwrap(),
            Some(MemorySaveSkipReason::User)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn quit_does_not_admit_a_ready_save_at_its_deadline() {
        let coordinator = RunCoordinator::default();
        let _saver = coordinator
            .register(spec("saver", RunKind::Chat, "answer"), || Ok(()))
            .unwrap();
        assert!(coordinator
            .claim_completion("saver", RunKind::Chat)
            .unwrap());
        coordinator.queue_chat_save("saver", None).unwrap();
        let budget = Duration::from_secs(1);
        coordinator
            .request_shutdown(Instant::now() + budget)
            .unwrap();
        tokio::time::advance(budget).await;
        assert_eq!(
            coordinator
                .wait_for_chat_save("saver", |_| {})
                .await
                .unwrap(),
            Some(MemorySaveSkipReason::Interrupted)
        );
    }
}
