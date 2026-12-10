use super::{admit_mutation, load_graph_settings, with_loupist_knowledge};
use crate::{
    app::{AppState, CommandError},
    knowledge::{WorldModel, WorldModelChoice},
    providers::world_defaults::WorldModels,
};

/// Point this Loupist's Recommended World model at what the bundled list
/// recommends with the accounts connected now. A Chosen model never changes.
pub(crate) fn follow_recommended_world_model(
    state: &AppState,
    loupist_id: &str,
) -> Result<(), CommandError> {
    if load_graph_settings(state, loupist_id)?.world_model_choice != WorldModelChoice::Recommended {
        return Ok(());
    }
    let recommended = WorldModels::load(state)?.recommend(Some(loupist_id));
    if follow(state, loupist_id, recommended.as_ref())? {
        state.graph.wake();
    }
    Ok(())
}

/// After accounts, models, visibility or the Chat default change, and at
/// startup, every Recommended Loupist follows the new recommendation.
pub(crate) fn follow_recommended_world_models(state: &AppState) -> Result<(), CommandError> {
    let models = WorldModels::load(state)?;
    let loupists = state
        .store
        .list_loupists()
        .map_err(crate::commands::map_store)?;
    let mut changed = false;
    for loupist in loupists {
        // An unavailable folder must not fail the change that prompted this;
        // opening that Loupist later follows the recommendation then.
        match follow(
            state,
            &loupist.id,
            models.recommend(Some(&loupist.id)).as_ref(),
        ) {
            Ok(followed) => changed |= followed,
            Err(_) => eprintln!(
                "Could not update the recommended World model for {}",
                loupist.id
            ),
        }
    }
    if changed {
        state.graph.wake();
    }
    Ok(())
}

/// For a change that has already succeeded: a failure here is logged, and the
/// next World job resolves the recommendation again before it runs.
pub(crate) fn follow_recommended_world_models_quietly(state: &AppState) {
    if follow_recommended_world_models(state).is_err() {
        eprintln!("Could not update the recommended World models");
    }
}

fn follow(
    state: &AppState,
    loupist_id: &str,
    recommended: Option<&WorldModel>,
) -> Result<bool, CommandError> {
    let settings = load_graph_settings(state, loupist_id)?;
    if settings.world_model_choice != WorldModelChoice::Recommended
        || settings.world_model().as_ref() == recommended
    {
        return Ok(false);
    }
    let _activity = admit_mutation(state, loupist_id)?;
    // The write rechecks the choice in its transaction, so a model the user
    // just chose wins.
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).follow_recommended_world_model(
            loupist_id,
            recommended,
            crate::commands::now_ms(),
        )
    })
}

