//! A World resolved before the host held identifying codes can carry what the
//! rules now refuse: an alias the host refuses ([`Codes::refuses`]: "Stellantis
//! STLA" on Dongfeng Motor 0489.HK), and two nodes the host joins
//! ([`Codes::joins`]: two "Subaru 7270.T"). Every World publication from a
//! Source repairs both before the seal, so the next publication after an
//! update repairs what exists. It touches nothing else: names whose codes
//! differ but agree ("Toyota TM" aliased "Toyota 7203.T"), or whose equal bare
//! trailing capital is all they share ("Google AI", "Meta AI"), stay as the
//! model resolved them.
//!
//! Bounds: the pass reads the World being sealed (at most the node limit) once
//! per round, compares only nodes that share a code value, and reads growth
//! events only when two nodes share a code. Each round that merges removes at
//! least one node, and a round without a merge ends the pass, so a second pass
//! over its result changes nothing. Claims keep their ids, text, status and
//! evidence and only move to the surviving node. Connections, journal entity
//! ids and Lens `world:` links move with them. Growth events and the op log
//! stay as they were.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use rusqlite::{params, Transaction};
use serde_json::Value;

use super::{kinds_join, partition, Codes};
use crate::knowledge::canonical::{canonical_string, from_json, revision_digest};
use crate::knowledge::error::KnowledgeResult;
use crate::knowledge::lens::fold_lens_title;
use crate::knowledge::model::{mint_id, EvidenceRevision, GraphClaim, GraphNode, RecordKind};
use crate::knowledge::world_identity_log::{ClaimMove, Merge};

const ALIAS_CAP: usize = 16;
const PROPERTY_CAP: usize = 32;
const DESCRIPTION_BYTES: usize = 4_000;

/// What one repair changed, by count.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Repaired {
    pub aliases_dropped: usize,
    pub nodes_merged: usize,
    /// Relationships between two merged nodes, now about one entity.
    pub claims_dropped: usize,
}

pub(crate) struct Joins {
    /// Final survivors for reference retargeting.
    pub nodes: BTreeMap<String, String>,
    /// Individual decisions in application order.
    pub merges: Vec<Merge>,
}

pub(in crate::knowledge) fn codes(node: &GraphNode) -> Codes {
    let mut codes = codes_with_spellings(node, &node.aliases, None);
    codes.add_names(crate::knowledge::world_entity_corrections::user_aliases(
        node,
    ));
    codes
}

/// `skip` is an alias under test: it must not count as agreement with itself.
fn codes_with_spellings(node: &GraphNode, aliases: &[String], skip: Option<&str>) -> Codes {
    let mut codes = Codes::of_node(
        &node.name,
        &node.kind,
        node.properties
            .iter()
            .map(|(key, value)| (key.as_str(), value)),
    );
    codes.add_spellings(
        aliases
            .iter()
            .filter(|alias| skip != Some(alias.as_str()))
            .map(String::as_str),
    );
    codes
}

