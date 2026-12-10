//! The user's stored corrections of World claims (master plan 9.5).
//!
//! A correction is the user's own record, made only by the bridge command
//! `knowledge_world_claim_correct`; no tool reaches it. It is stored as a
//! host-only qualifier on the claim, reserved so a model's output cannot set
//! it ([`reserve`] runs on every other World write):
//! - `user_dispute` `{"atMs"}`: "This is wrong". The claim reads disputed.
//! - `user_keep_current` `{"atMs", "pair"}`: "This did not end", against the
//!   claim whose reference ending the user rejected. It is an input of
//!   `decide_pair` ([`super::model::PairSelection::kept_current`]).
//!
//! Each correction also writes a `claim_corrected` growth event. The events
//! are the history a cutoff reads ([`standing`]); the qualifiers are that
//! history today. This module decides what a correction means, and nothing
//! else does.
use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::error::KnowledgeResult;
use super::model::{
    is_user_correction_qualifier, ClaimStatus, GraphClaim, GraphNode, Qualifier, UserMark,
    WorldSnapshotBody, USER_DISPUTE, USER_KEEP_CURRENT,
};

pub(crate) const GROWTH_KIND: &str = "claim_corrected";
pub(crate) const MAX_QUALIFIERS: usize = 16;

/// The stored value of `user_dispute`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DisputeMark {
    pub at_ms: i64,
}

/// The stored value of `user_keep_current`: the pair whose reference ending
/// the user rejected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KeepCurrentMark {
    pub at_ms: i64,
    pub pair: String,
}

pub(crate) fn dispute(claim: &GraphClaim) -> Option<DisputeMark> {
    serde_json::from_str(claim.qualifier(USER_DISPUTE)?).ok()
}

pub(crate) fn keep_current(claim: &GraphClaim) -> Option<KeepCurrentMark> {
    serde_json::from_str(claim.qualifier(USER_KEEP_CURRENT)?).ok()
}

/// The corrections a claim view shows (`GraphEdge.userDispute`,
/// `GraphEdge.userKeepCurrent`).
pub(crate) struct ViewMarks {
    pub dispute: Option<UserMark>,
    pub keep_current: Option<UserMark>,
}

impl ViewMarks {
    pub(crate) fn of(claim: &GraphClaim) -> Self {
        Self {
            dispute: dispute(claim).map(|mark| UserMark { at_ms: mark.at_ms }),
            keep_current: keep_current(claim).map(|mark| UserMark { at_ms: mark.at_ms }),
        }
    }
}

/// Who disputed a claim, for an agent read (`disputed_by`): the user, while
/// their dispute stands. A model's or a pack's dispute has no author here.
pub(crate) fn disputed_by(claim: &GraphClaim) -> Option<&'static str> {
    dispute(claim).map(|_| "user")
}

/// What the user's corrections stand at: the dispute's time and the
/// keep-current mark.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Standing {
    pub dispute: Option<DisputeMark>,
    pub keep_current: Option<KeepCurrentMark>,
}

impl Standing {
    pub(crate) fn of(claim: &GraphClaim) -> Self {
        Self {
            dispute: dispute(claim),
            keep_current: keep_current(claim),
        }
    }

    pub(crate) fn fits(&self, claim: &GraphClaim) -> bool {
        let existing = claim
            .qualifiers
            .iter()
            .filter(|q| !is_user_correction_qualifier(&q.key))
            .count();
        existing + usize::from(self.dispute.is_some()) + usize::from(self.keep_current.is_some())
            <= MAX_QUALIFIERS
    }

    /// Writes only the reserved marks. The normal seal validates the complete
    /// qualifier set and the correction command checks capacity before it records anything.
    pub(crate) fn apply(&self, claim: &mut GraphClaim) {
        claim
            .qualifiers
            .retain(|item| !is_user_correction_qualifier(&item.key));
        let mut marks = Vec::new();
        if let Some(mark) = &self.dispute {
            marks.push(Qualifier {
                key: USER_DISPUTE.into(),
                value: json!(mark).to_string(),
            });
        }
        if let Some(mark) = &self.keep_current {
            marks.push(Qualifier {
                key: USER_KEEP_CURRENT.into(),
                value: json!(mark).to_string(),
            });
        }
        claim.qualifiers.extend(marks);
        if self.dispute.is_some() && claim.status == ClaimStatus::Active {
            claim.status = ClaimStatus::Disputed;
        }
    }
}

/// Every World write but the user's correction: the reserved qualifiers are
/// the ones the previous revision stored for the same claim, whatever the
/// writer sent, so a model's output cannot set them and a publication, a
/// merge into a kept claim or a repair cannot drop them.
pub(crate) fn reserve(previous: Option<&WorldSnapshotBody>, claims: &mut [GraphClaim]) {
    let prior: BTreeMap<&str, Standing> = previous
        .into_iter()
        .flat_map(|body| &body.claims)
        .filter_map(|claim| {
            let marks = Standing::of(claim);
            (marks != Standing::default()).then_some((claim.id.as_str(), marks))
        })
        .collect();
    let partners = prior
        .values()
        .filter_map(|s| s.keep_current.as_ref().map(|m| m.pair.as_str()))
        .collect::<BTreeSet<_>>();
    let present = claims
        .iter()
        .filter(|c| partners.contains(c.id.as_str()))
        .map(|c| c.id.clone())
        .collect::<BTreeSet<_>>();
    for claim in claims {
        let mut standing = prior.get(claim.id.as_str()).cloned().unwrap_or_default();
        if standing
            .keep_current
            .as_ref()
            .is_some_and(|m| !present.contains(&m.pair))
        {
            standing.keep_current = None;
        }
        standing.apply(claim);
    }
}

