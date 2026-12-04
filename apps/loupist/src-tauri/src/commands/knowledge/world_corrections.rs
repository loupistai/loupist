//! `knowledge_world_claim_correct`: the user's stored corrections of a World
//! claim (master plan 9.5). Only this bridge command makes one; no tool in the
//! catalog and no Python call reaches it. What a correction means is decided
//! in `crate::knowledge::world_corrections`.
use std::collections::BTreeSet;

use serde::Deserialize;
use tauri::State;

use crate::app::{AppState, CommandError, CommandErrorCode};
use crate::knowledge::world_corrections::{self, Action, DisputeMark, KeepCurrentMark, Standing};
use crate::knowledge::{
    GraphClaim, KnowledgeResult, KnowledgeWrite, SealWorld, TimePoint, WorldSnapshotBody,
    END_BASIS, SUPERSEDED_BY_CLAIM, SUPERSEDED_BY_SPAN,
};

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaimCorrectRequest {
    pub loupist_id: String,
    pub claim_id: String,
    pub action: ClaimCorrection,
}

/// `dispute` ("This is wrong"), `keep_current` ("This did not end", offered
/// only on an ending whose basis is `reference`) and `clear`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ClaimCorrection {
    Dispute,
    KeepCurrent,
    Clear,
}

/// Returns nothing the caller needs: after success the interface reads the
/// claim again through the read it already uses.
#[tauri::command(async)]
pub fn knowledge_world_claim_correct(
    request: ClaimCorrectRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    correct_claim(state.inner(), request, crate::commands::now_ms())
}

fn not_offered(message: &str) -> CommandError {
    CommandError::new(CommandErrorCode::CorrectionNotOffered, message)
}

fn reference_ending_required() -> CommandError {
    not_offered("Only an ending inferred from a later Source can be kept current.")
}

/// The correction, made at `at_ms` on this device's clock, in one
/// transaction: a `claim_corrected` event and a World revision whose claim
/// carries changed marks. Each accepted dispute records a growth event, even
/// when the first dispute already set the mark.
pub(crate) fn correct_claim(
    state: &AppState,
    request: ClaimCorrectRequest,
    at_ms: i64,
) -> Result<(), CommandError> {
    let _lease = super::admit_mutation(state, &request.loupist_id)?;
    super::with_loupist_knowledge(state, &request.loupist_id, |tx, blobs| {
        correct(&KnowledgeWrite::bind(tx, blobs), tx, blobs, &request, at_ms)
    })?
}

