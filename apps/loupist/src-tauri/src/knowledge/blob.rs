use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::ffi::CString;
#[cfg(unix)]
use std::os::fd::{AsFd, OwnedFd};

use rusqlite::{params, OptionalExtension, Transaction};
#[cfg(unix)]
use rustix::fs::{self, AtFlags, Mode, OFlags};
#[cfg(unix)]
use rustix::io::Errno;

use super::canonical::digest_bytes;
use super::error::{KnowledgeError, KnowledgeResult};
use super::model::{validate_digest, validate_media_type, validate_time, MAX_BLOB_BYTES};
use crate::fs::artifact_trust::ensure_private_directory;

/// Content-addressed bytes for retained representations.
///
/// The file and its containing directory are synced before the caller inserts
/// the database row. Parents are opened from a pinned directory descriptor, so
/// a swapped symlink cannot redirect the write.
#[derive(Debug, Clone)]
pub struct BlobStore {
    root: PathBuf,
    prepared: Vec<std::sync::Arc<PreparedBlob>>,
    live_promotion: Option<std::sync::Arc<()>>,
}

#[derive(Debug)]
struct PreparedBlob {
    charge: String,
    digest: String,
    bytes: Box<[u8]>,
    search_text: Option<String>,
    root: crate::fs::loupist_root::BoundLoupistRoot,
    file: File,
    #[cfg(unix)]
    stamp: (u64, u64, u64, i64, i64),
}