/// Extraction starts from the independent reading status. The seal reapplies
/// the user's standing dispute after the Source has supplied its own status.
pub(super) fn reading_status(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim: &GraphClaim,
) -> KnowledgeResult<Option<ClaimStatus>> {
    if claim.status == ClaimStatus::Disputed && dispute(claim).is_some() {
        independent_status(
            tx,
            loupist_id,
            &claim.id,
            claim.status,
            &mut |_, _| true,
            false,
        )
    } else {
        Ok(Some(claim.status))
    }
}

/// An admitted Source can dispute an independently active claim while the
/// user's mark already displays it as disputed. A carried marked storage
/// image (for example a row restored by repair) supplies no new verdict.
pub(super) fn new_source_disputes(
    tx: &Transaction<'_>,
    loupist_id: &str,
    previous: &WorldSnapshotBody,
    proposed: &[GraphClaim],
) -> KnowledgeResult<BTreeSet<String>> {
    let marked: BTreeMap<_, _> = previous
        .claims
        .iter()
        .filter(|claim| claim.status == ClaimStatus::Disputed && dispute(claim).is_some())
        .map(|claim| (claim.id.as_str(), claim))
        .collect();
    let mut disputes = BTreeSet::new();
    for claim in proposed {
        if claim.status != ClaimStatus::Disputed || dispute(claim).is_some() {
            continue;
        }
        let Some(prior) = marked.get(claim.id.as_str()) else {
            continue;
        };
        if reading_status(tx, loupist_id, prior)? == Some(ClaimStatus::Active) {
            disputes.insert(claim.id.clone());
        }
    }
    Ok(disputes)
}

/// Before these keys were reserved, a pack could supply either spelling.
/// Only the host's matching decision for this incarnation of the claim is a mark.
pub(crate) fn authenticate(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claims: &mut [GraphClaim],
) -> KnowledgeResult<()> {
    for claim in claims {
        if !claim
            .qualifiers
            .iter()
            .any(|q| is_user_correction_qualifier(&q.key))
        {
            continue;
        }
        let made = history(tx, loupist_id, &claim.id)?;
        let trusted = standing(&made, |_| true);
        let stored = Standing::of(claim);
        claim.qualifiers.retain(|q| match q.key.as_str() {
            USER_DISPUTE => trusted.dispute.is_some() && trusted.dispute == stored.dispute,
            USER_KEEP_CURRENT => {
                trusted.keep_current.is_some() && trusted.keep_current == stored.keep_current
            }
            _ => true,
        });
    }
    Ok(())
}

/// Identities a processing publication must still be able to distinguish.
/// Read only the previous committed marks, including the other claim of a
/// kept pair; the incoming worker snapshot has no correction authority.
pub(crate) fn protect_processing_claims(
    previous: &WorldSnapshotBody,
    nodes: &mut Vec<GraphNode>,
    claims: &mut Vec<GraphClaim>,
    temporal: Option<&mut super::model::WorldTemporal>,
) -> KnowledgeResult<Vec<BTreeSet<String>>> {
    let mut protected = BTreeSet::new();
    let mut kept_pairs = BTreeSet::new();
    for claim in &previous.claims {
        if dispute(claim).is_some() {
            protected.insert(claim.id.clone());
        }
        if let Some(mark) = keep_current(claim) {
            protected.insert(claim.id.clone());
            kept_pairs.insert((claim.id.clone(), mark.pair.clone()));
            protected.insert(mark.pair);
        }
    }
    if protected.is_empty() {
        return Ok(Vec::new());
    }
    let positions: BTreeMap<String, usize> = claims
        .iter()
        .enumerate()
        .map(|(index, claim)| (claim.id.clone(), index))
        .collect();
    let mut missing_nodes = BTreeSet::new();
    let mut retained = BTreeSet::new();
    let mut endpoints = Vec::new();
    for prior in previous
        .claims
        .iter()
        .filter(|claim| protected.contains(&claim.id))
    {
        let claim: &GraphClaim = match positions.get(&prior.id) {
            Some(&index) => {
                let proposed = &mut claims[index];
                // No identity decision has been made for these incoming
                // endpoints. The following repair can move a proved role.
                if prior.endpoints != proposed.endpoints || prior.relation != proposed.relation {
                    *proposed = prior.clone();
                    retained.insert(prior.id.as_str());
                }
                // Both extraction adapters bound the incoming qualifiers. An
                // additional temporal link must not take a slot occupied by
                // a fact on either side of an authenticated correction.
                if prior.qualifiers.iter().any(|q| {
                    !super::model::is_temporal_qualifier(&q.key)
                        && !is_user_correction_qualifier(&q.key)
                        && !proposed.qualifiers.contains(q)
                }) {
                    return Err(super::KnowledgeError::Invalid(
                        "claim qualifiers are invalid",
                    ));
                }
                proposed
            }
            None => {
                claims.push(prior.clone());
                retained.insert(prior.id.as_str());
                prior
            }
        };
        let ids: BTreeSet<_> = claim
            .endpoints
            .iter()
            .map(|end| end.node_id.clone())
            .collect();
        missing_nodes.extend(ids.iter().cloned());
        if claim.relation != "REPORTS" && ids.len() > 1 {
            endpoints.push(ids);
        }
    }
    for node in nodes.iter() {
        missing_nodes.remove(&node.id);
    }
    nodes.extend(
        previous
            .nodes
            .iter()
            .filter(|node| missing_nodes.contains(&node.id))
            .cloned(),
    );
    if let Some(temporal) = temporal {
        // The old identity keeps the trusted witnesses needed to replay and
        // clear its mark, even when the proposed snapshot omitted its history.
        for id in &retained {
            temporal.assertions.remove(*id);
            if let Some(sources) = previous.temporal.assertions.get(*id) {
                temporal
                    .assertions
                    .insert((*id).to_owned(), sources.clone());
            }
        }
        let touches_retained = |link: &super::model::AssertionLink| {
            retained.contains(link.left.as_str()) || retained.contains(link.right.as_str())
        };
        temporal.links.retain(|link| !touches_retained(link));
        temporal.links.extend(
            previous
                .temporal
                .links
                .iter()
                .filter(|link| touches_retained(link))
                .cloned(),
        );
        for (claim_id, partner_id) in kept_pairs {
            for id in [&claim_id, &partner_id] {
                if let Some(old) = previous.temporal.assertions.get(id) {
                    let assertion = temporal
                        .assertions
                        .entry(id.clone())
                        .or_insert_with(|| old.clone());
                    assertion.source_ids.extend(old.source_ids.iter().cloned());
                    for day in old.days() {
                        assertion.add_day(day);
                    }
                    preserve_earliest(&mut assertion.witness, &old.witness);
                    assertion.stated = assertion.stated.take().or_else(|| old.stated.clone());
                }
            }
            let same_pair = |link: &super::model::AssertionLink| {
                (link.left == claim_id && link.right == partner_id)
                    || (link.right == claim_id && link.left == partner_id)
            };
            if let Some(old) = previous.temporal.links.iter().find(|link| same_pair(link)) {
                if let Some(link) = temporal.links.iter_mut().find(|link| same_pair(link)) {
                    preserve_earliest(&mut link.selected_by, &old.selected_by);
                    preserve_earliest(&mut link.same_assertion_by, &old.same_assertion_by);
                    link.same_assertion |= old.same_assertion;
                    for witness in &old.reaffirmed_by {
                        link.reaffirm(witness);
                    }
                } else {
                    temporal.links.push(old.clone());
                }
            }
        }
        temporal
            .links
            .sort_by(|left, right| (&left.left, &left.right).cmp(&(&right.left, &right.right)));
    }
    Ok(endpoints)
}

