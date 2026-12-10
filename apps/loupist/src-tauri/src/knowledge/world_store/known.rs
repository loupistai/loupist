//! Read the evidence and claim rows needed by a cutoff projection.
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionState, MAIN_DB};
use serde::de::DeserializeOwned;

use crate::commands::knowledge::as_of::{self, Cutoff, WorldKnown};
use crate::knowledge::authority::require_record;
use crate::knowledge::model::{
    validate_knowledge_id, AssertionSources, Authorship, ClaimStatus, EvidenceRevision, GraphClaim,
    RecordKind, TimePoint, WorldSnapshotBody,
};
use crate::knowledge::{KnowledgeError, KnowledgeResult, KnowledgeWrite, MAX_WORLD_DEPENDENCIES};

use super::{from_json, RevisionRef, Tier};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SpanFacts {
    pub source_record: String,
    pub publication: Option<TimePoint>,
    pub authorship: Authorship,
    pub received_at_ms: i64,
}

impl SpanFacts {
    pub(crate) fn known_by(&self, cutoff: Option<Cutoff>) -> bool {
        cutoff.is_none_or(|cutoff| {
            capture_known(
                self.publication.as_ref(),
                self.authorship,
                self.received_at_ms,
                cutoff,
            )
        })
    }
}

pub(crate) fn capture_known(
    publication: Option<&TimePoint>,
    authorship: Authorship,
    received_at_ms: i64,
    cutoff: Cutoff,
) -> bool {
    match publication.filter(|time| time.value.is_some()) {
        Some(time) => cutoff.published(Some(time)),
        None => authorship == Authorship::User && cutoff.recorded(received_at_ms),
    }
}

pub(in crate::knowledge) struct ResolvedSpan {
    pub(in crate::knowledge) revision_id: String,
    pub(in crate::knowledge) source_id: String,
    pub(in crate::knowledge) facts: SpanFacts,
    capture_id: String,
}

const SOURCE_SPANS: &str =
    "SELECT s.span_id, c.source_id, c.publication_time_json, c.authorship, c.received_at_ms, c.capture_id
     FROM knowledge_source_spans s
     JOIN knowledge_source_captures c ON c.record_id = s.record_id AND c.capture_id = s.capture_id
     WHERE s.record_id = ?1";

fn span_facts(record: &str, row: &rusqlite::Row<'_>, offset: usize) -> KnowledgeResult<SpanFacts> {
    let publication: Option<String> = row.get(offset)?;
    Ok(SpanFacts {
        source_record: record.into(),
        publication: publication.as_deref().map(from_json).transpose()?,
        authorship: Authorship::parse(&row.get::<_, String>(offset + 1)?)?,
        received_at_ms: row.get(offset + 2)?,
    })
}

/// Walk the sealed dependency graph, retaining the same owner and removal
/// checks as navigation. Source spans are immutable within a retained catalog.
pub(in crate::knowledge) fn resolve_spans(
    tx: &Transaction<'_>,
    owner: &str,
    mut pending: Vec<EvidenceRevision>,
    wanted: &BTreeSet<&str>,
    removed: &BTreeSet<String>,
) -> KnowledgeResult<BTreeMap<String, ResolvedSpan>> {
    let mut visited = BTreeSet::new();
    let mut result = BTreeMap::new();
    let mut spans = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(
        tx,
        SOURCE_SPANS,
    ))?;
    while let Some(dependency) = pending.pop() {
        let record = dependency.record_id;
        if removed.contains(&record)
            || !visited.insert((record.clone(), dependency.revision_digest.clone()))
        {
            continue;
        }
        if visited.len() > MAX_WORLD_DEPENDENCIES {
            return Err(KnowledgeError::Invalid(
                "World dependency closure is too large",
            ));
        }
        let owned = require_record(tx, owner, &record)?;
        match owned.kind {
            RecordKind::Source => {
                let revision_id = owned.head_revision_id.ok_or(KnowledgeError::NotFound)?;
                let mut rows = spans.query([&record])?;
                while let Some(row) = rows.next()? {
                    let span: String = row.get(0)?;
                    if wanted.contains(span.as_str()) && !result.contains_key(&span) {
                        result.insert(
                            span,
                            ResolvedSpan {
                                source_id: row.get(1)?,
                                revision_id: revision_id.clone(),
                                facts: span_facts(&record, row, 2)?,
                                capture_id: row.get(5)?,
                            },
                        );
                    }
                }
            }
            RecordKind::World => {
                // Composed Worlds pin a digest, even when their head changes.
                let (revision, json) = tx
                    .query_row(
                        "SELECT revision_id, dependency_json FROM knowledge_record_revisions
                     WHERE record_id = ?1 AND revision_digest = ?2
                     ORDER BY created_at_ms, revision_id LIMIT 1",
                        params![record, dependency.revision_digest],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                    )
                    .optional()?
                    .ok_or(KnowledgeError::NotFound)?;
                if owned.head_revision_id.as_deref() == Some(&revision) {
                    pending.extend(dependencies(tx, &record)?);
                } else {
                    pending.extend(from_json::<Vec<EvidenceRevision>>(&json)?);
                }
            }
            RecordKind::Lens => {
                return Err(KnowledgeError::Invalid(
                    "World dependency target is invalid",
                ));
            }
        }
    }
    Ok(result)
}

pub(in crate::knowledge) fn dependencies(
    tx: &Connection,
    world: &str,
) -> KnowledgeResult<Vec<EvidenceRevision>> {
    if super::mirrored(tx, world)? {
        return super::assemble::table_dependencies(tx, world);
    }
    super::dependencies(tx, world)
}

