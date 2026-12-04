mod catalog;
pub(crate) mod connector_config;
pub(crate) mod credentials;
pub(crate) mod entry_lookup;
pub(crate) mod key_permission;

pub(crate) use catalog::progress_names;
pub use catalog::*;
use connector_config::{config_state, read_connector_config};
pub(crate) use connector_config::{connector_config_value, web_research_policy};
use credentials::credential_statuses;

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use chrono::Utc;
use tauri::State;

use crate::{
    app::{off_main_thread, AppState, CommandError},
    domain::{default_loupist_capability_bindings, LoupistCapabilityBinding, LoupistProfile},
    finance_data::openfigi::SOURCE_ID as ASSET_LOOKUP_SOURCE_ID,
    runs::maintenance::MaintenanceActivityKind,
};

fn connector_lifecycle_mutex() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(Default::default)
}

pub(crate) fn connector_lifecycle_lock() -> Result<MutexGuard<'static, ()>, CommandError> {
    connector_lifecycle_mutex()
        .lock()
        .map_err(|_| CommandError::internal("connector lifecycle lock was poisoned"))
}

pub(crate) fn try_connector_lifecycle_lock() -> Option<MutexGuard<'static, ()>> {
    connector_lifecycle_mutex().try_lock().ok()
}

pub(crate) fn with_connector_lifecycle<T>(
    state: &AppState,
    operation: impl FnOnce() -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    let guard = connector_lifecycle_lock()?;
    connector_config::reconcile_connector_configs_locked(state, &guard)?;
    operation()
}

