//! Past a rotated row log, I1 still knows each user join and the roles it
//! moved. Durable growth witnesses fence reused claims and ambiguous batches.
use super::{ledger, Action, Cutoff, Receipt, Undo, MERGES};
use crate::knowledge::{canonical::digest_json, ClaimEndpoint, KnowledgeResult, WorldSnapshotBody};
use rusqlite::{params, Transaction};
use std::collections::BTreeMap;

pub(super) fn project(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    cutoff: Cutoff,
    body: &mut WorldSnapshotBody,
) -> KnowledgeResult<()> {
    let first: Option<i64> = tx.query_row(
        "SELECT MIN(seq) FROM knowledge_world_revisions WHERE world_record_id=?1",
        [world],
        |r| r.get(0),
    )?;
    let Some(first) = first.filter(|s| *s > 1) else {
        return Ok(());
    };
    let mut stmt = tx.prepare_cached("SELECT seq,at_ms,undone_seq,undone_at_ms,survivor_node_id,absorbed_node_id
        FROM knowledge_world_identity_log WHERE world_record_id=?1 AND kind='merged' AND origin='user' AND seq<?2
          AND absorbed_json IS NOT NULL AND survivor_before_json IS NOT NULL ORDER BY seq")?;
    let rows = stmt.query_map(params![world, first], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, Option<i64>>(2)?,
            r.get::<_, Option<i64>>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
        ))
    })?;
    let mut excluded = BTreeMap::new();
    for row in rows {
        let (seq, at, undone, undone_at, survivor, absorbed) = row?;
        if !cutoff.recorded(at) {
            excluded.insert(seq, (seq, at, false, survivor.clone(), absorbed.clone()));
        }
        if let Some((undo, tm)) = undone
            .zip(undone_at)
            .filter(|(s, t)| *s < first && !cutoff.recorded(*t))
        {
            excluded.insert(undo, (seq, tm, true, survivor, absorbed));
        }
    }
    for (_, (seq, at, split, survivor, absorbed)) in excluded.into_iter().rev() {
        let Some(d) = ledger::user_merge_at(tx, world, &survivor, &absorbed, Some(seq), false)?
        else {
            continue;
        };
        let hash = digest_json(&serde_json::to_value(Undo {
            at_ms: d.at_ms,
            node: d.merge.absorbed.clone(),
            claim_ids: d
                .merge
                .endpoints
                .iter()
                .map(|e| e.claim_id.clone())
                .collect(),
        })?)?;
        let mut events = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(tx, "SELECT rowid,origin FROM knowledge_growth_events
            WHERE record_id=?1 AND loupist_id=?2 AND actor='user' AND kind='entity_corrected' AND subject_id=?3
            AND at_ms=?4 AND origin IS NOT NULL AND json_type(CASE WHEN json_valid(publication_json) THEN publication_json END,'$.revisionId')='text'
            ORDER BY rowid"))?;
        let matches = events.query_map(params![world, owner, survivor, at], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut witness = None;
        for row in matches {
            let (order, raw) = row?;
            let Some(receipt) = Receipt::parse(&survivor, &raw) else {
                continue;
            };
            let expected = if split { Action::Split } else { Action::Merge };
            let proofs = if split {
                &receipt.previous
            } else {
                &receipt.properties
            };
            if receipt.action == expected
                && receipt.other_node_id.as_deref() == Some(&absorbed)
                && proofs
                    .get(&survivor)
                    .and_then(|p| p.get(MERGES))
                    .is_some_and(|s| s.contains(&hash))
            {
                witness = Some(order);
                break;
            }
        }
        let (from, to) = if split {
            (&absorbed, &survivor)
        } else {
            (&survivor, &absorbed)
        };
        let node_proven = if let Some(order) = witness {
            !ambiguous(tx, world, owner, order, "entity_added", &absorbed)?
        } else {
            false
        };
        if node_proven {
            if split {
                body.nodes.retain(|n| n.id != absorbed);
            } else if !body.nodes.iter().any(|n| n.id == absorbed) {
                body.nodes.push(d.merge.absorbed.clone());
            }
            if let Some(n) = body.nodes.iter_mut().find(|n| n.id == survivor) {
                let before = &d.merge.survivor_before;
                let joined = super::joined_identity(before.clone(), &d.merge.absorbed)?;
                let (old, new) = if split {
                    (&joined, before)
                } else {
                    (before, &joined)
                };
                super::history::reverse_node_delta(n, old, new);
            }
        }
        for position in &d.merge.endpoints {
            if !split && witness.is_some() && !body.claims.iter().any(|c| c.id == position.claim_id)
            {
                if let Some(claim) = d.merge.dropped.get(&position.claim_id) {
                    if node_proven {
                        body.claims.push(claim.clone());
                    }
                    continue;
                }
            }
            let Some(c) = body.claims.iter_mut().find(|c| c.id == position.claim_id) else {
                continue;
            };
            if d.merge.dropped.contains_key(&c.id) {
                continue;
            }
            let current = ClaimEndpoint {
                role: position.role.clone(),
                node_id: from.clone(),
            };
            if !c.endpoints.contains(&current) {
                continue;
            }
            let lifetime = if let Some(order) = witness {
                !ambiguous(tx, world, owner, order, "claim_added", &c.id)?
            } else {
                false
            };
            c.endpoints.retain(|e| e != &current);
            if node_proven && lifetime {
                let original = ClaimEndpoint {
                    role: position.role.clone(),
                    node_id: to.clone(),
                };
                if !c.endpoints.contains(&original) {
                    c.endpoints.push(original);
                }
            }
        }
    }
    body.claims.retain(|c| !c.endpoints.is_empty());
    Ok(())
}

fn ambiguous(
    tx: &Transaction<'_>,
    world: &str,
    owner: &str,
    order: i64,
    kind: &str,
    id: &str,
) -> KnowledgeResult<bool> {
    Ok(tx.query_row(&crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events g
        LEFT JOIN knowledge_world_revisions r ON r.world_record_id=g.record_id AND r.revision_id=json_extract(
            CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
        WHERE g.record_id=?1 AND g.loupist_id=?2 AND g.rowid>?3
        AND (g.kind='world_restored'
        OR (g.kind='growth_truncated' AND (r.seq IS NULL OR EXISTS(SELECT 1 FROM knowledge_world_row_log l
            WHERE l.world_record_id=g.record_id AND l.seq=r.seq AND l.kind=CASE WHEN ?4='claim_added' THEN 'claim' ELSE 'node' END
            AND l.object_id=?5 AND (l.before_json IS NULL OR l.after_json IS NULL))))
        OR (g.kind=?4 AND g.subject_id=?5 AND NOT (?4='entity_added' AND EXISTS(
            SELECT 1 FROM knowledge_growth_events u WHERE u.record_id=g.record_id AND u.loupist_id=g.loupist_id
            AND u.kind='entity_corrected' AND u.actor='user' AND u.publication_json=g.publication_json
            AND json_extract(CASE WHEN json_valid(u.origin) THEN u.origin END,'$.kind')='entity_correction'
            AND json_extract(CASE WHEN json_valid(u.origin) THEN u.origin END,'$.action')='split'
            AND json_extract(CASE WHEN json_valid(u.origin) THEN u.origin END,'$.otherNodeId')=g.subject_id)))))"),
        params![world,owner,order,kind,id],|r|r.get(0))?)
}