/// A paste correction changes the published date in the Source revision
/// while retaining the immutable acquisition date and span. Read just the
/// date fields of these catalogs until the Source store mirrors corrections.
fn paste_dates(
    tx: &Connection,
    record: &str,
    revision: &str,
) -> KnowledgeResult<BTreeMap<String, Option<TimePoint>>> {
    let mut stmt = tx.prepare_cached(
        "SELECT capture.value ->> 'captureId', capture.value -> 'publicationTime'
         FROM knowledge_sources source
         JOIN knowledge_record_revisions revision ON revision.record_id = source.record_id
         CROSS JOIN json_each(revision.payload_json, '$.source.captures') capture
         WHERE source.record_id = ?1 AND source.source_class = 'user_provided'
           AND revision.revision_id = ?2",
    )?;
    let mut rows = stmt.query(params![record, revision])?;
    let mut dates = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let publication: Option<String> = row.get(1)?;
        let publication = publication.as_deref().map(from_json).transpose()?.flatten();
        dates.insert(row.get(0)?, publication);
    }
    Ok(dates)
}

/// Capture visibility for the current Source catalog, used by status and
/// episode projections as well as direct Source admission.
pub(crate) fn source_known(
    tx: &Connection,
    record: &str,
    revision: &str,
    span: Option<&str>,
    cutoff: Cutoff,
) -> KnowledgeResult<bool> {
    let mut captures = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(
        tx,
        "SELECT c.capture_id, c.publication_time_json, c.authorship, c.received_at_ms
         FROM knowledge_source_captures c WHERE c.record_id = ?1
         AND (?2 IS NULL OR c.capture_id = (
             SELECT s.capture_id FROM knowledge_source_spans s
             WHERE s.record_id = ?1 AND s.span_id = ?2
         ))",
    ))?;
    let dates = paste_dates(tx, record, revision)?;
    let mut rows = captures.query(params![record, span])?;
    while let Some(row) = rows.next()? {
        let mut facts = span_facts(record, row, 1)?;
        if !dates.is_empty() {
            let capture_id: String = row.get(0)?;
            if let Some(publication) = dates.get(&capture_id) {
                facts.publication.clone_from(publication);
            }
        }
        if facts.known_by(Some(cutoff)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Read only revision metadata before checking the memo or loading rows.
pub(in crate::knowledge) fn revision_ref(
    tx: &Transaction<'_>,
    id: &str,
) -> KnowledgeResult<(String, RevisionRef)> {
    validate_knowledge_id(id, "rev")?;
    tx.query_row(
        "SELECT record_id, revision_digest, created_at_ms FROM knowledge_record_revisions
             WHERE revision_id = ?1 UNION ALL SELECT world_record_id,revision_digest,at_ms FROM knowledge_world_revisions WHERE revision_id=?1 LIMIT 1",
        [id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                RevisionRef {
                    revision_id: id.into(),
                    revision_digest: row.get(1)?,
                    at_ms: row.get(2)?,
                },
            ))
        },
    )
    .optional()?
    .ok_or(KnowledgeError::NotFound)
}

pub(crate) fn world_revision(
    tx: &Transaction<'_>,
    owner: &str,
    id: &str,
) -> KnowledgeResult<(String, RevisionRef)> {
    let (record, revision) = revision_ref(tx, id)?;
    let owned = require_record(tx, owner, &record)?;
    if owned.kind != RecordKind::World {
        return Err(KnowledgeError::Invalid("record is not World"));
    }
    super::WorldPin::revision(tx, owner, &record, id)?;
    Ok((record, revision))
}

pub(crate) struct KnownInput {
    pub world_record_id: String,
    pub body: WorldSnapshotBody,
    pub all_claims: BTreeSet<String>,
    pub evidence_spans: BTreeMap<String, Vec<String>>,
    pub spans: BTreeMap<String, SpanFacts>,
    pub first_read: BTreeMap<String, i64>,
    pub projection: as_of::ProjectionFacts,
}

const EVIDENCE: &str = "SELECT claim_id, span_id FROM knowledge_world_claim_evidence
     WHERE world_record_id = ?1 ORDER BY claim_id, span_id";
const CLAIM_IDS: &str =
    "SELECT claim_id FROM knowledge_world_claims WHERE world_record_id = ?1 ORDER BY claim_id";
const CLAIM_BODY: &str = "SELECT body_json, assertion_json FROM knowledge_world_claims
     WHERE world_record_id = ?1 AND claim_id = ?2";

const ASSERTIONS: &str = "SELECT claim_id, assertion_json FROM knowledge_world_claims
     WHERE world_record_id = ?1 AND assertion_json IS NOT NULL ORDER BY claim_id";
const EPISODE_GENERATION: &str = "SELECT rowid, episode_id
     FROM knowledge_world_episodes INDEXED BY knowledge_world_episodes_by_time
     WHERE loupist_id=?1 AND world_record_id=?2 ORDER BY created_at_ms, rowid";
const READING_SPANS: &str = "SELECT span_id, projection_at_ms IS NOT NULL
     FROM knowledge_world_episodes INDEXED BY knowledge_world_episodes_by_time
     WHERE loupist_id = ?1 AND world_record_id = ?2";
const AT_BINDING_LIMIT: &str = "SELECT json_array_length(body_json, '$.evidence') >= 32
     FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = ?2";
const PROOF_FIELDS: &str = "SELECT relation, body_json ->> '$.proposition',
     body_json -> '$.endpoints', body_json -> '$.qualifiers', body_json -> '$.evidence'
     FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = ?2";
