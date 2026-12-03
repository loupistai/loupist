//! A read pin owns only identities. No SQLite transaction, connection or
//! folder guard survives a call boundary or an asynchronous lookup.
use chrono::NaiveDate;
use rusqlite::{params, OptionalExtension, Transaction};

use super::world_store::WorldPin;
use super::{KnowledgeError, KnowledgeResult};

pub(crate) const EXPIRED: KnowledgeError = KnowledgeError::Invalid("memory_revision_expired");

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CallReadPin {
    owner: String,
    pub(super) binding: String,
    incarnation: Option<String>,
    pub(crate) generation: i64,
    pub(crate) world: Option<WorldPin>,
    pub(crate) cutoff: Option<NaiveDate>,
}

impl CallReadPin {
    pub(crate) fn acquire(
        tx: &Transaction<'_>,
        owner: &str,
        cutoff: Option<NaiveDate>,
    ) -> KnowledgeResult<Self> {
        let (generation, incarnation) = generation(tx, owner)?;
        Ok(Self {
            owner: owner.into(),
            binding: binding(tx, owner),
            incarnation,
            generation,
            cutoff,
            world: WorldPin::head(tx, owner)?,
        })
    }

    pub(crate) fn validate(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        cutoff: Option<NaiveDate>,
    ) -> KnowledgeResult<()> {
        self.validate_authority(tx, owner, cutoff)?;
        if let Some(world) = &self.world {
            world.validate(tx, owner)?;
        }
        Ok(())
    }

    /// The caller already owns the complete, cutoff-filtered bytes. A held
    /// snapshot has no log position, so its replacement alone does not revoke
    /// those bytes. Sequenced windows still prove their chain and checkpoint.
    pub(crate) fn validate_materialized(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        cutoff: Option<NaiveDate>,
    ) -> KnowledgeResult<()> {
        self.validate_authority(tx, owner, cutoff)?;
        if let Some(world) = &self.world {
            world.validate_materialized(tx, owner)?;
        }
        Ok(())
    }

    fn validate_authority(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        cutoff: Option<NaiveDate>,
    ) -> KnowledgeResult<()> {
        let (generation, incarnation) = generation(tx, owner)?;
        if owner != self.owner
            || cutoff != self.cutoff
            || binding(tx, owner) != self.binding
            || (incarnation != self.incarnation
                && !(self.incarnation.is_none()
                    && incarnation
                        .as_deref()
                        .is_some_and(|id| id.starts_with("initial:"))))
        {
            return Err(if self.world.is_some() {
                super::world_store::EXPIRED
            } else {
                EXPIRED
            });
        }
        if self.generation > generation
            || self.generation < generation.saturating_sub(super::revision::RETAINED_GENERATIONS)
        {
            return Err(if self.world.is_some() {
                super::world_store::EXPIRED
            } else {
                EXPIRED
            });
        }
        Ok(())
    }

    pub(super) fn live_binding(&self) -> bool {
        let Some((path, epoch)) = self.binding.rsplit_once('#') else {
            return false;
        };
        let epochs = BINDINGS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        epoch.parse::<u64>().ok()
            == Some(
                epochs
                    .get(&(path.to_owned(), self.owner.clone()))
                    .copied()
                    .unwrap_or_default(),
            )
    }

    pub(crate) fn record(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        id: &str,
    ) -> KnowledgeResult<String> {
        self.validate(tx, owner, self.cutoff)?;
        let record = super::authority::require_record(tx, owner, id)?;
        if record.kind == super::RecordKind::World {
            return self
                .world
                .as_ref()
                .filter(|w| w.world_record_id == id)
                .map(|w| w.revision_id.clone())
                .ok_or(KnowledgeError::NotFound);
        }
        tx.query_row(
            "SELECT i.revision_id FROM knowledge_revision_intervals i
                JOIN knowledge_record_revisions r USING (record_id,revision_id) WHERE i.record_id=?1
                AND first_generation <= ?2 AND (end_generation IS NULL OR end_generation > ?2)",
            params![id, self.generation],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(KnowledgeError::NotFound)
    }
}

pub(super) fn generation(
    tx: &Transaction<'_>,
    owner: &str,
) -> KnowledgeResult<(i64, Option<String>)> {
    Ok(tx
        .query_row(
            "SELECT generation,incarnation FROM knowledge_read_generations WHERE loupist_id=?1",
            [owner],
            |row| Ok((row.get(0)?, Some(row.get(1)?))),
        )
        .optional()?
        .unwrap_or_default())
}

// Registration changes invalidate pins even when reconnect selects the same
// physical file. The database path also separates concurrently open copies.
fn database_id(db: &rusqlite::Connection) -> String {
    db.path()
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("memory:{:p}", db))
}

