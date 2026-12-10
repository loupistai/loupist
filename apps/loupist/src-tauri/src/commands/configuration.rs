//! Typed renderer access to the Rust-owned configuration service.
use std::path::PathBuf;

use tauri::State;

use crate::{
    app::{AppState, CommandError},
    scoped_config::{self, ConfigReadRequest, ConfigScope, ConfigSnapshot, ConfigUpdateRequest},
};

pub(crate) const BELOW_SOURCE_CALL_LIMIT: &str = "below_source_call_limit";

fn project_directory(
    state: &AppState,
    scope: &ConfigScope,
) -> Result<Option<PathBuf>, CommandError> {
    match scope {
        ConfigScope::Global => Ok(None),
        ConfigScope::Project { loupist_id } => {
            state.ensure_loupist_available(loupist_id)?;
            super::loupist_config_directory(state, loupist_id).map(Some)
        }
    }
}

#[tauri::command(async, rename_all = "snake_case")]
pub fn config_read(
    request: ConfigReadRequest,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshot, CommandError> {
    let project = project_directory(&state, &request.scope)?;
    let snapshot = scoped_config::read_scope(
        &state.artifacts.app_data_dir,
        project.as_deref(),
        request.scope,
    )?;
    present(&state, snapshot)
}

pub(crate) fn present(
    state: &AppState,
    mut snapshot: ConfigSnapshot,
) -> Result<ConfigSnapshot, CommandError> {
    let chat = &snapshot.effective.chat;
    let requested = chat.model_profile_id.as_deref().unwrap_or_default();
    if !snapshot.diagnostics.is_empty() {
        snapshot.model_selection = Some(
            crate::providers::selection::ResolvedModelSelection::unavailable(
                crate::providers::selection::ModelUnavailableReason::InvalidConfiguration,
                crate::providers::auto::uses_default(requested),
            ),
        );
        return Ok(snapshot);
    }
    let Ok(catalog) = state.selection_catalog() else {
        snapshot.model_selection = Some(
            crate::providers::selection::ResolvedModelSelection::catalog_unavailable(requested),
        );
        return Ok(snapshot);
    };
    let mut options = chat.run_options.clone();
    if matches!(&snapshot.scope, ConfigScope::Project { .. })
        && snapshot
            .explicit
            .as_ref()
            .and_then(|config| config.chat.as_ref())
            .is_some_and(|chat| chat.model_profile_id.is_some())
    {
        if let Ok(model) = catalog.catalog.resolve(requested) {
            // A project model can inherit compatible controls. Controls saved
            // alongside another global model do not apply to this choice.
            options.retain(|id, choice| {
                snapshot
                    .sources
                    .get(&format!("chat.run_options.{id}"))
                    .is_none_or(|source| source != "global")
                    || model.run_controls.iter().any(|control| {
                        &control.id == id && control.choices.iter().any(|item| &item.id == choice)
                    })
            });
        }
    }
    let mut selection = catalog.selection(
        requested,
        chat.thinking_level.as_deref().unwrap_or_default(),
        &options,
    );
    // Chat defaults name the stored model while Auto answers in its place: by
    // its catalog name, or the name it had before the catalog dropped it.
    if selection.stored_unavailable.is_some() {
        selection.stored_model = match catalog.catalog.resolve(requested) {
            Ok(model) => Some(crate::providers::selection::ModelIdentity {
                id: model.id,
                provider: model.provider,
                model: model.model,
                name: model.name,
            }),
            Err(_) => state
                .store
                .unlisted_model(requested)
                .ok()
                .flatten()
                .map(|model| crate::providers::selection::ModelIdentity {
                    id: model.model_id,
                    provider: model.provider,
                    model: model.model,
                    name: model.name,
                }),
        };
    }
    if let ConfigScope::Project { loupist_id } = &snapshot.scope {
        snapshot.default_model_change = state
            .store
            .observe_default_model(loupist_id, &selection)
            .map_err(super::map_store)?;
    }
    snapshot.model_selection = Some(selection);
    Ok(snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn config_update<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: ConfigUpdateRequest,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshot, CommandError> {
    let apply_global_theme = matches!(request.scope, ConfigScope::Global);
    // Scope changes leave their saved item pending for its own connection action.
    let snapshot =
        crate::app::off_main_thread(&state, move |state| update_config(request, state)).await?;
    if apply_global_theme {
        if let Some(window) = tauri::Manager::get_webview_window(&app, "main") {
            let _ = window.set_theme(crate::app::tauri_theme_for_preference(
                &snapshot.effective.appearance.theme,
            ));
        }
    }
    Ok(snapshot)
}

pub(super) fn update_config(
    request: ConfigUpdateRequest,
    state: &AppState,
) -> Result<ConfigSnapshot, CommandError> {
    let project = project_directory(state, &request.scope)?;
    crate::scheduled_tasks::learning::check_settings(
        request.set.learning_daily_requests,
        request.set.learning_program_cap,
    )?;
    if matches!(request.scope, ConfigScope::Global) {
        let allowances = [
            request.set.background_daily_requests,
            request.set.world_chat_daily_requests,
        ];
        if allowances.into_iter().flatten().any(|limit| limit > 0) {
            let mut minimum = crate::scheduled_tasks::allowance::MIN_DAILY_REQUESTS;
            for profile in state.store.list_loupists().map_err(super::map_store)? {
                if let Ok(connection) = state.store.lock_loupist(&profile.id) {
                    if let Ok(settings) = crate::knowledge::load_settings(&connection, &profile.id)
                    {
                        if settings.max_llm_calls
                            != crate::knowledge::GraphProcessingSettings::default().max_llm_calls
                        {
                            minimum = minimum.max(settings.max_llm_calls);
                        }
                    }
                }
            }
            if allowances
                .into_iter()
                .flatten()
                .any(|limit| (1..minimum).contains(&limit))
            {
                return Err(CommandError::with_detail(
                    "invalid_configuration",
                    format!("A daily allowance must be zero or at least {minimum}."),
                    serde_json::json!({"reason": BELOW_SOURCE_CALL_LIMIT, "minimum": minimum}),
                ));
            }
        }
    }
    let (snapshot, display_changed) = scoped_config::update_scope_with_display_change(
        &state.artifacts.app_data_dir,
        project.as_deref(),
        &request,
    )?;
    if display_changed {
        state.fx_reference.invalidate_display();
    }
    if request.set.background_daily_requests.is_some()
        || request.set.world_chat_daily_requests.is_some()
        || request.set.learning_daily_requests.is_some()
        || request.unset.iter().any(|path| {
            path.first().is_some_and(|field| {
                matches!(
                    field.as_str(),
                    "background_daily_requests"
                        | "world_chat_daily_requests"
                        | "learning_daily_requests"
                )
            })
        })
    {
        state.scheduled.changed();
        state.graph.wake();
    }
    // A Recommended World model tries the Chat default's provider first.
    crate::commands::knowledge::follow_recommended_world_models_quietly(state);
    if request.set.world.is_some()
        || request.set.chat.is_some()
        || request.unset.iter().any(|path| {
            path.first()
                .is_some_and(|field| matches!(field.as_str(), "world" | "chat"))
        })
    {
        state.graph.wake();
        crate::commands::attention::invalidate(state);
    }
    // Saving is complete before reconciliation. If invalidation fails the new
    // file remains the source of truth and the connection stays blocked.
    if matches!(request.scope, ConfigScope::Global) {
        crate::marketplace::connector_config::reconcile_connector_configs(state).map_err(
            |error| {
                CommandError::new(
                    "config_apply_pending",
                    format!(
                        "Configuration was saved, but connection reconciliation is blocked: {}",
                        error.message
                    ),
                )
            },
        )?;
    }
    present(state, snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn config_reveal(
    request: ConfigReadRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let project = project_directory(&state, &request.scope)?;
    let snapshot = scoped_config::read_scope(
        &state.artifacts.app_data_dir,
        project.as_deref(),
        request.scope,
    )?;
    let path = PathBuf::from(snapshot.path);
    // Revealing never creates or overwrites a configuration file. Missing files
    // reveal their already registered containing folder.
    let target = if path.exists() {
        path.as_path()
    } else {
        path.parent()
            .ok_or_else(|| CommandError::internal("Configuration directory is missing"))?
    };
    #[cfg(target_os = "macos")]
    crate::process_lease::macos_commands::spawn(
        std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(target),
    )
    .map_err(super::map_internal)?;
    #[cfg(windows)]
    {
        let target = target.to_owned();
        tauri::async_runtime::spawn_blocking(move || crate::util::windows_reveal::reveal(&target))
            .await
            .map_err(super::map_internal)?
            .map_err(super::map_internal)?;
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    open::that_detached(if target.is_dir() {
        target
    } else {
        target.parent().unwrap_or(target)
    })
    .map_err(super::map_internal)?;
    Ok(())
}
