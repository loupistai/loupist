//! Auto: the Chat model Rust picks when nothing is chosen (providers spec §3.3).
//! Reviewed choices come from `chat-model-defaults.json`; Auto never fails
//! while any eligible model is connected, and never moves to another paid account
//! because one hit its limit (the order ignores notices).
use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
};

use serde::Deserialize;

use crate::providers::{
    catalog::{
        known_provider, ConfiguredModel, ConfiguredModelView, CredentialSource, ModelCatalog,
        ModelCatalogView,
    },
    status::ProviderStatusRow,
};

/// Research needs a model that can read at least this many tokens at once.
pub const MIN_RESEARCH_CONTEXT: u64 = 20_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChatModelDefaults {
    providers: Vec<ProviderDefault>,
    family_tiers: FamilyTiers,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProviderDefault {
    provider: String,
    models: Vec<ModelDefault>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelDefault {
    id: String,
    thinking_level: String,
}

/// Declared tiers for model families (`family_tiers` in
/// `chat-model-defaults.json`): 3 for a provider's largest family, 1 for its
/// small, fast one. Among one provider's models of the same version the higher
/// tier lists first, so it is also what Auto's fallback reaches first.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FamilyTiers {
    /// The tier of a model that names no declared family.
    unknown: u8,
    families: BTreeMap<String, u8>,
}

impl FamilyTiers {
    /// The highest tier declared for a whole word of the model's name or ID
    /// (`gpt-5.6 Sol` and `gpt-5.6-sol` name `sol`; `gemini` is not `mini`).
    pub(crate) fn tier(&self, name: &str, model: &str) -> u8 {
        let (name, model) = (name.to_ascii_lowercase(), model.to_ascii_lowercase());
        name.split(|character: char| !character.is_ascii_alphanumeric())
            .chain(model.split(|character: char| !character.is_ascii_alphanumeric()))
            .filter_map(|word| self.families.get(word))
            .max()
            .copied()
            .unwrap_or(self.unknown)
    }
}

static DEFAULTS: LazyLock<ChatModelDefaults> = LazyLock::new(|| {
    let defaults: ChatModelDefaults =
        serde_json::from_str(include_str!("../../../chat-model-defaults.json"))
            .expect("bundled Chat model defaults");
    for group in &defaults.providers {
        assert!(!group.models.is_empty(), "Chat defaults need a model");
        for model in &group.models {
            assert!(
                crate::providers::catalog::PI_THINKING_LEVELS
                    .contains(&model.thinking_level.as_str()),
                "Chat default thinking level is invalid"
            );
        }
    }
    assert!(
        defaults.family_tiers.families.keys().all(|family| {
            !family.is_empty()
                && family
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        }),
        "a model family is one lowercase word"
    );
    defaults
});

/// The bundled family tiers that order each provider's models in the catalog.
pub(crate) fn family_tiers() -> &'static FamilyTiers {
    &DEFAULTS.family_tiers
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutoChoice {
    pub model: ConfiguredModel,
    pub thinking_level: String,
    pub run_options: BTreeMap<String, String>,
}

fn default_level(levels: &[String], preferred: Option<&str>) -> Option<String> {
    preferred
        .filter(|level| levels.iter().any(|candidate| candidate == level))
        .or_else(|| {
            levels
                .iter()
                .any(|level| level == "medium")
                .then_some("medium")
        })
        .or_else(|| levels.first().map(String::as_str))
        .map(str::to_owned)
}

/// Resolves Auto on one catalog snapshot. `statuses` supplies each provider's
/// connected date: the provider the user connected first (onboarding) leads.
pub fn resolve(
    view: &ModelCatalogView,
    catalog: &ModelCatalog,
    statuses: &BTreeMap<String, ProviderStatusRow>,
) -> Option<AutoChoice> {
    match resolve_ranked(view, catalog, statuses, false) {
        Some(RankedAnchor::Choice(choice)) => Some(*choice),
        _ => None,
    }
}

/// Preserve the Chat provider's place when ranking World primaries. Only the
/// World resolver decides whether to dispatch on that account or a fallback.
pub(crate) fn world_anchor(
    view: &ModelCatalogView,
    catalog: &ModelCatalog,
    statuses: &BTreeMap<String, ProviderStatusRow>,
) -> Option<String> {
    resolve_ranked(view, catalog, statuses, true).map(|anchor| match anchor {
        RankedAnchor::Choice(choice) => choice.model.provider,
        RankedAnchor::ReconnectingProvider(provider) => provider,
    })
}

enum RankedAnchor {
    Choice(Box<AutoChoice>),
    ReconnectingProvider(String),
}

fn resolve_ranked(
    view: &ModelCatalogView,
    catalog: &ModelCatalog,
    statuses: &BTreeMap<String, ProviderStatusRow>,
    world_anchor: bool,
) -> Option<RankedAnchor> {
    let available = |provider: &str, source| {
        source != CredentialSource::Missing
            || (world_anchor
                && statuses
                    .get(provider)
                    .is_some_and(ProviderStatusRow::reconnecting_plan))
    };
    let hidden = view
        .hidden_model_profile_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    let usable = |model: &&ConfiguredModelView| {
        available(&model.provider, model.credential_source)
            && !hidden.contains(model.id.as_str())
            && ![model.model.as_str(), model.name.as_str()]
                .into_iter()
                .flat_map(|value| value.split(|character: char| !character.is_ascii_alphanumeric()))
                .any(|word| word.eq_ignore_ascii_case("astra"))
    };
    let mut order = view
        .providers
        .iter()
        .filter(|provider| available(provider.id, provider.credential_source))
        .map(|provider| provider.id.to_owned())
        .chain(
            view.custom_providers
                .iter()
                .filter(|provider| provider.credential_source != CredentialSource::Missing)
                .map(|provider| provider.id.clone()),
        )
        .collect::<Vec<_>>();
    if world_anchor {
        for (provider, row) in statuses {
            if row.reconnecting_plan()
                && known_provider(provider)
                && !order.iter().any(|existing| existing == provider)
            {
                order.push(provider.clone());
            }
        }
    }
    // A sign-in that needs reconnecting answers only when no other account can.
    let needs_reconnect = |provider: &str| {
        !world_anchor
            && statuses.get(provider).is_some_and(|row| {
                row.state == crate::providers::status::ProviderState::NeedsReconnect
            })
    };
    // Stable sort: providers without a stored date keep catalog order after dated ones.
    order.sort_by_key(|provider| {
        (
            needs_reconnect(provider),
            statuses
                .get(provider)
                .and_then(|row| row.connected_at_ms)
                .unwrap_or(i64::MAX),
        )
    });
    let choose = |model: &ConfiguredModelView, preferred: Option<&str>| {
        let configured = catalog.resolve(&model.id).ok()?;
        let thinking_level = default_level(&configured.thinking_levels, preferred)?;
        let run_options = configured.default_run_options();
        Some(AutoChoice {
            model: configured,
            thinking_level,
            run_options,
        })
    };
    for provider in &order {
        let models = view
            .models
            .iter()
            .filter(usable)
            .filter(|model| &model.provider == provider)
            .collect::<Vec<_>>();
        if let Some(policy) = DEFAULTS
            .providers
            .iter()
            .find(|group| &group.provider == provider)
        {
            for entry in &policy.models {
                if let Some(model) = models.iter().find(|model| model.model == entry.id) {
                    if let Some(choice) = choose(model, Some(&entry.thinking_level)) {
                        return Some(RankedAnchor::Choice(Box::new(choice)));
                    }
                }
            }
        }
        // Catalog views list each provider's newest models first.
        if let Some(choice) = models
            .iter()
            .filter(|model| model.reasoning && model.context_window >= MIN_RESEARCH_CONTEXT)
            .find_map(|model| choose(model, None))
        {
            return Some(RankedAnchor::Choice(Box::new(choice)));
        }
        // Personal-client reconnects invalidate their local model snapshot before
        // login completes. Keep a reconnecting plan at its ranked position so
        // World stays on its billing policy instead of failing over unconsented.
        if world_anchor
            && statuses
                .get(provider)
                .is_some_and(ProviderStatusRow::reconnecting_plan)
            && !view.models.iter().any(|model| &model.provider == provider)
        {
            return Some(RankedAnchor::ReconnectingProvider(provider.clone()));
        }
    }
    let mut rest = view.models.iter().filter(usable).collect::<Vec<_>>();
    rest.sort_by_key(|model| needs_reconnect(&model.provider));
    rest.into_iter()
        .find_map(|model| choose(model, None))
        .map(|choice| RankedAnchor::Choice(Box::new(choice)))
}

/// The same model default is used on every chat surface.
pub(crate) fn model_level(model: &ConfiguredModel) -> String {
    let entry = DEFAULTS
        .providers
        .iter()
        .find(|group| group.provider == model.provider)
        .and_then(|group| group.models.iter().find(|entry| entry.id == model.model));
    let preferred = entry.map(|entry| entry.thinking_level.as_str());
    default_level(&model.thinking_levels, preferred).unwrap_or_default()
}

pub(crate) fn research_level(
    state: &crate::app::AppState,
    loupist_id: &str,
    profile_id: &str,
) -> Result<String, crate::app::CommandError> {
    let defaults = crate::commands::loupist_configuration(state, loupist_id)?.chat;
    let model = admit(state, profile_id, "", &BTreeMap::new())?.model;
    Ok(defaults
        .thinking_level
        .filter(|level| model.thinking_levels.contains(level))
        .unwrap_or_else(|| model_level(&model)))
}

/// The execution choice at admission: an explicit model that is still offered,
/// otherwise Auto. Auto keeps the Chat defaults' thinking level and run options
/// when the resolved model supports them, and otherwise uses the policy's and
/// the model's own defaults.
pub fn admit(
    state: &crate::app::AppState,
    model_profile_id: &str,
    thinking_level: &str,
    run_options: &BTreeMap<String, String>,
) -> Result<AutoChoice, crate::app::CommandError> {
    let catalog = state.full_model_catalog()?;
    if let Some(choice) = explicit_choice(&catalog, model_profile_id, thinking_level, run_options) {
        return Ok(choice);
    }
    let snapshot = state.selection_catalog_for(catalog)?;
    let choice = snapshot.default.ok_or_else(|| {
        crate::app::CommandError::new(
            crate::app::CommandErrorCode::ProviderUnavailable,
            "Connect an AI account in Settings › AI accounts before chatting.",
        )
    })?;
    remember(state, &choice);
    Ok(default_controls(
        choice,
        model_profile_id,
        thinking_level,
        run_options,
    ))
}

/// A stored choice (a Chat default, a scheduled task's model) as it runs now.
/// A listed model that cannot run, because its account signed out or
/// disconnected or the user hid it, gives way to Auto with the controls Auto
/// declares, as a model that left the catalog does at admission. None keeps
/// the stored choice: it can run, it is Auto already, or nothing can run. The
/// stored choice is never rewritten, so it applies again once it can run.
pub fn stored_fallback(
    state: &crate::app::AppState,
    model_profile_id: &str,
    thinking_level: &str,
    run_options: &BTreeMap<String, String>,
) -> Option<AutoChoice> {
    if uses_default(model_profile_id) {
        return None;
    }
    let admitted = state
        .selection_catalog()
        .ok()?
        .admit(model_profile_id, thinking_level, run_options)
        .ok()?;
    admitted.stored_unavailable?;
    remember(state, &admitted.choice);
    Some(admitted.choice)
}

pub(super) fn explicit_choice(
    catalog: &ModelCatalog,
    id: &str,
    level: &str,
    options: &BTreeMap<String, String>,
) -> Option<AutoChoice> {
    let model = offered(catalog, id, &known_provider)?;
    let thinking_level = if level.is_empty() {
        model_level(&model)
    } else {
        level.to_owned()
    };
    // A saved model preference need not name controls that use their defaults.
    // Keep supplied choices intact so execution can still reject invalid values.
    let mut run_options = model.default_run_options();
    run_options.extend(options.clone());
    Some(AutoChoice {
        model,
        thinking_level,
        run_options,
    })
}

pub(crate) fn uses_default(id: &str) -> bool {
    id.is_empty() || id == "auto"
}

pub(super) fn default_controls(
    choice: AutoChoice,
    id: &str,
    level: &str,
    options: &BTreeMap<String, String>,
) -> AutoChoice {
    if uses_default(id) {
        with_requested_controls(choice, level, options)
    } else {
        choice
    }
}

/// An explicit choice that may still run: in the catalog and on a provider
/// this build offers. Anything else is gone and falls back to Auto.
fn offered(
    catalog: &ModelCatalog,
    model_profile_id: &str,
    known: &dyn Fn(&str) -> bool,
) -> Option<ConfiguredModel> {
    if uses_default(model_profile_id) {
        return None;
    }
    catalog
        .resolve(model_profile_id)
        .ok()
        .filter(|model| known(&model.provider))
}

/// Applies the Chat defaults' controls to an Auto choice only where the
/// resolved model supports them exactly.
fn with_requested_controls(
    mut choice: AutoChoice,
    thinking_level: &str,
    run_options: &BTreeMap<String, String>,
) -> AutoChoice {
    if choice
        .model
        .thinking_levels
        .iter()
        .any(|level| level == thinking_level)
    {
        choice.thinking_level = thinking_level.to_owned();
    }
    if !run_options.is_empty() && choice.model.validate_run_options(run_options).is_ok() {
        choice.run_options = run_options.clone();
    }
    choice
}

/// Preserve the provider's most recent admission. Scoped configuration reads
/// own default-change notices, including switches to a different account.
fn remember(state: &crate::app::AppState, choice: &AutoChoice) {
    let provider = choice.model.provider.as_str();
    let fresh = crate::providers::status::ProviderStatusRow::fresh(
        provider,
        crate::providers::status::live_credential_kind(state, provider),
        crate::commands::now_ms(),
    );
    // Only Auto's column changes, in one transaction: a plan-limit notice
    // recorded meanwhile stays.
    let _ = state.store.provider_status_remember_auto(
        &crate::store::provider_status::ProviderStatusRecord::from(&fresh),
        &choice.model.id,
    );
}

fn set_notice(state: &crate::app::AppState, kind: &str, model: &str) {
    let _ = state
        .store
        .model_notice_set(&crate::store::provider_status::ModelNoticeRecord {
            id: uuid::Uuid::new_v4().to_string(),
            kind: kind.into(),
            model: model.chars().take(80).collect(),
            created_at_ms: crate::commands::now_ms(),
        });
}

/// Models a provider no longer offers: when one was the explicit Chat default,
/// Chat uses Auto from now on and the composer says so once.
pub fn note_removed_default(state: &crate::app::AppState, removed: &[ConfiguredModel]) {
    if removed.is_empty() {
        return;
    }
    let Some(default) = crate::scoped_config::resolve(&state.artifacts.app_data_dir, None)
        .ok()
        .and_then(|config| config.chat.model_profile_id)
    else {
        return;
    };
    if let Some(model) = removed.iter().find(|model| model.id == default) {
        set_notice(state, "removed", &model.name);
    }
}

/// A 404 `model_not_found`: nothing was processed, so the model leaves the
/// catalog now and the one retry resolves Auto without it.
pub fn prune_gone(state: &crate::app::AppState, model_profile_id: &str) {
    let Ok(catalog) = state.model_catalog() else {
        return;
    };
    let Ok(gone) = catalog.resolve(model_profile_id) else {
        return;
    };
    // Rust remembers it, so the next model refresh does not bring it back.
    if state
        .store
        .gone_model_add(&gone.provider, &gone.id, crate::commands::now_ms())
        .is_err()
    {
        eprintln!("Loupist could not remember a model its provider no longer offers");
    }
    let remaining = catalog
        .models
        .into_iter()
        .filter(|model| model.provider == gone.provider && model.id != gone.id)
        .collect();
    if state
        .replace_provider_models(&gone.provider, remaining)
        .is_err()
    {
        eprintln!("Loupist could not remove a model its provider no longer offers");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::{
        catalog::{catalog_view, ModelVisibility},
        status::{transition, CredentialKind, Trigger},
    };

    fn model(provider: &str, id: &str, reasoning: bool, context: u64) -> ConfiguredModel {
        ConfiguredModel {
            id: format!("{provider}/{id}"),
            name: id.into(),
            provider: provider.into(),
            model: id.into(),
            input: vec!["text".into()],
            reasoning,
            context_window: context,
            max_tokens: 16_000,
            thinking_levels: vec!["off".into(), "low".into(), "medium".into(), "high".into()],
            thinking_level_map: BTreeMap::new(),
            run_controls: vec![],
        }
    }

    fn connected_view(
        directory: &std::path::Path,
        providers: &[(&str, &str)],
        models: Vec<ConfiguredModel>,
        hidden: &[&str],
    ) -> (ModelCatalogView, ModelCatalog) {
        let auth = providers
            .iter()
            .map(|(provider, kind)| {
                let entry = if *kind == "oauth" {
                    serde_json::json!({"type": "oauth", "access": "a", "refresh": "r", "expires": 1_900_000_000_000_u64})
                } else {
                    serde_json::json!({"type": "api_key", "key": "k"})
                };
                ((*provider).to_owned(), entry)
            })
            .collect::<serde_json::Map<_, _>>();
        let path = directory.join("auth.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&path).unwrap();
        std::fs::write(&path, serde_json::to_vec(&auth).unwrap()).unwrap();
        let catalog = ModelCatalog { models };
        let view = catalog_view(
            &catalog,
            directory,
            &ModelVisibility {
                hidden_model_profile_ids: hidden.iter().map(|id| (*id).to_owned()).collect(),
            },
        )
        .unwrap();
        (view, catalog)
    }

    fn dated(provider: &str, at: i64) -> (String, ProviderStatusRow) {
        (
            provider.to_owned(),
            transition(None, provider, Trigger::Connected(CredentialKind::Plan), at).unwrap(),
        )
    }

    #[test]
    fn admission_uses_model_default_and_preserves_explicit_level() {
        let temporary = tempfile::tempdir().unwrap();
        let state = crate::app::AppState::for_test(temporary.path().join("app"));
        assert_eq!(
            admit(&state, "fixture", "", &BTreeMap::new())
                .unwrap()
                .thinking_level,
            "medium"
        );
        assert_eq!(
            admit(&state, "fixture", "high", &BTreeMap::new())
                .unwrap()
                .thinking_level,
            "high"
        );
    }

    #[test]
    fn policy_choice_of_the_first_connected_provider_wins() {
        let directory = tempfile::tempdir().unwrap();
        let (view, catalog) = connected_view(
            directory.path(),
            &[("openai", "oauth"), ("anthropic", "api_key")],
            vec![
                model("openai", "gpt-5.6-sol", true, 272_000),
                model("openai", "gpt-6.1-sol", true, 272_000),
                model("anthropic", "claude-sonnet-5-5", true, 1_000_000),
            ],
            &[],
        );
        // Anthropic was connected first (onboarding), so it leads despite catalog order.
        let statuses = [dated("anthropic", 1), dated("openai", 2)]
            .into_iter()
            .collect();
        let choice = resolve(&view, &catalog, &statuses).unwrap();
        assert_eq!(choice.model.id, "anthropic/claude-sonnet-5-5");
        assert_eq!(choice.thinking_level, "medium");
        // Without dates the catalog order applies and the policy's first present entry wins.
        let choice = resolve(&view, &catalog, &BTreeMap::new()).unwrap();
        assert_eq!(choice.model.id, "openai/gpt-6.1-sol");
    }

    #[test]
    fn falls_back_to_a_long_context_reasoning_model_then_any_connected_model() {
        let directory = tempfile::tempdir().unwrap();
        let (view, catalog) = connected_view(
            directory.path(),
            &[("groq", "api_key")],
            vec![
                model("groq", "tiny", true, 8_000),
                model("groq", "plain", false, 128_000),
                model("groq", "reasoner", true, 128_000),
            ],
            &[],
        );
        assert_eq!(
            resolve(&view, &catalog, &BTreeMap::new()).unwrap().model.id,
            "groq/reasoner"
        );
        let (view, catalog) = connected_view(
            directory.path(),
            &[("groq", "api_key")],
            vec![
                model("groq", "tiny", true, 8_000),
                model("groq", "reasoner", true, 128_000),
            ],
            &["groq/reasoner"],
        );
        // Auto never fails while any model is connected, even a short one.
        assert_eq!(
            resolve(&view, &catalog, &BTreeMap::new()).unwrap().model.id,
            "groq/tiny"
        );
    }

    #[test]
    fn auto_skips_astra_in_reviewed_choices_and_fallbacks() {
        let directory = tempfile::tempdir().unwrap();
        let (mut view, catalog) = connected_view(
            directory.path(),
            &[("openai", "oauth"), ("openrouter", "api_key")],
            vec![
                model("openai", "gpt-6.2-astra", true, 500_000),
                model("openai", "gpt-6.2-sol", true, 272_000),
                model("openai", "gpt-6-sol", true, 272_000),
                model("openai", "plain", false, 8_000),
                model("openrouter", "openai/gpt-6.2-astra", true, 500_000),
            ],
            &["openai/gpt-6.2-sol"],
        );
        for expected in ["openai/gpt-6-sol", "openai/plain"] {
            assert_eq!(
                resolve(&view, &catalog, &BTreeMap::new()).unwrap().model.id,
                expected
            );
            view.hidden_model_profile_ids.push(expected.into());
        }
        assert!(resolve(&view, &catalog, &BTreeMap::new()).is_none());
    }

    #[test]
    fn hidden_missing_and_disconnected_models_are_never_chosen() {
        let directory = tempfile::tempdir().unwrap();
        let (view, catalog) = connected_view(
            directory.path(),
            &[("openai", "oauth")],
            vec![
                model("openai", "gpt-6.1-sol", true, 272_000),
                model("anthropic", "claude-sonnet-5-5", true, 1_000_000),
            ],
            &["openai/gpt-6.1-sol"],
        );
        assert_eq!(resolve(&view, &catalog, &BTreeMap::new()), None);
    }

    fn signed_in_state(directory: &std::path::Path) -> crate::app::AppState {
        let state = crate::app::AppState::for_test(directory.join("app"));
        let agent_dir = state.pi_agent_data_dir().unwrap();
        std::fs::create_dir_all(&agent_dir).unwrap();
        let path = agent_dir.join("auth.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&path).unwrap();
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({"openai": {"type": "oauth", "access": "a", "refresh": "r", "expires": 1_900_000_000_000_u64}})).unwrap(),
        )
        .unwrap();
        state
            .replace_provider_models(
                "openai",
                vec![
                    model("openai", "gpt-6.1-sol", true, 272_000),
                    model("openai", "gpt-5.6-sol", true, 272_000),
                ],
            )
            .unwrap();
        state
    }

    #[test]
    fn catalog_exposes_the_concrete_default_before_admission() {
        let directory = tempfile::tempdir().unwrap();
        let state = signed_in_state(directory.path());
        let catalog = serde_json::to_value(state.model_catalog_view().unwrap()).unwrap();
        assert_eq!(
            catalog["default_selection"]["model"]["id"],
            "openai/gpt-6.1-sol"
        );
        assert_eq!(catalog["default_selection"]["is_default"], true);
    }

    #[test]
    fn config_exposes_explicit_choices_and_an_unavailable_reason() {
        let dir = tempfile::tempdir().unwrap();
        let state = signed_in_state(dir.path());
        let snapshot = state.selection_catalog().unwrap();
        let explicit = snapshot.selection("openai/gpt-5.6-sol", "high", &BTreeMap::new());
        let model = explicit.model.unwrap();
        assert_eq!(
            (
                model.provider.as_str(),
                model.model.as_str(),
                model.name.as_str()
            ),
            ("openai", "gpt-5.6-sol", "gpt-5.6-sol")
        );
        assert!(!explicit.is_default);
        assert_eq!(explicit.thinking_level.as_deref(), Some("high"));
        assert!(explicit.thinking_levels.contains(&"high".into()));
        assert_eq!(
            snapshot
                .selection("auto", "", &BTreeMap::new())
                .model
                .unwrap()
                .id,
            "openai/gpt-6.1-sol"
        );
        let empty = crate::app::AppState::for_test(dir.path().join("empty"));
        let result = empty
            .selection_catalog()
            .unwrap()
            .selection("", "", &BTreeMap::new());
        assert!(result.is_default && result.model.is_none());
        assert_eq!(
            result.unavailable_reason,
            Some(crate::providers::selection::ModelUnavailableReason::NoConnectedAccount)
        );
    }

    #[test]
    fn legacy_default_markers_in_settings_resolve_without_rewriting_the_file() {
        use crate::scoped_config::{read_scope, ConfigScope};
        let dir = tempfile::tempdir().unwrap();
        let state = signed_in_state(dir.path());
        let directory = &state.artifacts.app_data_dir;
        let file = directory.join("config.toml");
        for marker in ["", "auto"] {
            let contents = format!("[chat]\nmodel_profile_id = \"{marker}\"\n");
            std::fs::write(&file, &contents).unwrap();
            let raw = read_scope(directory, None, ConfigScope::Global).unwrap();
            let selection = crate::commands::configuration::present(&state, raw)
                .unwrap()
                .model_selection
                .unwrap();
            assert!(selection.is_default);
            assert_eq!(selection.model.unwrap().id, "openai/gpt-6.1-sol");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), contents);
        }
    }

    #[test]
    fn changed_default_is_scoped_acknowledgeable_and_leaves_settings_unset() {
        use crate::scoped_config::{read_scope, ConfigScope};
        let dir = tempfile::tempdir().unwrap();
        let state = signed_in_state(dir.path());
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let read = |id: &str| {
            let raw = read_scope(
                &state.artifacts.app_data_dir,
                Some(&project),
                ConfigScope::Project {
                    loupist_id: id.into(),
                },
            )
            .unwrap();
            crate::commands::configuration::present(&state, raw).unwrap()
        };
        assert!(read("one").default_model_change.is_none());
        assert!(read("two").default_model_change.is_none());
        state
            .replace_provider_models(
                "openai",
                vec![model("openai", "gpt-5.6-sol", true, 272_000)],
            )
            .unwrap();
        let changed = read("one");
        assert!(changed.effective.chat.model_profile_id.is_none());
        assert_eq!(
            changed.model_selection.unwrap().model.unwrap().id,
            "openai/gpt-5.6-sol"
        );
        let notice = changed.default_model_change.unwrap();
        assert_eq!(notice.previous.unwrap().id, "openai/gpt-6.1-sol");
        assert_eq!(notice.current.unwrap().id, "openai/gpt-5.6-sol");
        assert_eq!(read("one").default_model_change.unwrap().id, notice.id);
        state.store.model_notice_ack(&notice.id).unwrap();
        assert!(read("one").default_model_change.is_none());
        assert_ne!(read("two").default_model_change.unwrap().id, notice.id);

        state
            .replace_provider_models(
                "anthropic",
                vec![model("anthropic", "claude-sonnet-5-5", true, 128_000)],
            )
            .unwrap();
        std::fs::write(
            state.artifacts.app_data_dir.join("pi/auth.json"),
            br#"{"anthropic":{"type":"api_key","key":"fixture"}}"#,
        )
        .unwrap();
        let switched = read("one").default_model_change.unwrap();
        assert_eq!(switched.previous.unwrap().provider, "openai");
        assert_eq!(switched.current.unwrap().provider, "anthropic");
        state.store.model_notice_ack(&notice.id).unwrap();
        assert_eq!(read("one").default_model_change.unwrap().id, switched.id);
    }

    #[test]
    fn admission_resolves_auto_and_honors_an_offered_explicit_choice() {
        let directory = tempfile::tempdir().unwrap();
        let state = signed_in_state(directory.path());
        let auto = admit(&state, "", "", &BTreeMap::new()).unwrap();
        assert_eq!(auto.model.id, "openai/gpt-6.1-sol");
        assert_eq!(auto.thinking_level, "medium");
        // Chat defaults' controls apply to Auto where the resolved model supports them.
        let configured = admit(&state, "", "high", &BTreeMap::new()).unwrap();
        assert_eq!(configured.thinking_level, "high");
        let unsupported = admit(&state, "", "xhigh", &BTreeMap::new()).unwrap();
        assert_eq!(unsupported.thinking_level, "medium");
        let explicit = admit(&state, "openai/gpt-5.6-sol", "high", &BTreeMap::new()).unwrap();
        assert_eq!(
            (explicit.model.id.as_str(), explicit.thinking_level.as_str()),
            ("openai/gpt-5.6-sol", "high")
        );
        // No connected account: Auto explains instead of guessing.
        let empty = crate::app::AppState::for_test(directory.path().join("empty"));
        empty.replace_provider_models("openai", vec![]).unwrap();
        let error = admit(&empty, "", "", &BTreeMap::new()).unwrap_err();
        assert_eq!(error.code, "provider_unavailable");
        assert_eq!(
            error.message,
            "Connect an AI account in Settings › AI accounts before chatting."
        );
    }

    #[test]
    fn a_gone_model_is_pruned_and_the_retry_uses_the_remaining_default() {
        let directory = tempfile::tempdir().unwrap();
        let state = signed_in_state(directory.path());
        let first = admit(&state, "", "", &BTreeMap::new()).unwrap();
        assert_eq!(first.model.id, "openai/gpt-6.1-sol");
        assert!(state.model_catalog_view().unwrap().model_notice.is_none());
        // A 404 model_not_found on that model: nothing was processed; prune it.
        crate::providers::status::record_chat_outcome(
            &state,
            &crate::providers::catalog::ExecutionModelLock::from_model(
                &first.model,
                "medium",
                &BTreeMap::new(),
            ),
            Some(crate::domain::ChatFailureKind::ModelGone),
        );
        assert!(state
            .model_catalog()
            .unwrap()
            .resolve("openai/gpt-6.1-sol")
            .is_err());
        // The retry uses the surviving model. The project snapshot owns the notice.
        let retry = admit(&state, "", "", &BTreeMap::new()).unwrap();
        assert_eq!(retry.model.id, "openai/gpt-5.6-sol");
        assert!(state.model_catalog_view().unwrap().model_notice.is_none());
        // A saved explicit choice that left the catalog falls back to Auto at its next use.
        let fallback = admit(&state, "openai/gpt-6.1-sol", "high", &BTreeMap::new()).unwrap();
        assert_eq!(
            (fallback.model.id.as_str(), fallback.thinking_level.as_str()),
            ("openai/gpt-5.6-sol", "medium")
        );
    }

    #[test]
    fn a_sign_in_that_needs_reconnecting_answers_only_when_nothing_else_can() {
        let directory = tempfile::tempdir().unwrap();
        let openai = model("openai", "gpt-6.1-sol", true, 272_000);
        let (view, catalog) = connected_view(
            directory.path(),
            &[("openai", "oauth"), ("anthropic", "api_key")],
            vec![
                openai.clone(),
                model("anthropic", "claude-sonnet-5-5", true, 1_000_000),
            ],
            &[],
        );
        // ChatGPT was connected first but its sign-in stopped working.
        let reconnect = transition(
            Some(dated("openai", 1).1),
            "openai",
            Trigger::Failure(crate::domain::ChatFailureKind::NeedsReconnect),
            2,
        )
        .unwrap();
        let statuses = [
            ("openai".to_owned(), reconnect.clone()),
            dated("anthropic", 3),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            resolve(&view, &catalog, &statuses).unwrap().model.id,
            "anthropic/claude-sonnet-5-5"
        );
        // Alone, it still answers: Auto never fails while a model is connected.
        let (view, catalog) =
            connected_view(directory.path(), &[("openai", "oauth")], vec![openai], &[]);
        let statuses = [("openai".to_owned(), reconnect)].into_iter().collect();
        assert_eq!(
            resolve(&view, &catalog, &statuses).unwrap().model.id,
            "openai/gpt-6.1-sol"
        );
    }

    #[test]
    fn an_explicit_choice_on_a_provider_this_build_lacks_is_gone() {
        let catalog = ModelCatalog {
            models: vec![
                model("openai-codex", "gpt-6-luna", true, 272_000),
                model("openai", "gpt-6-luna", true, 272_000),
            ],
        };
        let release = |provider: &str| provider != "openai-codex";
        assert!(offered(&catalog, "openai-codex/gpt-6-luna", &release).is_none());
        assert_eq!(
            offered(&catalog, "openai/gpt-6-luna", &release).unwrap().id,
            "openai/gpt-6-luna"
        );
        assert!(offered(&catalog, "", &release).is_none());
        assert!(offered(&catalog, "openai/missing", &release).is_none());
    }

    #[test]
    fn a_model_family_ranks_by_its_declared_tier_and_an_undeclared_one_sits_in_the_middle() {
        let tiers: FamilyTiers = serde_json::from_value(serde_json::json!({
            "unknown": 2,
            "families": {"nova": 3, "terra": 2, "luna": 1, "flash": 2, "lite": 1}
        }))
        .unwrap();
        // A new family is ranked by what the defaults declare for it.
        assert_eq!(tiers.tier("GPT-7 Nova", "gpt-7-nova"), 3);
        assert_eq!(tiers.tier("gpt-7-luna", "gpt-7-luna"), 1);
        assert_eq!(tiers.tier("gpt-7-comet", "gpt-7-comet"), 2);
        // Whole words only, and the highest declared tier wins.
        assert_eq!(tiers.tier("Gemini 3", "gemini-3"), 2);
        assert_eq!(tiers.tier("Gemini Flash-Lite", "gemini-3-flash-lite"), 2);
        // The bundled table keeps today's families.
        let bundled = family_tiers();
        assert_eq!(bundled.tier("GPT-6 Astra", "gpt-6-astra"), 3);
        for model in ["gpt-6-astral", "gpt-6-castra", "gpt-6-astrasol"] {
            assert_eq!(bundled.tier(model, model), 2, "{model}: whole words only");
        }
        for (model, tier) in [
            ("claude-opus-5", 3),
            ("gpt-6.1-sol", 3),
            ("gemini-2.5-pro", 3),
            ("claude-sonnet-5-5", 2),
            ("gpt-6-terra", 2),
            ("gemini-2.5-flash-lite", 2),
            ("claude-haiku-4-5", 1),
            ("gpt-6-luna", 1),
            ("gpt-5.4-mini", 1),
            ("grok-4.7", 2),
        ] {
            assert_eq!(bundled.tier(model, model), tier, "{model}");
        }
    }

    #[test]
    fn bundled_policy_parses_and_names_known_providers() {
        assert!(DEFAULTS
            .providers
            .iter()
            .any(|group| group.provider == "openai"));
        for group in DEFAULTS.providers.iter() {
            assert!(crate::providers::catalog::provider_options()
                .iter()
                .any(|option| option.id == group.provider));
        }
    }

    #[test]
    fn world_anchor_preserves_reconnecting_google_antigravity_without_model_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let google = crate::commands::provider_runtimes::google::PROVIDER;
        // Only Anthropic is present in the live catalog because Google's connected-models.json
        // was invalidated during an incomplete reconnect.
        let (view, catalog) = connected_view(
            directory.path(),
            &[("anthropic", "api_key")],
            vec![model("anthropic", "claude-sonnet-5-5", true, 1_000_000)],
            &[],
        );
        let reconnecting_google = transition(
            Some(dated(google, 1).1),
            google,
            Trigger::Failure(crate::domain::ChatFailureKind::NeedsReconnect),
            2,
        )
        .unwrap();
        let statuses = [
            (google.to_owned(), reconnecting_google),
            dated("anthropic", 3),
        ]
        .into_iter()
        .collect();

        assert_eq!(
            world_anchor(&view, &catalog, &statuses).as_deref(),
            Some(google)
        );
        // Chat Auto still resolves to the healthy runnable Anthropic model.
        assert_eq!(
            resolve(&view, &catalog, &statuses).unwrap().model.id,
            "anthropic/claude-sonnet-5-5"
        );
    }
}
