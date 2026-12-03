//! Records entity joins in the World publication that applies them.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::model::{mint_id, GraphClaim, GraphNode};
use super::world_store::encode;
use super::KnowledgeResult;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MergeOrigin {
    Repair,
    User,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResolutionOrigin {
    Resolver,
    SameChunk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Mention {
    pub name: String,
    pub kind: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct ClaimMove {
    pub claim_id: String,
    pub role: String,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Merge {
    pub absorbed: GraphNode,
    pub survivor_before: GraphNode,
    pub added_aliases: Vec<String>,
    pub endpoints: BTreeSet<ClaimMove>,
    pub dropped: BTreeMap<String, GraphClaim>,
}

pub(crate) struct Resolved {
    pub origin: ResolutionOrigin,
    pub mention: Mention,
    pub survivor_node_id: String,
    pub added_aliases: Vec<String>,
    pub endpoints: BTreeSet<ClaimMove>,
}

pub(crate) enum IdentityDecision {
    Merged {
        origin: MergeOrigin,
        merge: Box<Merge>,
    },
    Resolved {
        episode_id: String,
        resolution: Resolved,
    },
}

pub(crate) fn write(
    connection: &Connection,
    world: &str,
    seq: i64,
    decisions: &[IdentityDecision],
) -> KnowledgeResult<()> {
    if decisions.is_empty() {
        return Ok(());
    }
    let at_ms: i64 = connection.query_row(
        "SELECT at_ms FROM knowledge_world_revisions WHERE world_record_id = ?1 AND seq = ?2",
        params![world, seq],
        |row| row.get(0),
    )?;
    let mut log = connection.prepare_cached(
        "INSERT INTO knowledge_world_identity_log (
             world_record_id, decision_id, seq, at_ms, origin, kind, survivor_node_id,
             absorbed_node_id, absorbed_json, survivor_before_json, episode_id, added_aliases_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
    )?;
    let mut claims = connection.prepare_cached(
        "INSERT INTO knowledge_world_identity_claims (
             world_record_id, decision_id, claim_id, role, dropped_json
         ) VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    for decision in decisions {
        let id = mint_id("idd");
        let (endpoints, dropped) = match decision {
            IdentityDecision::Merged { origin, merge } => {
                let origin = match origin {
                    MergeOrigin::Repair => "repair",
                    MergeOrigin::User => "user",
                };
                log.execute(params![
                    world,
                    id,
                    seq,
                    at_ms,
                    origin,
                    "merged",
                    merge.survivor_before.id,
                    merge.absorbed.id,
                    encode(&merge.absorbed)?,
                    encode(&merge.survivor_before)?,
                    Option::<String>::None,
                    encode(&merge.added_aliases)?,
                ])?;
                (&merge.endpoints, Some(&merge.dropped))
            }
            IdentityDecision::Resolved {
                episode_id,
                resolution,
            } => {
                let origin = match resolution.origin {
                    ResolutionOrigin::Resolver => "resolver",
                    ResolutionOrigin::SameChunk => "same_chunk",
                };
                log.execute(params![
                    world,
                    id,
                    seq,
                    at_ms,
                    origin,
                    "resolved",
                    resolution.survivor_node_id,
                    Option::<String>::None,
                    encode(&resolution.mention)?,
                    Option::<String>::None,
                    episode_id,
                    encode(&resolution.added_aliases)?,
                ])?;
                (&resolution.endpoints, None)
            }
        };
        for endpoint in endpoints {
            let dropped_json = dropped
                .and_then(|claims| claims.get(&endpoint.claim_id))
                .map(encode)
                .transpose()?;
            claims.execute(params![
                world,
                id,
                endpoint.claim_id,
                endpoint.role,
                dropped_json
            ])?;
        }
    }
    Ok(())
}

pub(super) struct RecordedMerge {
    pub id: String,
    pub seq: i64,
    pub at_ms: i64,
    pub merge: Merge,
}

/// A purged, missing or already undone decision offers no undo.
pub(super) fn live_user_merge(
    tx: &Connection,
    world: &str,
    survivor: &str,
    absorbed: &str,
) -> KnowledgeResult<Option<RecordedMerge>> {
    user_merge_at(tx, world, survivor, absorbed, None, false)
}

/// At a historical publication either the original merge sequence or the exact undo sequence
/// identifies the row, even when this user has merged and split the same two IDs more than once.
pub(super) fn user_merge_at(
    tx: &Connection,
    world: &str,
    survivor: &str,
    absorbed: &str,
    seq: Option<i64>,
    split: bool,
) -> KnowledgeResult<Option<RecordedMerge>> {
    use rusqlite::OptionalExtension;
    let mut stmt = tx.prepare_cached(
        "SELECT decision_id,seq,at_ms,absorbed_json,survivor_before_json,added_aliases_json
         FROM knowledge_world_identity_log WHERE world_record_id=?1 AND survivor_node_id=?2
         AND absorbed_node_id=?3 AND origin='user' AND kind='merged'
         AND ((?4 IS NULL AND undone_seq IS NULL) OR (?5=0 AND seq=?4) OR (?5=1 AND undone_seq=?4))
         AND absorbed_json IS NOT NULL AND survivor_before_json IS NOT NULL AND added_aliases_json IS NOT NULL
         ORDER BY seq DESC LIMIT 1")?;
    let row = stmt
        .query_row(params![world, survivor, absorbed, seq, split], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })
        .optional()?;
    let Some((id, seq, at_ms, other, before, added)) = row else {
        return Ok(None);
    };
    let mut merge = Merge {
        absorbed: serde_json::from_str(&other)?,
        survivor_before: serde_json::from_str(&before)?,
        added_aliases: serde_json::from_str(&added)?,
        endpoints: BTreeSet::new(),
        dropped: BTreeMap::new(),
    };
    if merge.absorbed.id != absorbed || merge.survivor_before.id != survivor {
        return Ok(None);
    }
    let mut statement = tx.prepare_cached(
        "SELECT claim_id, role, dropped_json FROM knowledge_world_identity_claims
         WHERE world_record_id=?1 AND decision_id=?2 ORDER BY claim_id,role",
    )?;
    let rows = statement.query_map(params![world, id], |r| {
        Ok((
            ClaimMove {
                claim_id: r.get(0)?,
                role: r.get(1)?,
            },
            r.get::<_, Option<String>>(2)?,
        ))
    })?;
    for row in rows {
        let (endpoint, dropped) = row?;
        if let Some(dropped) = dropped {
            merge
                .dropped
                .insert(endpoint.claim_id.clone(), serde_json::from_str(&dropped)?);
        }
        merge.endpoints.insert(endpoint);
    }
    Ok(Some(RecordedMerge {
        id,
        seq,
        at_ms,
        merge,
    }))
}

pub(super) fn retained(
    tx: &Connection,
    world: &str,
    seq: i64,
    revision: &str,
) -> KnowledgeResult<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_world_revisions last
         WHERE last.world_record_id=?1 AND last.revision_id=?3 AND last.seq>=?2 AND
         (SELECT COUNT(*) FROM knowledge_world_revisions r WHERE r.world_record_id=?1
         AND r.seq BETWEEN ?2 AND last.seq)=last.seq-?2+1 AND
         EXISTS(SELECT 1 FROM knowledge_world_checkpoints c WHERE c.world_record_id=?1 AND c.seq<=?2))",
        params![world,seq,revision], |r| r.get(0))?)
}