fn correct(
    write: &KnowledgeWrite<'_>,
    tx: &rusqlite::Transaction<'_>,
    blobs: &crate::knowledge::BlobStore,
    request: &ClaimCorrectRequest,
    at_ms: i64,
) -> KnowledgeResult<Result<(), CommandError>> {
    let loupist_id = request.loupist_id.as_str();
    let missing = || Ok(Err(CommandError::not_found("claim")));
    let Some(head) = crate::knowledge::world_changes::world_head_revision(tx, loupist_id)? else {
        return missing();
    };
    let world = world_corrections::owned_world(tx, loupist_id)?;
    let (revision, mut body) = crate::knowledge::world_store::load_body(
        tx,
        &world,
        crate::knowledge::world_store::Tier::All,
    )?;
    if revision.revision_id != head {
        return Err(crate::knowledge::KnowledgeError::NotFound);
    }
    let Some(index) = body
        .claims
        .iter()
        .position(|claim| claim.id == request.claim_id)
    else {
        return missing();
    };
    let stored = body.claims[index].clone();
    world_corrections::authenticate(tx, loupist_id, &mut body.claims)?;
    let claim = &body.claims[index];
    let before = Standing::of(claim);
    let mut after = before.clone();
    let (action, pair) = match request.action {
        ClaimCorrection::Dispute => {
            after.dispute.get_or_insert(DisputeMark { at_ms });
            (Action::Dispute, None)
        }
        ClaimCorrection::KeepCurrent => {
            let pair = claim
                .invalid_at
                .as_ref()
                .filter(|_| claim.qualifier(END_BASIS) == Some("reference"))
                .and(claim.qualifier(SUPERSEDED_BY_CLAIM));
            let Some(pair) = pair else {
                return Ok(Err(reference_ending_required()));
            };
            if before
                .keep_current
                .as_ref()
                .is_none_or(|mark| mark.pair != pair)
            {
                after.keep_current = Some(KeepCurrentMark {
                    at_ms,
                    pair: pair.to_owned(),
                });
            }
            (Action::KeepCurrent, Some(pair.to_owned()))
        }
        ClaimCorrection::Clear => {
            if before == Standing::default() {
                return Ok(Err(not_offered(
                    "This relationship has no correction to clear.",
                )));
            }
            after = Standing::default();
            (Action::Clear, None)
        }
    };
    if after == before && action != Action::Dispute {
        return Ok(Ok(()));
    }
    if before.keep_current == after.keep_current && !after.fits(claim) {
        return Ok(Err(not_offered("claim qualifiers are invalid")));
    }
    if world_corrections::world_busy(tx, loupist_id)? {
        return Err(crate::knowledge::KnowledgeError::Invalid(
            "world processing is busy",
        ));
    }
    let original = claim.clone();
    after.apply(&mut body.claims[index]);
    if before.keep_current != after.keep_current {
        // The mark is an input of the pair rule: the ending it names is
        // withdrawn, or returns when it is cleared.
        let ended: BTreeSet<String> = ended(&body);
        let recompute = |image: &mut WorldSnapshotBody| {
            super::as_of::recompute_correction_image(
                write,
                loupist_id,
                &world,
                &head,
                image,
                &BTreeSet::new(),
            )
        };
        if !recompute(&mut body)? {
            return Ok(Err(not_offered("claim qualifiers are invalid")));
        }
        if action == Action::KeepCurrent {
            // A legacy head can name an ending without the witnesses that
            // withdraw it. Check its exact restoration before recording a mark.
            let mut restored = body.clone();
            Standing::default().apply(&mut restored.claims[index]);
            if !recompute(&mut restored)? {
                return Ok(Err(not_offered("claim qualifiers are invalid")));
            }
            if same_ending(&original, &body.claims[index])
                || !same_ending(&original, &restored.claims[index])
            {
                return Ok(Err(reference_ending_required()));
            }
        }
        // Expiry is stored with World instant precision. Compare the sealed
        // image against that same representation when binding the correction.
        let now = crate::knowledge::validate_time_point(&TimePoint::from_unix_ms(at_ms))?;
        for claim in &mut body.claims {
            if claim
                .invalid_at
                .as_ref()
                .is_some_and(|end| end.at_or_before(&now))
                && claim.expired_at.is_none()
                && !ended.contains(&claim.id)
            {
                claim.expired_at = Some(now.clone());
            }
        }
    }
    if after != before
        && super::as_of::unrepresentable_keeps(tx, loupist_id, &world, &body)?
            .iter()
            .any(|(target, affected, _)| target == &original.id || affected == &original.id)
    {
        return Ok(Err(not_offered("claim qualifiers are invalid")));
    }
    let history_error =
        crate::knowledge::KnowledgeError::Invalid("World correction history is unavailable");
    let previous_seq =
        crate::knowledge::world_store::verified_sequence(tx, loupist_id, &world, &head)?
            .ok_or(history_error)?;
    if after == before {
        let image = crate::knowledge::world_store::claim_at_publication(
            tx,
            loupist_id,
            &world,
            &original.id,
            &head,
            false,
        )?;
        if image.as_ref() != Some(&stored) {
            return Err(crate::knowledge::KnowledgeError::DigestMismatch);
        }
        world_corrections::record(
            tx,
            loupist_id,
            &world,
            &original,
            action,
            pair.as_deref(),
            at_ms,
            &head,
        )?;
        return Ok(Ok(()));
    }
    if before.dispute.is_some() && after.dispute.is_none() {
        let claim = &mut body.claims[index];
        claim.status = world_corrections::independent_status(
            tx,
            loupist_id,
            &claim.id,
            claim.status,
            &mut |_, _| true,
            false,
        )?
        .unwrap_or(claim.status);
    }
    let expected = body.claims[index].clone();
    let dependencies = crate::knowledge::world_store::dependencies(tx, &world)?;
    let sealed = write.seal_world_corrected(SealWorld {
        loupist_id: loupist_id.into(),
        record_id: world.clone(),
        expected_revision_id: Some(head),
        at_ms,
        nodes: body.nodes,
        claims: body.claims,
        annotations: body.annotations,
        dependencies,
    })?;
    world_corrections::verify_publication(
        tx,
        loupist_id,
        &world,
        &sealed.revision_id,
        previous_seq,
        &stored,
        &expected,
    )?;
    world_corrections::record(
        tx,
        loupist_id,
        &world,
        &original,
        action,
        pair.as_deref(),
        at_ms,
        &sealed.revision_id,
    )?;
    world_corrections::after_correction(tx, blobs, loupist_id, at_ms)?;
    Ok(Ok(()))
}

fn same_ending(left: &GraphClaim, right: &GraphClaim) -> bool {
    left.invalid_at == right.invalid_at
        && [END_BASIS, SUPERSEDED_BY_CLAIM, SUPERSEDED_BY_SPAN]
            .iter()
            .all(|key| left.qualifier(key) == right.qualifier(key))
}

/// The claims that show an ending now.
fn ended(body: &WorldSnapshotBody) -> BTreeSet<String> {
    body.claims
        .iter()
        .filter(|claim| claim.invalid_at.is_some())
        .map(|claim| claim.id.clone())
        .collect()
}

