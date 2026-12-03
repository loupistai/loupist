//! Durable host authority for a single checkpoint. The private file is data,
//! never authority. Its reservation becomes replayable only at the answer CAS.
use super::{SqliteStore, StoreError, StoreResult};
use crate::{
    domain::{ChatRole, ChatSession, RootFilesystemIdentity},
    fs::loupist_root::BoundLoupistRoot,
    knowledge::{memory_reset::ResetWitness, PendingDir},
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::{Arc, LazyLock, Mutex, Weak},
};

pub(super) const INDEX_DDL: &str = "CREATE INDEX pending_save_by_chat ON app_settings(
 json_extract(data_json,'$.loupistId'), json_extract(data_json,'$.threadId'),
 json_extract(data_json,'$.checkpointOrder')) WHERE id GLOB 'pending-save/v1/*' AND json_valid(data_json);";
pub(crate) const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_HEADER: usize = 32 * 1024;
const LIFETIME: i64 = 7 * 24 * 60 * 60 * 1000;
const TICKET: &str = "pending-save/v1";
const MARKER: &str = "pending-terminal/v1";
const CHARGE: &str = "pending-file/v1";
const STALE: StoreError = StoreError::Conflict("pending Memory save changed");
const RESET: StoreError = StoreError::Conflict("pending_save_reset");

fn invalid(e: impl std::fmt::Display) -> StoreError {
    StoreError::Invalid(e.to_string())
}