const NODES: &str = "SELECT body_json FROM knowledge_world_nodes
     WHERE world_record_id = ?1 ORDER BY node_id";
const ANNOTATIONS: &str = "SELECT body_json FROM knowledge_world_annotations
     WHERE world_record_id = ?1 ORDER BY topic_id";
const LINKS: &str = "SELECT body_json FROM knowledge_world_links
     WHERE world_record_id = ?1 ORDER BY ordinal";
const CLAIM_TICKS: &str = "SELECT claim_id, recorded_at_ms FROM knowledge_world_claims
     WHERE world_record_id = ?1 AND recorded_at_ms IS NOT NULL";
const LEGACY_CLOCKS: &str = "SELECT EXISTS (SELECT 1
     FROM knowledge_world_episodes INDEXED BY knowledge_world_episodes_by_time
     WHERE loupist_id=?1 AND world_record_id=?2 AND backfilled=0 AND projection_at_ms IS NULL)";

/// Multiple chunks of a span can accept different claims. Read the owner's
/// episode range once, then reuse its repeated spans for both stores.
pub(crate) fn repeated_episode_spans(
    tx: &Connection,
    owner: &str,
    world: &str,
) -> KnowledgeResult<BTreeSet<String>> {
    let mut stmt = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(
        tx,
        READING_SPANS,
    ))?;
    let mut rows = stmt.query(params![owner, world])?;
    let mut counts = BTreeMap::<String, (usize, bool)>::new();
    while let Some(row) = rows.next()? {
        let (count, projected) = counts.entry(row.get(0)?).or_default();
        *count += 1;
        *projected |= row.get::<_, bool>(1)?;
    }
    Ok(counts
        .into_iter()
        .filter(|(_, (count, projected))| *count > 1 && *projected)
        .map(|(span, _)| span)
        .collect())
}

fn bodies<T: DeserializeOwned>(tx: &Connection, world: &str, sql: &str) -> KnowledgeResult<Vec<T>> {
    let mut stmt = tx.prepare_cached(sql)?;
    let rows = stmt.query_map([world], |row| row.get::<_, String>(0))?;
    rows.map(|row| from_json(&row?)).collect()
}

const LOAD_CLAIMS_CHUNK: usize = 400;

fn use_tables(tx: &Connection, world: &str) -> KnowledgeResult<bool> {
    if crate::knowledge::world::reads::test_switch::snapshot_forced(world) {
        return Ok(false);
    }
    if matches!(super::store(tx, world)?, super::Store::Tables) {
        return Ok(true);
    }
    // Inside an uncommitted write transaction on a snapshot-backed World,
    // `snapshot_json` may carry uncommitted edits ahead of the table mirror.
    if tx.transaction_state(Some(MAIN_DB))? == TransactionState::Write {
        return Ok(false);
    }
    super::mirrored(tx, world)
}

fn load_claims(
    tx: &Connection,
    world: &str,
    ids: &BTreeSet<String>,
    body: &mut WorldSnapshotBody,
) -> KnowledgeResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    if ids.len() == 1 {
        let mut stmt = tx.prepare_cached(CLAIM_BODY)?;
        for id in ids {
            let (claim, assertion) = stmt.query_row(params![world, id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?;
            body.claims.push(from_json(&claim)?);
            if let Some(assertion) = assertion {
                body.temporal
                    .assertions
                    .insert(id.clone(), from_json(&assertion)?);
            }
        }
        return Ok(());
    }
    let ordered: Vec<&str> = ids.iter().map(String::as_str).collect();
    for chunk in ordered.chunks(LOAD_CLAIMS_CHUNK) {
        let placeholders = (2..2 + chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT claim_id, body_json, assertion_json FROM knowledge_world_claims
             WHERE world_record_id = ?1 AND claim_id IN ({placeholders})
             ORDER BY claim_id"
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut p: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        p.push(&world);
        for id in chunk {
            p.push(id);
        }
        let rows = stmt.query_map(rusqlite::params_from_iter(p), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in rows {
            let (id, claim, assertion) = row?;
            body.claims.push(from_json(&claim)?);
            if let Some(assertion) = assertion {
                body.temporal.assertions.insert(id, from_json(&assertion)?);
            }
        }
    }
    Ok(())
}

/// Legacy reading receipts can recover their clock from a sibling claim.
pub(crate) fn clock_claims(
    tx: &Connection,
    world: &str,
    owner: &str,
    claims: &[crate::knowledge::GraphClaim],
) -> KnowledgeResult<Vec<crate::knowledge::GraphClaim>> {
    let mut clocks = claims.to_vec();
    if !use_tables(tx, world)? {
        return Ok(clocks);
    }
    let Some(template) = claims.first() else {
        return Ok(clocks);
    };
    let has_legacy: bool = tx
        .prepare_cached(&crate::knowledge::world_store::read_position::sql(
            tx,
            LEGACY_CLOCKS,
        ))?
        .query_row(params![owner, world], |row| row.get(0))?;
    if !has_legacy {
        return Ok(clocks);
    }
    let mut stmt = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(
        tx,
        CLAIM_TICKS,
    ))?;
    let loaded: BTreeSet<_> = claims.iter().map(|c| c.id.as_str()).collect();
    for row in stmt.query_map([world], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)))? {
        let (id, recorded_at_ms) = row?;
        if !loaded.contains(id.as_str()) {
            // ProjectionReadings only consumes id and recorded_at_ms.
            clocks.push(crate::knowledge::GraphClaim {
                id,
                recorded_at_ms,
                ..template.clone()
            });
        }
    }
    Ok(clocks)
}