/// A distinct claim ID in X17 can represent several moved roles. The original
/// publication proves that every such role is still present in I1.
pub(super) fn complete_user_roles(
    tx: &Connection,
    world: &str,
    decision: &RecordedMerge,
) -> KnowledgeResult<bool> {
    let merge = &decision.merge;
    let removed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_world_row_log WHERE world_record_id=?1 AND seq=?2
         AND kind='node' AND object_id=?3 AND before_json IS NOT NULL AND after_json IS NULL)",
        params![world, decision.seq, merge.absorbed.id],
        |r| r.get(0),
    )?;
    if !removed {
        return Ok(false);
    }
    let mut stmt = tx.prepare_cached(
        "SELECT object_id,before_json,after_json IS NULL FROM knowledge_world_row_log
         WHERE world_record_id=?1 AND seq=?2 AND kind='claim' AND before_json IS NOT NULL",
    )?;
    let rows = stmt.query_map(params![world, decision.seq], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, bool>(2)?,
        ))
    })?;
    let mut moves = BTreeSet::new();
    let mut dropped = BTreeMap::new();
    for row in rows {
        let (id, raw, removed) = row?;
        let claim: GraphClaim = serde_json::from_str(&raw)?;
        let affected: Vec<_> = claim
            .endpoints
            .iter()
            .filter(|e| e.node_id == merge.absorbed.id)
            .map(|e| ClaimMove {
                claim_id: id.clone(),
                role: e.role.clone(),
            })
            .collect();
        if !affected.is_empty() {
            moves.extend(affected);
            if removed {
                dropped.insert(id, claim);
            }
        }
    }
    Ok(moves == merge.endpoints && dropped == merge.dropped)
}

