//! A binding owns its instance lock until every checkout has drained and the
//! database has returned to FULL synchronous rollback journaling.
use super::{invalid, BoundLoupistRoot, StoreError, StoreResult};
use crate::app::AppInstanceLock;
use crate::domain::RootFilesystemIdentity;
use crate::store::{
    check_chat_save_deadline,
    schema::{harden_sqlite_side_files, verify_sqlite_side_files},
    CHAT_SAVE_DEADLINE,
};
use parking_lot::{ArcMutexGuard, ArcRwLockReadGuard, Condvar, Mutex, RawMutex, RawRwLock, RwLock};
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    Connection, OpenFlags,
};
use std::{
    collections::HashMap,
    ops::{Deref, DerefMut},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

const MAX_READERS: usize = 4;
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
static NEXT_BINDING: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(in crate::store) struct FolderRegistry(std::sync::Mutex<HashMap<String, Arc<FolderSlot>>>);

impl Deref for FolderRegistry {
    type Target = std::sync::Mutex<HashMap<String, Arc<FolderSlot>>>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl FolderRegistry {
    pub(super) fn close_all(&self) -> StoreResult<()> {
        let slots: Vec<_> = self
            .lock()
            .map_err(|_| StoreError::LockPoisoned)?
            .iter()
            .map(|(owner, slot)| (owner.clone(), slot.clone()))
            .collect();
        let mut result = Ok(());
        for (owner, slot) in slots {
            match slot.close(None) {
                Ok(lock) => {
                    self.lock()
                        .map_err(|_| StoreError::LockPoisoned)?
                        .remove(&owner);
                    crate::knowledge::world_store::clear_memo();
                    drop(lock);
                }
                Err(error) => result = Err(error),
            }
        }
        result
    }
}
impl Drop for FolderRegistry {
    fn drop(&mut self) {
        if let Err(error) = self.close_all() {
            eprintln!("Could not close Loupist folders for a portable copy: {error}");
        }
    }
}

#[derive(Default)]
struct ReadPool {
    idle: Vec<Connection>,
    borrowed: usize,
}

pub(in crate::store) struct FolderSlot {
    // On an unsuccessful best-effort Drop, release SQLite before its pinned
    // file descriptor and instance lock (Rust drops fields in declaration order).
    readers: Mutex<ReadPool>,
    writer: Arc<Mutex<Option<Connection>>>,
    returned: Condvar,
    restore_wal: AtomicBool,
    workspace: BoundLoupistRoot,
    pub(super) root: BoundLoupistRoot,
    pub(super) pin: DatabasePin,
    pub(super) generation: u64,
    map_content_epoch: AtomicU64,
    map_content_dirty: Option<Arc<AtomicBool>>,
    lifecycle: Arc<RwLock<Option<AppInstanceLock>>>,
}

type Lease = ArcRwLockReadGuard<RawRwLock, Option<AppInstanceLock>>;

pub(crate) struct FolderWriter {
    pub(super) root: BoundLoupistRoot,
    _blobs: crate::store::pending_save::BlobGuard,
    connection: ArcMutexGuard<RawMutex, Option<Connection>>,
    _lease: Lease,
    bounded: bool,
}

impl Deref for FolderWriter {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.connection.as_ref().expect("live writer")
    }
}
impl DerefMut for FolderWriter {
    fn deref_mut(&mut self) -> &mut Connection {
        self.connection.as_mut().expect("live writer")
    }
}
impl Drop for FolderWriter {
    fn drop(&mut self) {
        if self.bounded {
            let _ = self.busy_timeout(BUSY_TIMEOUT);
        }
    }
}

pub(crate) struct FolderRead {
    _blobs: crate::store::pending_save::BlobGuard,
    connection: Option<Box<Connection>>,
    pool: Arc<FolderSlot>,
    _lease: Lease,
}
impl FolderRead {
    pub(super) fn map_content_stamp(&self) -> Option<[u64; 4]> {
        // Each SQLite handle owns its own data_version. Sample the bound
        // writer and use the statement epoch for its same-handle writes.
        let dirty = self.pool.map_content_dirty.as_ref()?;
        let writer = self.pool.writer.try_lock()?;
        let db = writer.as_ref().filter(|db| db.is_autocommit())?;
        let timeout = db
            .pragma_query_value(None, "busy_timeout", |row| row.get::<_, u32>(0))
            .ok()?;
        // A custom SQLite busy handler has no timeout to restore.
        if timeout == 0 {
            return None;
        }
        if dirty.swap(false, Ordering::Relaxed) {
            // The writer is idle. Evict cached statements so every later use
            // of a map-affecting write must pass the authorizer again.
            db.flush_prepared_statement_cache();
            self.pool.map_content_epoch.fetch_add(1, Ordering::Relaxed);
        }
        db.busy_timeout(Duration::ZERO).ok()?;
        let versions = db.query_row(
            "SELECT data_version, schema_version FROM pragma_data_version, pragma_schema_version",
            [],
            |row| Ok((row.get::<_, u32>(0)?, row.get::<_, u32>(1)?)),
        );
        db.busy_timeout(Duration::from_millis(timeout.into()))
            .ok()?;
        let (external, schema) = versions.ok()?;
        Some([
            self.pool.generation,
            self.pool.map_content_epoch.load(Ordering::Relaxed),
            external.into(),
            schema.into(),
        ])
    }
}
impl Deref for FolderRead {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.connection.as_deref().expect("live reader")
    }
}
impl DerefMut for FolderRead {
    fn deref_mut(&mut self) -> &mut Connection {
        self.connection.as_deref_mut().expect("live reader")
    }
}
impl Drop for FolderRead {
    fn drop(&mut self) {
        let mut readers = self.pool.readers.lock();
        if let Some(db) = self.connection.take().filter(|db| db.is_autocommit()) {
            readers.idle.push(*db);
        }
        readers.borrowed -= 1;
        self.pool.returned.notify_one();
    }
}

