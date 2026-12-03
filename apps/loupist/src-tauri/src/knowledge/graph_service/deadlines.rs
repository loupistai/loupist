//! Memoize a committed ending scan until its World, folder, or clock changes.
use crate::{
    knowledge::{world_followups::reconcile_head, KnowledgeError},
    store::{SqliteStore, StoreError, StoreResult},
};
use rusqlite::TransactionBehavior;
use std::{collections::HashMap, sync::Mutex};

#[derive(Default)]
pub(in crate::knowledge) struct EndingCache(Mutex<HashMap<String, Checked>>);

struct Checked {
    world: String,
    head: String,
    binding: u64,
    memory_generation: u64,
    checked_at: i64,
    offset_seconds: i32,
    midnight: Option<i64>,
    next: Option<i64>,
}

impl EndingCache {
    pub(in crate::knowledge) fn next(
        &self,
        store: &SqliteStore,
        now: i64,
    ) -> StoreResult<Option<i64>> {
        let now_local =
            crate::local_time::at_ms(now).ok_or(StoreError::Conflict("invalid World clock"))?;
        let offset_seconds = now_local.offset().local_minus_utc();
        let midnight = super::next_local_midnight_ms(now);
        let heads = store.for_each_admitted_reader(|folder, db| {
            let mut stmt = db.prepare(
                "SELECT r.owner_loupist_id, r.record_id, h.revision_id
                 FROM knowledge_records r JOIN knowledge_record_heads h USING(record_id)
                 WHERE r.kind='world' AND (?1='' OR r.owner_loupist_id=?1)",
            )?;
            let rows = stmt
                .query_map([folder], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows
                .into_iter()
                .map(|(owner, world, head)| {
                    let binding = store.folder_generation(&owner);
                    (owner, world, head, binding)
                })
                .collect::<Vec<_>>())
        })?;
        let mut entries = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut previous = std::mem::take(&mut *entries);
        let mut next = None;
        for (owner, world, head, binding) in heads.into_iter().flatten() {
            let generation = crate::knowledge::world_store::memo_generation();
            let checked = previous.remove(&owner).filter(|old| {
                old.world == world
                    && old.head == head
                    && old.binding == binding
                    && old.memory_generation == generation
                    && old.offset_seconds == offset_seconds
                    && old.midnight == midnight
                    && now >= old.checked_at
                    && old.next.is_none_or(|deadline| deadline > now)
            });
            let checked = if let Some(mut hit) = checked {
                hit.checked_at = now;
                hit
            } else {
                let mut writer = store.lock_loupist(&owner)?;
                let binding = store.folder_generation(&owner);
                let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let memory_generation = crate::knowledge::world_store::memo_generation();
                let reconciled = reconcile_head(&tx, &owner, now)
                    .map_err(|e: KnowledgeError| StoreError::Invalid(e.to_string()))?;
                tx.commit()?;
                let Some((world, head, next)) = reconciled else {
                    continue;
                };
                Checked {
                    world,
                    head,
                    binding,
                    memory_generation,
                    checked_at: now,
                    offset_seconds,
                    midnight,
                    next,
                }
            };
            next = checked.next.into_iter().chain(next).min();
            entries.insert(owner, checked);
        }
        Ok(next)
    }
}