fn preserve_earliest(
    incoming: &mut Option<super::model::AssertionWitness>,
    prior: &Option<super::model::AssertionWitness>,
) {
    if let Some(old) = prior {
        if incoming
            .as_ref()
            .is_none_or(|new| super::model::witness_order(old, new).is_lt())
        {
            *incoming = Some(old.clone());
        }
    }
}

/// A correction the user made, as its growth event records it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Action {
    Dispute,
    KeepCurrent,
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Made {
    row: i64,
    publication: Option<String>,
    pub at_ms: i64,
    pub action: Action,
    pub pair: Option<String>,
}

/// The `origin` of a `claim_corrected` event.
pub(crate) fn origin(action: Action, pair: Option<&str>) -> Value {
    let mut value = json!({"kind": "claim_correction", "action": action});
    if let Some(pair) = pair {
        value["pair"] = json!(pair);
    }
    value
}

pub(crate) fn owned_world(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<String> {
    let world = super::catalog::world_record(tx, owner)?.ok_or(super::KnowledgeError::NotFound)?;
    super::authority::require_edit(
        &super::authority::require_record(tx, owner, &world.record_id)?,
        owner,
    )?;
    Ok(world.record_id)
}

/// The snapshot seal permits a recoverable mirror failure. A correction must
/// retain the actual old/new images, in the very next sequence of that World.
pub(crate) fn verify_publication(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    previous_seq: i64,
    prior: &GraphClaim,
    next: &GraphClaim,
) -> KnowledgeResult<()> {
    let seq = previous_seq
        .checked_add(1)
        .ok_or(super::KnowledgeError::Invalid("world sequence exhausted"))?;
    let proof = super::world_store::claim_history(tx, owner, world, &prior.id, revision)?;
    let valid = if let Some(proof) = proof {
        super::world_store::verified_sequence(tx, owner, world, revision)? == Some(seq)
            && proof.baseline < seq
            && proof.changes.last().is_some_and(|entry| entry.seq == seq)
            && proof.image(previous_seq)?.as_ref() == Some(prior)
            && proof.image(seq)?.as_ref() == Some(next)
    } else {
        false
    };
    if !valid {
        return Err(super::KnowledgeError::Invalid(
            "World correction history is unavailable",
        ));
    }
    Ok(())
}

/// Records one correction of `claim` at `at_ms`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn record(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
    claim: &GraphClaim,
    action: Action,
    pair: Option<&str>,
    at_ms: i64,
    revision: &str,
) -> KnowledgeResult<()> {
    let mut event = super::growth::GrowthEvent::new(
        loupist_id,
        world_record_id,
        at_ms,
        GROWTH_KIND,
        "user",
        &claim.proposition,
    );
    event.subject_id = Some(claim.id.clone());
    let mut receipt = origin(action, pair);
    if let (Action::Clear, Some(mark)) = (action, dispute(claim)) {
        // The command supplies the authenticated pre-Clear claim. Keep the
        // exact publication of the dispute this Clear closes.
        let made = history(tx, loupist_id, &claim.id)?;
        let opening = made
            .rsplit(|m| m.action == Action::Clear)
            .next()
            .and_then(|interval| interval.iter().find(|m| m.action == Action::Dispute));
        if let Some(revision) = opening
            .filter(|m| m.at_ms == mark.at_ms)
            .and_then(|m| m.publication.as_ref())
        {
            receipt["clearedDispute"] = json!({"atMs": mark.at_ms, "revisionId": revision});
        }
    }
    event.origin = Some(receipt);
    event.publication = Some(super::growth::WorldGrowthPublication {
        revision_id: revision.into(),
        source: None,
        fact_subject_id: None,
    });
    event.insert(tx)
}