fn empty_body() -> WorldSnapshotBody {
    WorldSnapshotBody {
        nodes: Vec::new(),
        claims: Vec::new(),
        annotations: Vec::new(),
        relation_vocabulary: Vec::new(),
        temporal: Default::default(),
    }
}

const BODY_CITES_SPAN: &str = "SELECT EXISTS(
            SELECT 1 FROM knowledge_world_claim_evidence e INDEXED BY knowledge_world_claim_evidence_by_span
            JOIN knowledge_world_claims c USING (world_record_id, claim_id)
            WHERE e.world_record_id = ?1 AND e.span_id = ?2
              AND EXISTS (SELECT 1 FROM json_each(c.body_json, '$.evidence')
                          WHERE value ->> 'spanId' = ?2)
        ) OR EXISTS (
            SELECT 1 FROM knowledge_world_witnesses w INDEXED BY knowledge_world_witnesses_by_span
            WHERE w.world_record_id = ?1 AND w.span_id = ?2 AND CASE w.owner_kind
                WHEN 'claim_end' THEN EXISTS (
                    SELECT 1 FROM knowledge_world_claims c, json_each(c.body_json, '$.qualifiers') q
                    WHERE c.world_record_id = ?1 AND c.claim_id = w.owner_id
                      AND q.value ->> 'key' IN ('superseded_by_span', 'reopened_by_span')
                      AND q.value ->> 'value' = ?2
                )
                WHEN 'assertion' THEN EXISTS (
                    SELECT 1 FROM knowledge_world_claims c
                    WHERE c.world_record_id = ?1 AND c.claim_id = w.owner_id
                      AND ?2 IN (c.assertion_json ->> '$.witness.span',
                                 c.assertion_json ->> '$.stated.witness.span',
                                 c.assertion_json ->> '$.reopened.bySpan')
                )
                WHEN 'link' THEN EXISTS (
                    SELECT 1 FROM knowledge_world_links l
                    WHERE l.world_record_id = ?1 AND l.ordinal = CAST(w.owner_id AS INTEGER)
                      AND (?2 IN (l.body_json ->> '$.selectedBy.span',
                                  l.body_json ->> '$.sameAssertionBy.span')
                           OR EXISTS (SELECT 1 FROM json_each(l.body_json, '$.reaffirmedBy')
                                      WHERE value ->> 'span' = ?2))
                )
                WHEN 'annotation' THEN EXISTS (
                    SELECT 1 FROM knowledge_world_annotations a,
                        json_each(a.body_json, '$.sourceSpanIds') s
                    WHERE a.world_record_id = ?1 AND a.topic_id = w.owner_id AND s.value = ?2
                )
            END
        )";

/// On the snapshot store, corroborate each indexed citation against its
/// mirrored object. Navigation on the table store uses the citation tables.
pub(in crate::knowledge) fn body_cites_span(
    tx: &Connection,
    world: &str,
    span: &str,
) -> KnowledgeResult<bool> {
    Ok(tx
        .prepare_cached(BODY_CITES_SPAN)?
        .query_row(params![world, span], |row| row.get(0))?)
}

pub(in crate::knowledge) fn has_citation_rows(
    tx: &Connection,
    world: &str,
) -> KnowledgeResult<bool> {
    super::mirrored(tx, world)
}

/// Inline matches come from the by-span index. Complete assertion membership
/// also finds support whose display binding has been evicted.
pub(in crate::knowledge) fn claims_for_sources(
    tx: &Connection,
    world: &str,
    sources: &BTreeSet<&str>,
    spans: &BTreeSet<String>,
) -> KnowledgeResult<WorldSnapshotBody> {
    if !super::mirrored(tx, world)? {
        return Ok(super::load_body(tx, world, Tier::All)?.1);
    }
    let mut stmt = tx.prepare_cached(
        "SELECT claim_id FROM knowledge_world_claim_evidence INDEXED BY knowledge_world_claim_evidence_by_span
         WHERE world_record_id = ?1 AND span_id = ?2",
    )?;
    let mut ids = BTreeSet::new();
    for span in spans {
        for id in stmt.query_map(params![world, span], |row| row.get(0))? {
            ids.insert(id?);
        }
    }
    let mut stmt = tx.prepare_cached(
        "SELECT claim_id FROM knowledge_world_claims WHERE world_record_id = ?1
         AND assertion_json IS NOT NULL AND EXISTS (
             SELECT 1 FROM json_each(assertion_json,'$.sourceIds')
             WHERE value IN (SELECT value FROM json_each(?2))
         )",
    )?;
    for id in stmt.query_map(params![world, serde_json::to_string(sources)?], |row| {
        row.get(0)
    })? {
        ids.insert(id?);
    }
    let mut body = empty_body();
    load_claims(tx, world, &ids, &mut body)?;
    Ok(body)
}

