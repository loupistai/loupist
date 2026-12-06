//! Bounded waits for native credential calls. A timed-out native operation
//! still owns its item until the operating system and its completion finish.

use std::{
    cell::Cell,
    collections::{btree_map::Entry, BTreeMap},
    sync::{mpsc, Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};

use crate::runs::maintenance::{ActivityLease, MaintenanceActivityKind, MaintenanceCoordinator};

pub(crate) const TIMEOUT: Duration = Duration::from_secs(30);
/// How long a read waits for its turn while another operation holds its item.
/// A keychain read answers in milliseconds unless macOS is asking the user.
pub(crate) const READ_TURN_WAIT: Duration = Duration::from_secs(5);

thread_local! {
    static DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
}

/// Validate immediately before starting a native write or delete. A read in a
/// compound operation may have consumed the caller's entire wait budget.
pub(crate) fn check_mutation_deadline() -> Result<(), KeychainError> {
    if DEADLINE
        .get()
        .is_some_and(|deadline| Instant::now() >= deadline)
    {
        return Err(KeychainError::Unavailable);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum KeychainError {
    #[error("a keychain operation is still pending for this item")]
    Busy,
    #[error("the keychain is unavailable")]
    Unavailable,
    #[error("the keychain operation timed out")]
    TimedOut,
    #[error("Loupist is installing an update")]
    UpdateInstalling,
}

impl KeychainError {
    pub(crate) fn command_error(self) -> crate::app::CommandError {
        let (kind, message) = match self {
            Self::UpdateInstalling => return crate::app::CommandError::new(
                crate::app::CommandErrorCode::MaintenanceActive,
                "Loupist is installing an update; wait for the restart before starting new work",
            ),
            Self::Busy => (
                "keychain_busy",
                if cfg!(windows) {
                    "A saved-key operation is still in progress."
                } else {
                    "A saved-key operation is still waiting for macOS."
                },
            ),
            Self::Unavailable | Self::TimedOut => (
                "keychain_unavailable",
                if cfg!(windows) {
                    "Windows Credential Manager did not respond in time."
                } else {
                    "The Keychain did not respond in time."
                },
            ),
        };
        crate::app::CommandError::with_detail(
            crate::app::CommandErrorCode::CredentialUnavailable,
            message,
            serde_json::json!({ "kind": kind }),
        )
    }
}

#[derive(Clone, Eq, PartialEq, Ord, PartialOrd)]
struct Item {
    service: &'static str,
    account: String,
}

/// What holds an item. One operation at a time touches the native item:
/// parallel reads would stack macOS prompts, so a read waits its turn.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Holder {
    /// A read; `timed_out` when its caller stopped waiting before macOS answered.
    Read { timed_out: bool },
    /// A change, a presence probe or another compound operation.
    Exclusive,
}

fn pending() -> &'static Mutex<BTreeMap<Item, Holder>> {
    static PENDING: OnceLock<Mutex<BTreeMap<Item, Holder>>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

/// Signalled whenever an item is released, for reads waiting their turn.
fn released() -> &'static Condvar {
    static RELEASED: Condvar = Condvar::new();
    &RELEASED
}

struct Reservation {
    item: Item,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut pending) = pending().lock() {
            pending.remove(&self.item);
        }
        released().notify_all();
    }
}

pub(crate) struct KeychainOperation(Arc<Reservation>);

impl KeychainOperation {
    pub(crate) fn pending(service: &'static str, account: String) -> Result<bool, KeychainError> {
        let item = Item { service, account };
        Ok(pending()
            .lock()
            .map_err(|_| KeychainError::Unavailable)?
            .contains_key(&item))
    }

    pub(crate) fn read_timed_out(service: &'static str, account: String) -> bool {
        pending().lock().is_ok_and(|pending| {
            pending.get(&Item { service, account }) == Some(&Holder::Read { timed_out: true })
        })
    }

    /// Exclusive use of an item: a change, or work that must not interleave
    /// with any other operation on it. Fails at once when the item is held.
    pub(crate) fn begin(service: &'static str, account: String) -> Result<Self, KeychainError> {
        let item = Item { service, account };
        let mut pending = pending().lock().map_err(|_| KeychainError::Unavailable)?;
        let Entry::Vacant(slot) = pending.entry(item.clone()) else {
            return Err(KeychainError::Busy);
        };
        slot.insert(Holder::Exclusive);
        Ok(Self(Arc::new(Reservation { item })))
    }