/// The corrections of `claim_id`, in the order they were made.
pub(crate) fn history(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_id: &str,
) -> KnowledgeResult<Vec<Made>> {
    let start = lifetime_start(tx, loupist_id, claim_id)?;
    history_since(tx, loupist_id, claim_id, start)
}

fn world_at_position(
    tx: &Transaction<'_>,
    owner: &str,
) -> KnowledgeResult<Option<super::OwnedRecord>> {
    let mut world = super::catalog::world_record(tx, owner)?;
    if let (Some(record), Some(seq)) = (&mut world, super::world_store::read_position::sequence(tx))
    {
        record.revision_id = Some(tx.query_row(
            "SELECT revision_id FROM knowledge_world_revisions WHERE world_record_id=?1 AND seq=?2",
            params![record.record_id, seq],
            |r| r.get(0),
        )?);
    }
    Ok(world)
}

/// A bounded legacy growth batch may omit a re-addition after a withdrawal.
/// A complete Source episode can still identify all its new claims. Without
/// that witness, an older correction cannot establish the current identity.
pub(super) fn lifetime_start(
    tx: &Transaction<'_>,
    owner: &str,
    claim: &str,
) -> KnowledgeResult<i64> {
    let Some(world) = world_at_position(tx, owner)? else {
        return Ok(0);
    };
    let world_id = &world.record_id;
    let birth: i64 = tx.query_row(
        &crate::knowledge::world_store::read_position::sql(
            tx,
            "SELECT COALESCE(MAX(rowid),0) FROM knowledge_growth_events
         WHERE loupist_id=?1 AND record_id=?2 AND subject_id=?3 AND kind='claim_added'",
        ),
        params![owner, world_id, claim],
        |r| r.get(0),
    )?;
    let withdrawn: Option<i64> = tx.query_row(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT MIN(rowid) FROM knowledge_growth_events WHERE loupist_id=?1 AND record_id=?2 AND rowid>?4 AND
        ((subject_id=?3 AND kind='claim_withdrawn') OR (kind='growth_truncated' AND instr(summary,'claim_withdrawn:')>0))"),
        params![owner, world_id, claim, birth], |r| r.get(0))?;
    // Even an omitted individual growth row has a real birth in a complete
    // retained delta chain. A full rebuild's NULL-before rows are excluded
    // by the verified checkpoint boundary below.
    let last_birth: Option<(i64,String)> = tx.query_row(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT l.seq, v.revision_id FROM knowledge_world_row_log l INDEXED BY knowledge_world_row_log_by_object
         JOIN knowledge_world_revisions v ON v.world_record_id=l.world_record_id AND v.seq=l.seq
         WHERE l.world_record_id=?1 AND (?4 IS NULL OR l.seq<=?4) AND l.kind='claim' AND l.object_id=?2 AND l.before_json IS NULL
           AND NOT EXISTS (SELECT 1 FROM knowledge_growth_events WHERE rowid=?3
               AND json_extract(CASE WHEN json_valid(publication_json) THEN publication_json END,'$.revisionId')=v.revision_id)
         ORDER BY l.seq DESC LIMIT 1"),
        params![world_id,claim,birth,super::world_store::read_position::sequence(tx)], |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
    let mut stmt = tx.prepare_cached(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT g.rowid, v.seq, CASE WHEN g.kind='world_restored' THEN
               COALESCE(json_extract(CASE WHEN json_valid(g.origin) THEN g.origin END,'$.checkpointSeq'),0) END
         FROM knowledge_growth_events g
         LEFT JOIN knowledge_world_revisions v ON v.world_record_id=g.record_id AND v.revision_id=json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         LEFT JOIN knowledge_world_episodes e ON e.loupist_id=g.loupist_id AND e.world_record_id=g.record_id AND e.sealed_revision_id=json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         WHERE g.loupist_id=?1 AND g.record_id=?2 AND g.rowid>?5 AND
           ((g.rowid>?3 AND g.kind='growth_truncated' AND instr(g.summary,'claim_added:')>0 AND
            (e.episode_id IS NULL OR COALESCE(json_extract(e.changes_json,'$.truncated.created'),0)>0
             OR EXISTS(SELECT 1 FROM json_each(e.changes_json,'$.created') WHERE value=?4)))
            OR g.kind='world_restored') ORDER BY g.rowid"))?;
    let candidates = stmt
        .query_map(params![owner, world_id, withdrawn, claim, birth], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, Option<i64>>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if candidates.is_empty() && last_birth.is_none() {
        return Ok(birth);
    }
    let proof = match &world.revision_id {
        Some(head) => super::world_store::claim_history(tx, owner, world_id, claim, head)?,
        None => None,
    };
    let mut floor = birth;
    if let (Some(history), Some((seq, revision))) = (&proof, last_birth) {
        if history
            .changes
            .iter()
            .any(|c| c.seq == seq && c.before_json.is_none())
        {
            // The first event in this new publication belongs to the new
            // incarnation too (for example an import's birth status).
            let fence: Option<i64> = tx.query_row(
                &crate::knowledge::world_store::read_position::sql(tx, "SELECT MIN(rowid)-1 FROM knowledge_growth_events WHERE loupist_id=?1 AND record_id=?2
                   AND json_extract(CASE WHEN json_valid(publication_json) THEN publication_json END,'$.revisionId')=?3"),
                params![owner,world_id,revision],|r|r.get(0))?;
            floor = floor.max(fence.or(withdrawn).unwrap_or(birth));
        }
    }
    for (row, seq, restore) in candidates {
        // At a retained baseline we know only its after image. Earlier
        // ambiguous publications stay fenced even when today's mark looks valid.
        let continuous = match (&proof, seq) {
            (Some(history), Some(seq)) if seq > history.baseline => {
                if let Some(target) = restore {
                    // A restore can replace a live ID with its previous
                    // incarnation without a NULL image at the restore itself.
                    history.image(seq)?.is_none()
                        || (history.image(target)?.is_some()
                            && history
                                .changes
                                .iter()
                                .filter(|c| c.seq > target && c.seq <= seq)
                                .all(|c| c.before_json.is_some() && c.after_json.is_some()))
                } else {
                    history.image(seq - 1)?.is_some() || history.image(seq)?.is_none()
                }
            }
            (Some(history), _) => {
                // A post-upgrade decision was bound to its real publication.
                // After rotation, its matching standing checkpoint image and
                // the priority birth fence can still witness this mark.
                let mark = history
                    .baseline_claim
                    .as_ref()
                    .map(Standing::of)
                    .unwrap_or_default();
                let (action, when, pair) = if let Some(mark) = mark.dispute {
                    ("dispute", Some(mark.at_ms), None)
                } else if let Some(mark) = mark.keep_current {
                    ("keep_current", Some(mark.at_ms), Some(mark.pair))
                } else {
                    ("", None, None)
                };
                tx.query_row(
                    &crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events
                      WHERE loupist_id=?1 AND record_id=?2 AND subject_id=?3 AND rowid>?4 AND rowid<?5
                        AND kind='claim_corrected' AND actor='user' AND at_ms=?6 AND json_valid(origin)
                        AND json_extract(origin,'$.kind')='claim_correction' AND json_extract(origin,'$.action')=?7
                        AND json_extract(origin,'$.pair') IS ?8 AND json_extract(CASE WHEN json_valid(publication_json) THEN publication_json END,'$.revisionId') IS NOT NULL)"),
                    params![owner,world_id,claim,birth,row,when,action,pair], |r| r.get(0))?
            }
            _ => false,
        };
        if !continuous {
            floor = floor.max(row);
        }
    }
    Ok(floor)
}

fn history_since(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_id: &str,
    start: i64,
) -> KnowledgeResult<Vec<Made>> {
    let Some(world) = world_at_position(tx, loupist_id)? else {
        return Ok(Vec::new());
    };
    let Some(head) = &world.revision_id else {
        return Ok(Vec::new());
    };
    let mut statement = tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT g.at_ms, g.origin, g.rowid, g.publication_json, v.seq, v.world_record_id FROM knowledge_growth_events g
         LEFT JOIN knowledge_world_revisions v ON v.revision_id=json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         LEFT JOIN knowledge_record_revisions r ON r.revision_id=json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')
         WHERE g.loupist_id=?1 AND g.subject_id=?2 AND g.kind=?3 AND g.actor='user'
           AND (r.record_id IS NULL OR r.record_id=g.record_id)
           AND g.rowid>?4 AND g.record_id=?5 ORDER BY g.rowid"),
    )?;
    let rows = statement.query_map(
        params![loupist_id, claim_id, GROWTH_KIND, start, world.record_id],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        },
    )?;
    let mut proof = None;
    let mut pruned = Vec::new();
    let mut made = Vec::new();
    let mut checkpoint_clear = None;
    for row in rows {
        let (at_ms, origin, row, publication, seq, published_world) = row?;
        if published_world
            .as_ref()
            .is_some_and(|id| id != &world.record_id)
        {
            continue;
        }
        let Some(origin) = origin.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
            continue;
        };
        if origin.get("kind").and_then(Value::as_str) != Some("claim_correction") {
            continue;
        }
        let Some(action) = origin
            .get("action")
            .and_then(|value| serde_json::from_value::<Action>(value.clone()).ok())
        else {
            continue;
        };
        let pair = origin
            .get("pair")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if match action {
            Action::KeepCurrent => pair.as_deref().is_none_or(|value| {
                value == claim_id
                    || super::model::validate_token(value, 128, "invalid pair").is_err()
            }),
            Action::Clear | Action::Dispute => origin.get("pair").is_some(),
        } {
            continue;
        }
        if let Some(peer) = pair.as_deref() {
            // A keep rejects the reference fallback between two particular
            // claim lifetimes. Reusing just the partner's ID cannot revive it.
            if lifetime_start(tx, loupist_id, peer)? >= row {
                continue;
            }
        }
        let publication = match publication {
            Some(raw) => {
                let Ok(p) = serde_json::from_str::<super::growth::WorldGrowthPublication>(&raw)
                else {
                    continue;
                };
                if super::model::validate_knowledge_id(&p.revision_id, "rev").is_err() {
                    continue;
                }
                Some(p.revision_id)
            }
            None => None,
        };
        let item = Made {
            row,
            at_ms,
            action,
            pair,
            publication,
        };
        if item.publication.is_none() {
            // A legacy unbound user event is fenced by individual births and
            // each ambiguous batch; stored authority also requires its mark.
            made.push(item);
            continue;
        }
        if proof.is_none() {
            proof = Some(super::world_store::claim_history(
                tx,
                loupist_id,
                &world.record_id,
                claim_id,
                head,
            )?);
        }
        let Some(history) = proof.as_ref().and_then(Option::as_ref) else {
            continue;
        };
        if let Some(seq) = seq {
            let Some(image) = history.image(seq)? else {
                continue;
            };
            let observed = Standing::of(&image);
            let matches = match item.action {
                Action::Dispute => observed.dispute.is_some_and(|mark| {
                    mark.at_ms == at_ms
                        || made.iter().chain(&pruned).any(|earlier| {
                            earlier.action == Action::Dispute && earlier.at_ms == mark.at_ms
                        })
                }),
                Action::KeepCurrent => observed.keep_current.is_some_and(|mark| {
                    mark.at_ms == at_ms && Some(&mark.pair) == item.pair.as_ref()
                }),
                Action::Clear => observed == Standing::default(),
            };
            if matches {
                if seq == history.baseline && item.action == Action::Clear {
                    checkpoint_clear = Some(item.row);
                }
                made.push(item);
            }
        } else {
            pruned.push(item);
        }
    }
    if !pruned.is_empty() {
        if let Some(baseline) = proof
            .as_ref()
            .and_then(Option::as_ref)
            .and_then(|history| history.baseline_claim.as_ref())
        {
            retain_pruned(
                tx,
                &world,
                head,
                start,
                baseline,
                checkpoint_clear,
                &mut pruned,
            )?;
            made.extend(pruned);
            made.sort_by_key(|item| item.row);
        }
    }
    // A legacy event has no revision image. A still-open legacy decision
    // must agree with the committed mark before a date replay can use it.
    // Earlier, closed decisions remain historical after a later Clear.
    let open = made
        .iter()
        .rposition(|item| item.action == Action::Clear)
        .map_or(0, |position| position + 1);
    if made[open..].iter().any(|item| item.publication.is_none()) {
        let expected = standing(&made[open..], |_| true);
        let (_, body) =
            super::world_store::load_body(tx, &world.record_id, super::world_store::Tier::All)?;
        let actual = body
            .claims
            .iter()
            .find(|claim| claim.id == claim_id)
            .map(Standing::of)
            .unwrap_or_default();
        let dispute_matches = expected.dispute == actual.dispute;
        let keep_matches = expected.keep_current == actual.keep_current;
        let clear = open.checked_sub(1).map(|i| made[i].row).unwrap_or(start);
        made.retain(|item| {
            item.row <= clear
                || item.publication.is_some()
                || match item.action {
                    Action::Dispute => dispute_matches,
                    Action::KeepCurrent => keep_matches,
                    Action::Clear => true,
                }
        });
    }
    Ok(made)
}