pub(super) fn restore_roles(
    tx: &Connection,
    world: &str,
    decision: &RecordedMerge,
    claims: &mut [GraphClaim],
) -> KnowledgeResult<()> {
    use super::world_store::log;
    let merge = &decision.merge;
    let survivor = &merge.survivor_before.id;
    let absorbed = &merge.absorbed.id;
    for claim in claims {
        let moved: Vec<_> = merge
            .endpoints
            .iter()
            .filter(|e| e.claim_id == claim.id)
            .collect();
        if moved.is_empty() || merge.dropped.contains_key(&claim.id) {
            continue;
        }
        let history = log::history(tx, world, "claim", &claim.id)?;
        let Some(change) = history.iter().find(|c| c.seq == decision.seq) else {
            continue;
        };
        let (Some(before), Some(after)) = (&change.before_json, &change.after_json) else {
            continue;
        };
        let original: GraphClaim = serde_json::from_str(before)?;
        let mut images = vec![(decision.seq, serde_json::from_str::<GraphClaim>(after)?)];
        let mut continuous = true;
        for later in history.iter().filter(|c| c.seq > decision.seq) {
            let (Some(before), Some(after)) = (&later.before_json, &later.after_json) else {
                continuous = false;
                break;
            };
            let before: GraphClaim = serde_json::from_str(before)?;
            if Some(&before) != images.last().map(|(_, c)| c) {
                continuous = false;
                break;
            }
            images.push((later.seq, serde_json::from_str(after)?));
        }
        if !continuous {
            continue;
        }
        for endpoint in moved {
            let has = |c: &GraphClaim, node: &str| {
                c.endpoints
                    .iter()
                    .any(|e| e.role == endpoint.role && e.node_id == node)
            };
            if !has(&original, absorbed)
                || !has(claim, survivor)
                || !still_owned(tx, world, decision.seq, survivor, endpoint, &images)?
            {
                continue;
            }
            // Both nodes may have had this role before the join collapsed the duplicate.
            if !has(&original, survivor) {
                claim
                    .endpoints
                    .retain(|e| e.role != endpoint.role || &e.node_id != survivor);
            }
            if !has(claim, absorbed) {
                claim.endpoints.push(super::model::ClaimEndpoint {
                    node_id: absorbed.clone(),
                    role: endpoint.role.clone(),
                });
            }
        }
    }
    Ok(())
}

