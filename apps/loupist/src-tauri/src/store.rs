use std::{
    cell::Cell,
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, TryLockError},
    time::{Duration, Instant},
};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::de::DeserializeOwned;
use serde::Serialize;
use thiserror::Error;

use crate::{
    chat::artifacts::{
        ArtifactCommit, ChatArtifact, ChatArtifactRevision, MAX_CHAT_TURN_ARTIFACTS,
    },
    chat::chart::ChartDataset,
    domain::{ChatSession, DeletionJournal, LoupistCapabilityBinding, LoupistProfile, LoupistTone},
    fs::artifact_trust::ArtifactTrustError,
    providers::catalog::ModelCatalog,
    updater::PersistedUpdateSchedule,
};

pub(crate) mod app_settings;
mod artifact_history;
mod chat_recovery;
pub(crate) mod deletion;
mod folder;
mod host;
pub(crate) mod legacy_holdings;
pub(crate) mod model_usage;
pub(crate) mod pending_save;
pub(crate) mod provider_status;
mod root_identity;
pub(crate) mod save_outcomes;
#[cfg(all(test, unix))]
pub(crate) use root_identity::{with_after_admission, with_before_commit};
mod schema;
pub(crate) mod scripts;
pub(crate) mod upgrade;
pub mod user_context;
pub(crate) mod world_settings;
pub(crate) use folder::StoreConnection;
#[cfg(test)]
pub(crate) use folder::AFTER_ATTACHED_COMMIT;
pub(crate) use host::{recorded_environment_id, AppliedConnectorConfig};
pub(crate) use schema::{STORE_APPLICATION_ID, STORE_SCHEMA_VERSION};
#[cfg(test)]
pub(crate) use upgrade::restore_baseline_for_test;
pub(crate) use upgrade::{
    standing as schema_standing, upgraded_copy, Standing, STORE_BASELINE_VERSION,
};

/// Fields a profile edit may change; `None` keeps the stored value.
#[derive(Clone, Copy, Debug, Default)]
pub struct LoupistProfileEdit<'a> {
    pub name: Option<&'a str>,
    pub focus: Option<&'a str>,
    pub instructions: Option<&'a str>,
    pub avatar: Option<&'a str>,
    pub tone: Option<LoupistTone>,
}

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("private storage boundary failed: {0}")]
    PrivateStorage(#[from] ArtifactTrustError),
    #[error("stored JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid object: {0}")]
    Invalid(String),
    #[error("{field}: {repair}")]
    InvalidField {
        field: &'static str,
        repair: &'static str,
    },
    #[error("up to {0} learning programs can be active in this Loupist")]
    LearningProgramCap(u32),
    #[error("stored schedule is invalid: {0}")]
    CorruptSchedule(&'static str),
    /// A newer Loupist wrote this database; it is refused and left untouched.
    #[error("this data was written by a newer version of Loupist")]
    NewerVersion,
    /// An upgrade step failed; its transaction rolled back.
    #[error("database upgrade failed: {0}")]
    Upgrade(String),
    #[error("database schema is nonempty but has user_version 0; refusing to initialize it")]
    UnversionedNonemptySchema,
    #[error("immutable record conflicts with an existing record: {0}")]
    Conflict(&'static str),
    #[error("store lock was poisoned")]
    LockPoisoned,
    #[error("the Chat store wait exceeded its deadline")]
    ChatSaveDeadline,
    #[error("The Memory transaction could not access storage")]
    SaveTransactionFailed,
    /// A development format from before the upgrade ladder; refused, never migrated.
    #[error("this Loupist was made by an earlier version of the app")]
    EarlierVersion,
}

pub type StoreResult<T> = Result<T, StoreError>;

thread_local! {
    static CHAT_SAVE_DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
}

/// Give one synchronous Chat finalization step a finite store-lock budget.
/// It bounds each wait for a store lock, before and during the writes. A
/// transaction whose writes all succeeded commits even past it: rolling it
/// back would discard the turn's finished save without freeing the lock sooner.
/// The caller remains on this thread until the transaction commits or rolls back.
pub(crate) fn bounded_chat_save<T>(body: impl FnOnce() -> T) -> T {
    #[cfg(test)]
    if let Some(budget) = TEST_SAVE_BUDGET.get() {
        return bounded_chat_save_within(budget, body);
    }
    bounded_chat_save_within(Duration::from_secs(10), body)
}

#[cfg(test)]
thread_local! {
    /// A shorter save budget for this test's thread, so a busy store fails
    /// within a second instead of ten.
    pub(crate) static TEST_SAVE_BUDGET: Cell<Option<Duration>> = const { Cell::new(None) };
}

fn bounded_chat_save_within<T>(budget: Duration, body: impl FnOnce() -> T) -> T {
    struct Restore(Option<Instant>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CHAT_SAVE_DEADLINE.set(self.0);
        }
    }
    let run = || {
        let deadline = Instant::now() + budget;
        let _restore = Restore(CHAT_SAVE_DEADLINE.replace(Some(deadline)));
        body()
    };
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(run)
    } else {
        run()
    }
}

fn check_chat_save_deadline() -> StoreResult<()> {
    if CHAT_SAVE_DEADLINE
        .get()
        .is_some_and(|deadline| Instant::now() >= deadline)
    {
        return Err(StoreError::ChatSaveDeadline);
    }
    Ok(())
}

/// SQLite retries share the absolute deadline already used for host locks.
fn install_save_deadline(db: &mut Connection) -> StoreResult<()> {
    if let Some(deadline) = CHAT_SAVE_DEADLINE.get() {
        db.busy_handler(Some(move |attempt| {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() || attempt >= 500 {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10).min(remaining));
            Instant::now() < deadline
        }))?;
    }
    Ok(())
}

fn lock_store<T>(mutex: &Mutex<T>) -> StoreResult<MutexGuard<'_, T>> {
    let Some(deadline) = CHAT_SAVE_DEADLINE.get() else {
        return mutex.lock().map_err(|_| StoreError::LockPoisoned);
    };
    loop {
        check_chat_save_deadline()?;
        match mutex.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::Poisoned(_)) => return Err(StoreError::LockPoisoned),
            Err(TryLockError::WouldBlock) => {
                std::thread::sleep(
                    deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(10)),
                );
            }
        }
    }
}