fn proof_claim(
    stmt: &mut rusqlite::Statement<'_>,
    world: &str,
    id: String,
) -> KnowledgeResult<GraphClaim> {
    let (relation, proposition, endpoints, qualifiers, evidence) =
        stmt.query_row(params![world, id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
    // The episode proof compares the fact identity and bindings. The
    // complete object is loaded only after that proof establishes visibility.
    Ok(GraphClaim {
        id,
        proposition,
        attribution: String::new(),
        relation,
        endpoints: from_json(&endpoints)?,
        qualifiers: from_json(&qualifiers)?,
        evidence: from_json(&evidence)?,
        status: ClaimStatus::Active,
        recorded_at_ms: None,
        publication_time: None,
        effective_time: None,
        valid_at: None,
        invalid_at: None,
        expired_at: None,
    })
}

fn table_body(
    tx: &Connection,
    world: &str,
    evidence: &BTreeMap<String, Vec<String>>,
    repeated: &BTreeSet<String>,
) -> KnowledgeResult<WorldSnapshotBody> {
    let mut body = empty_body();
    // Assertion membership includes the claims used to account for every
    // omitted receipt slot. The covering evidence index supplies a lower
    // bound on bindings even when several bindings share one span.
    let mut assertions = tx.prepare_cached(ASSERTIONS)?;
    let mut rows = assertions.query([world])?;
    let mut proof = tx.prepare_cached(PROOF_FIELDS)?;
    let mut binding_limit = tx.prepare_cached(AT_BINDING_LIMIT)?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let assertion: AssertionSources = from_json(&row.get::<_, String>(1)?)?;
        let spans = evidence.get(&id).map_or(&[][..], Vec::as_slice);
        if spans.len() >= 32
            || !assertion.uncertain.is_empty()
            || assertion.source_ids.len() > spans.len()
            || assertion.days.len() > spans.len()
            || spans.iter().any(|span| repeated.contains(span))
            // A legacy claim can repeat one span in several display slots.
            // Project just the slot count when the index alone cannot prove
            // the old cap predicate.
            || (!spans.is_empty() && !assertion.source_ids.is_empty()
                && binding_limit.query_row(params![world, id], |row| row.get::<_, bool>(0))?)
        {
            body.claims
                .push(proof_claim(&mut proof, world, id.clone())?);
        }
        body.temporal.assertions.insert(id, assertion);
    }
    // Saved reading receipts find the claim by binary search.
    body.claims.sort_unstable_by(|a, b| a.id.cmp(&b.id));
    body.nodes = bodies(tx, world, NODES)?;
    body.annotations = bodies(tx, world, ANNOTATIONS)?;
    body.temporal.links = bodies(tx, world, LINKS)?;
    Ok(body)
}

fn evidence_of(body: &WorldSnapshotBody) -> BTreeMap<String, Vec<String>> {
    body.claims
        .iter()
        .map(|claim| {
            let ids: BTreeSet<_> = claim.evidence.iter().map(|b| b.span_id.clone()).collect();
            (claim.id.clone(), ids.into_iter().collect())
        })
        .collect()
}

pub(crate) fn input_at(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    world: String,
    revision: &str,
    cutoff: Option<Cutoff>,
) -> KnowledgeResult<KnownInput> {
    let tx = write.transaction();
    if crate::knowledge::revision::current_head(tx, &world)?.as_deref() == Some(revision) {
        return load_known_input(write, owner, world, cutoff);
    }
    super::read_position::at(tx, owner, revision, || {
        let pin = super::WorldPin::revision(tx, owner, &world, revision)?;
        let (mut body, deps) = pin.document(tx, owner)?;
        if let Some(day) = cutoff {
            crate::knowledge::world_entity_corrections::project(
                tx, owner, &world, revision, day, &mut body,
            )?;
        }
        let evidence_spans = evidence_of(&body);
        let all_claims = evidence_spans.keys().cloned().collect();
        let wanted = super::project::claim_spans(&body);
        let mut spans = BTreeMap::new();
        for (id, row) in retained_spans(tx, owner, deps, &wanted)? {
            spans.insert(id, row.facts);
        }
        let first_read = write.first_episode_ms_by_span(owner, &world)?;
        let repeated = repeated_episode_spans(tx, owner, &world)?;
        let projection = as_of::prepare_known(
            write,
            (owner, &world),
            &mut body,
            &spans,
            cutoff,
            &repeated,
            |_, _, _| Ok(()),
        )?;
        Ok(KnownInput {
            world_record_id: world,
            body,
            all_claims,
            evidence_spans,
            spans,
            first_read,
            projection,
        })
    })
}

/// A past World's sealed dependency must resolve to the catalog it actually
/// named. A later Source correction cannot date an earlier delivery.
pub(in crate::knowledge) fn retained_spans(
    tx: &Transaction<'_>,
    owner: &str,
    deps: Vec<EvidenceRevision>,
    wanted: &BTreeSet<&str>,
) -> KnowledgeResult<BTreeMap<String, ResolvedSpan>> {
    let mut spans = BTreeMap::new();
    let removed = crate::knowledge::memory_controls::load(tx, owner)?.removed;
    let mut pending = deps;
    let mut visited = BTreeSet::new();
    while let Some(dep) = pending.pop() {
        if removed.contains(&dep.record_id)
            || !visited.insert((dep.record_id.clone(), dep.revision_digest.clone()))
        {
            continue;
        }
        if visited.len() > MAX_WORLD_DEPENDENCIES {
            return Err(super::EXPIRED);
        }
        let record = require_record(tx, owner, &dep.record_id)?;
        if record.kind == RecordKind::World {
            let historical: String = tx.query_row("SELECT revision_id FROM knowledge_world_revisions WHERE world_record_id=?1 AND revision_digest=?2 ORDER BY seq DESC LIMIT 1",
                params![dep.record_id,dep.revision_digest],|r|r.get(0)).optional()?.ok_or(super::EXPIRED)?;
            pending.extend(
                super::WorldPin::revision(tx, owner, &dep.record_id, &historical)?
                    .document(tx, owner)?
                    .1,
            );
            continue;
        }
        if record.kind != RecordKind::Source {
            return Err(super::EXPIRED);
        }
        let revision = crate::knowledge::revision::load_revision_by_digest(
            tx,
            &dep.record_id,
            &dep.revision_digest,
        )
        .map_err(|e| {
            if matches!(e, KnowledgeError::NotFound) {
                super::EXPIRED
            } else {
                e
            }
        })?;
        let payload: crate::knowledge::SourceRecordPayload = from_json(revision.payload_json()?)?;
        for capture in payload.source.captures {
            for span in capture.representations.into_iter().flat_map(|r| r.spans) {
                if wanted.contains(span.span_id.as_str()) {
                    spans.insert(
                        span.span_id,
                        ResolvedSpan {
                            revision_id: revision.revision_id.clone(),
                            source_id: payload.source.source_id.clone(),
                            capture_id: capture.capture_id.clone(),
                            facts: SpanFacts {
                                source_record: dep.record_id.clone(),
                                publication: capture.publication_time.clone(),
                                authorship: capture.authorship,
                                received_at_ms: capture.received_at_ms,
                            },
                        },
                    );
                }
            }
        }
    }
    Ok(spans)
}

pub(crate) fn has_entity_actions(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
) -> KnowledgeResult<bool> {
    Ok(tx.query_row(
        &crate::knowledge::world_store::read_position::sql(tx, "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events WHERE record_id=?1 AND loupist_id=?2
         AND kind='entity_corrected' AND actor='user')"),
        params![world, owner],
        |r| r.get(0),
    )?)
}

pub(crate) fn load_known_input(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    world: String,
    cutoff: Option<Cutoff>,
) -> KnowledgeResult<KnownInput> {
    let tx = write.transaction();
    #[cfg(test)]
    LOADS.with(|loads| loads.set(loads.get() + 1));
    let has_entity_actions = cutoff.is_some() && has_entity_actions(tx, owner, &world)?;
    let snapshot = if use_tables(tx, &world)? && !has_entity_actions {
        None
    } else {
        let (revision, mut body) = super::load_body(tx, &world, Tier::All)?;
        if let Some(day) = cutoff.filter(|_| has_entity_actions) {
            crate::knowledge::world_entity_corrections::project(
                tx,
                owner,
                &world,
                &revision.revision_id,
                day,
                &mut body,
            )?;
        }
        Some(body)
    };
    let partial = snapshot.is_none();
    let cited = match &snapshot {
        Some(body) if has_entity_actions || !super::mirrored(tx, &world)? => {
            super::project::claim_spans(body)
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        _ => super::cited_spans(tx, &world)?,
    };
    let spans = load_span_facts(tx, owner, &world, &cited)?;
    let first_read = write.first_episode_ms_by_span(owner, &world)?;
    let repeated = repeated_episode_spans(tx, owner, &world)?;
    let (mut body, all_claims, evidence_spans) = if let Some(body) = snapshot {
        let evidence = evidence_of(&body);
        let ids = evidence.keys().cloned().collect();
        (body, ids, evidence)
    } else {
        let mut stmt = tx.prepare_cached(CLAIM_IDS)?;
        let mut evidence = stmt
            .query_map([&world], |row| row.get(0))?
            .map(|id| Ok((id?, Vec::<String>::new())))
            .collect::<Result<BTreeMap<_, _>, rusqlite::Error>>()?;
        let mut stmt = tx.prepare_cached(EVIDENCE)?;
        for row in stmt.query_map([&world], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)))? {
            let (id, span) = row?;
            evidence.entry(id).or_default().push(span);
        }
        let ids = evidence.keys().cloned().collect();
        let body = table_body(tx, &world, &evidence, &repeated)?;
        (body, ids, evidence)
    };
    if !has_entity_actions {
        for node in &mut body.nodes {
            crate::knowledge::world_entity_corrections::strip(node);
            if cutoff.is_some() {
                node.aliases.clear();
            }
        }
    }
    let projection = as_of::prepare_known(
        write,
        (owner, &world),
        &mut body,
        &spans,
        cutoff,
        &repeated,
        |known, visible, body| {
            if partial {
                visible.extend(
                    evidence_spans
                        .iter()
                        .filter(|(_, spans)| spans.iter().any(|span| known.contains(span)))
                        .map(|(id, _)| id.clone()),
                );
                body.claims.clear();
                load_claims(tx, &world, visible, body)?;
            }
            Ok(())
        },
    )?;
    body.relation_vocabulary = crate::knowledge::world::relation_vocabulary(&body.claims);
    Ok(KnownInput {
        world_record_id: world,
        body,
        all_claims,
        evidence_spans,
        spans,
        first_read,
        projection,
    })
}

