//! `seed.corrections`: the user's own marks on World, applied once World is
//! staged, through the bridge commands that make them in the app. A suite names
//! a claim by its Source and scripted fact and an entity by name; staging
//! resolves both to the ids the commands take, and fails the unit by name when
//! one does not resolve or the command is not on this build.
use super::{world::script, Result, Scenario};
use crate::app::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fmt;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub(super) enum CorrectionSeed {
    Claim(ClaimSeed),
    Entity(EntitySeed),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ClaimSeed {
    claim: ClaimRef,
    action: ClaimAction,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ClaimRef {
    source: String,
    fact: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EntitySeed {
    entity: String,
    action: EntityAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    alias: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ClaimAction {
    Dispute,
    KeepCurrent,
    Clear,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum EntityAction {
    AddAlias,
    RemoveAlias,
}

/// One bridge command, with the arguments the app's own call sends.
#[derive(Debug, PartialEq, Serialize)]
#[serde(untagged)]
enum Command {
    Claim(ClaimCorrect),
    Entity(EntityCorrect),
}

/// `knowledge_world_claim_correct`'s arguments.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimCorrect {
    loupist_id: String,
    claim_id: String,
    action: ClaimAction,
}

/// `knowledge_world_entity_correct`'s arguments.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct EntityCorrect {
    loupist_id: String,
    action: EntityAction,
    node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    alias: Option<String>,
}

impl Command {
    fn name(&self) -> &'static str {
        match self {
            Self::Claim(_) => "knowledge_world_claim_correct",
            Self::Entity(_) => "knowledge_world_entity_correct",
        }
    }
}

/// A correction command this build does not have yet.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct NotAvailable {
    pub command: &'static str,
}

impl fmt::Display for NotAvailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} is not available on this build", self.command)
    }
}

impl std::error::Error for NotAvailable {}

/// Send one correction through the bridge command that makes it in the app.
/// Until stored corrections land, neither command exists and every call is
/// refused with the command's name.
fn send(_state: &AppState, command: &Command) -> std::result::Result<(), NotAvailable> {
    // When C1 lands: call `knowledge_world_claim_correct` and
    // `knowledge_world_entity_correct` here with `command`'s arguments.
    Err(NotAvailable {
        command: command.name(),
    })
}

/// Every correction names a fact its Source's seed publication scripts, or an
/// entity a script introduces, and an entity correction that adds or removes an
/// alias names it.
pub(super) fn validate(scenario: &Scenario) -> Result<()> {
    let publications = || scenario.world.iter().flat_map(|block| &block.publications);
    for correction in &scenario.seed.corrections {
        let named = match correction {
            CorrectionSeed::Claim(seed) => publications()
                .filter(|publication| {
                    publication.source == seed.claim.source
                        && publication.after == script::After::seed()
                })
                .flat_map(|publication| publication.script.iter())
                .any(|script| script.facts.iter().any(|fact| fact.id == seed.claim.fact)),
            CorrectionSeed::Entity(seed) => {
                if seed
                    .alias
                    .as_deref()
                    .is_none_or(|alias| alias.trim().is_empty())
                {
                    return Err(
                        format!("{}: an alias correction names its alias", scenario.id).into(),
                    );
                }
                publications()
                    .flat_map(|publication| publication.script.iter())
                    .any(|script| {
                        script
                            .entities
                            .iter()
                            .any(|entity| entity.name == seed.entity)
                    })
            }
        };
        if !named {
            return Err(format!(
                "{}: seed.corrections names {}, which no seed publication scripts",
                scenario.id,
                label(correction)
            )
            .into());
        }
    }
    Ok(())
}

fn label(correction: &CorrectionSeed) -> String {
    match correction {
        CorrectionSeed::Claim(seed) => format!("claim {}/{}", seed.claim.source, seed.claim.fact),
        CorrectionSeed::Entity(seed) => format!("entity {}", seed.entity),
    }
}

