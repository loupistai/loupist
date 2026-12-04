//! Tables supplementing a World projection are append-only while their
//! authority survives. A seal records their row positions when it replaces
//! the head. Scoped SQL reads the same prefixes even after equal-time writes.
use crate::knowledge::{KnowledgeError, KnowledgeResult};
use rusqlite::{Connection, OptionalExtension, Transaction};
use std::{borrow::Cow, cell::Cell};

#[derive(Clone, Copy)]
struct Position {
    connection: usize,
    ends: [i64; 5],
    generation: i64,
    seq: i64,
}

thread_local! {static POSITION:Cell<Option<Position>>=const {Cell::new(None)};}

const TABLES: [&str; 5] = [
    "knowledge_world_episodes",
    "knowledge_world_deliveries",
    "knowledge_growth_events",
    "knowledge_source_captures",
    "knowledge_source_spans",
];

fn key(connection: &Connection) -> usize {
    std::ptr::from_ref(connection) as usize
}

pub(crate) fn at<T>(
    tx: &Transaction<'_>,
    owner: &str,
    revision: &str,
    read: impl FnOnce() -> KnowledgeResult<T>,
) -> KnowledgeResult<T> {
    let (record, _) = super::known::revision_ref(tx, revision).map_err(|e| {
        if matches!(e, KnowledgeError::NotFound) {
            super::EXPIRED
        } else {
            e
        }
    })?;
    let pin = super::WorldPin::revision(tx, owner, &record, revision)?;
    if crate::knowledge::revision::current_head(tx, &record)?.as_deref() == Some(revision) {
        return read();
    }
    let position=tx.query_row("SELECT episodes,deliveries,growth,captures,spans,generation FROM knowledge_read_positions WHERE world_record_id=?1 AND seq=?2 AND revision_id=?3",
        rusqlite::params![record,pin.seq,revision], |r|Ok(Position{connection:key(tx),seq:pin.seq,ends:[r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?],generation:r.get(5)?})).optional()?.ok_or(super::EXPIRED)?;
    struct Restore(Option<Position>);
    impl Drop for Restore {
        fn drop(&mut self) {
            POSITION.set(self.0);
        }
    }
    let _restore = Restore(POSITION.replace(Some(position)));
    read()
}

pub(crate) fn source_at(tx: &Transaction<'_>, record: &str) -> KnowledgeResult<Option<String>> {
    let Some(p) = POSITION.get().filter(|p| p.connection == key(tx)) else {
        return crate::knowledge::revision::current_head(tx, record);
    };
    Ok(tx.query_row("SELECT revision_id FROM knowledge_revision_intervals WHERE record_id=?1 AND first_generation<=?2 AND (end_generation IS NULL OR end_generation>?2)",rusqlite::params![record,p.generation],|r|r.get(0)).optional()?)
}

pub(in crate::knowledge) fn sequence(connection: &Connection) -> Option<i64> {
    POSITION
        .get()
        .filter(|p| p.connection == key(connection))
        .map(|p| p.seq)
}

pub(crate) fn sql<'a>(connection: &Connection, sql: &'a str) -> Cow<'a, str> {
    let Some(p) = POSITION.get().filter(|p| p.connection == key(connection)) else {
        return Cow::Borrowed(sql);
    };
    let definitions = TABLES
        .iter()
        .zip(p.ends)
        .filter(|(table, _)| sql.contains(**table))
        .map(|(table, end)| {
            format!("{table} AS (SELECT rowid AS rowid,* FROM main.{table} WHERE rowid<={end})")
        })
        .collect::<Vec<_>>();
    if definitions.is_empty() {
        return Cow::Borrowed(sql);
    }
    let sql = sql
        .trim_start()
        .replace(" INDEXED BY knowledge_world_episodes_by_time", "");
    let (prefix, tail) = if let Some(rest) = sql.strip_prefix("WITH RECURSIVE ") {
        ("WITH RECURSIVE ", format!(",{rest}"))
    } else if let Some(rest) = sql.strip_prefix("WITH ") {
        ("WITH ", format!(",{rest}"))
    } else {
        ("WITH ", format!(" {sql}"))
    };
    Cow::Owned(format!("{prefix}{}{tail}", definitions.join(",")))
}
