//! A deterministic, read-only projection of World, Lens and factual user context.
use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use super::identity::match_items;
use super::{
    model::validate_loupist_id, ClaimStatus, KnowledgeError, KnowledgeResult, WorldSnapshotBody,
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
    }
}

fn local_names(aliases: &[String]) -> Vec<String> {
    aliases
        .iter()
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

/// The nodes and claims of the head World, which is all the map reads of it:
/// from the World tables when they mirror the head, else from the snapshot.
fn head_nodes_and_claims(
    tx: &Transaction<'_>,
    record_id: &str,
    revision_id: &str,
) -> KnowledgeResult<WorldSnapshotBody> {
    if super::world::reads::mirrors(tx, super::world::reads::Reader::Map, record_id, revision_id)? {
        return Ok(WorldSnapshotBody {
            nodes: super::world::reads::nodes(tx, record_id)?,
            claims: super::world::reads::claims(tx, record_id)?,
            annotations: Vec::new(),
            relation_vocabulary: Vec::new(),
            temporal: Default::default(),
        });
    }
    let json: String = tx.query_row(
        "SELECT snapshot_json FROM knowledge_world_snapshots WHERE revision_id = ?1",
        [revision_id],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&json)?)
}

pub(super) fn query_as_of(
    tx: &Transaction<'_>,
    request: &KnowledgeMapQuery,
    context: &MapContext,
    as_of: Option<MapAsOf<'_>>,
) -> KnowledgeResult<KnowledgeMap> {
    validate_loupist_id(&request.loupist_id)?;
    let recorded = |at: i64| as_of.as_ref().is_none_or(|as_of| (as_of.recorded)(at));
    let limit = request.max_nodes.unwrap_or(1000);
    if !(1..=1500).contains(&limit) {
        return Err(KnowledgeError::Invalid(
            "World maxNodes must be between 1 and 1500",
        ));
    }
    let loupist = &request.loupist_id;
    let extension = super::graph_jobs::load_settings(tx, loupist)?.extension;
    let world = tx.query_row(
        "SELECT snapshot.revision_id, record.record_id, snapshot.created_at_ms FROM knowledge_records record
         JOIN knowledge_record_heads head ON head.record_id=record.record_id
         JOIN knowledge_world_snapshots snapshot ON snapshot.revision_id=head.revision_id
         WHERE record.owner_loupist_id=?1 AND record.kind='world' ORDER BY record.record_id LIMIT 1",
        [loupist], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,i64>(2)?)),
    ).optional()?;
    let body: Option<WorldSnapshotBody> = match (&as_of, &world) {
        (Some(as_of), _) => Some(as_of.world.clone()),
        (None, None) => None,
        (None, Some((revision, record, _))) => Some(head_nodes_and_claims(tx, record, revision)?),
    };
    let mut generated = context
        .updated_at_ms
        .max(world.as_ref().map_or(0, |row| row.2));
    let mut first = BTreeMap::<(String, String), i64>::new();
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
        // Under an as-of date a name or relationship was first seen when the
        // projection says (its first reading of a Source known then), not
        // when a Source published later first added it.
        if !recorded(at) || (as_of.is_some() && kind != "lens_created") {
            continue;
        }
        generated = generated.max(if recorded(last) { last } else { at });
        if let Some(id) = id {
            first.insert((kind, id), at);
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
                    local_names: local_names(&node.aliases),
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
            super::learning::publication_for_visible_method(
                tx,
                loupist,
                &id,
                as_of.as_ref().map(|cutoff| cutoff.recorded_through_ms),
            )?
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
            && nodes.get(&entity).is_some_and(|n| n.kind == "entity")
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
}
