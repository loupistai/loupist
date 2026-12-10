use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, OnceLock},
};

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use uuid::Uuid;

use crate::{
    domain::{ChatSession, MemoryPolicy},
    store::{SqliteStore, StoreError, StoreResult},
};

use super::{schedule::next_run_after, types::*};

pub(crate) const DDL: &str = r#"
CREATE TABLE scheduled_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE RESTRICT,
    revision INTEGER NOT NULL CHECK (revision > 0),
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
    next_run_at_ms INTEGER CHECK (next_run_at_ms >= 0),
    target_thread_id TEXT,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    data_json TEXT NOT NULL,
    UNIQUE (id, loupist_id),
    CHECK ((status = 'active') = (next_run_at_ms IS NOT NULL))
) STRICT;
CREATE TABLE scheduled_task_runs (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE RESTRICT,
    task_revision INTEGER NOT NULL CHECK (task_revision > 0),
    thread_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
    run_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
    scheduled_for_ms INTEGER NOT NULL CHECK (scheduled_for_ms >= 0),
    started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
    finished_at_ms INTEGER CHECK (finished_at_ms >= started_at_ms),
    data_json TEXT NOT NULL,
    task_snapshot_json TEXT NOT NULL,
    FOREIGN KEY (task_id, loupist_id) REFERENCES scheduled_tasks(id, loupist_id) ON DELETE CASCADE,
    CHECK ((status = 'running') = (finished_at_ms IS NULL)),
    CHECK (status <> 'running' OR thread_id IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX one_briefing_per_edition ON scheduled_tasks(loupist_id, coalesce(json_extract(data_json,'$.edition'), 'morning')) WHERE json_extract(data_json,'$.kind')='briefing';
CREATE INDEX scheduled_tasks_by_loupist ON scheduled_tasks(loupist_id, updated_at_ms DESC, id);
CREATE INDEX scheduled_tasks_by_due ON scheduled_tasks(next_run_at_ms, id) WHERE status = 'active';
CREATE INDEX scheduled_task_runs_by_task ON scheduled_task_runs(task_id, started_at_ms DESC, id);
CREATE UNIQUE INDEX scheduled_task_one_running ON scheduled_task_runs(task_id) WHERE status = 'running';
"#;

/// The id prefix of the Chats the scheduler creates for its runs.
pub(crate) const RUN_CHAT_PREFIX: &str = "scheduled-chat-";

const TASK_COLUMNS: &str =
    "id,loupist_id,revision,status,next_run_at_ms,target_thread_id,updated_at_ms,data_json";
const RUN_COLUMNS: &str = "id,task_id,loupist_id,task_revision,thread_id,run_id,status,scheduled_for_ms,started_at_ms,finished_at_ms,data_json,task_snapshot_json";
const QUIET_POLICY: &str =
    "status='running' AND json_extract(data_json,'$.kind') IN ('custom','briefing','learning')
    AND coalesce(json_extract(data_json,'$.first_run'),0)=0
    AND coalesce(json_extract(task_snapshot_json,'$.report'),'')<>'every_run'";
const INBOX_VISIBLE: &str =
    "coalesce(json_extract(task_snapshot_json,'$.delivery.to'),'bot') NOT IN ('none','briefing')
 AND coalesce(json_extract(data_json,'$.error'),'')<>'unreachable'
 AND NOT (status='succeeded' AND coalesce(json_extract(data_json,'$.quiet'),0))
 AND NOT EXISTS (
    SELECT 1 FROM scheduled_task_runs AS newer
    WHERE newer.task_id=scheduled_task_runs.task_id AND newer.rowid>scheduled_task_runs.rowid
      AND coalesce(json_extract(newer.task_snapshot_json,'$.delivery.to'),'bot') NOT IN ('none','briefing')
      AND json_extract(newer.data_json,'$.failure_streak.id')=
          json_extract(scheduled_task_runs.data_json,'$.failure_streak.id')
 )";
const MAX_TASK_JSON_BYTES: usize = MAX_PROMPT_BYTES * 6 + 32 * 1024;
type RawTask = (
    String,
    String,
    i64,
    String,
    Option<i64>,
    Option<String>,
    i64,
    String,
);
type RawRun = (
    String,
    String,
    String,
    i64,
    Option<String>,
    String,
    String,
    i64,
    i64,
    Option<i64>,
    String,
    String,
);

pub(super) enum ClaimScope {
    Unscoped,
    Definition(u64),
}

pub(super) struct LaunchAllowance<'a> {
    pub admission: super::allowance::Admission<'a>,
    pub limits: super::allowance::Limits,
    pub provider: Option<String>,
    pub confirmed: bool,
}

type ClaimResult<T> = StoreResult<Result<Option<(Claim, T)>, super::allowance::Hold>>;

enum RunAllowance {
    Allowed(Option<RunBudget>),
    Busy,
    Held(super::allowance::Hold),
}

impl LaunchAllowance<'_> {
    fn admit(&self, transaction: &Connection, task: &Task, now: i64) -> StoreResult<RunAllowance> {
        let state = self.admission.state(Some(transaction), self.limits, now)?;
        let mut remaining = state.background_remaining();
        let levels = if let Some(program) = &task.program {
            if state.learning_running {
                return Ok(RunAllowance::Busy);
            }
            remaining = remaining.min(state.learning_remaining(&task.loupist_id));
            program.budget(
                task.watch.subjects.as_deref().unwrap_or_default(),
                !has_completed_learning_run(transaction, &task.id)?,
            )
        } else {
            LearningBudget { soft: 64, hard: 80 }
        };
        let wanted = levels.hard + crate::runs::budget::GRACE_ROUNDS;
        if self.confirmed {
            // The explicit Run now confirmation is for this occurrence only.
            return Ok(RunAllowance::Allowed(Some(RunBudget::freeze(
                levels, remaining, wanted,
            ))));
        }
        let requests = match super::allowance::admit_run(
            &state,
            self.provider.as_deref(),
            wanted.min(remaining),
        ) {
            Ok(requests) => requests,
            Err(hold) => return Ok(RunAllowance::Held(hold)),
        };
        if task.kind == TaskKind::Learning && remaining < levels.soft {
            return Ok(RunAllowance::Held(state.allowance_hold()));
        }
        Ok(RunAllowance::Allowed(Some(RunBudget::freeze(
            levels, remaining, requests,
        ))))
    }
}

fn has_completed_learning_run(connection: &Connection, task_id: &str) -> StoreResult<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM scheduled_task_runs WHERE task_id=?1 AND status='succeeded')",
        [task_id],
        |row| row.get(0),
    )?)
}

#[derive(Clone, Copy)]
enum StatusChange<'a> {
    Set(TaskStatus),
    PauseWithReason(&'a str),
    Confirm,
}