fn journal_busy(reason: &str) -> StoreError {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
        Some(reason.to_owned()),
    )
    .into()
}

pub(in crate::store) fn set_journal(
    db: &Connection,
    schema: Option<&str>,
    mode: &str,
) -> StoreResult<()> {
    let actual: String =
        db.pragma_update_and_check(schema, "journal_mode", mode, |row| row.get(0))?;
    if !actual.eq_ignore_ascii_case(mode) {
        return Err(journal_busy("SQLite journal mode did not change"));
    }
    Ok(())
}

pub(in crate::store) fn checkpoint(db: &Connection) -> StoreResult<()> {
    let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
    if mode == "wal" {
        let result = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        if result != (0, 0, 0) {
            return Err(journal_busy("Could not checkpoint the Loupist folder"));
        }
    }
    Ok(())
}

fn set_folder_mode(db: &Connection, path: &Path, mode: &str) -> StoreResult<()> {
    set_journal(db, None, mode)?;
    db.execute_batch("PRAGMA synchronous=FULL")?;
    verify_sqlite_side_files(path)
}

pub(super) struct DatabasePin {
    pub(super) identity: Option<RootFilesystemIdentity>,
    #[cfg(unix)]
    pub(super) held: std::fs::File,
}
impl DatabasePin {
    pub(super) fn open(path: &Path) -> StoreResult<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            let held = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
                .open(path)
                .map_err(invalid)?;
            if !held.metadata().map_err(invalid)?.is_file() {
                return Err(StoreError::Conflict(
                    "Loupist database must be a regular file",
                ));
            }
            let identity = Some(crate::fs::filesystem_identity::of_file(&held).map_err(invalid)?);
            Ok(Self { held, identity })
        }
        #[cfg(not(unix))]
        {
            Ok(Self {
                identity: super::database_identity(path)?,
            })
        }
    }
    /// Open the existing pinned inode without CREATE. No migration, new schema,
    /// recovery, or journal change is allowed on a substituted database.
    pub(super) fn open_folder(
        &self,
        root: &BoundLoupistRoot,
        owner: Option<&str>,
    ) -> StoreResult<super::SqliteStore> {
        let path = root.path().join("loupist.sqlite3");
        harden_sqlite_side_files(&path)?;
        let db = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NOFOLLOW
                | OpenFlags::SQLITE_OPEN_URI,
        )?;
        self.verify(root, &db)?;
        super::ensure_private_directory(root.path())?;
        if let Some(owner) = owner {
            // Match the normal opener's typed earlier/newer states before
            // querying a schema owned by another application version.
            match crate::store::schema_standing(&db)? {
                crate::store::Standing::Earlier => return Err(StoreError::EarlierVersion),
                crate::store::Standing::Newer => return Err(StoreError::NewerVersion),
                _ => {}
            }
            let matches: bool = db.query_row(
                "SELECT count(*)=1 AND max(id)=?1 FROM loupist_profiles",
                [owner],
                |r| r.get(0),
            )?;
            if !matches {
                return Err(StoreError::Conflict(
                    "Database belongs to a different Loupist",
                ));
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            self.held
                .set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(invalid)?;
        }
        #[cfg(not(unix))]
        crate::fs::artifact_trust::ensure_private_regular_file(&path)?;
        // Check the recovered frame counts before converting a crash WAL.
        checkpoint(&db)?;
        let store = super::SqliteStore::from_connection(db, Some(path.clone()), true)?;
        self.verify(root, &*store.lock()?)?;
        verify_sqlite_side_files(&path)?;
        Ok(store)
    }

    pub(super) fn verify(&self, root: &BoundLoupistRoot, db: &Connection) -> StoreResult<()> {
        self.verify_schema(root, db, c"main")
    }

    pub(super) fn verify_schema(
        &self,
        root: &BoundLoupistRoot,
        db: &Connection,
        schema: &std::ffi::CStr,
    ) -> StoreResult<()> {
        let path = root.path().join("loupist.sqlite3");
        if BoundLoupistRoot::open_unbound(root.path().to_owned())
            .map_err(invalid)?
            .identity()
            != root.identity()
        {
            return Err(StoreError::Conflict(
                "Loupist data folder changed; reopen the folder",
            ));
        }
        #[cfg(unix)]
        crate::store::root_identity::verify_database(db, schema, &self.held, &path)?;
        #[cfg(not(unix))]
        {
            let _ = (db, schema);
            if super::database_identity(&path)? != self.identity {
                return Err(StoreError::Conflict(
                    "Loupist database changed during checkout",
                ));
            }
        }
        Ok(())
    }
}