fn open_promotion(
    root: &crate::fs::loupist_root::BoundLoupistRoot,
    digest: &str,
) -> KnowledgeResult<File> {
    validate_digest(digest)?;
    #[cfg(unix)]
    {
        let mut dir = rustix::io::dup(root).map_err(io_error)?;
        for part in ["knowledge-blobs", "sha256", &digest[..2]] {
            dir = open_existing_child(&dir, part)?;
        }
        let fd = fs::openat(
            &dir,
            digest,
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(io_error)?;
        let f = File::from(fd);
        if !f.metadata()?.is_file() {
            return Err(KnowledgeError::Invalid("prepared Source is not regular"));
        }
        Ok(f)
    }
    #[cfg(windows)]
    {
        Ok(crate::fs::windows::open_regular_no_reparse(
            &root
                .path()
                .join("knowledge-blobs")
                .join("sha256")
                .join(&digest[..2])
                .join(digest),
        )?)
    }
}
#[cfg(unix)]
fn stamp(file: &File) -> KnowledgeResult<(u64, u64, u64, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata()?;
    Ok((m.dev(), m.ino(), m.len(), m.ctime(), m.ctime_nsec()))
}
impl PreparedBlob {
    fn confirm(&self) -> KnowledgeResult<()> {
        let current = open_promotion(&self.root, &self.digest)?;
        #[cfg(unix)]
        if stamp(&current)? != self.stamp || stamp(&self.file)? != self.stamp {
            return Err(KnowledgeError::DigestMismatch);
        }
        #[cfg(windows)]
        if crate::fs::windows::filesystem_identity(&current)?
            != crate::fs::windows::filesystem_identity(&self.file)?
        {
            return Err(KnowledgeError::DigestMismatch);
        }
        Ok(())
    }
}

impl BlobStore {
    pub fn open(root: impl AsRef<Path>) -> KnowledgeResult<Self> {
        let root = root.as_ref().to_path_buf();
        ensure_private_directory(&root)?;
        Ok(Self {
            root,
            prepared: Vec::new(),
            live_promotion: None,
        })
    }

    pub(crate) fn hold_live_promotion(&mut self, lease: std::sync::Arc<()>) {
        self.live_promotion = Some(lease);
    }

    pub(crate) fn remember_promotion(
        &mut self,
        root: crate::fs::loupist_root::BoundLoupistRoot,
        charge: String,
        digest: String,
        bytes: &[u8],
    ) -> KnowledgeResult<()> {
        if !self
            .prepared
            .iter()
            .any(|b| b.charge == charge && b.digest == digest)
        {
            let mut file = open_promotion(&root, &digest)?;
            if file.metadata()?.len() != bytes.len() as u64 {
                return Err(KnowledgeError::DigestMismatch);
            }
            #[cfg(unix)]
            let initial = stamp(&file)?;
            let mut buf = [0_u8; 32 * 1024];
            for chunk in bytes.chunks(buf.len()) {
                file.read_exact(&mut buf[..chunk.len()])?;
                if chunk != &buf[..chunk.len()] {
                    return Err(KnowledgeError::DigestMismatch);
                }
            }
            #[cfg(unix)]
            if stamp(&file)? != initial {
                return Err(KnowledgeError::DigestMismatch);
            }
            self.prepared.push(std::sync::Arc::new(PreparedBlob {
                file,
                root,
                #[cfg(unix)]
                stamp: initial,
                charge,
                digest,
                bytes: bytes.into(),
                search_text: std::str::from_utf8(bytes)
                    .ok()
                    .map(super::search_index::bounded),
            }));
        }
        Ok(())
    }

    /// The complete staged representation was verified during promotion.
    /// The indexer consumes only the bounded text it would otherwise derive again.
    pub(super) fn prepared_search_text(&self, digest: &str) -> Option<Option<(&str, usize)>> {
        self.prepared.iter().find(|b| b.digest == digest).map(|b| {
            b.search_text
                .as_ref()
                .map(|text| (text.as_str(), b.bytes.len()))
        })
    }

    pub(super) fn prepared_bytes(&self, digest: &str) -> KnowledgeResult<Option<&[u8]>> {
        let Some(prepared) = self.prepared.iter().find(|blob| blob.digest == digest) else {
            return Ok(None);
        };
        prepared.confirm()?;
        Ok(Some(&prepared.bytes))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Promotion uses the same publication protocol as ordinary retained
    /// bytes, anchored at the data directory that SQLite admitted.
    pub(crate) fn install_promotion(
        root: &crate::fs::loupist_root::BoundLoupistRoot,
        digest: &str,
        nonce: &str,
        bytes: &[u8],
    ) -> KnowledgeResult<()> {
        validate_digest(digest)?;
        if !generated(nonce, 32) {
            return Err(KnowledgeError::Invalid("invalid promotion nonce"));
        }
        #[cfg(unix)]
        {
            let root = rustix::io::dup(root).map_err(io_error)?;
            let blobs = open_or_create_child(&root, "knowledge-blobs")?;
            Self::write_from_root(&blobs, digest, bytes, Some(nonce))
        }
        #[cfg(windows)]
        {
            let dir = root.path().join("knowledge-blobs");
            let _hold = open_or_create_no_reparse_dir(&dir)?;
            Self {
                root: dir,
                prepared: Vec::new(),
                live_promotion: None,
            }
            .write_file_windows(digest, bytes, Some(nonce))
        }
    }
    pub(crate) fn promotion_exists(
        root: &crate::fs::loupist_root::BoundLoupistRoot,
        digest: &str,
    ) -> KnowledgeResult<bool> {
        match open_promotion(root, digest) {
            Ok(_) => Ok(true),
            Err(KnowledgeError::MissingBytes) => Ok(false),
            Err(KnowledgeError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub(crate) fn unlink_promotion(
        root: &crate::fs::loupist_root::BoundLoupistRoot,
        digest: &str,
        temp: Option<&str>,
    ) -> KnowledgeResult<()> {
        validate_digest(digest)?;
        let name = if let Some(nonce) = temp {
            if !generated(nonce, 32) {
                return Err(KnowledgeError::Invalid("invalid promotion nonce"));
            }
            format!(".{digest}.{nonce}.partial")
        } else {
            digest.to_owned()
        };
        #[cfg(unix)]
        {
            let mut dir = rustix::io::dup(root).map_err(io_error)?;
            for component in ["knowledge-blobs", "sha256", &digest[..2]] {
                dir = match open_existing_child(&dir, component) {
                    Err(KnowledgeError::MissingBytes) => return Ok(()),
                    other => other?,
                };
            }
            match fs::unlinkat(&dir, name.as_str(), AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => sync_dir(&dir),
                Err(e) => Err(io_error(e)),
            }
        }
        #[cfg(windows)]
        {
            let path = root
                .path()
                .join("knowledge-blobs")
                .join("sha256")
                .join(&digest[..2])
                .join(&name);
            let _ancestors = match crate::fs::windows::open_parent_directories_no_reparse(&path) {
                Ok(held) => held,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(e.into()),
            };
            match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.into()),
            }
        }
    }

    #[cfg(any(windows, test))]
    pub fn path_for(&self, digest: &str) -> KnowledgeResult<PathBuf> {
        validate_digest(digest)?;
        Ok(self.root.join("sha256").join(&digest[..2]).join(digest))
    }

    pub(super) fn store(
        &self,
        tx: &Transaction<'_>,
        bytes: &[u8],
        media_type: &str,
        at_ms: i64,
    ) -> KnowledgeResult<String> {
        validate_media_type(media_type)?;
        validate_time(at_ms)?;
        if bytes.len() > MAX_BLOB_BYTES {
            return Err(KnowledgeError::Invalid("blob is too large"));
        }
        // Obtain the database writer before ordinary blob installation too.
        // A cleanup transaction can only unlink an unreferenced promotion
        // while it owns this same writer, including on a deferred connection.
        tx.execute(
            "UPDATE main.knowledge_blobs SET byte_length=byte_length WHERE 0",
            [],
        )?;
        let digest = if let Some(b) = self.prepared.iter().find(|b| b.bytes.as_ref() == bytes) {
            b.confirm()?;
            let claimed:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM main.app_settings a,json_each(a.data_json,'$.promotions') p
                WHERE a.id=?1 AND json_extract(a.data_json,'$.phase') IN ('published','live_promotion') AND p.value=?2)",
                params![b.charge,b.digest],|r|r.get(0))?;
            if !claimed {
                return Err(KnowledgeError::Invalid("prepared Source claim expired"));
            }
            b.digest.clone()
        } else {
            let digest = digest_bytes(bytes);
            self.write_file(&digest, bytes)?;
            digest
        };
        let existing: Option<i64> = tx
            .query_row(
                "SELECT byte_length FROM knowledge_blobs WHERE digest = ?1",
                [&digest],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(length) = existing {
            if length as usize != bytes.len() {
                return Err(KnowledgeError::DigestMismatch);
            }
            return Ok(digest);
        }
        tx.execute(
            "INSERT INTO knowledge_blobs (digest, byte_length, media_type, created_at_ms)
             VALUES (?1, ?2, ?3, ?4)",
            params![digest, bytes.len() as i64, media_type, at_ms],
        )?;
        Ok(digest)
    }

    pub(super) fn read(&self, digest: &str) -> KnowledgeResult<Vec<u8>> {
        self.read_file(digest)
    }

    pub(super) fn write_file(&self, digest: &str, bytes: &[u8]) -> KnowledgeResult<()> {
        #[cfg(unix)]
        {
            self.write_file_unix(digest, bytes)
        }
        #[cfg(windows)]
        {
            return self.write_file_windows(digest, bytes, None);
        }
    }

    #[cfg(unix)]
    fn write_file_unix(&self, digest: &str, bytes: &[u8]) -> KnowledgeResult<()> {
        let root = open_root(&self.root)?;
        Self::write_from_root(&root, digest, bytes, None)
    }

    #[cfg(unix)]
    fn write_from_root(
        root: &OwnedFd,
        digest: &str,
        bytes: &[u8],
        nonce: Option<&str>,
    ) -> KnowledgeResult<()> {
        validate_digest(digest)?;
        if bytes.len() > MAX_BLOB_BYTES {
            return Err(KnowledgeError::Invalid("blob is too large"));
        }
        let sha = open_or_create_child(root, "sha256")?;
        let shard = open_or_create_child(&sha, &digest[..2])?;
        sync_dir(&sha)?;
        if let Some(existing) = read_named(&shard, digest)? {
            if digest_bytes(&existing) != digest {
                return Err(KnowledgeError::DigestMismatch);
            }
            return Ok(());
        }
        let temp_name = promotion_temp(digest, nonce);
        let temp = c_name(&temp_name)?;
        let final_name = c_name(digest)?;
        let mut cleanup = TempFile {
            directory: &shard,
            name: temp.clone(),
            armed: false,
        };
        let file_fd = match fs::openat(
            &shard,
            &temp,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        ) {
            Ok(fd) => fd,
            Err(Errno::LOOP) | Err(Errno::NOTDIR) => {
                return Err(KnowledgeError::Invalid("blob path is untrusted"));
            }
            Err(error) => return Err(io_error(error)),
        };
        cleanup.armed = true;
        fs::fchmod(&file_fd, Mode::RUSR | Mode::WUSR).map_err(io_error)?;
        {
            let mut file = File::from(file_fd);
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        match fs::linkat(&shard, &temp, &shard, &final_name, AtFlags::empty()) {
            Ok(()) => {
                cleanup.armed = false;
                let _ = fs::unlinkat(&shard, &temp, AtFlags::empty());
            }
            Err(Errno::EXIST) => {
                let existing = read_named(&shard, digest)?.ok_or(KnowledgeError::DigestMismatch)?;
                if digest_bytes(&existing) != digest {
                    return Err(KnowledgeError::DigestMismatch);
                }
                return sync_dir(&shard);
            }
            Err(Errno::LOOP) | Err(Errno::NOTDIR) => {
                return Err(KnowledgeError::Invalid("blob path is untrusted"));
            }
            Err(error) => return Err(io_error(error)),
        }
        let stored = read_named(&shard, digest)?.ok_or(KnowledgeError::MissingBytes)?;
        if digest_bytes(&stored) != digest {
            let _ = fs::unlinkat(&shard, &final_name, AtFlags::empty());
            return Err(KnowledgeError::DigestMismatch);
        }
        sync_dir(&shard)
    }

    fn read_file(&self, digest: &str) -> KnowledgeResult<Vec<u8>> {
        #[cfg(unix)]
        {
            self.read_file_unix(digest)
        }
        #[cfg(windows)]
        {
            return self.read_file_windows(digest);
        }
    }

    #[cfg(unix)]
    fn read_file_unix(&self, digest: &str) -> KnowledgeResult<Vec<u8>> {
        validate_digest(digest)?;
        let root = open_root(&self.root)?;
        let sha = open_existing_child(&root, "sha256")?;
        let shard = open_existing_child(&sha, &digest[..2])?;
        let bytes = read_named(&shard, digest)?.ok_or(KnowledgeError::MissingBytes)?;
        if digest_bytes(&bytes) != digest {
            return Err(KnowledgeError::DigestMismatch);
        }
        Ok(bytes)
    }

    #[cfg(windows)]
    fn write_file_windows(
        &self,
        digest: &str,
        bytes: &[u8],
        nonce: Option<&str>,
    ) -> KnowledgeResult<()> {
        validate_digest(digest)?;
        if bytes.len() > MAX_BLOB_BYTES {
            return Err(KnowledgeError::Invalid("blob is too large"));
        }
        let path = self.path_for(digest)?;
        let pinned = pin_windows_blob_directories(&self.root, digest)?;
        if let Ok(existing) = read_regular(&path) {
            if digest_bytes(&existing) != digest {
                return Err(KnowledgeError::DigestMismatch);
            }
            return pinned.confirm();
        }
        let temp = pinned.shard_path.join(promotion_temp(digest, nonce));
        let mut cleanup = WindowsTempFile {
            path: temp.clone(),
            armed: false,
        };
        {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            crate::fs::windows::add_open_reparse_point_flag(&mut options);
            let mut file = options.open(&temp)?;
            cleanup.armed = true;
            if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
                return Err(error.into());
            }
        }
        if let Err(error) = crate::fs::windows::move_file_no_replace(&temp, &path) {
            cleanup.remove();
            let existing = read_regular(&path).map_err(|_| {
                KnowledgeError::Io(std::io::Error::new(
                    error.kind(),
                    "blob replace did not land",
                ))
            })?;
            if digest_bytes(&existing) != digest {
                return Err(KnowledgeError::DigestMismatch);
            }
            return pinned.confirm();
        }
        cleanup.armed = false;
        let stored = read_regular(&path)?;
        if digest_bytes(&stored) != digest {
            let _ = std::fs::remove_file(&path);
            return Err(KnowledgeError::DigestMismatch);
        }
        pinned.confirm()
    }

    #[cfg(windows)]
    fn read_file_windows(&self, digest: &str) -> KnowledgeResult<Vec<u8>> {
        validate_digest(digest)?;
        let path = self.path_for(digest)?;
        let parent = path
            .parent()
            .ok_or(KnowledgeError::Invalid("blob path is invalid"))?;
        let ancestors = crate::fs::windows::open_parent_directories_no_reparse(&path)
            .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
        let root = crate::fs::windows::open_directory_no_reparse(&self.root)
            .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
        let root_id = crate::fs::windows::filesystem_identity(&root)
            .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
        let shard = crate::fs::windows::open_directory_no_reparse(parent)
            .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
        let shard_id = crate::fs::windows::filesystem_identity(&shard)
            .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
        let bytes = read_regular(&path)?;
        if digest_bytes(&bytes) != digest {
            return Err(KnowledgeError::DigestMismatch);
        }
        confirm_windows_identity(&self.root, &root_id, parent, &shard_id)?;
        drop(ancestors);
        drop(root);
        drop(shard);
        Ok(bytes)
    }
}

#[cfg(windows)]
struct PinnedWindowsBlobDirs {
    _ancestors: Vec<File>,
    _root: File,
    root_id: crate::domain::RootFilesystemIdentity,
    _sha: File,
    _shard: File,
    shard_id: crate::domain::RootFilesystemIdentity,
    root_path: PathBuf,
    shard_path: PathBuf,
}

#[cfg(windows)]
impl PinnedWindowsBlobDirs {
    fn confirm(&self) -> KnowledgeResult<()> {
        confirm_windows_identity(
            &self.root_path,
            &self.root_id,
            &self.shard_path,
            &self.shard_id,
        )
    }
}

#[cfg(windows)]
fn pin_windows_blob_directories(
    root: &Path,
    digest: &str,
) -> KnowledgeResult<PinnedWindowsBlobDirs> {
    let ancestors = crate::fs::windows::open_parent_directories_no_reparse(root)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let root_file = crate::fs::windows::open_directory_no_reparse(root)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let root_id = crate::fs::windows::filesystem_identity(&root_file)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let sha_path = root.join("sha256");
    let sha = open_or_create_no_reparse_dir(&sha_path)?;
    let shard_path = sha_path.join(&digest[..2]);
    let shard = open_or_create_no_reparse_dir(&shard_path)?;
    let shard_id = crate::fs::windows::filesystem_identity(&shard)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let observed_root = crate::fs::windows::filesystem_identity(&root_file)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    if observed_root != root_id {
        return Err(KnowledgeError::Invalid("blob path is untrusted"));
    }
    Ok(PinnedWindowsBlobDirs {
        _ancestors: ancestors,
        _root: root_file,
        root_id,
        _sha: sha,
        _shard: shard,
        shard_id,
        root_path: root.to_path_buf(),
        shard_path,
    })
}

#[cfg(windows)]
fn open_or_create_no_reparse_dir(path: &Path) -> KnowledgeResult<File> {
    match crate::fs::windows::open_directory_no_reparse(path) {
        Ok(file) => Ok(file),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match std::fs::create_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            crate::fs::windows::open_directory_no_reparse(path)
                .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))
        }
        Err(_) => Err(KnowledgeError::Invalid("blob path is untrusted")),
    }
}