impl SqliteStore {
    pub(crate) fn inbox_runs(
        &self,
        loupist_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> StoreResult<Vec<Run>> {
        Ok(self.inbox_page(loupist_id, cursor, limit)?.0)
    }

    /// One inbox page and the cursor after it, `None` on the last page. A run
    /// that cannot be read is left out, and the cursor still moves past it.
    pub(crate) fn inbox_page(
        &self,
        loupist_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> StoreResult<(Vec<Run>, Option<String>)> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        if !(1..=100).contains(&limit) {
            return Err(invalid("inbox limit must be between 1 and 100"));
        }
        let boundary = cursor
            .map(|id| {
                identifier(id)?;
                connection
                    .query_row(
                        "SELECT started_at_ms,run_id FROM scheduled_task_runs WHERE run_id=?1 AND loupist_id=?2",
                        params![id, loupist_id],
                        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
                    )
                    .optional()?
                    .ok_or_else(|| invalid("inbox cursor not found"))
            })
            .transpose()?;
        let mut statement = connection.prepare(&format!("SELECT {RUN_COLUMNS} FROM scheduled_task_runs WHERE loupist_id=?1 AND {INBOX_VISIBLE} AND (?2 IS NULL OR (started_at_ms,run_id)<(?2,?3)) ORDER BY started_at_ms DESC,run_id DESC LIMIT ?4"))?;
        let rows = statement
            .query_map(
                params![
                    loupist_id,
                    boundary.as_ref().map(|(started, _)| started),
                    boundary.as_ref().map(|(_, run_id)| run_id),
                    limit as i64
                ],
                raw_run,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let next = (rows.len() == limit)
            .then(|| rows.last().map(|row| row.5.clone()))
            .flatten();
        let runs = rows
            .into_iter()
            .filter_map(|row| readable(decode_run(&connection, row)))
            .collect();
        Ok((runs, next))
    }

    pub(crate) fn inbox_run(&self, loupist_id: &str, run_id: &str) -> StoreResult<Option<Run>> {
        identifier(run_id)?;
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        let row = connection
            .query_row(
                &format!(
                    "SELECT {RUN_COLUMNS} FROM scheduled_task_runs
                      WHERE run_id=?1 AND loupist_id=?2 AND {INBOX_VISIBLE}"
                ),
                params![run_id, loupist_id],
                raw_run,
            )
            .optional()?;
        Ok(row.and_then(|row| readable(decode_run(&connection, row))))
    }

    pub(crate) fn inbox_unread_count(&self, loupist_id: &str) -> StoreResult<u64> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        Ok(connection.query_row(&format!("SELECT count(*) FROM scheduled_task_runs WHERE loupist_id=?1 AND status<>'running' AND {INBOX_VISIBLE} AND json_extract(data_json,'$.read_at_ms') IS NULL"),[loupist_id],|row| row.get::<_,i64>(0))? as u64)
    }

    pub(crate) fn inbox_mark_read(
        &self,
        loupist_id: &str,
        ids: &[String],
        now: i64,
    ) -> StoreResult<()> {
        validate_now(now)?;
        if ids.len() > 100 {
            return Err(invalid("too many inbox items"));
        }
        let mut connection = self.lock_loupist(loupist_id)?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_loupist(&tx, loupist_id)?;
        for id in ids {
            let mut run =
                load_run(&tx, loupist_id, id)?.ok_or_else(|| invalid("inbox item not found"))?;
            if run.status != RunStatus::Running && run.read_at_ms.is_none() {
                run.read_at_ms = Some(now);
                tx.execute(
                    "UPDATE scheduled_task_runs SET data_json=?2 WHERE run_id=?1",
                    params![id, serde_json::to_string(&run)?],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn scheduled_run_result(
        &self,
        loupist_id: &str,
        id: &str,
        text: &str,
        message_id: &str,
        memory_save_skip: Option<crate::domain::MemorySaveSkipReason>,
    ) -> StoreResult<()> {
        let connection = self.lock_loupist(loupist_id)?;
        let run = load_run(&connection, loupist_id, id)?
            .ok_or_else(|| invalid("scheduled run not found"))?;
        retain_run_result(
            &connection,
            run,
            text,
            message_id,
            memory_save_skip.map(|reason| (reason, &[][..])),
        )
    }

    pub(super) fn complete_scheduled_chat(
        &self,
        loupist_id: &str,
        run_id: &str,
        text: &str,
        message_id: &str,
        skip: Option<(
            crate::domain::MemorySaveSkipReason,
            &[crate::domain::DiscardedMemoryItem],
        )>,
        now: i64,
    ) -> StoreResult<Run> {
        validate_now(now)?;
        let usage = self
            .scheduled_run_ledger_usage(loupist_id, run_id)
            .ok()
            .flatten();
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let run = load_run(&transaction, loupist_id, run_id)?
            .ok_or_else(|| invalid("scheduled run not found"))?;
        let was_running = run.status == RunStatus::Running;
        if was_running {
            retain_run_result(&transaction, run, text, message_id, skip)?;
        }
        let run = finish_run(
            &transaction,
            loupist_id,
            run_id,
            RunStatus::Succeeded,
            None,
            usage,
            false,
            now,
        )?;
        transaction.commit()?;
        drop(connection);
        if was_running {
            crate::runs::log::record_scheduled(self, &run);
        }
        Ok(run)
    }

    pub(crate) fn scheduled_run_skip_tool(
        &self,
        loupist_id: &str,
        id: &str,
        name: &str,
        reason: &str,
    ) -> StoreResult<()> {
        let connection = self.lock_loupist(loupist_id)?;
        let mut run = load_run(&connection, loupist_id, id)?
            .ok_or_else(|| invalid("scheduled run not found"))?;
        if run.skipped_tools.len() < 100 {
            run.skipped_tools.push(SkippedTool {
                name: name.chars().take(128).collect(),
                reason: crate::util::shorten(reason, 256),
            });
            connection.execute(
                "UPDATE scheduled_task_runs SET data_json=?2 WHERE run_id=?1",
                params![id, serde_json::to_string(&run)?],
            )?;
        }
        Ok(())
    }

    /// Readable definitions for background work. User-facing lists use the
    /// latest-run projection, which also represents unreadable rows.
    pub fn scheduled_tasks_list(&self, loupist_id: &str) -> StoreResult<Vec<Task>> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        let mut statement = connection.prepare(&format!("SELECT {TASK_COLUMNS} FROM scheduled_tasks WHERE loupist_id=?1 ORDER BY updated_at_ms DESC,id"))?;
        let rows = statement
            .query_map([loupist_id], raw_task)?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.len() > MAX_TASKS_PER_LOUPIST {
            return Err(invalid("too many saved scheduled tasks"));
        }
        let rows = rows
            .into_iter()
            .map(|task| (task, None))
            .collect::<Vec<_>>();
        let references = BatchReferences::load(&connection, &rows)?;
        Ok(rows
            .into_iter()
            .filter_map(|(row, _)| {
                readable(decode_task_with_references(
                    ReadReferences::Batched(&references),
                    row,
                ))
            })
            .collect())
    }

    pub fn scheduled_tasks_list_with_latest(
        &self,
        loupist_id: &str,
    ) -> StoreResult<Vec<TaskListItem>> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        // Pick one indexed occurrence per task before decoding any snapshots.
        // The tie-break matches full history, even when two runs share a clock
        // millisecond. A single statement observes a consistent task/run view.
        let qualify = |columns: &str, alias: &str| {
            columns
                .split(',')
                .map(|column| format!("{alias}.{column}"))
                .collect::<Vec<_>>()
                .join(",")
        };
        let mut statement = connection.prepare(&format!(
            "SELECT {},{} FROM scheduled_tasks AS task LEFT JOIN scheduled_task_runs AS latest ON latest.rowid=(SELECT occurrence.rowid FROM scheduled_task_runs AS occurrence WHERE occurrence.task_id=task.id ORDER BY occurrence.started_at_ms DESC,occurrence.rowid DESC LIMIT 1) WHERE task.loupist_id=?1 ORDER BY task.updated_at_ms DESC,task.id LIMIT ?2",
            qualify(TASK_COLUMNS, "task"), qualify(RUN_COLUMNS, "latest")
        ))?;
        let rows = statement
            .query_map(
                params![loupist_id, (MAX_TASKS_PER_LOUPIST + 1) as i64],
                |row| {
                    let latest_run = if row.get::<_, Option<String>>(8)?.is_some() {
                        Some(raw_run_at(row, 8)?)
                    } else {
                        None
                    };
                    Ok((raw_task(row)?, latest_run))
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.len() > MAX_TASKS_PER_LOUPIST {
            return Err(invalid("too many saved scheduled tasks"));
        }
        let references = BatchReferences::load(&connection, &rows)?;
        Ok(rows
            .into_iter()
            .map(|(task, latest_run)| {
                let (id, owner, revision, updated) =
                    (task.0.clone(), task.1.clone(), task.2, task.6);
                let Ok(task) =
                    decode_task_with_references(ReadReferences::Batched(&references), task)
                else {
                    return TaskListItem {
                        unreadable_latest_run: false,
                        task: unreadable_task(id, owner, revision, updated),
                        latest_run: None,
                    };
                };
                // An unreadable latest run leaves its task listed without one.
                let has_run = latest_run.is_some();
                let latest_run = latest_run
                    .and_then(|row| {
                        readable(decode_run_with_references(
                            &connection,
                            ReadReferences::Batched(&references),
                            row,
                        ))
                    })
                    .filter(|run| {
                        let own = run.task_id == task.id && run.loupist_id == task.loupist_id;
                        if !own {
                            eprintln!(
                                "Loupist skipped a scheduled run that belongs to another task"
                            );
                        }
                        own
                    });
                TaskListItem {
                    unreadable_latest_run: has_run && latest_run.is_none(),
                    task,
                    latest_run,
                }
            })
            .collect())
    }

    pub fn scheduled_task_get(&self, loupist_id: &str, id: &str) -> StoreResult<Option<Task>> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        load_task(&connection, loupist_id, id)
    }

    /// Earliest supported occurrence, excluding tasks that already own a run.
    pub(crate) fn scheduled_tasks_next_due(&self) -> StoreResult<Option<i64>> {
        let runnable = serde_json::to_string(&TaskKind::KNOWN)?;
        let pages = self.for_each_readable_database(|_, connection| {
            Ok(connection.query_row(
                "SELECT MIN(CASE WHEN json_extract(data_json,'$.trigger.state')='failing'
                                 THEN json_extract(data_json,'$.trigger.expires_at_ms')
                                 ELSE next_run_at_ms END)
                 FROM scheduled_tasks AS task
                 WHERE status='active' AND json_extract(data_json,'$.kind') IN (SELECT value FROM json_each(?1))
                   AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs AS run WHERE run.task_id=task.id AND run.status='running')",
                [&runnable], |row| row.get::<_, Option<i64>>(0),
            )?)
        })?;
        Ok(pages.into_iter().flatten().min())
    }

    #[cfg(test)]
    pub fn scheduled_tasks_due(&self, now: i64, limit: usize) -> StoreResult<Vec<Task>> {
        let loupists = self
            .list_loupists()?
            .into_iter()
            .map(|loupist| loupist.id)
            .collect::<Vec<_>>();
        self.scheduled_tasks_due_for_loupists(now, limit, &loupists)
    }

    #[cfg(test)]
    pub(crate) fn scheduled_tasks_due_for_loupists(
        &self,
        now: i64,
        limit: usize,
        loupist_ids: &[String],
    ) -> StoreResult<Vec<Task>> {
        self.scheduled_tasks_due_excluding(now, limit, loupist_ids, &[])
    }

    pub(super) fn scheduled_tasks_due_excluding(
        &self,
        now: i64,
        limit: usize,
        loupist_ids: &[String],
        checking: &[super::TaskKey],
    ) -> StoreResult<Vec<Task>> {
        validate_now(now)?;
        let eligible = serde_json::to_string(loupist_ids)?;
        let checking = serde_json::to_string(checking)?;
        // A kind another version wrote is never due here, so it cannot take a slot.
        let runnable = serde_json::to_string(&TaskKind::KNOWN)?;
        let pages = self.for_each_available_writer(|_, connection| {
            if let Some(day) = crate::local_time::date_at_ms(now) {
                connection.execute(
                    "UPDATE scheduled_tasks SET data_json=json_remove(data_json, '$.hold')
                     WHERE CASE WHEN json_valid(data_json) THEN
                       json_extract(data_json, '$.hold.local_day') <> ?1 AND
                       (status <> 'completed' OR coalesce(json_extract(data_json, '$.trigger.fire_once'),0)=0)
                       ELSE 0 END",
                    [day.to_string()],
                )?;
            }
            let mut statement = connection.prepare(&format!(
                "SELECT {TASK_COLUMNS} FROM scheduled_tasks AS task
                 WHERE status='active' AND next_run_at_ms<=?1
                   AND loupist_id IN (SELECT value FROM json_each(?3))
                   AND json_extract(data_json,'$.kind') IN (SELECT value FROM json_each(?4))
                   AND (coalesce(json_extract(data_json,'$.trigger.state'),'')<>'failing'
                        OR json_extract(data_json,'$.trigger.expires_at_ms')<=?1)
                   AND NOT EXISTS (SELECT 1 FROM json_each(?5) AS live
                                   WHERE json_extract(live.value,'$[0]')=task.loupist_id
                                     AND json_extract(live.value,'$[1]')=task.id)
                   AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs AS run WHERE run.task_id=task.id AND run.status='running')
                 ORDER BY next_run_at_ms, CASE WHEN json_extract(data_json,'$.kind')='learning'
                                               THEN coalesce(json_extract(data_json,'$.last_run_at_ms'),0) ELSE 0 END,id LIMIT ?2"
            ))?;
            let rows = statement.query_map(params![now, limit.min(MAX_TASKS_PER_LOUPIST) as i64, eligible, runnable, checking], raw_task)?.collect::<Result<Vec<_>, _>>()?;
            // Skipped silently: this scan runs on each scheduler wake, and the task list
            // logs the same row when it is shown.
            Ok(rows
                .into_iter()
                .filter_map(|row| decode_task(connection, row).ok())
                .filter(|task| task.kind.is_known())
                .collect::<Vec<_>>())
        })?;
        let mut tasks = pages.into_iter().flatten().collect::<Vec<_>>();
        tasks.sort_by_key(|task| {
            let last = if task.kind == TaskKind::Learning {
                task.last_run_at_ms.unwrap_or(0)
            } else {
                0
            };
            (task.next_run_at_ms, last, task.id.clone())
        });
        tasks.truncate(limit);
        Ok(tasks)
    }

    pub fn scheduled_tasks_activity(&self, loupist_id: &str) -> StoreResult<Vec<Run>> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        // Durable receipts also reveal runs that began and ended between UI polls.
        // Only one receipt per task crosses the bridge, without task prompts.
        let mut statement = connection.prepare(&format!("SELECT {RUN_COLUMNS} FROM scheduled_task_runs WHERE loupist_id=?1 AND rowid IN (SELECT (SELECT occurrence.rowid FROM scheduled_task_runs AS occurrence WHERE occurrence.task_id=task.id ORDER BY occurrence.started_at_ms DESC,occurrence.rowid DESC LIMIT 1) FROM scheduled_tasks AS task WHERE task.loupist_id=?1) ORDER BY started_at_ms,id"))?;
        let rows = statement
            .query_map([loupist_id], raw_run)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|row| readable(decode_run(&connection, row)))
            .collect())
    }

    /// Count all unread occurrences and route to the newest one deterministically.
    pub fn unread_runs_summary(&self, owner: &str) -> StoreResult<Option<(u64, i64, String)>> {
        let db = self.lock_loupist(owner)?;
        let query = format!(
            "SELECT count(*) OVER (), finished_at_ms, run_id
             FROM scheduled_task_runs WHERE loupist_id=?1 AND status<>'running' AND {INBOX_VISIBLE}
               AND json_extract(data_json,'$.read_at_ms') IS NULL
             ORDER BY finished_at_ms DESC, rowid DESC LIMIT 1"
        );
        Ok(db
            .query_row(&query, [owner], |row| {
                let count: i64 = row.get(0)?;
                Ok((count as u64, row.get(1)?, row.get(2)?))
            })
            .optional()?)
    }
    #[cfg(test)]
    pub fn scheduled_task_create(
        &self,
        loupist_id: &str,
        draft: TaskDraft,
        now: i64,
    ) -> StoreResult<Task> {
        self.scheduled_task_create_idempotent(loupist_id, &new_id("scheduled"), draft, now)
    }

    /// Retrying a host-derived request key returns the same definition.
    #[cfg(test)]
    pub(crate) fn scheduled_task_create_idempotent(
        &self,
        loupist_id: &str,
        id: &str,
        draft: TaskDraft,
        now: i64,
    ) -> StoreResult<Task> {
        self.scheduled_task_create_kind(loupist_id, id, draft, TaskKind::Custom, now)
    }

    #[cfg(any(test, feature = "eval-harness"))]
    pub(crate) fn scheduled_task_create_kind(
        &self,
        loupist_id: &str,
        id: &str,
        draft: TaskDraft,
        kind: TaskKind,
        now: i64,
    ) -> StoreResult<Task> {
        self.scheduled_task_create_definition(loupist_id, id, draft, kind, Default::default(), now)
    }

    pub(crate) fn scheduled_task_create_definition(
        &self,
        loupist_id: &str,
        id: &str,
        draft: TaskDraft,
        kind: TaskKind,
        definition: TaskDefinition,
        now: i64,
    ) -> StoreResult<Task> {
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let handoff = definition.handoff.clone();
        let task =
            Self::create_task_in(&transaction, loupist_id, id, draft, kind, definition, now)?;
        if let Some(handoff) = handoff {
            super::questions::associate_proposal_in(&transaction, loupist_id, &handoff, id)?;
        }
        transaction.commit()?;
        Ok(task)
    }

    pub(crate) fn create_task_in(
        transaction: &Transaction<'_>,
        loupist_id: &str,
        id: &str,
        draft: TaskDraft,
        kind: TaskKind,
        definition: TaskDefinition,
        now: i64,
    ) -> StoreResult<Task> {
        validate_now(now)?;
        identifier(id)?;
        draft.validate()?;
        let TaskDefinition {
            handoff: _,
            program,
            watch,
            proposed_in_message_id,
            trigger,
            edition,
            replaces,
        } = definition;
        if proposed_in_message_id.is_some() {
            require_proposal_draft(&draft, now)?;
        }
        if !kind.is_known() {
            return Err(invalid("scheduled task kind is invalid"));
        }
        require_loupist(transaction, loupist_id)?;
        let existing = transaction
            .query_row(
                &format!(
                    "SELECT {TASK_COLUMNS} FROM scheduled_tasks WHERE id=?1 AND loupist_id=?2"
                ),
                params![id, loupist_id],
                raw_task,
            )
            .optional()?;
        if let Some(existing) = existing {
            let task = decode_task(transaction, existing)?;
            if task.draft() != draft
                || task.kind != kind
                || task.program != program
                || task.watch != watch
                || task.proposed_in_message_id != proposed_in_message_id
                || task.trigger != trigger
                || task.edition != edition
                || task.replaces != replaces
            {
                return Err(StoreError::Conflict(
                    "schedule request key already used; inspect the existing task",
                ));
            }
            return Ok(task);
        }
        if let Some(target) = &replaces {
            let original = require_task(transaction, loupist_id, &target.id)?;
            require_revision(&original, target.revision)?;
        }
        require_target(transaction, loupist_id, &draft.target, false)?;
        let count: i64 = transaction.query_row(
            "SELECT count(*) FROM scheduled_tasks WHERE loupist_id=?1",
            [loupist_id],
            |row| row.get(0),
        )?;
        if count >= MAX_TASKS_PER_LOUPIST as i64 {
            return Err(invalid("scheduled task limit reached for this Loupist"));
        }
        require_watch_capacity(transaction, loupist_id, id, &watch, draft.status)?;
        let mut next_run_at_ms = next_for_status(&draft, now)?;
        if draft.status == TaskStatus::Active
            && watch.report == Some(ReportPolicy::WhenMet)
            && !matches!(draft.schedule, Schedule::Once { .. })
        {
            next_run_at_ms = Some(now);
        }
        let mut task = Task {
            program,
            budget: None,
            hold: None,
            watch,
            kind,
            id: id.into(),
            loupist_id: loupist_id.into(),
            revision: 1,
            title: draft.title,
            prompt: draft.prompt,
            schedule: draft.schedule,
            target: draft.target,
            session_thread_id: None,
            model_selection: None,
            model_profile_id: draft.model_profile_id,
            thinking_level: draft.thinking_level,
            run_options: draft.run_options,
            use_memory: draft.use_memory,
            update_memory: draft.update_memory,
            status: draft.status,
            next_run_at_ms,
            last_run_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
            last_error: None,
            awaiting_confirmation: proposed_in_message_id.is_some(),
            run_approved: proposed_in_message_id.is_none(),
            declined_in_visit: None,
            declined_at_ms: None,
            proposed_in_message_id,
            trigger,
            edition,
            replaces,
            confirmed_proposal_id: None,
            confirmed_proposal_revision: None,
        };
        task.validate()?;
        require_learning_capacity(transaction, &task)?;
        let json = bounded_task_json(&mut task)?;
        transaction.execute("INSERT INTO scheduled_tasks(id,loupist_id,revision,status,next_run_at_ms,target_thread_id,updated_at_ms,data_json) VALUES(?1,?2,?3,?4,?5,?6,?7,json_set(?8,'$.failure_streak_started_at_ms',?7,'$.failure_streak_started_revision',?3))",
            params![task.id,task.loupist_id,task.revision as i64,task.status.as_str(),task.next_run_at_ms,target_thread(&task),task.updated_at_ms,json])?;
        Ok(task)
    }

    /// Write a task whose revision was already checked. The caller sets the new fields.
    pub(crate) fn scheduled_task_write(
        &self,
        task: Task,
        expected_revision: u64,
        now: i64,
    ) -> StoreResult<Task> {
        self.write_scheduled_task(task, expected_revision, now, false)
    }

    pub(crate) fn scheduled_trigger_promote(
        &self,
        task: Task,
        expected_revision: u64,
        now: i64,
    ) -> StoreResult<Task> {
        self.write_scheduled_task(task, expected_revision, now, true)
    }

    fn write_scheduled_task(
        &self,
        mut task: Task,
        expected_revision: u64,
        now: i64,
        promoting: bool,
    ) -> StoreResult<Task> {
        validate_now(now)?;
        let mut connection = self.lock_loupist(&task.loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = require_task(&transaction, &task.loupist_id, &task.id)?;
        require_revision(&current, expected_revision)?;
        if task.revision != expected_revision || task.created_at_ms != current.created_at_ms {
            return Err(StoreError::Conflict("scheduled task compare-and-swap"));
        }
        if task.declined_in_visit != current.declined_in_visit {
            return Err(StoreError::Conflict("the proposal's visit state changed"));
        }
        if promoting {
            if current.declined_in_visit.is_some() {
                return Err(StoreError::Conflict("the check proposal was declined"));
            }
            require_trigger_capacity(&transaction, &task, now)?;
        }
        touch(&mut task, now)?;
        update_task(&transaction, &mut task, expected_revision)?;
        transaction.commit()?;
        Ok(task)
    }

    pub fn scheduled_task_update(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        draft: TaskDraft,
        now: i64,
    ) -> StoreResult<Task> {
        self.scheduled_task_update_definition(loupist_id, id, expected_revision, draft, None, now)
    }

    pub(crate) fn scheduled_task_update_definition(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        draft: TaskDraft,
        edit: Option<(TaskWatch, Option<TriggerActiveHours>)>,
        now: i64,
    ) -> StoreResult<Task> {
        validate_now(now)?;
        draft.validate()?;
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut task = require_task(&transaction, loupist_id, id)?;
        require_revision(&task, expected_revision)?;
        require_known_kind(&task)?;
        if task.declined_in_visit.is_some() {
            return Err(StoreError::Conflict(
                "undo the decline before changing this proposal",
            ));
        }
        if task.awaiting_confirmation {
            require_proposal_draft(&draft, now)?;
        }
        let (watch, hours) = edit.map_or((None, None), |(watch, hours)| (Some(watch), hours));
        let review_changed = watch.as_ref().is_some_and(|watch| {
            watch.subjects != task.watch.subjects || watch.terms != task.watch.terms
        });
        apply_draft(&transaction, &mut task, draft, watch, now)?;
        if let (Some(trigger), Some(hours)) = (&mut task.trigger, hours) {
            trigger.set_active_hours(Some(hours));
        }
        if review_changed {
            invalidate_proposal_review(&mut task);
        }
        touch(&mut task, now)?;
        update_task(&transaction, &mut task, expected_revision)?;
        reset_failure_streak(&transaction, &task, now)?;
        transaction.commit()?;
        Ok(task)
    }

    pub fn scheduled_task_set_status(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        status: TaskStatus,
        now: i64,
    ) -> StoreResult<Task> {
        self.apply_task_status(
            loupist_id,
            id,
            expected_revision,
            StatusChange::Set(status),
            now,
        )
    }

    pub(super) fn scheduled_watch_without_subjects(
        &self,
        task: &Task,
        now: i64,
    ) -> StoreResult<Task> {
        self.apply_task_status(
            &task.loupist_id,
            &task.id,
            task.revision,
            StatusChange::PauseWithReason(super::EMPTY_WATCH),
            now,
        )
    }

    fn apply_task_status(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        change: StatusChange<'_>,
        now: i64,
    ) -> StoreResult<Task> {
        validate_now(now)?;
        let (status, pause_reason) = match change {
            StatusChange::Set(status) => (status, None),
            StatusChange::PauseWithReason(reason) => (TaskStatus::Paused, Some(reason)),
            StatusChange::Confirm => (TaskStatus::Active, None),
        };
        if status == TaskStatus::Completed {
            return Err(invalid("only execution can complete a scheduled task"));
        }
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut task = require_task(&transaction, loupist_id, id)?;
        require_revision(&task, expected_revision)?;
        require_known_kind(&task)?;
        if task.awaiting_confirmation != matches!(change, StatusChange::Confirm) {
            return Err(StoreError::Conflict("task confirmation state changed"));
        }
        if task.declined_in_visit.is_some() {
            return Err(StoreError::Conflict(
                "undo the decline before changing this proposal",
            ));
        }
        if task.status == TaskStatus::Completed {
            return Err(StoreError::Conflict(
                "edit a completed one-time schedule before reactivating it",
            ));
        }
        if status == TaskStatus::Active {
            require_target(&transaction, loupist_id, &task.target, false)?;
        }
        if matches!(change, StatusChange::Confirm)
            && task.is_trigger_task()
            && task.replaces.is_none()
        {
            return Err(StoreError::Conflict(
                "approve the version shown on the check card",
            ));
        }
        if status == TaskStatus::Active
            && task.is_trigger_task()
            && task
                .trigger
                .as_ref()
                .and_then(TaskTrigger::approved_ref)
                .is_none()
        {
            return Err(StoreError::Conflict("this check has no approved version"));
        }
        if let (StatusChange::Confirm, Some(target)) = (change, &task.replaces) {
            let mut original = require_task(&transaction, loupist_id, &target.id)?;
            require_revision(&original, target.revision)?;
            require_known_kind(&original)?;
            let mut draft = task.draft();
            draft.status = TaskStatus::Active;
            if original.kind == TaskKind::Learning {
                original.program = task.program.clone();
            }
            apply_draft(&transaction, &mut original, draft, Some(task.watch), now)?;
            if let (Some(live), Some(proposed)) = (&mut original.trigger, task.trigger) {
                if live.args != proposed.args {
                    return Err(StoreError::Conflict(
                        "new check arguments need a tested trigger proposal",
                    ));
                }
                live.set_active_hours(proposed.active_hours);
                original.next_run_at_ms =
                    super::trigger::next_open(&original.schedule, live.active_hours.as_ref(), now)?;
            }
            require_trigger_capacity(&transaction, &original, now)?;
            original.confirmed_proposal_id = Some(task.id);
            original.confirmed_proposal_revision = Some(expected_revision);
            original.run_approved = true;
            touch(&mut original, now)?;
            update_task(&transaction, &mut original, target.revision)?;
            reset_failure_streak(&transaction, &original, now)?;
            transaction.execute(
                "DELETE FROM scheduled_tasks WHERE id=?1 AND loupist_id=?2",
                params![id, loupist_id],
            )?;
            transaction.commit()?;
            return Ok(original);
        }
        let mut draft = task.draft();
        draft.status = status;
        require_watch_capacity(&transaction, loupist_id, id, &task.watch, status)?;
        task.next_run_at_ms = next_for_status(&draft, now)?;
        if status == TaskStatus::Active
            && task.awaiting_confirmation
            && task.watch.report == Some(ReportPolicy::WhenMet)
            && !matches!(task.schedule, Schedule::Once { .. })
        {
            task.next_run_at_ms = Some(now);
        }
        task.status = status;
        task.last_error = pause_reason.map(str::to_owned);
        require_trigger_capacity(&transaction, &task, now)?;
        if task.awaiting_confirmation {
            task.confirmed_proposal_revision = Some(expected_revision);
        }
        task.awaiting_confirmation = false;
        task.run_approved = true;
        task.proposed_in_message_id = None;
        touch(&mut task, now)?;
        update_task(&transaction, &mut task, expected_revision)?;
        if status == TaskStatus::Active {
            reset_failure_streak(&transaction, &task, now)?;
        }
        transaction.commit()?;
        Ok(task)
    }

    pub(crate) fn scheduled_task_set_delivery(
        &self,
        loupist_id: &str,
        id: &str,
        revision: u64,
        to: Option<DeliveryTarget>,
        notify: Option<NotifyPolicy>,
        now: i64,
    ) -> StoreResult<Task> {
        if to == Some(DeliveryTarget::Briefing) {
            return Err(StoreError::Invalid("Choose Bot or no delivery".into()));
        }
        validate_now(now)?;
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut task = require_task(&transaction, loupist_id, id)?;
        require_revision(&task, revision)?;
        require_known_kind(&task)?;
        if task.declined_in_visit.is_some() {
            return Err(StoreError::Conflict(
                "undo the decline before changing this proposal",
            ));
        }
        let mut delivery = task.delivery();
        if let Some(to) = to {
            delivery.to = to;
        }
        if let Some(notify) = notify {
            delivery.notify = Some(notify);
        }
        task.watch.delivery = Some(delivery);
        touch(&mut task, now)?;
        update_task(&transaction, &mut task, revision)?;
        transaction.commit()?;
        Ok(task)
    }

    pub(crate) fn scheduled_proposal_set_declined(
        &self,
        loupist_id: &str,
        id: &str,
        visit: i64,
        declined: bool,
    ) -> StoreResult<()> {
        self.scheduled_proposal_set_declined_at_revision(loupist_id, id, visit, declined, None)
    }

    pub(crate) fn scheduled_proposal_set_declined_at_revision(
        &self,
        loupist_id: &str,
        id: &str,
        visit: i64,
        declined: bool,
        expected_revision: Option<u64>,
    ) -> StoreResult<()> {
        validate_now(visit)?;
        self.recover_proposal_visits(loupist_id)?;
        let mut connection = self.lock_loupist(loupist_id)?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut task = require_task(&tx, loupist_id, id)?;
        if let Some(revision) = expected_revision {
            require_revision(&task, revision)?;
            if declined
                && task.declined_in_visit.is_none()
                && matches!(task.schedule, Schedule::Once { at_ms } if at_ms <= crate::commands::now_ms())
            {
                return Err(StoreError::Conflict("the proposal expired"));
            }
        }
        if !task.awaiting_confirmation
            || task.status != TaskStatus::Paused
            || task.declined_in_visit.is_some_and(|saved| saved != visit)
            || (!declined && task.declined_in_visit != Some(visit))
        {
            return Err(StoreError::Conflict(
                "this proposal cannot be changed in this visit",
            ));
        }
        if task.declined_in_visit != declined.then_some(visit) {
            task.declined_at_ms = declined.then(crate::commands::now_ms);
            task.declined_in_visit = declined.then_some(visit);
        }
        let revision = task.revision;
        update_task(&tx, &mut task, revision)?;
        tx.commit()?;
        Ok(())
    }

    /// Close only this window's visit. Another open window may be holding Undo.
    pub(crate) fn scheduled_proposal_visit_end(
        &self,
        owner: &str,
        visit: i64,
    ) -> StoreResult<usize> {
        validate_now(visit)?;
        self.recover_proposal_visits(owner)?;
        self.close_proposal_visits(owner, Some(visit))
    }

    /// Every visit from a previous host ended when its windows closed. Unavailable
    /// owner stores retry when next admitted, before their first new decline.
    pub(crate) fn recover_proposal_visits(&self, owner: &str) -> StoreResult<()> {
        let mut recovered = self
            .recovered_visit_owners
            .lock()
            .map_err(|_| StoreError::LockPoisoned)?;
        if !recovered.contains(owner) {
            self.close_proposal_visits(owner, None)?;
            recovered.insert(owner.into());
        }
        Ok(())
    }

    fn close_proposal_visits(&self, owner: &str, visit: Option<i64>) -> StoreResult<usize> {
        let connection = self.lock_loupist(owner)?;
        Ok(connection.execute(
            "DELETE FROM scheduled_tasks WHERE loupist_id=?1 AND status='paused'
             AND json_extract(data_json,'$.awaiting_confirmation')=1
             AND json_extract(data_json,'$.declined_in_visit') IS NOT NULL
             AND (?2 IS NULL OR json_extract(data_json,'$.declined_in_visit')=?2)",
            params![owner, visit],
        )?)
    }

    /// The user's one-tap OK for a task proposed from a conversation: it becomes active.
    pub(crate) fn scheduled_task_confirm(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        now: i64,
    ) -> StoreResult<Task> {
        self.apply_task_status(
            loupist_id,
            id,
            expected_revision,
            StatusChange::Confirm,
            now,
        )
    }

    /// Discards a task that was proposed from a conversation and never confirmed.
    pub(crate) fn scheduled_task_discard(&self, loupist_id: &str, id: &str) -> StoreResult<()> {
        let task = self
            .scheduled_task_get(loupist_id, id)?
            .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        if !task.awaiting_confirmation {
            return Err(StoreError::Conflict(
                "only a task waiting for confirmation can be discarded here",
            ));
        }
        self.scheduled_task_delete(loupist_id, id, task.revision)
            .map(|_| ())
    }

    pub(crate) fn scheduled_task_discard_at_revision(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        now: i64,
    ) -> StoreResult<()> {
        self.delete_scheduled_task(loupist_id, id, expected_revision, Some(now))
            .map(|_| ())
    }

    /// Deletes the task and its run history. Returns the sessions its runs
    /// wrote in, for [`Self::scheduled_released_sessions`] to settle.
    pub fn scheduled_task_delete(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
    ) -> StoreResult<Vec<String>> {
        self.delete_scheduled_task(loupist_id, id, expected_revision, None)
    }

    fn delete_scheduled_task(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        open_proposal_at: Option<i64>,
    ) -> StoreResult<Vec<String>> {
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let task = require_task(&transaction, loupist_id, id)?;
        require_revision(&task, expected_revision)?;
        if open_proposal_at.is_some_and(|now| {
            !task.awaiting_confirmation
                || task.declined_in_visit.is_some()
                || matches!(task.schedule, Schedule::Once { at_ms } if at_ms <= now)
        }) {
            return Err(StoreError::Conflict("the proposal is no longer open"));
        }
        if has_running(&transaction, id)? {
            return Err(StoreError::Conflict(
                "stop the running scheduled task before deleting it",
            ));
        }
        let mut sessions = transaction
            .prepare("SELECT DISTINCT thread_id FROM scheduled_task_runs WHERE task_id=?1 AND loupist_id=?2 AND thread_id IS NOT NULL")?
            .query_map(params![id, loupist_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        sessions.extend(
            task.session_thread_id
                .filter(|thread| !sessions.contains(thread)),
        );
        let changed = transaction.execute(
            "DELETE FROM scheduled_tasks WHERE id=?1 AND loupist_id=?2 AND revision=?3",
            params![id, loupist_id, expected_revision as i64],
        )?;
        if changed != 1 {
            return Err(StoreError::Conflict(
                "scheduled task changed before deletion",
            ));
        }
        transaction.commit()?;
        Ok(sessions)
    }

    /// Which of `candidates` (every session the scheduler made, when `None`)
    /// are released. A session the scheduler made is its run's record until
    /// the user writes in it (`hide_from_recent`). Such a scheduler-only
    /// session goes once no run in history and no task points at it any more;
    /// one the user wrote in is theirs and stays. A session from a build
    /// before the stored `scheduled` record reads as written by the user.
    pub(crate) fn scheduled_released_sessions(
        &self,
        loupist_id: &str,
        candidates: Option<&[String]>,
    ) -> StoreResult<Vec<String>> {
        let connection = self.lock_loupist(loupist_id)?;
        let candidates = candidates.map(serde_json::to_string).transpose()?;
        let mut statement = connection.prepare(&format!(
            "SELECT chat.id FROM chat_sessions AS chat
             WHERE chat.loupist_id=?1 AND chat.id GLOB '{RUN_CHAT_PREFIX}*'
               AND (?2 IS NULL OR chat.id IN (SELECT value FROM json_each(?2)))
               AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs AS run WHERE run.thread_id=chat.id)
               AND NOT EXISTS (SELECT 1 FROM scheduled_tasks AS task WHERE task.target_thread_id=chat.id)
               AND NOT EXISTS (SELECT 1 FROM json_each(chat.data_json,'$.messages') AS message
                               WHERE json_extract(message.value,'$.role')='user'
                                 AND json_extract(message.value,'$.scheduled') IS NULL)
             ORDER BY chat.id"
        ))?;
        let rows = statement
            .query_map(params![loupist_id, candidates], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn scheduled_task_runs(&self, loupist_id: &str, id: &str) -> StoreResult<Vec<Run>> {
        Ok(self
            .scheduled_task_history(loupist_id, id)?
            .into_iter()
            .filter_map(readable)
            .collect())
    }

    /// The UI can omit a corrupt history row; attention must retain its last
    /// committed scope instead of allowing a missing occurrence to settle a watch.
    pub(crate) fn scheduled_task_history(
        &self,
        loupist_id: &str,
        id: &str,
    ) -> StoreResult<Vec<StoreResult<Run>>> {
        let connection = self.lock_loupist(loupist_id)?;
        require_task(&connection, loupist_id, id)?;
        let mut statement = connection.prepare(&format!("SELECT {RUN_COLUMNS} FROM scheduled_task_runs WHERE task_id=?1 AND loupist_id=?2 ORDER BY started_at_ms DESC,rowid DESC LIMIT ?3"))?;
        let rows = statement
            .query_map(params![id, loupist_id, MAX_RUN_HISTORY as i64], raw_run)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .map(|row| decode_run(&connection, row))
            .collect())
    }

    pub(super) fn completed_learning_programs(
        &self,
        loupist_id: &str,
    ) -> StoreResult<std::collections::BTreeSet<String>> {
        let connection = self.lock_loupist(loupist_id)?;
        let mut statement = connection.prepare(
            "SELECT DISTINCT task_id FROM scheduled_task_runs
             WHERE loupist_id=?1 AND status='succeeded'
               AND json_extract(data_json,'$.kind')='learning'",
        )?;
        let rows = statement.query_map([loupist_id], |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The task's finished runs other than `run_id`, newest first, back to the
    /// last one that ran another prompt: a run before an edit of the prompt
    /// answered a different request. Every claim advances the task revision,
    /// so the run's own task snapshot is what tells. An unreadable run is
    /// passed over.
    pub(crate) fn scheduled_task_runs_since_prompt(
        &self,
        loupist_id: &str,
        task_id: &str,
        run_id: &str,
        prompt: &str,
    ) -> StoreResult<Vec<Run>> {
        let connection = self.lock_loupist(loupist_id)?;
        let mut statement = connection.prepare(&format!("SELECT {RUN_COLUMNS},coalesce(json_extract(task_snapshot_json,'$.prompt'),'')=?4 FROM scheduled_task_runs WHERE task_id=?1 AND loupist_id=?2 AND run_id<>?3 AND status<>'running' ORDER BY finished_at_ms DESC,rowid DESC LIMIT ?5"))?;
        let rows = statement
            .query_map(
                params![task_id, loupist_id, run_id, prompt, MAX_RUN_HISTORY as i64],
                |row| Ok((raw_run(row)?, row.get::<_, bool>(12)?)),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .take_while(|(_, same_prompt)| *same_prompt)
            .filter_map(|(row, _)| readable(decode_run(&connection, row)))
            .collect())
    }

    pub(crate) fn scheduled_run_delivery(
        &self,
        loupist_id: &str,
        run_id: &str,
    ) -> StoreResult<Option<TaskDelivery>> {
        Ok(self
            .scheduled_run_task_snapshot(loupist_id, run_id)?
            .map(|task| task.delivery()))
    }

    pub(crate) fn scheduled_run_task_snapshot(
        &self,
        loupist_id: &str,
        run_id: &str,
    ) -> StoreResult<Option<Task>> {
        let connection = self.lock_loupist(loupist_id)?;
        let snapshot: Option<String> = connection.query_row(
            "SELECT task_snapshot_json FROM scheduled_task_runs WHERE loupist_id=?1 AND run_id=?2",
            params![loupist_id, run_id],
            |row| row.get(0),
        ).optional()?;
        snapshot
            .map(|json| serde_json::from_str(&json).map_err(StoreError::from))
            .transpose()
    }

    pub(crate) fn scheduled_run_trigger_evaluation(
        &self,
        run: &Run,
    ) -> StoreResult<Option<TriggerEvaluation>> {
        let connection = self.lock_loupist(&run.loupist_id)?;
        let evaluation: Option<String> = connection
            .query_row(
                "SELECT json_extract(task_snapshot_json, '$.trigger.last')
             FROM scheduled_task_runs WHERE loupist_id=?1 AND run_id=?2",
                params![run.loupist_id, run.run_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        let evaluation: Option<TriggerEvaluation> = evaluation
            .map(|value| serde_json::from_str(&value))
            .transpose()?;
        Ok(evaluation.filter(|evaluation| {
            evaluation.scheduled_for_ms == run.scheduled_for_ms
                && evaluation.outcome == TriggerOutcome::Met
        }))
    }

    pub(crate) fn scheduled_run_allows_quiet(
        &self,
        loupist_id: &str,
        run_id: &str,
    ) -> StoreResult<bool> {
        let connection = self.lock_loupist(loupist_id)?;
        Ok(connection.query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM scheduled_task_runs WHERE loupist_id=?1 AND run_id=?2
             AND {QUIET_POLICY})"
            ),
            params![loupist_id, run_id],
            |row| row.get(0),
        )?)
    }

    pub fn scheduled_task_run_get(
        &self,
        loupist_id: &str,
        run_id: &str,
    ) -> StoreResult<Option<Run>> {
        let connection = self.lock_loupist(loupist_id)?;
        require_loupist(&connection, loupist_id)?;
        load_run(&connection, loupist_id, run_id)
    }

    pub(crate) fn scheduled_run_set_budget_outcome(
        &self,
        loupist_id: &str,
        run_id: &str,
        outcome: BudgetOutcome,
    ) -> StoreResult<()> {
        let connection = self.lock_loupist(loupist_id)?;
        connection.execute(
            "UPDATE scheduled_task_runs SET data_json=json_set(data_json,'$.budget.outcome',json(?3))
             WHERE loupist_id=?1 AND run_id=?2 AND status='running' AND json_type(data_json,'$.budget')='object'",
            params![loupist_id, run_id, serde_json::to_string(&outcome)?],
        )?;
        Ok(())
    }

    /// Reserve execution before publishing the occurrence. The callback runs
    /// while the store transaction is held and must not re-enter this store.
    /// Its resource is returned only after commit; any error rolls back the
    /// occurrence and drops an already-acquired admission resource.
    #[cfg(test)]
    pub fn scheduled_task_claim_with<T>(
        &self,
        loupist_id: &str,
        id: &str,
        now: i64,
        manual: bool,
        admit: impl FnOnce(&Claim) -> StoreResult<T>,
    ) -> StoreResult<Option<(Claim, T)>> {
        self.scheduled_task_claim_scoped(loupist_id, id, now, manual, ClaimScope::Unscoped, admit)
    }

    #[cfg(test)]
    pub(super) fn scheduled_task_claim_scoped<T>(
        &self,
        loupist_id: &str,
        id: &str,
        now: i64,
        manual: bool,
        scope: ClaimScope,
        admit: impl FnOnce(&Claim) -> StoreResult<T>,
    ) -> StoreResult<Option<(Claim, T)>> {
        Ok(self
            .scheduled_task_claim(loupist_id, id, now, manual, scope, None, admit)?
            .expect("claim without allowance"))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn scheduled_task_claim<T>(
        &self,
        loupist_id: &str,
        id: &str,
        now: i64,
        manual: bool,
        scope: ClaimScope,
        allowance: Option<&LaunchAllowance<'_>>,
        admit: impl FnOnce(&Claim) -> StoreResult<T>,
    ) -> ClaimResult<T> {
        validate_now(now)?;
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut snapshot = require_task(&transaction, loupist_id, id)?;
        require_known_kind(&snapshot)?;
        if let ClaimScope::Definition(revision) = scope {
            require_revision(&snapshot, revision)?;
        }
        if snapshot.awaiting_confirmation || snapshot.is_trigger_task() {
            return Ok(Ok(None));
        }
        if !manual
            && (snapshot.status != TaskStatus::Active
                || snapshot.next_run_at_ms.is_none_or(|at| at > now))
        {
            return Ok(Ok(None));
        }
        if has_running(&transaction, id)? {
            return Ok(Ok(None));
        }
        let budget = match allowance
            .map(|allowance| allowance.admit(&transaction, &snapshot, now))
            .transpose()?
            .unwrap_or(RunAllowance::Allowed(None))
        {
            RunAllowance::Allowed(budget) => budget,
            RunAllowance::Busy => return Ok(Ok(None)),
            RunAllowance::Held(hold) => {
                if !manual {
                    snapshot.hold = Some(hold.clone());
                    // A one-time task has no later slot. It stays active and
                    // due until this pre-admission hold clears, then one claim
                    // admits it. A run that already started is unchanged.
                    if !matches!(snapshot.schedule, Schedule::Once { .. }) {
                        snapshot.next_run_at_ms = next_run_after(&snapshot.schedule, now)?;
                    }
                    let revision = snapshot.revision;
                    touch(&mut snapshot, now)?;
                    update_task(&transaction, &mut snapshot, revision)?;
                }
                transaction.commit()?;
                return Ok(Err(hold));
            }
        };
        let provider = allowance.and_then(|allowance| allowance.provider.clone());
        let claimed = claim_in(
            &transaction,
            snapshot,
            now,
            manual,
            None,
            RunAdmission { budget, provider },
            admit,
        )?;
        transaction.commit()?;
        Ok(Ok(claimed))
    }

    /// Commit the slot, its script state, and its card with the run reservation.
    /// If admission declines, roll back the reservation and settle the card here.
    #[cfg(test)]
    pub(crate) fn scheduled_trigger_consume<T>(
        &self,
        occurrence: &crate::commands::triggers::TriggerOccurrence,
        now: i64,
        empty_scope: bool,
        admit: impl FnOnce(&Claim) -> StoreResult<T>,
    ) -> StoreResult<Option<(Claim, T)>> {
        Ok(self
            .scheduled_trigger_claim(occurrence, now, empty_scope, None, admit)?
            .expect("claim without allowance"))
    }

    pub(super) fn scheduled_trigger_claim<T>(
        &self,
        occurrence: &crate::commands::triggers::TriggerOccurrence,
        now: i64,
        empty_scope: bool,
        allowance: Option<&LaunchAllowance<'_>>,
        admit: impl FnOnce(&Claim) -> StoreResult<T>,
    ) -> ClaimResult<T> {
        validate_now(now)?;
        let mut task = occurrence.task.clone();
        let mut connection = self.lock_loupist(&task.loupist_id)?;
        let mut transaction =
            connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = require_task(&transaction, &task.loupist_id, &task.id)?;
        require_known_kind(&current)?;
        require_revision(&current, task.revision)?;
        if current.status != TaskStatus::Active
            || current.awaiting_confirmation
            || current.next_run_at_ms != task.next_run_at_ms
            || (!occurrence.manual && current.next_run_at_ms.is_none_or(|due| due > now))
        {
            return Err(StoreError::Conflict("trigger occurrence is no longer due"));
        }
        let approved = current
            .trigger
            .as_ref()
            .and_then(|check| check.approved_ref())
            .ok_or(StoreError::Conflict(
                "trigger occurrence is no longer approved",
            ))?;
        let scheduled_for = if occurrence.manual {
            now
        } else {
            current.next_run_at_ms.expect("due slot")
        };
        if !task
            .trigger
            .as_ref()
            .and_then(|check| check.last.as_ref())
            .is_some_and(|last| {
                last.at_ms == now
                    && last.scheduled_for_ms == scheduled_for
                    && last.outcome == TriggerOutcome::Met
                    && last.version == approved.version
                    && last.sha256 == approved.sha256
            })
        {
            return Err(StoreError::Conflict(
                "trigger occurrence does not match the approved evaluation",
            ));
        }

        let mut hold = None;
        let mut budget = None;
        let mut busy = false;
        if occurrence.start_run && !empty_scope {
            if let Some(allowance) = allowance {
                // Evaluation can span midnight. Reserve against the day the
                // explanation claims its model worker, with the check's own
                // timestamp still identifying the evaluated slot.
                match allowance.admit(&transaction, &task, crate::commands::now_ms())? {
                    RunAllowance::Allowed(value) => budget = value,
                    RunAllowance::Busy => busy = true,
                    RunAllowance::Held(reason) => hold = Some(reason),
                }
            }
        }
        let claim = if occurrence.start_run && !empty_scope && !busy && hold.is_none() {
            let mut reservation = transaction.savepoint()?;
            match claim_in(
                &reservation,
                task.clone(),
                now,
                occurrence.manual,
                Some(occurrence.run_trigger.clone()),
                RunAdmission {
                    budget,
                    provider: allowance.and_then(|allowance| allowance.provider.clone()),
                },
                admit,
            ) {
                Ok(Some(claim)) => {
                    reservation.commit()?;
                    Some(claim)
                }
                Ok(None) | Err(StoreError::Conflict(_)) => {
                    reservation.rollback()?;
                    None
                }
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        if claim.is_none() {
            if occurrence.start_run {
                let counters = &mut task.trigger.as_mut().expect("evaluated trigger").counters;
                counters.agent_runs_today = counters.agent_runs_today.saturating_sub(1);
            }
            if task.trigger.as_ref().is_some_and(|t| t.fire_once) {
                task.hold.clone_from(&hold);
                task.status = TaskStatus::Completed;
                task.next_run_at_ms = None;
            } else if empty_scope {
                task.status = TaskStatus::Paused;
                task.next_run_at_ms = None;
                task.last_error = Some(super::EMPTY_WATCH.into());
            } else if !occurrence.manual {
                if let Some(reason) = &hold {
                    task.hold = Some(reason.clone());
                }
                task.next_run_at_ms = next_trigger_slot(&task, now)?;
            } else {
                defer_manual_trigger_slot(&mut task, now)?;
            }
            touch(&mut task, now)?;
            update_task(&transaction, &mut task, current.revision)?;
        }
        if let Some(card) = occurrence.delivery_card(hold.is_some()).cloned() {
            crate::chat::home::insert_trigger_card_in(
                &transaction,
                &task.loupist_id,
                card,
                claim.as_ref().map(|(claim, _)| &claim.run),
                if empty_scope {
                    Some(crate::domain::TriggerDeliveryReason::EmptyScope)
                } else if hold.is_some() {
                    Some(crate::domain::TriggerDeliveryReason::BackgroundHeld)
                } else if busy {
                    Some(crate::domain::TriggerDeliveryReason::Busy)
                } else {
                    (occurrence.start_run && claim.is_none())
                        .then_some(crate::domain::TriggerDeliveryReason::StartFailed)
                },
                now,
            )?;
        }
        transaction.commit()?;
        Ok(hold.map_or(Ok(claim), Err))
    }

    pub fn scheduled_task_finish(
        &self,
        loupist_id: &str,
        run_id: &str,
        status: RunStatus,
        error: Option<&str>,
        now: i64,
    ) -> StoreResult<Run> {
        self.finish_scheduled_task(loupist_id, run_id, status, error, false, now)
    }

    pub(super) fn scheduled_task_failed_to_start(
        &self,
        loupist_id: &str,
        run_id: &str,
        error: &crate::app::CommandError,
        now: i64,
    ) -> StoreResult<Run> {
        self.finish_scheduled_task(
            loupist_id,
            run_id,
            RunStatus::Failed,
            Some(&super::bounded_error(&error.message)),
            error.code == crate::app::CommandErrorCode::ProviderUnavailable,
            now,
        )
    }

    fn finish_scheduled_task(
        &self,
        loupist_id: &str,
        run_id: &str,
        status: RunStatus,
        error: Option<&str>,
        account_required: bool,
        now: i64,
    ) -> StoreResult<Run> {
        validate_now(now)?;
        let usage = self
            .scheduled_run_ledger_usage(loupist_id, run_id)
            .ok()
            .flatten();
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let was_running = load_run(&transaction, loupist_id, run_id)?
            .is_some_and(|run| run.status == RunStatus::Running);
        let run = finish_run(
            &transaction,
            loupist_id,
            run_id,
            status,
            error.map(str::to_owned),
            usage,
            account_required,
            now,
        )?;
        transaction.commit()?;
        drop(connection);
        if was_running {
            crate::runs::log::record_scheduled(self, &run);
        }
        Ok(run)
    }

    /// Set the simulated creation time in a disposable evaluation profile.
    #[cfg(feature = "eval-harness")]
    pub(crate) fn scheduled_task_date_for_eval(
        &self,
        loupist_id: &str,
        id: &str,
        expected_revision: u64,
        created_at_ms: i64,
        now: i64,
    ) -> StoreResult<()> {
        validate_now(now)?;
        let mut connection = self.lock_loupist(loupist_id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut task = require_task(&transaction, loupist_id, id)?;
        require_revision(&task, expected_revision)?;
        task.created_at_ms = created_at_ms;
        touch(&mut task, now)?;
        update_task(&transaction, &mut task, expected_revision)?;
        transaction.commit()?;
        Ok(())
    }

    /// An evaluation fixture's completed earlier occurrence of a task: claimed
    /// and finished as succeeded at the fixture's times, with no Chat turn.
    #[cfg(feature = "eval-harness")]
    pub(crate) fn scheduled_task_record_completed_run(
        &self,
        loupist_id: &str,
        id: &str,
        started_at_ms: i64,
        finished_at_ms: i64,
    ) -> StoreResult<Run> {
        validate_now(started_at_ms)?;
        let claimed = {
            let mut connection = self.lock_loupist(loupist_id)?;
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let snapshot = require_task(&transaction, loupist_id, id)?;
            let claimed = claim_in(
                &transaction,
                snapshot,
                started_at_ms,
                true,
                None,
                RunAdmission::default(),
                |_| Ok(()),
            )?;
            transaction.commit()?;
            claimed
        };
        let (claim, ()) = claimed.ok_or(StoreError::Conflict(
            "the task already has a running occurrence",
        ))?;
        self.scheduled_task_finish(
            loupist_id,
            &claim.run.run_id,
            RunStatus::Succeeded,
            None,
            finished_at_ms,
        )
    }

    pub fn scheduled_tasks_recover_running(&self, now: i64) -> StoreResult<usize> {
        self.scheduled_tasks_recover_running_except(now, &HashSet::new())
    }

    /// Admission must be held while taking the live snapshot and reconciling it.
    /// A folder that was absent at startup is checked again when it returns.
    pub(crate) fn scheduled_tasks_recover_running_except(
        &self,
        now: i64,
        live_run_ids: &HashSet<String>,
    ) -> StoreResult<usize> {
        validate_now(now)?;
        // A broken receipt in one folder must not stop the other Loupists.
        // The store keeps each connection locked throughout this pass.
        let recovered = self.for_each_available_writer(|_, connection| {
            let runs = load_running(connection)?
                .into_iter()
                .filter(|run| !live_run_ids.contains(&run.run_id))
                .collect::<Vec<_>>();
            if runs.is_empty() {
                return Ok(Vec::new());
            }
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut finished = Vec::new();
            for run in &runs {
                let (status, error) = if let Some(reply) =
                    retained_scheduled_answer(&transaction, run)?
                {
                    let skip = reply.memory_update.as_ref().and_then(|update| {
                        update.skip_reason.map(|reason| {
                            (
                                reason,
                                update.discarded_memory_items.as_deref().unwrap_or_default(),
                            )
                        })
                    });
                    retain_run_result(&transaction, run.clone(), &reply.content, &reply.id, skip)?;
                    (RunStatus::Succeeded, None)
                } else {
                    (
                        RunStatus::Interrupted,
                        Some(super::UNEXPECTED_INTERRUPTION.into()),
                    )
                };
                finished.push(finish_run(
                    &transaction,
                    &run.loupist_id,
                    &run.run_id,
                    status,
                    error,
                    None,
                    false,
                    now,
                )?);
            }
            transaction.commit()?;
            Ok(finished)
        })?;
        let mut count = 0;
        for run in recovered.into_iter().flatten() {
            crate::runs::log::record_scheduled(self, &run);
            if run.trigger.is_some() {
                crate::briefings::desktop::changed(&run.loupist_id);
            }
            count += 1;
        }
        Ok(count)
    }
}

pub(crate) fn next_trigger_slot(task: &Task, now: i64) -> StoreResult<Option<i64>> {
    let check = task.trigger.as_ref();
    let retry_at = check.and_then(|check| {
        check
            .last
            .as_ref()
            .and_then(|last| super::trigger::backoff_until(check, last.at_ms))
    });
    if check
        .and_then(|check| check.last.as_ref())
        .is_some_and(|last| last.outcome == TriggerOutcome::RateLimited)
        && retry_at.is_some_and(|at| at > now)
    {
        return Ok(retry_at);
    }
    super::trigger::next_open(
        &task.schedule,
        check.and_then(|check| check.active_hours.as_ref()),
        now.max(retry_at.unwrap_or(now).saturating_sub(1)),
    )
}

fn defer_manual_trigger_slot(task: &mut Task, now: i64) -> StoreResult<()> {
    if task
        .trigger
        .as_ref()
        .is_some_and(|check| check.counters.backoff_ms > 0)
    {
        let next = next_trigger_slot(task, now)?;
        task.next_run_at_ms = task.next_run_at_ms.max(next);
    }
    Ok(())
}

/// What admission froze for a run: its request budget and its provider.
#[derive(Default)]
struct RunAdmission {
    budget: Option<RunBudget>,
    provider: Option<String>,
}

fn claim_in<T>(
    connection: &Connection,
    snapshot: Task,
    now: i64,
    manual: bool,
    trigger: Option<RunTrigger>,
    admitted: RunAdmission,
    admit: impl FnOnce(&Claim) -> StoreResult<T>,
) -> StoreResult<Option<(Claim, T)>> {
    let RunAdmission { budget, provider } = admitted;
    let mut effective = snapshot.clone();
    if let Some(delivery) = effective.watch.delivery.as_mut() {
        delivery.to = delivery.to.effective();
    }
    let snapshot_json = bounded_task_json(&mut effective)?;
    let loupist_id = snapshot.loupist_id.as_str();
    let id = snapshot.id.as_str();
    if has_running(connection, id)? {
        return Ok(None);
    }
    require_target(connection, loupist_id, &snapshot.target, false)?;
    let thread_id = match &snapshot.target {
        TaskTarget::ExistingChat { thread_id } => thread_id.clone(),
        TaskTarget::Dedicated if snapshot.session_thread_id.is_some() => {
            snapshot.session_thread_id.clone().unwrap()
        }
        TaskTarget::NewChat | TaskTarget::Dedicated => {
            let chat = ChatSession {
                id: format!("{RUN_CHAT_PREFIX}{}", Uuid::new_v4().simple()),
                loupist_id: loupist_id.into(),
                pi_session_id: Uuid::new_v4().to_string(),
                pi_session_cache: None,
                title: snapshot.title.clone(),
                title_provisional: false,
                memory_policy: MemoryPolicy {
                    use_memory: snapshot.use_memory,
                    update_memory: snapshot.update_memory,
                },
                set_aside_memory: Vec::new(),
                versions: Vec::new(),
                messages: Vec::new(),
                created_at_ms: now,
                updated_at_ms: now,
                bot_memory: Default::default(),
                control_receipts: Default::default(),
            };
            chat.validate()
                .map_err(|error| invalid(&error.to_string()))?;
            connection.execute("INSERT INTO chat_sessions(id,loupist_id,updated_at_ms,data_json) VALUES(?1,?2,?3,?4)",params![chat.id,chat.loupist_id,chat.updated_at_ms,serde_json::to_string(&chat)?])?;
            chat.id
        }
    };
    let run = Run {
        usage: None,
        budget,
        failure_streak: None,
        first_run: if snapshot.kind == TaskKind::Learning {
            !has_completed_learning_run(connection, id)?
        } else {
            snapshot.last_run_at_ms.is_none()
        },
        discarded_memory_items: None,
        memory_save_skip: None,
        briefing_context: None,
        kind: snapshot.kind.clone(),
        read_at_ms: None,
        summary: String::new(),
        quiet: false,
        message_id: None,
        skipped_tools: Vec::new(),
        id: new_id("scheduled-run"),
        task_id: id.into(),
        loupist_id: loupist_id.into(),
        task_revision: snapshot.revision,
        task_title: snapshot.title.clone(),
        thread_id: Some(thread_id.clone()),
        run_id: new_id("scheduled"),
        scheduled_for_ms: if manual {
            now
        } else {
            snapshot.next_run_at_ms.expect("due task has a date")
        },
        started_at_ms: now,
        finished_at_ms: None,
        status: RunStatus::Running,
        error: None,
        trigger,
        undo: None,
        provider,
    };
    run.validate()?;
    let mut task = snapshot.clone();
    task.hold = None;
    if task.target == TaskTarget::Dedicated {
        task.session_thread_id = Some(thread_id);
    }
    task.last_run_at_ms = Some(now);
    task.last_error = None;
    if matches!(task.schedule, Schedule::Once { .. })
        || (run.trigger.is_some() && task.trigger.as_ref().is_some_and(|t| t.fire_once))
    {
        task.status = TaskStatus::Completed;
        task.next_run_at_ms = None;
    } else if !manual {
        task.next_run_at_ms = if run.trigger.is_some() {
            next_trigger_slot(&task, now)?
        } else {
            next_run_after(&task.schedule, now)?
        };
    } else if run.trigger.is_some() {
        defer_manual_trigger_slot(&mut task, now)?;
    }
    touch(&mut task, now)?;
    update_task(connection, &mut task, snapshot.revision)?;
    connection.execute("INSERT INTO scheduled_task_runs(id,task_id,loupist_id,task_revision,thread_id,run_id,status,scheduled_for_ms,started_at_ms,finished_at_ms,data_json,task_snapshot_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,?10,?11)",
        params![run.id,run.task_id,run.loupist_id,run.task_revision as i64,run.thread_id,run.run_id,run.status.as_str(),run.scheduled_for_ms,run.started_at_ms,serde_json::to_string(&run)?,snapshot_json])?;
    // The cap stays. An unread inbox report outranks quiet history; the
    // rank is the inbox predicate plus the stored read time.
    let released = connection
        .prepare(&format!("DELETE FROM scheduled_task_runs WHERE task_id=?1 AND id NOT IN (SELECT id FROM scheduled_task_runs WHERE task_id=?1 ORDER BY (status='running') DESC,(status<>'running' AND json_extract(data_json,'$.read_at_ms') IS NULL AND {INBOX_VISIBLE}) DESC,started_at_ms DESC,rowid DESC LIMIT ?2) RETURNING thread_id"))?
        .query_map(params![id, MAX_RUN_HISTORY as i64], |row| {
            row.get::<_, Option<String>>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .flatten()
        .collect();
    let claim = Claim {
        task: effective,
        run,
        released,
    };
    let admission = admit(&claim)?;
    Ok(Some((claim, admission)))
}

fn retain_run_result(
    connection: &Connection,
    mut run: Run,
    text: &str,
    message_id: &str,
    skip: Option<(
        crate::domain::MemorySaveSkipReason,
        &[crate::domain::DiscardedMemoryItem],
    )>,
) -> StoreResult<()> {
    run.summary = if run.quiet && text.trim() == super::QUIET_NO_REPORT {
        String::new()
    } else {
        crate::briefings::summary(text)
    };
    run.message_id = Some(message_id.to_owned());
    run.memory_save_skip = skip.map(|(reason, _)| reason);
    run.discarded_memory_items =
        skip.and_then(|(_, items)| (!items.is_empty()).then(|| items.to_vec()));
    connection.execute(
        "UPDATE scheduled_task_runs SET data_json=?2 WHERE run_id=?1",
        params![run.run_id, serde_json::to_string(&run)?],
    )?;
    Ok(())
}

fn retained_scheduled_answer(
    connection: &Connection,
    run: &Run,
) -> StoreResult<Option<crate::domain::ChatMessage>> {
    let Some(thread) = &run.thread_id else {
        return Ok(None);
    };
    let body: Option<String> = connection
        .query_row(
            "SELECT data_json FROM chat_sessions WHERE loupist_id=?1 AND id=?2",
            params![run.loupist_id, thread],
            |row| row.get(0),
        )
        .optional()?;
    let Some(chat) = body.and_then(|body| serde_json::from_str::<ChatSession>(&body).ok()) else {
        return Ok(None);
    };
    let Some(request) = chat.messages.iter().position(|message| {
        message
            .scheduled
            .as_ref()
            .is_some_and(|scheduled| scheduled.run_id == run.run_id)
    }) else {
        return Ok(None);
    };
    Ok(chat
        .messages
        .into_iter()
        .skip(request + 1)
        .find(|message| !message.steer)
        .filter(|reply| {
            reply.role == crate::domain::ChatRole::Assistant
                && reply.status == crate::domain::ChatMessageStatus::Complete
        }))
}

#[allow(clippy::too_many_arguments)]
fn finish_run(
    connection: &Connection,
    loupist_id: &str,
    run_id: &str,
    status: RunStatus,
    error: Option<String>,
    usage: Option<RunUsage>,
    account_required: bool,
    now: i64,
) -> StoreResult<Run> {
    if status == RunStatus::Running {
        return Err(invalid(
            "a scheduled completion must have a terminal status",
        ));
    }
    if let Some(error) = &error {
        bounded_error(error)?;
    }
    let mut run =
        load_run(connection, loupist_id, run_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    if run.status != RunStatus::Running {
        return if run.status == status {
            Ok(run)
        } else {
            Err(StoreError::Conflict("scheduled run is already terminal"))
        };
    }
    run.status = status;
    run.usage = usage;
    run.finished_at_ms = Some(now.max(run.started_at_ms));
    run.error = if status == RunStatus::Succeeded {
        None
    } else {
        Some(error.unwrap_or_else(|| {
            if status == RunStatus::Interrupted {
                "Scheduled run was interrupted.".into()
            } else {
                "Scheduled run failed.".into()
            }
        }))
    };
    if run.status == RunStatus::Interrupted && run.error.as_deref() == Some(super::BUDGET_EXCEEDED)
    {
        if let Some(budget) = &mut run.budget {
            budget.outcome = BudgetOutcome::Cancelled;
        }
    }
    let neutral = [
        super::UNREACHABLE,
        crate::pi::provider_failure::PLAN_LIMIT,
        crate::pi::provider_failure::OUT_OF_CREDIT,
        super::BUDGET_EXCEEDED,
    ];
    let neutral_failure = run
        .error
        .as_deref()
        .is_some_and(|error| neutral.contains(&error));
    let neutral_json = serde_json::to_string(&neutral)?;
    if (status == RunStatus::Failed || run.error.as_deref() == Some(super::UNEXPECTED_INTERRUPTION))
        && !neutral_failure
    {
        let previous: Option<String> = connection.query_row(
            "SELECT prior.data_json FROM scheduled_task_runs AS prior
             JOIN scheduled_tasks AS task ON task.id=prior.task_id
             WHERE prior.task_id=?1 AND prior.run_id<>?2 AND prior.task_revision<?3
               AND prior.task_revision>=coalesce(json_extract(task.data_json,'$.failure_streak_started_revision'),0)
               AND (prior.status IN ('succeeded','failed') OR json_extract(prior.data_json,'$.error')=?4)
               AND coalesce(json_extract(prior.data_json,'$.error'),'') NOT IN (SELECT value FROM json_each(?5))
             ORDER BY prior.rowid DESC LIMIT 1",
            params![run.task_id, run.run_id, run.task_revision as i64, super::UNEXPECTED_INTERRUPTION, neutral_json],
            |row| row.get(0),
        ).optional()?;
        run.failure_streak = Some(
            previous
                .and_then(|json| serde_json::from_str::<Run>(&json).ok())
                .and_then(|previous| previous.failure_streak)
                .map(|mut streak| {
                    streak.count = streak.count.saturating_add(1);
                    streak
                })
                .unwrap_or_else(|| FailureStreak {
                    id: run.run_id.clone(),
                    count: 1,
                }),
        );
    }
    run.validate()?;
    connection.execute("UPDATE scheduled_task_runs SET status=?2,finished_at_ms=?3,data_json=?4 WHERE id=?1 AND status='running'",params![run.id,run.status.as_str(),run.finished_at_ms,serde_json::to_string(&run)?])?;
    if run.trigger.is_some() {
        let reply = if run.status == RunStatus::Succeeded && !run.quiet {
            retained_scheduled_answer(connection, &run)?
        } else {
            None
        };
        crate::chat::home::finish_trigger_card_in(
            connection,
            &run,
            reply
                .as_ref()
                .map_or(run.summary.as_str(), |reply| reply.content.as_str()),
            now,
        )?;
    }
    let mut task = require_task(connection, loupist_id, &run.task_id)?;
    // A late result must never overwrite a user's edit, pause, or resume.
    if run.task_revision.checked_add(1) == Some(task.revision) {
        let expected = task.revision;
        task.last_error = run.error.clone();
        if status != RunStatus::Succeeded
            && task.status == TaskStatus::Active
            && !matches!(task.schedule, Schedule::Once { .. })
        {
            // The revision disambiguates old and new runs at the same millisecond.
            // Deliberate Stops and graceful shutdowns neither count nor reset it.
            let failures = connection.prepare(
                "SELECT run.status FROM scheduled_task_runs AS run JOIN scheduled_tasks AS task ON task.id=run.task_id WHERE run.task_id=?1 AND run.status<>'running' AND run.started_at_ms>=coalesce(json_extract(task.data_json,'$.failure_streak_started_at_ms'),0) AND run.task_revision>=coalesce(json_extract(task.data_json,'$.failure_streak_started_revision'),0) AND coalesce(json_extract(run.data_json,'$.error'),'') NOT IN (SELECT value FROM json_each(?5)) AND NOT (run.status='interrupted' AND coalesce(json_extract(run.data_json,'$.error'),'') IN (?2,?3,?4)) ORDER BY run.rowid DESC LIMIT 3",
            )?.query_map(params![task.id, super::USER_STOPPED, super::APP_QUIT, super::LEGACY_INTERRUPTED, neutral_json], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
                .into_iter().take_while(|status| status != "succeeded").count();
            // Keep a distinct, already-scheduled occurrence. The terminal
            // reason alone cannot prove the finished slot is safe to replay.
            let keep_successor = matches!(
                (status, run.error.as_deref()),
                (
                    RunStatus::Interrupted,
                    Some(super::APP_QUIT | super::UNEXPECTED_INTERRUPTION)
                ) | (RunStatus::Failed, Some(super::UNREACHABLE))
            ) && task
                .next_run_at_ms
                .is_some_and(|next| next > run.started_at_ms.max(run.scheduled_for_ms));
            if account_required
                || (failures >= 3 && !neutral_failure)
                || run.error.as_deref().is_some_and(requires_setup)
            {
                task.status = TaskStatus::Paused;
                task.next_run_at_ms = None;
            } else if !keep_successor {
                task.next_run_at_ms = if run.trigger.is_some() {
                    next_trigger_slot(&task, now)?
                } else {
                    next_run_after(&task.schedule, now)?
                };
            }
        }
        touch(&mut task, now)?;
        update_task(connection, &mut task, expected)?;
    }
    Ok(run)
}

fn requires_setup(error: &str) -> bool {
    matches!(
        error,
        crate::pi::provider_failure::NEEDS_RECONNECT
            | crate::pi::provider_failure::MODEL_GONE
            | "the selected Pi model is hidden from Chat"
    )
}

pub(crate) fn require_loupist(connection: &Connection, loupist_id: &str) -> StoreResult<()> {
    identifier(loupist_id)?;
    if !connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM loupist_profiles WHERE id=?1)",
        [loupist_id],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(rusqlite::Error::QueryReturnedNoRows.into());
    }
    Ok(())
}

fn require_target(
    connection: &Connection,
    loupist_id: &str,
    target: &TaskTarget,
    allow_missing: bool,
) -> StoreResult<()> {
    if let TaskTarget::ExistingChat { thread_id } = target {
        let owner: Option<String> = connection
            .query_row(
                "SELECT loupist_id FROM chat_sessions WHERE id=?1",
                [thread_id],
                |row| row.get(0),
            )
            .optional()?;
        match owner {
            Some(owner) if owner == loupist_id => {}
            None if allow_missing => {}
            _ => {
                return Err(StoreError::Conflict(
                    "scheduled target Chat is missing or belongs to another Loupist",
                ))
            }
        }
    }
    Ok(())
}

fn apply_draft(
    connection: &Connection,
    task: &mut Task,
    draft: TaskDraft,
    watch: Option<TaskWatch>,
    now: i64,
) -> StoreResult<()> {
    require_target(connection, &task.loupist_id, &draft.target, false)?;
    if task.schedule != draft.schedule || task.status != draft.status {
        task.next_run_at_ms = next_for_status(&draft, now)?;
    }
    if let Some(watch) = watch {
        require_watch_capacity(connection, &task.loupist_id, &task.id, &watch, draft.status)?;
        task.watch = watch;
        sync_check_subjects(task);
    }
    task.title = draft.title;
    task.prompt = draft.prompt;
    task.schedule = draft.schedule;
    if task.target != draft.target {
        task.session_thread_id = None;
    }
    task.target = draft.target;
    task.model_profile_id = draft.model_profile_id;
    task.thinking_level = draft.thinking_level;
    task.run_options = draft.run_options;
    task.use_memory = draft.use_memory;
    task.update_memory = draft.update_memory;
    task.status = draft.status;
    task.last_error = None;
    Ok(())
}

fn invalidate_proposal_review(task: &mut Task) {
    if !task.awaiting_confirmation || task.trigger.is_none() {
        sync_check_subjects(task);
        return;
    }
    if let Some(pending) = task
        .trigger
        .as_mut()
        .and_then(|trigger| trigger.pending.as_mut())
    {
        pending.test = None;
    }
    let approved = task
        .trigger
        .as_ref()
        .is_some_and(|trigger| trigger.approved.is_some());
    if !approved {
        if let Some(trigger) = task.trigger.as_mut() {
            trigger.proposal_test = None;
            trigger.tools.clear();
            trigger.reads_per_check = 0;
            if let Some(terms) = task.watch.terms.clone() {
                trigger.summary = terms;
            }
        }
    }
    sync_check_subjects(task);
}

/// Subject edits change the assets a check reads. Every check preset, not only
/// a price move, keeps those arguments on the trigger that will run.
fn sync_check_subjects(task: &mut Task) {
    if !task.watch.preset.is_some_and(WatchPreset::runs_on_check) {
        return;
    }
    let price_move = task.watch.preset == Some(WatchPreset::PriceMove);
    let subjects = task.watch.subjects.clone();
    let Some(trigger) = task.trigger.as_mut() else {
        return;
    };
    super::trigger::set_price_subject_args(&mut trigger.args, subjects.as_deref());
    let Some(configuration) = trigger
        .approved
        .as_mut()
        .and_then(|approved| approved.configuration.as_mut())
    else {
        return;
    };
    super::trigger::set_price_subject_args(&mut configuration.args, subjects.as_deref());
    if price_move {
        configuration.price_subjects = subjects;
    }
}

fn require_proposal_draft(draft: &TaskDraft, now: i64) -> StoreResult<()> {
    if draft.status != TaskStatus::Paused {
        return Err(invalid("a proposal must be paused"));
    }
    if matches!(draft.schedule, Schedule::Once { at_ms } if at_ms <= now) {
        return Err(invalid("a one-time proposal must be in the future"));
    }
    Ok(())
}

fn next_for_status(draft: &TaskDraft, now: i64) -> StoreResult<Option<i64>> {
    if draft.status != TaskStatus::Active {
        return Ok(None);
    }
    next_run_after(&draft.schedule, now)?
        .map(Some)
        .ok_or_else(|| invalid("an active one-time schedule must be in the future"))
}

fn touch(task: &mut Task, now: i64) -> StoreResult<()> {
    task.revision = task
        .revision
        .checked_add(1)
        .filter(|revision| *revision <= i64::MAX as u64)
        .ok_or_else(|| invalid("scheduled task revision limit reached"))?;
    task.updated_at_ms = now.max(task.updated_at_ms);
    Ok(())
}

/// A task of a kind another version wrote is listed and can be deleted, but
/// this version neither runs it nor changes its definition or status.
fn require_known_kind(task: &Task) -> StoreResult<()> {
    if task.kind.is_known() {
        Ok(())
    } else {
        Err(StoreError::Conflict(
            "another version of Loupist made this scheduled task; this version cannot run or change it",
        ))
    }
}

/// A listing or scan leaves out a row it cannot read and keeps the others; the
/// row stays stored as it is. Admission, recovery and writes stay strict.
fn readable<T>(row: StoreResult<T>) -> Option<T> {
    match row {
        Ok(value) => Some(value),
        // Like the Chat listing: no stored text reaches the log.
        Err(_) => {
            eprintln!("Loupist skipped a scheduled task record it could not read");
            None
        }
    }
}

fn require_revision(task: &Task, revision: u64) -> StoreResult<()> {
    if task.revision != revision {
        return Err(StoreError::Conflict(
            "scheduled task changed; reload before editing",
        ));
    }
    Ok(())
}

fn target_thread(task: &Task) -> Option<&str> {
    match &task.target {
        TaskTarget::NewChat => None,
        TaskTarget::Dedicated => task.session_thread_id.as_deref(),
        TaskTarget::ExistingChat { thread_id } => Some(thread_id),
    }
}
fn validate_now(now: i64) -> StoreResult<()> {
    if now < 0 {
        Err(invalid("scheduled timestamp is invalid"))
    } else {
        Ok(())
    }
}
fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", Uuid::new_v4().simple())
}

fn bounded_task_json(task: &mut Task) -> StoreResult<String> {
    // SQL appends two integer failure-streak fields and may mark copied rows
    // approved before pausing them.
    const MAX_DEFINITION_BYTES: usize = MAX_TASK_JSON_BYTES - 128;
    if let Some(trigger) = &mut task.trigger {
        trigger.compact_latest_evidence();
    }
    loop {
        let json = serde_json::to_string(task)?;
        if json.len() <= MAX_DEFINITION_BYTES {
            return Ok(json);
        }
        if task
            .trigger
            .as_mut()
            .and_then(|trigger| trigger.evaluations.pop())
            .is_none()
        {
            return Err(invalid("scheduled task exceeds its storage limit"));
        }
    }
}

/// The Schedule list can identify a damaged row without reading or exposing
/// any of its definition. Point reads and all execution paths remain strict.
fn unreadable_task(id: String, loupist_id: String, revision: i64, updated_at_ms: i64) -> Task {
    Task {
        program: None,
        budget: None,
        hold: None,
        watch: TaskWatch::default(),
        kind: TaskKind::Custom,
        id,
        loupist_id,
        revision: revision as u64,
        title: "Unreadable scheduled task".into(),
        prompt: String::new(),
        schedule: Schedule::Once {
            at_ms: updated_at_ms,
        },
        target: TaskTarget::NewChat,
        session_thread_id: None,
        model_selection: None,
        model_profile_id: String::new(),
        thinking_level: String::new(),
        run_options: Default::default(),
        use_memory: false,
        update_memory: false,
        status: TaskStatus::Paused,
        next_run_at_ms: None,
        last_run_at_ms: None,
        created_at_ms: updated_at_ms,
        updated_at_ms,
        last_error: Some(super::UNREADABLE_TASK.into()),
        awaiting_confirmation: false,
        run_approved: false,
        declined_in_visit: None,
        declined_at_ms: None,
        proposed_in_message_id: None,
        trigger: None,
        edition: None,
        replaces: None,
        confirmed_proposal_id: None,
        confirmed_proposal_revision: None,
    }
}

fn update_task(
    connection: &Connection,
    task: &mut Task,
    expected_revision: u64,
) -> StoreResult<()> {
    if task.status == TaskStatus::Active {
        if let Some(expiry) = task.trigger.as_ref().and_then(|check| check.expires_at_ms) {
            if expiry <= task.updated_at_ms {
                task.status = TaskStatus::Completed;
                task.next_run_at_ms = None;
            } else {
                task.next_run_at_ms =
                    Some(task.next_run_at_ms.map_or(expiry, |next| next.min(expiry)));
            }
        }
    }
    task.validate()?;
    require_learning_capacity(connection, task)?;
    let json = bounded_task_json(task)?;
    let changed=connection.execute("UPDATE scheduled_tasks SET revision=?3,status=?4,next_run_at_ms=?5,target_thread_id=?6,updated_at_ms=?7,data_json=json_set(?8,'$.failure_streak_started_at_ms',coalesce(CAST(json_extract(data_json,'$.failure_streak_started_at_ms') AS INTEGER),0),'$.failure_streak_started_revision',coalesce(CAST(json_extract(data_json,'$.failure_streak_started_revision') AS INTEGER),0)) WHERE id=?1 AND loupist_id=?2 AND revision=?9",params![task.id,task.loupist_id,task.revision as i64,task.status.as_str(),task.next_run_at_ms,target_thread(task),task.updated_at_ms,json,expected_revision as i64])?;
    if changed != 1 {
        return Err(StoreError::Conflict("scheduled task compare-and-swap"));
    }
    Ok(())
}

fn require_learning_capacity(connection: &Connection, task: &Task) -> StoreResult<()> {
    if task.kind == TaskKind::Learning && task.status == TaskStatus::Active {
        let active: i64 = connection.query_row(
            "SELECT count(*) FROM scheduled_tasks
             WHERE loupist_id=?1 AND id<>?2 AND status='active'
               AND json_extract(data_json,'$.kind')='learning'",
            params![task.loupist_id, task.id],
            |row| row.get(0),
        )?;
        let cap = super::learning::settings_beside(connection)?.program_cap;
        if active >= i64::from(cap) {
            return Err(StoreError::LearningProgramCap(cap));
        }
    }
    Ok(())
}

fn reset_failure_streak(connection: &Connection, task: &Task, now: i64) -> StoreResult<()> {
    connection.execute(
        "UPDATE scheduled_tasks SET data_json=json_set(data_json,'$.failure_streak_started_at_ms',?3,'$.failure_streak_started_revision',?4) WHERE id=?1 AND loupist_id=?2",
        params![task.id, task.loupist_id, now, task.revision as i64],
    )?;
    Ok(())
}

fn raw_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawTask> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
    ))
}
fn raw_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawRun> {
    raw_run_at(row, 0)
}
fn raw_run_at(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<RawRun> {
    Ok((
        row.get(offset)?,
        row.get(offset + 1)?,
        row.get(offset + 2)?,
        row.get(offset + 3)?,
        row.get(offset + 4)?,
        row.get(offset + 5)?,
        row.get(offset + 6)?,
        row.get(offset + 7)?,
        row.get(offset + 8)?,
        row.get(offset + 9)?,
        row.get(offset + 10)?,
        row.get(offset + 11)?,
    ))
}

// A list validates every referenced owner with two bounded batch queries,
// rather than reading the profile and Chat table again for each returned row.
struct BatchReferences {
    loupists: HashSet<String>,
    chats: HashMap<String, String>,
    legacy_approved: HashSet<String>,
}

impl BatchReferences {
    fn load(connection: &Connection, rows: &[(RawTask, Option<RawRun>)]) -> StoreResult<Self> {
        let mut loupists = HashSet::new();
        let mut chats = HashSet::new();
        let mut legacy_candidates = Vec::new();
        for (task, run) in rows {
            loupists.insert(task.1.clone());
            if task.7.len() <= MAX_TASK_JSON_BYTES {
                if let Ok(task) = serde_json::from_str::<Task>(&task.7) {
                    if needs_legacy_approval(&task) {
                        legacy_candidates.push(task.id.clone());
                    }
                    if let TaskTarget::ExistingChat { thread_id } = task.target {
                        chats.insert(thread_id);
                    }
                    chats.extend(task.session_thread_id);
                }
            }
            if let Some(run) = run {
                loupists.insert(run.2.clone());
                chats.extend(run.4.clone());
            }
        }
        let mut statement = connection.prepare(&format!(
            "SELECT 0,id FROM loupist_profiles WHERE id IN (SELECT value FROM json_each(?1))
             UNION ALL
             SELECT DISTINCT 1,task_id FROM scheduled_task_runs
              WHERE task_id IN (SELECT value FROM json_each(?2)) AND {ACTIVE_RUN_SNAPSHOT}"
        ))?;
        let references = statement.query_map(
            params![
                serde_json::to_string(&loupists)?,
                serde_json::to_string(&legacy_candidates)?
            ],
            |row| Ok((row.get::<_, bool>(0)?, row.get::<_, String>(1)?)),
        )?;
        let mut loupists = HashSet::new();
        let mut legacy_approved = HashSet::new();
        for reference in references {
            let (is_legacy_approval, id) = reference?;
            if is_legacy_approval {
                legacy_approved.insert(id);
            } else {
                loupists.insert(id);
            }
        }
        let mut statement = connection.prepare(
            "SELECT id,loupist_id FROM chat_sessions WHERE id IN (SELECT value FROM json_each(?1))",
        )?;
        let chats = statement
            .query_map([serde_json::to_string(&chats)?], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?
            .collect::<Result<HashMap<String, String>, _>>()?;
        Ok(Self {
            loupists,
            chats,
            legacy_approved,
        })
    }
}

#[derive(Clone, Copy)]
enum ReadReferences<'a> {
    Database(&'a Connection),
    Batched(&'a BatchReferences),
}

impl ReadReferences<'_> {
    fn has_active_snapshot(self, task: &Task) -> StoreResult<bool> {
        match self {
            Self::Batched(references) => Ok(references.legacy_approved.contains(&task.id)),
            Self::Database(connection) => Ok(connection.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM scheduled_task_runs WHERE task_id=?1 AND loupist_id=?2 AND {ACTIVE_RUN_SNAPSHOT})"),
                params![task.id, task.loupist_id], |row| row.get(0),
            )?),
        }
    }

    fn require_loupist(self, loupist_id: &str) -> StoreResult<()> {
        match self {
            Self::Database(connection) => require_loupist(connection, loupist_id),
            Self::Batched(references) => {
                identifier(loupist_id)?;
                if references.loupists.contains(loupist_id) {
                    Ok(())
                } else {
                    Err(rusqlite::Error::QueryReturnedNoRows.into())
                }
            }
        }
    }

    fn require_target(
        self,
        loupist_id: &str,
        target: &TaskTarget,
        allow_missing: bool,
    ) -> StoreResult<()> {
        match self {
            Self::Database(connection) => {
                require_target(connection, loupist_id, target, allow_missing)
            }
            Self::Batched(references) => {
                if let TaskTarget::ExistingChat { thread_id } = target {
                    match references.chats.get(thread_id) {
                        Some(owner) if owner == loupist_id => {}
                        None if allow_missing => {}
                        _ => {
                            return Err(StoreError::Conflict(
                                "scheduled target Chat is missing or belongs to another Loupist",
                            ))
                        }
                    }
                }
                Ok(())
            }
        }
    }
}

const ACTIVE_RUN_SNAPSHOT: &str = "CASE WHEN json_valid(task_snapshot_json) THEN json_extract(task_snapshot_json,'$.status')='active' AND coalesce(json_extract(task_snapshot_json,'$.awaiting_confirmation'),0)=0 ELSE 0 END";

fn needs_legacy_approval(task: &Task) -> bool {
    !task.run_approved
        && !task.awaiting_confirmation
        && task.kind == TaskKind::Custom
        && task.status == TaskStatus::Paused
        && task.confirmed_proposal_id.is_none()
        && task
            .trigger
            .as_ref()
            .and_then(TaskTrigger::approved_ref)
            .is_none()
}

fn decode_task(connection: &Connection, row: RawTask) -> StoreResult<Task> {
    decode_task_with_references(ReadReferences::Database(connection), row)
}

fn decode_task_with_references(references: ReadReferences<'_>, row: RawTask) -> StoreResult<Task> {
    let (id, loupist_id, revision, status, next, target, updated, json) = row;
    if json.len() > MAX_TASK_JSON_BYTES {
        return Err(StoreError::CorruptSchedule("task exceeds its size limit"));
    }
    let mut task: Task = serde_json::from_str(&json)?;
    task.validate()
        .map_err(|_| StoreError::CorruptSchedule("task failed validation"))?;
    if task.id != id
        || task.loupist_id != loupist_id
        || task.revision as i64 != revision
        || task.status.as_str() != status
        || task.next_run_at_ms != next
        || target_thread(&task) != target.as_deref()
        || task.updated_at_ms != updated
    {
        return Err(StoreError::CorruptSchedule("task projections do not match"));
    }
    references.require_loupist(&task.loupist_id)?;
    references.require_target(
        &task.loupist_id,
        &task.target,
        task.status != TaskStatus::Active,
    )?;
    if let Some(thread_id) = &task.session_thread_id {
        references.require_target(
            &task.loupist_id,
            &TaskTarget::ExistingChat {
                thread_id: thread_id.clone(),
            },
            task.status != TaskStatus::Active,
        )?;
    }
    // v0.1.6 did not save a separate approval event. In particular a
    // paused definition could be edited or run manually without ever going active.
    if needs_legacy_approval(&task) && !references.has_active_snapshot(&task)? {
        task.awaiting_confirmation = true;
    }
    task.run_approved = !task.awaiting_confirmation;
    Ok(task)
}

fn decode_run(connection: &Connection, row: RawRun) -> StoreResult<Run> {
    decode_run_with_references(connection, ReadReferences::Database(connection), row)
}

fn decode_run_with_references(
    connection: &Connection,
    references: ReadReferences<'_>,
    row: RawRun,
) -> StoreResult<Run> {
    let (
        id,
        task_id,
        loupist_id,
        revision,
        thread_id,
        run_id,
        status,
        due,
        started,
        finished,
        json,
        snapshot,
    ) = row;
    if json.len() > 128 * 1024 || snapshot.len() > MAX_TASK_JSON_BYTES {
        return Err(StoreError::CorruptSchedule("run exceeds its size limit"));
    }
    let mut run: Run = serde_json::from_str(&json)?;
    run.validate()
        .map_err(|_| StoreError::CorruptSchedule("run failed validation"))?;
    let task: Task = serde_json::from_str(&snapshot)?;
    task.validate()
        .map_err(|_| StoreError::CorruptSchedule("run task snapshot failed validation"))?;
    if run.id != id
        || run.task_id != task_id
        || run.loupist_id != loupist_id
        || run.task_revision as i64 != revision
        || run.thread_id != thread_id
        || run.run_id != run_id
        || run.status.as_str() != status
        || run.scheduled_for_ms != due
        || run.started_at_ms != started
        || run.finished_at_ms != finished
        || task.id != run.task_id
        || task.loupist_id != run.loupist_id
        || task.revision != run.task_revision
        || task.title != run.task_title
        || task.kind != run.kind
    {
        return Err(StoreError::CorruptSchedule(
            "run projections or snapshot do not match",
        ));
    }
    references.require_loupist(&run.loupist_id)?;
    if let Some(thread_id) = &run.thread_id {
        references.require_target(
            &run.loupist_id,
            &TaskTarget::ExistingChat {
                thread_id: thread_id.clone(),
            },
            false,
        )?;
    }
    // The undo marker is the record. A count copied into an older run JSON does not outlive it.
    run.undo = run.message_id.as_deref().and_then(|message_id| {
        crate::knowledge::recorded_message_undo(connection, &run.loupist_id, message_id)
            .ok()
            .flatten()
    });
    Ok(run)
}

pub(crate) fn load_task(
    connection: &Connection,
    loupist_id: &str,
    id: &str,
) -> StoreResult<Option<Task>> {
    identifier(id)?;
    connection
        .query_row(
            &format!("SELECT {TASK_COLUMNS} FROM scheduled_tasks WHERE id=?1 AND loupist_id=?2"),
            params![id, loupist_id],
            raw_task,
        )
        .optional()?
        .map(|row| decode_task(connection, row))
        .transpose()
}
fn require_task(connection: &Connection, loupist_id: &str, id: &str) -> StoreResult<Task> {
    require_loupist(connection, loupist_id)?;
    load_task(connection, loupist_id, id)?
        .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows.into())
}
fn load_run(connection: &Connection, loupist_id: &str, run_id: &str) -> StoreResult<Option<Run>> {
    identifier(loupist_id)?;
    identifier(run_id)?;
    connection
        .query_row(
            &format!(
                "SELECT {RUN_COLUMNS} FROM scheduled_task_runs WHERE run_id=?1 AND loupist_id=?2"
            ),
            params![run_id, loupist_id],
            raw_run,
        )
        .optional()?
        .map(|row| decode_run(connection, row))
        .transpose()
}
#[derive(Default)]
pub(super) struct RecoveryWarnings(Mutex<HashSet<String>>);

impl RecoveryWarnings {
    pub(super) fn report_once(&self, run_id: &str, report: impl FnOnce()) {
        let first = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(run_id.to_owned());
        if first {
            report();
        }
    }
}

fn load_running(connection: &Connection) -> StoreResult<Vec<Run>> {
    // Recovery retries each second. Keep the warning once per run for this
    // process, while continuing to retry decoding if its bytes are repaired.
    static WARNINGS: OnceLock<RecoveryWarnings> = OnceLock::new();
    let mut statement=connection.prepare(&format!("SELECT {RUN_COLUMNS} FROM scheduled_task_runs WHERE status='running' ORDER BY started_at_ms,id"))?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(5)?, raw_run(row))))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .filter_map(|(run_id, row)| {
            match row
                .map_err(StoreError::from)
                .and_then(|row| decode_run(connection, row))
            {
                Ok(run) => Some(run),
                Err(_) => {
                    WARNINGS
                        .get_or_init(RecoveryWarnings::default)
                        .report_once(&run_id, || {
                            eprintln!("Scheduled recovery skipped unreadable run {run_id}");
                        });
                    None
                }
            }
        })
        .collect())
}
fn has_running(connection: &Connection, id: &str) -> StoreResult<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM scheduled_task_runs WHERE task_id=?1 AND status='running')",
        [id],
        |row| row.get(0),
    )?)
}

