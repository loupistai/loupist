//! Each Loupist owns a database and immutable bytes inside its selected folder.
//! The host database is only a registration catalog and shared preferences.
use super::{
    lock_store, map_loupist_profile_write, root_identity_columns, to_json, SqliteStore, StoreError,
    StoreResult,
};
use crate::{
    domain::{LoupistCapabilityBinding, LoupistProfile},
    fs::artifact_trust::{
        create_private_directory, ensure_private_directory, read_private_regular_file_bounded,
    },
    fs::loupist_root::{profile_workspace, BoundLoupistRoot},
    knowledge::world_evidence,
};
use rusqlite::{params, Connection};
use std::io::Write;
use std::{
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{Arc, MutexGuard},
};

mod slot;
pub(super) use slot::{checkpoint, set_journal, FolderRegistry};
use slot::{FolderRead, FolderSlot, FolderWriter};

pub(crate) enum StoreConnection<'a> {
    Global(
        MutexGuard<'a, Connection>,
        Option<super::pending_save::BlobGuard>,
    ),
    Folder(FolderWriter),
    Exclusive(&'a mut Connection),
    Reader(FolderRead),
}
impl StoreConnection<'_> {
    pub(crate) fn map_content_stamp(&self) -> Option<[u64; 4]> {
        match self {
            Self::Reader(reader) => reader.map_content_stamp(),
            _ => None,
        }
    }

    pub(super) fn pending_root(&self, store: &SqliteStore) -> Option<BoundLoupistRoot> {
        match self {
            Self::Folder(writer) => Some(writer.root.clone()),
            Self::Reader(_) | Self::Exclusive(_) => None,
            Self::Global(_, _) => store.database_root.clone(),
        }
    }
}

impl Deref for StoreConnection<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        match self {
            Self::Global(c, _protocol) => c,
            Self::Folder(c) => c,
            Self::Exclusive(c) => c,
            Self::Reader(c) => c,
        }
    }
}
impl DerefMut for StoreConnection<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        match self {
            Self::Global(c, _protocol) => c,
            Self::Folder(c) => c,
            Self::Exclusive(c) => c,
            Self::Reader(c) => c,
        }
    }
}
impl Drop for StoreConnection<'_> {
    fn drop(&mut self) {
        crate::knowledge::world_store::known::finish_checkout(self);
        if matches!(self, Self::Global(..) | Self::Exclusive(_))
            && super::CHAT_SAVE_DEADLINE.get().is_some()
        {
            let _ = self.busy_timeout(std::time::Duration::from_secs(5));
        }
        if !matches!(self, Self::Reader(_)) {
            world_evidence::finish_publications(self);
            super::world_settings::finish_writer(self);
        }
    }
}
fn invalid(error: impl std::fmt::Display) -> StoreError {
    StoreError::Invalid(error.to_string())
}

/// SQLite NOFOLLOW rejects a symlink anywhere in the spelling of its path.
/// Resolve platform aliases (such as macOS /var) on the admitted workspace
/// only. The data directory and database leaf retain their own no-follow checks.
pub(super) fn data_directory(workspace: &BoundLoupistRoot) -> StoreResult<PathBuf> {
    let canonical = workspace.path().canonicalize().map_err(invalid)?;
    if canonical != workspace.path()
        && BoundLoupistRoot::open_unbound(canonical.clone())
            .map_err(invalid)?
            .identity()
            != workspace.identity()
    {
        return Err(StoreError::Conflict(
            "Loupist workspace changed during admission",
        ));
    }
    Ok(canonical.join(".loupist"))
}

/// Folder admission keeps "made by an earlier or newer build" typed for the
/// renderer.
fn validate_folder(directory: &Path) -> StoreResult<()> {
    crate::knowledge::validate_folder(directory).map_err(|error| match error {
        crate::knowledge::KnowledgeError::EarlierVersion => StoreError::EarlierVersion,
        crate::knowledge::KnowledgeError::NewerVersion => StoreError::NewerVersion,
        other => invalid(other),
    })
}