/// A nested join and its own split preserve endpoint ownership. An independent move,
/// even one subsequently edited back to the survivor, breaks that proof.
fn still_owned(
    tx: &Connection,
    world: &str,
    start: i64,
    survivor: &str,
    endpoint: &ClaimMove,
    images: &[(i64, GraphClaim)],
) -> KnowledgeResult<bool> {
    let has = |claim: &GraphClaim, node: &str| {
        claim
            .endpoints
            .iter()
            .any(|e| e.role == endpoint.role && e.node_id == node)
    };
    if images.iter().all(|(_, c)| has(c, survivor)) {
        return Ok(true);
    }
    let mut stmt=tx.prepare_cached("SELECT l.seq,l.undone_seq,l.absorbed_node_id,l.survivor_node_id FROM knowledge_world_identity_log l
        JOIN knowledge_world_identity_claims c USING(world_record_id,decision_id)
        WHERE l.world_record_id=?1 AND l.kind='merged' AND l.seq>?2 AND c.claim_id=?3 AND c.role=?4 AND c.dropped_json IS NULL
        ORDER BY l.seq,l.rowid")?;
    let mut steps = BTreeMap::<i64, Vec<(String, String)>>::new();
    let rows = stmt.query_map(
        params![world, start, endpoint.claim_id, endpoint.role],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        },
    )?;
    for row in rows {
        let (seq, undone, from, to) = row?;
        if let Some(at) = undone {
            steps
                .entry(at)
                .or_default()
                .push((to.clone(), from.clone()));
        }
        steps.entry(seq).or_default().push((from, to));
    }
    let mut owner = survivor;
    for (seq, image) in images {
        for (from, to) in steps.get(seq).into_iter().flatten() {
            if owner == from {
                owner = to;
            }
        }
        if !has(image, owner) {
            return Ok(false);
        }
    }
    Ok(owner == survivor)
}

