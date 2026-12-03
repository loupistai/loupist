//! Worker output: bounds the World snapshot an extraction worker wrote before
//! the host seals it. Relations become ASCII tokens, and evidence, qualifiers,
//! names and aliases are capped. Unreadable nodes and claims, and claims whose
//! endpoints were dropped, do not block the rest of the World.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{json, Value};

use super::clip;
use crate::knowledge::error::{KnowledgeError, KnowledgeResult};
use crate::knowledge::lens::fold_lens_title;
use crate::knowledge::model::{
    is_temporal_qualifier, ClaimStatus, GraphClaim, GraphNode, Qualifier, TopicAnnotation,
    WorldTemporal, USER_DISPUTE,
};
use crate::knowledge::worker::{adapt_worker_claim, adapt_worker_node};

type WorkerProjection = (Vec<GraphNode>, Vec<GraphClaim>, Vec<TopicAnnotation>);

const EVIDENCE_CAP: usize = 32;
const QUALIFIER_CAP: usize = 16;

/// ASCII SCREAMING_SNAKE within 64 characters. A name with no ASCII letters
/// or digits becomes `RELATES_TO`, and the original label is returned so the
/// seal can keep it as a qualifier instead of rejecting the World.
fn normalize_relation(name: &str) -> (String, Option<String>) {
    let raw = name.trim();
    if raw.is_empty() {
        return ("RELATES_TO".to_string(), None);
    }
    let mut token = String::new();
    let mut prev_lower_or_digit = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            if ch.is_ascii_uppercase() && prev_lower_or_digit && !token.ends_with('_') {
                token.push('_');
            }
            token.push(ch.to_ascii_uppercase());
            prev_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        } else if !token.is_empty() && !token.ends_with('_') {
            token.push('_');
            prev_lower_or_digit = false;
        }
    }
    while token.ends_with('_') {
        token.pop();
    }
    if token.is_empty() {
        return ("RELATES_TO".to_string(), Some(clip(raw, 512)));
    }
    if token.len() > 64 {
        let mut clipped = clip(&token, 64);
        while clipped.ends_with('_') {
            clipped.pop();
        }
        if clipped.is_empty() {
            return ("RELATES_TO".to_string(), Some(clip(raw, 512)));
        }
        return (clipped, Some(clip(raw, 512)));
    }
    (token, None)
}

fn cap_evidence_array(evidence: &mut Vec<Value>) {
    if evidence.len() <= EVIDENCE_CAP {
        return;
    }
    let earliest = evidence[0].clone();
    let tail_start = evidence.len() - (EVIDENCE_CAP - 1);
    let mut capped = Vec::with_capacity(EVIDENCE_CAP);
    capped.push(earliest);
    capped.extend(evidence[tail_start..].iter().cloned());
    *evidence = capped;
}