/// The directory used for SQLite and staging must actually be a child of the
/// pinned workspace; resolving the same pathname twice cannot establish this.
fn bound_data_root(workspace: &BoundLoupistRoot) -> StoreResult<BoundLoupistRoot> {
    let path = data_directory(workspace)?;
    let root = BoundLoupistRoot::open_unbound(path).map_err(invalid)?;
    #[cfg(unix)]
    {
        use rustix::fs::{openat, Mode, OFlags};
        let held = openat(
            workspace,
            ".loupist",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(invalid)?;
        if Some(crate::fs::filesystem_identity::of_file(&held).map_err(invalid)?) != root.identity()
        {
            return Err(StoreError::Conflict(
                "Loupist data folder changed during admission",
            ));
        }
    }
    Ok(root)
}

impl SqliteStore {
    pub(crate) fn open_catalog(path: impl AsRef<Path>) -> StoreResult<Self> {
        let mut store = Self::open(path)?;
        store.folder_catalog = true;
        super::chat_recovery::recover_bot_inbox(&mut *store.lock()?)?;
        Ok(store)
    }
    pub(crate) fn is_folder_catalog(&self) -> bool {
        self.folder_catalog
    }
    pub(crate) fn loupist_data_dir(&self, loupist_id: &str) -> StoreResult<PathBuf> {
        if !self.folder_catalog {
            return self
                .database_path()
                .and_then(Path::parent)
                .map(Path::to_path_buf)
                .ok_or(StoreError::Conflict(
                    "an in-memory store has no data folder",
                ));
        }
        let profile = self
            .get_loupist(loupist_id)?
            .ok_or(StoreError::Conflict("Loupist is missing"))?;
        let root = profile_workspace(&profile).map_err(invalid)?;
        data_directory(&root)
    }
    pub(super) fn bind_gate(&self, owner: &str) -> StoreResult<Arc<std::sync::Mutex<()>>> {
        Ok(lock_store(&self.bind_gates)?
            .entry(owner.to_owned())
            .or_default()
            .clone())
    }

    pub(crate) fn folder_generation(&self, owner: &str) -> u64 {
        if !self.folder_catalog
            || !self
                .folder_shutdown
                .try_read_recursive()
                .is_some_and(|guard| !*guard)
        {
            return 0;
        }
        self.folders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(owner)
            .map_or(0, |slot| slot.generation)
    }

    pub(crate) fn is_current_folder(&self, owner: &str, expected: u64) -> bool {
        if !self.folder_catalog {
            return expected == 0;
        }
        if !self.folder_shutdown.try_read().is_some_and(|guard| !*guard) {
            return false;
        }
        let slot = self
            .folders
            .lock()
            .ok()
            .and_then(|slots| slots.get(owner).cloned());
        slot.is_some_and(|slot| slot.generation == expected && slot.current())
    }

    pub(crate) fn close_folders(&self) -> StoreResult<()> {
        *self.folder_shutdown.write() = true;
        self.folders.close_all()?;
        if self
            .catalog_cleanup
            .load(std::sync::atomic::Ordering::Acquire)
        {
            drop(self.lock()?);
        }
        crate::knowledge::world_store::clear_memo();
        self.world_settings.clear();
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn folders_closed(&self) -> bool {
        *self.folder_shutdown.read()
    }

    fn folder_slot(&self, owner: &str) -> StoreResult<Arc<FolderSlot>> {
        self.bind_folder_slot(owner, true)
    }

    fn bind_folder_slot(&self, owner: &str, recover_first: bool) -> StoreResult<Arc<FolderSlot>> {
        let admitted = self
            .get_loupist(owner)?
            .ok_or(StoreError::Conflict("Loupist is missing"))?;
        #[cfg(test)]
        AFTER_FOLDER_ADMISSION.with(|hook| {
            if let Some(hook) = hook.take() {
                hook();
            }
        });
        let _admission = self.folder_admission()?;
        let gate = self.bind_gate(owner)?;
        let _gate = lock_store(&gate)?;
        let active = self
            .get_loupist_recorded(owner)?
            .ok_or(StoreError::Conflict("Loupist is missing"))?;
        if active.workspace_root != admitted.workspace_root
            || active.root_filesystem_identity != admitted.root_filesystem_identity
        {
            return Err(StoreError::Conflict("Loupist folder binding changed"));
        }
        let workspace = profile_workspace(&active).map_err(invalid)?;
        if let Some(slot) = lock_store(&self.folders)?.get(owner).cloned() {
            if !slot.bound_to(&workspace) {
                return Err(StoreError::Conflict("Loupist folder binding changed"));
            }
            return Ok(slot);
        }
        let dir = data_directory(&workspace)?;
        let root = bound_data_root(&workspace)?;
        let lock = crate::app::AppInstanceLock::acquire(&dir).map_err(invalid)?;
        let database = dir.join("loupist.sqlite3");
        let pin = slot::DatabasePin::open(&database)?;
        let local = pin.open_folder(&root, Some(owner))?;
        let mut connection = local
            .connection
            .into_inner()
            .map_err(|_| StoreError::LockPoisoned)?;
        pin.verify(&root, &connection)?;
        {
            let mut catalog = self.lock()?;
            super::pending_save::bind(&mut connection, &catalog, &active)?;
            super::chat_recovery::stop_interrupted_turns(&mut connection, &mut catalog, owner)?;
        }
        let slot = FolderSlot::bind(workspace, root, pin, lock, connection)?;
        lock_store(&self.folders)?.insert(owner.to_owned(), slot.clone());
        Self::check_world_storage_at_first_bind(owner, &slot);
        drop(_gate);
        drop(_admission);
        if recover_first {
            super::pending_save::reconcile(self, owner, crate::commands::now_ms())?;
        }
        Ok(slot)
    }

    pub(super) fn folder_admission(&self) -> StoreResult<parking_lot::RwLockReadGuard<'_, bool>> {
        let guard = match super::CHAT_SAVE_DEADLINE.get() {
            Some(deadline) => self
                .folder_shutdown
                .try_read_until(deadline)
                .ok_or(StoreError::ChatSaveDeadline)?,
            None => self.folder_shutdown.read(),
        };
        if *guard {
            return Err(StoreError::Conflict("Loupist folders are closing"));
        }
        Ok(guard)
    }

    fn track_folder_writer(&self, db: &mut Connection) -> StoreResult<()> {
        self.world_settings.track_writer(db)?;
        crate::knowledge::world_store::known::track_checkout(db);
        world_evidence::track_publications(db);
        Ok(())
    }

    pub(crate) fn lock_loupist(&self, owner: &str) -> StoreResult<StoreConnection<'_>> {
        self.lock_bound_loupist(owner, true)
    }

    pub(super) fn lock_bound_loupist(
        &self,
        owner: &str,
        recover_first: bool,
    ) -> StoreResult<StoreConnection<'_>> {
        if !self.folder_catalog {
            return self.lock();
        }
        let slot = self.bind_folder_slot(owner, recover_first)?;
        let writer = slot.writer(false)?.expect("blocking writer checkout");
        let mut connection = StoreConnection::Folder(writer);
        self.track_folder_writer(&mut connection)?;
        Ok(connection)
    }

    pub(crate) fn try_lock_loupist(
        &self,
        owner: Option<&str>,
    ) -> StoreResult<Option<StoreConnection<'_>>> {
        let mut connection = if let Some(owner) = owner.filter(|_| self.folder_catalog) {
            let Some(writer) = self.folder_slot(owner)?.writer(true)? else {
                return Ok(None);
            };
            StoreConnection::Folder(writer)
        } else {
            let protocol = self.global_blob_guard()?;
            match self.connection.try_lock() {
                Ok(guard) => StoreConnection::Global(guard, protocol),
                Err(std::sync::TryLockError::WouldBlock) => return Ok(None),
                Err(std::sync::TryLockError::Poisoned(_)) => return Err(StoreError::LockPoisoned),
            }
        };
        self.track_folder_writer(&mut connection)?;
        Ok(Some(connection))
    }

    pub(crate) fn lock_loupist_read(&self, owner: &str) -> StoreResult<StoreConnection<'_>> {
        if !self.folder_catalog {
            return self.lock();
        }
        let connection = StoreConnection::Reader(self.folder_slot(owner)?.reader()?);
        crate::knowledge::world_store::known::track_checkout(&connection);
        Ok(connection)
    }

    fn check_world_storage_at_first_bind(owner: &str, slot: &Arc<FolderSlot>) {
        let slot = Arc::downgrade(slot);
        let owner = owner.to_owned();
        let run = move || {
            let with_writer = |body: &mut dyn FnMut(&Connection)| -> Option<()> {
                let slot = slot.upgrade()?;
                let writer = slot.writer(false).ok()??;
                body(&writer);
                Some(())
            };
            let mut worlds = Vec::new();
            with_writer(&mut |db| match world_evidence::heads(db, &owner) {
                Ok(heads) => worlds = heads,
                Err(_) => eprintln!("Loupist could not list Worlds for the storage start check"),
            });
            for world in worlds {
                if with_writer(&mut |db| {
                    if world_evidence::check_start(db, &world.record_id, &owner).is_err() {
                        eprintln!("Loupist could not run a World storage start check");
                    }
                })
                .is_none()
                {
                    break;
                }
            }
        };
        if std::thread::Builder::new()
            .name("world-storage-check".into())
            .spawn(run)
            .is_err()
        {
            eprintln!("Loupist could not start the World storage check");
        }
    }

    /// Folder map/lifetime before catalog, and both before the SQLite write
    /// transaction. No store getter may be called from the callback.
    pub(crate) fn with_save_catalog<T>(
        &self,
        owner: &str,
        body: impl FnOnce(&rusqlite::Transaction<'_>, &str) -> StoreResult<T>,
    ) -> StoreResult<T> {
        if !self.folder_catalog {
            let mut db = self.lock()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let value = body(&tx, "main")?;
            tx.commit()?;
            return Ok(value);
        }
        let slot = self.folder_slot(owner)?;
        slot.with_rollback(|db| {
            self.track_folder_writer(db)?;
            let catalog = self.lock()?;
            let catalog_path = self
                .database_path()
                .ok_or(StoreError::Conflict("catalog path unavailable"))?;
            let catalog_root = self
                .database_root
                .as_ref()
                .ok_or(StoreError::Conflict("catalog root unavailable"))?;
            let folder_path = slot.root.path().join("loupist.sqlite3");
            let folder_root = &slot.root;
            let mut uri = tauri::Url::from_file_path(catalog_path)
                .map_err(|_| invalid("invalid catalog path"))?;
            uri.set_query(Some("mode=rw"));
            let folder_identity = slot.pin.identity.clone();
            let catalog_identity = self.database_identity.clone();
            #[cfg(unix)]
            let open = |path: &Path| {
                use std::os::unix::fs::OpenOptionsExt;
                std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                    .open(path)
                    .map_err(invalid)
            };
            #[cfg(unix)]
            let (folder_file, catalog_file) = (open(&folder_path)?, open(catalog_path)?);
            let verify = |db: &Connection| -> StoreResult<()> {
                for root in [folder_root, catalog_root] {
                    if BoundLoupistRoot::open_unbound(root.path().to_owned())
                        .map_err(invalid)?
                        .identity()
                        != root.identity()
                    {
                        return Err(StoreError::Conflict("save database root changed"));
                    }
                }
                if database_identity(&folder_path)? != folder_identity
                    || database_identity(catalog_path)? != catalog_identity
                {
                    return Err(StoreError::Conflict("save database binding changed"));
                }
                #[cfg(unix)]
                {
                    super::root_identity::verify_database(db, c"main", &folder_file, &folder_path)?;
                    super::root_identity::verify_database(
                        db,
                        c"save_catalog",
                        &catalog_file,
                        catalog_path,
                    )?;
                    super::root_identity::verify_database(
                        &catalog,
                        c"main",
                        &catalog_file,
                        catalog_path,
                    )?;
                }
                let local = super::loupist_profile_in(db, owner)?;
                let registered: String = db.query_row(
                    "SELECT data_json FROM save_catalog.loupist_profiles WHERE id=?1",
                    [owner],
                    |r| r.get(0),
                )?;
                let active: LoupistProfile = super::from_json(&registered)?;
                if local.workspace_root != active.workspace_root
                    || local.root_filesystem_identity != active.root_filesystem_identity
                    || !slot.bound_to(&profile_workspace(&active).map_err(invalid)?)
                {
                    return Err(StoreError::Conflict("Loupist save registration changed"));
                }
                Ok(())
            };
            let old_catalog: String =
                catalog.pragma_query_value(None, "journal_mode", |r| r.get(0))?;
            let old_folder: String = db.pragma_query_value(None, "journal_mode", |r| r.get(0))?;
            let old_sync: i64 = db.pragma_query_value(None, "synchronous", |r| r.get(0))?;
            let result = (|| {
                let mode: String =
                    catalog
                        .pragma_update_and_check(None, "journal_mode", "DELETE", |r| r.get(0))?;
                if mode != "delete" {
                    return Err(StoreError::Conflict("catalog rollback journal unavailable"));
                }
                db.execute("ATTACH DATABASE ?1 AS save_catalog", [uri.as_str()])?;
                let result = (|| {
                    verify(db)?;
                    for alias in ["main", "save_catalog"] {
                        let mode: String = db.pragma_update_and_check(
                            Some(alias),
                            "journal_mode",
                            "DELETE",
                            |r| r.get(0),
                        )?;
                        if mode != "delete" {
                            return Err(StoreError::Conflict("save rollback journal unavailable"));
                        }
                        db.pragma_update(Some(alias), "synchronous", "FULL")?;
                    }
                    let tx =
                        db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                    let value = body(&tx, "save_catalog")?;
                    #[cfg(all(test, unix))]
                    super::root_identity::run_before_commit_hook();
                    verify(&tx)?;
                    tx.commit()?;
                    Ok(value)
                })();
                let detach = db.execute_batch("DETACH DATABASE save_catalog");
                let value = result?;
                detach?;
                Ok(value)
            })();
            let restore_folder = db.pragma_update(None, "journal_mode", old_folder);
            let restore_sync = db.pragma_update(None, "synchronous", old_sync);
            let restore_catalog = catalog.pragma_update(None, "journal_mode", old_catalog);
            let value = result?;
            restore_folder?;
            restore_sync?;
            restore_catalog?;
            Ok(value)
        })
    }

    pub(super) fn with_bot_inbox_chat<T>(
        &self,
        owner: &str,
        body: impl FnOnce(&rusqlite::Transaction<'_>, &'static str) -> StoreResult<T>,
    ) -> StoreResult<T> {
        if !self.folder_catalog {
            let mut db = self.lock()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let value = body(&tx, "main.chat_sessions")?;
            tx.commit()?;
            return Ok(value);
        }
        let slot = self.folder_slot(owner)?;
        slot.with_rollback(|_| {
            self.attached_identity(&slot.root, &slot.pin, |tx| {
                body(tx, "asset_folder.chat_sessions")
            })
        })
    }

    fn attached_identity<T>(
        &self,
        root: &BoundLoupistRoot,
        pin: &slot::DatabasePin,
        body: impl FnOnce(&rusqlite::Transaction<'_>) -> StoreResult<T>,
    ) -> StoreResult<T> {
        let mut catalog = self.lock()?;
        let database = root.path().join("loupist.sqlite3");
        let mut uri = tauri::Url::from_file_path(&database)
            .map_err(|_| StoreError::Conflict("Loupist folder database path is invalid"))?;
        uri.set_query(Some("mode=rw"));
        let verify = |conn: &Connection| pin.verify_schema(root, conn, c"asset_folder");
        // On every failure leave a retryable cleanup fence. lock() restores
        // the catalog before any subsequent operation uses the connection.
        self.catalog_cleanup
            .store(true, std::sync::atomic::Ordering::Release);
        let mut committed = false;
        let result: StoreResult<T> = (|| {
            checkpoint(&catalog)?;
            catalog.execute("ATTACH DATABASE ?1 AS asset_folder", [uri.as_str()])?;
            verify(&catalog)?;
            for schema in ["main", "asset_folder"] {
                let mode: String = catalog.pragma_update_and_check(
                    Some(schema),
                    "journal_mode",
                    "DELETE",
                    |r| r.get(0),
                )?;
                if mode != "delete" {
                    return Err(StoreError::Conflict(
                        "Attached writes require rollback journals",
                    ));
                }
            }
            catalog.execute_batch(
                "PRAGMA main.synchronous=FULL; PRAGMA asset_folder.synchronous=FULL;",
            )?;
            let tx = catalog.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let value = body(&tx)?;
            #[cfg(all(test, unix))]
            super::root_identity::run_before_commit_hook();
            verify(&tx)?;
            tx.commit()?;
            committed = true;
            #[cfg(test)]
            if let Some(hook) = AFTER_ATTACHED_COMMIT.take() {
                hook();
            }
            Ok(value)
        })();
        let restored = self.finish_catalog_cleanup(&catalog);
        if committed && (result.is_err() || restored.is_err()) {
            return Err(StoreError::Conflict(
                "Attached transaction committed; SQLite journal cleanup is pending",
            ));
        }
        let value = result?;
        restored?;
        Ok(value)
    }

    pub(super) fn finish_catalog_cleanup(&self, db: &Connection) -> StoreResult<()> {
        use std::sync::atomic::Ordering;
        if !self.catalog_cleanup.load(Ordering::Acquire) {
            return Ok(());
        }
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_database_list WHERE name='asset_folder')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch("DETACH DATABASE asset_folder")?;
        }
        set_journal(db, None, "wal")?;
        self.catalog_cleanup.store(false, Ordering::Release);
        Ok(())
    }

    pub(crate) fn lock_record(
        &self,
        table: &str,
        id: &str,
        read_only: bool,
    ) -> StoreResult<StoreConnection<'_>> {
        if !self.folder_catalog {
            return self.lock();
        }
        let opened: std::collections::BTreeSet<_> =
            lock_store(&self.folders)?.keys().cloned().collect();
        // Probe owners through short independent snapshots. A slow publication
        // in an unrelated folder cannot stall record lookup.
        let sql = format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1)");
        let find = |owner: &str| -> StoreResult<Option<StoreConnection<'_>>> {
            let reader = match self.lock_loupist_read(owner) {
                Ok(reader) => reader,
                Err(StoreError::ChatSaveDeadline) => return Err(StoreError::ChatSaveDeadline),
                Err(_) => return Ok(None),
            };
            if !reader
                .query_row(&sql, [id], |r| r.get::<_, bool>(0))
                .unwrap_or(false)
            {
                return Ok(None);
            }
            if read_only {
                return Ok(Some(reader));
            }
            let binding = self.folder_generation(owner);
            drop(reader);
            let writer = self.lock_loupist(owner)?;
            if self.folder_generation(owner) != binding {
                return Err(StoreError::Conflict("Loupist changed during record lookup"));
            }
            Ok(Some(writer))
        };
        for owner in &opened {
            if let Some(db) = find(owner)? {
                return Ok(db);
            }
        }
        for profile in self.list_loupists()? {
            if !opened.contains(&profile.id) {
                if let Some(db) = find(&profile.id)? {
                    return Ok(db);
                }
            }
        }
        self.lock()
    }
    /// Runs `body` on every bound Loupist database and stops at the first error
    /// it returns. Writes use this, so a caller can retry the whole pass.
    pub(crate) fn for_each_database<T>(
        &self,
        body: impl FnMut(&str, &mut Connection) -> StoreResult<T>,
    ) -> StoreResult<Vec<T>> {
        self.each_database(body, false, false)
    }

    /// Runs a read or scan on every bound Loupist database. One database that
    /// fails is logged and skipped, so the others still return their results
    /// (due scheduled tasks, queued jobs and other cross-Loupist listings).
    pub(crate) fn for_each_readable_database<T>(
        &self,
        body: impl FnMut(&str, &mut Connection) -> StoreResult<T>,
    ) -> StoreResult<Vec<T>> {
        self.each_database(body, true, true)
    }

    /// Recovery writes continue past one unavailable folder.
    pub(crate) fn for_each_available_writer<T>(
        &self,
        body: impl FnMut(&str, &mut Connection) -> StoreResult<T>,
    ) -> StoreResult<Vec<T>> {
        self.each_database(body, false, true)
    }

    pub(crate) fn for_each_admitted_reader<T>(
        &self,
        body: impl FnMut(&str, &mut Connection) -> StoreResult<T>,
    ) -> StoreResult<Vec<T>> {
        self.each_database(body, true, false)
    }

    fn each_database<T>(
        &self,
        mut body: impl FnMut(&str, &mut Connection) -> StoreResult<T>,
        read_only: bool,
        skip_failures: bool,
    ) -> StoreResult<Vec<T>> {
        if !self.folder_catalog {
            let mut connection = self.lock()?;
            return Ok(vec![body("", &mut connection)?]);
        }
        let mut result = Vec::new();
        for profile in self.list_loupists()? {
            // Missing folders stay in the catalog, but cannot run background work.
            if let Err(error) = profile_workspace(&profile) {
                if read_only
                    && !skip_failures
                    && lock_store(&self.folders)?.contains_key(&profile.id)
                {
                    return Err(invalid(error));
                }
                continue;
            }
            let checkout = if read_only {
                self.lock_loupist_read(&profile.id)
            } else {
                self.lock_loupist(&profile.id)
            };
            let mut connection = match checkout {
                Err(error) if read_only && !skip_failures => return Err(error),
                Ok(connection) => connection,
                Err(error) => {
                    eprintln!(
                        "Loupist skipped unavailable storage for {}: {error}",
                        profile.id
                    );
                    continue;
                }
            };
            match body(&profile.id, &mut connection) {
                Ok(value) => result.push(value),
                Err(error) if skip_failures => {
                    eprintln!(
                        "Loupist skipped storage for {} in a scan: {error}",
                        profile.id
                    );
                }
                Err(error) => return Err(error),
            }
        }
        Ok(result)
    }
    pub(super) fn create_folder_loupist(
        &self,
        profile: &LoupistProfile,
        bindings: &[LoupistCapabilityBinding],
    ) -> StoreResult<()> {
        let _admission = self.folder_admission()?;
        let gate = self.bind_gate(&profile.id)?;
        let _gate = lock_store(&gate)?;
        if self.registration_conflicts(profile, false)? {
            return Err(StoreError::Conflict(
                "this Loupist or folder is already registered",
            ));
        }
        let root = profile_workspace(profile).map_err(invalid)?;
        let dir = data_directory(&root)?;
        if dir.exists() {
            if !is_configuration_only(&dir)? {
                return Err(StoreError::Conflict(
                    "Folder already contains Loupist data; open it instead",
                ));
            }
            ensure_private_directory(&dir)?;
        } else {
            create_private_directory(&dir)?;
        }
        let _lock = crate::app::AppInstanceLock::acquire(&dir).map_err(invalid)?;
        write_project_gitignore(&dir)?;
        let database = dir.join("loupist.sqlite3");
        // Never initialize over a database that appeared after admission.
        let mut create = std::fs::OpenOptions::new();
        create.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            create.mode(0o600);
        }
        let created = create.open(&database).map_err(invalid)?;
        let data_root = bound_data_root(&root)?;
        let pin = slot::DatabasePin::open(&database)?;
        #[cfg(unix)]
        if pin.identity != Some(crate::fs::filesystem_identity::of_file(&created).map_err(invalid)?)
        {
            return Err(StoreError::Conflict(
                "New Loupist database changed during creation",
            ));
        }
        drop(created);
        let local = pin.open_folder(&data_root, None)?;
        local.create_loupist_with_bindings(profile, bindings)?;
        let mut catalog = self.lock()?;
        let transaction =
            catalog.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if registration_conflicts(&transaction, profile, false)? {
            return Err(StoreError::Conflict(
                "this Loupist or folder is already registered",
            ));
        }
        super::insert_loupist_profile(&transaction, profile)?;
        transaction.commit()?;
        Ok(())
    }

    fn registration_conflicts(
        &self,
        profile: &LoupistProfile,
        replace_id: bool,
    ) -> StoreResult<bool> {
        registration_conflicts(&*self.lock()?, profile, replace_id)
    }
    pub(crate) fn refresh_folder_registration(&self, profile: &LoupistProfile) -> StoreResult<()> {
        if !self.folder_catalog {
            return Ok(());
        }
        let connection = self.lock()?;
        let (device, inode) = root_identity_columns(profile);
        map_loupist_profile_write(connection.execute("INSERT INTO loupist_profiles(id,updated_at_ms,workspace_root,root_device,root_inode,data_json) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(id) DO UPDATE SET updated_at_ms=excluded.updated_at_ms,workspace_root=excluded.workspace_root,root_device=excluded.root_device,root_inode=excluded.root_inode,data_json=excluded.data_json", params![profile.id,profile.updated_at_ms,profile.workspace_root,device,inode,to_json(profile)?]))?;
        Ok(())
    }
    pub(super) fn unregister_folder(&self, expected: &LoupistProfile) -> StoreResult<()> {
        let lifetime = super::pending_save::lifetime(self, &expected.id)?;
        let _lifetime = lock_store(&lifetime)?;
        if self.get_loupist_recorded(&expected.id)?.as_ref() != Some(expected) {
            return Err(StoreError::Conflict("Loupist changed before removal"));
        }
        // A failed physical cleanup of an admitted folder blocks successful
        // removal. A missing, locked or incompatible database can only have
        // its catalog authority revoked.
        let root = if let Ok(db) = self.lock_bound_loupist(&expected.id, false) {
            db.pending_root(self)
        } else {
            // A prior bind may have installed the connection then discovered
            // a cleanup failure. Retry it instead of treating it as offline.
            let folders = lock_store(&self.folders)?;
            folders.get(&expected.id).and_then(|f| {
                BoundLoupistRoot::open_unbound(f.root.path().to_owned())
                    .ok()
                    .filter(|r| {
                        r.identity() == f.root.identity()
                            && database_identity(&r.path().join("loupist.sqlite3"))
                                .ok()
                                .as_ref()
                                == Some(&f.pin.identity)
                    })
            })
        };
        let gate = root
            .as_ref()
            .map(super::pending_save::removal_root_lock)
            .transpose()?;
        let _root_guard = gate.as_ref().map(|g| lock_store(g)).transpose()?;
        if let Some(root) = root.as_ref() {
            super::pending_save::retire_for_removal(self, root, &expected.id)?;
        }
        #[cfg(unix)]
        let attempts = self.remount_attempts.for_profile(&expected.id)?;
        #[cfg(unix)]
        let mut failures = lock_store(&attempts)?;
        let _admission = self.folder_admission()?;
        let gate = self.bind_gate(&expected.id)?;
        let _gate = lock_store(&gate)?;
        if self.get_loupist_recorded(&expected.id)?.as_ref() != Some(expected) {
            return Err(StoreError::Conflict("Loupist changed before removal"));
        }
        let _folder_lock = match self.retire_folder(&expected.id, None)? {
            Some(lock) => Some(lock),
            None => Self::close_crash_wal(expected)?,
        };
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        super::pending_save::revoke_binding(&transaction, expected)?;
        let changed = transaction.execute(
            "DELETE FROM loupist_profiles WHERE id=?1 AND data_json=?2",
            params![expected.id, to_json(expected)?],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict("Loupist changed before removal"));
        }
        transaction.execute(
            "DELETE FROM app_settings WHERE id = ?1",
            [format!("default_model:{}", expected.id)],
        )?;
        super::model_usage::clear_loupist(&transaction, &expected.id)?;
        transaction.commit()?;
        crate::knowledge::call_read::unbind(
            &expected.id,
            Path::new(&expected.workspace_root)
                .join(".loupist/loupist.sqlite3")
                .to_string_lossy()
                .into_owned(),
        );
        crate::knowledge::world_store::clear_memo();
        #[cfg(unix)]
        failures.clear();
        Ok(())
    }
    // A crash can leave committed frames for a registered owner that has not
    // yet been opened in this process. Removal must not advertise that copy
    // as portable until the recovered WAL has been truncated and converted.
    fn close_crash_wal(
        profile: &LoupistProfile,
    ) -> StoreResult<Option<crate::app::AppInstanceLock>> {
        use std::io::Read;
        let Ok(workspace) = profile_workspace(profile) else {
            return Ok(None);
        };
        let dir = data_directory(&workspace)?;
        let Ok(root) = BoundLoupistRoot::open_unbound(dir.clone()) else {
            return Ok(None);
        };
        let database = dir.join("loupist.sqlite3");
        if !std::fs::symlink_metadata(&database).is_ok_and(|m| m.is_file()) {
            return Ok(None);
        }
        let lock = crate::app::AppInstanceLock::acquire(&dir).map_err(invalid)?;
        let pin = slot::DatabasePin::open(&database)?;
        let mut header = [0; 20];
        #[cfg(unix)]
        let mut header_file = &pin.held;
        #[cfg(not(unix))]
        let mut header_file = &std::fs::File::open(&database).map_err(invalid)?;
        if header_file.read_exact(&mut header).is_err()
            || &header[..16] != b"SQLite format 3\0"
            || header[18..20] != [2, 2]
        {
            return Ok(Some(lock));
        }
        let db = Connection::open_with_flags(
            &database,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        pin.verify(&root, &db)?;
        // Earlier, newer, damaged or unrelated folders can still be forgotten
        // from the catalog. Their database is outside our write authority.
        let application_id: i64 = db.pragma_query_value(None, "application_id", |r| r.get(0))?;
        let supported = application_id == super::STORE_APPLICATION_ID
            && matches!(
                super::schema_standing(&db)?,
                super::Standing::Current | super::Standing::Upgradable
            );
        if supported
            && db.query_row(
                "SELECT count(*) = 1 AND max(id) = ?1 FROM loupist_profiles",
                [&profile.id],
                |r| r.get::<_, bool>(0),
            )?
        {
            db.busy_timeout(std::time::Duration::from_secs(5))?;
            checkpoint(&db)?;
            set_journal(&db, None, "delete")?;
            db.execute_batch("PRAGMA synchronous=FULL")?;
        }
        Ok(Some(lock))
    }

    /// Open a copied folder under its saved Loupist identity, rebinding only host
    /// paths and runtime identity. Another registered copy cannot share its ID.
    pub(crate) fn folder_profile(
        &self,
        root: &BoundLoupistRoot,
    ) -> StoreResult<Option<LoupistProfile>> {
        if !self.folder_catalog {
            return Ok(None);
        }
        let dir = data_directory(root)?;
        if !dir.exists() {
            return Ok(None);
        }
        BoundLoupistRoot::open_unbound(dir.clone()).map_err(invalid)?;
        if is_configuration_only(&dir)? {
            return Ok(None);
        }
        validate_folder(&dir)?;
        let profiles = read_folder_profiles(&dir)?;
        if profiles.len() != 1 {
            return Err(invalid("A Loupist folder must contain exactly one Loupist"));
        }
        let mut profile = profiles.into_iter().next().unwrap();
        profile.validate().map_err(invalid)?;
        if self.get_loupist_recorded(&profile.id)?.is_some() {
            return Err(StoreError::Conflict("This Loupist is already registered. Remove its previous registration before opening the copied folder."));
        }
        profile.workspace_root = root
            .path()
            .to_str()
            .ok_or_else(|| invalid("Loupist path must be Unicode"))?
            .to_owned();
        profile.root_filesystem_identity = root.identity();
        profile.runtime_filesystem_identity = None;
        Ok(Some(profile))
    }
    pub(super) fn rebind_folder(
        &self,
        expected: &LoupistProfile,
        updated: &LoupistProfile,
    ) -> StoreResult<()> {
        updated.validate().map_err(invalid)?;
        if expected.id != updated.id || updated.updated_at_ms <= expected.updated_at_ms {
            return Err(invalid("workspace reconnection is invalid"));
        }
        self.register_folder(updated, Some(expected))
    }

    pub(crate) fn register_existing_folder(&self, profile: &LoupistProfile) -> StoreResult<()> {
        self.register_folder(profile, None)
    }

    fn retire_folder(
        &self,
        owner: &str,
        moved: Option<&BoundLoupistRoot>,
    ) -> StoreResult<Option<crate::app::AppInstanceLock>> {
        let slot = lock_store(&self.folders)?.get(owner).cloned();
        let Some(slot) = slot else { return Ok(None) };
        let lock = slot.close(moved)?;
        lock_store(&self.folders)?.remove(owner);
        crate::knowledge::world_store::clear_memo();
        Ok(lock)
    }

    fn register_folder(
        &self,
        profile: &LoupistProfile,
        expected: Option<&LoupistProfile>,
    ) -> StoreResult<()> {
        let lifetime = super::pending_save::lifetime(self, &profile.id)?;
        let held = lock_store(&lifetime)?;
        #[cfg(unix)]
        let attempts = self.remount_attempts.for_profile(&profile.id)?;
        #[cfg(unix)]
        let mut failures = lock_store(&attempts)?;
        #[cfg(unix)]
        failures.clear();
        let _admission = self.folder_admission()?;
        let gate = self.bind_gate(&profile.id)?;
        let _gate = lock_store(&gate)?;
        let root = profile_workspace(profile).map_err(invalid)?;
        let dir = data_directory(&root)?;
        let recorded = self.get_loupist_recorded(&profile.id)?;
        if recorded.as_ref() != expected {
            // Reconcile a committed registration whose detach or journal
            // restoration failed. Both persistent identities must already be
            // the exact requested image. Never pause jobs or rewrite it again.
            if recorded.as_ref() == Some(profile)
                && read_folder_profiles(&dir)?.as_slice() == std::slice::from_ref(profile)
            {
                return Ok(());
            }
            return Err(StoreError::Conflict("Loupist changed before registration"));
        }
        if self.registration_conflicts(profile, expected.is_some())? {
            return Err(StoreError::Conflict("Folder is already registered"));
        }
        let data_root = bound_data_root(&root)?;
        let old = lock_store(&self.folders)?.get(&profile.id).cloned();
        let same = old.is_some_and(|slot| slot.root.identity() == data_root.identity());
        let old_lock = self.retire_folder(&profile.id, same.then_some(&data_root))?;
        let _lock = if same {
            old_lock
        } else {
            Some(crate::app::AppInstanceLock::acquire(&dir).map_err(invalid)?)
        };
        let database = dir.join("loupist.sqlite3");
        let pin = slot::DatabasePin::open(&database)?;
        validate_folder(&dir)?;
        let profiles = read_folder_profiles(&dir)?;
        if profiles.len() != 1 || profiles[0].id != profile.id {
            return Err(StoreError::Conflict(
                "Choose this Loupist's original or copied folder",
            ));
        }
        drop(pin.open_folder(&data_root, Some(&profile.id))?);
        self.attached_identity(&data_root, &pin, |tx| {
            let old = super::load_json_by_id::<LoupistProfile>(tx, "main.loupist_profiles", &profile.id)?;
            if old.as_ref() != expected {
                return Err(StoreError::Conflict("Loupist changed before registration"));
            }
            if registration_conflicts(tx, profile, expected.is_some())? {
                return Err(StoreError::Conflict("Folder is already registered"));
            }
            let stored: String = tx.query_row(
                "SELECT id FROM asset_folder.loupist_profiles WHERE (SELECT count(*) FROM asset_folder.loupist_profiles)=1", [], |row| row.get(0)
            )?;
            if stored != profile.id {
                return Err(StoreError::Conflict("Choose this Loupist's original or copied folder"));
            }
            let (device, inode) = root_identity_columns(profile);
            let data = to_json(profile)?;
            map_loupist_profile_write(tx.execute(
                "UPDATE asset_folder.loupist_profiles SET workspace_root=?2,updated_at_ms=?3,
                 root_device=?4,root_inode=?5,data_json=?6 WHERE id=?1",
                params![profile.id,profile.workspace_root,profile.updated_at_ms,device,inode,data]))?;
            map_loupist_profile_write(tx.execute(
                "INSERT INTO main.loupist_profiles(id,workspace_root,updated_at_ms,root_device,root_inode,data_json)
                 VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(id) DO UPDATE SET workspace_root=excluded.workspace_root,
                 updated_at_ms=excluded.updated_at_ms, root_device=excluded.root_device,
                 root_inode=excluded.root_inode,data_json=excluded.data_json",
                params![profile.id,profile.workspace_root,profile.updated_at_ms,device,inode,data]))?;
            crate::scheduled_tasks::store::pause_copied_tasks(tx, "asset_folder")?;
            drop_pi_session_caches_in(tx, None, "asset_folder")?;
            crate::knowledge::pause_copied_processing(tx, &profile.id, "asset_folder").map_err(invalid)?;
            Ok(())
        })?;
        if let Some(prior) = expected {
            crate::knowledge::call_read::unbind(
                &profile.id,
                Path::new(&prior.workspace_root)
                    .join(".loupist/loupist.sqlite3")
                    .to_string_lossy()
                    .into_owned(),
            );
            crate::knowledge::world_store::clear_memo();
        }
        if let Err(error) = write_project_gitignore(&dir) {
            eprintln!("could not update copied folder's gitignore: {error}");
        }
        drop(_gate);
        drop(_admission);
        drop(held);
        drop(_lock);
        #[cfg(unix)]
        drop(failures);
        // Import/reconnect includes pending authority and physical cleanup
        // before callers receive a usable folder.
        drop(self.lock_loupist(&profile.id)?);
        Ok(())
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static AFTER_ATTACHED_COMMIT: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
    static AFTER_FOLDER_ADMISSION: std::cell::Cell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::Cell::new(None) };
}