pub(crate) fn forget_chat_in(
    connection: &Connection,
    loupist_id: &str,
    thread_id: &str,
) -> StoreResult<()> {
    let mut statement = connection.prepare(&format!(
        "SELECT {TASK_COLUMNS} FROM scheduled_tasks WHERE loupist_id=?1 AND target_thread_id=?2"
    ))?;
    let rows = statement
        .query_map(params![loupist_id, thread_id], raw_task)?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    for row in rows {
        let mut task = decode_task(connection, row)?;
        let expected = task.revision;
        if task.status != TaskStatus::Completed {
            task.status = TaskStatus::Paused;
        }
        task.next_run_at_ms = None;
        task.last_error = Some(
            if task.target == TaskTarget::Dedicated {
                task.session_thread_id = None;
                "This task’s research session was deleted. Resume to start a new one for it."
            } else {
                "The target research session was deleted. Choose another before resuming."
            }
            .into(),
        );
        let now = task.updated_at_ms;
        touch(&mut task, now)?;
        update_task(connection, &mut task, expected)?;
    }
    // Canonical history keeps its occurrence even when the user removes a Chat.
    // Loupist/Chat deletion admission normally prevents an in-flight deletion; the
    // durable fallback is interruption rather than a dangling running record.
    connection.execute("UPDATE scheduled_task_runs SET status=CASE WHEN status='running' THEN 'interrupted' ELSE status END, finished_at_ms=CASE WHEN status='running' THEN started_at_ms ELSE finished_at_ms END, data_json=json_set(data_json,'$.thread_id',NULL,'$.status',CASE WHEN status='running' THEN 'interrupted' ELSE status END,'$.finished_at_ms',CASE WHEN status='running' THEN started_at_ms ELSE finished_at_ms END,'$.error',CASE WHEN status='running' THEN 'The research session was deleted.' ELSE json_extract(data_json,'$.error') END),thread_id=NULL WHERE loupist_id=?1 AND thread_id=?2",params![loupist_id,thread_id])?;
    Ok(())
}