    /// A read. Another read or a short operation on the same item is waited
    /// for, up to `READ_TURN_WAIT`, instead of failing: Pi runs tool calls in
    /// parallel and several may read one key. Busy means a change is still in
    /// progress; Unavailable means macOS has not answered an earlier read.
    pub(crate) fn begin_read(
        service: &'static str,
        account: String,
    ) -> Result<Self, KeychainError> {
        Self::begin_read_within(service, account, READ_TURN_WAIT)
    }

    fn begin_read_within(
        service: &'static str,
        account: String,
        wait: Duration,
    ) -> Result<Self, KeychainError> {
        let item = Item { service, account };
        let deadline = Instant::now() + wait;
        let mut pending = pending().lock().map_err(|_| KeychainError::Unavailable)?;
        loop {
            let holder = match pending.get(&item) {
                None => {
                    pending.insert(item.clone(), Holder::Read { timed_out: false });
                    return Ok(Self(Arc::new(Reservation { item })));
                }
                // A read whose caller gave up is still with macOS (often a prompt).
                Some(Holder::Read { timed_out: true }) => return Err(KeychainError::Unavailable),
                Some(holder) => *holder,
            };
            let now = Instant::now();
            if now >= deadline {
                return Err(match holder {
                    Holder::Exclusive => KeychainError::Busy,
                    Holder::Read { .. } => KeychainError::Unavailable,
                });
            }
            pending = released()
                .wait_timeout(pending, deadline - now)
                .map_err(|_| KeychainError::Unavailable)?
                .0;
        }
    }

    pub(crate) fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, KeychainError> {
        self.read_with_timeout(TIMEOUT, work)
    }

    pub(crate) fn read_with_timeout<T: Send + 'static>(
        &self,
        timeout: Duration,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, KeychainError> {
        let result = self.wait(timeout, None, work);
        // The worker releases the reservation only after it has published the
        // actual result. Keep this transient marker off the durable record.
        if matches!(result, Err(KeychainError::TimedOut)) {
            let mut pending = pending().lock().map_err(|_| KeychainError::Unavailable)?;
            // Only while the worker still holds the item; it may have just finished.
            if let Some(holder) = pending.get_mut(&self.0.item) {
                *holder = Holder::Read { timed_out: true };
            }
        }
        result
    }

    /// Presence timeouts do not imply a pending read of secret data.
    pub(crate) fn probe<T: Send + 'static>(
        &self,
        timeout: Duration,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, KeychainError> {
        self.wait(timeout, None, work)
    }

    pub(crate) fn mutate<T: Send + 'static>(
        &self,
        maintenance: &MaintenanceCoordinator,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, KeychainError> {
        self.mutate_with_timeout(maintenance, TIMEOUT, work)
    }

    pub(crate) fn mutate_with_timeout<T: Send + 'static>(
        &self,
        maintenance: &MaintenanceCoordinator,
        timeout: Duration,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, KeychainError> {
        let activity = maintenance
            .admit_kind(MaintenanceActivityKind::KeychainMutation)
            .map_err(|error| {
                if error.code == crate::app::CommandErrorCode::MaintenanceActive {
                    KeychainError::UpdateInstalling
                } else {
                    KeychainError::Unavailable
                }
            })?;
        self.wait(timeout, Some(activity), work)
    }

    fn wait<T: Send + 'static>(
        &self,
        timeout: Duration,
        activity: Option<ActivityLease>,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, KeychainError> {
        // Dropping the receiver cannot cancel a system call. The worker still
        // reconciles its durable outcome before releasing the item or update.
        let reservation = Arc::clone(&self.0);
        let deadline = Instant::now() + timeout;
        let (send, receive) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("loupist-keychain".into())
            .spawn(move || {
                DEADLINE.set(Some(deadline));
                let value = work();
                drop(activity);
                drop(reservation);
                let _ = send.send(value);
            })
            .map_err(|_| KeychainError::Unavailable)?;
        receive
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => KeychainError::TimedOut,
                mpsc::RecvTimeoutError::Disconnected => KeychainError::Unavailable,
            })
    }
}