/// Listings tolerate individual unreadable values, but still report query/storage
/// failures. Log at most once per listing, without the row's contents or identity.
pub(crate) fn collect_readable_rows<T>(
    rows: impl IntoIterator<Item = rusqlite::Result<T>>,
    context: &'static str,
) -> rusqlite::Result<Vec<T>> {
    let mut values = Vec::new();
    let mut logged = false;
    for row in rows {
        match row {
            Ok(value) => values.push(value),
            Err(
                rusqlite::Error::FromSqlConversionFailure(..)
                | rusqlite::Error::InvalidColumnType(..)
                | rusqlite::Error::IntegralValueOutOfRange(..)
                | rusqlite::Error::Utf8Error(..),
            ) => {
                if !logged {
                    eprintln!("Loupist skipped unreadable rows while listing {context}");
                    logged = true;
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(values)
}

/// Ids the `app_settings` table holds. Rust owns this list (store schema 5
/// dropped the SQL whitelist), so a new setting needs no schema step.
pub(crate) fn is_app_setting_id(id: &str) -> bool {
    matches!(
        id,
        "model"
            | "model_visibility"
            | "model_discovery_versions"
            | "update"
            | "legacy_holdings_export"
            | "last_composer_model"
            | "desktop_notification_queue"
    ) || id
        .strip_prefix("default_model:")
        .is_some_and(|id| !id.is_empty())
        || id
            .strip_prefix("world_processing:")
            .is_some_and(|loupist| !loupist.is_empty())
        || id
            .strip_prefix("world_storage_evidence:")
            .is_some_and(|world| !world.is_empty())
}

pub(crate) fn last_composer_model(
    connection: &Connection,
) -> StoreResult<Option<crate::commands::workspace_ui::composer_model::ComposerModelSelection>> {
    load_json_by_id(connection, "app_settings", "last_composer_model")
}

pub(crate) fn put_last_composer_model(
    connection: &Connection,
    value: Option<&crate::commands::workspace_ui::composer_model::ComposerModelSelection>,
) -> StoreResult<()> {
    if let Some(value) = value {
        put_app_setting(connection, "last_composer_model", &to_json(value)?)
    } else {
        connection.execute(
            "DELETE FROM app_settings WHERE id='last_composer_model'",
            [],
        )?;
        Ok(())
    }
}

fn put_app_setting(connection: &Connection, id: &str, data_json: &str) -> StoreResult<()> {
    if !is_app_setting_id(id) {
        return Err(StoreError::Invalid("app setting id is unknown".into()));
    }
    connection.execute(
        "INSERT INTO app_settings (id, data_json) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json",
        params![id, data_json],
    )?;
    Ok(())
}

#[derive(Debug)]
pub enum DeletionJournalRecord {
    Valid(DeletionJournal),
    Invalid {
        id: String,
        loupist_id: String,
        reason: String,
    },
}

pub struct SqliteStore {
    pub(crate) world_settings: world_settings::WorldSettingsCache,
    connection: Mutex<Connection>,
    database_path: Option<PathBuf>,
    database_root: Option<crate::fs::loupist_root::BoundLoupistRoot>,
    database_identity: Option<crate::domain::RootFilesystemIdentity>,
    folder_catalog: bool,
    catalog_cleanup: std::sync::atomic::AtomicBool,
    folders: folder::FolderRegistry,
    bind_gates: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    folder_shutdown: parking_lot::RwLock<bool>,
    /// Serializes multi-phase filesystem work with registration replacement.
    pending_lifetimes: Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
    #[cfg(unix)]
    remount_attempts: root_identity::RemountAttempts,
    /// Plan-limit and out-of-credit rows the ledger refused, kept in memory
    /// until restart so their provider hold is not lost with the row.
    lost_holds: Mutex<Vec<model_usage::LostHold>>,
    pub(crate) recovered_visit_owners: Mutex<BTreeSet<String>>,
}

fn root_identity_columns(profile: &LoupistProfile) -> (Option<String>, Option<String>) {
    profile
        .root_filesystem_identity
        .as_ref()
        .map(|identity| (identity.device.to_string(), identity.inode.to_string()))
        .unzip()
}

fn insert_loupist_profile(connection: &Connection, profile: &LoupistProfile) -> StoreResult<()> {
    let (root_device, root_inode) = root_identity_columns(profile);
    map_loupist_profile_write(connection.execute(
        "INSERT INTO main.loupist_profiles (id, updated_at_ms, root_device, root_inode, data_json, workspace_root) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            profile.id,
            profile.updated_at_ms,
            root_device,
            root_inode,
            to_json(profile)?,
            profile.workspace_root
        ],
    ))?;
    Ok(())
}

fn map_loupist_profile_write(result: rusqlite::Result<usize>) -> StoreResult<usize> {
    match result {
        Ok(changed) => Ok(changed),
        Err(error)
            if matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::ConstraintViolation)
            ) =>
        {
            Err(StoreError::Conflict("Loupist identity already exists"))
        }
        Err(error) => Err(error.into()),
    }
}

/// The profile row in the Loupist's own database.
pub(crate) fn loupist_profile_in(connection: &Connection, id: &str) -> StoreResult<LoupistProfile> {
    load_json_by_id::<LoupistProfile>(connection, "loupist_profiles", id)?
        .ok_or(StoreError::Conflict("Loupist is missing"))
}

/// Edits the profile row in the Loupist's own database inside the caller's
/// transaction. After commit the caller refreshes the folder registration.
pub(crate) fn update_loupist_fields_in(
    transaction: &rusqlite::Transaction<'_>,
    id: &str,
    updated_at_ms: i64,
    update: impl FnOnce(&mut LoupistProfile),
) -> StoreResult<LoupistProfile> {
    let mut profile = loupist_profile_in(transaction, id)?;
    update(&mut profile);
    profile.updated_at_ms = updated_at_ms.max(profile.updated_at_ms.saturating_add(1));
    profile
        .validate()
        .map_err(|error| StoreError::Invalid(error.to_string()))?;
    let (root_device, root_inode) = root_identity_columns(&profile);
    let changed = map_loupist_profile_write(transaction.execute(
        "UPDATE loupist_profiles SET updated_at_ms = ?2, root_device = ?3, root_inode = ?4, data_json = ?5, workspace_root = ?6 WHERE id = ?1",
        params![
            profile.id,
            profile.updated_at_ms,
            root_device,
            root_inode,
            to_json(&profile)?,
            profile.workspace_root,
        ],
    ))?;
    if changed != 1 {
        return Err(StoreError::Conflict("Loupist field update"));
    }
    Ok(profile)
}

impl SqliteStore {
    fn update_loupist_fields(
        &self,
        id: &str,
        updated_at_ms: i64,
        update: impl FnOnce(&mut LoupistProfile),
    ) -> StoreResult<LoupistProfile> {
        let mut connection = self.lock_loupist(id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let profile = update_loupist_fields_in(&transaction, id, updated_at_ms, update)?;
        transaction.commit()?;
        self.refresh_folder_registration(&profile)?;
        Ok(profile)
    }

    /// Copies the profile the Loupist's own database holds into the folder catalog.
    pub(crate) fn resync_folder_registration(&self, id: &str) -> StoreResult<()> {
        if !self.is_folder_catalog() {
            return Ok(());
        }
        let connection = self.lock_loupist(id)?;
        let profile = loupist_profile_in(&connection, id)?;
        self.refresh_folder_registration(&profile)
    }

    fn global_blob_guard(&self) -> StoreResult<Option<pending_save::BlobGuard>> {
        Ok(if self.folder_catalog {
            None
        } else {
            self.database_root
                .as_ref()
                .map(|root| pending_save::blob_guard(root, false))
                .transpose()?
        })
    }

    pub(crate) fn lock(&self) -> StoreResult<StoreConnection<'_>> {
        let protocol = self.global_blob_guard()?;
        let mut connection = StoreConnection::Global(lock_store(&self.connection)?, protocol);
        install_save_deadline(&mut connection)?;
        self.finish_catalog_cleanup(&connection)?;
        self.world_settings.track_writer(&mut connection)?;
        if !self.folder_catalog {
            crate::knowledge::world_store::known::track_checkout(&connection);
            crate::knowledge::world_evidence::track_publications(&connection);
        }
        Ok(connection)
    }

    pub(crate) fn database_path(&self) -> Option<&Path> {
        self.database_path.as_deref()
    }

    pub(crate) fn replace_chat_with(
        &self,
        expected: &ChatSession,
        chat: &ChatSession,
        during: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<(), StoreError>,
    ) -> StoreResult<()> {
        Self::validate_chat_replacement(expected, chat)?;
        let mut connection = self.lock_loupist(&chat.loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::replace_chat_in(&transaction, "main.chat_sessions", expected, chat)?;
        during(&transaction)?;
        transaction.commit()?;
        crate::briefings::desktop::attention_changed();
        Ok(())
    }

    pub(crate) fn admit_bot_inbox_chat(
        &self,
        expected: &ChatSession,
        chat: &ChatSession,
        claim: &crate::chat::bot_inbox::Claim,
        user_id: &str,
        answer_id: &str,
    ) -> StoreResult<()> {
        Self::validate_chat_replacement(expected, chat)?;
        self.with_bot_inbox_chat(&chat.loupist_id, |tx, table| {
            // A previous attempt can have committed before detach or WAL
            // restoration failed. Only the exact two committed records can
            // satisfy that retry without another turn or allowance charge.
            if claim.is_admitted(tx, &chat.loupist_id, user_id, answer_id)?
                && load_json_by_id::<ChatSession>(tx, table, &chat.id)?.as_ref() == Some(chat)
            {
                return Ok(());
            }
            Self::replace_chat_in(tx, table, expected, chat)?;
            claim.admit(tx, &chat.loupist_id, user_id, answer_id)
        })
    }

    fn validate_chat_replacement(expected: &ChatSession, chat: &ChatSession) -> StoreResult<()> {
        // The expected image can predate today's limits. The CAS below checks
        // it against the stored bytes; only the replacement must validate.
        chat.validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        if expected.id != chat.id
            || expected.loupist_id != chat.loupist_id
            || expected.pi_session_id != chat.pi_session_id
            || expected.created_at_ms != chat.created_at_ms
            || chat.updated_at_ms < expected.updated_at_ms
        {
            return Err(StoreError::Conflict("immutable Chat identity"));
        }
        Ok(())
    }

    pub(crate) fn replace_chat_in(
        tx: &rusqlite::Transaction<'_>,
        table: &str,
        expected: &ChatSession,
        chat: &ChatSession,
    ) -> StoreResult<()> {
        pending_save::guard_replacement(tx, table, chat)?;
        Self::update_chat_row(tx, table, expected, chat)
    }

    fn update_chat_row(
        tx: &rusqlite::Transaction<'_>,
        table: &str,
        expected: &ChatSession,
        chat: &ChatSession,
    ) -> StoreResult<()> {
        let data = to_json(chat)?;
        let write = |before: &str| -> StoreResult<usize> {
            Ok(tx.execute(
                &format!("UPDATE {table} SET updated_at_ms = ?2, data_json = ?3 WHERE id = ?1 AND loupist_id = ?4 AND data_json = ?5"),
                params![chat.id, chat.updated_at_ms, data, chat.loupist_id, before],
            )?)
        };
        if write(&to_json(expected)?)? == 0 {
            // Historical steering records may use a different key order or supported spelling.
            // Compare the decoded row and still guard the write with its exact stored bytes.
            if expected.control_receipts.is_empty()
                && !expected
                    .messages
                    .iter()
                    .chain(
                        expected
                            .versions
                            .iter()
                            .flat_map(|version| &version.messages),
                    )
                    .any(|message| {
                        message.steer
                            || message.steering.is_some()
                            || message.delivered_instructions.is_some()
                            || message.steering_offsets.is_some()
                    })
            {
                return Err(StoreError::Conflict("Chat compare-and-swap"));
            }
            let raw: Option<String> = tx
                .query_row(
                    &format!("SELECT data_json FROM {table} WHERE id = ?1 AND loupist_id = ?2"),
                    params![chat.id, chat.loupist_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(raw) = raw else {
                return Err(StoreError::Conflict("Chat compare-and-swap"));
            };
            if from_json::<ChatSession>(&raw)? != *expected || write(&raw)? != 1 {
                return Err(StoreError::Conflict("Chat compare-and-swap"));
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn save_chat_with_artifacts(
        &self,
        expected: &ChatSession,
        chat: &ChatSession,
        commits: &[ArtifactCommit],
    ) -> StoreResult<()> {
        self.save_chat_with_artifacts_and(expected, chat, commits, |_| Ok(()))
    }

    pub(crate) fn save_chat_with_artifacts_and(
        &self,
        expected: &ChatSession,
        chat: &ChatSession,
        commits: &[ArtifactCommit],
        during: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<(), StoreError>,
    ) -> StoreResult<()> {
        let mut connection = self.lock_loupist(&chat.loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::stage_chat_reply_in(&transaction, expected, chat, commits)?;
        during(&transaction)?;
        transaction.commit()?;
        crate::briefings::desktop::attention_changed();
        Ok(())
    }

    pub(crate) fn stage_chat_reply_in(
        transaction: &rusqlite::Transaction<'_>,
        expected: &ChatSession,
        chat: &ChatSession,
        commits: &[ArtifactCommit],
    ) -> StoreResult<()> {
        if commits.is_empty() {
            Self::validate_chat_replacement(expected, chat)?;
            return Self::replace_chat_in(transaction, "main.chat_sessions", expected, chat);
        }
        expected
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        chat.validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        if commits.is_empty() || commits.len() > MAX_CHAT_TURN_ARTIFACTS {
            return Err(StoreError::Invalid("artifact commit set is invalid".into()));
        }
        let mut artifact_ids = BTreeSet::new();
        let mut expected_refs = Vec::with_capacity(commits.len());
        let mut source_message_id = None;
        for commit in commits {
            commit
                .validate()
                .map_err(|error| StoreError::Invalid(error.to_string()))?;
            if commit.artifact.chat_session_id != chat.id {
                return Err(StoreError::Conflict("artifact Chat binding"));
            }
            if !artifact_ids.insert(commit.artifact.id.as_str()) {
                return Err(StoreError::Conflict("duplicate artifact commit"));
            }
            match source_message_id {
                None => source_message_id = Some(commit.revision.source_message_id.as_str()),
                Some(existing) if existing != commit.revision.source_message_id => {
                    return Err(StoreError::Conflict("artifact source message"));
                }
                Some(_) => {}
            }
            expected_refs.push(commit.revision.artifact_ref(commit.artifact.title.clone()));
        }
        let message = chat
            .messages
            .iter()
            .find(|message| message.id == source_message_id.unwrap_or_default())
            .ok_or(StoreError::Conflict("artifact source message"))?;
        if message.status != crate::domain::ChatMessageStatus::Complete
            && commits.iter().any(|c| {
                !matches!(
                    c.revision.payload,
                    crate::chat::artifacts::ChatArtifactPayload::Markdown { draft: true, .. }
                )
            })
        {
            return Err(StoreError::Conflict("interrupted artifact must be a draft"));
        }
        if message.artifact_refs != expected_refs {
            return Err(StoreError::Conflict("artifact message reference"));
        }

        let stored_chat = load_json_by_id::<ChatSession>(transaction, "chat_sessions", &chat.id)?
            .ok_or(StoreError::Conflict("chat session is missing"))?;
        if stored_chat != *expected
            || expected.id != chat.id
            || expected.loupist_id != chat.loupist_id
            || expected.pi_session_id != chat.pi_session_id
            || expected.created_at_ms != chat.created_at_ms
            || chat.updated_at_ms < expected.updated_at_ms
            || chat.messages.len() != expected.messages.len().saturating_add(1)
        {
            return Err(StoreError::Conflict("artifact Chat update"));
        }

        pending_save::guard_replacement(transaction, "main.chat_sessions", chat)?;
        for commit in commits {
            artifact_history::retain_current(transaction, &commit.artifact.id)?;
            persist_artifact_commit(transaction, chat.id.as_str(), commit)?;
            artifact_history::retain_commit(transaction, chat, commit)?;
        }
        Self::update_chat_row(transaction, "main.chat_sessions", expected, chat)
    }
}

impl SqliteStore {
    pub fn create_deletion_journal(&self, journal: &DeletionJournal) -> StoreResult<()> {
        journal
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let data = to_json(journal)?;
        let connection = self.lock()?;
        let changed = connection.execute(
            "INSERT INTO deletion_journals (id, loupist_id, target_id, updated_at_ms, data_json) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING",
            params![journal.id, journal.loupist_id, journal.target_id, journal.updated_at_ms, data],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("deletion journal creation"));
        }
        Ok(())
    }

    pub fn replace_deletion_journal(
        &self,
        expected: &DeletionJournal,
        journal: &DeletionJournal,
    ) -> StoreResult<()> {
        expected
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        journal
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        if expected.id != journal.id
            || expected.loupist_id != journal.loupist_id
            || expected.target_id != journal.target_id
            || journal.updated_at_ms < expected.updated_at_ms
        {
            return Err(StoreError::Invalid(
                "deletion journal replacement identity is invalid".into(),
            ));
        }
        let expected_json = to_json(expected)?;
        let data = to_json(journal)?;
        let connection = self.lock()?;
        let changed = connection.execute(
            "UPDATE deletion_journals SET updated_at_ms = ?2, data_json = ?3 WHERE id = ?1 AND loupist_id = ?4 AND target_id = ?5 AND data_json = ?6",
            params![journal.id, journal.updated_at_ms, data, journal.loupist_id, journal.target_id, expected_json],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("deletion journal changed"));
        }
        Ok(())
    }

    pub fn list_deletion_journals(&self) -> StoreResult<Vec<DeletionJournalRecord>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT id, loupist_id, data_json FROM deletion_journals ORDER BY updated_at_ms ASC, id ASC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (id, loupist_id, data) = row?;
            Ok(match from_json::<DeletionJournal>(&data) {
                Ok(journal) if journal.validate().is_ok() => DeletionJournalRecord::Valid(journal),
                Ok(_) => DeletionJournalRecord::Invalid {
                    id,
                    loupist_id,
                    reason: "deletion journal failed domain validation".into(),
                },
                Err(_) => DeletionJournalRecord::Invalid {
                    id,
                    loupist_id,
                    reason: "deletion journal JSON is invalid".into(),
                },
            })
        })
        .collect()
    }

    pub fn delete_deletion_journal(&self, expected: &DeletionJournal) -> StoreResult<()> {
        expected
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let expected_json = to_json(expected)?;
        let connection = self.lock()?;
        let changed = connection.execute(
            "DELETE FROM deletion_journals WHERE id = ?1 AND data_json = ?2",
            params![expected.id, expected_json],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("deletion journal changed"));
        }
        Ok(())
    }

    pub(crate) fn observe_default_model(
        &self,
        loupist: &str,
        selection: &crate::providers::selection::ResolvedModelSelection,
    ) -> StoreResult<Option<crate::providers::selection::DefaultModelChange>> {
        use crate::providers::selection::{DefaultModelChange, ObservedDefault};
        let key = format!("default_model:{loupist}");
        let connection = self.lock()?;
        if !selection.is_default {
            connection.execute("DELETE FROM app_settings WHERE id = ?1", [&key])?;
            return Ok(None);
        }
        let current = selection.model.clone();
        let previous: Option<ObservedDefault> = load_json_by_id(&connection, "app_settings", &key)?;
        if let Some(prior) = &previous {
            if prior.model.as_ref().map(|m| &m.id) == current.as_ref().map(|m| &m.id) {
                return Ok(prior.pending.clone());
            }
        }
        let pending = previous.and_then(|prior| {
            let previous = prior.pending.map_or(prior.model, |change| change.previous);
            (previous.as_ref().map(|m| &m.id) != current.as_ref().map(|m| &m.id)).then(|| {
                DefaultModelChange {
                    id: uuid::Uuid::new_v4().to_string(),
                    previous,
                    current: current.clone(),
                }
            })
        });
        put_app_setting(
            &connection,
            &key,
            &to_json(&ObservedDefault {
                model: current,
                pending: pending.clone(),
            })?,
        )?;
        Ok(pending)
    }

    pub fn save_model_catalog(&self, catalog: &ModelCatalog) -> StoreResult<()> {
        catalog
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let connection = self.lock()?;
        put_app_setting(&connection, "model", &to_json(catalog)?)
    }

    pub fn get_model_catalog(&self) -> StoreResult<Option<ModelCatalog>> {
        let connection = self.lock()?;
        load_json_by_id(&connection, "app_settings", "model")
    }

    pub(crate) fn model_discovery_versions(
        &self,
    ) -> StoreResult<std::collections::BTreeMap<String, String>> {
        let connection = self.lock()?;
        Ok(
            load_json_by_id(&connection, "app_settings", "model_discovery_versions")?
                .unwrap_or_default(),
        )
    }

    pub(crate) fn record_model_discovery_version(
        &self,
        provider: &str,
        version: &str,
    ) -> StoreResult<()> {
        let connection = self.lock()?;
        let mut versions: std::collections::BTreeMap<String, String> =
            load_json_by_id(&connection, "app_settings", "model_discovery_versions")?
                .unwrap_or_default();
        versions.insert(provider.to_owned(), version.to_owned());
        put_app_setting(
            &connection,
            "model_discovery_versions",
            &to_json(&versions)?,
        )
    }

    pub fn save_update_schedule(&self, schedule: &PersistedUpdateSchedule) -> StoreResult<()> {
        schedule.validate()?;
        let connection = self.lock()?;
        put_app_setting(&connection, "update", &to_json(schedule)?)
    }

    pub fn get_update_schedule(&self) -> StoreResult<Option<PersistedUpdateSchedule>> {
        let connection = self.lock()?;
        let schedule: Option<PersistedUpdateSchedule> =
            load_json_by_id(&connection, "app_settings", "update")?;
        if let Some(schedule) = &schedule {
            schedule.validate()?;
        }
        Ok(schedule)
    }

    #[cfg(test)]
    pub fn create_loupist(&self, profile: &LoupistProfile) -> StoreResult<()> {
        let bindings =
            crate::domain::default_loupist_capability_bindings(&profile.id, profile.created_at_ms);
        self.create_loupist_with_bindings(profile, &bindings)
    }

    pub(crate) fn create_loupist_with_bindings(
        &self,
        profile: &LoupistProfile,
        bindings: &[LoupistCapabilityBinding],
    ) -> StoreResult<()> {
        profile
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        if self.folder_catalog {
            return self.create_folder_loupist(profile, bindings);
        }
        let mut connection = self.lock()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if transaction
            .query_row(
                "SELECT 1 FROM loupist_profiles WHERE id = ?1 LIMIT 1",
                [&profile.id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .is_some()
        {
            return Err(StoreError::Conflict("Loupist already exists"));
        }
        insert_loupist_profile(&transaction, profile)?;
        for binding in bindings {
            binding
                .validate()
                .map_err(|error| StoreError::Invalid(error.to_string()))?;
            if binding.loupist_id != profile.id {
                return Err(StoreError::Invalid(
                    "binding belongs to another Loupist".into(),
                ));
            }
            transaction.execute(
                "INSERT INTO loupist_capability_bindings (loupist_id, entry_id, updated_at_ms, data_json) VALUES (?1, ?2, ?3, ?4)",
                params![
                    binding.loupist_id,
                    binding.entry_id,
                    binding.updated_at_ms,
                    to_json(binding)?
                ],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    #[cfg(test)]
    pub fn save_loupist(&self, profile: &LoupistProfile) -> StoreResult<()> {
        profile
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let mut connection = self.lock_loupist(&profile.id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        load_json_by_id::<LoupistProfile>(&transaction, "loupist_profiles", &profile.id)?
            .ok_or(StoreError::Conflict("Loupist is missing"))?;
        let data = to_json(profile)?;
        let (root_device, root_inode) = root_identity_columns(profile);
        let changed = map_loupist_profile_write(transaction.execute(
            r#"
            UPDATE loupist_profiles
            SET updated_at_ms = ?2,
                root_device = ?3,
                root_inode = ?4,
                data_json = ?5,
                workspace_root = ?6
            WHERE id = ?1 AND updated_at_ms <= ?2
            "#,
            params![
                profile.id,
                profile.updated_at_ms,
                root_device,
                root_inode,
                data,
                profile.workspace_root
            ],
        ))?;
        if changed != 1 {
            return Err(StoreError::Conflict("loupist profile update"));
        }
        transaction.commit()?;
        self.refresh_folder_registration(profile)?;
        Ok(())
    }

    pub fn reconnect_loupist_workspace(
        &self,
        expected: &LoupistProfile,
        updated: &LoupistProfile,
    ) -> StoreResult<()> {
        self.rebind_folder(expected, updated)
    }

    pub fn set_loupist_last_model_profile(
        &self,
        id: &str,
        model_profile_id: &str,
        updated_at_ms: i64,
    ) -> StoreResult<LoupistProfile> {
        self.update_loupist_fields(id, updated_at_ms, |profile| {
            profile.last_model_profile_id = Some(model_profile_id.to_owned());
        })
    }

    pub fn update_loupist_profile(
        &self,
        id: &str,
        edit: LoupistProfileEdit<'_>,
        updated_at_ms: i64,
    ) -> StoreResult<LoupistProfile> {
        self.update_loupist_fields(id, updated_at_ms, |profile| {
            if let Some(value) = edit.name {
                profile.name = value.to_owned();
            }
            if let Some(value) = edit.focus {
                profile.focus = value.to_owned();
            }
            if let Some(value) = edit.instructions {
                profile.instructions = value.to_owned();
            }
            if let Some(value) = edit.avatar {
                profile.avatar = value.to_owned();
            }
            if let Some(value) = edit.tone {
                profile.tone = value;
            }
        })
    }

    pub fn delete_loupist(&self, expected: &LoupistProfile) -> StoreResult<()> {
        expected
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        if self.folder_catalog {
            return self.unregister_folder(expected);
        }
        let id = &expected.id;
        let expected_json = to_json(expected)?;
        let mut connection = self.lock()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = transaction
            .query_row(
                "SELECT data_json FROM loupist_profiles WHERE id = ?1 LIMIT 1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if current.as_deref() != Some(expected_json.as_str()) {
            return Err(StoreError::Conflict("Loupist changed before deletion"));
        }

        transaction.execute(
            "DELETE FROM app_settings WHERE id = ?1",
            [format!("default_model:{id}")],
        )?;
        crate::scheduled_tasks::store::erase_loupist_in(&transaction, id)?;
        transaction.execute(
            "DELETE FROM chart_artifact_datasets WHERE artifact_id IN (SELECT id FROM chat_artifacts WHERE chat_session_id IN (SELECT id FROM chat_sessions WHERE loupist_id = ?1))",
            [id],
        )?;
        transaction.execute(
            "DELETE FROM chat_artifacts WHERE chat_session_id IN (SELECT id FROM chat_sessions WHERE loupist_id = ?1)",
            [id],
        )?;
        transaction.execute("DELETE FROM chat_sessions WHERE loupist_id = ?1", [id])?;
        transaction.execute(
            "DELETE FROM loupist_capability_bindings WHERE loupist_id = ?1",
            [id],
        )?;
        let changed = transaction.execute(
            "DELETE FROM loupist_profiles WHERE id = ?1 AND data_json = ?2",
            params![id, expected_json],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("Loupist deletion"));
        }
        crate::knowledge::erase_loupist_private(&transaction, id)
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        model_usage::clear_loupist(&transaction, id)?;
        transaction.commit()?;
        drop(connection);
        pending_save::reconcile(self, id, crate::commands::now_ms())
    }

    pub fn get_loupist(&self, id: &str) -> StoreResult<Option<LoupistProfile>> {
        let profile = self.get_loupist_recorded(id)?;
        Ok(profile.map(|profile| self.recover_remounted_profile(profile)))
    }

    /// Read the saved binding without remount recovery, for manual reconnect's
    /// comparison against the authority that was stored before user intent.
    pub(crate) fn get_loupist_recorded(&self, id: &str) -> StoreResult<Option<LoupistProfile>> {
        let connection = self.lock()?;
        load_json_by_id(&connection, "loupist_profiles", id)
    }

    pub fn list_loupists(&self) -> StoreResult<Vec<LoupistProfile>> {
        let profiles = self.list_loupists_recorded()?;
        Ok(profiles
            .into_iter()
            .map(|profile| self.recover_remounted_profile(profile))
            .collect())
    }

    fn list_loupists_recorded(&self) -> StoreResult<Vec<LoupistProfile>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT data_json FROM main.loupist_profiles ORDER BY updated_at_ms DESC, id ASC",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.map(|row| from_json(&row?)).collect()
    }

    pub fn save_loupist_capability(&self, binding: &LoupistCapabilityBinding) -> StoreResult<()> {
        binding
            .validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        if self.get_loupist(&binding.loupist_id)?.is_none() {
            return Err(StoreError::Conflict("Loupist is missing"));
        }
        let changed = self.lock_loupist(&binding.loupist_id)?.execute(
            r#"
            INSERT INTO loupist_capability_bindings (loupist_id, entry_id, updated_at_ms, data_json)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(loupist_id, entry_id) DO UPDATE SET
                updated_at_ms = excluded.updated_at_ms,
                data_json = excluded.data_json
            WHERE excluded.updated_at_ms >= loupist_capability_bindings.updated_at_ms
            "#,
            params![
                binding.loupist_id,
                binding.entry_id,
                binding.updated_at_ms,
                to_json(binding)?
            ],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("Loupist capability update"));
        }
        Ok(())
    }

    /// Removes a saved binding, as in a profile from before the entry existed.
    #[cfg(test)]
    pub(crate) fn forget_loupist_capability(
        &self,
        loupist_id: &str,
        entry_id: &str,
    ) -> StoreResult<()> {
        self.lock_loupist(loupist_id)?.execute(
            "DELETE FROM loupist_capability_bindings WHERE loupist_id = ?1 AND entry_id = ?2",
            params![loupist_id, entry_id],
        )?;
        Ok(())
    }

    pub fn get_loupist_capability(
        &self,
        loupist_id: &str,
        entry_id: &str,
    ) -> StoreResult<Option<LoupistCapabilityBinding>> {
        let connection = self.lock_loupist_read(loupist_id)?;
        connection
            .query_row(
                "SELECT data_json FROM loupist_capability_bindings WHERE loupist_id = ?1 AND entry_id = ?2",
                params![loupist_id, entry_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|value| from_json(&value))
            .transpose()
    }

    pub fn list_loupist_capabilities(
        &self,
        loupist_id: &str,
    ) -> StoreResult<Vec<LoupistCapabilityBinding>> {
        let connection = self.lock_loupist_read(loupist_id)?;
        let mut statement = connection.prepare(
            "SELECT data_json FROM loupist_capability_bindings WHERE loupist_id = ?1 ORDER BY entry_id ASC",
        )?;
        let rows = statement.query_map([loupist_id], |row| row.get::<_, String>(0))?;
        rows.map(|row| from_json(&row?)).collect()
    }

    pub fn create_chat(&self, chat: &ChatSession) -> StoreResult<()> {
        chat.validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let data = to_json(chat)?;
        self.lock_loupist(&chat.loupist_id)?.execute(
            "INSERT INTO chat_sessions (id, loupist_id, updated_at_ms, data_json) VALUES (?1, ?2, ?3, ?4)",
            params![chat.id, chat.loupist_id, chat.updated_at_ms, data],
        )?;
        Ok(())
    }

    pub fn replace_chat(&self, expected: &ChatSession, chat: &ChatSession) -> StoreResult<()> {
        self.replace_chat_with(expected, chat, |_| Ok(()))
    }

    pub fn delete_chat(&self, expected: &ChatSession) -> StoreResult<()> {
        // A legacy row can be removed when its owner and stored bytes match.
        let id = &expected.id;
        let loupist_id = &expected.loupist_id;
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::scheduled_tasks::store::forget_chat_in(&transaction, loupist_id, id)?;
        transaction.execute(
            "DELETE FROM datasets WHERE loupist_id = ?1
             AND CASE WHEN json_valid(metadata_json) THEN
                 json_extract(metadata_json, '$.origin') = 'python_replay'
                 AND json_extract(metadata_json, '$.chat_id') = ?2
             ELSE 0 END",
            params![loupist_id, id],
        )?;
        transaction.execute(
            r#"
            DELETE FROM chart_artifact_datasets
            WHERE artifact_id IN (
                SELECT artifact.id
                FROM chat_artifacts AS artifact
                JOIN chat_sessions AS chat ON chat.id = artifact.chat_session_id
                WHERE chat.id = ?1 AND chat.loupist_id = ?2
            )
            "#,
            params![id, loupist_id],
        )?;
        transaction.execute(
            r#"
            DELETE FROM chat_artifacts
            WHERE chat_session_id IN (
                SELECT id FROM chat_sessions WHERE id = ?1 AND loupist_id = ?2
            )
            "#,
            params![id, loupist_id],
        )?;
        let deleted = transaction.execute(
            "DELETE FROM chat_sessions WHERE id = ?1 AND loupist_id = ?2 AND data_json = ?3",
            params![id, loupist_id, to_json(expected)?],
        )?;
        if deleted != 1 {
            return Err(StoreError::Conflict("Chat changed before deletion"));
        }
        pending_save::retire_chat(&transaction, loupist_id, id)?;
        crate::knowledge::note_chat_deleted_in(&transaction, loupist_id, id)
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        transaction.commit()?;
        drop(connection);
        pending_save::reconcile(self, loupist_id, crate::commands::now_ms())
    }

    pub fn get_chat(&self, id: &str) -> StoreResult<Option<ChatSession>> {
        let connection = self.lock_record("chat_sessions", id, true)?;
        load_json_by_id(&connection, "chat_sessions", id)
    }

    pub(crate) fn get_chat_in_loupist(
        &self,
        loupist_id: &str,
        chat_id: &str,
    ) -> StoreResult<Option<ChatSession>> {
        let connection = self.lock_loupist_read(loupist_id)?;
        let chat = load_json_by_id::<ChatSession>(&connection, "chat_sessions", chat_id)?;
        Ok(chat.filter(|chat| chat.loupist_id == loupist_id))
    }

    pub fn list_chats_for_loupist(&self, loupist_id: &str) -> StoreResult<Vec<ChatSession>> {
        let connection = self.lock_loupist_read(loupist_id)?;
        let mut statement = connection.prepare(
            "SELECT data_json FROM chat_sessions WHERE loupist_id = ?1 ORDER BY updated_at_ms DESC, id ASC",
        )?;
        let rows = statement.query_map([loupist_id], |row| row.get::<_, String>(0))?;
        let mut chats = Vec::new();
        for row in rows {
            // One unreadable Chat must not hide the others; it stays stored as it is.
            match from_json::<ChatSession>(&row?) {
                Ok(chat) => chats.push(chat),
                Err(_) => eprintln!("Loupist skipped a Chat it could not read"),
            }
        }
        Ok(chats)
    }

    /// Retained refusal occurrences keep the assistant message's clock and ID
    /// across unrelated replies and chat renames.
    pub fn recent_tool_refusals(
        &self,
        loupist_id: &str,
        since_ms: i64,
    ) -> StoreResult<Vec<(String, String, i64, String)>> {
        let connection = self.lock_loupist_read(loupist_id)?;
        let mut statement = connection.prepare(
            "SELECT chat.id, json_extract(msg.value,'$.id'), json_extract(msg.value,'$.createdAtMs'),
                    json_extract(msg.value,'$.toolRefusals')
             FROM chat_sessions AS chat, json_each(chat.data_json,'$.messages') AS msg
             WHERE chat.loupist_id=?1 AND chat.updated_at_ms>=?2
               AND json_extract(msg.value,'$.role')='assistant'
               AND json_extract(msg.value,'$.createdAtMs')>?2
               AND json_array_length(msg.value,'$.toolRefusals')>0
             ORDER BY json_extract(msg.value,'$.createdAtMs') DESC, chat.id, msg.key"
        )?;
        let rows = statement.query_map(rusqlite::params![loupist_id, since_ms], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        rows.collect::<Result<_, _>>().map_err(Into::into)
    }

    pub fn get_chat_artifact(&self, id: &str) -> StoreResult<Option<ChatArtifact>> {
        let connection = self.lock_record("chat_artifacts", id, true)?;
        load_json_by_id(&connection, "chat_artifacts", id)
    }

    pub fn list_chat_artifacts(&self, chat_session_id: &str) -> StoreResult<Vec<ChatArtifact>> {
        let connection = self.lock_record("chat_sessions", chat_session_id, true)?;
        let mut statement = connection.prepare(
            "SELECT data_json FROM chat_artifacts WHERE chat_session_id = ?1 ORDER BY updated_at_ms DESC, id ASC",
        )?;
        let rows = statement.query_map([chat_session_id], |row| row.get::<_, String>(0))?;
        rows.map(|row| from_json(&row?)).collect()
    }

    /// The Loupist's charts and documents across its chats, newest first: `(artifact, chat title)`.
    pub fn list_loupist_artifacts(
        &self,
        loupist_id: &str,
        limit: usize,
    ) -> StoreResult<Vec<(ChatArtifact, String)>> {
        let connection = self.lock_loupist_read(loupist_id)?;
        let mut statement = connection.prepare(
            "SELECT a.data_json, json_extract(c.data_json, '$.title')
             FROM chat_artifacts a JOIN chat_sessions c ON c.id = a.chat_session_id
             WHERE c.loupist_id = ?1
             ORDER BY a.updated_at_ms DESC, a.id ASC LIMIT ?2",
        )?;
        let rows = statement.query_map(rusqlite::params![loupist_id, limit as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?.unwrap_or_default(),
            ))
        })?;
        rows.map(|row| {
            let (artifact, title) = row?;
            Ok((from_json(&artifact)?, title))
        })
        .collect()
    }
}

fn persist_artifact_commit(
    transaction: &rusqlite::Transaction<'_>,
    chat_id: &str,
    commit: &ArtifactCommit,
) -> StoreResult<()> {
    let stored_artifact =
        load_json_by_id::<ChatArtifact>(transaction, "chat_artifacts", &commit.artifact.id)?;
    match stored_artifact {
        None => {
            if commit.artifact.current_revision != 1
                || commit.revision.revision != 1
                || commit.artifact.created_at_ms != commit.artifact.updated_at_ms
            {
                return Err(StoreError::Conflict("artifact initial revision"));
            }
            transaction.execute(
                "INSERT INTO chat_artifacts (id, chat_session_id, kind, title, current_revision, created_at_ms, updated_at_ms, data_json, current_content_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    commit.artifact.id,
                    commit.artifact.chat_session_id,
                    commit.artifact.kind.as_str(),
                    commit.artifact.title,
                    commit.artifact.current_revision,
                    commit.artifact.created_at_ms,
                    commit.artifact.updated_at_ms,
                    to_json(&commit.artifact)?,
                    to_json(&commit.revision)?
                ],
            )?;
        }
        Some(previous) => {
            if previous.chat_session_id != chat_id
                || previous.kind != commit.artifact.kind
                || previous.created_at_ms != commit.artifact.created_at_ms
                || previous.current_revision.checked_add(1)
                    != Some(commit.artifact.current_revision)
                || commit.artifact.updated_at_ms < previous.updated_at_ms
            {
                return Err(StoreError::Conflict("artifact revision sequence"));
            }
            let changed = transaction.execute(
                "UPDATE chat_artifacts SET title = ?2, current_revision = ?3, updated_at_ms = ?4, data_json = ?5, current_content_json = ?6 WHERE id = ?1 AND data_json = ?7",
                params![
                    commit.artifact.id,
                    commit.artifact.title,
                    commit.artifact.current_revision,
                    commit.artifact.updated_at_ms,
                    to_json(&commit.artifact)?,
                    to_json(&commit.revision)?,
                    to_json(&previous)?
                ],
            )?;
            if changed != 1 {
                return Err(StoreError::Conflict("artifact compare-and-swap"));
            }
        }
    }
    transaction.execute(
        "DELETE FROM chart_artifact_datasets WHERE artifact_id = ?1",
        [&commit.artifact.id],
    )?;
    for dataset in &commit.datasets {
        transaction.execute(
            "INSERT INTO chart_artifact_datasets (id, artifact_id, digest, data_json) VALUES (?1, ?2, ?3, ?4)",
            params![
                dataset.id,
                commit.revision.artifact_id,
                dataset.digest,
                to_json(dataset)?
            ],
        )?;
    }
    Ok(())
}

fn load_json_by_id<T: DeserializeOwned>(
    connection: &Connection,
    table: &'static str,
    id: &str,
) -> StoreResult<Option<T>> {
    let data = connection
        .query_row(
            &format!("SELECT data_json FROM {table} WHERE id = ?1"),
            params![id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    data.map(|data| from_json(&data)).transpose()
}

fn to_json<T: Serialize>(value: &T) -> StoreResult<String> {
    Ok(serde_json::to_string(value)?)
}

fn from_json<T: DeserializeOwned>(value: &str) -> StoreResult<T> {
    Ok(serde_json::from_str(value)?)
}

#[cfg(test)]
mod tests;
