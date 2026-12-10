//! A deterministic, read-only projection of World, Lens and factual user context.
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use super::identity::match_items;
use super::{
    model::validate_loupist_id, ClaimStatus, GraphClaim, GraphNode, KnowledgeError,
    KnowledgeResult, WorldSnapshotBody,
};
use crate::store::user_context::{MapContext, MapContextItem};

#[derive(Debug, Clone, Serialize, Deserialize)]
// Received as a request: missing optional fields are accepted.
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeMapQuery {
    pub loupist_id: String,
    pub max_nodes: Option<u32>,
    /// World as of a calendar day (`YYYY-MM-DD`, today or earlier), as
    /// `WorldGraphQuery.asOf` reads it.
    #[serde(default)]
    pub as_of: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeMapNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub origin: Option<crate::custom_connections::taint::CustomOrigin>,
    pub id: String,
    pub kind: String,
    pub label: String,
    /// Original-language aliases: up to four trimmed names that contain a letter
    /// outside Latin (a code point above U+024F). Empty for non-entity nodes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub local_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub entity_kind: Option<String>,
    /// Map colour for an extension type. Core kinds keep the shared category map.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub category_override: Option<super::world_schema::ExtensionCategory>,
    /// Display names for an extension type. The inspector uses the UI language, then English.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub kind_labels: Option<super::world_schema::ExtensionLabels>,
    pub degree: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub first_seen_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub record_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub archived: Option<bool>,
    pub watched: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub learned_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub learned_rationale: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub learning_publication: Option<super::learning::LearningPublication>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeMapEdge {
    pub id: String,
    pub kind: String,
    pub source: String,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub relation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub status: Option<ClaimStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub weight: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub first_seen_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub last_changed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeMapCount {
    pub total: u32,
    pub shown: u32,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeMap {
    pub nodes: Vec<KnowledgeMapNode>,
    pub edges: Vec<KnowledgeMapEdge>,
    pub unmatched_watchlist: Vec<MapContextItem>,
    /// Counts refer to projected nodes/edges (multi-endpoint claims form a star).
    pub counts: BTreeMap<String, KnowledgeMapCount>,
    pub world_revision_id: Option<String>,
    /// Latest contributing stored timestamp, not wall-clock request time.
    pub generated_at_ms: i64,
    /// What the query's `asOf` left out; absent without one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of_report: Option<super::WorldAsOfReport>,
}

/// A map read under an as-of date: World as the cutoff projection left it,
/// and whether something this device recorded at a time was known by then
/// (Lens pages, Journal entries and method learning follow that rule).
pub(crate) struct MapAsOf<'a> {
    pub world: WorldSnapshotBody,
    pub recorded: &'a dyn Fn(i64) -> bool,
    pub recorded_through_ms: i64,
}

fn edge(kind: &str, source: &str, target: &str) -> KnowledgeMapEdge {
    KnowledgeMapEdge {
        id: format!(
            "{kind}:{}",
            serde_json::to_string(&(source, target)).expect("string pair")
        ),
        kind: kind.into(),
        source: source.into(),
        target: target.into(),
        relation: None,
        status: None,
        weight: None,
        first_seen_at_ms: None,
        last_changed_at_ms: None,
    }
}

fn local_names<'a>(aliases: impl Iterator<Item = &'a str>) -> Vec<String> {
    aliases
        .filter_map(|alias| {
            let clipped: String = alias.trim().chars().take(80).collect();
            let outside_latin = clipped
                .chars()
                .any(|ch| (ch as u32) > 0x024F && ch.is_alphabetic());
            outside_latin.then_some(clipped)
        })
        .take(4)
        .collect()
}

fn extension_marks(
    extension: &super::world_schema::WorldExtension,
    kind: &str,
) -> (
    Option<super::world_schema::ExtensionCategory>,
    Option<super::world_schema::ExtensionLabels>,
) {
    extension
        .types
        .iter()
        .find(|item| item.name == kind)
        .map(|item| (Some(item.category), Some(item.labels.clone())))
        .unwrap_or((None, None))
}

#[cfg(test)]
fn query(
    tx: &Transaction<'_>,
    request: &KnowledgeMapQuery,
    context: &MapContext,
) -> KnowledgeResult<KnowledgeMap> {
    query_as_of(tx, request, context, None)
}

pub(super) fn query_as_of(
    tx: &Transaction<'_>,
    request: &KnowledgeMapQuery,
    context: &MapContext,
    as_of: Option<MapAsOf<'_>>,
) -> KnowledgeResult<KnowledgeMap> {
    validate_loupist_id(&request.loupist_id)?;
    let limit = request.max_nodes.unwrap_or(1000);
    if !(1..=1500).contains(&limit) {
        return Err(KnowledgeError::Invalid(
            "World maxNodes must be between 1 and 1500",
        ));
    }
    let loupist = &request.loupist_id;
    let extension = super::graph_jobs::load_settings(tx, loupist)?.extension;
    let world = tx.query_row(
        "SELECT head.revision_id, record.record_id, revision.created_at_ms FROM knowledge_records record
         JOIN knowledge_record_heads head ON head.record_id=record.record_id
         JOIN knowledge_record_revisions revision ON revision.revision_id=head.revision_id
         WHERE record.owner_loupist_id=?1 AND record.kind='world' ORDER BY record.record_id LIMIT 1",
        [loupist], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,i64>(2)?)),
    ).optional()?;
    if as_of.is_none() {
        if let Some((revision, record, created_at_ms)) = &world {
            if super::world::reads::mirrors(tx, super::world::reads::Reader::Map, record, revision)?
            {
                return query_overview_from_tables(
                    tx,
                    loupist,
                    limit as usize,
                    context,
                    &extension,
                    record,
                    revision,
                    *created_at_ms,
                );
            }
        }
    }
    let (as_of_world, as_of_recorded, recorded_through_ms) = match as_of {
        Some(as_of) => (
            Some(as_of.world),
            Some(as_of.recorded),
            Some(as_of.recorded_through_ms),
        ),
        None => (None, None, None),
    };
    let is_as_of = as_of_recorded.is_some();
    let recorded = |at: i64| as_of_recorded.is_none_or(|check| check(at));
    let body: Option<WorldSnapshotBody> = match (as_of_world, &world) {
        (Some(world_body), _) => Some(world_body),
        (None, None) => None,
        (None, Some((_, record, _))) => {
            Some(super::world_store::load_body(tx, record, super::world_store::Tier::All)?.1)
        }
    };
    let mut generated = context
        .updated_at_ms
        .max(world.as_ref().map_or(0, |row| row.2));
    let mut first = BTreeMap::<(String, String), i64>::new();
    let mut claim_last_changed = BTreeMap::<String, i64>::new();
    if is_as_of {
        let mut statement = tx.prepare_cached(
            "SELECT record_id, MIN(at_ms), MAX(at_ms)
             FROM knowledge_growth_events
             WHERE loupist_id=?1 AND kind='lens_created'
             GROUP BY record_id",
        )?;
        for row in statement.query_map([loupist], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })? {
            let (id, at, last) = row?;
            if !recorded(at) {
                continue;
            }
            generated = generated.max(if recorded(last) { last } else { at });
            if let Some(id) = id {
                first.insert(("lens_created".into(), id), at);
            }
        }
    } else {
        let mut statement = tx.prepare("SELECT kind, CASE WHEN kind='lens_created' THEN record_id ELSE subject_id END, MIN(at_ms), MAX(at_ms) FROM knowledge_growth_events WHERE loupist_id=?1 GROUP BY kind, CASE WHEN kind='lens_created' THEN record_id ELSE subject_id END")?;
        for row in statement.query_map([loupist], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })? {
            let (kind, id, at, last) = row?;
            generated = generated.max(last);
            if let Some(id) = id {
                if is_claim_change_kind(&kind) {
                    claim_last_changed
                        .entry(id.clone())
                        .and_modify(|current| *current = (*current).max(last))
                        .or_insert(last);
                }
                first.insert((kind, id), at);
            }
        }
    }
    let mut nodes = BTreeMap::<String, KnowledgeMapNode>::new();
    let mut edges = Vec::new();
    let empty = Vec::new();
    let world_nodes = body.as_ref().map_or(&empty, |body| &body.nodes);
    let (watched, unmatched_watchlist) = match_items(&context.watchlist, world_nodes);
    let mut incident = BTreeMap::<String, i64>::new();
    let mut degrees = BTreeMap::<String, u32>::new();
    let mut custom_origins = BTreeMap::new();
    let mut statement = tx.prepare("SELECT p.span_id,s.origin_json FROM knowledge_source_spans p JOIN knowledge_sources s ON s.record_id=p.record_id JOIN knowledge_records r ON r.record_id=s.record_id WHERE r.owner_loupist_id=?1 AND s.origin_json IS NOT NULL ORDER BY p.span_id")?;
    let origins = statement
        .query_map([loupist], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .map(|row| {
            let (span, json) = row?;
            Ok((
                span,
                serde_json::from_str::<crate::custom_connections::taint::CustomOrigin>(&json)?,
            ))
        })
        .collect::<KnowledgeResult<BTreeMap<_, _>>>()?;
    if let Some(body) = &body {
        for claim in &body.claims {
            let endpoints = claim
                .endpoints
                .iter()
                .map(|end| &end.node_id)
                .collect::<BTreeSet<_>>();
            let connects_names = endpoints.len() > 1;
            for id in &endpoints {
                if connects_names {
                    *degrees.entry((*id).clone()).or_default() += 1;
                }
                if let Some(origin) = claim
                    .evidence
                    .iter()
                    .filter_map(|e| origins.get(&e.span_id))
                    .min_by(|a, b| a.connection_id.cmp(&b.connection_id))
                {
                    custom_origins
                        .entry((*id).clone())
                        .or_insert_with(|| origin.clone());
                }
                if let Some(at) = claim.recorded_at_ms {
                    incident
                        .entry((*id).clone())
                        .and_modify(|old| *old = (*old).min(at))
                        .or_insert(at);
                }
            }
            let at = first
                .get(&("claim_added".into(), claim.id.clone()))
                .copied()
                .or(claim.recorded_at_ms);
            generated = generated.max(at.unwrap_or(0));
            if let Some(source) = claim.endpoints.first() {
                // Facts keep an index entry for growth, without spending the
                // relationship budget or contributing to degree and topology.
                let targets: Vec<_> = if connects_names {
                    endpoints
                        .into_iter()
                        .filter(|id| *id != &source.node_id)
                        .collect()
                } else {
                    vec![&source.node_id]
                };
                let kind = if connects_names { "claim" } else { "fact" };
                for target in &targets {
                    let mut e = edge(kind, &source.node_id, target);
                    e.id = if targets.len() == 1 {
                        claim.id.clone()
                    } else {
                        format!("{}:{}", claim.id, serde_json::to_string(target)?)
                    };
                    e.relation = Some(claim.relation.clone());
                    e.status = Some(claim.status);
                    e.first_seen_at_ms = at;
                    e.last_changed_at_ms = claim_last_changed.get(&claim.id).copied();
                    edges.push(e);
                }
            }
        }
        for node in &body.nodes {
            let (category_override, kind_labels) = extension_marks(&extension, &node.kind);
            nodes.insert(
                node.id.clone(),
                KnowledgeMapNode {
                    origin: custom_origins.get(&node.id).cloned(),
                    id: node.id.clone(),
                    kind: "entity".into(),
                    label: node.name.clone(),
                    local_names: local_names(super::identity::spellings(node).skip(1)),
                    entity_kind: Some(node.kind.clone()),
                    category_override,
                    kind_labels,
                    degree: degrees.get(&node.id).copied().unwrap_or(0),
                    first_seen_at_ms: first
                        .get(&("entity_added".into(), node.id.clone()))
                        .copied()
                        .or_else(|| incident.get(&node.id).copied()),
                    record_id: None,
                    archived: None,
                    watched: watched.contains(&node.id),
                    learned_at_ms: None,
                    learned_rationale: None,
                    learning_publication: None,
                },
            );
        }
    }
    let mut statement = tx.prepare("SELECT m.record_id,m.title,m.archived_at_ms,r.created_at_ms,m.updated_at_ms,m.kind FROM knowledge_lens_metadata m JOIN knowledge_records r ON r.record_id=m.record_id WHERE m.loupist_id=?1 AND r.owner_loupist_id=?1 ORDER BY m.record_id")?;
    let removed = super::memory_controls::load(tx, loupist)?.removed;
    for row in statement.query_map([loupist], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<i64>>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, String>(5)?,
        ))
    })? {
        let (id, label, archived, created, updated, kind) = row?;
        // Under an as-of date a page is known when it existed by then, as a
        // chat as-of read of it is; a principle applies as it is today.
        if removed.contains(&id) || (kind != "principle" && !recorded(created)) {
            continue;
        }
        generated = generated.max(updated).max(created);
        let learned = if kind == "method" {
            super::learning::publication_for_visible_method(tx, loupist, &id, recorded_through_ms)?
        } else {
            None
        };
        nodes.insert(
            id.clone(),
            KnowledgeMapNode {
                origin: None,
                id: id.clone(),
                kind: format!("lens_{kind}"),
                label,
                local_names: Vec::new(),
                entity_kind: None,
                category_override: None,
                kind_labels: None,
                degree: 0,
                first_seen_at_ms: Some(
                    first
                        .get(&("lens_created".into(), id.clone()))
                        .copied()
                        .unwrap_or(created),
                ),
                record_id: Some(id),
                archived: Some(archived.is_some()),
                watched: false,
                learned_at_ms: learned.as_ref().map(|v| v.finished_at_ms),
                learned_rationale: learned.as_ref().map(|v| v.rationale.clone()),
                learning_publication: learned,
            },
        );
    }
    let mut statement = tx.prepare("SELECT source_record_id,target_record_id FROM knowledge_lens_links WHERE loupist_id=?1 ORDER BY source_record_id,target_record_id")?;
    for row in statement.query_map([loupist], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        let (source, target) = row?;
        if nodes.get(&source).is_some_and(|n| n.kind != "entity")
            && nodes.get(&target).is_some_and(|n| n.kind != "entity")
        {
            edges.push(edge("lens_link", &source, &target));
        }
    }
    for journal in super::journal::list(tx, loupist)?
        .into_iter()
        .filter(|j| !j.archived && recorded(j.created_at_ms))
    {
        generated = generated.max(journal.updated_at_ms);
        for entity in &journal.entities {
            if nodes.get(entity).is_some_and(|n| n.kind == "entity") {
                let mut about = edge("about", &journal.journal_id, entity);
                about.first_seen_at_ms = Some(journal.created_at_ms);
                edges.push(about);
            }
        }
        nodes.insert(
            journal.journal_id.clone(),
            KnowledgeMapNode {
                id: journal.journal_id.clone(),
                kind: "journal".into(),
                label: journal.judgment,
                local_names: Vec::new(),
                origin: None,
                entity_kind: None,
                category_override: None,
                kind_labels: None,
                degree: 0,
                first_seen_at_ms: Some(journal.created_at_ms),
                record_id: Some(journal.journal_id),
                archived: Some(false),
                watched: false,
                learned_at_ms: None,
                learned_rationale: None,
                learning_publication: None,
            },
        );
    }
    let (applications, application_total) = applications(tx, loupist, &nodes, &mut generated)?;
    edges.extend(applications);
    for e in &edges {
        if e.kind != "claim" && e.kind != "fact" {
            for id in BTreeSet::from([&e.source, &e.target]) {
                if let Some(node) = nodes.get_mut(id) {
                    node.degree += 1;
                }
            }
        }
    }
    let mut counts = BTreeMap::new();
    for kind in [
        "entity",
        "lens_perspective",
        "lens_method",
        "lens_principle",
        "lens_subject",
        "lens_idea",
        "claim",
        "fact",
        "lens_link",
        "applies_to",
        "journal",
        "about",
    ] {
        let total = nodes.values().filter(|n| n.kind == kind).count()
            + edges.iter().filter(|e| e.kind == kind).count();
        counts.insert(
            kind.into(),
            KnowledgeMapCount {
                total: if kind == "applies_to" {
                    application_total
                } else {
                    total as u32
                },
                shown: 0,
                truncated: false,
            },
        );
    }
    let mut chosen = BTreeSet::new();
    // Personal context takes priority; overflow remains visible through per-kind counts.
    for id in &watched {
        if chosen.len() < limit as usize {
            chosen.insert(id.clone());
        }
    }
    for kind in [
        "lens_perspective",
        "lens_principle",
        "lens_method",
        "lens_subject",
        "lens_idea",
        "journal",
    ] {
        for node in nodes.values().filter(|n| n.kind == kind) {
            if chosen.len() < limit as usize {
                chosen.insert(node.id.clone());
            }
        }
    }
    let mut ranked: Vec<_> = nodes.values().filter(|n| n.kind == "entity").collect();
    ranked.sort_by(|a, b| {
        degrees
            .get(&b.id)
            .unwrap_or(&0)
            .cmp(degrees.get(&a.id).unwrap_or(&0))
            .then(a.id.cmp(&b.id))
    });
    let ranks: BTreeMap<_, _> = ranked
        .iter()
        .enumerate()
        .map(|(i, n)| (n.id.as_str(), i))
        .collect();
    let mut claims: Vec<_> = edges.iter().filter(|e| e.kind == "claim").collect();
    let rank = |e: &KnowledgeMapEdge| {
        let mut r = [
            *ranks.get(e.source.as_str()).unwrap_or(&usize::MAX),
            *ranks.get(e.target.as_str()).unwrap_or(&usize::MAX),
        ];
        r.sort_unstable();
        r
    };
    claims.sort_by_key(|e| (rank(e), e.id.as_str()));
    let mut selected_claims = BTreeSet::new();
    for e in claims {
        if selected_claims.len() == 2000 {
            break;
        }
        let added: BTreeSet<_> = [&e.source, &e.target]
            .into_iter()
            .filter(|id| !chosen.contains(*id) && nodes.contains_key(*id))
            .cloned()
            .collect();
        if chosen.len() + added.len() <= limit as usize {
            chosen.extend(added);
            selected_claims.insert(e.id.clone());
        }
    }
    for node in ranked {
        if chosen.len() < limit as usize {
            chosen.insert(node.id.clone());
        }
    }
    let nodes: Vec<_> = nodes
        .into_values()
        .filter(|n| chosen.contains(&n.id))
        .collect();
    let mut facts: Vec<_> = edges
        .iter()
        .filter(|edge| edge.kind == "fact" && chosen.contains(&edge.source))
        .collect();
    facts.sort_by_key(|edge| (std::cmp::Reverse(edge.first_seen_at_ms), edge.id.as_str()));
    let selected_facts: BTreeSet<_> = facts
        .into_iter()
        .take(2000)
        .map(|edge| edge.id.clone())
        .collect();
    edges.retain(|e| {
        chosen.contains(&e.source)
            && chosen.contains(&e.target)
            && (e.kind != "claim" || selected_claims.contains(&e.id))
            && (e.kind != "fact" || selected_facts.contains(&e.id))
    });
    edges.sort_by(|a, b| (&a.kind, &a.id).cmp(&(&b.kind, &b.id)));
    for node in &nodes {
        counts.get_mut(&node.kind).expect("node kind").shown += 1;
    }
    for e in &edges {
        counts.get_mut(&e.kind).expect("edge kind").shown += 1;
    }
    for count in counts.values_mut() {
        count.truncated = count.shown < count.total;
    }
    Ok(KnowledgeMap {
        nodes,
        edges,
        unmatched_watchlist,
        counts,
        world_revision_id: world.map(|row| row.0),
        generated_at_ms: generated,
        as_of_report: None,
    })
}

