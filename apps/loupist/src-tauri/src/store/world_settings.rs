//! Committed World inference controls. A writer invalidates before SQLite can
//! expose a changed row, and stays dirty through commit or rollback.
use super::{SqliteStore, StoreResult};
use crate::knowledge::{load_settings, GraphProcessingSettings, KnowledgeError, KnowledgeResult};
use rusqlite::{hooks::Action, Connection};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
pub(crate) struct WorldSettingsCache(Arc<Mutex<State>>);

#[derive(Default)]
struct State {
    generation: u64,
    dirty_writers: usize,
    entries: HashMap<String, (u64, GraphProcessingSettings)>,
}

struct Writer {
    state: Arc<Mutex<State>>,
    dirty: bool,
}

impl Writer {
    fn changing(&mut self) {
        if !self.dirty {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.generation += 1;
            state.dirty_writers += 1;
            state.entries.clear();
            self.dirty = true;
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        if self.dirty {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.dirty_writers -= 1;
            state.generation += 1;
        }
    }
}

impl WorldSettingsCache {
    pub(super) fn clear(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.generation += 1;
        state.entries.clear();
    }

    pub(super) fn track_writer(&self, db: &mut Connection) -> StoreResult<()> {
        let mut writer = Writer {
            state: self.0.clone(),
            dirty: false,
        };
        db.update_hook(Some(move |_: Action, _: &str, table: &str, _: i64| {
            if matches!(
                table,
                "app_settings" | "knowledge_schema_changes" | "loupist_profiles"
            ) {
                writer.changing();
            }
        }))?;
        Ok(())
    }
}

pub(super) fn finish_writer(db: &mut Connection) {
    // Retain the dirty fence if a caller returned a handle with an open transaction.
    if db.is_autocommit() {
        let _ = db.update_hook(None::<fn(Action, &str, &str, i64)>);
    }
}

impl SqliteStore {
    /// Use a committed settings entry while checking a paid request's World and
    /// Source in an owner read transaction. Never acquire a nested checkout. If
    /// a writer dirtied this entry during the read, the caller refuses the call.
    pub(crate) fn with_cached_inference_settings(
        &self,
        owner: &str,
        binding: u64,
        check: impl FnOnce(Option<&GraphProcessingSettings>) -> KnowledgeResult<bool>,
    ) -> KnowledgeResult<bool> {
        let snapshot = {
            let state = self
                .world_settings
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            state
                .entries
                .get(owner)
                .filter(|(bound, _)| *bound == binding && state.dirty_writers == 0)
                .map(|(_, settings)| (state.generation, settings.clone()))
        };
        let Some((generation, settings)) = snapshot else {
            return check(None);
        };
        if !check(Some(&settings))? {
            return Ok(false);
        }
        let state = self
            .world_settings
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        Ok(state.generation == generation && state.dirty_writers == 0)
    }

    pub(crate) fn inference_settings(
        &self,
        owner: &str,
    ) -> KnowledgeResult<GraphProcessingSettings> {
        let binding = self.folder_generation(owner);
        let generation = {
            let cache = self
                .world_settings
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if cache.dirty_writers == 0 && (binding != 0 || !self.is_folder_catalog()) {
                if let Some((bound, settings)) = cache.entries.get(owner) {
                    if *bound == binding {
                        return Ok(settings.clone());
                    }
                }
            }
            cache.generation
        };
        // A miss (including a writer in transition) waits for the admitted
        // writer. Both the settings row and schema extension use its snapshot.
        let mut writer = self
            .lock_loupist(owner)
            .map_err(|_| KnowledgeError::LockPoisoned)?;
        let binding = self.folder_generation(owner);
        let tx = writer.transaction()?;
        let settings = load_settings(&tx, owner)?;
        tx.commit()?;
        let mut cache = self
            .world_settings
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation == generation && cache.dirty_writers == 0 {
            cache
                .entries
                .insert(owner.to_owned(), (binding, settings.clone()));
        }
        Ok(settings)
    }
}