/// A checkpoint contains the image after its own publication. Actions in
/// that publication can close an older interval or set another mark. A reset
/// can also drop a kept partner while independently retaining a dispute.
fn retain_pruned(
    tx: &Transaction<'_>,
    world: &super::OwnedRecord,
    head: &str,
    start: i64,
    baseline: &GraphClaim,
    checkpoint_clear: Option<i64>,
    pruned: &mut Vec<Made>,
) -> KnowledgeResult<()> {
    let owner = &world.owner_loupist_id;
    let world = &world.record_id;
    let claim = &baseline.id;
    let observed = Standing::of(baseline);
    let before = standing(pruned, |_| true);
    let clears: BTreeSet<_> = pruned
        .iter()
        .filter(|item| item.action == Action::Clear)
        .map(|item| item.row)
        .chain(checkpoint_clear)
        .collect();
    let birth: bool = tx.query_row(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events
           WHERE rowid=?1 AND loupist_id=?2 AND record_id=?3 AND subject_id=?4 AND kind='claim_added')"),
        params![start, owner, world, claim], |r| r.get(0),
    )?;
    let peers: BTreeSet<_> = pruned
        .iter()
        .filter_map(|item| item.pair.as_deref())
        .collect();
    let mut missing_peers = BTreeSet::new();
    for peer in peers {
        if super::world_store::claim_history(tx, owner, world, peer, head)?
            .is_none_or(|history| history.baseline_claim.is_none())
        {
            missing_peers.insert(peer.to_owned());
        }
    }
    let mut kept = Vec::new();
    let mut dispute_publications = BTreeSet::new();
    for item in std::mem::take(pruned) {
        if item
            .pair
            .as_ref()
            .is_some_and(|pair| missing_peers.contains(pair))
        {
            continue;
        }
        if item.action == Action::Clear {
            dispute_publications.clear();
            kept.push(item);
            continue;
        }
        let accepted = if let Some(&clear) = clears.range(item.row..).next() {
            // Closing a prior interval cannot by itself prove that its
            // positive action named a real publication of this claim.
            let repeat = item.action == Action::Dispute
                && item
                    .publication
                    .as_ref()
                    .is_some_and(|revision| dispute_publications.contains(revision));
            birth && (repeat || pruned_action_witness(tx, owner, world, claim, &item, clear)?)
        } else {
            match item.action {
                Action::Dispute => before.dispute.is_some() && before.dispute == observed.dispute,
                Action::KeepCurrent => {
                    before.keep_current.is_some() && before.keep_current == observed.keep_current
                }
                Action::Clear => false,
            }
        };
        if accepted {
            if let (Action::Dispute, Some(revision)) = (item.action, &item.publication) {
                dispute_publications.insert(revision.clone());
            }
            kept.push(item);
        }
    }
    *pruned = kept;
    Ok(())
}