#[cfg(windows)]
struct WindowsTempFile {
    path: PathBuf,
    armed: bool,
}

#[cfg(windows)]
impl WindowsTempFile {
    fn remove(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
            self.armed = false;
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsTempFile {
    fn drop(&mut self) {
        self.remove();
    }
}

#[cfg(windows)]
fn confirm_windows_identity(
    root: &Path,
    root_id: &crate::domain::RootFilesystemIdentity,
    shard: &Path,
    shard_id: &crate::domain::RootFilesystemIdentity,
) -> KnowledgeResult<()> {
    let root = crate::fs::windows::open_directory_no_reparse(root)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let shard = crate::fs::windows::open_directory_no_reparse(shard)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let observed_root = crate::fs::windows::filesystem_identity(&root)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    let observed_shard = crate::fs::windows::filesystem_identity(&shard)
        .map_err(|_| KnowledgeError::Invalid("blob path is untrusted"))?;
    if &observed_root != root_id || &observed_shard != shard_id {
        return Err(KnowledgeError::Invalid("blob path is untrusted"));
    }
    Ok(())
}

#[cfg(windows)]
fn read_regular(path: &Path) -> KnowledgeResult<Vec<u8>> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    crate::fs::windows::add_open_reparse_point_flag(&mut options);
    let mut file = options
        .open(path)
        .map_err(|_| KnowledgeError::MissingBytes)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || crate::fs::windows::metadata_is_reparse(&metadata) {
        return Err(KnowledgeError::Invalid("blob path is untrusted"));
    }
    if metadata.len() > MAX_BLOB_BYTES as u64 {
        return Err(KnowledgeError::Invalid("blob is too large"));
    }
    let mut bytes = Vec::new();
    Read::take(&mut file, MAX_BLOB_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(KnowledgeError::Invalid("blob is too large"));
    }
    Ok(bytes)
}

#[cfg(unix)]
struct TempFile<'a> {
    directory: &'a OwnedFd,
    name: CString,
    armed: bool,
}