pub(crate) fn reconcile_credential_presence(state: &AppState) -> Result<(), CommandError> {
    crate::finance_credentials::reconcile_presence(state, &bundled_marketplace()?.catalog);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn marketplace_snapshot(
    state: State<'_, AppState>,
) -> Result<MarketplaceSnapshotDto, CommandError> {
    off_main_thread(&state, |state| {
        reconcile_credential_presence(state)?;
        with_connector_lifecycle(state, || marketplace_snapshot_for_state(state))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn loupist_capability_list(
    loupist_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<LoupistCapabilityBindingDto>, CommandError> {
    off_main_thread(&state, move |state| {
        state.ensure_loupist_available(&loupist_id)?;
        reconcile_credential_presence(state)?;
        with_connector_lifecycle(state, || {
            loupist_capability_list_for_state(&loupist_id, state)
        })
    })
    .await
}

fn installed_entries(
    catalog: &MarketplaceCatalogDto,
    connectors: &[MarketplaceConnectorStatusDto],
) -> Vec<MarketplaceInstalledDto> {
    catalog
        .entries
        .iter()
        .map(|entry| {
            let entry_id = entry.id.as_str();
            let readiness = connectors
                .iter()
                .find(|connector| connector.entry_id == entry_id)
                .map(|connector| connector.readiness);
            let configured = readiness == Some(MarketplaceConnectorReadiness::Ready);
            MarketplaceInstalledDto {
                entry_id: entry.id.clone(),
                configured,
                health: match readiness {
                    Some(MarketplaceConnectorReadiness::Ready) => MarketplaceHealth::Ready,
                    Some(MarketplaceConnectorReadiness::RuntimeUnavailable) => {
                        MarketplaceHealth::Error
                    }
                    _ => MarketplaceHealth::NeedsConfiguration,
                },
            }
        })
        .collect()
}

fn marketplace_snapshot_for_state(
    state: &AppState,
) -> Result<MarketplaceSnapshotDto, CommandError> {
    let bundled = bundled_marketplace()?;
    let catalog = bundled.catalog.clone();
    let connectors = catalog
        .entries
        .iter()
        .map(|entry| -> Result<_, CommandError> {
            let mut status = connector_status(entry, state)?;
            // Settings reports the last observed connection. Admission still checks the
            // installed runtime so that the next attempt can recover.
            if entry.id == "openbb.platform" && state.mcp_pool.openbb_connect_failed() {
                status.readiness = MarketplaceConnectorReadiness::RuntimeUnavailable;
            }
            Ok(status)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let installed = installed_entries(&catalog, &connectors);
    let snapshot = MarketplaceSnapshotDto {
        schema_version: SNAPSHOT_SCHEMA_VERSION.to_owned(),
        plugins: bundled.plugins.clone(),
        installed,
        connectors,
        catalog,
    };
    validate_snapshot(&snapshot).map_err(|message| {
        CommandError::internal(format!("Marketplace snapshot is invalid: {message}"))
    })?;
    Ok(snapshot)
}

fn loupist_capability_list_for_state(
    loupist_id: &str,
    state: &AppState,
) -> Result<Vec<LoupistCapabilityBindingDto>, CommandError> {
    let catalog = bundled_catalog()?;
    let installed = installed_entries(
        &catalog,
        &catalog
            .entries
            .iter()
            .map(|entry| connector_status(entry, state))
            .collect::<Result<Vec<_>, _>>()?,
    );
    let stored = loupist_bindings(state, loupist_id)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    bindings_for_installed_entries(loupist_id, installed, stored)
        .into_iter()
        .map(|binding| binding_dto(binding, &catalog, state))
        .collect()
}

// Existing profiles may predate the connector. Keep an explicitly saved choice
// authoritative and use the same default in Connections and in runtime grants.
pub(crate) fn default_asset_lookup_binding(loupist_id: &str) -> LoupistCapabilityBinding {
    LoupistCapabilityBinding {
        loupist_id: loupist_id.to_owned(),
        entry_id: ASSET_LOOKUP_SOURCE_ID.to_owned(),
        enabled: true,
        granted_permissions: vec!["execute".to_owned()],
        config: BTreeMap::new(),
        updated_at_ms: 0,
    }
}

/// One Loupist's binding for an entry, with the Asset lookup default applied when none is
/// saved, so every reader agrees with Connections.
pub(crate) fn loupist_binding(
    state: &AppState,
    loupist_id: &str,
    entry_id: &str,
) -> crate::store::StoreResult<Option<LoupistCapabilityBinding>> {
    Ok(state
        .store
        .get_loupist_capability(loupist_id, entry_id)?
        .or_else(|| {
            (entry_id == ASSET_LOOKUP_SOURCE_ID).then(|| default_asset_lookup_binding(loupist_id))
        }))
}

pub(crate) fn loupist_bindings(
    state: &AppState,
    loupist_id: &str,
) -> crate::store::StoreResult<Vec<LoupistCapabilityBinding>> {
    let mut bindings = state.store.list_loupist_capabilities(loupist_id)?;
    if let Err(index) =
        bindings.binary_search_by(|binding| binding.entry_id.as_str().cmp(ASSET_LOOKUP_SOURCE_ID))
    {
        bindings.insert(index, default_asset_lookup_binding(loupist_id));
    }
    Ok(bindings)
}

fn bindings_for_installed_entries(
    loupist_id: &str,
    installed: Vec<MarketplaceInstalledDto>,
    stored: Vec<LoupistCapabilityBinding>,
) -> Vec<LoupistCapabilityBinding> {
    let mut stored = stored
        .into_iter()
        .map(|binding| (binding.entry_id.clone(), binding))
        .collect::<BTreeMap<_, _>>();
    installed
        .into_iter()
        .map(|entry| {
            stored
                .remove(&entry.entry_id)
                .unwrap_or(LoupistCapabilityBinding {
                    loupist_id: loupist_id.to_owned(),
                    entry_id: entry.entry_id,
                    enabled: false,
                    granted_permissions: Vec::new(),
                    config: BTreeMap::new(),
                    updated_at_ms: 0,
                })
        })
        .collect()
}

fn binding_dto(
    binding: LoupistCapabilityBinding,
    catalog: &MarketplaceCatalogDto,
    state: &AppState,
) -> Result<LoupistCapabilityBindingDto, CommandError> {
    let entry = catalog
        .entries
        .iter()
        .find(|entry| entry.id == binding.entry_id)
        .ok_or_else(|| CommandError::internal("capability is absent from the catalog"))?;
    let available = connector_ready(entry, state)?;
    Ok(LoupistCapabilityBindingDto {
        entry_id: binding.entry_id,
        enabled: binding.enabled,
        granted_permissions: binding.granted_permissions,
        available,
    })
}

fn connector_status(
    entry: &MarketplaceEntryDto,
    state: &AppState,
) -> Result<MarketplaceConnectorStatusDto, CommandError> {
    let mut status = connector_setup_status(entry, state)?;
    if !runtime_ready(entry, state) {
        status.readiness = MarketplaceConnectorReadiness::RuntimeUnavailable;
    }
    Ok(status)
}

fn connector_setup_status(
    entry: &MarketplaceEntryDto,
    state: &AppState,
) -> Result<MarketplaceConnectorStatusDto, CommandError> {
    let (config, config_state) = match read_connector_config(state, &entry.id) {
        Ok(config) => {
            let status = config_state(entry, &config);
            (config, status)
        }
        Err(error) if error.code == "config_apply_pending" => {
            (BTreeMap::new(), MarketplaceConfigState::Missing)
        }
        Err(error) => return Err(error),
    };
    let credentials = credential_statuses(state, entry)?;
    let credentials_ready = entry
        .setup
        .as_ref()
        .map(|setup| {
            setup.credential_fields.iter().all(|field| {
                !field.required
                    || credentials
                        .iter()
                        .any(|credential| credential.credential_id == field.id && credential.active)
            })
        })
        .unwrap_or(true);
    use crate::finance_credentials::StatusRecovery;
    // Keyless connections with an optional saved key also need a successful
    // presence check before a run can read their credential item.
    let key_recovery_needed = !credentials.is_empty()
        && matches!(
            crate::finance_credentials::status_recovery(state, &entry.id),
            Some(
                StatusRecovery::SavedUnread
                    | StatusRecovery::SavedDenied
                    | StatusRecovery::PresenceUnavailable
            )
        );
    let configuration_ready = !matches!(config_state, MarketplaceConfigState::Missing);
    let readiness = if configuration_ready && credentials_ready && !key_recovery_needed {
        MarketplaceConnectorReadiness::Ready
    } else {
        MarketplaceConnectorReadiness::NeedsConfiguration
    };
    Ok(MarketplaceConnectorStatusDto {
        entry_id: entry.id.clone(),
        config,
        config_state,
        credentials,
        readiness,
    })
}

/// Use shared setup to seed only a new profile. Runtime availability is checked
/// separately when the Loupist uses a connection.
pub(crate) fn new_loupist_bindings(
    state: &AppState,
    profile: &LoupistProfile,
    _lifecycle_guard: &MutexGuard<'static, ()>,
) -> Result<Vec<LoupistCapabilityBinding>, CommandError> {
    let catalog = &bundled_marketplace()?.catalog;
    let mut bindings = default_loupist_capability_bindings(&profile.id, profile.created_at_ms);
    for binding in bindings.iter_mut().filter(|binding| !binding.enabled) {
        let entry = catalog
            .entries
            .iter()
            .find(|entry| entry.id == binding.entry_id)
            .expect("a default binding comes from the bundled catalog");
        // A credential deletion can be waiting on the OS after revoking the
        // existing grants. Do not seed a grant from that in-flight credential.
        if entry
            .setup
            .as_ref()
            .is_some_and(|setup| !setup.credential_fields.is_empty())
            && !matches!(
                crate::finance_credentials::mutation_pending(state, &entry.id),
                Ok(false)
            )
        {
            continue;
        }
        if connector_setup_status(entry, state).is_ok_and(|status| {
            status.readiness == MarketplaceConnectorReadiness::Ready
                && (!status.config.is_empty()
                    || status
                        .credentials
                        .iter()
                        .any(|credential| credential.active))
        }) {
            binding.enabled = true;
            binding.granted_permissions.push("execute".to_owned());
        }
    }
    Ok(bindings)
}

fn runtime_ready(entry: &MarketplaceEntryDto, state: &AppState) -> bool {
    match entry.runtime.kind {
        MarketplaceRuntimeKind::BundledMcp => entry
            .runtime
            .server_id
            .as_deref()
            .is_some_and(|id| state.artifacts.mcp_runtimes.contains_key(id)),
        MarketplaceRuntimeKind::Native => true,
    }
}

pub(super) fn connector_ready(
    entry: &MarketplaceEntryDto,
    state: &AppState,
) -> Result<bool, CommandError> {
    Ok(connector_readiness(entry, state)? == MarketplaceConnectorReadiness::Ready)
}

pub(crate) fn connector_readiness(
    entry: &MarketplaceEntryDto,
    state: &AppState,
) -> Result<MarketplaceConnectorReadiness, CommandError> {
    Ok(connector_status(entry, state)?.readiness)
}

/// When Marketplace setup first makes a connector ready, enable it for every
/// Loupist so Chat can use it without a separate Agents toggle.
pub(super) fn enable_ready_bindings_locked(
    state: &AppState,
    entry_id: &str,
    _lifecycle_guard: &MutexGuard<'static, ()>,
) -> Result<(), CommandError> {
    let catalog = bundled_catalog()?;
    let Some(entry) = catalog.entries.iter().find(|entry| entry.id == entry_id) else {
        return Ok(());
    };
    if !connector_ready(entry, state)? {
        return Ok(());
    }
    for loupist in state
        .store
        .list_loupists()
        .map_err(|error| CommandError::internal(error.to_string()))?
    {
        if state.ensure_loupist_available(&loupist.id).is_err() {
            continue;
        }
        let existing = state
            .store
            .get_loupist_capability(&loupist.id, entry_id)
            .map_err(|error| CommandError::internal(error.to_string()))?;
        if existing.as_ref().is_some_and(|binding| binding.enabled) {
            continue;
        }
        let updated_at_ms = next_binding_timestamp(existing.as_ref());
        let binding = LoupistCapabilityBinding {
            loupist_id: loupist.id,
            entry_id: entry_id.to_owned(),
            enabled: true,
            granted_permissions: vec!["execute".to_owned()],
            config: existing.map(|binding| binding.config).unwrap_or_default(),
            updated_at_ms,
        };
        persist_binding(state, &binding, false)?;
    }
    Ok(())
}

/// Rechecks mutable connector setup at the moment a run captures authority.
/// Stored-but-unverified candidates never make a capability executable.
pub(crate) fn execute_binding_ready(
    binding: &LoupistCapabilityBinding,
    state: &AppState,
) -> Result<bool, CommandError> {
    let catalog = bundled_catalog()?;
    let Some(entry) = catalog
        .entries
        .iter()
        .find(|entry| entry.id == binding.entry_id)
    else {
        return Ok(false);
    };
    #[cfg(feature = "eval-harness")]
    if let Some(ready) = crate::eval_harness::replay::execute_binding_readiness(
        binding,
        &state.credential_environment,
    ) {
        return Ok(ready);
    }
    let status = connector_status(entry, state)?;
    if status.readiness == MarketplaceConnectorReadiness::Ready {
        return Ok(true);
    }
    // A previously configured bundled MCP grant can reach connect even when
    // its key is locked. Connect omits the provider and reports the refusal.
    if entry.runtime.kind != MarketplaceRuntimeKind::BundledMcp
        || status.readiness == MarketplaceConnectorReadiness::RuntimeUnavailable
        || status.config_state == MarketplaceConfigState::Missing
        || !crate::finance_credentials::is_locked(&state.credential_environment, &entry.id)
    {
        return Ok(false);
    }
    let active = crate::finance_credentials::known_active_fields(state, &entry.id);
    Ok(!active.is_empty()
        && entry.setup.as_ref().is_some_and(|setup| {
            setup
                .credential_fields
                .iter()
                .all(|field| !field.required || active.contains(&field.id))
        }))
}

fn ensure_installable(entry_id: &str) -> Result<(), CommandError> {
    let catalog = bundled_catalog()?;
    if !catalog.entries.iter().any(|entry| entry.id == entry_id) {
        return Err(CommandError::not_found("Marketplace entry"));
    }
    Ok(())
}

fn next_binding_timestamp(existing: Option<&LoupistCapabilityBinding>) -> i64 {
    Utc::now().timestamp_millis().max(
        existing
            .map(|binding| binding.updated_at_ms.saturating_add(1))
            .unwrap_or_default(),
    )
}

fn fx_granted(binding: &LoupistCapabilityBinding) -> bool {
    binding.entry_id == "openbb.platform"
        && binding.enabled
        && crate::commands::binding_grants_execute(binding)
}

fn persist_binding(
    state: &AppState,
    binding: &LoupistCapabilityBinding,
    fx_was_granted: bool,
) -> Result<(), CommandError> {
    state
        .store
        .save_loupist_capability(binding)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    if fx_was_granted != fx_granted(binding) {
        state.fx_reference.invalidate_display();
    }
    Ok(())
}

fn save_binding(
    request: LoupistCapabilityRequest,
    state: &AppState,
    enabled: bool,
) -> Result<LoupistCapabilityBindingDto, CommandError> {
    let _activity = state
        .maintenance
        .admit_kind(MaintenanceActivityKind::MarketplaceConfiguration)?;
    state.ensure_loupist_available(&request.loupist_id)?;
    ensure_installable(&request.entry_id)?;
    let _lifecycle_guard = connector_lifecycle_lock()?;
    connector_config::reconcile_connector_configs_locked(state, &_lifecycle_guard)?;
    state.ensure_loupist_available(&request.loupist_id)?;
    let catalog = bundled_catalog()?;
    let existing = state
        .store
        .get_loupist_capability(&request.loupist_id, &request.entry_id)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    let updated_at_ms = next_binding_timestamp(existing.as_ref());
    let fx_was_granted = existing.as_ref().is_some_and(fx_granted);
    let binding = LoupistCapabilityBinding {
        loupist_id: request.loupist_id,
        entry_id: request.entry_id,
        enabled,
        granted_permissions: if enabled {
            vec!["execute".to_owned()]
        } else {
            Vec::new()
        },
        config: existing.map(|binding| binding.config).unwrap_or_default(),
        updated_at_ms,
    };
    if enabled && !binding_dto(binding.clone(), &catalog, state)?.available {
        return Err(CommandError::conflict(
            "Marketplace connector must be configured before it is enabled",
        ));
    }
    persist_binding(state, &binding, fx_was_granted)?;
    binding_dto(binding, &catalog, state)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn loupist_capability_enable(
    request: LoupistCapabilityRequest,
    state: State<'_, AppState>,
) -> Result<LoupistCapabilityBindingDto, CommandError> {
    off_main_thread(&state, move |state| save_binding(request, state, true)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn loupist_capability_disable(
    request: LoupistCapabilityRequest,
    state: State<'_, AppState>,
) -> Result<LoupistCapabilityBindingDto, CommandError> {
    off_main_thread(&state, move |state| save_binding(request, state, false)).await
}

#[cfg(test)]
mod tests;