pub(crate) fn load_span_facts(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    wanted: &BTreeSet<String>,
) -> KnowledgeResult<BTreeMap<String, SpanFacts>> {
    if wanted.is_empty() {
        return Ok(BTreeMap::new());
    }
    let removed = crate::knowledge::memory_controls::load(tx, owner)?.removed;
    let wanted = wanted.iter().map(String::as_str).collect();
    let mut dates = BTreeMap::new();
    let mut spans = BTreeMap::new();
    for (id, mut row) in resolve_spans(tx, owner, dependencies(tx, world)?, &wanted, &removed)? {
        let corrections = match dates.entry(row.facts.source_record.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(paste_dates(tx, &row.facts.source_record, &row.revision_id)?)
            }
        };
        if let Some(publication) = corrections.get(&row.capture_id) {
            row.facts.publication.clone_from(publication);
        }
        spans.insert(id, row.facts);
    }
    Ok(spans)
}

#[derive(PartialEq, Eq)]
struct MemoKey {
    database: String,
    owner: String,
    world: String,
    revision: String,
    cutoff: Cutoff,
    cutoff_end_ms: i64,
    growth: Option<String>,
    catalog_revision: String,
    incarnation: Option<String>,
    removed: BTreeSet<String>,
    episodes: Vec<(i64, String)>,
    tables: bool,
}

