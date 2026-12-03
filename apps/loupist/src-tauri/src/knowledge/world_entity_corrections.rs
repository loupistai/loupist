//! User-owned entity identity in a World. The snapshot carries bounded values, the
//! owner's bound growth receipts authenticate them, and I1 records exact endpoint moves.
use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::entity_codes::repair;
use super::growth::{GrowthEvent, WorldGrowthPublication};
use super::model::{validate_text, validate_token, GraphNode, SealWorld, WorldSnapshotBody};
use super::world_identity_log::{self as ledger, IdentityDecision, Merge, MergeOrigin};
use super::world_store::{self, Tier};
use super::{KnowledgeError, KnowledgeResult, KnowledgeWrite};
use crate::app::{CommandError, CommandErrorCode};
use crate::commands::knowledge::as_of::Cutoff;
use crate::commands::knowledge::world_entity_corrections::{
    EntityCorrectRequest, EntityCorrection as Action,
};

const ALIASES: &str = "userAliases";
const MERGES: &str = "userMerges";
const APART: &str = "keepApart";
const KEYS: [&str; 3] = [ALIASES, MERGES, APART];
const UNDO_COUNT: usize = 20;
const CLAIM_COUNT: usize = 500;

/// Only this module can construct the capability carried by a correction's seal.
pub(super) struct Authorized {
    subject: String,
    origin: Value,
}

