//! Maintenance of the complete World projection during live publication.

use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};
#[cfg(test)]
use serde::Deserialize;
use serde_json::Value;

#[cfg(test)]
use super::canonical::from_json;
use super::world_evidence::{self, Event, FailureKind};
#[cfg(test)]
use super::world_store::RevisionRef;
use super::world_store::{
    self, checkpoint, digest::Digest, log, project, PublicationHead, Snapshot,
};
use super::{EvidenceRevision, KnowledgeError, KnowledgeResult, WorldSnapshotBody};
pub(crate) use crate::store::upgrade::knowledge_13_to_14::stamp;
// The frozen table inventory is also used by ladder fixtures opening Knowledge 14.
#[cfg(test)]
pub(crate) use crate::store::upgrade::knowledge_13_to_14::TABLES;

pub(crate) const WORLD_DELTA_VERSION: u32 = 2;
pub(crate) const WORLD_PROJECTION_VERSION: u32 = 2;

pub(crate) const DERIVED: &[&str] = &[
    project::ENDPOINTS,
    project::EVIDENCE,
    project::CLAIMS,
    project::NODES,
    project::ANNOTATIONS,
    project::LINKS,
    project::WITNESSES,
    project::DEPENDENCIES,
    project::STATE,
];
const HISTORY: &[&str] = &["knowledge_world_row_log", "knowledge_world_revisions"];
pub(crate) const ALL: &[&str] = &[
    project::ENDPOINTS,
    project::EVIDENCE,
    project::CLAIMS,
    project::NODES,
    project::ANNOTATIONS,
    project::LINKS,
    project::WITNESSES,
    project::DEPENDENCIES,
    project::STATE,
    HISTORY[0],
    HISTORY[1],
    "knowledge_world_checkpoints",
    "knowledge_world_identity_claims",
    "knowledge_world_identity_log",
];

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    Equal,
    Mismatch(BTreeMap<&'static str, u32>),
    Unstamped,
    Unreadable(&'static str),
}

pub(crate) fn verify(connection: &Connection, world: &str) -> Verdict {
    verify_projection(connection, world)
        .unwrap_or_else(|error| Verdict::Unreadable(FailureKind::from(&error).tag()))
}

fn verify_projection(connection: &Connection, world: &str) -> KnowledgeResult<Verdict> {
    type StampState = (String, String, String, i64, Option<String>, u32);
    let stored: Option<StampState> = connection
        .query_row(
            "SELECT revision_id, counts_json, store, seq, content_digest, projection
         FROM knowledge_world_tables_state WHERE world_record_id = ?1",
            [world],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some(stored) = stored else {
        return Ok(Verdict::Unstamped);
    };
    let head = world_store::verified_snapshot_head(connection, world)?;
    let document = head.document()?;
    let projected = document.project(&head.owner)?;
    let mut mismatches = project::differences(connection, world, &head.owner, &projected)?;
    let digest = projected_digest(&projected)?;
    let counts = projected.counts();
    let history = history_stamp(connection, world, &head.revision.revision_id)?;
    let history_matches = history.is_some_and(|(seq, historical_digest)| {
        historical_digest == digest
            && stored
                == (
                    head.revision.revision_id,
                    counts,
                    "snapshot".into(),
                    seq,
                    Some(digest),
                    WORLD_PROJECTION_VERSION,
                )
    });
    if !history_matches {
        mismatches.insert(project::STATE, 1);
    }
    Ok(if mismatches.is_empty() {
        Verdict::Equal
    } else {
        Verdict::Mismatch(mismatches)
    })
}

fn history_stamp(
    connection: &Connection,
    world: &str,
    revision_id: &str,
) -> KnowledgeResult<Option<(i64, String)>> {
    Ok(connection
        .query_row(
            "SELECT seq, content_digest FROM knowledge_world_revisions
         WHERE world_record_id = ?1 AND revision_id = ?2 AND seq > 0",
            params![world, revision_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

pub(super) fn projected_digest(projection: &project::Projection<'_>) -> KnowledgeResult<String> {
    let mut digest = Digest::default();
    digest.apply(&project::diff(&Default::default(), projection)?.changes);
    Ok(digest.hex())
}

fn replace_projection(
    connection: &Connection,
    world: &str,
    owner: &str,
    projection: &project::Projection<'_>,
) -> KnowledgeResult<()> {
    delete_rows(connection, world, DERIVED)?;
    project::write_delta(
        connection,
        world,
        owner,
        &project::diff(&Default::default(), projection)?,
    )
}

#[cfg(test)]
pub(crate) fn rebuild(
    connection: &Connection,
    world: &str,
    owner: &str,
    revision: &str,
    snapshot: &Value,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let stored: Option<(String, String)> = connection
        .query_row(
            "SELECT revision_digest, dependency_json FROM knowledge_record_revisions
         WHERE record_id = ?1 AND revision_id = ?2",
            params![world, revision],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (revision_digest, dependency_json) = stored.unwrap_or_else(|| (String::new(), "[]".into()));
    let body = WorldSnapshotBody::deserialize(snapshot)?;
    let dependencies: Vec<EvidenceRevision> = from_json(&dependency_json)?;
    let projected = project::project(owner, snapshot, &body, &dependencies)?;
    let digest = projected_digest(&projected)?;
    let counts = projected.counts();
    let reference = RevisionRef {
        revision_id: revision.into(),
        revision_digest,
        at_ms,
    };
    replace_projection(connection, world, owner, &projected)?;
    match history_stamp(connection, world, revision)? {
        Some((seq, _)) => {
            world_store::write_stamp(connection, world, &reference, seq, &digest, &counts)
        }
        None => world_store::advance(
            connection,
            world,
            &reference,
            log::next_seq(connection, world)?,
            "fixture",
            &digest,
            &counts,
        ),
    }
}

pub(super) fn rebuild_head(
    connection: &Connection,
    world: &str,
    revision: &str,
) -> KnowledgeResult<bool> {
    let tx = connection.unchecked_transaction()?;
    let head = world_store::verified_snapshot_head(&tx, world)?;
    if head.revision.revision_id != revision {
        return Ok(false);
    }
    let mut failure = FailureKind::Invalid;
    let built = guarded(&tx, world, revision, || {
        (|| {
            let document = head.document()?;
            let projected = document.project(&head.owner)?;
            let digest = projected_digest(&projected)?;
            let counts = projected.counts();
            let history = history_stamp(&tx, world, revision)?;
            replace_projection(&tx, world, &head.owner, &projected)?;
            if let Some((seq, historical_digest)) = history {
                world_store::write_stamp(&tx, world, &head.revision, seq, &digest, &counts)?;
                if historical_digest == digest
                    && world_store::replay(&tx, world) == Verdict::Equal
                {
                    return Ok(());
                }
            }

            // A broken chain can no longer serve earlier pins. Keep the head
            // revision identifier but move its history to a new baseline.
            let seq = log::next_seq(&tx, world)?;
            tx.execute(
                "DELETE FROM knowledge_world_revisions WHERE world_record_id = ?1 AND revision_id = ?2",
                params![world, revision],
            )?;
            world_store::advance(&tx, world, &head.revision, seq, "repair", &digest, &counts)?;
            delete_rows(&tx, world, &["knowledge_world_row_log"])?;
            restart_history(&tx, world, seq, &head.snapshot(), &counts)?;
            Ok(())
        })().inspect_err(|error| failure = FailureKind::from(error))
    })?;
    tx.commit()?;
    world_evidence::record(
        connection,
        world,
        if built {
            Event::Rebuilt
        } else {
            Event::Failed {
                revision_id: revision,
                kind: failure,
            }
        },
    )?;
    Ok(built)
}

fn delete_rows(connection: &Connection, world: &str, tables: &[&str]) -> KnowledgeResult<()> {
    for table in tables {
        connection
            .prepare_cached(&format!("DELETE FROM {table} WHERE world_record_id = ?1"))?
            .execute([world])?;
    }
    Ok(())
}

pub(crate) fn clear(connection: &Connection, world: &str) -> KnowledgeResult<()> {
    delete_rows(connection, world, DERIVED)?;
    delete_rows(connection, world, HISTORY)
}

pub(crate) fn erase_owner(connection: &Connection, loupist_id: &str) -> KnowledgeResult<()> {
    let mut statement = connection.prepare(
        "SELECT record_id FROM knowledge_records WHERE owner_loupist_id = ?1 AND kind = 'world'
         UNION SELECT world_record_id FROM knowledge_world_nodes WHERE loupist_id = ?1
         UNION SELECT world_record_id FROM knowledge_world_claims WHERE loupist_id = ?1",
    )?;
    let worlds = statement
        .query_map([loupist_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for world in worlds {
        delete_rows(connection, &world, ALL)?;
    }
    // Empty orphan projections have no owned node or claim row to discover.
    // Never remove rows whose World still belongs to another owner.
    for table in ALL {
        connection.execute(
            &format!(
                "DELETE FROM {table} AS orphan
                 WHERE NOT EXISTS (SELECT 1 FROM knowledge_records WHERE record_id = orphan.world_record_id)
                   AND NOT EXISTS (SELECT 1 FROM knowledge_world_nodes WHERE world_record_id = orphan.world_record_id)
                   AND NOT EXISTS (SELECT 1 FROM knowledge_world_claims WHERE world_record_id = orphan.world_record_id)"
            ), [],
        )?;
    }
    Ok(())
}

fn require_transaction(connection: &Connection) -> KnowledgeResult<()> {
    if connection.is_autocommit() {
        return Err(KnowledgeError::Invalid(
            "World table write lost its transaction",
        ));
    }
    Ok(())
}

fn guarded(
    connection: &Connection,
    world: &str,
    revision: &str,
    build: impl FnOnce() -> KnowledgeResult<()>,
) -> KnowledgeResult<bool> {
    require_transaction(connection)?;
    connection.execute_batch("SAVEPOINT world_tables")?;
    let attempt = build().and_then(|()| {
        require_transaction(connection)?;
        connection.execute_batch("RELEASE world_tables")?;
        require_transaction(connection)
    });
    if attempt.is_ok() {
        return Ok(true);
    }
    require_transaction(connection)?;
    connection.execute_batch(
        "ROLLBACK TO world_tables; RELEASE world_tables; SAVEPOINT world_tables_cleanup",
    )?;
    if clear(connection, world)
        .and_then(|()| {
            require_transaction(connection)?;
            connection.execute_batch("RELEASE world_tables_cleanup")?;
            Ok(())
        })
        .is_err()
    {
        require_transaction(connection)?;
        connection
            .execute_batch("ROLLBACK TO world_tables_cleanup; RELEASE world_tables_cleanup")?;
    }
    require_transaction(connection)?;
    if stamp(connection, world)?.is_some_and(|stamp| stamp.revision_id == revision) {
        return Err(KnowledgeError::Invalid(
            "World table recovery recreated its stamp",
        ));
    }
    Ok(false)
}

pub(super) struct Publication<'a> {
    pub world: &'a str,
    pub owner: &'a str,
    pub previous: Option<&'a PublicationHead>,
    pub next: Snapshot<'a>,
    pub payload: &'a Value,
    pub body: &'a WorldSnapshotBody,
    pub dependencies: &'a [EvidenceRevision],
    pub origin: &'static str,
    pub identity_decisions: &'a [super::world::IdentityDecision],
}

pub(super) fn after_publication(
    connection: &Connection,
    publication: Publication<'_>,
) -> KnowledgeResult<()> {
    #[cfg(feature = "eval-harness")]
    use crate::eval_harness::world::writer_cost::Stage;

    let Publication {
        world,
        owner,
        previous,
        next,
        payload,
        body,
        dependencies,
        origin,
        identity_decisions,
    } = publication;
    let revision = next.revision;
    let seq = log::next_seq(connection, world)?;
    let purge = matches!(origin, "reset" | "pack_removal");
    let mut applied = false;
    let mut failure = FailureKind::Invalid;
    let mut counts = "{}".to_owned();
    let built = guarded(connection, world, &revision.revision_id, || {
        (|| {
            #[cfg(feature = "eval-harness")]
            let after_cost = Stage::TableAfter.start();
            let after = project::project(owner, payload, body, dependencies)?;
            counts = after.counts();
            #[cfg(feature = "eval-harness")]
            drop(after_cost);
            let prior: Option<(String, i64, String)> = connection.query_row(
                "SELECT s.revision_id, s.seq, s.content_digest FROM knowledge_world_tables_state s
                 JOIN knowledge_world_revisions r ON r.world_record_id = s.world_record_id
                    AND r.seq = s.seq AND r.revision_id = s.revision_id AND r.content_digest = s.content_digest
                 WHERE s.world_record_id = ?1 AND s.projection = ?2",
                params![world, WORLD_PROJECTION_VERSION],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).optional()?;
            let prior = match prior.zip(previous) {
                Some(((stamped, old_seq, old_digest), prev))
                    if stamped == prev.revision.revision_id && old_seq == seq - 1 =>
                {
                    prev.projection_input()?.map(|(payload, deps)| {
                        (old_digest, &prev.body, payload, deps)
                    })
                }
                _ => None,
            };
            let mut digest = Digest::default();
            let before = if let Some((old_digest, body, payload, dependencies)) = &prior {
                applied = true;
                digest = Digest::parse(old_digest)?;
                #[cfg(feature = "eval-harness")]
                let _before_cost = Stage::TableBefore.start();
                project::project(owner, payload, body, dependencies)?
            } else {
                delete_rows(connection, world, DERIVED)?;
                project::Projection::default()
            };
            #[cfg(feature = "eval-harness")]
            let diff_cost = Stage::TableDiffAdvance.start();
            let delta = project::diff(&before, &after)?;
            project::write_delta(connection, world, owner, &delta)?;
            digest.apply(&delta.changes);
            world_store::advance(connection, world, revision, seq, origin, &digest.hex(), &counts)?;
            log::write(connection, world, seq, &delta.changes, purge)?;
            super::world::write_identity_decisions(connection, world, seq, identity_decisions)?;
            #[cfg(feature = "eval-harness")]
            drop(diff_cost);
            if !purge {
                if !applied {
                    #[cfg(feature = "eval-harness")]
                    let _checkpoint_cost = Stage::TableCheckpoint.start();
                    restart_history(connection, world, seq, &next, &counts)?;
                } else if let Some(reason) = checkpoint::due(connection, world, seq, revision.at_ms)? {
                    #[cfg(feature = "eval-harness")]
                    let _checkpoint_cost = Stage::TableCheckpoint.start();
                    checkpoint::take(connection, world, seq, &counts, &next, reason, revision.at_ms)?;
                }
            }
            Ok(())
        })().inspect_err(|error| failure = FailureKind::from(error))
    })?;
    if purge {
        if !built {
            // A failed cleanup must not leave removed content in a stale mirror.
            clear(connection, world)?;
        }
        world_store::purge_history(connection, world, seq, &next, &counts)?;
    }
    let event = match (built, applied) {
        (true, true) => Event::Applied,
        (true, false) => Event::Rebuilt,
        (false, _) => Event::Failed {
            revision_id: &revision.revision_id,
            kind: failure,
        },
    };
    let row = world_evidence::record(connection, world, event)?;
    if built && (!applied || row.is_some_and(|row| row.publications.applied.is_multiple_of(16))) {
        world_evidence::schedule_check(connection, world, &revision.revision_id);
    }
    Ok(())
}

fn restart_history(
    connection: &Connection,
    world: &str,
    seq: i64,
    snapshot: &Snapshot<'_>,
    counts: &str,
) -> KnowledgeResult<()> {
    checkpoint::prune_log(connection, world, seq)?;
    checkpoint::take(
        connection,
        world,
        seq,
        counts,
        snapshot,
        checkpoint::Reason::First,
        snapshot.revision.at_ms,
    )
}

#[cfg(test)]
pub(crate) mod oracle {
    //! Table contents as comparable values, for the oracle and upgrade tests.
    use rusqlite::{types::Value as Sql, Connection};

    /// Every derived row and the complete projection stamp, sorted.
    /// `built_at_ms` is left out.
    pub(crate) fn contents(connection: &Connection, world_record_id: &str) -> Vec<Vec<Sql>> {
        let mut out = Vec::new();
        for (table, columns) in [
            (
                "knowledge_world_nodes",
                "node_id, loupist_id, name, kind, body_json, degree, identity_keys, search_text",
            ),
            (
                "knowledge_world_claims",
                "claim_id, loupist_id, relation, status, valid_at, invalid_at, publication_time, recorded_at_ms, body_json, assertion_json, source_node_id, target_node_id, endpoint_count, search_text",
            ),
            ("knowledge_world_claim_endpoints", "claim_id, node_id, role"),
            (
                "knowledge_world_claim_evidence",
                "claim_id, span_id, source_record_id, publication_time",
            ),
            ("knowledge_world_annotations", "topic_id, body_json"),
            ("knowledge_world_links", "ordinal, left_claim_id, right_claim_id, body_json"),
            ("knowledge_world_witnesses", "owner_kind, owner_id, span_id"),
            ("knowledge_world_dependencies", "record_id, role, revision_digest"),
            ("knowledge_world_tables_state", "revision_id, counts_json, store, seq, content_digest, projection"),
        ] {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT '{table}', {columns} FROM {table} WHERE world_record_id = ?1 ORDER BY {columns}"
                ))
                .unwrap();
            let width = statement.column_count();
            let rows = statement
                .query_map([world_record_id], |row| {
                    (0..width).map(|index| row.get(index)).collect()
                })
                .unwrap();
            for row in rows {
                out.push(row.unwrap());
            }
        }
        out
    }

    /// The rows a fresh `rebuild` from `snapshot_json` writes, read inside a
    /// savepoint that is then rolled back.
    pub(crate) fn rebuilt(
        connection: &Connection,
        world_record_id: &str,
        loupist_id: &str,
        revision_id: &str,
        snapshot_json: &str,
    ) -> Vec<Vec<Sql>> {
        connection
            .execute_batch("SAVEPOINT oracle_rebuild")
            .unwrap();
        super::rebuild(
            connection,
            world_record_id,
            loupist_id,
            revision_id,
            &serde_json::from_str(snapshot_json).unwrap(),
            0,
        )
        .unwrap();
        let rows = contents(connection, world_record_id);
        connection
            .execute_batch("ROLLBACK TO oracle_rebuild; RELEASE oracle_rebuild")
            .unwrap();
        rows
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use rusqlite::Connection;
    use serde_json::Value;

    use super::super::canonical::{canonical_string, revision_digest, to_value};
    use super::super::model::*;
    use super::super::{KnowledgeError, KnowledgeStore, KnowledgeWrite};
    use super::oracle::{contents, rebuilt};

    const WORLD: &str = "rec_world";
    const OWNER: &str = "loupist-a";
    /// Spans the owner's Sources hold, one another Loupist's Source holds, and
    /// one no Source holds.
    const SPANS: [&str; 5] = ["spn_a1", "spn_a2", "spn_b1", "spn_other", "spn_gone"];

    /// SplitMix64: a seeded generator with no dependency.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn below(&mut self, bound: usize) -> usize {
            (self.next() % bound as u64) as usize
        }
        fn chance(&mut self, percent: u64) -> bool {
            self.next() % 100 < percent
        }
        fn pick<'a, T>(&mut self, items: &'a [T]) -> Option<&'a T> {
            (!items.is_empty()).then(|| &items[self.below(items.len())])
        }
    }

    const NAMES: [&str; 8] = [
        "Northwind Traders",
        "Société Lumière",
        "東邦精機",
        "Ålesund Kraft AS",
        "Banco del Sur",
        "Mumbai Freight Ltd",
        "삼한전자",
        "Kaapstad Mining",
    ];
    const KINDS: [&str; 4] = ["Organization", "Place", "Product", "Entity"];
    const RELATIONS: [&str; 4] = ["SUPPLIES", "COMPETES_WITH", "OWNS", "REPORTS"];
    const TIMES: [(TimePrecision, &str); 4] = [
        (TimePrecision::Year, "2024"),
        (TimePrecision::Month, "2025-03"),
        (TimePrecision::Date, "2026-01-15"),
        (TimePrecision::Instant, "2026-06-30T09:00:00+09:00"),
    ];

    fn time(rng: &mut Rng) -> Option<TimePoint> {
        rng.chance(60).then(|| {
            let (precision, value) = TIMES[rng.below(TIMES.len())];
            TimePoint {
                precision,
                value: Some(value.into()),
                approximate: rng.chance(20),
            }
        })
    }

    fn figure(rng: &mut Rng) -> Option<EvidenceFigure> {
        [
            None,
            Some(EvidenceFigure::Matched),
            Some(EvidenceFigure::Rounded),
            Some(EvidenceFigure::NotFound),
        ][rng.below(4)]
    }

    /// The host qualifiers a snapshot holds: an ending, a conflict, and a
    /// restatement that reopened the claim with its gaps.
    fn qualifiers(rng: &mut Rng) -> Vec<Qualifier> {
        let qualifier = |key: &str, value: &str| Qualifier {
            key: key.into(),
            value: value.into(),
        };
        let mut out = Vec::new();
        if rng.chance(20) {
            out.push(qualifier(SUPERSEDED_BY_SPAN, "spn_a2"));
            out.push(qualifier(END_BASIS, "stated"));
        }
        if rng.chance(15) {
            out.push(qualifier(CONFLICTS_WITH_CLAIM, "claim-1"));
        }
        if rng.chance(15) {
            out.push(qualifier(REOPENED_AT, "2026-04-01"));
            out.push(qualifier(REOPENED_BY_SPAN, "spn_b1"));
            out.push(qualifier(LAPSED, "2025-11-30/2026-04-01"));
        }
        out
    }

    fn new_node(rng: &mut Rng, serial: &mut u32) -> GraphNode {
        *serial += 1;
        let mut properties = BTreeMap::new();
        if rng.chance(30) {
            properties.insert("ticker".into(), Value::String("NWT".into()));
        }
        if rng.chance(20) {
            properties.insert(
                "userAliases".into(),
                serde_json::json!(["Nordvind", "ノースウィンド"]),
            );
        }
        GraphNode {
            id: format!("node-{serial}"),
            name: NAMES[rng.below(NAMES.len())].into(),
            aliases: Vec::new(),
            description: String::new(),
            kind: KINDS[rng.below(KINDS.len())].into(),
            source_role: "described".into(),
            properties,
        }
    }

    /// A temporal block as a reading of restatements leaves it: links with
    /// reaffirming witnesses and assertions with their days and reopening.
    fn temporal(rng: &mut Rng, body: &WorldSnapshotBody) -> WorldTemporal {
        let mut temporal = WorldTemporal::default();
        let ids: Vec<&str> = body.claims.iter().map(|claim| claim.id.as_str()).collect();
        if ids.len() < 2 || !rng.chance(50) {
            return temporal;
        }
        let day = |value: &str| TimePoint {
            precision: TimePrecision::Date,
            value: Some(value.into()),
            approximate: false,
        };
        let witness = |span: &str, value: &str| AssertionWitness {
            span: span.into(),
            publication: Some(day(value)),
        };
        temporal.links.push(AssertionLink {
            left: ids[0].into(),
            right: ids[1].into(),
            same_assertion: true,
            selected_by: Some(witness("spn_a1", "2025-11-30")),
            same_assertion_by: Some(witness("spn_a1", "2025-11-30")),
            reaffirmed_by: vec![witness("spn_b1", "2026-04-01")],
        });
        if ids.len() > 2 && rng.chance(70) {
            let mut duplicate = temporal.links[0].clone();
            let mut other_pair = duplicate.clone();
            other_pair.right = ids[2].into();
            duplicate.same_assertion = false;
            temporal.links.extend([other_pair, duplicate]);
            if rng.chance(50) {
                temporal.links.rotate_right(1);
            }
        }
        temporal.assertions.insert(
            ids[1].into(),
            AssertionSources {
                kept_current: None,
                source_ids: ["rec_src_a".to_owned()].into(),
                witness: Some(witness("spn_a1", "2025-11-30")),
                stated: None,
                days: vec![day("2025-11-30"), day("2026-04-01")],
                reopened: Some(Reopened {
                    at: day("2026-04-01"),
                    by_span: "spn_b1".into(),
                }),
                lapsed: vec![Lapse {
                    from: day("2025-11-30"),
                    to: day("2026-04-01"),
                }],
                uncertain: rng
                    .chance(30)
                    .then(|| ("rec_src_b".into(), vec![witness("spn_b1", "2025-12-01")]))
                    .into_iter()
                    .collect(),
                recording_recovered: rng.chance(50),
                reading_identity: rng.chance(30).then_some(ReadingIdentity {
                    original: [1; 32],
                    current: [2; 32],
                }),
            },
        );
        temporal
    }

    fn new_claim(rng: &mut Rng, serial: &mut u32, nodes: &[GraphNode]) -> Option<GraphClaim> {
        let from = rng.pick(nodes)?.id.clone();
        let to = rng.pick(nodes)?.id.clone();
        *serial += 1;
        let mut endpoints = vec![ClaimEndpoint {
            node_id: from.clone(),
            role: "subject".into(),
        }];
        if to != from || rng.chance(50) {
            endpoints.push(ClaimEndpoint {
                node_id: to,
                role: "object".into(),
            });
        }
        Some(GraphClaim {
            id: format!("claim-{serial}"),
            proposition: format!("Statement {serial}"),
            attribution: "filing".into(),
            relation: RELATIONS[rng.below(RELATIONS.len())].into(),
            endpoints,
            qualifiers: qualifiers(rng),
            evidence: (0..rng.below(3))
                .map(|_| EvidenceBinding {
                    span_id: SPANS[rng.below(SPANS.len())].into(),
                    role: BindingRole::Supports,
                    attribution: "filing".into(),
                    figure_check: figure(rng),
                    passage: rng.chance(40).then(|| PassageRange {
                        chunk_index: rng.below(4) as u32,
                        char_start: 10,
                        char_end: 90,
                    }),
                })
                .collect(),
            status: ClaimStatus::Active,
            recorded_at_ms: rng.chance(80).then_some(1_700_000_000_000),
            publication_time: time(rng),
            effective_time: None,
            valid_at: time(rng),
            invalid_at: time(rng),
            expired_at: None,
        })
    }

    /// One publication's edit: nodes and claims added, changed, merged or removed.
    fn step(rng: &mut Rng, serial: &mut u32, body: &mut WorldSnapshotBody) {
        match rng.below(9) {
            0 | 1 => {
                let node = new_node(rng, serial);
                body.nodes.push(node);
            }
            2 | 3 => {
                if let Some(claim) = new_claim(rng, serial, &body.nodes) {
                    body.claims.push(claim);
                }
            }
            4 => {
                if let Some(index) = (!body.nodes.is_empty()).then(|| rng.below(body.nodes.len())) {
                    let node = &mut body.nodes[index];
                    match rng.below(3) {
                        0 => node.name = NAMES[rng.below(NAMES.len())].into(),
                        1 => node.aliases.push(format!("alias {}", rng.below(100))),
                        _ => node.description = format!("Described {}", rng.below(100)),
                    }
                }
            }
            5 => {
                if let Some(index) = (!body.claims.is_empty()).then(|| rng.below(body.claims.len()))
                {
                    let claim = &mut body.claims[index];
                    match rng.below(4) {
                        0 => {
                            claim.status = [
                                ClaimStatus::Active,
                                ClaimStatus::Disputed,
                                ClaimStatus::Withdrawn,
                            ][rng.below(3)]
                        }
                        1 => claim.invalid_at = time(rng),
                        2 => claim.evidence.push(EvidenceBinding {
                            span_id: SPANS[rng.below(SPANS.len())].into(),
                            role: BindingRole::Opposes,
                            attribution: "report".into(),
                            figure_check: figure(rng),
                            passage: None,
                        }),
                        _ => claim.proposition = format!("Revised {}", rng.below(100)),
                    }
                }
            }
            6 => {
                // A merge: the second node's claims move to the first.
                if body.nodes.len() >= 2 {
                    let kept = body.nodes[rng.below(body.nodes.len())].id.clone();
                    let merged = body.nodes[rng.below(body.nodes.len())].id.clone();
                    if kept != merged {
                        body.nodes.retain(|node| node.id != merged);
                        for claim in &mut body.claims {
                            for endpoint in &mut claim.endpoints {
                                if endpoint.node_id == merged {
                                    endpoint.node_id = kept.clone();
                                }
                            }
                            let mut seen = std::collections::BTreeSet::new();
                            claim
                                .endpoints
                                .retain(|e| seen.insert((e.node_id.clone(), e.role.clone())));
                        }
                    }
                }
            }
            7 => {
                if let Some(index) = (!body.nodes.is_empty()).then(|| rng.below(body.nodes.len())) {
                    let removed = body.nodes.remove(index).id;
                    body.claims
                        .retain(|claim| claim.endpoints.iter().all(|e| e.node_id != removed));
                }
            }
            _ => {
                if let Some(index) = (!body.claims.is_empty()).then(|| rng.below(body.claims.len()))
                {
                    body.claims.remove(index);
                }
            }
        }
    }

    /// The Knowledge schema in memory, with Source rows that hold `SPANS`. The
    /// Source rows carry only what the span lookup reads, so references are off.
    fn scratch() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(&super::super::schema::embedded_ddl())
            .unwrap();
        connection
            .execute_batch("PRAGMA foreign_keys = OFF; CREATE TABLE app_settings(id TEXT PRIMARY KEY, data_json TEXT NOT NULL)")
            .unwrap();
        sources(&connection);
        connection
    }

    fn sources(connection: &Connection) {
        connection
            .execute_batch(
                "INSERT INTO knowledge_records VALUES ('rec_src_a', 'source', 'loupist-a', 'A', 1);
                 INSERT INTO knowledge_records VALUES ('rec_src_b', 'source', 'loupist-a', 'B', 1);
                 INSERT INTO knowledge_records VALUES ('rec_src_o', 'source', 'loupist-b', 'O', 1);",
            )
            .unwrap();
        for (record, capture, publication, spans) in [
            (
                "rec_src_a",
                "cap_a",
                Some(r#"{"approximate":false,"precision":"date","value":"2026-02-03"}"#),
                &["spn_a1", "spn_a2"][..],
            ),
            ("rec_src_b", "cap_b", None, &["spn_b1"][..]),
            ("rec_src_o", "cap_o", None, &["spn_other"][..]),
        ] {
            connection
                .execute(
                    "INSERT INTO knowledge_source_captures (record_id, capture_id, source_id,
                       received_at_ms, coverage, authorship, created_at_ms, publication_time_json,
                       origin_locator, provider_identity)
                     VALUES (?1, ?2, 'src', 1, 'metadata_only', 'publisher', 1, ?3, 'locator', 'provider')",
                    rusqlite::params![record, capture, publication],
                )
                .unwrap();
            for span in spans {
                connection
                    .execute(
                        "INSERT INTO knowledge_source_spans VALUES (?1, ?2, ?3, 'rep', '{}', 'digest', '', 1)",
                        rusqlite::params![record, span, capture],
                    )
                    .unwrap();
            }
        }
    }

    /// Each row's `body_json` is its snapshot object's canonical text.
    fn assert_bodies(connection: &Connection, snapshot_json: &str, context: &str) {
        let snapshot: Value = serde_json::from_str(snapshot_json).unwrap();
        for (table, key, column) in [
            ("knowledge_world_nodes", "nodes", "node_id"),
            ("knowledge_world_claims", "claims", "claim_id"),
        ] {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT {column}, body_json FROM {table} WHERE world_record_id = ?1"
                ))
                .unwrap();
            let stored: BTreeMap<String, String> = statement
                .query_map([WORLD], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let expected: BTreeMap<String, String> = snapshot[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| {
                    (
                        item["id"].as_str().unwrap().to_owned(),
                        canonical_string(item),
                    )
                })
                .collect();
            assert_eq!(stored, expected, "{context}: {table} bodies");
            for (id, body) in &stored {
                assert!(
                    snapshot_json.contains(body.as_str()),
                    "{context}: {id} is a byte range of the snapshot"
                );
            }
        }
    }

    type Images = BTreeMap<(&'static str, String), String>;

    struct ExpectedPublication {
        revision: super::RevisionRef,
        snapshot_json: String,
        dependency_json: String,
        images: Images,
    }

    fn generator_images(body: &WorldSnapshotBody, dependencies: &[EvidenceRevision]) -> Images {
        let document = to_value(body).unwrap();
        let mut images = Images::new();
        for (kind, field, id_field) in [
            ("node", "nodes", "id"),
            ("claim", "claims", "id"),
            ("annotation", "annotations", "topicId"),
        ] {
            for item in document[field].as_array().unwrap() {
                images.insert(
                    (kind, item[id_field].as_str().unwrap().into()),
                    canonical_string(item),
                );
            }
        }
        for (claim, assertion) in &body.temporal.assertions {
            images.insert(
                ("assertion", claim.clone()),
                canonical_string(&to_value(assertion).unwrap()),
            );
        }
        let mut links = BTreeMap::<_, Vec<_>>::new();
        for link in &body.temporal.links {
            links
                .entry(format!("{}:{}", link.left, link.right))
                .or_default()
                .push(link);
        }
        for (pair, links) in links {
            images.insert(
                ("links", pair),
                canonical_string(&to_value(&links).unwrap()),
            );
        }
        for dep in dependencies {
            images.insert(
                (
                    "dependency",
                    format!("{}:{}", dep.record_id, dep.role.as_str()),
                ),
                dep.revision_digest.clone(),
            );
        }
        images
    }

    fn assert_store(
        connection: &mut Connection,
        body: &WorldSnapshotBody,
        dependencies: &[EvidenceRevision],
        seq: i64,
        kept: &BTreeMap<i64, ExpectedPublication>,
        context: &str,
    ) {
        use super::world_store as store;
        use std::collections::BTreeSet;
        let current = &kept[&seq];
        assert_eq!(
            store::round_trip(connection, WORLD),
            super::Verdict::Equal,
            "{context}"
        );
        assert_eq!(
            store::replay(connection, WORLD),
            super::Verdict::Equal,
            "{context}"
        );
        let (min, digest): (i64, String) = connection.query_row(
            "SELECT (SELECT MIN(seq) FROM knowledge_world_revisions WHERE world_record_id = ?1),
                    content_digest FROM knowledge_world_tables_state WHERE world_record_id = ?1",
            [WORLD],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(
            store::recompute_digest(connection, WORLD).unwrap(),
            digest,
            "{context}"
        );
        let mut reverse = super::Digest::default();
        let changes = current
            .images
            .iter()
            .rev()
            .map(|((kind, id), image)| super::log::Change {
                kind,
                object_id: id.clone(),
                before_json: None,
                after_json: Some(image.clone()),
            })
            .collect::<Vec<_>>();
        reverse.apply(&changes);
        assert_eq!(reverse.hex(), digest, "{context}: ingestion order");

        let checkpoint_seqs = {
            let mut stmt = connection.prepare("SELECT seq FROM knowledge_world_checkpoints WHERE world_record_id = ?1 ORDER BY seq").unwrap();
            stmt.query_map([WORLD], |row| row.get::<_, i64>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert!((1..=2).contains(&checkpoint_seqs.len()), "{context}");
        assert!(min >= checkpoint_seqs[0], "{context}");
        for checkpoint in checkpoint_seqs {
            let export = store::checkpoint::export_body(connection, WORLD, checkpoint).unwrap();
            let expected = &kept[&checkpoint];
            assert_eq!(export.snapshot_json, expected.snapshot_json, "{context}");
            assert_eq!(
                export.dependency_json, expected.dependency_json,
                "{context}"
            );
            assert_eq!(
                export.revision_id, expected.revision.revision_id,
                "{context}"
            );
            assert_eq!(
                export.revision_digest, expected.revision.revision_digest,
                "{context}"
            );
        }
        assert!(connection.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM knowledge_world_row_log WHERE world_record_id = ?1 AND seq < ?2)",
            rusqlite::params![WORLD, min], |row| row.get::<_, bool>(0)).unwrap(), "{context}");

        let keys = kept
            .range(min..=seq)
            .flat_map(|(_, publication)| publication.images.keys())
            .collect::<BTreeSet<_>>();
        for (at, expected) in kept.range(min..=seq) {
            for key in &keys {
                assert_eq!(
                    super::log::object_at(connection, WORLD, key.0, &key.1, *at)
                        .unwrap()
                        .as_ref(),
                    expected.images.get(*key),
                    "{context}: {key:?} at {at}"
                );
            }
        }
        if min > 1 {
            assert!(
                matches!(
                    super::log::object_at(connection, WORLD, "node", "absent", min - 1),
                    Err(crate::knowledge::KnowledgeError::Invalid(
                        "world_revision_expired"
                    ))
                ),
                "{context}"
            );
        }
        for (kind, id) in keys {
            for entry in super::log::history(connection, WORLD, kind, id)
                .unwrap()
                .into_iter()
                .filter(|e| e.seq > min)
            {
                let lookup = |at: i64| kept[&at].images.get(&(*kind, id.clone()));
                assert_eq!(
                    entry.before_json.as_ref(),
                    lookup(entry.seq - 1),
                    "{context}"
                );
                assert_eq!(entry.after_json.as_ref(), lookup(entry.seq), "{context}");
            }
        }

        // The raw images above include every property. The fixture has no
        // user correction receipts, so neither reader may expose userAliases.
        let mut expected_read = body.clone();
        for node in &mut expected_read.nodes {
            node.properties.remove("userAliases");
        }
        let tx = connection.transaction().unwrap();
        assert_eq!(
            store::load_body(&tx, WORLD, store::Tier::All).unwrap().1,
            expected_read,
            "{context}"
        );
        tx.execute(
            "UPDATE knowledge_world_tables_state SET store = 'tables' WHERE world_record_id = ?1",
            [WORLD],
        )
        .unwrap();
        let (_, assembled) = store::load_body(&tx, WORLD, store::Tier::Live).unwrap();
        assert_eq!(assembled, expected_read, "{context}");
        let claim_ids = body
            .claims
            .iter()
            .map(|claim| claim.id.as_str())
            .chain(["missing"]);
        assert_eq!(
            store::claims(&tx, WORLD, claim_ids)
                .unwrap()
                .into_values()
                .collect::<Vec<_>>(),
            body.claims,
            "{context}"
        );
        let node_ids = body
            .nodes
            .iter()
            .map(|node| node.id.as_str())
            .chain(["missing"]);
        assert_eq!(
            store::nodes(&tx, WORLD, node_ids)
                .unwrap()
                .into_values()
                .collect::<Vec<_>>(),
            expected_read.nodes,
            "{context}"
        );
        for node in &body.nodes {
            let expected = body
                .claims
                .iter()
                .filter(|c| c.endpoints.iter().any(|e| e.node_id == node.id))
                .cloned()
                .collect::<Vec<_>>();
            assert_eq!(
                store::claims_of_node(&tx, WORLD, &node.id).unwrap(),
                expected,
                "{context}"
            );
        }
        let mut spans: BTreeSet<String> =
            body.temporal.witness_spans().map(str::to_owned).collect();
        for claim in &body.claims {
            spans.extend(claim.evidence.iter().map(|binding| binding.span_id.clone()));
            spans.extend(
                [SUPERSEDED_BY_SPAN, REOPENED_BY_SPAN]
                    .into_iter()
                    .filter_map(|key| claim.qualifier(key))
                    .map(str::to_owned),
            );
        }
        spans.extend(
            body.temporal
                .assertions
                .values()
                .filter_map(|a| a.reopened.as_ref())
                .map(|r| r.by_span.clone()),
        );
        spans.extend(
            body.annotations
                .iter()
                .flat_map(|a| a.source_span_ids.iter().cloned()),
        );
        assert_eq!(store::cited_spans(&tx, WORLD).unwrap(), spans, "{context}");
        for span in SPANS.into_iter().chain(["spn_missing"]) {
            assert_eq!(
                store::span_cited(&tx, WORLD, span).unwrap(),
                spans.contains(span),
                "{context}"
            );
        }
        assert_eq!(
            store::dependencies(&tx, WORLD).unwrap(),
            dependencies,
            "{context}"
        );
        tx.rollback().unwrap();
    }

    #[test]
    fn claims_of_node_uses_the_endpoint_index() {
        let connection = scratch();
        let sql = format!(
            "EXPLAIN QUERY PLAN {}",
            super::super::world::reads::CLAIMS_TOUCHING_SQL
        );
        let mut stmt = connection.prepare(&sql).unwrap();
        let plan = stmt
            .query_map([WORLD, "n"], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(
            plan.iter()
                .any(|detail| detail.contains("knowledge_world_claim_endpoints_by_node")),
            "{plan:?}"
        );
    }

    fn run_seed(seed: u64) {
        let mut connection = scratch();
        connection
            .execute(
                "INSERT INTO knowledge_records VALUES (?1, 'world', ?2, 'World', 1)",
                rusqlite::params![WORLD, OWNER],
            )
            .unwrap();
        let mut rng = Rng(seed);
        let mut serial = 0;
        let mut body = WorldSnapshotBody {
            nodes: Vec::new(),
            claims: Vec::new(),
            annotations: Vec::new(),
            relation_vocabulary: Vec::new(),
            temporal: Default::default(),
        };
        let mut kept = BTreeMap::new();
        let mut stamped = false;
        let mut expected = super::world_evidence::Publications::default();
        let mut checks = 0;
        for publication in 0..24 {
            for _ in 0..1 + rng.below(4) {
                step(&mut rng, &mut serial, &mut body);
            }
            body.temporal = temporal(&mut rng, &body);
            body.nodes.sort_by(|a, b| a.id.cmp(&b.id));
            body.claims.sort_by(|a, b| a.id.cmp(&b.id));
            body.relation_vocabulary = super::super::world::relation_vocabulary(&body.claims);
            if rng.chance(50) {
                body.annotations = vec![TopicAnnotation {
                    topic_id: "topic".into(),
                    markdown: format!("Notes {}", rng.below(4)),
                    source_span_ids: vec!["spn_a2".into()],
                }];
            } else {
                body.annotations.clear();
            }
            let dependencies = rng
                .chance(75)
                .then(|| EvidenceRevision {
                    record_id: "rec_src_a".into(),
                    role: DependencyRole::WorldSource,
                    revision_digest: format!("{:064x}", rng.below(3)),
                })
                .into_iter()
                .collect::<Vec<_>>();
            let payload = to_value(&body).unwrap();
            let next = canonical_string(&payload);
            let deps = canonical_string(&to_value(&dependencies).unwrap());
            let revision = format!("rev_{publication:032x}");
            let at_ms = (publication / 6) * 31 * 24 * 60 * 60 * 1_000 + publication;
            let reference = super::RevisionRef {
                revision_id: revision.clone(),
                revision_digest: revision_digest(RecordKind::World, &payload, &dependencies)
                    .unwrap(),
                at_ms,
            };
            let context = format!("seed {seed} publication {publication} (replay with LOUPIST_WORLD_TABLES_SEED={seed})");
            let failed = rng.chance(10);
            if rng.chance(10) {
                connection
                    .execute("DELETE FROM knowledge_world_tables_state", [])
                    .unwrap();
                stamped = false;
            }
            super::world_evidence::track_publications(&connection);
            let tx = connection.transaction().unwrap();
            let previous = super::world_store::publication_head(&tx, WORLD).unwrap();
            if previous.is_some() {
                tx.execute_batch(
                    "UPDATE knowledge_erasure SET armed = 1;
                     DELETE FROM knowledge_world_snapshots;
                     DELETE FROM knowledge_record_revisions;
                     UPDATE knowledge_erasure SET armed = 0;",
                )
                .unwrap();
            }
            tx.execute(
                "INSERT INTO knowledge_record_revisions VALUES (?1,?2,?3,?4,?5,?6)",
                rusqlite::params![
                    revision,
                    WORLD,
                    reference.revision_digest,
                    next,
                    deps,
                    at_ms
                ],
            )
            .unwrap();
            super::super::world::insert_snapshot(
                &tx,
                &format!("snp_{publication:032x}"),
                WORLD,
                &revision,
                &reference.revision_digest,
                &next,
                at_ms,
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_record_heads VALUES (?1,?2)
                 ON CONFLICT(record_id) DO UPDATE SET revision_id = excluded.revision_id",
                rusqlite::params![WORLD, revision],
            )
            .unwrap();
            if failed {
                tx.execute_batch(
                    "CREATE TEMP TRIGGER seed_failure BEFORE INSERT ON main.knowledge_world_revisions
                     BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                ).unwrap();
            }
            let seq = super::log::next_seq(&tx, WORLD).unwrap();
            super::after_publication(
                &tx,
                super::Publication {
                    world: WORLD,
                    owner: OWNER,
                    previous: previous.as_ref(),
                    payload: &payload,
                    body: &body,
                    dependencies: &dependencies,
                    next: super::Snapshot {
                        revision: &reference,
                        snapshot_json: &next,
                        dependency_json: &deps,
                    },
                    origin: "fixture",
                    identity_decisions: &[],
                },
            )
            .unwrap();
            if failed {
                tx.execute_batch("DROP TRIGGER temp.seed_failure").unwrap();
            }
            tx.commit().unwrap();
            let before_check = super::world_evidence::read(&connection, WORLD)
                .unwrap()
                .unwrap();
            assert_eq!(
                before_check.checks.equal, checks,
                "{context}: no check before commit"
            );
            super::world_evidence::finish_publications(&connection);
            if failed {
                expected.failed += 1;
                assert_eq!(
                    super::verify(&connection, WORLD),
                    super::Verdict::Unstamped,
                    "{context}"
                );
            } else {
                if stamped {
                    expected.applied += 1;
                    checks += u32::from(expected.applied.is_multiple_of(16));
                } else {
                    expected.rebuilt += 1;
                    checks += 1;
                }
                assert_eq!(
                    contents(&connection, WORLD),
                    rebuilt(&connection, WORLD, OWNER, &revision, &next),
                    "{context}: the tables equal a rebuild row for row"
                );
                assert_eq!(
                    super::verify(&connection, WORLD),
                    super::Verdict::Equal,
                    "{context}"
                );
                assert_bodies(&connection, &next, &context);
                kept.insert(
                    seq,
                    ExpectedPublication {
                        revision: reference,
                        snapshot_json: next,
                        dependency_json: deps,
                        images: generator_images(&body, &dependencies),
                    },
                );
                assert_store(&mut connection, &body, &dependencies, seq, &kept, &context);
            }
            let evidence = super::world_evidence::read(&connection, WORLD)
                .unwrap()
                .unwrap();
            assert_eq!(evidence.publications, expected, "{context}");
            assert_eq!(evidence.checks.equal, checks, "{context}");
            assert_eq!(evidence.checks.mismatch, 0, "{context}");
            stamped = !failed;
        }
    }

    #[test]
    fn apply_equals_rebuild_over_seeded_publication_sequences() {
        let seeds: Vec<u64> = match std::env::var("LOUPIST_WORLD_TABLES_SEED") {
            Ok(seed) => vec![seed.parse().expect("a numeric seed")],
            Err(_) => {
                let count = crate::commands::knowledge::as_of_oracle::oracle_seed_count(24);
                (0..count).collect()
            }
        };
        let workers = std::thread::available_parallelism()
            .map_or(2, |count| count.get().min(4))
            .min(seeds.len().max(1));
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| loop {
                    let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some(&seed) = seeds.get(index) else {
                        break;
                    };
                    run_seed(seed);
                });
            }
        });
    }

    #[test]
    fn evidence_names_the_owners_source_and_its_publication_time() {
        let connection = scratch();
        let evidence: Vec<Value> = ["spn_a1", "spn_b1", "spn_other", "spn_gone", "spn_a1"]
            .iter()
            .map(|span| serde_json::json!({"spanId": span, "role": "supports", "attribution": "filing"}))
            .collect();
        let snapshot = serde_json::json!({
            "annotations": [], "relationVocabulary": [],
            "nodes": [{"id": "n1", "name": "Banco del Sur", "aliases": [], "description": "",
                       "kind": "Organization", "sourceRole": "described", "properties": {}}],
            "claims": [{"id": "c1", "proposition": "Reports a figure", "attribution": "filing",
                        "relation": "REPORTS", "endpoints": [{"nodeId": "n1", "role": "subject"}],
                        "qualifiers": [], "status": "active", "recordedAtMs": null,
                        "publicationTime": null, "effectiveTime": null, "validAt": null,
                        "invalidAt": null, "expiredAt": null,
                        "evidence": evidence}],
        });
        super::rebuild(&connection, WORLD, OWNER, "rev_1", &snapshot, 5).unwrap();
        let mut statement = connection
            .prepare("SELECT span_id, source_record_id, publication_time FROM knowledge_world_claim_evidence ORDER BY span_id")
            .unwrap();
        let rows: Vec<(String, Option<String>, Option<String>)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let publication = r#"{"approximate":false,"precision":"date","value":"2026-02-03"}"#;
        assert_eq!(
            rows,
            vec![
                (
                    "spn_a1".into(),
                    Some("rec_src_a".into()),
                    Some(publication.into())
                ),
                ("spn_b1".into(), Some("rec_src_b".into()), None),
                ("spn_gone".into(), None, None),
                ("spn_other".into(), None, None),
            ]
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT revision_id, built_at_ms, counts_json FROM knowledge_world_tables_state",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?)),
                )
                .unwrap(),
            (
                "rev_1".into(),
                5,
                r#"{"claims":1,"endpoints":1,"evidence":4,"nodes":1}"#.into()
            )
        );
    }

    // --- Through publication -------------------------------------------------

    fn open_store() -> (tempfile::TempDir, KnowledgeStore) {
        let directory = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        (directory, store)
    }

    fn node(id: &str, name: &str) -> GraphNode {
        GraphNode {
            id: id.into(),
            name: name.into(),
            aliases: Vec::new(),
            description: String::new(),
            kind: "Organization".into(),
            source_role: "described".into(),
            properties: BTreeMap::new(),
        }
    }

    fn claim(id: &str, from: &str, to: &str, span: Option<&str>) -> GraphClaim {
        GraphClaim {
            id: id.into(),
            proposition: format!("{from} supplies {to}"),
            attribution: "filing".into(),
            relation: "SUPPLIES".into(),
            endpoints: vec![
                ClaimEndpoint {
                    node_id: from.into(),
                    role: "supplier".into(),
                },
                ClaimEndpoint {
                    node_id: to.into(),
                    role: "customer".into(),
                },
            ],
            qualifiers: Vec::new(),
            evidence: span
                .map(|span| EvidenceBinding {
                    span_id: span.into(),
                    role: BindingRole::Supports,
                    attribution: "filing".into(),
                    figure_check: None,
                    passage: None,
                })
                .into_iter()
                .collect(),
            status: ClaimStatus::Active,
            recorded_at_ms: Some(1),
            publication_time: None,
            effective_time: None,
            valid_at: None,
            invalid_at: None,
            expired_at: None,
        }
    }

    fn seal(
        store: &KnowledgeStore,
        world: &str,
        expected: Option<&str>,
        actor: &str,
        nodes: Vec<GraphNode>,
        claims: Vec<GraphClaim>,
        dependencies: Vec<EvidenceRevision>,
    ) -> WorldRevision {
        store
            .transact(|write| {
                super::super::world::seal_world_with_actor(
                    write.tx,
                    SealWorld {
                        loupist_id: OWNER.into(),
                        record_id: world.into(),
                        expected_revision_id: expected.map(str::to_owned),
                        at_ms: 10,
                        nodes: nodes.clone(),
                        claims: claims.clone(),
                        annotations: Vec::new(),
                        dependencies: dependencies.clone(),
                    },
                    actor,
                    None,
                    None,
                    &[],
                )
            })
            .unwrap()
    }

    fn new_world(store: &KnowledgeStore) -> String {
        store
            .create_record(CreateRecord {
                loupist_id: OWNER.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap()
            .record_id
    }

    /// The head's stamp and whether the tables equal a rebuild of its snapshot.
    fn state(write: &KnowledgeWrite<'_>, world: &str) -> (Option<String>, String, bool) {
        let head: String = write
            .tx
            .query_row(
                "SELECT revision_id FROM knowledge_record_heads WHERE record_id = ?1",
                [world],
                |row| row.get(0),
            )
            .unwrap();
        let snapshot: String = write
            .tx
            .query_row(
                "SELECT snapshot_json FROM knowledge_world_snapshots WHERE revision_id = ?1",
                [&head],
                |row| row.get(0),
            )
            .unwrap();
        let stamp = super::stamp(write.tx, world)
            .unwrap()
            .map(|s| s.revision_id);
        let equal = contents(write.tx, world) == rebuilt(write.tx, world, OWNER, &head, &snapshot);
        (stamp, head, equal)
    }

    #[test]
    fn publication_moves_the_stamp_and_a_failed_build_still_publishes_unstamped() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let first = seal(
            &store,
            &world,
            None,
            "user",
            vec![node("n1", "Northwind"), node("n2", "東邦精機")],
            vec![claim("c1", "n1", "n2", None)],
            Vec::new(),
        );
        let second = seal(
            &store,
            &world,
            Some(&first.revision_id),
            "user",
            vec![node("n1", "Northwind"), node("n3", "Banco del Sur")],
            vec![claim("c2", "n3", "n1", None)],
            Vec::new(),
        );
        store
            .read(|write| {
                assert_eq!(
                    state(write, &world),
                    (
                        Some(second.revision_id.clone()),
                        second.revision_id.clone(),
                        true
                    )
                );
                Ok(())
            })
            .unwrap();
        // Any failure inside the build: here, every claim row is refused.
        store
            .transact(|write| {
                write.tx.execute_batch(
                    "CREATE TEMP TRIGGER world_tables_injected BEFORE INSERT ON main.knowledge_world_claims
                     BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let third = seal(
            &store,
            &world,
            Some(&second.revision_id),
            "user",
            vec![node("n1", "Northwind"), node("n3", "Banco del Sur")],
            vec![claim("c2", "n3", "n1", None), claim("c3", "n1", "n3", None)],
            Vec::new(),
        );
        store
            .read(|write| {
                let head = super::super::revision::current_head(write.tx, &world)?;
                assert_eq!(
                    head,
                    Some(third.revision_id.clone()),
                    "the publication committed"
                );
                assert_eq!(
                    super::stamp(write.tx, &world)?,
                    None,
                    "the stamp is cleared"
                );
                assert!(
                    contents(write.tx, &world).is_empty(),
                    "no stale row is left"
                );
                Ok(())
            })
            .unwrap();
        store
            .transact(|write| {
                write
                    .tx
                    .execute_batch("DROP TRIGGER temp.world_tables_injected")?;
                Ok(())
            })
            .unwrap();
        let fourth = seal(
            &store,
            &world,
            Some(&third.revision_id),
            "user",
            vec![node("n1", "Northwind")],
            Vec::new(),
            Vec::new(),
        );
        store
            .read(|write| {
                assert_eq!(
                    state(write, &world),
                    (
                        Some(fourth.revision_id.clone()),
                        fourth.revision_id.clone(),
                        true
                    ),
                    "an unstamped World is rebuilt at its next publication"
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn verify_is_read_only_and_reports_one_row_for_each_corruption() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let head = seal(
            &store,
            &world,
            None,
            "user",
            vec![node("n1", "Northwind"), node("n2", "Southwind")],
            vec![claim("c1", "n1", "n2", None)],
            Vec::new(),
        );
        use super::Verdict;
        store.read(|write| {
            let tx = write.tx;
            assert_eq!(super::verify(tx, &world), Verdict::Equal);
            for (mutation, expected) in [
                ("UPDATE knowledge_world_claims SET body_json = '{}'", Verdict::Mismatch(BTreeMap::from([("knowledge_world_claims", 1)]))),
                ("UPDATE knowledge_world_claim_endpoints SET role = 'corrupt' WHERE role = 'supplier'", Verdict::Mismatch(BTreeMap::from([("knowledge_world_claim_endpoints", 1)]))),
                ("UPDATE knowledge_world_tables_state SET revision_id = 'rev_incorrect'", Verdict::Mismatch(BTreeMap::from([("knowledge_world_tables_state", 1)]))),
                ("UPDATE knowledge_world_tables_state SET counts_json = '{}'", Verdict::Mismatch(BTreeMap::from([("knowledge_world_tables_state", 1)]))),
                ("DELETE FROM knowledge_world_tables_state", Verdict::Unstamped),
            ] {
                tx.execute_batch("SAVEPOINT corruption")?;
                tx.execute(mutation, [])?;
                let before = tx.total_changes();
                assert_eq!(super::verify(tx, &world), expected, "{mutation}");
                assert_eq!(tx.total_changes(), before, "verify must be read-only");
                tx.execute_batch("ROLLBACK TO corruption; RELEASE corruption")?;
                assert_eq!(super::verify(tx, &world), Verdict::Equal);
            }
            assert_eq!(super::stamp(tx, &world)?.unwrap().revision_id, head.revision_id);
            Ok(())
        }).unwrap();
    }

    #[test]
    fn evidence_contains_no_world_content_even_after_a_mismatch() {
        const CANARY: &str = "privateWorldCanary";
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let first = format!("{CANARY}-first");
        let second = format!("{CANARY}-second");
        let revision = seal(
            &store,
            &world,
            None,
            "user",
            vec![node(&first, &first), node(&second, &second)],
            vec![claim(&format!("{CANARY}-claim"), &first, &second, None)],
            Vec::new(),
        );
        let connection = store.connection.lock().unwrap();
        connection
            .execute(
                "UPDATE knowledge_world_nodes SET body_json = '{}' WHERE node_id = ?1",
                [&first],
            )
            .unwrap();
        super::world_evidence::check(&connection, &world, &revision.revision_id).unwrap();
        assert_eq!(super::verify(&connection, &world), super::Verdict::Equal);
        let raw: String = connection
            .query_row(
                "SELECT data_json FROM app_settings WHERE id = ?1",
                [format!("world_storage_evidence:{world}")],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!raw.contains(CANARY));
        let row: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(row["checks"]["mismatch"], 1);
        assert_eq!(row["publications"]["rebuilt"], 2);
        assert_eq!(
            row["lastMismatch"]["tables"],
            serde_json::json!({"knowledge_world_nodes":1})
        );
    }

    #[test]
    fn repairing_a_head_without_history_establishes_a_replayable_baseline() {
        for projection in [1, 2] {
            let (_directory, store) = open_store();
            let world = new_world(&store);
            let head = seal(
                &store,
                &world,
                None,
                "user",
                vec![node("n1", "Northwind")],
                vec![],
                vec![],
            );
            let connection = store.connection.lock().unwrap();
            connection
                .execute_batch(
                    "DELETE FROM knowledge_world_revisions; DELETE FROM knowledge_world_row_log;",
                )
                .unwrap();
            connection.execute(
                "UPDATE knowledge_world_tables_state SET projection = ?1, seq = 0 WHERE world_record_id = ?2",
                rusqlite::params![projection, world],
            ).unwrap();
            assert!(matches!(
                super::verify(&connection, &world),
                super::Verdict::Mismatch(_)
            ));
            super::world_evidence::check(&connection, &world, &head.revision_id).unwrap();
            let seq: i64 = connection.query_row(
                "SELECT r.seq FROM knowledge_world_revisions r JOIN knowledge_world_tables_state s
                   ON r.world_record_id = s.world_record_id AND r.revision_id = s.revision_id AND r.seq = s.seq
                 WHERE s.world_record_id = ?1 AND s.projection = 2",
                [&world], |row| row.get(0),
            ).unwrap();
            assert_eq!(seq, 2, "the existing checkpoint reserves sequence 1");
            assert_eq!(super::verify(&connection, &world), super::Verdict::Equal);
            assert_eq!(
                super::world_store::replay(&connection, &world),
                super::Verdict::Equal
            );
            let repaired = super::world_evidence::read(&connection, &world)
                .unwrap()
                .unwrap();
            super::world_evidence::check(&connection, &world, &head.revision_id).unwrap();
            let next = super::world_evidence::read(&connection, &world)
                .unwrap()
                .unwrap();
            assert_eq!(
                next.last_check.unwrap().result,
                super::world_evidence::CheckResult::Equal
            );
            assert_eq!(next.publications.rebuilt, repaired.publications.rebuilt);
            let repaired = to_value(&repaired.checks).unwrap();
            assert_eq!(
                to_value(&next.checks).unwrap()["replayMismatch"],
                repaired["replayMismatch"]
            );
        }
    }

    #[test]
    fn equal_round_trip_cannot_hide_an_unrepaired_mismatch_or_start_soak() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let head = seal(
            &store,
            &world,
            None,
            "user",
            vec![node("n1", "Northwind")],
            vec![],
            vec![],
        );
        let connection = store.connection.lock().unwrap();
        connection
            .execute(
                "DELETE FROM app_settings WHERE id = ?1",
                [format!("world_storage_evidence:{world}")],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO knowledge_world_witnesses VALUES (?1, 'annotation', 'gone', 'orphan')",
                [&world],
            )
            .unwrap();
        connection
            .execute_batch(
                "CREATE TEMP TRIGGER stop_repair BEFORE DELETE ON main.knowledge_world_nodes
             BEGIN SELECT RAISE(ROLLBACK, 'block repair'); END;",
            )
            .unwrap();
        assert!(super::world_evidence::check(&connection, &world, &head.revision_id).is_err());
        let read = || {
            to_value(
                &super::world_evidence::read(&connection, &world)
                    .unwrap()
                    .unwrap(),
            )
            .unwrap()
        };
        let broken = read();
        assert_eq!(broken["lastCheck"]["result"], "mismatch");
        assert!(broken["soak"]["firstCompleteAtMs"].is_null());
        assert_eq!(broken["soak"]["roundTripDays"], serde_json::json!([]));
        assert_eq!(broken["checks"]["roundTripEqual"], 1);
        connection
            .execute_batch("DROP TRIGGER temp.stop_repair")
            .unwrap();

        super::world_evidence::check(&connection, &world, &head.revision_id).unwrap();
        let repaired = read();
        assert_eq!(repaired["lastCheck"]["result"], "equal");
        assert_eq!(repaired["checks"]["mismatch"], 2);
        assert_eq!(
            repaired["lastMismatch"]["tables"],
            broken["lastMismatch"]["tables"]
        );
        assert_eq!(repaired["soak"]["roundTripDays"], serde_json::json!([]));
        super::world_evidence::check(&connection, &world, &head.revision_id).unwrap();
        assert_eq!(read()["soak"]["roundTripDays"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn centre_node_reads_a_table_backed_world_without_a_snapshot() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let head = seal(
            &store,
            &world,
            None,
            "user",
            vec![
                node("n1", "Northwind"),
                node("n2", "Southwind"),
                node("n3", "Outside"),
            ],
            vec![claim("c1", "n1", "n2", None)],
            vec![],
        );
        store.transact(|write| {
            write.tx.execute_batch("UPDATE knowledge_erasure SET armed = 1 WHERE id = 1;")?;
            write.tx.execute("DELETE FROM knowledge_world_snapshots WHERE record_id = ?1", [&world])?;
            write.tx.execute_batch("UPDATE knowledge_erasure SET armed = 0 WHERE id = 1;")?;
            write.tx.execute("UPDATE knowledge_world_tables_state SET store = 'tables' WHERE world_record_id = ?1", [&world])?;
            Ok(())
        }).unwrap();
        let result = store.query_world(serde_json::from_value(serde_json::json!({
            "loupistId": OWNER, "recordId": world, "revisionId": head.revision_id, "centerNodeId": "n1",
        })).unwrap()).unwrap();
        assert_eq!(result.revision_digest, head.revision_digest);
        assert_eq!(
            result
                .nodes
                .iter()
                .map(|node| node.id.as_str())
                .collect::<Vec<_>>(),
            ["n1", "n2"]
        );
        assert_eq!(result.edges.len(), 1);
    }

    #[test]
    fn restore_provenance_records_restore_for_a_user_publication() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let first = seal(&store, &world, None, "user", vec![], vec![], vec![]);
        store
            .transact(|write| {
                let restored = super::super::world::seal_world_with_provenance(
                    write.tx,
                    SealWorld {
                        loupist_id: OWNER.into(),
                        record_id: world.clone(),
                        expected_revision_id: Some(first.revision_id),
                        at_ms: 22,
                        nodes: vec![],
                        claims: vec![],
                        annotations: vec![],
                        dependencies: vec![],
                    },
                    "user",
                    Some(serde_json::json!({"kind": "world_restore", "checkpointSeq": 1})),
                    None,
                )?;
                let origin: String = write.tx.query_row(
                    "SELECT origin FROM knowledge_world_revisions WHERE revision_id = ?1",
                    [&restored.revision_id],
                    |row| row.get(0),
                )?;
                assert_eq!(origin, "restore");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn checks_record_alias_link_and_log_corruption_before_repair() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        let nodes = vec![node("n1", "Northwind"), node("n2", "Southwind")];
        let claims = vec![claim("c1", "n1", "n2", None), claim("c2", "n2", "n1", None)];
        let first = seal(
            &store,
            &world,
            None,
            "user",
            nodes.clone(),
            claims.clone(),
            vec![],
        );
        let second = store
            .transact(|write| {
                super::super::world::seal_world_with_provenance(
                    write.tx,
                    SealWorld {
                        loupist_id: OWNER.into(),
                        record_id: world.clone(),
                        expected_revision_id: Some(first.revision_id.clone()),
                        at_ms: 11,
                        nodes,
                        claims,
                        annotations: vec![],
                        dependencies: vec![],
                    },
                    "user",
                    None,
                    Some(WorldTemporal {
                        links: vec![AssertionLink {
                            left: "c1".into(),
                            right: "c2".into(),
                            same_assertion: false,
                            selected_by: None,
                            same_assertion_by: None,
                            reaffirmed_by: vec![],
                        }],
                        assertions: BTreeMap::new(),
                    }),
                )
            })
            .unwrap();
        let latest = seal(
            &store,
            &world,
            Some(&second.revision_id),
            "user",
            vec![node("n1", "Northwind"), node("n2", "Southwind")],
            vec![claim("c1", "n1", "n2", None), claim("c2", "n2", "n1", None)],
            vec![],
        );
        let connection = store.connection.lock().unwrap();
        // The latest publication retained the link and emitted no ordinal image.
        assert_eq!(
            super::log::history(&connection, &world, "link_order", "0")
                .unwrap()
                .len(),
            1
        );
        for seq in [2, 3] {
            assert_eq!(
                super::log::object_at(&connection, &world, "link_order", "0", seq)
                    .unwrap()
                    .as_deref(),
                Some(r#""c1:c2""#)
            );
        }
        for (sql, check, table) in [
            (
                r#"UPDATE knowledge_world_nodes SET body_json = json_set(body_json, '$.aliases', json('["changed"]')) WHERE node_id = 'n1'"#,
                "round_trip",
                "knowledge_world_nodes",
            ),
            (
                "DELETE FROM knowledge_world_links",
                "round_trip",
                "knowledge_world_links",
            ),
            (
                "UPDATE knowledge_world_row_log SET after_json = '[]' WHERE kind = 'links'",
                "replay",
                "knowledge_world_row_log",
            ),
        ] {
            assert_eq!(connection.execute(sql, []).unwrap(), 1);
            super::world_evidence::check(&connection, &world, &latest.revision_id).unwrap();
            let evidence = to_value(
                &super::world_evidence::read(&connection, &world)
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(evidence["lastCheck"]["result"], "equal");
            assert_eq!(evidence["soak"]["roundTripDays"], serde_json::json!([]));
            assert_eq!(evidence["lastMismatch"]["check"], check);
            assert_eq!(
                evidence["lastMismatch"]["tables"],
                serde_json::json!({(table): 1})
            );
            assert_eq!(
                super::world_store::round_trip(&connection, &world),
                super::Verdict::Equal
            );
            assert_eq!(
                super::world_store::replay(&connection, &world),
                super::Verdict::Equal
            );
        }
    }

    #[test]
    fn log_failure_expires_pins_and_erasure_purges_the_saved_content() {
        for (provenance, history_origin) in [
            ("memory_reset", "reset"),
            ("shared_pack_removed", "pack_removal"),
        ] {
            let (_directory, store) = open_store();
            let world = new_world(&store);
            let old = seal(
                &store,
                &world,
                None,
                "user",
                vec![node("n1", "Old canary")],
                vec![],
                vec![],
            );
            store.transact(|write| {
                write.tx.execute(
                    "INSERT INTO knowledge_world_identity_log
                     (world_record_id, decision_id, seq, at_ms, origin, kind, survivor_node_id, absorbed_json,
                      survivor_before_json, added_aliases_json)
                     VALUES (?1, 'id', 1, 1, 'repair', 'merged', 'n1', 'Old canary', 'Old canary', 'Old canary')",
                    [&world],
                )?;
                write.tx.execute(
                    "INSERT INTO knowledge_world_identity_claims (world_record_id, decision_id, claim_id, role, dropped_json)
                     VALUES (?1, 'id', 'c1', 'subject', 'Old canary')",
                    [&world],
                )?;
                write.tx.execute_batch(
                    "CREATE TEMP TRIGGER log_failure BEFORE INSERT ON main.knowledge_world_row_log
                     BEGIN SELECT RAISE(ABORT, 'injected log failure'); END;",
                )?;
                Ok(())
            }).unwrap();
            let failed = seal(
                &store,
                &world,
                Some(&old.revision_id),
                "user",
                vec![node("n2", "New")],
                vec![],
                vec![],
            );
            store.transact(|write| {
                let tx = write.tx;
                assert!(contents(tx, &world).is_empty());
                assert!(super::log::history(tx, &world, "node", "n1")?.is_empty());
                assert!(matches!(super::log::object_at(tx, &world, "node", "n1", 1),
                    Err(crate::knowledge::KnowledgeError::Invalid("world_revision_expired"))));
                assert!(super::checkpoint::export_body(tx, &world, 1)?.snapshot_json.contains("Old canary"));
                assert!(tx.query_row("SELECT absorbed_json = 'Old canary' FROM knowledge_world_identity_log", [], |row| row.get::<_, bool>(0))?);
                assert_eq!(super::super::revision::current_head(tx, &world)?, Some(failed.revision_id.clone()));
                tx.execute_batch("DROP TRIGGER temp.log_failure")?;
                super::super::world::seal_world_with_provenance(tx, SealWorld {
                    loupist_id: OWNER.into(), record_id: world.clone(),
                    expected_revision_id: Some(failed.revision_id), at_ms: 12,
                    nodes: vec![], claims: vec![], annotations: vec![], dependencies: vec![],
                }, "user", Some(serde_json::json!({"kind": provenance})), None)?;
                assert!(tx.query_row(
                    "SELECT c.seq = 2 AND c.reason = 'after_reset' AND c.snapshot_json NOT LIKE '%Old canary%'
                         AND r.origin = ?1
                     FROM knowledge_world_checkpoints c JOIN knowledge_world_revisions r
                       ON r.world_record_id = c.world_record_id AND r.seq = c.seq",
                    [history_origin], |row| row.get::<_, bool>(0),
                )?);
                assert!(matches!(super::checkpoint::export_body(tx, &world, 1), Err(crate::knowledge::KnowledgeError::NotFound)));
                assert!(tx.query_row(
                    "SELECT absorbed_json IS NULL AND survivor_before_json IS NULL AND added_aliases_json IS NULL
                            AND dropped_json IS NULL
                     FROM knowledge_world_identity_log JOIN knowledge_world_identity_claims USING(world_record_id, decision_id)",
                    [], |row| row.get::<_, bool>(0),
                )?);
                assert_eq!(super::world_store::replay(tx, &world), super::Verdict::Equal);
                Ok(())
            }).unwrap();
        }
    }

    #[test]
    fn checkpoint_interval_and_restore_preserve_the_target_and_previous_head() {
        use super::checkpoint::{self, Reason};
        let connection = scratch();
        let snapshot = |seq, reason| {
            let id = format!("rev_{seq:032x}");
            let head = super::RevisionRef {
                revision_id: id.clone(),
                revision_digest: id,
                at_ms: seq,
            };
            checkpoint::take(
                &connection,
                WORLD,
                seq,
                "{}",
                &super::Snapshot {
                    revision: &head,
                    snapshot_json: "{}",
                    dependency_json: "[]",
                },
                reason,
                seq,
            )
            .unwrap();
        };
        snapshot(1, Reason::First);
        assert!(checkpoint::due(&connection, WORLD, 200, 200)
            .unwrap()
            .is_none());
        assert!(matches!(
            checkpoint::due(&connection, WORLD, 201, 201).unwrap(),
            Some(Reason::Periodic)
        ));
        snapshot(201, Reason::Periodic);
        snapshot(225, Reason::BeforeRestore { target_seq: 1 });
        assert!(checkpoint::export_body(&connection, WORLD, 1).is_ok());
        assert!(checkpoint::export_body(&connection, WORLD, 201).is_err());
        assert!(checkpoint::export_body(&connection, WORLD, 225).is_ok());
    }

    #[test]
    fn evidence_write_failure_keeps_the_publication_and_its_stamp() {
        let (_directory, store) = open_store();
        let world = new_world(&store);
        store
            .transact(|write| {
                write.tx.execute_batch(
                    "CREATE TEMP TRIGGER evidence_failure BEFORE INSERT ON main.app_settings
                 WHEN NEW.id LIKE 'world_storage_evidence:%'
                 BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let revision = seal(
            &store,
            &world,
            None,
            "user",
            vec![node("n1", "Northwind")],
            Vec::new(),
            Vec::new(),
        );
        store
            .read(|write| {
                assert_eq!(super::world_evidence::read(write.tx, &world)?, None);
                assert_eq!(
                    super::super::revision::current_head(write.tx, &world)?,
                    Some(revision.revision_id.clone())
                );
                assert_eq!(super::verify(write.tx, &world), super::Verdict::Equal);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn evidence_write_that_rolls_back_the_transaction_stops_the_publication() {
        let (directory, store) = open_store();
        let world = new_world(&store);
        store
            .transact(|write| {
                write.tx.execute_batch(
                    "CREATE TEMP TRIGGER evidence_failure BEFORE INSERT ON main.app_settings
                     WHEN NEW.id GLOB 'world_storage_evidence:*'
                     BEGIN SELECT RAISE(ROLLBACK, 'evidence rollback'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let outcome = store.seal_world(SealWorld {
            loupist_id: OWNER.into(),
            record_id: world.clone(),
            expected_revision_id: None,
            at_ms: 10,
            nodes: vec![node("n1", "Northwind"), node("n2", "Southwind")],
            claims: vec![claim("c1", "n1", "n2", None)],
            annotations: Vec::new(),
            dependencies: Vec::new(),
        });
        assert!(
            matches!(
                outcome,
                Err(KnowledgeError::Sqlite(rusqlite::Error::SqliteFailure(_, Some(ref message))))
                    if message == "evidence rollback"
            ),
            "the publication must return the trigger error before indexing: {outcome:?}",
        );

        drop(store);
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        store
            .read(|write| {
                for table in [
                    "knowledge_record_heads",
                    "knowledge_record_revisions",
                    "knowledge_world_snapshots",
                    "knowledge_growth_events",
                    "knowledge_search_documents",
                ] {
                    let rows: u32 = write.tx.query_row(
                        &format!("SELECT count(*) FROM {table} WHERE record_id = ?1"),
                        [&world],
                        |row| row.get(0),
                    )?;
                    assert_eq!(rows, 0, "{table} contains an orphaned publication row");
                }
                assert!(contents(write.tx, &world).is_empty());
                assert_eq!(super::world_evidence::read(write.tx, &world)?, None);
                Ok(())
            })
            .unwrap();
    }

    fn retain(store: &KnowledgeStore, bytes: &[u8], chat: Option<&str>) -> RetainedSource {
        store
            .retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: OWNER.into(),
                at_ms: 2,
                title: "Annual report".into(),
                source_class: SourceClass::PublisherDocument,
                origin_locator: "https://example.test/report".into(),
                provider_identity: "example-publisher".into(),
                authorship: Authorship::Publisher,
                coverage: Coverage::IncludedFull,
                origin_chat_id: chat.map(str::to_owned),
                request_ref: None,
                declared_digest: None,
                publication_time: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: "doc-report".into(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: bytes.to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: bytes.len() as u64,
                    },
                    context_note: "exact retained range".into(),
                }),
            })
            .unwrap()
    }

    #[test]
    fn memory_reset_and_owner_erasure_remove_the_rows() {
        let (_directory, store) = open_store();
        let own = retain(&store, b"Research the Loupist saved", Some("chat-research"));
        let world = new_world(&store);
        let dependencies = vec![EvidenceRevision {
            record_id: own.record_id.clone(),
            revision_digest: own.revision_digest.clone(),
            role: DependencyRole::WorldSource,
        }];
        let nodes = vec![node("user-a", "User A"), node("user-b", "User B")];
        let first = seal(
            &store,
            &world,
            None,
            "user",
            nodes.clone(),
            vec![claim(
                "user-claim",
                "user-a",
                "user-b",
                own.span_id.as_deref(),
            )],
            dependencies.clone(),
        );
        let mut more = nodes;
        more.extend([node("own-a", "Own A"), node("own-b", "Own B")]);
        seal(
            &store,
            &world,
            Some(&first.revision_id),
            "loupist",
            more,
            vec![
                claim("user-claim", "user-a", "user-b", own.span_id.as_deref()),
                claim("owned", "own-a", "own-b", None),
            ],
            dependencies,
        );
        let claims = |write: &KnowledgeWrite<'_>| -> Vec<String> {
            let mut statement = write
                .tx
                .prepare("SELECT claim_id FROM knowledge_world_claims ORDER BY claim_id")
                .unwrap();
            let ids = statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            ids
        };
        store
            .read(|write| {
                assert_eq!(claims(write), ["owned", "user-claim"]);
                let source: String = write.tx.query_row(
                    "SELECT source_record_id FROM knowledge_world_claim_evidence WHERE claim_id = 'user-claim'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(source, own.record_id);
                Ok(())
            })
            .unwrap();
        let before_reset = store
            .read(|write| super::world_evidence::read(write.tx, &world))
            .unwrap()
            .unwrap();
        let counts = store
            .read(|write| super::super::memory_reset::preview(write.tx, OWNER))
            .unwrap();
        store
            .transact(|write| {
                super::super::memory_reset::reset(write.tx, write.blobs, OWNER, &counts, 20)
            })
            .unwrap();
        store
            .read(|write| {
                assert_eq!(
                    claims(write),
                    ["user-claim"],
                    "the reset claim's row is gone"
                );
                let evidence = super::world_evidence::read(write.tx, &world)?.unwrap();
                assert_eq!(
                    evidence.publications.rebuilt,
                    before_reset.publications.rebuilt
                );
                assert_eq!(
                    evidence.publications.applied,
                    before_reset.publications.applied + 1
                );
                let (stamp, head, equal) = state(write, &world);
                assert_eq!(stamp.as_deref(), Some(head.as_str()));
                assert!(equal);
                Ok(())
            })
            .unwrap();
        store
            .transact(|write| super::super::erase_loupist_private(write.tx, OWNER))
            .unwrap();
        store
            .read(|write| {
                assert_eq!(super::world_evidence::read(write.tx, &world)?, None);
                for table in super::TABLES {
                    let count: i64 = write.tx.query_row(
                        &format!("SELECT count(*) FROM {table}"),
                        [],
                        |row| row.get(0),
                    )?;
                    assert_eq!(count, 0, "{table}");
                }
                Ok(())
            })
            .unwrap();
    }
}