pub(super) fn continuous_member(
    tx: &Connection,
    world: &str,
    id: &str,
    start: i64,
    key: &str,
    value: &serde_json::Value,
) -> KnowledgeResult<bool> {
    for change in super::world_store::log::history(tx, world, "node", id)?
        .into_iter()
        .filter(|change| change.seq >= start)
    {
        let Some(raw) = change.after_json else {
            return Ok(false);
        };
        let body: GraphNode = serde_json::from_str(&raw)?;
        if !body
            .properties
            .get(key)
            .and_then(serde_json::Value::as_array)
            .is_some_and(|values| values.contains(value))
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) fn unabsorb_node(
    tx: &Connection,
    world: &str,
    node: &mut GraphNode,
    decision: &RecordedMerge,
) -> KnowledgeResult<()> {
    let merge = &decision.merge;
    let before = &merge.survivor_before;
    let history: Vec<GraphNode> = super::world_store::log::history(tx, world, "node", &node.id)?
        .into_iter()
        .filter(|change| change.seq >= decision.seq)
        .filter_map(|change| change.after_json)
        .map(|json| serde_json::from_str(&json))
        .collect::<Result<_, _>>()?;
    let mut subsequently_acquired = BTreeSet::new();
    let mut stmt=tx.prepare_cached("SELECT absorbed_json FROM knowledge_world_identity_log WHERE world_record_id=?1 AND survivor_node_id=?2
        AND seq>?3 AND undone_seq IS NULL AND absorbed_json IS NOT NULL")?;
    let rows = stmt.query_map(params![world, node.id, decision.seq], |r| {
        r.get::<_, String>(0)
    })?;
    for row in rows {
        let value: serde_json::Value = serde_json::from_str(&row?)?;
        if let Some(name) = value["name"].as_str() {
            subsequently_acquired.insert(name.to_owned());
        }
        subsequently_acquired.extend(
            value["aliases"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|a| a.as_str().map(str::to_owned)),
        );
    }
    node.aliases.retain(|a| {
        !merge.added_aliases.contains(a)
            || subsequently_acquired.contains(a)
            || history.iter().any(|image| !image.aliases.contains(a))
    });
    for (key, value) in &merge.absorbed.properties {
        if !super::world_entity_corrections::is_reserved(key)
            && !before.properties.contains_key(key)
            && node.properties.get(key) == Some(value)
            && history.iter().all(|n| n.properties.get(key) == Some(value))
        {
            node.properties.remove(key);
        }
    }
    let mut merged = before.clone();
    super::entity_codes::repair::absorb(&mut merged, &merge.absorbed);
    if node.description == merged.description
        && history.iter().all(|n| n.description == merged.description)
    {
        node.description.clone_from(&before.description);
    }
    if node.kind == merged.kind && history.iter().all(|n| n.kind == merged.kind) {
        node.kind.clone_from(&before.kind);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::entity_codes::repair::repair_world;
    use crate::knowledge::model::{
        BindingRole, ClaimEndpoint, ClaimStatus, DependencyRole, EvidenceBinding, EvidenceRevision,
        SealWorld,
    };
    use crate::knowledge::{CreateRecord, KnowledgeStore, RecordKind};

    #[derive(Clone, Copy, Debug)]
    enum Join {
        Dedup,
        User,
        Repair,
    }

    const OWNER: &str = "loupist-identity";
    const AT: i64 = 1_700_000_000_000;

    fn node(id: &str, name: &str) -> GraphNode {
        GraphNode {
            id: format!("nod_{id:0<32}"),
            name: name.into(),
            kind: "Organization".into(),
            aliases: Vec::new(),
            description: String::new(),
            source_role: "source".into(),
            properties: BTreeMap::new(),
        }
    }

    fn claim(id: &str, source: &GraphNode, target: &GraphNode) -> GraphClaim {
        GraphClaim {
            id: format!("clm_{id:0<32}"),
            proposition: format!("{} works with {}.", source.name, target.name),
            attribution: "Identity fixture".into(),
            relation: "PARTNERS_WITH".into(),
            endpoints: vec![
                ClaimEndpoint {
                    node_id: source.id.clone(),
                    role: "source".into(),
                },
                ClaimEndpoint {
                    node_id: target.id.clone(),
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
        }
    }

    #[test]
    fn oracle_records_chained_joins_and_only_new_claims() {
        let count = crate::commands::knowledge::as_of_oracle::oracle_seed_count(24) as usize;
        for seed in 0..count {
            let mut plan = [Join::Dedup, Join::User, Join::Repair];
            plan.sort_by_cached_key(|step| {
                crate::util::sha256(format!("{seed}:{step:?}").as_bytes())
            });
            check_join_order(seed, plan);
        }
    }

    #[test]
    fn a_new_spelling_does_not_capture_a_reasserted_survivor_claim() {
        check_join_order(0, [Join::Dedup, Join::User, Join::Repair]);
    }

    fn check_join_order(seed: usize, plan: [Join; 3]) {
        use crate::knowledge::graph_jobs::{
            storage_publication_tests::retain, GraphProcessingSettings,
        };
        use crate::knowledge::world::{self, PublicationOrigin};
        use crate::knowledge::world_store::{self, Tier};

        let context = format!("seed {seed}, plan {plan:?}");
        let dir = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(dir.path().join("knowledge.sqlite")).unwrap();
        let world = store
            .create_record(CreateRecord {
                loupist_id: OWNER.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: AT,
            })
            .unwrap()
            .record_id;
        let [a, b, c, anchor] = [
            node("a", "Northstar Motors"),
            node("b", "Bluewater Motors"),
            node("c", "Westwind Motors"),
            node("d", "Tailspin Works"),
        ];
        let mut nodes = vec![a.clone(), b.clone(), c.clone(), anchor.clone()];
        nodes.sort_by_cached_key(|node| {
            crate::util::sha256(format!("{seed}:{}", node.id).as_bytes())
        });
        let mut claims = vec![
            claim("a", &a, &anchor),
            claim("b", &b, &anchor),
            claim("c", &c, &anchor),
            claim("d", &b, &c),
        ];
        for index in 0..seed % 4 {
            let chain = [&a, &b, &c][(seed + index) % 3];
            claims.push(claim(&format!("e{index}"), &anchor, chain));
        }
        let prior_source = retain(
            &store,
            OWNER,
            "A report on the original business relationships.",
        );
        let evidence = EvidenceBinding {
            span_id: prior_source.span_id.unwrap(),
            role: BindingRole::ExtractedFrom,
            attribution: "fixture".into(),
            figure_check: None,
            passage: None,
        };
        for claim in &mut claims {
            claim.evidence.push(evidence.clone());
        }
        let mut request = SealWorld {
            loupist_id: OWNER.into(),
            record_id: world.clone(),
            expected_revision_id: None,
            at_ms: AT,
            nodes,
            claims,
            annotations: Vec::new(),
            dependencies: vec![EvidenceRevision {
                record_id: prior_source.record_id,
                revision_digest: prior_source.revision_digest,
                role: DependencyRole::WorldSource,
            }],
        };
        store.seal_world(request.clone()).unwrap();
        let mut settings = GraphProcessingSettings {
            enrichment_enabled: true,
            helper_provider: Some("fixture".into()),
            helper_model: Some("fixture".into()),
            ..Default::default()
        };
        let mut hop_counts = BTreeMap::new();
        let mut removed = BTreeSet::new();
        let same_chunk = seed.is_multiple_of(2);
        for (position, step) in plan.into_iter().enumerate() {
            let (head, before) = store
                .read(|read| world_store::load_body(read.tx, &world, Tier::Live))
                .unwrap();
            request.expected_revision_id = Some(head.revision_id.clone());
            request.at_ms = AT + 10 + position as i64;
            request.nodes.clone_from(&before.nodes);
            request.claims.clone_from(&before.claims);
            request.dependencies = store
                .read(|read| world_store::dependencies(read.tx, &world))
                .unwrap();
            let new_revision = if matches!(step, Join::Dedup) {
                let source = retain(&store, OWNER, "Redwood Automotive inspects Tailspin Works.");
                let queued = store
                    .transact(|write| {
                        write.enqueue_source_world(OWNER, &source, &settings, request.at_ms)
                    })
                    .unwrap()
                    .unwrap();
                let candidates: Vec<_> = before
                    .claims
                    .iter()
                    .filter(|claim| {
                        claim.endpoints[1].node_id == anchor.id
                            && claim.endpoints[0].node_id != anchor.id
                    })
                    .collect();
                let old_claim = candidates[seed % candidates.len()];
                let completed = store
                    .scripted_identity_publication(
                        &mut settings,
                        &queued,
                        &old_claim.id,
                        same_chunk,
                        request.at_ms,
                    )
                    .unwrap_or_else(|error| panic!("{context}: {error}"));
                assert_eq!(completed.status, "completed", "{context}");
                completed.document.sealed_revision_id.unwrap()
            } else if matches!(step, Join::User) {
                let (absorbed, survivor) = if before.nodes.iter().any(|n| n.id == c.id) {
                    (&a.id, &c.id)
                } else {
                    (&b.id, &a.id)
                };
                store.transact(|write| {
                    super::super::world_entity_corrections::correct(write, &crate::commands::knowledge::world_entity_corrections::EntityCorrectRequest {
                        loupist_id:OWNER.into(),node_id:survivor.clone(),action:crate::commands::knowledge::world_entity_corrections::EntityCorrection::Merge,
                        other_node_id:Some(absorbed.clone()),alias:None
                    },request.at_ms)?.unwrap_or_else(|e| panic!("{context}: {e:?}"));
                    super::super::world_changes::world_head_revision(write.tx,OWNER)?.ok_or(crate::knowledge::KnowledgeError::NotFound)
                }).unwrap()
            } else {
                store
                    .transact(|write| {
                        let decisions: Vec<_> = {
                            // Introduce shared identifying data at the repair step so the
                            // extraction's ordinary repair cannot preempt the generated order.
                            for node in &mut request.nodes {
                                if node.id == b.id || node.id == c.id {
                                    node.properties
                                        .insert("ticker".into(), serde_json::json!("7270.T"));
                                }
                            }
                            repair_world(
                                write.tx,
                                OWNER,
                                &mut request.nodes,
                                &mut request.claims,
                                request.at_ms,
                            )?
                            .merges
                            .into_iter()
                            .map(|merge| IdentityDecision::Merged {
                                origin: MergeOrigin::Repair,
                                merge: Box::new(merge),
                            })
                            .collect()
                        };
                        world::seal_world_with_origin(
                            write.tx,
                            request.clone(),
                            "user",
                            PublicationOrigin {
                                identity_decisions: &decisions,
                                temporal: Some(before.temporal.clone()),
                                ..Default::default()
                            },
                            &[],
                        )
                    })
                    .unwrap_or_else(|error| panic!("{context}, {step:?}: {error}"))
                    .revision_id
            };

            store.read(|read| {
                let (_, after) = world_store::load_body(read.tx, &world, Tier::Live)?;
                let gone: BTreeSet<_> = before.nodes.iter().filter(|node| {
                    after.nodes.iter().all(|other| other.id != node.id)
                }).map(|node| node.id.as_str()).collect();
                let mut merged = read.tx.prepare(
                    "SELECT absorbed_node_id FROM knowledge_world_identity_log
                     WHERE world_record_id = ?1 AND kind = 'merged'
                       AND seq = (SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?2)",
                )?;
                let rows: Vec<String> = merged.query_map(params![world, new_revision], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                assert_eq!(rows.len(), gone.len(), "{context}, {step:?}");
                assert_eq!(rows.iter().map(String::as_str).collect::<BTreeSet<_>>(), gone, "{context}, {step:?}");
                for id in &gone {
                    assert!(removed.insert((*id).to_owned()), "{context}: node {id} disappeared twice");
                }
                for claim in &before.claims {
                    let next = after.claims.iter().find(|next| next.id == claim.id);
                    for end in &claim.endpoints {
                        let moved = next.map_or_else(|| gone.contains(end.node_id.as_str()), |next| {
                            next.endpoints.iter().any(|other| other.role == end.role && other.node_id != end.node_id)
                        });
                        let logged: i64 = read.tx.query_row(
                            "SELECT count(*) FROM knowledge_world_identity_claims c
                             JOIN knowledge_world_identity_log i USING (world_record_id, decision_id)
                             WHERE c.world_record_id = ?1 AND c.claim_id = ?2 AND c.role = ?3
                               AND i.absorbed_node_id = ?4
                               AND i.seq = (SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?5)",
                            params![world, claim.id, end.role, end.node_id, new_revision], |row| row.get(0),
                        )?;
                        assert_eq!(logged, i64::from(moved), "{context}, {step:?}, {} {}", claim.id, end.role);
                        if moved {
                            *hop_counts.entry((claim.id.clone(), end.role.clone())).or_insert(0) += 1;
                        }
                    }
                }
                if matches!(step, Join::Dedup) {
                    let mut query = read.tx.prepare(
                        "SELECT i.origin, c.claim_id, c.role FROM knowledge_world_identity_log i
                         JOIN knowledge_world_identity_claims c USING (world_record_id, decision_id)
                         WHERE i.world_record_id = ?1 AND i.kind = 'resolved'
                           AND i.seq = (SELECT seq FROM knowledge_world_revisions WHERE revision_id = ?2)
                         ORDER BY i.origin, c.claim_id, c.role",
                    )?;
                    let linked: Vec<(String, String, String)> = query.query_map(params![world, new_revision], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })?.collect::<Result<_, _>>()?;
                    let new_claims: Vec<_> = after.claims.iter().filter(|claim| {
                        before.claims.iter().all(|old| old.id != claim.id)
                    }).map(|claim| claim.id.clone()).collect();
                    assert_eq!(new_claims.len(), 1, "{context}");
                    let id = &new_claims[0];
                    let mut expected = vec![("resolver".into(), id.clone(), "source".into())];
                    if same_chunk {
                        expected.push(("same_chunk".into(), id.clone(), "source".into()));
                    }
                    assert_eq!(linked, expected, "{context}");
                }
                Ok(())
            }).unwrap();
        }
        assert_eq!(removed.len(), 2, "{context}");
        assert!(
            hop_counts.values().any(|count| *count == 2),
            "{context}: expected a two-hop endpoint"
        );
        let count = store.read(|r| Ok(r.tx.query_row("SELECT COUNT(*) FROM knowledge_growth_events WHERE loupist_id=?1 AND kind='entity_corrected' AND actor='user'", [OWNER], |r| r.get::<_,i64>(0))?)).unwrap();
        assert_eq!(count, 1, "{context}");
    }
}