pub(crate) fn binding(db: &rusqlite::Connection, owner: &str) -> String {
    let path = database_id(db);
    let bindings = BINDINGS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let epoch = bindings
        .get(&(path.clone(), owner.to_owned()))
        .copied()
        .unwrap_or_default();
    format!("{path}#{epoch}")
}

type BindingEpochs = std::collections::HashMap<(String, String), u64>;
static BINDINGS: std::sync::LazyLock<std::sync::Mutex<BindingEpochs>> =
    std::sync::LazyLock::new(Default::default);

pub(super) fn erase_binding(db: &rusqlite::Connection, owner: &str) {
    unbind(owner, database_id(db));
}

pub(crate) fn unbind(owner: &str, path: String) {
    let old = {
        let mut bindings = BINDINGS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let epoch = bindings
            .entry((path.clone(), owner.to_owned()))
            .or_default();
        let old = format!("{path}#{epoch}");
        *epoch += 1;
        old
    };
    super::world_changes::revoke_windows(owner, &old);
    revoke_discovery(owner, &old);
}

/// Count serialized bytes without allocating a second copy of a large feed.
pub(super) fn fits_window(value: &impl serde::Serialize) -> bool {
    struct Budget(usize);
    impl std::io::Write for Budget {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(bytes.len())
                .ok_or_else(|| std::io::Error::other("window full"))?;
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(Budget(4 * 1024 * 1024), value).is_ok()
}

/// Only the bounded, already filtered discovery window survives page return.
/// Each turn owns its pages, so cancellation and completion drop them together.
#[derive(Clone)]
pub(crate) struct SearchPage {
    pub pin: CallReadPin,
    pub hits: serde_json::Value,
    pub capped: bool,
    pub warnings: Option<Vec<&'static str>>,
}

type SearchEntries = std::collections::VecDeque<(String, String, usize, SearchPage)>;

#[derive(Default)]
pub(crate) struct DiscoveryWindows {
    entries: std::sync::Arc<std::sync::Mutex<SearchEntries>>,
}
type WeakSearchEntries = std::sync::Weak<std::sync::Mutex<SearchEntries>>;
static DISCOVERY: std::sync::Mutex<Vec<WeakSearchEntries>> = std::sync::Mutex::new(Vec::new());

pub(super) fn revoke_discovery(owner: &str, binding: &str) {
    DISCOVERY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|window| {
            if let Some(entries) = window.upgrade() {
                entries
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .retain(|(_, _, _, p)| p.pin.owner != owner || p.pin.binding != binding);
                true
            } else {
                false
            }
        });
}

impl DiscoveryWindows {
    pub(crate) fn remember(&self, filter: &str, next: usize, page: SearchPage) -> String {
        let token = format!("msc1.{}", uuid::Uuid::new_v4().simple());
        let mut registry = DISCOVERY
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        registry.retain(|r| r.strong_count() > 0);
        let weak = std::sync::Arc::downgrade(&self.entries);
        if !registry.iter().any(|r| r.ptr_eq(&weak)) {
            registry.push(weak);
        }
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if entries.len() >= 8 {
            entries.pop_front();
        }
        if page.pin.live_binding() && fits_window(&page.hits) {
            entries.push_back((token.clone(), filter.into(), next, page));
        }
        token
    }

    pub(crate) fn resume(
        &self,
        filter: &str,
        offset: Option<usize>,
        cursor: Option<&str>,
    ) -> KnowledgeResult<(usize, SearchPage)> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut hits = entries.iter().filter(|(token, f, n, _)| {
            f == filter && offset.is_none_or(|o| o == *n) && cursor.is_none_or(|id| id == token)
        });
        let (_, _, n, page) = hits.next().ok_or(EXPIRED)?;
        if cursor.is_none() && hits.any(|(_, _, _, other)| other.pin != page.pin) {
            return Err(EXPIRED);
        }
        Ok((*n, page.clone()))
    }
}

#[cfg(test)]
mod tests;
