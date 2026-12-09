//! What a turn's composer would send: the Skills its chips select and the deep
//! research limit its chip sets. The runner builds the request the way the
//! composer does, so a suite key and the app's own selection take one path.
use super::Result;
use crate::commands::ChatSendRequest;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The time limits the deep research chip offers, in minutes.
const DEEP_RESEARCH_MINUTES: [u32; 3] = [15, 30, 60];
/// A turn's `deepResearch` key: the chip's limit for this message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DeepResearch {
    pub minutes: u32,
}

/// Every Skill a turn selects is one the disposable app has turned on, and a
/// deep research limit is one the chip offers.
pub(super) fn validate(skills: &[String], deep: Option<DeepResearch>) -> Result<()> {
    let available = crate::agent_harness::default_skill_ids();
    for id in skills {
        if !available.contains(id) || !crate::agent_harness::skill_default_enabled(id) {
            return Err(
                format!("turn skills names a Skill a new app does not turn on: {id}").into(),
            );
        }
    }
    if let Some(deep) = deep {
        if !DEEP_RESEARCH_MINUTES.contains(&deep.minutes) {
            return Err(format!(
                "deepResearch minutes must be one the chip offers (15, 30 or 60): {}",
                deep.minutes
            )
            .into());
        }
    }
    Ok(())
}

/// The message text with the Skill chips' `$id` tokens first, as
/// `composeSubmission` writes them: one line of tokens, a blank line, the text.
/// A token the text already holds is not repeated.
pub(super) fn message(skills: &[String], text: &str) -> String {
    let tokens: Vec<String> = skills
        .iter()
        .map(|id| format!("${id}"))
        .filter(|token| !text.contains(token.as_str()))
        .collect();
    [tokens.join(" "), text.to_owned()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Deserialize the same wire payload as the native Chat command.
pub(super) fn request(mut body: Value, deep: Option<DeepResearch>) -> Result<ChatSendRequest> {
    if let Some(deep) = deep {
        body["deepResearch"] = json!(deep);
    }
    Ok(serde_json::from_value(body)?)
}

/// What the turn's request carried, for its trace record.
pub(super) fn record(skills: &[String], deep: Option<DeepResearch>) -> Value {
    json!({
        "skills": skills,
        "deep_research": deep.map(|deep| json!({"minutes": deep.minutes, "sent_as": "deepResearch"})),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skills_select_through_the_composer_token_the_host_parses() {
        let skills = vec!["deep-research".to_owned()];
        let text = message(&skills, "Should I believe the claim?");
        assert_eq!(text, "$deep-research\n\nShould I believe the claim?");
        assert_eq!(
            crate::agent_harness::explicit_skill_names(&text),
            ["deep-research"]
        );
        // A token the user already wrote is not sent twice; no Skill leaves the text alone.
        assert_eq!(
            message(&skills, "Use $deep-research here"),
            "Use $deep-research here"
        );
        assert_eq!(message(&[], "Plain"), "Plain");
        validate(&skills, Some(DeepResearch { minutes: 30 })).unwrap();
        assert!(validate(&["no-such-skill".into()], None).is_err());
        assert!(validate(&[], Some(DeepResearch { minutes: 45 })).is_err());
    }

    /// A complete composer request for this host's `ChatSendRequest`.
    fn chat_body(prompt: &str) -> Value {
        json!({"run_id": "r", "loupist_id": "l", "thread_id": "t", "prompt": prompt,
            "use_memory": true, "update_memory": true, "model_profile_id": "m/x",
            "thinking_level": "medium", "run_options": {}, "attachments": []})
    }

    #[test]
    fn ordinary_composer_requests_leave_the_budget_absent() {
        let request = request(chat_body("p"), None).unwrap();
        assert!(request.deep_research.is_none());
        assert!(record(&[], None)["deep_research"].is_null());
    }

    /// The operator's free precondition for the deep research runs.
    #[test]
    #[ignore = "explicit preflight of the paid deep research runs"]
    fn preflight_deep_research_reaches_the_host() {
        let request = request(chat_body("p"), Some(DeepResearch { minutes: 30 })).unwrap();
        assert_eq!(request.deep_research.unwrap().minutes, 30);
    }

    /// The dry run of the deep research unit, short of the model: the suite loads
    /// through the runner's contract, its turn selects the Skill the host resolves,
    /// the replay answers every page the user names, and the request is built.
    #[test]
    fn deep_research_dry_run_builds_the_turn_the_paid_run_sends() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let suites = manifest.join("../evals/agent/suites");
        let bytes = std::fs::read(suites.join("deep-research-v1.json")).unwrap();
        let (suite, _) = super::super::contract::load(&bytes).unwrap();
        super::super::validate_suite(&suite).unwrap();
        let scenario = suite
            .scenarios
            .iter()
            .find(|scenario| scenario.id == "DR-001")
            .unwrap();
        let turn = &scenario.sessions[0].turns[0];
        let prompt = message(&turn.skills, &turn.user);
        let selected = crate::agent_harness::explicit_skill_names(&prompt);
        assert_eq!(selected, ["deep-research"]);
        crate::agent_harness::resolve_skill_paths(&manifest.join("../agent"), &selected).unwrap();
        let replay_bytes = std::fs::read(suites.join(scenario.replay.as_ref().unwrap())).unwrap();
        let replay: super::super::replay::Replay = serde_json::from_slice(&replay_bytes).unwrap();
        let replayed = serde_json::to_string(
            &replay
                .requests
                .iter()
                .map(|entry| &entry.request)
                .collect::<Vec<_>>(),
        )
        .unwrap();
        let pages: Vec<_> = turn
            .user
            .split_whitespace()
            .filter(|word| word.starts_with("https://"))
            .collect();
        assert_eq!(pages.len(), 4);
        for page in pages {
            assert!(replayed.contains(page), "the replay answers {page}");
        }
        assert_eq!(turn.deep_research, Some(DeepResearch { minutes: 30 }));
        let request = request(chat_body(&prompt), turn.deep_research).unwrap();
        assert_eq!(request.deep_research.unwrap().minutes, 30);
        assert!(request.prompt.starts_with("$deep-research\n\n"));
        let recorded = record(&turn.skills, turn.deep_research);
        assert_eq!(recorded["deep_research"]["minutes"], 30);
    }
}