#[cfg(unix)]
impl Drop for TempFile<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::unlinkat(self.directory, &self.name, AtFlags::empty());
        }
    }
}

#[cfg(unix)]
fn open_root(path: &Path) -> KnowledgeResult<OwnedFd> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(KnowledgeError::Invalid("blob path is untrusted"));
    }
    match fs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => Ok(fd),
        Err(Errno::LOOP) | Err(Errno::NOTDIR) => {
            Err(KnowledgeError::Invalid("blob path is untrusted"))
        }
        Err(error) => Err(io_error(error)),
    }
}

#[cfg(unix)]
fn open_or_create_child(parent: &OwnedFd, name: &str) -> KnowledgeResult<OwnedFd> {
    let child = c_name(name)?;
    match open_directory(parent, &child) {
        Ok(fd) => Ok(fd),
        Err(KnowledgeError::MissingBytes) => {
            match fs::mkdirat(parent, &child, Mode::RUSR | Mode::WUSR | Mode::XUSR) {
                Ok(()) => {}
                Err(Errno::EXIST) => {}
                Err(Errno::LOOP) | Err(Errno::NOTDIR) => {
                    return Err(KnowledgeError::Invalid("blob path is untrusted"));
                }
                Err(error) => return Err(io_error(error)),
            }
            sync_dir(parent)?;
            open_directory(parent, &child)
        }
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn open_existing_child(parent: &OwnedFd, name: &str) -> KnowledgeResult<OwnedFd> {
    open_directory(parent, &c_name(name)?)
}

#[cfg(unix)]
fn open_directory(parent: &OwnedFd, name: &CString) -> KnowledgeResult<OwnedFd> {
    match fs::openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => Ok(fd),
        Err(Errno::NOENT) => Err(KnowledgeError::MissingBytes),
        Err(Errno::LOOP) | Err(Errno::NOTDIR) => {
            Err(KnowledgeError::Invalid("blob path is untrusted"))
        }
        Err(error) => Err(io_error(error)),
    }
}

#[cfg(unix)]
fn read_named(directory: &OwnedFd, name: &str) -> KnowledgeResult<Option<Vec<u8>>> {
    let child = c_name(name)?;
    let fd = match fs::openat(
        directory,
        &child,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => return Ok(None),
        Err(Errno::LOOP) | Err(Errno::NOTDIR) => {
            return Err(KnowledgeError::Invalid("blob path is untrusted"));
        }
        Err(error) => return Err(io_error(error)),
    };
    let mut file = File::from(fd);
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(KnowledgeError::Invalid("blob path is untrusted"));
    }
    if metadata.len() > MAX_BLOB_BYTES as u64 {
        return Err(KnowledgeError::Invalid("blob is too large"));
    }
    let mut bytes = Vec::new();
    Read::take(&mut file, MAX_BLOB_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(KnowledgeError::Invalid("blob is too large"));
    }
    Ok(Some(bytes))
}

