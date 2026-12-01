use crate::app::{AppState, CommandError, PiArtifacts};

// Match the provider-qualified catalog identity used by startup cleanup.
pub(crate) const MODEL_PROFILE: &str = "openai/e2e-link-research";
pub(crate) const LEARNING_MODEL_PROFILE: &str = "openai/e2e-release-learning";
pub(crate) const CHAT_MODEL_PROFILE: &str = "openai/e2e-native-chat";

pub(crate) fn native_chat() -> bool {
    std::env::var("LOUPIST_E2E_NATIVE_CHAT").as_deref() == Ok("1")
}

fn slow_handoff() -> bool {
    std::env::var_os("LOUPIST_E2E_SLOW_HANDOFF").as_deref() == Some(std::ffi::OsStr::new("1"))
}

pub(crate) fn release_learning() -> bool {
    std::env::var_os("LOUPIST_E2E_RELEASE_LEARNING").as_deref() == Some(std::ffi::OsStr::new("1"))
}

fn directory(state: &AppState) -> std::path::PathBuf {
    state.artifacts.app_data_dir.join("e2e-slow-handoff")
}

pub(crate) fn prepare(state: &AppState) -> Result<(), CommandError> {
    if !slow_handoff() && !release_learning() && !native_chat() {
        return Ok(());
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
    {
        crate::commands::chat_fixture::install(
            &directory(state),
            include_str!("tests/fixtures/research_open_pi.py"),
        )?;
        Ok(())
    }
    #[cfg(not(all(target_os = "macos", target_arch = "aarch64", debug_assertions)))]
    {
        let _ = state;
        Err(CommandError::new(
            "pi_unavailable",
            "The scripted reply fixture requires a macOS Apple Silicon debug build",
        ))
    }
}

pub(crate) fn select(
    state: &AppState,
    model_profile_id: &str,
    host_handoff: bool,
    mut artifacts: PiArtifacts,
) -> Result<PiArtifacts, CommandError> {
    if (model_profile_id == MODEL_PROFILE && slow_handoff() && host_handoff)
        || (model_profile_id == LEARNING_MODEL_PROFILE && release_learning())
        || (model_profile_id == CHAT_MODEL_PROFILE && native_chat())
    {
        let directory = directory(state);
        artifacts.executable = directory.join("fixture-pi");
        artifacts.runtime_dir = directory.join("fixture-runtime");
        artifacts.provider_credential = None;
        if !artifacts.executable.is_file() {
            return Err(CommandError::new(
                "pi_unavailable",
                "The scripted reply fixture is missing",
            ));
        }
    }
    Ok(artifacts)
}