fn observe_map_writes(writer: &mut Connection, observer: Arc<AtomicBool>) -> rusqlite::Result<()> {
    writer.authorizer(Some(move |context: AuthContext<'_>| {
        if context.database_name == Some("main") {
            // The outbox carries only progress and allowance state. A
            // statement may also mutate another table through a trigger.
            match context.action {
                AuthAction::Insert { table_name }
                | AuthAction::Update { table_name, .. }
                | AuthAction::Delete { table_name }
                    if table_name != "knowledge_graph_outbox" =>
                {
                    observer.store(true, Ordering::Relaxed);
                }
                _ => {}
            }
        }
        // The observer must preserve SQLite's DDL and DML behavior.
        Authorization::Allow
    }))
}

impl FolderSlot {
    pub(super) fn bind(
        workspace: BoundLoupistRoot,
        root: BoundLoupistRoot,
        pin: DatabasePin,
        lock: AppInstanceLock,
        mut writer: Connection,
    ) -> StoreResult<Arc<Self>> {
        pin.verify(&root, &writer)?;
        set_folder_mode(&writer, &root.path().join("loupist.sqlite3"), "wal")?;
        let dirty = Arc::new(AtomicBool::new(false));
        let map_content_dirty = observe_map_writes(&mut writer, dirty.clone())
            .ok()
            .map(|()| dirty);
        Ok(Arc::new(Self {
            generation: NEXT_BINDING.fetch_add(1, Ordering::Relaxed),
            map_content_epoch: AtomicU64::new(0),
            map_content_dirty,
            workspace,
            root,
            pin,
            lifecycle: Arc::new(RwLock::new(Some(lock))),
            writer: Arc::new(Mutex::new(Some(writer))),
            restore_wal: AtomicBool::new(false),
            readers: Default::default(),
            returned: Condvar::new(),
        }))
    }

    pub(super) fn bound_to(&self, workspace: &BoundLoupistRoot) -> bool {
        self.workspace.path() == workspace.path()
            && self.workspace.identity() == workspace.identity()
    }

    fn verify_checkout(&self, connection: &Connection) -> StoreResult<()> {
        if BoundLoupistRoot::open_unbound(self.workspace.path().to_owned())
            .map_err(invalid)?
            .identity()
            != self.workspace.identity()
        {
            return Err(StoreError::Conflict(
                "Loupist workspace changed; reopen the folder",
            ));
        }
        self.pin.verify(&self.root, connection)
    }