impl Authorized {
    pub(super) fn record(
        self,
        tx: &Transaction<'_>,
        owner: &str,
        world: &str,
        revision: &str,
        at_ms: i64,
    ) -> KnowledgeResult<()> {
        let mut event = GrowthEvent::new(
            owner,
            world,
            at_ms,
            "entity_corrected",
            "user",
            "Corrected an entity",
        );
        event.subject_id = Some(self.subject);
        event.origin = Some(self.origin);
        event.publication = Some(WorldGrowthPublication {
            revision_id: revision.into(),
            source: None,
            fact_subject_id: None,
        });
        event.insert(tx)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityPeerView {
    pub node_id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityMergeView {
    pub node_id: String,
    pub name: String,
    pub at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GraphNodeView {
    #[serde(flatten)]
    pub node: GraphNode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub user_aliases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub user_merges: Option<Vec<EntityMergeView>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub keep_apart: Option<Vec<EntityPeerView>>,
}

impl std::ops::Deref for GraphNodeView {
    type Target = GraphNode;
    fn deref(&self) -> &GraphNode {
        &self.node
    }
}

impl From<&GraphNode> for GraphNodeView {
    fn from(source: &GraphNode) -> Self {
        fn some<T>(list: Vec<T>) -> Option<Vec<T>> {
            (!list.is_empty()).then_some(list)
        }
        let mut node = source.clone();
        strip(&mut node);
        Self {
            node,
            user_aliases: some(user_aliases(source).map(str::to_owned).collect()),
            user_merges: some(
                records(source)
                    .into_iter()
                    .map(|r| EntityMergeView {
                        node_id: r.node.id,
                        name: r.node.name,
                        at_ms: r.at_ms,
                    })
                    .collect(),
            ),
            keep_apart: some(peers(source)),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Undo {
    at_ms: i64,
    node: GraphNode,
    claim_ids: BTreeSet<String>,
}

pub(crate) fn is_reserved(key: &str) -> bool {
    KEYS.contains(&key)
}
pub(crate) fn has_private(node: &GraphNode) -> bool {
    KEYS.iter().any(|key| node.properties.contains_key(*key))
}
pub(super) fn owns_spelling_or_separation(node: &GraphNode) -> bool {
    node.properties.contains_key(ALIASES) || node.properties.contains_key(APART)
}
pub(crate) fn strip(node: &mut GraphNode) {
    node.properties.retain(|key, _| !is_reserved(key));
}
fn items<'a>(node: &'a GraphNode, key: &str) -> impl Iterator<Item = &'a Value> {
    node.properties
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}
pub(crate) fn user_aliases(node: &GraphNode) -> impl Iterator<Item = &str> {
    items(node, ALIASES).filter_map(Value::as_str)
}
fn peers(node: &GraphNode) -> Vec<EntityPeerView> {
    items(node, APART)
        .filter_map(|r| serde_json::from_value(r.clone()).ok())
        .collect()
}
pub(crate) fn apart(left: &GraphNode, right: &GraphNode) -> bool {
    peers(left).iter().any(|r| r.node_id == right.id)
        || peers(right).iter().any(|r| r.node_id == left.id)
}
fn records(node: &GraphNode) -> Vec<Undo> {
    items(node, MERGES)
        .filter_map(|r| serde_json::from_value(r.clone()).ok())
        .collect()
}

fn reversible(
    tx: &Connection,
    world: &str,
    revision: &str,
    survivor: &str,
    record: &Undo,
) -> KnowledgeResult<Option<ledger::RecordedMerge>> {
    let Some(decision) = ledger::live_user_merge(tx, world, survivor, &record.node.id)? else {
        return Ok(None);
    };
    if record.node == decision.merge.absorbed
        && record.at_ms == decision.at_ms
        && record.claim_ids
            == decision
                .merge
                .endpoints
                .iter()
                .map(|e| e.claim_id.clone())
                .collect()
        && ledger::retained(tx, world, decision.seq, revision)?
        && ledger::complete_user_roles(tx, world, &decision)?
    {
        return Ok(Some(decision));
    }
    Ok(None)
}

fn set<T: Serialize>(node: &mut GraphNode, key: &str, values: &[T]) -> KnowledgeResult<()> {
    if values.is_empty() {
        node.properties.remove(key);
    } else {
        node.properties
            .insert(key.to_owned(), serde_json::to_value(values)?);
    }
    Ok(())
}

fn joined_identity(mut survivor: GraphNode, absorbed: &GraphNode) -> KnowledgeResult<GraphNode> {
    repair::absorb(&mut survivor, absorbed);
    let union: BTreeSet<_> = user_aliases(&survivor)
        .chain(user_aliases(absorbed))
        .map(str::to_owned)
        .collect();
    set(
        &mut survivor,
        ALIASES,
        &union.into_iter().collect::<Vec<_>>(),
    )?;
    Ok(survivor)
}

fn fits(node: &GraphNode) -> bool {
    node.properties.len() <= 32
        && KEYS
            .iter()
            .filter_map(|key| node.properties.get(*key))
            .all(|v| super::canonical::canonical_string(v).len() <= 4096)
}

fn push_record(node: &mut GraphNode, merge: &Merge, at_ms: i64) -> KnowledgeResult<bool> {
    let ids: BTreeSet<_> = merge.endpoints.iter().map(|e| e.claim_id.clone()).collect();
    if ids.len() > CLAIM_COUNT {
        return Ok(false);
    }
    let mut undo = records(node);
    undo.push(Undo {
        node: merge.absorbed.clone(),
        at_ms,
        claim_ids: ids,
    });
    let mut start = undo.len().saturating_sub(UNDO_COUNT);
    loop {
        set(node, MERGES, &undo[start..])?;
        if fits(node) {
            return Ok(true);
        }
        start += 1;
        if start == undo.len() {
            return Ok(false);
        }
    }
}

fn pair(nodes: &mut [GraphNode], left: usize, right: usize, add: bool) -> KnowledgeResult<()> {
    for (from, to) in [(left, right), (right, left)] {
        let peer = EntityPeerView {
            node_id: nodes[to].id.clone(),
            name: nodes[to].name.clone(),
        };
        let mut list = peers(&nodes[from]);
        list.retain(|r| r.node_id != peer.node_id);
        if add {
            list.push(peer);
            list.sort_by(|a, b| a.node_id.cmp(&b.node_id));
        }
        set(&mut nodes[from], APART, &list)?;
    }
    Ok(())
}

type Fingerprint = BTreeMap<String, BTreeSet<String>>;
type NodeProofs = BTreeMap<String, Fingerprint>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    kind: String,
    action: Action,
    other_node_id: Option<String>,
    previous: NodeProofs,
    properties: NodeProofs,
    #[serde(default)]
    references: references::Moves,
}

impl Receipt {
    fn parse(subject: &str, raw: &str) -> Option<Self> {
        let receipt: Self = serde_json::from_str(raw).ok()?;
        let peer = receipt.other_node_id.as_deref();
        let alias = matches!(receipt.action, Action::AddAlias | Action::RemoveAlias);
        if receipt.kind != "entity_correction" || alias != peer.is_none() || peer == Some(subject) {
            return None;
        }
        if !receipt.previous.contains_key(subject) || !receipt.properties.contains_key(subject) {
            return None;
        }
        if let Some(peer) = peer {
            let before = receipt.previous.contains_key(peer);
            let after = receipt.properties.contains_key(peer);
            if (before, after)
                != (
                    receipt.action != Action::Split,
                    receipt.action != Action::Merge,
                )
            {
                return None;
            }
        }
        let participants = |id: &String| id == subject || peer == Some(id.as_str());
        if !matches!(receipt.action, Action::Merge | Action::Split)
            && !receipt
                .previous
                .keys()
                .chain(receipt.properties.keys())
                .all(participants)
        {
            return None;
        }
        Some(receipt)
    }
}

fn fingerprint(node: &GraphNode) -> KnowledgeResult<Fingerprint> {
    let mut out = BTreeMap::new();
    for key in KEYS {
        if node.properties.contains_key(key) {
            let rows = items(node, key)
                .map(super::canonical::digest_json)
                .collect::<KnowledgeResult<_>>()?;
            out.insert(key.to_owned(), rows);
        }
    }
    Ok(out)
}

// A receipt contains digests, never a spelling or the absorbed node's private image.
// Fold only each action’s actual additions and removals. A later unrelated action
// cannot re-authorize a spelling whose own action lies after the cutoff.
pub(crate) fn authenticate(
    tx: &Connection,
    owner: &str,
    world: &str,
    nodes: &mut [GraphNode],
) -> KnowledgeResult<()> {
    authenticate_at(tx, owner, world, nodes, None)
}

fn authenticate_at(
    tx: &Connection,
    owner: &str,
    world: &str,
    nodes: &mut [GraphNode],
    cutoff: Option<Cutoff>,
) -> KnowledgeResult<()> {
    if !nodes.iter().any(has_private) {
        return Ok(());
    }
    let mut stmt = tx.prepare_cached(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT g.subject_id, g.origin,g.at_ms FROM knowledge_growth_events g
         JOIN knowledge_records w ON w.record_id=g.record_id AND w.owner_loupist_id=g.loupist_id AND w.kind='world'
         LEFT JOIN knowledge_world_revisions r ON r.revision_id=json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         WHERE g.record_id=?1 AND g.loupist_id=?2 AND g.kind='entity_corrected' AND g.actor='user'
         AND g.subject_id IS NOT NULL AND g.origin IS NOT NULL
         AND ((r.seq IS NULL AND (SELECT MIN(c.seq) FROM knowledge_world_checkpoints c WHERE c.world_record_id=?1)>1)
           OR (r.world_record_id=g.record_id AND r.origin IN ('correction','split')))
         AND json_type(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')='text' ORDER BY g.rowid"))?;
    let mut receipts: BTreeMap<String, Fingerprint> = BTreeMap::new();
    let rows = stmt.query_map(params![world, owner], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;
    for row in rows {
        let (subject, raw, at) = row?;
        if cutoff.is_some_and(|c| !c.recorded(at)) {
            continue;
        }
        let Some(receipt) = Receipt::parse(&subject, &raw) else {
            continue;
        };
        let ids: BTreeSet<_> = receipt
            .previous
            .keys()
            .chain(receipt.properties.keys())
            .collect();
        for id in ids {
            let empty = Fingerprint::new();
            let before = receipt.previous.get(id).unwrap_or(&empty);
            let after = receipt.properties.get(id).unwrap_or(&empty);
            let proofs = receipts.entry(id.to_owned()).or_default();
            for key in KEYS {
                let empty = BTreeSet::new();
                let old = before.get(key).unwrap_or(&empty);
                let new = after.get(key).unwrap_or(&empty);
                let allowed = match receipt.action {
                    Action::AddAlias => key == ALIASES && old.is_subset(new),
                    Action::RemoveAlias => key == ALIASES && new.is_subset(old),
                    Action::KeepApart => key == APART && old.is_subset(new),
                    Action::ClearKeepApart => key == APART && new.is_subset(old),
                    Action::Merge | Action::Split => {
                        id == &subject || receipt.other_node_id.as_ref() == Some(id) || key == APART
                    }
                };
                if !allowed {
                    continue;
                }
                let items = proofs.entry(key.to_owned()).or_default();
                for removed in old.difference(new) {
                    items.remove(removed);
                }
                items.extend(new.difference(old).cloned());
            }
        }
    }
    for node in nodes.iter_mut().filter(|n| has_private(n)) {
        for key in KEYS {
            let allowed = receipts.get(&node.id).and_then(|p| p.get(key));
            let mut values = Vec::new();
            for value in items(node, key) {
                let hash = super::canonical::digest_json(value)?;
                if allowed.is_some_and(|items| items.contains(&hash)) && !values.contains(value) {
                    values.push(value.clone());
                }
            }
            set(node, key, &values)?;
        }
    }
    Ok(())
}

/// Ordinary writers can carry forward only the standing values from their admitted predecessor.
pub(super) fn prepare_seal(
    tx: &Connection,
    owner: &str,
    world: &str,
    previous: Option<&WorldSnapshotBody>,
    nodes: &mut [GraphNode],
    purge: bool,
) -> KnowledgeResult<()> {
    for node in nodes.iter_mut() {
        strip(node);
    }
    let Some(previous) = previous else {
        return Ok(());
    };
    let mut standing: Vec<_> = previous
        .nodes
        .iter()
        .filter(|n| has_private(n))
        .cloned()
        .collect();
    if standing.is_empty() {
        return Ok(());
    }
    authenticate(tx, owner, world, &mut standing)?;
    let mut by_id: BTreeMap<_, _> = standing.into_iter().map(|n| (n.id.clone(), n)).collect();
    let live: BTreeSet<_> = nodes.iter().map(|n| n.id.clone()).collect();
    for node in nodes {
        if let Some(prior) = by_id.remove(&node.id) {
            for (key, value) in prior.properties {
                if !is_reserved(&key) || (purge && key == MERGES) {
                    continue;
                }
                if key == APART {
                    let remaining: Vec<_> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|p| p["nodeId"].as_str().is_some_and(|id| live.contains(id)))
                        .cloned()
                        .collect();
                    set(node, APART, &remaining)?;
                    continue;
                }
                node.properties.insert(key, value);
            }
        }
    }
    Ok(())
}

fn not_offered() -> CommandError {
    CommandError::new(
        CommandErrorCode::CorrectionNotOffered,
        "This entity correction is no longer available.",
    )
}

/// K1 can restore an older occupant of today's node ID. Carry an owner's
/// standing choice only across a continuous lifetime for every participant.
pub(super) fn restrict_restored(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    checkpoint: i64,
    nodes: &mut [GraphNode],
) -> KnowledgeResult<()> {
    if !nodes.iter().any(has_private) {
        return Ok(());
    }
    let Some(head) = world_store::verified_sequence(tx, owner, world, revision)? else {
        return Err(KnowledgeError::DigestMismatch);
    };
    if !ledger::retained(tx, world, checkpoint, revision)? {
        return Err(KnowledgeError::DigestMismatch);
    }
    let mut stmt = tx.prepare_cached(
        "SELECT DISTINCT object_id FROM knowledge_world_row_log
        WHERE world_record_id=?1 AND kind='node' AND seq>?2 AND seq<=?3
        AND (before_json IS NULL OR after_json IS NULL)",
    )?;
    let changed = stmt
        .query_map(params![world, checkpoint, head], |r| r.get(0))?
        .collect::<Result<BTreeSet<String>, _>>()?;
    let live: BTreeSet<_> = nodes.iter().map(|n| n.id.clone()).collect();
    for node in nodes.iter_mut().filter(|n| has_private(n)) {
        if changed.contains(&node.id) {
            strip(node);
            continue;
        }
        let standing: Vec<_> = peers(node)
            .into_iter()
            .filter(|p| !changed.contains(&p.node_id) && live.contains(&p.node_id))
            .collect();
        set(node, APART, &standing)?;
        let mut undo = Vec::new();
        for record in records(node) {
            if !live.contains(&record.node.id)
                && !changed.contains(&record.node.id)
                && reversible(tx, world, revision, &node.id, &record)?
                    .is_some_and(|d| d.seq <= checkpoint)
            {
                undo.push(record);
            }
        }
        set(node, MERGES, &undo)?;
    }
    Ok(())
}

pub(crate) fn correct(
    write: &KnowledgeWrite<'_>,
    request: &EntityCorrectRequest,
    at_ms: i64,
) -> KnowledgeResult<Result<(), CommandError>> {
    let owner = &request.loupist_id;
    let tx = write.tx;
    validate_token(&request.node_id, 128, "node id is invalid")?;
    let alias = matches!(request.action, Action::AddAlias | Action::RemoveAlias);
    if request.alias.is_some() != alias || request.other_node_id.is_some() == alias {
        return Err(KnowledgeError::Invalid(
            "invalid fields for entity correction",
        ));
    }
    if let Some(spelling) = &request.alias {
        validate_text(spelling.trim(), 200, false, "node alias is invalid")?;
    }
    if let Some(other) = &request.other_node_id {
        validate_token(other, 128, "node id is invalid")?;
        if other == &request.node_id {
            return Err(KnowledgeError::Invalid("choose two distinct entities"));
        }
    }
    let world = super::catalog::world_record(tx, owner)?
        .ok_or(KnowledgeError::NotFound)?
        .record_id;
    super::authority::require_edit(&super::authority::require_record(tx, owner, &world)?, owner)?;
    if super::shared_pack::world_job_running(tx, owner)? {
        return Err(KnowledgeError::Invalid("world processing is busy"));
    }
    let (head, mut body) = world_store::load_body(tx, &world, Tier::All)?;
    let before = body.clone();
    let index = body
        .nodes
        .iter()
        .position(|n| n.id == request.node_id)
        .ok_or(KnowledgeError::NotFound)?;
    let other_id = request.other_node_id.as_deref();
    let other = other_id.and_then(|id| body.nodes.iter().position(|n| n.id == id));
    let mut decisions = Vec::new();
    let mut retarget = BTreeMap::new();
    let mut undo_id = None;
    match request.action {
        Action::AddAlias | Action::RemoveAlias => {
            let name = request.alias.as_deref().expect("validated").trim();
            let mut aliases: Vec<_> = user_aliases(&body.nodes[index])
                .map(str::to_owned)
                .collect();
            let had = aliases.iter().any(|a| a == name);
            if had == (request.action == Action::AddAlias) {
                return Ok(Err(not_offered()));
            }
            aliases.retain(|a| a != name);
            if !had {
                aliases.push(name.to_owned());
                aliases.sort();
            }
            set(&mut body.nodes[index], ALIASES, &aliases)?;
        }
        Action::KeepApart | Action::ClearKeepApart => {
            let peer = other.ok_or(KnowledgeError::NotFound)?;
            let add = request.action == Action::KeepApart;
            if apart(&body.nodes[index], &body.nodes[peer]) == add {
                return Ok(Err(not_offered()));
            }
            pair(&mut body.nodes, index, peer, add)?;
        }
        Action::Merge => {
            let peer = other.ok_or(KnowledgeError::NotFound)?;
            let survivor = &body.nodes[index];
            let absorbed = &body.nodes[peer];
            if let Some(reason) = repair::codes(survivor).identity_rule(&repair::codes(absorbed)) {
                return Ok(Err(CommandError::with_detail(
                    CommandErrorCode::IdentityRule,
                    "These listings have distinct identities.",
                    json!({"reason":reason}),
                )));
            }
            if apart(survivor, absorbed) {
                return Ok(Err(not_offered()));
            }
            let absorbed = body.nodes.remove(peer);
            let survivor = &mut body.nodes[index - usize::from(peer < index)];
            retarget.insert(absorbed.id.clone(), survivor.id.clone());
            let merge = repair::merge_pair(survivor, absorbed, &mut body.claims);
            let aliases: BTreeSet<String> = user_aliases(survivor)
                .chain(user_aliases(&merge.absorbed))
                .map(str::to_owned)
                .collect();
            set(survivor, ALIASES, &aliases.into_iter().collect::<Vec<_>>())?;
            if !push_record(survivor, &merge, at_ms)? {
                return Ok(Err(not_offered()));
            }
            let survivor = index - usize::from(peer < index);
            for old_peer in peers(&merge.absorbed) {
                if let Some(partner) = body.nodes.iter().position(|n| n.id == old_peer.node_id) {
                    let mut existing = peers(&body.nodes[partner]);
                    existing.retain(|p| p.node_id != merge.absorbed.id);
                    set(&mut body.nodes[partner], APART, &existing)?;
                    pair(&mut body.nodes, survivor, partner, true)?;
                }
            }
            decisions.push(IdentityDecision::Merged {
                origin: MergeOrigin::User,
                merge: Box::new(merge),
            });
        }
        Action::Split => {
            if other.is_some() {
                return Ok(Err(not_offered()));
            }
            let id = other_id.expect("validated");
            let mut list = records(&body.nodes[index]);
            let Some(pos) = list.iter().position(|r| r.node.id == id) else {
                return Ok(Err(not_offered()));
            };
            let record = list.remove(pos);
            let Some(decision) =
                reversible(tx, &world, &head.revision_id, &request.node_id, &record)?
            else {
                return Ok(Err(not_offered()));
            };
            ledger::restore_roles(tx, &world, &decision, &mut body.claims)?;
            let survivor = &mut body.nodes[index];
            ledger::unabsorb_node(tx, &world, survivor, &decision)?;
            set(survivor, MERGES, &list)?;
            let inherited: BTreeSet<_> = user_aliases(&record.node)
                .filter(|a| !user_aliases(&decision.merge.survivor_before).any(|old| old == *a))
                .collect();
            let mut keep: Vec<_> = Vec::new();
            for alias in user_aliases(survivor) {
                if !inherited.contains(alias)
                    || !ledger::continuous_member(
                        tx,
                        &world,
                        &survivor.id,
                        decision.seq,
                        ALIASES,
                        &json!(alias),
                    )?
                {
                    keep.push(alias.to_owned());
                }
            }
            set(survivor, ALIASES, &keep)?;
            let absorbed_peers = peers(&record.node);
            body.nodes.push(record.node);
            let peer = body.nodes.len() - 1;
            set(&mut body.nodes[peer], APART, &Vec::<EntityPeerView>::new())?;
            for old_peer in absorbed_peers {
                let Some(partner) = body.nodes.iter().position(|n| n.id == old_peer.node_id) else {
                    continue;
                };
                if !apart(&body.nodes[index], &body.nodes[partner]) {
                    continue;
                }
                // A clear and new separation belongs to the survivor in its own right.
                if !ledger::continuous_member(
                    tx,
                    &world,
                    &body.nodes[index].id,
                    decision.seq,
                    APART,
                    &json!(old_peer),
                )? {
                    continue;
                }
                if !peers(&decision.merge.survivor_before)
                    .iter()
                    .any(|p| p.node_id == old_peer.node_id)
                {
                    pair(&mut body.nodes, index, partner, false)?;
                }
                pair(&mut body.nodes, peer, partner, true)?;
            }
            pair(&mut body.nodes, index, peer, true)?;
            undo_id = Some(decision.id);
        }
    }
    if body.nodes.iter().any(|node| !fits(node)) {
        return Ok(Err(not_offered()));
    }

    let old_nodes: BTreeMap<_, _> = before.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let next_nodes: BTreeMap<_, _> = body.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let ids: BTreeSet<String> = old_nodes
        .keys()
        .chain(next_nodes.keys())
        .filter(|id| old_nodes.get(**id) != next_nodes.get(**id))
        .map(|id| id.to_string())
        .collect();
    let mut proofs = BTreeMap::new();
    let mut previous = BTreeMap::new();
    for id in &ids {
        if let Some(node) = old_nodes.get(id.as_str()) {
            previous.insert(id.clone(), fingerprint(node)?);
        }
        if let Some(n) = next_nodes.get(id.as_str()) {
            proofs.insert(id.clone(), fingerprint(n)?);
        }
    }
    let intended: BTreeMap<_, _> = body
        .nodes
        .iter()
        .filter(|node| ids.contains(node.id.as_str()))
        .map(|node| (node.id.clone(), node.clone()))
        .collect();
    let prior_claims: BTreeMap<_, _> = before.claims.iter().map(|c| (c.id.as_str(), c)).collect();
    let next_claims: BTreeMap<_, _> = body.claims.iter().map(|c| (c.id.as_str(), c)).collect();
    let moved: Vec<_> = prior_claims
        .iter()
        .filter(|(id, c)| {
            next_claims
                .get(**id)
                .is_none_or(|n| n.endpoints != c.endpoints)
        })
        .map(|(id, c)| {
            (
                id.to_string(),
                c.endpoints.clone(),
                next_claims.get(id).map(|n| n.endpoints.clone()),
            )
        })
        .collect();
    for (id, _, endpoints) in &moved {
        if endpoints.is_some() {
            super::world_episodes::remember_endpoint_move(
                &before,
                prior_claims[id.as_str()],
                next_claims[id.as_str()],
                &mut body.temporal,
            )?;
        }
    }
    let deps = world_store::dependencies(tx, &world)?;
    let prior_seq = world_store::verified_sequence(tx, owner, &world, &head.revision_id)?.ok_or(
        KnowledgeError::Invalid("World correction requires a verified publication"),
    )?;
    // Row-log before images include ordinary legacy values whose reserved spellings were
    // not authorized. Check those exact bytes while using only admitted nodes for the edit.
    let mut prior_images = BTreeMap::new();
    for id in &ids {
        let raw = world_store::log::object_at(tx, &world, "node", id, prior_seq)?
            .as_deref()
            .map(serde_json::from_str::<GraphNode>)
            .transpose()?;
        if let Some(image) = raw {
            let mut admitted = image.clone();
            authenticate(tx, owner, &world, std::slice::from_mut(&mut admitted))?;
            if old_nodes.get(id.as_str()).copied() != Some(&admitted) {
                return Err(KnowledgeError::DigestMismatch);
            }
            prior_images.insert(id.clone(), image);
        } else if old_nodes.contains_key(id.as_str()) {
            return Err(KnowledgeError::DigestMismatch);
        }
    }
    let reference_moves =
        references::capture(tx, owner, &request.node_id, other_id, request.action, at_ms)?;
    repair::retarget_world(tx, owner, &retarget, at_ms)?;
    let revision = super::world::seal_world_with_origin(
        tx,
        SealWorld {
            loupist_id: owner.clone(),
            record_id: world.clone(),
            expected_revision_id: Some(head.revision_id),
            at_ms,
            nodes: body.nodes,
            claims: body.claims,
            annotations: body.annotations,
            dependencies: deps,
        },
        "user",
        super::world::PublicationOrigin {
            other: Some(
                json!({"kind":if undo_id.is_some() {"world_split"} else {"world_correction"}}),
            ),
            temporal: Some(body.temporal),
            identity_decisions: &decisions,
            entity_authority: Some(Authorized {
                subject: request.node_id.clone(),
                origin: json!({"kind":"entity_correction","action":request.action,"otherNodeId":other_id,"properties":proofs,"previous":previous,"references":reference_moves}),
            }),
            ..Default::default()
        },
        &[],
    )?;
    let seq = world_store::verified_sequence(tx, owner, &world, &revision.revision_id)?
        .filter(|s| *s == prior_seq + 1)
        .ok_or(KnowledgeError::DigestMismatch)?;
    for id in &ids {
        let prior = prior_images.get(id);
        let before_image: Option<(Option<String>,Option<String>)> = tx.query_row(
            "SELECT before_json,after_json FROM knowledge_world_row_log WHERE world_record_id=?1 AND seq=?2 AND kind='node' AND object_id=?3",
            params![world,seq,id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let Some((old, new)) = before_image else {
            return Err(KnowledgeError::DigestMismatch);
        };
        if old
            .as_deref()
            .map(serde_json::from_str::<GraphNode>)
            .transpose()?
            .as_ref()
            != prior
            || new
                .as_deref()
                .map(serde_json::from_str::<GraphNode>)
                .transpose()?
                .as_ref()
                != intended.get(id)
        {
            return Err(KnowledgeError::DigestMismatch);
        }
    }
    for (id, old_ends, new_ends) in moved {
        let row: Option<(Option<String>,Option<String>)> = tx.query_row(
            "SELECT before_json,after_json FROM knowledge_world_row_log WHERE world_record_id=?1 AND seq=?2 AND kind='claim' AND object_id=?3",
            params![world,seq,id],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        let Some((Some(old), new)) = row else {
            return Err(KnowledgeError::DigestMismatch);
        };
        let old: super::GraphClaim = serde_json::from_str(&old)?;
        let new = new
            .as_deref()
            .map(serde_json::from_str::<super::GraphClaim>)
            .transpose()?;
        if old.endpoints != old_ends || new.map(|c| c.endpoints) != new_ends {
            return Err(KnowledgeError::DigestMismatch);
        }
    }
    if let Some(IdentityDecision::Merged { merge, .. }) = decisions.first() {
        let Some(actual) =
            ledger::live_user_merge(tx, &world, &request.node_id, &merge.absorbed.id)?
        else {
            return Err(KnowledgeError::DigestMismatch);
        };
        if actual.seq != seq || actual.merge != **merge {
            return Err(KnowledgeError::DigestMismatch);
        }
    }
    if let Some(id) = undo_id {
        if tx.execute("UPDATE knowledge_world_identity_log SET undone_seq=?3,undone_at_ms=?4 WHERE world_record_id=?1 AND decision_id=?2 AND origin='user' AND kind='merged' AND undone_seq IS NULL",
          params![world,id,seq,at_ms])? != 1 { return Err(KnowledgeError::DigestMismatch); }
    }
    super::graph_jobs::reload_world(tx, write.blobs, owner, at_ms)?;
    Ok(Ok(()))
}

pub(super) fn authenticate_world(
    tx: &Connection,
    world: &str,
    nodes: &mut [GraphNode],
) -> KnowledgeResult<()> {
    if !nodes.iter().any(has_private) {
        return Ok(());
    }
    let owner: String = tx.query_row(
        "SELECT owner_loupist_id FROM knowledge_records WHERE record_id=?1 AND kind='world'",
        [world],
        |r| r.get(0),
    )?;
    authenticate(tx, &owner, world, nodes)
}

mod erasure;
pub(super) use erasure::erase as erase_absorbed;
mod history;
pub(crate) use history::project;
mod pruned;
mod references;
pub(crate) use references::DatedReferences;

/// Host-only identity constraints passed to extraction, outside model attributes and prompts.
#[derive(Debug, Default, Clone)]
pub(crate) struct Separations {
    by_name: BTreeMap<String, BTreeSet<String>>,
    exact: BTreeMap<String, BTreeSet<String>>,
    pairs: BTreeSet<(String, String)>,
    user_names: BTreeSet<String>,
    user_only: BTreeMap<String, BTreeSet<String>>,
}

impl Separations {
    pub(crate) fn from_nodes(nodes: &[GraphNode]) -> Self {
        if !nodes.iter().any(owns_spelling_or_separation) {
            return Self::default();
        }
        let mut result = Self::default();
        for node in nodes {
            for peer in peers(node) {
                result.pairs.insert((node.id.clone(), peer.node_id));
            }
            for spelling in super::identity::spellings(node) {
                result
                    .exact
                    .entry(super::fold_lens_title(spelling))
                    .or_default()
                    .insert(node.id.clone());
                for key in super::identity::entity_name_keys(spelling) {
                    result
                        .by_name
                        .entry(key)
                        .or_default()
                        .insert(node.id.clone());
                }
            }
            for alias in user_aliases(node) {
                if node.name != alias
                    && !node.aliases.iter().any(|a| a == alias)
                    && node.properties.get("original_name").and_then(Value::as_str) != Some(alias)
                {
                    result
                        .user_only
                        .entry(node.id.clone())
                        .or_default()
                        .insert(alias.to_owned());
                }
                result
                    .user_names
                    .extend(super::identity::entity_name_keys(alias));
            }
        }
        result
    }

    fn ids<'a>(&'a self, name: &str) -> BTreeSet<&'a String> {
        if let Some(ids) = self.exact.get(&super::fold_lens_title(name)) {
            return ids.iter().collect();
        }
        super::identity::entity_name_keys(name)
            .into_iter()
            .filter_map(|key| self.by_name.get(&key))
            .flatten()
            .collect()
    }

    pub(crate) fn user_only(&self, node: &str, spelling: &str) -> bool {
        self.user_only
            .get(node)
            .is_some_and(|aliases| aliases.contains(spelling))
    }

    pub(super) fn ambiguous_groups(
        &self,
        mut group: impl FnMut(&str) -> Option<usize>,
    ) -> BTreeSet<usize> {
        let mut ambiguous = BTreeSet::new();
        for (a, b) in &self.pairs {
            if let (Some(left), Some(right)) = (group(a), group(b)) {
                if left == right {
                    ambiguous.insert(left);
                }
            }
        }
        for key in &self.user_names {
            if let Some(ids) = self.by_name.get(key).filter(|ids| ids.len() > 1) {
                ambiguous.extend(ids.iter().filter_map(|id| group(id)));
            }
        }
        ambiguous
    }
    pub(crate) fn pair(&self, a: &str, b: &str) -> bool {
        self.pairs.contains(&(a.into(), b.into())) || self.pairs.contains(&(b.into(), a.into()))
    }

    pub(super) fn ambiguous(&self, name: &str) -> bool {
        !self.user_names.is_empty()
            && super::identity::entity_name_keys(name).iter().any(|k| {
                self.user_names.contains(k) && self.by_name.get(k).is_some_and(|ids| ids.len() > 1)
            })
    }

    pub(crate) fn veto(&self, name: &str, other: &str, stored: Option<&str>) -> bool {
        if self.by_name.is_empty() {
            return false;
        }
        if self.ambiguous(name) {
            return true;
        }
        let left = self.ids(name);
        if let Some(id) = stored {
            return left.iter().any(|a| self.pair(a, id));
        }
        let right = self.ids(other);
        left.iter().any(|a| right.iter().any(|b| self.pair(a, b)))
    }
}

pub(super) fn prepare_view(
    tx: &Connection,
    world: &str,
    revision: &str,
    nodes: &mut [GraphNode],
) -> KnowledgeResult<()> {
    let ids: BTreeSet<_> = nodes.iter().flat_map(peers).map(|p| p.node_id).collect();
    if !ids.is_empty() {
        let live = world_store::nodes(tx, world, ids.iter().map(String::as_str))?;
        for node in nodes
            .iter_mut()
            .filter(|n| n.properties.contains_key(APART))
        {
            let names: Vec<_> = peers(node)
                .into_iter()
                .filter_map(|mut peer| {
                    peer.name.clone_from(&live.get(&peer.node_id)?.name);
                    Some(peer)
                })
                .collect();
            set(node, APART, &names)?;
        }
    }
    for node in nodes
        .iter_mut()
        .filter(|n| n.properties.contains_key(MERGES))
    {
        let mut available = Vec::new();
        for record in records(node) {
            if reversible(tx, world, revision, &node.id, &record)?.is_some() {
                let occupied:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_world_nodes WHERE world_record_id=?1 AND node_id=?2)",
                        params![world,record.node.id],|r|r.get(0))?;
                if !occupied {
                    available.push(record);
                }
            }
        }
        set(node, MERGES, &available)?;
    }
    Ok(())
}

#[cfg(test)]
pub(super) mod tests;