fn clip(text: &str, limit: usize) -> String {
    let mut end = limit.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

/// Repairs `nodes` and `claims` before they are sealed, and points Lens
/// anchors, asset pages, connections, journal entities and `world:` links
/// that named a merged node at the node it joined.
#[cfg(test)]
pub(crate) fn repair_world(
    tx: &Transaction<'_>,
    loupist_id: &str,
    nodes: &mut Vec<GraphNode>,
    claims: &mut Vec<GraphClaim>,
    at_ms: i64,
) -> KnowledgeResult<Joins> {
    let (_, joined) = repair_with_merges(nodes, claims, Vec::new(), &mut || {
        first_seen(tx, loupist_id)
    })?;
    retarget_world(tx, loupist_id, &joined.nodes, at_ms)?;
    Ok(joined)
}

pub(crate) fn repair_world_protected(
    tx: &Transaction<'_>,
    loupist_id: &str,
    previous: &crate::knowledge::WorldSnapshotBody,
    nodes: &mut Vec<GraphNode>,
    claims: &mut Vec<GraphClaim>,
    temporal: Option<&mut crate::knowledge::WorldTemporal>,
    at_ms: i64,
) -> KnowledgeResult<Joins> {
    let world = crate::knowledge::catalog::world_record(tx, loupist_id)?
        .ok_or(crate::knowledge::KnowledgeError::NotFound)?;
    crate::knowledge::world_entity_corrections::prepare_seal(
        tx,
        loupist_id,
        &world.record_id,
        Some(previous),
        nodes,
        false,
    )?;
    let protected = crate::knowledge::world_corrections::protect_processing_claims(
        previous, nodes, claims, temporal,
    )?;
    let (_, joined) =
        repair_with_merges(nodes, claims, protected, &mut || first_seen(tx, loupist_id))?;
    retarget_world(tx, loupist_id, &joined.nodes, at_ms)?;
    Ok(joined)
}

pub(in crate::knowledge) fn retarget_world(
    tx: &Transaction<'_>,
    loupist_id: &str,
    joined: &BTreeMap<String, String>,
    at_ms: i64,
) -> KnowledgeResult<()> {
    if joined.is_empty() {
        return Ok(());
    }
    // Freeze each old Lens revision with its original anchors before moving
    // current-page references to the surviving nodes in this transaction.
    let mut statement = tx.prepare_cached(
        "SELECT DISTINCT record_id FROM knowledge_lens_anchors
         WHERE loupist_id=?1 AND node_id IN (SELECT key FROM json_each(?2))",
    )?;
    let anchored = statement
        .query_map(params![loupist_id, serde_json::to_string(joined)?], |row| {
            row.get(0)
        })?
        .collect::<rusqlite::Result<BTreeSet<String>>>()?;
    publish_lens_retargets(tx, loupist_id, joined, &anchored, at_ms)?;
    for (merged, survivor) in joined {
        tx.execute(
            "UPDATE OR IGNORE knowledge_lens_anchors SET node_id = ?3
             WHERE loupist_id = ?1 AND node_id = ?2",
            params![loupist_id, merged, survivor],
        )?;
        // What is left already exists for the surviving node.
        tx.execute(
            "DELETE FROM knowledge_lens_anchors WHERE loupist_id = ?1 AND node_id = ?2",
            params![loupist_id, merged],
        )?;
        tx.execute(
            "UPDATE knowledge_asset_pages SET entity_id = ?3
             WHERE loupist_id = ?1 AND entity_id = ?2",
            params![loupist_id, merged, survivor],
        )?;
    }
    retarget_connections(tx, loupist_id, joined)?;
    retarget_journal_entities(tx, loupist_id, joined)
}

fn map_id<'a>(id: &'a str, merged: &'a BTreeMap<String, String>) -> &'a str {
    merged.get(id).map(String::as_str).unwrap_or(id)
}

fn retarget_json(value: &mut Value, merged: &BTreeMap<String, String>) -> bool {
    match value {
        Value::String(text) => {
            if let Some(next) = merged.get(text.as_str()) {
                *text = next.clone();
                return true;
            }
            let mut changed = false;
            for (old, new) in merged {
                let from = format!("world:{old}");
                if text.contains(&from) {
                    *text = text.replace(&from, &format!("world:{new}"));
                    changed = true;
                }
            }
            changed
        }
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= retarget_json(item, merged);
            }
            changed
        }
        Value::Object(map) => {
            let mut changed = false;
            for item in map.values_mut() {
                changed |= retarget_json(item, merged);
            }
            changed
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => false,
    }
}

