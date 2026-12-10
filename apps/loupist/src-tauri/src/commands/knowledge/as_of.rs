//! Saved Memory under an as-of cutoff (docs/knowledge/memory.md#memory-under-a-cutoff). A turn
//! with a cutoff reads only what was known by the end of that day: Sources
//! published by then (or the user's own statements saved by then), World
//! relationships published by then, Journal entries, notes and messages
//! created by then, and methods whose current version was written by then.
//! Principles still apply as they are today. What a filter removes is counted
//! by id, so the answer's note can say what the Loupist learned later.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use chrono::NaiveDate;
use serde_json::Value;

use super::*;
use crate::domain::AsOfLeftOut;
use crate::knowledge::world_store::known::{self as storage, KnownInput, KnownWorld, SpanFacts};
use crate::knowledge::{
    decide_pair, is_temporal_qualifier, reopening_qualifiers, witness_order, Assertion,
    AssertionSources, AssertionWitness, Ending, GraphClaim, JournalRecord, KnowledgeResult,
    KnowledgeWrite, Lapse, PairEffects, PairSelection, PublishedCapture, Qualifier, Reopened,
    TimePoint, TimePrecision, WorldSnapshotBody, CONFLICTS_WITH_CLAIM, END_BASIS,
    SUPERSEDED_BY_CLAIM, SUPERSEDED_BY_SPAN,
};
use crate::knowledge::{kept_current, world_corrections};

/// The last calendar day a turn may know about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Cutoff(pub NaiveDate);

impl Cutoff {
    pub(crate) fn parse(value: Option<&str>) -> Option<Self> {
        value
            .and_then(|value| NaiveDate::parse_from_str(value, "%Y-%m-%d").ok())
            .map(Self)
    }

    /// The as-of date a request names: a calendar day from 1990-01-01 to
    /// today on this device. Chat turns and World's reads take it from here;
    /// a later day is refused with its own code, which the renderer names.
    pub(crate) fn requested(value: Option<&str>) -> Result<Option<Self>, CommandError> {
        let Some(value) = value else {
            return Ok(None);
        };
        let date = NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .ok()
            .filter(|_| value.len() == 10)
            .ok_or_else(|| CommandError::invalid("as_of must be a date in YYYY-MM-DD format"))?;
        let earliest = NaiveDate::from_ymd_opt(1990, 1, 1).expect("valid date");
        if date < earliest {
            return Err(CommandError::invalid("as_of must be 1990-01-01 or later"));
        }
        if date > crate::local_time::today() {
            return Err(CommandError::new(
                crate::app::CommandErrorCode::AsOfFuture,
                "as_of must be today or earlier",
            ));
        }
        Ok(Some(Self(date)))
    }

    pub(crate) fn day(self) -> String {
        self.0.to_string()
    }

    /// Something this device recorded at `at_ms` was known by the end of the
    /// cutoff day, on the user's calendar.
    pub(crate) fn recorded(self, at_ms: i64) -> bool {
        crate::local_time::date_at_ms(at_ms).is_some_and(|day| day <= self.0)
    }

    /// A publication time on or before the cutoff; undated never is.
    pub(crate) fn published(self, time: Option<&TimePoint>) -> bool {
        crate::knowledge::published_by(time, &self.day())
    }

    /// A date-like value (`2026-03-18`, `2026-03`) on or before the cutoff.
    pub(crate) fn dated(self, value: &str) -> bool {
        crate::knowledge::last_day(value).is_some_and(|day| day <= self.0)
    }

    /// The last millisecond of the cutoff day on the user's clock.
    pub(crate) fn end_ms(self) -> i64 {
        crate::local_time::end_of_local_day_ms(self.0)
    }

    fn reached(self, time: &TimePoint) -> bool {
        if time.precision == TimePrecision::Instant {
            return time
                .value
                .as_deref()
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .is_some_and(|instant| self.recorded(instant.timestamp_millis()));
        }
        self.published(Some(time))
    }
}

#[cfg(all(test, not(feature = "eval-harness")))]
#[test]
fn a_cutoff_uses_the_offset_of_its_own_day() {
    const CHILD: &str = "LOUPIST_TEST_CUTOFF_TIME_ZONE";
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::knowledge::as_of::a_cutoff_uses_the_offset_of_its_own_day",
            ])
            .env(CHILD, "1")
            .env("TZ", "America/New_York")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }
    for (day, end) in [
        ("2026-01-15", "2026-01-16T04:59:59.999Z"),
        ("2026-03-08", "2026-03-09T03:59:59.999Z"),
        ("2026-11-01", "2026-11-02T04:59:59.999Z"),
    ] {
        let cutoff = Cutoff::parse(Some(day)).unwrap();
        let expected = chrono::DateTime::parse_from_rfc3339(end)
            .unwrap()
            .timestamp_millis();
        assert_eq!(cutoff.end_ms(), expected, "{day}");
        assert!(cutoff.recorded(expected));
        assert!(!cutoff.recorded(expected + 1));
    }
    for (precision, day, start) in [
        (TimePrecision::Date, "2026-01-15", "2026-01-15T05:00:00Z"),
        (TimePrecision::Date, "2026-07-15", "2026-07-15T04:00:00Z"),
        (TimePrecision::Month, "2026-07", "2026-07-01T04:00:00Z"),
        (TimePrecision::Year, "2026", "2026-01-01T05:00:00Z"),
    ] {
        let end = TimePoint {
            precision,
            value: Some(day.to_owned()),
            approximate: false,
        };
        let expected = chrono::DateTime::parse_from_rfc3339(start)
            .unwrap()
            .timestamp_millis();
        assert_eq!(effective_ms(&end), Some(expected), "{day}");
    }
}

pub(crate) fn projected_end_fields(claim: &GraphClaim) -> (Option<bool>, Option<TimePoint>) {
    // Projection has already checked the ending against the local cutoff.
    let end = claim.invalid_at.clone();
    let ended = end.is_some() || claim.status != crate::knowledge::ClaimStatus::Active;
    (ended.then_some(true), end)
}

/// Memory an as-of turn left out, by id so repeated reads count once.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct LeftOut {
    pub facts: BTreeSet<String>,
    pub sources: BTreeSet<String>,
    pub notes: BTreeSet<String>,
    pub methods: BTreeSet<String>,
}

impl LeftOut {
    pub(crate) fn merge(&mut self, other: LeftOut) {
        self.facts.extend(other.facts);
        self.sources.extend(other.sources);
        self.notes.extend(other.notes);
        self.methods.extend(other.methods);
    }

    pub(crate) fn counts(&self) -> AsOfLeftOut {
        let count = |set: &BTreeSet<String>| u32::try_from(set.len()).unwrap_or(u32::MAX);
        AsOfLeftOut {
            facts: count(&self.facts),
            sources: count(&self.sources),
            notes: count(&self.notes),
            methods: count(&self.methods),
        }
    }
}

/// A saved capture was known by the cutoff when it was published by then, or,
/// with no publication date, when it is the user's own statement saved by then.
pub(crate) fn capture_known(capture: &PublishedCapture, cutoff: Cutoff) -> bool {
    storage::capture_known(
        capture.publication_time.as_ref(),
        capture.authorship,
        capture.received_at_ms,
        cutoff,
    )
}

/// A conversation message was known by the cutoff when it was written by then,
/// or answered under a cutoff no later than this one.
pub(crate) fn message_known(message: &crate::domain::ChatMessage, cutoff: Cutoff) -> bool {
    cutoff.recorded(message.created_at_ms)
        || Cutoff::parse(message.as_of.as_deref()).is_some_and(|earlier| earlier.0 <= cutoff.0)
}

/// A Journal entry as it stood at the cutoff: absent when written later, and
/// with a later outcome read as still pending.
pub(crate) fn journal_known(mut record: JournalRecord, cutoff: Cutoff) -> Option<JournalRecord> {
    if !cutoff.recorded(record.created_at_ms) {
        return None;
    }
    if record
        .outcome
        .as_ref()
        .is_some_and(|outcome| !cutoff.dated(&outcome.observed_at))
    {
        record.outcome = None;
    }
    Some(record)
}

