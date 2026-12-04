//! Content-free evidence about the snapshot-to-table projection.

use std::cell::RefCell;
use std::collections::BTreeMap;

use chrono::{Local, NaiveDate};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::world_tables::{self, Verdict, WORLD_DELTA_VERSION, WORLD_PROJECTION_VERSION};
use super::{world_store, KnowledgeError, KnowledgeResult};

const PREFIX: &str = "world_storage_evidence:";

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Publications {
    pub applied: u32,
    pub rebuilt: u32,
    pub failed: u32,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Starts {
    pub(crate) stamped: u32,
    unstamped: u32,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Checks {
    pub equal: u32,
    pub mismatch: u32,
    unreadable: u32,
    round_trip_equal: u32,
    round_trip_mismatch: u32,
    replay_equal: u32,
    replay_mismatch: u32,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Soak {
    #[cfg_attr(test, ts(as = "Option<f64>"))]
    first_complete_at_ms: Option<i64>,
    round_trip_days: Vec<String>,
}

impl Soak {
    fn observe(&mut self, at_ms: i64, round_trip_equal: bool) {
        self.first_complete_at_ms.get_or_insert(at_ms);
        if let Some(day) = local_day(at_ms).filter(|_| round_trip_equal) {
            let day = day.to_string();
            match self.round_trip_days.binary_search(&day) {
                Ok(_) => (),
                Err(index) => self.round_trip_days.insert(index, day),
            }
            if self.round_trip_days.len() > 8 {
                self.round_trip_days.drain(..self.round_trip_days.len() - 8);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum FailureKind {
    Sqlite,
    Json,
    Invalid,
}

impl FailureKind {
    pub(super) fn tag(self) -> &'static str {
        match self {
            Self::Sqlite => "sqlite",
            Self::Json => "json",
            Self::Invalid => "invalid",
        }
    }
}

impl From<&KnowledgeError> for FailureKind {
    fn from(error: &KnowledgeError) -> Self {
        match error {
            KnowledgeError::Sqlite(_) => Self::Sqlite,
            KnowledgeError::Json(_) => Self::Json,
            _ => Self::Invalid,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum CheckKind {
    Rebuild,
    RoundTrip,
    Replay,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum CheckResult {
    Equal,
    Mismatch,
    Unreadable,
    Unstamped,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct LastFailure {
    #[cfg_attr(test, ts(as = "f64"))]
    at_ms: i64,
    kind: FailureKind,
    revision_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct LastMismatch {
    #[cfg_attr(test, ts(as = "f64"))]
    at_ms: i64,
    check: CheckKind,
    revision_id: String,
    tables: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct LastCheck {
    #[cfg_attr(test, ts(as = "f64"))]
    pub at_ms: i64,
    pub revision_id: String,
    pub result: CheckResult,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConversionState {
    #[default]
    Snapshot,
    Tables,
    Held,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum HeldReason {
    #[default]
    #[serde(rename = "")]
    None,
    Unreadable,
    Evidence,
    RoundTrip,
    Checkpoint,
    Digest,
    Soak,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Conversion {
    pub state: ConversionState,
    #[cfg_attr(test, ts(as = "f64"))]
    at_ms: i64,
    pub reason: HeldReason,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct WorldEvidence {
    v: u32,
    delta_version: u32,
    #[cfg_attr(test, ts(as = "f64"))]
    since_ms: i64,
    pub publications: Publications,
    pub(crate) starts: Starts,
    pub checks: Checks,
    clean_streak: u32,
    projection_version: u32,
    soak: Soak,
    last_failure: Option<LastFailure>,
    last_mismatch: Option<LastMismatch>,
    pub last_check: Option<LastCheck>,
    pub conversion: Conversion,
}

impl Default for WorldEvidence {
    fn default() -> Self {
        Self {
            v: 1,
            delta_version: WORLD_DELTA_VERSION,
            since_ms: 0,
            publications: Publications::default(),
            starts: Starts::default(),
            checks: Checks::default(),
            clean_streak: 0,
            projection_version: WORLD_PROJECTION_VERSION,
            soak: Soak::default(),
            last_failure: None,
            last_mismatch: None,
            last_check: None,
            conversion: Conversion::default(),
        }
    }
}

impl WorldEvidence {
    pub(crate) fn current_check(&self) -> Option<&LastCheck> {
        (self.delta_version == WORLD_DELTA_VERSION
            && self.projection_version == WORLD_PROJECTION_VERSION)
            .then_some(self.last_check.as_ref())
            .flatten()
    }

    fn observe(&mut self, at_ms: i64, event: Event<'_>) {
        if self.since_ms == 0
            || self.delta_version != WORLD_DELTA_VERSION
            || self.projection_version != WORLD_PROJECTION_VERSION
        {
            if self.projection_version != WORLD_PROJECTION_VERSION {
                self.soak = Soak::default();
            }
            self.delta_version = WORLD_DELTA_VERSION;
            self.projection_version = WORLD_PROJECTION_VERSION;
            self.since_ms = at_ms;
            self.publications = Publications::default();
            self.checks = Checks::default();
            self.clean_streak = 0;
            self.last_check = None;
        }

        let count = match event {
            Event::Applied => {
                bump(&mut self.clean_streak);
                &mut self.publications.applied
            }
            Event::Rebuilt => &mut self.publications.rebuilt,
            Event::Failed { revision_id, kind } => {
                self.clean_streak = 0;
                self.last_failure = valid_revision(revision_id).then(|| LastFailure {
                    at_ms,
                    kind,
                    revision_id: revision_id.to_owned(),
                });
                &mut self.publications.failed
            }
            Event::Started { stamped: true } => &mut self.starts.stamped,
            Event::Started { stamped: false } => &mut self.starts.unstamped,
            Event::Checked {
                revision_id,
                kind,
                verdict,
                complete_projection,
            } => {
                let result = match verdict {
                    Verdict::Equal => CheckResult::Equal,
                    Verdict::Mismatch(tables) => {
                        self.clean_streak = 0;
                        self.last_mismatch = valid_revision(revision_id).then(|| LastMismatch {
                            at_ms,
                            check: kind,
                            revision_id: revision_id.to_owned(),
                            tables: tables
                                .iter()
                                .map(|(table, count)| ((*table).to_owned(), *count))
                                .collect(),
                        });
                        CheckResult::Mismatch
                    }
                    Verdict::Unstamped => CheckResult::Unstamped,
                    Verdict::Unreadable(_) => CheckResult::Unreadable,
                };
                if complete_projection && result == CheckResult::Equal {
                    self.soak.observe(at_ms, kind == CheckKind::RoundTrip);
                }
                self.last_check = valid_revision(revision_id).then(|| LastCheck {
                    at_ms,
                    revision_id: revision_id.to_owned(),
                    result,
                });
                match (kind, result) {
                    (CheckKind::Rebuild, CheckResult::Equal) => &mut self.checks.equal,
                    (CheckKind::Rebuild, CheckResult::Mismatch) => &mut self.checks.mismatch,
                    (CheckKind::RoundTrip, CheckResult::Equal) => &mut self.checks.round_trip_equal,
                    (CheckKind::RoundTrip, CheckResult::Mismatch) => {
                        &mut self.checks.round_trip_mismatch
                    }
                    (CheckKind::Replay, CheckResult::Equal) => &mut self.checks.replay_equal,
                    (CheckKind::Replay, CheckResult::Mismatch) => &mut self.checks.replay_mismatch,
                    (_, CheckResult::Unreadable | CheckResult::Unstamped) => {
                        &mut self.checks.unreadable
                    }
                }
            }
        };
        bump(count);
    }
}

fn bump(counter: &mut u32) {
    *counter = counter.saturating_add(1);
}

fn local_day(at_ms: i64) -> Option<NaiveDate> {
    chrono::DateTime::from_timestamp_millis(at_ms)
        .map(|time| time.with_timezone(&Local).date_naive())
}

pub(super) enum Event<'a> {
    Applied,
    Rebuilt,
    Failed {
        revision_id: &'a str,
        kind: FailureKind,
    },
    Started {
        stamped: bool,
    },
    Checked {
        revision_id: &'a str,
        kind: CheckKind,
        verdict: &'a Verdict,
        complete_projection: bool,
    },
}

pub(crate) fn read(connection: &Connection, world: &str) -> KnowledgeResult<Option<WorldEvidence>> {
    let json: Option<String> = connection
        .query_row(
            "SELECT data_json FROM app_settings WHERE id = ?1",
            [format!("{PREFIX}{world}")],
            |row| row.get(0),
        )
        .optional()?;
    // A damaged diagnostic row must not suppress current evidence or other Worlds.
    Ok(
        json.and_then(|json| match serde_json::from_str::<WorldEvidence>(&json) {
            Ok(mut row) if row.v == 1 => {
                row.soak.round_trip_days.retain(|day| {
                    NaiveDate::parse_from_str(day, "%Y-%m-%d")
                        .is_ok_and(|date| date.to_string() == *day)
                });
                row.soak.round_trip_days.sort_unstable();
                row.soak.round_trip_days.dedup();
                if row.soak.round_trip_days.len() > 8 {
                    row.soak
                        .round_trip_days
                        .drain(..row.soak.round_trip_days.len() - 8);
                }
                if row
                    .last_check
                    .as_ref()
                    .is_some_and(|check| !valid_revision(&check.revision_id))
                {
                    row.last_check = None;
                }
                if row
                    .last_failure
                    .as_ref()
                    .is_some_and(|failure| !valid_revision(&failure.revision_id))
                {
                    row.last_failure = None;
                }
                if row
                    .last_mismatch
                    .as_ref()
                    .is_some_and(|mismatch| !valid_revision(&mismatch.revision_id))
                {
                    row.last_mismatch = None;
                }
                if let Some(mismatch) = &mut row.last_mismatch {
                    mismatch.tables.retain(|table, _| {
                        world_tables::ALL.contains(&table.as_str())
                            || table == "knowledge_world_snapshots"
                    });
                }
                Some(row)
            }
            _ => {
                eprintln!("Loupist could not read World storage evidence (format)");
                None
            }
        }),
    )
}

fn valid_revision(revision: &str) -> bool {
    super::model::validate_knowledge_id(revision, "rev").is_ok()
}

pub(super) fn record(
    connection: &Connection,
    world: &str,
    event: Event<'_>,
) -> KnowledgeResult<Option<WorldEvidence>> {
    record_events(connection, world, [event])
}

fn record_events<'a>(
    connection: &Connection,
    world: &str,
    events: impl IntoIterator<Item = Event<'a>>,
) -> KnowledgeResult<Option<WorldEvidence>> {
    let was_autocommit = connection.is_autocommit();
    let write = || -> KnowledgeResult<_> {
        let mut row = read(connection, world)?.unwrap_or_default();
        let at_ms = chrono::Utc::now().timestamp_millis();
        for event in events {
            row.observe(at_ms, event);
        }
        connection.execute(
            "INSERT INTO app_settings (id, data_json) VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json",
            params![format!("{PREFIX}{world}"), serde_json::to_string(&row)?],
        )?;
        Ok(row)
    };
    let result = if was_autocommit {
        write()
    } else {
        match connection.execute_batch("SAVEPOINT world_storage_evidence") {
            Ok(()) => {
                let attempt = write().and_then(|row| {
                    connection.execute_batch("RELEASE world_storage_evidence")?;
                    Ok(row)
                });
                if attempt.is_err() && !connection.is_autocommit() {
                    connection.execute_batch(
                        "ROLLBACK TO world_storage_evidence; RELEASE world_storage_evidence",
                    )?;
                }
                attempt
            }
            Err(error) => Err(error.into()),
        }
    };
    match result {
        Ok(row) => Ok(Some(row)),
        // SQLite can roll back the entire publication. Stop before any
        // remaining work can write outside the original transaction.
        Err(error) if !was_autocommit && connection.is_autocommit() => Err(error),
        Err(error) => {
            eprintln!(
                "Loupist could not write World storage evidence ({})",
                FailureKind::from(&error).tag()
            );
            Ok(None)
        }
    }
}

pub(super) fn erase_owner(connection: &Connection, owner: &str) -> KnowledgeResult<()> {
    connection.execute(
        "DELETE FROM app_settings WHERE id LIKE 'world_storage_evidence:%'
         AND id IN (SELECT ?2 || record_id FROM knowledge_records WHERE owner_loupist_id = ?1 AND kind = 'world')",
        params![owner, PREFIX],
    )?;
    Ok(())
}

pub(crate) struct WorldHead {
    pub record_id: String,
    pub revision_id: Option<String>,
}

pub(crate) fn heads(connection: &Connection, owner: &str) -> KnowledgeResult<Vec<WorldHead>> {
    let mut statement = connection.prepare(
        "SELECT r.record_id, h.revision_id FROM knowledge_records r
         LEFT JOIN knowledge_record_heads h ON h.record_id = r.record_id
         WHERE r.owner_loupist_id = ?1 AND r.kind = 'world' ORDER BY r.record_id",
    )?;
    let rows = statement.query_map([owner], |row| {
        Ok(WorldHead {
            record_id: row.get(0)?,
            revision_id: row.get(1)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(crate) fn check_start(
    connection: &Connection,
    world: &str,
    owner: &str,
) -> KnowledgeResult<()> {
    let Some(revision) = connection
        .query_row(
            "SELECT h.revision_id FROM knowledge_records r
         LEFT JOIN knowledge_record_heads h ON h.record_id = r.record_id
         WHERE r.owner_loupist_id = ?1 AND r.kind = 'world' AND r.record_id = ?2",
            params![owner, world],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
    else {
        return Ok(());
    };
    let revision = revision.as_deref();
    let stamped = world_tables::stamp(connection, world)?
        .is_some_and(|stamp| revision == Some(stamp.revision_id.as_str()));
    let evidence = record(connection, world, Event::Started { stamped })?;
    if let Some(revision) = revision {
        let today = local_day(chrono::Utc::now().timestamp_millis());
        let checked_today = evidence
            .as_ref()
            .and_then(WorldEvidence::current_check)
            .and_then(|check| local_day(check.at_ms))
            .is_some_and(|day| Some(day) == today);
        if !checked_today {
            check(connection, world, revision)?;
        }
    }
    Ok(())
}

/// Read a consistent snapshot, then record and repair under the same host lock.
pub(crate) fn check(connection: &Connection, world: &str, revision: &str) -> KnowledgeResult<()> {
    check_with_history(connection, world, revision, true)
}

fn check_with_history(
    connection: &Connection,
    world: &str,
    revision: &str,
    full: bool,
) -> KnowledgeResult<()> {
    if verify_and_record(connection, world, revision, full, true)?
        && world_tables::rebuild_head(connection, world, revision)?
    {
        verify_and_record(connection, world, revision, full, false)?;
    }
    Ok(())
}

fn verify_and_record(
    connection: &Connection,
    world: &str,
    revision: &str,
    full: bool,
    observe_soak: bool,
) -> KnowledgeResult<bool> {
    let tx = connection.unchecked_transaction()?;
    if super::revision::current_head(&tx, world)?.as_deref() != Some(revision) {
        // A rollback, or a later seal in the same transaction, can supersede a queued check.
        return Ok(false);
    }
    let mut checks = Vec::with_capacity(3);
    if full {
        checks.push((CheckKind::Replay, world_store::replay(&tx, world)));
    }
    checks.push((CheckKind::Rebuild, world_tables::verify(&tx, world)));
    if full {
        checks.push((CheckKind::RoundTrip, world_store::round_trip(&tx, world)));
    }
    tx.commit()?;

    // The rebuild comparison includes the projection version. A clean day
    // requires the entire check to pass, even when assembly alone succeeded.
    let complete_projection =
        observe_soak && checks.iter().all(|(_, verdict)| *verdict == Verdict::Equal);
    let mismatch = checks
        .iter()
        .any(|(_, verdict)| matches!(verdict, Verdict::Mismatch(_)));
    checks.sort_by_key(|(_, verdict)| match verdict {
        Verdict::Equal => 0,
        Verdict::Unstamped | Verdict::Unreadable(_) => 1,
        Verdict::Mismatch(_) => 2,
    });
    // Persist the entire check together, including the worst result as
    // lastCheck, so an interrupted check cannot write an intermediate Equal.
    record_events(
        connection,
        world,
        checks.iter().map(|(kind, verdict)| Event::Checked {
            revision_id: revision,
            kind: *kind,
            verdict,
            complete_projection,
        }),
    )?;
    Ok(mismatch)
}

struct PendingCheck {
    world: String,
    revision: String,
}

thread_local! {
    // The host lock pins the connection for this scope. Direct fixture
    // connections need no queue and can call the check explicitly.
    static PUBLICATIONS: RefCell<BTreeMap<*const Connection, Vec<PendingCheck>>> = const { RefCell::new(BTreeMap::new()) };
}

pub(crate) fn track_publications(connection: &Connection) {
    PUBLICATIONS.with_borrow_mut(|scopes| {
        scopes.insert(std::ptr::from_ref(connection), Vec::new());
    });
}

pub(super) fn schedule_check(connection: &Connection, world: &str, revision: &str) {
    PUBLICATIONS.with_borrow_mut(|scopes| {
        if let Some(pending) = scopes.get_mut(&std::ptr::from_ref(connection)) {
            pending.push(PendingCheck {
                world: world.to_owned(),
                revision: revision.to_owned(),
            });
        }
    });
}

pub(crate) fn finish_publications(connection: &Connection) {
    let pending =
        PUBLICATIONS.with_borrow_mut(|scopes| scopes.remove(&std::ptr::from_ref(connection)));
    if !connection.is_autocommit() || std::thread::panicking() {
        return;
    }
    for PendingCheck { world, revision } in pending.into_iter().flatten() {
        if check_with_history(connection, &world, &revision, false).is_err() {
            eprintln!("Loupist could not check World storage after publication");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REV: &str = "rev_00000000000000000000000000000001";

    #[test]
    fn statement_failure_reverts_the_evidence_savepoint() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE app_settings (id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
                 CREATE TEMP TRIGGER evidence_failure AFTER INSERT ON main.app_settings
                 WHEN NEW.id GLOB 'world_storage_evidence:*'
                 BEGIN SELECT RAISE(FAIL, 'statement kept its changes'); END;",
            )
            .unwrap();
        let tx = connection.transaction().unwrap();
        tx.execute("INSERT INTO app_settings VALUES ('model', '{}')", [])
            .unwrap();

        assert_eq!(record(&tx, "rec_world", Event::Applied).unwrap(), None);
        assert!(!tx.is_autocommit());
        tx.commit().unwrap();
        assert_eq!(read(&connection, "rec_world").unwrap(), None);
        let keys: u32 = connection
            .query_row(
                "SELECT count(*) FROM app_settings WHERE id = 'model'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(keys, 1, "prior writes in the transaction still commit");
    }

    #[test]
    fn every_evidence_event_updates_its_counter_and_keeps_fixed_diagnostics() {
        let mut row = WorldEvidence::default();
        let equal = Verdict::Equal;
        let mismatch = Verdict::Mismatch(BTreeMap::from([("knowledge_world_nodes", 1)]));
        let unreadable = Verdict::Unreadable("json");
        let check = |kind, verdict| Event::Checked {
            revision_id: REV,
            kind,
            verdict,
            complete_projection: true,
        };
        for (event, counter) in [
            (Event::Applied, "/publications/applied"),
            (Event::Rebuilt, "/publications/rebuilt"),
            (
                Event::Failed {
                    revision_id: REV,
                    kind: FailureKind::Sqlite,
                },
                "/publications/failed",
            ),
            (Event::Started { stamped: true }, "/starts/stamped"),
            (Event::Started { stamped: false }, "/starts/unstamped"),
            (check(CheckKind::Rebuild, &equal), "/checks/equal"),
            (Event::Applied, "/publications/applied"),
            (check(CheckKind::Rebuild, &mismatch), "/checks/mismatch"),
            (check(CheckKind::Rebuild, &unreadable), "/checks/unreadable"),
            (
                check(CheckKind::Rebuild, &Verdict::Unstamped),
                "/checks/unreadable",
            ),
            (
                check(CheckKind::RoundTrip, &equal),
                "/checks/roundTripEqual",
            ),
            (
                check(CheckKind::RoundTrip, &mismatch),
                "/checks/roundTripMismatch",
            ),
            (check(CheckKind::Replay, &equal), "/checks/replayEqual"),
            (
                check(CheckKind::Replay, &mismatch),
                "/checks/replayMismatch",
            ),
        ] {
            let previous = serde_json::to_value(&row).unwrap();
            let resets_streak = matches!(
                &event,
                Event::Failed { .. }
                    | Event::Checked {
                        verdict: Verdict::Mismatch(_),
                        ..
                    }
            );
            if resets_streak {
                row.clean_streak = 3;
            }
            row.observe(1, event);
            let next = serde_json::to_value(&row).unwrap();
            assert_eq!(
                next.pointer(counter).unwrap().as_u64().unwrap(),
                previous.pointer(counter).unwrap().as_u64().unwrap() + 1,
                "{counter}"
            );
            if resets_streak {
                assert_eq!(row.clean_streak, 0);
            } else if counter == "/publications/applied" {
                assert_eq!(
                    row.clean_streak,
                    previous["cleanStreak"].as_u64().unwrap() as u32 + 1
                );
            }
        }
        let json = serde_json::to_value(row).unwrap();
        assert_eq!(
            json["lastFailure"],
            serde_json::json!({"atMs":1,"revisionId":REV,"kind":"sqlite"})
        );
        assert_eq!(
            json["lastMismatch"],
            serde_json::json!({
                "atMs":1,"revisionId":REV,"check":"replay","tables":{"knowledge_world_nodes":1}
            })
        );
        assert_eq!(
            json["lastCheck"],
            serde_json::json!({"atMs":1,"revisionId":REV,"result":"mismatch"})
        );
    }

    #[test]
    fn versions_reset_only_the_evidence_they_invalidate() {
        let mut row = WorldEvidence::default();
        row.observe(
            1,
            Event::Failed {
                revision_id: REV,
                kind: FailureKind::Invalid,
            },
        );
        row.observe(2, Event::Started { stamped: false });
        let mismatch = Verdict::Mismatch(BTreeMap::new());
        row.observe(
            3,
            Event::Checked {
                revision_id: REV,
                kind: CheckKind::Rebuild,
                verdict: &mismatch,
                complete_projection: true,
            },
        );
        row.observe(4, Event::Applied);
        let old = row.clone();

        row.delta_version = WORLD_DELTA_VERSION - 1;
        row.observe(5, Event::Rebuilt);
        assert_eq!(row.since_ms, 5);
        assert_eq!(
            row.publications,
            Publications {
                rebuilt: 1,
                ..Publications::default()
            }
        );
        assert_eq!(row.checks, Checks::default());
        assert_eq!(row.clean_streak, 0);
        assert_eq!(row.last_check, None);
        assert_eq!(row.starts, old.starts);
        assert_eq!(row.last_failure, old.last_failure);
        assert_eq!(row.last_mismatch, old.last_mismatch);
        assert_eq!(row.soak, old.soak);

        row.projection_version = WORLD_PROJECTION_VERSION - 1;
        row.observe(6, Event::Applied);
        assert_eq!(row.since_ms, 6);
        assert_eq!(
            row.publications,
            Publications {
                applied: 1,
                ..Publications::default()
            }
        );
        assert_eq!(row.soak, Soak::default());
    }

    #[test]
    fn soak_keeps_the_first_completion_and_eight_distinct_local_days() {
        const DAY_MS: i64 = 86_400_000;
        let mut soak = Soak::default();
        soak.observe(DAY_MS, false);
        for day in 2..=12 {
            soak.observe(day * DAY_MS, true);
            soak.observe(day * DAY_MS, true);
        }
        assert_eq!(soak.first_complete_at_ms, Some(DAY_MS));
        assert_eq!(
            soak.round_trip_days,
            (5..=12)
                .map(|day| local_day(day * DAY_MS).unwrap().to_string())
                .collect::<Vec<_>>()
        );
    }
}