fn pruned_action_witness(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    claim: &str,
    item: &Made,
    clear: i64,
) -> KnowledgeResult<bool> {
    let Some(revision) = &item.publication else {
        return Ok(false);
    };
    if let Some(matches) =
        super::world_store::committed_marks_match(tx, owner, world, revision, claim, |marks| {
            match item.action {
                Action::Dispute => marks.dispute.is_some_and(|d| d.at_ms == item.at_ms),
                Action::KeepCurrent => marks
                    .keep_current
                    .is_some_and(|k| k.at_ms == item.at_ms && Some(k.pair) == item.pair),
                Action::Clear => marks == Standing::default(),
            }
        })?
    {
        return Ok(matches);
    }
    // A dispute of an already disputed or withdrawn claim made no status
    // transition. Its own closing receipt can still name the exact opening.
    if item.action == Action::Dispute
        && tx.query_row(
            &crate::knowledge::world_store::read_position::sql(
                tx,
                "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events WHERE rowid=?1
               AND json_extract(origin,'$.clearedDispute.atMs')=?2
               AND json_extract(origin,'$.clearedDispute.revisionId')=?3)",
            ),
            params![clear, item.at_ms, revision],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(true);
    }
    // Older receipts can still be corroborated by a separate user status or
    // temporal transition bound to the same claim, publication and clock.
    Ok(tx.query_row(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events g
           WHERE g.loupist_id=?1 AND g.record_id=?2 AND g.subject_id=?3 AND g.actor='user'
             AND g.origin IS NULL
             AND g.at_ms=?4 AND json_extract(CASE WHEN json_valid(g.publication_json) THEN g.publication_json END,'$.revisionId')=?5
             AND ((?6 IS NULL AND g.kind='claim_disputed') OR
                  (?6 IS NOT NULL AND g.kind IN ('claim_reopened','claim_conflict') AND EXISTS (
                    SELECT 1 FROM knowledge_growth_events p WHERE p.loupist_id=?1 AND p.record_id=?2
                      AND p.subject_id=?6 AND p.actor='user' AND p.origin IS NULL AND p.kind='claim_conflict' AND p.at_ms=?4
                      AND json_extract(CASE WHEN json_valid(p.publication_json) THEN p.publication_json END,'$.revisionId')=?5))))"),
        params![owner,world,claim,item.at_ms,revision,item.pair], |r| r.get(0),
    )?)
}

