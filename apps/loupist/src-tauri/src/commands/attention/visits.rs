//! A visit belongs to the native window that registered it. A renderer reload
//! ends that window's visits even when JavaScript cannot run its cleanup.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

type Visit = (String, i64);

#[derive(Default)]
pub(crate) struct Visits {
    active: BTreeMap<Visit, String>,
    closing: BTreeSet<Visit>,
}

impl Visits {
    pub(crate) fn start(
        &mut self,
        window: &str,
        owner: &str,
        visit: i64,
    ) -> Result<(), CommandError> {
        let key = (owner.to_owned(), visit);
        if owner.is_empty()
            || owner.len() > 128
            || visit <= 0
            || self.closing.contains(&key)
            || self.active.get(&key).is_some_and(|saved| saved != window)
        {
            return Err(item_changed());
        }
        self.active.insert(key, window.into());
        Ok(())
    }
    pub(crate) fn require(
        &self,
        window: &str,
        owner: &str,
        visit: i64,
    ) -> Result<(), CommandError> {
        if self
            .active
            .get(&(owner.into(), visit))
            .is_some_and(|saved| saved == window)
        {
            Ok(())
        } else {
            Err(item_changed())
        }
    }
    pub(crate) fn end(
        &mut self,
        window: &str,
        owner: &str,
        visit: i64,
    ) -> Result<(), CommandError> {
        let key = (owner.into(), visit);
        if self.active.contains_key(&key) {
            self.require(window, owner, visit)?;
            self.active.remove(&key);
            self.closing.insert(key);
        }
        Ok(())
    }
    fn reset(&mut self, window: &str) -> bool {
        let count = self.active.len();
        self.active.retain(|key, saved| {
            if saved == window {
                self.closing.insert(key.clone());
                false
            } else {
                true
            }
        });
        count != self.active.len()
    }
}

pub(crate) fn visits(state: &AppState) -> std::sync::MutexGuard<'_, Visits> {
    state
        .attention
        .visits
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn reset_window(app: &tauri::AppHandle, window: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        if visits(&state).reset(window) {
            refresh_indicator(app);
        }
    }
}

/// Called under the projection's decision lock. Keep failed closures for the
/// next usable owner read, including when a workspace is briefly disconnected.
pub(crate) fn flush_closed(state: &AppState, owner: &str) -> Result<(), CommandError> {
    let closed: Vec<_> = visits(state)
        .closing
        .iter()
        .filter(|(o, _)| o == owner)
        .cloned()
        .collect();
    if closed.is_empty() {
        return Ok(());
    }
    let _activity = state
        .maintenance
        .admit_kind(crate::runs::maintenance::MaintenanceActivityKind::ChatMutation)?;
    for key in closed {
        let removed = state
            .store
            .scheduled_proposal_visit_end(owner, key.1)
            .map_err(crate::commands::map_store)?;
        visits(state).closing.remove(&key);
        if removed > 0 {
            crate::briefings::desktop::changed(owner);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn attention_renderer_reset_retires_only_its_own_registered_visits() {
        let mut visits = Visits::default();
        visits.start("main", "alpha", 20).unwrap();
        visits.start("other", "alpha", 10).unwrap();
        visits.start("main", "beta", 30).unwrap();
        assert!(visits.end("main", "alpha", 10).is_err());
        assert!(visits.reset("main"));
        assert!(visits.require("main", "alpha", 20).is_err());
        assert!(visits.require("other", "alpha", 10).is_ok());
        assert_eq!(
            visits.closing,
            BTreeSet::from([("alpha".into(), 20), ("beta".into(), 30)])
        );
        assert!(!visits.reset("main"));
    }
}