fn applications(
    tx: &Transaction<'_>,
    loupist: &str,
    nodes: &BTreeMap<String, KnowledgeMapNode>,
    generated: &mut i64,
) -> KnowledgeResult<(Vec<KnowledgeMapEdge>, u32)> {
    applications_with_entity_check(tx, loupist, nodes, generated, |entity| {
        nodes.get(entity).is_some_and(|n| n.kind == "entity")
    })
}

fn applications_with_entity_check(
    tx: &Transaction<'_>,
    loupist: &str,
    nodes: &BTreeMap<String, KnowledgeMapNode>,
    generated: &mut i64,
    is_entity: impl Fn(&str) -> bool,
) -> KnowledgeResult<(Vec<KnowledgeMapEdge>, u32)> {
    let mut pairs = BTreeMap::<(String, String), BTreeMap<String, i64>>::new();
    let mut cited = tx.prepare("SELECT record_id,node_id,COALESCE(turn_id,''),created_at_ms FROM knowledge_lens_anchors WHERE loupist_id=?1 AND node_id IS NOT NULL AND role IN ('applied','subject') ORDER BY record_id,node_id,turn_id")?;
    for row in cited.query_map([loupist], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)?,
        ))
    })? {
        let (lens, entity, turn, at) = row?;
        if nodes
            .get(&lens)
            .is_some_and(|n| n.kind.starts_with("lens_") && n.kind != "lens_perspective")
            && is_entity(&entity)
        {
            *generated = (*generated).max(at);
            pairs
                .entry((lens, entity))
                .or_default()
                .entry(turn)
                .and_modify(|old| *old = (*old).min(at))
                .or_insert(at);
        }
    }
    let total = pairs.len() as u32;
    let mut by_lens = BTreeMap::<String, Vec<KnowledgeMapEdge>>::new();
    for ((lens, entity), turns) in pairs {
        let mut e = edge("applies_to", &lens, &entity);
        e.weight = Some(turns.len() as u32);
        e.first_seen_at_ms = turns.values().copied().min();
        by_lens.entry(lens).or_default().push(e);
    }
    let mut result = Vec::new();
    for mut edges in by_lens.into_values() {
        edges.sort_by(|a, b| {
            b.weight
                .cmp(&a.weight)
                .then(a.first_seen_at_ms.cmp(&b.first_seen_at_ms))
                .then(a.target.cmp(&b.target))
        });
        edges.truncate(30);
        result.extend(edges);
    }
    Ok((result, total))
}

const SQL_IN_CHUNK: usize = 400;

#[derive(Clone, Eq, PartialEq)]
struct ClaimEdgeCandidate {
    r_lo: usize,
    r_hi: usize,
    edge_id: String,
    claim_id: String,
    source: String,
    target: String,
    relation: String,
    status: ClaimStatus,
    recorded_at_ms: Option<i64>,
}

impl Ord for ClaimEdgeCandidate {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.r_lo, self.r_hi, self.edge_id.as_str()).cmp(&(
            other.r_lo,
            other.r_hi,
            other.edge_id.as_str(),
        ))
    }
}

impl PartialOrd for ClaimEdgeCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn placeholders(start: usize, count: usize) -> String {
    (start..start + count)
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(",")
}

fn load_world_nodes_by_ids(
    tx: &Transaction<'_>,
    record_id: &str,
    ids: &[String],
) -> KnowledgeResult<Vec<GraphNode>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut unique: Vec<&str> = ids.iter().map(String::as_str).collect();
    unique.sort_unstable();
    unique.dedup();
    let mut nodes = Vec::with_capacity(unique.len());
    for chunk in unique.chunks(SQL_IN_CHUNK) {
        let sql = format!(
            "SELECT body_json FROM knowledge_world_nodes
             WHERE world_record_id = ?1 AND node_id IN ({})
             ORDER BY node_id",
            placeholders(2, chunk.len())
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params_vec.push(&record_id);
        for id in chunk {
            params_vec.push(id);
        }
        let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
            row.get::<_, String>(0)
        })?;
        for row in rows {
            nodes.push(super::canonical::from_json(&row?)?);
        }
    }
    Ok(nodes)
}

fn is_claim_change_kind(kind: &str) -> bool {
    matches!(
        kind,
        "claim_disputed" | "claim_withdrawn" | "claim_ended" | "claim_reopened" | "claim_conflict"
    )
}

fn batch_first_seen(
    tx: &Transaction<'_>,
    loupist: &str,
    kind: &str,
    ids: &[&str],
) -> KnowledgeResult<HashMap<String, i64>> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    for chunk in ids.chunks(SQL_IN_CHUNK) {
        let sql = format!(
            "SELECT subject_id, MIN(at_ms)
             FROM knowledge_growth_events
             WHERE loupist_id = ?1 AND kind = ?2 AND subject_id IN ({})
             GROUP BY subject_id",
            placeholders(3, chunk.len())
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 2);
        params_vec.push(&loupist);
        params_vec.push(&kind);
        for id in chunk {
            params_vec.push(id);
        }
        let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, at) = row?;
            out.insert(id, at);
        }
    }
    Ok(out)
}