fn token(domain: &str, fields: &[&str]) -> String {
    let mut hash = Sha256::new();
    for field in std::iter::once("loupist.pending-save.v1")
        .chain(std::iter::once(domain))
        .chain(fields.iter().copied())
    {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hex::encode(hash.finalize())
}
fn owner_token(owner: &str) -> String {
    token("owner", &[owner])
}
fn thread_token(owner: &str, thread: &str) -> String {
    token("thread", &[owner, thread])
}
fn prefix(kind: &str, owner: &str) -> String {
    format!("{kind}/{}/", owner_token(owner))
}
fn scope(kind: &str, owner: &str, thread: &str) -> String {
    format!("{}{}/", prefix(kind, owner), thread_token(owner, thread))
}
fn key(kind: &str, owner: &str, thread: &str, reply: &str) -> String {
    format!(
        "{}{}",
        scope(kind, owner, thread),
        token("reply", &[owner, thread, reply])
    )
}
pub(crate) fn incarnation_key(owner: &str) -> String {
    format!("pending-incarnation/v1/{}", owner_token(owner))
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn hex_id(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn get<T: DeserializeOwned>(db: &Connection, key: &str) -> StoreResult<Option<T>> {
    // SQLite measures the bytes before rusqlite allocates and decodes the bounded value.
    let value: Option<Vec<u8>> = db
        .query_row(
            "SELECT CASE WHEN length(CAST(data_json AS BLOB)) <= ?2 THEN CAST(data_json AS BLOB) ELSE X'' END
        FROM main.app_settings WHERE id=?1",
            params![key, MAX_HEADER as i64],
            |r| r.get(0),
        )
        .optional()?;
    value
        .map(|s| serde_json::from_slice(&s).map_err(StoreError::from))
        .transpose()
}
fn put<T: Serialize>(db: &Connection, key: &str, value: &T) -> StoreResult<()> {
    let data = serde_json::to_string(value)?;
    if data.len() > MAX_HEADER {
        return Err(invalid("pending save header too large"));
    }
    db.execute("INSERT INTO main.app_settings VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json",params![key,data])?;
    Ok(())
}
fn remove(db: &Connection, k: &str) -> StoreResult<()> {
    db.execute("DELETE FROM main.app_settings WHERE id=?1", [k])?;
    Ok(())
}
fn keys(db: &Connection, prefix: &str) -> StoreResult<Vec<String>> {
    let mut q = db.prepare("SELECT id FROM main.app_settings WHERE id GLOB ?1")?;
    let rows = q.query_map([format!("{prefix}*")], |r| r.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SaveState {
    Live,
    Pending,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PendingHeaderV1 {
    pub(crate) loupist_id: String,
    pub(crate) thread_id: String,
    pub(crate) message_id: String,
    pub(crate) user_id: String,
    pub(crate) run_id: String,
    pub(crate) checkpoint_order: u64,
    pub(crate) generation: u64,
    pub(crate) state: SaveState,
    pub(crate) created_at_ms: i64,
    pub(crate) pending_at_ms: Option<i64>,
    pub(crate) due_at_ms: i64,
    pub(crate) attempts: u32,
    pub(crate) nonce: String,
    pub(crate) reviewed: Vec<String>,
    pub(crate) leaving_ids: Vec<String>,
    pub(crate) payload_version: u32,
    pub(crate) payload_length: usize,
    pub(crate) payload_digest: String,
    binding: String,
    witness: ResetWitness,
}
impl PendingHeaderV1 {
    fn key(&self, kind: &str) -> String {
        key(kind, &self.loupist_id, &self.thread_id, &self.message_id)
    }
    fn file(&self) -> String {
        format!(
            "{}{}",
            scope(CHARGE, &self.loupist_id, &self.thread_id),
            self.nonce
        )
    }
    fn expired(&self, now: i64) -> bool {
        now >= self
            .pending_at_ms
            .unwrap_or(self.created_at_ms)
            .saturating_add(LIFETIME)
    }
    fn check(&self, owner: &str, k: &str) -> StoreResult<()> {
        if self.loupist_id != owner
            || self.key(TICKET) != k
            || self.payload_length == 0
            || self.payload_length > MAX_BYTES
            || ![
                owner,
                &self.thread_id,
                &self.message_id,
                &self.user_id,
                &self.run_id,
            ]
            .into_iter()
            .all(id)
            || !hex_id(&self.nonce, 32)
            || !hex_id(&self.binding, 64)
            || !hex_id(&self.payload_digest, 64)
            || self.reviewed.len() > 256
            || self.leaving_ids.len() > 256
            || !self.reviewed.iter().chain(&self.leaving_ids).all(|v| id(v))
            || self.generation == 0
            || self.checkpoint_order == 0
        {
            return Err(invalid("invalid pending save header"));
        }
        Ok(())
    }
    fn attestation(&self) -> StoreResult<String> {
        // The local control plane binds every immutable input, including the
        // admitted user turn, bot reservations, and exact manifest digest.
        let body = serde_json::to_string(&(
            &self.loupist_id,
            &self.thread_id,
            &self.message_id,
            &self.user_id,
            &self.run_id,
            &self.nonce,
            &self.binding,
            &self.witness,
            self.payload_version,
            self.payload_length,
            &self.payload_digest,
            &self.reviewed,
            &self.leaving_ids,
            self.checkpoint_order,
            self.created_at_ms,
        ))?;
        Ok(token("admission", &[&body]))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Reserved,
    LivePromotion,
    Published,
    Cleanup,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Charge {
    phase: Phase,
    length: usize,
    admission: String,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    promotions: BTreeSet<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Marker {
    owner: String,
    thread: String,
    reply: String,
    user: String,
    run: String,
    binding: String,
    nonce: Option<String>,
    reason: String,
    generation: u64,
}
fn marker(db: &Connection, h: &PendingHeaderV1, reason: &str) -> StoreResult<()> {
    put(
        db,
        &h.key(MARKER),
        &Marker {
            owner: h.loupist_id.clone(),
            thread: h.thread_id.clone(),
            reply: h.message_id.clone(),
            user: h.user_id.clone(),
            run: h.run_id.clone(),
            nonce: Some(h.nonce.clone()),
            binding: h.binding.clone(),
            reason: reason.into(),
            generation: h.generation.saturating_add(1),
        },
    )
}
fn lineage(chat: &ChatSession, user: &str, reply: &str, run: &str) -> Option<String> {
    let pos = chat
        .messages
        .iter()
        .position(|m| m.id == reply && m.role == ChatRole::Assistant && !m.host_composed)?;
    let original = chat.messages[..pos]
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User && !m.steer)?;
    if original.id != user {
        return None;
    }
    // A version switch may keep the same final two messages on a different
    // ancestry. Bind their ordered prefix without mutable feedback or receipts.
    let branch = token(
        "branch",
        &chat.messages[..pos]
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
    );
    let answer = &chat.messages[pos];
    Some(token(
        "checkpoint",
        &[
            &chat.loupist_id,
            &chat.id,
            &chat.pi_session_id,
            &chat.created_at_ms.to_string(),
            &branch,
            user,
            &original.created_at_ms.to_string(),
            &original.content,
            reply,
            &answer.created_at_ms.to_string(),
            &answer.content,
            run,
        ],
    ))
}
/// Resolves an uncertain answer COMMIT from one read snapshot. Generation,
/// feedback and newer turns can already have advanced.
pub(crate) fn checkpoint_observed(store: &SqliteStore, h: &PendingHeaderV1) -> StoreResult<bool> {
    let mut db = store.lock_loupist(&h.loupist_id)?;
    let tx = db.transaction()?;
    let matches_reply = chat_in(&tx, &h.loupist_id, &h.thread_id)?
        .and_then(|c| lineage(&c, &h.user_id, &h.message_id, &h.run_id))
        .as_ref()
        == Some(&h.binding);
    if !matches_reply {
        return Ok(false);
    }
    if let Some(current) = lookup(&tx, &h.loupist_id, &h.thread_id, &h.message_id)? {
        return Ok(current.nonce == h.nonce && current.binding == h.binding);
    }
    Ok(
        terminal(&tx, &h.loupist_id, &h.thread_id, &h.message_id)?.is_some_and(|m| {
            m.nonce.as_deref() == Some(h.nonce.as_str())
                && m.binding == h.binding
                && m.run == h.run_id
        }),
    )
}

fn chat_in(db: &Connection, owner: &str, thread: &str) -> StoreResult<Option<ChatSession>> {
    let data: Option<String> = db
        .query_row(
            "SELECT data_json FROM main.chat_sessions WHERE id=?1 AND loupist_id=?2",
            params![thread, owner],
            |r| r.get(0),
        )
        .optional()?;
    data.map(|s| super::from_json(&s)).transpose()
}

fn with_tx<T>(
    store: &SqliteStore,
    owner: &str,
    body: impl FnOnce(&Transaction<'_>) -> StoreResult<T>,
) -> StoreResult<T> {
    let mut db = store.lock_loupist(owner)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let v = body(&tx)?;
    tx.commit()?;
    Ok(v)
}
pub(crate) fn capture_witness(
    store: &SqliteStore,
    owner: &str,
    started_ms: i64,
) -> StoreResult<ResetWitness> {
    if !id(owner) {
        return Err(invalid("invalid pending save owner"));
    }
    with_tx(store, owner, |tx| {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM main.loupist_profiles WHERE id=?1)",
            [owner],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(StoreError::Conflict("pending save owner is missing"));
        }
        Ok(ResetWitness::capture(tx, owner, started_ms)?)
    })
}

// The short registry lock is never held around a filesystem or SQLite operation.
// A root guard precedes the folder map and catalog. In-process leases distinguish
// a running checkpoint or claim from the identical on-disk state after restart.
type RootLocks = Mutex<HashMap<RootFilesystemIdentity, Weak<Mutex<()>>>>;
static ROOT_LOCKS: LazyLock<RootLocks> = LazyLock::new(Default::default);
type LeaseKey = (RootFilesystemIdentity, String);
static LEASES: LazyLock<Mutex<HashMap<LeaseKey, Weak<()>>>> = LazyLock::new(Default::default);
pub(super) fn lifetime(store: &SqliteStore, owner: &str) -> StoreResult<Arc<Mutex<()>>> {
    let mut map = super::lock_store(&store.pending_lifetimes)?;
    map.retain(|_, v| v.strong_count() != 0);
    let slot = map.entry(owner.into()).or_default();
    if let Some(gate) = slot.upgrade() {
        return Ok(gate);
    }
    let gate = Arc::new(Mutex::new(()));
    *slot = Arc::downgrade(&gate);
    Ok(gate)
}
fn root_lock(root: &BoundLoupistRoot) -> StoreResult<Arc<Mutex<()>>> {
    let identity = root
        .identity()
        .ok_or(invalid("missing pending root identity"))?;
    let mut map = super::lock_store(&ROOT_LOCKS)?;
    map.retain(|_, v| v.strong_count() != 0);
    let weak = map.entry(identity).or_default();
    if let Some(lock) = weak.upgrade() {
        return Ok(lock);
    }
    let lock = Arc::new(Mutex::new(()));
    *weak = Arc::downgrade(&lock);
    Ok(lock)
}
pub(crate) struct Prepared {
    pub(crate) header: PendingHeaderV1,
    _lease: Arc<()>,
    root: BoundLoupistRoot,
}
fn lease(root: &BoundLoupistRoot, h: PendingHeaderV1) -> StoreResult<Prepared> {
    let lease = register_lease(root, &h.nonce)?;
    Ok(Prepared {
        header: h,
        _lease: lease,
        root: root.clone(),
    })
}
fn register_lease(root: &BoundLoupistRoot, nonce: &str) -> StoreResult<Arc<()>> {
    let mut leases = super::lock_store(&LEASES)?;
    leases.retain(|_, weak| weak.strong_count() != 0);
    let key = (root.identity().ok_or(STALE)?, nonce.to_owned());
    if leases.get(&key).and_then(Weak::upgrade).is_some() {
        return Err(STALE);
    }
    let lease = Arc::new(());
    leases.insert(key, Arc::downgrade(&lease));
    Ok(lease)
}

/// A live fallback may prepare retained Sources even when the private pending
/// budget is exhausted. This claim has no manifest, ticket, or replay rights.
pub(crate) struct LivePromotion {
    owner: String,
    nonce: String,
    file_key: String,
    witness: ResetWitness,
    root: BoundLoupistRoot,
    lease: Arc<()>,
}
pub(crate) fn begin_live_promotion(
    store: &SqliteStore,
    owner: &str,
    thread: &str,
    witness: &ResetWitness,
) -> StoreResult<LivePromotion> {
    if !id(owner) || !id(thread) {
        return Err(invalid("invalid live Source promotion scope"));
    }
    let lifetime = lifetime(store, owner)?;
    let _lifetime = super::lock_store(&lifetime)?;
    let root = bound_root(store, owner)?;
    let gate = root_lock(&root)?;
    let _guard = super::lock_store(&gate)?;
    same_root(store, owner, &root)?;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let file_key = format!("{}{nonce}", scope(CHARGE, owner, thread));
    let lease = register_lease(&root, &nonce)?;
    with_tx(store, owner, |tx| {
        if !witness.current(tx, owner)? {
            return Err(RESET);
        }
        if keys(tx, &prefix(CHARGE, owner))?.len() >= 4096 {
            return Err(invalid("too many active promotions"));
        }
        put(
            tx,
            &file_key,
            &Charge {
                phase: Phase::LivePromotion,
                length: 0,
                admission: String::new(),
                promotions: BTreeSet::new(),
            },
        )
    })?;
    Ok(LivePromotion {
        owner: owner.into(),
        nonce,
        file_key,
        root,
        witness: witness.clone(),
        lease,
    })
}
fn active(root: &BoundLoupistRoot, nonce: &str) -> StoreResult<bool> {
    Ok(super::lock_store(&LEASES)?
        .get(&(
            root.identity()
                .ok_or(invalid("missing pending root identity"))?,
            nonce.to_owned(),
        ))
        .and_then(Weak::upgrade)
        .is_some())
}
fn bound_root(store: &SqliteStore, owner: &str) -> StoreResult<BoundLoupistRoot> {
    store
        .lock_bound_loupist(owner, false)?
        .pending_root(store)
        .ok_or(invalid("no durable pending data directory"))
}
fn same_root(store: &SqliteStore, owner: &str, root: &BoundLoupistRoot) -> StoreResult<()> {
    let active = bound_root(store, owner)?;
    if active.identity() != root.identity() || active.path() != root.path() {
        return Err(STALE);
    }
    Ok(())
}
fn read_file(
    root: &BoundLoupistRoot,
    h: &PendingHeaderV1,
) -> crate::knowledge::KnowledgeResult<Vec<u8>> {
    use crate::knowledge::KnowledgeError::MissingBytes;
    PendingDir::owner(root, &owner_token(&h.loupist_id), false)?
        .ok_or(MissingBytes)?
        .thread(&thread_token(&h.loupist_id, &h.thread_id), false)?
        .ok_or(MissingBytes)?
        .read(&h.nonce, h.payload_length, &h.payload_digest)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn stage(
    store: &SqliteStore,
    chat: &ChatSession,
    message_id: &str,
    user_id: &str,
    run_id: &str,
    witness: ResetWitness,
    payload_version: u32,
    length: usize,
    encode: impl FnOnce() -> StoreResult<Vec<u8>>,
    reviewed: Vec<String>,
    leaving_ids: Vec<String>,
    now: i64,
) -> StoreResult<Prepared> {
    let owner = &chat.loupist_id;
    if !(1..=2).contains(&payload_version) || length == 0 || length > MAX_BYTES {
        return Err(invalid("pending save exceeds quota"));
    }
    let lifetime = lifetime(store, owner)?;
    let _lifetime = super::lock_store(&lifetime)?;
    let root = bound_root(store, owner)?;
    let gate = root_lock(&root)?;
    let _guard = super::lock_store(&gate)?;
    same_root(store, owner, &root)?;
    let mut h = PendingHeaderV1 {
        loupist_id: owner.clone(),
        thread_id: chat.id.clone(),
        message_id: message_id.into(),
        user_id: user_id.into(),
        run_id: run_id.into(),
        binding: lineage(chat, user_id, message_id, run_id).ok_or(STALE)?,
        witness,
        nonce: uuid::Uuid::new_v4().simple().to_string(),
        checkpoint_order: 1,
        generation: 1,
        state: SaveState::Live,
        created_at_ms: now,
        pending_at_ms: None,
        due_at_ms: now,
        attempts: 0,
        reviewed,
        leaving_ids,
        payload_version,
        payload_length: length,
        payload_digest: "0".repeat(64),
    };
    h.check(owner, &h.key(TICKET))?;
    if serde_json::to_vec(&h)?.len() > MAX_HEADER - 128 {
        return Err(invalid("pending save header too large"));
    }
    #[cfg(test)]
    crate::pending_crash_probe::at("before_reservation");
    make_room(store, &root, owner, length, now)?;
    with_tx(store, owner, |tx| {
        if !h.witness.current(tx, owner)? {
            return Err(RESET);
        }
        if keys(tx, &prefix(CHARGE, owner))?.len() >= 4096 {
            return Err(invalid("too many pending save files"));
        }
        if get::<PendingHeaderV1>(tx, &h.key(TICKET))?.is_some()
            || get::<Marker>(tx, &h.key(MARKER))?.is_some()
        {
            return Err(STALE);
        }
        let counter = format!(
            "{}{}",
            prefix("pending-order/v1", owner),
            thread_token(owner, &chat.id)
        );
        h.checkpoint_order = get::<u64>(tx, &counter)?
            .unwrap_or_default()
            .checked_add(1)
            .ok_or(STALE)?;
        put(tx, &counter, &h.checkpoint_order)?;
        put(
            tx,
            &h.file(),
            &Charge {
                phase: Phase::Reserved,
                length,
                admission: String::new(),
                promotions: Default::default(),
            },
        )
    })?;
    #[cfg(test)]
    crate::pending_crash_probe::at("reserved");
    let payload = encode()?;
    if payload.len() != length {
        return Err(invalid("pending encoder length changed"));
    }
    h.payload_digest = crate::util::sha256(&payload);
    with_tx(store, owner, |tx| {
        let mut c = get::<Charge>(tx, &h.file())?.ok_or(STALE)?;
        if !h.witness.current(tx, owner)? || c.phase != Phase::Reserved {
            return Err(RESET);
        }
        c.admission = h.attestation()?;
        put(tx, &h.file(), &c)
    })?;
    let prepared = lease(&root, h)?;
    let h = &prepared.header;
    let dir = PendingDir::owner(&root, &owner_token(owner), true)
        .map_err(invalid)?
        .ok_or(STALE)?
        .thread(&thread_token(owner, &chat.id), true)
        .map_err(invalid)?
        .ok_or(STALE)?;
    dir.write(&h.nonce, &payload).map_err(invalid)?;
    same_root(store, owner, &root)?;
    // A local catalog admission is independent of the portable folder.
    let catalog = store.lock()?;
    let profile = super::loupist_profile_in(&catalog, owner)?;
    put(
        &catalog,
        &admission_key(h),
        &Admission {
            binding: binding_token(&profile)?,
            epoch: h.witness.incarnation.clone(),
            proof: h.attestation()?,
        },
    )?;
    Ok(prepared)
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Admission {
    binding: String,
    epoch: String,
    proof: String,
}
fn admission_key(h: &PendingHeaderV1) -> String {
    format!(
        "{}{}",
        prefix("pending-admission/v1", &h.loupist_id),
        h.nonce
    )
}
/// A matching catalog proof covers the complete immutable input even when a
/// closed folder was copied. Host actions additionally require its original binding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TicketAdmission {
    Unverified,
    OwnerItems,
    OriginalBinding,
}

pub(crate) fn admission_in(
    db: &Connection,
    schema: &str,
    h: &PendingHeaderV1,
) -> StoreResult<TicketAdmission> {
    let query = match schema {
        "main" => "SELECT a.data_json,p.data_json FROM main.app_settings a JOIN main.loupist_profiles p ON p.id=?2 WHERE a.id=?1",
        "save_catalog" => "SELECT a.data_json,p.data_json FROM save_catalog.app_settings a JOIN save_catalog.loupist_profiles p ON p.id=?2 WHERE a.id=?1",
        _ => return Err(STALE),
    };
    let row: Option<(String, String)> = db
        .query_row(query, params![admission_key(h), h.loupist_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    let Some((stored, profile)) = row else {
        return Ok(TicketAdmission::Unverified);
    };
    let proof: Admission = serde_json::from_str(&stored)?;
    if proof.proof != h.attestation()? || proof.epoch != h.witness.incarnation {
        return Ok(TicketAdmission::Unverified);
    }
    let profile: crate::domain::LoupistProfile = serde_json::from_str(&profile)?;
    Ok(if proof.binding == binding_token(&profile)? {
        TicketAdmission::OriginalBinding
    } else {
        TicketAdmission::OwnerItems
    })
}

#[cfg(test)]
fn locally_admitted(store: &SqliteStore, h: &PendingHeaderV1) -> StoreResult<bool> {
    let catalog = store.lock()?;
    Ok(admission_in(&catalog, "main", h)? == TicketAdmission::OriginalBinding)
}

pub(crate) fn publish(tx: &Transaction<'_>, prepared: &Prepared) -> StoreResult<bool> {
    let h = &prepared.header;
    let current = tx
        .path()
        .and_then(|p| std::path::Path::new(p).parent())
        .ok_or(STALE)
        .and_then(|p| BoundLoupistRoot::open_unbound(p.to_owned()).map_err(invalid))?;
    if current.identity() != prepared.root.identity() || current.path() != prepared.root.path() {
        marker(tx, h, "revoked")?;
        return Ok(false);
    }
    let charge = get::<Charge>(tx, &h.file())?;
    if let Some(reason) = h.witness.invalid_reason(tx, &h.loupist_id)? {
        marker(tx, h, reason)?;
        return Ok(false);
    }
    if get::<PendingHeaderV1>(tx, &h.key(TICKET))?.as_ref() == Some(h) {
        return Ok(true);
    }
    let Some(mut charge) = charge.filter(|c| c.phase == Phase::Reserved) else {
        marker(tx, h, "unavailable")?;
        return Ok(false);
    };
    if charge.admission != h.attestation()?
        || charge.length != h.payload_length
        || chat_in(tx, &h.loupist_id, &h.thread_id)?
            .and_then(|c| lineage(&c, &h.user_id, &h.message_id, &h.run_id))
            .as_ref()
            != Some(&h.binding)
    {
        return Err(STALE);
    }
    if get::<PendingHeaderV1>(tx, &h.key(TICKET))?.is_some() {
        return Err(STALE);
    }
    charge.phase = Phase::Published;
    put(tx, &h.file(), &charge)?;
    put(tx, &h.key(TICKET), h)?;
    Ok(true)
}

/// Repair only entries under the actual owner's hash. Unknown-format rows
/// cannot vouch for their own scope or cleanup names. Recover the reply from
/// the canonical Chat and let the private namespace sweep locate its bytes.
fn repair_control_rows(db: &Connection, owner: &str) -> StoreResult<()> {
    for k in keys(db, &prefix(CHARGE, owner))? {
        if file_parts(owner, &k).is_err() {
            remove(db, &k)?;
            continue;
        }
        match get::<Charge>(db, &k) {
            Ok(Some(c))
                if (c.length > 0 || matches!(c.phase, Phase::LivePromotion | Phase::Cleanup))
                    && c.length <= MAX_BYTES
                    && c.promotions.iter().all(|d| hex_id(d, 64)) => {}
            Ok(_) | Err(StoreError::Json(_)) => put(
                db,
                &k,
                &Charge {
                    phase: Phase::Cleanup,
                    length: MAX_BYTES,
                    admission: String::new(),
                    promotions: Default::default(),
                },
            )?,
            Err(e) => return Err(e),
        }
    }
    let mut broken = BTreeSet::new();
    for k in keys(db, &prefix(TICKET, owner))? {
        match get::<PendingHeaderV1>(db, &k) {
            Ok(Some(h)) if h.check(owner, &k).is_ok() => (),
            Ok(_) | Err(StoreError::Json(_)) => {
                remove(db, &k)?;
                broken.insert(k);
            }
            Err(e) => return Err(e),
        }
    }
    if broken.is_empty() {
        return Ok(());
    }
    let mut q = db.prepare("SELECT data_json FROM main.chat_sessions WHERE loupist_id=?1")?;
    let mut rows = q.query([owner])?;
    while let Some(row) = rows.next()? {
        let chat: ChatSession = match super::from_json(&row.get::<_, String>(0)?) {
            Ok(chat) => chat,
            Err(StoreError::Json(_)) => continue,
            Err(error) => return Err(error),
        };
        let mut original = None;
        for m in &chat.messages {
            if m.role == ChatRole::User && !m.steer {
                original = Some(m);
                continue;
            }
            let Some(user) = original else { continue };
            if m.role != ChatRole::Assistant || !broken.remove(&key(TICKET, owner, &chat.id, &m.id))
            {
                continue;
            }
            if let Some(binding) = lineage(&chat, &user.id, &m.id, "recovery") {
                put(
                    db,
                    &key(MARKER, owner, &chat.id, &m.id),
                    &Marker {
                        owner: owner.into(),
                        thread: chat.id.clone(),
                        reply: m.id.clone(),
                        user: user.id.clone(),
                        run: "recovery".into(),
                        nonce: None,
                        binding,
                        reason: "unavailable".into(),
                        generation: (1_u64 << 53) - 1,
                    },
                )?;
            }
        }
    }
    Ok(())
}

pub(crate) fn headers(db: &Connection, owner: &str) -> StoreResult<Vec<PendingHeaderV1>> {
    let mut q=db.prepare("SELECT id, CASE WHEN length(CAST(data_json AS BLOB)) <= ?2 THEN data_json ELSE '' END FROM main.app_settings
        WHERE id GLOB 'pending-save/v1/*' AND json_valid(data_json) AND json_extract(data_json,'$.loupistId')=?1 AND id GLOB ?3
        ORDER BY json_extract(data_json,'$.threadId'), json_extract(data_json,'$.checkpointOrder')")?;
    let mut rows = q.query(params![
        owner,
        MAX_HEADER as i64,
        format!("{}*", prefix(TICKET, owner))
    ])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let k: String = row.get(0)?;
        let raw: String = row.get(1)?;
        if let Ok(h) = serde_json::from_str::<PendingHeaderV1>(&raw) {
            if h.check(owner, &k).is_ok() {
                out.push(h);
            }
        }
    }
    Ok(out)
}
pub(crate) fn tickets(store: &SqliteStore, owner: &str) -> StoreResult<Vec<PendingHeaderV1>> {
    headers(&*store.lock_loupist(owner)?, owner)
}
fn exact(db: &Connection, h: &PendingHeaderV1) -> StoreResult<()> {
    h.check(&h.loupist_id, &h.key(TICKET))?;
    if get::<PendingHeaderV1>(db, &h.key(TICKET))?.as_ref() != Some(h) {
        return Err(STALE);
    }
    Ok(())
}
pub(crate) fn validate(tx: &Transaction<'_>, h: &PendingHeaderV1) -> StoreResult<()> {
    exact(tx, h)?;
    if !h.witness.current(tx, &h.loupist_id)? {
        return Err(RESET);
    }
    let charge = get::<Charge>(tx, &h.file())?.ok_or(STALE)?;
    if charge.phase != Phase::Published
        || charge.length != h.payload_length
        || charge.admission != h.attestation()?
    {
        return Err(STALE);
    }
    if h.state != SaveState::Live
        || !(1..=2).contains(&h.payload_version)
        || chat_in(tx, &h.loupist_id, &h.thread_id)?
            .and_then(|c| lineage(&c, &h.user_id, &h.message_id, &h.run_id))
            .as_ref()
            != Some(&h.binding)
    {
        return Err(STALE);
    }
    Ok(())
}
fn retire(db: &Connection, h: &PendingHeaderV1, reason: Option<&str>) -> StoreResult<()> {
    exact(db, h)?;
    if let Some(mut c) = get::<Charge>(db, &h.file())? {
        c.phase = Phase::Cleanup;
        put(db, &h.file(), &c)?;
    }
    if let Some(reason) = reason {
        marker(db, h, reason)?;
    }
    remove(db, &h.key(TICKET))
}
pub(crate) fn consume(tx: &Transaction<'_>, h: &PendingHeaderV1) -> StoreResult<()> {
    validate(tx, h)?;
    retire(tx, h, Some("applied"))?;
    #[cfg(test)]
    crate::pending_crash_probe::at("consumed");
    Ok(())
}
/// An uncertain COMMIT is settled only by the receipt for this particular
/// consumed generation. A new incarnation of the same reply ID cannot win.
pub(crate) fn consumed_in(tx: &Transaction<'_>, h: &PendingHeaderV1) -> StoreResult<bool> {
    if lookup(tx, &h.loupist_id, &h.thread_id, &h.message_id)?.is_some() {
        return Ok(false);
    }
    let marker = terminal(tx, &h.loupist_id, &h.thread_id, &h.message_id)?;
    Ok(marker.is_some_and(|m| {
        m.reason == "applied"
            && m.nonce.as_deref() == Some(h.nonce.as_str())
            && m.run == h.run_id
            && m.user == h.user_id
            && m.binding == h.binding
            && h.generation.checked_add(1) == Some(m.generation)
    }))
}
pub(crate) fn read(store: &SqliteStore, h: &PendingHeaderV1) -> StoreResult<Vec<u8>> {
    let lifetime = lifetime(store, &h.loupist_id)?;
    let _lifetime = super::lock_store(&lifetime)?;
    let root = bound_root(store, &h.loupist_id)?;
    let gate = root_lock(&root)?;
    let _guard = super::lock_store(&gate)?;
    with_tx(store, &h.loupist_id, |tx| validate(tx, h))?;
    let bytes = read_file(&root, h).map_err(payload_error)?;
    same_root(store, &h.loupist_id, &root)?;
    Ok(bytes)
}

pub(crate) fn mark_pending(
    store: &SqliteStore,
    h: &PendingHeaderV1,
    now: i64,
    failed: bool,
) -> StoreResult<()> {
    with_tx(store, &h.loupist_id, |tx| {
        mark_pending_in(tx, h, now, failed)
    })
}
pub(crate) fn mark_pending_in(
    tx: &Transaction<'_>,
    h: &PendingHeaderV1,
    now: i64,
    failed: bool,
) -> StoreResult<()> {
    exact(tx, h)?;
    if h.state != SaveState::Live {
        return Err(STALE);
    }
    if let Some(reason) = h.witness.invalid_reason(tx, &h.loupist_id)? {
        return retire(tx, h, Some(reason));
    }
    let mut next = h.clone();
    next.state = SaveState::Pending;
    next.generation = next.generation.checked_add(1).ok_or(STALE)?;
    next.pending_at_ms.get_or_insert(now);
    let wait = if failed {
        next.attempts = next.attempts.saturating_add(1);
        [1, 5, 30, 120][(next.attempts - 1).min(3) as usize] * 60_000
    } else {
        0
    };
    next.due_at_ms = now.saturating_add(wait);
    put(tx, &h.key(TICKET), &next)
}

/// Keeps seeded controls dormant across a native restart until a manual retry.
#[cfg(any(test, feature = "e2e"))]
pub(crate) fn seed_dormant_in(
    tx: &Transaction<'_>,
    h: &PendingHeaderV1,
    now: i64,
) -> StoreResult<()> {
    mark_pending_in(tx, h, now, false)?;
    let key = h.key(TICKET);
    let mut pending: PendingHeaderV1 = get(tx, &key)?.ok_or(STALE)?;
    pending.due_at_ms = now.saturating_add(24 * 60 * 60 * 1000);
    put(tx, &key, &pending)
}

fn lookup(
    db: &Connection,
    owner: &str,
    thread: &str,
    reply: &str,
) -> StoreResult<Option<PendingHeaderV1>> {
    let k = key(TICKET, owner, thread, reply);
    let h = get::<PendingHeaderV1>(db, &k)?;
    if let Some(h) = &h {
        h.check(owner, &k)?;
        if h.thread_id != thread || h.message_id != reply {
            return Err(STALE);
        }
    }
    Ok(h)
}
fn terminal(
    db: &Connection,
    owner: &str,
    thread: &str,
    reply: &str,
) -> StoreResult<Option<Marker>> {
    let m = get::<Marker>(db, &key(MARKER, owner, thread, reply))?;
    if m.as_ref()
        .is_some_and(|m| m.owner != owner || m.thread != thread || m.reply != reply)
    {
        return Err(STALE);
    }
    Ok(m)
}
pub(crate) fn wake(
    store: &SqliteStore,
    owner: &str,
    thread: &str,
    reply: &str,
    now: i64,
) -> StoreResult<()> {
    let retired = with_tx(store, owner, |tx| {
        let Some(mut h) = lookup(tx, owner, thread, reply)? else {
            return if terminal(tx, owner, thread, reply)?.is_some_and(|m| m.reason == "reset") {
                Err(RESET)
            } else {
                Err(STALE)
            };
        };
        let invalid = h
            .witness
            .invalid_reason(tx, owner)?
            .or_else(|| h.expired(now).then_some("expired"));
        if let Some(reason) = invalid {
            retire(tx, &h, Some(reason))?;
            return Ok(Some(reason));
        }
        if h.state != SaveState::Pending {
            return Err(STALE);
        }
        if h.due_at_ms > now {
            h.due_at_ms = now;
            h.generation = h.generation.checked_add(1).ok_or(STALE)?;
            put(tx, &h.key(TICKET), &h)?;
        }
        Ok(None)
    })?;
    if let Some(reason) = retired {
        reconcile(store, owner, now)?;
        return Err(if reason == "reset" { RESET } else { STALE });
    }
    Ok(())
}
pub(crate) fn claim(store: &SqliteStore, h: &PendingHeaderV1, now: i64) -> StoreResult<Prepared> {
    let owner = &h.loupist_id;
    let lifetime = lifetime(store, owner)?;
    let _lifetime = super::lock_store(&lifetime)?;
    let root = bound_root(store, owner)?;
    let gate = root_lock(&root)?;
    let _guard = super::lock_store(&gate)?;
    same_root(store, owner, &root)?;
    with_tx(store, owner, |tx| {
        exact(tx, h)?;
        if h.state != SaveState::Pending
            || now < h.due_at_ms
            || h.expired(now)
            || headers(tx, owner)?
                .iter()
                .find(|v| v.thread_id == h.thread_id)
                != Some(h)
        {
            return Err(STALE);
        }
        let mut next = h.clone();
        next.state = SaveState::Live;
        next.generation = next.generation.checked_add(1).ok_or(STALE)?;
        put(tx, &h.key(TICKET), &next)?;
        validate(tx, &next)?;
        lease(&root, next)
    })
}
pub(crate) fn discard(
    store: &SqliteStore,
    owner: &str,
    thread: &str,
    reply: &str,
) -> StoreResult<()> {
    with_tx(store, owner, |tx| {
        if let Some(h) = lookup(tx, owner, thread, reply)? {
            if h.state != SaveState::Pending {
                return Err(STALE);
            }
            retire(tx, &h, Some("discarded"))?;
        } else if !terminal(tx, owner, thread, reply)?.is_some_and(|m| m.reason == "discarded") {
            return Err(STALE);
        }
        Ok(())
    })?;
    reconcile(store, owner, crate::commands::now_ms())
}
pub(super) fn guard_replacement(
    tx: &Transaction<'_>,
    table: &str,
    chat: &ChatSession,
) -> StoreResult<()> {
    super::save_outcomes::keep_replies(tx, table, chat)?;
    let schema = match table {
        "main.chat_sessions" => "main",
        "asset_folder.chat_sessions" => "asset_folder",
        _ => return Err(STALE),
    };
    let mut q = tx.prepare(&format!(
        "SELECT CASE WHEN length(CAST(data_json AS BLOB))<={MAX_HEADER} THEN data_json ELSE '' END
        FROM {schema}.app_settings WHERE id GLOB ?1"
    ))?;
    let mut rows = q.query([format!("{}*", scope(TICKET, &chat.loupist_id, &chat.id))])?;
    while let Some(row) = rows.next()? {
        let h: PendingHeaderV1 = serde_json::from_str(&row.get::<_, String>(0)?)?;
        if h.loupist_id != chat.loupist_id
            || h.thread_id != chat.id
            || lineage(chat, &h.user_id, &h.message_id, &h.run_id).as_ref() != Some(&h.binding)
        {
            return Err(StoreError::Conflict(
                "Chat contains an unsettled Memory save",
            ));
        }
    }
    Ok(())
}

fn cleanup_prefix(tx: &Connection, file_prefix: &str) -> StoreResult<()> {
    for k in keys(tx, file_prefix)? {
        let mut c = get::<Charge>(tx, &k)?.ok_or(STALE)?;
        c.phase = Phase::Cleanup;
        put(tx, &k, &c)?;
    }
    Ok(())
}
pub(super) fn retire_chat(tx: &Transaction<'_>, owner: &str, thread: &str) -> StoreResult<()> {
    // A committed deletion forgets the marker too. The nonce charge remains
    // until both private names and any unreferenced promotions are gone.
    if headers(tx, owner)?
        .iter()
        .any(|h| h.thread_id == thread && h.state == SaveState::Live)
    {
        return Err(StoreError::Conflict(
            "this Loupist target already has an active run",
        ));
    }
    super::save_outcomes::forget_thread(tx, owner, thread)?;
    cleanup_prefix(tx, &scope(CHARGE, owner, thread))?;
    for kind in [TICKET, MARKER] {
        for k in keys(tx, &scope(kind, owner, thread))? {
            remove(tx, &k)?;
        }
    }
    remove(
        tx,
        &format!(
            "{}{}",
            prefix("pending-order/v1", owner),
            thread_token(owner, thread)
        ),
    )
}
pub(crate) fn retire_owner(tx: &Transaction<'_>, owner: &str, reason: &str) -> StoreResult<()> {
    let settings:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name='app_settings' AND type='table')",[],|r|r.get(0))?;
    if !settings {
        return Ok(());
    }
    repair_control_rows(tx, owner)?;
    if matches!(reason, "reset" | "erased") {
        super::save_outcomes::forget_owner(tx, owner)?;
    }
    for h in headers(tx, owner)? {
        retire(tx, &h, (reason != "erased").then_some(reason))?;
    }
    cleanup_prefix(tx, &prefix(CHARGE, owner))?;
    if reason == "erased" {
        if !keys(tx, &prefix(CHARGE, owner))?.is_empty() {
            put(
                tx,
                &format!("pending-purge/v1/{}", owner_token(owner)),
                &owner,
            )?;
        }
        for kind in [MARKER, "pending-order/v1", "pending-admission/v1"] {
            for k in keys(tx, &prefix(kind, owner))? {
                remove(tx, &k)?;
            }
        }
    }
    if reason != "reset" {
        remove(tx, &incarnation_key(owner))?;
    }
    Ok(())
}
pub(crate) fn retire_in(
    tx: &Transaction<'_>,
    h: &PendingHeaderV1,
    reason: &str,
) -> StoreResult<()> {
    retire(tx, h, Some(reason))
}
pub(crate) fn reject(store: &SqliteStore, h: &PendingHeaderV1, reason: &str) -> StoreResult<()> {
    if !matches!(
        reason,
        "unsupported" | "unavailable" | "expired" | "reset" | "revoked" | "discarded"
    ) {
        return Err(invalid("invalid retirement reason"));
    }
    with_tx(store, &h.loupist_id, |tx| retire_in(tx, h, reason))?;
    reconcile(store, &h.loupist_id, crate::commands::now_ms())
}

fn used(db: &Connection, owner: &str) -> StoreResult<usize> {
    let mut bytes = 0usize;
    for k in keys(db, &prefix(CHARGE, owner))? {
        bytes = bytes
            .checked_add(get::<Charge>(db, &k)?.ok_or(STALE)?.length)
            .ok_or(STALE)?;
    }
    Ok(bytes)
}
fn make_room(
    store: &SqliteStore,
    root: &BoundLoupistRoot,
    owner: &str,
    size: usize,
    now: i64,
) -> StoreResult<()> {
    sweep_files(store, root, owner)?;
    loop {
        let evicted = with_tx(store, owner, |tx| {
            if used(tx, owner)?
                .checked_add(size)
                .is_some_and(|n| n <= MAX_BYTES)
            {
                return Ok(false);
            }
            let head = headers(tx, owner)?
                .into_iter()
                .filter(|h| h.state == SaveState::Pending)
                .min_by_key(|h| {
                    (
                        h.pending_at_ms.unwrap_or(h.created_at_ms),
                        h.checkpoint_order,
                    )
                })
                .ok_or(StoreError::Conflict("pending save quota is full"))?;
            let reason = if head.expired(now) {
                "expired"
            } else {
                "evicted"
            };
            retire(tx, &head, Some(reason))?;
            Ok(true)
        })?;
        if !evicted {
            return Ok(());
        }
        sweep_files(store, root, owner)?;
    }
}

fn file_parts<'a>(owner: &str, k: &'a str) -> StoreResult<(&'a str, &'a str)> {
    let (thread, nonce) = k
        .strip_prefix(&prefix(CHARGE, owner))
        .and_then(|k| k.split_once('/'))
        .ok_or(STALE)?;
    if !hex_id(thread, 64) || !hex_id(nonce, 32) {
        return Err(invalid("invalid pending cleanup key"));
    }
    Ok((thread, nonce))
}

/// Called under the root protocol guard. A SQLite transaction first preserves
/// the cleanup intent, then no DB mutex is needed for staged payload unlink.
fn sweep_files(store: &SqliteStore, root: &BoundLoupistRoot, owner: &str) -> StoreResult<()> {
    same_root(store, owner, root)?;
    let dir = PendingDir::owner(root, &owner_token(owner), false).map_err(invalid)?;
    let mut files = BTreeSet::new();
    let mut failure = None;
    if let Some(dir) = &dir {
        for thread in dir.names(true).map_err(invalid)? {
            let entries = dir
                .thread(&thread, false)
                .and_then(|f| f.map(|f| f.names(false)).transpose());
            match entries {
                Ok(Some(names)) => {
                    for name in names {
                        let nonce = name.strip_suffix(".partial").unwrap_or(&name);
                        files.insert(format!("{}{thread}/{nonce}", prefix(CHARGE, owner)));
                    }
                }
                Ok(None) => (),
                Err(e) => {
                    failure.get_or_insert_with(|| invalid(e));
                }
            }
        }
    }
    let cleanup = with_tx(store, owner, |tx| {
        let indexed: BTreeSet<String> = headers(tx, owner)?.into_iter().map(|h| h.file()).collect();
        for k in &files {
            if get::<Charge>(tx, k)?.is_none() && !indexed.contains(k) {
                // Unindexed partials have no trustworthy length. Count a full
                // budget until unlink succeeds rather than trusting that file.
                put(
                    tx,
                    k,
                    &Charge {
                        phase: Phase::Cleanup,
                        length: MAX_BYTES,
                        admission: String::new(),
                        promotions: Default::default(),
                    },
                )?;
            }
        }
        let mut cleanup = Vec::new();
        for k in keys(tx, &prefix(CHARGE, owner))? {
            let (_, nonce) = file_parts(owner, &k)?;
            let mut c = get::<Charge>(tx, &k)?.ok_or(STALE)?;
            if c.phase == Phase::Cleanup || (!indexed.contains(&k) && !active(root, nonce)?) {
                c.phase = Phase::Cleanup;
                put(tx, &k, &c)?;
                cleanup.push(k);
            }
        }
        Ok(cleanup)
    })?;
    for k in cleanup {
        if let Err(e) = unlink_charge(store, root, owner, dir.as_ref(), &k) {
            failure.get_or_insert(e);
        }
    }
    failure.map_or(Ok(()), Err)
}

fn unlink_charge(
    store: &SqliteStore,
    root: &BoundLoupistRoot,
    owner: &str,
    dir: Option<&PendingDir>,
    k: &str,
) -> StoreResult<()> {
    let (thread, nonce) = file_parts(owner, k)?;
    if let Some(dir) = dir {
        if let Some(folder) = dir.thread(thread, false).map_err(invalid)? {
            #[cfg(test)]
            crate::pending_crash_probe::at("before_unlink");
            folder.unlink(nonce).map_err(invalid)?;
            #[cfg(test)]
            crate::pending_crash_probe::at("unlinked");
            folder
                .unlink(&format!("{nonce}.partial"))
                .map_err(invalid)?;
        }
    }
    same_root(store, owner, root)?;
    let promotion_key = format!("{}{nonce}", promotion_scope(root)?);
    // An imported cleanup record may name any digest. Only a matching
    // independent local installation receipt can authorize retained unlink.
    let scope = promotion_scope(root)?;
    let (local, permits) = {
        let catalog = store.lock()?;
        let local = get::<BTreeMap<String, bool>>(&catalog, &promotion_key)?.unwrap_or_default();
        let mut permits = BTreeMap::new();
        if !local.is_empty() {
            for key in keys(&catalog, &scope)? {
                if key != promotion_key {
                    if let Some(data) = get::<BTreeMap<String, bool>>(&catalog, &key)? {
                        permits.insert(key[scope.len()..].to_owned(), data);
                    }
                }
            }
        }
        (local, permits)
    };
    let _gc = blob_guard(root, true)?;
    with_tx(store, owner, |tx| {
        let Some(mut charge) = get::<Charge>(tx, k)? else {
            return Ok(());
        };
        if charge.phase != Phase::Cleanup {
            return Err(STALE);
        }
        let claimed = local
            .iter()
            .filter(|(digest, _)| charge.promotions.contains(digest.as_str()))
            .map(|(digest, owned)| (digest.clone(), *owned))
            .collect();
        cleanup_promotions(tx, root, k, nonce, &claimed, &permits)?;
        charge.promotions.clear();
        put(tx, k, &charge)
    })?;
    drop(_gc);
    let catalog = store.lock()?;
    remove(
        &catalog,
        &format!("{}{}", prefix("pending-admission/v1", owner), nonce),
    )?;
    remove(&catalog, &promotion_key)?;
    drop(catalog);
    // Keep the locator through both file unlink and catalog cleanup.
    // Every crash boundary before this acknowledgement remains discoverable.
    with_tx(store, owner, |tx| remove(tx, k))?;
    Ok(())
}

fn promotion_scope(root: &BoundLoupistRoot) -> StoreResult<String> {
    let identity = serde_json::to_string(&root.identity().ok_or(STALE)?)?;
    Ok(format!(
        "pending-promotion/v1/{}/",
        token("blob-root", &[&identity])
    ))
}
fn cleanup_promotions(
    tx: &Transaction<'_>,
    root: &BoundLoupistRoot,
    own: &str,
    nonce: &str,
    digests: &BTreeMap<String, bool>,
    permits: &BTreeMap<String, BTreeMap<String, bool>>,
) -> StoreResult<()> {
    for (digest, owned) in digests {
        if !hex_id(digest, 64) {
            return Err(invalid("invalid promotion digest"));
        }
        crate::knowledge::BlobStore::unlink_promotion(root, digest, Some(nonce))
            .map_err(invalid)?;
        if !owned {
            continue;
        }
        let retained: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM main.knowledge_blobs WHERE digest=?1)",
            [digest],
            |r| r.get(0),
        )?;
        if retained {
            continue;
        }
        let mut shared = false;
        for key in keys(tx, &format!("{CHARGE}/"))? {
            if key != own
                && key
                    .rsplit('/')
                    .next()
                    .and_then(|nonce| permits.get(nonce))
                    .is_some_and(|p| p.contains_key(digest))
                && get::<Charge>(tx, &key)?.is_some_and(|c| c.promotions.contains(digest))
            {
                shared = true;
                break;
            }
        }
        if !shared {
            crate::knowledge::BlobStore::unlink_promotion(root, digest, None).map_err(invalid)?;
        }
    }
    Ok(())
}

/// Install validated Source bytes *before* writer admission. The candidate
/// digest becomes durable before entering the retained namespace, so recovery
/// never needs to enumerate the ordinary SHA tree.
pub(crate) fn promote(
    store: &SqliteStore,
    h: &PendingHeaderV1,
    bytes: &[u8],
) -> StoreResult<String> {
    install_claimed(
        store,
        &h.loupist_id,
        &h.nonce,
        &h.file(),
        bytes,
        |tx, phase| {
            validate(tx, h)?;
            if phase != Phase::Published {
                return Err(STALE);
            }
            Ok(())
        },
    )
}
fn install_claimed(
    store: &SqliteStore,
    owner: &str,
    nonce: &str,
    file_key: &str,
    bytes: &[u8],
    check: impl FnOnce(&Transaction<'_>, Phase) -> StoreResult<()>,
) -> StoreResult<String> {
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(invalid("pending Source exceeds 8 MiB"));
    }
    let lifetime = lifetime(store, owner)?;
    let _lifetime = super::lock_store(&lifetime)?;
    let root = bound_root(store, owner)?;
    let gate = root_lock(&root)?;
    let _guard = super::lock_store(&gate)?;
    let _installation = blob_guard(&root, false)?;
    let digest = crate::util::sha256(bytes);
    with_tx(store, owner, |tx| {
        let mut charge = get::<Charge>(tx, file_key)?.ok_or(STALE)?;
        check(tx, charge.phase)?;
        charge.promotions.insert(digest.clone());
        put(tx, file_key, &charge)
    })?;
    let scope = promotion_scope(&root)?;
    let exists = crate::knowledge::BlobStore::promotion_exists(&root, &digest).map_err(invalid)?;
    {
        let catalog = store.lock()?;
        let mut owned = !exists;
        if !owned {
            for k in keys(&catalog, &scope)? {
                if get::<BTreeMap<String, bool>>(&catalog, &k)?
                    .is_some_and(|c| c.get(&digest) == Some(&true))
                {
                    owned = true;
                    break;
                }
            }
        }
        let k = format!("{scope}{nonce}");
        let mut permits = get::<BTreeMap<String, bool>>(&catalog, &k)?.unwrap_or_default();
        permits.insert(digest.clone(), owned);
        put(&catalog, &k, &permits)?;
    }
    #[cfg(test)]
    tests::after_promotion_claim();
    // A crash between temp fsync and no-replace publication leaves precisely
    // this private partial. A rebooted claimant may safely restart it.
    crate::knowledge::BlobStore::unlink_promotion(&root, &digest, Some(nonce)).map_err(invalid)?;
    crate::knowledge::BlobStore::install_promotion(&root, &digest, nonce, bytes)
        .map_err(invalid)?;
    same_root(store, owner, &root)?;
    Ok(digest)
}

/// Startup, bind and idle all use the same recovery rules. Reopening an
/// abandoned live checkpoint makes it pending once, preserving its due order.
pub(crate) fn reconcile(store: &SqliteStore, owner: &str, now: i64) -> StoreResult<()> {
    let lifetime = lifetime(store, owner)?;
    let _lifetime = super::lock_store(&lifetime)?;
    let root = match bound_root(store, owner) {
        Ok(r) => r,
        Err(_) if store.database_path().is_none() && !store.is_folder_catalog() => return Ok(()),
        Err(e) => return Err(e),
    };
    let gate = root_lock(&root)?;
    let _guard = super::lock_store(&gate)?;
    same_root(store, owner, &root)?;
    with_tx(store, owner, |tx| repair_control_rows(tx, owner))?;
    let records = tickets(store, owner)?;
    for h in records {
        let leased = active(&root, &h.nonce)?;
        let reason = with_tx(store, owner, |tx| {
            if get::<PendingHeaderV1>(tx, &h.key(TICKET))?.as_ref() != Some(&h) {
                return Ok(Some("changed"));
            }
            if let Some(reason) = h.witness.invalid_reason(tx, owner)? {
                return Ok(Some(reason));
            }
            if !(1..=2).contains(&h.payload_version) {
                return Ok(Some("unsupported"));
            }
            if h.expired(now) && !leased {
                return Ok(Some("expired"));
            }
            let chat = match chat_in(tx, owner, &h.thread_id) {
                Ok(chat) => chat,
                Err(StoreError::Json(_)) => None,
                Err(error) => return Err(error),
            };
            if chat
                .and_then(|c| lineage(&c, &h.user_id, &h.message_id, &h.run_id))
                .as_ref()
                != Some(&h.binding)
            {
                return Ok(Some("unavailable"));
            }
            let charge = get::<Charge>(tx, &h.file())?;
            if !charge.is_some_and(|c| {
                c.phase == Phase::Published
                    && c.length == h.payload_length
                    && Some(c.admission) == h.attestation().ok()
            }) {
                return Ok(Some("unavailable"));
            }
            Ok(None)
        })?;
        if reason == Some("changed") {
            continue;
        }
        let reason = if reason.is_none() && !leased {
            match read_file(&root, &h) {
                Ok(_) => None,
                Err(crate::knowledge::KnowledgeError::Io(e))
                    if !matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidData
                    ) && !is_link_error(&e) =>
                {
                    // A transient device error on one reply does not keep
                    // another Chat's due head from becoming eligible.
                    continue;
                }
                Err(_) => Some("unavailable"),
            }
        } else {
            reason
        };
        if reason.is_some() || (!leased && h.state == SaveState::Live) {
            with_tx(store, owner, |tx| {
                if get::<PendingHeaderV1>(tx, &h.key(TICKET))?.as_ref() != Some(&h) {
                    return Ok(());
                }
                if let Some(reason) = reason {
                    return retire(tx, &h, Some(reason));
                }
                let mut next = h.clone();
                next.state = SaveState::Pending;
                next.pending_at_ms.get_or_insert(h.created_at_ms);
                next.due_at_ms = now;
                next.generation = next.generation.checked_add(1).ok_or(STALE)?;
                put(tx, &next.key(TICKET), &next)
            })?;
        }
    }
    sweep_files(store, &root, owner)?;
    with_tx(store, owner, |tx| {
        remove(tx, &format!("pending-purge/v1/{}", owner_token(owner)))
    })
}
// Avoid claiming a folder's process lock or initiating remount recovery on an
// unrelated, clean registration at startup. This read-only probe confers no
// write authority. Reconciliation performs normal binding admission again.
pub(crate) fn recovery_candidate(profile: &crate::domain::LoupistProfile) -> bool {
    let dir = std::path::Path::new(&profile.workspace_root).join(".loupist");
    if dir
        .join("knowledge-blobs/pending-v1")
        .symlink_metadata()
        .is_ok()
    {
        return true;
    }
    let Ok(db) = Connection::open_with_flags(
        dir.join("loupist.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    ) else {
        return false;
    };
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.app_settings WHERE id GLOB 'pending-file/v1/*'
        OR id GLOB 'pending-save/v1/*' OR id GLOB 'pending-purge/v1/*')",
        [],
        |r| r.get(0),
    )
    .unwrap_or(true)
}

pub(crate) fn startup(store: &SqliteStore) -> StoreResult<()> {
    let profiles = {
        let catalog = store.lock()?;
        let mut q = catalog.prepare("SELECT data_json FROM main.loupist_profiles")?;
        let mut profiles = Vec::new();
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            if let Ok(profile) = serde_json::from_str::<crate::domain::LoupistProfile>(&raw) {
                profiles.push(profile);
            }
        }
        profiles
    };
    let mut owners: BTreeSet<_> = profiles
        .into_iter()
        .filter(|p| !store.is_folder_catalog() || recovery_candidate(p))
        .map(|p| p.id)
        .collect();
    if !store.is_folder_catalog() {
        let db = store.lock()?;
        for k in keys(&db, "pending-purge/v1/")? {
            if let Some(owner) = get::<String>(&db, &k)? {
                if id(&owner) && k == format!("pending-purge/v1/{}", owner_token(&owner)) {
                    owners.insert(owner);
                }
            }
        }
    }
    for owner in owners {
        if reconcile(store, &owner, crate::commands::now_ms()).is_err() {
            // An external disk can be offline. Keep its unresolved cleanup
            // durable and leave other registered folders usable.
            eprintln!("Pending Memory save storage unavailable during recovery");
        }
    }
    Ok(())
}

fn payload_error(error: crate::knowledge::KnowledgeError) -> StoreError {
    match error {
        crate::knowledge::KnowledgeError::Io(e)
            if e.kind() != std::io::ErrorKind::NotFound
                && e.kind() != std::io::ErrorKind::InvalidData
                && !is_link_error(&e) =>
        {
            StoreError::SaveTransactionFailed
        }
        other => invalid(other),
    }
}

fn is_link_error(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        e.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        let _ = e;
        false
    }
}
pub(crate) fn overlays_in(
    db: &Connection,
    owner: &str,
    thread: &str,
) -> StoreResult<BTreeMap<String, (String, u64)>> {
    let mut result = BTreeMap::new();
    let mut chat = None;
    for kind in [TICKET, MARKER] {
        for k in keys(db, &scope(kind, owner, thread))? {
            if chat.is_none() {
                chat = chat_in(db, owner, thread)?;
            }
            let Some(c) = chat.as_ref() else {
                return Ok(result);
            };
            if kind == TICKET {
                let h = match get::<PendingHeaderV1>(db, &k) {
                    Ok(Some(h)) if h.check(owner, &k).is_ok() => h,
                    Ok(_) | Err(StoreError::Json(_)) => continue,
                    Err(error) => return Err(error),
                };
                if h.thread_id == thread
                    && lineage(c, &h.user_id, &h.message_id, &h.run_id).as_ref() == Some(&h.binding)
                {
                    result.insert(
                        h.message_id,
                        (
                            match h.state {
                                SaveState::Live => "live",
                                SaveState::Pending => "pending",
                            }
                            .into(),
                            h.generation,
                        ),
                    );
                }
            } else {
                let m = match get::<Marker>(db, &k) {
                    Ok(Some(marker)) => marker,
                    Ok(None) | Err(StoreError::Json(_)) => continue,
                    Err(error) => return Err(error),
                };
                if m.owner == owner
                    && m.thread == thread
                    && k == key(MARKER, owner, thread, &m.reply)
                    && lineage(c, &m.user, &m.reply, &m.run).as_ref() == Some(&m.binding)
                {
                    result.insert(m.reply, (m.reason, m.generation));
                }
            }
        }
    }
    Ok(result)
}

fn binding_token(profile: &crate::domain::LoupistProfile) -> StoreResult<String> {
    let identity = serde_json::to_string(&profile.root_filesystem_identity)?;
    Ok(token("registration", &[&profile.id, &identity]))
}

/// Folder map and catalog mutex already held, before exposing this connection.
/// Only the registered binding's epoch is revoked. A separate relocated copy
/// can be admitted independently under its actual filesystem identity.
pub(super) fn bind(
    folder: &mut Connection,
    catalog: &Connection,
    profile: &crate::domain::LoupistProfile,
) -> StoreResult<()> {
    let binding = binding_token(profile)?;
    let owner = &profile.id;
    let tx = folder.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let epoch = get::<String>(&tx, &incarnation_key(owner))?;
    let unknown = format!("pending-revoked/v1/{binding}/unknown");
    let unknown_revoked = get::<bool>(catalog, &unknown)?.unwrap_or(false);
    if unknown_revoked
        || epoch.as_ref().is_some_and(|e| {
            // A malformed witness must never reacquire authority.
            !hex_id(e, 32)
        })
    {
        retire_owner(&tx, owner, "revoked")?;
    } else if let Some(epoch) = &epoch {
        if get::<bool>(catalog, &format!("pending-revoked/v1/{binding}/{epoch}"))?.unwrap_or(false)
        {
            retire_owner(&tx, owner, "revoked")?;
        }
    }
    let epoch = match get::<String>(&tx, &incarnation_key(owner))? {
        Some(e) => e,
        None => {
            let e = uuid::Uuid::new_v4().simple().to_string();
            put(&tx, &incarnation_key(owner), &e)?;
            e
        }
    };
    tx.commit()?;
    put(catalog, &format!("pending-binding/v1/{binding}"), &epoch)?;
    if unknown_revoked {
        remove(catalog, &unknown)?;
    }
    Ok(())
}
pub(super) fn revoke_binding(
    tx: &Transaction<'_>,
    profile: &crate::domain::LoupistProfile,
) -> StoreResult<()> {
    let binding = binding_token(profile)?;
    let k = format!("pending-binding/v1/{binding}");
    let epoch = get::<String>(tx, &k)?.unwrap_or_else(|| "unknown".to_owned());
    put(tx, &format!("pending-revoked/v1/{binding}/{epoch}"), &true)?;
    for admission in keys(tx, &prefix("pending-admission/v1", &profile.id))? {
        if get::<Admission>(tx, &admission)?
            .is_some_and(|a| a.binding == binding && (epoch == "unknown" || a.epoch == epoch))
        {
            remove(tx, &admission)?;
        }
    }
    remove(tx, &k)
}
pub(super) fn removal_root_lock(root: &BoundLoupistRoot) -> StoreResult<Arc<Mutex<()>>> {
    root_lock(root)
}
pub(super) fn retire_for_removal(
    store: &SqliteStore,
    root: &BoundLoupistRoot,
    owner: &str,
) -> StoreResult<()> {
    same_root(store, owner, root)?;
    with_tx(store, owner, |tx| retire_owner(tx, owner, "revoked"))?;
    sweep_files(store, root, owner)
}

pub(crate) fn promote_live_into(
    store: &SqliteStore,
    live: &LivePromotion,
    blobs: &mut crate::knowledge::BlobStore,
    bytes: &[u8],
) -> StoreResult<()> {
    same_root(store, &live.owner, &live.root)?;
    if live.root.path().join("knowledge-blobs") != blobs.root() {
        return Err(STALE);
    }
    let digest = install_claimed(
        store,
        &live.owner,
        &live.nonce,
        &live.file_key,
        bytes,
        |tx, phase| {
            if phase != Phase::LivePromotion || !live.witness.current(tx, &live.owner)? {
                return Err(RESET);
            }
            Ok(())
        },
    )?;
    blobs
        .remember_promotion(live.root.clone(), live.file_key.clone(), digest, bytes)
        .map_err(invalid)?;
    blobs.hold_live_promotion(live.lease.clone());
    Ok(())
}
pub(crate) fn promote_into(
    store: &SqliteStore,
    h: &PendingHeaderV1,
    blobs: &mut crate::knowledge::BlobStore,
    bytes: &[u8],
) -> StoreResult<()> {
    let root = bound_root(store, &h.loupist_id)?;
    if root.path().join("knowledge-blobs") != blobs.root() {
        return Err(STALE);
    }
    #[cfg(test)]
    crate::pending_crash_probe::at("before_promotion");
    let digest = promote(store, h, bytes)?;
    #[cfg(test)]
    crate::pending_crash_probe::at("promoted");
    blobs
        .remember_promotion(root, h.file(), digest, bytes)
        .map_err(invalid)?;
    Ok(())
}

#[cfg(test)]
mod tests;

/// Normal folder transactions and pre-publication share this protocol. Only
/// the final reference check plus physical retained unlink is exclusive. A
/// reader's local nested catalog/knowledge admission must not wait on a
/// cleaner already waiting for that same reader.
#[derive(Default)]
struct BlobUsers {
    readers: HashMap<std::thread::ThreadId, usize>,
    writer: Option<std::thread::ThreadId>,
    waiting: usize,
}
#[derive(Default)]
struct BlobProtocol {
    users: Mutex<BlobUsers>,
    changed: std::sync::Condvar,
}
type Protocols = Mutex<HashMap<RootFilesystemIdentity, Weak<BlobProtocol>>>;
static PROTOCOLS: LazyLock<Protocols> = LazyLock::new(Default::default);
pub(crate) struct BlobGuard {
    protocol: Arc<BlobProtocol>,
    thread: std::thread::ThreadId,
    exclusive: bool,
}
impl Drop for BlobGuard {
    fn drop(&mut self) {
        let mut users = self
            .protocol
            .users
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.exclusive {
            users.writer = None;
        } else if let Some(count) = users.readers.get_mut(&self.thread) {
            *count -= 1;
            if *count == 0 {
                users.readers.remove(&self.thread);
            }
        }
        self.protocol.changed.notify_all();
    }
}
pub(crate) fn blob_guard(root: &BoundLoupistRoot, exclusive: bool) -> StoreResult<BlobGuard> {
    let protocol = {
        let mut map = super::lock_store(&PROTOCOLS)?;
        map.retain(|_, weak| weak.strong_count() > 0);
        let slot = map.entry(root.identity().ok_or(STALE)?).or_default();
        if let Some(p) = slot.upgrade() {
            p
        } else {
            let protocol = Arc::new(BlobProtocol::default());
            *slot = Arc::downgrade(&protocol);
            protocol
        }
    };
    let thread = std::thread::current().id();
    let mut users = super::lock_store(&protocol.users)?;
    if exclusive && (users.readers.contains_key(&thread) || users.writer == Some(thread)) {
        return Err(StoreError::Conflict(
            "blob cleanup attempted inside a storage transaction",
        ));
    }
    if exclusive {
        users.waiting += 1;
    }
    loop {
        let allowed = if exclusive {
            users.readers.is_empty() && users.writer.is_none()
        } else {
            users.writer == Some(thread)
                || (users.writer.is_none()
                    && (users.waiting == 0 || users.readers.contains_key(&thread)))
        };
        if allowed {
            break;
        }
        if let Some(deadline) = super::CHAT_SAVE_DEADLINE.get() {
            let (next, timeout) = protocol
                .changed
                .wait_timeout(
                    users,
                    deadline.saturating_duration_since(std::time::Instant::now()),
                )
                .map_err(|_| StoreError::LockPoisoned)?;
            users = next;
            if timeout.timed_out() {
                if exclusive {
                    users.waiting -= 1;
                    protocol.changed.notify_all();
                }
                return Err(StoreError::ChatSaveDeadline);
            }
        } else {
            users = protocol
                .changed
                .wait(users)
                .map_err(|_| StoreError::LockPoisoned)?;
        }
    }
    if exclusive {
        users.waiting -= 1;
        users.writer = Some(thread);
    } else {
        *users.readers.entry(thread).or_default() += 1;
    }
    drop(users);
    Ok(BlobGuard {
        protocol,
        thread,
        exclusive,
    })
}
