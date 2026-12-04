use super::{
    authenticate, authenticate_at, is_reserved, items, ledger, strip, world_store, Action, Cutoff,
    Receipt,
};
use crate::knowledge::{
    AssertionLink, ClaimEndpoint, GraphClaim, GraphNode, KnowledgeResult, WorldSnapshotBody,
};
use rusqlite::{params, Transaction};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Reconstruct the entity partition before Q1 chooses its visible claims, Source evidence,
/// names and centers. Undo only the changes made by excluded owner correction publications.
pub(crate) fn project(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    cutoff: Cutoff,
    body: &mut WorldSnapshotBody,
) -> KnowledgeResult<()> {
    let Some(seq) = world_store::verified_sequence(tx, owner, world, revision)? else {
        for node in &mut body.nodes {
            strip(node);
            node.aliases.clear();
        }
        return Ok(());
    };
    authenticate(tx, owner, world, &mut body.nodes)?;
    let mut events = tx.prepare_cached(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT r.seq,g.at_ms,g.subject_id,g.origin FROM knowledge_growth_events g
         JOIN knowledge_world_revisions r ON r.world_record_id=g.record_id AND r.revision_id=json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         WHERE g.record_id=?1 AND g.loupist_id=?2 AND g.kind='entity_corrected' AND g.actor='user'
         AND g.subject_id IS NOT NULL AND g.origin IS NOT NULL AND r.origin IN ('correction','split')
         AND r.seq<=?3 ORDER BY r.seq DESC,g.rowid DESC"))?;
    let rows = events.query_map(params![world, owner, seq], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    for row in rows {
        let (action_seq, at, subject, raw) = row?;
        if cutoff.recorded(at) {
            continue;
        }
        let Some(receipt) = Receipt::parse(&subject, &raw) else {
            continue;
        };
        let action = receipt.action;
        let peer = receipt.other_node_id.as_deref();
        let decision = if matches!(action, Action::Merge | Action::Split) {
            let Some(peer) = peer else { continue };
            let Some(d) = ledger::user_merge_at(
                tx,
                world,
                &subject,
                peer,
                Some(action_seq),
                action == Action::Split,
            )?
            else {
                continue;
            };
            Some(d)
        } else {
            None
        };
        let mut changes = tx.prepare_cached(
            "SELECT kind,object_id,before_json,after_json FROM knowledge_world_row_log
             WHERE world_record_id=?1 AND seq=?2 AND kind IN ('node','claim','assertion','links')",
        )?;
        let images = changes.query_map(params![world, action_seq], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?;
        for image in images {
            let (kind, id, old, new) = image?;
            // Do not attach past attributes or endpoints to a recycled identifier.
            let reused: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_world_row_log l
                 WHERE l.world_record_id=?1 AND l.kind=?2 AND l.object_id=?3 AND l.seq>?4 AND l.seq<=?5
                 AND (l.before_json IS NULL OR l.after_json IS NULL)
                 AND NOT EXISTS(SELECT 1 FROM knowledge_world_identity_log i WHERE i.world_record_id=l.world_record_id
                   AND i.origin='user' AND i.kind='merged' AND i.absorbed_json IS NOT NULL AND (
                     (l.kind='node' AND i.absorbed_node_id=l.object_id AND
                      ((i.seq=l.seq AND l.after_json IS NULL) OR (i.undone_seq=l.seq AND l.before_json IS NULL))) OR
                     (l.kind='claim' AND i.seq=l.seq AND l.after_json IS NULL AND EXISTS(SELECT 1 FROM knowledge_world_identity_claims c
                       WHERE c.world_record_id=i.world_record_id AND c.decision_id=i.decision_id AND c.claim_id=l.object_id AND c.dropped_json IS NOT NULL)))))",
                params![world,kind,id,action_seq,seq],|r| r.get(0))?;
            if reused {
                continue;
            }
            // Replaying an endpoint move also rewinds the reading key that
            // bound the new endpoint representation to its original Source.
            if kind == "assertion"
                && decision
                    .as_ref()
                    .is_some_and(|d| d.merge.endpoints.iter().any(|e| e.claim_id == id))
            {
                if let (Some(before), Some(after), Some(current)) = (
                    old.as_deref(),
                    new.as_deref(),
                    body.temporal.assertions.get_mut(&id),
                ) {
                    let before: crate::knowledge::AssertionSources = serde_json::from_str(before)?;
                    let after: crate::knowledge::AssertionSources = serde_json::from_str(after)?;
                    if current.reading_identity == after.reading_identity {
                        current.reading_identity = before.reading_identity;
                    }
                }
            }
            // A user join that collapsed a claim also removed its temporal witnesses.
            if action == Action::Merge
                && new.is_none()
                && matches!(kind.as_str(), "assertion" | "links")
            {
                let Some(before) = old.as_deref() else {
                    continue;
                };
                let Some(decision) = &decision else { continue };
                if kind == "assertion" && decision.merge.dropped.contains_key(&id) {
                    body.temporal
                        .assertions
                        .entry(id)
                        .or_insert(serde_json::from_str(before)?);
                } else if kind == "links" {
                    for link in serde_json::from_str::<Vec<AssertionLink>>(before)? {
                        if (decision.merge.dropped.contains_key(&link.left)
                            || decision.merge.dropped.contains_key(&link.right))
                            && !body.temporal.links.contains(&link)
                        {
                            body.temporal.links.push(link);
                        }
                    }
                }
                continue;
            }
            if kind == "node"
                && (id == subject || peer == Some(&id) || receipt.properties.contains_key(&id))
            {
                let old = old
                    .as_deref()
                    .map(serde_json::from_str::<GraphNode>)
                    .transpose()?;
                let new = new
                    .as_deref()
                    .map(serde_json::from_str::<GraphNode>)
                    .transpose()?;
                match (old, new) {
                    (Some(before), None)
                        if action == Action::Merge && !body.nodes.iter().any(|n| n.id == id) =>
                    {
                        body.nodes.push(before)
                    }
                    (None, Some(_)) if action == Action::Split => body.nodes.retain(|n| n.id != id),
                    (Some(before), Some(after)) => {
                        if let Some(node) = body.nodes.iter_mut().find(|n| n.id == id) {
                            reverse_node_delta(node, &before, &after);
                        }
                    }
                    _ => {}
                }
            } else if kind == "claim" && matches!(action, Action::Merge | Action::Split) {
                let Some(old) = old else { continue };
                let before: GraphClaim = serde_json::from_str(&old)?;
                let Some(new) = new else {
                    if action == Action::Merge
                        && decision
                            .as_ref()
                            .is_some_and(|d| d.merge.dropped.get(&id) == Some(&before))
                        && !body.claims.iter().any(|c| c.id == id)
                    {
                        body.claims.push(before);
                    }
                    continue;
                };
                let after: GraphClaim = serde_json::from_str(&new)?;
                if let Some(current) = body.claims.iter_mut().find(|c| c.id == id) {
                    let Some(other) = peer else { continue };
                    let (from, to) = if action == Action::Merge {
                        (subject.as_str(), other)
                    } else {
                        (other, subject.as_str())
                    };
                    for end in before.endpoints.iter().filter(|e| {
                        e.node_id == to
                            && decision.as_ref().is_some_and(|d| {
                                d.merge.endpoints.contains(&ledger::ClaimMove {
                                    claim_id: id.clone(),
                                    role: e.role.clone(),
                                })
                            })
                    }) {
                        let moved = |e: &ClaimEndpoint| e.node_id == from && e.role == end.role;
                        if !after.endpoints.iter().any(moved)
                            || !current.endpoints.iter().any(moved)
                        {
                            continue;
                        }
                        if !before.endpoints.iter().any(moved) {
                            current.endpoints.retain(|e| !moved(e));
                        }
                        if !current.endpoints.contains(end) {
                            current.endpoints.push(end.clone());
                        }
                    }
                }
            }
        }
    }
    super::pruned::project(tx, owner, world, cutoff, body)?;
    let mut supported = BTreeMap::<String, BTreeSet<String>>::new();
    let mut aliases=tx.prepare_cached("SELECT survivor_node_id,at_ms,undone_at_ms,added_aliases_json
        FROM knowledge_world_identity_log WHERE world_record_id=?1 AND kind='merged' AND origin='user'
        AND seq<=?2 AND added_aliases_json IS NOT NULL")?;
    let rows = aliases.query_map(params![world, seq], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, Option<i64>>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    for row in rows {
        let (node, at, undone, added) = row?;
        if cutoff.recorded(at) && !undone.is_some_and(|u| cutoff.recorded(u)) {
            supported
                .entry(node)
                .or_default()
                .extend(serde_json::from_str::<Vec<String>>(&added)?);
        }
    }
    for node in &mut body.nodes {
        node.aliases.retain(|a| {
            supported
                .get(&node.id)
                .is_some_and(|names| names.contains(a))
        });
    }
    authenticate_at(tx, owner, world, &mut body.nodes, Some(cutoff))?;
    body.nodes.sort_by(|a, b| a.id.cmp(&b.id));
    body.claims.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(())
}

pub(super) fn reverse_node_delta(current: &mut GraphNode, before: &GraphNode, after: &GraphNode) {
    current
        .aliases
        .retain(|a| !after.aliases.contains(a) || before.aliases.contains(a));
    for a in &before.aliases {
        if !after.aliases.contains(a) && !current.aliases.contains(a) {
            current.aliases.push(a.clone());
        }
    }
    for key in before
        .properties
        .keys()
        .chain(after.properties.keys())
        .collect::<BTreeSet<_>>()
    {
        let (old, new) = (before.properties.get(key), after.properties.get(key));
        if is_reserved(key) {
            let mut values: Vec<_> = items(current, key).cloned().collect();
            // Keep all witnessed candidates, authenticate them against the cutoff receipt fold afterwards.
            for item in items(before, key) {
                if !values.contains(item) {
                    values.push(item.clone());
                }
            }
            if !values.is_empty() {
                current.properties.insert(key.clone(), Value::Array(values));
            }
            continue;
        }
        if old == new || current.properties.get(key) != new {
            continue;
        }
        if let Some(v) = old {
            current.properties.insert(key.clone(), v.clone());
        } else {
            current.properties.remove(key);
        }
    }
    if current.kind == after.kind {
        current.kind.clone_from(&before.kind);
    }
    if current.description == after.description {
        current.description.clone_from(&before.description);
    }
}