pub(crate) fn erase_loupist_in(connection: &Connection, loupist_id: &str) -> StoreResult<()> {
    connection.execute(
        "DELETE FROM scheduled_tasks WHERE loupist_id=?1",
        [loupist_id],
    )?;
    Ok(())
}

/// A restored library never starts automatic work. Keep definitions and past
/// results, while marking unfinished attempts as interrupted without replay.
pub(crate) fn pause_copied_tasks(connection: &Connection, schema: &str) -> StoreResult<()> {
    connection.execute(&format!(
        "UPDATE {schema}.scheduled_tasks SET data_json=json_set(data_json,'$.run_approved',json('true')) WHERE status='active' AND coalesce(json_extract(data_json,'$.awaiting_confirmation'),0)=0"
    ), [])?;
    connection.execute(&format!("UPDATE {schema}.scheduled_tasks SET status=CASE WHEN status='active' THEN 'paused' ELSE status END,next_run_at_ms=NULL,data_json=json_set(data_json,'$.status',CASE WHEN status='active' THEN 'paused' ELSE status END,'$.next_run_at_ms',NULL)"),[])?;
    connection.execute(&format!("UPDATE {schema}.scheduled_task_runs SET status='interrupted',finished_at_ms=started_at_ms,data_json=json_set(data_json,'$.status','interrupted','$.finished_at_ms',started_at_ms,'$.error','Interrupted in the copied Loupist folder.') WHERE status='running'"),[])?;
    Ok(())
}