pub(crate) struct KnownWorld {
    pub input: KnownInput,
    pub world: WorldKnown,
}

#[derive(Default)]
struct Memo {
    generation: u64,
    entries: VecDeque<(MemoKey, Arc<KnownWorld>)>,
}

static MEMO: Mutex<Memo> = Mutex::new(Memo {
    generation: 0,
    entries: VecDeque::new(),
});

fn with_memo<T>(run: impl FnOnce(&Mutex<Memo>) -> T) -> T {
    #[cfg(test)]
    if let Some(memo) = TEST_MEMO.with(|memo| memo.borrow().clone()) {
        return run(&memo);
    }
    run(&MEMO)
}

pub(in crate::knowledge) fn memo_generation() -> u64 {
    with_memo(|memo| {
        memo.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .generation
    })
}

struct Checkout {
    generation: u64,
    clear_on_return: bool,
}

thread_local! {
    static CHECKOUTS: RefCell<BTreeMap<*const Connection, Checkout>> = const { RefCell::new(BTreeMap::new()) };
}

/// A WAL reader can pin its snapshot before its first cutoff request. Capture
/// the fence before that snapshot exists, including on reuse of a pooled handle.
pub(crate) fn track_checkout(db: &Connection) {
    CHECKOUTS.with_borrow_mut(|active| {
        active.insert(
            std::ptr::from_ref(db),
            Checkout {
                generation: memo_generation(),
                clear_on_return: false,
            },
        );
    });
}

pub(crate) fn finish_checkout(db: &Connection) {
    let clear = CHECKOUTS.with_borrow_mut(|active| {
        active
            .remove(&std::ptr::from_ref(db))
            .is_some_and(|slot| slot.clear_on_return)
    });
    if clear {
        clear_memo();
    }
}

pub(crate) fn clear_for_mutation(db: &Connection) {
    clear_memo();
    // Fence readers admitted between the clear and the SQLite commit. By
    // checkout return the transaction has committed or rolled back.
    CHECKOUTS.with_borrow_mut(|active| {
        if let Some(slot) = active.get_mut(&std::ptr::from_ref(db)) {
            slot.clear_on_return = true;
        }
    });
}

/// Drop cutoff projections at a turn, Memory or folder-binding boundary.
/// A load that overlaps the clear cannot reinsert its pre-clear result.
pub(crate) fn clear_memo() {
    with_memo(|memo| {
        let mut memo = memo
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        memo.generation = memo.generation.wrapping_add(1);
        memo.entries.clear();
    });
}

#[cfg(test)]
pub(crate) fn with_test_memo<T>(run: impl FnOnce() -> T) -> T {
    let _restore = test_memo();
    run()
}

#[cfg(test)]
pub(crate) fn test_memo() -> impl Drop {
    let memo = Arc::new(Mutex::new(Memo::default()));
    RestoreMemo(TEST_MEMO.replace(Some(memo)))
}

#[cfg(test)]
pub(crate) fn memo_entry_count() -> usize {
    with_memo(|memo| memo.lock().unwrap().entries.len())
}

#[cfg(test)]
struct RestoreMemo(Option<Arc<Mutex<Memo>>>);

#[cfg(test)]
impl Drop for RestoreMemo {
    fn drop(&mut self) {
        TEST_MEMO.set(self.0.take());
    }
}