/// Of `claims`, the ones whose user dispute stands in World as `cutoff` sees
/// it (today without one): a Lens read names them beside its text.
pub(crate) fn user_disputed(
    state: &AppState,
    loupist_id: &str,
    claims: &BTreeSet<String>,
    cutoff: Option<super::as_of::Cutoff>,
) -> Result<BTreeSet<String>, CommandError> {
    if claims.is_empty() {
        return Ok(BTreeSet::new());
    }
    super::read_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = KnowledgeWrite::bind(tx, blobs);
        let Some(head) = crate::knowledge::world_changes::world_head_revision(tx, loupist_id)?
        else {
            return Ok(BTreeSet::new());
        };
        let visible: Vec<crate::knowledge::GraphClaim> = match cutoff {
            Some(cutoff) => super::as_of::world_claims_as_of(&write, loupist_id, &head, cutoff)?
                .into_values()
                .collect(),
            None => {
                let world = world_corrections::owned_world(tx, loupist_id)?;
                let mut body = crate::knowledge::world_store::claims(
                    tx,
                    &world,
                    claims.iter().map(String::as_str),
                )?
                .into_values()
                .collect::<Vec<_>>();
                world_corrections::authenticate(tx, loupist_id, &mut body)?;
                body
            }
        };
        Ok(visible
            .iter()
            .filter(|claim| claims.contains(&claim.id))
            .filter(|claim| world_corrections::disputed_by(claim).is_some())
            .map(|claim| claim.id.clone())
            .collect())
    })
}

/// The claim ids a Lens read's text cites.
pub(crate) fn cited_claims(text: &serde_json::Value, found: &mut BTreeSet<String>) {
    match text {
        serde_json::Value::Object(object) => {
            for (key, value) in object {
                match (key.as_str(), value) {
                    ("claimId", serde_json::Value::String(id)) => {
                        found.insert(id.clone());
                    }
                    ("claimIds" | "contestedClaimIds", serde_json::Value::Array(ids)) => {
                        found.extend(ids.iter().filter_map(|id| id.as_str().map(str::to_owned)));
                    }
                    _ => cited_claims(value, found),
                }
            }
        }
        serde_json::Value::Array(items) => items.iter().for_each(|item| cited_claims(item, found)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    #[test]
    fn claim_intent_accepts_only_the_owner_claim_and_action() {
        let valid =
            serde_json::json!({"loupistId":"owner","claimId":"one","action":"keep_current"});
        assert!(serde_json::from_value::<super::ClaimCorrectRequest>(valid.clone()).is_ok());
        for field in [
            "atMs",
            "actor",
            "origin",
            "pair",
            "qualifiers",
            "otherNodeId",
            "userDispute",
        ] {
            let mut forged = valid.clone();
            forged[field] = serde_json::json!("untrusted");
            assert!(
                serde_json::from_value::<super::ClaimCorrectRequest>(forged).is_err(),
                "{field}"
            );
        }
    }

    /// The user's correction commands (master plan 9.5). Only the bridge
    /// makes a correction.
    const CORRECTIONS: [&str; 3] = [
        "knowledge_world_claim_correct",
        "knowledge_world_entity_correct",
        "lens_section_edit",
    ];

    /// What dispatches a tool or a Python call: no path from it reaches a
    /// correction's function.
    const DISPATCH: [&str; 5] = [
        "src/broker.rs",
        "src/broker",
        "src/commands/tool_executor.rs",
        "src/commands/tool_executor",
        "src/python_run",
    ];

    fn sources(path: &Path, found: &mut Vec<(String, String)>) {
        if path.is_dir() {
            for entry in std::fs::read_dir(path).unwrap() {
                sources(&entry.unwrap().path(), found);
            }
        } else if path
            .extension()
            .is_some_and(|ext| ext == "rs" || ext == "py")
        {
            found.push((
                path.display().to_string(),
                std::fs::read_to_string(path).unwrap(),
            ));
        }
    }

    #[test]
    fn no_catalog_tool_broker_method_or_python_call_reaches_a_correction() {
        let catalog: serde_json::Value =
            serde_json::from_str(include_str!("../../../../agent/tool-catalog.json")).unwrap();
        let tools = catalog["tools"].as_array().unwrap();
        assert!(tools.len() > 20, "the catalog lists the model's tools");
        let spellings = |command: &str| {
            [
                command.to_owned(),
                command.replacen('_', ".", 1),
                command.replace('_', "."),
            ]
        };
        for command in CORRECTIONS {
            for tool in tools {
                for field in ["name", "method"] {
                    let value = tool[field].as_str().unwrap_or_default();
                    assert!(
                        !spellings(command).iter().any(|spelling| spelling == value),
                        "catalog tool {} reaches {command}",
                        tool["name"]
                    );
                }
            }
            // Python and the broker resolve only to a ToolMethod.
            for spelling in spellings(command) {
                assert!(
                    crate::broker::ToolMethod::from_tool_name(&spelling).is_none(),
                    "{spelling} is a broker method"
                );
            }
        }
        let mut found = Vec::new();
        for path in DISPATCH {
            sources(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join(path),
                &mut found,
            );
        }
        assert!(found.len() > 20, "the dispatch sources were read");
        for (path, text) in &found {
            for name in CORRECTIONS.into_iter().chain([
                "correct_claim",
                "correct_entity",
                "world_entity_corrections::correct",
            ]) {
                let call = format!("{name}(");
                assert!(!text.contains(&call), "{path} calls {call}");
            }
        }
    }
}
