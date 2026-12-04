//! Remove contributions of an erased absorbed node, including through a chain
//! of joins. Each survivor keeps fields and aliases it held independently.
use super::{
    is_reserved, joined_identity, ledger, set, user_aliases, Action, GraphNode, KnowledgeResult,
    Receipt, ALIASES,
};
use crate::knowledge::shared_pack::ImportRefs;
use rusqlite::Connection;
use std::collections::{BTreeMap, BTreeSet};

struct Contribution {
    original: GraphNode,
    retained: GraphNode,
}

impl Contribution {
    fn restrict(&self, node: &mut GraphNode) -> KnowledgeResult<()> {
        let (old, keep) = (&self.original, &self.retained);
        node.aliases
            .retain(|a| !old.aliases.contains(a) || keep.aliases.contains(a));
        let aliases: Vec<_> = user_aliases(node)
            .filter(|a| !user_aliases(old).any(|s| s == *a) || user_aliases(keep).any(|s| s == *a))
            .map(str::to_owned)
            .collect();
        set(node, ALIASES, &aliases)?;
        for (key, value) in &old.properties {
            if !is_reserved(key) && node.properties.get(key) == Some(value) {
                match keep.properties.get(key) {
                    Some(v) => {
                        node.properties.insert(key.clone(), v.clone());
                    }
                    None => {
                        node.properties.remove(key);
                    }
                }
            }
        }
        if node.description == old.description {
            node.description.clone_from(&keep.description);
        } else if old.description != keep.description && !old.description.is_empty() {
            if let Some(later) = node
                .description
                .strip_prefix(&old.description)
                .and_then(|text| text.strip_prefix('\n'))
            {
                node.description = if keep.description.is_empty() {
                    later.to_owned()
                } else {
                    format!("{}\n{later}", keep.description)
                };
            }
        }
        if node.kind == old.kind {
            node.kind.clone_from(&keep.kind);
        }
        Ok(())
    }
}

pub(in crate::knowledge) fn erase(
    tx: &Connection,
    world: &str,
    erased: &ImportRefs,
    nodes: &mut [GraphNode],
) -> KnowledgeResult<()> {
    if erased.nodes.is_empty() {
        return Ok(());
    }
    let mut stmt = tx.prepare_cached(
        "SELECT survivor_node_id,absorbed_node_id,survivor_before_json,absorbed_json FROM knowledge_world_identity_log
        WHERE world_record_id=?1 AND kind='merged' AND undone_seq IS NULL
        AND absorbed_json IS NOT NULL AND survivor_before_json IS NOT NULL ORDER BY seq,rowid",
    )?;
    let rows = stmt.query_map([world], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    let mut changes = BTreeMap::<String, Vec<Contribution>>::new();
    for row in rows {
        let (survivor, absorbed, left, right) = row?;
        if !erased.nodes.contains(&absorbed)
            && !changes.contains_key(&absorbed)
            && !changes.contains_key(&survivor)
        {
            continue;
        }
        let left: GraphNode = serde_json::from_str(&left)?;
        let right: GraphNode = serde_json::from_str(&right)?;
        let original = joined_identity(left.clone(), &right)?;
        let mut retained = left;
        for change in changes.get(&survivor).into_iter().flatten() {
            change.restrict(&mut retained)?;
        }
        if !erased.nodes.contains(&absorbed) {
            let mut source = right;
            for change in changes.get(&absorbed).into_iter().flatten() {
                change.restrict(&mut source)?;
            }
            retained = joined_identity(retained, &source)?;
        }
        changes
            .entry(survivor)
            .or_default()
            .push(Contribution { original, retained });
    }
    if changes.is_empty() {
        return Ok(());
    }
    // An alias once inherited at a join can subsequently be removed and added
    // directly by the owner. Preserve the most recent author of its addition.
    let mut authored = BTreeMap::<String, BTreeSet<String>>::new();
    let mut receipts=tx.prepare_cached("SELECT g.subject_id,g.origin FROM knowledge_growth_events g JOIN knowledge_records w
        ON w.record_id=g.record_id AND w.owner_loupist_id=g.loupist_id WHERE g.record_id=?1 AND g.kind='entity_corrected'
        AND g.actor='user' AND g.subject_id IS NOT NULL AND g.origin IS NOT NULL ORDER BY g.rowid")?;
    let rows = receipts.query_map([world], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (subject, raw) = row?;
        let Some(receipt) = Receipt::parse(&subject, &raw) else {
            continue;
        };
        for (id, after) in &receipt.properties {
            if !changes.contains_key(id) {
                continue;
            }
            let empty = BTreeSet::new();
            let old = receipt
                .previous
                .get(id)
                .and_then(|r| r.get(ALIASES))
                .unwrap_or(&empty);
            let new = after.get(ALIASES).unwrap_or(&empty);
            let direct = authored.entry(id.to_owned()).or_default();
            direct.retain(|hash| new.contains(hash));
            for added in new.difference(old) {
                if receipt.action == Action::AddAlias {
                    direct.insert(added.clone());
                } else {
                    direct.remove(added);
                }
            }
        }
    }
    let mut witnessed = BTreeMap::<String, BTreeSet<String>>::new();
    let mut stmt = tx.prepare_cached(
        "SELECT i.survivor_node_id,i.absorbed_json,e.source_record_id,e.span_id
        FROM knowledge_world_identity_log i JOIN knowledge_world_episodes e
        ON e.episode_id=i.episode_id AND e.world_record_id=i.world_record_id
        WHERE i.world_record_id=?1 AND i.kind='resolved' AND i.absorbed_json IS NOT NULL",
    )?;
    let rows = stmt.query_map([world], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    for row in rows {
        let (id, raw, source, span) = row?;
        if erased.sources.contains(&source) || erased.spans.contains(&span) {
            continue;
        }
        let Ok(mention) = serde_json::from_str::<ledger::Mention>(&raw) else {
            continue;
        };
        witnessed
            .entry(id)
            .or_default()
            .extend(std::iter::once(mention.name).chain(mention.aliases));
    }
    for node in nodes {
        let Some(edits) = changes.get(&node.id) else {
            continue;
        };
        let independent: Vec<_> = node
            .aliases
            .iter()
            .filter(|a| witnessed.get(&node.id).is_some_and(|all| all.contains(*a)))
            .cloned()
            .collect();
        let mut direct = BTreeSet::new();
        if let Some(hashes) = authored.get(&node.id) {
            for alias in user_aliases(node) {
                let hash = crate::knowledge::canonical::digest_json(&serde_json::json!(alias))?;
                if hashes.contains(&hash) {
                    direct.insert(alias.to_owned());
                }
            }
        }
        for change in edits {
            change.restrict(node)?;
        }
        node.aliases.extend(independent);
        node.aliases.sort();
        node.aliases.dedup();
        direct.extend(user_aliases(node).map(str::to_owned));
        set(node, ALIASES, &direct.into_iter().collect::<Vec<_>>())?;
    }
    Ok(())
}