#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    any(target_os = "macos", windows)
))]
pub(crate) fn delete_entry(entry: keyring::Entry) -> Result<(), KeychainError> {
    match entry.delete_credential() {
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(KeychainError::Unavailable),
        Ok(()) => {
            // The pinned macOS backend does not return the status of the
            // actual delete after lookup. Do not attest success until absent.
            #[cfg(target_os = "macos")]
            if !matches!(entry.get_password(), Err(keyring::Error::NoEntry)) {
                return Err(KeychainError::Unavailable);
            }
            Ok(())
        }
    }
}

/// Chunked UTF-8 credential blob storage for Windows Credential Manager, which
/// enforces a 2,560-byte limit per Generic credential and rejects UTF-16LE JSON
/// payloads above ~1,280 ASCII characters.
#[cfg(any(test, all(windows, not(any(debug_assertions, feature = "webdriver")))))]
pub(crate) mod blob_store {
    use sha2::{Digest, Sha256};

    const SINGLE_MAGIC: &[u8; 4] = b"LP1\0";
    const CHUNKED_MAGIC: &[u8; 4] = b"LP2\0";
    // Keep headroom below Windows CRED_MAX_CREDENTIAL_BLOB_SIZE (2,560 bytes).
    const MAX_CHUNK_PAYLOAD: usize = 2500;
    const MAX_CHUNKS: usize = 64;

    pub(crate) enum StoreReadError {
        Missing,
        Failed,
    }

    pub(crate) trait RawSecretStore {
        fn read_raw(&self, account: &str) -> Result<Vec<u8>, StoreReadError>;
        fn write_raw(&mut self, account: &str, bytes: &[u8]) -> Result<(), ()>;
        fn delete_raw(&mut self, account: &str) -> Result<(), ()>;
    }

    #[cfg(all(windows, not(any(debug_assertions, test, feature = "webdriver"))))]
    struct KeyringStore {
        service: &'static str,
    }

    #[cfg(all(windows, not(any(debug_assertions, test, feature = "webdriver"))))]
    impl RawSecretStore for KeyringStore {
        fn read_raw(&self, account: &str) -> Result<Vec<u8>, StoreReadError> {
            let entry =
                keyring::Entry::new(self.service, account).map_err(|_| StoreReadError::Failed)?;
            match entry.get_secret() {
                Ok(bytes) => Ok(bytes),
                Err(keyring::Error::NoEntry) => Err(StoreReadError::Missing),
                Err(_) => Err(StoreReadError::Failed),
            }
        }

        fn write_raw(&mut self, account: &str, bytes: &[u8]) -> Result<(), ()> {
            keyring::Entry::new(self.service, account)
                .map_err(|_| ())?
                .set_secret(bytes)
                .map_err(|_| ())
        }

        fn delete_raw(&mut self, account: &str) -> Result<(), ()> {
            let entry = keyring::Entry::new(self.service, account).map_err(|_| ())?;
            super::delete_entry(entry).map_err(|_| ())
        }
    }

    fn chunk_account(account: &str, index: usize) -> String {
        format!("{account}#chunk-{index}")
    }

