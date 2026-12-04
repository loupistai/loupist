//! Immutable provenance of individual Source chunk publications.
use std::collections::BTreeMap;

use rusqlite::{params, Params, Row, Transaction};
use serde::{Deserialize, Serialize};

use super::{mint_id, TimePoint};
use crate::knowledge::{memory_controls, world_figures, KnowledgeError, KnowledgeResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReferenceBasis {
    Published,
    Received,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndBasis {
    Stated,
    Reference,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeModel {
    pub model_profile: String,
    pub thinking_level: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EpisodeEnd {
    pub claim: String,
    pub by: Option<String>,
    pub end: TimePoint,
    pub basis: EndBasis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EpisodeConflict {
    pub claim: String,
    pub with: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct EpisodeChanges {
    pub created: Vec<String>,
    pub supported: Vec<String>,
    pub ended: Vec<EpisodeEnd>,
    pub reopened: Vec<String>,
    pub conflicts: Vec<EpisodeConflict>,
    pub entities_added: Vec<String>,
    pub entities_touched: Vec<String>,
    pub truncated: BTreeMap<String, usize>,
}

impl EpisodeChanges {
    fn bound(&mut self) {
        fn cap<T>(rows: &mut Vec<T>, limit: usize) -> usize {
            let dropped = rows.len().saturating_sub(limit);
            rows.truncate(limit);
            dropped
        }

        for (kind, dropped) in [
            ("created", cap(&mut self.created, 256)),
            ("supported", cap(&mut self.supported, 256)),
            ("ended", cap(&mut self.ended, 64)),
            ("reopened", cap(&mut self.reopened, 64)),
            ("conflicts", cap(&mut self.conflicts, 64)),
            ("entities_added", cap(&mut self.entities_added, 256)),
            ("entities_touched", cap(&mut self.entities_touched, 256)),
        ] {
            if dropped > 0 {
                let count = self.truncated.entry(kind.to_owned()).or_default();
                *count = count.saturating_add(dropped);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldEpisode {
    pub episode_id: String,
    pub loupist_id: String,
    pub world_record_id: String,
    pub job_id: String,
    pub sealed_revision_id: String,
    pub previous_revision_id: Option<String>,
    pub source_record_id: String,
    pub source_revision_id: String,
    pub span_id: String,
    pub chunk_index: Option<u32>,
    pub chunk_count: Option<u32>,
    pub char_start: Option<u32>,
    pub char_end: Option<u32>,
    pub reference_time: Option<String>,
    pub reference_basis: Option<ReferenceBasis>,
    pub publication_time: Option<TimePoint>,
    pub model: Option<EpisodeModel>,
    pub changes: EpisodeChanges,
    pub backfilled: bool,
    pub created_at_ms: i64,
}

impl WorldEpisode {
    fn read(row: &Row<'_>) -> KnowledgeResult<Self> {
        fn json<T: serde::de::DeserializeOwned>(
            row: &Row<'_>,
            index: usize,
        ) -> KnowledgeResult<Option<T>> {
            Ok(row
                .get::<_, Option<String>>(index)?
                .map(|value| serde_json::from_str(&value))
                .transpose()?)
        }

        let reference_basis = match row.get::<_, Option<String>>(14)?.as_deref() {
            Some("published") => Some(ReferenceBasis::Published),
            Some("received") => Some(ReferenceBasis::Received),
            None => None,
            _ => {
                return Err(KnowledgeError::Invalid(
                    "episode reference basis is invalid",
                ))
            }
        };
        Ok(Self {
            episode_id: row.get(0)?,
            loupist_id: row.get(1)?,
            world_record_id: row.get(2)?,
            job_id: row.get(3)?,
            sealed_revision_id: row.get(4)?,
            previous_revision_id: row.get(5)?,
            source_record_id: row.get(6)?,
            source_revision_id: row.get(7)?,
            span_id: row.get(8)?,
            chunk_index: row.get(9)?,
            chunk_count: row.get(10)?,
            char_start: row.get(11)?,
            char_end: row.get(12)?,
            reference_time: row.get(13)?,
            reference_basis,
            publication_time: json(row, 15)?,
            model: json(row, 16)?,
            changes: serde_json::from_str(&row.get::<_, String>(17)?)?,
            backfilled: row.get(18)?,
            created_at_ms: row.get(19)?,
        })
    }
}

/// The projection tick and the assertions this chunk actually accepted. An
/// existing binding on the same span can be accepted again on another chunk.
pub(crate) struct AcceptedReading {
    pub projected_at_ms: i64,
    pub claims: std::collections::BTreeSet<String>,
    pub inherited_figures: std::collections::BTreeSet<String>,
}

/// Mirrors same_fact: never join a reading to a different figure, relation
/// or ordered endpoint under a reused claim id.
pub(crate) fn fact_key(claim: &super::GraphClaim) -> KnowledgeResult<[u8; 32]> {
    use sha2::{Digest, Sha256};
    let qualifiers: Vec<_> = fact_qualifiers(claim).collect();
    Ok(Sha256::digest(serde_json::to_vec(&(
        &claim.id,
        &claim.proposition,
        &claim.endpoints,
        &claim.relation,
        qualifiers,
    ))?)
    .into())
}

pub(crate) fn reading_key(
    claim: &super::GraphClaim,
    assertion: Option<&super::AssertionSources>,
) -> KnowledgeResult<[u8; 32]> {
    let key = fact_key(claim)?;
    Ok(assertion
        .and_then(|s| s.reading_identity.as_ref())
        .filter(|i| i.current == key)
        .map_or(key, |i| i.original))
}

// A repeat may accept the proposition without supplying its origin's figure.
// Bind this narrower receipt to the same immutable identity across authorized
// endpoint repair and figure redaction. It never matches the whole-fact key.
fn without_figure(key: &[u8; 32]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::new()
        .chain_update(b"world reading without origin figure\0")
        .chain_update(key)
        .finalize()
        .into()
}

pub(crate) fn matching_keys(
    claim: &super::GraphClaim,
    assertion: Option<&super::AssertionSources>,
    origin_visible: bool,
) -> KnowledgeResult<([u8; 32], Option<[u8; 32]>)> {
    let exact = reading_key(claim, assertion)?;
    let stripped = claim.qualifier(world_figures::FIGURE).is_some() && !origin_visible
        || claim.qualifier(world_figures::FIGURE).is_none()
            && assertion.is_some_and(|s| s.reading_identity.is_some());
    Ok((exact, stripped.then(|| without_figure(&exact))))
}

// Structure belongs to the origin chunk. A repeat of that same input can
// attest it too, even from a different filing. Compare frozen chunk bytes,
// including the context repeated on a chunk boundary.
fn repeats_figure_origin(
    tx: &Transaction<'_>,
    episode: &WorldEpisode,
    claim: &super::GraphClaim,
    exact: &[u8; 32],
) -> KnowledgeResult<bool> {
    let Some(origin) = world_figures::figure_origin(claim) else {
        return Ok(false);
    };
    let range = origin.passage;
    Ok(tx.query_row(
        &crate::knowledge::world_store::read_position::sql(tx,"SELECT EXISTS(SELECT 1 FROM knowledge_world_episodes e
         JOIN knowledge_world_reading_facts f USING(episode_id)
         JOIN knowledge_graph_outbox old ON old.job_id=e.job_id
         JOIN knowledge_graph_outbox incoming ON incoming.job_id=?1
         WHERE e.loupist_id=?2 AND e.world_record_id=?3 AND e.span_id=?4 AND f.fact=?5
           AND ((?6 IS NULL AND e.chunk_count=1) OR (e.chunk_index=?6 AND e.char_start=?7 AND e.char_end=?8))
           AND old.payload_json ->> '$.body' = incoming.payload_json ->> '$.body')"),
        params![episode.job_id, episode.loupist_id, episode.world_record_id, origin.span_id, exact,
            range.map(|r|r.chunk_index), range.map(|r|r.char_start), range.map(|r|r.char_end)],
        |row|row.get(0),
    )?)
}

/// Carry an existing identity only when applying the repair's actual endpoint
/// map to the old fact exactly reproduces the new one.
pub(crate) fn remap_readings(
    previous: &super::WorldSnapshotBody,
    claims: &[super::GraphClaim],
    temporal: &mut super::WorldTemporal,
    merged: &BTreeMap<String, String>,
) -> KnowledgeResult<()> {
    if merged.is_empty() {
        return Ok(());
    }
    for claim in claims {
        let Ok(i) = previous
            .claims
            .binary_search_by(|old| old.id.cmp(&claim.id))
        else {
            continue;
        };
        let old = &previous.claims[i];
        if !old
            .endpoints
            .iter()
            .any(|e| merged.contains_key(&e.node_id))
        {
            continue;
        }
        let mut renamed = old.clone();
        for end in &mut renamed.endpoints {
            if let Some(id) = merged.get(&end.node_id) {
                end.node_id = id.clone();
            }
        }
        if same_fact(&renamed, claim) {
            remember_endpoint_move(previous, old, claim, temporal)?;
        }
    }
    Ok(())
}

/// Called after the host changed the identified roles in its admitted merge or
/// split. Neither command takes claim content from its caller.
pub(crate) fn remember_endpoint_move(
    previous: &super::WorldSnapshotBody,
    old: &super::GraphClaim,
    claim: &super::GraphClaim,
    temporal: &mut super::WorldTemporal,
) -> KnowledgeResult<()> {
    if let Some(assertion) = temporal.assertions.get_mut(&claim.id) {
        assertion.reading_identity = Some(super::ReadingIdentity {
            original: reading_key(old, previous.temporal.assertions.get(&claim.id))?,
            current: fact_key(claim)?,
        });
    }
    Ok(())
}

/// Inserts a live episode in the caller's World publication transaction.
#[cfg(any(test, feature = "e2e"))]
pub fn insert(tx: &Transaction<'_>, episode: &WorldEpisode) -> KnowledgeResult<()> {
    insert_reading(tx, episode, None)
}

pub(in crate::knowledge) fn insert_reading(
    tx: &Transaction<'_>,
    episode: &WorldEpisode,
    reading: Option<(&AcceptedReading, &super::WorldSnapshotBody)>,
) -> KnowledgeResult<()> {
    if episode.backfilled && !cfg!(test) {
        return Err(KnowledgeError::Invalid(
            "only an upgrade can backfill an episode",
        ));
    }
    let basis = episode.reference_basis.map(|basis| match basis {
        ReferenceBasis::Published => "published",
        ReferenceBasis::Received => "received",
    });
    let mut changes = episode.changes.clone();
    changes.bound();
    let id = if episode.episode_id.is_empty() {
        mint_id("eps")
    } else {
        episode.episode_id.clone()
    };
    // The episode closes its fact set to further inserts. Its deferred
    // foreign key is checked at the end of the same publication transaction.
    if let Some((reading, body)) = reading {
        let mut add = tx.prepare_cached(
            "INSERT INTO knowledge_world_reading_facts (episode_id,fact) VALUES (?1,?2)",
        )?;
        for claim in body
            .claims
            .iter()
            .filter(|c| reading.claims.contains(&c.id))
        {
            let (key, projected_key) =
                matching_keys(claim, body.temporal.assertions.get(&claim.id), true)?;
            let key = if reading.inherited_figures.contains(&claim.id)
                && !repeats_figure_origin(tx, episode, claim, &key)?
            {
                without_figure(&key)
            } else {
                // A later acceptance of the redacted proposition cannot
                // become proof of its former origin-only label.
                projected_key.unwrap_or(key)
            };
            add.execute(params![id, key])?;
        }
    }
    tx.execute(
        "INSERT INTO knowledge_world_episodes (
            episode_id, loupist_id, world_record_id, job_id, sealed_revision_id,
            previous_revision_id, source_record_id, source_revision_id, span_id,
            chunk_index, chunk_count, char_start, char_end, reference_time, reference_basis,
            publication_json, model_json, changes_json, backfilled, created_at_ms, projection_at_ms
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21
         )",
        params![
            id,
            episode.loupist_id,
            episode.world_record_id,
            episode.job_id,
            episode.sealed_revision_id,
            episode.previous_revision_id,
            episode.source_record_id,
            episode.source_revision_id,
            episode.span_id,
            episode.chunk_index,
            episode.chunk_count,
            episode.char_start,
            episode.char_end,
            episode.reference_time,
            basis,
            episode
                .publication_time
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            episode
                .model
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            serde_json::to_string(&changes)?,
            i64::from(episode.backfilled),
            episode.created_at_ms,
            reading.map(|(r, _)| r.projected_at_ms),
        ],
    )?;
    Ok(())
}

fn read(
    tx: &Transaction<'_>,
    loupist_id: &str,
    suffix: &str,
    params: impl Params,
) -> KnowledgeResult<Vec<WorldEpisode>> {
    let controls = memory_controls::load(tx, loupist_id)?;
    let mut query = tx.prepare(&crate::knowledge::world_store::read_position::sql(
        tx,
        &format!(
            "SELECT episode_id, loupist_id, world_record_id, job_id, sealed_revision_id,
                previous_revision_id, source_record_id, source_revision_id, span_id,
                chunk_index, chunk_count, char_start, char_end, reference_time, reference_basis,
                publication_json, model_json, changes_json, backfilled, created_at_ms,
                (SELECT seq FROM knowledge_world_revisions AS r
                 WHERE r.world_record_id = knowledge_world_episodes.world_record_id
                   AND r.revision_id = knowledge_world_episodes.sealed_revision_id) AS publication_seq
         FROM knowledge_world_episodes WHERE loupist_id = ?1 {suffix}"
        ),
    ))?;
    let mut rows = query.query(params)?;
    let mut episodes = Vec::new();
    while let Some(row) = rows.next()? {
        let source: String = row.get(6)?;
        if !controls.removed.contains(&source) {
            episodes.push(WorldEpisode::read(row)?);
        }
    }
    Ok(episodes)
}

pub(crate) fn transition_span(
    tx: &Transaction<'_>,
    owner: &str,
    world_revision: &str,
    source: &str,
    source_revision: &str,
) -> KnowledgeResult<Option<String>> {
    let episodes = read(
        tx,
        owner,
        "AND sealed_revision_id = ?2 AND source_record_id = ?3 AND source_revision_id = ?4",
        params![owner, world_revision, source, source_revision],
    )?;
    Ok(episodes.into_iter().next().map(|episode| episode.span_id))
}

pub fn by_source(
    tx: &Transaction<'_>,
    loupist_id: &str,
    source_record_id: &str,
) -> KnowledgeResult<Vec<WorldEpisode>> {
    read(
        tx,
        loupist_id,
        "AND source_record_id = ?2 ORDER BY chunk_index, created_at_ms, publication_seq, rowid",
        params![loupist_id, source_record_id],
    )
}

/// A Source attests the fact and its original figure. A user action or a
/// projected ending can change independently of the accepted reading.
fn fact_qualifiers(claim: &super::GraphClaim) -> impl Iterator<Item = &super::Qualifier> {
    claim.qualifiers.iter().filter(|q| {
        !super::is_temporal_qualifier(&q.key) && !super::is_user_correction_qualifier(&q.key)
    })
}

fn same_fact(left: &super::GraphClaim, right: &super::GraphClaim) -> bool {
    left.id == right.id
        && left.proposition == right.proposition
        && left.endpoints == right.endpoints
        && left.relation == right.relation
        && fact_qualifiers(left).eq(fact_qualifiers(right))
}

/// A new binding can rotate an older one out of a full claim. If the older
/// passage was omitted from a bounded episode, keep it in the claim and let
/// an explicit episode receipt carry another support instead. Work only on
/// the at-most-32 old bindings of claims actually crossing the cap.
pub(in crate::knowledge) fn keep_unreceipted_support(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    new_span: &str,
    previous: &super::WorldSnapshotBody,
    claims: &mut [super::GraphClaim],
) -> KnowledgeResult<()> {
    use super::BindingRole;
    use std::collections::BTreeSet;

    let mut candidates = Vec::new();
    let range = |binding: &super::EvidenceBinding| {
        binding
            .passage
            .map(|p| (p.chunk_index, p.char_start, p.char_end))
    };
    let mut spans = BTreeMap::<&str, BTreeMap<_, (bool, bool)>>::new();
    for claim in claims {
        if claim.evidence.len() != 32 || !claim.evidence.iter().any(|b| b.span_id == new_span) {
            continue;
        }
        // Sealed claims are sorted by id.
        let Ok(index) = previous.claims.binary_search_by(|c| c.id.cmp(&claim.id)) else {
            continue;
        };
        let old = &previous.claims[index];
        if !same_fact(old, claim)
            || old.evidence.len() != 32
            || old.evidence.iter().any(|b| b.span_id == new_span)
        {
            continue;
        }
        let mut displaced = old
            .evidence
            .iter()
            .filter(|b| !claim.evidence.iter().any(|now| now.span_id == b.span_id));
        let Some(lost) = displaced.next() else {
            continue;
        };
        if displaced.next().is_some() || lost.role != BindingRole::Supports {
            continue;
        }
        for binding in &old.evidence {
            spans
                .entry(&binding.span_id)
                .or_default()
                .entry((old.id.as_str(), range(binding)))
                .or_default();
        }
        candidates.push((claim, lost));
    }
    if candidates.is_empty() {
        return Ok(());
    }

    // A chunk-qualified binding needs a receipt for that exact range.
    // Older, range-less bindings attest only to the span.
    let mut query = tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx,"SELECT span_id, changes_json, chunk_index, char_start, char_end FROM knowledge_world_episodes
         WHERE loupist_id=?1 AND world_record_id=?2 AND backfilled=0
           AND span_id IN (SELECT value FROM json_each(?3))"),
    )?;
    let mut rows = query.query(params![
        owner,
        world,
        serde_json::to_string(&spans.keys().collect::<Vec<_>>())?
    ])?;
    while let Some(row) = rows.next()? {
        let span: String = row.get(0)?;
        let changes: EpisodeChanges = serde_json::from_str(&row.get::<_, String>(1)?)?;
        let chunk = (row.get(2)?, row.get(3)?, row.get(4)?);
        let incomplete = ["created", "supported"]
            .iter()
            .any(|key| changes.truncated.get(*key).copied().unwrap_or(0) > 0);
        let named: BTreeSet<_> = changes
            .created
            .into_iter()
            .chain(changes.supported)
            .collect();
        if let Some(bindings) = spans.get_mut(span.as_str()) {
            for ((claim_id, passage), (has_receipt, has_omission)) in bindings {
                if passage.is_none_or(|range| range == chunk) {
                    *has_receipt |= named.contains(*claim_id);
                    *has_omission |= incomplete;
                }
            }
        }
    }
    for (claim, lost) in candidates {
        let proof = |binding: &super::EvidenceBinding| {
            spans
                .get(binding.span_id.as_str())
                .and_then(|bindings| bindings.get(&(claim.id.as_str(), range(binding))))
                .copied()
                .unwrap_or_default()
        };
        if proof(lost) != (false, true) {
            continue;
        }
        // The first binding is the earliest witness, and the new passage
        // must reach the episode diff. Preserve the extracting binding too.
        if let Some(slot) = claim
            .evidence
            .iter_mut()
            .skip(1)
            .find(|b| b.role == BindingRole::Supports && b.span_id != new_span && proof(b).0)
        {
            *slot = lost.clone();
        }
    }
    Ok(())
}

/// A saved World reading can still show the passage on the very revision
/// whose episode omitted this claim. Only accept a positive binding of the
/// same assertion in that reading; absence from a partial view says nothing.
pub(crate) fn delivered_support(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    body: &super::WorldSnapshotBody,
    removed: &std::collections::BTreeSet<String>,
) -> KnowledgeResult<BTreeMap<String, Vec<String>>> {
    let hidden = memory_controls::load(tx, owner)?.removed;
    let mut proven = BTreeMap::<String, Vec<String>>::new();
    // A competing publication of this passage could have supplied a carried
    // binding, unless its own chain of live seals places it after the delivery.
    let mut query = tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx,"SELECT d.view_json,d.view_digest,d.revision_digest,e.episode_id,e.sealed_revision_id,
                e.source_record_id,e.span_id,e.chunk_index,e.chunk_count,e.char_start,e.char_end
         FROM knowledge_world_deliveries d JOIN knowledge_world_episodes e
           ON e.loupist_id=d.loupist_id AND e.world_record_id=d.record_id AND e.sealed_revision_id=d.revision_id
         WHERE d.loupist_id=?1 AND d.record_id=?2 AND e.backfilled=0 AND e.projection_at_ms IS NULL
           AND NOT EXISTS (SELECT 1 FROM knowledge_world_episodes other
                WHERE other.loupist_id=e.loupist_id AND other.world_record_id=e.world_record_id
                  AND other.source_record_id=e.source_record_id AND other.span_id=e.span_id
                  AND other.sealed_revision_id != e.sealed_revision_id
                  AND (e.chunk_count=1 OR other.chunk_index IS NULL OR other.chunk_index=e.chunk_index
                       OR other.char_start IS NULL OR
                       (other.char_start < e.char_end AND e.char_start < other.char_end))
                  AND (other.backfilled=1 OR NOT EXISTS (
                       WITH RECURSIVE ancestors(seal) AS (
                           SELECT other.previous_revision_id UNION
                           SELECT p.previous_revision_id FROM knowledge_world_episodes p
                           JOIN ancestors a ON p.sealed_revision_id=a.seal
                           WHERE p.loupist_id=e.loupist_id AND p.world_record_id=e.world_record_id AND p.backfilled=0
                       )
                       SELECT 1 FROM ancestors WHERE seal=e.sealed_revision_id)))
           AND (COALESCE(json_extract(e.changes_json,'$.truncated.created'),0)>0 OR
                COALESCE(json_extract(e.changes_json,'$.truncated.supported'),0)>0)"))?;
    // A missing episode (including one skipped by an old migration) can hide
    // an earlier acceptance. Follow live seals to the claim's creation receipt.
    // A reseal without an episode breaks that proof. Neither rowid nor timestamps
    // order the revisions. UNION also terminates on a malformed cycle.
    let mut created = tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx,"WITH RECURSIVE lineage(seal, previous) AS (
            SELECT sealed_revision_id,previous_revision_id FROM knowledge_world_episodes
            WHERE loupist_id=?1 AND world_record_id=?2 AND sealed_revision_id=?3 AND backfilled=0
            UNION
            SELECT e.sealed_revision_id,e.previous_revision_id FROM knowledge_world_episodes e
            JOIN lineage ON lineage.previous=e.sealed_revision_id
            WHERE e.loupist_id=?1 AND e.world_record_id=?2 AND e.backfilled=0
         )
         SELECT DISTINCT subject_id FROM knowledge_growth_events
         WHERE loupist_id=?1 AND record_id=?2 AND kind='claim_added'
           AND subject_id IN (SELECT value FROM json_each(?4))
           AND CASE WHEN json_valid(publication_json) THEN json_extract(publication_json,'$.revisionId') END
               IN (SELECT seal FROM lineage)"),
    )?;
    let mut rows = query.query(params![owner, world])?;
    while let Some(row) = rows.next()? {
        let source: String = row.get(5)?;
        if removed.contains(&source) || hidden.contains(&source) {
            continue;
        }
        let bytes: String = row.get(0)?;
        if crate::util::sha256(bytes.as_bytes()) != row.get::<_, String>(1)? {
            continue;
        }
        let Ok(view) = super::WorldGraphView::from_delivery(&bytes) else {
            continue;
        };
        if view.record_id != world
            || view.revision_id != row.get::<_, String>(4)?
            || view.revision_digest != row.get::<_, String>(2)?
        {
            continue;
        }
        let episode: String = row.get(3)?;
        let span: String = row.get(6)?;
        let chunk = super::PassageRange {
            chunk_index: row.get(7)?,
            char_start: row.get(9)?,
            char_end: row.get(10)?,
        };
        let single = row.get::<_, u32>(8)? == 1;
        let mut matching = Vec::new();
        for edge in view.edges {
            let claim = edge.claim;
            let Ok(index) = body.claims.binary_search_by(|c| c.id.cmp(&claim.id)) else {
                continue;
            };
            let current = &body.claims[index];
            if body
                .temporal
                .assertions
                .get(&claim.id)
                .is_some_and(|a| a.source_ids.contains(&source))
                && same_fact(&claim, current)
                && claim.evidence.iter().any(|b| {
                    b.span_id == span
                        && matches!(
                            b.role,
                            super::BindingRole::Supports | super::BindingRole::ExtractedFrom
                        )
                        && b.passage.as_ref().map_or(single, |p| p == &chunk)
                })
            {
                matching.push(claim.id);
            }
        }
        if matching.is_empty() {
            continue;
        }
        let ids = created.query_map(
            params![
                owner,
                world,
                view.revision_id,
                serde_json::to_string(&matching)?
            ],
            |r| r.get::<_, String>(0),
        )?;
        for id in ids {
            let episodes = proven.entry(id?).or_default();
            if !episodes.contains(&episode) {
                episodes.push(episode.clone());
            }
        }
    }
    Ok(proven)
}

/// A projection stamps every new claim once, before its episode completes.
/// An already known claim does not retain the tick for that new reading.
struct Reading {
    source: String,
    span: String,
    projection: Option<i64>,
    complete: bool,
    chain_start: usize,
}

#[derive(Default)]
pub(crate) struct ProjectionReadings {
    episodes: Vec<Reading>,
    exact_episodes: BTreeMap<String, usize>,
    creators: BTreeMap<String, usize>,
    assertions: BTreeMap<String, Vec<usize>>,
    truncated: Vec<usize>,
    unique_span: BTreeMap<String, Option<usize>>,
}

impl ProjectionReadings {
    pub(crate) fn load(
        tx: &Transaction<'_>,
        owner: &str,
        world: &str,
        claims: &[super::GraphClaim],
    ) -> KnowledgeResult<Self> {
        let ticks: BTreeMap<_, _> = claims
            .iter()
            .map(|c| (c.id.as_str(), c.recorded_at_ms))
            .collect();
        let mut statement = tx.prepare(
            &crate::knowledge::world_store::read_position::sql(tx,"SELECT source_record_id,span_id,changes_json,sealed_revision_id,projection_at_ms,episode_id,previous_revision_id
             FROM knowledge_world_episodes WHERE loupist_id=?1 AND world_record_id=?2
             AND backfilled=0 ORDER BY rowid"),
        )?;
        let mut rows = statement.query(params![owner, world])?;
        let mut history = Self::default();
        let mut last_seal: Option<String> = None;
        let mut chain_start = 0;
        while let Some(row) = rows.next()? {
            let mut changes: EpisodeChanges = serde_json::from_str(&row.get::<_, String>(2)?)?;
            if changes.truncated.contains_key("created") {
                let mut added=tx.prepare(&crate::knowledge::world_store::read_position::sql(tx,"SELECT subject_id FROM knowledge_growth_events
                    WHERE loupist_id=?1 AND record_id=?2 AND kind='claim_added'
                    AND json_extract(publication_json,'$.revisionId')=?3 AND subject_id IS NOT NULL"))?;
                let ids = added
                    .query_map(params![owner, world, row.get::<_, String>(3)?], |r| {
                        r.get::<_, String>(0)
                    })?;
                changes.created.extend(ids.collect::<Result<Vec<_>, _>>()?);
                changes.created.sort_unstable();
                changes.created.dedup();
            }
            let n = history.episodes.len();
            // A surviving sibling first created by this extraction carries
            // the projection tick. A completion time alone cannot supply it.
            let mut sibling_ticks = changes
                .created
                .iter()
                .filter_map(|id| ticks.get(id.as_str()).copied().flatten());
            let projection = sibling_ticks
                .next()
                .filter(|first| sibling_ticks.all(|next| next == *first));
            for id in &changes.created {
                history.creators.insert(id.clone(), n);
            }
            for id in changes.created.into_iter().chain(changes.supported) {
                history.assertions.entry(id).or_default().push(n);
            }
            if changes.truncated.contains_key("created")
                || changes.truncated.contains_key("supported")
            {
                history.truncated.push(n);
            }
            let tick: Option<i64> = row.get(4)?;
            if tick.is_some() {
                history.exact_episodes.insert(row.get::<_, String>(5)?, n);
            }
            let span: String = row.get(1)?;
            history
                .unique_span
                .entry(span.clone())
                .and_modify(|slot| *slot = None)
                .or_insert(Some(n));
            if row.get::<_, Option<String>>(6)? != last_seal {
                chain_start = n;
            }
            last_seal = row.get(3)?;
            history.episodes.push(Reading {
                chain_start,
                source: row.get(0)?,
                span,
                complete: tick.is_some(),
                projection: tick.or(projection),
            });
        }
        Ok(history)
    }

    pub(crate) fn project(
        &self,
        claim: &super::GraphClaim,
        tx: &Transaction<'_>,
        assertion: Option<&super::AssertionSources>,
        admitted: impl Fn(&str, &str) -> bool,
    ) -> KnowledgeResult<Option<Option<i64>>> {
        let creator = self.creators.get(&claim.id).copied();
        let visible = |i: usize| {
            let ep = &self.episodes[i];
            admitted(&ep.source, &ep.span)
                && assertion.is_none_or(|s| s.source_ids.contains(&ep.source))
        };
        if creator.is_some_and(|i| visible(i) && !self.episodes[i].complete) {
            return Ok(Some(claim.recorded_at_ms));
        }
        let mut exact = Vec::new();
        if !self.exact_episodes.is_empty() {
            let mut facts = tx.prepare_cached(
                "SELECT episode_id FROM knowledge_world_reading_facts WHERE fact IN (?1,?2)",
            )?;
            let origin_visible =
                world_figures::figure_origin(claim).is_some_and(|b| admitted("", &b.span_id));
            let (key, plain) = matching_keys(claim, assertion, origin_visible)?;
            let mut matches = facts.query(params![key, plain])?;
            while let Some(row) = matches.next()? {
                if let Some(i) = self.exact_episodes.get(&row.get::<_, String>(0)?) {
                    exact.push(*i);
                }
            }
        }
        if let Some(i) = creator.filter(|i| visible(*i) && exact.contains(i)) {
            return Ok(Some(self.episodes[i].projection));
        }
        if creator.is_none()
            && exact.is_empty()
            && claim.evidence.iter().all(|b| admitted("", &b.span_id))
        {
            return Ok(Some(claim.recorded_at_ms));
        }
        // A displayed positive binding identifies the sole reading of its span
        // on an unbroken chain from creation, even when its change ID was cut.
        let bound = claim
            .evidence
            .iter()
            .filter(|b| {
                matches!(
                    b.role,
                    super::BindingRole::Supports | super::BindingRole::ExtractedFrom
                )
            })
            .filter_map(|b| self.unique_span.get(&b.span_id).copied().flatten())
            .filter(|i| {
                !self.episodes[*i].complete
                    && self.truncated.binary_search(i).is_ok()
                    && creator.is_some_and(|c| self.episodes[*i].chain_start <= c)
            });
        let matching = self
            .assertions
            .get(&claim.id)
            .into_iter()
            .flatten()
            .copied()
            .filter(|i| !self.episodes[*i].complete)
            .chain(bound)
            .chain(exact)
            .filter(|i| *i >= creator.unwrap_or(0) && visible(*i));
        let Some(earliest) = matching.min() else {
            return Ok(creator.map(|_| None));
        };
        // An earlier bounded receipt might contain this assertion. Do not
        // promote a later reading to its first projection in that case.
        if self
            .truncated
            .iter()
            .copied()
            .take_while(|i| *i < earliest)
            .any(|i| !self.episodes[i].complete && i >= creator.unwrap_or(0) && visible(i))
        {
            return Ok(Some(None));
        }
        Ok(Some(self.episodes[earliest].projection))
    }
}

/// A retained passage known to support a claim, including passages outside
/// the display cap. The Source set on the assertion is authoritative. A
/// bounded episode list can identify a passage, but its omissions cannot
/// disprove the Source's support.
pub(crate) struct SupportingPassage {
    pub source: String,
    pub span: String,
    pub publication: Option<TimePoint>,
    pub received: i64,
    pub user: bool,
    pub attribution: String,
    pub recorded: Option<i64>,
    pub possible_only: bool,
    pub passage: Option<super::PassageRange>,
}

pub(crate) fn assertion_passages(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_id: &str,
    (claim, assertion): (&super::GraphClaim, &super::AssertionSources),
    sources: &std::collections::BTreeSet<String>,
    delivered: &[String],
    origin_visible: bool,
) -> KnowledgeResult<Vec<SupportingPassage>> {
    let mut query = tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx,"WITH eligible AS (
             SELECT source_record_id, span_id, created_at_ms, reference_basis, publication_json, projection_at_ms,
                    CASE WHEN projection_at_ms IS NOT NULL THEN EXISTS
                        (SELECT 1 FROM knowledge_world_reading_facts f
                         WHERE f.fact IN (?7,?9) AND f.episode_id=knowledge_world_episodes.episode_id)
                    ELSE (episode_id IN (SELECT value FROM json_each(?6)) OR
                     ?3 IN (SELECT value FROM json_each(changes_json,'$.created')) OR
                     ?3 IN (SELECT value FROM json_each(changes_json,'$.supported'))) END AS named,
                    projection_at_ms IS NULL AND (COALESCE(json_extract(changes_json,'$.truncated.created'),0)>0 OR
                     COALESCE(json_extract(changes_json,'$.truncated.supported'),0)>0) AS incomplete
             FROM knowledge_world_episodes WHERE loupist_id=?1 AND world_record_id=?2 AND backfilled=0
               AND source_record_id IN (SELECT value FROM json_each(?4))
         ), candidates AS (
             SELECT * FROM eligible WHERE named OR (incomplete AND (
                 span_id IN (SELECT value FROM json_each(?8)) OR
                 json_array_length(?5)=0 OR reference_basis IS NOT 'published'
                 OR json_extract(publication_json,'$.value') IS NULL OR EXISTS (
                     SELECT 1 FROM json_each(?5) d WHERE substr(d.value ->> 'value',1,10)
                         = substr(eligible.publication_json ->> 'value',1,10))))
         ), passages AS (
             SELECT source_record_id AS record_id, span_id, MIN(created_at_ms) AS recorded, 1 AS proved
             FROM candidates WHERE named GROUP BY source_record_id,span_id
             UNION ALL
             SELECT source_record_id, MIN(span_id),
                    CASE WHEN COUNT(DISTINCT created_at_ms)=1 THEN MIN(created_at_ms) END,1
             FROM candidates GROUP BY source_record_id HAVING COUNT(DISTINCT span_id)=1
             UNION ALL
             SELECT record_id, MIN(span_id), NULL,1 FROM knowledge_source_spans
             WHERE record_id IN (SELECT value FROM json_each(?4))
             AND (NOT EXISTS (SELECT 1 FROM eligible WHERE source_record_id=record_id)
                  OR EXISTS (SELECT 1 FROM eligible WHERE source_record_id=record_id AND projection_at_ms IS NULL))
             GROUP BY record_id HAVING COUNT(*)=1
             UNION ALL
             SELECT source_record_id,span_id,MAX(created_at_ms),0 FROM candidates WHERE incomplete
             GROUP BY source_record_id,span_id
         )
         SELECT p.record_id,p.span_id,capture.value -> 'publicationTime',capture.value ->> 'receivedAtMs',
                (capture.value ->> 'authorship')='user',
                c.provider_identity,CASE WHEN MAX(p.proved)=1 THEN MIN(p.recorded) FILTER (WHERE p.proved=1)
                                         ELSE MAX(p.recorded) END,MAX(p.proved),
                (SELECT json_array(e.chunk_index,e.char_start,e.char_end)
                 FROM knowledge_world_episodes e JOIN knowledge_world_reading_facts f USING(episode_id)
                 WHERE f.fact IN (?7,?9) AND e.loupist_id=?1 AND e.world_record_id=?2
                   AND e.source_record_id=p.record_id AND e.span_id=p.span_id ORDER BY e.rowid LIMIT 1)
         FROM passages p JOIN knowledge_records r ON r.record_id=p.record_id AND r.owner_loupist_id=?1
         JOIN knowledge_source_spans s ON s.record_id=p.record_id AND s.span_id=p.span_id
         JOIN knowledge_source_captures c ON c.record_id=s.record_id AND c.capture_id=s.capture_id
         JOIN knowledge_record_heads h ON h.record_id=r.record_id
         JOIN knowledge_record_revisions v ON v.revision_id=h.revision_id
         JOIN json_each(v.payload_json,'$.source.captures') capture
           ON capture.value ->> 'captureId'=s.capture_id
         GROUP BY p.record_id,p.span_id ORDER BY MIN(p.recorded),p.span_id"))?;
    let (key, plain) = matching_keys(claim, Some(assertion), origin_visible)?;
    let mut rows = query.query(params![
        loupist_id,
        world_id,
        claim.id,
        serde_json::to_string(sources)?,
        serde_json::to_string(&assertion.days)?,
        serde_json::to_string(delivered)?,
        key,
        serde_json::to_string(
            &assertion
                .uncertain
                .values()
                .flatten()
                .map(|w| &w.span)
                .collect::<Vec<_>>()
        )?,
        plain
    ])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let publication: Option<String> = row.get(2)?;
        result.push(SupportingPassage {
            source: row.get(0)?,
            span: row.get(1)?,
            publication: publication
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?,
            received: row.get(3)?,
            user: row.get(4)?,
            attribution: row.get(5)?,
            recorded: row.get(6)?,
            possible_only: !row.get::<_, bool>(7)?,
            passage: row
                .get::<_, Option<String>>(8)?
                .map(|raw| {
                    let [chunk_index, char_start, char_end]: [u32; 3] = serde_json::from_str(&raw)?;
                    Ok::<_, serde_json::Error>(super::PassageRange {
                        chunk_index,
                        char_start,
                        char_end,
                    })
                })
                .transpose()?,
        });
    }
    Ok(result)
}

/// When each Source span has one live legacy reading, a fact that no change
/// list names needs at least one omitted slot. If all slots are accounted for
/// in this way, each such fact used exactly one. A positive binding then
/// rules out the other spans for that fact.
pub(crate) fn single_omissions(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    source: &str,
    body: &super::WorldSnapshotBody,
) -> KnowledgeResult<std::collections::BTreeSet<String>> {
    use std::collections::BTreeSet;
    let mut stmt = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(tx,"SELECT s.span_id,e.changes_json,e.backfilled,e.projection_at_ms
        FROM knowledge_source_spans s LEFT JOIN knowledge_world_episodes e
        ON e.source_record_id=s.record_id AND e.span_id=s.span_id AND e.loupist_id=?1 AND e.world_record_id=?2
        WHERE s.record_id=?3"))?;
    let mut rows = stmt.query(params![owner, world, source])?;
    let mut seen = BTreeSet::new();
    let mut named = BTreeSet::new();
    let mut slots = 0;
    while let Some(row) = rows.next()? {
        if row.get::<_, Option<bool>>(2)? != Some(false)
            || row.get::<_, Option<i64>>(3)?.is_some()
            || !seen.insert(row.get::<_, String>(0)?)
        {
            return Ok(BTreeSet::new());
        }
        let changes: EpisodeChanges = serde_json::from_str(&row.get::<_, String>(1)?)?;
        slots += changes
            .truncated
            .get("created")
            .copied()
            .unwrap_or_default()
            + changes
                .truncated
                .get("supported")
                .copied()
                .unwrap_or_default();
        named.extend(changes.created);
        named.extend(changes.supported);
    }
    let omitted: BTreeSet<_> = body
        .temporal
        .assertions
        .iter()
        .filter(|(id, s)| s.source_ids.contains(source) && !named.contains(*id))
        .map(|(id, _)| id.clone())
        .collect();
    Ok(if omitted.len() == slots {
        omitted
    } else {
        BTreeSet::new()
    })
}

/// A stored assertion day may be certain even though two bounded receipts
/// leave its exact passage undecidable. It survives only if every possible
/// reading for that day survives with its published time still intact.
pub(crate) fn surviving_days(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    assertion: &super::AssertionSources,
    removed: &std::collections::BTreeSet<String>,
) -> KnowledgeResult<Vec<(TimePoint, Option<i64>)>> {
    use super::day_key;
    let mut query = tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx,"SELECT s.record_id, e.reference_basis, e.publication_json,
            c.value -> 'publicationTime', e.created_at_ms
        FROM knowledge_source_spans s JOIN knowledge_records r ON r.record_id=s.record_id
        LEFT JOIN knowledge_record_heads h ON h.record_id=s.record_id
            AND s.record_id NOT IN (SELECT value FROM json_each(?4))
        LEFT JOIN knowledge_record_revisions v ON v.revision_id=h.revision_id
        LEFT JOIN json_each(v.payload_json,'$.source.captures') c ON c.value ->> 'captureId'=s.capture_id
        LEFT JOIN knowledge_world_episodes e ON e.loupist_id=?1 AND e.world_record_id=?2
            AND e.span_id=s.span_id AND e.backfilled=0
        WHERE r.owner_loupist_id=?1 AND s.record_id IN (SELECT value FROM json_each(?3))"),
    )?;
    let mut rows = query.query(params![
        owner,
        world,
        serde_json::to_string(&assertion.source_ids)?,
        serde_json::to_string(removed)?,
    ])?;
    let mut candidates = Vec::new();
    let mut found = std::collections::BTreeSet::new();
    while let Some(row) = rows.next()? {
        let source: String = row.get(0)?;
        found.insert(source.clone());
        if row.get::<_, Option<String>>(1)?.as_deref() == Some("received") {
            continue;
        }
        let time = |i| -> KnowledgeResult<Option<TimePoint>> {
            Ok(row
                .get::<_, Option<String>>(i)?
                .and_then(|s| serde_json::from_str::<Option<TimePoint>>(&s).transpose())
                .transpose()?)
        };
        candidates.push((source, time(2)?, time(3)?, row.get::<_, Option<i64>>(4)?));
    }
    if found != assertion.source_ids {
        return Ok(Vec::new());
    }
    let mut days = Vec::new();
    for day in &assertion.days {
        let mut latest = None;
        let mut certain = false;
        for (source, original, current, read) in &candidates {
            // A legacy capture without a dated receipt could have supplied
            // any stored day. It cannot corroborate its date after correction.
            if original
                .as_ref()
                .and_then(day_key)
                .is_some_and(|d| Some(d) != day_key(day))
            {
                continue;
            }
            if removed.contains(source) || original.is_none() || current != original {
                certain = false;
                break;
            }
            certain = true;
            latest = latest.max(*read);
        }
        if certain {
            days.push((day.clone(), latest));
        }
    }
    Ok(days)
}

/// Complete episodes that accepted this exact current fact. The value
/// identifies its own creation seal, independently of the bounded display.
pub(crate) fn claim_readings(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    body: &super::WorldSnapshotBody,
    id: &str,
) -> KnowledgeResult<BTreeMap<String, bool>> {
    let Ok(index) = body.claims.binary_search_by(|c| c.id.as_str().cmp(id)) else {
        return Ok(BTreeMap::new());
    };
    let Some(assertion) = body.temporal.assertions.get(id) else {
        return Ok(BTreeMap::new());
    };
    let (key, plain) = matching_keys(&body.claims[index], Some(assertion), true)?;
    let mut q=tx.prepare(
        &crate::knowledge::world_store::read_position::sql(tx,"SELECT e.episode_id,EXISTS(SELECT 1 FROM knowledge_growth_events g
           WHERE g.loupist_id=?1 AND g.record_id=?2 AND g.kind='claim_added' AND g.subject_id=?3
             AND g.publication_json ->> 'revisionId'=e.sealed_revision_id)
         FROM knowledge_world_reading_facts f JOIN knowledge_world_episodes e USING(episode_id)
         WHERE f.fact IN (?4,?7) AND e.loupist_id=?1 AND e.world_record_id=?2 AND e.projection_at_ms IS NOT NULL
           AND e.source_record_id IN (SELECT value FROM json_each(?5))
           AND e.source_record_id NOT IN (SELECT value FROM json_each(?6))"))?;
    let removed = memory_controls::load(tx, owner)?.removed;
    let records = q.query_map(
        params![
            owner,
            world,
            id,
            key,
            serde_json::to_string(&assertion.source_ids)?,
            serde_json::to_string(&removed)?,
            plain
        ],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(records.collect::<Result<_, _>>()?)
}

#[cfg(test)]
pub fn for_claim(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_id: &str,
) -> KnowledgeResult<Vec<WorldEpisode>> {
    for_claim_with_readings(tx, loupist_id, claim_id, &BTreeMap::new())
}

pub(crate) fn for_claim_with_readings(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_id: &str,
    accepted: &BTreeMap<String, bool>,
) -> KnowledgeResult<Vec<WorldEpisode>> {
    read(
        tx,
        loupist_id,
        "AND (
           episode_id IN (SELECT key FROM json_each(?3)) OR
           ?2 IN (SELECT value FROM json_each(changes_json, '$.created'))
           OR ?2 IN (SELECT value FROM json_each(changes_json, '$.supported'))
           OR ?2 IN (SELECT value FROM json_each(changes_json, '$.reopened'))
           OR EXISTS (SELECT 1 FROM json_each(changes_json, '$.ended')
                      WHERE ?2 IN (value ->> 'claim', value ->> 'by'))
           OR EXISTS (SELECT 1 FROM json_each(changes_json, '$.conflicts')
                      WHERE ?2 IN (value ->> 'claim', value ->> 'with'))
           OR EXISTS (
             SELECT 1 FROM json_each(changes_json, '$.reopened') AS reopened
             WHERE reopened.value IN (
               SELECT ended.value ->> 'claim'
               FROM knowledge_world_episodes AS prior,
                    json_each(prior.changes_json, '$.ended') AS ended
               WHERE prior.loupist_id = knowledge_world_episodes.loupist_id
                 AND ended.value ->> 'by' = ?2
             )
           )
         ) ORDER BY created_at_ms, publication_seq, rowid",
        params![loupist_id, claim_id, serde_json::to_string(accepted)?],
    )
}

/// Outbox creation time on a backfill shell is not publication time.
pub fn since(
    tx: &Transaction<'_>,
    loupist_id: &str,
    after_ms: i64,
) -> KnowledgeResult<Vec<WorldEpisode>> {
    read(
        tx,
        loupist_id,
        "AND backfilled = 0 AND created_at_ms > ?2 ORDER BY created_at_ms, publication_seq, rowid",
        params![loupist_id, after_ms],
    )
}

/// One World's recorded episodes inside a time window. Callers must not scan
/// the whole history to build one page.
pub fn recorded_window(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world_id: &str,
    after_ms: i64,
    until_ms: i64,
) -> KnowledgeResult<Vec<WorldEpisode>> {
    read(
        tx,
        loupist_id,
        "AND world_record_id = ?2 AND backfilled = 0 AND created_at_ms > ?3 AND created_at_ms <= ?4
         ORDER BY created_at_ms, publication_seq, rowid",
        params![loupist_id, world_id, after_ms, until_ms],
    )
}
