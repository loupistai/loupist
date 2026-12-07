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
    use serde::{Deserialize, Serialize};
    use sha2::{Digest, Sha256};
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex, OnceLock},
    };

    const SINGLE_MAGIC: &[u8; 4] = b"LP1\0";
    const CHUNKED_MAGIC: &[u8; 4] = b"LP2\0";
    const CHUNKED_V3_MAGIC: &[u8; 4] = b"LP3\0";
    const V3_HEADER_LEN: usize = CHUNKED_V3_MAGIC.len() + 8 + 2 + 32;
    const GC_KEY_PREFIX: &str = "__loupist_blob_v3__:gc:";
    const CHUNK_KEY_PREFIX: &str = "__loupist_blob_v3__:chunk:";
    const MAX_GC_GENERATIONS: usize = 32;
    const MAX_GC_RECORD_BYTES: usize = 8 * 1024;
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

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    struct GenerationRef {
        g: u64,
        c: usize,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    struct GcRecord {
        next_generation: u64,
        #[serde(default)]
        pending_v2_chunks: usize,
        #[serde(default)]
        pending_v3: Vec<GenerationRef>,
    }

    impl GcRecord {
        fn is_empty_cleanup(&self) -> bool {
            self.pending_v2_chunks == 0 && self.pending_v3.is_empty()
        }

        fn record_v2(&mut self, count: usize) {
            if count > self.pending_v2_chunks {
                self.pending_v2_chunks = count;
            }
        }

        fn record_v3(&mut self, gen_ref: GenerationRef) {
            if let Some(existing) = self.pending_v3.iter_mut().find(|item| item.g == gen_ref.g) {
                if gen_ref.c > existing.c {
                    existing.c = gen_ref.c;
                }
            } else {
                self.pending_v3.push(gen_ref);
            }
        }

        fn remove_v3(&mut self, generation: u64) {
            self.pending_v3.retain(|item| item.g != generation);
        }

        fn max_known_generation(&self) -> u64 {
            self.next_generation
                .max(self.pending_v3.iter().map(|item| item.g).max().unwrap_or(0))
        }
    }

    enum Manifest {
        Single(Vec<u8>),
        V2Chunked {
            count: usize,
            digest: [u8; 32],
        },
        V3Chunked {
            generation: u64,
            count: usize,
            digest: [u8; 32],
        },
        Legacy(Vec<u8>),
    }

    fn account_lock(account: &str) -> Arc<Mutex<()>> {
        static ACCOUNT_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
        let map = ACCOUNT_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut guard = map.lock().unwrap_or_else(|poison| poison.into_inner());
        guard
            .entry(account.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn gc_account(account: &str) -> String {
        format!("{GC_KEY_PREFIX}{account}")
    }

    fn v2_chunk_account(account: &str, index: usize) -> String {
        format!("{account}#chunk-{index}")
    }

    fn v3_chunk_account(account: &str, generation: u64, index: usize) -> String {
        format!("{CHUNK_KEY_PREFIX}{account}:g{generation}:c{index}")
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

    fn parse_v3_manifest(raw: &[u8]) -> Option<(u64, usize, [u8; 32])> {
        if raw.len() != V3_HEADER_LEN {
            return None;
        }
        let rest = raw.strip_prefix(CHUNKED_V3_MAGIC)?;
        let generation = u64::from_le_bytes(rest[0..8].try_into().ok()?);
        let count = u16::from_le_bytes([rest[8], rest[9]]) as usize;
        if generation == 0 || count == 0 || count > MAX_CHUNKS {
            return None;
        }
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&rest[10..42]);
        Some((generation, count, digest))
    }

    fn encode_v3_manifest(generation: u64, count: usize, digest: &[u8; 32]) -> Vec<u8> {
        let mut header = Vec::with_capacity(V3_HEADER_LEN);
        header.extend_from_slice(CHUNKED_V3_MAGIC);
        header.extend_from_slice(&generation.to_le_bytes());
        header.extend_from_slice(&(count as u16).to_le_bytes());
        header.extend_from_slice(digest);
        header
    }

    fn parse_manifest(raw: Vec<u8>) -> Result<Manifest, ()> {
        if let Some(rest) = raw.strip_prefix(SINGLE_MAGIC) {
            return Ok(Manifest::Single(rest.to_vec()));
        }
        if raw.starts_with(CHUNKED_V3_MAGIC) {
            let (generation, count, digest) = parse_v3_manifest(&raw).ok_or(())?;
            return Ok(Manifest::V3Chunked {
                generation,
                count,
                digest,
            });
        }
        if raw.starts_with(CHUNKED_MAGIC) {
            let (count, digest) = parse_chunk_count(&raw).ok_or(())?;
            return Ok(Manifest::V2Chunked { count, digest });
        }
        Ok(Manifest::Legacy(raw))
    }

    fn validate_gc(gc: &GcRecord) -> Result<(), ()> {
        if gc.pending_v2_chunks > MAX_CHUNKS || gc.pending_v3.len() > MAX_GC_GENERATIONS {
            return Err(());
        }
        if gc
            .pending_v3
            .iter()
            .any(|item| item.g == 0 || item.c == 0 || item.c > MAX_CHUNKS)
        {
            return Err(());
        }
        Ok(())
    }

    fn read_gc(store: &impl RawSecretStore, account: &str) -> Result<GcRecord, ()> {
        match store.read_raw(&gc_account(account)) {
            Ok(bytes) => {
                if bytes.len() > MAX_GC_RECORD_BYTES {
                    return Err(());
                }
                let gc: GcRecord = serde_json::from_slice(&bytes).map_err(|_| ())?;
                validate_gc(&gc)?;
                Ok(gc)
            }
            Err(StoreReadError::Missing) => Ok(GcRecord::default()),
            Err(StoreReadError::Failed) => Err(()),
        }
    }

    fn write_gc(store: &mut impl RawSecretStore, account: &str, gc: &GcRecord) -> Result<(), ()> {
        validate_gc(gc)?;
        let encoded = serde_json::to_vec(gc).map_err(|_| ())?;
        if encoded.len() > MAX_GC_RECORD_BYTES {
            return Err(());
        }
        store.write_raw(&gc_account(account), &encoded)
    }

    fn sync_gc_storage(
        store: &mut impl RawSecretStore,
        account: &str,
        gc: &GcRecord,
        delete_if_empty: bool,
    ) -> Result<(), ()> {
        if delete_if_empty && gc.is_empty_cleanup() {
            match store.read_raw(&gc_account(account)) {
                Err(StoreReadError::Missing) => Ok(()),
                Ok(_) => store.delete_raw(&gc_account(account)),
                Err(StoreReadError::Failed) => store.delete_raw(&gc_account(account)),
            }
        } else {
            write_gc(store, account, gc)
        }
    }

    fn delete_generation_chunks(
        store: &mut impl RawSecretStore,
        account: &str,
        gen_ref: GenerationRef,
    ) -> bool {
        let mut all_deleted = true;
        for index in 0..gen_ref.c {
            if store
                .delete_raw(&v3_chunk_account(account, gen_ref.g, index))
                .is_err()
            {
                all_deleted = false;
            }
        }
        all_deleted
    }

    fn delete_v2_chunks(store: &mut impl RawSecretStore, account: &str, count: usize) -> bool {
        let mut all_deleted = true;
        for index in 0..count {
            if store.delete_raw(&v2_chunk_account(account, index)).is_err() {
                all_deleted = false;
            }
        }
        all_deleted
    }

    fn sweep_gc_except(
        store: &mut impl RawSecretStore,
        account: &str,
        gc: &mut GcRecord,
        keep_v2: bool,
        keep_gen: Option<u64>,
    ) {
        if !keep_v2
            && gc.pending_v2_chunks > 0
            && delete_v2_chunks(store, account, gc.pending_v2_chunks)
        {
            gc.pending_v2_chunks = 0;
        }
        let mut remaining = Vec::new();
        for gen_ref in std::mem::take(&mut gc.pending_v3) {
            if Some(gen_ref.g) == keep_gen {
                remaining.push(gen_ref);
                continue;
            }
            if !delete_generation_chunks(store, account, gen_ref) {
                remaining.push(gen_ref);
            }
        }
        gc.pending_v3 = remaining;
    }

    /// Windows `keyring` v3 `set_password` encoded secrets as UTF-16LE (typically
    /// producing NUL bytes or non-UTF-8 sequences), whereas unprefixed UTF-8 strings
    /// without NUL bytes must not be mangled into UTF-16LE mojibake.
    fn decode_legacy_utf16_or_utf8(raw: &[u8]) -> Result<String, ()> {
        let valid_utf8_no_nul = std::str::from_utf8(raw)
            .ok()
            .filter(|text| !text.contains('\0'))
            .map(str::to_owned);
        if raw.len().is_multiple_of(2) && (raw.contains(&0) || valid_utf8_no_nul.is_none()) {
            let units: Vec<u16> = raw
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            if let Ok(text) = String::from_utf16(&units) {
                if !text.contains('\0') && !text.contains('\u{FFFD}') {
                    return Ok(text);
                }
            }
        }
        valid_utf8_no_nul.ok_or(())
    }

    fn sweep_pending_gc_on_load(
        store: &mut impl RawSecretStore,
        account: &str,
        keep_v2: bool,
        keep_gen: Option<u64>,
    ) {
        let Ok(mut gc) = read_gc(store, account) else {
            return;
        };
        if gc.is_empty_cleanup() {
            return;
        }
        sweep_gc_except(store, account, &mut gc, keep_v2, keep_gen);
        if let Some(gen_id) = keep_gen {
            gc.remove_v3(gen_id);
        }
        if keep_v2 {
            gc.pending_v2_chunks = 0;
        }
        let _ = sync_gc_storage(store, account, &gc, true);
    }

    pub(crate) fn load_with(
        store: &mut impl RawSecretStore,
        account: &str,
    ) -> Result<Option<String>, ()> {
        let lock = account_lock(account);
        let _guard = lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let raw = match store.read_raw(account) {
            Ok(raw) => raw,
            Err(StoreReadError::Missing) => {
                sweep_pending_gc_on_load(store, account, false, None);
                return Ok(None);
            }
            Err(StoreReadError::Failed) => return Err(()),
        };
        let (secret, keep_v2, keep_gen) = match parse_manifest(raw)? {
            Manifest::Single(rest) => (String::from_utf8(rest).map_err(|_| ())?, false, None),
            Manifest::V2Chunked { count, digest } => {
                let mut assembled = Vec::with_capacity(count * MAX_CHUNK_PAYLOAD);
                for index in 0..count {
                    let chunk = store
                        .read_raw(&v2_chunk_account(account, index))
                        .map_err(|_| ())?;
                    assembled.extend_from_slice(&chunk);
                }
                if Sha256::digest(&assembled).as_slice() != digest {
                    return Err(());
                }
                (String::from_utf8(assembled).map_err(|_| ())?, true, None)
            }
            Manifest::V3Chunked {
                generation,
                count,
                digest,
            } => {
                let mut assembled = Vec::with_capacity(count * MAX_CHUNK_PAYLOAD);
                for index in 0..count {
                    let chunk = store
                        .read_raw(&v3_chunk_account(account, generation, index))
                        .map_err(|_| ())?;
                    assembled.extend_from_slice(&chunk);
                }
                if Sha256::digest(&assembled).as_slice() != digest {
                    return Err(());
                }
                (
                    String::from_utf8(assembled).map_err(|_| ())?,
                    false,
                    Some(generation),
                )
            }
            Manifest::Legacy(raw) => (decode_legacy_utf16_or_utf8(&raw)?, false, None),
        };
        sweep_pending_gc_on_load(store, account, keep_v2, keep_gen);
        Ok(Some(secret))
    }

    pub(crate) fn save_with(
        store: &mut impl RawSecretStore,
        account: &str,
        text: &str,
    ) -> Result<(), ()> {
        let lock = account_lock(account);
        let _guard = lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let bytes = text.as_bytes();
        let current_manifest = match store.read_raw(account) {
            Ok(raw) => Some(parse_manifest(raw)?),
            Err(StoreReadError::Missing) => None,
            Err(StoreReadError::Failed) => return Err(()),
        };
        let mut gc = read_gc(store, account)?;
        let (old_v2, old_v3) = match &current_manifest {
            Some(Manifest::V2Chunked { count, .. }) => (*count, None),
            Some(Manifest::V3Chunked {
                generation, count, ..
            }) => (
                0,
                Some(GenerationRef {
                    g: *generation,
                    c: *count,
                }),
            ),
            _ => (0, None),
        };
        sweep_gc_except(
            store,
            account,
            &mut gc,
            old_v2 > 0,
            old_v3.map(|item| item.g),
        );
        let chunks_opt = if bytes.len() <= MAX_CHUNK_PAYLOAD {
            None
        } else {
            let chunks: Vec<&[u8]> = bytes.chunks(MAX_CHUNK_PAYLOAD).collect();
            if chunks.len() > MAX_CHUNKS {
                return Err(());
            }
            Some(chunks)
        };

        let next_gen = gc
            .max_known_generation()
            .max(old_v3.map_or(0, |item| item.g))
            .saturating_add(1)
            .max(1);
        let prev_gc = gc.clone();

        let manifest_bytes = if let Some(ref chunks) = chunks_opt {
            gc.next_generation = next_gen;
            if old_v2 > 0 {
                gc.record_v2(old_v2);
            }
            if let Some(prev) = old_v3 {
                gc.next_generation = gc.next_generation.max(prev.g);
                gc.record_v3(prev);
            }
            let tentative = GenerationRef {
                g: next_gen,
                c: chunks.len(),
            };
            gc.record_v3(tentative);
            write_gc(store, account, &gc)?;
            for (index, chunk) in chunks.iter().enumerate() {
                if store
                    .write_raw(&v3_chunk_account(account, next_gen, index), chunk)
                    .is_err()
                {
                    let partial = GenerationRef {
                        g: next_gen,
                        c: index + 1,
                    };
                    if delete_generation_chunks(store, account, partial) {
                        let mut rollback_gc = prev_gc.clone();
                        rollback_gc.next_generation = rollback_gc.next_generation.max(next_gen);
                        let _ = sync_gc_storage(store, account, &rollback_gc, true);
                    }
                    return Err(());
                }
            }
            let digest: [u8; 32] = Sha256::digest(bytes).into();
            encode_v3_manifest(next_gen, chunks.len(), &digest)
        } else {
            if old_v2 > 0 {
                gc.record_v2(old_v2);
            }
            if let Some(prev) = old_v3 {
                gc.next_generation = gc.next_generation.max(prev.g);
                gc.record_v3(prev);
            }
            if !gc.is_empty_cleanup() {
                write_gc(store, account, &gc)?;
            }
            let mut single = Vec::with_capacity(SINGLE_MAGIC.len() + bytes.len());
            single.extend_from_slice(SINGLE_MAGIC);
            single.extend_from_slice(bytes);
            single
        };

        if store.write_raw(account, &manifest_bytes).is_err() {
            if let Some(ref chunks) = chunks_opt {
                if delete_generation_chunks(
                    store,
                    account,
                    GenerationRef {
                        g: next_gen,
                        c: chunks.len(),
                    },
                ) {
                    let mut rollback_gc = prev_gc;
                    rollback_gc.next_generation = rollback_gc.next_generation.max(next_gen);
                    let _ = sync_gc_storage(store, account, &rollback_gc, true);
                }
            } else {
                let _ = sync_gc_storage(store, account, &prev_gc, true);
            }
            return Err(());
        }

        // Manifest is now durably switched to the new credential. Any cleanup failure
        // leaves the remaining stale generations recorded in `gc` for retry.
        gc.remove_v3(next_gen);
        sweep_gc_except(store, account, &mut gc, false, None);
        let _ = sync_gc_storage(store, account, &gc, true);
        Ok(())
    }

    pub(crate) fn delete_with(store: &mut impl RawSecretStore, account: &str) -> Result<(), ()> {
        let lock = account_lock(account);
        let _guard = lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let current_manifest = match store.read_raw(account) {
            Ok(raw) => Some(parse_manifest(raw)?),
            Err(StoreReadError::Missing) => None,
            Err(StoreReadError::Failed) => return Err(()),
        };
        let mut gc = read_gc(store, account)?;
        match current_manifest {
            Some(Manifest::V2Chunked { count, .. }) => gc.record_v2(count),
            Some(Manifest::V3Chunked {
                generation, count, ..
            }) => {
                gc.next_generation = gc.next_generation.max(generation);
                gc.record_v3(GenerationRef {
                    g: generation,
                    c: count,
                });
            }
            _ => {}
        }
        if !gc.is_empty_cleanup() {
            write_gc(store, account, &gc)?;
        }
        if current_manifest.is_some() {
            store.delete_raw(account)?;
        }
        sweep_gc_except(store, account, &mut gc, false, None);
        if !gc.is_empty_cleanup() {
            let _ = write_gc(store, account, &gc);
            return Err(());
        }
        sync_gc_storage(store, account, &gc, true)
    }

    #[cfg(all(windows, not(any(debug_assertions, test, feature = "webdriver"))))]
    pub(crate) fn load_text(service: &'static str, account: &str) -> Result<Option<String>, ()> {
        load_with(&mut KeyringStore { service }, account)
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

    #[derive(Clone)]
    struct MemoryRawStore {
        entries: BTreeMap<String, Vec<u8>>,
        max_entry_bytes: usize,
        fail_reads: bool,
        fail_write_after: Option<usize>,
        fail_delete_after: Option<usize>,
        write_calls: usize,
        delete_calls: usize,
    }

    impl MemoryRawStore {
        fn new() -> Self {
            Self {
                entries: BTreeMap::new(),
                max_entry_bytes: 2560,
                fail_reads: false,
                fail_write_after: None,
                fail_delete_after: None,
                write_calls: 0,
                delete_calls: 0,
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
            let call = self.write_calls;
            self.write_calls += 1;
            if self.fail_write_after == Some(call) {
                return Err(());
            }
            self.entries.insert(account.to_owned(), bytes.to_vec());
            Ok(())
        }

        fn delete_raw(&mut self, account: &str) -> Result<(), ()> {
            let call = self.delete_calls;
            self.delete_calls += 1;
            if self.fail_delete_after == Some(call) {
                return Err(());
            }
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
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(small)
        );

        // Large secret (> 2,560 bytes) chunks cleanly under distinct internal namespace.
        let large_10k = "t".repeat(10_240);
        blob_store::save_with(&mut store, account, &large_10k).unwrap();
        assert!(store.entries.len() > 2);
        assert!(store.entries.values().all(|v| v.len() <= 2560));
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(large_10k.as_str())
        );

        // Growing chunk count preserves full payload.
        let large_20k = "x".repeat(20_000);
        blob_store::save_with(&mut store, account, &large_20k).unwrap();
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(large_20k.as_str())
        );

        // Shrinking back to a single chunk removes all stale tail chunks and GC record.
        blob_store::save_with(&mut store, account, small).unwrap();
        assert_eq!(store.entries.len(), 1);
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(small)
        );

        // Multi-chunk delete removes both primary header, GC record, and every chunk entry.
        blob_store::save_with(&mut store, account, &large_10k).unwrap();
        assert!(store.entries.len() > 1);
        blob_store::delete_with(&mut store, account).unwrap();
        assert!(store.entries.is_empty());
        assert_eq!(blob_store::load_with(&mut store, account).unwrap(), None);

        // Legacy UTF-16LE `set_password` blobs from v0.2.0 decode cleanly without corrupting even-length UTF-8.
        let legacy_json = r#"{"apiKey":"abc-한글"}"#;
        let legacy_utf16_bytes: Vec<u8> = legacy_json
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        store.entries.insert(account.to_owned(), legacy_utf16_bytes);
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(legacy_json)
        );
        let plain_even_utf8 = "abcd";
        store
            .entries
            .insert(account.to_owned(), plain_even_utf8.as_bytes().to_vec());
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(plain_even_utf8)
        );

        // Corrupted chunk digest fails closed.
        blob_store::save_with(&mut store, account, &large_10k).unwrap();
        let chunk_key = store
            .entries
            .keys()
            .find(|k| k.starts_with("__loupist_blob_v3__:chunk:env:conn-oauth:"))
            .cloned()
            .unwrap();
        store.entries.get_mut(&chunk_key).unwrap()[0] ^= 0xFF;
        assert!(blob_store::load_with(&mut store, account).is_err());

        // Oversized (> 160 KiB) payloads are rejected before mutating existing entries.
        let oversized = "z".repeat(200_000);
        assert!(blob_store::save_with(&mut store, account, &oversized).is_err());

        // Backend read failures propagate cleanly instead of masking missing state.
        store.fail_reads = true;
        assert!(blob_store::load_with(&mut store, account).is_err());
        assert!(blob_store::save_with(&mut store, account, small).is_err());
        assert!(blob_store::delete_with(&mut store, account).is_err());
    }

    #[test]
    fn windows_blob_store_fault_injection_preserves_complete_secret_and_retries_cleanup() {
        let account = "env:conn-atomic";
        let initial = "A".repeat(12_000);
        let updated = "B".repeat(18_000);
        let shrunk = r#"{"token":"small"}"#;

        // 1. Inject write failures at every write step during update (GC, chunks, manifest):
        // the previous complete credential stays intact & readable at every point.
        let mut baseline = MemoryRawStore::new();
        blob_store::save_with(&mut baseline, account, &initial).unwrap();
        let mut probe = baseline.clone();
        probe.write_calls = 0;
        blob_store::save_with(&mut probe, account, &updated).unwrap();
        let total_write_steps = probe.write_calls;
        assert!(total_write_steps >= 3);

        for fail_step in 0..total_write_steps {
            let mut store = baseline.clone();
            store.write_calls = 0;
            store.delete_calls = 0;
            store.fail_write_after = Some(fail_step);
            assert!(
                blob_store::save_with(&mut store, account, &updated).is_err(),
                "expected injected write failure at step {fail_step}"
            );
            assert_eq!(
                blob_store::load_with(&mut store, account)
                    .unwrap()
                    .as_deref(),
                Some(initial.as_str()),
                "previous credential must stay intact on write failure step {fail_step}"
            );
            store.fail_write_after = None;
            blob_store::save_with(&mut store, account, &updated).unwrap();
            assert_eq!(
                blob_store::load_with(&mut store, account)
                    .unwrap()
                    .as_deref(),
                Some(updated.as_str())
            );
            blob_store::delete_with(&mut store, account).unwrap();
            assert!(store.entries.is_empty());
        }

        // 2. Inject delete failure during shrink: new secret is readable, GC keeps old chunks,
        // and retry save/delete removes all leftover entries.
        let mut shrink_store = MemoryRawStore::new();
        blob_store::save_with(&mut shrink_store, account, &initial).unwrap();
        shrink_store.delete_calls = 0;
        shrink_store.fail_delete_after = Some(1);
        blob_store::save_with(&mut shrink_store, account, shrunk).unwrap();
        assert!(shrink_store.entries.len() > 1);
        assert_eq!(
            blob_store::load_with(&mut shrink_store, account)
                .unwrap()
                .as_deref(),
            Some(shrunk)
        );
        assert_eq!(shrink_store.entries.len(), 1);
        shrink_store.fail_delete_after = None;
        blob_store::save_with(&mut shrink_store, account, shrunk).unwrap();
        assert_eq!(shrink_store.entries.len(), 1);
        blob_store::delete_with(&mut shrink_store, account).unwrap();
        assert!(shrink_store.entries.is_empty());

        // 3. Inject delete failure at manifest and every chunk during deletion:
        // retry deletion finishes cleanly with zero stranded keys.
        let mut del_probe = MemoryRawStore::new();
        blob_store::save_with(&mut del_probe, account, &initial).unwrap();
        del_probe.delete_calls = 0;
        blob_store::delete_with(&mut del_probe, account).unwrap();
        let total_delete_steps = del_probe.delete_calls;
        assert!(total_delete_steps >= 2);

        for fail_step in 0..total_delete_steps {
            let mut store = MemoryRawStore::new();
            blob_store::save_with(&mut store, account, &initial).unwrap();
            store.delete_calls = 0;
            store.fail_delete_after = Some(fail_step);
            assert!(
                blob_store::delete_with(&mut store, account).is_err(),
                "expected injected delete failure at step {fail_step}"
            );
            store.fail_delete_after = None;
            blob_store::delete_with(&mut store, account).unwrap();
            assert!(
                store.entries.is_empty(),
                "retry delete after step {fail_step} leaked keys: {:?}",
                store.entries.keys().collect::<Vec<_>>()
            );
            assert_eq!(blob_store::load_with(&mut store, account).unwrap(), None);
        }
    }

    #[test]
    fn windows_blob_store_load_cleans_stale_generations_and_rejects_corrupt_gc_bounds() {
        let account = "env:conn-load-sweep";
        let gc_key = format!("__loupist_blob_v3__:gc:{account}");
        let v1 = "a".repeat(6_000);
        let v2 = "b".repeat(6_000);

        // 1. Committed rotation where post-publish cleanup fails leaves stale v1 chunks + GC.
        // Next ordinary read (simulate restart + login load_with) sweeps v1 and deletes GC.
        let mut store = MemoryRawStore::new();
        blob_store::save_with(&mut store, account, &v1).unwrap();
        store.delete_calls = 0;
        store.fail_delete_after = Some(0);
        blob_store::save_with(&mut store, account, &v2).unwrap();
        assert!(store.entries.contains_key(&gc_key));
        let v1_chunk0 = format!("__loupist_blob_v3__:chunk:{account}:g1:c0");
        assert!(store.entries.contains_key(&v1_chunk0));

        store.fail_delete_after = None;
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(v2.as_str())
        );
        assert!(!store.entries.contains_key(&v1_chunk0));
        assert!(!store.entries.contains_key(&gc_key));
        assert_eq!(
            blob_store::load_with(&mut store, account)
                .unwrap()
                .as_deref(),
            Some(v2.as_str())
        );

        // 2. Missing primary manifest with stranded GC chunks still cleans up on load.
        let mut orphan_store = MemoryRawStore::new();
        blob_store::save_with(&mut orphan_store, account, &v1).unwrap();
        orphan_store.delete_calls = 0;
        orphan_store.fail_delete_after = Some(1);
        assert!(blob_store::delete_with(&mut orphan_store, account).is_err());
        assert!(orphan_store.entries.contains_key(&gc_key));
        orphan_store.fail_delete_after = None;
        assert_eq!(
            blob_store::load_with(&mut orphan_store, account).unwrap(),
            None
        );
        assert!(orphan_store.entries.is_empty());

        // 3. Corrupt or oversized GC records fail validation without unbounded delete loops.
        let malformed_payloads = [
            serde_json::json!({
                "next_generation": 1,
                "pending_v2_chunks": 999,
                "pending_v3": []
            })
            .to_string()
            .into_bytes(),
            serde_json::json!({
                "next_generation": 1,
                "pending_v2_chunks": 0,
                "pending_v3": [{"g": 0, "c": 1}]
            })
            .to_string()
            .into_bytes(),
            serde_json::json!({
                "next_generation": 1,
                "pending_v2_chunks": 0,
                "pending_v3": [{"g": 1, "c": 999}]
            })
            .to_string()
            .into_bytes(),
            serde_json::json!({
                "next_generation": 40,
                "pending_v2_chunks": 0,
                "pending_v3": (1..=33).map(|g| serde_json::json!({"g": g, "c": 1})).collect::<Vec<_>>()
            })
            .to_string()
            .into_bytes(),
            vec![b' '; 8 * 1024 + 1],
        ];
        for bad_gc in malformed_payloads {
            let mut bad_store = MemoryRawStore::new();
            blob_store::save_with(&mut bad_store, account, "small").unwrap();
            bad_store.entries.insert(gc_key.clone(), bad_gc);
            assert!(blob_store::save_with(&mut bad_store, account, "next").is_err());
            assert!(blob_store::delete_with(&mut bad_store, account).is_err());
            bad_store.delete_calls = 0;
            assert_eq!(
                blob_store::load_with(&mut bad_store, account)
                    .unwrap()
                    .as_deref(),
                Some("small")
            );
            assert_eq!(bad_store.delete_calls, 0);
        }
    }
}