/// What the corrections `known` admits stand at, replayed in order: a dispute
/// keeps its first time until a clear, a keep-current names its pair, a clear
/// ends both.
pub(crate) fn standing(made: &[Made], mut known: impl FnMut(i64) -> bool) -> Standing {
    let mut standing = Standing::default();
    for item in made.iter().filter(|item| known(item.at_ms)) {
        match item.action {
            Action::Dispute => {
                standing
                    .dispute
                    .get_or_insert(DisputeMark { at_ms: item.at_ms });
            }
            Action::KeepCurrent => {
                if let Some(pair) = &item.pair {
                    standing.keep_current = Some(KeepCurrentMark {
                        at_ms: item.at_ms,
                        pair: pair.clone(),
                    });
                }
            }
            Action::Clear => standing = Standing::default(),
        }
    }
    standing
}

/// A claim's status from its transitions `known` admits (the cutoff's rule,
/// from each event's publication and time), with the user's dispute: the
/// status the readings reached, disputed while the user's dispute stands
/// unless a reading withdrew it. The `claim_disputed` event the user's own
/// dispute wrote is that dispute, not a reading. A legacy import withdrawn
/// without any witness to its earlier disposition has no assertable status
/// before the withdrawal.
/// Claim IDs that have at least one status-changing or user-correction growth event.
/// Returns `None` when no World exists at the current read position (matching `status_known_by`).
pub(crate) fn status_event_claim_ids(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<Option<BTreeSet<String>>> {
    if world_at_position(tx, loupist_id)?.is_none() {
        return Ok(None);
    }
    let mut statement = tx.prepare(&crate::knowledge::world_store::read_position::sql(
        tx,
        "SELECT DISTINCT subject_id FROM knowledge_growth_events
         WHERE loupist_id = ?1
           AND kind IN ('claim_disputed', 'claim_withdrawn', 'claim_corrected')
           AND subject_id IS NOT NULL",
    ))?;
    let ids = statement
        .query_map([loupist_id], |row| row.get::<_, String>(0))?
        .collect::<Result<BTreeSet<_>, _>>()?;
    Ok(Some(ids))
}

/// [`status_known_by`] when the user's own disputes are not counted: the claim's
/// status as Sources alone left it, for `claim_disputed` / `claim_withdrawn`
/// reads before the cutoff.
pub(crate) fn status_known_by(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_id: &str,
    stored: ClaimStatus,
    known: &mut dyn FnMut(Option<&str>, i64) -> bool,
) -> KnowledgeResult<Option<ClaimStatus>> {
    independent_status(tx, loupist_id, claim_id, stored, known, true)
}

pub(crate) fn independent_status(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_id: &str,
    stored: ClaimStatus,
    known: &mut dyn FnMut(Option<&str>, i64) -> bool,
    include_user: bool,
) -> KnowledgeResult<Option<ClaimStatus>> {
    let Some(world) = world_at_position(tx, loupist_id)? else {
        return Ok(None);
    };
    let start = lifetime_start(tx, loupist_id, claim_id)?;
    let made = history_since(tx, loupist_id, claim_id, start)?;
    let mut statement = tx.prepare(&crate::knowledge::world_store::read_position::sql(
        tx,
        "SELECT at_ms, kind, actor, publication_json, rowid FROM knowledge_growth_events
         WHERE loupist_id = ?1 AND subject_id = ?2
           AND kind IN ('claim_disputed', 'claim_withdrawn')
           AND rowid > ?3 AND record_id=?4
         ORDER BY rowid",
    ))?;
    let rows = statement.query_map(
        params![loupist_id, claim_id, start, world.record_id],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
            ))
        },
    )?;
    let mut initial = Some(stored);
    let mut first = true;
    let mut known_read = None;
    for row in rows {
        let (at_ms, kind, actor, publication, row) = row?;
        // The first recorded withdrawal proves this claim was not withdrawn
        // before it. If a prior accepted dispute produced no status transition
        // either, the claim was already disputed when that command ran.
        if first {
            first = false;
            initial = if kind == "claim_withdrawn" {
                if made
                    .iter()
                    .any(|item| item.row < row && item.action == Action::Dispute)
                {
                    Some(ClaimStatus::Disputed)
                } else {
                    let imported: bool = tx.query_row(
                        &crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events WHERE rowid=?1
                          AND loupist_id=?2 AND subject_id=?3 AND kind='claim_added' AND actor='import')"),
                        params![start, loupist_id, claim_id], |row| row.get(0))?;
                    (!imported).then_some(ClaimStatus::Active)
                }
            } else if actor == "import" && tx.query_row(
                &crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events WHERE rowid=?1
                    AND loupist_id=?2 AND subject_id=?3 AND kind='claim_added' AND actor='import'
                    AND json_extract(CASE WHEN json_valid(publication_json) THEN publication_json END,'$.revisionId') = json_extract(CASE WHEN json_valid(?4) THEN ?4 END,'$.revisionId'))"),
                params![start, loupist_id, claim_id, publication], |row| row.get::<_, bool>(0))? {
                // This decision is the birth itself. Before its own witness
                // is known there was no earlier Active status to assert.
                None
            } else {
                Some(ClaimStatus::Active)
            };
        }
        let own = kind == "claim_disputed"
            && actor == "user"
            && made.iter().any(|item| {
                item.at_ms == at_ms
                    && item.action == Action::Dispute
                    && item.publication.as_deref().is_none_or(|rev| {
                        publication
                            .as_deref()
                            .and_then(|p| {
                                serde_json::from_str::<super::growth::WorldGrowthPublication>(p)
                                    .ok()
                            })
                            .is_some_and(|p| p.revision_id == rev)
                    })
            });
        if own {
            continue;
        }
        if known(publication.as_deref(), at_ms) {
            known_read = Some(if kind == "claim_disputed" {
                ClaimStatus::Disputed
            } else {
                ClaimStatus::Withdrawn
            });
        }
    }
    // A dispute on an already-disputed import has no status transition.
    // Replaying its user mark cannot turn that creation state active.
    let read = known_read.or(initial);
    let user = include_user
        && standing(&made, |at_ms| known(None, at_ms))
            .dispute
            .is_some();
    Ok(match read {
        Some(ClaimStatus::Active) | None if user => Some(ClaimStatus::Disputed),
        other => other,
    })
}