/// The commands a scenario's corrections become, against the staged World.
fn resolve(
    scenario: &Scenario,
    loupist_id: &str,
    staging: Option<&script::Staging>,
    world: Option<&crate::knowledge::WorldSnapshotBody>,
) -> Result<Vec<Command>> {
    scenario
        .seed
        .corrections
        .iter()
        .map(|correction| {
            let unresolved = || {
                format!(
                    "{}: seed.corrections names {}, which the staged World does not hold",
                    scenario.id,
                    label(correction)
                )
            };
            Ok(match correction {
                CorrectionSeed::Claim(seed) => Command::Claim(ClaimCorrect {
                    loupist_id: loupist_id.into(),
                    claim_id: staging
                        .and_then(|staging| staging.claim(&seed.claim.fact))
                        .ok_or_else(unresolved)?
                        .into(),
                    action: seed.action,
                }),
                CorrectionSeed::Entity(seed) => {
                    let nodes: Vec<_> = world
                        .into_iter()
                        .flat_map(|world| &world.nodes)
                        .filter(|node| node.name == seed.entity)
                        .collect();
                    let [node] = nodes.as_slice() else {
                        return Err(unresolved().into());
                    };
                    Command::Entity(EntityCorrect {
                        loupist_id: loupist_id.into(),
                        action: seed.action,
                        node_id: node.id.clone(),
                        alias: seed.alias.clone(),
                    })
                }
            })
        })
        .collect()
}