fn retarget_connections(
    tx: &Transaction<'_>,
    loupist_id: &str,
    merged: &BTreeMap<String, String>,
) -> KnowledgeResult<()> {
    let mut statement = tx.prepare(
        "SELECT connection_id, seed_node_id, far_node_id, path_json
         FROM knowledge_connections WHERE loupist_id = ?1 ORDER BY connection_id",
    )?;
    let rows = statement
        .query_map([loupist_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    struct Rewritten {
        connection_id: String,
        seed: String,
        far: String,
        path_json: String,
    }
    let mut rewritten = Vec::new();
    let mut drop_ids = Vec::new();
    for (connection_id, seed, far, path_json) in rows {
        let seed = map_id(&seed, merged).to_string();
        let far = map_id(&far, merged).to_string();
        let path_json = match serde_json::from_str::<Value>(&path_json) {
            Ok(mut path) => {
                retarget_json(&mut path, merged);
                serde_json::to_string(&path)?
            }
            Err(_) => path_json,
        };
        if seed == far {
            drop_ids.push(connection_id);
            continue;
        }
        rewritten.push(Rewritten {
            connection_id,
            seed,
            far,
            path_json,
        });
    }
    rewritten.sort_by(|left, right| {
        (&left.seed, &left.far, &left.connection_id).cmp(&(
            &right.seed,
            &right.far,
            &right.connection_id,
        ))
    });
    let mut seen = BTreeSet::new();
    let mut keep = Vec::new();
    for row in rewritten {
        if seen.insert((row.seed.clone(), row.far.clone())) {
            keep.push(row);
        } else {
            drop_ids.push(row.connection_id);
        }
    }
    for connection_id in &drop_ids {
        tx.execute(
            "DELETE FROM knowledge_connections WHERE loupist_id = ?1 AND connection_id = ?2",
            params![loupist_id, connection_id],
        )?;
    }
    for row in keep {
        tx.execute(
            "UPDATE knowledge_connections
             SET seed_node_id = ?3, far_node_id = ?4, path_json = ?5
             WHERE loupist_id = ?1 AND connection_id = ?2",
            params![
                loupist_id,
                row.connection_id,
                row.seed,
                row.far,
                row.path_json
            ],
        )?;
    }
    Ok(())
}

fn retarget_journal_entities(
    tx: &Transaction<'_>,
    loupist_id: &str,
    merged: &BTreeMap<String, String>,
) -> KnowledgeResult<()> {
    let mut statement =
        tx.prepare("SELECT journal_id, body_json FROM knowledge_journals WHERE loupist_id = ?1")?;
    let rows = statement
        .query_map([loupist_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    for (journal_id, body) in rows {
        let Ok(mut value) = serde_json::from_str::<Value>(&body) else {
            continue;
        };
        if !retarget_json(&mut value, merged) {
            continue;
        }
        if let Some(entities) = value.get_mut("entities").and_then(Value::as_array_mut) {
            let mut seen = BTreeSet::new();
            entities.retain(|entity| entity.as_str().is_none_or(|id| seen.insert(id.to_string())));
        }
        tx.execute(
            "UPDATE knowledge_journals SET body_json = ?1 WHERE journal_id = ?2",
            params![serde_json::to_string(&value)?, journal_id],
        )?;
    }
    Ok(())
}

pub(in crate::knowledge) fn publish_lens_retargets(
    tx: &Transaction<'_>,
    loupist_id: &str,
    merged: &BTreeMap<String, String>,
    anchor_pages: &BTreeSet<String>,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let mut statement = tx.prepare(
        "SELECT r.revision_id, r.record_id, m.title, r.payload_json, r.dependency_json
         FROM knowledge_record_revisions r
         JOIN knowledge_record_heads h USING(record_id,revision_id)
         JOIN knowledge_records m ON m.record_id = r.record_id
         WHERE m.owner_loupist_id = ?1 AND m.kind = 'lens'
           AND (?2 OR r.record_id IN (SELECT value FROM json_each(?3)))",
    )?;
    let rows = statement
        .query_map(
            params![
                loupist_id,
                !merged.is_empty(),
                serde_json::to_string(anchor_pages)?
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    for (revision_id, record_id, title, payload_json, dependency_json) in rows {
        let mut payload = match serde_json::from_str::<Value>(&payload_json) {
            Ok(payload) => payload,
            Err(error) if anchor_pages.contains(&record_id) => return Err(error.into()),
            Err(_) => continue,
        };
        if !retarget_json(&mut payload, merged) && !anchor_pages.contains(&record_id) {
            continue;
        }
        let dependencies: Vec<EvidenceRevision> = from_json(&dependency_json)?;
        let digest = revision_digest(RecordKind::Lens, &payload, &dependencies)?;
        let payload_json = canonical_string(&payload);
        let next_id = mint_id("rev");
        super::super::lens::retain_page(tx, loupist_id, &record_id, &revision_id)?;
        tx.execute(
            "DELETE FROM knowledge_record_heads WHERE record_id=?1",
            [&record_id],
        )?;
        tx.execute(
            "INSERT INTO knowledge_record_revisions (
                revision_id, record_id, revision_digest, payload_json, dependency_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                next_id,
                record_id,
                digest,
                payload_json,
                dependency_json,
                at_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO knowledge_record_heads (record_id, revision_id) VALUES (?1, ?2)",
            params![record_id, next_id],
        )?;
        super::super::lens::stamp_dated_update(tx, &record_id, &next_id, at_ms)?;
        tx.execute(
            "UPDATE knowledge_lens_metadata SET updated_at_ms=?3 WHERE loupist_id=?1 AND record_id=?2",
            params![loupist_id, record_id, at_ms],
        )?;
        super::super::revision::prune_retained(tx, loupist_id, false)?;
        crate::knowledge::search_index::index_payload(
            tx,
            None,
            &record_id,
            &next_id,
            RecordKind::Lens,
            &title,
            &payload,
        )?;
    }
    Ok(())
}

/// When World first saw each node: its first `entity_added`.
fn first_seen(tx: &Transaction<'_>, loupist_id: &str) -> KnowledgeResult<HashMap<String, i64>> {
    let mut statement = tx.prepare(
        "SELECT subject_id, MIN(at_ms) FROM knowledge_growth_events
         WHERE loupist_id = ?1 AND kind = 'entity_added' AND subject_id IS NOT NULL
         GROUP BY subject_id",
    )?;
    let rows = statement.query_map([loupist_id], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The repair itself. `first_seen` is read once, when two nodes share a
/// code: the node World saw first survives, so its history leads. Returns
/// each merged node's id with the id of the node it joined.
fn repair_with_merges(
    nodes: &mut Vec<GraphNode>,
    claims: &mut Vec<GraphClaim>,
    mut protected: Vec<BTreeSet<String>>,
    first_seen: &mut dyn FnMut() -> KnowledgeResult<HashMap<String, i64>>,
) -> KnowledgeResult<(Repaired, Joins)> {
    let mut repaired = Repaired::default();
    let mut steps = BTreeMap::new();
    let mut merges: Vec<Merge> = Vec::new();
    let mut seen: Option<HashMap<String, i64>> = None;
    let mut by_node: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (index, endpoints) in protected.iter().enumerate() {
        for id in endpoints {
            by_node.entry(id.clone()).or_default().push(index);
        }
    }
    loop {
        repaired.aliases_dropped += drop_differing_aliases(nodes);
        let identities = crate::knowledge::world_entity_corrections::Separations::from_nodes(nodes);
        let all: Vec<Codes> = nodes
            .iter()
            .map(|node| {
                let mut codes = codes_with_spellings(node, &node.aliases, None);
                codes.add_names(
                    crate::knowledge::world_entity_corrections::user_aliases(node)
                        .filter(|name| !identities.ambiguous(name)),
                );
                codes
            })
            .collect();
        let peered = peered(nodes, &all);
        if peered.is_empty() {
            break;
        }
        if seen.is_none() {
            seen = Some(first_seen()?);
        }
        let seen = seen.as_ref().expect("first seen");
        let peered: Vec<usize> = peered.into_iter().collect();
        // One grouping whatever the order: which nodes become one is a set
        // decision; first-seen order only picks each group's survivor.
        let groups: Vec<Vec<usize>> = partition(
            peered.len(),
            |left, right| all[peered[left]].joins(&all[peered[right]]),
            |left, right| {
                let (left, right) = (peered[left], peered[right]);
                !kinds_join(&nodes[left].kind, &nodes[right].kind)
                    || crate::knowledge::world_entity_corrections::apart(
                        &nodes[left],
                        &nodes[right],
                    )
                    || all[left].differs_from(&all[right])
                    || all[left].keeps_apart(&all[right])
            },
        )
        .into_iter()
        .map(|group| {
            let mut group: Vec<usize> = group.into_iter().map(|item| peered[item]).collect();
            group.sort_by_key(|index| {
                (
                    !crate::knowledge::world_entity_corrections::owns_spelling_or_separation(
                        &nodes[*index],
                    ),
                    seen.get(&nodes[*index].id).copied().unwrap_or(i64::MAX),
                    nodes[*index].id.clone(),
                )
            });
            group
        })
        .collect();
        let mut removed = BTreeSet::new();
        for group in groups.iter().filter(|group| group.len() > 1) {
            let survivor = group[0];
            for other in &group[1..] {
                let kept_id = &nodes[survivor].id;
                let other_id = &nodes[*other].id;
                // An automatic join must preserve the user's spellings and separations.
                if crate::knowledge::world_entity_corrections::owns_spelling_or_separation(
                    &nodes[*other],
                ) || by_node.get(other_id).is_some_and(|affected| {
                    affected
                        .iter()
                        .any(|i| protected[*i].len() == 2 && protected[*i].contains(kept_id))
                }) {
                    continue;
                }
                for i in by_node.remove(other_id).unwrap_or_default() {
                    protected[i].remove(other_id);
                    if protected[i].insert(kept_id.clone()) {
                        by_node.entry(kept_id.clone()).or_default().push(i);
                    }
                }
                let absorbed = nodes[*other].clone();
                let survivor_before = nodes[survivor].clone();
                let added_aliases = absorb(&mut nodes[survivor], &absorbed);
                steps.insert(absorbed.id.clone(), merges.len());
                merges.push(Merge {
                    absorbed,
                    survivor_before,
                    added_aliases,
                    endpoints: BTreeSet::new(),
                    dropped: BTreeMap::new(),
                });
                removed.insert(*other);
                repaired.nodes_merged += 1;
            }
        }
        if removed.is_empty() {
            break;
        }
        let mut position = 0;
        nodes.retain(|_| {
            let keep = !removed.contains(&position);
            position += 1;
            keep
        });
    }
    // A node merged in an earlier round may have joined one merged later.
    let mut joined = BTreeMap::new();
    for merge in merges.iter().rev() {
        let survivor = &merge.survivor_before.id;
        let final_survivor = joined.get(survivor).unwrap_or(survivor).clone();
        joined.insert(merge.absorbed.id.clone(), final_survivor);
    }
    move_endpoints(claims, &joined, &steps, &mut merges, &mut repaired);
    Ok((
        repaired,
        Joins {
            nodes: joined,
            merges,
        },
    ))
}

/// Applies one explicit join through the same endpoint and collapse path as automatic repair.
pub(in crate::knowledge) fn merge_pair(
    survivor: &mut GraphNode,
    absorbed: GraphNode,
    claims: &mut Vec<GraphClaim>,
) -> Merge {
    let joined = BTreeMap::from([(absorbed.id.clone(), survivor.id.clone())]);
    let steps = BTreeMap::from([(absorbed.id.clone(), 0)]);
    let survivor_before = survivor.clone();
    let added_aliases = absorb(survivor, &absorbed);
    let mut merge = Merge {
        absorbed,
        survivor_before,
        added_aliases,
        endpoints: BTreeSet::new(),
        dropped: BTreeMap::new(),
    };
    move_endpoints(
        claims,
        &joined,
        &steps,
        std::slice::from_mut(&mut merge),
        &mut Repaired::default(),
    );
    merge
}

fn move_endpoints(
    claims: &mut Vec<GraphClaim>,
    joined: &BTreeMap<String, String>,
    steps: &BTreeMap<String, usize>,
    merges: &mut [Merge],
    repaired: &mut Repaired,
) {
    claims.retain_mut(|claim| {
        let mut movements = Vec::new();
        for (position, endpoint) in claim.endpoints.iter().enumerate() {
            let mut at = steps.get(&endpoint.node_id).copied();
            while let Some(step) = at {
                movements.push((step, position));
                at = steps.get(&merges[step].survivor_before.id).copied();
            }
        }
        if movements.is_empty() {
            return true;
        }
        let mut final_nodes = claim
            .endpoints
            .iter()
            .map(|end| joined.get(&end.node_id).unwrap_or(&end.node_id));
        let first = final_nodes.next().expect("at least one endpoint moved");
        if claim.relation != "REPORTS" && final_nodes.all(|node| node == first) {
            record_dropped_claim(claim, &mut movements, merges);
            repaired.claims_dropped += 1;
            return false;
        }
        for (step, position) in movements {
            record_endpoint(&mut merges[step], claim, position);
        }
        retarget_claim(claim, |id| {
            joined.get(id).cloned().unwrap_or_else(|| id.to_owned())
        });
        true
    });
}

fn record_endpoint(merge: &mut Merge, claim: &GraphClaim, position: usize) {
    merge.endpoints.insert(ClaimMove {
        claim_id: claim.id.clone(),
        role: claim.endpoints[position].role.clone(),
    });
}

fn record_dropped_claim(
    claim: &GraphClaim,
    movements: &mut [(usize, usize)],
    merges: &mut [Merge],
) {
    movements.sort_unstable();
    let mut before = claim.clone();
    for batch in movements.chunk_by(|left, right| left.0 == right.0) {
        let merge = &mut merges[batch[0].0];
        for &(_, position) in batch {
            record_endpoint(merge, claim, position);
        }
        let absorbed = &merge.absorbed.id;
        let survivor = &merge.survivor_before.id;
        if before
            .endpoints
            .iter()
            .all(|end| &end.node_id == absorbed || &end.node_id == survivor)
        {
            // Keep the claim before the decision that first made it self-referential.
            retarget_claim(&mut before, str::to_owned);
            merge.dropped.insert(claim.id.clone(), before);
            return;
        }
        for &(_, position) in batch {
            before.endpoints[position].node_id.clone_from(survivor);
        }
    }
    unreachable!("the final endpoints of a dropped claim are one node");
}

fn retarget_claim(claim: &mut GraphClaim, mut node: impl FnMut(&str) -> String) {
    let mut ends = HashSet::new();
    claim.endpoints.retain_mut(|endpoint| {
        endpoint.node_id = node(&endpoint.node_id);
        ends.insert((endpoint.node_id.clone(), endpoint.role.clone()))
    });
}

// The existing behavior fixtures only need counts and final survivors.
#[cfg(test)]
pub(crate) fn repair(
    nodes: &mut Vec<GraphNode>,
    claims: &mut Vec<GraphClaim>,
    first_seen: &mut dyn FnMut() -> KnowledgeResult<HashMap<String, i64>>,
) -> KnowledgeResult<(Repaired, BTreeMap<String, String>)> {
    let (counts, joined) = repair_with_merges(nodes, claims, Vec::new(), first_seen)?;
    Ok((counts, joined.nodes))
}

/// Drops each alias the host refuses beside its node's own name and codes.
fn drop_differing_aliases(nodes: &mut [GraphNode]) -> usize {
    let mut dropped = 0;
    for node in nodes {
        let own = codes(node);
        if own.is_empty() {
            continue;
        }
        let kind = node.kind.clone();
        let aliases = node.aliases.clone();
        let mut kept = Vec::new();
        for alias in &aliases {
            let own = codes_with_spellings(node, &aliases, Some(alias));
            if !Codes::of_name(alias, &kind).refuses(&own) {
                kept.push(alias.clone());
            }
        }
        dropped += aliases.len() - kept.len();
        node.aliases = kept;
    }
    dropped
}

/// Nodes the host joins to another node of a joinable kind.
fn peered(nodes: &[GraphNode], all: &[Codes]) -> BTreeSet<usize> {
    let mut by_value: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, node_codes) in all.iter().enumerate() {
        for value in node_codes.values() {
            let holders = by_value.entry(value).or_default();
            if holders.last() != Some(&index) {
                holders.push(index);
            }
        }
    }
    let mut peered = BTreeSet::new();
    for holders in by_value.values().filter(|holders| holders.len() > 1) {
        for (position, left) in holders.iter().enumerate() {
            for right in &holders[position + 1..] {
                if kinds_join(&nodes[*left].kind, &nodes[*right].kind)
                    && all[*left].joins(&all[*right])
                {
                    peered.insert(*left);
                    peered.insert(*right);
                }
            }
        }
    }
    peered
}

/// `survivor` takes `other`'s name and aliases as aliases (those the host does
/// not refuse beside it, within the cap), the properties it lacks, the summary
/// text it lacks and a kind when it had none.
pub(in crate::knowledge) fn absorb(survivor: &mut GraphNode, other: &GraphNode) -> Vec<String> {
    let own = codes(survivor);
    let mut added_aliases = Vec::new();
    let mut folds: HashSet<String> = std::iter::once(&survivor.name)
        .chain(&survivor.aliases)
        .map(|text| fold_lens_title(text))
        .collect();
    for spelling in std::iter::once(&other.name).chain(&other.aliases) {
        if survivor.aliases.len() >= ALIAS_CAP {
            break;
        }
        if Codes::of_name(spelling, &survivor.kind).refuses(&own) {
            continue;
        }
        if folds.insert(fold_lens_title(spelling)) {
            survivor.aliases.push(spelling.clone());
            added_aliases.push(spelling.clone());
        }
    }
    survivor.aliases.sort();
    for (key, value) in &other.properties {
        if !crate::knowledge::world_entity_corrections::is_reserved(key)
            && !survivor.properties.contains_key(key)
            && survivor.properties.len() < PROPERTY_CAP
        {
            survivor.properties.insert(key.clone(), value.clone());
        }
    }
    let addition = other.description.trim();
    if !addition.is_empty() && !survivor.description.contains(addition) {
        let joined = if survivor.description.trim().is_empty() {
            addition.to_string()
        } else {
            format!("{}\n{addition}", survivor.description)
        };
        survivor.description = clip(&joined, DESCRIPTION_BYTES);
    }
    if survivor.kind == "Entity" && other.kind != "Entity" {
        survivor.kind.clone_from(&other.kind);
    }
    added_aliases.sort();
    added_aliases
}

#[cfg(test)]
#[test]
fn repair_records_two_and_three_node_merges() {
    use crate::knowledge::model::{ClaimEndpoint, ClaimStatus};

    for count in [2, 3] {
        let mut nodes: Vec<_> = [
            "Subaru 7270.T",
            "Subaru Corp 7270.T",
            "Subaru Corporation 7270.T",
        ]
        .into_iter()
        .take(count)
        .enumerate()
        .map(|(index, name)| GraphNode {
            id: format!("node-{index}"),
            name: name.into(),
            aliases: vec![format!("Alias {index}")],
            description: String::new(),
            kind: "Organization".into(),
            source_role: "source".into(),
            properties: BTreeMap::new(),
        })
        .collect();
        let original = nodes.clone();
        let reporting = GraphClaim {
            id: "reports".into(),
            proposition: "Subaru issued a report.".into(),
            attribution: "fixture".into(),
            relation: "REPORTS".into(),
            endpoints: vec![
                ClaimEndpoint {
                    node_id: nodes[1].id.clone(),
                    role: "source".into(),
                },
                ClaimEndpoint {
                    node_id: nodes[1].id.clone(),
                    role: "target".into(),
                },
            ],
            qualifiers: Vec::new(),
            evidence: Vec::new(),
            status: ClaimStatus::Active,
            recorded_at_ms: None,
            publication_time: None,
            effective_time: None,
            valid_at: None,
            invalid_at: None,
            expired_at: None,
        };
        let mut relationship = GraphClaim {
            id: "relationship".into(),
            relation: "COMPETES_WITH".into(),
            ..reporting.clone()
        };
        relationship.endpoints[1]
            .node_id
            .clone_from(&nodes[count - 2].id);
        relationship.endpoints[0]
            .node_id
            .clone_from(&nodes[count - 1].id);
        let mut claims = vec![reporting, relationship.clone()];
        let (stats, joined) = repair_with_merges(&mut nodes, &mut claims, Vec::new(), &mut || {
            Ok(HashMap::new())
        })
        .unwrap();
        assert_eq!(stats.nodes_merged, count - 1);
        assert_eq!(stats.claims_dropped, 1);
        assert_eq!(joined.merges.len(), count - 1);
        let mut survivor = original[0].clone();
        for (index, merge) in joined.merges.iter().enumerate() {
            assert_eq!(merge.absorbed, original[index + 1]);
            assert_eq!(merge.survivor_before, survivor);
            assert_eq!(
                merge.added_aliases,
                [
                    merge.absorbed.aliases[0].clone(),
                    merge.absorbed.name.clone()
                ]
            );
            survivor.aliases.extend(merge.added_aliases.iter().cloned());
            survivor.aliases.sort();
        }
        let moves = |claim_id: &str, role: &str| ClaimMove {
            claim_id: claim_id.into(),
            role: role.into(),
        };
        assert!(joined.merges[0]
            .endpoints
            .contains(&moves("reports", "source")));
        assert!(joined.merges[0]
            .endpoints
            .contains(&moves("reports", "target")));
        assert!(joined.merges[count - 2]
            .endpoints
            .contains(&moves("relationship", "source")));
        if count == 3 {
            assert!(joined.merges[0]
                .endpoints
                .contains(&moves("relationship", "target")));
            assert!(joined.merges[0].dropped.is_empty());
        }
        relationship.endpoints[1].node_id.clone_from(&survivor.id);
        assert_eq!(
            joined.merges[count - 2].dropped["relationship"],
            relationship
        );
        assert_eq!(nodes, [survivor]);
        assert_eq!(claims.len(), 1);
        assert!(claims[0]
            .endpoints
            .iter()
            .all(|end| end.node_id == nodes[0].id));
    }
}

#[cfg(test)]
mod tests;