fn batch_claim_times(
    tx: &Transaction<'_>,
    loupist: &str,
    ids: &[&str],
) -> KnowledgeResult<(HashMap<String, i64>, HashMap<String, i64>)> {
    let mut first = HashMap::new();
    let mut last_changed = HashMap::new();
    if ids.is_empty() {
        return Ok((first, last_changed));
    }
    for chunk in ids.chunks(SQL_IN_CHUNK) {
        let sql = format!(
            "SELECT subject_id, kind, MIN(at_ms), MAX(at_ms)
             FROM knowledge_growth_events
             WHERE loupist_id = ?1
              AND kind IN ('claim_added', 'claim_disputed', 'claim_withdrawn', 'claim_ended', 'claim_reopened', 'claim_conflict')
               AND subject_id IN ({})
             GROUP BY subject_id, kind",
            placeholders(2, chunk.len())
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params_vec.push(&loupist);
        for id in chunk {
            params_vec.push(id);
        }
        let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?;
        for row in rows {
            let (id, kind, min_at, max_at) = row?;
            if kind == "claim_added" {
                first.insert(id, min_at);
            } else if is_claim_change_kind(&kind) {
                last_changed
                    .entry(id)
                    .and_modify(|current: &mut i64| *current = (*current).max(max_at))
                    .or_insert(max_at);
            }
        }
    }
    Ok((first, last_changed))
}

#[cfg(test)]
thread_local! {
    static INCIDENT_QUERY_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn expand_incident_claims(
    tx: &Transaction<'_>,
    record_id: &str,
    node_id: &str,
    rank_of: &HashMap<&str, usize>,
    seen_claims: &mut HashSet<String>,
) -> KnowledgeResult<Vec<ClaimEdgeCandidate>> {
    #[cfg(test)]
    INCIDENT_QUERY_COUNT.with(|count| count.set(count.get() + 1));
    let mut stmt = tx.prepare_cached(
        "SELECT c.claim_id, c.relation, c.status, c.recorded_at_ms,
                c.source_node_id, c.target_node_id, c.endpoint_count
         FROM (
             SELECT DISTINCT claim_id
             FROM knowledge_world_claim_endpoints INDEXED BY knowledge_world_claim_endpoints_by_node
             WHERE world_record_id = ?1 AND node_id = ?2
         ) ep
         CROSS JOIN knowledge_world_claims c
         WHERE c.world_record_id = ?1 AND c.claim_id = ep.claim_id AND c.endpoint_count > 1",
    )?;
    let mut body_stmt = tx.prepare_cached(
        "SELECT body_json FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = ?2",
    )?;
    let mut out = Vec::new();
    let mut rows = stmt.query(params![record_id, node_id])?;
    while let Some(row) = rows.next()? {
        let claim_id: String = row.get(0)?;
        if !seen_claims.insert(claim_id.clone()) {
            continue;
        }
        let relation: String = row.get(1)?;
        let status = ClaimStatus::parse(&row.get::<_, String>(2)?)?;
        let recorded_at_ms: Option<i64> = row.get(3)?;
        let source_node_id: Option<String> = row.get(4)?;
        let target_node_id: Option<String> = row.get(5)?;
        let endpoint_count: i64 = row.get(6)?;
        if endpoint_count == 2 {
            if let (Some(source), Some(target)) = (source_node_id, target_node_id) {
                let mut r = [
                    rank_of.get(source.as_str()).copied().unwrap_or(usize::MAX),
                    rank_of.get(target.as_str()).copied().unwrap_or(usize::MAX),
                ];
                r.sort_unstable();
                out.push(ClaimEdgeCandidate {
                    r_lo: r[0],
                    r_hi: r[1],
                    edge_id: claim_id.clone(),
                    claim_id,
                    source,
                    target,
                    relation,
                    status,
                    recorded_at_ms,
                });
            }
        } else {
            let body_json: String =
                body_stmt.query_row(params![record_id, &claim_id], |r| r.get(0))?;
            let claim: GraphClaim = super::canonical::from_json(&body_json)?;
            let endpoints: BTreeSet<&str> = claim
                .endpoints
                .iter()
                .map(|end| end.node_id.as_str())
                .collect();
            if let Some(first) = claim.endpoints.first() {
                let targets: Vec<&str> = endpoints
                    .into_iter()
                    .filter(|id| *id != first.node_id.as_str())
                    .collect();
                for target in &targets {
                    let edge_id = if targets.len() == 1 {
                        claim.id.clone()
                    } else {
                        format!("{}:{}", claim.id, serde_json::to_string(target)?)
                    };
                    let mut r = [
                        rank_of
                            .get(first.node_id.as_str())
                            .copied()
                            .unwrap_or(usize::MAX),
                        rank_of.get(*target).copied().unwrap_or(usize::MAX),
                    ];
                    r.sort_unstable();
                    out.push(ClaimEdgeCandidate {
                        r_lo: r[0],
                        r_hi: r[1],
                        edge_id,
                        claim_id: claim.id.clone(),
                        source: first.node_id.clone(),
                        target: (*target).to_owned(),
                        relation: claim.relation.clone(),
                        status: claim.status,
                        recorded_at_ms: claim.recorded_at_ms,
                    });
                }
            }
        }
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn query_overview_from_tables(
    tx: &Transaction<'_>,
    loupist: &str,
    limit: usize,
    context: &MapContext,
    extension: &super::world_schema::WorldExtension,
    record_id: &str,
    revision_id: &str,
    world_created_at_ms: i64,
) -> KnowledgeResult<KnowledgeMap> {
    let mut generated = context.updated_at_ms.max(world_created_at_ms);
    if let Some(max_growth) = tx.query_row(
        "SELECT MAX(at_ms) FROM knowledge_growth_events WHERE loupist_id = ?1",
        [loupist],
        |row| row.get::<_, Option<i64>>(0),
    )? {
        generated = generated.max(max_growth);
    }
    {
        let mut newer_claims = tx.prepare_cached(
            "SELECT claim_id, recorded_at_ms
             FROM knowledge_world_claims
             WHERE world_record_id = ?1 AND recorded_at_ms > ?2
             ORDER BY recorded_at_ms DESC",
        )?;
        let mut has_event = tx.prepare_cached(
            "SELECT EXISTS(
                 SELECT 1 FROM knowledge_growth_events
                 WHERE loupist_id = ?1 AND kind = 'claim_added' AND subject_id = ?2
             )",
        )?;
        let mut rows = newer_claims.query(params![record_id, generated])?;
        while let Some(row) = rows.next()? {
            let claim_id: String = row.get(0)?;
            let recorded_at: i64 = row.get(1)?;
            let exists: bool = has_event.query_row(params![loupist, &claim_id], |r| r.get(0))?;
            if !exists {
                generated = generated.max(recorded_at);
                break;
            }
        }
    }

    // 1. Load entity ranking from covering degree index (no body_json read).
    let ranked: Vec<(String, u32)> = {
        let mut stmt = tx.prepare_cached(
            "SELECT node_id, degree
             FROM knowledge_world_nodes
             WHERE world_record_id = ?1
             ORDER BY degree DESC, node_id ASC",
        )?;
        let rows = stmt
            .query_map([record_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
            })?
            .collect::<Result<_, _>>()?;
        rows
    };
    let entity_total = ranked.len() as u32;
    let rank_of: HashMap<&str, usize> = ranked
        .iter()
        .enumerate()
        .map(|(index, (id, _))| (id.as_str(), index))
        .collect();
    let claim_total: u32 = tx.query_row(
        "SELECT COALESCE(SUM(endpoint_count - 1), 0)
         FROM knowledge_world_claims
         WHERE world_record_id = ?1 AND endpoint_count > 1",
        [record_id],
        |row| row.get(0),
    )?;
    let fact_total: u32 = tx.query_row(
        "SELECT COUNT(*)
         FROM knowledge_world_claims
         WHERE world_record_id = ?1 AND endpoint_count = 1",
        [record_id],
        |row| row.get(0),
    )?;

    // 2. Match watchlist using covering identity_keys index and hydrate only candidates.
    let (watched, unmatched_watchlist) = if context.watchlist.is_empty() {
        (BTreeSet::new(), Vec::new())
    } else {
        let mut needles = HashSet::<String>::new();
        for item in &context.watchlist {
            let sym = super::identity::normalized(&item.symbol);
            if !sym.is_empty() {
                needles.insert(sym);
            }
            if let Some(name) = item.display_name.as_deref() {
                let norm = super::identity::normalized(name);
                if !norm.is_empty() {
                    needles.insert(norm);
                }
            }
        }
        let mut candidate_ids = Vec::new();
        if !needles.is_empty() {
            let mut stmt = tx.prepare_cached(
                "SELECT node_id, identity_keys
                 FROM knowledge_world_nodes
                 WHERE world_record_id = ?1",
            )?;
            let mut rows = stmt.query([record_id])?;
            while let Some(row) = rows.next()? {
                let keys: String = row.get(1)?;
                if keys
                    .split(crate::store::upgrade::knowledge_17_to_18::FIELD_SEP)
                    .any(|token| needles.contains(token))
                {
                    candidate_ids.push(row.get::<_, String>(0)?);
                }
            }
        }
        let mut candidates = load_world_nodes_by_ids(tx, record_id, &candidate_ids)?;
        super::world_entity_corrections::authenticate_world(tx, record_id, &mut candidates)?;
        match_items(&context.watchlist, &candidates)
    };

    // 3. Load Lens & Journal nodes and non-claim edges (lens_link, about, applies_to).
    let mut lens_first = BTreeMap::<String, i64>::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT record_id, MIN(at_ms)
             FROM knowledge_growth_events
             WHERE loupist_id = ?1 AND kind = 'lens_created' AND record_id IS NOT NULL
             GROUP BY record_id",
        )?;
        for row in stmt.query_map([loupist], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })? {
            let (id, at) = row?;
            lens_first.insert(id, at);
        }
    }
    let mut non_entity_nodes = BTreeMap::<String, KnowledgeMapNode>::new();
    let mut non_claim_edges = Vec::new();
    let removed = super::memory_controls::load(tx, loupist)?.removed;
    {
        let mut statement = tx.prepare("SELECT m.record_id,m.title,m.archived_at_ms,r.created_at_ms,m.updated_at_ms,m.kind FROM knowledge_lens_metadata m JOIN knowledge_records r ON r.record_id=m.record_id WHERE m.loupist_id=?1 AND r.owner_loupist_id=?1 ORDER BY m.record_id")?;
        for row in statement.query_map([loupist], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
            ))
        })? {
            let (id, label, archived, created, updated, kind) = row?;
            if removed.contains(&id) {
                continue;
            }
            generated = generated.max(updated).max(created);
            let learned = if kind == "method" {
                super::learning::publication_for_visible_method(tx, loupist, &id, None)?
            } else {
                None
            };
            non_entity_nodes.insert(
                id.clone(),
                KnowledgeMapNode {
                    origin: None,
                    id: id.clone(),
                    kind: format!("lens_{kind}"),
                    label,
                    local_names: Vec::new(),
                    entity_kind: None,
                    category_override: None,
                    kind_labels: None,
                    degree: 0,
                    first_seen_at_ms: Some(lens_first.get(&id).copied().unwrap_or(created)),
                    record_id: Some(id),
                    archived: Some(archived.is_some()),
                    watched: false,
                    learned_at_ms: learned.as_ref().map(|v| v.finished_at_ms),
                    learned_rationale: learned.as_ref().map(|v| v.rationale.clone()),
                    learning_publication: learned,
                },
            );
        }
    }
    {
        let mut statement = tx.prepare("SELECT source_record_id,target_record_id FROM knowledge_lens_links WHERE loupist_id=?1 ORDER BY source_record_id,target_record_id")?;
        for row in statement.query_map([loupist], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })? {
            let (source, target) = row?;
            if non_entity_nodes.contains_key(&source) && non_entity_nodes.contains_key(&target) {
                non_claim_edges.push(edge("lens_link", &source, &target));
            }
        }
    }
    for journal in super::journal::list(tx, loupist)?
        .into_iter()
        .filter(|j| !j.archived)
    {
        generated = generated.max(journal.updated_at_ms);
        for entity in &journal.entities {
            if rank_of.contains_key(entity.as_str()) && !non_entity_nodes.contains_key(entity) {
                let mut about = edge("about", &journal.journal_id, entity);
                about.first_seen_at_ms = Some(journal.created_at_ms);
                non_claim_edges.push(about);
            }
        }
        non_entity_nodes.insert(
            journal.journal_id.clone(),
            KnowledgeMapNode {
                id: journal.journal_id.clone(),
                kind: "journal".into(),
                label: journal.judgment,
                local_names: Vec::new(),
                origin: None,
                entity_kind: None,
                category_override: None,
                kind_labels: None,
                degree: 0,
                first_seen_at_ms: Some(journal.created_at_ms),
                record_id: Some(journal.journal_id),
                archived: Some(false),
                watched: false,
                learned_at_ms: None,
                learned_rationale: None,
                learning_publication: None,
            },
        );
    }
    let (applications, application_total) =
        applications_with_entity_check(tx, loupist, &non_entity_nodes, &mut generated, |entity| {
            rank_of.contains_key(entity) && !non_entity_nodes.contains_key(entity)
        })?;
    non_claim_edges.extend(applications);
    let mut extra_entity_degree = HashMap::<String, u32>::new();
    for e in &non_claim_edges {
        for id in BTreeSet::from([e.source.as_str(), e.target.as_str()]) {
            if let Some(node) = non_entity_nodes.get_mut(id) {
                node.degree += 1;
            } else if rank_of.contains_key(id) {
                *extra_entity_degree.entry(id.to_owned()).or_default() += 1;
            }
        }
    }

    // 4. Compute exact per-kind totals without materializing all World nodes/claims.
    let mut counts = BTreeMap::new();
    for kind in [
        "entity",
        "lens_perspective",
        "lens_method",
        "lens_principle",
        "lens_subject",
        "lens_idea",
        "claim",
        "fact",
        "lens_link",
        "applies_to",
        "journal",
        "about",
    ] {
        let total = match kind {
            "entity" => entity_total,
            "claim" => claim_total,
            "fact" => fact_total,
            "applies_to" => application_total,
            _ => {
                (non_entity_nodes.values().filter(|n| n.kind == kind).count()
                    + non_claim_edges.iter().filter(|e| e.kind == kind).count())
                    as u32
            }
        };
        counts.insert(
            kind.into(),
            KnowledgeMapCount {
                total,
                shown: 0,
                truncated: false,
            },
        );
    }

    // 5. Select up to `limit` nodes and up to 2,000 claims in exact `(rank(e), e.id)` order.
    let mut chosen = BTreeSet::new();
    for id in &watched {
        if chosen.len() < limit {
            chosen.insert(id.clone());
        }
    }
    for kind in [
        "lens_perspective",
        "lens_principle",
        "lens_method",
        "lens_subject",
        "lens_idea",
        "journal",
    ] {
        for node in non_entity_nodes.values().filter(|n| n.kind == kind) {
            if chosen.len() < limit {
                chosen.insert(node.id.clone());
            }
        }
    }

    let mut seen_claims = HashSet::<String>::new();
    let mut deferred = BTreeMap::<usize, Vec<ClaimEdgeCandidate>>::new();
    let mut selected_claims = Vec::<ClaimEdgeCandidate>::new();
    let mut r_done: Option<usize> = None;

    // Phase A: sweep hubs in degree rank order while at least 2 slots remain.
    // `ranked` is sorted descending by multi-node claim degree, so the first zero-degree
    // node ends all possible multi-node incident expansion.
    for (r, (node_id, degree)) in ranked.iter().enumerate() {
        if *degree == 0 || selected_claims.len() == 2000 || chosen.len() + 2 > limit {
            break;
        }
        let mut batch = deferred.remove(&r).unwrap_or_default();
        for cand in expand_incident_claims(tx, record_id, node_id, &rank_of, &mut seen_claims)? {
            if cand.r_lo == r {
                batch.push(cand);
            } else if cand.r_lo > r {
                deferred.entry(cand.r_lo).or_default().push(cand);
            }
        }
        batch.sort();
        for cand in batch {
            if selected_claims.len() == 2000 {
                break;
            }
            let added: BTreeSet<&str> = [cand.source.as_str(), cand.target.as_str()]
                .into_iter()
                .filter(|id| {
                    !chosen.contains(*id)
                        && (rank_of.contains_key(*id) || non_entity_nodes.contains_key(*id))
                })
                .collect();
            if chosen.len() + added.len() <= limit {
                for id in added {
                    chosen.insert(id.to_owned());
                }
                selected_claims.push(cand);
            }
        }
        r_done = Some(r);
    }

    // Phase B: when <= 1 node slot remains, every acceptable remaining edge must touch `chosen`.
    if selected_claims.len() < 2000 && chosen.len() + 2 > limit {
        let mut heap = BinaryHeap::<Reverse<ClaimEdgeCandidate>>::new();
        let after_r = |r_lo: usize| r_done.is_none_or(|rd| r_lo > rd);
        let touches_chosen = |cand: &ClaimEdgeCandidate, chosen: &BTreeSet<String>| {
            if chosen.len() >= limit {
                chosen.contains(&cand.source) && chosen.contains(&cand.target)
            } else {
                chosen.contains(&cand.source) || chosen.contains(&cand.target)
            }
        };
        for (_, items) in deferred {
            for cand in items {
                if after_r(cand.r_lo) && touches_chosen(&cand, &chosen) {
                    heap.push(Reverse(cand));
                }
            }
        }
        let unvisited_chosen: Vec<String> = chosen
            .iter()
            .filter(|id| {
                rank_of
                    .get(id.as_str())
                    .is_some_and(|&rank| after_r(rank) && ranked[rank].1 > 0)
            })
            .cloned()
            .collect();
        for node_id in &unvisited_chosen {
            for cand in expand_incident_claims(tx, record_id, node_id, &rank_of, &mut seen_claims)?
            {
                if after_r(cand.r_lo) && touches_chosen(&cand, &chosen) {
                    heap.push(Reverse(cand));
                }
            }
        }
        while selected_claims.len() < 2000 {
            let Some(Reverse(cand)) = heap.pop() else {
                break;
            };
            let added: Vec<String> = [cand.source.as_str(), cand.target.as_str()]
                .into_iter()
                .filter(|id| {
                    !chosen.contains(*id)
                        && (rank_of.contains_key(*id) || non_entity_nodes.contains_key(*id))
                })
                .map(str::to_owned)
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            if chosen.len() + added.len() <= limit {
                let mut newly_added = None;
                for id in added {
                    if chosen.insert(id.clone()) && rank_of.contains_key(id.as_str()) {
                        newly_added = Some(id);
                    }
                }
                let accepted_key = (cand.r_lo, cand.r_hi, cand.edge_id.clone());
                selected_claims.push(cand);
                if let Some(new_node) = newly_added {
                    // `chosen` just filled the final slot: any new edge through `new_node`
                    // must have both endpoints in `chosen` and sort strictly after `accepted_key`.
                    for extra in expand_incident_claims(
                        tx,
                        record_id,
                        &new_node,
                        &rank_of,
                        &mut seen_claims,
                    )? {
                        if after_r(extra.r_lo)
                            && chosen.contains(&extra.source)
                            && chosen.contains(&extra.target)
                            && (extra.r_lo, extra.r_hi, extra.edge_id.as_str())
                                > (accepted_key.0, accepted_key.1, accepted_key.2.as_str())
                        {
                            heap.push(Reverse(extra));
                        }
                    }
                }
            }
        }
    }

    for (id, _) in &ranked {
        if chosen.len() >= limit {
            break;
        }
        chosen.insert(id.clone());
    }

    // 6. Query facts for chosen entities only (partial covering index, zero body_json parse).
    let chosen_entity_ids: Vec<String> = chosen
        .iter()
        .filter(|id| rank_of.contains_key(id.as_str()) && !non_entity_nodes.contains_key(*id))
        .cloned()
        .collect();
    let mut fact_candidates = Vec::<(String, String, String, ClaimStatus, Option<i64>)>::new();
    for chunk in chosen_entity_ids.chunks(SQL_IN_CHUNK) {
        let sql = format!(
            "SELECT claim_id, source_node_id, relation, status, recorded_at_ms
             FROM knowledge_world_claims
             WHERE world_record_id = ?1 AND endpoint_count = 1 AND source_node_id IN ({})",
            placeholders(2, chunk.len())
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params_vec.push(&record_id);
        for id in chunk {
            params_vec.push(id);
        }
        let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<i64>>(4)?,
            ))
        })?;
        for row in rows {
            let (claim_id, source, relation, status_str, recorded_at_ms) = row?;
            fact_candidates.push((
                claim_id,
                source,
                relation,
                ClaimStatus::parse(&status_str)?,
                recorded_at_ms,
            ));
        }
    }

    // 7. Batch-lookup claim_added first-seen times for selected claims and candidate facts.
    let mut claim_ids_for_first: Vec<&str> = selected_claims
        .iter()
        .map(|c| c.claim_id.as_str())
        .chain(fact_candidates.iter().map(|f| f.0.as_str()))
        .collect();
    claim_ids_for_first.sort_unstable();
    claim_ids_for_first.dedup();
    let (claim_first, claim_last_changed) = batch_claim_times(tx, loupist, &claim_ids_for_first)?;

    let mut fact_edges: Vec<KnowledgeMapEdge> = fact_candidates
        .into_iter()
        .map(|(claim_id, source, relation, status, recorded_at_ms)| {
            let at = claim_first.get(&claim_id).copied().or(recorded_at_ms);
            let last_changed = claim_last_changed.get(&claim_id).copied();
            let mut e = edge("fact", &source, &source);
            e.id = claim_id;
            e.relation = Some(relation);
            e.status = Some(status);
            e.first_seen_at_ms = at;
            e.last_changed_at_ms = last_changed;
            e
        })
        .collect();
    fact_edges.sort_by(|a, b| {
        Reverse(a.first_seen_at_ms)
            .cmp(&Reverse(b.first_seen_at_ms))
            .then_with(|| a.id.cmp(&b.id))
    });
    fact_edges.truncate(2000);

    // 8. Hydrate only the <= `limit` chosen entities, their first-seen times, and custom origins.
    let mut chosen_graph_nodes = load_world_nodes_by_ids(tx, record_id, &chosen_entity_ids)?;
    super::world_entity_corrections::authenticate_world(tx, record_id, &mut chosen_graph_nodes)?;
    let chosen_entity_refs: Vec<&str> = chosen_entity_ids.iter().map(String::as_str).collect();
    let entity_first = batch_first_seen(tx, loupist, "entity_added", &chosen_entity_refs)?;
    let missing_entity_first: Vec<&str> = chosen_entity_refs
        .iter()
        .copied()
        .filter(|id| !entity_first.contains_key(*id))
        .collect();
    let mut incident_first = HashMap::<String, i64>::new();
    for chunk in missing_entity_first.chunks(SQL_IN_CHUNK) {
        let sql = format!(
            "SELECT ep.node_id, MIN(c.recorded_at_ms)
             FROM knowledge_world_claim_endpoints ep INDEXED BY knowledge_world_claim_endpoints_by_node
             JOIN knowledge_world_claims c
               ON c.world_record_id = ep.world_record_id AND c.claim_id = ep.claim_id
             WHERE ep.world_record_id = ?1 AND ep.node_id IN ({}) AND c.recorded_at_ms IS NOT NULL
             GROUP BY ep.node_id",
            placeholders(2, chunk.len())
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params_vec.push(&record_id);
        for id in chunk {
            params_vec.push(id);
        }
        let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, at) = row?;
            incident_first.insert(id, at);
        }
    }

    let mut custom_origins =
        BTreeMap::<String, crate::custom_connections::taint::CustomOrigin>::new();
    if !chosen_entity_ids.is_empty() {
        let has_custom_origins: bool = tx.query_row(
            "SELECT EXISTS(
                 SELECT 1
                 FROM knowledge_sources s
                 JOIN knowledge_records r ON r.record_id = s.record_id
                 WHERE r.owner_loupist_id = ?1 AND s.origin_json IS NOT NULL
             )",
            [loupist],
            |row| row.get(0),
        )?;
        if has_custom_origins {
            let mut selected_evidence = Vec::<(String, String, String)>::new();
            let mut needed_spans = BTreeSet::<String>::new();
            for chunk in chosen_entity_ids.chunks(SQL_IN_CHUNK) {
                let sql = format!(
                    "SELECT ep.node_id, ev.claim_id, ev.span_id
                     FROM knowledge_world_claim_endpoints ep INDEXED BY knowledge_world_claim_endpoints_by_node
                     JOIN knowledge_world_claim_evidence ev
                       ON ev.world_record_id = ep.world_record_id AND ev.claim_id = ep.claim_id
                     WHERE ep.world_record_id = ?1 AND ep.node_id IN ({})",
                    placeholders(2, chunk.len())
                );
                let mut stmt = tx.prepare(&sql)?;
                let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
                params_vec.push(&record_id);
                for id in chunk {
                    params_vec.push(id);
                }
                let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?;
                for row in rows {
                    let (node_id, claim_id, span_id) = row?;
                    needed_spans.insert(span_id.clone());
                    selected_evidence.push((node_id, claim_id, span_id));
                }
            }
            if !needed_spans.is_empty() {
                let span_list: Vec<String> = needed_spans.into_iter().collect();
                let mut parsed_sources =
                    HashMap::<String, crate::custom_connections::taint::CustomOrigin>::new();
                let mut origins =
                    BTreeMap::<String, crate::custom_connections::taint::CustomOrigin>::new();
                for chunk in span_list.chunks(SQL_IN_CHUNK) {
                    let sql = format!(
                        "SELECT p.span_id, s.record_id, s.origin_json
                         FROM knowledge_sources s
                         JOIN knowledge_records r ON r.record_id = s.record_id
                         JOIN knowledge_source_spans p ON p.record_id = s.record_id
                         WHERE r.owner_loupist_id = ?1
                           AND s.origin_json IS NOT NULL
                           AND p.span_id IN ({})
                         ORDER BY p.span_id",
                        placeholders(2, chunk.len())
                    );
                    let mut stmt = tx.prepare(&sql)?;
                    let mut params_vec: Vec<&dyn rusqlite::ToSql> =
                        Vec::with_capacity(chunk.len() + 1);
                    params_vec.push(&loupist);
                    for span in chunk {
                        params_vec.push(span);
                    }
                    let rows = stmt.query_map(rusqlite::params_from_iter(params_vec), |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    })?;
                    for row in rows {
                        let (span_id, source_record_id, json) = row?;
                        let origin = if let Some(cached) = parsed_sources.get(&source_record_id) {
                            cached.clone()
                        } else {
                            let parsed = serde_json::from_str::<
                                crate::custom_connections::taint::CustomOrigin,
                            >(&json)?;
                            parsed_sources.insert(source_record_id, parsed.clone());
                            parsed
                        };
                        origins.insert(span_id, origin);
                    }
                }
                let mut per_node_claim = BTreeMap::<
                    String,
                    (String, crate::custom_connections::taint::CustomOrigin),
                >::new();
                for (node_id, claim_id, span_id) in selected_evidence {
                    let Some(origin) = origins.get(&span_id) else {
                        continue;
                    };
                    match per_node_claim.get_mut(&node_id) {
                        None => {
                            per_node_claim.insert(node_id, (claim_id, origin.clone()));
                        }
                        Some((best_claim, best_origin)) => {
                            if claim_id < *best_claim
                                || (claim_id == *best_claim
                                    && origin.connection_id < best_origin.connection_id)
                            {
                                *best_claim = claim_id;
                                *best_origin = origin.clone();
                            }
                        }
                    }
                }
                for (node_id, (_, origin)) in per_node_claim {
                    custom_origins.insert(node_id, origin);
                }
            }
        }
    }

    // 9. Assemble final nodes & edges in exact deterministic order.
    let mut final_nodes = BTreeMap::<String, KnowledgeMapNode>::new();
    for node in chosen_graph_nodes {
        let (category_override, kind_labels) = extension_marks(extension, &node.kind);
        let claim_degree = rank_of
            .get(node.id.as_str())
            .map(|&index| ranked[index].1)
            .unwrap_or(0);
        let extra = extra_entity_degree.get(&node.id).copied().unwrap_or(0);
        final_nodes.insert(
            node.id.clone(),
            KnowledgeMapNode {
                origin: custom_origins.get(&node.id).cloned(),
                id: node.id.clone(),
                kind: "entity".into(),
                label: node.name.clone(),
                local_names: local_names(super::identity::spellings(&node).skip(1)),
                entity_kind: Some(node.kind.clone()),
                category_override,
                kind_labels,
                degree: claim_degree + extra,
                first_seen_at_ms: entity_first
                    .get(&node.id)
                    .copied()
                    .or_else(|| incident_first.get(&node.id).copied()),
                record_id: None,
                archived: None,
                watched: watched.contains(&node.id),
                learned_at_ms: None,
                learned_rationale: None,
                learning_publication: None,
            },
        );
    }
    for (id, node) in non_entity_nodes {
        if chosen.contains(&id) {
            final_nodes.insert(id, node);
        }
    }
    let nodes: Vec<KnowledgeMapNode> = final_nodes.into_values().collect();
    let mut edges: Vec<KnowledgeMapEdge> = non_claim_edges
        .into_iter()
        .filter(|e| chosen.contains(&e.source) && chosen.contains(&e.target))
        .collect();
    for cand in selected_claims {
        if chosen.contains(&cand.source) && chosen.contains(&cand.target) {
            let at = claim_first
                .get(&cand.claim_id)
                .copied()
                .or(cand.recorded_at_ms);
            let mut e = edge("claim", &cand.source, &cand.target);
            e.id = cand.edge_id;
            e.relation = Some(cand.relation);
            e.status = Some(cand.status);
            e.first_seen_at_ms = at;
            e.last_changed_at_ms = claim_last_changed.get(&cand.claim_id).copied();
            edges.push(e);
        }
    }
    edges.extend(fact_edges);
    edges.sort_by(|a, b| (&a.kind, &a.id).cmp(&(&b.kind, &b.id)));
    for node in &nodes {
        counts.get_mut(&node.kind).expect("node kind").shown += 1;
    }
    for e in &edges {
        counts.get_mut(&e.kind).expect("edge kind").shown += 1;
    }
    for count in counts.values_mut() {
        count.truncated = count.shown < count.total;
    }
    Ok(KnowledgeMap {
        nodes,
        edges,
        unmatched_watchlist,
        counts,
        world_revision_id: Some(revision_id.to_owned()),
        generated_at_ms: generated,
        as_of_report: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{params, Connection};
    use serde_json::json;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(&crate::knowledge::embedded_ddl()).unwrap();
        db.execute_batch(
            "CREATE TABLE app_settings (
                id TEXT PRIMARY KEY NOT NULL,
                data_json TEXT NOT NULL
            ) STRICT;",
        )
        .unwrap();
        db
    }
    fn fixture(n: usize, claims: usize) -> WorldSnapshotBody {
        serde_json::from_value(json!({
            "nodes":(0..n).map(|i|json!({"id":format!("n{i:05}"),"name":format!("Company {i}"),"aliases":[format!("T{i}")],"description":"","kind":"company","sourceRole":"entity","properties":if i==n-1 {json!({"ticker":"LAST"})}else{json!({})}})).collect::<Vec<_>>(),
            "claims":(0..claims).map(|i|json!({"id":format!("c{i:05}"),"proposition":"supplies","attribution":"source","relation":"supplies","endpoints":[{"nodeId":format!("n{:05}",i%n),"role":"subject"},{"nodeId":format!("n{:05}",(i+1)%n),"role":"object"}],"qualifiers":[],"evidence":[],"status":"active","recordedAtMs":100+i as i64,"publicationTime":null,"effectiveTime":null,"validAt":null,"invalidAt":null,"expiredAt":null})).collect::<Vec<_>>(),"annotations":[]
        })).unwrap()
    }
    fn world(tx: &Transaction<'_>, body: &WorldSnapshotBody) {
        tx.execute(
            "INSERT INTO knowledge_records VALUES ('world','world','loupist-a','World',1)",
            [],
        )
        .unwrap();
        tx.execute("INSERT INTO knowledge_record_revisions VALUES ('revision','world','digest','{}','[]',1)",[]).unwrap();
        tx.execute(
            "INSERT INTO knowledge_record_heads VALUES ('world','revision')",
            [],
        )
        .unwrap();
        tx.execute("INSERT INTO knowledge_world_snapshots VALUES ('snapshot','world','revision','digest',?1,1)",[serde_json::to_string(body).unwrap()]).unwrap();
    }
    fn lens(tx: &Transaction<'_>, id: &str, perspective: bool) {
        tx.execute(
            "INSERT INTO knowledge_records VALUES (?1,'lens','loupist-a',?1,50)",
            [id],
        )
        .unwrap();
        tx.execute("INSERT INTO knowledge_lens_metadata(record_id,loupist_id,title,title_fold,kind,updated_at_ms) VALUES (?1,'loupist-a',?1,?1,?2,60)",params![id, if perspective {"perspective"} else {"method"}]).unwrap();
    }
    fn event(tx: &Transaction<'_>, kind: &str, id: &str, at: i64) {
        tx.execute("INSERT INTO knowledge_growth_events(event_id,loupist_id,at_ms,kind,record_id,subject_id,actor,summary) VALUES (?1,'loupist-a',?2,?3,?4,?4,'import','added')",params![format!("{kind}-{id}-{at}"),at,kind,id]).unwrap();
    }
    fn item(symbol: &str, name: Option<&str>) -> MapContextItem {
        MapContextItem {
            asset_id: crate::knowledge::assets::asset_id(symbol, "NASDAQ"),
            symbol: symbol.into(),
            market: "NASDAQ".into(),
            display_name: name.map(str::to_owned),
        }
    }
    fn request(limit: Option<u32>) -> KnowledgeMapQuery {
        KnowledgeMapQuery {
            loupist_id: "loupist-a".into(),
            max_nodes: limit,
            as_of: None,
        }
    }
    fn applied(tx: &Transaction<'_>, turn: &str, id: &str, at: i64, ids: &[String]) {
        for node in ids {
            tx.execute("INSERT OR IGNORE INTO knowledge_lens_anchors(loupist_id,record_id,role,node_id,name_fold,turn_id,created_at_ms) VALUES ('loupist-a',?1,'applied',?2,'',?3,?4)",params![id,node,turn,at]).unwrap();
        }
    }

    #[test]
    fn bounds_force_personal_entities_and_report_unmatched_without_financial_values() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        world(&tx, &fixture(50, 20));
        lens(&tx, "method", false);
        let context = MapContext {
            watchlist: vec![item("last", None), item("missing", None)],
            updated_at_ms: 900,
        };
        let map = query(&tx, &request(Some(5)), &context).unwrap();
        assert_eq!(map.nodes.len(), 5);
        assert!(map.nodes.iter().any(|n| n.id == "n00049" && n.watched));
        assert_eq!(map.unmatched_watchlist, vec![item("missing", None)]);
        assert_eq!(map.counts["entity"].total, 50);
        assert!(map.counts["entity"].truncated);
        assert!(map
            .edges
            .iter()
            .all(|e| map.nodes.iter().any(|n| n.id == e.source)
                && map.nodes.iter().any(|n| n.id == e.target)));
        let json = serde_json::to_value(&map).unwrap();
        fn assert_no_finances(value: &serde_json::Value) {
            match value {
                serde_json::Value::Object(object) => {
                    for (key, value) in object {
                        assert!(![
                            "quantity",
                            "value",
                            "marketValue",
                            "costBasis",
                            "positionSize",
                            "targetWeight"
                        ]
                        .contains(&key.as_str()));
                        assert_no_finances(value)
                    }
                }
                serde_json::Value::Array(values) => {
                    for value in values {
                        assert_no_finances(value)
                    }
                }
                _ => {}
            }
        }
        assert_no_finances(&json);
        assert_eq!(map.generated_at_ms, 900);
        assert!(query(&tx, &request(Some(1501)), &context).is_err());
        assert!(query(&tx, &request(Some(0)), &context).is_err());
        let overflow = query(&tx, &request(Some(1)), &context).unwrap();
        assert_eq!(overflow.nodes.len(), 1);
        assert!(overflow.nodes[0].watched);
    }

    #[test]
    fn replay_uses_events_then_incident_claims_and_record_creation() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        world(&tx, &fixture(4, 2));
        lens(&tx, "method", false);
        lens(&tx, "perspective", true);
        tx.execute(
            "UPDATE knowledge_lens_metadata SET archived_at_ms=55 WHERE record_id='method'",
            [],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO knowledge_lens_links VALUES ('loupist-a','method','perspective')",
            [],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO knowledge_lens_links VALUES ('loupist-a','method','n00000')",
            [],
        )
        .unwrap();
        event(&tx, "entity_added", "n00000", 20);
        event(&tx, "entity_added", "n00000", 10);
        event(&tx, "claim_added", "c00000", 30);
        event(&tx, "claim_added", "c00000", 40);
        event(&tx, "lens_created", "method", 45);
        let map = query(&tx, &request(None), &MapContext::default()).unwrap();
        let at = |id: &str| {
            map.nodes
                .iter()
                .find(|n| n.id == id)
                .unwrap()
                .first_seen_at_ms
        };
        assert_eq!(at("n00000"), Some(10));
        assert_eq!(at("n00001"), Some(100));
        assert_eq!(at("n00002"), Some(101));
        assert_eq!(at("n00003"), None);
        assert_eq!(at("method"), Some(45));
        assert_eq!(
            map.nodes
                .iter()
                .find(|n| n.id == "method")
                .unwrap()
                .archived,
            Some(true)
        );
        let links = map
            .edges
            .iter()
            .filter(|e| e.kind == "lens_link")
            .collect::<Vec<_>>();
        assert_eq!(links.len(), 1);
        assert_eq!(
            (&links[0].source, &links[0].target),
            (&"method".to_owned(), &"perspective".to_owned())
        );

        assert_eq!(at("perspective"), Some(50));
        assert_eq!(
            map.edges
                .iter()
                .find(|e| e.id == "c00000")
                .unwrap()
                .first_seen_at_ms,
            Some(30)
        );
        assert_eq!(
            map.edges
                .iter()
                .find(|e| e.id == "c00001")
                .unwrap()
                .first_seen_at_ms,
            Some(101)
        );
        let foreign = query(
            &tx,
            &KnowledgeMapQuery {
                loupist_id: "loupist-b".into(),
                max_nodes: None,
                as_of: None,
            },
            &MapContext::default(),
        )
        .unwrap();
        assert!(foreign.nodes.is_empty());
        assert!(foreign.world_revision_id.is_none());
    }

    #[test]
    fn wave0b_publication_is_shared_with_lens_and_cut_off_before_ordering() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("world.sqlite3");
        let mut db = Connection::open(&path).unwrap();
        db.execute_batch(&crate::knowledge::embedded_ddl()).unwrap();
        db.execute_batch("CREATE TABLE app_settings (id TEXT PRIMARY KEY NOT NULL, data_json TEXT NOT NULL) STRICT;").unwrap();
        let tx = db.transaction().unwrap();
        lens(&tx, "method", false);
        lens(&tx, "unrelated", false);
        let publish = |id: &str, owner: &str, record: &str, status: &str, finish: i64| {
            tx.execute(
                "INSERT INTO knowledge_learning_reviews(review_id,loupist_id,lens_record_id,world_job_id,status,rationale,evidence_count,created_at_ms,finished_at_ms,through_event,settings_json,call_budget)
                 VALUES (?1,?2,?3,'',?4,?1,2,60,?5,0,'{}',1)",
                params![id, owner, record, status, finish],
            ).unwrap();
        };
        publish("first", "loupist-a", "method", "created", 100);
        publish("refined-a", "loupist-a", "method", "refined", 300);
        publish("refined-z", "loupist-a", "method", "refined", 300);
        publish("failed", "loupist-a", "method", "failed", 350);
        for i in 0..205 {
            publish(
                &format!("other-{i:03}"),
                "loupist-a",
                "unrelated",
                "refined",
                500 + i,
            );
        }
        tx.commit().unwrap();
        drop(db);

        let mut reopened = Connection::open(path).unwrap();
        let tx = reopened.transaction().unwrap();
        let empty_world = fixture(0, 0);
        for (cutoff, expected) in [
            (70, None),
            (200, Some(("first", 100))),
            (400, Some(("refined-z", 300))),
        ] {
            let known = |at| at <= cutoff;
            let map = query_as_of(
                &tx,
                &request(None),
                &MapContext::default(),
                Some(MapAsOf {
                    world: empty_world.clone(),
                    recorded: &known,
                    recorded_through_ms: cutoff,
                }),
            )
            .unwrap();
            let node = map.nodes.iter().find(|node| node.id == "method").unwrap();
            let selected = super::super::learning::latest_publication(
                &tx,
                "loupist-a",
                "method",
                Some(cutoff),
            )
            .unwrap();
            assert_eq!(node.learning_publication, selected);
            assert_eq!(
                selected
                    .as_ref()
                    .map(|item| (item.review_id.as_str(), item.finished_at_ms)),
                expected
            );
            assert_eq!(node.learned_at_ms, expected.map(|(_, at)| at));
        }
        let map = query(&tx, &request(None), &MapContext::default()).unwrap();
        let live = super::super::learning::latest_publication(&tx, "loupist-a", "method", None)
            .unwrap()
            .unwrap();
        assert_eq!(
            map.nodes
                .iter()
                .find(|node| node.id == "method")
                .unwrap()
                .learning_publication
                .as_ref(),
            Some(&live)
        );
        assert_eq!(live.review_id, "refined-z");
        assert_eq!(live.rationale, "refined-z");
        assert_eq!(live.evidence_count, 2);
        assert!(
            super::super::learning::latest_publication(&tx, "loupist-b", "method", None)
                .unwrap()
                .is_none()
        );
        let mut controls = super::super::memory_controls::load(&tx, "loupist-a").unwrap();
        controls.removed.insert("method".into());
        super::super::memory_controls::save(&tx, "loupist-a", &controls).unwrap();
        for cutoff in [None, Some(200)] {
            assert!(
                super::super::learning::latest_publication(&tx, "loupist-a", "method", cutoff)
                    .unwrap()
                    .is_none()
            );
        }
        assert!(query(&tx, &request(None), &MapContext::default())
            .unwrap()
            .nodes
            .iter()
            .all(|node| node.id != "method"));
    }

    #[test]
    fn applications_count_distinct_turns_exclude_perspective_and_keep_top_thirty() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        world(&tx, &fixture(42, 0));
        lens(&tx, "method", false);
        lens(&tx, "perspective", true);
        let ids = (0..40).map(|i| format!("n{i:05}")).collect::<Vec<_>>();
        applied(&tx, "turn-1", "method", 100, &ids);
        applied(&tx, "turn-1", "method", 105, &ids);
        applied(&tx, "turn-1", "perspective", 90, &ids);
        applied(&tx, "turn-2", "method", 200, &["n00039".into()]);
        applied(&tx, "turn-3", "perspective", 300, &["n00041".into()]);
        let map = query(&tx, &request(None), &MapContext::default()).unwrap();
        let applications = map
            .edges
            .iter()
            .filter(|e| e.kind == "applies_to")
            .collect::<Vec<_>>();
        assert_eq!(applications.len(), 30);
        assert!(applications.iter().all(|e| e.source == "method"));
        let heavy = applications.iter().find(|e| e.target == "n00039").unwrap();
        assert_eq!(heavy.weight, Some(2));
        assert_eq!(heavy.first_seen_at_ms, Some(100));
        assert!(applications.iter().any(|e| e.target == "n00028"));
        assert!(!applications.iter().any(|e| e.target == "n00029"));
        assert!(applications
            .iter()
            .filter(|e| e.target != "n00039")
            .all(|e| e.weight == Some(1)));
        assert_eq!(map.counts["applies_to"].total, 40);
        assert!(map.counts["applies_to"].truncated);
    }

    #[test]
    fn serialization_is_identical_across_reads_and_snapshot_ordering() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        let body = fixture(80, 150);
        world(&tx, &body);
        lens(&tx, "method", false);
        let first =
            serde_json::to_vec(&query(&tx, &request(Some(20)), &MapContext::default()).unwrap())
                .unwrap();
        let second =
            serde_json::to_vec(&query(&tx, &request(Some(20)), &MapContext::default()).unwrap())
                .unwrap();
        assert_eq!(first, second);
        let mut other = database();
        let tx2 = other.transaction().unwrap();
        let mut reversed = body;
        reversed.nodes.reverse();
        reversed.claims.reverse();
        world(&tx2, &reversed);
        lens(&tx2, "method", false);
        assert_eq!(
            first,
            serde_json::to_vec(&query(&tx2, &request(Some(20)), &MapContext::default()).unwrap())
                .unwrap()
        );
    }

    #[test]
    fn local_names_keep_non_latin_aliases_and_skip_other_nodes() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        let hangul: String = "가".repeat(81);
        let body = serde_json::from_value(json!({
            "nodes": [
                {"id":"hanbit","name":"Hanbit Battery","aliases":["412340","한빛배터리","Hanbit"],"description":"","kind":"Organization","sourceRole":"entity","properties":{}},
                {"id":"trimmed","name":"Trimmed","aliases":[hangul, "  서울  ","Hanbit","도쿄","베를린","파리"],"description":"","kind":"Place","sourceRole":"entity","properties":{}}
            ],
            "claims": [],
            "annotations": []
        })).unwrap();
        world(&tx, &body);
        lens(&tx, "method", false);
        let map = query(&tx, &request(None), &MapContext::default()).unwrap();
        let names = |id: &str| &map.nodes.iter().find(|n| n.id == id).unwrap().local_names;
        assert_eq!(names("hanbit"), &["한빛배터리".to_string()]);
        let trimmed = names("trimmed");
        assert!(trimmed.len() < 6 && trimmed[0].chars().count() < 81);
        assert!(trimmed
            .iter()
            .all(|name| name != "Hanbit" && name == name.trim()));
        assert!(names("method").is_empty());
    }

    /// Build a synthetic mirrored World matching the Item 131 audit fixture:
    /// `node_count` entities, `claim_count` claims (80% relationships + 20% facts),
    /// `followed_count` watched assets, and growth events (including `recent_names`
    /// added within the past 7 days).
    fn scale_fixture(
        node_count: usize,
        claim_count: usize,
        followed_count: usize,
        recent_names: usize,
        recent_followed_claims: usize,
    ) -> (Connection, String, String, MapContext, i64) {
        let now_ms: i64 = 1_790_000_000_000;
        let old_ms: i64 = now_ms - 30 * 86_400_000;
        let recent_ms: i64 = now_ms - 2 * 86_400_000;
        let world_id = format!("rec_{}", "a".repeat(32));
        let rev_id = format!("rev_{}", "b".repeat(32));
        let src_id = format!("rec_{}", "f".repeat(32));
        let src_rev_id = format!("rev_{}", "e".repeat(32));
        let cap_id = format!("cap_{}", "c".repeat(31));
        let rep_id = format!("rep_{}", "d".repeat(31));
        let span_old = format!("spn_{}", "1".repeat(32));
        let span_new = format!("spn_{}", "2".repeat(32));

        let mut nodes = Vec::with_capacity(node_count);
        let mut watchlist = Vec::with_capacity(followed_count);
        for i in 0..node_count {
            let mut properties = BTreeMap::new();
            let ticker = format!("SYM{i:04}");
            if i < followed_count {
                properties.insert("ticker".into(), json!(ticker));
                watchlist.push(item(&ticker, Some(&format!("Followed Asset {i}"))));
            }
            nodes.push(GraphNode {
                id: format!("n{i:05}"),
                name: if i < followed_count {
                    format!("Followed Asset {i}")
                } else {
                    format!("Entity {i} Holdings")
                },
                aliases: if i % 5 == 0 {
                    vec![format!("자산{i}"), ticker]
                } else {
                    vec![ticker]
                },
                description: format!("Research entity profile {i}"),
                kind: if i % 10 == 0 {
                    "Person".into()
                } else {
                    "Organization".into()
                },
                source_role: "entity".into(),
                properties,
            });
        }

        let mut claims = Vec::with_capacity(claim_count);
        for i in 0..claim_count {
            let is_fact = i % 5 == 4;
            let is_recent_followed = i < recent_followed_claims;
            let src_idx = if is_recent_followed {
                i % followed_count
            } else if i < claim_count / 2 {
                // Hub-heavy core so ranking exercises top-degree selection.
                i % (node_count / 5).max(1)
            } else {
                i % node_count
            };
            let dst_idx = (src_idx + 1 + (i * 13) % (node_count - 1).max(1)) % node_count;
            let span = if is_recent_followed || i >= claim_count * 4 / 5 {
                &span_new
            } else {
                &span_old
            };
            let recorded_at = if span == &span_new {
                recent_ms + i as i64
            } else {
                old_ms + i as i64
            };
            let endpoints = if is_fact {
                vec![crate::knowledge::ClaimEndpoint {
                    node_id: format!("n{src_idx:05}"),
                    role: "subject".into(),
                }]
            } else {
                vec![
                    crate::knowledge::ClaimEndpoint {
                        node_id: format!("n{src_idx:05}"),
                        role: "subject".into(),
                    },
                    crate::knowledge::ClaimEndpoint {
                        node_id: format!("n{dst_idx:05}"),
                        role: "object".into(),
                    },
                ]
            };
            claims.push(GraphClaim {
                id: format!("c{i:05}"),
                proposition: if is_fact {
                    format!("Entity {src_idx} reported margin {}%", 10 + (i % 40))
                } else {
                    format!("Entity {src_idx} supplies Entity {dst_idx}")
                },
                attribution: "Synthetic filing".into(),
                relation: if is_fact {
                    "REPORTS".into()
                } else {
                    "SUPPLIES".into()
                },
                endpoints,
                qualifiers: Vec::new(),
                evidence: vec![crate::knowledge::EvidenceBinding {
                    span_id: span.clone(),
                    role: crate::knowledge::BindingRole::Supports,
                    attribution: "Synthetic filing".into(),
                    figure_check: None,
                    passage: None,
                }],
                status: ClaimStatus::Active,
                recorded_at_ms: Some(recorded_at),
                publication_time: Some(crate::knowledge::TimePoint {
                    value: Some(if span == &span_new {
                        "2026-06-10".into()
                    } else {
                        "2026-01-15".into()
                    }),
                    precision: crate::knowledge::TimePrecision::Date,
                    approximate: false,
                }),
                effective_time: None,
                valid_at: None,
                invalid_at: None,
                expired_at: None,
            });
        }

        let body = WorldSnapshotBody {
            nodes,
            claims,
            annotations: Vec::new(),
            relation_vocabulary: Vec::new(),
            temporal: Default::default(),
        };
        let snapshot_val = serde_json::to_value(&body).unwrap();
        let snapshot_json =
            crate::knowledge::canonicalize_json_text(&snapshot_val.to_string()).unwrap();
        let deps = vec![crate::knowledge::EvidenceRevision {
            record_id: src_id.clone(),
            revision_digest: "src-digest".into(),
            role: crate::knowledge::DependencyRole::WorldSource,
        }];
        let dep_json = serde_json::to_string(&deps).unwrap();
        let rev_doc = json!({
            "formatVersion": 1,
            "kind": "world",
            "payload": snapshot_val,
            "dependencies": deps,
        });
        let world_digest = crate::util::sha256(
            crate::knowledge::canonicalize_json_text(&rev_doc.to_string())
                .unwrap()
                .as_bytes(),
        );

        let mut db = database();
        {
            let tx = db.transaction().unwrap();
            // Seed retained Source with 2 spans (one old, one recent) for As of projection tests.
            tx.execute(
                "INSERT INTO knowledge_records VALUES (?1,'source','loupist-a','Filing',?2)",
                params![src_id, old_ms],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_record_revisions VALUES (?1,?2,'src-digest','{}','[]',?3)",
                params![src_rev_id, src_id, old_ms],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_record_heads VALUES (?1,?2)",
                params![src_id, src_rev_id],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_sources(record_id,source_id,title,source_class,origin_locator,provider_identity,origin_json,updated_at_ms)
                 VALUES (?1,'src-filing','Synthetic Filing','publisher_document','https://example.test/filing','fixture',NULL,?2)",
                params![src_id, old_ms],
            )
            .unwrap();
            for (idx, pub_date, rcv, spn) in [
                (
                    "1",
                    r#"{"value":"2026-01-15","precision":"date"}"#,
                    old_ms,
                    &span_old,
                ),
                (
                    "2",
                    r#"{"value":"2026-06-10","precision":"date"}"#,
                    recent_ms,
                    &span_new,
                ),
            ] {
                let cid = format!("{cap_id}{idx}");
                let rid = format!("{rep_id}{idx}");
                tx.execute(
                    "INSERT INTO knowledge_source_captures(record_id,capture_id,source_id,received_at_ms,coverage,declared_digest,material_digest,authorship,created_at_ms,publication_time_json,acquisition_identity,origin_locator,provider_identity,provided_json)
                     VALUES (?1,?2,'src-filing',?3,'included_full','digest','mat-digest','publisher',?3,?4,NULL,'https://example.test/filing','fixture',NULL)",
                    params![src_id, cid, rcv, pub_date],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO knowledge_source_representations(record_id,representation_id,capture_id,parent_representation_id,document_id,digest,media_type,byte_length,role,parser_version,input_spans_json,created_at_ms)
                     VALUES (?1,?2,?3,NULL,'doc-1','rep-digest','text/plain',10,'original',NULL,'[]',?4)",
                    params![src_id, rid, cid, rcv],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO knowledge_source_spans(record_id,span_id,capture_id,representation_id,selector_json,selected_digest,context_note,created_at_ms)
                     VALUES (?1,?2,?3,?4,'{}','sel-digest','note',?5)",
                    params![src_id, spn, cid, rid, rcv],
                )
                .unwrap();
            }

            // Seed World head & mirrored tables (Knowledge 18 projection).
            tx.execute(
                "INSERT INTO knowledge_records VALUES (?1,'world','loupist-a','World',?2)",
                params![world_id, now_ms],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_record_revisions VALUES (?1,?2,?3,?4,?5,?6)",
                params![
                    rev_id,
                    world_id,
                    world_digest,
                    snapshot_json,
                    dep_json,
                    now_ms
                ],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_record_heads VALUES (?1,?2)",
                params![world_id, rev_id],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_world_snapshots VALUES ('snp-scale',?1,?2,?3,?4,?5)",
                params![world_id, rev_id, world_digest, snapshot_json, now_ms],
            )
            .unwrap();
            crate::knowledge::world_tables::rebuild(
                &tx,
                &world_id,
                "loupist-a",
                &rev_id,
                &snapshot_val,
                now_ms,
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_world_checkpoints
                 (world_record_id, seq, revision_id, revision_digest, taken_at_ms, reason, counts_json, dependency_json, snapshot_json)
                 SELECT world_record_id, seq, revision_id, ?2, ?3, 'first', counts_json, ?4, ?5
                 FROM knowledge_world_tables_state WHERE world_record_id = ?1",
                params![world_id, world_digest, now_ms, dep_json, snapshot_json],
            )
            .unwrap();

            // Seed growth events for recent names and followed claims.
            {
                let mut ins = tx
                    .prepare(
                        "INSERT INTO knowledge_growth_events(event_id,loupist_id,at_ms,kind,record_id,subject_id,actor,summary)
                         VALUES (?1,'loupist-a',?2,?3,?4,?5,'processing','added')",
                    )
                    .unwrap();
                for i in 0..recent_names.min(node_count) {
                    let idx = node_count - 1 - i;
                    ins.execute(params![
                        format!("gev-n-{idx}"),
                        recent_ms + i as i64,
                        "entity_added",
                        world_id,
                        format!("n{idx:05}")
                    ])
                    .unwrap();
                }
                for i in 0..recent_followed_claims.min(claim_count) {
                    ins.execute(params![
                        format!("gev-c-{i}"),
                        recent_ms + i as i64,
                        "claim_added",
                        world_id,
                        format!("c{i:05}")
                    ])
                    .unwrap();
                }
            }
            tx.commit().unwrap();
        }
        (
            db,
            world_id,
            rev_id,
            MapContext {
                watchlist,
                updated_at_ms: now_ms,
            },
            now_ms,
        )
    }

    #[test]
    fn bounded_sql_overview_search_and_as_of_parity_and_scale_benchmark() {
        use crate::knowledge::world::reads::{test_switch, Reader};

        let p95 = |samples: &mut [f64]| {
            samples.sort_by(|a, b| a.total_cmp(b));
            let idx = ((samples.len() as f64 * 0.95).ceil() as usize)
                .saturating_sub(1)
                .min(samples.len() - 1);
            samples[idx]
        };

        for (label, node_count, claim_count, recent_names) in [
            ("1k", 1_000usize, 4_000usize, 200usize),
            ("5k", 5_000usize, 20_000usize, 851usize),
        ] {
            let (mut db, world_id, rev_id, context, _now_ms) =
                scale_fixture(node_count, claim_count, 40, recent_names, 25);
            let blobs_dir = tempfile::tempdir().unwrap();
            let blobs = crate::knowledge::BlobStore::open(blobs_dir.path()).unwrap();

            // 1. Byte-for-byte parity: bounded SQL `knowledge_map` vs snapshot path.
            let tx = db.transaction().unwrap();
            let (snap_map, snap_decisions) = test_switch::decisions(&world_id, || {
                test_switch::on_snapshot(&world_id, || {
                    query(&tx, &request(Some(1000)), &context).unwrap()
                })
            });
            let (sql_map, sql_decisions) = test_switch::decisions(&world_id, || {
                query(&tx, &request(Some(1000)), &context).unwrap()
            });
            assert_eq!(snap_decisions, vec![(Reader::Map, false)]);
            assert_eq!(sql_decisions, vec![(Reader::Map, true)]);
            let snap_bytes = serde_json::to_vec(&snap_map).unwrap();
            let sql_bytes = serde_json::to_vec(&sql_map).unwrap();
            assert_eq!(
                sql_bytes, snap_bytes,
                "{label}: knowledge_map SQL != snapshot"
            );
            assert!(
                sql_bytes.len() < 1_500_000,
                "{label}: knowledge_map payload {} bytes >= 1.5 MB",
                sql_bytes.len()
            );

            // 2. Byte-for-byte parity: bounded SQL `knowledge_world_query` (toolbar search, browse, centerClaimId).
            let write = crate::knowledge::KnowledgeWrite::bind(&tx, &blobs);
            for (qlabel, q) in [
                (
                    "toolbar-search",
                    crate::knowledge::WorldGraphQuery {
                        loupist_id: "loupist-a".into(),
                        record_id: world_id.clone(),
                        revision_id: rev_id.clone(),
                        center_node_id: None,
                        center_claim_id: None,
                        search: "Followed Asset 17".into(),
                        kinds: Vec::new(),
                        relations: Vec::new(),
                        binding_roles: Vec::new(),
                        statuses: Vec::new(),
                        publication_times: Vec::new(),
                        as_of: None,
                        cursor: None,
                        node_limit: Some(8),
                        edge_limit: Some(8),
                        byte_limit: Some(256_000),
                    },
                ),
                (
                    "korean-alias-search",
                    crate::knowledge::WorldGraphQuery {
                        loupist_id: "loupist-a".into(),
                        record_id: world_id.clone(),
                        revision_id: rev_id.clone(),
                        center_node_id: None,
                        center_claim_id: None,
                        search: "자산15".into(),
                        kinds: Vec::new(),
                        relations: Vec::new(),
                        binding_roles: Vec::new(),
                        statuses: Vec::new(),
                        publication_times: Vec::new(),
                        as_of: None,
                        cursor: None,
                        node_limit: Some(8),
                        edge_limit: Some(8),
                        byte_limit: Some(256_000),
                    },
                ),
                (
                    "browse-page",
                    crate::knowledge::WorldGraphQuery {
                        loupist_id: "loupist-a".into(),
                        record_id: world_id.clone(),
                        revision_id: rev_id.clone(),
                        center_node_id: None,
                        center_claim_id: None,
                        search: String::new(),
                        kinds: Vec::new(),
                        relations: Vec::new(),
                        binding_roles: Vec::new(),
                        statuses: Vec::new(),
                        publication_times: Vec::new(),
                        as_of: None,
                        cursor: None,
                        node_limit: Some(50),
                        edge_limit: Some(25),
                        byte_limit: Some(256_000),
                    },
                ),
                (
                    "center-claim",
                    crate::knowledge::WorldGraphQuery {
                        loupist_id: "loupist-a".into(),
                        record_id: world_id.clone(),
                        revision_id: rev_id.clone(),
                        center_node_id: None,
                        center_claim_id: Some("c00010".into()),
                        search: String::new(),
                        kinds: Vec::new(),
                        relations: Vec::new(),
                        binding_roles: Vec::new(),
                        statuses: Vec::new(),
                        publication_times: Vec::new(),
                        as_of: None,
                        cursor: None,
                        node_limit: Some(25),
                        edge_limit: Some(25),
                        byte_limit: Some(256_000),
                    },
                ),
            ] {
                let (snap_q, _) = test_switch::decisions(&world_id, || {
                    test_switch::on_snapshot(&world_id, || write.query_world(q.clone()).unwrap())
                });
                let (sql_q, q_decisions) =
                    test_switch::decisions(&world_id, || write.query_world(q.clone()).unwrap());
                assert_eq!(
                    q_decisions,
                    vec![(Reader::WorldQuery, true)],
                    "{label}/{qlabel}"
                );
                assert_eq!(
                    serde_json::to_vec(&sql_q).unwrap(),
                    serde_json::to_vec(&snap_q).unwrap(),
                    "{label}/{qlabel}: query_world SQL != snapshot"
                );
            }

            // 3. Measure before (snapshot-forced) vs after (bounded SQL) timings.
            let iters = 5;
            let mut map_before = Vec::with_capacity(iters);
            let mut map_after = Vec::with_capacity(iters);
            let mut search_before = Vec::with_capacity(iters);
            let mut search_after = Vec::with_capacity(iters);
            let toolbar_q = crate::knowledge::WorldGraphQuery {
                loupist_id: "loupist-a".into(),
                record_id: world_id.clone(),
                revision_id: rev_id.clone(),
                center_node_id: None,
                center_claim_id: None,
                search: "Followed Asset 17".into(),
                kinds: Vec::new(),
                relations: Vec::new(),
                binding_roles: Vec::new(),
                statuses: Vec::new(),
                publication_times: Vec::new(),
                as_of: None,
                cursor: None,
                node_limit: Some(8),
                edge_limit: Some(8),
                byte_limit: Some(256_000),
            };
            for _ in 0..iters {
                let t0 = std::time::Instant::now();
                test_switch::on_snapshot(&world_id, || {
                    query(&tx, &request(Some(1000)), &context).unwrap()
                });
                map_before.push(t0.elapsed().as_secs_f64() * 1000.0);

                let t1 = std::time::Instant::now();
                query(&tx, &request(Some(1000)), &context).unwrap();
                map_after.push(t1.elapsed().as_secs_f64() * 1000.0);

                let t2 = std::time::Instant::now();
                test_switch::on_snapshot(&world_id, || {
                    write.query_world(toolbar_q.clone()).unwrap()
                });
                search_before.push(t2.elapsed().as_secs_f64() * 1000.0);

                let t3 = std::time::Instant::now();
                write.query_world(toolbar_q.clone()).unwrap();
                search_after.push(t3.elapsed().as_secs_f64() * 1000.0);
            }

            // 4. Measure As of projection parity & timing (cold table path vs snapshot-forced).
            let cutoff = crate::commands::knowledge::as_of::Cutoff(
                chrono::NaiveDate::from_ymd_opt(2026, 3, 1).unwrap(),
            );
            crate::knowledge::world_store::clear_memo();
            let t_asof_before = std::time::Instant::now();
            let asof_snap = test_switch::on_snapshot(&world_id, || {
                crate::commands::knowledge::as_of::world_as_of(&write, "loupist-a", &rev_id, cutoff)
                    .unwrap()
            });
            let asof_before_ms = t_asof_before.elapsed().as_secs_f64() * 1000.0;

            crate::knowledge::world_store::clear_memo();
            let t_asof_after = std::time::Instant::now();
            let asof_sql = crate::commands::knowledge::as_of::world_as_of(
                &write,
                "loupist-a",
                &rev_id,
                cutoff,
            )
            .unwrap();
            let asof_after_ms = t_asof_after.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(
                asof_sql.report, asof_snap.report,
                "{label}: as_of report mismatch"
            );
            assert_eq!(
                serde_json::to_vec(&asof_sql.body).unwrap(),
                serde_json::to_vec(&asof_snap.body).unwrap(),
                "{label}: as_of body mismatch"
            );

            // 5. Prove ZERO snapshot reads: corrupt snapshot_json and verify overview + search still succeed
            // while forcing snapshot fails on the unreadable JSON.
            tx.execute_batch("DROP TRIGGER IF EXISTS knowledge_world_snapshots_no_update;")
                .unwrap();
            tx.execute(
                "UPDATE knowledge_world_snapshots SET snapshot_json = '{unreadable-sentinel' WHERE record_id = ?1",
                [&world_id],
            )
            .unwrap();
            assert!(
                test_switch::on_snapshot(&world_id, || query(&tx, &request(Some(1000)), &context))
                    .is_err(),
                "{label}: snapshot-forced path must fail on unreadable snapshot_json"
            );
            let sql_map_no_snap = query(&tx, &request(Some(1000)), &context).unwrap();
            assert_eq!(serde_json::to_vec(&sql_map_no_snap).unwrap(), sql_bytes);
            let sql_search_no_snap = write.query_world(toolbar_q.clone()).unwrap();
            assert!(!sql_search_no_snap.nodes.is_empty());

            let map_b = p95(&mut map_before);
            let map_a = p95(&mut map_after);
            let search_b = p95(&mut search_before);
            let search_a = p95(&mut search_after);
            eprintln!(
                "[ITEM131_BENCH:{label}] nodes={node_count} claims={claim_count} payload_bytes={} \
                 map_p95_before={map_b:.2}ms map_p95_after={map_a:.2}ms \
                 search_p95_before={search_b:.2}ms search_p95_after={search_a:.2}ms \
                 asof_cold_before={asof_before_ms:.2}ms asof_cold_after={asof_after_ms:.2}ms",
                sql_bytes.len()
            );

            if !cfg!(debug_assertions) {
                let map_budget = if node_count <= 1_000 { 80.0 } else { 150.0 };
                assert!(
                    map_a < map_budget,
                    "{label}: knowledge_map p95 {map_a:.2}ms >= {map_budget}ms"
                );
                assert!(
                    search_a < 50.0,
                    "{label}: toolbar search p95 {search_a:.2}ms >= 50ms"
                );
                assert!(
                    asof_after_ms < 200.0,
                    "{label}: as_of cold {asof_after_ms:.2}ms >= 200ms"
                );
            }
            drop(tx);
        }
    }

    #[test]
    fn zero_edge_world_stops_at_zero_degree_with_zero_incident_queries() {
        use crate::knowledge::world::reads::{test_switch, Reader};

        let (mut db, world_id, _rev_id, _context, _now_ms) = scale_fixture(1_500, 0, 0, 0, 0);
        let empty_context = MapContext::default();
        let tx = db.transaction().unwrap();
        INCIDENT_QUERY_COUNT.with(|count| count.set(0));
        let (sql_map, sql_decisions) = test_switch::decisions(&world_id, || {
            query(&tx, &request(Some(2)), &empty_context).unwrap()
        });
        let incident_queries = INCIDENT_QUERY_COUNT.with(|count| count.get());
        assert_eq!(sql_decisions, vec![(Reader::Map, true)]);
        assert_eq!(
            incident_queries, 0,
            "zero-edge World should stop at first zero-degree node without running incident queries"
        );
        assert_eq!(sql_map.nodes.len(), 2);
        assert!(sql_map.edges.is_empty());

        let snap_map = test_switch::on_snapshot(&world_id, || {
            query(&tx, &request(Some(2)), &empty_context).unwrap()
        });
        assert_eq!(
            serde_json::to_vec(&sql_map).unwrap(),
            serde_json::to_vec(&snap_map).unwrap(),
        );
    }

    #[test]
    fn status_transition_on_older_claim_populates_last_changed_at_ms_on_both_paths() {
        use crate::knowledge::world::reads::{test_switch, Reader};

        let (mut db, world_id, _rev_id, context, now_ms) = scale_fixture(10, 5, 2, 0, 0);
        let day_ms = 86_400_000_i64;
        let old_added = now_ms - 12 * day_ms;
        let disputed_today = now_ms - 1_000;
        let tx = db.transaction().unwrap();
        let target_claim: String = tx
            .query_row(
                "SELECT claim_id FROM knowledge_world_claims
                 WHERE world_record_id = ?1 AND endpoint_count > 1
                 ORDER BY claim_id LIMIT 1",
                [&world_id],
                |row| row.get(0),
            )
            .unwrap();
        tx.execute(
            "INSERT INTO knowledge_growth_events
             (event_id, loupist_id, at_ms, kind, record_id, subject_id, actor, summary)
             VALUES ('gev-old-add', 'loupist-a', ?1, 'claim_added', ?2, ?3, 'processing', 'added')",
            params![old_added, &world_id, &target_claim],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO knowledge_growth_events
             (event_id, loupist_id, at_ms, kind, record_id, subject_id, actor, summary)
             VALUES ('gev-today-dispute', 'loupist-a', ?1, 'claim_disputed', ?2, ?3, 'processing', 'disputed')",
            params![disputed_today, &world_id, &target_claim],
        )
        .unwrap();

        let (sql_map, sql_decisions) = test_switch::decisions(&world_id, || {
            query(&tx, &request(Some(100)), &context).unwrap()
        });
        let (snap_map, snap_decisions) = test_switch::decisions(&world_id, || {
            test_switch::on_snapshot(&world_id, || {
                query(&tx, &request(Some(100)), &context).unwrap()
            })
        });
        assert_eq!(sql_decisions, vec![(Reader::Map, true)]);
        assert_eq!(snap_decisions, vec![(Reader::Map, false)]);
        assert_eq!(
            serde_json::to_vec(&sql_map).unwrap(),
            serde_json::to_vec(&snap_map).unwrap(),
        );
        let edge = sql_map
            .edges
            .iter()
            .find(|e| e.id == target_claim)
            .expect("disputed claim edge present in overview");
        assert_eq!(edge.first_seen_at_ms, Some(old_added));
        assert_eq!(edge.last_changed_at_ms, Some(disputed_today));
    }

    #[test]
    fn withdrawal_on_older_claim_populates_last_changed_at_ms_on_both_paths() {
        use crate::knowledge::world::reads::{test_switch, Reader};

        let (mut db, world_id, _rev_id, context, now_ms) = scale_fixture(10, 5, 2, 0, 0);
        let day_ms = 86_400_000_i64;
        let old_added = now_ms - 12 * day_ms;
        let withdrawn_today = now_ms - 1_000;
        let tx = db.transaction().unwrap();
        let target_claim: String = tx
            .query_row(
                "SELECT claim_id FROM knowledge_world_claims
                 WHERE world_record_id = ?1 AND endpoint_count > 1
                 ORDER BY claim_id LIMIT 1",
                [&world_id],
                |row| row.get(0),
            )
            .unwrap();
        tx.execute(
            "INSERT INTO knowledge_growth_events
             (event_id, loupist_id, at_ms, kind, record_id, subject_id, actor, summary)
             VALUES ('gev-old-add-wd', 'loupist-a', ?1, 'claim_added', ?2, ?3, 'processing', 'added')",
            params![old_added, &world_id, &target_claim],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO knowledge_growth_events
             (event_id, loupist_id, at_ms, kind, record_id, subject_id, actor, summary)
             VALUES ('gev-today-withdrawn', 'loupist-a', ?1, 'claim_withdrawn', ?2, ?3, 'processing', 'withdrawn')",
            params![withdrawn_today, &world_id, &target_claim],
        )
        .unwrap();

        let (sql_map, sql_decisions) = test_switch::decisions(&world_id, || {
            query(&tx, &request(Some(100)), &context).unwrap()
        });
        let (snap_map, snap_decisions) = test_switch::decisions(&world_id, || {
            test_switch::on_snapshot(&world_id, || {
                query(&tx, &request(Some(100)), &context).unwrap()
            })
        });
        assert_eq!(sql_decisions, vec![(Reader::Map, true)]);
        assert_eq!(snap_decisions, vec![(Reader::Map, false)]);
        assert_eq!(
            serde_json::to_vec(&sql_map).unwrap(),
            serde_json::to_vec(&snap_map).unwrap(),
        );
        let edge = sql_map
            .edges
            .iter()
            .find(|e| e.id == target_claim)
            .expect("withdrawn claim edge present in overview");
        assert_eq!(edge.first_seen_at_ms, Some(old_added));
        assert_eq!(edge.last_changed_at_ms, Some(withdrawn_today));
    }
}