/// Resolve every correction, then send each. Returns what was sent, for the trace.
pub(super) fn stage(
    state: &AppState,
    loupist_id: &str,
    scenario: &Scenario,
    staging: Option<&script::Staging>,
) -> Result<Vec<Value>> {
    if scenario.seed.corrections.is_empty() {
        return Ok(Vec::new());
    }
    let store = crate::knowledge::KnowledgeStore::for_loupist(state.store.clone(), loupist_id)?;
    let world = script::head(&store, loupist_id)?;
    let commands = resolve(scenario, loupist_id, staging, world.as_ref())?;
    commands
        .iter()
        .map(|command| {
            send(state, command)
                .map_err(|error| format!("{}: seed.corrections: {error}", scenario.id))?;
            Ok(json!({"command": command.name(), "arguments": command}))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scenario(corrections: Value) -> Scenario {
        serde_json::from_value(json!({
            "id": "UC-T", "title": "corrections", "replay": null, "sessions": [],
            "seed": {"sources": [{"id": "fixture-q2", "title": "Q2", "text": "Revenue rose.",
                "origin": "https://fixtures.invalid/q2", "publication_time": "2026-08-01"}],
                "corrections": corrections},
            "world": {"mode": "scripted", "publications": [{"source": "fixture-q2", "after": "seed",
                "script": {"entities": [{"name": "Varenna Tessile", "type": "Organization", "codes": []},
                    {"name": "Revenue", "type": "Metric", "codes": []}],
                    "facts": [{"id": "revenue-q2", "subject": "Varenna Tessile", "object": "Revenue",
                        "relation": "REPORTED", "text": "Varenna Tessile reported revenue of 4.2 billion euros."}]}}]},
        }))
        .unwrap()
    }

    fn world(name: &str) -> crate::knowledge::WorldSnapshotBody {
        serde_json::from_value(
            json!({"nodes": [{"id": "node-1", "name": name, "aliases": [],
            "description": "", "kind": "Organization", "sourceRole": "", "properties": {}}],
            "claims": [], "annotations": []}),
        )
        .unwrap()
    }

    #[test]
    fn corrections_name_what_a_seed_publication_scripts() {
        let claim =
            json!([{"claim": {"source": "fixture-q2", "fact": "revenue-q2"}, "action": "dispute"}]);
        validate(&scenario(claim)).unwrap();
        let alias = json!([{"entity": "Varenna Tessile", "action": "add_alias", "alias": "VT"}]);
        validate(&scenario(alias)).unwrap();
        for (bad, why) in [
            (
                json!([{"claim": {"source": "fixture-q2", "fact": "margin-q2"}, "action": "dispute"}]),
                "claim fixture-q2/margin-q2",
            ),
            (
                json!([{"entity": "Ostrava Steel", "action": "add_alias", "alias": "OS"}]),
                "entity Ostrava Steel",
            ),
            (
                json!([{"entity": "Varenna Tessile", "action": "add_alias"}]),
                "names its alias",
            ),
        ] {
            let error = validate(&scenario(bad)).unwrap_err().to_string();
            assert!(
                error.starts_with("UC-T: ") && error.contains(why),
                "{error}"
            );
        }
        // The two wires' actions; anything else is a suite error.
        assert!(serde_json::from_value::<CorrectionSeed>(
            json!({"claim": {"source": "s", "fact": "f"}, "action": "forget"})
        )
        .is_err());
    }

    #[test]
    fn an_entity_resolves_to_its_node_and_a_missing_one_fails_the_unit_by_name() {
        let scenario =
            scenario(json!([{"entity": "Varenna Tessile", "action": "add_alias", "alias": "VT"}]));
        let commands = resolve(
            &scenario,
            "loupist-1",
            None,
            Some(&world("Varenna Tessile")),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&commands[0]).unwrap(),
            json!({"loupistId": "loupist-1", "action": "add_alias", "nodeId": "node-1", "alias": "VT"})
        );
        assert_eq!(commands[0].name(), "knowledge_world_entity_correct");
        let error = resolve(&scenario, "loupist-1", None, Some(&world("Varenna")))
            .unwrap_err()
            .to_string();
        assert_eq!(error, "UC-T: seed.corrections names entity Varenna Tessile, which the staged World does not hold");
        // A claim with no staged World fails the same way, before any command.
        let claim = self::scenario(
            json!([{"claim": {"source": "fixture-q2", "fact": "revenue-q2"}, "action": "keep_current"}]),
        );
        let error = resolve(&claim, "loupist-1", None, None)
            .unwrap_err()
            .to_string();
        assert!(error.contains("claim fixture-q2/revenue-q2"), "{error}");
    }

    /// Stage every unit of the repository's correction suite as a trial does,
    /// up to its first turn: the unit, its correction's command and the error.
    async fn stage_units() -> Vec<(String, &'static str, Option<String>)> {
        let bytes = include_bytes!("../../../evals/agent/suites/corrections-v1.json");
        let (suite, _) = super::super::contract::load(bytes).unwrap();
        super::super::validate_suite(&suite).unwrap();
        let mut staged = Vec::new();
        for scenario in &suite.scenarios {
            let root = tempfile::tempdir().unwrap();
            let workspace = root.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            let state = super::super::trial::trial_state(root.path().join("app"));
            let model = state.model_catalog().unwrap().resolve("fixture").unwrap();
            let _clock = super::super::clock::install(scenario.clock.as_deref()).unwrap();
            let error = super::super::trial::prepare(
                &state, &workspace, scenario, &model, "medium", 120_000,
            )
            .await
            .err()
            .map(|error| error.to_string());
            let command = match scenario.seed.corrections[0] {
                CorrectionSeed::Claim(_) => "knowledge_world_claim_correct",
                CorrectionSeed::Entity(_) => "knowledge_world_entity_correct",
            };
            staged.push((scenario.id.clone(), command, error));
            state.shutdown().await.unwrap();
        }
        staged
    }

    /// The dry run of the correction units: each real unit loads through the
    /// runner's contract, stages its World and resolves its correction, and is
    /// then stopped, by name, before any model call, at the command this build lacks.
    #[tokio::test]
    async fn corrections_dry_run_stages_every_unit_up_to_the_command() {
        for (id, command, error) in stage_units().await {
            assert_eq!(
                error,
                Some(format!(
                    "{id}: seed.corrections: {command} is not available on this build"
                ))
            );
        }
    }

    /// The operator's precondition for the correction units: every unit stages
    /// with its correction applied. Fails until both commands are wired into [`send`].
    #[tokio::test]
    #[ignore = "a precondition of the paid correction units; passes once the commands exist"]
    async fn preflight_corrections_reach_the_host() {
        let failed: Vec<_> = stage_units()
            .await
            .into_iter()
            .filter_map(|(_, _, error)| error)
            .collect();
        assert!(
            failed.is_empty(),
            "the correction units cannot run on this build: {failed:#?}"
        );
    }

    #[tokio::test]
    async fn a_resolved_correction_is_refused_by_name_until_the_command_exists() {
        let command = Command::Claim(ClaimCorrect {
            loupist_id: "loupist-1".into(),
            claim_id: "claim-1".into(),
            action: ClaimAction::KeepCurrent,
        });
        assert_eq!(
            serde_json::to_value(&command).unwrap(),
            json!({"loupistId": "loupist-1", "claimId": "claim-1", "action": "keep_current"})
        );
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_eval(temp.path().join("app"));
        assert_eq!(
            send(&state, &command).unwrap_err().to_string(),
            "knowledge_world_claim_correct is not available on this build"
        );
        state.shutdown().await.unwrap();
    }
}