pub(crate) fn initialize_new_world(
    state: &AppState,
    loupist_id: &str,
    settings: Option<&crate::knowledge::GraphProcessingSettings>,
    template: Option<&str>,
) -> Result<(), CommandError> {
    if let Some(settings) = settings {
        with_loupist_knowledge(state, loupist_id, |tx, _| {
            crate::knowledge::store_settings(tx, loupist_id, settings)?;
            if let Some(template) = template {
                crate::knowledge::apply_preset(
                    tx,
                    loupist_id,
                    template,
                    None,
                    crate::commands::now_ms(),
                )?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

/// A World model on a provider this build does not offer is forgotten, and the
/// Loupist goes back to Recommended (providers spec §3.3).
pub(crate) fn release_unknown_world_models(state: &AppState, known: &dyn Fn(&str) -> bool) {
    let Ok(loupists) = state.store.list_loupists() else {
        return;
    };
    let mut released_any = false;
    for loupist in loupists {
        let named_unknown = load_graph_settings(state, &loupist.id).is_ok_and(|settings| {
            settings
                .helper_provider
                .as_deref()
                .is_some_and(|provider| !known(provider))
        });
        if !named_unknown {
            continue;
        }
        released_any = true;
        let released = admit_mutation(state, &loupist.id).and_then(|_activity| {
            with_loupist_knowledge(state, &loupist.id, |tx, _| {
                let mut settings = crate::knowledge::load_settings(tx, &loupist.id)?;
                if settings.helper_provider.as_deref().is_none_or(known) {
                    return Ok(());
                }
                settings.world_model_choice = WorldModelChoice::Recommended;
                settings.set_world_model(None);
                settings.fast_model = None;
                crate::knowledge::store_settings(tx, &loupist.id, &settings)
            })
        });
        if released.is_err() {
            eprintln!("Loupist could not reset a World model it no longer offers");
        }
    }
    if released_any {
        follow_recommended_world_models_quietly(state);
    }
}

#[derive(Clone, Debug, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GlobalWorldDefaultsView {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub primary_provider: Option<String>,
    pub model_profile_id: Option<String>,
    pub thinking_level: Option<String>,
    pub run_options: std::collections::BTreeMap<String, String>,
    pub fallback_providers: Vec<String>,
    pub resolved: Option<crate::knowledge::RecommendedWorldModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fallback_from_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fallback_from_label: Option<String>,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GlobalWorldDefaultsSetRequest {
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub model_profile_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub thinking_level: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub run_options: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub fallback_providers: Option<Vec<String>>,
}

pub(crate) fn world_defaults_view(
    state: &AppState,
) -> Result<GlobalWorldDefaultsView, CommandError> {
    let config = crate::scoped_config::read_world_config(&state.artifacts.app_data_dir)?;
    let resolution = WorldModels::load(state)?.resolve_recommended(None);
    Ok(GlobalWorldDefaultsView {
        primary_provider: resolution.primary_provider,
        model_profile_id: config.model_profile_id,
        thinking_level: config.thinking_level,
        run_options: config.run_options,
        fallback_providers: config.fallback_providers,
        resolved: resolution
            .model
            .map(|model| crate::knowledge::RecommendedWorldModel {
                model_profile_id: model.profile_id,
                thinking_level: model.thinking_level,
                run_options: model.run_options,
            }),
        fallback_from_provider: resolution.fallback_from_provider,
        fallback_from_label: resolution.fallback_from_label,
    })
}

pub(crate) fn set_world_defaults(
    state: &AppState,
    request: GlobalWorldDefaultsSetRequest,
) -> Result<GlobalWorldDefaultsView, CommandError> {
    let updates_model = request.model_profile_id.is_some()
        || request.thinking_level.is_some()
        || request.run_options.is_some();
    let model_profile_id = request
        .model_profile_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let mut thinking_level = request
        .thinking_level
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let mut run_options = request.run_options.unwrap_or_default();
    let updates_fallbacks = request.fallback_providers.is_some();
    let requested_fallbacks = request.fallback_providers.unwrap_or_default();

    if let Some(profile_id) = model_profile_id.as_deref() {
        let model = state.full_model_catalog()?.resolve(profile_id)?;
        if !crate::providers::inference::supports_isolated_inference(&model.provider) {
            return Err(CommandError::invalid(
                "The selected model does not support World processing.",
            ));
        }
        if let Some(level) = thinking_level.as_deref() {
            model.validate_thinking_level(level)?;
        }
        if !run_options.is_empty() {
            model.validate_run_options(&run_options)?;
        }
    } else {
        if let Some(level) = thinking_level.as_deref() {
            if !crate::providers::catalog::PI_THINKING_LEVELS.contains(&level) {
                return Err(CommandError::invalid("Thinking level is not supported."));
            }
        } else {
            thinking_level = None;
        }
        run_options.clear();
    }

    if requested_fallbacks.len() > 32 {
        return Err(CommandError::invalid(
            "Too many fallback providers selected.",
        ));
    }
    let mut fallback_providers = Vec::new();
    for provider in requested_fallbacks {
        let trimmed = provider.trim().to_owned();
        if trimmed.is_empty() {
            continue;
        }
        if !crate::providers::catalog::valid_provider_id(&trimmed)
            || !crate::providers::inference::supports_isolated_inference(&trimmed)
        {
            return Err(CommandError::invalid(
                "A fallback provider does not support World processing.",
            ));
        }
        if !fallback_providers.contains(&trimmed) {
            fallback_providers.push(trimmed);
        }
    }

    crate::scoped_config::write_world_config(&state.artifacts.app_data_dir, |config| {
        if updates_model {
            config.model_profile_id.clone_from(&model_profile_id);
            config.thinking_level.clone_from(&thinking_level);
            config.run_options.clone_from(&run_options);
        }
        if updates_fallbacks {
            config.fallback_providers.clone_from(&fallback_providers);
        }
    })?;
    follow_recommended_world_models_quietly(state);
    state.graph.wake();
    crate::commands::attention::invalidate(state);
    world_defaults_view(state)
}

#[tauri::command(async, rename_all = "snake_case")]
pub(crate) fn world_defaults_get(
    state: tauri::State<'_, AppState>,
) -> Result<GlobalWorldDefaultsView, CommandError> {
    world_defaults_view(&state)
}

#[tauri::command(async, rename_all = "snake_case")]
pub(crate) fn world_defaults_set(
    request: GlobalWorldDefaultsSetRequest,
    state: tauri::State<'_, AppState>,
) -> Result<GlobalWorldDefaultsView, CommandError> {
    set_world_defaults(&state, request)
}

/// Fix this Loupist's World model as if the user had chosen it.
#[cfg(test)]
pub(crate) fn set_world_model_for_test(state: &AppState, loupist_id: &str, profile_id: &str) {
    let (provider, model) = profile_id.split_once('/').unwrap();
    with_loupist_knowledge(state, loupist_id, |tx, _| {
        let mut settings = crate::knowledge::load_settings(tx, loupist_id)?;
        settings.enrichment_enabled = true;
        settings.world_model_choice = WorldModelChoice::Chosen;
        settings.helper_provider = Some(provider.into());
        settings.helper_model = Some(model.into());
        settings.helper_model_profile_id = Some(profile_id.into());
        crate::knowledge::store_settings(tx, loupist_id, &settings)
    })
    .unwrap();
}

#[cfg(test)]
pub(crate) fn world_model_for_test(state: &AppState, loupist_id: &str) -> Option<String> {
    load_graph_settings(state, loupist_id)
        .unwrap()
        .helper_model_profile_id
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::{
        commands::loupist::{create_folder_loupist, create_folder_loupist_with_setup},
        knowledge::{GraphProcessingSettings, GraphProcessingView, GraphPublicSettings},
        providers::catalog::{ConfiguredModel, ModelCatalog},
        providers::world_defaults::{NewLoupistWorldSettings, WorldModelSelection},
        scoped_config::{ConfigScope, ConfigUpdateRequest},
    };
    use std::{collections::BTreeMap, fs, path::Path};

    use WorldModelChoice::{Chosen, Recommended};

    /// Sign in to exactly these accounts. Nothing else is told, as when an
    /// account changes between two World jobs.
    fn sign_in(state: &AppState, accounts: &[&str]) {
        let path = state.pi_agent_data_dir().unwrap().join("auth.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&path).unwrap();
        let auth = accounts
            .iter()
            .map(|account| {
                (
                    account.to_string(),
                    serde_json::json!({"type": "api_key", "key": "fixture-not-a-real-key"}),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        fs::write(&path, serde_json::to_vec(&auth).unwrap()).unwrap();
    }

    fn offer(state: &AppState, models: &[(&str, &str)]) {
        let models = models
            .iter()
            .map(|(provider, model)| ConfiguredModel {
                id: format!("{provider}/{model}"),
                name: model.to_string(),
                provider: provider.to_string(),
                model: model.to_string(),
                input: vec!["text".into()],
                reasoning: true,
                context_window: 128_000,
                max_tokens: 16_000,
                thinking_levels: vec!["off".into(), "low".into(), "medium".into(), "high".into()],
                thinking_level_map: BTreeMap::new(),
                run_controls: vec![],
            })
            .collect();
        state.set_model_catalog(ModelCatalog { models }).unwrap();
    }

    pub(crate) fn connect_fixture(state: &AppState) {
        sign_in(state, &["openai", "anthropic"]);
        offer(
            state,
            &[("openai", "gpt-6-luna"), ("anthropic", "claude-haiku-4-5")],
        );
    }

    async fn create(state: &AppState, root: &Path, name: &str) -> String {
        let folder = root.join(name);
        fs::create_dir(&folder).unwrap();
        create_folder_loupist(state, &folder).await.unwrap().id
    }

    fn settings(state: &AppState, loupist_id: &str) -> GraphProcessingSettings {
        load_graph_settings(state, loupist_id).unwrap()
    }

    fn world_model(state: &AppState, loupist_id: &str) -> (WorldModelChoice, Option<String>) {
        let settings = settings(state, loupist_id);
        (
            settings.world_model_choice,
            settings.helper_model_profile_id,
        )
    }

    fn save(
        state: &AppState,
        loupist_id: &str,
        edit: impl FnOnce(&mut GraphPublicSettings),
    ) -> GraphProcessingView {
        let mut public = settings(state, loupist_id).public_settings();
        edit(&mut public);
        super::super::set_graph_settings(
            state,
            super::super::KnowledgeGraphSettingsRequest {
                loupist_id: loupist_id.into(),
                settings: public,
            },
        )
        .unwrap()
    }

    fn choose(public: &mut GraphPublicSettings, profile_id: &str, level: &str) {
        public.world_model_choice = Chosen;
        public.helper_model_profile_id = Some(profile_id.into());
        public.thinking_level = level.into();
        public.run_options = BTreeMap::new();
    }

    fn note(state: &AppState, loupist_id: &str) -> (serde_json::Value, serde_json::Value) {
        let view =
            super::super::graph_settings_view(state, loupist_id, &settings(state, loupist_id))
                .unwrap();
        let readiness = serde_json::to_value(view.readiness).unwrap();
        assert!(readiness.get("message").is_none(), "{readiness}");
        (readiness["status"].clone(), readiness["note"].clone())
    }

    fn json(status: &str, note: &str) -> (serde_json::Value, serde_json::Value) {
        (serde_json::json!(status), serde_json::json!(note))
    }

    fn set_chat_default(state: &AppState, loupist_id: Option<&str>, profile_id: &str) {
        let root = &state.artifacts.app_data_dir;
        let directory =
            loupist_id.map(|id| crate::commands::loupist_config_directory(state, id).unwrap());
        let scope = loupist_id.map_or(ConfigScope::Global, |id| ConfigScope::Project {
            loupist_id: id.into(),
        });
        let snapshot =
            crate::scoped_config::read_scope(root, directory.as_deref(), scope.clone()).unwrap();
        crate::scoped_config::update_scope(
            root,
            directory.as_deref(),
            &ConfigUpdateRequest {
                scope,
                expected_revision: snapshot.revision,
                set: serde_json::from_value(
                    serde_json::json!({"chat": {"model_profile_id": profile_id}}),
                )
                .unwrap(),
                unset: vec![],
            },
        )
        .unwrap();
    }

    #[tokio::test]
    async fn antigravity_chat_default_recommends_hydrogen_and_chosen_world_keeps_the_account() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        let profile = "google-antigravity/gemini-4-hydrogen";
        let account = state
            .artifacts
            .app_data_dir
            .join("official-clients/google-personal");
        fs::create_dir_all(&account).unwrap();
        let snapshot = account.join("connected-models.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&snapshot).unwrap();
        fs::write(
            snapshot,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini Hydrogen"}]"#,
        )
        .unwrap();
        set_chat_default(&state, None, profile);
        let project = create(&state, root.path(), "world").await;
        let recommended = settings(&state, &project);
        assert_eq!(
            recommended.helper_model_profile_id.as_deref(),
            Some(profile)
        );
        assert_eq!(recommended.thinking_level, "off"); // fixed-tier account
        assert_eq!(
            crate::providers::status::used_by(&state, google).world_models,
            0
        );
        let view = save(&state, &project, |public| choose(public, profile, "off"));
        assert_eq!(
            view.readiness.model_name.as_deref(),
            Some("Gemini Hydrogen")
        );
        assert_eq!(
            crate::providers::status::used_by(&state, google).world_models,
            1
        );
        let disconnected = crate::commands::provider_runtimes::google::forget(&state).unwrap();
        let card = disconnected
            .providers
            .iter()
            .find(|p| p.id == google)
            .unwrap();
        assert_eq!(card.status.used_by.world_models, 1);
        assert!(crate::commands::provider_runtimes::google::forget(&state)
            .unwrap()
            .providers
            .iter()
            .all(|p| p.id != google));
    }

    #[tokio::test]
    async fn a_new_loupist_is_recommended_and_a_chosen_model_survives_reopening() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let loupist_id = create(&state, root.path(), "research").await;
        let created = settings(&state, &loupist_id);
        assert!(created.enrichment_enabled);
        assert_eq!(created.world_model_choice, Recommended);
        assert_eq!(created.helper_model.as_deref(), Some("gpt-6-luna"));
        assert_eq!(created.thinking_level, "high");
        let view = save(&state, &loupist_id, |public| {
            choose(public, "anthropic/claude-haiku-4-5", "low");
            public.enrichment_enabled = false;
            public.paused = true;
            public.research_focus = "Supplier concentration".into();
            public.max_llm_calls = 3;
        });
        // The recommendation stays on offer beside the chosen model.
        assert_eq!(
            view.recommended.unwrap().model_profile_id,
            "openai/gpt-6-luna"
        );
        let expected = settings(&state, &loupist_id);
        assert_eq!(
            (
                expected.world_model_choice,
                expected.thinking_level.as_str()
            ),
            (Chosen, "low")
        );
        // Saving woke the World loop; the folder is free once it stops.
        state.graph.shutdown().await.unwrap();
        drop(state);
        let reopened = AppState::for_folder_test(root.path().join("reopened-app"));
        connect_fixture(&reopened);
        // Creation defaults, including an invalid requested model, have no
        // authority over an existing folder's World preferences.
        let summary = create_folder_loupist_with_setup(
            &reopened,
            &root.path().join("research"),
            Some("Ignored focus".into()),
            Some(NewLoupistWorldSettings {
                enabled: true,
                model: Some(WorldModelSelection {
                    model_profile_id: "missing/model".into(),
                    thinking_level: "high".into(),
                    run_options: BTreeMap::new(),
                }),
            }),
        )
        .await
        .unwrap();
        assert_eq!(summary.id, loupist_id);
        follow_recommended_world_models(&reopened).unwrap();
        assert_eq!(settings(&reopened, &loupist_id), expected);
    }

    #[tokio::test]
    async fn a_recommended_loupist_waits_for_an_account_and_follows_the_one_that_connects() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let pending = create(&state, root.path(), "pending").await;
        let waiting = settings(&state, &pending);
        assert!(waiting.enrichment_enabled);
        assert_eq!(world_model(&state, &pending), (Recommended, None));
        assert_eq!(
            note(&state, &pending),
            json("model_required", "awaiting_provider")
        );
        let unconfigured = create(&state, root.path(), "unconfigured").await;
        with_loupist_knowledge(&state, &unconfigured, |tx, _| {
            tx.execute(
                "DELETE FROM app_settings WHERE id = ?1",
                [format!("world_processing:{unconfigured}")],
            )?;
            Ok(())
        })
        .unwrap();
        let folder = root.path().join("opt-out");
        fs::create_dir(&folder).unwrap();
        let opted_out = create_folder_loupist_with_setup(
            &state,
            &folder,
            None,
            Some(NewLoupistWorldSettings {
                enabled: false,
                model: None,
            }),
        )
        .await
        .unwrap();
        connect_fixture(&state);
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &pending),
            (Recommended, Some("openai/gpt-6-luna".into()))
        );
        // Turned off stays off; the recommendation is ready for when it is on.
        for id in [&unconfigured, &opted_out.id] {
            let settings = settings(&state, id);
            assert!(!settings.enrichment_enabled);
            assert_eq!(settings.world_model_choice, Recommended);
        }
        // A model the user chose does not follow later connections.
        save(&state, &pending, |public| {
            choose(public, "anthropic/claude-haiku-4-5", "low")
        });
        sign_in(&state, &["anthropic"]);
        follow_recommended_world_models(&state).unwrap();
        sign_in(&state, &["openai", "anthropic"]);
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &pending),
            (Chosen, Some("anthropic/claude-haiku-4-5".into()))
        );
    }

    #[tokio::test]
    async fn selecting_a_waiting_loupist_follows_only_that_loupist() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let selected = create(&state, root.path(), "selected").await;
        let other = create(&state, root.path(), "other").await;
        let unavailable = create(&state, root.path(), "unavailable").await;
        let before = settings(&state, &other);
        fs::rename(root.path().join("unavailable"), root.path().join("moved")).unwrap();
        connect_fixture(&state);

        follow_recommended_world_model(&state, &selected).unwrap();
        assert!(world_model(&state, &selected).1.is_some());
        assert_eq!(settings(&state, &other), before);

        // Provider setup updates every available Loupist, while an unavailable
        // folder stays untouched until it is opened again.
        follow_recommended_world_models(&state).unwrap();
        assert!(world_model(&state, &other).1.is_some());
        fs::rename(root.path().join("moved"), root.path().join("unavailable")).unwrap();
        assert!(world_model(&state, &unavailable).1.is_none());
        follow_recommended_world_model(&state, &unavailable).unwrap();
        assert!(world_model(&state, &unavailable).1.is_some());
    }

    #[tokio::test]
    async fn an_explicit_new_loupist_model_is_chosen_and_validated_before_the_loupist_exists() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let folder = root.path().join("explicit");
        fs::create_dir(&folder).unwrap();
        let selection = WorldModelSelection {
            model_profile_id: "anthropic/claude-haiku-4-5".into(),
            thinking_level: "off".into(),
            run_options: BTreeMap::new(),
        };
        let loupist = create_folder_loupist_with_setup(
            &state,
            &folder,
            Some("Energy suppliers".into()),
            Some(NewLoupistWorldSettings {
                enabled: true,
                model: Some(selection.clone()),
            }),
        )
        .await
        .unwrap();
        let created = settings(&state, &loupist.id);
        assert_eq!(created.world_model_choice, Chosen);
        assert_eq!(created.helper_provider.as_deref(), Some("anthropic"));
        assert_eq!(created.thinking_level, "off");
        assert_eq!(created.research_focus, "Energy suppliers");
        for (name, model) in [
            (
                "disconnected",
                WorldModelSelection {
                    model_profile_id: "google/gemini-flash".into(),
                    ..selection.clone()
                },
            ),
            (
                "bad-controls",
                WorldModelSelection {
                    thinking_level: "impossible".into(),
                    ..selection
                },
            ),
        ] {
            let folder = root.path().join(name);
            fs::create_dir(&folder).unwrap();
            assert!(create_folder_loupist_with_setup(
                &state,
                &folder,
                None,
                Some(NewLoupistWorldSettings {
                    enabled: true,
                    model: Some(model)
                })
            )
            .await
            .is_err());
            assert!(!folder.join(".loupist/loupist.sqlite3").exists());
        }
        assert_eq!(state.store.list_loupists().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn two_accounts_follow_the_list_with_the_chat_default_provider_first() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        sign_in(&state, &["anthropic", "openai"]);
        offer(
            &state,
            &[("anthropic", "claude-haiku-5-5"), ("openai", "gpt-6-luna")],
        );
        let first = create(&state, root.path(), "first").await;
        let second = create(&state, root.path(), "second").await;
        // Chat on Auto picks an OpenAI model here, so OpenAI goes first. (With
        // no Chat preference the list's order also puts OpenAI first; the
        // resolver's own tests cover both catalog orders.)
        assert_eq!(
            world_model(&state, &first).1.as_deref(),
            Some("openai/gpt-6-luna")
        );
        // The app's Chat default names Anthropic: World uses that account.
        set_chat_default(&state, None, "anthropic/claude-haiku-5-5");
        follow_recommended_world_models(&state).unwrap();
        for id in [&first, &second] {
            let saved = settings(&state, id);
            assert_eq!(
                saved.helper_model_profile_id.as_deref(),
                Some("anthropic/claude-haiku-5-5")
            );
            assert_eq!(saved.thinking_level, "medium");
        }
        // A Loupist's own Chat default comes before the app's.
        set_chat_default(&state, Some(&second), "openai/gpt-6-luna");
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &first).1.as_deref(),
            Some("anthropic/claude-haiku-5-5")
        );
        assert_eq!(
            world_model(&state, &second).1.as_deref(),
            Some("openai/gpt-6-luna")
        );
    }

    #[tokio::test]
    async fn the_next_world_job_follows_an_account_change_and_a_chosen_model_never_does() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let recommended = create(&state, root.path(), "recommended").await;
        let chosen = create(&state, root.path(), "chosen").await;
        set_world_model_for_test(&state, &chosen, "openai/gpt-6-luna");
        let job = |id: &str| {
            state
                .graph
                .settings_for_work(id)
                .unwrap()
                .helper_model_profile_id
        };
        assert_eq!(job(&recommended).as_deref(), Some("openai/gpt-6-luna"));
        // OpenAI is signed out between two jobs, and nothing else ran.
        sign_in(&state, &["anthropic"]);
        assert_eq!(
            job(&recommended).as_deref(),
            Some("anthropic/claude-haiku-4-5")
        );
        assert_eq!(
            world_model(&state, &recommended),
            (Recommended, Some("anthropic/claude-haiku-4-5".into()))
        );
        assert_eq!(job(&chosen).as_deref(), Some("openai/gpt-6-luna"));
        // No account at all: the Recommended Loupist waits, with today's wording.
        sign_in(&state, &[]);
        assert_eq!(job(&recommended), None);
        assert_eq!(
            note(&state, &recommended),
            json("model_required", "awaiting_provider")
        );
        sign_in(&state, &["openai", "anthropic"]);
        assert_eq!(job(&recommended).as_deref(), Some("openai/gpt-6-luna"));
        assert_eq!(
            world_model(&state, &chosen),
            (Chosen, Some("openai/gpt-6-luna".into()))
        );
    }

    #[tokio::test]
    async fn a_hidden_model_moves_a_recommended_loupist_to_the_next_listed_one() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let loupist_id = create(&state, root.path(), "research").await;
        state.set_model_visible("openai/gpt-6-luna", false).unwrap();
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &loupist_id),
            (Recommended, Some("anthropic/claude-haiku-4-5".into()))
        );
        state.set_model_visible("openai/gpt-6-luna", true).unwrap();
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &loupist_id).1.as_deref(),
            Some("openai/gpt-6-luna")
        );
    }

    #[tokio::test]
    async fn a_chosen_model_that_disappears_asks_for_another_and_can_go_back_to_recommended() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let loupist_id = create(&state, root.path(), "research").await;
        save(&state, &loupist_id, |public| {
            choose(public, "anthropic/claude-haiku-4-5", "low")
        });
        state.replace_provider_models("anthropic", vec![]).unwrap();
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &loupist_id),
            (Chosen, Some("anthropic/claude-haiku-4-5".into()))
        );
        assert_eq!(
            note(&state, &loupist_id),
            json("model_unavailable", "model_unavailable")
        );
        let view = super::super::graph_settings(&state, &loupist_id).unwrap();
        let offered = view.recommended.unwrap();
        assert_eq!(
            (
                offered.model_profile_id.as_str(),
                offered.thinking_level.as_str()
            ),
            ("openai/gpt-6-luna", "high")
        );
        // Recommended ignores the model fields sent with it.
        let view = save(&state, &loupist_id, |public| {
            public.world_model_choice = Recommended;
            public.thinking_level = "off".into();
        });
        assert_eq!(view.settings.world_model_choice, Recommended);
        assert_eq!(
            view.settings.helper_model_profile_id.as_deref(),
            Some("openai/gpt-6-luna")
        );
        assert_eq!(view.settings.thinking_level, "high");
        assert_ne!(
            note(&state, &loupist_id).0,
            serde_json::json!("model_unavailable")
        );
    }

    #[tokio::test]
    async fn a_loupist_made_under_one_provider_follows_the_account_used_now() {
        // The owner's profile: World was saved for xAI by an earlier build, and
        // only OpenAI is connected now.
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        sign_in(&state, &["openai"]);
        offer(&state, &[("openai", "gpt-6-luna")]);
        let listed = create(&state, root.path(), "listed").await;
        let edited = create(&state, root.path(), "edited").await;
        for (id, level) in [(&listed, "medium"), (&edited, "high")] {
            let mut row = serde_json::to_value(settings(&state, id)).unwrap();
            let row = row.as_object_mut().unwrap();
            row.remove("worldModelChoice");
            row.insert("awaitingDefaultModel".into(), false.into());
            row.insert("helperProvider".into(), "xai".into());
            row.insert("helperModel".into(), "grok-4.3".into());
            row.insert("helperModelProfileId".into(), "xai/grok-4.3".into());
            row.insert("thinkingLevel".into(), level.into());
            with_loupist_knowledge(&state, id, |tx, _| {
                tx.execute(
                    "UPDATE app_settings SET data_json = ?2 WHERE id = ?1",
                    [
                        format!("world_processing:{id}"),
                        serde_json::to_string(&row)?,
                    ],
                )?;
                Ok(())
            })
            .unwrap();
        }
        assert_eq!(
            world_model(&state, &listed),
            (Recommended, Some("xai/grok-4.3".into()))
        );
        // A changed effort means the user picked it.
        assert_eq!(
            world_model(&state, &edited),
            (Chosen, Some("xai/grok-4.3".into()))
        );
        follow_recommended_world_models(&state).unwrap();
        assert_eq!(
            world_model(&state, &listed),
            (Recommended, Some("openai/gpt-6-luna".into()))
        );
        assert_eq!(
            world_model(&state, &edited),
            (Chosen, Some("xai/grok-4.3".into()))
        );
        assert_eq!(
            note(&state, &edited),
            json("model_unavailable", "model_unavailable")
        );
    }

    #[tokio::test]
    async fn world_readiness_names_its_note_by_code_for_the_interface_to_word() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let loupist_id = create(&state, root.path(), "waiting").await;
        assert_eq!(
            note(&state, &loupist_id),
            json("model_required", "awaiting_provider")
        );
        let world_model = |model: Option<(&str, &str)>| {
            with_loupist_knowledge(&state, &loupist_id, |tx, _| {
                let mut settings = crate::knowledge::load_settings(tx, &loupist_id)?;
                settings.world_model_choice = Chosen;
                settings.helper_provider = model.map(|(provider, _)| provider.to_owned());
                settings.helper_model = model.map(|(_, model)| model.to_owned());
                settings.helper_model_profile_id =
                    model.map(|(provider, model)| format!("{provider}/{model}"));
                crate::knowledge::store_settings(tx, &loupist_id, &settings)
            })
            .unwrap();
        };
        // With no AI account at all, World waits for one, whatever its model setting.
        world_model(None);
        assert_eq!(
            note(&state, &loupist_id),
            json("model_required", "no_account")
        );
        world_model(Some(("xai", "grok-4.3")));
        assert_eq!(
            note(&state, &loupist_id),
            json("model_unavailable", "no_account")
        );
        // Once accounts exist, a model outside them is a model to change.
        connect_fixture(&state);
        assert_eq!(
            note(&state, &loupist_id),
            json("model_unavailable", "model_unavailable")
        );
        world_model(None);
        assert_eq!(
            note(&state, &loupist_id),
            json("model_required", "choose_model")
        );
        assert_eq!(
            serde_json::to_value(crate::knowledge::ReadinessNote::Provider(
                crate::providers::inference::UnreadyReason::AccountWaiting
            ))
            .unwrap(),
            "account_waiting"
        );
    }

    #[tokio::test]
    async fn a_stored_model_without_isolated_inference_names_isolation_unsupported() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        sign_in(&state, &["openai", "google", "openrouter"]);
        offer(
            &state,
            &[
                ("openai", "gpt-6-luna"),
                ("google", "gemini-3.5-flash"),
                ("openrouter", "mix"),
                ("custom-desk", "local"),
            ],
        );
        let loupist_id = create(&state, root.path(), "research").await;
        let choose_profile = |profile: &str| {
            with_loupist_knowledge(&state, &loupist_id, |tx, _| {
                let mut settings = crate::knowledge::load_settings(tx, &loupist_id)?;
                let (provider, model) = profile.split_once('/').unwrap();
                settings.world_model_choice = Chosen;
                settings.helper_provider = Some(provider.to_owned());
                settings.helper_model = Some(model.to_owned());
                settings.helper_model_profile_id = Some(profile.to_owned());
                crate::knowledge::store_settings(tx, &loupist_id, &settings)
            })
            .unwrap();
        };
        for profile in [
            "google/gemini-3.5-flash",
            "openrouter/mix",
            "custom-desk/local",
        ] {
            choose_profile(profile);
            assert_eq!(
                note(&state, &loupist_id),
                json("model_unavailable", "isolation_unsupported"),
                "{profile}"
            );
        }
        // Antigravity models come from the connected-model snapshot. A Pi
        // catalog row is dropped before readiness, so it would look missing.
        let account = state
            .artifacts
            .app_data_dir
            .join("official-clients/google-personal");
        fs::create_dir_all(&account).unwrap();
        let snapshot = account.join("connected-models.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&snapshot).unwrap();
        fs::write(
            snapshot,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini Hydrogen"}]"#,
        )
        .unwrap();
        choose_profile("google-antigravity/gemini-4-hydrogen");
        let (status, readiness_note) = note(&state, &loupist_id);
        assert_ne!(readiness_note, serde_json::json!("isolation_unsupported"));
        assert_ne!(status, serde_json::json!("model_unavailable"));
        choose_profile("xai/grok-4.3");
        assert_eq!(
            note(&state, &loupist_id),
            json("model_unavailable", "model_unavailable")
        );
    }

    #[tokio::test]
    async fn removing_a_reconnecting_plan_grant_keeps_recommended_on_its_billing_policy() {
        use crate::providers::status::{record, CredentialKind, Trigger};
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        let auth_path = state.pi_agent_data_dir().unwrap().join("auth.json");
        let mut auth: serde_json::Value =
            serde_json::from_slice(&fs::read(&auth_path).unwrap()).unwrap();
        auth["openai"] = serde_json::json!({"type": "oauth", "access": "fixture", "refresh": "fixture", "expires": 1_900_000_000_000_u64});
        fs::write(&auth_path, serde_json::to_vec(&auth).unwrap()).unwrap();
        record(&state, "openai", Trigger::Connected(CredentialKind::Plan)).unwrap();
        record(
            &state,
            "anthropic",
            Trigger::Connected(CredentialKind::ApiKey),
        )
        .unwrap();
        let resolve = || WorldModels::load(&state).unwrap().resolve_recommended(None);
        assert_eq!(resolve().model.unwrap().provider, "openai");
        record(
            &state,
            "openai",
            Trigger::Failure(crate::domain::ChatFailureKind::NeedsReconnect),
        )
        .unwrap();
        assert_eq!(resolve().model.unwrap().provider, "openai");
        sign_in(&state, &["anthropic"]);
        let held = resolve();
        assert_eq!(held.primary_provider.as_deref(), Some("openai"));
        assert!(held.model.is_none());

        set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec!["anthropic".into()]),
            },
        )
        .unwrap();
        let fallback = resolve();
        assert_eq!(fallback.model.unwrap().provider, "anthropic");
        assert_eq!(fallback.fallback_from_provider.as_deref(), Some("openai"));
        state.graph.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn editing_fallbacks_preserves_a_retired_pin_and_switching_models_resets_effort() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        connect_fixture(&state);
        crate::scoped_config::write_world_config(&state.artifacts.app_data_dir, |config| {
            config.model_profile_id = Some("openai/retired".into());
            config.thinking_level = Some("high".into());
            config
                .run_options
                .insert("old-control".into(), "fast".into());
        })
        .unwrap();

        let patch =
            |json| set_world_defaults(&state, serde_json::from_value(json).unwrap()).unwrap();
        let edited = patch(serde_json::json!({"fallbackProviders": ["anthropic"]}));
        assert_eq!(edited.primary_provider.as_deref(), Some("openai"));
        assert_eq!(edited.model_profile_id.as_deref(), Some("openai/retired"));
        assert_eq!(edited.run_options["old-control"], "fast");
        assert_eq!(edited.thinking_level.as_deref(), Some("high"));
        assert_eq!(
            edited.resolved.unwrap().model_profile_id,
            "anthropic/claude-haiku-4-5"
        );

        let changed = patch(serde_json::json!({"modelProfileId": "openai/gpt-6-luna"}));
        assert_eq!(changed.fallback_providers, vec!["anthropic"]);
        assert_eq!(changed.thinking_level, None);
        assert!(changed.run_options.is_empty());
        state.graph.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn global_world_defaults_fast_model_health_and_batch_visibility() {
        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::for_folder_test(root.path().join("app"));
        let pi_path = root.path().to_path_buf();
        std::sync::Arc::make_mut(&mut state.artifacts).pi = Some(crate::app::PiArtifacts {
            executable: pi_path.clone(),
            runtime_dir: pi_path.clone(),
            extension: pi_path.clone(),
            provider_extension: pi_path.clone(),
            system_prompt: pi_path,
            provider: String::new(),
            model: String::new(),
            thinking_level: String::new(),
            run_options: BTreeMap::new(),
            provider_credential: None,
        });
        connect_fixture(&state);
        offer(
            &state,
            &[
                ("openai", "gpt-6-luna"),
                ("openai", "gpt-5.4-mini"),
                ("anthropic", "claude-haiku-4-5"),
            ],
        );
        let rec = create(&state, root.path(), "rec").await;
        let chosen = create(&state, root.path(), "chosen").await;
        save(&state, &chosen, |public| {
            choose(public, "anthropic/claude-haiku-4-5", "low");
        });

        let saved = set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: Some("openai/gpt-5.4-mini".into()),
                thinking_level: Some("medium".into()),
                run_options: Some(BTreeMap::new()),
                fallback_providers: Some(vec!["anthropic".into()]),
            },
        )
        .unwrap();
        assert_eq!(
            saved.model_profile_id.as_deref(),
            Some("openai/gpt-5.4-mini")
        );
        assert_eq!(saved.fallback_providers, vec!["anthropic"]);
        assert_eq!(
            world_model(&state, &rec),
            (Recommended, Some("openai/gpt-5.4-mini".into()))
        );
        assert_eq!(
            world_model(&state, &chosen),
            (Chosen, Some("anthropic/claude-haiku-4-5".into()))
        );
        assert_eq!(
            world_defaults_view(&state)
                .unwrap()
                .resolved
                .unwrap()
                .model_profile_id,
            "openai/gpt-5.4-mini"
        );

        // Configure fast_model on anthropic and fail anthropic -> main readiness stays "ready"
        // while fast_model_status reports falling_back_to_main.
        save(&state, &rec, |public| {
            public.fast_model = Some("anthropic/claude-haiku-4-5".into());
        });
        crate::providers::status::record(
            &state,
            "anthropic",
            crate::providers::status::Trigger::Failure(
                crate::domain::ChatFailureKind::NeedsReconnect,
            ),
        )
        .unwrap();
        let view =
            super::super::graph_settings_view(&state, &rec, &settings(&state, &rec)).unwrap();
        assert_eq!(view.readiness.status, "ready");
        assert_eq!(
            view.readiness.fast_model_status.as_deref(),
            Some("falling_back_to_main")
        );
        assert!(view.readiness.fast_model_note.is_some());

        // Batch hide/show all models of a provider in one call.
        state
            .set_models_visible(
                &["openai/gpt-6-luna".into(), "openai/gpt-5.4-mini".into()],
                false,
            )
            .unwrap();
        let hidden = state.model_catalog_view().unwrap().hidden_model_profile_ids;
        assert!(hidden.contains(&"openai/gpt-6-luna".to_string()));
        assert!(hidden.contains(&"openai/gpt-5.4-mini".to_string()));
        state.graph.shutdown().await.unwrap();
    }

    fn write_google_antigravity_models(state: &AppState, json: &str) -> std::path::PathBuf {
        let account = state
            .artifacts
            .app_data_dir
            .join("official-clients/google-personal");
        fs::create_dir_all(&account).unwrap();
        let snapshot = account.join("connected-models.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&snapshot).unwrap();
        fs::write(&snapshot, json).unwrap();
        snapshot
    }

    #[tokio::test]
    async fn set_world_defaults_accepts_google_antigravity_model_and_rejects_unknown_google_profile(
    ) {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let profile = "google-antigravity/gemini-4-hydrogen";
        write_google_antigravity_models(
            &state,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen","thinking_level_map":{"low":"low","medium":"medium","high":"high"}}]"#,
        );
        let rec = create(&state, root.path(), "rec").await;

        let saved = set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: Some(profile.into()),
                thinking_level: Some("low".into()),
                run_options: Some(BTreeMap::new()),
                fallback_providers: None,
            },
        )
        .unwrap();
        assert_eq!(saved.model_profile_id.as_deref(), Some(profile));
        assert_eq!(
            saved.primary_provider.as_deref(),
            Some("google-antigravity")
        );
        assert_eq!(
            saved.resolved.as_ref().map(|m| m.model_profile_id.as_str()),
            Some(profile)
        );
        assert_eq!(
            world_defaults_view(&state)
                .unwrap()
                .resolved
                .unwrap()
                .model_profile_id,
            profile
        );
        assert_eq!(
            world_model(&state, &rec),
            (Recommended, Some(profile.into()))
        );

        let unknown = set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: Some("google-antigravity/unknown".into()),
                thinking_level: None,
                run_options: None,
                fallback_providers: None,
            },
        )
        .unwrap_err();
        assert_eq!(unknown.code, "not_found");
        state.graph.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn invalidating_reconnecting_google_antigravity_keeps_recommended_on_its_billing_policy()
    {
        use crate::providers::{
            catalog::CredentialSource,
            status::{record, CredentialKind, ProviderState, Trigger},
        };
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        let snapshot = write_google_antigravity_models(
            &state,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen","thinking_level_map":{"low":"low","medium":"medium","high":"high"}}]"#,
        );
        sign_in(&state, &["anthropic"]);
        offer(&state, &[("anthropic", "claude-haiku-4-5")]);

        // Connect Google Antigravity first (included plan -> Chat Auto anchor),
        // then Anthropic second (metered API key, not in fallback_providers).
        record(&state, google, Trigger::Connected(CredentialKind::Plan)).unwrap();
        state
            .store
            .provider_status_transition(google, |row| {
                row.map(|mut r| {
                    r.connected_at_ms = Some(1_000);
                    r
                })
            })
            .unwrap();
        record(
            &state,
            "anthropic",
            Trigger::Connected(CredentialKind::ApiKey),
        )
        .unwrap();
        state
            .store
            .provider_status_transition("anthropic", |row| {
                row.map(|mut r| {
                    r.connected_at_ms = Some(2_000);
                    r
                })
            })
            .unwrap();

        let rec = create(&state, root.path(), "rec").await;
        let resolve = || WorldModels::load(&state).unwrap().resolve_recommended(None);
        assert_eq!(resolve().model.unwrap().provider, google);
        assert_eq!(
            world_model(&state, &rec),
            (
                Recommended,
                Some("google-antigravity/gemini-4-hydrogen".into())
            )
        );

        record(
            &state,
            google,
            Trigger::Failure(crate::domain::ChatFailureKind::NeedsReconnect),
        )
        .unwrap();
        assert_eq!(resolve().model.unwrap().provider, google);
        assert_eq!(resolve().fallback_from_provider, None);

        // Simulate `google::connect` calling `invalidate_models` before login finishes,
        // followed by cancel/failure and `update_google_world_models`.
        fs::remove_file(&snapshot).unwrap();
        follow_recommended_world_models(&state).unwrap();

        let held = resolve();
        assert_eq!(held.primary_provider.as_deref(), Some(google));
        assert!(held.model.is_none());
        assert!(held.fallback_from_provider.is_none());
        assert_eq!(world_model(&state, &rec), (Recommended, None));

        // Settings recovery card and Needs-you Reconnect target stay present with Plan identity.
        let catalog = state.model_catalog_view().unwrap();
        let card = catalog
            .providers
            .iter()
            .find(|option| option.id == google)
            .expect("Google Antigravity card must remain present during NeedsReconnect");
        assert_eq!(card.label, "Google Antigravity");
        assert_eq!(card.credential_source, CredentialSource::Missing);
        assert_eq!(card.status.state, ProviderState::NeedsReconnect);
        assert_eq!(card.status.credential_kind, CredentialKind::Plan);
        assert_eq!(card.status.connected_at_ms, Some(1_000));

        // Explicit opt-in fallback enables metered Anthropic with human label.
        set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec!["anthropic".into()]),
            },
        )
        .unwrap();
        let fallback = resolve();
        assert_eq!(fallback.model.unwrap().provider, "anthropic");
        assert_eq!(fallback.fallback_from_provider.as_deref(), Some(google));
        assert_eq!(
            fallback.fallback_from_label.as_deref(),
            Some("Google Antigravity")
        );
        let catalog_with_fallback = state.model_catalog_view().unwrap();
        let anthropic = catalog_with_fallback
            .providers
            .iter()
            .find(|option| option.id == "anthropic")
            .unwrap();
        assert_eq!(
            anthropic.world_fallback_for.as_deref(),
            Some("Google Antigravity")
        );

        // Explicit Chat default on Google Antigravity also holds without fallback even if
        // Anthropic was connected earlier.
        set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec![]),
            },
        )
        .unwrap();
        state
            .store
            .provider_status_transition("anthropic", |row| {
                row.map(|mut r| {
                    r.connected_at_ms = Some(500);
                    r
                })
            })
            .unwrap();
        set_chat_default(&state, None, "google-antigravity/gemini-4-hydrogen");
        let explicit_held = resolve();
        assert_eq!(explicit_held.primary_provider.as_deref(), Some(google));
        assert!(explicit_held.model.is_none());

        // Explicitly disconnecting Google Antigravity releases the hold onto Anthropic.
        crate::commands::provider_runtimes::google::forget(&state).unwrap();
        let after_disconnect = resolve();
        assert_eq!(after_disconnect.model.unwrap().provider, "anthropic");
        state.graph.shutdown().await.unwrap();
    }

    async fn assert_invalidated_google_plan_holds_without_metered_fallback(
        plan_limit_notice: bool,
    ) {
        use crate::providers::{
            catalog::CredentialSource,
            status::{record, CredentialKind, ProviderState, Trigger},
        };
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        let snapshot = write_google_antigravity_models(
            &state,
            r#"[{"id":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen","thinking_level_map":{"low":"low","medium":"medium","high":"high"}}]"#,
        );
        sign_in(&state, &["anthropic"]);
        offer(&state, &[("anthropic", "claude-haiku-4-5")]);

        // Connect Google Antigravity first (included plan), then Anthropic via API key
        // (metered, outside fallback_providers).
        record(&state, google, Trigger::Connected(CredentialKind::Plan)).unwrap();
        state
            .store
            .provider_status_transition(google, |row| {
                row.map(|mut r| {
                    r.connected_at_ms = Some(1_000);
                    r
                })
            })
            .unwrap();
        record(
            &state,
            "anthropic",
            Trigger::Connected(CredentialKind::ApiKey),
        )
        .unwrap();
        state
            .store
            .provider_status_transition("anthropic", |row| {
                row.map(|mut r| {
                    r.connected_at_ms = Some(2_000);
                    r
                })
            })
            .unwrap();

        let rec = create(&state, root.path(), "rec").await;
        let resolve = || WorldModels::load(&state).unwrap().resolve_recommended(None);
        assert_eq!(resolve().model.unwrap().provider, google);
        assert_eq!(
            world_model(&state, &rec),
            (
                Recommended,
                Some("google-antigravity/gemini-4-hydrogen".into())
            )
        );

        if plan_limit_notice {
            record(
                &state,
                google,
                Trigger::Failure(crate::domain::ChatFailureKind::PlanLimit),
            )
            .unwrap();
            assert_eq!(resolve().model.unwrap().provider, google);
            assert_eq!(resolve().fallback_from_provider, None);
        }

        // Invalidate connected-models.json while stored state is still Connected
        // (healthy or PlanLimit), then update Recommended World models as on
        // cancelled/failed replacement sign-in.
        fs::remove_file(&snapshot).unwrap();
        follow_recommended_world_models(&state).unwrap();

        let held = resolve();
        assert_eq!(held.primary_provider.as_deref(), Some(google));
        assert!(held.model.is_none());
        assert!(held.fallback_from_provider.is_none());
        assert_eq!(world_model(&state, &rec), (Recommended, None));
        let persisted = settings(&state, &rec);
        assert_eq!(persisted.helper_provider, None);
        assert_eq!(persisted.helper_model_profile_id, None);

        // Settings recovery card remains visible with NeedsReconnect + Plan identity.
        let catalog = state.model_catalog_view().unwrap();
        let card = catalog
            .providers
            .iter()
            .find(|option| option.id == google)
            .expect("Google Antigravity card must stay present after snapshot invalidation");
        assert_eq!(card.label, "Google Antigravity");
        assert_eq!(card.credential_source, CredentialSource::Missing);
        assert_eq!(card.status.state, ProviderState::NeedsReconnect);
        assert_eq!(card.status.credential_kind, CredentialKind::Plan);
        assert_eq!(card.status.connected_at_ms, Some(1_000));
        assert_eq!(card.status.last_limit_at_ms.is_some(), plan_limit_notice);

        // Opt-in fallback explicitly enables metered Anthropic with human label.
        set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec!["anthropic".into()]),
            },
        )
        .unwrap();
        let fallback = resolve();
        assert_eq!(fallback.model.unwrap().provider, "anthropic");
        assert_eq!(fallback.fallback_from_provider.as_deref(), Some(google));
        assert_eq!(
            fallback.fallback_from_label.as_deref(),
            Some("Google Antigravity")
        );

        // Removing opt-in fallback restores the hold; explicit forget releases it.
        set_world_defaults(
            &state,
            GlobalWorldDefaultsSetRequest {
                model_profile_id: None,
                thinking_level: None,
                run_options: None,
                fallback_providers: Some(vec![]),
            },
        )
        .unwrap();
        let held_again = resolve();
        assert_eq!(held_again.primary_provider.as_deref(), Some(google));
        assert!(held_again.model.is_none());

        crate::commands::provider_runtimes::google::forget(&state).unwrap();
        let after_disconnect = resolve();
        assert_eq!(after_disconnect.model.unwrap().provider, "anthropic");
        state.graph.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn cancelled_connected_google_reconnect_keeps_recommended_on_billing_policy() {
        assert_invalidated_google_plan_holds_without_metered_fallback(false).await;
    }

    #[tokio::test]
    async fn cancelled_plan_limit_google_reconnect_keeps_recommended_on_billing_policy() {
        assert_invalidated_google_plan_holds_without_metered_fallback(true).await;
    }
}