fn registration_conflicts(
    catalog: &Connection,
    profile: &LoupistProfile,
    replace_id: bool,
) -> StoreResult<bool> {
    let (device, inode) = root_identity_columns(profile);
    Ok(catalog.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM main.loupist_profiles
             WHERE (id = ?1 AND NOT ?5)
                OR (id <> ?1 AND (workspace_root = ?2 OR (root_device = ?3 AND root_inode = ?4)))
         )",
        params![
            profile.id,
            profile.workspace_root,
            device,
            inode,
            replace_id
        ],
        |row| row.get(0),
    )?)
}

/// Drops every derived Pi cache of a Loupist's Chats (all Chats when `None`),
/// so the next turn rebuilds from the canonical transcript. The key keeps its
/// place with a `null` value, as `ChatSession` writes it: a Chat's
/// compare-and-swap compares the stored text with the re-encoded Chat, so
/// removing the key would leave every Chat unwritable.
#[cfg(test)]
pub(crate) fn drop_pi_session_caches(
    connection: &Connection,
    loupist_id: Option<&str>,
) -> StoreResult<()> {
    drop_pi_session_caches_in(connection, loupist_id, "main")
}

fn drop_pi_session_caches_in(
    connection: &Connection,
    loupist_id: Option<&str>,
    schema: &str,
) -> StoreResult<()> {
    connection.execute(
        &format!("UPDATE {schema}.chat_sessions SET data_json = json_replace(data_json, '$.piSessionCache', NULL)
         WHERE ?1 IS NULL OR loupist_id = ?1"),
        [loupist_id],
    )?;
    Ok(())
}

/// A checked-in configuration folder may precede the first local Loupist DB.
/// Anything else is treated as existing research, so a missing DB cannot be
/// silently replaced after corruption or a partial folder copy.
fn is_configuration_only(directory: &Path) -> StoreResult<bool> {
    BoundLoupistRoot::open_unbound(directory.to_path_buf()).map_err(invalid)?;
    for entry in std::fs::read_dir(directory).map_err(invalid)? {
        let entry = entry.map_err(invalid)?;
        let metadata = std::fs::symlink_metadata(entry.path()).map_err(invalid)?;
        if metadata.file_type().is_symlink() {
            return Err(invalid("Loupist configuration entries cannot be symlinks"));
        }
        #[cfg(windows)]
        if crate::fs::windows::metadata_is_reparse(&metadata) {
            return Err(invalid(
                "Loupist configuration entries cannot be reparse points",
            ));
        }
        match entry.file_name().to_str() {
            Some("config.toml" | "AGENTS.md" | ".gitignore") if metadata.is_file() => {}
            Some("skills") if metadata.is_dir() => {}
            _ => return Ok(false),
        }
    }
    Ok(true)
}

fn write_project_gitignore(directory: &Path) -> StoreResult<()> {
    const RULES: &str = "*\n!.gitignore\n!config.toml\n!AGENTS.md\n!skills/\n!skills/**\n";
    let path = directory.join(".gitignore");
    let existing = match std::fs::symlink_metadata(&path) {
        Ok(_) => read_private_regular_file_bounded(&path, 64 * 1024)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(invalid(error)),
    };
    let existing = std::str::from_utf8(&existing).map_err(invalid)?;
    if existing.ends_with(RULES) {
        return Ok(());
    }
    let content = if existing.is_empty() || existing == "*\n" {
        RULES.to_owned()
    } else {
        format!(
            "{}\n# Loupist: share configuration, keep research private.\n{RULES}",
            existing.trim_end()
        )
    };
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(invalid)?;
    temporary.write_all(content.as_bytes()).map_err(invalid)?;
    temporary.as_file().sync_all().map_err(invalid)?;
    temporary.persist(path).map_err(invalid)?;
    Ok(())
}

fn read_folder_profiles(directory: &Path) -> StoreResult<Vec<LoupistProfile>> {
    let connection = Connection::open_with_flags(
        directory.join("loupist.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let mut statement = connection.prepare("SELECT data_json FROM loupist_profiles")?;
    let rows = statement.query_map([], |r| r.get::<_, String>(0))?;
    rows.map(|row| super::from_json(&row?)).collect()
}

pub(super) fn database_identity(
    path: &Path,
) -> StoreResult<Option<crate::domain::RootFilesystemIdentity>> {
    let metadata = std::fs::symlink_metadata(path).map_err(invalid)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(invalid("Loupist database must be a regular file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
            .map_err(invalid)?;
        if !file.metadata().map_err(invalid)?.is_file() {
            return Err(invalid("Loupist database must be a regular file"));
        }
        Ok(Some(
            crate::fs::filesystem_identity::of_file(&file).map_err(invalid)?,
        ))
    }
    #[cfg(windows)]
    {
        let file =
            crate::fs::windows::reopen_regular_no_reparse_for_identity(path).map_err(invalid)?;
        Ok(Some(
            crate::fs::windows::filesystem_identity(&file).map_err(invalid)?,
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        commands::knowledge::as_of::{world_claims_as_of, Cutoff},
        knowledge::{
            world_store::known::{memo_entry_count, with_test_memo},
            Authorship, Coverage, CreateRecord, KnowledgeError, KnowledgeResult, KnowledgeStore,
            RecordKind, RetainNewSource, SealWorld, SourceClass, WorldRevision,
        },
    };

    pub(super) fn world_folder() -> (
        tempfile::TempDir,
        Arc<SqliteStore>,
        LoupistProfile,
        KnowledgeStore,
        WorldRevision,
    ) {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("original");
        std::fs::create_dir(&workspace).unwrap();
        let root = BoundLoupistRoot::open_unbound(workspace.canonicalize().unwrap()).unwrap();
        let mut profile = crate::test_fixtures::loupist_profile("loupist-folder");
        profile.workspace_root = root.path().to_str().unwrap().into();
        profile.root_filesystem_identity = root.identity();
        let store = Arc::new(SqliteStore::open_catalog(temp.path().join("host.sqlite3")).unwrap());
        store.create_loupist(&profile).unwrap();
        let memory = KnowledgeStore::for_loupist(Arc::clone(&store), &profile.id).unwrap();
        let record = memory
            .create_record(CreateRecord {
                loupist_id: profile.id.clone(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        let world = memory
            .seal_world(SealWorld {
                loupist_id: profile.id.clone(),
                record_id: record.record_id,
                expected_revision_id: None,
                at_ms: 2,
                nodes: vec![],
                claims: vec![],
                annotations: vec![],
                dependencies: vec![],
            })
            .unwrap();
        (temp, store, profile, memory, world)
    }

    #[test]
    fn world_store_catalog_and_folder_validation_reject_bad_snapshot_copies() {
        for tamper in [
            "UPDATE knowledge_world_snapshots SET snapshot_json = '{}'",
            "UPDATE knowledge_world_snapshots SET revision_digest = 'tampered'",
            "UPDATE knowledge_world_snapshots SET snapshot_json = '{}';
             UPDATE knowledge_record_revisions SET payload_json = '{}'",
        ] {
            let (_temp, store, profile, memory, world) = world_folder();
            let directory = store.loupist_data_dir(&profile.id).unwrap();
            crate::knowledge::validate_folder(&directory).unwrap();
            memory
                .get_revision(&profile.id, &world.revision_id)
                .unwrap();
            memory
                .transact(|write| {
                    write.transaction().execute_batch(
                        "DROP TRIGGER knowledge_record_revisions_no_update;
                     DROP TRIGGER knowledge_world_snapshots_no_update;",
                    )?;
                    write.transaction().execute_batch(tamper)?;
                    Ok(())
                })
                .unwrap();
            assert!(
                matches!(
                    memory.get_revision(&profile.id, &world.revision_id),
                    Err(KnowledgeError::DigestMismatch)
                ),
                "{tamper}"
            );
            assert!(
                matches!(
                    crate::knowledge::validate_folder(&directory),
                    Err(KnowledgeError::DigestMismatch)
                ),
                "{tamper}"
            );
        }
    }

    #[test]
    fn world_store_folder_validation_rejects_snapshot_linked_to_source_revision() {
        let (_temp, store, profile, memory, world) = world_folder();
        let source = memory
            .retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: profile.id.clone(),
                at_ms: 3,
                title: "Source".into(),
                source_class: SourceClass::PublisherDocument,
                origin_locator: "https://example.test/source".into(),
                provider_identity: "publisher".into(),
                authorship: Authorship::Publisher,
                coverage: Coverage::MetadataOnly,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                material: None,
                publication_time: None,
            })
            .unwrap();
        let directory = store.loupist_data_dir(&profile.id).unwrap();
        crate::knowledge::validate_folder(&directory).unwrap();
        memory
            .transact(|write| {
                let tx = write.transaction();
                tx.execute_batch("DROP TRIGGER knowledge_world_snapshots_no_update")?;
                assert_eq!(
                    tx.execute(
                        "UPDATE knowledge_world_snapshots SET revision_id = ?1 WHERE revision_id = ?2",
                        params![source.revision_id, world.revision_id],
                    )?,
                    1
                );
                Ok(())
            })
            .unwrap();
        assert!(matches!(
            crate::knowledge::validate_folder(&directory),
            Err(KnowledgeError::DigestMismatch)
        ));
    }

    pub(super) fn read_cutoff(
        memory: &KnowledgeStore,
        profile: &LoupistProfile,
        world: &WorldRevision,
    ) -> KnowledgeResult<()> {
        let cutoff = Cutoff(chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap());
        memory.read(|write| world_claims_as_of(write, &profile.id, &world.revision_id, cutoff))?;
        Ok(())
    }

    #[test]
    fn copied_folder_reconnect_evicts_cutoff_memo() {
        let (temp, store, profile, memory, world) = world_folder();
        let copy = temp.path().join("copy");
        std::fs::create_dir(&copy).unwrap();
        let root = BoundLoupistRoot::open_unbound(copy.canonicalize().unwrap()).unwrap();
        let data = root.path().join(".loupist");
        create_private_directory(&data).unwrap();
        store
            .lock_loupist(&profile.id)
            .unwrap()
            .execute(
                "VACUUM INTO ?1",
                [data.join("loupist.sqlite3").to_str().unwrap()],
            )
            .unwrap();
        let updated = LoupistProfile {
            workspace_root: root.path().to_str().unwrap().into(),
            root_filesystem_identity: root.identity(),
            updated_at_ms: profile.updated_at_ms + 1,
            ..profile.clone()
        };
        with_test_memo(|| {
            read_cutoff(&memory, &profile, &world).unwrap();
            assert_eq!(memo_entry_count(), 1);
            store
                .reconnect_loupist_workspace(&profile, &updated)
                .unwrap();
            assert_eq!(memo_entry_count(), 0);
            let copied = KnowledgeStore::for_loupist(Arc::clone(&store), &profile.id).unwrap();
            read_cutoff(&copied, &updated, &world).unwrap();
            assert_eq!(memo_entry_count(), 1);
        });
    }

    #[test]
    fn unregister_during_folder_admission_cannot_reopen_or_memoize() {
        use std::{sync::mpsc, time::Duration};

        let (_temp, store, profile, memory, world) = world_folder();
        with_test_memo(|| {
            read_cutoff(&memory, &profile, &world).unwrap();
            assert_eq!(memo_entry_count(), 1);
            std::thread::scope(|scope| {
                let (admitted_tx, admitted_rx) = mpsc::channel();
                let (resume_tx, resume_rx) = mpsc::channel();
                let reader = scope.spawn(|| {
                    with_test_memo(|| {
                        AFTER_FOLDER_ADMISSION.set(Some(Box::new(move || {
                            admitted_tx.send(()).unwrap();
                            resume_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                        })));
                        let result = read_cutoff(&memory, &profile, &world);
                        (result, memo_entry_count())
                    })
                });
                admitted_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                store.delete_loupist(&profile).unwrap();
                assert_eq!(memo_entry_count(), 0);
                resume_tx.send(()).unwrap();
                let (result, entries) = reader.join().unwrap();
                assert!(result.is_err());
                assert_eq!(entries, 0);
            });
            assert!(Path::new(&profile.workspace_root)
                .join(".loupist/loupist.sqlite3")
                .is_file());
            assert!(!lock_store(&store.folders)
                .unwrap()
                .contains_key(&profile.id));
        });
    }
}

#[cfg(test)]
mod wal_tests;