    pub(super) fn current(&self) -> bool {
        let Some(lease) = self.lifecycle.try_read_recursive() else {
            return false;
        };
        if lease.is_none() || self.restore_wal.load(Ordering::Acquire) {
            return false;
        }
        if ![&self.workspace, &self.root].iter().all(|root| {
            BoundLoupistRoot::open_unbound(root.path().to_owned())
                .is_ok_and(|current| current.identity() == root.identity())
        }) {
            return false;
        }
        let path = self.root.path().join("loupist.sqlite3");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            std::fs::symlink_metadata(path).is_ok_and(|metadata| {
                metadata.is_file()
                    && self.pin.identity.as_ref().is_some_and(|held| {
                        metadata.dev() == held.device && metadata.ino() == held.inode
                    })
            })
        }
        #[cfg(not(unix))]
        {
            super::database_identity(&path).is_ok_and(|id| id == self.pin.identity)
        }
    }

    fn lease(&self, try_only: bool) -> StoreResult<Option<Lease>> {
        loop {
            check_chat_save_deadline()?;
            let guard = if try_only {
                let Some(guard) = self.lifecycle.try_read_arc() else {
                    return Ok(None);
                };
                guard
            } else if let Some(deadline) = CHAT_SAVE_DEADLINE.get() {
                self.lifecycle
                    .try_read_arc_until(deadline)
                    .ok_or(StoreError::ChatSaveDeadline)?
            } else {
                self.lifecycle.read_arc()
            };
            if guard.is_none() {
                return Err(StoreError::Conflict("Loupist folder is closed"));
            }
            if !self.restore_wal.load(Ordering::Acquire) {
                return Ok(Some(guard));
            }
            drop(guard);
            // Only journal cleanup is retried. The durable admission CAS
            // guards the caller's operation if it later chooses to retry.
            let guard = if try_only {
                let Some(guard) = self.lifecycle.try_write() else {
                    return Ok(None);
                };
                guard
            } else if let Some(deadline) = CHAT_SAVE_DEADLINE.get() {
                self.lifecycle
                    .try_write_until(deadline)
                    .ok_or(StoreError::ChatSaveDeadline)?
            } else {
                self.lifecycle.write()
            };
            if guard.is_none() {
                return Err(StoreError::Conflict("Loupist folder is closed"));
            }
            let writer = self.writer.lock();
            let db = writer.as_ref().expect("live writer");
            self.verify_checkout(db)?;
            set_folder_mode(db, &self.root.path().join("loupist.sqlite3"), "wal")?;
            self.restore_wal.store(false, Ordering::Release);
        }
    }

    pub(super) fn writer(&self, try_only: bool) -> StoreResult<Option<FolderWriter>> {
        let blobs = crate::store::pending_save::blob_guard(&self.root, false)?;
        let Some(lease) = self.lease(try_only)? else {
            return Ok(None);
        };
        let deadline = CHAT_SAVE_DEADLINE.get();
        let connection = if try_only {
            let Some(connection) = self.writer.try_lock_arc() else {
                return Ok(None);
            };
            connection
        } else if let Some(end) = deadline {
            self.writer
                .try_lock_arc_until(end)
                .ok_or(StoreError::ChatSaveDeadline)?
        } else {
            self.writer.lock_arc()
        };
        let mut writer = FolderWriter {
            root: self.root.clone(),
            _blobs: blobs,
            connection,
            _lease: lease,
            bounded: deadline.is_some() || try_only,
        };
        self.verify_checkout(&writer)?;
        if try_only {
            writer.busy_timeout(Duration::ZERO)?;
        } else {
            crate::store::install_save_deadline(&mut writer)?;
        }
        Ok(Some(writer))
    }

    pub(super) fn reader(self: &Arc<Self>) -> StoreResult<FolderRead> {
        let blobs = crate::store::pending_save::blob_guard(&self.root, false)?;
        let lease = self.lease(false)?.expect("blocking lease");
        let deadline = CHAT_SAVE_DEADLINE.get();
        let mut readers = self.readers.lock();
        while readers.borrowed == MAX_READERS {
            if let Some(end) = deadline {
                if self.returned.wait_until(&mut readers, end).timed_out() {
                    return Err(StoreError::ChatSaveDeadline);
                }
            } else {
                self.returned.wait(&mut readers);
            }
        }
        let idle = readers.idle.pop();
        readers.borrowed += 1;
        drop(readers);
        let mut checkout = FolderRead {
            _blobs: blobs,
            connection: None,
            pool: self.clone(),
            _lease: lease,
        };
        let mut connection = match idle {
            Some(db) => db,
            None => {
                let db = Connection::open_with_flags(
                    self.root.path().join("loupist.sqlite3"),
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
                )?;
                db.execute_batch("PRAGMA query_only=ON; PRAGMA foreign_keys=ON")?;
                db
            }
        };
        self.verify_checkout(&connection)?;
        check_chat_save_deadline()?;
        if deadline.is_some() {
            crate::store::install_save_deadline(&mut connection)?;
        } else {
            connection.busy_timeout(BUSY_TIMEOUT)?;
        }
        checkout.connection = Some(Box::new(connection));
        Ok(checkout)
    }

    pub(super) fn with_rollback<T>(
        &self,
        body: impl FnOnce(&mut Connection) -> StoreResult<T>,
    ) -> StoreResult<T> {
        let _blobs = crate::store::pending_save::blob_guard(&self.root, false)?;
        let lifecycle = match CHAT_SAVE_DEADLINE.get() {
            Some(end) => self
                .lifecycle
                .try_write_until(end)
                .ok_or(StoreError::ChatSaveDeadline)?,
            None => self.lifecycle.write(),
        };
        if lifecycle.is_none() {
            return Err(StoreError::Conflict("Loupist folder is closed"));
        }
        self.readers.lock().idle.clear();
        let mut writer = self.writer.lock();
        let mut db = super::StoreConnection::Exclusive(writer.as_mut().expect("live writer"));
        self.map_content_epoch.fetch_add(1, Ordering::Relaxed);
        crate::store::install_save_deadline(&mut db)?;
        self.verify_checkout(&db)?;
        let path = self.root.path().join("loupist.sqlite3");
        checkpoint(&db)?;
        self.restore_wal.store(true, Ordering::Release);
        let result = set_folder_mode(&db, &path, "delete").and_then(|()| body(&mut db));
        let restored = self
            .verify_checkout(&db)
            .and_then(|()| set_folder_mode(&db, &path, "wal"));
        if restored.is_ok() {
            self.restore_wal.store(false, Ordering::Release);
        } else if result.is_ok() {
            return Err(StoreError::Conflict(
                "Attached transaction committed; folder journal cleanup is pending",
            ));
        }
        let value = result?;
        restored?;
        Ok(value)
    }

    fn relocated_root(
        &self,
        moved: Option<&BoundLoupistRoot>,
    ) -> StoreResult<Option<BoundLoupistRoot>> {
        if let Some(root) = moved.filter(|r| r.path() != self.root.path()) {
            return Ok(Some(root.clone()));
        }
        if BoundLoupistRoot::open_unbound(self.root.path().to_owned())
            .is_ok_and(|current| current.identity() == self.root.identity())
        {
            return Ok(None);
        }
        // Reconnect can replace the workspace at the same path. Resolve the
        // old directory from our retained descriptor, then verify its identity
        // and the pinned database before attempting portable close.
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            #[cfg(target_os = "macos")]
            let path = {
                use std::os::unix::ffi::OsStringExt;
                std::path::PathBuf::from(std::ffi::OsString::from_vec(
                    rustix::fs::getpath(&self.root)
                        .map_err(invalid)?
                        .into_bytes(),
                ))
            };
            #[cfg(target_os = "linux")]
            let path = {
                use std::os::fd::{AsFd, AsRawFd};
                std::fs::read_link(format!("/proc/self/fd/{}", self.root.as_fd().as_raw_fd()))
                    .map_err(invalid)?
            };
            let root = BoundLoupistRoot::open_unbound(path).map_err(invalid)?;
            if root.identity() == self.root.identity() {
                return Ok(Some(root));
            }
        }
        Err(StoreError::Conflict(
            "Could not locate the bound Loupist folder for close",
        ))
    }

    pub(super) fn close(
        &self,
        moved: Option<&BoundLoupistRoot>,
    ) -> StoreResult<Option<AppInstanceLock>> {
        let mut lifecycle = self.lifecycle.write();
        if lifecycle.is_none() {
            return Ok(None);
        }
        self.readers.lock().idle.clear();
        let mut writer = self.writer.lock();
        let db = writer.as_ref().expect("live writer");
        let relocated = self.relocated_root(moved)?;
        if let Some(root) = relocated {
            // The old handle still points at the correct inode and WAL, but
            // closing it must not unlink a replacement folder's side files.
            db.file_control(Some("main"), rusqlite::FileControl::PersistWal(&mut 1))?;
            let path = root.path().join("loupist.sqlite3");
            let mut replacement = Connection::open_with_flags(
                &path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            self.pin.verify(&root, &replacement)?;
            if let Some(dirty) = &self.map_content_dirty {
                // A failed close can leave this handle serving the folder. Attach
                // before replacing the writer, and fence handle-local data_version.
                observe_map_writes(&mut replacement, dirty.clone())?;
                dirty.store(true, Ordering::Relaxed);
            }
            checkpoint(db)?;
            *writer = Some(replacement);
            let replacement = writer.as_ref().expect("moved writer");
            checkpoint(replacement)?;
            self.restore_wal.store(true, Ordering::Release);
            set_folder_mode(replacement, &path, "delete")?;
        } else {
            self.pin.verify(&self.root, db)?;
            checkpoint(db)?;
            self.restore_wal.store(true, Ordering::Release);
            set_folder_mode(db, &self.root.path().join("loupist.sqlite3"), "delete")?;
        }
        writer.take();
        Ok(lifecycle.take())
    }
}