pub(crate) fn validate_saved_tasks(connection: &Connection) -> StoreResult<()> {
    let mut statement =
        connection.prepare(&format!("SELECT {TASK_COLUMNS} FROM scheduled_tasks"))?;
    let rows = statement
        .query_map([], raw_task)?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for row in rows {
        let task = decode_task(connection, row)?;
        let count = counts.entry(task.loupist_id).or_default();
        *count += 1;
        if *count > MAX_TASKS_PER_LOUPIST {
            return Err(invalid("saved Loupist exceeds the scheduled task limit"));
        }
    }
    let mut statement =
        connection.prepare(&format!("SELECT {RUN_COLUMNS} FROM scheduled_task_runs"))?;
    let rows = statement
        .query_map([], raw_run)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for row in rows {
        let run = decode_run(connection, row)?;
        let count = counts.entry(run.task_id).or_default();
        *count += 1;
        if *count > MAX_RUN_HISTORY {
            return Err(invalid("saved task exceeds the run history limit"));
        }
    }
    Ok(())
}

/// Record quiet delivery with the Chat reply in the same transaction.
pub(crate) fn mark_quiet(tx: &Transaction<'_>, loupist_id: &str, run_id: &str) -> StoreResult<()> {
    let matched = tx.execute(
        &format!(
            "UPDATE scheduled_task_runs SET data_json=json_set(data_json,'$.quiet',json('true'))
         WHERE run_id=?1 AND loupist_id=?2 AND {QUIET_POLICY}
         AND coalesce(json_array_length(data_json,'$.skipped_tools'),0)=0"
        ),
        params![run_id, loupist_id],
    )?;
    if matched != 1 {
        return Err(invalid("scheduled run cannot be marked quiet"));
    }
    Ok(())
}