impl super::KnowledgeWrite<'_> {
    /// Every claim's corrections in World, in the order they were made.
    pub(crate) fn claim_corrections(
        &self,
        loupist_id: &str,
    ) -> KnowledgeResult<BTreeMap<String, Vec<Made>>> {
        let mut statement = self
            .tx
            .prepare(&crate::knowledge::world_store::read_position::sql(
                self.tx,
                "SELECT DISTINCT subject_id FROM knowledge_growth_events
             WHERE loupist_id = ?1 AND kind = ?2 AND subject_id IS NOT NULL",
            ))?;
        let ids = statement
            .query_map(params![loupist_id, GROWTH_KIND], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut corrections = BTreeMap::new();
        for id in ids {
            let made = history(self.tx, loupist_id, &id)?;
            corrections.insert(id, made);
        }
        Ok(corrections)
    }

    /// [`status_known_by`] on this write.
    pub(crate) fn corrected_status_known_by(
        &self,
        loupist_id: &str,
        claim: &GraphClaim,
        known: &mut dyn FnMut(Option<&str>, i64) -> bool,
    ) -> KnowledgeResult<Option<ClaimStatus>> {
        status_known_by(self.tx, loupist_id, &claim.id, claim.status, known)
    }
}

/// True while a World job is mid-flight: its publication would race a
/// correction, which the user then makes again in a minute.
pub(crate) fn world_busy(tx: &Transaction<'_>, loupist_id: &str) -> KnowledgeResult<bool> {
    super::shared_pack::world_job_running(tx, loupist_id)
}

/// After a correction, queued extraction starts from the corrected head, as
/// after a shared pack's Add or Remove.
pub(crate) fn after_correction(
    tx: &Transaction<'_>,
    blobs: &super::BlobStore,
    loupist_id: &str,
    at_ms: i64,
) -> KnowledgeResult<()> {
    super::graph_jobs::reload_world(tx, blobs, loupist_id, at_ms).map(|_| ())
}

/// An agent read of World views (`world_read`, `world_search` hits): each edge
/// whose claim the user disputed carries `disputed_by: "user"`, and the
/// reserved qualifiers and the renderer's correction fields stay on this Mac.
/// Returns whether the view changed. SYSTEM.md tells the model what the
/// mark means.
pub(crate) fn disputed_by_on_edges(view: &mut Value) -> bool {
    let view = if view.get("view").is_some_and(Value::is_object) {
        &mut view["view"]
    } else {
        view
    };
    let Some(edges) = view.get_mut("edges").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for edge in edges.iter_mut().filter_map(Value::as_object_mut) {
        let mark = edge.remove("userDispute");
        changed |= mark.is_some() | edge.remove("userKeepCurrent").is_some();
        let mut strip = |qualifiers: Option<&mut Value>| {
            let Some(qualifiers) = qualifiers.and_then(Value::as_array_mut) else {
                return;
            };
            let before = qualifiers.len();
            qualifiers.retain(|item| {
                !is_user_correction_qualifier(item["key"].as_str().unwrap_or_default())
            });
            changed |= qualifiers.len() != before;
        };
        strip(edge.get_mut("qualifiers"));
        strip(
            edge.get_mut("claim")
                .and_then(|claim| claim.get_mut("qualifiers")),
        );
        if mark.is_some_and(|value| serde_json::from_value::<UserMark>(value).is_ok()) {
            edge.insert("disputed_by".into(), json!("user"));
        }
    }
    changed
}