fn sanitize_worker_claim(claim: &mut Value) {
    let Some(object) = claim.as_object_mut() else {
        return;
    };
    if let Some(Value::Array(evidence)) = object.get_mut("evidence") {
        cap_evidence_array(evidence);
    }
    let relation = object
        .get("relation")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let (token, original) = normalize_relation(&relation);
    object.insert("relation".to_string(), Value::String(token));
    clip_qualifier(object, "original_relation", 512);
    let Some(original) = original else {
        return;
    };
    let qualifiers = object
        .entry("qualifiers".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let Some(items) = qualifiers.as_array_mut() else {
        return;
    };
    if let Some(existing) = items
        .iter_mut()
        .find(|item| item.get("key").and_then(Value::as_str) == Some("original_relation"))
    {
        if let Some(map) = existing.as_object_mut() {
            map.insert("value".to_string(), Value::String(original));
        }
        return;
    }
    if items.len() < QUALIFIER_CAP {
        items.push(json!({
            "key": "original_relation",
            "value": original,
        }));
    }
}

fn clip_qualifier(object: &mut serde_json::Map<String, Value>, key: &str, max: usize) {
    let Some(items) = object.get_mut("qualifiers").and_then(Value::as_array_mut) else {
        return;
    };
    for item in items {
        if item.get("key").and_then(Value::as_str) != Some(key) {
            continue;
        }
        let Some(value) = item.get("value").and_then(Value::as_str) else {
            continue;
        };
        let clipped = clip(value, max);
        if let Some(map) = item.as_object_mut() {
            map.insert("value".to_string(), Value::String(clipped));
        }
    }
}

fn bound_aliases(aliases: &mut Vec<String>) {
    let mut kept = Vec::new();
    for alias in aliases.iter() {
        let alias = clip(alias.trim(), 200);
        if alias.is_empty() || kept.iter().any(|item: &String| item == &alias) {
            continue;
        }
        kept.push(alias);
        if kept.len() == 16 {
            break;
        }
    }
    kept.sort();
    *aliases = kept;
}

/// A relationship whose ends are all one entity: the same node, or nodes of
/// one kind (or untyped `Entity`) that share a name or alias once folded, as
/// "KRW-BTC" and a Bitcoin node aliased "KRW-BTC" do. Extraction drops a
/// self-relation before resolution; this catches the ends resolution merged.
/// A `REPORTS` claim keeps its subject in both roles: it is a reported value
/// about one entity, not a relationship.
fn relates_one_entity(claim: &GraphClaim, nodes: &HashMap<&str, &GraphNode>) -> bool {
    if claim.relation == "REPORTS" || claim.endpoints.len() < 2 {
        return false;
    }
    let node = |id: &str| nodes.get(id).copied();
    let spellings = |node: &GraphNode| -> HashSet<String> {
        std::iter::once(&node.name)
            .chain(&node.aliases)
            .map(|text| fold_lens_title(text))
            .collect()
    };
    let Some(first) = node(&claim.endpoints[0].node_id) else {
        return false;
    };
    let first_spellings = spellings(first);
    claim.endpoints[1..].iter().all(|endpoint| {
        endpoint.node_id == first.id
            || node(&endpoint.node_id).is_some_and(|other| {
                (other.kind == first.kind || other.kind == "Entity" || first.kind == "Entity")
                    && !spellings(other).is_disjoint(&first_spellings)
            })
    })
}

/// The worker's snapshot as bounded nodes, claims and topic annotations.
#[cfg(test)]
pub(super) fn project_worker_artifact(
    artifact_utf8: &str,
    previous_nodes: &[GraphNode],
) -> KnowledgeResult<WorkerProjection> {
    let (rows, _) = project_artifact(artifact_utf8, previous_nodes, false, &Default::default())?;
    Ok(rows)
}

pub(super) fn project_artifact(
    artifact_utf8: &str,
    previous_nodes: &[GraphNode],
    host: bool,
    protected: &BTreeMap<String, Option<ClaimStatus>>,
) -> KnowledgeResult<(WorkerProjection, Option<WorldTemporal>)> {
    let snapshot: Value = serde_json::from_str(artifact_utf8)?;
    let temporal = if host {
        snapshot
            .get("temporal")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
    } else {
        None
    };
    let previous_ids: HashSet<_> = previous_nodes.iter().map(|node| node.id.as_str()).collect();
    let mut nodes = Vec::new();
    let mut non_entities = HashSet::new();
    for node in snapshot
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or(KnowledgeError::Invalid("snapshot nodes are invalid"))?
    {
        // Check before clipping: a long sentence must not become an admitted
        // name just because its measurement or predicate was clipped away.
        let existing = node["adapter_id"]
            .as_str()
            .is_some_and(|id| previous_ids.contains(id));
        if !existing
            && !crate::knowledge::entity_name::admits_entity_name(
                node["name"].as_str().unwrap_or(""),
                node["kind"].as_str().unwrap_or(""),
            )
        {
            if let Some(id) = node["adapter_id"].as_str() {
                non_entities.insert(id.to_string());
            }
            continue;
        }
        let mut node = node.clone();
        if let Some(object) = node.as_object_mut() {
            for (key, limit) in [("name", 200), ("description", 4_000)] {
                if let Some(value) = object.get(key).and_then(Value::as_str) {
                    object.insert(key.into(), Value::String(clip(value, limit)));
                }
            }
        }
        let mut adapted = match adapt_worker_node(&node) {
            Ok(node) => node,
            Err(KnowledgeError::Invalid(_)) => continue,
            Err(error) => return Err(error),
        };
        bound_aliases(&mut adapted.aliases);
        nodes.push(adapted);
    }
    let by_id: HashMap<&str, &GraphNode> =
        nodes.iter().map(|node| (node.id.as_str(), node)).collect();
    let mut claims = Vec::new();
    for claim in snapshot
        .get("claims")
        .and_then(Value::as_array)
        .ok_or(KnowledgeError::Invalid("snapshot claims are invalid"))?
    {
        let protected = claim["adapter_id"]
            .as_str()
            .and_then(|id| protected.get(id));
        let mut claim = claim.clone();
        let mut temporal_qualifiers = Vec::new();
        let mut carries_dispute = false;
        if let Some(items) = claim.get_mut("qualifiers").and_then(Value::as_array_mut) {
            items.retain(|item| {
                carries_dispute |= item["key"].as_str() == Some(USER_DISPUTE);
                if item["key"]
                    .as_str()
                    .is_some_and(crate::knowledge::is_user_correction_qualifier)
                {
                    return false;
                }
                if !item["key"].as_str().is_some_and(is_temporal_qualifier) {
                    return true;
                }
                if host {
                    if let Ok(qualifier) = serde_json::from_value::<Qualifier>(item.clone()) {
                        temporal_qualifiers.push(qualifier);
                    }
                }
                false
            });
        }
        sanitize_worker_claim(&mut claim);
        if protected.is_some()
            && claim["qualifiers"].as_array().map_or(0, Vec::len) + temporal_qualifiers.len()
                > QUALIFIER_CAP
        {
            return Err(KnowledgeError::Invalid("claim qualifiers are invalid"));
        }
        match adapt_worker_claim(&claim) {
            Ok(mut adapted) => {
                if carries_dispute && adapted.status == ClaimStatus::Disputed {
                    if let Some(status) = protected.copied().flatten() {
                        adapted.status = status;
                    }
                }
                adapted
                    .qualifiers
                    .truncate(QUALIFIER_CAP.saturating_sub(temporal_qualifiers.len()));
                adapted.qualifiers.extend(temporal_qualifiers);
                // An old-style response may put a reported value behind a new
                // value node. Keep that REPORTS claim on its admitted subject.
                // Other relationships are not reinterpreted.
                if adapted.relation == "REPORTS"
                    && adapted.endpoints.len() == 2
                    && adapted.endpoints[0].role == "source"
                    && adapted.endpoints[1].role == "target"
                    && by_id.contains_key(adapted.endpoints[0].node_id.as_str())
                    && non_entities.contains(&adapted.endpoints[1].node_id)
                {
                    adapted.endpoints[1].node_id = adapted.endpoints[0].node_id.clone();
                }
                if adapted
                    .endpoints
                    .iter()
                    .all(|endpoint| by_id.contains_key(endpoint.node_id.as_str()))
                    && !relates_one_entity(&adapted, &by_id)
                {
                    claims.push(adapted);
                }
            }
            // One unreadable claim must not stop every later export of this World.
            Err(KnowledgeError::Invalid(_)) => {}
            Err(error) => return Err(error),
        }
    }
    let mut annotations = Vec::new();
    if let Some(items) = snapshot.get("annotations").and_then(Value::as_array) {
        for item in items {
            let topic_id = item
                .get("topic_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let markdown = item
                .get("markdown")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let source_span_ids = item
                .get("source_span_ids")
                .or_else(|| item.get("sourceSpanIds"))
                .and_then(Value::as_array)
                .map(|spans| {
                    spans
                        .iter()
                        .filter_map(|span| span.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if topic_id.is_empty() {
                continue;
            }
            annotations.push(TopicAnnotation {
                topic_id,
                markdown,
                source_span_ids,
            });
        }
    }
    Ok(((nodes, claims, annotations), temporal))
}

#[cfg(test)]
mod tests;