fn require_trigger_capacity(connection: &Connection, task: &Task, now: i64) -> StoreResult<()> {
    let Some(check) = &task.trigger else {
        return Ok(());
    };
    if task.status != TaskStatus::Active || !check.state.evaluates() {
        return Ok(());
    }
    let mut statement = connection.prepare(&format!(
        "SELECT {TASK_COLUMNS} FROM scheduled_tasks WHERE loupist_id=?1
         AND status='active' AND json_type(data_json, '$.trigger')='object' AND id<>?2"
    ))?;
    let rows = statement.query_map(params![task.loupist_id, task.id], raw_task)?;
    let tasks = rows
        .map(|row| decode_task(connection, row?))
        .collect::<StoreResult<Vec<_>>>()?;
    let load = super::trigger::load_counts(&tasks, Some(&task.id), now);
    super::trigger::turn_on_allowed(&load, &task.schedule, check, now)
}

fn require_watch_capacity(
    connection: &Connection,
    loupist_id: &str,
    id: &str,
    watch: &TaskWatch,
    status: TaskStatus,
) -> StoreResult<()> {
    if watch.report == Some(ReportPolicy::WhenMet) && status == TaskStatus::Active {
        let count: i64 = connection.query_row(
            "SELECT count(*) FROM scheduled_tasks
             WHERE loupist_id=?1 AND id<>?2 AND status='active'
               AND json_extract(data_json,'$.kind')='custom'
               AND json_extract(data_json,'$.report')='when_met'",
            params![loupist_id, id],
            |row| row.get(0),
        )?;
        const MAX_ACTIVE_WATCHES: i64 = 60;
        if count >= MAX_ACTIVE_WATCHES {
            return Err(invalid(&format!(
                "up to {MAX_ACTIVE_WATCHES} watches can be active in this Loupist"
            )));
        }
    }
    Ok(())
}