pub(crate) fn memoized(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    revision: &str,
    cutoff: Cutoff,
    load: impl FnOnce(String) -> KnowledgeResult<KnownWorld>,
) -> KnowledgeResult<Arc<KnownWorld>> {
    let tx = write.transaction();
    let generation = CHECKOUTS.with_borrow(|active| {
        active
            .get(&std::ptr::from_ref(&**tx))
            .map(|slot| slot.generation)
    });
    let (world, _) = world_revision(tx, owner, revision)?;
    let Some(generation) = generation else {
        return Ok(Arc::new(load(world)?));
    };
    if tx.path().is_none_or(str::is_empty) {
        return Ok(Arc::new(load(world)?));
    }
    // Deferred read transactions see only committed data. An immediate or
    // upgraded write can observe changes that a later rollback will discard.
    if tx.transaction_state(Some(MAIN_DB))? == TransactionState::Write {
        return Ok(Arc::new(load(world)?));
    }
    let growth = tx
        .query_row(
            &crate::knowledge::world_store::read_position::sql(
                tx,
                "SELECT event_id FROM knowledge_growth_events ORDER BY rowid DESC LIMIT 1",
            ),
            [],
            |row| row.get(0),
        )
        .optional()?;
    // Correcting a paste mints a Source revision without a growth event.
    let catalog_revision = tx.query_row(
        "SELECT revision_id FROM knowledge_record_revisions ORDER BY rowid DESC LIMIT 1",
        [],
        |row| row.get(0),
    )?;
    // Episodes are immutable. Compare every identity as well as its rowid:
    // deleting and replacing an episode can reuse even the highest rowid.
    let mut stmt = tx.prepare_cached(&crate::knowledge::world_store::read_position::sql(
        tx,
        EPISODE_GENERATION,
    ))?;
    let episodes = stmt
        .query_map(params![owner, world], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let key = MemoKey {
        database: crate::knowledge::call_read::binding(tx, owner),
        owner: owner.into(),
        world: world.clone(),
        revision: revision.into(),
        cutoff,
        cutoff_end_ms: cutoff.end_ms(),
        growth,
        catalog_revision,
        incarnation: crate::knowledge::call_read::generation(tx, owner)?.1,
        removed: crate::knowledge::memory_controls::load(tx, owner)?.removed,
        episodes,
        tables: use_tables(tx, &world)?,
    };
    with_memo(|memo| {
        let lock = || {
            memo.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        };
        {
            let memo = lock();
            if memo.generation == generation {
                if let Some((_, value)) = memo.entries.iter().find(|(cached, _)| cached == &key) {
                    return Ok(Arc::clone(value));
                }
            }
        }
        let value = Arc::new(load(world)?);
        if tx.transaction_state(Some(MAIN_DB))? == TransactionState::Write {
            return Ok(value);
        }
        let mut memo = lock();
        if memo.generation == generation {
            memo.entries.retain(|(cached, _)| {
                cached != &key
                    && !(cached.database == key.database
                        && cached.owner == key.owner
                        && (cached.growth != key.growth
                            || cached.catalog_revision != key.catalog_revision
                            || cached.removed != key.removed
                            || (cached.world == key.world
                                && (cached.revision != key.revision
                                    || cached.episodes != key.episodes))))
            });
            if memo.entries.len() == 2 {
                memo.entries.pop_front();
            }
            memo.entries.push_back((key, Arc::clone(&value)));
        }
        Ok(value)
    })
}

#[cfg(test)]
pub(crate) fn visible_vocabulary(
    claims: &[crate::knowledge::GraphClaim],
) -> Vec<crate::knowledge::model::RelationCount> {
    crate::knowledge::world::relation_vocabulary(claims)
}

#[cfg(test)]
thread_local! {
    static TEST_MEMO: std::cell::RefCell<Option<Arc<Mutex<Memo>>>> = const { std::cell::RefCell::new(None) };
    pub(crate) static SOURCE_PAYLOAD_PARSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static LOADS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn verify_source_targets(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    wanted: &[String],
) -> KnowledgeResult<bool> {
    use crate::knowledge::world_source::previous_resolve;
    let expected = previous_resolve(write.transaction(), owner, world, revision, wanted)?;
    let actual = write.world_source_targets(owner, world, revision, wanted)?;
    Ok(expected == actual)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_query_plans() {
        let tx = Connection::open_in_memory().unwrap();
        tx.execute_batch(&crate::knowledge::schema::embedded_ddl())
            .unwrap();
        let world = "rec_world";
        let claim = "claim";
        let span = "spn_evidence";
        let owner = "loupist-a";
        let claims_pk = "sqlite_autoindex_knowledge_world_claims_1";

        for (sql, values, indexes) in [
            (
                EVIDENCE,
                vec![world],
                &["COVERING INDEX sqlite_autoindex_knowledge_world_claim_evidence_1"][..],
            ),
            (
                CLAIM_IDS,
                vec![world],
                &["COVERING INDEX sqlite_autoindex_knowledge_world_claims_1"],
            ),
            (CLAIM_BODY, vec![world, claim], &[claims_pk]),
            (ASSERTIONS, vec![world], &[claims_pk]),
            (AT_BINDING_LIMIT, vec![world, claim], &[claims_pk]),
            (PROOF_FIELDS, vec![world, claim], &[claims_pk]),
            (
                NODES,
                vec![world],
                &["sqlite_autoindex_knowledge_world_nodes_1"],
            ),
            (
                ANNOTATIONS,
                vec![world],
                &["sqlite_autoindex_knowledge_world_annotations_1"],
            ),
            (
                LINKS,
                vec![world],
                &["sqlite_autoindex_knowledge_world_links_1"],
            ),
            (
                CLAIM_TICKS,
                vec![world],
                &["knowledge_world_claims_by_recorded"],
            ),
            (
                EPISODE_GENERATION,
                vec![owner, world],
                &["knowledge_world_episodes_by_time"],
            ),
            (
                READING_SPANS,
                vec![owner, world],
                &["knowledge_world_episodes_by_time"],
            ),
            (
                LEGACY_CLOCKS,
                vec![owner, world],
                &["knowledge_world_episodes_by_time"],
            ),
            (
                SOURCE_SPANS,
                vec!["rec_source"],
                &["sqlite_autoindex_knowledge_source_spans_1"],
            ),
            (
                BODY_CITES_SPAN,
                vec![world, span],
                &[
                    "knowledge_world_claim_evidence_by_span",
                    "knowledge_world_witnesses_by_span",
                    claims_pk,
                    "sqlite_autoindex_knowledge_world_links_1",
                    "sqlite_autoindex_knowledge_world_annotations_1",
                ],
            ),
        ] {
            let mut stmt = tx.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let details: Vec<String> = stmt
                .query_map(rusqlite::params_from_iter(values), |row| row.get(3))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            // SQLite reports the single result row and JSON array iterators
            // as scans. Every stored table must use an indexed SEARCH.
            assert!(
                details.iter().all(|step| {
                    !step.contains("TEMP B-TREE")
                        && (!step.starts_with("SCAN ")
                            || step == "SCAN CONSTANT ROW"
                            || step.contains("VIRTUAL TABLE INDEX"))
                }),
                "{sql}: {details:?}"
            );
            for index in indexes {
                assert!(
                    details
                        .iter()
                        .any(|step| step.starts_with("SEARCH ") && step.contains(index)),
                    "{sql}: expected {index} in {details:?}"
                );
            }
        }
    }
}