pub(in crate::commands) fn source_captures_known(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    record_id: &str,
    revision_id: Option<&str>,
    span_id: Option<&str>,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<bool> {
    let record = write.owned_record(loupist_id, record_id)?;
    let Some(head) =
        crate::knowledge::world_store::read_position::source_at(write.transaction(), record_id)?
    else {
        return Ok(false);
    };
    let revision_id = revision_id.filter(|id| !id.is_empty()).unwrap_or(&head);
    if record.revision_id.as_deref() == Some(revision_id) {
        return if record.kind == crate::knowledge::RecordKind::Source {
            storage::source_known(write.transaction(), record_id, &head, span_id, cutoff)
        } else {
            Ok(false)
        };
    }
    let revision = write.get_revision(loupist_id, revision_id)?;
    if revision.record_id != record_id {
        return Ok(false);
    }
    #[cfg(test)]
    storage::SOURCE_PAYLOAD_PARSES.with(|parses| parses.set(parses.get() + 1));
    let payload: SourceRecordPayload = serde_json::from_value(revision.payload)?;
    Ok(payload.source.captures.iter().any(|capture| {
        span_id.is_none_or(|span| {
            capture
                .representations
                .iter()
                .any(|representation| representation.spans.iter().any(|s| s.span_id == span))
        }) && capture_known(capture, cutoff)
    }))
}

/// The one Lens rule under a cutoff, for reads, search, backlinks and the
/// automatic context: a page is known when its whole current head was written
/// by then. A principle applies as it is today.
pub(in crate::commands) fn lens_visible(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    record_id: &str,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<bool> {
    if write.lens_kind(loupist_id, record_id)? == crate::knowledge::lens_page::LensKind::Principle {
        return Ok(true);
    }
    let Some(revision_id) = write.owned_record(loupist_id, record_id)?.revision_id else {
        return Ok(false);
    };
    Ok(cutoff.recorded(write.get_revision(loupist_id, &revision_id)?.created_at_ms))
}

/// A Lens page a cutoff can read: one that existed by the end of that day. It
/// reads as it stood then (`read_lens_page_as_of`). A principle applies as
/// it is today.
pub(in crate::commands) fn lens_created_by(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    record_id: &str,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<bool> {
    let tx = write.transaction();
    if write.lens_kind(loupist_id, record_id)? == crate::knowledge::lens_page::LensKind::Principle {
        return Ok(true);
    }
    write.owned_record(loupist_id, record_id)?;
    let created: i64 = tx.query_row(
        "SELECT created_at_ms FROM knowledge_records WHERE record_id = ?1",
        [record_id],
        |row| row.get(0),
    )?;
    Ok(cutoff.recorded(created))
}

/// [`lens_visible`] in its own transaction.
pub(in crate::commands) fn lens_known(
    state: &AppState,
    loupist_id: &str,
    record_id: &str,
    cutoff: Cutoff,
) -> Result<bool, CommandError> {
    read_loupist_knowledge(state, loupist_id, |tx, blobs| {
        lens_visible(
            &KnowledgeWrite::bind(tx, blobs),
            loupist_id,
            record_id,
            cutoff,
        )
    })
}

/// Claims of a World revision without evidence known by the cutoff.
pub(in crate::commands) fn world_later_claims(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    record_id: &str,
    revision_id: Option<&str>,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<Vec<String>> {
    let record = write.owned_record(loupist_id, record_id)?;
    let Some(revision_id) = revision_id
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or(record.revision_id)
    else {
        return Ok(Vec::new());
    };
    let known = world_known(write, loupist_id, &revision_id, cutoff)?;
    Ok(known
        .input
        .all_claims
        .iter()
        .filter(|id| {
            !known.world.claims.contains_key(*id) && !known.world.facts_without_status.contains(*id)
        })
        .cloned()
        .collect())
}

/// Evidence spans of a World revision whose Source was known by the cutoff.
/// A span that cannot be resolved to a retained Source is not known.
#[derive(Clone)]
struct KnownWitness {
    source_record: String,
    publication: Option<TimePoint>,
}

fn known_witnesses(
    facts: &BTreeMap<String, SpanFacts>,
    cutoff: Option<Cutoff>,
) -> BTreeMap<String, KnownWitness> {
    facts
        .iter()
        .filter(|(_, facts)| facts.known_by(cutoff))
        .map(|(span, facts)| {
            (
                span.clone(),
                KnownWitness {
                    source_record: facts.source_record.clone(),
                    publication: facts
                        .publication
                        .clone()
                        .filter(|time| time.precision != TimePrecision::Unknown),
                },
            )
        })
        .collect()
}

/// A relationship as it stood at the cutoff. Its end requires a known
/// witness and an effective date within the cutoff.
pub(crate) fn claim_as_of(
    claim: &mut GraphClaim,
    spans: &BTreeSet<String>,
    visible_claims: &BTreeSet<String>,
    cutoff: Cutoff,
) {
    crate::knowledge::world_figures::retain_figure_origin(claim, |span| spans.contains(span));
    claim
        .evidence
        .retain(|binding| spans.contains(&binding.span_id));
    let witness_known = claim.qualifier(SUPERSEDED_BY_SPAN).map_or_else(
        || {
            claim
                .expired_at
                .as_ref()
                .is_none_or(|time| cutoff.reached(time))
        },
        |span| spans.contains(span),
    );
    let ending_visible = witness_known
        && claim
            .invalid_at
            .as_ref()
            .is_some_and(|time| time.precision == TimePrecision::Unknown || cutoff.reached(time));
    if !ending_visible {
        claim.invalid_at = None;
    }
    if !ending_visible
        || claim
            .expired_at
            .as_ref()
            .is_some_and(|at| !cutoff.reached(at))
    {
        claim.expired_at = None;
    }
    claim
        .qualifiers
        .retain(|qualifier| match qualifier.key.as_str() {
            SUPERSEDED_BY_SPAN | END_BASIS => ending_visible,
            SUPERSEDED_BY_CLAIM => ending_visible && visible_claims.contains(&qualifier.value),
            CONFLICTS_WITH_CLAIM => visible_claims.contains(&qualifier.value),
            _ => true,
        });
}

/// What a World revision knew by the cutoff: its dated relationships, the
/// names they connect, evidence spans whose Source was known by then, and
/// annotations dated by then (every Source they cite was).
pub(crate) struct WorldKnown {
    facts_without_status: BTreeSet<String>,
    claims: BTreeMap<String, GraphClaim>,
    nodes: BTreeSet<String>,
    annotations: BTreeMap<String, bool>,
}

pub(crate) fn world_claims_as_of(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<BTreeMap<String, GraphClaim>> {
    Ok(world_known(write, loupist_id, revision_id, cutoff)?
        .world
        .claims
        .clone())
}

/// World as the cutoff knows it, for the renderer's reads under World's As of
/// date: the one projection ([`world_known`]) as a snapshot the unchanged map
/// code reads, and what it left out.
pub(crate) struct WorldAsOf {
    pub body: WorldSnapshotBody,
    pub report: crate::knowledge::WorldAsOfReport,
}

pub(crate) fn world_as_of(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<WorldAsOf> {
    let known = world_known(write, loupist_id, revision_id, cutoff)?;
    let report = world_left_out(&known, cutoff);
    let body = projected_body_from_known(&known.input.body, &known.world);
    Ok(WorldAsOf { body, report })
}

/// Ranked search can cite a witnessed proposition even when its former
/// status cannot be proven. These extra documents only expose the fact text.
pub(crate) fn search_body(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    revision: &str,
    day: NaiveDate,
) -> crate::knowledge::KnowledgeResult<WorldSnapshotBody> {
    let known = world_known(write, owner, revision, Cutoff(day))?;
    let mut body = projected_body_from_known(&known.input.body, &known.world);
    body.claims.extend(
        known
            .input
            .body
            .claims
            .iter()
            .filter(|c| known.world.facts_without_status.contains(&c.id))
            .cloned(),
    );
    Ok(body)
}

/// Apply the same cutoff before graph search, focus selection, and paging.
pub(crate) fn project_snapshot(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: Cutoff,
    body: &mut WorldSnapshotBody,
) -> crate::knowledge::KnowledgeResult<()> {
    let known = world_known(write, loupist_id, revision_id, cutoff)?;
    *body = projected_body_from_known(&known.input.body, &known.world);
    Ok(())
}

fn projected_body_from_known(source: &WorldSnapshotBody, known: &WorldKnown) -> WorldSnapshotBody {
    let nodes = source
        .nodes
        .iter()
        .filter(|node| known.nodes.contains(&node.id))
        .map(|node| {
            let mut projected = node.clone();
            projected.description.clear();
            projected
                .properties
                .retain(|key, _| crate::knowledge::world_entity_corrections::is_reserved(key));
            projected
        })
        .collect();
    let annotations = source
        .annotations
        .iter()
        .filter(|a| known.annotations.get(&a.topic_id) == Some(&true))
        .cloned()
        .collect();
    WorldSnapshotBody {
        nodes,
        claims: known.claims.values().cloned().collect(),
        annotations,
        relation_vocabulary: Vec::new(),
        temporal: Default::default(),
    }
}

/// What a World read under the cutoff leaves out: the relationships with no
/// evidence known by then, and the Sources World cites none of whose evidence
/// was.
pub(crate) fn world_as_of_report(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: Cutoff,
) -> crate::knowledge::KnowledgeResult<crate::knowledge::WorldAsOfReport> {
    let known = world_known(write, loupist_id, revision_id, cutoff)?;
    Ok(world_left_out(&known, cutoff))
}

fn world_left_out(known: &KnownWorld, cutoff: Cutoff) -> crate::knowledge::WorldAsOfReport {
    let later = known.input.all_claims.len()
        - known.world.claims.len()
        - known.world.facts_without_status.len();
    let mut cited = BTreeSet::new();
    let mut dated = BTreeSet::new();
    for span in known.input.evidence_spans.values().flatten() {
        if let Some(facts) = known.input.spans.get(span) {
            cited.insert(&facts.source_record);
            if facts.known_by(Some(cutoff)) {
                dated.insert(&facts.source_record);
            }
        }
    }
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    crate::knowledge::WorldAsOfReport {
        facts: count(later),
        sources: count(cited.difference(&dated).count()),
    }
}

/// After a reset takes a Source's spans out of World, every remaining claim's
/// ending and conflicts as the pair rule decides them without those spans: an
/// ending or conflict link that only the forgotten Source justified goes, as
/// it does in a replay. The same rule (`decide_pair`, `ending_order`) the
/// pipeline's `recompute_endings` applies.
pub(crate) fn recompute_after_removal(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    world_record_id: &str,
    _world_revision_id: &str,
    body: &mut WorldSnapshotBody,
    removed: &BTreeSet<String>,
    removed_sources: &BTreeSet<String>,
) -> crate::knowledge::KnowledgeResult<()> {
    recompute_image(
        write,
        loupist_id,
        world_record_id,
        body,
        removed,
        removed_sources,
    )
    .map(|_| ())
}

pub(crate) fn recompute_correction_image(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    world: &str,
    _revision: &str,
    body: &mut WorldSnapshotBody,
    removed: &BTreeSet<String>,
) -> KnowledgeResult<bool> {
    recompute_image(write, owner, world, body, removed, &BTreeSet::new())
}

fn recompute_image(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    world_record_id: &str,
    body: &mut WorldSnapshotBody,
    removed: &BTreeSet<String>,
    removed_sources: &BTreeSet<String>,
) -> KnowledgeResult<bool> {
    let wanted = body
        .claims
        .iter()
        .flat_map(|claim| claim.evidence.iter().map(|binding| binding.span_id.clone()))
        .chain(body.temporal.witness_spans().map(str::to_owned))
        .filter(|span| !removed.contains(span))
        .collect();
    let facts =
        storage::load_span_facts(write.transaction(), loupist_id, world_record_id, &wanted)?;
    let mut known = known_witnesses(&facts, None);
    let present: BTreeSet<String> = body.claims.iter().map(|claim| claim.id.clone()).collect();
    let mut restored = BTreeSet::new();
    let repeated =
        storage::repeated_episode_spans(write.transaction(), loupist_id, world_record_id)?;
    let older = older_support(
        write,
        (loupist_id, world_record_id),
        body,
        &mut known,
        None,
        removed_sources,
        &repeated,
    )?;
    let first_read = write.first_episode_ms_by_span(loupist_id, world_record_id)?;
    let clocks = crate::knowledge::world_episodes::ProjectionReadings::load(
        write.transaction(),
        loupist_id,
        world_record_id,
        &body.claims,
    )?;
    for claim in &mut body.claims {
        let mut stored = body.temporal.assertions.get_mut(&claim.id);
        let lost_binding = claim.evidence.iter().any(|b| removed.contains(&b.span_id));
        if !lost_binding
            && !stored
                .as_ref()
                .is_some_and(|s| !s.source_ids.is_disjoint(removed_sources))
        {
            continue;
        }
        if let Some(tick) = clocks.project(
            claim,
            write.transaction(),
            stored.as_deref(),
            |source, span| !removed_sources.contains(source) && !removed.contains(span),
        )? {
            claim.recorded_at_ms = tick;
            if let Some(s) = stored.as_mut() {
                s.recording_recovered = true;
            }
        }
        let lost_origin = claim
            .evidence
            .iter()
            .find(|b| b.role == crate::knowledge::BindingRole::ExtractedFrom)
            .or_else(|| claim.evidence.first())
            .is_some_and(|b| removed.contains(&b.span_id));
        if lost_binding {
            // The surviving fact can lose its origin-only structured label.
            // Keep the host reading key across exactly that redaction.
            let original = claim
                .qualifier(crate::knowledge::world_figures::FIGURE)
                .map(|_| crate::knowledge::world_episodes::reading_key(claim, stored.as_deref()))
                .transpose()?;
            let retained = crate::knowledge::world_figures::retain_figure_origin(claim, |span| {
                !removed.contains(span)
            });
            if let (false, Some(original), Some(s)) = (retained, original, stored.as_deref_mut()) {
                s.reading_identity = Some(crate::knowledge::ReadingIdentity {
                    original,
                    current: crate::knowledge::world_episodes::fact_key(claim)?,
                });
            }
            claim.evidence.retain(|b| !removed.contains(&b.span_id));
        }
        let mut support: BTreeSet<String> =
            claim.evidence.iter().map(|b| b.span_id.clone()).collect();
        if let Some(stored) = stored {
            if let Some(w) = &stored.witness {
                if !removed.contains(&w.span) {
                    support.insert(w.span.clone());
                }
            }
            let history = older
                .get(&claim.id)
                .map(|h| h.passages.as_slice())
                .unwrap_or_default();
            support.extend(history.iter().map(|p| p.span.clone()));
            let mut next = assertion_support(stored, support.iter().map(String::as_str), &known);
            // The earliest supporting passage must be navigable on its own
            // publication day, even when the old display cap had displaced it.
            if let Some(p) = next
                .witness
                .as_ref()
                .and_then(|w| history.iter().find(|p| p.span == w.span))
            {
                if !claim.evidence.iter().any(|b| b.span_id == p.span) {
                    if claim.evidence.len() == 32 {
                        let i = claim
                            .evidence
                            .iter()
                            .position(|b| b.role == crate::knowledge::BindingRole::Supports)
                            .unwrap_or(claim.evidence.len() - 1);
                        claim.evidence.remove(i);
                    }
                    claim.evidence.insert(
                        0,
                        crate::knowledge::EvidenceBinding {
                            span_id: p.span.clone(),
                            role: crate::knowledge::BindingRole::Supports,
                            attribution: p.attribution.clone(),
                            figure_check: None,
                            passage: p.passage,
                        },
                    );
                }
            }
            next.uncertain
                .retain(|source, _| !removed_sources.contains(source));
            if let Some(h) = older.get(&claim.id) {
                next.uncertain = h.uncertain.clone();
                for (day, _) in &h.days {
                    next.add_day(day);
                }
            }
            next.source_ids = stored
                .source_ids
                .difference(removed_sources)
                .cloned()
                .collect();
            *stored = next;
        }
        if lost_origin {
            if let Some(first) = claim.evidence.first() {
                claim.attribution = first.attribution.clone();
            }
        }
        claim.publication_time = support
            .iter()
            .filter_map(|span| known.get(span)?.publication.clone())
            .min_by(|a, b| {
                a.compare_at_common_precision(b)
                    .unwrap_or_else(|| a.value.cmp(&b.value))
            });
        if let Some(assertion) = body.temporal.assertions.get(&claim.id) {
            claim.publication_time =
                assertion.first_publication(claim.publication_time.take(), None);
        }
    }
    let kept = current_pairs(body);
    let mut fits = true;
    let mut temporal = temporal_view_with(
        body,
        &present,
        &known,
        &BTreeSet::new(),
        &kept,
        |_, stored| stored.clone(),
    );
    for claim in &mut body.claims {
        if let Some(view) = temporal.remove(&claim.id) {
            if let Some(stored) = body.temporal.assertions.get_mut(&claim.id) {
                stored.reopened = view.reopened.clone();
                stored.lapsed = view.lapsed.clone();
            }
            let marks = world_corrections::Standing::of(claim);
            fits &= view.apply(claim);
            marks.apply(claim);
            fits &= claim.qualifiers.len() <= world_corrections::MAX_QUALIFIERS;
            if claim.invalid_at.is_some() && claim.expired_at.is_none() {
                restored.insert(claim.id.clone());
            }
        } else if claim
            .qualifier(SUPERSEDED_BY_SPAN)
            .is_some_and(|span| removed.contains(span))
        {
            TemporalView::default().apply(claim);
        }
        claim
            .qualifiers
            .retain(|q| q.key != CONFLICTS_WITH_CLAIM || present.contains(&q.value));
    }
    body.temporal
        .assertions
        .retain(|id, _| present.contains(id));
    body.temporal.links.retain_mut(|link| {
        if !present.contains(&link.left) || !present.contains(&link.right) {
            return false;
        }
        link.reaffirmed_by.retain(|w| !removed.contains(&w.span));
        if link
            .same_assertion_by
            .as_ref()
            .is_some_and(|w| removed.contains(&w.span))
        {
            link.same_assertion_by = link.reaffirmed_by.first().cloned();
            link.same_assertion = link.same_assertion_by.is_some();
        }
        if link
            .selected_by
            .as_ref()
            .is_some_and(|w| removed.contains(&w.span))
        {
            link.selected_by = link
                .same_assertion_by
                .clone()
                .or_else(|| link.reaffirmed_by.first().cloned());
            return link.selected_by.is_some();
        }
        true
    });
    if !restored.is_empty() {
        let replay = Replay {
            world_record_id: world_record_id.into(),
            body: body.clone(),
            older: Arc::new(older),
            pruned_links: Arc::default(),
            known,
            first_read,
            corrections: write.claim_corrections(loupist_id)?,
            cutoff: None,
        };
        let recorded = replay.recorded_since(&restored);
        for claim in &mut body.claims {
            if let Some(at) = recorded.get(&claim.id) {
                claim.expired_at = Some(TimePoint::from_unix_ms(*at));
            }
        }
    }
    Ok(fits)
}

fn current_pairs(body: &WorldSnapshotBody) -> BTreeMap<String, String> {
    body.claims
        .iter()
        .filter_map(|claim| {
            Some((
                claim.id.clone(),
                world_corrections::keep_current(claim)?.pair,
            ))
        })
        .collect()
}

/// The pairs whose current or restored temporal qualifiers would evict a
/// fact qualifier. Compare before and after publication so an independently
/// invalid legacy pair cannot block a change to an unrelated claim.
pub(crate) fn unrepresentable_keeps(
    tx: &rusqlite::Transaction<'_>,
    owner: &str,
    world: &str,
    body: &WorldSnapshotBody,
) -> crate::knowledge::KnowledgeResult<BTreeSet<(String, String, bool)>> {
    let mut kept = current_pairs(body);
    let mut failures = BTreeSet::new();
    if kept.is_empty() {
        return Ok(failures);
    }
    let claims: BTreeMap<_, _> = body
        .claims
        .iter()
        .map(|claim| (claim.id.as_str(), claim))
        .collect();
    let present = body.claims.iter().map(|claim| claim.id.clone()).collect();
    let spans = body
        .claims
        .iter()
        .flat_map(|claim| claim.evidence.iter().map(|binding| binding.span_id.clone()))
        .chain(body.temporal.witness_spans().map(str::to_owned))
        .collect();
    let facts = storage::load_span_facts(tx, owner, world, &spans)?;
    let known = known_witnesses(&facts, None);
    let current = temporal_view(body, &present, &known, &kept);
    for (id, pair) in kept.clone() {
        kept.remove(&id);
        let restored = temporal_view(body, &present, &known, &kept);
        for affected in [&id, &pair] {
            let Some(claim) = claims.get(affected.as_str()) else {
                continue;
            };
            for (cleared, views) in [(false, &current), (true, &restored)] {
                let Some(view) = views.get(affected) else {
                    continue;
                };
                let mut image = (*claim).clone();
                if cleared && affected == &id {
                    image
                        .qualifiers
                        .retain(|q| !crate::knowledge::is_user_correction_qualifier(&q.key));
                }
                if !view.clone().apply(&mut image) {
                    failures.insert((id.clone(), affected.clone(), cleared));
                }
            }
        }
        kept.insert(id, pair);
    }
    Ok(failures)
}

/// What one claim shows after some readings, under the cutoff's projection.
#[derive(Clone, Debug, Default)]
pub(crate) struct Shown {
    pub end: Option<crate::knowledge::world_changes::ShownEnd>,
    pub conflicts: BTreeSet<String>,
    pub evidence: BTreeSet<String>,
    pub publication: Option<TimePoint>,
}

/// The World a cutoff knows, replayed reading by reading: the one projection
/// ([`world_claims_as_of`]) limited to the spans read by a moment. Its last
/// state is the World read under the cutoff; each earlier one is the World
/// that had read only those Sources then. The feed's rows and a claim's
/// lineage under a cutoff come from these states, not from the episodes the
/// full World recorded, whose changes depended on Sources read in between.
pub(crate) struct Replay {
    corrections: BTreeMap<String, Vec<world_corrections::Made>>,
    world_record_id: String,
    body: WorldSnapshotBody,
    older: Arc<OlderSupport>,
    pruned_links: Arc<BTreeSet<String>>,
    known: BTreeMap<String, KnownWitness>,
    first_read: BTreeMap<String, i64>,
    cutoff: Option<Cutoff>,
}

impl Replay {
    pub(crate) fn load(
        write: &KnowledgeWrite<'_>,
        loupist_id: &str,
        revision_id: &str,
        cutoff: Option<Cutoff>,
    ) -> crate::knowledge::KnowledgeResult<Self> {
        let input = if let Some(cutoff) = cutoff {
            let saved = world_known(write, loupist_id, revision_id, cutoff)?;
            return Ok(Self::from_input(&saved.input, Some(cutoff)));
        } else {
            let (world, _) = storage::world_revision(write.transaction(), loupist_id, revision_id)?;
            storage::input_at(write, loupist_id, world, revision_id, None)?
        };
        Ok(Self::from_input(&input, None))
    }

    fn from_input(input: &KnownInput, cutoff: Option<Cutoff>) -> Self {
        Self {
            corrections: input.projection.corrections.clone(),
            world_record_id: input.world_record_id.clone(),
            older: Arc::clone(&input.projection.older),
            pruned_links: Arc::clone(&input.projection.pruned_links),
            body: input.body.clone(),
            known: input.projection.known.clone(),
            first_read: input.first_read.clone(),
            cutoff,
        }
    }

    /// The keep-current marks the user had made by `until_ms` and the cutoff.
    fn kept(&self, until_ms: i64) -> BTreeMap<String, String> {
        self.corrections
            .iter()
            .filter_map(|(id, made)| {
                let standing = world_corrections::standing(made, |at_ms| {
                    at_ms <= until_ms && self.cutoff.is_none_or(|c| c.recorded(at_ms))
                });
                Some((id.clone(), standing.keep_current?.pair))
            })
            .collect()
    }

    /// A span the cutoff knows and this Loupist had read by `until_ms`. A span
    /// with no live episode (a legacy shell) counts as read throughout.
    fn read_by(&self, span: &str, until_ms: i64) -> bool {
        self.known.contains_key(span) && self.first_read.get(span).is_none_or(|at| *at <= until_ms)
    }

    fn publication_of(&self, span: &str) -> Option<&TimePoint> {
        self.known.get(span)?.publication.as_ref()
    }

    /// For each of `claims`, the first reading after which every later
    /// reading still shows the ending the last one shows.
    fn recorded_since(&self, claims: &BTreeSet<String>) -> BTreeMap<String, i64> {
        let moments: BTreeSet<i64> = self
            .known
            .keys()
            .filter_map(|span| self.first_read.get(span).copied())
            .chain(
                self.corrections
                    .values()
                    .flatten()
                    .map(|made| made.at_ms)
                    .filter(|ms| self.cutoff.is_none_or(|c| c.recorded(*ms))),
            )
            .chain(
                self.older
                    .values()
                    .flat_map(|h| &h.passages)
                    .filter_map(|p| p.recorded),
            )
            .collect();
        let last = self.at(i64::MAX);
        let shown_end = |shown: &BTreeMap<String, Shown>, id: &str| {
            shown
                .get(id)
                .and_then(|shown| shown.end.as_ref())
                .map(|end| (end.end.clone(), end.span.clone()))
        };
        let mut since = BTreeMap::new();
        for moment in moments {
            let shown = self.at(moment);
            for id in claims {
                let end = shown_end(&shown, id);
                if end.is_some() && end == shown_end(&last, id) {
                    since.entry(id.clone()).or_insert(moment);
                } else {
                    since.remove(id);
                }
            }
        }
        since
    }

    fn accepted_by(&self, claim: &str, span: &str, until_ms: i64) -> bool {
        self.read_by(span, until_ms)
            && self
                .older
                .get(claim)
                .and_then(|history| {
                    history
                        .passages
                        .iter()
                        .find(|p| p.span == span && p.passage.is_some())
                })
                .and_then(|p| p.recorded)
                .is_none_or(|at| at <= until_ms)
    }

    /// Every claim visible after the readings up to `until_ms`.
    pub(crate) fn at(&self, until_ms: i64) -> BTreeMap<String, Shown> {
        self.with_kept(until_ms, &self.kept(until_ms))
    }

    fn with_kept(&self, until_ms: i64, kept: &BTreeMap<String, String>) -> BTreeMap<String, Shown> {
        let known: BTreeMap<String, KnownWitness> = self
            .known
            .iter()
            .filter(|(span, _)| self.read_by(span, until_ms))
            .map(|(span, witness)| (span.clone(), witness.clone()))
            .collect();
        let spans: BTreeSet<String> = known.keys().cloned().collect();
        let visible: BTreeSet<String> = self
            .body
            .claims
            .iter()
            .filter(|claim| {
                claim
                    .evidence
                    .iter()
                    .any(|binding| self.accepted_by(&claim.id, &binding.span_id, until_ms))
                    || self.older.get(&claim.id).is_some_and(|h| {
                        h.membership_by.is_some_and(|at| at <= until_ms)
                            || h.passages.iter().any(|p| {
                                p.passage.is_some()
                                    && self.accepted_by(&claim.id, &p.span, until_ms)
                            })
                    })
            })
            .map(|claim| claim.id.clone())
            .collect();
        let mut temporal = dated_temporal(
            &self.body,
            &visible,
            &known,
            &self.older,
            &self.pruned_links,
            Some(until_ms),
            kept,
        );
        let mut shown = BTreeMap::new();
        for claim in self
            .body
            .claims
            .iter()
            .filter(|claim| visible.contains(&claim.id))
        {
            let mut claim = claim.clone();
            claim
                .evidence
                .retain(|b| self.accepted_by(&claim.id, &b.span_id, until_ms));
            restore_visible_passage(&mut claim, &self.older, |p| {
                self.read_by(&p.span, until_ms) && p.recorded.is_none_or(|at| at <= until_ms)
            });
            if let Some(temporal) = temporal.remove(&claim.id) {
                temporal.apply(&mut claim);
            }
            if let Some(cutoff) = self.cutoff {
                claim_as_of(&mut claim, &spans, &visible, cutoff);
            } else {
                claim
                    .evidence
                    .retain(|binding| spans.contains(&binding.span_id));
            }
            let end =
                claim
                    .invalid_at
                    .clone()
                    .map(|end| crate::knowledge::world_changes::ShownEnd {
                        end,
                        by: claim.qualifier(SUPERSEDED_BY_CLAIM).map(str::to_owned),
                        basis: claim.qualifier(END_BASIS).unwrap_or("stated").to_owned(),
                        span: claim.qualifier(SUPERSEDED_BY_SPAN).map(str::to_owned),
                    });
            let publication = shown_publication(
                &claim,
                &known,
                self.body.temporal.assertions.get(&claim.id),
                self.older.get(&claim.id),
                Some(until_ms),
            );
            shown.insert(
                claim.id.clone(),
                Shown {
                    end,
                    conflicts: claim
                        .qualifiers
                        .iter()
                        .filter(|qualifier| qualifier.key == CONFLICTS_WITH_CLAIM)
                        .map(|qualifier| qualifier.value.clone())
                        .collect(),
                    evidence: claim
                        .evidence
                        .iter()
                        .map(|binding| binding.span_id.clone())
                        .collect(),
                    publication,
                },
            );
        }
        shown
    }
}

/// Each episode as the World that read only what the cutoff knows wrote it:
/// `None` for a reading of a Source the cutoff does not know, otherwise the
/// claims it added, supported, ended, reopened and set in conflict, from the
/// replayed states before and after it (the same comparison a publication's
/// diff makes). Episodes come in reading order, with their shown dates.
pub(crate) fn episodes_as_of(
    write: &KnowledgeWrite<'_>,
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: impl Into<Option<Cutoff>>,
) -> crate::knowledge::KnowledgeResult<(Replay, crate::knowledge::world_changes::Replayed)> {
    let cutoff = cutoff.into();
    let (replay, readings) = readings_as_of(write, tx, loupist_id, revision_id, cutoff)?;
    let mut replayed = crate::knowledge::world_changes::Replayed::default();
    // An ending a reading established before it took effect: dated when it does,
    // once the cutoff's projection still shows it at the end.
    let mut pending: BTreeMap<String, crate::knowledge::world_changes::ElapsedEnd> =
        BTreeMap::new();
    let last = replay.at(i64::MAX);
    for (episode, known, ends) in &readings {
        replayed.episodes.insert(
            episode.episode_id.clone(),
            known.then(|| episode.changes.clone()),
        );
        for (claim, end) in ends {
            pending.insert(
                claim.clone(),
                crate::knowledge::world_changes::ElapsedEnd {
                    episode: episode.clone(),
                    end: end.clone(),
                    effective_ms: effective_ms(&end.end).unwrap_or(episode.created_at_ms),
                },
            );
        }
    }
    for (claim, item) in pending {
        if last
            .get(&claim)
            .and_then(|shown| shown.end.as_ref())
            .is_some_and(|end| end.end == item.end.end && end.by == item.end.by)
        {
            replayed.elapsed.push(item);
        }
    }
    // A dispute or withdrawal whose witness the cutoff does not know is no row.
    let mut statement = tx.prepare(&crate::knowledge::world_store::read_position::sql(
        tx,
        "SELECT event_id, at_ms, publication_json FROM knowledge_growth_events
         WHERE loupist_id = ?1 AND kind IN ('claim_disputed', 'claim_withdrawn')",
    ))?;
    let transitions = statement
        .query_map([loupist_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    for (event_id, at_ms, publication) in transitions {
        if !transition_visible(write, loupist_id, publication.as_deref(), at_ms, cutoff) {
            replayed.unknown_transitions.insert(event_id);
        }
    }
    let world_record_id = replay.world_record_id.as_str();
    let removed = removed_readings(tx, loupist_id, world_record_id)?;
    replayed.lens = lens_replay(write, tx, loupist_id, cutoff, &replay, &readings, &removed)?;
    Ok((replay, replayed))
}

/// Lens section history under the cutoff (`None` when the head page rolled
/// back is it): the state each section was filed
/// with, then the transitions at each seal after the first reading the cutoff
/// does not know (none when it came after the end of the cutoff day), by the
/// rule the publication follow-ups apply: a section whose cited claim falls (disputed,
/// withdrawn or removed) becomes Contested (Contested wins); one whose cited claim newly ends, and
/// that cites neither its ender, its witness span nor anything published at or
/// after the witness, becomes Superseded.
#[allow(clippy::type_complexity)]
fn lens_replay(
    write: &KnowledgeWrite<'_>,
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    cutoff: Option<Cutoff>,
    replay: &Replay,
    readings: &[(
        crate::knowledge::world_episodes::WorldEpisode,
        bool,
        Vec<(String, crate::knowledge::world_episodes::EpisodeEnd)>,
    )],
    removed: &[(i64, bool)],
) -> crate::knowledge::KnowledgeResult<Option<crate::knowledge::world_changes::LensReplay>> {
    use crate::knowledge::lens_page::SectionState;
    use crate::knowledge::world_changes::{LensReplay, LensTransition};
    let end = cutoff.map_or_else(crate::commands::now_ms, Cutoff::end_ms);
    // Every reading's seal, known or not, with a removed Source's among them.
    let all: Vec<(i64, bool)> = readings
        .iter()
        .map(|(episode, known, _)| (episode.created_at_ms, *known))
        .chain(removed.iter().copied())
        .collect();
    // Until the first reading the cutoff does not know, the World then is the
    // World the cutoff knows, and the stored events are its Lens history.
    let from_ms = all
        .iter()
        .filter(|(at_ms, known)| !known && *at_ms <= end)
        .map(|(at_ms, _)| *at_ms)
        .min();
    let from_ms = match from_ms {
        Some(from_ms) => from_ms,
        None => {
            // A later restatement (master plan 9.10) can return a section to
            // Current, and that return is no dated event. When a reading by the
            // cutoff withdrew an ending, the page as it stood is the head page
            // rolled back (`read_lens_page_as_of` without a replay); otherwise
            // the dated events, after each section's filed state, are exact.
            let reopen_by_end = readings.iter().any(|(episode, _, _)| {
                episode.created_at_ms <= end && !episode.changes.reopened.is_empty()
            });
            if reopen_by_end {
                return Ok(None);
            }
            end.saturating_add(1)
        }
    };
    let sections = write.lens_sections_for_replay(loupist_id, end)?;
    // A filing stores its starting state in the page, without a feed event.
    // An already disputed or withdrawn basis takes precedence over an ending.
    let claims: BTreeMap<_, _> = replay
        .body
        .claims
        .iter()
        .map(|claim| (claim.id.as_str(), claim))
        .collect();
    let filed_contests = |section: &crate::knowledge::world_changes::ReplaySection,
                          shown: &BTreeMap<String, Shown>|
     -> crate::knowledge::KnowledgeResult<Vec<String>> {
        let mut fallen = BTreeSet::new();
        for id in section.claims.iter().filter(|id| shown.contains_key(*id)) {
            let Some(claim) = claims.get(id.as_str()) else {
                continue;
            };
            let status =
                write.corrected_status_known_by(loupist_id, claim, &mut |publication, at_ms| {
                    at_ms <= section.filed_at_ms
                        && transition_visible(write, loupist_id, publication, at_ms, cutoff)
                })?;
            if status.is_some_and(|status| status != crate::knowledge::ClaimStatus::Active) {
                fallen.insert(id.clone());
            }
        }
        Ok(fallen.into_iter().collect())
    };
    let mut filed = Vec::new();
    let mut filed_states = Vec::with_capacity(sections.len());
    for section in &sections {
        let then = replay.at(section.filed_at_ms);
        let fallen = filed_contests(section, &then)?;
        let contested = !fallen.is_empty();
        let ids = if contested {
            fallen
        } else {
            stale_claims(section, &then, None, section.filed_at_ms, replay)
        };
        let mut state = SectionState::Current;
        if !ids.is_empty() {
            state = crate::knowledge::world_changes::apply_section_transition(
                state,
                contested,
                section.filed_at_ms,
                ids.clone(),
            );
            filed.push(LensTransition {
                record_id: section.record_id.clone(),
                title: section.title.clone(),
                key: section.key.clone(),
                at_ms: section.filed_at_ms,
                contested,
                claim_ids: ids,
                filed: true,
            });
        }
        filed_states.push(state);
    }
    let stored = LensReplay {
        from_ms,
        transitions: filed,
    };
    let mut states = Vec::with_capacity(sections.len());
    for section in &sections {
        states.push(stored.state_at(tx, &section.record_id, &section.key, from_ms - 1)?);
    }
    // The follow-ups run at a seal: the known readings. An end that takes
    // effect between two seals is met at the next one, as the seal's own
    // reconciliation of effective ends meets it.
    let mut seals: BTreeSet<i64> = all
        .iter()
        .filter(|(at_ms, known)| *known && *at_ms >= from_ms && *at_ms <= end)
        .map(|(at_ms, _)| *at_ms)
        .collect();
    let mut moments = seals.clone();
    moments.extend(
        sections
            .iter()
            .map(|section| section.filed_at_ms)
            .filter(|at| *at >= from_ms && *at <= end),
    );
    // Claims that fell (disputed, withdrawn or removed) at each moment, by a
    // transition whose witness the cutoff knows: what contests a section.
    let mut fallen: BTreeMap<i64, BTreeSet<String>> = BTreeMap::new();
    {
        let mut statement = tx.prepare(&crate::knowledge::world_store::read_position::sql(
            tx,
            "SELECT at_ms, subject_id, publication_json FROM knowledge_growth_events
             WHERE loupist_id = ?1 AND kind IN ('claim_disputed', 'claim_withdrawn')
               AND at_ms >= ?2 AND at_ms <= ?3 AND subject_id IS NOT NULL",
        ))?;
        let rows = statement
            .query_map(rusqlite::params![loupist_id, from_ms, end], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (at_ms, claim, publication) in rows {
            if transition_visible(write, loupist_id, publication.as_deref(), at_ms, cutoff) {
                fallen.entry(at_ms).or_default().insert(claim);
            }
        }
    }
    moments.extend(fallen.keys().copied());
    seals.extend(fallen.keys().copied());
    // When each claim first fell by a transition the cutoff knows: a claim no
    // longer active has no effective end to meet.
    let mut fell_at: BTreeMap<String, i64> = BTreeMap::new();
    {
        let mut statement = tx.prepare(&crate::knowledge::world_store::read_position::sql(
            tx,
            "SELECT at_ms, subject_id, publication_json FROM knowledge_growth_events
             WHERE loupist_id = ?1 AND kind IN ('claim_disputed', 'claim_withdrawn')
               AND subject_id IS NOT NULL",
        ))?;
        let rows = statement
            .query_map(rusqlite::params![loupist_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (at_ms, claim, publication) in rows {
            if transition_visible(write, loupist_id, publication.as_deref(), at_ms, cutoff) {
                let first = fell_at.entry(claim).or_insert(at_ms);
                *first = (*first).min(at_ms);
            }
        }
    }
    let mut transitions = stored.transitions;
    // Newly reached is since the last seal: before `from_ms`, the last known
    // reading the stored history ran.
    let mut last_seal = all
        .iter()
        .filter(|(at_ms, known)| *known && *at_ms < from_ms)
        .map(|(at_ms, _)| *at_ms)
        .max()
        .unwrap_or(-1);
    let mut before = replay.at(last_seal);
    for at_ms in moments {
        let after = replay.at(at_ms);
        let seal = seals.contains(&at_ms);
        for ((section, state), filed_state) in
            sections.iter().zip(states.iter_mut()).zip(&filed_states)
        {
            if section.filed_at_ms > at_ms {
                continue;
            }
            if section.filed_at_ms == at_ms {
                *state = filed_state.clone();
                continue;
            }
            if !seal {
                continue;
            }
            // Ended by now and not at the last seal.
            let stale = stale_claims(section, &after, Some((&before, last_seal)), at_ms, replay);
            // A seal first meets the ends that took effect since the last one,
            // of claims still active (`reconcile_effective_ends`), then contests
            // for the claims that fell, then supersedes for the ends this
            // reading stated, unless contested.
            let (elapsed, stated): (Vec<String>, Vec<String>) = stale
                .into_iter()
                .partition(|id| before.get(id).is_some_and(|shown| shown.end.is_some()));
            let elapsed: Vec<String> = elapsed
                .into_iter()
                .filter(|id| fell_at.get(id).is_none_or(|fell| *fell >= at_ms))
                .collect();
            let supersede = |state: &mut SectionState,
                             transitions: &mut Vec<LensTransition>,
                             claims: Vec<String>| {
                if matches!(state, SectionState::Contested { .. }) {
                    return;
                }
                let claims = newly_attached(state, false, claims);
                if claims.is_empty() {
                    return;
                }
                *state = crate::knowledge::world_changes::apply_section_transition(
                    std::mem::replace(state, SectionState::Current),
                    false,
                    at_ms,
                    claims.clone(),
                );
                transitions.push(LensTransition {
                    record_id: section.record_id.clone(),
                    title: section.title.clone(),
                    key: section.key.clone(),
                    at_ms,
                    contested: false,
                    claim_ids: claims,
                    filed: false,
                });
            };
            supersede(state, &mut transitions, elapsed);
            // A cited claim that falls contests the section.
            let conflicted: Vec<String> = section
                .claims
                .iter()
                .filter(|id| {
                    fallen
                        .get(&at_ms)
                        .is_some_and(|claims| claims.contains(*id))
                })
                .cloned()
                .collect();
            // A transition names only the claims it newly attaches, so a later
            // claim in the section does not repeat an earlier claim's alert.
            let conflicted = newly_attached(state, true, conflicted);
            if !conflicted.is_empty() {
                *state = crate::knowledge::world_changes::apply_section_transition(
                    std::mem::replace(state, SectionState::Current),
                    true,
                    at_ms,
                    conflicted.clone(),
                );
                transitions.push(LensTransition {
                    record_id: section.record_id.clone(),
                    title: section.title.clone(),
                    key: section.key.clone(),
                    at_ms,
                    contested: true,
                    claim_ids: conflicted,
                    filed: false,
                });
            }
            supersede(state, &mut transitions, stated);
        }
        if seal {
            before = after;
            last_seal = at_ms;
        }
    }
    Ok(Some(LensReplay {
        from_ms,
        transitions,
    }))
}

/// Of `claims`, those a Contested (or Superseded) transition would newly
/// attach to a section in `state`.
fn newly_attached(
    state: &crate::knowledge::lens_page::SectionState,
    contested: bool,
    claims: Vec<String>,
) -> Vec<String> {
    use crate::knowledge::lens_page::SectionState;
    let attached: &[String] = match (contested, state) {
        (true, SectionState::Contested { claim_ids, .. })
        | (false, SectionState::Superseded { claim_ids, .. }) => claim_ids,
        _ => &[],
    };
    claims
        .into_iter()
        .filter(|id| !attached.contains(id))
        .collect()
}

/// The claims a section cites that have ended by `at_ms` in `after`, newly
/// since `before` (the World at the last seal, and when; a filing has none),
/// and that the section does not answer: it cites neither the ender, the
/// witness span nor anything published after the witness.
fn stale_claims(
    section: &crate::knowledge::world_changes::ReplaySection,
    after: &BTreeMap<String, Shown>,
    before: Option<(&BTreeMap<String, Shown>, i64)>,
    at_ms: i64,
    replay: &Replay,
) -> Vec<String> {
    let ended = |shown: Option<&Shown>, at_ms: i64| {
        let at = crate::knowledge::TimePoint::from_unix_ms(at_ms);
        shown
            .and_then(|shown| shown.end.as_ref())
            .filter(|end| end.end.end_reached(&at))
            .cloned()
    };
    section
        .claims
        .iter()
        .filter(|id| {
            let Some(end) = ended(after.get(*id), at_ms) else {
                return false;
            };
            if before.is_some_and(|(before, then)| ended(before.get(*id), then).is_some()) {
                return false;
            }
            let witnessed = end
                .span
                .as_deref()
                .and_then(|span| replay.publication_of(span));
            let answered = end
                .by
                .as_ref()
                .is_some_and(|by| section.claims.contains(by))
                || end
                    .span
                    .as_ref()
                    .is_some_and(|span| section.spans.iter().any(|(cited, _)| cited == span))
                || witnessed.is_some_and(|witnessed| {
                    section
                        .claims
                        .iter()
                        .filter(|other| *other != *id)
                        .filter_map(|other| {
                            after
                                .get(other)
                                .and_then(|shown| shown.publication.as_ref())
                        })
                        .chain(
                            section
                                .spans
                                .iter()
                                .filter_map(|(_, published)| published.as_ref()),
                        )
                        .any(|published| {
                            witnessed.compare_at_common_precision(published)
                                == Some(std::cmp::Ordering::Less)
                        })
                });
            !answered
        })
        .cloned()
        .collect()
}

/// The first moment an end counts as reached on the user's calendar: an
/// instant at itself, a date at the start of that day, a month or year at its start.
fn effective_ms(end: &crate::knowledge::TimePoint) -> Option<i64> {
    let value = end.value.as_deref()?;
    if end.precision == TimePrecision::Instant {
        return chrono::DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|at| at.timestamp_millis());
    }
    let day = match end.precision {
        TimePrecision::Month => {
            NaiveDate::parse_from_str(&format!("{}-01", value.get(..7)?), "%Y-%m-%d").ok()?
        }
        TimePrecision::Year => NaiveDate::from_ymd_opt(value.get(..4)?.parse().ok()?, 1, 1)?,
        _ => NaiveDate::parse_from_str(value.get(..10)?, "%Y-%m-%d").ok()?,
    };
    Some(crate::local_time::start_of_local_day_ms(day))
}

/// The readings in order, each with whether the cutoff knows its Source, its
/// replayed changes, and the ends it established that took effect later.
#[allow(clippy::type_complexity)]
fn readings_as_of(
    write: &KnowledgeWrite<'_>,
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: Option<Cutoff>,
) -> crate::knowledge::KnowledgeResult<(
    Replay,
    Vec<(
        crate::knowledge::world_episodes::WorldEpisode,
        bool,
        Vec<(String, crate::knowledge::world_episodes::EpisodeEnd)>,
    )>,
)> {
    use crate::knowledge::world_episodes::{EndBasis, EpisodeChanges, EpisodeConflict, EpisodeEnd};
    let replay = Replay::load(write, loupist_id, revision_id, cutoff)?;
    let world_record_id = replay.world_record_id.as_str();
    let mut known_sources: BTreeMap<(String, String), bool> = BTreeMap::new();
    let mut before: BTreeMap<String, Shown> = BTreeMap::new();
    let mut previous_read = None;
    let mut previous_kept = BTreeMap::new();
    let mut out = Vec::new();
    let mut unknown_read = false;
    let removed_unknown = removed_readings(tx, loupist_id, world_record_id)?
        .into_iter()
        .filter(|(_, known)| !known)
        .map(|(at_ms, _)| at_ms)
        .min();
    for mut episode in crate::knowledge::world_episodes::recorded_window(
        tx,
        loupist_id,
        world_record_id,
        -1,
        i64::MAX,
    )? {
        // A reading is known when its Source was known by the cutoff.
        let key = (episode.source_record_id.clone(), episode.span_id.clone());
        let known = match known_sources.get(&key) {
            Some(known) => *known,
            None => {
                let shown = cutoff.is_none_or(|cutoff| {
                    source_captures_known(
                        write,
                        loupist_id,
                        &episode.source_record_id,
                        None,
                        Some(&episode.span_id),
                        cutoff,
                    )
                    .unwrap_or(false)
                });
                known_sources.insert(key, shown);
                shown
            }
        };
        if !known {
            unknown_read = true;
            out.push((episode, false, Vec::new()));
            continue;
        }
        if removed_unknown.is_some_and(|at_ms| at_ms < episode.created_at_ms) {
            unknown_read = true;
        }
        let kept = replay.kept(episode.created_at_ms);
        if let Some(previous_at) = previous_read.filter(|_| previous_kept != kept) {
            // A Source only accounts for what its own reading changed. Apply
            // intervening user decisions to the earlier evidence before comparing.
            before = replay.with_kept(previous_at, &kept);
        }
        let after = replay.with_kept(episode.created_at_ms, &kept);
        previous_read = Some(episode.created_at_ms);
        previous_kept = kept;
        if !unknown_read {
            // Nothing the cutoff does not know was read before this: the
            // World then is the full World then, and its diff is the stored one.
            let at = crate::knowledge::TimePoint::from_unix_ms(episode.created_at_ms);
            let later = pending_ends(&before, &after, &at);
            before = after;
            out.push((episode, true, later));
            continue;
        }
        let at = crate::knowledge::TimePoint::from_unix_ms(episode.created_at_ms);
        let ended_by = |shown: Option<&Shown>| {
            shown
                .and_then(|shown| shown.end.as_ref())
                .filter(|end| end.end.end_reached(&at))
                .cloned()
        };
        let mut changes = EpisodeChanges::default();
        let mut later = Vec::new();
        for (id, shown) in &after {
            let earlier = before.get(id);
            if shown.evidence.contains(&episode.span_id) {
                match earlier {
                    None => changes.created.push(id.clone()),
                    Some(earlier) if !earlier.evidence.contains(&episode.span_id) => {
                        changes.supported.push(id.clone())
                    }
                    Some(_) => {}
                }
            }
            if let Some(end) = ended_by(Some(shown)) {
                if ended_by(earlier).is_none() {
                    changes.ended.push(EpisodeEnd {
                        claim: id.clone(),
                        by: end.by.clone(),
                        end: end.end.clone(),
                        basis: if end.basis == "reference" {
                            EndBasis::Reference
                        } else {
                            EndBasis::Stated
                        },
                    });
                }
            } else if ended_by(earlier).is_some() {
                changes.reopened.push(id.clone());
            }

            for partner in &shown.conflicts {
                if earlier.is_none_or(|earlier| !earlier.conflicts.contains(partner)) {
                    changes.conflicts.push(EpisodeConflict {
                        claim: id.clone(),
                        with: partner.clone(),
                    });
                }
            }
        }
        later.extend(pending_ends(&before, &after, &at));
        episode.changes = changes;
        before = after;
        out.push((episode, true, later));
    }
    Ok((replay, out))
}

/// Every reading of a Source a Memory reset removed, with whether the cutoff
/// knows that Source. Episode reads leave them out, yet the stored diffs after
/// such a reading are those of a World that read it, and its seal ran the
/// follow-ups.
fn removed_readings(
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    world_record_id: &str,
) -> crate::knowledge::KnowledgeResult<Vec<(i64, bool)>> {
    let controls = crate::knowledge::memory_controls::load(tx, loupist_id)?;
    let mut statement = tx.prepare(&crate::knowledge::world_store::read_position::sql(
        tx,
        "SELECT created_at_ms FROM knowledge_world_episodes
         WHERE loupist_id = ?1 AND world_record_id = ?2 AND backfilled = 0
           AND source_record_id = ?3",
    ))?;
    let mut out = Vec::new();
    for record_id in &controls.removed {
        let times = statement
            .query_map(
                rusqlite::params![loupist_id, world_record_id, record_id],
                |row| row.get::<_, i64>(0),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        if times.is_empty() {
            continue;
        }
        out.extend(times.into_iter().map(|at_ms| (at_ms, false)));
    }
    Ok(out)
}

/// Whether the cutoff knows a dispute or withdrawal: by its witness Source,
/// as every reader decides a Source, or by the day it was recorded when no
/// Source wrote it. `publication` is the growth event's.
pub(crate) fn transition_known(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    publication: Option<&str>,
    at_ms: i64,
    cutoff: Cutoff,
) -> bool {
    transition_visible(write, loupist_id, publication, at_ms, Some(cutoff))
}

fn transition_visible(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    publication: Option<&str>,
    at_ms: i64,
    cutoff: Option<Cutoff>,
) -> bool {
    let Some(raw) = publication else {
        return cutoff.is_none_or(|day| day.recorded(at_ms));
    };
    let Ok(publication) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    if publication.get("source").is_none_or(Value::is_null) {
        return cutoff.is_none_or(|day| day.recorded(at_ms));
    }
    crate::knowledge::world_changes::transition_capture(
        write.transaction(),
        loupist_id,
        &publication,
    )
    .ok()
    .flatten()
    .is_some_and(|facts| facts.known_by(cutoff))
}

/// Ends a reading established that take effect only after it.
fn pending_ends(
    before: &BTreeMap<String, Shown>,
    after: &BTreeMap<String, Shown>,
    at: &crate::knowledge::TimePoint,
) -> Vec<(String, crate::knowledge::world_episodes::EpisodeEnd)> {
    use crate::knowledge::world_episodes::{EndBasis, EpisodeEnd};
    let mut later = Vec::new();
    for (id, shown) in after {
        let Some(end) = shown
            .end
            .as_ref()
            .filter(|end| end.end.value.is_some() && !end.end.at_or_before(at))
        else {
            continue;
        };
        let new = before
            .get(id)
            .and_then(|earlier| earlier.end.as_ref())
            .is_none_or(|old| old.end != end.end || old.by != end.by);
        if new {
            later.push((
                id.clone(),
                EpisodeEnd {
                    claim: id.clone(),
                    by: end.by.clone(),
                    end: end.end.clone(),
                    basis: if end.basis == "reference" {
                        EndBasis::Reference
                    } else {
                        EndBasis::Stated
                    },
                },
            ));
        }
    }
    later
}

/// Lineage under a cutoff: the readings the cutoff knows, in order, and after
/// each reading that can move the claim's ending, the same projection the World
/// read uses, limited to what had been read by then. That is the history of a
/// World that read only those Sources.
pub(crate) fn lineage_as_of(
    write: &KnowledgeWrite<'_>,
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    revision_id: &str,
    claim_id: &str,
    cutoff: impl Into<Option<Cutoff>>,
) -> crate::knowledge::KnowledgeResult<Option<Value>> {
    crate::knowledge::world_store::read_position::at(
        write.transaction(),
        loupist_id,
        revision_id,
        || {
            let cutoff = cutoff.into();
            let (replay, episodes) = readings_as_of(write, tx, loupist_id, revision_id, cutoff)?;
            if !replay.at(i64::MAX).contains_key(claim_id) {
                return Ok(None);
            }
            let mut shown_episodes = Vec::new();
            for (mut episode, known, _) in episodes {
                if !known {
                    continue;
                }
                // The date the line returns is the capture's current publication
                // (a paste correction can move May back to January). The episode's
                // stored date is not that date, and a later stored date must not
                // enter an earlier history.
                let Ok(source) = write.owned_record(loupist_id, &episode.source_record_id) else {
                    continue;
                };
                let Some(source_revision_id) =
                    crate::knowledge::world_store::read_position::source_at(tx, &source.record_id)?
                else {
                    continue;
                };
                let shown = crate::knowledge::world_changes::span_publication(
                    tx,
                    &source_revision_id,
                    &episode.span_id,
                )?;
                let returned = shown;
                if returned.as_ref().is_some_and(|time| {
                    time.value.is_some() && cutoff.is_some_and(|c| !c.published(Some(time)))
                }) {
                    continue;
                }
                episode.source_revision_id = source_revision_id;
                episode.publication_time = returned;
                shown_episodes.push(episode);
            }
            // Every known reading can move an ending: pass them all.
            let moves: BTreeSet<String> = shown_episodes
                .iter()
                .map(|episode| episode.episode_id.clone())
                .collect();
            let world_id = replay.world_record_id.as_str();
            let accepted = crate::knowledge::world_episodes::claim_readings(
                tx,
                loupist_id,
                world_id,
                &replay.body,
                claim_id,
            )?;
            let lineage = crate::knowledge::world_changes::claim_lineage_replayed(
                tx,
                claim_id,
                &shown_episodes,
                &moves,
                &accepted,
                |until_ms| {
                    Ok(replay
                        .at(until_ms)
                        .into_iter()
                        .filter_map(|(id, shown)| shown.end.map(|end| (id, end)))
                        .collect())
                },
            )?;
            Ok(Some(lineage))
        },
    )
}

#[derive(Clone, Default)]
struct TemporalView {
    ending: Option<Ending>,
    conflicts: BTreeSet<String>,
    reopened: Option<Reopened>,
    lapsed: Vec<Lapse>,
    /// The user's keep-current mark withdrew a reference ending here.
    kept_withdrew: bool,
}

impl TemporalView {
    fn apply(self, claim: &mut GraphClaim) -> bool {
        let unchanged_end = self.ending.as_ref().is_some_and(|ending| {
            claim.invalid_at.as_ref() == Some(&ending.time)
                && claim.qualifier(SUPERSEDED_BY_SPAN) == Some(ending.span.as_str())
        });
        if !unchanged_end {
            claim.expired_at = None;
        }
        claim
            .qualifiers
            .retain(|item| !is_temporal_qualifier(&item.key));
        let mut qualifiers = Vec::new();
        let push = |items: &mut Vec<Qualifier>, key: &str, value: String| {
            items.push(Qualifier {
                key: key.into(),
                value,
            });
        };
        claim.invalid_at = self.ending.map(|ending| {
            let basis = match ending.basis {
                crate::knowledge::world_episodes::EndBasis::Reference => "reference",
                crate::knowledge::world_episodes::EndBasis::Stated => "stated",
            };
            push(&mut qualifiers, END_BASIS, basis.into());
            push(&mut qualifiers, SUPERSEDED_BY_SPAN, ending.span);
            if let Some(by) = ending.by {
                push(&mut qualifiers, SUPERSEDED_BY_CLAIM, by);
            }
            ending.time
        });
        for partner in self.conflicts.into_iter().take(4) {
            push(&mut qualifiers, CONFLICTS_WITH_CLAIM, partner);
        }
        for (key, value) in reopening_qualifiers(self.reopened.as_ref(), &self.lapsed) {
            push(&mut qualifiers, key, value);
        }
        let available = world_corrections::MAX_QUALIFIERS.saturating_sub(qualifiers.len());
        let fits = claim.qualifiers.len() <= available
            && qualifiers.len() <= world_corrections::MAX_QUALIFIERS;
        claim.qualifiers.truncate(available);
        claim.qualifiers.extend(qualifiers);
        fits
    }
}

struct EarlierAssertions {
    // Latest possible reading of an unresolved supporting Source, when every
    // candidate is admitted. This establishes presence without choosing a span.
    membership_by: Option<i64>,
    passages: Vec<crate::knowledge::world_episodes::SupportingPassage>,
    days: Vec<(TimePoint, Option<i64>)>,
    uncertain: BTreeMap<String, Vec<AssertionWitness>>,
}
type OlderSupport = BTreeMap<String, EarlierAssertions>;

/// Resolve support outside the display cap only for assertions that can have
/// missing bindings. These passages supply temporal decisions without adding
/// model-visible citations to the selected revision.
fn older_support(
    write: &KnowledgeWrite<'_>,
    (loupist_id, world_id): (&str, &str),
    body: &WorldSnapshotBody,
    known: &mut BTreeMap<String, KnownWitness>,
    cutoff: Option<Cutoff>,
    removed: &BTreeSet<String>,
    multi_chunk: &BTreeSet<String>,
) -> crate::knowledge::KnowledgeResult<OlderSupport> {
    let mut hidden =
        crate::knowledge::memory_controls::load(write.transaction(), loupist_id)?.removed;
    hidden.extend(removed.iter().cloned());
    let removed = &hidden;
    let mut older = BTreeMap::new();
    let mut deliveries = None;
    let mut single_omissions = BTreeMap::new();
    for claim in &body.claims {
        let Some(s) = body.temporal.assertions.get(&claim.id) else {
            continue;
        };
        if claim.evidence.len() < 32
            && s.uncertain.is_empty()
            && s.source_ids.len() <= claim.evidence.len()
            && s.days.len() <= claim.evidence.len()
            && !claim
                .evidence
                .iter()
                .any(|b| multi_chunk.contains(&b.span_id))
        {
            continue;
        }
        let retained = s.source_ids.difference(removed).cloned().collect();
        if deliveries.is_none() {
            deliveries = Some(crate::knowledge::world_episodes::delivered_support(
                write.transaction(),
                loupist_id,
                world_id,
                body,
                removed,
            )?);
        }
        let mut passages = crate::knowledge::world_episodes::assertion_passages(
            write.transaction(),
            loupist_id,
            world_id,
            (claim, s),
            &retained,
            deliveries
                .as_ref()
                .and_then(|d| d.get(&claim.id))
                .map(Vec::as_slice)
                .unwrap_or_default(),
            claim.evidence.iter().any(|b| {
                b.role == crate::knowledge::BindingRole::ExtractedFrom
                    && known.contains_key(&b.span_id)
            }),
        )?;
        let mut confirmed: BTreeSet<_> = passages
            .iter()
            .filter(|p| !p.possible_only)
            .map(|p| p.source.clone())
            .collect();
        confirmed.extend(
            claim
                .evidence
                .iter()
                .filter_map(|b| known.get(&b.span_id))
                .map(|w| w.source_record.clone()),
        );
        let admitted = |p: &crate::knowledge::world_episodes::SupportingPassage| {
            cutoff.is_none_or(
                |c| match p.publication.as_ref().filter(|t| t.value.is_some()) {
                    Some(t) => c.published(Some(t)),
                    None => p.user && c.recorded(p.received),
                },
            )
        };
        // A proved repeat on this Source is one possible first acceptance.
        // Retain its earlier alternatives unless the receipt counts rule out
        // a second omitted acceptance. A proved later span alone cannot.
        let possible: BTreeSet<_> = passages
            .iter()
            .filter(|p| p.possible_only)
            .map(|p| p.source.clone())
            .collect();
        let mut unresolved = possible.clone();
        for source in possible.intersection(&confirmed) {
            if !single_omissions.contains_key(source) {
                let fixed = crate::knowledge::world_episodes::single_omissions(
                    write.transaction(),
                    loupist_id,
                    world_id,
                    source,
                    body,
                )?;
                single_omissions.insert(source.clone(), fixed);
            }
            if single_omissions[source].contains(&claim.id) {
                unresolved.remove(source);
            }
        }
        let mut uncertain = BTreeMap::<String, Vec<AssertionWitness>>::new();
        let mut membership = BTreeMap::<String, Option<i64>>::new();
        for p in passages.iter().filter(|p| unresolved.contains(&p.source)) {
            if s.uncertain.contains_key(&p.source) {
                let bound = membership.entry(p.source.clone()).or_insert(Some(i64::MIN));
                *bound = bound
                    .zip(p.recorded)
                    .filter(|_| admitted(p))
                    .map(|(a, b)| a.max(b));
            }
            uncertain
                .entry(p.source.clone())
                .or_default()
                .push(AssertionWitness {
                    span: p.span.clone(),
                    publication: p.publication.clone(),
                });
        }
        passages.retain(|p| !p.possible_only && admitted(p));
        for p in &passages {
            known.insert(
                p.span.clone(),
                KnownWitness {
                    source_record: p.source.clone(),
                    publication: p.publication.clone(),
                },
            );
        }
        let mut days = if s
            .days
            .iter()
            .any(|d| !passages.iter().any(|p| p.publication.as_ref() == Some(d)))
        {
            crate::knowledge::world_episodes::surviving_days(
                write.transaction(),
                loupist_id,
                world_id,
                s,
                removed,
            )?
        } else {
            Vec::new()
        };
        days.retain(|(d, _)| cutoff.is_none_or(|c| c.published(Some(d))));
        older.insert(
            claim.id.clone(),
            EarlierAssertions {
                membership_by: membership.into_values().flatten().min(),
                passages,
                days,
                uncertain,
            },
        );
    }
    Ok(older)
}

/// Restore a navigable citation when all the bounded display slots are
/// outside this view. Only a host-accepted reading supplies a chunk.
fn restore_visible_passage(
    claim: &mut GraphClaim,
    older: &OlderSupport,
    admitted: impl Fn(&crate::knowledge::world_episodes::SupportingPassage) -> bool,
) {
    if !claim.evidence.is_empty() {
        return;
    }
    if let Some(p) = older.get(&claim.id).and_then(|h| {
        h.passages
            .iter()
            .find(|p| p.passage.is_some() && admitted(p))
    }) {
        claim.evidence.push(crate::knowledge::EvidenceBinding {
            span_id: p.span.clone(),
            role: crate::knowledge::BindingRole::Supports,
            attribution: p.attribution.clone(),
            figure_check: None,
            passage: p.passage,
        });
    }
}

/// Earliest publication of this fact, including accepted passages displaced
/// from display. Only Reset establishes legacy candidate sets.
fn shown_publication(
    claim: &GraphClaim,
    known: &BTreeMap<String, KnownWitness>,
    assertion: Option<&AssertionSources>,
    history: Option<&EarlierAssertions>,
    until: Option<i64>,
) -> Option<TimePoint> {
    let shown = claim
        .evidence
        .iter()
        .filter_map(|b| known.get(&b.span_id)?.publication.as_ref());
    let recovered = assertion.is_some_and(|s| s.recording_recovered || !s.uncertain.is_empty());
    let retained = history
        .into_iter()
        .flat_map(|h| &h.passages)
        .filter(|p| {
            (p.passage.is_some() || recovered)
                && until.is_none_or(|t| p.recorded.is_some_and(|r| r <= t))
        })
        .filter_map(|p| p.publication.as_ref());
    let days = history
        .into_iter()
        .filter(|_| recovered)
        .flat_map(|h| &h.days)
        .filter(|(_, read)| until.is_none_or(|t| read.is_some_and(|r| r <= t)))
        .map(|(d, _)| d);
    let proved = shown
        .chain(retained)
        .chain(days)
        .min_by(|a, b| {
            a.compare_at_common_precision(b)
                .unwrap_or_else(|| a.value.cmp(&b.value))
        })
        .cloned();
    if let Some(assertion) = assertion.filter(|s| !s.uncertain.is_empty()) {
        // The current capture may have been corrected since the Reset.
        let mut candidates = AssertionSources::default();
        if let Some(h) = history {
            candidates.uncertain = h
                .uncertain
                .iter()
                .filter(|(id, _)| assertion.uncertain.contains_key(*id))
                .map(|(id, alternatives)| (id.clone(), alternatives.clone()))
                .collect();
        } else {
            candidates.uncertain = assertion.uncertain.clone();
        }
        return candidates.first_publication(proved, None);
    }
    proved
}

fn dated_temporal(
    body: &WorldSnapshotBody,
    visible: &BTreeSet<String>,
    known: &BTreeMap<String, KnownWitness>,
    older: &OlderSupport,
    pruned_links: &BTreeSet<String>,
    until: Option<i64>,
    kept: &BTreeMap<String, String>,
) -> BTreeMap<String, TemporalView> {
    temporal_view_with(body, visible, known, pruned_links, kept, |claim, stored| {
        let bindings = claim
            .evidence
            .iter()
            .map(|b| b.span_id.as_str())
            .chain(stored.witness.iter().map(|w| w.span.as_str()))
            .chain(
                older
                    .get(&claim.id)
                    .into_iter()
                    .flat_map(|h| &h.passages)
                    .filter(|p| until.is_none_or(|at| p.recorded.is_none_or(|t| t <= at)))
                    .map(|p| p.span.as_str()),
            );
        let bindings = bindings.filter(|span| {
            until.is_none_or(|at| {
                !older.get(&claim.id).is_some_and(|h| {
                    h.passages.iter().any(|p| {
                        p.span == *span && p.passage.is_some() && p.recorded.is_some_and(|t| t > at)
                    })
                })
            })
        });
        let mut asserted = assertion_support(stored, bindings, known);
        if let Some(h) = older.get(&claim.id) {
            // Only a Reset established uncertain ownership. Re-read those
            // alternatives from their live capture, including later date corrections.
            asserted.uncertain = h
                .uncertain
                .iter()
                .filter(|(id, _)| stored.uncertain.contains_key(*id))
                .map(|(id, alternatives)| (id.clone(), alternatives.clone()))
                .collect();
            for (day, read) in &h.days {
                if until.is_none_or(|at| read.is_some_and(|last| last <= at)) {
                    asserted.add_day(day);
                }
            }
        }
        asserted
    })
}

fn assertion_support<'a>(
    stored: &AssertionSources,
    bindings: impl Iterator<Item = &'a str>,
    spans: &BTreeMap<String, KnownWitness>,
) -> AssertionSources {
    let mut sources = AssertionSources {
        reading_identity: stored.reading_identity.clone(),
        recording_recovered: stored.recording_recovered,
        uncertain: stored.uncertain.clone(),
        stated: stored
            .stated
            .clone()
            .filter(|stated| spans.contains_key(&stated.witness.span)),
        ..Default::default()
    };
    for span in bindings {
        if let Some(witness) = spans.get(span) {
            sources.source_ids.insert(witness.source_record.clone());
            // An older claim stored no days: its witness's day alone.
            if let Some(day) = witness
                .publication
                .as_ref()
                .filter(|_| !stored.days.is_empty())
            {
                sources.add_day(day);
            }
            let candidate = AssertionWitness {
                span: span.into(),
                publication: witness.publication.clone(),
            };
            if sources
                .witness
                .as_ref()
                .is_none_or(|old| witness_order(&candidate, old).is_lt())
            {
                sources.witness = Some(candidate);
            }
        }
    }
    sources
}

/// Re-evaluate retained resolver selections among the assertions known that
/// day: each claim's assertions are only the spans in `spans`, its publication
/// days only theirs, and a pair's witnesses only those `spans` holds, so the
/// pair rule sees what a World that read only those Sources would store. A
/// later filing may have displaced an ending that was visible at the cutoff.
fn temporal_view(
    body: &WorldSnapshotBody,
    visible: &BTreeSet<String>,
    spans: &BTreeMap<String, KnownWitness>,
    kept: &BTreeMap<String, String>,
) -> BTreeMap<String, TemporalView> {
    dated_temporal(
        body,
        visible,
        spans,
        &BTreeMap::new(),
        &BTreeSet::new(),
        None,
        kept,
    )
}

fn temporal_view_with(
    body: &WorldSnapshotBody,
    visible: &BTreeSet<String>,
    spans: &BTreeMap<String, KnownWitness>,
    pruned_links: &BTreeSet<String>,
    kept: &BTreeMap<String, String>,
    project: impl Fn(&GraphClaim, &AssertionSources) -> AssertionSources,
) -> BTreeMap<String, TemporalView> {
    let mut effects = PairEffects::<String>::default();
    let mut viewed = BTreeSet::<String>::new();
    let mut kept_withdrew = BTreeSet::new();
    let assertions: BTreeMap<_, _> = body
        .claims
        .iter()
        .filter(|claim| visible.contains(&claim.id))
        .filter_map(|claim| {
            let stored = body.temporal.assertions.get(&claim.id)?;
            let [left, right] = claim.endpoints.as_slice() else {
                return None;
            };
            let mut sources = project(claim, stored);
            sources.kept_current = kept.get(&claim.id).cloned();
            if stored.stated.is_some() {
                viewed.insert(claim.id.clone());
                if let Some(stated) = &sources.stated {
                    effects.consider(&claim.id, Ending::stated(stated));
                }
            }
            Some((
                claim.id.as_str(),
                (claim, [&left.node_id[..], &right.node_id[..]], sources),
            ))
        })
        .collect();
    viewed.extend(
        pruned_links
            .iter()
            .filter(|id| assertions.contains_key(id.as_str()))
            .cloned(),
    );
    for link in &body.temporal.links {
        for id in [&link.left, &link.right] {
            if assertions.contains_key(id.as_str()) {
                viewed.insert(id.clone());
            }
        }
        let known = |witness: &Option<AssertionWitness>| {
            witness
                .as_ref()
                .is_some_and(|witness| spans.contains_key(&witness.span))
        };
        if !known(&link.selected_by)
            && !known(&link.same_assertion_by)
            && !link
                .reaffirmed_by
                .iter()
                .any(|w| spans.contains_key(&w.span))
        {
            continue;
        }
        let Some((left, left_endpoints, left_sources)) = assertions.get(link.left.as_str()) else {
            continue;
        };
        let Some((right, right_endpoints, right_sources)) = assertions.get(link.right.as_str())
        else {
            continue;
        };
        fn assertion<'a>(
            claim: &'a GraphClaim,
            endpoints: [&'a str; 2],
            assertions: &'a AssertionSources,
        ) -> Assertion<'a> {
            Assertion {
                relation: &claim.relation,
                endpoints,
                valid_at: claim.valid_at.as_ref(),
                assertions,
            }
        }
        let reaffirmed_by: Vec<_> = link
            .reaffirmed_by
            .iter()
            .filter(|witness| spans.contains_key(&witness.span))
            .cloned()
            .collect();
        let selection = PairSelection {
            same_assertion: link.same_assertion
                && (known(&link.same_assertion_by) || !reaffirmed_by.is_empty()),
            reaffirmed_by: &reaffirmed_by,
            kept_current: kept_current((&link.left, left_sources), (&link.right, right_sources)),
        };
        let decide = |selection| {
            decide_pair(
                assertion(left, *left_endpoints, left_sources),
                assertion(right, *right_endpoints, right_sources),
                selection,
            )
        };
        let outcome = decide(selection);
        if selection.kept_current.contains(&true) {
            if let crate::knowledge::PairOutcome::End {
                left: ended,
                basis: crate::knowledge::world_episodes::EndBasis::Reference,
                ..
            } = decide(PairSelection {
                kept_current: [false, false],
                ..selection
            }) {
                if selection.kept_current[usize::from(!ended)]
                    && !matches!(outcome, crate::knowledge::PairOutcome::End { left, .. } if left == ended)
                {
                    kept_withdrew.insert(if ended { &link.left } else { &link.right }.clone());
                }
            }
        }
        effects.record(
            (&link.left, &link.left, left_sources),
            (&link.right, &link.right, right_sources),
            outcome,
        );
    }
    let endings = std::mem::take(&mut effects.endings);
    effects.drop_witnessed_conflicts(
        |id| endings.get(id),
        |id| assertions.get(id.as_str()).map(|(_, _, sources)| sources),
    );
    viewed
        .into_iter()
        .map(|id| {
            let (reopened, lapsed) = effects.take_reopening(&id);
            let view = TemporalView {
                ending: endings.get(&id).cloned(),
                conflicts: effects.conflicts.remove(&id).unwrap_or_default(),
                reopened,
                lapsed,
                kept_withdrew: kept_withdrew.contains(&id),
            };
            (id, view)
        })
        .collect()
}

fn world_known(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    revision_id: &str,
    cutoff: Cutoff,
) -> KnowledgeResult<std::sync::Arc<KnownWorld>> {
    crate::knowledge::world_store::read_position::at(
        write.transaction(),
        loupist_id,
        revision_id,
        || {
            storage::memoized(write, loupist_id, revision_id, cutoff, |world| {
                let input = storage::input_at(write, loupist_id, world, revision_id, Some(cutoff))?;
                let status_events =
                    world_corrections::status_event_claim_ids(write.transaction(), loupist_id)?;
                let world = project_known(&input, cutoff, &mut |claim| match &status_events {
                    None => Ok(None),
                    Some(ids) if !ids.contains(&claim.id) => Ok(Some(claim.status)),
                    Some(_) => write.corrected_status_known_by(
                        loupist_id,
                        claim,
                        &mut |publication, at_ms| {
                            transition_known(write, loupist_id, publication, at_ms, cutoff)
                        },
                    ),
                })?;
                Ok(KnownWorld { input, world })
            })
        },
    )
}

pub(crate) struct ProjectionFacts {
    corrections: BTreeMap<String, Vec<world_corrections::Made>>,
    older: Arc<OlderSupport>,
    pruned_links: Arc<BTreeSet<String>>,
    known: BTreeMap<String, KnownWitness>,
    clocks: BTreeMap<String, Option<i64>>,
}

pub(crate) fn prepare_known(
    write: &KnowledgeWrite<'_>,
    (loupist_id, world_id): (&str, &str),
    body: &mut WorldSnapshotBody,
    facts: &BTreeMap<String, SpanFacts>,
    cutoff: Option<Cutoff>,
    repeated: &BTreeSet<String>,
    load_visible: impl FnOnce(
        &BTreeSet<String>,
        &mut BTreeSet<String>,
        &mut WorldSnapshotBody,
    ) -> KnowledgeResult<()>,
) -> KnowledgeResult<ProjectionFacts> {
    let mut known = known_witnesses(facts, cutoff);
    let older = older_support(
        write,
        (loupist_id, world_id),
        body,
        &mut known,
        cutoff,
        &BTreeSet::new(),
        repeated,
    )?;
    let spans: BTreeSet<_> = known.keys().cloned().collect();
    let mut visible_claims: BTreeSet<_> = body
        .claims
        .iter()
        .filter(|claim| {
            claim
                .evidence
                .iter()
                .any(|binding| spans.contains(&binding.span_id))
                || older.get(&claim.id).is_some_and(|h| {
                    h.membership_by.is_some() || h.passages.iter().any(|p| p.passage.is_some())
                })
        })
        .map(|claim| claim.id.clone())
        .collect();
    // A proved older passage can establish an inline binding on another
    // claim. Fetch complete table objects after both paths establish visibility.
    load_visible(&spans, &mut visible_claims, body)?;
    let mut ticks = BTreeMap::new();
    let clocks = if cutoff.is_some() {
        let exact_clocks: bool = write.transaction().query_row(
            &crate::knowledge::world_store::read_position::sql(
                write.transaction(),
                "SELECT EXISTS(
        SELECT 1 FROM knowledge_world_episodes WHERE loupist_id=?1 AND world_record_id=?2
        AND projection_at_ms IS NOT NULL)",
            ),
            rusqlite::params![loupist_id, world_id],
            |r| r.get(0),
        )?;
        let recovered_clocks = body
            .temporal
            .assertions
            .values()
            .any(|s| s.recording_recovered);
        (exact_clocks || recovered_clocks)
            .then(|| {
                let claims =
                    storage::clock_claims(write.transaction(), world_id, loupist_id, &body.claims)?;
                crate::knowledge::world_episodes::ProjectionReadings::load(
                    write.transaction(),
                    loupist_id,
                    world_id,
                    &claims,
                )
                .map(|clocks| (clocks, exact_clocks))
            })
            .transpose()?
    } else {
        None
    };
    body.claims
        .retain(|claim| visible_claims.contains(&claim.id));
    body.temporal
        .assertions
        .retain(|id, _| visible_claims.contains(id));
    // A surviving end of a pruned link still needs its old ending and
    // conflict flags recomputed, even though its partner is invisible.
    let mut pruned_links = BTreeSet::new();
    body.temporal.links.retain(|link| {
        let left = visible_claims.contains(&link.left);
        let right = visible_claims.contains(&link.right);
        if left && !right {
            pruned_links.insert(link.left.clone());
        } else if right && !left {
            pruned_links.insert(link.right.clone());
        }
        left && right
    });

    if let Some((clocks, exact_clocks)) = clocks {
        for claim in &body.claims {
            let assertion = body.temporal.assertions.get(&claim.id);
            if exact_clocks || assertion.is_some_and(|s| s.recording_recovered) {
                if let Some(tick) =
                    clocks.project(claim, write.transaction(), assertion, |_, span| {
                        spans.contains(span)
                    })?
                {
                    ticks.insert(claim.id.clone(), tick);
                }
            }
        }
    }
    Ok(ProjectionFacts {
        corrections: write.claim_corrections(loupist_id)?,
        older: Arc::new(older),
        pruned_links: Arc::new(pruned_links),
        known,
        clocks: ticks,
    })
}

fn project_known(
    input: &KnownInput,
    cutoff: Cutoff,
    status: &mut dyn FnMut(&GraphClaim) -> KnowledgeResult<Option<crate::knowledge::ClaimStatus>>,
) -> KnowledgeResult<WorldKnown> {
    let body = &input.body;
    let ProjectionFacts {
        older,
        pruned_links,
        known,
        clocks,
        corrections,
    } = &input.projection;
    let first_read = &input.first_read;
    let spans: BTreeSet<_> = known.keys().cloned().collect();
    let annotations = body
        .annotations
        .iter()
        .map(|annotation| {
            let dated = !annotation.source_span_ids.is_empty()
                && annotation
                    .source_span_ids
                    .iter()
                    .all(|span| spans.contains(span));
            (annotation.topic_id.clone(), dated)
        })
        .collect();
    let visible_claims = body.claims.iter().map(|claim| claim.id.clone()).collect();
    let standing = |id: &str| {
        corrections
            .get(id)
            .map(|made| world_corrections::standing(made, |at_ms| cutoff.recorded(at_ms)))
            .unwrap_or_default()
    };
    let kept = body
        .claims
        .iter()
        .filter_map(|claim| Some((claim.id.clone(), standing(&claim.id).keep_current?.pair)))
        .collect();
    let mut temporal = dated_temporal(
        body,
        &visible_claims,
        known,
        older,
        pruned_links,
        None,
        &kept,
    );
    let mut moved = BTreeSet::new();
    let mut claims: BTreeMap<_, _> = body
        .claims
        .iter()
        .cloned()
        .map(|mut claim| {
            let assertion = body.temporal.assertions.get(&claim.id);
            let clock = clocks.get(&claim.id).copied();
            let mut marks = standing(&claim.id);
            if let Some(temporal) = temporal.remove(&claim.id) {
                if !temporal.kept_withdrew {
                    marks.keep_current = None;
                }
                let stored = (claim.invalid_at.clone(), claim.expired_at.clone());
                temporal.apply(&mut claim);
                if claim.invalid_at.is_some()
                    && claim.expired_at.is_none()
                    && stored.0 != claim.invalid_at
                {
                    moved.insert(claim.id.clone());
                }
            }
            let recorded = claim.expired_at.clone();
            claim_as_of(&mut claim, &spans, &visible_claims, cutoff);
            marks.apply(&mut claim);
            if let Some(history) = corrections.get(&claim.id) {
                // After a keep-current interval, the same reference ending can
                // return with a different recording time. A later publication
                // may carry the original time even when the ending still matches.
                let kept = history.iter().any(|made| {
                    made.action == world_corrections::Action::KeepCurrent
                        && cutoff.recorded(made.at_ms)
                });
                if claim.invalid_at.is_some()
                    && (kept || (claim.expired_at.is_none() && recorded.is_some()))
                {
                    moved.insert(claim.id.clone());
                }
            }
            restore_visible_passage(&mut claim, older, |p| spans.contains(&p.span));
            // Who asserted it and when this Loupist first read it come from
            // the evidence known then, not from a Source read later or one a
            // Memory reset removed (whose label the stored claim may keep).
            if let Some(first) = claim.evidence.first() {
                claim.attribution = first.attribution.clone();
            }
            if let Some(tick) = clock {
                claim.recorded_at_ms = tick;
            } else if assertion.is_some_and(|s| s.recording_recovered) {
                claim.recorded_at_ms = None;
            } else if let Some(read) = claim
                .evidence
                .iter()
                .filter_map(|binding| first_read.get(&binding.span_id))
                .min()
            {
                claim.recorded_at_ms = Some(
                    claim
                        .recorded_at_ms
                        .map_or(*read, |created| created.max(*read)),
                );
            }
            // Its assertion time is the earliest publication among the known
            // Sources that assert it (master plan D2-1a), none when all are undated.
            claim.publication_time =
                shown_publication(&claim, known, assertion, older.get(&claim.id), None);
            (claim.id.clone(), claim)
        })
        .collect();
    // An ending later moved or withdrawn was recorded when the readings
    // known by the cutoff first showed it.
    if !moved.is_empty() {
        let replay = Replay::from_input(input, Some(cutoff));
        for (id, at_ms) in replay.recorded_since(&moved) {
            if let Some(claim) = claims.get_mut(&id) {
                let at = TimePoint::from_unix_ms(at_ms);
                if cutoff.reached(&at) {
                    // In the form the seal stores an instant.
                    claim.expired_at =
                        Some(crate::knowledge::validate_time_point(&at).unwrap_or(at));
                }
            }
        }
    }
    let mut facts_without_status = BTreeSet::new();
    for claim in claims.values_mut() {
        // A later withdrawal or dispute is not the status of an earlier row.
        // End flags are derived from this status, so it has to be projected first.
        if let Some(status) = status(claim)? {
            claim.status = status;
        } else {
            facts_without_status.insert(claim.id.clone());
        }
    }
    let nodes = claims
        .values()
        .flat_map(|claim| claim.endpoints.iter().map(|end| end.node_id.clone()))
        .collect();
    claims.retain(|id, _| !facts_without_status.contains(id));
    Ok(WorldKnown {
        facts_without_status,
        claims,
        nodes,
        annotations,
    })
}

/// The claim id of a graph view edge (Graphiti's `adapter_id`, or `id`).
fn view_edge_id(edge: &Value) -> Option<&str> {
    edge.get("adapter_id")
        .or_else(|| edge.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

fn view_node_ids(edge: &Value) -> Vec<String> {
    edge.get("endpoints")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|end| end.get("node_id").or_else(|| end.get("nodeId")))
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

/// A graph search view (Graphiti's ranked relationships) under a cutoff:
/// only relationships published by then, as they stood then, and the names
/// they connect reduced to name and kind. Returns whether any relationship
/// remains, and the ids of those left out.
fn graph_view_as_of(view: &mut Value, known: &WorldKnown) -> (bool, Vec<String>) {
    let inner = if view.get("view").is_some_and(Value::is_object) {
        &mut view["view"]
    } else {
        view
    };
    let mut removed = Vec::new();
    let mut ends = BTreeSet::new();
    let Some(edges) = inner.get_mut("edges").and_then(Value::as_array_mut) else {
        return (false, removed);
    };
    edges.retain_mut(|edge| {
        let Some(id) = view_edge_id(edge).map(str::to_owned) else {
            return false;
        };
        let Some(projected) = known.claims.get(&id) else {
            removed.push(id);
            return false;
        };
        let Some(claim) = edge.as_object_mut() else {
            return false;
        };
        project_end_mark(claim, projected);
        claim.remove("disputed_by");
        claim.remove("userDispute");
        claim.remove("userKeepCurrent");
        let marks = world_corrections::ViewMarks::of(projected);
        if let Some(mark) = marks.dispute {
            claim.insert("userDispute".into(), serde_json::json!(mark));
        }
        if let Some(mark) = marks.keep_current {
            claim.insert("userKeepCurrent".into(), serde_json::json!(mark));
        }
        if let Some(endpoints) = claim.get_mut("endpoints").and_then(Value::as_array_mut) {
            let snake_case = endpoints.iter().any(|end| end.get("node_id").is_some());
            *endpoints = projected
                .endpoints
                .iter()
                .map(|end| {
                    if snake_case {
                        serde_json::json!({"node_id": end.node_id, "role": end.role})
                    } else {
                        serde_json::json!(end)
                    }
                })
                .collect();
        }
        claim.insert(
            "status".into(),
            serde_json::json!(projected.status.as_str()),
        );
        if let Some(nested) = claim.get_mut("claim") {
            *nested = serde_json::json!(projected);
        }
        for (key, time) in [
            ("invalid_at", &projected.invalid_at),
            ("invalidAt", &projected.invalid_at),
            ("expired_at", &projected.expired_at),
            ("expiredAt", &projected.expired_at),
        ] {
            if let Some(field) = claim.get_mut(key) {
                *field = serde_json::json!(time);
            }
        }
        match &projected.invalid_at {
            Some(end) => {
                if let Some(approximate) = claim.get_mut("approximate") {
                    *approximate = Value::Bool(end.approximate);
                }
            }
            None => {
                claim.remove("approximate");
            }
        }
        if let Some(qualifiers) = claim.get_mut("qualifiers") {
            *qualifiers = serde_json::json!(projected.qualifiers);
        }
        if let Some(evidence) = claim.get_mut("evidence").and_then(Value::as_array_mut) {
            evidence.retain(|binding| {
                binding
                    .get("span_id")
                    .or_else(|| binding.get("spanId"))
                    .and_then(Value::as_str)
                    .is_some_and(|span| {
                        projected.evidence.iter().any(|known| known.span_id == span)
                    })
            });
        }
        ends.extend(view_node_ids(edge));
        true
    });
    let any = !edges.is_empty();
    if let Some(nodes) = inner.get_mut("nodes").and_then(Value::as_array_mut) {
        nodes.retain(|node| {
            node.get("adapter_id")
                .or_else(|| node.get("id"))
                .and_then(Value::as_str)
                .is_some_and(|id| ends.contains(id))
        });
        // A name's summary may carry later facts.
        for node in nodes.iter_mut().filter_map(Value::as_object_mut) {
            for key in [
                "description",
                "summary",
                "aliases",
                "properties",
                "attributes",
            ] {
                node.remove(key);
            }
        }
    }
    (any, removed)
}

fn project_end_mark(object: &mut serde_json::Map<String, Value>, claim: &GraphClaim) {
    let (ended, end) = projected_end_fields(claim);
    if ended.is_some() {
        object.insert("ended".into(), Value::Bool(true));
        object.insert("end".into(), serde_json::json!(end));
    } else {
        object.remove("ended");
        object.remove("end");
    }
}

/// Removes search hits the cutoff leaves out and records each by kind.
/// Source hits need a span known by then; World hits a relationship published
/// by then (a name needs one such relationship, an annotation every Source it
/// cites, a hit without an id is left out); a graph view keeps only such
/// relationships; Lens hits a current version written by then; saved notes
/// a recording date by then, and their pointers to later notes only those
/// written by then.
pub(in crate::commands) fn filter_hits(
    state: &AppState,
    loupist_id: &str,
    hits: &mut Vec<Value>,
    cutoff: Cutoff,
    left: &mut LeftOut,
) -> Result<(), CommandError> {
    let keep = read_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = KnowledgeWrite::bind(tx, blobs);
        let mut sources: BTreeMap<(String, String), bool> = BTreeMap::new();
        let mut lenses: BTreeMap<(String, String), bool> = BTreeMap::new();
        let mut worlds: BTreeMap<String, Arc<KnownWorld>> = BTreeMap::new();
        let mut keep = Vec::with_capacity(hits.len());
        let mut removed = LeftOut::default();
        for hit in hits.iter_mut() {
            let text = |key: &str| {
                hit.get(key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            let record_id = text("recordId");
            let kept = match text("scope").as_str() {
                "source" if !record_id.is_empty() => {
                    let span = text("spanId");
                    let key = (record_id.clone(), span.clone());
                    let known = match sources.get(&key) {
                        Some(known) => *known,
                        None => {
                            let known = source_captures_known(
                                &write,
                                loupist_id,
                                &record_id,
                                Some(&text("revisionId")),
                                (!span.is_empty()).then_some(span.as_str()),
                                cutoff,
                            )?;
                            sources.insert(key, known);
                            known
                        }
                    };
                    if !known {
                        removed.sources.insert(record_id.clone());
                    }
                    known
                }
                "lens" if !record_id.is_empty() => {
                    let key = (record_id.clone(), text("revisionId"));
                    let known = match lenses.get(&key) {
                        Some(known) => *known,
                        None => {
                            let known = if key.1.is_empty() {
                                lens_visible(&write, loupist_id, &record_id, cutoff)?
                            } else {
                                let rev = write.get_revision(loupist_id, &key.1)?;
                                rev.record_id == record_id
                                    && (cutoff.recorded(rev.created_at_ms)
                                        || write.lens_kind(loupist_id, &record_id)?
                                            == crate::knowledge::lens_page::LensKind::Principle)
                            };
                            lenses.insert(key, known);
                            known
                        }
                    };
                    if !known {
                        removed.methods.insert(record_id.clone());
                    }
                    known
                }
                "world" => {
                    let revision_id = text("revisionId");
                    let object_id = text("objectId");
                    if revision_id.is_empty() {
                        false
                    } else {
                        if !worlds.contains_key(&revision_id) {
                            let known = world_known(&write, loupist_id, &revision_id, cutoff)?;
                            worlds.insert(revision_id.clone(), known);
                        }
                        let known = &worlds[&revision_id];
                        if let Some(view) = hit.get_mut("view") {
                            let (any, later) = graph_view_as_of(view, &known.world);
                            removed.facts.extend(later);
                            any
                        } else if object_id.is_empty() {
                            false
                        } else if known.input.all_claims.contains(&object_id) {
                            if let Some(projected) = known.world.claims.get(&object_id) {
                                if let Some(hit) = hit.as_object_mut() {
                                    project_end_mark(hit, projected);
                                    hit.entry("readArgs").or_insert_with(|| serde_json::json!({
                                        "scope":"world", "recordId":record_id, "revisionId":revision_id,
                                        "centerClaimId":object_id,
                                    }));
                                }
                                true
                            } else if known.world.facts_without_status.contains(&object_id) {
                                // Plain index hits expose the witnessed proposition. The
                                // typed World row also requires a historical disposition.
                                if let Some(hit) = hit.as_object_mut() {
                                    hit.remove("end");
                                    hit.remove("ended");
                                    !hit.contains_key("status") && !hit.contains_key("claim")
                                } else {
                                    false
                                }
                            } else {
                                removed.facts.insert(object_id.clone());
                                false
                            }
                        } else if let Some(dated) = known.world.annotations.get(&object_id) {
                            *dated
                        } else {
                            known.world.nodes.contains(&object_id)
                        }
                    }
                }
                "research" => {
                    let kept = hit
                        .get("recordedAtMs")
                        .and_then(Value::as_i64)
                        .is_none_or(|at| cutoff.recorded(at));
                    if !kept {
                        removed.notes.insert(text("researchId"));
                    }
                    if let Some(later) = hit.get_mut("laterNotes").and_then(Value::as_array_mut) {
                        later.retain(|note| {
                            note.get("updatedAtMs")
                                .and_then(Value::as_i64)
                                .is_some_and(|at| cutoff.recorded(at))
                        });
                    }
                    kept
                }
                _ => true,
            };
            keep.push(kept);
        }
        Ok((keep, removed))
    })?;
    let (keep, removed) = keep;
    let mut flags = keep.into_iter();
    hits.retain(|_| flags.next().unwrap_or(true));
    left.merge(removed);
    Ok(())
}

/// Pointers to later notes, keeping only notes written by the cutoff.
pub(crate) fn later_notes_known(notes: &mut Vec<crate::knowledge::LaterNote>, cutoff: Cutoff) {
    notes.retain(|note| cutoff.recorded(note.updated_at_ms));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::Qualifier;

    fn time(value: &str) -> TimePoint {
        TimePoint {
            precision: TimePrecision::Date,
            value: Some(value.into()),
            approximate: false,
        }
    }

    #[test]
    fn a_known_end_needs_both_its_witness_and_its_effective_date() {
        for notice in ["2026-03-10", "2026-05-01"] {
            for end in ["2026-03-15", "2026-06-30"] {
                for expiry in [None, Some("2026-03-15"), Some("2026-06-30")] {
                    for tagged in [false, true] {
                        for partner_known in [false, true] {
                            check_cutoffs(notice, end, expiry, tagged, partner_known);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_later_stated_end_preserves_the_earlier_reference_end_at_a_cutoff() {
        use crate::knowledge::world_episodes::EndBasis;
        use crate::knowledge::{AssertionLink, AssertionWitness, WorldTemporal};
        let claim = |id: &str, start: Option<&str>| -> GraphClaim {
            serde_json::from_value(serde_json::json!({
                "id": id, "proposition": id, "attribution":"publisher", "relation":"LEADS",
                "endpoints":[{"nodeId":id,"role":"source"},{"nodeId":"company","role":"target"}],
                "qualifiers":[], "status":"active", "validAt":start.map(time),
                "evidence":[{"spanId":id,"role":"extracted_from","attribution":"publisher"}],
            }))
            .unwrap()
        };
        let mut sources = BTreeMap::new();
        let mut assertions = BTreeMap::new();
        for (id, published) in [
            ("a", "2026-01-01"),
            ("b", "2026-02-01"),
            ("c", "2026-03-01"),
        ] {
            sources.insert(
                id.to_owned(),
                KnownWitness {
                    source_record: id.to_owned(),
                    publication: Some(time(published)),
                },
            );
            assertions.insert(
                id.to_owned(),
                AssertionSources {
                    source_ids: BTreeSet::from([id.to_owned()]),
                    witness: Some(AssertionWitness {
                        span: id.into(),
                        publication: Some(time(published)),
                    }),
                    stated: None,
                    ..Default::default()
                },
            );
        }
        let body = WorldSnapshotBody {
            nodes: vec![],
            claims: vec![
                claim("a", Some("2026-01-01")),
                claim("b", None),
                claim("c", Some("2026-01-15")),
            ],
            annotations: vec![],
            relation_vocabulary: vec![],
            temporal: WorldTemporal {
                links: vec![
                    AssertionLink {
                        left: "a".into(),
                        right: "b".into(),
                        same_assertion: true,
                        selected_by: assertions["b"].witness.clone(),
                        same_assertion_by: assertions["b"].witness.clone(),
                        reaffirmed_by: vec![],
                    },
                    AssertionLink {
                        left: "a".into(),
                        right: "c".into(),
                        same_assertion: true,
                        selected_by: assertions["c"].witness.clone(),
                        same_assertion_by: assertions["c"].witness.clone(),
                        reaffirmed_by: vec![],
                    },
                ],
                assertions,
            },
        };
        for (cutoff, date, by, basis) in [
            ("2026-01-20", None, None, None),
            (
                "2026-02-20",
                Some("2026-02-01"),
                Some("b"),
                Some(EndBasis::Reference),
            ),
            (
                "2026-03-20",
                Some("2026-01-15"),
                Some("c"),
                Some(EndBasis::Stated),
            ),
        ] {
            let at = Cutoff::parse(Some(cutoff)).unwrap();
            let known: BTreeMap<_, _> = sources
                .iter()
                .filter(|(_, witness)| at.published(witness.publication.as_ref()))
                .map(|(id, witness)| (id.clone(), witness.clone()))
                .collect();
            let visible = known.keys().cloned().collect();
            let views = temporal_view(&body, &visible, &known, &BTreeMap::new());
            let end = views.get("a").and_then(|view| view.ending.as_ref());
            assert_eq!(end.and_then(|end| end.time.value.as_deref()), date);
            assert_eq!(end.and_then(|end| end.by.as_deref()), by);
            assert_eq!(end.map(|end| end.basis), basis);
        }

        // In both cases a later restatement is the evidence for the resolver
        // decision. Both endpoint claims already had older, visible evidence.
        let mut body = body;
        let late = body.temporal.assertions["c"].witness.clone();
        body.temporal.links.truncate(1);
        body.temporal.links[0].same_assertion_by = late.clone();
        let visible = BTreeSet::from(["a".into(), "b".into()]);
        let mut known = sources.clone();
        known.remove("c");
        let upgraded = temporal_view(&body, &visible, &known, &BTreeMap::new());
        assert!(upgraded["a"].ending.is_none());
        assert!(upgraded["a"].conflicts.contains("b"));
        body.temporal.links[0].selected_by = late;
        let selected = temporal_view(&body, &visible, &known, &BTreeMap::new());
        assert!(selected["a"].ending.is_none());
        assert!(selected["a"].conflicts.is_empty());
        let later = temporal_view(&body, &visible, &sources, &BTreeMap::new());
        assert_eq!(later["a"].ending.as_ref().unwrap().by.as_deref(), Some("b"));
    }

    /// T-RESTATE under a cutoff (master plan 9.10): X in January, Y in
    /// February, X restated in March by a Source that marked the pair again.
    /// February knows X ended by Y; April knows Y ended in March and X current
    /// again, with the gap; without the March witness April knows a conflict.
    #[test]
    fn a_restated_claim_under_a_cutoff_uses_the_days_and_witnesses_known_then() {
        use crate::knowledge::world_episodes::EndBasis;
        use crate::knowledge::{AssertionLink, AssertionWitness, WorldTemporal, REOPENED_AT};
        let claim = |id: &str, spans: &[&str]| -> GraphClaim {
            let evidence: Vec<_> = spans
                .iter()
                .map(|span| serde_json::json!({"spanId":span,"role":"extracted_from","attribution":"publisher"}))
                .collect();
            serde_json::from_value(serde_json::json!({
                "id": id, "proposition": id, "attribution":"publisher", "relation":"CFO_OF",
                "endpoints":[{"nodeId":format!("person-{id}"),"role":"source"},{"nodeId":"company","role":"target"}],
                "qualifiers":[], "status":"active", "evidence": evidence,
            }))
            .unwrap()
        };
        let witness = |span: &str, day: &str| AssertionWitness {
            span: span.into(),
            publication: Some(time(day)),
        };
        let spans: BTreeMap<String, KnownWitness> = [
            ("spn_x_jan", "2026-01-12"),
            ("spn_y_feb", "2026-02-09"),
            ("spn_x_mar", "2026-03-16"),
        ]
        .into_iter()
        .map(|(span, day)| {
            (
                span.to_owned(),
                KnownWitness {
                    source_record: format!("rec_{span}"),
                    publication: Some(time(day)),
                },
            )
        })
        .collect();
        let sources = |spans: &[&str], days: &[&str]| AssertionSources {
            source_ids: spans.iter().map(|span| format!("rec_{span}")).collect(),
            witness: Some(witness(spans[0], days[0])),
            days: days.iter().map(|day| time(day)).collect(),
            ..Default::default()
        };
        let with_witness = |reaffirmed: Vec<AssertionWitness>| WorldSnapshotBody {
            nodes: vec![],
            claims: vec![
                claim("x", &["spn_x_jan", "spn_x_mar"]),
                claim("y", &["spn_y_feb"]),
            ],
            annotations: vec![],
            relation_vocabulary: vec![],
            temporal: WorldTemporal {
                links: vec![AssertionLink {
                    left: "x".into(),
                    right: "y".into(),
                    same_assertion: true,
                    selected_by: Some(witness("spn_y_feb", "2026-02-09")),
                    same_assertion_by: Some(witness("spn_y_feb", "2026-02-09")),
                    reaffirmed_by: reaffirmed,
                }],
                assertions: BTreeMap::from([
                    (
                        "x".to_owned(),
                        sources(&["spn_x_jan", "spn_x_mar"], &["2026-01-12", "2026-03-16"]),
                    ),
                    ("y".to_owned(), sources(&["spn_y_feb"], &["2026-02-09"])),
                ]),
            },
        };
        let view = |body: &WorldSnapshotBody, cutoff: &str| {
            let at = Cutoff::parse(Some(cutoff)).unwrap();
            let known: BTreeMap<_, _> = spans
                .iter()
                .filter(|(_, witness)| at.published(witness.publication.as_ref()))
                .map(|(id, witness)| (id.clone(), witness.clone()))
                .collect();
            let visible = BTreeSet::from(["x".to_owned(), "y".to_owned()]);
            temporal_view(body, &visible, &known, &BTreeMap::new())
        };
        let witnessed = with_witness(vec![
            witness("spn_y_feb", "2026-02-09"),
            witness("spn_x_mar", "2026-03-16"),
        ]);

        let february = view(&witnessed, "2026-02-20");
        let ended = february["x"]
            .ending
            .as_ref()
            .expect("February: X ended by Y");
        assert_eq!(ended.by.as_deref(), Some("y"));
        assert_eq!(ended.basis, EndBasis::Reference);
        assert_eq!(ended.time.value.as_deref(), Some("2026-02-09"));
        assert!(february["y"].ending.is_none());
        assert!(february["x"].reopened.is_none());

        let mut april = view(&witnessed, "2026-04-01");
        assert!(april["x"].ending.is_none(), "April: X is current again");
        let y = april["y"].ending.as_ref().expect("April: Y ended in March");
        assert_eq!(y.time.value.as_deref(), Some("2026-03-16"));
        assert!(y.time.approximate);
        assert_eq!(y.span, "spn_x_mar");
        assert!(april["x"].conflicts.is_empty() && april["y"].conflicts.is_empty());
        let reopened = april["x"].reopened.as_ref().expect("X reopened");
        assert_eq!(reopened.by_span, "spn_x_mar");
        assert_eq!(april["x"].lapsed.len(), 1);
        let mut x = witnessed.claims[0].clone();
        april.remove("x").unwrap().apply(&mut x);
        assert_eq!(x.qualifier(REOPENED_AT), Some("2026-03-16"));
        assert_eq!(x.qualifier("lapsed"), Some("2026-02-09/2026-03-16"));
        assert!(x.invalid_at.is_none());

        // The current view reads what April read: no Source after March.
        let today = view(&witnessed, "2026-11-27");
        assert!(today["x"].ending.is_none());
        assert_eq!(
            today["y"].ending,
            view(&witnessed, "2026-04-01")["y"].ending
        );

        // Without the March Source's witness the restatement is a conflict.
        let unwitnessed = with_witness(vec![witness("spn_y_feb", "2026-02-09")]);
        let april = view(&unwitnessed, "2026-04-01");
        assert!(april["x"].ending.is_none() && april["y"].ending.is_none());
        assert!(
            april["x"].conflicts.contains("y"),
            "conflict without the witness"
        );
        assert!(april["x"].reopened.is_none());
        // February is the same either way: the witness was not known then.
        assert_eq!(
            view(&unwitnessed, "2026-02-20")["x"].ending,
            view(&witnessed, "2026-02-20")["x"].ending
        );
    }

    fn check_cutoffs(
        notice: &str,
        end: &str,
        expiry: Option<&str>,
        tagged: bool,
        partner_known: bool,
    ) {
        let mut claim: GraphClaim = serde_json::from_value(serde_json::json!({
            "id": "cfo", "proposition": "Kim serves as CFO",
            "attribution": "prior report", "relation": "CFO", "endpoints": [], "status": "active",
            "evidence": [
                {"spanId":"prior", "role":"extracted_from", "attribution":"prior report"},
                {"spanId":"later-support", "role":"extracted_from", "attribution":"later report"}
            ],
            "qualifiers": [],
        }))
        .unwrap();
        claim.invalid_at = Some(TimePoint {
            approximate: true,
            ..time(end)
        });
        claim.expired_at = expiry.map(time);
        let qualifier = |key: &str, value: &str| Qualifier {
            key: key.into(),
            value: value.into(),
        };
        claim.qualifiers.extend([
            qualifier(END_BASIS, "reference"),
            qualifier(SUPERSEDED_BY_CLAIM, "next"),
            qualifier(CONFLICTS_WITH_CLAIM, "partner"),
        ]);
        if tagged {
            claim
                .qualifiers
                .push(qualifier(SUPERSEDED_BY_SPAN, "notice"));
        }
        let raw = serde_json::json!({"edges":[{
            "adapter_id": claim.id,
            "invalid_at": claim.invalid_at,
            "expired_at": claim.expired_at,
            "qualifiers": claim.qualifiers,
            "evidence": claim.evidence.iter().map(|binding| serde_json::json!({
                "span_id":binding.span_id, "role":binding.role, "attribution":binding.attribution
            })).collect::<Vec<_>>()
        }]});
        let mut visible = BTreeSet::from(["cfo".into()]);
        if partner_known {
            visible.insert("partner".into());
        }
        let start = NaiveDate::from_ymd_opt(2026, 3, 1).unwrap();
        for day in start.iter_days().take(126) {
            let cutoff = Cutoff(day);
            let date = cutoff.day();
            let mut spans = BTreeSet::from(["prior".into()]);
            if cutoff.published(Some(&time(notice))) {
                spans.insert("notice".into());
            }
            let mut projected = claim.clone();
            claim_as_of(&mut projected, &spans, &visible, cutoff);
            let show_end = end <= date.as_str()
                && if tagged {
                    notice <= date.as_str()
                } else {
                    expiry.is_none_or(|expiry| expiry <= date.as_str())
                };
            assert_eq!(projected.invalid_at.is_some(), show_end, "{date}");
            assert_eq!(projected.is_current(&time(&date)), !show_end, "{date}");
            assert_eq!(
                projected.expired_at,
                expiry
                    .filter(|expiry| show_end && *expiry <= date.as_str())
                    .map(time)
            );
            assert_eq!(
                projected.qualifiers.iter().any(|q| q.key == END_BASIS),
                show_end
            );
            assert_eq!(
                projected
                    .qualifiers
                    .iter()
                    .any(|q| q.key == CONFLICTS_WITH_CLAIM),
                partner_known
            );
            assert_eq!(projected.evidence.len(), 1);
            let known = WorldKnown {
                facts_without_status: BTreeSet::new(),
                claims: BTreeMap::from([(projected.id.clone(), projected.clone())]),
                nodes: BTreeSet::new(),
                annotations: BTreeMap::new(),
            };
            let mut view = raw.clone();
            assert!(graph_view_as_of(&mut view, &known).0);
            let result = &view["edges"][0];
            assert_eq!(
                result["invalid_at"],
                serde_json::json!(projected.invalid_at)
            );
            assert_eq!(
                result["expired_at"],
                serde_json::json!(projected.expired_at)
            );
            assert_eq!(
                result["qualifiers"],
                serde_json::json!(projected.qualifiers)
            );
            assert_eq!(
                result["evidence"][0]["span_id"],
                projected.evidence[0].span_id
            );
            assert_eq!(
                result["evidence"].as_array().unwrap().len(),
                projected.evidence.len()
            );
        }
    }

    #[test]
    fn cutoff_reads_dates_at_the_end_of_the_day() {
        let cutoff = Cutoff::parse(Some("2026-03-10")).unwrap();
        assert!(cutoff.published(Some(&time("2026-03-10"))));
        assert!(cutoff.published(Some(&time("2026-03-10T23:59:00Z"))));
        assert!(!cutoff.published(Some(&time("2026-03-11"))));
        assert!(!cutoff.published(None));
        // A month counts at its last day.
        assert!(!cutoff.dated("2026-03"));
        assert!(cutoff.dated("2026-02"));
        let noon = chrono::NaiveDate::from_ymd_opt(2026, 3, 10)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap()
            .and_local_timezone(chrono::Local)
            .unwrap()
            .timestamp_millis();
        assert!(cutoff.recorded(noon));
        assert!(!cutoff.recorded(noon + 86_400_000));
    }

    #[test]
    fn journal_entries_and_outcomes_keep_to_the_cutoff() {
        let cutoff = Cutoff::parse(Some("2026-03-20")).unwrap();
        let created = chrono::NaiveDate::from_ymd_opt(2026, 3, 5)
            .unwrap()
            .and_hms_opt(9, 0, 0)
            .unwrap()
            .and_local_timezone(chrono::Local)
            .unwrap()
            .timestamp_millis();
        let mut record: JournalRecord = serde_json::from_value(serde_json::json!({
            "journalId": "j1", "researchId": "r1", "loupistId": "l1",
            "judgment": "Revenue will beat ₩445bn", "reasoning": "",
            "inputs": {"sources": [], "worlds": [], "lenses": [], "earlier": []},
            "inputDigest": "d", "createdAtMs": created, "originChatId": null,
            "updatedAtMs": created, "archived": false,
            "outcome": {"observed": 452.3, "observedAt": "2026-04-02", "result": "came_true"}
        }))
        .unwrap();
        // A later check reads as still pending.
        assert!(journal_known(record.clone(), cutoff)
            .unwrap()
            .outcome
            .is_none());
        record.outcome.as_mut().unwrap().observed_at = "2026-03-18".into();
        assert!(journal_known(record.clone(), cutoff)
            .unwrap()
            .outcome
            .is_some());
        // An entry written after the cutoff is left out.
        assert!(journal_known(record, Cutoff::parse(Some("2026-03-04")).unwrap()).is_none());
    }
}
