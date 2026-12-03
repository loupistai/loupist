//! A user join retargets Lens anchors and explicit asset bindings. Remember
//! only opaque membership keys so earlier inspectors keep their original subjects.
use super::{ledger, Action, Receipt};
use crate::knowledge::{canonical::digest_json, KnowledgeResult};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Moves {
    #[serde(skip_serializing_if = "Option::is_none")]
    seq: Option<i64>,
    anchors: BTreeMap<String, [Option<i64>; 2]>,
    assets: BTreeSet<String>,
}

struct Anchor {
    record: String,
    role: String,
    node: String,
    name: String,
    turn: Option<String>,
    at: i64,
}

impl Anchor {
    fn key(&self) -> KnowledgeResult<String> {
        digest_json(&json!([self.record, self.role, self.name, self.turn]))
    }
}

fn anchors(
    tx: &Transaction<'_>,
    owner: &str,
    only: Option<(&str, &str)>,
) -> KnowledgeResult<Vec<Anchor>> {
    let mut query = tx.prepare_cached(
        "SELECT record_id,role,node_id,name_fold,turn_id,created_at_ms
        FROM knowledge_lens_anchors WHERE loupist_id=?1 AND node_id IS NOT NULL
        AND (?2 IS NULL OR node_id IN (?2,?3))",
    )?;
    let rows = query.query_map(params![owner, only.map(|p| p.0), only.map(|p| p.1)], |r| {
        Ok(Anchor {
            record: r.get(0)?,
            role: r.get(1)?,
            node: r.get(2)?,
            name: r.get(3)?,
            turn: r.get(4)?,
            at: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn asset_key(id: &str, created: i64) -> KnowledgeResult<String> {
    digest_json(&json!([id, created]))
}

pub(super) fn capture(
    tx: &Transaction<'_>,
    owner: &str,
    survivor: &str,
    peer: Option<&str>,
    action: Action,
    at_ms: i64,
) -> KnowledgeResult<Moves> {
    let mut moves = Moves::default();
    let Some(peer) = peer else { return Ok(moves) };
    if !matches!(action, Action::Merge | Action::Split) {
        return Ok(moves);
    }
    let rows = anchors(tx, owner, Some((survivor, peer)))?;
    let mut stmt = tx.prepare_cached(
        "SELECT asset_id,created_at_ms FROM knowledge_asset_pages
        WHERE loupist_id=?1 AND entity_id=?2",
    )?;
    let Some(world) = crate::knowledge::catalog::world_record(tx, owner)? else {
        return Ok(moves);
    };
    let Some(head) = &world.revision_id else {
        return Ok(moves);
    };
    moves.seq = super::world_store::verified_sequence(tx, owner, &world.record_id, head)?
        .map(|seq| seq + 1);
    if action == Action::Merge {
        for row in &rows {
            let side = usize::from(row.node == peer);
            moves.anchors.entry(row.key()?).or_default()[side] = Some(row.at);
        }
        moves.anchors.retain(|_, pair| pair[1].is_some());
        for row in stmt.query_map(params![owner, peer], |r| {
            Ok((r.get::<_, String>(0)?, r.get(1)?))
        })? {
            let (id, at) = row?;
            moves.assets.insert(asset_key(&id, at)?);
        }
        return Ok(moves);
    }
    let Some(join) = ledger::live_user_merge(tx, &world.record_id, survivor, peer)? else {
        return Ok(moves);
    };
    let raw: Option<String> = tx.query_row(
        "SELECT g.origin FROM knowledge_growth_events g
         LEFT JOIN knowledge_world_revisions r
           ON r.world_record_id=g.record_id AND r.revision_id=json_extract(
               CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         WHERE g.loupist_id=?1 AND g.record_id=?2 AND g.subject_id=?3 AND g.kind='entity_corrected'
           AND g.actor='user' AND g.at_ms=?5 AND ((r.seq=?4 AND r.origin='correction') OR
             (r.seq IS NULL AND json_extract(CASE WHEN json_valid(g.origin) THEN g.origin END,'$.references.seq')=?4))
         LIMIT 1",
        params![owner, world.record_id, survivor, join.seq, join.at_ms],
        |row| row.get(0),
    ).optional()?;
    let Some(receipt) = raw
        .and_then(|r| Receipt::parse(survivor, &r))
        .filter(|r| r.action == Action::Merge && r.other_node_id.as_deref() == Some(peer))
    else {
        return Ok(moves);
    };
    let original = receipt.references;
    let occupied = rows
        .iter()
        .filter(|row| row.node == peer)
        .map(Anchor::key)
        .collect::<KnowledgeResult<BTreeSet<_>>>()?;
    // Mention anchors index links in the current Lens text. A later split does
    // not rewrite that text; its historical links are reconstructed at read time.
    let mut restorations = Vec::new();
    for row in rows
        .iter()
        .filter(|r| r.node == survivor && r.role != "mention")
    {
        let key = row.key()?;
        let Some(pair) = original.anchors.get(&key) else {
            continue;
        };
        let Some(when) = pair[1] else { continue };
        if occupied.contains(&key) || pair[0].unwrap_or(when) != row.at {
            continue;
        }
        restorations.push((row, key, *pair, when));
    }
    if !restorations.is_empty() {
        let pages = restorations
            .iter()
            .map(|(row, ..)| row.record.clone())
            .collect();
        super::repair::publish_lens_retargets(tx, owner, &BTreeMap::new(), &pages, at_ms)?;
    }
    for (row, key, pair, when) in restorations {
        if pair[0].is_none() {
            tx.execute("UPDATE knowledge_lens_anchors SET node_id=?7 WHERE loupist_id=?1 AND record_id=?2 AND role=?3 AND node_id=?4 AND name_fold=?5 AND turn_id IS ?6",
                params![owner,row.record,row.role,survivor,row.name,row.turn,peer])?;
        } else {
            tx.execute("INSERT OR IGNORE INTO knowledge_lens_anchors(loupist_id,record_id,role,node_id,name_fold,turn_id,created_at_ms) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![owner,row.record,row.role,peer,row.name,row.turn,when])?;
        }
        moves.anchors.insert(key, pair);
    }
    let assets = stmt
        .query_map(params![owner, survivor], |r| {
            Ok((r.get::<_, String>(0)?, r.get(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (id, at) in assets {
        let key = asset_key(&id, at)?;
        if original.assets.contains(&key) {
            tx.execute("UPDATE knowledge_asset_pages SET entity_id=?3 WHERE loupist_id=?1 AND asset_id=?2 AND entity_id=?4",params![owner,id,peer,survivor])?;
            moves.assets.insert(key);
        }
    }
    Ok(moves)
}

pub(crate) struct DatedReferences(Vec<(String, String, Action, Moves)>);
impl DatedReferences {
    pub(crate) fn load(tx: &Transaction<'_>, owner: &str, until: i64) -> KnowledgeResult<Self> {
        let mut query = tx.prepare_cached(
            "WITH events AS (
                SELECT g.record_id AS world, g.subject_id AS survivor, g.at_ms, g.rowid AS ordering,
                       CASE WHEN json_valid(g.origin) THEN g.origin END AS receipt,
                       json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,
                                    '$.revisionId') AS revision
                FROM knowledge_growth_events g JOIN knowledge_records w
                  ON w.record_id=g.record_id AND w.owner_loupist_id=g.loupist_id AND w.kind='world'
                WHERE g.loupist_id=?1 AND g.kind='entity_corrected' AND g.actor='user' AND g.at_ms>?2
             ), actions AS (
                SELECT e.*, json_extract(e.receipt,'$.action') AS action,
                       json_extract(e.receipt,'$.otherNodeId') AS peer,
                       COALESCE(r.seq,json_extract(e.receipt,'$.references.seq')) AS sequence
                FROM events e LEFT JOIN knowledge_world_revisions r
                  ON r.world_record_id=e.world AND r.revision_id=e.revision
                WHERE e.revision IS NOT NULL
             )
             SELECT a.survivor,a.receipt FROM actions a JOIN knowledge_world_identity_log i
               ON i.world_record_id=a.world AND i.survivor_node_id=a.survivor AND i.absorbed_node_id=a.peer
             WHERE i.kind='merged' AND i.origin='user' AND i.absorbed_json IS NOT NULL
               AND ((a.action='merge' AND i.seq=a.sequence AND i.at_ms=a.at_ms)
                 OR (a.action='split' AND i.undone_seq=a.sequence AND i.undone_at_ms=a.at_ms))
             ORDER BY a.ordering DESC"
        )?;
        let mut out = Vec::new();
        for row in query.query_map(params![owner, until], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })? {
            let (id, origin) = row?;
            let Some(receipt) = Receipt::parse(&id, &origin) else {
                continue;
            };
            if receipt.references.anchors.is_empty() && receipt.references.assets.is_empty() {
                continue;
            }
            if let Some(peer) = receipt.other_node_id {
                out.push((id, peer, receipt.action, receipt.references));
            }
        }
        Ok(Self(out))
    }

    pub(crate) fn asset(
        &self,
        id: &str,
        created: i64,
        mut node: String,
    ) -> KnowledgeResult<String> {
        if self.0.is_empty() {
            return Ok(node);
        }
        let key = asset_key(id, created)?;
        for (survivor, peer, action, moves) in &self.0 {
            let (from, to) = if *action == Action::Merge {
                (survivor, peer)
            } else {
                (peer, survivor)
            };
            if node == *from && moves.assets.contains(&key) {
                node = to.clone()
            }
        }
        Ok(node)
    }

    fn reverse(&self, key: &str, ids: &mut BTreeMap<String, i64>) {
        for (a, b, kind, moves) in &self.0 {
            let Some(&before) = moves.anchors.get(key) else {
                continue;
            };
            let joined = [before[0].or(before[1]), None];
            let (from, to) = if *kind == Action::Merge {
                (joined, before)
            } else {
                (before, joined)
            };
            if [ids.get(a).copied(), ids.get(b).copied()] != from {
                continue;
            }
            for (id, at) in [a, b].into_iter().zip(to) {
                if let Some(at) = at {
                    ids.insert(id.clone(), at);
                } else {
                    ids.remove(id);
                }
            }
        }
    }

    pub(crate) fn anchored_pages(
        &self,
        tx: &Transaction<'_>,
        owner: &str,
        node: &str,
        until: i64,
    ) -> KnowledgeResult<Option<BTreeSet<(String, String)>>> {
        if self.0.is_empty() {
            return Ok(None);
        }
        let mut groups = BTreeMap::<_, (String, String, BTreeMap<String, i64>)>::new();
        for a in anchors(tx, owner, None)? {
            let (_, _, ids) = groups
                .entry(a.key()?)
                .or_insert_with(|| (a.record.clone(), a.role.clone(), BTreeMap::new()));
            ids.insert(a.node, a.at);
        }
        let mut visible = BTreeSet::new();
        for (key, (record, role, mut ids)) in groups {
            self.reverse(&key, &mut ids);
            if ids.get(node).is_some_and(|at| *at <= until) {
                visible.insert((record, role));
            }
        }
        Ok(Some(visible))
    }
}