#[cfg(unix)]
fn sync_dir(directory: &impl AsFd) -> KnowledgeResult<()> {
    fs::fsync(directory).map_err(io_error)
}

#[cfg(unix)]
fn effective_uid() -> libc::uid_t {
    // SAFETY: geteuid has no arguments or preconditions.
    unsafe { libc::geteuid() }
}

#[cfg(unix)]
fn c_name(name: &str) -> KnowledgeResult<CString> {
    CString::new(name).map_err(|_| KnowledgeError::Invalid("blob path is invalid"))
}

#[cfg(unix)]
fn io_error(error: Errno) -> KnowledgeError {
    KnowledgeError::Io(std::io::Error::from(error))
}

#[cfg(all(windows, test))]
mod windows_tests {
    use super::*;

    fn sample() -> (Vec<u8>, String) {
        let bytes = b"secret".to_vec();
        let digest = digest_bytes(&bytes);
        (bytes, digest)
    }

    #[test]
    fn mismatched_write_leaves_no_partial() {
        let temporary = tempfile::tempdir().unwrap();
        let store = BlobStore::open(temporary.path().join("blobs")).unwrap();
        let digest = "ab".repeat(32);
        let error = store.write_file(&digest, b"not-the-digest").unwrap_err();
        assert!(matches!(error, KnowledgeError::DigestMismatch));
        let shard = temporary.path().join("blobs").join("sha256").join("ab");
        let leftovers = std::fs::read_dir(&shard)
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn sha256_junction_does_not_create_a_shard_outside_the_root() {
        use std::os::windows::fs::symlink_dir;

        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("blobs");
        let outside = temporary.path().join("outside");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        if let Err(error) = symlink_dir(&outside, root.join("sha256")) {
            if error.kind() == std::io::ErrorKind::PermissionDenied {
                return;
            }
            panic!("failed to create test reparse point: {error}");
        }
        let store = BlobStore::open(&root).unwrap();
        let (bytes, digest) = sample();
        assert!(store.write_file(&digest, &bytes).is_err());
        assert!(std::fs::read_dir(&outside).unwrap().next().is_none());
        assert!(store.read_file(&digest).is_err());
    }

    #[test]
    fn read_rejects_bytes_reached_through_a_sha256_junction() {
        use std::os::windows::fs::symlink_dir;

        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("blobs");
        let outside = temporary.path().join("outside");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let (bytes, digest) = sample();
        let shard = outside.join(&digest[..2]);
        std::fs::create_dir(&shard).unwrap();
        std::fs::write(shard.join(&digest), &bytes).unwrap();
        if let Err(error) = symlink_dir(&outside, root.join("sha256")) {
            if error.kind() == std::io::ErrorKind::PermissionDenied {
                return;
            }
            panic!("failed to create test reparse point: {error}");
        }
        let store = BlobStore::open(&root).unwrap();
        assert!(store.read_file(&digest).is_err());
        assert_eq!(std::fs::read(shard.join(&digest)).unwrap(), bytes);
    }
}

/// Descriptor-relative private staging. All callers supply generated path
/// components; no locator from a manifest is interpreted as a file name.
pub(crate) struct PendingDir {
    #[cfg(unix)]
    fd: OwnedFd,
    #[cfg(windows)]
    handles: Vec<File>,
    #[cfg(windows)]
    path: PathBuf,
}

impl PendingDir {
    pub(crate) fn owner(
        bound: &crate::fs::loupist_root::BoundLoupistRoot,
        token: &str,
        create: bool,
    ) -> KnowledgeResult<Option<Self>> {
        if !generated(token, 64) {
            return Err(KnowledgeError::Invalid("invalid pending owner token"));
        }
        #[cfg(unix)]
        let mut dir = Self {
            fd: rustix::io::dup(bound).map_err(io_error)?,
        };
        #[cfg(windows)]
        let mut dir = Self {
            handles: vec![crate::fs::windows::open_directory_no_reparse(bound.path())?],
            path: bound.path().to_path_buf(),
        };
        for part in ["knowledge-blobs", "pending-v1", token] {
            let Some(child) = dir.child(part, create)? else {
                return Ok(None);
            };
            dir = child;
        }
        Ok(Some(dir))
    }