    fn parse_chunk_count(raw: &[u8]) -> Option<(usize, [u8; 32])> {
        let rest = raw.strip_prefix(CHUNKED_MAGIC)?;
        if rest.len() != 34 {
            return None;
        }
        let count = u16::from_le_bytes([rest[0], rest[1]]) as usize;
        if count == 0 || count > MAX_CHUNKS {
            return None;
        }
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&rest[2..34]);
        Some((count, digest))
    }

    fn decode_legacy_utf16_or_utf8(raw: &[u8]) -> Result<String, ()> {
        if raw.len().is_multiple_of(2) {
            let units: Vec<u16> = raw
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            if let Ok(text) = String::from_utf16(&units) {
                return Ok(text);
            }
        }
        String::from_utf8(raw.to_vec()).map_err(|_| ())
    }

    pub(crate) fn load_with(
        store: &impl RawSecretStore,
        account: &str,
    ) -> Result<Option<String>, ()> {
        let raw = match store.read_raw(account) {
            Ok(raw) => raw,
            Err(StoreReadError::Missing) => return Ok(None),
            Err(StoreReadError::Failed) => return Err(()),
        };
        if let Some(rest) = raw.strip_prefix(SINGLE_MAGIC) {
            return String::from_utf8(rest.to_vec()).map(Some).map_err(|_| ());
        }
        if let Some((count, expected_digest)) = parse_chunk_count(&raw) {
            let mut assembled = Vec::with_capacity(count * MAX_CHUNK_PAYLOAD);
            for index in 0..count {
                let chunk = store
                    .read_raw(&chunk_account(account, index))
                    .map_err(|_| ())?;
                assembled.extend_from_slice(&chunk);
            }
            if Sha256::digest(&assembled).as_slice() != expected_digest {
                return Err(());
            }
            return String::from_utf8(assembled).map(Some).map_err(|_| ());
        }
        if raw.starts_with(CHUNKED_MAGIC) {
            return Err(());
        }
        decode_legacy_utf16_or_utf8(&raw).map(Some)
    }

    pub(crate) fn save_with(
        store: &mut impl RawSecretStore,
        account: &str,
        text: &str,
    ) -> Result<(), ()> {
        let bytes = text.as_bytes();
        let previous_chunks = match store.read_raw(account) {
            Ok(raw) => parse_chunk_count(&raw).map(|(count, _)| count).unwrap_or(0),
            Err(StoreReadError::Missing) => 0,
            Err(StoreReadError::Failed) => return Err(()),
        };
        let new_chunks = if bytes.len() <= MAX_CHUNK_PAYLOAD {
            let mut single = Vec::with_capacity(SINGLE_MAGIC.len() + bytes.len());
            single.extend_from_slice(SINGLE_MAGIC);
            single.extend_from_slice(bytes);
            store.write_raw(account, &single)?;
            0
        } else {
            let chunks: Vec<&[u8]> = bytes.chunks(MAX_CHUNK_PAYLOAD).collect();
            if chunks.len() > MAX_CHUNKS {
                return Err(());
            }
            for (index, chunk) in chunks.iter().enumerate() {
                store.write_raw(&chunk_account(account, index), chunk)?;
            }
            let digest = Sha256::digest(bytes);
            let mut header = Vec::with_capacity(CHUNKED_MAGIC.len() + 2 + 32);
            header.extend_from_slice(CHUNKED_MAGIC);
            header.extend_from_slice(&(chunks.len() as u16).to_le_bytes());
            header.extend_from_slice(digest.as_slice());
            store.write_raw(account, &header)?;
            chunks.len()
        };
        for stale in new_chunks..previous_chunks {
            let _ = store.delete_raw(&chunk_account(account, stale));
        }
        Ok(())
    }

    pub(crate) fn delete_with(store: &mut impl RawSecretStore, account: &str) -> Result<(), ()> {
        let previous_chunks = match store.read_raw(account) {
            Ok(raw) => parse_chunk_count(&raw).map(|(count, _)| count).unwrap_or(0),
            Err(StoreReadError::Missing) => 0,
            Err(StoreReadError::Failed) => return Err(()),
        };
        store.delete_raw(account)?;
        for index in 0..previous_chunks {
            store.delete_raw(&chunk_account(account, index))?;
        }
        Ok(())
    }

    #[cfg(all(windows, not(any(debug_assertions, test, feature = "webdriver"))))]
    pub(crate) fn load_text(service: &'static str, account: &str) -> Result<Option<String>, ()> {
        load_with(&KeyringStore { service }, account)
    }

    #[cfg(all(windows, not(any(debug_assertions, test, feature = "webdriver"))))]
    pub(crate) fn save_text(service: &'static str, account: &str, text: &str) -> Result<(), ()> {
        save_with(&mut KeyringStore { service }, account, text)
    }

    #[cfg(all(windows, not(any(debug_assertions, test, feature = "webdriver"))))]
    pub(crate) fn delete_text(
        service: &'static str,
        account: &str,
    ) -> Result<(), super::KeychainError> {
        delete_with(&mut KeyringStore { service }, account)
            .map_err(|()| super::KeychainError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn reads_of_one_item_wait_their_turn_and_only_a_change_reports_busy() {
        // A second read while the first is with macOS waits, then reads.
        let first = KeychainOperation::begin_read("test", "shared".into()).unwrap();
        let second = std::thread::spawn(|| {
            let started = Instant::now();
            let read = KeychainOperation::begin_read("test", "shared".into())
                .map(|operation| operation.read(|| "second"));
            (read, started.elapsed())
        });
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(first.read(|| "first"), Ok("first"));
        drop(first);
        let (read, waited) = second.join().unwrap();
        assert_eq!(read, Ok(Ok("second")));
        assert!(waited >= Duration::from_millis(80), "{waited:?}");

        // A change excludes reads: a read waits for it to finish, then reads.
        let change = KeychainOperation::begin("test", "changing".into()).unwrap();
        assert!(matches!(
            KeychainOperation::begin("test", "changing".into()),
            Err(KeychainError::Busy)
        ));
        let reader = std::thread::spawn(|| {
            KeychainOperation::begin_read("test", "changing".into())
                .map(|operation| operation.read(|| "after the change"))
        });
        std::thread::sleep(Duration::from_millis(50));
        drop(change);
        assert_eq!(reader.join().unwrap(), Ok(Ok("after the change")));

        // Busy is reported only for a change still in progress after the wait.
        let change = KeychainOperation::begin("test", "slow-change".into()).unwrap();
        assert!(matches!(
            KeychainOperation::begin_read_within(
                "test",
                "slow-change".into(),
                Duration::from_millis(30)
            ),
            Err(KeychainError::Busy)
        ));
        drop(change);

        // A read macOS has not answered is "unavailable", never "being changed".
        let stuck = KeychainOperation::begin_read("test", "stuck".into()).unwrap();
        let (release, gate) = mpsc::channel::<()>();
        assert_eq!(
            stuck.read_with_timeout(Duration::from_millis(20), move || {
                let _ = gate.recv();
            }),
            Err(KeychainError::TimedOut)
        );
        assert!(matches!(
            KeychainOperation::begin_read_within("test", "stuck".into(), Duration::from_millis(30)),
            Err(KeychainError::Unavailable)
        ));
        drop(stuck);
        release.send(()).unwrap();
        let until = Instant::now() + Duration::from_secs(5);
        let settled = loop {
            match KeychainOperation::begin_read("test", "stuck".into()) {
                Ok(operation) => break operation,
                Err(KeychainError::Unavailable) => {
                    assert!(Instant::now() < until);
                    std::thread::yield_now();
                }
                Err(error) => panic!("{error}"),
            }
        };
        assert_eq!(settled.read(|| 1), Ok(1));
    }

    #[test]
    fn blocked_mutation_times_out_without_releasing_item_or_update_exclusion() {
        let maintenance = MaintenanceCoordinator::default();
        let operation = KeychainOperation::begin("test", "blocked".into()).unwrap();
        let blocker = maintenance
            .admit_kind(MaintenanceActivityKind::KeychainMutation)
            .unwrap();
        let (release, pending) = mpsc::channel();
        let completed = Arc::new(AtomicBool::new(false));
        let publish = completed.clone();
        assert_eq!(
            operation.wait(Duration::from_millis(20), Some(blocker), move || {
                pending.recv().unwrap();
                publish.store(true, Ordering::SeqCst);
            }),
            Err(KeychainError::TimedOut)
        );
        drop(operation);
        assert!(matches!(
            KeychainOperation::begin("test", "blocked".into()),
            Err(KeychainError::Busy)
        ));
        assert_eq!(
            maintenance.begin_update().unwrap_err()[0].kind,
            "keychain_mutation"
        );
        let other = KeychainOperation::begin("test", "other".into()).unwrap();
        assert_eq!(other.read(|| 42), Ok(42));
        assert!(!completed.load(Ordering::SeqCst));

        release.send(()).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(5);
        let current = loop {
            match KeychainOperation::begin("test", "blocked".into()) {
                Ok(operation) => break operation,
                Err(KeychainError::Busy) => {
                    assert!(std::time::Instant::now() < until);
                    std::thread::yield_now();
                }
                Err(error) => panic!("{error}"),
            }
        };
        assert!(completed.load(Ordering::SeqCst));
        assert!(maintenance.begin_update().is_ok());
        assert_eq!(current.read(|| "settled"), Ok("settled"));
    }

    struct MemoryRawStore {
        entries: BTreeMap<String, Vec<u8>>,
        max_entry_bytes: usize,
        fail_reads: bool,
    }

    impl MemoryRawStore {
        fn new() -> Self {
            Self {
                entries: BTreeMap::new(),
                max_entry_bytes: 2560,
                fail_reads: false,
            }
        }
    }

    impl blob_store::RawSecretStore for MemoryRawStore {
        fn read_raw(&self, account: &str) -> Result<Vec<u8>, blob_store::StoreReadError> {
            if self.fail_reads {
                return Err(blob_store::StoreReadError::Failed);
            }
            self.entries
                .get(account)
                .cloned()
                .ok_or(blob_store::StoreReadError::Missing)
        }

        fn write_raw(&mut self, account: &str, bytes: &[u8]) -> Result<(), ()> {
            if bytes.len() > self.max_entry_bytes {
                return Err(());
            }
            self.entries.insert(account.to_owned(), bytes.to_vec());
            Ok(())
        }

        fn delete_raw(&mut self, account: &str) -> Result<(), ()> {
            self.entries.remove(account);
            Ok(())
        }
    }

    #[test]
    fn windows_blob_store_chunks_large_secrets_migrates_legacy_and_cleans_tails() {
        let mut store = MemoryRawStore::new();
        let account = "env:conn-oauth";

        // Small secret uses a single primary entry without chunk entries.
        let small = r#"{"access_token":"short"}"#;
        blob_store::save_with(&mut store, account, small).unwrap();
        assert_eq!(store.entries.len(), 1);
        assert_eq!(
            blob_store::load_with(&store, account).unwrap().as_deref(),
            Some(small)
        );

        // Large secret (> 2,560 bytes) chunks cleanly within 2,560-byte limit.
        let large_10k = "t".repeat(10_240);
        blob_store::save_with(&mut store, account, &large_10k).unwrap();
        assert!(store.entries.len() > 2);
        assert!(store.entries.values().all(|v| v.len() <= 2560));
        assert_eq!(
            blob_store::load_with(&store, account).unwrap().as_deref(),
            Some(large_10k.as_str())
        );

        // Growing chunk count preserves full payload.
        let large_20k = "x".repeat(20_000);
        blob_store::save_with(&mut store, account, &large_20k).unwrap();
        assert_eq!(
            blob_store::load_with(&store, account).unwrap().as_deref(),
            Some(large_20k.as_str())
        );

        // Shrinking back to a single chunk removes all stale tail chunks.
        blob_store::save_with(&mut store, account, small).unwrap();
        assert_eq!(store.entries.len(), 1);
        assert_eq!(
            blob_store::load_with(&store, account).unwrap().as_deref(),
            Some(small)
        );

        // Multi-chunk delete removes both primary header and every chunk entry.
        blob_store::save_with(&mut store, account, &large_10k).unwrap();
        assert!(store.entries.len() > 1);
        blob_store::delete_with(&mut store, account).unwrap();
        assert!(store.entries.is_empty());
        assert_eq!(blob_store::load_with(&store, account).unwrap(), None);

        // Legacy UTF-16LE `set_password` blobs from v0.2.0 decode cleanly.
        let legacy_json = r#"{"apiKey":"abc-한글"}"#;
        let legacy_utf16_bytes: Vec<u8> = legacy_json
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        store.entries.insert(account.to_owned(), legacy_utf16_bytes);
        assert_eq!(
            blob_store::load_with(&store, account).unwrap().as_deref(),
            Some(legacy_json)
        );

        // Corrupted chunk digest fails closed.
        blob_store::save_with(&mut store, account, &large_10k).unwrap();
        store.entries.get_mut("env:conn-oauth#chunk-0").unwrap()[0] ^= 0xFF;
        assert!(blob_store::load_with(&store, account).is_err());

        // Oversized (> 160 KiB) payloads are rejected before mutating existing entries.
        let oversized = "z".repeat(200_000);
        assert!(blob_store::save_with(&mut store, account, &oversized).is_err());

        // Backend read failures propagate cleanly instead of masking missing state.
        store.fail_reads = true;
        assert!(blob_store::load_with(&store, account).is_err());
        assert!(blob_store::save_with(&mut store, account, small).is_err());
        assert!(blob_store::delete_with(&mut store, account).is_err());
    }
}