    fn child(&self, name: &str, create: bool) -> KnowledgeResult<Option<Self>> {
        #[cfg(unix)]
        {
            let result = if create {
                open_or_create_child(&self.fd, name)
            } else {
                open_existing_child(&self.fd, name)
            };
            let fd = match result {
                Ok(fd) => fd,
                Err(KnowledgeError::MissingBytes) => return Ok(None),
                Err(error) => return Err(error),
            };
            let stat = fs::fstat(&fd).map_err(io_error)?;
            if stat.st_mode & 0o077 != 0 || stat.st_uid != effective_uid() {
                return Err(KnowledgeError::Invalid("pending directory is not private"));
            }
            Ok(Some(Self { fd }))
        }
        #[cfg(windows)]
        {
            let path = self.path.join(name);
            let child = if create {
                open_or_create_no_reparse_dir(&path)?
            } else {
                match crate::fs::windows::open_directory_no_reparse(&path) {
                    Ok(handle) => handle,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(e) => return Err(e.into()),
                }
            };
            let mut handles = self
                .handles
                .iter()
                .map(File::try_clone)
                .collect::<std::io::Result<Vec<_>>>()?;
            handles.push(child);
            Ok(Some(Self { path, handles }))
        }
    }

    pub(crate) fn thread(&self, token: &str, create: bool) -> KnowledgeResult<Option<Self>> {
        if !generated(token, 64) {
            return Err(KnowledgeError::Invalid("invalid pending thread token"));
        }
        self.child(token, create)
    }

    pub(crate) fn names(&self, threads: bool) -> KnowledgeResult<Vec<String>> {
        let mut names = Vec::new();
        let mut keep = |name: &str| {
            if (threads && generated(name, 64))
                || (!threads && generated(name.strip_suffix(".partial").unwrap_or(name), 32))
            {
                names.push(name.to_owned());
            }
        };
        #[cfg(unix)]
        for entry in fs::Dir::read_from(&self.fd).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if let Ok(name) = entry.file_name().to_str() {
                keep(name);
            }
        }
        #[cfg(windows)]
        for entry in std::fs::read_dir(&self.path)? {
            if let Some(name) = entry?.file_name().to_str() {
                keep(name);
            }
        }
        Ok(names)
    }

    pub(crate) fn write(&self, nonce: &str, bytes: &[u8]) -> KnowledgeResult<()> {
        if !generated(nonce, 32) || bytes.len() > crate::store::pending_save::MAX_BYTES {
            return Err(KnowledgeError::Invalid("invalid pending payload"));
        }
        let temp = format!("{nonce}.partial");
        #[cfg(unix)]
        let mut file = File::from(
            fs::openat(
                &self.fd,
                temp.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(io_error)?,
        );
        #[cfg(windows)]
        let mut file = {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            crate::fs::windows::add_open_reparse_point_flag(&mut options);
            options.open(self.path.join(&temp))?
        };
        file.write_all(bytes)?;
        #[cfg(test)]
        crate::pending_crash_probe::at("temp_written");
        file.sync_all()?;
        #[cfg(test)]
        crate::pending_crash_probe::at("file_synced");
        drop(file);
        #[cfg(unix)]
        {
            fs::linkat(&self.fd, temp.as_str(), &self.fd, nonce, AtFlags::empty())
                .map_err(io_error)?;
            #[cfg(test)]
            crate::pending_crash_probe::at("published_name");
            fs::unlinkat(&self.fd, temp.as_str(), AtFlags::empty()).map_err(io_error)?;
            sync_dir(&self.fd)?;
        }
        #[cfg(windows)]
        crate::fs::windows::move_file_no_replace(&self.path.join(temp), &self.path.join(nonce))?;
        #[cfg(test)]
        crate::pending_crash_probe::at("dir_synced");
        Ok(())
    }

    pub(crate) fn read(
        &self,
        nonce: &str,
        length: usize,
        digest: &str,
    ) -> KnowledgeResult<Vec<u8>> {
        if !generated(nonce, 32) || length > crate::store::pending_save::MAX_BYTES {
            return Err(KnowledgeError::Invalid("invalid pending payload"));
        }
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::MetadataExt;
            let fd = fs::openat(
                &self.fd,
                nonce,
                OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(|e| {
                if e == Errno::NOENT {
                    KnowledgeError::MissingBytes
                } else {
                    io_error(e)
                }
            })?;
            let file = File::from(fd);
            let stat = file.metadata()?;
            if stat.mode() & 0o077 != 0 || stat.uid() != effective_uid() || stat.nlink() != 1 {
                return Err(KnowledgeError::Invalid("pending file is not private"));
            }
            file
        };
        #[cfg(windows)]
        let file = crate::fs::windows::open_regular_no_reparse(&self.path.join(nonce))?;
        let stat = file.metadata()?;
        if !stat.is_file() || stat.len() != length as u64 {
            return Err(KnowledgeError::DigestMismatch);
        }
        let mut bytes = Vec::with_capacity(length);
        file.take(length as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() != length || digest_bytes(&bytes) != digest {
            return Err(KnowledgeError::DigestMismatch);
        }
        Ok(bytes)
    }

    pub(crate) fn unlink(&self, name: &str) -> KnowledgeResult<()> {
        if !generated(name.strip_suffix(".partial").unwrap_or(name), 32) {
            return Err(KnowledgeError::Invalid("invalid pending cleanup name"));
        }
        #[cfg(unix)]
        {
            match fs::unlinkat(&self.fd, name, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => sync_dir(&self.fd),
                Err(e) => Err(io_error(e)),
            }
        }
        #[cfg(windows)]
        match std::fs::remove_file(self.path.join(name)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}

fn promotion_temp(digest: &str, nonce: Option<&str>) -> String {
    match nonce {
        Some(n) => format!(".{digest}.{n}.partial"),
        None => format!(".{digest}.{}.partial", uuid::Uuid::new_v4().simple()),
    }
}

fn generated(name: &str, len: usize) -> bool {
    name.len() == len
        && name
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
